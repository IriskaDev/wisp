/**
 * 伙伴「自定下次思考闹钟」持久化存储（100% 游戏无关）。
 *
 * 落盘路径：`<dataDir>/entities/<entityId>/self-schedule.json`
 * - 每位实体维护两个独立槽位：`desktop`（非游戏桌面自由态）与 `play`（在场游玩态）；
 * - 中间新消息/新事件不会取消已定闹钟，仅在到点触发、主动改写/取消、或主动离场（play）时清理；
 * - 支持跨重启续算（逾期在宽限窗内则启动后短延迟补唤，超宽限则清理交由巡检兜底）。
 */

import { randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { WispError } from '../kernel/errors.js';
import { atomicWriteFile, isPlainObject } from '../kernel/fsutil.js';
import { isUuid } from '../kernel/state.js';

export const SELF_SCHEDULE_SCHEMA_VERSION = 1;
export const SELF_SCHEDULE_PROMPT_MAX_CHARS = 300;
export const DESKTOP_SELF_SCHEDULE_OVERDUE_GRACE_MS = 2 * 3_600_000;
export const PLAY_SELF_SCHEDULE_OVERDUE_GRACE_MS = 600_000;
export const DEFAULT_PLAY_SELF_SCHEDULE_MIN_SEC = 15;
export const DEFAULT_PLAY_SELF_SCHEDULE_MAX_SEC = 600;

export type SelfScheduleScope = 'desktop' | 'play';

export interface SelfScheduleEntry {
  readonly id: string;
  readonly scope: SelfScheduleScope;
  readonly prompt: string;
  readonly createdAtMs: number;
  readonly fireAtMs: number;
  readonly delayMs: number;
  readonly pluginId?: string;
  readonly worldKey?: string;
}

interface SelfScheduleDoc {
  readonly schemaVersion: 1;
  readonly desktop: SelfScheduleEntry | null;
  readonly play: SelfScheduleEntry | null;
}

export interface SelfScheduleStoreOptions {
  readonly dataDir: string;
  readonly now?: () => number;
}

const CONTROL_AND_BIDI_GLOBAL_RE =
  /[\r\n\u0085\u2028\u2029\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]+/g;

function isEnoent(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { code?: unknown }).code === 'ENOENT'
  );
}

function clipCodePoints(text: string, max: number): string {
  const points = [...text];
  return points.length <= max ? text : points.slice(0, max).join('');
}

function sanitizePrompt(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.replace(CONTROL_AND_BIDI_GLOBAL_RE, ' ').trim();
  if (cleaned === '') return '';
  return clipCodePoints(cleaned, SELF_SCHEDULE_PROMPT_MAX_CHARS).trimEnd();
}

function sanitizeOptionalSegment(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.replace(CONTROL_AND_BIDI_GLOBAL_RE, '').trim();
  return cleaned !== '' ? cleaned.slice(0, 128) : undefined;
}

function emptyDoc(): SelfScheduleDoc {
  return {
    schemaVersion: SELF_SCHEDULE_SCHEMA_VERSION,
    desktop: null,
    play: null,
  };
}

function normalizeEntry(raw: unknown, expectedScope: SelfScheduleScope): SelfScheduleEntry | null {
  if (!isPlainObject(raw)) return null;
  const id = typeof raw['id'] === 'string' && raw['id'].trim() !== '' ? raw['id'].trim() : '';
  const prompt = sanitizePrompt(raw['prompt']);
  const createdAtMs = raw['createdAtMs'];
  const fireAtMs = raw['fireAtMs'];
  const delayMs = raw['delayMs'];
  if (
    id === '' ||
    prompt === '' ||
    typeof createdAtMs !== 'number' ||
    !Number.isFinite(createdAtMs) ||
    typeof fireAtMs !== 'number' ||
    !Number.isFinite(fireAtMs) ||
    typeof delayMs !== 'number' ||
    !Number.isFinite(delayMs) ||
    delayMs <= 0
  ) {
    return null;
  }
  const pluginId = sanitizeOptionalSegment(raw['pluginId']);
  const worldKey = sanitizeOptionalSegment(raw['worldKey']);
  return Object.freeze({
    id,
    scope: expectedScope,
    prompt,
    createdAtMs: Math.trunc(createdAtMs),
    fireAtMs: Math.trunc(fireAtMs),
    delayMs: Math.max(1, Math.trunc(delayMs)),
    ...(pluginId !== undefined ? { pluginId } : {}),
    ...(worldKey !== undefined ? { worldKey } : {}),
  });
}

function normalizeDoc(raw: unknown): SelfScheduleDoc {
  if (!isPlainObject(raw)) return emptyDoc();
  return {
    schemaVersion: SELF_SCHEDULE_SCHEMA_VERSION,
    desktop: normalizeEntry(raw['desktop'], 'desktop'),
    play: normalizeEntry(raw['play'], 'play'),
  };
}

export class SelfScheduleStore {
  readonly #dataDir: string;
  readonly #now: () => number;
  readonly #cache = new Map<string, SelfScheduleDoc>();
  readonly #locks = new Map<string, Promise<unknown>>();

  constructor(options: SelfScheduleStoreOptions) {
    this.#dataDir = options.dataDir;
    this.#now = options.now ?? (() => Date.now());
  }

  #filePath(entityId: string): string {
    return join(this.#dataDir, 'entities', entityId, 'self-schedule.json');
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

  async #readUnlocked(entityId: string): Promise<SelfScheduleDoc> {
    let text: string;
    try {
      text = await readFile(this.#filePath(entityId), 'utf8');
    } catch (err: unknown) {
      if (isEnoent(err)) return emptyDoc();
      return emptyDoc();
    }
    try {
      return normalizeDoc(JSON.parse(text));
    } catch {
      return emptyDoc();
    }
  }

  async #writeUnlocked(entityId: string, doc: SelfScheduleDoc): Promise<void> {
    const filePath = this.#filePath(entityId);
    await mkdir(dirname(filePath), { recursive: true });
    await atomicWriteFile(filePath, `${JSON.stringify(doc, null, 2)}\n`);
    this.#cache.set(entityId, doc);
  }

  async preload(entityId: string): Promise<void> {
    if (!isUuid(entityId)) return;
    await this.#runSerial(entityId, async () => {
      const doc = await this.#readUnlocked(entityId);
      this.#cache.set(entityId, doc);
    });
  }

  getCached(entityId: string, scope: SelfScheduleScope): SelfScheduleEntry | null {
    const doc = this.#cache.get(entityId);
    if (doc === undefined) return null;
    return doc[scope];
  }

  async get(entityId: string, scope: SelfScheduleScope): Promise<SelfScheduleEntry | null> {
    if (!isUuid(entityId)) {
      throw new WispError('INVALID_PARAMS', `entityId 非法：${String(entityId)}`);
    }
    return this.#runSerial(entityId, async () => {
      const doc = await this.#readUnlocked(entityId);
      this.#cache.set(entityId, doc);
      return doc[scope];
    });
  }

  async set(
    entityId: string,
    input: {
      readonly scope: SelfScheduleScope;
      readonly prompt: string;
      readonly delayMs: number;
      readonly pluginId?: string;
      readonly worldKey?: string;
    },
  ): Promise<SelfScheduleEntry> {
    if (!isUuid(entityId)) {
      throw new WispError('INVALID_PARAMS', `entityId 非法：${String(entityId)}`);
    }
    const prompt = sanitizePrompt(input.prompt);
    if (prompt === '') {
      throw new WispError('INVALID_PARAMS', 'prompt 不能为空');
    }
    if (typeof input.delayMs !== 'number' || !Number.isFinite(input.delayMs) || input.delayMs <= 0) {
      throw new WispError('INVALID_PARAMS', 'delayMs 必须为正数');
    }
    const delayMs = Math.max(1, Math.trunc(input.delayMs));
    const pluginId = sanitizeOptionalSegment(input.pluginId);
    const worldKey = sanitizeOptionalSegment(input.worldKey);

    return this.#runSerial(entityId, async () => {
      const current = this.#cache.get(entityId) ?? (await this.#readUnlocked(entityId));
      const createdAtMs = this.#now();
      const entry: SelfScheduleEntry = Object.freeze({
        id: randomUUID(),
        scope: input.scope,
        prompt,
        createdAtMs,
        fireAtMs: createdAtMs + delayMs,
        delayMs,
        ...(pluginId !== undefined ? { pluginId } : {}),
        ...(worldKey !== undefined ? { worldKey } : {}),
      });
      const next: SelfScheduleDoc = {
        schemaVersion: SELF_SCHEDULE_SCHEMA_VERSION,
        desktop: input.scope === 'desktop' ? entry : current.desktop,
        play: input.scope === 'play' ? entry : current.play,
      };
      await this.#writeUnlocked(entityId, next);
      return entry;
    });
  }

  async clear(entityId: string, scope: SelfScheduleScope): Promise<boolean> {
    if (!isUuid(entityId)) return false;
    return this.#runSerial(entityId, async () => {
      const current = this.#cache.get(entityId) ?? (await this.#readUnlocked(entityId));
      if (current[scope] === null) {
        this.#cache.set(entityId, current);
        return false;
      }
      const next: SelfScheduleDoc = {
        schemaVersion: SELF_SCHEDULE_SCHEMA_VERSION,
        desktop: scope === 'desktop' ? null : current.desktop,
        play: scope === 'play' ? null : current.play,
      };
      await this.#writeUnlocked(entityId, next);
      return true;
    });
  }

  async clearIfIdMatches(
    entityId: string,
    scope: SelfScheduleScope,
    id: string,
  ): Promise<boolean> {
    if (!isUuid(entityId) || id === '') return false;
    // 同步剔除命中 ID 的内存缓存，防止当拍 finally 立即重排时误把刚消费的闹钟当作逾期重燃
    const cached = this.#cache.get(entityId);
    if (cached !== undefined && cached[scope]?.id === id) {
      this.#cache.set(entityId, {
        schemaVersion: SELF_SCHEDULE_SCHEMA_VERSION,
        desktop: scope === 'desktop' ? null : cached.desktop,
        play: scope === 'play' ? null : cached.play,
      });
    }
    return this.#runSerial(entityId, async () => {
      const current = await this.#readUnlocked(entityId);
      const existing = current[scope];
      if (existing === null || existing.id !== id) {
        return false;
      }
      const next: SelfScheduleDoc = {
        schemaVersion: SELF_SCHEDULE_SCHEMA_VERSION,
        desktop: scope === 'desktop' ? null : current.desktop,
        play: scope === 'play' ? null : current.play,
      };
      const filePath = this.#filePath(entityId);
      await mkdir(dirname(filePath), { recursive: true });
      await atomicWriteFile(filePath, `${JSON.stringify(next, null, 2)}\n`);
      const latestCached = this.#cache.get(entityId);
      if (latestCached === undefined || latestCached[scope] === null || latestCached[scope]?.id === id) {
        this.#cache.set(entityId, next);
      }
      return true;
    });
  }

  clearEntity(entityId: string): void {
    this.#cache.delete(entityId);
  }
}
