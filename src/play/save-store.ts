/**
 * \u5b58\u6863\u5b58\u50a8\uff1a\u8bfb / \u5199 / \u8fc1\u79fb\u4e00\u4efd\u5b9e\u4f53\u7684\u6e38\u73a9\u5b58\u6863\u3002
 *
 * ## \u9694\u79bb\u662f\u786c\u8981\u6c42\uff0c\u4e0d\u662f\u7ea6\u5b9a
 *
 * \u6240\u6709\u65b9\u6cd5\u7684\u7b2c\u4e00\u53c2\u6570\u90fd\u662f `entityId`\uff0c**\u6ca1\u6709\u300c\u5217\u51fa\u6240\u6709\u5b9e\u4f53\u5b58\u6863\u300d\u7684\u65b9\u6cd5**\u3002
 * \u8def\u5f84\u53ea\u7531 `entityId` \u51b3\u5b9a\uff08\u52a0\u4e0a\u7b2c\u4e00\u5c42\u7ed9\u7684 `saveKey`\uff09\uff0c\u4e0d\u63a5\u53d7\u4efb\u4f55\u5916\u90e8\u62fc\u63a5\u7684\u8def\u5f84\u7247\u6bb5\u3002
 * \u8fd9\u610f\u5473\u7740 A \u5b9e\u4f53\u5728 API \u5c42\u9762\u5c31\u6ca1\u6709\u624b\u6bb5\u78b0\u5230 B \u5b9e\u4f53\u7684\u5b58\u6863\u3002
 *
 * ## \u5e76\u53d1\uff1a\u6309\u5b9e\u4f53\u4e32\u884c
 *
 * \u540c\u4e00\u5b9e\u4f53\u7684\u5199\u64cd\u4f5c\u5728\u4e00\u628a\u9501\u91cc\u4e32\u884c\u3002\u4e0d\u540c\u5b9e\u4f53\u4e92\u4e0d\u5f71\u54cd\u3002
 * \u6ca1\u6709\u9501\u7684\u8bdd\u300c\u8bfb \u2192 \u6539 \u2192 \u5199\u300d\u4f1a\u4e92\u76f8\u8986\u76d6\uff0c`revision` \u4e5f\u5c31\u4e0d\u518d\u5355\u8c03\u3002
 *
 * ## \u574f\u6587\u4ef6 fail-closed
 *
 * \u89e3\u6790\u5931\u8d25\u65f6**\u4e0d\u8986\u76d6\u3001\u4e0d\u731c\u6d4b\u3001\u4e0d\u964d\u7ea7\u6210\u7a7a\u5b58\u6863**\u3002\u628a\u5b83\u6807\u6210 corrupt \u5e76\u62d2\u7edd\u4e00\u5207\u5199\u3002
 * \u81ea\u52a8\u201c\u4fee\u590d\u201d\u574f\u6570\u636e\u6bd4\u4e22\u5931\u5b83\u66f4\u7cdf\u2014\u2014\u4f60\u4e0d\u4f1a\u77e5\u9053\u4e22\u4e86\u4ec0\u4e48\u3002
 */

import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Json } from '@wisp/plugin-api';
import {
  MAX_SAVES_PER_ENTITY,
  PLAY_SAVE_SCHEMA_VERSION,
  SAVE_KEY_RE,
  emptySave,
  parsePlaySave,
  upgradeSave,
  type PlaySave,
  type PlaySaveDiagnostic,
} from './save-schema.js';

/** \u5b58\u50a8\u64cd\u4f5c\u5931\u8d25\u7684\u539f\u56e0\u7801\u3002 */
export type PlayStoreErrorCode =
  /** `entityId` / `saveKey` \u4e0d\u5408\u6cd5\uff08\u5982\u542b\u8def\u5f84\u5b57\u7b26\uff09\u3002 */
  | 'PLAY_STORE_BAD_ARG'
  /** \u5b58\u6863\u6587\u4ef6\u5b58\u5728\u4f46\u89e3\u6790\u4e0d\u4e86\u3002 */
  | 'PLAY_STORE_CORRUPT'
  /** \u5199\u76d8\u5931\u8d25\u3002 */
  | 'PLAY_STORE_WRITE_FAILED'
  /** \u5e42\u7b49\u51b2\u7a81\uff1a`expectRevision` \u4e0e\u5b9e\u9645\u4e0d\u7b26\u3002 */
  | 'PLAY_STORE_REVISION_CONFLICT'
  /** \u5b9e\u4f53\u7684\u5b58\u6863\u6570\u8d85\u9650\u3002 */
  | 'PLAY_SAVE_LIMIT'
  /** \u5df2\u6709\u53e6\u4e00\u4efd\u5b58\u6863\u5904\u4e8e `in-world`\u3002 */
  | 'PLAY_SAVE_DUPLICATE_CURRENT';

/** \u5b58\u50a8\u9519\u8bef\u3002 */
export class PlayStoreError extends Error {
  readonly code: PlayStoreErrorCode;
  readonly detail: readonly PlaySaveDiagnostic[];

  constructor(code: PlayStoreErrorCode, message: string, detail: readonly PlaySaveDiagnostic[] = []) {
    super(message);
    this.name = 'PlayStoreError';
    this.code = code;
    this.detail = detail;
  }
}

/** \u8bfb\u53d6\u7ed3\u679c\uff1a\u5b58\u5728\u5c31\u8fd4\u56de\u771f\u5b9e\u5b58\u6863\uff0c\u4e0d\u5b58\u5728\u8fd4\u56de\u300c\u7a7a\u5b58\u6863\u300d\u4e14 `exists: false`\u3002 */
export type ReadResult =
  | { readonly exists: false; readonly save: PlaySave }
  | { readonly exists: true; readonly save: PlaySave; readonly migrated: boolean };

/** \u4e00\u4e2a\u5b9e\u4f53\u5f53\u524d\u7684\u6240\u6709\u5b58\u6863\u6458\u8981\uff08\u4e0d\u542b\u8eab\u4efd\u503c\uff09\u3002 */
export interface SaveSummary {
  readonly saveKey: string;
  readonly pluginId: string;
  readonly gameId: string;
  readonly revision: number;
  readonly currentState: 'idle' | 'joining' | 'in-world' | 'leaving';
  readonly worldCount: number;
}

/** \u5199\u5165\u914d\u7f6e\u3002 */
export interface PlaySaveStoreOptions {
  /** \u6570\u636e\u76ee\u5f55\uff08`<dataDir>`\uff09\u3002 */
  readonly dataDir: string;
  /** \u53d6\u5f53\u524d\u65f6\u95f4\uff08ISO \u5b57\u7b26\u4e32\uff09\u3002\u6d4b\u8bd5\u53ef\u6ce8\u5165\u56fa\u5b9a\u503c\u3002 */
  readonly now?: () => string;
}

/** \u6539\u52a8\u51fd\u6570\uff1a\u62ff\u5230\u5f53\u524d\u5b58\u6863\uff0c\u8fd4\u56de\u65b0\u7684\u3002 */
export type SavePatch = (current: PlaySave) => PlaySave;

/** \u4e00\u628a\u5f88\u7b80\u5355\u7684\u4e32\u884c\u9501\uff1a\u6309 key \u6392\u961f\u3002 */
class KeyedLock {
  readonly #tails = new Map<string, Promise<unknown>>();

  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.#tails.get(key) ?? Promise.resolve();
    // \u524d\u4e00\u6b21\u5931\u8d25\u4e0d\u5e94\u963b\u585e\u540e\u4e00\u6b21
    const start = prev.catch(() => undefined);
    const done = start.then(fn);
    // \u5b58\u7684\u662f\u300c\u5b8c\u6210\u300d\u800c\u4e0d\u662f\u300c\u6210\u529f\u300d\uff0c\u5426\u5219\u4e00\u6b21\u5931\u8d25\u4f1a\u628a\u9501\u5361\u6b7b
    this.#tails.set(
      key,
      done.catch(() => undefined),
    );
    try {
      return await done;
    } finally {
      // \u6e05\u7406\uff1a\u5982\u679c\u5c3e\u5df4\u5c31\u662f\u81ea\u5df1\uff0c\u5c31\u53ef\u4ee5\u5220\u4e86\uff0c\u907f\u514d Map \u65e0\u9650\u957f\u5927
      if (this.#tails.get(key) === done || this.#tails.get(key) === undefined) {
        this.#tails.delete(key);
      }
    }
  }
}

/** \u6821\u9a8c\u4e00\u4e2a\u8def\u5f84\u7247\u6bb5\u662f\u5426\u5b89\u5168\uff08\u4e0d\u5f97\u542b\u8def\u5f84\u5206\u9694\u7b26\u4e0e\u7236\u76ee\u5f55\u5f15\u7528\uff09\u3002 */
function assertSafeSegment(value: string, label: string): void {
  if (value.trim() === '') {
    throw new PlayStoreError('PLAY_STORE_BAD_ARG', `${label} \u4e0d\u80fd\u4e3a\u7a7a`);
  }
  if (value.includes('/') || value.includes('\\') || value.includes('..') || value.includes('\0')) {
    throw new PlayStoreError('PLAY_STORE_BAD_ARG', `${label} \u542b\u975e\u6cd5\u5b57\u7b26\uff1a${value}`);
  }
}

/**
 * \u5b9e\u4f53\u79c1\u6709\u7684\u6e38\u73a9\u5b58\u6863\u5b58\u50a8\u3002
 *
 * \u76ee\u5f55\uff1a`<dataDir>/entities/<entityId>/play/saves/<saveKey>.json`
 */
export class PlaySaveStore {
  readonly #dataDir: string;
  readonly #now: () => string;
  readonly #lock = new KeyedLock();

  constructor(options: PlaySaveStoreOptions) {
    this.#dataDir = options.dataDir;
    this.#now = options.now ?? (() => new Date().toISOString());
  }

  /** \u5b9e\u4f53\u7684\u5b58\u6863\u76ee\u5f55\u3002 */
  #savesDir(entityId: string): string {
    assertSafeSegment(entityId, 'entityId');
    return join(this.#dataDir, 'entities', entityId, 'play', 'saves');
  }

  /** \u4e00\u4efd\u5b58\u6863\u7684\u6587\u4ef6\u8def\u5f84\u3002 */
  #savePath(entityId: string, saveKey: string): string {
    if (!SAVE_KEY_RE.test(saveKey)) {
      throw new PlayStoreError(
        'PLAY_STORE_BAD_ARG',
        `saveKey \u5f62\u5f0f\u975e\u6cd5\uff08\u5e94\u4e3a p-<16hex>\uff09\uff1a${saveKey}`,
      );
    }
    return join(this.#savesDir(entityId), `${saveKey}.json`);
  }

  /** \u9501\u7684\u952e\uff1a\u6309\u5b9e\u4f53\u4e32\u884c\u3002 */
  #lockKey(entityId: string): string {
    return 'entity:' + entityId;
  }

  /**
   * \u8bfb\u4e00\u4efd\u5b58\u6863\u3002
   *
   * \u6587\u4ef6\u4e0d\u5b58\u5728**\u4e0d\u662f\u9519\u8bef**\uff1a\u8fd4\u56de\u300c\u7a7a\u5b58\u6863\u300d\u5185\u5b58\u6295\u5f71\uff08`exists: false`\uff09\uff0c\u4e0d\u843d\u76d8\u3002
   * \u6587\u4ef6\u5b58\u5728\u4f46\u574f\u4e86\uff1a\u629b `PLAY_STORE_CORRUPT`\u3002
   */
  async read(entityId: string, pluginId: string, gameId: string, saveKey: string): Promise<ReadResult> {
    const path = this.#savePath(entityId, saveKey);

    let text: string;
    try {
      text = await readFile(path, 'utf8');
    } catch (err) {
      if (isNotFound(err)) {
        return {
          exists: false,
          save: emptySave({ entityId, pluginId, gameId, saveKey, now: this.#now() }),
        };
      }
      throw new PlayStoreError('PLAY_STORE_BAD_ARG', `\u8bfb\u53d6\u5b58\u6863\u5931\u8d25\uff1a${String(err)}`);
    }

    let raw: Json;
    try {
      raw = JSON.parse(text) as Json;
    } catch (err) {
      throw new PlayStoreError('PLAY_STORE_CORRUPT', `\u5b58\u6863 JSON \u89e3\u6790\u5931\u8d25\uff1a${String(err)}`);
    }

    const parsed = parsePlaySave(raw, { entityId, saveKey });
    if (!parsed.ok) {
      throw new PlayStoreError('PLAY_STORE_CORRUPT', '\u5b58\u6863\u6821\u9a8c\u672a\u901a\u8fc7', parsed.diagnostics);
    }

    // \u7248\u672c\u843d\u540e\u65f6\u5728\u8bfb\u53d6\u8def\u5f84\u4e0a\u5c31\u5730\u5347\u7ea7\u5e76\u56de\u5199\uff08\u539f\u5b50\u5199\uff09\u3002
    if (parsed.migrated) {
      const upgraded = upgradeSave(parsed.save);
      await this.#writeAtomic(path, upgraded);
      return { exists: true, save: upgraded, migrated: true };
    }

    return { exists: true, save: parsed.save, migrated: false };
  }

  /**
   * \u66f4\u65b0\u4e00\u4efd\u5b58\u6863\uff1a\u8bfb \u2192 patch \u2192 revision+1 \u2192 \u539f\u5b50\u5199\u3002
   *
   * \u5168\u7a0b\u5728\u5b9e\u4f53\u7ea7\u9501\u5185\uff0c\u6240\u4ee5\u5e76\u53d1\u8c03\u7528\u4f1a\u4e32\u884c\u3001`revision` \u5355\u8c03\u3002
   *
   * `expectRevision` \u975e null \u65f6\u505a\u4e50\u89c2\u9501\uff1a\u4e0d\u7b26\u5c31\u62a5 `PLAY_STORE_REVISION_CONFLICT`\uff0c
   * **\u4e0d\u5199\u76d8**\u3002
   */
  async update(
    entityId: string,
    pluginId: string,
    gameId: string,
    saveKey: string,
    patch: SavePatch,
    expectRevision: number | null = null,
  ): Promise<PlaySave> {
    return this.#lock.run(this.#lockKey(entityId), async () => {
      const current = await this.read(entityId, pluginId, gameId, saveKey);

      if (expectRevision !== null && current.save.revision !== expectRevision) {
        throw new PlayStoreError(
          'PLAY_STORE_REVISION_CONFLICT',
          `\u671f\u671b revision ${String(expectRevision)}\uff0c\u5b9e\u9645 ${String(current.save.revision)}`,
        );
      }

      const patched = patch(current.save);
      const next: PlaySave = {
        ...patched,
        // \u8fd9\u56db\u4e2a\u5b57\u6bb5\u7531\u5b58\u50a8\u5c42\u5355\u65b9\u9762\u51b3\u5b9a\uff0c\u4e0d\u8ba9 patch \u6539\uff0c
        // \u5426\u5219\u4e00\u6b21\u624b\u8bef\u5c31\u80fd\u8ba9 revision \u56de\u9000\u6216\u8eab\u4efd\u4e32\u95e8\u3002
        schemaVersion: PLAY_SAVE_SCHEMA_VERSION,
        saveKey,
        entityId,
        pluginId,
        revision: current.save.revision + 1,
        updatedAt: this.#now(),
      };

      await this.#writeAtomic(this.#savePath(entityId, saveKey), next);
      return next;
    });
  }

  /**
   * \u521b\u5efa\u4e00\u4efd\u7a7a\u5b58\u6863\uff08\u5e42\u7b49\uff1a\u5df2\u5b58\u5728\u5219\u76f4\u63a5\u8fd4\u56de\u73b0\u6709\u7684\uff09\u3002
   *
   * \u65b0\u5efa\u524d\u68c0\u67e5\u8be5\u5b9e\u4f53\u7684\u5b58\u6863\u6570\u662f\u5426\u8d85\u9650\u3002
   */
  async ensure(
    entityId: string,
    pluginId: string,
    gameId: string,
    saveKey: string,
  ): Promise<PlaySave> {
    return this.#lock.run(this.#lockKey(entityId), async () => {
      const current = await this.read(entityId, pluginId, gameId, saveKey);
      if (current.exists) return current.save;

      const existing = await this.listSaves(entityId);
      if (existing.length >= MAX_SAVES_PER_ENTITY) {
        throw new PlayStoreError(
          'PLAY_SAVE_LIMIT',
          `\u5b9e\u4f53 ${entityId} \u7684\u5b58\u6863\u6570\u5df2\u8fbe\u4e0a\u9650 ${String(MAX_SAVES_PER_ENTITY)}`,
        );
      }

      const fresh: PlaySave = {
        ...emptySave({ entityId, pluginId, gameId, saveKey, now: this.#now() }),
        revision: 1,
      };
      await this.#writeAtomic(this.#savePath(entityId, saveKey), fresh);
      return fresh;
    });
  }

  /**
   * \u5220\u9664\u4e00\u4efd\u5b58\u6863\u3002
   *
   * \u5e42\u7b49\uff1a\u6587\u4ef6\u4e0d\u5b58\u5728\u65f6\u8fd4\u56de `null`\uff0c\u4e0d\u62a5\u9519\u3002
   * \u8fd4\u56de\u5220\u9664\u524d\u7684\u6458\u8981\uff08**\u4e0d\u542b\u8eab\u4efd\u503c**\uff09\u3002
   */
  async forget(entityId: string, saveKey: string): Promise<SaveSummary | null> {
    return this.#lock.run(this.#lockKey(entityId), async () => {
      const path = this.#savePath(entityId, saveKey);
      let text: string;
      try {
        text = await readFile(path, 'utf8');
      } catch (err) {
        if (isNotFound(err)) return null;
        throw new PlayStoreError('PLAY_STORE_BAD_ARG', `\u8bfb\u53d6\u5b58\u6863\u5931\u8d25\uff1a${String(err)}`);
      }

      let summary: SaveSummary | null = null;
      try {
        const parsed = parsePlaySave(JSON.parse(text) as Json);
        if (parsed.ok) summary = summarize(parsed.save);
      } catch {
        // \u574f\u6587\u4ef6\u4e5f\u7167\u5220\uff08\u7528\u6237\u8981\u5fd8\u6389\u5b83\uff09\uff0c\u4f46\u62ff\u4e0d\u5230\u6458\u8981
      }

      await rm(path, { force: true });
      return summary;
    });
  }

  /**
   * \u5217\u51fa\u4e00\u4e2a\u5b9e\u4f53\u7684\u6240\u6709\u5b58\u6863\u6458\u8981\u3002
   *
   * \u53ea\u80fd\u5217\u67d0\u4e2a\u5b9e\u4f53\u7684\uff1a\u6ca1\u6709\u300c\u5217\u51fa\u6240\u6709\u5b9e\u4f53\u300d\u7684\u65b9\u6cd5\uff0c\u90a3\u4f1a\u6253\u7834\u79c1\u6709\u6027\u3002
   */
  async listSaves(entityId: string): Promise<readonly SaveSummary[]> {
    const dir = this.#savesDir(entityId);
    let names: string[];
    try {
      const { readdir } = await import('node:fs/promises');
      names = await readdir(dir);
    } catch (err) {
      if (isNotFound(err)) return [];
      throw new PlayStoreError('PLAY_STORE_BAD_ARG', `\u5217\u76ee\u5f55\u5931\u8d25\uff1a${String(err)}`);
    }

    const out: SaveSummary[] = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const saveKey = name.slice(0, -'.json'.length);
      if (!SAVE_KEY_RE.test(saveKey)) continue;
      try {
        const text = await readFile(join(dir, name), 'utf8');
        const parsed = parsePlaySave(JSON.parse(text) as Json);
        if (parsed.ok) out.push(summarize(parsed.save));
      } catch {
        // \u574f\u6587\u4ef6\u4e0d\u8ba9\u6574\u4e2a\u5217\u8868\u62a5\u9519\u2014\u2014\u5217\u8868\u662f\u8bca\u65ad\u5165\u53e3\uff0c
        // \u62a5\u9519\u4f1a\u8ba9\u4eba\u65e0\u6cd5\u770b\u5230\u5176\u4ed6\u597d\u7684\u5b58\u6863\u3002
      }
    }
    // \u6309 saveKey \u6392\u5e8f\uff0c\u4fdd\u8bc1\u8f93\u51fa\u7a33\u5b9a
    out.sort((a, b) => (a.saveKey < b.saveKey ? -1 : a.saveKey > b.saveKey ? 1 : 0));
    return out;
  }

  /**
   * \u68c0\u67e5\u662f\u5426\u5df2\u6709\u53e6\u4e00\u4efd\u5b58\u6863\u5904\u4e8e `in-world`\u3002
   *
   * 同一实体任意时刻只能在一个世界内（跨插件并发入服会产生状态冲突），所以「我现在在哪」必须全局唯一。
   *
   * \u53d1\u73b0\u51b2\u7a81\u65f6**\u4e0d\u81ea\u52a8\u6e05\u7406**\uff08\u90a3\u4f1a\u63a9\u76d6 bug\uff09\uff0c\u62a5\u9519\u8ba9\u4eba\u53bb\u770b\u3002
   */
  async assertNoOtherInWorld(entityId: string, exceptSaveKey: string): Promise<void> {
    const all = await this.listSaves(entityId);
    const conflict = all.find((s) => s.currentState === 'in-world' && s.saveKey !== exceptSaveKey);
    if (conflict !== undefined) {
      throw new PlayStoreError(
        'PLAY_SAVE_DUPLICATE_CURRENT',
        `\u5b9e\u4f53 ${entityId} \u5df2\u6709\u53e6\u4e00\u4efd\u5b58\u6863\u5904\u4e8e in-world\uff1a${conflict.saveKey}`,
      );
    }
  }

  /**
   * \u539f\u5b50\u5199\uff1a\u5148\u5199\u4e34\u65f6\u6587\u4ef6\u518d rename\u3002
   *
   * \u26a0\ufe0f **\u5199\u524d\u81ea\u68c0**\uff1a\u843d\u76d8\u524d\u5148\u7528\u540c\u4e00\u4e2a `parsePlaySave` \u8dd1\u4e00\u904d\u3002
   *
   * \u4e3a\u4ec0\u4e48\u8fd9\u662f\u786c\u8981\u6c42\u800c\u4e0d\u662f\u4fdd\u9669\uff1a\u8bfb\u4fa7\u662f fail-closed \u7684\uff08\u89e3\u6790\u4e0d\u8fc7\u5c31\u5224 corrupt\uff0c
   * \u62d2\u7edd\u4e00\u5207\u8bfb\u5199\uff09\u3002\u8fd9\u610f\u5473\u7740**\u4efb\u4f55**\u80fd\u5199\u8fdb\u53bb\u5374\u8bfb\u4e0d\u56de\u6765\u7684\u5f62\u72b6\uff0c\u90fd\u4f1a\u628a\u8be5\u5b9e\u4f53
   * \u8fd9\u4efd\u5b58\u6863\u53d8\u6210\u7816 \u2014\u2014 \u8bfb\u4e0d\u51fa\u3001\u5199\u4e0d\u8fdb\u3001listSaves \u8fd8\u4f1a\u9759\u9ed8\u8df3\u8fc7\u5b83\uff0c\u7528\u6237\u53ea\u770b\u5230
   * \u300c\u5b58\u6863\u6d88\u5931\u4e86\u300d\u3002
   *
   * \u5386\u53f2\u4e0a\u5df2\u7ecf\u8e29\u8fc7\u4e24\u6b21\u540c\u578b\u4e8b\u6545\uff1a`$secretRef` \u6df7\u5165\u3001\u4ee5\u53ca\u4f53\u79ef/\u6761\u76ee\u6570\u8d85\u9650
   * \uff08\u4e0a\u9650\u53ea\u52a0\u5728\u8bfb\u4fa7\uff09\u3002\u9010\u4e2a\u5728\u8c03\u7528\u65b9\u52a0\u95f8\u95e8\u7b49\u4e8e\u6bcf\u6b21\u65b0\u589e\u6821\u9a8c\u90fd\u8981\u8bb0\u5f97\u540c\u6b65\u4e24\u5904\uff1b
   * \u5728\u8fd9\u4e00\u5904\u7528\u8bfb\u4fa7\u540c\u4e00\u4efd\u5224\u5b9a\u515c\u5e95\uff0c\u624d\u80fd\u4fdd\u8bc1\u300c\u5199\u8fdb\u53bb\u7684\u4e00\u5b9a\u8bfb\u5f97\u56de\u6765\u300d\u8fd9\u4e2a\u4e0d\u53d8\u91cf\u3002
   */
  async #writeAtomic(path: string, save: PlaySave): Promise<void> {
    // \u7528\u4e0e\u8bfb\u4fa7\u5b8c\u5168\u76f8\u540c\u7684\u89e3\u6790\u5668\u9a8c\u8bc1\u5f85\u5199\u5185\u5bb9\u3002\u8fd9\u91cc\u7684 `raw` \u662f**\u5c06\u8981\u843d\u76d8**\u7684
    // JSON \u5f62\u6001\uff08\u7ecf\u8fc7\u4e00\u6b21\u5e8f\u5217\u5316\u5f80\u8fd4\uff09\uff0c\u786e\u4fdd\u6bd4\u5bf9\u7684\u662f\u78c1\u76d8\u4e0a\u771f\u6b63\u4f1a\u5b58\u5728\u7684\u5f62\u72b6\u3002
    const raw = JSON.parse(JSON.stringify(save)) as Json;
    const selfCheck = parsePlaySave(raw);
    if (!selfCheck.ok) {
      throw new PlayStoreError(
        'PLAY_STORE_WRITE_FAILED',
        `\u5b58\u6863\u81ea\u68c0\u672a\u901a\u8fc7\uff0c\u62d2\u7edd\u5199\u5165\uff08\u5426\u5219\u8be5\u5b58\u6863\u5c06\u6c38\u4e45\u4e0d\u53ef\u8bfb\uff09\uff1a${selfCheck.diagnostics
          .map((d) => `${d.path}: ${d.message}`)
          .join('; ')}`,
        selfCheck.diagnostics,
      );
    }

    const dir = dirname(path);
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 });
    } catch (err) {
      throw new PlayStoreError('PLAY_STORE_WRITE_FAILED', `\u5efa\u76ee\u5f55\u5931\u8d25\uff1a${String(err)}`);
    }

    const tmp = path + '.tmp-' + String(process.pid) + '-' + String(Date.now());
    const body = JSON.stringify(save, null, 2) + '\n';
    try {
      await writeFile(tmp, body, { encoding: 'utf8', mode: 0o600 });
      await rename(tmp, path);
    } catch (err) {
      // \u5931\u8d25\u65f6\u6e05\u6389\u4e34\u65f6\u6587\u4ef6\uff0c\u4e0d\u7559\u5783\u573e
      await rm(tmp, { force: true }).catch(() => undefined);
      throw new PlayStoreError('PLAY_STORE_WRITE_FAILED', `\u5199\u5b58\u6863\u5931\u8d25\uff1a${String(err)}`);
    }
  }

  /** \u5b58\u6863\u6587\u4ef6\u662f\u5426\u5b58\u5728\uff08\u8bca\u65ad\u7528\uff09\u3002 */
  async exists(entityId: string, saveKey: string): Promise<boolean> {
    try {
      const s = await stat(this.#savePath(entityId, saveKey));
      return s.isFile();
    } catch {
      return false;
    }
  }
}

/** \u628a\u5b58\u6863\u538b\u6210\u4e0d\u542b\u8eab\u4efd\u7684\u6458\u8981\u3002 */
function summarize(save: PlaySave): SaveSummary {
  return {
    saveKey: save.saveKey,
    pluginId: save.pluginId,
    gameId: save.gameId,
    revision: save.revision,
    currentState: save.current.state,
    worldCount: save.worlds.length,
  };
}

/** \u5224\u65ad\u4e00\u4e2a\u5f02\u5e38\u662f\u4e0d\u662f ENOENT\u3002 */
function isNotFound(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { code?: unknown }).code === 'ENOENT'
  );
}
