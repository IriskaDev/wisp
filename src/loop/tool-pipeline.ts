/**
 * L1 shared 6-stage tool execution pipeline, batch scheduler, and kernel safety guard factory.
 *
 * Fixed 6-stage pipeline per ToolCall:
 *   1. Resolve tool & validate arguments (parseError + compiled restricted JSON Schema)
 *   2. tools/pre-execute hook pipeline (policy filtering / arg normalization)
 *   3. Monotonic non-bypassable guards (ctx.tools.guard — runs AFTER pre-execute across ALL loopKinds)
 *   4. tools/execute hook pipeline + tool.execute(args, scopedExec) with timeout & AbortSignal.any
 *   5. tools/post-execute hook pipeline (truncation / redaction / deferContext)
 *   6. tools/result event emission (telemetry + optional pure-JSON presentationMeta)
 */

import { performance } from 'node:perf_hooks';

import type { Context } from '@deepseek-ai/cordis';
import { validateValue } from '@wisp/plugin-api';
import type {
  CompiledSchema,
  EntityScope,
  GatePhase,
  GateView,
  Json,
  LlmImagePart,
  LoopKind,
  ToolCall,
  ToolDefinition,
  ToolExecContext,
  ToolExecState,
  ToolExecutionEvent,
  ToolExecutionResult,
  ToolGuard,
  ToolGuardDecision,
  ToolMetadata,
  ToolMode,
  ToolPostExecState,
  ToolPreExecState,
  ToolRestrictContext,
  ToolRestrictPredicate,
  ToolService,
  WorkStamp,
} from '@wisp/plugin-api';

/** Default per-call tool execution timeout when ToolDefinition.timeoutMs is omitted. */
export const DEFAULT_TOOL_TIMEOUT_MS = 30_000;

/** Default visible loop kinds when ToolDefinition.loops is omitted. */
export const DEFAULT_TOOL_LOOPS: readonly LoopKind[] = Object.freeze(['main']);

/** Internal resolved tool record shared between ToolRegistryService and the pipeline. */
export interface ResolvedToolEntry {
  readonly definition: ToolDefinition<Json, Json>;
  readonly metadata: ToolMetadata;
  readonly compiledParameters: CompiledSchema;
  readonly registeredCtx: Context;
}

/** Minimal lookup contract required by the 6-stage pipeline. */
export interface ToolPipelineResolver {
  resolveDefinition(name: string, scopeCtx?: Context): ResolvedToolEntry | undefined;
  getGuards(scopeCtx?: Context): readonly ToolGuard[];
  getRestrictPredicates?(scopeCtx?: Context): readonly ToolRestrictPredicate[];
}

/** Optional per-step execution restrictions enforced in Stage 1 of the tool pipeline. */
export interface ToolBatchExecutionOptions {
  /**
   * Authoritative set of tool names permitted for this execution step
   * (derived from `stepPreState.tools` after `LoopSpec.allowedTools`, `listVisible`,
   * and `step/pre-llm` filtering, or empty when `toolChoice === 'none'`).
   */
  readonly allowedToolNames?: ReadonlySet<string>;
  /** Optional `EntityScope` used to evaluate `ctx.tools.restrict()` predicates at execution time. */
  readonly scope?: EntityScope;
  /** Optional read-only telemetry hook fired right before a tool call begins executing. */
  readonly onToolStart?: (call: ToolCall) => void;
  /** Optional read-only telemetry hook fired right after a tool call finishes executing. */
  readonly onToolEnd?: (call: ToolCall, result: ToolExecutionResult) => void;
}

/** Check whether a tool with the given loops declaration is visible/executable in loopKind. */
export function isToolVisibleInLoop(
  loops: readonly LoopKind[] | 'all' | undefined,
  loopKind: LoopKind,
): boolean {
  if (loops === 'all') return true;
  const effective = loops ?? DEFAULT_TOOL_LOOPS;
  return effective.includes(loopKind);
}

/**
 * Run every matching Cordis listener for `eventName` sequentially in registration order,
 * threading `state = (ret ?? state)` cleanly.
 *
 * Unlike `ctx.serial()` (which bails on any non-null/non-false/non-undefined return value)
 * and `ctx.waterfall()` (which requires a `next` continuation argument), this helper uses
 * `ctx.events.dispatch('serial', [ctx, eventName, state])` so every matching listener runs
 * in order while preserving Cordis `Context.filter` scoping.
 */
export async function runHookPipeline<TState>(
  ctx: Context,
  eventName: string,
  initialState: TState,
): Promise<TState> {
  let state = initialState;
  const callbacks = ctx.events.dispatch('serial', [ctx, eventName, state]);
  for (const callback of callbacks) {
    const returned = await callback(state);
    if (returned !== undefined && returned !== null) {
      state = returned as TState;
    }
  }
  return state;
}

/** Emit a notification event safely with per-listener error containment. */
function emitSafe(ctx: Context, eventName: string, payload: unknown): void {
  let callbacks: ((...args: unknown[]) => unknown)[];
  try {
    callbacks = ctx.events.dispatch('emit', [ctx, eventName, payload]);
  } catch (err) {
    ctx.logger.error(err);
    return;
  }
  for (const callback of callbacks) {
    try {
      const returned = callback(payload);
      if (
        returned !== null &&
        typeof returned === 'object' &&
        'then' in returned &&
        typeof (returned as PromiseLike<unknown>).then === 'function'
      ) {
        Promise.resolve(returned).catch((err) => ctx.logger.error(err));
      }
    } catch (err) {
      ctx.logger.error(err);
    }
  }
}

function formatError(err: unknown): string {
  if (err instanceof Error) {
    return err.message || err.name;
  }
  return String(err);
}

function safeJsonStringify(value: unknown): string {
  if (value === undefined) return 'null';
  try {
    const encoded = JSON.stringify(value);
    return encoded === undefined ? 'null' : encoded;
  } catch {
    return String(value);
  }
}

function createAbortError(reason: unknown, toolName: string): Error {
  if (reason instanceof Error) return reason;
  const detail = reason === undefined ? 'signal aborted' : String(reason);
  return new Error(`工具 ${toolName} 执行已中断：${detail}`);
}

function formatDecisionDenial(decision: Extract<ToolGuardDecision, { readonly allow: false }>): string {
  const code = typeof decision.code === 'string' && decision.code.length > 0 ? decision.code : 'DENIED';
  const reason =
    typeof decision.reason === 'string' && decision.reason.length > 0 ? decision.reason : '拒绝执行';
  return `[${code}] ${reason}`;
}

const MAX_TOOL_ATTACHED_IMAGES = 4;
const MAX_TOOL_IMAGE_BASE64_CHARS = 3_500_000;
const ALLOWED_IMAGE_MIME_TYPES = new Set<string>(['image/png', 'image/jpeg', 'image/webp']);

function sanitizeAttachedImage(raw: LlmImagePart): LlmImagePart | null {
  if (raw === null || typeof raw !== 'object') return null;
  if (raw.type !== 'image') return null;
  if (typeof raw.mimeType !== 'string' || !ALLOWED_IMAGE_MIME_TYPES.has(raw.mimeType)) return null;
  if (typeof raw.base64 !== 'string') return null;
  const trimmed = raw.base64.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_TOOL_IMAGE_BASE64_CHARS) return null;
  return {
    type: 'image',
    mimeType: raw.mimeType,
    base64: trimmed,
    ...(typeof raw.altText === 'string' && raw.altText.trim() !== ''
      ? { altText: raw.altText.trim().slice(0, 240) }
      : {}),
    ...(raw.detail === 'low' || raw.detail === 'high' || raw.detail === 'auto'
      ? { detail: raw.detail }
      : {}),
  };
}

export const DEFAULT_MAX_TOOL_RESULT_CHARS = 24_000;

/** Trim oversized single tool results with Unicode-safe code point slicing to guard KV-cache budget. */
export function truncateOversizedToolResult(
  content: string,
  maxChars = DEFAULT_MAX_TOOL_RESULT_CHARS,
): string {
  const points = Array.from(content);
  if (points.length <= maxChars) return content;
  const headChars = Math.floor(maxChars * 0.5);
  const tailChars = Math.floor(maxChars * 0.33);
  const omitted = points.length - headChars - tailChars;
  if (omitted <= 0) return content;
  const head = points.slice(0, headChars).join('');
  const tail = tailChars > 0 ? points.slice(points.length - tailChars).join('') : '';
  return `${head}\n\n[... 工具输出过长，已省略中间 ${omitted} 字符；如需细节请缩小查询范围或分段读取 ...]\n\n${tail}`;
}

function buildResult(
  call: ToolCall,
  content: string,
  isError: boolean,
  presentationMeta?: Json,
  images?: readonly LlmImagePart[],
): ToolExecutionResult {
  return {
    callId: call.callId,
    name: call.name,
    content,
    isError,
    ...(presentationMeta !== undefined ? { presentationMeta } : {}),
    ...(images !== undefined && images.length > 0 ? { images } : {}),
  };
}

function emitToolResult(
  dispatchCtx: Context,
  exec: ToolExecContext,
  call: ToolCall,
  mode: ToolMode,
  isError: boolean,
  startedAt: number,
  content: string,
  presentationMeta?: Json,
): void {
  const event: ToolExecutionEvent = {
    entityId: exec.entityId,
    loopId: exec.loopId,
    loopKind: exec.loopKind,
    turnId: exec.turnId,
    callId: call.callId,
    toolName: call.name,
    mode,
    isError,
    durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
    content,
    ...(presentationMeta !== undefined ? { presentationMeta } : {}),
  };
  emitSafe(dispatchCtx, 'tools/result', event);
}

function resolveRestrictScope(
  dispatchCtx: Context,
  exec: ToolExecContext,
  explicitScope?: EntityScope,
): EntityScope {
  if (explicitScope !== undefined) return explicitScope;
  const entitiesSvc = (
    dispatchCtx as unknown as {
      readonly reflect?: { get?(name: string, active?: boolean): unknown };
    }
  ).reflect?.get?.('entities', false) as
    | { readonly get?: (entityId: string) => EntityScope | undefined }
    | undefined;
  const lookedUp = entitiesSvc?.get?.(exec.entityId);
  if (lookedUp !== undefined) return lookedUp;
  return {
    entityId: exec.entityId,
    ctx: dispatchCtx,
    memory: exec.memory,
  } as unknown as EntityScope;
}

/** Execute a single ToolCall through the fixed 6-stage pipeline. Never throws. */
export async function executeToolCall(
  resolver: ToolPipelineResolver,
  dispatchCtx: Context,
  call: ToolCall,
  exec: ToolExecContext,
  options?: ToolBatchExecutionOptions,
): Promise<ToolExecutionResult> {
  const startedAt = performance.now();

  // -------------------------------------------------------------------------
  // Stage 1: Resolve & Input Validation
  // -------------------------------------------------------------------------
  const resolved = resolver.resolveDefinition(call.name, dispatchCtx);
  if (resolved === undefined) {
    const content = `未知工具：${call.name}`;
    emitToolResult(dispatchCtx, exec, call, 'write', true, startedAt, content);
    return buildResult(call, content, true);
  }

  const { definition, metadata, compiledParameters } = resolved;
  const mode: ToolMode = metadata.mode ?? 'write';

  if (!isToolVisibleInLoop(metadata.loops, exec.loopKind)) {
    const content = `工具在当前循环不可用：${call.name}（loopKind=${exec.loopKind}）`;
    emitToolResult(dispatchCtx, exec, call, mode, true, startedAt, content);
    return buildResult(call, content, true);
  }

  if (options?.allowedToolNames !== undefined && !options.allowedToolNames.has(call.name)) {
    const content = `工具在当前步骤或循环受限不可调用：${call.name}`;
    emitToolResult(dispatchCtx, exec, call, mode, true, startedAt, content);
    return buildResult(call, content, true);
  }

  const restrictPredicates = resolver.getRestrictPredicates?.(dispatchCtx) ?? [];
  if (restrictPredicates.length > 0) {
    const restrictCtx: ToolRestrictContext = {
      scope: resolveRestrictScope(dispatchCtx, exec, options?.scope),
      loopId: exec.loopId,
      loopKind: exec.loopKind,
      trigger: exec.trigger,
    };
    for (const predicate of restrictPredicates) {
      let allowed = false;
      try {
        allowed = Boolean(await predicate(metadata, restrictCtx));
      } catch (err) {
        dispatchCtx.logger.warn(
          `tool restrict predicate failed at execute time for "${metadata.name}": ${formatError(err)}`,
        );
        allowed = false;
      }
      if (!allowed) {
        const content = `工具在当前步骤或循环受限不可调用：${call.name}`;
        emitToolResult(dispatchCtx, exec, call, mode, true, startedAt, content);
        return buildResult(call, content, true);
      }
    }
  }

  if (call.parseError !== undefined) {
    const content = `工具参数 JSON 解析失败：${call.parseError}`;
    emitToolResult(dispatchCtx, exec, call, mode, true, startedAt, content);
    return buildResult(call, content, true);
  }

  const diagnostics = validateValue(compiledParameters, call.arguments);
  if (diagnostics.length > 0) {
    const detail = diagnostics.map((d) => `${d.path}: ${d.message}`).join('; ');
    const content = `工具参数校验失败：${detail}`;
    emitToolResult(dispatchCtx, exec, call, mode, true, startedAt, content);
    return buildResult(call, content, true);
  }

  // -------------------------------------------------------------------------
  // Stage 2: tools/pre-execute pipeline
  // -------------------------------------------------------------------------
  let preState: ToolPreExecState = {
    tool: metadata,
    args: call.arguments,
    exec,
    decision: null,
  };

  try {
    preState = await runHookPipeline(dispatchCtx, 'tools/pre-execute', preState);
  } catch (err) {
    const content = `工具前置钩子失败：${formatError(err)}`;
    emitToolResult(dispatchCtx, exec, call, mode, true, startedAt, content);
    return buildResult(call, content, true);
  }

  if (preState.decision !== null && !preState.decision.allow) {
    const content = formatDecisionDenial(preState.decision);
    emitToolResult(dispatchCtx, exec, call, mode, true, startedAt, content);
    return buildResult(call, content, true);
  }

  const effectiveArgs = preState.args;

  // -------------------------------------------------------------------------
  // Stage 3: Monotonic Non-Bypassable Guards (ALWAYS runs after pre-execute)
  // -------------------------------------------------------------------------
  const guards = resolver.getGuards(dispatchCtx);
  for (const guard of guards) {
    let decision: ToolGuardDecision;
    try {
      decision = await guard(metadata, effectiveArgs, exec);
    } catch (err) {
      const content = `[TOOL_GUARD_ERROR] ${formatError(err)}`;
      emitToolResult(dispatchCtx, exec, call, mode, true, startedAt, content);
      return buildResult(call, content, true);
    }

    if (decision === null || typeof decision !== 'object' || decision.allow !== true) {
      const denial: Extract<ToolGuardDecision, { readonly allow: false }> =
        decision !== null && typeof decision === 'object' && decision.allow === false
          ? decision
          : { allow: false, code: 'TOOL_GUARD_DENIED', reason: '守卫拒绝执行工具' };
      const content = formatDecisionDenial(denial);
      emitToolResult(dispatchCtx, exec, call, mode, true, startedAt, content);
      return buildResult(call, content, true);
    }
  }

  // -------------------------------------------------------------------------
  // Stage 4: tools/execute pipeline + tool.execute(args, scopedExec)
  // -------------------------------------------------------------------------
  let isError = false;
  let value: Json | undefined;
  let content = '';
  let presentationMeta: Json | undefined;
  const attachedImages: LlmImagePart[] = [];

  const callExec: ToolExecContext = {
    ...exec,
    attachImages(images) {
      if (!Array.isArray(images)) return;
      for (const raw of images) {
        if (attachedImages.length >= MAX_TOOL_ATTACHED_IMAGES) break;
        const clean = sanitizeAttachedImage(raw);
        if (clean !== null) {
          attachedImages.push(clean);
        }
      }
    },
  };

  let execState: ToolExecState = {
    tool: metadata,
    args: effectiveArgs,
    exec: callExec,
    handled: false,
  };

  let execStageFailed = false;
  try {
    execState = await runHookPipeline(dispatchCtx, 'tools/execute', execState);
  } catch (err) {
    execStageFailed = true;
    isError = true;
    content = `工具执行失败：${formatError(err)}`;
  }

  if (!execStageFailed && execState.handled) {
    isError = execState.isError ?? false;
    value = execState.value;
    presentationMeta = execState.presentationMeta;

    if (execState.content !== undefined) {
      content = execState.content;
    } else if (!isError && definition.render !== undefined && value !== undefined) {
      try {
        content = String(definition.render(effectiveArgs, value));
      } catch (err) {
        isError = true;
        content = `工具渲染失败：${formatError(err)}`;
      }
    } else {
      content = safeJsonStringify(value ?? null);
    }

    if (!isError && presentationMeta === undefined && definition.presentationMeta !== undefined && value !== undefined) {
      try {
        const meta = definition.presentationMeta(effectiveArgs, value);
        if (meta !== undefined) {
          presentationMeta = meta;
        }
      } catch (metaErr) {
        dispatchCtx.logger.warn(
          `tool "${metadata.name}" presentationMeta failed: ${formatError(metaErr)}`,
        );
      }
    }
  } else if (!execStageFailed) {
    const outcome = await invokeWithTimeout(definition, metadata, effectiveArgs, callExec);
    if (!outcome.ok) {
      isError = true;
      content = outcome.errorContent;
    } else {
      value = outcome.value;
      if (definition.render !== undefined) {
        try {
          content = String(definition.render(effectiveArgs, value));
        } catch (err) {
          isError = true;
          content = `工具渲染失败：${formatError(err)}`;
        }
      } else {
        content = safeJsonStringify(value);
      }

      if (!isError && definition.presentationMeta !== undefined) {
        try {
          const meta = definition.presentationMeta(effectiveArgs, value);
          if (meta !== undefined) {
            presentationMeta = meta;
          }
        } catch (metaErr) {
          dispatchCtx.logger.warn(
            `tool "${metadata.name}" presentationMeta failed: ${formatError(metaErr)}`,
          );
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // Stage 5: tools/post-execute pipeline
  // -------------------------------------------------------------------------
  let postState: ToolPostExecState = {
    tool: metadata,
    args: effectiveArgs,
    exec: callExec,
    content,
    isError,
    ...(value !== undefined ? { value } : {}),
    ...(presentationMeta !== undefined ? { presentationMeta } : {}),
    ...(attachedImages.length > 0 ? { images: Object.freeze([...attachedImages]) } : {}),
  };

  try {
    postState = await runHookPipeline(dispatchCtx, 'tools/post-execute', postState);
  } catch (err) {
    dispatchCtx.logger.error(err);
  }

  const finalContent =
    call.name !== 'vfs_read' && postState.content.length > DEFAULT_MAX_TOOL_RESULT_CHARS
      ? truncateOversizedToolResult(postState.content)
      : postState.content;
  const finalIsError = postState.isError;
  const finalPresentationMeta = postState.presentationMeta;
  const finalImages =
    postState.images !== undefined && postState.images.length > 0
      ? postState.images
      : attachedImages.length > 0
        ? Object.freeze([...attachedImages])
        : undefined;

  // -------------------------------------------------------------------------
  // Stage 6: tools/result emission
  // -------------------------------------------------------------------------
  emitToolResult(
    dispatchCtx,
    exec,
    call,
    mode,
    finalIsError,
    startedAt,
    finalContent,
    finalPresentationMeta,
  );

  return buildResult(call, finalContent, finalIsError, finalPresentationMeta, finalImages);
}

type InvokeOutcome =
  | { readonly ok: true; readonly value: Json }
  | { readonly ok: false; readonly errorContent: string };

async function invokeWithTimeout(
  definition: ToolDefinition<Json, Json>,
  metadata: ToolMetadata,
  args: Json,
  exec: ToolExecContext,
): Promise<InvokeOutcome> {
  if (exec.signal.aborted) {
    return {
      ok: false,
      errorContent: `工具执行已中断：${formatError(createAbortError(exec.signal.reason, metadata.name))}`,
    };
  }

  const timeoutMs = metadata.timeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;
  const timeoutController = new AbortController();
  const combinedSignal = AbortSignal.any([exec.signal, timeoutController.signal]);

  const scopedExec: ToolExecContext = {
    entityId: exec.entityId,
    loopId: exec.loopId,
    loopKind: exec.loopKind,
    turnId: exec.turnId,
    callId: exec.callId,
    trigger: exec.trigger,
    ...(exec.absorbedTriggers !== undefined ? { absorbedTriggers: exec.absorbedTriggers } : {}),
    stamp: exec.stamp,
    signal: combinedSignal,
    memory: exec.memory,
    concludeTurn(options) {
      exec.concludeTurn(options);
    },
    deferContext(note) {
      exec.deferContext(note);
    },
    recordExternalSpeech(entry) {
      exec.recordExternalSpeech(entry);
    },
    ...(exec.attachImages !== undefined
      ? {
          attachImages(images: readonly LlmImagePart[]) {
            exec.attachImages?.(images);
          },
        }
      : {}),
  };

  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onExternalAbort: (() => void) | undefined;

  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      const err = new Error(`工具执行超时（${timeoutMs}ms）：${metadata.name}`);
      timeoutController.abort(err);
      reject(err);
    }, timeoutMs);
  });
  timeoutPromise.catch(() => {});

  const abortPromise = new Promise<never>((_resolve, reject) => {
    onExternalAbort = () => {
      reject(createAbortError(exec.signal.reason, metadata.name));
    };
    exec.signal.addEventListener('abort', onExternalAbort, { once: true });
  });
  abortPromise.catch(() => {});

  const execPromise = Promise.resolve().then(() => definition.execute(args, scopedExec));
  execPromise.catch(() => {});

  try {
    const rawValue = await Promise.race([execPromise, timeoutPromise, abortPromise]);
    return { ok: true, value: rawValue };
  } catch (err) {
    if (timedOut) {
      return { ok: false, errorContent: `工具执行超时（${timeoutMs}ms）：${metadata.name}` };
    }
    if (exec.signal.aborted) {
      return { ok: false, errorContent: `工具执行已中断：${formatError(err)}` };
    }
    return { ok: false, errorContent: `工具执行失败：${formatError(err)}` };
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    if (onExternalAbort !== undefined) {
      exec.signal.removeEventListener('abort', onExternalAbort);
    }
  }
}

/**
 * Batch scheduler for multiple ToolCalls returned in a single LLM step:
 *   - Consecutive calls resolving to `mode === 'read'` run concurrently via `Promise.all`
 *     and preserve their exact original order.
 *   - Calls with `mode === 'write' | 'background'` (or omitted / unknown) run strictly serially.
 *   - If an earlier call invokes `exec.concludeTurn({ silent: true })` or `exec.signal.aborted`
 *     becomes true, remaining unstarted calls in the batch are skipped without invoking
 *     `execute()` and return an interrupted `ToolExecutionResult` (keeping 1:1 callId correspondence).
 *     Non-silent `exec.concludeTurn()` lets sibling calls in the same batch finish before ending the turn.
 */
export async function executeToolBatch(
  resolver: ToolPipelineResolver,
  dispatchCtx: Context,
  calls: readonly ToolCall[],
  execFactory: (call: ToolCall) => ToolExecContext,
  options?: ToolBatchExecutionOptions,
): Promise<readonly ToolExecutionResult[]> {
  if (calls.length === 0) return [];

  const results: ToolExecutionResult[] = [];
  let turnConcluded = false;

  const wrapExec = (rawExec: ToolExecContext): ToolExecContext => ({
    entityId: rawExec.entityId,
    loopId: rawExec.loopId,
    loopKind: rawExec.loopKind,
    turnId: rawExec.turnId,
    callId: rawExec.callId,
    trigger: rawExec.trigger,
    ...(rawExec.absorbedTriggers !== undefined ? { absorbedTriggers: rawExec.absorbedTriggers } : {}),
    stamp: rawExec.stamp,
    signal: rawExec.signal,
    memory: rawExec.memory,
    concludeTurn(options) {
      if (options?.silent === true) {
        turnConcluded = true;
      }
      rawExec.concludeTurn(options);
    },
    deferContext(note) {
      rawExec.deferContext(note);
    },
    recordExternalSpeech(entry) {
      rawExec.recordExternalSpeech(entry);
    },
    ...(rawExec.attachImages !== undefined
      ? {
          attachImages(images: readonly LlmImagePart[]) {
            rawExec.attachImages?.(images);
          },
        }
      : {}),
  });

  const makeSkippedResult = (
    call: ToolCall,
    exec: ToolExecContext,
    reason: 'concluded' | 'aborted',
  ): ToolExecutionResult => {
    const resolved = resolver.resolveDefinition(call.name, dispatchCtx);
    const mode: ToolMode = resolved?.metadata.mode ?? 'write';
    const content =
      reason === 'concluded'
        ? `回合已提前结束，跳过未执行的工具调用：${call.name}`
        : `工具调用已中断，跳过执行：${call.name}`;
    emitToolResult(dispatchCtx, exec, call, mode, true, performance.now(), content);
    return buildResult(call, content, true);
  };

  let index = 0;
  while (index < calls.length) {
    const call = calls[index];
    if (call === undefined) break;

    const firstExec = wrapExec(execFactory(call));
    if (turnConcluded) {
      results.push(makeSkippedResult(call, firstExec, 'concluded'));
      index += 1;
      continue;
    }
    if (firstExec.signal.aborted) {
      results.push(makeSkippedResult(call, firstExec, 'aborted'));
      index += 1;
      continue;
    }

    const firstResolved = resolver.resolveDefinition(call.name, dispatchCtx);
    const firstMode: ToolMode = firstResolved?.metadata.mode ?? 'write';

    if (firstMode === 'read') {
      // Collect maximal contiguous run of read-only calls to run concurrently.
      const run: { readonly call: ToolCall; readonly exec: ToolExecContext }[] = [
        { call, exec: firstExec },
      ];
      let nextIndex = index + 1;
      while (nextIndex < calls.length) {
        const nextCall = calls[nextIndex];
        if (nextCall === undefined) break;
        const nextResolved = resolver.resolveDefinition(nextCall.name, dispatchCtx);
        const nextMode: ToolMode = nextResolved?.metadata.mode ?? 'write';
        if (nextMode !== 'read') break;
        run.push({ call: nextCall, exec: wrapExec(execFactory(nextCall)) });
        nextIndex += 1;
      }

      const runResults = await Promise.all(
        run.map(async (item) => {
          if (item.exec.signal.aborted) {
            return makeSkippedResult(item.call, item.exec, 'aborted');
          }
          try {
            options?.onToolStart?.(item.call);
          } catch {
            /* 观测回调异常不影响工具执行 */
          }
          const res = await executeToolCall(resolver, dispatchCtx, item.call, item.exec, options);
          try {
            options?.onToolEnd?.(item.call, res);
          } catch {
            /* 观测回调异常不影响工具执行 */
          }
          return res;
        }),
      );
      results.push(...runResults);
      index = nextIndex;
    } else {
      try {
        options?.onToolStart?.(call);
      } catch {
        /* 观测回调异常不影响工具执行 */
      }
      const result = await executeToolCall(resolver, dispatchCtx, call, firstExec, options);
      try {
        options?.onToolEnd?.(call, result);
      } catch {
        /* 观测回调异常不影响工具执行 */
      }
      results.push(result);
      index += 1;
    }
  }

  return results;
}

// ---------------------------------------------------------------------------
// Standard Kernel Safety Guards Factory (for Wave 2/3 wiring)
// ---------------------------------------------------------------------------

export interface KernelSafetyGuardsOptions {
  /** Kernel admission gate checked on every tool invocation. */
  readonly gate: GateView;
  /** Returns true iff the work stamp is still current for this entity/run/config/persona. */
  readonly isCurrentStamp: (stamp: WorkStamp) => boolean;
  /** Returns true iff the entity exists and is active (not deleting / deleted). */
  readonly isEntityActive: (entityId: string) => boolean;
}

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

function extractErrorCode(err: unknown, fallback: string): string {
  if (err !== null && typeof err === 'object' && 'code' in err) {
    const code = (err as { readonly code?: unknown }).code;
    if (typeof code === 'string' && code.length > 0) {
      return code;
    }
  }
  return fallback;
}

/**
 * Build the 3 standard monotonic kernel safety guards:
 *   1. Gate admission check (`gate.assertAdmitting`)
 *   2. WorkStamp linearization check (`isCurrentStamp(exec.stamp)`)
 *   3. Entity active check (`isEntityActive(exec.entityId)`)
 */
export function createKernelSafetyGuards(
  options: KernelSafetyGuardsOptions,
): readonly ToolGuard[] {
  const gateGuard: ToolGuard = (tool) => {
    try {
      options.gate.assertAdmitting(`工具 ${tool.name}`);
      return { allow: true };
    } catch (err) {
      return {
        allow: false,
        code: extractErrorCode(err, gatePhaseToCode(options.gate.phase)),
        reason: formatError(err),
      };
    }
  };

  const stampGuard: ToolGuard = (tool, _args, exec) => {
    if (!options.isCurrentStamp(exec.stamp)) {
      return {
        allow: false,
        code: 'STALE_WORK_STAMP',
        reason: `工具 ${tool.name} 的工作戳已过期（entityId=${exec.entityId}, runEpoch=${exec.stamp.runEpoch}, controlEpoch=${exec.stamp.controlEpoch}）`,
      };
    }
    return { allow: true };
  };

  const entityActiveGuard: ToolGuard = (tool, _args, exec) => {
    if (!options.isEntityActive(exec.entityId)) {
      return {
        allow: false,
        code: 'ENTITY_UNAVAILABLE',
        reason: `实体 ${exec.entityId} 当前不可用或正在删除，拒绝执行工具 ${tool.name}`,
      };
    }
    return { allow: true };
  };

  return Object.freeze([gateGuard, stampGuard, entityActiveGuard]);
}

/** Convenience helper to register all 3 kernel safety guards and return a combined disposer. */
export function registerKernelSafetyGuards(
  tools: Pick<ToolService, 'guard'>,
  options: KernelSafetyGuardsOptions,
): () => void {
  const disposers = createKernelSafetyGuards(options).map((fn) => tools.guard(fn));
  return () => {
    for (let i = disposers.length - 1; i >= 0; i -= 1) {
      disposers[i]?.();
    }
  };
}
