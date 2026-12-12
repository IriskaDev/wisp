/**
 * KernelLock —— 数据目录单实例排他锁（design.md §1.3 第 2 条、§5.2 V9）。
 *
 * 关键点：
 *   - **原子发布**：先在同目录写临时文件 `${absPath}.tmp.<pid>.<nonce>`，
 *     `write + sync + close` 完成后再 `link(tmp, absPath)` 原子排他发布。
 *     这样锁文件从"可见"的第一刻起内容就是完整的 —— 竞争方不会读到 0 字节半截锁。
 *   - 不支持硬链接的文件系统（EPERM / ENOTSUP / ENOSYS / EXDEV / EMLINK）
 *     回退到 `open(absPath, 'wx')` 紧凑写盘；异常时清掉未完成的锁文件。
 *   - 无论成败，`finally` 都清掉临时文件 —— `kernel/` 目录下绝不残留 `.tmp.*`
 *     （否则 S7 `lifecycle-layout.mjs` 会检出残 tmp 失败）。
 *   - 读侧 `occupiedError` 对「空文件 / 半截 JSON / Windows 瞬时 EBUSY·EACCES」
 *     做**有界短退避**重试（10+20+40+60+80 = 210ms），只为拿到竞争方的真实 pid。
 *     退避耗尽或 ENOENT → 一律 **fail-closed** 返回 KERNEL_LOCKED（pid: null），
 *     绝不放行、绝不删陌生锁。
 *   - 只有**本次持有且 nonce 匹配**时才能删锁；不注册无所有权的
 *     `process.once('exit')` 路径删锁回调（旧对象不得删新持有者的锁）。
 *   - 强杀不优雅清理，锁会残留；按 DEVELOPMENT 的「已确认死亡后清锁」流程恢复。
 */

import { randomUUID } from 'node:crypto';
import { link, open, readFile, unlink } from 'node:fs/promises';
import { resolve } from 'node:path';

import { WispError } from './errors.js';

export interface LockContents {
  readonly pid: number;
  readonly lockNonce: string;
  readonly acquiredAtMs: number;
}

/**
 * `link()` 在部分文件系统 / 平台上不可用的错误码。
 * 命中这些时回退到「`wx` 排他创建 + 紧凑写盘」。
 *
 * **不含 `EINVAL`**：POSIX 上 `link()` 对「src 不存在 / 路径类型不符 / 跨命名空间」
 * 这类**真实错误**同样报 `EINVAL`。把它当「文件系统不支持硬链接」会静默落到回退路径，
 * 反而重新引入「可见但内容未写完」的窗口，且掩盖真实故障。
 * Windows 的 `link()` 在 NTFS 上可用；对不支持的卷返回 `EPERM` / `ENOSYS`，已覆盖。
 */
const LINK_UNSUPPORTED_CODES = new Set([
  'EPERM',
  'ENOTSUP',
  'EOPNOTSUPP',
  'ENOSYS',
  'EXDEV',
  'EMLINK',
]);

/**
 * 读侧有界短退避序列（毫秒），累计 210ms。
 *
 * 只在「已经确定锁被别人占着、但内容暂时读不出来」时使用：
 * 目标是拿到竞争方的真实 pid，让错误信息可读。**不改变 fail-closed 结论**。
 */
const OCCUPIED_BACKOFF_MS = [10, 20, 40, 60, 80] as const;

export class KernelLock {
  readonly #path: string;
  readonly #nonce: string;
  #held = false;

  private constructor(path: string, nonce: string) {
    this.#path = path;
    this.#nonce = nonce;
  }

  get path(): string {
    return this.#path;
  }

  get nonce(): string {
    return this.#nonce;
  }

  get held(): boolean {
    return this.#held;
  }

  static async acquire(lockPath: string): Promise<KernelLock> {
    const absPath = resolve(lockPath);
    const nonce = randomUUID();
    const lock = new KernelLock(absPath, nonce);

    const contents: LockContents = {
      pid: process.pid,
      lockNonce: nonce,
      acquiredAtMs: Date.now(),
    };
    const payload = `${JSON.stringify(contents)}\n`;

    await publishExclusive(absPath, nonce, payload);
    lock.#held = true;
    return lock;
  }

  /**
   * 只释放自己持有的锁；会校验文件里的 nonce。
   * 已被别人替换 / 已删除 → 不报错也不误删（幂等）。
   */
  async release(): Promise<void> {
    if (!this.#held) return;
    this.#held = false;

    let text: string;
    try {
      text = await readFile(this.#path, 'utf8');
    } catch (err: unknown) {
      if (isCode(err, 'ENOENT')) return;
      throw err;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      // 内容不是我们的格式；绝不删除，交由人工处置
      return;
    }
    const nonce =
      typeof parsed === 'object' && parsed !== null
        ? (parsed as { lockNonce?: unknown }).lockNonce
        : undefined;
    if (nonce !== this.#nonce) return;

    try {
      await unlink(this.#path);
    } catch (err: unknown) {
      if (!isCode(err, 'ENOENT')) throw err;
    }
  }
}

/**
 * 原子排他发布锁文件。
 *
 * 首选路径：临时文件写满 + `sync()` + `close()` → `link()` 原子排他创建。
 * `link()` 在目标已存在时抛 `EEXIST`，据此判定「被别人抢先」。
 *
 * 回退路径：文件系统不支持硬链接时，退回 `open(absPath, 'wx')`。
 * 该路径存在极短的「可见但内容未写完」窗口；由读侧 `occupiedError` 的有界退避兜住。
 */
async function publishExclusive(
  absPath: string,
  nonce: string,
  payload: string,
): Promise<void> {
  const tmpPath = `${absPath}.tmp.${String(process.pid)}.${nonce}`;

  let tmpCreated = false;
  try {
    // ---- 1. 完整写好临时文件 ----
    const handle = await open(tmpPath, 'wx');
    tmpCreated = true;
    try {
      await handle.writeFile(payload, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }

    // ---- 2. 原子排他发布 ----
    try {
      await link(tmpPath, absPath);
      return;
    } catch (err: unknown) {
      if (isCode(err, 'EEXIST')) {
        throw await occupiedError(absPath);
      }
      if (!isLinkUnsupported(err)) throw err;
      // 落到回退路径
    }
  } finally {
    // 无论成功、EEXIST 还是抛异常，临时文件都必须清掉
    if (tmpCreated) {
      try {
        await unlink(tmpPath);
      } catch (err: unknown) {
        if (!isCode(err, 'ENOENT')) {
          // 清理失败不能掩盖主流程结果，但要让运维看得见
          process.emitWarning(
            `[kernel-lock] 临时锁文件清理失败：${tmpPath}（${describe(err)}）`,
          );
        }
      }
    }
  }

  await publishFallback(absPath, payload);
}

/**
 * 回退路径：`open(absPath, 'wx')` 排他创建 + 紧凑写盘。
 * 写盘途中抛异常时**清掉自己刚创建的锁文件**，避免留下 0 字节或半截锁。
 */
async function publishFallback(absPath: string, payload: string): Promise<void> {
  let handle;
  try {
    handle = await open(absPath, 'wx');
  } catch (err: unknown) {
    if (isCode(err, 'EEXIST')) throw await occupiedError(absPath);
    throw err;
  }

  let written = false;
  try {
    await handle.writeFile(payload, 'utf8');
    await handle.sync();
    written = true;
  } finally {
    await handle.close();
    if (!written) {
      // 没写完就把自己的半截锁删掉，不要留 0 字节锁给后来者
      try {
        await unlink(absPath);
      } catch (err: unknown) {
        if (!isCode(err, 'ENOENT')) {
          process.emitWarning(
            `[kernel-lock] 未完成的锁文件清理失败：${absPath}（${describe(err)}）`,
          );
        }
      }
    }
  }
}

/**
 * 读到「锁被占」时的错误构造。
 *
 * 有界短退避只用于**读出竞争方 pid**：读到空文件 / 半截 JSON / 瞬时 EBUSY 时重试，
 * 一旦解析出有效 pid 立即返回。退避耗尽或 ENOENT 一律 fail-closed：
 * `KERNEL_LOCKED` + `pid: null` + 明确的 `unreadable`，**绝不放行也不删锁**。
 */
async function occupiedError(absPath: string): Promise<WispError> {
  let pid: number | null = null;
  let unreadable: string | null = null;

  for (let attempt = 0; attempt <= OCCUPIED_BACKOFF_MS.length; attempt += 1) {
    const probed = await probeLockPid(absPath);
    pid = probed.pid;
    unreadable = probed.unreadable;

    if (pid !== null) break;
    // ENOENT / 永久不可读不必再等：锁已经不在或根本读不了，结论不会变
    if (!probed.retryable) break;

    const wait = OCCUPIED_BACKOFF_MS[attempt];
    if (wait === undefined) break;
    await delay(wait);
  }

  const pidText = pid === null ? '未知' : String(pid);
  return new WispError(
    'KERNEL_LOCKED',
    `数据目录已被占用（锁：${absPath}，记录 pid=${pidText}${
      unreadable === null ? '' : `，${unreadable}`
    }）。同一数据目录只允许一个内核实例；若确认上一个实例已退出，请删除该锁文件后重试。`,
    { lockPath: absPath, pid, unreadable },
  );
}

/**
 * 单次探测锁文件里的 pid。
 *
 * `retryable` 表示「再等一小会儿可能就读出来了」——仅用于空文件 / 半截 JSON /
 * 瞬时占用类错误。ENOENT、权限永久拒绝、内容明确不可识别都不重试。
 */
async function probeLockPid(
  absPath: string,
): Promise<{ pid: number | null; unreadable: string | null; retryable: boolean }> {
  let text: string;
  try {
    text = await readFile(absPath, 'utf8');
  } catch (err: unknown) {
    if (isCode(err, 'ENOENT')) {
      return {
        pid: null,
        unreadable: '锁文件在检测到后立即消失',
        retryable: false,
      };
    }
    if (isTransientReadError(err)) {
      return {
        pid: null,
        unreadable: '锁文件暂时不可读（正在写入）',
        retryable: true,
      };
    }
    return {
      pid: null,
      unreadable: `锁文件不可读：${describe(err)}`,
      retryable: false,
    };
  }

  const trimmed = text.trim();
  if (trimmed === '') {
    // 0 字节窗口：发布方还没写完。等一小会儿再看
    return { pid: null, unreadable: '锁文件为空', retryable: true };
  }

  const fromJson = probeJsonPid(trimmed);
  if (fromJson.kind === 'pid') return { pid: fromJson.pid, unreadable: null, retryable: false };
  if (fromJson.kind === 'incomplete') {
    // 半截 JSON：写入被中断或正处于写入中，再等一小会儿
    return { pid: null, unreadable: '锁文件内容不完整', retryable: true };
  }

  // 兼容旧版纯 pid 文本锁。与上面 JSON 分支用**同一套**校验（安全整数且 > 0），
  // 否则 `"0"` / `"-1"` 这类陌生文本会被当成有效 pid 报出去，把错误信息弄拧。
  const legacy = Number.parseInt(trimmed, 10);
  if (Number.isSafeInteger(legacy) && legacy > 0) {
    return { pid: legacy, unreadable: null, retryable: false };
  }
  return { pid: null, unreadable: '锁文件内容无法识别', retryable: false };
}

/**
 * 解析 JSON 形态的锁内容，区分「有 pid」「半截」「格式陌生」三种。
 *
 * 判据：**能解析成 JSON 对象但 pid 字段缺失/非法 → 格式陌生（不必再等）**；
 * **以 `{` 开头却解析不了 → 半截（写入中或写入被中断）**。
 * 单次 `writeFile` 的字节流几乎不可能在分块边界恰好构成合法 JSON，
 * 所以这个区分不会把"半截"误判成"陌生"。
 */
function probeJsonPid(
  trimmed: string,
): { kind: 'pid'; pid: number } | { kind: 'incomplete' } | { kind: 'foreign' } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return trimmed.startsWith('{') ? { kind: 'incomplete' } : { kind: 'foreign' };
  }

  if (typeof parsed === 'object' && parsed !== null) {
    const rawPid = (parsed as { pid?: unknown }).pid;
    if (typeof rawPid === 'number' && Number.isSafeInteger(rawPid) && rawPid > 0) {
      return { kind: 'pid', pid: rawPid };
    }
    return { kind: 'foreign' };
  }
  return { kind: 'foreign' };
}

/** Windows 上文件正被写入 / 被杀毒扫描时可能出现的瞬时错误。 */
function isTransientReadError(err: unknown): boolean {
  return isCode(err, 'EBUSY') || isCode(err, 'EACCES');
}

function isLinkUnsupported(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const code = (err as { code?: unknown }).code;
  return typeof code === 'string' && LINK_UNSUPPORTED_CODES.has(code);
}

function delay(ms: number): Promise<void> {
  return new Promise((res) => setTimeout(res, ms));
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isCode(err: unknown, code: string): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { code?: unknown }).code === code
  );
}
