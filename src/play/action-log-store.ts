/**
 * 会话内有界语义行动日志存储（`@wisp/play` 内部组件）。
 *
 * ## 设计约束
 *
 * 1. **纯内存、会话绑定、绝不写聊天 `turns` 表**：
 *    记录游戏体持续模式（Mode）与短时任务（Task）产生的语义化进展与关键事件，
 *    避免 20Hz 坐标噪音、也防止污染 `memory.db` 人设对话记录。
 * 2. **双界控制（条数环形上限 + 30 分钟 TTL + 90 秒同类折叠）**：
 *    - 每次按 `(entityId, pluginId)` 至多保留 `maxEntries`（默认 100）条未过期记录；
 *    - 超过 `ttlMs`（默认 30 分钟）的条目自动清理；
 *    - 相同 `collapseKey + kind + outcome + activityName` 在 `collapseWindowMs`（默认 90 秒）内
 *      就地合并递增 `count`、提升最高 `salience` 并重排至最新序位，避免同类操作刷屏。
 * 3. **单实体单调递增 `seq`**：
 *    即使离场清理某个插件会话后，该实体的 `seq` 仍单调递增，确保增量回放游标不回绕。
 * 4. **零游戏专词**：内核仅保存抽象事件，不解释游戏专属名词。
 */

import {
  PLAY_ACTION_LOG_ACTIVITY_MAX_CHARS,
  PLAY_ACTION_LOG_COLLAPSE_KEY_MAX_CHARS,
  PLAY_ACTION_LOG_COLLAPSE_WINDOW_MS,
  PLAY_ACTION_LOG_ERROR_SIGNATURE_MAX_CHARS,
  PLAY_ACTION_LOG_MAX_ENTRIES,
  PLAY_ACTION_LOG_READ_DEFAULT_LIMIT,
  PLAY_ACTION_LOG_READ_MAX_LIMIT,
  PLAY_ACTION_LOG_RECENT_PROMPT_LIMIT,
  PLAY_ACTION_LOG_SUMMARY_MAX_CHARS,
  PLAY_ACTION_LOG_TTL_MS,
  PlayActionError,
  type PlayActionFailureStreak,
  type PlayActionKind,
  type PlayActionLogEntry,
  type PlayActionLogReadInput,
  type PlayActionLogReadResult,
  type PlayActionOutcome,
  type PlayActionRecordInput,
  type PlayActionSalience,
} from '@wisp/play-api';

export type { PlayActionFailureStreak } from '@wisp/play-api';

const VALID_KINDS: ReadonlySet<string> = new Set<PlayActionKind>([
  'mode',
  'task',
  'acquire',
  'craft',
  'explore',
  'safety',
  'help',
  'notice',
]);

const VALID_OUTCOMES: ReadonlySet<string> = new Set<PlayActionOutcome>([
  'progress',
  'completed',
  'failed',
  'interrupted',
  'blocked',
  'info',
]);

const SALIENCE_RANK: Readonly<Record<PlayActionSalience, number>> = {
  low: 0,
  normal: 1,
  high: 2,
  critical: 3,
};

function clipCodePoints(text: string, max: number): string {
  const points = [...text];
  if (points.length <= max) return text;
  return points.slice(0, max).join('');
}

function keyOf(entityId: string, pluginId: string): string {
  return `${entityId}\u0000${pluginId}`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateKeyPart(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw new PlayActionError('ACTION_BAD_ARG', `${field} 必须是非空字符串`);
  }
  const trimmed = value.trim();
  if (trimmed === '' || trimmed !== value || value.includes('\u0000')) {
    throw new PlayActionError('ACTION_BAD_ARG', `${field} 格式非法`);
  }
  return value;
}

function validateNonEmptyText(value: unknown, field: string, maxChars: number): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new PlayActionError('ACTION_BAD_ARG', `${field} 必须是非空字符串`);
  }
  return clipCodePoints(value.trim(), maxChars);
}

function validateOptionalErrorSignature(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new PlayActionError('ACTION_BAD_ARG', 'errorSignature 必须是字符串');
  }
  const cleaned = value.replace(/[\r\n\u0000-\u001f\u007f]+/g, ' ').trim();
  if (cleaned === '') {
    throw new PlayActionError('ACTION_BAD_ARG', 'errorSignature 必须是非空字符串');
  }
  return clipCodePoints(cleaned, PLAY_ACTION_LOG_ERROR_SIGNATURE_MAX_CHARS);
}

function normalizeSummaryForStreak(summary: string): string {
  return summary.trim().toLowerCase().replace(/\s+/g, ' ');
}

function higherSalience(a: PlayActionSalience, b: PlayActionSalience): PlayActionSalience {
  return SALIENCE_RANK[a] >= SALIENCE_RANK[b] ? a : b;
}

export interface ActionLogStoreOptions {
  readonly now?: () => number;
  readonly maxEntries?: number;
  readonly ttlMs?: number;
  readonly collapseWindowMs?: number;
}

export class ActionLogStore {
  readonly #now: () => number;
  readonly #maxEntries: number;
  readonly #ttlMs: number;
  readonly #collapseWindowMs: number;
  readonly #buckets = new Map<string, PlayActionLogEntry[]>();
  readonly #entitySeq = new Map<string, number>();

  constructor(options: ActionLogStoreOptions = {}) {
    this.#now = options.now ?? (() => Date.now());
    this.#maxEntries = Math.max(1, Math.trunc(options.maxEntries ?? PLAY_ACTION_LOG_MAX_ENTRIES));
    this.#ttlMs = Math.max(1_000, Math.trunc(options.ttlMs ?? PLAY_ACTION_LOG_TTL_MS));
    this.#collapseWindowMs = Math.max(
      0,
      Math.trunc(options.collapseWindowMs ?? PLAY_ACTION_LOG_COLLAPSE_WINDOW_MS),
    );
  }

  #nextSeq(entityId: string): number {
    const next = (this.#entitySeq.get(entityId) ?? 0) + 1;
    this.#entitySeq.set(entityId, next);
    return next;
  }

  #pruneBucket(bucket: PlayActionLogEntry[], nowMs: number): void {
    const cutoff = nowMs - this.#ttlMs;
    let writeIdx = 0;
    for (let i = 0; i < bucket.length; i += 1) {
      const entry = bucket[i];
      if (entry !== undefined && entry.lastAtMs >= cutoff) {
        bucket[writeIdx] = entry;
        writeIdx += 1;
      }
    }
    if (writeIdx < bucket.length) {
      bucket.length = writeIdx;
    }
  }

  /**
   * 原子校验并追加（或同类窗口折叠）一条语义行动日志。
   */
  record(input: PlayActionRecordInput): PlayActionLogEntry {
    if (!isPlainObject(input)) {
      throw new PlayActionError('ACTION_BAD_ARG', '行动日志上报参数必须是对象');
    }

    const entityId = validateKeyPart(input.entityId, 'entityId');
    const pluginId = validateKeyPart(input.pluginId, 'pluginId');

    let bodyId: string | null = null;
    if (input.bodyId !== undefined) {
      bodyId = validateKeyPart(input.bodyId, 'bodyId');
    }

    const activityName = validateNonEmptyText(
      input.activityName,
      'activityName',
      PLAY_ACTION_LOG_ACTIVITY_MAX_CHARS,
    );
    const summary = validateNonEmptyText(
      input.summary,
      'summary',
      PLAY_ACTION_LOG_SUMMARY_MAX_CHARS,
    );

    if (typeof input.kind !== 'string' || !VALID_KINDS.has(input.kind)) {
      throw new PlayActionError('ACTION_BAD_ARG', `非法的行动日志分类 kind：${String(input.kind)}`);
    }
    const kind = input.kind;

    let collapseKey: string | null = null;
    if (input.collapseKey !== undefined) {
      collapseKey = validateNonEmptyText(
        input.collapseKey,
        'collapseKey',
        PLAY_ACTION_LOG_COLLAPSE_KEY_MAX_CHARS,
      );
    }

    const errorSignature = validateOptionalErrorSignature(input.errorSignature);

    let count = 1;
    if (input.count !== undefined) {
      if (
        typeof input.count !== 'number' ||
        !Number.isSafeInteger(input.count) ||
        input.count <= 0
      ) {
        throw new PlayActionError('ACTION_BAD_ARG', 'count 必须是正安全整数');
      }
      count = Math.min(1_000_000, input.count);
    }

    let outcome: PlayActionOutcome = 'progress';
    if (input.outcome !== undefined) {
      if (typeof input.outcome !== 'string' || !VALID_OUTCOMES.has(input.outcome)) {
        throw new PlayActionError(
          'ACTION_BAD_ARG',
          `非法的行动日志结果 outcome：${String(input.outcome)}`,
        );
      }
      outcome = input.outcome;
    }

    let salience: PlayActionSalience = 'normal';
    if (input.salience !== undefined) {
      if (
        typeof input.salience !== 'string' ||
        !(input.salience in SALIENCE_RANK)
      ) {
        throw new PlayActionError(
          'ACTION_BAD_ARG',
          `非法的行动日志显著度 salience：${String(input.salience)}`,
        );
      }
      salience = input.salience;
    }

    const nowMs = this.#now();
    let atMs = nowMs;
    if (input.occurredAtMs !== undefined) {
      if (
        typeof input.occurredAtMs !== 'number' ||
        !Number.isFinite(input.occurredAtMs) ||
        input.occurredAtMs < 0
      ) {
        throw new PlayActionError('ACTION_BAD_ARG', 'occurredAtMs 必须是非负有限数字');
      }
      // 未来时间戳上限夹紧至当前时刻，防止永不过期；已超 TTL 的陈旧补报不入有效环形桶
      atMs = Math.min(nowMs, Math.trunc(input.occurredAtMs));
    }

    const cutoff = nowMs - this.#ttlMs;
    if (atMs < cutoff) {
      return Object.freeze({
        seq: 0,
        pluginId,
        bodyId,
        activityName,
        kind,
        collapseKey,
        ...(errorSignature !== undefined ? { errorSignature } : {}),
        summary,
        count,
        outcome,
        salience,
        firstAtMs: atMs,
        lastAtMs: atMs,
      });
    }

    // ---- 全部入参校验通过且处于有效期，执行写入或折叠 ----
    const key = keyOf(entityId, pluginId);
    let bucket = this.#buckets.get(key);
    if (bucket === undefined) {
      bucket = [];
      this.#buckets.set(key, bucket);
    }

    this.#pruneBucket(bucket, nowMs);

    if (collapseKey !== null && this.#collapseWindowMs > 0) {
      for (let i = bucket.length - 1; i >= 0; i -= 1) {
        const prev = bucket[i];
        if (prev === undefined) continue;
        const sameBody =
          bodyId === null || prev.bodyId === null || prev.bodyId === bodyId;
        const withinWindow =
          atMs - prev.lastAtMs <= this.#collapseWindowMs &&
          prev.firstAtMs - atMs <= this.#collapseWindowMs;
        if (
          sameBody &&
          withinWindow &&
          prev.collapseKey === collapseKey &&
          prev.kind === kind &&
          prev.outcome === outcome &&
          prev.activityName === activityName &&
          prev.errorSignature === errorSignature
        ) {
          bucket.splice(i, 1);
          const merged: PlayActionLogEntry = Object.freeze({
            seq: this.#nextSeq(entityId),
            pluginId,
            bodyId: bodyId ?? prev.bodyId,
            activityName,
            kind,
            collapseKey,
            ...(errorSignature !== undefined ? { errorSignature } : {}),
            summary,
            count: Math.min(1_000_000, prev.count + count),
            outcome,
            salience: higherSalience(prev.salience, salience),
            firstAtMs: Math.min(prev.firstAtMs, atMs),
            lastAtMs: Math.max(prev.lastAtMs, atMs),
          });
          bucket.push(merged);
          while (bucket.length > this.#maxEntries) {
            bucket.shift();
          }
          return merged;
        }
      }
    }

    const entry: PlayActionLogEntry = Object.freeze({
      seq: this.#nextSeq(entityId),
      pluginId,
      bodyId,
      activityName,
      kind,
      collapseKey,
      ...(errorSignature !== undefined ? { errorSignature } : {}),
      summary,
      count,
      outcome,
      salience,
      firstAtMs: atMs,
      lastAtMs: atMs,
    });
    bucket.push(entry);
    while (bucket.length > this.#maxEntries) {
      bucket.shift();
    }
    return entry;
  }

  latestSeqOf(entityId: string): number {
    return this.#entitySeq.get(entityId) ?? 0;
  }

  /**
   * 查询实体的语义行动日志，按 `seq` 升序返回最近的至多 `limit` 条。
   */
  readByEntity(input: PlayActionLogReadInput): PlayActionLogReadResult {
    if (!isPlainObject(input)) {
      throw new PlayActionError('ACTION_BAD_ARG', '查询参数必须是对象');
    }
    const entityId = validateKeyPart(input.entityId, 'entityId');

    let pluginFilter: string | null = null;
    if (input.pluginId !== undefined) {
      pluginFilter = validateKeyPart(input.pluginId, 'pluginId');
    }

    let sinceSeq = 0;
    if (input.sinceSeq !== undefined) {
      if (
        typeof input.sinceSeq !== 'number' ||
        !Number.isSafeInteger(input.sinceSeq) ||
        input.sinceSeq < 0
      ) {
        throw new PlayActionError('ACTION_BAD_ARG', 'sinceSeq 必须是非负安全整数');
      }
      sinceSeq = input.sinceSeq;
    }

    let limit = PLAY_ACTION_LOG_READ_DEFAULT_LIMIT;
    if (input.limit !== undefined) {
      if (typeof input.limit !== 'number' || !Number.isFinite(input.limit)) {
        throw new PlayActionError('ACTION_BAD_ARG', 'limit 必须是有限数字');
      }
      limit = Math.min(
        PLAY_ACTION_LOG_READ_MAX_LIMIT,
        Math.max(1, Math.trunc(input.limit)),
      );
    }

    let kindFilter: PlayActionKind | null = null;
    if (input.kind !== undefined) {
      if (typeof input.kind !== 'string' || !VALID_KINDS.has(input.kind)) {
        throw new PlayActionError('ACTION_BAD_ARG', `非法的 kind 过滤值：${String(input.kind)}`);
      }
      kindFilter = input.kind;
    }

    const nowMs = this.#now();
    const prefix = `${entityId}\u0000`;
    const matched: PlayActionLogEntry[] = [];

    for (const [key, bucket] of this.#buckets.entries()) {
      if (!key.startsWith(prefix)) continue;
      this.#pruneBucket(bucket, nowMs);
      if (bucket.length === 0) {
        this.#buckets.delete(key);
        continue;
      }
      for (const entry of bucket) {
        if (pluginFilter !== null && entry.pluginId !== pluginFilter) continue;
        if (entry.seq <= sinceSeq) continue;
        if (kindFilter !== null && entry.kind !== kindFilter) continue;
        matched.push(entry);
      }
    }

    matched.sort((a, b) => a.seq - b.seq);
    const sliced = matched.length > limit ? matched.slice(-limit) : matched;

    return {
      entityId,
      latestSeq: this.latestSeqOf(entityId),
      entries: sliced,
    };
  }

  /** 读取当前主活跃世界绑定下的最近 N 条摘要（用于主循环动态上下文）。 */
  recentForPrompt(
    entityId: string,
    pluginId: string,
    limit = PLAY_ACTION_LOG_RECENT_PROMPT_LIMIT,
  ): readonly PlayActionLogEntry[] {
    const capped = Math.min(PLAY_ACTION_LOG_READ_MAX_LIMIT, Math.max(1, Math.trunc(limit)));
    return this.readByEntity({ entityId, pluginId, limit: capped }).entries;
  }

  /**
   * 统计末尾连续 `'failed' | 'blocked'` 序列，按 `(activityName, errorSignature ?? normalizedSummary)`
   * 累计连续次数（计入折叠条 `count`），遇 `'completed' | 'progress'` 即打断；仅返回次数 `>= threshold` 的熔断候选。
   */
  getFailureStreaks(
    entityId: string,
    pluginId: string,
    threshold = 3,
  ): readonly PlayActionFailureStreak[] {
    const validEntityId = validateKeyPart(entityId, 'entityId');
    const validPluginId = validateKeyPart(pluginId, 'pluginId');
    if (typeof threshold !== 'number' || !Number.isFinite(threshold)) {
      throw new PlayActionError('ACTION_BAD_ARG', 'threshold 必须是有限数字');
    }
    const minThreshold = Math.max(1, Math.trunc(threshold));

    const key = keyOf(validEntityId, validPluginId);
    const bucket = this.#buckets.get(key);
    if (bucket === undefined) return Object.freeze([]);

    const nowMs = this.#now();
    this.#pruneBucket(bucket, nowMs);
    if (bucket.length === 0) {
      this.#buckets.delete(key);
      return Object.freeze([]);
    }

    const agg = new Map<
      string,
      {
        readonly activityName: string;
        readonly signature: string;
        count: number;
        readonly lastOutcome: 'failed' | 'blocked';
        readonly lastSummary: string;
        firstAtMs: number;
        lastAtMs: number;
      }
    >();

    for (let i = bucket.length - 1; i >= 0; i -= 1) {
      const entry = bucket[i];
      if (entry === undefined) continue;
      if (entry.outcome === 'completed' || entry.outcome === 'progress') {
        break;
      }
      if (entry.outcome !== 'failed' && entry.outcome !== 'blocked') {
        continue;
      }
      const signature = entry.errorSignature ?? normalizeSummaryForStreak(entry.summary);
      const streakKey = `${entry.activityName}\u0000${signature}`;
      const existing = agg.get(streakKey);
      if (existing === undefined) {
        agg.set(streakKey, {
          activityName: entry.activityName,
          signature,
          count: entry.count,
          lastOutcome: entry.outcome,
          lastSummary: entry.summary,
          firstAtMs: entry.firstAtMs,
          lastAtMs: entry.lastAtMs,
        });
      } else {
        existing.count += entry.count;
        if (entry.firstAtMs < existing.firstAtMs) existing.firstAtMs = entry.firstAtMs;
        if (entry.lastAtMs > existing.lastAtMs) existing.lastAtMs = entry.lastAtMs;
      }
    }

    const result: PlayActionFailureStreak[] = [];
    for (const item of agg.values()) {
      if (item.count >= minThreshold) {
        result.push(Object.freeze({ ...item }));
      }
    }
    result.sort(
      (a, b) =>
        b.count - a.count ||
        b.lastAtMs - a.lastAtMs ||
        (a.activityName < b.activityName ? -1 : a.activityName > b.activityName ? 1 : 0) ||
        (a.signature < b.signature ? -1 : a.signature > b.signature ? 1 : 0),
    );
    return Object.freeze(result);
  }

  /**
   * 身体绑定正式提交后的日志对账：
   *   - 驱逐属于旧 `bodyId` 的残留条目；
   *   - 为 `join()` 握手期间预写的无 `bodyId` 条目补绑正式 `bodyId`。
   */
  reconcileBoundBody(entityId: string, pluginId: string, bodyId: string): void {
    const key = keyOf(entityId, pluginId);
    const bucket = this.#buckets.get(key);
    if (bucket === undefined) return;
    const next: PlayActionLogEntry[] = [];
    for (const entry of bucket) {
      if (entry.bodyId === null) {
        next.push(Object.freeze({ ...entry, bodyId }));
      } else if (entry.bodyId === bodyId) {
        next.push(entry);
      }
    }
    if (next.length === 0) {
      this.#buckets.delete(key);
    } else {
      this.#buckets.set(key, next);
    }
  }

  /**
   * 清理指定 `(entityId, pluginId)` 的行动日志。
   * 传入 `bodyId` 时仅删除匹配该 `bodyId`（或未绑定 `bodyId`）的记录，防止旧身体 teardown 误删新连接。
   */
  clearByPlugin(entityId: string, pluginId: string, bodyId?: string): void {
    const key = keyOf(entityId, pluginId);
    if (bodyId === undefined) {
      this.#buckets.delete(key);
      return;
    }
    const bucket = this.#buckets.get(key);
    if (bucket === undefined) return;
    const kept = bucket.filter((entry) => entry.bodyId !== null && entry.bodyId !== bodyId);
    if (kept.length === 0) {
      this.#buckets.delete(key);
    } else {
      this.#buckets.set(key, kept);
    }
  }

  /** 插件卸载/失活时清理该插件名下全部实体的行动日志。 */
  clearPlugin(pluginId: string): void {
    const suffix = `\u0000${pluginId}`;
    for (const key of [...this.#buckets.keys()]) {
      if (key.endsWith(suffix)) {
        this.#buckets.delete(key);
      }
    }
  }

  /** 实体离场/删除时清理其全部行动日志与序列号状态。 */
  clearEntity(entityId: string): void {
    const prefix = `${entityId}\u0000`;
    for (const key of [...this.#buckets.keys()]) {
      if (key.startsWith(prefix)) {
        this.#buckets.delete(key);
      }
    }
    this.#entitySeq.delete(entityId);
  }

  clearAll(): void {
    this.#buckets.clear();
    this.#entitySeq.clear();
  }
}
