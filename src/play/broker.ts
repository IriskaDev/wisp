/**
 * \u7b2c\u4e8c\u5c42\u6838\u5fc3\uff1a`PlayBroker`\u3002
 *
 * ## \u5b83\u628a\u300c\u73a9\u6e38\u300d\u7ffb\u8bd1\u6210\u300c\u5b58\u6863\u64cd\u4f5c\u300d
 *
 * \u5b9e\u4f53\u8bf4\u300c\u6211\u8981\u53bb w1\u300d\uff0c\u8fd9\u91cc\u628a\u5b83\u7ffb\u6210\u4e09\u6b65\uff1a
 *
 *   1. \u8bfb\u5b58\u6863\uff0c\u68c0\u67e5\u8eab\u4efd / \u7b56\u7565 / \u51b7\u5374 / \u5931\u8d25\u6b21\u6570
 *   2. \u7528\u5b58\u6863\u91cc\u7684\u8eab\u4efd\u8c03\u7b2c\u4e00\u5c42\u7684 `facade.bindBody`
 *   3. \u66f4\u65b0\u5b58\u6863\u7684\u300c\u5f53\u524d\u6240\u5728\u300d\u4e0e\u4e16\u754c\u7c3f\u4e0e\u5386\u53f2
 *
 * \u6bcf\u4e00\u6b65\u90fd\u53ef\u5355\u72ec\u5931\u8d25\u3001\u5355\u72ec\u89c2\u5bdf\u3002\u53d7\u7406\u9636\u6bb5\u7684\u62d2\u7edd**\u4e0d\u5199\u5b58\u6863**
 * \uff08\u4e0d\u662f\u4e00\u6b21\u52a0\u5165\u5c1d\u8bd5\uff09\uff0c\u5b8c\u6210\u9636\u6bb5\u7684\u7ed3\u679c\u624d\u5199 `lastJoinResult` \u4e0e `failStreak`\u3002
 *
 * ## \u5b83\u4e0d\u78b0\u7b2c\u4e00\u5c42\u7684\u5185\u90e8\u4ef6
 *
 * \u53ea\u901a\u8fc7 `PluginFacade` \u4e0e\u63d2\u4ef6\u6253\u4ea4\u9053\u3002\u5730\u5740\u600e\u4e48\u6821\u9a8c\u3001
 * \u8eab\u4f53\u4ee3\u6b21\u600e\u4e48\u5206\u914d\u3001\u8fde\u63a5\u914d\u7f6e\u600e\u4e48\u5408\u6210\u2014\u2014\u90a3\u4e9b\u5168\u5728\u7b2c\u4e00\u5c42\u3002
 * \u8fd9\u91cc\u53ea\u6301\u6709 `facade`\uff0c\u53e6\u5916\u7684\u4e1c\u897f\u5b83\u6839\u672c\u89e6\u4e0d\u5230\u3002
 */

import { createHash, randomBytes } from 'node:crypto';
import type { Json, JsonSchema } from '@wisp/plugin-api';
import {
  gameIdOfJoinable,
  saveKeyOf,
  type PlayAdapterFacade,
  type PlayJoinablePlugin,
} from './facade-interface.js';
import { emptySave } from './save-schema.js';
import { resolveEntityConfigSchema, sanitizeEntityConfig } from './entity-config.js';
import type { PlaySaveStore } from './save-store.js';
import type { UserPresence, PresenceSnapshot, PresenceRecord } from './presence.js';
import {
  IDLE_CURRENT,
  MAX_HISTORY_PER_SAVE,
  MAX_WORLDS_PER_SAVE,
  type PlayHistoryEntry,
  type PlayJoinResultCode,
  type PlaySave,
  type PlayWorldRecord,
} from './save-schema.js';
import type {
  PlayBlockedReason,
  PlayJoinAcceptResult,
  PlayLeaveResult,
  PlayOffer,
  PlaySaveBrief,
  PlaySituation,
} from './types.js';


/** 会话开始事件（用于初始化高光缓冲与预加载世界功能笔记）。 */
export interface PlaySessionEvent {
  readonly entityId: string;
  readonly pluginId: string;
  readonly gameId: string;
  readonly saveKey: string;
  readonly worldKey: string;
  readonly worldLabel: string;
  readonly bodyId: string | null;
  readonly atMs: number;
  readonly reason: string | null;
}

/** 会话结束事件（触发离场/断线异步记忆提炼）。 */
export interface PlaySessionEndEvent extends PlaySessionEvent {
  readonly trigger: 'leave' | 'disconnect';
}

/** 实体当前活跃世界（仅限进程内同步投影，供环境段按需渲染当前世界笔记）。 */
export interface ActiveWorldRef {
  readonly pluginId: string;
  readonly gameId: string;
  readonly saveKey: string;
  readonly worldKey: string;
  readonly worldLabel: string;
  readonly bodyId: string | null;
}

/** broker \u6240\u9700\u7684\u4f9d\u8d56\u3002**\u6ca1\u6709\u7b2c\u4e00\u5c42\u5185\u90e8\u4ef6**\u3002 */
export interface PlayBrokerDeps {
  /**
   * \u7b2c\u4e00\u5c42\u7684\u7a84\u6295\u5f71\u3002
   *
   * \u628a `PluginSystem` \u4f20\u8fdb\u8fd9\u4e2a\u5b57\u6bb5\u4f1a**\u7f16\u8bd1\u5931\u8d25**\u2014\u2014
   * \u5b83\u6ca1\u6709 `listJoinable` / `bindBody` / `bindingsOf` / `onLifecycle`\u3002
   * \u8fd9\u5c31\u662f\u300c\u4e0d\u5f97\u7a7f\u900f\u300d\u7684\u7b2c\u4e00\u9053\u95f8\u3002
   */
  readonly facade: PlayAdapterFacade;
  readonly saves: PlaySaveStore;
  readonly presence: UserPresence;
  /** \u53d6\u5f53\u524d\u65f6\u95f4\uff08\u6beb\u79d2\uff09\u3002 */
  readonly now: () => number;
  /** \u5b9e\u4f53\u662f\u5426\u5b58\u5728\uff08\u9632\u6b62\u7ed9\u5df2\u5220\u7684\u5b9e\u4f53\u5199\u5b58\u6863\uff09\u3002 */
  readonly entityExists?: (entityId: string) => boolean;
  /** \u5b9e\u4f53\u662f\u5426\u5904\u4e8e\u5220\u9664\u4e2d\uff08\u5220\u9664\u4e2d\u62d2\u7edd\u4e00\u5207\u5199\uff09\u3002 */
  readonly entityDeleting?: (entityId: string) => boolean;
  /**
   * \u53d6\u5b9e\u4f53\u7684\u663e\u793a\u540d\uff08`entity.config.displayName`\uff09\u3002
   *
   * ## \u4e3a\u4ec0\u4e48\u9700\u8981\u5b83
   *
   * \u5b9e\u4f53\u5728\u6e38\u620f\u91cc\u8be5\u53eb\u4ec0\u4e48\uff0c\u672c\u6765\u88ab\u5047\u8bbe\u6210\u300c\u53ea\u6709\u4eba\u77e5\u9053\u300d\u2014\u2014
   * \u4e8e\u662f\u6bcf\u4e2a\u5b9e\u4f53\u9996\u6b21\u73a9\u6e38\u620f\u90fd\u5f97\u5148\u7531\u4eba\u624b\u5de5\u914d\u4e00\u4e2a\u8d26\u53f7\u540d\uff0c
   * \u5426\u5219\u6c38\u8fdc\u62a5 `identity-missing`\u3002
   *
   * \u4f46\u5bf9**\u53ea\u9700 `username` \u4e00\u4e2a\u5b57\u6bb5**\u7684\u63d2\u4ef6\uff08\u5982 Minecraft \u79bb\u7ebf\u670d\uff09\uff0c
   * \u5b9e\u4f53\u81ea\u5df1\u7684\u540d\u5b57\u5c31\u662f\u6700\u81ea\u7136\u7684\u9ed8\u8ba4\u8eab\u4efd\u2014\u2014
   * \u4eba\u4e0d\u5e94\u8be5\u4e3a\u4e86\u8ba9\u5979\u8fdb\u53bb\u800c\u591a\u505a\u4e00\u6b65\u3002
   *
   * ## \u4e0d\u4f20\u65f6\u7684\u884c\u4e3a
   *
   * \u4fdd\u6301\u539f\u6837\uff1a\u65e0\u5b58\u6863\u8eab\u4efd\u5c31\u62a5 `identity-missing`\u3002
   * \u5373\u6709\u5355\u6d4b\uff08`tests/play-broker.mjs`（原 `tests/play-join-entry.mjs` 已退役，其分支覆盖并入 C35）\uff09\u6784\u9020 broker \u65f6\u4e0d\u4f20\u5b83\u3002
   */
  readonly entityDisplayName?: (entityId: string) => string | null;
  /** 保留用户名判定（可选）：防止实体自选或继承的名字与人类用户账号重名。 */
  readonly isReservedUsername?: (pluginId: string, username: string) => boolean | Promise<boolean>;
  /** 实体成功进入某世界后的窄回调（异步预加载当前世界功能笔记、开启高光缓冲）。 */
  readonly onSessionStart?: (event: PlaySessionEvent) => void | Promise<void>;
  /** 预激活会话后若 bindBody 或写盘失败，用于回滚高光缓冲（不触发离场提炼）。 */
  readonly onSessionAbort?: (entityId: string) => void;
  /** 实体主动离场或被动断线结束当前游玩会话后的窄回调（触发异步提炼）。 */
  readonly onSessionEnd?: (event: PlaySessionEndEvent) => void;
}

/** \u5b58\u6863\u8bfb\u53d6\u5931\u8d25\uff08\u574f\u5b58\u6863\uff09\u7684\u6807\u8bb0\u3002 */
export class PlayCorruptError extends Error {
  readonly saveKey: string;

  constructor(saveKey: string, message: string) {
    super(message);
    this.name = 'PlayCorruptError';
    this.saveKey = saveKey;
  }
}

/**
 * 加入前提在绑定窗口内被改写（例如人在连接建立期间配了身份）。
 *
 * 它不是一次「加入失败」：没有发生对外连接失败，也不应计入 `failStreak`。
 * 它只是说明本次取名所依据的快照已经不成，整笔撤回。
 */
export class PlayJoinSupersededError extends Error {
  readonly entityId: string;
  readonly pluginId: string;

  constructor(entityId: string, pluginId: string) {
    super(`加入前提已被改写：${entityId} / ${pluginId}`);
    this.name = 'PlayJoinSupersededError';
    this.entityId = entityId;
    this.pluginId = pluginId;
  }
}

/** 一份存档加上它对应的插件。 */
interface SaveEntry {
  readonly save: PlaySave;
  readonly plugin: PlayJoinablePlugin | null;
}

/** 加入成功时要一并原子落盘的身份。 */
interface PersistedIdentity {
  readonly values: Json;
  readonly secretRefs: Readonly<Record<string, string>>;
  /** 历史备注：`self-chosen`（实体自己取名）或 `default-display-name`（沿用显示名）。 */
  readonly note: string;
}

/** 按实体串行锁：防止同一实体的入场 / 离场 / 断线事件并发交错写脏存档或重复触发提炼。 */
class EntitySerialLock {
  readonly #tails = new Map<string, Promise<unknown>>();

  async run<T>(entityId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.#tails.get(entityId) ?? Promise.resolve();
    const start = prev.catch(() => undefined);
    const done = start.then(fn);
    const tail = done.catch(() => undefined);
    this.#tails.set(entityId, tail);
    try {
      return await done;
    } finally {
      if (this.#tails.get(entityId) === tail) {
        this.#tails.delete(entityId);
      }
    }
  }
}

/**
 * \u73a9\u6cd5\u4e2d\u95f4\u4ef6\u6838\u5fc3\u3002
 */
export class PlayBroker {
  readonly #deps: PlayBrokerDeps;
  readonly #activeWorlds = new Map<string, ActiveWorldRef>();
  readonly #entityLocks = new EntitySerialLock();

  constructor(deps: PlayBrokerDeps) {
    this.#deps = deps;
  }

  /** 同步查询实体当前处于哪份存档的哪个世界（未在世界内返回 null）。 */
  activeWorldOf(entityId: string): ActiveWorldRef | null {
    return this.#activeWorlds.get(entityId) ?? null;
  }

  // ============================================================
  // \u5bf9\u8c61\u63d0\u53d6
  // ============================================================

  /**
   * \u53d6\u5b9e\u4f53\u7684\u5f53\u524d\u60c5\u5883\u3002
   *
   * \u8fd9\u662f\u5b9e\u4f53\u6bcf\u56de\u5408\u90fd\u4f1a\u8c03\u7684\u4e1c\u897f\uff0c\u6240\u4ee5\u8981\u5feb\u3001\u4e0d\u8981\u4f27\u4e8b
   * \uff08\u4e0d\u5199\u76d8\u3001\u4e0d\u62c9\u8d77\u63d2\u4ef6\uff09\u3002
   */
  async situationOf(entityId: string): Promise<PlaySituation> {
    const presenceSnap = await this.#deps.presence.snapshot();
    const joinables = this.#deps.facade.listJoinable();
    const activeById = new Map(joinables.map((j) => [j.pluginId, j]));
    const entries = await this.#loadEntries(entityId, activeById);
    const reservedDisplayPlugins = await this.#collectReservedDisplayPlugins(entityId, joinables);

    const current = this.#resolveCurrent(entries);
    const offers = this.#buildOffers(
      entries,
      activeById,
      presenceSnap.current,
      current,
      entityId,
      reservedDisplayPlugins,
    );
    const revision = offersRevisionOf(offers);

    return {
      offersRevision: revision,
      current,
      offers,
      saves: entries.map((e) => ({
        gameId: e.save.gameId,
        label: e.save.pluginId,
        worldCount: e.save.worlds.length,
        lastJoinedAt: latestJoinAt(e.save),
      })),
      userPresenceNote: presenceSnap.freshnessNote,
      inclination: inclinationOf(entries, current, presenceSnap.current),
    };
  }

  // ============================================================
  // \u52a0\u5165 / \u9000\u51fa
  // ============================================================

  /**
   * \u53d7\u7406\u4e00\u6b21\u52a0\u5165\u8bf7\u6c42\u3002
   *
   * **\u53d7\u7406 \u2260 \u5b8c\u6210**\uff1a\u8fd9\u91cc\u53ea\u505a\u5b58\u6863\u4fa7\u7684\u80fd\u529b\u68c0\u67e5\u5e76\u8fd4\u56de\u300c\u5f00\u59cb\u4e86\u300d\uff0c
   * \u771f\u6b63\u7684\u8c03\u7528\u5728 `performJoin`\u3002\u53d7\u7406\u9636\u6bb5\u62d2\u7edd\u65f6**\u4e0d\u5199\u5b58\u6863**\u3002
   */
  async acceptJoin(entityId: string, spec: JoinSpec): Promise<PlayJoinAcceptResult> {
    const check = await this.#checkJoinable(entityId, spec);
    if (!check.ok) return { ok: false, reason: check.reason };

    const activeById = new Map(this.#deps.facade.listJoinable().map((j) => [j.pluginId, j]));
    const allEntries = await this.#loadEntries(entityId, activeById);
    const otherInWorld = allEntries.filter((e) => {
      const cur = e.save.current;
      if (cur.state !== 'in-world') return false;
      const sameTarget = e.save.saveKey === check.entry.save.saveKey && cur.worldKey === check.world.worldKey;
      return !sameTarget;
    });
    if (otherInWorld.length > 0 && !spec.replaceCurrent) {
      return { ok: false, reason: 'already-in-world' };
    }

    const resolved = await this.#resolveJoinIdentity(check.entry, entityId, spec);
    if (!resolved.ok) return { ok: false, reason: resolved.reason };

    return { ok: true, offerId: spec.offerId, state: 'joining' };
  }

  /**
   * \u771f\u6b63\u6267\u884c\u4e00\u6b21\u52a0\u5165\u3002
   *
   * \u4e09\u6b65\uff1a\u518d\u68c0\u67e5\u4e00\u904d\uff08\u9632\u6b62\u53d7\u7406\u4e0e\u6267\u884c\u4e4b\u95f4\u72b6\u6001\u53d8\u4e86\uff09\u2192 \u7ed1\u5b9a \u2192 \u5199\u5b58\u6863\u3002
   */
  async performJoin(
    entityId: string,
    spec: JoinSpec,
  ): Promise<
    | { readonly ok: true; readonly bodyId: string; readonly worldKey: string }
    | { readonly ok: false; readonly reason: string; readonly detail: string | null }
  > {
    return this.#entityLocks.run(entityId, async () => {
      const check = await this.#checkJoinable(entityId, spec);
      if (!check.ok) return { ok: false, reason: check.reason, detail: check.detail ?? null };

      const { entry, world } = check;

      // ---- 身份解析（必须先于任何存档写入）----
      //
      // 这两件事都不写存档：已在别处、没取名。先把它们报出来，实体才不会被白白踢下线。
      const activeById = new Map(this.#deps.facade.listJoinable().map((j) => [j.pluginId, j]));
      const allEntries = await this.#loadEntries(entityId, activeById);
      const otherInWorld = allEntries.filter((e) => {
        const cur = e.save.current;
        if (cur.state !== 'in-world') return false;
        const sameTarget = e.save.saveKey === entry.save.saveKey && cur.worldKey === world.worldKey;
        return !sameTarget;
      });
      // 已在别处不需要先去取名。
      if (otherInWorld.length > 0 && !spec.replaceCurrent) {
        const first = otherInWorld[0]!;
        const curWorld = first.save.current.state === 'idle' ? null : first.save.current.worldKey;
        return { ok: false, reason: 'already-in-world', detail: curWorld };
      }

      const address = world.address;
      const idRes = await this.#resolveJoinIdentity(entry, entityId, spec);
      if (!idRes.ok) {
        return { ok: false, reason: idRes.reason, detail: idRes.detail };
      }
      const { identity, stored, chosen } = idRes;

      // 换世界：身份已解析通过，现在才真的离开旧世界。
      // 注意：这一步**不可回滚**。之后若 bind 或写存档失败，新加入会撤回，
      // 但旧世界已经离场了。要真正恢复就得重新 bind 一次旧世界；
      // 失败路径上再叠一次真实重连不划算，因此这里不恢复。
      if (otherInWorld.length > 0) {
        for (const oldEntry of otherInWorld) {
          await this.#performLeaveUnlocked(entityId, {
            saveKey: oldEntry.save.saveKey,
            reason: '\u6362\u4e16\u754c',
          });
        }
      }

      // 在 bindBody 之前预激活活跃世界投影、高光缓冲与世界功能笔记缓存，
      // 消除连接建立瞬间首批 observation/turn 读不到世界笔记与漏记缓冲的竞态窗口；
      // 若 bindBody 或存档写入失败，完整回滚（不触发离场提炼）。
      const prevActiveRef = this.#activeWorlds.get(entityId);
      const preActiveRef: ActiveWorldRef = Object.freeze({
        pluginId: entry.save.pluginId,
        gameId: entry.save.gameId,
        saveKey: entry.save.saveKey,
        worldKey: world.worldKey,
        worldLabel: world.label,
        bodyId: null,
      });
      this.#activeWorlds.set(entityId, preActiveRef);
      try {
        await this.#deps.onSessionStart?.({
          entityId,
          pluginId: preActiveRef.pluginId,
          gameId: preActiveRef.gameId,
          saveKey: preActiveRef.saveKey,
          worldKey: preActiveRef.worldKey,
          worldLabel: preActiveRef.worldLabel,
          bodyId: null,
          atMs: this.#deps.now(),
          reason: null,
        });
      } catch {
        // 会话预激活钩子异常不得阻断入场
      }

      const rollbackPreArm = (): void => {
        if (prevActiveRef === undefined) this.#activeWorlds.delete(entityId);
        else this.#activeWorlds.set(entityId, prevActiveRef);
        try {
          this.#deps.onSessionAbort?.(entityId);
        } catch {
          // 回滚清理异常忽略
        }
      };

      // 实体级配置：按当前有效 Schema 清洗后透传。
      // 清洗（读宽）而非校验——旧存档里残留的过期键不该阻止进服；
      // 插件拿到的只该是它 schema 里声明过的东西。
      const entityConfigForJoin = await this.#resolveEntityConfigForJoin(
        entityId,
        entry.save,
        activeById,
      );

      const bind = await this.#deps.facade.bindBody({
        entityId,
        pluginId: entry.save.pluginId,
        address,
        identity,
        ...(entityConfigForJoin === undefined ? {} : { entityConfig: entityConfigForJoin }),
      });

      if (!bind.ok) {
        rollbackPreArm();
        await this.#recordJoinFailure(entityId, entry.save, world.worldKey, bind.reason);
        return { ok: false, reason: bind.reason, detail: bind.detail };
      }

      // 二次复核：若实体在 bindBody 异步连接期间被标记删除，立即回滚并解绑，绝不向 deleting 实体落盘
      if (this.#deps.entityDeleting?.(entityId) === true) {
        rollbackPreArm();
        await this.#deps.facade.unbindBody(entityId, entry.save.pluginId).catch(() => undefined);
        return { ok: false, reason: 'entity-deleting', detail: null };
      }

      try {
        await this.#recordJoinSuccess(
          entityId,
          entry.save,
          world,
          bind.bodyId,
          // 无论本次是否写新身份，都在 update 闭包内用期望快照重校未被并发改写/删除。
          stored === null ? ({} as Json) : stored,
          entry.save.identity.secretRefs,
          // 只有两种情形需要写身份：本次显式取/改了名，或本次才根据显示名定下身份。
          // 存档已有身份且本次没传名字时不写（日常重连不应改存档）。
          chosen || stored === null
            ? {
                values: identity,
                secretRefs: entry.save.identity.secretRefs,
                note: chosen ? 'self-chosen' : 'default-display-name',
              }
            : null,
        );
      } catch (err) {
        rollbackPreArm();
        await this.#deps.facade.unbindBody(entityId, entry.save.pluginId).catch(() => undefined);
        if (err instanceof PlayJoinSupersededError) {
          // 身份在绑定窗口内被改写：本次加入已整笔撤回。
          // 这不是一次加入失败，不记 `failStreak`，也不进冷却。
          return { ok: false, reason: 'join-superseded', detail: null };
        }
        throw err;
      }

      this.#activeWorlds.set(
        entityId,
        Object.freeze({
          ...preActiveRef,
          bodyId: bind.bodyId,
        }),
      );

      return { ok: true, bodyId: bind.bodyId, worldKey: world.worldKey };
    });
  }

  /** \u79bb\u5f00\u5f53\u524d\u4e16\u754c\u3002 */
  /**
   * 按**地址**加入一个世界。
   *
   * 为什么需要这个方法：`performJoin` 要 `offerId` / `worldKey`，
   * 那些是**存档内部的标识**，人不可能知道也不应该知道。
   * 人手里只有「服务器 127.0.0.1:25565」这样的东西。
   *
   * 这里把地址对到世界簿里的条目（没有就先登记），再调 `performJoin`。
   * 两条路都归到同一个 `performJoin`，所以存档写法、失败记录、
   * 冷却都一致。
   */
  async joinByAddress(
    entityId: string,
    input: {
      readonly pluginId: string;
      readonly address: Readonly<Record<string, unknown>>;
      /**
       * 身份（如 `{ username: 'Wisp' }`）。
       *
       * 为什么要人给：实体自己**不可能知道**它在这个游戏里该叫什么。
       * 那是一个外部事实（账号已存在、名字被人认得）。
       *
       * 不给时用存档里已有的身份；两边都没有就报 `identity-missing`。
       */
      readonly identity?: Readonly<Record<string, unknown>>;
      readonly label?: string;
      readonly replaceCurrent?: boolean;
      readonly manualUserJoin?: boolean;
    },
  ): Promise<
    | { readonly ok: true; readonly bodyId: string; readonly worldKey: string }
    | { readonly ok: false; readonly reason: string; readonly detail: string | null }
  > {
    const joinable = this.#deps.facade.listJoinable().find((j) => j.pluginId === input.pluginId);
    if (joinable === undefined) {
      return { ok: false, reason: 'not-joinable', detail: '插件未声明 join 段' };
    }

    // 地址先过插件自己的 schema（不合法就不要写进世界簿）
    const verdict = this.#deps.facade.validateAddress(input.pluginId, input.address as never);
    if (!verdict.ok) {
      return { ok: false, reason: 'address-invalid', detail: verdict.ok ? null : verdict.detail };
    }

    const activeById = new Map(this.#deps.facade.listJoinable().map((j) => [j.pluginId, j]));
    const entries = await this.#loadEntries(entityId, activeById);
    const entry = entries.find((e) => e.save.pluginId === input.pluginId);
    // 没存档就**建一份**。
    //
    // 实体第一次玩某个游戏时就是没存档——那是常态，不是错误。
    // 报 `no-save` 会让「人让实体进游戏」永远需要先跑一次别的入口。
    let actual = entry;
    if (actual === undefined) {
      const fresh = await this.#deps.saves.ensure(
        entityId,
        input.pluginId,
        gameIdOfJoinable(joinable),
        joinable.saveKey,
      );
      actual = { save: fresh, plugin: joinable };
    }

    const worldKey = worldKeyOfAddress(input.address);
    const known = actual.save.worlds.find((w) => w.worldKey === worldKey);

    if (known === undefined) {
      // 人显式给了地址，那就把它登记进世界簿
      await this.#deps.saves.update(
        entityId,
        actual.save.pluginId,
        actual.save.gameId,
        actual.save.saveKey,
        (s) => ({
          ...s,
          worlds: pushWorld(s.worlds, {
            worldKey,
            label: input.label && input.label.trim() !== '' ? input.label.trim() : labelOfAddress(input.address),
            address: input.address as never,
            addressDigest: worldKey,
            origin: 'user-declared',
            firstSeenAt: new Date(this.#deps.now()).toISOString(),
            lastJoinAttemptAt: null,
            lastJoinResult: null,
            lastJoinedAt: null,
            joinCount: 0,
            failStreak: 0,
          }),
        }),
      );
    }

    // 人给了身份就写进存档（覆盖旧值——人的指定优先）。
    //
    // 这一步必须在 `performJoin` 之前：后者会拿存档里的身份
    // 去绑身体，没身份就直接报 `identity-missing`。
    if (input.identity !== undefined) {
      const next = await this.#deps.saves.update(
        entityId,
        actual.save.pluginId,
        actual.save.gameId,
        actual.save.saveKey,
        (s) => ({ ...s, identity: { values: input.identity as never, secretRefs: {} } }),
      );
      actual = { save: next, plugin: actual.plugin };
    }

    return this.performJoin(entityId, {
      offerId: offerIdOf(input.pluginId, worldKey),
      pluginId: input.pluginId,
      saveKey: actual.save.saveKey,
      worldKey,
      replaceCurrent: input.replaceCurrent === true,
      ...(input.manualUserJoin === true ? { manualUserJoin: true } : {}),
    });
  }

  /**
   * 人工一键进入世界：在内核内自动解析目标世界（不向界面泄露原始地址与身份）。
   *
   * 解析优先级：
   *   1. 当前有效的用户上报位置（`presence.current`）
   *   2. 实体存档中最近成功加入/尝试过的已知世界（所属插件仍活跃）
   *   3. 过期但保留在盘上的最后一次用户上报位置（`presence.stored`）
   */
  async joinDefaultWorld(
    entityId: string,
    input?: {
      readonly pluginId?: string;
      readonly identity?: Readonly<Record<string, unknown>>;
      readonly replaceCurrent?: boolean;
    },
  ): Promise<
    | {
        readonly ok: true;
        readonly bodyId: string;
        readonly worldKey: string;
        readonly pluginId: string;
        readonly worldLabel: string;
      }
    | { readonly ok: false; readonly reason: string; readonly detail: string | null }
  > {
    if (this.#deps.entityExists !== undefined && !this.#deps.entityExists(entityId)) {
      return { ok: false, reason: 'no-such-entity', detail: null };
    }
    if (this.#deps.entityDeleting !== undefined && this.#deps.entityDeleting(entityId)) {
      return { ok: false, reason: 'entity-deleting', detail: null };
    }

    const activeJoinables = this.#deps.facade.listJoinable().filter((j) => j.active);
    const activeById = new Map(activeJoinables.map((j) => [j.pluginId, j]));
    const filterPluginId = input?.pluginId;
    const matchesPlugin = (pid: string): boolean =>
      activeById.has(pid) && (filterPluginId === undefined || pid === filterPluginId);

    const presenceSnap = await this.#deps.presence.snapshot();
    const isAddrObj = (v: unknown): v is Record<string, unknown> =>
      v !== null && typeof v === 'object' && !Array.isArray(v);

    let chosen: {
      readonly pluginId: string;
      readonly address: Record<string, unknown>;
      readonly label: string;
    } | null = null;

    if (
      presenceSnap.current !== null &&
      matchesPlugin(presenceSnap.current.pluginId) &&
      isAddrObj(presenceSnap.current.address)
    ) {
      chosen = {
        pluginId: presenceSnap.current.pluginId,
        address: presenceSnap.current.address,
        label: presenceSnap.current.label,
      };
    }

    if (chosen === null) {
      const entries = await this.#loadEntries(entityId, activeById);
      let bestAt = '';
      for (const entry of entries) {
        if (!matchesPlugin(entry.save.pluginId)) continue;
        for (const w of entry.save.worlds) {
          if (!isAddrObj(w.address)) continue;
          const stamp = w.lastJoinedAt ?? w.lastJoinAttemptAt ?? w.firstSeenAt;
          if (chosen === null || stamp > bestAt) {
            bestAt = stamp;
            chosen = {
              pluginId: entry.save.pluginId,
              address: w.address,
              label: w.label,
            };
          }
        }
      }
    }

    if (
      chosen === null &&
      presenceSnap.stored !== null &&
      matchesPlugin(presenceSnap.stored.pluginId) &&
      isAddrObj(presenceSnap.stored.address)
    ) {
      chosen = {
        pluginId: presenceSnap.stored.pluginId,
        address: presenceSnap.stored.address,
        label: presenceSnap.stored.label,
      };
    }

    if (chosen === null) {
      return {
        ok: false,
        reason: 'no-known-world',
        detail: '还没有可进入的世界，请先在「世界」页面填写服务器地址并点击「告诉实体我在这里」',
      };
    }

    const r = await this.joinByAddress(entityId, {
      pluginId: chosen.pluginId,
      address: chosen.address,
      label: chosen.label,
      ...(input?.identity === undefined ? {} : { identity: input.identity }),
      replaceCurrent: input?.replaceCurrent === true,
      manualUserJoin: true,
    });
    if (!r.ok) return r;
    return {
      ok: true,
      bodyId: r.bodyId,
      worldKey: r.worldKey,
      pluginId: chosen.pluginId,
      worldLabel: chosen.label,
    };
  }

  async performLeave(entityId: string, spec: { saveKey?: string; reason: string | null }): Promise<PlayLeaveResult> {
    return this.#entityLocks.run(entityId, () => this.#performLeaveUnlocked(entityId, spec));
  }

  async #performLeaveUnlocked(
    entityId: string,
    spec: { saveKey?: string; reason: string | null },
  ): Promise<PlayLeaveResult> {
    const activeById = new Map(this.#deps.facade.listJoinable().map((j) => [j.pluginId, j]));
    const entries = await this.#loadEntries(entityId, activeById);

    const target =
      spec.saveKey === undefined
        ? entries.find((e) => e.save.current.state === 'in-world' || e.save.current.state === 'leaving')
        : entries.find((e) => e.save.saveKey === spec.saveKey);

    if (target === undefined) {
      return { ok: false, reason: 'not-in-world' };
    }
    if (target.save.current.state === 'idle') {
      return { ok: false, reason: 'not-in-world' };
    }

    const prevCurrent = target.save.current;
    const prevWorldKey = prevCurrent.worldKey;
    const prevBodyId = prevCurrent.bodyId;
    const prevWorldLabel =
      target.save.worlds.find((w) => w.worldKey === prevWorldKey)?.label ?? prevWorldKey;

    if (spec.reason !== null) {
      await this.#deps.facade.unbindBody(entityId, target.save.pluginId, spec.reason);
    } else {
      await this.#deps.facade.unbindBody(entityId, target.save.pluginId);
    }

    const activeNow = this.#activeWorlds.get(entityId);
    if (activeNow !== undefined && activeNow.saveKey === target.save.saveKey) {
      this.#activeWorlds.delete(entityId);
    }

    const leaveAtMs = this.#deps.now();
    let actuallyLeft = false;
    await this.#deps.saves.update(
      entityId,
      target.save.pluginId,
      target.save.gameId,
      target.save.saveKey,
      (s) => {
        if (s.current.state === 'idle') return s;
        actuallyLeft = true;
        return {
          ...s,
          current: IDLE_CURRENT,
          history: pushHistory(s.history, {
            at: new Date(leaveAtMs).toISOString(),
            kind: 'leave',
            worldKey: s.current.worldKey,
            result: null,
            note: spec.reason,
          }),
        };
      },
    );

    if (!actuallyLeft) {
      return { ok: false, reason: 'not-in-world' };
    }

    try {
      this.#deps.onSessionEnd?.({
        entityId,
        pluginId: target.save.pluginId,
        gameId: target.save.gameId,
        saveKey: target.save.saveKey,
        worldKey: prevWorldKey,
        worldLabel: prevWorldLabel,
        bodyId: prevBodyId,
        atMs: leaveAtMs,
        reason: spec.reason,
        trigger: 'leave',
      });
    } catch {
      // 提炼通知异常不得影响离场返回
    }

    return { ok: true };
  }

  /**
   * 实体标记删除时清理内存活跃世界投影并解绑已绑身体（不触发提炼、不向 deleting 实体写新存档）。
   *
   * **必须同时把存档 `current` 复位为 idle**。只解绑身体、删 `#activeWorlds`
   * 而把存档留在 `in-world`，会造出一个「存档说在世界里、实际没有任何身体」
   * 的谎言态，而它会在恢复之后继续骗人：
   *
   *   - `play.status` 会照着存档报「在玩 X」，用户看到的是一个不存在的连接；
   *   - `play_join_world` 对同一世界会以 `already-in-world` 被拒，用户彻底卡住；
   *   - `hasActiveWorld` 为 false，play 自主性因此永不自愈。
   *
   * 这里写一次 `leave` 历史（`note` 标明来自实体删除），与「身体事件导致
   * 断开」那条路径同构，用户在世界历史里能看清发生了什么。
   */
  async detachDeletingEntity(entityId: string): Promise<void> {
    await this.#entityLocks.run(entityId, async () => {
      const active = this.#activeWorlds.get(entityId);
      this.#activeWorlds.delete(entityId);
      if (active !== undefined) {
        await this.#deps.facade.unbindBody(entityId, active.pluginId, 'entity-deleting').catch(() => undefined);
      }
      for (const binding of this.#deps.facade.bindingsOf(entityId)) {
        await this.#deps.facade.unbindBody(entityId, binding.pluginId, 'entity-deleting').catch(() => undefined);
      }

      // 存档复位：这一步是「恢复后能不能正常玩」的关键，不是收尾装饰。
      const activeById = new Map(this.#deps.facade.listJoinable().map((j) => [j.pluginId, j]));
      const entries = await this.#loadEntries(entityId, activeById);
      const leaveAtMs = this.#deps.now();
      const leaveAtIso = new Date(leaveAtMs).toISOString();
      for (const entry of entries) {
        if (entry.save.current.state === 'idle') continue;
        await this.#deps.saves
          .update(entityId, entry.save.pluginId, entry.save.gameId, entry.save.saveKey, (s) => {
            if (s.current.state === 'idle') return s;
            return {
              ...s,
              current: IDLE_CURRENT,
              history: pushHistory(s.history, {
                at: leaveAtIso,
                kind: 'leave',
                worldKey: s.current.worldKey,
                result: null,
                note: '实体移入回收站',
              }),
            };
          })
          .catch(() => undefined);
      }
    });
  }

  /**
   * \u91cd\u542f\u540e\u6062\u590d\uff1a\u5bf9\u6bcf\u4efd\u300c\u5728\u4e16\u754c\u91cc\u4e14\u7b56\u7565\u5141\u8bb8\u91cd\u8fde\u300d\u7684\u5b58\u6863\u91cd\u8d70\u4e00\u6b21\u52a0\u5165\u3002
   *
   * \u5df2\u7ecf\u6d3b\u7740\u7684\u4e0d\u91cd\u590d\u7ed1\u3002
   */
  async restore(entityId: string): Promise<{ readonly restored: number; readonly skipped: number }> {
    const activeById = new Map(this.#deps.facade.listJoinable().map((j) => [j.pluginId, j]));
    const entries = await this.#loadEntries(entityId, activeById);

    let restored = 0;
    let skipped = 0;
    for (const entry of entries) {
      const cur = entry.save.current;
      if (cur.state !== 'in-world') continue;
      if (!entry.save.policy.rejoinOnRestart) {
        skipped += 1;
        continue;
      }
      if (this.#deps.facade.isBindingLive(entityId, entry.save.pluginId)) {
        skipped += 1;
        continue;
      }
      const world = entry.save.worlds.find((w) => w.worldKey === cur.worldKey);
      if (world === undefined) {
        skipped += 1;
        continue;
      }
      const r = await this.performJoin(entityId, {
        offerId: 'restore',
        pluginId: entry.save.pluginId,
        saveKey: entry.save.saveKey,
        worldKey: world.worldKey,
        replaceCurrent: false,
        // **恢复不是发起新尝试。**
        //
        // 冷却的目的是阻止实体反复重试；而 restore 是内核刚启动、
        // 恢复上次留下的状态，不应被上次的时间戳阻碍。
        // 不绕过的话，重启后短时间内存档说“在世界里”、身体却不在，
        // 会一直卡到冷却结束才恢复——这期间实体是个空壳。
        bypassCooldown: true,
      });
      if (r.ok) restored += 1;
      else skipped += 1;
    }
    return { restored, skipped };
  }

  /**
   * 内核启动时清理上次异常退出遗留的陈旧「在世界里」状态（重置为 `idle`，不自动进服）。
   *
   * 避免桌面端重启后伙伴未经用户指示就自动钻进游戏，或界面假报「正在世界里」而实际并未连服。
   */
  async reconcileStaleOnStartup(entityId: string): Promise<{ readonly reset: number }> {
    return this.#entityLocks.run(entityId, async () => {
      const activeById = new Map(this.#deps.facade.listJoinable().map((j) => [j.pluginId, j]));
      const entries = await this.#loadEntries(entityId, activeById);
      let reset = 0;
      const nowIso = new Date(this.#deps.now()).toISOString();
      for (const entry of entries) {
        const cur = entry.save.current;
        if (cur.state === 'idle') continue;
        if (this.#deps.facade.isBindingLive(entityId, entry.save.pluginId)) continue;
        const activeNow = this.#activeWorlds.get(entityId);
        if (activeNow !== undefined && activeNow.saveKey === entry.save.saveKey) {
          this.#activeWorlds.delete(entityId);
        }
        const staleWorldKey = cur.worldKey;
        await this.#deps.saves.update(
          entityId,
          entry.save.pluginId,
          entry.save.gameId,
          entry.save.saveKey,
          (s) => ({
            ...s,
            current: IDLE_CURRENT,
            history: [
              {
                at: nowIso,
                kind: 'leave' as const,
                worldKey: staleWorldKey,
                result: null,
                note: '内核重启重置为未入场',
              },
              ...s.history,
            ].slice(0, MAX_HISTORY_PER_SAVE),
          }),
        );
        reset += 1;
      }
      return { reset };
    });
  }

  /**
   * 处理一条身体事件（由第一层 `onBodyEvent` 推来）。
   *
   * 为什么第二层必须知道：身体没了、存档就不能再说「我在那个世界里」。
   * 不处理的话，会出现三个后果：
   *
   *   1. 存档说谎（current 还是 in-world）
   *   2. 实体不知道自己不在世界里，不会重新决策
   *   3. 再次加入会撞 already-bound
   *
   * `restored` / `rebound` 也要处理，但**不能擅自把 idle 改回 in-world**——
   * 那会让存档变成「谁说都算」。只有当存档本身还记着
   * 这个世界（current 仍指向它）时，才把状态修正回 `in-world`。
   */
  async onBodyEvent(event: {
    readonly entityId: string;
    readonly pluginId: string | null;
    readonly kind: string;
  }): Promise<{ readonly changed: boolean; readonly reason: string }> {
    const lost = event.kind === 'lost' || event.kind === 'died';
    const restored = event.kind === 'restored' || event.kind === 'rebound';

    if (!lost && !restored) {
      // halted / unhalted 不影响「在不在世界里」
      return { changed: false, reason: '不影响位置' };
    }

    return this.#entityLocks.run(event.entityId, async () => {
      const activeById = new Map(this.#deps.facade.listJoinable().map((j) => [j.pluginId, j]));
      const entries = await this.#loadEntries(event.entityId, activeById);

      // 只处理「已知插件」的存档；pluginId 为 null 时按 entityId 匹配所有
      const target =
        event.pluginId === null
          ? entries.find((e) => e.save.current.state !== 'idle')
          : entries.find((e) => e.save.pluginId === event.pluginId);

      if (target === undefined) return { changed: false, reason: '无对应存档' };

      const cur = target.save.current;

      if (lost) {
        if (cur.state === 'idle') {
          // 存档本来就说不在，没什么可改的
          return { changed: false, reason: '已不在世界' };
        }
        const disconnectAtMs = this.#deps.now();
        const nowIso = new Date(disconnectAtMs).toISOString();
        const worldKey = cur.worldKey;
        const bodyId = cur.bodyId;
        const worldLabel = target.save.worlds.find((w) => w.worldKey === worldKey)?.label ?? worldKey;
        const activeNow = this.#activeWorlds.get(event.entityId);
        if (activeNow !== undefined && activeNow.saveKey === target.save.saveKey) {
          this.#activeWorlds.delete(event.entityId);
        }
        let actuallyTransitioned = false;
        await this.#deps.saves.update(
          event.entityId,
          target.save.pluginId,
          target.save.gameId,
          target.save.saveKey,
          (s) => {
            if (s.current.state === 'idle') return s;
            actuallyTransitioned = true;
            return {
              ...s,
              current: IDLE_CURRENT,
              history: pushHistory(s.history, {
                at: nowIso,
                kind: 'leave',
                worldKey: s.current.worldKey,
                result: null,
                note: `身体事件：${event.kind}`,
              }),
            };
          },
        );
        if (!actuallyTransitioned) {
          return { changed: false, reason: '已不在世界' };
        }
        try {
          this.#deps.onSessionEnd?.({
            entityId: event.entityId,
            pluginId: target.save.pluginId,
            gameId: target.save.gameId,
            saveKey: target.save.saveKey,
            worldKey,
            worldLabel,
            bodyId,
            atMs: disconnectAtMs,
            reason: `身体事件：${event.kind}`,
            trigger: 'disconnect',
          });
        } catch {
          // 会话结束钩子异常不得阻断身体事件处理
        }
        return { changed: true, reason: `已标记不在世界（${event.kind}）` };
      }

      // restored / rebound：**只在存档仍记得这个世界时**才修正回 in-world。
      // 否则就是「插件说世界回来了，但我存档里没这回事」——
      // 那时应该由实体重新决策，而不是存储层替它做主。
      if (cur.state === 'in-world') {
        return { changed: false, reason: '已在世界' };
      }
      return {
        changed: false,
        reason: `身体恢复（${event.kind}）但存档不在世界，留给实体重新决策`,
      };
    });
  }

  /**
   * 插件整体失活/重启时（由第一层 `PluginFacade.onLifecycle` 驱动），
   * 将该插件下仍在世界中的实体统一标记离场并触发被动断线提炼。
   */
  async onPluginDeactivated(pluginId: string): Promise<number> {
    const affected: string[] = [];
    for (const [entityId, ref] of this.#activeWorlds.entries()) {
      if (ref.pluginId === pluginId) affected.push(entityId);
    }
    let transitioned = 0;
    for (const entityId of affected) {
      const r = await this.onBodyEvent({ entityId, pluginId, kind: 'lost' }).catch(() => ({
        changed: false,
        reason: 'failed',
      }));
      if (r.changed) transitioned += 1;
    }
    return transitioned;
  }

  /**
   * 把一个 offerId 解析成具体的（插件, 存档, 世界）三元组。
   *
   * 为什么需要它：`PlaySituation` 里的 offer 已脱敏（只有 offerId 与标签），
   * 而真正执行加入时要拿到 pluginId 与 worldKey。
   *
   * 这个方法**不应被实体直接调**——它只给装配层用。
   */
  async resolveOfferTarget(
    entityId: string,
    offerId: string,
  ): Promise<{ pluginId: string; saveKey: string; worldKey: string } | null> {
    const activeById = new Map(this.#deps.facade.listJoinable().map((j) => [j.pluginId, j]));
    const entries = await this.#loadEntries(entityId, activeById);

    // 先找已落盘的世界簿
    for (const entry of entries) {
      for (const world of entry.save.worlds) {
        if (offerIdOf(entry.save.pluginId, world.worldKey) === offerId) {
          return {
            pluginId: entry.save.pluginId,
            saveKey: entry.save.saveKey,
            worldKey: world.worldKey,
          };
        }
      }
    }

    // **再找「用户所在但尚未落盘」的世界。**
    //
    // 这是首次入服的必经之路：实体还没有这个世界的存档，
    // 所以世界簿里查不到。但 `#buildOffers` 已经为它生成了候选
    // （`knownInSave: false`），这里必须能解析出来，否则
    // 「看得见候选却点不动」。
    const presenceSnap = await this.#deps.presence.snapshot();
    const userAt = presenceSnap.current;
    if (userAt !== null) {
      if (offerIdOf(userAt.pluginId, userAt.addressDigest) === offerId) {
        const plugin = activeById.get(userAt.pluginId);
        if (plugin !== undefined && plugin.active) {
          return {
            pluginId: userAt.pluginId,
            saveKey: plugin.saveKey,
            worldKey: userAt.addressDigest,
          };
        }
      }
    }

    return null;
  }

  // ============================================================
  // \u5185\u90e8
  // ============================================================

  /** \u8f7d\u5165\u5b9e\u4f53\u7684\u6240\u6709\u5b58\u6863\uff08\u6362\u6210\u53ef\u52a0\u5165\u63d2\u4ef6\u89c6\u89d2\uff09\u3002 */
  async #loadEntries(entityId: string, activeById: Map<string, PlayJoinablePlugin>): Promise<SaveEntry[]> {
    const summaries = await this.#deps.saves.listSaves(entityId);
    const out: SaveEntry[] = [];
    for (const s of summaries) {
      const plugin = activeById.get(s.pluginId) ?? null;
      const gameId = plugin !== null ? gameIdOfJoinable(plugin) : s.gameId;
      const r = await this.#deps.saves.read(entityId, s.pluginId, gameId, s.saveKey);
      out.push({ save: r.save, plugin });
    }
    // \u6309 saveKey \u6392\u5e8f\uff0c\u4fdd\u8bc1\u8f93\u51fa\u7a33\u5b9a\uff08\u4e0d\u4f9d\u8d56 readdir \u987a\u5e8f\uff09
    out.sort((a, b) => (a.save.saveKey < b.save.saveKey ? -1 : a.save.saveKey > b.save.saveKey ? 1 : 0));
    return out;
  }

  /**
   * 取出该实体在该插件下的实体配置，并按当前 Schema 清洗后交给 `bindBody`。
   *
   * 三条口径：
   * - 插件**没声明**任何实体配置 Schema → 返回 `undefined`，`join()` 收不到这个键，
   *   既有插件行为完全不变。
   * - Schema 解析失败（回调抛错/超时/非法）→ 也只返回 `undefined`。配置读不出来
   *   不该阻断进服；插件会在没有配置的情况下用默认值，比直接拒绝进场更合理。
   * - 有可用 Schema → 按它剥掉过期顶层键（读宽），把剩下的交给插件。
   */
  async #resolveEntityConfigForJoin(
    entityId: string,
    save: PlaySave,
    activeById: ReadonlyMap<string, PlayJoinablePlugin>,
  ): Promise<Json | undefined> {
    const plugin = activeById.get(save.pluginId);
    if (plugin === undefined) return undefined;
    if (plugin.entityConfigSchema === undefined && plugin.getEntityConfigSchema === undefined) {
      return undefined;
    }

    // 这里拿不到完整 GameAdapter，只有 facade 透出的 joinable 视图。
    // resolveEntityConfigSchema 只用到这两个成员，构造一个最小替身即可。
    const adapterLike = {
      getEntityConfigSchema: plugin.getEntityConfigSchema,
      entityConfigSchema: plugin.entityConfigSchema,
    } as unknown as Parameters<typeof resolveEntityConfigSchema>[0];

    let schema: JsonSchema | null = null;
    let resolvedOk = false;
    try {
      const resolved = await resolveEntityConfigSchema(adapterLike, entityId);
      schema = resolved.schema;
      // 解析失败（回调抛错/超时/Schema 非法）时不硬塞一个空对象：
      // `join()` 的入参文档明确写「字段缺省即无配置」，而 `{}` 会让
      // `'entityConfig' in input` 为 true —— 插件据此判断会与文档相反。
      // 读不出配置就不传，让插件走它自己的默认值。
      if (resolved.error !== null) return undefined;
      resolvedOk = true;
    } catch {
      // resolveEntityConfigSchema 内部已吞掉绝大多数异常；这层是最后兜底。
      return undefined;
    }

    // `schema === null` 且无错：动态回调明确返回「该实体当前无需配置」是合法成功态，
    // 但此时也没有可依据的字段清单 —— 同样不该传这个键。
    // （否则会退化成「传一个清洗后的空对象/全量键对象」，与上面同一处矛盾。）
    if (!resolvedOk || schema === null) return undefined;

    const raw = save.entityConfig?.[save.pluginId];
    const stored = raw !== null && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, Json>)
      : {};
    const sanitized = sanitizeEntityConfig(stored, schema);
    return sanitized.config;
  }

  /** \u89e3\u6790\u5f53\u524d\u6240\u5728\uff08\u53ea\u5411\u5b9e\u4f53\u62a5\u544a\u5b83\u5728\u54ea\u4e2a offer \u91cc\uff09\u3002 */
  #resolveCurrent(entries: readonly SaveEntry[]): PlaySituation['current'] {
    for (const e of entries) {
      const cur = e.save.current;
      if (cur.state === 'idle') continue;
      const world = e.save.worlds.find((w) => w.worldKey === cur.worldKey);
      if (world === undefined) continue;
      return {
        offerId: offerIdOf(e.save.pluginId, world.worldKey),
        label: world.label,
        state: cur.state,
      };
    }
    return null;
  }

  /** \u6784\u9020\u5019\u9009\u4e16\u754c\u5217\u8868\u3002 */
  #buildOffers(
    entries: readonly SaveEntry[],
    activeById: ReadonlyMap<string, PlayJoinablePlugin>,
    userAt: PresenceRecord | null,
    current: PlaySituation['current'],
    entityId: string,
    reservedDisplayPlugins: ReadonlySet<string>,
  ): PlayOffer[] {
    const nowMs = this.#deps.now();
    const out: PlayOffer[] = [];

    for (const entry of entries) {
      for (const world of entry.save.worlds) {
        const isUserHere =
          userAt !== null &&
          userAt.pluginId === entry.save.pluginId &&
          userAt.addressDigest === world.addressDigest;

        const selfIsHere = current !== null && current.offerId === offerIdOf(entry.save.pluginId, world.worldKey);

        const block = this.#blockedReasonOf(
          entry,
          world,
          nowMs,
          isUserHere,
          entityId,
          false,
          reservedDisplayPlugins,
        );
        const needsUsername =
          block === null && this.#needsUsernameFor(entry, entityId, reservedDisplayPlugins);

        out.push({
          offerId: offerIdOf(entry.save.pluginId, world.worldKey),
          label: world.label,
          gameId: entry.save.gameId,
          userIsHere: isUserHere,
          selfIsHere,
          knownInSave: true,
          joinable: block === null,
          blockedReason: block,
          lastJoinResult: world.lastJoinResult,
          joinCount: world.joinCount,
          ...(needsUsername
            ? {
                needsUsername: true,
                ...(entry.plugin === null
                  ? {}
                  : { usernameHint: this.#usernameRuleHintOf(entry.plugin) }),
              }
            : {}),
        });
      }
    }

    // \u7528\u6237\u5728\u7684\u4f46\u5b58\u6863\u91cc\u6ca1\u6709\u7684\u4e16\u754c\uff0c\u4e5f\u8981\u4f5c\u4e3a\u5019\u9009\u5217\u51fa\u6765\u3002
    // **\u4ec5\u5c55\u793a\u4e0d\u843d\u76d8**\uff1a\u771f\u6b63\u53d1\u751f\u52a0\u5165\u5c1d\u8bd5\u65f6\u624d\u5199\u4e16\u754c\u7c3f\u3002
    if (userAt !== null) {
      const hasAlready = out.some((o) => o.userIsHere && o.knownInSave);

      if (!hasAlready) {
        // **用 activeById 查插件**，不是 `entries`。
        //
        // `entries` 只含「已有存档」的游戏。实体第一次听说这个世界时
        // 根本没有存档，于是 `entries.find(...)` 必然为 undefined，
        // 整块候选**根本不生成**——用户明明在某个世界，实体却看不到它。
        const plugin = activeById.get(userAt.pluginId) ?? null;

        if (plugin !== null && plugin.active) {
          // 优先复用同插件已有存档（可能已定过身份或设了策略），没有存档时才回落 emptySave。
          const pluginGameId = gameIdOfJoinable(plugin);
          const existing = entries.find((e) => e.save.pluginId === userAt.pluginId);
          const probe: SaveEntry =
            existing !== undefined
              ? { save: existing.save, plugin }
              : {
                  save: emptySave({
                    entityId,
                    pluginId: userAt.pluginId,
                    gameId: pluginGameId,
                    saveKey: plugin.saveKey,
                    now: new Date(nowMs).toISOString(),
                  }),
                  plugin,
                };
          const virtualWorld: PlayWorldRecord = {
            worldKey: userAt.addressDigest,
            label: userAt.label,
            address: userAt.address as Json,
            addressDigest: userAt.addressDigest,
            origin: 'user-presence',
            firstSeenAt: new Date(nowMs).toISOString(),
            lastJoinAttemptAt: null,
            lastJoinResult: null,
            lastJoinedAt: null,
            joinCount: 0,
            failStreak: 0,
          };
          const blocked = this.#blockedReasonOf(
            probe,
            virtualWorld,
            nowMs,
            true,
            entityId,
            false,
            reservedDisplayPlugins,
          );
          const needsUsername =
            blocked === null && this.#needsUsernameFor(probe, entityId, reservedDisplayPlugins);

          out.push({
            offerId: offerIdOf(userAt.pluginId, userAt.addressDigest),
            label: userAt.label,
            gameId: pluginGameId,
            userIsHere: true,
            selfIsHere: false,
            knownInSave: false,
            joinable: blocked === null,
            blockedReason: blocked,
            lastJoinResult: null,
            joinCount: 0,
            ...(needsUsername ? { needsUsername: true, usernameHint: this.#usernameRuleHintOf(plugin) } : {}),
          });
        }
      }
    }

    // \u6392\u5e8f\uff1auserIsHere \u4f18\u5148\uff1b\u5176\u6b21 selfIsHere\uff1b\u518d\u6309 joinCount / label
    out.sort((a, b) => {
      if (a.userIsHere !== b.userIsHere) return a.userIsHere ? -1 : 1;
      if (a.selfIsHere !== b.selfIsHere) return a.selfIsHere ? -1 : 1;
      if (a.joinCount !== b.joinCount) return b.joinCount - a.joinCount;
      return a.label < b.label ? -1 : a.label > b.label ? 1 : 0;
    });

    return out;
  }

  /** \u5224\u5b9a\u4e00\u4e2a\u4e16\u754c\u4e3a\u4ec0\u4e48\u4e0d\u80fd\u53bb\uff08null \u8868\u793a\u80fd\u53bb\uff09\u3002 */
  #blockedReasonOf(
    entry: SaveEntry,
    world: PlayWorldRecord,
    nowMs: number,
    _isUserHere: boolean,
    entityId?: string,
    /** 调用方已显式带上了候选用户名（正在做取名协商）。 */
    pendingUsername = false,
    reservedDisplayPlugins?: ReadonlySet<string>,
  ): PlayBlockedReason | null {
    // 插件必须活跃
    if (entry.plugin === null || !entry.plugin.active) return 'plugin-not-active';

    // 身份必须存在（存档里的显式身份，或按实体名推导出的默认身份）。
    //
    // 例外：仅需用户名的游戏里，显示名不合法也不能把世界标成不可加入——
    // 那会连 `play_join_world` 一起从工具面上消失，实体连「需要取名」都无从得知。
    // 真正的拦截在 `performJoin` 里以 `username-required` 返回。
    const identity = this.#resolveIdentity(entry, entityId, reservedDisplayPlugins);
    if (
      identity === null &&
      !pendingUsername &&
      !this.#needsUsernameFor(entry, entityId ?? '', reservedDisplayPlugins)
    ) {
      return 'identity-missing';
    }

    // 策略
    if (!entry.save.policy.allowSelfInitiatedJoin) return 'policy-forbids';

    // 失败次数
    if (world.failStreak >= entry.save.policy.maxFailStreak) return 'fail-streak';

    // 冷却
    if (world.lastJoinAttemptAt !== null) {
      const last = Date.parse(world.lastJoinAttemptAt);
      if (Number.isFinite(last) && nowMs - last < entry.save.policy.joinCooldownMs) return 'cooldown';
    }

    return null;
  }

  /** 取存档里已有的显式身份（没有时返回 `null`）。 */
  #storedIdentityOf(entry: SaveEntry): Json | null {
    const idv = entry.save.identity.values;
    const explicit =
      idv !== null && typeof idv === 'object' && !Array.isArray(idv) && Object.keys(idv).length > 0;
    return explicit ? (idv as Json) : null;
  }

  /** 取该插件的用户名规则提示（经单行清洗与限长；未声明或清洗后为空时用通用兜底）。 */
  #usernameRuleHintOf(plugin: PlayJoinablePlugin): string {
    const hint = typeof plugin.usernameRuleHint === 'string' ? sanitizeStaticHint(plugin.usernameRuleHint) : '';
    return hint !== '' ? hint : DEFAULT_USERNAME_RULE_HINT;
  }

  async #isUsernameReserved(pluginId: string, username: string): Promise<boolean> {
    if (this.#deps.isReservedUsername === undefined) return false;
    try {
      return (await this.#deps.isReservedUsername(pluginId, username)) === true;
    } catch {
      return false;
    }
  }

  async #collectReservedDisplayPlugins(
    entityId: string,
    joinables: readonly PlayJoinablePlugin[],
  ): Promise<ReadonlySet<string>> {
    const out = new Set<string>();
    if (this.#deps.isReservedUsername === undefined) return out;
    const displayName = this.#deps.entityDisplayName?.(entityId) ?? null;
    if (displayName === null || displayName.trim() === '') return out;
    for (const plugin of joinables) {
      if (!plugin.active || !isUsernameOnlyPlugin(plugin)) continue;
      if (await this.#isUsernameReserved(plugin.pluginId, displayName)) {
        out.add(plugin.pluginId);
      }
    }
    return out;
  }

  /**
   * 该世界是否需要实体**自己取名**。
   *
   * 四个条件同时成立才为 `true`：存档无身份、插件激活且只要求用户名、
   * 实体显示名无法直接作为该游戏合法且非保留的用户名。
   */
  #needsUsernameFor(
    entry: SaveEntry,
    entityId: string,
    reservedDisplayPlugins?: ReadonlySet<string>,
  ): boolean {
    if (this.#storedIdentityOf(entry) !== null) return false;
    const plugin = entry.plugin;
    if (plugin === null || !plugin.active || !isUsernameOnlyPlugin(plugin)) return false;
    const displayName = this.#deps.entityDisplayName?.(entityId) ?? null;
    if (displayName === null || displayName.trim() === '') return false;
    if (reservedDisplayPlugins?.has(plugin.pluginId) === true) return true;
    return !validateUsernameForPlugin(plugin, displayName).ok;
  }

  /**
   * 解析这个实体在该游戏里可用的身份。
   *
   * ## 优先级
   *
   * 1. **存档里的显式身份**（人配过，或上次推导后已持久化）
   * 2. **按实体名推导的默认身份** —— 仅当：
   *    - 注入了 `entityDisplayName`（没注入时保持旧行为，兼容既有单测）
   *    - 插件是单用户名插件（`isUsernameOnlyPlugin`）且显示名非保留名
   *
   * 都不成立 → `null`，调用方报 `identity-missing` 或 `username-required`。
   */
  #resolveIdentity(
    entry: SaveEntry,
    entityId: string | undefined,
    reservedDisplayPlugins?: ReadonlySet<string>,
  ): Json | null {
    const explicit = this.#storedIdentityOf(entry);
    if (explicit !== null) return explicit;

    if (entityId === undefined) return null;
    const displayName = this.#deps.entityDisplayName?.(entityId) ?? null;
    if (displayName === null || displayName.trim() === '') return null;

    const plugin = entry.plugin;
    if (!isUsernameOnlyPlugin(plugin)) return null;
    if (reservedDisplayPlugins?.has(plugin.pluginId) === true) return null;

    // 显示名本身合法时才能当默认身份用。
    //
    // 之前这里调的是「清洗 + 截断 + 哈希兜底」：中文名会被静默变成
    // `Wisp<hash>` 并写进存档——实体从此失去自己取名的机会。
    // 现在只认「显示名直接通过插件规则」的情形，其余交给
    // `username-required` 提醒实体自己取名。
    const verdict = validateUsernameForPlugin(plugin, displayName);
    if (!verdict.ok) return null;

    return Object.freeze({ username: verdict.username }) as Json;
  }

  /** 为受理/执行加入统一解析本次使用的身份与来源（纯只读、不写存档）。 */
  async #resolveJoinIdentity(
    entry: SaveEntry,
    entityId: string,
    spec: JoinSpec,
  ): Promise<
    | {
        readonly ok: true;
        readonly identity: Json;
        readonly stored: Json | null;
        readonly chosen: boolean;
      }
    | { readonly ok: false; readonly reason: string; readonly detail: string | null }
  > {
    const stored = this.#storedIdentityOf(entry);

    if (spec.chosenUsername !== undefined) {
      // ① 实体自选名字：先确认这个游戏认这条身份，再校验格式与保留名。
      if (!isUsernameOnlyPlugin(entry.plugin)) {
        // 凭据型游戏已有身份时，多传的 username 看作多余参数忽略：
        // 它本来就不归这条路管，为此把一次本可成功的加入变成硬失败不划算。
        if (stored !== null) {
          return { ok: true, identity: stored, stored, chosen: false };
        }
        return {
          ok: false,
          reason: 'identity-managed-externally',
          detail: '该游戏身份需外部配置，不支持通过入服参数修改用户名',
        };
      }
      const verdict = validateUsernameForPlugin(entry.plugin, spec.chosenUsername);
      if (!verdict.ok) {
        return {
          ok: false,
          reason: 'username-invalid',
          // 插件提供了校验器，就以它的话为准：它给的是完整指导句，
          // 内核再补一句通用规则只会让模型在两套措辞间反复比对。
          detail: `${verdict.reason}`,
        };
      }
      if (await this.#isUsernameReserved(entry.save.pluginId, verdict.username)) {
        return {
          ok: false,
          reason: 'username-invalid',
          detail: '该角色名不可使用，请换一个其他名字',
        };
      }
      return {
        ok: true,
        identity: Object.freeze({ username: verdict.username }) as Json,
        stored,
        chosen: true,
      };
    }

    if (stored !== null) {
      // ② 存档里已有身份：日常重连与 restore 恢复沿用，不打扰。
      return { ok: true, identity: stored, stored, chosen: false };
    }

    // ③ 存档无身份：显示名合法且非保留名时沿用，否则明确要求实体先自己取名。
    const inherited = this.#resolveIdentity(entry, entityId);
    if (inherited !== null) {
      const derivedName = (inherited as Record<string, unknown>)['username'];
      if (
        typeof derivedName === 'string' &&
        (await this.#isUsernameReserved(entry.save.pluginId, derivedName))
      ) {
        return {
          ok: false,
          reason: 'username-required',
          detail: this.#usernameRuleHintOf(entry.plugin!),
        };
      }
      return { ok: true, identity: inherited, stored: null, chosen: false };
    }

    if (entry.plugin !== null && isUsernameOnlyPlugin(entry.plugin)) {
      return {
        ok: false,
        reason: 'username-required',
        detail: this.#usernameRuleHintOf(entry.plugin),
      };
    }

    return { ok: false, reason: 'identity-missing', detail: null };
  }

  /** \u53d6\u5b58\u6863\u91cc\u7684\u8eab\u4efd\uff08\u6ca1\u6709\u65f6\u62a5\u9519\uff09\u3002 */
  async #identityOf(save: PlaySave): Promise<Json> {
    const v = save.identity.values;
    if (v === null || typeof v !== 'object' || Array.isArray(v)) {
      throw new PlayCorruptError(save.saveKey, '\u5b58\u6863\u91cc\u7684\u8eab\u4efd\u4e0d\u662f\u5bf9\u8c61');
    }
    return v;
  }

  /** \u68c0\u67e5\u4e00\u6b21\u52a0\u5165\u662f\u5426\u53ef\u884c\uff0c\u987a\u4fbf\u628a\u76ee\u6807\u5b58\u6863\u4e0e\u4e16\u754c\u627e\u51fa\u6765\u3002 */
  async #checkJoinable(
    entityId: string,
    spec: JoinSpec,
  ): Promise<
    | { readonly ok: true; readonly entry: SaveEntry; readonly world: PlayWorldRecord }
    | { readonly ok: false; readonly reason: string; readonly detail?: string | null }
  > {
    if (this.#deps.entityExists !== undefined && !this.#deps.entityExists(entityId)) {
      return { ok: false, reason: 'entity-not-found' };
    }
    if (this.#deps.entityDeleting !== undefined && this.#deps.entityDeleting(entityId)) {
      return { ok: false, reason: 'entity-deleting' };
    }

    const activeById = new Map(this.#deps.facade.listJoinable().map((j) => [j.pluginId, j]));
    const plugin = activeById.get(spec.pluginId);
    if (plugin === undefined) return { ok: false, reason: 'plugin-not-joinable' };
    if (!plugin.active) return { ok: false, reason: 'plugin-not-active' };

    let entry: SaveEntry;
    try {
      const r = await this.#deps.saves.read(entityId, spec.pluginId, gameIdOfJoinable(plugin), spec.saveKey);
      entry = { save: r.save, plugin };
    } catch (err) {
      throw new PlayCorruptError(spec.saveKey, String(err));
    }

    let world = entry.save.worlds.find((w) => w.worldKey === spec.worldKey);

    // **用户所在但尚未落盘的世界也算数。**
    //
    // 首次入服时实体还没有这个世界的历史，世界簿里查不到。
    // 直接报 `unknown-world` 会让「人第一次邀请实体一起玩」永远失败。
    // 这里把 presence 里那个世界补进来——但**只在内存里**，
    // 真正落盘发生在 `performJoin`（保持 `situationOf` 只读不写盘的纪律）。
    if (world === undefined) {
      const presenceSnap = await this.#deps.presence.snapshot();
      const userAt = presenceSnap.current;
      if (
        userAt !== null &&
        userAt.pluginId === spec.pluginId &&
        userAt.addressDigest === spec.worldKey
      ) {
        world = {
          worldKey: userAt.addressDigest,
          label: userAt.label,
          address: userAt.address as Json,
          addressDigest: userAt.addressDigest,
          origin: 'user-presence' as const,
          firstSeenAt: new Date(this.#deps.now()).toISOString(),
          lastJoinAttemptAt: null,
          lastJoinResult: null,
          lastJoinedAt: null,
          joinCount: 0,
          failStreak: 0,
        };
      }
    }

    if (world === undefined) return { ok: false, reason: 'unknown-world' };

    // **两个绕过条件，缺一个就会有一条路走不通：**
    //
    // | 场景 | 需要绕过 |
    // |------|---------|
    // | `restore`（重启后接回身体） | `bypassCooldown` |
    // | `replaceCurrent`（换到别世界） | `replaceCurrent` |
    //
    // 旧实现只判了 `bypassCooldown`。于是 `replaceCurrent: true` 在
    // 这里就被拦成 `already-in-world` —— `performJoin` 里那段
    // 「先 `performLeave` 再 `performJoin`」的换世界逻辑**永远走不到**。
    //
    // 表现是：模型说「换到那个世界去」，内核回 `already-in-world`，
    // 而它明明要求的是替换。任务书 P1-8。
    const inWorld = entry.save.current.state === 'in-world';
    const mayBypass = spec.bypassCooldown === true || spec.replaceCurrent === true;
    if (inWorld && !mayBypass) {
      const cur = entry.save.current;
      const sameWorld = cur.state === 'in-world' && cur.worldKey === world.worldKey;
      return { ok: false, reason: 'already-in-world', detail: sameWorld ? 'same-world' : 'other-world' };
    }

    // `replaceCurrent` 只对「已经在**另一个**世界」有意义。
    // 已经在目标世界里的话，替换等于原地重进——那不是替换，是重复加入。
    if (inWorld && spec.replaceCurrent === true) {
      // `inWorld` 是一个布尔，TS 不会据此收窄 `current` 的联合类型。
      // 这里直接再判一次 state，让类型收窄生效。
      const cur = entry.save.current;
      if (cur.state === 'in-world' && cur.worldKey === world.worldKey) {
        return { ok: false, reason: 'already-in-world', detail: 'same-world' };
      }
    }

    const block = this.#blockedReasonOf(
      entry,
      world,
      this.#deps.now(),
      false,
      entityId,
      spec.chosenUsername !== undefined,
    );
    // restore 路径绕过冷却；人工界面一键进入绕过冷却、连续失败上限与「禁自主入场」策略（但仍严守 already-in-world）
    if (block !== null) {
      const manualBypass =
        spec.manualUserJoin === true &&
        (block === 'cooldown' || block === 'fail-streak' || block === 'policy-forbids');
      const restoreBypass = block === 'cooldown' && spec.bypassCooldown === true;
      if (!manualBypass && !restoreBypass) {
        return { ok: false, reason: block };
      }
    }

    return { ok: true, entry, world };
  }

  /** \u8bb0\u4e00\u6b21\u52a0\u5165\u5931\u8d25\u5230\u5b58\u6863\u3002 */
  async #recordJoinFailure(entityId: string, save: PlaySave, worldKey: string, reason: string): Promise<void> {
    const code = mapReasonToResultCode(reason);
    const nowIso = new Date(this.#deps.now()).toISOString();
    await this.#deps.saves
      .update(entityId, save.pluginId, save.gameId, save.saveKey, (s) => ({
        ...s,
        worlds: s.worlds.map((w) =>
          w.worldKey === worldKey
            ? {
                ...w,
                lastJoinAttemptAt: nowIso,
                lastJoinResult: code,
                failStreak: w.failStreak + 1,
              }
            : w,
        ),
        history: pushHistory(s.history, {
          at: nowIso,
          kind: 'refuse',
          worldKey,
          result: code,
          note: reason,
        }),
      }))
      .catch(() => undefined); // \u8bb0\u5931\u8d25\u672c\u8eab\u4e0d\u5e94\u53d8\u6210\u53e6\u4e00\u4e2a\u9519
  }

  /**
   * 记一次加入成功到存档。
   *
   * `identityToPersist` 非空时，身份与 `current: 'in-world'` 在**同一次**
   * `saves.update` 里原子落盘——连接失败就不该留下这个身份，
   * 这是「角色名必须等真的进服了才算数」的落点。
   */
  async #recordJoinSuccess(
    entityId: string,
    save: PlaySave,
    world: PlayWorldRecord,
    bodyId: string,
    expectedStoredIdentity: Json,
    expectedStoredSecretRefs: Readonly<Record<string, string>>,
    identityToPersist: PersistedIdentity | null,
  ): Promise<void> {
    // 先确认实体不会同时处于两个世界（同一实体的不同插件各绑一个身体是允许的，
    // 但同一插件的同一个存档只能在一个世界）
    await this.#deps.saves.assertNoOtherInWorld(entityId, save.saveKey);

    const nowIso = new Date(this.#deps.now()).toISOString();

    // **首次加入时这个世界还不在世界簿里。**
    //
    // `worlds.map(...)` 只更新已存在的条目，对不存在的世界无事发生——
    // 于是首次入服后存档里**没有这个世界**，下次还要重新推导一遍，
    // 而且 `origin` 也就丢了。所以直接由预检时解析出的 `world`（含 `origin` / `label` / `address`）
    // 补进来，避免绑定窗口内 presence 过期或切换造成丢失。
    const worldKey = world.worldKey;
    const needsAppend = !save.worlds.some((w) => w.worldKey === worldKey);
    const appended: readonly PlayWorldRecord[] = needsAppend
      ? [
          {
            ...world,
            firstSeenAt: nowIso,
            lastJoinAttemptAt: null,
            lastJoinResult: null,
            lastJoinedAt: null,
            joinCount: 0,
            failStreak: 0,
          },
        ]
      : [];

    // 守卫失败就整笔在 update 闭包内直接抛错中止：不递增 revision、不写盘、不复活已删除存档。
    await this.#deps.saves.update(entityId, save.pluginId, save.gameId, save.saveKey, (s) => {
      const base = [...s.worlds, ...appended.filter((a) => !s.worlds.some((w) => w.worldKey === a.worldKey))];
      // 在闭包里重判：
      //   1. 若原存档已落盘（revision > 0），bind 期间被 play.forget 删除（s.revision === 0）必须中止；
      //   2. 存档此刻的身份实值与 secretRefs 必须仍是预检时看到的那个（防止覆盖或撕裂并发写入的身份）；
      //   3. 目标世界必须仍在世界簿里（防止删档后写入无 worlds 的半截 in-world 存档）。
      if (
        (save.revision > 0 && s.revision === 0) ||
        !sameIdentityValues(s.identity.values, expectedStoredIdentity) ||
        !sameIdentityValues(s.identity.secretRefs as Json, expectedStoredSecretRefs as Json) ||
        !base.some((w) => w.worldKey === worldKey)
      ) {
        throw new PlayJoinSupersededError(entityId, save.pluginId);
      }
      const canWriteIdentity = identityToPersist !== null;
      return {
        ...s,
        worlds: base.map((w) =>
          w.worldKey === worldKey
            ? {
                ...w,
                lastJoinAttemptAt: nowIso,
                lastJoinResult: 'joined' as PlayJoinResultCode,
                lastJoinedAt: nowIso,
                joinCount: w.joinCount + 1,
                failStreak: 0,
              }
            : w,
        ),
        current: {
          state: 'in-world',
          worldKey,
          bodyId,
          since: nowIso,
        },
        // 身份与在场状态同一次 update 写入：连接成功之前，
        // 这个名字不属于存档。
        ...(canWriteIdentity && identityToPersist !== null
          ? { identity: { values: identityToPersist.values, secretRefs: identityToPersist.secretRefs } }
          : {}),
        // 历史里先记这次加入；若本次才定下身份，再补一条身份记录，
        // 便于后人分清「这个名字是实体自己起的还是沿用了显示名」。
        history: [
          {
            at: nowIso,
            kind: 'join' as const,
            worldKey,
            result: 'joined' as PlayJoinResultCode,
            note: null,
          },
          ...(canWriteIdentity && identityToPersist !== null
            ? [
                {
                  at: nowIso,
                  kind: 'identity' as const,
                  worldKey: null,
                  result: null,
                  note: identityToPersist.note,
                },
              ]
            : []),
          ...s.history,
        ].slice(0, MAX_HISTORY_PER_SAVE),
      };
    });
  }
}

/** \u4e00\u6b21\u52a0\u5165\u76ee\u6807\u3002 */
export interface JoinSpec {
  readonly offerId: string;
  readonly pluginId: string;
  readonly saveKey: string;
  readonly worldKey: string;
  readonly replaceCurrent: boolean;
  /**
   * 绕过冷却检查。**只给 restore 用**。
   *
   * 冷却是为了阻止实体反复重试；而重启后的恢复不是重试，
   * 它只是把上次的状态接回来。
   */
  readonly bypassCooldown?: boolean;
  /** 人工经界面/控制面主动下达进入世界（绕过冷却、连续失败计数与自主入场策略，但仍不绕过 already-in-world）。 */
  readonly manualUserJoin?: boolean;
  /**
   * 实体这次**自选**的游戏内用户名。
   *
   * 仅对「仅需用户名」的游戏生效：
   *   - 存档尚无身份时作为首次角色名；
   *   - 存档已有身份时视为**改名**（须先退出当前世界），成功后覆盖旧名并追加 `self-chosen` 历史。
   * 内核在 `bindBody` 之前先经插件校验器与保留名检查，合法后作为本次连接身份，
   * 并在连接成功后才随 `in-world` 原子持久化。
   *
   * 不合法或无身份的凭据型游戏传入时**不写盘、不记失败次数、不触发冷却**，
   * 让实体能在同一回合换一个名字重试；凭据型游戏已有身份时则忽略该多余参数。
   */
  readonly chosenUsername?: string;
}

/** \u4ece pluginId + worldKey \u7b97\u51fa offer \u6807\u8bc6\uff08\u7a33\u5b9a\uff0c\u4fbf\u4e8e\u8de8\u56de\u5408\u5bf9\u9f50\uff09\u3002 */
function offerIdOf(pluginId: string, worldKey: string): string {
  return createHash('sha256').update(pluginId + '\0' + worldKey).digest('hex').slice(0, 12);
}

/** \u5019\u9009\u96c6\u5408\u7684\u6458\u8981\uff08\u53d8\u5316\u65f6 offerId \u5931\u6548\uff09\u3002 */
function offersRevisionOf(offers: readonly PlayOffer[]): string {
  const basis = offers
    .map(
      (o) =>
        `${o.offerId}:${o.joinable ? 'Y' : 'N'}:${String(o.blockedReason)}:${o.needsUsername === true ? 'U' : '-'}`,
    )
    .join('|');
  return createHash('sha256').update(basis).digest('hex').slice(0, 16);
}

/** \u6700\u8fd1\u4e00\u6b21\u6210\u529f\u52a0\u5165\u7684\u65f6\u95f4\u3002 */
function latestJoinAt(save: PlaySave): string | null {
  let latest: string | null = null;
  for (const w of save.worlds) {
    if (w.lastJoinedAt === null) continue;
    if (latest === null || w.lastJoinedAt > latest) latest = w.lastJoinedAt;
  }
  return latest;
}

/** \u628a\u62d2\u7edd\u539f\u56e0\u7801\u6620\u5230\u5b58\u6863\u91cc\u7684\u7ed3\u679c\u7801\u3002 */
function mapReasonToResultCode(reason: string): PlayJoinResultCode {
  switch (reason) {
    case 'address-invalid':
    case 'identity-invalid':
    case 'profile-invalid':
      return reason;
    case 'plugin-not-active':
    case 'plugin-not-joinable':
      return 'plugin-rejected';
    case 'policy-forbids':
      return 'policy-forbids';
    case 'cooldown':
      return 'cooldown';
    case 'fail-streak':
      return 'fail-streak';
    default:
      return 'plugin-rejected';
  }
}

/** \u63a8\u5165\u4e00\u6761\u5386\u53f2\uff0c\u4fdd\u6301\u6709\u754c\uff08\u6700\u65b0\u5728\u524d\uff09\u3002 */
/**
 * 地址 → 世界标识。
 *
 * 为什么用摘要而不是直接拼字符串：地址里可能有任意字符
 * （IPv6、域名、带端口的形式），当键用会碰到长度与转义问题。
 */
function worldKeyOfAddress(address: Readonly<Record<string, unknown>>): string {
  // 键排序后序列化，保证同一地址不同属性顺序得到同一个标识
  const canon = Object.keys(address)
    .sort()
    .map((k) => k + '=' + JSON.stringify(address[k] ?? null))
    .join('&');
  return createHash('sha256').update(canon).digest('hex').slice(0, 16);
}

/** 从地址生一个人能认出来的名字。 */
function labelOfAddress(address: Readonly<Record<string, unknown>>): string {
  const host = address['host'];
  const port = address['port'];
  if (typeof host === 'string' && (typeof port === 'number' || typeof port === 'string')) {
    return host + ':' + String(port);
  }
  if (typeof host === 'string') return host;
  return '未命名世界';
}

/** 往世界簿里推一条（同 worldKey 就覆盖），保持上限。 */
function pushWorld(
  worlds: readonly PlayWorldRecord[],
  entry: PlayWorldRecord,
): readonly PlayWorldRecord[] {
  const rest = worlds.filter((w) => w.worldKey !== entry.worldKey);
  const next = [entry, ...rest];
  return next.slice(0, MAX_WORLDS_PER_SAVE);
}

function pushHistory(
  history: readonly PlayHistoryEntry[],
  entry: PlayHistoryEntry,
): readonly PlayHistoryEntry[] {
  const next = [entry, ...history];
  return next.slice(0, 64);
}

/** \u6839\u636e\u5b58\u6863\u4e0e\u7528\u6237\u4f4d\u7f6e\u751f\u6210\u4e00\u53e5\u503e\u5411\u8bf4\u660e\u3002 */
function inclinationOf(
  entries: readonly SaveEntry[],
  current: PlaySituation['current'],
  userAt: PresenceRecord | null,
): string | null {
  if (entries.length === 0) return null;

  const policy = entries[0]?.save.policy;
  if (policy === undefined) return null;

  if (current !== null) {
    return `\u4f60\u73b0\u5728\u5728\u300c${current.label}\u300d\u91cc\u3002`;
  }

  if (userAt === null) {
    return policy.followUser === 'prefer'
      ? '\u4f60\u4e0d\u77e5\u9053\u7528\u6237\u5728\u54ea\uff1b\u4f46\u4f60\u4e00\u5411\u559c\u6b22\u53bb\u627e\u4ed6\u3002'
      : null;
  }

  switch (policy.followUser) {
    case 'prefer':
      return `\u7528\u6237\u5728\u300c${userAt.label}\u300d\uff0c\u4f60\u4e00\u5411\u559c\u6b22\u53bb\u627e\u4ed6\u3002`;
    case 'avoid':
      return `\u7528\u6237\u5728\u300c${userAt.label}\u300d\uff0c\u4f46\u4f60\u4e0d\u6253\u7b97\u53bb\u627e\u4ed6\u3002`;
    default:
      return `\u7528\u6237\u5728\u300c${userAt.label}\u300d\u3002`;
  }
}

/** \u751f\u6210\u4e00\u4e2a\u968f\u673a\u7684 saveKey\uff08\u6d4b\u8bd5\u4e0e\u5de5\u5177\u7528\uff09\u3002 */
export function randomSaveKey(): string {
  return 'p-' + randomBytes(8).toString('hex');
}

export { saveKeyOf };

// ---------------------------------------------------------------------------
// 用户名协商（游戏无关）
// ---------------------------------------------------------------------------

/**
 * 判断两份身份实值是否语义相等。
 *
 * 不能用 `JSON.stringify` 直接比：同一份身份以不同键序重写时字面不同但语义相同，
 * 那会把一次正常的加入误判成「被改写」。
 */
function sameIdentityValues(a: Json, b: Json): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, i) => sameIdentityValues(item as Json, b[i] as Json));
  }
  const ak = Object.keys(a as Record<string, Json>).sort();
  const bk = Object.keys(b as Record<string, Json>).sort();
  if (ak.length !== bk.length) return false;
  if (ak.some((k, i) => k !== bk[i])) return false;
  return ak.every((k) =>
    sameIdentityValues((a as Record<string, Json>)[k] as Json, (b as Record<string, Json>)[k] as Json),
  );
}

/** 通用兜底用户名规则提示（插件未声明 `usernameRuleHint` 时使用）。 */
export const DEFAULT_USERNAME_RULE_HINT =
  '3–16 位英文字母、数字或下划线（如 Arona、Arona_01），不可含空格、中文或特殊符号';

/** 通用兜底用户名格式：主流游戏单用户名无空白标识符安全基线。 */
const DEFAULT_USERNAME_RE = /^[A-Za-z0-9_]{3,16}$/;

/** 判定结果：成功时给出可直接使用的用户名。 */
export type UsernameVerdict =
  | { readonly ok: true; readonly username: string }
  | { readonly ok: false; readonly reason: string };

/** 用户名里的控制字符（含 C0/C1 与 Unicode 行分隔符，避免把换行或控制序列注入到下游协议）。 */
//
// 除控制字符与行分隔符外，还要挡住不可见的字符：
// 双向控制符、零宽字符、BOM 与软连字符都能让一个名字
// 在回执里看上去与实际不同，且它们在合法名字里不可能出现。
//
// 还包含「看起来是空白/什么都没有」的字符：韩文填充符、Hangul Filler、
// 半角 Hangul Filler，以及 Unicode Tag 区（可夹带不可见载荷）。
const USERNAME_CONTROL_RE =
  /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u115f\u1160\u180e\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u2069\u3164\ufeff\uffa0\ufff9-\ufffb\u{e0000}-\u{e007f}]/u;

const USERNAME_CONTROL_GLOBAL_RE = new RegExp(USERNAME_CONTROL_RE.source, 'gu');

/** 清洗面向模型的静态提示文本：剥离控制/不可见字符，折叠空白与换行为单空格，并按码点限长。 */
function sanitizeStaticHint(text: string, maxCodePoints = 200): string {
  const cleaned = text
    .replace(/[\r\n\t\v\f\u0085\u2028\u2029]+/g, ' ')
    .replace(USERNAME_CONTROL_GLOBAL_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
  const cps = [...cleaned];
  if (cps.length <= maxCodePoints) return cleaned;
  return cps.slice(0, maxCodePoints).join('').trimEnd();
}

/**
 * 判断一个插件是否「只要求用户名」。
 *
 * ## 为什么需要它
 *
 * 只有这种插件，实体自己的显示名才有资格当默认身份——
 * 多字段凭据型插件的身份必须由人配置，实体无从推断。
 *
 * `identityUsernameOnly === false` 是插件的**显式否认**，优先于 schema 形态。
 */
export function isUsernameOnlyPlugin(
  plugin: PlayJoinablePlugin | null,
): plugin is PlayJoinablePlugin {
  if (plugin === null) return false;
  if (plugin.identityUsernameOnly === false) return false;

  const schema = plugin.identitySchema;
  const required = Array.isArray(schema['required']) ? (schema['required'] as unknown[]) : [];
  const props =
    schema['properties'] !== null && typeof schema['properties'] === 'object'
      ? (schema['properties'] as Record<string, unknown>)
      : {};
  const hasUsernameProp = Object.prototype.hasOwnProperty.call(props, 'username');
  if (!hasUsernameProp) return false;

  const propNames = Object.keys(props);
  const schemaUsernameOnly =
    propNames.length === 1 &&
    propNames[0] === 'username' &&
    required.length === 1 &&
    required[0] === 'username';
  const explicitUsernameOnly =
    plugin.identityUsernameOnly === true &&
    (required.length === 0 || (required.length === 1 && required[0] === 'username'));
  return schemaUsernameOnly || explicitUsernameOnly;
}

/**
 * 校验一个候选用户名是否可作为该插件的身份。
 *
 * 顺序：基础格式（非空、无首尾空白、无控制字符）→ 插件自定义校验器 →
 * 未提供插件校验器时按通用无空白标识符基线兜底。
 */
export function validateUsernameForPlugin(
  plugin: PlayJoinablePlugin,
  raw: string,
): UsernameVerdict {
  if (typeof raw !== 'string' || raw.trim() === '') {
    return { ok: false, reason: '用户名不能为空' };
  }
  if (raw !== raw.trim()) {
    return { ok: false, reason: '用户名不能包含首尾空白' };
  }
  if (USERNAME_CONTROL_RE.test(raw)) {
    return { ok: false, reason: '用户名不能包含控制字符或换行' };
  }

  if (typeof plugin.validateUsername === 'function') {
    let verdict: { readonly ok: boolean; readonly reason?: string } | null | undefined;
    try {
      verdict = plugin.validateUsername(raw);
    } catch (err) {
      // 只给固定文案：异常消息可能带着插件内部路径或配置片段，
      // 而这段 reason 会经 tools.ts 原样进入实体回执，绝不向外透出原文。
      void err;
      return { ok: false, reason: '用户名校验器异常，请换一个名字重试' };
    }
    if (verdict === null || typeof verdict !== 'object' || verdict.ok !== true) {
      const reason =
        verdict !== null && typeof verdict === 'object' && typeof verdict.reason === 'string'
          ? sanitizeStaticHint(verdict.reason)
          : '';
      return { ok: false, reason: reason === '' ? '用户名不符合该游戏规则' : reason };
    }
    return { ok: true, username: raw };
  }

  if (!DEFAULT_USERNAME_RE.test(raw)) {
    return { ok: false, reason: DEFAULT_USERNAME_RULE_HINT };
  }
  return { ok: true, username: raw };
}
