/**
 * L1 native tool-calling LLM gateway contracts and protocol adapter registry.
 */

import type { Json, JsonSchema } from './json-schema.js';
import type { LlmFailureCode, LlmRetryPolicy } from './retry-policy.js';

export interface Usage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly meter: string;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
}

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
  /** Preserved when arguments JSON parsing failed so the tool pipeline can return isError for model self-correction. */
  readonly parseError?: string;
  readonly rawArguments?: string;
}

export type ReasoningEffort = 'none' | 'low' | 'medium' | 'high' | 'max';

export type LlmImageMimeType = 'image/png' | 'image/jpeg' | 'image/webp';

export interface LlmTextPart {
  readonly type: 'text';
  readonly text: string;
}

export interface LlmImagePart {
  readonly type: 'image';
  readonly mimeType: LlmImageMimeType;
  /** Raw base64 payload (without `data:<mimeType>;base64,` prefix). */
  readonly base64: string;
  /** Optional readable description used in transcripts and text-only model downgrades. */
  readonly altText?: string;
  readonly detail?: 'low' | 'high' | 'auto';
}

export type LlmContentPart = LlmTextPart | LlmImagePart;

/** Convert plain text or multimodal content parts into a log/transcript-safe text string. */
export function llmContentToPlainText(content: string | readonly LlmContentPart[]): string {
  if (typeof content === 'string') return content;
  const parts: string[] = [];
  for (const part of content) {
    if (part.type === 'text') {
      if (part.text !== '') parts.push(part.text);
    } else {
      parts.push(
        part.altText !== undefined && part.altText !== ''
          ? `[image: ${part.altText}]`
          : `[image: ${part.mimeType}]`,
      );
    }
  }
  return parts.join('\n');
}

export type LlmMessage =
  | { readonly role: 'system'; readonly content: string }
  | { readonly role: 'user'; readonly content: string | readonly LlmContentPart[] }
  | {
      readonly role: 'assistant';
      readonly content: string;
      readonly toolCalls?: readonly ToolCall[];
      /** Intra-turn reasoning trace passed back with tool calls only; never persisted to memory or replayed across turns. */
      readonly reasoning?: string;
      /** Intra-turn cryptographic signature paired with Anthropic thinking blocks for replay. */
      readonly reasoningSignature?: string;
    }
  | {
      readonly role: 'tool';
      readonly toolCallId: string;
      readonly name: string;
      readonly content: string;
      readonly isError?: boolean;
    };

/**
 * Why a call was made.
 *
 * Background maintenance loops must not share the main conversation's
 * correlation chain, so adapters can branch on this instead of guessing.
 */
export type LlmCallPurpose =
  | 'main'
  | 'subagent'
  | 'memory-distill'
  | 'reflection'
  | (string & {});

export type LlmStreamDelta =
  | { readonly kind: 'reasoning'; readonly text: string }
  | { readonly kind: 'text'; readonly text: string }
  | {
      readonly kind: 'tool-call';
      readonly index: number;
      readonly callId?: string;
      readonly name?: string;
      readonly argsDelta?: string;
    }
  | { readonly kind: 'reset' };

export interface GatewayRequest {
  readonly requestId: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly messages: readonly LlmMessage[];
  readonly tools?: readonly ToolSchema[];
  readonly toolChoice?: 'auto' | 'none' | 'required';
  readonly maxOutputTokens: number | null;
  readonly reasoningEffort?: ReasoningEffort | null;
  readonly deadlineAt: number;
  readonly signal: AbortSignal;
  /**
   * Liveness ping invoked when response headers or a non-empty stream chunk
   * arrive. Long generations use it to prove they are not stalled.
   */
  readonly onActivity?: () => void;
  /**
   * Optional real-time incremental stream observer (reasoning / text / tool-call deltas).
   * Strictly read-only telemetry; never alters billing, validation, or final GatewayResult.
   */
  readonly onDelta?: (delta: LlmStreamDelta) => void;
  /** Opaque caller session identity; never includes message text. */
  readonly sessionId?: string;
  /** Call site classification, see {@link LlmCallPurpose}. */
  readonly purpose?: LlmCallPurpose;
}

export type GatewayStopReason = 'end_turn' | 'tool_use' | 'max_tokens' | 'stop' | 'unknown';

export interface GatewayResult {
  readonly text: string;
  readonly toolCalls: readonly ToolCall[];
  readonly stopReason: GatewayStopReason;
  readonly usage: Usage | null;
  /**
   * Provider-native reasoning trace (`reasoning_content` / `reasoning` / Anthropic
   * `thinking_delta`), captured read-only for diagnostics.
   *
   * Omitted when the channel produced none — never present as `undefined`, so the
   * observable shape stays byte-identical for non-reasoning models.
   * It is NEVER replayed into `messages` / prompt assembly / memory.
   */
  readonly reasoning?: string | null;
  readonly reasoningSignature?: string | null;
}

export interface LlmProtocolBuildInput {
  readonly baseUrl: string;
  readonly apiKey: string | null;
  readonly request: GatewayRequest;
}

export interface LlmProtocolHttpRequest {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly payload: string;
}

export interface LlmProtocolParseInput {
  readonly status: number;
  readonly contentType: string;
  readonly rawPayload: string;
}

export interface LlmProtocolParseOk {
  readonly ok: true;
  readonly result: GatewayResult;
}

export interface LlmProtocolParseError {
  readonly ok: false;
  readonly code: string;
  readonly message: string;
  readonly retryable?: boolean;
}

export type LlmProtocolParseResult = LlmProtocolParseOk | LlmProtocolParseError;

/** Wire protocol adapter for an LLM provider channel. */
export interface LlmProtocolAdapter {
  readonly id: string;
  buildRequest(input: LlmProtocolBuildInput): LlmProtocolHttpRequest;
  parseResponse(input: LlmProtocolParseInput): LlmProtocolParseResult;
}

export interface LlmRouteInfo {
  readonly providerId: string;
  readonly protocol: string;
  readonly available: boolean;
}

// ---------------------------------------------------------------------------
// Failure classification
// ---------------------------------------------------------------------------

/**
 * Runtime failure raised by a provider adapter.
 *
 * The kernel's single retry wrapper decides revisiting from `code` plus the
 * declared policy; `retryable` exists only for the cases where an adapter knows
 * better than the category (e.g. a 429 that must not be retried this turn).
 */
export class LlmProviderError extends Error {
  readonly code: LlmFailureCode;
  readonly retryable: boolean | undefined;
  readonly httpStatus: number | undefined;
  readonly retryAfterMs: number | undefined;
  readonly reasoning: string | undefined;

  constructor(
    code: LlmFailureCode,
    message: string,
    options: {
      readonly retryable?: boolean;
      readonly httpStatus?: number;
      readonly retryAfterMs?: number;
      readonly reasoning?: string;
    } = {},
  ) {
    super(message);
    this.name = 'LlmProviderError';
    this.code = code;
    this.retryable = options.retryable;
    this.httpStatus = options.httpStatus;
    this.retryAfterMs = options.retryAfterMs;
    this.reasoning = options.reasoning;
  }
}

// ---------------------------------------------------------------------------
// Track A — wire protocol extension metadata
// ---------------------------------------------------------------------------

/** Whether a protocol needs a stored API key before it can be used. */
export type LlmProtocolAuthMode = 'api-key' | 'none';

/** One selectable endpoint shape within a protocol family. */
export interface LlmProtocolPresetVariant {
  readonly id: string;
  readonly displayName: string;
  readonly baseUrl: string;
  readonly modelsPath?: string | null;
  readonly description?: string;
}

/** A group of preset variants sharing one protocol. */
export interface LlmProtocolPresetFamily {
  readonly id: string;
  readonly displayName: string;
  readonly protocol: string;
  readonly variants: readonly LlmProtocolPresetVariant[];
  readonly description?: string;
}

export interface LlmProviderModelInfo {
  readonly id: string;
  readonly displayName?: string;
  readonly contextWindowTokens?: number;
  readonly maxOutputTokens?: number;
  readonly description?: string;
  readonly credits?: number;
  readonly inputModalities?: readonly ('text' | 'image')[];
}

export interface LlmProtocolMetadata {
  readonly displayName?: string;
  readonly authMode?: LlmProtocolAuthMode;
  readonly defaultModelsPath?: string | null;
  readonly presets?: readonly LlmProtocolPresetFamily[];
  /** Optional custom model-discovery request builder. */
  readonly buildModelsRequest?: (input: {
    readonly baseUrl: string;
    readonly modelsPath: string | null;
    readonly apiKey: string | null;
  }) => LlmProtocolHttpRequest;
  /** Optional custom model-discovery response parser. */
  readonly parseModelsResponse?: (input: LlmProtocolParseInput) => readonly LlmProviderModelInfo[];
}

export interface LlmProtocolDescriptor {
  readonly id: string;
  readonly displayName: string;
  readonly authMode: LlmProtocolAuthMode;
  readonly builtin: boolean;
  readonly pluginId: string | null;
  readonly defaultModelsPath: string | null;
  readonly presets: readonly LlmProtocolPresetFamily[];
}

// ---------------------------------------------------------------------------
// Track B — self-managed provider adapters
// ---------------------------------------------------------------------------

export type LlmProviderAuthState =
  | 'not-applicable'
  | 'unauthenticated'
  | 'pending'
  | 'authenticated'
  | 'expired'
  | 'error';

export interface LlmProviderAuthStatus {
  readonly state: LlmProviderAuthState;
  readonly accountLabel?: string | null;
  readonly message?: string | null;
  readonly expiresAtMs?: number | null;
  readonly authUrl?: string | null;
}

export interface LlmProviderLoginStartResult {
  readonly status: 'pending' | 'authenticated' | 'failed';
  readonly authUrl?: string | null;
  readonly opened?: boolean;
  readonly message?: string | null;
}

export interface LlmProviderAuthHandler {
  getStatus(): Promise<LlmProviderAuthStatus> | LlmProviderAuthStatus;
  startLogin?(options: {
    readonly openBrowser?: boolean;
    readonly signal?: AbortSignal;
  }): Promise<LlmProviderLoginStartResult>;
  cancelLogin?(): Promise<void> | void;
  logout?(): Promise<void> | void;
}

export interface LlmProviderTestResult {
  readonly ok: boolean;
  readonly latencyMs: number;
  readonly message?: string;
  readonly statusCode?: number;
}

/**
 * A provider fully owned by a plugin: authentication, model discovery and
 * completion all live in the adapter, not in the host's stored config.
 */
export interface LlmProviderAdapter {
  /** Stable adapter identity (shown when no `displayName` is given). */
  readonly id: string;
  readonly displayName?: string;
  readonly description?: string;
  /** Declared only; the kernel wraps `complete()` with the resolved policy. */
  readonly retryPolicy?: LlmRetryPolicy;
  complete(request: GatewayRequest): Promise<GatewayResult>;
  listModels?(signal?: AbortSignal): Promise<readonly LlmProviderModelInfo[]>;
  testConnection?(signal?: AbortSignal): Promise<LlmProviderTestResult>;
  readonly auth?: LlmProviderAuthHandler;
}

export interface LlmProviderRegistrationHandle {
  dispose(): void;
  replace(providerIds: readonly string[]): void;
}

export interface LlmProviderDescriptor {
  readonly providerId: string;
  readonly pluginId: string | null;
  readonly displayName: string;
  readonly description?: string;
  readonly supportsAuth: boolean;
}

export interface LlmService {
  registerProtocol(id: string, adapter: LlmProtocolAdapter, meta?: LlmProtocolMetadata): () => void;
  getProtocol(id: string): LlmProtocolAdapter | undefined;
  /** Built-in and plugin protocol ids, in registration order. */
  listProtocols(): readonly string[];
  /** Rich protocol descriptors (auth mode, presets, ownership). */
  describeProtocols(): readonly LlmProtocolDescriptor[];
  registerProvider(
    providerIds: readonly string[],
    adapter: LlmProviderAdapter,
  ): LlmProviderRegistrationHandle;
  listProviders(): readonly LlmProviderDescriptor[];
  resolveRoute(providerId: string): LlmRouteInfo | undefined;
}
