/**
 * L0/L1 shared public types and core service contracts.
 *
 * Strict boundary: domain-neutral runtime types only; no extension-specific concepts.
 */

import type { Json, JsonSchema } from './json-schema.js';
import type { ReasoningEffort } from './llm.js';
import type { EntityScope, LoopKind } from './loop.js';
import type {
  ReflectionExperiment,
  ReflectionExperimentInput,
  ReflectionExperimentReference,
  ReflectionExperimentStatus,
  ReflectionInsight,
  ReflectionInsightKind,
  ReflectionTrial,
  ReflectionTrialInput,
  ReflectionTrialOutcome,
} from './reflection.js';

// ---------------------------------------------------------------------------
// Kernel primitives
// ---------------------------------------------------------------------------

/** Linearization stamp captured when work starts and re-checked before commit/side-effects. */
export interface WorkStamp {
  readonly bootId: string;
  readonly entityId: string;
  readonly runEpoch: number;
  readonly controlEpoch: number;
  readonly configVersion: number;
  readonly personaFingerprint: string;
  readonly session: null;
}

/** Readonly clock abstraction exposed via ctx.kernel.clock. */
export interface ClockView {
  /** UTC epoch milliseconds. */
  wallNow(): number;
  /** Monotonic process-local milliseconds for TTL / timeouts. */
  monotonicNow(): number;
}

/** Kernel admission gate lifecycle phase. */
export type GatePhase =
  | 'starting'
  | 'running'
  | 'halting'
  | 'halted'
  | 'resuming'
  | 'stopping'
  | 'faulted';

/** Readonly gate projection exposed via ctx.kernel.gate. */
export interface GateView {
  readonly phase: GatePhase;
  readonly running: boolean;
  readonly faultReason: string | null;
  onPhaseChange(listener: (phase: GatePhase, faultReason: string | null) => void): () => void;
  assertAdmitting(where: string): void;
}

// ---------------------------------------------------------------------------
// Trigger & Turn Outcomes
// ---------------------------------------------------------------------------

/** Unified inbound trigger source categories. */
export type TriggerSourceKind =
  | 'ui-user'
  | 'external'
  | 'observation'
  | 'peer'
  | 'schedule';

/** Scheduler billing/concurrency task classification for triggers. */
export type TriggerTaskType = 'user' | 'external' | 'peer' | 'idle';

/** Caller-supplied trigger payload passed to enqueueTrigger(). */
export interface TriggerInput {
  readonly eventId?: string;
  readonly sourceKind: TriggerSourceKind;
  readonly sourceActorId?: string | null;
  readonly content: string;
  readonly allowSilence?: boolean;
  readonly maxStepsPerTurn?: number;
  readonly rootId?: string | null;
  readonly createdAtMs?: number;
  readonly meta?: Readonly<Record<string, Json>>;
}

/** Normalized trigger envelope carried through loop hooks and tool executions. */
export interface TriggerEnvelope {
  readonly eventId: string;
  readonly sourceKind: TriggerSourceKind;
  readonly taskType: TriggerTaskType;
  readonly sourceActorId: string | null;
  readonly content: string;
  readonly allowSilence: boolean;
  readonly maxStepsPerTurn: number;
  readonly rootId: string | null;
  readonly createdAtMs: number;
  readonly meta: Readonly<Record<string, Json>>;
}

/** Speech genuinely emitted through an external channel tool during a turn. */
export interface ExternalSpeechRecord {
  readonly channel: string;
  readonly text: string;
  readonly recordedAtMs: number;
}

export type TurnOutcomeStatus =
  | 'responded'
  | 'silent'
  | 'skipped'
  | 'halted'
  | 'failed';

/** Final outcome of a single loop turn. */
export interface TurnOutcome {
  readonly turnId: string;
  readonly eventId: string;
  readonly loopId: string;
  readonly loopKind: LoopKind;
  readonly status: TurnOutcomeStatus;
  /** Final assistant text for direct UI replies; null when silent, skipped, halted, or side-effect-only. */
  readonly text: string | null;
  /** Utterances explicitly delivered via external channel tools in this turn. */
  readonly externalSpeeches: readonly ExternalSpeechRecord[];
  readonly stepsUsed: number;
  readonly errorCode?: string;
  readonly errorMessage?: string;
}

// ---------------------------------------------------------------------------
// Per-Entity Isolated Memory Handle View (matches MemoryHandle v2 signatures)
// ---------------------------------------------------------------------------

export type MemoryTrustKind = 'user_statement' | 'self_observation' | 'peer_statement';

export type MemoryTurnWriteKind = 'chat';

/** Read filter kinds accepted by `MemoryReadRecentOptions.kinds` (includes core `'chat'` and runtime-defined event kinds). */
export type MemoryTurnReadKind = MemoryTurnWriteKind | (string & {});

export type MemoryProfileWriteCategory =
  | 'preference'
  | 'schedule'
  | 'taboo'
  | 'relationship';

export interface MemoryTurnView {
  readonly turnId: string;
  readonly eventId: string;
  readonly role: 'user' | 'assistant';
  readonly content: string;
  readonly createdAtMs: number;
  readonly requestId: string | null;
  readonly turnKind?: string;
  readonly seq?: number;
}

export interface MemoryReadRecentOptions {
  readonly kinds?: readonly MemoryTurnReadKind[];
}

export interface MemoryFactView {
  readonly factId: string;
  readonly content: string;
  readonly sourceEventId: string;
  readonly sourceActorId: string;
  readonly createdAtMs: number;
  readonly status: string;
  readonly trustKind: string;
  readonly topic?: string;
  readonly title?: string;
  readonly tags?: readonly string[];
}

export interface MemoryEpisodeView {
  readonly episodeId: string;
  readonly summary: string;
  readonly sessionId: string;
  readonly sourceEventIds: readonly string[];
  readonly salienceCount: number;
  readonly emotionTag: string | null;
  readonly createdAtMs: number;
  readonly status: string;
  readonly topic?: string;
  readonly title?: string;
  readonly tags?: readonly string[];
}

export type MemoryDigestKind = 'archive' | 'topic' | 'period';

export interface MemoryDigestView {
  readonly digestId: string;
  readonly topic: string;
  readonly title: string;
  readonly summary: string;
  readonly kind: MemoryDigestKind;
  readonly itemCount: number;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly status: string;
}

export interface MemoryDirectoryEntryView {
  readonly topic: string;
  readonly count: number;
  readonly factCount: number;
  readonly episodeCount: number;
  readonly digestCount: number;
  readonly latestAtMs: number;
  readonly sampleTitles: readonly string[];
}

export type MemoryRetrievalMode = 'hybrid' | 'fts' | 'vector' | 'like';

export interface MemoryDetailSourceEventView {
  readonly eventId: string;
  readonly sourceKind: string;
  readonly createdAtMs: number;
  readonly excerpt: string;
}

export type MemoryDetailItemView =
  | {
      readonly kind: 'fact';
      readonly id: string;
      readonly fact: MemoryFactView;
      readonly sourceEvents?: readonly MemoryDetailSourceEventView[];
    }
  | {
      readonly kind: 'episode';
      readonly id: string;
      readonly episode: MemoryEpisodeView;
      readonly sourceEvents?: readonly MemoryDetailSourceEventView[];
    }
  | {
      readonly kind: 'digest';
      readonly id: string;
      readonly digest: MemoryDigestView;
    };

export interface MemoryReadDetailsInputView {
  readonly ids: readonly string[];
  readonly includeSourceEvents?: boolean;
}

export interface MemoryReadDetailsResultView {
  readonly items: readonly MemoryDetailItemView[];
  readonly missingIds: readonly string[];
}

export interface MemoryProfileItemView {
  readonly profileKey: string;
  readonly category: string;
  readonly valueText: string;
  readonly sourceEventId: string;
  readonly trustKind: MemoryTrustKind;
  readonly updatedAtMs: number;
  readonly status: string;
}

export type MatchedMemoryItemView =
  | { readonly kind: 'fact'; readonly fact: MemoryFactView }
  | { readonly kind: 'episode'; readonly episode: MemoryEpisodeView };

export interface MemoryRecallInputView {
  readonly query: string;
  readonly nowMs?: number;
  readonly maxFacts?: number;
  readonly maxEpisodes?: number;
  readonly recentEpisodeWindowMs?: number;
  readonly maxProfileItems?: number;
  readonly topicPrefix?: string;
  readonly maxDigests?: number;
}

export interface MemoryRecallResultView {
  readonly profile: readonly MemoryProfileItemView[];
  readonly recentEpisodes: readonly MemoryEpisodeView[];
  readonly matchedMemories: readonly MatchedMemoryItemView[];
  readonly directory?: readonly MemoryDirectoryEntryView[];
  readonly digests?: readonly MemoryDigestView[];
  readonly retrievalMode?: MemoryRetrievalMode;
}

export interface MemoryOwnerInspectionView {
  readonly ownerId: string;
  readonly threadId: number;
  readonly dbPath: string;
  readonly userVersion: number;
  readonly ownerInDb: string;
  readonly fts5Enabled?: boolean;
  readonly ftsCount?: number;
  readonly embeddingsCount?: number;
  readonly counts: Readonly<Record<string, number>>;
}

export type MemoryAppendInput =
  | {
      readonly kind: 'event';
      readonly eventId: string;
      readonly sourceKind: string;
      readonly sourceActorId: string | null;
      readonly sourceRef: Record<string, unknown>;
      readonly payload: unknown;
      readonly createdAtMs: number;
      readonly disposition: string;
    }
  | {
      readonly kind: 'turn';
      readonly turnId: string;
      readonly eventId: string;
      readonly role: 'user' | 'assistant';
      readonly content: string;
      readonly createdAtMs: number;
      readonly requestId: string | null;
      readonly turnKind?: MemoryTurnWriteKind;
    }
  | {
      readonly kind: 'fact';
      readonly factId: string;
      readonly content: string;
      readonly sourceEventId: string;
      readonly sourceActorId: string;
      readonly createdAtMs: number;
      readonly trustKind: MemoryTrustKind;
      readonly topic?: string;
      readonly title?: string;
      readonly tags?: readonly string[];
    }
  | {
      readonly kind: 'episode';
      readonly episodeId: string;
      readonly summary: string;
      readonly sessionId: string;
      readonly sourceEventIds: readonly string[];
      readonly salienceCount: number;
      readonly emotionTag?: string | null;
      readonly createdAtMs: number;
      readonly topic?: string;
      readonly title?: string;
      readonly tags?: readonly string[];
    }
  | {
      readonly kind: 'profile_upsert';
      readonly profileKey: string;
      readonly category: MemoryProfileWriteCategory;
      readonly valueText: string;
      readonly sourceEventId: string;
      readonly trustKind: MemoryTrustKind;
      readonly updatedAtMs: number;
    };

/**
 * Capability-scoped memory handle bound to a single entity.
 * None of the methods accept entityId, path, or namespace arguments.
 */
export interface MemoryHandleView {
  readonly ownerBadge: string;
  append(entry: MemoryAppendInput): Promise<void>;
  readRecent(limit: number, options?: MemoryReadRecentOptions): Promise<readonly MemoryTurnView[]>;
  search(input: { readonly query: string; readonly limit?: number }): Promise<readonly MemoryFactView[]>;
  recall(input: MemoryRecallInputView): Promise<MemoryRecallResultView>;
  retract(factId: string): Promise<void>;
  inspect(): Promise<MemoryOwnerInspectionView>;
  readDetails?(input: MemoryReadDetailsInputView): Promise<MemoryReadDetailsResultView>;
  listDirectory?(): Promise<readonly MemoryDirectoryEntryView[]>;
  upsertReflectionExperiment?(
    input: ReflectionExperimentInput & { readonly nowMs?: number },
  ): Promise<ReflectionExperiment>;
  updateReflectionExperimentStatus?(input: {
    readonly expId: string;
    readonly domain: string;
    readonly status: ReflectionExperimentStatus;
    readonly nowMs?: number;
  }): Promise<ReflectionExperiment | null>;
  listReflectionExperiments?(input: {
    readonly domain: string;
    readonly slot?: string;
    readonly statuses?: readonly ReflectionExperimentStatus[];
    readonly limit?: number;
  }): Promise<readonly ReflectionExperiment[]>;
  recordReflectionTrial?(
    input: ReflectionTrialInput & { readonly maxLiveTrials?: number },
  ): Promise<ReflectionTrial>;
  queryReflectionTrials?(input: {
    readonly domain: string;
    readonly slot?: string;
    readonly expId?: string;
    readonly outcome?: ReflectionTrialOutcome;
    readonly sinceMs?: number;
    readonly limit?: number;
  }): Promise<readonly ReflectionTrial[]>;
  listReflectionExperimentReferences?(input: {
    readonly domain: string;
    readonly slot?: string;
    readonly expId?: string;
  }): Promise<readonly ReflectionExperimentReference[]>;
  upsertReflectionInsight?(input: {
    readonly insightId?: string;
    readonly scope: string;
    readonly kind?: ReflectionInsightKind;
    readonly situation: string;
    readonly content: string;
    readonly pluginVersion?: string | null;
    readonly sourceEventIds?: readonly string[];
    readonly nowMs?: number;
  }): Promise<{
    readonly insight: ReflectionInsight;
    readonly action: 'created' | 'updated';
    readonly totalCount: number;
  }>;
  listReflectionInsights?(input?: {
    readonly scopes?: readonly string[];
    readonly kind?: ReflectionInsightKind;
    readonly includeRetired?: boolean;
    readonly limit?: number;
  }): Promise<readonly ReflectionInsight[]>;
  retireReflectionInsight?(input: {
    readonly insightId: string;
    readonly nowMs?: number;
  }): Promise<{ readonly removed: boolean; readonly remainingCount: number }>;
}

// ---------------------------------------------------------------------------
// Persona & Entity Config Readonly Views
// ---------------------------------------------------------------------------

export type PersonaFileName =
  | 'IDENTITY.md'
  | 'SAFETY.md'
  | 'SPEECH_STYLE.md'
  | 'RELATIONSHIPS.md';

export interface PersonaSnapshot {
  readonly files: Readonly<Record<PersonaFileName, string>>;
  readonly fingerprint: string;
  readonly bytes: Readonly<Record<PersonaFileName, number>>;
}

export interface ModelParamsView {
  readonly temperature: number;
  readonly topP: number;
  readonly maxOutputTokens: number | null;
  /**
   * 实体配置里的上下文窗口：`null` = 自动跟随当前模型（由内核四级解析），
   * 正整数 = 用户手动覆盖。
   *
   * 插件**不要**把这个值直接当作可用预算：自动模式下它是 `null`，
   * 真实有效窗口由内核按 provider/model 解析。需要预算时请以内核组装的
   * prompt / 调度结果为准，或走 `model.resolve-context` 只读 RPC。
   */
  readonly contextWindowTokens: number | null;
  readonly timeoutMs: number;
  readonly reasoningEffort?: ReasoningEffort | null;
  readonly reasoningEffortWorld?: ReasoningEffort | null;
  readonly reasoningEffortQuick?: ReasoningEffort | null;
  readonly reasoningEffortReflection?: ReasoningEffort | null;
  readonly reasoningEffortDistill?: ReasoningEffort | null;
}

export interface EntityFlagsView {
  readonly memory: 'full' | 'window-only';
  readonly idle: false;
}

export interface EntityConfigView {
  readonly schemaVersion: 1;
  readonly id: string;
  readonly displayName: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly configVersion: number;
  readonly persona: { readonly dir: 'persona'; readonly fingerprint: string };
  readonly model: {
    readonly providerId: string;
    readonly modelId: string;
    readonly params: ModelParamsView;
  };
  readonly flags: EntityFlagsView;
}

// ---------------------------------------------------------------------------
// Plugin Package Metadata
// ---------------------------------------------------------------------------

/** Metadata declared under package.json#wisp for external plugins. */
export interface WispPluginMeta {
  readonly id?: string;
  readonly displayName?: string;
  readonly description?: string;
  readonly configSchema?: JsonSchema;
}

// ---------------------------------------------------------------------------
// L0 Core Services (mounted on Cordis root Context)
// ---------------------------------------------------------------------------

export interface KernelService {
  readonly bootId: string;
  readonly dataDir: string;
  readonly gate: GateView;
  readonly clock: ClockView;
  readonly version: string;
}

export type EntityAttachListener = (
  scope: EntityScope,
) => void | (() => void | Promise<void>) | Promise<void | (() => void | Promise<void>)>;

export interface EntityService {
  list(): readonly EntityScope[];
  get(entityId: string): EntityScope | undefined;
  /**
   * Subscribe to entity attachment. Immediately invoked for all currently active
   * entities and for every future entity; automatically cleaned up on plugin unload.
   */
  onAttach(listener: EntityAttachListener): () => void;
  enqueueTrigger(entityId: string, input: TriggerInput): Promise<TurnOutcome>;
}

export type ControlRpcHandler = (
  params: Record<string, unknown>,
) => Promise<unknown> | unknown;

export interface ControlService {
  /** Register a control-plane JSON-RPC method; returns a disposer tied to caller effect. */
  register(method: string, handler: ControlRpcHandler): () => void;
  notify(method: string, params: unknown): void;
}

export interface SecretsService {
  /** Resolve a managed secret reference within a plugin namespace without exposing storage paths. */
  resolve(namespace: string, secretRef: string): Promise<string | null>;
  has(namespace: string, secretRef: string): Promise<boolean>;
}

/**
 * Per-plugin persistent storage root.
 *
 * Each external plugin gets its own directory that survives code reinstalls and
 * is invisible to every other plugin. Host filesystem paths never leave the
 * kernel through control-plane DTOs, so plugins receive this object only.
 */
export interface PluginDataContext {
  readonly pluginId: string;
  readonly dataDir: string;
}
