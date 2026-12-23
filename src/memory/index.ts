/**
 * MemoryStore —— 主线程侧（design.md §3.5 / §3.6）。
 *
 * 组成：
 *   - `MemoryStore`：唯一的复用 worker 管理器；只有它拉起 / 关闭 worker。
 *   - `MemoryProvisioner`：只有它能申请 owner 数据库（装配层持有，不进 Actor）。
 *   - `MemoryHandle`：交给 Actor 的能力句柄，四方法**都不接受 entityId / path / namespace**。
 *
 * 能力边界的关键实现：
 *   - worker 管理端接受可信的 `openOwner(UUID, 已计算绝对 DB 路径)`，
 *     创建一个专属 MessageChannel，把 owner / DB 绑定在 worker 端 port 的闭包中。
 *   - 句柄用真正的 JS 私有字段（`#port`）持有对端 port，port 不出这个文件。
 *   - 操作消息只含 requestId / method / args，**没有 owner 路由键**；
 *     worker 从接收端口确定 owner。
 *   - `as any` 的多参 / owner 字段 / namespace 在 wrapper 参数校验和 worker
 *     strict 校验两处都会被拒。
 */

import { Worker } from 'node:worker_threads';
import { MessageChannel } from 'node:worker_threads';
import type { MessagePort } from 'node:worker_threads';
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import type {
  MemoryDetailItemView,
  MemoryDigestKind,
  MemoryDigestView,
  MemoryDirectoryEntryView,
  MemoryReadDetailsInputView,
  MemoryReadDetailsResultView,
  MemoryRetrievalMode,
  ReflectionExperiment,
  ReflectionExperimentInput,
  ReflectionExperimentReference,
  ReflectionExperimentStatus,
  ReflectionInsight,
  ReflectionInsightKind,
  ReflectionTrial,
  ReflectionTrialInput,
  ReflectionTrialOutcome,
} from '@wisp/plugin-api';

import { WispError } from '../kernel/errors.js';
import {
  LocalOnnxEmbedder,
  encodeFloat32Vector,
  type MemoryEmbedder,
  type MemoryEmbedderStatus,
} from './embedder.js';

export {
  BertWordPieceTokenizer,
  LocalOnnxEmbedder,
  DEFAULT_EMBEDDING_DIMS,
  DEFAULT_EMBEDDING_MODEL_ID,
  DEFAULT_EMBEDDING_MODEL_SLUG,
  BGE_ZH_QUERY_PREFIX,
  encodeFloat32Vector,
  decodeFloat32Vector,
  dotProductNormalized,
  normalizeL2,
  type LocalOnnxEmbedderOptions,
  type MemoryEmbedder,
  type MemoryEmbedderStatus,
} from './embedder.js';

export interface WorkerInfo {
  readonly nodeVersion: string;
  readonly isMainThread: boolean;
  readonly threadId: number;
  readonly sqliteVersion: string;
  readonly probeRows: number;
  readonly fts5Available?: boolean;
  readonly workerPath: string;
}

export interface MemoryEmbeddingStatusSnapshot {
  readonly status: MemoryEmbedderStatus | 'disabled';
  readonly modelId: string | null;
  readonly dimensions: number | null;
  readonly lastError: string | null;
}

export interface MemoryStoreOptions {
  /** 可选自定义向量引擎注入（优先级最高，供离线测试或自定义后端使用）。 */
  readonly embedder?: MemoryEmbedder | null;
  /** 开启本地 ONNX 向量引擎时用于缓存模型的数据目录（`<dataDir>/models/embeddings/`）。 */
  readonly dataDir?: string;
  /** 是否默认启用本地 ONNX 中文向量引擎（默认 false，仅在传入 `dataDir` 且显式启用时创建）。 */
  readonly enableLocalEmbeddings?: boolean;
  /** 可选：本地向量模型未缓存时是否自动后台下载（默认 true）。 */
  readonly autoDownloadEmbeddings?: boolean;
  /** 可选日志回调。 */
  readonly onLog?: (level: 'info' | 'warn', message: string) => void;
}

export interface MemoryOwnerInspection {
  readonly ownerId: string;
  readonly threadId: number;
  readonly dbPath: string;
  readonly userVersion: number;
  readonly ownerInDb: string;
  readonly fts5Enabled?: boolean;
  readonly ftsCount?: number;
  readonly embeddingsCount?: number;
  readonly counts: Readonly<Record<string, number>>;
}

export type TurnKind = 'chat' | 'body_event' | 'play_event';

/**
 * 记忆检视用的三条只读视图。
 *
 * 这些是**投影后的形状**（snake_case → camelCase），不是 DB 行。
 * 消费方（桌面端）只看这些字段；`sourceEventId` / `sessionId` 属于溯源信息，
 * 界面用不到但排障需要，所以保留。
 */
export interface MemoryProfileEntry {
  readonly profileKey: string;
  readonly category: string;
  readonly valueText: string;
  readonly trustKind: string | null;
  readonly updatedAtMs: number | null;
  readonly sourceEventId: string | null;
}

export interface MemoryEpisodeEntry {
  readonly episodeId: string;
  readonly summary: string;
  readonly gameId: string | null;
  readonly worldLabel: string | null;
  readonly sessionId: string | null;
  readonly sourceEventIds: readonly string[];
  readonly salienceCount: number;
  readonly emotionTag: string | null;
  readonly createdAtMs: number;
}

export interface MemoryFactEntry {
  readonly factId: string;
  readonly content: string;
  readonly sourceEventId: string;
  readonly sourceActorId: string;
  readonly createdAtMs: number;
  readonly trustKind: string;
  readonly gameId: string | null;
}

/** 把 worker 回来的数组冻结成只读列表；非数组一律当空列表（不抛错）。 */
function freezeList<T>(raw: unknown): readonly T[] {
  if (!Array.isArray(raw)) return Object.freeze([]);
  return Object.freeze(raw.map((x) => Object.freeze({ ...(x as T) })));
}

/**
 * 关键词过滤的命中集。
 *
 * `mode` 说明用的是 FTS5 还是 LIKE 退化 —— 界面要把这个如实显示出来，
 * 否则用户会以为「没有结果」而实际是索引不可用导致的匹配能力差异。
 */
export interface MemoryFilterResult {
  readonly mode: 'fts' | 'like';
  readonly factIds: readonly string[];
  readonly episodeIds: readonly string[];
  readonly profileKeys: readonly string[];
}

export type ProfileCategory =
  | 'preference'
  | 'play_style'
  | 'schedule'
  | 'taboo'
  | 'relationship';

export type MemoryTrustKind = 'user_statement' | 'self_observation' | 'peer_statement';

export const MAX_EPISODES = 500;
export const MAX_FACTS = 500;
export const MAX_PROFILE_KV = 64;
export const MAX_MEMORY_DIGESTS = 128;
export const MAX_REFLECTION_EXPERIMENTS = 128;
export const MAX_REFLECTION_TRIALS = 3000;
export const MAX_REFLECTION_INSIGHTS = 64;
export const PROFILE_KEY_PATTERN = /^[a-z0-9_.-]{2,48}$/;

const VALID_TURN_KINDS: ReadonlySet<string> = new Set<TurnKind>([
  'chat',
  'body_event',
  'play_event',
]);

const VALID_PROFILE_CATEGORIES: ReadonlySet<string> = new Set<ProfileCategory>([
  'preference',
  'play_style',
  'schedule',
  'taboo',
  'relationship',
]);

export interface MemoryTurn {
  readonly turnId: string;
  readonly eventId: string;
  readonly role: 'user' | 'assistant';
  readonly content: string;
  readonly createdAtMs: number;
  readonly requestId: string | null;
  readonly turnKind?: TurnKind;
  readonly seq?: number;
}

export interface ReadRecentOptions {
  readonly kinds?: readonly (TurnKind | (string & {}))[];
}

export interface Fact {
  readonly factId: string;
  readonly content: string;
  readonly sourceEventId: string;
  readonly sourceActorId: string;
  readonly createdAtMs: number;
  readonly status: string;
  readonly trustKind: string;
  readonly gameId?: string | null;
  readonly topic?: string;
  readonly title?: string;
  readonly tags?: readonly string[];
}

export interface MemoryEpisode {
  readonly episodeId: string;
  readonly summary: string;
  readonly gameId: string | null;
  readonly worldLabel: string | null;
  readonly sessionId: string;
  readonly sourceEventIds: readonly string[];
  readonly salienceCount: number;
  readonly emotionTag: string | null;
  readonly createdAtMs: number;
  readonly status: string;
  readonly topic?: string;
  readonly title?: string;
  readonly tags?: readonly string[];
}

export type MemoryDigest = MemoryDigestView;
export type MemoryDirectoryEntry = MemoryDirectoryEntryView;
export type MemoryDetailItem = MemoryDetailItemView;
export type MemoryReadDetailsInput = MemoryReadDetailsInputView;
export type MemoryReadDetailsResult = MemoryReadDetailsResultView;

export interface MemoryProfileItem {
  readonly profileKey: string;
  readonly category: ProfileCategory;
  readonly valueText: string;
  readonly sourceEventId: string;
  readonly trustKind: MemoryTrustKind;
  readonly updatedAtMs: number;
  readonly status: string;
}

export type MatchedMemoryItem =
  | { readonly kind: 'fact'; readonly fact: Fact }
  | { readonly kind: 'episode'; readonly episode: MemoryEpisode };

export interface MemoryRecallInput {
  readonly query: string;
  readonly nowMs?: number;
  readonly maxFacts?: number;
  readonly maxEpisodes?: number;
  readonly recentEpisodeWindowMs?: number;
  readonly maxProfileItems?: number;
  readonly topicPrefix?: string;
  readonly maxDigests?: number;
}

export interface MemoryRecallResult {
  readonly profile: readonly MemoryProfileItem[];
  readonly recentEpisodes: readonly MemoryEpisode[];
  readonly matchedMemories: readonly MatchedMemoryItem[];
  readonly directory?: readonly MemoryDirectoryEntry[];
  readonly digests?: readonly MemoryDigest[];
  readonly retrievalMode?: MemoryRetrievalMode;
}

export type MemoryAppend =
  | {
      readonly kind: 'event';
      readonly eventId: string;
      readonly sourceKind: string;
      readonly sourceActorId: string | null;
      readonly sourceRef: Record<string, unknown>;
      readonly payload: unknown;
      readonly createdAtMs: number;
      readonly disposition: string;
    }
  | {
      readonly kind: 'turn';
      readonly turnId: string;
      readonly eventId: string;
      readonly role: 'user' | 'assistant';
      readonly content: string;
      readonly createdAtMs: number;
      readonly requestId: string | null;
      readonly turnKind?: TurnKind;
    }
  | {
      readonly kind: 'fact';
      readonly factId: string;
      readonly content: string;
      readonly sourceEventId: string;
      readonly sourceActorId: string;
      readonly createdAtMs: number;
      readonly trustKind: MemoryTrustKind;
      readonly gameId?: string | null;
      readonly topic?: string;
      readonly title?: string;
      readonly tags?: readonly string[];
    }
  | {
      readonly kind: 'episode';
      readonly episodeId: string;
      readonly summary: string;
      readonly gameId?: string | null;
      readonly worldLabel?: string | null;
      readonly sessionId: string;
      readonly sourceEventIds: readonly string[];
      readonly salienceCount: number;
      readonly emotionTag?: string | null;
      readonly createdAtMs: number;
      readonly topic?: string;
      readonly title?: string;
      readonly tags?: readonly string[];
    }
  | {
      readonly kind: 'profile_upsert';
      readonly profileKey: string;
      readonly category: ProfileCategory;
      readonly valueText: string;
      readonly sourceEventId: string;
      readonly trustKind: MemoryTrustKind;
      readonly updatedAtMs: number;
    };

const APPEND_KEYS: Readonly<Record<MemoryAppend['kind'], readonly string[]>> = {
  event: [
    'kind',
    'eventId',
    'sourceKind',
    'sourceActorId',
    'sourceRef',
    'payload',
    'createdAtMs',
    'disposition',
  ],
  turn: ['kind', 'turnId', 'eventId', 'role', 'content', 'createdAtMs', 'requestId', 'turnKind'],
  fact: [
    'kind',
    'factId',
    'content',
    'sourceEventId',
    'sourceActorId',
    'createdAtMs',
    'trustKind',
    'gameId',
    'topic',
    'title',
    'tags',
  ],
  episode: [
    'kind',
    'episodeId',
    'summary',
    'gameId',
    'worldLabel',
    'sessionId',
    'sourceEventIds',
    'salienceCount',
    'emotionTag',
    'createdAtMs',
    'topic',
    'title',
    'tags',
  ],
  profile_upsert: [
    'kind',
    'profileKey',
    'category',
    'valueText',
    'sourceEventId',
    'trustKind',
    'updatedAtMs',
  ],
};

const RECALL_KEYS: ReadonlySet<string> = new Set([
  'query',
  'nowMs',
  'maxFacts',
  'maxEpisodes',
  'recentEpisodeWindowMs',
  'maxProfileItems',
  'topicPrefix',
  'maxDigests',
]);

function assertPlainObject(value: unknown, where: string): void {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new WispError('INVALID_PARAMS', `${where} 必须是对象`);
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    throw new WispError('INVALID_PARAMS', `${where} 必须是纯对象`);
  }
}

function assertAllowedKeys(value: Record<string, unknown>, allowed: readonly string[], where: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw new WispError('INVALID_PARAMS', `${where} 不接受字段：${key}`, { field: key });
    }
  }
}

// ---------------------------------------------------------------------------
// worker 管理器
// ---------------------------------------------------------------------------

interface PendingCall {
  readonly resolve: (value: unknown) => void;
  readonly reject: (err: unknown) => void;
  readonly timer: NodeJS.Timeout | null;
}

export class MemoryStore {
  #worker: Worker | null = null;
  #info: WorkerInfo | null = null;
  #readyPromise: Promise<WorkerInfo> | null = null;
  #pending = new Map<string, PendingCall>();
  /**
   * 管理消息的同步确认等待表（`mgmtReply`）。
   *
   * 与 `#pending` 分开：那份表按 ownerId 索引、等的是 `opened` 握手；这份按
   * 一次性 `requestId` 索引、等的是 worker 线程**真的执行完**某个管理动作。
   * 目前只有 `closeOwner` 用它 —— 见 `closeOwner` 的注释。
   */
  #mgmtPending = new Map<string, PendingCall>();
  #faultedReason: string | null = null;
  #embedder: MemoryEmbedder | null = null;
  #ownsEmbedder = false;
  #activePorts = new Map<string, OwnerPort>();

  constructor(options?: MemoryStoreOptions) {
    if (options?.embedder !== undefined) {
      this.#embedder = options.embedder;
      this.#ownsEmbedder = false;
    } else if (
      options?.enableLocalEmbeddings === true &&
      typeof options.dataDir === 'string' &&
      options.dataDir.trim() !== '' &&
      process.env['WISP_MEMORY_DISABLE_EMBEDDINGS'] !== '1'
    ) {
      this.#embedder = new LocalOnnxEmbedder({
        dataDir: options.dataDir,
        ...(options.autoDownloadEmbeddings !== undefined
          ? { autoDownload: options.autoDownloadEmbeddings }
          : {}),
        ...(options.onLog !== undefined ? { onLog: options.onLog } : {}),
      });
      this.#ownsEmbedder = true;
    }
  }

  get embedder(): MemoryEmbedder | null {
    return this.#embedder;
  }

  get embeddingStatus(): MemoryEmbeddingStatusSnapshot {
    if (this.#embedder === null) {
      return {
        status: 'disabled',
        modelId: null,
        dimensions: null,
        lastError: null,
      };
    }
    return {
      status: this.#embedder.status,
      modelId: this.#embedder.modelId,
      dimensions: this.#embedder.dimensions,
      lastError: this.#embedder.lastError,
    };
  }

  /** 后台非阻塞预热本地向量引擎，就绪后自动为已打开 owner 补齐存量记忆向量。 */
  async warmupEmbeddings(): Promise<boolean> {
    const emb = this.#embedder;
    if (emb === null) return false;
    const ready = await emb.ensureReady();
    if (!ready) return false;
    for (const port of this.#activePorts.values()) {
      void port.backfillMissingEmbeddings(64).catch(() => undefined);
    }
    return true;
  }

  /** 内部使用：登记已打开的 owner 端口（供向量预热后自动补齐）。 */
  registerOpenPort(port: OwnerPort): void {
    this.#activePorts.set(port.ownerId, port);
    if (this.#embedder !== null && this.#embedder.status === 'ready') {
      void port.backfillMissingEmbeddings(64).catch(() => undefined);
    }
  }

  unregisterOpenPort(ownerId: string, port: OwnerPort): void {
    if (this.#activePorts.get(ownerId) === port) {
      this.#activePorts.delete(ownerId);
    }
  }

  static workerScriptUrl(): URL {
    // 编译路径用 ESM 相对 dist 模块定位，不依赖 cwd。
    return new URL('./worker.js', import.meta.url);
  }

  get info(): WorkerInfo | null {
    return this.#info;
  }

  get faulted(): string | null {
    return this.#faultedReason;
  }

  async start(): Promise<WorkerInfo> {
    if (this.#info !== null) return this.#info;
    if (this.#readyPromise !== null) return this.#readyPromise;

    this.#readyPromise = new Promise<WorkerInfo>((resolve, reject) => {
      const url = MemoryStore.workerScriptUrl();
      // fileURLToPath 对非法 file URL 本身会抛错；失败报告不能因此丢掉真实原因
      let workerPathText = url.href;
      try {
        workerPathText = fileURLToPath(url);
      } catch {
        /* 保持 href 作为证据 */
      }

      let worker: Worker;
      try {
        worker = new Worker(url);
      } catch (err: unknown) {
        reject(
          new WispError('MEMORY_WORKER_UNAVAILABLE', '无法创建 memory worker', {
            nodeVersion: process.version,
            workerPath: workerPathText,
            cause: err instanceof Error ? err.message : String(err),
          }),
        );
        return;
      }
      this.#worker = worker;

      let settled = false;
      const settleFailure = (message: string, extra: Record<string, unknown> = {}): void => {
        if (settled) return;
        settled = true;
        this.#faultedReason = message;
        reject(
          new WispError('MEMORY_WORKER_UNAVAILABLE', message, {
            nodeVersion: process.version,
            workerPath: workerPathText,
            ...extra,
          }),
        );
      };

      worker.on('message', (msg: unknown) => {
        if (typeof msg !== 'object' || msg === null) return;
        const m = msg as { type?: unknown };
        if (m.type === 'ready') {
          const info: WorkerInfo = {
            nodeVersion: String((msg as { nodeVersion?: unknown }).nodeVersion ?? ''),
            isMainThread: false,
            threadId: Number((msg as { threadId?: unknown }).threadId ?? -1),
            sqliteVersion: String((msg as { sqliteVersion?: unknown }).sqliteVersion ?? ''),
            probeRows: Number((msg as { probeRows?: unknown }).probeRows ?? 0),
            fts5Available: Boolean((msg as { fts5Available?: unknown }).fts5Available),
            workerPath: String((msg as { workerPath?: unknown }).workerPath ?? ''),
          };
          if (!(info.threadId > 0)) {
            settleFailure('worker 报告 threadId 非法');
            return;
          }
          this.#info = info;
          settled = true;
          resolve(info);
          return;
        }
        if (m.type === 'failed') {
          settleFailure(String((msg as { message?: unknown }).message ?? 'worker 启动失败'), {
            sqlite: (msg as { sqliteVersion?: unknown }).sqliteVersion,
          });
          return;
        }
        if (m.type === 'opened') {
          const ownerId = String((msg as { ownerId?: unknown }).ownerId ?? '');
          const pending = this.#pending.get(ownerId);
          if (pending !== undefined) {
            this.#pending.delete(ownerId);
            if (pending.timer !== null) clearTimeout(pending.timer);
            pending.resolve(undefined);
          }
          return;
        }
        if (m.type === 'mgmtReply') {
          // `closeOwner` 的同步确认。worker 是**真的**执行完 `conn.db.close()`
          // 之后才回这条消息（见 worker.ts 的 `closeOwner` 分支），所以收到它
          // 就意味着该 owner 的 SQLite 连接与 WAL/SHM 句柄已经释放。
          //
          // 为什么必须等到它：`purge` 要 `rename` / `rm` 整个 `entities/<id>`。
          // 只要 `DatabaseSync` 还开着，Windows 上就是 `EBUSY`/`EPERM`，
          // 而 Node 的 fire-and-forget `postMessage` 不提供任何"已关闭"承诺。
          const requestId = String((msg as { requestId?: unknown }).requestId ?? '');
          const pending = this.#mgmtPending.get(requestId);
          if (pending !== undefined) {
            this.#mgmtPending.delete(requestId);
            if (pending.timer !== null) clearTimeout(pending.timer);
            pending.resolve((msg as { result?: unknown }).result);
          }
          return;
        }
      });

      worker.on('error', (err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        this.#faultedReason = `worker error: ${message}`;
        this.#failAllPending('MEMORY_WORKER_UNAVAILABLE', this.#faultedReason);
        settleFailure(`memory worker 出错：${message}`);
      });

      worker.on('exit', (code: number) => {
        if (this.#info === null) {
          settleFailure(`memory worker 提前退出，exit=${code}`);
          return;
        }
        this.#faultedReason = `memory worker 退出，exit=${code}`;
        this.#failAllPending('MEMORY_WORKER_UNAVAILABLE', this.#faultedReason);
      });
    });

    return this.#readyPromise;
  }

  #failAllPending(code: string, message: string): void {
    const entries = [...this.#pending.entries()];
    this.#pending.clear();
    for (const [key, pending] of entries) {
      if (pending.timer !== null) clearTimeout(pending.timer);
      pending.reject(new WispError(code, message, { key }));
    }
    const mgmtEntries = [...this.#mgmtPending.entries()];
    this.#mgmtPending.clear();
    for (const [requestId, pending] of mgmtEntries) {
      if (pending.timer !== null) clearTimeout(pending.timer);
      pending.reject(new WispError(code, message, { requestId }));
    }
  }

  /**
   * 打开一个 owner 连接。**只有 MemoryProvisioner 调用**。
   * ownerId 必须是内核校验过的 UUID，dbPath 必须是已计算的绝对路径。
   */
  async openOwner(ownerId: string, dbPath: string, timeoutMs = 15_000): Promise<OwnerPort> {
    if (this.#worker === null) {
      throw new WispError('MEMORY_WORKER_UNAVAILABLE', 'worker 尚未启动');
    }
    if (this.#faultedReason !== null) {
      throw new WispError('MEMORY_WORKER_UNAVAILABLE', this.#faultedReason);
    }

    await mkdir(dirname(dbPath), { recursive: true });

    const channel = new MessageChannel();
    const opened = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new WispError('MEMORY_WORKER_UNAVAILABLE', 'owner 打开超时'));
      }, timeoutMs);
      timer.unref?.();
      channel.port1.once('message', (msg: unknown) => {
        clearTimeout(timer);
        const type = (msg as { type?: unknown }).type;
        if (type === 'opened') {
          resolve();
          return;
        }
        if (type === 'openFailed') {
          reject(
            new WispError(
              String((msg as { code?: unknown }).code ?? 'MEMORY_WORKER_UNAVAILABLE'),
              String((msg as { message?: unknown }).message ?? 'owner 打开失败'),
            ),
          );
          return;
        }
        reject(new WispError('MEMORY_WORKER_UNAVAILABLE', 'owner 握手响应非法'));
      });
      channel.port1.start();
    });
    opened.catch(() => undefined);

    this.#worker.postMessage({ type: 'openOwner', ownerId, dbPath, port: channel.port2 }, [
      channel.port2,
    ]);

    try {
      await opened;
    } catch (err: unknown) {
      channel.port1.close();
      throw err;
    }

    const port = new OwnerPort(ownerId, channel.port1, this);
    this.registerOpenPort(port);
    return port;
  }

  /** 管理读：直接从 worker 拉 owner 的库内状态（不经过句柄，也不给 Actor 用）。 */
  async inspectOwner(ownerId: string): Promise<MemoryOwnerInspection> {
    if (this.#worker === null || this.faulted !== null) {
      throw new WispError(
        'MEMORY_WORKER_UNAVAILABLE',
        this.faulted ?? 'memory worker 尚未启动或已关闭',
      );
    }
    // 管理读：直接从 worker 拉 owner 的库内状态（不经过句柄）
    const channel = new MessageChannel();
    const result = new Promise<MemoryOwnerInspection>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new WispError('MEMORY_WORKER_UNAVAILABLE', 'owner 探针超时'));
      }, 15_000);
      timer.unref?.();
      channel.port1.once('message', (msg: unknown) => {
        clearTimeout(timer);
        const m = msg as { type?: unknown; ok?: unknown };
        if (m.type !== 'probeResult') {
          reject(new WispError('MEMORY_WORKER_UNAVAILABLE', 'owner 探针响应非法'));
          return;
        }
        if (m.ok !== true) {
          reject(
            new WispError(
              String((msg as { code?: unknown }).code ?? 'MEMORY_WORKER_UNAVAILABLE'),
              String((msg as { message?: unknown }).message ?? 'owner 探针失败'),
            ),
          );
          return;
        }
        const info = msg as Record<string, unknown>;
        resolve({
          ownerId: String(info['ownerId'] ?? ''),
          threadId: Number(info['threadId'] ?? -1),
          dbPath: String(info['dbPath'] ?? ''),
          userVersion: Number(info['userVersion'] ?? -1),
          ownerInDb: String(info['ownerInDb'] ?? ''),
          ...(typeof info['fts5Enabled'] === 'boolean' ? { fts5Enabled: info['fts5Enabled'] } : {}),
          ...(typeof info['ftsCount'] === 'number' ? { ftsCount: info['ftsCount'] } : {}),
          ...(typeof info['embeddingsCount'] === 'number'
            ? { embeddingsCount: info['embeddingsCount'] }
            : {}),
          counts: (info['counts'] as Record<string, number>) ?? {},
        });
      });
      channel.port1.start();
    });

    this.#worker.postMessage({ type: 'probeOwner', ownerId, port: channel.port2 }, [
      channel.port2,
    ]);
    try {
      return await result;
    } finally {
      channel.port1.close();
    }
  }

  /**
   * 关闭一个 owner 连接，并**等到 worker 真的关完**才返回。
   *
   * 早先是 fire-and-forget：`postMessage` 一发就 `return`，于是在返回之后的一段时间里
   * worker 线程里的 `DatabaseSync` 与 WAL/SHM 句柄仍然开着。单看"关句柄"本身没问题，
   * 但只要调用方紧接着去 `rename` 或 `rm` 整个 `entities/<id>` 目录，Windows 上就会
   * 直接命中 `EBUSY` / `EPERM` —— `memory.db` 与 `memory.db-wal` 正是被这个连接占用的。
   *
   * worker 侧早已实现带 `requestId` 的同步确认（`closeOwner` 分支执行完
   * `conn.db.close()` 才回 `mgmtReply`），这里把主线程那段接线补上。
   *
   * **超时不抛错**：关闭语义是"尽力释放"，超时说明 worker 卡住或已退出，此时
   * 继续阻塞调用方只会让「彻底删除」永远返回不了。超时后仍按已发出关闭处理并
   * 让调用方继续（`purge` 的 `rename` 若因此失败会走它自己的可读错误分支）。
   * worker 已退出（`#worker === null`）时同样直接返回：进程都没了，句柄自然也释放了。
   *
   * @param ownerId 已由 EntityManager 校验为 UUID 的 owner 标识
   * @param timeoutMs 等待 ACK 的上限
   */
  async closeOwner(ownerId: string, timeoutMs = 5_000): Promise<void> {
    const worker = this.#worker;
    if (worker === null) return;

    const requestId = randomUUID();
    const acked = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        // 超时视为已释放：不 reject（见上面「超时不抛错」的理由），
        // 但必须把表项摘干净，避免每个 owner 泄漏一个闭包。
        this.#mgmtPending.delete(requestId);
        resolve();
      }, timeoutMs);
      timer.unref?.();
      this.#mgmtPending.set(requestId, {
        resolve: () => resolve(),
        reject: (err: unknown) => {
          if (err instanceof WispError && err.code === 'MEMORY_WORKER_UNAVAILABLE') {
            // worker 已经没了：句柄随进程一起消失，等同释放完成。
            resolve();
            return;
          }
          reject(err);
        },
        timer,
      });
    });

    try {
      worker.postMessage({ type: 'closeOwner', ownerId, requestId });
    } catch {
      // worker 已退出或通道已断：句柄随线程消失，按已关闭处理
      const pending = this.#mgmtPending.get(requestId);
      if (pending !== undefined) {
        this.#mgmtPending.delete(requestId);
        if (pending.timer !== null) clearTimeout(pending.timer);
      }
      return;
    }
    await acked;
  }

  async stop(): Promise<void> {
    this.#activePorts.clear();
    if (this.#ownsEmbedder && this.#embedder !== null) {
      await this.#embedder.dispose().catch(() => undefined);
    }
    const worker = this.#worker;
    if (worker === null) return;
    this.#worker = null;
    this.#failAllPending('MEMORY_WORKER_UNAVAILABLE', 'memory worker 已关闭');
    try {
      worker.postMessage({ type: 'shutdown' });
    } catch {
      /* worker 已退出 */
    }
    await worker.terminate().catch(() => undefined);
  }
}

/**
 * owner 连接端口（只在 MemoryProvisioner 内部使用）。
 */
export class OwnerPort {
  readonly ownerId: string;
  readonly #port: MessagePort;
  readonly #store: MemoryStore;
  #closed = false;
  readonly #pending = new Map<string, PendingCall>();
  readonly #bgEmbedTasks = new Set<Promise<void>>();
  #backfillInFlight: Promise<number> | null = null;

  constructor(ownerId: string, port: MessagePort, store: MemoryStore) {
    this.ownerId = ownerId;
    this.#port = port;
    this.#store = store;

    port.on('message', (msg: unknown) => {
      if (typeof msg !== 'object' || msg === null) return;
      const m = msg as { requestId?: unknown; ok?: unknown };
      if (typeof m.requestId !== 'string') return;
      const pending = this.#pending.get(m.requestId);
      if (pending === undefined) return;
      this.#pending.delete(m.requestId);
      if (pending.timer !== null) clearTimeout(pending.timer);
      if (m.ok === true) {
        pending.resolve((msg as { result?: unknown }).result);
      } else {
        pending.reject(
          new WispError(
            String((msg as { code?: unknown }).code ?? 'MEMORY_WORKER_UNAVAILABLE'),
            String((msg as { message?: unknown }).message ?? 'memory 操作失败'),
          ),
        );
      }
    });
    port.on('close', () => this.#revokeAll());
    port.start();
  }

  #revokeAll(): void {
    this.#closed = true;
    for (const [, pending] of this.#pending) {
      if (pending.timer !== null) clearTimeout(pending.timer);
      pending.reject(
        new WispError('MEMORY_HANDLE_REVOKED', 'owner 连接已撤销'),
      );
    }
    this.#pending.clear();
  }

  /** 调用 worker；操作消息只含 requestId / method / args。 */
  call(method: string, args: Record<string, unknown>, timeoutMs = 15_000): Promise<unknown> {
    if (this.#closed) {
      return Promise.reject(new WispError('MEMORY_HANDLE_REVOKED', 'owner 连接已撤销'));
    }
    if (this.#store.faulted !== null) {
      return Promise.reject(
        new WispError('MEMORY_WORKER_UNAVAILABLE', this.#store.faulted),
      );
    }
    const requestId = randomUUID();
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(requestId);
        reject(new WispError('MEMORY_WORKER_UNAVAILABLE', `memory 操作超时：${method}`));
      }, timeoutMs);
      timer.unref?.();
      this.#pending.set(requestId, { resolve, reject, timer });
      this.#port.postMessage({ requestId, method, args });
    });
  }

  getEmbedder(): MemoryEmbedder | null {
    return this.#store.embedder;
  }

  scheduleItemEmbedding(
    itemKind: 'fact' | 'episode' | 'digest',
    itemId: string,
    text: string,
  ): void {
    const emb = this.#store.embedder;
    if (this.#closed || emb === null || emb.status !== 'ready') return;
    const trimmed = text.trim();
    if (trimmed === '') return;
    const task = (async () => {
      try {
        const vec = await emb.embed(trimmed, 'passage');
        if (vec === null || this.#closed) return;
        await this.call('storeEmbedding', {
          itemKind,
          itemId,
          modelId: emb.modelId,
          dims: vec.length,
          vectorBytes: encodeFloat32Vector(vec),
          updatedAtMs: Date.now(),
        });
      } catch {
        /* 向量补建失败绝不影响主路径 */
      }
    })();
    this.#bgEmbedTasks.add(task);
    void task.finally(() => {
      this.#bgEmbedTasks.delete(task);
    });
  }

  async flushEmbeddings(): Promise<void> {
    if (this.#backfillInFlight !== null) {
      await this.#backfillInFlight.catch(() => 0);
    }
    while (this.#bgEmbedTasks.size > 0) {
      await Promise.all([...this.#bgEmbedTasks]);
    }
  }

  async backfillMissingEmbeddings(limit = 64): Promise<number> {
    const emb = this.#store.embedder;
    if (this.#closed || emb === null || emb.status !== 'ready') return 0;
    if (this.#backfillInFlight !== null) return await this.#backfillInFlight;
    const task = (async () => {
      let stored = 0;
      try {
        const res = (await this.call('listMissingEmbeddings', {
          modelId: emb.modelId,
          limit: Math.max(1, Math.min(200, Math.trunc(limit))),
        })) as {
          items?: ReadonlyArray<{
            readonly itemKind: 'fact' | 'episode' | 'digest';
            readonly itemId: string;
            readonly text: string;
          }>;
        };
        const items = Array.isArray(res.items) ? res.items : [];
        for (const it of items) {
          if (this.#closed || emb.status !== 'ready') break;
          const vec = await emb.embed(it.text, 'passage');
          if (vec === null || this.#closed) continue;
          const r = (await this.call('storeEmbedding', {
            itemKind: it.itemKind,
            itemId: it.itemId,
            modelId: emb.modelId,
            dims: vec.length,
            vectorBytes: encodeFloat32Vector(vec),
            updatedAtMs: Date.now(),
          })) as { stored?: boolean };
          if (r?.stored === true) stored += 1;
        }
      } catch {
        /* 后台回填 fail-open */
      }
      return stored;
    })();
    this.#backfillInFlight = task;
    try {
      return await task;
    } finally {
      if (this.#backfillInFlight === task) this.#backfillInFlight = null;
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#store.unregisterOpenPort(this.ownerId, this);
    try {
      this.#port.close();
    } catch {
      /* 已关闭 */
    }
    void this.#store.closeOwner(this.ownerId);
  }
}

// ---------------------------------------------------------------------------
// 能力句柄
// ---------------------------------------------------------------------------

/**
 * 交给 Actor 的能力句柄。
 *
 * 四个方法都**不接受** entityId / path / namespace，也不接受多余位置参数。
 * `#port` 是真正的 JS 私有字段：外部拿不到，也无法用 `as any` 换掉。
 */
export class MemoryHandle {
  readonly #port: OwnerPort;
  readonly #ownerId: string;

  /**
   * 构造函数不导出：只有 `MemoryProvisioner.issueHandle` 能造句柄，
   * 因此不存在「传一个 entityId 就换 owner」的构造路径。
   */
  private constructor(port: OwnerPort) {
    this.#port = port;
    this.#ownerId = port.ownerId;
  }

  /** 只读的 owner 标识，供日志与断言；**不是**入参路由键。 */
  static issueFor(port: OwnerPort): MemoryHandle {
    return new MemoryHandle(port);
  }

  get ownerBadge(): string {
    return this.#ownerId;
  }

  async append(entry: MemoryAppend): Promise<void> {
    if (arguments.length !== 1) {
      throw new WispError('INVALID_PARAMS', 'append 只接受 1 个参数');
    }
    assertPlainObject(entry, 'append 参数');
    const candidate = entry as unknown as Record<string, unknown>;
    const kind = candidate['kind'];
    if (
      kind !== 'event' &&
      kind !== 'turn' &&
      kind !== 'fact' &&
      kind !== 'episode' &&
      kind !== 'profile_upsert'
    ) {
      throw new WispError('INVALID_PARAMS', 'append.kind 非法');
    }
    const allowed = APPEND_KEYS[kind];
    for (const key of Object.keys(entry)) {
      if (!allowed.includes(key)) {
        // ownerId / entityId / namespace / path / importance / confidence 等一律在此被拒
        throw new WispError('INVALID_PARAMS', `append 不接受字段：${key}`, { field: key });
      }
    }

    if (kind === 'event') {
      const e = entry as Extract<MemoryAppend, { kind: 'event' }>;
      await this.#port.call('appendEvent', {
        eventId: e.eventId,
        sourceKind: e.sourceKind,
        sourceActorId: e.sourceActorId,
        sourceRef: e.sourceRef,
        payload: e.payload,
        createdAtMs: e.createdAtMs,
        disposition: e.disposition,
      });
      return;
    }
    if (kind === 'turn') {
      const t = entry as Extract<MemoryAppend, { kind: 'turn' }>;
      if (t.turnKind !== undefined && !VALID_TURN_KINDS.has(t.turnKind)) {
        throw new WispError('INVALID_PARAMS', `append.turnKind 非法：${String(t.turnKind)}`);
      }
      await this.#port.call('appendTurn', {
        turnId: t.turnId,
        eventId: t.eventId,
        role: t.role,
        content: t.content,
        createdAtMs: t.createdAtMs,
        requestId: t.requestId,
        turnKind: t.turnKind ?? 'chat',
      });
      return;
    }
    if (kind === 'fact') {
      const f = entry as Extract<MemoryAppend, { kind: 'fact' }>;
      await this.#port.call('appendFact', {
        factId: f.factId,
        content: f.content,
        sourceEventId: f.sourceEventId,
        sourceActorId: f.sourceActorId,
        createdAtMs: f.createdAtMs,
        trustKind: f.trustKind,
        ...(f.gameId === undefined ? {} : { gameId: f.gameId }),
        ...(f.topic === undefined ? {} : { topic: f.topic }),
        ...(f.title === undefined ? {} : { title: f.title }),
        ...(f.tags === undefined ? {} : { tags: [...f.tags] }),
      });
      const embedText = [
        f.content,
        ...(typeof f.topic === 'string' && f.topic !== '' && f.topic !== 'general' ? [f.topic] : []),
        ...(Array.isArray(f.tags) && f.tags.length > 0 ? [f.tags.join(' ')] : []),
      ].join(' ');
      this.#port.scheduleItemEmbedding('fact', f.factId, embedText);
      return;
    }
    if (kind === 'episode') {
      const ep = entry as Extract<MemoryAppend, { kind: 'episode' }>;
      if (typeof ep.summary !== 'string' || ep.summary.trim() === '') {
        throw new WispError('INVALID_PARAMS', 'append.summary 必须是非空字符串');
      }
      if (typeof ep.sessionId !== 'string' || ep.sessionId.trim() === '') {
        throw new WispError('INVALID_PARAMS', 'append.sessionId 必须是非空字符串');
      }
      if (!Array.isArray(ep.sourceEventIds) || ep.sourceEventIds.length === 0) {
        throw new WispError('INVALID_PARAMS', 'append.sourceEventIds 必须是非空数组');
      }
      if (
        typeof ep.salienceCount !== 'number' ||
        !Number.isInteger(ep.salienceCount) ||
        ep.salienceCount < 0
      ) {
        throw new WispError('INVALID_PARAMS', 'append.salienceCount 必须是非负整数');
      }
      const res = (await this.#port.call('appendEpisode', {
        episodeId: ep.episodeId,
        summary: ep.summary,
        sessionId: ep.sessionId,
        sourceEventIds: ep.sourceEventIds,
        salienceCount: ep.salienceCount,
        createdAtMs: ep.createdAtMs,
        ...(ep.gameId === undefined ? {} : { gameId: ep.gameId }),
        ...(ep.worldLabel === undefined ? {} : { worldLabel: ep.worldLabel }),
        ...(ep.emotionTag === undefined ? {} : { emotionTag: ep.emotionTag }),
        ...(ep.topic === undefined ? {} : { topic: ep.topic }),
        ...(ep.title === undefined ? {} : { title: ep.title }),
        ...(ep.tags === undefined ? {} : { tags: [...ep.tags] }),
      })) as { inserted?: boolean };
      if (res?.inserted !== false) {
        const embedText = [
          ep.summary,
          ...(typeof ep.emotionTag === 'string' && ep.emotionTag !== '' ? [ep.emotionTag] : []),
          ...(typeof ep.topic === 'string' && ep.topic !== '' && ep.topic !== 'story' ? [ep.topic] : []),
          ...(Array.isArray(ep.tags) && ep.tags.length > 0 ? [ep.tags.join(' ')] : []),
        ].join(' ');
        this.#port.scheduleItemEmbedding('episode', ep.episodeId, embedText);
      }
      return;
    }
    const p = entry as Extract<MemoryAppend, { kind: 'profile_upsert' }>;
    if (!PROFILE_KEY_PATTERN.test(p.profileKey)) {
      throw new WispError('INVALID_PARAMS', `append.profileKey 非法：${String(p.profileKey)}`);
    }
    if (!VALID_PROFILE_CATEGORIES.has(p.category)) {
      throw new WispError('INVALID_PARAMS', `append.category 非法：${String(p.category)}`);
    }
    await this.#port.call('upsertProfile', {
      profileKey: p.profileKey,
      category: p.category,
      valueText: p.valueText,
      sourceEventId: p.sourceEventId,
      trustKind: p.trustKind,
      updatedAtMs: p.updatedAtMs,
    });
  }

  async recall(input: MemoryRecallInput): Promise<MemoryRecallResult> {
    if (arguments.length !== 1) {
      throw new WispError('INVALID_PARAMS', 'recall 只接受 1 个参数');
    }
    assertPlainObject(input, 'recall 参数');
    for (const key of Object.keys(input)) {
      if (!RECALL_KEYS.has(key)) {
        throw new WispError('INVALID_PARAMS', `recall 不接受字段：${key}`, { field: key });
      }
    }
    const rec = input as unknown as Record<string, unknown>;
    if (typeof rec['query'] !== 'string') {
      throw new WispError('INVALID_PARAMS', 'recall.query 必须是字符串');
    }
    if ([...(rec['query'] as string)].length > 1024) {
      throw new WispError('INVALID_PARAMS', 'recall.query 超过 1024 code points');
    }
    const args: Record<string, unknown> = { query: rec['query'] };
    for (const optKey of [
      'nowMs',
      'maxFacts',
      'maxEpisodes',
      'recentEpisodeWindowMs',
      'maxProfileItems',
      'maxDigests',
    ] as const) {
      const val = rec[optKey];
      if (val === undefined) continue;
      if (typeof val !== 'number' || !Number.isInteger(val) || val < 0) {
        throw new WispError('INVALID_PARAMS', `recall.${optKey} 必须是非负整数`);
      }
      args[optKey] = val;
    }
    if (rec['topicPrefix'] !== undefined) {
      if (typeof rec['topicPrefix'] !== 'string') {
        throw new WispError('INVALID_PARAMS', 'recall.topicPrefix 必须是字符串');
      }
      args['topicPrefix'] = rec['topicPrefix'];
    }

    const emb = this.#port.getEmbedder();
    const queryStr = (rec['query'] as string).trim();
    if (emb !== null && emb.status === 'ready' && queryStr !== '') {
      const qVec = await emb.embed(queryStr, 'query');
      if (qVec !== null) {
        args['queryVectorBytes'] = encodeFloat32Vector(qVec);
        args['embeddingModelId'] = emb.modelId;
        args['embeddingDims'] = qVec.length;
      }
    }

    const raw = (await this.#port.call('recall', args)) as MemoryRecallResult;
    const directory = Array.isArray(raw.directory)
      ? Object.freeze(
          raw.directory.map((d) =>
            Object.freeze({
              ...d,
              sampleTitles: Object.freeze([...d.sampleTitles]),
            }),
          ),
        )
      : Object.freeze([]);
    const digests = Array.isArray(raw.digests)
      ? Object.freeze(raw.digests.map((d) => Object.freeze({ ...d })))
      : Object.freeze([]);
    return Object.freeze({
      profile: Object.freeze(raw.profile.map((p) => Object.freeze({ ...p }))),
      recentEpisodes: Object.freeze(
        raw.recentEpisodes.map((e) =>
          Object.freeze({
            ...e,
            sourceEventIds: Object.freeze([...e.sourceEventIds]),
            ...(e.tags !== undefined ? { tags: Object.freeze([...e.tags]) } : {}),
          }),
        ),
      ),
      matchedMemories: Object.freeze(
        raw.matchedMemories.map((m) =>
          m.kind === 'fact'
            ? Object.freeze({
                kind: 'fact' as const,
                fact: Object.freeze({
                  ...m.fact,
                  ...(m.fact.tags !== undefined ? { tags: Object.freeze([...m.fact.tags]) } : {}),
                }),
              })
            : Object.freeze({
                kind: 'episode' as const,
                episode: Object.freeze({
                  ...m.episode,
                  sourceEventIds: Object.freeze([...m.episode.sourceEventIds]),
                  ...(m.episode.tags !== undefined
                    ? { tags: Object.freeze([...m.episode.tags]) }
                    : {}),
                }),
              }),
        ),
      ),
      directory,
      digests,
      ...(raw.retrievalMode !== undefined ? { retrievalMode: raw.retrievalMode } : {}),
    });
  }

  /** L0 主题目录概览（不接受任何路由参数）。 */
  async listDirectory(): Promise<readonly MemoryDirectoryEntry[]> {
    if (arguments.length !== 0) {
      throw new WispError('INVALID_PARAMS', 'listDirectory 不接受参数');
    }
    const res = (await this.#port.call('listDirectory', {})) as {
      directory?: readonly MemoryDirectoryEntry[];
    };
    const items = Array.isArray(res.directory) ? res.directory : [];
    return Object.freeze(
      items.map((d) =>
        Object.freeze({
          ...d,
          sampleTitles: Object.freeze([...d.sampleTitles]),
        }),
      ),
    );
  }

  /** L2 精确展开：按 ID 批量读取完整正文及可选来源对话/事件摘录。 */
  async readDetails(input: MemoryReadDetailsInput): Promise<MemoryReadDetailsResult> {
    if (arguments.length !== 1) {
      throw new WispError('INVALID_PARAMS', 'readDetails 只接受 1 个参数');
    }
    assertPlainObject(input, 'readDetails 参数');
    assertAllowedKeys(
      input as unknown as Record<string, unknown>,
      ['ids', 'includeSourceEvents'],
      'readDetails',
    );
    if (!Array.isArray(input.ids) || input.ids.length === 0 || input.ids.length > 16) {
      throw new WispError('INVALID_PARAMS', 'readDetails.ids 必须是 1–16 项非空数组');
    }
    const ids: string[] = [];
    for (const id of input.ids) {
      if (typeof id !== 'string' || id.trim() === '') {
        throw new WispError('INVALID_PARAMS', 'readDetails.ids 含非法项');
      }
      ids.push(id.trim());
    }
    if (
      input.includeSourceEvents !== undefined &&
      typeof input.includeSourceEvents !== 'boolean'
    ) {
      throw new WispError('INVALID_PARAMS', 'readDetails.includeSourceEvents 必须是布尔值');
    }
    const res = (await this.#port.call('readDetails', {
      ids,
      ...(input.includeSourceEvents !== undefined
        ? { includeSourceEvents: input.includeSourceEvents }
        : {}),
    })) as MemoryReadDetailsResult;
    return Object.freeze({
      items: Object.freeze(
        (Array.isArray(res.items) ? res.items : []).map((it) => Object.freeze({ ...it })),
      ),
      missingIds: Object.freeze(Array.isArray(res.missingIds) ? [...res.missingIds] : []),
    });
  }

  /** 写入/更新一条高层主题或周期摘要（并异步生成向量）。 */
  async upsertDigest(input: {
    readonly digestId: string;
    readonly topic: string;
    readonly title: string;
    readonly summary: string;
    readonly kind: MemoryDigestKind;
    readonly itemCount?: number;
    readonly sourceIds?: readonly string[];
    readonly nowMs?: number;
  }): Promise<MemoryDigest> {
    if (arguments.length !== 1) {
      throw new WispError('INVALID_PARAMS', 'upsertDigest 只接受 1 个参数');
    }
    assertPlainObject(input, 'upsertDigest 参数');
    assertAllowedKeys(
      input as unknown as Record<string, unknown>,
      ['digestId', 'topic', 'title', 'summary', 'kind', 'itemCount', 'sourceIds', 'nowMs'],
      'upsertDigest',
    );
    const nowMs =
      typeof input.nowMs === 'number' && Number.isInteger(input.nowMs) && input.nowMs >= 0
        ? input.nowMs
        : Date.now();
    const res = (await this.#port.call('upsertDigest', {
      digestId: input.digestId,
      topic: input.topic,
      title: input.title,
      summary: input.summary,
      kind: input.kind,
      nowMs,
      ...(input.itemCount !== undefined ? { itemCount: input.itemCount } : {}),
      ...(input.sourceIds !== undefined ? { sourceIds: [...input.sourceIds] } : {}),
    })) as { digest: MemoryDigest };
    this.#port.scheduleItemEmbedding(
      'digest',
      res.digest.digestId,
      `${res.digest.topic} ${res.digest.title} ${res.digest.summary}`,
    );
    return Object.freeze({ ...res.digest });
  }

  /** 主动补齐当前实体尚未生成向量的记忆条目（同时等待在途异步向量落库）。 */
  async syncEmbeddings(limit = 64): Promise<number> {
    if (arguments.length > 1) {
      throw new WispError('INVALID_PARAMS', 'syncEmbeddings 最多接受 1 个参数');
    }
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 200) {
      throw new WispError('INVALID_PARAMS', 'syncEmbeddings.limit 必须是 1–200 的整数');
    }
    await this.#port.flushEmbeddings();
    return await this.#port.backfillMissingEmbeddings(limit);
  }

  async search(input: { readonly query: string; readonly limit?: number }): Promise<readonly Fact[]> {
    if (arguments.length !== 1) {
      throw new WispError('INVALID_PARAMS', 'search 只接受 1 个参数');
    }
    if (typeof input !== 'object' || input === null || Array.isArray(input)) {
      throw new WispError('INVALID_PARAMS', 'search 参数必须是对象');
    }
    for (const key of Object.keys(input)) {
      if (key !== 'query' && key !== 'limit') {
        throw new WispError('INVALID_PARAMS', `search 不接受字段：${key}`, { field: key });
      }
    }
    const query = (input as { query?: unknown }).query;
    if (typeof query !== 'string') {
      throw new WispError('INVALID_PARAMS', 'search.query 必须是字符串');
    }
    if ([...query].length > 512) {
      throw new WispError('INVALID_PARAMS', 'search.query 超过 512 code points');
    }
    const rawLimit = (input as { limit?: unknown }).limit;
    const args: Record<string, unknown> = { query };
    if (rawLimit !== undefined) {
      if (typeof rawLimit !== 'number' || !Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > 100) {
        throw new WispError('INVALID_PARAMS', 'search.limit 必须是 1–100 的整数');
      }
      args['limit'] = rawLimit;
    }
    const rows = (await this.#port.call('search', args)) as readonly Fact[];
    return Object.freeze(
      rows.map((r) => Object.freeze({ ...r })) as readonly Fact[],
    );
  }

  async readRecent(
    limit: number,
    options?: ReadRecentOptions,
  ): Promise<readonly MemoryTurn[]> {
    if (arguments.length < 1 || arguments.length > 2) {
      throw new WispError('INVALID_PARAMS', 'readRecent 只接受 1 或 2 个参数');
    }
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new WispError('INVALID_PARAMS', 'readRecent.limit 必须是 1–100 的整数');
    }
    const args: Record<string, unknown> = { limit };
    if (options !== undefined) {
      if (typeof options !== 'object' || options === null || Array.isArray(options)) {
        throw new WispError('INVALID_PARAMS', 'readRecent.options 必须是对象');
      }
      const proto = Object.getPrototypeOf(options);
      if (proto !== Object.prototype && proto !== null) {
        throw new WispError('INVALID_PARAMS', 'readRecent.options 必须是纯对象');
      }
      for (const key of Object.keys(options)) {
        if (key !== 'kinds') {
          throw new WispError('INVALID_PARAMS', `readRecent 不接受字段：${key}`, { field: key });
        }
      }
      const rawKinds = (options as { kinds?: unknown }).kinds;
      if (rawKinds !== undefined) {
        if (!Array.isArray(rawKinds) || rawKinds.length === 0) {
          throw new WispError('INVALID_PARAMS', 'readRecent.options.kinds 必须是非空数组');
        }
        const unique: TurnKind[] = [];
        for (const k of rawKinds) {
          if (typeof k !== 'string' || !VALID_TURN_KINDS.has(k)) {
            throw new WispError('INVALID_PARAMS', `readRecent.options.kinds 含非法值：${String(k)}`);
          }
          if (!unique.includes(k as TurnKind)) unique.push(k as TurnKind);
        }
        args['kinds'] = unique;
      }
    }
    const rows = (await this.#port.call('readRecent', args)) as readonly MemoryTurn[];
    return Object.freeze(
      rows.map((r) => Object.freeze({ ...r })) as readonly MemoryTurn[],
    );
  }

  async retract(factId: string): Promise<void> {
    if (arguments.length !== 1) {
      throw new WispError('INVALID_PARAMS', 'retract 只接受 1 个参数');
    }
    if (typeof factId !== 'string' || factId === '') {
      throw new WispError('INVALID_PARAMS', 'retract.factId 必须是非空字符串');
    }
    await this.#port.call('retract', { factId });
  }

  /**
   * 撤回一条记忆（`facts` / `episodes` / `profile_kv`）。
   *
   * 与 `retract(factId)` 的区别：那个只覆盖 `facts`，且是早期签名。
   * 这个方法支持三张表，并**保留旧签名的语义**（`kind` 缺省为 `fact`）。
   *
   * 撤回是**软删除**（`status = 'retracted'`）：行还在，但后续召回不再命中。
   * 之所以不做物理删除：记忆与 `events(event_id)` 有外键溯源链，
   * 物理删会留下悬空引用。
   */
  async retractItem(input: {
    readonly kind: 'fact' | 'episode' | 'profile';
    readonly id: string;
  }): Promise<boolean> {
    if (input === null || typeof input !== 'object') {
      throw new WispError('INVALID_PARAMS', 'retractItem 需要 { kind, id }');
    }
    const kind = input.kind;
    if (kind !== 'fact' && kind !== 'episode' && kind !== 'profile') {
      throw new WispError('INVALID_PARAMS', 'retractItem.kind 必须是 fact / episode / profile');
    }
    if (typeof input.id !== 'string' || input.id === '') {
      throw new WispError('INVALID_PARAMS', 'retractItem.id 必须是非空字符串');
    }
    const args =
      kind === 'fact'
        ? { kind, factId: input.id }
        : kind === 'episode'
          ? { kind, episodeId: input.id }
          : { kind, profileKey: input.id };
    const result = (await this.#port.call('retract', args)) as { retracted?: unknown };
    return result.retracted === true;
  }

  /** 长期画像（`profile_kv`），按更新时间倒序，只含有效行。 */
  async listProfile(limit?: number): Promise<readonly MemoryProfileEntry[]> {
    const args = limit === undefined ? {} : { limit };
    const res = (await this.#port.call('listProfile', args)) as { profile?: unknown };
    return freezeList<MemoryProfileEntry>(res.profile);
  }

  /** 共同经历（`episodes`），按创建时间倒序，只含有效行。 */
  async listEpisodes(limit?: number): Promise<readonly MemoryEpisodeEntry[]> {
    const args = limit === undefined ? {} : { limit };
    const res = (await this.#port.call('listEpisodes', args)) as { episodes?: unknown };
    return freezeList<MemoryEpisodeEntry>(res.episodes);
  }

  /** 事实记录（`facts`），按创建时间倒序，只含有效行。 */
  async listFacts(limit?: number): Promise<readonly MemoryFactEntry[]> {
    const args = limit === undefined ? {} : { limit };
    const res = (await this.#port.call('listFacts', args)) as { facts?: unknown };
    return freezeList<MemoryFactEntry>(res.facts);
  }

  /**
   * 按关键词过滤三张表，**走内核 FTS5/分词**（不可用时内核自动退化 LIKE）。
   *
   * 任务书要求「复用 Worker FTS5/分词能力」—— 渲染层本地 `includes` 在中文上
   * 没有分词，`喜欢咖啡` 匹配不到 `偏好 咖啡`。这个方法返回三张表各自的命中
   * id 集合，界面拿它做显示过滤，不必再传一遍正文。
   */
  async filterIds(query: string, limit?: number): Promise<MemoryFilterResult> {
    if (typeof query !== 'string' || query.trim() === '') {
      return { mode: 'fts', factIds: [], episodeIds: [], profileKeys: [] };
    }
    const args: Record<string, unknown> = { query };
    if (limit !== undefined) args['limit'] = limit;
    const res = (await this.#port.call('filterIds', args)) as Record<string, unknown>;
    const ids = (v: unknown): readonly string[] =>
      Array.isArray(v) ? Object.freeze(v.filter((x): x is string => typeof x === 'string')) : Object.freeze([]);
    return {
      mode: res['mode'] === 'like' ? 'like' : 'fts',
      factIds: ids(res['factIds']),
      episodeIds: ids(res['episodeIds']),
      profileKeys: ids(res['profileKeys']),
    };
  }

  async inspect(): Promise<MemoryOwnerInspection> {
    const info = (await this.#port.call('inspect', {})) as MemoryOwnerInspection;
    return info;
  }

  async upsertReflectionExperiment(
    input: ReflectionExperimentInput & { readonly nowMs?: number },
  ): Promise<ReflectionExperiment> {
    if (arguments.length !== 1) {
      throw new WispError('INVALID_PARAMS', 'upsertReflectionExperiment 只接受 1 个参数');
    }
    assertPlainObject(input, 'upsertReflectionExperiment 参数');
    assertAllowedKeys(
      input as unknown as Record<string, unknown>,
      [
        'expId',
        'domain',
        'slot',
        'name',
        'version',
        'matcher',
        'specificity',
        'artifactRef',
        'rationale',
        'status',
        'minTrials',
        'pluginVersion',
        'nowMs',
      ],
      'upsertReflectionExperiment',
    );
    const expId =
      typeof input.expId === 'string' && input.expId.trim() !== ''
        ? input.expId.trim()
        : `exp-${randomUUID().slice(0, 12)}`;
    const nowMs =
      typeof input.nowMs === 'number' && Number.isInteger(input.nowMs) && input.nowMs >= 0
        ? input.nowMs
        : Date.now();
    const res = (await this.#port.call('upsertReflectionExperiment', {
      expId,
      domain: input.domain,
      slot: input.slot,
      name: input.name,
      version: input.version,
      matcher: input.matcher,
      specificity: input.specificity,
      artifactRef: input.artifactRef ?? null,
      rationale: input.rationale,
      status: input.status ?? 'testing',
      minTrials: input.minTrials ?? 10,
      pluginVersion: input.pluginVersion ?? null,
      nowMs,
    })) as ReflectionExperiment;
    return Object.freeze({ ...res, matcher: Object.freeze({ ...res.matcher }) });
  }

  async updateReflectionExperimentStatus(input: {
    readonly expId: string;
    readonly domain: string;
    readonly status: ReflectionExperimentStatus;
    readonly nowMs?: number;
  }): Promise<ReflectionExperiment | null> {
    if (arguments.length !== 1) {
      throw new WispError('INVALID_PARAMS', 'updateReflectionExperimentStatus 只接受 1 个参数');
    }
    assertPlainObject(input, 'updateReflectionExperimentStatus 参数');
    assertAllowedKeys(
      input as unknown as Record<string, unknown>,
      ['expId', 'domain', 'status', 'nowMs'],
      'updateReflectionExperimentStatus',
    );
    const nowMs =
      typeof input.nowMs === 'number' && Number.isInteger(input.nowMs) && input.nowMs >= 0
        ? input.nowMs
        : Date.now();
    const res = (await this.#port.call('updateReflectionExperimentStatus', {
      expId: input.expId,
      domain: input.domain,
      status: input.status,
      nowMs,
    })) as ReflectionExperiment | null;
    return res ? Object.freeze({ ...res, matcher: Object.freeze({ ...res.matcher }) }) : null;
  }

  async listReflectionExperiments(input: {
    readonly domain: string;
    readonly slot?: string;
    readonly statuses?: readonly ReflectionExperimentStatus[];
    readonly limit?: number;
  }): Promise<readonly ReflectionExperiment[]> {
    if (arguments.length !== 1) {
      throw new WispError('INVALID_PARAMS', 'listReflectionExperiments 只接受 1 个参数');
    }
    assertPlainObject(input, 'listReflectionExperiments 参数');
    assertAllowedKeys(
      input as unknown as Record<string, unknown>,
      ['domain', 'slot', 'statuses', 'limit'],
      'listReflectionExperiments',
    );
    const args: Record<string, unknown> = { domain: input.domain };
    if (input.slot !== undefined) args['slot'] = input.slot;
    if (input.statuses !== undefined) args['statuses'] = [...input.statuses];
    if (input.limit !== undefined) args['limit'] = input.limit;
    const res = (await this.#port.call('listReflectionExperiments', args)) as {
      experiments?: readonly ReflectionExperiment[];
    };
    const items = Array.isArray(res.experiments) ? res.experiments : [];
    return Object.freeze(
      items.map((e) => Object.freeze({ ...e, matcher: Object.freeze({ ...e.matcher }) })),
    );
  }

  async recordReflectionTrial(
    input: ReflectionTrialInput & { readonly maxLiveTrials?: number },
  ): Promise<ReflectionTrial> {
    if (arguments.length !== 1) {
      throw new WispError('INVALID_PARAMS', 'recordReflectionTrial 只接受 1 个参数');
    }
    assertPlainObject(input, 'recordReflectionTrial 参数');
    assertAllowedKeys(
      input as unknown as Record<string, unknown>,
      [
        'trialId',
        'expId',
        'domain',
        'slot',
        'context',
        'outcome',
        'metrics',
        'timelineText',
        'pluginVersion',
        'recordedAtMs',
        'maxLiveTrials',
      ],
      'recordReflectionTrial',
    );
    const trialId =
      typeof input.trialId === 'string' && input.trialId.trim() !== ''
        ? input.trialId.trim()
        : `trl-${randomUUID().slice(0, 12)}`;
    const recordedAtMs =
      typeof input.recordedAtMs === 'number' &&
      Number.isInteger(input.recordedAtMs) &&
      input.recordedAtMs >= 0
        ? input.recordedAtMs
        : Date.now();
    const args: Record<string, unknown> = {
      trialId,
      expId: input.expId,
      domain: input.domain,
      slot: input.slot,
      context: input.context,
      outcome: input.outcome,
      metrics: input.metrics,
      timelineText: input.timelineText ?? '',
      pluginVersion: input.pluginVersion ?? null,
      recordedAtMs,
    };
    if (input.maxLiveTrials !== undefined) {
      args['maxLiveTrials'] = input.maxLiveTrials;
    }
    const res = (await this.#port.call('recordReflectionTrial', args)) as ReflectionTrial;
    return Object.freeze({
      ...res,
      context: Object.freeze({ ...res.context }),
      metrics: Object.freeze({ ...res.metrics }),
    });
  }

  async listReflectionExperimentReferences(input: {
    readonly domain: string;
    readonly slot?: string;
    readonly expId?: string;
  }): Promise<readonly ReflectionExperimentReference[]> {
    if (arguments.length !== 1) {
      throw new WispError('INVALID_PARAMS', 'listReflectionExperimentReferences 只接受 1 个参数');
    }
    assertPlainObject(input, 'listReflectionExperimentReferences 参数');
    assertAllowedKeys(
      input as unknown as Record<string, unknown>,
      ['domain', 'slot', 'expId'],
      'listReflectionExperimentReferences',
    );
    const args: Record<string, unknown> = { domain: input.domain };
    if (input.slot !== undefined) args['slot'] = input.slot;
    if (input.expId !== undefined) args['expId'] = input.expId;
    const res = (await this.#port.call('listReflectionExperimentReferences', args)) as {
      references?: readonly ReflectionExperimentReference[];
    };
    const items = Array.isArray(res.references) ? res.references : [];
    return Object.freeze(items);
  }

  async queryReflectionTrials(input: {
    readonly domain: string;
    readonly slot?: string;
    readonly expId?: string;
    readonly outcome?: ReflectionTrialOutcome;
    readonly sinceMs?: number;
    readonly limit?: number;
  }): Promise<readonly ReflectionTrial[]> {
    if (arguments.length !== 1) {
      throw new WispError('INVALID_PARAMS', 'queryReflectionTrials 只接受 1 个参数');
    }
    assertPlainObject(input, 'queryReflectionTrials 参数');
    assertAllowedKeys(
      input as unknown as Record<string, unknown>,
      ['domain', 'slot', 'expId', 'outcome', 'sinceMs', 'limit'],
      'queryReflectionTrials',
    );
    const args: Record<string, unknown> = { domain: input.domain };
    if (input.slot !== undefined) args['slot'] = input.slot;
    if (input.expId !== undefined) args['expId'] = input.expId;
    if (input.outcome !== undefined) args['outcome'] = input.outcome;
    if (input.sinceMs !== undefined) args['sinceMs'] = input.sinceMs;
    if (input.limit !== undefined) args['limit'] = input.limit;
    const res = (await this.#port.call('queryReflectionTrials', args)) as {
      trials?: readonly ReflectionTrial[];
    };
    const items = Array.isArray(res.trials) ? res.trials : [];
    return Object.freeze(
      items.map((t) =>
        Object.freeze({
          ...t,
          context: Object.freeze({ ...t.context }),
          metrics: Object.freeze({ ...t.metrics }),
        }),
      ),
    );
  }

  async upsertReflectionInsight(input: {
    readonly insightId?: string;
    readonly scope: string;
    readonly kind?: ReflectionInsightKind;
    readonly situation: string;
    readonly content: string;
    readonly pluginVersion?: string | null;
    readonly sourceEventIds?: readonly string[];
    readonly nowMs?: number;
  }): Promise<{
    readonly insight: ReflectionInsight;
    readonly action: 'created' | 'updated';
    readonly totalCount: number;
  }> {
    if (arguments.length !== 1) {
      throw new WispError('INVALID_PARAMS', 'upsertReflectionInsight 只接受 1 个参数');
    }
    assertPlainObject(input, 'upsertReflectionInsight 参数');
    assertAllowedKeys(
      input as unknown as Record<string, unknown>,
      [
        'insightId',
        'scope',
        'kind',
        'situation',
        'content',
        'pluginVersion',
        'sourceEventIds',
        'nowMs',
      ],
      'upsertReflectionInsight',
    );
    const insightId =
      typeof input.insightId === 'string' && input.insightId.trim() !== ''
        ? input.insightId.trim()
        : `ins-${randomUUID().slice(0, 8)}`;
    const nowMs =
      typeof input.nowMs === 'number' && Number.isInteger(input.nowMs) && input.nowMs >= 0
        ? input.nowMs
        : Date.now();
    const res = (await this.#port.call('upsertReflectionInsight', {
      insightId,
      scope: input.scope,
      kind: input.kind ?? 'strategy',
      situation: input.situation,
      content: input.content,
      pluginVersion: input.pluginVersion ?? null,
      sourceEventIds: input.sourceEventIds ? [...input.sourceEventIds] : [],
      nowMs,
    })) as {
      insight: ReflectionInsight;
      action: 'created' | 'updated';
      totalCount: number;
    };
    return {
      insight: Object.freeze({
        ...res.insight,
        sourceEventIds: Object.freeze([...res.insight.sourceEventIds]),
      }),
      action: res.action,
      totalCount: res.totalCount,
    };
  }

  async listReflectionInsights(input?: {
    readonly scopes?: readonly string[];
    readonly kind?: ReflectionInsightKind;
    readonly includeRetired?: boolean;
    readonly limit?: number;
  }): Promise<readonly ReflectionInsight[]> {
    if (arguments.length > 1) {
      throw new WispError('INVALID_PARAMS', 'listReflectionInsights 最多接受 1 个参数');
    }
    const args: Record<string, unknown> = {};
    if (input !== undefined) {
      assertPlainObject(input, 'listReflectionInsights 参数');
      assertAllowedKeys(
        input as unknown as Record<string, unknown>,
        ['scopes', 'kind', 'includeRetired', 'limit'],
        'listReflectionInsights',
      );
      if (input.scopes !== undefined) args['scopes'] = [...input.scopes];
      if (input.kind !== undefined) args['kind'] = input.kind;
      if (input.includeRetired !== undefined) args['includeRetired'] = input.includeRetired;
      if (input.limit !== undefined) args['limit'] = input.limit;
    }
    const res = (await this.#port.call('listReflectionInsights', args)) as {
      insights?: readonly ReflectionInsight[];
    };
    const items = Array.isArray(res.insights) ? res.insights : [];
    return Object.freeze(
      items.map((ins) =>
        Object.freeze({
          ...ins,
          sourceEventIds: Object.freeze([...ins.sourceEventIds]),
        }),
      ),
    );
  }

  async retireReflectionInsight(input: {
    readonly insightId: string;
    readonly nowMs?: number;
  }): Promise<{ readonly removed: boolean; readonly remainingCount: number }> {
    if (arguments.length !== 1) {
      throw new WispError('INVALID_PARAMS', 'retireReflectionInsight 只接受 1 个参数');
    }
    assertPlainObject(input, 'retireReflectionInsight 参数');
    assertAllowedKeys(
      input as unknown as Record<string, unknown>,
      ['insightId', 'nowMs'],
      'retireReflectionInsight',
    );
    const nowMs =
      typeof input.nowMs === 'number' && Number.isInteger(input.nowMs) && input.nowMs >= 0
        ? input.nowMs
        : Date.now();
    return (await this.#port.call('retireReflectionInsight', {
      insightId: input.insightId,
      nowMs,
    })) as { readonly removed: boolean; readonly remainingCount: number };
  }

  /** 撤销：关闭 port，pending 调用收到 MEMORY_HANDLE_REVOKED。 */
  revoke(): void {
    this.#port.close();
  }
}

// ---------------------------------------------------------------------------
// MemoryProvisioner
// ---------------------------------------------------------------------------

/**
 * 只有它能申请 owner DB 与签发句柄。
 * 这个管理引用不放入 Actor / Control 的通用运行对象。
 */
export class MemoryProvisioner {
  readonly #store: MemoryStore;
  readonly #dataDir: string;

  constructor(store: MemoryStore, dataDir: string) {
    this.#store = store;
    this.#dataDir = dataDir;
  }

  static ownerDbPath(dataDir: string, ownerId: string): string {
    // 已计算的绝对路径；ownerId 已由 EntityManager 校验为 UUID
    return join(dataDir, 'entities', ownerId, 'memory.db');
  }

  async openHandle(ownerId: string): Promise<MemoryHandle> {
    const dbPath = MemoryProvisioner.ownerDbPath(this.#dataDir, ownerId);
    const port = await this.#store.openOwner(ownerId, dbPath);
    return MemoryHandle.issueFor(port);
  }

  async inspect(ownerId: string): Promise<MemoryOwnerInspection> {
    return this.#store.inspectOwner(ownerId);
  }

  /**
   * 关闭该 owner 的连接，并等待 worker 确认已释放 SQLite 句柄。
   *
   * 「彻底删除」依赖这个等待：`close()` 返回后调用方就会去 `rename` / `rm`
   * 整个 `entities/<id>`，Windows 上任何未释放的 `memory.db*` 句柄都会让那一步
   * 报 `EBUSY`。语义细节见 `MemoryStore.closeOwner`。
   */
  async close(ownerId: string, timeoutMs?: number): Promise<void> {
    await this.#store.closeOwner(ownerId, timeoutMs);
  }
}
