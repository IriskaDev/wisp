/**
 * \u7528\u6237\u6863\u6848\uff1a\u7528\u6237\u5728\u5404\u6e38\u620f\u91cc\u53eb\u4ec0\u4e48\u540d\u5b57\u3002
 *
 * ## \u4e3a\u4ec0\u4e48\u9700\u8981\u5b83
 *
 * \u7b2c\u4e8c\u5c42\u8981\u56de\u7b54\u300c\u7528\u6237\u5728\u54ea\u4e2a\u4e16\u754c\u300d\u3002\u4e00\u79cd\u65b9\u5f0f\u662f\u4eba\u4e3b\u52a8\u4e0a\u62a5\uff08`play.presence.report`\uff09\u3002
 * \u53e6\u4e00\u79cd\u662f**\u5b9e\u4f53\u81ea\u5df1\u770b\u5230**\u2014\u2014\u5b83\u5df2\u7ecf\u5728\u67d0\u4e2a\u4e16\u754c\u91cc\uff0c\u89c2\u5bdf\u5230\u6709\u4eba\u8bf4\u8bdd\uff0c
 * \u5982\u679c\u90a3\u4e2a\u4eba\u540d\u5b57\u5c31\u662f\u7528\u6237\u5728\u8fd9\u4e2a\u6e38\u620f\u91cc\u7684\u8d26\u53f7\uff0c\u90a3\u5c31\u662f\u786e\u51ff\u7684\u8bc1\u636e\u3002
 *
 * \u4f46\u300c\u54ea\u4e2a\u540d\u5b57\u7b97\u7528\u6237\u300d\u8fd9\u4ef6\u4e8b\uff0c\u5185\u6838\u81ea\u5df1\u662f\u4e0d\u53ef\u80fd\u77e5\u9053\u7684\u3002\u5fc5\u987b\u6709\u4eba\u544a\u8bc9\u5b83\u3002
 *
 * ## \u4e3a\u4ec0\u4e48\u653e\u5728\u5168\u5c40
 *
 * \u5b83\u63cf\u8ff0\u7684\u662f**\u7528\u6237\u81ea\u5df1**\uff0c\u4e0d\u662f\u67d0\u4e2a\u5b9e\u4f53\u3002\u591a\u4e2a\u5b9e\u4f53\u90fd\u8981\u7528\u540c\u4e00\u4efd\u300c\u8001\u5e08\u7684 MC \u8d26\u53f7\u662f X\u300d\u3002
 * \u653e\u8fdb\u5b9e\u4f53\u79c1\u6709\u5b58\u6863\u7684\u8bdd\uff0c\u6bcf\u4e2a\u5b9e\u4f53\u90fd\u8981\u91cd\u590d\u767b\u8bb0\u4e00\u904d\uff0c\u800c\u4e14\u4fee\u6539\u65f6\u8981\u6539 N \u4efd\u3002
 *
 * ## \u4e0e presence \u7684\u533a\u522b
 *
 * | | \u5b58\u4ec0\u4e48 | \u53d8\u5316\u9891\u7387 |
 * |---|---|---|
 * | \u7528\u6237\u6863\u6848 | \u300c\u7528\u6237\u53eb\u4ec0\u4e48\u540d\u5b57\u300d | \u51e0\u4e4e\u4e0d\u53d8 |
 * | presence | \u300c\u7528\u6237\u73b0\u5728\u5728\u54ea\u300d | \u9891\u7e41\u53d8\u5316\uff0c\u6709\u8fc7\u671f |
 *
 * \u4e24\u8005\u5206\u5f00\uff0c\u56e0\u4e3a\u4e00\u4e2a\u662f\u8eab\u4efd\u5c5e\u6027\u3001\u4e00\u4e2a\u662f\u65f6\u6548\u4e8b\u5b9e\u3002
 */

import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/** \u6863\u6848\u6587\u4ef6\u7684 schema \u7248\u672c\u3002 */
export const USER_PROFILE_SCHEMA_VERSION = 1;

/** \u4e00\u4e2a\u6e38\u620f\u91cc\u7684\u7528\u6237\u8d26\u53f7\u3002 */
export interface GameAccount {
  /** \u54ea\u4e2a\u6e38\u620f\u63d2\u4ef6\u91cc\u7684\u8d26\u53f7\u3002 */
  readonly pluginId: string;
  /** \u7528\u6237\u5728\u90a3\u4e2a\u6e38\u620f\u91cc\u7684\u540d\u5b57\u3002 */
  readonly account: string;
  /** \u5907\u6ce8\uff08\u7ed9\u4eba\u770b\uff09\u3002 */
  readonly note: string | null;
  readonly addedAt: string;
}

/** \u6863\u6848\u6587\u4ef6\u5f62\u72b6\u3002 */
export interface UserProfileFile {
  readonly schemaVersion: number;
  readonly accounts: readonly GameAccount[];
}

/** \u5b58\u50a8\u9519\u8bef\u3002 */
export class UserProfileError extends Error {
  readonly code: 'PROFILE_CORRUPT' | 'PROFILE_WRITE_FAILED' | 'PROFILE_BAD_ARG';

  constructor(code: UserProfileError['code'], message: string) {
    super(message);
    this.name = 'UserProfileError';
    this.code = code;
  }
}

/** \u914d\u7f6e\u3002 */
export interface UserProfileOptions {
  readonly dataDir: string;
  /** \u53d6\u5f53\u524d\u65f6\u95f4\uff08ISO\uff09\u3002 */
  readonly now?: () => string;
}

/**
 * \u7528\u6237\u6863\u6848\u5b58\u50a8\u3002
 *
 * \u6587\u4ef6\uff1a`<dataDir>/kernel/user-profile.json`
 */
export class UserProfile {
  readonly #path: string;
  readonly #now: () => string;

  constructor(options: UserProfileOptions) {
    this.#path = join(options.dataDir, 'kernel', 'user-profile.json');
    this.#now = options.now ?? (() => new Date().toISOString());
  }

  /** \u8bfb\u5168\u90e8\u8d26\u53f7\u3002 */
  async list(): Promise<readonly GameAccount[]> {
    return (await this.#read()).accounts;
  }

  /**
   * \u67d0\u4e2a\u6e38\u620f\u91cc\u7528\u6237\u53eb\u4ec0\u4e48\u3002
   *
   * \u8fd9\u662f S2\uff08\u6e38\u620f\u5185\u76ee\u51fb\uff09\u8981\u77e5\u9053\u7684\u4e1c\u897f\uff1a\u770b\u5230\u4e00\u4e2a\u8bf4\u8bdd\u8005\u65f6\uff0c
   * \u5b83\u7684\u540d\u5b57\u662f\u4e0d\u662f\u5c31\u662f\u7528\u6237\u3002
   */
  async accountFor(pluginId: string): Promise<string | null> {
    const all = (await this.#read()).accounts;
    const hit = all.find((a) => a.pluginId === pluginId);
    return hit === undefined ? null : hit.account;
  }

  /** \u5224\u65ad\u4e00\u4e2a\u540d\u5b57\u662f\u4e0d\u662f\u7528\u6237\u5728\u8be5\u6e38\u620f\u91cc\u7684\u8d26\u53f7\u3002 */
  async isUserAccount(pluginId: string, name: string | null): Promise<boolean> {
    if (name === null) return false;
    const account = await this.accountFor(pluginId);
    if (account === null) return false;
    // \u6e38\u620f\u91cc\u7684\u540d\u5b57\u5927\u5c0f\u5199\u901a\u5e38\u4e0d\u654f\u611f\uff08MC \u5c31\u662f\uff09\uff0c\u4f46\u4e0d\u80fd\u4e00\u6982\u800c\u8bba\u3002
    // \u8fd9\u91cc\u7528\u4e25\u683c\u76f8\u7b49\uff1a\u5b81\u53ef\u9519\u8fc7\u4e00\u6b21\u76ee\u51fb\uff0c\u4e5f\u4e0d\u80fd\u628a\u522b\u4eba\u5f53\u6210\u7528\u6237\u3002
    return account === name;
  }

  /** \u767b\u8bb0 / \u66f4\u65b0\u4e00\u4e2a\u8d26\u53f7\uff08\u540c pluginId \u8986\u76d6\uff09\u3002 */
  async set(input: { pluginId: string; account: string; note?: string }): Promise<GameAccount> {
    if (input.pluginId.trim() === '') {
      throw new UserProfileError('PROFILE_BAD_ARG', 'pluginId \u4e0d\u80fd\u4e3a\u7a7a');
    }
    if (input.account.trim() === '') {
      throw new UserProfileError('PROFILE_BAD_ARG', 'account \u4e0d\u80fd\u4e3a\u7a7a');
    }

    const cur = await this.#read();
    const record: GameAccount = {
      pluginId: input.pluginId,
      account: input.account,
      note: input.note ?? null,
      addedAt: this.#now(),
    };

    // \u540c\u4e00\u63d2\u4ef6\u53ea\u4fdd\u7559\u4e00\u4e2a\u8d26\u53f7\uff1a\u591a\u4e2a\u7684\u8bdd\u300c\u54ea\u4e2a\u624d\u662f\u7528\u6237\u300d\u6ca1\u6cd5\u5224\u5b9a
    const next: UserProfileFile = {
      schemaVersion: USER_PROFILE_SCHEMA_VERSION,
      accounts: [...cur.accounts.filter((a) => a.pluginId !== input.pluginId), record],
    };
    await this.#write(next);
    return record;
  }

  /** \u5220\u6389\u67d0\u6e38\u620f\u7684\u8d26\u53f7\uff08\u5e42\u7b49\uff09\u3002 */
  async remove(pluginId: string): Promise<boolean> {
    const cur = await this.#read();
    const next = cur.accounts.filter((a) => a.pluginId !== pluginId);
    if (next.length === cur.accounts.length) return false;
    await this.#write({
      schemaVersion: USER_PROFILE_SCHEMA_VERSION,
      accounts: next,
    });
    return true;
  }

  /** \u539f\u59cb\u8bfb\u3002 */
  async #read(): Promise<UserProfileFile> {
    let text: string;
    try {
      text = await readFile(this.#path, 'utf8');
    } catch (err) {
      if (isNotFound(err)) {
        return { schemaVersion: USER_PROFILE_SCHEMA_VERSION, accounts: [] };
      }
      throw new UserProfileError('PROFILE_CORRUPT', `\u8bfb\u7528\u6237\u6863\u6848\u5931\u8d25\uff1a${String(err)}`);
    }

    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (err) {
      throw new UserProfileError('PROFILE_CORRUPT', `\u7528\u6237\u6863\u6848 JSON \u89e3\u6790\u5931\u8d25\uff1a${String(err)}`);
    }

    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new UserProfileError('PROFILE_CORRUPT', '\u7528\u6237\u6863\u6848\u5fc5\u987b\u662f\u5bf9\u8c61');
    }
    const o = raw as Record<string, unknown>;
    const accounts = o['accounts'];
    if (!Array.isArray(accounts)) {
      throw new UserProfileError('PROFILE_CORRUPT', 'accounts \u5fc5\u987b\u662f\u6570\u7ec4');
    }

    const out: GameAccount[] = [];
    for (const [i, a] of accounts.entries()) {
      if (a === null || typeof a !== 'object' || Array.isArray(a)) {
        throw new UserProfileError('PROFILE_CORRUPT', `accounts[${String(i)}] \u5fc5\u987b\u662f\u5bf9\u8c61`);
      }
      const ao = a as Record<string, unknown>;
      for (const key of ['pluginId', 'account', 'addedAt'] as const) {
        if (typeof ao[key] !== 'string') {
          throw new UserProfileError('PROFILE_CORRUPT', `accounts[${String(i)}].${key} \u5fc5\u987b\u662f\u5b57\u7b26\u4e32`);
        }
      }
      out.push({
        pluginId: ao['pluginId'] as string,
        account: ao['account'] as string,
        note: typeof ao['note'] === 'string' ? ao['note'] : null,
        addedAt: ao['addedAt'] as string,
      });
    }

    return { schemaVersion: USER_PROFILE_SCHEMA_VERSION, accounts: out };
  }

  /** \u539f\u5b50\u5199\u3002 */
  async #write(file: UserProfileFile): Promise<void> {
    const dir = dirname(this.#path);
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 });
    } catch (err) {
      throw new UserProfileError('PROFILE_WRITE_FAILED', `\u5efa\u76ee\u5f55\u5931\u8d25\uff1a${String(err)}`);
    }
    const tmp = this.#path + '.tmp-' + String(process.pid) + '-' + String(Date.now());
    try {
      await writeFile(tmp, JSON.stringify(file, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
      await rename(tmp, this.#path);
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => undefined);
      throw new UserProfileError('PROFILE_WRITE_FAILED', `\u5199\u7528\u6237\u6863\u6848\u5931\u8d25\uff1a${String(err)}`);
    }
  }
}

/** ENOENT \u5224\u5b9a\u3002 */
function isNotFound(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'ENOENT';
}
