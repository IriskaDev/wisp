/**
 * L0/L1 three-level Cordis context scope, multi-loop runtime, and loop hook state contracts.
 *
 * Hierarchy:
 *   rootCtx
 *    └── entityScope.ctx              [filter: entityId]
 *         ├── loopCtx('main')         [filter: entityId, loopId, loopKind='main']
 *         └── loopCtx('<custom>')     [filter: entityId, loopId, loopKind='<custom>']
 */

import type { Context } from '@deepseek-ai/cordis';
import type { GatewayResult, LlmMessage, ReasoningEffort, ToolSchema } from './llm.js';
import type {
  EntityConfigView,
  ExternalSpeechRecord,
  MemoryHandleView,
  PersonaSnapshot,
  TriggerEnvelope,
  TriggerInput,
  TriggerTaskType,
  TurnOutcome,
  WorkStamp,
} from './types.js';

/** Open loop kind identifier ('main' is the default foreground interactive loop). */
export type LoopKind = 'main' | (string & {});

/** Specification for registering or running an independent per-entity loop. */
export interface LoopSpec {
  readonly loopId?: string;
  readonly loopKind: LoopKind;
  /** Optional human-readable label for live trace observation UI (e.g. '自我复盘'). */
  readonly displayName?: string;
  /** chat-turn commits dialogue turns; side-effect-only runs in background without writing chat turns. */
  readonly commitMode: 'chat-turn' | 'side-effect-only';
  /** Scheduling concurrency lane: foreground and background do not block each other. */
  readonly lane: 'foreground' | 'background';
  readonly defaultTaskType: TriggerTaskType;
  readonly maxStepsPerTurn?: number;
  /**
   * Optional per-step total wall-clock timeout in ms.
   * - `undefined` (default): inherit `entity.config.model.params.timeoutMs`
   * - `null`: disable total wall-clock ceiling (rely on `streamIdleTimeoutMs` and abort/halt signals)
   */
  readonly timeoutMs?: number | null;
  /**
   * Optional per-step HTTP/SSE stream idle timeout in ms (reset whenever response headers or non-empty chunks arrive).
   * When `timeoutMs === null`, defaults to `120_000` if omitted.
   */
  readonly streamIdleTimeoutMs?: number;
  /** Optional caller AbortSignal to cancel turns running under this LoopSpec mid-step. */
  readonly signal?: AbortSignal;
  /**
   * When `true`, always capture `reasoningSteps` and tool/assistant trace in TranscriptRecord
   * for turns under this loop (even when global diagnostics captureReasoning is off).
   */
  readonly captureReasoning?: boolean;
  /** Optional model override (e.g. faster/cheaper model for background reflection loops). */
  readonly modelOverride?: { readonly providerId: string; readonly modelId: string };
  /** Whether to automatically include persona files and recent chat history. */
  readonly includePersona?: boolean;
  readonly includeRecentChat?: boolean;
  /** Optional tool allowlist; when provided, only listed tools are visible in this loop. */
  readonly allowedTools?: readonly string[];
}

/** Handle to an active loop instance attached to an entity. */
export interface LoopHandle {
  readonly loopId: string;
  readonly loopKind: LoopKind;
  readonly ctx: Context;
  enqueueTrigger(input: TriggerInput): Promise<TurnOutcome>;
  dispose(): Promise<void>;
}

/** Multi-loop coordinator owned by an EntityScope. */
export interface EntityLoops {
  /** Default foreground interactive loop (loopKind === 'main'). */
  readonly main: LoopHandle;
  /** Register a persistent independent loop tied to the caller plugin's Cordis effect lifecycle. */
  register(spec: LoopSpec): LoopHandle;
  /** Run a single turn in a temporary loopCtx that is disposed after completion. */
  runOnce(spec: LoopSpec, input: TriggerInput): Promise<TurnOutcome>;
  /** List all active loops currently attached to this entity. */
  list(): readonly LoopHandle[];
  get(loopId: string): LoopHandle | undefined;
}

/** Isolated per-entity runtime scope exposed to plugins. */
export interface EntityScope {
  readonly entityId: string;
  /** Cordis child context bound to this entity's filter key; all registrations dispose automatically. */
  readonly ctx: Context;
  /** Per-entity isolated memory handle backed by a private MessagePort. */
  readonly memory: MemoryHandleView;
  /** Readonly persona snapshot. */
  readonly persona: PersonaSnapshot;
  /** Readonly entity configuration view. */
  readonly config: EntityConfigView;
  /** Multi-loop runtime for this entity (default main loop plus plugin-registered loops). */
  readonly loops: EntityLoops;
  /** Shorthand equivalent to loops.main.enqueueTrigger(input). */
  enqueueTrigger(input: TriggerInput): Promise<TurnOutcome>;
  /** Dispose all loops and plugin side effects under this entity in reverse order. */
  dispose(): Promise<void>;
}

// ---------------------------------------------------------------------------
// Loop Lifecycle Hook States
// ---------------------------------------------------------------------------

export interface PreTurnState {
  readonly scope: EntityScope;
  readonly loopId: string;
  readonly loopKind: LoopKind;
  readonly turnId: string;
  trigger: TriggerEnvelope;
  readonly absorbedTriggers?: readonly TriggerEnvelope[];
  skip: boolean;
  skipReason?: string;
}

export interface StepPreLlmState {
  readonly scope: EntityScope;
  readonly loopId: string;
  readonly loopKind: LoopKind;
  readonly turnId: string;
  readonly step: number;
  readonly trigger: TriggerEnvelope;
  readonly absorbedTriggers?: readonly TriggerEnvelope[];
  readonly stamp: WorkStamp;
  providerId: string;
  modelId: string;
  messages: LlmMessage[];
  tools: ToolSchema[];
  toolChoice: 'auto' | 'none' | 'required';
  maxOutputTokens: number | null;
  reasoningEffort?: ReasoningEffort | null;
  abort: boolean;
  abortReason?: string;
}

export interface StepPostLlmState {
  readonly scope: EntityScope;
  readonly loopId: string;
  readonly loopKind: LoopKind;
  readonly turnId: string;
  readonly step: number;
  readonly trigger: TriggerEnvelope;
  readonly absorbedTriggers?: readonly TriggerEnvelope[];
  readonly stamp: WorkStamp;
  result: GatewayResult;
}

export interface TurnCommitState {
  readonly scope: EntityScope;
  readonly loopId: string;
  readonly loopKind: LoopKind;
  readonly turnId: string;
  readonly trigger: TriggerEnvelope;
  readonly absorbedTriggers?: readonly TriggerEnvelope[];
  readonly stamp: WorkStamp;
  readonly commitMode: 'chat-turn' | 'side-effect-only';
  text: string | null;
  externalSpeeches: ExternalSpeechRecord[];
  silent: boolean;
  readonly stepsUsed: number;
}

export interface TurnCommittedRecord {
  readonly entityId: string;
  readonly loopId: string;
  readonly loopKind: LoopKind;
  readonly turnId: string;
  readonly eventId: string;
  readonly trigger: TriggerEnvelope;
  readonly absorbedTriggers?: readonly TriggerEnvelope[];
  readonly outcome: TurnOutcome;
  readonly committedAtMs: number;
}
