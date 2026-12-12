/**
 * Three-level Cordis context hierarchy, per-entity multi-loop coordinator, and
 * `EntityScopeManager` (`ctx.entities`).
 *
 * Hierarchy:
 *   rootCtx                               (global: matches all entities & loops)
 *    └── entityScope.ctx  [entityId]      (entity: matches root + this entity + its loops, NEVER another entity)
 *         ├── loopCtx('main')             (loop:   matches root + this entity + ONLY this loopId)
 *         └── loopCtx('<custom>')         (loop:   matches root + this entity + ONLY this loopId)
 *
 * Lifecycle guarantees:
 *   - Every entity scope and every loop owns a dedicated Cordis `Fiber` so
 *     disposal tears down all listeners and effects registered on that scope.
 *   - `onAttach(listener)` immediately backfills currently attached entities,
 *     fires for future entities, and isolates each `(plugin, entity)` binding
 *     in a child fiber of the calling plugin so EITHER plugin unload OR
 *     `scope.dispose()` cleans up its listeners, returned disposers, and
 *     custom loops with zero residual leaks.
 *   - `scope.dispose()` cascades in strict reverse registration order (LIFO)
 *     across custom loops -> main loop -> attach bindings -> entity fiber.
 */

import { Context, Service, type Fiber } from '@deepseek-ai/cordis';
import type {
  EntityAttachListener,
  EntityConfigView,
  EntityLoops,
  EntityScope,
  EntityService,
  LoopHandle,
  LoopKind,
  LoopSpec,
  MemoryHandleView,
  PersonaSnapshot,
  TriggerInput,
  TurnOutcome,
} from '@wisp/plugin-api';

import { WispError } from '../kernel/errors.js';
import { unwrapCordisContext } from './cordis-host.js';

// ---------------------------------------------------------------------------
// Three-level Cordis Context Scope Symbols & Filter Helpers
// ---------------------------------------------------------------------------

export const SCOPE_ENTITY_ID: unique symbol = Symbol.for(
  'wisp.scope.entityId',
) as never;
export const SCOPE_LOOP_ID: unique symbol = Symbol.for(
  'wisp.scope.loopId',
) as never;
export const SCOPE_LOOP_KIND: unique symbol = Symbol.for(
  'wisp.scope.loopKind',
) as never;

export function getContextEntityId(ctx: Context): string | undefined {
  const raw = (ctx as unknown as Record<symbol, unknown>)[SCOPE_ENTITY_ID];
  return typeof raw === 'string' ? raw : undefined;
}

export function getContextLoopId(ctx: Context): string | undefined {
  const raw = (ctx as unknown as Record<symbol, unknown>)[SCOPE_LOOP_ID];
  return typeof raw === 'string' ? raw : undefined;
}

export function getContextLoopKind(ctx: Context): LoopKind | undefined {
  const raw = (ctx as unknown as Record<symbol, unknown>)[SCOPE_LOOP_KIND];
  return typeof raw === 'string' ? (raw as LoopKind) : undefined;
}

/**
 * Cordis `[Context.filter]` for an entity-level context.
 *
 * In Cordis `EventsService._resolve`, `thisArg[Context.filter](hook.ctx)` runs
 * with `thisArg` = dispatching context and `target` = listener context:
 *   - Global listeners (`targetEntityId === undefined`) match.
 *   - Listeners on this entity or loops under this entity (`targetEntityId === entityId`) match.
 *   - Listeners on any other entity NEVER match.
 */
export function createEntityContextFilter(
  entityId: string,
): (target: Context) => boolean {
  return (target: Context): boolean => {
    const targetEntityId = getContextEntityId(target);
    return targetEntityId === undefined || targetEntityId === entityId;
  };
}

/**
 * Cordis `[Context.filter]` for a loop-level context.
 *
 * When dispatching on `loopCtx(entityId, loopId)`:
 *   - Global listeners (`targetEntityId === undefined && targetLoopId === undefined`) match.
 *   - Entity listeners on `entityId` (`targetEntityId === entityId && targetLoopId === undefined`) match.
 *   - Loop listeners with the SAME `entityId` AND SAME `loopId` match.
 *   - Listeners on another entity or another `loopId` NEVER match.
 */
export function createLoopContextFilter(
  entityId: string,
  loopId: string,
): (target: Context) => boolean {
  return (target: Context): boolean => {
    const targetEntityId = getContextEntityId(target);
    if (targetEntityId !== undefined && targetEntityId !== entityId) {
      return false;
    }
    const targetLoopId = getContextLoopId(target);
    if (targetLoopId !== undefined && targetLoopId !== loopId) {
      return false;
    }
    return true;
  };
}

// ---------------------------------------------------------------------------
// Public Types
// ---------------------------------------------------------------------------

export interface ResolvedLoopSpec extends LoopSpec {
  readonly loopId: string;
}

export const DEFAULT_MAIN_LOOP_SPEC: ResolvedLoopSpec = Object.freeze({
  loopId: 'main',
  loopKind: 'main',
  commitMode: 'chat-turn',
  lane: 'foreground',
  defaultTaskType: 'user',
  includePersona: true,
  includeRecentChat: true,
});

/** Injectable turn executor plugged in by Wave 2 `EntityLoop`. */
export type LoopTurnExecutor = (
  scope: EntityScope,
  spec: ResolvedLoopSpec,
  loopCtx: Context,
  input: TriggerInput,
) => Promise<TurnOutcome>;

export interface AttachEntityParams {
  readonly entityId: string;
  readonly memory: MemoryHandleView;
  readonly persona: PersonaSnapshot;
  readonly config: EntityConfigView;
}

export interface EntityScopeManagerOptions {
  readonly turnExecutor?: LoopTurnExecutor;
  readonly onListenerError?: (err: unknown, entityId: string) => void;
}

type AttachDisposer = () => void | Promise<void>;

// ---------------------------------------------------------------------------
// Internal LoopHandle Implementation
// ---------------------------------------------------------------------------

class LoopHandleImpl implements LoopHandle {
  readonly loopId: string;
  readonly loopKind: LoopKind;
  readonly spec: ResolvedLoopSpec;
  readonly ctx: Context;

  readonly #fiber: Fiber;
  readonly #scopeRecord: EntityScopeRecord;
  readonly #binding: AttachBinding | null;
  #disposed = false;
  #disposePromise: Promise<void> | null = null;

  constructor(
    scopeRecord: EntityScopeRecord,
    spec: ResolvedLoopSpec,
    fiber: Fiber,
    binding: AttachBinding | null,
  ) {
    this.#scopeRecord = scopeRecord;
    this.spec = spec;
    this.loopId = spec.loopId;
    this.loopKind = spec.loopKind;
    this.#fiber = fiber;
    this.ctx = fiber.ctx;
    this.#binding = binding;

    // Ensure external Cordis fiber disposal (e.g. plugin unload) immediately
    // removes this loop entry from the entity's active loop registry.
    this.ctx.effect(() => {
      return () => {
        this.#disposed = true;
        this.#scopeRecord.removeLoopEntry(this.loopId, this);
        this.#binding?.removeLoop(this);
      };
    }, `wisp.loop(${scopeRecord.entityId}:${spec.loopId})`);
  }

  get disposed(): boolean {
    return this.#disposed;
  }

  async enqueueTrigger(input: TriggerInput): Promise<TurnOutcome> {
    if (this.#disposed || this.#scopeRecord.disposed) {
      throw new WispError(
        'ENTITY_UNAVAILABLE',
        `实体循环不可用：${this.#scopeRecord.entityId}/${this.loopId}`,
        { entityId: this.#scopeRecord.entityId, loopId: this.loopId },
      );
    }
    return await this.#scopeRecord.executeTurn(this.spec, this.ctx, input);
  }

  dispose(): Promise<void> {
    if (this.#disposePromise !== null) {
      return this.#disposePromise;
    }
    this.#disposed = true;
    this.#scopeRecord.removeLoopEntry(this.loopId, this);
    this.#binding?.removeLoop(this);

    this.#disposePromise = (async () => {
      await this.#fiber.dispose();
    })();
    return this.#disposePromise;
  }
}

// ---------------------------------------------------------------------------
// Internal Attach Subscription & Per-(Plugin, Entity) Binding
// ---------------------------------------------------------------------------

interface AttachSubscription {
  readonly callerCtx: Context;
  readonly listener: EntityAttachListener;
  readonly bindings: Set<AttachBinding>;
  disposed: boolean;
  dispose(): Promise<void>;
}

class AttachBinding {
  readonly #subscription: AttachSubscription;
  readonly #scopeRecord: EntityScopeRecord;
  readonly #bindingFiber: Fiber;
  readonly #reportError: (err: unknown, entityId: string) => void;
  readonly #loops = new Set<LoopHandleImpl>();

  #userDisposer: AttachDisposer | null = null;
  #pendingInit: Promise<void> | null = null;
  #disposed = false;
  #disposePromise: Promise<void> | null = null;

  constructor(
    subscription: AttachSubscription,
    scopeRecord: EntityScopeRecord,
    reportError: (err: unknown, entityId: string) => void,
  ) {
    this.#subscription = subscription;
    this.#scopeRecord = scopeRecord;
    this.#reportError = reportError;

    const scopedBase = subscription.callerCtx.extend({
      [SCOPE_ENTITY_ID]: scopeRecord.entityId,
      [SCOPE_LOOP_ID]: undefined,
      [SCOPE_LOOP_KIND]: undefined,
      [Context.filter]: createEntityContextFilter(scopeRecord.entityId),
    });
    this.#bindingFiber = scopedBase.plugin({
      name: `wisp:attach:${scopeRecord.entityId}`,
      apply: () => {},
    });
  }

  get disposed(): boolean {
    return this.#disposed;
  }

  addLoop(handle: LoopHandleImpl): void {
    this.#loops.add(handle);
  }

  removeLoop(handle: LoopHandleImpl): void {
    this.#loops.delete(handle);
  }

  /** Start the listener and return a promise if the listener is async. */
  start(): Promise<void> | null {
    const scopedView = this.#scopeRecord.createScopedView(
      this.#bindingFiber.ctx,
      this,
    );

    let result: ReturnType<EntityAttachListener>;
    try {
      result = this.#subscription.listener(scopedView);
    } catch (err: unknown) {
      this.#reportError(err, this.#scopeRecord.entityId);
      return null;
    }

    if (typeof result === 'function') {
      if (this.#disposed) {
        this.#invokeDisposerSafely(result);
      } else {
        this.#userDisposer = result;
      }
      return null;
    }

    if (result !== undefined && result !== null && typeof result.then === 'function') {
      const pending = Promise.resolve(result).then(
        async (maybeDisposer) => {
          if (typeof maybeDisposer !== 'function') return;
          if (this.#disposed) {
            await this.#invokeDisposerSafely(maybeDisposer);
          } else {
            this.#userDisposer = maybeDisposer;
          }
        },
        (err: unknown) => {
          this.#reportError(err, this.#scopeRecord.entityId);
        },
      );
      this.#pendingInit = pending;
      return pending;
    }

    return null;
  }

  async #invokeDisposerSafely(disposer: AttachDisposer): Promise<void> {
    try {
      await disposer();
    } catch (err: unknown) {
      this.#reportError(err, this.#scopeRecord.entityId);
    }
  }

  dispose(): Promise<void> {
    if (this.#disposePromise !== null) {
      return this.#disposePromise;
    }
    this.#disposed = true;
    this.#subscription.bindings.delete(this);
    this.#scopeRecord.removeBinding(this);

    this.#disposePromise = (async () => {
      if (this.#pendingInit !== null) {
        try {
          await this.#pendingInit;
        } catch {
          /* already reported in start() */
        }
      }

      const loops = [...this.#loops].reverse();
      this.#loops.clear();
      for (const loop of loops) {
        try {
          await loop.dispose();
        } catch (err: unknown) {
          this.#reportError(err, this.#scopeRecord.entityId);
        }
      }

      const disposer = this.#userDisposer;
      this.#userDisposer = null;
      if (disposer !== null) {
        await this.#invokeDisposerSafely(disposer);
      }

      try {
        await this.#bindingFiber.dispose();
      } catch (err: unknown) {
        this.#reportError(err, this.#scopeRecord.entityId);
      }
    })();

    return this.#disposePromise;
  }
}

// ---------------------------------------------------------------------------
// Internal EntityScope Record
// ---------------------------------------------------------------------------

class EntityScopeRecord {
  readonly entityId: string;
  readonly memory: MemoryHandleView;
  readonly publicScope: EntityScope;

  /**
   * 快照是**可变**的：`entity.update` 保存成功后要原地刷新，让插件侧立刻读到
   * 新的模型参数与人格，而**不能**走 detach + attach —— 那会级联 dispose 掉
   * 全部 loop 与 `onAttach` 绑定，`@wisp/play` 的 `onEntityDetached` 会把正在
   * 进行的游戏会话直接清掉，与「保存不掉线、不丢记忆」的目标冲突。
   *
   * 对外仍以 getter 暴露（`EntityScope.config` / `EntityScope.persona` 的
   * `readonly` 签名不变），插件侧拿不到写入途径。
   */
  #persona: PersonaSnapshot;
  #config: EntityConfigView;

  readonly #entityFiber: Fiber;
  readonly #mainLoop: LoopHandleImpl;
  readonly #loops = new Map<string, LoopHandleImpl>();
  readonly #bindings = new Set<AttachBinding>();
  readonly #onDisposing: (entityId: string) => void;
  readonly #getExecutor: () => LoopTurnExecutor | null;
  readonly #reportError: (err: unknown, entityId: string) => void;

  #loopSeq = 0;
  #onceSeq = 0;
  #disposed = false;
  #disposePromise: Promise<void> | null = null;

  constructor(
    rootCtx: Context,
    params: AttachEntityParams,
    callbacks: {
      readonly onDisposing: (entityId: string) => void;
      readonly getExecutor: () => LoopTurnExecutor | null;
      readonly reportError: (err: unknown, entityId: string) => void;
    },
  ) {
    this.entityId = params.entityId;
    this.memory = params.memory;
    this.#persona = params.persona;
    this.#config = params.config;
    this.#onDisposing = callbacks.onDisposing;
    this.#getExecutor = callbacks.getExecutor;
    this.#reportError = callbacks.reportError;

    const entityBase = rootCtx.extend({
      [SCOPE_ENTITY_ID]: this.entityId,
      [SCOPE_LOOP_ID]: undefined,
      [SCOPE_LOOP_KIND]: undefined,
      [Context.filter]: createEntityContextFilter(this.entityId),
    });
    this.#entityFiber = entityBase.plugin({
      name: `wisp:entity:${this.entityId}`,
      apply: () => {},
    });

    this.#mainLoop = this.registerLoop(
      DEFAULT_MAIN_LOOP_SPEC,
      this.#entityFiber.ctx,
      null,
    );

    this.publicScope = this.createScopedView(this.#entityFiber.ctx, null);
  }

  get persona(): PersonaSnapshot {
    return this.#persona;
  }

  get config(): EntityConfigView {
    return this.#config;
  }

  /**
   * 原地替换快照。仅由 `EntityScopeManager.updateEntitySnapshot` 调用。
   *
   * 不触发任何 dispose 链：loop、`onAttach` 绑定、Cordis fiber 全部保持原样，
   * 下一轮回合从 `scope.config` / `scope.persona` 读到新值即完成热生效。
   */
  replaceSnapshot(snapshot: {
    readonly config: EntityConfigView;
    readonly persona: PersonaSnapshot;
  }): void {
    this.#config = snapshot.config;
    this.#persona = snapshot.persona;
  }

  get disposed(): boolean {
    return this.#disposed;
  }

  get ctx(): Context {
    return this.#entityFiber.ctx;
  }

  get mainLoop(): LoopHandleImpl {
    return this.#mainLoop;
  }

  addBinding(binding: AttachBinding): void {
    this.#bindings.add(binding);
  }

  removeBinding(binding: AttachBinding): void {
    this.#bindings.delete(binding);
  }

  removeLoopEntry(loopId: string, expected: LoopHandleImpl): void {
    if (this.#loops.get(loopId) === expected) {
      this.#loops.delete(loopId);
    }
  }

  listLoops(): readonly LoopHandle[] {
    return [...this.#loops.values()];
  }

  getLoop(loopId: string): LoopHandle | undefined {
    return this.#loops.get(loopId);
  }

  createScopedView(
    boundCtx: Context,
    binding: AttachBinding | null,
  ): EntityScope {
    const loops: EntityLoops = {
      main: this.#mainLoop,
      register: (spec: LoopSpec): LoopHandle =>
        this.registerLoop(spec, boundCtx, binding),
      runOnce: (spec: LoopSpec, input: TriggerInput): Promise<TurnOutcome> =>
        this.runOnceLoop(spec, boundCtx, input),
      list: (): readonly LoopHandle[] => this.listLoops(),
      get: (loopId: string): LoopHandle | undefined => this.getLoop(loopId),
    };

    // getter 而非值捕获：`replaceSnapshot()` 之后，所有已分发出去的
    // `EntityScope` 视图都要立刻读到新快照（插件可能长期持有它）。
    //
    // ⚠️ 必须显式捕获 `record`：getter 里的 `this` 指向**返回的这个对象字面量**
    // 而不是 `EntityScopeRecord`，写 `this.persona` 会自我递归到爆栈。
    const record = this;
    return {
      entityId: this.entityId,
      ctx: boundCtx,
      memory: this.memory,
      get persona(): PersonaSnapshot {
        return record.persona;
      },
      get config(): EntityConfigView {
        return record.config;
      },
      loops,
      enqueueTrigger: (input: TriggerInput): Promise<TurnOutcome> =>
        this.#mainLoop.enqueueTrigger(input),
      dispose: (): Promise<void> => this.dispose(),
    };
  }

  registerLoop(
    spec: LoopSpec,
    parentCtx: Context,
    binding: AttachBinding | null,
  ): LoopHandleImpl {
    if (this.#disposed || binding?.disposed === true) {
      throw new WispError(
        'ENTITY_UNAVAILABLE',
        `实体作用域或插件绑定已销毁，无法注册循环：${this.entityId}`,
        { entityId: this.entityId },
      );
    }

    const loopId = this.#resolvePersistentLoopId(spec);
    const resolvedSpec: ResolvedLoopSpec = { ...spec, loopId };
    const loopFiber = this.#createLoopFiber(parentCtx, resolvedSpec);
    const handle = new LoopHandleImpl(this, resolvedSpec, loopFiber, binding);
    this.#loops.set(loopId, handle);
    binding?.addLoop(handle);
    return handle;
  }

  async runOnceLoop(
    spec: LoopSpec,
    parentCtx: Context,
    input: TriggerInput,
  ): Promise<TurnOutcome> {
    if (this.#disposed || parentCtx.fiber.uid === null) {
      throw new WispError(
        'ENTITY_UNAVAILABLE',
        `实体作用域或插件绑定已销毁，无法执行临时循环：${this.entityId}`,
        { entityId: this.entityId },
      );
    }

    const loopId = this.#resolveTempLoopId(spec);
    const resolvedSpec: ResolvedLoopSpec = { ...spec, loopId };
    const tempFiber = this.#createLoopFiber(parentCtx, resolvedSpec);
    try {
      return await this.executeTurn(resolvedSpec, tempFiber.ctx, input);
    } finally {
      await tempFiber.dispose();
    }
  }

  async executeTurn(
    spec: ResolvedLoopSpec,
    loopCtx: Context,
    input: TriggerInput,
  ): Promise<TurnOutcome> {
    const executor = this.#getExecutor();
    if (executor === null) {
      throw new WispError(
        'KERNEL_NOT_READY',
        `尚未注册 LoopTurnExecutor，无法执行实体循环：${this.entityId}/${spec.loopId}`,
        { entityId: this.entityId, loopId: spec.loopId },
      );
    }
    return await executor(this.publicScope, spec, loopCtx, input);
  }

  dispose(): Promise<void> {
    if (this.#disposePromise !== null) {
      return this.#disposePromise;
    }
    this.#disposed = true;
    this.#onDisposing(this.entityId);

    this.#disposePromise = (async () => {
      // 1. Dispose all active loops in strict reverse registration order (custom loops -> main).
      const loopsReversed = [...this.#loops.values()].reverse();
      for (const loop of loopsReversed) {
        try {
          await loop.dispose();
        } catch (err: unknown) {
          this.#reportError(err, this.entityId);
        }
      }

      // 2. Dispose all per-entity onAttach bindings in strict reverse order.
      const bindingsReversed = [...this.#bindings].reverse();
      for (const binding of bindingsReversed) {
        try {
          await binding.dispose();
        } catch (err: unknown) {
          this.#reportError(err, this.entityId);
        }
      }

      // 3. Dispose the entity fiber itself (cleans any remaining entity-scoped listeners/effects).
      try {
        await this.#entityFiber.dispose();
      } catch (err: unknown) {
        this.#reportError(err, this.entityId);
      }
    })();

    return this.#disposePromise;
  }

  #resolvePersistentLoopId(spec: LoopSpec): string {
    if (spec.loopId !== undefined) {
      const trimmed = spec.loopId.trim();
      if (trimmed === '' || trimmed !== spec.loopId) {
        throw new WispError(
          'INVALID_PARAMS',
          `loopId 非法：${JSON.stringify(spec.loopId)}`,
          { entityId: this.entityId, loopId: spec.loopId },
        );
      }
      if (this.#loops.has(trimmed)) {
        throw new WispError(
          'INVALID_PARAMS',
          `实体 ${this.entityId} 已存在同名循环：${trimmed}`,
          { entityId: this.entityId, loopId: trimmed },
        );
      }
      return trimmed;
    }

    let candidate: string;
    do {
      this.#loopSeq += 1;
      candidate = `${spec.loopKind}-${this.#loopSeq}`;
    } while (this.#loops.has(candidate));
    return candidate;
  }

  #resolveTempLoopId(spec: LoopSpec): string {
    if (spec.loopId !== undefined) {
      const trimmed = spec.loopId.trim();
      if (trimmed === '' || trimmed !== spec.loopId) {
        throw new WispError(
          'INVALID_PARAMS',
          `临时循环 loopId 非法：${JSON.stringify(spec.loopId)}`,
          { entityId: this.entityId, loopId: spec.loopId },
        );
      }
      return trimmed;
    }
    this.#onceSeq += 1;
    return `${spec.loopKind}:once:${this.#onceSeq}`;
  }

  #createLoopFiber(parentCtx: Context, spec: ResolvedLoopSpec): Fiber {
    const loopBase = parentCtx.extend({
      [SCOPE_ENTITY_ID]: this.entityId,
      [SCOPE_LOOP_ID]: spec.loopId,
      [SCOPE_LOOP_KIND]: spec.loopKind,
      [Context.filter]: createLoopContextFilter(this.entityId, spec.loopId),
    });
    return loopBase.plugin({
      name: `wisp:loop:${this.entityId}:${spec.loopId}`,
      apply: () => {},
    });
  }
}

// ---------------------------------------------------------------------------
// EntityScopeManager (implements EntityService)
// ---------------------------------------------------------------------------

export class EntityScopeManager implements EntityService {
  readonly #rootCtx: Context;
  readonly #scopes = new Map<string, EntityScopeRecord>();
  readonly #attachSubscriptions = new Set<AttachSubscription>();
  readonly #onListenerError: ((err: unknown, entityId: string) => void) | undefined;
  #turnExecutor: LoopTurnExecutor | null;

  constructor(rootCtx: Context, options: EntityScopeManagerOptions = {}) {
    this.#rootCtx = rootCtx;
    this.#turnExecutor = options.turnExecutor ?? null;
    this.#onListenerError = options.onListenerError;
  }

  /** Inject or replace the loop turn executor (e.g. Wave 2 `EntityLoop`). */
  setTurnExecutor(executor: LoopTurnExecutor): void {
    this.#turnExecutor = executor;
  }

  /**
   * Attach a newly active entity, initializing its `EntityScope`, default
   * `'main'` loop, and firing all currently registered `onAttach` listeners.
   */
  async attachEntity(params: AttachEntityParams): Promise<EntityScope> {
    const entityId = params.entityId.trim();
    if (entityId === '' || entityId !== params.entityId) {
      throw new WispError(
        'INVALID_PARAMS',
        `entityId 非法：${JSON.stringify(params.entityId)}`,
        { entityId: params.entityId },
      );
    }
    if (this.#scopes.has(entityId)) {
      throw new WispError(
        'ENTITY_ID_CONFLICT',
        `实体作用域已挂载：${entityId}`,
        { entityId },
      );
    }

    const record = new EntityScopeRecord(this.#rootCtx, params, {
      onDisposing: (id) => {
        if (this.#scopes.get(id) === record) {
          this.#scopes.delete(id);
        }
      },
      getExecutor: () => this.#turnExecutor,
      reportError: (err, id) => this.#reportError(err, id),
    });
    this.#scopes.set(entityId, record);

    const pendingInits: Promise<void>[] = [];
    for (const subscription of [...this.#attachSubscriptions]) {
      if (subscription.disposed || record.disposed) continue;
      const pending = this.#bindSubscription(subscription, record);
      if (pending !== null) {
        pendingInits.push(pending);
      }
    }
    if (pendingInits.length > 0) {
      await Promise.all(pendingInits);
    }

    return record.publicScope;
  }

  /**
   * Detach an entity by disposing its `EntityScope` (cascading in reverse
   * order through loops, per-entity disposers, and child Cordis fibers) and
   * removing it from the active registry. Idempotent if not attached.
   */
  async detachEntity(entityId: string): Promise<void> {
    const record = this.#scopes.get(entityId);
    if (record === undefined) return;
    this.#scopes.delete(entityId);
    await record.dispose();
  }

  list(): readonly EntityScope[] {
    return [...this.#scopes.values()].map((record) => record.publicScope);
  }

  get(entityId: string): EntityScope | undefined {
    return this.#scopes.get(entityId)?.publicScope;
  }

  /**
   * 原地刷新某实体的配置 / 人格快照（`entity.update` 热生效路径）。
   *
   * 与 `detachEntity` + `attachEntity` 的关键区别：**不 dispose 任何东西**。
   * 已挂载的 loop、`onAttach` 绑定与 Cordis fiber 树全部保持原样，插件手里的
   * `EntityScope` 引用依旧有效（因为 `config` / `persona` 已改为 getter）。
   *
   * 作用域不存在或已销毁时返回 `false`，由调用方决定是否视为异常 ——
   * 实体未挂载插件作用域是合法状态（`#ensureEntityScope` 只在需要时挂载）。
   */
  updateEntitySnapshot(
    entityId: string,
    snapshot: { readonly config: EntityConfigView; readonly persona: PersonaSnapshot },
  ): boolean {
    const record = this.#scopes.get(entityId);
    if (record === undefined || record.disposed) return false;
    record.replaceSnapshot(snapshot);
    return true;
  }

  /**
   * Subscribe to entity attachment.
   *
   * Immediately invokes `listener` for all currently attached entities AND
   * every future entity. Cleanup is tied to both `callerCtx.effect(...)` (when
   * invoked via a Cordis context/plugin) and each entity's `scope.dispose()`.
   */
  onAttach(listener: EntityAttachListener, callerCtx?: Context): () => void {
    const effectiveCtx = callerCtx ?? this.#rootCtx;
    const bindings = new Set<AttachBinding>();

    const subscription: AttachSubscription = {
      callerCtx: effectiveCtx,
      listener,
      bindings,
      disposed: false,
      dispose: async (): Promise<void> => {
        if (subscription.disposed) return;
        subscription.disposed = true;
        this.#attachSubscriptions.delete(subscription);
        const activeBindings = [...bindings].reverse();
        for (const binding of activeBindings) {
          await binding.dispose();
        }
      },
    };

    const disposeEffect = effectiveCtx.effect(() => {
      this.#attachSubscriptions.add(subscription);
      for (const record of [...this.#scopes.values()]) {
        if (subscription.disposed) break;
        this.#bindSubscription(subscription, record);
      }
      return () => subscription.dispose();
    }, 'ctx.entities.onAttach()');

    return (): void => {
      void disposeEffect();
    };
  }

  async enqueueTrigger(
    entityId: string,
    input: TriggerInput,
  ): Promise<TurnOutcome> {
    const record = this.#scopes.get(entityId);
    if (record === undefined || record.disposed) {
      throw new WispError('ENTITY_UNAVAILABLE', `实体不可用：${entityId}`, {
        entityId,
      });
    }
    return await record.mainLoop.enqueueTrigger(input);
  }

  /** Dispose all attached entity scopes in reverse attachment order. */
  async disposeAll(): Promise<void> {
    const records = [...this.#scopes.values()].reverse();
    this.#scopes.clear();
    for (const record of records) {
      await record.dispose();
    }
  }

  #bindSubscription(
    subscription: AttachSubscription,
    record: EntityScopeRecord,
  ): Promise<void> | null {
    if (subscription.disposed || record.disposed) return null;
    if (subscription.callerCtx.fiber.uid === null) return null;

    const binding = new AttachBinding(subscription, record, (err, id) =>
      this.#reportError(err, id),
    );
    subscription.bindings.add(binding);
    record.addBinding(binding);
    return binding.start();
  }

  #reportError(err: unknown, entityId: string): void {
    if (this.#onListenerError !== undefined) {
      this.#onListenerError(err, entityId);
      return;
    }
    this.#rootCtx.logger.error(err);
  }
}

// ---------------------------------------------------------------------------
// Cordis Service Provider for `ctx.entities`
// ---------------------------------------------------------------------------

/**
 * Cordis `Service` adapter mounted as `ctx.entities`.
 *
 * Exposes only the public `EntityService` contract (plugins cannot invoke
 * `attachEntity` / `detachEntity` / `setTurnExecutor`) while forwarding the
 * calling plugin's traced `Context` to `onAttach`.
 */
export class EntityServiceProvider extends Service implements EntityService {
  private readonly _manager: EntityScopeManager;

  constructor(ctx: Context, manager: EntityScopeManager) {
    super(ctx, 'entities');
    this._manager = manager;
  }

  list(): readonly EntityScope[] {
    return this._manager.list();
  }

  get(entityId: string): EntityScope | undefined {
    return this._manager.get(entityId);
  }

  onAttach(listener: EntityAttachListener): () => void {
    return this._manager.onAttach(listener, unwrapCordisContext(this.ctx));
  }

  enqueueTrigger(entityId: string, input: TriggerInput): Promise<TurnOutcome> {
    return this._manager.enqueueTrigger(entityId, input);
  }
}
