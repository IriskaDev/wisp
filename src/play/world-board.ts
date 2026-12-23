/**
 * 同世界共享持久化心愿板 / 计划板（`@wisp/play`，100% 游戏无关）。
 *
 * 与 `WorldNotesStore`（单实体功能备忘）的区别：
 *   - `WorldBoardStore` 按 `(pluginId, worldKey)` 落盘在全局共享目录下：
 *     `<dataDir>/play/world-boards/<pluginId>/<worldKey>.json`；
 *   - 同一世界内的所有在线伙伴共同读写同一份心愿/计划板，支持跨重启保留；
 *   - 空板时 `renderCachedSummary` 返回 `null`（零 token 占用）。
 */

import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { atomicWriteFile } from '../kernel/fsutil.js';
import { estimateApproxTokens, truncateToApproxTokens } from '../kernel/token-meter.js';

export const WORLD_BOARD_SCHEMA_VERSION = 1;
export const MAX_WORLD_BOARD_ACTIVE_ITEMS = 30;
export const MAX_WORLD_BOARD_DONE_ITEMS = 12;
export const MAX_WORLD_BOARD_ENV_TOKENS = 220;
export const WORLD_BOARD_TITLE_MAX_CHARS = 80;
export const WORLD_BOARD_NOTE_MAX_CHARS = 200;
export const WORLD_BOARD_MILESTONE_MAX_CHARS = 80;
export const MAX_WORLD_BOARD_PROJECT_HINT_TOKENS = 110;
export const MAX_WORLD_BOARD_FULL_LIST_TOKENS = 2400;

const SAFE_SEGMENT_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const CONTROL_AND_BIDI_GLOBAL_RE =
  /[\r\n\u0085\u2028\u2029\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]+/g;

export type WorldBoardItemStatus = 'open' | 'in_progress' | 'done';
export type WorldBoardItemSource = 'player' | 'companion';
export type WorldBoardItemKind = 'wish' | 'project';

export interface WorldBoardMilestone {
  readonly id: string;
  readonly label: string;
  readonly done: boolean;
  readonly completedByName?: string;
  readonly completedAtMs?: number;
}

export interface WorldBoardItem {
  readonly id: string;
  readonly title: string;
  readonly note?: string;
  readonly kind?: WorldBoardItemKind;
  readonly milestones?: readonly WorldBoardMilestone[];
  readonly status: WorldBoardItemStatus;
  readonly source: WorldBoardItemSource;
  readonly createdByEntityId: string;
  readonly createdByName: string;
  readonly claimedByEntityId?: string;
  readonly claimedByName?: string;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly completedAtMs?: number;
}

interface WorldBoardDoc {
  readonly schemaVersion: 1;
  readonly pluginId: string;
  readonly worldKey: string;
  readonly nextSeq: number;
  readonly items: readonly WorldBoardItem[];
}

export interface WorldBoardStoreOptions {
  readonly dataDir: string;
  readonly now?: () => number;
}

export type WorldBoardMutationResult =
  | {
      readonly ok: true;
      readonly item: WorldBoardItem;
      readonly deduplicated?: boolean;
      readonly allMilestonesDone?: boolean;
    }
  | {
      readonly ok: false;
      readonly reason:
        | 'bad-args'
        | 'not-found'
        | 'already-done'
        | 'board-full'
        | 'milestone-not-found';
      readonly detail: string;
    };

class KeyedLock {
  readonly #tails = new Map<string, Promise<unknown>>();

  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.#tails.get(key) ?? Promise.resolve();
    const start = prev.catch(() => undefined);
    const done = start.then(fn);
    const tail = done.catch(() => undefined);
    this.#tails.set(key, tail);
    try {
      return await done;
    } finally {
      if (this.#tails.get(key) === tail) {
        this.#tails.delete(key);
      }
    }
  }
}

function assertSafeSegment(value: string, field: string): string {
  if (typeof value !== 'string' || !SAFE_SEGMENT_RE.test(value) || value === '.' || value === '..') {
    throw new Error(`WorldBoardStore: 非法 ${field}`);
  }
  return value;
}

function boardScopeKey(pluginId: string, worldKey: string): string {
  return `${pluginId}\u0000${worldKey}`;
}

function clipCodePoints(text: string, max: number): string {
  const points = [...text];
  return points.length <= max ? text : points.slice(0, max).join('');
}

function sanitizeSingleLine(raw: unknown, maxChars: number): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.replace(CONTROL_AND_BIDI_GLOBAL_RE, ' ').trim();
  if (cleaned === '') return '';
  return clipCodePoints(cleaned, maxChars).trimEnd();
}

function normalizeItemKind(item: Pick<WorldBoardItem, 'kind'>): WorldBoardItemKind {
  return item.kind === 'project' ? 'project' : 'wish';
}

function buildInitialMilestones(raw?: readonly string[]): WorldBoardMilestone[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const milestones: WorldBoardMilestone[] = [];
  for (const entry of raw) {
    const label = sanitizeSingleLine(entry, WORLD_BOARD_MILESTONE_MAX_CHARS);
    if (label === '') continue;
    const norm = label.toLowerCase();
    if (seen.has(norm)) continue;
    seen.add(norm);
    milestones.push({
      id: `m${String(milestones.length + 1)}`,
      label,
      done: false,
    });
  }
  return milestones;
}

function nextMilestoneId(existing: readonly WorldBoardMilestone[]): string {
  let maxSeq = 0;
  for (const m of existing) {
    const match = /^m(\d+)$/i.exec(m.id);
    if (match !== null) {
      const n = Number.parseInt(match[1]!, 10);
      if (Number.isFinite(n) && n > maxSeq) maxSeq = n;
    }
  }
  return `m${String(maxSeq + 1)}`;
}

function emptyDoc(pluginId: string, worldKey: string): WorldBoardDoc {
  return {
    schemaVersion: WORLD_BOARD_SCHEMA_VERSION,
    pluginId,
    worldKey,
    nextSeq: 1,
    items: [],
  };
}

function pruneDoneItems(items: readonly WorldBoardItem[]): WorldBoardItem[] {
  const active: WorldBoardItem[] = [];
  const done: WorldBoardItem[] = [];
  for (const item of items) {
    if (item.status === 'done') done.push(item);
    else active.push(item);
  }
  done.sort((a, b) => (b.completedAtMs ?? b.updatedAtMs) - (a.completedAtMs ?? a.updatedAtMs));
  return [...active, ...done.slice(0, MAX_WORLD_BOARD_DONE_ITEMS)];
}

export class WorldBoardStore {
  readonly #dataDir: string;
  readonly #now: () => number;
  readonly #lock = new KeyedLock();
  readonly #cache = new Map<string, WorldBoardDoc>();

  constructor(options: WorldBoardStoreOptions) {
    this.#dataDir = options.dataDir;
    this.#now = options.now ?? (() => Date.now());
  }

  #filePath(pluginId: string, worldKey: string): string {
    const p = assertSafeSegment(pluginId, 'pluginId');
    const w = assertSafeSegment(worldKey, 'worldKey');
    return join(this.#dataDir, 'play', 'world-boards', p, `${w}.json`);
  }

  async #readDocFromDisk(pluginId: string, worldKey: string): Promise<WorldBoardDoc> {
    const filePath = this.#filePath(pluginId, worldKey);
    let raw: string;
    try {
      raw = await readFile(filePath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return emptyDoc(pluginId, worldKey);
      }
      return emptyDoc(pluginId, worldKey);
    }
    try {
      const parsed = JSON.parse(raw) as Partial<WorldBoardDoc>;
      if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.items)) {
        return emptyDoc(pluginId, worldKey);
      }
      const nextSeq =
        typeof parsed.nextSeq === 'number' && Number.isFinite(parsed.nextSeq) && parsed.nextSeq >= 1
          ? Math.floor(parsed.nextSeq)
          : parsed.items.length + 1;
      const items: WorldBoardItem[] = [];
      for (const entry of parsed.items) {
        if (entry === null || typeof entry !== 'object') continue;
        const id = sanitizeSingleLine(entry.id, 24);
        const title = sanitizeSingleLine(entry.title, WORLD_BOARD_TITLE_MAX_CHARS);
        if (id === '' || title === '') continue;
        const status: WorldBoardItemStatus =
          entry.status === 'in_progress' || entry.status === 'done' ? entry.status : 'open';
        const source: WorldBoardItemSource = entry.source === 'player' ? 'player' : 'companion';
        const note = sanitizeSingleLine(entry.note, WORLD_BOARD_NOTE_MAX_CHARS);
        const createdByEntityId = sanitizeSingleLine(entry.createdByEntityId, 64) || 'unknown';
        const createdByName = sanitizeSingleLine(entry.createdByName, 64) || createdByEntityId;
        const claimedByEntityId = sanitizeSingleLine(entry.claimedByEntityId, 64);
        const claimedByName = sanitizeSingleLine(entry.claimedByName, 64);
        const createdAtMs =
          typeof entry.createdAtMs === 'number' && Number.isFinite(entry.createdAtMs)
            ? entry.createdAtMs
            : 0;
        const updatedAtMs =
          typeof entry.updatedAtMs === 'number' && Number.isFinite(entry.updatedAtMs)
            ? entry.updatedAtMs
            : createdAtMs;
        const completedAtMs =
          typeof entry.completedAtMs === 'number' && Number.isFinite(entry.completedAtMs)
            ? entry.completedAtMs
            : undefined;
        let parsedMilestones: WorldBoardMilestone[] | undefined;
        if (Array.isArray(entry.milestones)) {
          const seenIds = new Set<string>();
          const ms: WorldBoardMilestone[] = [];
          for (const rawM of entry.milestones) {
            if (rawM === null || typeof rawM !== 'object') continue;
            const mObj = rawM as Partial<WorldBoardMilestone>;
            const mId = sanitizeSingleLine(mObj.id, 16);
            const mLabel = sanitizeSingleLine(mObj.label, WORLD_BOARD_MILESTONE_MAX_CHARS);
            if (mId === '' || mLabel === '') continue;
            const mIdKey = mId.toLowerCase();
            if (seenIds.has(mIdKey)) continue;
            seenIds.add(mIdKey);
            const mDone = mObj.done === true;
            const mCompletedByName = sanitizeSingleLine(mObj.completedByName, 64);
            const mCompletedAtMs =
              typeof mObj.completedAtMs === 'number' && Number.isFinite(mObj.completedAtMs)
                ? mObj.completedAtMs
                : undefined;
            ms.push({
              id: mId,
              label: mLabel,
              done: mDone,
              ...(mDone && mCompletedByName !== '' ? { completedByName: mCompletedByName } : {}),
              ...(mDone && mCompletedAtMs !== undefined ? { completedAtMs: mCompletedAtMs } : {}),
            });
          }
          parsedMilestones = ms;
        }
        const entryKind: WorldBoardItemKind =
          entry.kind === 'project' ||
          (entry.kind !== 'wish' && (parsedMilestones?.length ?? 0) > 0)
            ? 'project'
            : 'wish';
        items.push({
          id,
          title,
          ...(note !== '' ? { note } : {}),
          ...(entryKind === 'project' ? { kind: 'project' as const } : {}),
          ...(parsedMilestones !== undefined ? { milestones: parsedMilestones } : {}),
          status,
          source,
          createdByEntityId,
          createdByName,
          ...(status !== 'open' && claimedByEntityId !== ''
            ? {
                claimedByEntityId,
                claimedByName: claimedByName || claimedByEntityId,
              }
            : {}),
          createdAtMs,
          updatedAtMs,
          ...(completedAtMs !== undefined ? { completedAtMs } : {}),
        });
      }
      return {
        schemaVersion: WORLD_BOARD_SCHEMA_VERSION,
        pluginId,
        worldKey,
        nextSeq,
        items: pruneDoneItems(items),
      };
    } catch {
      return emptyDoc(pluginId, worldKey);
    }
  }

  async #writeDoc(doc: WorldBoardDoc): Promise<void> {
    const filePath = this.#filePath(doc.pluginId, doc.worldKey);
    await mkdir(dirname(filePath), { recursive: true });
    await atomicWriteFile(filePath, `${JSON.stringify(doc, null, 2)}\n`);
    this.#cache.set(boardScopeKey(doc.pluginId, doc.worldKey), doc);
  }

  /** 预加载指定世界的共享心愿板到内存缓存（用于同步动态上下文渲染）。 */
  async preload(pluginId: string, worldKey: string): Promise<readonly WorldBoardItem[]> {
    const key = boardScopeKey(
      assertSafeSegment(pluginId, 'pluginId'),
      assertSafeSegment(worldKey, 'worldKey'),
    );
    return await this.#lock.run(key, async () => {
      const doc = await this.#readDocFromDisk(pluginId, worldKey);
      this.#cache.set(key, doc);
      return doc.items;
    });
  }

  /** 判断指定世界是否已加载进缓存。 */
  hasCached(pluginId: string, worldKey: string): boolean {
    return this.#cache.has(boardScopeKey(pluginId, worldKey));
  }

  /** 列出最新条目（从磁盘同步读取并刷新缓存）。 */
  async list(pluginId: string, worldKey: string): Promise<readonly WorldBoardItem[]> {
    return await this.preload(pluginId, worldKey);
  }

  /** 新增心愿/计划条目；同标题未完成条目自动去重并返回已有条目。 */
  async add(
    pluginId: string,
    worldKey: string,
    input: {
      readonly title: string;
      readonly note?: string;
      readonly kind?: WorldBoardItemKind;
      readonly milestones?: readonly string[];
      readonly source?: WorldBoardItemSource;
      readonly entityId: string;
      readonly entityName: string;
      readonly claim?: boolean;
    },
  ): Promise<WorldBoardMutationResult> {
    const key = boardScopeKey(
      assertSafeSegment(pluginId, 'pluginId'),
      assertSafeSegment(worldKey, 'worldKey'),
    );
    const title = sanitizeSingleLine(input.title, WORLD_BOARD_TITLE_MAX_CHARS);
    if (title === '') {
      return { ok: false, reason: 'bad-args', detail: 'title 不能为空' };
    }
    const note = sanitizeSingleLine(input.note, WORLD_BOARD_NOTE_MAX_CHARS);
    const source: WorldBoardItemSource = input.source === 'player' ? 'player' : 'companion';
    const entityId = sanitizeSingleLine(input.entityId, 64) || 'unknown';
    const entityName = sanitizeSingleLine(input.entityName, 64) || entityId;
    const parsedMilestones = Array.isArray(input.milestones)
      ? buildInitialMilestones(input.milestones)
      : undefined;
    const effectiveKind: WorldBoardItemKind =
      input.kind === 'project' || (input.kind !== 'wish' && (parsedMilestones?.length ?? 0) > 0)
        ? 'project'
        : 'wish';

    return await this.#lock.run(key, async () => {
      const doc = await this.#readDocFromDisk(pluginId, worldKey);
      const normTitle = title.toLowerCase();
      const dup = doc.items.find(
        (it) => it.status !== 'done' && it.title.trim().toLowerCase() === normTitle,
      );
      if (dup !== undefined) {
        this.#cache.set(key, doc);
        return { ok: true, item: dup, deduplicated: true };
      }

      const activeCount = doc.items.filter((it) => it.status !== 'done').length;
      if (activeCount >= MAX_WORLD_BOARD_ACTIVE_ITEMS) {
        return {
          ok: false,
          reason: 'board-full',
          detail: `当前世界共享心愿板活跃条目已达 ${String(MAX_WORLD_BOARD_ACTIVE_ITEMS)} 条上限，请先 complete 或 remove 旧项`,
        };
      }

      const nowMs = this.#now();
      const id = `p${String(doc.nextSeq)}`;
      const item: WorldBoardItem = {
        id,
        title,
        ...(note !== '' ? { note } : {}),
        ...(effectiveKind === 'project'
          ? { kind: 'project' as const, milestones: parsedMilestones ?? [] }
          : {}),
        status: input.claim === true ? 'in_progress' : 'open',
        source,
        createdByEntityId: entityId,
        createdByName: entityName,
        ...(input.claim === true
          ? { claimedByEntityId: entityId, claimedByName: entityName }
          : {}),
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      };
      const nextDoc: WorldBoardDoc = {
        schemaVersion: WORLD_BOARD_SCHEMA_VERSION,
        pluginId,
        worldKey,
        nextSeq: doc.nextSeq + 1,
        items: pruneDoneItems([...doc.items, item]),
      };
      await this.#writeDoc(nextDoc);
      return { ok: true, item };
    });
  }

  /** 认领指定条目开始推进。 */
  async claim(
    pluginId: string,
    worldKey: string,
    input: {
      readonly id: string;
      readonly entityId: string;
      readonly entityName: string;
      readonly note?: string;
    },
  ): Promise<WorldBoardMutationResult> {
    const key = boardScopeKey(
      assertSafeSegment(pluginId, 'pluginId'),
      assertSafeSegment(worldKey, 'worldKey'),
    );
    const id = sanitizeSingleLine(input.id, 24);
    if (id === '') return { ok: false, reason: 'bad-args', detail: 'id 不能为空' };
    const entityId = sanitizeSingleLine(input.entityId, 64) || 'unknown';
    const entityName = sanitizeSingleLine(input.entityName, 64) || entityId;
    const note = sanitizeSingleLine(input.note, WORLD_BOARD_NOTE_MAX_CHARS);

    return await this.#lock.run(key, async () => {
      const doc = await this.#readDocFromDisk(pluginId, worldKey);
      const idx = doc.items.findIndex((it) => it.id === id);
      if (idx < 0) return { ok: false, reason: 'not-found', detail: `未找到心愿板条目 ${id}` };
      const existing = doc.items[idx]!;
      if (existing.status === 'done') {
        return { ok: false, reason: 'already-done', detail: `条目 ${id} 已完成` };
      }
      const updated: WorldBoardItem = {
        ...existing,
        ...(note !== '' ? { note } : {}),
        status: 'in_progress',
        claimedByEntityId: entityId,
        claimedByName: entityName,
        updatedAtMs: this.#now(),
      };
      const nextItems = [...doc.items];
      nextItems[idx] = updated;
      await this.#writeDoc({ ...doc, items: nextItems });
      return { ok: true, item: updated };
    });
  }

  /** 释放已认领条目回到 open。 */
  async unclaim(
    pluginId: string,
    worldKey: string,
    input: { readonly id: string; readonly note?: string },
  ): Promise<WorldBoardMutationResult> {
    const key = boardScopeKey(
      assertSafeSegment(pluginId, 'pluginId'),
      assertSafeSegment(worldKey, 'worldKey'),
    );
    const id = sanitizeSingleLine(input.id, 24);
    if (id === '') return { ok: false, reason: 'bad-args', detail: 'id 不能为空' };
    const note = sanitizeSingleLine(input.note, WORLD_BOARD_NOTE_MAX_CHARS);

    return await this.#lock.run(key, async () => {
      const doc = await this.#readDocFromDisk(pluginId, worldKey);
      const idx = doc.items.findIndex((it) => it.id === id);
      if (idx < 0) return { ok: false, reason: 'not-found', detail: `未找到心愿板条目 ${id}` };
      const existing = doc.items[idx]!;
      if (existing.status === 'done') {
        return { ok: false, reason: 'already-done', detail: `条目 ${id} 已完成` };
      }
      const updated: WorldBoardItem = {
        id: existing.id,
        title: existing.title,
        ...(note !== '' ? { note } : existing.note !== undefined ? { note: existing.note } : {}),
        ...(existing.kind !== undefined ? { kind: existing.kind } : {}),
        ...(existing.milestones !== undefined ? { milestones: existing.milestones } : {}),
        status: 'open',
        source: existing.source,
        createdByEntityId: existing.createdByEntityId,
        createdByName: existing.createdByName,
        createdAtMs: existing.createdAtMs,
        updatedAtMs: this.#now(),
      };
      const nextItems = [...doc.items];
      nextItems[idx] = updated;
      await this.#writeDoc({ ...doc, items: nextItems });
      return { ok: true, item: updated };
    });
  }

  /** 标记指定条目已完成。 */
  async complete(
    pluginId: string,
    worldKey: string,
    input: {
      readonly id: string;
      readonly entityId?: string;
      readonly entityName?: string;
      readonly note?: string;
    },
  ): Promise<WorldBoardMutationResult> {
    const key = boardScopeKey(
      assertSafeSegment(pluginId, 'pluginId'),
      assertSafeSegment(worldKey, 'worldKey'),
    );
    const id = sanitizeSingleLine(input.id, 24);
    if (id === '') return { ok: false, reason: 'bad-args', detail: 'id 不能为空' };
    const note = sanitizeSingleLine(input.note, WORLD_BOARD_NOTE_MAX_CHARS);
    const completerId = sanitizeSingleLine(input.entityId, 64);
    const completerName = sanitizeSingleLine(input.entityName, 64);

    return await this.#lock.run(key, async () => {
      const doc = await this.#readDocFromDisk(pluginId, worldKey);
      const idx = doc.items.findIndex((it) => it.id === id);
      if (idx < 0) return { ok: false, reason: 'not-found', detail: `未找到心愿板条目 ${id}` };
      const existing = doc.items[idx]!;
      const nowMs = this.#now();
      const updated: WorldBoardItem = {
        ...existing,
        ...(note !== '' ? { note } : {}),
        status: 'done',
        ...(completerId !== ''
          ? { claimedByEntityId: completerId, claimedByName: completerName || completerId }
          : {}),
        updatedAtMs: nowMs,
        completedAtMs: nowMs,
      };
      const nextItems = [...doc.items];
      nextItems[idx] = updated;
      await this.#writeDoc({ ...doc, items: pruneDoneItems(nextItems) });
      return { ok: true, item: updated };
    });
  }

  /** 移除指定条目。 */
  async remove(
    pluginId: string,
    worldKey: string,
    input: { readonly id: string },
  ): Promise<WorldBoardMutationResult> {
    const key = boardScopeKey(
      assertSafeSegment(pluginId, 'pluginId'),
      assertSafeSegment(worldKey, 'worldKey'),
    );
    const id = sanitizeSingleLine(input.id, 24);
    if (id === '') return { ok: false, reason: 'bad-args', detail: 'id 不能为空' };

    return await this.#lock.run(key, async () => {
      const doc = await this.#readDocFromDisk(pluginId, worldKey);
      const idx = doc.items.findIndex((it) => it.id === id);
      if (idx < 0) return { ok: false, reason: 'not-found', detail: `未找到心愿板条目 ${id}` };
      const removed = doc.items[idx]!;
      const nextItems = doc.items.filter((it) => it.id !== id);
      await this.#writeDoc({ ...doc, items: nextItems });
      return { ok: true, item: removed };
    });
  }

  /** 为指定远期企划追加一个阶段里程碑（若原为心愿项则自动升级为企划）。 */
  async addMilestone(
    pluginId: string,
    worldKey: string,
    input: { readonly id: string; readonly label: string },
  ): Promise<WorldBoardMutationResult> {
    const key = boardScopeKey(
      assertSafeSegment(pluginId, 'pluginId'),
      assertSafeSegment(worldKey, 'worldKey'),
    );
    const id = sanitizeSingleLine(input.id, 24);
    const label = sanitizeSingleLine(input.label, WORLD_BOARD_MILESTONE_MAX_CHARS);
    if (id === '') return { ok: false, reason: 'bad-args', detail: 'id 不能为空' };
    if (label === '') return { ok: false, reason: 'bad-args', detail: 'milestoneLabel 不能为空' };

    return await this.#lock.run(key, async () => {
      const doc = await this.#readDocFromDisk(pluginId, worldKey);
      const idx = doc.items.findIndex((it) => it.id === id);
      if (idx < 0) return { ok: false, reason: 'not-found', detail: `未找到心愿板条目 ${id}` };
      const existing = doc.items[idx]!;
      if (existing.status === 'done') {
        return { ok: false, reason: 'already-done', detail: `条目 ${id} 已完成` };
      }
      const existingMilestones = existing.milestones ?? [];
      const newMilestone: WorldBoardMilestone = {
        id: nextMilestoneId(existingMilestones),
        label,
        done: false,
      };
      const updated: WorldBoardItem = {
        ...existing,
        kind: 'project',
        milestones: [...existingMilestones, newMilestone],
        updatedAtMs: this.#now(),
      };
      const nextItems = [...doc.items];
      nextItems[idx] = updated;
      await this.#writeDoc({ ...doc, items: nextItems });
      return { ok: true, item: updated };
    });
  }

  /** 将指定远期企划的某项里程碑标记为已完成。 */
  async completeMilestone(
    pluginId: string,
    worldKey: string,
    input: { readonly id: string; readonly milestoneId: string; readonly entityName?: string },
  ): Promise<WorldBoardMutationResult> {
    const key = boardScopeKey(
      assertSafeSegment(pluginId, 'pluginId'),
      assertSafeSegment(worldKey, 'worldKey'),
    );
    const id = sanitizeSingleLine(input.id, 24);
    const milestoneId = sanitizeSingleLine(input.milestoneId, 16);
    const entityName = sanitizeSingleLine(input.entityName, 64);
    if (id === '') return { ok: false, reason: 'bad-args', detail: 'id 不能为空' };
    if (milestoneId === '') return { ok: false, reason: 'bad-args', detail: 'milestoneId 不能为空' };

    return await this.#lock.run(key, async () => {
      const doc = await this.#readDocFromDisk(pluginId, worldKey);
      const idx = doc.items.findIndex((it) => it.id === id);
      if (idx < 0) return { ok: false, reason: 'not-found', detail: `未找到心愿板条目 ${id}` };
      const existing = doc.items[idx]!;
      if (existing.status === 'done') {
        return { ok: false, reason: 'already-done', detail: `条目 ${id} 已完成` };
      }
      const existingMilestones = existing.milestones ?? [];
      const mNorm = milestoneId.toLowerCase();
      const mIdx = existingMilestones.findIndex((m) => m.id.toLowerCase() === mNorm);
      if (mIdx < 0) {
        return { ok: false, reason: 'milestone-not-found', detail: `未找到里程碑 ${milestoneId}` };
      }
      const nowMs = this.#now();
      const target = existingMilestones[mIdx]!;
      const nextMilestones = [...existingMilestones];
      nextMilestones[mIdx] = target.done
        ? target
        : {
            ...target,
            done: true,
            ...(entityName !== '' ? { completedByName: entityName } : {}),
            completedAtMs: nowMs,
          };
      const allMilestonesDone =
        nextMilestones.length > 0 && nextMilestones.every((m) => m.done);
      const updated: WorldBoardItem = {
        ...existing,
        kind: 'project',
        milestones: nextMilestones,
        updatedAtMs: nowMs,
      };
      const nextItems = [...doc.items];
      nextItems[idx] = updated;
      await this.#writeDoc({ ...doc, items: nextItems });
      return { ok: true, item: updated, allMilestonesDone };
    });
  }

  /** 移除指定远期企划的某项里程碑。 */
  async removeMilestone(
    pluginId: string,
    worldKey: string,
    input: { readonly id: string; readonly milestoneId: string },
  ): Promise<WorldBoardMutationResult> {
    const key = boardScopeKey(
      assertSafeSegment(pluginId, 'pluginId'),
      assertSafeSegment(worldKey, 'worldKey'),
    );
    const id = sanitizeSingleLine(input.id, 24);
    const milestoneId = sanitizeSingleLine(input.milestoneId, 16);
    if (id === '') return { ok: false, reason: 'bad-args', detail: 'id 不能为空' };
    if (milestoneId === '') return { ok: false, reason: 'bad-args', detail: 'milestoneId 不能为空' };

    return await this.#lock.run(key, async () => {
      const doc = await this.#readDocFromDisk(pluginId, worldKey);
      const idx = doc.items.findIndex((it) => it.id === id);
      if (idx < 0) return { ok: false, reason: 'not-found', detail: `未找到心愿板条目 ${id}` };
      const existing = doc.items[idx]!;
      if (existing.status === 'done') {
        return { ok: false, reason: 'already-done', detail: `条目 ${id} 已完成` };
      }
      const existingMilestones = existing.milestones ?? [];
      const mNorm = milestoneId.toLowerCase();
      const mIdx = existingMilestones.findIndex((m) => m.id.toLowerCase() === mNorm);
      if (mIdx < 0) {
        return { ok: false, reason: 'milestone-not-found', detail: `未找到里程碑 ${milestoneId}` };
      }
      const nextMilestones = existingMilestones.filter((_, i) => i !== mIdx);
      const updated: WorldBoardItem = {
        ...existing,
        milestones: nextMilestones,
        updatedAtMs: this.#now(),
      };
      const nextItems = [...doc.items];
      nextItems[idx] = updated;
      await this.#writeDoc({ ...doc, items: nextItems });
      return { ok: true, item: updated };
    });
  }

  /**
   * 同步渲染供 `play-world-board` 注入的紧凑摘要（仅展示日常心愿项，远期企划静默留底不刷屏）。
   */
  renderCachedSummary(pluginId: string, worldKey: string): string | null {
    const doc = this.#cache.get(boardScopeKey(pluginId, worldKey));
    if (doc === undefined || doc.items.length === 0) return null;

    const wishes = doc.items.filter(
      (it) => it.status !== 'done' && normalizeItemKind(it) === 'wish',
    );
    const inProgress = wishes.filter((it) => it.status === 'in_progress');
    const openPlayer = wishes.filter((it) => it.status === 'open' && it.source === 'player');
    const openCompanion = wishes.filter((it) => it.status === 'open' && it.source !== 'player');
    const done = doc.items
      .filter((it) => it.status === 'done')
      .sort((a, b) => (b.completedAtMs ?? b.updatedAtMs) - (a.completedAtMs ?? a.updatedAtMs));

    const activeOrdered = [...inProgress, ...openPlayer, ...openCompanion];
    if (activeOrdered.length === 0 && done.length === 0) return null;

    const lines: string[] = [
      '[同世界共享心愿板]（跨重启持久化，同世界伙伴共享；可用 play_world_board 添项/认领/完成/移除）',
    ];
    for (const it of activeOrdered.slice(0, 6)) {
      const notePart = it.note !== undefined && it.note !== '' ? `（${it.note}）` : '';
      if (it.status === 'in_progress') {
        const who = it.claimedByName || it.createdByName;
        lines.push(`- [进行中 · 认领:${who}] #${it.id} ${it.title}${notePart}`);
      } else {
        const tag = it.source === 'player' ? '主人提议' : '伙伴点子';
        lines.push(`- [待办 · ${tag}] #${it.id} ${it.title}${notePart}`);
      }
    }
    if (activeOrdered.length > 6) {
      lines.push(`（另有 ${String(activeOrdered.length - 6)} 条待办，调 play_world_board({ op: "list" }) 查看全部）`);
    }
    if (done.length > 0) {
      const doneTitles = done
        .slice(0, 3)
        .map((it) => it.title)
        .join('、');
      lines.push(`（近期已完成：${doneTitles}）`);
    }

    const rendered = lines.join('\n');
    if (estimateApproxTokens(rendered) <= MAX_WORLD_BOARD_ENV_TOKENS) {
      return rendered;
    }
    return truncateToApproxTokens(rendered, MAX_WORLD_BOARD_ENV_TOKENS);
  }

  /**
   * 仅在空闲 / 目标为空的自发巡检时刻轻声提示最多 2 项活跃远期企划及下一前置里程碑。
   */
  renderIdleProjectHint(pluginId: string, worldKey: string): string | null {
    const doc = this.#cache.get(boardScopeKey(pluginId, worldKey));
    if (doc === undefined || doc.items.length === 0) return null;

    const activeProjects = doc.items.filter(
      (it) => it.status !== 'done' && normalizeItemKind(it) === 'project',
    );
    if (activeProjects.length === 0) return null;

    const inProgress = activeProjects.filter((it) => it.status === 'in_progress');
    const openPlayer = activeProjects.filter((it) => it.status === 'open' && it.source === 'player');
    const openCompanion = activeProjects.filter(
      (it) => it.status === 'open' && it.source !== 'player',
    );
    const ordered = [...inProgress, ...openPlayer, ...openCompanion].slice(0, 2);

    const lines: string[] = [];
    for (const it of ordered) {
      const ms = it.milestones ?? [];
      const total = ms.length;
      const doneCount = ms.filter((m) => m.done).length;
      const nextOpen = ms.find((m) => !m.done);
      if (total === 0) {
        lines.push(
          `远期企划 #${it.id}「${it.title}」（尚无拆分里程碑，想慢慢推进时可用 play_world_board(op="milestone_add") 拆几步）`,
        );
      } else if (nextOpen !== undefined) {
        lines.push(
          `远期企划 #${it.id}「${it.title}」（进度 ${String(doneCount)}/${String(total)}，下一前置：${nextOpen.id} ${nextOpen.label}；不用急着赶，顺路或有兴致时再推进）`,
        );
      } else {
        lines.push(
          `远期企划 #${it.id}「${it.title}」（前置里程碑 ${String(doneCount)}/${String(total)} 已全部就绪！有兴致时随时可以独自尝试或约上同伴/用户一起挑战，完成后 complete 勾销）`,
        );
      }
    }

    const rendered = lines.join('\n');
    if (estimateApproxTokens(rendered) <= MAX_WORLD_BOARD_PROJECT_HINT_TOKENS) {
      return rendered;
    }
    return truncateToApproxTokens(rendered, MAX_WORLD_BOARD_PROJECT_HINT_TOKENS);
  }

  /**
   * 供 `play_world_board` 工具返回值使用的完整清单视图（含心愿项与远期企划里程碑明细）。
   */
  renderFullListSummary(pluginId: string, worldKey: string): string | null {
    const doc = this.#cache.get(boardScopeKey(pluginId, worldKey));
    if (doc === undefined || doc.items.length === 0) return null;

    const wishes = doc.items.filter(
      (it) => it.status !== 'done' && normalizeItemKind(it) === 'wish',
    );
    const wishOrdered = [
      ...wishes.filter((it) => it.status === 'in_progress'),
      ...wishes.filter((it) => it.status === 'open' && it.source === 'player'),
      ...wishes.filter((it) => it.status === 'open' && it.source !== 'player'),
    ];
    const projects = doc.items.filter(
      (it) => it.status !== 'done' && normalizeItemKind(it) === 'project',
    );
    const projectOrdered = [
      ...projects.filter((it) => it.status === 'in_progress'),
      ...projects.filter((it) => it.status === 'open' && it.source === 'player'),
      ...projects.filter((it) => it.status === 'open' && it.source !== 'player'),
    ];
    const done = doc.items
      .filter((it) => it.status === 'done')
      .sort((a, b) => (b.completedAtMs ?? b.updatedAtMs) - (a.completedAtMs ?? a.updatedAtMs));

    if (wishOrdered.length === 0 && projectOrdered.length === 0 && done.length === 0) return null;

    const lines: string[] = [];
    if (wishOrdered.length > 0) {
      lines.push(
        '[同世界共享心愿板]（跨重启持久化，同世界伙伴共享；可用 play_world_board 添项/认领/完成/移除）',
      );
      for (const it of wishOrdered.slice(0, 15)) {
        const notePart = it.note !== undefined && it.note !== '' ? `（${it.note}）` : '';
        if (it.status === 'in_progress') {
          const who = it.claimedByName || it.createdByName;
          lines.push(`- [进行中 · 认领:${who}] #${it.id} ${it.title}${notePart}`);
        } else {
          const tag = it.source === 'player' ? '主人提议' : '伙伴点子';
          lines.push(`- [待办 · ${tag}] #${it.id} ${it.title}${notePart}`);
        }
      }
      if (wishOrdered.length > 15) {
        lines.push(`（另有 ${String(wishOrdered.length - 15)} 条待办未展开）`);
      }
    }

    if (projectOrdered.length > 0) {
      lines.push(
        '[远期企划]（平时静默留底不刷屏，闲时按里程碑推进；可用 milestone_add/milestone_done/milestone_remove 维护）',
      );
      for (const it of projectOrdered) {
        const ms = it.milestones ?? [];
        const total = ms.length;
        const doneCount = ms.filter((m) => m.done).length;
        const claimPart =
          it.status === 'in_progress'
            ? ` · 认领:${it.claimedByName || it.createdByName}`
            : '';
        const notePart = it.note !== undefined && it.note !== '' ? `（${it.note}）` : '';
        lines.push(
          `- [#${it.id}] ${it.title}（进度 ${String(doneCount)}/${String(total)}${claimPart}）${notePart}`,
        );
        for (const m of ms) {
          lines.push(`  - [${m.done ? 'x' : ' '}] ${m.id} ${m.label}`);
        }
      }
    }

    if (done.length > 0) {
      const doneTitles = done
        .slice(0, 3)
        .map((it) => it.title)
        .join('、');
      lines.push(`（近期已完成：${doneTitles}）`);
    }

    const rendered = lines.join('\n');
    if (estimateApproxTokens(rendered) <= MAX_WORLD_BOARD_FULL_LIST_TOKENS) {
      return rendered;
    }
    return truncateToApproxTokens(rendered, MAX_WORLD_BOARD_FULL_LIST_TOKENS);
  }
}
