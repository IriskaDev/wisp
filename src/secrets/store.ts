/**
 * SecretStore —— 受限未加密密钥文件（design.md §2.2 / §3.3 / §7.3）。
 *
 * 纪律（每一条都是验收要求，不是建议）：
 *   - 只存在于内核；类型不外发，也不实现任何 get/read/序列化出口。
 *   - 写字节顺序：先验目录/已有文件/残 tmp 权限 → 同目录 `wx` 建空 tmp →
 *     **写字节前**给 tmp 建立并复验 protected DACL → 写全+sync+close →
 *     再次复验 → 同目录 rename → 复验正式文件。
 *   - 任一步失败：fail-closed，删掉空/未受保护的 tmp，不产生"看起来保存成功"。
 *   - 权限不安全时先失败，**不自动收紧后继续读取**。
 */

import { lstat, open, readFile, rename, stat, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';

import { WispError } from '../kernel/errors.js';
import type { ObjectIdentity, SecretPermissionAdapter } from './permissions.js';

export const SECRETS_SCHEMA_VERSION = 1;
export const SECRETS_MAX_FILE_BYTES = 1024 * 1024;
export const SECRET_REF_RE = /^secret:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export interface SecretEntry {
  readonly value: string;
  readonly acknowledgedPlaintextAtMs: number;
}

export interface SecretsDocument {
  readonly schemaVersion: 1;
  readonly secrets: Readonly<Record<string, SecretEntry>>;
}

export function secretRefOf(uuid: string): string {
  return `secret:${uuid}`;
}

export function newSecretRef(): string {
  return secretRefOf(randomUUID());
}

export function isValidSecretRef(value: unknown): value is string {
  return typeof value === 'string' && SECRET_REF_RE.test(value);
}

/**
 * 与 provider-config 的 Key 校验同源：1–4096 字节，全部 0x21–0x7e，不 trim。
 * 拒绝值不回显（错误 message 只有固定文案）。
 */
export function validateSecretValue(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new WispError('SECRET_INVALID', 'secret.value 必须是字符串', {
      field: 'secret.value',
      reason: 'EMPTY',
    });
  }
  const bytes = Buffer.byteLength(raw, 'utf8');
  if (bytes < 1) {
    throw new WispError('SECRET_INVALID', '密钥不能为空', { field: 'secret.value', reason: 'EMPTY' });
  }
  if (bytes > 4096) {
    throw new WispError('SECRET_INVALID', '密钥不能超过 4096 字节', {
      field: 'secret.value',
      reason: 'TOO_LARGE',
    });
  }
  const buf = Buffer.from(raw, 'utf8');
  for (const byte of buf) {
    if (byte > 0x7e) {
      throw new WispError('SECRET_INVALID', '密钥只能包含可打印 ASCII 字符', {
        field: 'secret.value',
        reason: 'NON_ASCII',
      });
    }
    if (byte < 0x21) {
      throw new WispError('SECRET_INVALID', '密钥不能包含空格或控制字符', {
        field: 'secret.value',
        reason: 'WHITESPACE_OR_CONTROL',
      });
    }
  }
  return raw;
}

interface SecretStoreDeps {
  readonly dataDir: string;
  readonly adapter: SecretPermissionAdapter;
  readonly now: () => number;
  /** 仅供测试：在指定阶段**动作之前**抛出注入错误。 */
  readonly faultAt?: (stage: SecretWriteStage) => void;
  /**
   * 仅供测试：在指定阶段**动作完成之后**抛出注入错误。
   *
   * 这两个注入点必须区分开：`write-bytes.faultAt` 时还没有任何字节落盘，
   * 用它断言"目录里没有含 Key 的残留"是**恒真**的空证明；
   * 真正有意义的负例是"已写入 N 字节后再失败"。
   */
  readonly faultAfter?: (stage: SecretWriteStage) => void;
}

export type SecretWriteStage =
  | 'verify-preexisting'
  | 'create-tmp'
  | 'prepare-tmp'
  | 'write-bytes'
  | 'sync'
  | 'verify-after-write'
  | 'rename'
  | 'verify-final';

export class SecretStore {
  readonly #deps: SecretStoreDeps;
  readonly #dataDir: string;
  readonly #kernelDir: string;
  readonly #secretsPath: string;
  #doc: SecretsDocument = { schemaVersion: SECRETS_SCHEMA_VERSION, secrets: {} };
  #ready = false;
  #disabled = false;
  /** 加载时确认过的正式文件身份（用于"同一对象"绑定）。 */
  #loadedIdentity: ObjectIdentity | null = null;
  /** kernel 目录身份（写前/写中/写后都要是同一个）。 */
  #kernelIdentity: ObjectIdentity | null = null;

  /** 内核启动后立即调用：固定 kernel 目录的身份基线（见 bindKernelIdentity）。 */
  async initialize(): Promise<void> {
    await this.load();
    await this.bindKernelIdentity();
  }

  constructor(deps: SecretStoreDeps) {
    this.#deps = deps;
    this.#dataDir = resolve(deps.dataDir);
    this.#kernelDir = join(this.#dataDir, 'kernel');
    this.#secretsPath = join(this.#dataDir, 'kernel', 'secrets.json');
  }

  get dataDir(): string {
    return this.#dataDir;
  }

  get secretsPath(): string {
    return this.#secretsPath;
  }

  get ready(): boolean {
    return this.#ready;
  }

  /**
   * 启动加载（§2.4 第 3 条）。**顺序是验收要求**：
   *
   *   1. 路径类型检查（不读内容）
   *   2. 祖先只读校验
   *   3. 目录只读复验
   *   4. 文件只读复验
   *   5. 只有以上全过，才 `readFile` 读内容
   *
   * 惰性：secrets.json 不存在时完全不碰权限适配层（design §9.2：纯 stub 的旧
   * dataDir 仍可启动，不为所有测试强制调用 PowerShell）。
   */
  async load(): Promise<void> {
    // 1. 先判类型，不读内容
    const kindReport = await classifyPath(this.#secretsPath);
    if (kindReport === 'missing') {
      this.#doc = { schemaVersion: SECRETS_SCHEMA_VERSION, secrets: {} };
      this.#ready = true;
      return;
    }
    if (kindReport !== 'file') {
      throw new WispError('SECRET_PERMISSIONS_UNSAFE', 'secrets.json 必须是普通文件', {
        stage: 'load-type',
        reason: kindReport === 'reparse' ? 'REPARSE_POINT' : 'NOT_FILE',
      });
    }

    // 2. 祖先只读校验（dataDir 之上）
    const ancestors = await this.#deps.adapter.verifyAncestors(this.#dataDir);
    if (!ancestors.ok) {
      throw new WispError('SECRET_PERMISSIONS_UNSAFE', '密钥存储的祖先目录可被其他用户重绑定', {
        stage: 'load-ancestors',
        reason: ancestors.reason ?? 'UNKNOWN',
      });
    }

    // 3/4. 目录与文件只读复验（此时还没读内容）
    const dirReport = await this.#deps.adapter.verify(this.#kernelDir, 'dir');
    if (!dirReport.ok) {
      throw new WispError('SECRET_PERMISSIONS_UNSAFE', '密钥目录权限不安全', {
        stage: 'load-dir',
        reason: dirReport.reason ?? 'UNKNOWN',
        ...(dirReport.reasonSuffix === undefined ? {} : { detail: dirReport.reasonSuffix }),
      });
    }
    const fileReport = await this.#deps.adapter.verify(this.#secretsPath, 'file');
    if (!fileReport.ok) {
      throw new WispError('SECRET_PERMISSIONS_UNSAFE', '密钥文件权限不安全', {
        stage: 'load-file',
        reason: fileReport.reason ?? 'UNKNOWN',
        ...(fileReport.reasonSuffix === undefined ? {} : { detail: fileReport.reasonSuffix }),
      });
    }

    // 5. 全部安全后才读内容
    let text: string;
    try {
      text = await readFile(this.#secretsPath, 'utf8');
    } catch {
      throw new WispError('SECRET_PERMISSIONS_UNSAFE', '无法读取密钥文件', {
        stage: 'load-read',
        reason: 'READ_FAILED',
      });
    }
    this.#doc = parseSecretsDocument(text, this.#secretsPath);
    this.#ready = true;
    // 记住加载时的身份，供后续写入做"同一对象"绑定
    this.#loadedIdentity = identityOf(fileReport);
    this.#kernelIdentity = identityOf(dirReport);
  }

  /** 仅内核内部：当前已加载文档的只读快照（不外发、不序列化到 RPC）。 */
  documentSnapshot(): SecretsDocument {
    return this.#doc;
  }

  /** 内核内部使用：按引用取 Key。没有 `get` RPC，也不做外发序列化。 */
  resolve(ref: string | null): string | null {
    if (ref === null) return null;
    const entry = this.#doc.secrets[ref];
    return entry === undefined ? null : entry.value;
  }

  has(ref: string | null): boolean {
    if (ref === null) return false;
    return this.#doc.secrets[ref] !== undefined;
  }

  hasAnyMatching(predicate: (value: string) => boolean): boolean {
    for (const entry of Object.values(this.#doc.secrets)) {
      if (predicate(entry.value)) return true;
    }
    return false;
  }

  /** 仅内核内部：当前文档里所有 Key 的只读视图（用于 credential-echo 检查）。 */
  snapshotValues(): readonly string[] {
    return Object.values(this.#doc.secrets).map((entry) => entry.value);
  }

  refs(): readonly string[] {
    return Object.keys(this.#doc.secrets);
  }

  /**
   * 受限原子写：换入一个新的完整文档。
   *
   * 调用方负责给出"仍被引用的旧项 + 新项"，本方法只管安全落盘。
   * 返回前正式文件已是该内容；失败保持旧文件不变。
   */
  async writeDocument(next: SecretsDocument): Promise<void> {
    if (!this.#ready) {
      throw new WispError('SECRET_STORE_CORRUPT', 'SecretStore 尚未加载', { stage: 'write' });
    }
    if (this.#disabled) {
      throw new WispError('SECRET_PERMISSION_SETUP_FAILED', '权限适配层已失效，暂停密钥写入', {
        stage: 'write',
        reason: 'ADAPTER_DISABLED',
      });
    }
    const bytes = Buffer.from(
      `${JSON.stringify(next, null, 2)}\n`,
      'utf8',
    );
    if (bytes.byteLength > SECRETS_MAX_FILE_BYTES) {
      throw new WispError('SECRET_STORE_WRITE_FAILED', '密钥文档超过 1 MiB 上限', {
        stage: 'write',
        reason: 'TOO_LARGE',
      });
    }

    const fault = this.#deps.faultAt ?? (() => undefined);
    const faultAfter = this.#deps.faultAfter ?? (() => undefined);

    // =====================================================================
    // 1. 写任何新密钥字节之前：祖先 / dataDir / kernel / 已存在正式文件
    //    全部通过私有权限 + 类型 + **身份**复验（§3.3 第 3 条）
    // =====================================================================
    fault('verify-preexisting');

    // 1a. 祖先链只读校验：任何一层可被普通用户 DELETE/REBIND/WRITE_DAC 即拒绝
    const ancestors = await this.#deps.adapter.verifyAncestors(this.#dataDir);
    if (!ancestors.ok) {
      this.#disabled = true;
      throw new WispError('SECRET_PERMISSIONS_UNSAFE', '祖先目录可被其他用户重绑定，拒绝保存', {
        stage: 'verify-preexisting',
        reason: ancestors.reason ?? 'UNKNOWN',
      });
    }

    // 1b. dataDir 本身必须是私有目录（§3.2 第 162 行点名要求）
    const dataDirReport = await this.#ensureDataDir();
    if (!dataDirReport.ok) {
      this.#disabled = true;
      throw new WispError('SECRET_PERMISSIONS_UNSAFE', '数据目录权限不安全，拒绝保存', {
        stage: 'verify-preexisting',
        reason: dataDirReport.reason ?? 'UNKNOWN',
      });
    }

    // 1c. kernel 目录：已含密钥时**禁止任何 ACL 改动**（P1-2）
    const kernelHasSecrets = await exists(this.#secretsPath);
    // 若启动时已锁定身份，先只读比对：目录被换成别的对象就立刻停，
    // 不能先跑 ensurePrivateDir（那会去改攻击者目录的 ACL）。
    if (this.#kernelIdentity !== null) {
      const current = await this.#deps.adapter.verify(this.#kernelDir, 'dir');
      if (!current.ok || !sameIdentity(this.#kernelIdentity, identityOf(current))) {
        this.#disabled = true;
        throw new WispError('SECRET_PERMISSIONS_UNSAFE', '密钥目录已被替换，拒绝保存', {
          stage: 'verify-preexisting',
          reason: current.ok ? 'IDENTITY_CHANGED' : (current.reason ?? 'UNKNOWN'),
        });
      }
    }
    const dirReport = await this.#deps.adapter.ensurePrivateDir(
      this.#kernelDir,
      kernelHasSecrets,
    );
    if (!dirReport.ok) {
      this.#disabled = true;
      throw new WispError('SECRET_PERMISSIONS_UNSAFE', '密钥目录权限不安全，拒绝保存', {
        stage: 'verify-preexisting',
        reason: dirReport.reason ?? 'UNKNOWN',
        ...(dirReport.reasonSuffix === undefined ? {} : { detail: dirReport.reasonSuffix }),
      });
    }

    // 1d. 已存在的正式文件：权限 + 身份都必须没变
    //     身份基线在 load()/bindKernelIdentity() 时就已经固定；这里**只读**比对，
    //     绝不因"当前看到的不同了"就把新对象当基线（那等于让攻击者重设基线）。
    if (this.#kernelIdentity === null) {
      await this.#captureKernelIdentity();
    }
    if (kernelHasSecrets) {
      const existingReport = await this.#deps.adapter.verify(this.#secretsPath, 'file');
      if (!existingReport.ok) {
        this.#disabled = true;
        throw new WispError(
          'SECRET_PERMISSIONS_UNSAFE',
          '已存在的密钥文件权限不安全，拒绝覆盖保存',
          {
            stage: 'verify-preexisting',
            reason: existingReport.reason ?? 'UNKNOWN',
            ...(existingReport.reasonSuffix === undefined
              ? {}
              : { detail: existingReport.reasonSuffix }),
          },
        );
      }
      // 身份绑定：加载时记住的对象必须仍是同一个对象（防目录/文件被替换）
      const nowIdentity = identityOf(existingReport);
      if (!sameIdentity(this.#loadedIdentity, nowIdentity)) {
        this.#disabled = true;
        throw new WispError('SECRET_PERMISSIONS_UNSAFE', '密钥文件已被替换，拒绝覆盖保存', {
          stage: 'verify-preexisting',
          reason: 'IDENTITY_CHANGED',
        });
      }
    }

    // 2. 同目录 wx 建空 tmp（出生时只继承已私有的 kernel 目录权限）
    fault('create-tmp');
    const tmpPath = `${this.#secretsPath}.${randomBytes(8).toString('hex')}.tmp`;
    let handle;
    try {
      handle = await open(tmpPath, 'wx');
    } catch {
      throw new WispError('SECRET_STORE_WRITE_FAILED', '无法创建密钥临时文件', {
        stage: 'create-tmp',
      });
    }
    faultAfter('create-tmp');

    // Node 句柄身份：与 helper 报告的身份做"同一对象"绑定（§3.2 第 188 行）
    // 用 **handle.stat()**，不是按路径取：open 之后路径可能已被换掉。
    let nodeIdentity: ObjectIdentity;
    try {
      nodeIdentity = await identityFromHandle(handle);
    } catch {
      await handle.close().catch(() => undefined);
      await unlink(tmpPath).catch(() => undefined);
      throw new WispError('SECRET_PERMISSION_SETUP_FAILED', '无法取得临时文件身份', {
        stage: 'create-tmp',
        reason: 'STAT_FAILED',
      });
    }

    try {
      // 3. 写字节前：先给 tmp 建立 protected DACL，并**比对身份 + 复验父目录**
      fault('prepare-tmp');
      const prepared = await this.#deps.adapter.prepareFile(tmpPath);
      if (!prepared.ok) {
        this.#disabled = true;
        await handle.close().catch(() => undefined);
        await unlink(tmpPath).catch(() => undefined);
        throw new WispError('SECRET_PERMISSION_SETUP_FAILED', '无法为密钥临时文件建立受限权限', {
          stage: 'prepare-tmp',
          reason: prepared.reason ?? 'UNKNOWN',
          ...(prepared.reasonSuffix === undefined ? {} : { detail: prepared.reasonSuffix }),
        });
      }
      // 身份绑定：helper 看到的必须是我们刚打开的那个对象
      if (!sameIdentity(nodeIdentity, identityOf(prepared))) {
        this.#disabled = true;
        await handle.close().catch(() => undefined);
        await unlink(tmpPath).catch(() => undefined);
        throw new WispError('SECRET_PERMISSION_SETUP_FAILED', '临时文件身份与句柄不一致', {
          stage: 'prepare-tmp',
          reason: 'IDENTITY_MISMATCH',
        });
      }
      // 父目录复验前移到**写字节之前**（P1-8）
      const dirBeforeWrite = await this.#deps.adapter.verify(this.#kernelDir, 'dir');
      if (!dirBeforeWrite.ok) {
        this.#disabled = true;
        await handle.close().catch(() => undefined);
        await unlink(tmpPath).catch(() => undefined);
        throw new WispError('SECRET_PERMISSIONS_UNSAFE', '写字节前父目录复验失败', {
          stage: 'prepare-tmp',
          reason: dirBeforeWrite.reason ?? 'UNKNOWN',
        });
      }
      faultAfter('prepare-tmp');

      // 4. 在同一个句柄写全 + sync + close
      fault('write-bytes');
      let written = 0;
      while (written < bytes.byteLength) {
        const { bytesWritten } = await handle.write(
          bytes,
          written,
          bytes.byteLength - written,
          written,
        );
        if (bytesWritten <= 0) {
          throw new WispError('SECRET_STORE_WRITE_FAILED', '密钥临时文件短写', {
            stage: 'write-bytes',
          });
        }
        written += bytesWritten;
      }
      fault('sync');
      await handle.sync();
      await handle.close();
      faultAfter('write-bytes');
      faultAfter('sync');

      // 5. 写完复验：**先**确认父目录还是同一个对象，再看 tmp。
      //    顺序不能反：目录被整体换掉时 tmp 会跟着消失，若先查 tmp 只会得到
      //    MISSING，把"目录被替换"这件事掩盖成一个含糊的"文件不见了"。
      fault('verify-after-write');
      const dirRecheck = await this.#deps.adapter.verify(this.#kernelDir, 'dir');
      if (this.#kernelIdentity !== null) {
        if (!dirRecheck.ok || !sameIdentity(this.#kernelIdentity, identityOf(dirRecheck))) {
          this.#disabled = true;
          await unlink(tmpPath).catch(() => undefined);
          throw new WispError('SECRET_PERMISSIONS_UNSAFE', '写入过程中密钥目录被替换，拒绝发布', {
            stage: 'verify-after-write',
            reason: dirRecheck.ok ? 'IDENTITY_CHANGED' : (dirRecheck.reason ?? 'UNKNOWN'),
          });
        }
      }
      if (!dirRecheck.ok) {
        this.#disabled = true;
        await unlink(tmpPath).catch(() => undefined);
        throw new WispError('SECRET_PERMISSIONS_UNSAFE', '密钥目录写后复验失败', {
          stage: 'verify-after-write',
          reason: dirRecheck.reason ?? 'UNKNOWN',
        });
      }
      const afterWrite = await this.#deps.adapter.verify(tmpPath, 'file');
      if (!afterWrite.ok) {
        this.#disabled = true;
        await unlink(tmpPath).catch(() => undefined);
        throw new WispError('SECRET_PERMISSION_SETUP_FAILED', '密钥临时文件写后复验失败', {
          stage: 'verify-after-write',
          reason: afterWrite.reason ?? 'UNKNOWN',
        });
      }
      if (!sameIdentity(nodeIdentity, identityOf(afterWrite))) {
        this.#disabled = true;
        await unlink(tmpPath).catch(() => undefined);
        throw new WispError('SECRET_PERMISSION_SETUP_FAILED', '临时文件写后身份变化', {
          stage: 'verify-after-write',
          reason: 'IDENTITY_MISMATCH',
        });
      }

      faultAfter('verify-after-write');

      // 6. 同目录 rename 覆盖正式文件，不先 unlink
      fault('rename');
      await rename(tmpPath, this.#secretsPath);
      faultAfter('rename');

      // 7. 复验正式文件**与父目录**（P1-8）
      fault('verify-final');
      const finalReport = await this.#deps.adapter.verify(this.#secretsPath, 'file');
      if (!finalReport.ok) {
        this.#disabled = true;
        throw new WispError('SECRET_PERMISSION_SETUP_FAILED', '密钥正式文件复验失败', {
          stage: 'verify-final',
          reason: finalReport.reason ?? 'UNKNOWN',
          ...(finalReport.reasonSuffix === undefined ? {} : { detail: finalReport.reasonSuffix }),
        });
      }
      const dirFinal = await this.#deps.adapter.verify(this.#kernelDir, 'dir');
      if (!dirFinal.ok) {
        this.#disabled = true;
        throw new WispError('SECRET_PERMISSIONS_UNSAFE', 'rename 后父目录复验失败', {
          stage: 'verify-final',
          reason: dirFinal.reason ?? 'UNKNOWN',
        });
      }
      if (!sameIdentity(this.#kernelIdentity, identityOf(dirFinal))) {
        this.#disabled = true;
        throw new WispError('SECRET_PERMISSIONS_UNSAFE', 'rename 后父目录身份变化', {
          stage: 'verify-final',
          reason: 'IDENTITY_CHANGED',
        });
      }
      // 先把"复验通过"这一步的注入点走完，再发布内存文档：
      // 这样 `faultAfter('verify-final')` 抛出时 `#doc` **尚未**更新，
      // 「失败后没有发布内存文档」才是真断言（第 2 轮复审 B2-P1-3）。
      faultAfter('verify-final');
      this.#doc = next;
      this.#loadedIdentity = identityOf(finalReport);
    } catch (err: unknown) {
      try {
        await handle.close();
      } catch {
        /* 已经 close 过 */
      }
      await unlink(tmpPath).catch(() => undefined);
      if (err instanceof WispError) throw err;
      // 测试注入（faultAt/faultAfter）原样抛出：否则它会被包成
      // SECRET_STORE_WRITE_FAILED，和"真的写失败"在 code 上不可区分，
      // 导致"注入点根本没生效"也能 PASS（第 2 轮复审 B2-P1-4）。
      if (typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'INJECTED') {
        throw err;
      }
      throw new WispError('SECRET_STORE_WRITE_FAILED', '密钥写入失败', { stage: 'write' });
    }
  }

  /**
   * 安全 GC：把文档重建为只含 `keep` 里引用到的项。
   * 成功返回 true；失败返回 false（调用方给出 `cleanupPending`，不把已提交的
   * 操作改写成"保存失败"）。
   */
  async collectGarbage(keep: Iterable<string>, cleanupPending: boolean): Promise<boolean> {
    const keepSet = new Set(keep);
    const next: Record<string, SecretEntry> = {};
    let removed = 0;
    for (const [ref, entry] of Object.entries(this.#doc.secrets)) {
      if (keepSet.has(ref)) {
        next[ref] = entry;
      } else {
        removed += 1;
      }
    }
    if (removed === 0) return true;
    if (cleanupPending) {
      // 仍要尝试一次；失败由调用方记 cleanupPending
      try {
        await this.writeDocument({ schemaVersion: SECRETS_SCHEMA_VERSION, secrets: next });
        return true;
      } catch {
        return false;
      }
    }
    try {
      await this.writeDocument({ schemaVersion: SECRETS_SCHEMA_VERSION, secrets: next });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * 内核启动阶段锁定 kernel 目录身份（§3.3 第 3 条：写前必须比对身份）。
   *
   * 必须在**首次写入之前**就固定下来：否则攻击者只要在进程启动后、第一次
   * 保存密钥之前把目录换掉，写前那次"捕获"就会把攻击者的目录当作基线。
   * 在 `load()` 之后立即调用；拿不到身份不是错误（目录可能还没建），
   * 但一旦拿到就永不改写。
   */
  async bindKernelIdentity(): Promise<void> {
    if (this.#kernelIdentity !== null) return;
    const report = await this.#deps.adapter.verify(this.#kernelDir, 'dir');
    if (report.ok) this.#kernelIdentity = identityOf(report);
  }

  /**
   * dataDir 本身必须是私有目录（design §3.2 第 162 行点名要求 dataDir）。
   * dataDir 里已有密钥时同样禁止 ACL 改动。
   */
  async #ensureDataDir(): Promise<{ ok: boolean; reason: string | null }> {
    const hasSecrets = await exists(join(this.#dataDir, 'kernel', 'secrets.json'));
    const report = await this.#deps.adapter.ensurePrivateDir(this.#dataDir, hasSecrets);
    if (report.ok) return { ok: true, reason: null };
    // 已存在且不私有：如实报告原因。
    // 注意：这里**没有**特殊处理 'ALREADY_EXISTS' —— helper 从不产出这个字符串
    // （它给出的实际值是 'ALREADY_HAS_SECRETS:<reason>'），原分支永不成立（C3-P1-5）。
    return { ok: false, reason: report.reason ?? 'DATADIR_NOT_PRIVATE' };
  }

  /** 记住 kernel 目录身份（首次写入时确定，用于后续"同一对象"绑定）。 */
  async #captureKernelIdentity(): Promise<void> {
    if (this.#kernelIdentity !== null) return;
    const report = await this.#deps.adapter.verify(this.#kernelDir, 'dir');
    if (report.ok) this.#kernelIdentity = identityOf(report);
  }

  /** 关闭：只是标记不可用；不改动任何文件。 */
  close(): void {
    this.#ready = false;
  }
}

export function parseSecretsDocument(text: string, where: string): SecretsDocument {
  if (Buffer.byteLength(text, 'utf8') > SECRETS_MAX_FILE_BYTES) {
    throw new WispError('SECRET_STORE_CORRUPT', `${where} 超过 1 MiB 上限`, {
      stage: 'load',
      reason: 'FILE_TOO_LARGE',
    });
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new WispError('SECRET_STORE_CORRUPT', `${where} 不是合法 JSON`, {
      stage: 'load',
      reason: 'NOT_JSON',
    });
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new WispError('SECRET_STORE_CORRUPT', `${where} 顶层必须是对象`, {
      stage: 'load',
      reason: 'SHAPE',
    });
  }
  const doc = raw as Record<string, unknown>;
  for (const key of Object.keys(doc)) {
    if (key !== 'schemaVersion' && key !== 'secrets') {
      throw new WispError('SECRET_STORE_CORRUPT', `${where} 含未知字段`, {
        stage: 'load',
        reason: 'UNKNOWN_FIELD',
      });
    }
  }
  if (doc['schemaVersion'] !== SECRETS_SCHEMA_VERSION) {
    throw new WispError('SECRET_STORE_CORRUPT', `${where} schemaVersion 必须是 1`, {
      stage: 'load',
      reason: 'SCHEMA_VERSION',
    });
  }
  const secretsRaw = doc['secrets'];
  if (typeof secretsRaw !== 'object' || secretsRaw === null || Array.isArray(secretsRaw)) {
    throw new WispError('SECRET_STORE_CORRUPT', `${where} secrets 必须是对象`, {
      stage: 'load',
      reason: 'SECRETS',
    });
  }
  const secrets: Record<string, SecretEntry> = {};
  for (const [ref, entryRaw] of Object.entries(secretsRaw as Record<string, unknown>)) {
    if (!isValidSecretRef(ref)) {
      throw new WispError('SECRET_STORE_CORRUPT', `${where} 含非法 secret 引用`, {
        stage: 'load',
        reason: 'REF',
      });
    }
    if (typeof entryRaw !== 'object' || entryRaw === null || Array.isArray(entryRaw)) {
      throw new WispError('SECRET_STORE_CORRUPT', `${where} secret 项必须是对象`, {
        stage: 'load',
        reason: 'ENTRY',
      });
    }
    const entry = entryRaw as Record<string, unknown>;
    for (const key of Object.keys(entry)) {
      if (key !== 'value' && key !== 'acknowledgedPlaintextAtMs') {
        throw new WispError('SECRET_STORE_CORRUPT', `${where} secret 项含未知字段`, {
          stage: 'load',
          reason: 'UNKNOWN_FIELD',
        });
      }
    }
    const value = entry['value'];
    const ack = entry['acknowledgedPlaintextAtMs'];
    if (typeof value !== 'string') {
      throw new WispError('SECRET_STORE_CORRUPT', `${where} secret 值非法`, {
        stage: 'load',
        reason: 'VALUE',
      });
    }
    try {
      validateSecretValue(value);
    } catch {
      throw new WispError('SECRET_STORE_CORRUPT', `${where} secret 值不满足 Key 规则`, {
        stage: 'load',
        reason: 'VALUE',
      });
    }
    if (typeof ack !== 'number' || !Number.isSafeInteger(ack) || ack < 0) {
      throw new WispError('SECRET_STORE_CORRUPT', `${where} 确认时间非法`, {
        stage: 'load',
        reason: 'ACK_TIME',
      });
    }
    secrets[ref] = { value, acknowledgedPlaintextAtMs: ack };
  }
  return { schemaVersion: SECRETS_SCHEMA_VERSION, secrets };
}

export function serializeSecretsDocument(doc: SecretsDocument): string {
  return `${JSON.stringify(doc, null, 2)}\n`;
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/** 只判路径类型，**不读内容**（P1-1 的第一步）。 */
async function classifyPath(path: string): Promise<'missing' | 'file' | 'other' | 'reparse'> {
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

/**
 * helper/POSIX 报告里的对象身份（bigint 已转字符串，避免精度丢失）。
 *
 * **必须拒绝哨兵值**（`volumeSerial === 0` / `fileIndex === "0"`）：
 * helper 的 `Report` 默认值就是 `0`/`"0"`，某个成功分支若忘了回传身份，
 * 它会看起来像"拿到了一个合法身份"。那会让 `sameIdentity` 的 null fail-closed
 * 分支永远不触发 —— 等于整条身份绑定静默失效（第 2 轮复审 A2-P1-3）。
 */
function identityOf(report: {
  readonly volumeSerial?: number;
  readonly fileIndex?: string;
  readonly nlinks?: number;
}): ObjectIdentity | null {
  if (
    report.volumeSerial === undefined ||
    report.fileIndex === undefined ||
    report.nlinks === undefined
  ) {
    return null;
  }
  // 哨兵/不可能值 → 视为"没有身份"，走 fail-closed
  if (report.volumeSerial === 0) return null;
  if (report.fileIndex === '0' || report.fileIndex === '') return null;
  if (report.nlinks < 1) return null;
  return {
    volumeSerial: report.volumeSerial,
    fileIndex: report.fileIndex,
    nlinks: report.nlinks,
  };
}

/**
 * 从**已打开的 FileHandle** 取对象身份（design §3.2 第 188 行 / §3.3 第 185 行）。
 *
 * 必须用 `handle.stat()` 而不是 `lstat(path)`：后者取的是"路径**当前**指向的对象"，
 * 攻击者在我们 open 之后、stat 之前把路径换掉，取到的就不是我们正在写的那个对象。
 * 只有在拿不到 handle（比如校验一个我们没有打开的文件）时才回落到按路径取。
 */
async function identityFromHandle(handle: {
  stat: (options: { bigint: true }) => Promise<{ dev: bigint; ino: bigint; nlink: bigint }>;
}): Promise<ObjectIdentity> {
  const info = await handle.stat({ bigint: true });
  return {
    // Windows 的 `ino` 与 helper 的 `nFileIndex` 同源（实测一致）
    volumeSerial: Number(info.dev & 0xffffffffn),
    fileIndex: info.ino.toString(),
    nlinks: Number(info.nlink),
  };
}


function sameIdentity(a: ObjectIdentity | null, b: ObjectIdentity | null): boolean {
  // 任一侧拿不到身份 → 无法证明同一对象 → fail-closed
  if (a === null || b === null) return false;
  return a.volumeSerial === b.volumeSerial && a.fileIndex === b.fileIndex && a.nlinks === b.nlinks;
}
