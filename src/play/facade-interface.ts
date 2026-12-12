/**
 * Narrow game-adapter facade contract consumed by `PlayBroker` and `play.*` control handlers.
 *
 * Implemented by Cordis `GameAdapterRegistry` (`src/builtin-plugins/play/adapter-registry.ts`),
 * backing `ctx.play.registerGame(adapter)`.
 */

import type { Json, JsonSchema } from '@wisp/plugin-api';
import type { GameUsernameCheck } from '@wisp/play-api';

/** Legal format for a derived plugin save key (`p-` + 16 lowercase hex chars). */
export const SAVE_KEY_PATTERN = /^p-[0-9a-f]{16}$/;

/** FNV-1a 32-bit digest for deterministic `saveKey` derivation. */
function digest32(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/**
 * Derive a filesystem-safe, deterministic `saveKey` (`p-<16hex>`) from `pluginId`.
 * Preserves the exact digest layout so existing on-disk play saves remain readable.
 */
export function saveKeyOf(pluginId: string): string {
  return 'p-' + digest32(pluginId) + digest32('salt:' + pluginId).slice(0, 8);
}

/**
 * Joinable game plugin descriptor consumed by `PlayBroker` and `play.*` control handlers.
 *
 * Accepts either Cordis-style top-level `gameId`/`displayName` or legacy `manifest.game.id`.
 */
export interface PlayJoinablePlugin {
  readonly pluginId: string;
  readonly pluginInstanceId?: string;
  readonly gameId?: string;
  readonly displayName?: string;
  readonly manifest?: {
    readonly displayName?: string;
    readonly game: { readonly id: string };
  };
  /** Whether the plugin/adapter is currently active and able to bind bodies. */
  readonly active: boolean;
  /** Deterministic `p-<16hex>` storage key for per-entity play saves. */
  readonly saveKey: string;
  /** Shared world address schema (must not contain writeOnly fields). */
  readonly addressSchema: JsonSchema;
  /** Per-entity private identity schema (may contain writeOnly fields). */
  readonly identitySchema: JsonSchema;
  /** Optional hint declaring whether identity only requires a username string. */
  readonly identityUsernameOnly?: boolean;
  /** 自然语言描述的合法用户名规则提示（纯静态规则文本，不含任何身份值或地址）。 */
  readonly usernameRuleHint?: string;
  /** 插件自定义的用户名格式校验器（内核在 `bindBody` 之前调用）。 */
  readonly validateUsername?: (username: string) => GameUsernameCheck;
  /** 实体级配置的静态 Schema（可选，注册期已编译并校验；**不含** `writeOnly`）。 */
  readonly entityConfigSchema?: JsonSchema;
  /** 实体级配置的动态 Schema 回调（可选；返回 `null` 表示当前无需配置）。 */
  readonly getEntityConfigSchema?: (entityId: string) => JsonSchema | null | Promise<JsonSchema | null>;
}

/** Resolve canonical `gameId` from either Cordis or legacy joinable descriptors. */
export function gameIdOfJoinable(plugin: PlayJoinablePlugin): string {
  if (typeof plugin.gameId === 'string' && plugin.gameId !== '') {
    return plugin.gameId;
  }
  const manifestGameId = plugin.manifest?.game?.id;
  if (typeof manifestGameId === 'string' && manifestGameId !== '') {
    return manifestGameId;
  }
  return plugin.pluginId;
}

/** Resolve human-readable display name from either Cordis or legacy joinable descriptors. */
export function displayNameOfJoinable(plugin: PlayJoinablePlugin): string {
  if (typeof plugin.displayName === 'string' && plugin.displayName !== '') {
    return plugin.displayName;
  }
  const manifestDisplayName = plugin.manifest?.displayName;
  if (typeof manifestDisplayName === 'string' && manifestDisplayName !== '') {
    return manifestDisplayName;
  }
  return plugin.pluginId;
}

/** Request to bind an entity body into a target game world. */
export interface PlayBindRequest {
  readonly entityId: string;
  readonly pluginId: string;
  readonly address: Json;
  readonly identity: Json;
  /**
   * 该实体在该插件下的实体级配置（可选）。
   *
   * 缺省表示「无实体配置」，适配器 `join()` 收不到这个键 —— 不要传 `undefined`，
   * `exactOptionalPropertyTypes` 下显式 `undefined` 与「不存在」不是一回事。
   */
  readonly entityConfig?: Json;
}

/** Failure reason codes returned by `PlayAdapterFacade.bindBody`. */
export type PlayBindFailureReason =
  | 'plugin-not-joinable'
  | 'plugin-not-active'
  | 'address-invalid'
  | 'identity-invalid'
  | 'profile-invalid'
  | 'already-bound'
  | 'plugin-rejected'
  | 'entity-not-found'
  | 'body-connect-failed'
  | 'transport-unavailable'
  | (string & {});

/** Outcome of `PlayAdapterFacade.bindBody`. */
export type PlayBindResult =
  | {
      readonly ok: true;
      readonly bodyId: string;
      readonly connected?: boolean | null;
      readonly connectError?: string | null;
    }
  | {
      readonly ok: false;
      readonly reason: PlayBindFailureReason;
      readonly detail: string | null;
    };

/** Adapter/plugin activation lifecycle event. */
export type PlayAdapterLifecycleEvent =
  | { readonly kind: 'activated'; readonly pluginId: string; readonly pluginInstanceId: string }
  | { readonly kind: 'deactivated'; readonly pluginId: string; readonly reason: string | null }
  | { readonly kind: 'restarted'; readonly pluginId: string; readonly pluginInstanceId: string };

/** Body loss/state event forwarded from adapters to `PlayBroker.onBodyEvent`. */
export interface PlayBodyEvent {
  readonly entityId: string;
  readonly pluginId: string | null;
  readonly kind: 'lost' | 'died' | 'restored' | 'rebound' | (string & {});
  readonly detail?: string | null;
}

/**
 * Narrow facade interface required by `PlayBroker` and `play.*` control handlers.
 */
export interface PlayAdapterFacade {
  listJoinable(): readonly PlayJoinablePlugin[];
  bindBody(request: PlayBindRequest): Promise<PlayBindResult>;
  unbindBody(entityId: string, pluginId: string, reason?: string): Promise<void>;
  bindingsOf(entityId: string): readonly { readonly pluginId: string; readonly bodyId: string }[];
  isBindingLive(entityId: string, pluginId: string): boolean;
  validateAddress(
    pluginId: string,
    address: Json,
  ): { readonly ok: true } | { readonly ok: false; readonly detail: string };
  onLifecycle(listener: (event: PlayAdapterLifecycleEvent) => void): () => void;
}
