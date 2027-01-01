/**
 * Public domain-neutral contracts for delegating background tasks to external
 * ACP-compatible CLI agents (`ctx.acp`).
 */

import type { Json, JsonSchema } from './json-schema.js';

/** Image attachment returned by an in-process ACP tool call (e.g. PNG base64). */
export interface AcpToolImageAttachment {
  readonly mimeType: string;
  readonly base64: string;
  readonly altText?: string;
}

/** Normalized output returned from an in-process ACP tool handler. */
export interface AcpToolCallOutput {
  readonly content: Json;
  readonly images?: readonly AcpToolImageAttachment[];
  readonly isError?: boolean;
}

/** Domain tool exposed to an external ACP agent via ephemeral MCP transport. */
export interface AcpTaskTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JsonSchema;
  execute(args: Record<string, Json>, signal: AbortSignal): Promise<AcpToolCallOutput>;
}

/** Lightweight read-only view of a configured ACP agent profile. */
export interface AcpProfileSummary {
  readonly id: string;
  readonly presetId: string;
  readonly displayName: string;
  readonly enabled: boolean;
  readonly detected: boolean;
  readonly model: string | null;
  readonly thoughtLevel: string | null;
  /** Total wall-clock ceiling in ms (`0` = unlimited). */
  readonly timeoutMs: number;
  /** Optional inactivity/idle timeout in ms refreshed on every stream/tool event. */
  readonly idleTimeoutMs?: number;
}

/** Progress notification emitted during an external ACP task execution. */
export interface AcpTaskProgressEvent {
  readonly kind: 'status' | 'tool_call' | 'tool_result' | 'thought' | 'text';
  readonly toolName?: string;
  readonly detail?: string;
}

/** Input payload for running a delegated task via an ACP agent profile. */
export interface AcpTaskRequest {
  readonly profileId: string;
  readonly prompt: string;
  readonly systemPromptAppend?: string;
  readonly tools?: readonly AcpTaskTool[];
  readonly mcpServerName?: string;
  /** Total wall-clock ceiling in ms (`0` or `null` = disable ceiling; `undefined` = inherit profile). */
  readonly timeoutMs?: number | null;
  /** Stream/tool inactivity timeout in ms (`0` or `null` = disable; defaults to `300_000`). */
  readonly idleTimeoutMs?: number | null;
  readonly signal?: AbortSignal;
  readonly onProgress?: (event: AcpTaskProgressEvent) => void;
}

/** Optional token usage reported by the ACP agent for a task turn. */
export interface AcpTaskUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly totalTokens?: number;
}

/** Final outcome of an external ACP delegated task. */
export interface AcpTaskResult {
  readonly ok: boolean;
  readonly profileId: string;
  readonly stopReason: string | null;
  readonly text: string;
  readonly toolCallsCount: number;
  readonly durationMs: number;
  readonly errorCode?: string;
  readonly errorMessage?: string;
  readonly usage?: AcpTaskUsage | null;
}

/** L0/L1 core service mounted at `ctx.acp` for optional external CLI delegation. */
export interface AcpService {
  listProfiles(): readonly AcpProfileSummary[];
  getProfile(profileId: string): AcpProfileSummary | undefined;
  isProfileReady(profileId: string): boolean;
  runTask(request: AcpTaskRequest): Promise<AcpTaskResult>;
}
