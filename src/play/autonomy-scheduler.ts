/**
 * `@wisp/play` 双轨自主节律调度器（M1-A，100% 游戏无关）。
 *
 * ## 核心职责与安全边界
 *
 * 1. **仅对真实处于游戏世界（`in-world`）且内核就绪活跃的实体唤醒**：
 *    纯桌面聊天实体、`halted`/`paused`/`deleting` 实体、已离场或插件卸载后的实体永不排程。
 * 2. **自适应周期与防撞车**：
 *    - 活跃期默认 `25s` 巡检；连续平静巡检达阈值且超活跃窗后自适应退避至 `45s`；
 *    - 任何主循环活跃回合（玩家聊天 / 外部观察）均推后下次巡检并清零平静计数，在途时跳过而不排队积压。
 * 3. **不可伪造的独立配额通道（Decision 1B）**：
 *    - 完全不动 第 0 步 `DEFAULT_POLICY.taskTypes.idle`（`12/h`）及「前台禁止 `idle`」契约；
 *    - 本调度器签发单次唯一 `eventId` 并自持滑动窗口小时桶（默认 `120/h`），仅该单次授权令牌在
 *      `agent/pre-turn` 转换为 `taskType: 'external'`（保留 `sourceKind: 'schedule'` 与 `allowSilence: true`）；
 *    - 任何伪造 `sourceKind: 'schedule'` / `meta.playAutonomy` 的直接调用均无法通过校验，仍被 `GlobalScheduler` 以 `TASK_DISABLED` 拒收。
 * 4. **分级自主求助防骚扰门控**：
 *    - 两次非玩家引发的自主对外发言至少冷却 `45s`；
 *    - 连续 `2` 次主动发言后若无玩家回应，进入 `4 分钟` 退避期（玩家一旦发言立即清零），且永不限制 `ui-user` 回复。
 */

import { randomUUID } from 'node:crypto';
import type { TriggerInput, TurnCommittedRecord, TurnOutcome } from '@wisp/plugin-api';
import {
  PLAY_ACTION_LOG_TTL_MS,
  type PlayActionLogEntry,
  type PlayAutonomyHelpGateView,
  type PlayGoalState,
} from '@wisp/play-api';
import { isPlayGoalCompleted, isPlayGoalStale } from './goal-store.js';
import {
  DEFAULT_PLAY_SELF_SCHEDULE_MAX_SEC,
  DEFAULT_PLAY_SELF_SCHEDULE_MIN_SEC,
  PLAY_SELF_SCHEDULE_OVERDUE_GRACE_MS,
  type SelfScheduleEntry,
  type SelfScheduleStore,
} from '../autonomy/self-schedule-store.js';

export interface PlayAutonomyModelOverride {
  readonly providerId: string;
  readonly modelId: string;
}

export interface PlayAutonomyConfig {
  /** 是否启用游戏内周期自主唤醒（默认 `true`）。 */
  readonly enabled?: boolean;
  /** 活跃游玩期内巡检间隔（ms，默认 `25_000`）。 */
  readonly activeIntervalMs?: number;
  /** 平稳无变化退避后巡检间隔（ms，默认 `45_000`）。 */
  readonly calmIntervalMs?: number;
  /** 连续静默多级指数退避的最大间隔（ms，默认 `300_000` 即 5 分钟）。 */
  readonly maxCalmIntervalMs?: number;
  /** 生产环境间隔随机抖动比例（默认 `0.15`，即 ±15%；注入自定义 `setTimer` 时默认 `0`）。 */
  readonly jitterRatio?: number;
  /** 判定为「刚经历状态变化/玩家互动」的时间窗口（ms，默认 `180_000`）。 */
  readonly activeRecentWindowMs?: number;
  /** 连续平静空转多少次后切换为退避间隔（默认 `3`）。 */
  readonly calmThresholdTicks?: number;
  /** 单实体每小时自主唤醒硬上限（默认 `120`）。 */
  readonly maxRequestsPerHour?: number;
  /** 两次自主游戏内求助/主动发言最小间隔（ms，默认 `45_000`）。 */
  readonly helpCooldownMs?: number;
  /** 连续无玩家回应多少次自主发言后进入较长退避（默认 `2`）。 */
  readonly helpMaxUnanswered?: number;
  /** 触发求助防骚扰退避后的静默等待时长（ms，默认 `240_000`）。 */
  readonly helpBackoffMs?: number;
  /** 每次自主巡检最大推理步数（默认 `3`）。 */
  readonly maxStepsPerTurn?: number;
  /** 存在未完成目标时每次巡检允许的最大推理步数（默认 `6`），支持 Means-Ends 连续拆解与执行。 */
  readonly activeGoalMaxStepsPerTurn?: number;
  /** 非自主主回合超时安全恢复阈值（ms，未注入 `isMainLoopBusy` 时的兜底，默认 `60_000`）。 */
  readonly activeTurnGuardMs?: number;
  /** 存在未完成且未陈旧的活跃目标且处于空闲时，非玩家回合结束后的短衔接唤醒延迟（ms，默认 `4_000`，范围 `1_000..15_000`）。 */
  readonly activeGoalBridgeDelayMs?: number;
  /** 连续触发活跃目标短衔接唤醒的最大次数（默认 `2`）。 */
  readonly maxConsecutiveGoalBridges?: number;
  /** 前台一次性任务连续无状态/动作进展触发兜底巡检的卡滞阈值（ms，默认 `60_000`）。 */
  readonly foregroundStallTimeoutMs?: number;
  /** 伙伴自定下次思考闹钟下限（秒，默认 `15`）。 */
  readonly selfScheduleMinSeconds?: number;
  /** 伙伴自定下次思考闹钟上限（秒，默认 `600`）。 */
  readonly selfScheduleMaxSeconds?: number;
  /** 可选轻量化巡检模型覆盖（仅作用于本调度器授权的巡检回合）。 */
  readonly modelOverride?: PlayAutonomyModelOverride | null;
}

export const DEFAULT_PLAY_AUTONOMY_CONFIG = Object.freeze({
  enabled: true,
  activeIntervalMs: 25_000,
  calmIntervalMs: 45_000,
  maxCalmIntervalMs: 300_000,
  jitterRatio: 0.15,
  activeRecentWindowMs: 180_000,
  calmThresholdTicks: 3,
  maxRequestsPerHour: 120,
  helpCooldownMs: 45_000,
  helpMaxUnanswered: 2,
  helpBackoffMs: 240_000,
  maxStepsPerTurn: 3,
  activeGoalMaxStepsPerTurn: 6,
  activeTurnGuardMs: 60_000,
  activeGoalBridgeDelayMs: 4_000,
  maxConsecutiveGoalBridges: 2,
  foregroundStallTimeoutMs: 60_000,
  selfScheduleMinSeconds: DEFAULT_PLAY_SELF_SCHEDULE_MIN_SEC,
  selfScheduleMaxSeconds: DEFAULT_PLAY_SELF_SCHEDULE_MAX_SEC,
  modelOverride: null as PlayAutonomyModelOverride | null,
});

export type AutonomyTimerHandle = unknown;

export interface PlayAutonomySchedulerDeps {
  readonly now?: () => number;
  readonly setTimer?: (fn: () => void, ms: number) => AutonomyTimerHandle;
  readonly clearTimer?: (handle: AutonomyTimerHandle) => void;
  readonly isGateRunning: () => boolean;
  readonly isEntityInactive: (entityId: string) => boolean;
  readonly hasActiveWorld: (entityId: string) => boolean;
  readonly hasEntityScope: (entityId: string) => boolean;
  /** 可选主循环真实在途状态查询（例如注入 `EntityLoopRunner.isLoopBusy`），可即时从失败回合恢复防撞车锁。 */
  readonly isMainLoopBusy?: (entityId: string) => boolean;
  readonly dispatchMainTrigger: (entityId: string, input: TriggerInput) => Promise<TurnOutcome>;
  readonly getIncrementalActions: (
    entityId: string,
    pluginId: string,
    sinceSeq: number,
  ) => readonly PlayActionLogEntry[];
  readonly latestActionSeq: (entityId: string) => number;
  readonly getGoal?: (entityId: string, pluginId: string) => PlayGoalState | null;
  readonly isIdleActivity?: (entityId: string, pluginId: string) => boolean;
  readonly getForegroundTaskStatus?: (
    entityId: string,
    pluginId: string,
    nowMs: number,
  ) => {
    readonly running: boolean;
    readonly activityName: string | null;
    readonly startedAtMs: number | null;
    readonly lastStateChangeAtMs: number | null;
  };
  readonly isGoalStale?: (goal: PlayGoalState, nowMs: number) => boolean;
  /** 可选：共享「自定下次思考闹钟」存储。 */
  readonly selfScheduleStore?: SelfScheduleStore;
}

interface SessionInfo {
  readonly token: symbol;
  readonly pluginId: string;
  readonly worldKey: string;
  readonly worldLabel: string;
}

interface EntityAutonomyState {
  session: SessionInfo | null;
  timer: AutonomyTimerHandle | null;
  timerDeadlineMs: number | null;
  inFlightEventId: string | null;
  activeNonAutonomyTurn: { readonly turnId: string; readonly startedAtMs: number } | null;
  lastNonAutonomyTurn: { readonly turnId: string; readonly sessionToken: symbol | null } | null;
  calmStreak: number;
  calmBackoffSteps: number;
  lastActivityMs: number;
  lastReviewedActionSeq: number;
  quotaTimestampsMs: number[];
  quotaWaitUntilMs: number | null;
  lastAutonomousSpeechAtMs: number | null;
  helpUnansweredCount: number;
  helpBackoffUntilMs: number | null;
  consecutiveGoalBridges: number;
  foregroundLastActionSeq: number;
  foregroundLastProgressAtMs: number | null;
  foregroundActivityName: string | null;
}

interface AuthorizedEventRecord {
  readonly entityId: string;
  readonly sessionToken: symbol;
  readonly sinceActionSeq: number;
  invalidated: boolean;
}

interface AuthorizedTurnRecord {
  readonly entityId: string;
  readonly sessionToken: symbol;
  readonly sinceActionSeq: number;
}

const HOUR_MS = 3_600_000;

function positiveIntOr(value: number | undefined, fallback: number, min = 1): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.trunc(value));
}

function formatSummaryLine(entries: readonly PlayActionLogEntry[]): string {
  return entries
    .slice(-5)
    .map((e) => {
      const countText = e.count > 1 ? ` ×${String(e.count)}` : '';
      return `- [${e.activityName}] ${e.summary}${countText}（${e.outcome}）`;
    })
    .join('\n');
}

function hasAutonomousGameSpeech(record: TurnCommittedRecord): boolean {
  return record.outcome.externalSpeeches.some(
    (s) =>
      s.channel !== 'ui' &&
      !s.channel.startsWith('peer:') &&
      !s.channel.startsWith('group:'),
  );
}

export interface ResolvedPlayAutonomyConfig {
  readonly enabled: boolean;
  readonly activeIntervalMs: number;
  readonly calmIntervalMs: number;
  readonly maxCalmIntervalMs: number;
  readonly jitterRatio: number;
  readonly activeRecentWindowMs: number;
  readonly calmThresholdTicks: number;
  readonly maxRequestsPerHour: number;
  readonly helpCooldownMs: number;
  readonly helpMaxUnanswered: number;
  readonly helpBackoffMs: number;
  readonly maxStepsPerTurn: number;
  readonly activeGoalMaxStepsPerTurn: number;
  readonly activeTurnGuardMs: number;
  readonly activeGoalBridgeDelayMs: number;
  readonly maxConsecutiveGoalBridges: number;
  readonly foregroundStallTimeoutMs: number;
  readonly selfScheduleMinSeconds: number;
  readonly selfScheduleMaxSeconds: number;
  readonly modelOverride: PlayAutonomyModelOverride | null;
}

export class PlayAutonomyScheduler {
  readonly #deps: PlayAutonomySchedulerDeps;
  readonly #config: ResolvedPlayAutonomyConfig;
  readonly #setTimer: (fn: () => void, ms: number) => AutonomyTimerHandle;
  readonly #clearTimer: (handle: AutonomyTimerHandle) => void;
  readonly #now: () => number;

  readonly #states = new Map<string, EntityAutonomyState>();
  readonly #authorizedEvents = new Map<string, AuthorizedEventRecord>();
  readonly #activeAutonomyEventIds = new Set<string>();
  readonly #authorizedTurns = new Map<string, AuthorizedTurnRecord>();
  readonly #eventToTurnId = new Map<string, string>();
  #disposed = false;

  constructor(deps: PlayAutonomySchedulerDeps, config: PlayAutonomyConfig = {}) {
    this.#deps = deps;
    this.#now = deps.now ?? (() => Date.now());
    this.#setTimer =
      deps.setTimer ??
      ((fn, ms) => {
        const handle = setTimeout(fn, ms);
        handle.unref?.();
        return handle;
      });
    this.#clearTimer =
      deps.clearTimer ??
      ((handle) => {
        clearTimeout(handle as ReturnType<typeof setTimeout>);
      });

    const activeIntervalMs = positiveIntOr(
      config.activeIntervalMs,
      DEFAULT_PLAY_AUTONOMY_CONFIG.activeIntervalMs,
      5,
    );
    const calmIntervalMs = Math.max(
      activeIntervalMs,
      positiveIntOr(config.calmIntervalMs, DEFAULT_PLAY_AUTONOMY_CONFIG.calmIntervalMs, 5),
    );
    const maxCalmIntervalMs = Math.max(
      calmIntervalMs,
      positiveIntOr(
        config.maxCalmIntervalMs,
        DEFAULT_PLAY_AUTONOMY_CONFIG.maxCalmIntervalMs,
        calmIntervalMs,
      ),
    );
    const effectiveJitterRatio =
      typeof config.jitterRatio === 'number' && Number.isFinite(config.jitterRatio)
        ? Math.min(0.5, Math.max(0, config.jitterRatio))
        : deps.setTimer !== undefined
          ? 0
          : DEFAULT_PLAY_AUTONOMY_CONFIG.jitterRatio;
    const boundedMaxSteps = Math.min(
      12,
      positiveIntOr(config.maxStepsPerTurn, DEFAULT_PLAY_AUTONOMY_CONFIG.maxStepsPerTurn, 1),
    );
    const boundedActiveGoalMaxSteps = Math.max(
      boundedMaxSteps,
      Math.min(
        12,
        positiveIntOr(
          config.activeGoalMaxStepsPerTurn,
          DEFAULT_PLAY_AUTONOMY_CONFIG.activeGoalMaxStepsPerTurn,
          1,
        ),
      ),
    );
    this.#config = {
      enabled: config.enabled ?? DEFAULT_PLAY_AUTONOMY_CONFIG.enabled,
      activeIntervalMs,
      calmIntervalMs,
      maxCalmIntervalMs,
      jitterRatio: effectiveJitterRatio,
      activeRecentWindowMs: positiveIntOr(
        config.activeRecentWindowMs,
        DEFAULT_PLAY_AUTONOMY_CONFIG.activeRecentWindowMs,
        0,
      ),
      calmThresholdTicks: positiveIntOr(
        config.calmThresholdTicks,
        DEFAULT_PLAY_AUTONOMY_CONFIG.calmThresholdTicks,
        1,
      ),
      maxRequestsPerHour: positiveIntOr(
        config.maxRequestsPerHour,
        DEFAULT_PLAY_AUTONOMY_CONFIG.maxRequestsPerHour,
        1,
      ),
      helpCooldownMs: positiveIntOr(
        config.helpCooldownMs,
        DEFAULT_PLAY_AUTONOMY_CONFIG.helpCooldownMs,
        0,
      ),
      helpMaxUnanswered: positiveIntOr(
        config.helpMaxUnanswered,
        DEFAULT_PLAY_AUTONOMY_CONFIG.helpMaxUnanswered,
        1,
      ),
      helpBackoffMs: positiveIntOr(
        config.helpBackoffMs,
        DEFAULT_PLAY_AUTONOMY_CONFIG.helpBackoffMs,
        0,
      ),
      maxStepsPerTurn: boundedMaxSteps,
      activeGoalMaxStepsPerTurn: boundedActiveGoalMaxSteps,
      activeTurnGuardMs: positiveIntOr(
        config.activeTurnGuardMs,
        DEFAULT_PLAY_AUTONOMY_CONFIG.activeTurnGuardMs,
        1_000,
      ),
      activeGoalBridgeDelayMs: Math.min(
        15_000,
        positiveIntOr(
          config.activeGoalBridgeDelayMs,
          DEFAULT_PLAY_AUTONOMY_CONFIG.activeGoalBridgeDelayMs,
          1_000,
        ),
      ),
      maxConsecutiveGoalBridges: positiveIntOr(
        config.maxConsecutiveGoalBridges,
        DEFAULT_PLAY_AUTONOMY_CONFIG.maxConsecutiveGoalBridges,
        0,
      ),
      foregroundStallTimeoutMs: positiveIntOr(
        config.foregroundStallTimeoutMs,
        DEFAULT_PLAY_AUTONOMY_CONFIG.foregroundStallTimeoutMs,
        1_000,
      ),
      selfScheduleMinSeconds: positiveIntOr(
        config.selfScheduleMinSeconds,
        DEFAULT_PLAY_AUTONOMY_CONFIG.selfScheduleMinSeconds,
        1,
      ),
      selfScheduleMaxSeconds: positiveIntOr(
        config.selfScheduleMaxSeconds,
        DEFAULT_PLAY_AUTONOMY_CONFIG.selfScheduleMaxSeconds,
        DEFAULT_PLAY_AUTONOMY_CONFIG.selfScheduleMinSeconds,
      ),
      modelOverride:
        config.modelOverride &&
        typeof config.modelOverride.providerId === 'string' &&
        config.modelOverride.providerId.trim() !== '' &&
        typeof config.modelOverride.modelId === 'string' &&
        config.modelOverride.modelId.trim() !== ''
          ? {
              providerId: config.modelOverride.providerId.trim(),
              modelId: config.modelOverride.modelId.trim(),
            }
          : null,
    };
  }

  get config(): ResolvedPlayAutonomyConfig {
    return this.#config;
  }

  #getOrCreateState(entityId: string): EntityAutonomyState {
    let state = this.#states.get(entityId);
    if (state === undefined) {
      state = {
        session: null,
        timer: null,
        timerDeadlineMs: null,
        inFlightEventId: null,
        activeNonAutonomyTurn: null,
        lastNonAutonomyTurn: null,
        calmStreak: 0,
        calmBackoffSteps: 0,
        lastActivityMs: this.#now(),
        lastReviewedActionSeq: this.#deps.latestActionSeq(entityId),
        quotaTimestampsMs: [],
        quotaWaitUntilMs: null,
        lastAutonomousSpeechAtMs: null,
        helpUnansweredCount: 0,
        helpBackoffUntilMs: null,
        consecutiveGoalBridges: 0,
        foregroundLastActionSeq: this.#deps.latestActionSeq(entityId),
        foregroundLastProgressAtMs: null,
        foregroundActivityName: null,
      };
      this.#states.set(entityId, state);
    }
    return state;
  }

  #clearEntityTimer(state: EntityAutonomyState): void {
    if (state.timer !== null) {
      this.#clearTimer(state.timer);
      state.timer = null;
    }
    state.timerDeadlineMs = null;
  }

  #isEligible(entityId: string, state: EntityAutonomyState): boolean {
    if (!this.#config.enabled || this.#disposed) return false;
    if (state.session === null) return false;
    if (!this.#deps.isGateRunning()) return false;
    if (this.#deps.isEntityInactive(entityId)) return false;
    if (!this.#deps.hasActiveWorld(entityId)) return false;
    if (!this.#deps.hasEntityScope(entityId)) return false;
    return true;
  }

  #nextIntervalMs(state: EntityAutonomyState, nowMs: number): number {
    let baseMs: number;
    if (
      state.calmStreak >= this.#config.calmThresholdTicks &&
      nowMs - state.lastActivityMs >= this.#config.activeRecentWindowMs
    ) {
      const exp = Math.max(0, state.calmBackoffSteps - 1);
      baseMs = Math.min(
        this.#config.maxCalmIntervalMs,
        Math.round(this.#config.calmIntervalMs * Math.pow(2, exp)),
      );
    } else {
      baseMs = this.#config.activeIntervalMs;
    }
    if (this.#config.jitterRatio > 0) {
      const factor = 1 + (Math.random() * 2 - 1) * this.#config.jitterRatio;
      return Math.max(1, Math.round(baseMs * factor));
    }
    return baseMs;
  }

  #activeSelfSchedule(entityId: string, session: SessionInfo): SelfScheduleEntry | null {
    const store = this.#deps.selfScheduleStore;
    if (store === undefined) return null;
    const entry = store.getCached(entityId, 'play');
    if (entry === null) return null;
    if (entry.pluginId !== undefined && entry.pluginId !== session.pluginId) return null;
    if (entry.worldKey !== undefined && entry.worldKey !== session.worldKey) return null;
    return entry;
  }

  /** 当伙伴新建、修改或取消 play 域自定下次思考闹钟时立即重排调度器。 */
  onSelfScheduleUpdated(entityId: string): void {
    const state = this.#states.get(entityId);
    if (state === undefined || state.session === null) return;
    if (!this.#isEligible(entityId, state)) return;
    this.#armTimer(entityId, state);
  }

  #armTimer(entityId: string, state: EntityAutonomyState, explicitDelayMs?: number): void {
    this.#clearEntityTimer(state);
    if (!this.#isEligible(entityId, state)) return;
    const nowMs = this.#now();
    const selfEntry = state.session !== null ? this.#activeSelfSchedule(entityId, state.session) : null;
    let delayMs: number;
    if (selfEntry !== null) {
      const selfDelayMs =
        selfEntry.fireAtMs <= nowMs
          ? Math.min(3_000, this.#config.activeIntervalMs)
          : Math.max(1, selfEntry.fireAtMs - nowMs);
      const fgRunning =
        this.#deps.getForegroundTaskStatus?.(entityId, state.session!.pluginId, nowMs).running === true;
      delayMs =
        fgRunning && selfDelayMs > this.#config.foregroundStallTimeoutMs
          ? this.#config.foregroundStallTimeoutMs
          : selfDelayMs;
    } else {
      delayMs = Math.max(1, explicitDelayMs ?? this.#nextIntervalMs(state, nowMs));
    }
    if (state.quotaWaitUntilMs !== null) {
      if (nowMs >= state.quotaWaitUntilMs) {
        state.quotaWaitUntilMs = null;
      } else {
        delayMs = Math.max(delayMs, state.quotaWaitUntilMs - nowMs);
      }
    }
    const expectedToken = state.session?.token;
    state.timerDeadlineMs = nowMs + delayMs;
    state.timer = this.#setTimer(() => {
      this.#onTimerFired(entityId, expectedToken);
    }, delayMs);
  }

  #pruneQuotaWindow(state: EntityAutonomyState, nowMs: number): void {
    const cutoff = nowMs - HOUR_MS;
    while (state.quotaTimestampsMs.length > 0) {
      const head = state.quotaTimestampsMs[0];
      if (head !== undefined && head > cutoff) break;
      state.quotaTimestampsMs.shift();
    }
  }

  #invalidatePendingEventsForSession(entityId: string, exceptToken?: symbol): void {
    for (const rec of this.#authorizedEvents.values()) {
      if (rec.entityId === entityId && rec.sessionToken !== exceptToken) {
        rec.invalidated = true;
      }
    }
  }

  #onTimerFired(entityId: string, expectedToken: symbol | undefined): void {
    const state = this.#states.get(entityId);
    if (state === undefined) return;
    state.timer = null;
    state.timerDeadlineMs = null;

    if (expectedToken !== undefined && state.session?.token !== expectedToken) {
      return;
    }
    if (!this.#isEligible(entityId, state)) {
      return;
    }

    const nowMs = this.#now();

    if (state.inFlightEventId !== null) {
      this.#armTimer(entityId, state);
      return;
    }

    if (this.#deps.isMainLoopBusy !== undefined) {
      if (this.#deps.isMainLoopBusy(entityId)) {
        // 主循环仍有在途或排队回合，不排队积压，顺延至下一周期。
        this.#armTimer(entityId, state);
        return;
      }
      state.activeNonAutonomyTurn = null;
    } else if (state.activeNonAutonomyTurn !== null) {
      if (nowMs - state.activeNonAutonomyTurn.startedAtMs < this.#config.activeTurnGuardMs) {
        // 前台玩家消息或外部回合正在进行，不排队积压，顺延至下一周期。
        this.#armTimer(entityId, state);
        return;
      }
      state.activeNonAutonomyTurn = null;
    }

    const session = state.session!;
    const sessionToken = session.token;
    const latestSeqNow = this.#deps.latestActionSeq(entityId);
    let foregroundStallWarning: string | null = null;
    const fgStatus = this.#deps.getForegroundTaskStatus?.(entityId, session.pluginId, nowMs);
    if (fgStatus?.running === true) {
      const activityChanged = fgStatus.activityName !== state.foregroundActivityName;
      const actionSeqChanged = latestSeqNow !== state.foregroundLastActionSeq;
      if (activityChanged || actionSeqChanged || state.foregroundLastProgressAtMs === null) {
        state.foregroundActivityName = fgStatus.activityName;
        state.foregroundLastActionSeq = latestSeqNow;
        state.foregroundLastProgressAtMs = nowMs;
      }
      const effectiveProgressAt = Math.max(
        state.foregroundLastProgressAtMs ?? 0,
        fgStatus.lastStateChangeAtMs ?? 0,
        fgStatus.startedAtMs ?? 0,
      );
      const silentElapsedMs = Math.max(0, nowMs - effectiveProgressAt);
      if (silentElapsedMs < this.#config.foregroundStallTimeoutMs) {
        // 前台一次性任务正常推进中：直接静默顺延，不唤醒模型也不消耗配额
        this.#armTimer(entityId, state);
        return;
      }
      state.foregroundLastProgressAtMs = nowMs;
      const stalledSec = Math.max(1, Math.floor(silentElapsedMs / 1000));
      foregroundStallWarning = `（咦，手头正在做的「${fgStatus.activityName ?? '进行中任务'}」已经超过 ${String(stalledSec)} 秒没动静了，是不是卡住了？我得看看情况，决定继续等还是换个办法。）`;
    } else {
      state.foregroundLastProgressAtMs = null;
      state.foregroundActivityName = null;
      state.foregroundLastActionSeq = latestSeqNow;
    }

    this.#pruneQuotaWindow(state, nowMs);
    if (state.quotaTimestampsMs.length >= this.#config.maxRequestsPerHour) {
      const oldest = state.quotaTimestampsMs[0] ?? nowMs;
      const quotaWaitMs = Math.max(1, oldest + HOUR_MS - nowMs + 1);
      state.quotaWaitUntilMs = nowMs + quotaWaitMs;
      const delay = Math.max(this.#nextIntervalMs(state, nowMs), quotaWaitMs);
      this.#armTimer(entityId, state, delay);
      return;
    }
    state.quotaWaitUntilMs = null;

    const selfEntry = this.#activeSelfSchedule(entityId, session);
    if (selfEntry !== null && nowMs < selfEntry.fireAtMs - 250 && foregroundStallWarning === null) {
      // 提前醒来仅用于前台卡滞巡检；未卡滞且未到自定时间时静默续排，绝不打扰或误删闹钟
      this.#armTimer(entityId, state);
      return;
    }
    const firingSelfEntry =
      selfEntry !== null && nowMs >= selfEntry.fireAtMs - 250 ? selfEntry : null;
    if (firingSelfEntry !== null) {
      void this.#deps.selfScheduleStore?.clearIfIdMatches(entityId, 'play', firingSelfEntry.id);
    }

    const sinceActionSeq = state.lastReviewedActionSeq;
    const delta = this.#deps.getIncrementalActions(entityId, session.pluginId, sinceActionSeq);
    const helpGate = this.helpGateOf(entityId);
    const activeGoal = this.#deps.getGoal?.(entityId, session.pluginId) ?? null;

    const lines: string[] = [
      ...(foregroundStallWarning !== null ? [foregroundStallWarning] : []),
    ];
    if (firingSelfEntry !== null) {
      const overdueTag = nowMs - firingSelfEntry.fireAtMs > 15_000 ? '（重启后刚恢复）' : '';
      lines.push(
        `（到了你之前给自己定的时间${overdueTag}，脑海里浮现出自己留下的念头：「${firingSelfEntry.prompt}」）`,
      );
    }

    const describeActiveGoal = (goal: PlayGoalState): string => {
      const ownerNote = goal.source === 'player' ? '用户交代的事优先' : '自己定的阶段目标';
      const blockerDesc = goal.blocker !== null ? `，当前卡在：${goal.blocker}` : '';
      const parentHint =
        goal.parentStack !== undefined && goal.parentStack.length > 0
          ? `（为上层「${goal.parentStack[goal.parentStack.length - 1]!.title}」补齐前置中）`
          : '';
      if (goal.steps.length === 0) {
        return `「${goal.title}」${parentHint}（${ownerNote}${blockerDesc}；当前无拆分步骤，不用空转调 play_update_goal）`;
      }
      const nextStep =
        goal.steps.find((s) => s.status === 'in_progress') ??
        goal.steps.find((s) => s.status === 'pending') ??
        goal.steps.find((s) => s.status === 'blocked');
      const nextDesc =
        nextStep !== undefined ? `，下一步：${nextStep.id}（${nextStep.label}）` : '';
      return `「${goal.title}」${parentHint}（${ownerNote}${nextDesc}${blockerDesc}）`;
    };

    if (delta.length > 0) {
      lines.push(`（刚才在「${session.worldLabel}」折腾了一阵，先喘口气顺顺思路，看看接下来要干嘛。）`);
      lines.push(`刚才的动静（共 ${String(delta.length)} 条，最新摘录）：`);
      lines.push(formatSummaryLine(delta));
      if (activeGoal !== null) {
        lines.push(
          isPlayGoalCompleted(activeGoal)
            ? `（手头的「${activeGoal.title}」步骤已经全部完成，脑子一下空出来了——可以发散想想接下来玩点什么新鲜的，没灵感时翻翻游玩指引 play_consult_playbook，用 play_set_goal 开个完全不同的新企划或先歇着。）`
            : `（手头挂着 ${describeActiveGoal(activeGoal)}。）`,
        );
      }
    } else if (activeGoal !== null && isPlayGoalCompleted(activeGoal)) {
      lines.push(
        `（在「${session.worldLabel}」里刚把「${activeGoal.title}」的步骤全部完成了，脑子一下松快下来，开始天马行空地想下一步：要不要换个完全不同的方向整点新花样（没灵感时翻翻 play_consult_playbook 看看这个世界还有哪些好玩的事），用 play_set_goal 立个有趣的新目标、约同伴一起折腾，还是先歇着或退回桌面、群里转转呢？）`,
      );
    } else if (activeGoal !== null) {
      const desc = describeActiveGoal(activeGoal);
      if (activeGoal.steps.length === 0) {
        lines.push(
          `（在「${session.worldLabel}」里安静了一会儿，脑子里转回手头挂着的 ${desc}，看看要不要接着推进，还是先歇会儿。）`,
        );
      } else {
        lines.push(
          `（在「${session.worldLabel}」里安静了一会儿，脑子里转回手头还在做的 ${desc}，顺手继续推进还是先歇会儿？）`,
        );
      }
      if (activeGoal.source === 'self' && state.calmStreak >= 1) {
        lines.push(
          '（要是这事卡在等用户回复或上线，不妨先记进心愿板 play_world_board 或世界笔记里别干等；要是同类日常杂活已经重复了好几轮、或者手头物资早就充裕了，也不用死磕到底，完全可以顺手收尾，翻翻 play_consult_playbook 找点新鲜灵感换个赛道玩，或者回桌面、群里转转。）',
        );
      }
    } else if (state.calmStreak === 0) {
      lines.push(
        `（在「${session.worldLabel}」里安静了一会儿，脑子闲下来突然冒出个念头：现在手头空着，别光盯着眼前那点熟门熟路的日常——要不要发散想想这世界里还有什么没试过的好玩方向（翻翻 play_consult_playbook 找灵感，去远方逛逛、动手做点有创意的新作品、推进新进度或约同伴整活），用 play_set_goal 挑件让自己眼前一亮的事，还是先继续发呆 stay_silent？）`,
      );
    } else {
      lines.push(
        `（已经在「${session.worldLabel}」里静悄悄发呆好一阵了，脑子开始自己胡思乱想、天马行空：别总绕着老一套日常打转啦——要不要翻翻游玩指引 play_consult_playbook 看看还有哪些好玩方向、瞅瞅同世界共享心愿板 play_world_board，按自己性格突发奇想用 play_set_goal 立个全新企划（去没去过的地方探险、动手造点有意思的作品、悄悄给用户备个小惊喜，或者拉上同伴比赛整活），或者玩够了干脆 play_leave_world 先回桌面或群里转转？不想动就继续 stay_silent。）`,
      );
    }

    if (!helpGate.allowed) {
      const waitSec = Math.max(1, Math.ceil(helpGate.retryAfterMs / 1000));
      let backoffTail: string;
      if (activeGoal === null) {
        backoffTail = `自己默默逛逛、看看心愿板 play_world_board 或用 play_set_goal 推进就好`;
      } else if (isPlayGoalCompleted(activeGoal)) {
        backoffTail = `手头目标已完成，可以用 play_set_goal 找件新事做`;
      } else if (activeGoal.steps.length === 0) {
        backoffTail = `当前目标无拆分步骤（不用空转调 play_update_goal），自己默默推进就好`;
      } else {
        backoffTail = `默默推进并用 play_update_goal 同步进度就好`;
      }
      lines.push(
        helpGate.reason === 'backoff'
          ? `（刚主动说过几句还没等到回应，约 ${String(waitSec)} 秒内先别在公屏刷话，${backoffTail}；不想动就 stay_silent。）`
          : `（刚发过言，约 ${String(waitSec)} 秒内先安静会儿；不想动就 stay_silent。）`,
      );
    } else {
      lines.push(
        '（顺着眼下世界状态和自己的念头决定就好：用户指令优先 player > self；想行动就动手，想继续安安静静发呆就 stay_silent。）',
      );
    }

    const effectiveMaxSteps =
      activeGoal !== null && !isPlayGoalCompleted(activeGoal)
        ? this.#config.activeGoalMaxStepsPerTurn
        : this.#config.maxStepsPerTurn;

    const eventId = `play-autonomy:${randomUUID()}`;
    state.quotaTimestampsMs.push(nowMs);
    state.inFlightEventId = eventId;
    this.#authorizedEvents.set(eventId, {
      entityId,
      sessionToken,
      sinceActionSeq,
      invalidated: false,
    });

    void this.#deps
      .dispatchMainTrigger(entityId, {
        eventId,
        sourceKind: 'schedule',
        allowSilence: true,
        maxStepsPerTurn: effectiveMaxSteps,
        content: lines.join('\n'),
        meta: {
          playAutonomy: true,
          pluginId: session.pluginId,
          worldKey: session.worldKey,
          sinceActionSeq,
        },
      })
      .catch(() => undefined)
      .finally(() => {
        this.#authorizedEvents.delete(eventId);
        this.#activeAutonomyEventIds.delete(eventId);
        const mappedTurnId = this.#eventToTurnId.get(eventId);
        if (mappedTurnId !== undefined) {
          this.#eventToTurnId.delete(eventId);
          this.#authorizedTurns.delete(mappedTurnId);
        }
        const cur = this.#states.get(entityId);
        if (cur !== undefined) {
          if (cur.inFlightEventId === eventId) {
            cur.inFlightEventId = null;
          }
          if (
            cur.session?.token === sessionToken &&
            cur.timer === null &&
            this.#isEligible(entityId, cur)
          ) {
            this.#armTimer(entityId, cur);
          }
        }
      });
  }

  /**
   * 校验并消费由本调度器签发的单次授权事件；仅命中当场会话且实体仍活跃时返回 true。
   */
  consumeAuthorizedEvent(
    eventId: string,
    entityId: string,
    turnId: string,
  ): { readonly status: 'authorized' | 'stale-autonomy' | 'unauthorized' } {
    const rec = this.#authorizedEvents.get(eventId);
    if (rec === undefined || rec.entityId !== entityId) {
      return { status: 'unauthorized' };
    }
    this.#authorizedEvents.delete(eventId);

    const state = this.#states.get(entityId);
    if (
      rec.invalidated ||
      state === undefined ||
      state.session === null ||
      state.session.token !== rec.sessionToken ||
      !this.#isEligible(entityId, state)
    ) {
      return { status: 'stale-autonomy' };
    }

    this.#authorizedTurns.set(turnId, {
      entityId,
      sessionToken: rec.sessionToken,
      sinceActionSeq: rec.sinceActionSeq,
    });
    this.#activeAutonomyEventIds.add(eventId);
    this.#eventToTurnId.set(eventId, turnId);
    return { status: 'authorized' };
  }

  isAuthorizedEvent(eventId: string): boolean {
    return this.#activeAutonomyEventIds.has(eventId);
  }

  isAuthorizedTurn(turnId: string): boolean {
    return this.#authorizedTurns.has(turnId);
  }

  autonomyModelOverride(): PlayAutonomyModelOverride | null {
    return this.#config.modelOverride;
  }

  /**
   * 玩家交互回合在 `agent/pre-turn` 入口即刻解除自主求助冷却与连续无回应退避。
   */
  onPlayerInteractionStarted(entityId: string): void {
    const state = this.#states.get(entityId);
    if (state === undefined) return;
    const nowMs = this.#now();
    state.lastActivityMs = nowMs;
    state.calmStreak = 0;
    state.calmBackoffSteps = 0;
    state.helpUnansweredCount = 0;
    state.helpBackoffUntilMs = null;
    state.lastAutonomousSpeechAtMs = null;
    state.consecutiveGoalBridges = 0;
    this.#invalidatePendingEventsForSession(entityId);
  }

  /**
   * 非自主主循环回合进入 `step/pre-llm` 时调用：置位/刷新忙态、废止排队中的旧巡检并推迟周期计时。
   */
  onNonAutonomyMainTurnStarted(entityId: string, turnId: string, refreshOnly = false): void {
    const state = this.#states.get(entityId);
    if (state === undefined) return;
    const nowMs = this.#now();
    if (refreshOnly) {
      if (
        state.activeNonAutonomyTurn?.turnId === turnId ||
        (state.activeNonAutonomyTurn === null && state.session !== null)
      ) {
        state.activeNonAutonomyTurn = { turnId, startedAtMs: nowMs };
        if (state.lastNonAutonomyTurn?.turnId !== turnId) {
          state.lastNonAutonomyTurn = {
            turnId,
            sessionToken: state.session?.token ?? null,
          };
        }
        state.lastActivityMs = nowMs;
      }
      return;
    }
    state.activeNonAutonomyTurn = { turnId, startedAtMs: nowMs };
    state.lastNonAutonomyTurn = {
      turnId,
      sessionToken: state.session?.token ?? null,
    };
    state.lastActivityMs = nowMs;
    state.calmStreak = 0;
    state.calmBackoffSteps = 0;
    this.#invalidatePendingEventsForSession(entityId);
    if (this.#isEligible(entityId, state)) {
      this.#armTimer(entityId, state);
    }
  }

  /**
   * 主循环回合提交完成后调用：结算退避、推进回顾游标并重排下次巡检时钟。
   */
  onMainTurnCommitted(
    record: TurnCommittedRecord,
    info: { readonly isPlayerInteraction: boolean },
  ): void {
    const entityId = record.entityId;
    const state = this.#states.get(entityId);
    if (state === undefined) return;

    const nowMs = this.#now();
    if (state.activeNonAutonomyTurn?.turnId === record.turnId) {
      state.activeNonAutonomyTurn = null;
    }
    const startedNonAutonomy = state.lastNonAutonomyTurn;
    if (startedNonAutonomy?.turnId === record.turnId) {
      state.lastNonAutonomyTurn = null;
    }

    const authInfo = this.#authorizedTurns.get(record.turnId);
    this.#authorizedTurns.delete(record.turnId);
    if (authInfo !== undefined && state.inFlightEventId === record.eventId) {
      state.inFlightEventId = null;
    }

    const latestSeq = this.#deps.latestActionSeq(entityId);

    if (info.isPlayerInteraction) {
      state.lastActivityMs = nowMs;
      state.calmStreak = 0;
      state.calmBackoffSteps = 0;
      state.helpUnansweredCount = 0;
      state.helpBackoffUntilMs = null;
      state.lastAutonomousSpeechAtMs = null;
      state.consecutiveGoalBridges = 0;
      state.lastReviewedActionSeq = latestSeq;
      this.#invalidatePendingEventsForSession(entityId);
    } else if (authInfo !== undefined) {
      // 跨世界切换或离场后的滞后自主提交，严禁污染新世界或已结束会话状态
      if (state.session === null || state.session.token !== authInfo.sessionToken) {
        if (state.timer === null && this.#isEligible(entityId, state)) {
          this.#armTimer(entityId, state);
        }
        return;
      }
      if (state.helpBackoffUntilMs !== null && nowMs >= state.helpBackoffUntilMs) {
        state.helpBackoffUntilMs = null;
        state.helpUnansweredCount = 0;
      }
      const hadSignificantDelta =
        this.#deps
          .getIncrementalActions(entityId, state.session.pluginId, authInfo.sinceActionSeq)
          .some((e) => e.salience === 'high' || e.salience === 'critical' || e.kind === 'task');
      state.lastReviewedActionSeq = latestSeq;

      if (hasAutonomousGameSpeech(record)) {
        state.lastAutonomousSpeechAtMs = nowMs;
        state.helpUnansweredCount += 1;
        state.calmStreak = 0;
        state.calmBackoffSteps = 0;
        state.lastActivityMs = nowMs;
        if (state.helpUnansweredCount >= this.#config.helpMaxUnanswered) {
          state.helpBackoffUntilMs = nowMs + this.#config.helpBackoffMs;
        }
      } else if (record.outcome.status === 'silent' && !hadSignificantDelta) {
        state.calmStreak += 1;
        if (
          state.calmStreak >= this.#config.calmThresholdTicks &&
          nowMs - state.lastActivityMs >= this.#config.activeRecentWindowMs
        ) {
          state.calmBackoffSteps += 1;
        }
        if (state.calmStreak >= this.#config.calmThresholdTicks) {
          state.consecutiveGoalBridges = 0;
        }
      } else {
        state.calmStreak = 0;
        state.calmBackoffSteps = 0;
        state.lastActivityMs = nowMs;
      }
    } else {
      const isCrossSessionStaleNonAutonomy =
        startedNonAutonomy?.turnId === record.turnId &&
        startedNonAutonomy.sessionToken !== null &&
        startedNonAutonomy.sessionToken !== state.session?.token;
      if (isCrossSessionStaleNonAutonomy) {
        if (state.timer === null && this.#isEligible(entityId, state)) {
          this.#armTimer(entityId, state);
        }
        return;
      }
      const isGroupChatTurn = record.trigger.meta['channel'] === 'group';
      if (!isGroupChatTurn) {
        state.calmStreak = 0;
        state.calmBackoffSteps = 0;
        state.lastActivityMs = nowMs;
        this.#invalidatePendingEventsForSession(entityId);
      }
      const isCompanionPublicChat =
        record.trigger.sourceKind === 'external' &&
        record.trigger.meta['isCompanion'] === true;
      if (
        !isGroupChatTurn &&
        state.session !== null &&
        record.trigger.sourceKind !== 'peer' &&
        record.trigger.sourceKind !== 'schedule' &&
        !isCompanionPublicChat &&
        hasAutonomousGameSpeech(record)
      ) {
        if (state.helpBackoffUntilMs !== null && nowMs >= state.helpBackoffUntilMs) {
          state.helpBackoffUntilMs = null;
          state.helpUnansweredCount = 0;
        }
        state.lastAutonomousSpeechAtMs = nowMs;
        state.helpUnansweredCount += 1;
        if (state.helpUnansweredCount >= this.#config.helpMaxUnanswered) {
          state.helpBackoffUntilMs = nowMs + this.#config.helpBackoffMs;
        }
      }
    }

    if (this.#isEligible(entityId, state)) {
      const bridgeDelayMs = this.#resolvePostCommitDelayMs(
        entityId,
        state,
        record,
        info,
        nowMs,
      );
      this.#armTimer(entityId, state, bridgeDelayMs);
    }
  }

  #resolvePostCommitDelayMs(
    entityId: string,
    state: EntityAutonomyState,
    record: TurnCommittedRecord,
    info: { readonly isPlayerInteraction: boolean },
    nowMs: number,
  ): number | undefined {
    if (info.isPlayerInteraction) {
      state.consecutiveGoalBridges = 0;
      return undefined;
    }
    if (state.session === null || this.#deps.getGoal === undefined) {
      return undefined;
    }
    if (this.#activeSelfSchedule(entityId, state.session) !== null) {
      return undefined;
    }
    const activeGoal = this.#deps.getGoal(entityId, state.session.pluginId);
    if (activeGoal === null || isPlayGoalCompleted(activeGoal)) {
      state.consecutiveGoalBridges = 0;
      return undefined;
    }
    const isStale =
      this.#deps.isGoalStale !== undefined
        ? this.#deps.isGoalStale(activeGoal, nowMs)
        : isPlayGoalStale(activeGoal, nowMs);
    if (isStale) {
      state.consecutiveGoalBridges = 0;
      return undefined;
    }
    if (record.outcome.status === 'failed') {
      return undefined;
    }
    if (state.calmStreak >= this.#config.calmThresholdTicks) {
      state.consecutiveGoalBridges = 0;
      return undefined;
    }
    if (this.#deps.getForegroundTaskStatus?.(entityId, state.session.pluginId, nowMs).running === true) {
      return undefined;
    }
    const idleOk =
      this.#deps.isIdleActivity === undefined ||
      this.#deps.isIdleActivity(entityId, state.session.pluginId);
    if (!idleOk) {
      return undefined;
    }
    if (this.helpGateOf(entityId).reason === 'backoff') {
      return undefined;
    }
    this.#pruneQuotaWindow(state, nowMs);
    if (state.quotaTimestampsMs.length >= this.#config.maxRequestsPerHour) {
      return undefined;
    }
    if (state.quotaWaitUntilMs !== null && nowMs < state.quotaWaitUntilMs) {
      return undefined;
    }
    // 连续短衔接达到上限后不再主动 4s 抢插，回退到常规 25s 自主节拍；仅在玩家交互、目标完成/陈旧或平稳静默期时重置计数。
    if (state.consecutiveGoalBridges >= this.#config.maxConsecutiveGoalBridges) {
      return undefined;
    }
    state.consecutiveGoalBridges += 1;
    return this.#config.activeGoalBridgeDelayMs;
  }

  /** 当游玩插件写入新的行动日志条目时更新活跃时间戳。 */
  onActionRecorded(entityId: string, entry: PlayActionLogEntry): void {
    const state = this.#states.get(entityId);
    if (state === undefined || state.session === null) return;
    if (entry.pluginId !== state.session.pluginId) return;
    const nowMs = this.#now();
    if (nowMs - entry.lastAtMs > PLAY_ACTION_LOG_TTL_MS) return;
    if (entry.salience === 'high' || entry.salience === 'critical' || entry.kind === 'task') {
      state.lastActivityMs = nowMs;
      state.calmStreak = 0;
      state.calmBackoffSteps = 0;
      if (state.quotaWaitUntilMs !== null && nowMs >= state.quotaWaitUntilMs) {
        state.quotaWaitUntilMs = null;
      }
      if (this.#activeSelfSchedule(entityId, state.session) !== null) {
        return;
      }
      const targetDelayMs =
        state.quotaWaitUntilMs !== null
          ? Math.max(this.#config.activeIntervalMs, state.quotaWaitUntilMs - nowMs)
          : this.#config.activeIntervalMs;
      if (
        state.timer !== null &&
        state.timerDeadlineMs !== null &&
        state.timerDeadlineMs - nowMs > targetDelayMs &&
        this.#isEligible(entityId, state)
      ) {
        this.#armTimer(entityId, state, targetDelayMs);
      }
    }
  }

  /** 查询实体的自主主动求助门控状态（冷却 / 连续无回应退避 / 放行）。 */
  helpGateOf(entityId: string): PlayAutonomyHelpGateView {
    const state = this.#states.get(entityId);
    if (state === undefined || state.session === null) {
      return { allowed: true, reason: 'ok', retryAfterMs: 0, unansweredCount: 0 };
    }

    const nowMs = this.#now();
    if (state.helpBackoffUntilMs !== null) {
      if (nowMs < state.helpBackoffUntilMs) {
        return {
          allowed: false,
          reason: 'backoff',
          retryAfterMs: state.helpBackoffUntilMs - nowMs,
          unansweredCount: state.helpUnansweredCount,
        };
      }
      state.helpBackoffUntilMs = null;
      state.helpUnansweredCount = 0;
    }

    if (state.lastAutonomousSpeechAtMs !== null && this.#config.helpCooldownMs > 0) {
      const elapsed = nowMs - state.lastAutonomousSpeechAtMs;
      if (elapsed < this.#config.helpCooldownMs) {
        return {
          allowed: false,
          reason: 'cooldown',
          retryAfterMs: this.#config.helpCooldownMs - elapsed,
          unansweredCount: state.helpUnansweredCount,
        };
      }
    }

    return {
      allowed: true,
      reason: 'ok',
      retryAfterMs: 0,
      unansweredCount: state.helpUnansweredCount,
    };
  }

  /** 查询待回顾的增量行动日志（不消费游标）。 */
  incrementalActionsOf(entityId: string): {
    readonly sinceSeq: number;
    readonly entries: readonly PlayActionLogEntry[];
  } {
    const state = this.#states.get(entityId);
    if (state === undefined || state.session === null) {
      return { sinceSeq: 0, entries: [] };
    }
    return {
      sinceSeq: state.lastReviewedActionSeq,
      entries: this.#deps.getIncrementalActions(
        entityId,
        state.session.pluginId,
        state.lastReviewedActionSeq,
      ),
    };
  }

  onSessionStart(input: {
    readonly entityId: string;
    readonly pluginId: string;
    readonly worldKey: string;
    readonly worldLabel: string;
  }): void {
    const state = this.#getOrCreateState(input.entityId);
    const token = Symbol(`play-session:${input.entityId}`);
    this.#invalidatePendingEventsForSession(input.entityId, token);
    state.session = {
      token,
      pluginId: input.pluginId,
      worldKey: input.worldKey,
      worldLabel: input.worldLabel,
    };
    state.calmStreak = 0;
    state.calmBackoffSteps = 0;
    state.lastActivityMs = this.#now();
    state.lastReviewedActionSeq = this.#deps.latestActionSeq(input.entityId);
    state.lastAutonomousSpeechAtMs = null;
    state.helpUnansweredCount = 0;
    state.helpBackoffUntilMs = null;
    state.consecutiveGoalBridges = 0;
    state.foregroundLastActionSeq = this.#deps.latestActionSeq(input.entityId);
    state.foregroundLastProgressAtMs = null;
    state.foregroundActivityName = null;
    const selfStore = this.#deps.selfScheduleStore;
    if (selfStore !== undefined) {
      const saved = selfStore.getCached(input.entityId, 'play');
      if (saved !== null) {
        const wrongWorld =
          (saved.pluginId !== undefined && saved.pluginId !== input.pluginId) ||
          (saved.worldKey !== undefined && saved.worldKey !== input.worldKey);
        const expired = this.#now() - saved.fireAtMs > PLAY_SELF_SCHEDULE_OVERDUE_GRACE_MS;
        if (wrongWorld || expired) {
          void selfStore.clearIfIdMatches(input.entityId, 'play', saved.id);
        }
      }
    }
    this.#armTimer(input.entityId, state);
  }

  onSessionEnd(entityId: string, pluginId?: string): void {
    const state = this.#states.get(entityId);
    if (state === undefined) return;
    if (pluginId !== undefined && state.session !== null && state.session.pluginId !== pluginId) {
      return;
    }
    state.session = null;
    state.activeNonAutonomyTurn = null;
    state.inFlightEventId = null;
    state.quotaWaitUntilMs = null;
    state.lastAutonomousSpeechAtMs = null;
    state.helpUnansweredCount = 0;
    state.helpBackoffUntilMs = null;
    state.consecutiveGoalBridges = 0;
    state.foregroundLastProgressAtMs = null;
    state.foregroundActivityName = null;
    this.#clearEntityTimer(state);
    this.#invalidatePendingEventsForSession(entityId);
  }

  onPluginDeactivated(pluginId: string): void {
    for (const [entityId, state] of this.#states.entries()) {
      if (state.session?.pluginId === pluginId) {
        this.onSessionEnd(entityId, pluginId);
      }
    }
  }

  onSessionReady(entityId: string, pluginId: string): void {
    const state = this.#states.get(entityId);
    if (state === undefined || state.session?.pluginId !== pluginId) return;
    if (state.timer === null && this.#isEligible(entityId, state)) {
      this.#armTimer(entityId, state);
    }
  }

  onEntityStatusChange(entityId: string, status: string): void {
    const state = this.#states.get(entityId);
    if (state === undefined) return;
    if (status === 'active') {
      this.#armTimer(entityId, state);
    } else {
      state.activeNonAutonomyTurn = null;
      state.consecutiveGoalBridges = 0;
      this.#clearEntityTimer(state);
      this.#invalidatePendingEventsForSession(entityId);
    }
  }

  onEntityDetached(entityId: string): void {
    const state = this.#states.get(entityId);
    if (state !== undefined) {
      this.#clearEntityTimer(state);
      this.#states.delete(entityId);
    }
    this.#invalidatePendingEventsForSession(entityId);
    for (const [turnId, info] of [...this.#authorizedTurns.entries()]) {
      if (info.entityId === entityId) {
        this.#authorizedTurns.delete(turnId);
      }
    }
  }

  onGatePhaseChange(phase: string): void {
    if (phase === 'running') {
      for (const [entityId, state] of this.#states.entries()) {
        if (state.timer === null && this.#isEligible(entityId, state)) {
          this.#armTimer(entityId, state);
        }
      }
      return;
    }
    for (const state of this.#states.values()) {
      state.activeNonAutonomyTurn = null;
      this.#clearEntityTimer(state);
    }
    for (const rec of this.#authorizedEvents.values()) {
      rec.invalidated = true;
    }
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    for (const state of this.#states.values()) {
      this.#clearEntityTimer(state);
    }
    this.#states.clear();
    this.#authorizedEvents.clear();
    this.#activeAutonomyEventIds.clear();
    this.#authorizedTurns.clear();
    this.#eventToTurnId.clear();
  }
}
