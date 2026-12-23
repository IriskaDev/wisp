/**
 * L1 Unified Multi-Step `EntityLoopRunner` (§3.2, §6, §7).
 *
 * Implements `LoopTurnExecutor` for `EntityScopeManager`:
 *   - Supports multiple independent concurrent loops per entity (default `'main'`
 *     foreground loop + arbitrary plugin-registered background loops such as
 *     `'reflection'` / `'planner'`), with strict per-`(entityId, loopId)` serial
 *     queuing and re-entrancy protection (preventing deadlocks during A -> B -> A
 *     peer `terminal-reply` delivery).
 *   - Executes all 7 standardized Cordis pipeline hooks on `loopCtx` so three-level
 *     `rootCtx -> entityScope.ctx -> loopCtx` isolation works automatically:
 *       1. `agent/pre-turn`
 *       2. `prompt/assemble`
 *       3. `step/pre-llm`
 *       4. `step/post-llm`
 *       5. `ctx.tools.executeBatch(...)` (6-stage shared tool pipeline)
 *       6. `turn/commit` (inside `ResultCommitFence` with final `Gate` + `WorkStamp` check)
 *       7. `turn/post-commit` (outside `ResultCommitFence`, error-contained)
 *   - Routes every LLM step (including D6 UI wrap-up calls) through
 *     `GlobalScheduler.submit(...)` so `QuotaLedger` bills every call accurately.
 *   - Enforces D6 channel-aware speech/silence rules, `commitMode` (`chat-turn` vs
 *     `side-effect-only`), and `S4` late-result zero-commit invariants.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { Context } from '@deepseek-ai/cordis';
import {
  llmContentToPlainText,
  type EntityScope,
  type ExternalSpeechRecord,
  type GatewayResult,
  type Json,
  type LlmCallPurpose,
  type LlmContentPart,
  type LlmImagePart,
  type LlmMessage,
  type LlmStreamDelta,
  type MemoryAppendInput,
  type MemoryHandleView,
  type PreTurnState,
  type PromptAssemblyState,
  type PromptDynamicEntry,
  type ReasoningEffort,
  type StepPostLlmState,
  type StepPreLlmState,
  type ToolCall,
  type ToolExecContext,
  type ToolExecutionResult,
  type ToolSchema,
  type TriggerEnvelope,
  type TriggerInput,
  type TurnCommitState,
  type TurnCommittedRecord,
  type TurnOutcome,
  type WorkStamp,
} from '@wisp/plugin-api';

import {
  UI_SAY_TOOL_NAME,
  UI_SPEECH_CHANNEL,
} from './channels.js';
import type { LoopTurnExecutor, ResolvedLoopSpec } from '../core-plugin/entity-scope.js';
import { runPipeline, runSerialVoid } from '../core-plugin/pipeline.js';
import type { Clock } from '../kernel/clock.js';
import {
  errorCode,
  errorMessage,
  WispError,
  readInternalCapturedReasoning,
} from '../kernel/errors.js';
import type { ResolvedContextWindow } from '../provider-config/model-capabilities.js';
import { FALLBACK_CONTEXT_WINDOW_TOKENS } from '../entity/schema.js';
import {
  estimateToolSchemasTokens,
  truncateToApproxTokens,
} from '../kernel/token-meter.js';
import type { FaultController } from '../kernel/faults.js';
import type { Gate, GatePhase, ResultCommitFence } from '../kernel/gate.js';
import type { SettleResultCode, TaskType, Usage } from '../kernel/quota-ledger.js';
import type { MemoryAppend } from '../memory/index.js';
import type {
  EntityPolicy,
  GlobalScheduler,
  ScheduledResult,
  SchedulerLane,
} from '../scheduler/index.js';
import type { SegmentMeter, SegmentName } from '../scheduler/prompt.js';
import {
  buildReasoningTraceStep,
  type ExperimentRecorder,
  type ReasoningTracePhase,
  type ReasoningTraceStep,
} from '../telemetry/index.js';
import {
  extractPartialJsonStringField,
  summarizeToolPayload,
  type LiveTraceHub,
} from '../telemetry/live-trace.js';
import {
  assembleLoopPrompt,
  estimateMessagesTokens,
  estimateTokens,
  formatPromptLocalTime,
  PROMPT_METER,
  renderDynamicContexts,
} from './prompt-assembler.js';
import {
  buildFallbackCheckpointSummary,
  buildPlaySessionToolsFingerprint,
  buildPlayTurnDeltaMessage,
  diffDynamicProviderText,
  evaluatePlayWindowPressure,
  formatCheckpointUserMessage,
  isPlaySessionWindowCompatible,
  PLAY_COMPACTION_INSTRUCTION,
  prunePlayWindowToolResults,
  resolvePlaySessionWindowConfig,
  sanitizeTurnMessagesForWindow,
  type PendingPlayCheckpoint,
  type PlaySessionWindowConfig,
  type PlaySessionWindowKey,
  type PlaySessionWindowState,
  type ResolvedPlaySessionWindowConfig,
} from './play-session-window.js';
export type { PlaySessionWindowConfig } from './play-session-window.js';
import type { PromptRegistryService } from './prompt-registry.js';
import type { ToolRegistryService } from './tool-registry.js';
import { normalizeTriggerInput } from './trigger.js';

export const DEFAULT_MAX_MID_TURN_INBOX = 16;
export const DEFAULT_MAX_MID_TURN_GRACE_STEPS = 2;
const MAX_TRACKED_SUPERSEDED_RUN_IDS = 256;
const MAX_RUN_TRACKS_PER_ENTITY = 64;

export type StampCheckResult =
  | boolean
  | { readonly ok: boolean; readonly reason?: string };

export interface EntityLoopRunnerDeps {
  readonly scheduler: GlobalScheduler;
  readonly tools: ToolRegistryService;
  readonly prompts: PromptRegistryService;
  readonly gate: Gate;
  readonly commitFence: ResultCommitFence;
  readonly clock: Clock;
  /** Capture the current linearization `WorkStamp` for `entityId`. */
  readonly getWorkStamp: (entityId: string) => WorkStamp;
  /** Verify whether a previously captured `WorkStamp` is still current. */
  readonly isCurrentStamp: (stamp: WorkStamp) => StampCheckResult;
  /** Verify whether `entityId` is still active (not deleting / paused / detached). */
  readonly isEntityActive: (entityId: string) => boolean;
  /** Resolve per-entity scheduler policy (foreground concurrency & rate limits). */
  readonly getEntityPolicy: (entityId: string) => EntityPolicy;
  /** Optional global input token cap from scheduler policy (`null` = no extra global cap). */
  readonly maxInputTokens?: number | null;
  /**
   * 解析某 provider/model 组合的有效上下文窗口（四级确定性解析）。
   *
   * **必须在最终确定实际被调用的 `providerId` / `modelId` 之后调用** ——
   * `spec.modelOverride` 会把轻量巡检之类的回合切到另一个模型，那个模型的
   * 窗口才是该回合应该遵守的上限。用实体绑定模型的窗口去算 override 回合，
   * 会让小窗口巡检模型拿到远超自身能力的预算，上游直接 4xx。
   *
   * 未注入时退化为「`contextWindowTokens ?? FALLBACK_CONTEXT_WINDOW_TOKENS`」，
   * 保持单测可独立构造（生产路径由 `Kernel` 注入真实实现）。
   */
  readonly resolveContextWindow?: (input: {
    readonly entityId: string;
    readonly providerId: string;
    readonly modelId: string;
    readonly explicitContextWindowTokens: number | null;
  }) => ResolvedContextWindow;
  /** Optional max queued mid-turn messages per `(entityId, 'main')` loop (default 16). */
  readonly maxMidTurnInbox?: number;
  /** Optional max grace steps beyond `maxStepsPerTurn` for mid-turn absorption (default 2). */
  readonly maxMidTurnGraceSteps?: number;
  /** Optional ExperimentRecorder for per-entity transcripts (`S5`). */
  readonly recorder?: ExperimentRecorder;
  /** Optional FaultController for `commit-write` fault injection (`P1-2`, `S7`). */
  readonly faults?: FaultController;
  /** Optional 8-segment reporting order for transcripts. */
  readonly assemblyOrder?: readonly SegmentName[];
  /** Optional content-derived systemConstraintsVersion for transcripts. */
  readonly systemConstraintsVersion?: string;
  /** Optional content-derived assemblyOrderVersion for transcripts. */
  readonly assemblyOrderVersion?: string;
  /** Optional bootId for transcripts (defaults to `stamp.bootId`). */
  readonly bootId?: string;
  /**
   * 是否采集推理过程（`captureReasoning` 诊断开关）。
   *
   * **每步调用一次**，不是每轮回合一次：热切换要求"下一步立即生效"，
   * 若在回合入口取一次快照，开启后的第一步就不会被记录，与任务书语义不符。
   *
   * 未提供 = 永不采集（默认关闭），此时既不构建也不传 `reasoningSteps`。
   */
  readonly shouldCaptureReasoning?: () => boolean;
  /** 可选实时思绪流内存枢纽（面向桌面端主聊天流式思考 / 思绪页签 / 独立小窗）。 */
  readonly liveTrace?: LiveTraceHub;
  /** Optional bounded Append-Only play session window & 2-tier compaction config. */
  readonly playSessionWindow?: PlaySessionWindowConfig | boolean;
  /** Optional error observer for contained errors (`turn/post-commit`, dynamic context providers). */
  readonly onError?: (err: unknown, context: string) => void;
}

export interface ExecuteTurnOptions {
  /**
   * When `true` on the foreground `'main'` loop, bypass the in-memory serial
   * queue and let `GlobalScheduler` own concurrency slots (`waitingUser` /
   * `latestExternal`), returning immediately with `state: 'queued'` when step 0
   * enters a scheduler wait slot (`S4`, `R1 P1-1`).
   */
  readonly returnOnQueued?: boolean;
  /** Optional scheduler taskType override (e.g. `connectivity-test` / `retry`). */
  readonly taskTypeOverride?: TaskType;
}

export interface TurnExecutionDetail {
  readonly outcome: TurnOutcome;
  readonly state: 'finished' | 'queued' | 'recorded';
  readonly requestId: string;
  readonly resultCode: string;
  readonly expiresAtMs: number | null;
  readonly actionsExecuted: number;
  readonly factsCommitted: number;
  readonly error?: unknown;
}

interface ActiveTurnEntry {
  readonly turnId: string;
  readonly entityId: string;
  readonly loopId: string;
  readonly controller: AbortController;
}

type LivenessCheck =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: string; readonly reason: string };

const HALT_ERROR_CODES: ReadonlySet<string> = new Set([
  'KERNEL_HALTED',
  'KERNEL_NOT_READY',
  'KERNEL_STOPPING',
  'KERNEL_FAULTED',
  'STALE_WORK_STAMP',
  'ENTITY_UNAVAILABLE',
]);

function gatePhaseToCode(phase: GatePhase): string {
  switch (phase) {
    case 'starting':
      return 'KERNEL_NOT_READY';
    case 'stopping':
      return 'KERNEL_STOPPING';
    case 'faulted':
      return 'KERNEL_FAULTED';
    case 'halting':
    case 'halted':
    case 'resuming':
    case 'running':
      return 'KERNEL_HALTED';
  }
}

function canonicalizeJsonForToolKey(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeJsonForToolKey);
  if (value !== null && typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(rec).sort()) {
      out[key] = canonicalizeJsonForToolKey(rec[key]);
    }
    return out;
  }
  return value;
}

function buildCanonicalToolCallKey(name: string, args: unknown): string {
  return `${name}\0${JSON.stringify(canonicalizeJsonForToolKey(args))}`;
}

function normalizeStampCheck(result: StampCheckResult): { readonly ok: boolean; readonly reason?: string } {
  if (typeof result === 'boolean') {
    return result ? { ok: true } : { ok: false, reason: '工作戳已过期' };
  }
  return result;
}

const EPHEMERAL_VISION_HEADER = '[工具视觉画面（仅本轮临时可见）]';
const EPHEMERAL_VISION_RELEASED_TEXT = '[旧视觉帧已释放]';
const APPROX_TOKENS_PER_IMAGE = 1000;
const MAX_EPHEMERAL_IMAGES_PER_STEP = 4;

function estimateMessageContentUnits(content: string | readonly LlmContentPart[]): number {
  if (typeof content === 'string') return estimateTokens(content);
  let total = 0;
  for (const part of content) {
    if (part.type === 'text') {
      total += estimateTokens(part.text);
    } else {
      total += APPROX_TOKENS_PER_IMAGE;
    }
  }
  return total;
}

function isEphemeralVisionUserMessage(msg: LlmMessage): boolean {
  if (msg.role !== 'user' || typeof msg.content === 'string') return false;
  const first = msg.content[0];
  return (
    first !== undefined &&
    first.type === 'text' &&
    first.text.startsWith(EPHEMERAL_VISION_HEADER) &&
    msg.content.some((part) => part.type === 'image')
  );
}

/**
 * Release any prior ephemeral tool-image frames in `stepMessages` (replacing them with
 * a short placeholder so images only stay active for their immediately following step),
 * then append the new tool results and at most one transient user message holding any
 * freshly attached images.
 */
function appendToolResultsWithEphemeralImages(
  stepMessages: LlmMessage[],
  toolResults: readonly ToolExecutionResult[],
): void {
  for (let i = 0; i < stepMessages.length; i += 1) {
    const existing = stepMessages[i];
    if (existing !== undefined && isEphemeralVisionUserMessage(existing)) {
      stepMessages[i] = { role: 'user', content: EPHEMERAL_VISION_RELEASED_TEXT };
    }
  }

  const collectedImages: LlmImagePart[] = [];
  for (const res of toolResults) {
    stepMessages.push({
      role: 'tool',
      toolCallId: res.callId,
      name: res.name,
      content: res.content,
      ...(res.isError ? { isError: true } : {}),
    });
    if (res.images !== undefined && res.images.length > 0) {
      for (const img of res.images) {
        if (collectedImages.length >= MAX_EPHEMERAL_IMAGES_PER_STEP) break;
        collectedImages.push(img);
      }
    }
  }

  if (collectedImages.length > 0) {
    stepMessages.push({
      role: 'user',
      content: [{ type: 'text', text: EPHEMERAL_VISION_HEADER }, ...collectedImages],
    });
  }
}

function computeMessagesUnits(messages: readonly LlmMessage[]): number {
  let total = 0;
  for (const msg of messages) {
    total += estimateMessageContentUnits(msg.content);
    if (msg.role === 'assistant') {
      if (msg.toolCalls !== undefined && msg.toolCalls.length > 0) {
        total += estimateTokens(JSON.stringify(msg.toolCalls));
      }
      if (typeof msg.reasoning === 'string' && msg.reasoning !== '') {
        total += estimateTokens(msg.reasoning);
      }
    }
  }
  return total;
}

const TOOL_TRUNCATION_SUFFIX = '...[truncated]';
const TOOL_TRUNCATION_SUFFIX_TOKENS = estimateTokens(TOOL_TRUNCATION_SUFFIX);
const MIN_TRUNCATED_TOOL_PREFIX_TOKENS = 32;

interface DynamicProviderEntrySnapshot {
  readonly key: string;
  readonly name: string;
  readonly label: string;
  readonly text: string;
}

interface DynamicProviderDeltaPart {
  readonly key: string;
  readonly block: string;
}

const DYNAMIC_CONTEXT_DELTA_HEADER = '[dynamic_context_delta]\n';

function buildDynamicProviderMap(
  entries: readonly PromptDynamicEntry[],
): Map<string, DynamicProviderEntrySnapshot> {
  const sorted = entries
    .map((entry, index) => ({
      name: entry.name,
      order: entry.order,
      index,
      text: entry.text.replace(/\r\n?/g, '\n').trim(),
    }))
    .filter((item) => item.text !== '')
    .sort((a, b) => (a.order !== b.order ? a.order - b.order : a.index - b.index));

  const seenCounts = new Map<string, number>();
  const map = new Map<string, DynamicProviderEntrySnapshot>();
  for (const item of sorted) {
    const baseKey = `${String(item.order)}:${item.name}`;
    const count = (seenCounts.get(baseKey) ?? 0) + 1;
    seenCounts.set(baseKey, count);
    const key = count === 1 ? baseKey : `${baseKey}#${String(count)}`;
    const label = count === 1 ? item.name : `${item.name} (#${String(count)})`;
    map.set(key, { key, name: item.name, label, text: item.text });
  }
  return map;
}

function renderDynamicProviderDeltaParts(
  prevMap: ReadonlyMap<string, DynamicProviderEntrySnapshot>,
  nextMap: ReadonlyMap<string, DynamicProviderEntrySnapshot>,
  options?: { readonly lineLevelDiff?: boolean },
): DynamicProviderDeltaPart[] {
  const useLineDiff = options?.lineLevelDiff === true;
  const parts: DynamicProviderDeltaPart[] = [];
  for (const [key, next] of nextMap) {
    const prev = prevMap.get(key);
    if (prev === undefined) {
      parts.push({ key, block: `### ${next.label}\n${next.text}` });
    } else if (prev.text !== next.text) {
      const body = useLineDiff ? diffDynamicProviderText(prev.text, next.text) : next.text;
      if (body !== null) {
        parts.push({ key, block: `### ${next.label}\n${body}` });
      }
    }
  }
  for (const [key, prev] of prevMap) {
    if (!nextMap.has(key)) {
      parts.push({ key, block: `### ${prev.label}\n（已清除）` });
    }
  }
  return parts;
}

/**
 * Reserve step headroom at Step 0 when multi-step tool calling is enabled so
 * long steady-state chats still leave room for subsequent tool results while
 * keeping Step 0's `baseMessages` prefix immutable across steps (R2-F5).
 */
function computeStep0Budget(budgetTokens: number): number {
  if (typeof budgetTokens !== 'number' || !Number.isFinite(budgetTokens) || budgetTokens < 512) {
    return budgetTokens;
  }
  const reserve = Math.min(8192, Math.floor(budgetTokens * 0.25));
  return budgetTokens - reserve;
}

interface FitStepMessagesResult {
  readonly messages: LlmMessage[];
  readonly budgetExhausted: boolean;
}

function isToolCallGroup(group: readonly LlmMessage[]): boolean {
  const head = group[0];
  return (
    head !== undefined &&
    head.role === 'assistant' &&
    head.toolCalls !== undefined &&
    head.toolCalls.length > 0
  );
}

function isSystemReminderGroup(group: readonly LlmMessage[]): boolean {
  if (group.length !== 1) return false;
  const msg = group[0]!;
  return msg.role === 'user' && typeof msg.content === 'string' && msg.content.startsWith('[system_reminder]');
}

/**
 * Enforce `budgetTokens` over `[...baseMessages, ...stepMessages]` without ever mutating
 * the KV-cache-stable `baseMessages` prefix:
 *   1. Truncate overly long individual `role: 'tool'` results first (`...[truncated]`).
 *   2. If still over budget, drop older complete atomic step groups
 *      (`[assistant(toolCalls), ...tool]` or standalone delta messages) while ALWAYS
 *      preserving at least the newest atomic group (and never dropping the newest
 *      tool-call group in favor of trailing delta messages) so `tool_use` / `tool_result`
 *      pairing is ALWAYS preserved and the LLM never loses track of its latest tool call.
 *      When `protectTrailingReminder` is set (Step 6 wrap-up), trailing `[system_reminder]`
 *      instructions are likewise shielded from eviction ahead of truncation.
 *   3. If the single surviving group still exceeds `stepBudget`, aggressively trim its
 *      tool results to minimal `...[truncated]` and report `budgetExhausted: true` so the
 *      caller can break cleanly into the no-tool wrap-up step instead of looping infinitely.
 */
function fitStepMessagesToBudget(
  baseMessages: readonly LlmMessage[],
  stepMessages: readonly LlmMessage[],
  budgetTokens: number,
  options?: { readonly protectTrailingReminder?: boolean },
): FitStepMessagesResult {
  if (stepMessages.length === 0) {
    return { messages: [...baseMessages], budgetExhausted: false };
  }
  if (typeof budgetTokens !== 'number' || !Number.isFinite(budgetTokens) || budgetTokens <= 0) {
    return { messages: [...baseMessages, ...stepMessages], budgetExhausted: false };
  }

  const baseUnits = computeMessagesUnits(baseMessages);
  if (baseUnits + computeMessagesUnits(stepMessages) <= budgetTokens) {
    return { messages: [...baseMessages, ...stepMessages], budgetExhausted: false };
  }

  const stepBudget = Math.max(0, budgetTokens - baseUnits);
  const working: LlmMessage[] = stepMessages.map((msg) => ({ ...msg }));

  const shrinkToolResults = (minPrefixTokens: number): void => {
    let excess = computeMessagesUnits(working) - stepBudget;
    if (excess <= 0) return;

    const toolIndices = working
      .map((msg, idx) => ({
        msg,
        idx,
        tokens: msg.role === 'tool' ? estimateTokens(msg.content) : 0,
      }))
      .filter((item) => item.msg.role === 'tool')
      .sort((a, b) => b.tokens - a.tokens);

    const floorTokens = minPrefixTokens + TOOL_TRUNCATION_SUFFIX_TOKENS;
    for (const item of toolIndices) {
      if (excess <= 0) break;
      if (item.tokens <= floorTokens) continue;
      if (item.msg.role !== 'tool') continue;
      const maxShave = item.tokens - floorTokens;
      const shave = Math.min(excess, maxShave);
      const targetPrefixTokens = Math.max(
        minPrefixTokens,
        item.tokens - shave - TOOL_TRUNCATION_SUFFIX_TOKENS,
      );
      const truncated =
        targetPrefixTokens > 0
          ? `${truncateToApproxTokens(item.msg.content, targetPrefixTokens)}${TOOL_TRUNCATION_SUFFIX}`
          : TOOL_TRUNCATION_SUFFIX;
      const newTokens = estimateTokens(truncated);
      if (newTokens < item.tokens) {
        working[item.idx] = { ...item.msg, content: truncated };
        excess -= item.tokens - newTokens;
      }
    }
  };

  // Pass 1: gracefully truncate overly long tool results while preserving a readable prefix.
  shrinkToolResults(MIN_TRUNCATED_TOOL_PREFIX_TOKENS);
  if (computeMessagesUnits(working) > stepBudget) {
    // Pass 1b: aggressively trim tool results down to minimal suffix if still over budget.
    shrinkToolResults(0);
  }

  if (computeMessagesUnits(working) <= stepBudget) {
    return { messages: [...baseMessages, ...working], budgetExhausted: false };
  }

  // Pass 2: partition into atomic groups so assistant(toolCalls) + tool results stay paired,
  // then drop older complete groups while keeping at least the newest atomic group (and
  // protecting the newest tool-call group from being evicted by trailing delta messages).
  const groups: LlmMessage[][] = [];
  for (let i = 0; i < working.length; ) {
    const msg = working[i]!;
    if (msg.role === 'assistant' && msg.toolCalls !== undefined && msg.toolCalls.length > 0) {
      const group: LlmMessage[] = [msg];
      let j = i + 1;
      while (j < working.length && working[j]!.role === 'tool') {
        group.push(working[j]!);
        j += 1;
      }
      if (j < working.length && isEphemeralVisionUserMessage(working[j]!)) {
        group.push(working[j]!);
        j += 1;
      }
      groups.push(group);
      i = j;
    } else {
      groups.push([msg]);
      i += 1;
    }
  }

  const groupUnits = groups.map((g) => computeMessagesUnits(g));
  let totalStepUnits = groupUnits.reduce((sum, u) => sum + u, 0);
  let lastToolGroupIdx = -1;
  for (let i = groups.length - 1; i >= 0; i -= 1) {
    if (isToolCallGroup(groups[i]!)) {
      lastToolGroupIdx = i;
      break;
    }
  }

  const trailingReminderGroup =
    options?.protectTrailingReminder === true &&
    groups.length > 0 &&
    isSystemReminderGroup(groups[groups.length - 1]!)
      ? groups[groups.length - 1]!
      : null;
  while (groups.length > 1 && totalStepUnits > stepBudget) {
    const dropIdx = groups.findIndex((g, i) => {
      if (g === trailingReminderGroup) return false;
      if (i === lastToolGroupIdx) return false;
      if (lastToolGroupIdx === -1 && i === groups.length - 1) return false;
      return true;
    });
    if (dropIdx < 0) {
      break;
    }
    groups.splice(dropIdx, 1);
    totalStepUnits -= groupUnits.splice(dropIdx, 1)[0] ?? 0;
    if (lastToolGroupIdx > dropIdx) {
      lastToolGroupIdx -= 1;
    }
  }

  // If the single surviving group (or surviving group + protected reminder) STILL exceeds
  // `stepBudget`, ensure all tool results in it are trimmed to minimal `...[truncated]`
  // and signal `budgetExhausted: true`.
  if (totalStepUnits > stepBudget && groups.length >= 1) {
    for (const surviving of groups) {
      for (let i = 0; i < surviving.length; i += 1) {
        const msg = surviving[i]!;
        if (msg.role === 'tool' && estimateTokens(msg.content) > TOOL_TRUNCATION_SUFFIX_TOKENS) {
          surviving[i] = { ...msg, content: TOOL_TRUNCATION_SUFFIX };
        }
      }
    }
    totalStepUnits = groups.reduce((sum, g) => sum + computeMessagesUnits(g), 0);
  }

  return {
    messages: [...baseMessages, ...groups.flat()],
    budgetExhausted: totalStepUnits > stepBudget,
  };
}

function makeLoopQueueKey(entityId: string, loopId: string): string {
  return `${entityId}\0${loopId}`;
}

function makeOutcome(params: {
  readonly turnId: string;
  readonly eventId: string;
  readonly loopId: string;
  readonly loopKind: ResolvedLoopSpec['loopKind'];
  readonly status: TurnOutcome['status'];
  readonly text: string | null;
  readonly externalSpeeches: readonly ExternalSpeechRecord[];
  readonly stepsUsed: number;
  readonly errorCode?: string;
  readonly errorMessage?: string;
}): TurnOutcome {
  return {
    turnId: params.turnId,
    eventId: params.eventId,
    loopId: params.loopId,
    loopKind: params.loopKind,
    status: params.status,
    text: params.text,
    externalSpeeches: params.externalSpeeches,
    stepsUsed: params.stepsUsed,
    ...(params.errorCode !== undefined ? { errorCode: params.errorCode } : {}),
    ...(params.errorMessage !== undefined ? { errorMessage: params.errorMessage } : {}),
  };
}

function isHaltLikeError(err: unknown): boolean {
  const code = errorCode(err);
  return HALT_ERROR_CODES.has(code);
}

function mapScheduledFailureCode(resultCode: ScheduledResult['resultCode']): string {
  switch (resultCode) {
    case 'cancelled':
      return 'KERNEL_HALTED';
    case 'timeout':
      return 'REQUEST_TIMEOUT';
    case 'format_failure':
    case 'provider_error':
      return 'FORMAT_FAILURE';
    case 'not_dispatched':
      return 'QUOTA_EXHAUSTED';
    case 'ok':
    case 'ignore':
      return 'INTERNAL';
  }
}

function isMalformedProtocolCall(result: GatewayResult): boolean {
  return (
    result.stopReason === 'unknown' &&
    result.text.trim() === '' &&
    result.toolCalls.length > 0 &&
    result.toolCalls.every((tc) => tc.name === '' && tc.parseError !== undefined)
  );
}

function dispositionForTurnError(err: unknown): string {
  const code = errorCode(err);
  switch (code) {
    case 'KERNEL_HALTED':
    case 'STALE_WORK_STAMP':
      return 'halted';
    case 'QUOTA_EXHAUSTED':
      return 'quota_exhausted';
    case 'REQUEST_TIMEOUT':
      return 'timeout';
    case 'FORMAT_FAILURE':
      return 'format_failure';
    case 'USER_RESPONSE_REQUIRED':
      return 'user_response_required';
    case 'WAIT_SLOT_OCCUPIED':
    case 'SUPERSEDED':
      return 'superseded';
    case 'MID_TURN_QUEUE_FULL':
      return 'rejected';
    default:
      return 'rejected';
  }
}

function formatMessagesForTranscript(messages: readonly LlmMessage[]): string {
  return messages.map((m) => `${m.role}: ${llmContentToPlainText(m.content)}`).join('\n\n');
}

function boundTranscriptSnippet(text: string): string {
  const maxLen = 800;
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen)}\n\n[已截断：原文共 ${text.length} 字符]`;
}

/**
 * 从失败异常上取 requestId（失败转录写出的定位信息）。
 *
 * 调度层把 requestId 放在 `WispError.data.requestId`；取不到时返回 null ——
 * 调用方会因此跳过失败转录，而不是编一个假 id 写进去。
 */
function failureRequestId(err: unknown): string | null {
  if (!(err instanceof WispError)) return null;
  const raw = err.data['requestId'];
  return typeof raw === 'string' && raw !== '' ? raw : null;
}

interface PendingTurnSlot {
  readonly requestId: string;
  readonly taskType: 'user' | 'external';
  acceptMidTurn: boolean;
  trigger: TriggerEnvelope;
  readonly coalesceKey: string | null;
  highPriority: boolean;
  readonly expiresAtMs: number | null;
  superseded?: boolean | undefined;
  haltedError?: unknown;
  settleSuperseded?: (() => void) | undefined;
  settleHalted?: ((err: unknown) => void) | undefined;
  run: () => Promise<void>;
}

interface FifoQueueItem {
  readonly acceptMidTurn: boolean;
  readonly trigger: TriggerEnvelope;
  readonly coalesceKey: string | null;
  readonly highPriority: boolean;
  readonly schedulerRequestId: string | null;
  readonly settleSkipped: () => void;
  readonly settleHalted: (err: unknown) => void;
  readonly run: () => Promise<void>;
}

interface RunTrackState {
  latestRunId: string | null;
  latestRunSeq: number | null;
  latestRunAtMs: number | null;
  latestExplicitFallbackAtMs: number | null;
  explicitLatest: boolean;
  activeRunId: string | null;
  readonly supersededRunIds: Set<string>;
}

function readNonEmptyMetaString(meta: Readonly<Record<string, Json>>, key: string): string | null {
  const raw = meta[key];
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed !== '' ? trimmed : null;
}

function readFiniteMetaNumber(meta: Readonly<Record<string, Json>>, key: string): number | null {
  const raw = meta[key];
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
}

function getObservationCoalesceKey(trigger: TriggerEnvelope): string | null {
  if (trigger.sourceKind !== 'observation') return null;
  if (trigger.meta['coalescible'] === false) return null;
  return readNonEmptyMetaString(trigger.meta, 'coalesceKey');
}

function isHighPriorityObservation(trigger: TriggerEnvelope): boolean {
  const rawPriority = trigger.meta['priority'];
  const rawSalience = trigger.meta['salience'];
  const priority = typeof rawPriority === 'string' ? rawPriority.trim().toLowerCase() : '';
  const salience = typeof rawSalience === 'string' ? rawSalience.trim().toLowerCase() : '';
  return (
    priority === 'high' ||
    priority === 'critical' ||
    priority === 'urgent' ||
    salience === 'high' ||
    salience === 'critical' ||
    trigger.meta['critical'] === true ||
    trigger.meta['urgent'] === true ||
    trigger.meta['stepIn'] === true ||
    trigger.meta['coalescible'] === false
  );
}

/**
 * Genuine emergency observation triggers that must `step_in` during an active
 * reasoning/tool turn immediately rather than waiting for turn completion.
 */
function isUrgentStepInObservation(trigger: TriggerEnvelope): boolean {
  if (trigger.sourceKind !== 'observation') return false;
  const rawPriority = trigger.meta['priority'];
  const priority = typeof rawPriority === 'string' ? rawPriority.trim().toLowerCase() : '';
  return (
    priority === 'urgent' ||
    trigger.meta['urgent'] === true ||
    trigger.meta['stepIn'] === true
  );
}

function extractRunTrackKey(entityId: string, trigger: TriggerEnvelope): string {
  for (const key of ['actionSlot', 'slot', 'runChannel', 'channel', 'category', 'behaviorSlot']) {
    const val = readNonEmptyMetaString(trigger.meta, key);
    if (val !== null) {
      return `${entityId}\0${val}`;
    }
  }
  return `${entityId}\0default`;
}

function makeSkippedDetail(
  spec: ResolvedLoopSpec,
  trigger: TriggerEnvelope,
  resultCode = 'skipped',
): TurnExecutionDetail {
  return {
    outcome: makeOutcome({
      turnId: randomUUID(),
      eventId: trigger.eventId,
      loopId: spec.loopId,
      loopKind: spec.loopKind,
      status: 'skipped',
      text: null,
      externalSpeeches: [],
      stepsUsed: 0,
    }),
    state: 'finished',
    requestId: '',
    resultCode,
    expiresAtMs: null,
    actionsExecuted: 0,
    factsCommitted: 0,
  };
}

interface MidTurnInboxItem {
  readonly seq: number;
  readonly scope: EntityScope;
  readonly spec: ResolvedLoopSpec;
  readonly loopCtx: Context;
  readonly trigger: TriggerEnvelope;
  readonly schedulerRequestId: string | null;
  readonly expiresAtMs: number | null;
  readonly callerResolve: (detail: TurnExecutionDetail) => void;
}

interface ExecuteTurnInternalContext {
  readonly loopState: LoopSerialState | null;
  readonly initialAbsorbedItems: readonly MidTurnInboxItem[];
}

interface LoopSerialState {
  readonly entityId: string;
  readonly loopId: string;
  running: boolean;
  acceptingMidTurn: boolean;
  nextInboxSeq: number;
  waitingUser: PendingTurnSlot | null;
  waitingExternal: PendingTurnSlot | null;
  readonly midTurnInbox: MidTurnInboxItem[];
  readonly fifoQueue: FifoQueueItem[];
}

function sortMidTurnInboxItems(items: readonly MidTurnInboxItem[]): MidTurnInboxItem[] {
  return [...items].sort((a, b) => a.trigger.createdAtMs - b.trigger.createdAtMs || a.seq - b.seq);
}

function formatIncomingMessagesBlock(triggers: readonly TriggerEnvelope[]): string {
  let hasUrgentStepIn = false;
  const lines = triggers.map((t) => {
    const rawChannel = t.meta['channel'];
    const channel =
      typeof rawChannel === 'string' && rawChannel.trim() !== ''
        ? rawChannel.trim()
        : t.sourceKind;
    const speaker = t.sourceActorId ?? (t.sourceKind === 'ui-user' ? 'user' : 'external');
    const isUrgent = isUrgentStepInObservation(t);
    if (isUrgent) hasUrgentStepIn = true;
    const urgentTag = isUrgent ? '[URGENT_STEP_IN]' : '';
    const localTime = formatPromptLocalTime(t.createdAtMs);
    const timeTag = localTime !== '' ? `[time=${localTime}]` : '';
    return `- [eventId=${t.eventId}][channel=${channel}][sourceKind=${t.sourceKind}][speaker=${speaker}]${timeTag}[createdAtMs=${t.createdAtMs}]${urgentTag} ${t.content}`;
  });
  const header = hasUrgentStepIn
    ? '[incoming_messages]\n[紧急状况 step_in] 注意：以下标有 [URGENT_STEP_IN] 的观测为紧急突发状况，请优先立即针对该状况快速做出反应与处理。'
    : '[incoming_messages]';
  return `${header}\n${lines.join('\n')}`;
}

function isMidTurnInboxEligible(
  spec: ResolvedLoopSpec,
  trigger: TriggerEnvelope,
  taskTypeOverride: TaskType | undefined,
  isNestedCrossLoopReentry: boolean,
): boolean {
  if (spec.loopId !== 'main' || isNestedCrossLoopReentry || taskTypeOverride !== undefined) {
    return false;
  }
  if (trigger.sourceKind === 'ui-user') return true;
  if (trigger.sourceKind === 'external' && trigger.meta['via'] !== 'test.world.inject' && trigger.meta['channel'] !== 'group') {
    return true;
  }
  return isUrgentStepInObservation(trigger);
}

function isTurnSourceAcceptingMidTurn(
  spec: ResolvedLoopSpec,
  trigger: TriggerEnvelope,
  taskTypeOverride: TaskType | undefined,
  isNestedCrossLoopReentry = false,
): boolean {
  if (
    spec.loopId !== 'main' ||
    isNestedCrossLoopReentry ||
    taskTypeOverride !== undefined ||
    trigger.meta['channel'] === 'group'
  ) {
    return false;
  }
  return (
    trigger.sourceKind === 'ui-user' ||
    trigger.sourceKind === 'external' ||
    trigger.sourceKind === 'observation'
  );
}

function schedulerResultForDetail(detail: TurnExecutionDetail): {
  readonly state: 'finished' | 'cancelled';
  readonly resultCode: SettleResultCode;
} {
  const status = detail.outcome.status;
  if (status === 'halted') {
    return { state: 'cancelled', resultCode: 'cancelled' };
  }
  if (status === 'responded' || status === 'silent' || status === 'skipped') {
    return { state: 'finished', resultCode: 'ok' };
  }
  return {
    state: 'finished',
    resultCode: detail.outcome.errorCode === 'REQUEST_TIMEOUT' ? 'timeout' : 'not_dispatched',
  };
}

function reconcileIncomingMessageInPlace(
  stepMessages: LlmMessage[],
  hookMessages: LlmMessage[],
  originalContent: string,
  claimed: readonly MidTurnInboxItem[],
): void {
  const updatedContent =
    claimed.length > 0
      ? formatIncomingMessagesBlock(claimed.map((item) => item.trigger))
      : null;
  const applyToList = (list: LlmMessage[]): void => {
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const msg = list[i]!;
      if (msg.role === 'user' && msg.content === originalContent) {
        if (updatedContent === null) {
          list.splice(i, 1);
        } else {
          list[i] = { role: 'user', content: updatedContent };
        }
        break;
      }
    }
  };
  applyToList(stepMessages);
  if (hookMessages !== stepMessages) {
    applyToList(hookMessages);
  }
}

interface LoopStackFrame {
  readonly queueKey: string;
  active: boolean;
}

export class EntityLoopRunner {
  readonly #deps: EntityLoopRunnerDeps;
  readonly #loopStates = new Map<string, LoopSerialState>();
  readonly #activeTurns = new Set<ActiveTurnEntry>();
  readonly #runTracks = new Map<string, RunTrackState>();
  readonly #activeLoopStack = new AsyncLocalStorage<readonly LoopStackFrame[]>();
  readonly #playWindowConfig: ResolvedPlaySessionWindowConfig;
  readonly #playWindows = new Map<string, PlaySessionWindowState>();
  readonly #pendingPlayCheckpoints = new Map<string, PendingPlayCheckpoint>();
  readonly #unsubGate: () => void;

  constructor(deps: EntityLoopRunnerDeps) {
    this.#deps = deps;
    this.#playWindowConfig = resolvePlaySessionWindowConfig(deps.playSessionWindow);
    this.#unsubGate = deps.gate.onPhaseChange((phase, faultReason) => {
      if (phase !== 'running') {
        const reason = new WispError(
          gatePhaseToCode(phase),
          `内核阶段切换为 ${phase}${faultReason ? `：${faultReason}` : ''}`,
          { phase },
        );
        this.abortAll(reason);
      }
    });
  }

  #markSupersededRunId(track: RunTrackState, runId: string): void {
    if (runId === '') return;
    if (track.activeRunId === runId) {
      track.activeRunId = null;
    }
    track.supersededRunIds.add(runId);
    if (track.supersededRunIds.size > MAX_TRACKED_SUPERSEDED_RUN_IDS) {
      const oldest = track.supersededRunIds.values().next().value;
      if (oldest !== undefined) {
        track.supersededRunIds.delete(oldest);
      }
    }
  }

  #observeRunMetadata(entityId: string, trigger: TriggerEnvelope): void {
    const meta = trigger.meta;
    const runId = readNonEmptyMetaString(meta, 'runId');
    const explicitLatest = readNonEmptyMetaString(meta, 'latestRunId');
    const explicitLatestSeq = readFiniteMetaNumber(meta, 'latestRunSeq');
    const runSeq = readFiniteMetaNumber(meta, 'runSeq');
    const supersededRunId = readNonEmptyMetaString(meta, 'supersededRunId');
    const previousRunId = readNonEmptyMetaString(meta, 'previousRunId');
    const hasActiveRunKey = Object.hasOwn(meta, 'activeRunId');
    const activeRunId = hasActiveRunKey ? readNonEmptyMetaString(meta, 'activeRunId') : undefined;
    const runStatus =
      readNonEmptyMetaString(meta, 'runStatus') ??
      readNonEmptyMetaString(meta, 'behaviorStatus');

    if (
      runId === null &&
      explicitLatest === null &&
      explicitLatestSeq === null &&
      supersededRunId === null &&
      previousRunId === null &&
      !hasActiveRunKey &&
      runStatus === null
    ) {
      return;
    }

    const trackKey = extractRunTrackKey(entityId, trigger);
    let track = this.#runTracks.get(trackKey);
    if (track === undefined) {
      const entityPrefix = `${entityId}\0`;
      let entityTrackCount = 0;
      let oldestIdleEntityTrackKey: string | null = null;
      let oldestAnyEntityTrackKey: string | null = null;
      for (const [existingKey, existingTrack] of this.#runTracks) {
        if (existingKey.startsWith(entityPrefix)) {
          if (oldestAnyEntityTrackKey === null) oldestAnyEntityTrackKey = existingKey;
          if (existingTrack.activeRunId === null && oldestIdleEntityTrackKey === null) {
            oldestIdleEntityTrackKey = existingKey;
          }
          entityTrackCount += 1;
        }
      }
      const evictKey = oldestIdleEntityTrackKey ?? oldestAnyEntityTrackKey;
      if (entityTrackCount >= MAX_RUN_TRACKS_PER_ENTITY && evictKey !== null) {
        this.#runTracks.delete(evictKey);
      }
      track = {
        latestRunId: null,
        latestRunSeq: null,
        latestRunAtMs: null,
        latestExplicitFallbackAtMs: null,
        explicitLatest: false,
        activeRunId: null,
        supersededRunIds: new Set<string>(),
      };
      this.#runTracks.set(trackKey, track);
    } else {
      // Refresh LRU insertion order within per-entity track cap.
      this.#runTracks.delete(trackKey);
      this.#runTracks.set(trackKey, track);
    }

    if (supersededRunId !== null) {
      this.#markSupersededRunId(track, supersededRunId);
    }
    if (previousRunId !== null) {
      this.#markSupersededRunId(track, previousRunId);
    }

    const runAtMs =
      readFiniteMetaNumber(meta, 'runStartedAtMs') ??
      readFiniteMetaNumber(meta, 'startedAtMs') ??
      trigger.createdAtMs;
    const explicitRunAtMs =
      readFiniteMetaNumber(meta, 'runStartedAtMs') ??
      readFiniteMetaNumber(meta, 'startedAtMs');

    const explicitTimeBelongsToLatest =
      (runId === null || runId === explicitLatest) &&
      (activeRunId === undefined || activeRunId === null || activeRunId === explicitLatest);

    if (explicitLatest !== null) {
      if (track.latestRunId !== explicitLatest) {
        const prevLatestRunAtMs = track.latestRunAtMs;
        if (track.latestRunId !== null) {
          this.#markSupersededRunId(track, track.latestRunId);
        }
        track.latestRunId = explicitLatest;
        track.latestRunSeq = explicitLatestSeq;
        track.explicitLatest = true;
        if (explicitTimeBelongsToLatest && explicitRunAtMs !== null) {
          const prevFloor = prevLatestRunAtMs ?? track.latestExplicitFallbackAtMs;
          track.latestRunAtMs =
            prevFloor === null ? explicitRunAtMs : Math.max(prevFloor, explicitRunAtMs);
          track.latestExplicitFallbackAtMs = null;
        } else {
          track.latestRunAtMs = null;
          const fallbackCandidates = [trigger.createdAtMs];
          if (track.latestExplicitFallbackAtMs !== null) {
            fallbackCandidates.push(track.latestExplicitFallbackAtMs);
          }
          if (prevLatestRunAtMs !== null) {
            fallbackCandidates.push(prevLatestRunAtMs);
          }
          track.latestExplicitFallbackAtMs = Math.max(...fallbackCandidates);
        }
      } else {
        track.explicitLatest = true;
        if (explicitTimeBelongsToLatest && explicitRunAtMs !== null) {
          const prevFloor = track.latestRunAtMs ?? track.latestExplicitFallbackAtMs;
          track.latestRunAtMs =
            prevFloor === null ? explicitRunAtMs : Math.max(prevFloor, explicitRunAtMs);
          track.latestExplicitFallbackAtMs = null;
        } else if (track.latestRunAtMs === null) {
          track.latestExplicitFallbackAtMs =
            track.latestExplicitFallbackAtMs === null
              ? trigger.createdAtMs
              : Math.max(track.latestExplicitFallbackAtMs, trigger.createdAtMs);
        }
      }
    }
    if (explicitLatestSeq !== null) {
      if (track.latestRunSeq === null || explicitLatestSeq > track.latestRunSeq) {
        track.latestRunSeq = explicitLatestSeq;
      }
    }

    const explicitFallbackOlder =
      track.latestRunAtMs === null &&
      track.explicitLatest &&
      track.latestExplicitFallbackAtMs !== null &&
      runAtMs < track.latestExplicitFallbackAtMs;

    let currentRunStale = false;
    if (runId !== null) {
      const sameAsLatest = track.latestRunId !== null && runId === track.latestRunId;
      const alreadyStale =
        track.supersededRunIds.has(runId) ||
        (explicitLatest !== null && runId !== explicitLatest) ||
        (runSeq !== null && explicitLatestSeq !== null && runSeq < explicitLatestSeq) ||
        (runSeq !== null && track.latestRunSeq !== null && runSeq < track.latestRunSeq) ||
        (!sameAsLatest && track.latestRunAtMs !== null && runAtMs < track.latestRunAtMs) ||
        (!sameAsLatest && explicitFallbackOlder) ||
        (track.latestRunId !== null &&
          !sameAsLatest &&
          track.explicitLatest &&
          (track.latestRunAtMs === null || runAtMs <= track.latestRunAtMs) &&
          runStatus !== 'started');

      if (alreadyStale) {
        currentRunStale = true;
        this.#markSupersededRunId(track, runId);
      } else {
        if (track.latestRunId !== null && track.latestRunId !== runId) {
          this.#markSupersededRunId(track, track.latestRunId);
          track.explicitLatest = explicitLatest === runId;
        }
        track.latestRunId = runId;
        if (runSeq !== null && (track.latestRunSeq === null || runSeq > track.latestRunSeq)) {
          track.latestRunSeq = runSeq;
        }
        if (
          explicitRunAtMs === null &&
          sameAsLatest &&
          track.explicitLatest &&
          track.latestRunAtMs === null &&
          track.latestExplicitFallbackAtMs !== null
        ) {
          track.latestExplicitFallbackAtMs = Math.max(
            track.latestExplicitFallbackAtMs,
            trigger.createdAtMs,
          );
        } else {
          const prevFloor = track.latestRunAtMs ?? track.latestExplicitFallbackAtMs;
          const nextRunAtMs = prevFloor === null ? runAtMs : Math.max(prevFloor, runAtMs);
          if (track.latestRunAtMs === null || nextRunAtMs > track.latestRunAtMs) {
            track.latestRunAtMs = nextRunAtMs;
            track.latestExplicitFallbackAtMs = null;
          }
        }
      }
    }

    const runSeqStale =
      (runSeq !== null && explicitLatestSeq !== null && runSeq < explicitLatestSeq) ||
      (runSeq !== null && track.latestRunSeq !== null && runSeq < track.latestRunSeq);

    const activeClearAllowed =
      !currentRunStale &&
      !runSeqStale &&
      (runId === null
        ? (track.latestRunAtMs === null || runAtMs >= track.latestRunAtMs) &&
          !explicitFallbackOlder
        : track.activeRunId === null ||
          track.activeRunId === runId ||
          runId === track.latestRunId);

    if (hasActiveRunKey) {
      if (meta['activeRunId'] === null) {
        if (activeClearAllowed) {
          track.activeRunId = null;
        }
      } else if (activeRunId !== undefined && activeRunId !== null) {
        const sameActiveAsLatest =
          track.latestRunId !== null && activeRunId === track.latestRunId;
        const metaDescribesActive = runId === null || runId === activeRunId;
        const staleAgainstExisting =
          (explicitLatest !== null && activeRunId !== explicitLatest) ||
          (metaDescribesActive &&
            !sameActiveAsLatest &&
            (runSeqStale ||
              (track.latestRunId !== null &&
                ((track.latestRunAtMs !== null && runAtMs < track.latestRunAtMs) ||
                  explicitFallbackOlder ||
                  (track.explicitLatest &&
                    (track.latestRunAtMs === null || runAtMs <= track.latestRunAtMs) &&
                    runStatus !== 'started')))));
        if (staleAgainstExisting) {
          this.#markSupersededRunId(track, activeRunId);
        } else if (
          !track.supersededRunIds.has(activeRunId) &&
          ((metaDescribesActive && !currentRunStale) ||
            (explicitLatest !== null && activeRunId === explicitLatest))
        ) {
          if (explicitLatest === null && track.latestRunId !== activeRunId) {
            if (track.latestRunId !== null) {
              this.#markSupersededRunId(track, track.latestRunId);
            }
            track.latestRunId = activeRunId;
            track.explicitLatest = false;
            track.latestExplicitFallbackAtMs = null;
            if (runSeq !== null && (track.latestRunSeq === null || runSeq > track.latestRunSeq)) {
              track.latestRunSeq = runSeq;
            }
            const prevFloor = track.latestRunAtMs ?? track.latestExplicitFallbackAtMs;
            const nextRunAtMs = prevFloor === null ? runAtMs : Math.max(prevFloor, runAtMs);
            if (track.latestRunAtMs === null || nextRunAtMs > track.latestRunAtMs) {
              track.latestRunAtMs = nextRunAtMs;
              track.latestExplicitFallbackAtMs = null;
            }
          }
          track.activeRunId = activeRunId;
        }
      }
    } else if (runStatus !== null) {
      if (runStatus === 'started' || runStatus === 'running') {
        if (runId !== null && !track.supersededRunIds.has(runId) && !currentRunStale) {
          track.activeRunId = runId;
        }
      } else if (
        runStatus === 'completed' ||
        runStatus === 'finished' ||
        runStatus === 'cancelled' ||
        runStatus === 'aborted' ||
        runStatus === 'failed' ||
        runStatus === 'idle'
      ) {
        if (
          !currentRunStale &&
          !runSeqStale &&
          (track.activeRunId === runId ||
            (runId === null &&
              (track.latestRunAtMs === null || runAtMs >= track.latestRunAtMs) &&
              !explicitFallbackOlder))
        ) {
          track.activeRunId = null;
        }
      }
    }
  }

  #isObservationStaleBeforePrompt(
    entityId: string,
    trigger: TriggerEnvelope,
  ): { readonly stale: boolean; readonly reason?: string } {
    if (trigger.sourceKind !== 'observation') {
      return { stale: false };
    }
    const meta = trigger.meta;
    const expiresAtMs = readFiniteMetaNumber(meta, 'expiresAtMs');
    if (expiresAtMs !== null && this.#deps.clock.wallNow() >= expiresAtMs) {
      return { stale: true, reason: 'observation-expired' };
    }
    if (meta['stale'] === true || meta['superseded'] === true) {
      return { stale: true, reason: 'observation-marked-stale' };
    }

    const runId = readNonEmptyMetaString(meta, 'runId');
    const explicitLatest = readNonEmptyMetaString(meta, 'latestRunId');
    const runSeq = readFiniteMetaNumber(meta, 'runSeq');
    const explicitLatestSeq = readFiniteMetaNumber(meta, 'latestRunSeq');
    const runStatus =
      readNonEmptyMetaString(meta, 'runStatus') ??
      readNonEmptyMetaString(meta, 'behaviorStatus');
    const explicitRunAtMs =
      readFiniteMetaNumber(meta, 'runStartedAtMs') ??
      readFiniteMetaNumber(meta, 'startedAtMs');
    const runAtMs = explicitRunAtMs ?? trigger.createdAtMs;
    const trackKey = extractRunTrackKey(entityId, trigger);
    const track = this.#runTracks.get(trackKey);
    if (track !== undefined) {
      // Refresh LRU insertion order when read during pre-prompt staleness check.
      this.#runTracks.delete(trackKey);
      this.#runTracks.set(trackKey, track);
    }

    if (runId !== null) {
      if (explicitLatest !== null && runId !== explicitLatest) {
        return { stale: true, reason: 'observation-stale-run-id' };
      }
      if (runSeq !== null && explicitLatestSeq !== null && runSeq < explicitLatestSeq) {
        return { stale: true, reason: 'observation-stale-run-seq' };
      }
      if (track !== undefined) {
        const sameAsLatest = track.latestRunId !== null && runId === track.latestRunId;
        if (track.supersededRunIds.has(runId)) {
          return { stale: true, reason: 'observation-superseded-run-id' };
        }
        if (runSeq !== null && track.latestRunSeq !== null && runSeq < track.latestRunSeq) {
          return { stale: true, reason: 'observation-stale-run-seq' };
        }
        if (!sameAsLatest && track.latestRunAtMs !== null && runAtMs < track.latestRunAtMs) {
          return { stale: true, reason: 'observation-older-run-time' };
        }
        if (
          !sameAsLatest &&
          track.latestRunAtMs === null &&
          track.explicitLatest &&
          track.latestExplicitFallbackAtMs !== null &&
          runAtMs < track.latestExplicitFallbackAtMs
        ) {
          return { stale: true, reason: 'observation-older-run-time' };
        }
        if (
          track.latestRunId !== null &&
          !sameAsLatest &&
          track.explicitLatest &&
          (track.latestRunAtMs === null || runAtMs <= track.latestRunAtMs) &&
          runStatus !== 'started'
        ) {
          return { stale: true, reason: 'observation-superseded-by-explicit-latest' };
        }
      }
    }

    if (meta['supersedeIfActive'] === true) {
      const inlineActive = readNonEmptyMetaString(meta, 'activeRunId');
      const inlineActiveSuperseded =
        inlineActive !== null &&
        track !== undefined &&
        track.supersededRunIds.has(inlineActive) &&
        inlineActive !== track.activeRunId;
      if (
        inlineActive !== null &&
        !inlineActiveSuperseded &&
        (runId === null || runId !== inlineActive)
      ) {
        return { stale: true, reason: 'observation-superseded-by-active' };
      }
      if (
        meta['hasActiveBehavior'] === true &&
        (runId === null ||
          (inlineActive === null
            ? track?.activeRunId !== runId
            : inlineActiveSuperseded
              ? track?.activeRunId !== null &&
                track?.activeRunId !== undefined &&
                track.activeRunId !== runId
              : inlineActive !== runId))
      ) {
        return { stale: true, reason: 'observation-superseded-by-active' };
      }
      if (track?.activeRunId !== null && track?.activeRunId !== undefined) {
        if (runId === null || runId !== track.activeRunId) {
          return { stale: true, reason: 'observation-superseded-by-active' };
        }
      } else if (runId === null && trackKey === `${entityId}\0default`) {
        const prefix = `${entityId}\0`;
        for (const [k, t] of this.#runTracks) {
          if (k.startsWith(prefix) && t.activeRunId !== null) {
            return { stale: true, reason: 'observation-superseded-by-active' };
          }
        }
      }
    }

    return { stale: false };
  }

  #isWaitingSlotQueued(requestId: string): boolean {
    if (typeof this.#deps.scheduler.requestState !== 'function') {
      return true;
    }
    return this.#deps.scheduler.requestState(requestId)?.state === 'queued';
  }

  #maxMidTurnInbox(): number {
    const raw = this.#deps.maxMidTurnInbox;
    if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0) {
      return raw;
    }
    return DEFAULT_MAX_MID_TURN_INBOX;
  }

  #maxMidTurnGraceSteps(): number {
    const raw = this.#deps.maxMidTurnGraceSteps;
    if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0) {
      return raw;
    }
    return DEFAULT_MAX_MID_TURN_GRACE_STEPS;
  }

  #makeErrorDetailFromInboxItem(item: MidTurnInboxItem, err: unknown): TurnExecutionDetail {
    const code = errorCode(err);
    const halted = isHaltLikeError(err);
    return {
      outcome: makeOutcome({
        turnId: randomUUID(),
        eventId: item.trigger.eventId,
        loopId: item.spec.loopId,
        loopKind: item.spec.loopKind,
        status: halted ? 'halted' : 'failed',
        text: null,
        externalSpeeches: [],
        stepsUsed: 0,
        errorCode: code,
        errorMessage: errorMessage(err),
      }),
      state: 'finished',
      requestId: item.schedulerRequestId ?? '',
      resultCode: code,
      expiresAtMs: item.expiresAtMs,
      actionsExecuted: 0,
      factsCommitted: 0,
      error: err,
    };
  }

  #rejectMidTurnInbox(state: LoopSerialState, err: unknown, cancelReason: string): void {
    state.acceptingMidTurn = false;
    if (state.midTurnInbox.length === 0) return;
    const items = state.midTurnInbox.splice(0, state.midTurnInbox.length);
    const haltErr = isHaltLikeError(err)
      ? err
      : new WispError('KERNEL_HALTED', errorMessage(err), { entityId: state.entityId });
    for (const item of items) {
      if (item.schedulerRequestId !== null) {
        this.#deps.scheduler.cancel(item.schedulerRequestId, cancelReason);
      }
      item.callerResolve(this.#makeErrorDetailFromInboxItem(item, haltErr));
    }
  }

  #rejectFifoQueue(state: LoopSerialState, err: unknown, cancelReason: string): void {
    if (state.fifoQueue.length === 0) return;
    const items = state.fifoQueue.splice(0, state.fifoQueue.length);
    const haltErr = isHaltLikeError(err)
      ? err
      : new WispError('KERNEL_HALTED', errorMessage(err), { entityId: state.entityId });
    for (const item of items) {
      if (item.schedulerRequestId !== null) {
        this.#deps.scheduler.cancel(item.schedulerRequestId, cancelReason);
      }
      item.settleHalted(haltErr);
    }
  }

  #claimMidTurnInbox(
    state: LoopSerialState,
    candidates: readonly MidTurnInboxItem[],
  ): MidTurnInboxItem[] {
    const stillPresent: MidTurnInboxItem[] = [];
    for (const candidate of candidates) {
      const idx = state.midTurnInbox.indexOf(candidate);
      if (idx >= 0) {
        state.midTurnInbox.splice(idx, 1);
        stillPresent.push(candidate);
      }
    }
    if (stillPresent.length === 0) return [];
    const reqIds = stillPresent
      .map((item) => item.schedulerRequestId)
      .filter((id): id is string => id !== null);
    if (reqIds.length === 0) {
      return sortMidTurnInboxItems(stillPresent);
    }
    const claimedSet = new Set(
      this.#deps.scheduler.claimTurnInboxRequests(state.entityId, reqIds),
    );
    return sortMidTurnInboxItems(
      stillPresent.filter(
        (item) => item.schedulerRequestId === null || claimedSet.has(item.schedulerRequestId),
      ),
    );
  }

  #settleAbsorbedInboxItems(
    items: readonly MidTurnInboxItem[],
    primaryDetail: TurnExecutionDetail,
  ): void {
    if (items.length === 0) return;
    const settled = schedulerResultForDetail(primaryDetail);
    for (const item of items) {
      if (item.schedulerRequestId !== null) {
        this.#deps.scheduler.completeTurnWaitRequest(
          item.schedulerRequestId,
          settled.state,
          settled.resultCode,
        );
      }
      item.callerResolve(
        item.schedulerRequestId !== null
          ? { ...primaryDetail, requestId: item.schedulerRequestId }
          : primaryDetail,
      );
    }
  }

  /** Total active or queued loop turns (used by `Kernel.awaitIdle`). */
  get activeWorkCount(): number {
    return this.#activeTurns.size + this.#loopStates.size;
  }

  /** Whether `(entityId, loopId)` currently has an active or queued turn. */
  isLoopBusy(entityId: string, loopId = 'main'): boolean {
    const state = this.#loopStates.get(makeLoopQueueKey(entityId, loopId));
    if (state === undefined) return false;
    return (
      state.running ||
      state.waitingUser !== null ||
      state.waitingExternal !== null ||
      state.midTurnInbox.length > 0 ||
      state.fifoQueue.length > 0
    );
  }

  /** Clear in-memory bounded Append-Only play session windows (for halt, reset, or tests). */
  resetPlaySessionWindow(entityId?: string): void {
    if (entityId === undefined) {
      this.#playWindows.clear();
      this.#pendingPlayCheckpoints.clear();
      return;
    }
    const prefix = `${entityId}\0`;
    for (const k of [...this.#playWindows.keys()]) {
      if (k.startsWith(prefix)) this.#playWindows.delete(k);
    }
    for (const k of [...this.#pendingPlayCheckpoints.keys()]) {
      if (k.startsWith(prefix)) this.#pendingPlayCheckpoints.delete(k);
    }
  }

  /** Return a bound `LoopTurnExecutor` function suitable for `EntityScopeManager.setTurnExecutor`. */
  asExecutor(): LoopTurnExecutor {
    return (scope, spec, loopCtx, input) => this.executeTurn(scope, spec, loopCtx, input);
  }

  /** Abort all active turns and clear pending turn-level wait slots across all entities and loops. */
  abortAll(reason?: unknown): void {
    const err =
      reason ?? new WispError('KERNEL_HALTED', '内核已急停，中止活跃循环回合');
    const cancelReason = errorMessage(err);
    for (const state of this.#loopStates.values()) {
      this.#rejectMidTurnInbox(state, err, cancelReason);
      this.#rejectFifoQueue(state, err, cancelReason);
      if (state.waitingUser !== null) {
        const waiter = state.waitingUser;
        state.waitingUser = null;
        this.#deps.scheduler.cancel(waiter.requestId, cancelReason);
      }
      if (state.waitingExternal !== null) {
        const latest = state.waitingExternal;
        state.waitingExternal = null;
        this.#deps.scheduler.cancel(latest.requestId, cancelReason);
        latest.settleHalted?.(err);
      }
    }
    for (const entry of [...this.#activeTurns]) {
      if (!entry.controller.signal.aborted) {
        entry.controller.abort(err);
      }
    }
    this.#runTracks.clear();
    this.resetPlaySessionWindow();
  }

  /** Abort all active turns and clear pending wait slots belonging to a specific entity. */
  abortEntity(entityId: string, reason?: unknown): void {
    const err =
      reason ??
      new WispError('ENTITY_UNAVAILABLE', `实体不可用，中止活跃循环回合：${entityId}`, {
        entityId,
      });
    const cancelReason = errorMessage(err);
    for (const state of this.#loopStates.values()) {
      if (state.entityId !== entityId) continue;
      this.#rejectMidTurnInbox(state, err, cancelReason);
      this.#rejectFifoQueue(state, err, cancelReason);
      if (state.waitingUser !== null) {
        const waiter = state.waitingUser;
        state.waitingUser = null;
        this.#deps.scheduler.cancel(waiter.requestId, cancelReason);
      }
      if (state.waitingExternal !== null) {
        const latest = state.waitingExternal;
        state.waitingExternal = null;
        this.#deps.scheduler.cancel(latest.requestId, cancelReason);
        latest.settleHalted?.(err);
      }
    }
    for (const entry of [...this.#activeTurns]) {
      if (entry.entityId === entityId && !entry.controller.signal.aborted) {
        entry.controller.abort(err);
      }
    }
    const trackPrefix = `${entityId}\0`;
    for (const k of [...this.#runTracks.keys()]) {
      if (k.startsWith(trackPrefix)) {
        this.#runTracks.delete(k);
      }
    }
    this.resetPlaySessionWindow(entityId);
  }

  /** Detach gate listeners and abort any remaining in-flight turns. */
  dispose(): void {
    this.#unsubGate();
    this.abortAll(new WispError('KERNEL_STOPPING', 'EntityLoopRunner 已销毁'));
    this.#runTracks.clear();
    this.resetPlaySessionWindow();
  }

  /**
   * Execute a single turn on `(scope.entityId, spec.loopId)`.
   *
   * Turns targeting the same `(entityId, loopId)` serialize cleanly via a
   * per-loop queue, while turns on different loops under the same entity run
   * concurrently. Re-entrant calls back into an already-active loop on the
   * current async call chain (such as `A -> B -> A` peer `terminal-reply`)
   * bypass the self-queue to prevent deadlock.
   */
  async executeTurn(
    scope: EntityScope,
    spec: ResolvedLoopSpec,
    loopCtx: Context,
    input: TriggerInput,
  ): Promise<TurnOutcome> {
    const detail = await this.executeTurnDetailed(scope, spec, loopCtx, input);
    return detail.outcome;
  }

  /**
   * Execute a turn and return extended control-plane metadata (such as
   * `requestId`, `queued` state, `expiresAtMs`, `actionsExecuted`,
   * `factsCommitted`, and original `WispError` for RPC callers).
   *
   * Enforces strict turn-level mutual exclusion per `(entityId, loopId)`:
   * even when `options.returnOnQueued === true`, a second turn for the same
   * `(entityId, 'main')` NEVER enters `#executeTurnInternal` concurrently
   * while Turn 1 is executing LLM steps, async tools, or commit hooks.
   */
  executeTurnDetailed(
    scope: EntityScope,
    spec: ResolvedLoopSpec,
    loopCtx: Context,
    input: TriggerInput,
    options: ExecuteTurnOptions = {},
  ): Promise<TurnExecutionDetail> {
    const queueKey = makeLoopQueueKey(scope.entityId, spec.loopId);
    const activeStack = this.#activeLoopStack.getStore();
    const activeFrames = activeStack?.filter((f) => f.active) ?? [];
    const topActive =
      activeFrames.length > 0 ? activeFrames[activeFrames.length - 1] : undefined;
    const isNestedCrossLoopReentry =
      topActive !== undefined &&
      topActive.queueKey !== queueKey &&
      activeFrames.some((f) => f.queueKey === queueKey);

    const startTurn = (
      stackBase: readonly LoopStackFrame[] | undefined,
      supportReturnOnQueued: boolean,
      internalCtx?: ExecuteTurnInternalContext,
    ): { readonly callerPromise: Promise<TurnExecutionDetail>; readonly settledPromise: Promise<unknown> } => {
      const frame: LoopStackFrame = { queueKey, active: true };
      const nextStack: readonly LoopStackFrame[] = [
        ...(stackBase ?? []).filter((f) => f.active),
        frame,
      ];
      const runWithFrame = (
        onQueuedCb?: (detail: TurnExecutionDetail) => void,
      ): Promise<TurnExecutionDetail> =>
        this.#activeLoopStack.run(nextStack, async () => {
          try {
            return await this.#executeTurnInternal(
              scope,
              spec,
              loopCtx,
              input,
              onQueuedCb,
              options.taskTypeOverride,
              internalCtx,
            );
          } finally {
            frame.active = false;
          }
        });

      if (!supportReturnOnQueued) {
        const turnPromise = runWithFrame(undefined);
        return { callerPromise: turnPromise, settledPromise: turnPromise };
      }

      let resolveQueued: ((detail: TurnExecutionDetail) => void) | null = null;
      const queuedPromise = new Promise<TurnExecutionDetail>((resolve) => {
        resolveQueued = resolve;
      });
      const turnPromise = runWithFrame((queuedDetail) => {
        resolveQueued?.(queuedDetail);
      });
      // Prevent unhandled rejection when queued turn continues in background.
      turnPromise.catch(() => undefined);
      return {
        callerPromise: Promise.race([turnPromise, queuedPromise]),
        settledPromise: turnPromise,
      };
    };

    // R2-F4: Only true cross-loop re-entrant nested calls (e.g. A -> B -> A peer terminal-reply)
    // bypass the turn mutex; leaked async contexts (timers/sockets/post-turn callbacks) or direct
    // self-callbacks on the same active loop NEVER bypass serialization.
    if (isNestedCrossLoopReentry) {
      return startTurn(activeFrames, options.returnOnQueued === true).callerPromise;
    }

    const previewTriggerForStart = normalizeTriggerInput(input, {
      defaultTaskType: spec.lane === 'background' ? spec.defaultTaskType : undefined,
      defaultMaxSteps: spec.maxStepsPerTurn,
      nowMs: this.#deps.clock.wallNow(),
    });
    const turnAcceptsMidTurn = isTurnSourceAcceptingMidTurn(
      spec,
      previewTriggerForStart,
      options.taskTypeOverride,
      false,
    );

    let loopState = this.#loopStates.get(queueKey);
    if (loopState === undefined) {
      loopState = {
        entityId: scope.entityId,
        loopId: spec.loopId,
        running: false,
        acceptingMidTurn: false,
        nextInboxSeq: 0,
        waitingUser: null,
        waitingExternal: null,
        midTurnInbox: [],
        fifoQueue: [],
      };
      this.#loopStates.set(queueKey, loopState);
    }

    const obsPreStaleCheck =
      spec.loopId === 'main'
        ? this.#isObservationStaleBeforePrompt(scope.entityId, previewTriggerForStart)
        : { stale: false as const };
    const obsPreStale = obsPreStaleCheck.stale;
    const effectiveEntryTaskType: TaskType =
      options.taskTypeOverride ?? previewTriggerForStart.taskType;
    const observeMainRunMetadataIfFresh = (): void => {
      if (spec.loopId !== 'main' || obsPreStale) return;
      if (!this.#checkLiveness(scope.entityId, null).ok) return;
      this.#observeRunMetadata(scope.entityId, previewTriggerForStart);
    };

    if (!loopState.running) {
      observeMainRunMetadataIfFresh();
      loopState.running = true;
      loopState.acceptingMidTurn = turnAcceptsMidTurn;
      const { callerPromise, settledPromise } = startTurn(
        activeFrames,
        options.returnOnQueued === true,
        {
          loopState: spec.loopId === 'main' ? loopState : null,
          initialAbsorbedItems: [],
        },
      );
      void settledPromise.finally(() => {
        this.#drainLoop(queueKey);
      });
      return callerPromise;
    }

    // Loop is currently busy with an active turn on `(entityId, loopId)`.
    if (
      obsPreStale &&
      previewTriggerForStart.sourceKind === 'observation' &&
      (options.returnOnQueued !== true ||
        effectiveEntryTaskType === 'external' ||
        effectiveEntryTaskType === 'user')
    ) {
      const entryCheck = this.#checkLiveness(scope.entityId, null);
      if (!entryCheck.ok) {
        return Promise.resolve({
          outcome: makeOutcome({
            turnId: randomUUID(),
            eventId: previewTriggerForStart.eventId,
            loopId: spec.loopId,
            loopKind: spec.loopKind,
            status: 'halted',
            text: null,
            externalSpeeches: [],
            stepsUsed: 0,
            errorCode: entryCheck.code,
            errorMessage: entryCheck.reason,
          }),
          state: 'finished',
          requestId: '',
          resultCode: entryCheck.code,
          expiresAtMs: null,
          actionsExecuted: 0,
          factsCommitted: 0,
          error: new WispError(entryCheck.code, entryCheck.reason, { entityId: scope.entityId }),
        });
      }
      return Promise.resolve(
        makeSkippedDetail(spec, previewTriggerForStart, obsPreStaleCheck.reason ?? 'stale'),
      );
    }

    observeMainRunMetadataIfFresh();
    const obsCoalesceKey = obsPreStale
      ? null
      : getObservationCoalesceKey(previewTriggerForStart);
    const obsHighPriority = isHighPriorityObservation(previewTriggerForStart);
    const canCoalesceWith = (existingKey: string | null, existingHigh: boolean): boolean =>
      obsCoalesceKey !== null &&
      existingKey === obsCoalesceKey &&
      !existingHigh;
    if (spec.loopId === 'main') {
      const previewTrigger = previewTriggerForStart;
      if (isMidTurnInboxEligible(spec, previewTrigger, options.taskTypeOverride, false)) {
        const turnId = randomUUID();
        const entryCheck = this.#checkLiveness(scope.entityId, null);
        if (!entryCheck.ok) {
          return Promise.resolve({
            outcome: makeOutcome({
              turnId,
              eventId: previewTrigger.eventId,
              loopId: spec.loopId,
              loopKind: spec.loopKind,
              status: 'halted',
              text: null,
              externalSpeeches: [],
              stepsUsed: 0,
              errorCode: entryCheck.code,
              errorMessage: entryCheck.reason,
            }),
            state: 'finished',
            requestId: '',
            resultCode: entryCheck.code,
            expiresAtMs: null,
            actionsExecuted: 0,
            factsCommitted: 0,
            error: new WispError(entryCheck.code, entryCheck.reason, { entityId: scope.entityId }),
          });
        }

        const maxInbox = this.#maxMidTurnInbox();
        if (loopState.midTurnInbox.length >= maxInbox) {
          const fullErr = new WispError(
            'MID_TURN_QUEUE_FULL',
            `步间消息队列已满（上限 ${maxInbox}）`,
            { entityId: scope.entityId, maxMidTurnInbox: maxInbox },
          );
          return Promise.resolve({
            outcome: makeOutcome({
              turnId,
              eventId: previewTrigger.eventId,
              loopId: spec.loopId,
              loopKind: spec.loopKind,
              status: 'failed',
              text: null,
              externalSpeeches: [],
              stepsUsed: 0,
              errorCode: 'MID_TURN_QUEUE_FULL',
              errorMessage: fullErr.message,
            }),
            state: 'finished',
            requestId: '',
            resultCode: 'MID_TURN_QUEUE_FULL',
            expiresAtMs: null,
            actionsExecuted: 0,
            factsCommitted: 0,
            error: fullErr,
          });
        }

        const inboxTaskType: 'user' | 'external' =
          previewTrigger.sourceKind === 'ui-user' ? 'user' : 'external';
        const providerId = spec.modelOverride?.providerId ?? scope.config.model.providerId;
        let resolveItem!: (detail: TurnExecutionDetail) => void;
        const itemPromise = new Promise<TurnExecutionDetail>((resolve) => {
          resolveItem = resolve;
        });

        let itemRef: MidTurnInboxItem | null = null;
        const removeInboxItemSync = (): void => {
          if (itemRef === null) return;
          const idx = loopState.midTurnInbox.indexOf(itemRef);
          if (idx >= 0) {
            loopState.midTurnInbox.splice(idx, 1);
          }
        };
        let inboxSlot: {
          readonly requestId: string;
          readonly expiresAtMs: number | null;
          readonly done: Promise<void>;
        };
        try {
          inboxSlot = this.#deps.scheduler.enqueueTurnInboxSlot({
            entityId: scope.entityId,
            taskType: inboxTaskType,
            providerId,
            entityPolicy: this.#deps.getEntityPolicy(scope.entityId),
            onTimeout: removeInboxItemSync,
            onCancel: removeInboxItemSync,
          });
        } catch (err: unknown) {
          const code = errorCode(err);
          return Promise.resolve({
            outcome: makeOutcome({
              turnId,
              eventId: previewTrigger.eventId,
              loopId: spec.loopId,
              loopKind: spec.loopKind,
              status: isHaltLikeError(err) ? 'halted' : 'failed',
              text: null,
              externalSpeeches: [],
              stepsUsed: 0,
              errorCode: code,
              errorMessage: errorMessage(err),
            }),
            state: 'finished',
            requestId: '',
            resultCode: code,
            expiresAtMs: null,
            actionsExecuted: 0,
            factsCommitted: 0,
            error: err,
          });
        }

        const item: MidTurnInboxItem = {
          seq: loopState.nextInboxSeq++,
          scope,
          spec,
          loopCtx,
          trigger: previewTrigger,
          schedulerRequestId: inboxSlot.requestId,
          expiresAtMs: inboxSlot.expiresAtMs,
          callerResolve: resolveItem,
        };
        itemRef = item;
        loopState.midTurnInbox.push(item);

        inboxSlot.done.catch((err: unknown) => {
          const idx = loopState.midTurnInbox.indexOf(item);
          if (idx >= 0) {
            loopState.midTurnInbox.splice(idx, 1);
          }
          resolveItem(this.#makeErrorDetailFromInboxItem(item, err));
        });

        if (options.returnOnQueued === true) {
          return Promise.resolve({
            outcome: makeOutcome({
              turnId,
              eventId: previewTrigger.eventId,
              loopId: spec.loopId,
              loopKind: spec.loopKind,
              status: 'skipped',
              text: null,
              externalSpeeches: [],
              stepsUsed: 0,
            }),
            state: 'queued',
            requestId: inboxSlot.requestId,
            resultCode: 'queued',
            expiresAtMs: inboxSlot.expiresAtMs,
            actionsExecuted: 0,
            factsCommitted: 0,
          });
        }

        return itemPromise;
      }
    }

    if (options.returnOnQueued === true && spec.loopId === 'main') {
      const turnId = randomUUID();
      const previewTrigger = previewTriggerForStart;
      const entryCheck = this.#checkLiveness(scope.entityId, null);
      if (!entryCheck.ok) {
        return Promise.resolve({
          outcome: makeOutcome({
            turnId,
            eventId: previewTrigger.eventId,
            loopId: spec.loopId,
            loopKind: spec.loopKind,
            status: 'halted',
            text: null,
            externalSpeeches: [],
            stepsUsed: 0,
            errorCode: entryCheck.code,
            errorMessage: entryCheck.reason,
          }),
          state: 'finished',
          requestId: '',
          resultCode: entryCheck.code,
          expiresAtMs: null,
          actionsExecuted: 0,
          factsCommitted: 0,
          error: new WispError(entryCheck.code, entryCheck.reason, { entityId: scope.entityId }),
        });
      }

      const effectiveTaskType: TaskType = options.taskTypeOverride ?? previewTrigger.taskType;
      const providerId = spec.modelOverride?.providerId ?? scope.config.model.providerId;
      const waitTaskType: 'user' | 'external' =
        effectiveTaskType === 'user' ? 'user' : 'external';
      const fifoCap = Math.max(16, this.#maxMidTurnInbox() * 2);
      const settleCoalescedFifoItems = (): void => {
        if (obsCoalesceKey === null) return;
        for (let i = loopState.fifoQueue.length - 1; i >= 0; i -= 1) {
          const item = loopState.fifoQueue[i]!;
          if (canCoalesceWith(item.coalesceKey, item.highPriority)) {
            loopState.fifoQueue.splice(i, 1);
            item.settleSkipped();
            break;
          }
        }
      };

      // Protect queued highPriority / coalescible:false waitingExternal from being evicted by subsequent
      // returnOnQueued:true calls (skip low-priority observations regardless of coalesceKey; spill second
      // high-priority/non-coalescible or external messages cleanly into scheduler-tracked fifoQueue).
      if (
        effectiveTaskType === 'external' &&
        loopState.waitingExternal !== null &&
        !canCoalesceWith(loopState.waitingExternal.coalesceKey, loopState.waitingExternal.highPriority) &&
        this.#isWaitingSlotQueued(loopState.waitingExternal.requestId) &&
        (loopState.waitingExternal.highPriority ||
          loopState.waitingExternal.trigger.meta['coalescible'] === false)
      ) {
        if (previewTrigger.sourceKind === 'observation' && !obsHighPriority) {
          return Promise.resolve(makeSkippedDetail(spec, previewTrigger, 'coalesced'));
        }
        let existingFifoIdx = -1;
        if (obsCoalesceKey !== null) {
          for (let i = loopState.fifoQueue.length - 1; i >= 0; i -= 1) {
            const existingFifo = loopState.fifoQueue[i]!;
            if (canCoalesceWith(existingFifo.coalesceKey, existingFifo.highPriority)) {
              existingFifoIdx = i;
              break;
            }
          }
        }
        if (existingFifoIdx === -1 && loopState.fifoQueue.length >= fifoCap) {
          return Promise.resolve(makeSkippedDetail(spec, previewTrigger, 'QUEUE_FULL'));
        }
        let queuedFifoItem!: FifoQueueItem;
        let spillSlot: {
          readonly requestId: string;
          readonly expiresAtMs: number | null;
          readonly done: Promise<void>;
        };
        try {
          spillSlot = this.#deps.scheduler.enqueueTurnInboxSlot({
            entityId: scope.entityId,
            taskType: 'external',
            providerId,
            entityPolicy: this.#deps.getEntityPolicy(scope.entityId),
            onCancel: () => {
              const idx = loopState.fifoQueue.indexOf(queuedFifoItem);
              if (idx >= 0) {
                loopState.fifoQueue.splice(idx, 1);
              }
            },
          });
        } catch (err: unknown) {
          const code = errorCode(err);
          return Promise.resolve({
            outcome: makeOutcome({
              turnId,
              eventId: previewTrigger.eventId,
              loopId: spec.loopId,
              loopKind: spec.loopKind,
              status: isHaltLikeError(err) ? 'halted' : 'failed',
              text: null,
              externalSpeeches: [],
              stepsUsed: 0,
              errorCode: code,
              errorMessage: errorMessage(err),
            }),
            state: 'finished',
            requestId: '',
            resultCode: code,
            expiresAtMs: null,
            actionsExecuted: 0,
            factsCommitted: 0,
            error: err,
          });
        }
        spillSlot.done.catch(() => {});
        queuedFifoItem = {
          acceptMidTurn: turnAcceptsMidTurn,
          trigger: previewTriggerForStart,
          coalesceKey: obsCoalesceKey,
          highPriority: obsHighPriority,
          schedulerRequestId: spillSlot.requestId,
          settleSkipped: () => {
            this.#deps.scheduler.cancel(spillSlot.requestId, 'coalesced');
          },
          settleHalted: (err) => {
            this.#deps.scheduler.cancel(spillSlot.requestId, errorMessage(err));
          },
          run: async () => {
            const { callerPromise, settledPromise } = startTurn(
              undefined,
              false,
              {
                loopState: spec.loopId === 'main' ? loopState : null,
                initialAbsorbedItems: [],
              },
            );
            try {
              const detail = await callerPromise;
              const settled = schedulerResultForDetail(detail);
              this.#deps.scheduler.completeTurnWaitRequest(
                spillSlot.requestId,
                settled.state,
                settled.resultCode,
              );
            } catch {
              this.#deps.scheduler.completeTurnWaitRequest(
                spillSlot.requestId,
                'cancelled',
                'cancelled',
              );
            } finally {
              await settledPromise.catch(() => undefined);
            }
          },
        };
        if (existingFifoIdx !== -1) {
          const existingFifo = loopState.fifoQueue[existingFifoIdx]!;
          loopState.fifoQueue[existingFifoIdx] = queuedFifoItem;
          existingFifo.settleSkipped();
        } else {
          loopState.fifoQueue.push(queuedFifoItem);
        }
        return Promise.resolve({
          outcome: makeOutcome({
            turnId,
            eventId: previewTrigger.eventId,
            loopId: spec.loopId,
            loopKind: spec.loopKind,
            status: 'skipped',
            text: null,
            externalSpeeches: [],
            stepsUsed: 0,
          }),
          state: 'queued',
          requestId: spillSlot.requestId,
          resultCode: 'queued',
          expiresAtMs: spillSlot.expiresAtMs,
          actionsExecuted: 0,
          factsCommitted: 0,
        });
      }
      if (
        effectiveTaskType === 'external' &&
        loopState.waitingExternal !== null &&
        canCoalesceWith(loopState.waitingExternal.coalesceKey, loopState.waitingExternal.highPriority) &&
        this.#isWaitingSlotQueued(loopState.waitingExternal.requestId)
      ) {
        settleCoalescedFifoItems();
        const existingSlot = loopState.waitingExternal;
        existingSlot.settleSuperseded?.();
        existingSlot.acceptMidTurn = turnAcceptsMidTurn;
        existingSlot.trigger = previewTrigger;
        existingSlot.highPriority = obsHighPriority;
        existingSlot.superseded = false;
        existingSlot.haltedError = undefined;
        existingSlot.settleSuperseded = undefined;
        existingSlot.settleHalted = undefined;
        existingSlot.run = async () => {
          const frame: LoopStackFrame = { queueKey, active: true };
          try {
            const detail = await this.#activeLoopStack.run([frame], async () => {
              try {
                return await this.#executeTurnInternal(
                  scope,
                  spec,
                  loopCtx,
                  input,
                  undefined,
                  options.taskTypeOverride,
                  {
                    loopState: spec.loopId === 'main' ? loopState : null,
                    initialAbsorbedItems: [],
                  },
                );
              } finally {
                frame.active = false;
              }
            });
            const settled = schedulerResultForDetail(detail);
            this.#deps.scheduler.completeTurnWaitRequest(
              existingSlot.requestId,
              settled.state,
              settled.resultCode,
            );
          } catch {
            this.#deps.scheduler.completeTurnWaitRequest(
              existingSlot.requestId,
              'cancelled',
              'cancelled',
            );
          }
        };
        return Promise.resolve({
          outcome: makeOutcome({
            turnId,
            eventId: previewTrigger.eventId,
            loopId: spec.loopId,
            loopKind: spec.loopKind,
            status: 'skipped',
            text: null,
            externalSpeeches: [],
            stepsUsed: 0,
          }),
          state: 'queued',
          requestId: existingSlot.requestId,
          resultCode: 'queued',
          expiresAtMs: existingSlot.expiresAtMs,
          actionsExecuted: 0,
          factsCommitted: 0,
        });
      }

      // Snapshot previous waitingExternal state BEFORE enqueueTurnWaitSlot synchronously marks #latestExternal cancelled as SUPERSEDED.
      const prevExternalBeforeEnqueue =
        effectiveTaskType === 'external' ? loopState.waitingExternal : null;
      const prevExternalStateBeforeEnqueue =
        prevExternalBeforeEnqueue !== null
          ? this.#deps.scheduler.requestState?.(prevExternalBeforeEnqueue.requestId)?.state
          : undefined;
      let waitSlot: {
        readonly requestId: string;
        readonly expiresAtMs: number | null;
        readonly done: Promise<void>;
      };
      try {
        waitSlot = this.#deps.scheduler.enqueueTurnWaitSlot({
          entityId: scope.entityId,
          taskType: effectiveTaskType,
          providerId,
          entityPolicy: this.#deps.getEntityPolicy(scope.entityId),
        });
      } catch (err: unknown) {
        const code = errorCode(err);
        return Promise.resolve({
          outcome: makeOutcome({
            turnId,
            eventId: previewTrigger.eventId,
            loopId: spec.loopId,
            loopKind: spec.loopKind,
            status: isHaltLikeError(err) ? 'halted' : 'failed',
            text: null,
            externalSpeeches: [],
            stepsUsed: 0,
            errorCode: code,
            errorMessage: errorMessage(err),
          }),
          state: 'finished',
          requestId: '',
          resultCode: code,
          expiresAtMs: null,
          actionsExecuted: 0,
          factsCommitted: 0,
          error: err,
        });
      }

      // Defer FIFO coalescing until scheduler wait-slot admission succeeds so failures never drop both items.
      settleCoalescedFifoItems();

      const pendingSlot: PendingTurnSlot = {
        requestId: waitSlot.requestId,
        taskType: waitTaskType,
        acceptMidTurn: turnAcceptsMidTurn,
        trigger: previewTrigger,
        coalesceKey: obsCoalesceKey,
        highPriority: obsHighPriority,
        expiresAtMs: waitSlot.expiresAtMs,
        superseded: false,
        run: async () => {
          const frame: LoopStackFrame = { queueKey, active: true };
          try {
            const detail = await this.#activeLoopStack.run([frame], async () => {
              try {
                return await this.#executeTurnInternal(
                  scope,
                  spec,
                  loopCtx,
                  input,
                  undefined,
                  options.taskTypeOverride,
                  {
                    loopState: spec.loopId === 'main' ? loopState : null,
                    initialAbsorbedItems: [],
                  },
                );
              } finally {
                frame.active = false;
              }
            });
            const settled = schedulerResultForDetail(detail);
            this.#deps.scheduler.completeTurnWaitRequest(
              waitSlot.requestId,
              settled.state,
              settled.resultCode,
            );
          } catch {
            this.#deps.scheduler.completeTurnWaitRequest(
              waitSlot.requestId,
              'cancelled',
              'cancelled',
            );
          }
        },
      };

      waitSlot.done.catch((err: unknown) => {
        if (
          errorCode(err) !== 'SUPERSEDED' &&
          !pendingSlot.superseded &&
          loopState.waitingExternal === pendingSlot
        ) {
          pendingSlot.haltedError = err;
          pendingSlot.settleHalted?.(err);
          pendingSlot.settleHalted = undefined;
          pendingSlot.settleSuperseded = undefined;
        }
      });

      if (waitTaskType === 'user') {
        loopState.waitingUser = pendingSlot;
      } else if (effectiveTaskType === 'external') {
        if (loopState.waitingExternal !== null) {
          const prev = loopState.waitingExternal;
          const prevState =
            prev === prevExternalBeforeEnqueue
              ? prevExternalStateBeforeEnqueue
              : this.#deps.scheduler.requestState?.(prev.requestId)?.state;
          if (prevState === 'cancelled' || prev.haltedError !== undefined) {
            const haltErr =
              prev.haltedError ??
              new WispError('KERNEL_HALTED', '等待槽已取消', { entityId: scope.entityId });
            prev.settleHalted?.(haltErr);
            prev.settleHalted = undefined;
            prev.settleSuperseded = undefined;
          } else {
            prev.superseded = true;
            prev.settleSuperseded?.();
          }
        }
        loopState.waitingExternal = pendingSlot;
      }

      return Promise.resolve({
        outcome: makeOutcome({
          turnId,
          eventId: previewTrigger.eventId,
          loopId: spec.loopId,
          loopKind: spec.loopKind,
          status: 'skipped',
          text: null,
          externalSpeeches: [],
          stepsUsed: 0,
        }),
        state: 'queued',
        requestId: waitSlot.requestId,
        resultCode: 'queued',
        expiresAtMs: waitSlot.expiresAtMs,
        actionsExecuted: 0,
        factsCommitted: 0,
      });
    }

    if (
      obsCoalesceKey !== null &&
      loopState.waitingExternal !== null &&
      canCoalesceWith(loopState.waitingExternal.coalesceKey, loopState.waitingExternal.highPriority) &&
      this.#isWaitingSlotQueued(loopState.waitingExternal.requestId)
    ) {
      const existingSlot = loopState.waitingExternal;
      return new Promise<TurnExecutionDetail>((resolve, reject) => {
        let settledCaller = false;
        const settleOnce = (detail: TurnExecutionDetail): void => {
          if (settledCaller) return;
          settledCaller = true;
          resolve(detail);
        };
        const rejectOnce = (err: unknown): void => {
          if (settledCaller) return;
          settledCaller = true;
          reject(err);
        };
        existingSlot.settleSuperseded?.();
        existingSlot.acceptMidTurn = turnAcceptsMidTurn;
        existingSlot.trigger = previewTriggerForStart;
        existingSlot.highPriority = obsHighPriority;
        existingSlot.superseded = false;
        existingSlot.haltedError = undefined;
        existingSlot.settleSuperseded = () => {
          settleOnce(makeSkippedDetail(spec, previewTriggerForStart, 'coalesced'));
        };
        existingSlot.settleHalted = (err: unknown) => {
          settleOnce({
            outcome: makeOutcome({
              turnId: randomUUID(),
              eventId: previewTriggerForStart.eventId,
              loopId: spec.loopId,
              loopKind: spec.loopKind,
              status: 'halted',
              text: null,
              externalSpeeches: [],
              stepsUsed: 0,
              errorCode: errorCode(err),
              errorMessage: errorMessage(err),
            }),
            state: 'finished',
            requestId: existingSlot.requestId,
            resultCode: errorCode(err),
            expiresAtMs: existingSlot.expiresAtMs,
            actionsExecuted: 0,
            factsCommitted: 0,
            error: err,
          });
        };
        existingSlot.run = async () => {
          const { callerPromise, settledPromise } = startTurn(
            undefined,
            false,
            {
              loopState: spec.loopId === 'main' ? loopState : null,
              initialAbsorbedItems: [],
            },
          );
          callerPromise.then(
            (detail) => {
              const settled = schedulerResultForDetail(detail);
              this.#deps.scheduler.completeTurnWaitRequest(
                existingSlot.requestId,
                settled.state,
                settled.resultCode,
              );
              settleOnce(detail);
            },
            (err) => {
              this.#deps.scheduler.completeTurnWaitRequest(
                existingSlot.requestId,
                'cancelled',
                'cancelled',
              );
              rejectOnce(err);
            },
          );
          await settledPromise.catch(() => undefined);
        };
      });
    }

    return new Promise<TurnExecutionDetail>((resolve, reject) => {
      let settledCaller = false;
      const settleSkipped = (): void => {
        if (settledCaller) return;
        settledCaller = true;
        resolve(makeSkippedDetail(spec, previewTriggerForStart, 'coalesced'));
      };
      const settleHalted = (err: unknown): void => {
        if (settledCaller) return;
        settledCaller = true;
        const code = errorCode(err);
        resolve({
          outcome: makeOutcome({
            turnId: randomUUID(),
            eventId: previewTriggerForStart.eventId,
            loopId: spec.loopId,
            loopKind: spec.loopKind,
            status: 'halted',
            text: null,
            externalSpeeches: [],
            stepsUsed: 0,
            errorCode: code,
            errorMessage: errorMessage(err),
          }),
          state: 'finished',
          requestId: '',
          resultCode: code,
          expiresAtMs: null,
          actionsExecuted: 0,
          factsCommitted: 0,
          error: err,
        });
      };
      const fifoCap = Math.max(16, this.#maxMidTurnInbox() * 2);
      const newItem: FifoQueueItem = {
        acceptMidTurn: turnAcceptsMidTurn,
        trigger: previewTriggerForStart,
        coalesceKey: obsCoalesceKey,
        highPriority: obsHighPriority,
        schedulerRequestId: null,
        settleSkipped,
        settleHalted,
        run: async () => {
          const { callerPromise, settledPromise } = startTurn(
            undefined,
            options.returnOnQueued === true,
            {
              loopState: spec.loopId === 'main' ? loopState : null,
              initialAbsorbedItems: [],
            },
          );
          callerPromise.then(
            (detail) => {
              if (!settledCaller) {
                settledCaller = true;
                resolve(detail);
              }
            },
            (err) => {
              if (!settledCaller) {
                settledCaller = true;
                reject(err);
              }
            },
          );
          await settledPromise.catch(() => undefined);
        },
      };

      let existingFifoIdx = -1;
      if (obsCoalesceKey !== null) {
        for (let i = loopState.fifoQueue.length - 1; i >= 0; i -= 1) {
          const existing = loopState.fifoQueue[i]!;
          if (canCoalesceWith(existing.coalesceKey, existing.highPriority)) {
            existingFifoIdx = i;
            break;
          }
        }
      }
      if (existingFifoIdx !== -1) {
        const existing = loopState.fifoQueue[existingFifoIdx]!;
        loopState.fifoQueue[existingFifoIdx] = newItem;
        existing.settleSkipped();
        return;
      }
      if (loopState.fifoQueue.length >= fifoCap) {
        settledCaller = true;
        resolve(makeSkippedDetail(spec, previewTriggerForStart, 'QUEUE_FULL'));
        return;
      }
      loopState.fifoQueue.push(newItem);
    });
  }

  #drainLoop(queueKey: string): void {
    const state = this.#loopStates.get(queueKey);
    if (state === undefined) return;

    while (state.midTurnInbox.length > 0) {
      const sorted = sortMidTurnInboxItems(state.midTurnInbox);
      const claimedPrimary = this.#claimMidTurnInbox(state, [sorted[0]!]);
      if (claimedPrimary.length === 0) continue;

      const primary = claimedPrimary[0]!;
      state.acceptingMidTurn = isTurnSourceAcceptingMidTurn(
        primary.spec,
        primary.trigger,
        undefined,
      );
      const frame: LoopStackFrame = { queueKey, active: true };
      void this.#activeLoopStack
        .run([frame], async () => {
          try {
            const detail = await this.#executeTurnInternal(
              primary.scope,
              primary.spec,
              primary.loopCtx,
              primary.trigger,
              undefined,
              undefined,
              {
                loopState: state,
                initialAbsorbedItems: [],
              },
            );
            if (primary.schedulerRequestId !== null) {
              const settled = schedulerResultForDetail(detail);
              this.#deps.scheduler.completeTurnWaitRequest(
                primary.schedulerRequestId,
                settled.state,
                settled.resultCode,
              );
            }
            primary.callerResolve(
              primary.schedulerRequestId !== null
                ? { ...detail, requestId: primary.schedulerRequestId }
                : detail,
            );
          } catch (err: unknown) {
            if (primary.schedulerRequestId !== null) {
              this.#deps.scheduler.completeTurnWaitRequest(
                primary.schedulerRequestId,
                'cancelled',
                'cancelled',
              );
            }
            primary.callerResolve(this.#makeErrorDetailFromInboxItem(primary, err));
          } finally {
            frame.active = false;
          }
        })
        .finally(() => {
          this.#drainLoop(queueKey);
        });
      return;
    }

    while (state.waitingUser !== null) {
      const slot = state.waitingUser;
      state.waitingUser = null;
      if (this.#deps.scheduler.claimTurnWaitSlot(state.entityId, slot.requestId, 'user')) {
        state.acceptingMidTurn = slot.acceptMidTurn;
        void slot.run().finally(() => {
          this.#drainLoop(queueKey);
        });
        return;
      }
    }

    while (state.waitingExternal !== null) {
      const slot = state.waitingExternal;
      state.waitingExternal = null;
      if (this.#deps.scheduler.claimTurnWaitSlot(state.entityId, slot.requestId, 'external')) {
        state.acceptingMidTurn = slot.acceptMidTurn;
        void slot.run().finally(() => {
          this.#drainLoop(queueKey);
        });
        return;
      }
      if (!slot.superseded) {
        const reqState = this.#deps.scheduler.requestState?.(slot.requestId);
        if (
          slot.haltedError !== undefined ||
          (reqState !== undefined && reqState.state === 'cancelled')
        ) {
          const haltErr =
            slot.haltedError ??
            new WispError('KERNEL_HALTED', '外部等待槽已取消或超时', {
              requestId: slot.requestId,
            });
          slot.settleHalted?.(haltErr);
          slot.settleHalted = undefined;
          slot.settleSuperseded = undefined;
          continue;
        }
      }
      slot.settleSuperseded?.();
    }

    while (state.fifoQueue.length > 0) {
      const nextFifo = state.fifoQueue.shift()!;
      if (
        nextFifo.schedulerRequestId !== null &&
        this.#deps.scheduler.claimTurnInboxRequests(state.entityId, [nextFifo.schedulerRequestId])
          .length === 0
      ) {
        continue;
      }
      state.acceptingMidTurn = nextFifo.acceptMidTurn;
      void nextFifo.run().finally(() => {
        this.#drainLoop(queueKey);
      });
      return;
    }

    state.acceptingMidTurn = false;
    state.running = false;
    this.#loopStates.delete(queueKey);
  }

  #checkLiveness(
    entityId: string,
    stamp: WorkStamp | null,
    signal?: AbortSignal,
  ): LivenessCheck {
    try {
      this.#deps.gate.assertAdmitting('entity-loop');
    } catch (err: unknown) {
      return {
        ok: false,
        code: errorCode(err),
        reason: errorMessage(err),
      };
    }

    if (!this.#deps.isEntityActive(entityId)) {
      return {
        ok: false,
        code: 'ENTITY_UNAVAILABLE',
        reason: `实体不可用或正在删除：${entityId}`,
      };
    }

    if (stamp !== null) {
      const stampCheck = normalizeStampCheck(this.#deps.isCurrentStamp(stamp));
      if (!stampCheck.ok) {
        return {
          ok: false,
          code: 'STALE_WORK_STAMP',
          reason: stampCheck.reason ?? `工作戳已过期：${entityId}`,
        };
      }
    }

    if (signal?.aborted) {
      return {
        ok: false,
        code: isHaltLikeError(signal.reason) ? errorCode(signal.reason) : 'KERNEL_HALTED',
        reason: errorMessage(signal.reason ?? '循环回合已中止'),
      };
    }

    return { ok: true };
  }

  async #executeTurnInternal(
    scope: EntityScope,
    spec: ResolvedLoopSpec,
    loopCtx: Context,
    input: TriggerInput,
    onQueued?: (detail: TurnExecutionDetail) => void,
    taskTypeOverride?: TaskType,
    internalCtx?: ExecuteTurnInternalContext,
  ): Promise<TurnExecutionDetail> {
    const loopState = internalCtx?.loopState ?? null;
    const absorbedItems: MidTurnInboxItem[] = sortMidTurnInboxItems(
      internalCtx?.initialAbsorbedItems ?? [],
    );

    let detail: TurnExecutionDetail;
    try {
      detail = await this.#runTurnExecution(
        scope,
        spec,
        loopCtx,
        input,
        onQueued,
        taskTypeOverride,
        loopState,
        absorbedItems,
      );
    } catch (err: unknown) {
      const code = errorCode(err);
      const halted = isHaltLikeError(err);
      const fallbackTurnId = randomUUID();
      let eventIdFallback: string = fallbackTurnId;
      try {
        eventIdFallback = normalizeTriggerInput(input, {
          defaultTaskType: spec.lane === 'background' ? spec.defaultTaskType : undefined,
          defaultMaxSteps: spec.maxStepsPerTurn,
          nowMs: this.#deps.clock.wallNow(),
        }).eventId;
      } catch {
        // use generated fallback UUID if input normalization failed
      }
      detail = {
        outcome: makeOutcome({
          turnId: fallbackTurnId,
          eventId: eventIdFallback,
          loopId: spec.loopId,
          loopKind: spec.loopKind,
          status: halted ? 'halted' : 'failed',
          text: null,
          externalSpeeches: [],
          stepsUsed: 0,
          errorCode: code,
          errorMessage: errorMessage(err),
        }),
        state: 'finished',
        requestId: '',
        resultCode: code,
        expiresAtMs: null,
        actionsExecuted: 0,
        factsCommitted: 0,
        error: err,
      };
    } finally {
      if (loopState !== null) {
        loopState.acceptingMidTurn = false;
      }
    }

    if (
      detail.outcome.status === 'halted' &&
      loopState !== null &&
      (!this.#deps.gate.running || !this.#deps.isEntityActive(scope.entityId))
    ) {
      const rejectErr =
        detail.error ??
        new WispError(
          detail.outcome.errorCode ?? 'KERNEL_HALTED',
          detail.outcome.errorMessage ?? '内核已中止',
          { entityId: scope.entityId },
        );
      this.#rejectMidTurnInbox(loopState, rejectErr, errorMessage(rejectErr));
    }

    this.#settleAbsorbedInboxItems(absorbedItems, detail);
    return detail;
  }

  async #runTurnExecution(
    scope: EntityScope,
    spec: ResolvedLoopSpec,
    loopCtx: Context,
    input: TriggerInput,
    onQueued: ((detail: TurnExecutionDetail) => void) | undefined,
    taskTypeOverride: TaskType | undefined,
    loopState: LoopSerialState | null,
    absorbedItems: MidTurnInboxItem[],
  ): Promise<TurnExecutionDetail> {
    const turnId = randomUUID();

    // ---------------------------------------------------------------------
    // Step 1: Normalize TriggerEnvelope, check Gate & entity active, capture WorkStamp
    // ---------------------------------------------------------------------
    let trigger = normalizeTriggerInput(input, {
      defaultTaskType: spec.lane === 'background' ? spec.defaultTaskType : undefined,
      defaultMaxSteps: spec.maxStepsPerTurn,
      nowMs: this.#deps.clock.wallNow(),
    });
    let primaryStartedAllowSilence = trigger.allowSilence;
    const acceptMidTurn =
      loopState !== null && isTurnSourceAcceptingMidTurn(spec, trigger, taskTypeOverride);
    if (loopState !== null) {
      loopState.acceptingMidTurn = acceptMidTurn;
    }

    let liveTraceStarted = false;
    let liveTraceFinalHint = '';
    const liveTrace = this.#deps.liveTrace;

    const makeStepDeltaHandler = (stepIdx: number): ((delta: LlmStreamDelta) => void) | undefined => {
      if (liveTrace === undefined) return undefined;
      const streamingToolNames = new Map<number, string>();
      const streamingToolArgs = new Map<number, string>();
      const streamingUiSayEmitted = new Map<number, number>();
      return (delta: LlmStreamDelta): void => {
        if (delta.kind === 'reset') {
          streamingToolNames.clear();
          streamingToolArgs.clear();
          streamingUiSayEmitted.clear();
          liveTrace.resetStep(scope.entityId, turnId, stepIdx);
          return;
        }
        if (delta.kind === 'reasoning') {
          liveTrace.pushDelta(scope.entityId, turnId, stepIdx, 'reasoning', delta.text);
          return;
        }
        if (delta.kind === 'text') {
          liveTrace.pushDelta(scope.entityId, turnId, stepIdx, 'text', delta.text);
          return;
        }
        if (delta.kind === 'tool-call') {
          if (delta.name !== undefined && delta.name !== '') {
            streamingToolNames.set(delta.index, delta.name);
          }
          if (delta.argsDelta !== undefined && delta.argsDelta !== '') {
            const prev = streamingToolArgs.get(delta.index) ?? '';
            const next = prev + delta.argsDelta;
            streamingToolArgs.set(delta.index, next);
            const toolName = streamingToolNames.get(delta.index);
            if (toolName === UI_SAY_TOOL_NAME) {
              const extracted = extractPartialJsonStringField(next, 'text');
              const alreadyLen = streamingUiSayEmitted.get(delta.index) ?? 0;
              if (extracted.length > alreadyLen) {
                const suffix = extracted.slice(alreadyLen);
                streamingUiSayEmitted.set(delta.index, extracted.length);
                liveTrace.pushDelta(scope.entityId, turnId, stepIdx, 'reply', suffix);
              }
            }
          }
        }
      };
    };

    const wrapDetail = (
      outcome: TurnOutcome,
      extra: {
        readonly state?: 'finished' | 'queued' | 'recorded';
        readonly requestId?: string;
        readonly resultCode?: string;
        readonly expiresAtMs?: number | null;
        readonly actionsExecuted?: number;
        readonly factsCommitted?: number;
        readonly error?: unknown;
      } = {},
    ): TurnExecutionDetail => {
      if (liveTrace !== undefined && liveTraceStarted && extra.state !== 'queued') {
        const finalStatus =
          outcome.status === 'responded' || outcome.status === 'silent'
            ? 'completed'
            : outcome.status === 'halted'
              ? 'aborted'
              : 'failed';
        const finalText =
          outcome.text !== null && outcome.text.trim() !== ''
            ? outcome.text
            : spec.commitMode === 'side-effect-only' && liveTraceFinalHint.trim() !== ''
              ? liveTraceFinalHint.trim()
              : null;
        liveTrace.endTurn({
          entityId: scope.entityId,
          turnId,
          status: finalStatus,
          finishedAtMs: this.#deps.clock.wallNow(),
          finalText,
          errorMessage: outcome.errorMessage ?? null,
        });
      }
      return {
        outcome,
        state: extra.state ?? 'finished',
        requestId: extra.requestId ?? '',
        resultCode:
          extra.resultCode ??
          (outcome.status === 'responded' || outcome.status === 'silent'
            ? 'ok'
            : outcome.status === 'skipped'
              ? 'skipped'
              : (outcome.errorCode ?? 'failed')),
        expiresAtMs: extra.expiresAtMs ?? null,
        actionsExecuted: extra.actionsExecuted ?? 0,
        factsCommitted: extra.factsCommitted ?? 0,
        ...(extra.error !== undefined ? { error: extra.error } : {}),
      };
    };

    const entryCheck = this.#checkLiveness(scope.entityId, null);
    if (!entryCheck.ok) {
      return wrapDetail(
        makeOutcome({
          turnId,
          eventId: trigger.eventId,
          loopId: spec.loopId,
          loopKind: spec.loopKind,
          status: 'halted',
          text: null,
          externalSpeeches: [],
          stepsUsed: 0,
          errorCode: entryCheck.code,
          errorMessage: entryCheck.reason,
        }),
        { error: new WispError(entryCheck.code, entryCheck.reason, { entityId: scope.entityId }) },
      );
    }

    let stamp: WorkStamp;
    try {
      stamp = this.#deps.getWorkStamp(scope.entityId);
    } catch (err: unknown) {
      return wrapDetail(
        makeOutcome({
          turnId,
          eventId: trigger.eventId,
          loopId: spec.loopId,
          loopKind: spec.loopKind,
          status: isHaltLikeError(err) ? 'halted' : 'failed',
          text: null,
          externalSpeeches: [],
          stepsUsed: 0,
          errorCode: errorCode(err),
          errorMessage: errorMessage(err),
        }),
        { error: err },
      );
    }

    const turnAbort = new AbortController();
    let cleanupSpecSignal: (() => void) | null = null;
    if (spec.signal !== undefined) {
      const abortFromSpec = (): void => {
        if (!turnAbort.signal.aborted) {
          turnAbort.abort(
            new WispError('KERNEL_HALTED', '循环已取消', {
              entityId: scope.entityId,
              loopId: spec.loopId,
              reason: 'loop_cancelled',
            }),
          );
        }
      };
      if (spec.signal.aborted) {
        abortFromSpec();
      } else {
        spec.signal.addEventListener('abort', abortFromSpec, { once: true });
        cleanupSpecSignal = () => spec.signal?.removeEventListener('abort', abortFromSpec);
      }
    }
    const activeEntry: ActiveTurnEntry = {
      turnId,
      entityId: scope.entityId,
      loopId: spec.loopId,
      controller: turnAbort,
    };
    this.#activeTurns.add(activeEntry);

    // Link loop/scope disposal to immediate turn abort.
    let disposeScopeAbortHook: (() => void) | null = null;
    if (loopCtx.fiber.uid !== null) {
      const disposeEffect = loopCtx.effect(() => {
        return () => {
          if (!turnAbort.signal.aborted) {
            turnAbort.abort(
              new WispError(
                'ENTITY_UNAVAILABLE',
                `实体循环已释放：${scope.entityId}/${spec.loopId}`,
                { entityId: scope.entityId, loopId: spec.loopId },
              ),
            );
          }
        };
      }, `wisp.turn(${scope.entityId}:${spec.loopId}:${turnId})`);
      disposeScopeAbortHook = () => {
        void disposeEffect();
      };
    }

    const externalSpeeches: ExternalSpeechRecord[] = [];
    let stepsUsed = 0;
    let actionsExecuted = 0;
    let factsCommitted = 0;
    let lastRequestId: string | null = null;
    let lastUsage: Usage | null = null;
    let lastSegments: readonly SegmentMeter[] = [];
    let lastSentMessages: readonly LlmMessage[] = [];
    let lastRawResponse = '';
    let lastRawReasoning: string | null = null;
    let eventRecorded = trigger.meta['eventRecorded'] === true;

    /**
     * 本轮已采集的推理轨迹（`captureReasoning` 开关）。
     *
     * 声明在 `recordTranscript` 之前：后者要读它决定是否带 `reasoningSteps`。
     *
     * **每步读取一次开关**，因此：
     *   - 回合中途打开 → 从打开那一步开始记录，之前的步骤不会补记（没有数据可补）；
     *   - 回合中途关闭 → 之后的步骤不再追加，已记录的照常落盘（它们真的发生过）。
     * 这是任务书 §2.3 第 2 条"仅收集该开启时刻之后实际发生的 step"的落地。
     */
    const capturedReasoningSteps: ReasoningTraceStep[] = [];

    const recordAuditEventBestEffort = async (disposition: string): Promise<void> => {
      if (eventRecorded || spec.commitMode !== 'chat-turn') return;
      try {
        await scope.memory.append({
          kind: 'event',
          eventId: trigger.eventId,
          sourceKind: trigger.sourceKind,
          sourceActorId: trigger.sourceActorId,
          sourceRef: {
            loopId: spec.loopId,
            loopKind: spec.loopKind,
            ...trigger.meta,
          },
          payload: { text: trigger.content },
          createdAtMs: this.#deps.clock.wallNow(),
          disposition,
        });
        eventRecorded = true;
      } catch {
        /* audit write failure must not mask primary error */
      }
    };

    let lastProviderId = spec.modelOverride?.providerId ?? scope.config.model.providerId;
    let lastModelId = spec.modelOverride?.modelId ?? scope.config.model.modelId;
    let lastTaskType: TaskType = taskTypeOverride ?? trigger.taskType;
    let lastReasoningEffort: ReasoningEffort | null =
      scope.config.model.params.reasoningEffort ?? null;

    const recordTranscript = async (
      taskTypeVal: TaskType,
      providerIdVal: string,
      modelIdVal: string,
      resultCodeVal: string,
      rawRespVal: string,
      isFailure: boolean,
      /**
       * 失败态的 requestId 兜底。
       *
       * `lastRequestId` 只在**拿到了** `ScheduledResult` 时才赋值；而调度层在
       * 预检失败 / provider_error 时是直接抛错的，那条路径上 `lastRequestId` 仍是 null。
       * 若只认 `lastRequestId`，失败转录（含最有排障价值的「思考到一半就没额度」）
       * 会被静默丢弃。这里允许调用方从错误对象上带出 requestId。
       */
      requestIdFallback?: string | null,
    ): Promise<void> => {
      const effectiveRequestId =
        (isFailure ? (requestIdFallback ?? lastRequestId) : (lastRequestId ?? requestIdFallback)) ??
        null;
      if (this.#deps.recorder === undefined || effectiveRequestId === null) return;
      // 只在**真的采集到东西**时才带这个键：关闭态下 JSON 里完全不出现 `reasoningSteps`，
      // 磁盘格式与既有测试零差异（这是向后兼容的核心断言）。
      const capturedSteps = capturedReasoningSteps;
      const reasoningStepsField: {
        readonly reasoningSteps?: readonly ReasoningTraceStep[];
      } = capturedSteps.length === 0 ? {} : { reasoningSteps: [...capturedSteps] };
      const write = async (): Promise<void> => {
        await this.#deps.recorder!.record(scope.entityId, {
          schemaVersion: 1,
          bootId: this.#deps.bootId ?? stamp.bootId,
          requestId: effectiveRequestId,
          entityId: scope.entityId,
          taskType: taskTypeVal,
          loopId: spec.loopId,
          loopKind: spec.loopKind,
          lane: spec.lane,
          providerId: providerIdVal,
          modelId: modelIdVal,
          paramsSnapshot: {
            ...scope.config.model.params,
            reasoningEffort: lastReasoningEffort,
          },
          configVersion: stamp.configVersion,
          runEpoch: stamp.runEpoch,
          controlEpoch: stamp.controlEpoch,
          personaFingerprint: stamp.personaFingerprint,
          systemConstraintsVersion: this.#deps.systemConstraintsVersion ?? '',
          assemblyOrderVersion: this.#deps.assemblyOrderVersion ?? '',
          meter: PROMPT_METER,
          sentEventIds: [trigger.eventId, ...absorbedItems.map((item) => item.trigger.eventId)],
          resultCode: resultCodeVal,
          usage: lastUsage,
          prompt: formatMessagesForTranscript(lastSentMessages),
          rawResponse: isFailure ? boundTranscriptSnippet(rawRespVal) : rawRespVal,
          segments: lastSegments,
          recordedAtMs: this.#deps.clock.wallNow(),
          ...reasoningStepsField,
        });
        if (!isFailure) {
          this.#deps.recorder!.countCall(resultCodeVal);
        }
      };
      if (isFailure) {
        try {
          await write();
        } catch {
          /* failure transcript write must not mask original error */
        }
      } else {
        await write();
      }
    };

    let cancelledTranscriptWritten = false;
    const captureReasoningNow = (): boolean =>
      spec.captureReasoning === true || this.#deps.shouldCaptureReasoning?.() === true;
    const recordCancelledReasoningIfCallerSignal = async (): Promise<void> => {
      if (
        cancelledTranscriptWritten ||
        spec.signal?.aborted !== true ||
        capturedReasoningSteps.length === 0
      ) {
        return;
      }
      if (!this.#checkLiveness(scope.entityId, stamp).ok) return;
      cancelledTranscriptWritten = true;
      await recordTranscript(
        lastTaskType,
        lastProviderId,
        lastModelId,
        'cancelled',
        '循环已取消',
        true,
        lastRequestId,
      );
    };

    try {
      // ---------------------------------------------------------------------
      // Step 2 (Hook 1): `agent/pre-turn`
      // ---------------------------------------------------------------------
      const peekedPreTurnTriggers =
        acceptMidTurn && loopState !== null && loopState.acceptingMidTurn
          ? sortMidTurnInboxItems(loopState.midTurnInbox).map((item) => item.trigger)
          : [];
      let preTurnState: PreTurnState = {
        scope,
        loopId: spec.loopId,
        loopKind: spec.loopKind,
        turnId,
        trigger,
        ...(peekedPreTurnTriggers.length > 0
          ? { absorbedTriggers: peekedPreTurnTriggers }
          : {}),
        skip: false,
      };
      preTurnState = await runPipeline(loopCtx, 'agent/pre-turn', preTurnState);
      trigger = preTurnState.trigger;
      primaryStartedAllowSilence = trigger.allowSilence;

      if (preTurnState.skip) {
        return wrapDetail(
          makeOutcome({
            turnId,
            eventId: trigger.eventId,
            loopId: spec.loopId,
            loopKind: spec.loopKind,
            status: 'skipped',
            text: null,
            externalSpeeches: [],
            stepsUsed: 0,
          }),
          {
            state: preTurnState.skipReason === 'peer-terminal-reply' ? 'recorded' : 'finished',
            resultCode:
              preTurnState.skipReason === 'peer-terminal-reply' ? 'terminal-recorded' : 'skipped',
          },
        );
      }

      const staleCheck = this.#isObservationStaleBeforePrompt(scope.entityId, trigger);
      if (staleCheck.stale) {
        return wrapDetail(
          makeOutcome({
            turnId,
            eventId: trigger.eventId,
            loopId: spec.loopId,
            loopKind: spec.loopKind,
            status: 'skipped',
            text: null,
            externalSpeeches: [],
            stepsUsed: 0,
          }),
          {
            state: 'finished',
            resultCode: staleCheck.reason ?? 'skipped',
          },
        );
      }
      this.#observeRunMetadata(scope.entityId, trigger);

      if (trigger.allowSilence && absorbedItems.some((item) => !item.trigger.allowSilence)) {
        trigger = {
          ...trigger,
          allowSilence: false,
          meta: Object.freeze({ ...trigger.meta, escalatedByUiUser: true }),
        };
      }

      const afterPreTurnCheck = this.#checkLiveness(scope.entityId, stamp, turnAbort.signal);
      if (!afterPreTurnCheck.ok) {
        return wrapDetail(
          makeOutcome({
            turnId,
            eventId: trigger.eventId,
            loopId: spec.loopId,
            loopKind: spec.loopKind,
            status: 'halted',
            text: null,
            externalSpeeches: [],
            stepsUsed: 0,
            errorCode: afterPreTurnCheck.code,
            errorMessage: afterPreTurnCheck.reason,
          }),
          {
            error: new WispError(afterPreTurnCheck.code, afterPreTurnCheck.reason, {
              entityId: scope.entityId,
            }),
          },
        );
      }

      // ---------------------------------------------------------------------
      // Step 3: Resolve effective loop parameters & multi-step state
      // ---------------------------------------------------------------------
      //
      // `providerId` / `modelId` 是**本回合实际会被调用**的那一组（含
      // `spec.modelOverride`）。上下文预算必须按它们的真实窗口算：拿实体绑定
      // 模型的窗口去算一个被 override 成小窗口模型的回合，等于放行一个上游
      // 必然拒绝的请求。
      const providerId = spec.modelOverride?.providerId ?? scope.config.model.providerId;
      const modelId = spec.modelOverride?.modelId ?? scope.config.model.modelId;
      if (liveTrace !== undefined) {
        const actorPrefix =
          trigger.sourceActorId !== null &&
          trigger.sourceActorId.trim() !== '' &&
          trigger.sourceKind !== 'ui-user' &&
          !trigger.content.startsWith(trigger.sourceActorId.trim())
            ? `${trigger.sourceActorId.trim()}: `
            : '';
        const rawSummary =
          trigger.content.trim() !== ''
            ? `${actorPrefix}${trigger.content.trim()}`
            : trigger.sourceKind === 'observation'
              ? '世界自主观察'
              : trigger.sourceKind === 'schedule'
                ? '定时巡检'
                : trigger.sourceKind;
        liveTrace.startTurn({
          turnId,
          entityId: scope.entityId,
          loopId: spec.loopId,
          loopKind: spec.loopKind,
          ...(spec.displayName !== undefined ? { displayName: spec.displayName } : {}),
          sourceKind: trigger.sourceKind,
          triggerSummary: rawSummary,
          modelId,
          startedAtMs: this.#deps.clock.wallNow(),
        });
        liveTraceStarted = true;
      }
      const modelParams = scope.config.model.params;
      const maxBaseSteps = trigger.maxStepsPerTurn;
      const maxGraceSteps = this.#maxMidTurnGraceSteps();
      let currentMaxSteps = maxBaseSteps;
      let graceStepsUsed = 0;
      let stopDueToBudget = false;
      let requiredSpeechIndex = trigger.allowSilence ? -1 : 0;
      const commitMode = spec.commitMode;
      const lane: SchedulerLane = spec.lane;
      const taskType: TaskType = taskTypeOverride ?? trigger.taskType;
      lastTaskType = taskType;
      const allowBackgroundIdle = lane === 'background' && taskType === 'idle';
      const includePersona = spec.includePersona ?? true;
      const includeRecentChat =
        (spec.includeRecentChat ?? true) && trigger.meta['includeRecentChat'] !== false;
      const boundProviderId = scope.config.model.providerId;
      const boundModelId = scope.config.model.modelId;
      // 有效窗口：结合 `spec.modelOverride` 与实体绑定上限算本回合基线。
      //
      // ⚠️ 这里算出的只是**回合开始时的基线**。`step/pre-llm` 钩子（自主巡检的
      // `autonomyModelOverride`）可以在步内把 `stepPreState.providerId/modelId`
      // 改成另一个模型；那个模型的窗口才是该步真正该遵守的上限。所以
      // `#resolveStepContextWindow` 会在**每次真正提交前**按实际
      // provider/model 重新解析一次；而这里在回合开始前复用同一解析规则，
      // 避免 `spec.modelOverride` 指向小窗口模型而实体显式配了 1M 时，Step 3
      // 先按 1M 组装然后被 `#stepBudget` 钳小导致误触 CONTEXT_BUDGET_FAILURE。
      const entityContextWindowTokens = this.#resolveStepContextWindow({
        scope,
        providerId,
        modelId,
        explicitContextWindowTokens: modelParams.contextWindowTokens,
        fallbackTokens: FALLBACK_CONTEXT_WINDOW_TOKENS,
        boundProviderId,
        boundModelId,
      });
      const policyMaxInputTokens = this.#deps.maxInputTokens ?? null;
      const hasPolicyCap =
        policyMaxInputTokens !== null &&
        Number.isFinite(policyMaxInputTokens) &&
        policyMaxInputTokens > 0 &&
        policyMaxInputTokens < entityContextWindowTokens;
      const maxInputTokens = hasPolicyCap
        ? policyMaxInputTokens
        : entityContextWindowTokens;
      const budgetSource: 'entity' | 'policy' = hasPolicyCap ? 'policy' : 'entity';
      const allowedToolSet =
        spec.allowedTools !== undefined ? new Set(spec.allowedTools) : null;
      const turnToolCallCounts = new Map<string, number>();
      const readModeToolNames = new Set<string>();

      const activeSpeechToolName =
        typeof trigger.meta['activeSpeechToolName'] === 'string' &&
        trigger.meta['activeSpeechToolName'].trim() !== ''
          ? trigger.meta['activeSpeechToolName'].trim()
          : null;

      const stepMessages: LlmMessage[] = [];
      const deferredNotes: string[] = [];
      let concluded = false;
      let concludedSilent = false;
      let abortedByStepHook = false;
      let speechCorrectionCount = 0;
      let lastStepHadNoToolCalls = false;
      let lastBaseMessages: LlmMessage[] = [];
      let lastVisibleTools: ToolSchema[] = [];
      lastProviderId = providerId;
      lastModelId = modelId;
      let lastMaxOutputTokens = modelParams.maxOutputTokens;
      let lastBudgetTokens = maxInputTokens;
      let lastDynamicMap = new Map<string, DynamicProviderEntrySnapshot>();
      const deltaSectionsByMsg = new Map<LlmMessage, DynamicProviderDeltaPart[]>();
      let lastDeferredCount = 0;
      const queueKey = makeLoopQueueKey(scope.entityId, spec.loopId);
      let playWindowEligible = false;
      let activePlayWindowKey: PlaySessionWindowKey | null = null;
      let usedPlayWindowContinuation = false;
      let startingFreshPlayWindow = false;
      let turnPlayDeltaMessage: LlmMessage | null = null;
      let turnPlayNewMemorySnippets: readonly string[] = [];
      let turnPlaySeedMemorySnippets: readonly string[] = [];
      let lastStepFinalAssistantMsg: LlmMessage | null = null;
      let lastStepReportedInputTokens = 0;
      const appendReasoningStep = (
        phase: ReasoningTracePhase,
        stepIndex: number,
        scheduled: ScheduledResult,
        providerIdValue: string,
        modelIdValue: string,
      ): void => {
        if (!captureReasoningNow()) return;
        const toolCalls = scheduled.toolCalls ?? [];
        capturedReasoningSteps.push(
          buildReasoningTraceStep({
            step: stepIndex,
            requestId: scheduled.requestId,
            phase,
            providerId: providerIdValue,
            modelId: modelIdValue,
            reasoning: scheduled.reasoning ?? null,
            assistantText: scheduled.rawText ?? '',
            toolCalls: toolCalls.map((tc) => ({
              callId: tc.callId,
              name: tc.name,
              arguments: tc.arguments,
              ...(tc.rawArguments === undefined ? {} : { rawArguments: tc.rawArguments }),
              ...(tc.parseError === undefined ? {} : { parseError: tc.parseError }),
            })),
            stopReason:
              scheduled.stopReason ?? (toolCalls.length > 0 ? 'tool_use' : 'end_turn'),
            usage: scheduled.usage,
            recordedAtMs: this.#deps.clock.wallNow(),
          }),
        );
      };
      /**
       * 失败路径的兜底：网关在抛错前可能已经把推理片段挂在内部 WeakMap 上
       * （典型：推理耗尽 max_tokens → 空响应）。把它也变成一条轨迹步，
       * 否则"思考到一半就没额度"这个最有排障价值的情形反而没有记录。
       */
      const appendFailureReasoningStep = (
        phase: ReasoningTracePhase,
        stepIndex: number,
        err: unknown,
        providerIdValue: string,
        modelIdValue: string,
      ): void => {
        if (!captureReasoningNow()) return;
        const captured = readInternalCapturedReasoning(err);
        if (captured === null || captured === '') return;
        const errReqId =
          err instanceof WispError && typeof err.data['requestId'] === 'string'
            ? (err.data['requestId'] as string)
            : (lastRequestId ?? '');
        capturedReasoningSteps.push(
          buildReasoningTraceStep({
            step: stepIndex,
            requestId: errReqId,
            phase,
            providerId: providerIdValue,
            modelId: modelIdValue,
            reasoning: captured,
            assistantText: '',
            toolCalls: [],
            stopReason: 'error',
            usage: null,
            recordedAtMs: this.#deps.clock.wallNow(),
          }),
        );
      };

      // Lazily ensure the provenance `events` row exists before any mid-turn tool
      // writes `fact` / `profile_upsert` rows referencing `trigger.eventId`
      // (required by SQLite FOREIGN KEY constraint). Caller MUST hold `commitFence`.
      let provenancePromise: Promise<void> | null = null;
      const ensureProvenanceEventLocked = async (): Promise<void> => {
        if (eventRecorded) return;
        if (provenancePromise !== null) {
          await provenancePromise;
          return;
        }
        provenancePromise = (async () => {
          if (eventRecorded) return;
          const check = this.#checkLiveness(scope.entityId, stamp, turnAbort.signal);
          if (!check.ok) {
            throw new WispError(check.code, check.reason, { entityId: scope.entityId });
          }
          await scope.memory.append({
            kind: 'event',
            eventId: trigger.eventId,
            sourceKind: trigger.sourceKind,
            sourceActorId: trigger.sourceActorId,
            sourceRef: {
              loopId: spec.loopId,
              loopKind: spec.loopKind,
              ...trigger.meta,
            },
            payload: { text: trigger.content },
            createdAtMs: trigger.createdAtMs,
            disposition: commitMode === 'side-effect-only' ? 'background-side-effect' : 'accepted',
          });
          eventRecorded = true;
        })();
        try {
          await provenancePromise;
        } catch (err: unknown) {
          provenancePromise = null;
          throw err;
        }
      };

      const toolMemoryHandle: MemoryHandleView = this.#createProvenanceMemoryHandle(
        scope.memory,
        scope.entityId,
        stamp,
        turnAbort.signal,
        trigger.eventId,
        ensureProvenanceEventLocked,
      );

      const makeToolExecContext = (call: ToolCall): ToolExecContext => ({
        entityId: scope.entityId,
        loopId: spec.loopId,
        loopKind: spec.loopKind,
        turnId,
        callId: call.callId,
        trigger,
        ...(absorbedItems.length > 0
          ? { absorbedTriggers: Object.freeze(absorbedItems.map((item) => item.trigger)) }
          : {}),
        stamp,
        signal: turnAbort.signal,
        memory: toolMemoryHandle,
        concludeTurn: (opts) => {
          const alreadyNonSilent = concluded && !concludedSilent;
          concluded = true;
          if (opts?.silent === true) {
            const minSpeechIdx = Math.max(0, requiredSpeechIndex);
            if (externalSpeeches.length <= minSpeechIdx && !alreadyNonSilent) {
              concludedSilent = true;
            }
            return;
          }
          concludedSilent = false;
        },
        deferContext: (note) => {
          if (typeof note === 'string' && note.trim() !== '') {
            deferredNotes.push(note);
          }
        },
        recordExternalSpeech: (entry) => {
          if (
            entry !== null &&
            typeof entry === 'object' &&
            typeof entry.channel === 'string' &&
            typeof entry.text === 'string' &&
            entry.text.trim() !== ''
          ) {
            const recordedAtMs = this.#deps.clock.wallNow();
            externalSpeeches.push({
              channel: entry.channel,
              text: entry.text,
              recordedAtMs,
            });
            liveTrace?.recordSpeech(scope.entityId, turnId, {
              channel: entry.channel,
              text: entry.text,
              recordedAtMs,
            });
          }
        },
      });

      const recordToolResultStats = (
        results: readonly { readonly name: string; readonly isError?: boolean }[],
      ): void => {
        for (const res of results) {
          if (!res.isError) {
            if (res.name === 'remember_fact') {
              factsCommitted += 1;
            } else if (res.name === 'test_noop') {
              actionsExecuted += 1;
            }
          }
        }
      };

      // ---------------------------------------------------------------------
      // Step 5: Multi-step Tool Calling loop (+ Injection Points A & B)
      // ---------------------------------------------------------------------
      let nextStep = 0;
      let step0PostPreLlmExpiryRetryCount = 0;
      const MAX_STEP0_POST_PRE_LLM_EXPIRY_RETRIES = 3;
      let forceSuppressInboxUiPeerOnStep0 = false;
      let carryOverClaimedStep0Items: MidTurnInboxItem[] = [];
      stepCycle: while (true) {
        while (nextStep < currentMaxSteps) {
          const step = nextStep;
          nextStep += 1;
          lastStepHadNoToolCalls = false;
          const preStepCheck = this.#checkLiveness(scope.entityId, stamp, turnAbort.signal);
          if (!preStepCheck.ok) {
            await recordCancelledReasoningIfCallerSignal();
            return wrapDetail(
              makeOutcome({
                turnId,
                eventId: trigger.eventId,
                loopId: spec.loopId,
                loopKind: spec.loopKind,
                status: 'halted',
                text: null,
                externalSpeeches: [...externalSpeeches],
                stepsUsed,
                errorCode: preStepCheck.code,
                errorMessage: preStepCheck.reason,
              }),
              {
                requestId: lastRequestId ?? '',
                actionsExecuted,
                factsCommitted,
                error: new WispError(preStepCheck.code, preStepCheck.reason, {
                  entityId: scope.entityId,
                }),
              },
            );
          }

          let stepInboxSnapshot!: MidTurnInboxItem[];
          let stepTrigger!: TriggerEnvelope;
          let stepRenderAbsorbedTriggers!: TriggerEnvelope[];
          let dynamicContexts!: readonly PromptDynamicEntry[];
          let visibleToolSchemas!: ToolSchema[];
          let stepVisibleTools!: ToolSchema[];

          let stepNextDynamicMap: Map<string, DynamicProviderEntrySnapshot> | null = null;
          let frozenTurnStartBaseKeys: ReadonlySet<string> | null = null;
          let stepPendingDeferredCount: number | null = null;
          let stepAppendedDeltaContent: string | null = null;
          let stepAppendedNotesContent: string | null = null;
          let stepAppendedIncomingContent: string | null = null;
          let candidateStepInbox: MidTurnInboxItem[] = [];
          let deltaPushedIdx = -1;
          let notesPushedIdx = -1;
          let incomingPushedIdx = -1;
          let suppressInboxUiPeer = forceSuppressInboxUiPeerOnStep0;
          let step0AssembledForInboxUiPeer = false;
          let savedPlayPassSnapshot: {
            readonly baseMessages: LlmMessage[];
            readonly segments: readonly SegmentMeter[];
            readonly keptStep0Dynamics: readonly PromptDynamicEntry[];
            readonly visibleTools: readonly ToolSchema[];
            readonly budgetTokens: number;
          } | null = null;
          const isInWorldPeerTurn =
            trigger.sourceKind === 'peer' && trigger.meta['inWorldSession'] === true;
          const isEscalatingInboxItem = (item: MidTurnInboxItem): boolean =>
            isInWorldPeerTurn
              ? item.trigger.sourceKind === 'ui-user'
              : item.trigger.sourceKind === 'ui-user' || item.trigger.sourceKind === 'peer';

          for (let step0Pass = 0; step0Pass < 3; step0Pass += 1) {
            const rawInboxSnapshot =
              acceptMidTurn && loopState !== null && loopState.acceptingMidTurn
                ? sortMidTurnInboxItems(loopState.midTurnInbox)
                : [];
            stepInboxSnapshot =
              step === 0 && suppressInboxUiPeer
                ? rawInboxSnapshot.filter((item) => !isEscalatingInboxItem(item))
                : rawInboxSnapshot;
            const escalatedFromSnapshot =
              trigger.allowSilence &&
              (absorbedItems.some((item) => !item.trigger.allowSilence) ||
                stepInboxSnapshot.some((item) => !item.trigger.allowSilence));
            stepTrigger = escalatedFromSnapshot
              ? {
                  ...trigger,
                  allowSilence: false,
                  meta: Object.freeze({ ...trigger.meta, escalatedByUiUser: true }),
                }
              : trigger;
            stepRenderAbsorbedTriggers = [
              ...absorbedItems.map((item) => item.trigger),
              ...stepInboxSnapshot.map((item) => item.trigger),
            ];

            const allContextProviders = this.#deps.prompts.listContextProviders(
              spec.loopKind,
              loopCtx,
            );
            const contextProviders =
              step > 0
                ? allContextProviders.filter((p) => p.stepRefresh !== 'turn-start-only')
                : allContextProviders;
            frozenTurnStartBaseKeys =
              step > 0
                ? new Set(
                    allContextProviders
                      .filter((p) => p.stepRefresh === 'turn-start-only')
                      .map((p) => `${String(p.order)}:${p.name}`),
                  )
                : null;
            dynamicContexts = await renderDynamicContexts(
              contextProviders,
              scope,
              stepTrigger,
              {
                onError: (provider, err) =>
                  this.#reportError(err, `prompt.context(${provider.name})`),
                ...(stepRenderAbsorbedTriggers.length > 0
                  ? { absorbedTriggers: stepRenderAbsorbedTriggers }
                  : {}),
              },
            );

            const toolSvc = loopCtx.tools ?? this.#deps.tools;
            const allVisibleTools = await toolSvc.listVisible({
              scope,
              loopId: spec.loopId,
              loopKind: spec.loopKind,
              trigger: stepTrigger,
            });
            const filteredTools =
              allowedToolSet === null
                ? allVisibleTools
                : allVisibleTools.filter((t) => allowedToolSet.has(t.name));
            visibleToolSchemas = filteredTools.map((t) => ({
              name: t.name,
              description: t.description,
              parameters: t.parameters,
            }));
            for (const t of filteredTools) {
              if (t.mode === 'read') readModeToolNames.add(t.name);
            }

            if (step > 0) {
              break;
            }

            // --- Hook 2: `prompt/assemble` (runs ONCE at step 0 to lock KV-Cache prefix) ---
            const staticSections = this.#deps.prompts.listSections(spec.loopKind, loopCtx);
            const hasUiUserInTurn =
              trigger.sourceKind === 'ui-user' ||
              stepRenderAbsorbedTriggers.some((t) => t.sourceKind === 'ui-user');
            const hasUiOrPeerInTurn =
              hasUiUserInTurn ||
              trigger.sourceKind === 'peer' ||
              stepRenderAbsorbedTriggers.some((t) => t.sourceKind === 'peer');
            const isInWorldNonUiTurn =
              trigger.sourceKind !== 'ui-user' && trigger.meta['inWorldSession'] === true;
            const includeRecentPlayDialogue =
              !hasUiOrPeerInTurn &&
              (trigger.meta['includeRecentPlayDialogue'] === true || isInWorldNonUiTurn);
            const step0AssemblyTrigger = isInWorldNonUiTurn
              ? hasUiUserInTurn
                ? Object.freeze({
                    ...trigger,
                    meta: (() => {
                      const {
                        includeRecentChat: _dropChat,
                        includeRecentPlayDialogue: _dropPlay,
                        ...restMeta
                      } = trigger.meta;
                      return Object.freeze(restMeta);
                    })(),
                  })
                : trigger.meta['includeRecentChat'] === false &&
                    trigger.meta['includeRecentPlayDialogue'] === !hasUiOrPeerInTurn
                  ? trigger
                  : Object.freeze({
                      ...trigger,
                      meta: Object.freeze({
                        ...trigger.meta,
                        includeRecentChat: false,
                        includeRecentPlayDialogue: !hasUiOrPeerInTurn,
                      }),
                    })
              : trigger;
            const step0IncludeRecentChat = isInWorldNonUiTurn
              ? hasUiUserInTurn
                ? (spec.includeRecentChat ?? true)
                : false
              : includeRecentChat;
            let assemblyState: PromptAssemblyState = {
              scope,
              loopId: spec.loopId,
              loopKind: spec.loopKind,
              trigger: step0AssemblyTrigger,
              ...(stepRenderAbsorbedTriggers.length > 0
                ? { absorbedTriggers: stepRenderAbsorbedTriggers }
                : {}),
              step,
              sections: [...staticSections],
              memorySnippets: [],
              recentTurns: [],
              includeRecentChat: step0IncludeRecentChat,
              recentExternalTurns: [],
              includeRecentExternalDialogue: includeRecentPlayDialogue,
              dynamicContexts: [...dynamicContexts],
              deferredNotes: [...deferredNotes],
              visibleTools: visibleToolSchemas,
              messages: [],
              budgetTokens: maxInputTokens,
            };

            assemblyState = await runPipeline(loopCtx, 'prompt/assemble', assemblyState);
            const rawHookBudget = assemblyState.budgetTokens;
            const clampedHookBudget =
              typeof rawHookBudget === 'number' && Number.isFinite(rawHookBudget) && rawHookBudget > 0
                ? Math.min(maxInputTokens, Math.trunc(rawHookBudget))
                : maxInputTokens;
            assemblyState.budgetTokens = clampedHookBudget;

            const postAssembleCheck = this.#checkLiveness(
              scope.entityId,
              stamp,
              turnAbort.signal,
            );
            if (!postAssembleCheck.ok) {
              return wrapDetail(
                makeOutcome({
                  turnId,
                  eventId: trigger.eventId,
                  loopId: spec.loopId,
                  loopKind: spec.loopKind,
                  status: 'halted',
                  text: null,
                  externalSpeeches: [...externalSpeeches],
                  stepsUsed,
                  errorCode: postAssembleCheck.code,
                  errorMessage: postAssembleCheck.reason,
                }),
                {
                  requestId: lastRequestId ?? '',
                  actionsExecuted,
                  factsCommitted,
                  error: new WispError(postAssembleCheck.code, postAssembleCheck.reason, {
                    entityId: scope.entityId,
                  }),
                },
              );
            }

            let baseMessages: LlmMessage[];
            let keptStep0Dynamics: readonly PromptDynamicEntry[] = assemblyState.dynamicContexts;
            if (assemblyState.messages.length > 0) {
              baseMessages = [...assemblyState.messages];
            } else {
              const baseBudget = assemblyState.budgetTokens;
              const effectiveBudgetSource = baseBudget !== maxInputTokens ? 'override' : budgetSource;
              const toolsTokens = estimateToolSchemasTokens(assemblyState.visibleTools);
              const reserveHeadroom =
                (currentMaxSteps > 1 || (commitMode === 'chat-turn' && !trigger.allowSilence)) &&
                assemblyState.visibleTools.length > 0;
              const step0Budget = reserveHeadroom
                ? computeStep0Budget(baseBudget)
                : baseBudget;
              const combinedReserveCap = Math.floor(baseBudget * 0.25);
              const rawMaxOutput = modelParams.maxOutputTokens ?? 0;
              const outputNeed =
                effectiveBudgetSource === 'policy' && policyMaxInputTokens !== null
                  ? Math.max(0, baseBudget + rawMaxOutput - entityContextWindowTokens)
                  : rawMaxOutput;
              const assembleAtBudget = (budget: number, allowSoftReserve = true) => {
                const usedHeadroom = Math.max(0, baseBudget - budget);
                const reserveBudgetLeft = Math.max(0, combinedReserveCap - usedHeadroom);
                const optionalSoftReserve =
                  allowSoftReserve && baseBudget >= 16384
                    ? Math.min(toolsTokens + outputNeed, reserveBudgetLeft)
                    : 0;
                const fallbackHasUiOrPeer =
                  assemblyState.trigger.sourceKind === 'ui-user' ||
                  assemblyState.trigger.sourceKind === 'peer' ||
                  (assemblyState.absorbedTriggers ?? []).some(
                    (t) => t.sourceKind === 'ui-user' || t.sourceKind === 'peer',
                  );
                return assembleLoopPrompt({
                  persona: scope.persona,
                  trigger: assemblyState.trigger,
                  budgetTokens: budget,
                  sections: assemblyState.sections,
                  memorySnippets: assemblyState.memorySnippets,
                  recentTurns: assemblyState.recentTurns,
                  recentExternalTurns: assemblyState.recentExternalTurns,
                  dynamicContexts: assemblyState.dynamicContexts,
                  deferredNotes: assemblyState.deferredNotes,
                  includePersona,
                  includeRecentChat: assemblyState.includeRecentChat ?? step0IncludeRecentChat,
                  includeRecentExternalDialogue:
                    assemblyState.includeRecentExternalDialogue ??
                    (!fallbackHasUiOrPeer &&
                      assemblyState.trigger.meta['includeRecentPlayDialogue'] === true),
                  assemblyOrder: this.#deps.assemblyOrder,
                  budgetSource: effectiveBudgetSource,
                  entityContextWindowTokens,
                  policyMaxInputTokens,
                  toolsTokens,
                  optionalSoftReserve,
                });
              };

              let assembled;
              try {
                assembled = assembleAtBudget(step0Budget);
                // If reserving step headroom did not trim chat history (`recentTurnsDropped === 0`)
                // yet starved static sections, memory snippets, dynamic contexts, or deferred notes
                // (e.g., a very long single user message), recover them within `assemblyState.budgetTokens`.
                if (
                  step0Budget < baseBudget &&
                  assembled.stats.recentTurnsDropped === 0 &&
                  assembled.stats.recentExternalTurnsDropped === 0 &&
                  (assembled.stats.memorySnippetsDropped > 0 ||
                    assembled.stats.staticSectionsDropped > 0 ||
                    assembled.stats.dynamicContextsDropped > 0 ||
                    assembled.stats.deferredNotesDropped > 0)
                ) {
                  assembled = assembleAtBudget(baseBudget, false);
                }
              } catch (err: unknown) {
                if (
                  step0Budget < baseBudget &&
                  err instanceof WispError &&
                  err.code === 'CONTEXT_BUDGET_FAILURE'
                ) {
                  assembled = assembleAtBudget(baseBudget, false);
                } else {
                  throw err;
                }
              }
              baseMessages = assembled.messages;
              lastSegments = assembled.segments;
              keptStep0Dynamics = assembled.keptDynamicContexts;
            }

            // C-P0-2: Greedily select the longest chronological prefix from live midTurnInbox
            // that fits safely within Step 0 budget without throwing CONTEXT_BUDGET_FAILURE;
            // defer claiming until after `step/pre-llm` confirms `!abort`.
            const rawLiveStep0Inbox =
              acceptMidTurn && loopState !== null && loopState.acceptingMidTurn
                ? sortMidTurnInboxItems(loopState.midTurnInbox)
                : [];
            const liveStep0Inbox = suppressInboxUiPeer
              ? rawLiveStep0Inbox.filter((item) => !isEscalatingInboxItem(item))
              : rawLiveStep0Inbox;
            const captureSnapshotWithoutInboxEscalation = isInWorldPeerTurn
              ? !hasUiUserInTurn
              : !hasUiOrPeerInTurn;
            if (captureSnapshotWithoutInboxEscalation) {
              savedPlayPassSnapshot = {
                baseMessages,
                segments: lastSegments,
                keptStep0Dynamics,
                visibleTools: [...assemblyState.visibleTools],
                budgetTokens: assemblyState.budgetTokens,
              };
            }
            if (
              step0Pass === 0 &&
              !suppressInboxUiPeer &&
              captureSnapshotWithoutInboxEscalation &&
              liveStep0Inbox.some(isEscalatingInboxItem)
            ) {
              // Concurrent ui-user/peer arrived during Step 0 async setup/prompt assembly before any LLM call:
              // re-run Step 0 assembly once so dynamicContexts, [recent_dialogue], and [recent_play_dialogue] stay consistent.
              continue;
            }

            let chosenBaseMessages = baseMessages;
            let chosenSegments = lastSegments;
            let chosenDynamics = keptStep0Dynamics;
            let chosenVisibleTools = [...assemblyState.visibleTools];
            let chosenBudgetTokens = assemblyState.budgetTokens;
            const sortedCarryOver = [...carryOverClaimedStep0Items].sort(
              (a, b) => a.trigger.createdAtMs - b.trigger.createdAtMs || a.seq - b.seq,
            );
            const baseIncomingContent =
              sortedCarryOver.length > 0
                ? formatIncomingMessagesBlock(sortedCarryOver.map((item) => item.trigger))
                : null;
            const computeCandidateInbox = (
              againstBase: LlmMessage[],
              againstBudget: number,
              items: readonly MidTurnInboxItem[],
            ): { batch: MidTurnInboxItem[]; content: string | null } => {
              const batch: MidTurnInboxItem[] = [];
              let content: string | null = baseIncomingContent;
              for (const candidate of items) {
                const nextMerged = [...sortedCarryOver, ...batch, candidate].sort(
                  (a, b) => a.trigger.createdAtMs - b.trigger.createdAtMs || a.seq - b.seq,
                );
                const trialContent = formatIncomingMessagesBlock(
                  nextMerged.map((item) => item.trigger),
                );
                const trialFit = fitStepMessagesToBudget(
                  againstBase,
                  [...stepMessages, { role: 'user', content: trialContent }],
                  againstBudget,
                );
                const kept =
                  !trialFit.budgetExhausted &&
                  trialFit.messages.some(
                    (m) => m.role === 'user' && m.content === trialContent,
                  );
                if (!kept) break;
                batch.push(candidate);
                content = trialContent;
              }
              return { batch, content };
            };

            let fitResult =
              liveStep0Inbox.length > 0
                ? computeCandidateInbox(chosenBaseMessages, chosenBudgetTokens, liveStep0Inbox)
                : { batch: [], content: baseIncomingContent };
            const baseHasUiOrPeerOnlyFromInbox = isInWorldPeerTurn
              ? hasUiUserInTurn && !absorbedItems.some((i) => i.trigger.sourceKind === 'ui-user')
              : hasUiOrPeerInTurn &&
                trigger.sourceKind !== 'ui-user' &&
                trigger.sourceKind !== 'peer' &&
                !absorbedItems.some(
                  (i) => i.trigger.sourceKind === 'ui-user' || i.trigger.sourceKind === 'peer',
                );
            const keptInboxHasUiOrPeer = fitResult.batch.some(isEscalatingInboxItem);
            if (baseHasUiOrPeerOnlyFromInbox && !keptInboxHasUiOrPeer) {
              // The inbox ui-user/peer expired during async assembly or exceeded Step 0 budget:
              // do NOT leak desktop [recent_dialogue] into an external/observation/in-world-peer turn without it.
              if (savedPlayPassSnapshot !== null) {
                chosenBaseMessages = savedPlayPassSnapshot.baseMessages;
                chosenSegments = savedPlayPassSnapshot.segments;
                chosenDynamics = savedPlayPassSnapshot.keptStep0Dynamics;
                chosenVisibleTools = [...savedPlayPassSnapshot.visibleTools];
                chosenBudgetTokens = savedPlayPassSnapshot.budgetTokens;
                const nonUiLiveInbox = liveStep0Inbox.filter((item) => !isEscalatingInboxItem(item));
                fitResult =
                  nonUiLiveInbox.length > 0
                    ? computeCandidateInbox(chosenBaseMessages, chosenBudgetTokens, nonUiLiveInbox)
                    : { batch: [], content: baseIncomingContent };
              } else if (!suppressInboxUiPeer) {
                suppressInboxUiPeer = true;
                continue;
              }
            }

            candidateStepInbox = fitResult.batch;
            step0AssembledForInboxUiPeer =
              baseHasUiOrPeerOnlyFromInbox && keptInboxHasUiOrPeer;

            playWindowEligible =
              this.#playWindowConfig.enabled &&
              spec.loopKind === 'main' &&
              isInWorldNonUiTurn &&
              !hasUiOrPeerInTurn &&
              !isInWorldPeerTurn &&
              !step0AssembledForInboxUiPeer &&
              assemblyState.messages.length === 0;
            if (playWindowEligible) {
              const sessionKey =
                typeof trigger.meta['playSessionKey'] === 'string' &&
                trigger.meta['playSessionKey'] !== ''
                  ? trigger.meta['playSessionKey']
                  : 'in-world';
              const systemContent =
                chosenBaseMessages[0]?.role === 'system' &&
                typeof chosenBaseMessages[0].content === 'string'
                  ? chosenBaseMessages[0].content
                  : '';
              activePlayWindowKey = {
                sessionKey,
                providerId,
                modelId,
                personaFingerprint: stamp.personaFingerprint,
                controlEpoch: stamp.controlEpoch,
                systemContent,
                toolsFingerprint: buildPlaySessionToolsFingerprint(chosenVisibleTools),
              };
              let existingWin = this.#playWindows.get(queueKey);
              if (
                existingWin !== undefined &&
                !isPlaySessionWindowCompatible(existingWin, activePlayWindowKey)
              ) {
                const prevSessionKey = existingWin.key.sessionKey;
                this.#playWindows.delete(queueKey);
                if (prevSessionKey !== sessionKey) {
                  this.#pendingPlayCheckpoints.delete(queueKey);
                }
                existingWin = undefined;
              }

              const windowToolsTokens = estimateToolSchemasTokens(chosenVisibleTools);
              if (existingWin !== undefined) {
                let pressure = evaluatePlayWindowPressure(
                  existingWin,
                  windowToolsTokens,
                  chosenBudgetTokens,
                  this.#deps.clock.wallNow(),
                  this.#playWindowConfig,
                );
                if (pressure.action === 'prune') {
                  prunePlayWindowToolResults(existingWin, this.#playWindowConfig);
                  existingWin.lastKnownInputTokens =
                    estimateMessagesTokens(existingWin.prefixMessages) +
                    estimateMessagesTokens(existingWin.historyMessages) +
                    windowToolsTokens;
                  pressure = evaluatePlayWindowPressure(
                    existingWin,
                    windowToolsTokens,
                    chosenBudgetTokens,
                    this.#deps.clock.wallNow(),
                    this.#playWindowConfig,
                  );
                }
                if (pressure.action === 'compact') {
                  const compacted = await this.#compactPlaySessionWindow({
                    win: existingWin,
                    scope,
                    trigger,
                    stamp,
                    providerId,
                    modelId,
                    visibleTools: chosenVisibleTools,
                    maxInputTokens,
                    entityContextWindowTokens,
                    lane,
                    spec,
                    turnSignal: turnAbort.signal,
                  });
                  if (!compacted.ok) {
                    await recordCancelledReasoningIfCallerSignal();
                    await recordAuditEventBestEffort('stale-drop');
                    return wrapDetail(
                      makeOutcome({
                        turnId,
                        eventId: trigger.eventId,
                        loopId: spec.loopId,
                        loopKind: spec.loopKind,
                        status: 'halted',
                        text: null,
                        externalSpeeches: [...externalSpeeches],
                        stepsUsed,
                        errorCode: compacted.errorCode,
                        errorMessage: compacted.errorMessage,
                      }),
                      {
                        requestId: lastRequestId ?? '',
                        actionsExecuted,
                        factsCommitted,
                        error: compacted.error,
                      },
                    );
                  }
                  this.#pendingPlayCheckpoints.set(queueKey, {
                    sessionKey,
                    summary: compacted.summary,
                    createdAtMs: this.#deps.clock.wallNow(),
                  });
                  this.#playWindows.delete(queueKey);
                  existingWin = undefined;
                }
              }

              if (existingWin !== undefined) {
                const currentDynMap = buildDynamicProviderMap(chosenDynamics);
                const deltaParts = renderDynamicProviderDeltaParts(
                  existingWin.lastDynamicMap,
                  currentDynMap,
                  { lineLevelDiff: true },
                );
                const deltaTurn = buildPlayTurnDeltaMessage({
                  dynamicDeltaText: deltaParts.map((p) => p.block).join('\n\n'),
                  memorySnippets: assemblyState.memorySnippets,
                  seenMemorySnippets: existingWin.seenMemorySnippets,
                  deferredNotes: assemblyState.deferredNotes,
                  trigger: assemblyState.trigger,
                });
                const candidateBase: LlmMessage[] = [
                  ...existingWin.prefixMessages,
                  ...existingWin.historyMessages,
                  deltaTurn.message,
                ];
                const incomingExtraTokens =
                  fitResult.content !== null ? estimateTokens(fitResult.content) : 0;
                if (estimateMessagesTokens(candidateBase) + incomingExtraTokens <= chosenBudgetTokens) {
                  chosenBaseMessages = candidateBase;
                  usedPlayWindowContinuation = true;
                  turnPlayDeltaMessage = deltaTurn.message;
                  turnPlayNewMemorySnippets = deltaTurn.newMemorySnippets;
                } else {
                  this.#playWindows.delete(queueKey);
                  startingFreshPlayWindow = true;
                  turnPlaySeedMemorySnippets = [...assemblyState.memorySnippets];
                }
              } else {
                const pendingCp = this.#pendingPlayCheckpoints.get(queueKey);
                if (pendingCp !== undefined && pendingCp.sessionKey === sessionKey) {
                  const cpMsg = formatCheckpointUserMessage(pendingCp.summary);
                  const withCp =
                    chosenBaseMessages.length >= 2
                      ? [
                          ...chosenBaseMessages.slice(0, chosenBaseMessages.length - 1),
                          cpMsg,
                          chosenBaseMessages[chosenBaseMessages.length - 1]!,
                        ]
                      : [...chosenBaseMessages, cpMsg];
                  const incomingExtraTokens =
                    fitResult.content !== null ? estimateTokens(fitResult.content) : 0;
                  if (estimateMessagesTokens(withCp) + incomingExtraTokens <= chosenBudgetTokens) {
                    chosenBaseMessages = withCp;
                  }
                }
                startingFreshPlayWindow = true;
                turnPlaySeedMemorySnippets = [...assemblyState.memorySnippets];
              }
            }

            lastBaseMessages = chosenBaseMessages;
            lastSegments = chosenSegments;
            lastBudgetTokens = chosenBudgetTokens;
            lastDynamicMap = buildDynamicProviderMap(chosenDynamics);
            lastDeferredCount = deferredNotes.length;
            stepVisibleTools = chosenVisibleTools;
            assemblyState.messages = [...chosenBaseMessages];
            if (fitResult.content !== null) {
              stepAppendedIncomingContent = fitResult.content;
              incomingPushedIdx =
                stepMessages.push({
                  role: 'user',
                  content: fitResult.content,
                }) - 1;
            }
            if (
              trigger.allowSilence &&
              (absorbedItems.some((item) => !item.trigger.allowSilence) ||
                candidateStepInbox.some((item) => !item.trigger.allowSilence))
            ) {
              stepVisibleTools = stepVisibleTools.filter((t) => t.name !== 'stay_silent');
            }
            break;
          }

          if (step === 0) {
            // Step 0 work already completed inside the pass loop above.
          } else {
            const postRefreshCheck = this.#checkLiveness(
              scope.entityId,
              stamp,
              turnAbort.signal,
            );
            if (!postRefreshCheck.ok) {
              return wrapDetail(
                makeOutcome({
                  turnId,
                  eventId: trigger.eventId,
                  loopId: spec.loopId,
                  loopKind: spec.loopKind,
                  status: 'halted',
                  text: null,
                  externalSpeeches: [...externalSpeeches],
                  stepsUsed,
                  errorCode: postRefreshCheck.code,
                  errorMessage: postRefreshCheck.reason,
                }),
                {
                  requestId: lastRequestId ?? '',
                  actionsExecuted,
                  factsCommitted,
                  error: new WispError(postRefreshCheck.code, postRefreshCheck.reason, {
                    entityId: scope.entityId,
                  }),
                },
              );
            }

            // Preserve immutable KV-Cache prefix (`lastBaseMessages`): only append per-provider
            // incremental diffs (plus cleared notices) and `[incoming_messages]` at the tail of
            // `stepMessages`, and defer inbox claim until after `step/pre-llm` confirms `!abort`.
            // When `step >= 2`, throttle repeated `[dynamic_context_delta]` blocks in `stepMessages`
            // by replacing only superseded provider sections from earlier un-evicted delta messages.
            stepNextDynamicMap = buildDynamicProviderMap(dynamicContexts);
            if (frozenTurnStartBaseKeys !== null && frozenTurnStartBaseKeys.size > 0) {
              for (const [key, prev] of lastDynamicMap) {
                const hashIdx = key.lastIndexOf('#');
                const baseKey =
                  hashIdx > 0 && /^\d+$/.test(key.slice(hashIdx + 1))
                    ? key.slice(0, hashIdx)
                    : key;
                if (frozenTurnStartBaseKeys.has(baseKey) && !stepNextDynamicMap.has(key)) {
                  stepNextDynamicMap.set(key, prev);
                }
              }
            }
            const deltaParts = renderDynamicProviderDeltaParts(lastDynamicMap, stepNextDynamicMap, {
              lineLevelDiff: usedPlayWindowContinuation || startingFreshPlayWindow,
            });
            const dynamicDelta = deltaParts.map((part) => part.block).join('\n\n');
            let deltaMsg: LlmMessage | null = null;
            let preDeltaStepMessagesBackup: LlmMessage[] | null = null;
            let preDeltaMapBackup: Map<LlmMessage, DynamicProviderDeltaPart[]> | null = null;

            if (
              !usedPlayWindowContinuation &&
              !startingFreshPlayWindow &&
              step >= 2 &&
              deltaParts.length > 0 &&
              deltaSectionsByMsg.size > 0
            ) {
              const newDeltaKeys = new Set(deltaParts.map((part) => part.key));
              const hasOverlap = stepMessages.some((msg) => {
                const tracked = deltaSectionsByMsg.get(msg);
                return tracked !== undefined && tracked.some((part) => newDeltaKeys.has(part.key));
              });
              if (hasOverlap) {
                preDeltaStepMessagesBackup = [...stepMessages];
                preDeltaMapBackup = new Map(deltaSectionsByMsg);
                for (let i = stepMessages.length - 1; i >= 0; i -= 1) {
                  const msg = stepMessages[i]!;
                  const tracked = deltaSectionsByMsg.get(msg);
                  if (tracked === undefined) continue;
                  const surviving = tracked.filter((part) => !newDeltaKeys.has(part.key));
                  if (surviving.length === tracked.length) continue;
                  deltaSectionsByMsg.delete(msg);
                  if (surviving.length === 0) {
                    stepMessages.splice(i, 1);
                  } else {
                    const rebuilt: LlmMessage = {
                      role: 'user',
                      content: `${DYNAMIC_CONTEXT_DELTA_HEADER}${surviving.map((part) => part.block).join('\n\n')}`,
                    };
                    stepMessages[i] = rebuilt;
                    deltaSectionsByMsg.set(rebuilt, surviving);
                  }
                }
              }
            }

            if (dynamicDelta !== '') {
              stepAppendedDeltaContent = `${DYNAMIC_CONTEXT_DELTA_HEADER}${dynamicDelta}`;
              deltaMsg = {
                role: 'user',
                content: stepAppendedDeltaContent,
              };
              deltaPushedIdx = stepMessages.push(deltaMsg) - 1;
            }
            if (deferredNotes.length > lastDeferredCount) {
              const addedNotes = deferredNotes
                .slice(lastDeferredCount)
                .map((note) => `- ${note}`)
                .join('\n');
              if (addedNotes !== '') {
                stepAppendedNotesContent = `[deferred_notes]\n${addedNotes}`;
                notesPushedIdx =
                  stepMessages.push({
                    role: 'user',
                    content: stepAppendedNotesContent,
                  }) - 1;
                stepPendingDeferredCount = deferredNotes.length;
              } else {
                lastDeferredCount = deferredNotes.length;
              }
            }
            candidateStepInbox =
              acceptMidTurn && loopState !== null
                ? stepInboxSnapshot.filter((item) => loopState.midTurnInbox.includes(item))
                : [];
            if (candidateStepInbox.length > 0) {
              stepAppendedIncomingContent = formatIncomingMessagesBlock(
                candidateStepInbox.map((item) => item.trigger),
              );
              incomingPushedIdx =
                stepMessages.push({
                  role: 'user',
                  content: stepAppendedIncomingContent,
                }) - 1;
            }
            stepVisibleTools = visibleToolSchemas;

            const fittedStepInLoop = fitStepMessagesToBudget(
              lastBaseMessages,
              stepMessages,
              lastBudgetTokens,
            );
            const incomingKept =
              incomingPushedIdx < 0 ||
              (!fittedStepInLoop.budgetExhausted &&
                stepAppendedIncomingContent !== null &&
                fittedStepInLoop.messages.some(
                  (m) => m.role === 'user' && m.content === stepAppendedIncomingContent,
                ));

            if (incomingPushedIdx >= 0 && !incomingKept) {
              if (preDeltaStepMessagesBackup !== null && preDeltaMapBackup !== null) {
                stepMessages.splice(0, stepMessages.length, ...preDeltaStepMessagesBackup);
                deltaSectionsByMsg.clear();
                for (const [m, parts] of preDeltaMapBackup) {
                  deltaSectionsByMsg.set(m, parts);
                }
              } else {
                stepMessages.splice(incomingPushedIdx, 1);
                if (notesPushedIdx >= 0) stepMessages.splice(notesPushedIdx, 1);
                if (deltaPushedIdx >= 0) stepMessages.splice(deltaPushedIdx, 1);
              }
              lastVisibleTools = [...stepVisibleTools];
              stopDueToBudget = true;
              break;
            }

            const notesKept =
              notesPushedIdx >= 0 &&
              !fittedStepInLoop.budgetExhausted &&
              stepAppendedNotesContent !== null &&
              fittedStepInLoop.messages.some(
                (m) => m.role === 'user' && m.content === stepAppendedNotesContent,
              );
            const deltaKept =
              stepNextDynamicMap !== null &&
              !fittedStepInLoop.budgetExhausted &&
              (deltaPushedIdx < 0 ||
                (stepAppendedDeltaContent !== null &&
                  fittedStepInLoop.messages.some(
                    (m) => m.role === 'user' && m.content === stepAppendedDeltaContent,
                  )));

            if (notesPushedIdx >= 0 && notesKept && stepPendingDeferredCount !== null) {
              lastDeferredCount = stepPendingDeferredCount;
            }
            if (deltaKept && stepNextDynamicMap !== null) {
              if (deltaMsg !== null) {
                deltaSectionsByMsg.set(deltaMsg, deltaParts);
              }
              lastDynamicMap = stepNextDynamicMap;
              if (notesPushedIdx >= 0 && !notesKept) {
                stepMessages.splice(notesPushedIdx, 1);
                if (incomingPushedIdx > notesPushedIdx) {
                  incomingPushedIdx -= 1;
                }
              }
            } else if (preDeltaStepMessagesBackup !== null && preDeltaMapBackup !== null) {
              stepMessages.splice(0, stepMessages.length, ...preDeltaStepMessagesBackup);
              deltaSectionsByMsg.clear();
              for (const [m, parts] of preDeltaMapBackup) {
                deltaSectionsByMsg.set(m, parts);
              }
              if (notesPushedIdx >= 0 && notesKept && stepAppendedNotesContent !== null) {
                notesPushedIdx =
                  stepMessages.push({ role: 'user', content: stepAppendedNotesContent }) - 1;
              } else {
                notesPushedIdx = -1;
              }
              if (incomingPushedIdx >= 0 && stepAppendedIncomingContent !== null) {
                incomingPushedIdx =
                  stepMessages.push({ role: 'user', content: stepAppendedIncomingContent }) - 1;
              } else {
                incomingPushedIdx = -1;
              }
            } else {
              if (notesPushedIdx >= 0 && !notesKept) {
                stepMessages.splice(notesPushedIdx, 1);
                if (incomingPushedIdx > notesPushedIdx) {
                  incomingPushedIdx -= 1;
                }
              }
              if (deltaPushedIdx >= 0) {
                stepMessages.splice(deltaPushedIdx, 1);
                if (incomingPushedIdx > deltaPushedIdx) {
                  incomingPushedIdx -= 1;
                }
              }
            }
          }

          const fittedStep = fitStepMessagesToBudget(
            lastBaseMessages,
            stepMessages,
            lastBudgetTokens,
          );
          lastVisibleTools = [...stepVisibleTools];
          if (fittedStep.budgetExhausted && step > 0) {
            // R2-F5: Even the single newest tool call/result group cannot fit alongside
            // `lastBaseMessages`; break cleanly into the no-tool wrap-up step instead of
            // stripping history and repeating the tool call infinitely.
            if (incomingPushedIdx >= 0 && incomingPushedIdx < stepMessages.length) {
              stepMessages.splice(incomingPushedIdx, 1);
            }
            stopDueToBudget = true;
            break;
          }
        const stepInputMessages = fittedStep.messages;
        const stepPreTriggers = [
          ...absorbedItems.map((item) => item.trigger),
          ...candidateStepInbox.map((item) => item.trigger),
        ];
        const stepPreEffectiveTrigger =
          trigger.allowSilence &&
          (absorbedItems.some((item) => !item.trigger.allowSilence) ||
            candidateStepInbox.some((item) => !item.trigger.allowSilence))
            ? {
                ...trigger,
                allowSilence: false,
                meta: Object.freeze({ ...trigger.meta, escalatedByUiUser: true }),
              }
            : trigger;

        // --- Hook 3: `step/pre-llm` ---
        let stepPreState: StepPreLlmState = {
          scope,
          loopId: spec.loopId,
          loopKind: spec.loopKind,
          turnId,
          step,
          trigger: stepPreEffectiveTrigger,
          ...(stepPreTriggers.length > 0 ? { absorbedTriggers: stepPreTriggers } : {}),
          stamp,
          providerId,
          modelId,
          messages: stepInputMessages,
          tools: [...stepVisibleTools],
          toolChoice: stepVisibleTools.length > 0 ? 'auto' : 'none',
          maxOutputTokens: modelParams.maxOutputTokens,
          reasoningEffort: modelParams.reasoningEffort ?? null,
          abort: false,
        };
        stepPreState = await runPipeline(loopCtx, 'step/pre-llm', stepPreState);
        let stepReasoningEffort: ReasoningEffort | null =
          stepPreState.reasoningEffort !== undefined
            ? stepPreState.reasoningEffort
            : (modelParams.reasoningEffort ?? null);
        if (
          step > 0 &&
          stepReasoningEffort === 'none' &&
          stepMessages.some(
            (m) => m.role === 'assistant' && typeof m.reasoning === 'string' && m.reasoning.length > 0,
          )
        ) {
          stepReasoningEffort = 'low';
          stepPreState.reasoningEffort = 'low';
        }
        lastReasoningEffort = stepReasoningEffort;
        const effectiveAllowedTools = new Set<string>(
          stepPreState.toolChoice === 'none'
            ? []
            : stepPreState.tools.map((t) => t.name),
        );
        lastProviderId = stepPreState.providerId;
        lastModelId = stepPreState.modelId;
        lastMaxOutputTokens = stepPreState.maxOutputTokens;
        lastVisibleTools = [...stepPreState.tools];
        lastSentMessages = stepPreState.messages;

        if (stepPreState.abort) {
          if (incomingPushedIdx >= 0 && incomingPushedIdx < stepMessages.length) {
            stepMessages.splice(incomingPushedIdx, 1);
          }
          abortedByStepHook = true;
          break;
        }

        const preSubmitCheck = this.#checkLiveness(scope.entityId, stamp, turnAbort.signal);
        if (!preSubmitCheck.ok) {
          return wrapDetail(
            makeOutcome({
              turnId,
              eventId: trigger.eventId,
              loopId: spec.loopId,
              loopKind: spec.loopKind,
              status: 'halted',
              text: null,
              externalSpeeches: [...externalSpeeches],
              stepsUsed,
              errorCode: preSubmitCheck.code,
              errorMessage: preSubmitCheck.reason,
            }),
            {
              requestId: lastRequestId ?? '',
              actionsExecuted,
              factsCommitted,
              error: new WispError(preSubmitCheck.code, preSubmitCheck.reason, {
                entityId: scope.entityId,
              }),
            },
          );
        }

        if (candidateStepInbox.length > 0 && loopState !== null) {
          const claimed = this.#claimMidTurnInbox(loopState, candidateStepInbox);
          const claimedHasRequiredUiPeer =
            trigger.sourceKind === 'peer'
              ? claimed.some((item) => item.trigger.sourceKind === 'ui-user')
              : claimed.some(
                  (item) =>
                    item.trigger.sourceKind === 'ui-user' || item.trigger.sourceKind === 'peer',
                );
          if (step === 0 && step0AssembledForInboxUiPeer && !claimedHasRequiredUiPeer) {
            if (incomingPushedIdx >= 0 && incomingPushedIdx < stepMessages.length) {
              stepMessages.splice(incomingPushedIdx, 1);
            }
            if (claimed.length > 0) {
              absorbedItems.push(...claimed);
              absorbedItems.sort(
                (a, b) => a.trigger.createdAtMs - b.trigger.createdAtMs || a.seq - b.seq,
              );
              carryOverClaimedStep0Items.push(...claimed);
              carryOverClaimedStep0Items.sort(
                (a, b) => a.trigger.createdAtMs - b.trigger.createdAtMs || a.seq - b.seq,
              );
              speechCorrectionCount = 0;
              if (claimed.some((item) => !item.trigger.allowSilence)) {
                if (trigger.allowSilence) {
                  trigger = {
                    ...trigger,
                    allowSilence: false,
                    meta: Object.freeze({ ...trigger.meta, escalatedByUiUser: true }),
                  };
                }
                requiredSpeechIndex = Math.max(requiredSpeechIndex, externalSpeeches.length);
                concludedSilent = false;
              }
            }
            step0PostPreLlmExpiryRetryCount += 1;
            if (step0PostPreLlmExpiryRetryCount >= MAX_STEP0_POST_PRE_LLM_EXPIRY_RETRIES) {
              forceSuppressInboxUiPeerOnStep0 = true;
            }
            nextStep = 0;
            continue;
          }
          if (claimed.length < candidateStepInbox.length && stepAppendedIncomingContent !== null) {
            const combinedIncoming = [...carryOverClaimedStep0Items, ...claimed].sort(
              (a, b) => a.trigger.createdAtMs - b.trigger.createdAtMs || a.seq - b.seq,
            );
            reconcileIncomingMessageInPlace(
              stepMessages,
              stepPreState.messages,
              stepAppendedIncomingContent,
              combinedIncoming,
            );
            lastSentMessages = stepPreState.messages;
          }
          if (claimed.length > 0) {
            absorbedItems.push(...claimed);
            absorbedItems.sort(
              (a, b) => a.trigger.createdAtMs - b.trigger.createdAtMs || a.seq - b.seq,
            );
            speechCorrectionCount = 0;
            if (claimed.some((item) => !item.trigger.allowSilence)) {
              if (trigger.allowSilence) {
                trigger = {
                  ...trigger,
                  allowSilence: false,
                  meta: Object.freeze({ ...trigger.meta, escalatedByUiUser: true }),
                };
              }
              requiredSpeechIndex = Math.max(requiredSpeechIndex, externalSpeeches.length);
              concludedSilent = false;
            }
          }
        }
        carryOverClaimedStep0Items = [];

        // --- Submit LLM step through GlobalScheduler ---
        liveTrace?.startStep({
          entityId: scope.entityId,
          turnId,
          stepIndex: step,
          phase: 'step',
          modelId: stepPreState.modelId,
          reasoningEffort: stepReasoningEffort,
          startedAtMs: this.#deps.clock.wallNow(),
        });
        const stepDeltaHandler = makeStepDeltaHandler(step);
        const submittedOutcome = await this.#submitLlmStep({
          scope,
          trigger,
          stamp,
          providerId: stepPreState.providerId,
          modelId: stepPreState.modelId,
          messages: stepPreState.messages,
          tools: stepPreState.tools,
          toolChoice: stepPreState.toolChoice,
          maxOutputTokens: stepPreState.maxOutputTokens,
          reasoningEffort: stepReasoningEffort,
          // 调度器预算判定读的是 maxInputTokens，所以钳制必须落在这里。
          // 按**本步实际要调的模型**算，而不是回合开始时的那个。
          ...this.#stepBudget({
            scope,
            providerId: stepPreState.providerId,
            modelId: stepPreState.modelId,
            explicitContextWindowTokens: modelParams.contextWindowTokens,
            baseMaxInputTokens: maxInputTokens,
            fallbackTokens: entityContextWindowTokens,
            boundProviderId: scope.config.model.providerId,
            boundModelId: scope.config.model.modelId,
          }),
          lane,
          taskType,
          allowBackgroundIdle,
          continuationOfTurn: step > 0,
          purpose: spec.loopKind,
          ...(spec.timeoutMs !== undefined ? { timeoutMs: spec.timeoutMs } : {}),
          ...(spec.streamIdleTimeoutMs !== undefined
            ? { streamIdleTimeoutMs: spec.streamIdleTimeoutMs }
            : {}),
          ...(stepDeltaHandler !== undefined ? { onDelta: stepDeltaHandler } : {}),
          turnSignal: turnAbort.signal,
          ...(step === 0 && onQueued !== undefined
            ? {
                onQueued: (q: { readonly requestId: string; readonly expiresAtMs: number | null }) => {
                  onQueued(
                    wrapDetail(
                      makeOutcome({
                        turnId,
                        eventId: trigger.eventId,
                        loopId: spec.loopId,
                        loopKind: spec.loopKind,
                        status: 'skipped',
                        text: null,
                        externalSpeeches: [],
                        stepsUsed: 0,
                      }),
                      {
                        state: 'queued',
                        requestId: q.requestId,
                        resultCode: 'queued',
                        expiresAtMs: q.expiresAtMs,
                      },
                    ),
                  );
                },
              }
            : {}),
        });

        if (!submittedOutcome.ok) {
          liveTrace?.endStep({
            entityId: scope.entityId,
            turnId,
            stepIndex: step,
            status: 'failed',
            finishedAtMs: this.#deps.clock.wallNow(),
            reasoning: readInternalCapturedReasoning(submittedOutcome.error),
          });
          // 失败路径也要保留推理（急停/工作戳失效的 halted 路径按 D6 静默退出不写转录）。
          if (!submittedOutcome.halted) {
            appendFailureReasoningStep(
              'step',
              step,
              submittedOutcome.error,
              stepPreState.providerId,
              stepPreState.modelId,
            );
          }
          await recordAuditEventBestEffort(dispositionForTurnError(submittedOutcome.error));
          // 失败转录：**必须真的写出去**。以前只把推理推进数组就 return，
          // 于是「思考到一半耗尽额度」这条最有排障价值的记录永远落不了盘（首轮盲审 P1）。
          // 只在真的采集到东西且非 halted 时才写，避免给关闭态或急停取消新增转录。
          if (!submittedOutcome.halted && capturedReasoningSteps.length > 0) {
            await recordTranscript(
              taskType,
              stepPreState.providerId,
              stepPreState.modelId,
              submittedOutcome.errorCode,
              submittedOutcome.errorMessage,
              true,
              failureRequestId(submittedOutcome.error),
            );
          } else if (submittedOutcome.halted) {
            await recordCancelledReasoningIfCallerSignal();
          }
          return wrapDetail(
            makeOutcome({
              turnId,
              eventId: trigger.eventId,
              loopId: spec.loopId,
              loopKind: spec.loopKind,
              status: submittedOutcome.halted ? 'halted' : 'failed',
              text: null,
              externalSpeeches: [...externalSpeeches],
              stepsUsed,
              errorCode: submittedOutcome.errorCode,
              errorMessage: submittedOutcome.errorMessage,
            }),
            {
              requestId: lastRequestId ?? '',
              actionsExecuted,
              factsCommitted,
              error: submittedOutcome.error,
            },
          );
        }

        stepsUsed += 1;
        const scheduled = submittedOutcome.result;
        lastRequestId = scheduled.requestId;
        lastUsage = scheduled.usage;
        if (lastUsage !== null && lastUsage.inputTokens > 0) {
          lastStepReportedInputTokens = lastUsage.inputTokens;
        }
        lastRawResponse = scheduled.rawText ?? '';
        liveTraceFinalHint = lastRawResponse;
        lastRawReasoning =
          typeof scheduled.reasoning === 'string' && scheduled.reasoning !== ''
            ? scheduled.reasoning
            : null;
        liveTrace?.endStep({
          entityId: scope.entityId,
          turnId,
          stepIndex: step,
          status: 'completed',
          finishedAtMs: this.#deps.clock.wallNow(),
          reasoning: lastRawReasoning,
          text: lastRawResponse,
        });

        // 推理轨迹：**在存活校验之前**采集。
        //
        // 采集（append）与落盘（recordTranscript）是两件事：
        //   - 采集只是把这个**已经发生**的步骤记进本回合的数组，
        //     这样紧随其后若因超时/换轮等原因继续提交，该步骤不会丢失；
        //   - 落盘仍然只在既有的 recordTranscript 路径发生。
        //
        // ⚠️ 如果下面这次存活校验失败（stale-drop），本回合会直接 return，
        // **不会**写任何转录 —— 数组随作用域销毁。这是刻意保留的既有纪律：
        // 工作戳失效意味着这次结果不该再被当作已提交事实，此时补写转录会
        // 让"被丢弃的回合"在磁盘上留下一条看似正常的记录。
        appendReasoningStep('step', step, scheduled, stepPreState.providerId, stepPreState.modelId);

        // Re-verify Gate & WorkStamp immediately after LLM returns (S4 late-result guard).
        const postLlmLiveness = this.#checkLiveness(scope.entityId, stamp, turnAbort.signal);
        if (!postLlmLiveness.ok) {
          await recordAuditEventBestEffort('stale-drop');
          return wrapDetail(
            makeOutcome({
              turnId,
              eventId: trigger.eventId,
              loopId: spec.loopId,
              loopKind: spec.loopKind,
              status: 'halted',
              text: null,
              externalSpeeches: [...externalSpeeches],
              stepsUsed,
              errorCode: postLlmLiveness.code,
              errorMessage: postLlmLiveness.reason,
            }),
            {
              requestId: lastRequestId,
              actionsExecuted,
              factsCommitted,
              error: new WispError('KERNEL_HALTED', postLlmLiveness.reason, {
                requestId: lastRequestId,
                originalCode: postLlmLiveness.code,
              }),
            },
          );
        }

        if (scheduled.resultCode !== 'ok') {
          const isHalted = scheduled.resultCode === 'cancelled';
          const mappedCode = mapScheduledFailureCode(scheduled.resultCode);
          const errMsg = `模型调用结束状态异常：${scheduled.resultCode}`;
          const errObj = new WispError(mappedCode, errMsg, { requestId: scheduled.requestId });
          await recordAuditEventBestEffort(dispositionForTurnError(errObj));
          return wrapDetail(
            makeOutcome({
              turnId,
              eventId: trigger.eventId,
              loopId: spec.loopId,
              loopKind: spec.loopKind,
              status: isHalted ? 'halted' : 'failed',
              text: null,
              externalSpeeches: [...externalSpeeches],
              stepsUsed,
              errorCode: mappedCode,
              errorMessage: errMsg,
            }),
            {
              requestId: scheduled.requestId,
              actionsExecuted,
              factsCommitted,
              error: errObj,
            },
          );
        }

        // --- Hook 4: `step/post-llm` ---
        const toolCalls = scheduled.toolCalls ?? [];
        const rawGatewayResult: GatewayResult = {
          text: scheduled.rawText ?? '',
          toolCalls,
          stopReason:
            scheduled.stopReason ?? (toolCalls.length > 0 ? 'tool_use' : 'end_turn'),
          usage: scheduled.usage,
          // 与 scheduler / cordis-host 保持同一形状：插件在 `step/post-llm` 读到的是
          // 同一个 GatewayResult 契约，缺了字段就等于新契约在内核出口处被截断。
          ...(typeof scheduled.reasoning === 'string' && scheduled.reasoning !== ''
            ? { reasoning: scheduled.reasoning }
            : {}),
          ...(typeof scheduled.reasoningSignature === 'string' &&
          scheduled.reasoningSignature !== ''
            ? { reasoningSignature: scheduled.reasoningSignature }
            : {}),
        };

        let stepPostState: StepPostLlmState = {
          scope,
          loopId: spec.loopId,
          loopKind: spec.loopKind,
          turnId,
          step,
          trigger,
          ...(absorbedItems.length > 0
            ? { absorbedTriggers: absorbedItems.map((item) => item.trigger) }
            : {}),
          stamp,
          result: rawGatewayResult,
        };
        stepPostState = await runPipeline(loopCtx, 'step/post-llm', stepPostState);

        // Re-verify Gate & WorkStamp after `step/post-llm` hooks.
        const afterPostHookLiveness = this.#checkLiveness(
          scope.entityId,
          stamp,
          turnAbort.signal,
        );
        if (!afterPostHookLiveness.ok) {
          await recordCancelledReasoningIfCallerSignal();
          await recordAuditEventBestEffort('stale-drop');
          return wrapDetail(
            makeOutcome({
              turnId,
              eventId: trigger.eventId,
              loopId: spec.loopId,
              loopKind: spec.loopKind,
              status: 'halted',
              text: null,
              externalSpeeches: [...externalSpeeches],
              stepsUsed,
              errorCode: afterPostHookLiveness.code,
              errorMessage: afterPostHookLiveness.reason,
            }),
            {
              requestId: lastRequestId,
              actionsExecuted,
              factsCommitted,
              error: new WispError('KERNEL_HALTED', afterPostHookLiveness.reason, {
                requestId: lastRequestId,
                originalCode: afterPostHookLiveness.code,
              }),
            },
          );
        }

        const stepResult = stepPostState.result;

        // Detect unrecoverable malformed protocol tool payload (e.g. truncated SSE/JSON frame).
        if (isMalformedProtocolCall(stepResult)) {
          const firstRaw = stepResult.toolCalls[0]?.rawArguments ?? stepResult.text;
          const formatErr = new WispError(
            'FORMAT_FAILURE',
            `模型返回的工具调用帧损坏：${stepResult.toolCalls[0]?.parseError ?? 'unknown'}`,
            { requestId: lastRequestId },
          );
          await recordAuditEventBestEffort('format_failure');
          await recordTranscript(
            taskType,
            stepPreState.providerId,
            stepPreState.modelId,
            'format-failure',
            firstRaw,
            true,
          );
          return wrapDetail(
            makeOutcome({
              turnId,
              eventId: trigger.eventId,
              loopId: spec.loopId,
              loopKind: spec.loopKind,
              status: 'failed',
              text: null,
              externalSpeeches: [...externalSpeeches],
              stepsUsed,
              errorCode: 'FORMAT_FAILURE',
              errorMessage: formatErr.message,
            }),
            {
              requestId: lastRequestId,
              actionsExecuted,
              factsCommitted,
              error: formatErr,
            },
          );
        }

        if (stepResult.toolCalls.length === 0) {
          lastRawResponse = stepResult.text;
          const stepReasoning =
            typeof stepResult.reasoning === 'string' && stepResult.reasoning !== ''
              ? stepResult.reasoning
              : null;
          if (stepReasoning !== null) {
            lastRawReasoning = stepReasoning;
          }
          if (
            !stopDueToBudget &&
            acceptMidTurn &&
            loopState !== null &&
            loopState.acceptingMidTurn &&
            loopState.midTurnInbox.length > 0 &&
            (nextStep < currentMaxSteps || graceStepsUsed < maxGraceSteps)
          ) {
            if (nextStep >= currentMaxSteps) {
              graceStepsUsed += 1;
              currentMaxSteps += 1;
            }
            stepMessages.push({
              role: 'assistant',
              content: stepResult.text.trim() !== '' ? stepResult.text : '（继续处理新消息）',
              ...(stepReasoning !== null ? { reasoning: stepReasoning } : {}),
            });
            continue;
          }
          if (
            commitMode === 'chat-turn' &&
            !trigger.allowSilence &&
            externalSpeeches.length <= Math.max(0, requiredSpeechIndex)
          ) {
            if (speechCorrectionCount === 0 && nextStep < currentMaxSteps) {
              speechCorrectionCount += 1;
              stepMessages.push(
                {
                  role: 'assistant',
                  content: stepResult.text.trim() !== '' ? stepResult.text : '（无内容）',
                  ...(stepReasoning !== null ? { reasoning: stepReasoning } : {}),
                },
                {
                  role: 'user',
                  content:
                    '[system_reminder] 普通文本仅为内部思考，不会发送给任何渠道或用户。本回合来自桌面 UI 对话，请调用 ui_say（或结合实际场景调用对应渠道发言工具）发送你的回复。',
                },
              );
              continue;
            }
          } else if (
            commitMode === 'chat-turn' &&
            trigger.allowSilence &&
            trigger.sourceKind === 'external' &&
            externalSpeeches.length === 0 &&
            stepResult.text.trim() !== '' &&
            activeSpeechToolName !== null &&
            lastVisibleTools.some((t) => t.name === activeSpeechToolName)
          ) {
            if (speechCorrectionCount === 0 && nextStep < currentMaxSteps) {
              speechCorrectionCount += 1;
              stepMessages.push(
                {
                  role: 'assistant',
                  content: stepResult.text,
                  ...(stepReasoning !== null ? { reasoning: stepReasoning } : {}),
                },
                {
                  role: 'user',
                  content: `[system_reminder] 普通文本仅为内部思考，不会发送到当前外部频道。若要回复对方请调用 ${activeSpeechToolName}；若决定不回复请调用 stay_silent。`,
                },
              );
              continue;
            }
          }
          if (stepResult.text.trim() !== '') {
            lastStepFinalAssistantMsg = {
              role: 'assistant',
              content: stepResult.text,
              ...(stepReasoning !== null ? { reasoning: stepReasoning } : {}),
              ...(typeof stepResult.reasoningSignature === 'string' &&
              stepResult.reasoningSignature !== ''
                ? { reasoningSignature: stepResult.reasoningSignature }
                : {}),
            };
          }
          lastStepHadNoToolCalls = true;
          break;
        }

        // --- Hook 5: Execute tool batch via shared 6-stage pipeline ---
        const toolResults = await this.#deps.tools.executeBatch(
          stepResult.toolCalls,
          makeToolExecContext,
          loopCtx,
          {
            allowedToolNames: effectiveAllowedTools,
            scope,
            ...(liveTrace !== undefined
              ? {
                  onToolStart: (call: ToolCall) => {
                    liveTrace.startTool({
                      entityId: scope.entityId,
                      turnId,
                      stepIndex: step,
                      callId: call.callId,
                      name: call.name,
                      argsSummary:
                        call.parseError !== undefined && call.rawArguments !== undefined
                          ? call.rawArguments
                          : summarizeToolPayload(call.arguments),
                      startedAtMs: this.#deps.clock.wallNow(),
                    });
                  },
                  onToolEnd: (call: ToolCall, result: ToolExecutionResult) => {
                    liveTrace.endTool({
                      entityId: scope.entityId,
                      turnId,
                      stepIndex: step,
                      callId: call.callId,
                      ok: result.isError !== true,
                      ...(result.isError === true
                        ? { errorMessage: result.content }
                        : { resultSummary: result.content }),
                      ...(result.images !== undefined && result.images.length > 0
                        ? { attachedImages: result.images }
                        : {}),
                      finishedAtMs: this.#deps.clock.wallNow(),
                    });
                  },
                }
              : {}),
          },
        );

        const afterToolsLiveness = this.#checkLiveness(
          scope.entityId,
          stamp,
          turnAbort.signal,
        );
        if (!afterToolsLiveness.ok) {
          await recordCancelledReasoningIfCallerSignal();
          await recordAuditEventBestEffort('stale-drop');
          return wrapDetail(
            makeOutcome({
              turnId,
              eventId: trigger.eventId,
              loopId: spec.loopId,
              loopKind: spec.loopKind,
              status: 'halted',
              text: null,
              externalSpeeches: [...externalSpeeches],
              stepsUsed,
              errorCode: afterToolsLiveness.code,
              errorMessage: afterToolsLiveness.reason,
            }),
            {
              requestId: lastRequestId,
              actionsExecuted,
              factsCommitted,
              error: new WispError('KERNEL_HALTED', afterToolsLiveness.reason, {
                requestId: lastRequestId,
                originalCode: afterToolsLiveness.code,
              }),
            },
          );
        }

        stepMessages.push({
          role: 'assistant',
          content: stepResult.text,
          ...(typeof stepResult.reasoning === 'string' && stepResult.reasoning !== ''
            ? { reasoning: stepResult.reasoning }
            : {}),
          ...(typeof stepResult.reasoningSignature === 'string' &&
          stepResult.reasoningSignature !== ''
            ? { reasoningSignature: stepResult.reasoningSignature }
            : {}),
          toolCalls: stepResult.toolCalls,
        });
        recordToolResultStats(toolResults);
        appendToolResultsWithEphemeralImages(stepMessages, toolResults);

        if (!concluded && nextStep < currentMaxSteps && stepResult.toolCalls.length > 0) {
          const repeatedNames = new Set<string>();
          for (const call of stepResult.toolCalls) {
            const key = buildCanonicalToolCallKey(call.name, call.arguments);
            const nextCount = (turnToolCallCounts.get(key) ?? 0) + 1;
            turnToolCallCounts.set(key, nextCount);
            if ((readModeToolNames.has(call.name) && nextCount >= 2) || nextCount >= 3) {
              repeatedNames.add(call.name);
            }
          }
          if (repeatedNames.size > 0) {
            stepMessages.push({
              role: 'user',
              content: `[system_reminder] 本回合已重复调用相同参数的工具（${[...repeatedNames].join('、')}）。请直接依据上方已有结果决策并执行下一步行动或结束本回合，不要重复调用相同参数。`,
            });
          }
        }

        if (concluded) {
          lastRawResponse = stepResult.text;
          if (
            !stopDueToBudget &&
            acceptMidTurn &&
            loopState !== null &&
            loopState.acceptingMidTurn &&
            loopState.midTurnInbox.length > 0 &&
            (nextStep < currentMaxSteps || graceStepsUsed < maxGraceSteps)
          ) {
            if (nextStep >= currentMaxSteps) {
              graceStepsUsed += 1;
              currentMaxSteps += 1;
            }
            concluded = false;
            concludedSilent = false;
            continue;
          }
          break;
        }

        if (
          nextStep >= currentMaxSteps &&
          !stopDueToBudget &&
          acceptMidTurn &&
          loopState !== null &&
          loopState.acceptingMidTurn &&
          loopState.midTurnInbox.length > 0 &&
          graceStepsUsed < maxGraceSteps
        ) {
          graceStepsUsed += 1;
          currentMaxSteps += 1;
        }
      }

      // ---------------------------------------------------------------------
      // Step 6: UI direct-chat wrap-up call when no speech tool was called yet
      // ---------------------------------------------------------------------
      if (
        commitMode === 'chat-turn' &&
        !trigger.allowSilence &&
        !abortedByStepHook &&
        !concluded &&
        !concludedSilent &&
        externalSpeeches.length <= Math.max(0, requiredSpeechIndex) &&
        !(speechCorrectionCount > 0 && lastStepHadNoToolCalls)
      ) {
        const preWrapCheck = this.#checkLiveness(scope.entityId, stamp, turnAbort.signal);
        if (!preWrapCheck.ok) {
          await recordAuditEventBestEffort('stale-drop');
          return wrapDetail(
            makeOutcome({
              turnId,
              eventId: trigger.eventId,
              loopId: spec.loopId,
              loopKind: spec.loopKind,
              status: 'halted',
              text: null,
              externalSpeeches: [...externalSpeeches],
              stepsUsed,
              errorCode: preWrapCheck.code,
              errorMessage: preWrapCheck.reason,
            }),
            {
              requestId: lastRequestId ?? '',
              actionsExecuted,
              factsCommitted,
              error: new WispError('KERNEL_HALTED', preWrapCheck.reason, {
                requestId: lastRequestId,
                originalCode: preWrapCheck.code,
              }),
            },
          );
        }

        const stepMessagesBeforeWrapLen = stepMessages.length;
        const stepMessagesBeforeDraft = [...stepMessages];
        if (lastStepHadNoToolCalls) {
          stepMessages.push({
            role: 'assistant',
            content: lastRawResponse.trim() !== '' ? lastRawResponse : '（无内容）',
            ...(lastRawReasoning !== null ? { reasoning: lastRawReasoning } : {}),
          });
        }

        if (deferredNotes.length > lastDeferredCount) {
          const addedNotes = deferredNotes
            .slice(lastDeferredCount)
            .map((note) => `- ${note}`)
            .join('\n');
          lastDeferredCount = deferredNotes.length;
          if (addedNotes !== '') {
            stepMessages.push({
              role: 'user',
              content: `[deferred_notes]\n${addedNotes}`,
            });
          }
        }

        const speechToolNames = new Set<string>([UI_SAY_TOOL_NAME]);
        if (activeSpeechToolName !== null) {
          speechToolNames.add(activeSpeechToolName);
        }
        const speechOnlyTools = lastVisibleTools.filter((t) => speechToolNames.has(t.name));
        const wrapTools = speechOnlyTools.length > 0 ? speechOnlyTools : [...lastVisibleTools];

        const wrapReminderMsg: LlmMessage = {
          role: 'user',
          content:
            '[system_reminder] 普通文本仅为内部思考，不会发送给用户。请立即调用发言工具（如 ui_say 或对应场景的游戏发言工具）发送本回合回复。',
        };
        stepMessages.push(wrapReminderMsg);

        let wrapMessages = fitStepMessagesToBudget(
          lastBaseMessages,
          stepMessages,
          lastBudgetTokens,
          { protectTrailingReminder: true },
        ).messages;

        if (computeMessagesUnits(wrapMessages) > maxInputTokens) {
          if (lastStepHadNoToolCalls) {
            wrapMessages = fitStepMessagesToBudget(
              lastBaseMessages,
              [...stepMessagesBeforeDraft, wrapReminderMsg],
              maxInputTokens,
              { protectTrailingReminder: true },
            ).messages;
          }
          if (computeMessagesUnits(wrapMessages) > maxInputTokens) {
            const basePlusReminder = [...lastBaseMessages, wrapReminderMsg];
            wrapMessages =
              computeMessagesUnits(basePlusReminder) <= maxInputTokens
                ? basePlusReminder
                : [...lastBaseMessages];
          }
        }

        const wrapStep = nextStep;
        let wrapPreState: StepPreLlmState = {
          scope,
          loopId: spec.loopId,
          loopKind: spec.loopKind,
          turnId,
          step: wrapStep,
          trigger,
          ...(absorbedItems.length > 0
            ? { absorbedTriggers: absorbedItems.map((item) => item.trigger) }
            : {}),
          stamp,
          providerId: lastProviderId,
          modelId: lastModelId,
          messages: wrapMessages,
          tools: wrapTools,
          toolChoice: wrapTools.length > 0 ? 'auto' : 'none',
          maxOutputTokens: lastMaxOutputTokens,
          reasoningEffort: lastReasoningEffort,
          abort: false,
        };
        wrapPreState = await runPipeline(loopCtx, 'step/pre-llm', wrapPreState);
        let wrapReasoningEffort: ReasoningEffort | null =
          wrapPreState.reasoningEffort !== undefined
            ? wrapPreState.reasoningEffort
            : lastReasoningEffort;
        if (
          wrapReasoningEffort === 'none' &&
          stepMessages.some(
            (m) => m.role === 'assistant' && typeof m.reasoning === 'string' && m.reasoning.length > 0,
          )
        ) {
          wrapReasoningEffort = 'low';
          wrapPreState.reasoningEffort = 'low';
        }
        lastReasoningEffort = wrapReasoningEffort;
        lastSentMessages = wrapPreState.messages;

        if (wrapPreState.abort) {
          stepMessages.length = stepMessagesBeforeWrapLen;
          abortedByStepHook = true;
        } else {
          nextStep += 1;
          liveTrace?.startStep({
            entityId: scope.entityId,
            turnId,
            stepIndex: wrapStep,
            phase: 'wrap-up',
            modelId: wrapPreState.modelId,
            reasoningEffort: wrapReasoningEffort,
            startedAtMs: this.#deps.clock.wallNow(),
          });
          const wrapDeltaHandler = makeStepDeltaHandler(wrapStep);
          const wrapSubmitted = await this.#submitLlmStep({
            scope,
            trigger,
            stamp,
            providerId: wrapPreState.providerId,
            modelId: wrapPreState.modelId,
            messages: wrapPreState.messages,
            tools: wrapPreState.tools,
            toolChoice: wrapPreState.toolChoice,
            maxOutputTokens: wrapPreState.maxOutputTokens,
            reasoningEffort: wrapReasoningEffort,
            // 同第一处提交点：钳制落在 maxInputTokens（调度器真正读的字段）
            ...this.#stepBudget({
              scope,
              providerId: wrapPreState.providerId,
              modelId: wrapPreState.modelId,
              explicitContextWindowTokens: modelParams.contextWindowTokens,
              baseMaxInputTokens: maxInputTokens,
              fallbackTokens: entityContextWindowTokens,
              boundProviderId: scope.config.model.providerId,
              boundModelId: scope.config.model.modelId,
            }),
            lane,
            taskType,
            allowBackgroundIdle,
            continuationOfTurn: true,
            purpose: spec.loopKind,
            ...(spec.timeoutMs !== undefined ? { timeoutMs: spec.timeoutMs } : {}),
            ...(spec.streamIdleTimeoutMs !== undefined
              ? { streamIdleTimeoutMs: spec.streamIdleTimeoutMs }
              : {}),
            ...(wrapDeltaHandler !== undefined ? { onDelta: wrapDeltaHandler } : {}),
            turnSignal: turnAbort.signal,
          });

          if (!wrapSubmitted.ok) {
            liveTrace?.endStep({
              entityId: scope.entityId,
              turnId,
              stepIndex: wrapStep,
              status: 'failed',
              finishedAtMs: this.#deps.clock.wallNow(),
              reasoning: readInternalCapturedReasoning(wrapSubmitted.error),
            });
            if (!wrapSubmitted.halted) {
              appendFailureReasoningStep(
                'wrap-up',
                wrapStep,
                wrapSubmitted.error,
                wrapPreState.providerId,
                wrapPreState.modelId,
              );
            }
            await recordAuditEventBestEffort(dispositionForTurnError(wrapSubmitted.error));
            if (!wrapSubmitted.halted && capturedReasoningSteps.length > 0) {
              await recordTranscript(
                taskType,
                wrapPreState.providerId,
                wrapPreState.modelId,
                wrapSubmitted.errorCode,
                wrapSubmitted.errorMessage,
                true,
                failureRequestId(wrapSubmitted.error),
              );
            } else if (wrapSubmitted.halted) {
              await recordCancelledReasoningIfCallerSignal();
            }
            return wrapDetail(
              makeOutcome({
                turnId,
                eventId: trigger.eventId,
                loopId: spec.loopId,
                loopKind: spec.loopKind,
                status: wrapSubmitted.halted ? 'halted' : 'failed',
                text: null,
                externalSpeeches: [...externalSpeeches],
                stepsUsed,
                errorCode: wrapSubmitted.errorCode,
                errorMessage: wrapSubmitted.errorMessage,
              }),
              {
                requestId: lastRequestId ?? '',
                actionsExecuted,
                factsCommitted,
                error: wrapSubmitted.error,
              },
            );
          }

          stepsUsed += 1;
          const wrapScheduled = wrapSubmitted.result;
          lastRequestId = wrapScheduled.requestId;
          lastUsage = wrapScheduled.usage;
          if (lastUsage !== null && lastUsage.inputTokens > 0) {
            lastStepReportedInputTokens = lastUsage.inputTokens;
          }
          lastRawResponse = wrapScheduled.rawText ?? '';
          liveTraceFinalHint = lastRawResponse;
          lastRawReasoning =
            typeof wrapScheduled.reasoning === 'string' && wrapScheduled.reasoning !== ''
              ? wrapScheduled.reasoning
              : null;
          liveTrace?.endStep({
            entityId: scope.entityId,
            turnId,
            stepIndex: wrapStep,
            status: 'completed',
            finishedAtMs: this.#deps.clock.wallNow(),
            reasoning: lastRawReasoning,
            text: lastRawResponse,
          });

          // D6 收束调用同样是真实发生的一步，按 `phase: 'wrap-up'` 采集。
          appendReasoningStep(
            'wrap-up',
            wrapStep,
            wrapScheduled,
            wrapPreState.providerId,
            wrapPreState.modelId,
          );

          const postWrapCheck = this.#checkLiveness(scope.entityId, stamp, turnAbort.signal);
          if (!postWrapCheck.ok) {
            await recordAuditEventBestEffort('stale-drop');
            return wrapDetail(
              makeOutcome({
                turnId,
                eventId: trigger.eventId,
                loopId: spec.loopId,
                loopKind: spec.loopKind,
                status: 'halted',
                text: null,
                externalSpeeches: [...externalSpeeches],
                stepsUsed,
                errorCode: postWrapCheck.code,
                errorMessage: postWrapCheck.reason,
              }),
              {
                requestId: lastRequestId,
                actionsExecuted,
                factsCommitted,
                error: new WispError('KERNEL_HALTED', postWrapCheck.reason, {
                  requestId: lastRequestId,
                  originalCode: postWrapCheck.code,
                }),
              },
            );
          }

          if (wrapScheduled.resultCode !== 'ok') {
            const isHalted = wrapScheduled.resultCode === 'cancelled';
            const mappedCode = mapScheduledFailureCode(wrapScheduled.resultCode);
            const errMsg = `收束调用结束状态异常：${wrapScheduled.resultCode}`;
            const errObj = new WispError(mappedCode, errMsg, { requestId: wrapScheduled.requestId });
            await recordAuditEventBestEffort(dispositionForTurnError(errObj));
            return wrapDetail(
              makeOutcome({
                turnId,
                eventId: trigger.eventId,
                loopId: spec.loopId,
                loopKind: spec.loopKind,
                status: isHalted ? 'halted' : 'failed',
                text: null,
                externalSpeeches: [...externalSpeeches],
                stepsUsed,
                errorCode: mappedCode,
                errorMessage: errMsg,
              }),
              {
                requestId: wrapScheduled.requestId,
                actionsExecuted,
                factsCommitted,
                error: errObj,
              },
            );
          }

          const wrapToolCalls = wrapScheduled.toolCalls ?? [];
          const wrapRawResult: GatewayResult = {
            text: wrapScheduled.rawText ?? '',
            toolCalls: wrapToolCalls,
            stopReason:
              wrapScheduled.stopReason ?? (wrapToolCalls.length > 0 ? 'tool_use' : 'end_turn'),
            usage: wrapScheduled.usage,
            ...(typeof wrapScheduled.reasoning === 'string' && wrapScheduled.reasoning !== ''
              ? { reasoning: wrapScheduled.reasoning }
              : {}),
          };

          let wrapPostState: StepPostLlmState = {
            scope,
            loopId: spec.loopId,
            loopKind: spec.loopKind,
            turnId,
            step: wrapStep,
            trigger,
            ...(absorbedItems.length > 0
              ? { absorbedTriggers: absorbedItems.map((item) => item.trigger) }
              : {}),
            stamp,
            result: wrapRawResult,
          };
          wrapPostState = await runPipeline(loopCtx, 'step/post-llm', wrapPostState);

          const postWrapHookCheck = this.#checkLiveness(scope.entityId, stamp, turnAbort.signal);
          if (!postWrapHookCheck.ok) {
            await recordAuditEventBestEffort('stale-drop');
            return wrapDetail(
              makeOutcome({
                turnId,
                eventId: trigger.eventId,
                loopId: spec.loopId,
                loopKind: spec.loopKind,
                status: 'halted',
                text: null,
                externalSpeeches: [...externalSpeeches],
                stepsUsed,
                errorCode: postWrapHookCheck.code,
                errorMessage: postWrapHookCheck.reason,
              }),
              {
                requestId: lastRequestId,
                actionsExecuted,
                factsCommitted,
                error: new WispError('KERNEL_HALTED', postWrapHookCheck.reason, {
                  requestId: lastRequestId,
                  originalCode: postWrapHookCheck.code,
                }),
              },
            );
          }

          lastRawResponse = wrapPostState.result.text;
          const wrapReasoning =
            typeof wrapPostState.result.reasoning === 'string' &&
            wrapPostState.result.reasoning !== ''
              ? wrapPostState.result.reasoning
              : null;
          if (wrapReasoning !== null) {
            lastRawReasoning = wrapReasoning;
          }

          if (isMalformedProtocolCall(wrapPostState.result)) {
            const firstRaw =
              wrapPostState.result.toolCalls[0]?.rawArguments ?? wrapPostState.result.text;
            const formatErr = new WispError(
              'FORMAT_FAILURE',
              `模型返回的工具调用帧损坏：${wrapPostState.result.toolCalls[0]?.parseError ?? 'unknown'}`,
              { requestId: lastRequestId },
            );
            await recordAuditEventBestEffort('format_failure');
            await recordTranscript(
              taskType,
              wrapPreState.providerId,
              wrapPreState.modelId,
              'format-failure',
              firstRaw,
              true,
            );
            return wrapDetail(
              makeOutcome({
                turnId,
                eventId: trigger.eventId,
                loopId: spec.loopId,
                loopKind: spec.loopKind,
                status: 'failed',
                text: null,
                externalSpeeches: [...externalSpeeches],
                stepsUsed,
                errorCode: 'FORMAT_FAILURE',
                errorMessage: formatErr.message,
              }),
              {
                requestId: lastRequestId,
                actionsExecuted,
                factsCommitted,
                error: formatErr,
              },
            );
          }

          if (wrapPostState.result.toolCalls.length > 0) {
            const wrapAllowedTools = new Set<string>(
              wrapPreState.toolChoice === 'none'
                ? []
                : wrapPreState.tools.map((t) => t.name),
            );
            const wrapToolResults = await this.#deps.tools.executeBatch(
              wrapPostState.result.toolCalls,
              makeToolExecContext,
              loopCtx,
              {
                allowedToolNames: wrapAllowedTools,
                scope,
                ...(liveTrace !== undefined
                  ? {
                      onToolStart: (call: ToolCall) => {
                        liveTrace.startTool({
                          entityId: scope.entityId,
                          turnId,
                          stepIndex: wrapStep,
                          callId: call.callId,
                          name: call.name,
                          argsSummary:
                            call.parseError !== undefined && call.rawArguments !== undefined
                              ? call.rawArguments
                              : summarizeToolPayload(call.arguments),
                          startedAtMs: this.#deps.clock.wallNow(),
                        });
                      },
                      onToolEnd: (call: ToolCall, result: ToolExecutionResult) => {
                        liveTrace.endTool({
                          entityId: scope.entityId,
                          turnId,
                          stepIndex: wrapStep,
                          callId: call.callId,
                          ok: result.isError !== true,
                          ...(result.isError === true
                            ? { errorMessage: result.content }
                            : { resultSummary: result.content }),
                          ...(result.images !== undefined && result.images.length > 0
                            ? { attachedImages: result.images }
                            : {}),
                          finishedAtMs: this.#deps.clock.wallNow(),
                        });
                      },
                    }
                  : {}),
              },
            );
            const afterWrapToolsCheck = this.#checkLiveness(
              scope.entityId,
              stamp,
              turnAbort.signal,
            );
            if (!afterWrapToolsCheck.ok) {
              await recordCancelledReasoningIfCallerSignal();
              await recordAuditEventBestEffort('stale-drop');
              return wrapDetail(
                makeOutcome({
                  turnId,
                  eventId: trigger.eventId,
                  loopId: spec.loopId,
                  loopKind: spec.loopKind,
                  status: 'halted',
                  text: null,
                  externalSpeeches: [...externalSpeeches],
                  stepsUsed,
                  errorCode: afterWrapToolsCheck.code,
                  errorMessage: afterWrapToolsCheck.reason,
                }),
                {
                  requestId: lastRequestId,
                  actionsExecuted,
                  factsCommitted,
                  error: new WispError('KERNEL_HALTED', afterWrapToolsCheck.reason, {
                    requestId: lastRequestId,
                    originalCode: afterWrapToolsCheck.code,
                  }),
                },
              );
            }
            recordToolResultStats(wrapToolResults);
            stepMessages.push({
              role: 'assistant',
              content: wrapPostState.result.text,
              ...(wrapReasoning !== null ? { reasoning: wrapReasoning } : {}),
              toolCalls: wrapPostState.result.toolCalls,
            });
            for (const res of wrapToolResults) {
              stepMessages.push({
                role: 'tool',
                toolCallId: res.callId,
                name: res.name,
                content: res.content,
                ...(res.isError ? { isError: true } : {}),
              });
            }
            for (let i = 0; i < stepMessages.length; i += 1) {
              const existing = stepMessages[i];
              if (existing !== undefined && isEphemeralVisionUserMessage(existing)) {
                stepMessages[i] = { role: 'user', content: EPHEMERAL_VISION_RELEASED_TEXT };
              }
            }
          } else {
            stepMessages.push({
              role: 'assistant',
              content:
                wrapPostState.result.text.trim() !== ''
                  ? wrapPostState.result.text
                  : '（无内容）',
              ...(wrapReasoning !== null ? { reasoning: wrapReasoning } : {}),
            });
          }
        }
      }

      if (
        !stopDueToBudget &&
        !abortedByStepHook &&
        acceptMidTurn &&
        loopState !== null &&
        loopState.acceptingMidTurn &&
        loopState.midTurnInbox.length > 0 &&
        graceStepsUsed < maxGraceSteps
      ) {
        graceStepsUsed += 1;
        currentMaxSteps = Math.max(currentMaxSteps + 1, nextStep + 1);
        concluded = false;
        concludedSilent = false;
        lastStepHadNoToolCalls = false;
        continue stepCycle;
      }
      break stepCycle;
      }

      if (loopState !== null) {
        loopState.acceptingMidTurn = false;
      }

      // ---------------------------------------------------------------------
      // Step 6.5: UI direct-chat non-empty speech tool enforcement
      // ---------------------------------------------------------------------
      if (
        commitMode === 'chat-turn' &&
        !trigger.allowSilence &&
        (concludedSilent || externalSpeeches.length <= Math.max(0, requiredSpeechIndex))
      ) {
        const reqErr = new WispError(
          'USER_RESPONSE_REQUIRED',
          '用户直接对话不可沉默（必须通过发言工具输出非空回复）',
          { requestId: lastRequestId },
        );
        await recordAuditEventBestEffort('user_response_required');
        // 失败转录：这条路径上模型确实返回过（可能还调了工具），推理已经采集在数组里，
        // 不写出去就等于"模型想过什么"又一次随失败一起蒸发。
        if (capturedReasoningSteps.length > 0) {
          await recordTranscript(
            taskType,
            lastProviderId,
            lastModelId,
            'USER_RESPONSE_REQUIRED',
            reqErr.message,
            true,
            lastRequestId,
          );
        }
        return wrapDetail(
          makeOutcome({
            turnId,
            eventId: trigger.eventId,
            loopId: spec.loopId,
            loopKind: spec.loopKind,
            status: 'failed',
            text: null,
            externalSpeeches: [...externalSpeeches],
            stepsUsed,
            errorCode: 'USER_RESPONSE_REQUIRED',
            errorMessage: reqErr.message,
          }),
          {
            requestId: lastRequestId ?? '',
            actionsExecuted,
            factsCommitted,
            error: reqErr,
          },
        );
      }

      // ---------------------------------------------------------------------
      // Step 7 (Hook 6): `turn/commit` inside `ResultCommitFence`
      // ---------------------------------------------------------------------
      let committedOutcome: TurnOutcome | null = null;
      let committedError: unknown = undefined;
      let committedAtMs = 0;

      await this.#deps.commitFence.run(async () => {
        // Re-validate Gate, entity active, and WorkStamp synchronously INSIDE
        // ResultCommitFence before any memory write (S4 late-result zero-commit).
        const fenceCheck = this.#checkLiveness(scope.entityId, stamp, turnAbort.signal);
        if (!fenceCheck.ok) {
          committedError = new WispError('KERNEL_HALTED', fenceCheck.reason, {
            requestId: lastRequestId,
            originalCode: fenceCheck.code,
          });
          committedOutcome = makeOutcome({
            turnId,
            eventId: trigger.eventId,
            loopId: spec.loopId,
            loopKind: spec.loopKind,
            status: 'halted',
            text: null,
            externalSpeeches: [...externalSpeeches],
            stepsUsed,
            errorCode: fenceCheck.code,
            errorMessage: fenceCheck.reason,
          });
          return;
        }

        if (this.#deps.faults !== undefined) {
          await this.#deps.faults.hit('commit-write', {
            requestId: lastRequestId,
            lastSeq: null,
          });
        }

        const postFaultCheck = this.#checkLiveness(scope.entityId, stamp, turnAbort.signal);
        if (!postFaultCheck.ok) {
          committedError = new WispError('KERNEL_HALTED', postFaultCheck.reason, {
            requestId: lastRequestId,
            originalCode: postFaultCheck.code,
          });
          committedOutcome = makeOutcome({
            turnId,
            eventId: trigger.eventId,
            loopId: spec.loopId,
            loopKind: spec.loopKind,
            status: 'halted',
            text: null,
            externalSpeeches: [...externalSpeeches],
            stepsUsed,
            errorCode: postFaultCheck.code,
            errorMessage: postFaultCheck.reason,
          });
          return;
        }

        const uiSpeeches = externalSpeeches.filter((s) => s.channel === UI_SPEECH_CHANNEL);
        let initialText: string | null;
        let initialSilent: boolean;

        if (commitMode === 'side-effect-only') {
          initialText = null;
          initialSilent = concludedSilent && externalSpeeches.length === 0;
        } else {
          // Plain LLM text is strictly internal thinking across ALL trigger kinds;
          // only explicit UI channel speeches (ui_say) populate UI reply text.
          initialText =
            uiSpeeches.length > 0 ? uiSpeeches.map((s) => s.text).join('\n') : null;
          initialSilent = externalSpeeches.length === 0;
        }

        const hadInitialUiText = initialText !== null;
        const absorbedTriggers = absorbedItems.map((item) => item.trigger);

        let commitState: TurnCommitState = {
          scope,
          loopId: spec.loopId,
          loopKind: spec.loopKind,
          turnId,
          trigger,
          ...(absorbedTriggers.length > 0 ? { absorbedTriggers } : {}),
          stamp,
          commitMode,
          text: initialText,
          externalSpeeches: [...externalSpeeches],
          silent: initialSilent,
          stepsUsed,
        };

        commitState = await runPipeline(loopCtx, 'turn/commit', commitState);

        // Final synchronous liveness verification before SQLite writes.
        const postCommitHookCheck = this.#checkLiveness(
          scope.entityId,
          stamp,
          turnAbort.signal,
        );
        if (!postCommitHookCheck.ok) {
          committedError = new WispError('KERNEL_HALTED', postCommitHookCheck.reason, {
            requestId: lastRequestId,
            originalCode: postCommitHookCheck.code,
          });
          committedOutcome = makeOutcome({
            turnId,
            eventId: trigger.eventId,
            loopId: spec.loopId,
            loopKind: spec.loopKind,
            status: 'halted',
            text: null,
            externalSpeeches: [...commitState.externalSpeeches],
            stepsUsed,
            errorCode: postCommitHookCheck.code,
            errorMessage: postCommitHookCheck.reason,
          });
          return;
        }

        committedAtMs = this.#deps.clock.wallNow();

        if (commitMode === 'side-effect-only') {
          await recordTranscript(
            taskType,
            lastProviderId,
            lastModelId,
            'ok',
            lastRawResponse,
            false,
          );
          // Never write user/assistant rows into the desktop turns table.
          committedOutcome = makeOutcome({
            turnId,
            eventId: trigger.eventId,
            loopId: spec.loopId,
            loopKind: spec.loopKind,
            status: commitState.silent ? 'silent' : 'responded',
            text: null,
            externalSpeeches: commitState.silent ? [] : [...commitState.externalSpeeches],
            stepsUsed,
          });
          return;
        }

        const commitTrigger = commitState.trigger;
        const commitAbsorbed = commitState.absorbedTriggers ?? absorbedTriggers;

        // Persist the inbound event inside ResultCommitFence if not yet recorded lazily.
        if (!eventRecorded) {
          await scope.memory.append({
            kind: 'event',
            eventId: commitTrigger.eventId,
            sourceKind: commitTrigger.sourceKind,
            sourceActorId: commitTrigger.sourceActorId,
            sourceRef: {
              loopId: spec.loopId,
              loopKind: spec.loopKind,
              ...commitTrigger.meta,
            },
            payload: { text: commitTrigger.content },
            createdAtMs: commitTrigger.createdAtMs,
            disposition: 'accepted',
          });
          eventRecorded = true;
        }

        const seenEventIds = new Set<string>([commitTrigger.eventId]);
        for (const abs of commitAbsorbed) {
          if (abs.meta['eventRecorded'] === true || seenEventIds.has(abs.eventId)) continue;
          seenEventIds.add(abs.eventId);
          await scope.memory.append({
            kind: 'event',
            eventId: abs.eventId,
            sourceKind: abs.sourceKind,
            sourceActorId: abs.sourceActorId,
            sourceRef: {
              loopId: spec.loopId,
              loopKind: spec.loopKind,
              absorbedIntoTurnId: turnId,
              ...abs.meta,
            },
            payload: { text: abs.content },
            createdAtMs: abs.createdAtMs,
            disposition: 'accepted',
          });
        }

        const uiClearedByHook =
          hadInitialUiText &&
          (commitState.text === null || commitState.text.trim() === '');
        const effectiveExternalSpeeches = uiClearedByHook
          ? commitState.externalSpeeches.filter((s) => s.channel !== UI_SPEECH_CHANNEL)
          : [...commitState.externalSpeeches];
        const committedUiSpeeches = effectiveExternalSpeeches.filter(
          (s) => s.channel === UI_SPEECH_CHANNEL,
        );
        const committedPlaySpeeches = effectiveExternalSpeeches.filter(
          (s) =>
            s.channel !== UI_SPEECH_CHANNEL &&
            !s.channel.startsWith('peer:') &&
            !s.channel.startsWith('group:'),
        );
        const committedPeerSpeeches = effectiveExternalSpeeches.filter((s) =>
          s.channel.startsWith('peer:'),
        );
        const committedGroupSpeeches = effectiveExternalSpeeches.filter((s) =>
          s.channel.startsWith('group:'),
        );
        const uiReplyText =
          commitState.text !== null && commitState.text.trim() !== ''
            ? commitState.text
            : !hadInitialUiText && committedUiSpeeches.length > 0
              ? committedUiSpeeches.map((s) => s.text).join('\n')
              : null;
        const nonUiText =
          committedPlaySpeeches.length > 0
            ? committedPlaySpeeches.map((s) => s.text).join('\n')
            : null;
        const peerReplyText =
          committedPeerSpeeches.length > 0
            ? committedPeerSpeeches.map((s) => s.text).join('\n')
            : null;
        const groupReplyText =
          committedGroupSpeeches.length > 0
            ? committedGroupSpeeches.map((s) => s.text).join('\n')
            : null;
        const kernelMemory = scope.memory as unknown as {
          append(entry: MemoryAppend): Promise<void>;
        };
        const inWorldSession =
          commitTrigger.meta['inWorldSession'] === true ||
          commitAbsorbed.some((t) => t.meta['inWorldSession'] === true);
        const isInWorldPlayerExternal = (t: TriggerEnvelope): boolean =>
          t.sourceKind === 'external' &&
          t.meta['via'] !== 'test.world.inject' &&
          (t.meta['inWorldSession'] === true ||
            (inWorldSession && t.meta['inWorldSession'] !== false)) &&
          t.content.trim() !== '';
        const formatInWorldPlayerContent = (t: TriggerEnvelope): string => {
          const actor = t.sourceActorId !== null ? t.sourceActorId.trim() : '';
          if (actor === '') return t.content;
          if (
            t.content.startsWith(`${actor}:`) ||
            t.content.startsWith(`${actor}：`) ||
            t.content.startsWith(`[${actor}]`)
          ) {
            return t.content;
          }
          return `${actor}: ${t.content}`;
        };

        const chatUserEntries: Array<{
          readonly eventId: string;
          readonly content: string;
          readonly createdAtMs: number;
        }> = [];
        const playUserEntries: Array<{
          readonly eventId: string;
          readonly content: string;
          readonly createdAtMs: number;
        }> = [];

        if (isInWorldPlayerExternal(commitTrigger)) {
          playUserEntries.push({
            eventId: commitTrigger.eventId,
            content: formatInWorldPlayerContent(commitTrigger),
            createdAtMs: commitTrigger.createdAtMs,
          });
        } else if (commitTrigger.sourceKind === 'ui-user') {
          chatUserEntries.push({
            eventId: commitTrigger.eventId,
            content: commitTrigger.content,
            createdAtMs: commitTrigger.createdAtMs,
          });
        }
        for (const abs of commitAbsorbed) {
          if (isInWorldPlayerExternal(abs)) {
            playUserEntries.push({
              eventId: abs.eventId,
              content: formatInWorldPlayerContent(abs),
              createdAtMs: abs.createdAtMs,
            });
          } else if (abs.sourceKind === 'ui-user') {
            chatUserEntries.push({
              eventId: abs.eventId,
              content: abs.content,
              createdAtMs: abs.createdAtMs,
            });
          }
        }
        chatUserEntries.sort((a, b) => a.createdAtMs - b.createdAtMs);
        playUserEntries.sort((a, b) => a.createdAtMs - b.createdAtMs);

        // Always persist in-world external player inputs into isolated `play_event` channel,
        // even when `trigger.allowSilence === true` or the entity stays silent.
        for (let idx = 0; idx < playUserEntries.length; idx += 1) {
          const entry = playUserEntries[idx]!;
          await kernelMemory.append({
            kind: 'turn',
            turnId: idx === 0 ? `${turnId}:play-user` : `${turnId}:play-user:${idx}`,
            eventId: entry.eventId,
            role: 'user',
            content: entry.content,
            createdAtMs: entry.createdAtMs,
            requestId: lastRequestId,
            turnKind: 'play_event',
          });
        }
        const maxPlayUserCreatedAtMs = playUserEntries.reduce(
          (max, entry) => Math.max(max, entry.createdAtMs),
          0,
        );

        if (chatUserEntries.length > 0 || !trigger.allowSilence) {
          for (let idx = 0; idx < chatUserEntries.length; idx += 1) {
            const entry = chatUserEntries[idx]!;
            await scope.memory.append({
              kind: 'turn',
              turnId: idx === 0 ? `${turnId}:user` : `${turnId}:user:${idx}`,
              eventId: entry.eventId,
              role: 'user',
              content: entry.content,
              createdAtMs: entry.createdAtMs,
              requestId: lastRequestId,
              turnKind: 'chat',
            });
          }
          const maxUserCreatedAtMs = chatUserEntries.reduce(
            (max, entry) => Math.max(max, entry.createdAtMs),
            0,
          );
          if (!commitState.silent && uiReplyText !== null) {
            await scope.memory.append({
              kind: 'turn',
              turnId: `${turnId}:assistant`,
              eventId: trigger.eventId,
              role: 'assistant',
              content: uiReplyText,
              createdAtMs: Math.max(committedAtMs, maxUserCreatedAtMs + 1),
              requestId: lastRequestId,
              turnKind: 'chat',
            });
          }
          if (!commitState.silent && nonUiText !== null) {
            await kernelMemory.append({
              kind: 'turn',
              turnId: uiReplyText !== null ? `${turnId}:external` : `${turnId}:assistant`,
              eventId: trigger.eventId,
              role: 'assistant',
              content: nonUiText,
              createdAtMs: Math.max(
                committedAtMs,
                maxUserCreatedAtMs + (uiReplyText !== null ? 2 : 1),
                maxPlayUserCreatedAtMs + 1,
              ),
              requestId: lastRequestId,
              turnKind: 'play_event',
            });
          }
          if (!commitState.silent && peerReplyText !== null) {
            await kernelMemory.append({
              kind: 'turn',
              turnId: `${turnId}:peer`,
              eventId: trigger.eventId,
              role: 'assistant',
              content: peerReplyText,
              createdAtMs: Math.max(
                committedAtMs,
                maxUserCreatedAtMs + (uiReplyText !== null || nonUiText !== null ? 3 : 1),
                maxPlayUserCreatedAtMs + 1,
              ),
              requestId: lastRequestId,
              turnKind: 'play_event',
            });
          }
          await recordTranscript(
            taskType,
            lastProviderId,
            lastModelId,
            'ok',
            lastRawResponse,
            false,
          );
          committedOutcome = makeOutcome({
            turnId,
            eventId: trigger.eventId,
            loopId: spec.loopId,
            loopKind: spec.loopKind,
            status: 'responded',
            text: uiReplyText,
            externalSpeeches: effectiveExternalSpeeches,
            stepsUsed,
          });
          return;
        }

        // commitMode === 'chat-turn' && trigger.allowSilence === true && no chatUserEntries
        // UI 主动消息落 `'chat'`（由 ui_say 显式发出），游戏/外部渠道发言独立落 `'play_event'`，peer 通道使用 `:peer` 后缀与游戏对话隔离；
        // group 通道发言由群聊存储托管，不写入 `turns` 但仍返回 responded 与 externalSpeeches。
        if (
          !commitState.silent &&
          (uiReplyText !== null ||
            nonUiText !== null ||
            peerReplyText !== null ||
            groupReplyText !== null)
        ) {
          if (uiReplyText !== null) {
            await scope.memory.append({
              kind: 'turn',
              turnId: `${turnId}:assistant`,
              eventId: trigger.eventId,
              role: 'assistant',
              content: uiReplyText,
              createdAtMs: committedAtMs,
              requestId: lastRequestId,
              turnKind: 'chat',
            });
          }
          if (nonUiText !== null) {
            await kernelMemory.append({
              kind: 'turn',
              turnId: uiReplyText !== null ? `${turnId}:external` : `${turnId}:assistant`,
              eventId: trigger.eventId,
              role: 'assistant',
              content: nonUiText,
              createdAtMs: Math.max(
                uiReplyText !== null ? committedAtMs + 1 : committedAtMs,
                maxPlayUserCreatedAtMs + 1,
              ),
              requestId: lastRequestId,
              turnKind: 'play_event',
            });
          }
          if (peerReplyText !== null) {
            await kernelMemory.append({
              kind: 'turn',
              turnId: `${turnId}:peer`,
              eventId: trigger.eventId,
              role: 'assistant',
              content: peerReplyText,
              createdAtMs: Math.max(
                uiReplyText !== null || nonUiText !== null ? committedAtMs + 1 : committedAtMs,
                maxPlayUserCreatedAtMs + 1,
              ),
              requestId: lastRequestId,
              turnKind: 'play_event',
            });
          }
          await recordTranscript(
            taskType,
            lastProviderId,
            lastModelId,
            'ok',
            lastRawResponse,
            false,
          );
          committedOutcome = makeOutcome({
            turnId,
            eventId: trigger.eventId,
            loopId: spec.loopId,
            loopKind: spec.loopKind,
            status: 'responded',
            text: uiReplyText,
            externalSpeeches: effectiveExternalSpeeches,
            stepsUsed,
          });
          return;
        }

        await recordTranscript(
          taskType,
          lastProviderId,
          lastModelId,
          'ok',
          lastRawResponse,
          false,
        );
        // Legal silence: write ZERO assistant turns to memory.db.
        committedOutcome = makeOutcome({
          turnId,
          eventId: trigger.eventId,
          loopId: spec.loopId,
          loopKind: spec.loopKind,
          status: 'silent',
          text: null,
          externalSpeeches: [],
          stepsUsed,
        });
      });

      const finalOutcome: TurnOutcome =
        committedOutcome ??
        makeOutcome({
          turnId,
          eventId: trigger.eventId,
          loopId: spec.loopId,
          loopKind: spec.loopKind,
          status: 'failed',
          text: null,
          externalSpeeches: [...externalSpeeches],
          stepsUsed,
          errorCode: 'INTERNAL',
          errorMessage: '回合提交未产出结果',
        });

      // ---------------------------------------------------------------------
      // Step 8 (Hook 7): `turn/post-commit` AFTER `ResultCommitFence` exits
      // ---------------------------------------------------------------------
      if (finalOutcome.status !== 'halted' && finalOutcome.status !== 'failed') {
        const absorbedTriggers = absorbedItems.map((item) => item.trigger);
        if (
          (finalOutcome.status === 'responded' || finalOutcome.status === 'silent') &&
          playWindowEligible &&
          activePlayWindowKey !== null &&
          lastProviderId === activePlayWindowKey.providerId &&
          lastModelId === activePlayWindowKey.modelId &&
          !absorbedTriggers.some((t) => t.sourceKind === 'ui-user' || t.sourceKind === 'peer')
        ) {
          const rawTurnStepMsgs: LlmMessage[] = [
            ...stepMessages,
            ...(lastStepFinalAssistantMsg !== null ? [lastStepFinalAssistantMsg] : []),
          ];
          const sanitizedStepMsgs = sanitizeTurnMessagesForWindow(rawTurnStepMsgs);
          if (sanitizedStepMsgs.length === 0) {
            sanitizedStepMsgs.push({ role: 'assistant', content: '（保持静默）' });
          }
          const committedWindowAtMs =
            committedAtMs > 0 ? committedAtMs : this.#deps.clock.wallNow();

          if (usedPlayWindowContinuation) {
            const win = this.#playWindows.get(queueKey);
            if (win !== undefined && isPlaySessionWindowCompatible(win, activePlayWindowKey)) {
              const startIdx = win.historyMessages.length;
              if (turnPlayDeltaMessage !== null) {
                win.historyMessages.push(turnPlayDeltaMessage);
              }
              win.historyMessages.push(...sanitizedStepMsgs);
              win.turnSpans.push({
                startIdx,
                endIdx: win.historyMessages.length,
                turnId,
                committedAtMs: committedWindowAtMs,
              });
              win.lastDynamicMap = new Map(lastDynamicMap);
              for (const snippet of turnPlayNewMemorySnippets) {
                win.seenMemorySnippets.add(snippet);
              }
              win.lastKnownInputTokens =
                lastStepReportedInputTokens > 0
                  ? lastStepReportedInputTokens
                  : estimateMessagesTokens(win.prefixMessages) +
                    estimateMessagesTokens(win.historyMessages);
            }
          } else if (startingFreshPlayWindow) {
            this.#pendingPlayCheckpoints.delete(queueKey);
            const prefixMessages = [...lastBaseMessages];
            const windowState: PlaySessionWindowState = {
              entityId: scope.entityId,
              loopId: spec.loopId,
              key: activePlayWindowKey,
              startedAtMs: committedWindowAtMs,
              prefixMessages,
              historyMessages: sanitizedStepMsgs,
              turnSpans: [
                {
                  startIdx: 0,
                  endIdx: sanitizedStepMsgs.length,
                  turnId,
                  committedAtMs: committedWindowAtMs,
                },
              ],
              lastDynamicMap: new Map(lastDynamicMap),
              seenMemorySnippets: new Set(turnPlaySeedMemorySnippets),
              lastKnownInputTokens:
                lastStepReportedInputTokens > 0
                  ? lastStepReportedInputTokens
                  : estimateMessagesTokens(prefixMessages) +
                    estimateMessagesTokens(sanitizedStepMsgs),
              prunedCount: 0,
              compactionCount: 0,
            };
            this.#playWindows.set(queueKey, windowState);
          }
        }
        const record: TurnCommittedRecord = {
          entityId: scope.entityId,
          loopId: spec.loopId,
          loopKind: spec.loopKind,
          turnId,
          eventId: trigger.eventId,
          trigger,
          ...(absorbedTriggers.length > 0 ? { absorbedTriggers } : {}),
          outcome: finalOutcome,
          committedAtMs: committedAtMs > 0 ? committedAtMs : this.#deps.clock.wallNow(),
        };
        await runSerialVoid(loopCtx, 'turn/post-commit', [record], {
          containErrors: true,
          onError: (err) => this.#reportError(err, 'turn/post-commit'),
        });
      }

      return wrapDetail(finalOutcome, {
        requestId: lastRequestId ?? '',
        actionsExecuted,
        factsCommitted,
        ...(committedError !== undefined ? { error: committedError } : {}),
      });
    } catch (err: unknown) {
      const liveness = this.#checkLiveness(scope.entityId, stamp, turnAbort.signal);
      const halted = !liveness.ok || isHaltLikeError(err);
      if (halted) {
        await recordCancelledReasoningIfCallerSignal();
      }
      await recordAuditEventBestEffort(dispositionForTurnError(err));
      return wrapDetail(
        makeOutcome({
          turnId,
          eventId: trigger.eventId,
          loopId: spec.loopId,
          loopKind: spec.loopKind,
          status: halted ? 'halted' : 'failed',
          text: null,
          externalSpeeches: [...externalSpeeches],
          stepsUsed,
          errorCode: halted && !liveness.ok ? liveness.code : errorCode(err),
          errorMessage: halted && !liveness.ok ? liveness.reason : errorMessage(err),
        }),
        {
          requestId: lastRequestId ?? '',
          actionsExecuted,
          factsCommitted,
          error:
            halted && !liveness.ok
              ? new WispError(
                  liveness.code === 'STALE_WORK_STAMP' ? 'KERNEL_HALTED' : liveness.code,
                  liveness.reason,
                  { requestId: lastRequestId },
                )
              : err,
        },
      );
    } finally {
      if (liveTrace !== undefined && liveTraceStarted) {
        liveTrace.endTurn({
          entityId: scope.entityId,
          turnId,
          status: 'aborted',
          finishedAtMs: this.#deps.clock.wallNow(),
        });
      }
      this.#activeTurns.delete(activeEntry);
      cleanupSpecSignal?.();
      disposeScopeAbortHook?.();
    }
  }

  /**
   * 按**本次真正要提交的** provider/model 解析上下文窗口。
   *
   * 为什么每次提交前都要重新解析，而不是复用回合开始时算出的那个值：
   * `step/pre-llm` 钩子可以把 `stepPreState.providerId` / `modelId` 改掉
   * （生产上是 `@wisp/play` 的自主巡检 `autonomyModelOverride`）。
   *
   * ⚠️ 关键一：调度器的预算判定读的是 `SchedulerSubmit.maxInputTokens`
   * （`scheduler/index.ts:1670-1676`），**不读** `contextWindowTokens`
   * （那个字段只被 `assemblePrompt` 用，而生产路径不经过它）。所以本方法的
   * 结果必须用来**钳制 `maxInputTokens`**，只填 `contextWindowTokens` 是无效的。
   *
   * ⚠️ 关键二：`explicit`（实体手填的窗口）**不能无条件直接返回**。
   * 手填值描述的是「实体绑定的那个模型」的上限；一旦本步被 override 到另一个
   * 模型，继续用它就是把 A 模型的上限套到 B 模型头上。所以只有当本步模型
   * 与实体绑定模型一致时，explicit 才生效；不一致时按本步模型解析，
   * 并再与 explicit 取 `min`（用户写的手动上限仍然是硬上限，只是不能**放宽**）。
   *
   * @param explicitContextWindowTokens 实体配置里的原值（`null` = 自动）
   * @param fallbackTokens 解析器缺失时的兜底（用回合基线）
   * @param boundModel 实体绑定的 provider/model（判断本步是否被 override）
   * @returns 该步生效的窗口（有限正整数）
   */
  #resolveStepContextWindow(input: {
    readonly scope: EntityScope;
    readonly providerId: string;
    readonly modelId: string;
    readonly explicitContextWindowTokens: number | null;
    readonly fallbackTokens: number;
    readonly boundProviderId: string;
    readonly boundModelId: string;
  }): number {
    const sameModel =
      input.providerId === input.boundProviderId && input.modelId === input.boundModelId;
    if (input.explicitContextWindowTokens !== null && sameModel) {
      return input.explicitContextWindowTokens;
    }
    const resolver = this.#deps.resolveContextWindow;
    const stepWindow =
      resolver === undefined
        ? input.fallbackTokens
        : resolver({
            entityId: input.scope.entityId,
            providerId: input.providerId,
            modelId: input.modelId,
            explicitContextWindowTokens: null,
          }).tokens;
    // 被 override 时手填值仍不得被放宽：它的语义是「这个伙伴最多用这么多」。
    if (input.explicitContextWindowTokens !== null) {
      return Math.min(stepWindow, input.explicitContextWindowTokens);
    }
    return stepWindow;
  }

  /**
   * 把回合级预算钳到**本步实际模型**的窗口内，并同时给出该步的窗口值。
   *
   * `baseMaxInputTokens` 是回合开始时按实体绑定模型算出的有效预算（已含
   * `policy.request.maxInputTokens` 的钳制）。若本步的模型与回合基线不同，
   * 再取一次 `min` —— 这是调度器唯一会读的那个数。
   *
   * 一次调用同时返回两个字段，避免调用点重复解析同一个 provider/model
   * （解析器是纯函数、开销可忽略，但重复调用会让「两个字段取值应当一致」
   * 这件事失去结构性保证）。
   */
  #stepBudget(input: {
    readonly scope: EntityScope;
    readonly providerId: string;
    readonly modelId: string;
    readonly explicitContextWindowTokens: number | null;
    readonly baseMaxInputTokens: number;
    readonly fallbackTokens: number;
    readonly boundProviderId: string;
    readonly boundModelId: string;
  }): { readonly maxInputTokens: number; readonly contextWindowTokens: number } {
    const stepWindow = this.#resolveStepContextWindow({
      scope: input.scope,
      providerId: input.providerId,
      modelId: input.modelId,
      explicitContextWindowTokens: input.explicitContextWindowTokens,
      fallbackTokens: input.fallbackTokens,
      boundProviderId: input.boundProviderId,
      boundModelId: input.boundModelId,
    });
    return {
      maxInputTokens: Math.min(input.baseMaxInputTokens, stepWindow),
      contextWindowTokens: stepWindow,
    };
  }

  async #submitLlmStep(input: {
    readonly scope: EntityScope;
    readonly trigger: TriggerEnvelope;
    readonly stamp: WorkStamp;
    readonly providerId: string;
    readonly modelId: string;
    readonly messages: readonly LlmMessage[];
    readonly tools: readonly ToolSchema[];
    readonly toolChoice: 'auto' | 'none' | 'required';
    readonly maxOutputTokens: number | null;
    readonly reasoningEffort?: ReasoningEffort | null;
    readonly maxInputTokens: number;
    /**
     * 该回合生效的实体上下文窗口（已解析为有限正整数）。
     *
     * `SchedulerSubmit.contextWindowTokens` 声明为 `number`，而实体配置可能是
     * `null`（自动）。解析必须发生在调用方（那里才知道本回合实际用的
     * provider/model），本方法只负责把它原样转交调度器。
     */
    readonly contextWindowTokens: number;
    readonly lane: SchedulerLane;
    readonly taskType: TaskType;
    readonly allowBackgroundIdle: boolean;
    readonly continuationOfTurn?: boolean;
    /** 调用用途（取本步所在循环的 `loopKind`），透传给网关做追踪链隔离。 */
    readonly purpose?: LlmCallPurpose;
    readonly timeoutMs?: number | null;
    readonly streamIdleTimeoutMs?: number;
    readonly onDelta?: (delta: LlmStreamDelta) => void;
    readonly turnSignal: AbortSignal;
    readonly onQueued?: (queued: { readonly requestId: string; readonly expiresAtMs: number | null }) => void;
  }): Promise<
    | { readonly ok: true; readonly result: ScheduledResult }
    | {
        readonly ok: false;
        readonly halted: boolean;
        readonly errorCode: string;
        readonly errorMessage: string;
        readonly error: unknown;
      }
  > {
    const estimatedInputTokens = computeMessagesUnits(input.messages);
    const modelParams = input.scope.config.model.params;

    const effectiveReasoningEffort =
      input.reasoningEffort !== undefined ? input.reasoningEffort : modelParams.reasoningEffort;
    const effectiveTimeoutMs =
      input.timeoutMs !== undefined ? input.timeoutMs : modelParams.timeoutMs;
    const effectiveStreamIdleTimeoutMs =
      input.streamIdleTimeoutMs !== undefined
        ? input.streamIdleTimeoutMs
        : effectiveTimeoutMs === null
          ? Math.max(modelParams.timeoutMs, 120_000)
          : undefined;

    try {
      const submitted = this.#deps.scheduler.submit({
        entityId: input.scope.entityId,
        taskType: input.taskType,
        lane: input.lane,
        ...(input.allowBackgroundIdle ? { allowBackgroundIdle: true } : {}),
        ...(input.continuationOfTurn ? { continuationOfTurn: true } : {}),
        providerId: input.providerId,
        modelId: input.modelId,
        rootId: input.trigger.rootId,
        stamp: input.stamp,
        entityPolicy: this.#deps.getEntityPolicy(input.scope.entityId),
        contextWindowTokens: input.contextWindowTokens,
        maxInputTokens: input.maxInputTokens,
        maxOutputTokens: input.maxOutputTokens,
        ...(effectiveReasoningEffort !== undefined && effectiveReasoningEffort !== null
          ? { reasoningEffort: effectiveReasoningEffort }
          : {}),
        timeoutMs: effectiveTimeoutMs,
        ...(effectiveStreamIdleTimeoutMs !== undefined
          ? { streamIdleTimeoutMs: effectiveStreamIdleTimeoutMs }
          : {}),
        ...(input.onDelta !== undefined ? { onDelta: input.onDelta } : {}),
        tools: input.tools,
        toolChoice: input.toolChoice,
        assemble: async () => ({
          messages: input.messages,
          segments: [],
          totalUnits: estimatedInputTokens,
          estimatedInputTokens,
          maxInputTokens: input.maxInputTokens,
          meter: PROMPT_METER,
        }),
        validateStamp: () => {
          const check = this.#checkLiveness(
            input.scope.entityId,
            input.stamp,
            input.turnSignal,
          );
          if (!check.ok) {
            throw new WispError('KERNEL_HALTED', check.reason, {
              entityId: input.scope.entityId,
              originalCode: check.code,
            });
          }
        },
        ...(input.purpose === undefined ? {} : { purpose: input.purpose }),
      });
      let result: ScheduledResult;
      if (submitted.state === 'queued') {
        input.onQueued?.({
          requestId: submitted.requestId,
          expiresAtMs: submitted.expiresAtMs,
        });
        result = await raceWithAbort(submitted.done, input.turnSignal, () => {
          this.#deps.scheduler.cancel(submitted.requestId, 'turn-aborted-while-queued');
        });
      } else {
        result = await raceWithAbort(submitted.done, input.turnSignal, () => {
          this.#deps.scheduler.cancel(submitted.requestId, 'turn-aborted');
        });
      }

      return { ok: true, result };
    } catch (err: unknown) {
      const liveness = this.#checkLiveness(
        input.scope.entityId,
        input.stamp,
        input.turnSignal,
      );
      const halted = !liveness.ok || isHaltLikeError(err);
      const resolvedCode = halted && !liveness.ok ? liveness.code : errorCode(err);
      const resolvedMessage = halted && !liveness.ok ? liveness.reason : errorMessage(err);
      const resolvedError =
        halted && !liveness.ok && !(err instanceof WispError)
          ? new WispError(
              resolvedCode === 'STALE_WORK_STAMP' ? 'KERNEL_HALTED' : resolvedCode,
              resolvedMessage,
              { entityId: input.scope.entityId },
            )
          : err;
      return {
        ok: false,
        halted,
        errorCode: resolvedCode,
        errorMessage: resolvedMessage,
        error: resolvedError,
      };
    }
  }

  #createProvenanceMemoryHandle(
    base: MemoryHandleView,
    entityId: string,
    stamp: WorkStamp,
    turnSignal: AbortSignal,
    triggerEventId: string,
    ensureProvenanceEventLocked: () => Promise<void>,
  ): MemoryHandleView {
    const commitFence = this.#deps.commitFence;
    const assertLive = (): void => {
      const check = this.#checkLiveness(entityId, stamp, turnSignal);
      if (!check.ok) {
        throw new WispError(check.code, check.reason, { entityId });
      }
    };

    return {
      get ownerBadge(): string {
        return base.ownerBadge;
      },
      async append(entry: MemoryAppendInput): Promise<void> {
        await commitFence.run(async () => {
          assertLive();
          if (
            (entry.kind === 'fact' || entry.kind === 'profile_upsert') &&
            entry.sourceEventId === triggerEventId
          ) {
            await ensureProvenanceEventLocked();
            assertLive();
          }
          await base.append(entry);
        });
      },
      readRecent(limit, options) {
        return base.readRecent(limit, options);
      },
      search(input) {
        return base.search(input);
      },
      recall(input) {
        return base.recall(input);
      },
      async retract(factId) {
        await commitFence.run(async () => {
          assertLive();
          await base.retract(factId);
        });
      },
      inspect() {
        return base.inspect();
      },
    };
  }

  async #compactPlaySessionWindow(input: {
    readonly win: PlaySessionWindowState;
    readonly scope: EntityScope;
    readonly trigger: TriggerEnvelope;
    readonly stamp: WorkStamp;
    readonly providerId: string;
    readonly modelId: string;
    readonly visibleTools: readonly ToolSchema[];
    readonly maxInputTokens: number;
    readonly entityContextWindowTokens: number;
    readonly lane: SchedulerLane;
    readonly spec: ResolvedLoopSpec;
    readonly turnSignal: AbortSignal;
  }): Promise<
    | { readonly ok: true; readonly summary: string }
    | {
        readonly ok: false;
        readonly errorCode: string;
        readonly errorMessage: string;
        readonly error: unknown;
      }
  > {
    const modelParams = input.scope.config.model.params;
    const instructionTokens = estimateTokens(PLAY_COMPACTION_INSTRUCTION);
    const totalTokens =
      estimateMessagesTokens(input.win.prefixMessages) +
      estimateMessagesTokens(input.win.historyMessages) +
      instructionTokens;
    if (totalTokens > input.maxInputTokens) {
      prunePlayWindowToolResults(input.win, this.#playWindowConfig);
    }

    const compactionMessages: LlmMessage[] = [
      ...input.win.prefixMessages,
      ...input.win.historyMessages,
      { role: 'user', content: PLAY_COMPACTION_INSTRUCTION },
    ];
    const submitted = await this.#submitLlmStep({
      scope: input.scope,
      trigger: input.trigger,
      stamp: input.stamp,
      providerId: input.providerId,
      modelId: input.modelId,
      messages: compactionMessages,
      tools: input.visibleTools,
      toolChoice: 'none',
      maxOutputTokens: modelParams.maxOutputTokens,
      reasoningEffort: modelParams.reasoningEffort ?? null,
      ...this.#stepBudget({
        scope: input.scope,
        providerId: input.providerId,
        modelId: input.modelId,
        explicitContextWindowTokens: modelParams.contextWindowTokens,
        baseMaxInputTokens: input.maxInputTokens,
        fallbackTokens: input.entityContextWindowTokens,
        boundProviderId: input.scope.config.model.providerId,
        boundModelId: input.scope.config.model.modelId,
      }),
      lane: input.lane,
      taskType: 'external',
      allowBackgroundIdle: false,
      continuationOfTurn: true,
      purpose: 'play-session-compaction',
      ...(input.spec.timeoutMs !== undefined ? { timeoutMs: input.spec.timeoutMs } : {}),
      ...(input.spec.streamIdleTimeoutMs !== undefined
        ? { streamIdleTimeoutMs: input.spec.streamIdleTimeoutMs }
        : {}),
      turnSignal: input.turnSignal,
    });

    if (!submitted.ok) {
      if (submitted.halted) {
        return {
          ok: false,
          errorCode: submitted.errorCode,
          errorMessage: submitted.errorMessage,
          error: submitted.error,
        };
      }
      this.#reportError(submitted.error, 'play-session-compaction');
      return { ok: true, summary: buildFallbackCheckpointSummary(input.win) };
    }

    if (submitted.result.resultCode === 'cancelled') {
      return {
        ok: false,
        errorCode: 'KERNEL_HALTED',
        errorMessage: '压缩期间回合被取消',
        error: new WispError('KERNEL_HALTED', '压缩期间回合被取消'),
      };
    }

    const postCheck = this.#checkLiveness(input.scope.entityId, input.stamp, input.turnSignal);
    if (!postCheck.ok) {
      return {
        ok: false,
        errorCode: postCheck.code,
        errorMessage: postCheck.reason,
        error: new WispError('KERNEL_HALTED', postCheck.reason),
      };
    }

    const text = (submitted.result.rawText ?? '').trim();
    if (submitted.result.resultCode === 'ok' && text !== '') {
      return { ok: true, summary: text };
    }
    return { ok: true, summary: buildFallbackCheckpointSummary(input.win) };
  }

  #reportError(err: unknown, context: string): void {
    if (this.#deps.onError !== undefined) {
      this.#deps.onError(err, context);
      return;
    }
    void context;
  }
}

function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  onAbort: () => void,
): Promise<T> {
  if (signal.aborted) {
    onAbort();
    promise.catch(() => undefined);
    return Promise.reject(
      signal.reason ?? new WispError('KERNEL_HALTED', '等待期间回合已中止'),
    );
  }
  return new Promise<T>((resolve, reject) => {
    const handleAbort = (): void => {
      onAbort();
      reject(signal.reason ?? new WispError('KERNEL_HALTED', '等待期间回合已中止'));
    };
    signal.addEventListener('abort', handleAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', handleAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', handleAbort);
        reject(err);
      },
    );
  });
}
