/**
 * 会话级游玩目标/议程内存存储（`@wisp/play` 内部组件）。
 *
 * ## 设计约束
 *
 * 1. **纯内存、严格会话级、绝不落盘或污染长期记忆**：
 *    目标状态表达的是「本场会话当前正在推进的阶段任务」，离场、断线、实体离场或插件卸载后立即清理，
 *    绝不写入 `memory.db` 或 `WorldNotesStore`。
 * 2. **玩家指令严格优先（`player > self`）**：
 *    当存在尚未完成的 `source: 'player'` 目标时，任何 `source: 'self'` 的覆写（`setGoal`）
 *    或清理（`clearGoal`）均被明确拒绝（返回 `player-goal-active`），不得静默覆盖或清除，
 *    直到全部子步骤完成、或由 `source: 'player'` 主动清理/替换。
 * 3. **原子校验与 `bodyId` 竞态防护**：
 *    全部参数校验通过后才修改内部状态；支持 `reconcileBoundBody` 与按 `bodyId` 精确清理，
 *    避免旧连接异步 teardown 误删重连后的新身体目标。
 * 4. **零游戏专词**：内核仅管理抽象阶段目标与步骤状态，不解释具体游戏业务语义。
 */

import {
  PLAY_GOAL_BLOCKER_MAX_CHARS,
  PLAY_GOAL_DEFAULT_STALE_MS,
  PLAY_GOAL_ID_MAX_CHARS,
  PLAY_GOAL_MAX_STACK_DEPTH,
  PLAY_GOAL_MAX_STEPS,
  PLAY_GOAL_STEP_ID_MAX_CHARS,
  PLAY_GOAL_STEP_LABEL_MAX_CHARS,
  PLAY_GOAL_TITLE_MAX_CHARS,
  PlayGoalError,
  type PlayArchivedStaleGoal,
  type PlayClearGoalInput,
  type PlayClearGoalOutcome,
  type PlayGoalParentFrame,
  type PlayGoalSource,
  type PlayGoalState,
  type PlayGoalStep,
  type PlayGoalStepStatus,
  type PlaySetGoalInput,
  type PlaySetGoalOutcome,
  type PlayUpdateGoalStepInput,
  type PlayUpdateGoalStepOutcome,
} from '@wisp/play-api';

/** 默认游玩目标无进展软过期阈值（15 分钟）。 */
export const DEFAULT_PLAY_GOAL_STALE_MS = PLAY_GOAL_DEFAULT_STALE_MS;

const VALID_SOURCES: ReadonlySet<string> = new Set<PlayGoalSource>(['player', 'self']);
const VALID_STEP_STATUSES: ReadonlySet<string> = new Set<PlayGoalStepStatus>([
  'pending',
  'in_progress',
  'done',
  'blocked',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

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

const CONTROL_AND_BIDI_RE = /[\r\n\u0085\u2028\u2029\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;
const CONTROL_AND_BIDI_GLOBAL_RE = /[\r\n\u0085\u2028\u2029\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]+/g;

export function validateGoalKeyPart(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw new PlayGoalError('GOAL_BAD_ARG', `${field} 必须是非空字符串`);
  }
  const trimmed = value.trim();
  if (trimmed === '' || trimmed !== value || CONTROL_AND_BIDI_RE.test(value)) {
    throw new PlayGoalError('GOAL_BAD_ARG', `${field} 格式非法`);
  }
  return value;
}

const validateKeyPart = validateGoalKeyPart;

function validateOptionalBodyId(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  return validateKeyPart(value, 'bodyId');
}

function validateIdentifier(value: unknown, field: string, maxChars: number): string {
  if (typeof value !== 'string') {
    throw new PlayGoalError('GOAL_BAD_ARG', `${field} 必须是字符串`);
  }
  const trimmed = value.trim();
  if (
    trimmed === '' ||
    trimmed !== value ||
    CONTROL_AND_BIDI_RE.test(value) ||
    codePointLength(value) > maxChars
  ) {
    throw new PlayGoalError('GOAL_BAD_ARG', `${field} 格式非法或超过 ${String(maxChars)} 码点`);
  }
  return value;
}

function sanitizeSingleLineText(value: string, maxChars: number): string {
  const normalized = value.replace(CONTROL_AND_BIDI_GLOBAL_RE, ' ').trim();
  if (normalized === '') return '';
  return clipCodePoints(normalized, maxChars).trimEnd();
}

function normalizeText(value: unknown, field: string, maxChars: number): string {
  if (typeof value !== 'string') {
    throw new PlayGoalError('GOAL_BAD_ARG', `${field} 必须是字符串`);
  }
  const cleaned = sanitizeSingleLineText(value, maxChars);
  if (cleaned === '') {
    throw new PlayGoalError('GOAL_BAD_ARG', `${field} 不能为空`);
  }
  return cleaned;
}

function normalizeOptionalReason(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw new PlayGoalError('GOAL_BAD_ARG', `${field} 必须是字符串或 null`);
  }
  const cleaned = sanitizeSingleLineText(value, PLAY_GOAL_BLOCKER_MAX_CHARS);
  return cleaned === '' ? null : cleaned;
}

function normalizeOptionalBlocker(value: unknown): string | null {
  return normalizeOptionalReason(value, 'blocker');
}

function validateOptionalBoolean(value: unknown, field: string): boolean {
  if (value === undefined) return false;
  if (typeof value !== 'boolean') {
    throw new PlayGoalError('GOAL_BAD_ARG', `${field} 必须是布尔值`);
  }
  return value;
}

function areAllStepsDone(steps: readonly PlayGoalStep[]): boolean {
  return steps.length > 0 && steps.every((s) => s.status === 'done');
}

function freezeParentFrame(frame: PlayGoalParentFrame): PlayGoalParentFrame {
  const frozenSteps = Object.freeze(frame.steps.map((s) => Object.freeze({ ...s })));
  return Object.freeze({
    goalId: frame.goalId,
    title: frame.title,
    source: frame.source,
    steps: frozenSteps,
    blocker: frame.blocker,
    ...(frame.resumeReason !== undefined && frame.resumeReason !== null
      ? { resumeReason: frame.resumeReason }
      : {}),
    ...(frame.createdAtMs !== undefined ? { createdAtMs: frame.createdAtMs } : {}),
    ...(frame.lastProgressAtMs !== undefined ? { lastProgressAtMs: frame.lastProgressAtMs } : {}),
  });
}

function freezeGoalState(state: PlayGoalState): PlayGoalState {
  const frozenSteps = Object.freeze(state.steps.map((s) => Object.freeze({ ...s })));
  const parentStack =
    state.parentStack !== undefined && state.parentStack.length > 0
      ? Object.freeze(state.parentStack.map((frame) => freezeParentFrame(frame)))
      : undefined;
  const createdAtMs = state.createdAtMs ?? state.updatedAtMs;
  const lastProgressAtMs = state.lastProgressAtMs ?? state.updatedAtMs;
  return Object.freeze({
    goalId: state.goalId,
    title: state.title,
    source: state.source,
    steps: frozenSteps,
    blocker: state.blocker,
    ...(parentStack !== undefined ? { parentStack } : {}),
    createdAtMs,
    lastProgressAtMs,
    updatedAtMs: state.updatedAtMs,
  });
}

/** 判断目标是否已完成（至少含 1 条步骤且全部为 `done`）。 */
export function isPlayGoalCompleted(goal: PlayGoalState): boolean {
  return areAllStepsDone(goal.steps);
}

function normalizeStaleThresholdMs(staleMs: number): number {
  return typeof staleMs === 'number' && Number.isFinite(staleMs) && staleMs > 0
    ? staleMs
    : DEFAULT_PLAY_GOAL_STALE_MS;
}

function isGoalRecordOrFrameStale(
  target: {
    readonly steps: readonly PlayGoalStep[];
    readonly lastProgressAtMs?: number;
    readonly updatedAtMs?: number;
    readonly createdAtMs?: number;
  },
  nowMs: number,
  staleMs: number,
): boolean {
  if (areAllStepsDone(target.steps)) return false;
  if (target.steps.length > 0 && target.steps.every((s) => s.status === 'blocked')) {
    return true;
  }
  const lastProgress = target.lastProgressAtMs ?? target.updatedAtMs ?? target.createdAtMs;
  if (typeof lastProgress !== 'number' || !Number.isFinite(lastProgress)) {
    return false;
  }
  return nowMs - lastProgress >= normalizeStaleThresholdMs(staleMs);
}

/**
 * 判断未完成目标是否已进入陈旧（soft stale）状态：
 *   1. 非空步骤全部处于 `'blocked'`；或
 *   2. 距上次真实进展 `lastProgressAtMs ?? updatedAtMs` 已满 `staleMs`（默认 15 分钟）。
 */
export function isPlayGoalStale(
  goal: PlayGoalState,
  nowMs: number,
  staleMs = DEFAULT_PLAY_GOAL_STALE_MS,
): boolean {
  if (isPlayGoalCompleted(goal)) return false;
  return isGoalRecordOrFrameStale(goal, nowMs, staleMs);
}

/**
 * 逐帧检查目标栈内是否仍存在未完成且未进入陈旧（soft-stale）状态的 `player` 指令目标。
 * 防止挂起在新鲜 `player` 父目标之上的 `self` 子目标自身 `blocked` 后绕过 `player > self` 保护。
 */
export function hasFreshPlayerGoalInStack(
  goal: PlayGoalState,
  nowMs: number,
  staleMs = DEFAULT_PLAY_GOAL_STALE_MS,
): boolean {
  if (isActivePlayerGoal(goal) && !isPlayGoalStale(goal, nowMs, staleMs)) {
    return true;
  }
  if (goal.parentStack === undefined) return false;
  return goal.parentStack.some(
    (frame) =>
      frame.source === 'player' &&
      !areAllStepsDone(frame.steps) &&
      !isGoalRecordOrFrameStale(frame, nowMs, staleMs),
  );
}

function buildArchivedStaleGoal(
  goal: PlayGoalState,
  explicitReason: string | null,
): PlayArchivedStaleGoal {
  const reason =
    explicitReason !== null
      ? explicitReason
      : goal.steps.length > 0 && goal.steps.every((s) => s.status === 'blocked')
        ? 'all-steps-blocked'
        : 'stale-timeout';
  return Object.freeze({
    goalId: goal.goalId,
    title: goal.title,
    source: goal.source,
    reason,
  });
}

/** 判断当前目标是否为仍在进行中的玩家指令目标（受 `player > self` 保护）。 */
export function isActivePlayerGoal(goal: PlayGoalState): boolean {
  return goal.source === 'player' && !isPlayGoalCompleted(goal);
}

/** 判断当前目标或挂起父目标栈中是否仍有未完成的 `player` 指令目标。 */
export function hasActivePlayerGoalInStack(goal: PlayGoalState): boolean {
  if (isActivePlayerGoal(goal)) return true;
  if (goal.parentStack === undefined) return false;
  return goal.parentStack.some(
    (frame) => frame.source === 'player' && !areAllStepsDone(frame.steps),
  );
}

function restoreGoalFromParentStack(
  parentStack: readonly PlayGoalParentFrame[],
  nowMs: number,
  madeProgress: boolean,
): PlayGoalState {
  const remaining = parentStack.slice(0, -1);
  const parent = parentStack[parentStack.length - 1]!;
  return freezeGoalState({
    goalId: parent.goalId,
    title: parent.title,
    source: parent.source,
    steps: parent.steps,
    blocker: madeProgress ? null : parent.blocker,
    ...(remaining.length > 0 ? { parentStack: remaining } : {}),
    createdAtMs: parent.createdAtMs ?? nowMs,
    lastProgressAtMs: madeProgress
      ? nowMs
      : (parent.lastProgressAtMs ?? parent.createdAtMs ?? nowMs),
    updatedAtMs: nowMs,
  });
}

function validateSource(value: unknown): PlayGoalSource {
  if (typeof value !== 'string' || !VALID_SOURCES.has(value)) {
    throw new PlayGoalError('GOAL_BAD_ARG', `source 必须为 player 或 self，实际：${String(value)}`);
  }
  return value as PlayGoalSource;
}

function validateStepStatus(value: unknown, field: string): PlayGoalStepStatus {
  if (typeof value !== 'string' || !VALID_STEP_STATUSES.has(value)) {
    throw new PlayGoalError(
      'GOAL_BAD_ARG',
      `${field} 必须为 pending|in_progress|done|blocked，实际：${String(value)}`,
    );
  }
  return value as PlayGoalStepStatus;
}

interface StoredGoalRecord {
  readonly entityId: string;
  readonly pluginId: string;
  readonly bodyId: string | null;
  readonly state: PlayGoalState;
}

export interface PlayGoalStoreOptions {
  readonly now?: () => number;
  readonly staleThresholdMs?: number;
}

export class PlayGoalStore {
  readonly #now: () => number;
  readonly #staleThresholdMs: number;
  readonly #records = new Map<string, StoredGoalRecord>();
  #goalSeq = 0;

  constructor(options: PlayGoalStoreOptions = {}) {
    this.#now = options.now ?? (() => Date.now());
    this.#staleThresholdMs =
      typeof options.staleThresholdMs === 'number' &&
      Number.isFinite(options.staleThresholdMs) &&
      options.staleThresholdMs > 0
        ? Math.max(1, Math.trunc(options.staleThresholdMs))
        : DEFAULT_PLAY_GOAL_STALE_MS;
  }

  /** 当前目标存储使用的软过期阈值（毫秒）。 */
  get staleThresholdMs(): number {
    return this.#staleThresholdMs;
  }

  /** 按本存储配置的阈值判定给定目标是否已进入陈旧状态。 */
  isStale(goal: PlayGoalState, nowMs = this.#now()): boolean {
    return isPlayGoalStale(goal, nowMs, this.#staleThresholdMs);
  }

  /** 按本存储配置的阈值逐帧判定目标栈内是否仍有活跃且未陈旧的 `player` 目标。 */
  hasFreshPlayerGoalInStack(goal: PlayGoalState, nowMs = this.#now()): boolean {
    return hasFreshPlayerGoalInStack(goal, nowMs, this.#staleThresholdMs);
  }

  /**
   * 设立或替换指定 `(entityId, pluginId)` 的会话目标。
   * 若存在未完成的 `source: 'player'` 目标，任何 `source: 'self'` 覆写将被拒绝且原目标保持不变。
   */
  setGoal(input: PlaySetGoalInput): PlaySetGoalOutcome {
    if (!isPlainObject(input)) {
      throw new PlayGoalError('GOAL_BAD_ARG', 'setGoal 参数必须是对象');
    }
    const entityId = validateKeyPart(input.entityId, 'entityId');
    const pluginId = validateKeyPart(input.pluginId, 'pluginId');
    const bodyId = validateOptionalBodyId(input.bodyId);
    const title = normalizeText(input.title, 'title', PLAY_GOAL_TITLE_MAX_CHARS);
    const source = validateSource(input.source);

    const explicitGoalId =
      input.goalId !== undefined
        ? validateIdentifier(input.goalId, 'goalId', PLAY_GOAL_ID_MAX_CHARS)
        : null;

    let rawSteps: readonly unknown[] = [];
    if (input.steps !== undefined) {
      if (!Array.isArray(input.steps)) {
        throw new PlayGoalError('GOAL_BAD_ARG', 'steps 必须是数组');
      }
      if (input.steps.length > PLAY_GOAL_MAX_STEPS) {
        throw new PlayGoalError(
          'GOAL_TOO_MANY_STEPS',
          `单目标最多允许 ${String(PLAY_GOAL_MAX_STEPS)} 条步骤，实际 ${String(input.steps.length)}`,
        );
      }
      rawSteps = input.steps;
    }

    const explicitIds = new Set<string>();
    const parsedStepsDraft: Array<{ id: string | null; label: string; status: PlayGoalStepStatus }> = [];
    for (let i = 0; i < rawSteps.length; i += 1) {
      const raw = rawSteps[i];
      if (!isPlainObject(raw)) {
        throw new PlayGoalError('GOAL_BAD_ARG', `steps[${String(i)}] 必须是对象`);
      }
      const label = normalizeText(raw['label'], `steps[${String(i)}].label`, PLAY_GOAL_STEP_LABEL_MAX_CHARS);
      const status =
        raw['status'] !== undefined
          ? validateStepStatus(raw['status'], `steps[${String(i)}].status`)
          : 'pending';
      let stepId: string | null = null;
      if (raw['id'] !== undefined) {
        stepId = validateIdentifier(raw['id'], `steps[${String(i)}].id`, PLAY_GOAL_STEP_ID_MAX_CHARS);
        if (explicitIds.has(stepId)) {
          throw new PlayGoalError('GOAL_BAD_ARG', `steps 中存在重复的步骤 ID：${stepId}`);
        }
        explicitIds.add(stepId);
      }
      parsedStepsDraft.push({ id: stepId, label, status });
    }

    let autoIdx = 1;
    const steps: PlayGoalStep[] = parsedStepsDraft.map((item) => {
      if (item.id !== null) {
        return { id: item.id, label: item.label, status: item.status };
      }
      let candidate = `step-${String(autoIdx)}`;
      autoIdx += 1;
      while (explicitIds.has(candidate)) {
        candidate = `step-${String(autoIdx)}`;
        autoIdx += 1;
      }
      explicitIds.add(candidate);
      return { id: candidate, label: item.label, status: item.status };
    });

    const blocker = normalizeOptionalBlocker(input.blocker);
    const pushAsSubgoal = validateOptionalBoolean(input.pushAsSubgoal, 'pushAsSubgoal');
    const resumeReason = normalizeOptionalReason(input.resumeReason, 'resumeReason');
    const reasonArg = normalizeOptionalReason(input.reason, 'reason');

    const key = keyOf(entityId, pluginId);
    const existing = this.#records.get(key);
    if (
      existing !== undefined &&
      existing.bodyId !== null &&
      bodyId !== undefined &&
      existing.bodyId !== bodyId
    ) {
      throw new PlayGoalError(
        'GOAL_BODY_UNKNOWN',
        `目标绑定 bodyId 不一致（当前为 ${existing.bodyId}，收到 ${bodyId}）`,
      );
    }

    const nowMs = this.#now();
    let archivedStaleGoal: PlayArchivedStaleGoal | undefined;
    let nextParentStack: readonly PlayGoalParentFrame[] | undefined;
    if (pushAsSubgoal) {
      if (existing === undefined) {
        return { ok: false, reason: 'no-parent-goal', currentGoal: null };
      }
      if (isPlayGoalCompleted(existing.state)) {
        return { ok: false, reason: 'no-parent-goal', currentGoal: existing.state };
      }
      if (steps.length > 0 && areAllStepsDone(steps)) {
        throw new PlayGoalError('GOAL_BAD_ARG', '压入前置子目标时步骤不能全部为已完成状态');
      }
      const existingParents = existing.state.parentStack ?? [];
      if (existingParents.length + 1 >= PLAY_GOAL_MAX_STACK_DEPTH) {
        return { ok: false, reason: 'goal-stack-full', currentGoal: existing.state };
      }
      if (
        explicitGoalId !== null &&
        (existing.state.goalId === explicitGoalId ||
          existingParents.some((frame) => frame.goalId === explicitGoalId))
      ) {
        throw new PlayGoalError('GOAL_BAD_ARG', `子目标 ID 与目标栈内已有 ID 冲突：${explicitGoalId}`);
      }
      const parentFrame: PlayGoalParentFrame = {
        goalId: existing.state.goalId,
        title: existing.state.title,
        source: existing.state.source,
        steps: existing.state.steps,
        blocker: existing.state.blocker,
        ...(resumeReason !== null ? { resumeReason } : {}),
        createdAtMs: existing.state.createdAtMs ?? existing.state.updatedAtMs,
        lastProgressAtMs: existing.state.lastProgressAtMs ?? existing.state.updatedAtMs,
      };
      nextParentStack = [...existingParents, parentFrame];
    } else if (existing !== undefined) {
      const stale = isPlayGoalStale(existing.state, nowMs, this.#staleThresholdMs);
      const freshPlayerInStack = hasFreshPlayerGoalInStack(
        existing.state,
        nowMs,
        this.#staleThresholdMs,
      );
      if (source === 'self' && freshPlayerInStack) {
        return {
          ok: false,
          reason: 'player-goal-active',
          currentGoal: existing.state,
        };
      }
      if (stale) {
        archivedStaleGoal = buildArchivedStaleGoal(existing.state, reasonArg);
      }
    }

    let goalId = explicitGoalId;
    if (goalId === null) {
      const takenIds = new Set<string>();
      if (nextParentStack !== undefined) {
        for (const frame of nextParentStack) {
          takenIds.add(frame.goalId);
        }
      }
      let candidate = '';
      do {
        candidate = `goal-${String(++this.#goalSeq)}`;
      } while (takenIds.has(candidate));
      goalId = candidate;
    }
    const state = freezeGoalState({
      goalId,
      title,
      source,
      steps,
      blocker,
      ...(nextParentStack !== undefined ? { parentStack: nextParentStack } : {}),
      createdAtMs: nowMs,
      lastProgressAtMs: nowMs,
      updatedAtMs: nowMs,
    });

    this.#records.set(key, {
      entityId,
      pluginId,
      bodyId: existing?.bodyId ?? bodyId ?? null,
      state,
    });

    return {
      ok: true,
      goal: state,
      ...(archivedStaleGoal !== undefined ? { archivedStaleGoal } : {}),
    };
  }

  /**
   * 原子更新当前活跃目标的步骤状态或阻塞说明。
   */
  updateGoalStep(input: PlayUpdateGoalStepInput): PlayUpdateGoalStepOutcome {
    if (!isPlainObject(input)) {
      throw new PlayGoalError('GOAL_BAD_ARG', 'updateGoalStep 参数必须是对象');
    }
    const entityId = validateKeyPart(input.entityId, 'entityId');
    const pluginId = validateKeyPart(input.pluginId, 'pluginId');
    const bodyId = validateOptionalBodyId(input.bodyId);
    const goalId =
      input.goalId !== undefined
        ? validateIdentifier(input.goalId, 'goalId', PLAY_GOAL_ID_MAX_CHARS)
        : undefined;

    if ((input.stepId !== undefined) !== (input.status !== undefined)) {
      throw new PlayGoalError('GOAL_BAD_ARG', 'stepId 与 status 必须同时提供');
    }

    const patches = new Map<string, PlayGoalStepStatus>();
    if (input.stepId !== undefined && input.status !== undefined) {
      const id = validateIdentifier(input.stepId, 'stepId', PLAY_GOAL_STEP_ID_MAX_CHARS);
      const status = validateStepStatus(input.status, 'status');
      patches.set(id, status);
    }

    if (input.stepUpdates !== undefined) {
      if (!Array.isArray(input.stepUpdates) || input.stepUpdates.length === 0) {
        throw new PlayGoalError('GOAL_BAD_ARG', 'stepUpdates 必须是非空数组');
      }
      if (input.stepUpdates.length > PLAY_GOAL_MAX_STEPS) {
        throw new PlayGoalError(
          'GOAL_TOO_MANY_STEPS',
          `stepUpdates 最多允许 ${String(PLAY_GOAL_MAX_STEPS)} 条，实际 ${String(input.stepUpdates.length)}`,
        );
      }
      for (let i = 0; i < input.stepUpdates.length; i += 1) {
        const raw = input.stepUpdates[i];
        if (!isPlainObject(raw)) {
          throw new PlayGoalError('GOAL_BAD_ARG', `stepUpdates[${String(i)}] 必须是对象`);
        }
        const id = validateIdentifier(raw['id'], `stepUpdates[${String(i)}].id`, PLAY_GOAL_STEP_ID_MAX_CHARS);
        const status = validateStepStatus(raw['status'], `stepUpdates[${String(i)}].status`);
        if (patches.has(id)) {
          throw new PlayGoalError('GOAL_BAD_ARG', `stepUpdates 中存在重复的步骤 ID：${id}`);
        }
        patches.set(id, status);
      }
    }

    if (patches.size > PLAY_GOAL_MAX_STEPS) {
      throw new PlayGoalError(
        'GOAL_TOO_MANY_STEPS',
        `单次最多更新 ${String(PLAY_GOAL_MAX_STEPS)} 条步骤，实际 ${String(patches.size)}`,
      );
    }

    const hasBlockerUpdate = input.blocker !== undefined;
    const nextExplicitBlocker = hasBlockerUpdate ? normalizeOptionalBlocker(input.blocker) : undefined;

    if (patches.size === 0 && !hasBlockerUpdate) {
      throw new PlayGoalError('GOAL_BAD_ARG', '至少需要提供 stepId/status、stepUpdates 或 blocker 之一');
    }

    const key = keyOf(entityId, pluginId);
    const existing = this.#records.get(key);
    if (existing === undefined) {
      return { ok: false, reason: 'no-goal', currentGoal: null };
    }
    if (bodyId !== undefined && existing.bodyId !== null && existing.bodyId !== bodyId) {
      return { ok: false, reason: 'no-goal', currentGoal: null };
    }
    if (goalId !== undefined && existing.state.goalId !== goalId) {
      return { ok: false, reason: 'goal-id-mismatch', currentGoal: existing.state };
    }

    const existingStepIds = new Set(existing.state.steps.map((s) => s.id));
    for (const targetStepId of patches.keys()) {
      if (!existingStepIds.has(targetStepId)) {
        return { ok: false, reason: 'step-not-found', currentGoal: existing.state };
      }
    }

    let stepMadeProgress = false;
    const nextSteps: PlayGoalStep[] = existing.state.steps.map((step) => {
      const patched = patches.get(step.id);
      if (patched === undefined) return step;
      if (
        patched !== step.status &&
        patched !== 'blocked' &&
        (patched === 'in_progress' || patched === 'done' || step.status === 'blocked')
      ) {
        stepMadeProgress = true;
      }
      return { id: step.id, label: step.label, status: patched };
    });

    const allDone = nextSteps.length > 0 && nextSteps.every((s) => s.status === 'done');
    const existingParents = existing.state.parentStack;
    const nowMs = this.#now();

    if (allDone && existingParents !== undefined && existingParents.length > 0) {
      const restoredState = restoreGoalFromParentStack(existingParents, nowMs, true);
      this.#records.set(key, {
        entityId,
        pluginId,
        bodyId: existing.bodyId ?? bodyId ?? null,
        state: restoredState,
      });
      return {
        ok: true,
        goal: restoredState,
        poppedSubgoal: {
          goalId: existing.state.goalId,
          title: existing.state.title,
        },
      };
    }

    const nextBlocker = hasBlockerUpdate
      ? (nextExplicitBlocker ?? null)
      : allDone
        ? null
        : existing.state.blocker;
    const hasBlockedPatch = [...patches.values()].some((s) => s === 'blocked');
    const clearedBlockerWithoutBlocking =
      hasBlockerUpdate &&
      existing.state.blocker !== null &&
      nextExplicitBlocker === null &&
      !hasBlockedPatch;
    const madeProgress = stepMadeProgress || clearedBlockerWithoutBlocking;
    const createdAtMs = existing.state.createdAtMs ?? existing.state.updatedAtMs;
    const lastProgressAtMs = madeProgress
      ? nowMs
      : (existing.state.lastProgressAtMs ?? existing.state.updatedAtMs);

    const nextState = freezeGoalState({
      goalId: existing.state.goalId,
      title: existing.state.title,
      source: existing.state.source,
      steps: nextSteps,
      blocker: nextBlocker,
      ...(existingParents !== undefined && existingParents.length > 0
        ? { parentStack: existingParents }
        : {}),
      createdAtMs,
      lastProgressAtMs,
      updatedAtMs: nowMs,
    });

    this.#records.set(key, {
      entityId,
      pluginId,
      bodyId: existing.bodyId ?? bodyId ?? null,
      state: nextState,
    });

    return { ok: true, goal: nextState };
  }

  /**
   * 清理指定 `(entityId, pluginId)` 的会话目标。
   * 若当前存在未完成的 `source: 'player'` 目标且调用来源为 `'self'`，拒绝清理。
   */
  clearGoal(input: PlayClearGoalInput): PlayClearGoalOutcome {
    if (!isPlainObject(input)) {
      throw new PlayGoalError('GOAL_BAD_ARG', 'clearGoal 参数必须是对象');
    }
    const entityId = validateKeyPart(input.entityId, 'entityId');
    const pluginId = validateKeyPart(input.pluginId, 'pluginId');
    const bodyId = validateOptionalBodyId(input.bodyId);
    const source = input.source !== undefined ? validateSource(input.source) : 'self';
    const goalId =
      input.goalId !== undefined
        ? validateIdentifier(input.goalId, 'goalId', PLAY_GOAL_ID_MAX_CHARS)
        : undefined;
    const popSubgoal = validateOptionalBoolean(input.popSubgoal, 'popSubgoal');
    const reasonArg = normalizeOptionalReason(input.reason, 'reason');

    const key = keyOf(entityId, pluginId);
    const existing = this.#records.get(key);
    if (existing === undefined) {
      return { ok: false, reason: 'no-goal', currentGoal: null };
    }
    if (bodyId !== undefined && existing.bodyId !== null && existing.bodyId !== bodyId) {
      return { ok: false, reason: 'no-goal', currentGoal: null };
    }
    if (goalId !== undefined && existing.state.goalId !== goalId) {
      return { ok: false, reason: 'goal-id-mismatch', currentGoal: existing.state };
    }

    const nowMs = this.#now();
    const stale = isPlayGoalStale(existing.state, nowMs, this.#staleThresholdMs);

    if (popSubgoal) {
      const existingParents = existing.state.parentStack;
      if (existingParents === undefined || existingParents.length === 0) {
        return { ok: false, reason: 'no-parent-goal', currentGoal: existing.state };
      }
      if (source === 'self' && isActivePlayerGoal(existing.state) && !stale) {
        return { ok: false, reason: 'player-goal-active', currentGoal: existing.state };
      }
      const archivedStaleGoal = stale
        ? buildArchivedStaleGoal(existing.state, reasonArg)
        : undefined;
      const restoredGoal = restoreGoalFromParentStack(existingParents, nowMs, false);
      this.#records.set(key, {
        entityId,
        pluginId,
        bodyId: existing.bodyId ?? bodyId ?? null,
        state: restoredGoal,
      });
      return {
        ok: true,
        goal: null,
        restoredGoal,
        ...(archivedStaleGoal !== undefined ? { archivedStaleGoal } : {}),
      };
    }

    if (
      source === 'self' &&
      hasFreshPlayerGoalInStack(existing.state, nowMs, this.#staleThresholdMs)
    ) {
      return { ok: false, reason: 'player-goal-active', currentGoal: existing.state };
    }

    const archivedStaleGoal = stale
      ? buildArchivedStaleGoal(existing.state, reasonArg)
      : undefined;
    this.#records.delete(key);
    return {
      ok: true,
      goal: null,
      ...(archivedStaleGoal !== undefined ? { archivedStaleGoal } : {}),
    };
  }

  /** 读取指定 `(entityId, pluginId)` 的当前目标。 */
  read(entityId: string, pluginId: string): PlayGoalState | null {
    return this.#records.get(keyOf(entityId, pluginId))?.state ?? null;
  }

  /** 列出全部未完成活跃目标快照（供重启衔接持久化使用）。 */
  listActiveSnapshots(): readonly {
    readonly entityId: string;
    readonly pluginId: string;
    readonly goal: PlayGoalState;
  }[] {
    const out: Array<{
      readonly entityId: string;
      readonly pluginId: string;
      readonly goal: PlayGoalState;
    }> = [];
    for (const rec of this.#records.values()) {
      if (isPlayGoalCompleted(rec.state)) continue;
      out.push({
        entityId: rec.entityId,
        pluginId: rec.pluginId,
        goal: rec.state,
      });
    }
    return out;
  }

  /**
   * 恢复上次重启/异常中断前保存的未完成目标快照。
   * `bodyId` 置为 `null`，待新会话 `onBodyBound` 提交时由 `reconcileBoundBody` 自动补绑；
   * `updatedAtMs` 刷新至 `nowMs`，避免离线时长直接触发陈旧阈值。
   */
  restoreSnapshot(
    entityId: string,
    pluginId: string,
    snapshot: PlayGoalState,
    nowMs = this.#now(),
  ): PlayGoalState | null {
    const validEntity = validateKeyPart(entityId, 'entityId');
    const validPlugin = validateKeyPart(pluginId, 'pluginId');
    if (
      snapshot === null ||
      snapshot === undefined ||
      typeof snapshot !== 'object' ||
      typeof snapshot.goalId !== 'string' ||
      snapshot.goalId.trim() === '' ||
      typeof snapshot.title !== 'string' ||
      snapshot.title.trim() === '' ||
      !Array.isArray(snapshot.steps) ||
      isPlayGoalCompleted(snapshot)
    ) {
      return null;
    }

    const clonedSteps: PlayGoalStep[] = snapshot.steps.map((s) =>
      Object.freeze({
        id: s.id,
        label: s.label,
        status: s.status,
      }),
    );
    const clonedParents: PlayGoalParentFrame[] | undefined =
      Array.isArray(snapshot.parentStack) && snapshot.parentStack.length > 0
        ? snapshot.parentStack.map((frame) =>
            Object.freeze({
              goalId: frame.goalId,
              title: frame.title,
              source: frame.source,
              steps: Object.freeze(
                frame.steps.map((s: PlayGoalStep) =>
                  Object.freeze({ id: s.id, label: s.label, status: s.status }),
                ),
              ),
              blocker: frame.blocker,
              updatedAtMs: nowMs,
              ...(frame.resumeReason !== undefined ? { resumeReason: frame.resumeReason } : {}),
            }),
          )
        : undefined;

    const restored: PlayGoalState = Object.freeze({
      goalId: snapshot.goalId,
      title: snapshot.title,
      source: snapshot.source,
      steps: Object.freeze(clonedSteps),
      blocker: snapshot.blocker,
      updatedAtMs: nowMs,
      ...(clonedParents !== undefined ? { parentStack: Object.freeze(clonedParents) } : {}),
    });

    this.#records.set(keyOf(validEntity, validPlugin), {
      entityId: validEntity,
      pluginId: validPlugin,
      bodyId: null,
      state: restored,
    });
    return restored;
  }

  /**
   * 身体绑定正式提交后的目标对账：
   *   - 驱逐属于旧 `bodyId` 的残留目标；
   *   - 为握手预写入的 `bodyId === null` 目标补绑正式 `bodyId`。
   */
  reconcileBoundBody(entityId: string, pluginId: string, bodyId: string): void {
    const key = keyOf(entityId, pluginId);
    const existing = this.#records.get(key);
    if (existing === undefined) return;
    if (existing.bodyId !== null && existing.bodyId !== bodyId) {
      this.#records.delete(key);
      return;
    }
    if (existing.bodyId === null) {
      this.#records.set(key, { ...existing, bodyId });
    }
  }

  /**
   * 清理指定 `(entityId, pluginId)` 的目标。
   * 传入 `bodyId` 时仅清理匹配该 `bodyId`（或未绑定 `bodyId`）的记录，防止旧连接误删重连目标。
   */
  clearByPlugin(entityId: string, pluginId: string, bodyId?: string): void {
    const key = keyOf(entityId, pluginId);
    if (bodyId !== undefined) {
      const existing = this.#records.get(key);
      if (existing !== undefined && existing.bodyId !== null && existing.bodyId !== bodyId) {
        return;
      }
    }
    this.#records.delete(key);
  }

  /** 插件卸载/失活时清理该插件名下全部实体的目标。 */
  clearPlugin(pluginId: string): void {
    const suffix = `\u0000${pluginId}`;
    for (const key of [...this.#records.keys()]) {
      if (key.endsWith(suffix)) {
        this.#records.delete(key);
      }
    }
  }

  /** 实体离场/删除时清理其全部会话目标。 */
  clearEntity(entityId: string): void {
    const prefix = `${entityId}\u0000`;
    for (const key of [...this.#records.keys()]) {
      if (key.startsWith(prefix)) {
        this.#records.delete(key);
      }
    }
  }

  /** 清空全部内存目标（如 `@wisp/play` 卸载时）。 */
  clearAll(): void {
    this.#records.clear();
  }
}
