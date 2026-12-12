/**
 * Play Goal / Agenda 契约编译负例（独立严格 tsc 工程）。
 *
 * 验证 @wisp/play-api 对外暴露的 PlayGoalState 与 PlayService 目标方法不可被放宽：
 *   - source 严格收窄为 'player' | 'self'
 *   - step status 严格收窄为 'pending' | 'in_progress' | 'done' | 'blocked'
 *   - PlayGoalState / steps 为只读结构，不暴露地址/身份/entityId 等内部字段
 *   - setGoal / updateGoalStep / clearGoal / goalOf 参数契约严格校验
 */

import type {
  PlayActionFailureStreak,
  PlayArchivedStaleGoal,
  PlayClearGoalInput,
  PlayClearGoalOutcome,
  PlayGoalMutationResult,
  PlayGoalParentFrame,
  PlayGoalState,
  PlayGoalStep,
  PlayService,
  PlaySetGoalInput,
  PlaySetGoalOutcome,
  PlayUpdateGoalStepInput,
  PlayUpdateGoalStepOutcome,
  PlayWorldNoteEntry,
  PlayWorldNoteQueryFilter,
  PlaybookSearchEntry,
  PlaybookSearchResult,
} from '@wisp/play-api';
import type { PromptRecentTurn } from '@wisp/plugin-api';

declare const play: PlayService;
declare const goal: PlayGoalState;
declare const stepItem: PlayGoalStep;

// ---------------------------------------------------------------------------
// 1. PlayGoalState 结构与只读性约束
// ---------------------------------------------------------------------------

const badSource: PlayGoalState = {
  goalId: 'g1',
  title: 'test',
  // @ts-expect-error source 只能是 'player' | 'self'
  source: 'npc',
  steps: [],
  blocker: null,
  updatedAtMs: 1,
};
void badSource;

const badStepStatus: PlayGoalState = {
  goalId: 'g1',
  title: 'test',
  source: 'self',
  // @ts-expect-error step.status 只能是 pending | in_progress | done | blocked
  steps: [{ id: 's1', label: 'x', status: 'completed' }],
  blocker: null,
  updatedAtMs: 1,
};
void badStepStatus;

// @ts-expect-error steps 是 readonly 数组，不可就地 push
goal.steps.push({ id: 's2', label: 'y', status: 'pending' });

// @ts-expect-error goal.title 为只读字段
goal.title = 'mutated';

// @ts-expect-error PlayGoalStep.status 为只读字段
stepItem.status = 'done';

// @ts-expect-error PlayGoalStep.label 为只读字段
stepItem.label = 'mutated';

// @ts-expect-error PlayGoalState 不得包含内部 bodyId 字段
void goal.bodyId;

// @ts-expect-error PlayGoalState 不得包含内部 entityId 字段
void goal.entityId;

// @ts-expect-error PlayGoalState 不得包含地址字段
void goal.address;

// ---------------------------------------------------------------------------
// 2. PlayService 目标方法入参严格约束
// ---------------------------------------------------------------------------

// @ts-expect-error setGoal 必须包含 source
const missingSource: PlaySetGoalInput = {
  entityId: 'e1',
  pluginId: 'p1',
  title: 'build shelter',
};
void missingSource;

void play.setGoal({
  entityId: 'e1',
  pluginId: 'p1',
  title: 'test',
  source: 'self',
  // @ts-expect-error setGoal 不接受任意未知字段 host
  host: '127.0.0.1',
});

const badUpdateTitle: PlayUpdateGoalStepInput = {
  entityId: 'e1',
  pluginId: 'p1',
  // @ts-expect-error updateGoalStep 不接受覆盖 title（只更新步骤/blocker）
  title: 'overwrite',
};
void badUpdateTitle;

const badClearSource: PlayClearGoalInput = {
  entityId: 'e1',
  pluginId: 'p1',
  // @ts-expect-error clearGoal source 不接受 'unknown'
  source: 'unknown',
};
void badClearSource;

// @ts-expect-error goalOf 仅接受单个 entityId 参数
void play.goalOf('e1', 'extra');

// ---------------------------------------------------------------------------
// 3. 正例必须通过（防止类型退化为 any）
// ---------------------------------------------------------------------------

const okGoal: PlayGoalState | null = play.goalOf('e1');
const okSetRes: PlaySetGoalOutcome = play.setGoal({
  entityId: 'e1',
  pluginId: 'p1',
  title: '建立阶段营地',
  source: 'player',
  steps: [{ id: 's1', label: '勘察周边情况', status: 'in_progress' }],
  blocker: null,
});
const okSetCompat: PlayGoalMutationResult = okSetRes;
const okUpdateRes: PlayUpdateGoalStepOutcome = play.updateGoalStep({
  entityId: 'e1',
  pluginId: 'p1',
  stepId: 's1',
  status: 'done',
});
const okClearRes: PlayClearGoalOutcome = play.clearGoal({
  entityId: 'e1',
  pluginId: 'p1',
  source: 'player',
});

// ---------------------------------------------------------------------------
// 4. 窄化 Outcome 联合负例（防止退化回宽泛联合）
// ---------------------------------------------------------------------------

const badSetOutcomeNullGoal: PlaySetGoalOutcome = {
  ok: true,
  // @ts-expect-error setGoal 成功态不允许 goal: null
  goal: null,
};
const badSetOutcomeReason: PlaySetGoalOutcome = {
  ok: false,
  // @ts-expect-error setGoal 失败原因仅限 'player-goal-active' | 'no-parent-goal' | 'goal-stack-full'
  reason: 'no-goal',
  currentGoal: goal,
};
const badSetOutcomeNullCurrent: PlaySetGoalOutcome = {
  ok: false,
  reason: 'player-goal-active',
  // @ts-expect-error setGoal 失败态 currentGoal 必须为 PlayGoalState（非 null）
  currentGoal: null,
};
const badUpdateOutcomeNullGoal: PlayUpdateGoalStepOutcome = {
  ok: true,
  // @ts-expect-error updateGoalStep 成功态 goal 必须为 PlayGoalState（非 null）
  goal: null,
};
const badUpdateOutcomeReason: PlayUpdateGoalStepOutcome = {
  ok: false,
  // @ts-expect-error updateGoalStep 不包含 'player-goal-active' 拒因
  reason: 'player-goal-active',
  currentGoal: goal,
};
const badClearOutcomeNonNullGoal: PlayClearGoalOutcome = {
  ok: true,
  // @ts-expect-error clearGoal 成功态 goal 必须为 null
  goal,
};
const badClearOutcomeReason: PlayClearGoalOutcome = {
  ok: false,
  // @ts-expect-error clearGoal 不包含 'step-not-found' 拒因
  reason: 'step-not-found',
  currentGoal: null,
};

declare const parentFrame: PlayGoalParentFrame;
// @ts-expect-error PlayGoalParentFrame 为只读结构
parentFrame.title = 'mutated';
// @ts-expect-error parentStack 为只读数组，不可 push
goal.parentStack?.push(parentFrame);
const badSearchEntry: PlaybookSearchEntry = {
  id: 'w1',
  title: 't',
  summary: 's',
  // @ts-expect-error PlaybookSearchEntry 不包含多余字段
  extraField: true,
};
const badSearchRes: PlaybookSearchResult = {
  query: 'q',
  // @ts-expect-error entries 必须是 PlaybookSearchEntry 数组
  entries: 'bad',
};

const badArchivedGoal: PlayArchivedStaleGoal = {
  goalId: 'g1',
  title: 't',
  // @ts-expect-error PlayArchivedStaleGoal.source 只能是 'player' | 'self'
  source: 'system',
  reason: 'stale',
};
const badFailureStreak: PlayActionFailureStreak = {
  activityName: 'gather',
  signature: 'gather:fail',
  count: 3,
  // @ts-expect-error PlayActionFailureStreak.lastOutcome 只能是 'failed' | 'blocked'
  lastOutcome: 'skipped',
  lastSummary: 'failed',
  firstAtMs: 1,
  lastAtMs: 2,
};
declare const noteEntry: PlayWorldNoteEntry;
// @ts-expect-error PlayWorldNoteEntry 为只读结构
noteEntry.value = 'mutated';
// @ts-expect-error exactOptionalPropertyTypes 下 pinned 不接受 undefined
const badNoteEntryOpt: PlayWorldNoteEntry = {
  key: 'bases/home',
  value: 'camp',
  updatedAt: '2026-12-04T00:00:00.000Z',
  updatedAtMs: 1,
  pinned: undefined,
};
// @ts-expect-error exactOptionalPropertyTypes 下 prefix 不接受 undefined
const badNoteQueryFilter: PlayWorldNoteQueryFilter = {
  prefix: undefined,
};
const badPromptRecentTurn: PromptRecentTurn = {
  // @ts-expect-error PromptRecentTurn.role 只能是 'user' | 'assistant'
  role: 'system',
  content: 'hello',
  createdAtMs: 1,
};

void [
  okGoal,
  okSetRes,
  okSetCompat,
  okUpdateRes,
  okClearRes,
  badSearchEntry,
  badSearchRes,
  badArchivedGoal,
  badFailureStreak,
  badNoteEntryOpt,
  badNoteQueryFilter,
  badPromptRecentTurn,
  badSetOutcomeNullGoal,
  badSetOutcomeReason,
  badSetOutcomeNullCurrent,
  badUpdateOutcomeNullGoal,
  badUpdateOutcomeReason,
  badClearOutcomeNonNullGoal,
  badClearOutcomeReason,
];
