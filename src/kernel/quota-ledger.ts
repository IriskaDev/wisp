/**
 * QuotaLedger —— 持久额度账本（design.md §2.5 / §2.6）。
 *
 * 物理格式：
 *   文件头：ASCII "WISPQL1\n"（8 字节）
 *   每帧：  uint32BE(payload UTF-8 字节数)
 *           payload（紧凑 JSON，最多 16KiB）
 *           sha256(payload 原字节)（32 字节原始摘要）
 *
 * 提交点：完整帧写完且 `FileHandle.sync()` 成功返回。
 *   write 完成不是 fsync 完成；write 可能短写，必须循环写剩余字节。
 *   写句柄一旦出错即 poisoned：本进程不再追加、不再调用，避免坏尾巴后接正常记录。
 *
 * 恢复规则只有三种（§2.6），不"尽力跳过坏记录"：
 *   1. EOF 恰好在完整帧后 → 接受完整前缀
 *   2. EOF 落在最后一帧的长度 / payload / 摘要中间 → 只丢弃这个物理不完整尾帧，
 *      截到 lastGoodOffset 并 sync 后再开放写入；有效前缀绝不删除
 *   3. 完整帧摘要不符 / 文件头错 / seq 断裂 / 重复 reserve / settle 引用非法
 *      → LEDGER_CORRUPT，拒绝开放 Scheduler
 *
 * 计费点是**预留**，不是完成时间。结算不返还调用次数。
 */

import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';

import { WispError } from './errors.js';
import {
  isNonNegativeSafeInt,
  isPlainObject,
  isPositiveSafeInt,
} from './fsutil.js';
import { parseStrictJson } from './jsonstrict.js';
import { yieldToEventLoop } from './clock.js';

export const JOURNAL_HEADER = Buffer.from('WISPQL1\n', 'ascii');
const MAX_PAYLOAD_BYTES = 16 * 1024;
const HASH_BYTES = 32;
const LENGTH_BYTES = 4;

export type TaskType =
  | 'user'
  | 'external'
  | 'peer'
  | 'idle'
  | 'connectivity-test'
  | 'retry'
  | 'memory-distill';

export type SettleResultCode =
  | 'ok'
  | 'ignore'
  | 'format_failure'
  | 'cancelled'
  | 'timeout'
  | 'provider_error'
  | 'not_dispatched';

export interface Usage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly meter: string;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
}

export interface ReserveRecord {
  readonly schemaVersion: 1;
  readonly seq: number;
  readonly kind: 'reserve';
  readonly requestId: string;
  readonly entityId: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly taskType: TaskType;
  readonly rootId: string | null;
  readonly chargeAtMs: number;
  readonly recordAtMs: number;
  readonly calls: 1;
  readonly reservedInputTokens: number;
  readonly reservedOutputTokens: number;
  readonly meter: string;
  readonly configVersion: number;
  readonly personaFingerprint: string;
}

export interface SettleRecord {
  readonly schemaVersion: 1;
  readonly seq: number;
  readonly kind: 'settle';
  readonly requestId: string;
  readonly recordAtMs: number;
  readonly resultCode: SettleResultCode;
  readonly usage: Usage | null;
}

export type JournalRecord = ReserveRecord | SettleRecord;

export interface ReserveInput {
  readonly requestId: string;
  readonly entityId: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly taskType: TaskType;
  readonly rootId: string | null;
  readonly chargeAtMs: number;
  readonly recordAtMs: number;
  readonly reservedInputTokens: number;
  readonly reservedOutputTokens: number;
  readonly meter: string;
  readonly configVersion: number;
  readonly personaFingerprint: string;
}

/** 恢复统计，供 quota.inspect / 报告取证。 */
export interface LedgerSnapshot {
  readonly lastSeq: number;
  readonly reserves: readonly ReserveRecord[];
  readonly settles: ReadonlyMap<string, SettleRecord>;
  readonly lastObservedRecordAtMs: number;
  /** 启动时丢弃的物理不完整尾帧字节数（0 表示没有）。 */
  readonly truncatedTailBytes: number;
}

const TASK_TYPES: ReadonlySet<string> = new Set<TaskType>([
  'user',
  'external',
  'peer',
  'idle',
  'connectivity-test',
  'retry',
  'memory-distill',
]);

const SETTLE_CODES: ReadonlySet<string> = new Set<SettleResultCode>([
  'ok',
  'ignore',
  'format_failure',
  'cancelled',
  'timeout',
  'provider_error',
  'not_dispatched',
]);

/** 测试侧故障注入钩子：在 reserve / settle 落盘的指定阶段停住。 */
export interface LedgerFaultHooks {
  beforeAppend?(kind: 'reserve' | 'settle', requestId: string): Promise<void>;
  /** 返回 n 表示「只写前 n 字节」（模拟物理不完整尾帧）；返回 null 表示正常写。 */
  shortWrite?(kind: 'reserve' | 'settle', requestId: string): Promise<number | null>;
  /** 残尾字节已落盘、尚未抛错前停住；外部夹具在这一刻强杀。 */
  afterShortWrite?(kind: 'reserve' | 'settle', requestId: string): Promise<void>;
}

export class QuotaLedger {
  readonly #path: string;
  #handle: FileHandle | null = null;
  #poisoned: Error | null = null;
  #unhealthy = false;

  readonly #reserves: ReserveRecord[] = [];
  readonly #reserveById = new Map<string, ReserveRecord>();
  readonly #settles = new Map<string, SettleRecord>();
  #lastSeq = 0;
  #lastObservedRecordAtMs = 0;
  #truncatedTailBytes = 0;
  /** 下次追加的绝对写偏移；恢复 / 截尾后必须同步。 */
  #writeOffset = JOURNAL_HEADER.byteLength;
  #hooks: LedgerFaultHooks = {};
  /** FIFO 写串行链：防止多实体并发 reserve / settle 竞争 #writeOffset 与 #lastSeq 造成覆写或零字节空洞。 */
  #writeQueue: Promise<void> = Promise.resolve();
  /** 当前正在进行的底层 write+fsync，用于 close() 安全等待落盘且不与测试故障注入钩子死锁。 */
  #inFlightIo: Promise<void> | null = null;
  #closing = false;

  private constructor(path: string) {
    this.#path = path;
  }

  get path(): string {
    return this.#path;
  }

  get lastSeq(): number {
    return this.#lastSeq;
  }

  get unhealthy(): boolean {
    return this.#unhealthy || this.#poisoned !== null;
  }

  get lastObservedRecordAtMs(): number {
    return this.#lastObservedRecordAtMs;
  }

  setFaultHooks(hooks: LedgerFaultHooks): void {
    this.#hooks = hooks;
  }

  /**
   * 打开并用严格规则恢复。可创建（`createIfMissing`）用于首次初始化。
   */
  static async open(
    path: string,
    options: { readonly createIfMissing: boolean },
  ): Promise<QuotaLedger> {
    const ledger = new QuotaLedger(path);

    let buffer: Buffer;
    let existed = true;
    try {
      const h = await open(path, 'r');
      try {
        buffer = await h.readFile();
      } finally {
        await h.close();
      }
    } catch (err: unknown) {
      if (!isEnoent(err)) throw err;
      existed = false;
      if (!options.createIfMissing) {
        throw new WispError('LEDGER_CORRUPT', `账本缺失：${path}`);
      }
      buffer = Buffer.alloc(0);
    }

    if (!existed) {
      await ledger.#createFresh();
      return ledger;
    }

    const truncateTo = await ledger.#replay(buffer);
    const handle = await open(path, 'r+');
    ledger.#handle = handle;

    if (truncateTo !== null) {
      await handle.truncate(truncateTo);
      await handle.sync();
      ledger.#truncatedTailBytes = buffer.byteLength - truncateTo;
      ledger.#writeOffset = truncateTo;
    } else {
      // 干净重启（EOF 恰在完整帧之后）：写偏移必须重新落到文件末尾。
      // 漏掉这一支会让下一帧从字节 7 起原地覆盖第一条记录 —— 内存索引看着对，
      // 磁盘已被踏平，再下一次启动直接 LEDGER_CORRUPT。
      ledger.#writeOffset = buffer.byteLength;
    }
    await handle.sync();

    // 自检：写偏移必须等于当前文件长度。这不是防御性冗余，
    // 是这条规则在整个账本生命周期里唯一的集中校验点（同族缺陷已复发过两次）。
    const onDisk = await handle.stat();
    if (onDisk.size !== ledger.#writeOffset) {
      await handle.close().catch(() => undefined);
      ledger.#handle = null;
      throw new WispError(
        'LEDGER_CORRUPT',
        `账本写偏移自检失败：期望 ${ledger.#writeOffset}，文件长度 ${onDisk.size}`,
        { path, writeOffset: ledger.#writeOffset, fileSize: onDisk.size },
      );
    }

    return ledger;
  }

  async #createFresh(): Promise<void> {
    const handle = await open(this.#path, 'wx');
    try {
      await writeAll(handle, JOURNAL_HEADER, 0);
      await handle.sync();
    } catch (err: unknown) {
      await handle.close().catch(() => undefined);
      throw err;
    }
    this.#handle = handle;
    this.#lastSeq = 0;
    this.#writeOffset = JOURNAL_HEADER.byteLength;
  }

  /**
   * 流式扫描并按三种规则处理。返回需要截断到的偏移（null 表示无需截断）。
   */
  async #replay(buffer: Buffer): Promise<number | null> {
    if (buffer.byteLength < JOURNAL_HEADER.byteLength) {
      // 头都不完整：文件头错 → 拒绝
      throw new WispError(
        'LEDGER_CORRUPT',
        `账本文件头不完整：${this.#path}（${buffer.byteLength} 字节）`,
      );
    }
    if (!buffer.subarray(0, JOURNAL_HEADER.byteLength).equals(JOURNAL_HEADER)) {
      throw new WispError('LEDGER_CORRUPT', `账本文件头不符：${this.#path}`);
    }

    let offset = JOURNAL_HEADER.byteLength;
    let lastGoodOffset = offset;
    let pendingReserves = new Map<string, ReserveRecord>();
    let scanned = 0;

    for (;;) {
      const rest = buffer.byteLength - offset;
      if (rest === 0) break;

      // 长度字段本身不完整 → 物理残尾
      if (rest < LENGTH_BYTES) return lastGoodOffset;

      const payloadLen = buffer.readUInt32BE(offset);
      if (payloadLen === 0 || payloadLen > MAX_PAYLOAD_BYTES) {
        throw new WispError(
          'LEDGER_CORRUPT',
          `账本帧长度非法：${payloadLen}（偏移 ${offset}）`,
        );
      }

      const frameEnd = offset + LENGTH_BYTES + payloadLen + HASH_BYTES;
      // payload / 摘要中间 EOF → 物理残尾
      if (frameEnd > buffer.byteLength) return lastGoodOffset;

      const payloadBytes = buffer.subarray(
        offset + LENGTH_BYTES,
        offset + LENGTH_BYTES + payloadLen,
      );
      const hashBytes = buffer.subarray(
        offset + LENGTH_BYTES + payloadLen,
        frameEnd,
      );
      const expected = createHash('sha256').update(payloadBytes).digest();
      if (!expected.equals(hashBytes)) {
        throw new WispError(
          'LEDGER_CORRUPT',
          `账本帧摘要不符（偏移 ${offset}，长度 ${payloadLen}）`,
        );
      }

      const record = decodeRecord(payloadBytes.toString('utf8'), this.#path);
      if (record.seq !== this.#lastSeq + 1) {
        throw new WispError(
          'LEDGER_CORRUPT',
          `账本 seq 断裂：期望 ${this.#lastSeq + 1}，实际 ${record.seq}`,
        );
      }

      if (record.kind === 'reserve') {
        if (pendingReserves.has(record.requestId)) {
          throw new WispError(
            'LEDGER_CORRUPT',
            `账本重复 reserve：${record.requestId}`,
          );
        }
        pendingReserves.set(record.requestId, record);
        this.#reserves.push(record);
        this.#reserveById.set(record.requestId, record);
      } else {
        const reserve = pendingReserves.get(record.requestId);
        if (reserve === undefined) {
          throw new WispError(
            'LEDGER_CORRUPT',
            `账本 settle 引用未知 / 已结算 reserve：${record.requestId}`,
          );
        }
        pendingReserves.delete(record.requestId);
        this.#settles.set(record.requestId, record);
      }

      this.#lastSeq = record.seq;
      if (record.recordAtMs > this.#lastObservedRecordAtMs) {
        this.#lastObservedRecordAtMs = record.recordAtMs;
      }

      offset = frameEnd;
      lastGoodOffset = offset;

      scanned += 1;
      if (scanned % 512 === 0) await yieldToEventLoop();
    }

    void pendingReserves;
    return null;
  }

  /** 追加 reserve 并 fsync。返回排好 seq 的最终记录。 */
  async appendReserve(input: ReserveInput): Promise<ReserveRecord> {
    return await this.#withWriteLock(async () => {
      if (this.#reserveById.has(input.requestId)) {
        throw new WispError('LEDGER_CORRUPT', `reserve 重复：${input.requestId}`);
      }
      const record: ReserveRecord = {
        schemaVersion: 1,
        seq: this.#lastSeq + 1,
        kind: 'reserve',
        requestId: input.requestId,
        entityId: input.entityId,
        providerId: input.providerId,
        modelId: input.modelId,
        taskType: input.taskType,
        rootId: input.rootId,
        chargeAtMs: input.chargeAtMs,
        recordAtMs: input.recordAtMs,
        calls: 1,
        reservedInputTokens: input.reservedInputTokens,
        reservedOutputTokens: input.reservedOutputTokens,
        meter: input.meter,
        configVersion: input.configVersion,
        personaFingerprint: input.personaFingerprint,
      };

      await this.#append(record);
      this.#reserves.push(record);
      this.#reserveById.set(record.requestId, record);
      return record;
    });
  }

  /** 追加 settle 并 fsync。调用次数不因任何结算而减少。 */
  async appendSettle(
    requestId: string,
    resultCode: SettleResultCode,
    usage: Usage | null,
    recordAtMs: number,
  ): Promise<SettleRecord> {
    return await this.#withWriteLock(async () => {
      if (!this.#reserveById.has(requestId)) {
        throw new WispError('LEDGER_CORRUPT', `settle 引用未知 reserve：${requestId}`);
      }
      if (this.#settles.has(requestId)) {
        throw new WispError('LEDGER_CORRUPT', `reserve 已结算：${requestId}`);
      }
      const record: SettleRecord = {
        schemaVersion: 1,
        seq: this.#lastSeq + 1,
        kind: 'settle',
        requestId,
        recordAtMs,
        resultCode,
        usage,
      };
      await this.#append(record);
      this.#settles.set(requestId, record);
      return record;
    });
  }

  async #withWriteLock<T>(task: () => Promise<T>): Promise<T> {
    const prev = this.#writeQueue;
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.#writeQueue = prev.then(() => next);
    await prev;
    try {
      return await task();
    } finally {
      release();
    }
  }

  async #append(record: JournalRecord): Promise<void> {
    if (this.#poisoned !== null) {
      throw new WispError('LEDGER_CORRUPT', '账本写句柄已 poisoned，拒绝追加', {
        cause: this.#poisoned.message,
      });
    }
    const handle = this.#handle;
    if (handle === null || this.#closing) {
      throw new WispError('LEDGER_CORRUPT', '账本未打开');
    }

    const payloadBytes = Buffer.from(JSON.stringify(record), 'utf8');
    if (payloadBytes.byteLength > MAX_PAYLOAD_BYTES) {
      throw new WispError('LEDGER_CORRUPT', '账本帧超长');
    }
    const hash = createHash('sha256').update(payloadBytes).digest();
    const lengthBuf = Buffer.alloc(LENGTH_BYTES);
    lengthBuf.writeUInt32BE(payloadBytes.byteLength, 0);
    const frame = Buffer.concat([lengthBuf, payloadBytes, hash]);

    if (this.#hooks.beforeAppend !== undefined) {
      await this.#hooks.beforeAppend(record.kind, record.requestId);
    }

    const shortLen =
      this.#hooks.shortWrite === undefined
        ? null
        : await this.#hooks.shortWrite(record.kind, record.requestId);

    if (this.#handle === null || this.#closing) {
      throw new WispError('LEDGER_CORRUPT', '账本未打开');
    }

    try {
      if (shortLen !== null && shortLen > 0) {
        // 物理不完整尾帧：只写一部分（**不 fsync**），模拟写 reserve 中途崩溃
        const partial = frame.subarray(0, Math.min(shortLen, frame.byteLength));
        const partialIo = writeAll(handle, partial, this.#writeOffset);
        this.#inFlightIo = partialIo;
        try {
          await partialIo;
        } finally {
          if (this.#inFlightIo === partialIo) this.#inFlightIo = null;
        }
        if (this.#hooks.afterShortWrite !== undefined) {
          await this.#hooks.afterShortWrite(record.kind, record.requestId);
        }
        this.#unhealthy = true;
        this.#poisoned = new Error('注入短写后写句柄 poisoned');
        throw new WispError('STATE_WRITE_FAILED', '账本注入短写，写句柄 poisoned');
      }
      const io = (async (): Promise<void> => {
        await writeAll(handle, frame, this.#writeOffset);
        // 提交点：fsync 成功返回
        await handle.sync();
      })();
      this.#inFlightIo = io;
      try {
        await io;
      } finally {
        if (this.#inFlightIo === io) this.#inFlightIo = null;
      }
      this.#writeOffset += frame.byteLength;
    } catch (err: unknown) {
      if (err instanceof WispError) throw err;
      this.#poisoned = err instanceof Error ? err : new Error(String(err));
      this.#unhealthy = true;
      throw new WispError('STATE_WRITE_FAILED', '账本写入失败', {
        cause: this.#poisoned.message,
      });
    }

    this.#lastSeq = record.seq;
    if (record.recordAtMs > this.#lastObservedRecordAtMs) {
      this.#lastObservedRecordAtMs = record.recordAtMs;
    }
  }

  snapshot(): LedgerSnapshot {
    return {
      lastSeq: this.#lastSeq,
      reserves: [...this.#reserves],
      settles: new Map(this.#settles),
      lastObservedRecordAtMs: this.#lastObservedRecordAtMs,
      truncatedTailBytes: this.#truncatedTailBytes,
    };
  }

  reserveOf(requestId: string): ReserveRecord | undefined {
    return this.#reserveById.get(requestId);
  }

  settleOf(requestId: string): SettleRecord | undefined {
    return this.#settles.get(requestId);
  }

  isSettled(requestId: string): boolean {
    return this.#settles.has(requestId);
  }

  /** 未结算 reserve 数（quota.inspect 用）。 */
  unsettledCount(): number {
    let count = 0;
    for (const [id] of this.#reserveById) {
      if (!this.#settles.has(id)) count += 1;
    }
    return count;
  }

  async close(): Promise<void> {
    this.#closing = true;
    const inFlight = this.#inFlightIo;
    if (inFlight !== null) {
      await inFlight.catch(() => undefined);
    }
    const handle = this.#handle;
    this.#handle = null;
    if (handle === null) return;
    try {
      await handle.sync();
    } catch {
      /* 关闭时的 sync 失败不改变数据事实 */
    }
    await handle.close();
  }
}

async function writeAll(
  handle: FileHandle,
  buf: Buffer,
  position: number,
): Promise<void> {
  let written = 0;
  while (written < buf.byteLength) {
    const { bytesWritten } = await handle.write(
      buf,
      written,
      buf.byteLength - written,
      position + written,
    );
    if (bytesWritten <= 0) throw new Error('账本短写：0 字节进度');
    written += bytesWritten;
  }
}

function isEnoent(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { code?: unknown }).code === 'ENOENT'
  );
}

/** 严格解码一条记录的 payload；任何字段不合法都抛 LEDGER_CORRUPT。 */
function decodeRecord(payload: string, path: string): JournalRecord {
  let raw: unknown;
  try {
    raw = parseStrictJson(payload, '账本帧');
  } catch (err: unknown) {
    throw new WispError('LEDGER_CORRUPT', `账本帧 JSON 非法：${path}`, {
      cause: err instanceof Error ? err.message : String(err),
    });
  }
  if (!isPlainObject(raw)) {
    throw new WispError('LEDGER_CORRUPT', '账本帧不是对象');
  }
  if (raw['schemaVersion'] !== 1) {
    throw new WispError('LEDGER_CORRUPT', '账本帧 schemaVersion 不支持');
  }
  if (!isPositiveSafeInt(raw['seq'])) {
    throw new WispError('LEDGER_CORRUPT', '账本帧 seq 非法');
  }
  const kind = raw['kind'];
  if (kind === 'reserve') return decodeReserve(raw);
  if (kind === 'settle') return decodeSettle(raw);
  throw new WispError('LEDGER_CORRUPT', `账本帧 kind 未知：${String(kind)}`);
}

function expect(cond: boolean, message: string): void {
  if (!cond) throw new WispError('LEDGER_CORRUPT', message);
}

function decodeReserve(raw: Record<string, unknown>): ReserveRecord {
  expect(typeof raw['requestId'] === 'string', 'reserve.requestId 非法');
  expect(typeof raw['entityId'] === 'string', 'reserve.entityId 非法');
  expect(typeof raw['providerId'] === 'string', 'reserve.providerId 非法');
  expect(typeof raw['modelId'] === 'string', 'reserve.modelId 非法');
  expect(typeof raw['taskType'] === 'string', 'reserve.taskType 非法');
  const taskType = raw['taskType'] as string;
  expect(TASK_TYPES.has(taskType), `reserve.taskType 未知：${taskType}`);
  const rootId = raw['rootId'];
  expect(rootId === null || typeof rootId === 'string', 'reserve.rootId 非法');
  expect(isNonNegativeSafeInt(raw['chargeAtMs']), 'reserve.chargeAtMs 非法');
  expect(isNonNegativeSafeInt(raw['recordAtMs']), 'reserve.recordAtMs 非法');
  expect(
    (raw['recordAtMs'] as number) >= (raw['chargeAtMs'] as number),
    'reserve.recordAtMs < chargeAtMs',
  );
  expect(raw['calls'] === 1, 'reserve.calls 必须为 1');
  expect(
    isNonNegativeSafeInt(raw['reservedInputTokens']),
    'reserve.reservedInputTokens 非法',
  );
  expect(
    isNonNegativeSafeInt(raw['reservedOutputTokens']),
    'reserve.reservedOutputTokens 非法',
  );
  expect(typeof raw['meter'] === 'string', 'reserve.meter 非法');
  expect(isPositiveSafeInt(raw['configVersion']), 'reserve.configVersion 非法');
  expect(
    typeof raw['personaFingerprint'] === 'string',
    'reserve.personaFingerprint 非法',
  );

  return {
    schemaVersion: 1,
    seq: raw['seq'] as number,
    kind: 'reserve',
    requestId: raw['requestId'] as string,
    entityId: raw['entityId'] as string,
    providerId: raw['providerId'] as string,
    modelId: raw['modelId'] as string,
    taskType: taskType as TaskType,
    rootId: rootId as string | null,
    chargeAtMs: raw['chargeAtMs'] as number,
    recordAtMs: raw['recordAtMs'] as number,
    calls: 1,
    reservedInputTokens: raw['reservedInputTokens'] as number,
    reservedOutputTokens: raw['reservedOutputTokens'] as number,
    meter: raw['meter'] as string,
    configVersion: raw['configVersion'] as number,
    personaFingerprint: raw['personaFingerprint'] as string,
  };
}

function decodeSettle(raw: Record<string, unknown>): SettleRecord {
  expect(typeof raw['requestId'] === 'string', 'settle.requestId 非法');
  expect(isNonNegativeSafeInt(raw['recordAtMs']), 'settle.recordAtMs 非法');
  const resultCode = raw['resultCode'];
  expect(typeof resultCode === 'string', 'settle.resultCode 非法');
  const resultCodeText = resultCode as string;
  expect(SETTLE_CODES.has(resultCodeText), `settle.resultCode 未知：${resultCodeText}`);

  const usageRaw = raw['usage'];
  let usage: Usage | null = null;
  if (usageRaw !== null && usageRaw !== undefined) {
    expect(isPlainObject(usageRaw), 'settle.usage 非法');
    const usageObj = usageRaw as Record<string, unknown>;
    expect(isNonNegativeSafeInt(usageObj['inputTokens']), 'settle.usage.inputTokens 非法');
    expect(
      isNonNegativeSafeInt(usageObj['outputTokens']),
      'settle.usage.outputTokens 非法',
    );
    expect(typeof usageObj['meter'] === 'string', 'settle.usage.meter 非法');
    if (usageObj['cacheReadTokens'] !== undefined) {
      expect(isNonNegativeSafeInt(usageObj['cacheReadTokens']), 'settle.usage.cacheReadTokens 非法');
    }
    if (usageObj['cacheWriteTokens'] !== undefined) {
      expect(isNonNegativeSafeInt(usageObj['cacheWriteTokens']), 'settle.usage.cacheWriteTokens 非法');
    }
    usage = {
      inputTokens: usageObj['inputTokens'] as number,
      outputTokens: usageObj['outputTokens'] as number,
      meter: usageObj['meter'] as string,
      ...(usageObj['cacheReadTokens'] !== undefined
        ? { cacheReadTokens: usageObj['cacheReadTokens'] as number }
        : {}),
      ...(usageObj['cacheWriteTokens'] !== undefined
        ? { cacheWriteTokens: usageObj['cacheWriteTokens'] as number }
        : {}),
    };
  } else if (usageRaw === undefined) {
    throw new WispError('LEDGER_CORRUPT', 'settle.usage 字段缺失');
  }

  return {
    schemaVersion: 1,
    seq: raw['seq'] as number,
    kind: 'settle',
    requestId: raw['requestId'] as string,
    recordAtMs: raw['recordAtMs'] as number,
    resultCode: resultCode as SettleResultCode,
    usage,
  };
}

/** 判断 usage 是否非负安全整数（及可选缓存字段）。 */
export function isValidUsage(value: unknown): value is Usage {
  return (
    isPlainObject(value) &&
    isNonNegativeSafeInt(value['inputTokens']) &&
    isNonNegativeSafeInt(value['outputTokens']) &&
    typeof value['meter'] === 'string' &&
    (value['cacheReadTokens'] === undefined || isNonNegativeSafeInt(value['cacheReadTokens'])) &&
    (value['cacheWriteTokens'] === undefined || isNonNegativeSafeInt(value['cacheWriteTokens']))
  );
}
