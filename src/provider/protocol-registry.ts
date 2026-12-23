/**
 * LLM 协议适配器注册表（microkernel-plugin-architecture.md §5）。
 *
 * 职责：
 *   - 定义统一的 `LlmProtocolAdapter` 契约，将「协议序列化 + 流式解析」与
 *     `HttpGateway` 的密钥解析、重试退避、截止时间、流大小上限解耦；
 *   - 内置 `'openai-compatible'`（Chat Completions SSE + 原生 `tool_calls`）与
 *     `'anthropic-messages'`（Messages SSE + 原生 `tool_use`/`tool_result`）；
 *   - 通过 `LlmProtocolRegistry.register()` 返回幂等 disposer，供 `ctx.llm.registerProtocol()`
 *     与 Cordis 插件生命周期直接挂接。
 */

import type { Usage } from '../kernel/quota-ledger.js';
import type {
  GatewayRequest,
  LlmMessage,
  LlmStreamDelta,
  ReasoningEffort,
  StopReason,
  ToolCall,
  ToolChoice,
  ToolSchema,
} from './index.js';
import { parseToolArguments } from './index.js';
import {
  buildAnthropicBody,
  buildAnthropicHeaders,
  createAnthropicStreamParser,
  deriveMessagesUrl,
  normalizeAnthropicStopReason,
  parseAnthropicStream,
} from './anthropic-protocol.js';

/** 真实服务端上报的用量，与替身的 `approx-token-v1` 估算口径区分开。 */
const REAL_METER = 'server-reported';

export const OPENAI_COMPATIBLE_PROTOCOL_ID = 'openai-compatible';
export const ANTHROPIC_MESSAGES_PROTOCOL_ID = 'anthropic-messages';

export interface ProtocolBuildRequestInput {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly request: GatewayRequest;
}

export interface ProtocolHttpRequest {
  readonly url: string;
  readonly method?: string;
  readonly headers: Record<string, string>;
  readonly body: string;
}

export interface ProtocolParseResponseInput {
  readonly status: number;
  readonly contentType: string;
  readonly body: string;
  readonly request: GatewayRequest;
}

export interface ProtocolParsedResult {
  readonly text: string;
  readonly toolCalls: readonly ToolCall[];
  readonly stopReason: StopReason;
  readonly usage: Usage | null;
  /** 流内错误（如 HTTP 200 但 SSE 中含 error 事件）；非空时由网关转为失败。 */
  readonly errorMessage?: string | null;
  /**
   * 提供商原生思考过程（只读观测）。
   *
   * 来源优先级：
   *   1. `delta.reasoning_content`（DeepSeek 等推理模型）
   *   2. `delta.reasoning`（部分 OpenAI 兼容代理 / 推理端点）
   *   3. 内联 `<think>...</think>` 兜底，**仅在前两者都没出现时**触发，且
   *      **绝不修改 `text`**（下游文本解析、工具调用与空响应判断都依赖原样文本）。
   *
   * 非空时才出现在返回值里；空串省略。
   */
  readonly reasoning?: string | null;
  /** 同回合 Anthropic thinking block 签名，仅用于透传回放。 */
  readonly reasoningSignature?: string | null;
}

export interface IncrementalStreamParser {
  push(chunk: string): void;
  finish(): ProtocolParsedResult;
}

export interface LlmProtocolAdapter {
  readonly id: string;
  buildRequest(input: ProtocolBuildRequestInput): ProtocolHttpRequest;
  parseStream(raw: string, context?: ProtocolParseResponseInput): ProtocolParsedResult;
  /** 可选增量流式解析器：边读 SSE 分片边触发 `onDelta`，结束时返回与 `parseStream` 同构的结果。 */
  createStreamParser?(onDelta?: (delta: LlmStreamDelta) => void): IncrementalStreamParser;
}

// ---------------------------------------------------------------------------
// OpenAI Chat Completions SSE 协议辅助函数
// ---------------------------------------------------------------------------

/**
 * 把 baseUrl 与 `/chat/completions` 拼起来。
 *
 * 各家的 base_url 惯例**不统一**（这是实测，不是猜）：
 *   - DeepSeek 官方示例是 `https://api.deepseek.com`（不带 /v1）
 *   - Kimi / 智谱 / 硅基流动 / 百川 等带 `/v1` 或自己的版本段
 *   - 火山方舟是 `/api/v3`，Gemini 是 `/v1beta/openai`
 *
 * 所以这里**不替用户加 `/v1`**：用户填什么就在后面补 `/chat/completions`。
 */
export function deriveChatCompletionsUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, '');
  return `${trimmed}/chat/completions`;
}

/** 组装 OpenAI 兼容协议的请求头。 */
export function buildOpenAiHeaders(apiKey: string): Record<string, string> {
  return {
    'content-type': 'application/json',
    authorization: `Bearer ${apiKey}`,
    accept: 'text/event-stream',
  };
}

function serializeOpenAiToolCallArguments(tc: ToolCall): string {
  if (tc.parseError !== undefined && tc.rawArguments !== undefined) {
    return tc.rawArguments;
  }
  return JSON.stringify(tc.arguments);
}

function serializeOpenAiUserContent(
  content: Extract<LlmMessage, { readonly role: 'user' }>['content'],
): string | readonly Record<string, unknown>[] {
  if (typeof content === 'string') return content;
  return content.map((part) => {
    if (part.type === 'text') {
      return { type: 'text', text: part.text };
    }
    return {
      type: 'image_url',
      image_url: {
        url: `data:${part.mimeType};base64,${part.base64}`,
        ...(part.detail !== undefined ? { detail: part.detail } : {}),
      },
    };
  });
}

function serializeOpenAiMessage(msg: LlmMessage): Record<string, unknown> {
  if (msg.role === 'tool') {
    return {
      role: 'tool',
      tool_call_id: msg.toolCallId,
      content: msg.content,
    };
  }
  if (msg.role === 'assistant' && msg.toolCalls !== undefined && msg.toolCalls.length > 0) {
    return {
      role: 'assistant',
      content: msg.content === '' ? null : msg.content,
      ...(typeof msg.reasoning === 'string' && msg.reasoning !== ''
        ? { reasoning_content: msg.reasoning }
        : {}),
      tool_calls: msg.toolCalls.map((tc) => ({
        id: tc.callId,
        type: 'function',
        function: {
          name: tc.name,
          arguments: serializeOpenAiToolCallArguments(tc),
        },
      })),
    };
  }
  if (msg.role === 'user') {
    return {
      role: 'user',
      content: serializeOpenAiUserContent(msg.content),
    };
  }
  return {
    role: msg.role,
    content: msg.content,
    ...(msg.role === 'assistant' && typeof msg.reasoning === 'string' && msg.reasoning !== ''
      ? { reasoning_content: msg.reasoning }
      : {}),
  };
}

/**
 * 组装 OpenAI Chat Completions 请求体。
 *
 * 强制保持 `stream: true`（部分网关直接拒绝非流式请求，如 11101）。
 * 仅在 `tools` 非空时序列化 `tools` 与 `tool_choice`。
 */
export function buildOpenAiBody(input: {
  readonly modelId: string;
  readonly messages: readonly LlmMessage[];
  readonly maxOutputTokens: number | null;
  readonly reasoningEffort?: ReasoningEffort | null;
  readonly baseUrl?: string;
  readonly tools?: readonly ToolSchema[];
  readonly toolChoice?: ToolChoice;
}): string {
  const hasTools = input.tools !== undefined && input.tools.length > 0;
  const hasReasoningEffort =
    input.reasoningEffort !== undefined && input.reasoningEffort !== null;
  const isDeepSeek =
    input.modelId.toLowerCase().includes('deepseek') ||
    (typeof input.baseUrl === 'string' && input.baseUrl.toLowerCase().includes('deepseek'));
  return JSON.stringify({
    model: input.modelId,
    messages: input.messages.map(serializeOpenAiMessage),
    // max_tokens 为 null 时**整个字段不出现**，交给服务端按模型能力决定。
    // 传一个写死的小数字会把推理模型堵死。
    ...(input.maxOutputTokens === null ? {} : { max_tokens: input.maxOutputTokens }),
    ...(hasReasoningEffort ? { reasoning_effort: input.reasoningEffort } : {}),
    ...(hasReasoningEffort && isDeepSeek
      ? { thinking: { type: input.reasoningEffort === 'none' ? 'disabled' : 'enabled' } }
      : {}),
    ...(hasTools
      ? {
          tools: input.tools.map((t) => ({
            type: 'function',
            function: {
              name: t.name,
              description: t.description,
              parameters: t.parameters,
            },
          })),
          ...(input.toolChoice === undefined ? {} : { tool_choice: input.toolChoice }),
        }
      : {}),
    stream: true,
    stream_options: { include_usage: true },
  });
}

function normalizeOpenAiFinishReason(
  raw: string | null,
  hasToolCalls: boolean,
): StopReason {
  if (raw === null) return hasToolCalls ? 'tool_use' : 'unknown';
  switch (raw) {
    case 'tool_calls':
    case 'function_call':
      return 'tool_use';
    case 'stop':
      return 'end_turn';
    case 'length':
      return 'max_tokens';
    case 'content_filter':
      return 'stop';
    default:
      return 'unknown';
  }
}

interface PendingOpenAiToolCall {
  id: string;
  name: string;
  argsRaw: string;
}

/**
 * 从 OpenAI Chat Completions SSE 文本中解析正文、`tool_calls`、`stopReason` 与 `usage`。
 *
 * - 按 `choices[0].delta.tool_calls[k].index` 增量拼接 `id`、`function.name`、`function.arguments`
 * - 单个损坏 SSE 块跳过而不让整轮崩溃
 * - 流结束时逐条解析 `argsRaw`（空串视为 `{}`），非法 JSON 不抛异常而写入 `parseError` + `rawArguments`
 */
export function createOpenAiStreamParser(
  onDelta?: (delta: LlmStreamDelta) => void,
): IncrementalStreamParser {
  let text = '';
  let usage: Usage | null = null;
  let finishReason: string | null = null;
  /** 原生推理片段累加器（`reasoning_content` / `reasoning`）。 */
  let reasoning = '';
  /** 本轮是否出现过**显式**流式推理字段 —— 出现后不再做内联 `<think>` 兜底。 */
  let hasExplicitReasoningField = false;
  const toolCallMap = new Map<number, PendingOpenAiToolCall>();
  let lastUnindexedIdx: number | null = null;
  let streamErrorResult: ProtocolParsedResult | null = null;
  let lineBuffer = '';

  const emitDelta = (delta: LlmStreamDelta): void => {
    if (onDelta === undefined) return;
    try {
      onDelta(delta);
    } catch {
      /* 观测回调异常绝不破坏协议流解析 */
    }
  };

  const processLine = (line: string): void => {
    if (streamErrorResult !== null) return;
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) return;
    const payload = trimmed.slice('data:'.length).trim();
    if (payload === '' || payload === '[DONE]') return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch {
      // 单个坏块不该让整轮失败：跳过它，让其余内容继续累积
      return;
    }
    if (parsed === null || typeof parsed !== 'object') return;

    const chunk = parsed as {
      error?: unknown;
      choices?: readonly {
        delta?: {
          content?: unknown;
          reasoning_content?: unknown;
          reasoning?: unknown;
          tool_calls?: readonly {
            index?: unknown;
            id?: unknown;
            function?: {
              name?: unknown;
              arguments?: unknown;
            };
          }[];
        };
        finish_reason?: unknown;
      }[];
      usage?: {
        prompt_tokens?: unknown;
        completion_tokens?: unknown;
        prompt_cache_hit_tokens?: unknown;
        prompt_cache_miss_tokens?: unknown;
        prompt_tokens_details?: { cached_tokens?: unknown } | null;
      } | null;
    };

    // 流内错误（例如 HTTP 200 但 SSE 中途返回 {"error": ...}）：立即终止，避免提交半截正文。
    if (chunk.error !== undefined && chunk.error !== null) {
      const rawErr = chunk.error;
      let errorMsg: string;
      if (typeof rawErr === 'string') {
        errorMsg = rawErr;
      } else if (
        typeof rawErr === 'object' &&
        typeof (rawErr as { message?: unknown }).message === 'string' &&
        (rawErr as { message: string }).message !== ''
      ) {
        errorMsg = (rawErr as { message: string }).message;
      } else {
        errorMsg = JSON.stringify(rawErr);
      }
      streamErrorResult = {
        text: '',
        toolCalls: [],
        stopReason: 'unknown',
        usage,
        errorMessage: errorMsg !== '' ? errorMsg : '模型服务返回流内错误',
        // 错误帧之前模型可能已经思考过一段：带上它，才能让网关在抛错时
        // 把这段挂到异常上（否则 capturedReasoning 通道对 OpenAI 协议恒为死代码）。
        ...(reasoning === '' ? {} : { reasoning }),
      };
      return;
    }

    const choice = chunk.choices?.[0];
    const deltaContent = choice?.delta?.content;
    if (typeof deltaContent === 'string') {
      text += deltaContent;
      if (deltaContent !== '') emitDelta({ kind: 'text', text: deltaContent });
    }

    // 原生推理字段：`reasoning_content` 优先，其次兼容代理用的 `reasoning`。
    const deltaReasoningContent = choice?.delta?.reasoning_content;
    const deltaReasoning = choice?.delta?.reasoning;
    if (typeof deltaReasoningContent === 'string' && deltaReasoningContent !== '') {
      reasoning += deltaReasoningContent;
      hasExplicitReasoningField = true;
      emitDelta({ kind: 'reasoning', text: deltaReasoningContent });
    } else if (typeof deltaReasoning === 'string' && deltaReasoning !== '') {
      reasoning += deltaReasoning;
      hasExplicitReasoningField = true;
      emitDelta({ kind: 'reasoning', text: deltaReasoning });
    }

    const deltaToolCalls = choice?.delta?.tool_calls;
    if (Array.isArray(deltaToolCalls)) {
      for (let k = 0; k < deltaToolCalls.length; k += 1) {
        const tc = deltaToolCalls[k];
        if (tc === undefined || tc === null || typeof tc !== 'object') continue;
        const tcId = typeof tc.id === 'string' && tc.id !== '' ? tc.id : '';
        let idx: number;
        if (typeof tc.index === 'number' && Number.isInteger(tc.index) && tc.index >= 0) {
          idx = tc.index;
        } else if (tcId !== '') {
          let matchedIdx: number | null = null;
          for (const [existingIdx, existingAcc] of toolCallMap.entries()) {
            if (existingAcc.id === tcId) {
              matchedIdx = existingIdx;
              break;
            }
          }
          if (matchedIdx !== null) {
            idx = matchedIdx;
          } else {
            const existingAtK = toolCallMap.get(k);
            if (existingAtK === undefined || existingAtK.id === '') {
              idx = k;
            } else {
              let nextIdx = toolCallMap.size;
              while (toolCallMap.has(nextIdx)) {
                nextIdx += 1;
              }
              idx = nextIdx;
            }
          }
          lastUnindexedIdx = idx;
        } else {
          idx = deltaToolCalls.length === 1 && lastUnindexedIdx !== null ? lastUnindexedIdx : k;
        }

        let acc = toolCallMap.get(idx);
        if (acc === undefined) {
          acc = { id: '', name: '', argsRaw: '' };
          toolCallMap.set(idx, acc);
        }
        if (tcId !== '' && acc.id === '') {
          acc.id = tcId;
        }
        const fn = tc.function;
        let emittedName: string | undefined;
        let emittedArgsDelta: string | undefined;
        if (fn !== undefined && fn !== null && typeof fn === 'object') {
          if (typeof fn.name === 'string' && fn.name !== '') {
            if (acc.name === '') {
              acc.name = fn.name;
            } else if (fn.name !== acc.name) {
              acc.name += fn.name;
            }
            emittedName = acc.name;
          }
          if (typeof fn.arguments === 'string') {
            acc.argsRaw += fn.arguments;
            if (fn.arguments !== '') emittedArgsDelta = fn.arguments;
          }
        }
        if (tcId !== '' || emittedName !== undefined || emittedArgsDelta !== undefined) {
          emitDelta({
            kind: 'tool-call',
            index: idx,
            ...(acc.id !== '' ? { callId: acc.id } : {}),
            ...(acc.name !== '' ? { name: acc.name } : {}),
            ...(emittedArgsDelta !== undefined ? { argsDelta: emittedArgsDelta } : {}),
          });
        }
      }
    }

    if (typeof choice?.finish_reason === 'string' && choice.finish_reason !== '') {
      finishReason = choice.finish_reason;
    }

    // DeepSeek 等厂商在**每一个** chunk 里都带 `"usage": null`，
    // 只有最后一块（stream_options.include_usage 生效时）才有真实数值。
    // 必须先挡掉 null 与非对象。
    const usageChunk = chunk.usage;
    if (usageChunk !== undefined && usageChunk !== null && typeof usageChunk === 'object') {
      const inTok = usageChunk.prompt_tokens;
      const outTok = usageChunk.completion_tokens;
      if (typeof inTok === 'number' && typeof outTok === 'number') {
        const rawCacheHit =
          typeof usageChunk.prompt_cache_hit_tokens === 'number' &&
          Number.isInteger(usageChunk.prompt_cache_hit_tokens) &&
          usageChunk.prompt_cache_hit_tokens >= 0
            ? usageChunk.prompt_cache_hit_tokens
            : typeof usageChunk.prompt_tokens_details?.cached_tokens === 'number' &&
                Number.isInteger(usageChunk.prompt_tokens_details.cached_tokens) &&
                usageChunk.prompt_tokens_details.cached_tokens >= 0
              ? usageChunk.prompt_tokens_details.cached_tokens
              : undefined;
        const rawCacheMiss =
          typeof usageChunk.prompt_cache_miss_tokens === 'number' &&
          Number.isInteger(usageChunk.prompt_cache_miss_tokens) &&
          usageChunk.prompt_cache_miss_tokens >= 0
            ? usageChunk.prompt_cache_miss_tokens
            : undefined;
        usage = {
          inputTokens: inTok,
          outputTokens: outTok,
          meter: REAL_METER,
          ...(rawCacheHit !== undefined ? { cacheReadTokens: rawCacheHit } : {}),
          ...(rawCacheMiss !== undefined ? { cacheWriteTokens: rawCacheMiss } : {}),
        };
      }
    }
  };

  return {
    push(chunk: string): void {
      if (chunk === '' || streamErrorResult !== null) return;
      lineBuffer += chunk;
      const lines = lineBuffer.split('\n');
      lineBuffer = lines.pop() ?? '';
      for (const line of lines) {
        processLine(line);
        if (streamErrorResult !== null) break;
      }
    },
    finish(): ProtocolParsedResult {
      if (streamErrorResult === null && lineBuffer !== '') {
        processLine(lineBuffer);
        lineBuffer = '';
      }
      if (streamErrorResult !== null) return streamErrorResult;

      const toolCalls: ToolCall[] = [];
      const ordered = [...toolCallMap.entries()].sort((a, b) => a[0] - b[0]);
      for (const [idx, acc] of ordered) {
        const parsedArgs = parseToolArguments(acc.argsRaw);
        toolCalls.push({
          callId: acc.id !== '' ? acc.id : `call_${idx}`,
          name: acc.name,
          arguments: parsedArgs.arguments,
          ...(parsedArgs.parseError === undefined ? {} : { parseError: parsedArgs.parseError }),
          ...(parsedArgs.rawArguments === undefined ? {} : { rawArguments: parsedArgs.rawArguments }),
        });
      }

      const stopReason = normalizeOpenAiFinishReason(finishReason, toolCalls.length > 0);

      // 内联 `<think>` 兜底：**仅**在完全没有显式推理字段且还没累到任何推理文本时启用。
      // 只读提取 —— `text` 原样返回，绝不剥离标签（下游文本解析与空响应判据都依赖它）。
      if (!hasExplicitReasoningField && reasoning === '') {
        reasoning = extractInlineThinkBlocks(text);
      }

      return {
        text,
        toolCalls,
        stopReason,
        usage,
        ...(reasoning === '' ? {} : { reasoning }),
      };
    },
  };
}

export function parseSseChunks(raw: string): ProtocolParsedResult {
  const parser = createOpenAiStreamParser();
  parser.push(raw);
  return parser.finish();
}

/**
 * 从正文里**只读**抽取成对 `<think>...</think>` 的内部文本。
 *
 * 多个块按出现顺序用 `\n` 拼接。没有成对标签（例如只有开标签、或标签被流式截断）
 * 一律返回空串：宁可少记，也不把半截思考当完整内容。
 *
 * 标签名大小写不敏感（`<Think>` / `<THINK>` 在真实代理里都出现过），
 * 这是**容错**而不是放宽提取条件：闭合仍必须成对。
 */
export function extractInlineThinkBlocks(text: string): string {
  const parts: string[] = [];
  const re = /<think>([\s\S]*?)<\/think>/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const inner = match[1] ?? '';
    if (inner.trim() !== '') parts.push(inner);
  }
  return parts.join('\n');
}

// ---------------------------------------------------------------------------
// 内置协议适配器
// ---------------------------------------------------------------------------

export const openAiCompatibleAdapter: LlmProtocolAdapter = {
  id: OPENAI_COMPATIBLE_PROTOCOL_ID,
  buildRequest({ baseUrl, apiKey, request }) {
    return {
      url: deriveChatCompletionsUrl(baseUrl),
      method: 'POST',
      headers: buildOpenAiHeaders(apiKey),
      body: buildOpenAiBody({
        modelId: request.modelId,
        baseUrl,
        messages: request.messages,
        maxOutputTokens: request.maxOutputTokens,
        ...(request.reasoningEffort === undefined
          ? {}
          : { reasoningEffort: request.reasoningEffort }),
        ...(request.tools === undefined ? {} : { tools: request.tools }),
        ...(request.toolChoice === undefined ? {} : { toolChoice: request.toolChoice }),
      }),
    };
  },
  parseStream(raw) {
    return parseSseChunks(raw);
  },
  createStreamParser(onDelta) {
    return createOpenAiStreamParser(onDelta);
  },
};

export const anthropicMessagesAdapter: LlmProtocolAdapter = {
  id: ANTHROPIC_MESSAGES_PROTOCOL_ID,
  buildRequest({ baseUrl, apiKey, request }) {
    return {
      url: deriveMessagesUrl(baseUrl),
      method: 'POST',
      headers: buildAnthropicHeaders(apiKey),
      body: buildAnthropicBody({
        modelId: request.modelId,
        baseUrl,
        messages: request.messages,
        maxOutputTokens: request.maxOutputTokens,
        ...(request.reasoningEffort === undefined
          ? {}
          : { reasoningEffort: request.reasoningEffort }),
        ...(request.tools === undefined ? {} : { tools: request.tools }),
        ...(request.toolChoice === undefined ? {} : { toolChoice: request.toolChoice }),
      }),
    };
  },
  parseStream(raw) {
    const parsed = parseAnthropicStream(raw);
    return {
      text: parsed.text,
      toolCalls: parsed.toolCalls,
      stopReason: normalizeAnthropicStopReason(parsed.stopReason, parsed.toolCalls.length > 0),
      usage: parsed.usage,
      errorMessage: parsed.errorMessage,
      ...(parsed.reasoning === undefined ? {} : { reasoning: parsed.reasoning }),
      ...(parsed.reasoningSignature === undefined
        ? {}
        : { reasoningSignature: parsed.reasoningSignature }),
    };
  },
  createStreamParser(onDelta) {
    const inner = createAnthropicStreamParser(onDelta);
    return {
      push(chunk: string): void {
        inner.push(chunk);
      },
      finish(): ProtocolParsedResult {
        const parsed = inner.finish();
        return {
          text: parsed.text,
          toolCalls: parsed.toolCalls,
          stopReason: normalizeAnthropicStopReason(parsed.stopReason, parsed.toolCalls.length > 0),
          usage: parsed.usage,
          errorMessage: parsed.errorMessage,
          ...(parsed.reasoning === undefined ? {} : { reasoning: parsed.reasoning }),
          ...(parsed.reasoningSignature === undefined
            ? {}
            : { reasoningSignature: parsed.reasoningSignature }),
        };
      },
    };
  },
};

// ---------------------------------------------------------------------------
// LlmProtocolRegistry
// ---------------------------------------------------------------------------

export class LlmProtocolRegistry {
  readonly #stacks = new Map<string, LlmProtocolAdapter[]>();

  constructor(initialAdapters: readonly LlmProtocolAdapter[] = []) {
    for (const adapter of initialAdapters) {
      this.register(adapter);
    }
  }

  /**
   * 注册协议适配器并返回幂等注销函数。
   * 同名协议以栈式覆盖：卸载后注册项时自动恢复先前的存活适配器，且乱序注销不会复活已销毁项。
   */
  register(adapter: LlmProtocolAdapter): () => void {
    const id = adapter.id.trim();
    if (id === '') {
      throw new Error('协议适配器 id 不能为空');
    }
    let stack = this.#stacks.get(id);
    if (stack === undefined) {
      stack = [];
      this.#stacks.set(id, stack);
    }
    stack.push(adapter);

    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      const current = this.#stacks.get(id);
      if (current === undefined) return;
      const idx = current.lastIndexOf(adapter);
      if (idx !== -1) {
        current.splice(idx, 1);
      }
      if (current.length === 0) {
        this.#stacks.delete(id);
      }
    };
  }

  get(id: string): LlmProtocolAdapter | undefined {
    const stack = this.#stacks.get(id);
    if (stack === undefined || stack.length === 0) return undefined;
    return stack[stack.length - 1];
  }

  has(id: string): boolean {
    return this.get(id) !== undefined;
  }

  list(): readonly string[] {
    return [...this.#stacks.keys()];
  }
}

/** 创建预装内置双协议（openai-compatible / anthropic-messages）的默认注册表。 */
export function createDefaultProtocolRegistry(): LlmProtocolRegistry {
  return new LlmProtocolRegistry([
    openAiCompatibleAdapter,
    anthropicMessagesAdapter,
  ]);
}
