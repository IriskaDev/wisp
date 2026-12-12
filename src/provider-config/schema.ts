/**
 * 提供商配置 schema（design.md §2.1 / §4.3）。
 *
 * 纪律：
 *   - `providers.json` **只存 `secretRef` 引用**，任何字段都不含密钥本体（§2.1）。
 *   - 存储对象与对外 DTO 是不同类型；本文件只负责存储对象与输入校验，
 *     外发投影在 `service.ts`。
 *   - 固定对象一律拒绝未知字段；非法值直接失败，不做静默兜底。
 */

import { WispError } from '../kernel/errors.js';
import { isNonNegativeSafeInt, isPlainObject, isPositiveSafeInt } from '../kernel/fsutil.js';
import {
  codePointLength,
  hasControlChars,
  MAX_CONTEXT_WINDOW_TOKENS,
  MAX_OUTPUT_TOKENS_LIMIT,
} from '../entity/schema.js';

export const PROVIDERS_SCHEMA_VERSION = 1;
export const PROVIDERS_MAX_FILE_BYTES = 4 * 1024 * 1024;

export const PROVIDER_ID_RE = /^p-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const SECRET_REF_RE = /^secret:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export const SECRET_VALUE_MIN_BYTES = 1;
export const SECRET_VALUE_MAX_BYTES = 4096;
export const DISPLAY_NAME_MAX = 80;
export const BASE_URL_MAX = 2048;
export const MODELS_PATH_MAX = 1024;
export const MODELS_MAX_COUNT = 2048;
export const MODEL_NAME_MAX = 128;

export interface PresetBinding {
  readonly familyId: string;
  readonly variantId: string;
}

/**
 * 已缓存的模型条目。
 *
 * `contextWindowTokens` / `maxOutputTokens` 是从远端 `/models` 响应里**按白名单
 * 提取的安全整数**（见 `probe.ts` `parseModelsPayload`），用于「自动跟随模型」
 * 的第二级解析（`provider-probe`）。它们**可选**：
 *   - 官方 OpenAI / DeepSeek / Anthropic 的 `/models` 根本不返回窗口字段；
 *   - 旧版 `providers.json` 里也没有这两个字段。
 *
 * 严格遵守 `exactOptionalPropertyTypes`：无合法值时**不挂属性**，
 * 绝不写 `{ contextWindowTokens: undefined }`。
 */
export interface CachedModel {
  readonly id: string;
  readonly displayName?: string;
  readonly contextWindowTokens?: number;
  readonly maxOutputTokens?: number;
}

export interface ModelsCache {
  readonly forConnectionRevision: number;
  readonly fetchedAtMs: number;
  readonly models: readonly CachedModel[];
}

export interface LastModelsError {
  readonly code: string;
  readonly atMs: number;
  readonly httpStatus?: number;
}

/**
 * 提供商协议 id。
 *
 * 内置两个（`openai-compatible` / `anthropic-messages`），插件还可注册任意
 * 合法 slug。**读宽写严**：读取持久文件时不因为协议当前未注册就判损坏
 * （否则禁用插件会让整个内核启动失败），写入/新建时才要求协议已注册。
 */
export type BuiltinProviderProtocol = 'openai-compatible' | 'anthropic-messages';
export type ProviderProtocol = BuiltinProviderProtocol | (string & {});

export const PROVIDER_PROTOCOLS: readonly BuiltinProviderProtocol[] = Object.freeze([
  'openai-compatible',
  'anthropic-messages',
]);

/**
 * 持久化协议 id 的语法约束。
 *
 * 与 `validateProviderId` 的 slug 口径一致：ASCII、1–64 位。**可见性**校验
 * （这个协议此刻有没有实现）不在 schema 层做 —— 那是 `ProviderService`
 * 结合 `LlmProtocolRegistry` 的职责。
 */
export const PROTOCOL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * 协议 / 插件 / 预设 id 的完整合法性判定：语法 + **禁连续 `..`**。
 *
 * `PROTOCOL_ID_RE` 单独用是历史包袱（正则里表达「不得含 `..`」要写 lookahead，
 * 可读性差），但允许 `a..b` 这类 id 会让「同一个字符串」在不同解析路径下有
 * 不同含义（路径规范化、URL segment、某些 glob 实现都会折叠 `..`）。id 不该
 * 有这种歧义，所以在词法入口统一拒掉。
 *
 * 新代码请用这个函数；`PROTOCOL_ID_RE` 保留给「只做语法初筛」的老调用点。
 */
export function isValidEntityId(value: unknown): value is string {
  return typeof value === 'string' && PROTOCOL_ID_RE.test(value) && !value.includes('..');
}

/** 内置协议，用于「读宽」时既不需要查注册表也不需要信任文件内容。 */
export function isBuiltinProviderProtocol(value: string): value is BuiltinProviderProtocol {
  return value === 'openai-compatible' || value === 'anthropic-messages';
}

/** Anthropic Messages API 要求的版本头值。 */
export const ANTHROPIC_VERSION = '2023-06-01';

export interface ProviderRecord {
  readonly id: string;
  readonly version: number;
  readonly connectionRevision: number;
  readonly displayName: string;
  readonly protocol: ProviderProtocol;
  readonly baseUrl: string;
  readonly modelsPath: string | null;
  readonly preset: PresetBinding | null;
  readonly secretRef: string | null;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly modelsCache: ModelsCache | null;
  readonly lastModelsError: LastModelsError | null;
}

export interface ProvidersDocument {
  readonly schemaVersion: 1;
  readonly revision: number;
  readonly providers: readonly ProviderRecord[];
}

export const EMPTY_PROVIDERS_DOCUMENT: ProvidersDocument = Object.freeze({
  schemaVersion: 1,
  revision: 0,
  providers: Object.freeze([]),
});

function invalid(field: string, reason: string, message: string): never {
  throw new WispError('INVALID_PARAMS', message, { field, reason });
}

// ---------------------------------------------------------------------------
// 输入校验
// ---------------------------------------------------------------------------

/** 名称归一化只用于唯一性比较，不改保留的显示文本（§2.1）。 */
export function normalizeNameForCompare(text: string): string {
  return text.trim().normalize('NFKC').toLowerCase();
}

export function validateDisplayName(raw: unknown): string {
  if (typeof raw !== 'string') {
    invalid('displayName', 'TYPE', 'displayName 必须是字符串');
  }
  const trimmed = raw.trim();
  const len = codePointLength(trimmed);
  if (len < 1 || len > DISPLAY_NAME_MAX) {
    invalid('displayName', 'LENGTH', `displayName 长度必须是 1–${DISPLAY_NAME_MAX} code points`);
  }
  if (hasControlChars(trimmed)) {
    invalid('displayName', 'CONTROL_CHARS', 'displayName 含控制字符');
  }
  return trimmed;
}

/**
 * 主机名是否是**字面量**回环地址。
 *
 * 只认 IP 字面量：`127.0.0.0/8`（用 `127.0.0.1` 代表）、`::1`。
 *
 * **不认 `localhost`**（第 2 轮复审 B2-P1-7）：它是主机名，走系统解析器，
 * 受 hosts 文件、DNS、代理设置影响。明文 HTTP 允许 `localhost` 等于允许
 * "任何能把该名字解析到别处的人"接收 Bearer 密钥。
 * 若用户确实想用 `localhost`，必须显式写成 `http://127.0.0.1:PORT/...`。
 */
export function isLoopbackHost(hostname: string): boolean {
  if (hostname === '::1' || hostname === '[::1]') return true;
  const match = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  if (match === null) return false;
  // 127.0.0.0/8 全是回环，但只允许 127.0.0.1 —— 与 design §5.1 的意图对齐，
  // 避免把 127.x.x.x 的其它地址当作"显然安全"。
  return hostname === '127.0.0.1';
}

/** 用于错误提示：说明为什么某个主机名不能走明文。 */
export function loopbackExplanation(hostname: string): string {
  if (hostname.toLowerCase() === 'localhost') {
    return 'localhost 是主机名而不是回环字面量，请改用 http://127.0.0.1:<端口> 或把基址改成 https';
  }
  return '明文 http 只允许 127.0.0.1 或 [::1] 字面量';
}

/**
 * 基址校验（§5.1）：必须有 hostname，无 username/password/query/fragment，
 * 远程只允许 HTTPS，明文 HTTP 仅限 loopback。
 */
export function validateBaseUrl(raw: unknown): string {
  if (typeof raw !== 'string') {
    invalid('baseUrl', 'TYPE', 'baseUrl 必须是字符串');
  }
  if (raw.length < 1 || raw.length > BASE_URL_MAX) {
    invalid('baseUrl', 'LENGTH', `baseUrl 长度必须是 1–${BASE_URL_MAX} 字符`);
  }
  if (/[\u0000-\u0020\u007f]/.test(raw)) {
    invalid('baseUrl', 'WHITESPACE_OR_CONTROL', 'baseUrl 不能含空白或控制字符');
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    invalid('baseUrl', 'URL_INVALID', 'baseUrl 不是合法 URL');
  }
  if (url.username !== '' || url.password !== '') {
    invalid('baseUrl', 'URL_CREDENTIALS', 'baseUrl 不能含用户名或密码');
  }
  if (url.search !== '' || url.hash !== '') {
    invalid('baseUrl', 'URL_QUERY_OR_FRAGMENT', 'baseUrl 不能含 query 或 fragment');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    invalid('baseUrl', 'URL_SCHEME', 'baseUrl 只能是 https（或 loopback 的 http）');
  }
  if (url.protocol === 'http:' && !isLoopbackHost(url.hostname)) {
    invalid('baseUrl', 'URL_PLAINTEXT', `明文 http 被拒绝：${loopbackExplanation(url.hostname)}`);
  }
  if (url.hostname === '') {
    invalid('baseUrl', 'URL_HOST', 'baseUrl 必须有 hostname');
  }
  // 规范化存储值：去掉末尾斜杠，但保留版本/兼容路径
  let normalized = url.toString();
  while (normalized.endsWith('/')) normalized = normalized.slice(0, -1);
  if (normalized === `${url.protocol}//${url.host}`) {
    // 只有 origin：保留原样（不带末尾斜杠）
    return normalized;
  }
  return normalized;
}

/** 模型列表路径校验（§5.1）：只能是路径，不能跨 origin，不能有穿越段。 */
export function validateModelsPath(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'string') {
    invalid('modelsPath', 'TYPE', 'modelsPath 必须是字符串或 null');
  }
  if (raw.length < 1 || raw.length > MODELS_PATH_MAX) {
    invalid('modelsPath', 'LENGTH', `modelsPath 长度必须是 1–${MODELS_PATH_MAX} 字符`);
  }
  if (/[\u0000-\u0020\u007f]/.test(raw)) {
    invalid('modelsPath', 'WHITESPACE_OR_CONTROL', 'modelsPath 不能含空白或控制字符');
  }
  if (raw.includes('\\')) {
    invalid('modelsPath', 'BACKSLASH', 'modelsPath 不能含反斜杠');
  }
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(raw)) {
    invalid('modelsPath', 'SCHEME', 'modelsPath 不能含 scheme');
  }
  if (raw.startsWith('//')) {
    invalid('modelsPath', 'PROTOCOL_RELATIVE', 'modelsPath 不能以 // 起始');
  }
  if (raw.includes('?') || raw.includes('#')) {
    invalid('modelsPath', 'QUERY_OR_FRAGMENT', 'modelsPath 不能含 query 或 fragment');
  }
  for (const segment of raw.split('/')) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      invalid('modelsPath', 'ENCODING', 'modelsPath 含非法百分号编码');
    }
    if (decoded === '.' || decoded === '..') {
      invalid('modelsPath', 'TRAVERSAL', 'modelsPath 不能含 . 或 .. 路径段');
    }
  }
  return raw;
}

export function validateModelIdForCache(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new Error('模型 ID 必须是字符串');
  }
  const len = codePointLength(raw);
  if (len < 1 || len > 128) throw new Error('模型 ID 长度必须是 1–128 code points');
  if (hasControlChars(raw)) throw new Error('模型 ID 含控制字符');
  return raw;
}

export function validateModelDisplayName(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string') throw new Error('模型名称必须是字符串');
  const len = codePointLength(raw);
  if (len < 1 || len > MODEL_NAME_MAX) throw new Error('模型名称超长');
  if (hasControlChars(raw)) throw new Error('模型名称含控制字符');
  return raw;
}

/**
 * 探测到的上下文窗口下界。
 *
 * 小于 1024 的值一律不采信：实测多个网关把「未知」写成 `0` / `1` / `-1`
 * 之类的占位值，采信后会让「自动」比 fallback 还保守，等于把已知模型
 * 打回 1K 窗口。真正的 1K 级窗口在 LLM 里已无实用意义。
 */
export const PROBED_CONTEXT_WINDOW_MIN = 1024;

/**
 * 从远端字段值提取**可信的**上下文窗口整数。
 *
 * 返回 `undefined` 表示「这个值不可采信」，调用方应**只丢弃该字段**，
 * 而不是拒绝整条模型 —— 远端脏字段不该杀掉一个可用模型。
 * 只接受正安全整数且落在 `[PROBED_CONTEXT_WINDOW_MIN, MAX_CONTEXT_WINDOW_TOKENS]`。
 */
export function pickProbedContextWindow(raw: unknown): number | undefined {
  if (!isPositiveSafeInt(raw)) return undefined;
  if (raw < PROBED_CONTEXT_WINDOW_MIN || raw > MAX_CONTEXT_WINDOW_TOKENS) return undefined;
  return raw;
}

/** 同上，输出 token 上限：落在 `[1, MAX_OUTPUT_TOKENS_LIMIT]`。 */
export function pickProbedMaxOutputTokens(raw: unknown): number | undefined {
  if (!isPositiveSafeInt(raw)) return undefined;
  if (raw > MAX_OUTPUT_TOKENS_LIMIT) return undefined;
  return raw;
}

/** 密钥输入校验（§4.3）实现在 secrets/store.ts，掩码实现在 secrets/mask.ts。 */
export { validateSecretValue } from '../secrets/store.js';
export { maskSecret } from '../secrets/mask.js';

// ---------------------------------------------------------------------------
// 持久文档解析
// ---------------------------------------------------------------------------

export function parseProvidersDocument(text: string, where: string): ProvidersDocument {
  if (Buffer.byteLength(text, 'utf8') > PROVIDERS_MAX_FILE_BYTES) {
    throw new WispError('PROVIDER_STORE_CORRUPT', `${where} 超过 ${PROVIDERS_MAX_FILE_BYTES} 字节上限`, {
      stage: 'load',
      reason: 'FILE_TOO_LARGE',
    });
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new WispError('PROVIDER_STORE_CORRUPT', `${where} 不是合法 JSON`, {
      stage: 'load',
      reason: 'NOT_JSON',
    });
  }
  return parseProvidersDocumentValue(raw, where);
}

export function parseProvidersDocumentValue(raw: unknown, where: string): ProvidersDocument {
  const corrupt = (reason: string, detail: string): never => {
    throw new WispError('PROVIDER_STORE_CORRUPT', `${where} 非法：${detail}`, {
      stage: 'load',
      reason,
    });
  };
  if (!isPlainObject(raw)) corrupt('SHAPE', '顶层必须是对象');
  const doc = raw as Record<string, unknown>;
  for (const key of Object.keys(doc)) {
    if (key !== 'schemaVersion' && key !== 'revision' && key !== 'providers') {
      corrupt('UNKNOWN_FIELD', `含未知字段 ${key}`);
    }
  }
  if (doc['schemaVersion'] !== PROVIDERS_SCHEMA_VERSION) {
    corrupt('SCHEMA_VERSION', 'schemaVersion 必须是 1');
  }
  if (!isNonNegativeSafeInt(doc['revision'])) corrupt('REVISION', 'revision 必须是非负安全整数');
  const list = doc['providers'];
  if (!Array.isArray(list)) corrupt('PROVIDERS', 'providers 必须是数组');

  const seenIds = new Set<string>();
  const seenNames = new Set<string>();
  const providers: ProviderRecord[] = [];
  for (const entry of list as unknown[]) {
    const record = parseProviderRecord(entry, where, corrupt);
    if (seenIds.has(record.id)) corrupt('DUPLICATE_ID', `重复的 provider id ${record.id}`);
    seenIds.add(record.id);
    const nameKey = normalizeNameForCompare(record.displayName);
    if (seenNames.has(nameKey)) corrupt('DUPLICATE_NAME', `重复的提供商名称 ${record.displayName}`);
    seenNames.add(nameKey);
    providers.push(record);
  }
  return {
    schemaVersion: PROVIDERS_SCHEMA_VERSION,
    revision: doc['revision'] as number,
    providers,
  };
}

function parseProviderRecord(
  raw: unknown,
  where: string,
  corrupt: (reason: string, detail: string) => never,
): ProviderRecord {
  if (!isPlainObject(raw)) corrupt('RECORD_SHAPE', 'providers 单项必须是对象');
  const rec = raw as Record<string, unknown>;
  const allowed = [
    'id',
    'version',
    'connectionRevision',
    'displayName',
    'protocol',
    'baseUrl',
    'modelsPath',
    'preset',
    'secretRef',
    'createdAtMs',
    'updatedAtMs',
    'modelsCache',
    'lastModelsError',
  ];
  for (const key of Object.keys(rec)) {
    if (!allowed.includes(key)) corrupt('UNKNOWN_FIELD', `提供商记录含未知字段 ${key}`);
  }
  if (typeof rec['id'] !== 'string' || !PROVIDER_ID_RE.test(rec['id'])) {
    corrupt('ID', 'id 必须是 p-<uuid v4>');
  }
  if (!isPositiveSafeInt(rec['version'])) corrupt('VERSION', 'version 必须是正整数');
  if (!isPositiveSafeInt(rec['connectionRevision'])) {
    corrupt('CONNECTION_REVISION', 'connectionRevision 必须是正整数');
  }
  if (typeof rec['displayName'] !== 'string') corrupt('DISPLAY_NAME', 'displayName 必须是字符串');
  if (normalizeNameForCompare(rec['displayName'] as string) === '') {
    corrupt('DISPLAY_NAME', 'displayName 不能为空');
  }
  const protocolRaw = rec['protocol'];
  if (typeof protocolRaw !== 'string' || !PROTOCOL_ID_RE.test(protocolRaw)) {
    // 读宽：只校验 id 语法，不要求当前已注册 —— 插件被禁用时历史配置必须仍能加载。
    corrupt('PROTOCOL', 'protocol 必须是 1–64 位 ASCII slug');
  }
  const protocol = protocolRaw as ProviderProtocol;
  if (typeof rec['baseUrl'] !== 'string' || rec['baseUrl'] === '') {
    corrupt('BASE_URL', 'baseUrl 必须是非空字符串');
  }
  const modelsPath = rec['modelsPath'];
  if (modelsPath !== null && typeof modelsPath !== 'string') {
    corrupt('MODELS_PATH', 'modelsPath 必须是字符串或 null');
  }
  if (!isNonNegativeSafeInt(rec['createdAtMs'])) corrupt('CREATED_AT', 'createdAtMs 非法');
  if (!isNonNegativeSafeInt(rec['updatedAtMs'])) corrupt('UPDATED_AT', 'updatedAtMs 非法');

  const secretRef = rec['secretRef'];
  if (secretRef !== null && (typeof secretRef !== 'string' || !SECRET_REF_RE.test(secretRef))) {
    corrupt('SECRET_REF', 'secretRef 必须是 null 或 secret:<uuid v4>');
  }

  const preset = parsePresetBinding(rec['preset']);
  const modelsCache = parseModelsCache(rec['modelsCache']);
  const lastModelsError = parseLastModelsError(rec['lastModelsError']);

  return {
    id: rec['id'] as string,
    version: rec['version'] as number,
    connectionRevision: rec['connectionRevision'] as number,
    displayName: rec['displayName'] as string,
    protocol,
    baseUrl: rec['baseUrl'] as string,
    modelsPath: modelsPath as string | null,
    preset,
    secretRef: secretRef as string | null,
    createdAtMs: rec['createdAtMs'] as number,
    updatedAtMs: rec['updatedAtMs'] as number,
    modelsCache,
    lastModelsError,
  };
}

export function parsePresetBinding(raw: unknown): PresetBinding | null {
  if (raw === null || raw === undefined) return null;
  if (!isPlainObject(raw)) {
    throw new WispError('INVALID_PARAMS', 'preset 必须是对象或 null', {
      field: 'preset',
      reason: 'SHAPE',
    });
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (key !== 'familyId' && key !== 'variantId') {
      throw new WispError('INVALID_PARAMS', `preset 含未知字段：${key}`, {
        field: 'preset',
        reason: 'UNKNOWN_FIELD',
      });
    }
  }
  const familyId = obj['familyId'];
  const variantId = obj['variantId'];
  if (typeof familyId !== 'string' || familyId === '' || familyId.length > 64) {
    throw new WispError('INVALID_PARAMS', 'preset.familyId 非法', {
      field: 'preset.familyId',
      reason: 'SHAPE',
    });
  }
  if (typeof variantId !== 'string' || variantId === '' || variantId.length > 64) {
    throw new WispError('INVALID_PARAMS', 'preset.variantId 非法', {
      field: 'preset.variantId',
      reason: 'SHAPE',
    });
  }
  return { familyId, variantId };
}

function parseModelsCache(raw: unknown): ModelsCache | null {
  if (raw === null || raw === undefined) return null;
  if (!isPlainObject(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const forConnectionRevision = obj['forConnectionRevision'];
  const fetchedAtMs = obj['fetchedAtMs'];
  const modelsRaw = obj['models'];
  if (!isPositiveSafeInt(forConnectionRevision)) return null;
  if (!isNonNegativeSafeInt(fetchedAtMs)) return null;
  if (!Array.isArray(modelsRaw)) return null;
  const models: CachedModel[] = [];
  const seen = new Set<string>();
  for (const entry of modelsRaw as unknown[]) {
    if (!isPlainObject(entry)) return null;
    const id = (entry as Record<string, unknown>)['id'];
    const name = (entry as Record<string, unknown>)['displayName'];
    if (typeof id !== 'string') return null;
    if (seen.has(id)) continue;
    seen.add(id);
    // 能力字段与 `displayName` 同一套降级纪律：**非法值只丢弃该字段**，
    // 绝不因此丢掉整条模型，更不因此拒绝整份 `providers.json`
    // —— 旧文件没有这些键同样要无感加载。
    const contextWindowTokens = pickProbedContextWindow(
      (entry as Record<string, unknown>)['contextWindowTokens'],
    );
    const maxOutputTokens = pickProbedMaxOutputTokens(
      (entry as Record<string, unknown>)['maxOutputTokens'],
    );
    models.push({
      id,
      ...(typeof name === 'string' && name !== '' ? { displayName: name } : {}),
      ...(contextWindowTokens === undefined ? {} : { contextWindowTokens }),
      ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
    });
  }
  return { forConnectionRevision, fetchedAtMs, models };
}

function parseLastModelsError(raw: unknown): LastModelsError | null {
  if (raw === null || raw === undefined) return null;
  if (!isPlainObject(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const code = obj['code'];
  const atMs = obj['atMs'];
  const httpStatus = obj['httpStatus'];
  if (typeof code !== 'string' || code === '' || code.length > 64) return null;
  if (!isNonNegativeSafeInt(atMs)) return null;
  if (httpStatus !== undefined && !isNonNegativeSafeInt(httpStatus)) return null;
  return httpStatus === undefined ? { code, atMs } : { code, atMs, httpStatus };
}

export function serializeProvidersDocument(doc: ProvidersDocument): string {
  return `${JSON.stringify(doc, null, 2)}\n`;
}
