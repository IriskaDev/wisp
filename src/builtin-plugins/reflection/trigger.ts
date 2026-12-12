/**
 * Event-driven reflection trigger queue isolated per `(entityId, domain, slot)`.
 *
 * Replaces manual main-brain dispatch with objective runtime triggers:
 *   - `testing_ready`: testing experiment accumulates `>= minTrials` real trials
 *   - `experiment_crashed`: experiment threw/crashed during execution
 *   - `baseline_friction`: baseline accumulates repeated setbacks in a context bucket
 *   - `signal`: explicit feedback, setback, or milestone from host/plugin/user
 */

import type {
  Json,
  ReflectionExperiment,
  ReflectionExperimentReference,
  ReflectionSlotSpec,
  ReflectionTrial,
} from '@wisp/plugin-api';

export type ReflectionTriggerReason =
  | 'testing_ready'
  | 'experiment_crashed'
  | 'baseline_friction'
  | 'signal';

export interface ReflectionTriggerRequest {
  readonly entityId: string;
  readonly domain: string;
  readonly slot: string;
  readonly reason: ReflectionTriggerReason;
  readonly urgency: 'normal' | 'high';
  readonly summary: string;
  readonly sourceActorId?: string | null;
  readonly expId?: string | null;
  readonly meta?: Readonly<Record<string, Json>>;
  readonly requestedAtMs: number;
}

type WatermarkCommit =
  | { readonly kind: 'testing'; readonly expId: string; readonly count: number }
  | { readonly kind: 'baseline_friction'; readonly bucket: string; readonly count: number };

interface SlotQueueState {
  active: boolean;
  pending: ReflectionTriggerRequest | null;
  pendingWatermarks: WatermarkCommit[];
  lastDispatchedAtMs: number;
  lastCompletedAtMs: number;
  evaluatedTestingCounts: Map<string, number>;
  lastBaselineFrictionCount: Map<string, number>;
}

export interface TriggerEvaluatorConfig {
  readonly cooldownMs: number;
  readonly highUrgencyCooldownMs: number;
  readonly baselineFrictionMinTrials: number;
}

export type EnqueueOutcome = 'dispatched' | 'merged' | 'cooldown';

function isSetbackOutcome(outcome: ReflectionTrial['outcome']): boolean {
  return (
    outcome === 'died' ||
    outcome === 'failure' ||
    outcome === 'timeout' ||
    outcome === 'crashed' ||
    outcome === 'partial'
  );
}

function primaryBucketValue(
  trial: ReflectionTrial,
  slotSpec: ReflectionSlotSpec | undefined,
): string {
  const firstDim = slotSpec?.contextDimensions?.[0];
  if (firstDim && trial.context[firstDim] !== undefined) {
    return `${firstDim}=${String(trial.context[firstDim])}`;
  }
  const firstKey = Object.keys(trial.context)[0];
  if (firstKey !== undefined) {
    return `${firstKey}=${String(trial.context[firstKey])}`;
  }
  return '*';
}

export class ReflectionTriggerQueue {
  readonly #states = new Map<string, SlotQueueState>();
  readonly #cfg: TriggerEvaluatorConfig;
  readonly #watermarks = new WeakMap<ReflectionTriggerRequest, WatermarkCommit>();

  constructor(cfg: TriggerEvaluatorConfig) {
    this.#cfg = cfg;
  }

  #key(entityId: string, domain: string, slot: string): string {
    return `${entityId}\u0000${domain}\u0000${slot}`;
  }

  #getOrCreate(entityId: string, domain: string, slot: string): SlotQueueState {
    const k = this.#key(entityId, domain, slot);
    let st = this.#states.get(k);
    if (!st) {
      st = {
        active: false,
        pending: null,
        pendingWatermarks: [],
        lastDispatchedAtMs: 0,
        lastCompletedAtMs: 0,
        evaluatedTestingCounts: new Map(),
        lastBaselineFrictionCount: new Map(),
      };
      this.#states.set(k, st);
    }
    return st;
  }

  clearEntity(entityId: string): void {
    const prefix = `${entityId}\u0000`;
    for (const k of [...this.#states.keys()]) {
      if (k.startsWith(prefix)) this.#states.delete(k);
    }
  }

  clearAll(): void {
    this.#states.clear();
  }

  evaluateAfterTrial(input: {
    readonly entityId: string;
    readonly trial: ReflectionTrial;
    readonly experiments: readonly ReflectionExperiment[];
    readonly trials: readonly ReflectionTrial[];
    readonly experimentRefs?: readonly ReflectionExperimentReference[];
    readonly slotSpec?: ReflectionSlotSpec;
    readonly nowMs: number;
  }): ReflectionTriggerRequest | null {
    const { entityId, trial, experiments, trials, experimentRefs, slotSpec, nowMs } = input;
    const st = this.#getOrCreate(entityId, trial.domain, trial.slot);
    const matchingExp = experiments.find((e) => e.expId === trial.expId) ?? null;

    if (trial.outcome === 'crashed') {
      return {
        entityId,
        domain: trial.domain,
        slot: trial.slot,
        reason: 'experiment_crashed',
        urgency: 'high',
        expId: trial.expId,
        summary: `策略 ${matchingExp ? `${matchingExp.name}@v${matchingExp.version}` : trial.expId} 运行中出现脚本异常或死循环，需要定位修复或淘汰`,
        requestedAtMs: nowMs,
      };
    }

    if (matchingExp && matchingExp.status === 'testing') {
      const liveExpTrialCount = trials.filter((t) => t.expId === matchingExp.expId).length;
      const refTrialCount =
        experimentRefs?.find((r) => r.expId === matchingExp.expId)?.totalTrials ?? 0;
      const expTrialCount = Math.max(liveExpTrialCount, refTrialCount);
      const threshold = Math.max(1, matchingExp.minTrials);
      const prevEvalCount = st.evaluatedTestingCounts.get(matchingExp.expId) ?? 0;
      const nextGate = prevEvalCount === 0 ? threshold : prevEvalCount + threshold;
      if (expTrialCount >= nextGate) {
        const req: ReflectionTriggerRequest = {
          entityId,
          domain: trial.domain,
          slot: trial.slot,
          reason: 'testing_ready',
          urgency: 'normal',
          expId: matchingExp.expId,
          summary: `试跑策略 ${matchingExp.name}@v${matchingExp.version} 已在真实环境中累计 ${expTrialCount} 场样本（门槛 ${threshold} 场），请对比同域对照数据决定晋升、迭代或淘汰`,
          requestedAtMs: nowMs,
        };
        this.#watermarks.set(req, { kind: 'testing', expId: matchingExp.expId, count: expTrialCount });
        return req;
      }
      return null;
    }

    // Only suppress baseline_friction when the trial itself ran under an un-converged testing experiment (handled above).
    // Unmounted `testing` experiments sitting in the tactic library MUST NOT silence setbacks on the currently active tactic.
    if (isSetbackOutcome(trial.outcome)) {
      const bucket = primaryBucketValue(trial, slotSpec);
      const bucketSetbacks = trials.filter(
        (t) =>
          t.domain === trial.domain &&
          t.slot === trial.slot &&
          primaryBucketValue(t, slotSpec) === bucket &&
          isSetbackOutcome(t.outcome),
      ).length;
      const prevFriction = st.lastBaselineFrictionCount.get(bucket) ?? 0;
      const step = Math.max(2, this.#cfg.baselineFrictionMinTrials);
      if (bucketSetbacks >= prevFriction + step) {
        const req: ReflectionTriggerRequest = {
          entityId,
          domain: trial.domain,
          slot: trial.slot,
          reason: 'baseline_friction',
          urgency: trial.outcome === 'died' ? 'high' : 'normal',
          expId: trial.expId,
          summary: `当前「${bucket}」场景下已有 ${bucketSetbacks} 场失利或高损遭遇（最新结果：${trial.outcome}），暂无对应新方案在试跑，请评估是否提出针对性候选策略`,
          requestedAtMs: nowMs,
        };
        this.#watermarks.set(req, { kind: 'baseline_friction', bucket, count: bucketSetbacks });
        return req;
      }
    }

    return null;
  }

  enqueue(
    req: ReflectionTriggerRequest,
    launch: (nextReq: ReflectionTriggerRequest, markDone: (completedAtMs: number) => void) => void,
  ): EnqueueOutcome {
    const wm = this.#watermarks.get(req) ?? null;
    const st = this.#getOrCreate(req.entityId, req.domain, req.slot);
    if (st.active) {
      const mergedUrgency: 'normal' | 'high' =
        st.pending?.urgency === 'high' || req.urgency === 'high' ? 'high' : 'normal';
      st.pending = { ...req, urgency: mergedUrgency };
      if (wm !== null) {
        st.pendingWatermarks.push(wm);
      }
      return 'merged';
    }

    const effectiveCooldown =
      req.urgency === 'high' ? this.#cfg.highUrgencyCooldownMs : this.#cfg.cooldownMs;
    const lastMs = Math.max(st.lastDispatchedAtMs, st.lastCompletedAtMs);
    if (lastMs > 0 && req.requestedAtMs - lastMs < effectiveCooldown) {
      return 'cooldown';
    }

    this.#dispatchNow(st, req, wm !== null ? [wm] : [], launch);
    return 'dispatched';
  }

  #commitWatermarks(st: SlotQueueState, watermarks: readonly WatermarkCommit[]): void {
    for (const wm of watermarks) {
      if (wm.kind === 'testing') {
        const prev = st.evaluatedTestingCounts.get(wm.expId) ?? 0;
        if (wm.count > prev) {
          st.evaluatedTestingCounts.set(wm.expId, wm.count);
        }
      } else {
        const prev = st.lastBaselineFrictionCount.get(wm.bucket) ?? 0;
        if (wm.count > prev) {
          st.lastBaselineFrictionCount.set(wm.bucket, wm.count);
        }
      }
    }
  }

  #dispatchNow(
    st: SlotQueueState,
    req: ReflectionTriggerRequest,
    watermarks: readonly WatermarkCommit[],
    launch: (nextReq: ReflectionTriggerRequest, markDone: (completedAtMs: number) => void) => void,
  ): void {
    this.#commitWatermarks(st, watermarks);
    st.active = true;
    st.lastDispatchedAtMs = req.requestedAtMs;
    launch(req, (completedAtMs: number) => {
      st.active = false;
      st.lastCompletedAtMs = completedAtMs;
      const pending = st.pending;
      const pendingWms = st.pendingWatermarks;
      st.pending = null;
      st.pendingWatermarks = [];
      if (pending !== null) {
        queueMicrotask(() => {
          if (this.#states.get(this.#key(pending.entityId, pending.domain, pending.slot)) !== st) {
            return;
          }
          if (st.active) {
            const mergedUrgency: 'normal' | 'high' =
              st.pending?.urgency === 'high' || pending.urgency === 'high' ? 'high' : 'normal';
            st.pending = st.pending ? { ...st.pending, urgency: mergedUrgency } : pending;
            st.pendingWatermarks.push(...pendingWms);
            return;
          }
          this.#dispatchNow(st, pending, pendingWms, launch);
        });
      }
    });
  }
}
