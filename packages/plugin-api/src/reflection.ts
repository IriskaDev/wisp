/**
 * `@wisp/plugin-api` — Domain-neutral reflection, experiment ledger, and insight contracts.
 *
 * Strict boundary:
 *   - 100% domain-neutral runtime contracts only (no domain-specific concepts or identifiers).
 *   - Every experiment and trial belongs strictly to one `domain` namespace string (e.g. `general` or `<kind>:<id>`).
 *   - External plugins register domain-isolated slots and record objective trials; the kernel owns
 *     the SQLite ledger, analytics, background reflection loop, and natural-language insights.
 */

import '@deepseek-ai/cordis';
import type { Json } from './json-schema.js';

/** Lifecycle status of an evolvable strategy/tactic experiment. */
export type ReflectionExperimentStatus =
  | 'baseline'
  | 'testing'
  | 'proven'
  | 'retired'
  | 'crashed';

/** Standardized objective outcome of a single real-world trial. */
export type ReflectionTrialOutcome =
  | 'success'
  | 'partial'
  | 'failure'
  | 'died'
  | 'timeout'
  | 'crashed';

/** Category of a distilled natural-language reflection insight. */
export type ReflectionInsightKind = 'strategy' | 'habit' | 'social' | 'boundary';

/** Lifecycle status of a reflection insight. */
export type ReflectionInsightStatus = 'valid' | 'retired';

/** Domain-isolated evolvable capability slot declared by a plugin. */
export interface ReflectionSlotSpec {
  readonly domain: string;
  readonly slot: string;
  readonly displayName: string;
  readonly description: string;
  readonly minTrials?: number;
  readonly contextDimensions?: readonly string[];
  readonly primaryMetrics?: readonly string[];
  readonly reflectionGuide?: string;
}

/** Stored metadata for a strategy/tactic experiment registered under an entity. */
export interface ReflectionExperiment {
  readonly expId: string;
  readonly domain: string;
  readonly slot: string;
  readonly name: string;
  readonly version: number;
  readonly matcher: Readonly<Record<string, Json>>;
  readonly specificity: number;
  readonly artifactRef: string | null;
  readonly rationale: string;
  readonly status: ReflectionExperimentStatus;
  readonly minTrials: number;
  readonly pluginVersion: string | null;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

/** Input payload accepted by `ctx.reflection.registerExperiment`. */
export interface ReflectionExperimentInput {
  readonly expId?: string;
  readonly domain: string;
  readonly slot: string;
  readonly name: string;
  readonly version: number;
  readonly matcher: Readonly<Record<string, Json>>;
  readonly specificity: number;
  readonly artifactRef?: string | null;
  readonly rationale: string;
  readonly status?: 'baseline' | 'testing';
  readonly minTrials?: number;
  readonly pluginVersion?: string | null;
}

/** Objective real-world trial record persisted in the entity ledger. */
export interface ReflectionTrial {
  readonly trialId: string;
  readonly expId: string;
  readonly domain: string;
  readonly slot: string;
  readonly context: Readonly<Record<string, Json>>;
  readonly outcome: ReflectionTrialOutcome;
  readonly metrics: Readonly<Record<string, number>>;
  readonly timelineText: string;
  readonly pluginVersion: string | null;
  readonly recordedAtMs: number;
}

/** Input payload accepted by `ctx.reflection.recordTrial`. */
export interface ReflectionTrialInput {
  readonly trialId?: string;
  readonly expId: string;
  readonly domain: string;
  readonly slot: string;
  readonly context: Readonly<Record<string, Json>>;
  readonly outcome: ReflectionTrialOutcome;
  readonly metrics: Readonly<Record<string, number>>;
  readonly timelineText?: string;
  readonly pluginVersion?: string | null;
  readonly recordedAtMs?: number;
}

/** Persistent natural-language reflection insight scoped to general, actor, or plugin domain. */
export interface ReflectionInsight {
  readonly insightId: string;
  readonly scope: string;
  readonly kind: ReflectionInsightKind;
  readonly situation: string;
  readonly content: string;
  readonly pluginVersion: string | null;
  readonly sourceEventIds: readonly string[];
  readonly status: ReflectionInsightStatus;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

/** Input payload accepted by `ctx.reflection.notifySignal`. */
export interface ReflectionSignal {
  readonly domain: string;
  readonly slot?: string;
  readonly kind: 'user_feedback' | 'milestone' | 'setback' | 'manual_review';
  readonly summary: string;
  readonly sourceActorId?: string | null;
  readonly meta?: Readonly<Record<string, Json>>;
}

/** Notification payload emitted when an experiment is created, promoted, retired, or crashed. */
export interface ReflectionExperimentChangeEvent {
  readonly entityId: string;
  readonly domain: string;
  readonly slot: string;
  readonly experiment: ReflectionExperiment;
  readonly reason: 'registered' | 'promoted' | 'retired' | 'crashed';
}

/** Incremental numeric metric statistics retained per experiment or context bucket. */
export interface ReflectionMetricAggregate {
  readonly count: number;
  readonly sum: number;
  readonly avg: number;
  readonly median: number;
  readonly min: number;
  readonly max: number;
  readonly recentSamples?: readonly number[];
}

/** Per-dimension context slice summary accumulated independently of live-trial eviction. */
export interface ReflectionContextSliceAggregate {
  readonly dimension: string;
  readonly value: string;
  readonly trialCount: number;
  readonly outcomeCounts: Readonly<Record<ReflectionTrialOutcome, number>>;
  readonly metrics: Readonly<Record<string, ReflectionMetricAggregate>>;
}

/**
 * Layer 2 per-experiment durable reference record (excluded from Layer 1 live-trial FIFO cap).
 * Preserves cumulative performance summaries and representative full-detail reference samples.
 */
export interface ReflectionExperimentReference {
  readonly expId: string;
  readonly domain: string;
  readonly slot: string;
  readonly totalTrials: number;
  readonly outcomeCounts: Readonly<Record<ReflectionTrialOutcome, number>>;
  readonly metrics: Readonly<Record<string, ReflectionMetricAggregate>>;
  readonly contextSlices: readonly ReflectionContextSliceAggregate[];
  readonly referenceTrials: readonly ReflectionTrial[];
  readonly updatedAtMs: number;
}

/** Domain-neutral reflection & experiment service mounted on `ctx.reflection`. */
export interface ReflectionService {
  registerSlot(spec: ReflectionSlotSpec): () => void;
  listSlots(filter?: { readonly domain?: string }): readonly ReflectionSlotSpec[];
  registerExperiment(entityId: string, input: ReflectionExperimentInput): Promise<ReflectionExperiment>;
  listExperiments(
    entityId: string,
    filter: {
      readonly domain: string;
      readonly slot?: string;
      readonly statuses?: readonly ReflectionExperimentStatus[];
    },
  ): Promise<readonly ReflectionExperiment[]>;
  recordTrial(entityId: string, input: ReflectionTrialInput): Promise<ReflectionTrial>;
  queryTrials?(
    entityId: string,
    filter: {
      readonly domain: string;
      readonly slot?: string;
      readonly expId?: string;
      readonly outcome?: ReflectionTrialOutcome;
      readonly sinceMs?: number;
      readonly limit?: number;
    },
  ): Promise<readonly ReflectionTrial[]>;
  listExperimentReferences?(
    entityId: string,
    filter: {
      readonly domain: string;
      readonly slot?: string;
      readonly expId?: string;
    },
  ): Promise<readonly ReflectionExperimentReference[]>;
  notifySignal(entityId: string, signal: ReflectionSignal): void;
  onExperimentChanged(listener: (event: ReflectionExperimentChangeEvent) => void): () => void;
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    reflection: ReflectionService;
  }
}

export {};
