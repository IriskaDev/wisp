/**
 * 实时状态槽内存快照存储（`@wisp/play` 内部组件）。
 *
 * ## 设计约束
 *
 * 1. **纯内存、绝不落盘、绝不进事件/记忆日志**：
 *    状态槽表达的是「现在在干什么」，进程重启后「现在」已不存在；
 *    跨会话持久化信息走 `WorldNotesStore`，两者严禁混淆。
 * 2. **覆盖式快照 + 原子校验**：
 *    每次 `report()` 覆盖该 `(entityId, pluginId)` 的全部槽与本场工作备忘；
 *    全部字段校验通过后才写入状态，防止坏包污染活动计时起点。
 * 3. **独立 TTL 与精确过期判据**：
 *    - 每个槽按各自 `expiresAt` 过期（默认 30s，clamp 至 1s..10min）；
 *    - `activity` 按 `reportedAt + DEFAULT_TTL` 独立过期，即使 `slots: []` 也不会永久滞留；
 *    - `expired` 的语义是「原本有内容，现在全部过期」，绝不从 `slots: []`（正常空闲态）反推；
 *    - 快照已过期且无存活槽时，`workingNotes` 同步置空，避免残留过时备忘。
 * 4. **零游戏专词**：
 *    内核不解释 `slotId` / `title` / `text` / `activity.name` / `activity.state` 的业务语义。
 */

import {
  PLAY_STATE_ACTIVITY_NAME_MAX_CHARS,
  PLAY_STATE_ACTIVITY_STATE_MAX_CHARS,
  PLAY_STATE_DEFAULT_TTL_MS,
  PLAY_STATE_MAX_SLOTS,
  PLAY_STATE_MAX_TTL_MS,
  PLAY_STATE_MAX_WORKING_NOTES,
  PLAY_STATE_MIN_TTL_MS,
  PLAY_STATE_SLOT_ID_RE,
  PLAY_STATE_SLOT_TEXT_MAX_CHARS,
  PLAY_STATE_SLOT_TITLE_MAX_CHARS,
  PLAY_STATE_WORKING_NOTE_MAX_CHARS,
  PlayStateError,
  type PlayStateActivityScope,
  type PlayStateActivitySnapshot,
  type PlayStateReportInput,
  type PlayStateSlotSnapshot,
  type PlayStateSnapshot,
} from '@wisp/play-api';

export const DEFAULT_SLOT_TTL_MS = PLAY_STATE_DEFAULT_TTL_MS;
export const MIN_SLOT_TTL_MS = PLAY_STATE_MIN_TTL_MS;
export const MAX_SLOT_TTL_MS = PLAY_STATE_MAX_TTL_MS;

/** 按 Unicode 码点截断（与桌面投影层 `asString` 保持一致）。 */
function clipCodePoints(text: string, max: number): string {
  const points = [...text];
  if (points.length <= max) return text;
  return points.slice(0, max).join('');
}

function codePointLength(text: string): number {
  return [...text].length;
}

function keyOf(entityId: string, pluginId: string): string {
  return `${entityId}\u0000${pluginId}`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateNonEmptyKeyPart(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw new PlayStateError('STATE_BAD_ARG', `${field} 必须是非空字符串`);
  }
  const trimmed = value.trim();
  if (trimmed === '' || trimmed !== value || value.includes('\u0000')) {
    throw new PlayStateError('STATE_BAD_ARG', `${field} 格式非法`);
  }
  return value;
}

export interface StateSlotStoreOptions {
  /** 取当前墙钟时刻（毫秒，测试可注入）。 */
  readonly now?: () => number;
}

/**
 * `read` / `readByEntity` 的返回视图。
 *
 * 比 `PlayStateSnapshot` 多两个显式事实字段，让调用方不必从「结果为空」反推状态：
 *   - `expired`：原本有内容（槽 / 活动 / 备忘），现在全部过期
 *   - `hadContent`：该快照上报时是否带有任何展示内容
 */
export interface LivePlayStateSnapshot extends PlayStateSnapshot {
  readonly expired: boolean;
  readonly hadContent: boolean;
}

interface ActivityStartRecord {
  readonly name: string;
  readonly bodyId: string | null;
  readonly startedAtMs: number;
}

interface StateChangeRecord {
  readonly digest: string;
  readonly changedAtMs: number;
}

const VALID_ACTIVITY_SCOPES = new Set<PlayStateActivityScope>(['foreground', 'background', 'idle']);

function buildStateChangeDigest(
  activity: PlayStateActivitySnapshot | null,
  slots: readonly PlayStateSlotSnapshot[],
  workingNotes: readonly string[],
): string {
  const actPart = activity
    ? `${activity.name}|${activity.state}|${activity.scope ?? ''}`
    : 'none';
  const slotPart = slots.map((s) => `${s.slotId}=${s.text}`).join(';');
  const notePart = workingNotes.join('|');
  return `${actPart}::${slotPart}::${notePart}`;
}

export class StateSlotStore {
  readonly #now: () => number;
  readonly #snapshots = new Map<string, PlayStateSnapshot>();
  readonly #activityStart = new Map<string, ActivityStartRecord>();
  readonly #lastChangeAt = new Map<string, StateChangeRecord>();

  constructor(options: StateSlotStoreOptions = {}) {
    this.#now = options.now ?? (() => Date.now());
  }

  /**
   * 覆盖式写入 `(entityId, pluginId)` 的实时状态快照。
   * 全部入参校验通过后才修改内部状态（原子提交）。
   */
  report(input: PlayStateReportInput): void {
    if (!isPlainObject(input)) {
      throw new PlayStateError('STATE_BAD_ARG', '状态上报参数必须是对象');
    }

    const entityId = validateNonEmptyKeyPart(input.entityId, 'entityId');
    const pluginId = validateNonEmptyKeyPart(input.pluginId, 'pluginId');

    let bodyId: string | null = null;
    if (input.bodyId !== undefined) {
      if (typeof input.bodyId !== 'string' || input.bodyId.trim() === '') {
        throw new PlayStateError('STATE_BAD_ARG', 'bodyId 必须是非空字符串');
      }
      bodyId = input.bodyId;
    }

    if (!Array.isArray(input.slots)) {
      throw new PlayStateError('STATE_BAD_ARG', 'slots 必须是数组');
    }
    if (input.slots.length > PLAY_STATE_MAX_SLOTS) {
      throw new PlayStateError(
        'STATE_TOO_MANY_SLOTS',
        `单次上报最多 ${PLAY_STATE_MAX_SLOTS} 个槽，实际 ${input.slots.length}`,
      );
    }

    let rawNotes: readonly unknown[] = [];
    if (input.workingNotes !== undefined) {
      if (!Array.isArray(input.workingNotes)) {
        throw new PlayStateError('STATE_BAD_ARG', 'workingNotes 必须是字符串数组');
      }
      if (input.workingNotes.length > PLAY_STATE_MAX_WORKING_NOTES) {
        throw new PlayStateError(
          'STATE_TOO_MANY_NOTES',
          `单次上报最多 ${PLAY_STATE_MAX_WORKING_NOTES} 条工作备忘，实际 ${input.workingNotes.length}`,
        );
      }
      rawNotes = input.workingNotes;
    }

    const nowMs = this.#now();
    const nowIso = new Date(nowMs).toISOString();
    const key = keyOf(entityId, pluginId);

    // 1. 校验并构造全部状态槽（不修改任何外部状态）
    const slots: PlayStateSlotSnapshot[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < input.slots.length; i += 1) {
      const raw = input.slots[i];
      if (!isPlainObject(raw)) {
        throw new PlayStateError('STATE_BAD_ARG', `slots[${i}] 必须是对象`);
      }
      if (typeof raw['slotId'] !== 'string' || !PLAY_STATE_SLOT_ID_RE.test(raw['slotId'])) {
        throw new PlayStateError(
          'STATE_BAD_ARG',
          `slotId 非法（须匹配 ${PLAY_STATE_SLOT_ID_RE.source}）：${String(raw['slotId'])}`,
        );
      }
      const slotId = raw['slotId'];
      if (seen.has(slotId)) {
        throw new PlayStateError('STATE_BAD_ARG', `同一次上报里 slotId 重复：${slotId}`);
      }
      seen.add(slotId);

      if (typeof raw['title'] !== 'string') {
        throw new PlayStateError('STATE_BAD_ARG', `slots[${i}].title 必须是字符串`);
      }
      if (typeof raw['text'] !== 'string') {
        throw new PlayStateError('STATE_BAD_ARG', `slots[${i}].text 必须是字符串`);
      }

      const ttlRaw = raw['ttlMs'];
      let ttl = DEFAULT_SLOT_TTL_MS;
      if (ttlRaw !== undefined && ttlRaw !== null) {
        if (typeof ttlRaw !== 'number' || !Number.isFinite(ttlRaw)) {
          throw new PlayStateError('STATE_BAD_ARG', `slots[${i}].ttlMs 必须是有限数字`);
        }
        ttl = Math.min(MAX_SLOT_TTL_MS, Math.max(MIN_SLOT_TTL_MS, Math.trunc(ttlRaw)));
      }

      slots.push({
        slotId,
        title: clipCodePoints(raw['title'], PLAY_STATE_SLOT_TITLE_MAX_CHARS),
        text: clipCodePoints(raw['text'], PLAY_STATE_SLOT_TEXT_MAX_CHARS),
        updatedAt: nowIso,
        expiresAt: new Date(nowMs + ttl).toISOString(),
      });
    }

    // 2. 校验并裁剪工作备忘
    const workingNotes: string[] = [];
    for (let i = 0; i < rawNotes.length; i += 1) {
      const note = rawNotes[i];
      if (typeof note !== 'string') {
        throw new PlayStateError('STATE_BAD_ARG', `workingNotes[${i}] 必须是字符串`);
      }
      workingNotes.push(clipCodePoints(note, PLAY_STATE_WORKING_NOTE_MAX_CHARS));
    }

    // 3. 校验活动并计算持续起始时刻（先不写回 #activityStart）
    let activity: PlayStateActivitySnapshot | null = null;
    let nextActivityStart: ActivityStartRecord | null = null;
    if (input.activity !== null) {
      if (!isPlainObject(input.activity)) {
        throw new PlayStateError('STATE_BAD_ARG', 'activity 必须是对象或 null');
      }
      const rawName = input.activity['name'];
      const rawState = input.activity['state'];
      if (typeof rawName !== 'string' || rawName.trim() === '') {
        throw new PlayStateError('STATE_BAD_ARG', 'activity.name 必须是非空字符串');
      }
      if (codePointLength(rawName) > PLAY_STATE_ACTIVITY_NAME_MAX_CHARS) {
        throw new PlayStateError(
          'STATE_BAD_ARG',
          `activity.name 最多 ${PLAY_STATE_ACTIVITY_NAME_MAX_CHARS} 码点`,
        );
      }
      if (typeof rawState !== 'string') {
        throw new PlayStateError('STATE_BAD_ARG', 'activity.state 必须是字符串');
      }
      const rawScope = input.activity['scope'];
      let scope: PlayStateActivityScope | undefined;
      if (rawScope !== undefined) {
        if (typeof rawScope !== 'string' || !VALID_ACTIVITY_SCOPES.has(rawScope as PlayStateActivityScope)) {
          throw new PlayStateError('STATE_BAD_ARG', 'activity.scope 必须是 foreground / background / idle');
        }
        scope = rawScope as PlayStateActivityScope;
      }

      const prev = this.#activityStart.get(key);
      const sameBody =
        prev !== undefined &&
        (bodyId === null || prev.bodyId === null || prev.bodyId === bodyId);
      const startedAtMs =
        prev !== undefined && prev.name === rawName && sameBody ? prev.startedAtMs : nowMs;
      nextActivityStart = { name: rawName, bodyId, startedAtMs };
      activity = {
        name: rawName,
        state: clipCodePoints(rawState, PLAY_STATE_ACTIVITY_STATE_MAX_CHARS),
        startedAt: new Date(startedAtMs).toISOString(),
        ...(scope !== undefined ? { scope } : {}),
      };
    }

    // ---- 所有校验通过，原子提交 ----
    if (nextActivityStart !== null) {
      this.#activityStart.set(key, nextActivityStart);
    } else {
      this.#activityStart.delete(key);
    }

    const digest = buildStateChangeDigest(activity, slots, workingNotes);
    const prevChange = this.#lastChangeAt.get(key);
    if (prevChange === undefined || prevChange.digest !== digest) {
      this.#lastChangeAt.set(key, { digest, changedAtMs: nowMs });
    }

    this.#snapshots.set(key, {
      entityId,
      pluginId,
      bodyId,
      activity,
      slots,
      workingNotes,
      reportedAt: nowIso,
    });
  }

  /** 查询指定 `(entityId, pluginId)` 的实时活动分类及最近实质变化时间。 */
  getActivityProgress(
    entityId: string,
    pluginId: string,
    nowMs = this.#now(),
  ): {
    readonly scope: PlayStateActivityScope;
    readonly activityName: string | null;
    readonly startedAtMs: number | null;
    readonly lastChangedAtMs: number | null;
  } {
    const key = keyOf(entityId, pluginId);
    const snapshot = this.#snapshots.get(key);
    if (snapshot === undefined) {
      return { scope: 'idle', activityName: null, startedAtMs: null, lastChangedAtMs: null };
    }
    const live = this.#live(snapshot, nowMs);
    const act = live.activity;
    if (act === null) {
      return { scope: 'idle', activityName: null, startedAtMs: null, lastChangedAtMs: null };
    }
    const nameNorm = act.name.trim().toLowerCase();
    const stateNorm = act.state.trim().toLowerCase();
    const scope: PlayStateActivityScope =
      act.scope ?? (nameNorm === 'idle' || stateNorm === 'idle' ? 'idle' : 'background');
    const startedMs = Date.parse(act.startedAt);
    const changeRec = this.#lastChangeAt.get(key);
    return {
      scope,
      activityName: act.name,
      startedAtMs: Number.isFinite(startedMs) ? startedMs : null,
      lastChangedAtMs: changeRec?.changedAtMs ?? (Number.isFinite(startedMs) ? startedMs : null),
    };
  }

  /** 按当前时刻剔除过期项，并计算精确的 `expired` 与 `hadContent` 事实字段。 */
  #live(snapshot: PlayStateSnapshot, nowMs: number): LivePlayStateSnapshot {
    const liveSlots = snapshot.slots.filter((s) => {
      const at = Date.parse(s.expiresAt);
      return Number.isFinite(at) && at > nowMs;
    });

    const reportedAtMs = Date.parse(snapshot.reportedAt);
    const snapshotFresh =
      Number.isFinite(reportedAtMs) && nowMs - reportedAtMs <= DEFAULT_SLOT_TTL_MS;

    const activity = snapshot.activity !== null && snapshotFresh ? snapshot.activity : null;
    const workingNotes = snapshotFresh || liveSlots.length > 0 ? snapshot.workingNotes : [];

    const hadContent =
      snapshot.slots.length > 0 ||
      snapshot.activity !== null ||
      snapshot.workingNotes.length > 0;
    const hasContentNow =
      liveSlots.length > 0 || activity !== null || workingNotes.length > 0;
    const expired = hadContent && !hasContentNow;

    return {
      ...snapshot,
      activity,
      slots: liveSlots,
      workingNotes,
      expired,
      hadContent,
    };
  }

  /** 读取指定 `(entityId, pluginId)` 的实时快照；未上报过返回 `null`。 */
  read(entityId: string, pluginId: string): LivePlayStateSnapshot | null {
    const snapshot = this.#snapshots.get(keyOf(entityId, pluginId));
    if (snapshot === undefined) return null;
    return this.#live(snapshot, this.#now());
  }

  /** 某 `(entityId, pluginId)` 是否上报过快照。 */
  has(entityId: string, pluginId: string): boolean {
    return this.#snapshots.has(keyOf(entityId, pluginId));
  }

  /**
   * 按实体读取当前最相关的实时快照。
   *
   * 选主规则（按档位依次回退，每档内按 `reportedAt DESC → 存活槽数 DESC → pluginId ASC`）：
   *   1. 未过期且处于 30s 默认新鲜窗口内（`!live.expired && fresh`，含最新空闲态）；
   *   2. 未过期且仍有自定义长 TTL 存活槽（`!live.expired && live.slots.length > 0`）；
   *   3. 否则回退至全部候选，返回 `reportedAt` 最新的一份，避免陈旧空快照掩盖较晚出现的已过期状态。
   */
  readByEntity(entityId: string): LivePlayStateSnapshot | null {
    const prefix = `${entityId}\u0000`;
    const nowMs = this.#now();

    const candidates: Array<{
      readonly live: LivePlayStateSnapshot;
      readonly atMs: number;
      readonly fresh: boolean;
    }> = [];

    for (const [key, snapshot] of this.#snapshots) {
      if (!key.startsWith(prefix)) continue;
      const at = Date.parse(snapshot.reportedAt);
      const atMs = Number.isFinite(at) ? at : 0;
      const fresh = atMs > 0 && nowMs - atMs <= DEFAULT_SLOT_TTL_MS;
      const live = this.#live(snapshot, nowMs);
      candidates.push({ live, atMs, fresh });
    }

    if (candidates.length === 0) return null;

    const freshAlive = candidates.filter((c) => !c.live.expired && c.fresh);
    const longLivedAlive = candidates.filter((c) => !c.live.expired && c.live.slots.length > 0);

    const pool =
      freshAlive.length > 0
        ? freshAlive
        : longLivedAlive.length > 0
          ? longLivedAlive
          : candidates;

    pool.sort((a, b) => {
      if (b.atMs !== a.atMs) return b.atMs - a.atMs;
      if (b.live.slots.length !== a.live.slots.length) {
        return b.live.slots.length - a.live.slots.length;
      }
      return a.live.pluginId.localeCompare(b.live.pluginId);
    });

    const chosen = pool[0];
    return chosen === undefined ? null : chosen.live;
  }

  /**
   * 身体绑定正式提交后的快照对账：
   *   - 若槽中残留与新 `bodyId` 不同的旧身体快照，立即驱逐；
   *   - 若 `join()` 尾部预上报了省略 `bodyId`（`bodyId === null`）的快照，
   *     为其补绑正式 `bodyId`，防止旧身体异步清理时误删新身体快照。
   */
  reconcileBoundBody(entityId: string, pluginId: string, bodyId: string): void {
    const key = keyOf(entityId, pluginId);
    const existing = this.#snapshots.get(key);
    if (existing !== undefined) {
      if (existing.bodyId !== null && existing.bodyId !== bodyId) {
        this.#snapshots.delete(key);
        this.#activityStart.delete(key);
        this.#lastChangeAt.delete(key);
        return;
      }
      if (existing.bodyId === null) {
        this.#snapshots.set(key, { ...existing, bodyId });
      }
    }
    const prevAct = this.#activityStart.get(key);
    if (prevAct !== undefined) {
      if (prevAct.bodyId !== null && prevAct.bodyId !== bodyId) {
        this.#activityStart.delete(key);
      } else if (prevAct.bodyId === null) {
        this.#activityStart.set(key, { ...prevAct, bodyId });
      }
    }
  }

  /**
   * 清理指定 `(entityId, pluginId)` 的状态快照。
   * 若传入 `bodyId`，仅当当前存储的快照属于该 `bodyId`（或未记录 `bodyId`）时才删除，
   * 避免旧连接异步 teardown 误删重连后的新身体状态。
   */
  clearByPlugin(entityId: string, pluginId: string, bodyId?: string): void {
    const key = keyOf(entityId, pluginId);
    if (bodyId !== undefined) {
      const existing = this.#snapshots.get(key);
      if (existing !== undefined && existing.bodyId !== null && existing.bodyId !== bodyId) {
        return;
      }
      const prevAct = this.#activityStart.get(key);
      if (prevAct !== undefined && prevAct.bodyId !== null && prevAct.bodyId !== bodyId) {
        return;
      }
    }
    this.#snapshots.delete(key);
    this.#activityStart.delete(key);
    this.#lastChangeAt.delete(key);
  }

  /** 插件卸载/失活时清理该插件名下全部实体的状态快照。 */
  clearPlugin(pluginId: string): void {
    const suffix = `\u0000${pluginId}`;
    for (const key of [...this.#snapshots.keys()]) {
      if (key.endsWith(suffix)) {
        this.#snapshots.delete(key);
        this.#activityStart.delete(key);
        this.#lastChangeAt.delete(key);
      }
    }
    for (const key of [...this.#activityStart.keys()]) {
      if (key.endsWith(suffix)) {
        this.#activityStart.delete(key);
      }
    }
    for (const key of [...this.#lastChangeAt.keys()]) {
      if (key.endsWith(suffix)) {
        this.#lastChangeAt.delete(key);
      }
    }
  }

  /** 实体离场/删除时清理该实体名下全部插件的状态快照。 */
  clearEntity(entityId: string): void {
    const prefix = `${entityId}\u0000`;
    for (const key of [...this.#snapshots.keys()]) {
      if (key.startsWith(prefix)) {
        this.#snapshots.delete(key);
        this.#activityStart.delete(key);
        this.#lastChangeAt.delete(key);
      }
    }
    for (const key of [...this.#activityStart.keys()]) {
      if (key.startsWith(prefix)) {
        this.#activityStart.delete(key);
      }
    }
    for (const key of [...this.#lastChangeAt.keys()]) {
      if (key.startsWith(prefix)) {
        this.#lastChangeAt.delete(key);
      }
    }
  }

  /** 清空全部内存状态（如 `@wisp/play` 卸载时）。 */
  clearAll(): void {
    this.#snapshots.clear();
    this.#activityStart.clear();
    this.#lastChangeAt.clear();
  }
}
