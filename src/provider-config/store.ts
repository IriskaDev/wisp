/**
 * ProviderStore —— `kernel/providers.json` 的加载 / 保存（design.md §2.1 / §2.4）。
 *
 * 纪律：
 *   - 文件里**只有 secretRef**，没有任何密钥本体。
 *   - 缺失文件 = 合法的空配置；非法/未知版本 → PROVIDER_STORE_CORRUPT 启动失败，
 *     绝不覆盖原文件。
 *   - `providers.json` 是「用哪个端点、用哪个 secretRef」的**提交权威**，所以
 *     它自己也不能被其他普通用户写入/替换（§3.2 第 191 行）：
 *       - 读之前先做 owner / 可写性校验
 *       - 写之前同样校验；写后复验
 *   - 写文件走普通原子写（配置不含密钥），但同样校验路径类型/大小。
 */

import { lstat, readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { WispError } from '../kernel/errors.js';
import { atomicWriteFile } from '../kernel/fsutil.js';
import {
  EMPTY_PROVIDERS_DOCUMENT,
  PROVIDERS_MAX_FILE_BYTES,
  parseProvidersDocument,
  serializeProvidersDocument,
  type ProviderRecord,
  type ProvidersDocument,
} from './schema.js';
import type { SecretPermissionAdapter } from '../secrets/permissions.js';

export interface ProviderStoreOptions {
  readonly dataDir: string;
  /** 配置文件的权限适配器（与 SecretStore 共用同一份实现）。 */
  readonly adapter: SecretPermissionAdapter;
  /** 仅供测试：注入写失败。 */
  readonly faultAtWrite?: () => void;
}

export class ProviderStore {
  readonly #options: ProviderStoreOptions;
  readonly #path: string;
  #doc: ProvidersDocument = EMPTY_PROVIDERS_DOCUMENT;
  #loaded = false;

  constructor(options: ProviderStoreOptions) {
    this.#options = options;
    this.#path = join(resolve(options.dataDir), 'kernel', 'providers.json');
  }

  get document(): ProvidersDocument {
    return this.#doc;
  }

  get loaded(): boolean {
    return this.#loaded;
  }

  get providersPath(): string {
    return this.#path;
  }

  async load(): Promise<void> {
    const path = this.#path;

    // 1. 先判类型，不读内容
    const kind = await classify(path);
    if (kind === 'missing') {
      this.#doc = EMPTY_PROVIDERS_DOCUMENT;
      this.#loaded = true;
      return;
    }
    if (kind !== 'file') {
      throw new WispError('PROVIDER_STORE_CORRUPT', 'providers.json 必须是普通文件', {
        stage: 'load',
        reason: kind === 'reparse' ? 'REPARSE_POINT' : 'NOT_FILE',
      });
    }

    // 2. 权限校验：不能被其他普通用户写入/替换（§3.2 第 191 行）
    const permission = await this.#options.adapter.verifyConfigFile(path);
    if (!permission.ok) {
      throw new WispError(
        'PROVIDER_STORE_CORRUPT',
        'providers.json 可被其他用户写入，拒绝加载该配置',
        {
          stage: 'load-permissions',
          reason: permission.reason ?? 'UNKNOWN',
          ...(permission.reasonSuffix === undefined ? {} : { detail: permission.reasonSuffix }),
        },
      );
    }

    // 3. 全部通过才读内容
    let text: string;
    try {
      text = await readFile(path, 'utf8');
    } catch {
      throw new WispError('PROVIDER_STORE_CORRUPT', '无法读取 providers.json', {
        stage: 'load',
        reason: 'READ_FAILED',
      });
    }
    if (Buffer.byteLength(text, 'utf8') > PROVIDERS_MAX_FILE_BYTES) {
      throw new WispError('PROVIDER_STORE_CORRUPT', 'providers.json 超过大小上限', {
        stage: 'load',
        reason: 'FILE_TOO_LARGE',
      });
    }
    this.#doc = parseProvidersDocument(text, path);
    this.#loaded = true;
  }

  find(providerId: string): ProviderRecord | undefined {
    return this.#doc.providers.find((record) => record.id === providerId);
  }

  list(): readonly ProviderRecord[] {
    return this.#doc.providers;
  }

  /** 提交新文档：先落盘成功，再发布内存（成功持久提交后才换内存）。 */
  async commit(next: ProvidersDocument): Promise<void> {
    if (!this.#loaded) {
      throw new WispError('PROVIDER_STORE_WRITE_FAILED', 'ProviderStore 尚未加载', {
        stage: 'commit',
      });
    }
    const path = this.#path;

    // 写前：既有文件也必须是"普通用户不可写"（否则我们可能在改别人的配置）
    const kind = await classify(path);
    if (kind !== 'missing' && kind !== 'file') {
      throw new WispError('PROVIDER_STORE_WRITE_FAILED', 'providers.json 路径类型非法', {
        stage: 'commit',
        reason: kind === 'reparse' ? 'REPARSE_POINT' : 'NOT_FILE',
      });
    }
    if (kind === 'file') {
      const before = await this.#options.adapter.verifyConfigFile(path);
      if (!before.ok) {
        throw new WispError('PROVIDER_STORE_WRITE_FAILED', 'providers.json 可被其他用户写入', {
          stage: 'commit',
          reason: before.reason ?? 'UNKNOWN',
        });
      }
    }

    this.#options.faultAtWrite?.();
    try {
      await atomicWriteFile(path, serializeProvidersDocument(next));
    } catch (err: unknown) {
      if (err instanceof WispError) throw err;
      throw new WispError('PROVIDER_STORE_WRITE_FAILED', 'providers.json 写入失败', {
        stage: 'commit',
      });
    }

    // 写后复验：新文件仍必须不可被普通用户写入
    const after = await this.#options.adapter.verifyConfigFile(path);
    if (!after.ok) {
      throw new WispError('PROVIDER_STORE_WRITE_FAILED', 'providers.json 写后权限复验失败', {
        stage: 'commit',
        reason: after.reason ?? 'UNKNOWN',
      });
    }
    this.#doc = next;
  }
}

async function classify(path: string): Promise<'missing' | 'file' | 'other' | 'reparse'> {
  let info;
  try {
    info = await lstat(path);
  } catch (err: unknown) {
    const code = (err as { code?: string }).code;
    if (code === 'ENOENT') return 'missing';
    return 'other';
  }
  if (info.isSymbolicLink()) return 'reparse';
  if (!info.isFile()) return 'other';
  return 'file';
}

/** 供内核启动早期确认配置文件存在（不做权限判断，权限在 load 里做）。 */
export async function providerStoreFileExists(dataDir: string): Promise<boolean> {
  try {
    const info = await stat(join(resolve(dataDir), 'kernel', 'providers.json'));
    return info.isFile();
  } catch {
    return false;
  }
}
