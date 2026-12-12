import type {
  ReflectionContextSliceAggregate,
  ReflectionExperimentReference,
  ReflectionMetricAggregate,
  ReflectionTrial,
  ReflectionTrialOutcome,
} from '@wisp/plugin-api';

export const DEFAULT_MAX_LIVE_TRIALS = 3000;
export const MAX_REFERENCE_TRIALS_PER_EXP = 6;
export const MAX_METRIC_SAMPLES_PER_EXP = 64;
export const MAX_CONTEXT_SLICES_PER_EXP = 64;

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function emptyOutcomeCounts(): Record<ReflectionTrialOutcome, number> {
  return {
    success: 0,
    partial: 0,
    failure: 0,
    died: 0,
    timeout: 0,
    crashed: 0,
  };
}

function cloneOutcomeCounts(
  raw?: Readonly<Record<ReflectionTrialOutcome, number>>,
): Record<ReflectionTrialOutcome, number> {
  const base = emptyOutcomeCounts();
  if (!raw) return base;
  for (const k of Object.keys(base) as ReflectionTrialOutcome[]) {
    const val = raw[k];
    if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
      base[k] = val;
    }
  }
  return base;
}

function computeMedian(values: readonly number[], fallback: number): number {
  if (values.length === 0) return fallback;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const med = sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  return round2(med);
}

function mergeMetricMap(
  prev: Readonly<Record<string, ReflectionMetricAggregate>>,
  deltaMetrics: Readonly<Record<string, number>>,
): Record<string, ReflectionMetricAggregate> {
  const next: Record<string, ReflectionMetricAggregate> = {};
  for (const [k, v] of Object.entries(prev)) {
    next[k] = v;
  }
  for (const [k, rawVal] of Object.entries(deltaMetrics)) {
    if (typeof rawVal !== 'number' || !Number.isFinite(rawVal)) continue;
    const old = next[k];
    const count = (old?.count ?? 0) + 1;
    const sum = (old?.sum ?? 0) + rawVal;
    const avg = round2(sum / count);
    const min = old ? round2(Math.min(old.min, rawVal)) : round2(rawVal);
    const max = old ? round2(Math.max(old.max, rawVal)) : round2(rawVal);
    const recentSamples = [...(old?.recentSamples ?? []), round2(rawVal)].slice(
      -MAX_METRIC_SAMPLES_PER_EXP,
    );
    const median = computeMedian(recentSamples, avg);
    next[k] = {
      count,
      sum,
      avg,
      median,
      min,
      max,
      recentSamples,
    };
  }
  return next;
}

function formatContextScalar(raw: unknown): string {
  if (raw === undefined) return '';
  if (raw === null) return 'null';
  if (typeof raw === 'string') return raw.trim();
  if (typeof raw === 'number' || typeof raw === 'boolean') return String(raw);
  return '';
}

function isNotableOutcome(outcome: ReflectionTrialOutcome): boolean {
  return (
    outcome === 'crashed' ||
    outcome === 'died' ||
    outcome === 'failure' ||
    outcome === 'timeout'
  );
}

function mergeReferenceTrials(
  prev: readonly ReflectionTrial[],
  incoming: ReflectionTrial,
): ReflectionTrial[] {
  const byId = new Map<string, ReflectionTrial>();
  for (const item of prev) {
    if (item && typeof item.trialId === 'string') {
      byId.set(item.trialId, item);
    }
  }
  byId.set(incoming.trialId, {
    ...incoming,
    context: { ...incoming.context },
    metrics: { ...incoming.metrics },
  });

  const sorted = [...byId.values()].sort((a, b) => b.recordedAtMs - a.recordedAtMs);
  const notable = sorted.filter((t) => isNotableOutcome(t.outcome));
  const normal = sorted.filter((t) => !isNotableOutcome(t.outcome));

  const picked: ReflectionTrial[] = [];
  const usedIds = new Set<string>();
  const addItems = (items: readonly ReflectionTrial[], limit: number): void => {
    for (const t of items) {
      if (picked.length >= MAX_REFERENCE_TRIALS_PER_EXP || limit <= 0) break;
      if (usedIds.has(t.trialId)) continue;
      picked.push(t);
      usedIds.add(t.trialId);
      limit -= 1;
    }
  };

  addItems(notable, Math.ceil(MAX_REFERENCE_TRIALS_PER_EXP / 2));
  addItems(normal, MAX_REFERENCE_TRIALS_PER_EXP - picked.length);
  if (picked.length < MAX_REFERENCE_TRIALS_PER_EXP) {
    addItems(sorted, MAX_REFERENCE_TRIALS_PER_EXP - picked.length);
  }
  return picked.sort((a, b) => b.recordedAtMs - a.recordedAtMs);
}

function mergeContextSlices(
  prev: readonly ReflectionContextSliceAggregate[],
  trial: ReflectionTrial,
): ReflectionContextSliceAggregate[] {
  const map = new Map<string, ReflectionContextSliceAggregate>();
  for (const s of prev) {
    map.set(`${s.dimension}\u0000${s.value}`, s);
  }

  for (const dim of Object.keys(trial.context).sort()) {
    const val = formatContextScalar(trial.context[dim]);
    if (val === '') continue;
    const key = `${dim}\u0000${val}`;
    const existing = map.get(key);
    if (!existing && map.size >= MAX_CONTEXT_SLICES_PER_EXP) continue;
    const outcomeCounts = cloneOutcomeCounts(existing?.outcomeCounts);
    outcomeCounts[trial.outcome] = (outcomeCounts[trial.outcome] ?? 0) + 1;
    map.set(key, {
      dimension: dim,
      value: val,
      trialCount: (existing?.trialCount ?? 0) + 1,
      outcomeCounts,
      metrics: mergeMetricMap(existing?.metrics ?? {}, trial.metrics),
    });
  }

  return [...map.values()].sort(
    (a, b) =>
      b.trialCount - a.trialCount ||
      a.dimension.localeCompare(b.dimension) ||
      a.value.localeCompare(b.value),
  );
}

export function applyTrialToExperimentReference(
  existing: ReflectionExperimentReference | null,
  trial: ReflectionTrial,
): ReflectionExperimentReference {
  const outcomeCounts = cloneOutcomeCounts(existing?.outcomeCounts);
  outcomeCounts[trial.outcome] = (outcomeCounts[trial.outcome] ?? 0) + 1;

  return {
    expId: trial.expId,
    domain: trial.domain,
    slot: trial.slot,
    totalTrials: (existing?.totalTrials ?? 0) + 1,
    outcomeCounts,
    metrics: mergeMetricMap(existing?.metrics ?? {}, trial.metrics),
    contextSlices: mergeContextSlices(existing?.contextSlices ?? [], trial),
    referenceTrials: mergeReferenceTrials(existing?.referenceTrials ?? [], trial),
    updatedAtMs: Math.max(existing?.updatedAtMs ?? 0, trial.recordedAtMs),
  };
}
