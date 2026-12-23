/**
 * 受控模型替身 StubGateway（design.md §2.7 / §2.8）与统一 LLM 网关契约。
 *
 * 三种真实可切换模式，由**同一个对象**在运行中连续切换：
 *   - respond：合法 JSON，kind=respond、非空 text、actions / facts 数组
 *   - ignore ：合法 JSON，kind=ignore、actions=[]、facts=[]
 *   - malformed：固定不完整 JSON，记一次 format_failure
 *   - scripted：按预排脚本逐条返回（兼容旧字符串/JSON 对象项与结构化 ToolCall 项）
 *
 * 关键纪律：
 *   - 模式在 invoke **起始时冻结**，运行中改 mode 不改变已开始的调用。
 *   - 换模式**不重建 Scheduler**，不清调用计数与账本。
 *   - 实际调用数在 invoke 入口递增（不是在 submit / accepted 时）。
 *   - usageKnown=false 时不报告 usage（不能伪造提供商已确认的用量）。
 *   - test-only 配置不能设置真实 Base URL / API Key —— 这个对象根本没有这些字段。
 */

import { APPROX_TOKEN_METER, estimateApproxTokens } from '../kernel/token-meter.js';
import type { ReasoningEffort } from '../entity/schema.js';
import type { Usage } from '../kernel/quota-ledger.js';
import {
  llmContentToPlainText,
  type LlmCallPurpose,
  type LlmContentPart,
  type LlmImageMimeType,
  type LlmImagePart,
  type LlmStreamDelta,
  type LlmTextPart,
} from '@wisp/plugin-api';

export { llmContentToPlainText };
export type {
  LlmContentPart,
  LlmImageMimeType,
  LlmImagePart,
  LlmStreamDelta,
  LlmTextPart,
  ReasoningEffort,
};

/** 任意 JSON 值（与 `@wisp/plugin-api` 同构）。 */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** JSON Schema 文档。 */
export type JsonSchema = { [key: string]: Json };

export type StopReason = 'end_turn' | 'tool_use' | 'max_tokens' | 'stop' | 'unknown';

export type ToolChoice = 'auto' | 'none' | 'required';

export interface ToolSchema {
  readonly name: string;
  readonly description: string;
  readonly parameters: JsonSchema;
  readonly deferLoading?: boolean;
}

export interface ToolCall {
  readonly callId: string;
  readonly name: string;
  readonly arguments: Json;
  /** arguments JSON 解析失败时保留错误说明，交给工具流水线返回 isError 供模型自纠。 */
  readonly parseError?: string;
  readonly rawArguments?: string;
}

export type LlmMessage =
  | { readonly role: 'system'; readonly content: string }
  | { readonly role: 'user'; readonly content: string | readonly LlmContentPart[] }
  | {
      readonly role: 'assistant';
      readonly content: string;
      readonly toolCalls?: readonly ToolCall[];
      /** 仅在同回合 tool calling 时随 assistant 消息回传，绝不写入长期记忆或跨回合重放。 */
      readonly reasoning?: string;
      /** 同回合 Anthropic thinking block 签名，仅用于多步续传回放。 */
      readonly reasoningSignature?: string;
    }
  | {
      readonly role: 'tool';
      readonly toolCallId: string;
      readonly name: string;
      readonly content: string;
      readonly isError?: boolean;
    };

/** Approximate token cost charged per image part for context budgeting (never raw base64 chars). */
export const APPROX_TOKENS_PER_IMAGE = 1000;

export function estimateLlmContentApproxTokens(
  content: string | readonly LlmContentPart[],
): number {
  if (typeof content === 'string') return estimateApproxTokens(content);
  let total = 0;
  for (const part of content) {
    if (part.type === 'text') {
      total += estimateApproxTokens(part.text);
    } else {
      total += APPROX_TOKENS_PER_IMAGE;
    }
  }
  return total;
}

export function isExplicitlyTextOnlyModel(
  inputModalities: readonly ('text' | 'image')[] | undefined,
): boolean {
  return (
    Array.isArray(inputModalities) &&
    inputModalities.length > 0 &&
    !inputModalities.includes('image')
  );
}

/**
 * Downgrade image parts to plain text only when the target model explicitly
 * advertises text-only `inputModalities` (models with unknown modalities such as
 * `deepseek-flash` receive native image blocks untouched).
 */
export function downgradeImagesForTextOnlyModel(
  messages: readonly LlmMessage[],
): readonly LlmMessage[] {
  let changed = false;
  const out = messages.map((msg): LlmMessage => {
    if (msg.role !== 'user' || typeof msg.content === 'string') return msg;
    const hasImage = msg.content.some((part) => part.type === 'image');
    if (!hasImage) return msg;
    changed = true;
    const lines: string[] = [];
    for (const part of msg.content) {
      if (part.type === 'text') {
        if (part.text !== '') lines.push(part.text);
      } else {
        lines.push(
          part.altText !== undefined && part.altText !== ''
            ? `[当前模型不支持图像输入：${part.altText}]`
            : '[当前模型不支持图像输入]',
        );
      }
    }
    return {
      role: 'user',
      content: lines.join('\n'),
    };
  });
  return changed ? out : messages;
}

export type StubMode = 'respond' | 'ignore' | 'malformed' | 'scripted';

export interface GatewayRequest {
  readonly requestId: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly messages: readonly LlmMessage[];
  readonly tools?: readonly ToolSchema[];
  readonly toolChoice?: ToolChoice;
  /**
   * 输出上限。`null` = 不传该字段，由服务端按模型能力决定。
   *
   * 不再强制给数字：各模型上限差异很大，写死小会把推理模型堵死
   * （思考过程吃光额度，正文恒为空）。
   */
  readonly maxOutputTokens: number | null;
  readonly reasoningEffort?: ReasoningEffort | null;
  /**
   * 本次调用的绝对截止时刻，**单位与 `Date.now()` 同一时间域**（UTC epoch 毫秒）。
   * 传 `Number.POSITIVE_INFINITY` 表示不设总墙钟上限（仅受流式空闲超时与取消信号约束）。
   *
   * 历史上这里语义混乱：scheduler 用 `clock.monotonicNow() + timeoutMs` 填它，
   * 而 monotonicNow 是「进程启动至今的毫秒」（几十秒量级），
   * 网关却拿 `Date.now()`（1.79e12 量级）去减 —— 差值恒为大负数，
   * 于是一次请求都不发就报「已超过本次调用的截止时间」。
   * 现在统一为墙钟域；网关侧只用 `Date.now()` 比较。
   */
  readonly deadlineAt: number;
  readonly signal: AbortSignal;
  /** Optional liveness callback invoked when HTTP response headers or non-empty stream chunks arrive. */
  readonly onActivity?: () => void;
  /** Optional real-time incremental stream observer (reasoning / text / tool-call deltas). */
  readonly onDelta?: (delta: LlmStreamDelta) => void;
  /**
   * 不透明的会话标识（当前为实体 id）。
   *
   * 供插件派生稳定的追踪链头；**不含**任何消息正文。桌面端与转录都不读它。
   */
  readonly sessionId?: string;
  /** 调用用途（`main` / `subagent` / `memory-distill` / `reflection`）。 */
  readonly purpose?: LlmCallPurpose;
}

export interface GatewayResult {
  /** 历史字段名（与 `text` 等值），保持既有 scheduler 与测试向后兼容。 */
  readonly rawText: string;
  /** 模型返回的文本正文（纯 tool_calls 响应时可为空串）。 */
  readonly text: string;
  readonly toolCalls: readonly ToolCall[];
  readonly stopReason: StopReason;
  readonly usage: Usage | null;
  /**
   * 提供商原生思考过程（`reasoning_content` / `reasoning` / Anthropic `thinking_delta`）。
   *
   * 只在**确实拿到非空推理片段**时出现；没有就整个字段省略，保证关闭态与
   * 非推理模型的观测形状零差异（`exactOptionalPropertyTypes` 下也不允许写 `undefined`）。
   *
   * ⚠️ 这个字段是**单向只写观测**：绝不并入 `messages` / prompt 组装 / 记忆 / 发言。
   * 空响应判据也不看它（见 `HttpGateway.invoke` 的 `GATEWAY_EMPTY_RESPONSE`）。
   */
  readonly reasoning?: string | null;
  readonly reasoningSignature?: string | null;
}

export interface StubScriptItem {
  readonly text?: string;
  readonly toolCalls?: readonly ToolCall[];
  readonly stopReason?: StopReason;
  readonly usage?: Usage | null;
  /**
   * 预设推理文本（`captureReasoning` 闭环测试用）。
   *
   * 与真实网关同语义：原样带出到 `GatewayResult.reasoning`，且**不参与**
   * 空响应判定（`text` 为空、`toolCalls` 为空时仍是空响应）。
   */
  readonly reasoning?: string | null;
  readonly reasoningSignature?: string | null;
}

export interface StubRecordedRequest {
  readonly requestId: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly messages: readonly LlmMessage[];
  readonly tools?: readonly ToolSchema[];
  readonly toolChoice?: ToolChoice;
  readonly maxOutputTokens: number | null;
  readonly reasoningEffort?: ReasoningEffort | null;
  readonly deadlineAt: number;
}

export interface StubInvocationRecord {
  readonly requestId: string;
  readonly mode: StubMode;
  readonly providerId: string;
  readonly startedAtMs: number;
  readonly finishedAtMs: number | null;
}

export interface Gateway {
  readonly providerId: string;
  invoke(request: GatewayRequest): Promise<GatewayResult>;
}

export interface ParsedToolArguments {
  readonly arguments: Json;
  readonly parseError?: string;
  readonly rawArguments?: string;
}

/**
 * 容错解析工具调用参数 JSON。
 *
 * - 空串 / 纯空白视为 `{}`（无错误，匹配零参工具常见流式输出）
 * - 非法 JSON 不抛异常，返回 `arguments: null` + `parseError` + 原始 `rawArguments`，
 *   交给工具流水线返回 `isError` 供模型自纠。
 */
export function parseToolArguments(raw: string): ParsedToolArguments {
  const trimmed = raw.trim();
  if (trimmed === '') {
    return { arguments: {} };
  }
  try {
    const parsed = JSON.parse(trimmed) as Json;
    return { arguments: parsed };
  } catch (err: unknown) {
    return {
      arguments: null,
      parseError: err instanceof Error ? err.message : String(err),
      rawArguments: raw,
    };
  }
}

/** 可释放的有界 barrier：用于迟到 / 未结算故障注入。 */
export class Barrier {
  #released = false;
  readonly #promise: Promise<void>;
  #resolve: (() => void) | null = null;

  constructor() {
    this.#promise = new Promise<void>((resolve) => {
      this.#resolve = resolve;
    });
  }

  get released(): boolean {
    return this.#released;
  }

  wait(): Promise<void> {
    return this.#promise;
  }

  release(): void {
    if (this.#released) return;
    this.#released = true;
    this.#resolve?.();
  }
}

export interface StubConfig {
  readonly mode: StubMode;
  readonly usageKnown: boolean;
  readonly emitTestAction: boolean;
}

export class StubGateway implements Gateway {
  readonly providerId: string;
  #config: StubConfig;
  readonly #records: StubInvocationRecord[] = [];
  readonly #requests: StubRecordedRequest[] = [];
  #invokeCount = 0;
  /** scripted 模式的预排脚本（每次 invoke 弹一条）。 */
  readonly #script: unknown[] = [];

  /** 下一次 invoke 用的 barrier；null 表示不阻塞。 */
  #nextBarrier: Barrier | null = null;
  readonly #activeBarriers = new Set<Barrier>();
  #onTemporaryFailure: (() => string | null) | null = null;
  /**
   * invoke 入口钩子：在**调用已经开始**（invokeCount 已递增、inFlight 已为 1）之后触发。
   * `test.fault.arm:in-gateway` 走这里，这样 checkpoint 真正落在网关内部，
   * 而不是落在"还没进网关"之前。
   */
  #entryHook: ((requestId: string) => Promise<void>) | null = null;

  constructor(providerId = 'stub', config: Partial<StubConfig> = {}) {
    this.providerId = providerId;
    this.#config = {
      mode: config.mode ?? 'respond',
      usageKnown: config.usageKnown ?? true,
      emitTestAction: config.emitTestAction ?? false,
    };
  }

  get config(): StubConfig {
    return this.#config;
  }

  get invokeCount(): number {
    return this.#invokeCount;
  }

  get invocationRequestIds(): readonly string[] {
    return this.#records.map((r) => r.requestId);
  }

  get records(): readonly StubInvocationRecord[] {
    return this.#records;
  }

  /** 历次 invoke 收到的请求快照（含 messages / tools / toolChoice），供多步确定性测试断言。 */
  get requests(): readonly StubRecordedRequest[] {
    return this.#requests;
  }

  /** 最近一次 invoke 收到的请求快照；尚未调用时为 undefined。 */
  get lastRequest(): StubRecordedRequest | undefined {
    return this.#requests[this.#requests.length - 1];
  }

  /** 实际已完成的调用数（用于"槽已归还"的断言）。 */
  get finishedCount(): number {
    return this.#records.filter((r) => r.finishedAtMs !== null).length;
  }

  get inFlightCount(): number {
    return this.#records.filter((r) => r.finishedAtMs === null).length;
  }

  /** 配置改动只影响之后开始的 invoke。 */
  configure(partial: Partial<StubConfig>): StubConfig {
    this.#config = {
      mode: partial.mode ?? this.#config.mode,
      usageKnown: partial.usageKnown ?? this.#config.usageKnown,
      emitTestAction: partial.emitTestAction ?? this.#config.emitTestAction,
    };
    return this.#config;
  }

  /** 故障注入：下一次 invoke 会等这个 barrier。 */
  armBarrier(): Barrier {
    const barrier = new Barrier();
    this.#nextBarrier = barrier;
    this.#activeBarriers.add(barrier);
    return barrier;
  }

  /** 故障注入：下一次 invoke 直接抛临时故障（模拟 provider_error）。 */
  armTemporaryFailure(message: string): void {
    const msg = message;
    this.#onTemporaryFailure = () => msg;
  }

  /**
   * 注入 scripted 模式的脚本队列（A9 交付物 + 原生 Tool Calling 扩展）。
   *
   * 每项可以是：
   *   - 结构化 `StubScriptItem`（仅含 `text` / `toolCalls` / `stopReason` / `usage` 子集键）
   *   - 既有 JSON 对象（含其它业务键如 `kind` / `operations`，按 `JSON.stringify` 输出）
   *   - 原始字符串（用于测「模型输出不是合法 JSON」这类路径）
   */
  setScript(items: readonly unknown[]): void {
    this.#script.length = 0;
    this.#script.push(...items);
    this.#config = { ...this.#config, mode: 'scripted' };
  }

  /** 剩余脚本条数（诊断用）。 */
  scriptRemaining(): number {
    return this.#script.length;
  }

  /** 设置在 invoke 入口（计数已递增后）执行的钩子；`in-gateway` 故障用它。 */
  setEntryHook(hook: ((requestId: string) => Promise<void>) | null): void {
    this.#entryHook = hook;
  }

  releaseAllBarriers(): void {
    for (const b of this.#activeBarriers) b.release();
    this.#activeBarriers.clear();
  }

  async invoke(request: GatewayRequest): Promise<GatewayResult> {
    // 冻结本次调用的模式：运行中改 mode 不改变已开始的调用
    const frozen = { ...this.#config };
    const startedAtMs = Date.now();
    this.#invokeCount += 1;

    const record: StubInvocationRecord = {
      requestId: request.requestId,
      mode: frozen.mode,
      providerId: request.providerId,
      startedAtMs,
      finishedAtMs: null,
    };
    this.#records.push(record);

    const recordedRequest: StubRecordedRequest = {
      requestId: request.requestId,
      providerId: request.providerId,
      modelId: request.modelId,
      messages: [...request.messages],
      ...(request.tools === undefined ? {} : { tools: [...request.tools] }),
      ...(request.toolChoice === undefined ? {} : { toolChoice: request.toolChoice }),
      maxOutputTokens: request.maxOutputTokens,
      ...(request.reasoningEffort === undefined ? {} : { reasoningEffort: request.reasoningEffort }),
      deadlineAt: request.deadlineAt,
    };
    this.#requests.push(recordedRequest);

    const barrier = this.#nextBarrier;
    this.#nextBarrier = null;

    try {
      // invoke 入口钩子：此刻 invokeCount 已 +1、记录已入列表（inFlight 已为 1）
      if (this.#entryHook !== null) {
        await this.#entryHook(request.requestId);
      }

      if (barrier !== null) {
        await Promise.race([
          barrier.wait(),
          abortPromise(request.signal),
        ]);
      }
      if (request.signal.aborted) {
        throw new AbortError();
      }

      const failMessage = this.#onTemporaryFailure?.() ?? null;
      if (failMessage !== null) {
        this.#onTemporaryFailure = null;
        throw new GatewayTemporaryError(failMessage);
      }

      const outcome = buildStubOutcome(frozen, request, this.#script);
      const outputUnits =
        estimateApproxTokens(outcome.text) +
        (outcome.toolCalls.length > 0
          ? estimateApproxTokens(JSON.stringify(outcome.toolCalls))
          : 0);
      const usage: Usage | null = outcome.hasUsageOverride
        ? outcome.usageOverride
        : frozen.usageKnown
          ? {
              inputTokens: approxTokensLen(request.messages),
              outputTokens: outputUnits,
              meter: APPROX_TOKEN_METER,
            }
          : null;

      if (request.onDelta !== undefined) {
        try {
          if (typeof outcome.reasoning === 'string' && outcome.reasoning !== '') {
            request.onDelta({ kind: 'reasoning', text: outcome.reasoning });
          }
          if (outcome.text !== '') {
            request.onDelta({ kind: 'text', text: outcome.text });
          }
        } catch {
          /* 观测回调异常绝不影响网关返回 */
        }
      }

      return {
        rawText: outcome.text,
        text: outcome.text,
        toolCalls: outcome.toolCalls,
        stopReason: outcome.stopReason,
        usage,
        ...(outcome.reasoning === undefined ? {} : { reasoning: outcome.reasoning }),
      };
    } finally {
      (record as { finishedAtMs: number | null }).finishedAtMs = Date.now();
      if (barrier !== null) this.#activeBarriers.delete(barrier);
    }
  }

  /** 是否有仍在进行中的调用（迟到场景判定用）。 */
  hasInFlight(): boolean {
    return this.inFlightCount > 0;
  }
}

export class AbortError extends Error {
  constructor() {
    super('调用被取消');
    this.name = 'AbortError';
  }
}

export class GatewayTemporaryError extends Error {
  /**
   * 失败时已经拿到的推理片段（诊断用，已做有界截断）。
   *
   * 典型场景：推理模型把 `max_tokens` 全花在思考上，`text` 与 `toolCalls` 皆空 →
   * 仍然是 `GATEWAY_EMPTY_RESPONSE`，但排障时能看到"它思考到一半就没额度了"。
   * 这个字段**只**用于落失败转录，绝不回灌模型、绝不进 UI 文本。
   */
  readonly capturedReasoning: string | null;

  constructor(message: string, capturedReasoning: string | null = null) {
    super(message);
    this.name = 'GatewayTemporaryError';
    this.capturedReasoning = capturedReasoning;
  }
}

function abortPromise(signal: AbortSignal): Promise<never> {
  if (signal.aborted) return Promise.reject(new AbortError());
  return new Promise<never>((_resolve, reject) => {
    signal.addEventListener(
      'abort',
      () => reject(new AbortError()),
      { once: true },
    );
  });
}

function approxTokensLen(messages: readonly LlmMessage[]): number {
  let total = 0;
  for (const m of messages) {
    total += estimateLlmContentApproxTokens(m.content);
    if (m.role === 'assistant' && m.toolCalls !== undefined && m.toolCalls.length > 0) {
      total += estimateApproxTokens(JSON.stringify(m.toolCalls));
    }
  }
  return total;
}

const STUB_SCRIPT_ITEM_KEYS = new Set(['text', 'toolCalls', 'stopReason', 'usage', 'reasoning']);
const VALID_STOP_REASONS = new Set<StopReason>([
  'end_turn',
  'tool_use',
  'max_tokens',
  'stop',
  'unknown',
]);

function isStubScriptItem(value: unknown): value is StubScriptItem {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length === 0) return false;
  for (const k of keys) {
    if (!STUB_SCRIPT_ITEM_KEYS.has(k)) return false;
  }
  if ('text' in obj && obj['text'] !== undefined && typeof obj['text'] !== 'string') {
    return false;
  }
  if ('toolCalls' in obj && obj['toolCalls'] !== undefined && !Array.isArray(obj['toolCalls'])) {
    return false;
  }
  if (
    'stopReason' in obj &&
    obj['stopReason'] !== undefined &&
    (typeof obj['stopReason'] !== 'string' ||
      !VALID_STOP_REASONS.has(obj['stopReason'] as StopReason))
  ) {
    return false;
  }
  if (
    'usage' in obj &&
    obj['usage'] !== undefined &&
    obj['usage'] !== null &&
    (typeof obj['usage'] !== 'object' || Array.isArray(obj['usage']))
  ) {
    return false;
  }
  if (
    'reasoning' in obj &&
    obj['reasoning'] !== undefined &&
    obj['reasoning'] !== null &&
    typeof obj['reasoning'] !== 'string'
  ) {
    return false;
  }
  return true;
}

interface StubBuiltOutcome {
  readonly text: string;
  readonly toolCalls: readonly ToolCall[];
  readonly stopReason: StopReason;
  readonly hasUsageOverride: boolean;
  readonly usageOverride: Usage | null;
  /** 仅 scripted 且显式给了 `reasoning` 时出现；其余模式不产生推理内容。 */
  readonly reasoning?: string;
}

function buildStubOutcome(
  frozen: StubConfig,
  request: GatewayRequest,
  script: unknown[],
): StubBuiltOutcome {
  const toolCallingMode = request.tools !== undefined;

  if (frozen.mode === 'malformed') {
    if (toolCallingMode) {
      return {
        text: '',
        toolCalls: [
          {
            callId: `malformed-${request.requestId.slice(0, 8)}`,
            name: '',
            arguments: null,
            parseError: 'Unexpected end of JSON input',
            rawArguments: '{"kind":"respond",',
          },
        ],
        stopReason: 'unknown',
        hasUsageOverride: false,
        usageOverride: null,
      };
    }
    return {
      text: '{"kind":"respond",',
      toolCalls: [],
      stopReason: 'unknown',
      hasUsageOverride: false,
      usageOverride: null,
    };
  }
  if (frozen.mode === 'ignore') {
    if (toolCallingMode) {
      const hasStaySilent = request.tools?.some((t) => t.name === 'stay_silent') === true;
      if (hasStaySilent) {
        return {
          text: '',
          toolCalls: [
            {
              callId: `stub-silent-${request.requestId.slice(0, 8)}`,
              name: 'stay_silent',
              arguments: { reason: 'stub-ignore' },
            },
          ],
          stopReason: 'tool_use',
          hasUsageOverride: false,
          usageOverride: null,
        };
      }
      // UI direct chat (`stay_silent` hidden): empty text triggers D6 USER_RESPONSE_REQUIRED.
      return {
        text: '',
        toolCalls: [],
        stopReason: 'end_turn',
        hasUsageOverride: false,
        usageOverride: null,
      };
    }
    return {
      text: JSON.stringify({ kind: 'ignore', actions: [], facts: [] }),
      toolCalls: [],
      stopReason: 'end_turn',
      hasUsageOverride: false,
      usageOverride: null,
    };
  }

  // scripted：按预排脚本逐条返回。
  if (frozen.mode === 'scripted') {
    const next = script.shift();
    if (next === undefined) {
      // 脚本耗尽：输出沉默。这是**合法结果**，不是失败。
      return {
        text: toolCallingMode ? '' : JSON.stringify({ operations: [] }),
        toolCalls: [],
        stopReason: 'end_turn',
        hasUsageOverride: false,
        usageOverride: null,
      };
    }
    if (typeof next === 'string') {
      return {
        text: next,
        toolCalls: [],
        stopReason: 'end_turn',
        hasUsageOverride: false,
        usageOverride: null,
      };
    }
    if (isStubScriptItem(next)) {
      const text = next.text ?? '';
      const toolCalls = next.toolCalls === undefined ? [] : [...next.toolCalls];
      const stopReason: StopReason =
        next.stopReason ?? (toolCalls.length > 0 ? 'tool_use' : 'end_turn');
      const hasUsageOverride = 'usage' in next && next.usage !== undefined;
      // 与真实网关同构：只有非空字符串才带出 reasoning。
      const reasoning = typeof next.reasoning === 'string' && next.reasoning !== ''
        ? next.reasoning
        : null;
      return {
        text,
        toolCalls,
        stopReason,
        hasUsageOverride,
        usageOverride: hasUsageOverride ? (next.usage ?? null) : null,
        ...(reasoning === null ? {} : { reasoning }),
      };
    }
    return {
      text: JSON.stringify(next),
      toolCalls: [],
      stopReason: 'end_turn',
      hasUsageOverride: false,
      usageOverride: null,
    };
  }

  if (toolCallingMode) {
    const text = `stub:${request.requestId.slice(0, 8)}`;
    const canCallTools = request.toolChoice !== 'none';
    const hasTestNoop =
      canCallTools &&
      frozen.emitTestAction &&
      request.tools?.some((t) => t.name === 'test_noop') === true;
    const hasUiSay =
      canCallTools && request.tools?.some((t) => t.name === 'ui_say') === true;
    const hasStaySilent = request.tools?.some((t) => t.name === 'stay_silent') === true;
    const toolCalls: ToolCall[] = [];
    if (hasUiSay && !hasStaySilent) {
      toolCalls.push({
        callId: `stub-ui-say-${request.requestId.slice(0, 8)}`,
        name: 'ui_say',
        arguments: hasTestNoop ? { text, continueTurn: true } : { text },
      });
    }
    if (hasTestNoop) {
      toolCalls.push({
        callId: `stub-noop-${request.requestId.slice(0, 8)}`,
        name: 'test_noop',
        arguments: {},
      });
    }
    if (toolCalls.length > 0) {
      return {
        text,
        toolCalls,
        stopReason: 'tool_use',
        hasUsageOverride: false,
        usageOverride: null,
      };
    }
    return {
      text,
      toolCalls: [],
      stopReason: 'end_turn',
      hasUsageOverride: false,
      usageOverride: null,
    };
  }

  const decision = {
    kind: 'respond',
    text: `stub:${request.requestId.slice(0, 8)}`,
    actions: frozen.emitTestAction
      ? [{ capabilityId: 'test.noop', params: {} }]
      : [],
    facts: [],
  };
  return {
    text: JSON.stringify(decision),
    toolCalls: [],
    stopReason: 'end_turn',
    hasUsageOverride: false,
    usageOverride: null,
  };
}

/**
 * GatewayRegistry：解析已注入的 stub 提供商与插件 Provider。
 * 显式 providers 配置的 ID 由装配层创建同类 stub；绝不按这个键启动真实网络网关。
 */
export class GatewayRegistry {
  readonly #gateways = new Map<string, Gateway>();
  /**
   * 动态网关：一个实例服务所有未单独注册的 providerId。
   *
   * 真实 HTTP 网关属于这一类 —— 它按请求里的 providerId 去读配置，
   * 不需要（也不应该）按 providerId 逐个实例化。
   */
  #dynamic: Gateway | null = null;
  /**
   * 插件自托管 Provider（Track B）。
   *
   * 单独一档而不是塞进 `#gateways`：这一档要排在动态 HTTP 网关之前（否则
   * 「提供商不存在」先炸），但必须排在精确注册之后（测试里的 `StubGateway`
   * 永远最高优先级，不能被插件抢走）。
   */
  #plugins: { resolve(providerId: string): Gateway | undefined } | null = null;

  register(gateway: Gateway): void {
    this.#gateways.set(gateway.providerId, gateway);
  }

  /** 注册动态网关（真实 HTTP 网关走这里）。 */
  registerDynamic(gateway: Gateway): void {
    this.#dynamic = gateway;
  }

  /**
   * 挂载插件 Provider 解析器（`LlmProviderRegistry`）。
   *
   * 传 `null` 卸载。只影响「精确注册与动态网关都没命中」的那一档，
   * 因此既有 stub 测试假设（V/S 系列）不受影响。
   */
  setPluginResolver(resolver: { resolve(providerId: string): Gateway | undefined } | null): void {
    this.#plugins = resolver;
  }

  resolve(providerId: string): Gateway | undefined {
    // 1) 精确注册优先：stub 与动态网关可以共存，显式注册的那一个说了算
    const exact = this.#gateways.get(providerId);
    if (exact !== undefined) return exact;
    // 2) 插件自托管 Provider：排在动态 HTTP 之前，
    //    否则会先撞上「providers.json 里没有这个 id」
    const plugin = this.#plugins?.resolve(providerId);
    if (plugin !== undefined) return plugin;
    // 3) 兜底动态网关
    return this.#dynamic ?? undefined;
  }

  has(providerId: string): boolean {
    return (
      this.#gateways.has(providerId) ||
      this.#plugins?.resolve(providerId) !== undefined ||
      this.#dynamic !== null
    );
  }

  ids(): readonly string[] {
    const base = [...this.#gateways.keys()];
    return this.#dynamic === null ? base : [...base, '<dynamic>'];
  }

  stubs(): readonly StubGateway[] {
    return [...this.#gateways.values()].filter(
      (g): g is StubGateway => g instanceof StubGateway,
    );
  }
}
