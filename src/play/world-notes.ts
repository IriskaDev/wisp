/**
 * 世界功能记忆存储（companion-context-memory-design.md §4.5；Wave 2 三级按需索引 v2）。
 *
 * 物理隔离设计：
 *   - 仅保存游戏无关的功能型键值笔记（如据点/布局/进度备忘），完全隔离于伙伴的 memory.db；
 *   - 落盘路径：`<dataDir>/entities/<entityId>/play/world-notes/<saveKey>/<worldKey>.json`；
 *   - 支持 `v1 -> v2` 无缝读时迁移（自动补齐 `pinned` / `tags` 默认值并原子回写 v2）；
 *   - 废除 64 条强淘汰，提升防 DoS 上限至 `MAX_WORLD_NOTES = 2000`（超限优先保留 `pinned` 条目）；
 *   - 支持层次化 `/` 命名空间键（`<= 64` 字符）、Level 0 目录+置顶摘要（`<= 200` tokens）、
 *     Level 1 确定性筛选 `query()` 与 Level 2 精确读取 `get()`；
 *   - 串行锁 + 原子写（tmp + rename）+ 坏文件 fail-closed。
 */

import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import type { PlayWorldNoteEntry, PlayWorldNoteQueryFilter } from '@wisp/play-api';
import {
  PLAY_WORLD_NOTE_KEY_MAX_CHARS,
  PLAY_WORLD_NOTE_MAX_TAGS,
  PLAY_WORLD_NOTE_TAG_MAX_CHARS,
  PLAY_WORLD_NOTE_VALUE_MAX_CHARS,
} from '@wisp/play-api';
import { atomicWriteFile } from '../kernel/fsutil.js';
import { estimateApproxTokens, truncateToApproxTokens } from '../kernel/token-meter.js';
import { SAVE_KEY_RE } from './save-schema.js';

export const WORLD_NOTES_SCHEMA_VERSION = 2;
export const MAX_WORLD_NOTES = 2000;
export const MAX_WORLD_NOTE_VALUE_CHARS = PLAY_WORLD_NOTE_VALUE_MAX_CHARS;
export const MAX_WORLD_NOTE_KEY_CHARS = PLAY_WORLD_NOTE_KEY_MAX_CHARS;
export const MAX_WORLD_NOTES_ENV_TOKENS = 200;
export const MAX_WORLD_NOTE_INLINE_ITEMS = 4;
export const WORLD_NOTE_KEY_RE =
  /^(?=.{2,64}$)(?!.*\.\.)(?!(?:.*\/)?\.(?:\/|$))[a-z0-9_.-]+(?:\/[a-z0-9_.-]+)*$/;
export const WORLD_KEY_RE = /^[a-zA-Z0-9._-]{1,64}$/;

const CONTROL_AND_BIDI_RE =
  /[\r\n\u0085\u2028\u2029\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;

export type WorldNotesErrorCode =
  | 'WORLD_NOTES_BAD_ARG'
  | 'WORLD_NOTES_CORRUPT'
  | 'WORLD_NOTES_WRITE_FAILED';

export class WorldNotesError extends Error {
  readonly code: WorldNotesErrorCode;

  constructor(code: WorldNotesErrorCode, message: string) {
    super(message);
    this.name = 'WorldNotesError';
    this.code = code;
  }
}

export interface WorldNoteEntry extends PlayWorldNoteEntry {
  readonly key: string;
  readonly value: string;
  readonly updatedAt: string;
  readonly updatedAtMs: number;
  readonly pinned?: boolean;
  readonly tags?: readonly string[];
}

export interface WorldNoteUpsertOptions {
  readonly pinned?: boolean;
  readonly tags?: readonly string[];
}

export type WorldNoteQueryFilter = PlayWorldNoteQueryFilter;

export interface RenderWorldNotesOptions {
  readonly maxTokens?: number;
  readonly maxInlineItems?: number;
}

export interface WorldNotePatch {
  readonly key: string;
  readonly action: 'upsert' | 'remove';
  readonly value?: string | null;
  readonly pinned?: boolean;
  readonly tags?: readonly string[];
}

interface WorldNotesDoc {
  readonly schemaVersion: 2;
  readonly entityId: string;
  readonly saveKey: string;
  readonly worldKey: string;
  readonly notes: readonly WorldNoteEntry[];
}

export interface WorldNotesStoreOptions {
  readonly dataDir: string;
  readonly now?: () => number;
}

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

function assertSafeEntityId(entityId: string): void {
  if (typeof entityId !== 'string' || entityId.trim() === '') {
    throw new WorldNotesError('WORLD_NOTES_BAD_ARG', 'entityId 不能为空');
  }
  if (
    entityId === '.' ||
    entityId === '..' ||
    CONTROL_AND_BIDI_RE.test(entityId) ||
    entityId.includes('/') ||
    entityId.includes('\\') ||
    entityId.includes('..') ||
    entityId.includes('\0')
  ) {
    throw new WorldNotesError('WORLD_NOTES_BAD_ARG', `entityId 含非法字符：${entityId}`);
  }
}

function assertSaveKey(saveKey: string): void {
  if (typeof saveKey !== 'string' || !SAVE_KEY_RE.test(saveKey)) {
    throw new WorldNotesError('WORLD_NOTES_BAD_ARG', `saveKey 形式非法：${String(saveKey)}`);
  }
}

function assertWorldKey(worldKey: string): void {
  if (
    typeof worldKey !== 'string' ||
    !WORLD_KEY_RE.test(worldKey) ||
    worldKey === '.' ||
    worldKey === '..' ||
    worldKey.includes('..')
  ) {
    throw new WorldNotesError('WORLD_NOTES_BAD_ARG', `worldKey 形式非法：${String(worldKey)}`);
  }
}

function assertNoteKey(key: string): void {
  if (
    typeof key !== 'string' ||
    CONTROL_AND_BIDI_RE.test(key) ||
    key.startsWith('/') ||
    key.endsWith('/') ||
    key.includes('//') ||
    key.includes('..') ||
    !WORLD_NOTE_KEY_RE.test(key)
  ) {
    throw new WorldNotesError('WORLD_NOTES_BAD_ARG', `world note key 形式非法：${String(key)}`);
  }
}

function normalizeNoteValue(value: string): string {
  if (typeof value !== 'string') {
    throw new WorldNotesError('WORLD_NOTES_BAD_ARG', 'world note value 必须是字符串');
  }
  const normalized = value.replace(/\r?\n/g, ' ').trim();
  if (normalized === '') {
    throw new WorldNotesError('WORLD_NOTES_BAD_ARG', 'world note value 不能为空');
  }
  if (CONTROL_AND_BIDI_RE.test(normalized)) {
    throw new WorldNotesError('WORLD_NOTES_BAD_ARG', 'world note value 含非法控制字符');
  }
  if ([...normalized].length > MAX_WORLD_NOTE_VALUE_CHARS) {
    throw new WorldNotesError(
      'WORLD_NOTES_BAD_ARG',
      `world note value 超过 ${MAX_WORLD_NOTE_VALUE_CHARS} 字`,
    );
  }
  return normalized;
}

function normalizePinned(raw: unknown, code: WorldNotesErrorCode): boolean {
  if (raw === undefined) return false;
  if (typeof raw !== 'boolean') {
    throw new WorldNotesError(code, 'world note pinned 必须是布尔值');
  }
  return raw;
}

function normalizeTags(raw: unknown, code: WorldNotesErrorCode): readonly string[] {
  if (raw === undefined) return Object.freeze([]);
  if (!Array.isArray(raw)) {
    throw new WorldNotesError(code, 'world note tags 必须是数组');
  }
  if (raw.length > PLAY_WORLD_NOTE_MAX_TAGS) {
    throw new WorldNotesError(
      code,
      `world note tags 最多 ${String(PLAY_WORLD_NOTE_MAX_TAGS)} 个`,
    );
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') {
      throw new WorldNotesError(code, 'world note tag 必须是字符串');
    }
    const trimmed = item.trim();
    if (trimmed === '' || CONTROL_AND_BIDI_RE.test(trimmed)) {
      throw new WorldNotesError(code, `world note tag 格式非法：${String(item)}`);
    }
    if ([...trimmed].length > PLAY_WORLD_NOTE_TAG_MAX_CHARS) {
      throw new WorldNotesError(
        code,
        `world note tag 超过 ${String(PLAY_WORLD_NOTE_TAG_MAX_CHARS)} 字`,
      );
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return Object.freeze(out);
}

function freezeEntry(input: {
  readonly key: string;
  readonly value: string;
  readonly updatedAt: string;
  readonly updatedAtMs: number;
  readonly pinned: boolean;
  readonly tags: readonly string[];
}): WorldNoteEntry {
  return Object.freeze({
    key: input.key,
    value: input.value,
    updatedAt: input.updatedAt,
    updatedAtMs: input.updatedAtMs,
    ...(input.pinned ? { pinned: true } : {}),
    ...(input.tags.length > 0 ? { tags: Object.freeze([...input.tags]) } : {}),
  });
}

function isNotFound(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { code?: unknown }).code === 'ENOENT'
  );
}

interface ParsedDocResult {
  readonly migrated: boolean;
  readonly doc: WorldNotesDoc;
}

function parseDoc(
  raw: unknown,
  expected: { readonly entityId: string; readonly saveKey: string; readonly worldKey: string },
): ParsedDocResult {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new WorldNotesError('WORLD_NOTES_CORRUPT', 'world-notes 文件不是对象');
  }
  const obj = raw as Record<string, unknown>;
  const schemaVersion = obj['schemaVersion'];
  if (schemaVersion !== 1 && schemaVersion !== WORLD_NOTES_SCHEMA_VERSION) {
    throw new WorldNotesError(
      'WORLD_NOTES_CORRUPT',
      `不支持的 world-notes schemaVersion：${String(schemaVersion)}`,
    );
  }
  const migrated = schemaVersion === 1;
  if (
    obj['entityId'] !== expected.entityId ||
    obj['saveKey'] !== expected.saveKey ||
    obj['worldKey'] !== expected.worldKey
  ) {
    throw new WorldNotesError('WORLD_NOTES_CORRUPT', 'world-notes 归属元信息与路径不匹配');
  }
  const rawNotes = obj['notes'];
  if (!Array.isArray(rawNotes)) {
    throw new WorldNotesError('WORLD_NOTES_CORRUPT', 'world-notes.notes 必须是数组');
  }
  const notes: WorldNoteEntry[] = [];
  const seenKeys = new Set<string>();
  for (const item of rawNotes) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw new WorldNotesError('WORLD_NOTES_CORRUPT', 'world-notes 条目必须是对象');
    }
    const rec = item as Record<string, unknown>;
    const key = rec['key'];
    const value = rec['value'];
    const updatedAt = rec['updatedAt'];
    const updatedAtMs = rec['updatedAtMs'];
    if (typeof key !== 'string' || !WORLD_NOTE_KEY_RE.test(key) || seenKeys.has(key)) {
      throw new WorldNotesError('WORLD_NOTES_CORRUPT', `world-notes 条目 key 非法或重复：${String(key)}`);
    }
    if (
      typeof value !== 'string' ||
      value.trim() === '' ||
      CONTROL_AND_BIDI_RE.test(value) ||
      [...value].length > MAX_WORLD_NOTE_VALUE_CHARS
    ) {
      throw new WorldNotesError('WORLD_NOTES_CORRUPT', `world-notes 条目 value 非法：${key}`);
    }
    if (typeof updatedAt !== 'string' || typeof updatedAtMs !== 'number' || !Number.isFinite(updatedAtMs)) {
      throw new WorldNotesError('WORLD_NOTES_CORRUPT', `world-notes 条目时间戳非法：${key}`);
    }
    const pinned = normalizePinned(rec['pinned'], 'WORLD_NOTES_CORRUPT');
    const tags = normalizeTags(rec['tags'], 'WORLD_NOTES_CORRUPT');
    seenKeys.add(key);
    notes.push(freezeEntry({ key, value, updatedAt, updatedAtMs, pinned, tags }));
  }
  return {
    migrated,
    doc: {
      schemaVersion: 2,
      entityId: expected.entityId,
      saveKey: expected.saveKey,
      worldKey: expected.worldKey,
      notes,
    },
  };
}

function compareNotesByRecency(a: WorldNoteEntry, b: WorldNoteEntry): number {
  return b.updatedAtMs - a.updatedAtMs || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
}

function sortAndEnforceCap(notes: readonly WorldNoteEntry[]): readonly WorldNoteEntry[] {
  const sorted = [...notes].sort(compareNotesByRecency);
  if (sorted.length <= MAX_WORLD_NOTES) {
    return Object.freeze(sorted);
  }
  const pinned = sorted.filter((n) => n.pinned === true);
  const unpinned = sorted.filter((n) => n.pinned !== true);
  const kept =
    pinned.length >= MAX_WORLD_NOTES
      ? pinned.slice(0, MAX_WORLD_NOTES)
      : [...pinned, ...unpinned.slice(0, MAX_WORLD_NOTES - pinned.length)];
  kept.sort(compareNotesByRecency);
  return Object.freeze(kept);
}

function namespaceOf(key: string, collapseTopLevel: boolean): string {
  const idx = collapseTopLevel ? key.indexOf('/') : key.lastIndexOf('/');
  if (idx < 0) return '(root)';
  return key.slice(0, idx + 1);
}

function computeDirectorySummary(notes: readonly WorldNoteEntry[]): string {
  const countMap = (collapseTopLevel: boolean): Map<string, number> => {
    const counts = new Map<string, number>();
    for (const note of notes) {
      const ns = namespaceOf(note.key, collapseTopLevel);
      counts.set(ns, (counts.get(ns) ?? 0) + 1);
    }
    return counts;
  };
  let counts = countMap(false);
  if (counts.size > 6) {
    counts = countMap(true);
  }
  const ordered = [...counts.entries()].sort(
    (a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0),
  );
  return ordered.map(([ns, count]) => `${ns}(${String(count)})`).join(' · ');
}

function appendBudgetedNoteLine(
  lines: string[],
  prefix: string,
  value: string,
  maxTokens: number,
): boolean {
  const fullLine = `${prefix}${value}`;
  if (estimateApproxTokens([...lines, fullLine].join('\n')) <= maxTokens) {
    lines.push(fullLine);
    return true;
  }
  const baseText = [...lines, prefix].join('\n');
  const baseTokens = estimateApproxTokens(baseText);
  const remaining = maxTokens - baseTokens - 1;
  if (remaining < 4) {
    return false;
  }
  const clipped = truncateToApproxTokens(value, remaining).trimEnd();
  if (clipped === '') {
    return false;
  }
  const candidate = `${prefix}${clipped}…`;
  if (estimateApproxTokens([...lines, candidate].join('\n')) <= maxTokens) {
    lines.push(candidate);
    return true;
  }
  const tighter = truncateToApproxTokens(value, Math.max(1, remaining - 1)).trimEnd();
  if (tighter === '') return false;
  const fallback = `${prefix}${tighter}`;
  if (estimateApproxTokens([...lines, fallback].join('\n')) <= maxTokens) {
    lines.push(fallback);
    return true;
  }
  return false;
}

export class WorldNotesStore {
  readonly #dataDir: string;
  readonly #now: () => number;
  readonly #lock = new KeyedLock();
  readonly #cache = new Map<string, readonly WorldNoteEntry[]>();

  constructor(options: WorldNotesStoreOptions) {
    this.#dataDir = options.dataDir;
    this.#now = options.now ?? (() => Date.now());
  }

  #cacheKey(entityId: string, saveKey: string, worldKey: string): string {
    return `${entityId}\0${saveKey}\0${worldKey}`;
  }

  #filePath(entityId: string, saveKey: string, worldKey: string): string {
    assertSafeEntityId(entityId);
    assertSaveKey(saveKey);
    assertWorldKey(worldKey);
    return join(this.#dataDir, 'entities', entityId, 'play', 'world-notes', saveKey, `${worldKey}.json`);
  }

  async #readUnlocked(
    entityId: string,
    saveKey: string,
    worldKey: string,
  ): Promise<readonly WorldNoteEntry[]> {
    const path = this.#filePath(entityId, saveKey, worldKey);
    let text: string;
    try {
      text = await readFile(path, 'utf8');
    } catch (err: unknown) {
      if (isNotFound(err)) return Object.freeze([]);
      throw new WorldNotesError('WORLD_NOTES_BAD_ARG', `读取 world-notes 失败：${String(err)}`);
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (err: unknown) {
      throw new WorldNotesError('WORLD_NOTES_CORRUPT', `world-notes JSON 解析失败：${String(err)}`);
    }
    const parsed = parseDoc(raw, { entityId, saveKey, worldKey });
    const sorted = sortAndEnforceCap(parsed.doc.notes);
    if (parsed.migrated) {
      await this.#writeAtomic(path, {
        schemaVersion: WORLD_NOTES_SCHEMA_VERSION,
        entityId,
        saveKey,
        worldKey,
        notes: sorted,
      });
    }
    return sorted;
  }

  async #writeAtomic(path: string, doc: WorldNotesDoc): Promise<void> {
    const dir = dirname(path);
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 });
    } catch (err: unknown) {
      throw new WorldNotesError('WORLD_NOTES_WRITE_FAILED', `创建目录失败：${String(err)}`);
    }
    const body = `${JSON.stringify(doc, null, 2)}\n`;
    try {
      await atomicWriteFile(path, body);
    } catch (err: unknown) {
      throw new WorldNotesError('WORLD_NOTES_WRITE_FAILED', `写入 world-notes 失败：${String(err)}`);
    }
  }

  /** 读取并缓存指定世界的功能笔记（按 updatedAtMs 倒序；受同键串行锁保护，防止与并发写入错序覆盖缓存）。 */
  async list(
    entityId: string,
    saveKey: string,
    worldKey: string,
  ): Promise<readonly WorldNoteEntry[]> {
    assertSafeEntityId(entityId);
    assertSaveKey(saveKey);
    assertWorldKey(worldKey);
    const lockKey = this.#cacheKey(entityId, saveKey, worldKey);
    return this.#lock.run(lockKey, async () => {
      const notes = await this.#readUnlocked(entityId, saveKey, worldKey);
      this.#cache.set(lockKey, notes);
      return notes;
    });
  }

  /** 进入世界时预加载缓存，供同步的 environmentOf() 读取。 */
  async preload(
    entityId: string,
    saveKey: string,
    worldKey: string,
  ): Promise<readonly WorldNoteEntry[]> {
    return this.list(entityId, saveKey, worldKey);
  }

  /** Level 2 精确检索单条功能笔记；不存在时返回 null。 */
  async get(
    entityId: string,
    saveKey: string,
    worldKey: string,
    key: string,
  ): Promise<WorldNoteEntry | null> {
    assertSafeEntityId(entityId);
    assertSaveKey(saveKey);
    assertWorldKey(worldKey);
    assertNoteKey(key);
    const lockKey = this.#cacheKey(entityId, saveKey, worldKey);
    return this.#lock.run(lockKey, async () => {
      const notes = await this.#readUnlocked(entityId, saveKey, worldKey);
      this.#cache.set(lockKey, notes);
      return notes.find((n) => n.key === key) ?? null;
    });
  }

  /** Level 1 确定性筛选查询（支持 prefix、tag、query 关键词、pinnedOnly 与 limit）。 */
  async query(
    entityId: string,
    saveKey: string,
    worldKey: string,
    filter?: WorldNoteQueryFilter,
  ): Promise<readonly WorldNoteEntry[]> {
    assertSafeEntityId(entityId);
    assertSaveKey(saveKey);
    assertWorldKey(worldKey);

    if (filter !== undefined && (typeof filter !== 'object' || filter === null || Array.isArray(filter))) {
      throw new WorldNotesError('WORLD_NOTES_BAD_ARG', 'world-notes query filter 必须是对象');
    }

    let prefix: string | undefined;
    if (filter?.prefix !== undefined) {
      if (
        typeof filter.prefix !== 'string' ||
        CONTROL_AND_BIDI_RE.test(filter.prefix) ||
        filter.prefix.includes('..') ||
        filter.prefix.startsWith('/') ||
        filter.prefix.includes('//')
      ) {
        throw new WorldNotesError('WORLD_NOTES_BAD_ARG', `prefix 格式非法：${String(filter.prefix)}`);
      }
      if (filter.prefix !== '') {
        prefix = filter.prefix;
      }
    }

    let tagFilter: string | undefined;
    if (filter?.tag !== undefined) {
      if (typeof filter.tag !== 'string') {
        throw new WorldNotesError('WORLD_NOTES_BAD_ARG', 'tag 过滤条件必须是字符串');
      }
      const trimmedTag = filter.tag.trim();
      if (trimmedTag === '' || CONTROL_AND_BIDI_RE.test(trimmedTag)) {
        throw new WorldNotesError('WORLD_NOTES_BAD_ARG', `tag 过滤条件非法：${String(filter.tag)}`);
      }
      tagFilter = trimmedTag;
    }

    let pinnedOnly = false;
    if (filter?.pinnedOnly !== undefined) {
      if (typeof filter.pinnedOnly !== 'boolean') {
        throw new WorldNotesError('WORLD_NOTES_BAD_ARG', 'pinnedOnly 必须是布尔值');
      }
      pinnedOnly = filter.pinnedOnly;
    }

    let needle = '';
    let terms: string[] = [];
    if (filter?.query !== undefined) {
      if (typeof filter.query !== 'string') {
        throw new WorldNotesError('WORLD_NOTES_BAD_ARG', 'query 必须是字符串');
      }
      if (CONTROL_AND_BIDI_RE.test(filter.query)) {
        throw new WorldNotesError('WORLD_NOTES_BAD_ARG', 'query 含非法控制字符');
      }
      needle = filter.query.trim().toLowerCase();
      if (needle !== '') {
        terms = needle.split(/\s+/).filter((t) => t !== '');
      }
    }

    let limit = MAX_WORLD_NOTES;
    if (filter?.limit !== undefined) {
      if (typeof filter.limit !== 'number' || !Number.isFinite(filter.limit) || filter.limit < 1) {
        throw new WorldNotesError('WORLD_NOTES_BAD_ARG', 'limit 必须是正有限数字');
      }
      limit = Math.min(MAX_WORLD_NOTES, Math.trunc(filter.limit));
    }

    const lockKey = this.#cacheKey(entityId, saveKey, worldKey);
    return this.#lock.run(lockKey, async () => {
      const notes = await this.#readUnlocked(entityId, saveKey, worldKey);
      this.#cache.set(lockKey, notes);

      const scored: Array<{ readonly entry: WorldNoteEntry; readonly score: number }> = [];
      for (const note of notes) {
        if (prefix !== undefined && !note.key.startsWith(prefix)) continue;
        if (pinnedOnly && note.pinned !== true) continue;
        const noteTags = note.tags ?? [];
        if (tagFilter !== undefined && !noteTags.includes(tagFilter)) continue;

        if (terms.length > 0) {
          const lowerKey = note.key.toLowerCase();
          const lowerVal = note.value.toLowerCase();
          const lowerTags = noteTags.map((t) => t.toLowerCase());
          const haystack = `${lowerKey}\n${lowerVal}\n${lowerTags.join('\n')}`;
          if (!terms.every((t) => haystack.includes(t))) continue;

          let score = 0;
          if (lowerKey === needle) {
            score = 3;
          } else if (lowerKey.includes(needle) || lowerTags.some((t) => t === needle)) {
            score = 2;
          } else if (lowerVal.includes(needle)) {
            score = 1;
          }
          scored.push({ entry: note, score });
        } else {
          scored.push({ entry: note, score: 0 });
        }
      }

      if (terms.length > 0) {
        scored.sort((a, b) => {
          if (b.score !== a.score) return b.score - a.score;
          const aPin = a.entry.pinned === true ? 1 : 0;
          const bPin = b.entry.pinned === true ? 1 : 0;
          if (bPin !== aPin) return bPin - aPin;
          return compareNotesByRecency(a.entry, b.entry);
        });
      }

      return Object.freeze(scored.slice(0, limit).map((item) => item.entry));
    });
  }

  /** 新增或覆盖一条功能笔记；超上限时优先保留置顶条目并按最旧更新时间淘汰。 */
  async upsert(
    entityId: string,
    saveKey: string,
    worldKey: string,
    key: string,
    value: string,
    options?: WorldNoteUpsertOptions,
  ): Promise<WorldNoteEntry> {
    assertSafeEntityId(entityId);
    assertSaveKey(saveKey);
    assertWorldKey(worldKey);
    assertNoteKey(key);
    const cleanValue = normalizeNoteValue(value);
    if (options !== undefined && (typeof options !== 'object' || options === null || Array.isArray(options))) {
      throw new WorldNotesError('WORLD_NOTES_BAD_ARG', 'world note options 必须是对象');
    }
    const pinned = normalizePinned(options?.pinned, 'WORLD_NOTES_BAD_ARG');
    const tags = normalizeTags(options?.tags, 'WORLD_NOTES_BAD_ARG');

    const lockKey = this.#cacheKey(entityId, saveKey, worldKey);
    return this.#lock.run(lockKey, async () => {
      const current = await this.#readUnlocked(entityId, saveKey, worldKey);
      const maxExistingMs = current.reduce((m, n) => Math.max(m, n.updatedAtMs), 0);
      const nowMs = Math.max(this.#now(), maxExistingMs + 1);
      const entry = freezeEntry({
        key,
        value: cleanValue,
        updatedAt: new Date(nowMs).toISOString(),
        updatedAtMs: nowMs,
        pinned,
        tags,
      });
      const next = sortAndEnforceCap([entry, ...current.filter((n) => n.key !== key)]);
      const path = this.#filePath(entityId, saveKey, worldKey);
      await this.#writeAtomic(path, {
        schemaVersion: WORLD_NOTES_SCHEMA_VERSION,
        entityId,
        saveKey,
        worldKey,
        notes: next,
      });
      this.#cache.set(lockKey, next);
      return entry;
    });
  }

  /** 删除指定 key 的功能笔记；不存在时幂等返回 false。 */
  async remove(
    entityId: string,
    saveKey: string,
    worldKey: string,
    key: string,
  ): Promise<boolean> {
    assertSafeEntityId(entityId);
    assertSaveKey(saveKey);
    assertWorldKey(worldKey);
    assertNoteKey(key);

    const lockKey = this.#cacheKey(entityId, saveKey, worldKey);
    return this.#lock.run(lockKey, async () => {
      const current = await this.#readUnlocked(entityId, saveKey, worldKey);
      const next = current.filter((n) => n.key !== key);
      if (next.length === current.length) {
        this.#cache.set(lockKey, current);
        return false;
      }
      const path = this.#filePath(entityId, saveKey, worldKey);
      const frozen = Object.freeze(next);
      await this.#writeAtomic(path, {
        schemaVersion: WORLD_NOTES_SCHEMA_VERSION,
        entityId,
        saveKey,
        worldKey,
        notes: frozen,
      });
      this.#cache.set(lockKey, frozen);
      return true;
    });
  }

  /** 单锁原子批量应用提炼产出的功能笔记更新，返回生效条数。 */
  async applyBatch(
    entityId: string,
    saveKey: string,
    worldKey: string,
    patches: readonly WorldNotePatch[],
  ): Promise<number> {
    if (patches.length === 0) return 0;
    assertSafeEntityId(entityId);
    assertSaveKey(saveKey);
    assertWorldKey(worldKey);

    // 预校验全部变更，保证原子性（不会半截落盘）
    const validated: Array<
      | {
          readonly action: 'upsert';
          readonly key: string;
          readonly value: string;
          readonly pinned: boolean | undefined;
          readonly tags: readonly string[] | undefined;
        }
      | { readonly action: 'remove'; readonly key: string }
    > = [];
    for (const p of patches) {
      assertNoteKey(p.key);
      if (p.action === 'upsert') {
        validated.push({
          action: 'upsert',
          key: p.key,
          value: normalizeNoteValue(p.value ?? ''),
          pinned: p.pinned === undefined ? undefined : normalizePinned(p.pinned, 'WORLD_NOTES_BAD_ARG'),
          tags: p.tags === undefined ? undefined : normalizeTags(p.tags, 'WORLD_NOTES_BAD_ARG'),
        });
      } else if (p.action === 'remove') {
        validated.push({ action: 'remove', key: p.key });
      } else {
        throw new WorldNotesError('WORLD_NOTES_BAD_ARG', `未知 action：${String(p.action)}`);
      }
    }

    const lockKey = this.#cacheKey(entityId, saveKey, worldKey);
    return this.#lock.run(lockKey, async () => {
      const existing = await this.#readUnlocked(entityId, saveKey, worldKey);
      const map = new Map<string, WorldNoteEntry>();
      let maxExistingMs = 0;
      for (const item of existing) {
        map.set(item.key, item);
        if (item.updatedAtMs > maxExistingMs) maxExistingMs = item.updatedAtMs;
      }
      let changed = 0;
      let tick = Math.max(this.#now(), maxExistingMs);
      for (const p of validated) {
        if (p.action === 'upsert') {
          tick += 1;
          const prev = map.get(p.key);
          map.set(
            p.key,
            freezeEntry({
              key: p.key,
              value: p.value,
              updatedAt: new Date(tick).toISOString(),
              updatedAtMs: tick,
              pinned: p.pinned !== undefined ? p.pinned : prev?.pinned === true,
              tags: p.tags !== undefined ? p.tags : (prev?.tags ?? []),
            }),
          );
          changed += 1;
        } else {
          if (map.delete(p.key)) changed += 1;
        }
      }
      if (changed === 0) {
        this.#cache.set(lockKey, existing);
        return 0;
      }
      const next = sortAndEnforceCap([...map.values()]);
      const path = this.#filePath(entityId, saveKey, worldKey);
      await this.#writeAtomic(path, {
        schemaVersion: WORLD_NOTES_SCHEMA_VERSION,
        entityId,
        saveKey,
        worldKey,
        notes: next,
      });
      this.#cache.set(lockKey, next);
      return changed;
    });
  }

  /**
   * 同步渲染已缓存的世界功能笔记 Level 0 摘要（严格 `<= 200` tokens），用于身体回合 `environment` 尾部。
   *   - 无置顶且总数 `<= 4` 时：在预算内直接渲染少量笔记，兼容短世界小列表；
   *   - 有置顶或总数 `> 4` 时：仅输出命名空间目录计数 + `pinned` 核心置顶条目，绝不平铺非置顶长列表。
   */
  renderCachedForEnvironment(
    entityId: string,
    saveKey: string,
    worldKey: string,
    maxItemsOrOptions: number | RenderWorldNotesOptions = MAX_WORLD_NOTE_INLINE_ITEMS,
  ): string {
    const notes = this.#cache.get(this.#cacheKey(entityId, saveKey, worldKey));
    if (notes === undefined || notes.length === 0) return '';

    let maxTokens = MAX_WORLD_NOTES_ENV_TOKENS;
    let maxInlineItems = MAX_WORLD_NOTE_INLINE_ITEMS;
    if (typeof maxItemsOrOptions === 'number') {
      if (!Number.isFinite(maxItemsOrOptions) || maxItemsOrOptions <= 0) return '';
      maxInlineItems = Math.min(MAX_WORLD_NOTE_INLINE_ITEMS, Math.trunc(maxItemsOrOptions));
    } else if (
      typeof maxItemsOrOptions === 'object' &&
      maxItemsOrOptions !== null &&
      !Array.isArray(maxItemsOrOptions)
    ) {
      if (maxItemsOrOptions.maxTokens !== undefined) {
        if (!Number.isFinite(maxItemsOrOptions.maxTokens) || maxItemsOrOptions.maxTokens <= 0) {
          return '';
        }
        maxTokens = Math.min(MAX_WORLD_NOTES_ENV_TOKENS, Math.trunc(maxItemsOrOptions.maxTokens));
      }
      if (maxItemsOrOptions.maxInlineItems !== undefined) {
        if (
          !Number.isFinite(maxItemsOrOptions.maxInlineItems) ||
          maxItemsOrOptions.maxInlineItems <= 0
        ) {
          return '';
        }
        maxInlineItems = Math.min(
          MAX_WORLD_NOTE_INLINE_ITEMS,
          Math.trunc(maxItemsOrOptions.maxInlineItems),
        );
      }
    }

    const pinnedNotes = notes.filter((n) => n.pinned === true);

    if (pinnedNotes.length === 0 && notes.length <= MAX_WORLD_NOTE_INLINE_ITEMS) {
      const picked = notes.slice(0, maxInlineItems);
      const lines: string[] = ['[当前世界功能笔记]（历史记录可能过时，以实景为准）'];
      for (const note of picked) {
        if (!appendBudgetedNoteLine(lines, `- ${note.key}: `, note.value, maxTokens)) {
          break;
        }
      }
      const rendered = lines.join('\n');
      return estimateApproxTokens(rendered) <= maxTokens
        ? rendered
        : truncateToApproxTokens(rendered, maxTokens);
    }

    const lines: string[] = [
      `[当前世界功能笔记（共 ${String(notes.length)} 条，置顶 ${String(pinnedNotes.length)} 条；历史记录可能过时，以实景为准）]`,
    ];
    const dirSummary = computeDirectorySummary(notes);
    if (dirSummary !== '') {
      const dirBudget = pinnedNotes.length > 0 ? Math.min(maxTokens, 90) : maxTokens;
      appendBudgetedNoteLine(lines, '目录：', dirSummary, dirBudget);
    }
    for (const pinned of pinnedNotes) {
      if (!appendBudgetedNoteLine(lines, `- [置顶] ${pinned.key}: `, pinned.value, maxTokens)) {
        break;
      }
    }
    const rendered = lines.join('\n');
    return estimateApproxTokens(rendered) <= maxTokens
      ? rendered
      : truncateToApproxTokens(rendered, maxTokens);
  }

  /** 清理某实体的内存缓存（不删磁盘文件）。 */
  clearCacheForEntity(entityId: string): void {
    const prefix = `${entityId}\0`;
    for (const key of this.#cache.keys()) {
      if (key.startsWith(prefix)) this.#cache.delete(key);
    }
  }
}
