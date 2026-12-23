/**
 * L1 scoped tool registry, shared 6-stage pipeline, and monotonic guard contracts.
 */

import type { Context } from '@deepseek-ai/cordis';
import type { Json, JsonSchema } from './json-schema.js';
import type { LlmImagePart, ToolCall } from './llm.js';
import type { EntityScope, LoopKind } from './loop.js';
import type { MemoryHandleView, TriggerEnvelope, WorkStamp } from './types.js';

/** Concurrency mode for batch execution of tool calls. */
export type ToolMode = 'read' | 'write' | 'background';

export interface ToolExecContext {
  readonly entityId: string;
  readonly loopId: string;
  readonly loopKind: LoopKind;
  readonly turnId: string;
  readonly callId: string;
  readonly trigger: TriggerEnvelope;
  readonly absorbedTriggers?: readonly TriggerEnvelope[];
  readonly stamp: WorkStamp;
  readonly signal: AbortSignal;
  readonly memory: MemoryHandleView;
  concludeTurn(options?: { readonly silent?: boolean }): void;
  deferContext(note: string): void;
  /** Marks that this turn genuinely delivered speech via an external channel tool. */
  recordExternalSpeech(entry: { readonly channel: string; readonly text: string }): void;
  /**
   * Attach ephemeral multimodal images to this tool call result for the immediately
   * following LLM step only. Images are never persisted to memory or tool telemetry.
   */
  attachImages?(images: readonly LlmImagePart[]): void;
}

/** Readonly descriptor shared by guards, restrict predicates, and tool listings. */
export interface ToolMetadata {
  readonly name: string;
  readonly description: string;
  readonly parameters: JsonSchema;
  readonly outputSchema?: JsonSchema;
  /** read: concurrent in batch; write: serial; background: starts async task and returns handle. */
  readonly mode?: ToolMode;
  /** Visible loop kinds or 'all'; defaults to ['main']. */
  readonly loops?: readonly LoopKind[] | 'all';
  readonly timeoutMs?: number;
}

export interface ToolDefinition<TArgs = Json, TOut = Json> extends ToolMetadata {
  execute(args: TArgs, exec: ToolExecContext): Promise<TOut>;
  render?(args: TArgs, value: TOut): string;
  presentationMeta?(args: TArgs, value: TOut): Json;
}

export type ToolGuardDecision =
  | { readonly allow: true }
  | { readonly allow: false; readonly code: string; readonly reason: string };

/** Monotonic non-bypassable guard evaluated across all loop kinds before tool execution. */
export type ToolGuard = (
  tool: ToolMetadata,
  args: Json,
  exec: ToolExecContext,
) => Promise<ToolGuardDecision> | ToolGuardDecision;

export interface ToolRestrictContext {
  readonly scope: EntityScope;
  readonly loopId: string;
  readonly loopKind: LoopKind;
  readonly trigger: TriggerEnvelope;
}

/** Dynamic visibility filter determining whether a tool is exposed on a turn/step. */
export type ToolRestrictPredicate = (
  tool: ToolMetadata,
  ctx: ToolRestrictContext,
) => Promise<boolean> | boolean;

export interface ToolPreExecState {
  readonly tool: ToolMetadata;
  args: Json;
  readonly exec: ToolExecContext;
  decision: ToolGuardDecision | null;
}

export interface ToolExecState {
  readonly tool: ToolMetadata;
  readonly args: Json;
  readonly exec: ToolExecContext;
  handled: boolean;
  value?: Json;
  content?: string;
  isError?: boolean;
  presentationMeta?: Json;
}

export interface ToolPostExecState {
  readonly tool: ToolMetadata;
  readonly args: Json;
  readonly exec: ToolExecContext;
  value?: Json;
  content: string;
  isError: boolean;
  presentationMeta?: Json;
  images?: readonly LlmImagePart[];
}

export interface ToolExecutionEvent {
  readonly entityId: string;
  readonly loopId: string;
  readonly loopKind: LoopKind;
  readonly turnId: string;
  readonly callId: string;
  readonly toolName: string;
  readonly mode: ToolMode;
  readonly isError: boolean;
  readonly durationMs: number;
  readonly content: string;
  readonly presentationMeta?: Json;
}

export interface ToolExecutionResult {
  readonly callId: string;
  readonly name: string;
  readonly content: string;
  readonly isError: boolean;
  readonly presentationMeta?: Json;
  readonly images?: readonly LlmImagePart[];
}

export interface ToolService {
  register<TArgs = Json, TOut = Json>(tool: ToolDefinition<TArgs, TOut>): () => void;
  restrict(predicate: ToolRestrictPredicate): () => void;
  guard(fn: ToolGuard): () => void;
  listVisible(ctx: ToolRestrictContext): Promise<readonly ToolMetadata[]>;
  get(name: string, scopeCtx?: Context): ToolMetadata | undefined;
  executeBatch(
    calls: readonly ToolCall[],
    execFactory: (call: ToolCall) => ToolExecContext,
  ): Promise<readonly ToolExecutionResult[]>;
}

/** Identity helper preserving strong parameter and result inference for tool definitions. */
export function defineTool<TArgs = Json, TOut = Json>(
  definition: ToolDefinition<TArgs, TOut>,
): ToolDefinition<TArgs, TOut> {
  return definition;
}
