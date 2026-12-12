/**
 * `GameAdapterRegistry` — Cordis-era replacement for legacy `PluginFacade`.
 *
 * Implements `PlayAdapterFacade` (consumed by `PlayBroker` and `play.*` control handlers)
 * while backing `ctx.play.registerGame(adapter: GameAdapter): () => void`.
 *
 * Security & lifecycle guarantees:
 *   - Eagerly compiles `adapter.addressSchema` and `adapter.identitySchema` with `@wisp/plugin-api`
 *     `compileSchema`.
 *   - Rejects any `addressSchema` containing `writeOnly: true` at ANY nesting depth
 *     (addresses are shareable across presence & saves; credentials belong strictly in `identitySchema`).
 *   - Rejects duplicate `pluginId` registration.
 *   - Tracks live `(entityId, pluginId)` bindings, forwards `adapter.onBodyLost(...)` to
 *     `onBodyEvent` subscribers (e.g. `PlayBroker.onBodyEvent`), and cleanly disconnects active
 *     bindings & unsubscribes listeners when a game adapter is unregistered or disposed.
 */

import {
  compileSchema,
  validateValue,
  type CompiledSchema,
  type EntityService,
  type Json,
  type JsonSchema,
} from '@wisp/plugin-api';
import type { GameAdapter } from '@wisp/play-api';
import { WispError } from '../../kernel/errors.js';
import {
  saveKeyOf,
  type PlayAdapterFacade,
  type PlayAdapterLifecycleEvent,
  type PlayBindRequest,
  type PlayBindResult,
  type PlayBodyEvent,
  type PlayJoinablePlugin,
} from '../../play/facade-interface.js';

interface RegisteredAdapterEntry {
  readonly adapter: GameAdapter;
  readonly instanceId: string;
  readonly saveKey: string;
  readonly compiledAddressSchema: CompiledSchema;
  readonly compiledIdentitySchema: CompiledSchema;
  /**
   * 实体级配置 Schema 的编译结果。
   *
   * `undefined` = 适配器没声明静态 Schema（可能仍提供动态回调）；
   * `null` = 声明了但编译失败/含 writeOnly —— 注册期拒绝，这个字段不会出现 `null`。
   */
  readonly entityConfigSchema: JsonSchema | undefined;
  readonly unsubBodyLost: () => void;
  disposed: boolean;
}

interface LiveBindingRecord {
  readonly entityId: string;
  readonly pluginId: string;
  readonly bodyId: string;
  readonly instanceId: string;
}

/**
 * Recursively scan a restricted JSON Schema for any `writeOnly: true` declaration.
 * Returns the RFC 6901 JSON Pointer path of the first offending keyword, or `null` if clean.
 */
export function findWriteOnlyPath(node: Json, path = '#'): string | null {
  if (node === null || typeof node !== 'object' || Array.isArray(node)) {
    return null;
  }
  const obj = node as Record<string, Json>;
  if (obj['writeOnly'] === true) {
    return `${path}/writeOnly`;
  }

  const props = obj['properties'];
  if (props !== null && typeof props === 'object' && !Array.isArray(props)) {
    for (const [key, sub] of Object.entries(props as Record<string, Json>)) {
      const hit = findWriteOnlyPath(sub, `${path}/properties/${escapePointer(key)}`);
      if (hit !== null) return hit;
    }
  }

  const ap = obj['additionalProperties'];
  if (ap !== undefined && typeof ap !== 'boolean') {
    const hit = findWriteOnlyPath(ap, `${path}/additionalProperties`);
    if (hit !== null) return hit;
  }

  const items = obj['items'];
  if (items !== undefined) {
    const hit = findWriteOnlyPath(items, `${path}/items`);
    if (hit !== null) return hit;
  }

  const oneOf = obj['oneOf'];
  if (Array.isArray(oneOf)) {
    for (let i = 0; i < oneOf.length; i += 1) {
      const hit = findWriteOnlyPath(oneOf[i] as Json, `${path}/oneOf/${String(i)}`);
      if (hit !== null) return hit;
    }
  }

  return null;
}

function escapePointer(segment: string): string {
  return segment.replace(/~/g, '~0').replace(/\//g, '~1');
}

function bindingKey(entityId: string, pluginId: string): string {
  return `${entityId}\0${pluginId}`;
}

function validateAgainstCompiled(compiled: CompiledSchema, value: Json): string | null {
  const diagnostics = validateValue(compiled, value);
  const first = diagnostics[0];
  if (first === undefined) return null;
  return `${first.path}: ${first.message}`;
}

export interface PlayBodyBoundEvent {
  readonly entityId: string;
  readonly pluginId: string;
  readonly bodyId: string;
}

export interface PlayBodyUnboundEvent {
  readonly entityId: string;
  readonly pluginId: string;
  readonly bodyId: string | null;
}

interface JoiningRecord {
  readonly instanceId: string;
  readonly token: symbol;
}

export class GameAdapterRegistry implements PlayAdapterFacade {
  readonly #entities: Pick<EntityService, 'get'>;
  readonly #adapters = new Map<string, RegisteredAdapterEntry>();
  readonly #bindings = new Map<string, LiveBindingRecord>();
  readonly #joining = new Map<string, JoiningRecord>();
  readonly #lifecycleListeners = new Set<(event: PlayAdapterLifecycleEvent) => void>();
  readonly #bodyEventListeners = new Set<(event: PlayBodyEvent) => void | Promise<void>>();
  readonly #bodyBoundListeners = new Set<(event: PlayBodyBoundEvent) => void>();
  readonly #bodyUnboundListeners = new Set<(event: PlayBodyUnboundEvent) => void>();
  #instanceSeq = 0;

  constructor(entities: Pick<EntityService, 'get'>) {
    this.#entities = entities;
  }

  /**
   * Validate a `GameAdapter` eagerly before creating fiber effects.
   * Throws `WispError` on invalid metadata, invalid schemas, `writeOnly` in `addressSchema`,
   * or duplicate `pluginId`.
   */
  validateAdapter(adapter: GameAdapter): {
    readonly compiledAddressSchema: CompiledSchema;
    readonly compiledIdentitySchema: CompiledSchema;
    readonly entityConfigSchema?: JsonSchema;
  } {
    if (adapter === null || typeof adapter !== 'object') {
      throw new WispError('INVALID_PARAMS', 'GameAdapter 必须是对象');
    }
    if (typeof adapter.pluginId !== 'string' || adapter.pluginId.trim() === '' || adapter.pluginId.trim() !== adapter.pluginId) {
      throw new WispError('INVALID_PARAMS', `GameAdapter.pluginId 非法：${String(adapter.pluginId)}`);
    }
    if (typeof adapter.gameId !== 'string' || adapter.gameId.trim() === '') {
      throw new WispError('INVALID_PARAMS', `GameAdapter.gameId 非法：${String(adapter.gameId)}`);
    }
    if (typeof adapter.displayName !== 'string' || adapter.displayName.trim() === '') {
      throw new WispError('INVALID_PARAMS', `GameAdapter.displayName 非法：${String(adapter.displayName)}`);
    }
    if (typeof adapter.join !== 'function') {
      throw new WispError('INVALID_PARAMS', `GameAdapter(${adapter.pluginId}) 缺少 join 函数`);
    }
    if (typeof adapter.leave !== 'function') {
      throw new WispError('INVALID_PARAMS', `GameAdapter(${adapter.pluginId}) 缺少 leave 函数`);
    }
    if (typeof adapter.isBodyLive !== 'function') {
      throw new WispError('INVALID_PARAMS', `GameAdapter(${adapter.pluginId}) 缺少 isBodyLive 函数`);
    }
    if (typeof adapter.onBodyLost !== 'function') {
      throw new WispError('INVALID_PARAMS', `GameAdapter(${adapter.pluginId}) 缺少 onBodyLost 函数`);
    }
    if (adapter.playbook !== undefined) {
      if (
        adapter.playbook === null ||
        typeof adapter.playbook !== 'object' ||
        typeof adapter.playbook.getIndex !== 'function' ||
        typeof adapter.playbook.getSection !== 'function'
      ) {
        throw new WispError(
          'INVALID_PARAMS',
          `GameAdapter(${adapter.pluginId}).playbook 必须提供 getIndex 与 getSection 方法`,
        );
      }
    }
    if (adapter.speechChannel !== undefined) {
      if (
        adapter.speechChannel === null ||
        typeof adapter.speechChannel !== 'object' ||
        typeof adapter.speechChannel.channel !== 'string' ||
        adapter.speechChannel.channel.trim() === '' ||
        typeof adapter.speechChannel.toolName !== 'string' ||
        adapter.speechChannel.toolName.trim() === ''
      ) {
        throw new WispError(
          'INVALID_PARAMS',
          `GameAdapter(${adapter.pluginId}).speechChannel 必须提供非空 channel 与 toolName`,
        );
      }
      const { channel, toolName } = adapter.speechChannel;
      if (channel !== channel.trim() || toolName !== toolName.trim()) {
        throw new WispError(
          'INVALID_PARAMS',
          `GameAdapter(${adapter.pluginId}).speechChannel 的 channel 与 toolName 不得包含首尾空白`,
        );
      }
      if (channel === 'ui' || channel.startsWith('peer:')) {
        throw new WispError(
          'INVALID_PARAMS',
          `GameAdapter(${adapter.pluginId}).speechChannel.channel 不能使用保留渠道名称：${channel}`,
        );
      }
      if (toolName === 'ui_say' || toolName === 'stay_silent' || toolName === 'message_peer') {
        throw new WispError(
          'INVALID_PARAMS',
          `GameAdapter(${adapter.pluginId}).speechChannel.toolName 不能覆盖系统保留发言工具：${toolName}`,
        );
      }
    }
    if (adapter.usernameRuleHint !== undefined) {
      const hint = adapter.usernameRuleHint;
      if (typeof hint !== 'string' || hint.trim() === '' || hint !== hint.trim()) {
        throw new WispError(
          'INVALID_PARAMS',
          `GameAdapter(${adapter.pluginId}).usernameRuleHint 必须是非空且无首尾空白的字符串`,
        );
      }
    }
    if (adapter.validateUsername !== undefined && typeof adapter.validateUsername !== 'function') {
      throw new WispError(
        'INVALID_PARAMS',
        `GameAdapter(${adapter.pluginId}).validateUsername 必须是函数`,
      );
    }
    if (this.#adapters.has(adapter.pluginId)) {
      throw new WispError(
        'PLAY_ADAPTER_CONFLICT',
        `游戏适配器已注册，禁止重复注册 pluginId：${adapter.pluginId}`,
        { pluginId: adapter.pluginId },
      );
    }

    const compiledAddress = compileSchema(adapter.addressSchema);
    if (!compiledAddress.ok) {
      throw new WispError(
        'INVALID_PARAMS',
        `GameAdapter(${adapter.pluginId}).addressSchema 无效（${compiledAddress.path}）：${compiledAddress.message}`,
        { pluginId: adapter.pluginId, path: compiledAddress.path },
      );
    }
    const writeOnlyPath = findWriteOnlyPath(adapter.addressSchema);
    if (writeOnlyPath !== null) {
      throw new WispError(
        'PLAY_ADDRESS_WRITE_ONLY',
        `GameAdapter(${adapter.pluginId}).addressSchema 不允许包含 writeOnly: true（${writeOnlyPath}）；凭据必须放在 identitySchema`,
        { pluginId: adapter.pluginId, path: writeOnlyPath },
      );
    }

    const compiledIdentity = compileSchema(adapter.identitySchema);
    if (!compiledIdentity.ok) {
      throw new WispError(
        'INVALID_PARAMS',
        `GameAdapter(${adapter.pluginId}).identitySchema 无效（${compiledIdentity.path}）：${compiledIdentity.message}`,
        { pluginId: adapter.pluginId, path: compiledIdentity.path },
      );
    }

    // 实体级配置 Schema（静态版）：注册期就编译并拒绝 writeOnly。
    // 早失败优于晚失败——等用户打开「游玩」Tab 才发现 Schema 非法时，
    // 更难定位是谁的问题。
    const entityConfigSchema = adapter.entityConfigSchema;
    if (entityConfigSchema !== undefined) {
      const entityWriteOnlyPath = findWriteOnlyPath(entityConfigSchema);
      if (entityWriteOnlyPath !== null) {
        throw new WispError(
          'PLAY_ENTITY_CONFIG_WRITE_ONLY',
          `GameAdapter(${adapter.pluginId}).entityConfigSchema 不允许包含 writeOnly: true（${entityWriteOnlyPath}）；凭据必须放在 identitySchema`,
          { pluginId: adapter.pluginId, path: entityWriteOnlyPath },
        );
      }
      const compiledEntityConfig = compileSchema(entityConfigSchema);
      if (!compiledEntityConfig.ok) {
        throw new WispError(
          'INVALID_PARAMS',
          `GameAdapter(${adapter.pluginId}).entityConfigSchema 无效（${compiledEntityConfig.path}）：${compiledEntityConfig.message}`,
          { pluginId: adapter.pluginId, path: compiledEntityConfig.path },
        );
      }
    }

    return {
      compiledAddressSchema: compiledAddress.compiled,
      compiledIdentitySchema: compiledIdentity.compiled,
      ...(entityConfigSchema === undefined ? {} : { entityConfigSchema }),
    };
  }

  /**
   * Register a `GameAdapter`. Returns an idempotent disposer that unregisters the adapter,
   * unsubscribes `onBodyLost`, cleanly disconnects any active bindings for that adapter,
   * and emits a `deactivated` lifecycle event.
   */
  registerGame(adapter: GameAdapter): () => void {
    const { compiledAddressSchema, compiledIdentitySchema, entityConfigSchema } =
      this.validateAdapter(adapter);
    const instanceId = `${adapter.pluginId}#${String(++this.#instanceSeq)}`;
    const saveKey = saveKeyOf(adapter.pluginId);

    const entry: RegisteredAdapterEntry = {
      adapter,
      instanceId,
      saveKey,
      compiledAddressSchema,
      compiledIdentitySchema,
      entityConfigSchema,
      unsubBodyLost: () => {},
      disposed: false,
    };

    const unsubBodyLost = adapter.onBodyLost((entityId, kind, detail) => {
      if (entry.disposed) return;
      const key = bindingKey(entityId, adapter.pluginId);
      const current = this.#bindings.get(key);
      if (current !== undefined && current.instanceId === entry.instanceId) {
        this.#bindings.delete(key);
      }
      this.#emitBodyEvent({
        entityId,
        pluginId: adapter.pluginId,
        kind,
        detail: typeof detail === 'string' ? detail : null,
      });
    });

    const finalizedEntry: RegisteredAdapterEntry = {
      ...entry,
      unsubBodyLost: typeof unsubBodyLost === 'function' ? unsubBodyLost : () => {},
    };

    this.#adapters.set(adapter.pluginId, finalizedEntry);
    this.#emitLifecycle({
      kind: 'activated',
      pluginId: adapter.pluginId,
      pluginInstanceId: instanceId,
    });

    return (): void => {
      this.#unregisterEntry(finalizedEntry);
    };
  }

  hasAdapter(pluginId: string): boolean {
    return this.#adapters.has(pluginId);
  }

  getAdapter(pluginId: string): GameAdapter | undefined {
    return this.#adapters.get(pluginId)?.adapter;
  }

  listJoinable(): readonly PlayJoinablePlugin[] {
    const out: PlayJoinablePlugin[] = [];
    for (const entry of this.#adapters.values()) {
      if (entry.disposed) continue;
      out.push({
        pluginId: entry.adapter.pluginId,
        pluginInstanceId: entry.instanceId,
        gameId: entry.adapter.gameId,
        displayName: entry.adapter.displayName,
        manifest: {
          displayName: entry.adapter.displayName,
          game: { id: entry.adapter.gameId },
        },
        active: true,
        saveKey: entry.saveKey,
        addressSchema: entry.adapter.addressSchema,
        identitySchema: entry.adapter.identitySchema,
        ...(entry.adapter.identityUsernameOnly === undefined
          ? {}
          : { identityUsernameOnly: entry.adapter.identityUsernameOnly }),
        ...(entry.adapter.usernameRuleHint === undefined
          ? {}
          : { usernameRuleHint: entry.adapter.usernameRuleHint }),
        ...(entry.adapter.validateUsername === undefined
          ? {}
          : {
              validateUsername: (username: string) =>
                entry.adapter.validateUsername!(username),
            }),
        // 实体配置 Schema 原样透出：动态回调由调用方（control / broker）
        // 经 resolveEntityConfigSchema 做超时与异常隔离，Registry 不代劳。
        ...(entry.entityConfigSchema === undefined
          ? {}
          : { entityConfigSchema: entry.entityConfigSchema }),
        ...(entry.adapter.getEntityConfigSchema === undefined
          ? {}
          : {
              // 必须包一层箭头函数：原样透出会让调用方的 `this` 变成
              // 一个两字段替身（broker/control 都是这样构造的），
              // 插件若用 `this.models` 这类对象方法实现就会恒抛错。
              // 与上方 `validateUsername` 的写法保持一致。
              getEntityConfigSchema: (entityId: string) =>
                entry.adapter.getEntityConfigSchema!(entityId),
            }),
      });
    }
    return out;
  }

  validateAddress(
    pluginId: string,
    address: Json,
  ): { readonly ok: true } | { readonly ok: false; readonly detail: string } {
    const entry = this.#adapters.get(pluginId);
    if (entry === undefined || entry.disposed) {
      return { ok: false, detail: `插件 ${pluginId} 未注册可加入游戏适配器` };
    }
    const err = validateAgainstCompiled(entry.compiledAddressSchema, address);
    return err === null ? { ok: true } : { ok: false, detail: err };
  }

  async bindBody(request: PlayBindRequest): Promise<PlayBindResult> {
    const entry = this.#adapters.get(request.pluginId);
    if (entry === undefined || entry.disposed) {
      return { ok: false, reason: 'plugin-not-joinable', detail: request.pluginId };
    }

    const addressErr = validateAgainstCompiled(entry.compiledAddressSchema, request.address);
    if (addressErr !== null) {
      return { ok: false, reason: 'address-invalid', detail: addressErr };
    }
    const identityErr = validateAgainstCompiled(entry.compiledIdentitySchema, request.identity);
    if (identityErr !== null) {
      return { ok: false, reason: 'identity-invalid', detail: identityErr };
    }

    const key = bindingKey(request.entityId, request.pluginId);
    const existing = this.#bindings.get(key);
    if (existing !== undefined) {
      if (existing.instanceId === entry.instanceId && entry.adapter.isBodyLive(request.entityId)) {
        return { ok: false, reason: 'already-bound', detail: null };
      }
      this.#bindings.delete(key);
      this.#emitBodyUnbound({
        entityId: request.entityId,
        pluginId: request.pluginId,
        bodyId: existing.bodyId,
      });
    }

    if (this.#joining.has(key)) {
      return {
        ok: false,
        reason: 'already-bound',
        detail: `实体 ${request.entityId} 正在建立插件 ${request.pluginId} 身体绑定`,
      };
    }

    const scope = this.#entities.get(request.entityId);
    if (scope === undefined) {
      return {
        ok: false,
        reason: 'entity-not-found',
        detail: `实体作用域不存在：${request.entityId}`,
      };
    }

    let joinResult;
    let joinError: unknown = null;
    let joinThrew = false;
    const joinToken = Symbol('bindBody');
    this.#joining.set(key, { instanceId: entry.instanceId, token: joinToken });
    try {
      joinResult = await entry.adapter.join(scope, {
        address: request.address,
        identity: request.identity,
        // 只在真的有值时才带上这个键：`exactOptionalPropertyTypes` 下
        // 显式 `entityConfig: undefined` 与「没有这个字段」不等价，
        // 插件侧 `in` 判断会因此出现分歧。
        ...(request.entityConfig === undefined ? {} : { entityConfig: request.entityConfig }),
      });
    } catch (err: unknown) {
      joinThrew = true;
      joinError = err;
    } finally {
      if (this.#joining.get(key)?.token === joinToken) {
        this.#joining.delete(key);
      }
    }

    if (joinThrew || joinResult === undefined) {
      if (!entry.disposed && this.#adapters.get(request.pluginId) === entry && !this.#bindings.has(key)) {
        this.#emitBodyUnbound({
          entityId: request.entityId,
          pluginId: request.pluginId,
          bodyId: null,
        });
      }
      return {
        ok: false,
        reason: 'body-connect-failed',
        detail: joinError instanceof Error ? joinError.message : String(joinError),
      };
    }

    if (!joinResult.ok) {
      if (!entry.disposed && this.#adapters.get(request.pluginId) === entry && !this.#bindings.has(key)) {
        this.#emitBodyUnbound({
          entityId: request.entityId,
          pluginId: request.pluginId,
          bodyId: null,
        });
      }
      return {
        ok: false,
        reason: joinResult.reason,
        detail: joinResult.detail,
      };
    }

    // Adapter may have been unregistered while join() was awaiting I/O.
    // Note: #unregisterEntry already emitted `deactivated` to clear the old instance's slots,
    // so do NOT emit a wildcard BodyUnbound(bodyId: null) that could wipe a hot-reloaded instance.
    if (entry.disposed || this.#adapters.get(request.pluginId) !== entry) {
      await Promise.resolve(entry.adapter.leave(scope, 'adapter-unregistered')).catch(
        () => undefined,
      );
      return {
        ok: false,
        reason: 'plugin-not-active',
        detail: 'adapter unregistered during join',
      };
    }

    this.#bindings.set(key, {
      entityId: request.entityId,
      pluginId: request.pluginId,
      bodyId: joinResult.bodyId,
      instanceId: entry.instanceId,
    });
    this.#emitBodyBound({
      entityId: request.entityId,
      pluginId: request.pluginId,
      bodyId: joinResult.bodyId,
    });

    return {
      ok: true,
      bodyId: joinResult.bodyId,
      connected: true,
      connectError: null,
    };
  }

  async unbindBody(entityId: string, pluginId: string, reason = 'leave'): Promise<void> {
    const key = bindingKey(entityId, pluginId);
    const removed = this.#bindings.get(key);
    const hadBinding = this.#bindings.delete(key);
    const removedBodyId = removed?.bodyId ?? null;
    if (hadBinding) {
      this.#emitBodyUnbound({ entityId, pluginId, bodyId: removedBodyId });
    }
    const entry = this.#adapters.get(pluginId);
    if (entry === undefined || entry.disposed) return;
    if (!hadBinding && !entry.adapter.isBodyLive(entityId)) return;

    const scope = this.#entities.get(entityId);
    if (scope === undefined) return;
    try {
      await entry.adapter.leave(scope, reason);
    } finally {
      this.#emitBodyUnbound({ entityId, pluginId, bodyId: removedBodyId });
    }
  }

  /**
   * Verify that `(entityId, pluginId)` is currently allowed to report live state snapshots.
   *
   * Checks adapter registration, entity attachment, live body status, and optional `bodyId`
   * consistency to prevent stale ticks from a disconnected body from overwriting a rejoined body.
   */
  verifyStateBinding(
    entityId: string,
    pluginId: string,
    bodyId?: string,
  ): { readonly ok: true; readonly bodyId: string | null } | { readonly ok: false; readonly reason: string } {
    const entry = this.#adapters.get(pluginId);
    if (entry === undefined || entry.disposed) {
      return { ok: false, reason: `插件 ${pluginId} 未注册活跃游戏适配器` };
    }
    if (this.#entities.get(entityId) === undefined) {
      return { ok: false, reason: `实体不存在或未挂载：${entityId}` };
    }

    const key = bindingKey(entityId, pluginId);
    const record = this.#bindings.get(key);
    if (record !== undefined) {
      if (record.instanceId !== entry.instanceId || !entry.adapter.isBodyLive(entityId)) {
        return { ok: false, reason: `实体 ${entityId} 在插件 ${pluginId} 的身体已失效` };
      }
      if (bodyId !== undefined && bodyId !== record.bodyId) {
        return { ok: false, reason: `bodyId 与当前活跃绑定不一致（期望 ${record.bodyId}，收到 ${bodyId}）` };
      }
      return { ok: true, bodyId: record.bodyId };
    }

    // Only allow pre-commit state reports strictly inside an in-flight bindBody()/join() handshake
    // belonging to the exact same adapter instance.
    const joining = this.#joining.get(key);
    if (joining !== undefined && joining.instanceId === entry.instanceId && entry.adapter.isBodyLive(entityId)) {
      return { ok: true, bodyId: bodyId ?? null };
    }
    return { ok: false, reason: `实体 ${entityId} 当前未绑定插件 ${pluginId} 的活跃身体` };
  }

  bindingsOf(entityId: string): readonly { readonly pluginId: string; readonly bodyId: string }[] {
    const out: Array<{ readonly pluginId: string; readonly bodyId: string }> = [];
    for (const record of this.#bindings.values()) {
      if (record.entityId !== entityId) continue;
      const entry = this.#adapters.get(record.pluginId);
      if (
        entry === undefined ||
        entry.disposed ||
        entry.instanceId !== record.instanceId ||
        !entry.adapter.isBodyLive(entityId)
      ) {
        continue;
      }
      out.push({ pluginId: record.pluginId, bodyId: record.bodyId });
    }
    return out;
  }

  isBindingLive(entityId: string, pluginId: string): boolean {
    const record = this.#bindings.get(bindingKey(entityId, pluginId));
    if (record === undefined) return false;
    const entry = this.#adapters.get(pluginId);
    if (entry === undefined || entry.disposed || entry.instanceId !== record.instanceId) {
      return false;
    }
    return entry.adapter.isBodyLive(entityId);
  }

  onLifecycle(listener: (event: PlayAdapterLifecycleEvent) => void): () => void {
    this.#lifecycleListeners.add(listener);
    return () => {
      this.#lifecycleListeners.delete(listener);
    };
  }

  onBodyEvent(listener: (event: PlayBodyEvent) => void | Promise<void>): () => void {
    this.#bodyEventListeners.add(listener);
    return () => {
      this.#bodyEventListeners.delete(listener);
    };
  }

  onBodyBound(listener: (event: PlayBodyBoundEvent) => void): () => void {
    this.#bodyBoundListeners.add(listener);
    return () => {
      this.#bodyBoundListeners.delete(listener);
    };
  }

  onBodyUnbound(listener: (event: PlayBodyUnboundEvent) => void): () => void {
    this.#bodyUnboundListeners.add(listener);
    return () => {
      this.#bodyUnboundListeners.delete(listener);
    };
  }

  /** Cleanly unregister all adapters, disconnect live bindings, and clear subscribers. */
  dispose(): void {
    for (const entry of [...this.#adapters.values()]) {
      this.#unregisterEntry(entry);
    }
    this.#bindings.clear();
    this.#joining.clear();
    this.#lifecycleListeners.clear();
    this.#bodyEventListeners.clear();
    this.#bodyBoundListeners.clear();
    this.#bodyUnboundListeners.clear();
  }

  #unregisterEntry(entry: RegisteredAdapterEntry): void {
    if (entry.disposed) return;
    entry.disposed = true;

    const pluginId = entry.adapter.pluginId;
    if (this.#adapters.get(pluginId) === entry) {
      this.#adapters.delete(pluginId);
    }

    try {
      entry.unsubBodyLost();
    } catch {
      /* isolate faulty unsubscribe callback */
    }

    for (const [key, joining] of [...this.#joining.entries()]) {
      if (joining.instanceId === entry.instanceId) {
        this.#joining.delete(key);
      }
    }

    // Disconnect every active binding belonging to this adapter instance.
    const toLeave: LiveBindingRecord[] = [];
    for (const [key, binding] of [...this.#bindings.entries()]) {
      if (binding.pluginId === pluginId && binding.instanceId === entry.instanceId) {
        this.#bindings.delete(key);
        toLeave.push(binding);
      }
    }
    for (const binding of toLeave) {
      const scope = this.#entities.get(binding.entityId);
      if (scope !== undefined) {
        void Promise.resolve(entry.adapter.leave(scope, 'adapter-unregistered')).catch(
          () => undefined,
        );
      }
    }

    this.#emitLifecycle({
      kind: 'deactivated',
      pluginId,
      reason: 'unregistered',
    });
  }

  #emitLifecycle(event: PlayAdapterLifecycleEvent): void {
    for (const listener of [...this.#lifecycleListeners]) {
      try {
        listener(event);
      } catch {
        /* isolate listener failure */
      }
    }
  }

  #emitBodyEvent(event: PlayBodyEvent): void {
    for (const listener of [...this.#bodyEventListeners]) {
      try {
        void Promise.resolve(listener(event)).catch(() => undefined);
      } catch {
        /* isolate listener failure */
      }
    }
  }

  #emitBodyBound(event: PlayBodyBoundEvent): void {
    for (const listener of [...this.#bodyBoundListeners]) {
      try {
        listener(event);
      } catch {
        /* isolate listener failure */
      }
    }
  }

  #emitBodyUnbound(event: PlayBodyUnboundEvent): void {
    for (const listener of [...this.#bodyUnboundListeners]) {
      try {
        listener(event);
      } catch {
        /* isolate listener failure */
      }
    }
  }
}
