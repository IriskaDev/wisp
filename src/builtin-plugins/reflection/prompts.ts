/**
 * Prompt builders & natural first-person main-loop insight rendering.
 *
 * Strict boundaries:
 *   - Main-loop insights NEVER expose internal engineering jargon (e.g., "副脑", "脚本库",
 *     "experiment", "trial", underscore tool/behavior names, or internal error codes).
 *   - Insights are strictly domain-filtered: `game:<id>` entries only appear inside that exact game.
 */

import type {
  ReflectionInsight,
  ReflectionSlotSpec,
  ReflectionTrial,
} from '@wisp/plugin-api';
import type { ReflectionAnalyticsReport } from './analytics.js';
import type { ReflectionTriggerRequest } from './trigger.js';

export interface ReflectionTurnRecordSummary {
  readonly turnId: string;
  readonly recordedAtMs: number;
  readonly sourceKind: string;
  readonly triggerSnippet: string;
  readonly status: string;
  readonly stepsUsed: number;
  readonly replySnippet: string;
}

export const REFLECTION_SYSTEM_SECTION_NAME = 'reflection-brain-system';
export const REFLECTION_INSIGHTS_CONTEXT_NAME = 'reflection-insights';

const MAX_INSIGHTS_INJECT_CHARS = 750;
const MAX_EVIDENCE_PACK_CHARS = 5200;

export interface PendingInsightReceipt {
  readonly domain: string;
  readonly summary: string;
  readonly completedAtMs: number;
  readonly consumed: boolean;
}

export function cleanSingleLine(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/[\r\n\u0085\u2028\u2029\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function clipCodePoints(text: string, maxChars: number): string {
  const chars = [...text];
  return chars.length <= maxChars ? text : chars.slice(0, maxChars).join('');
}

export function buildReflectionBrainSystemText(): string {
  return [
    '你正在进行后台自我复盘与策略演进（独立后台通道，绝不对外部用户发言）。',
    '核心工作准则：',
    '1. **严格域隔离**：只在本次指定的 `domain` 内分析战报、演进策略或沉淀经验。不同游戏之间经验互不通用，游戏专属心得必须写入对应的 `scope: "game:<gameId>"`；仅真正跨场景通用的表达习惯或人际默契才写 `general` 或 `actor:<id>`。',
    '2. **尊重客观统计与完整过程轨迹**：先看确定性聚合指标与子维度切片数据（`reflection_query_trials`），不要靠主观臆断下结论；`reflection_query_trials` 同时返回不受实时队列上限淘汰影响的累计对照统计与最近完整未截断 `recentLiveTrials` 过程轨迹。',
    '   - 对于直接由伙伴自主挂载路由的领域（如可热选战术库），产出的新候选方案与自然语言行为说明只进入候选库供伙伴自行选择是否启用，绝不强行接管；',
    '   - 对于仍采用 `testing` → `proven` 晋升门槛的实验槽位，未满其 `minTrials`（默认 10 场）真实样本前不调用 `reflection_promote_experiment` 转正；',
    '   - 游玩过程中偶尔受挫或失利很正常，不要过度保守或用消极禁令限制行动，而是专注寻找真正降低损耗、提高胜率的改进方法；',
    '   - 若切片数据显示同一情境下的不同子条件（例如是否有某种装备、地形或敌方组合差异）表现分化明显，不要强行写一个“万能打法”或改坏已有通案，请提出匹配条件更精细的候选策略。',
    '3. 若当前上下文挂载了某领域的专用策略编写/试跑工具，在定位根因或吸收对象反馈后可按该槽位指南先冒烟检验再登记新候选；若确属策略缺陷或代码异常，直接分析原因并迭代或淘汰。',
    '4. 用 `reflection_upsert_insight` 沉淀 0–2 条第一人称自然心得（供主循环自然回忆并说出来），用 `reflection_retire_insight` 淘汰过时条目。**心得正文中严禁出现下划线标识、英文报错码或“脚本/试验/副脑/机制”等工程词**。',
    '5. 最终回复 1–2 句简明总结（若得出具体策略心得，用自然第一人称口吻总结核心收获）。',
  ].join('\n');
}

export function buildReflectionEvidencePrompt(input: {
  readonly req: ReflectionTriggerRequest;
  readonly slotSpec?: ReflectionSlotSpec;
  readonly analytics: ReflectionAnalyticsReport;
  readonly insights: readonly ReflectionInsight[];
  readonly recentTurns: readonly ReflectionTurnRecordSummary[];
  readonly actionSummaries: readonly string[];
  readonly recentLiveTrials?: readonly ReflectionTrial[];
}): string {
  const lines: string[] = [
    `[后台复盘任务 · 域=${input.req.domain} · 槽位=${input.req.slot}]`,
    `- 触发原因：${input.req.reason}（紧急度=${input.req.urgency}）`,
    `- 触发摘要：${input.req.summary}`,
  ];

  if (input.req.sourceActorId) {
    lines.push(`- 关联互动对象：actor:${input.req.sourceActorId}`);
  }

  if (input.slotSpec) {
    lines.push('');
    lines.push(`[槽位说明：${input.slotSpec.displayName}]`);
    lines.push(`- 职责：${input.slotSpec.description}`);
    if (input.slotSpec.minTrials !== undefined) {
      lines.push(`- 晋升样本门槛：至少 ${input.slotSpec.minTrials} 场真实样本`);
    }
    if (input.slotSpec.reflectionGuide) {
      lines.push(`- 领域指引：${input.slotSpec.reflectionGuide}`);
    }
  }

  lines.push('');
  lines.push(`[确定性战报汇总（总计 ${input.analytics.totalTrials} 场）]`);
  if (input.analytics.experiments.length === 0) {
    lines.push('- 暂无已登记策略');
  } else {
    for (const exp of input.analytics.experiments.slice(0, 12)) {
      const metricStr = Object.entries(exp.metrics)
        .map(([k, m]) => `${k}:均${m.avg}/中位${m.median}`)
        .join('，');
      lines.push(
        `- [${exp.expId}] ${exp.name}@v${exp.version}（${exp.status}，特化=${exp.specificity}，匹配=${JSON.stringify(exp.matcher)}）：${exp.trialCount}/${exp.minTrials} 场，胜率=${Math.round(exp.successRate * 100)}%，死亡=${Math.round(exp.deathRate * 100)}%，异常=${Math.round(exp.crashRate * 100)}%${metricStr ? `｜${metricStr}` : ''}`,
      );
      for (const tl of exp.recentTimelines.slice(0, 3)) {
        lines.push(`  · ${clipCodePoints(tl, 160)}`);
      }
    }
  }

  if (input.analytics.contextSlices.length > 0) {
    lines.push('');
    lines.push('[按环境/战况维度切片对比]');
    for (const sl of input.analytics.contextSlices.slice(0, 18)) {
      const metricStr = Object.entries(sl.metrics)
        .slice(0, 3)
        .map(([k, m]) => `${k}=${m.avg}`)
        .join('，');
      lines.push(
        `- ${sl.dimension}=${sl.value} | ${sl.expName}(${sl.status})：${sl.trialCount} 场，胜率=${Math.round(sl.successRate * 100)}%${metricStr ? `，${metricStr}` : ''}`,
      );
    }
  }

  if (input.actionSummaries.length > 0) {
    lines.push('');
    lines.push('[近期行动摘要]');
    for (const a of input.actionSummaries.slice(-6)) {
      lines.push(`- ${clipCodePoints(a, 110)}`);
    }
  }

  if (input.recentTurns.length > 0) {
    lines.push('');
    lines.push('[近期主循环片段]');
    for (const t of input.recentTurns.slice(-4)) {
      lines.push(
        `- (${t.sourceKind}/${t.status}) 触发：${t.triggerSnippet || '无'}${t.replySnippet ? ` -> 回应：${t.replySnippet}` : ''}`,
      );
    }
  }

  if (input.recentLiveTrials && input.recentLiveTrials.length > 0) {
    lines.push('');
    lines.push(`[近期实时战报窗口（最近 ${Math.min(10, input.recentLiveTrials.length)} 条概览；调 reflection_query_trials 可读取完整未截断过程轨迹）]`);
    for (const tr of input.recentLiveTrials.slice(0, 10)) {
      const metricSummary = Object.entries(tr.metrics)
        .filter(([, v]) => typeof v === 'number' && Number.isFinite(v))
        .slice(0, 2)
        .map(([k, v]) => `${k}=${v}`)
        .join(',');
      const tl = tr.timelineText.trim() !== '' ? ` · ${clipCodePoints(tr.timelineText.trim(), 140)}` : '';
      lines.push(`- [${tr.slot}/${tr.expId}] ${tr.outcome}${metricSummary ? ` (${metricSummary})` : ''}${tl}`);
    }
  }

  lines.push('');
  if (input.insights.length > 0) {
    lines.push('[本域已有心得（可更新或淘汰）]');
    for (const ins of input.insights.slice(0, 12)) {
      lines.push(`- [${ins.insightId}] (${ins.scope}/${ins.kind}) 当「${ins.situation}」→ ${ins.content}`);
    }
  } else {
    lines.push('[本域已有心得] 暂无');
  }

  lines.push('');
  lines.push('请结合性格标准与客观战绩（需要完整过程细节时先调 reflection_query_trials）给出判断：如需新建或调整候选请调用对应工具，若已有心得需补充或淘汰请更新心得库，最后给出简明复盘总结。');
  return clipCodePoints(lines.join('\n'), MAX_EVIDENCE_PACK_CHARS);
}

export function renderMainInsightsContext(input: {
  readonly insights: readonly ReflectionInsight[];
  readonly receipt: PendingInsightReceipt | null;
  readonly allowedScopes: ReadonlySet<string>;
  readonly activeGameDomain: string | null;
  readonly nowMs: number;
  readonly receiptTtlMs: number;
}): { readonly text: string | null; readonly consumedReceipt: boolean } {
  const showReceipt =
    input.receipt !== null &&
    !input.receipt.consumed &&
    input.nowMs - input.receipt.completedAtMs <= input.receiptTtlMs &&
    (input.receipt.domain === 'general' || input.receipt.domain === input.activeGameDomain);

  const visibleInsights = input.insights.filter(
    (ins) => ins.status === 'valid' && input.allowedScopes.has(ins.scope),
  );

  if (visibleInsights.length === 0 && !showReceipt) {
    return { text: null, consumedReceipt: false };
  }

  const lines: string[] = [];
  if (showReceipt && input.receipt !== null) {
    lines.push(`[刚才复盘的新体会] ${input.receipt.summary}`);
  }

  if (visibleInsights.length > 0) {
    lines.push('[自己攒下的几条心得]');
    const kindOrder: Readonly<Record<ReflectionInsight['kind'], number>> = {
      strategy: 0,
      habit: 1,
      social: 2,
      boundary: 3,
    };
    const sorted = [...visibleInsights].sort(
      (a, b) =>
        kindOrder[a.kind] - kindOrder[b.kind] || b.updatedAtMs - a.updatedAtMs,
    );
    for (const item of sorted) {
      const candidate = `- ${item.situation}：${item.content}`;
      const nextText = [...lines, candidate].join('\n');
      if ([...nextText].length > MAX_INSIGHTS_INJECT_CHARS) break;
      lines.push(candidate);
    }
  }

  return {
    text: lines.length > 0 ? lines.join('\n') : null,
    consumedReceipt: showReceipt,
  };
}
