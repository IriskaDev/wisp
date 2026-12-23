/**
 * @wisp/play-api — Game-agnostic shared play domain contracts.
 *
 * Strict boundary: depends only on @deepseek-ai/cordis and @wisp/plugin-api;
 * must not contain game-specific concepts or identifiers.
 */

import '@deepseek-ai/cordis';
import type { EntityScope, Json, JsonSchema } from '@wisp/plugin-api';

/** Result code of a single join attempt recorded in play saves. */
export type PlayJoinResultCode =
  | 'joined'
  | 'refused'
  | 'address-invalid'
  | 'identity-invalid'
  | 'profile-invalid'
  | 'plugin-rejected'
  | 'transport-unavailable'
  | 'body-connect-failed'
  | 'policy-forbids'
  | 'cooldown'
  | 'fail-streak'
  | 'unknown';

/** Reason why a candidate world offer is currently not joinable. */
export type PlayBlockedReason =
  | 'identity-missing'
  | 'plugin-not-active'
  | 'policy-forbids'
  | 'cooldown'
  | 'fail-streak';

/** Redacted view of a candidate world exposed to the entity. */
export interface PlayOffer {
  readonly offerId: string;
  readonly label: string;
  readonly gameId: string;
  readonly userIsHere: boolean;
  readonly selfIsHere: boolean;
  readonly knownInSave: boolean;
  readonly joinable: boolean;
  readonly blockedReason: PlayBlockedReason | null;
  readonly lastJoinResult: PlayJoinResultCode | null;
  readonly joinCount: number;
  /**
   * `true` 当且仅当该世界所在的游戏「仅需一个用户名」、存档尚无身份，
   * 且实体的默认显示名本身无法直接作为合法用户名（需要实体自己取名）。
   *
   * 其余情况省略或为 `false`。**绝不包含任何已有身份值或地址。**
   */
  readonly needsUsername?: boolean;
  /**
   * 仅在 `needsUsername === true` 时附带（优先采用适配器声明的 `usernameRuleHint`，
   * 未声明时回落内核通用规则），用于 Prompt 上下文告知实体合法用户名的格式。
   *
   * **绝不包含任何已有身份值或地址。**
   */
  readonly usernameHint?: string;
}

/** Redacted view of the entity's current in-world presence. */
export interface PlayCurrentView {
  readonly offerId: string;
  readonly label: string;
  readonly state: 'joining' | 'in-world' | 'leaving';
}

/** Readonly summary of a play save for prompt context. */
export interface PlaySaveBrief {
  readonly gameId: string;
  readonly label: string;
  readonly worldCount: number;
  readonly lastJoinedAt: string | null;
}

/** Complete redacted play situation observed by an entity. */
export interface PlaySituation {
  readonly offersRevision: string;
  readonly current: PlayCurrentView | null;
  readonly offers: readonly PlayOffer[];
  readonly saves: readonly PlaySaveBrief[];
  readonly userPresenceNote: string | null;
  readonly inclination: string | null;
}

/** Result returned by GameAdapter.join(). */
export type JoinBodyResult =
  | {
      readonly ok: true;
      readonly bodyId: string;
    }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly detail: string | null;
    };

/** Optional explicit speech channel declaration for game-agnostic channel routing. */
export interface GameSpeechChannelSpec {
  readonly channel: string;
  readonly toolName: string;
}

/** Outcome of a plugin-provided username format check. */
export type GameUsernameCheck =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

/** Adapter registered by a game plugin into ctx.play. */
export interface GameAdapter {
  readonly gameId: string;
  readonly pluginId: string;
  readonly displayName: string;
  /** Shared address schema (must not contain writeOnly fields). */
  readonly addressSchema: JsonSchema;
  /** Per-entity private identity schema (may contain writeOnly fields managed by SecretStore). */
  readonly identitySchema: JsonSchema;
  /** When identity only requires a username string, first-time join may default to entity displayName. */
  readonly identityUsernameOnly?: boolean;
  /**
   * 自然语言描述的合法用户名规则提示（面向慢脑 LLM）。
   *
   * 纯静态规则文本，**不得包含任何已有身份值或服务器地址**。
   */
  readonly usernameRuleHint?: string;
  /**
   * 插件自定义的用户名格式校验器。
   *
   * 内核在 `bindBody` 之前调用它拦下非法用户名；未提供时内核按通用
   * 无空白标识符基线（3–16 位 `[A-Za-z0-9_]`）兜底校验。
   */
  readonly validateUsername?: (username: string) => GameUsernameCheck;
  /** Optional tiered playbook provider for on-demand operational guidance. */
  readonly playbook?: GamePlaybookProvider;
  /** Optional explicit in-game speech channel declaration (channel ID and tool name). */
  readonly speechChannel?: GameSpeechChannelSpec;
  /**
   * 实体级游玩配置的静态 Schema（可选）。
   *
   * 适用于选项固定的适配器。`object` 为根、字段即配置项，复用受限 JSON Schema 子集
   * （`oneOf` + `const` + `title` 可表达带展示名的单选下拉；`array` + `items.enum` /
   * `items.oneOf` 可表达多选）。**不得**包含 `writeOnly: true`——敏感凭据属于
   * `identitySchema`，这里只承载非敏感偏好。
   */
  readonly entityConfigSchema?: JsonSchema;
  /**
   * 按实体按需返回当前动态 Schema（可选；提供时优先于静态 `entityConfigSchema`）。
   *
   * 典型用途：插件依据当前可用的模型 / 资源清单生成下拉选项，这些清单只有运行时才知道。
   * 返回 `null` 表示该实体当前无需配置项。内核会做超时与异常隔离：单个适配器抛错、
   * 超时或返回非法 Schema（含 `writeOnly: true`）只影响它自己那一条，不会拖垮整张列表。
   */
  readonly getEntityConfigSchema?: (
    entityId: string,
  ) => JsonSchema | null | Promise<JsonSchema | null>;
  /** Bind an entity body into the target world. */
  join(
    scope: EntityScope,
    input: {
      readonly address: Json;
      readonly identity: Json;
      /**
       * 该实体在该适配器下已校验的配置副本（可选）。
       *
       * 内核在 `bindBody` 时注入；未声明实体配置 Schema 的适配器收不到本字段。
       * 读取它之前请先确认自己没有对旧版内核的兼容假设——字段缺省即「无配置」。
       */
      readonly entityConfig?: Json;
    },
  ): Promise<JoinBodyResult>;
  /** Leave the world and release body resources. */
  leave(scope: EntityScope, reason: string): Promise<void>;
  /** Query whether the entity currently has a live body connection. */
  isBodyLive(entityId: string): boolean;
  /** Subscribe to body lost/died events to synchronize play saves. */
  onBodyLost(
    listener: (entityId: string, kind: 'lost' | 'died', detail: string) => void,
  ): () => void;
}

// ---------------------------------------------------------------------------
// Playbook Contracts (Tiered On-Demand Guidance, Domain-Neutral)
// ---------------------------------------------------------------------------

/** Allowed pattern for a playbook section identifier. */
export const PLAY_PLAYBOOK_SECTION_ID_RE = /^[a-z0-9_.-]{1,64}$/;

/** Maximum number of always-on guardrails included in a playbook index. */
export const PLAY_PLAYBOOK_MAX_GUARDRAILS = 8;

/** Maximum number of topics listed in a playbook index. */
export const PLAY_PLAYBOOK_MAX_TOPICS = 24;

/** Maximum code points for the rendered always-on playbook index block. */
export const PLAY_PLAYBOOK_INDEX_MAX_CHARS = 2400;

/** Maximum code points for a single consulted playbook section body. */
export const PLAY_PLAYBOOK_SECTION_MAX_CHARS = 8000;

/** Maximum code points for a free-form game wiki search query. */
export const PLAY_PLAYBOOK_QUERY_MAX_CHARS = 128;

/** Maximum entries returned from a single game wiki search query. */
export const PLAY_PLAYBOOK_SEARCH_MAX_ENTRIES = 6;

/** Concise directory item inside a plugin playbook index. */
export interface PlaybookTopicBrief {
  readonly sectionId: string;
  readonly title: string;
  readonly summary: string;
}

/** Short always-on index exposed while the entity interacts with a world. */
export interface PlaybookIndex {
  /** Core non-overridable rules (2-8 short statements). */
  readonly guardrails: readonly string[];
  /** Available continuous modes and transient task chapters. */
  readonly topics: readonly PlaybookTopicBrief[];
  /** Optional chapter IDs recommended for the entity's current situation. */
  readonly suggestedSections?: readonly string[];
}

/** Detailed guidance chapter returned when consulting a specific sectionId. */
export interface PlaybookSection {
  readonly sectionId: string;
  readonly title: string;
  readonly content: string;
  readonly relatedSections?: readonly string[];
}

/** Single read-only encyclopedia/wiki hit returned by a game plugin search query. */
export interface PlaybookSearchEntry {
  readonly id: string;
  readonly title: string;
  readonly summary: string;
  readonly content?: string;
  readonly relatedSections?: readonly string[];
}

/** Structured search result returned by `GamePlaybookProvider.search`. */
export interface PlaybookSearchResult {
  readonly query: string;
  readonly entries: readonly PlaybookSearchEntry[];
  readonly note?: string;
}

/** Optional provider implemented by game plugins to expose rules, playbooks, and wiki search on demand. */
export interface GamePlaybookProvider {
  getIndex(entityId: string): PlaybookIndex | Promise<PlaybookIndex>;
  getSection(
    entityId: string,
    sectionId: string,
  ): Promise<PlaybookSection | null> | PlaybookSection | null;
  search?(
    entityId: string,
    query: string,
  ): Promise<PlaybookSearchResult | null> | PlaybookSearchResult | null;
}

/** Allowed pattern for a state slot identifier (lowercase ASCII, digits, `.`, `_`, `-`). */
export const PLAY_STATE_SLOT_ID_RE = /^[a-z0-9_.-]{2,48}$/;

/** Maximum code points for a state slot display title. */
export const PLAY_STATE_SLOT_TITLE_MAX_CHARS = 48;

/** Maximum code points for a state slot display text. */
export const PLAY_STATE_SLOT_TEXT_MAX_CHARS = 200;

/** Maximum code points for a single session working note. */
export const PLAY_STATE_WORKING_NOTE_MAX_CHARS = 200;

/** Maximum number of state slots allowed in a single report. */
export const PLAY_STATE_MAX_SLOTS = 16;

/** Maximum number of working notes allowed in a single report. */
export const PLAY_STATE_MAX_WORKING_NOTES = 32;

/** Maximum code points for the active activity name. */
export const PLAY_STATE_ACTIVITY_NAME_MAX_CHARS = 64;

/** Maximum code points for the active activity runtime state text. */
export const PLAY_STATE_ACTIVITY_STATE_MAX_CHARS = 48;

/** Default time-to-live (ms) for state slots and active activity freshness. */
export const PLAY_STATE_DEFAULT_TTL_MS = 30_000;

/** Lower bound (ms) when clamping a slot's custom TTL. */
export const PLAY_STATE_MIN_TTL_MS = 1_000;

/** Upper bound (ms) when clamping a slot's custom TTL. */
export const PLAY_STATE_MAX_TTL_MS = 600_000;

/** Single live state slot reported by a game plugin. */
export interface PlayStateSlotInput {
  readonly slotId: string;
  readonly title: string;
  readonly text: string;
  /** Optional slot TTL in ms; omitted or null uses PLAY_STATE_DEFAULT_TTL_MS. */
  readonly ttlMs?: number | null;
}

/** Activity scope reported by a game plugin (`foreground` one-shot task vs `background` mode vs `idle`). */
export type PlayStateActivityScope = 'foreground' | 'background' | 'idle';

/** Foreground activity currently running for an entity in a game world. */
export interface PlayStateActivityInput {
  /** Plugin-defined open activity name (domain-neutral, not enumerated by the kernel). */
  readonly name: string;
  /** Plugin-defined open state label (domain-neutral, not enumerated by the kernel). */
  readonly state: string;
  /** Optional activity scope differentiating foreground tasks from background modes / idle. */
  readonly scope?: PlayStateActivityScope;
}

/**
 * Overwrite-style live state snapshot reported by a game plugin.
 *
 * Reports replace the full set of slots and working notes for `(entityId, pluginId)`.
 * An empty `slots` array is valid and indicates an idle state with nothing to display.
 */
export interface PlayStateReportInput {
  readonly entityId: string;
  readonly pluginId: string;
  /** Optional body identifier returned by GameAdapter.join() to guard against stale reconnect reports. */
  readonly bodyId?: string;
  readonly activity: PlayStateActivityInput | null;
  readonly slots: readonly PlayStateSlotInput[];
  readonly workingNotes?: readonly string[];
}

/** Input to explicitly clear live state for an entity/plugin binding. */
export interface PlayStateClearInput {
  readonly entityId: string;
  readonly pluginId: string;
  /** When specified, clears only if the stored snapshot matches this bodyId (or has no bodyId). */
  readonly bodyId?: string;
}

/** Stored state slot snapshot with kernel-assigned timestamps. */
export interface PlayStateSlotSnapshot {
  readonly slotId: string;
  readonly title: string;
  readonly text: string;
  readonly updatedAt: string;
  readonly expiresAt: string;
}

/** Stored active activity snapshot with kernel-tracked continuity start time. */
export interface PlayStateActivitySnapshot {
  readonly name: string;
  readonly state: string;
  readonly startedAt: string;
  readonly scope?: PlayStateActivityScope;
}

/** Stored in-memory state snapshot for an `(entityId, pluginId)` binding. */
export interface PlayStateSnapshot {
  readonly entityId: string;
  readonly pluginId: string;
  readonly bodyId: string | null;
  readonly activity: PlayStateActivitySnapshot | null;
  readonly slots: readonly PlayStateSlotSnapshot[];
  readonly workingNotes: readonly string[];
  readonly reportedAt: string;
}

/** Error codes thrown by `ctx.play.reportState` / `clearState`. */
export type PlayStateErrorCode =
  | 'STATE_BAD_ARG'
  | 'STATE_TOO_MANY_SLOTS'
  | 'STATE_TOO_MANY_NOTES'
  | 'STATE_BODY_UNKNOWN';

/** Domain error for invalid or rejected live state reports. */
export class PlayStateError extends Error {
  readonly code: PlayStateErrorCode;

  constructor(code: PlayStateErrorCode, message: string) {
    super(message);
    this.name = 'PlayStateError';
    this.code = code;
  }
}

/** Shared play service provided on ctx.play by @wisp/play. */
export interface PlayService {
  registerGame(adapter: GameAdapter): () => void;
  isUserAccount(pluginId: string | null, speakerName: string | null): boolean;
  situationOf(entityId: string): Promise<PlaySituation>;
  /** Synchronously check whether an entity currently has an active game session. */
  isInPlaySession?(entityId: string): boolean;
  recordSighting(input: {
    readonly pluginId: string;
    readonly addressDigest: string;
    readonly speakerName: string;
  }): Promise<void>;
  /** Overwrite the live in-memory state snapshot for a bound entity in a game plugin. */
  reportState(input: PlayStateReportInput): void;
  /** Clear the live in-memory state snapshot for an entity/plugin binding (idempotent). */
  clearState(input: PlayStateClearInput): void;
  /** Record a bounded in-session semantic action entry (collapses matching recent keys). */
  recordAction(input: PlayActionRecordInput): PlayActionLogEntry;
  /** Read filtered action log entries for an entity. */
  readActionLog(input: PlayActionLogReadInput): PlayActionLogReadResult;
  /** Clear in-session action log entries for an entity/plugin binding (idempotent). */
  clearActionLog(input: PlayActionClearInput): void;
  /** Query whether autonomous out-of-turn outreach is currently allowed or in cooldown/backoff. */
  autonomyHelpGateOf(entityId: string): PlayAutonomyHelpGateView;
  /** Read the current in-session goal for an entity (pure memory, null if none). */
  goalOf(entityId: string): PlayGoalState | null;
  /** Set or replace the in-session goal for a bound entity (enforces player > self priority). */
  setGoal(input: PlaySetGoalInput): PlaySetGoalOutcome;
  /** Update step status(es) or blocker on an active in-session goal. */
  updateGoalStep(input: PlayUpdateGoalStepInput): PlayUpdateGoalStepOutcome;
  /** Clear an in-session goal (enforces player > self priority unless already completed). */
  clearGoal(input: PlayClearGoalInput): PlayClearGoalOutcome;
  /** Create or overwrite a functional world note for the entity's active world (optional capability). */
  upsertWorldNote?(input: PlayWorldNoteUpsertInput): Promise<PlayWorldNoteEntry>;
  /** Remove a functional world note by key (optional capability). */
  removeWorldNote?(input: PlayWorldNoteRemoveInput): Promise<boolean>;
  /** Fetch a single functional world note by exact key (optional capability). */
  getWorldNote?(input: PlayWorldNoteGetInput): Promise<PlayWorldNoteEntry | null>;
  /** Query functional world notes with deterministic Level-1 filters (optional capability). */
  queryWorldNotes?(input: PlayWorldNoteQueryInput): Promise<readonly PlayWorldNoteEntry[]>;
}

// ---------------------------------------------------------------------------
// Tiered Functional World Notes Contracts (Domain-Neutral)
// ---------------------------------------------------------------------------

/** Maximum code points for a hierarchical functional world note key (`a/b/c`). */
export const PLAY_WORLD_NOTE_KEY_MAX_CHARS = 64;

/** Maximum code points for a functional world note value. */
export const PLAY_WORLD_NOTE_VALUE_MAX_CHARS = 240;

/** Maximum number of tags per functional world note entry. */
export const PLAY_WORLD_NOTE_MAX_TAGS = 8;

/** Maximum code points per functional world note tag. */
export const PLAY_WORLD_NOTE_TAG_MAX_CHARS = 32;

/** Stored functional world note entry (domain-neutral, isolated per entity + save + world). */
export interface PlayWorldNoteEntry {
  readonly key: string;
  readonly value: string;
  readonly updatedAt: string;
  readonly updatedAtMs: number;
  readonly pinned?: boolean;
  readonly tags?: readonly string[];
}

/** Input payload for creating or overwriting a functional world note (`ctx.play.upsertWorldNote`). */
export interface PlayWorldNoteUpsertInput {
  readonly entityId: string;
  readonly pluginId: string;
  readonly bodyId?: string;
  readonly key: string;
  readonly value: string;
  readonly pinned?: boolean;
  readonly tags?: readonly string[];
}

/** Input payload for removing a functional world note (`ctx.play.removeWorldNote`). */
export interface PlayWorldNoteRemoveInput {
  readonly entityId: string;
  readonly pluginId: string;
  readonly bodyId?: string;
  readonly key: string;
}

/** Input payload for fetching a single functional world note by exact key (`ctx.play.getWorldNote`). */
export interface PlayWorldNoteGetInput {
  readonly entityId: string;
  readonly pluginId: string;
  readonly bodyId?: string;
  readonly key: string;
}

/** Deterministic Level-1 filter for querying functional world notes (`ctx.play.queryWorldNotes`). */
export interface PlayWorldNoteQueryFilter {
  readonly prefix?: string;
  readonly tag?: string;
  readonly query?: string;
  readonly pinnedOnly?: boolean;
  readonly limit?: number;
}

/** Input payload for querying functional world notes (`ctx.play.queryWorldNotes`). */
export interface PlayWorldNoteQueryInput {
  readonly entityId: string;
  readonly pluginId: string;
  readonly bodyId?: string;
  readonly filter?: PlayWorldNoteQueryFilter;
}

// ---------------------------------------------------------------------------
// Session-Level Play Goal / Agenda Contracts (Domain-Neutral)
// ---------------------------------------------------------------------------

/** Maximum number of sub-steps permitted in a single session goal. */
export const PLAY_GOAL_MAX_STEPS = 4;

/** Maximum nested goal stack depth (active goal + parent frames). */
export const PLAY_GOAL_MAX_STACK_DEPTH = 4;

/** Maximum code points for a goal identifier. */
export const PLAY_GOAL_ID_MAX_CHARS = 48;

/** Maximum code points for a goal title. */
export const PLAY_GOAL_TITLE_MAX_CHARS = 120;

/** Maximum code points for a goal step identifier. */
export const PLAY_GOAL_STEP_ID_MAX_CHARS = 32;

/** Maximum code points for a goal step label. */
export const PLAY_GOAL_STEP_LABEL_MAX_CHARS = 120;

/** Maximum code points for a goal blocker note. */
export const PLAY_GOAL_BLOCKER_MAX_CHARS = 200;

/** Default inactivity duration (ms) after which an unprogressed goal becomes softly stale (15 minutes). */
export const PLAY_GOAL_DEFAULT_STALE_MS = 15 * 60_000;

/** Origin of a session goal (player instructions strictly outrank self-generated goals). */
export type PlayGoalSource = 'player' | 'self';

/** Lifecycle status of an individual step within a session goal. */
export type PlayGoalStepStatus = 'pending' | 'in_progress' | 'done' | 'blocked';

/** Single ordered step within a session goal. */
export interface PlayGoalStep {
  readonly id: string;
  readonly label: string;
  readonly status: PlayGoalStepStatus;
}

/** Parent goal frame preserved on the stack when a prerequisite subgoal is pushed. */
export interface PlayGoalParentFrame {
  readonly goalId: string;
  readonly title: string;
  readonly source: PlayGoalSource;
  readonly steps: readonly PlayGoalStep[];
  readonly blocker: string | null;
  readonly resumeReason?: string | null;
  readonly createdAtMs?: number;
  readonly lastProgressAtMs?: number;
}

/** Session-scoped goal/agenda snapshot for an active in-world play session. */
export interface PlayGoalState {
  readonly goalId: string;
  readonly title: string;
  readonly source: PlayGoalSource;
  readonly steps: readonly PlayGoalStep[];
  readonly blocker: string | null;
  readonly parentStack?: readonly PlayGoalParentFrame[];
  readonly createdAtMs?: number;
  readonly lastProgressAtMs?: number;
  readonly updatedAtMs: number;
}

/** Step input payload accepted when establishing a session goal. */
export interface PlayGoalStepInput {
  readonly id?: string;
  readonly label: string;
  readonly status?: PlayGoalStepStatus;
}

/** Input payload for `ctx.play.setGoal`. */
export interface PlaySetGoalInput {
  readonly entityId: string;
  readonly pluginId: string;
  readonly bodyId?: string;
  readonly goalId?: string;
  readonly title: string;
  readonly source: PlayGoalSource;
  readonly steps?: readonly PlayGoalStepInput[];
  readonly blocker?: string | null;
  readonly pushAsSubgoal?: boolean;
  readonly resumeReason?: string | null;
  readonly reason?: string;
}

/** Single step status patch entry for `ctx.play.updateGoalStep`. */
export interface PlayGoalStepPatch {
  readonly id: string;
  readonly status: PlayGoalStepStatus;
}

/** Input payload for `ctx.play.updateGoalStep`. */
export interface PlayUpdateGoalStepInput {
  readonly entityId: string;
  readonly pluginId: string;
  readonly bodyId?: string;
  readonly goalId?: string;
  readonly stepId?: string;
  readonly status?: PlayGoalStepStatus;
  readonly stepUpdates?: readonly PlayGoalStepPatch[];
  readonly blocker?: string | null;
}

/** Input payload for `ctx.play.clearGoal`. */
export interface PlayClearGoalInput {
  readonly entityId: string;
  readonly pluginId: string;
  readonly bodyId?: string;
  readonly source?: PlayGoalSource;
  readonly goalId?: string;
  readonly popSubgoal?: boolean;
  readonly reason?: string;
}

/** Metadata of a stale goal archived/overridden when `isPlayGoalStale` became true. */
export interface PlayArchivedStaleGoal {
  readonly goalId: string;
  readonly title: string;
  readonly source: PlayGoalSource;
  readonly reason: string;
}

/** Non-exceptional domain failure reasons for goal mutations. */
export type PlayGoalFailureReason =
  | 'player-goal-active'
  | 'no-goal'
  | 'goal-id-mismatch'
  | 'step-not-found'
  | 'no-parent-goal'
  | 'goal-stack-full';

/** Outcome returned by `ctx.play.setGoal`. */
export type PlaySetGoalOutcome =
  | {
      readonly ok: true;
      readonly goal: PlayGoalState;
      readonly archivedStaleGoal?: PlayArchivedStaleGoal;
    }
  | {
      readonly ok: false;
      readonly reason: 'player-goal-active' | 'goal-stack-full';
      readonly currentGoal: PlayGoalState;
    }
  | {
      readonly ok: false;
      readonly reason: 'no-parent-goal';
      readonly currentGoal: PlayGoalState | null;
    };

/** Outcome returned by `ctx.play.updateGoalStep`. */
export type PlayUpdateGoalStepOutcome =
  | {
      readonly ok: true;
      readonly goal: PlayGoalState;
      readonly poppedSubgoal?: { readonly goalId: string; readonly title: string };
    }
  | {
      readonly ok: false;
      readonly reason: 'no-goal' | 'goal-id-mismatch' | 'step-not-found';
      readonly currentGoal: PlayGoalState | null;
    };

/** Outcome returned by `ctx.play.clearGoal`. */
export type PlayClearGoalOutcome =
  | {
      readonly ok: true;
      readonly goal: null;
      readonly restoredGoal?: PlayGoalState;
      readonly archivedStaleGoal?: PlayArchivedStaleGoal;
    }
  | {
      readonly ok: false;
      readonly reason: 'no-goal' | 'goal-id-mismatch' | 'player-goal-active' | 'no-parent-goal';
      readonly currentGoal: PlayGoalState | null;
    };

/** Non-exceptional domain outcome union for goal mutations (e.g. priority rejection). */
export type PlayGoalMutationResult =
  | PlaySetGoalOutcome
  | PlayUpdateGoalStepOutcome
  | PlayClearGoalOutcome;

/** Error codes thrown by `ctx.play.setGoal` / `updateGoalStep` / `clearGoal` / `goalOf`. */
export type PlayGoalErrorCode = 'GOAL_BAD_ARG' | 'GOAL_TOO_MANY_STEPS' | 'GOAL_BODY_UNKNOWN';

/** Domain error for invalid or unbound session goal operations. */
export class PlayGoalError extends Error {
  readonly code: PlayGoalErrorCode;

  constructor(code: PlayGoalErrorCode, message: string) {
    super(message);
    this.name = 'PlayGoalError';
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// Bounded Semantic Action Log & Autonomy Gate Contracts
// ---------------------------------------------------------------------------

/** Maximum buffered action entries per `(entityId, pluginId)` binding. */
export const PLAY_ACTION_LOG_MAX_ENTRIES = 100;

/** Retention window (ms) for ordinary action log entries (30 minutes). */
export const PLAY_ACTION_LOG_TTL_MS = 30 * 60_000;

/** Time window (ms) within which identical `collapseKey` actions increment counts in place. */
export const PLAY_ACTION_LOG_COLLAPSE_WINDOW_MS = 90_000;

/** Number of recent action summaries surfaced inline inside main-loop prompt context. */
export const PLAY_ACTION_LOG_RECENT_PROMPT_LIMIT = 5;

/** Maximum code points for an action summary text. */
export const PLAY_ACTION_LOG_SUMMARY_MAX_CHARS = 200;

/** Maximum code points for `activityName`. */
export const PLAY_ACTION_LOG_ACTIVITY_MAX_CHARS = 64;

/** Maximum code points for `collapseKey`. */
export const PLAY_ACTION_LOG_COLLAPSE_KEY_MAX_CHARS = 96;

/** Maximum code points for `errorSignature`. */
export const PLAY_ACTION_LOG_ERROR_SIGNATURE_MAX_CHARS = 128;

/** Default number of entries returned by `readActionLog` when `limit` is omitted. */
export const PLAY_ACTION_LOG_READ_DEFAULT_LIMIT = 20;

/** Maximum number of entries returned per `readActionLog` query. */
export const PLAY_ACTION_LOG_READ_MAX_LIMIT = 50;

/** Domain-neutral action category for semantic action logging (covers mode/task/acquire/craft/explore/safety/help/notice). */
export type PlayActionKind =
  | 'mode'
  | 'task'
  | 'acquire'
  | 'craft'
  | 'explore'
  | 'safety'
  | 'help'
  | 'notice';

export type PlayActionOutcome =
  | 'progress'
  | 'completed'
  | 'failed'
  | 'interrupted'
  | 'blocked'
  | 'info';

export type PlayActionSalience = 'low' | 'normal' | 'high' | 'critical';

/** Input payload for `ctx.play.recordAction`. */
export interface PlayActionRecordInput {
  readonly entityId: string;
  readonly pluginId: string;
  readonly bodyId?: string;
  readonly activityName: string;
  readonly kind: PlayActionKind;
  readonly collapseKey?: string;
  readonly errorSignature?: string;
  readonly summary: string;
  readonly count?: number;
  readonly outcome?: PlayActionOutcome;
  readonly salience?: PlayActionSalience;
  readonly occurredAtMs?: number;
}

/** Stored semantic action entry with kernel-assigned sequence and timestamps. */
export interface PlayActionLogEntry {
  readonly seq: number;
  readonly pluginId: string;
  readonly bodyId: string | null;
  readonly activityName: string;
  readonly kind: PlayActionKind;
  readonly collapseKey: string | null;
  readonly errorSignature?: string;
  readonly summary: string;
  readonly count: number;
  readonly outcome: PlayActionOutcome;
  readonly salience: PlayActionSalience;
  readonly firstAtMs: number;
  readonly lastAtMs: number;
}

/** Aggregated trailing failure/blocked streak detected in the action log. */
export interface PlayActionFailureStreak {
  readonly activityName: string;
  readonly signature: string;
  readonly count: number;
  readonly lastOutcome: 'failed' | 'blocked';
  readonly lastSummary: string;
  readonly firstAtMs: number;
  readonly lastAtMs: number;
}

/** Query filter accepted by `ctx.play.readActionLog`. */
export interface PlayActionLogReadInput {
  readonly entityId: string;
  readonly pluginId?: string;
  readonly sinceSeq?: number;
  readonly limit?: number;
  readonly kind?: PlayActionKind;
}

/** Result returned by `ctx.play.readActionLog`. */
export interface PlayActionLogReadResult {
  readonly entityId: string;
  readonly latestSeq: number;
  readonly entries: readonly PlayActionLogEntry[];
}

/** Input to explicitly clear buffered action logs for an entity/plugin binding. */
export type PlayActionClearInput = PlayStateClearInput;

/** Error codes thrown by `ctx.play.recordAction` / `readActionLog` / `clearActionLog`. */
export type PlayActionErrorCode = 'ACTION_BAD_ARG' | 'ACTION_BODY_UNKNOWN';

/** Domain error for invalid or unbound semantic action log operations. */
export class PlayActionError extends Error {
  readonly code: PlayActionErrorCode;

  constructor(code: PlayActionErrorCode, message: string) {
    super(message);
    this.name = 'PlayActionError';
    this.code = code;
  }
}

/** Readonly autonomous outreach anti-spam gate status exposed by `ctx.play.autonomyHelpGateOf`. */
export interface PlayAutonomyHelpGateView {
  readonly allowed: boolean;
  readonly reason: 'ok' | 'cooldown' | 'backoff';
  readonly retryAfterMs: number;
  readonly unansweredCount: number;
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    play: PlayService;
  }
}

export {};
