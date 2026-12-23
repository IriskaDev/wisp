/**
 * Built-in Cordis plugin `wisp-builtin-reflection` (100% domain-neutral).
 *
 * Implements event-driven, domain-isolated strategy evolution & self-reflection:
 *   - Exposes `ctx.reflection` (`ReflectionService`) so game plugins register isolated
 *     evolvable slots, strategy/tactic experiments, objective real-world trials, and signals.
 *   - Persists experiments, trials, and scoped natural-language insights in entity `memory.db`
 *     (Schema v3), falling back to isolated in-memory storage only for minimal stub test doubles.
 *   - Evaluates deterministic trial & context-slice analytics before dispatching background
 *     `reflection` turns (`includePersona: true`), enforcing real `minTrials` (default 10)
 *     before promotion.
 *   - Surfaces strictly domain-filtered first-person insights in `main` loop with zero jargon.
 */

import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve, sep } from 'node:path';

import { Context, Service, symbols } from '@deepseek-ai/cordis';
import {
  defineTool,
  type EntityScope,
  type Json,
  type JsonSchema,
  type LoopSpec,
  type MemoryHandleView,
  type ReasoningEffort,
  type ReflectionExperiment,
  type ReflectionExperimentChangeEvent,
  type ReflectionExperimentInput,
  type ReflectionExperimentReference,
  type ReflectionExperimentStatus,
  type ReflectionInsight,
  type ReflectionInsightKind,
  type ReflectionService,
  type ReflectionSignal,
  type ReflectionSlotSpec,
  type ReflectionTrial,
  type ReflectionTrialInput,
  type ReflectionTrialOutcome,
  type StepPreLlmState,
  type TurnCommittedRecord,
} from '@wisp/plugin-api';

import {
  DEFAULT_MAX_LIVE_TRIALS,
  applyTrialToExperimentReference,
} from '../../memory/reflection-ref-reducer.js';
import { aggregateReflectionAnalytics } from './analytics.js';
import {
  buildReflectionBrainSystemText,
  buildReflectionEvidencePrompt,
  cleanSingleLine,
  clipCodePoints,
  REFLECTION_INSIGHTS_CONTEXT_NAME,
  REFLECTION_SYSTEM_SECTION_NAME,
  renderMainInsightsContext,
  type PendingInsightReceipt,
  type ReflectionTurnRecordSummary,
} from './prompts.js';
import {
  ReflectionTriggerQueue,
  type ReflectionTriggerRequest,
} from './trigger.js';

export const name = 'wisp-builtin-reflection';
export const inject = ['kernel', 'entities', 'prompts', 'tools'] as const;

export {
  REFLECTION_INSIGHTS_CONTEXT_NAME,
  REFLECTION_SYSTEM_SECTION_NAME,
};

export const REFLECTION_LIST_EXPERIMENTS_TOOL_NAME = 'reflection_list_experiments';
export const REFLECTION_QUERY_TRIALS_TOOL_NAME = 'reflection_query_trials';
export const REFLECTION_PROMOTE_EXPERIMENT_TOOL_NAME = 'reflection_promote_experiment';
export const REFLECTION_RETIRE_EXPERIMENT_TOOL_NAME = 'reflection_retire_experiment';
export const REFLECTION_LIST_INSIGHTS_TOOL_NAME = 'reflection_list_insights';
export const REFLECTION_UPSERT_INSIGHT_TOOL_NAME = 'reflection_upsert_insight';
export const REFLECTION_RETIRE_INSIGHT_TOOL_NAME = 'reflection_retire_insight';

const DEFAULT_MIN_TRIALS = 10;
const DEFAULT_COOLDOWN_MS = 3 * 60_000;
const DEFAULT_HIGH_URGENCY_COOLDOWN_MS = 60_000;
const DEFAULT_BASELINE_FRICTION_TRIALS = 5;
const DEFAULT_MAX_STEPS_PER_TURN = 8;
const DEFAULT_RECENT_TURN_WINDOW = 10;
const DEFAULT_RECEIPT_TTL_MS = 5 * 60_000;
const MAX_SITUATION_CHARS = 80;
const MAX_INSIGHT_CHARS = 160;
const MAX_SCOPE_CHARS = 64;
const SAFE_ENTITY_ID_RE = /^[a-zA-Z0-9._-]{1,128}$/;

export interface ReflectionController {
  awaitIdle(): Promise<void>;
}

export interface ReflectionPluginConfig {
  readonly cooldownMs?: number;
  readonly highUrgencyCooldownMs?: number;
  readonly baselineFrictionMinTrials?: number;
  readonly maxLiveTrials?: number;
  readonly maxStepsPerTurn?: number;
  readonly reasoningEffort?: ReasoningEffort;
  readonly modelOverride?: { readonly providerId: string; readonly modelId: string };
  readonly recentTurnWindow?: number;
  readonly onReady?: (controller: ReflectionController) => void;
  readonly onReflectionScheduled?: (entityId: string, task: Promise<void>) => void;
  readonly onReflectionCompleted?: (entityId: string, summary: string | null) => void;
  readonly onReflectionError?: (entityId: string, error: unknown) => void;
}

interface EntityReflectionRuntimeState {
  recentTurns: ReflectionTurnRecordSummary[];
  receipt: PendingInsightReceipt | null;
  legacyMigrated: boolean;
  legacyMigrationPromise: Promise<void> | null;
}

interface InMemoryEntityLedger {
  experiments: Map<string, ReflectionExperiment>;
  trials: ReflectionTrial[];
  experimentRefs: Map<string, ReflectionExperimentReference>;
  insights: Map<string, ReflectionInsight>;
}

interface OptionalPlaySituation {
  readonly current: { readonly offerId: string } | null;
  readonly offers: readonly { readonly offerId: string; readonly gameId: string; readonly selfIsHere?: boolean }[];
}

interface OptionalPlayServiceLike {
  situationOf?(entityId: string): Promise<OptionalPlaySituation>;
  readActionLog?(input: { readonly entityId: string; readonly limit?: number }): {
    readonly entries?: readonly {
      readonly activityName?: string;
      readonly summary?: string;
      readonly outcome?: string;
      readonly errorSignature?: string;
      readonly count?: number;
    }[];
  };
}

const EFFORT_RANK: Readonly<Record<ReasoningEffort, number>> = {
  none: 0,
  low: 1,
  medium: 2,
  high: 3,
  max: 4,
};

function capReasoningEffort(
  desired: ReasoningEffort,
  ceiling: ReasoningEffort | null | undefined,
): ReasoningEffort {
  if (ceiling === undefined || ceiling === null) return desired;
  if (ceiling === 'none') return 'none';
  return EFFORT_RANK[desired] <= EFFORT_RANK[ceiling] ? desired : ceiling;
}

function clampInt(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(value)));
}

function unwrapCallerContext(ctx: Context): Context {
  let current: Context = ctx;
  while (Object.hasOwn(current, symbols.shadow)) {
    const proto = Object.getPrototypeOf(current) as Context | null;
    if (proto === null || !Context.is(proto)) break;
    current = proto;
  }
  return current;
}

function canonicalJsonString(obj: Readonly<Record<string, Json>>): string {
  const keys = Object.keys(obj).sort();
  const sorted: Record<string, Json> = {};
  for (const k of keys) sorted[k] = obj[k]!;
  return JSON.stringify(sorted);
}

function isPriorityYieldReason(code?: string, message?: string, err?: unknown): boolean {
  const parts: string[] = [];
  if (typeof code === 'string') parts.push(code);
  if (typeof message === 'string') parts.push(message);
  if (err && typeof err === 'object') {
    const e = err as { code?: unknown; message?: unknown; details?: unknown };
    if (typeof e.code === 'string') parts.push(e.code);
    if (typeof e.message === 'string') parts.push(e.message);
    if (e.details && typeof e.details === 'object') {
      const scopeVal = (e.details as { scope?: unknown }).scope;
      if (typeof scopeVal === 'string') parts.push(scopeVal);
    }
  }
  return /priority-yield|concurrency|退让|并发暂满/i.test(parts.join(' '));
}

function legacyLessonsPath(dataDir: string, entityId: string): string | null {
  if (!SAFE_ENTITY_ID_RE.test(entityId) || entityId === '.' || entityId === '..') {
    return null;
  }
  const baseDir = resolve(dataDir, 'entities');
  const target = resolve(baseDir, entityId, 'reflection', 'lessons.json');
  const prefix = baseDir.endsWith(sep) ? baseDir : `${baseDir}${sep}`;
  return target.startsWith(prefix) ? target : null;
}

class ReflectionLedgerAdapter {
  readonly #fallbacks = new Map<string, InMemoryEntityLedger>();
  readonly #maxLiveTrials: number;

  constructor(maxLiveTrials = DEFAULT_MAX_LIVE_TRIALS) {
    this.#maxLiveTrials = Math.max(1, Math.min(50_000, Math.trunc(maxLiveTrials)));
  }

  #mem(entityId: string): InMemoryEntityLedger {
    let m = this.#fallbacks.get(entityId);
    if (!m) {
      m = { experiments: new Map(), trials: [], experimentRefs: new Map(), insights: new Map() };
      this.#fallbacks.set(entityId, m);
    }
    return m;
  }

  clearEntityFallback(entityId: string): void {
    this.#fallbacks.delete(entityId);
  }

  async upsertExperiment(
    scope: EntityScope,
    input: ReflectionExperimentInput & { readonly nowMs: number },
  ): Promise<ReflectionExperiment> {
    if (typeof scope.memory.upsertReflectionExperiment === 'function') {
      return await scope.memory.upsertReflectionExperiment(input);
    }
    const ledger = this.#mem(scope.entityId);
    const expId =
      typeof input.expId === 'string' && input.expId.trim() !== ''
        ? input.expId.trim()
        : `exp-${randomUUID().slice(0, 12)}`;
    const prev = ledger.experiments.get(expId);
    const saved: ReflectionExperiment = {
      expId,
      domain: input.domain,
      slot: input.slot,
      name: input.name,
      version: input.version,
      matcher: { ...input.matcher },
      specificity: input.specificity,
      artifactRef: input.artifactRef ?? null,
      rationale: input.rationale,
      status: input.status ?? prev?.status ?? 'testing',
      minTrials: input.minTrials ?? DEFAULT_MIN_TRIALS,
      pluginVersion: input.pluginVersion ?? null,
      createdAtMs: prev?.createdAtMs ?? input.nowMs,
      updatedAtMs: input.nowMs,
    };
    ledger.experiments.set(expId, saved);
    return saved;
  }

  async updateExperimentStatus(
    scope: EntityScope,
    input: {
      readonly expId: string;
      readonly domain: string;
      readonly status: ReflectionExperimentStatus;
      readonly nowMs: number;
    },
  ): Promise<ReflectionExperiment | null> {
    if (typeof scope.memory.updateReflectionExperimentStatus === 'function') {
      return await scope.memory.updateReflectionExperimentStatus(input);
    }
    const ledger = this.#mem(scope.entityId);
    const existing = ledger.experiments.get(input.expId);
    if (!existing || existing.domain !== input.domain) return null;
    const updated: ReflectionExperiment = {
      ...existing,
      status: input.status,
      updatedAtMs: input.nowMs,
    };
    ledger.experiments.set(input.expId, updated);
    return updated;
  }

  async listExperiments(
    scope: EntityScope,
    input: {
      readonly domain: string;
      readonly slot?: string;
      readonly statuses?: readonly ReflectionExperimentStatus[];
    },
  ): Promise<readonly ReflectionExperiment[]> {
    if (typeof scope.memory.listReflectionExperiments === 'function') {
      return await scope.memory.listReflectionExperiments(input);
    }
    const ledger = this.#mem(scope.entityId);
    return [...ledger.experiments.values()]
      .filter(
        (e) =>
          e.domain === input.domain &&
          (!input.slot || e.slot === input.slot) &&
          (!input.statuses || input.statuses.length === 0 || input.statuses.includes(e.status)),
      )
      .sort((a, b) => b.specificity - a.specificity || b.updatedAtMs - a.updatedAtMs);
  }

  async recordTrial(
    scope: EntityScope,
    input: ReflectionTrialInput & { readonly recordedAtMs: number },
  ): Promise<ReflectionTrial> {
    if (typeof scope.memory.recordReflectionTrial === 'function') {
      return await scope.memory.recordReflectionTrial({
        ...input,
        maxLiveTrials: this.#maxLiveTrials,
      });
    }
    const ledger = this.#mem(scope.entityId);
    const saved: ReflectionTrial = {
      trialId:
        typeof input.trialId === 'string' && input.trialId.trim() !== ''
          ? input.trialId.trim()
          : `trl-${randomUUID().slice(0, 12)}`,
      expId: input.expId,
      domain: input.domain,
      slot: input.slot,
      context: { ...input.context },
      outcome: input.outcome,
      metrics: { ...input.metrics },
      timelineText: input.timelineText ?? '',
      pluginVersion: input.pluginVersion ?? null,
      recordedAtMs: input.recordedAtMs,
    };
    ledger.trials.push(saved);
    const existingRef = ledger.experimentRefs.get(saved.expId) ?? null;
    ledger.experimentRefs.set(
      saved.expId,
      applyTrialToExperimentReference(existingRef, saved),
    );
    if (ledger.trials.length > this.#maxLiveTrials) {
      ledger.trials.splice(0, ledger.trials.length - this.#maxLiveTrials);
    }
    return saved;
  }

  async listExperimentReferences(
    scope: EntityScope,
    input: {
      readonly domain: string;
      readonly slot?: string;
      readonly expId?: string;
    },
  ): Promise<readonly ReflectionExperimentReference[]> {
    if (typeof scope.memory.listReflectionExperimentReferences === 'function') {
      return await scope.memory.listReflectionExperimentReferences(input);
    }
    const ledger = this.#mem(scope.entityId);
    return [...ledger.experimentRefs.values()]
      .filter(
        (r) =>
          r.domain === input.domain &&
          (!input.slot || r.slot === input.slot) &&
          (!input.expId || r.expId === input.expId),
      )
      .sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  }

  async queryTrials(
    scope: EntityScope,
    input: {
      readonly domain: string;
      readonly slot?: string;
      readonly expId?: string;
      readonly outcome?: ReflectionTrialOutcome;
      readonly sinceMs?: number;
      readonly limit?: number;
    },
  ): Promise<readonly ReflectionTrial[]> {
    if (typeof scope.memory.queryReflectionTrials === 'function') {
      return await scope.memory.queryReflectionTrials(input);
    }
    const ledger = this.#mem(scope.entityId);
    const rows = ledger.trials
      .filter(
        (t) =>
          t.domain === input.domain &&
          (!input.slot || t.slot === input.slot) &&
          (!input.expId || t.expId === input.expId) &&
          (!input.outcome || t.outcome === input.outcome) &&
          (input.sinceMs === undefined || t.recordedAtMs >= input.sinceMs),
      )
      .sort((a, b) => b.recordedAtMs - a.recordedAtMs);
    return rows.slice(0, input.limit ?? 200);
  }

  async upsertInsight(
    scope: EntityScope,
    input: {
      readonly insightId?: string;
      readonly scope: string;
      readonly kind?: ReflectionInsightKind;
      readonly situation: string;
      readonly content: string;
      readonly pluginVersion?: string | null;
      readonly sourceEventIds?: readonly string[];
      readonly nowMs: number;
    },
  ): Promise<{ readonly insight: ReflectionInsight; readonly action: 'created' | 'updated'; readonly totalCount: number }> {
    if (typeof scope.memory.upsertReflectionInsight === 'function') {
      return await scope.memory.upsertReflectionInsight(input);
    }
    const ledger = this.#mem(scope.entityId);
    const normSit = input.situation.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
    let targetId =
      typeof input.insightId === 'string' && input.insightId.trim() !== ''
        ? input.insightId.trim()
        : '';
    if (targetId === '' && normSit !== '') {
      const dup = [...ledger.insights.values()].find(
        (i) =>
          i.status === 'valid' &&
          i.scope === input.scope &&
          i.situation.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '') === normSit,
      );
      if (dup) targetId = dup.insightId;
    }
    if (targetId === '') targetId = `ins-${randomUUID().slice(0, 8)}`;
    const prev = ledger.insights.get(targetId);
    const saved: ReflectionInsight = {
      insightId: targetId,
      scope: input.scope,
      kind: input.kind ?? prev?.kind ?? 'strategy',
      situation: input.situation,
      content: input.content,
      pluginVersion: input.pluginVersion ?? null,
      sourceEventIds: input.sourceEventIds ? [...input.sourceEventIds] : [],
      status: 'valid',
      createdAtMs: prev?.createdAtMs ?? input.nowMs,
      updatedAtMs: input.nowMs,
    };
    ledger.insights.set(targetId, saved);
    const totalCount = [...ledger.insights.values()].filter((i) => i.status === 'valid').length;
    return { insight: saved, action: prev ? 'updated' : 'created', totalCount };
  }

  async listInsights(
    scope: EntityScope,
    input?: {
      readonly scopes?: readonly string[];
      readonly kind?: ReflectionInsightKind;
      readonly includeRetired?: boolean;
      readonly limit?: number;
    },
  ): Promise<readonly ReflectionInsight[]> {
    if (typeof scope.memory.listReflectionInsights === 'function') {
      return await scope.memory.listReflectionInsights(input);
    }
    const ledger = this.#mem(scope.entityId);
    return [...ledger.insights.values()]
      .filter(
        (i) =>
          (input?.includeRetired === true || i.status === 'valid') &&
          (!input?.scopes || input.scopes.length === 0 || input.scopes.includes(i.scope)) &&
          (!input?.kind || i.kind === input.kind),
      )
      .sort((a, b) => b.updatedAtMs - a.updatedAtMs)
      .slice(0, input?.limit ?? 200);
  }

  async retireInsight(
    scope: EntityScope,
    input: { readonly insightId: string; readonly nowMs: number },
  ): Promise<{ readonly removed: boolean; readonly remainingCount: number }> {
    if (typeof scope.memory.retireReflectionInsight === 'function') {
      return await scope.memory.retireReflectionInsight(input);
    }
    const ledger = this.#mem(scope.entityId);
    const existing = ledger.insights.get(input.insightId);
    if (!existing || existing.status !== 'valid') {
      const rem = [...ledger.insights.values()].filter((i) => i.status === 'valid').length;
      return { removed: false, remainingCount: rem };
    }
    ledger.insights.set(input.insightId, {
      ...existing,
      status: 'retired',
      updatedAtMs: input.nowMs,
    });
    const rem = [...ledger.insights.values()].filter((i) => i.status === 'valid').length;
    return { removed: true, remainingCount: rem };
  }
}

interface ReflectionServiceDeps {
  readonly slots: Map<string, ReflectionSlotSpec>;
  readonly changeListeners: Set<(event: ReflectionExperimentChangeEvent) => void>;
  readonly getScope: (entityId: string) => EntityScope | undefined;
  readonly ledger: ReflectionLedgerAdapter;
  readonly triggerQueue: ReflectionTriggerQueue;
  readonly launchReflection: (req: ReflectionTriggerRequest, onDone: (completedAtMs: number) => void) => void;
  readonly now: () => number;
}

/**
 * Cordis `Service` mounted on `ctx.reflection` implementing `@wisp/plugin-api` `ReflectionService`.
 * Uses TypeScript `private` fields (never ES `#private`) for Cordis shadow proxy compatibility.
 */
export class ReflectionServiceProvider extends Service implements ReflectionService {
  static readonly provide = 'reflection';

  private readonly _deps: ReflectionServiceDeps;

  constructor(ctx: Context, deps: ReflectionServiceDeps) {
    super(ctx, 'reflection');
    this._deps = deps;
  }

  private _slotKey(domain: string, slot: string): string {
    return `${domain}\u0000${slot}`;
  }

  private _emitChange(event: ReflectionExperimentChangeEvent): void {
    for (const listener of this._deps.changeListeners) {
      try {
        listener(event);
      } catch {
        /* isolate plugin listener errors */
      }
    }
  }

  registerSlot(spec: ReflectionSlotSpec): () => void {
    const domain = cleanSingleLine(spec.domain);
    const slot = cleanSingleLine(spec.slot);
    if (domain === '' || slot === '') {
      throw new Error('ReflectionSlotSpec domain and slot must be non-empty');
    }
    const normalized: ReflectionSlotSpec = {
      ...spec,
      domain,
      slot,
      minTrials: clampInt(spec.minTrials, DEFAULT_MIN_TRIALS, 1, 100),
    };
    const key = this._slotKey(domain, slot);
    const callerCtx = unwrapCallerContext(this.ctx);
    let disposed = false;

    const unregister = (): void => {
      if (disposed) return;
      disposed = true;
      const cur = this._deps.slots.get(key);
      if (cur === normalized) {
        this._deps.slots.delete(key);
      }
    };

    const disposeEffect = callerCtx.effect(() => {
      this._deps.slots.set(key, normalized);
      return () => {
        unregister();
      };
    }, `ctx.reflection.registerSlot(${domain}:${slot})`);

    return (): void => {
      unregister();
      void disposeEffect();
    };
  }

  listSlots(filter?: { readonly domain?: string }): readonly ReflectionSlotSpec[] {
    const all = [...this._deps.slots.values()];
    if (!filter?.domain) return all;
    return all.filter((s) => s.domain === filter.domain);
  }

  async registerExperiment(
    entityId: string,
    input: ReflectionExperimentInput,
  ): Promise<ReflectionExperiment> {
    const scope = this._deps.getScope(entityId);
    if (!scope) {
      throw new Error(`Entity "${entityId}" is not attached`);
    }
    const slotSpec = this._deps.slots.get(this._slotKey(input.domain, input.slot));
    const minTrials = clampInt(
      input.minTrials ?? slotSpec?.minTrials,
      DEFAULT_MIN_TRIALS,
      1,
      100,
    );
    const saved = await this._deps.ledger.upsertExperiment(scope, {
      ...input,
      minTrials,
      nowMs: this._deps.now(),
    });
    this._emitChange({
      entityId,
      domain: saved.domain,
      slot: saved.slot,
      experiment: saved,
      reason: 'registered',
    });
    return saved;
  }

  async listExperiments(
    entityId: string,
    filter: {
      readonly domain: string;
      readonly slot?: string;
      readonly statuses?: readonly ReflectionExperimentStatus[];
    },
  ): Promise<readonly ReflectionExperiment[]> {
    const scope = this._deps.getScope(entityId);
    if (!scope) return [];
    return await this._deps.ledger.listExperiments(scope, filter);
  }

  async recordTrial(
    entityId: string,
    input: ReflectionTrialInput,
  ): Promise<ReflectionTrial> {
    const scope = this._deps.getScope(entityId);
    if (!scope) {
      throw new Error(`Entity "${entityId}" is not attached`);
    }
    const nowMs =
      typeof input.recordedAtMs === 'number' && Number.isFinite(input.recordedAtMs)
        ? Math.trunc(input.recordedAtMs)
        : this._deps.now();
    const saved = await this._deps.ledger.recordTrial(scope, {
      ...input,
      recordedAtMs: nowMs,
    });

    if (saved.outcome === 'crashed') {
      const updated = await this._deps.ledger.updateExperimentStatus(scope, {
        expId: saved.expId,
        domain: saved.domain,
        status: 'crashed',
        nowMs,
      });
      if (updated) {
        this._emitChange({
          entityId,
          domain: updated.domain,
          slot: updated.slot,
          experiment: updated,
          reason: 'crashed',
        });
      }
    }

    const [experiments, trials, experimentRefs] = await Promise.all([
      this._deps.ledger.listExperiments(scope, { domain: saved.domain, slot: saved.slot }),
      this._deps.ledger.queryTrials(scope, { domain: saved.domain, slot: saved.slot, limit: 400 }),
      this._deps.ledger.listExperimentReferences(scope, { domain: saved.domain, slot: saved.slot }),
    ]);
    const slotSpec = this._deps.slots.get(this._slotKey(saved.domain, saved.slot));
    const triggerReq = this._deps.triggerQueue.evaluateAfterTrial({
      entityId,
      trial: saved,
      experiments,
      trials,
      experimentRefs,
      ...(slotSpec ? { slotSpec } : {}),
      nowMs,
    });
    if (triggerReq !== null) {
      this._deps.triggerQueue.enqueue(triggerReq, this._deps.launchReflection);
    }
    return saved;
  }

  async queryTrials(
    entityId: string,
    filter: {
      readonly domain: string;
      readonly slot?: string;
      readonly expId?: string;
      readonly outcome?: ReflectionTrialOutcome;
      readonly sinceMs?: number;
      readonly limit?: number;
    },
  ): Promise<readonly ReflectionTrial[]> {
    const scope = this._deps.getScope(entityId);
    if (!scope) {
      throw new Error(`Entity "${entityId}" is not attached`);
    }
    return await this._deps.ledger.queryTrials(scope, filter);
  }

  async listExperimentReferences(
    entityId: string,
    filter: {
      readonly domain: string;
      readonly slot?: string;
      readonly expId?: string;
    },
  ): Promise<readonly ReflectionExperimentReference[]> {
    const scope = this._deps.getScope(entityId);
    if (!scope) {
      throw new Error(`Entity "${entityId}" is not attached`);
    }
    return await this._deps.ledger.listExperimentReferences(scope, filter);
  }

  notifySignal(entityId: string, signal: ReflectionSignal): void {
    const domain = cleanSingleLine(signal.domain);
    const summary = cleanSingleLine(signal.summary);
    if (domain === '' || summary === '') return;
    if (!this._deps.getScope(entityId)) return;
    const slot = cleanSingleLine(signal.slot) || 'general';
    const urgency: 'normal' | 'high' =
      signal.kind === 'setback' || signal.kind === 'user_feedback' ? 'high' : 'normal';
    this._deps.triggerQueue.enqueue(
      {
        entityId,
        domain,
        slot,
        reason: 'signal',
        urgency,
        summary,
        sourceActorId: signal.sourceActorId ?? null,
        ...(signal.meta ? { meta: signal.meta } : {}),
        requestedAtMs: this._deps.now(),
      },
      this._deps.launchReflection,
    );
  }

  onExperimentChanged(listener: (event: ReflectionExperimentChangeEvent) => void): () => void {
    const callerCtx = unwrapCallerContext(this.ctx);
    let disposed = false;
    const remove = (): void => {
      if (disposed) return;
      disposed = true;
      this._deps.changeListeners.delete(listener);
    };
    const disposeEffect = callerCtx.effect(() => {
      this._deps.changeListeners.add(listener);
      return () => {
        remove();
      };
    }, 'ctx.reflection.onExperimentChanged');
    return (): void => {
      remove();
      void disposeEffect();
    };
  }
}

export function apply(ctx: Context, config: ReflectionPluginConfig = {}): void {
  const cooldownMs = clampInt(config.cooldownMs, DEFAULT_COOLDOWN_MS, 0, 3_600_000);
  const highUrgencyCooldownMs = clampInt(
    config.highUrgencyCooldownMs,
    DEFAULT_HIGH_URGENCY_COOLDOWN_MS,
    0,
    3_600_000,
  );
  const baselineFrictionMinTrials = clampInt(
    config.baselineFrictionMinTrials,
    DEFAULT_BASELINE_FRICTION_TRIALS,
    2,
    50,
  );
  const maxLiveTrials = clampInt(
    config.maxLiveTrials,
    DEFAULT_MAX_LIVE_TRIALS,
    1,
    50_000,
  );
  const maxStepsPerTurn = clampInt(config.maxStepsPerTurn, DEFAULT_MAX_STEPS_PER_TURN, 1, 16);
  const recentTurnWindow = clampInt(config.recentTurnWindow, DEFAULT_RECENT_TURN_WINDOW, 1, 30);
  const explicitConfigEffort: ReasoningEffort | null = config.reasoningEffort ?? null;

  const slots = new Map<string, ReflectionSlotSpec>();
  const changeListeners = new Set<(event: ReflectionExperimentChangeEvent) => void>();
  const ledger = new ReflectionLedgerAdapter(maxLiveTrials);
  const triggerQueue = new ReflectionTriggerQueue({
    cooldownMs,
    highUrgencyCooldownMs,
    baselineFrictionMinTrials,
  });
  const stateByEntity = new Map<string, EntityReflectionRuntimeState>();
  const entityDetachedMap = new Map<string, () => boolean>();
  const pendingTasks = new Set<Promise<void>>();
  let unloaded = false;

  const now = (): number => ctx.kernel.clock.wallNow();

  const getOrCreateState = (entityId: string): EntityReflectionRuntimeState => {
    let st = stateByEntity.get(entityId);
    if (!st) {
      st = { recentTurns: [], receipt: null, legacyMigrated: false, legacyMigrationPromise: null };
      stateByEntity.set(entityId, st);
    }
    return st;
  };

  const emitExperimentChange = (event: ReflectionExperimentChangeEvent): void => {
    for (const listener of changeListeners) {
      try {
        listener(event);
      } catch {
        /* isolate plugin listener errors */
      }
    }
  };

  const resolveActiveGameDomain = async (entityId: string): Promise<string | null> => {
    try {
      const playSvc = Reflect.get(ctx, 'play') as OptionalPlayServiceLike | undefined;
      if (!playSvc || typeof playSvc.situationOf !== 'function') return null;
      const sit = await playSvc.situationOf(entityId);
      if (!sit?.current) return null;
      const matched =
        sit.offers.find((o) => o.offerId === sit.current!.offerId) ??
        sit.offers.find((o) => o.selfIsHere === true) ??
        null;
      return matched?.gameId ? `game:${matched.gameId}` : null;
    } catch {
      return null;
    }
  };

  const allowedScopesForDomain = (
    domain: string,
    actorId?: string | null,
  ): readonly string[] => {
    const scopes = ['general'];
    if (actorId && cleanSingleLine(actorId) !== '') {
      scopes.push(`actor:${cleanSingleLine(actorId)}`);
    }
    if (domain !== 'general') {
      scopes.push(domain);
    }
    return scopes;
  };

  const launchReflection = (
    req: ReflectionTriggerRequest,
    markDone: (completedAtMs: number) => void,
  ): void => {
    const isDetached = entityDetachedMap.get(req.entityId) ?? (() => false);
    const scope = ctx.entities.get(req.entityId);
    if (!scope || unloaded || isDetached()) {
      markDone(now());
      return;
    }

    const st = getOrCreateState(req.entityId);
    const loopSpec: LoopSpec = {
      loopKind: 'reflection',
      displayName: '自我复盘',
      commitMode: 'side-effect-only',
      lane: 'background',
      defaultTaskType: 'external',
      maxStepsPerTurn,
      includePersona: true,
      includeRecentChat: false,
      ...(config.modelOverride !== undefined ? { modelOverride: config.modelOverride } : {}),
    };

    const runTask = (async () => {
      try {
        const slotSpec = slots.get(`${req.domain}\u0000${req.slot}`);
        const allowedScopes = allowedScopesForDomain(req.domain, req.sourceActorId);
        const slotFilter = req.slot !== 'general' ? { slot: req.slot } : {};
        const [experiments, trials, experimentRefs, insights] = await Promise.all([
          ledger.listExperiments(scope, { domain: req.domain, ...slotFilter }),
          ledger.queryTrials(scope, { domain: req.domain, ...slotFilter, limit: 400 }),
          ledger.listExperimentReferences(scope, { domain: req.domain, ...slotFilter }),
          ledger.listInsights(scope, { scopes: allowedScopes, limit: 30 }),
        ]);
        const analytics = aggregateReflectionAnalytics({
          domain: req.domain,
          slot: req.slot !== 'general' ? req.slot : null,
          experiments,
          trials,
          experimentRefs,
          ...(slotSpec?.contextDimensions ? { contextDimensions: slotSpec.contextDimensions } : {}),
        });

        const actionSummaries: string[] = [];
        try {
          const playSvc = Reflect.get(ctx, 'play') as OptionalPlayServiceLike | undefined;
          if (playSvc && typeof playSvc.readActionLog === 'function') {
            const logRes = playSvc.readActionLog({ entityId: req.entityId, limit: 10 });
            for (const entry of logRes?.entries ?? []) {
              const sum = cleanSingleLine(entry.summary ?? '');
              if (sum !== '') {
                actionSummaries.push(
                  `[${cleanSingleLine(entry.activityName ?? 'action')}] ${sum}（${cleanSingleLine(entry.outcome ?? 'unknown')}）`,
                );
              }
            }
          }
        } catch {
          /* ignore */
        }

        if (unloaded || isDetached() || !ctx.kernel.gate.running) return;
        const promptContent = buildReflectionEvidencePrompt({
          req,
          ...(slotSpec ? { slotSpec } : {}),
          analytics,
          insights,
          recentTurns: st.recentTurns,
          actionSummaries,
          recentLiveTrials: trials.slice(0, 20),
        });

        const sleepDelay = (ms: number): Promise<void> =>
          new Promise((res) => setTimeout(res, ms));

        let outcome: Awaited<ReturnType<typeof scope.loops.runOnce>> | null = null;
        for (let attempt = 0; attempt <= 5; attempt++) {
          if (unloaded || isDetached() || !ctx.kernel.gate.running) return;
          try {
            const candidate = await scope.loops.runOnce(loopSpec, {
              sourceKind: 'schedule',
              sourceActorId: scope.entityId,
              content: promptContent,
              allowSilence: true,
              meta: {
                kind: 'reflection',
                domain: req.domain,
                slot: req.slot,
                reason: req.reason,
                ...(req.expId ? { expId: req.expId } : {}),
              },
            });
            if (
              candidate.status === 'failed' &&
              attempt < 5 &&
              isPriorityYieldReason(candidate.errorCode, candidate.errorMessage)
            ) {
              await sleepDelay(1_200);
              continue;
            }
            outcome = candidate;
            break;
          } catch (runErr) {
            if (attempt < 5 && isPriorityYieldReason(undefined, undefined, runErr)) {
              await sleepDelay(1_200);
              continue;
            }
            throw runErr;
          }
        }
        if (outcome === null) return;

        const completedNow = now();
        if (outcome.status === 'failed') {
          const errDetail = cleanSingleLine(outcome.errorMessage ?? outcome.errorCode ?? '复盘未完成');
          config.onReflectionError?.(req.entityId, new Error(errDetail));
        } else {
          const summaryRaw = cleanSingleLine(outcome.text ?? '');
          const summary = summaryRaw !== '' ? clipCodePoints(summaryRaw, 260) : null;
          if (summary !== null) {
            st.receipt = {
              domain: req.domain,
              summary,
              completedAtMs: completedNow,
              consumed: false,
            };
          }
          config.onReflectionCompleted?.(req.entityId, summary);
        }
      } catch (err) {
        config.onReflectionError?.(req.entityId, err);
      } finally {
        markDone(now());
      }
    })();

    pendingTasks.add(runTask);
    void runTask.finally(() => {
      pendingTasks.delete(runTask);
    });
    config.onReflectionScheduled?.(req.entityId, runTask);
  };

  // Mount `ctx.reflection` synchronously during apply, matching PlayServiceProvider.
  new ReflectionServiceProvider(ctx, {
    slots,
    changeListeners,
    getScope: (entityId: string) => ctx.entities.get(entityId),
    ledger,
    triggerQueue,
    launchReflection,
    now,
  });

  ctx.effect(
    () => () => {
      unloaded = true;
      slots.clear();
      changeListeners.clear();
      triggerQueue.clearAll();
      stateByEntity.clear();
    },
    `${name}:state`,
  );

  // Prompts: reflection loop receives domain-neutral evolution prompt; main loop sees ONLY natural scoped insights.
  ctx.prompts.section({
    name: REFLECTION_SYSTEM_SECTION_NAME,
    order: 10,
    loops: ['reflection'],
    text: buildReflectionBrainSystemText(),
  });

  ctx.prompts.context({
    name: REFLECTION_INSIGHTS_CONTEXT_NAME,
    order: 35,
    loops: ['main'],
    stepRefresh: 'turn-start-only',
    async render(scope, trigger) {
      const st = getOrCreateState(scope.entityId);
      if (st.legacyMigrationPromise) {
        await st.legacyMigrationPromise;
      }
      const allInsights = await ledger.listInsights(scope, { limit: 64 });
      const hasGameEntries =
        allInsights.some((i) => i.scope.startsWith('game:')) ||
        (st.receipt !== null && st.receipt.domain.startsWith('game:'));
      const activeGameDomain = hasGameEntries
        ? await resolveActiveGameDomain(scope.entityId)
        : null;
      const allowed = new Set<string>(
        allowedScopesForDomain(activeGameDomain ?? 'general', trigger.sourceActorId),
      );
      const rendered = renderMainInsightsContext({
        insights: allInsights,
        receipt: st.receipt,
        allowedScopes: allowed,
        activeGameDomain,
        nowMs: now(),
        receiptTtlMs: DEFAULT_RECEIPT_TTL_MS,
      });
      if (rendered.consumedReceipt && st.receipt !== null) {
        st.receipt = { ...st.receipt, consumed: true };
      }
      return rendered.text;
    },
  });

  // -------------------------------------------------------------------------
  // Domain-neutral reflection loop tools (`loops: ['reflection']` only)
  // -------------------------------------------------------------------------

  const toJson = (value: unknown): Json => value as Json;

  const requireEntityScope = (entityId: string): EntityScope => {
    const sc = ctx.entities.get(entityId);
    if (!sc) throw new Error(`Entity "${entityId}" is not attached`);
    return sc;
  };

  ctx.tools.register(
    defineTool<{ readonly domain: string; readonly slot?: string; readonly statuses?: readonly ReflectionExperimentStatus[] }, Json>({
      name: REFLECTION_LIST_EXPERIMENTS_TOOL_NAME,
      description: '列出指定域与槽位下已登记的策略方案及其状态。',
      mode: 'read',
      loops: ['reflection'],
      parameters: {
        type: 'object',
        properties: {
          domain: { type: 'string', minLength: 1, maxLength: 64 },
          slot: { type: 'string', minLength: 1, maxLength: 64 },
          statuses: {
            type: 'array',
            items: { type: 'string', enum: ['baseline', 'testing', 'proven', 'retired', 'crashed'] },
          },
        },
        required: ['domain'],
        additionalProperties: false,
      } satisfies JsonSchema,
      async execute(args, exec) {
        const sc = requireEntityScope(exec.entityId);
        const experiments = await ledger.listExperiments(sc, {
          domain: args.domain,
          ...(args.slot ? { slot: args.slot } : {}),
          ...(args.statuses ? { statuses: args.statuses } : {}),
        });
        return toJson({ domain: args.domain, experiments: [...experiments], count: experiments.length });
      },
    }),
  );

  ctx.tools.register(
    defineTool<{
      readonly domain: string;
      readonly slot?: string;
      readonly expId?: string;
      readonly sinceMs?: number;
      readonly limit?: number;
      readonly recentLimit?: number;
    }, Json>({
      name: REFLECTION_QUERY_TRIALS_TOOL_NAME,
      description: '查询指定域内客观试跑战报、层2长期对照汇总及最近完整未截断实时战报轨迹。',
      mode: 'read',
      loops: ['reflection'],
      parameters: {
        type: 'object',
        properties: {
          domain: { type: 'string', minLength: 1, maxLength: 64 },
          slot: { type: 'string', minLength: 1, maxLength: 64 },
          expId: { type: 'string', minLength: 1, maxLength: 64 },
          sinceMs: { type: 'integer', minimum: 0 },
          limit: { type: 'integer', minimum: 1, maximum: 500 },
          recentLimit: { type: 'integer', minimum: 1, maximum: 50 },
        },
        required: ['domain'],
        additionalProperties: false,
      } satisfies JsonSchema,
      async execute(args, exec) {
        const sc = requireEntityScope(exec.entityId);
        const slotSpec = args.slot ? slots.get(`${args.domain}\u0000${args.slot}`) : undefined;
        const recentLimit = clampInt(args.recentLimit, 20, 1, 50);
        const [experiments, trials, experimentRefs] = await Promise.all([
          ledger.listExperiments(sc, {
            domain: args.domain,
            ...(args.slot ? { slot: args.slot } : {}),
          }),
          ledger.queryTrials(sc, {
            domain: args.domain,
            ...(args.slot ? { slot: args.slot } : {}),
            ...(args.expId ? { expId: args.expId } : {}),
            ...(args.sinceMs !== undefined ? { sinceMs: args.sinceMs } : {}),
            limit: args.limit ?? 400,
          }),
          args.sinceMs === undefined
            ? ledger.listExperimentReferences(sc, {
                domain: args.domain,
                ...(args.slot ? { slot: args.slot } : {}),
                ...(args.expId ? { expId: args.expId } : {}),
              })
            : Promise.resolve([]),
        ]);
        const analytics = aggregateReflectionAnalytics({
          domain: args.domain,
          slot: args.slot ?? null,
          experiments,
          trials,
          ...(args.sinceMs === undefined ? { experimentRefs } : {}),
          ...(slotSpec?.contextDimensions ? { contextDimensions: slotSpec.contextDimensions } : {}),
        });
        return toJson({
          ...analytics,
          recentLiveTrials: trials.slice(0, recentLimit),
        });
      },
    }),
  );

  ctx.tools.register(
    defineTool<{ readonly domain: string; readonly expId: string }, Json>({
      name: REFLECTION_PROMOTE_EXPERIMENT_TOOL_NAME,
      description: '将已满最小真实试跑样本数（通常 ≥ 10 场）的候选策略晋升为 proven 默认首选，并淘汰同条件旧版。',
      mode: 'write',
      loops: ['reflection'],
      parameters: {
        type: 'object',
        properties: {
          domain: { type: 'string', minLength: 1, maxLength: 64 },
          expId: { type: 'string', minLength: 1, maxLength: 64 },
        },
        required: ['domain', 'expId'],
        additionalProperties: false,
      } satisfies JsonSchema,
      async execute(args, exec) {
        const sc = requireEntityScope(exec.entityId);
        const allInDomain = await ledger.listExperiments(sc, { domain: args.domain });
        const target = allInDomain.find((e) => e.expId === args.expId);
        if (!target) {
          return { ok: false, promoted: false, reason: 'experiment_not_found' };
        }
        if (target.status === 'crashed') {
          return { ok: false, promoted: false, reason: 'experiment_crashed' };
        }
        const [trials, refs] = await Promise.all([
          ledger.queryTrials(sc, {
            domain: args.domain,
            slot: target.slot,
            expId: target.expId,
            limit: 500,
          }),
          ledger.listExperimentReferences(sc, {
            domain: args.domain,
            slot: target.slot,
            expId: target.expId,
          }),
        ]);
        const trialCount = Math.max(trials.length, refs[0]?.totalTrials ?? 0);
        const required = Math.max(1, target.minTrials);
        if (trialCount < required) {
          return {
            ok: false,
            promoted: false,
            reason: 'insufficient_trials',
            currentTrials: trialCount,
            minTrials: required,
          };
        }

        const nowMs = now();
        const targetMatcherKey = canonicalJsonString(target.matcher);
        const retiredIds: string[] = [];
        for (const other of allInDomain) {
          if (
            other.expId !== target.expId &&
            other.slot === target.slot &&
            other.status === 'proven' &&
            canonicalJsonString(other.matcher) === targetMatcherKey
          ) {
            const retired = await ledger.updateExperimentStatus(sc, {
              expId: other.expId,
              domain: args.domain,
              status: 'retired',
              nowMs,
            });
            if (retired) {
              retiredIds.push(retired.expId);
              emitExperimentChange({
                entityId: exec.entityId,
                domain: retired.domain,
                slot: retired.slot,
                experiment: retired,
                reason: 'retired',
              });
            }
          }
        }

        const promoted = await ledger.updateExperimentStatus(sc, {
          expId: target.expId,
          domain: args.domain,
          status: 'proven',
          nowMs,
        });
        if (!promoted) {
          return { ok: false, promoted: false, reason: 'update_failed' };
        }
        emitExperimentChange({
          entityId: exec.entityId,
          domain: promoted.domain,
          slot: promoted.slot,
          experiment: promoted,
          reason: 'promoted',
        });
        return toJson({
          ok: true,
          promoted: true,
          experiment: promoted,
          trialCount,
          retiredIds,
        });
      },
    }),
  );

  ctx.tools.register(
    defineTool<{ readonly domain: string; readonly expId: string }, Json>({
      name: REFLECTION_RETIRE_EXPERIMENT_TOOL_NAME,
      description: '淘汰效果不佳或不再适用的候选/旧策略方案。',
      mode: 'write',
      loops: ['reflection'],
      parameters: {
        type: 'object',
        properties: {
          domain: { type: 'string', minLength: 1, maxLength: 64 },
          expId: { type: 'string', minLength: 1, maxLength: 64 },
        },
        required: ['domain', 'expId'],
        additionalProperties: false,
      } satisfies JsonSchema,
      async execute(args, exec) {
        const sc = requireEntityScope(exec.entityId);
        const retired = await ledger.updateExperimentStatus(sc, {
          expId: args.expId,
          domain: args.domain,
          status: 'retired',
          nowMs: now(),
        });
        if (!retired) {
          return { ok: false, retired: false, reason: 'experiment_not_found' };
        }
        emitExperimentChange({
          entityId: exec.entityId,
          domain: retired.domain,
          slot: retired.slot,
          experiment: retired,
          reason: 'retired',
        });
        return toJson({ ok: true, retired: true, experiment: retired });
      },
    }),
  );

  ctx.tools.register(
    defineTool<{ readonly scopes?: readonly string[]; readonly kind?: ReflectionInsightKind }, Json>({
      name: REFLECTION_LIST_INSIGHTS_TOOL_NAME,
      description: '读取按作用域隔离的持久化复盘心得列表。',
      mode: 'read',
      loops: ['reflection'],
      parameters: {
        type: 'object',
        properties: {
          scopes: { type: 'array', items: { type: 'string', minLength: 1, maxLength: MAX_SCOPE_CHARS } },
          kind: { type: 'string', enum: ['strategy', 'habit', 'social', 'boundary'] },
        },
        additionalProperties: false,
      } satisfies JsonSchema,
      async execute(args, exec) {
        const sc = requireEntityScope(exec.entityId);
        const st = getOrCreateState(exec.entityId);
        if (st.legacyMigrationPromise) {
          await st.legacyMigrationPromise;
        }
        const insights = await ledger.listInsights(sc, {
          ...(args.scopes ? { scopes: args.scopes } : {}),
          ...(args.kind ? { kind: args.kind } : {}),
        });
        return toJson({ insights: [...insights], count: insights.length });
      },
    }),
  );

  ctx.tools.register(
    defineTool<{
      readonly insightId?: string;
      readonly scope: string;
      readonly kind?: ReflectionInsightKind;
      readonly situation: string;
      readonly content: string;
      readonly pluginVersion?: string | null;
      readonly sourceEventIds?: readonly string[];
    }, Json>({
      name: REFLECTION_UPSERT_INSIGHT_TOOL_NAME,
      description: '写入或更新一条第一人称自然语言心得（严禁出现工程术语或下划线标识符；游戏相关须标 scope="game:<gameId>"）。',
      mode: 'write',
      loops: ['reflection'],
      parameters: {
        type: 'object',
        properties: {
          insightId: { type: 'string', minLength: 1, maxLength: 32 },
          scope: { type: 'string', minLength: 1, maxLength: MAX_SCOPE_CHARS },
          kind: { type: 'string', enum: ['strategy', 'habit', 'social', 'boundary'] },
          situation: { type: 'string', minLength: 1, maxLength: MAX_SITUATION_CHARS },
          content: { type: 'string', minLength: 1, maxLength: MAX_INSIGHT_CHARS },
          pluginVersion: { type: ['string', 'null'], maxLength: 48 },
          sourceEventIds: { type: 'array', items: { type: 'string', minLength: 1, maxLength: 64 } },
        },
        required: ['scope', 'situation', 'content'],
        additionalProperties: false,
      } satisfies JsonSchema,
      async execute(args, exec) {
        const sc = requireEntityScope(exec.entityId);
        const situation = clipCodePoints(cleanSingleLine(args.situation), MAX_SITUATION_CHARS);
        const content = clipCodePoints(cleanSingleLine(args.content), MAX_INSIGHT_CHARS);
        const scopeTag = clipCodePoints(cleanSingleLine(args.scope), MAX_SCOPE_CHARS) || 'general';
        if (situation === '' || content === '') {
          return { ok: false, reason: 'situation 和 content 均不能为空' };
        }
        const res = await ledger.upsertInsight(sc, {
          ...(args.insightId ? { insightId: args.insightId } : {}),
          scope: scopeTag,
          kind: args.kind ?? 'strategy',
          situation,
          content,
          ...(args.pluginVersion !== undefined ? { pluginVersion: args.pluginVersion } : {}),
          ...(args.sourceEventIds ? { sourceEventIds: args.sourceEventIds } : {}),
          nowMs: now(),
        });
        return toJson({ ok: true, ...res });
      },
    }),
  );

  ctx.tools.register(
    defineTool<{ readonly insightId: string }, Json>({
      name: REFLECTION_RETIRE_INSIGHT_TOOL_NAME,
      description: '淘汰过时或无效的旧心得。',
      mode: 'write',
      loops: ['reflection'],
      parameters: {
        type: 'object',
        properties: {
          insightId: { type: 'string', minLength: 1, maxLength: 32 },
        },
        required: ['insightId'],
        additionalProperties: false,
      } satisfies JsonSchema,
      async execute(args, exec) {
        const sc = requireEntityScope(exec.entityId);
        const res = await ledger.retireInsight(sc, {
          insightId: cleanSingleLine(args.insightId),
          nowMs: now(),
        });
        return { ok: true, ...res };
      },
    }),
  );

  // Per-entity lifecycle: legacy lessons.json one-time import + reflection effort capping + turn capture.
  ctx.entities.onAttach((scope) => {
    let detached = false;
    entityDetachedMap.set(scope.entityId, () => detached);

    const migrateLegacyLessons = async (): Promise<void> => {
      const st = getOrCreateState(scope.entityId);
      if (st.legacyMigrated) return;
      st.legacyMigrated = true;
      const legacyPath = legacyLessonsPath(ctx.kernel.dataDir, scope.entityId);
      if (!legacyPath) return;
      try {
        const existing = await ledger.listInsights(scope, { includeRetired: true, limit: 1 });
        if (existing.length > 0) return;
        const raw = await readFile(legacyPath, 'utf8');
        const parsed = JSON.parse(raw) as { lessons?: readonly Record<string, unknown>[] } | null;
        if (!parsed || !Array.isArray(parsed.lessons)) return;
        for (const item of parsed.lessons) {
          if (!item || typeof item.situation !== 'string' || typeof item.lesson !== 'string') continue;
          const situation = clipCodePoints(cleanSingleLine(item.situation), MAX_SITUATION_CHARS);
          const content = clipCodePoints(cleanSingleLine(item.lesson), MAX_INSIGHT_CHARS);
          if (situation === '' || content === '') continue;
          await ledger.upsertInsight(scope, {
            scope: typeof item.scope === 'string' && item.scope.trim() !== '' && item.scope !== 'global'
              ? clipCodePoints(cleanSingleLine(item.scope), MAX_SCOPE_CHARS)
              : 'general',
            kind: 'strategy',
            situation,
            content,
            nowMs: typeof item.updatedAtMs === 'number' && Number.isFinite(item.updatedAtMs)
              ? Math.trunc(item.updatedAtMs)
              : now(),
          });
        }
      } catch {
        /* ignore missing/unreadable legacy file */
      }
    };
    const initSt = getOrCreateState(scope.entityId);
    initSt.legacyMigrationPromise = migrateLegacyLessons().finally(() => {
      initSt.legacyMigrationPromise = null;
    });

    const offPreLlm = scope.ctx.on('step/pre-llm', (stepState: StepPreLlmState) => {
      if (stepState.loopKind !== 'reflection') return stepState;
      const params = stepState.scope.config.model.params;
      if (params.reasoningEffortReflection !== undefined && params.reasoningEffortReflection !== null) {
        stepState.reasoningEffort = params.reasoningEffortReflection;
      } else if (explicitConfigEffort !== null) {
        stepState.reasoningEffort = capReasoningEffort(explicitConfigEffort, params.reasoningEffort);
      } else {
        stepState.reasoningEffort = params.reasoningEffort ?? null;
      }
      return stepState;
    });

    const offPostCommit = scope.ctx.on('turn/post-commit', (record: TurnCommittedRecord) => {
      if (unloaded || detached || record.entityId !== scope.entityId) return;
      if (record.loopKind !== 'main') return;
      const st = getOrCreateState(scope.entityId);
      const replyRaw =
        record.outcome.text ??
        record.outcome.externalSpeeches.map((s) => s.text).join(' ');
      st.recentTurns.push({
        turnId: record.turnId,
        recordedAtMs: record.committedAtMs,
        sourceKind: record.trigger.sourceKind,
        triggerSnippet: clipCodePoints(cleanSingleLine(record.trigger.content), 180),
        status: record.outcome.status,
        stepsUsed: record.outcome.stepsUsed,
        replySnippet: clipCodePoints(cleanSingleLine(replyRaw), 140),
      });
      if (st.recentTurns.length > recentTurnWindow) {
        st.recentTurns.splice(0, st.recentTurns.length - recentTurnWindow);
      }
    });

    return () => {
      detached = true;
      offPreLlm();
      offPostCommit();
      entityDetachedMap.delete(scope.entityId);
      triggerQueue.clearEntity(scope.entityId);
      ledger.clearEntityFallback(scope.entityId);
      stateByEntity.delete(scope.entityId);
    };
  });

  config.onReady?.({
    async awaitIdle(): Promise<void> {
      while (pendingTasks.size > 0) {
        await Promise.allSettled([...pendingTasks]);
      }
    },
  });
}

export default { name, inject: [...inject] as string[], apply };
