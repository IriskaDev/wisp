/**
 * 模型感知的动态上下文窗口——**纯逻辑单测**（不依赖 `Kernel`）。
 *
 * 从 `tests/model-context-window.mjs` 拆出的 §1–§5 与 §6b3（不依赖 Kernel 的那半）：
 *   §1 单一常量源与渲染层镜像一致性
 *   §2 `validateModelParams` / `expandModelParams` 语义
 *   §3 `/models` 探针元数据提取与脏值隔离
 *   §4 四级解析优先级（explicit > provider-probe > model-catalog > fallback）
 *   §5 `providers.json` 往返与降级
 *   §6b3 `assembleLoopPrompt` 在 1M / 128K 预算下的裁剪行为（判别性证据）
 *
 * ## 为什么拆出来
 *
 * 这些断言全部是**纯函数 + 文件读取**，起一个内核进程反而让它们排在
 * `spawnKernel` 后面白等十几秒。拆出后本套件应当在数百毫秒内跑完，
 * 并在 `test:core` 里与重套件并行调度。
 *
 * ## 断言数守恒
 *
 * 拆分前 `model-context-window.mjs` 共 191 条断言。
 * 本文件承接 **125** 条，集成侧（`tests/model-context-window.mjs`）保留 **66** 条，
 * 125 + 66 = 191。**不得**因为"拆了"就少测。
 *
 * ## 关键约束（与集成侧一致）
 *
 * 「上下文窗口」在旧实现里是三处互相独立的硬编码（实体默认 65536、
 * schema 与桌面主进程各写一遍 `131_072` 上限），任何一处漏改都会在真机上表现为
 * 「配置了 1M 却按 128K 跑」或「设 200K 直接被拒」—— 这两类症状都不报错，
 * 只是数字不对，靠人工看代码极难发现。所以这里逐处钉死。
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { check, eq, summary, exitCodeForFailures } from './lib/harness.mjs';

const {
  MAX_CONTEXT_WINDOW_TOKENS,
  MAX_OUTPUT_TOKENS_LIMIT,
  FALLBACK_CONTEXT_WINDOW_TOKENS,
  DEFAULT_MODEL_PARAMS,
  validateModelParams,
  expandModelParams,
} = await import('../dist/entity/schema.js');
const { parseModelsPayload } = await import('../dist/provider-config/probe.js');
const { resolveContextWindow, lookupModelCatalog, normalizeCatalogKey } = await import(
  '../dist/provider-config/model-capabilities.js'
);
const { parseProvidersDocumentValue } = await import('../dist/provider-config/schema.js');
const { assembleLoopPrompt } = await import('../dist/loop/prompt-assembler.js');

// ===========================================================================
// 1. 单一常量源
// ===========================================================================
console.log('\n=== 1. 单一上限常量源 ===');

eq('MAX_CONTEXT_WINDOW_TOKENS = 2M', MAX_CONTEXT_WINDOW_TOKENS, 2_097_152);
eq('MAX_OUTPUT_TOKENS_LIMIT = 256K', MAX_OUTPUT_TOKENS_LIMIT, 262_144);
eq('FALLBACK_CONTEXT_WINDOW_TOKENS = 128K', FALLBACK_CONTEXT_WINDOW_TOKENS, 131_072);
eq('DEFAULT_MODEL_PARAMS.contextWindowTokens 默认 null（自动）', DEFAULT_MODEL_PARAMS.contextWindowTokens, null);

// 渲染层是纯浏览器脚本，不能 import 内核常量，只能手工镜像。
// 一旦两边漂移，界面会放行/拒绝引擎相反的取值 —— 所以逐字比对。
{
  const rendererSrc = await readFile(
    join(import.meta.dirname, '..', 'src', 'desktop', 'renderer', 'view-companions.js'),
    'utf8',
  );
  check(
    '渲染层镜像的上下文上限与内核常量一致',
    rendererSrc.includes(`MAX_CONTEXT_WINDOW_TOKENS = ${MAX_CONTEXT_WINDOW_TOKENS}`),
    `渲染层应写 MAX_CONTEXT_WINDOW_TOKENS = ${MAX_CONTEXT_WINDOW_TOKENS}`,
  );
  check(
    '渲染层镜像的输出上限与内核常量一致',
    rendererSrc.includes(`MAX_OUTPUT_TOKENS_LIMIT = ${MAX_OUTPUT_TOKENS_LIMIT}`),
    `渲染层应写 MAX_OUTPUT_TOKENS_LIMIT = ${MAX_OUTPUT_TOKENS_LIMIT}`,
  );
  const htmlSrc = await readFile(
    join(import.meta.dirname, '..', 'src', 'desktop', 'renderer', 'index.html'),
    'utf8',
  );
  check(
    '两个上下文输入框的 max 属性对齐 2M',
    (htmlSrc.match(/max="2097152"/g) ?? []).length === 2,
    `实际命中 ${(htmlSrc.match(/max="2097152"/g) ?? []).length} 处`,
  );
  check(
    '输出上限输入框 max 对齐 256K',
    htmlSrc.includes('id="ee-max-out" type="number" min="1" max="262144"'),
    'ee-max-out 的 max 应为 262144',
  );
  check(
    '上下文快捷档含「自动」与「1M」',
    htmlSrc.includes('data-ctx=""') &&
      htmlSrc.includes('data-ctx="1048576"') &&
      htmlSrc.includes('data-ee-ctx=""') &&
      htmlSrc.includes('data-ee-ctx="1048576"'),
    '新建与编辑两处快捷档都要有 自动 / 1M',
  );
}

// ===========================================================================
// 2. 校验语义（含自动模式与交叉约束）
// ===========================================================================
console.log('\n=== 2. validateModelParams 语义 ===');

const BASE = {
  temperature: 1,
  topP: 1,
  maxOutputTokens: null,
  contextWindowTokens: null,
  timeoutMs: 30_000,
};

eq('缺省 contextWindowTokens → null', validateModelParams({ ...BASE }).contextWindowTokens, null);
eq(
  '显式 1M 通过',
  validateModelParams({ ...BASE, contextWindowTokens: 1_048_576 }).contextWindowTokens,
  1_048_576,
);
eq(
  '显式 2M（上限边界）通过',
  validateModelParams({ ...BASE, contextWindowTokens: 2_097_152 }).contextWindowTokens,
  2_097_152,
);
eq(
  '存量 65536 原样保留（不迁移）',
  validateModelParams({ ...BASE, contextWindowTokens: 65_536 }).contextWindowTokens,
  65_536,
);
eq(
  '存量 8192 原样保留',
  validateModelParams({ ...BASE, contextWindowTokens: 8_192 }).contextWindowTokens,
  8_192,
);
eq(
  '显式 maxOutputTokens 上限 256K 通过',
  validateModelParams({
    ...BASE,
    contextWindowTokens: 2_097_152,
    maxOutputTokens: 262_144,
  }).maxOutputTokens,
  262_144,
);

/** 断言某组参数被拒，且错误里带上预期片段。 */
function rejects(name, params, pattern) {
  let message = null;
  try {
    validateModelParams(params);
  } catch (err) {
    message = String(err && err.message);
  }
  check(name, message !== null && pattern.test(message), message ?? '（未抛错）');
}

rejects('窗口 0 被拒', { ...BASE, contextWindowTokens: 0 }, /1……|\[1, 2097152\]|必须/);
rejects(
  '窗口超过 2M 被拒',
  { ...BASE, contextWindowTokens: 2_097_153 },
  /2097152|上限/,
);
rejects(
  '窗口非整数被拒',
  { ...BASE, contextWindowTokens: 1024.5 },
  /安全整数|整数/,
);
rejects(
  '输出上限超过 256K 被拒',
  { ...BASE, contextWindowTokens: 2_097_152, maxOutputTokens: 262_145 },
  /262144|上限/,
);
rejects(
  '两边都是数字时交叉校验仍生效',
  { ...BASE, contextWindowTokens: 65_536, maxOutputTokens: 65_536 },
  /必须小于/,
);
// 自动模式（窗口 null）时，交叉校验**不在这一层**做 —— 有效窗口要等解析。
check(
  '窗口 null 时这一层不做交叉校验（留给 EntityManager 解析后复核）',
  validateModelParams({ ...BASE, maxOutputTokens: 200_000 }).contextWindowTokens === null,
  '',
);

const expanded = expandModelParams(undefined);
eq('expandModelParams 省略 → 自动', expanded.contextWindowTokens, null);
eq('expandModelParams 省略 → reasoningEffort=null', expanded.reasoningEffort, null);
eq(
  'expandModelParams 显式数字 → 数字',
  expandModelParams({ contextWindowTokens: 1_048_576 }).contextWindowTokens,
  1_048_576,
);

for (const effort of ['none', 'low', 'medium', 'high', 'max']) {
  eq(
    `validateModelParams 接受 reasoningEffort=${effort}`,
    validateModelParams({ ...BASE, reasoningEffort: effort }).reasoningEffort,
    effort,
  );
}
eq(
  'validateModelParams 缺省 reasoningEffort → null',
  validateModelParams({ ...BASE }).reasoningEffort,
  null,
);
rejects(
  'validateModelParams 拒绝非法 reasoningEffort="ultra"',
  { ...BASE, reasoningEffort: 'ultra' },
  /reasoningEffort/,
);
rejects(
  'validateModelParams 拒绝数字 reasoningEffort=123',
  { ...BASE, reasoningEffort: 123 },
  /reasoningEffort/,
);

// ===========================================================================
// 3. /models 探针元数据提取与异常隔离
// ===========================================================================
console.log('\n=== 3. 探针上下文元数据提取 ===');

const noSecrets = () => [];
const KEY = 'sk-test-not-a-real-key';

/** 构造一份 `{data:[...]}` 响应并解析。 */
function probe(models) {
  return parseModelsPayload({ data: models }, 'p-test', noSecrets, KEY);
}

{
  const [byContextLength] = probe([{ id: 'm1', context_length: 262_144 }]);
  eq('context_length 被提取', byContextLength.contextWindowTokens, 262_144);

  const [byContextWindow] = probe([{ id: 'm2', context_window: 131_072 }]);
  eq('context_window 被提取', byContextWindow.contextWindowTokens, 131_072);

  const [byMaxModelLen] = probe([{ id: 'm3', max_model_len: 32_768 }]);
  eq('max_model_len 被提取', byMaxModelLen.contextWindowTokens, 32_768);

  const [byMaxInput] = probe([{ id: 'm4', max_input_tokens: 1_048_576 }]);
  eq('max_input_tokens 被提取', byMaxInput.contextWindowTokens, 1_048_576);

  const [byInputLimit] = probe([{ id: 'm5', input_token_limit: 204_800 }]);
  eq('input_token_limit 被提取', byInputLimit.contextWindowTokens, 204_800);

  const [byMaxContext] = probe([{ id: 'm6', max_context_tokens: 524_288 }]);
  eq('max_context_tokens 被提取', byMaxContext.contextWindowTokens, 524_288);

  const [byTopProvider] = probe([
    { id: 'm7', top_provider: { context_length: 409_600 } },
  ]);
  eq('top_provider.context_length 被提取', byTopProvider.contextWindowTokens, 409_600);

  // 优先级：同一响应里多个字段并存时取**更靠前**的那个
  const [priority] = probe([
    { id: 'm8', context_length: 1_048_576, context_window: 131_072, max_model_len: 65_536 },
  ]);
  eq('多字段并存时 context_length 优先', priority.contextWindowTokens, 1_048_576);

  // 输出上限
  const [out1] = probe([{ id: 'm9', max_output_tokens: 16_384 }]);
  eq('max_output_tokens 被提取', out1.maxOutputTokens, 16_384);
  const [out2] = probe([{ id: 'm10', top_provider: { max_completion_tokens: 8_192 } }]);
  eq('top_provider.max_completion_tokens 被提取', out2.maxOutputTokens, 8_192);
}

{
  // 脏值：**只丢该字段，不丢模型**
  const dirty = probe([
    { id: 'neg', context_length: -1 },
    { id: 'zero', context_length: 0 },
    { id: 'small', context_length: 512 }, // 小于 1024 的占位值不采信
    { id: 'frac', context_length: 1024.5 },
    { id: 'str', context_length: '131072' },
    { id: 'huge', context_length: 9_999_999_999 },
    { id: 'nullv', context_length: null },
    { id: 'arr', top_provider: [1, 2, 3] },
  ]);
  eq('脏值不丢模型：8 条全部保留', dirty.length, 8);
  for (const model of dirty) {
    check(
      `脏字段不产生能力值：${model.id}`,
      model.contextWindowTokens === undefined,
      JSON.stringify(model),
    );
  }
  // 模型本身仍然可用（id 保住了）
  check(
    '脏值条目仍带合法 id',
    dirty.every((m) => typeof m.id === 'string' && m.id !== ''),
    '',
  );

  // 输出上限的脏值同理（超过 256K 不采信）
  const [badOut] = probe([{ id: 'badout', max_output_tokens: 262_145 }]);
  check('输出上限超过 256K 时丢弃该字段', badOut.maxOutputTokens === undefined, '');
}

{
  // credential-echo 仍然拦得住，且不影响其它模型的元数据提取
  let echo = null;
  try {
    parseModelsPayload(
      { data: [{ id: 'echo-model', context_length: 131_072, name: KEY }] },
      'p-test',
      noSecrets,
      KEY,
    );
  } catch (err) {
    echo = String(err && err.data && err.data.reason);
  }
  eq('credential-echo 仍被拒绝', echo, 'CREDENTIAL_ECHO');
}

{
  // `top_provider` 不是 PlainObject 时不提取（数组 / 类实例 / Date / null）
  class WeirdProvider {
    constructor() {
      this.context_length = 262_144;
    }
  }
  const odd = probe([
    { id: 'tp-array', top_provider: [] },
    { id: 'tp-class', top_provider: new WeirdProvider() },
    { id: 'tp-date', top_provider: new Date() },
    { id: 'tp-null', top_provider: null },
    { id: 'tp-str', top_provider: 'context_length=1M' },
  ]);
  eq('非 PlainObject 的 top_provider 不丢模型（5 条都在）', odd.length, 5);
  for (const model of odd) {
    check(
      `非 PlainObject 的 top_provider 不产生能力值：${model.id}`,
      model.contextWindowTokens === undefined,
      JSON.stringify(model),
    );
  }
}

{
  // 有界约束：条目数超过 `MODELS_MAX_COUNT` 时整份响应被拒（不是截断）
  const tooMany = Array.from({ length: 2049 }, (_v, i) => ({ id: `m-${i}` }));
  let code = null;
  try {
    parseModelsPayload({ data: tooMany }, 'p-test', noSecrets, KEY);
  } catch (err) {
    code = String(err && err.data && err.data.reason);
  }
  eq('超过 MODELS_MAX_COUNT 的响应被拒（TOO_MANY_MODELS）', code, 'TOO_MANY_MODELS');
}

// ===========================================================================
// 4. 四级确定性解析
// ===========================================================================
console.log('\n=== 4. 四级解析优先级 ===');

// ---- 4a. explicit 压过一切 ----
{
  const models = [{ id: 'gpt-4.1', contextWindowTokens: 262_144 }];
  const r = resolveContextWindow({
    explicitContextWindowTokens: 2_097_152,
    providerId: 'p-x',
    modelId: 'gpt-4.1',
    models,
  });
  eq('explicit 覆盖 probe 与 catalog（2M）', r.tokens, 2_097_152);
  eq('explicit 来源正确', r.source, 'explicit');

  const r1m = resolveContextWindow({
    explicitContextWindowTokens: 1_048_576,
    providerId: 'p-x',
    modelId: 'deepseek-flash',
    models: null,
  });
  eq('explicit 1M 也照采信', r1m.tokens, 1_048_576);
  eq('explicit 1M 来源正确', r1m.source, 'explicit');
}

// ---- 4b. 自动模式：probe 压过 catalog ----
{
  const models = [{ id: 'gemini-2.5-pro', contextWindowTokens: 262_144 }];
  const r = resolveContextWindow({
    explicitContextWindowTokens: null,
    providerId: 'p-x',
    modelId: 'gemini-2.5-pro',
    models,
  });
  eq('probe 覆盖 catalog（探到 256K）', r.tokens, 262_144);
  eq('probe 来源正确', r.source, 'provider-probe');
}

// ---- 4c. 无 probe 数据时命中 catalog ----
{
  const cases = [
    ['gemini-2.5-pro', 1_048_576, 'Gemini 2.x → 1M'],
    ['gemini-1.5-pro-002', 2_097_152, 'Gemini 1.5 Pro → 2M'],
    ['gpt-4.1', 1_048_576, 'gpt-4.1 → 1M'],
    ['gpt-5', 400_000, 'gpt-5 → 400K'],
    ['claude-sonnet-4', 204_800, 'Claude Sonnet 4 → 200K'],
    // 4.5 / opus 4.1+ 的 1M 需要 anthropic-beta 头，本仓没有该能力，
    // 因此**一律按 200K**（宁可报小不报大）。带 -1m 后缀的才按 1M。
    ['claude-sonnet-4-5', 204_800, 'Claude Sonnet 4.5 → 200K（无 beta 头）'],
    ['claude-opus-4-1', 204_800, 'Claude Opus 4.1 → 200K（无 beta 头）'],
    ['claude-sonnet-4-5-1m', 1_048_576, 'Claude 4.5 显式 -1m 后缀 → 1M'],
    ['claude-3-5-sonnet-20241022', 204_800, 'Claude 3.5 Sonnet → 200K'],
    ['deepseek-flash', 131_072, 'deepseek-flash → 128K'],
    ['deepseek-chat', 131_072, 'deepseek-chat → 128K'],
    ['qwen3-max', 131_072, 'qwen3 → 128K'],
    ['qwen-long', 1_048_576, 'qwen-long → 1M'],
    ['glm-4-long', 1_048_576, 'glm-4-long → 1M'],
    ['grok-4', 262_144, 'grok-4 → 256K'],
    ['stub', 65_536, 'stub 占位模型 → 64K 基线'],
  ];
  for (const [modelId, expected, label] of cases) {
    const r = resolveContextWindow({
      explicitContextWindowTokens: null,
      providerId: 'p-x',
      modelId,
      models: null,
    });
    eq(`${label}（catalog）`, r.tokens, expected);
    eq(`${label} 来源为 model-catalog`, r.source, 'model-catalog');
  }

  // 刻意**不**收泛 `qwen2*`：`qwen2-72b` 等老开源模型官方 32K，
  // 按 128K 放行会让预算超发、上游 4xx。它应当落 fallback（同样偏大但
  // 至少不假装认识），而不是被一条「认识的家族」规则给出更自信的错值。
  const qwen2 = resolveContextWindow({
    explicitContextWindowTokens: null,
    providerId: 'p-x',
    modelId: 'qwen2-72b-instruct',
    models: null,
  });
  eq('qwen2-72b 不命中家族规则（落 fallback）', qwen2.source, 'fallback');
  eq('qwen2-72b 取 fallback 值', qwen2.tokens, FALLBACK_CONTEXT_WINDOW_TOKENS);
}

// ---- 4c2. explicit 的防御性兜底（导出 API 不可能只靠上游校验） ----
{
  for (const bad of [-1, 0, 1.5, 2_097_153, Number.MAX_SAFE_INTEGER]) {
    const r = resolveContextWindow({
      explicitContextWindowTokens: bad,
      providerId: 'p-x',
      modelId: 'gpt-4.1',
      models: null,
    });
    check(
      `非法 explicit 值 ${bad} 不被采信（降级到 catalog）`,
      r.source === 'model-catalog' && r.tokens === 1_048_576,
      JSON.stringify(r),
    );
  }
}

// ---- 4d. 网关命名空间前缀与尺寸后缀 ----
{
  eq(
    'openrouter/google/ 两层前缀都被剥离',
    normalizeCatalogKey('openrouter/google/gemini-2.5-pro'),
    'gemini-2.5-pro',
    '',
  );
  eq(
    '单层 vendor 前缀被剥离',
    normalizeCatalogKey('google/gemini-2.5-pro'),
    'gemini-2.5-pro',
    '',
  );
  eq(
    '未知前缀不剥（交给 fallback）',
    normalizeCatalogKey('accounts/fireworks/models/whatever'),
    'accounts/fireworks/models/whatever',
    '',
  );
  const prefixed = resolveContextWindow({
    explicitContextWindowTokens: null,
    providerId: 'p-x',
    modelId: 'google/gemini-2.5-pro',
    models: null,
  });
  eq('vendor 前缀剥离后仍命中 catalog（1M）', prefixed.tokens, 1_048_576);

  const oneM = resolveContextWindow({
    explicitContextWindowTokens: null,
    providerId: 'p-x',
    modelId: 'claude-sonnet-4-1m',
    models: null,
  });
  eq('尺寸后缀 -1m 压过家族基线（1M）', oneM.tokens, 1_048_576);

  const twoM = resolveContextWindow({
    explicitContextWindowTokens: null,
    providerId: 'p-x',
    modelId: 'some-model-2m',
    models: null,
  });
  eq('尺寸后缀 -2m → 2M', twoM.tokens, 2_097_152);

  const k256 = resolveContextWindow({
    explicitContextWindowTokens: null,
    providerId: 'p-x',
    modelId: 'openai/gpt-4.1-256k',
    models: null,
  });
  eq('尺寸后缀 -256k → 256K', k256.tokens, 262_144);

  const colon = resolveContextWindow({
    explicitContextWindowTokens: null,
    providerId: 'p-x',
    modelId: 'llama-3-70b:128k',
    models: null,
  });
  eq('Ollama 风格 :128k 后缀 → 128K', colon.tokens, 131_072);

  // 未知模型走 fallback
  const unknown = resolveContextWindow({
    explicitContextWindowTokens: null,
    providerId: 'p-x',
    modelId: 'totally-unknown-model-xyz',
    models: null,
  });
  eq('未知模型回退 131072', unknown.tokens, FALLBACK_CONTEXT_WINDOW_TOKENS);
  eq('未知模型来源为 fallback', unknown.source, 'fallback');
}

// ---- 4e. probe 匹配：精确优先，大小写兜底 ----
{
  const models = [
    { id: 'DeepSeek-V3', contextWindowTokens: 262_144 },
    { id: 'deepseek-v3', contextWindowTokens: 131_072 },
  ];
  const exact = resolveContextWindow({
    explicitContextWindowTokens: null,
    providerId: 'p-x',
    modelId: 'deepseek-v3',
    models,
  });
  eq('精确匹配优先（不误配大小写渠道）', exact.tokens, 131_072);

  const caseFold = resolveContextWindow({
    explicitContextWindowTokens: null,
    providerId: 'p-x',
    modelId: 'DEEPSEEK-V3',
    models,
  });
  eq('精确未命中时大小写不敏感兜底', caseFold.tokens, 262_144);
  eq('兜底命中也标 provider-probe', caseFold.source, 'provider-probe');

  // 越界的缓存值不采信，降级到 catalog
  const dirty = resolveContextWindow({
    explicitContextWindowTokens: null,
    providerId: 'p-x',
    modelId: 'deepseek-flash',
    models: [{ id: 'deepseek-flash', contextWindowTokens: 7 }],
  });
  eq('缓存里越界值被忽略，降级到 catalog', dirty.tokens, 131_072);
  eq('降级后来源为 model-catalog', dirty.source, 'model-catalog');
}

// ---- 4f. 目录纯函数无副作用 ----
{
  const before = JSON.stringify(DEFAULT_MODEL_PARAMS);
  lookupModelCatalog('gpt-4.1');
  lookupModelCatalog('nonsense');
  eq('目录查询不改动 DEFAULT_MODEL_PARAMS', JSON.stringify(DEFAULT_MODEL_PARAMS), before);
}

// ===========================================================================
// 5. providers.json 往返与降级
// ===========================================================================
console.log('\n=== 5. providers.json 兼容性 ===');

{
  const docWithCaps = {
    schemaVersion: 1,
    revision: 3,
    providers: [
      {
        id: 'p-11111111-1111-4111-8111-111111111111',
        version: 1,
        connectionRevision: 1,
        displayName: '带能力字段的提供商',
        protocol: 'openai-compatible',
        baseUrl: 'https://example.com',
        modelsPath: null,
        preset: null,
        secretRef: null,
        createdAtMs: 1,
        updatedAtMs: 1,
        modelsCache: {
          forConnectionRevision: 1,
          fetchedAtMs: 1,
          models: [
            { id: 'm-a', displayName: 'A', contextWindowTokens: 262_144, maxOutputTokens: 8_192 },
            { id: 'm-b' },
          ],
        },
        lastModelsError: null,
      },
    ],
  };
  const parsed = parseProvidersDocumentValue(docWithCaps, 'providers.json');
  const models = parsed.providers[0].modelsCache.models;
  eq('往返保留 contextWindowTokens', models[0].contextWindowTokens, 262_144);
  eq('往返保留 maxOutputTokens', models[0].maxOutputTokens, 8_192);
  check('无能力字段的条目不被塞 undefined', !('contextWindowTokens' in models[1]), '');
}

{
  // 旧文件（完全不含能力字段）+ 脏能力字段混在一起：都要能加载
  const legacy = {
    schemaVersion: 1,
    revision: 1,
    providers: [
      {
        id: 'p-22222222-2222-4222-8222-222222222222',
        version: 1,
        connectionRevision: 1,
        displayName: '旧提供商',
        protocol: 'openai-compatible',
        baseUrl: 'https://example.com',
        modelsPath: null,
        preset: null,
        secretRef: null,
        createdAtMs: 1,
        updatedAtMs: 1,
        modelsCache: {
          forConnectionRevision: 1,
          fetchedAtMs: 1,
          models: [
            { id: 'old-model' },
            { id: 'dirty-cap', contextWindowTokens: -5, maxOutputTokens: 'x' },
          ],
        },
        lastModelsError: null,
      },
    ],
  };
  let parsed = null;
  let threw = null;
  try {
    parsed = parseProvidersDocumentValue(legacy, 'providers.json');
  } catch (err) {
    threw = String(err && err.message);
  }
  check('旧 providers.json 无感加载（含脏能力字段）', threw === null, threw ?? '');
  const models = parsed === null ? [] : parsed.providers[0].modelsCache.models;
  eq('脏能力字段不丢模型（2 条都在）', models.length, 2);
  check('脏值不产生能力属性', !('contextWindowTokens' in models[1]), '');
}

// ===========================================================================
// 6b3. 单次请求真的破 131_072 单位（这条才是大窗口的判别性证据）
// ===========================================================================
//
// 为什么必须单独构造：集成侧的 §6b2 三十轮累积只证明「多轮很稳定」，
// 单次请求的输入其实被 `recentLimit=20` 钉在约 60K —— 用旧 64K 窗口跑同一
// 构造同样 30/30 全过，**对「窗口是否放开」零判别力**。
//
// 这里直接用 `assembleLoopPrompt` 喂 40 条 × 4000 单位的 `recentTurns`：
//   - 预算 1M：应当全部保留（`recentTurnsDropped === 0`）
//   - 预算 131_072（旧硬上限）：应当裁剪，且**丢弃数 > 0**
// 两条对照，证明「单次请求规模 > 131K 时，只有大窗口才放得下」。
//
// 这段是纯函数调用，不需要内核 —— 所以随 §1–§5 一起搬来单测侧。
console.log('\n=== 6b3 单次请求超过 131072 单位 ===');
{
  const personaDir = join(import.meta.dirname, '..', 'examples', 'personas', 'arona');
  // 用真实例子人格（比测试内联人格大，受保护段更接近生产）
  const personaFiles = {
    'IDENTITY.md': await readFile(join(personaDir, 'IDENTITY.md'), 'utf8'),
    'CONDUCT.md': await readFile(join(personaDir, 'CONDUCT.md'), 'utf8'),
    'SPEECH_STYLE.md': await readFile(join(personaDir, 'SPEECH_STYLE.md'), 'utf8'),
    'RELATIONSHIPS.md': await readFile(join(personaDir, 'RELATIONSHIPS.md'), 'utf8'),
  };
  const persona = {
    files: personaFiles,
    fingerprint: 'sha256:' + 'a'.repeat(64),
    bytes: Object.fromEntries(
      Object.entries(personaFiles).map(([k, v]) => [k, Buffer.byteLength(v, 'utf8')]),
    ),
  };
  const trigger = {
    eventId: 'ev-huge',
    sourceKind: 'ui-user',
    taskType: 'user',
    sourceActorId: 'teacher',
    content: '这条消息本身很短，真正的体积在多轮历史里',
    allowSilence: false,
    maxStepsPerTurn: 6,
    rootId: null,
    createdAtMs: 1_700_000_000_000,
    meta: {},
  };
  // 40 条 × 4000 CJK 字符 ≈ 160_000 单位，单次请求稳破 131_072
  const recentTurns = Array.from({ length: 40 }, (_v, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant',
    content: `第${i}轮：${'测'.repeat(4000)}`,
  }));

  const big = assembleLoopPrompt({
    persona,
    trigger,
    budgetTokens: 1_048_576,
    recentTurns,
    includePersona: true,
    recentTurnsOrder: 'oldest-first',
  });
  // 注意：`totalTokens` 在**顶层**返回值上（`stats` 里没有这个字段，
  // 只有各段的 kept/dropped 与 protectedTokens）。取错会让断言恒真。
  check(
    '6b3 1M 预算下单次请求的输入规模确实超过 131072 单位',
    typeof big.totalTokens === 'number' && big.totalTokens > 131_072,
    `totalTokens=${String(big.totalTokens)} 预算=${String(big.budgetTokens)}`,
  );
  eq('6b3 1M 预算下不丢弃任何近期对话', big.stats.recentTurnsDropped, 0);

  // 反证：同一份输入配 131_072（旧硬上限）必须被裁剪
  const small = assembleLoopPrompt({
    persona,
    trigger,
    budgetTokens: 131_072,
    recentTurns,
    includePersona: true,
    recentTurnsOrder: 'oldest-first',
  });
  check(
    '6b3 反证：同一份输入在 131072 预算下被裁剪（丢弃数 > 0）',
    small.stats.recentTurnsDropped > 0,
    `dropped=${String(small.stats.recentTurnsDropped)} kept=${String(small.stats.recentTurnsKept)}`,
  );
  check(
    '6b3 反证：裁剪后总长被压回预算内',
    typeof small.totalTokens === 'number' && small.totalTokens <= 131_072,
    `totalTokens=${String(small.totalTokens)}`,
  );

  // 关键对照：两侧都用**独立构造**的 budget 值，不复用上面那个 big 对象。
  //
  // 为什么不能写成 `big.stats.recentTurnsKept > small.stats.recentTurnsKept`：
  // 那样只比较「1M 侧」与「128K 侧」，而 1M 侧预算被悄悄改小到 262_144 时
  // 比较结果仍是 40 > 31（真），发现不了。这里改成扫一组预算值，
  // 断言「保留条数随预算单调不减」——预算被改小的任何一处都会让某对比较翻掉。
  const keptByBudget = [65_536, 131_072, 262_144, 1_048_576].map((budget) => {
    const assembled = assembleLoopPrompt({
      persona,
      trigger,
      budgetTokens: budget,
      recentTurns,
      includePersona: true,
      recentTurnsOrder: 'oldest-first',
    });
    return { budget, kept: assembled.stats.recentTurnsKept };
  });
  check(
    '6b3 关键对照：保留条数随预算单调不减（64K < 128K ≤ 256K ≤ 1M）',
    keptByBudget[0].kept < keptByBudget[1].kept &&
      keptByBudget[1].kept <= keptByBudget[2].kept &&
      keptByBudget[2].kept <= keptByBudget[3].kept,
    keptByBudget.map((x) => `${x.budget}:${x.kept}`).join(' → '),
  );
  check(
    '6b3 关键对照：1M 预算下 40 条全部保留、64K 下明显少于它',
    keptByBudget[3].kept === 40 && keptByBudget[0].kept < 20,
    keptByBudget.map((x) => `${x.budget}:${x.kept}`).join(' → '),
  );
}

summary('模型感知的动态上下文窗口（纯逻辑单测）');
process.exitCode = exitCodeForFailures();
