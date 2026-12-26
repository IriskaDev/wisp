/**
 * 逐字段投影（design.md §11.3）。
 *
 * 主进程**绝不**把内核返回的对象直接转给 renderer：每个方法都按已定义的结果
 * 逐层挑字段、校验类型与数组上限、重建新对象。`{...result}` 一律禁止。
 *
 * 拒绝规则：任何结构不符 → 抛 `ProjectionError`（主进程映射成
 * `DESKTOP_PROTOCOL_ERROR`），而不是把可疑对象透传下去。
 */

import {
  MAX_CONTEXT_WINDOW_TOKENS as WISP_MAX_CONTEXT_WINDOW_TOKENS,
  MAX_OUTPUT_TOKENS_LIMIT,
  REASONING_EFFORT_VALUES,
} from '../entity/schema.js';
import { PRESET_LIMITS } from '../provider-config/plugin-presets.js';
import { PROBED_CONTEXT_WINDOW_MIN, PROTOCOL_ID_RE } from '../provider-config/schema.js';
import type {
  ChatTracesRecentView,
  ChatTurnView,
  ChatTurnsView,
  ContextWindowSourceView,
  DesktopKernelView,
  DesktopSnapshot,
  EntityCreateView,
  EntityDetailView,
  EntityListView,
  EntityMarkDeletingView,
  EntityPurgeView,
  EntityRestoreView,
  EntityStatusChangeView,
  EntityUpdateView,
  KernelDiagnosticsView,
  KernelMetricsView,
  LatencyView,
  LiveTraceDeltaKindView,
  LiveTraceEventView,
  LiveTraceImageRefView,
  LiveTracePhaseView,
  LiveTraceSpeechView,
  LiveTraceStepView,
  LiveTraceToolCallView,
  LiveTraceTurnView,
  MemoryEpisodeView,
  ReasoningEffort,
  TraceTrackView,
  MemoryFactView,
  MemoryFilterResultView,
  MemoryProfileView,
  MemoryTrustView,
  ModelView,
  ModelsFetchView,
  ActivityView,
  PlayProfileListView,
  PlayProfileView,
  PlayStateView,
  SlotView,
  PresetFamilyView,
  PresetListView,
  ProviderListView,
  ProviderMutationView,
  ProviderSummaryView,
  ProviderTestView,
  ProviderView,
  QuotaDimensionView,
  QuotaSnapshotView,
  ResolveContextView,
  WorldNoteView,
  WorldNotesView,
  SecretView,
  UserSendView,
  PlayPluginView,
  PlayFieldSchemaView,
  UserPresenceView,
  EntityPlayStatusView,
  EntityPlayStatusList,
  PlayEntityConfigEntryView,
  PlayEntityConfigListView,
  PlayEntityConfigSetResult,
  InstalledPluginListView,
  InstalledPluginState,
  InstalledPluginView,
  PluginConfigSchemaView,
  PluginConfigWarningView,
  PluginJsonValue,
  PluginMutationView,
  PluginSchemaDiagnosticView,
  ProviderAuthCancelView,
  ProviderAuthLoginView,
  ProviderAuthLogoutView,
  ProviderAuthView,
  ProviderProtocolListView,
  AcpConfigChoiceView,
  AcpListView,
  AcpModelOptionView,
  AcpProbeCapabilitiesView,
  AcpProbeResultView,
  AcpProfileView,
  AcpRemoveResultView,
} from './dto.js';

export class ProjectionError extends Error {
  readonly detail: string;

  constructor(detail: string) {
    super('内核返回的结构不符合契约');
    this.name = 'ProjectionError';
    this.detail = detail;
  }
}

function bad(where: string): never {
  throw new ProjectionError(where);
}

function asRecord(value: unknown, where: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) bad(`${where}: 不是对象`);
  return value as Record<string, unknown>;
}

function asArray(value: unknown, where: string, max: number): unknown[] {
  if (!Array.isArray(value)) bad(`${where}: 不是数组`);
  if (value.length > max) bad(`${where}: 超过 ${max} 项`);
  return value as unknown[];
}

function asString(value: unknown, where: string, max: number): string {
  if (typeof value !== 'string') bad(`${where}: 不是字符串`);
  if ([...value].length > max) bad(`${where}: 超过 ${max} code points`);
  return value;
}

function asBool(value: unknown, where: string): boolean {
  if (typeof value !== 'boolean') bad(`${where}: 不是布尔`);
  return value;
}

function asInt(value: unknown, where: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) bad(`${where}: 不是整数`);
  if (value < min || value > max) bad(`${where}: 超出范围`);
  return value;
}

function asNullableInt(value: unknown, where: string, min: number, max: number): number | null {
  if (value === null || value === undefined) return null;
  return asInt(value, where, min, max);
}

/** 对象或 null（缺失/为 null 都算 null，不抛）。 */
function asNullableRecord(value: unknown, where: string): Record<string, unknown> | null {
  if (value === null || value === undefined) return null;
  return asRecord(value, where);
}

/**
 * 宽松的「是普通对象吗」。
 *
 * 与上面那些 `as*()` 不同：**不抛错**。用在字段缺失属正常情况的读取路径上 ——
 * 例如 `play.inspect` 单份存档读失败时主进程只塞了原始摘要，没有 `detail`。
 * 那种输入不该让整个游玩面板空白。
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 字符串或 null（缺失/为 null 都算 null；给了就必须是合法字符串）。 */
function asOptionalString(value: unknown, where: string, max: number): string | null {
  if (value === null || value === undefined) return null;
  return asString(value, where, max);
}

const MAX_LIST = 4096;
const MAX_MODELS = 2048;
const MAX_TEXT = 262_144;
/** 单份人格正文上限：四份合计仍受 IPC 消息大小约束，这里给每份 64KiB。 */
const MAX_PERSONA_TEXT = 65_536;
const MASK_RE = /^(?:\*{8}|\*{8}[!-~]{4})$/;

/**
 * 有效上下文窗口的上界：**直接引用内核单一权威常量**。
 *
 * 为什么必须 import 而不能像渲染层那样写镜像：本文件是 TypeScript，
 * 与内核同处一个编译单元，没有任何理由再维护一份副本。投影层的范围检查
 * 一旦与内核校验各自维护，迟早出现「内核接受 1M、投影层按 128K 拒收」的裂缝
 * —— 那正是本次改造要消灭的那类问题。
 */
const MAX_CONTEXT_WINDOW_TOKENS = WISP_MAX_CONTEXT_WINDOW_TOKENS;

/** 窗口来源的合法取值（与内核 `ContextWindowSource` 同形）。 */
function asContextWindowSource(value: unknown, where: string): ContextWindowSourceView {
  if (
    value === 'explicit' ||
    value === 'provider-probe' ||
    value === 'model-catalog' ||
    value === 'fallback'
  ) {
    return value;
  }
  bad(where);
}

// ---------------------------------------------------------------------------
// 玩法状态的字段上限（buildPlayStatus 与 projectEntityPlayStatus 共用）
// ---------------------------------------------------------------------------
//
// 为什么必须共用：`buildPlayStatus` 读的是**磁盘数据**，写这段的人按宽松解析
// 写；而 `projectEntityPlayStatus` 是**安全边界**，用 `asString` / `asArray`
// 严格拒绝超限。两个函数相邻、策略相反，一旦上限不一致，单个超长字段就会让
// 整条 `play.status` 抛 ProjectionError（主进程映射成 DESKTOP_PROTOCOL_ERROR），
// 检视器/顶栏/微标一起空白，且轮询每 4s 复现一次。
//
// 所以：出口处按这组常量裁剪，投影层按同一组常量校验。改一处必须改两处，
// E10 的「输出必须能被投影接受」闭环断言会盯着这件事。
const PLAY_LABEL_MAX = 128;
const PLAY_ID_MAX = 128;
const PLAY_GAME_ID_MAX = 64;
const PLAY_FIELD_NAME_MAX = 64;
const PLAY_JOIN_RESULT_MAX = 64;
const PLAY_MAX_GAMES = 32;
const PLAY_MAX_FIELD_NAMES = 32;

/**
 * 按 code points 截断到上限。
 *
 * 用 `[...s].length` 而不是 `.length`：与 `asString` 的校验口径一致，
 * 否则一个 emoji 会让「自己截过」和「对方判定」差一位。
 */
function clip(value: string, max: number): string {
  const points = [...value];
  return points.length <= max ? value : points.slice(0, max).join('');
}

/**
 * 掩码必须严格是 8 个星号，或 8 个星号 + 4 位可打印 ASCII。
 * 不接受任意 string 充当掩码 —— 否则内核一旦返回奇怪字符串，
 * renderer 会把它当"已配置的 Key"显示出来。
 */
function asMask(value: unknown, where: string): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || !MASK_RE.test(value)) bad(`${where}: 掩码格式非法`);
  return value;
}

function asSecretView(value: unknown, where: string): SecretView {
  const raw = asRecord(value, where);
  const storage = raw['storage'];
  if (storage !== 'plain-restricted') bad(`${where}.storage`);
  const issue = raw['issue'];
  if (issue !== null && issue !== undefined && issue !== 'missing-reference') bad(`${where}.issue`);
  return {
    configured: asBool(raw['configured'], `${where}.configured`),
    mask: asMask(raw['mask'], `${where}.mask`),
    storage: 'plain-restricted',
    issue: issue === 'missing-reference' ? 'missing-reference' : null,
  };
}

function asModelView(value: unknown, where: string): ModelView {
  const raw = asRecord(value, where);
  const id = asString(raw['id'], `${where}.id`, 128);
  const name = raw['displayName'];
  // 能力字段与 `displayName` 同款纪律：**非法值只丢弃该字段**，
  // 不因此拒掉整条模型（`U1` 的 40 字符红线也要求这里只外发整数）。
  const contextWindowTokens = asOptionalModelCapability(
    raw['contextWindowTokens'],
    PROBED_CONTEXT_WINDOW_MIN,
    MAX_CONTEXT_WINDOW_TOKENS,
  );
  const maxOutputTokens = asOptionalModelCapability(
    raw['maxOutputTokens'],
    1,
    MAX_OUTPUT_TOKENS_LIMIT,
  );
  return {
    id,
    ...(name === undefined || name === null
      ? {}
      : { displayName: asString(name, `${where}.displayName`, 128) }),
    ...(contextWindowTokens === undefined ? {} : { contextWindowTokens }),
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
  };
}

/**
 * 模型能力标量的**降级**投影。
 *
 * 与其它字段不同，这里遇到非法值或越界值**不抛** `ProjectionError`：一个远端脏整数
 * 不该让整份 `providers.json` 详情读取失败（那时用户连提供商面板都打不开）。
 * 只把该字段丢弃，模型本身照常外发。
 */
function asOptionalModelCapability(
  value: unknown,
  min: number,
  max: number,
): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < min ||
    value > max
  ) {
    return undefined;
  }
  return value;
}

function asPreset(value: unknown, where: string): { familyId: string; variantId: string } | null {
  if (value === null || value === undefined) return null;
  const raw = asRecord(value, where);
  return {
    familyId: asString(raw['familyId'], `${where}.familyId`, 64),
    variantId: asString(raw['variantId'], `${where}.variantId`, 64),
  };
}

function asLastModelsError(
  value: unknown,
  where: string,
): { code: string; atMs: number; httpStatus?: number } | null {
  if (value === null || value === undefined) return null;
  const raw = asRecord(value, where);
  const code = asString(raw['code'], `${where}.code`, 64);
  const atMs = asInt(raw['atMs'], `${where}.atMs`, 0, Number.MAX_SAFE_INTEGER);
  const status = raw['httpStatus'];
  if (status === undefined || status === null) return { code, atMs };
  return { code, atMs, httpStatus: asInt(status, `${where}.httpStatus`, 100, 599) };
}

/**
 * Accept only a `https:` URL (or null/undefined), rejecting everything else.
 *
 * This is the single gate for `authUrl`: the renderer never sees an
 * `http:` / `javascript:` / `file:` / `data:` link, and `main.ts` only calls
 * `shell.openExternal` on a value that already passed here.
 */
function asSafeHttpsUrlOrNull(
  value: unknown,
  where: string,
  max = 2048,
): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || value === '' || value.length > max) {
    bad(`${where}: 必须是 null 或不超过 ${max} 字符的 https 链接`);
  }
  if (/[\0\r\n]/.test(value)) bad(`${where}: 含控制字符`);
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    bad(`${where}: 不是合法 URL`);
  }
  if (parsed.protocol !== 'https:') bad(`${where}: 只允许 https 链接`);
  return value;
}

function asProviderAuthView(value: unknown, where: string): ProviderAuthView | null {
  if (value === null || value === undefined) return null;
  const raw = asRecord(value, where);
  const state = raw['state'];
  if (
    state !== 'not-applicable' &&
    state !== 'unauthenticated' &&
    state !== 'pending' &&
    state !== 'authenticated' &&
    state !== 'expired' &&
    state !== 'error'
  ) {
    bad(`${where}.state`);
  }
  return {
    state,
    accountLabel: asOptionalString(raw['accountLabel'], `${where}.accountLabel`, 128),
    message: asOptionalString(raw['message'], `${where}.message`, 512),
    expiresAtMs: asNullableInt(
      raw['expiresAtMs'],
      `${where}.expiresAtMs`,
      0,
      Number.MAX_SAFE_INTEGER,
    ),
    authUrl: asSafeHttpsUrlOrNull(raw['authUrl'], `${where}.authUrl`),
  };
}

export function projectProviderSummary(value: unknown, where = 'provider'): ProviderSummaryView {
  const raw = asRecord(value, where);
  // 协议不在两值白名单里就拒绝的日子结束了：插件协议是合法值。
  // 但仍然是**受限字符串**（slug 语法），不是任意文本。
  const protocol = asString(raw['protocol'], `${where}.protocol`, 64);
  if (!PROTOCOL_ID_RE.test(protocol)) {
    bad(`${where}.protocol: 不是合法协议 id`);
  }
  const modelsPath = raw['modelsPath'];
  if (modelsPath !== null && modelsPath !== undefined && typeof modelsPath !== 'string') {
    bad(`${where}.modelsPath`);
  }
  const freshness = raw['modelsFreshness'];
  if (freshness !== 'empty' && freshness !== 'fresh' && freshness !== 'stale') {
    bad(`${where}.modelsFreshness`);
  }
  const source = raw['source'];
  if (source !== 'configured' && source !== 'plugin') {
    bad(`${where}.source`);
  }
  const pluginId = asOptionalString(raw['pluginId'], `${where}.pluginId`, 256);
  return {
    id: asString(raw['id'], `${where}.id`, 64),
    version: asInt(raw['version'], `${where}.version`, 0, Number.MAX_SAFE_INTEGER),
    displayName: asString(raw['displayName'], `${where}.displayName`, 80),
    protocol,
    baseUrl: asString(raw['baseUrl'], `${where}.baseUrl`, 2048),
    modelsPath: typeof modelsPath === 'string' ? modelsPath.slice(0, PRESET_LIMITS.maxModelsPath) : null,
    preset: asPreset(raw['preset'], `${where}.preset`),
    secret: asSecretView(raw['secret'], `${where}.secret`),
    cachedModelCount: asInt(raw['cachedModelCount'], `${where}.cachedModelCount`, 0, MAX_MODELS),
    modelsFetchedAtMs: asNullableInt(
      raw['modelsFetchedAtMs'],
      `${where}.modelsFetchedAtMs`,
      0,
      Number.MAX_SAFE_INTEGER,
    ),
    modelsFreshness: freshness,
    lastModelsError: asLastModelsError(raw['lastModelsError'], `${where}.lastModelsError`),
    referencedByCount: asInt(
      raw['referencedByCount'],
      `${where}.referencedByCount`,
      0,
      Number.MAX_SAFE_INTEGER,
    ),
    source,
    pluginId,
    editable: asBool(raw['editable'], `${where}.editable`),
    deletable: asBool(raw['deletable'], `${where}.deletable`),
    protocolAvailable: asBool(raw['protocolAvailable'], `${where}.protocolAvailable`),
    auth: asProviderAuthView(raw['auth'], `${where}.auth`),
  };
}

export function projectProviderView(value: unknown, where = 'provider'): ProviderView {
  const summary = projectProviderSummary(value, where);
  const raw = asRecord(value, where);
  const cache = raw['modelsCache'];
  let modelsCache: ProviderView['modelsCache'] = null;
  if (cache !== null && cache !== undefined) {
    const cacheRaw = asRecord(cache, `${where}.modelsCache`);
    modelsCache = {
      fetchedAtMs: asInt(
        cacheRaw['fetchedAtMs'],
        `${where}.modelsCache.fetchedAtMs`,
        0,
        Number.MAX_SAFE_INTEGER,
      ),
      models: asArray(cacheRaw['models'], `${where}.modelsCache.models`, MAX_MODELS).map(
        (item, index) => asModelView(item, `${where}.modelsCache.models[${index}]`),
      ),
    };
  }
  const referenced = asArray(raw['referencedBy'], `${where}.referencedBy`, 50).map(
    (item, index) => {
      const record = asRecord(item, `${where}.referencedBy[${index}]`);
      return {
        entityId: asString(record['entityId'], `${where}.referencedBy[${index}].entityId`, 64),
        displayName: asString(
          record['displayName'],
          `${where}.referencedBy[${index}].displayName`,
          80,
        ),
        status: asString(record['status'], `${where}.referencedBy[${index}].status`, 16),
      };
    },
  );
  return {
    ...summary,
    createdAtMs: asInt(raw['createdAtMs'], `${where}.createdAtMs`, 0, Number.MAX_SAFE_INTEGER),
    updatedAtMs: asInt(raw['updatedAtMs'], `${where}.updatedAtMs`, 0, Number.MAX_SAFE_INTEGER),
    modelsCache,
    referencedBy: referenced,
    cleanupPending: asBool(raw['cleanupPending'], `${where}.cleanupPending`),
  };
}

export function projectProviderMutation(value: unknown): ProviderMutationView {
  const raw = asRecord(value, 'mutation');
  return {
    provider: projectProviderView(raw['provider'], 'mutation.provider'),
    changed: asBool(raw['changed'], 'mutation.changed'),
    cleanupPending: asBool(raw['cleanupPending'], 'mutation.cleanupPending'),
  };
}

export function projectProviderList(value: unknown): ProviderListView {
  const raw = asRecord(value, 'list');
  return {
    revision: asInt(raw['revision'], 'list.revision', 0, Number.MAX_SAFE_INTEGER),
    providers: asArray(raw['providers'], 'list.providers', MAX_LIST).map((item, index) =>
      projectProviderSummary(item, `list.providers[${index}]`),
    ),
  };
}

export function projectPresets(value: unknown): PresetListView {
  const raw = asRecord(value, 'presets');
  const families = asArray(raw['families'], 'presets.families', PRESET_LIMITS.maxTotalFamilies).map((item, index) => {
    const family = asRecord(item, `presets.families[${index}]`);
    const view: PresetFamilyView = {
      familyId: asString(family['familyId'], `presets.families[${index}].familyId`, 64),
      displayName: asString(
        family['displayName'],
        `presets.families[${index}].displayName`,
        PRESET_LIMITS.maxDisplayName,
      ),
      aliases: asArray(family['aliases'], `presets.families[${index}].aliases`, 32).map(
        (alias, aliasIndex) =>
          asString(alias, `presets.families[${index}].aliases[${aliasIndex}]`, 128),
      ),
      variants: asArray(
        family['variants'],
        `presets.families[${index}].variants`,
        PRESET_LIMITS.maxVariants,
      ).map(
        (variant, variantIndex) => {
          const record = asRecord(
            variant,
            `presets.families[${index}].variants[${variantIndex}]`,
          );
          const modelsPath = record['modelsPath'];
          const protocol = record['protocol'];
          return {
            variantId: asString(
              record['variantId'],
              `presets.families[${index}].variants[${variantIndex}].variantId`,
              64,
            ),
            displayName: asString(
              record['displayName'],
              `presets.families[${index}].variants[${variantIndex}].displayName`,
              80,
            ),
            baseUrl: asString(
              record['baseUrl'],
              `presets.families[${index}].variants[${variantIndex}].baseUrl`,
              2048,
            ),
            modelsPath:
              typeof modelsPath === 'string' ? modelsPath.slice(0, PRESET_LIMITS.maxModelsPath) : null,
            // 这两个字段此前被投影层丢掉，导致界面上「选中预设自动填名称」
            // 与「选 Anthropic 预设自动切协议」都失效 —— 数据一直在，
            // 只是没走到渲染层。
            suggestedName: asString(
              record['suggestedName'],
              `presets.families[${index}].variants[${variantIndex}].suggestedName`,
              80,
            ),
            // 插件协议的 id 同样是合法值，不再收窄成两值枚举。
            //
            // 非法值必须**报错而不是回落**成内置协议：预设芯片点下去会把
            // `#pf-protocol` 切成这个值、把插件基址填进 `#pf-base-url`，回落
            // 等于用 A 家的请求格式去打 B 家的地址。同函数对协议 `id` 也是
            // 报错口径，这里保持一致。
            protocol: PROTOCOL_ID_RE.test(String(protocol))
              ? String(protocol)
              : bad(`presets.families[${index}].variants[${variantIndex}].protocol`),
          };
        },
      ),
    };
    return view;
  });
  return { families };
}

/**
 * `provider.protocols.list`：内置在前、插件随后（内核已排序，这里只重建）。
 */
export function projectProviderProtocols(value: unknown): ProviderProtocolListView {
  const raw = asRecord(value, 'protocols');
  return {
    protocols: asArray(raw['protocols'], 'protocols.protocols', 32).map((item, index) => {
      const where = `protocols.protocols[${index}]`;
      const record = asRecord(item, where);
      const id = asString(record['id'], `${where}.id`, 64);
      if (!PROTOCOL_ID_RE.test(id)) {
        bad(`${where}.id: 不是合法协议 id`);
      }
      const authMode = record['authMode'];
      if (authMode !== 'api-key' && authMode !== 'none') bad(`${where}.authMode`);
      return {
        id,
        displayName: asString(record['displayName'], `${where}.displayName`, 80),
        authMode,
        builtin: asBool(record['builtin'], `${where}.builtin`),
        pluginId: asOptionalString(record['pluginId'], `${where}.pluginId`, 256),
        defaultModelsPath: asOptionalString(
          record['defaultModelsPath'],
          `${where}.defaultModelsPath`,
          1024,
        ),
        presets: asArray(record['presets'], `${where}.presets`, 32).map(
          (familyItem, familyIndex) => {
            const familyWhere = `${where}.presets[${familyIndex}]`;
            const family = asRecord(familyItem, familyWhere);
            return {
              id: asString(family['id'], `${familyWhere}.id`, 64),
              displayName: asString(family['displayName'], `${familyWhere}.displayName`, 80),
              protocol: asString(family['protocol'], `${familyWhere}.protocol`, 64),
              variants: asArray(family['variants'], `${familyWhere}.variants`, 16).map(
                (variantItem, variantIndex) => {
                  const variantWhere = `${familyWhere}.variants[${variantIndex}]`;
                  const variant = asRecord(variantItem, variantWhere);
                  return {
                    id: asString(variant['id'], `${variantWhere}.id`, 64),
                    displayName: asString(
                      variant['displayName'],
                      `${variantWhere}.displayName`,
                      80,
                    ),
                    baseUrl: asString(variant['baseUrl'], `${variantWhere}.baseUrl`, 2048),
                    modelsPath: asOptionalString(
                      variant['modelsPath'],
                      `${variantWhere}.modelsPath`,
                      1024,
                    ),
                  };
                },
              ),
            };
          },
        ),
      };
    }),
  };
}

/**
 * `provider.auth.login`：`authUrl` 在这里做**唯一一次** `https:` 校验。
 *
 * 主进程拿到投影结果后才 `shell.openExternal` —— 也就是说，一个
 * `http:` / `javascript:` / `file:` 链接在到达 OS 之前就变成
 * `DESKTOP_PROTOCOL_ERROR`。
 */
export function projectProviderAuthLogin(value: unknown): ProviderAuthLoginView {
  const raw = asRecord(value, 'authLogin');
  const status = raw['status'];
  if (status !== 'pending' && status !== 'authenticated' && status !== 'failed') {
    bad('authLogin.status');
  }
  return {
    providerId: asString(raw['providerId'], 'authLogin.providerId', 64),
    status,
    authUrl: asSafeHttpsUrlOrNull(raw['authUrl'], 'authLogin.authUrl'),
    opened: raw['opened'] === undefined ? false : asBool(raw['opened'], 'authLogin.opened'),
    message: asOptionalString(raw['message'], 'authLogin.message', 512),
  };
}

export function projectProviderAuthCancel(value: unknown): ProviderAuthCancelView {
  const raw = asRecord(value, 'authCancel');
  return {
    providerId: asString(raw['providerId'], 'authCancel.providerId', 64),
    cancelled: asBool(raw['cancelled'], 'authCancel.cancelled'),
  };
}

export function projectProviderAuthLogout(value: unknown): ProviderAuthLogoutView {
  const raw = asRecord(value, 'authLogout');
  return {
    providerId: asString(raw['providerId'], 'authLogout.providerId', 64),
    loggedOut: asBool(raw['loggedOut'], 'authLogout.loggedOut'),
  };
}

const ACP_PRESET_IDS = new Set(['agy', 'claude', 'codex', 'gemini', 'opencode', 'custom']);
const ACP_LAUNCH_MODES = new Set(['native', 'npx-adapter', 'custom']);

function projectAcpProbeCapabilities(
  value: unknown,
  where: string,
): AcpProbeCapabilitiesView | null {
  if (value === null || value === undefined) return null;
  const raw = asRecord(value, where);
  const availableModels: AcpModelOptionView[] = asArray(
    raw['availableModels'] ?? [],
    `${where}.availableModels`,
    128,
  ).map((item, idx) => {
    const m = asRecord(item, `${where}.availableModels[${idx}]`);
    return {
      id: sanitizePluginText(asString(m['id'], `${where}.availableModels[${idx}].id`, 128), 128),
      name: sanitizePluginText(asString(m['name'], `${where}.availableModels[${idx}].name`, 128), 128),
    };
  });
  const thoughtLevelOptions: AcpConfigChoiceView[] = asArray(
    raw['thoughtLevelOptions'] ?? [],
    `${where}.thoughtLevelOptions`,
    32,
  ).map((item, idx) => {
    const c = asRecord(item, `${where}.thoughtLevelOptions[${idx}]`);
    const descRaw = c['description'];
    const description =
      typeof descRaw === 'string' && descRaw.trim() !== ''
        ? sanitizePluginText(asString(descRaw, `${where}.thoughtLevelOptions[${idx}].description`, 256), 256)
        : undefined;
    return {
      value: sanitizePluginText(asString(c['value'], `${where}.thoughtLevelOptions[${idx}].value`, 64), 64),
      name: sanitizePluginText(asString(c['name'], `${where}.thoughtLevelOptions[${idx}].name`, 128), 128),
      ...(description !== undefined ? { description } : {}),
    };
  });
  return {
    agentName:
      raw['agentName'] === null || raw['agentName'] === undefined
        ? null
        : sanitizePluginText(asString(raw['agentName'], `${where}.agentName`, 128), 128),
    agentVersion:
      raw['agentVersion'] === null || raw['agentVersion'] === undefined
        ? null
        : sanitizePluginText(asString(raw['agentVersion'], `${where}.agentVersion`, 64), 64),
    supportsHttpMcp: asBool(raw['supportsHttpMcp'], `${where}.supportsHttpMcp`),
    supportsImagePrompt: asBool(raw['supportsImagePrompt'], `${where}.supportsImagePrompt`),
    supportsSystemPromptAppend: asBool(
      raw['supportsSystemPromptAppend'],
      `${where}.supportsSystemPromptAppend`,
    ),
    availableModels,
    thoughtLevelOptions,
    probedAtMs: asInt(raw['probedAtMs'], `${where}.probedAtMs`, 0, Number.MAX_SAFE_INTEGER),
  };
}

export function projectAcpProfile(value: unknown, where = 'acpProfile'): AcpProfileView {
  const raw = asRecord(value, where);
  const presetId = asString(raw['presetId'], `${where}.presetId`, 32);
  if (!ACP_PRESET_IDS.has(presetId)) bad(`${where}.presetId`);
  const launchMode = asString(raw['launchMode'], `${where}.launchMode`, 32);
  if (!ACP_LAUNCH_MODES.has(launchMode)) bad(`${where}.launchMode`);
  const args = asArray(raw['args'], `${where}.args`, 32).map((item, idx) =>
    sanitizePluginText(asString(item, `${where}.args[${idx}]`, 256), 256),
  );
  return {
    id: asString(raw['id'], `${where}.id`, 64),
    presetId: presetId as AcpProfileView['presetId'],
    displayName: sanitizePluginText(asString(raw['displayName'], `${where}.displayName`, 80), 80),
    description: sanitizePluginText(asString(raw['description'] ?? '', `${where}.description`, 512), 512),
    configured: asBool(raw['configured'], `${where}.configured`),
    enabled: asBool(raw['enabled'], `${where}.enabled`),
    detected: asBool(raw['detected'], `${where}.detected`),
    launchMode: launchMode as AcpProfileView['launchMode'],
    detectionNote: sanitizePluginText(asString(raw['detectionNote'] ?? '', `${where}.detectionNote`, 256), 256),
    command: sanitizePluginText(asString(raw['command'], `${where}.command`, 256), 256),
    args,
    model:
      raw['model'] === null || raw['model'] === undefined
        ? null
        : sanitizePluginText(asString(raw['model'], `${where}.model`, 128), 128),
    thoughtLevel:
      raw['thoughtLevel'] === null || raw['thoughtLevel'] === undefined
        ? null
        : sanitizePluginText(asString(raw['thoughtLevel'], `${where}.thoughtLevel`, 64), 64),
    timeoutMs: asInt(raw['timeoutMs'], `${where}.timeoutMs`, 30_000, 1_800_000),
    lastProbe: projectAcpProbeCapabilities(raw['lastProbe'], `${where}.lastProbe`),
    updatedAt:
      raw['updatedAt'] === null || raw['updatedAt'] === undefined
        ? null
        : asString(raw['updatedAt'], `${where}.updatedAt`, 64),
  };
}

export function projectAcpList(value: unknown): AcpListView {
  const raw = asRecord(value, 'acpList');
  return {
    profiles: asArray(raw['profiles'], 'acpList.profiles', 64).map((item, idx) =>
      projectAcpProfile(item, `acpList.profiles[${idx}]`),
    ),
  };
}

export function projectAcpProbeResult(value: unknown): AcpProbeResultView {
  const raw = asRecord(value, 'acpProbe');
  return {
    profile: projectAcpProfile(raw['profile'], 'acpProbe.profile'),
  };
}

export function projectAcpRemoveResult(value: unknown): AcpRemoveResultView {
  const raw = asRecord(value, 'acpRemove');
  return {
    removed: asBool(raw['removed'], 'acpRemove.removed'),
    id: asString(raw['id'], 'acpRemove.id', 64),
  };
}

export function projectModelsFetch(value: unknown): ModelsFetchView {
  const raw = asRecord(value, 'modelsFetch');
  const source = raw['source'];
  if (source !== 'remote') bad('modelsFetch.source');
  return {
    providerId: asString(raw['providerId'], 'modelsFetch.providerId', 64),
    source: 'remote',
    models: asArray(raw['models'], 'modelsFetch.models', MAX_MODELS).map((item, index) =>
      asModelView(item, `modelsFetch.models[${index}]`),
    ),
    fetchedAtMs: asInt(
      raw['fetchedAtMs'],
      'modelsFetch.fetchedAtMs',
      0,
      Number.MAX_SAFE_INTEGER,
    ),
    cachePersisted: asBool(raw['cachePersisted'], 'modelsFetch.cachePersisted'),
  };
}

/**
 * `model.resolve-context` 的投影：只有 `{ tokens, source }` 两个字段。
 *
 * `tokens` 必须落在 `[1, MAX_CONTEXT_WINDOW_TOKENS]` —— 这是界面拿来显示
 * 「将按多大窗口运行」的数字，允许 0 或负数只会让提示条显示 `自动：0`。
 */
export function projectResolveContext(value: unknown): ResolveContextView {
  const raw = asRecord(value, 'resolveContext');
  return {
    tokens: asInt(raw['tokens'], 'resolveContext.tokens', 1, MAX_CONTEXT_WINDOW_TOKENS),
    source: asContextWindowSource(raw['source'], 'resolveContext.source'),
  };
}

export function projectProviderTest(value: unknown): ProviderTestView {
  const raw = asRecord(value, 'providerTest');
  if (raw['ok'] !== true) bad('providerTest.ok');
  if (raw['method'] !== 'GET') bad('providerTest.method');
  if (raw['scope'] !== 'models-endpoint') bad('providerTest.scope');
  if (raw['credentials'] !== 'sent-and-accepted-not-generation-verified') {
    bad('providerTest.credentials');
  }
  if (raw['httpStatus'] !== 200) bad('providerTest.httpStatus');
  return {
    providerId: asString(raw['providerId'], 'providerTest.providerId', 64),
    ok: true,
    method: 'GET',
    httpStatus: 200,
    latencyMs: asInt(raw['latencyMs'], 'providerTest.latencyMs', 0, 600_000),
    modelCount: asInt(raw['modelCount'], 'providerTest.modelCount', 0, MAX_MODELS),
    scope: 'models-endpoint',
    credentials: 'sent-and-accepted-not-generation-verified',
  };
}

export function projectEntityList(value: unknown): EntityListView {
  const raw = asRecord(value, 'entityList');
  return {
    entities: asArray(raw['entities'], 'entityList.entities', MAX_LIST).map((item, index) => {
      const where = `entityList.entities[${index}]`;
      const record = asRecord(item, where);
      // model 在旧内核上可能缺失；缺失就投影成 null，不让整条列表投影失败
      const model = asNullableRecord(record['model'], `${where}.model`);
      return {
        entityId: asString(record['entityId'], `${where}.entityId`, 64),
        displayName: asString(record['displayName'], `${where}.displayName`, 80),
        status: asString(record['status'], `${where}.status`, 16),
        configVersion: asInt(record['configVersion'], `${where}.configVersion`, 0, Number.MAX_SAFE_INTEGER),
        fingerprint: asString(record['fingerprint'], `${where}.fingerprint`, 80),
        providerId:
          model === null ? null : asOptionalString(model['providerId'], `${where}.model.providerId`, 64),
        modelId:
          model === null ? null : asOptionalString(model['modelId'], `${where}.model.modelId`, 128),
      };
    }),
    orphanIds: asArray(raw['orphanIds'], 'entityList.orphanIds', MAX_LIST).map(
      (item, index) => asString(item, `entityList.orphanIds[${index}]`, 64),
    ),
  };
}

/**
 * 实体详情（design §8.2）。
 *
 * 逐字段白名单投影：内核返回的任何额外字段（含未来新增的内部字段）都不进 renderer。
 * 人格正文按设计必须可查，但仍走长度上限，避免被异常超大内容撑爆 IPC。
 */
export function projectEntityDetail(value: unknown): EntityDetailView {
  const raw = asRecord(value, 'entityDetail');
  const model = asRecord(raw['model'], 'entityDetail.model');
  const persona = asRecord(raw['persona'], 'entityDetail.persona');

  // params 只允许标量：对象/数组一律丢弃（模型参数本来就是扁平 KV）
  const paramsRaw = asNullableRecord(model['params'], 'entityDetail.model.params');
  const params: Record<string, string | number | boolean | null> = {};
  if (paramsRaw !== null) {
    for (const [key, val] of Object.entries(paramsRaw)) {
      if (key.length === 0 || key.length > 64) continue;
      if (val === null || typeof val === 'string' || typeof val === 'boolean') {
        params[key] = typeof val === 'string' ? val.slice(0, 512) : val;
      } else if (typeof val === 'number' && Number.isFinite(val)) {
        params[key] = val;
      }
      // 其它类型（对象/数组/函数）静默丢弃：不是可外发的标量
    }
  }

  const warningsRaw = raw['warnings'];
  const warnings =
    warningsRaw === undefined || warningsRaw === null
      ? []
      : asArray(warningsRaw, 'entityDetail.warnings', 32).map((item, index) =>
          asString(item, `entityDetail.warnings[${index}]`, 512),
        );

  return {
    entityId: asString(raw['entityId'], 'entityDetail.entityId', 64),
    displayName: asString(raw['displayName'], 'entityDetail.displayName', 80),
    status: asString(raw['status'], 'entityDetail.status', 16),
    configVersion: asInt(
      raw['configVersion'],
      'entityDetail.configVersion',
      0,
      Number.MAX_SAFE_INTEGER,
    ),
    model: {
      providerId: asString(model['providerId'], 'entityDetail.model.providerId', 64),
      modelId: asString(model['modelId'], 'entityDetail.model.modelId', 128),
      params,
      // 有效窗口与来源是**必填**的运行期计算值：内核 `entity.inspect`
      // 一定会给。缺失说明契约漂移，宁可让详情页报协议错，也不静默显示 0
      // —— 显示 0 会让用户以为「这个模型没有上下文」，比一次明确的协议错更难查。
      //
      // 破坏性变更说明：这两个字段是本轮新增的**必填**返回形状。桌面端与内核
      // 同仓同版本发布（Electron 主进程与 kernel-entry 一起打包），不存在
      // 跨版本混用；若有外部 CLI 客户端直接消费 `entity.inspect`，需同步升级。
      effectiveContextWindowTokens: asInt(
        model['effectiveContextWindowTokens'],
        'entityDetail.model.effectiveContextWindowTokens',
        1,
        MAX_CONTEXT_WINDOW_TOKENS,
      ),
      contextWindowSource: asContextWindowSource(
        model['contextWindowSource'],
        'entityDetail.model.contextWindowSource',
      ),
    },
    persona: {
      identity: asString(persona['identity'], 'entityDetail.persona.identity', MAX_PERSONA_TEXT),
      conduct: asString(persona['conduct'], 'entityDetail.persona.conduct', MAX_PERSONA_TEXT),
      speechStyle: asString(
        persona['speechStyle'],
        'entityDetail.persona.speechStyle',
        MAX_PERSONA_TEXT,
      ),
      relationships: asString(
        persona['relationships'],
        'entityDetail.persona.relationships',
        MAX_PERSONA_TEXT,
      ),
    },
    fingerprint: asString(raw['fingerprint'], 'entityDetail.fingerprint', 80),
    warnings,
  };
}

/**
 * 实体创建：只投影 §11.3 固定的五个字段。
 * 内核返回的 `config`（含完整 EntityConfig）**不进 renderer**。
 */
export function projectEntityCreate(value: unknown): EntityCreateView {
  const raw = asRecord(value, 'entityCreate');
  const warningsRaw = raw['warnings'];
  const warnings =
    warningsRaw === undefined || warningsRaw === null
      ? []
      : asArray(warningsRaw, 'entityCreate.warnings', 32).map((item, index) =>
          asString(item, `entityCreate.warnings[${index}]`, 512),
        );
  return {
    entityId: asString(raw['id'], 'entityCreate.id', 64),
    status: 'active',
    configVersion: asInt(raw['configVersion'], 'entityCreate.configVersion', 1, Number.MAX_SAFE_INTEGER),
    fingerprint: asString(raw['fingerprint'], 'entityCreate.fingerprint', 80),
    warnings,
  };
}

/**
 * 诊断开关投影（`kernel.diagnostics.get` / `kernel.diagnostics.set`）。
 *
 * 逐字段重建，只放行三个已知键 —— 思考内容本身绝不经过这里。
 */
export function projectKernelDiagnostics(value: unknown): KernelDiagnosticsView {
  const raw = asRecord(value, 'kernel.diagnostics');
  const sourceRaw = raw['source'];
  if (sourceRaw !== 'env' && sourceRaw !== 'config' && sourceRaw !== 'default') {
    bad('kernel.diagnostics.source');
  }
  const updatedRaw = raw['updatedAtMs'];
  if (updatedRaw !== null && updatedRaw !== undefined && typeof updatedRaw !== 'number') {
    bad('kernel.diagnostics.updatedAtMs');
  }
  if (typeof updatedRaw === 'number' && !Number.isFinite(updatedRaw)) {
    bad('kernel.diagnostics.updatedAtMs');
  }
  return {
    captureReasoning: asBool(raw['captureReasoning'], 'kernel.diagnostics.captureReasoning'),
    source: sourceRaw,
    updatedAtMs:
      typeof updatedRaw === 'number'
        ? asInt(updatedRaw, 'kernel.diagnostics.updatedAtMs', 0, Number.MAX_SAFE_INTEGER)
        : null,
  };
}

export function projectDesktopKernel(value: unknown): DesktopKernelView {
  const raw = asRecord(value, 'kernel.status');
  // `diagnostics` 是滚动升级期可能出现也可能缺失的可选字段：
  // 缺失就整体省略，绝不伪造一个 `captureReasoning: false`（那会让人以为开关真关着）。
  const diagnosticsRaw = raw['diagnostics'];
  const diagnostics =
    diagnosticsRaw === undefined || diagnosticsRaw === null
      ? {}
      : { diagnostics: projectKernelDiagnostics(diagnosticsRaw) };
  return {
    bootId: asString(raw['bootId'], 'kernel.status.bootId', 64),
    pid: asInt(raw['pid'], 'kernel.status.pid', 1, 2_147_483_647),
    initialized: asBool(raw['initialized'], 'kernel.status.initialized'),
    halted: asBool(raw['halted'], 'kernel.status.halted'),
    phase: asString(raw['phase'], 'kernel.status.phase', 32),
    revision: asInt(raw['revision'], 'kernel.status.revision', 0, Number.MAX_SAFE_INTEGER),
    haltGeneration: asInt(
      raw['haltGeneration'],
      'kernel.status.haltGeneration',
      0,
      Number.MAX_SAFE_INTEGER,
    ),
    entities: asArray(raw['entities'], 'kernel.status.entities', MAX_LIST).map((item, index) => {
      const record = asRecord(item, `kernel.status.entities[${index}]`);
      return {
        entityId: asString(record['entityId'], `kernel.status.entities[${index}].entityId`, 64),
        displayName: asString(
          record['displayName'],
          `kernel.status.entities[${index}].displayName`,
          80,
        ),
        status: asString(record['status'], `kernel.status.entities[${index}].status`, 16),
      };
    }),
    faultedReason: raw['faultedReason'] === null || raw['faultedReason'] === undefined
      ? null
      : asString(raw['faultedReason'], 'kernel.status.faultedReason', 512),
    ...diagnostics,
  };
}

export function projectHalt(value: unknown): {
  halted: boolean;
  alreadyHalted: boolean;
  affectedIds: readonly string[];
  haltGeneration: number;
  revision: number;
} {
  const raw = asRecord(value, 'kernel.halt');
  return {
    halted: asBool(raw['halted'], 'kernel.halt.halted'),
    alreadyHalted: asBool(raw['alreadyHalted'], 'kernel.halt.alreadyHalted'),
    affectedIds: asArray(raw['affectedIds'], 'kernel.halt.affectedIds', MAX_LIST).map(
      (item, index) => asString(item, `kernel.halt.affectedIds[${index}]`, 64),
    ),
    haltGeneration: asInt(
      raw['haltGeneration'],
      'kernel.halt.haltGeneration',
      0,
      Number.MAX_SAFE_INTEGER,
    ),
    revision: asInt(raw['revision'], 'kernel.halt.revision', 0, Number.MAX_SAFE_INTEGER),
  };
}

export function projectResume(value: unknown): {
  halted: false;
  revision: number;
  alreadyRunning: boolean;
} {
  const raw = asRecord(value, 'kernel.resume');
  if (raw['halted'] !== false) bad('kernel.resume.halted');
  return {
    halted: false,
    revision: asInt(raw['revision'], 'kernel.resume.revision', 0, Number.MAX_SAFE_INTEGER),
    alreadyRunning: asBool(raw['alreadyRunning'], 'kernel.resume.alreadyRunning'),
  };
}

/** 安全错误包络：只保留白名单字段，message 长度受限。 */
export function projectErrorEnvelope(
  value: unknown,
  fallbackCode: string,
): {
  code: string;
  message: string;
  field?: string;
  reason?: string;
  httpStatus?: number;
  providerId?: string;
  entityId?: string;
  currentVersion?: number;
  referencedByCount?: number;
  referencedEntityIds?: string[];
  canManuallySpecifyModel?: boolean;
} {
  const error =
    typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
  const data =
    typeof error['data'] === 'object' && error['data'] !== null
      ? (error['data'] as Record<string, unknown>)
      : {};
  const code = typeof data['code'] === 'string' ? data['code'] : fallbackCode;
  const message =
    typeof error['message'] === 'string' && error['message'] !== ''
      ? [...(error['message'] as string)].slice(0, 300).join('')
      : '请求失败';
  const out: Record<string, unknown> = { code, message };
  if (typeof data['field'] === 'string') out['field'] = data['field'].slice(0, 64);
  if (typeof data['reason'] === 'string') out['reason'] = data['reason'].slice(0, 64);
  if (typeof data['httpStatus'] === 'number' && Number.isSafeInteger(data['httpStatus'])) {
    out['httpStatus'] = data['httpStatus'];
  }
  if (typeof data['providerId'] === 'string') out['providerId'] = data['providerId'].slice(0, 64);
  if (typeof data['entityId'] === 'string') out['entityId'] = data['entityId'].slice(0, 64);
  if (typeof data['currentVersion'] === 'number' && Number.isSafeInteger(data['currentVersion'])) {
    out['currentVersion'] = data['currentVersion'];
  }
  if (
    typeof data['referencedByCount'] === 'number' &&
    Number.isSafeInteger(data['referencedByCount'])
  ) {
    out['referencedByCount'] = data['referencedByCount'];
  }
  if (Array.isArray(data['referencedEntityIds'])) {
    out['referencedEntityIds'] = (data['referencedEntityIds'] as unknown[])
      .filter((item): item is string => typeof item === 'string')
      .slice(0, 50)
      .map((item) => item.slice(0, 64));
  }
  if (data['canManuallySpecifyModel'] === true) out['canManuallySpecifyModel'] = true;
  return out as never;
}

// ---------------------------------------------------------------------------
// 对话
// ---------------------------------------------------------------------------

/**
 * `user.send` 的结果投影。
 *
 * ⚠️ 控制面返回的是 `{ entityId, state, started, ... }` **裸对象**，
 * 不是 `{ xxx: {...} }` 信封 —— 但调用方仍要按实际情况剥，
 * 见 main.ts 里 handle 的取法。`provider.get` 曾因为把信封整个传进投影
 * 报 DESKTOP_PROTOCOL_ERROR，这里特别标注避免重犯。
 */
export function projectUserSend(value: unknown, where = 'user.send'): UserSendView {
  const raw = asRecord(value, where);
  const state = asString(raw['state'], `${where}.state`, 32);
  const requestId = raw['requestId'];
  const expiresAtMs = raw['expiresAtMs'];
  return {
    entityId: asString(raw['entityId'], `${where}.entityId`, 64),
    state,
    started: asBool(raw['started'], `${where}.started`),
    queued: asBool(raw['queued'], `${where}.queued`),
    requestId:
      requestId === null || requestId === undefined
        ? null
        : asString(requestId, `${where}.requestId`, 64),
    expiresAtMs:
      expiresAtMs === null || expiresAtMs === undefined
        ? null
        : asInt(expiresAtMs, `${where}.expiresAtMs`, 0, Number.MAX_SAFE_INTEGER),
  };
}

/**
 * 对话记录投影。
 *
 * `role` 只认 `user` / `assistant`：内核的 memory 里还有 system 之类的事件，
 * 那些不属于"对话"，遇到就跳过而不是整条失败 —— 一条脏数据不该让面板空白。
 *
 * **排序方向**：上游 `memory.read-recent` 返回的是**最新在前**（DESC），
 * 那是内核契约 —— `scheduler/prompt.ts` 仍依赖它（其 recent 裁剪由套件 `E6`/`v25-context-recent.mjs` 单独覆盖；注意 `MK5` 测的是 `loop/prompt-assembler.ts` 的 `assembleLoopPrompt`，不同模块，不可替代）
 * 从新往旧裁剪上下文预算，不能为了界面好看去改 SQL。界面要的是聊天时序
 * （旧在上、新在下），所以这里在边界处翻一次。
 *
 * **必须用 `reverse()`，不能用 `sort((a, b) => a.createdAtMs - b.createdAtMs)`**：
 * SQLite 的查询是 `ORDER BY created_at_ms DESC, rowid DESC`，同一毫秒写入的
 * 提问与回复在结果里是「回复在前、提问在后」（rowid 大的 assistant 先出）。
 * JS 的 sort 是稳定的，不会交换时间戳相等元素的相对位置 —— 用时间重排会
 * 把「先答后问」原样留下。`reverse()` 同时翻转时间序与 rowid 序，正好把
 * 同毫秒的问答恢复成先问后答。
 */
export function projectChatTurns(value: unknown, where = 'memory.read-recent'): ChatTurnsView {
  const raw = asRecord(value, where);
  const entityId = asString(raw['entityId'], `${where}.entityId`, 64);
  const list = asArray(raw['turns'], `${where}.turns`, 200);
  const turns: ChatTurnView[] = [];
  for (let i = 0; i < list.length; i += 1) {
    const at = `${where}.turns[${i}]`;
    let record: Record<string, unknown>;
    try {
      record = asRecord(list[i], at);
    } catch {
      continue;
    }
    const role = record['role'];
    if (role !== 'user' && role !== 'assistant') continue;
    try {
      turns.push({
        turnId: asString(record['turnId'], `${at}.turnId`, 64),
        role,
        content: asString(record['content'], `${at}.content`, MAX_TEXT),
        createdAtMs: asInt(record['createdAtMs'], `${at}.createdAtMs`, 0, Number.MAX_SAFE_INTEGER),
      });
    } catch {
      // 单条不合规就跳过，不拖垮整个面板
      continue;
    }
  }
  // 上游 DESC → 界面正序（见上方注释：不能用时间 sort）
  turns.reverse();
  return { entityId, turns };
}

export { asRecord, asArray, asString, asBool, asInt, MAX_TEXT };

// ---------------------------------------------------------------------------
// 玩法控制（T9）
//
// 这一组比其它投影更严格——因为它面对的是
// 插件清单、身份、地址这三类最容易泄露的东西。
//
// 原则：**字段名可以出去，值不行；展示与否可以出去，凭据不行**。
// ---------------------------------------------------------------------------

/** 单个字段 schema 的可见部分。只留名字 / 类型 / 是否必填。 */
function asFieldSchema(value: unknown, where: string): PlayFieldSchemaView {
  const r = asRecord(value, where);
  const name = asString(r['name'], `${where}.name`, 64);
  const rawType = r['type'];
  let type: PlayFieldSchemaView['type'];
  switch (rawType) {
    case 'string':
    case 'integer':
    case 'number':
    case 'boolean':
      type = rawType;
      break;
    default:
      // 非基本类型（对象 / 数组）不做动态表单，降级成 string 让前端可以手填
      type = 'string';
      break;
  }
  return { name, type, required: r['required'] === true };
}

/** 插件摘要列表。 */
export function projectPlayPlugins(value: unknown): readonly PlayPluginView[] {
  const arr = asArray(value, 'play.plugins', 32);
  const out: PlayPluginView[] = [];
  for (let i = 0; i < arr.length; i += 1) {
    const where = `play.plugins[${i}]`;
    const r = asRecord(arr[i], where);
    const fieldsRaw = asArray(r['addressFields'] ?? [], `${where}.addressFields`, 32);
    const identityRaw = asArray(r['identityFieldNames'] ?? [], `${where}.identityFieldNames`, 32);
    out.push({
      pluginId: asString(r['pluginId'], `${where}.pluginId`, 128),
      displayName: asString(r['displayName'], `${where}.displayName`, 128),
      gameId: asString(r['gameId'], `${where}.gameId`, 64),
      ready: r['ready'] === true,
      addressFields: fieldsRaw.map((f, j) => asFieldSchema(f, `${where}.addressFields[${j}]`)),
      identityFieldNames: identityRaw.map((n, j) =>
        asString(n, `${where}.identityFieldNames[${j}]`, 64),
      ),
      identityUsernameOnly:
        r['identityUsernameOnly'] === false
          ? false
          : identityRaw.length === 1 && identityRaw[0] === 'username',
    });
  }
  return out;
}

/** 从 `plugin.list` 响应中提取插件 id 与激活状态（供桌面主进程再逐个拉取 manifest）。 */
export function extractPlayPluginEntries(
  listValue: unknown,
): readonly { readonly pluginId: string; readonly activation: string | undefined }[] {
  const root =
    typeof listValue === 'object' && listValue !== null
      ? (listValue as Record<string, unknown>)
      : {};
  const plugins = Array.isArray(root['plugins']) ? (root['plugins'] as unknown[]) : [];
  const out: Array<{ readonly pluginId: string; readonly activation: string | undefined }> = [];
  for (const p of plugins) {
    if (typeof p !== 'object' || p === null) continue;
    const rec = p as Record<string, unknown>;
    const id = rec['pluginId'];
    if (typeof id !== 'string' || id === '') continue;
    const activation = typeof rec['activation'] === 'string' ? rec['activation'] : undefined;
    out.push({ pluginId: id, activation });
  }
  return out;
}

/** 从 JSON Schema 抽出可见字段名与基本类型（忽略路径、描述与非基本结构）。 */
function fieldsOfPlaySchema(schemaValue: unknown): unknown[] {
  if (typeof schemaValue !== 'object' || schemaValue === null) return [];
  const s = schemaValue as Record<string, unknown>;
  const props = s['properties'];
  if (typeof props !== 'object' || props === null) return [];
  const required = Array.isArray(s['required']) ? (s['required'] as unknown[]) : [];

  const out: unknown[] = [];
  for (const [name, def] of Object.entries(props as Record<string, unknown>)) {
    const d = typeof def === 'object' && def !== null ? (def as Record<string, unknown>) : {};
    out.push({
      name,
      type: typeof d['type'] === 'string' ? d['type'] : 'string',
      required: required.includes(name),
    });
  }
  return out;
}

/** 仅抽出身份字段名（绝不返回身份实值）。 */
function fieldNamesOfPlaySchema(schemaValue: unknown): string[] {
  if (typeof schemaValue !== 'object' || schemaValue === null) return [];
  const s = schemaValue as Record<string, unknown>;
  const props = s['properties'];
  if (typeof props !== 'object' || props === null) return [];
  return Object.keys(props as Record<string, unknown>);
}

/**
 * 把 `@wisp/play` 的 `play.plugins` 响应（`{ plugins: [...] }`）或旧版
 * 「插件运行时激活态 + Manifest」数组整理成桌面端 `play.plugins` 信封 `{ plugins }`。
 *
 * 兼容两条输入形态：
 *   1. 新路径（`@wisp/play` `play.plugins` RPC）：`{ plugins: [...] }` → 逐字段经 `projectPlayPlugins` 重建；
 *   2. 旧路径（E8 回归兼容）：`[{ pluginId, activation, manifest }]` → 过滤无 `join` 项，按
 *      `activation === 'active'` fail-closed 判定 `ready`，再经 `projectPlayPlugins` 重建。
 */
export function projectPlayPluginsResponse(
  input:
    | unknown
    | readonly {
        readonly pluginId: string;
        readonly activation?: string | undefined;
        readonly manifest: unknown;
      }[],
): { readonly plugins: readonly PlayPluginView[] } {
  if (!Array.isArray(input)) {
    const root = asRecord(input, 'play.plugins');
    return { plugins: projectPlayPlugins(root['plugins']) };
  }

  const raw: unknown[] = [];
  for (const item of input) {
    if (typeof item !== 'object' || item === null) continue;
    const rec = item as Record<string, unknown>;
    const pluginId = rec['pluginId'];
    const manifest = rec['manifest'];
    const activation = typeof rec['activation'] === 'string' ? rec['activation'] : undefined;
    if (typeof pluginId !== 'string' || pluginId === '') continue;
    if (typeof manifest !== 'object' || manifest === null) continue;
    const m = manifest as Record<string, unknown>;

    const join = m['join'];
    if (typeof join !== 'object' || join === null) continue;
    const j = join as Record<string, unknown>;

    const game = m['game'];
    const gameId =
      typeof game === 'object' && game !== null
        ? String((game as Record<string, unknown>)['id'] ?? 'unknown')
        : 'unknown';

    const displayName =
      typeof m['displayName'] === 'string' ? m['displayName'] : pluginId;

    raw.push({
      pluginId,
      displayName,
      gameId,
      ready: activation === 'active',
      addressFields: fieldsOfPlaySchema(j['addressSchema']),
      identityFieldNames: fieldNamesOfPlaySchema(j['identitySchema']),
    });
  }
  return { plugins: projectPlayPlugins(raw) };
}

/**
 * 用户位置。
 *
 * 这里**允许**返回地址实值：它是用户自己填的，界面还要回填进表单供修改。
 * 但**身份从不属于地址**，所以不可能从这里泄出。
 */
export function projectUserPresence(value: unknown): UserPresenceView {
  const r = asRecord(value, 'play.presence');
  const present = r['present'] === true;
  if (!present) {
    return { present: false, pluginId: null, label: null, address: null, reportedAt: null };
  }

  const addressRaw = asNullableRecord(r['address'], 'play.presence.address');
  let address: Record<string, string | number | boolean> | null = null;
  if (addressRaw !== null) {
    address = {};
    for (const [k, v] of Object.entries(addressRaw)) {
      // 只接受基本类型；嵌套结构不展示（也不透传）
      if (typeof v === 'string') address[k] = v.slice(0, 256);
      else if (typeof v === 'number' && Number.isFinite(v)) address[k] = v;
      else if (typeof v === 'boolean') address[k] = v;
    }
  }

  return {
    present: true,
    pluginId: asOptionalString(r['pluginId'], 'play.presence.pluginId', 128),
    label: asOptionalString(r['label'], 'play.presence.label', 128),
    address,
    reportedAt: asOptionalString(r['reportedAt'], 'play.presence.reportedAt', 64),
  };
}

/**
 * 拼出「该实体在每个游戏里的状态」。
 *
 * `entityId` 参数**不参与计算**，只是迁移期保留的签名（原先在 `main.ts` 里
 * 也传了它却没用）。保留是为了不在本次改动里顺手改调用点；新调用方可以
 * 省略。`void entityId` 标明"确实不用"，免得读者以为漏了过滤逻辑。
 *
 * 数据来源（两者的**字段层级不同**，这是本函数存在的主要复杂度）：
 *   - `play.saves.list`：只给 `saveKey / pluginId / gameId / revision /
 *     currentState / worldCount` —— **不含** `joinCount` 与 `lastJoinResult`
 *   - 每份存档再补一次 `play.inspect`，其 `detail` 里才有
 *     `detail.worlds[]`（每项含 `worldKey / label / joinCount / lastJoinResult`）
 *     与 `detail.current`（含当前 `worldKey`）
 *   - `play.presence.get`：用户在哪个世界，**仅作世界名的兜底来源**
 *
 * 三个容易踩的点：
 *   1. `joinCount` / `lastJoinResult` 只在 `detail.worlds[]` 里。读顶层
 *      `rec['joinCount']` 会恒得 `0` / `null`（历史缺陷，实机表现为
 *      「曾加入 0 次」且顶栏没有最近加入结果）。
 *   2. `worldLabel` 不能只靠 presence：用户位置 4 小时过期或可被手动清除，
 *      但伙伴可能仍在世界里。所以优先用 `detail.current.worldKey` 命中
 *      `detail.worlds[].label`，presence 只作兜底。
 *   3. **身份只报形式，不报值。** 这里只读 `identityInfo.{keyCount,keys}`，
 *      绝不触碰 `identity.values` / `secretRefs` / 世界项里的 `address`。
 *
 * 放在 `projection.ts` 而不是 `main.ts` 的原因：`main.ts` 直接 import
 * Electron 运行时，纯 Node 测试导入不了；迁到这里才能对上面三点做实测，
 * 也与 `projectPlayPluginsResponse`（E8）的模式一致。
 */
export function buildPlayStatus(
  savesValue: unknown,
  presenceValue: unknown,
  entityId?: string,
): EntityPlayStatusView[] {
  const savesRoot = isRecord(savesValue) ? savesValue : {};
  const saves = Array.isArray(savesRoot['saves']) ? (savesRoot['saves'] as unknown[]) : [];

  const presRoot = isRecord(presenceValue) ? presenceValue : {};

  // `play.presence.get` 的**真实**形态是 `{ current, presenceRevision, freshnessNote, expired }`
  // —— 它**没有** `present` 布尔字段（见 `src/play/control.ts` 的 `play.presence.get`
  // handler：`current === null` 即「没有位置」）。
  //
  // 而渲染层的 `projectUserPresence()` 输出的是 `{ present, pluginId, label, ... }`。
  // 两种形态都要认：本函数被主进程用原始 RPC 返回调用，但测试与未来可能的
  // 另一条调用路径可能喂投影后的形状。**只判 `present` 会让真实调用路径
  // 永远拿不到位置**，导致存档里没有 `label` 时世界名丢失。
  const presCurrentRaw = isRecord(presRoot['current']) ? presRoot['current'] : null;
  const hasExplicitPresentFlag = typeof presRoot['present'] === 'boolean';
  // 三态：
  //   1. 有 `present` 布尔 —— 投影后的形态（`projectUserPresence()`）：
  //      位置信息在**顶层** `pluginId` / `label`，没有 `current`。
  //   2. 无 `present` —— 内核真实形态：位置信息在 `current` 里。
  //   3. 都没有 —— 没有位置。
  const presencePresent = hasExplicitPresentFlag
    ? presRoot['present'] === true
    : presCurrentRaw !== null;
  const presCurrent = hasExplicitPresentFlag ? null : presencePresent ? presCurrentRaw : null;

  // presence 也可能把当前世界放在顶层（`play.presence.get` 投影后就是这样）。
  //
  // **但只有 presencePresent 为真时才能读** —— 否则用户已清除位置、上游却把
  // label 留在顶层（或 present:false 但 label 还在），界面就会显示一个已失效
  // 的世界名。这条守卫是实测发现的缺陷（A 席盲审）。
  const presPluginId = !presencePresent
    ? null
    : presCurrent !== null && typeof presCurrent['pluginId'] === 'string'
      ? (presCurrent['pluginId'] as string)
      : typeof presRoot['pluginId'] === 'string'
        ? (presRoot['pluginId'] as string)
        : null;
  const presLabelRaw = !presencePresent
    ? null
    : presCurrent !== null && typeof presCurrent['label'] === 'string'
      ? (presCurrent['label'] as string)
      : typeof presRoot['label'] === 'string'
        ? (presRoot['label'] as string)
        : null;

  const games: EntityPlayStatusView[] = [];
  for (const s of saves) {
    if (!isRecord(s)) continue;
    const rec = s;
    const pluginId = typeof rec['pluginId'] === 'string' ? rec['pluginId'] : null;
    if (pluginId === null) continue;

    const rawState = rec['currentState'];
    let state: EntityPlayStatusView['state'] = 'unknown';
    if (rawState === 'idle' || rawState === 'in-world' || rawState === 'joining' || rawState === 'leaving') {
      state = rawState;
    }

    const detail = isRecord(rec['detail']) ? rec['detail'] : {};
    const worlds: Record<string, unknown>[] = Array.isArray(detail['worlds'])
      ? (detail['worlds'] as unknown[]).filter(isRecord)
      : [];

    const currentWorldKey =
      isRecord(detail['current']) && typeof detail['current']['worldKey'] === 'string'
        ? (detail['current']['worldKey'] as string)
        : null;

    // ---- joinCount：优先跨世界累加，worlds 为空时才回退顶层 ----
    //
    // 注意「worlds 全是脏值」是第三条路：此时累加结果是 0，但那不是真的 0，
    // 只是没读到有效项。为了不把「曾加入 0 次」这种假象报给用户，
    // 有效项为 0 时与空数组走同一回退逻辑。
    //
    // 钳制统一放在**两条分支之后**：顶层值也可能是 1000001 这类，
    // 而 `projectEntityPlayStatus` 里的 `asInt` 是拒绝越界（抛错）、不是钳制 ——
    // 只钳 worlds 分支的话，兼容回退路径会让整份状态查询失败。
    let joinCount = 0;
    let validWorldCounts = 0;
    for (const w of worlds) {
      const n = w['joinCount'];
      if (typeof n === 'number' && Number.isSafeInteger(n) && n > 0) {
        joinCount += n;
        validWorldCounts += 1;
      }
    }
    if (validWorldCounts === 0) {
      const raw = rec['joinCount'];
      joinCount = typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0 ? raw : 0;
    }
    // 防止病态输入把数字撑爆（投影层后面还会再校验一次）
    if (joinCount > 1_000_000) joinCount = 1_000_000;

    // ---- lastJoinResult：当前世界优先，其次最近一条有结果的，最后回退顶层 ----
    let lastJoinResult: string | null = null;
    const hitCurrent =
      currentWorldKey === null ? undefined : worlds.find((w) => w['worldKey'] === currentWorldKey);
    if (hitCurrent !== undefined && typeof hitCurrent['lastJoinResult'] === 'string' && hitCurrent['lastJoinResult'] !== '') {
      lastJoinResult = hitCurrent['lastJoinResult'];
    }
    if (lastJoinResult === null) {
      // 「最近一条」取**数组首项**（有结果的那一条）。
      //
      // 依据：`src/play/broker.ts` 的 `pushWorld()` 是 `[entry, ...rest]`，
      // 即新世界/刚更新过的世界插在**首部**（旧的往后排，超上限截尾）。
      // 所以首项≈最近。**不是末项** —— 末项是最旧的。
      //
      // 真正的主路径是上面的 `currentWorldKey` 命中，这条只是兜底：
      // 例如 `current` 缺失（存档里 state 为 idle 但历史上加入过）。
      for (const w of worlds) {
        const v = w['lastJoinResult'];
        if (typeof v === 'string' && v !== '') {
          lastJoinResult = v;
          break;
        }
      }
    }
    if (lastJoinResult === null) {
      const raw = rec['lastJoinResult'];
      if (typeof raw === 'string' && raw !== '') lastJoinResult = raw;
    }

    // ---- 身份形式（只读形式，绝不读值）----
    const identityInfo = isRecord(detail['identityInfo']) ? detail['identityInfo'] : {};
    const keysRaw = Array.isArray(identityInfo['keys']) ? (identityInfo['keys'] as unknown[]) : [];
    const identityFieldNames = keysRaw.filter((x): x is string => typeof x === 'string');
    const identityKeyCount =
      typeof identityInfo['keyCount'] === 'number' ? identityInfo['keyCount'] : identityFieldNames.length;

    // ---- worldLabel：存档优先，presence 兜底；idle 一律 null ----
    let worldLabel: string | null = null;
    if (state === 'in-world' || state === 'joining' || state === 'leaving') {
      if (hitCurrent !== undefined) {
        const label = hitCurrent['label'];
        if (typeof label === 'string' && label !== '') worldLabel = label;
      }
      if (worldLabel === null && presLabelRaw !== null && presLabelRaw !== '' && presPluginId === pluginId) {
        worldLabel = presLabelRaw;
      }
    }

    games.push({
      // 出口处按 DTO 上限裁剪：见 `PLAY_LABEL_MAX` 那组常量的注释。
      // 不裁剪的话单个超长字段会让整条 play.status 被投影层拒绝。
      pluginId: clip(pluginId, PLAY_ID_MAX),
      gameId: clip(typeof rec['gameId'] === 'string' ? rec['gameId'] : 'unknown', PLAY_GAME_ID_MAX),
      state,
      worldLabel: worldLabel === null ? null : clip(worldLabel, PLAY_LABEL_MAX),
      identityMode: identityKeyCount > 0 ? 'configured' : 'default-name',
      identityFieldNames: identityFieldNames
        .slice(0, PLAY_MAX_FIELD_NAMES)
        .map((n) => clip(n, PLAY_FIELD_NAME_MAX)),
      lastJoinResult: lastJoinResult === null ? null : clip(lastJoinResult, PLAY_JOIN_RESULT_MAX),
      joinCount,
    });
  }

  // 游戏条目数也要裁剪，且**不能简单截断前 N 个** —— 多游戏场景下
  // 被截掉的可能恰好是当前正在玩的那个。有活跃态的优先留在前面。
  if (games.length > PLAY_MAX_GAMES) {
    const ACTIVE_RANK: Record<string, number> = {
      'in-world': 0,
      joining: 1,
      leaving: 2,
      idle: 3,
      unknown: 4,
    };
    games.sort((a, b) => (ACTIVE_RANK[a.state] ?? 9) - (ACTIVE_RANK[b.state] ?? 9));
    games.length = PLAY_MAX_GAMES;
  }

  void entityId;
  return games;
}

/**
 * 实体玩法状态列表。
 *
 * 身份只报「形式」（默认名 / 已配置）与字段名，**从不报值**。
 */
export function projectEntityPlayStatus(value: unknown): EntityPlayStatusList {
  const r = asRecord(value, 'play.status');
  const gamesRaw = asArray(r['games'] ?? [], 'play.status.games', PLAY_MAX_GAMES);
  const games: EntityPlayStatusView[] = [];
  for (let i = 0; i < gamesRaw.length; i += 1) {
    const where = `play.status.games[${i}]`;
    const g = asRecord(gamesRaw[i], where);
    const rawState = g['state'];
    const state: EntityPlayStatusView['state'] =
      rawState === 'idle' || rawState === 'in-world' || rawState === 'joining' || rawState === 'leaving'
        ? rawState
        : 'unknown';
    const rawMode = g['identityMode'];
    const identityMode: EntityPlayStatusView['identityMode'] =
      rawMode === 'default-name' || rawMode === 'configured' ? rawMode : 'unknown';
    const namesRaw = asArray(g['identityFieldNames'] ?? [], `${where}.identityFieldNames`, PLAY_MAX_FIELD_NAMES);

    games.push({
      pluginId: asString(g['pluginId'], `${where}.pluginId`, PLAY_ID_MAX),
      gameId: asString(g['gameId'], `${where}.gameId`, PLAY_GAME_ID_MAX),
      state,
      worldLabel: asOptionalString(g['worldLabel'], `${where}.worldLabel`, PLAY_LABEL_MAX),
      identityMode,
      identityFieldNames: namesRaw.map((n, j) =>
        asString(n, `${where}.identityFieldNames[${j}]`, PLAY_FIELD_NAME_MAX),
      ),
      lastJoinResult: asOptionalString(g['lastJoinResult'], `${where}.lastJoinResult`, PLAY_JOIN_RESULT_MAX),
      joinCount: asInt(g['joinCount'] ?? 0, `${where}.joinCount`, 0, 1_000_000),
    });
  }
  return {
    entityId: asString(r['entityId'], 'play.status.entityId', 128),
    games,
  };
}

// ---------------------------------------------------------------------------
// 插件管理（Wave 4 T4.2）
//
// 严格逐字段重建（禁止 `{...raw}`）：
//   - `package` / `pluginId` 禁止含本地绝对路径或 `file:` 规格
//   - `configSchema` 仅保留受限 JSON Schema 关键字，且 `writeOnly` 字段剥离 `default`/`enum`/`const`
//   - `config` 中任何 `writeOnly` 字段或含 `$secretRef` 的对象均强制掩码为 `'********'`
//   - `description` / `errorMessage` / `diagnostics[].message` 剥离意外出现的本地文件系统路径
// ---------------------------------------------------------------------------

const PLUGIN_REDACTED_MASK = '********';
const MAX_PLUGINS = 256;
const MAX_PLUGIN_SCHEMA_DEPTH = 8;
const MAX_PLUGIN_SCHEMA_PROPS = 128;
const MAX_PLUGIN_CONFIG_DEPTH = 8;
const MAX_PLUGIN_CONFIG_KEYS = 128;
const MAX_PLUGIN_CONFIG_ARRAY = 256;
const MAX_PLUGIN_DIAGNOSTICS = 64;
const ALLOWED_SCHEMA_TYPES = new Set([
  'string',
  'number',
  'integer',
  'boolean',
  'object',
  'array',
  'null',
]);
const ALLOWED_PLUGIN_STATES = new Set<InstalledPluginState>([
  'active',
  'disabled',
  'error',
  'incompatible',
  'invalid-config',
]);
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function sanitizePluginText(rawText: string, max: number): string {
  let text = rawText
    .replace(/file:\/\/[^\s'")\]}>,]+/gi, '<redacted-path>')
    // UNC 网络共享路径（\\host\share\... 与 \\?\ 前缀）。
    // 必须排在盘符正则**之前**：`[A-Za-z]:[\\/]` 匹配不到 UNC，
    // 但反过来若不先去掉 UNC，`\\host\share` 里也不会被盘符规则命中 —— 会直接漏出去。
    .replace(/\\\\[^\s'")\]}>,;]*/g, '<redacted-path>')
    .replace(/[A-Za-z]:[\\/][^\s'")\]}>,;]+/g, '<redacted-path>')
    .replace(
      /(^|[\s'":(\[])\/(?:tmp|var|private|home|Users|root|opt|etc|mnt|Volumes)\/[^\s'")\]}>,;]+/g,
      '$1<redacted-path>',
    );
  const chars = [...text];
  if (chars.length > max) {
    text = chars.slice(0, max).join('');
  }
  return text;
}

function asSafePluginId(value: unknown, where: string, max: number): string {
  const s = asString(value, where, max);
  if (
    s.trim() === '' ||
    /[\0\r\n\\]/.test(s) ||
    /^(?:file:|\/|[A-Za-z]:[\\/])/i.test(s) ||
    s.includes('..')
  ) {
    bad(`${where}: 非法插件标识或包含本地路径`);
  }
  return s;
}

function isSecretRefRecord(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  return '$secretRef' in (value as Record<string, unknown>);
}

function projectionJsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  if (typeof a !== typeof b) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    return a.every((item, i) => projectionJsonEqual(item, b[i]));
  }
  if (typeof a === 'object' && typeof b === 'object') {
    const ao = a as Record<string, unknown>;
    const bo = b as Record<string, unknown>;
    const ak = Object.keys(ao);
    const bk = Object.keys(bo);
    if (ak.length !== bk.length) return false;
    return ak.every(
      (k) =>
        Object.prototype.hasOwnProperty.call(bo, k) &&
        projectionJsonEqual(ao[k], bo[k]),
    );
  }
  return false;
}

function projectionSchemaTypeMatches(
  typeSpec: string | readonly string[],
  value: unknown,
): boolean {
  const types = Array.isArray(typeSpec) ? typeSpec : [typeSpec];
  for (const t of types) {
    switch (t) {
      case 'null':
        if (value === null) return true;
        break;
      case 'boolean':
        if (typeof value === 'boolean') return true;
        break;
      case 'number':
        if (typeof value === 'number' && Number.isFinite(value)) return true;
        break;
      case 'integer':
        if (typeof value === 'number' && Number.isSafeInteger(value)) return true;
        break;
      case 'string':
        if (typeof value === 'string') return true;
        break;
      case 'array':
        if (Array.isArray(value)) return true;
        break;
      case 'object':
        if (typeof value === 'object' && value !== null && !Array.isArray(value)) return true;
        break;
      default:
        break;
    }
  }
  return false;
}

function isProjectionSchemaBranchCompatible(
  branch: PluginConfigSchemaView,
  value: unknown,
): boolean {
  if (branch.writeOnly === true && isSecretRefRecord(value)) {
    return true;
  }
  if (branch.type !== undefined && !projectionSchemaTypeMatches(branch.type, value)) {
    return false;
  }
  const isMaskedOrRef = isSecretRefRecord(value) || value === PLUGIN_REDACTED_MASK;
  if (!(branch.writeOnly === true && isMaskedOrRef)) {
    if (branch.const !== undefined && !projectionJsonEqual(value, branch.const)) {
      return false;
    }
    if (
      branch.enum !== undefined &&
      !branch.enum.some((item) => projectionJsonEqual(value, item))
    ) {
      return false;
    }
  }
  if (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    branch.properties !== undefined
  ) {
    const rec = value as Record<string, unknown>;
    for (const [pk, propSchema] of Object.entries(branch.properties)) {
      if (!Object.prototype.hasOwnProperty.call(rec, pk)) continue;
      const pv = rec[pk];
      const propMaskedOrRef = isSecretRefRecord(pv) || pv === PLUGIN_REDACTED_MASK;
      if (propSchema.writeOnly === true && propMaskedOrRef) continue;
      if (propSchema.const !== undefined && !projectionJsonEqual(pv, propSchema.const)) {
        return false;
      }
      if (
        propSchema.enum !== undefined &&
        !propSchema.enum.some((item) => projectionJsonEqual(pv, item))
      ) {
        return false;
      }
      if (propSchema.type !== undefined && !projectionSchemaTypeMatches(propSchema.type, pv)) {
        return false;
      }
    }
  }
  return true;
}

/** 展开含 `oneOf` 的候选 Schema 列表；无匹配分支时 fail-closed 回退到全部类型兼容/全量分支，绝不漏脱敏。 */
function expandProjectionCandidateSchemas(
  initial: readonly PluginConfigSchemaView[],
  value: unknown,
): PluginConfigSchemaView[] {
  const out: PluginConfigSchemaView[] = [];
  const seen = new Set<PluginConfigSchemaView>();
  const queue: PluginConfigSchemaView[] = [...initial];

  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (seen.has(cur)) continue;
    seen.add(cur);
    out.push(cur);

    if (cur.oneOf !== undefined && cur.oneOf.length > 0) {
      let picked = cur.oneOf.filter((b) => isProjectionSchemaBranchCompatible(b, value));
      if (picked.length === 0) {
        picked = cur.oneOf.filter(
          (b) =>
            b.type === undefined ||
            projectionSchemaTypeMatches(b.type, value) ||
            (b.writeOnly === true && isSecretRefRecord(value)),
        );
      }
      if (picked.length === 0) {
        picked = [...cur.oneOf];
      }
      for (const b of picked) {
        if (!seen.has(b)) queue.push(b);
      }
    }
  }

  return out;
}

function projectPluginJsonValueWithSchemas(
  value: unknown,
  schemas: readonly PluginConfigSchemaView[],
  where: string,
  depth: number,
): PluginJsonValue {
  if (depth > MAX_PLUGIN_CONFIG_DEPTH) {
    bad(`${where}: 嵌套深度超过 ${MAX_PLUGIN_CONFIG_DEPTH}`);
  }

  const candidates = expandProjectionCandidateSchemas(schemas, value);

  if (candidates.some((s) => s.writeOnly === true)) {
    if (value === null) return null;
    if (value === undefined) bad(`${where}: 非法 undefined`);
    return PLUGIN_REDACTED_MASK;
  }

  if (isSecretRefRecord(value)) {
    return PLUGIN_REDACTED_MASK;
  }

  if (value === null || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) bad(`${where}: 非有限数值`);
    return value;
  }
  if (typeof value === 'string') {
    return asString(value, where, 4096);
  }
  if (Array.isArray(value)) {
    const arr = asArray(value, where, MAX_PLUGIN_CONFIG_ARRAY);
    const itemSchemas: PluginConfigSchemaView[] = [];
    for (const cand of candidates) {
      if (cand.items !== undefined) itemSchemas.push(cand.items);
    }
    const out: PluginJsonValue[] = [];
    for (let i = 0; i < arr.length; i += 1) {
      out.push(
        projectPluginJsonValueWithSchemas(arr[i], itemSchemas, `${where}[${i}]`, depth + 1),
      );
    }
    return out;
  }
  if (typeof value === 'object') {
    const rec = asRecord(value, where);
    const entries = Object.entries(rec);
    if (entries.length > MAX_PLUGIN_CONFIG_KEYS) {
      bad(`${where}: 键数超过 ${MAX_PLUGIN_CONFIG_KEYS}`);
    }
    const out: Record<string, PluginJsonValue> = {};
    for (const [k, v] of entries) {
      if (DANGEROUS_KEYS.has(k) || k === '' || [...k].length > 128) {
        bad(`${where}: 非法键名`);
      }
      const subSchemas: PluginConfigSchemaView[] = [];
      for (const cand of candidates) {
        if (cand.properties !== undefined && Object.prototype.hasOwnProperty.call(cand.properties, k)) {
          const propSchema = cand.properties[k];
          if (propSchema !== undefined) subSchemas.push(propSchema);
        } else if (
          cand.additionalProperties !== undefined &&
          typeof cand.additionalProperties !== 'boolean'
        ) {
          subSchemas.push(cand.additionalProperties);
        }
      }
      out[k] = projectPluginJsonValueWithSchemas(v, subSchemas, `${where}.${k}`, depth + 1);
    }
    return out;
  }

  bad(`${where}: 非 JSON 值`);
}

function projectPluginJsonValue(
  value: unknown,
  schema: PluginConfigSchemaView | null,
  where: string,
  depth: number,
): PluginJsonValue {
  return projectPluginJsonValueWithSchemas(
    value,
    schema === null ? [] : [schema],
    where,
    depth,
  );
}

function projectPluginConfigObject(
  value: unknown,
  schema: PluginConfigSchemaView | null,
  where: string,
): Readonly<Record<string, PluginJsonValue>> {
  if (value === null || value === undefined) return {};
  const rec = asRecord(value, where);
  const projected = projectPluginJsonValue(rec, schema, where, 0);
  if (typeof projected !== 'object' || projected === null || Array.isArray(projected)) {
    bad(`${where}: 配置顶层必须是对象`);
  }
  return projected as Readonly<Record<string, PluginJsonValue>>;
}

export function projectPluginConfigSchema(
  value: unknown,
  where = 'configSchema',
  depth = 0,
): PluginConfigSchemaView {
  if (depth > MAX_PLUGIN_SCHEMA_DEPTH) {
    bad(`${where}: Schema 嵌套深度超过 ${MAX_PLUGIN_SCHEMA_DEPTH}`);
  }
  const raw = asRecord(value, where);
  const out: Record<string, unknown> = {};
  const isWriteOnly = raw['writeOnly'] === true;

  if (raw['type'] !== undefined) {
    const rawType = raw['type'];
    if (typeof rawType === 'string') {
      if (!ALLOWED_SCHEMA_TYPES.has(rawType)) bad(`${where}.type`);
      out['type'] = rawType;
    } else if (Array.isArray(rawType)) {
      const types = asArray(rawType, `${where}.type`, 7).map((t, idx) => {
        const ts = asString(t, `${where}.type[${idx}]`, 16);
        if (!ALLOWED_SCHEMA_TYPES.has(ts)) bad(`${where}.type[${idx}]`);
        return ts;
      });
      out['type'] = types;
    } else {
      bad(`${where}.type`);
    }
  }

  if (raw['title'] !== undefined && raw['title'] !== null) {
    out['title'] = sanitizePluginText(asString(raw['title'], `${where}.title`, 128), 128);
  }
  if (raw['description'] !== undefined && raw['description'] !== null) {
    out['description'] = sanitizePluginText(
      asString(raw['description'], `${where}.description`, 512),
      512,
    );
  }
  if (isWriteOnly) {
    out['writeOnly'] = true;
  } else {
    if (raw['format'] === 'acp-profile') {
      out['format'] = 'acp-profile';
    }
    if (raw['default'] !== undefined) {
      out['default'] = projectPluginJsonValue(raw['default'], null, `${where}.default`, depth + 1);
    }
    if (raw['const'] !== undefined) {
      out['const'] = projectPluginJsonValue(raw['const'], null, `${where}.const`, depth + 1);
    }
    if (raw['enum'] !== undefined) {
      const enumArr = asArray(raw['enum'], `${where}.enum`, 128);
      out['enum'] = enumArr.map((item, idx) =>
        projectPluginJsonValue(item, null, `${where}.enum[${idx}]`, depth + 1),
      );
    }
  }

  if (raw['required'] !== undefined) {
    const reqArr = asArray(raw['required'], `${where}.required`, MAX_PLUGIN_SCHEMA_PROPS);
    out['required'] = reqArr.map((item, idx) =>
      asString(item, `${where}.required[${idx}]`, 128),
    );
  }

  if (raw['properties'] !== undefined && raw['properties'] !== null) {
    const propsRec = asRecord(raw['properties'], `${where}.properties`);
    const entries = Object.entries(propsRec);
    if (entries.length > MAX_PLUGIN_SCHEMA_PROPS) {
      bad(`${where}.properties: 超过 ${MAX_PLUGIN_SCHEMA_PROPS} 项`);
    }
    const propsOut: Record<string, PluginConfigSchemaView> = {};
    for (const [k, v] of entries) {
      if (DANGEROUS_KEYS.has(k) || k === '' || [...k].length > 128) {
        bad(`${where}.properties: 非法属性名`);
      }
      propsOut[k] = projectPluginConfigSchema(v, `${where}.properties.${k}`, depth + 1);
    }
    out['properties'] = propsOut;
  }

  if (raw['additionalProperties'] !== undefined) {
    const ap = raw['additionalProperties'];
    if (typeof ap === 'boolean') {
      out['additionalProperties'] = ap;
    } else {
      out['additionalProperties'] = projectPluginConfigSchema(
        ap,
        `${where}.additionalProperties`,
        depth + 1,
      );
    }
  }

  if (raw['items'] !== undefined && raw['items'] !== null) {
    out['items'] = projectPluginConfigSchema(raw['items'], `${where}.items`, depth + 1);
  }

  if (raw['oneOf'] !== undefined) {
    const branches = asArray(raw['oneOf'], `${where}.oneOf`, 16);
    out['oneOf'] = branches.map((b, idx) =>
      projectPluginConfigSchema(b, `${where}.oneOf[${idx}]`, depth + 1),
    );
  }

  for (const intKey of ['minLength', 'maxLength', 'minItems', 'maxItems'] as const) {
    if (raw[intKey] !== undefined) {
      out[intKey] = asInt(raw[intKey], `${where}.${intKey}`, 0, 1_000_000);
    }
  }
  for (const numKey of ['minimum', 'maximum'] as const) {
    if (raw[numKey] !== undefined) {
      const n = raw[numKey];
      if (typeof n !== 'number' || !Number.isFinite(n)) bad(`${where}.${numKey}`);
      out[numKey] = n;
    }
  }

  return out as PluginConfigSchemaView;
}

export function projectInstalledPlugin(value: unknown, where = 'plugin'): InstalledPluginView {
  const raw = asRecord(value, where);
  const pkg = asSafePluginId(raw['package'], `${where}.package`, 256);
  const pluginId = asSafePluginId(raw['pluginId'], `${where}.pluginId`, 256);
  const displayName = sanitizePluginText(
    asString(raw['displayName'], `${where}.displayName`, 128),
    128,
  );
  if (displayName.trim() === '') bad(`${where}.displayName: 不能为空`);

  const descRaw = raw['description'];
  const description =
    descRaw === null || descRaw === undefined
      ? ''
      : sanitizePluginText(asString(descRaw, `${where}.description`, 1024), 1024);

  const version = asOptionalString(raw['version'], `${where}.version`, 64);
  const category = asOptionalString(raw['category'], `${where}.category`, 64);
  const enabled = asBool(raw['enabled'], `${where}.enabled`);

  const rawState = raw['state'];
  if (
    typeof rawState !== 'string' ||
    !ALLOWED_PLUGIN_STATES.has(rawState as InstalledPluginState)
  ) {
    bad(`${where}.state: 非法插件状态`);
  }
  const state = rawState as InstalledPluginState;

  const allowVersionMismatch =
    raw['allowVersionMismatch'] === undefined
      ? false
      : asBool(raw['allowVersionMismatch'], `${where}.allowVersionMismatch`);

  const configSchema =
    raw['configSchema'] === null || raw['configSchema'] === undefined
      ? null
      : projectPluginConfigSchema(raw['configSchema'], `${where}.configSchema`, 0);

  const config = projectPluginConfigObject(raw['config'], configSchema, `${where}.config`);

  const errorCode = asOptionalString(raw['errorCode'], `${where}.errorCode`, 64);
  const errMsgRaw = asOptionalString(raw['errorMessage'], `${where}.errorMessage`, 512);
  const errorMessage = errMsgRaw === null ? null : sanitizePluginText(errMsgRaw, 512);

  const diagRaw = raw['diagnostics'];
  const diagnostics: PluginSchemaDiagnosticView[] =
    diagRaw === null || diagRaw === undefined
      ? []
      : asArray(diagRaw, `${where}.diagnostics`, MAX_PLUGIN_DIAGNOSTICS).map((item, idx) => {
          const d = asRecord(item, `${where}.diagnostics[${idx}]`);
          return {
            path: asString(d['path'], `${where}.diagnostics[${idx}].path`, 256),
            message: sanitizePluginText(
              asString(d['message'], `${where}.diagnostics[${idx}].message`, 512),
              512,
            ),
          };
        });

  const warnings = projectPluginWarnings(raw['warnings'], `${where}.warnings`);

  return {
    package: pkg,
    pluginId,
    displayName,
    description,
    version,
    category,
    enabled,
    state,
    allowVersionMismatch,
    configSchema,
    config,
    errorCode,
    errorMessage,
    diagnostics,
    warnings,
  };
}

/**
 * 投影非阻断配置告警。
 *
 * 只放行 `unknown-config-key` 一种 kind —— 白名单式投影，避免内核将来加新 kind 时
 * 未经审查就直接漏到渲染进程。键名一样走 `sanitizePluginText`，防本地路径泄漏。
 */
function projectPluginWarnings(value: unknown, where: string): PluginConfigWarningView[] {
  if (value === null || value === undefined) return [];
  return asArray(value, where, MAX_PLUGIN_DIAGNOSTICS).flatMap((item, idx) => {
    const w = asRecord(item, `${where}[${idx}]`);
    const kind = asString(w['kind'], `${where}[${idx}].kind`, 64);
    if (kind !== 'unknown-config-key') return [];
    const key = sanitizePluginText(asString(w['key'], `${where}[${idx}].key`, 256), 256);
    return [{ kind: 'unknown-config-key' as const, key }];
  });
}

export function projectPluginList(value: unknown): InstalledPluginListView {
  const raw = asRecord(value, 'plugins.list');
  const plugins = asArray(raw['plugins'], 'plugins.list.plugins', MAX_PLUGINS).map((item, idx) =>
    projectInstalledPlugin(item, `plugins.list.plugins[${idx}]`),
  );
  return { plugins };
}

export function projectPluginMutation(
  value: unknown,
  where = 'plugins.mutation',
): PluginMutationView {
  const raw = asRecord(value, where);
  return {
    plugin: projectInstalledPlugin(raw['plugin'], `${where}.plugin`),
  };
}

// ---------------------------------------------------------------------------
// Phase 2-A：伙伴生命周期 / 运行监控 / 我的游戏账号
// ---------------------------------------------------------------------------

/** `entity.set-status` 的结果（逐字段重建，不透传 config 全文）。 */
export function projectEntityStatusChange(value: unknown): EntityStatusChangeView {
  const r = asRecord(value, 'entity.set-status');
  const status = r['status'];
  if (status !== 'active' && status !== 'paused') bad('entity.set-status.status');
  return {
    entityId: asString(r['entityId'], 'entity.set-status.entityId', 128),
    status,
    controlEpoch: asInt(r['controlEpoch'] ?? 0, 'entity.set-status.controlEpoch', 0, Number.MAX_SAFE_INTEGER),
  };
}

/** `entity.mark-deleting` 的结果。 */
export function projectEntityMarkDeleting(value: unknown): EntityMarkDeletingView {
  const r = asRecord(value, 'entity.mark-deleting');
  return {
    entityId: asString(r['entityId'], 'entity.mark-deleting.entityId', 128),
    status: 'deleting',
    controlEpoch: asInt(r['controlEpoch'] ?? 0, 'entity.mark-deleting.controlEpoch', 0, Number.MAX_SAFE_INTEGER),
  };
}

/**
 * `entity.restore` 的结果。
 *
 * `status` 必须**恰好**是 `'active'`：内核里恢复的语义就是「回到可用状态」，
 * 若它回了别的值，说明两侧对恢复的理解已经不一致 —— 与其把那个字符串渲染到
 * 界面上（界面对非预期状态没有任何处理），不如按协议错误拒绝。
 */
export function projectEntityRestore(value: unknown): EntityRestoreView {
  const r = asRecord(value, 'entity.restore');
  const status = r['status'];
  if (status !== 'active') bad('entity.restore.status: 恢复后必须是 active');
  return {
    entityId: asString(r['entityId'], 'entity.restore.entityId', 128),
    status: 'active',
    controlEpoch: asInt(
      r['controlEpoch'] ?? 0,
      'entity.restore.controlEpoch',
      0,
      Number.MAX_SAFE_INTEGER,
    ),
  };
}

/**
 * `entity.purge` 的结果。
 *
 * `purged` 与 `dataDeleted` 两个布尔都**必须严格为 `true`**：界面拿到这个结果就会
 * 把该伙伴从回收站抹掉，如果内核其实没删干净（比如只删了状态没删目录），
 * 界面就再也无法让用户重试 —— 这两条断言是「不可逆动作必须在回包里自我证明」
 * 的最后一道。
 */
export function projectEntityPurge(value: unknown): EntityPurgeView {
  const r = asRecord(value, 'entity.purge');
  if (r['purged'] !== true) bad('entity.purge.purged: 必须为 true');
  if (r['dataDeleted'] !== true) bad('entity.purge.dataDeleted: 必须为 true');
  return {
    entityId: asString(r['entityId'], 'entity.purge.entityId', 128),
    purged: true,
    dataDeleted: true,
  };
}

/**
 * 档案热编辑结果：白名单投影六个字段。
 *
 * 内核回包里带着完整 `config` 与 `personaContent`（供 Kernel 内部刷新运行态），
 * 那些**一律不进 renderer** —— 界面需要的只是「变没变、新版本号、新指纹」。
 */
export function projectEntityUpdate(value: unknown): EntityUpdateView {
  const raw = asRecord(value, 'entityUpdate');
  const status = asString(raw['status'], 'entityUpdate.status', 16);
  // 状态只放行三种已知值：内核状态机之外的值说明两侧版本已经不一致，
  // 与其把它渲染成一个界面读不懂的字符串，不如直接按协议错误拒绝。
  if (status !== 'active' && status !== 'paused' && status !== 'deleting') {
    bad('entityUpdate.status: 未知状态');
  }
  const changed = asBool(raw['changed'], 'entityUpdate.changed');
  const warningsRaw = raw['warnings'];
  const warnings =
    warningsRaw === undefined || warningsRaw === null
      ? []
      : asArray(warningsRaw, 'entityUpdate.warnings', 32).map((item, index) =>
          asString(item, `entityUpdate.warnings[${index}]`, 512),
        );
  return {
    entityId: asString(raw['entityId'], 'entityUpdate.entityId', 64),
    status,
    changed,
    configVersion: asInt(
      raw['configVersion'],
      'entityUpdate.configVersion',
      1,
      Number.MAX_SAFE_INTEGER,
    ),
    fingerprint: asString(raw['fingerprint'], 'entityUpdate.fingerprint', 80),
    warnings,
  };
}

/**
 * 配额维度。
 *
 * `limit` 允许 `null` —— token 维度默认不限额（`policy.global.tokensPerHour === null`）。
 * 并发维度没有 `windowMs`，置 `null` 而不是编一个 0。
 */
function asQuotaDimension(value: unknown, where: string): QuotaDimensionView {
  const r = asRecord(value, where);
  const rawLimit = r['limit'];
  let limit: number | null = null;
  if (rawLimit !== null && rawLimit !== undefined) {
    limit = asInt(rawLimit, `${where}.limit`, 0, Number.MAX_SAFE_INTEGER);
  }
  const rawWindow = r['windowMs'];
  let windowMs: number | null = null;
  if (rawWindow !== null && rawWindow !== undefined) {
    windowMs = asInt(rawWindow, `${where}.windowMs`, 0, Number.MAX_SAFE_INTEGER);
  }
  return {
    limit,
    used: asInt(r['used'] ?? 0, `${where}.used`, 0, Number.MAX_SAFE_INTEGER),
    windowMs,
  };
}

/**
 * `quota.inspect` 的投影。
 *
 * **剥离**：`lastSeq`（内部账本序号）、`truncatedTailBytes`（塌缩文件诊断）、
 * `lastObservedRecordAtMs`（内部时钟）、`meter`（计量器内部名）、`slots`（调度器原始槽）。
 */
export function projectQuotaSnapshot(value: unknown): QuotaSnapshotView {
  const r = asRecord(value, 'quota.inspect');
  const dims = asRecord(r['dimensions'], 'quota.inspect.dimensions');

  let entity: QuotaSnapshotView['entity'] = null;
  const rawEntity = dims['entity'];
  if (rawEntity !== null && rawEntity !== undefined) {
    const e = asRecord(rawEntity, 'quota.inspect.dimensions.entity');
    entity = {
      entityId: asString(e['entityId'], 'quota.inspect.dimensions.entity.entityId', 128),
      minute: asQuotaDimension(e['minute'], 'quota.inspect.dimensions.entity.minute'),
      hour: asQuotaDimension(e['hour'], 'quota.inspect.dimensions.entity.hour'),
      concurrent: asQuotaDimension(e['concurrent'], 'quota.inspect.dimensions.entity.concurrent'),
    };
  }

  return {
    ledgerNow: asInt(r['ledgerNow'] ?? 0, 'quota.inspect.ledgerNow', 0, Number.MAX_SAFE_INTEGER),
    unsettled: asInt(r['unsettled'] ?? 0, 'quota.inspect.unsettled', 0, Number.MAX_SAFE_INTEGER),
    healthy: asBool(r['healthy'], 'quota.inspect.healthy'),
    globalMinute: asQuotaDimension(dims['globalMinute'], 'quota.inspect.dimensions.globalMinute'),
    globalHour: asQuotaDimension(dims['globalHour'], 'quota.inspect.dimensions.globalHour'),
    globalTokensHour: asQuotaDimension(
      dims['globalTokensHour'],
      'quota.inspect.dimensions.globalTokensHour',
    ),
    globalConcurrent: asQuotaDimension(
      dims['globalConcurrent'],
      'quota.inspect.dimensions.globalConcurrent',
    ),
    entity,
  };
}

/**
 * 延迟分位。
 *
 * ⚠️ 上游 `latencyPercentiles()` 返回的是 **`{ p50Ms, p99Ms }` 两项**，
 * 量的是**事件循环延迟**（histogram 采样），不是模型调用往返耗时；
 * 既没有 `p95`，也没有 `count`。
 *
 * 早先这里读 `p50` / `p95` / `p99` / `count`，四个键一个都对不上 ——
 * 界面会永久显示「无样本」。
 *
 * 所以：`p50` / `p99` 从 `p50Ms` / `p99Ms` 映射（单位就是毫秒），
 * `p95` 与 `count` 上游没有，一律 `null`（不编造）。
 */
function asLatency(value: unknown, where: string): LatencyView {
  const r = value === null || value === undefined ? {} : asRecord(value, where);
  const nullableNumber = (k: string): number | null => {
    const v = r[k];
    if (v === null || v === undefined) return null;
    if (typeof v !== 'number' || !Number.isFinite(v)) return null;
    return v < 0 ? null : v;
  };
  // p50Ms / p99Ms 可能是 0（无样本时上游返回 0），0 在这里没有意义 ——
  // 当作「无样本」比显示成 0ms 更诚实。
  const p50 = nullableNumber('p50Ms');
  const p99 = nullableNumber('p99Ms');
  return {
    p50: p50 === 0 ? null : p50,
    p95: null,
    p99: p99 === 0 ? null : p99,
    count: null,
  };
}

/** 计数表（原因 → 次数）。键名与数量都做上限，避免脏数据撑爆 DOM。 */
function asCountMap(value: unknown, where: string, maxKeys: number): Readonly<Record<string, number>> {
  const out: Record<string, number> = {};
  if (value === null || value === undefined) return out;
  const r = asRecord(value, where);
  const keys = Object.keys(r).slice(0, maxKeys);
  for (const k of keys) {
    const v = r[k];
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) continue;
    out[asString(k, `${where}.key`, 64)] = v;
  }
  return out;
}

/**
 * `kernel.metrics` 的投影。
 *
 * **剥离**（这些字段能反推内部架构，且会往 DOM 里塞超长串）：
 *   - `gateway.requestIds` —— UUID 数组
 *   - `gateway.modes` —— 测试 stub 的内部配置
 *   - `arbiter.releaseCount` / `actualExecuteCount` 之外的内部计数
 *   - `memory.dbPath` / 线程内部细节
 */
export function projectKernelMetrics(value: unknown): KernelMetricsView {
  const r = asRecord(value, 'kernel.metrics');
  const gateway = r['gateway'] === null || r['gateway'] === undefined ? {} : asRecord(r['gateway'], 'kernel.metrics.gateway');
  const scheduler =
    r['scheduler'] === null || r['scheduler'] === undefined ? {} : asRecord(r['scheduler'], 'kernel.metrics.scheduler');
  const slotsRaw =
    scheduler['slots'] === null || scheduler['slots'] === undefined
      ? {}
      : asRecord(scheduler['slots'], 'kernel.metrics.scheduler.slots');
  const recorder =
    r['recorder'] === null || r['recorder'] === undefined ? {} : asRecord(r['recorder'], 'kernel.metrics.recorder');

  const num = (v: unknown, where: string): number =>
    v === null || v === undefined ? 0 : asInt(v, where, 0, Number.MAX_SAFE_INTEGER);

  return {
    bootId: asString(r['bootId'] ?? '', 'kernel.metrics.bootId', 128),
    inFlight: num(gateway['inFlight'], 'kernel.metrics.gateway.inFlight'),
    gatewayDispatched: num(scheduler['gatewayDispatched'], 'kernel.metrics.scheduler.gatewayDispatched'),
    schedulerSlots: {
      global: num(slotsRaw['global'], 'kernel.metrics.scheduler.slots.global'),
      waitingUser: num(slotsRaw['waitingUser'], 'kernel.metrics.scheduler.slots.waitingUser'),
      latestExternal: num(slotsRaw['latestExternal'], 'kernel.metrics.scheduler.slots.latestExternal'),
    },
    rejections: asCountMap(scheduler['rejections'], 'kernel.metrics.scheduler.rejections', 32),
    cancelCount: num(scheduler['cancelCount'], 'kernel.metrics.scheduler.cancelCount'),
    globalCallCount: num(recorder['globalCallCount'], 'kernel.metrics.recorder.globalCallCount'),
    resultCodeCounts: asCountMap(recorder['resultCodeCounts'], 'kernel.metrics.recorder.resultCodeCounts', 32),
    latency: asLatency(recorder['latency'], 'kernel.metrics.recorder.latency'),
    memoryWorker: asMemoryWorker(r['memory']),
  };
}

/**
 * 记忆 Worker 状态。
 *
 * `memoryStore.info` 是 `WorkerInfo | null` —— **null 表示没启动**。
 * 它不是 `{ alive, faulted }`：`WorkerInfo` 只有
 * `nodeVersion` / `isMainThread` / `threadId` / `sqliteVersion` /
 * `probeRows` / `fts5Available?` / `workerPath`。
 *
 * 早先读 `alive` / `faulted` 恒得 false，界面永久显示「未启动」。
 *
 * `workerPath` 是本地绝对路径，**必须剥掉**（渲染层不该看到文件系统路径）。
 */
function asMemoryWorker(value: unknown): KernelMetricsView['memoryWorker'] {
  if (value === null || value === undefined) {
    return { started: false, nodeVersion: null, sqliteVersion: null, fts5Available: null, probeRows: null };
  }
  const r = asRecord(value, 'kernel.metrics.memory');
  const optStr = (k: string, max: number): string | null =>
    typeof r[k] === 'string' ? clip(r[k] as string, max) : null;
  const fts5 = r['fts5Available'];
  return {
    started: true,
    nodeVersion: optStr('nodeVersion', 64),
    sqliteVersion: optStr('sqliteVersion', 64),
    fts5Available: typeof fts5 === 'boolean' ? fts5 : null,
    probeRows: typeof r['probeRows'] === 'number' && Number.isSafeInteger(r['probeRows']) ? (r['probeRows'] as number) : null,
  };
}

/** `play.profile.list` / `set` / `remove` 的投影（三者返回同一形状）。 */
export function projectPlayProfiles(value: unknown): PlayProfileListView {
  const r = asRecord(value, 'play.profile');
  const accountsRaw = asArray(r['accounts'] ?? [], 'play.profile.accounts', 64);
  const accounts: PlayProfileView[] = [];
  for (let i = 0; i < accountsRaw.length; i += 1) {
    const where = `play.profile.accounts[${i}]`;
    const a = asRecord(accountsRaw[i], where);
    accounts.push({
      pluginId: asString(a['pluginId'], `${where}.pluginId`, PLAY_ID_MAX),
      account: asString(a['account'], `${where}.account`, 128),
      note: asOptionalString(a['note'], `${where}.note`, 256),
      addedAt: asOptionalString(a['addedAt'], `${where}.addedAt`, 64),
    });
  }
  return { accounts };
}

// ---------------------------------------------------------------------------
// Phase 2-B-1：记忆 v2 / 世界功能笔记
// ---------------------------------------------------------------------------

const MEMORY_MAX_ROWS = 500;
const MEMORY_TEXT_MAX = 4096;
const MEMORY_TAG_MAX = 64;

/** 信任来源：只放行三个已知值，其余归 `unknown`（不编造）。 */
function asTrustKind(value: unknown): MemoryTrustView {
  return value === 'user_statement' || value === 'self_observation' || value === 'peer_statement'
    ? value
    : 'unknown';
}

/**
 * 时间戳：毫秒整数，允许 `null`。
 *
 * 记忆表用 0 / 负数表示缺失是不合理的（1970 年），一律当缺失。
 */
function asTimestamp(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  if (!Number.isSafeInteger(value)) return null;
  return value;
}

/**
 * 自由文本字段：**先截断再校验**。
 *
 * 顺序要紧。`asString(v, where, MAX)` 是**拒绝**超限（抛 ProjectionError），
 * 而记忆正文（`facts.content` / `episodes.summary` / `profile_kv.value_text`）
 * 是模型写的自由文本，长度不受控 —— 先 `asString` 就会让一条超长事实
 * 打穿**整个**记忆面板。
 *
 * 这些字段不是安全边界（不含密钥），截断比拒绝合理。
 */
function asFreeText(value: unknown, where: string, max: number): string {
  if (typeof value !== 'string') bad(where);
  return clip(value as string, max);
}

export function projectMemoryProfile(value: unknown): readonly MemoryProfileView[] {
  const rows = asArray(value, 'memory.profile', MEMORY_MAX_ROWS);
  const out: MemoryProfileView[] = [];
  for (let i = 0; i < rows.length; i += 1) {
    const where = `memory.profile[${i}]`;
    const r = asRecord(rows[i], where);
    out.push({
      profileKey: asString(r['profileKey'], `${where}.profileKey`, 96),
      category: asString(r['category'], `${where}.category`, MEMORY_TAG_MAX),
      valueText: asFreeText(r['valueText'], `${where}.valueText`, MEMORY_TEXT_MAX),
      trustKind: asTrustKind(r['trustKind']),
      updatedAtMs: asTimestamp(r['updatedAtMs']),
    });
  }
  return out;
}

export function projectMemoryEpisodes(value: unknown): readonly MemoryEpisodeView[] {
  const rows = asArray(value, 'memory.episodes', MEMORY_MAX_ROWS);
  const out: MemoryEpisodeView[] = [];
  for (let i = 0; i < rows.length; i += 1) {
    const where = `memory.episodes[${i}]`;
    const r = asRecord(rows[i], where);
    out.push({
      episodeId: asString(r['episodeId'], `${where}.episodeId`, 96),
      summary: asFreeText(r['summary'], `${where}.summary`, MEMORY_TEXT_MAX),
      gameId: asOptionalString(r['gameId'], `${where}.gameId`, PLAY_GAME_ID_MAX),
      worldLabel: asOptionalString(r['worldLabel'], `${where}.worldLabel`, PLAY_LABEL_MAX),
      salienceCount: asInt(r['salienceCount'] ?? 0, `${where}.salienceCount`, 0, 1_000_000),
      emotionTag: asOptionalString(r['emotionTag'], `${where}.emotionTag`, MEMORY_TAG_MAX),
      createdAtMs: asTimestamp(r['createdAtMs']) ?? 0,
    });
  }
  return out;
}

export function projectMemoryFacts(value: unknown): readonly MemoryFactView[] {
  const rows = asArray(value, 'memory.facts', MEMORY_MAX_ROWS);
  const out: MemoryFactView[] = [];
  for (let i = 0; i < rows.length; i += 1) {
    const where = `memory.facts[${i}]`;
    const r = asRecord(rows[i], where);
    out.push({
      factId: asString(r['factId'], `${where}.factId`, 96),
      content: asFreeText(r['content'], `${where}.content`, MEMORY_TEXT_MAX),
      trustKind: asTrustKind(r['trustKind']),
      gameId: asOptionalString(r['gameId'], `${where}.gameId`, PLAY_GAME_ID_MAX),
      createdAtMs: asTimestamp(r['createdAtMs']) ?? 0,
    });
  }
  return out;
}

/** `memory.filter` 的投影：只保留三类 id 数组与 mode。 */
export function projectMemoryFilter(value: unknown): MemoryFilterResultView {
  const r = asRecord(value, 'memory.filter');
  const ids = (v: unknown, where: string): readonly string[] => {
    const arr = asArray(v ?? [], where, MEMORY_MAX_ROWS);
    return arr.map((x, i) => asString(x, `${where}[${i}]`, 96));
  };
  return {
    mode: r['mode'] === 'like' ? 'like' : 'fts',
    factIds: ids(r['factIds'], 'memory.filter.factIds'),
    episodeIds: ids(r['episodeIds'], 'memory.filter.episodeIds'),
    profileKeys: ids(r['profileKeys'], 'memory.filter.profileKeys'),
  };
}

const WORLD_NOTES_VIEW_MAX = 2000;
const WORLD_NOTE_KEY_VIEW_MAX = 64;
const WORLD_NOTE_VALUE_VIEW_MAX = 240;
const WORLD_NOTE_TAGS_MAX = 8;
const WORLD_NOTE_TAG_VIEW_MAX = 32;

/**
 * `play.notes.list` 的投影。
 *
 * ⚠️ 上游的 `WorldNoteEntry` 带 `updatedAtMs` 与 `updatedAt` 两个时间字段；
 * 界面只留可读的那个字符串。笔记 `key` 与 `value` 都是内核按通用元数据写的，
 * 不含任何游戏专词 —— 投影层不解释它们的语义。
 *
 * v2 兼容：`pinned` 仅在 `n['pinned'] === true` 时投影，`tags` 仅在为非空字符串数组时
 * 校验并投影（绝不伪造 `tags: []`），v1 记录保持 `{ key, value, updatedAt }` 三字段。
 */
export function projectWorldNotes(value: unknown): WorldNotesView {
  const r = asRecord(value, 'play.notes');
  const rows = asArray(r['notes'] ?? [], 'play.notes.notes', WORLD_NOTES_VIEW_MAX);
  const notes: WorldNoteView[] = [];
  for (let i = 0; i < rows.length; i += 1) {
    const where = `play.notes.notes[${i}]`;
    const n = asRecord(rows[i], where);
    const rawPinned = n['pinned'];
    if (rawPinned !== undefined && rawPinned !== null && typeof rawPinned !== 'boolean') {
      bad(`${where}.pinned: 不是布尔`);
    }
    const rawTags = n['tags'];
    let tags: readonly string[] | undefined;
    if (rawTags !== undefined && rawTags !== null) {
      const arr = asArray(rawTags, `${where}.tags`, WORLD_NOTE_TAGS_MAX);
      if (arr.length > 0) {
        tags = arr.map((t, j) => asString(t, `${where}.tags[${j}]`, WORLD_NOTE_TAG_VIEW_MAX));
      }
    }
    notes.push({
      key: asString(n['key'], `${where}.key`, WORLD_NOTE_KEY_VIEW_MAX),
      // `value` 是内核蒸馏的正文，与记忆正文同类 —— 先截断再校验，
      // 否则一条超长 value 会抛 ProjectionError 打穿整个笔记面板。
      // （`asString` 对超限是**拒绝**，`clip` 永远不会被走到。）
      value: asFreeText(n['value'], `${where}.value`, WORLD_NOTE_VALUE_VIEW_MAX),
      updatedAt: asOptionalString(n['updatedAt'], `${where}.updatedAt`, 64),
      ...(rawPinned === true ? { pinned: true } : {}),
      ...(tags !== undefined ? { tags } : {}),
    });
  }
  return {
    worldLabel: asOptionalString(r['worldLabel'], 'play.notes.worldLabel', PLAY_LABEL_MAX),
    notes,
  };
}

// ---------------------------------------------------------------------------
// Phase 2-B-2：实时状态槽
// ---------------------------------------------------------------------------

const SLOT_ID_VIEW_MAX = 48;
const SLOT_TITLE_VIEW_MAX = 48;
const SLOT_TEXT_VIEW_MAX = 200;
const SLOT_NOTE_VIEW_MAX = 200;
const SLOT_MAX_COUNT = 16;
const SLOT_MAX_NOTES = 32;
const ACTIVITY_NAME_VIEW_MAX = 64;

/**
 * `play.state.get` 的逐字段投影。
 *
 * - `durationSec` 在主进程按每次请求的 `nowMs` 现算，避免渲染层停留时静止；
 * - `activity.name` / `activity.state` / `slot.title` / `slot.text` 均为开放字符串，
 *   零游戏专词、不枚举、不翻译；
 * - 时间戳无法解析或晚于 `nowMs` 时给 `null`，不伪造 0 或负数。
 */
export function projectPlayState(value: unknown, nowMs: number): PlayStateView {
  const r = asRecord(value, 'play.state');
  const snapshotRaw = r['snapshot'];
  const stale = r['stale'] === true;

  if (snapshotRaw === null || snapshotRaw === undefined) {
    return { activity: null, slots: [], workingNotes: [], reportedAt: null, stale: false };
  }

  const snapshot = asRecord(snapshotRaw, 'play.state.snapshot');
  const reportedAt = asOptionalString(snapshot['reportedAt'], 'play.state.reportedAt', 64);

  let activity: ActivityView | null = null;
  const actRaw = snapshot['activity'];
  if (actRaw !== null && actRaw !== undefined) {
    const a = asRecord(actRaw, 'play.state.activity');
    const startedAt = asOptionalString(a['startedAt'], 'play.state.activity.startedAt', 64);
    let durationSec: number | null = null;
    if (startedAt !== null) {
      const at = Date.parse(startedAt);
      if (Number.isFinite(at)) {
        const delta = nowMs - at;
        durationSec = delta >= 0 ? Math.floor(delta / 1000) : null;
      }
    }
    activity = {
      name: asString(a['name'], 'play.state.activity.name', ACTIVITY_NAME_VIEW_MAX),
      state: asFreeText(a['state'], 'play.state.activity.state', SLOT_TITLE_VIEW_MAX),
      startedAt,
      durationSec,
    };
  }

  const slotsRaw = asArray(snapshot['slots'] ?? [], 'play.state.slots', SLOT_MAX_COUNT);
  const slots: SlotView[] = [];
  for (let i = 0; i < slotsRaw.length; i += 1) {
    const where = `play.state.slots[${i}]`;
    const s = asRecord(slotsRaw[i], where);
    slots.push({
      slotId: asString(s['slotId'], `${where}.slotId`, SLOT_ID_VIEW_MAX),
      title: asFreeText(s['title'], `${where}.title`, SLOT_TITLE_VIEW_MAX),
      text: asFreeText(s['text'], `${where}.text`, SLOT_TEXT_VIEW_MAX),
      updatedAt: asOptionalString(s['updatedAt'], `${where}.updatedAt`, 64),
    });
  }

  const notesRaw = asArray(snapshot['workingNotes'] ?? [], 'play.state.workingNotes', SLOT_MAX_NOTES);
  const workingNotes: string[] = [];
  for (let i = 0; i < notesRaw.length; i += 1) {
    workingNotes.push(asFreeText(notesRaw[i], `play.state.workingNotes[${i}]`, SLOT_NOTE_VIEW_MAX));
  }

  return { activity, slots, workingNotes, reportedAt, stale };
}

/** `play.entity-config.list` 的投影上限。 */
const MAX_ENTITY_CONFIG_PLUGINS = 64;
const MAX_ENTITY_CONFIG_WARNINGS = 32;

/**
 * 投影实体级游玩配置列表。
 *
 * 这里的 Schema 走**同一套** `projectPluginConfigSchema` 白名单投影，与插件配置抽屉
 * 共用：少一条路径就多一个把本地绝对路径漏给渲染进程的机会。
 */
export function projectPlayEntityConfigList(value: unknown): PlayEntityConfigListView {
  const r = asRecord(value, 'play.entity-config.list');
  const entityId = asString(r['entityId'], 'play.entity-config.list.entityId', 256);
  const raw = asArray(r['plugins'] ?? [], 'play.entity-config.list.plugins', MAX_ENTITY_CONFIG_PLUGINS);

  const plugins: PlayEntityConfigEntryView[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const where = `play.entity-config.list.plugins[${i}]`;
    const p = asRecord(raw[i], where);

    const stateRaw = p['currentState'];
    const currentState: PlayEntityConfigEntryView['currentState'] =
      stateRaw === 'joining' || stateRaw === 'in-world' || stateRaw === 'leaving'
        ? stateRaw
        : 'idle';

    const schemaRaw = p['schema'];
    const schema =
      schemaRaw === null || schemaRaw === undefined
        ? null
        : projectPluginConfigSchema(schemaRaw, `${where}.schema`, 0);

    const warningsRaw = asArray(p['warnings'] ?? [], `${where}.warnings`, MAX_ENTITY_CONFIG_WARNINGS);
    const warnings: string[] = [];
    for (let w = 0; w < warningsRaw.length; w += 1) {
      // 过期键名来源是插件的 Schema，属外部输入 —— 与其它插件文本同口径脱敏，
      // 否则一个把绝对路径当键名的插件就能把它漏到渲染进程。
      warnings.push(
        sanitizePluginText(asString(warningsRaw[w], `${where}.warnings[${w}]`, 128), 128),
      );
    }

    const schemaErrRaw = asOptionalString(p['schemaError'], `${where}.schemaError`, 512);

    plugins.push({
      pluginId: asString(p['pluginId'], `${where}.pluginId`, 256),
      gameId: asString(p['gameId'], `${where}.gameId`, 256),
      displayName: sanitizePluginText(
        asString(p['displayName'], `${where}.displayName`, 256),
        256,
      ),
      active: p['active'] === true,
      currentState,
      schema,
      config: projectPluginConfigObject(p['config'], schema, `${where}.config`),
      warnings,
      schemaError: schemaErrRaw === null ? null : sanitizePluginText(schemaErrRaw, 512),
    });
  }

  return { entityId, plugins };
}

/** 投影 `play.entity-config.set` 的返回。 */
export function projectPlayEntityConfigSet(value: unknown): PlayEntityConfigSetResult {
  const r = asRecord(value, 'play.entity-config.set');
  const configRaw = r['config'];
  const config =
    configRaw !== null && typeof configRaw === 'object' && !Array.isArray(configRaw)
      ? projectPluginConfigObject(configRaw, null, 'play.entity-config.set.config')
      : {};

  const revisionRaw = r['revision'];
  const revision =
    typeof revisionRaw === 'number' && Number.isSafeInteger(revisionRaw) && revisionRaw >= 0
      ? revisionRaw
      : 0;

  return {
    entityId: asString(r['entityId'], 'play.entity-config.set.entityId', 256),
    pluginId: asString(r['pluginId'], 'play.entity-config.set.pluginId', 256),
    config,
    revision,
    inWorld: r['inWorld'] === true,
  };
}

// ---------------------------------------------------------------------------
// 实时思绪流（Live Trace）白名单投影
// ---------------------------------------------------------------------------

const TRACE_TRACKS = new Set<TraceTrackView>(['chat', 'world', 'subbrain']);
const TRACE_PHASES = new Set<LiveTracePhaseView>(['step', 'wrap-up', 'distill']);
const TRACE_DELTA_KINDS = new Set<LiveTraceDeltaKindView>(['reasoning', 'text', 'reply']);

const TRACE_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const TRACE_IMAGE_ID_RE = /^[0-9a-f]{16,32}$/;

function projectTraceToolCall(value: unknown, where: string): LiveTraceToolCallView {
  const raw = asRecord(value, where);
  const statusRaw = raw['status'];
  const status: 'running' | 'ok' | 'error' =
    statusRaw === 'running' || statusRaw === 'ok' || statusRaw === 'error'
      ? statusRaw
      : bad(`${where}.status 非法`);
  const resultSummary = asOptionalString(raw['resultSummary'], `${where}.resultSummary`, 2048);
  const errorMessage = asOptionalString(raw['errorMessage'], `${where}.errorMessage`, 2048);
  const finishedAtMs = asNullableInt(raw['finishedAtMs'], `${where}.finishedAtMs`, 0, Number.MAX_SAFE_INTEGER);
  const durationMs = asNullableInt(raw['durationMs'], `${where}.durationMs`, 0, Number.MAX_SAFE_INTEGER);
  let images: LiveTraceImageRefView[] | undefined;
  if (Array.isArray(raw['images']) && raw['images'].length > 0) {
    const out: LiveTraceImageRefView[] = [];
    for (let i = 0; i < Math.min(4, raw['images'].length); i += 1) {
      const item = asRecord(raw['images'][i], `${where}.images[${i}]`);
      const imageId = asString(item['imageId'], `${where}.images[${i}].imageId`, 64);
      if (!TRACE_IMAGE_ID_RE.test(imageId)) continue;
      const mimeRaw = asString(item['mimeType'], `${where}.images[${i}].mimeType`, 32);
      if (!TRACE_IMAGE_MIMES.has(mimeRaw)) continue;
      const altText = asOptionalString(item['altText'], `${where}.images[${i}].altText`, 256);
      out.push({
        imageId,
        mimeType: mimeRaw as LiveTraceImageRefView['mimeType'],
        ...(altText !== null ? { altText } : {}),
      });
    }
    if (out.length > 0) images = out;
  }
  return {
    callId: asString(raw['callId'], `${where}.callId`, 128),
    name: asString(raw['name'], `${where}.name`, 128),
    status,
    argsSummary: asString(raw['argsSummary'], `${where}.argsSummary`, 2048),
    ...(resultSummary !== null ? { resultSummary } : {}),
    ...(errorMessage !== null ? { errorMessage } : {}),
    ...(images !== undefined ? { images } : {}),
    startedAtMs: asInt(raw['startedAtMs'], `${where}.startedAtMs`, 0, Number.MAX_SAFE_INTEGER),
    ...(finishedAtMs !== null ? { finishedAtMs } : {}),
    ...(durationMs !== null ? { durationMs } : {}),
  };
}

function projectTraceSpeech(value: unknown, where: string): LiveTraceSpeechView {
  const raw = asRecord(value, where);
  return {
    channel: asString(raw['channel'], `${where}.channel`, 128),
    text: asString(raw['text'], `${where}.text`, 4096),
    recordedAtMs: asInt(raw['recordedAtMs'], `${where}.recordedAtMs`, 0, Number.MAX_SAFE_INTEGER),
  };
}

function projectTraceStep(value: unknown, where: string): LiveTraceStepView {
  const raw = asRecord(value, where);
  const phaseRaw = raw['phase'];
  if (typeof phaseRaw !== 'string' || !TRACE_PHASES.has(phaseRaw as LiveTracePhaseView)) {
    bad(`${where}.phase 非法`);
  }
  const statusRaw = raw['status'];
  const status: 'running' | 'completed' | 'failed' =
    statusRaw === 'running' || statusRaw === 'completed' || statusRaw === 'failed'
      ? statusRaw
      : bad(`${where}.status 非法`);
  const toolCallsRaw = asArray(raw['toolCalls'], `${where}.toolCalls`, 64);
  const toolCalls: LiveTraceToolCallView[] = [];
  for (let i = 0; i < toolCallsRaw.length; i += 1) {
    toolCalls.push(projectTraceToolCall(toolCallsRaw[i], `${where}.toolCalls[${i}]`));
  }
  const finishedAtMs = asNullableInt(raw['finishedAtMs'], `${where}.finishedAtMs`, 0, Number.MAX_SAFE_INTEGER);
  const effortRaw = raw['reasoningEffort'];
  let reasoningEffort: ReasoningEffort | null = null;
  if (effortRaw !== undefined && effortRaw !== null) {
    if (
      typeof effortRaw !== 'string' ||
      !(REASONING_EFFORT_VALUES as readonly string[]).includes(effortRaw)
    ) {
      bad(`${where}.reasoningEffort 非法`);
    }
    reasoningEffort = effortRaw as ReasoningEffort;
  }
  return {
    stepIndex: asInt(raw['stepIndex'], `${where}.stepIndex`, 0, 256),
    phase: phaseRaw as LiveTracePhaseView,
    modelId: asString(raw['modelId'], `${where}.modelId`, 128),
    ...(reasoningEffort !== null ? { reasoningEffort } : {}),
    status,
    reasoning: asString(raw['reasoning'], `${where}.reasoning`, 32_768),
    ...(raw['reasoningTruncated'] === true ? { reasoningTruncated: true } : {}),
    text: asString(raw['text'], `${where}.text`, 24_576),
    ...(raw['textTruncated'] === true ? { textTruncated: true } : {}),
    replyText: asString(raw['replyText'], `${where}.replyText`, 12_288),
    toolCalls,
    startedAtMs: asInt(raw['startedAtMs'], `${where}.startedAtMs`, 0, Number.MAX_SAFE_INTEGER),
    ...(finishedAtMs !== null ? { finishedAtMs } : {}),
  };
}

export function projectLiveTraceTurn(value: unknown, where = 'trace.turn'): LiveTraceTurnView {
  const raw = asRecord(value, where);
  const trackRaw = raw['track'];
  if (typeof trackRaw !== 'string' || !TRACE_TRACKS.has(trackRaw as TraceTrackView)) {
    bad(`${where}.track 非法`);
  }
  const statusRaw = raw['status'];
  const status: 'running' | 'completed' | 'failed' | 'aborted' =
    statusRaw === 'running' ||
    statusRaw === 'completed' ||
    statusRaw === 'failed' ||
    statusRaw === 'aborted'
      ? statusRaw
      : bad(`${where}.status 非法`);
  const stepsRaw = asArray(raw['steps'], `${where}.steps`, 64);
  const steps: LiveTraceStepView[] = [];
  for (let i = 0; i < stepsRaw.length; i += 1) {
    steps.push(projectTraceStep(stepsRaw[i], `${where}.steps[${i}]`));
  }
  const speechesRaw = asArray(raw['speeches'], `${where}.speeches`, 64);
  const speeches: LiveTraceSpeechView[] = [];
  for (let i = 0; i < speechesRaw.length; i += 1) {
    speeches.push(projectTraceSpeech(speechesRaw[i], `${where}.speeches[${i}]`));
  }
  const finishedAtMs = asNullableInt(raw['finishedAtMs'], `${where}.finishedAtMs`, 0, Number.MAX_SAFE_INTEGER);
  const finalText = asOptionalString(raw['finalText'], `${where}.finalText`, 12_288);
  const errorMessage = asOptionalString(raw['errorMessage'], `${where}.errorMessage`, 2048);
  return {
    turnId: asString(raw['turnId'], `${where}.turnId`, 128),
    entityId: asString(raw['entityId'], `${where}.entityId`, 64),
    loopId: asString(raw['loopId'], `${where}.loopId`, 128),
    loopKind: asString(raw['loopKind'], `${where}.loopKind`, 64),
    loopLabel: asString(raw['loopLabel'], `${where}.loopLabel`, 64),
    track: trackRaw as TraceTrackView,
    sourceKind: asString(raw['sourceKind'], `${where}.sourceKind`, 64),
    triggerSummary: asString(raw['triggerSummary'], `${where}.triggerSummary`, 512),
    modelId: asString(raw['modelId'], `${where}.modelId`, 128),
    status,
    startedAtMs: asInt(raw['startedAtMs'], `${where}.startedAtMs`, 0, Number.MAX_SAFE_INTEGER),
    ...(finishedAtMs !== null ? { finishedAtMs } : {}),
    steps,
    replyText: asString(raw['replyText'], `${where}.replyText`, 12_288),
    speeches,
    ...(finalText !== null ? { finalText } : {}),
    ...(errorMessage !== null ? { errorMessage } : {}),
  };
}

export function projectChatTracesRecent(value: unknown, where = 'chat.traces.recent'): ChatTracesRecentView {
  const raw = asRecord(value, where);
  const entityId = asString(raw['entityId'], `${where}.entityId`, 64);
  const turnsRaw = asArray(raw['turns'], `${where}.turns`, 100);
  const turns: LiveTraceTurnView[] = [];
  for (let i = 0; i < turnsRaw.length; i += 1) {
    turns.push(projectLiveTraceTurn(turnsRaw[i], `${where}.turns[${i}]`));
  }
  return { entityId, turns };
}

export function projectLiveTraceEvent(value: unknown, where = 'trace.event'): LiveTraceEventView {
  const raw = asRecord(value, where);
  const type = raw['type'];
  switch (type) {
    case 'turn-start':
      return {
        type: 'turn-start',
        turn: projectLiveTraceTurn(raw['turn'], `${where}.turn`),
      };
    case 'step-start':
      return {
        type: 'step-start',
        entityId: asString(raw['entityId'], `${where}.entityId`, 64),
        turnId: asString(raw['turnId'], `${where}.turnId`, 128),
        step: projectTraceStep(raw['step'], `${where}.step`),
      };
    case 'delta': {
      const kindRaw = raw['kind'];
      if (typeof kindRaw !== 'string' || !TRACE_DELTA_KINDS.has(kindRaw as LiveTraceDeltaKindView)) {
        bad(`${where}.kind 非法`);
      }
      return {
        type: 'delta',
        entityId: asString(raw['entityId'], `${where}.entityId`, 64),
        turnId: asString(raw['turnId'], `${where}.turnId`, 128),
        stepIndex: asInt(raw['stepIndex'], `${where}.stepIndex`, 0, 256),
        kind: kindRaw as LiveTraceDeltaKindView,
        text: asString(raw['text'], `${where}.text`, 32_768),
      };
    }
    case 'step-reset':
      return {
        type: 'step-reset',
        entityId: asString(raw['entityId'], `${where}.entityId`, 64),
        turnId: asString(raw['turnId'], `${where}.turnId`, 128),
        stepIndex: asInt(raw['stepIndex'], `${where}.stepIndex`, 0, 256),
      };
    case 'tool-start':
      return {
        type: 'tool-start',
        entityId: asString(raw['entityId'], `${where}.entityId`, 64),
        turnId: asString(raw['turnId'], `${where}.turnId`, 128),
        stepIndex: asInt(raw['stepIndex'], `${where}.stepIndex`, 0, 256),
        toolCall: projectTraceToolCall(raw['toolCall'], `${where}.toolCall`),
      };
    case 'tool-end':
      return {
        type: 'tool-end',
        entityId: asString(raw['entityId'], `${where}.entityId`, 64),
        turnId: asString(raw['turnId'], `${where}.turnId`, 128),
        stepIndex: asInt(raw['stepIndex'], `${where}.stepIndex`, 0, 256),
        toolCall: projectTraceToolCall(raw['toolCall'], `${where}.toolCall`),
      };
    case 'speech':
      return {
        type: 'speech',
        entityId: asString(raw['entityId'], `${where}.entityId`, 64),
        turnId: asString(raw['turnId'], `${where}.turnId`, 128),
        speech: projectTraceSpeech(raw['speech'], `${where}.speech`),
      };
    case 'step-end': {
      const statusRaw = raw['status'];
      const status: 'completed' | 'failed' =
        statusRaw === 'completed' || statusRaw === 'failed'
          ? statusRaw
          : bad(`${where}.status 非法`);
      const reasoning = asOptionalString(raw['reasoning'], `${where}.reasoning`, 32_768);
      const text = asOptionalString(raw['text'], `${where}.text`, 24_576);
      return {
        type: 'step-end',
        entityId: asString(raw['entityId'], `${where}.entityId`, 64),
        turnId: asString(raw['turnId'], `${where}.turnId`, 128),
        stepIndex: asInt(raw['stepIndex'], `${where}.stepIndex`, 0, 256),
        status,
        finishedAtMs: asInt(raw['finishedAtMs'], `${where}.finishedAtMs`, 0, Number.MAX_SAFE_INTEGER),
        ...(reasoning !== null ? { reasoning } : {}),
        ...(raw['reasoningTruncated'] === true ? { reasoningTruncated: true } : {}),
        ...(text !== null ? { text } : {}),
        ...(raw['textTruncated'] === true ? { textTruncated: true } : {}),
      };
    }
    case 'turn-end': {
      const statusRaw = raw['status'];
      const status: 'completed' | 'failed' | 'aborted' =
        statusRaw === 'completed' || statusRaw === 'failed' || statusRaw === 'aborted'
          ? statusRaw
          : bad(`${where}.status 非法`);
      const finalText = asOptionalString(raw['finalText'], `${where}.finalText`, 12_288);
      const errorMessage = asOptionalString(raw['errorMessage'], `${where}.errorMessage`, 2048);
      return {
        type: 'turn-end',
        entityId: asString(raw['entityId'], `${where}.entityId`, 64),
        turnId: asString(raw['turnId'], `${where}.turnId`, 128),
        status,
        finishedAtMs: asInt(raw['finishedAtMs'], `${where}.finishedAtMs`, 0, Number.MAX_SAFE_INTEGER),
        ...(finalText !== null ? { finalText } : {}),
        ...(errorMessage !== null ? { errorMessage } : {}),
      };
    }
    default:
      bad(`${where}.type 非法`);
  }
}

// ---------------------------------------------------------------------------
// 群聊 & 伙伴自主活动总开关投影
// ---------------------------------------------------------------------------

export function projectGroupMessage(rawValue: unknown, where = 'group.message'): {
  readonly id: string;
  readonly groupId: string;
  readonly senderKind: 'user' | 'entity' | 'system';
  readonly senderId: string | null;
  readonly senderName: string;
  readonly content: string;
  readonly mentions: readonly string[];
  readonly createdAtMs: number;
} {
  const raw = asRecord(rawValue, where);
  const senderKindRaw = raw['senderKind'];
  const senderKind: 'user' | 'entity' | 'system' =
    senderKindRaw === 'user' || senderKindRaw === 'entity' || senderKindRaw === 'system'
      ? senderKindRaw
      : bad(`${where}.senderKind 非法`);
  const senderIdRaw = raw['senderId'];
  const senderId =
    senderIdRaw === null || senderIdRaw === undefined
      ? null
      : asString(senderIdRaw, `${where}.senderId`, 64);
  const mentionsRaw = raw['mentions'];
  const mentions: string[] = [];
  if (Array.isArray(mentionsRaw)) {
    for (let i = 0; i < Math.min(mentionsRaw.length, 32); i += 1) {
      const m = mentionsRaw[i];
      if (typeof m === 'string' && m.length > 0 && m.length <= 64 && !mentions.includes(m)) {
        mentions.push(m);
      }
    }
  }
  return {
    id: asString(raw['id'], `${where}.id`, 64),
    groupId: asString(raw['groupId'], `${where}.groupId`, 64),
    senderKind,
    senderId,
    senderName: asString(raw['senderName'], `${where}.senderName`, 128),
    content: asString(raw['content'], `${where}.content`, 200_000),
    mentions,
    createdAtMs: asInt(raw['createdAtMs'], `${where}.createdAtMs`, 0, Number.MAX_SAFE_INTEGER),
  };
}

export function projectGroupRoom(rawValue: unknown, where = 'group.room'): {
  readonly id: string;
  readonly name: string;
  readonly memberIds: readonly string[];
  readonly maxConsecutiveTurns: number;
  readonly muteWhenPlaying: boolean;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly lastMessage: ReturnType<typeof projectGroupMessage> | null;
} {
  const raw = asRecord(rawValue, where);
  const membersRaw = asArray(raw['memberIds'], `${where}.memberIds`, 32);
  const memberIds: string[] = [];
  for (let i = 0; i < membersRaw.length; i += 1) {
    const id = asString(membersRaw[i], `${where}.memberIds[${String(i)}]`, 64);
    if (!memberIds.includes(id)) memberIds.push(id);
  }
  const lastMsgRaw = raw['lastMessage'];
  const lastMessage =
    lastMsgRaw === null || lastMsgRaw === undefined
      ? null
      : projectGroupMessage(lastMsgRaw, `${where}.lastMessage`);
  return {
    id: asString(raw['id'], `${where}.id`, 64),
    name: asString(raw['name'], `${where}.name`, 128),
    memberIds,
    maxConsecutiveTurns: asInt(raw['maxConsecutiveTurns'], `${where}.maxConsecutiveTurns`, 0, 100),
    muteWhenPlaying: asBool(raw['muteWhenPlaying'], `${where}.muteWhenPlaying`),
    createdAtMs: asInt(raw['createdAtMs'], `${where}.createdAtMs`, 0, Number.MAX_SAFE_INTEGER),
    updatedAtMs: asInt(raw['updatedAtMs'], `${where}.updatedAtMs`, 0, Number.MAX_SAFE_INTEGER),
    lastMessage,
  };
}

export function projectGroupList(rawValue: unknown, where = 'group.list'): {
  readonly rooms: readonly ReturnType<typeof projectGroupRoom>[];
} {
  const raw = asRecord(rawValue, where);
  const arr = asArray(raw['rooms'], `${where}.rooms`, 100);
  return {
    rooms: arr.map((item, i) => projectGroupRoom(item, `${where}.rooms[${String(i)}]`)),
  };
}

export function projectGroupMessages(rawValue: unknown, where = 'group.messages'): {
  readonly groupId: string;
  readonly messages: readonly ReturnType<typeof projectGroupMessage>[];
} {
  const raw = asRecord(rawValue, where);
  const arr = asArray(raw['messages'], `${where}.messages`, 250);
  return {
    groupId: asString(raw['groupId'], `${where}.groupId`, 64),
    messages: arr.map((item, i) => projectGroupMessage(item, `${where}.messages[${String(i)}]`)),
  };
}

export function projectGroupEvent(rawValue: unknown, where = 'group.event'):
  | { readonly kind: 'message'; readonly groupId: string; readonly message: ReturnType<typeof projectGroupMessage> }
  | { readonly kind: 'typing'; readonly groupId: string; readonly entityId: string; readonly active: boolean }
  | { readonly kind: 'room-updated'; readonly groupId: string; readonly room: ReturnType<typeof projectGroupRoom> }
  | { readonly kind: 'room-deleted'; readonly groupId: string }
  | { readonly kind: 'dm-proactive'; readonly entityId: string; readonly text: string; readonly createdAtMs: number } {
  const raw = asRecord(rawValue, where);
  const kind = raw['kind'];
  switch (kind) {
    case 'message':
      return {
        kind: 'message',
        groupId: asString(raw['groupId'], `${where}.groupId`, 64),
        message: projectGroupMessage(raw['message'], `${where}.message`),
      };
    case 'typing':
      return {
        kind: 'typing',
        groupId: asString(raw['groupId'], `${where}.groupId`, 64),
        entityId: asString(raw['entityId'], `${where}.entityId`, 64),
        active: asBool(raw['active'], `${where}.active`),
      };
    case 'room-updated':
      return {
        kind: 'room-updated',
        groupId: asString(raw['groupId'], `${where}.groupId`, 64),
        room: projectGroupRoom(raw['room'], `${where}.room`),
      };
    case 'room-deleted':
      return {
        kind: 'room-deleted',
        groupId: asString(raw['groupId'], `${where}.groupId`, 64),
      };
    case 'dm-proactive':
      return {
        kind: 'dm-proactive',
        entityId: asString(raw['entityId'], `${where}.entityId`, 64),
        text: asString(raw['text'], `${where}.text`, 200_000),
        createdAtMs: asInt(raw['createdAtMs'], `${where}.createdAtMs`, 0, Number.MAX_SAFE_INTEGER),
      };
    default:
      bad(`${where}.kind 非法`);
  }
}

export function projectCompanionAutonomy(rawValue: unknown, where = 'autonomy'): {
  readonly entityId: string;
  readonly config: {
    readonly schemaVersion: 1;
    readonly enabled: boolean;
    readonly intervalMinutes: number;
    readonly selfScheduleMinMinutes: number;
    readonly selfScheduleMaxMinutes: number;
    readonly allowGroupChat: boolean;
    readonly allowDirectMessage: boolean;
    readonly allowJoinGame: boolean;
    readonly quietHoursStart: number | null;
    readonly quietHoursEnd: number | null;
    readonly updatedAtMs: number;
  };
  readonly nextSelfWakeup: {
    readonly scope: 'desktop' | 'play';
    readonly fireAtMs: number;
    readonly prompt: string;
  } | null;
} {
  const raw = asRecord(rawValue, where);
  const cfg = asRecord(raw['config'], `${where}.config`);
  const rawSelfMin =
    cfg['selfScheduleMinMinutes'] === undefined
      ? 1
      : asInt(cfg['selfScheduleMinMinutes'], `${where}.config.selfScheduleMinMinutes`, 1, 720);
  const rawSelfMax =
    cfg['selfScheduleMaxMinutes'] === undefined
      ? 720
      : asInt(cfg['selfScheduleMaxMinutes'], `${where}.config.selfScheduleMaxMinutes`, 1, 720);
  let nextSelfWakeup: {
    readonly scope: 'desktop' | 'play';
    readonly fireAtMs: number;
    readonly prompt: string;
  } | null = null;
  if (raw['nextSelfWakeup'] !== null && raw['nextSelfWakeup'] !== undefined) {
    const nw = asRecord(raw['nextSelfWakeup'], `${where}.nextSelfWakeup`);
    const scope = nw['scope'] === 'play' ? 'play' : 'desktop';
    nextSelfWakeup = {
      scope,
      fireAtMs: asInt(nw['fireAtMs'], `${where}.nextSelfWakeup.fireAtMs`, 0, Number.MAX_SAFE_INTEGER),
      prompt: asString(nw['prompt'], `${where}.nextSelfWakeup.prompt`, 320),
    };
  }
  return {
    entityId: asString(raw['entityId'], `${where}.entityId`, 64),
    config: {
      schemaVersion: 1,
      enabled: asBool(cfg['enabled'], `${where}.config.enabled`),
      intervalMinutes: asInt(cfg['intervalMinutes'], `${where}.config.intervalMinutes`, 3, 240),
      selfScheduleMinMinutes: rawSelfMin <= rawSelfMax ? rawSelfMin : 1,
      selfScheduleMaxMinutes: rawSelfMin <= rawSelfMax ? rawSelfMax : 720,
      allowGroupChat: asBool(cfg['allowGroupChat'], `${where}.config.allowGroupChat`),
      allowDirectMessage: asBool(cfg['allowDirectMessage'], `${where}.config.allowDirectMessage`),
      allowJoinGame: asBool(cfg['allowJoinGame'], `${where}.config.allowJoinGame`),
      quietHoursStart: asNullableInt(cfg['quietHoursStart'], `${where}.config.quietHoursStart`, 0, 23),
      quietHoursEnd: asNullableInt(cfg['quietHoursEnd'], `${where}.config.quietHoursEnd`, 0, 23),
      updatedAtMs: asInt(cfg['updatedAtMs'], `${where}.config.updatedAtMs`, 0, Number.MAX_SAFE_INTEGER),
    },
    nextSelfWakeup,
  };
}
