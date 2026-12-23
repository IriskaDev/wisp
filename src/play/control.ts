/**
 * `play.*` 管理面。
 *
 * ## 这是给人用的，不是给实体用的
 *
 * 实体决策循环通过工具与动态上下文观察脱敏情境；这里的方法走控制面，
 * 用于运维、桌面端「游玩」页与诊断：查可加入游戏插件、上报用户在哪、
 * 查实体游玩状态/存档、配置实体身份与用户账号、显式加入/退出世界。
 *
 * ## 不回显身份实值
 *
 * `play.inspect`、`play.status`、`play.identity.get` / `play.identity.set`
 * 只能告知「有没有身份、配置了哪些字段名」，绝不回显身份实值或密钥。
 */

import { createHash } from 'node:crypto';
import {
  compileSchema,
  validateValue,
  type ControlService,
  type Json,
  type JsonSchema,
} from '@wisp/plugin-api';
import { PlayStateError } from '@wisp/play-api';
import { WispError } from '../kernel/errors.js';
import {
  displayNameOfJoinable,
  gameIdOfJoinable,
  saveKeyOf as defaultSaveKeyOf,
  type PlayAdapterFacade,
} from './facade-interface.js';
import {
  findSecretRefPath,
  MAX_ENTITY_CONFIG_BYTES,
  MAX_HISTORY_PER_SAVE,
  SAVE_KEY_RE,
  type PlaySave,
} from './save-schema.js';
import { PlayStoreError, type PlaySaveStore } from './save-store.js';
import { PresenceError, type UserPresence } from './presence.js';
import { UserProfileError, type UserProfile } from './user-profile.js';
import type { PlayBroker } from './broker.js';
import { resolveEntityConfigSchema, sanitizeEntityConfig } from './entity-config.js';
import type { StateSlotStore } from './state-slot-store.js';
import type { WorldNotesStore } from './world-notes.js';

/** 由本模块处理的控制面方法名。 */
export const PLAY_CONTROL_METHODS = [
  'play.plugins',
  'play.presence.report',
  'play.presence.clear',
  'play.presence.get',
  'play.profile.list',
  'play.profile.set',
  'play.profile.remove',
  'play.user-accounts.list',
  'play.user-accounts.set',
  'play.user-accounts.remove',
  'play.status',
  'play.join',
  'play.leave',
  'play.saves.list',
  'play.inspect',
  'play.forget',
  'play.identity.get',
  'play.identity.set',
  'play.identity.clear',
  'play.notes.list',
  'play.state.get',
  'play.entity-config.list',
  'play.entity-config.set',
] as const;

/** 判断一个方法名是否由本模块处理。 */
export function isPlayControlMethod(method: string): boolean {
  return (PLAY_CONTROL_METHODS as readonly string[]).includes(method);
}

/** 控制面错误。 */
export class PlayControlError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'PlayControlError';
    this.code = code;
  }
}

/** 控制面所需的依赖。 */
export interface PlayControlDeps {
  readonly presence: UserPresence;
  readonly saves: PlaySaveStore;
  /** 用户在各游戏里的账号。 */
  readonly profile: UserProfile;
  /**
   * 档案变更后的通知（可选）。
   *
   * 内核/插件维护了一份 `userAccounts` 内存快照供观察路由同步查询
   * （热路径不能每次 await 读盘）。档案变了必须让它刷新。
   */
  readonly onProfileChanged?: () => void | Promise<void>;
  /** 第二层的核心，用于 `play.join` / `play.leave`。 */
  readonly broker: PlayBroker;
  /** 可选游戏适配器门面（供 `play.plugins` / `play.identity.set` 校验与列举）。 */
  readonly facade?: PlayAdapterFacade;
  /** 实体是否存在（防止给不存在的实体写存档）。 */
  readonly entityExists?: (entityId: string) => boolean;
  /** 取插件的 gameId（缺省优先从 facade 解析，再回退 pluginId）。 */
  readonly gameIdOf?: (pluginId: string) => string | null;
  /** 取插件对应的 saveKey（缺省时在 `play.inspect` 拒绝以保留旧行为）。 */
  readonly saveKeyOf?: (pluginId: string) => string | null;
  /**
   * 世界功能笔记存储（只读用途）。
   *
   * 这个 store 原本只在「身体回合」里被内核内部读来渲染 `environment` 尾部，
   * 人看不到伙伴在某个世界里记了什么。`play.notes.list` 把它开放为只读视图 ——
   * **只是读**，写入路径仍然只有内核的回合内提炼。
   */
  readonly worldNotes?: WorldNotesStore;
  /**
   * 实时状态槽内存存储（只读用途）。
   *
   * 供 `play.state.get` 纯内存查询实体当前活动、实时状态槽与本场工作备忘；
   * 绝不触盘，避免高频轮询引入磁盘 I/O。
   */
  readonly stateSlots?: StateSlotStore;
}

/** 控制面处理器。 */
export type PlayControlHandler = (params: Json) => Promise<Json>;

/** 造一套 `play.*` 处理器。 */
export function makePlayControlHandlers(deps: PlayControlDeps): ReadonlyMap<string, PlayControlHandler> {
  const handlers = new Map<string, PlayControlHandler>();

  const resolveGameId = (pluginId: string): string => {
    const explicit = deps.gameIdOf?.(pluginId);
    if (typeof explicit === 'string' && explicit !== '') return explicit;
    const joinable = deps.facade?.listJoinable().find((j) => j.pluginId === pluginId);
    if (joinable !== undefined) return gameIdOfJoinable(joinable);
    return pluginId;
  };

  const resolveSaveKey = (pluginId: string): string => {
    const resolved = deps.saveKeyOf?.(pluginId) ?? defaultSaveKeyOf(pluginId);
    if (!SAVE_KEY_RE.test(resolved)) {
      throw new PlayControlError('INVALID_PARAMS', `saveKey 形式非法：${resolved}`);
    }
    return resolved;
  };

  // ---- play.plugins（Desktop PlayPluginView DTO 契约对齐） ----

  handlers.set('play.plugins', async (): Promise<Json> => {
    const joinables = deps.facade?.listJoinable() ?? [];
    const plugins = joinables.map((plugin) => {
      const addressFields = extractAddressFields(plugin.addressSchema);
      const identityFieldNames = extractFieldNames(plugin.identitySchema);
      const identityUsernameOnly =
        plugin.identityUsernameOnly !== undefined
          ? plugin.identityUsernameOnly
          : identityFieldNames.length === 1 && identityFieldNames[0] === 'username';
      return {
        pluginId: plugin.pluginId,
        displayName: displayNameOfJoinable(plugin),
        gameId: gameIdOfJoinable(plugin),
        ready: plugin.active === true,
        addressFields,
        identityFieldNames,
        identityUsernameOnly,
      };
    });
    return { plugins } as unknown as Json;
  });

  // ---- play.presence.* ----

  handlers.set('play.presence.report', async (params) => {
    const p = asObject(params);
    const pluginId = requireString(p, 'pluginId');
    const label = optionalString(p, 'label') ?? pluginId;
    const address = p['address'];
    if (address === undefined) {
      throw new PlayControlError('INVALID_PARAMS', 'address 必填');
    }
    const ttlMs = optionalNumber(p, 'ttlMs');

    const record = await deps.presence.report({
      pluginId,
      address,
      // addressDigest 是内部标识，没给就按地址自己算；给了就用给的（给测试与高级用法留口）。
      addressDigest: optionalString(p, 'addressDigest') ?? digestAddress(address),
      label,
      source: 'control-report',
      ...(ttlMs === undefined ? {} : { ttlMs }),
    });

    // 回包不回显地址本体
    return {
      ok: true,
      pluginId: record.pluginId,
      label: record.label,
      addressDigest: record.addressDigest,
      reportedAt: record.reportedAt,
      expiresAt: record.expiresAt,
    };
  });

  handlers.set('play.presence.clear', async () => {
    await deps.presence.clear();
    return { ok: true };
  });

  handlers.set('play.presence.get', async () => {
    const snap = await deps.presence.snapshot();
    if (snap.current === null) {
      return {
        current: null,
        presenceRevision: snap.presenceRevision,
        freshnessNote: snap.freshnessNote,
        // 区分「从未上报」与「上报过但过期了」
        expired: snap.stored !== null,
      };
    }
    return {
      current: {
        pluginId: snap.current.pluginId,
        label: snap.current.label,
        addressDigest: snap.current.addressDigest,
        source: snap.current.source,
        reportedAt: snap.current.reportedAt,
        expiresAt: snap.current.expiresAt,
      },
      presenceRevision: snap.presenceRevision,
      freshnessNote: snap.freshnessNote,
      expired: false,
    };
  });

  // ---- play.profile.* & play.user-accounts.* ----

  const listUserAccounts: PlayControlHandler = async (): Promise<Json> => {
    const accounts = await deps.profile.list();
    return {
      accounts: accounts.map((a) => ({
        pluginId: a.pluginId,
        account: a.account,
        note: a.note,
        addedAt: a.addedAt,
      })),
    };
  };

  const setUserAccount: PlayControlHandler = async (params): Promise<Json> => {
    const p = asObject(params);
    const pluginId = requireString(p, 'pluginId');
    const account = requireString(p, 'account');
    const note = optionalString(p, 'note');
    const rec = await deps.profile.set({
      pluginId,
      account,
      ...(note === undefined ? {} : { note }),
    });
    await deps.onProfileChanged?.();
    return { ok: true, pluginId: rec.pluginId, account: rec.account, addedAt: rec.addedAt };
  };

  const removeUserAccount: PlayControlHandler = async (params): Promise<Json> => {
    const p = asObject(params);
    const pluginId = requireString(p, 'pluginId');
    const removed = await deps.profile.remove(pluginId);
    if (removed) await deps.onProfileChanged?.();
    return { ok: true, removed };
  };

  handlers.set('play.profile.list', listUserAccounts);
  handlers.set('play.profile.set', setUserAccount);
  handlers.set('play.profile.remove', removeUserAccount);
  handlers.set('play.user-accounts.list', listUserAccounts);
  handlers.set('play.user-accounts.set', setUserAccount);
  handlers.set('play.user-accounts.remove', removeUserAccount);

  // ---- play.status（Desktop EntityPlayStatusList DTO 契约对齐，绝不回显身份实值） ----

  handlers.set('play.status', async (params): Promise<Json> => {
    const p = asObject(params);
    const entityId = requireString(p, 'entityId');
    if (deps.entityExists !== undefined && !deps.entityExists(entityId)) {
      throw new PlayControlError('ENTITY_NOT_FOUND', `实体不存在：${entityId}`);
    }

    const summaries = await deps.saves.listSaves(entityId);
    const games: Json[] = [];

    for (const s of summaries) {
      const gameId = resolveGameId(s.pluginId);
      try {
        const { save } = await deps.saves.read(entityId, s.pluginId, gameId, s.saveKey);
        const identityKeys = extractObjectKeys(save.identity.values);
        const state: 'idle' | 'in-world' | 'joining' | 'unknown' =
          save.current.state === 'idle' ||
          save.current.state === 'in-world' ||
          save.current.state === 'joining'
            ? save.current.state
            : 'unknown';

        let worldLabel: string | null = null;
        let lastJoinResult: string | null = null;
        if (save.current.state !== 'idle') {
          const curWorldKey = save.current.worldKey;
          const curWorld = save.worlds.find((w) => w.worldKey === curWorldKey);
          worldLabel = curWorld?.label ?? null;
          lastJoinResult = curWorld?.lastJoinResult ?? null;
        } else {
          let latestAt = '';
          for (const w of save.worlds) {
            if (w.lastJoinResult === null) continue;
            const at = w.lastJoinAttemptAt ?? w.lastJoinedAt ?? '';
            if (lastJoinResult === null || at >= latestAt) {
              latestAt = at;
              lastJoinResult = w.lastJoinResult;
            }
          }
        }

        const joinCount = save.worlds.reduce((sum, w) => sum + w.joinCount, 0);

        games.push({
          pluginId: save.pluginId,
          gameId: save.gameId,
          state,
          worldLabel,
          identityMode: identityKeys.length > 0 ? 'configured' : 'default-name',
          identityFieldNames: identityKeys,
          lastJoinResult,
          joinCount,
        });
      } catch {
        games.push({
          pluginId: s.pluginId,
          gameId: s.gameId,
          state: 'unknown',
          worldLabel: null,
          identityMode: 'unknown',
          identityFieldNames: [],
          lastJoinResult: null,
          joinCount: 0,
        });
      }
    }

    return { entityId, games };
  });

  // ---- play.join / play.leave ----

  handlers.set('play.join', async (params): Promise<Json> => {
    const p = asObject(params);
    const entityId = requireString(p, 'entityId');
    const replaceCurrent = p['replaceCurrent'] === true;

    if (deps.entityExists !== undefined && !deps.entityExists(entityId)) {
      return { ok: false, reason: 'no-such-entity' };
    }

    const identityRaw = p['identity'];
    const identity =
      identityRaw !== undefined && identityRaw !== null && typeof identityRaw === 'object'
        ? (identityRaw as Record<string, unknown>)
        : undefined;

    if (p['useKnownWorld'] === true) {
      const pluginIdOpt = optionalString(p, 'pluginId');
      const r = await deps.broker.joinDefaultWorld(entityId, {
        ...(pluginIdOpt === undefined ? {} : { pluginId: pluginIdOpt }),
        ...(identity === undefined ? {} : { identity }),
        replaceCurrent,
      });
      return r.ok
        ? {
            ok: true,
            accepted: true,
            bodyId: r.bodyId,
            worldKey: r.worldKey,
            pluginId: r.pluginId,
            worldLabel: r.worldLabel,
          }
        : { ok: false, accepted: false, reason: r.reason, detail: r.detail };
    }

    const pluginId = requireString(p, 'pluginId');
    const addressParam = p['address'];
    if (addressParam === undefined) {
      return { ok: false, reason: 'address-required' };
    }
    const address = asObject(addressParam);

    const r = await deps.broker.joinByAddress(entityId, {
      pluginId,
      address,
      ...(identity === undefined ? {} : { identity }),
      replaceCurrent,
    });

    return r.ok
      ? { ok: true, accepted: true, bodyId: r.bodyId, worldKey: r.worldKey }
      : { ok: false, accepted: false, reason: r.reason, detail: r.detail };
  });

  handlers.set('play.leave', async (params): Promise<Json> => {
    const p = asObject(params);
    const entityId = requireString(p, 'entityId');
    const reason = optionalString(p, 'reason');

    if (deps.entityExists !== undefined && !deps.entityExists(entityId)) {
      return { ok: false, reason: 'no-such-entity' };
    }

    const r = await deps.broker.performLeave(entityId, {
      reason: reason === undefined ? 'user-requested' : reason,
    });
    return { ...r };
  });

  // ---- play.saves.list / play.inspect / play.forget ----

  handlers.set('play.saves.list', async (params) => {
    const p = asObject(params);
    const entityId = requireString(p, 'entityId');
    if (deps.entityExists !== undefined && !deps.entityExists(entityId)) {
      throw new PlayControlError('ENTITY_NOT_FOUND', `实体不存在：${entityId}`);
    }
    const list = await deps.saves.listSaves(entityId);
    return {
      entityId,
      saves: list.map((s) => ({
        saveKey: s.saveKey,
        pluginId: s.pluginId,
        gameId: s.gameId,
        revision: s.revision,
        currentState: s.currentState,
        worldCount: s.worldCount,
      })),
    };
  });

  handlers.set('play.inspect', async (params): Promise<Json> => {
    const p = asObject(params);
    const entityId = requireString(p, 'entityId');
    const saveKey = requireString(p, 'saveKey');
    if (!SAVE_KEY_RE.test(saveKey)) {
      throw new PlayControlError('INVALID_PARAMS', `saveKey 形式非法：${saveKey}`);
    }
    if (deps.saveKeyOf === undefined) {
      throw new PlayControlError(
        'NOT_WIRED',
        'play.inspect 需要 saveKeyOf 依赖，未注入',
      );
    }
    const all = await deps.saves.listSaves(entityId);
    const target = all.find((s) => s.saveKey === saveKey);
    if (target === undefined) {
      return { found: false };
    }
    const gameId = resolveGameId(target.pluginId);

    let save: PlaySave;
    try {
      const r = await deps.saves.read(entityId, target.pluginId, gameId, saveKey);
      save = r.save;
    } catch (err) {
      if (err instanceof PlayStoreError) {
        return {
          found: true,
          corrupt: true,
          code: err.code,
          diagnostics: err.detail as unknown as Json,
        };
      }
      throw err;
    }

    // 不回显身份实值，只告知是否存在与字段名
    const identityKeys = extractObjectKeys(save.identity.values);

    return {
      found: true,
      corrupt: false,
      saveKey: save.saveKey,
      pluginId: save.pluginId,
      gameId: save.gameId,
      revision: save.revision,
      current: save.current as unknown as Json,
      policy: save.policy as unknown as Json,
      identityInfo: {
        present: identityKeys.length > 0,
        keyCount: identityKeys.length,
        keys: identityKeys,
        secretRefCount: Object.keys(save.identity.secretRefs).length,
      },
      worlds: save.worlds.map((w) => ({
        worldKey: w.worldKey,
        label: w.label,
        addressDigest: w.addressDigest,
        origin: w.origin,
        joinCount: w.joinCount,
        failStreak: w.failStreak,
        lastJoinResult: w.lastJoinResult,
      })),
      historyCount: save.history.length,
    };
  });

  handlers.set('play.forget', async (params): Promise<Json> => {
    const p = asObject(params);
    const entityId = requireString(p, 'entityId');
    const saveKey = requireString(p, 'saveKey');
    if (!SAVE_KEY_RE.test(saveKey)) {
      throw new PlayControlError('INVALID_PARAMS', `saveKey 形式非法：${saveKey}`);
    }
    const removed = await deps.saves.forget(entityId, saveKey);
    return { ok: true, removed: removed === null ? null : (removed as unknown as Json) };
  });

  // ---- play.identity.*（绝不回显身份实值） ----

  handlers.set('play.identity.get', async (params): Promise<Json> => {
    const p = asObject(params);
    const entityId = requireString(p, 'entityId');
    const pluginId = requireString(p, 'pluginId');
    if (deps.entityExists !== undefined && !deps.entityExists(entityId)) {
      throw new PlayControlError('ENTITY_NOT_FOUND', `实体不存在：${entityId}`);
    }
    const saveKey = resolveSaveKey(pluginId);
    const gameId = resolveGameId(pluginId);
    const { save } = await deps.saves.read(entityId, pluginId, gameId, saveKey);
    const keys = extractObjectKeys(save.identity.values);
    return {
      entityId,
      pluginId,
      saveKey,
      present: keys.length > 0,
      mode: keys.length > 0 ? 'configured' : 'default-name',
      keys,
      secretRefCount: Object.keys(save.identity.secretRefs).length,
    };
  });

  handlers.set('play.identity.set', async (params): Promise<Json> => {
    const p = asObject(params);
    const entityId = requireString(p, 'entityId');
    const pluginId = requireString(p, 'pluginId');
    if (deps.entityExists !== undefined && !deps.entityExists(entityId)) {
      throw new PlayControlError('ENTITY_NOT_FOUND', `实体不存在：${entityId}`);
    }
    const identityRaw = p['identity'];
    if (identityRaw === undefined) {
      throw new PlayControlError('INVALID_PARAMS', 'identity 必填');
    }
    const identityObj = asObject(identityRaw);

    const joinable = deps.facade?.listJoinable().find((j) => j.pluginId === pluginId);
    if (joinable !== undefined) {
      const compiled = compileSchema(joinable.identitySchema);
      if (!compiled.ok) {
        throw new PlayControlError(
          'INVALID_PARAMS',
          `identitySchema 不可用：${compiled.path}: ${compiled.message}`,
        );
      }
      const diagnostics = validateValue(compiled.compiled, identityObj);
      if (diagnostics.length > 0) {
        const first = diagnostics[0]!;
        throw new PlayControlError('INVALID_PARAMS', `identity 不合法：${first.path}: ${first.message}`);
      }
    }

    const saveKey = resolveSaveKey(pluginId);
    const gameId = resolveGameId(pluginId);
    await deps.saves.ensure(entityId, pluginId, gameId, saveKey);
    const updated = await deps.saves.update(entityId, pluginId, gameId, saveKey, (s) => ({
      ...s,
      identity: { values: identityObj, secretRefs: {} },
      history: [
        {
          at: new Date().toISOString(),
          kind: 'identity' as const,
          worldKey: null,
          result: null,
          note: 'control-set',
        },
        ...s.history,
      ].slice(0, MAX_HISTORY_PER_SAVE),
    }));

    const keys = extractObjectKeys(updated.identity.values);
    return {
      ok: true,
      entityId,
      pluginId,
      saveKey,
      keys,
    };
  });

  handlers.set('play.identity.clear', async (params): Promise<Json> => {
    const p = asObject(params);
    const entityId = requireString(p, 'entityId');
    const pluginId = requireString(p, 'pluginId');
    if (deps.entityExists !== undefined && !deps.entityExists(entityId)) {
      throw new PlayControlError('ENTITY_NOT_FOUND', `实体不存在：${entityId}`);
    }
    const saveKey = resolveSaveKey(pluginId);
    const exists = await deps.saves.exists(entityId, saveKey);
    if (!exists) {
      return { ok: true, entityId, pluginId, saveKey, cleared: false };
    }
    const gameId = resolveGameId(pluginId);
    let cleared = false;
    await deps.saves.update(entityId, pluginId, gameId, saveKey, (s) => {
      const keys = extractObjectKeys(s.identity.values);
      if (keys.length === 0) return s;
      cleared = true;
      return {
        ...s,
        identity: { values: {}, secretRefs: {} },
        history: [
          {
            at: new Date().toISOString(),
            kind: 'identity' as const,
            worldKey: null,
            result: null,
            note: 'control-clear',
          },
          ...s.history,
        ].slice(0, MAX_HISTORY_PER_SAVE),
      };
    });
    return { ok: true, entityId, pluginId, saveKey, cleared };
  });

  /**
   * 世界功能笔记（只读）。
   *
   * 入参给 `saveKey` + `worldKey` 就读那个世界的；都不给则读**最近更新的
   * 一个世界** —— 界面上「看看伙伴在这个世界记了什么」通常就是看最近的在玩哪个。
   *
   * 刻意**不提供写入**：笔记只能由内核在身体回合内提炼，
   * 人工往里写会绕过「只在同一身体回合可见」的隔离设计。
   */
  handlers.set('play.notes.list', async (params): Promise<Json> => {
    const p = asObject(params);
    const entityId = requireString(p, 'entityId');
    if (deps.worldNotes === undefined) {
      throw new PlayControlError('NOT_WIRED', 'play.notes.list 需要 worldNotes 依赖，未注入');
    }

    const saveKeyRaw = p['saveKey'];
    const worldKeyRaw = p['worldKey'];

    // 二者必须**成对**给出。只给一个时早先会静默落进「最近世界」分支 ——
    // 调用方传 `{saveKey:'s1'}` 想读 s1 的笔记，拿回的是另一个世界的数据，
    // 而且没有任何提示。静默错答比报错难查得多。
    if ((saveKeyRaw === undefined) !== (worldKeyRaw === undefined)) {
      throw new PlayControlError(
        'INVALID_PARAMS',
        'saveKey 与 worldKey 必须成对给出（都不给则读最近游玩的世界）',
      );
    }

    // 都给了：直接读指定世界
    if (saveKeyRaw !== undefined && worldKeyRaw !== undefined) {
      const saveKey = requireString(p, 'saveKey');
      const worldKey = requireString(p, 'worldKey');
      const notes = await deps.worldNotes.list(entityId, saveKey, worldKey);
      return { entityId, saveKey, worldKey, notes: notes as unknown as Json };
    }

    // 否则从存档里挑「最近游玩」的世界。
    // 没有存档时返回空列表而不是报错 —— 「这个伙伴还没玩过」是正常状态。
    //
    // ⚠️ `PlayWorldRecord` **没有** `updatedAtMs`。它的时间字段是三个
    // ISO 字符串：`firstSeenAt` / `lastJoinedAt` / `lastJoinAttemptAt`。
    // 早先这里读了一个不存在的 `updatedAtMs`，于是永远取到 `0` ——
    // 排序退化成「文件顺序的第一个世界」，看着能跑但挑错了世界。
    //
    // 优先级：`lastJoinedAt`（真的进去过）→ `lastJoinAttemptAt`（试过）→ `firstSeenAt`。
    const all = await deps.saves.listSaves(entityId);
    let best: { saveKey: string; worldKey: string; label: string | null; at: number } | null = null;
    for (const save of all) {
      const gameId = deps.gameIdOf?.(save.pluginId) ?? save.pluginId;
      let detail: PlaySave;
      try {
        detail = (await deps.saves.read(entityId, save.pluginId, gameId, save.saveKey)).save;
      } catch {
        // 单份存档坏掉不该让整个列表失败
        continue;
      }
      const worlds = Array.isArray(detail.worlds) ? detail.worlds : [];
      for (const w of worlds) {
        const raw =
          typeof w.lastJoinedAt === 'string' && w.lastJoinedAt !== ''
            ? w.lastJoinedAt
            : typeof w.lastJoinAttemptAt === 'string' && w.lastJoinAttemptAt !== ''
              ? w.lastJoinAttemptAt
              : typeof w.firstSeenAt === 'string'
                ? w.firstSeenAt
                : '';
        const at = raw === '' ? 0 : Date.parse(raw);
        const atMs = Number.isFinite(at) ? at : 0;
        if (best === null || atMs > best.at) {
          best = {
            saveKey: save.saveKey,
            worldKey: String(w.worldKey),
            label: typeof w.label === 'string' && w.label !== '' ? w.label : null,
            at: atMs,
          };
        }
      }
    }

    if (best === null) {
      return { entityId, saveKey: null, worldKey: null, worldLabel: null, notes: [] };
    }
    const notes = await deps.worldNotes.list(entityId, best.saveKey, best.worldKey);
    return {
      entityId,
      saveKey: best.saveKey,
      worldKey: best.worldKey,
      // 世界标签来自存档元数据（`label`），不是笔记本身 —— 没有它，
      // 用户看到一串笔记却不知道属于哪个世界。
      worldLabel: best.label,
      notes: notes as unknown as Json,
    };
  });

  // ---- Phase 2-B-2：实时状态槽（纯内存只读，绝不触盘） ----
  handlers.set('play.state.get', async (params) => {
    const o = asObject(params);
    const entityId = requireString(o, 'entityId');
    if (deps.entityExists && !deps.entityExists(entityId)) {
      throw new PlayControlError('ENTITY_NOT_FOUND', `找不到实体：${entityId}`);
    }

    const live = deps.stateSlots?.readByEntity(entityId) ?? null;
    if (live === null) {
      return {
        entityId,
        scope: 'entity',
        snapshot: null,
        stale: false,
      };
    }

    return {
      entityId,
      scope: 'entity',
      snapshot: {
        pluginId: live.pluginId,
        activity:
          live.activity === null
            ? null
            : {
                name: live.activity.name,
                state: live.activity.state,
                startedAt: live.activity.startedAt,
              },
        slots: live.slots.map((s) => ({
          slotId: s.slotId,
          title: s.title,
          text: s.text,
          updatedAt: s.updatedAt,
          expiresAt: s.expiresAt,
        })),
        workingNotes: [...live.workingNotes],
        reportedAt: live.reportedAt,
      },
      stale: live.expired,
    };
  });

  // ---- play.entity-config.*（实体级游玩配置） ----

  /**
   * 列出该实体可见的全部游玩插件及其实体配置状态。
   *
   * 关键点：单个插件的 Schema 解析失败**只影响它自己那一条**（带 `schemaError`），
   * 不能让整张列表炸掉——否则一个坏插件就能让整个「游玩」Tab 白屏。
   * 因此这里对每个插件独立 try/catch，并且**并发**解析，避免 N 个 5s 超时串行叠加。
   */
  handlers.set('play.entity-config.list', async (params): Promise<Json> => {
    const o = asObject(params);
    const entityId = requireString(o, 'entityId');
    if (deps.entityExists && !deps.entityExists(entityId)) {
      throw new PlayControlError('ENTITY_NOT_FOUND', `找不到实体：${entityId}`);
    }

    const joinables = deps.facade?.listJoinable() ?? [];
    if (joinables.length === 0) return { entityId, plugins: [] };

    const entries = await Promise.all(
      joinables.map(async (plugin) => {
        // pluginId 必须在进 try 之前用**安全方式**取一次并锁在局部变量里。
        //
        // 两层原因：
        //  1. 它本身可能是抛错的 getter（插件对象上任何成员都可能）；
        //  2. catch 兜底里如果再读 `plugin.pluginId`，二次抛错会逃出 try，
        //     整个 `Promise.all` 依然 reject —— 兜底就白写了。
        let safePluginId = 'unknown';
        try {
          if (typeof plugin.pluginId === 'string') safePluginId = plugin.pluginId;
        } catch {
          // getter 抛错：保留 'unknown'，继续走降级条目
        }

        // 整个回调体包在 try 里。
        //
        // 为什么要包这么外层：`gameIdOfJoinable` / `displayNameOfJoinable` 读的是
        // 插件对象上的成员，getter 可以抛；`sanitizeEntityConfig` 也会遍历插件给的
        // Schema。只护住 `saves.read` 与 Schema 解析是不够的 —— 任何一处漏出去，
        // 整个 `Promise.all` 就 reject，整个「游玩」Tab 白屏，与「单插件只坏自己」
        // 的承诺正好相反。
        try {
          const saveKey = plugin.saveKey;
          const gameId = gameIdOfJoinable(plugin);

          // 存档读不出来不该让整条消失：降级成「配置未知」比让插件从列表里蒸发好。
          let stored: Record<string, Json> = {};
          let currentState: 'idle' | 'joining' | 'in-world' | 'leaving' = 'idle';
          let readError: string | null = null;
          try {
            const read = await deps.saves.read(entityId, safePluginId, gameId, saveKey);
            currentState = read.save.current.state;
            const rawCfg = read.save.entityConfig?.[safePluginId];
            if (rawCfg !== null && rawCfg !== undefined && typeof rawCfg === 'object' && !Array.isArray(rawCfg)) {
              stored = rawCfg as Record<string, Json>;
            }
          } catch (err) {
            readError = err instanceof Error ? err.message : String(err);
          }

          const adapterLike = {
            getEntityConfigSchema: plugin.getEntityConfigSchema,
            entityConfigSchema: plugin.entityConfigSchema,
          } as unknown as Parameters<typeof resolveEntityConfigSchema>[0];

          let schema: JsonSchema | null = null;
          let schemaError: string | null = null;
          try {
            const resolved = await resolveEntityConfigSchema(adapterLike, entityId);
            schema = resolved.schema;
            schemaError = resolved.error;
          } catch (err) {
            // 兜底：resolveEntityConfigSchema 理论上不会抛，抛了也只坏这一条。
            schemaError = `实体配置 Schema 解析异常：${err instanceof Error ? err.message : String(err)}`;
          }

          const sanitized = sanitizeEntityConfig(stored, schema);

          return {
            pluginId: safePluginId,
            gameId,
            displayName: displayNameOfJoinable(plugin),
            active: plugin.active === true,
            currentState,
            schema,
            config: sanitized.config,
            warnings: [...sanitized.droppedKeys],
            schemaError: schemaError ?? readError,
          };
        } catch (err) {
          // 兜底降级条目：保留 pluginId 让界面还能显示这一条并说明为什么不可用，
          // 而不是把它整个吞掉（用户会以为插件没装上）。
          // 注意这里只用 `safePluginId`，绝不再碰 `plugin.*`。
          return {
            pluginId: safePluginId,
            gameId: '',
            displayName: safePluginId,
            active: false,
            currentState: 'idle' as const,
            schema: null,
            config: {},
            warnings: [],
            schemaError: `该插件的实体配置信息读取失败：${err instanceof Error ? err.message : String(err)}`,
          };
        }
      }),
    );

    return { entityId, plugins: entries } as unknown as Json;
  });

  /**
   * 保存某实体在某游玩插件下的配置。
   *
   * 写路径保持严格：必须能取到当前有效 Schema，且 `validateValue` 全过才落盘。
   * 「读宽」只发生在启动/进服/列表三条读路径上，不能顺手把写路径也放宽——
   * 那会让拼错的字段名静默存盘、永不生效。
   */
  handlers.set('play.entity-config.set', async (params): Promise<Json> => {
    const o = asObject(params);
    const entityId = requireString(o, 'entityId');
    const pluginId = requireString(o, 'pluginId');
    if (deps.entityExists && !deps.entityExists(entityId)) {
      throw new PlayControlError('ENTITY_NOT_FOUND', `找不到实体：${entityId}`);
    }

    const configRaw = o['config'];
    if (configRaw === null || typeof configRaw !== 'object' || Array.isArray(configRaw)) {
      throw new PlayControlError('INVALID_PARAMS', 'config 必须是对象');
    }
    const nextConfig = configRaw as Record<string, Json>;

    const plugin = (deps.facade?.listJoinable() ?? []).find((j) => j.pluginId === pluginId);
    if (plugin === undefined) {
      throw new PlayControlError('INVALID_PARAMS', `未找到游玩插件：${pluginId}`);
    }

    const adapterLike = {
      getEntityConfigSchema: plugin.getEntityConfigSchema,
      entityConfigSchema: plugin.entityConfigSchema,
    } as unknown as Parameters<typeof resolveEntityConfigSchema>[0];

    const resolved = await resolveEntityConfigSchema(adapterLike, entityId);
    if (resolved.error !== null) {
      throw new PlayControlError('INVALID_PARAMS', resolved.error);
    }
    if (resolved.schema === null) {
      throw new PlayControlError(
        'INVALID_PARAMS',
        `游玩插件 ${pluginId} 未声明实体专属配置，无需保存`,
      );
    }

    const compiled = compileSchema(resolved.schema);
    if (!compiled.ok) {
      // resolveEntityConfigSchema 已经编译过一次；走到这里说明 Schema 在两次之间被改了。
      throw new PlayControlError('INVALID_PARAMS', `实体配置 Schema 无效：${compiled.message}`);
    }
    const diagnostics = validateValue(compiled.compiled, nextConfig);
    if (diagnostics.length > 0) {
      throw new PlayControlError(
        'INVALID_PARAMS',
        `实体配置校验失败：${diagnostics.map((d) => `${d.path}: ${d.message}`).join('; ')}`,
      );
    }

    const gameId = gameIdOfJoinable(plugin);
    // 只用 Schema 声明过的键落盘：表单可能因为历史原因多带键，存进去只会再次变成脏数据。
    const sanitized = sanitizeEntityConfig(nextConfig, resolved.schema);

    // 写侧必须与读侧用**同一份** `$secretRef` 判定。
    //
    // 为什么这是硬要求：`parsePlaySave` 见到裸 `$secretRef` 会 fail-closed 判存档损坏
    // （存档是明文的，混入密钥指针说明来路不明）。若这里放过去，用户一旦在某个
    // `object` 字段里填了 `{"$secretRef":"x"}`，落盘成功、但此后 `PlaySaveStore.read`
    // 永远抛 PLAY_STORE_CORRUPT —— 该实体这份存档**读不出也写不进**，只能手工删文件。
    // 自己写进自己拒收的形状，是最坏的一种数据损坏。
    //
    // 检查对象是 `sanitized.config` —— 必须与下面真正落盘的那份是**同一个值**。
    // 若先检查原始 `nextConfig` 再落盘清洗后的值，两者的差值就成了绕过面。
    // （反过来，`$secretRef` 若藏在未声明键里会被 sanitize 剥掉、自然不落盘，
    //   此时查不到也无害——因为写进去的确实没有它。）
    const secretPath = findSecretRefPath(sanitized.config as Json, '/entityConfig');
    if (secretPath !== null) {
      throw new PlayControlError(
        'INVALID_PARAMS',
        `实体配置禁止包含 $secretRef 引用（${secretPath}）；敏感凭据请走该插件的身份配置`,
      );
    }

    // 规模闸：与读侧 `parsePlaySave` 的上限**同源**（同一组常量）。
    //
    // 为什么要单独判一次：读侧超限会判存档损坏，而那意味着「写进去就读不回来」。
    // `PlaySaveStore` 的写前自检会兜住这种情况，但到那里只能报一句笼统的
    // 「写入失败」；在这里提前判能给出「哪个插件、超了多少」这种可操作的原因。
    const mergedConfigBytes = Buffer.byteLength(JSON.stringify(sanitized.config), 'utf8');
    if (mergedConfigBytes > MAX_ENTITY_CONFIG_BYTES) {
      throw new PlayControlError(
        'INVALID_PARAMS',
        `实体配置体积 ${String(mergedConfigBytes)} 字节超过上限 ${String(MAX_ENTITY_CONFIG_BYTES)}；请精简后重试`,
      );
    }

    const saved = await deps.saves.update(
      entityId,
      pluginId,
      gameId,
      plugin.saveKey,
      (current) => ({
        ...current,
        entityConfig: {
          ...(current.entityConfig ?? {}),
          [pluginId]: sanitized.config,
        },
      }),
    );

    return {
      entityId,
      pluginId,
      config: sanitized.config,
      revision: saved.revision,
      inWorld: saved.current.state === 'in-world',
    } as unknown as Json;
  });

  return handlers;
}

/**
 * Register all `play.*` control-plane RPC handlers onto a Cordis `ControlService`
 * (`ctx.control.register(...)`), translating domain errors to `WispError` for uniform RPC mapping.
 *
 * Returns an idempotent disposer that unregisters all registered methods in reverse order.
 */
export function registerPlayControlMethods(
  control: Pick<ControlService, 'register'>,
  deps: PlayControlDeps,
): () => void {
  const handlers = makePlayControlHandlers(deps);
  const disposers: Array<() => void> = [];

  try {
    for (const [method, handler] of handlers) {
      const dispose = control.register(method, async (params: Record<string, unknown>) => {
        try {
          return await handler(params as unknown as Json);
        } catch (err: unknown) {
          const mapped = toPlayControlFailure(err);
          if (mapped !== null) {
            throw new WispError(mapped.code, mapped.message);
          }
          throw err;
        }
      });
      disposers.push(dispose);
    }
  } catch (err: unknown) {
    for (let i = disposers.length - 1; i >= 0; i -= 1) {
      try {
        disposers[i]!();
      } catch {
        /* rollback best-effort */
      }
    }
    throw err;
  }

  let disposed = false;
  return (): void => {
    if (disposed) return;
    disposed = true;
    for (let i = disposers.length - 1; i >= 0; i -= 1) {
      try {
        disposers[i]!();
      } catch {
        /* ignore individual cleanup errors */
      }
    }
  };
}

/** Extract visible scalar field descriptors from a JSON Schema (matches Desktop projection). */
function extractAddressFields(
  schema: JsonSchema,
): Array<{ readonly name: string; readonly type: 'string' | 'integer' | 'number' | 'boolean'; readonly required: boolean }> {
  const props = schema['properties'];
  if (props === null || typeof props !== 'object' || Array.isArray(props)) return [];
  const required = Array.isArray(schema['required']) ? (schema['required'] as unknown[]) : [];
  const out: Array<{
    readonly name: string;
    readonly type: 'string' | 'integer' | 'number' | 'boolean';
    readonly required: boolean;
  }> = [];
  for (const [name, def] of Object.entries(props as Record<string, Json>)) {
    const d = def !== null && typeof def === 'object' && !Array.isArray(def) ? (def as Record<string, Json>) : {};
    const rawType = d['type'];
    const type: 'string' | 'integer' | 'number' | 'boolean' =
      rawType === 'string' || rawType === 'integer' || rawType === 'number' || rawType === 'boolean'
        ? rawType
        : 'string';
    out.push({
      name,
      type,
      required: required.includes(name),
    });
  }
  return out;
}

/** Extract only property key names from a JSON Schema (never values). */
function extractFieldNames(schema: JsonSchema): string[] {
  const props = schema['properties'];
  if (props === null || typeof props !== 'object' || Array.isArray(props)) return [];
  return Object.keys(props as Record<string, Json>);
}

/** Extract object keys safely from a Json value. */
function extractObjectKeys(value: Json): string[] {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return [];
  return Object.keys(value as Record<string, Json>);
}

/** 把一个 Json 参数当对象看（非对象时报错）。 */
function asObject(params: Json): Record<string, Json> {
  if (params === null || typeof params !== 'object' || Array.isArray(params)) {
    throw new PlayControlError('INVALID_PARAMS', '参数必须是对象');
  }
  return params as Record<string, Json>;
}

/** 取必填非空字符串。 */
function requireString(o: Record<string, Json>, key: string): string {
  const v = o[key];
  if (typeof v !== 'string' || v.trim() === '') {
    throw new PlayControlError('INVALID_PARAMS', `${key} 必须是非空字符串`);
  }
  return v;
}

/** 取可选字符串。 */
function optionalString(o: Record<string, Json>, key: string): string | undefined {
  const v = o[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') {
    throw new PlayControlError('INVALID_PARAMS', `${key} 必须是字符串`);
  }
  return v;
}

/** 取可选数值。 */
function optionalNumber(o: Record<string, Json>, key: string): number | undefined {
  const v = o[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw new PlayControlError('INVALID_PARAMS', `${key} 必须是有限数`);
  }
  return v;
}

/** 把本模块的异常转成控制面可返回的形式。 */
export function toPlayControlFailure(err: unknown): { code: string; message: string } | null {
  if (err instanceof PlayControlError) return { code: err.code, message: err.message };
  if (err instanceof PlayStateError) return { code: err.code, message: err.message };
  if (err instanceof PlayStoreError) return { code: err.code, message: err.message };
  if (err instanceof PresenceError) return { code: err.code, message: err.message };
  if (err instanceof UserProfileError) return { code: err.code, message: err.message };
  return null;
}

/**
 * 地址 → 摘要。
 *
 * 与 `broker.ts` 里的 `worldKeyOfAddress` 保持同一算法：键排序后序列化再取 sha256 前 16 位。
 */
function digestAddress(address: Json): string {
  const norm = parseJsonValue(address);
  if (norm === null || typeof norm !== 'object' || Array.isArray(norm)) {
    throw new PlayControlError('INVALID_PARAMS', 'address 必须是对象');
  }
  const canon = Object.keys(norm)
    .sort()
    .map((k) => k + '=' + JSON.stringify((norm as Record<string, unknown>)[k] ?? null))
    .join('&');
  return createHash('sha256').update(canon).digest('hex').slice(0, 16);
}

/** 安全取 JSON 值（防止非 JSON 对象漏进来）。 */
function parseJsonValue(v: unknown): Json {
  if (v === undefined) return null;
  return JSON.parse(JSON.stringify(v)) as Json;
}
