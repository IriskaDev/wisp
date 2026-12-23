/**
 * 调度策略（`kernel/scheduler.json`）与人格配置（`kernel/persona-config.json`）
 * 的 schema、默认值、严格加载（design.md §2.2 / §3.4）。
 *
 * 固定对象一律 `additionalProperties=false`；非法值直接失败，不做静默兜底。
 * 一旦 `initialized=true`，重启读取持久配置；显式传入不一致策略返回 POLICY_MISMATCH。
 */

import { readFile } from 'node:fs/promises';

import { WispError } from './errors.js';
import { isPlainObject, isPositiveSafeInt, isSafeInt } from './fsutil.js';
import { parseStrictJson } from './jsonstrict.js';

export interface GlobalLimits {
  readonly maxConcurrent: number;
  readonly requestsPerMinute: number;
  readonly requestsPerHour: number;
  readonly tokensPerHour: number | null;
}

export interface ProviderLimits {
  readonly maxConcurrent: number;
  readonly requestsPerMinute: number | null;
  readonly requestsPerHour: number | null;
}

export interface EntityLimits {
  readonly maxConcurrent: number;
  readonly backgroundMaxConcurrent?: number;
  readonly requestsPerMinute: number;
  readonly requestsPerHour: number;
}

export interface TaskTypeLimits {
  readonly requestsPerHour: number;
}

export interface RequestLimits {
  readonly maxInputTokens: number | null;
}

export const LEGACY_DEFAULT_MAX_INPUT_TOKENS = 8192;
export const LEGACY_DEFAULT_GLOBAL_MAX_CONCURRENT = 2;
export const LEGACY_DEFAULT_PROVIDER_MAX_CONCURRENT = 1;

export interface WaitingLimits {
  readonly userPerEntity: number;
  readonly userTtlMs: number;
  readonly externalLatestPerEntity: number;
}

export interface SchedulerPolicy {
  readonly schemaVersion: 1;
  readonly global: GlobalLimits;
  readonly providerDefaults: ProviderLimits;
  readonly providers: Readonly<Record<string, ProviderLimits>>;
  readonly entityDefaults: EntityLimits;
  readonly entities: Readonly<Record<string, EntityLimits>>;
  readonly taskTypes: {
    readonly peer: TaskTypeLimits;
    readonly idle: TaskTypeLimits;
  };
  readonly request: RequestLimits;
  readonly waiting: WaitingLimits;
}

export const DEFAULT_POLICY: SchedulerPolicy = {
  schemaVersion: 1,
  global: {
    maxConcurrent: 8,
    requestsPerMinute: 6,
    requestsPerHour: 60,
    tokensPerHour: null,
  },
  providerDefaults: {
    maxConcurrent: 4,
    requestsPerMinute: null,
    requestsPerHour: null,
  },
  providers: {},
  entityDefaults: {
    maxConcurrent: 1,
    requestsPerMinute: 3,
    requestsPerHour: 30,
  },
  entities: {},
  taskTypes: {
    peer: { requestsPerHour: 60 },
    idle: { requestsPerHour: 12 },
  },
  request: { maxInputTokens: null },
  waiting: {
    userPerEntity: 1,
    userTtlMs: 60_000,
    externalLatestPerEntity: 1,
  },
};

/**
 * 首次 `--limits` 覆盖：逐字段覆盖并展开默认，不用 Object.assign 覆盖整层。
 */
export function mergePolicyOverrides(
  base: SchedulerPolicy,
  overrides: unknown,
): SchedulerPolicy {
  if (!isPlainObject(overrides)) {
    throw new WispError('INVALID_PARAMS', '--limits 必须是 JSON 对象');
  }
  const allowed = new Set([
    'schemaVersion',
    'global',
    'providerDefaults',
    'providers',
    'entityDefaults',
    'entities',
    'taskTypes',
    'request',
    'waiting',
  ]);
  for (const key of Object.keys(overrides)) {
    if (!allowed.has(key)) {
      throw new WispError('INVALID_PARAMS', `--limits 含未知键：${key}`);
    }
  }

  const merged: unknown = {
    schemaVersion: overrides['schemaVersion'] ?? base.schemaVersion,
    global: pickLayer(base.global, overrides['global'], 'global'),
    providerDefaults: pickLayerNullable(
      base.providerDefaults,
      overrides['providerDefaults'],
      'providerDefaults',
    ),
    providers: pickMap(base.providers, overrides['providers'], 'providers'),
    entityDefaults: pickLayer(base.entityDefaults, overrides['entityDefaults'], 'entityDefaults'),
    entities: pickMap(base.entities, overrides['entities'], 'entities'),
    taskTypes: pickTaskTypes(base.taskTypes, overrides['taskTypes']),
    request: pickLayerNullable(base.request, overrides['request'], 'request'),
    waiting: pickLayer(base.waiting, overrides['waiting'], 'waiting'),
  };
  return validatePolicy(merged);
}

function pickLayer(base: object, override: unknown, where: string): unknown {
  if (override === undefined) return { ...base };
  if (!isPlainObject(override)) {
    throw new WispError('INVALID_PARAMS', `${where} 必须是对象`);
  }
  return { ...base, ...override };
}

/** providerDefaults 允许速率字段为 null，用同一套展开即可。 */
function pickLayerNullable(base: object, override: unknown, where: string): unknown {
  return pickLayer(base, override, where);
}

function pickMap(
  base: Readonly<Record<string, unknown>>,
  override: unknown,
  where: string,
): unknown {
  if (override === undefined) return { ...base };
  if (!isPlainObject(override)) {
    throw new WispError('INVALID_PARAMS', `${where} 必须是对象`);
  }
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (!isPlainObject(value)) {
      throw new WispError('INVALID_PARAMS', `${where}.${key} 必须是对象`);
    }
    const prev = base[key];
    out[key] = isPlainObject(prev) ? { ...prev, ...value } : { ...value };
  }
  return out;
}

function pickTaskTypes(base: SchedulerPolicy['taskTypes'], override: unknown): unknown {
  if (override === undefined) {
    return { peer: { ...base.peer }, idle: { ...base.idle } };
  }
  if (!isPlainObject(override)) {
    throw new WispError('INVALID_PARAMS', 'taskTypes 必须是对象');
  }
  const out: Record<string, unknown> = {
    peer: { ...base.peer },
    idle: { ...base.idle },
  };
  for (const [key, value] of Object.entries(override)) {
    if (key !== 'peer' && key !== 'idle') {
      throw new WispError('INVALID_PARAMS', `taskTypes 含未知键：${key}`);
    }
    if (!isPlainObject(value)) {
      throw new WispError('INVALID_PARAMS', `taskTypes.${key} 必须是对象`);
    }
    out[key] = { ...(out[key] as object), ...value };
  }
  return out;
}

/** 严格校验持久策略；返回冻结副本。 */
export function validatePolicy(raw: unknown): SchedulerPolicy {
  if (!isPlainObject(raw)) throw corrupt('scheduler.json 必须是对象');
  exactKeys(raw, [
    'schemaVersion',
    'global',
    'providerDefaults',
    'providers',
    'entityDefaults',
    'entities',
    'taskTypes',
    'request',
    'waiting',
  ], 'scheduler.json');
  if (raw['schemaVersion'] !== 1) corrupt('scheduler.json schemaVersion 不支持');

  const global = requireLayer(raw['global'], ['maxConcurrent', 'requestsPerMinute', 'requestsPerHour', 'tokensPerHour'], 'global');
  const globalOut: GlobalLimits = {
    maxConcurrent: posInt(global['maxConcurrent'], 'global.maxConcurrent'),
    requestsPerMinute: posInt(global['requestsPerMinute'], 'global.requestsPerMinute'),
    requestsPerHour: posInt(global['requestsPerHour'], 'global.requestsPerHour'),
    tokensPerHour: nullablePosInt(global['tokensPerHour'], 'global.tokensPerHour'),
  };

  const providerDefaults = requireLayer(
    raw['providerDefaults'],
    ['maxConcurrent', 'requestsPerMinute', 'requestsPerHour'],
    'providerDefaults',
  );
  const providerDefaultsOut: ProviderLimits = {
    maxConcurrent: posInt(providerDefaults['maxConcurrent'], 'providerDefaults.maxConcurrent'),
    requestsPerMinute: nullablePosInt(
      providerDefaults['requestsPerMinute'],
      'providerDefaults.requestsPerMinute',
    ),
    requestsPerHour: nullablePosInt(
      providerDefaults['requestsPerHour'],
      'providerDefaults.requestsPerHour',
    ),
  };

  const providersRaw = raw['providers'];
  if (!isPlainObject(providersRaw)) corrupt('providers 必须是对象');
  const providers: Record<string, ProviderLimits> = {};
  for (const [id, value] of Object.entries(providersRaw)) {
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(id)) {
      corrupt(`providers 键非法：${id}`);
    }
    const layer = requireLayer(
      value,
      ['maxConcurrent', 'requestsPerMinute', 'requestsPerHour'],
      `providers.${id}`,
    );
    providers[id] = {
      maxConcurrent: posInt(layer['maxConcurrent'], `providers.${id}.maxConcurrent`),
      requestsPerMinute: nullablePosInt(layer['requestsPerMinute'], `providers.${id}.requestsPerMinute`),
      requestsPerHour: nullablePosInt(layer['requestsPerHour'], `providers.${id}.requestsPerHour`),
    };
  }

  const entityDefaults = requireLayer(
    raw['entityDefaults'],
    ['maxConcurrent', 'backgroundMaxConcurrent', 'requestsPerMinute', 'requestsPerHour'],
    'entityDefaults',
  );
  const entityDefaultsOut: EntityLimits = {
    maxConcurrent: posInt(entityDefaults['maxConcurrent'], 'entityDefaults.maxConcurrent'),
    ...(entityDefaults['backgroundMaxConcurrent'] !== undefined
      ? {
          backgroundMaxConcurrent: posInt(
            entityDefaults['backgroundMaxConcurrent'],
            'entityDefaults.backgroundMaxConcurrent',
          ),
        }
      : {}),
    requestsPerMinute: posInt(entityDefaults['requestsPerMinute'], 'entityDefaults.requestsPerMinute'),
    requestsPerHour: posInt(entityDefaults['requestsPerHour'], 'entityDefaults.requestsPerHour'),
  };

  const entitiesRaw = raw['entities'];
  if (!isPlainObject(entitiesRaw)) corrupt('entities 必须是对象');
  const entities: Record<string, EntityLimits> = {};
  for (const [id, value] of Object.entries(entitiesRaw)) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)) {
      corrupt(`entities 键必须是 UUID v4：${id}`);
    }
    const layer = requireLayer(
      value,
      ['maxConcurrent', 'backgroundMaxConcurrent', 'requestsPerMinute', 'requestsPerHour'],
      `entities.${id}`,
    );
    entities[id] = {
      maxConcurrent: posInt(layer['maxConcurrent'], `entities.${id}.maxConcurrent`),
      ...(layer['backgroundMaxConcurrent'] !== undefined
        ? {
            backgroundMaxConcurrent: posInt(
              layer['backgroundMaxConcurrent'],
              `entities.${id}.backgroundMaxConcurrent`,
            ),
          }
        : {}),
      requestsPerMinute: posInt(layer['requestsPerMinute'], `entities.${id}.requestsPerMinute`),
      requestsPerHour: posInt(layer['requestsPerHour'], `entities.${id}.requestsPerHour`),
    };
  }

  const taskTypes = requireLayer(raw['taskTypes'], ['peer', 'idle'], 'taskTypes');
  const peer = requireLayer(taskTypes['peer'], ['requestsPerHour'], 'taskTypes.peer');
  const idle = requireLayer(taskTypes['idle'], ['requestsPerHour'], 'taskTypes.idle');

  const request = requireLayer(raw['request'], ['maxInputTokens'], 'request');

  const waiting = requireLayer(
    raw['waiting'],
    ['userPerEntity', 'userTtlMs', 'externalLatestPerEntity'],
    'waiting',
  );
  if (waiting['userPerEntity'] !== 1) corrupt('waiting.userPerEntity 必须为字面量 1');
  if (waiting['externalLatestPerEntity'] !== 1) {
    corrupt('waiting.externalLatestPerEntity 必须为字面量 1');
  }

  return freezePolicy({
    schemaVersion: 1,
    global: globalOut,
    providerDefaults: providerDefaultsOut,
    providers,
    entityDefaults: entityDefaultsOut,
    entities,
    taskTypes: {
      peer: { requestsPerHour: posInt(peer['requestsPerHour'], 'taskTypes.peer.requestsPerHour') },
      idle: { requestsPerHour: posInt(idle['requestsPerHour'], 'taskTypes.idle.requestsPerHour') },
    },
    request: { maxInputTokens: nullablePosInt(request['maxInputTokens'], 'request.maxInputTokens') },
    waiting: {
      userPerEntity: 1,
      userTtlMs: posInt(waiting['userTtlMs'], 'waiting.userTtlMs'),
      externalLatestPerEntity: 1,
    },
  });
}

function freezePolicy(p: SchedulerPolicy): SchedulerPolicy {
  for (const key of Object.keys(p.providers)) Object.freeze(p.providers[key]);
  for (const key of Object.keys(p.entities)) Object.freeze(p.entities[key]);
  Object.freeze(p.providers);
  Object.freeze(p.entities);
  Object.freeze(p.global);
  Object.freeze(p.providerDefaults);
  Object.freeze(p.entityDefaults);
  Object.freeze(p.taskTypes.peer);
  Object.freeze(p.taskTypes.idle);
  Object.freeze(p.taskTypes);
  Object.freeze(p.request);
  Object.freeze(p.waiting);
  return Object.freeze(p);
}

/** 与既有持久策略比较：结构完全一致才算相同。 */
export function policiesEqual(a: SchedulerPolicy, b: SchedulerPolicy): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function exactKeys(obj: Record<string, unknown>, allowed: readonly string[], where: string): void {
  const set = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!set.has(key)) corrupt(`${where} 含未知字段：${key}`);
  }
}

function requireLayer(raw: unknown, allowed: readonly string[], where: string): Record<string, unknown> {
  if (!isPlainObject(raw)) corrupt(`${where} 必须是对象`);
  exactKeys(raw, allowed, where);
  return raw;
}

function posInt(value: unknown, where: string): number {
  if (!isPositiveSafeInt(value)) corrupt(`${where} 必须是正安全整数`);
  return value;
}

function nullablePosInt(value: unknown, where: string): number | null {
  if (value === null) return null;
  return posInt(value, where);
}

function corrupt(message: string): never {
  throw new WispError('STATE_CORRUPT', `调度策略非法：${message}`);
}

// ---------------------------------------------------------------------------
// persona-config.json
// ---------------------------------------------------------------------------

export interface PersonaConfig {
  readonly schemaVersion: 1;
  /** systemConstraints 模板的「sha256:<hex>」内容派生版本 */
  readonly systemConstraintsVersion: string;
  /** 八段顺序「sha256:<hex>」内容派生版本 */
  readonly assemblyOrderVersion: string;
  readonly assemblyOrder: readonly string[];
}

export const DEFAULT_ASSEMBLY_ORDER: readonly string[] = [
  'system',
  'identity',
  'speechStyle',
  'conduct',
  'relationships',
  'environment',
  'memory',
  'recent',
];

export async function readJsonFile(path: string, where: string): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (err: unknown) {
    throw new WispError('STATE_CORRUPT', `${where} 读取失败：${path}`, {
      cause: err instanceof Error ? err.message : String(err),
    });
  }
  try {
    return parseStrictJson(text, where);
  } catch (err: unknown) {
    if (err instanceof WispError) throw err;
    throw new WispError('STATE_CORRUPT', `${where} 解析失败：${path}`);
  }
}

export { isSafeInt };
