/**
 * L1 scoped ToolRegistryService providing `ctx.tools` (Cordis Service implementing ToolService).
 *
 * Responsibilities:
 *   - Scoped tool registration with eager restricted JSON Schema compilation and name validation
 *   - Automatic cleanup via Cordis `ctx.effect` when caller plugin/entity fibers dispose
 *   - Duplicate name collision detection within overlapping visibility scopes
 *   - `loops` visibility filtering (defaulting to `['main']` when omitted)
 *   - Dynamic `restrict(predicate)` visibility filters with auto-cleanup
 *   - Monotonic non-bypassable `guard(fn)` registration with auto-cleanup (applied across ALL loopKinds)
 *   - Delegation of batch execution to the shared 6-stage pipeline
 */

import { Context, Service, symbols } from '@deepseek-ai/cordis';
import { compileSchema } from '@wisp/plugin-api';
import type {
  Json,
  LoopKind,
  ToolCall,
  ToolDefinition,
  ToolExecContext,
  ToolExecutionResult,
  ToolGuard,
  ToolMetadata,
  ToolMode,
  ToolRestrictContext,
  ToolRestrictPredicate,
  ToolService,
} from '@wisp/plugin-api';

import {
  DEFAULT_TOOL_LOOPS,
  executeToolBatch,
  isToolVisibleInLoop,
  type ResolvedToolEntry,
  type ToolBatchExecutionOptions,
  type ToolPipelineResolver,
} from './tool-pipeline.js';

/** Safe tool name pattern: starts with ASCII letter, followed by up to 63 `[a-zA-Z0-9_.-]` chars. */
export const TOOL_NAME_PATTERN = /^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/;

type FilterFn = (this: Context, target: Context) => boolean;

interface RegisteredToolRecord extends ResolvedToolEntry {
  readonly id: number;
}

interface RegisteredRestrictRecord {
  readonly id: number;
  readonly ctx: Context;
  readonly predicate: ToolRestrictPredicate;
}

interface RegisteredGuardRecord {
  readonly id: number;
  readonly ctx: Context;
  readonly fn: ToolGuard;
}

/** Peel Cordis Service shadow wrapper(s) to recover the actual caller Context. */
export function getCallerContext(ctx: Context): Context {
  let current: Context = ctx;
  while (Object.hasOwn(current, symbols.shadow)) {
    const proto = Object.getPrototypeOf(current) as Context | null;
    if (proto === null) break;
    current = proto;
  }
  return current;
}

function getContextFilter(ctx: Context): FilterFn | undefined {
  const candidate = (ctx as unknown as Record<symbol, unknown>)[Context.filter];
  return typeof candidate === 'function' ? (candidate as FilterFn) : undefined;
}

function getFilterDepth(ctx: Context): number {
  let depth = 0;
  let current: object | null = ctx as unknown as object;
  while (current !== null) {
    if (Object.hasOwn(current, Context.filter)) {
      depth += 1;
    }
    current = Object.getPrototypeOf(current) as object | null;
  }
  return depth;
}

/**
 * Determine whether an entry registered on `registeredCtx` is visible within `queryCtx`.
 *
 * Rules:
 *   - Global registrations (no `Context.filter`, e.g. rootCtx or root plugin fiber) are visible
 *     to every context whose own filter accepts them.
 *   - Scoped registrations (e.g. `entityScope.ctx` or `loopCtx`) are ONLY visible to contexts
 *     satisfying both filters and having at least the same filter specificity (never leaking
 *     entity-scoped tools up to `rootCtx` or across to sibling entities).
 */
export function isContextVisibleTo(registeredCtx: Context, queryCtx: Context): boolean {
  if (registeredCtx === queryCtx) return true;

  const queryFilter = getContextFilter(queryCtx);
  if (queryFilter !== undefined && !queryFilter.call(queryCtx, registeredCtx)) {
    return false;
  }

  const regFilter = getContextFilter(registeredCtx);
  if (regFilter !== undefined) {
    if (queryFilter === undefined) return false;
    if (!regFilter.call(registeredCtx, queryCtx)) return false;
    if (getFilterDepth(queryCtx) < getFilterDepth(registeredCtx)) return false;
  }

  return true;
}

function buildToolMetadata(tool: ToolDefinition<Json, Json>): ToolMetadata {
  const loops: readonly LoopKind[] | 'all' =
    tool.loops === undefined
      ? DEFAULT_TOOL_LOOPS
      : tool.loops === 'all'
        ? 'all'
        : Object.freeze([...tool.loops]);
  const mode: ToolMode = tool.mode ?? 'write';

  const metadata: ToolMetadata = {
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    mode,
    loops,
    ...(tool.outputSchema !== undefined ? { outputSchema: tool.outputSchema } : {}),
    ...(tool.timeoutMs !== undefined ? { timeoutMs: tool.timeoutMs } : {}),
  };

  return Object.freeze(metadata);
}

function validateToolDefinition<TArgs, TOut>(tool: ToolDefinition<TArgs, TOut>): void {
  if (tool === null || typeof tool !== 'object') {
    throw new Error('工具定义必须是对象');
  }
  if (typeof tool.name !== 'string' || !TOOL_NAME_PATTERN.test(tool.name)) {
    throw new Error(
      `非法工具名「${String(tool.name)}」：必须匹配 ${TOOL_NAME_PATTERN.source}`,
    );
  }
  if (typeof tool.description !== 'string') {
    throw new Error(`工具「${tool.name}」的 description 必须是字符串`);
  }
  if (typeof tool.execute !== 'function') {
    throw new Error(`工具「${tool.name}」缺少 execute 函数`);
  }
  if (
    tool.mode !== undefined &&
    tool.mode !== 'read' &&
    tool.mode !== 'write' &&
    tool.mode !== 'background'
  ) {
    throw new Error(`工具「${tool.name}」的 mode 非法：${String(tool.mode)}`);
  }
  if (tool.loops !== undefined && tool.loops !== 'all') {
    if (
      !Array.isArray(tool.loops) ||
      tool.loops.some((kind) => typeof kind !== 'string' || kind.length === 0)
    ) {
      throw new Error(`工具「${tool.name}」的 loops 必须是 'all' 或非空字符串数组`);
    }
  }
  if (
    tool.timeoutMs !== undefined &&
    (typeof tool.timeoutMs !== 'number' || !Number.isFinite(tool.timeoutMs) || tool.timeoutMs <= 0)
  ) {
    throw new Error(`工具「${tool.name}」的 timeoutMs 必须是正有限数`);
  }
}

/**
 * Cordis Service providing `ctx.tools` for scoped tool registration, visibility filtering,
 * monotonic non-bypassable guards, and 6-stage pipeline execution.
 *
 * Note: Because Cordis wraps Service instances in traceable Proxies, internal state uses
 * TypeScript `private` fields (never ES `#private` fields, which fail Proxy brand checks).
 */
export class ToolRegistryService extends Service implements ToolService, ToolPipelineResolver {
  static readonly provide = 'tools';

  private _nextId = 0;
  private readonly _tools: RegisteredToolRecord[] = [];
  private readonly _restricts: RegisteredRestrictRecord[] = [];
  private readonly _guards: RegisteredGuardRecord[] = [];

  constructor(ctx: Context) {
    super(ctx, 'tools');
  }

  /**
   * Register a tool in the caller's Cordis context scope with eager JSON Schema validation
   * and automatic cleanup on caller fiber disposal.
   */
  register<TArgs = Json, TOut = Json>(tool: ToolDefinition<TArgs, TOut>): () => void {
    const callerCtx = getCallerContext(this.ctx);
    validateToolDefinition(tool);

    const compiledParams = compileSchema(tool.parameters);
    if (!compiledParams.ok) {
      throw new Error(
        `工具「${tool.name}」的 parameters Schema 无效（${compiledParams.path}）：${compiledParams.message}`,
      );
    }

    if (tool.outputSchema !== undefined) {
      const compiledOutput = compileSchema(tool.outputSchema);
      if (!compiledOutput.ok) {
        throw new Error(
          `工具「${tool.name}」的 outputSchema 无效（${compiledOutput.path}）：${compiledOutput.message}`,
        );
      }
    }

    for (const existing of this._tools) {
      if (existing.metadata.name !== tool.name) continue;
      if (
        isContextVisibleTo(existing.registeredCtx, callerCtx) ||
        isContextVisibleTo(callerCtx, existing.registeredCtx)
      ) {
        throw new Error(`工具名冲突：「${tool.name}」已在当前可见作用域内注册`);
      }
    }

    const erasedTool = tool as unknown as ToolDefinition<Json, Json>;
    const metadata = buildToolMetadata(erasedTool);
    const id = ++this._nextId;
    const record: RegisteredToolRecord = {
      id,
      definition: erasedTool,
      metadata,
      compiledParameters: compiledParams.compiled,
      registeredCtx: callerCtx,
    };

    let disposed = false;
    const remove = (): void => {
      if (disposed) return;
      disposed = true;
      const idx = this._tools.findIndex((item) => item.id === id);
      if (idx >= 0) {
        this._tools.splice(idx, 1);
      }
    };

    const disposeEffect = callerCtx.effect(() => {
      this._tools.push(record);
      return remove;
    }, `ctx.tools.register(${JSON.stringify(tool.name)})`);

    return () => {
      disposeEffect();
    };
  }

  /**
   * Register a dynamic visibility filter predicate scoped to the caller context,
   * automatically unregistered when the caller fiber disposes.
   */
  restrict(predicate: ToolRestrictPredicate): () => void {
    if (typeof predicate !== 'function') {
      throw new Error('ctx.tools.restrict() 需要传入函数');
    }
    const callerCtx = getCallerContext(this.ctx);
    const id = ++this._nextId;
    const record: RegisteredRestrictRecord = {
      id,
      ctx: callerCtx,
      predicate,
    };

    let disposed = false;
    const remove = (): void => {
      if (disposed) return;
      disposed = true;
      const idx = this._restricts.findIndex((item) => item.id === id);
      if (idx >= 0) {
        this._restricts.splice(idx, 1);
      }
    };

    const disposeEffect = callerCtx.effect(() => {
      this._restricts.push(record);
      return remove;
    }, 'ctx.tools.restrict()');

    return () => {
      disposeEffect();
    };
  }

  /**
   * Register a monotonic non-bypassable execution guard with automatic cleanup on caller
   * fiber disposal. Guards apply across ALL loopKinds unconditionally.
   */
  guard(fn: ToolGuard): () => void {
    if (typeof fn !== 'function') {
      throw new Error('ctx.tools.guard() 需要传入函数');
    }
    const callerCtx = getCallerContext(this.ctx);
    const id = ++this._nextId;
    const record: RegisteredGuardRecord = {
      id,
      ctx: callerCtx,
      fn,
    };

    let disposed = false;
    const remove = (): void => {
      if (disposed) return;
      disposed = true;
      const idx = this._guards.findIndex((item) => item.id === id);
      if (idx >= 0) {
        this._guards.splice(idx, 1);
      }
    };

    const disposeEffect = callerCtx.effect(() => {
      this._guards.push(record);
      return remove;
    }, 'ctx.tools.guard()');

    return () => {
      disposeEffect();
    };
  }

  /**
   * List all tools visible for the given entity scope, loopId/loopKind, and trigger,
   * sorted stably by tool name.
   */
  async listVisible(restrictCtx: ToolRestrictContext): Promise<readonly ToolMetadata[]> {
    const queryCtx = this._resolveQueryContext(restrictCtx);

    const candidates = this._tools.filter(
      (entry) =>
        isContextVisibleTo(entry.registeredCtx, queryCtx) &&
        isToolVisibleInLoop(entry.metadata.loops, restrictCtx.loopKind),
    );

    const predicates = this._restricts
      .filter((entry) => isContextVisibleTo(entry.ctx, queryCtx))
      .map((entry) => entry.predicate);

    const visible: ToolMetadata[] = [];
    for (const candidate of candidates) {
      let allowed = true;
      for (const predicate of predicates) {
        try {
          const ok = await predicate(candidate.metadata, restrictCtx);
          if (!ok) {
            allowed = false;
            break;
          }
        } catch (err) {
          queryCtx.logger.warn(
            `tool restrict predicate failed for "${candidate.metadata.name}": ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
          allowed = false;
          break;
        }
      }
      if (allowed) {
        visible.push(candidate.metadata);
      }
    }

    visible.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return visible;
  }

  /** Look up tool metadata by name visible to `scopeCtx` (defaults to caller context). */
  get(name: string, scopeCtx?: Context): ToolMetadata | undefined {
    return this.resolveDefinition(name, scopeCtx)?.metadata;
  }

  /** Internal lookup returning full definition + compiled schema visible to `scopeCtx`. */
  resolveDefinition(name: string, scopeCtx?: Context): ResolvedToolEntry | undefined {
    const targetCtx = scopeCtx !== undefined ? getCallerContext(scopeCtx) : getCallerContext(this.ctx);
    for (const entry of this._tools) {
      if (entry.metadata.name !== name) continue;
      if (isContextVisibleTo(entry.registeredCtx, targetCtx)) {
        return entry;
      }
    }
    return undefined;
  }

  /** Internal snapshot of all monotonic guards applicable to `scopeCtx` in registration order. */
  getGuards(scopeCtx?: Context): readonly ToolGuard[] {
    const targetCtx = scopeCtx !== undefined ? getCallerContext(scopeCtx) : getCallerContext(this.ctx);
    return this._guards
      .filter((entry) => isContextVisibleTo(entry.ctx, targetCtx))
      .map((entry) => entry.fn);
  }

  /** Internal snapshot of all dynamic `restrict()` predicates applicable to `scopeCtx`. */
  getRestrictPredicates(scopeCtx?: Context): readonly ToolRestrictPredicate[] {
    const targetCtx = scopeCtx !== undefined ? getCallerContext(scopeCtx) : getCallerContext(this.ctx);
    return this._restricts
      .filter((entry) => isContextVisibleTo(entry.ctx, targetCtx))
      .map((entry) => entry.predicate);
  }

  /** Execute a batch of tool calls through the shared 6-stage pipeline. */
  executeBatch(
    calls: readonly ToolCall[],
    execFactory: (call: ToolCall) => ToolExecContext,
    scopeCtx?: Context,
    options?: ToolBatchExecutionOptions,
  ): Promise<readonly ToolExecutionResult[]> {
    const dispatchCtx =
      scopeCtx !== undefined ? getCallerContext(scopeCtx) : getCallerContext(this.ctx);
    return executeToolBatch(this, dispatchCtx, calls, execFactory, options);
  }

  private _resolveQueryContext(restrictCtx: ToolRestrictContext): Context {
    const scopeCtx = getCallerContext(restrictCtx.scope.ctx);
    const callerCtx = getCallerContext(this.ctx);

    // Prefer a more specific child context (e.g. temporary runOnce loopCtx) when called directly on it.
    if (
      callerCtx !== scopeCtx &&
      getFilterDepth(callerCtx) > getFilterDepth(scopeCtx) &&
      isContextVisibleTo(scopeCtx, callerCtx)
    ) {
      return callerCtx;
    }

    const loopHandle = restrictCtx.scope.loops?.get?.(restrictCtx.loopId);
    if (loopHandle !== undefined && Context.is(loopHandle.ctx)) {
      return getCallerContext(loopHandle.ctx);
    }

    return scopeCtx;
  }
}
