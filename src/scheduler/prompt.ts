/**
 * 八段 prompt 组装与预算（design.md §1.4 / §3.4）。
 *
 * 段顺序固定（assemblyOrder 默认依 arch-final §4.6）：
 *   system、identity、speechStyle、conduct、relationships、environment、memory、recent
 *
 * 预算纪律：
 *   - 系统约束、四份人格、本轮触发封套**完整保留**，装不下就立即失败
 *     （context_budget_failure，在 reserve / invoke 之前）。
 *   - 只对 environment、memory（检索结果）、recent（较早的完整对话）按 arch-final
 *     顺序缩减。
 *   - 每次新建数组，不共享另一个 Actor 的 prompt。
 *   - 记录 beforeUnits / afterUnits / truncated，以及实际保留的封套 ID。
 *
 * 计量单位统一为 `approx-token-v1`（CJK 感知离线近似 token），与 `src/kernel/token-meter.ts` 一致。
 */

import { WispError } from '../kernel/errors.js';
import { APPROX_TOKEN_METER, estimateApproxTokens } from '../kernel/token-meter.js';
import {
  normalizePersonaText,
  SYSTEM_BOUNDARIES_TEMPLATE,
  SYSTEM_CONSTRAINTS_TEMPLATE,
} from '../persona/index.js';
import type { PersonaContent } from '../persona/index.js';

export const METER = APPROX_TOKEN_METER;

export type SegmentName =
  | 'system'
  | 'identity'
  | 'speechStyle'
  | 'conduct'
  | 'relationships'
  | 'environment'
  | 'memory'
  | 'recent';

export interface SegmentMeter {
  readonly name: SegmentName;
  readonly beforeUnits: number;
  readonly afterUnits: number;
  readonly truncated: boolean;
  readonly retainedEnvelopeIds: readonly string[];
}

export interface PromptAssembly {
  readonly messages: readonly {
    readonly role: 'system' | 'user' | 'assistant';
    readonly content: string;
  }[];
  readonly segments: readonly SegmentMeter[];
  readonly totalUnits: number;
  readonly maxInputTokens: number;
}

export interface RecentTurn {
  readonly turnId: string;
  readonly role: 'user' | 'assistant';
  readonly content: string;
  readonly turnKind?: 'chat' | 'body_event' | 'play_event';
}

export interface MemoryFactView {
  readonly factId: string;
  readonly content: string;
}

export interface MemoryProfileView {
  readonly profileKey: string;
  readonly category: 'preference' | 'play_style' | 'schedule' | 'taboo' | 'relationship';
  readonly valueText: string;
}

export interface MemoryEpisodeView {
  readonly episodeId: string;
  readonly summary: string;
  readonly gameId: string | null;
  readonly emotionTag: string | null;
  readonly createdAtMs: number;
}

export type MatchedMemoryView =
  | {
      readonly kind: 'fact';
      readonly fact: {
        readonly factId: string;
        readonly content: string;
        readonly trustKind: string;
      };
    }
  | {
      readonly kind: 'episode';
      readonly episode: MemoryEpisodeView;
    };

export interface MemoryRecallView {
  readonly profile: readonly MemoryProfileView[];
  readonly recentEpisodes: readonly MemoryEpisodeView[];
  readonly matchedMemories: readonly MatchedMemoryView[];
  readonly nowMs?: number;
}

export interface TriggerEnvelope {
  readonly eventId: string;
  readonly label: string;
  readonly content: string;
}

export interface AssembleInput {
  readonly persona: PersonaContent;
  readonly assemblyOrder: readonly SegmentName[];
  readonly contextWindowTokens: number;
  readonly maxInputTokens: number;
  readonly trigger: TriggerEnvelope;
  /** 本轮待发送事件集合：facts 的来源必须在此成员内 */
  readonly sentEventIds: readonly string[];
  readonly recentTurns: readonly RecentTurn[];
  readonly facts: readonly MemoryFactView[];
  /**
   * 伙伴记忆 v2 三路召回包（可选；不传时兼容既有 facts 渲染）。
   * 仍在既有固定 8 段的 `memory` 段内按优先级渲染，不新增第 9 段。
   */
  readonly memoryRecall?: MemoryRecallView | null;
  /** 环境自述；第 0 步为空字符串，但仍保留计量字段 */
  readonly environment?: string;
  /**
   * 附加的 system 段（如身体回合的输出协议说明）。
   *
   * 它是**受保护段**：协议说明被裁掉的话，模型就不知道该输出
   * `operations` 还是老式的 `respond` —— 整条身体链路直接失效。
   */
  readonly extraSystem?: string;
  /**
   * 历史 `assistant` 消息的回放形态。
   *
   * ## 为什么需要这个开关
   *
   * `memory.db` 里存的是**给人看/给检索用的纯文本**（`decision.text`）。
   * 但回放给模型的上下文如果也是纯文本，就成了最有力的 few-shot：
   * 人格散文有 7KB 多，模型会照着最近的例子说话，
   * 于是**放弃 JSON、直接回中文** —— 这就是多轮对话漂移的机制。
   *
   * 所以按回合类型把历史改写成对应的协议形态：
   *
   * - `'raw'`（默认）：原样回放。保持既有行为，
   *   直接测 `assemblePrompt` 裁剪/顺序的用例不受影响。
   * - `'decision-json'`：普通对话回合，改写为四字段决策 JSON。
   * - `'turn-json'`：玩法 / 身体回合，改写为合法 `operations[]` JSON 形态。
   *
   * 注意：这**不改变** `memory.db` 的存储内容，只是回放时的形态。
   */
  readonly assistantReplayFormat?: 'raw' | 'decision-json' | 'turn-json';
}

/** 把一条纯文本历史按协议形态回放。 */
function replayAssistant(
  content: string,
  format: 'raw' | 'decision-json' | 'turn-json',
  turnKind?: 'chat' | 'body_event' | 'play_event',
): string {
  if (format === 'raw') return content;
  if (format === 'turn-json') {
    // 非发言的动作摘要（body_event / play_event）不得伪装成 say，
    // 用合法 wisp-actor-turn/1 的空 operations + notes 形态回放，既保 JSON 示范又不诱导乱说动作标签。
    if (turnKind === 'body_event' || turnKind === 'play_event') {
      return JSON.stringify({ operations: [], notes: { state: [content] } });
    }
    // 兼容历史 turn-json 回放形态，避免把非标准 `{ say }` 作为示例污染模型输出。
    return JSON.stringify({
      operations: [
        {
          opId: 'hist',
          kind: 'say',
          channel: 'wisp-ui',
          conversationId: 'c1',
          text: content,
          replyToMessageId: null,
          gate: { kind: 'none' },
        },
      ],
    });
  }
  return JSON.stringify({ kind: 'respond', text: content, actions: [], facts: [] });
}

export function assemblePrompt(input: AssembleInput): PromptAssembly {
  // 历史 assistant 消息的回放形态（默认 raw，保持既有行为）
  const replayFormat = input.assistantReplayFormat ?? 'raw';
  const budget = Math.min(input.maxInputTokens, input.contextWindowTokens);

  // 受保护段：系统约束 + 四份人格全文 + 本轮触发封套
  // 系统约束 + 附加协议段。
  //
  // 之前 assemblePrompt 根本没有这个入参，调用方用 `as never`
  // 绕过了类型检查 —— 运行时被静默丢弃，
  // 表现是「提示词里没有 operations 契约，模型永远输出旧格式」。
  // 输出契约二选一：普通对话要四字段决策，玩法/身体回合要 operations。
  //
  // **之前是拼接**：`SYSTEM_CONSTRAINTS_TEMPLATE` 本身就写死了
  // 四字段决策对象，然后又追加一套 operations 契约。
  // 两套顶层输出格式互斥，且前者还明说「不得输出 schema 之外的内容」。
  // 模型面对矛盾指令时表现不稳定，且偏向忽略后面那段。
  const extraSystemText = normalizePersonaText(input.extraSystem ?? '');
  const systemText =
    extraSystemText === ''
      ? SYSTEM_CONSTRAINTS_TEMPLATE
      : [
          SYSTEM_BOUNDARIES_TEMPLATE,
          '',
          extraSystemText,
          '',
          // 沉默规则属于边界，与输出格式无关，两种回合都适用
          '沉默只在触发类型允许时成立；用户直接对话不可沉默。',
        ].join('\n');
  const identityText = input.persona.files['IDENTITY.md'];
  const speechText = input.persona.files['SPEECH_STYLE.md'];
  const conductText = input.persona.files['CONDUCT.md'];
  const relationshipsText = input.persona.files['RELATIONSHIPS.md'];
  const triggerText = renderTrigger(input.trigger);
  const environmentText = normalizePersonaText(input.environment ?? '');

  const protectedUnits =
    units(systemText) +
    units(identityText) +
    units(speechText) +
    units(conductText) +
    units(relationshipsText) +
    units(triggerText);

  if (protectedUnits > budget) {
    throw new WispError(
      'CONTEXT_BUDGET_FAILURE',
      `受保护输入 ${protectedUnits} 单位超出上下文预算 ${budget}，不允许裁剪人格或触发封套`,
      { protectedUnits, budget },
    );
  }

  let remaining = budget - protectedUnits;

  // environment：可选内容，最先缩减。
  // 超限时按段落优先级保留前部关键段（如 [当前身体状态]、[当前前台活动]），
  // 避免尾部瞬态观察把核心状态快照与前台句柄整段顶掉。
  const envBefore = units(environmentText);
  let envAfter = environmentText;
  let envTruncated = false;
  if (envBefore > remaining) {
    envTruncated = true;
    const sections = environmentText.split('\n\n');
    const keptSections: string[] = [];
    let used = 0;
    for (const sec of sections) {
      const sep = keptSections.length > 0 ? 2 : 0;
      const cost = units(sec) + sep;
      // 单段超限时跳过而非 break，确保满载状态槽不把较小的 [当前前台活动] 句柄一并挤掉
      if (used + cost > remaining) continue;
      keptSections.push(sec);
      used += cost;
    }
    envAfter = keptSections.join('\n\n');
    remaining -= units(envAfter);
  } else {
    remaining -= envBefore;
  }

  // memory：三路召回（profile > recentEpisodes > matchedMemories）或旧 facts，
  // 统一落在既有固定 8 段的 memory 段内，按优先级保留，超预算先裁按需检索尾部，最后才裁近期余温与画像。
  const recall = input.memoryRecall ?? null;
  let memoryBefore = 0;
  let memoryAfter = 0;
  let memoryTruncated = false;
  let retainedMemoryIds: string[] = [];
  let memoryMessageBlocks: string[] = [];

  if (
    recall !== null &&
    (recall.profile.length > 0 ||
      recall.recentEpisodes.length > 0 ||
      recall.matchedMemories.length > 0)
  ) {
    const nowMs = recall.nowMs ?? Date.now();
    const profileHeader = '[关于用户与我们的动态认知（运行期习得，如有冲突以最新为准）]';
    const recentHeader = '[最近一起玩过的经历]';
    const matchedHeader = '[相关长期记忆]';

    const profileLines = recall.profile.map((p) => ({
      id: `profile:${p.profileKey}`,
      line: `- [${profileCategoryLabel(p.category)}] ${p.valueText}`,
    }));
    const recentLines = recall.recentEpisodes.map((e) => ({
      id: e.episodeId,
      line: formatEpisodeLine(e, nowMs, false),
    }));
    const matchedLines = recall.matchedMemories.map((m) =>
      m.kind === 'fact'
        ? {
            id: m.fact.factId,
            line: `- [${trustKindLabel(m.fact.trustKind)}] ${m.fact.content}`,
          }
        : {
            id: m.episode.episodeId,
            line: formatEpisodeLine(m.episode, nowMs, true),
          },
    );

    const buildBlock = (
      pItems: readonly { id: string; line: string }[],
      rItems: readonly { id: string; line: string }[],
      mItems: readonly { id: string; line: string }[],
    ): string => {
      const parts: string[] = [];
      if (pItems.length > 0) {
        parts.push([profileHeader, ...pItems.map((x) => x.line)].join('\n'));
      }
      if (rItems.length > 0) {
        parts.push([recentHeader, ...rItems.map((x) => x.line)].join('\n'));
      }
      if (mItems.length > 0) {
        parts.push([matchedHeader, ...mItems.map((x) => x.line)].join('\n'));
      }
      return parts.join('\n\n');
    };

    const fullBlock = buildBlock(profileLines, recentLines, matchedLines);
    memoryBefore = units(fullBlock);

    const keptP = [...profileLines];
    const keptR = [...recentLines];
    const keptM = [...matchedLines];

    let rendered = fullBlock;
    // 先裁按需检索尾部 → 再裁近期余温尾部 → 最后才裁动态画像尾部
    while (rendered !== '' && units(rendered) > remaining) {
      memoryTruncated = true;
      if (keptM.length > 0) {
        keptM.pop();
      } else if (keptR.length > 0) {
        keptR.pop();
      } else if (keptP.length > 0) {
        keptP.pop();
      } else {
        break;
      }
      rendered = buildBlock(keptP, keptR, keptM);
    }

    if (rendered !== '') {
      remaining -= units(rendered);
      memoryAfter = units(rendered);
      memoryMessageBlocks = [rendered];
      retainedMemoryIds = [
        ...keptP.map((x) => x.id),
        ...keptR.map((x) => x.id),
        ...keptM.map((x) => x.id),
      ];
    }
  } else {
    // 兼容路径：直接传 facts 数组（既有测试与未启用 recall 的调用方）
    memoryBefore = input.facts.reduce((sum, f) => sum + units(f.content), 0);
    const keptFacts: MemoryFactView[] = [];
    for (const fact of input.facts) {
      const cost = units(fact.content);
      if (cost > remaining) break;
      remaining -= cost;
      keptFacts.push(fact);
    }
    memoryAfter = keptFacts.reduce((sum, f) => sum + units(f.content), 0);
    memoryTruncated = keptFacts.length !== input.facts.length;
    retainedMemoryIds = keptFacts.map((f) => f.factId);
    memoryMessageBlocks = keptFacts.map((f) => f.content);
  }

  // recent：较早的完整对话先丢，保留最近的。
  //
  // 数组是「最新在前」（readRecent 按 created_at_ms DESC 取），所以从下标 0 往后
  // 装就是由新到旧。装不下时只跳过这一条，继续试更早的短轮次 —— 不能用 break：
  // 最新一轮可能很长（例如用户贴了一大段日志），一 break 就把整段近期对话丢光，
  // 表现为「刚才说的全忘了」，比丢旧信息严重得多。
  const recentBefore = input.recentTurns.reduce((sum, t) => sum + units(t.content), 0);
  const recentNewestFirst: RecentTurn[] = [];
  for (const turn of input.recentTurns) {
    const cost = units(turn.content);
    if (cost > remaining) continue;
    remaining -= cost;
    recentNewestFirst.push(turn);
  }
  // 组装进提示词时按时间正序，保证对话读起来是「先问后答」。
  const keptRecent = recentNewestFirst.reverse();
  const recentAfter = keptRecent.reduce((sum, t) => sum + units(t.content), 0);

  // 每段单独成消息，每项新建对象
  const messages: { role: 'system' | 'user' | 'assistant'; content: string }[] = [];
  for (const name of input.assemblyOrder) {
    switch (name) {
      case 'system':
        messages.push({ role: 'system', content: systemText });
        break;
      case 'identity':
        messages.push({ role: 'system', content: `## IDENTITY.md\n${identityText}` });
        break;
      case 'speechStyle':
        messages.push({ role: 'system', content: `## SPEECH_STYLE.md\n${speechText}` });
        break;
      case 'conduct':
        messages.push({ role: 'system', content: `## CONDUCT.md\n${conductText}` });
        break;
      case 'relationships':
        messages.push({ role: 'system', content: `## RELATIONSHIPS.md\n${relationshipsText}` });
        break;
      case 'environment':
        if (envAfter !== '') {
          messages.push({ role: 'system', content: `## environment\n${envAfter}` });
        }
        break;
      case 'memory':
        for (const block of memoryMessageBlocks) {
          messages.push({ role: 'system', content: `## memory\n${block}` });
        }
        break;
      case 'recent':
        for (const turn of keptRecent) {
          // 用户轮次原样；assistant 轮次按当前回合的协议形态回放。
          //
          // 只改 assistant：用户说的话本来就是自然语言，
          // 把它也包成 JSON 会让模型以为「人也在用 JSON 对话」。
          const content =
            turn.role === 'assistant'
              ? replayAssistant(turn.content, replayFormat, turn.turnKind)
              : turn.content;
          messages.push({ role: turn.role, content });
        }
        break;
      default:
        break;
    }
  }
  messages.push({ role: 'user', content: triggerText });

  const segments: SegmentMeter[] = [
    { name: 'system', beforeUnits: units(systemText), afterUnits: units(systemText), truncated: false, retainedEnvelopeIds: [] },
    { name: 'identity', beforeUnits: units(identityText), afterUnits: units(identityText), truncated: false, retainedEnvelopeIds: [] },
    { name: 'speechStyle', beforeUnits: units(speechText), afterUnits: units(speechText), truncated: false, retainedEnvelopeIds: [] },
    { name: 'conduct', beforeUnits: units(conductText), afterUnits: units(conductText), truncated: false, retainedEnvelopeIds: [] },
    { name: 'relationships', beforeUnits: units(relationshipsText), afterUnits: units(relationshipsText), truncated: false, retainedEnvelopeIds: [] },
    {
      name: 'environment',
      beforeUnits: envBefore,
      afterUnits: units(envAfter),
      truncated: envTruncated,
      retainedEnvelopeIds: [],
    },
    {
      name: 'memory',
      beforeUnits: memoryBefore,
      afterUnits: memoryAfter,
      truncated: memoryTruncated,
      retainedEnvelopeIds: retainedMemoryIds,
    },
    {
      name: 'recent',
      beforeUnits: recentBefore,
      afterUnits: recentAfter,
      truncated: keptRecent.length !== input.recentTurns.length,
      retainedEnvelopeIds: keptRecent.map((t) => t.turnId),
    },
  ];

  const totalUnits = messages.reduce((sum, m) => sum + units(m.content), 0);

  return Object.freeze({
    messages: Object.freeze(messages.map((m) => Object.freeze({ ...m }))),
    segments: Object.freeze(segments.map((s) => Object.freeze({ ...s }))),
    totalUnits,
    maxInputTokens: budget,
  });
}

function renderTrigger(trigger: TriggerEnvelope): string {
  return `[event:${trigger.eventId}] ${trigger.label}\n${trigger.content}`;
}

export function units(text: string): number {
  return estimateApproxTokens(text);
}

function profileCategoryLabel(
  category: MemoryProfileView['category'],
): string {
  switch (category) {
    case 'preference':
      return '偏好';
    case 'play_style':
      return '游玩风格';
    case 'schedule':
      return '作息';
    case 'taboo':
      return '雷点';
    case 'relationship':
      return '关系';
  }
}

function trustKindLabel(trustKind: string): string {
  switch (trustKind) {
    case 'user_statement':
      return '用户说过';
    case 'self_observation':
      return '自身观察';
    case 'peer_statement':
      return '同伴说过';
    default:
      return '记录';
  }
}

function formatRelativeTime(createdAtMs: number, nowMs: number): string {
  const diffMs = Math.max(0, nowMs - createdAtMs);
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 60) return `${Math.max(1, mins)}分钟前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}小时前`;
  const days = Math.floor(hours / 24);
  return `${days}天前`;
}

function formatEpisodeLine(
  ep: MemoryEpisodeView,
  nowMs: number,
  isMatched: boolean,
): string {
  const scene = ep.gameId !== null && ep.gameId !== '' ? ep.gameId : '日常';
  const rel = formatRelativeTime(ep.createdAtMs, nowMs);
  const tag = isMatched ? `${scene} 共同回忆 · ${rel}` : `${scene} · ${rel}`;
  const emotion =
    ep.emotionTag !== null && ep.emotionTag.trim() !== ''
      ? `（${ep.emotionTag.trim()}）`
      : '';
  return `- [${tag}] ${ep.summary}${emotion}`;
}
