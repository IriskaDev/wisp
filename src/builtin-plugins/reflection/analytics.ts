/**
 * Pure deterministic trial & context-slice aggregator for the reflection engine.
 *
 * Computes per-experiment counts, success/death/crash rates, numeric metric
 * averages/medians/ranges, and context-dimension slices in TypeScript so the
 * reflection model reasons over objective data rather than mental arithmetic.
 */

import type {
  ReflectionExperiment,
  ReflectionExperimentReference,
  ReflectionMetricAggregate,
  ReflectionTrial,
  ReflectionTrialOutcome,
} from '@wisp/plugin-api';

export interface MetricSummary {
  readonly count: number;
  readonly avg: number;
  readonly median: number;
  readonly min: number;
  readonly max: number;
}

export interface ExperimentSummary {
  readonly expId: string;
  readonly name: string;
  readonly version: number;
  readonly status: ReflectionExperiment['status'];
  readonly specificity: number;
  readonly matcher: ReflectionExperiment['matcher'];
  readonly minTrials: number;
  readonly trialCount: number;
  readonly outcomeCounts: Readonly<Record<ReflectionTrialOutcome, number>>;
  readonly successRate: number;
  readonly deathRate: number;
  readonly crashRate: number;
  readonly metrics: Readonly<Record<string, MetricSummary>>;
  readonly recentTimelines: readonly string[];
}

export interface ContextSliceRow {
  readonly dimension: string;
  readonly value: string;
  readonly expId: string;
  readonly expName: string;
  readonly status: ReflectionExperiment['status'];
  readonly trialCount: number;
  readonly successRate: number;
  readonly deathRate: number;
  readonly metrics: Readonly<Record<string, MetricSummary>>;
}

export interface ReflectionAnalyticsReport {
  readonly domain: string;
  readonly slot: string | null;
  readonly totalTrials: number;
  readonly experiments: readonly ExperimentSummary[];
  readonly contextSlices: readonly ContextSliceRow[];
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function summarizeNumericValues(values: readonly number[]): MetricSummary {
  const sorted = [...values].filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (sorted.length === 0) {
    return { count: 0, avg: 0, median: 0, min: 0, max: 0 };
  }
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const mid = Math.floor(sorted.length / 2);
  const median =
    sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  return {
    count: sorted.length,
    avg: round2(sum / sorted.length),
    median: round2(median),
    min: round2(sorted[0]!),
    max: round2(sorted[sorted.length - 1]!),
  };
}

function summarizeTrialMetrics(
  trials: readonly ReflectionTrial[],
): Readonly<Record<string, MetricSummary>> {
  const buckets = new Map<string, number[]>();
  for (const trial of trials) {
    for (const [k, v] of Object.entries(trial.metrics)) {
      if (typeof v !== 'number' || !Number.isFinite(v)) continue;
      let list = buckets.get(k);
      if (!list) {
        list = [];
        buckets.set(k, list);
      }
      list.push(v);
    }
  }
  const out: Record<string, MetricSummary> = {};
  for (const [k, vals] of [...buckets.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    out[k] = summarizeNumericValues(vals);
  }
  return out;
}

function emptyOutcomeCounts(): Record<ReflectionTrialOutcome, number> {
  return {
    success: 0,
    partial: 0,
    failure: 0,
    died: 0,
    timeout: 0,
    crashed: 0,
  };
}

function selectRepresentativeTimelines(trials: readonly ReflectionTrial[], limit = 6): readonly string[] {
  const ordered = [...trials].sort((a, b) => b.recordedAtMs - a.recordedAtMs);
  const notable = ordered.filter(
    (t) =>
      t.timelineText.trim() !== '' &&
      (t.outcome === 'crashed' || t.outcome === 'died' || t.outcome === 'failure' || t.outcome === 'timeout'),
  );
  const rest = ordered.filter(
    (t) =>
      t.timelineText.trim() !== '' &&
      t.outcome !== 'crashed' &&
      t.outcome !== 'died' &&
      t.outcome !== 'failure' &&
      t.outcome !== 'timeout',
  );
  const picked: string[] = [];
  for (const t of [...notable.slice(0, Math.ceil(limit / 2)), ...rest]) {
    if (picked.length >= limit) break;
    picked.push(`[${t.outcome}] ${t.timelineText.trim()}`);
  }
  return picked;
}

function formatSliceValue(raw: unknown): string {
  if (raw === undefined) return '';
  if (raw === null) return 'null';
  if (typeof raw === 'string') return raw.trim();
  if (typeof raw === 'number' || typeof raw === 'boolean') return String(raw);
  return JSON.stringify(raw);
}

function toMetricSummaries(
  agg: Readonly<Record<string, ReflectionMetricAggregate>>,
): Readonly<Record<string, MetricSummary>> {
  const out: Record<string, MetricSummary> = {};
  for (const k of Object.keys(agg).sort()) {
    const m = agg[k]!;
    out[k] = {
      count: m.count,
      avg: m.avg,
      median: m.median,
      min: m.min,
      max: m.max,
    };
  }
  return out;
}

function mergeDedupTrials(
  a: readonly ReflectionTrial[],
  b: readonly ReflectionTrial[],
): readonly ReflectionTrial[] {
  const map = new Map<string, ReflectionTrial>();
  for (const t of a) map.set(t.trialId, t);
  for (const t of b) map.set(t.trialId, t);
  return [...map.values()];
}

export function aggregateReflectionAnalytics(input: {
  readonly domain: string;
  readonly slot?: string | null;
  readonly experiments: readonly ReflectionExperiment[];
  readonly trials: readonly ReflectionTrial[];
  readonly experimentRefs?: readonly ReflectionExperimentReference[];
  readonly contextDimensions?: readonly string[];
}): ReflectionAnalyticsReport {
  const domainExperiments = input.experiments.filter(
    (e) => e.domain === input.domain && (!input.slot || e.slot === input.slot),
  );
  const domainTrials = input.trials.filter(
    (t) => t.domain === input.domain && (!input.slot || t.slot === input.slot),
  );
  const domainRefs = (input.experimentRefs ?? []).filter(
    (r) => r.domain === input.domain && (!input.slot || r.slot === input.slot),
  );
  const refByExp = new Map<string, ReflectionExperimentReference>(
    domainRefs.map((r) => [r.expId, r]),
  );

  const trialsByExp = new Map<string, ReflectionTrial[]>();
  for (const t of domainTrials) {
    let list = trialsByExp.get(t.expId);
    if (!list) {
      list = [];
      trialsByExp.set(t.expId, list);
    }
    list.push(t);
  }

  const expById = new Map<string, ReflectionExperiment>(
    domainExperiments.map((e) => [e.expId, e]),
  );

  const experimentSummaries: ExperimentSummary[] = domainExperiments.map((exp) => {
    const expTrials = trialsByExp.get(exp.expId) ?? [];
    const ref = refByExp.get(exp.expId);
    const useRef = ref !== undefined && ref.totalTrials > expTrials.length;

    const outcomeCounts = emptyOutcomeCounts();
    if (useRef) {
      for (const k of Object.keys(outcomeCounts) as ReflectionTrialOutcome[]) {
        outcomeCounts[k] = ref.outcomeCounts[k] ?? 0;
      }
    } else {
      for (const t of expTrials) {
        outcomeCounts[t.outcome] = (outcomeCounts[t.outcome] ?? 0) + 1;
      }
    }
    const n = useRef ? ref.totalTrials : expTrials.length;
    const timelinePool =
      ref && ref.referenceTrials.length > 0
        ? mergeDedupTrials(ref.referenceTrials, expTrials)
        : expTrials;

    return {
      expId: exp.expId,
      name: exp.name,
      version: exp.version,
      status: exp.status,
      specificity: exp.specificity,
      matcher: exp.matcher,
      minTrials: exp.minTrials,
      trialCount: n,
      outcomeCounts,
      successRate: n > 0 ? round2(outcomeCounts.success / n) : 0,
      deathRate: n > 0 ? round2(outcomeCounts.died / n) : 0,
      crashRate: n > 0 ? round2(outcomeCounts.crashed / n) : 0,
      metrics: useRef ? toMetricSummaries(ref.metrics) : summarizeTrialMetrics(expTrials),
      recentTimelines: selectRepresentativeTimelines(timelinePool, 6),
    };
  });

  // Sort active testing/proven/baseline ahead of retired/crashed, then most trials first.
  const statusRank: Readonly<Record<ReflectionExperiment['status'], number>> = {
    testing: 0,
    proven: 1,
    baseline: 2,
    crashed: 3,
    retired: 4,
  };
  experimentSummaries.sort(
    (a, b) =>
      statusRank[a.status] - statusRank[b.status] ||
      b.trialCount - a.trialCount ||
      b.specificity - a.specificity,
  );

  const dimensions =
    input.contextDimensions && input.contextDimensions.length > 0
      ? [...input.contextDimensions]
      : discoverContextDimensions(domainTrials, domainRefs);
  const dimSet = new Set(dimensions.slice(0, 6));

  const contextSlices: ContextSliceRow[] = [];
  const coveredExpInSlices = new Set<string>();
  for (const exp of domainExperiments) {
    const expTrials = trialsByExp.get(exp.expId) ?? [];
    const ref = refByExp.get(exp.expId);
    if (ref && ref.totalTrials > expTrials.length && ref.contextSlices.length > 0) {
      coveredExpInSlices.add(exp.expId);
      for (const s of ref.contextSlices) {
        if (dimSet.size > 0 && !dimSet.has(s.dimension)) continue;
        const successCount = s.outcomeCounts.success ?? 0;
        const deathCount = s.outcomeCounts.died ?? 0;
        contextSlices.push({
          dimension: s.dimension,
          value: s.value,
          expId: exp.expId,
          expName: `${exp.name}@v${exp.version}`,
          status: exp.status,
          trialCount: s.trialCount,
          successRate: s.trialCount > 0 ? round2(successCount / s.trialCount) : 0,
          deathRate: s.trialCount > 0 ? round2(deathCount / s.trialCount) : 0,
          metrics: toMetricSummaries(s.metrics),
        });
      }
    }
  }

  for (const dim of dimensions.slice(0, 6)) {
    const grouped = new Map<string, ReflectionTrial[]>();
    for (const t of domainTrials) {
      if (coveredExpInSlices.has(t.expId)) continue;
      const val = formatSliceValue(t.context[dim]);
      if (val === '') continue;
      const sliceKey = `${val}\u0000${t.expId}`;
      let list = grouped.get(sliceKey);
      if (!list) {
        list = [];
        grouped.set(sliceKey, list);
      }
      list.push(t);
    }
    for (const [sliceKey, list] of grouped) {
      const [value, expId] = sliceKey.split('\u0000') as [string, string];
      const exp = expById.get(expId);
      const successCount = list.filter((t) => t.outcome === 'success').length;
      const deathCount = list.filter((t) => t.outcome === 'died').length;
      contextSlices.push({
        dimension: dim,
        value,
        expId,
        expName: exp ? `${exp.name}@v${exp.version}` : expId,
        status: exp?.status ?? 'testing',
        trialCount: list.length,
        successRate: round2(successCount / list.length),
        deathRate: round2(deathCount / list.length),
        metrics: summarizeTrialMetrics(list),
      });
    }
  }

  contextSlices.sort(
    (a, b) =>
      a.dimension.localeCompare(b.dimension) ||
      a.value.localeCompare(b.value) ||
      b.trialCount - a.trialCount,
  );

  let totalFromRefs = 0;
  for (const ref of domainRefs) {
    totalFromRefs += ref.totalTrials;
  }

  return {
    domain: input.domain,
    slot: input.slot ?? null,
    totalTrials: Math.max(domainTrials.length, totalFromRefs),
    experiments: experimentSummaries,
    contextSlices,
  };
}

function discoverContextDimensions(
  trials: readonly ReflectionTrial[],
  expRefs?: readonly ReflectionExperimentReference[],
): readonly string[] {
  const counts = new Map<string, number>();
  for (const t of trials.slice(0, 100)) {
    for (const k of Object.keys(t.context)) {
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }
  }
  if (expRefs && expRefs.length > 0) {
    for (const ref of expRefs) {
      for (const s of ref.contextSlices) {
        counts.set(s.dimension, (counts.get(s.dimension) ?? 0) + s.trialCount);
      }
    }
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 4)
    .map(([k]) => k);
}
