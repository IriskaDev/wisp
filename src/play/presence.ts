/**
 * \u7528\u6237\u4f4d\u7f6e\uff08presence\uff09\uff1a\u300c\u7528\u6237\u73b0\u5728\u5728\u54ea\u4e2a\u4e16\u754c\u300d\u3002
 *
 * ## \u4e3a\u4ec0\u4e48\u662f\u5168\u5c40\u7684
 *
 * \u5b83\u8bb0\u7684\u662f**\u7528\u6237**\u7684\u4fe1\u606f\uff0c\u4e0d\u662f\u67d0\u4e2a\u5b9e\u4f53\u7684\u3002\u591a\u4e2a\u5b9e\u4f53\u540c\u65f6\u77e5\u9053
 * \u300c\u8001\u5e08\u5728\u8fd9\u4e2a\u670d\u300d\u662f\u5408\u7406\u4e14\u5fc5\u8981\u7684\u2014\u2014\u5b83\u4eec\u90fd\u8981\u636e\u6b64\u51b3\u5b9a\u8981\u4e0d\u8981\u8fc7\u53bb\u3002
 *
 * ## \u4e3a\u4ec0\u4e48\u53ea\u5b58\u5730\u5740
 *
 * \u5730\u5740\u662f\u300c\u4e16\u754c\u5728\u54ea\u300d\uff0c\u662f\u53ef\u5171\u4eab\u90e8\u5206\uff08\u7b2c\u4e00\u5c42 \u00a72.3 \u7684 `addressSchema`\uff09\u3002
 * \u5b9e\u4f53\u7684\u8eab\u4efd\uff08\u8d26\u53f7\u3001\u5bc6\u94a5\uff09\u7edd\u4e0d\u8fdb\u8fd9\u4e2a\u6587\u4ef6\u2014\u2014\u90a3\u662f\u5b9e\u4f53\u79c1\u6709\u5b58\u6863\u7684\u4e8b\u3002
 *
 * ## \u8fc7\u671f\u5373\u672a\u77e5
 *
 * \u7528\u6237\u53ef\u80fd\u4e0b\u7ebf\u3001\u53ef\u80fd\u6362\u670d\u3002`expiresAt` \u8fc7\u540e\u89c6\u4e3a\u300c\u4e0d\u77e5\u9053\u5728\u54ea\u300d\uff0c
 * \u800c\u4e0d\u662f\u300c\u8fd8\u5728\u90a3\u91cc\u300d\u2014\u2014\u540e\u8005\u4f1a\u8ba9\u5b9e\u4f53\u53bb\u4e00\u4e2a\u7a7a\u670d\u3002
 */

import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Json } from '@wisp/plugin-api';

/** presence \u6587\u4ef6\u7684 schema \u7248\u672c\u3002 */
export const PRESENCE_SCHEMA_VERSION = 1;

/** \u9ed8\u8ba4\u6709\u6548\u671f\uff1a4 \u5c0f\u65f6\u3002\u8fc7\u77ed\u4f1a\u8ba9\u5b9e\u4f53\u53cd\u590d\u8bef\u5224\uff0c\u8fc7\u957f\u4f1a\u8ba9\u5b83\u53bb\u7a7a\u670d\u3002 */
export const DEFAULT_PRESENCE_TTL_MS = 4 * 60 * 60 * 1000;

/** \u4e0a\u62a5\u6765\u6e90\u3002\u4e3b\u7ebf\u53ea\u7528\u7b2c\u4e00\u79cd\u3002 */
export type PresenceSource =
  /** \u663e\u5f0f\u4e0a\u62a5\uff08\u8fd0\u7ef4 / \u6d4b\u8bd5 / \u542f\u52a8\u5668\uff09\u3002 */
  | 'control-report'
  /** \u6e38\u620f\u5185\u76ee\u51fb\uff08\u540e\u7eed\uff09\u3002 */
  | 'in-game-sighting'
  /** \u63d2\u4ef6\u53d1\u73b0\uff08\u540e\u7eed\uff09\u3002 */
  | 'plugin-discovery';

/** \u4e00\u6761\u7528\u6237\u4f4d\u7f6e\u8bb0\u5f55\u3002 */
export interface PresenceRecord {
  /** \u7528\u6237\u5728\u54ea\u4e2a\u6e38\u620f\u63d2\u4ef6\u7684\u4e16\u754c\u91cc\u3002 */
  readonly pluginId: string;
  /** \u5730\u5740\u5b9e\u9645\u503c\uff08\u53ef\u5171\u4eab\u90e8\u5206\uff0c\u4e0d\u542b\u8eab\u4efd\uff09\u3002 */
  readonly address: Json;
  /** \u5730\u5740\u6458\u8981\uff0c\u7528\u4e8e\u5224\u91cd\u4e0e\u8131\u654f\u6bd4\u5bf9\u3002 */
  readonly addressDigest: string;
  /** \u7ed9\u4eba\u4e0e\u6a21\u578b\u770b\u7684\u6807\u7b7e\uff08\u4e0d\u542b\u5730\u5740\uff09\u3002 */
  readonly label: string;
  readonly source: PresenceSource;
  readonly reportedAt: string;
  readonly expiresAt: string;
}

/** \u6301\u4e45\u5316\u5230 `kernel/user-presence.json` \u7684\u5f62\u72b6\u3002 */
export interface PresenceFile {
  readonly schemaVersion: number;
  readonly presenceRevision: number;
  readonly current: PresenceRecord | null;
}

/** \u8bfb\u53d6\u7ed3\u679c\uff1a\u300c\u5f53\u524d\u6709\u6548\u4f4d\u7f6e\u300d\u4e0e\u300c\u4ed3\u5e93\u91cc\u7684\u539f\u59cb\u503c\u300d\u5206\u5f00\u3002 */
export interface PresenceSnapshot {
  /** \u5f53\u524d\u6709\u6548\u7684\u4f4d\u7f6e\uff08\u8fc7\u671f\u6216\u65e0\u8bb0\u5f55\u65f6\u4e3a null\uff09\u3002 */
  readonly current: PresenceRecord | null;
  /** \u4ed3\u5e93\u91cc\u5b58\u7684\u539f\u59cb\u503c\uff08\u53ef\u80fd\u5df2\u8fc7\u671f\uff09\u3002\u4e3a null \u8868\u793a\u4ece\u672a\u4e0a\u62a5\u8fc7\u3002 */
  readonly stored: PresenceRecord | null;
  readonly presenceRevision: number;
  /** \u7ed9\u4eba\u770b\u7684\u65b0\u9c9c\u5ea6\u8bf4\u660e\uff08\u5982\u300c3 \u5206\u949f\u524d\u4e0a\u62a5\u300d\uff09\uff0c\u65e0\u5f53\u524d\u65f6\u4e3a null\u3002 */
  readonly freshnessNote: string | null;
}

/** \u5b58\u50a8\u5c42\u9519\u8bef\u3002 */
export class PresenceError extends Error {
  readonly code:
    | 'PRESENCE_CORRUPT'
    | 'PRESENCE_WRITE_FAILED'
    | 'PRESENCE_ADDRESS_INVALID'
    | 'PRESENCE_PLUGIN_NOT_JOINABLE';

  constructor(code: PresenceError['code'], message: string) {
    super(message);
    this.name = 'PresenceError';
    this.code = code;
  }
}

/** \u4e0a\u62a5\u8bf7\u6c42\u3002 */
export interface PresenceReportInput {
  readonly pluginId: string;
  readonly address: Json;
  readonly addressDigest: string;
  readonly label: string;
  readonly source: PresenceSource;
  /** \u6709\u6548\u671f\uff08\u6beb\u79d2\uff09\uff0c\u7f3a\u7701\u7528\u9ed8\u8ba4\u3002 */
  readonly ttlMs?: number;
}

/** \u914d\u7f6e\u3002 */
export interface UserPresenceOptions {
  readonly dataDir: string;
  /** \u53d6\u5f53\u524d\u65f6\u95f4\uff08\u6beb\u79d2\uff09\u3002\u6d4b\u8bd5\u53ef\u6ce8\u5165\u3002 */
  readonly now?: () => number;
  /** \u5730\u5740\u6821\u9a8c\u5668\uff08\u7531\u7b2c\u4e00\u5c42 `facade.validateAddress` \u63d0\u4f9b\uff09\u3002 */
  readonly validateAddress?: (pluginId: string, address: Json) => { ok: true } | { ok: false; detail: string };
  /** \u63d2\u4ef6\u662f\u5426\u58f0\u660e\u4e86 `join`\uff08\u672a\u58f0\u660e\u7684\u4e0d\u80fd\u4e0a\u62a5\uff09\u3002 */
  readonly isJoinable?: (pluginId: string) => boolean;
}

/**
 * \u7528\u6237\u4f4d\u7f6e\u5b58\u50a8\u3002
 *
 * \u6587\u4ef6\uff1a`<dataDir>/kernel/user-presence.json`
 */
export class UserPresence {
  readonly #path: string;
  readonly #now: () => number;
  readonly #validateAddress: UserPresenceOptions['validateAddress'];
  readonly #isJoinable: UserPresenceOptions['isJoinable'];

  constructor(options: UserPresenceOptions) {
    this.#path = join(options.dataDir, 'kernel', 'user-presence.json');
    this.#now = options.now ?? (() => Date.now());
    this.#validateAddress = options.validateAddress;
    this.#isJoinable = options.isJoinable;
  }

  /** \u8bfb\u5f53\u524d\u5feb\u7167\uff08\u6587\u4ef6\u4e0d\u5b58\u5728\u65f6\u89c6\u4e3a\u300c\u4ece\u672a\u4e0a\u62a5\u300d\uff09\u3002 */
  async snapshot(): Promise<PresenceSnapshot> {
    const file = await this.#read();
    const stored = file.current;
    if (stored === null) {
      return { current: null, stored: null, presenceRevision: file.presenceRevision, freshnessNote: null };
    }

    const nowMs = this.#now();
    const expiresMs = Date.parse(stored.expiresAt);
    if (Number.isFinite(expiresMs) && nowMs >= expiresMs) {
      // \u8fc7\u671f\uff1a\u4ed3\u5e93\u91cc\u4fdd\u7559\uff08\u4f9b\u8bca\u65ad\uff09\uff0c\u4f46\u4e0d\u5f53\u4f5c\u5f53\u524d\u4f4d\u7f6e
      return {
        current: null,
        stored,
        presenceRevision: file.presenceRevision,
        freshnessNote: null,
      };
    }

    return {
      current: stored,
      stored,
      presenceRevision: file.presenceRevision,
      freshnessNote: describeFreshness(nowMs, Date.parse(stored.reportedAt)),
    };
  }

  /**
   * \u4e0a\u62a5\u4e00\u6b21\u7528\u6237\u4f4d\u7f6e\u3002
   *
   * \u4e24\u9053\u95e8\u69db\uff1a\u63d2\u4ef6\u5fc5\u987b\u58f0\u660e\u4e86 `join`\uff08\u5426\u5219\u5b83\u7684\u4e16\u754c\u5bf9\u5b9e\u4f53\u4e0d\u53ef\u8fbe\uff09\uff0c
   * \u5730\u5740\u5fc5\u987b\u8fc7\u8be5\u63d2\u4ef6\u7684 `addressSchema`\uff08\u5426\u5219\u4e0b\u6e38\u4f1a\u62ff\u7740\u4e00\u4e2a
   * \u6839\u672c\u8fde\u4e0d\u4e0a\u7684\u5730\u5740\u53bb\u5c1d\u8bd5\u8fde\u63a5\uff09\u3002
   */
  async report(input: PresenceReportInput): Promise<PresenceRecord> {
    if (this.#isJoinable !== undefined && !this.#isJoinable(input.pluginId)) {
      throw new PresenceError(
        'PRESENCE_PLUGIN_NOT_JOINABLE',
        `\u63d2\u4ef6 ${input.pluginId} \u672a\u58f0\u660e join \u6bb5\uff0c\u5b83\u7684\u4e16\u754c\u5bf9\u5b9e\u4f53\u4e0d\u53ef\u8fbe`,
      );
    }
    if (this.#validateAddress !== undefined) {
      const r = this.#validateAddress(input.pluginId, input.address);
      if (!r.ok) {
        throw new PresenceError('PRESENCE_ADDRESS_INVALID', `\u5730\u5740\u4e0d\u5408\u6cd5\uff1a${r.detail}`);
      }
    }

    const nowMs = this.#now();
    const ttl = input.ttlMs ?? DEFAULT_PRESENCE_TTL_MS;
    if (!Number.isFinite(ttl) || ttl <= 0) {
      throw new PresenceError('PRESENCE_ADDRESS_INVALID', `ttlMs \u5fc5\u987b\u662f\u6b63\u6570\uff0c\u5b9e\u9645\uff1a${String(ttl)}`);
    }

    const record: PresenceRecord = {
      pluginId: input.pluginId,
      address: input.address,
      addressDigest: input.addressDigest,
      label: input.label,
      source: input.source,
      reportedAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + ttl).toISOString(),
    };

    const current = await this.#read();
    const next: PresenceFile = {
      schemaVersion: PRESENCE_SCHEMA_VERSION,
      // \u5355\u8c03\u9012\u589e\uff1a\u7b2c\u4e8c\u5c42\u7528\u5b83\u5224\u65ad\u300c\u7528\u6237\u4f4d\u7f6e\u53d8\u4e86\u6ca1\u300d
      presenceRevision: current.presenceRevision + 1,
      current: record,
    };
    await this.#write(next);
    return record;
  }

  /** \u6e05\u7a7a\u7528\u6237\u4f4d\u7f6e\uff08\u5e42\u7b49\uff09\u3002 */
  async clear(): Promise<void> {
    const current = await this.#read();
    if (current.current === null) return; // \u5df2\u7ecf\u662f\u7a7a\u7684\uff0c\u4e0d\u589e revision
    const next: PresenceFile = {
      schemaVersion: PRESENCE_SCHEMA_VERSION,
      presenceRevision: current.presenceRevision + 1,
      current: null,
    };
    await this.#write(next);
  }

  /** \u539f\u59cb\u8bfb\u53d6\uff08\u4e0d\u505a\u8fc7\u671f\u5224\u5b9a\uff09\u3002 */
  async #read(): Promise<PresenceFile> {
    let text: string;
    try {
      text = await readFile(this.#path, 'utf8');
    } catch (err) {
      if (isNotFound(err)) {
        return { schemaVersion: PRESENCE_SCHEMA_VERSION, presenceRevision: 0, current: null };
      }
      throw new PresenceError('PRESENCE_CORRUPT', `\u8bfb\u53d6 presence \u5931\u8d25\uff1a${String(err)}`);
    }

    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (err) {
      throw new PresenceError('PRESENCE_CORRUPT', `presence JSON \u89e3\u6790\u5931\u8d25\uff1a${String(err)}`);
    }

    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new PresenceError('PRESENCE_CORRUPT', 'presence \u5fc5\u987b\u662f\u5bf9\u8c61');
    }
    const o = raw as Record<string, unknown>;

    const rev = o['presenceRevision'];
    if (typeof rev !== 'number' || !Number.isInteger(rev) || rev < 0) {
      throw new PresenceError('PRESENCE_CORRUPT', 'presenceRevision \u5fc5\u987b\u662f\u975e\u8d1f\u6574\u6570');
    }

    const cur = o['current'];
    if (cur === null || cur === undefined) {
      return { schemaVersion: PRESENCE_SCHEMA_VERSION, presenceRevision: rev, current: null };
    }
    if (typeof cur !== 'object' || Array.isArray(cur)) {
      throw new PresenceError('PRESENCE_CORRUPT', 'current \u5fc5\u987b\u662f\u5bf9\u8c61\u6216 null');
    }

    const c = cur as Record<string, unknown>;
    for (const key of ['pluginId', 'addressDigest', 'label', 'source', 'reportedAt', 'expiresAt'] as const) {
      if (typeof c[key] !== 'string') {
        throw new PresenceError('PRESENCE_CORRUPT', `current.${key} \u5fc5\u987b\u662f\u5b57\u7b26\u4e32`);
      }
    }
    if (c['address'] === undefined) {
      throw new PresenceError('PRESENCE_CORRUPT', 'current.address \u7f3a\u5931');
    }

    return {
      schemaVersion: PRESENCE_SCHEMA_VERSION,
      presenceRevision: rev,
      current: {
        pluginId: c['pluginId'] as string,
        address: c['address'] as Json,
        addressDigest: c['addressDigest'] as string,
        label: c['label'] as string,
        source: c['source'] as PresenceSource,
        reportedAt: c['reportedAt'] as string,
        expiresAt: c['expiresAt'] as string,
      },
    };
  }

  /** \u539f\u5b50\u5199\u3002 */
  async #write(file: PresenceFile): Promise<void> {
    const dir = dirname(this.#path);
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 });
    } catch (err) {
      throw new PresenceError('PRESENCE_WRITE_FAILED', `\u5efa\u76ee\u5f55\u5931\u8d25\uff1a${String(err)}`);
    }

    const tmp = this.#path + '.tmp-' + String(process.pid) + '-' + String(Date.now());
    const body = JSON.stringify(file, null, 2) + '\n';
    try {
      await writeFile(tmp, body, { encoding: 'utf8', mode: 0o600 });
      await rename(tmp, this.#path);
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => undefined);
      throw new PresenceError('PRESENCE_WRITE_FAILED', `\u5199 presence \u5931\u8d25\uff1a${String(err)}`);
    }
  }
}

/** \u628a\u65f6\u95f4\u5dee\u63cf\u8ff0\u6210\u4e00\u53e5\u8bdd\u3002 */
function describeFreshness(nowMs: number, reportedMs: number): string {
  if (!Number.isFinite(reportedMs)) return '\u4e0a\u62a5\u65f6\u95f4\u4e0d\u53ef\u8bfb';
  const deltaSec = Math.max(0, Math.round((nowMs - reportedMs) / 1000));
  if (deltaSec < 60) return `${String(deltaSec)} \u79d2\u524d\u4e0a\u62a5`;
  const deltaMin = Math.round(deltaSec / 60);
  if (deltaMin < 60) return `${String(deltaMin)} \u5206\u949f\u524d\u4e0a\u62a5`;
  const deltaHour = Math.round(deltaMin / 60);
  return `${String(deltaHour)} \u5c0f\u65f6\u524d\u4e0a\u62a5`;
}

/** \u5224\u65ad\u4e00\u4e2a\u5f02\u5e38\u662f\u4e0d\u662f ENOENT\u3002 */
function isNotFound(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'ENOENT';
}
