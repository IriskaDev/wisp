/**
 * Shared Cordis event-pipeline dispatchers for wisp microkernel hooks.
 *
 * Why custom dispatchers instead of `ctx.serial()` / `ctx.waterfall()`?
 *   - In `@deepseek-ai/cordis@4.1.0`, `ctx.serial()` bails early on any return
 *     value other than `null`, `false`, or `undefined` — so a hook listener
 *     returning its updated `state` object would halt all subsequent plugins.
 *   - `ctx.waterfall()` expects a trailing `next()` continuation rather than
 *     linear state threading.
 *
 * Both helpers delegate listener enumeration to `ctx.events.dispatch(...)` with
 * `ctx` passed as `thisArg`, preserving Cordis's three-level `Context.filter`
 * isolation (`rootCtx` -> `entityScope.ctx` -> `loopCtx`) and registration order.
 */

import type { Context, Events } from '@deepseek-ai/cordis';
import '@wisp/plugin-api';

export type PipelineEventName = keyof Events | (string & {}) | symbol;

export interface PipelineOptions {
  /**
   * When true, listener errors are reported to `onError` (or `ctx.logger.error`)
   * and subsequent listeners still execute. Defaults to false (rethrow).
   */
  readonly containErrors?: boolean;
  /** Optional error observer invoked when `containErrors` is true. */
  readonly onError?: (err: unknown) => void;
}

function reportContainedError(
  ctx: Context,
  err: unknown,
  options: PipelineOptions | undefined,
): void {
  if (options?.onError !== undefined) {
    options.onError(err);
    return;
  }
  ctx.logger.error(err);
}

/**
 * Dispatch a state-threading pipeline event on `ctx`.
 *
 * Enumerates all matching listeners via `ctx.events.dispatch`, awaits each in
 * registration order, and threads `current = returned !== undefined ? returned : current`.
 */
export async function runPipeline<TState>(
  ctx: Context,
  eventName: PipelineEventName,
  state: TState,
  options?: PipelineOptions,
): Promise<TState> {
  let current = state;
  const listeners = ctx.events.dispatch('serial', [ctx, eventName, current]);
  for (const listener of listeners) {
    try {
      const returned: unknown = await listener(current);
      if (returned !== undefined) {
        current = returned as TState;
      }
    } catch (err: unknown) {
      if (options?.containErrors === true) {
        reportContainedError(ctx, err, options);
        continue;
      }
      throw err;
    }
  }
  return current;
}

/**
 * Dispatch a void serial lifecycle event on `ctx` (e.g. `kernel/halt`,
 * `kernel/resume`, `turn/post-commit`).
 *
 * Awaits every matching listener sequentially without bailing on return values.
 * With `containErrors: true`, one failing plugin cannot prevent downstream
 * plugins from receiving critical notifications such as `kernel/halt`.
 */
export async function runSerialVoid(
  ctx: Context,
  eventName: PipelineEventName,
  args: readonly unknown[] = [],
  options?: PipelineOptions,
): Promise<void> {
  const listeners = ctx.events.dispatch('serial', [ctx, eventName, ...args]);
  for (const listener of listeners) {
    try {
      await listener(...args);
    } catch (err: unknown) {
      if (options?.containErrors === true) {
        reportContainedError(ctx, err, options);
        continue;
      }
      throw err;
    }
  }
}
