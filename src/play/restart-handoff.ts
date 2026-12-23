/**
 * 重启/异常中断衔接持久化存储（100% 领域中立）。
 *
 * 落盘路径：`<dataDir>/play/restart-handoff.json`
 *
 * 职责：
 *   1. 在内核停止前（以及周期检查点）保存各实体的未完成游玩目标与近期高光片段；
 *   2. 在内核停止前将未达分段阈值、未及提炼的 `SessionMemoryBuffer` 批次持久化为
 *      `pendingDistillBatches`，下次启动时一次性排入 `SessionDistiller` 补提炼为长期记忆；
 *   3. 实体重返同一 `(pluginId, worldKey)` 时一次性消费衔接记录（恢复未完成目标并渲染
 *      简洁的 `[上次中断前衔接摘要]`）；正常主动离场（`play_leave_world`）或删除实体时立即清理。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { PlayGoalState } from '@wisp/play-api';
import { MIN_DISTILL_ITEMS, type DistillBatch, type SessionBufferItem } from '../memory/session-buffer.js';
import { isPlayGoalCompleted } from './goal-store.js';

export const RESTART_HANDOFF_TTL_MS = 12 * 3_600_000;
export const MAX_HANDOFF_SNIPPETS = 6;
const MAX_SNIPPET_CHARS = 140;
const MAX_HANDOFF_RENDER_CHARS = 700;

export interface PlayRestartHandoffEntry {
  readonly entityId: string;
  readonly pluginId: string;
  readonly worldKey: string;
  readonly worldLabel: string;
  readonly savedAtMs: number;
  readonly pendingGoal: PlayGoalState | null;
  readonly recentSnippets: readonly string[];
}

interface PlayRestartHandoffFile {
  readonly schemaVersion: 1;
  readonly entries: readonly PlayRestartHandoffEntry[];
  readonly pendingDistillBatches: readonly DistillBatch[];
}

export interface PlayRestartHandoffGoalInput {
  readonly entityId: string;
  readonly pluginId: string;
  readonly worldKey: string;
  readonly worldLabel: string;
  readonly goal: PlayGoalState;
}

export interface PlayRestartHandoffStoreOptions {
  readonly dataDir: string;
  readonly now?: () => number;
  readonly ttlMs?: number;
}

function entryKeyOf(entityId: string, pluginId: string, worldKey: string): string {
  return `${entityId}\u0000${pluginId}\u0000${worldKey}`;
}

function clipText(text: string, maxChars: number): string {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  const points = [...cleaned];
  if (points.length <= maxChars) return cleaned;
  return `${points.slice(0, Math.max(1, maxChars - 1)).join('')}…`;
}

function extractRecentSnippets(items: readonly SessionBufferItem[]): readonly string[] {
  const ordered = [...items].sort((a, b) => a.timestampMs - b.timestampMs);
  const out: string[] = [];
  for (const item of ordered.slice(-MAX_HANDOFF_SNIPPETS)) {
    const line = clipText(item.text, MAX_SNIPPET_CHARS);
    if (line !== '') out.push(line);
  }
  return Object.freeze(out);
}

/** 渲染紧凑、领域中立的重启衔接摘要上下文，无内容时返回 `null`。 */
export function renderRestartHandoffContext(entry: PlayRestartHandoffEntry): string | null {
  const hasGoal = entry.pendingGoal !== null && !isPlayGoalCompleted(entry.pendingGoal);
  const snippets = entry.recentSnippets.filter((s) => s.trim() !== '');
  if (!hasGoal && snippets.length === 0) return null;

  const lines: string[] = [`[上次中断前衔接摘要 · ${entry.worldLabel || entry.worldKey}]`];
  if (hasGoal && entry.pendingGoal !== null) {
    lines.push(`未完成目标已自动恢复：「${entry.pendingGoal.title}」`);
  }
  if (snippets.length > 0) {
    lines.push('上次中断前的近期片段：');
    for (const s of snippets.slice(-MAX_HANDOFF_SNIPPETS)) {
      lines.push(`- ${s}`);
    }
  }
  lines.push('（可结合当前世界现场直接接着推进，也可按需要调整。）');
  return clipTextLines(lines, MAX_HANDOFF_RENDER_CHARS);
}

function clipTextLines(lines: readonly string[], maxChars: number): string {
  const joined = lines.join('\n');
  const points = [...joined];
  if (points.length <= maxChars) return joined;
  return `${points.slice(0, Math.max(1, maxChars - 1)).join('')}…`;
}

export class PlayRestartHandoffStore {
  readonly #filePath: string;
  readonly #now: () => number;
  readonly #ttlMs: number;
  #entries = new Map<string, PlayRestartHandoffEntry>();
  #pendingDistillBatches: DistillBatch[] = [];

  constructor(options: PlayRestartHandoffStoreOptions) {
    this.#filePath = join(options.dataDir, 'play', 'restart-handoff.json');
    this.#now = options.now ?? (() => Date.now());
    this.#ttlMs =
      typeof options.ttlMs === 'number' && Number.isFinite(options.ttlMs) && options.ttlMs > 0
        ? Math.trunc(options.ttlMs)
        : RESTART_HANDOFF_TTL_MS;
  }

  get filePath(): string {
    return this.#filePath;
  }

  #pruneExpired(nowMs: number): boolean {
    const cutoff = nowMs - this.#ttlMs;
    let changed = false;
    for (const [k, entry] of this.#entries.entries()) {
      if (!Number.isFinite(entry.savedAtMs) || entry.savedAtMs <= cutoff) {
        this.#entries.delete(k);
        changed = true;
      }
    }
    const nextBatches = this.#pendingDistillBatches.filter(
      (b) => Number.isFinite(b.endedAtMs) && b.endedAtMs > cutoff,
    );
    if (nextBatches.length !== this.#pendingDistillBatches.length) {
      this.#pendingDistillBatches = nextBatches;
      changed = true;
    }
    return changed;
  }

  loadSync(): void {
    this.#entries.clear();
    this.#pendingDistillBatches = [];
    if (!existsSync(this.#filePath)) return;
    try {
      const rawText = readFileSync(this.#filePath, 'utf8');
      const parsed = JSON.parse(rawText) as Partial<PlayRestartHandoffFile>;
      if (parsed === null || typeof parsed !== 'object') return;
      if (Array.isArray(parsed.entries)) {
        for (const raw of parsed.entries) {
          if (
            raw === null ||
            raw === undefined ||
            typeof raw !== 'object' ||
            typeof raw.entityId !== 'string' ||
            typeof raw.pluginId !== 'string' ||
            typeof raw.worldKey !== 'string'
          ) {
            continue;
          }
          const entry: PlayRestartHandoffEntry = Object.freeze({
            entityId: raw.entityId,
            pluginId: raw.pluginId,
            worldKey: raw.worldKey,
            worldLabel: typeof raw.worldLabel === 'string' ? raw.worldLabel : raw.worldKey,
            savedAtMs: typeof raw.savedAtMs === 'number' ? raw.savedAtMs : 0,
            pendingGoal:
              raw.pendingGoal && typeof raw.pendingGoal === 'object' ? raw.pendingGoal : null,
            recentSnippets: Array.isArray(raw.recentSnippets)
              ? Object.freeze(raw.recentSnippets.filter((s: unknown): s is string => typeof s === 'string'))
              : Object.freeze([]),
          });
          this.#entries.set(entryKeyOf(entry.entityId, entry.pluginId, entry.worldKey), entry);
        }
      }
      if (Array.isArray(parsed.pendingDistillBatches)) {
        this.#pendingDistillBatches = parsed.pendingDistillBatches.filter(
          (b): b is DistillBatch =>
            b !== null &&
            b !== undefined &&
            typeof b === 'object' &&
            typeof b.entityId === 'string' &&
            typeof b.sessionId === 'string' &&
            Array.isArray(b.items) &&
            b.items.length >= MIN_DISTILL_ITEMS,
        );
      }
      if (this.#pruneExpired(this.#now())) {
        this.saveSync();
      }
    } catch {
      this.#entries.clear();
      this.#pendingDistillBatches = [];
    }
  }

  saveSync(): void {
    try {
      const payload: PlayRestartHandoffFile = {
        schemaVersion: 1,
        entries: [...this.#entries.values()],
        pendingDistillBatches: this.#pendingDistillBatches,
      };
      mkdirSync(dirname(this.#filePath), { recursive: true });
      const tmpPath = `${this.#filePath}.${String(process.pid)}.tmp`;
      writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf8');
      renameSync(tmpPath, this.#filePath);
    } catch (err: unknown) {
      process.stderr.write(
        `[play] 重启衔接快照落盘失败：${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
  }

  saveInterruptSnapshots(input: {
    readonly goals: readonly PlayRestartHandoffGoalInput[];
    readonly batches: readonly DistillBatch[];
    readonly includePendingDistill: boolean;
    readonly nowMs?: number;
  }): void {
    const nowMs = input.nowMs ?? this.#now();
    this.#pruneExpired(nowMs);

    const staged = new Map<
      string,
      {
        entityId: string;
        pluginId: string;
        worldKey: string;
        worldLabel: string;
        pendingGoal: PlayGoalState | null;
        recentSnippets: readonly string[];
      }
    >();

    for (const g of input.goals) {
      if (isPlayGoalCompleted(g.goal)) continue;
      const k = entryKeyOf(g.entityId, g.pluginId, g.worldKey);
      staged.set(k, {
        entityId: g.entityId,
        pluginId: g.pluginId,
        worldKey: g.worldKey,
        worldLabel: g.worldLabel,
        pendingGoal: g.goal,
        recentSnippets: [],
      });
    }

    const existingBatchKeys = new Set(
      this.#pendingDistillBatches.map((b) => `${b.sessionId}:${String(b.batchIndex)}`),
    );

    for (const batch of input.batches) {
      const k = entryKeyOf(batch.entityId, batch.pluginId, batch.worldKey);
      const snippets = extractRecentSnippets(batch.items);
      const prev = staged.get(k);
      if (prev !== undefined) {
        if (snippets.length > 0) prev.recentSnippets = snippets;
        if (batch.worldLabel.trim() !== '') prev.worldLabel = batch.worldLabel;
      } else if (snippets.length > 0) {
        staged.set(k, {
          entityId: batch.entityId,
          pluginId: batch.pluginId,
          worldKey: batch.worldKey,
          worldLabel: batch.worldLabel,
          pendingGoal: null,
          recentSnippets: snippets,
        });
      }

      if (input.includePendingDistill && batch.items.length >= MIN_DISTILL_ITEMS) {
        const bKey = `${batch.sessionId}:${String(batch.batchIndex)}`;
        if (!existingBatchKeys.has(bKey)) {
          existingBatchKeys.add(bKey);
          this.#pendingDistillBatches.push(batch);
        }
      }
    }

    for (const [k, s] of staged.entries()) {
      if (s.pendingGoal === null && s.recentSnippets.length === 0) continue;
      this.#entries.set(
        k,
        Object.freeze({
          entityId: s.entityId,
          pluginId: s.pluginId,
          worldKey: s.worldKey,
          worldLabel: s.worldLabel,
          savedAtMs: nowMs,
          pendingGoal: s.pendingGoal,
          recentSnippets: s.recentSnippets,
        }),
      );
    }

    this.saveSync();
  }

  drainPendingDistillBatches(): readonly DistillBatch[] {
    if (this.#pendingDistillBatches.length === 0) return [];
    const drained = Object.freeze(this.#pendingDistillBatches.slice());
    this.#pendingDistillBatches = [];
    this.saveSync();
    return drained;
  }

  consumeHandoffForSession(
    entityId: string,
    pluginId: string,
    worldKey: string,
    nowMs = this.#now(),
  ): PlayRestartHandoffEntry | null {
    const pruned = this.#pruneExpired(nowMs);
    const k = entryKeyOf(entityId, pluginId, worldKey);
    const found = this.#entries.get(k) ?? null;
    if (found !== null) {
      this.#entries.delete(k);
      this.saveSync();
      return found;
    }
    if (pruned) {
      this.saveSync();
    }
    return null;
  }

  clearWorld(entityId: string, pluginId: string, worldKey: string): void {
    const k = entryKeyOf(entityId, pluginId, worldKey);
    if (this.#entries.delete(k)) {
      this.saveSync();
    }
  }

  clearEntity(entityId: string): void {
    let changed = false;
    const prefix = `${entityId}\u0000`;
    for (const k of [...this.#entries.keys()]) {
      if (k.startsWith(prefix)) {
        this.#entries.delete(k);
        changed = true;
      }
    }
    const nextBatches = this.#pendingDistillBatches.filter((b) => b.entityId !== entityId);
    if (nextBatches.length !== this.#pendingDistillBatches.length) {
      this.#pendingDistillBatches = nextBatches;
      changed = true;
    }
    if (changed) {
      this.saveSync();
    }
  }
}
