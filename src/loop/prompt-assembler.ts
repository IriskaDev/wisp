/**
 * L1 KV-Cache-Safe Prompt Assembler (`assembleLoopPrompt`).
 *
 * Design invariants:
 *   1. KV-Cache Prefix Stability:
 *      - `messages[0]` is the ONLY `role: 'system'` message in the output.
 *      - `messages[0]` contains ONLY:
 *          (a) Minimal kernel safety boundaries (persona read-only + no memory
 *              fabrication; ZERO JSON output format constraint, ZERO legacy
 *              turn-protocol wrappers)
 *          (b) Persona 4 files (`IDENTITY.md`, `SPEECH_STYLE.md`, `SAFETY.md`,
 *              `RELATIONSHIPS.md`) when `includePersona !== false`
 *          (c) Static plugin `sections` sorted deterministically by `order ASC`
 *      - Dynamic contexts, memory snippets, recent turns, and deferred notes
 *        NEVER enter `messages[0]` and NEVER use `role: 'system'`, ensuring
 *        high-frequency dynamic changes never invalidate OpenAI or Anthropic
 *        server-side KV caches.
 *   2. Protected Budget Discipline (`S5`):
 *      - Kernel safety boundaries + persona 4 files (if included) + current
 *        trigger envelope message are strictly protected and never trimmed.
 *      - If protected segments alone exceed `budgetTokens`, throws
 *        `WispError('CONTEXT_BUDGET_FAILURE', ...)` immediately before any
 *        scheduler/LLM invocation.
 *   3. Budget-Aware Assembly Order after `messages[0]`:
 *      1. Recent chat history (`recentTurns`, when `includeRecentChat !== false`):
 *         select newest-to-oldest, skip oversized single turns without stopping
 *         earlier fitting turns, then emit in strict chronological
 *         (oldest-to-newest) order inside a single read-only
 *         `[recent_dialogue]` `role: 'user'` block (never bare `role: 'assistant'`).
 *      2. Memory snippets (`memorySnippets`): compact tagged context block
 *         trimmed item-by-item to fit remaining budget.
 *      3. Dynamic plugin contexts (`dynamicContexts`) & `deferredNotes`:
 *         rendered AFTER `recentTurns` and BEFORE the final trigger `user`
 *         message, trimmed item-by-item to fit remaining budget.
 *      4. Final trigger envelope (`role: 'user'`): always preserved at tail.
 */

import type {
  EntityScope,
  LlmMessage,
  PersonaSnapshot,
  PromptAssemblyState,
  PromptContextProvider,
  PromptDynamicEntry,
  PromptRecentTurn,
  PromptSection,
  TriggerEnvelope,
} from '@wisp/plugin-api';

import { WispError } from '../kernel/errors.js';
import {
  APPROX_TOKEN_METER,
  estimateApproxTokens,
  truncateToApproxTokens,
} from '../kernel/token-meter.js';
import {
  normalizePersonaText,
  SYSTEM_BOUNDARIES_TEMPLATE,
  type PersonaFileName,
} from '../persona/index.js';
import type { SegmentMeter, SegmentName } from '../scheduler/prompt.js';

const DEFAULT_SEGMENT_ORDER: readonly SegmentName[] = [
  'system',
  'identity',
  'speechStyle',
  'conduct',
  'relationships',
  'environment',
  'memory',
  'recent',
];

/** Token/size meter matching `src/kernel/token-meter.ts` (`approx-token-v1`). */
export const PROMPT_METER = APPROX_TOKEN_METER;
export const MIN_RECENT_FLOOR_TURNS = 4;
export const MAX_RECENT_EXTERNAL_TURNS = 24;
export const RECENT_EXTERNAL_DIALOGUE_MAX_TOKENS = 1500;

/** Minimal kernel safety boundaries for foreground/persona-enabled loops. */
export const KERNEL_SAFETY_BOUNDARIES = SYSTEM_BOUNDARIES_TEMPLATE;

/** Minimal kernel safety boundaries for background loops with `includePersona: false`. */
export const BACKGROUND_SAFETY_BOUNDARIES = [
  '你是 wisp 内核中的一个 AI 实体（后台任务循环）。',
  '',
  '边界规则（必须遵守）：',
  '1. 人格资料（IDENTITY.md、SAFETY.md、SPEECH_STYLE.md、RELATIONSHIPS.md）在本次运行期是只读的，你没有任何写回它们的通道。',
  '2. 缺失的记忆、事实或历史不得编造。',
].join('\n');

const MEMORY_CONTEXT_HEADER = '[memory_context]\n';
const DYNAMIC_CONTEXT_HEADER = '[dynamic_context]\n';
const DEFERRED_NOTES_HEADER = '[deferred_notes]\n';
const RECENT_DIALOGUE_HEADER =
  '[recent_dialogue]\n[近期桌面私聊记录（仅供背景参考；对外发言必须调用渠道工具，普通文本仅作内部思考）]\n';
const RECENT_PLAY_DIALOGUE_HEADER =
  '[recent_play_dialogue]\n[近期游戏内互动对话记录（仅作本场游戏内上下文参考；严禁与桌面私聊混淆）]\n';

/** 仅对真实历元时间戳（>= 2000-01-01T00:00:00Z）输出人类可读本地时间，避免测试虚构小序号误印 1970。 */
const MIN_WALL_CLOCK_EPOCH_MS = 946_684_800_000;
const WEEKDAY_ZH = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const;

/**
 * 将真实历元毫秒时间戳格式化为紧凑、不可变的本地时间串（`YYYY-MM-DD 周X HH:MM`）。
 *
 * 为什么用绝对本地时间而非相对时间（如「5分钟前」）：
 *   1. 对话历史里每条过往消息的时间前缀一经写入就永久不变，不破坏 `[recent_dialogue]` 的 KV-Cache 前缀复用；
 *   2. 角色同时能直接感知年月日、星期几、早晚时段与相邻消息之间的真实时间跨度。
 */
export function formatPromptLocalTime(createdAtMs: number | undefined): string {
  if (
    typeof createdAtMs !== 'number' ||
    !Number.isFinite(createdAtMs) ||
    createdAtMs < MIN_WALL_CLOCK_EPOCH_MS
  ) {
    return '';
  }
  const d = new Date(createdAtMs);
  if (Number.isNaN(d.getTime())) return '';
  const yyyy = String(d.getFullYear());
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const weekday = WEEKDAY_ZH[d.getDay()] ?? '';
  const hh = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd} ${weekday} ${hh}:${min}`;
}

/**
 * 历史对话行使用的紧凑不可变本地时间（同年 `MM-DD HH:MM`，跨年补齐 `YYYY-MM-DD HH:MM`），
 * 配合当前触发封套上的完整 `YYYY-MM-DD 周X HH:MM` 锚点，兼顾清晰时间感、低 token 占用与 KV-Cache 稳定性。
 */
export function formatPromptTurnTime(
  createdAtMs: number | undefined,
  referenceYear?: number,
): string {
  if (
    typeof createdAtMs !== 'number' ||
    !Number.isFinite(createdAtMs) ||
    createdAtMs < MIN_WALL_CLOCK_EPOCH_MS
  ) {
    return '';
  }
  const d = new Date(createdAtMs);
  if (Number.isNaN(d.getTime())) return '';
  const year = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  if (referenceYear !== undefined && year === referenceYear) {
    return `${mm}-${dd} ${hh}:${min}`;
  }
  return `${String(year)}-${mm}-${dd} ${hh}:${min}`;
}

function formatRecentTurnLine(
  role: 'user' | 'assistant',
  normalizedContent: string,
  createdAtMs?: number,
  referenceYear?: number,
): string {
  const safeBody = normalizedContent
    .replace(/[\u0085\u2028\u2029]/g, '\n')
    .replace(/\n/g, '\n  ');
  const timeText = formatPromptTurnTime(createdAtMs, referenceYear);
  const timePrefix = timeText !== '' ? `[${timeText}] ` : '';
  return role === 'assistant'
    ? `${timePrefix}- 我（ui_say）：${safeBody}`
    : `${timePrefix}- 用户：${safeBody}`;
}

function formatRecentExternalTurnLine(
  role: 'user' | 'assistant',
  normalizedContent: string,
  speaker?: string,
  createdAtMs?: number,
  referenceYear?: number,
): string {
  const safeBody = normalizedContent
    .replace(/[\u0085\u2028\u2029]/g, '\n')
    .replace(/\n/g, '\n  ');
  const safeSpeaker =
    typeof speaker === 'string'
      ? speaker.replace(/[\r\n\u0085\u2028\u2029]/g, ' ').trim()
      : '';
  const timeText = formatPromptTurnTime(createdAtMs, referenceYear);
  const timePrefix = timeText !== '' ? `[${timeText}] ` : '';
  if (role === 'assistant') {
    return safeSpeaker !== ''
      ? `${timePrefix}- ${safeSpeaker}：${safeBody}`
      : `${timePrefix}- 我（游戏内）：${safeBody}`;
  }
  if (safeSpeaker !== '') {
    if (
      safeBody.startsWith(`${safeSpeaker}:`) ||
      safeBody.startsWith(`${safeSpeaker}：`) ||
      safeBody.startsWith(`[${safeSpeaker}]`)
    ) {
      return `${timePrefix}- ${safeBody}`;
    }
    return `${timePrefix}- ${safeSpeaker}：${safeBody}`;
  }
  if (
    /^(?![^\s:：[\]]*\d[:：]\s*\d)[^\s:：[\]]{1,40}(?::\s+|：\s*)\S/u.test(safeBody) ||
    /^(?![^\s:：[\]]*\d[:：]\s*\d)[^\s:：[\]]{1,40}:(?!\/)\S/u.test(safeBody) ||
    /^\[[^\]]{1,40}\]\s*\S/u.test(safeBody)
  ) {
    return `${timePrefix}- ${safeBody}`;
  }
  return `${timePrefix}- 玩家：${safeBody}`;
}

export type RecentTurnsOrder = 'auto' | 'newest-first' | 'oldest-first';

export interface RenderDynamicContextsOptions {
  /** Optional observer invoked when an individual provider throws or rejects. */
  readonly onError?: ((provider: PromptContextProvider, error: unknown) => void) | undefined;
  /** Optional mid-turn absorbed/pending triggers evaluated alongside the primary trigger. */
  readonly absorbedTriggers?: readonly TriggerEnvelope[] | undefined;
}

export interface AssembleLoopPromptInput {
  /** Persona snapshot (required when `includePersona !== false`). */
  readonly persona?: PersonaSnapshot | null | undefined;
  /** Current trigger envelope (protected; emitted as the final `user` message). */
  readonly trigger: TriggerEnvelope;
  /** Maximum total input budget in `PROMPT_METER` (`approx-token-v1`) units. */
  readonly budgetTokens: number;
  /** Static plugin sections merged into `messages[0]` sorted by `order ASC`. */
  readonly sections?: readonly PromptSection[] | undefined;
  /** Long-term memory snippets injected by memory plugins. */
  readonly memorySnippets?: readonly string[] | undefined;
  /** Recent conversation turns (newest-first by default, matching `readRecent`). */
  readonly recentTurns?: readonly PromptRecentTurn[] | undefined;
  /** Recent external/in-world dialogue turns (isolated from desktop `recentTurns`). */
  readonly recentExternalTurns?: readonly PromptRecentTurn[] | undefined;
  /** Dynamic per-turn plugin contexts rendered after recent turns and before trigger. */
  readonly dynamicContexts?: readonly PromptDynamicEntry[] | undefined;
  /** Deferred notes queued during tool execution (rendered before trigger). */
  readonly deferredNotes?: readonly string[] | undefined;
  /** Whether to include the 4 persona files in `messages[0]`. Defaults to `true`. */
  readonly includePersona?: boolean | undefined;
  /** Whether to include recent chat history. Defaults to `true`. */
  readonly includeRecentChat?: boolean | undefined;
  /** Whether to include recent external/in-world dialogue history. Defaults to `true`. */
  readonly includeRecentExternalDialogue?: boolean | undefined;
  /**
   * Input ordering of `recentTurns`:
   *   - `'auto'` (default): treats strictly ascending `createdAtMs` as oldest-first;
   *     otherwise treats input as newest-first (matching `MemoryHandle.readRecent` & V25).
   *   - `'newest-first'`: always iterate index 0 -> end as newest-to-oldest.
   *   - `'oldest-first'`: always iterate index end -> 0 as newest-to-oldest.
   */
  readonly recentTurnsOrder?: RecentTurnsOrder | undefined;
  /** Optional 8-segment reporting order for ExperimentRecorder transcripts. */
  readonly assemblyOrder?: readonly SegmentName[] | undefined;
  /** Optional diagnostic budget provenance & soft headroom fields (set by `EntityLoopRunner`). */
  readonly budgetSource?: 'entity' | 'policy' | 'override' | undefined;
  readonly entityContextWindowTokens?: number | undefined;
  readonly policyMaxInputTokens?: number | null | undefined;
  readonly toolsTokens?: number | undefined;
  readonly optionalSoftReserve?: number | undefined;
}

export interface PromptSegmentStats {
  readonly protectedTokens: number;
  readonly systemTokens: number;
  readonly staticSectionsKept: number;
  readonly staticSectionsDropped: number;
  readonly recentTurnsKept: number;
  readonly recentTurnsDropped: number;
  readonly recentExternalTurnsKept: number;
  readonly recentExternalTurnsDropped: number;
  readonly memorySnippetsKept: number;
  readonly memorySnippetsDropped: number;
  readonly dynamicContextsKept: number;
  readonly dynamicContextsDropped: number;
  readonly deferredNotesKept: number;
  readonly deferredNotesDropped: number;
  readonly triggerTokens: number;
  readonly toolsTokens: number;
  readonly optionalSoftReserve: number;
}

export interface AssembleLoopPromptResult {
  readonly messages: LlmMessage[];
  readonly totalTokens: number;
  readonly budgetTokens: number;
  readonly meter: typeof PROMPT_METER;
  readonly stats: PromptSegmentStats;
  readonly segments: readonly SegmentMeter[];
  readonly keptDynamicContexts: readonly PromptDynamicEntry[];
}

/**
 * Deterministic CJK-aware approximate token estimator matching `approx-token-v1`.
 */
export function estimateTokens(text: string): number {
  return estimateApproxTokens(text);
}

/** Sum approximate tokens across a message list (image parts billed as 1000 approx tokens). */
export function estimateMessagesTokens(messages: readonly LlmMessage[]): number {
  let total = 0;
  for (const msg of messages) {
    if (typeof msg.content === 'string') {
      total += estimateTokens(msg.content);
    } else {
      for (const part of msg.content) {
        total += part.type === 'text' ? estimateTokens(part.text) : 1000;
      }
    }
  }
  return total;
}

/**
 * 人格-enabled 循环的受保护 `messages[0]` 基础段（不含触发封套与静态插件段）。
 *
 * 抽成单一实现的原因：`assembleLoopPrompt` 的预算判定与 `entity.update` 的
 * 落盘前预检必须**逐字同源**。两处各写一遍段标题 / 分隔符，早晚会因为一次
 * 顺序调整而漂移 —— 那时预检放行的配置会在首轮对话立刻报
 * `CONTEXT_BUDGET_FAILURE`，属于最难排的「保存成功但用不了」。
 */
function buildProtectedSystemParts(
  files: Readonly<Record<PersonaFileName, string>>,
): string[] {
  return [
    KERNEL_SAFETY_BOUNDARIES,
    `## IDENTITY.md\n${normalizePersonaText(files['IDENTITY.md'])}`,
    `## SPEECH_STYLE.md\n${normalizePersonaText(files['SPEECH_STYLE.md'])}`,
    `## SAFETY.md\n${normalizePersonaText(files['SAFETY.md'])}`,
    `## RELATIONSHIPS.md\n${normalizePersonaText(files['RELATIONSHIPS.md'])}`,
  ];
}

/**
 * 触发封套的**最短下界**（字符数）。
 *
 * 运行期 `renderTriggerMessage` 产出 `[event:<uuid>] (<sourceKind>)\n<body>`：
 *   - `[event:` + 36 字符 UUID + `] (` → 46
 *   - 最短的 `sourceKind`（`peer` / `schedule` / `external` / `observation`）按 4 算
 *   - `)` + 换行 → 2
 * 合计 52 个 ASCII 字符 —— 任何回合都无法低于的封套开销。
 *
 * 为什么需要下界：运行期判据是 `baseSystemTokens + triggerTokens`。若预检只比
 * base，会出现「预检放行 → 保存成功 → 首轮立刻 CONTEXT_BUDGET_FAILURE」这种
 * 最难解释的失败。按最短封套预检是**保守但不误伤**的：真实封套只会更长，
 * 因此预检通过是必要条件。
 */
export const MIN_TRIGGER_ENVELOPE_CHARS = 52;

/**
 * 只计算「安全边界 + 四份人格 + 最短触发封套」的受保护 token **下界**，
 * 不组装消息、不抛预算错。
 *
 * 供 `EntityManager.update` 在写盘前做死锁配置预检：若这个数已经超过生效预算，
 * 那么保存后每一轮都必报 `CONTEXT_BUDGET_FAILURE`，应当在落盘前拒绝。
 *
 * 与 `assembleLoopPrompt` 的 `protectedTokens`（= `baseSystemTokens + triggerTokens`）
 * 同一套构造：基础段逐字相同（同一 `KERNEL_SAFETY_BOUNDARIES`、同一四段标题、
 * 同一 `\n\n` 连接、同一 `normalizePersonaText`），触发段换成最短下界常量。
 *
 * ⚠️ 刻意**不**预留「典型触发长度」的余量：那会让合法的小窗口配置被误拒
 * （`tests/ownership-isolation.mjs:268` 用 64 窗口刻意构造失败）。
 * 下界只拦「必然死锁」，不拦「可能紧张」。
 */
export function estimateProtectedPersonaTokens(
  files: Readonly<Record<PersonaFileName, string>>,
): number {
  const baseSystemTokens = estimateTokens(buildProtectedSystemParts(files).join('\n\n'));
  return baseSystemTokens + estimateTokens('x'.repeat(MIN_TRIGGER_ENVELOPE_CHARS));
}

/** Render a unified `TriggerEnvelope` into the final protected `user` message text. */
export function renderTriggerMessage(trigger: TriggerEnvelope): string {
  const actor =
    trigger.sourceActorId !== null && trigger.sourceActorId.trim() !== ''
      ? ` from=${trigger.sourceActorId.trim()}`
      : '';
  const timeText = formatPromptLocalTime(trigger.createdAtMs);
  const timeSuffix = timeText !== '' ? ` @ ${timeText}` : '';
  const body = normalizePersonaText(trigger.content);
  return `[event:${trigger.eventId}] (${trigger.sourceKind}${actor}${timeSuffix})\n${body}`;
}

/**
 * Safely evaluate dynamic `PromptContextProvider.render()` calls in deterministic
 * `(order ASC, originalIndex ASC)` order.
 *
 * - Skips providers that return `null`, `undefined`, or empty/whitespace text.
 * - Catches synchronous throws and async rejections per provider so a single
 *   broken plugin never aborts prompt assembly.
 */
export async function renderDynamicContexts(
  providers: readonly PromptContextProvider[],
  scope: EntityScope,
  trigger: TriggerEnvelope,
  options?: RenderDynamicContextsOptions,
): Promise<PromptDynamicEntry[]> {
  const ordered = providers
    .map((provider, index) => ({ provider, index }))
    .sort((a, b) =>
      a.provider.order !== b.provider.order
        ? a.provider.order - b.provider.order
        : a.index - b.index,
    );

  const renderMeta =
    options?.absorbedTriggers !== undefined && options.absorbedTriggers.length > 0
      ? { absorbedTriggers: options.absorbedTriggers }
      : undefined;
  const entries: PromptDynamicEntry[] = [];
  for (const { provider } of ordered) {
    let raw: string | null;
    try {
      raw = await provider.render(scope, trigger, renderMeta);
    } catch (error: unknown) {
      options?.onError?.(provider, error);
      continue;
    }
    if (typeof raw !== 'string') continue;
    const normalized = normalizePersonaText(raw);
    if (normalized.trim() === '') continue;
    entries.push({
      name: provider.name,
      order: provider.order,
      text: normalized,
    });
  }
  return entries;
}

function isStrictlyAscendingByTimestamp(turns: readonly PromptRecentTurn[]): boolean {
  if (turns.length < 2) return false;
  let prev = Number.NEGATIVE_INFINITY;
  for (const turn of turns) {
    if (typeof turn.createdAtMs !== 'number' || !Number.isFinite(turn.createdAtMs)) {
      return false;
    }
    if (turn.createdAtMs < prev) return false;
    prev = turn.createdAtMs;
  }
  const first = turns[0]?.createdAtMs;
  const last = turns[turns.length - 1]?.createdAtMs;
  return first !== undefined && last !== undefined && first < last;
}

function toNewestFirstTurns(
  turns: readonly PromptRecentTurn[],
  order: RecentTurnsOrder,
): readonly PromptRecentTurn[] {
  if (order === 'newest-first') return turns;
  if (order === 'oldest-first') return [...turns].reverse();
  if (isStrictlyAscendingByTimestamp(turns)) {
    return [...turns].reverse();
  }
  return turns;
}

/**
 * Assemble a KV-cache-safe, budget-checked `LlmMessage[]` array for a loop step.
 */
export function assembleLoopPrompt(
  input: AssembleLoopPromptInput,
): AssembleLoopPromptResult {
  const includePersona = input.includePersona ?? true;
  const includeRecentChat = input.includeRecentChat ?? true;
  const includeRecentExternalDialogue = input.includeRecentExternalDialogue ?? true;
  const recentOrder = input.recentTurnsOrder ?? 'auto';
  const budgetTokens = input.budgetTokens;

  // -------------------------------------------------------------------------
  // 1. Protected segments: boundaries + persona (if enabled) + trigger
  // -------------------------------------------------------------------------
  const systemParts: string[] = [];
  if (includePersona) {
    if (input.persona === undefined || input.persona === null) {
      throw new WispError(
        'INVALID_PARAMS',
        'includePersona 为 true 时必须提供 persona 快照',
      );
    }
    const files = input.persona.files;
    systemParts.push(...buildProtectedSystemParts(files));
  } else {
    systemParts.push(BACKGROUND_SAFETY_BOUNDARIES);
  }

  const baseSystemContent = systemParts.join('\n\n');
  const triggerContent = renderTriggerMessage(input.trigger);
  const baseSystemTokens = estimateTokens(baseSystemContent);
  const triggerTokens = estimateTokens(triggerContent);
  const protectedTokens = baseSystemTokens + triggerTokens;

  if (
    typeof budgetTokens !== 'number' ||
    !Number.isFinite(budgetTokens) ||
    budgetTokens < 0 ||
    protectedTokens > budgetTokens
  ) {
    const sourceHint =
      input.budgetSource === 'policy'
        ? `（全局策略上限=${String(input.policyMaxInputTokens)}，实体窗口=${String(input.entityContextWindowTokens)}，计量=${PROMPT_METER}）`
        : input.budgetSource === 'entity'
          ? `（实体窗口=${String(input.entityContextWindowTokens)}，计量=${PROMPT_METER}）`
          : `（计量=${PROMPT_METER}）`;
    throw new WispError(
      'CONTEXT_BUDGET_FAILURE',
      `受保护输入 ${protectedTokens} 单位超出上下文预算 ${String(budgetTokens)}，不允许裁剪安全边界、人格或触发封套${sourceHint}`,
      {
        protectedTokens,
        budgetTokens,
        meter: PROMPT_METER,
        ...(input.budgetSource !== undefined ? { budgetSource: input.budgetSource } : {}),
        ...(input.entityContextWindowTokens !== undefined
          ? { entityContextWindowTokens: input.entityContextWindowTokens }
          : {}),
        ...(input.policyMaxInputTokens !== undefined
          ? { policyMaxInputTokens: input.policyMaxInputTokens }
          : {}),
      },
    );
  }

  let remaining = budgetTokens - protectedTokens;

  // -------------------------------------------------------------------------
  // 2. Static plugin sections -> appended into messages[0] (KV-cache prefix)
  // -------------------------------------------------------------------------
  const sortedSections = (input.sections ?? [])
    .map((section, index) => ({
      section,
      index,
      text: normalizePersonaText(section.text),
    }))
    .filter((item) => item.text.trim() !== '')
    .sort((a, b) =>
      a.section.order !== b.section.order
        ? a.section.order - b.section.order
        : a.index - b.index,
    );

  let staticSectionsKept = 0;
  let staticSectionsDropped = 0;
  let keptStaticUnits = 0;
  for (const item of sortedSections) {
    const formatted = `## ${item.section.name}\n${item.text}`;
    const marginalCost = estimateTokens(`\n\n${formatted}`);
    if (marginalCost > remaining) {
      staticSectionsDropped += 1;
      continue;
    }
    systemParts.push(formatted);
    remaining -= marginalCost;
    keptStaticUnits += marginalCost;
    staticSectionsKept += 1;
  }

  const systemContent = systemParts.join('\n\n');
  const systemTokens = estimateTokens(systemContent);

  const toolsTokens =
    typeof input.toolsTokens === 'number' && Number.isFinite(input.toolsTokens)
      ? Math.max(0, Math.trunc(input.toolsTokens))
      : 0;
  const requestedReserve =
    typeof input.optionalSoftReserve === 'number' && Number.isFinite(input.optionalSoftReserve)
      ? Math.max(0, Math.trunc(input.optionalSoftReserve))
      : 0;
  // Soft reserve must never zero out remaining room or evict all recent turns / dynamic contexts.
  const effectiveOptionalSoftReserve = Math.min(requestedReserve, Math.floor(remaining * 0.5));
  remaining -= effectiveOptionalSoftReserve;

  // -------------------------------------------------------------------------
  // 3–5. Work-Conserving Tiered Soft-Quota Allocation (decoupled from output order)
  //      Output order stays: recentTurns -> memorySnippets -> dynamicContexts -> deferredNotes
  //      Empty buckets consume 0 budget; unused headroom flows freely to other buckets.
  // -------------------------------------------------------------------------
  const estimateBucketDemand = (
    items: readonly string[],
    header: string,
    sep: string,
  ): number => {
    if (items.length === 0) return 0;
    let total = estimateTokens(header + items[0]!);
    for (let i = 1; i < items.length; i += 1) {
      total += estimateTokens(sep + items[i]!);
    }
    return total;
  };

  const referenceYear =
    typeof input.trigger.createdAtMs === 'number' &&
    Number.isFinite(input.trigger.createdAtMs) &&
    input.trigger.createdAtMs >= MIN_WALL_CLOCK_EPOCH_MS
      ? new Date(input.trigger.createdAtMs).getFullYear()
      : undefined;

  const rawRecentTurns = includeRecentChat ? (input.recentTurns ?? []) : [];
  const newestFirstTurns = toNewestFirstTurns(rawRecentTurns, recentOrder).map((turn) => {
    const content = normalizePersonaText(turn.content);
    const line = formatRecentTurnLine(turn.role, content, turn.createdAtMs, referenceYear);
    return {
      role: turn.role,
      content,
      line,
    };
  });
  const formattedRecentLines = newestFirstTurns.map((t) => t.line);

  const rawRecentExternalTurns = includeRecentExternalDialogue
    ? (input.recentExternalTurns ?? [])
    : [];
  const newestFirstExternalAll = toNewestFirstTurns(
    rawRecentExternalTurns,
    recentOrder,
  ).map((turn) => {
    const content = normalizePersonaText(turn.content);
    return formatRecentExternalTurnLine(
      turn.role,
      content,
      turn.speaker,
      turn.createdAtMs,
      referenceYear,
    );
  });
  // Keep at most 16 newest in-world turns within the 1500-token soft cap; truncate oversized single turns instead of evicting older valid turns.
  const externalCandidates = newestFirstExternalAll.slice(0, MAX_RECENT_EXTERNAL_TURNS);
  const formattedExternalLines: string[] = [];
  let preTrimmedExternalDropped = newestFirstExternalAll.length - externalCandidates.length;
  const headerOverheadTokens = estimateTokens(RECENT_PLAY_DIALOGUE_HEADER);
  const singleTurnCap = Math.max(64, Math.floor((RECENT_EXTERNAL_DIALOGUE_MAX_TOKENS - headerOverheadTokens) * 0.5));
  for (let i = 0; i < externalCandidates.length; i += 1) {
    let candidate = externalCandidates[i]!;
    if (estimateTokens(candidate) > singleTurnCap) {
      candidate = truncateToApproxTokens(candidate, singleTurnCap);
    }
    if (
      candidate.trim() !== '' &&
      estimateBucketDemand([...formattedExternalLines, candidate], RECENT_PLAY_DIALOGUE_HEADER, '\n') <=
        RECENT_EXTERNAL_DIALOGUE_MAX_TOKENS
    ) {
      formattedExternalLines.push(candidate);
    } else {
      preTrimmedExternalDropped += 1;
      continue;
    }
  }

  const normalizedSnippets = (input.memorySnippets ?? [])
    .map((snippet) => normalizePersonaText(snippet))
    .filter((snippet) => snippet.trim() !== '');

  const sortedDynamic = (input.dynamicContexts ?? [])
    .map((entry, index) => ({
      entry,
      index,
      text: normalizePersonaText(entry.text),
    }))
    .filter((item) => item.text.trim() !== '')
    .sort((a, b) =>
      a.entry.order !== b.entry.order
        ? a.entry.order - b.entry.order
        : a.index - b.index,
    );
  const formattedDynamics = sortedDynamic.map((item) => `### ${item.entry.name}\n${item.text}`);

  const normalizedNotes = (input.deferredNotes ?? [])
    .map((note) => normalizePersonaText(note).trim())
    .filter((note) => note !== '');
  const formattedNotes = normalizedNotes.map((note) => `- ${note}`);

  const keptRecentFlags = new Array<boolean>(formattedRecentLines.length).fill(false);
  const keptRecentExternalFlags = new Array<boolean>(formattedExternalLines.length).fill(false);
  const keptMemoryFlags = new Array<boolean>(normalizedSnippets.length).fill(false);
  const keptDynamicFlags = new Array<boolean>(formattedDynamics.length).fill(false);
  const keptNotesFlags = new Array<boolean>(formattedNotes.length).fill(false);
  let keptRecentCount = 0;
  let keptRecentExternalCount = 0;
  let keptMemoryCount = 0;
  let keptDynamicCount = 0;
  let keptNotesCount = 0;

  const recentTotalDemand = estimateBucketDemand(
    formattedRecentLines,
    RECENT_DIALOGUE_HEADER,
    '\n',
  );
  const recentExternalBeforeDemand = estimateBucketDemand(
    newestFirstExternalAll,
    RECENT_PLAY_DIALOGUE_HEADER,
    '\n',
  );
  const recentExternalTotalDemand = estimateBucketDemand(
    formattedExternalLines,
    RECENT_PLAY_DIALOGUE_HEADER,
    '\n',
  );
  const memoryDemand = estimateBucketDemand(normalizedSnippets, MEMORY_CONTEXT_HEADER, '\n\n');
  const dynamicDemand = estimateBucketDemand(formattedDynamics, DYNAMIC_CONTEXT_HEADER, '\n\n');
  const notesDemand = estimateBucketDemand(formattedNotes, DEFERRED_NOTES_HEADER, '\n');
  const otherDemand = memoryDemand + dynamicDemand + notesDemand;

  if (recentTotalDemand + recentExternalTotalDemand + otherDemand <= remaining) {
    keptRecentFlags.fill(true);
    keptRecentExternalFlags.fill(true);
    keptMemoryFlags.fill(true);
    keptDynamicFlags.fill(true);
    keptNotesFlags.fill(true);
    keptRecentCount = formattedRecentLines.length;
    keptRecentExternalCount = formattedExternalLines.length;
    keptMemoryCount = normalizedSnippets.length;
    keptDynamicCount = formattedDynamics.length;
    keptNotesCount = formattedNotes.length;
    remaining -= recentTotalDemand + recentExternalTotalDemand + otherDemand;
  } else {
    const allocateListWithCap = (
      items: readonly string[],
      flags: boolean[],
      header: string,
      sep: string,
      cap: number,
      currentKeptCount: number,
      maxCount = items.length,
    ): number => {
      let usedInPass = 0;
      let keptCount = currentKeptCount;
      const limit = Math.min(items.length, maxCount);
      for (let i = 0; i < limit; i += 1) {
        if (flags[i]) continue;
        const cost = estimateTokens((keptCount === 0 ? header : sep) + items[i]!);
        if (cost <= remaining && usedInPass + cost <= cap) {
          flags[i] = true;
          keptCount += 1;
          usedInPass += cost;
          remaining -= cost;
        }
      }
      return keptCount;
    };

    // Tier 1: Reserve floor for newest conversation turns (up to MIN_RECENT_FLOOR_TURNS, <=30% if non-empty context/memory exist)
    const floorCap =
      otherDemand > 0 ? Math.min(remaining, Math.floor(remaining * 0.30)) : remaining;
    if (remaining > 0 && floorCap > 0) {
      const hasDesktop = formattedRecentLines.length > 0;
      const hasExternal = formattedExternalLines.length > 0;
      if (hasDesktop && !hasExternal) {
        keptRecentCount = allocateListWithCap(
          formattedRecentLines,
          keptRecentFlags,
          RECENT_DIALOGUE_HEADER,
          '\n',
          floorCap,
          keptRecentCount,
          Math.min(MIN_RECENT_FLOOR_TURNS, formattedRecentLines.length),
        );
      } else if (!hasDesktop && hasExternal) {
        keptRecentExternalCount = allocateListWithCap(
          formattedExternalLines,
          keptRecentExternalFlags,
          RECENT_PLAY_DIALOGUE_HEADER,
          '\n',
          floorCap,
          keptRecentExternalCount,
          Math.min(MIN_RECENT_FLOOR_TURNS, formattedExternalLines.length),
        );
      } else if (hasDesktop && hasExternal) {
        const remBefore = remaining;
        keptRecentCount = allocateListWithCap(
          formattedRecentLines,
          keptRecentFlags,
          RECENT_DIALOGUE_HEADER,
          '\n',
          Math.floor(floorCap / 2),
          keptRecentCount,
          Math.min(MIN_RECENT_FLOOR_TURNS, formattedRecentLines.length),
        );
        const usedFirst = remBefore - remaining;
        keptRecentExternalCount = allocateListWithCap(
          formattedExternalLines,
          keptRecentExternalFlags,
          RECENT_PLAY_DIALOGUE_HEADER,
          '\n',
          Math.max(0, floorCap - usedFirst),
          keptRecentExternalCount,
          Math.min(MIN_RECENT_FLOOR_TURNS, formattedExternalLines.length),
        );
        const remFloor = Math.max(0, floorCap - (remBefore - remaining));
        if (remFloor > 0 && remaining > 0) {
          keptRecentCount = allocateListWithCap(
            formattedRecentLines,
            keptRecentFlags,
            RECENT_DIALOGUE_HEADER,
            '\n',
            remFloor,
            keptRecentCount,
            Math.min(MIN_RECENT_FLOOR_TURNS, formattedRecentLines.length),
          );
        }
      }
    }

    // Tier 2: Proportional work-conserving soft quotas across NON-EMPTY context/memory buckets
    // (shares 95% pool across active buckets proportionally to 15:45:35 so empty buckets never
    // lose room to Tier 3 old chat turns before dynamic/memory items get their fair chance).
    const tier2Pool = remaining;

    const wNotes = formattedNotes.length > 0 ? 0.15 : 0;
    const wDynamic = formattedDynamics.length > 0 ? 0.45 : 0;
    const wMemory = normalizedSnippets.length > 0 ? 0.35 : 0;
    const wSum = wNotes + wDynamic + wMemory;
    const tier2ActivePool = Math.floor(tier2Pool * 0.95);

    if (formattedNotes.length > 0 && remaining > 0 && wSum > 0) {
      keptNotesCount = allocateListWithCap(
        formattedNotes,
        keptNotesFlags,
        DEFERRED_NOTES_HEADER,
        '\n',
        Math.floor(tier2ActivePool * (wNotes / wSum)),
        keptNotesCount,
      );
    }
    if (formattedDynamics.length > 0 && remaining > 0 && wSum > 0) {
      keptDynamicCount = allocateListWithCap(
        formattedDynamics,
        keptDynamicFlags,
        DYNAMIC_CONTEXT_HEADER,
        '\n\n',
        Math.floor(tier2ActivePool * (wDynamic / wSum)),
        keptDynamicCount,
      );
    }
    if (normalizedSnippets.length > 0 && remaining > 0 && wSum > 0) {
      keptMemoryCount = allocateListWithCap(
        normalizedSnippets,
        keptMemoryFlags,
        MEMORY_CONTEXT_HEADER,
        '\n\n',
        Math.floor(tier2ActivePool * (wMemory / wSum)),
        keptMemoryCount,
      );
    }

    // Tier 3: Give remaining budget to older recent turns (newest-to-oldest, skipping oversized turns per V25/E6)
    if (remaining > 0) {
      const hasDesktop = formattedRecentLines.length > 0;
      const hasExternal = formattedExternalLines.length > 0;
      if (hasDesktop && !hasExternal) {
        keptRecentCount = allocateListWithCap(
          formattedRecentLines,
          keptRecentFlags,
          RECENT_DIALOGUE_HEADER,
          '\n',
          remaining,
          keptRecentCount,
        );
      } else if (!hasDesktop && hasExternal) {
        keptRecentExternalCount = allocateListWithCap(
          formattedExternalLines,
          keptRecentExternalFlags,
          RECENT_PLAY_DIALOGUE_HEADER,
          '\n',
          remaining,
          keptRecentExternalCount,
        );
      } else if (hasDesktop && hasExternal) {
        keptRecentCount = allocateListWithCap(
          formattedRecentLines,
          keptRecentFlags,
          RECENT_DIALOGUE_HEADER,
          '\n',
          Math.floor(remaining / 2),
          keptRecentCount,
        );
        if (remaining > 0) {
          keptRecentExternalCount = allocateListWithCap(
            formattedExternalLines,
            keptRecentExternalFlags,
            RECENT_PLAY_DIALOGUE_HEADER,
            '\n',
            remaining,
            keptRecentExternalCount,
          );
        }
        if (remaining > 0) {
          keptRecentCount = allocateListWithCap(
            formattedRecentLines,
            keptRecentFlags,
            RECENT_DIALOGUE_HEADER,
            '\n',
            remaining,
            keptRecentCount,
          );
        }
      }
    }

    // Tier 4: Work-conserving backfill — unused headroom flows back to skipped dynamic/memory/notes
    if (remaining > 0 && formattedDynamics.length > 0) {
      keptDynamicCount = allocateListWithCap(
        formattedDynamics,
        keptDynamicFlags,
        DYNAMIC_CONTEXT_HEADER,
        '\n\n',
        remaining,
        keptDynamicCount,
      );
    }
    if (remaining > 0 && normalizedSnippets.length > 0) {
      keptMemoryCount = allocateListWithCap(
        normalizedSnippets,
        keptMemoryFlags,
        MEMORY_CONTEXT_HEADER,
        '\n\n',
        remaining,
        keptMemoryCount,
      );
    }
    if (remaining > 0 && formattedNotes.length > 0) {
      keptNotesCount = allocateListWithCap(
        formattedNotes,
        keptNotesFlags,
        DEFERRED_NOTES_HEADER,
        '\n',
        remaining,
        keptNotesCount,
      );
    }
  }

  const selectedNewestFirst: string[] = [];
  let recentTurnsDropped = 0;
  for (let i = 0; i < formattedRecentLines.length; i += 1) {
    if (keptRecentFlags[i]) {
      selectedNewestFirst.push(formattedRecentLines[i]!);
    } else {
      recentTurnsDropped += 1;
    }
  }
  const keptRecentLines = selectedNewestFirst.reverse();

  const selectedExternalNewestFirst: string[] = [];
  let recentExternalTurnsDropped = preTrimmedExternalDropped;
  for (let i = 0; i < formattedExternalLines.length; i += 1) {
    if (keptRecentExternalFlags[i]) {
      selectedExternalNewestFirst.push(formattedExternalLines[i]!);
    } else {
      recentExternalTurnsDropped += 1;
    }
  }
  const keptRecentExternalLines = selectedExternalNewestFirst.reverse();

  const keptMemorySnippets = normalizedSnippets.filter((_, i) => keptMemoryFlags[i]);
  const memorySnippetsDropped = normalizedSnippets.length - keptMemorySnippets.length;

  const keptDynamicBlocks = formattedDynamics.filter((_, i) => keptDynamicFlags[i]);
  const keptDynamicContexts = sortedDynamic
    .filter((_, i) => keptDynamicFlags[i])
    .map((item) => item.entry);
  const dynamicContextsDropped = formattedDynamics.length - keptDynamicBlocks.length;

  const keptDeferredLines = formattedNotes.filter((_, i) => keptNotesFlags[i]);
  const deferredNotesDropped = formattedNotes.length - keptDeferredLines.length;

  // -------------------------------------------------------------------------
  // 6. Emit freshly constructed LlmMessage[]
  // -------------------------------------------------------------------------
  const messages: LlmMessage[] = [{ role: 'system', content: systemContent }];

  if (keptRecentLines.length > 0) {
    messages.push({
      role: 'user',
      content: RECENT_DIALOGUE_HEADER + keptRecentLines.join('\n'),
    });
  }

  if (keptRecentExternalLines.length > 0) {
    messages.push({
      role: 'user',
      content: RECENT_PLAY_DIALOGUE_HEADER + keptRecentExternalLines.join('\n'),
    });
  }

  if (keptMemorySnippets.length > 0) {
    messages.push({
      role: 'user',
      content: MEMORY_CONTEXT_HEADER + keptMemorySnippets.join('\n\n'),
    });
  }

  if (keptDynamicBlocks.length > 0) {
    messages.push({
      role: 'user',
      content: DYNAMIC_CONTEXT_HEADER + keptDynamicBlocks.join('\n\n'),
    });
  }

  if (keptDeferredLines.length > 0) {
    messages.push({
      role: 'user',
      content: DEFERRED_NOTES_HEADER + keptDeferredLines.join('\n'),
    });
  }

  messages.push({ role: 'user', content: triggerContent });

  const totalTokens = estimateMessagesTokens(messages);

  const identityUnits = includePersona && input.persona ? estimateTokens(normalizePersonaText(input.persona.files['IDENTITY.md'])) : 0;
  const speechUnits = includePersona && input.persona ? estimateTokens(normalizePersonaText(input.persona.files['SPEECH_STYLE.md'])) : 0;
  const conductUnits = includePersona && input.persona ? estimateTokens(normalizePersonaText(input.persona.files['SAFETY.md'])) : 0;
  const relUnits = includePersona && input.persona ? estimateTokens(normalizePersonaText(input.persona.files['RELATIONSHIPS.md'])) : 0;

  const baseBoundaryUnits = estimateTokens(
    includePersona ? KERNEL_SAFETY_BOUNDARIES : BACKGROUND_SAFETY_BOUNDARIES,
  );
  const allStaticUnits = sortedSections.reduce(
    (sum, item) => sum + estimateTokens(`\n\n## ${item.section.name}\n${item.text}`),
    0,
  );

  const envBeforeUnits =
    sortedDynamic.reduce((sum, item) => sum + estimateTokens(`### ${item.entry.name}\n${item.text}`), 0) +
    normalizedNotes.reduce((sum, note) => sum + estimateTokens(`- ${note}`), 0);
  const envAfterUnits =
    (keptDynamicBlocks.length > 0 ? estimateTokens(DYNAMIC_CONTEXT_HEADER + keptDynamicBlocks.join('\n\n')) : 0) +
    (keptDeferredLines.length > 0 ? estimateTokens(DEFERRED_NOTES_HEADER + keptDeferredLines.join('\n')) : 0);

  const memBeforeUnits = normalizedSnippets.reduce((sum, s) => sum + estimateTokens(s), 0);
  const memAfterUnits =
    keptMemorySnippets.length > 0
      ? estimateTokens(MEMORY_CONTEXT_HEADER + keptMemorySnippets.join('\n\n'))
      : 0;

  const recentBeforeUnits = triggerTokens + recentTotalDemand + recentExternalBeforeDemand;
  const recentAfterUnits =
    triggerTokens +
    (keptRecentLines.length > 0
      ? estimateTokens(RECENT_DIALOGUE_HEADER + keptRecentLines.join('\n'))
      : 0) +
    (keptRecentExternalLines.length > 0
      ? estimateTokens(RECENT_PLAY_DIALOGUE_HEADER + keptRecentExternalLines.join('\n'))
      : 0);

  const segmentMap: Record<SegmentName, SegmentMeter> = {
    system: {
      name: 'system',
      beforeUnits: baseBoundaryUnits + allStaticUnits,
      afterUnits: baseBoundaryUnits + keptStaticUnits,
      truncated: staticSectionsDropped > 0,
      retainedEnvelopeIds: [],
    },
    identity: {
      name: 'identity',
      beforeUnits: identityUnits,
      afterUnits: identityUnits,
      truncated: false,
      retainedEnvelopeIds: [],
    },
    speechStyle: {
      name: 'speechStyle',
      beforeUnits: speechUnits,
      afterUnits: speechUnits,
      truncated: false,
      retainedEnvelopeIds: [],
    },
    conduct: {
      name: 'conduct',
      beforeUnits: conductUnits,
      afterUnits: conductUnits,
      truncated: false,
      retainedEnvelopeIds: [],
    },
    relationships: {
      name: 'relationships',
      beforeUnits: relUnits,
      afterUnits: relUnits,
      truncated: false,
      retainedEnvelopeIds: [],
    },
    environment: {
      name: 'environment',
      beforeUnits: envBeforeUnits,
      afterUnits: envAfterUnits,
      truncated: dynamicContextsDropped > 0 || deferredNotesDropped > 0,
      retainedEnvelopeIds: [],
    },
    memory: {
      name: 'memory',
      beforeUnits: memBeforeUnits,
      afterUnits: memAfterUnits,
      truncated: memorySnippetsDropped > 0,
      retainedEnvelopeIds: keptMemorySnippets.map((_, idx) => `memory:${idx}`),
    },
    recent: {
      name: 'recent',
      beforeUnits: recentBeforeUnits,
      afterUnits: recentAfterUnits,
      truncated: recentTurnsDropped > 0 || recentExternalTurnsDropped > 0,
      retainedEnvelopeIds: [input.trigger.eventId],
    },
  };

  const order = input.assemblyOrder ?? DEFAULT_SEGMENT_ORDER;
  const segments: SegmentMeter[] = order.map((segName) => segmentMap[segName]);

  return {
    messages,
    totalTokens,
    budgetTokens,
    meter: PROMPT_METER,
    stats: Object.freeze({
      protectedTokens,
      systemTokens,
      staticSectionsKept,
      staticSectionsDropped,
      recentTurnsKept: keptRecentLines.length,
      recentTurnsDropped,
      recentExternalTurnsKept: keptRecentExternalLines.length,
      recentExternalTurnsDropped,
      memorySnippetsKept: keptMemorySnippets.length,
      memorySnippetsDropped,
      dynamicContextsKept: keptDynamicBlocks.length,
      dynamicContextsDropped,
      deferredNotesKept: keptDeferredLines.length,
      deferredNotesDropped,
      triggerTokens,
      toolsTokens,
      optionalSoftReserve: effectiveOptionalSoftReserve,
    }),
    segments,
    keptDynamicContexts,
  };
}

/**
 * Convenience adapter that assembles messages directly from a mutable
 * `PromptAssemblyState` and writes `state.messages`.
 */
export function assemblePromptState(
  state: PromptAssemblyState,
  options?: {
    readonly includePersona?: boolean | undefined;
    readonly includeRecentChat?: boolean | undefined;
    readonly includeRecentExternalDialogue?: boolean | undefined;
    readonly recentTurnsOrder?: RecentTurnsOrder | undefined;
  },
): AssembleLoopPromptResult {
  const result = assembleLoopPrompt({
    persona: state.scope.persona,
    trigger: state.trigger,
    budgetTokens: state.budgetTokens,
    sections: state.sections,
    memorySnippets: state.memorySnippets,
    recentTurns: state.recentTurns,
    recentExternalTurns: state.recentExternalTurns,
    dynamicContexts: state.dynamicContexts,
    deferredNotes: state.deferredNotes,
    includePersona: options?.includePersona,
    includeRecentChat: options?.includeRecentChat ?? state.includeRecentChat,
    includeRecentExternalDialogue:
      options?.includeRecentExternalDialogue ?? state.includeRecentExternalDialogue,
    recentTurnsOrder: options?.recentTurnsOrder,
  });
  state.messages = result.messages;
  return result;
}
