/**
 * Control-plane RPC bridge for Cordis plugins (`ctx.control`).
 *
 * Responsibilities:
 *   - Implements `@wisp/plugin-api` `ControlService` via a Cordis `Service`
 *     subclass so every `ctx.control.register(...)` call automatically tracks
 *     the calling plugin's Cordis `Context` fiber (`ctx.effect`).
 *   - Rejects duplicate method registration with a deterministic `WispError`.
 *   - Returns an idempotent disposer that unregisters immediately and detaches
 *     its fiber effect; plugin unload automatically unregisters all RPC methods
 *     so subsequent dispatches throw `WispError('METHOD_NOT_FOUND', ...)`.
 *   - Bridges cleanly to an external registrar (such as `ControlApi` in Wave 3)
 *     while also providing local `dispatch()` for direct/test invocation.
 */

import { Context, Service } from '@deepseek-ai/cordis';
import type { ControlRpcHandler, ControlService } from '@wisp/plugin-api';

import { WispError } from '../kernel/errors.js';
import { unwrapCordisContext } from './cordis-host.js';

export interface ControlBridgeTarget {
  register(
    method: string,
    handler: (params: Record<string, unknown>) => Promise<unknown>,
  ): void;
  unregister?(method: string): void;
  notify?(method: string, params: unknown): void;
}

export interface ControlBridgeNotification {
  readonly method: string;
  readonly params: unknown;
}

function normalizeMethodName(method: string): string {
  const trimmed = method.trim();
  if (trimmed === '' || trimmed !== method) {
    throw new WispError('INVALID_PARAMS', `控制面方法名非法：${JSON.stringify(method)}`, {
      method,
    });
  }
  return method;
}

function wrapAsyncHandler(
  handler: ControlRpcHandler,
): (params: Record<string, unknown>) => Promise<unknown> {
  return (params: Record<string, unknown>): Promise<unknown> =>
    Promise.resolve().then(() => handler(params));
}

export class ControlBridge {
  readonly #handlers = new Map<string, ControlRpcHandler>();
  readonly #notificationListeners = new Set<
    (notification: ControlBridgeNotification) => void
  >();
  #target: ControlBridgeTarget | null;

  constructor(target?: ControlBridgeTarget) {
    this.#target = target ?? null;
  }

  /**
   * Attach or replace the backing control registrar (e.g. `ControlApi`).
   * Existing registered handlers are synchronized onto the new target.
   */
  setTarget(target: ControlBridgeTarget | null): void {
    const prev = this.#target;
    if (prev === target) return;
    if (prev?.unregister !== undefined) {
      for (const method of this.#handlers.keys()) {
        prev.unregister(method);
      }
    }
    this.#target = target;
    if (target !== null) {
      for (const [method, handler] of this.#handlers.entries()) {
        target.register(method, wrapAsyncHandler(handler));
      }
    }
  }

  /**
   * Register a control RPC handler.
   *
   * Rejects duplicate method names. When `callerCtx` is provided, registration
   * is bound to `callerCtx.effect(...)` so plugin unload removes the method
   * automatically. The returned disposer is idempotent.
   */
  register(
    method: string,
    handler: ControlRpcHandler,
    callerCtx?: Context,
  ): () => void {
    const normalized = normalizeMethodName(method);
    let disposed = false;

    const unregister = (): void => {
      if (disposed) return;
      disposed = true;
      if (this.#handlers.get(normalized) === handler) {
        this.#handlers.delete(normalized);
        this.#target?.unregister?.(normalized);
      }
    };

    const install = (): void => {
      if (this.#handlers.has(normalized)) {
        throw new WispError(
          'CONTROL_METHOD_CONFLICT',
          `控制面方法已注册：${normalized}`,
          { method: normalized },
        );
      }
      this.#handlers.set(normalized, handler);
      this.#target?.register(normalized, wrapAsyncHandler(handler));
    };

    if (callerCtx === undefined) {
      install();
      return unregister;
    }

    const disposeEffect = callerCtx.effect(() => {
      install();
      return () => {
        unregister();
      };
    }, `ctx.control.register(${JSON.stringify(normalized)})`);

    return (): void => {
      unregister();
      void disposeEffect();
    };
  }

  has(method: string): boolean {
    return this.#handlers.has(method);
  }

  listMethods(): readonly string[] {
    return [...this.#handlers.keys()];
  }

  /**
   * Dispatch a registered control RPC method locally.
   * Throws `WispError('METHOD_NOT_FOUND', ...)` when the method is not registered.
   */
  async dispatch(
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<unknown> {
    const handler = this.#handlers.get(method);
    if (handler === undefined) {
      throw new WispError('METHOD_NOT_FOUND', `未知方法：${method}`, { method });
    }
    return await handler(params);
  }

  notify(method: string, params: unknown): void {
    this.#target?.notify?.(method, params);
    const notification: ControlBridgeNotification = { method, params };
    for (const listener of [...this.#notificationListeners]) {
      try {
        listener(notification);
      } catch {
        /* isolate individual notification subscribers */
      }
    }
  }

  subscribeNotifications(
    listener: (notification: ControlBridgeNotification) => void,
  ): () => void {
    this.#notificationListeners.add(listener);
    return () => {
      this.#notificationListeners.delete(listener);
    };
  }

  dispose(): void {
    if (this.#target?.unregister !== undefined) {
      for (const method of this.#handlers.keys()) {
        this.#target.unregister(method);
      }
    }
    this.#handlers.clear();
    this.#notificationListeners.clear();
  }
}

/**
 * Cordis `Service` adapter mounted as `ctx.control`.
 *
 * Uses standard properties (not ES `#private` fields) because Cordis wraps
 * service instances in traceable shadow proxies during method invocation.
 */
export class ControlBridgeService extends Service implements ControlService {
  private readonly _bridge: ControlBridge;

  constructor(ctx: Context, bridge: ControlBridge) {
    super(ctx, 'control');
    this._bridge = bridge;
  }

  register(method: string, handler: ControlRpcHandler): () => void {
    return this._bridge.register(method, handler, unwrapCordisContext(this.ctx));
  }

  notify(method: string, params: unknown): void {
    this._bridge.notify(method, params);
  }
}
