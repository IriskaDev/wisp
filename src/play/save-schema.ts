/**
 * \u6e38\u73a9\u5b58\u6863\u7684\u6570\u636e\u6a21\u578b\u4e0e\u4e25\u683c\u6821\u9a8c\u3002
 *
 * **\u5b58\u6863\u662f\u4ec0\u4e48**\uff1a\u4e00\u4e2a\u5b58\u6863 = \u4e00\u4e2a\u5b9e\u4f53\u5728\u4e00\u4e2a\u6e38\u620f\u63d2\u4ef6\u91cc\u7684\u5b8c\u6574\u6e38\u73a9\u72b6\u6001\u3002
 * \u5b83\u56de\u7b54\u4e94\u4e2a\u95ee\u9898\uff1a\u6211\u662f\u8c01\uff08identity\uff09\u3001\u6211\u77e5\u9053\u54ea\u4e9b\u4e16\u754c\uff08worlds\uff09\u3001
 * \u6211\u503e\u5411\u600e\u4e48\u505a\uff08policy\uff09\u3001\u6211\u73b0\u5728\u5728\u54ea\uff08current\uff09\u3001\u6700\u8fd1\u53d1\u751f\u4e86\u4ec0\u4e48\uff08history\uff09\u3002
 *
 * **\u4e3a\u4ec0\u4e48\u6309\u5b58\u6863\u5207\u5206\u800c\u4e0d\u662f\u6309\u5b57\u6bb5\u5207\u5206**\uff1a\u6309\u5b57\u6bb5\u5207\u6210
 * `worlds.json` / `identities.json` / `policy.json` / `session.json` \u56db\u4e2a\u6587\u4ef6\u65f6\uff0c
 * \u8de8\u6587\u4ef6\u66f4\u65b0\u6ca1\u6709\u4e8b\u52a1\uff0c\u5f88\u5bb9\u6613\u51fa\u73b0\u300csession \u8bf4\u5728 A \u670d\u3001
 * identities \u91cc\u6ca1\u8fd9\u4e2a\u63d2\u4ef6\u7684\u8eab\u4efd\u300d\u8fd9\u79cd\u534a\u622a\u72b6\u6001\u3002
 * \u6309\u5b58\u6863\u5207\u5206\u540e\uff0c\u4e00\u6b21\u52a0\u5165\u7684\u6240\u6709\u5b57\u6bb5\u53d8\u66f4\u843d\u5728\u540c\u4e00\u4e2a\u6587\u4ef6\u7684
 * \u540c\u4e00\u6b21\u539f\u5b50\u5199\u91cc\uff0c\u574f\u4e5f\u53ea\u574f\u4e00\u4efd\u5b58\u6863\u3002
 */

import { Buffer } from 'node:buffer';

import type { Json } from '@wisp/plugin-api';
import type { PlayJoinResultCode } from '@wisp/play-api';

export type { PlayJoinResultCode };

/** \u5b58\u6863 schema \u7248\u672c\u3002\u4e0d\u5339\u914d\u65f6\u6309\u8fc1\u79fb\u89c4\u5219\u5904\u7406\u3002 */
export const PLAY_SAVE_SCHEMA_VERSION = 1;

/** \u5355\u4e2a\u5b9e\u4f53\u7684\u5b58\u6863\u4e0a\u9650\u3002\u8d85\u51fa\u65f6\u62d2\u7edd\u65b0\u5efa\u3002 */
export const MAX_SAVES_PER_ENTITY = 16;

/** \u4e16\u754c\u7c3f\u4e0a\u9650\uff08\u6bcf\u4efd\u5b58\u6863\uff09\u3002\u8d85\u51fa\u65f6\u6dd8\u6c70\u6700\u4e45\u672a\u8bbf\u95ee\u7684\u3002 */
export const MAX_WORLDS_PER_SAVE = 64;

/** \u5386\u53f2\u8bb0\u5f55\u4e0a\u9650\uff08\u6bcf\u4efd\u5b58\u6863\uff09\u3002 */
export const MAX_HISTORY_PER_SAVE = 64;

/** `saveKey` \u7684\u5408\u6cd5\u5f62\u5f0f\uff1a`p-` + 16 \u4f4d\u5c0f\u5199 hex\u3002 */
export const SAVE_KEY_RE = /^p-[0-9a-f]{16}$/;

/**
 * 单份存档可容纳的实体配置条目上限（按 pluginId 计）。
 *
 * 与 `MAX_SAVES_PER_ENTITY` 同量级即可：一个实体能装的游玩插件不会比存档数更多。
 * 没有上限的话，单个插件可以往存档里写任意大的对象，之后每次 list / join / 读档
 * 都要全量解析一遍。
 */
export const MAX_ENTITY_CONFIG_ENTRIES = 32;

/** 单份实体配置序列化后的字节上限（16 KiB）。 */
export const MAX_ENTITY_CONFIG_BYTES = 16 * 1024;

/** \u5f53\u524d\u6240\u5728\u7684\u72b6\u6001\u3002 */
export type PlayCurrentState = 'joining' | 'in-world' | 'leaving';

/** \u4e00\u4e2a\u77e5\u9053\u7684\u4e16\u754c\u3002 */
export interface PlayWorldRecord {
  /** \u77ed\u6807\u8bc6\uff08`wk-` + 12 hex\uff09\uff0c\u7531\u5730\u5740\u6458\u8981\u6d3e\u751f\u3002 */
  readonly worldKey: string;
  /** \u7ed9\u4eba\u4e0e\u6a21\u578b\u770b\u7684\u6807\u7b7e\uff0c\u4e0d\u542b\u5730\u5740\u3002 */
  readonly label: string;
  /** \u5730\u5740\u5b9e\u9645\u503c\uff08\u5b9e\u4f53\u79c1\u6709\uff0c\u4e0d\u8fdb\u5171\u4eab\u5c42\uff09\u3002 */
  readonly address: Json;
  /** \u5730\u5740\u6458\u8981\uff0c\u7528\u4e8e\u5224\u91cd\u4e0e\u8131\u654f\u6bd4\u5bf9\u3002 */
  readonly addressDigest: string;
  /** \u8fd9\u4e2a\u4e16\u754c\u600e\u4e48\u8fdb\u6765\u7684\u5b58\u6863\u7684\u3002 */
  /**
   * 这个世界是怎么进到世界簿里的。
   *
   * | 值 | 含义 |
   * |---|---|
   * | `self-discovered` | 实体自己发现的 |
   * | `user-presence` | 从用户上报的位置推出来的 |
   * | `user-declared` | 人**明确指定**了这个地址 |
   * | `legacy-config` | 从旧的 `entity.json.world` 导入 |
   *
   * 为什么要分 `user-presence` 与 `user-declared`：前者是「用户可能在这里」（推断），
   * 后者是「人说了就是这个地址」（直接指令）。混在一起会让后人分不清
   * 一条世界簿条目到底有多可信。
   */
  readonly origin: 'user-presence' | 'legacy-config' | 'self-discovered' | 'user-declared';
  readonly firstSeenAt: string;
  readonly lastJoinAttemptAt: string | null;
  readonly lastJoinResult: PlayJoinResultCode | null;
  readonly lastJoinedAt: string | null;
  readonly joinCount: number;
  /** \u8fde\u7eed\u5931\u8d25\u6b21\u6570\uff08\u6210\u529f\u540e\u5f52\u96f6\uff09\u3002 */
  readonly failStreak: number;
}

/** \u5f53\u524d\u6240\u5728\u3002 */
export type PlayCurrent =
  | { readonly state: 'idle' }
  | {
      readonly state: PlayCurrentState;
      readonly worldKey: string;
      readonly bodyId: string | null;
      readonly since: string;
    };

/** \u5b58\u6863\u7ea7\u7b56\u7565\uff08\u8de8\u6e38\u620f\u4e0d\u5171\u4eab\uff09\u3002 */
export interface PlayPolicy {
  /** \u5bf9\u300c\u7528\u6237\u5728\u54ea\u300d\u7684\u503e\u5411\u3002 */
  readonly followUser: 'prefer' | 'neutral' | 'avoid';
  /** \u662f\u5426\u5141\u8bb8\u5b9e\u4f53\u81ea\u4e3b\u53d1\u8d77\u52a0\u5165\u3002 */
  readonly allowSelfInitiatedJoin: boolean;
  /** \u5185\u6838\u91cd\u542f\u540e\u662f\u5426\u81ea\u52a8\u56de\u5230\u4e0a\u6b21\u7684\u4e16\u754c\u3002 */
  readonly rejoinOnRestart: boolean;
  /** \u4e24\u6b21\u52a0\u5165\u5c1d\u8bd5\u4e4b\u95f4\u7684\u6700\u77ed\u95f4\u9694\uff08\u6beb\u79d2\uff09\u3002 */
  readonly joinCooldownMs: number;
  /** \u8fde\u7eed\u5931\u8d25\u591a\u5c11\u6b21\u540e\u505c\u6b62\u5c1d\u8bd5\u3002 */
  readonly maxFailStreak: number;
}

/** \u5b58\u6863\u53d8\u66f4\u5386\u53f2\u6761\u76ee\u3002 */
export interface PlayHistoryEntry {
  readonly at: string;
  readonly kind: 'join' | 'leave' | 'refuse' | 'policy' | 'identity' | 'import';
  readonly worldKey: string | null;
  readonly result: PlayJoinResultCode | null;
  /** \u7ed9\u4eba\u770b\u7684\u4e00\u53e5\u8bdd\uff0c\u4e0d\u53c2\u4e0e\u5224\u5b9a\u3002 */
  readonly note: string | null;
}

/** \u4e00\u4efd\u5b8c\u6574\u5b58\u6863\u3002 */
export interface PlaySave {
  readonly schemaVersion: number;
  readonly saveKey: string;
  readonly pluginId: string;
  readonly gameId: string;
  readonly entityId: string;
  /** \u5355\u8c03\u9012\u589e\uff0c\u7528\u4e8e\u4e50\u89c2\u9501\u4e0e\u5e42\u7b49\u6027\u5224\u65ad\u3002 */
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly identity: {
    readonly values: Json;
    /** \u51ed\u636e\u5f15\u7528\uff08\u672c\u8f6e\u6052\u4e3a\u7a7a\uff0c\u540e\u7eed T8 \u63a5\u5165\uff09\u3002 */
    readonly secretRefs: Readonly<Record<string, string>>;
  };
  readonly worlds: readonly PlayWorldRecord[];
  readonly current: PlayCurrent;
  readonly policy: PlayPolicy;
  readonly history: readonly PlayHistoryEntry[];
  /**
   * 实体级游玩配置：`pluginId -> 该插件的配置对象`。
   *
   * 反向索引存在**存档**里而不是另建文件，是因为配置与「这个实体在这个游戏里的状态」
   * 天然同属一份数据；分开放会出现「存档删了配置还在」的半截状态。
   *
   * 可选且不升 `schemaVersion`：旧存档没有这个键，按 `{}` 读。读写一律走
   * `save.entityConfig ?? {}`，不要假设它一定存在。
   */
  readonly entityConfig?: Readonly<Record<string, Json>>;
}

/** \u5b58\u6863\u6821\u9a8c\u5931\u8d25\u7684\u7ed3\u679c\u3002 */
export interface PlaySaveDiagnostic {
  readonly path: string;
  readonly message: string;
}

/** \u6821\u9a8c\u7ed3\u679c\u3002 */
export type PlaySaveParseResult =
  | { readonly ok: true; readonly save: PlaySave; readonly migrated: boolean }
  | { readonly ok: false; readonly diagnostics: readonly PlaySaveDiagnostic[] };

/** \u9ed8\u8ba4\u7b56\u7565\u3002\u6863\u6848\u9700\u8981\u5b83\u5728\u300c\u7a7a\u5b58\u6863\u300d\u65f6\u6709\u4e1c\u897f\u53ef\u8fd4\u56de\u3002 */
export const DEFAULT_PLAY_POLICY: PlayPolicy = {
  followUser: 'prefer',
  allowSelfInitiatedJoin: true,
  rejoinOnRestart: false,
  joinCooldownMs: 60_000,
  maxFailStreak: 3,
};

/** \u7a7a\u5b58\u6863\u7684\u5f53\u524d\u6240\u5728\u3002 */
export const IDLE_CURRENT: PlayCurrent = { state: 'idle' };

/** \u5efa\u4e00\u4efd\u7a7a\u5b58\u6863\uff08\u4e0d\u843d\u76d8\uff0c\u7ed9\u300c\u6587\u4ef6\u4e0d\u5b58\u5728\u300d\u65f6\u7684\u5185\u5b58\u6295\u5f71\u7528\uff09\u3002 */
export function emptySave(input: {
  entityId: string;
  pluginId: string;
  gameId: string;
  saveKey: string;
  now: string;
}): PlaySave {
  return {
    schemaVersion: PLAY_SAVE_SCHEMA_VERSION,
    saveKey: input.saveKey,
    pluginId: input.pluginId,
    gameId: input.gameId,
    entityId: input.entityId,
    revision: 0,
    createdAt: input.now,
    updatedAt: input.now,
    identity: { values: {}, secretRefs: {} },
    worlds: [],
    current: IDLE_CURRENT,
    policy: { ...DEFAULT_PLAY_POLICY },
    history: [],
  };
}

// ============================================================
// \u6821\u9a8c
// ============================================================

/**
 * \u4e25\u683c\u89e3\u6790\u4e00\u4efd\u5b58\u6863\u3002
 *
 * \u4e3a\u4ec0\u4e48\u4e0d\u7528 JSON Schema \u8def\u5f84\uff1a\u8fd9\u91cc\u9700\u8981\u8de8\u5b57\u6bb5\u4e0d\u53d8\u91cf
 * （`entityId` \u5fc5\u987b\u4e0e\u76ee\u5f55\u4e00\u81f4\u3001\u6700\u591a\u4e00\u4efd `in-world`\u3001
 * `worlds[].worldKey` \u4e0d\u5f97\u91cd\u590d\uff09\u2014\u2014\u90a3\u4e9b\u4e0d\u662f\u5355\u5b57\u6bb5\u7ea6\u675f\u80fd\u8868\u8fbe\u7684\u3002
 *
 * \u5931\u8d25\u65f6**\u4e0d\u731c\u6d4b\u3001\u4e0d\u4fee\u6b63**\uff1a\u8fd4\u56de\u8bca\u65ad\u8ba9\u8c03\u7528\u65b9\u51b3\u5b9a\uff08\u4e0a\u5c42\u4f1a\u628a\u8be5\u5b58\u6863\u6807\u6210 corrupt\uff09\u3002
 */
export function parsePlaySave(raw: Json, expected?: { entityId: string; saveKey: string }): PlaySaveParseResult {
  const d: PlaySaveDiagnostic[] = [];
  const add = (path: string, message: string): void => {
    d.push({ path, message });
  };

  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, diagnostics: [{ path: '/', message: '\u5b58\u6863\u5fc5\u987b\u662f\u5bf9\u8c61' }] };
  }
  const o = raw as Record<string, Json>;

  // ---- schemaVersion ----
  const sv = o['schemaVersion'];
  if (typeof sv !== 'number' || !Number.isInteger(sv) || sv < 1) {
    add('/schemaVersion', 'schemaVersion \u5fc5\u987b\u662f\u6b63\u6574\u6570');
  } else if (sv > PLAY_SAVE_SCHEMA_VERSION) {
    // \u672a\u6765\u7248\u672c\uff1afail-closed\u3002\u4e0d\u80fd\u7528\u65e7\u4ee3\u7801\u53bb\u89e3\u91ca\u65b0\u5b57\u6bb5\uff0c
    // \u5426\u5219\u4f1a\u9759\u9ed8\u4e22\u6389\u81ea\u5df1\u4e0d\u8ba4\u8bc6\u7684\u4e1c\u897f\u3002
    return {
      ok: false,
      diagnostics: [
        {
          path: '/schemaVersion',
          message: `\u5b58\u6863\u7248\u672c ${String(sv)} \u9ad8\u4e8e\u5f53\u524d\u652f\u6301\u7684 ${String(PLAY_SAVE_SCHEMA_VERSION)}\uff0c\u62d2\u7edd\u52a0\u8f7d`,
        },
      ],
    };
  }

  // ---- \u6807\u8bc6 ----
  const saveKey = o['saveKey'];
  if (typeof saveKey !== 'string' || !SAVE_KEY_RE.test(saveKey)) {
    add('/saveKey', `saveKey \u5fc5\u987b\u662f p-<16hex>\uff0c\u5b9e\u9645\uff1a${String(saveKey)}`);
  } else if (expected !== undefined && saveKey !== expected.saveKey) {
    add('/saveKey', `saveKey \u4e0e\u6587\u4ef6\u540d\u4e0d\u7b26\uff1a\u6587\u4ef6 ${expected.saveKey}\uff0c\u5185\u5bb9 ${saveKey}`);
  }

  const entityId = o['entityId'];
  if (typeof entityId !== 'string' || entityId.trim() === '') {
    add('/entityId', 'entityId \u5fc5\u987b\u662f\u975e\u7a7a\u5b57\u7b26\u4e32');
  } else if (expected !== undefined && entityId !== expected.entityId) {
    add('/entityId', `\u5b58\u6863\u91cc\u7684 entityId ${entityId} \u4e0e\u76ee\u5f55\u4e0d\u7b26`);
  }

  for (const key of ['pluginId', 'gameId'] as const) {
    const v = o[key];
    if (typeof v !== 'string' || v.trim() === '') {
      add('/' + key, `${key} \u5fc5\u987b\u662f\u975e\u7a7a\u5b57\u7b26\u4e32`);
    }
  }

  const revision = o['revision'];
  if (typeof revision !== 'number' || !Number.isInteger(revision) || revision < 0) {
    add('/revision', 'revision \u5fc5\u987b\u662f\u975e\u8d1f\u6574\u6570');
  }

  for (const key of ['createdAt', 'updatedAt'] as const) {
    const v = o[key];
    if (typeof v !== 'string' || Number.isNaN(Date.parse(v))) {
      add('/' + key, `${key} \u5fc5\u987b\u662f\u53ef\u89e3\u6790\u7684\u65f6\u95f4\u5b57\u7b26\u4e32`);
    }
  }

  // ---- identity ----
  const identity = o['identity'];
  if (identity === null || typeof identity !== 'object' || Array.isArray(identity)) {
    add('/identity', 'identity \u5fc5\u987b\u662f\u5bf9\u8c61');
  } else {
    const ido = identity as Record<string, Json>;
    const values = ido['values'];
    if (values === null || typeof values !== 'object' || Array.isArray(values)) {
      add('/identity/values', 'identity.values \u5fc5\u987b\u662f\u5bf9\u8c61');
    }
    const refs = ido['secretRefs'];
    if (refs === null || typeof refs !== 'object' || Array.isArray(refs)) {
      add('/identity/secretRefs', 'identity.secretRefs \u5fc5\u987b\u662f\u5bf9\u8c61');
    } else {
      // \u672c\u8f6e\u4e0d\u652f\u6301\u51ed\u636e\u5f15\u7528\u3002\u6709\u503c\u8bf4\u660e\u8981\u4e48\u662f\u672a\u6765\u7248\u672c\u5199\u7684\uff0c
      // \u8981\u4e48\u662f\u88ab\u4eba\u624b\u6539\u8fc7\u3002\u4e24\u79cd\u60c5\u51b5\u90fd\u4e0d\u80fd\u5f53\u6ca1\u770b\u89c1\u3002
      if (Object.keys(refs as Record<string, Json>).length > 0) {
        add(
          '/identity/secretRefs',
          '\u672c\u7248\u4e0d\u652f\u6301\u51ed\u636e\u5f15\u7528\uff0csecretRefs \u5fc5\u987b\u4e3a\u7a7a\uff08\u540e\u7eed T8 \u63a5\u5165\uff09',
        );
      }
    }
  }

  // ---- worlds ----
  const worlds = o['worlds'];
  const seenKeys = new Set<string>();
  if (!Array.isArray(worlds)) {
    add('/worlds', 'worlds \u5fc5\u987b\u662f\u6570\u7ec4');
  } else {
    if (worlds.length > MAX_WORLDS_PER_SAVE) {
      add('/worlds', `\u4e16\u754c\u7c3f\u8d85\u8fc7\u4e0a\u9650 ${String(MAX_WORLDS_PER_SAVE)}`);
    }
    for (const [i, w] of worlds.entries()) {
      const p = `/worlds/${String(i)}`;
      if (w === null || typeof w !== 'object' || Array.isArray(w)) {
        add(p, '\u4e16\u754c\u6761\u76ee\u5fc5\u987b\u662f\u5bf9\u8c61');
        continue;
      }
      const wo = w as Record<string, Json>;
      const wk = wo['worldKey'];
      if (typeof wk !== 'string' || wk.trim() === '') {
        add(p + '/worldKey', 'worldKey \u5fc5\u987b\u662f\u975e\u7a7a\u5b57\u7b26\u4e32');
      } else if (seenKeys.has(wk)) {
        add(p + '/worldKey', `worldKey \u91cd\u590d\uff1a${wk}`);
      } else {
        seenKeys.add(wk);
      }
      const joinCount = wo['joinCount'];
      if (typeof joinCount !== 'number' || !Number.isInteger(joinCount) || joinCount < 0) {
        add(p + '/joinCount', 'joinCount \u5fc5\u987b\u662f\u975e\u8d1f\u6574\u6570');
      }
      const failStreak = wo['failStreak'];
      if (typeof failStreak !== 'number' || !Number.isInteger(failStreak) || failStreak < 0) {
        add(p + '/failStreak', 'failStreak \u5fc5\u987b\u662f\u975e\u8d1f\u6574\u6570');
      }
    }
  }

  // ---- current\uff08\u8de8\u5b57\u6bb5\uff1aworldKey \u5fc5\u987b\u5728\u4e16\u754c\u7c3f\u91cc\uff09----
  const current = o['current'];
  if (current === null || typeof current !== 'object' || Array.isArray(current)) {
    add('/current', 'current \u5fc5\u987b\u662f\u5bf9\u8c61');
  } else {
    const co = current as Record<string, Json>;
    const state = co['state'];
    if (state === 'idle') {
      // \u7a7a\u95f2\u65f6\u4e0d\u5e94\u5e26 worldKey
      if (co['worldKey'] !== undefined) {
        add('/current/worldKey', 'idle \u65f6\u4e0d\u5e94\u6709 worldKey');
      }
    } else if (state === 'joining' || state === 'in-world' || state === 'leaving') {
      const wk = co['worldKey'];
      if (typeof wk !== 'string' || wk.trim() === '') {
        add('/current/worldKey', 'current \u975e idle \u65f6 worldKey \u5fc5\u987b\u662f\u975e\u7a7a\u5b57\u7b26\u4e32');
      } else if (!seenKeys.has(wk)) {
        // \u8fd9\u662f\u90a3\u79cd\u300c\u8bf4\u5728\u67d0\u4e2a\u4e16\u754c\u3001\u4f46\u4e16\u754c\u7c3f\u91cc\u6ca1\u5b83\u300d\u7684\u534a\u622a\u72b6\u6001
        add('/current/worldKey', `current \u6307\u5411\u7684 worldKey ${wk} \u4e0d\u5728\u4e16\u754c\u7c3f\u91cc`);
      }
      const since = co['since'];
      if (typeof since !== 'string' || Number.isNaN(Date.parse(since))) {
        add('/current/since', 'current.since \u5fc5\u987b\u662f\u53ef\u89e3\u6790\u7684\u65f6\u95f4\u5b57\u7b26\u4e32');
      }
      const bodyId = co['bodyId'];
      if (bodyId !== null && typeof bodyId !== 'string') {
        add('/current/bodyId', 'current.bodyId \u5fc5\u987b\u662f\u5b57\u7b26\u4e32\u6216 null');
      }
    } else {
      add('/current/state', `\u672a\u77e5\u7684 current.state\uff1a${String(state)}`);
    }
  }

  // ---- policy ----
  const policy = o['policy'];
  if (policy === null || typeof policy !== 'object' || Array.isArray(policy)) {
    add('/policy', 'policy \u5fc5\u987b\u662f\u5bf9\u8c61');
  } else {
    const po = policy as Record<string, Json>;
    const fu = po['followUser'];
    if (fu !== 'prefer' && fu !== 'neutral' && fu !== 'avoid') {
      add('/policy/followUser', `followUser \u5fc5\u987b\u662f prefer/neutral/avoid\uff0c\u5b9e\u9645\uff1a${String(fu)}`);
    }
    const cd = po['joinCooldownMs'];
    if (typeof cd !== 'number' || !Number.isFinite(cd) || cd < 0) {
      add('/policy/joinCooldownMs', 'joinCooldownMs \u5fc5\u987b\u662f\u975e\u8d1f\u6709\u9650\u6570');
    }
    const mfs = po['maxFailStreak'];
    if (typeof mfs !== 'number' || !Number.isInteger(mfs) || mfs < 1) {
      add('/policy/maxFailStreak', 'maxFailStreak \u5fc5\u987b\u662f\u6b63\u6574\u6570');
    }
  }

  // ---- history ----
  const history = o['history'];
  if (!Array.isArray(history)) {
    add('/history', 'history \u5fc5\u987b\u662f\u6570\u7ec4');
  } else if (history.length > MAX_HISTORY_PER_SAVE) {
    add('/history', `history \u8d85\u8fc7\u4e0a\u9650 ${String(MAX_HISTORY_PER_SAVE)}`);
  }

  // ---- entityConfig（可选；旧存档无此键）----
  const entityConfig = o['entityConfig'];
  if (entityConfig !== undefined) {
    if (entityConfig === null || typeof entityConfig !== 'object' || Array.isArray(entityConfig)) {
      add('/entityConfig', 'entityConfig 必须是对象（pluginId -> 配置对象）');
    } else {
      const cfgEntries = Object.entries(entityConfig as Record<string, Json>);
      if (cfgEntries.length > MAX_ENTITY_CONFIG_ENTRIES) {
        add('/entityConfig', `实体配置条目超过上限 ${String(MAX_ENTITY_CONFIG_ENTRIES)}`);
      }
      // 体积闸：不设的话单个插件能把任意大的对象写进存档，
      // 之后每次 list / join / 读档都要全量解析一遍。
      let totalBytes = 0;
      for (const [pluginId, cfg] of cfgEntries) {
        const p = `/entityConfig/${pluginId.replace(/~/g, '~0').replace(/\//g, '~1')}`;
        if (cfg === null || typeof cfg !== 'object' || Array.isArray(cfg)) {
          add(p, '实体配置必须是对象');
          continue;
        }
        totalBytes += Buffer.byteLength(JSON.stringify(cfg), 'utf8');
        // 存档是明文落盘的。密钥引用一旦混进来，等于把「该去哪读密钥」也写进了可读文件，
        // 而且是内核没预期的形状——按既有 fail-closed 口径直接判损坏，不做静默清洗。
        const secretPath = findSecretRefPath(cfg, p);
        if (secretPath !== null) {
          add(secretPath, '实体配置禁止包含 $secretRef 引用');
        }
      }
      if (totalBytes > MAX_ENTITY_CONFIG_BYTES) {
        add('/entityConfig', `实体配置体积超过上限 ${String(MAX_ENTITY_CONFIG_BYTES)} 字节`);
      }
    }
  }

  if (d.length > 0) return { ok: false, diagnostics: d };

  // \u6821\u9a8c\u901a\u8fc7\uff0c\u65ad\u8a00\u4e3a\u5b8c\u6574\u5f62\u72b6\u3002
  // \u8fd9\u91cc\u7684 as \u662f\u6709\u4fdd\u8bc1\u7684\uff1a\u4e0a\u9762\u5df2\u9010\u5b57\u6bb5\u9a8c\u8fc7\u4e86\u3002
  const save = o as unknown as PlaySave;
  const migrated = sv !== PLAY_SAVE_SCHEMA_VERSION;
  return { ok: true, save, migrated };
}

/** \u4ece\u7248\u672c\u5dee\u5f02\u751f\u6210\u7684\u7ed3\u679c\u91cc\u53d6\u51fa\u53ef\u5199\u7684\u5b58\u6863\uff08\u5c06 schemaVersion \u5347\u5230\u5f53\u524d\uff09\u3002 */
export function upgradeSave(save: PlaySave): PlaySave {
  if (save.schemaVersion === PLAY_SAVE_SCHEMA_VERSION) return save;
  return { ...save, schemaVersion: PLAY_SAVE_SCHEMA_VERSION };
}

/**
 * 在任意深度查找 `{ $secretRef: ... }` 标记，返回首个命中的 JSON Pointer。
 *
 * 只认「恰好只有一个键且叫 `$secretRef`」的形状，与 PluginLoader 的判定口径一致——
 * 用户配置里若恰好有个字段叫 `$secretRef` 且还带别的键，那不是引用标记。
 *
 * **导出是为了让写侧复用同一份判定**。读写两侧各写一份扫描，必然漂移：
 * 写侧漏判 → 存进自己读侧拒收的形状 → 该存档此后永久读不出（fail-closed）。
 * 这类「自己把自己写死」的数据损坏，比任何功能缺失都严重。
 */
export function findSecretRefPath(node: Json, path: string): string | null {
  if (node === null || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const [i, item] of node.entries()) {
      const hit = findSecretRefPath(item, `${path}/${String(i)}`);
      if (hit !== null) return hit;
    }
    return null;
  }
  const obj = node as Record<string, Json>;
  const keys = Object.keys(obj);
  if (keys.length === 1 && keys[0] === '$secretRef') return path;
  for (const key of keys) {
    const hit = findSecretRefPath(
      obj[key] as Json,
      `${path}/${key.replace(/~/g, '~0').replace(/\//g, '~1')}`,
    );
    if (hit !== null) return hit;
  }
  return null;
}
