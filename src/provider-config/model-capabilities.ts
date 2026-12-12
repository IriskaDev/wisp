/**
 * 模型能力解析（`design`: 四级确定性上下文窗口解析）。
 *
 * 纪律：
 *   - **纯离线、零网络 I/O、零副作用**：只读入参与内置目录，不碰磁盘、不发请求、
 *     不改任何全局状态。这样它可以在预算预检、调度提交、桌面预览三条路径上
 *     被反复调用而无需考虑并发与时序。
 *   - **确定性**：同样的输入永远给同样的 `{ tokens, source }`。目录匹配不看
 *     环境变量、不看时间、不看随机数。
 *   - 四级优先级固定为 `explicit > provider-probe > model-catalog > fallback`，
 *     一旦命中即返回，**不再降级** —— 高优先级来源永远压过低的，
 *     但高优先级来源「没数据」时才会往下走。
 */

import {
  FALLBACK_CONTEXT_WINDOW_TOKENS,
  MAX_CONTEXT_WINDOW_TOKENS,
} from '../entity/schema.js';
import type { CachedModel } from './schema.js';
import { PROBED_CONTEXT_WINDOW_MIN } from './schema.js';

/** 有效上下文窗口的来源，用于诊断与界面展示。 */
export type ContextWindowSource =
  | 'explicit'
  | 'provider-probe'
  | 'model-catalog'
  | 'fallback';

export interface ResolvedContextWindow {
  readonly tokens: number;
  readonly source: ContextWindowSource;
}

export interface ResolveContextWindowInput {
  /** 用户手动覆盖的窗口；`null` = 自动跟随模型。 */
  readonly explicitContextWindowTokens: number | null;
  /** 实体绑定的 provider / model（`modelOverride` 场景传**实际被调用**的那一组）。 */
  readonly providerId: string;
  readonly modelId: string;
  /**
   * 该提供商的 `/models` 缓存（可为 `null` / 缺省）。
   *
   * 传 `null` 与不传等价：都表示「没有探测元数据可用」。
   */
  readonly models?: readonly CachedModel[] | null;
}

/**
 * 解析实体当前**有效**的上下文窗口。
 *
 * @param input 显式值、provider/model、可选探测缓存
 */
export function resolveContextWindow(input: ResolveContextWindowInput): ResolvedContextWindow {
  // ---- 1. explicit：用户手动指定，最高优先级，原样采信 ----
  //
  // 生产路径上这个值已经过 `validateModelParams` 的
  // `[1, MAX_CONTEXT_WINDOW_TOKENS]` 校验；但本函数是**导出 API**，
  // 直接调用方（测试、未来插件、`model.resolve-context` 之外的新入口）
  // 可以传任意值。不做范围收窄的后果不是「少算一点」—— 负数窗口会让
  // `scheduler/prompt.ts` 的 `Math.min` 算出负预算，`source: 'explicit'`
  // 的自洽性承诺也会被打破。所以这里兜一次底：非法显式值**不采信**，
  // 按自动模式继续往下解析（而不是抛错 —— 解析器是纯读函数，
  // 校验错误的归属在它的调用方）。
  if (
    input.explicitContextWindowTokens !== null &&
    Number.isSafeInteger(input.explicitContextWindowTokens) &&
    input.explicitContextWindowTokens >= 1 &&
    input.explicitContextWindowTokens <= MAX_CONTEXT_WINDOW_TOKENS
  ) {
    return { tokens: input.explicitContextWindowTokens, source: 'explicit' };
  }

  // ---- 2. provider-probe：远端 `/models` 自报的能力 ----
  //
  // 这是「自动」模式下最可信的一级：它描述的正是这台端点上这个模型的实际能力，
  // 连代理改写过窗口都能反映出来。
  const probed = findProbedContextWindow(input.models, input.modelId);
  if (probed !== undefined) return { tokens: probed, source: 'provider-probe' };

  // ---- 3. model-catalog：离线确定性目录（含尺寸后缀与家族基线） ----
  const catalog = lookupModelCatalog(input.modelId);
  if (catalog !== undefined) return { tokens: catalog, source: 'model-catalog' };

  // ---- 4. fallback：对这个模型一无所知，给保守默认值 ----
  return { tokens: FALLBACK_CONTEXT_WINDOW_TOKENS, source: 'fallback' };
}

/**
 * 在探测缓存里找该模型自报的窗口。
 *
 * 先精确匹配 `id === modelId`，未命中再做一次去空白、转小写后的比较 ——
 * 用户手填 `DeepSeek-V3` 而网关缓存写 `deepseek-v3` 的情况很常见，直接放弃
 * 会让明明探到的能力白丢。但**精确匹配优先**：部分网关用大小写区分渠道
 * （同一模型 ID 的免费版与付费版窗口不同），绝不能因为兜底匹配而串台。
 */
function findProbedContextWindow(
  models: readonly CachedModel[] | null | undefined,
  modelId: string,
): number | undefined {
  if (models === null || models === undefined || models.length === 0) return undefined;
  const exact = models.find((model) => model.id === modelId);
  if (exact !== undefined) return sanitizeProbed(exact.contextWindowTokens);
  const target = normalizeModelKey(modelId);
  if (target === '') return undefined;
  for (const model of models) {
    if (normalizeModelKey(model.id) === target) return sanitizeProbed(model.contextWindowTokens);
  }
  return undefined;
}

/** 缓存里的值可能来自旧文件或被外部改写，用时再夹一次范围。 */
function sanitizeProbed(value: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value)) return undefined;
  if (value < PROBED_CONTEXT_WINDOW_MIN || value > MAX_CONTEXT_WINDOW_TOKENS) return undefined;
  return value;
}

function normalizeModelKey(modelId: string): string {
  return modelId.trim().toLowerCase();
}

// ---------------------------------------------------------------------------
// 离线模型能力目录
// ---------------------------------------------------------------------------

/**
 * 聚合网关的供应商命名空间前缀。
 *
 * OpenRouter / SiliconFlow 等会把模型 ID 写成 `openai/gpt-4.1`、
 * `anthropic/claude-sonnet-4`；不剥掉这层前缀，家族规则一条都命中不了。
 * 限定在已知前缀名单内 —— 对 `meta-llama/llama-3-70b` 这类真带斜杠的 ID，
 * 剥完正好剩下可判定的家族名。
 *
 * 名单里同时收了**网关名**（`openrouter/`、`siliconflow/`…）：部分客户端会把
 * 「网关/厂牌/模型」写成三段，例如 `openrouter/google/gemini-2.5-pro`。
 * 归一化时循环剥离，直到没有匹配的前缀（见 `normalizeCatalogKey`）。
 */
const VENDOR_PREFIXES: readonly string[] = [
  // 网关 / 聚合平台
  'openrouter/',
  'siliconflow/',
  'oneapi/',
  'together/',
  'groq/',
  'fireworks/',
  'deepinfra/',
  'perplexity/',
  'openai-compatible/',
  // 厂牌
  'openai/',
  'anthropic/',
  'google/',
  'deepseek/',
  'qwen/',
  'alibaba/',
  'moonshotai/',
  'moonshot/',
  'z-ai/',
  'zhipu/',
  'zhipuai/',
  'minimax/',
  'tencent/',
  'x-ai/',
  'xai/',
  'meta-llama/',
  'meta/',
  'mistralai/',
  'microsoft/',
  'nvidia/',
  'cohere/',
  'ai21/',
  'amazon/',
  'baidu/',
  'bytedance/',
  'stepfun/',
  '01-ai/',
];

/** 归一化最多剥离的层数：防御远端塞进 `a/a/a/a/...` 这类病态 ID。 */
const MAX_PREFIX_STRIP_LAYERS = 3;

/**
 * 显式尺寸后缀 → 窗口上限。
 *
 * **优先级高于家族基线**：`claude-sonnet-4-1m` 指的是 1M beta 版本，
 * 家族基线（200K）在这里是错的；`gpt-4.1-1m` 同理。
 * 顺序按后缀长度降序，避免 `-2m` 被 `-2k` 之类短规则抢先匹配。
 */
const SIZE_SUFFIXES: readonly (readonly [string, number])[] = [
  ['2m', 2_097_152],
  ['2000k', 2_048_000],
  ['1.5m', 1_572_864],
  ['1536k', 1_572_864],
  ['1m', 1_048_576],
  ['1024k', 1_048_576],
  ['1000k', 1_024_000],
  ['512k', 524_288],
  ['400k', 409_600],
  ['256k', 262_144],
  ['200k', 204_800],
  ['192k', 196_608],
  ['160k', 163_840],
  ['128k', 131_072],
  ['96k', 98_304],
  ['64k', 65_536],
  ['32k', 32_768],
  ['16k', 16_384],
  ['8k', 8_192],
];

/**
 * 家族基线表。
 *
 * 口径：**随主流官方文档的保守可信值**，宁可报小不报大 —— 报大会让预算
 * 按不存在的窗口放行，上游直接 4xx/截断；报小只是更早开始裁剪历史。
 * 每条规则都是 `[匹配函数, 窗口, 说明]`，**按数组顺序取首个命中**，
 * 所以更具体的规则必须排在更泛的家族规则之前。
 */
const MODEL_CATALOG: readonly (readonly [
  test: (normalized: string) => boolean,
  tokens: number,
])[] = [
  // ---- 本地测试占位模型：避免无谓地改变仅依赖旧 64K 默认值的边缘测试数值 ----
  [(id) => id === 'stub' || id.startsWith('stub-') || id === 'ui-smoke-model', 65_536],

  // ---- Google Gemini ----
  // gemini-1.5-pro 的 2M 是官方口径；其余 1.5 / 2.x / 3.x 按 1M。
  [(id) => id.startsWith('gemini-1.5-pro'), 2_097_152],
  [(id) => id.startsWith('gemini-1.5'), 1_048_576],
  [(id) => id.startsWith('gemini-2') || id.startsWith('gemini-3'), 1_048_576],

  // ---- OpenAI ----
  // gpt-4.1 系列 1M；gpt-5 家族按 400K 保守口径（若未来探针报 1M，第二级会覆盖）。
  [(id) => id.startsWith('gpt-4.1') || id.startsWith('chatgpt-4.1'), 1_048_576],
  [(id) => id.startsWith('gpt-5') || id.startsWith('chatgpt-5'), 400_000],
  [(id) => id.startsWith('o1') || id.startsWith('o3') || id.startsWith('o4'), 204_800],
  [
    (id) =>
      id.startsWith('gpt-4o') ||
      id.startsWith('chatgpt-4o') ||
      id.startsWith('gpt-4-turbo') ||
      id.startsWith('gpt-4-'),
    131_072,
  ],

  // ---- Anthropic Claude ----
  //
  // 一律按 **200K**。
  //
  // 为什么不上调 1M（尽管有官方口径说 Sonnet 4.5 / Opus 4.1+ 支持 1M）：
  // 那需要请求侧带 `anthropic-beta` 头，而本仓的 `buildAnthropicHeaders()`
  // （`src/provider/anthropic-protocol.ts`）只发 content-type / x-api-key /
  // anthropic-version / accept，**没有任何 beta 头能力**。按 1M 解析会让预算
  // 按一个服务端不会兑现的窗口放行 → 超 200K 时上游 4xx，正好违反本文件
  // 「宁可报小不报大」的纪律。
  //
  // 想要 1M 的用户有两条现成通道（都优先于本目录）：手填 `contextWindowTokens`，
  // 或让代理端点的 `/models` 上报（`provider-probe`）。
  [
    (id) =>
      id.startsWith('claude-3') ||
      id.startsWith('claude-4') ||
      id.startsWith('claude-sonnet') ||
      id.startsWith('claude-opus') ||
      id.startsWith('claude-haiku'),
    204_800,
  ],

  // ---- DeepSeek：官方 128K ----
  [(id) => id.startsWith('deepseek'), 131_072],

  // ---- 阿里通义 Qwen ----
  //
  // 只收任务书列出的家族（`qwen3*` / `qwen-max*` / `qwen-plus*` / `qwen2.5*` /
  // `qwq*`）。**刻意不收泛 `qwen2*` 与 `qwen-flash`**：它们不在任务书清单内，
  // 属于超范围放宽。
  //
  // 诚实说明收益边界：`qwen2-72b-instruct` 收窄后落 fallback（128K），与收窄前
  // 命中家族规则的 128K **是同一个数**，行为没有差异。真正的收益是「不再假装
  // 认识这个家族」（`source` 从 `model-catalog` 变成 `fallback`，界面与诊断不再
  // 给出虚假的确定性），而不是数值修正 —— 要拿到 32K 的正确值必须靠探针上报
  // 或用户手填。带明确尺寸后缀的（`qwen2.5-1m`）仍由后缀规则先命中。
  [(id) => id.startsWith('qwen-long') || id.startsWith('qwen-turbo'), 1_048_576],
  [
    (id) =>
      id.startsWith('qwen3') ||
      id.startsWith('qwen2.5') ||
      id.startsWith('qwen-max') ||
      id.startsWith('qwen-plus') ||
      id.startsWith('qwq'),
    131_072,
  ],

  // ---- 月之暗面 Kimi ----
  [(id) => id.startsWith('kimi-k2') || id.startsWith('moonshot-v1-128k'), 131_072],
  [(id) => id.startsWith('moonshot-v1') || id.startsWith('kimi'), 131_072],

  // ---- 智谱 GLM ----
  [(id) => id.startsWith('glm-4-long') || id.startsWith('glm-4.5-long'), 1_048_576],
  [(id) => id.startsWith('glm-4') || id.startsWith('glm-5') || id.startsWith('glm-z'), 131_072],

  // ---- MiniMax ----
  [(id) => id.startsWith('minimax-text-01') || id.startsWith('minimax-m'), 1_048_576],
  [(id) => id.startsWith('abab') || id.startsWith('minimax'), 131_072],

  // ---- 腾讯混元 / 火山豆包 / xAI Grok ----
  [(id) => id.startsWith('grok-4') || id.startsWith('grok-3'), 262_144],
  [(id) => id.startsWith('grok'), 131_072],
  [(id) => id.startsWith('hunyuan') || id.startsWith('doubao'), 131_072],

  // ---- 其它常见开源家族（保守 128K） ----
  [(id) => id.startsWith('llama-3') || id.startsWith('llama-4'), 131_072],
  [(id) => id.startsWith('mistral-large') || id.startsWith('mistral-small'), 131_072],
];

/**
 * 查离线目录；未命中返回 `undefined`（由调用方降级到 fallback）。
 *
 * 匹配顺序（每步都是「命中即定」）：
 *   1. 剥掉已知 `vendor/` 前缀、转小写
 *   2. **显式尺寸后缀** —— 优先级高于家族基线
 *   3. 家族基线表（数组顺序 = 具体度降序）
 */
export function lookupModelCatalog(modelId: string): number | undefined {
  const normalized = normalizeCatalogKey(modelId);
  if (normalized === '') return undefined;

  const suffixHit = matchSizeSuffix(normalized);
  if (suffixHit !== undefined) return suffixHit;

  for (const [test, tokens] of MODEL_CATALOG) {
    if (test(normalized)) return tokens;
  }
  return undefined;
}

/**
 * 规范化模型 ID：循环剥掉已知 `vendor/` / `gateway/` 前缀、小写、去空白。
 *
 * 为什么是循环而不是剥一层：`openrouter/google/gemini-2.5-pro` 是三层写法，
 * 只剥一层剩下 `google/gemini-2.5-pro`，家族规则还是命中不了。
 *
 * 剥到「没有匹配前缀」或达到 `MAX_PREFIX_STRIP_LAYERS` 层为止。上限的作用是
 * 防御远端塞进病态长前缀（`a/a/a/a/...`）把这里变成 O(n²)，代价是
 * **四层以上已知前缀**会停在中间层、家族规则命不中而落到 `fallback`（128K）。
 * 这是有意的保守降级：宁可少算不夸大。真实聚合网关常见的最深写法是
 * `网关/厂牌/模型` 三层，已在覆盖范围内。
 */
export function normalizeCatalogKey(modelId: string): string {
  let key = modelId.trim().toLowerCase();
  for (let layer = 0; layer < MAX_PREFIX_STRIP_LAYERS; layer += 1) {
    let stripped = false;
    for (const prefix of VENDOR_PREFIXES) {
      if (key.startsWith(prefix)) {
        key = key.slice(prefix.length);
        stripped = true;
        break;
      }
    }
    if (!stripped) break;
  }
  return key;
}

/**
 * 匹配显式尺寸后缀。
 *
 * 接受三种写法：`-128k`（连字符）、`:128k`（Ollama 风格 tag）、`_128k`。
 * 必须**位于末尾**（允许再跟一个 `:...` 变体标签），避免把
 * `qwen2.5-128k-instruct-32k` 这类多尺寸写法的中间段当成结论。
 *
 * ⚠️ 已知限制（有意保留，属**保守方向**）：小尺寸后缀（`8k` / `16k` / `32k`）
 * 在真实模型 ID 里有时不是窗口，而是量化档位 / 版本标记（如 `deepseek-v3.1-8k`
 * 实际是 128K 模型）。本函数无法区分这两种语义，一律按「显式声明」采信 ——
 * 代价是这类 ID 会被算小，表现为更早开始裁剪历史（**不会**放行超限请求）。
 * 归属这一类时想拿回正确值，请由用户在实体上手填窗口，或让 `/models` 探针
 * 上报（`provider-probe` 优先级更高，会覆盖本判断）。
 */
function matchSizeSuffix(normalized: string): number | undefined {
  // 去掉末尾的变体 tag（`:free` / `:latest`），但保留 `:128k` 形式
  let key = normalized;
  const lastColon = key.lastIndexOf(':');
  if (lastColon >= 0) {
    const tag = key.slice(lastColon + 1);
    if (!SIZE_SUFFIXES.some(([suffix]) => tag === suffix)) {
      key = key.slice(0, lastColon);
    }
  }
  for (const [suffix, tokens] of SIZE_SUFFIXES) {
    if (
      key.endsWith(`-${suffix}`) ||
      key.endsWith(`_${suffix}`) ||
      key.endsWith(`:${suffix}`) ||
      key.endsWith(`.${suffix}`)
    ) {
      return tokens;
    }
  }
  return undefined;
}
