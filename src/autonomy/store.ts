/**
 * 伙伴档案级「自主活动总开关」配置存储。
 *
 * 落盘路径：`<dataDir>/entities/<entityId>/autonomy.json`
 * - 默认关闭（`enabled: false`），不改动既有 `entity.json` schema 与指纹；
 * - 打开后，当伙伴处于活跃且不在游戏世界内时，由自主活动调度器按间隔唤醒，
 *   她可以自主决定去群里发言、私聊用户、进入可选游戏世界，或保持沉默。
 */

import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { WispError } from '../kernel/errors.js';
import { atomicWriteFile, isPlainObject } from '../kernel/fsutil.js';
import { isUuid } from '../kernel/state.js';

export const MIN_AUTONOMY_INTERVAL_MIN = 3;
export const MAX_AUTONOMY_INTERVAL_MIN = 240;
export const MIN_SELF_SCHEDULE_MIN = 1;
export const MAX_SELF_SCHEDULE_MIN = 720;

export interface CompanionAutonomyConfig {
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
}

export type CompanionAutonomyPatch = Partial<
  Omit<CompanionAutonomyConfig, 'schemaVersion' | 'updatedAtMs'>
>;

export const DEFAULT_COMPANION_AUTONOMY: CompanionAutonomyConfig = Object.freeze({
  schemaVersion: 1,
  enabled: false,
  intervalMinutes: 20,
  selfScheduleMinMinutes: MIN_SELF_SCHEDULE_MIN,
  selfScheduleMaxMinutes: MAX_SELF_SCHEDULE_MIN,
  allowGroupChat: true,
  allowDirectMessage: true,
  allowJoinGame: true,
  quietHoursStart: null,
  quietHoursEnd: null,
  updatedAtMs: 0,
});

export interface CompanionAutonomyStoreOptions {
  readonly dataDir: string;
  readonly now?: () => number;
}

function isEnoent(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { code?: unknown }).code === 'ENOENT'
  );
}

function validateInterval(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isInteger(raw)) {
    throw new WispError('INVALID_PARAMS', 'intervalMinutes 必须是整数');
  }
  if (raw < MIN_AUTONOMY_INTERVAL_MIN || raw > MAX_AUTONOMY_INTERVAL_MIN) {
    throw new WispError(
      'INVALID_PARAMS',
      `intervalMinutes 需在 ${String(MIN_AUTONOMY_INTERVAL_MIN)}–${String(MAX_AUTONOMY_INTERVAL_MIN)} 之间`,
    );
  }
  return raw;
}

function validateSelfScheduleBound(raw: unknown, field: string): number {
  if (typeof raw !== 'number' || !Number.isInteger(raw)) {
    throw new WispError('INVALID_PARAMS', `${field} 必须是整数`);
  }
  if (raw < MIN_SELF_SCHEDULE_MIN || raw > MAX_SELF_SCHEDULE_MIN) {
    throw new WispError(
      'INVALID_PARAMS',
      `${field} 需在 ${String(MIN_SELF_SCHEDULE_MIN)}–${String(MAX_SELF_SCHEDULE_MIN)} 之间`,
    );
  }
  return raw;
}

function validateOptionalHour(raw: unknown, field: string): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0 || raw > 23) {
    throw new WispError('INVALID_PARAMS', `${field} 必须是 null 或 0–23 的整数`);
  }
  return raw;
}

function normalizeStoredConfig(raw: unknown): CompanionAutonomyConfig {
  if (!isPlainObject(raw)) return DEFAULT_COMPANION_AUTONOMY;
  const intervalRaw = raw['intervalMinutes'];
  const intervalMinutes =
    typeof intervalRaw === 'number' &&
    Number.isInteger(intervalRaw) &&
    intervalRaw >= MIN_AUTONOMY_INTERVAL_MIN &&
    intervalRaw <= MAX_AUTONOMY_INTERVAL_MIN
      ? intervalRaw
      : DEFAULT_COMPANION_AUTONOMY.intervalMinutes;
  const parseSelfBound = (v: unknown, fallback: number): number =>
    typeof v === 'number' &&
    Number.isInteger(v) &&
    v >= MIN_SELF_SCHEDULE_MIN &&
    v <= MAX_SELF_SCHEDULE_MIN
      ? v
      : fallback;
  const rawSelfMin = parseSelfBound(raw['selfScheduleMinMinutes'], MIN_SELF_SCHEDULE_MIN);
  const rawSelfMax = parseSelfBound(raw['selfScheduleMaxMinutes'], MAX_SELF_SCHEDULE_MIN);
  const selfScheduleMinMinutes = rawSelfMin <= rawSelfMax ? rawSelfMin : MIN_SELF_SCHEDULE_MIN;
  const selfScheduleMaxMinutes = rawSelfMin <= rawSelfMax ? rawSelfMax : MAX_SELF_SCHEDULE_MIN;
  const parseHour = (v: unknown): number | null =>
    typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 23 ? v : null;
  return Object.freeze({
    schemaVersion: 1,
    enabled: raw['enabled'] === true,
    intervalMinutes,
    selfScheduleMinMinutes,
    selfScheduleMaxMinutes,
    allowGroupChat: typeof raw['allowGroupChat'] === 'boolean' ? raw['allowGroupChat'] : true,
    allowDirectMessage:
      typeof raw['allowDirectMessage'] === 'boolean' ? raw['allowDirectMessage'] : true,
    allowJoinGame: typeof raw['allowJoinGame'] === 'boolean' ? raw['allowJoinGame'] : true,
    quietHoursStart: parseHour(raw['quietHoursStart']),
    quietHoursEnd: parseHour(raw['quietHoursEnd']),
    updatedAtMs:
      typeof raw['updatedAtMs'] === 'number' && Number.isFinite(raw['updatedAtMs'])
        ? Math.trunc(raw['updatedAtMs'])
        : 0,
  });
}

export class CompanionAutonomyStore {
  readonly #dataDir: string;
  readonly #now: () => number;
  readonly #cache = new Map<string, CompanionAutonomyConfig>();
  readonly #locks = new Map<string, Promise<unknown>>();

  constructor(options: CompanionAutonomyStoreOptions) {
    this.#dataDir = options.dataDir;
    this.#now = options.now ?? (() => Date.now());
  }

  #filePath(entityId: string): string {
    return join(this.#dataDir, 'entities', entityId, 'autonomy.json');
  }

  #runSerial<T>(entityId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.#locks.get(entityId) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(fn);
    const tail = run.catch(() => undefined);
    this.#locks.set(entityId, tail);
    return run.finally(() => {
      if (this.#locks.get(entityId) === tail) {
        this.#locks.delete(entityId);
      }
    });
  }

  getCached(entityId: string): CompanionAutonomyConfig {
    return this.#cache.get(entityId) ?? DEFAULT_COMPANION_AUTONOMY;
  }

  async get(entityId: string): Promise<CompanionAutonomyConfig> {
    if (!isUuid(entityId)) {
      throw new WispError('INVALID_PARAMS', `entityId 非法：${String(entityId)}`);
    }
    return this.#runSerial(entityId, async () => {
      let text: string;
      try {
        text = await readFile(this.#filePath(entityId), 'utf8');
      } catch (err: unknown) {
        if (isEnoent(err)) {
          this.#cache.set(entityId, DEFAULT_COMPANION_AUTONOMY);
          return DEFAULT_COMPANION_AUTONOMY;
        }
        throw err;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        this.#cache.set(entityId, DEFAULT_COMPANION_AUTONOMY);
        return DEFAULT_COMPANION_AUTONOMY;
      }
      const normalized = normalizeStoredConfig(parsed);
      this.#cache.set(entityId, normalized);
      return normalized;
    });
  }

  async preloadAll(entityIds: readonly string[]): Promise<void> {
    for (const id of entityIds) {
      if (!isUuid(id)) continue;
      await this.get(id).catch(() => DEFAULT_COMPANION_AUTONOMY);
    }
  }

  async set(entityId: string, patch: CompanionAutonomyPatch): Promise<CompanionAutonomyConfig> {
    if (!isUuid(entityId)) {
      throw new WispError('INVALID_PARAMS', `entityId 非法：${String(entityId)}`);
    }
    return this.#runSerial(entityId, async () => {
      const current = this.#cache.get(entityId) ?? (await this.#readUnlocked(entityId));
      const nextSelfMin =
        patch.selfScheduleMinMinutes === undefined
          ? current.selfScheduleMinMinutes
          : validateSelfScheduleBound(patch.selfScheduleMinMinutes, 'selfScheduleMinMinutes');
      const nextSelfMax =
        patch.selfScheduleMaxMinutes === undefined
          ? current.selfScheduleMaxMinutes
          : validateSelfScheduleBound(patch.selfScheduleMaxMinutes, 'selfScheduleMaxMinutes');
      if (nextSelfMin > nextSelfMax) {
        throw new WispError(
          'INVALID_PARAMS',
          'selfScheduleMinMinutes 不能大于 selfScheduleMaxMinutes',
        );
      }
      const next: CompanionAutonomyConfig = Object.freeze({
        schemaVersion: 1,
        enabled: patch.enabled === undefined ? current.enabled : Boolean(patch.enabled),
        intervalMinutes:
          patch.intervalMinutes === undefined
            ? current.intervalMinutes
            : validateInterval(patch.intervalMinutes),
        selfScheduleMinMinutes: nextSelfMin,
        selfScheduleMaxMinutes: nextSelfMax,
        allowGroupChat:
          patch.allowGroupChat === undefined ? current.allowGroupChat : Boolean(patch.allowGroupChat),
        allowDirectMessage:
          patch.allowDirectMessage === undefined
            ? current.allowDirectMessage
            : Boolean(patch.allowDirectMessage),
        allowJoinGame:
          patch.allowJoinGame === undefined ? current.allowJoinGame : Boolean(patch.allowJoinGame),
        quietHoursStart:
          patch.quietHoursStart === undefined
            ? current.quietHoursStart
            : validateOptionalHour(patch.quietHoursStart, 'quietHoursStart'),
        quietHoursEnd:
          patch.quietHoursEnd === undefined
            ? current.quietHoursEnd
            : validateOptionalHour(patch.quietHoursEnd, 'quietHoursEnd'),
        updatedAtMs: this.#now(),
      });
      const filePath = this.#filePath(entityId);
      await mkdir(dirname(filePath), { recursive: true });
      await atomicWriteFile(filePath, `${JSON.stringify(next, null, 2)}\n`);
      this.#cache.set(entityId, next);
      return next;
    });
  }

  async #readUnlocked(entityId: string): Promise<CompanionAutonomyConfig> {
    try {
      const text = await readFile(this.#filePath(entityId), 'utf8');
      return normalizeStoredConfig(JSON.parse(text));
    } catch {
      return DEFAULT_COMPANION_AUTONOMY;
    }
  }

  clearEntity(entityId: string): void {
    this.#cache.delete(entityId);
  }
}
