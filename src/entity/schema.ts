/**
 * 实体配置 schema（`entity.json`，design.md §3.1）。
 *
 * 持久文件所有字段必填；创建 API 可省略有默认值的字段，由内核展开写完整。
 * 读取持久文件**不把遗漏 required 当默认值**。
 * 各层固定字段对象 additionalProperties=false。
 */

import { WispError } from '../kernel/errors.js';
import { isPlainObject, isPositiveSafeInt, isSafeInt } from '../kernel/fsutil.js';
import { isUuid, type EntityStatus } from '../kernel/state.js';

export const REASONING_EFFORT_VALUES = ['none', 'low', 'medium', 'high', 'max'] as const;
export type ReasoningEffort = (typeof REASONING_EFFORT_VALUES)[number];

export const REASONING_EFFORT_PARAM_KEYS = [
  'reasoningEffort',
  'reasoningEffortWorld',
  'reasoningEffortQuick',
  'reasoningEffortReflection',
  'reasoningEffortDistill',
] as const;

export const MODEL_PARAM_KEYS = [
  'temperature',
  'topP',
  'maxOutputTokens',
  'contextWindowTokens',
  'timeoutMs',
  'reasoningEffort',
  'reasoningEffortWorld',
  'reasoningEffortQuick',
  'reasoningEffortReflection',
  'reasoningEffortDistill',
] as const;

export type ReasoningScene = 'world' | 'quick' | 'reflection' | 'distill';

/**
 * 允许配置/解析的最大输入上下文窗口上限（2M tokens）。
 *
 * **单一权威来源**：`entity.json` 校验、桌面主进程入参白名单、`/models`
 * 探针元数据采信范围全部引用本常量，不再各自写死 `131_072`。
 */
export const MAX_CONTEXT_WINDOW_TOKENS = 2_097_152;

/** 允许显式配置的最大输出 token 上限（256K tokens）。 */
export const MAX_OUTPUT_TOKENS_LIMIT = 262_144;

/**
 * 自动模式下既无探测元数据、也未命中模型能力目录时的保守默认窗口（128K tokens）。
 *
 * 与历史默认值 `65_536` 的关系：那个数字是**存量配置的显式值**，继续按手动值
 * 原样保留；本常量只用于「用户选了自动、但我们对这个模型一无所知」的情形。
 */
export const FALLBACK_CONTEXT_WINDOW_TOKENS = 131_072;

export interface ModelParams {
  readonly temperature: number;
  readonly topP: number;
  /** `null` = 不传 max_tokens，由服务端决定。 */
  readonly maxOutputTokens: number | null;
  /**
   * `null` = **自动跟随当前 provider/model 解析上下文窗口**；
   * 正整数 = 用户手动覆盖的输入窗口上限。
   *
   * 为什么允许 `null`：各模型自带窗口差一个数量级（65K / 128K / 200K / 1M / 2M），
   * 写死任一个数字都必然对一部分模型过小（虚假 `CONTEXT_BUDGET_FAILURE`
   * 截断）或过大（预算按不存在的窗口放行）。自动模式把「按谁的能力算」
   * 交给四级确定性解析器，配置里只表达「我不特别指定」。
   *
   * 存量 `entity.json` 里的显式数字（`65536` / `8192` / …）**严格合法并原样
   * 保留**，不迁移、不覆盖 —— 那是用户当时明确选择的值。
   */
  readonly contextWindowTokens: number | null;
  readonly timeoutMs: number;
  /** `null` = 不传思考强度，由服务端/模型默认决定；否则显式设定思考开关或强度。 */
  readonly reasoningEffort: ReasoningEffort | null;
  /** 世界游玩 / 游戏对话的显式思考强度覆写；`null` = 跟随主思考强度。 */
  readonly reasoningEffortWorld: ReasoningEffort | null;
  /** 快速反应（紧急中断 / 自主巡检 / 收束发话）的显式思考强度覆写；`null` = 跟随主思考强度。 */
  readonly reasoningEffortQuick: ReasoningEffort | null;
  /** 自我复盘的显式思考强度覆写；`null` = 跟随主思考强度。 */
  readonly reasoningEffortReflection: ReasoningEffort | null;
  /** 记忆提炼的显式思考强度覆写；`null` = 跟随主思考强度。 */
  readonly reasoningEffortDistill: ReasoningEffort | null;
}

/** 按显式场景覆写解析最终思考强度；未单独覆写时严格跟随伙伴主设置，不做隐式降级。 */
export function resolveSceneReasoningEffort(
  params: {
    readonly reasoningEffort?: ReasoningEffort | null;
    readonly reasoningEffortWorld?: ReasoningEffort | null;
    readonly reasoningEffortQuick?: ReasoningEffort | null;
    readonly reasoningEffortReflection?: ReasoningEffort | null;
    readonly reasoningEffortDistill?: ReasoningEffort | null;
  },
  scene: ReasoningScene,
): ReasoningEffort | null {
  const override =
    scene === 'world'
      ? params.reasoningEffortWorld
      : scene === 'quick'
        ? params.reasoningEffortQuick
        : scene === 'reflection'
          ? params.reasoningEffortReflection
          : params.reasoningEffortDistill;
  if (override !== undefined && override !== null) return override;
  return params.reasoningEffort ?? null;
}

export interface EntityWorld {
  readonly pluginId: string;
  readonly connection: Record<string, unknown>;
}

export interface EntityFlags {
  readonly memory: 'full' | 'window-only';
  readonly idle: false;
}

export interface EntityConfig {
  readonly schemaVersion: 1;
  readonly id: string;
  readonly displayName: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly configVersion: number;
  readonly persona: { readonly dir: 'persona'; readonly fingerprint: string };
  readonly model: {
    readonly providerId: string;
    readonly modelId: string;
    readonly params: ModelParams;
  };
  readonly world: EntityWorld | null;
  readonly flags: EntityFlags;
}

export const DEFAULT_MODEL_PARAMS: ModelParams = Object.freeze({
  temperature: 1,
  topP: 1,
  /**
   * `null` = **不传 max_tokens**，由服务端按模型自己的能力决定上限。
   *
   * 为什么不再写死一个数：各模型支持的上限差很远（DeepSeek 8K、Claude 64K、
   * GPT-4o 16K…），写死小了不起（推理模型的思考过程会把额度吃光，正文恒为空），
   * 写死大了小模型会拒。
   *
   * 历史：这里曾是 256，直接导致与 deepseek-flash 对话永远拿到空正文 ——
   * 该模型先输出 reasoning_content，256 token 被思考用完，content 一直是 null。
   */
  maxOutputTokens: null,
  /**
   * `null` = **自动跟随模型**（四级解析：explicit > provider-probe >
   * model-catalog > fallback），见 `contextWindowTokens` 字段注释。
   *
   * 历史：这里曾是 `65_536`，把所有未显式配置的实体锁死在 64K；支持 128K /
   * 200K / 1M / 2M 的模型在长人格 + 多工具 Schema + 多步工具调用时会被
   * 虚假 `CONTEXT_BUDGET_FAILURE` 截断。改成 `null` 后不再需要维护一个
   * 「对谁都不准」的魔数；存量实体里已写下的数字不受影响。
   */
  contextWindowTokens: null,
  timeoutMs: 30_000,
  reasoningEffort: null,
  reasoningEffortWorld: null,
  reasoningEffortQuick: null,
  reasoningEffortReflection: null,
  reasoningEffortDistill: null,
});

/** 统一网络/数据集合名，便于日志区分。 */
export const DEFAULT_PROVIDER_ID = 'stub';
export const DEFAULT_MODEL_ID = 'stub-v0';

const SLUG_RE = /^[A-Za-z0-9._-]{1,64}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const FINGERPRINT_RE = /^sha256:[0-9a-f]{64}$/;

export function isValidFingerprint(value: unknown): value is string {
  return typeof value === 'string' && FINGERPRINT_RE.test(value);
}

/** code points 计数（不是 UTF-16 长度）。 */
export function codePointLength(text: string): number {
  return [...text].length;
}

export function hasControlChars(text: string): boolean {
  // 排除制表/换行之外的控制字符；NUL 一律不允许
  return /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(text);
}

export function validateDisplayName(raw: unknown): string {
  if (typeof raw !== 'string') throw invalid('displayName 必须是字符串');
  const trimmed = raw.trim();
  const len = codePointLength(trimmed);
  if (len < 1 || len > 80) throw invalid('displayName 长度必须是 1–80 code points');
  if (hasControlChars(trimmed)) throw invalid('displayName 含控制字符');
  return trimmed;
}

export function validateIsoTimestamp(raw: unknown, where: string): string {
  if (typeof raw !== 'string' || !ISO_RE.test(raw)) {
    throw invalid(`${where} 必须是规范 UTC ISO（YYYY-MM-DDTHH:mm:ss.sssZ）`);
  }
  const ms = Date.parse(raw);
  if (!Number.isSafeInteger(ms)) throw invalid(`${where} 不是真实日期`);
  if (new Date(ms).toISOString() !== raw) {
    throw invalid(`${where} 无法 round-trip`);
  }
  return raw;
}

export function validateModelParams(raw: unknown): ModelParams {
  if (!isPlainObject(raw)) throw invalid('model.params 必须是对象');
  for (const key of Object.keys(raw)) {
    if (!(MODEL_PARAM_KEYS as readonly string[]).includes(key)) {
      throw invalid(`model.params 含未知字段：${key}`);
    }
  }

  const temperature = pickNumber(raw['temperature'], 'model.params.temperature', 0, 2);
  const topP = pickNumberExclusive(raw['topP'], 'model.params.topP', 0, 1);
  const maxOutputTokens =
    raw['maxOutputTokens'] === null || raw['maxOutputTokens'] === undefined
      ? null
      : pickInt(
          raw['maxOutputTokens'],
          'model.params.maxOutputTokens',
          1,
          MAX_OUTPUT_TOKENS_LIMIT,
        );
  // `null` / 缺省 = 自动跟随模型；显式数字 = 用户手动覆盖，必须落在
  // `[1, MAX_CONTEXT_WINDOW_TOKENS]` 安全整数区间。
  //
  // 注意这里**不做**「缺省时补成某个魔数」的归一化：旧口径下缺省会展开成
  // 65_536，那正是把现代模型锁死在 64K 的根因。键名必须在持久文件里存在
  // （`validateEntityConfig` 对本对象做整体校验），值可以是 `null`。
  const contextWindowTokens =
    raw['contextWindowTokens'] === null || raw['contextWindowTokens'] === undefined
      ? null
      : pickInt(
          raw['contextWindowTokens'],
          'model.params.contextWindowTokens',
          1,
          MAX_CONTEXT_WINDOW_TOKENS,
        );
  const timeoutMs = pickInt(raw['timeoutMs'], 'model.params.timeoutMs', 1, 120_000);
  const parseOptionalEffort = (rawVal: unknown, field: string): ReasoningEffort | null => {
    if (rawVal === null || rawVal === undefined) return null;
    if (
      typeof rawVal === 'string' &&
      (REASONING_EFFORT_VALUES as readonly string[]).includes(rawVal)
    ) {
      return rawVal as ReasoningEffort;
    }
    throw invalid(`${field} 必须为 null 或 none/low/medium/high/max`);
  };
  const reasoningEffort = parseOptionalEffort(raw['reasoningEffort'], 'model.params.reasoningEffort');
  const reasoningEffortWorld = parseOptionalEffort(
    raw['reasoningEffortWorld'],
    'model.params.reasoningEffortWorld',
  );
  const reasoningEffortQuick = parseOptionalEffort(
    raw['reasoningEffortQuick'],
    'model.params.reasoningEffortQuick',
  );
  const reasoningEffortReflection = parseOptionalEffort(
    raw['reasoningEffortReflection'],
    'model.params.reasoningEffortReflection',
  );
  const reasoningEffortDistill = parseOptionalEffort(
    raw['reasoningEffortDistill'],
    'model.params.reasoningEffortDistill',
  );

  // 只有**两边都是数字**时才在这一层校验大小关系；自动模式（窗口为 `null`）
  // 的有效窗口要等 provider/model 解析出来才知道，交叉校验由
  // `EntityManager.create` / `update` 拿到 `resolved.tokens` 后补做。
  if (
    maxOutputTokens !== null &&
    contextWindowTokens !== null &&
    maxOutputTokens >= contextWindowTokens
  ) {
    throw invalid('model.params.maxOutputTokens 必须小于 contextWindowTokens');
  }

  return {
    temperature,
    topP,
    maxOutputTokens,
    contextWindowTokens,
    timeoutMs,
    reasoningEffort,
    reasoningEffortWorld,
    reasoningEffortQuick,
    reasoningEffortReflection,
    reasoningEffortDistill,
  };
}

export function expandModelParams(partial: unknown): ModelParams {
  if (partial === undefined) return DEFAULT_MODEL_PARAMS;
  if (!isPlainObject(partial)) throw invalid('model.params 必须是对象');
  return validateModelParams({ ...DEFAULT_MODEL_PARAMS, ...partial });
}

export function validateProviderId(raw: unknown): string {
  if (typeof raw !== 'string' || !SLUG_RE.test(raw)) {
    throw invalid('model.providerId 必须是 1–64 位 ASCII slug');
  }
  return raw;
}

export function validateModelId(raw: unknown): string {
  if (typeof raw !== 'string') throw invalid('model.modelId 必须是字符串');
  const len = codePointLength(raw);
  if (len < 1 || len > 128) throw invalid('model.modelId 长度必须是 1–128 code points');
  if (hasControlChars(raw)) throw invalid('model.modelId 含控制字符');
  return raw;
}

export function validateWorld(raw: unknown): EntityWorld | null {
  if (raw === null || raw === undefined) return null;
  if (!isPlainObject(raw)) throw invalid('world 必须是对象或 null');
  for (const key of Object.keys(raw)) {
    if (key !== 'pluginId' && key !== 'connection') {
      throw invalid(`world 含未知字段：${key}`);
    }
  }
  const pluginId = raw['pluginId'];
  if (typeof pluginId !== 'string' || !SLUG_RE.test(pluginId)) {
    throw invalid('world.pluginId 必须是 1–64 位 ASCII slug');
  }
  const connection = raw['connection'];
  if (!isPlainObject(connection)) throw invalid('world.connection 必须是 JSON 对象');
  const json = JSON.stringify(connection);
  if (Buffer.byteLength(json, 'utf8') > 16 * 1024) {
    throw invalid('world.connection 超过 16KiB');
  }
  if (depthOf(connection) > 8) throw invalid('world.connection 深度超过 8');
  if (/[\u0000]/.test(json)) throw invalid('world.connection 含 NUL');
  return { pluginId, connection };
}

function depthOf(value: unknown, depth = 1): number {
  if (Array.isArray(value)) {
    let max = depth;
    for (const item of value) max = Math.max(max, depthOf(item, depth + 1));
    return max;
  }
  if (isPlainObject(value)) {
    let max = depth;
    for (const v of Object.values(value)) max = Math.max(max, depthOf(v, depth + 1));
    return max;
  }
  return depth;
}

export function validateFlags(raw: unknown): EntityFlags {
  const source = raw === undefined ? {} : raw;
  if (!isPlainObject(source)) throw invalid('flags 必须是对象');
  for (const key of Object.keys(source)) {
    if (key !== 'memory' && key !== 'idle') throw invalid(`flags 含未知字段：${key}`);
  }
  const memory = source['memory'] ?? 'full';
  if (memory !== 'full' && memory !== 'window-only') {
    throw invalid('flags.memory 只能是 full / window-only');
  }
  const idle = source['idle'] ?? false;
  if (idle !== false) throw invalid('flags.idle 本轮只能是 false');
  return { memory, idle: false };
}

/** 严格校验持久 entity.json 全文。 */
export function validateEntityConfig(raw: unknown, where = 'entity.json'): EntityConfig {
  if (!isPlainObject(raw)) throw invalid(`${where} 顶层必须是对象`);

  const allowedTop = [
    'schemaVersion',
    'id',
    'displayName',
    'createdAt',
    'updatedAt',
    'configVersion',
    'persona',
    'model',
    'world',
    'flags',
  ];
  for (const key of Object.keys(raw)) {
    if (!allowedTop.includes(key)) throw invalid(`${where} 含未知字段：${key}`);
  }
  for (const key of allowedTop) {
    if (!(key in raw)) throw invalid(`${where} 缺少必填字段：${key}`);
  }

  if (raw['schemaVersion'] !== 1) throw invalid(`${where} schemaVersion 只支持 1`);

  if (!isUuid(raw['id'])) throw invalid(`${where} id 必须是小写 UUID v4`);
  const displayName = validateDisplayName(raw['displayName']);
  const createdAt = validateIsoTimestamp(raw['createdAt'], 'createdAt');
  const updatedAt = validateIsoTimestamp(raw['updatedAt'], 'updatedAt');
  if (Date.parse(updatedAt) < Date.parse(createdAt)) {
    throw invalid('updatedAt 不能早于 createdAt');
  }
  if (!isPositiveSafeInt(raw['configVersion'])) {
    throw invalid('configVersion 必须是正安全整数');
  }

  const persona = raw['persona'];
  if (!isPlainObject(persona)) throw invalid('persona 必须是对象');
  for (const key of Object.keys(persona)) {
    if (key !== 'dir' && key !== 'fingerprint') {
      throw invalid(`persona 含未知字段：${key}`);
    }
  }
  if (persona['dir'] !== 'persona') throw invalid('persona.dir 本轮只能等于 persona');
  if (!isValidFingerprint(persona['fingerprint'])) {
    throw invalid('persona.fingerprint 必须是 sha256:<64 hex>');
  }

  const model = raw['model'];
  if (!isPlainObject(model)) throw invalid('model 必须是对象');
  for (const key of Object.keys(model)) {
    if (key !== 'providerId' && key !== 'modelId' && key !== 'params') {
      throw invalid(`model 含未知字段：${key}`);
    }
  }
  const providerId = validateProviderId(model['providerId']);
  const modelId = validateModelId(model['modelId']);
  const params = validateModelParams(model['params']);

  const world = validateWorld(raw['world']);
  const flags = validateFlags(raw['flags']);

  return {
    schemaVersion: 1,
    id: raw['id'],
    displayName,
    createdAt,
    updatedAt,
    configVersion: raw['configVersion'] as number,
    persona: { dir: 'persona', fingerprint: persona['fingerprint'] as string },
    model: { providerId, modelId, params },
    world,
    flags,
  };
}

export interface CreateEntityInput {
  readonly id?: string;
  readonly displayName: string;
  readonly persona: {
    readonly identity: string;
    readonly conduct: string;
    readonly speechStyle: string;
    readonly relationships?: string;
  };
  readonly model?: {
    readonly providerId?: string;
    readonly modelId?: string;
    readonly params?: Record<string, unknown>;
  };
  readonly world?: unknown;
  readonly flags?: unknown;
}

export interface ExpandedCreateInput {
  readonly displayName: string;
  readonly persona: {
    readonly identity: string;
    readonly conduct: string;
    readonly speechStyle: string;
    readonly relationships: string;
  };
  readonly providerId: string;
  readonly modelId: string;
  readonly params: ModelParams;
  readonly world: EntityWorld | null;
  readonly flags: EntityFlags;
}

/** 展开创建输入的默认值（创建 params 不能提供 fingerprint）。 */
export function expandCreateInput(raw: unknown): ExpandedCreateInput {
  if (!isPlainObject(raw)) throw invalid('创建输入必须是对象');
  const allowed = ['id', 'displayName', 'persona', 'model', 'world', 'flags'];
  for (const key of Object.keys(raw)) {
    if (!allowed.includes(key)) throw invalid(`创建输入含未知字段：${key}`);
  }

  const displayName = validateDisplayName(raw['displayName']);

  const personaRaw = raw['persona'];
  if (!isPlainObject(personaRaw)) throw invalid('persona 必须是对象');
  for (const key of Object.keys(personaRaw)) {
    if (!['identity', 'conduct', 'speechStyle', 'relationships'].includes(key)) {
      throw invalid(`persona 含未知字段：${key}`);
    }
  }
  const identity = requireText(personaRaw['identity'], 'persona.identity');
  const conduct = requireText(personaRaw['conduct'], 'persona.conduct');
  const speechStyle = requireText(personaRaw['speechStyle'], 'persona.speechStyle');
  const relationshipsRaw = personaRaw['relationships'];
  const relationships =
    relationshipsRaw === undefined
      ? ''
      : typeof relationshipsRaw === 'string'
        ? relationshipsRaw
        : (() => {
            throw invalid('persona.relationships 必须是字符串');
          })();

  let providerId = DEFAULT_PROVIDER_ID;
  let modelId = DEFAULT_MODEL_ID;
  let params = DEFAULT_MODEL_PARAMS;

  const modelRaw = raw['model'];
  if (modelRaw !== undefined) {
    if (!isPlainObject(modelRaw)) throw invalid('model 必须是对象');
    for (const key of Object.keys(modelRaw)) {
      if (!['providerId', 'modelId', 'params'].includes(key)) {
        throw invalid(`model 含未知字段：${key}`);
      }
    }
    if (modelRaw['providerId'] !== undefined) {
      providerId = validateProviderId(modelRaw['providerId']);
    }
    if (modelRaw['modelId'] !== undefined) {
      modelId = validateModelId(modelRaw['modelId']);
    }
    params = expandModelParams(modelRaw['params']);
  }

  const world = validateWorld(raw['world']);
  const flags = validateFlags(raw['flags']);

  return {
    displayName,
    persona: { identity, conduct, speechStyle, relationships },
    providerId,
    modelId,
    params,
    world,
    flags,
  };
}

function requireText(raw: unknown, where: string): string {
  if (typeof raw !== 'string') throw invalid(`${where} 必须是字符串`);
  return raw;
}

// ---------------------------------------------------------------------------
// 更新输入（`entity.update`）
// ---------------------------------------------------------------------------

/**
 * 一次更新提交里**允许出现**的顶层键。
 *
 * 只放行这四类可编辑内容：`entityId` 是定位键，其余三项是用户要求开放编辑的
 * 档案内容（任务书 §1.2）。`id` / `status` / `createdAt` / `configVersion` /
 * `fingerprint` / `world` / `flags` 一律拒绝 —— 它们是主键、生命周期状态或由
 * 内核派生的只读标识，允许外部写入会绕过「暂停/恢复」「删除伙伴」两处唯一入口。
 */
const UPDATE_TOP_KEYS = ['entityId', 'displayName', 'model', 'persona'] as const;

const UPDATE_MODEL_KEYS = ['providerId', 'modelId', 'params'] as const;

const UPDATE_PERSONA_KEYS = [
  'identity',
  'conduct',
  'speechStyle',
  'relationships',
] as const;

/**
 * 规范化后的更新补丁。
 *
 * 每个可编辑项都是**可选**的：只提交改动过的字段，未提交的保持磁盘现值。
 * `modelParams` 是**已经与现值合并并校验过**的完整对象（不是部分键），
 * 便于 `EntityManager.update` 直接比对与落盘。
 */
export interface EntityUpdatePatch {
  readonly entityId: string;
  readonly displayName?: string;
  readonly model?: {
    readonly providerId?: string;
    readonly modelId?: string;
  };
  readonly modelParams?: ModelParams;
  readonly persona?: {
    readonly identity?: string;
    readonly conduct?: string;
    readonly speechStyle?: string;
    readonly relationships?: string;
  };
}

/**
 * 解析 `entity.update` 入参（**只做结构校验，不做字段值校验与磁盘合并**）。
 *
 * 明确的职责边界：
 *   - 这里只回答「这次提交里出现了哪些可编辑项、它们的形状对不对」；
 *   - `displayName` / `providerId` / `modelId` / `params` 的**取值范围**、
 *     以及与当前 `contextWindowTokens` 的交叉约束，全部交给
 *     `EntityManager.update` 在合并后统一跑既有 `validate*` 系列 ——
 *     否则同一份规则会出现两处入口，迟早漂移。
 *
 * 拒绝的情形（全部抛 `INVALID_PARAMS`，且**零磁盘写**）：
 *   - 顶层出现未知键，或试图写 `id` / `status` 等只读字段；
 *   - `model` / `persona` 含未知子键；
 *   - `model.params` 出现 `MODEL_PARAM_KEYS` 之外（或原型链上的）键；
 *   - 三个可改项**一个都没给**（空提交）——没有变化就没有「保存」的意义，
 *     放行只会平白拖一次管理锁与栅栏排空。
 */
export function parseEntityUpdateInput(raw: unknown): EntityUpdatePatch {
  if (!isPlainObject(raw)) throw invalid('entity.update 入参必须是对象');

  for (const key of Object.keys(raw)) {
    if (!(UPDATE_TOP_KEYS as readonly string[]).includes(key)) {
      throw invalid(`entity.update 入参含不可更新字段：${key}`);
    }
  }

  const entityId = raw['entityId'];
  if (!isUuid(entityId)) throw invalid('entityId 必须是小写 UUID v4');

  const displayNameRaw = raw['displayName'];
  if (displayNameRaw !== undefined && typeof displayNameRaw !== 'string') {
    throw invalid('displayName 必须是字符串');
  }

  let model: { providerId?: string; modelId?: string } | undefined;
  let modelParams: ModelParams | undefined;
  const modelRaw = raw['model'];
  if (modelRaw !== undefined) {
    if (!isPlainObject(modelRaw)) throw invalid('model 必须是对象');
    for (const key of Object.keys(modelRaw)) {
      if (!(UPDATE_MODEL_KEYS as readonly string[]).includes(key)) {
        throw invalid(`model 含不可更新字段：${key}`);
      }
    }
    const providerIdRaw = modelRaw['providerId'];
    if (providerIdRaw !== undefined && typeof providerIdRaw !== 'string') {
      throw invalid('model.providerId 必须是字符串');
    }
    const modelIdRaw = modelRaw['modelId'];
    if (modelIdRaw !== undefined && typeof modelIdRaw !== 'string') {
      throw invalid('model.modelId 必须是字符串');
    }
    if (providerIdRaw !== undefined || modelIdRaw !== undefined) {
      model = {
        ...(providerIdRaw !== undefined ? { providerId: providerIdRaw } : {}),
        ...(modelIdRaw !== undefined ? { modelId: modelIdRaw } : {}),
      };
    }
    if (modelRaw['params'] !== undefined) {
      // 形状先过一遍：非对象 / 未知键在这里就拒，不必等到合并后才发现。
      if (!isPlainObject(modelRaw['params'])) throw invalid('model.params 必须是对象');
      const paramsRaw = modelRaw['params'];
      for (const key of Object.keys(paramsRaw)) {
        if (!(MODEL_PARAM_KEYS as readonly string[]).includes(key)) {
          throw invalid(`model.params 含未知字段：${key}`);
        }
      }
      // 空对象等价于「没提交 params」：否则 `model: { params: {} }` 会被当成
      // 一项有效提交通过「至少一项」的检查，最后又因无差异返回 changed:false，
      // 调用方拿到的是一次「成功了但什么也没做」的模糊结果。
      if (Object.keys(paramsRaw).length > 0) {
        // 值校验必须在与现值合并后做（例如只改 temperature 时也得过
        // contextWindowTokens 的存在性检查），所以这里只做浅拷贝占位。
        modelParams = paramsRaw as unknown as ModelParams;
      }
    }
  }

  let persona:
    | {
        identity?: string;
        conduct?: string;
        speechStyle?: string;
        relationships?: string;
      }
    | undefined;
  const personaRaw = raw['persona'];
  if (personaRaw !== undefined) {
    if (!isPlainObject(personaRaw)) throw invalid('persona 必须是对象');
    for (const key of Object.keys(personaRaw)) {
      if (!(UPDATE_PERSONA_KEYS as readonly string[]).includes(key)) {
        throw invalid(`persona 含不可更新字段：${key}`);
      }
    }
    const next: {
      identity?: string;
      conduct?: string;
      speechStyle?: string;
      relationships?: string;
    } = {};
    for (const key of UPDATE_PERSONA_KEYS) {
      const value = personaRaw[key];
      if (value === undefined) continue;
      if (typeof value !== 'string') throw invalid(`persona.${key} 必须是字符串`);
      next[key] = value;
    }
    if (Object.keys(next).length > 0) persona = next;
  }

  if (
    displayNameRaw === undefined &&
    model === undefined &&
    modelParams === undefined &&
    persona === undefined
  ) {
    throw invalid('entity.update 至少要提交一项可改内容');
  }

  return {
    entityId,
    ...(displayNameRaw !== undefined ? { displayName: displayNameRaw } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(modelParams !== undefined ? { modelParams } : {}),
    ...(persona !== undefined ? { persona } : {}),
  };
}

function pickNumber(raw: unknown, where: string, min: number, max: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    throw invalid(`${where} 必须是有限数`);
  }
  if (raw < min || raw > max) throw invalid(`${where} 必须在 [${min}, ${max}]`);
  return raw;
}

function pickNumberExclusive(raw: unknown, where: string, min: number, max: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    throw invalid(`${where} 必须是有限数`);
  }
  if (raw <= min || raw > max) throw invalid(`${where} 必须在 (${min}, ${max}]`);
  return raw;
}

function pickInt(raw: unknown, where: string, min: number, max: number): number {
  if (!isSafeInt(raw)) throw invalid(`${where} 必须是安全整数`);
  if (raw < min || raw > max) throw invalid(`${where} 必须在 [${min}, ${max}]`);
  return raw;
}

function invalid(message: string): WispError {
  return new WispError('INVALID_PARAMS', message);
}

export type { EntityStatus };
