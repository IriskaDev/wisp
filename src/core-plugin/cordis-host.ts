/**
 * L0 Cordis microkernel host (`CordisHost`).
 *
 * Bootstraps a real `@deepseek-ai/cordis` root `Context` and mounts the core
 * L0/L1 services:
 *   - `ctx.kernel`   (`KernelService`)
 *   - `ctx.entities` (`EntityService` backed by `EntityScopeManager`)
 *   - `ctx.control`  (`ControlService` backed by `ControlBridge`)
 *   - `ctx.secrets`  (`SecretsService`)
 *   - `ctx.llm`      (`LlmService` wrapping `LlmProtocolRegistry`)
 *
 * Lifecycle dispatchers:
 *   - `dispatchHalt(reason)` / `dispatchResume()` use `runSerialVoid(..., { containErrors: true })`
 *     so a single faulty plugin cannot block critical kernel halt/resume events.
 *   - `dispose()` tears down all entities, active plugin fibers (without
 *     deadlocking on Cordis's provision-dependent release barrier), control
 *     registrations, and root provisions cleanly.
 */

import { Context, Service, symbols, type Fiber } from '@deepseek-ai/cordis';
import {
  resolveRetryPolicy,
  type AcpService,
  type KernelService,
  type LlmProtocolAdapter as PluginLlmProtocolAdapter,
  type LlmProtocolDescriptor,
  type LlmProtocolMetadata,
  type LlmProviderAdapter,
  type LlmProviderDescriptor,
  type LlmProviderRegistrationHandle,
  type LlmRouteInfo,
  type LlmService,
  type SecretsService,
} from '@wisp/plugin-api';

import { WispError } from '../kernel/errors.js';
import {
  createDefaultProtocolRegistry,
  LlmProtocolRegistry,
  type LlmProtocolAdapter as ProviderProtocolAdapter,
} from '../provider/protocol-registry.js';
import type { LlmProviderRegistry } from '../provider/provider-registry.js';
import { AcpServiceProvider } from '../acp/manager.js';
import {
  ControlBridge,
  ControlBridgeService,
  type ControlBridgeTarget,
} from './control-bridge.js';
import {
  EntityScopeManager,
  EntityServiceProvider,
  type LoopTurnExecutor,
} from './entity-scope.js';
import { runSerialVoid } from './pipeline.js';

/**
 * Unwrap all Cordis shadow wrapper layers (`symbols.shadow`) to recover the
 * underlying caller `Context`.
 */
export function unwrapCordisContext(ctx: Context): Context {
  let current = ctx;
  while (Object.hasOwn(current, symbols.shadow)) {
    const proto = Object.getPrototypeOf(current) as Context | null;
    if (proto === null || !Context.is(proto)) {
      break;
    }
    current = proto;
  }
  return current;
}

// ---------------------------------------------------------------------------
// Secrets Service Helper
// ---------------------------------------------------------------------------

export interface NamespacedSecretStore {
  resolve(ref: string | null): string | null;
  has(ref: string | null): boolean;
}

/**
 * Create a read-only `SecretsService` backed by an optional `SecretStore`.
 * Fails closed when no store is provided or when namespace/ref inputs are empty.
 */
export function createDefaultSecretsService(
  store?: NamespacedSecretStore,
  authorize?: (namespace: string, secretRef: string) => boolean,
): SecretsService {
  const isAuthorized = (namespace: string, secretRef: string): boolean => {
    if (store === undefined) return false;
    if (namespace.trim() === '' || secretRef.trim() === '') return false;
    if (authorize !== undefined && !authorize(namespace, secretRef)) return false;
    return true;
  };

  return {
    async resolve(namespace: string, secretRef: string): Promise<string | null> {
      if (!isAuthorized(namespace, secretRef)) return null;
      return store!.resolve(secretRef);
    },
    async has(namespace: string, secretRef: string): Promise<boolean> {
      if (!isAuthorized(namespace, secretRef)) return false;
      return store!.has(secretRef);
    },
  };
}

// ---------------------------------------------------------------------------
// Bidirectional LLM Protocol Adapter Bridge & Cordis `ctx.llm` Service
// ---------------------------------------------------------------------------

function adaptPluginProtocolToProvider(
  id: string,
  adapter: PluginLlmProtocolAdapter,
): ProviderProtocolAdapter {
  return {
    id,
    buildRequest({ baseUrl, apiKey, request }) {
      const httpReq = adapter.buildRequest({
        baseUrl,
        apiKey,
        request,
      });
      return {
        url: httpReq.url,
        method: 'POST',
        headers: { ...httpReq.headers },
        body: httpReq.payload,
      };
    },
    parseStream(raw, context) {
      const parsed = adapter.parseResponse({
        status: context?.status ?? 200,
        contentType: context?.contentType ?? 'text/event-stream',
        rawPayload: raw,
      });
      if (parsed.ok) {
        return {
          text: parsed.result.text,
          toolCalls: parsed.result.toolCalls,
          stopReason: parsed.result.stopReason,
          usage: parsed.result.usage,
          // 插件自定义协议适配器同样允许携带推理片段；不在这里剥离，
          // 否则插件侧一旦支持 reasoning，就会在桥接层被静默吞掉。
          ...(typeof parsed.result.reasoning === 'string' && parsed.result.reasoning !== ''
            ? { reasoning: parsed.result.reasoning }
            : {}),
        };
      }
      return {
        text: '',
        toolCalls: [],
        stopReason: 'unknown',
        usage: null,
        errorMessage: `[${parsed.code}] ${parsed.message}`,
      };
    },
  };
}

function adaptProviderProtocolToPlugin(
  adapter: ProviderProtocolAdapter,
): PluginLlmProtocolAdapter {
  return {
    id: adapter.id,
    buildRequest({ baseUrl, apiKey, request }) {
      const httpReq = adapter.buildRequest({
        baseUrl,
        apiKey: apiKey ?? '',
        request,
      });
      return {
        url: httpReq.url,
        headers: { ...httpReq.headers },
        payload: httpReq.body,
      };
    },
    parseResponse({ rawPayload }) {
      const parsed = adapter.parseStream(rawPayload);
      if (
        parsed.errorMessage !== undefined &&
        parsed.errorMessage !== null &&
        parsed.errorMessage !== ''
      ) {
        return {
          ok: false,
          code: 'PROTOCOL_STREAM_ERROR',
          message: parsed.errorMessage,
        };
      }
      return {
        ok: true,
        result: {
          text: parsed.text,
          toolCalls: parsed.toolCalls,
          stopReason: parsed.stopReason,
          usage: parsed.usage,
          ...(typeof parsed.reasoning === 'string' && parsed.reasoning !== ''
            ? { reasoning: parsed.reasoning }
            : {}),
        },
      };
    },
  };
}

/**
 * Cordis `Service` adapter mounted as `ctx.llm`.
 *
 * Uses standard properties (not ES `#private` fields) for Cordis shadow proxy
 * compatibility, and ties `registerProtocol` / `registerProvider` disposers to
 * the caller's fiber.
 */
export class LlmServiceProvider extends Service implements LlmService {
  private readonly _registry: LlmProtocolRegistry;
  private readonly _providerRegistry: LlmProviderRegistry | null;
  private readonly _protocolMeta = new Map<string, { pluginId: string | null; meta: LlmProtocolMetadata }>();
  private readonly _resolveRoute:
    | ((providerId: string) => LlmRouteInfo | undefined)
    | undefined;
  private readonly _pluginAdapters = new WeakMap<
    ProviderProtocolAdapter,
    PluginLlmProtocolAdapter
  >();
  private readonly _wrappedBuiltins = new WeakMap<
    ProviderProtocolAdapter,
    PluginLlmProtocolAdapter
  >();

  constructor(
    ctx: Context,
    registry: LlmProtocolRegistry,
    resolveRoute?: (providerId: string) => LlmRouteInfo | undefined,
    providerRegistry?: LlmProviderRegistry,
  ) {
    super(ctx, 'llm');
    this._registry = registry;
    this._resolveRoute = resolveRoute;
    this._providerRegistry = providerRegistry ?? null;
  }

  registerProtocol(
    id: string,
    adapter: PluginLlmProtocolAdapter,
    meta?: LlmProtocolMetadata,
  ): () => void {
    const trimmed = id.trim();
    if (trimmed === '' || trimmed !== id) {
      throw new WispError(
        'INVALID_PARAMS',
        `LLM 协议 id 非法：${JSON.stringify(id)}`,
        { id },
      );
    }

    const callerCtx = unwrapCordisContext(this.ctx);
    const pluginId = this.callerPluginId(callerCtx);
    let unregisterFromRegistry: (() => void) | null = null;
    let disposed = false;

    const unregister = (): void => {
      if (disposed) return;
      disposed = true;
      const fn = unregisterFromRegistry;
      unregisterFromRegistry = null;
      if (this._protocolMeta.get(trimmed)?.pluginId === pluginId) {
        this._protocolMeta.delete(trimmed);
      }
      fn?.();
    };

    const disposeEffect = callerCtx.effect(() => {
      const providerAdapter = adaptPluginProtocolToProvider(trimmed, adapter);
      this._pluginAdapters.set(providerAdapter, adapter);
      if (meta !== undefined) {
        this._protocolMeta.set(trimmed, { pluginId, meta });
      }
      unregisterFromRegistry = this._registry.register(providerAdapter);
      return () => {
        unregister();
      };
    }, `ctx.llm.registerProtocol(${JSON.stringify(trimmed)})`);

    return (): void => {
      unregister();
      void disposeEffect();
    };
  }

  getProtocol(id: string): PluginLlmProtocolAdapter | undefined {
    const providerAdapter = this._registry.get(id);
    if (providerAdapter === undefined) return undefined;

    const original = this._pluginAdapters.get(providerAdapter);
    if (original !== undefined) return original;

    let wrapped = this._wrappedBuiltins.get(providerAdapter);
    if (wrapped === undefined) {
      wrapped = adaptProviderProtocolToPlugin(providerAdapter);
      this._wrappedBuiltins.set(providerAdapter, wrapped);
    }
    return wrapped;
  }

  listProtocols(): readonly string[] {
    return this._registry.list();
  }

  /**
   * Rich protocol descriptors, built-ins first then plugins in registration
   * order — the desktop protocol dropdown relies on that ordering.
   */
  describeProtocols(): readonly LlmProtocolDescriptor[] {
    const out: LlmProtocolDescriptor[] = [];
    for (const id of this._registry.list()) {
      const registered = this._protocolMeta.get(id);
      const builtin = registered === undefined;
      const meta = registered?.meta;
      out.push({
        id,
        displayName: meta?.displayName ?? id,
        authMode: meta?.authMode ?? 'api-key',
        builtin,
        pluginId: registered?.pluginId ?? null,
        defaultModelsPath: meta?.defaultModelsPath ?? null,
        presets: meta?.presets ?? [],
      });
    }
    // Built-ins first, stable within each group.
    return [...out.filter((d) => d.builtin), ...out.filter((d) => !d.builtin)];
  }

  registerProvider(
    providerIds: readonly string[],
    adapter: LlmProviderAdapter,
  ): LlmProviderRegistrationHandle {
    const registry = this._providerRegistry;
    if (registry === null) {
      throw new WispError(
        'INVALID_STATE',
        '内核未装配插件 Provider 注册表，无法 registerProvider',
      );
    }
    if (adapter === null || typeof adapter !== 'object') {
      throw new WispError('INVALID_PARAMS', 'registerProvider 需要有效的 Provider 适配器');
    }
    if (typeof adapter.complete !== 'function') {
      throw new WispError('INVALID_PARAMS', 'Provider 适配器必须实现 complete()');
    }
    // Fail fast at construction time: a malformed policy must surface here, not
    // after a failed request has already burned quota.
    resolveRetryPolicy(adapter.retryPolicy, `llm-provider(${String(adapter.id)})`);

    const callerCtx = unwrapCordisContext(this.ctx);
    const pluginId = this.callerPluginId(callerCtx);
    // One owner token per registration so a re-register of the same pluginId
    // from a different fiber cannot reclaim another fiber's ids.
    const ownerToken = {};
    let handle: { dispose(): void; replace(next: readonly string[]): void } | null = null;
    let latestIds: readonly string[] = [...providerIds];

    const disposeEffect = callerCtx.effect(() => {
      handle = registry.register(ownerToken, pluginId, latestIds, adapter);
      return () => {
        handle?.dispose();
      };
    }, `ctx.llm.registerProvider(${JSON.stringify([...providerIds])})`);

    const self = this;
    return {
      dispose(): void {
        handle?.dispose();
        void disposeEffect();
        void self;
      },
      replace(nextProviderIds: readonly string[]): void {
        latestIds = [...nextProviderIds];
        handle?.replace(latestIds);
      },
    };
  }

  listProviders(): readonly LlmProviderDescriptor[] {
    return this._providerRegistry?.list() ?? [];
  }

  resolveRoute(providerId: string): LlmRouteInfo | undefined {
    return this._resolveRoute?.(providerId);
  }

  /**
   * Plugin id of the calling fiber, taken from the mounted `ctx.pluginData`
   * rather than from adapter-supplied data so a plugin cannot impersonate
   * another one's ownership.
   *
   * TypeScript `private` (not ES `#private`): Cordis forwards service members
   * through a shadow proxy, and `#private` members reject the proxy as receiver
   * ("Receiver must be an instance of class ...").
   */
  private callerPluginId(callerCtx: Context): string | null {
    // `in` 而不是直接取值：Cordis 代理对「未 provide 的属性」是抛错而不是返回
    // undefined，而根上下文（内置插件、测试直接挂载的插件）本就没有 pluginData。
    if (!('pluginData' in callerCtx)) return null;
    const data = (callerCtx as { pluginData?: { pluginId?: unknown } | undefined }).pluginData;
    const id = data?.pluginId;
    return typeof id === 'string' && id !== '' ? id : null;
  }
}

// ---------------------------------------------------------------------------
// CordisHost
// ---------------------------------------------------------------------------

export interface CordisHostDeps {
  readonly kernel: KernelService;
  readonly secrets?: SecretsService;
  readonly protocolRegistry?: LlmProtocolRegistry;
  readonly providerRegistry?: LlmProviderRegistry;
  readonly resolveLlmRoute?: (providerId: string) => LlmRouteInfo | undefined;
  readonly controlTarget?: ControlBridgeTarget;
  readonly turnExecutor?: LoopTurnExecutor;
  readonly acp?: AcpService;
  readonly onListenerError?: (err: unknown, context: string) => void;
}

export class CordisHost {
  readonly rootCtx: Context;
  readonly kernel: KernelService;
  readonly entities: EntityScopeManager;
  readonly control: ControlBridge;
  readonly secrets: SecretsService;
  readonly protocolRegistry: LlmProtocolRegistry;
  readonly providerRegistry: LlmProviderRegistry | null;
  readonly llm: LlmServiceProvider;

  readonly #onListenerError: ((err: unknown, context: string) => void) | undefined;
  #disposePromise: Promise<void> | null = null;

  constructor(deps: CordisHostDeps) {
    this.#onListenerError = deps.onListenerError;
    this.rootCtx = new Context();
    this.kernel = deps.kernel;
    this.secrets = deps.secrets ?? createDefaultSecretsService();
    this.protocolRegistry =
      deps.protocolRegistry ?? createDefaultProtocolRegistry();
    this.control = new ControlBridge(deps.controlTarget);
    this.entities = new EntityScopeManager(this.rootCtx, {
      ...(deps.turnExecutor === undefined
        ? {}
        : { turnExecutor: deps.turnExecutor }),
      onListenerError: (err, entityId) =>
        this.#reportError(err, `entities.onAttach(${entityId})`),
    });

    // Mount L0/L1 core services on the Cordis root Context.
    this.rootCtx.provide('kernel', this.kernel);
    this.rootCtx.provide('secrets', this.secrets);
    new EntityServiceProvider(this.rootCtx, this.entities);
    new ControlBridgeService(this.rootCtx, this.control);
    this.providerRegistry = deps.providerRegistry ?? null;
    this.llm = new LlmServiceProvider(
      this.rootCtx,
      this.protocolRegistry,
      deps.resolveLlmRoute,
      this.providerRegistry ?? undefined,
    );
    if (deps.acp !== undefined) {
      new AcpServiceProvider(this.rootCtx, deps.acp);
    }
  }

  /**
   * Serially dispatch `kernel/halt` to all listeners across root, entity, and
   * loop contexts with error containment so no faulty plugin blocks halt.
   */
  async dispatchHalt(reason: string | null = null): Promise<void> {
    await runSerialVoid(this.rootCtx, 'kernel/halt', [reason], {
      containErrors: true,
      onError: (err) => this.#reportError(err, 'kernel/halt'),
    });
  }

  /**
   * Serially dispatch `kernel/resume` to all listeners with error containment.
   */
  async dispatchResume(): Promise<void> {
    await runSerialVoid(this.rootCtx, 'kernel/resume', [], {
      containErrors: true,
      onError: (err) => this.#reportError(err, 'kernel/resume'),
    });
  }

  /**
   * Tear down all entity scopes, loaded plugin fibers, control registrations,
   * and root service provisions idempotently without deadlocking on Cordis
   * provision-dependent barriers.
   */
  dispose(): Promise<void> {
    if (this.#disposePromise !== null) {
      return this.#disposePromise;
    }

    this.#disposePromise = (async () => {
      // 1. Dispose all entity scopes & custom loops in reverse order.
      await this.entities.disposeAll();

      // 2. Dispose all remaining non-root plugin fibers concurrently in passes
      //    so cross-plugin service dependents release cleanly without deadlock.
      for (let pass = 0; pass < 16; pass += 1) {
        const activeFibers = this.#collectActiveNonRootFibers();
        if (activeFibers.length === 0) break;
        await Promise.allSettled(activeFibers.map((fiber) => fiber.dispose()));
      }

      // 3. Clear any lingering control bridge entries.
      this.control.dispose();

      // 4. Unload root fiber disposables (provided services & root listeners).
      //    Because all dependent fibers are already disposed, Cordis's
      //    provision release barrier completes immediately without deadlock.
      await this.rootCtx.fiber.dispose();
    })();

    return this.#disposePromise;
  }

  #collectActiveNonRootFibers(): Fiber[] {
    const fibers: Fiber[] = [];
    for (const runtime of this.rootCtx.registry.values()) {
      for (const fiber of runtime.fibers) {
        if (fiber.uid !== null && fiber.uid !== 0) {
          fibers.push(fiber);
        }
      }
    }
    fibers.sort((a, b) => (b.uid ?? 0) - (a.uid ?? 0));
    return fibers;
  }

  #reportError(err: unknown, context: string): void {
    if (this.#onListenerError !== undefined) {
      this.#onListenerError(err, context);
      return;
    }
    this.rootCtx.logger.error(err);
  }
}
