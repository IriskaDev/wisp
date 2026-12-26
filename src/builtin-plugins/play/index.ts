/**
 * `@wisp/play` — Built-in shared game-domain Cordis plugin (architecture D4, §8.4).
 *
 * Provides `ctx.play` (`PlayService` from `@wisp/play-api`) while contributing:
 *   - `GameAdapterRegistry` backing `ctx.play.registerGame(adapter)` (tied to caller's Cordis effect)
 *   - `PlaySaveStore`, `UserPresence`, `UserProfile`, `WorldNotesStore`, and `PlayBroker`
 *   - `play_join_world` / `play_leave_world` main-loop tools with dynamic visibility filter
 *   - `play-situation` dynamic prompt context (returns `null` on pure chat entities)
 *   - Full `play.*` ControlApi RPC surface via `ctx.control.register(...)`
 */

import { Context, Service, symbols } from '@deepseek-ai/cordis';
import type { Json, ReasoningEffort, StepPreLlmState } from '@wisp/plugin-api';
import {
  PlayActionError,
  PlayGoalError,
  PlayStateError,
  type GameAdapter,
  type PlayActionClearInput,
  type PlayActionLogEntry,
  type PlayActionLogReadInput,
  type PlayActionLogReadResult,
  type PlayActionRecordInput,
  type PlayAutonomyHelpGateView,
  type PlayClearGoalInput,
  type PlayClearGoalOutcome,
  type PlayGoalState,
  type PlayService,
  type PlaySetGoalInput,
  type PlaySetGoalOutcome,
  type PlaySituation,
  type PlayStateClearInput,
  type PlayStateReportInput,
  type PlayUpdateGoalStepInput,
  type PlayUpdateGoalStepOutcome,
  type PlayWorldNoteEntry,
  type PlayWorldNoteGetInput,
  type PlayWorldNoteQueryInput,
  type PlayWorldNoteRemoveInput,
  type PlayWorldNoteUpsertInput,
} from '@wisp/play-api';
import { ActionLogStore } from '../../play/action-log-store.js';
import type { SelfScheduleStore } from '../../autonomy/self-schedule-store.js';
import {
  DEFAULT_PLAY_AUTONOMY_CONFIG,
  PlayAutonomyScheduler,
  type PlayAutonomyConfig,
  type PlayAutonomySchedulerDeps,
} from '../../play/autonomy-scheduler.js';
import {
  PlayBroker,
  type PlaySessionEndEvent,
  type PlaySessionEvent,
} from '../../play/broker.js';
import { registerPlayControlMethods } from '../../play/control.js';
import { gameIdOfJoinable, saveKeyOf } from '../../play/facade-interface.js';
import {
  PlayGoalStore,
  isPlayGoalCompleted,
  isPlayGoalStale,
  validateGoalKeyPart,
} from '../../play/goal-store.js';
import { UserPresence } from '../../play/presence.js';
import {
  renderRestartHandoffContext,
  type PlayRestartHandoffEntry,
  type PlayRestartHandoffStore,
} from '../../play/restart-handoff.js';
import { PlaySaveStore } from '../../play/save-store.js';
import { judgeSighting } from '../../play/sighting.js';
import { StateSlotStore } from '../../play/state-slot-store.js';
import { UserProfile as UserProfileStore } from '../../play/user-profile.js';
import { WorldBoardStore } from '../../play/world-board.js';
import {
  WorldNotesError,
  WorldNotesStore,
  type WorldNoteUpsertOptions,
} from '../../play/world-notes.js';
import { GameAdapterRegistry } from './adapter-registry.js';
import {
  PLAY_ACTION_RECENT_CONTEXT_NAME,
  PLAY_ACTION_RECENT_CONTEXT_ORDER,
  PLAY_AUTONOMY_GUIDANCE_CONTEXT_NAME,
  PLAY_AUTONOMY_GUIDANCE_CONTEXT_ORDER,
  PLAY_GOAL_CONTEXT_NAME,
  PLAY_GOAL_CONTEXT_ORDER,
  PLAY_PLAYBOOK_INDEX_CONTEXT_NAME,
  PLAY_PLAYBOOK_INDEX_CONTEXT_ORDER,
  PLAY_SITUATION_CONTEXT_NAME,
  PLAY_SITUATION_CONTEXT_ORDER,
  PLAY_WORLD_BOARD_CONTEXT_NAME,
  PLAY_WORLD_BOARD_CONTEXT_ORDER,
  registerPlayAutonomyPromptContexts,
  registerPlayPromptContext,
  renderPlayGoalContext,
  renderPlaySituationContext,
} from './prompt-context.js';
import {
  PLAY_CONSULT_PLAYBOOK_TOOL,
  PLAY_JOIN_WORLD_TOOL,
  PLAY_LEAVE_WORLD_TOOL,
  PLAY_READ_ACTION_LOG_TOOL,
  PLAY_SET_GOAL_TOOL,
  PLAY_UPDATE_GOAL_TOOL,
  PLAY_WORLD_BOARD_TOOL,
  PLAY_WORLD_NOTES_DELETE_TOOL,
  PLAY_WORLD_NOTES_GET_TOOL,
  PLAY_WORLD_NOTES_QUERY_TOOL,
  PLAY_WORLD_NOTES_UPSERT_TOOL,
  registerPlayTools,
} from './tools.js';

export const name = 'wisp-plugin-play';

export const inject = ['kernel', 'entities', 'tools', 'prompts', 'control'] as const;

export interface PlayPluginConfig {
  /** Override base dataDir (defaults to `ctx.kernel.dataDir`). */
  readonly dataDir?: string;
  /** Override wall clock in ms (defaults to `() => ctx.kernel.clock.wallNow()`). */
  readonly now?: () => number;
  /** Optional deletion predicate forwarded to `PlayBroker`. */
  readonly entityDeleting?: (entityId: string) => boolean;
  /** Optional predicate identifying non-active entities (paused / deleting) to suspend autonomy ticks. */
  readonly entityInactive?: (entityId: string) => boolean;
  /** Optional live check for main loop busy state (e.g. `kernel.loopRunner.isLoopBusy(id, 'main')`). */
  readonly isMainLoopBusy?: (entityId: string) => boolean;
  /** Optional timeout (ms) when consulting `adapter.playbook.getIndex` in prompt assembly. */
  readonly playbookIndexTimeoutMs?: number;
  /** Optional `WorldNotesStore` override; pass `null` to disable world-notes rendering. */
  readonly worldNotesStore?: WorldNotesStore | null;
  /** Optional `WorldBoardStore` override; pass `null` to disable shared world-board tools & context. */
  readonly worldBoardStore?: WorldBoardStore | null;
  /** Optional `PlayRestartHandoffStore` for restoring unfinished goals & handoff snippets across restarts. */
  readonly restartHandoffStore?: PlayRestartHandoffStore | null;
  /** Optional shared `SelfScheduleStore` for companion-authored next-thought wakeups. */
  readonly selfScheduleStore?: SelfScheduleStore | null;
  /** Optional predicate indicating kernel shutdown is in progress (skips clearing handoff on forced leave). */
  readonly isShuttingDown?: () => boolean;
  /** Optional soft-stale threshold (ms) for `source: 'player'` goals (defaults to 15 minutes). */
  readonly goalStaleMs?: number;
  /** Optional configuration overrides for `PlayAutonomyScheduler`. */
  readonly autonomy?: PlayAutonomyConfig;
  /** Optional scheduler timer overrides (for deterministic test suites). */
  readonly autonomyTimers?: Pick<PlayAutonomySchedulerDeps, 'setTimer' | 'clearTimer'>;
  /** Optional session lifecycle hooks forwarded to `PlayBroker`. */
  readonly onSessionStart?: (event: PlaySessionEvent) => void | Promise<void>;
  readonly onSessionAbort?: (entityId: string) => void;
  readonly onSessionEnd?: (event: PlaySessionEndEvent) => void;
  /** Optional hook receiving the instantiated `PlayBroker` (e.g. for startup save restore). */
  readonly onBrokerReady?: (broker: PlayBroker) => void;
  /** Optional hook receiving the instantiated `PlayGoalStore` (e.g. for shutdown snapshot flush). */
  readonly onGoalsReady?: (goals: PlayGoalStore) => void;
  /** Optional hook receiving the instantiated `PlayAutonomyScheduler`. */
  readonly onAutonomySchedulerReady?: (scheduler: PlayAutonomyScheduler) => void;
}

/** Unwrap Cordis traceable shadow wrappers (`symbols.shadow`) to recover the caller's Context. */
function unwrapCallerContext(ctx: Context): Context {
  let current: Context = ctx;
  while (Object.hasOwn(current, symbols.shadow)) {
    const proto = Object.getPrototypeOf(current) as Context | null;
    if (proto === null || !Context.is(proto)) break;
    current = proto;
  }
  return current;
}

interface PlayServiceDeps {
  readonly registry: GameAdapterRegistry;
  readonly broker: PlayBroker;
  readonly saves: PlaySaveStore;
  readonly presence: UserPresence;
  readonly profile: UserProfileStore;
  readonly userAccounts: Map<string, string>;
  readonly stateSlots: StateSlotStore;
  readonly actionLogs: ActionLogStore;
  readonly goals: PlayGoalStore;
  readonly worldNotesStore: WorldNotesStore | null;
  readonly autonomyScheduler: PlayAutonomyScheduler;
}

function validateStateKey(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw new PlayStateError('STATE_BAD_ARG', `${field} 必须是非空字符串`);
  }
  const trimmed = value.trim();
  if (trimmed === '' || trimmed !== value || value.includes('\u0000')) {
    throw new PlayStateError('STATE_BAD_ARG', `${field} 格式非法`);
  }
  return value;
}

function validateOptionalBodyId(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim() === '') {
    throw new PlayStateError('STATE_BAD_ARG', 'bodyId 必须是非空字符串');
  }
  return value;
}

function validateActionKey(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw new PlayActionError('ACTION_BAD_ARG', `${field} 必须是非空字符串`);
  }
  const trimmed = value.trim();
  if (trimmed === '' || trimmed !== value || value.includes('\u0000')) {
    throw new PlayActionError('ACTION_BAD_ARG', `${field} 格式非法`);
  }
  return value;
}

function validateOptionalActionBodyId(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim() === '' || value.includes('\u0000')) {
    throw new PlayActionError('ACTION_BAD_ARG', 'bodyId 必须是非空字符串');
  }
  return value;
}

function validateGoalKey(value: unknown, field: string): string {
  return validateGoalKeyPart(value, field);
}

function validateOptionalGoalBodyId(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  return validateGoalKeyPart(value, 'bodyId');
}

function validateWorldNoteKeyPart(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw new WorldNotesError('WORLD_NOTES_BAD_ARG', `${field} 必须是非空字符串`);
  }
  const trimmed = value.trim();
  if (trimmed === '' || trimmed !== value || value.includes('\u0000')) {
    throw new WorldNotesError('WORLD_NOTES_BAD_ARG', `${field} 格式非法`);
  }
  return value;
}

function validateOptionalWorldNoteBodyId(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim() === '' || value.includes('\u0000')) {
    throw new WorldNotesError('WORLD_NOTES_BAD_ARG', 'bodyId 必须是非空字符串');
  }
  return value;
}

/**
 * Cordis `Service` mounted on `ctx.play` implementing `@wisp/play-api` `PlayService`.
 *
 * Uses TypeScript `private` fields (never ES `#private`) for Cordis shadow proxy compatibility,
 * and binds every `registerGame(adapter)` registration to the caller plugin's Cordis `ctx.effect`.
 */
export class PlayServiceProvider extends Service implements PlayService {
  static readonly provide = 'play';

  private readonly _deps: PlayServiceDeps;

  constructor(ctx: Context, deps: PlayServiceDeps) {
    super(ctx, 'play');
    this._deps = deps;
  }

  registerGame(adapter: GameAdapter): () => void {
    // Eagerly validate before attaching an effect to the caller's fiber.
    this._deps.registry.validateAdapter(adapter);

    const callerCtx = unwrapCallerContext(this.ctx);
    let unregisterFromRegistry: (() => void) | null = null;
    let disposed = false;

    const unregister = (): void => {
      if (disposed) return;
      disposed = true;
      const fn = unregisterFromRegistry;
      unregisterFromRegistry = null;
      fn?.();
    };

    const disposeEffect = callerCtx.effect(() => {
      unregisterFromRegistry = this._deps.registry.registerGame(adapter);
      return () => {
        unregister();
      };
    }, `ctx.play.registerGame(${JSON.stringify(adapter.pluginId)})`);

    return (): void => {
      unregister();
      void disposeEffect();
    };
  }

  isUserAccount(pluginId: string | null, speakerName: string | null): boolean {
    if (speakerName === null || speakerName === '') return false;
    if (pluginId !== null) {
      return this._deps.userAccounts.get(pluginId) === speakerName;
    }
    for (const account of this._deps.userAccounts.values()) {
      if (account === speakerName) return true;
    }
    return false;
  }

  situationOf(entityId: string): Promise<PlaySituation> {
    return this._deps.broker.situationOf(entityId);
  }

  isInPlaySession(entityId: string): boolean {
    return this._deps.broker.activeWorldOf(entityId) !== null;
  }

  async recordSighting(input: {
    readonly pluginId: string;
    readonly addressDigest: string;
    readonly speakerName: string;
  }): Promise<void> {
    const verdict = await judgeSighting({
      pluginId: input.pluginId,
      profile: this._deps.profile,
      speakerName: input.speakerName,
    });
    if (!verdict.hit) return;

    const joinable = this._deps.registry
      .listJoinable()
      .find((j) => j.pluginId === input.pluginId);
    if (joinable === undefined) return;

    const gameId = gameIdOfJoinable(joinable);
    const saveKey = joinable.saveKey;

    // Locate known address metadata from attached entities' saves.
    for (const scope of this.ctx.entities.list()) {
      try {
        const read = await this._deps.saves.read(scope.entityId, input.pluginId, gameId, saveKey);
        if (!read.exists) continue;
        const matched = read.save.worlds.find(
          (w) => w.addressDigest === input.addressDigest || w.worldKey === input.addressDigest,
        );
        if (matched !== undefined) {
          await this._deps.presence.report({
            pluginId: input.pluginId,
            address: matched.address,
            addressDigest: matched.addressDigest,
            label: matched.label,
            source: 'in-game-sighting',
          });
          return;
        }
      } catch {
        // Ignore individual corrupt saves while scanning for sighting address.
      }
    }

    // Fallback: refresh previously stored presence entry if digest matches.
    try {
      const snap = await this._deps.presence.snapshot();
      if (
        snap.stored !== null &&
        snap.stored.pluginId === input.pluginId &&
        snap.stored.addressDigest === input.addressDigest
      ) {
        await this._deps.presence.report({
          pluginId: snap.stored.pluginId,
          address: snap.stored.address,
          addressDigest: snap.stored.addressDigest,
          label: snap.stored.label,
          source: 'in-game-sighting',
        });
      }
    } catch {
      // Sighting refresh is best-effort.
    }
  }

  reportState(input: PlayStateReportInput): void {
    if (input === null || typeof input !== 'object' || Array.isArray(input)) {
      throw new PlayStateError('STATE_BAD_ARG', '状态上报参数必须是对象');
    }
    const entityId = validateStateKey(input.entityId, 'entityId');
    const pluginId = validateStateKey(input.pluginId, 'pluginId');
    const bodyId = validateOptionalBodyId(input.bodyId);

    const verdict = this._deps.registry.verifyStateBinding(entityId, pluginId, bodyId);
    if (!verdict.ok) {
      throw new PlayStateError('STATE_BODY_UNKNOWN', verdict.reason);
    }

    const normalized: PlayStateReportInput =
      verdict.bodyId !== null
        ? { ...input, entityId, pluginId, bodyId: verdict.bodyId }
        : { ...input, entityId, pluginId };
    this._deps.stateSlots.report(normalized);
  }

  clearState(input: PlayStateClearInput): void {
    if (input === null || typeof input !== 'object' || Array.isArray(input)) {
      throw new PlayStateError('STATE_BAD_ARG', '状态清理参数必须是对象');
    }
    const entityId = validateStateKey(input.entityId, 'entityId');
    const pluginId = validateStateKey(input.pluginId, 'pluginId');
    const bodyId = validateOptionalBodyId(input.bodyId);
    this._deps.stateSlots.clearByPlugin(entityId, pluginId, bodyId);
  }

  recordAction(input: PlayActionRecordInput): PlayActionLogEntry {
    if (input === null || typeof input !== 'object' || Array.isArray(input)) {
      throw new PlayActionError('ACTION_BAD_ARG', '行动日志上报参数必须是对象');
    }
    const entityId = validateActionKey(input.entityId, 'entityId');
    const pluginId = validateActionKey(input.pluginId, 'pluginId');
    const bodyId = validateOptionalActionBodyId(input.bodyId);

    const verdict = this._deps.registry.verifyStateBinding(entityId, pluginId, bodyId);
    if (!verdict.ok) {
      throw new PlayActionError('ACTION_BODY_UNKNOWN', verdict.reason);
    }

    const normalized: PlayActionRecordInput =
      verdict.bodyId !== null
        ? { ...input, entityId, pluginId, bodyId: verdict.bodyId }
        : { ...input, entityId, pluginId };
    const entry = this._deps.actionLogs.record(normalized);
    if (entry.seq > 0) {
      this._deps.autonomyScheduler.onActionRecorded(entityId, entry);
    }
    return entry;
  }

  readActionLog(input: PlayActionLogReadInput): PlayActionLogReadResult {
    return this._deps.actionLogs.readByEntity(input);
  }

  clearActionLog(input: PlayActionClearInput): void {
    if (input === null || typeof input !== 'object' || Array.isArray(input)) {
      throw new PlayActionError('ACTION_BAD_ARG', '行动日志清理参数必须是对象');
    }
    const entityId = validateActionKey(input.entityId, 'entityId');
    const pluginId = validateActionKey(input.pluginId, 'pluginId');
    const bodyId = validateOptionalActionBodyId(input.bodyId);
    this._deps.actionLogs.clearByPlugin(entityId, pluginId, bodyId);
  }

  autonomyHelpGateOf(entityId: string): PlayAutonomyHelpGateView {
    const validEntityId = validateActionKey(entityId, 'entityId');
    return this._deps.autonomyScheduler.helpGateOf(validEntityId);
  }

  goalOf(entityId: string): PlayGoalState | null {
    const validEntityId = validateGoalKey(entityId, 'entityId');
    const active = this._deps.broker.activeWorldOf(validEntityId);
    return active === null ? null : this._deps.goals.read(validEntityId, active.pluginId);
  }

  setGoal(input: PlaySetGoalInput): PlaySetGoalOutcome {
    if (input === null || typeof input !== 'object' || Array.isArray(input)) {
      throw new PlayGoalError('GOAL_BAD_ARG', 'setGoal 参数必须是对象');
    }
    const entityId = validateGoalKey(input.entityId, 'entityId');
    const pluginId = validateGoalKey(input.pluginId, 'pluginId');
    const bodyId = validateOptionalGoalBodyId(input.bodyId);

    const verdict = this._deps.registry.verifyStateBinding(entityId, pluginId, bodyId);
    if (!verdict.ok) {
      throw new PlayGoalError('GOAL_BODY_UNKNOWN', verdict.reason);
    }

    const normalized: PlaySetGoalInput =
      verdict.bodyId !== null
        ? { ...input, entityId, pluginId, bodyId: verdict.bodyId }
        : { ...input, entityId, pluginId };
    return this._deps.goals.setGoal(normalized);
  }

  updateGoalStep(input: PlayUpdateGoalStepInput): PlayUpdateGoalStepOutcome {
    if (input === null || typeof input !== 'object' || Array.isArray(input)) {
      throw new PlayGoalError('GOAL_BAD_ARG', 'updateGoalStep 参数必须是对象');
    }
    const entityId = validateGoalKey(input.entityId, 'entityId');
    const pluginId = validateGoalKey(input.pluginId, 'pluginId');
    const bodyId = validateOptionalGoalBodyId(input.bodyId);

    const verdict = this._deps.registry.verifyStateBinding(entityId, pluginId, bodyId);
    if (!verdict.ok) {
      throw new PlayGoalError('GOAL_BODY_UNKNOWN', verdict.reason);
    }

    const normalized: PlayUpdateGoalStepInput =
      verdict.bodyId !== null
        ? { ...input, entityId, pluginId, bodyId: verdict.bodyId }
        : { ...input, entityId, pluginId };
    return this._deps.goals.updateGoalStep(normalized);
  }

  clearGoal(input: PlayClearGoalInput): PlayClearGoalOutcome {
    if (input === null || typeof input !== 'object' || Array.isArray(input)) {
      throw new PlayGoalError('GOAL_BAD_ARG', 'clearGoal 参数必须是对象');
    }
    const entityId = validateGoalKey(input.entityId, 'entityId');
    const pluginId = validateGoalKey(input.pluginId, 'pluginId');
    const bodyId = validateOptionalGoalBodyId(input.bodyId);

    const verdict = this._deps.registry.verifyStateBinding(entityId, pluginId, bodyId);
    if (!verdict.ok) {
      if (bodyId !== undefined) {
        return { ok: false, reason: 'no-goal', currentGoal: null };
      }
      throw new PlayGoalError('GOAL_BODY_UNKNOWN', verdict.reason);
    }

    const normalized: PlayClearGoalInput =
      verdict.bodyId !== null
        ? { ...input, entityId, pluginId, bodyId: verdict.bodyId }
        : { ...input, entityId, pluginId };
    return this._deps.goals.clearGoal(normalized);
  }

  private _resolveWorldNotesTarget(input: unknown): {
    readonly store: WorldNotesStore;
    readonly entityId: string;
    readonly saveKey: string;
    readonly worldKey: string;
  } {
    if (this._deps.worldNotesStore === null) {
      throw new WorldNotesError('WORLD_NOTES_BAD_ARG', '世界功能笔记存储未启用（worldNotesStore === null）');
    }
    if (input === null || typeof input !== 'object' || Array.isArray(input)) {
      throw new WorldNotesError('WORLD_NOTES_BAD_ARG', '世界笔记参数必须是对象');
    }
    const rec = input as Record<string, unknown>;
    const entityId = validateWorldNoteKeyPart(rec['entityId'], 'entityId');
    const pluginId = validateWorldNoteKeyPart(rec['pluginId'], 'pluginId');
    const bodyId = validateOptionalWorldNoteBodyId(rec['bodyId']);

    const active = this._deps.broker.activeWorldOf(entityId);
    if (active === null || active.pluginId !== pluginId) {
      throw new WorldNotesError(
        'WORLD_NOTES_BAD_ARG',
        `实体 ${entityId} 当前未处于插件 ${pluginId} 的活跃世界内`,
      );
    }
    const verdict = this._deps.registry.verifyStateBinding(entityId, pluginId, bodyId);
    if (!verdict.ok) {
      throw new WorldNotesError('WORLD_NOTES_BAD_ARG', verdict.reason);
    }

    return {
      store: this._deps.worldNotesStore,
      entityId,
      saveKey: active.saveKey,
      worldKey: active.worldKey,
    };
  }

  async upsertWorldNote(input: PlayWorldNoteUpsertInput): Promise<PlayWorldNoteEntry> {
    const target = this._resolveWorldNotesTarget(input);
    const opts: WorldNoteUpsertOptions = {
      ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
      ...(input.tags !== undefined ? { tags: input.tags } : {}),
    };
    return await target.store.upsert(
      target.entityId,
      target.saveKey,
      target.worldKey,
      input.key,
      input.value,
      opts,
    );
  }

  async removeWorldNote(input: PlayWorldNoteRemoveInput): Promise<boolean> {
    const target = this._resolveWorldNotesTarget(input);
    return await target.store.remove(
      target.entityId,
      target.saveKey,
      target.worldKey,
      input.key,
    );
  }

  async getWorldNote(input: PlayWorldNoteGetInput): Promise<PlayWorldNoteEntry | null> {
    const target = this._resolveWorldNotesTarget(input);
    return await target.store.get(
      target.entityId,
      target.saveKey,
      target.worldKey,
      input.key,
    );
  }

  async queryWorldNotes(input: PlayWorldNoteQueryInput): Promise<readonly PlayWorldNoteEntry[]> {
    const target = this._resolveWorldNotesTarget(input);
    return await target.store.query(
      target.entityId,
      target.saveKey,
      target.worldKey,
      input.filter,
    );
  }
}

export function apply(ctx: Context, config: PlayPluginConfig = {}): void {
  const dataDir = config.dataDir ?? ctx.kernel.dataDir;
  const now = config.now ?? (() => ctx.kernel.clock.wallNow());
  const nowIso = (): string => new Date(now()).toISOString();

  const adapterRegistry = new GameAdapterRegistry(ctx.entities);
  const stateSlots = new StateSlotStore({ now });
  const actionLogs = new ActionLogStore({ now });
  const goals = new PlayGoalStore({
    now,
    ...(config.goalStaleMs !== undefined ? { staleThresholdMs: config.goalStaleMs } : {}),
  });
  config.onGoalsReady?.(goals);
  const restartHandoffStore = config.restartHandoffStore ?? null;
  const activeHandoffByEntity = new Map<string, PlayRestartHandoffEntry>();
  const saves = new PlaySaveStore({ dataDir, now: nowIso });
  const presence = new UserPresence({
    dataDir,
    now,
    isJoinable: (pluginId) => adapterRegistry.hasAdapter(pluginId),
    validateAddress: (pluginId, address) => adapterRegistry.validateAddress(pluginId, address),
  });
  const profile = new UserProfileStore({ dataDir, now: nowIso });
  const worldNotesStore =
    config.worldNotesStore === undefined
      ? new WorldNotesStore({ dataDir, now })
      : config.worldNotesStore;
  const worldBoardStore =
    config.worldBoardStore === undefined
      ? new WorldBoardStore({ dataDir, now })
      : config.worldBoardStore;

  const userAccounts = new Map<string, string>();
  let userAccountsTail: Promise<void> = Promise.resolve();
  const refreshUserAccounts = (): Promise<void> => {
    const next = userAccountsTail.then(async () => {
      try {
        const accounts = await profile.list();
        userAccounts.clear();
        for (const account of accounts) {
          userAccounts.set(account.pluginId, account.account);
        }
      } catch {
        // Fail closed if user-profile.json is unreadable.
        userAccounts.clear();
      }
    });
    userAccountsTail = next.catch(() => undefined);
    return next;
  };
  refreshUserAccounts().catch(() => undefined);

  const isPlayerActor = (pluginId: string, sourceActorId: unknown): boolean =>
    typeof sourceActorId === 'string' &&
    sourceActorId !== '' &&
    userAccounts.get(pluginId) === sourceActorId;

  let brokerRef: PlayBroker | null = null;
  const autonomyScheduler = new PlayAutonomyScheduler(
    {
      now,
      ...(config.autonomyTimers?.setTimer !== undefined
        ? { setTimer: config.autonomyTimers.setTimer }
        : {}),
      ...(config.autonomyTimers?.clearTimer !== undefined
        ? { clearTimer: config.autonomyTimers.clearTimer }
        : {}),
      isGateRunning: () => ctx.kernel.gate.running,
      isEntityInactive: (entityId) =>
        Boolean(config.entityInactive?.(entityId) || config.entityDeleting?.(entityId)),
      hasActiveWorld: (entityId) => {
        const active = brokerRef?.activeWorldOf(entityId) ?? null;
        if (active === null) return false;
        const binding = adapterRegistry.verifyStateBinding(entityId, active.pluginId);
        return binding.ok && binding.bodyId !== null;
      },
      hasEntityScope: (entityId) => ctx.entities.get(entityId) !== undefined,
      ...(config.isMainLoopBusy !== undefined
        ? { isMainLoopBusy: config.isMainLoopBusy }
        : {}),
      dispatchMainTrigger: async (entityId, input) => {
        const scope = ctx.entities.get(entityId);
        if (scope === undefined) {
          throw new Error(`Entity scope unavailable: ${entityId}`);
        }
        return await scope.loops.main.enqueueTrigger(input);
      },
      getIncrementalActions: (entityId, pluginId, sinceSeq) =>
        actionLogs.readByEntity({ entityId, pluginId, sinceSeq, limit: 20 }).entries,
      latestActionSeq: (entityId) => actionLogs.latestSeqOf(entityId),
      getGoal: (entityId, pluginId) => goals.read(entityId, pluginId),
      isIdleActivity: (entityId, pluginId) => {
        const snap = stateSlots.read(entityId, pluginId);
        if (snap === null || snap.activity === null) return true;
        if (snap.activity.scope !== undefined) {
          return snap.activity.scope === 'idle';
        }
        const nameNorm = snap.activity.name.trim().toLowerCase();
        const stateNorm = snap.activity.state.trim().toLowerCase();
        return nameNorm === 'idle' || stateNorm === 'idle';
      },
      getForegroundTaskStatus: (entityId, pluginId, nowMs) => {
        const prog = stateSlots.getActivityProgress(entityId, pluginId, nowMs);
        return {
          running: prog.scope === 'foreground',
          activityName: prog.activityName,
          startedAtMs: prog.startedAtMs,
          lastStateChangeAtMs: prog.lastChangedAtMs,
        };
      },
      isGoalStale: (goal, nowMs) => goals.isStale(goal, nowMs),
      ...(config.selfScheduleStore != null
        ? { selfScheduleStore: config.selfScheduleStore }
        : {}),
    },
    config.autonomy,
  );

  const broker = new PlayBroker({
    facade: adapterRegistry,
    saves,
    presence,
    now,
    entityExists: (entityId) => ctx.entities.get(entityId) !== undefined,
    entityDisplayName: (entityId) => ctx.entities.get(entityId)?.config.displayName ?? null,
    isReservedUsername: async (pluginId, username) => {
      await userAccountsTail.catch(() => undefined);
      const account = userAccounts.get(pluginId);
      return (
        typeof account === 'string' &&
        account !== '' &&
        account.toLowerCase() === username.toLowerCase()
      );
    },
    ...(config.entityDeleting === undefined ? {} : { entityDeleting: config.entityDeleting }),
    onSessionStart: async (event) => {
      goals.clearEntity(event.entityId);
      activeHandoffByEntity.delete(event.entityId);
      if (restartHandoffStore !== null) {
        const restored = restartHandoffStore.consumeHandoffForSession(
          event.entityId,
          event.pluginId,
          event.worldKey,
          now(),
        );
        if (restored !== null) {
          if (restored.pendingGoal !== null) {
            goals.restoreSnapshot(event.entityId, event.pluginId, restored.pendingGoal, now());
          }
          if (restored.pendingGoal !== null || restored.recentSnippets.length > 0) {
            activeHandoffByEntity.set(event.entityId, restored);
          }
        }
      }
      try {
        await userAccountsTail.catch(() => undefined);
        if (worldNotesStore !== null) {
          await worldNotesStore
            .preload(event.entityId, event.saveKey, event.worldKey)
            .catch(() => undefined);
        }
        if (worldBoardStore !== null) {
          await worldBoardStore
            .preload(event.pluginId, event.worldKey)
            .catch(() => undefined);
        }
        if (config.selfScheduleStore != null) {
          await config.selfScheduleStore.preload(event.entityId).catch(() => undefined);
        }
        await config.onSessionStart?.(event);
      } finally {
        const cur = brokerRef?.activeWorldOf(event.entityId) ?? null;
        if (
          cur !== null &&
          cur.pluginId === event.pluginId &&
          cur.worldKey === event.worldKey
        ) {
          autonomyScheduler.onSessionStart({
            entityId: event.entityId,
            pluginId: event.pluginId,
            worldKey: event.worldKey,
            worldLabel: event.worldLabel,
          });
        }
      }
    },
    onSessionAbort: (entityId) => {
      goals.clearEntity(entityId);
      activeHandoffByEntity.delete(entityId);
      autonomyScheduler.onSessionEnd(entityId);
      config.onSessionAbort?.(entityId);
    },
    onSessionEnd: (event) => {
      stateSlots.clearByPlugin(event.entityId, event.pluginId, event.bodyId ?? undefined);
      actionLogs.clearByPlugin(event.entityId, event.pluginId, event.bodyId ?? undefined);
      goals.clearByPlugin(event.entityId, event.pluginId, event.bodyId ?? undefined);
      activeHandoffByEntity.delete(event.entityId);
      if (config.isShuttingDown?.() !== true && event.trigger === 'leave') {
        restartHandoffStore?.clearWorld(event.entityId, event.pluginId, event.worldKey);
        void config.selfScheduleStore?.clear(event.entityId, 'play');
      }
      autonomyScheduler.onSessionEnd(event.entityId, event.pluginId);
      config.onSessionEnd?.(event);
    },
  });
  brokerRef = broker;

  // Wire adapter body-lost/died/unbound/deactivated events -> PlayBroker, StateSlotStore, ActionLogStore, PlayGoalStore & AutonomyScheduler cleanup.
  ctx.effect(() => {
    const unsubBody = adapterRegistry.onBodyEvent(async (event) => {
      if (event.pluginId !== null) {
        stateSlots.clearByPlugin(event.entityId, event.pluginId);
        actionLogs.clearByPlugin(event.entityId, event.pluginId);
        goals.clearByPlugin(event.entityId, event.pluginId);
      } else {
        stateSlots.clearEntity(event.entityId);
        actionLogs.clearEntity(event.entityId);
        goals.clearEntity(event.entityId);
      }
      autonomyScheduler.onSessionEnd(event.entityId, event.pluginId ?? undefined);
      await broker.onBodyEvent({
        entityId: event.entityId,
        pluginId: event.pluginId,
        kind: event.kind,
      });
    });
    const unsubBound = adapterRegistry.onBodyBound((event) => {
      stateSlots.reconcileBoundBody(event.entityId, event.pluginId, event.bodyId);
      actionLogs.reconcileBoundBody(event.entityId, event.pluginId, event.bodyId);
      goals.reconcileBoundBody(event.entityId, event.pluginId, event.bodyId);
      autonomyScheduler.onSessionReady(event.entityId, event.pluginId);
    });
    const unsubUnbound = adapterRegistry.onBodyUnbound((event) => {
      stateSlots.clearByPlugin(event.entityId, event.pluginId, event.bodyId ?? undefined);
      actionLogs.clearByPlugin(event.entityId, event.pluginId, event.bodyId ?? undefined);
      goals.clearByPlugin(event.entityId, event.pluginId, event.bodyId ?? undefined);
    });
    const unsubLifecycle = adapterRegistry.onLifecycle((event) => {
      if (event.kind === 'deactivated') {
        stateSlots.clearPlugin(event.pluginId);
        actionLogs.clearPlugin(event.pluginId);
        goals.clearPlugin(event.pluginId);
        autonomyScheduler.onPluginDeactivated(event.pluginId);
        void broker.onPluginDeactivated(event.pluginId).catch(() => undefined);
      }
    });
    return () => {
      unsubBody();
      unsubBound();
      unsubUnbound();
      unsubLifecycle();
      autonomyScheduler.dispose();
      stateSlots.clearAll();
      actionLogs.clearAll();
      goals.clearAll();
      activeHandoffByEntity.clear();
      adapterRegistry.dispose();
    };
  }, `${name}:adapter-wiring`);

  // Clean up per-entity active world state, slots, action logs, goals, notes cache & autonomy state when an entity detaches.
  ctx.effect(() => {
    return ctx.entities.onAttach((scope) => {
      // ⚠️ 必须 **return 这个 promise**，不能 `void` 后即返回。
      //
      // `Kernel` 在 `entity.purge` 前会等待每个作用域的 dispose 落地，再去
      // `rm` 掉 `entities/<id>`。如果这里 fire-and-forget，`broker` 解绑路径里
      // 的存档写入（`PlaySaveStore.#writeAtomic` 是「先 mkdir 再 rename」）
      // 就可能落在 `rm` **之后**，把刚删掉的目录重新建出来 —— 于是
      // `entity.purge` 已回 `dataDeleted: true`，磁盘上却复活一个带存档的
      // 孤儿目录，且没有任何人再会去清它。
      return () => {
        stateSlots.clearEntity(scope.entityId);
        actionLogs.clearEntity(scope.entityId);
        goals.clearEntity(scope.entityId);
        activeHandoffByEntity.delete(scope.entityId);
        worldNotesStore?.clearCacheForEntity(scope.entityId);
        autonomyScheduler.onEntityDetached(scope.entityId);
        return broker.detachDeletingEntity(scope.entityId).catch(() => undefined);
      };
    });
  }, `${name}:entity-cleanup`);

  const isUrgentStepInLikeTrigger = (t: StepPreLlmState['trigger']): boolean => {
    const rawPriority = t.meta['priority'];
    const priority = typeof rawPriority === 'string' ? rawPriority.trim().toLowerCase() : '';
    const rawKind = t.meta['kind'];
    const kind = typeof rawKind === 'string' ? rawKind.trim().toLowerCase() : '';
    return (
      priority === 'urgent' ||
      t.meta['urgent'] === true ||
      t.meta['stepIn'] === true ||
      kind === 'reflex' ||
      kind === 'damaged-alert' ||
      kind === 'watch-interrupt'
    );
  };

  /**
   * 透明解析在场回合的思考强度（绝不做隐式黑盒降级）：
   *   - 桌面主聊天（`ui-user`）：始终严格遵循伙伴主设置 `reasoningEffort`；
   *   - 快速反应（紧急中断 / 自主巡检首步 / 仅发言收束步）：优先读 `reasoningEffortQuick`，未设则跟随主设置；
   *   - 世界游玩（常规游戏内对话与观察）：优先读 `reasoningEffortWorld`，未设则跟随主设置。
   */
  const resolveExplicitPlayReasoningEffort = (
    stepState: StepPreLlmState,
  ): ReasoningEffort | null => {
    const params = stepState.scope.config.model.params;
    const base = params.reasoningEffort ?? null;
    if (stepState.trigger.sourceKind === 'ui-user') {
      return base;
    }
    const triggers = [stepState.trigger, ...(stepState.absorbedTriggers ?? [])];
    const isWrapUpOnly =
      stepState.step > 0 &&
      (stepState.tools.length === 0 ||
        stepState.tools.every((t) => t.name.endsWith('_say') || t.name === 'stay_silent'));
    const isQuickScene =
      triggers.some((t) => isUrgentStepInLikeTrigger(t)) ||
      isWrapUpOnly ||
      ((stepState.trigger.sourceKind === 'schedule' ||
        autonomyScheduler.isAuthorizedTurn(stepState.turnId)) &&
        stepState.step === 0);

    if (isQuickScene) {
      return params.reasoningEffortQuick ?? base;
    }
    return params.reasoningEffortWorld ?? base;
  };

  // Wire Cordis loop & gate hooks for autonomy admission, fast-model override, and anti-collision reset.
  ctx.effect(() => {
    const unsubGate = ctx.kernel.gate.onPhaseChange((phase) => {
      if (
        phase === 'halting' ||
        phase === 'halted' ||
        phase === 'stopping' ||
        phase === 'faulted'
      ) {
        goals.clearAll();
      }
      autonomyScheduler.onGatePhaseChange(phase);
    });
    const enrichInWorldTriggerMeta = (
      preState: Parameters<Parameters<typeof ctx.on<'agent/pre-turn'>>[1]>[0],
    ): void => {
      if (
        preState.trigger.meta['inWorldSession'] === false ||
        preState.trigger.meta['channel'] === 'group'
      ) {
        return;
      }
      const active = broker.activeWorldOf(preState.scope.entityId);
      if (active === null) return;
      const adapter = adapterRegistry.getAdapter(active.pluginId);
      const speechToolName =
        active.bodyId !== null &&
        adapter?.speechChannel !== undefined &&
        adapter.speechChannel.toolName.trim() !== ''
          ? adapter.speechChannel.toolName.trim()
          : null;
      const hasUiUser =
        preState.trigger.sourceKind === 'ui-user' ||
        (preState.absorbedTriggers ?? []).some((t) => t.sourceKind === 'ui-user');
      const hasPeer =
        preState.trigger.sourceKind === 'peer' ||
        (preState.absorbedTriggers ?? []).some((t) => t.sourceKind === 'peer');
      const needDisableRecent = !hasUiUser;
      const needPlayDialogue = !hasUiUser && !hasPeer;
      const isBoundBody =
        active.bodyId !== null &&
        adapterRegistry.verifyStateBinding(preState.scope.entityId, active.pluginId, active.bodyId).ok;
      const isTaskFinishedWake =
        isBoundBody &&
        preState.trigger.sourceKind === 'observation' &&
        preState.trigger.meta['wakeReason'] === 'task-finished';
      const activeGoal =
        isBoundBody && preState.trigger.sourceKind === 'observation'
          ? goals.read(preState.scope.entityId, active.pluginId)
          : null;
      const hasUnfinishedGoalOnObs = activeGoal !== null && !isPlayGoalCompleted(activeGoal);
      const targetObsSteps = autonomyScheduler.config.activeGoalMaxStepsPerTurn;
      const needsStepBudgetBoost =
        (isTaskFinishedWake || hasUnfinishedGoalOnObs) &&
        preState.trigger.maxStepsPerTurn < targetObsSteps;
      const allTriggersForMeta = [preState.trigger, ...(preState.absorbedTriggers ?? [])];
      const isHumanPlayerTrigger = allTriggersForMeta.some(
        (t) => t.sourceKind === 'external' && isPlayerActor(active.pluginId, t.sourceActorId),
      );
      const nextMeta: Record<string, Json> = {
        ...preState.trigger.meta,
        inWorldSession: true,
        playSessionKey: `${active.pluginId}:${active.worldKey}:${active.bodyId ?? 'unbound'}`,
        ...(isHumanPlayerTrigger ? { isHumanPlayerTrigger: true } : {}),
        ...(needDisableRecent ? { includeRecentChat: false } : {}),
        ...(needPlayDialogue ? { includeRecentPlayDialogue: true } : {}),
        ...(speechToolName !== null ? { activeSpeechToolName: speechToolName } : {}),
      };
      preState.trigger = Object.freeze({
        ...preState.trigger,
        ...(needsStepBudgetBoost ? { maxStepsPerTurn: targetObsSteps } : {}),
        meta: Object.freeze(nextMeta),
      });
    };

    const unsubPreTurn = ctx.on('agent/pre-turn', (preState) => {
      if (preState.loopKind !== 'main') return preState;
      const verdict = autonomyScheduler.consumeAuthorizedEvent(
        preState.trigger.eventId,
        preState.scope.entityId,
        preState.turnId,
      );
      if (verdict.status === 'authorized') {
        preState.trigger = Object.freeze({ ...preState.trigger, taskType: 'external' });
        enrichInWorldTriggerMeta(preState);
        return preState;
      }
      if (verdict.status === 'stale-autonomy') {
        preState.skip = true;
        preState.skipReason = 'play-autonomy-stale';
        return preState;
      }
      if (!preState.skip) {
        enrichInWorldTriggerMeta(preState);
      }
      if (!preState.skip && preState.trigger.sourceKind !== 'schedule') {
        const active = broker.activeWorldOf(preState.scope.entityId);
        const allTriggers = [preState.trigger, ...(preState.absorbedTriggers ?? [])];
        const isPlayer = allTriggers.some(
          (t) =>
            t.sourceKind === 'ui-user' ||
            (t.sourceKind === 'external' &&
              active !== null &&
              isPlayerActor(active.pluginId, t.sourceActorId)),
        );
        if (isPlayer) {
          autonomyScheduler.onPlayerInteractionStarted(preState.scope.entityId);
        }
      }
      return preState;
    });
    const unsubPreLlm = ctx.on('step/pre-llm', (stepState) => {
      if (stepState.loopKind !== 'main') return stepState;
      if (
        autonomyScheduler.isAuthorizedTurn(stepState.turnId) &&
        stepState.trigger.sourceKind !== 'ui-user' &&
        !(stepState.absorbedTriggers ?? []).some((t) => t.sourceKind === 'ui-user')
      ) {
        const override = autonomyScheduler.autonomyModelOverride();
        if (override !== null) {
          stepState.providerId = override.providerId;
          stepState.modelId = override.modelId;
        }
      } else if (
        !stepState.abort &&
        stepState.trigger.sourceKind !== 'schedule'
      ) {
        autonomyScheduler.onNonAutonomyMainTurnStarted(
          stepState.scope.entityId,
          stepState.turnId,
          stepState.step > 0,
        );
      }
      const isGroupOrNonWorld =
        stepState.trigger.meta['inWorldSession'] === false ||
        stepState.trigger.meta['channel'] === 'group';
      const activeInWorld = isGroupOrNonWorld ? null : broker.activeWorldOf(stepState.scope.entityId);
      if (!stepState.abort && activeInWorld !== null) {
        stepState.reasoningEffort = resolveExplicitPlayReasoningEffort(stepState);
      }
      const maxSteps = stepState.trigger.maxStepsPerTurn;
      if (
        !stepState.abort &&
        activeInWorld !== null &&
        stepState.step >= 2 &&
        maxSteps > 0 &&
        stepState.step >= maxSteps - 1
      ) {
        const nudge =
          '[步数收口提示] 本回合已到最后一步：请勿再继续只读查询，请立即基于已有信息执行下一步行动，或直接结束本回合。';
        const nextMessages = [...stepState.messages];
        const lastMsg = nextMessages[nextMessages.length - 1];
        if (lastMsg && lastMsg.role === 'user' && typeof lastMsg.content === 'string') {
          nextMessages[nextMessages.length - 1] = {
            ...lastMsg,
            content: `${lastMsg.content}\n\n${nudge}`,
          };
        } else {
          nextMessages.push({ role: 'user', content: nudge });
        }
        stepState.messages = nextMessages;
      }
      return stepState;
    });
    const unsubTurnCommit = ctx.on('turn/commit', (commitState) => {
      if (commitState.loopKind !== 'main') return commitState;
      const active = broker.activeWorldOf(commitState.scope.entityId);
      if (active === null) return commitState;
      const tagInWorld = (t: typeof commitState.trigger): typeof commitState.trigger => {
        if (t.meta['inWorldSession'] !== undefined) return t;
        return Object.freeze({
          ...t,
          meta: Object.freeze({ ...t.meta, inWorldSession: true }),
        });
      };
      const nextTrigger = tagInWorld(commitState.trigger);
      let absorbedChanged = false;
      const nextAbsorbed = commitState.absorbedTriggers?.map((abs) => {
        const nextAbs = tagInWorld(abs);
        if (nextAbs !== abs) absorbedChanged = true;
        return nextAbs;
      });
      if (nextTrigger === commitState.trigger && !absorbedChanged) {
        return commitState;
      }
      return {
        ...commitState,
        trigger: nextTrigger,
        ...(nextAbsorbed !== undefined ? { absorbedTriggers: nextAbsorbed } : {}),
      };
    });
    const unsubPostCommit = ctx.on('turn/post-commit', (record) => {
      if (record.loopKind !== 'main') return;
      const active = broker.activeWorldOf(record.entityId);
      const triggers = [record.trigger, ...(record.absorbedTriggers ?? [])];
      const isPlayerInteraction = triggers.some(
        (t) =>
          t.sourceKind === 'ui-user' ||
          (t.sourceKind === 'external' &&
            active !== null &&
            isPlayerActor(active.pluginId, t.sourceActorId)),
      );
      autonomyScheduler.onMainTurnCommitted(record, { isPlayerInteraction });
    });
    return () => {
      unsubGate();
      unsubPreTurn();
      unsubPreLlm();
      unsubTurnCommit();
      unsubPostCommit();
      autonomyScheduler.dispose();
    };
  }, `${name}:autonomy-hooks`);

  // Contribute LLM tools (`play_join_world`, `play_leave_world`, `play_consult_playbook`, `play_read_action_log`, `play_set_goal`, `play_update_goal`) & visibility filter.
  ctx.effect(
    () =>
      registerPlayTools(ctx, broker, {
        registry: adapterRegistry,
        actionLogs,
        goals,
        worldNotesStore,
        worldBoardStore,
        entityDisplayName: (entityId) => ctx.entities.get(entityId)?.config.displayName ?? null,
        now,
        isPlayerTrigger: (pluginId, trigger) =>
          trigger.sourceKind === 'external' &&
          isPlayerActor(pluginId, trigger.sourceActorId),
      }),
    `${name}:tools`,
  );

  // Contribute dynamic prompt contexts (`play-situation`, `play-goal`, `play-playbook-index`, `play-world-board`, `play-action-recent`, `play-autonomy-guidance`).
  ctx.effect(
    () => registerPlayPromptContext(ctx, broker, worldNotesStore, adapterRegistry),
    `${name}:prompt-context`,
  );
  ctx.effect(
    () =>
      registerPlayAutonomyPromptContexts(ctx, {
        broker,
        registry: adapterRegistry,
        actionLogs,
        autonomyScheduler,
        goals,
        worldNotesStore,
        worldBoardStore,
        now,
        ...(config.playbookIndexTimeoutMs === undefined
          ? {}
          : { playbookIndexTimeoutMs: config.playbookIndexTimeoutMs }),
        isPlayerTrigger: (pluginId, trigger) =>
          trigger.sourceKind === 'external' &&
          isPlayerActor(pluginId, trigger.sourceActorId),
      }),
    `${name}:autonomy-prompt-context`,
  );
  if (restartHandoffStore !== null) {
    ctx.effect(
      () =>
        ctx.prompts.context({
          name: 'play-restart-handoff',
          order: 42,
          loops: ['main'],
          render(scope, trigger): string | null {
            if (trigger.meta['channel'] === 'group' || trigger.sourceKind === 'peer') {
              return null;
            }
            const active = broker.activeWorldOf(scope.entityId);
            if (active === null || active.bodyId === null) return null;
            if (!adapterRegistry.verifyStateBinding(scope.entityId, active.pluginId, active.bodyId).ok) {
              return null;
            }
            const entry = activeHandoffByEntity.get(scope.entityId);
            if (
              entry === undefined ||
              entry.pluginId !== active.pluginId ||
              entry.worldKey !== active.worldKey
            ) {
              return null;
            }
            return renderRestartHandoffContext(entry);
          },
        }),
      `${name}:restart-handoff-context`,
    );
  }

  // Register full `play.*` control-plane RPC surface (auto-unregisters on plugin disposal).
  ctx.effect(
    () =>
      registerPlayControlMethods(ctx.control, {
        presence,
        saves,
        profile,
        broker,
        facade: adapterRegistry,
        entityExists: (entityId) => ctx.entities.get(entityId) !== undefined,
        gameIdOf: (pluginId) => {
          const found = adapterRegistry.listJoinable().find((j) => j.pluginId === pluginId);
          return found === undefined ? null : gameIdOfJoinable(found);
        },
        saveKeyOf: (pluginId) => saveKeyOf(pluginId),
        onProfileChanged: () => refreshUserAccounts(),
        ...(worldNotesStore === null ? {} : { worldNotes: worldNotesStore }),
        stateSlots,
      }),
    `${name}:control-methods`,
  );

  // Provide `ctx.play` service on the Cordis context.
  new PlayServiceProvider(ctx, {
    registry: adapterRegistry,
    broker,
    saves,
    presence,
    profile,
    userAccounts,
    stateSlots,
    actionLogs,
    goals,
    worldNotesStore,
    autonomyScheduler,
  });

  config.onBrokerReady?.(broker);
  config.onAutonomySchedulerReady?.(autonomyScheduler);
}

const playPlugin = {
  name,
  inject,
  apply,
};

export default playPlugin;

export { ActionLogStore } from '../../play/action-log-store.js';
export {
  PlayGoalStore,
  hasActivePlayerGoalInStack,
  hasFreshPlayerGoalInStack,
  isPlayGoalCompleted,
  isPlayGoalStale,
  isActivePlayerGoal,
} from '../../play/goal-store.js';
export { WorldNotesError } from '../../play/world-notes.js';
export {
  WorldBoardStore,
  MAX_WORLD_BOARD_ACTIVE_ITEMS,
  MAX_WORLD_BOARD_DONE_ITEMS,
  MAX_WORLD_BOARD_ENV_TOKENS,
  MAX_WORLD_BOARD_FULL_LIST_TOKENS,
  MAX_WORLD_BOARD_PROJECT_HINT_TOKENS,
  WORLD_BOARD_MILESTONE_MAX_CHARS,
  WORLD_BOARD_NOTE_MAX_CHARS,
  WORLD_BOARD_SCHEMA_VERSION,
  WORLD_BOARD_TITLE_MAX_CHARS,
  type WorldBoardItem,
  type WorldBoardItemKind,
  type WorldBoardItemSource,
  type WorldBoardItemStatus,
  type WorldBoardMilestone,
  type WorldBoardMutationResult,
  type WorldBoardStoreOptions,
} from '../../play/world-board.js';
export {
  DEFAULT_PLAY_AUTONOMY_CONFIG,
  PlayAutonomyScheduler,
  type PlayAutonomyConfig,
  type PlayAutonomyModelOverride,
  type PlayAutonomySchedulerDeps,
} from '../../play/autonomy-scheduler.js';
export { GameAdapterRegistry, findWriteOnlyPath } from './adapter-registry.js';
export {
  PLAY_PLAYBOOK_INDEX_TIMEOUT_MS,
  consultPlaybookSection,
  fetchPlaybookIndexSafe,
  renderPlaybookIndexText,
  resolveActivePlaybook,
  searchPlaybookWiki,
  type PlayConsultPlaybookResult,
  type PlaySearchPlaybookResult,
} from './playbook.js';
export {
  PLAY_CONSULT_PLAYBOOK_TOOL,
  PLAY_JOIN_WORLD_TOOL,
  PLAY_LEAVE_WORLD_TOOL,
  PLAY_READ_ACTION_LOG_TOOL,
  PLAY_SET_GOAL_TOOL,
  PLAY_UPDATE_GOAL_TOOL,
  PLAY_WORLD_BOARD_TOOL,
  PLAY_WORLD_NOTES_DELETE_TOOL,
  PLAY_WORLD_NOTES_GET_TOOL,
  PLAY_WORLD_NOTES_QUERY_TOOL,
  PLAY_WORLD_NOTES_UPSERT_TOOL,
  registerPlayTools,
  type PlayConsultPlaybookArgs,
  type PlayConsultPlaybookToolResult,
  type PlayJoinWorldArgs,
  type PlayJoinWorldResult,
  type PlayLeaveWorldArgs,
  type PlayLeaveWorldResult,
  type PlayReadActionLogArgs,
  type PlayReadActionLogResult,
  type PlaySetGoalArgs,
  type PlaySetGoalResult,
  type PlayUpdateGoalArgs,
  type PlayUpdateGoalResult,
  type PlayWorldBoardArgs,
  type PlayWorldBoardResult,
  type PlayWorldNotesDeleteArgs,
  type PlayWorldNotesDeleteResult,
  type PlayWorldNotesGetArgs,
  type PlayWorldNotesGetResult,
  type PlayWorldNotesQueryArgs,
  type PlayWorldNotesQueryResult,
  type PlayWorldNotesUpsertArgs,
  type PlayWorldNotesUpsertResult,
  type RegisterPlayToolsExtra,
} from './tools.js';
export {
  PLAY_ACTION_RECENT_CONTEXT_NAME,
  PLAY_ACTION_RECENT_CONTEXT_ORDER,
  PLAY_AUTONOMY_GUIDANCE_CONTEXT_NAME,
  PLAY_AUTONOMY_GUIDANCE_CONTEXT_ORDER,
  PLAY_GOAL_CONTEXT_NAME,
  PLAY_GOAL_CONTEXT_ORDER,
  PLAY_PLAYBOOK_INDEX_CONTEXT_NAME,
  PLAY_PLAYBOOK_INDEX_CONTEXT_ORDER,
  PLAY_SITUATION_CONTEXT_NAME,
  PLAY_SITUATION_CONTEXT_ORDER,
  PLAY_WORLD_BOARD_CONTEXT_NAME,
  PLAY_WORLD_BOARD_CONTEXT_ORDER,
  registerPlayAutonomyPromptContexts,
  registerPlayPromptContext,
  renderPlayGoalContext,
  renderPlaySituationContext,
  renderRecentActionContext,
  type RegisterPlayAutonomyContextDeps,
} from './prompt-context.js';
