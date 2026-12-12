/**
 * Anthropic Messages API 协议适配（含原生 Tool Calling SSE）。
 *
 * 与 OpenAI 兼容协议的差异（不只是换个 URL）：
 *
 * | 项 | OpenAI 兼容 | Anthropic Messages |
 * |---|---|---|
 * | 路径 | `{baseUrl}/chat/completions` | `{baseUrl}/v1/messages` |
 * | 鉴权 | `Authorization: Bearer <key>` | `x-api-key: <key>` |
 * | 版本头 | 无 | `anthropic-version: 2023-06-01`（必填） |
 * | system | messages 里 `role: 'system'` | **顶层 `system` 字段** |
 * | max_tokens | 可选 | **必填** |
 * | tools | `{ type: 'function', function: { name, description, parameters } }` | `{ name, description, input_schema }` |
 * | tool_result | 独立 `role: 'tool'` 消息 | **连续 `role: 'tool'` 合并为单条 `role: 'user'`** + `tool_result` 块 |
 * | 流式事件 | `choices[].delta.content` / `delta.tool_calls` | `content_block_start(tool_use)` + `text_delta` / `input_json_delta` |
 * | 用量 | 最后一块的 `usage` | `message_start` 与 `message_delta` |
 *
 * 这些差异任何一条处理错都会导致请求失败或用量记错，所以单独成文件，
 * 不塞进 `http-gateway.ts` 用分支糊起来。
 */

import type { Usage } from '../kernel/quota-ledger.js';
import { ANTHROPIC_VERSION } from '../provider-config/schema.js';
import type {
  Json,
  LlmMessage,
  ReasoningEffort,
  StopReason,
  ToolCall,
  ToolChoice,
  ToolSchema,
} from './index.js';
import { parseToolArguments } from './index.js';

/** Anthropic 版本头值，与 provider-config 共用一份，避免两处漂移。 */
export const ANTHROPIC_API_VERSION = ANTHROPIC_VERSION;

/** 真实服务端上报的用量。 */
const REAL_METER = 'server-reported';

export type AnthropicContentBlock =
  | { readonly type: 'text'; readonly text: string }
  | {
      readonly type: 'tool_use';
      readonly id: string;
      readonly name: string;
      readonly input: Record<string, Json>;
    }
  | {
      readonly type: 'tool_result';
      readonly tool_use_id: string;
      readonly content: string;
      readonly is_error?: true;
    };

export interface AnthropicMessage {
  readonly role: 'user' | 'assistant';
  readonly content: string | readonly AnthropicContentBlock[];
}

function toAnthropicToolInput(value: Json): Record<string, Json> {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, Json>;
  }
  return {};
}

function toContentBlocks(
  content: string | readonly AnthropicContentBlock[],
): AnthropicContentBlock[] {
  if (typeof content === 'string') {
    return content === '' ? [] : [{ type: 'text', text: content }];
  }
  return [...content];
}

function mergeAnthropicContent(
  first: string | readonly AnthropicContentBlock[],
  second: string | readonly AnthropicContentBlock[],
  role: 'user' | 'assistant',
): string | AnthropicContentBlock[] {
  if (typeof first === 'string' && typeof second === 'string') {
    if (first === '') return second;
    if (second === '') return first;
    return `${first}\n\n${second}`;
  }
  const combined = [...toContentBlocks(first), ...toContentBlocks(second)];
  if (combined.length === 0) return '';
  if (role === 'user') {
    // Anthropic 要求紧随 assistant tool_use 后的 user 消息把 tool_result 块放在开头。
    const toolResults: AnthropicContentBlock[] = [];
    const others: AnthropicContentBlock[] = [];
    for (const block of combined) {
      if (block.type === 'tool_result') {
        toolResults.push(block);
      } else {
        others.push(block);
      }
    }
    return [...toolResults, ...others];
  }
  return combined;
}

function appendAnthropicMessage(
  rest: AnthropicMessage[],
  next: AnthropicMessage,
): void {
  const prev = rest[rest.length - 1];
  if (prev !== undefined && prev.role === next.role) {
    rest[rest.length - 1] = {
      role: prev.role,
      content: mergeAnthropicContent(prev.content, next.content, prev.role),
    };
    return;
  }
  rest.push(next);
}

/**
 * 把内核的消息数组拆成 Anthropic 需要的两半，并完成 Tool Calling 与角色归一化：
 *
 * - `system` 提取到顶层字段（多条用 `\n\n` 拼接）
 * - `assistant` 含 `toolCalls` 时转为 `content` 块数组（非空文本 `text` 块 + `tool_use` 块）
 * - `role: 'tool'` 转为 `role: 'user'` 的 `tool_result` 块
 * - 相邻同角色消息（连续 `user`、连续 `tool`、`tool` + `user`、连续 `assistant`）全部合并，
 *   并在合并 `user` 消息时保证 `tool_result` 块排在普通 `text` 块之前
 * - 若首条消息为 `assistant`，前插占位 `user` 消息 `[上下文延续]`，确保首条严格为 `user` 且角色严格交替
 */
export function splitSystemPrompt(
  messages: readonly LlmMessage[],
): { system: string | null; messages: AnthropicMessage[] } {
  const systemParts: string[] = [];
  const rest: AnthropicMessage[] = [];

  for (const message of messages) {
    if (message.role === 'system') {
      systemParts.push(message.content);
      continue;
    }

    if (message.role === 'tool') {
      const block: AnthropicContentBlock = {
        type: 'tool_result',
        tool_use_id: message.toolCallId,
        content: message.content,
        ...(message.isError === true ? { is_error: true as const } : {}),
      };
      appendAnthropicMessage(rest, { role: 'user', content: [block] });
      continue;
    }

    if (message.role === 'assistant') {
      if (message.toolCalls !== undefined && message.toolCalls.length > 0) {
        const blocks: AnthropicContentBlock[] = [];
        if (message.content !== '') {
          blocks.push({ type: 'text', text: message.content });
        }
        for (const tc of message.toolCalls) {
          blocks.push({
            type: 'tool_use',
            id: tc.callId,
            name: tc.name,
            input: toAnthropicToolInput(tc.arguments),
          });
        }
        appendAnthropicMessage(rest, { role: 'assistant', content: blocks });
      } else {
        appendAnthropicMessage(rest, { role: 'assistant', content: message.content });
      }
      continue;
    }

    appendAnthropicMessage(rest, { role: 'user', content: message.content });
  }

  if (rest.length > 0 && rest[0] !== undefined && rest[0].role === 'assistant') {
    rest.unshift({ role: 'user', content: '[上下文延续]' });
  }

  return {
    system: systemParts.length === 0 ? null : systemParts.join('\n\n'),
    messages: rest,
  };
}

/**
 * 拼 Messages API 的 URL。
 *
 * `baseUrl` 的两种常见形态都要支持：
 *   - `https://api.anthropic.com`      → `https://api.anthropic.com/v1/messages`
 *   - `https://api.anthropic.com/v1`   → `https://api.anthropic.com/v1/messages`
 *
 * 判定方式：末尾已经是 `/v1` 就只补 `/messages`，否则补 `/v1/messages`。
 */
export function deriveMessagesUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, '');
  if (/\/v1$/.test(trimmed)) return `${trimmed}/messages`;
  return `${trimmed}/v1/messages`;
}

function mapAnthropicToolChoice(
  toolChoice: ToolChoice,
): { readonly type: 'auto' | 'any' | 'none' } {
  switch (toolChoice) {
    case 'auto':
      return { type: 'auto' };
    case 'required':
      return { type: 'any' };
    case 'none':
      return { type: 'none' };
  }
}

/**
 * 组装请求体。
 *
 * Anthropic 的 `max_tokens` 是**必填**字段（与 OpenAI 不同）。
 * 内核侧 `maxOutputTokens` 为 `null` 表示"交给服务端决定"，
 * 但 Anthropic 不接受缺省 —— 这时只能给一个足够大的保底值，
 * 否则请求会被直接拒绝（400 max_tokens: field required）。
 */
const ANTHROPIC_THINKING_BUDGETS: Readonly<Record<'low' | 'medium' | 'high' | 'max', number>> = {
  low: 2048,
  medium: 4096,
  high: 10240,
  max: 16384,
};

export function buildAnthropicBody(input: {
  readonly modelId: string;
  readonly messages: readonly LlmMessage[];
  readonly maxOutputTokens: number | null;
  readonly reasoningEffort?: ReasoningEffort | null;
  readonly tools?: readonly ToolSchema[];
  readonly toolChoice?: ToolChoice;
}): string {
  const { system, messages } = splitSystemPrompt(input.messages);
  const hasTools = input.tools !== undefined && input.tools.length > 0;
  const effort = input.reasoningEffort;
  const hasForcedToolChoice = hasTools && input.toolChoice === 'required';
  const hasPriorAssistantToolUse = messages.some(
    (m) =>
      m.role === 'assistant' &&
      Array.isArray(m.content) &&
      m.content.some((b) => b.type === 'tool_use'),
  );
  let maxTokens = input.maxOutputTokens ?? 8192;
  let thinkingConfig: { readonly type: 'enabled'; readonly budget_tokens: number } | null = null;
  if (
    effort !== undefined &&
    effort !== null &&
    effort !== 'none' &&
    !hasForcedToolChoice &&
    !hasPriorAssistantToolUse
  ) {
    const budget = ANTHROPIC_THINKING_BUDGETS[effort];
    if (input.maxOutputTokens === null) {
      maxTokens = Math.max(8192, budget + 4096);
      thinkingConfig = { type: 'enabled', budget_tokens: budget };
    } else if (input.maxOutputTokens > 1024) {
      const clampedBudget = Math.max(1024, Math.min(budget, input.maxOutputTokens - 1024));
      thinkingConfig = { type: 'enabled', budget_tokens: clampedBudget };
    }
  }

  return JSON.stringify({
    model: input.modelId,
    // Anthropic 必须给；没配置时用 8192（Claude 全系都支持这个量级）
    max_tokens: maxTokens,
    ...(thinkingConfig === null ? {} : { thinking: thinkingConfig }),
    messages,
    ...(system === null ? {} : { system }),
    ...(hasTools
      ? {
          tools: input.tools.map((t) => ({
            name: t.name,
            description: t.description,
            input_schema: t.parameters,
          })),
          ...(input.toolChoice === undefined
            ? {}
            : { tool_choice: mapAnthropicToolChoice(input.toolChoice) }),
        }
      : {}),
    stream: true,
  });
}

/** 组装 Anthropic 的请求头。 */
export function buildAnthropicHeaders(apiKey: string): Record<string, string> {
  return {
    'content-type': 'application/json',
    // Anthropic 用 x-api-key，不是 Authorization: Bearer
    'x-api-key': apiKey,
    'anthropic-version': ANTHROPIC_API_VERSION,
    accept: 'text/event-stream',
  };
}

/** 将 Anthropic 原始 stop_reason 映射为统一 StopReason。 */
export function normalizeAnthropicStopReason(
  raw: string | null,
  hasToolCalls: boolean,
): StopReason {
  if (raw === null) return hasToolCalls ? 'tool_use' : 'unknown';
  switch (raw) {
    case 'end_turn':
      return 'end_turn';
    case 'tool_use':
      return 'tool_use';
    case 'max_tokens':
      return 'max_tokens';
    case 'stop_sequence':
    case 'stop':
      return 'stop';
    default:
      return 'unknown';
  }
}

interface PendingAnthropicBlock {
  readonly type: 'text' | 'tool_use' | 'thinking' | 'other';
  readonly id: string;
  readonly name: string;
  readonly initialInput: Json | undefined;
  argsRaw: string;
  hasInputDelta: boolean;
}

/** `redacted_thinking` 块的占位标记（只表达"发生过"，不伪造内容）。 */
export const REDACTED_THINKING_MARKER = '[redacted_thinking]';

/**
 * 解析 Anthropic 的流式响应（含 `text_delta`、`thinking_delta` 与 `tool_use` / `input_json_delta`）。
 *
 * 关键差异：
 *   - 文本在 `content_block_delta` 事件的 `delta.text` 里
 *   - 工具调用在 `content_block_start(type: 'tool_use')` 声明 `id`/`name`，
 *     参数在后续同 `index` 的 `content_block_delta(type: 'input_json_delta', partial_json)` 拼接
 *   - `input_tokens` 在 `message_start` 的 `message.usage` 里（**开头**就有）
 *   - `output_tokens` 在 `message_delta` 的 `usage` 里（**接近结尾**才给，且是累计值）
 *   - 错误可能以 `event: error` 出现，需要显式识别
 *
 * 思考过程（只读观测）：
 *   - `content_block_start(type: 'thinking')` 的 `thinking` 初值 + 后续 `thinking_delta` 累加
 *   - `redacted_thinking` 记标记 `[redacted_thinking]`（保留"发生过"的事实）
 *   - `signature_delta` **既不进 `text` 也不进 `reasoning`**：它是签名而非人类可读内容
 *
 * 返回 `errorMessage` 字段而非抛错：调用方要按 HTTP 状态与流内错误一起判断。
 */
export function parseAnthropicStream(raw: string): {
  text: string;
  toolCalls: readonly ToolCall[];
  usage: Usage | null;
  errorMessage: string | null;
  stopReason: string | null;
  reasoning?: string;
} {
  let text = '';
  let inputTokens: number | null = null;
  let outputTokens: number | null = null;
  let errorMessage: string | null = null;
  let stopReason: string | null = null;
  /** 思考过程累加器（`thinking` 初值 + `thinking_delta` + `[redacted_thinking]` 标记）。 */
  let reasoning = '';
  const blocks = new Map<number, PendingAnthropicBlock>();

  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) continue;
    const payload = trimmed.slice('data:'.length).trim();
    if (payload === '' || payload === '[DONE]') continue;

    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch {
      continue; // 单个坏块不中断整轮
    }
    if (parsed === null || typeof parsed !== 'object') continue;

    const event = parsed as {
      type?: unknown;
      index?: unknown;
      content_block?: {
        type?: unknown;
        text?: unknown;
        thinking?: unknown;
        id?: unknown;
        name?: unknown;
        input?: unknown;
      };
      delta?: {
        type?: unknown;
        text?: unknown;
        thinking?: unknown;
        partial_json?: unknown;
        stop_reason?: unknown;
      };
      message?: { usage?: { input_tokens?: unknown; output_tokens?: unknown } };
      usage?: { input_tokens?: unknown; output_tokens?: unknown };
      error?: { message?: unknown; type?: unknown };
    };

    if (event.type === 'error') {
      const message = event.error?.message;
      errorMessage = typeof message === 'string' ? message : '模型服务返回错误事件';
      continue;
    }

    if (event.type === 'content_block_start') {
      const idx =
        typeof event.index === 'number' && Number.isInteger(event.index) && event.index >= 0
          ? event.index
          : blocks.size;
      const cb = event.content_block;
      if (cb?.type === 'tool_use') {
        const initialInput =
          cb.input !== undefined &&
          cb.input !== null &&
          typeof cb.input === 'object' &&
          !Array.isArray(cb.input)
            ? (cb.input as Json)
            : undefined;
        blocks.set(idx, {
          type: 'tool_use',
          id: typeof cb.id === 'string' ? cb.id : '',
          name: typeof cb.name === 'string' ? cb.name : '',
          initialInput,
          argsRaw: '',
          hasInputDelta: false,
        });
      } else if (cb?.type === 'thinking') {
        // 思考块：初值可能是空串，真正的正文在后续 thinking_delta 里。
        if (typeof cb.thinking === 'string' && cb.thinking !== '') {
          reasoning += cb.thinking;
        }
        blocks.set(idx, {
          type: 'thinking',
          id: '',
          name: '',
          initialInput: undefined,
          argsRaw: '',
          hasInputDelta: false,
        });
      } else if (cb?.type === 'redacted_thinking') {
        // 被脱敏的思考块没有可读内容。记录"发生过"这一事实，
        // 而不是静默丢弃 —— 否则排障时看到"模型没思考"是错误结论。
        reasoning += reasoning === '' ? REDACTED_THINKING_MARKER : `\n${REDACTED_THINKING_MARKER}`;
        blocks.set(idx, {
          type: 'thinking',
          id: '',
          name: '',
          initialInput: undefined,
          argsRaw: '',
          hasInputDelta: false,
        });
      } else if (cb?.type === 'text') {
        if (typeof cb.text === 'string' && cb.text !== '') {
          text += cb.text;
        }
        blocks.set(idx, {
          type: 'text',
          id: '',
          name: '',
          initialInput: undefined,
          argsRaw: '',
          hasInputDelta: false,
        });
      } else {
        blocks.set(idx, {
          type: 'other',
          id: '',
          name: '',
          initialInput: undefined,
          argsRaw: '',
          hasInputDelta: false,
        });
      }
      continue;
    }

    if (event.type === 'content_block_delta') {
      // 只取 text_delta / input_json_delta / thinking_delta；signature_delta 不计入任何人类可读文本。
      if (event.delta?.type === 'text_delta' && typeof event.delta.text === 'string') {
        text += event.delta.text;
      } else if (
        event.delta?.type === 'thinking_delta' &&
        typeof event.delta.thinking === 'string'
      ) {
        reasoning += event.delta.thinking;
      } else if (
        event.delta?.type === 'input_json_delta' &&
        typeof event.delta.partial_json === 'string'
      ) {
        const idx =
          typeof event.index === 'number' && Number.isInteger(event.index) && event.index >= 0
            ? event.index
            : -1;
        const block = blocks.get(idx);
        if (block !== undefined && block.type === 'tool_use') {
          block.argsRaw += event.delta.partial_json;
          block.hasInputDelta = true;
        }
      }
      continue;
    }

    if (event.type === 'content_block_stop') {
      continue;
    }

    if (event.type === 'message_start') {
      const usage = event.message?.usage;
      if (typeof usage?.input_tokens === 'number') inputTokens = usage.input_tokens;
      if (typeof usage?.output_tokens === 'number') outputTokens = usage.output_tokens;
      continue;
    }

    if (event.type === 'message_delta') {
      if (typeof event.delta?.stop_reason === 'string') stopReason = event.delta.stop_reason;
      const usage = event.usage;
      if (typeof usage?.output_tokens === 'number') {
        // message_delta 里的 output_tokens 是累计值，直接覆盖
        outputTokens = usage.output_tokens;
      }
      if (typeof usage?.input_tokens === 'number') inputTokens = usage.input_tokens;
      continue;
    }
  }

  const toolCalls: ToolCall[] = [];
  const orderedBlocks = [...blocks.entries()].sort((a, b) => a[0] - b[0]);
  for (const [idx, block] of orderedBlocks) {
    if (block.type !== 'tool_use') continue;
    const callId = block.id !== '' ? block.id : `toolu_${idx}`;
    if (block.argsRaw.trim() !== '') {
      const parsedArgs = parseToolArguments(block.argsRaw);
      toolCalls.push({
        callId,
        name: block.name,
        arguments: parsedArgs.arguments,
        ...(parsedArgs.parseError === undefined ? {} : { parseError: parsedArgs.parseError }),
        ...(parsedArgs.rawArguments === undefined ? {} : { rawArguments: parsedArgs.rawArguments }),
      });
    } else if (!block.hasInputDelta && block.initialInput !== undefined) {
      toolCalls.push({
        callId,
        name: block.name,
        arguments: block.initialInput,
      });
    } else {
      toolCalls.push({
        callId,
        name: block.name,
        arguments: {},
      });
    }
  }

  const usage =
    inputTokens === null && outputTokens === null
      ? null
      : {
          inputTokens: inputTokens ?? 0,
          outputTokens: outputTokens ?? 0,
          meter: REAL_METER,
        };

  return {
    text,
    toolCalls,
    usage,
    errorMessage,
    stopReason,
    ...(reasoning === '' ? {} : { reasoning }),
  };
}
