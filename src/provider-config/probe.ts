/**
 * 有界模型元数据 GET（design.md §5 / §6）。
 *
 * 纪律：
 *   - 固定 GET；headers 只有 Accept / 鉴权头 / 本地固定 User-Agent。
 *     鉴权头按协议族选择（见 `deriveProbeHeaders`）：openai-compatible 用
 *     `Authorization: Bearer`，anthropic-messages 用 `x-api-key` +
 *     `anthropic-version`。
 *   - 总 deadline 10s（含 DNS/建连/TLS/响应流）；10s 内未完成即 abort。
 *   - 响应最多 1 MiB；Content-Length 提前拒绝，缺失/虚假长度按 chunk 累加。
 *   - 3xx 一律拒绝，不跟随重定向，不拿 Key 去别的域名。
 *   - 远端错误只投影状态码；**永不透传 body/headers**。
 *   - credential-echo 检查：模型 ID/名称里回显本次 Key → INVALID_SCHEMA。
 *   - 只支持 OpenAI-compatible `{data:[{id,name?}]}` 与 Anthropic
 *     `{data:[{id,display_name?}]}` 两种响应形状，不伪造模型。
 *     展示名优先取 `name`，缺失（含 null）时回退 `display_name` —— Anthropic
 *     用后者，部分混合网关又会同时给 `name`，所以按 `name` 优先。
 *   - 上下文窗口等**能力元数据**按白名单字段读取（见 `CONTEXT_WINDOW_FIELDS`），
 *     只记安全整数；字段非法时只丢弃该字段，不拒绝整条模型。
 */

import { WispError } from '../kernel/errors.js';
import {
  ANTHROPIC_VERSION,
  MODELS_MAX_COUNT,
  pickProbedContextWindow,
  pickProbedMaxOutputTokens,
  validateModelDisplayName,
  validateModelIdForCache,
  type CachedModel,
} from './schema.js';

export const PROBE_DEADLINE_MS = 10_000;
export const PROBE_MAX_BYTES = 1024 * 1024;
const USER_AGENT = 'wisp-kernel/0.1 (+provider-models-probe)';

export interface ProbeTarget {
  readonly providerId: string;
  readonly baseUrl: string;
  readonly modelsPath: string | null;
  /**
   * 协议族。决定探测请求用哪套鉴权头 —— 不区分协议的探测在
   * `anthropic-messages` 服务商上必然被 401，把「协议不匹配」
   * 误报成「密钥不对」。
   */
  readonly protocol?: 'openai-compatible' | 'anthropic-messages' | (string & {});
}

/**
 * 按协议构造探测请求的鉴权头。
 *
 * - `openai-compatible`：`Authorization: Bearer <key>`
 * - `anthropic-messages`：`x-api-key: <key>` + `anthropic-version`
 *   （与 `src/provider/anthropic-protocol.ts` 的真实调用侧保持一致）
 *
 * 省略 protocol 时按 `openai-compatible` 处理，保持既有调用点行为不变。
 */
export function deriveProbeHeaders(
  protocol: string | undefined,
  apiKey: string,
): Record<string, string> {
  // 空密钥 = 该协议声明了 `authMode: 'none'`。此时不能发 `Bearer ` 这种
  // 半截头：有的服务端见到空的 Authorization 会直接 401，把「无需鉴权」
  // 误报成「密钥不对」。
  if (apiKey === '') {
    return {
      accept: 'application/json',
      'user-agent': USER_AGENT,
    };
  }
  if (protocol === 'anthropic-messages') {
    return {
      accept: 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': ANTHROPIC_VERSION,
      'user-agent': USER_AGENT,
    };
  }
  return {
    accept: 'application/json',
    authorization: `Bearer ${apiKey}`,
    'user-agent': USER_AGENT,
  };
}

export interface ProbeResult {
  readonly models: readonly CachedModel[];
  readonly fetchedAtMs: number;
  readonly httpStatus: number;
  readonly latencyMs: number;
}

export type FetchLike = (
  url: string,
  init: {
    readonly method: string;
    readonly headers: Record<string, string>;
    readonly signal: AbortSignal;
    readonly redirect: 'manual';
  },
) => Promise<{
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  readonly body: ReadableStream<Uint8Array> | null;
  readonly arrayBuffer?: () => Promise<ArrayBuffer>;
}>;

/**
 * 派生最终 GET URL（§5.1）。
 *   - modelsPath === null：把 `models` 追加在完整基址路径之后
 *   - 以 `/` 开头：相对同一 origin 根路径
 *   - 否则：相对基址目录追加
 * 并在最后复核 origin 与 baseUrl 一致。
 */
export function deriveModelsUrl(target: ProbeTarget): string {
  const base = new URL(target.baseUrl);
  const basePath = base.pathname.replace(/\/+$/, '');
  const modelsPath = target.modelsPath;

  let finalPath: string;
  if (modelsPath === null) {
    // anthropic-messages 的模型列表端点遵循与真实调用侧（deriveMessagesUrl）
    // 完全相同的 `/v1` 折叠规则：末尾已经是 `/v1` 就只补 `/models`，
    // 否则补 `/v1/models`。必须复刻这条规则而不是无脑加 `/v1` —— presets 里
    // anthropic 变体的 baseUrl 形如 `https://api.deepseek.com/anthropic`，
    // 真实端点是 `…/anthropic/v1/models`；无脑拼 `/models` 会漏掉 `/v1`，
    // 无脑拼 `/v1/models` 又会在 `…/v1` 的基址上拼出 `…/v1/v1/models`。
    // 用户显式填了 modelsPath 时以用户为准（不改写）。
    if (target.protocol === 'anthropic-messages') {
      const trimmed = basePath.replace(/\/+$/, '');
      finalPath = /\/v1$/.test(trimmed) ? `${trimmed}/models` : `${trimmed}/v1/models`;
    } else {
      finalPath = `${basePath}/models`;
    }
  } else if (modelsPath.startsWith('/')) {
    finalPath = modelsPath;
  } else {
    finalPath = `${basePath}/${modelsPath}`;
  }
  // 折叠重复斜杠，但不动编码内容
  finalPath = finalPath.replace(/\/{2,}/g, '/');
  if (!finalPath.startsWith('/')) finalPath = `/${finalPath}`;

  const url = new URL(`${base.protocol}//${base.host}${finalPath}`);
  if (url.origin !== base.origin) {
    throw new WispError('PROVIDER_MODELS_PATH_INVALID', '模型列表路径的 origin 与 baseUrl 不一致', {
      field: 'modelsPath',
      reason: 'ORIGIN_MISMATCH',
    });
  }
  return url.toString();
}

interface ProbeOptions {
  readonly fetchImpl?: FetchLike;
  readonly deadlineMs?: number;
  readonly maxBytes?: number;
  /** 内核已知的 Key 集合来源（用于 credential-echo 检查）。 */
  readonly knownSecrets?: () => readonly string[];
  readonly now?: () => number;
  /** 外部中止（halt / stop / 连接配置变化）。必须真正终止请求，不等 10s。 */
  readonly signal?: AbortSignal;
}

/** 执行一次有界 GET。成功返回解析后的模型列表；失败抛稳定码。 */
export async function fetchModels(
  target: ProbeTarget,
  apiKey: string,
  options: ProbeOptions = {},
): Promise<ProbeResult> {
  const fetchImpl = options.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
  const deadlineMs = options.deadlineMs ?? PROBE_DEADLINE_MS;
  const maxBytes = options.maxBytes ?? PROBE_MAX_BYTES;
  const now = options.now ?? (() => Date.now());

  const url = deriveModelsUrl(target);
  const startedAt = now();
  const controller = new AbortController();
  let timedOut = false;
  let abortedExternally = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, deadlineMs);

  const externalSignal = options.signal;
  const onExternalAbort = (): void => {
    abortedExternally = true;
    controller.abort();
  };
  if (externalSignal !== undefined) {
    if (externalSignal.aborted) {
      clearTimeout(timer);
      throw abortError(target.providerId);
    }
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  /** 判断当前的中止来源，给出对应稳定码（不把 halt 伪装成超时）。 */
  const classifyAbort = (): WispError => {
    if (abortedExternally) return abortError(target.providerId);
    if (timedOut) return timeoutError(target.providerId);
    return new WispError('PROVIDER_NETWORK_FAILED', '无法连接模型服务', {
      providerId: target.providerId,
      retryable: true,
      canManuallySpecifyModel: true,
    });
  };

  try {
    let response;
    try {
      response = await fetchImpl(url, {
        method: 'GET',
        // 鉴权头按协议族选择：anthropic-messages 不认 Bearer，
        // 用 Bearer 去打必然 401，会被误报成「密钥不对」。
        headers: deriveProbeHeaders(target.protocol, apiKey),
        signal: controller.signal,
        redirect: 'manual',
      });
    } catch {
      throw classifyAbort();
    }

    const status = response.status;
    // 3xx：明确拒绝，不跟随
    if (status >= 300 && status < 400) {
      throw new WispError('PROVIDER_REDIRECT_REJECTED', '模型列表端点要求重定向，已拒绝', {
        providerId: target.providerId,
        retryable: false,
        canManuallySpecifyModel: true,
        httpStatus: status,
      });
    }
    if (status === 401 || status === 403) {
      throw new WispError('PROVIDER_AUTH_FAILED', '模型服务拒绝了该密钥', {
        providerId: target.providerId,
        httpStatus: status,
        retryable: false,
        canManuallySpecifyModel: true,
      });
    }
    if (status === 404) {
      throw new WispError('PROVIDER_MODELS_NOT_FOUND', '该服务没有公开的模型列表端点，可手填模型 ID', {
        providerId: target.providerId,
        httpStatus: status,
        retryable: false,
        canManuallySpecifyModel: true,
      });
    }
    if (status === 429) {
      throw new WispError('PROVIDER_RATE_LIMITED', '模型服务限流，请稍后重试', {
        providerId: target.providerId,
        httpStatus: status,
        retryable: true,
        canManuallySpecifyModel: true,
      });
    }
    if (status !== 200) {
      throw new WispError('PROVIDER_HTTP_FAILED', `模型服务返回非预期状态 ${status}`, {
        providerId: target.providerId,
        httpStatus: status,
        retryable: status >= 500,
        canManuallySpecifyModel: true,
      });
    }

    const contentLength = response.headers.get('content-length');
    if (contentLength !== null) {
      const declared = Number(contentLength);
      if (Number.isFinite(declared) && declared > maxBytes) {
        throw tooLarge(target.providerId);
      }
    }

    const body = await readBounded(
      response,
      maxBytes,
      target.providerId,
      controller,
      () => timedOut,
      () => abortedExternally,
    );

    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      throw new WispError('PROVIDER_MODELS_NON_JSON', '模型列表响应不是 JSON', {
        providerId: target.providerId,
        reason: 'NOT_JSON',
        canManuallySpecifyModel: true,
      });
    }

    const models = parseModelsPayload(parsed, target.providerId, options.knownSecrets ?? (() => []), apiKey);
    const latencyMs = now() - startedAt;
    return { models, fetchedAtMs: now(), httpStatus: status, latencyMs };
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener('abort', onExternalAbort);
  }
}

/** `provider.test`：同一派生 URL + 有界 GET，只返回状态/延迟/模型数，不更新缓存。 */
export async function probeProvider(
  target: ProbeTarget,
  apiKey: string,
  options: ProbeOptions = {},
): Promise<{
  readonly httpStatus: number;
  readonly latencyMs: number;
  readonly modelCount: number;
}> {
  const result = await fetchModels(target, apiKey, options);
  return {
    httpStatus: result.httpStatus,
    latencyMs: result.latencyMs,
    modelCount: result.models.length,
  };
}

function timeoutError(providerId: string): WispError {
  return new WispError('PROVIDER_TIMEOUT', '访问模型服务超时', {
    providerId,
    retryable: true,
    canManuallySpecifyModel: true,
  });
}

/** 急停 / 停止时取消在途探测：明确说"被取消"，不伪装成超时。 */
function abortError(providerId: string): WispError {
  return new WispError('PROVIDER_PROBE_BUSY', '模型探测已被内核取消（急停或停止）', {
    providerId,
    retryable: true,
    canManuallySpecifyModel: true,
  });
}

function tooLarge(providerId: string): WispError {
  return new WispError('PROVIDER_RESPONSE_TOO_LARGE', '模型列表响应超过 1 MiB 上限', {
    providerId,
    reason: 'SIZE',
    canManuallySpecifyModel: true,
  });
}

async function readBounded(
  response: Awaited<ReturnType<FetchLike>>,
  maxBytes: number,
  providerId: string,
  controller: AbortController,
  timedOut: () => boolean,
  abortedExternally: () => boolean,
): Promise<string> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  if (response.body === null) {
    // 退化：没有流式 body 时用 arrayBuffer（仍然限长）
    const buffer = await (response.arrayBuffer?.() ?? Promise.resolve(new ArrayBuffer(0)));
    if (buffer.byteLength > maxBytes) throw tooLarge(providerId);
    return Buffer.from(buffer).toString('utf8');
  }
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        controller.abort();
        throw tooLarge(providerId);
      }
      chunks.push(value);
    }
  } catch (err: unknown) {
    if (err instanceof WispError) throw err;
    if (abortedExternally()) throw abortError(providerId);
    if (timedOut()) throw timeoutError(providerId);
    throw new WispError('PROVIDER_NETWORK_FAILED', '读取模型列表响应失败', {
      providerId,
      retryable: true,
      canManuallySpecifyModel: true,
    });
  } finally {
    try {
      await reader.cancel();
    } catch {
      /* 已结束 */
    }
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8');
}

/**
 * 解析 `/models` 响应体（导出供测试直接覆盖各字段的提取与降级纪律）。
 *
 * 纪律见文件头：只读白名单字段、只记安全整数、脏字段只丢掉该字段。
 */
export function parseModelsPayload(
  payload: unknown,
  providerId: string,
  knownSecrets: () => readonly string[],
  currentKey: string,
): CachedModel[] {
  const invalid = (reason: string): never => {
    throw new WispError('PROVIDER_MODELS_INVALID_SCHEMA', '模型列表格式不符合预期（需要 { data: [{ id, name? | display_name? }] }）', {
      providerId,
      reason,
      canManuallySpecifyModel: true,
    });
  };

  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    invalid('NOT_OBJECT');
  }
  const data = (payload as Record<string, unknown>)['data'];
  if (!Array.isArray(data)) invalid('NO_DATA_ARRAY');
  const list = data as unknown[];
  if (list.length > MODELS_MAX_COUNT) invalid('TOO_MANY_MODELS');

  const secrets = new Set<string>([currentKey]);
  for (const value of knownSecrets()) secrets.add(value);

  const models: CachedModel[] = [];
  const seen = new Set<string>();
  for (const entry of list) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) invalid('BAD_ENTRY');
    const record = entry as Record<string, unknown>;
    const rawId = record['id'];
    if (typeof rawId !== 'string') invalid('BAD_ID');
    let id = '';
    let displayName: string | undefined;
    let failedReason: 'BAD_ID' | 'BAD_DISPLAY_NAME' | null = null;
    try {
      id = validateModelIdForCache(rawId);
    } catch {
      failedReason = 'BAD_ID';
    }
    if (failedReason === null) {
      // openai-compatible 用 `name`，anthropic-messages 用 `display_name`。
      // 只读 `name` 会让 Anthropic 的展示名被静默丢弃、界面回退显示裸 id。
      // 判据用 `== null`（而非 `=== undefined`）：混合网关/代理会返回 `name: null`，
      // 严格判 undefined 会把这种情况下的 `display_name` 一起跳过。
      const rawDisplayName = record['name'] == null ? record['display_name'] : record['name'];
      try {
        displayName = validateModelDisplayName(rawDisplayName);
      } catch {
        // 展示名非法时**丢弃展示名、保留模型**：id 是缓存与调用的唯一依据，
        // 因为展示名超长/含控制字符就把整条模型拒掉，等于让远端用一条脏字符串
        // 杀掉一个可用模型。这里只降级展示，不整条失败，也不会把脏字符串
        // 放进缓存/DTO。
        displayName = undefined;
      }
    }
    if (failedReason !== null) invalid(failedReason);
    // credential-echo：远端在模型 ID/名称里回显密钥 → 拒绝（不进入缓存/DTO）
    if (containsSecret(id, secrets) || (displayName !== undefined && containsSecret(displayName, secrets))) {
      invalid('CREDENTIAL_ECHO');
    }
    if (seen.has(id)) continue;
    seen.add(id);
    // 能力元数据：按固定优先级逐字段取第一个**可采信**的正安全整数。
    // 全部非法/缺失 → 不挂属性（`exactOptionalPropertyTypes`），模型照样保留。
    const contextWindowTokens = extractContextWindow(record);
    const maxOutputTokens = extractMaxOutputTokens(record);
    models.push({
      id,
      ...(displayName === undefined ? {} : { displayName }),
      ...(contextWindowTokens === undefined ? {} : { contextWindowTokens }),
      ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
    });
  }
  return models;
}

/**
 * 远端 `/models` 里上下文窗口字段的**固定读取优先级**。
 *
 * 顺序不是随意排的：OpenRouter / SiliconFlow / OneAPI 等聚合网关用
 * `context_length`；vLLM / TGI 用 `max_model_len`；Ollama 的 OpenAI 兼容层
 * 用 `context_window`；部分网关用 `max_input_tokens` / `input_token_limit` /
 * `max_context_tokens`。同一个响应里若出现多个，取**更靠前**的那个，
 * 避免不同字段口径打架时结果随对象键序漂移。
 */
export const CONTEXT_WINDOW_FIELDS = [
  'context_length',
  'context_window',
  'max_model_len',
  'max_input_tokens',
  'input_token_limit',
  'max_context_tokens',
] as const;

/** 嵌套在 `top_provider` 下的备用位置（OpenRouter 形状）。 */
export const TOP_PROVIDER_CONTEXT_FIELD = 'context_length';

/** 输出上限字段的固定读取优先级。 */
export const MAX_OUTPUT_FIELDS = [
  'max_output_tokens',
  'output_token_limit',
  'max_completion_tokens',
] as const;

/** 嵌套在 `top_provider` 下的输出上限字段。 */
export const TOP_PROVIDER_MAX_OUTPUT_FIELD = 'max_completion_tokens';

function extractContextWindow(record: Record<string, unknown>): number | undefined {
  for (const field of CONTEXT_WINDOW_FIELDS) {
    const picked = pickProbedContextWindow(record[field]);
    if (picked !== undefined) return picked;
  }
  const topProvider = record['top_provider'];
  if (isPlainRecord(topProvider)) {
    const picked = pickProbedContextWindow(topProvider[TOP_PROVIDER_CONTEXT_FIELD]);
    if (picked !== undefined) return picked;
  }
  return undefined;
}

function extractMaxOutputTokens(record: Record<string, unknown>): number | undefined {
  for (const field of MAX_OUTPUT_FIELDS) {
    const picked = pickProbedMaxOutputTokens(record[field]);
    if (picked !== undefined) return picked;
  }
  const topProvider = record['top_provider'];
  if (isPlainRecord(topProvider)) {
    const picked = pickProbedMaxOutputTokens(topProvider[TOP_PROVIDER_MAX_OUTPUT_FIELD]);
    if (picked !== undefined) return picked;
  }
  return undefined;
}

/**
 * 安全的 PlainObject 判定。
 *
 * 只接受原型为 `Object.prototype` / `null` 的对象：远端 JSON 解析出来必然是
 * 这两种之一，但 `Array` / 类实例会被下面的下标读取当成普通记录，
 * 从而把 `top_provider[0]` 之类的无意义值读成窗口。
 */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * 判断远端字符串是否回显了某个已知密钥（P1-5）。
 *
 * 规则与理由：
 *   - 长 Key（≥8）：子串匹配即可，误报率极低。
 *   - 短 Key（1–7）：子串匹配会把普通模型 ID 误判成泄漏，因此只做**整串相等**
 *     与「端点/分隔符边界上的完整出现」。`validateSecretValue` 允许最短 1 字节，
 *     所以这一段不能省：长度 1–7 的 Key 被回显同样必须拦下。
 */
function containsSecret(text: string, secrets: ReadonlySet<string>): boolean {
  for (const secret of secrets) {
    if (secret === '') continue;
    if (secret.length >= 8) {
      if (text.includes(secret)) return true;
      continue;
    }
    // 短 Key：整串相等，或作为独立 token 出现（被常见分隔符包围）
    if (text === secret) return true;
    const boundary = /(^|[^A-Za-z0-9_-])/;
    const index = text.indexOf(secret);
    if (index < 0) continue;
    let cursor = index;
    while (cursor >= 0) {
      const before = cursor === 0 ? '' : text[cursor - 1];
      const afterIndex = cursor + secret.length;
      const after = afterIndex >= text.length ? '' : text[afterIndex];
      const beforeOk = before === '' || boundary.test(before as string);
      const afterOk = after === '' || /[^A-Za-z0-9_-]/.test(after as string);
      if (beforeOk && afterOk) return true;
      cursor = text.indexOf(secret, cursor + 1);
    }
  }
  return false;
}
