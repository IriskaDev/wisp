/**
 * L1 Bounded Append-Only Play Session Window & 2-Tier Compaction.
 *
 * Maintains a replayable, prefix-immutable conversation window across consecutive
 * autonomous / external in-world play turns (`loopKind === 'main' && inWorldSession`):
 *   - Turn 0 locks `prefixMessages` (system + persona + static sections + initial context)
 *     and starts accumulating actual `stepMessages` (`assistant(toolCalls)` + `tool` + final text).
 *   - Turn N>=1 reuses `[...prefixMessages, ...historyMessages]` byte-identically and appends a
 *     single delta `user` message carrying only changed dynamic providers, unseen memory snippets,
 *     new deferred notes, and the current trigger envelope.
 *   - Tier 1 (model-free): `prunePlayWindowToolResults` trims oversized historical `tool` outputs
 *     before the protected tail (`retainRecentTurnsForPrune`), never touching the prefix.
 *   - Tier 2 (compaction checkpoint): when turn count, duration, or token count hits its hard cap,
 *     replays `[...prefixMessages, ...historyMessages, PLAY_COMPACTION_INSTRUCTION]` with identical
 *     `tools` (so the compaction call itself hits KV-Cache) and seeds the next window with
 *     `<compacted-summary>`.
 */

import type { LlmContentPart, LlmMessage, ToolSchema, TriggerEnvelope } from '@wisp/plugin-api';
import { llmContentToPlainText } from '@wisp/plugin-api';
import {
  estimateMessagesTokens,
  estimateTokens,
  renderTriggerMessage,
} from './prompt-assembler.js';

export interface PlaySessionWindowConfig {
  readonly enabled?: boolean;
  readonly maxTurns?: number;
  readonly maxDurationMs?: number;
  readonly softPruneTokens?: number | null;
  readonly hardCompactTokens?: number;
  readonly retainRecentTurnsForPrune?: number;
  readonly pruneToolResultThresholdChars?: number;
  readonly pruneHeadChars?: number;
  readonly pruneTailChars?: number;
}

export interface ResolvedPlaySessionWindowConfig {
  readonly enabled: boolean;
  readonly maxTurns: number;
  readonly maxDurationMs: number;
  readonly softPruneTokens: number | null;
  readonly hardCompactTokens: number;
  readonly retainRecentTurnsForPrune: number;
  readonly pruneToolResultThresholdChars: number;
  readonly pruneHeadChars: number;
  readonly pruneTailChars: number;
}

export const DEFAULT_PLAY_SESSION_WINDOW_CONFIG: ResolvedPlaySessionWindowConfig = {
  enabled: false,
  maxTurns: 50,
  maxDurationMs: 25 * 60_000,
  softPruneTokens: null,
  hardCompactTokens: 80_000,
  retainRecentTurnsForPrune: 2,
  pruneToolResultThresholdChars: 1_200,
  pruneHeadChars: 400,
  pruneTailChars: 400,
};

export function resolvePlaySessionWindowConfig(
  opt?: PlaySessionWindowConfig | boolean,
): ResolvedPlaySessionWindowConfig {
  if (opt === undefined || opt === false) {
    return { ...DEFAULT_PLAY_SESSION_WINDOW_CONFIG, enabled: false };
  }
  if (opt === true) {
    return { ...DEFAULT_PLAY_SESSION_WINDOW_CONFIG, enabled: true };
  }
  const positiveInt = (v: number | undefined, fallback: number, min = 1): number =>
    typeof v === 'number' && Number.isFinite(v) && v >= min ? Math.trunc(v) : fallback;
  const nonNegInt = (v: number | undefined, fallback: number): number =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : fallback;

  const softPruneTokens =
    opt.softPruneTokens === null || opt.softPruneTokens === 0
      ? null
      : opt.softPruneTokens === undefined
        ? DEFAULT_PLAY_SESSION_WINDOW_CONFIG.softPruneTokens
        : typeof opt.softPruneTokens === 'number' &&
            Number.isFinite(opt.softPruneTokens) &&
            opt.softPruneTokens > 0
          ? Math.max(512, Math.trunc(opt.softPruneTokens))
          : null;

  return {
    enabled: opt.enabled !== false,
    maxTurns: positiveInt(opt.maxTurns, DEFAULT_PLAY_SESSION_WINDOW_CONFIG.maxTurns),
    maxDurationMs: positiveInt(opt.maxDurationMs, DEFAULT_PLAY_SESSION_WINDOW_CONFIG.maxDurationMs),
    softPruneTokens,
    hardCompactTokens: positiveInt(
      opt.hardCompactTokens,
      DEFAULT_PLAY_SESSION_WINDOW_CONFIG.hardCompactTokens,
      1_024,
    ),
    retainRecentTurnsForPrune: nonNegInt(
      opt.retainRecentTurnsForPrune,
      DEFAULT_PLAY_SESSION_WINDOW_CONFIG.retainRecentTurnsForPrune,
    ),
    pruneToolResultThresholdChars: positiveInt(
      opt.pruneToolResultThresholdChars,
      DEFAULT_PLAY_SESSION_WINDOW_CONFIG.pruneToolResultThresholdChars,
      64,
    ),
    pruneHeadChars: nonNegInt(opt.pruneHeadChars, DEFAULT_PLAY_SESSION_WINDOW_CONFIG.pruneHeadChars),
    pruneTailChars: nonNegInt(opt.pruneTailChars, DEFAULT_PLAY_SESSION_WINDOW_CONFIG.pruneTailChars),
  };
}

export interface PlaySessionWindowKey {
  readonly sessionKey: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly personaFingerprint: string;
  readonly controlEpoch: number;
  readonly systemContent: string;
  readonly toolsFingerprint: string;
}

export interface PlaySessionTurnSpan {
  readonly startIdx: number;
  readonly endIdx: number;
  readonly turnId: string;
  readonly committedAtMs: number;
}

export interface PlayDynamicProviderSnapshot {
  readonly key: string;
  readonly name: string;
  readonly label: string;
  readonly text: string;
}

export interface PlaySessionWindowState {
  readonly entityId: string;
  readonly loopId: string;
  readonly key: PlaySessionWindowKey;
  readonly startedAtMs: number;
  readonly prefixMessages: readonly LlmMessage[];
  readonly historyMessages: LlmMessage[];
  readonly turnSpans: PlaySessionTurnSpan[];
  lastDynamicMap: Map<string, PlayDynamicProviderSnapshot>;
  readonly seenMemorySnippets: Set<string>;
  lastKnownInputTokens: number;
  prunedCount: number;
  compactionCount: number;
}

export interface PendingPlayCheckpoint {
  readonly sessionKey: string;
  readonly summary: string;
  readonly createdAtMs: number;
}

export function buildPlaySessionToolsFingerprint(tools: readonly ToolSchema[]): string {
  const canonical = [...tools]
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((t) => [t.name, t.description, t.parameters, t.deferLoading === true]);
  return JSON.stringify(canonical);
}

export function isPlaySessionWindowCompatible(
  win: PlaySessionWindowState,
  key: PlaySessionWindowKey,
): boolean {
  const k = win.key;
  return (
    k.sessionKey === key.sessionKey &&
    k.providerId === key.providerId &&
    k.modelId === key.modelId &&
    k.personaFingerprint === key.personaFingerprint &&
    k.controlEpoch === key.controlEpoch &&
    k.systemContent === key.systemContent &&
    k.toolsFingerprint === key.toolsFingerprint
  );
}

function stripImagesFromParts(parts: readonly LlmContentPart[]): string {
  const texts: string[] = [];
  for (const part of parts) {
    if (part.type === 'text') {
      if (part.text !== '') texts.push(part.text);
    } else {
      texts.push('[历史视觉截图已归档]');
    }
  }
  return texts.join('\n');
}

/**
 * Normalize one committed turn's `stepMessages` (+ optional trailing assistant text)
 * for durable Append-Only replay:
 *   - replaces ephemeral `image` parts with a plain text archive note so base64 payloads never
 *     accumulate in long-lived session history;
 *   - drops any dangling trailing `assistant(toolCalls)` (and partial `tool` replies) if a step
 *     ended mid-tool-group before all `toolCallId`s received matching `tool` messages.
 */
export function sanitizeTurnMessagesForWindow(messages: readonly LlmMessage[]): LlmMessage[] {
  const out: LlmMessage[] = messages.map((msg) => {
    if (msg.role === 'user' && Array.isArray(msg.content)) {
      return { role: 'user', content: stripImagesFromParts(msg.content) };
    }
    return msg;
  });

  // Walk forwards tracking open toolCallIds so trailing unanswered groups are cleanly dropped.
  let i = 0;
  while (i < out.length) {
    const msg = out[i]!;
    if (msg.role === 'assistant' && msg.toolCalls !== undefined && msg.toolCalls.length > 0) {
      const expected = new Set(msg.toolCalls.map((tc) => tc.callId));
      let j = i + 1;
      while (j < out.length && out[j]!.role === 'tool') {
        expected.delete((out[j]! as Extract<LlmMessage, { role: 'tool' }>).toolCallId);
        j += 1;
      }
      if (expected.size > 0) {
        out.splice(i);
        break;
      }
      i = j;
    } else {
      i += 1;
    }
  }

  return out;
}

function extractBulletKey(line: string): string | null {
  if (line.startsWith('- #')) return null;
  const match = line.match(/^- ([^：:\n]{1,36})[：:]/);
  return match !== null ? match[1]!.trim() : null;
}

/**
 * Computes a compact line-level incremental update between consecutive snapshots of the
 * same dynamic context provider inside a bounded Play Session Window.
 *
 * Keeps unchanged lines omitted (since they already appear earlier in the immutable window),
 * emits newly added/changed lines verbatim, and emits `（已无/已清除）` markers only for
 * disappearing keyed `- Key：...` bullets (excluding numbered `- #N ...` action log rows).
 */
export function diffDynamicProviderText(prevText: string, nextText: string): string | null {
  if (prevText === nextText) return null;
  const prevLines = prevText
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.trim() !== '');
  const nextLines = nextText
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.trim() !== '');
  if (nextText.length < 300 || prevLines.length < 4 || nextLines.length < 4) {
    return nextText;
  }

  const prevLineSet = new Set(prevLines);
  const nextKeySet = new Set<string>();
  for (const line of nextLines) {
    const key = extractBulletKey(line);
    if (key !== null) nextKeySet.add(key);
  }

  const prevKeys: string[] = [];
  const seenPrevKeys = new Set<string>();
  for (const line of prevLines) {
    const key = extractBulletKey(line);
    if (key !== null && !seenPrevKeys.has(key)) {
      seenPrevKeys.add(key);
      prevKeys.push(key);
    }
  }

  const outLines: string[] = [];
  for (const line of nextLines) {
    if (!prevLineSet.has(line)) {
      outLines.push(line);
    }
  }
  for (const key of prevKeys) {
    if (!nextKeySet.has(key)) {
      outLines.push(`- ${key}：（已无/已清除）`);
    }
  }
  const hadStreak = prevLines.some((line) => line.startsWith('[连续失败熔断记录]'));
  const hasStreak = nextLines.some((line) => line.startsWith('[连续失败熔断记录]'));
  if (hadStreak && !hasStreak) {
    outLines.push('[连续失败熔断记录]（已清除）');
  }

  if (outLines.length === 0) return null;
  const compact = `（增量更新；未列出条目与上文一致）\n${outLines.join('\n')}`;
  return compact.length >= nextText.length * 0.85 ? nextText : compact;
}

export function buildPlayTurnDeltaMessage(input: {
  readonly dynamicDeltaText: string;
  readonly memorySnippets: readonly string[];
  readonly seenMemorySnippets: ReadonlySet<string>;
  readonly deferredNotes: readonly string[];
  readonly trigger: TriggerEnvelope;
}): {
  readonly message: Extract<LlmMessage, { readonly role: 'user' }>;
  readonly newMemorySnippets: readonly string[];
} {
  const unseen = input.memorySnippets.filter(
    (s) => s.trim() !== '' && !input.seenMemorySnippets.has(s),
  );
  const isProfileSnippet = (s: string): boolean => s.trimStart().startsWith('[画像/偏好]');
  const allowNonProfile =
    input.trigger.sourceKind === 'external' &&
    input.trigger.meta['isHumanPlayerTrigger'] === true;
  const profileSnippets = unseen.filter(isProfileSnippet);
  const nonProfileSnippets = allowNonProfile
    ? unseen.filter((s) => !isProfileSnippet(s)).slice(0, 2)
    : [];
  const newMemorySnippets = [...profileSnippets, ...nonProfileSnippets];
  const parts: string[] = [];
  if (input.dynamicDeltaText.trim() !== '') {
    parts.push(`[dynamic_context_delta]\n${input.dynamicDeltaText.trim()}`);
  }
  if (newMemorySnippets.length > 0) {
    parts.push(`[memory_context_delta]\n${newMemorySnippets.join('\n\n')}`);
  }
  if (input.deferredNotes.length > 0) {
    const formatted = input.deferredNotes
      .map((n) => n.trim())
      .filter((n) => n !== '')
      .map((n) => `- ${n}`)
      .join('\n');
    if (formatted !== '') {
      parts.push(`[deferred_notes]\n${formatted}`);
    }
  }
  parts.push(renderTriggerMessage(input.trigger));
  return {
    message: { role: 'user', content: parts.join('\n\n') },
    newMemorySnippets,
  };
}

export function prunePlayWindowToolResults(
  win: PlaySessionWindowState,
  config: ResolvedPlaySessionWindowConfig,
): { readonly prunedEntries: number; readonly charsRemoved: number } {
  if (win.turnSpans.length <= config.retainRecentTurnsForPrune) {
    return { prunedEntries: 0, charsRemoved: 0 };
  }
  const protectedStartIdx =
    config.retainRecentTurnsForPrune === 0
      ? win.historyMessages.length
      : (win.turnSpans[win.turnSpans.length - config.retainRecentTurnsForPrune]?.startIdx ?? 0);

  let prunedEntries = 0;
  let charsRemoved = 0;

  for (let i = 0; i < protectedStartIdx && i < win.historyMessages.length; i += 1) {
    const msg = win.historyMessages[i];
    if (msg === undefined || msg.role !== 'tool') continue;
    const points = Array.from(msg.content);
    if (points.length <= config.pruneToolResultThresholdChars) continue;

    const head = points.slice(0, config.pruneHeadChars).join('');
    const tail = config.pruneTailChars > 0 ? points.slice(points.length - config.pruneTailChars).join('') : '';
    const omitted = points.length - config.pruneHeadChars - config.pruneTailChars;
    if (omitted <= 0) continue;

    const replacement = `${head}\n[... 较早工具输出已按上下文预算裁剪（省略 ${omitted} 字符） ...]\n${tail}`;
    const replacementLen = Array.from(replacement).length;
    if (replacementLen >= points.length) continue;

    win.historyMessages[i] = {
      ...msg,
      content: replacement,
    };
    prunedEntries += 1;
    charsRemoved += points.length - replacementLen;
  }

  if (prunedEntries > 0) {
    win.prunedCount += prunedEntries;
  }
  return { prunedEntries, charsRemoved };
}

export type PlayWindowPressureReason = 'max-turns' | 'max-duration' | 'hard-tokens' | 'soft-tokens' | null;

export interface PlayWindowPressureDecision {
  readonly action: 'append' | 'prune' | 'compact';
  readonly estimatedTokens: number;
  readonly reason: PlayWindowPressureReason;
}

export function evaluatePlayWindowPressure(
  win: PlaySessionWindowState,
  toolsTokens: number,
  budgetTokens: number,
  nowMs: number,
  config: ResolvedPlaySessionWindowConfig,
): PlayWindowPressureDecision {
  const effectiveHard = Math.min(
    config.hardCompactTokens,
    Math.max(4_096, Math.floor(budgetTokens * 0.75)),
  );

  const measuredTokens =
    estimateMessagesTokens(win.prefixMessages) +
    estimateMessagesTokens(win.historyMessages) +
    toolsTokens;
  const estimatedTokens = Math.max(win.lastKnownInputTokens, measuredTokens);

  if (win.turnSpans.length >= config.maxTurns) {
    return { action: 'compact', estimatedTokens, reason: 'max-turns' };
  }
  if (nowMs - win.startedAtMs >= config.maxDurationMs) {
    return { action: 'compact', estimatedTokens, reason: 'max-duration' };
  }
  if (estimatedTokens >= effectiveHard) {
    return { action: 'compact', estimatedTokens, reason: 'hard-tokens' };
  }
  if (config.softPruneTokens !== null) {
    const effectiveSoft = Math.min(
      config.softPruneTokens,
      Math.max(2_048, Math.floor(effectiveHard * 0.72)),
    );
    if (estimatedTokens >= effectiveSoft) {
      return { action: 'prune', estimatedTokens, reason: 'soft-tokens' };
    }
  }
  return { action: 'append', estimatedTokens, reason: null };
}

export const SUMMARY_OPEN_TAG = '<compacted-summary>';
export const SUMMARY_CLOSE_TAG = '</compacted-summary>';

export const PLAY_COMPACTION_INSTRUCTION = [
  '当前游玩窗口已达到压缩边界。请将以上游玩历史浓缩成一份结构化检查点，以便下一窗口无缝衔接继续游玩、不丢失关键现场事实。',
  '',
  '请严格按以下 Markdown 小节顺序输出（无内容的小节写 `（无）`，不要省略小节，也不要调用任何工具）：',
  '',
  '## 当前目标与玩家约定',
  '- [主人交待的目标、限制条件（例如别挖铜、跟紧谁、谁负责火把）与自身进度]',
  '',
  '## 关键地点、设施与坐标',
  '- [已发现或提及的精确坐标、箱子/熔炉/矿道/庇护所/地形方位]',
  '',
  '## 刚刚完成的行动与工具发现',
  '- [重要行动结果、刚查过的视野/背包/笔记关键事实]',
  '',
  '## 当前状态与未完成事项',
  '- [仍在跑的行为、低耐久工具、资源缺口或待处理的阻塞]',
  '',
  '## 同伴协作与待办下一步',
  '- [同伴当前位置/分工以及紧接着最该做的一步]',
  '',
  '规则：',
  `- 若上方已包含 ${SUMMARY_OPEN_TAG} 块，请将仍然有效的信息与后续新进展合并为一份统一检查点，剔除已过期事实。`,
  '- 仅输出检查点正文，不要提及“压缩/总结”本身，不要调用任何工具。',
].join('\n');

export function formatCheckpointUserMessage(summary: string): LlmMessage {
  const cleaned = summary.trim();
  const wrapped =
    cleaned.includes(SUMMARY_OPEN_TAG) && cleaned.includes(SUMMARY_CLOSE_TAG)
      ? cleaned
      : `${SUMMARY_OPEN_TAG}\n${cleaned}\n${SUMMARY_CLOSE_TAG}`;
  return {
    role: 'user',
    content: [
      '[游玩阶段检查点（承接上一窗口，已做上下文压缩；直接基于以下既定事实继续行动，勿重复提及此检查点）]',
      wrapped,
    ].join('\n\n'),
  };
}

export function buildFallbackCheckpointSummary(win: PlaySessionWindowState): string {
  const spans = win.turnSpans.slice(-4);
  if (spans.length === 0) {
    return [
      '## 当前目标与玩家约定',
      '- （沿用当前 play-goal 与世界笔记）',
      '',
      '## 关键地点、设施与坐标',
      '- （无）',
      '',
      '## 刚刚完成的行动与工具发现',
      '- （无）',
      '',
      '## 当前状态与未完成事项',
      '- （上一窗口到达边界已自动重置，请按当前世界视野继续）',
      '',
      '## 同伴协作与待办下一步',
      '- （结合当前动态上下文继续当前工作）',
    ].join('\n');
  }

  const lines: string[] = [];
  for (const span of spans) {
    const slice = win.historyMessages.slice(span.startIdx, span.endIdx);
    const snippets: string[] = [];
    for (const msg of slice) {
      if (msg.role === 'user') {
        const plain = llmContentToPlainText(msg.content).replace(/\s+/g, ' ').trim();
        if (plain !== '') snippets.push(`事件/变化: ${plain.slice(-140)}`);
      } else if (msg.role === 'assistant') {
        const toolNames = msg.toolCalls?.map((t) => t.name).join(',') ?? '';
        const text = msg.content.replace(/\s+/g, ' ').trim();
        if (toolNames !== '' || text !== '') {
          snippets.push(
            `行动${toolNames !== '' ? `[${toolNames}]` : ''}: ${text.slice(0, 120) || '(调用工具)'}`,
          );
        }
      }
    }
    if (snippets.length > 0) {
      lines.push(`- ${snippets.join(' | ')}`);
    }
  }

  return [
    '## 当前目标与玩家约定',
    '- （参见实时 play-goal 与世界板）',
    '',
    '## 关键地点、设施与坐标',
    '- （参见近期行动与工具发现）',
    '',
    '## 刚刚完成的行动与工具发现',
    ...(lines.length > 0 ? lines : ['- （无）']),
    '',
    '## 当前状态与未完成事项',
    '- （已压缩重置窗口，避免超长上下文拖慢或失效）',
    '',
    '## 同伴协作与待办下一步',
    '- （紧接着最近进展继续执行）',
  ].join('\n');
}
