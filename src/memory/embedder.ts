/**
 * 本地离线 ONNX 文本向量引擎（纯 TS WordPiece 分词 + `onnxruntime-node`）。
 *
 * 设计目标：
 *   1. 开箱即用、零独立向量库进程：默认采用 `Xenova/bge-small-zh-v1.5`（4 层 BERT、512 维、int8 量化约 24 MB），
 *      首次后台按需缓存至 `<dataDir>/models/embeddings/bge-small-zh-v1.5/`，此后 100% 本地离线运行；
 *   2. 严格 fail-open 与非阻塞：模型下载失败、离线或 `onnxruntime-node` 不可用时，平滑降级为 `unavailable`，
 *      绝不阻塞内核启动或对话回合（召回层自动无缝走 FTS5 + 多级主题目录）；
 *   3. 严格资源上限与原子落盘：下载经 `atomicWriteFile` 落盘，支持镜像回退（`WISP_HF_ENDPOINT` → `hf-mirror.com` → `huggingface.co`），
 *      单飞并发去重，支持注入自定义 `MemoryEmbedder` 供离线测试确定性验证。
 */

import { mkdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { atomicWriteFile } from '../kernel/fsutil.js';

export const DEFAULT_EMBEDDING_MODEL_ID = 'Xenova/bge-small-zh-v1.5';
export const DEFAULT_EMBEDDING_MODEL_SLUG = 'bge-small-zh-v1.5';
export const DEFAULT_EMBEDDING_DIMS = 512;
export const DEFAULT_EMBEDDING_MAX_SEQ_LEN = 512;

/** BAAI BGE-v1.5 官方中文短查询指令前缀（仅用于 `purpose === 'query'`）。 */
export const BGE_ZH_QUERY_PREFIX = '为这个句子生成表示以用于检索相关文章：';

const DEFAULT_HF_ENDPOINTS: readonly string[] = [
  'https://hf-mirror.com',
  'https://huggingface.co',
];

const MODEL_REMOTE_PATH = 'onnx/model_quantized.onnx';
const VOCAB_REMOTE_PATH = 'vocab.txt';
const MODEL_LOCAL_FILENAME = 'model_quantized.onnx';
const VOCAB_LOCAL_FILENAME = 'vocab.txt';
const MAX_DOWNLOAD_BYTES = 128 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 90_000;
const MAX_INPUT_CHARS_PER_WORD = 100;

export type MemoryEmbedderStatus = 'idle' | 'downloading' | 'ready' | 'unavailable';

export interface MemoryEmbedder {
  readonly modelId: string;
  readonly dimensions: number;
  readonly status: MemoryEmbedderStatus;
  readonly lastError: string | null;
  ensureReady(): Promise<boolean>;
  embed(text: string, purpose: 'query' | 'passage'): Promise<Float32Array | null>;
  dispose(): Promise<void>;
}

export interface WordPieceEncoding {
  readonly inputIds: BigInt64Array;
  readonly attentionMask: BigInt64Array;
  readonly tokenTypeIds: BigInt64Array;
  readonly length: number;
}

function isControlChar(code: number): boolean {
  if (code === 0x09 || code === 0x0a || code === 0x0d) return false;
  if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  return false;
}

function isWhitespaceChar(ch: string, code: number): boolean {
  if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) return true;
  return /\s/u.test(ch);
}

function isChineseChar(code: number): boolean {
  return (
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0x20000 && code <= 0x2a6df) ||
    (code >= 0x2a700 && code <= 0x2b73f) ||
    (code >= 0x2b740 && code <= 0x2b81f) ||
    (code >= 0x2b820 && code <= 0x2ceaf) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0x2f800 && code <= 0x2fa1f)
  );
}

function isPunctuationChar(ch: string, code: number): boolean {
  if (
    (code >= 33 && code <= 47) ||
    (code >= 58 && code <= 64) ||
    (code >= 91 && code <= 96) ||
    (code >= 123 && code <= 126)
  ) {
    return true;
  }
  return /\p{P}/u.test(ch);
}

/**
 * 纯 TS BERT WordPiece 分词器，严格对齐 `BAAI/bge-small-zh-v1.5` 的 `BertNormalizer` + `BertPreTokenizer` + `WordPiece`。
 */
export class BertWordPieceTokenizer {
  readonly #vocab: ReadonlyMap<string, number>;
  readonly #unkId: number;
  readonly #clsId: number;
  readonly #sepId: number;
  readonly #maxLength: number;

  constructor(vocabText: string, maxLength = DEFAULT_EMBEDDING_MAX_SEQ_LEN) {
    const map = new Map<string, number>();
    const lines = vocabText.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const token = lines[i];
      if (token !== undefined && token !== '' && !map.has(token)) {
        map.set(token, i);
      }
    }
    this.#vocab = map;
    this.#unkId = map.get('[UNK]') ?? 100;
    this.#clsId = map.get('[CLS]') ?? 101;
    this.#sepId = map.get('[SEP]') ?? 102;
    this.#maxLength = Math.max(8, Math.min(512, Math.trunc(maxLength)));
  }

  get vocabSize(): number {
    return this.#vocab.size;
  }

  encode(text: string): WordPieceEncoding {
    const basicTokens = this.#basicTokenize(text);
    const ids: number[] = [this.#clsId];
    const maxContentTokens = this.#maxLength - 2;

    for (const token of basicTokens) {
      if (ids.length - 1 >= maxContentTokens) break;
      const subIds = this.#wordPieceTokenize(token);
      for (const id of subIds) {
        if (ids.length - 1 >= maxContentTokens) break;
        ids.push(id);
      }
    }
    ids.push(this.#sepId);

    const len = ids.length;
    const inputIds = new BigInt64Array(len);
    const attentionMask = new BigInt64Array(len);
    const tokenTypeIds = new BigInt64Array(len);
    for (let i = 0; i < len; i += 1) {
      inputIds[i] = BigInt(ids[i]!);
      attentionMask[i] = 1n;
      tokenTypeIds[i] = 0n;
    }
    return { inputIds, attentionMask, tokenTypeIds, length: len };
  }

  #basicTokenize(raw: string): string[] {
    let cleaned = '';
    for (const ch of raw) {
      const code = ch.codePointAt(0);
      if (code === undefined || code === 0 || code === 0xfffd || isControlChar(code)) continue;
      if (isWhitespaceChar(ch, code)) {
        cleaned += ' ';
      } else if (isChineseChar(code)) {
        cleaned += ` ${ch} `;
      } else {
        cleaned += ch;
      }
    }

    const out: string[] = [];
    for (const piece of cleaned.trim().split(/\s+/)) {
      if (piece === '') continue;
      let current = '';
      for (const ch of piece) {
        const code = ch.codePointAt(0);
        if (code !== undefined && isPunctuationChar(ch, code)) {
          if (current !== '') {
            out.push(current);
            current = '';
          }
          out.push(ch);
        } else {
          current += ch;
        }
      }
      if (current !== '') out.push(current);
    }
    return out;
  }

  #wordPieceTokenize(token: string): number[] {
    const exact = this.#vocab.get(token);
    if (exact !== undefined) return [exact];

    const directSub = this.#greedyWordPiece(token);
    if (directSub !== null) return directSub;

    // 针对大写英文词（如 "DeepSeek"）在 vocab 无精确大写词条时自动回退小写切分，避免误落为 [UNK]
    const lowered = token.toLowerCase();
    if (lowered !== token) {
      const lowerExact = this.#vocab.get(lowered);
      if (lowerExact !== undefined) return [lowerExact];
      const lowerSub = this.#greedyWordPiece(lowered);
      if (lowerSub !== null) return lowerSub;
    }

    return [this.#unkId];
  }

  #greedyWordPiece(word: string): number[] | null {
    const chars = [...word];
    if (chars.length === 0 || chars.length > MAX_INPUT_CHARS_PER_WORD) return null;

    const subIds: number[] = [];
    let start = 0;
    while (start < chars.length) {
      let end = chars.length;
      let matchedId: number | undefined;
      while (start < end) {
        const substr = chars.slice(start, end).join('');
        const candidate = start > 0 ? `##${substr}` : substr;
        const found = this.#vocab.get(candidate);
        if (found !== undefined) {
          matchedId = found;
          break;
        }
        end -= 1;
      }
      if (matchedId === undefined) return null;
      subIds.push(matchedId);
      start = end;
    }
    return subIds;
  }
}

/** 对向量做就地 L2 归一化（零向量保持全 0）。 */
export function normalizeL2(vec: Float32Array): Float32Array {
  let sumSq = 0;
  for (let i = 0; i < vec.length; i += 1) {
    const v = vec[i]!;
    sumSq += v * v;
  }
  if (!Number.isFinite(sumSq) || sumSq <= 0) return vec;
  const invNorm = 1 / Math.sqrt(sumSq);
  for (let i = 0; i < vec.length; i += 1) {
    vec[i] = vec[i]! * invNorm;
  }
  return vec;
}

/** 将归一化 Float32 向量编码为紧凑 little-endian Uint8Array（供 SQLite BLOB 存储）。 */
export function encodeFloat32Vector(vec: Float32Array): Uint8Array {
  const bytes = new Uint8Array(vec.byteLength);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < vec.length; i += 1) {
    view.setFloat32(i * 4, vec[i]!, true);
  }
  return bytes;
}

/** 将 SQLite BLOB 解码为 Float32Array；长度非法时返回 null。 */
export function decodeFloat32Vector(raw: Uint8Array, expectedDims: number): Float32Array | null {
  if (raw.byteLength !== expectedDims * 4) return null;
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const out = new Float32Array(expectedDims);
  for (let i = 0; i < expectedDims; i += 1) {
    out[i] = view.getFloat32(i * 4, true);
  }
  return out;
}

/** 计算两个 L2 归一化向量的余弦相似度（点积）。 */
export function dotProductNormalized(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length);
  let sum = 0;
  for (let i = 0; i < len; i += 1) {
    sum += a[i]! * b[i]!;
  }
  return Number.isFinite(sum) ? sum : 0;
}

interface OrtTensorLike {
  readonly data: Float32Array | BigInt64Array | Int32Array | Uint8Array;
  readonly dims: readonly number[];
}

interface OrtSessionLike {
  readonly inputNames: readonly string[];
  readonly outputNames: readonly string[];
  run(feeds: Record<string, OrtTensorLike>): Promise<Record<string, OrtTensorLike>>;
  release?(): Promise<void>;
}

interface OrtModuleLike {
  readonly InferenceSession: {
    create(
      path: string,
      options?: {
        readonly executionProviders?: readonly string[];
        readonly intraOpNumThreads?: number;
        readonly interOpNumThreads?: number;
      },
    ): Promise<OrtSessionLike>;
  };
  readonly Tensor: new (
    type: 'int64',
    data: BigInt64Array,
    dims: readonly number[],
  ) => OrtTensorLike;
}

export interface LocalOnnxEmbedderOptions {
  /** Wisp 数据根目录；模型缓存于 `<dataDir>/models/embeddings/<slug>/`。 */
  readonly dataDir: string;
  readonly modelId?: string;
  readonly modelSlug?: string;
  readonly dimensions?: number;
  readonly maxSeqLen?: number;
  /** 允许在本地缓存缺失时后台自动下载模型文件（默认 true；受 `WISP_EMBEDDING_AUTO_DOWNLOAD=0` 约束）。 */
  readonly autoDownload?: boolean;
  /** 可选自定义 HuggingFace 镜像端点列表（优先级从高到低）。 */
  readonly endpoints?: readonly string[];
  /** 可选自定义 `fetch` 注入（测试用）。 */
  readonly fetchImpl?: typeof fetch;
  /** 可选日志回调。 */
  readonly onLog?: (level: 'info' | 'warn', message: string) => void;
}

async function fileNonEmpty(filePath: string, minBytes: number): Promise<boolean> {
  try {
    const info = await stat(filePath);
    return info.isFile() && info.size >= minBytes;
  } catch {
    return false;
  }
}

function resolveEndpoints(explicit?: readonly string[]): readonly string[] {
  const rawList: string[] = [];
  if (explicit !== undefined && explicit.length > 0) {
    rawList.push(...explicit);
  } else {
    const envEndpoint = process.env['WISP_HF_ENDPOINT'];
    if (typeof envEndpoint === 'string' && envEndpoint.trim() !== '') {
      rawList.push(envEndpoint.trim());
    }
    rawList.push(...DEFAULT_HF_ENDPOINTS);
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of rawList) {
    const cleaned = item.trim().replace(/\/+$/, '');
    if (cleaned === '' || seen.has(cleaned)) continue;
    if (
      !cleaned.startsWith('https://') &&
      !cleaned.startsWith('http://127.0.0.1') &&
      !cleaned.startsWith('http://localhost')
    ) {
      continue;
    }
    seen.add(cleaned);
    out.push(cleaned);
  }
  return out;
}

async function downloadFileWithMirrors(params: {
  readonly modelId: string;
  readonly remotePath: string;
  readonly targetPath: string;
  readonly endpoints: readonly string[];
  readonly fetchImpl: typeof fetch;
  readonly minBytes: number;
}): Promise<void> {
  let lastErr: unknown = new Error('未配置可用下载端点');
  for (const endpoint of params.endpoints) {
    const url = `${endpoint}/${params.modelId}/resolve/main/${params.remotePath}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
    try {
      const res = await params.fetchImpl(url, {
        method: 'GET',
        redirect: 'follow',
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`HTTP ${String(res.status)}`);
      }
      const contentLenHeader = res.headers.get('content-length');
      if (contentLenHeader !== null) {
        const declared = Number(contentLenHeader);
        if (Number.isFinite(declared) && declared > MAX_DOWNLOAD_BYTES) {
          throw new Error(`文件超出上限 (${String(declared)} bytes)`);
        }
      }
      const arrBuf = await res.arrayBuffer();
      if (arrBuf.byteLength > MAX_DOWNLOAD_BYTES) {
        throw new Error(`文件超出上限 (${String(arrBuf.byteLength)} bytes)`);
      }
      if (arrBuf.byteLength < params.minBytes) {
        throw new Error(`文件过小 (${String(arrBuf.byteLength)} bytes)`);
      }
      await atomicWriteFile(params.targetPath, Buffer.from(arrBuf));
      return;
    } catch (err: unknown) {
      lastErr = err;
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error(
    `下载 ${params.remotePath} 失败：${lastErr instanceof Error ? lastErr.message : String(lastErr)}`,
  );
}

/**
 * 基于 `onnxruntime-node` 的本地中文/双语向量引擎（默认 `Xenova/bge-small-zh-v1.5`）。
 */
export class LocalOnnxEmbedder implements MemoryEmbedder {
  readonly modelId: string;
  readonly dimensions: number;
  readonly #cacheDir: string;
  readonly #maxSeqLen: number;
  readonly #autoDownload: boolean;
  readonly #endpoints: readonly string[];
  readonly #fetchImpl: typeof fetch;
  readonly #onLog: ((level: 'info' | 'warn', message: string) => void) | null;

  #status: MemoryEmbedderStatus = 'idle';
  #lastError: string | null = null;
  #ort: OrtModuleLike | null = null;
  #session: OrtSessionLike | null = null;
  #tokenizer: BertWordPieceTokenizer | null = null;
  #initPromise: Promise<boolean> | null = null;
  #disposed = false;

  constructor(options: LocalOnnxEmbedderOptions) {
    this.modelId = options.modelId?.trim() || DEFAULT_EMBEDDING_MODEL_ID;
    this.dimensions = options.dimensions ?? DEFAULT_EMBEDDING_DIMS;
    const slug = options.modelSlug?.trim() || DEFAULT_EMBEDDING_MODEL_SLUG;
    this.#cacheDir = join(options.dataDir, 'models', 'embeddings', slug);
    this.#maxSeqLen = options.maxSeqLen ?? DEFAULT_EMBEDDING_MAX_SEQ_LEN;
    const envAuto = process.env['WISP_EMBEDDING_AUTO_DOWNLOAD'];
    this.#autoDownload =
      options.autoDownload ?? (envAuto !== '0' && envAuto !== 'false');
    this.#endpoints = resolveEndpoints(options.endpoints);
    this.#fetchImpl = options.fetchImpl ?? fetch;
    this.#onLog = options.onLog ?? null;
  }

  get status(): MemoryEmbedderStatus {
    return this.#status;
  }

  get lastError(): string | null {
    return this.#lastError;
  }

  get cacheDir(): string {
    return this.#cacheDir;
  }

  async ensureReady(): Promise<boolean> {
    if (this.#disposed) return false;
    if (process.env['WISP_MEMORY_DISABLE_EMBEDDINGS'] === '1') {
      this.#status = 'unavailable';
      this.#lastError = '已通过 WISP_MEMORY_DISABLE_EMBEDDINGS=1 禁用';
      return false;
    }
    if (this.#status === 'ready' && this.#session !== null && this.#tokenizer !== null) {
      return true;
    }
    if (this.#initPromise !== null) {
      return await this.#initPromise;
    }
    this.#initPromise = this.#initialize().finally(() => {
      this.#initPromise = null;
    });
    return await this.#initPromise;
  }

  async #initialize(): Promise<boolean> {
    try {
      const ortMod = (await import('onnxruntime-node')) as unknown as OrtModuleLike;
      if (
        typeof ortMod?.InferenceSession?.create !== 'function' ||
        typeof ortMod?.Tensor !== 'function'
      ) {
        throw new Error('onnxruntime-node 缺少 InferenceSession / Tensor 导出');
      }
      this.#ort = ortMod;

      const modelPath = join(this.#cacheDir, MODEL_LOCAL_FILENAME);
      const vocabPath = join(this.#cacheDir, VOCAB_LOCAL_FILENAME);

      const hasModel = await fileNonEmpty(modelPath, 1024 * 1024);
      const hasVocab = await fileNonEmpty(vocabPath, 1024);

      if (!hasModel || !hasVocab) {
        if (!this.#autoDownload) {
          this.#status = 'unavailable';
          this.#lastError = '本地向量模型未缓存且已关闭自动下载';
          return false;
        }
        this.#status = 'downloading';
        await mkdir(this.#cacheDir, { recursive: true });
        this.#onLog?.('info', `[memory-embed] 正在后台缓存本地中文向量模型 ${this.modelId}…`);
        if (!hasVocab) {
          await downloadFileWithMirrors({
            modelId: this.modelId,
            remotePath: VOCAB_REMOTE_PATH,
            targetPath: vocabPath,
            endpoints: this.#endpoints,
            fetchImpl: this.#fetchImpl,
            minBytes: 1024,
          });
        }
        if (!hasModel) {
          await downloadFileWithMirrors({
            modelId: this.modelId,
            remotePath: MODEL_REMOTE_PATH,
            targetPath: modelPath,
            endpoints: this.#endpoints,
            fetchImpl: this.#fetchImpl,
            minBytes: 1024 * 1024,
          });
        }
      }

      if (this.#disposed) return false;

      const vocabText = await readFile(vocabPath, 'utf8');
      const tokenizer = new BertWordPieceTokenizer(vocabText, this.#maxSeqLen);
      const session = await ortMod.InferenceSession.create(modelPath, {
        executionProviders: ['cpu'],
        intraOpNumThreads: 2,
        interOpNumThreads: 1,
      });

      if (this.#disposed) {
        await session.release?.().catch(() => undefined);
        return false;
      }

      this.#tokenizer = tokenizer;
      this.#session = session;
      this.#status = 'ready';
      this.#lastError = null;
      this.#onLog?.('info', `[memory-embed] 本地 ONNX 向量模型已就绪 (${this.modelId}, ${String(this.dimensions)}d)`);
      return true;
    } catch (err: unknown) {
      this.#status = 'unavailable';
      this.#lastError = err instanceof Error ? err.message : String(err);
      this.#onLog?.('warn', `[memory-embed] 本地向量引擎不可用，自动降级为 FTS5：${this.#lastError}`);
      return false;
    }
  }

  async embed(text: string, purpose: 'query' | 'passage'): Promise<Float32Array | null> {
    if (this.#disposed) return null;
    const trimmed = text.trim();
    if (trimmed === '') return null;
    if (this.#status !== 'ready' || this.#session === null || this.#tokenizer === null || this.#ort === null) {
      return null;
    }

    const prepared =
      purpose === 'query' && this.modelId.toLowerCase().includes('bge-')
        ? `${BGE_ZH_QUERY_PREFIX}${trimmed}`
        : trimmed;

    try {
      const encoded = this.#tokenizer.encode(prepared);
      const dims = [1, encoded.length] as const;
      const feeds: Record<string, OrtTensorLike> = {
        input_ids: new this.#ort.Tensor('int64', encoded.inputIds, dims),
        attention_mask: new this.#ort.Tensor('int64', encoded.attentionMask, dims),
      };
      if (this.#session.inputNames.includes('token_type_ids')) {
        feeds['token_type_ids'] = new this.#ort.Tensor('int64', encoded.tokenTypeIds, dims);
      }

      const outputs = await this.#session.run(feeds);
      const primaryOutputName = this.#session.outputNames[0] ?? 'last_hidden_state';
      const tensor = outputs[primaryOutputName] ?? Object.values(outputs)[0];
      if (tensor === undefined || !(tensor.data instanceof Float32Array)) {
        return null;
      }

      // BGE v1.5 使用 CLS 向量（token 0，偏移 0..dims-1）并做 L2 归一化
      const hiddenDim =
        tensor.dims.length >= 2 ? Number(tensor.dims[tensor.dims.length - 1]) : this.dimensions;
      if (hiddenDim !== this.dimensions || tensor.data.length < this.dimensions) {
        return null;
      }
      const clsVec = new Float32Array(this.dimensions);
      for (let i = 0; i < this.dimensions; i += 1) {
        clsVec[i] = tensor.data[i]!;
      }
      return normalizeL2(clsVec);
    } catch (err: unknown) {
      this.#lastError = err instanceof Error ? err.message : String(err);
      return null;
    }
  }

  async dispose(): Promise<void> {
    this.#disposed = true;
    const session = this.#session;
    this.#session = null;
    this.#tokenizer = null;
    if (session !== null) {
      await session.release?.().catch(() => undefined);
    }
  }
}
