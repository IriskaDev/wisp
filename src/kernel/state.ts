/**
 * `kernel/state.json` —— 小型内核状态快照（design.md §4.1 / §4.2）。
 *
 * 只放业务控制状态：持久 halted、haltGeneration、实体注册与两种 epoch。
 * 额度事实不在快照里，只在 QuotaLedger。
 *
 * 所有变更串行，经唯一管理变更锁写一整个快照；原子写见 fsutil.atomicWriteFile。
 * 强杀时 state 只能是旧完整快照或新完整快照，不是半个 JSON。
 */

import type { SchedulerPolicy } from './policy.js';
import { WispError } from './errors.js';
import {
  isNonNegativeSafeInt,
  isPlainObject,
  isPositiveSafeInt,
} from './fsutil.js';
import { parseStrictJson } from './jsonstrict.js';

export type EntityStatus = 'active' | 'paused' | 'deleting';

export interface EntityRegistryEntry {
  readonly status: EntityStatus;
  readonly runEpoch: number;
  readonly controlEpoch: number;
}

export interface KernelState {
  readonly schemaVersion: 1;
  readonly revision: number;
  readonly initialized: boolean;
  readonly halted: boolean;
  readonly haltGeneration: number;
  readonly updatedAtMs: number;
  readonly haltReason: string | null;
  readonly entities: Readonly<Record<string, EntityRegistryEntry>>;
}

export const EMPTY_STATE: KernelState = Object.freeze({
  schemaVersion: 1,
  revision: 0,
  initialized: false,
  halted: false,
  haltGeneration: 0,
  updatedAtMs: 0,
  haltReason: null,
  entities: Object.freeze({}),
});

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

export function parseState(text: string, where = 'state.json'): KernelState {
  let raw: unknown;
  try {
    raw = parseStrictJson(text, where);
  } catch (err: unknown) {
    throw new WispError('STATE_CORRUPT', `${where} 解析失败`, {
      cause: err instanceof Error ? err.message : String(err),
    });
  }
  if (!isPlainObject(raw)) throw corrupt('顶层必须是对象');
  for (const key of Object.keys(raw)) {
    if (
      ![
        'schemaVersion',
        'revision',
        'initialized',
        'halted',
        'haltGeneration',
        'updatedAtMs',
        'haltReason',
        'entities',
      ].includes(key)
    ) {
      corrupt(`含未知字段：${key}`);
    }
  }
  if (raw['schemaVersion'] !== 1) corrupt('schemaVersion 不支持');
  if (!isNonNegativeSafeInt(raw['revision'])) corrupt('revision 非法');
  if (typeof raw['initialized'] !== 'boolean') corrupt('initialized 非法');
  if (typeof raw['halted'] !== 'boolean') corrupt('halted 非法');
  if (!isNonNegativeSafeInt(raw['haltGeneration'])) corrupt('haltGeneration 非法');
  if (!isNonNegativeSafeInt(raw['updatedAtMs'])) corrupt('updatedAtMs 非法');

  const haltReason = raw['haltReason'];
  if (haltReason !== null && typeof haltReason !== 'string') corrupt('haltReason 非法');
  if (typeof haltReason === 'string' && [...haltReason].length > 256) {
    corrupt('haltReason 超过 256 code points');
  }

  const entitiesRaw = raw['entities'];
  if (!isPlainObject(entitiesRaw)) corrupt('entities 必须是对象');
  const entities: Record<string, EntityRegistryEntry> = {};
  for (const [id, value] of Object.entries(entitiesRaw)) {
    if (!isUuid(id)) corrupt(`entities 键非法：${id}`);
    if (!isPlainObject(value)) corrupt(`entities.${id} 必须是对象`);
    for (const key of Object.keys(value)) {
      if (!['status', 'runEpoch', 'controlEpoch'].includes(key)) {
        corrupt(`entities.${id} 含未知字段：${key}`);
      }
    }
    const status = value['status'];
    if (status !== 'active' && status !== 'paused' && status !== 'deleting') {
      corrupt(`entities.${id}.status 非法`);
    }
    if (!isPositiveSafeInt(value['runEpoch'])) corrupt(`entities.${id}.runEpoch 非法`);
    if (!isPositiveSafeInt(value['controlEpoch'])) {
      corrupt(`entities.${id}.controlEpoch 非法`);
    }
    entities[id] = {
      status,
      runEpoch: value['runEpoch'] as number,
      controlEpoch: value['controlEpoch'] as number,
    };
  }

  return {
    schemaVersion: 1,
    revision: raw['revision'] as number,
    initialized: raw['initialized'] as boolean,
    halted: raw['halted'] as boolean,
    haltGeneration: raw['haltGeneration'] as number,
    updatedAtMs: raw['updatedAtMs'] as number,
    haltReason: haltReason as string | null,
    entities,
  };
}

export function serializeState(state: KernelState): string {
  // 键序固定，便于人工复核；值仍是 JSON 语义。
  return JSON.stringify({
    schemaVersion: 1,
    revision: state.revision,
    initialized: state.initialized,
    halted: state.halted,
    haltGeneration: state.haltGeneration,
    updatedAtMs: state.updatedAtMs,
    haltReason: state.haltReason,
    entities: state.entities,
  });
}

function corrupt(message: string): never {
  throw new WispError('STATE_CORRUPT', `state.json 非法：${message}`);
}

export interface PolicyHolder {
  readonly policy: SchedulerPolicy;
}
