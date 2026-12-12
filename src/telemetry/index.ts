/**
 * ExperimentRecorder —— 薄封装（design.md §1.4、§3.2 日志隔离）。
 *
 * 归属纪律：
 *   - **每个实际模型请求**记录在**其 owner 的 transcripts**（`entities/<id>/transcripts/<bootId>.jsonl`）。
 *   - 全局只记调用数 / 额度 / 结果码 / 阶段 / 事件循环延迟 p50/p99；
 *     **不写 prompt、response、收件正文或密钥**。
 *   - 写失败返回 TRANSCRIPT_WRITE_FAILED，不先执行动作再假称证据完整。
 */

import { appendFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';

type IntervalHistogram = ReturnType<typeof monitorEventLoopDelay>;

import { WispError } from '../kernel/errors.js';
import type { SegmentMeter } from '../scheduler/prompt.js';

/**
 * 推理轨迹的单条上限（字符）。
 *
 * 为什么要上限：思考过程是模型最不受控的输出面，一次 `max_tokens` 打满就可能几万字；
 * 一条转录 append 到 jsonl 里，没有任何上限就等于让单个实体目录无限膨胀。
 * 截断时同时写 `*Truncated: true`，读的人不会把半截内容当完整内容。
 */
export const REASONING_TRACE_MAX_CHARS = 65_536;
export const ASSISTANT_TEXT_TRACE_MAX_CHARS = 32_768;
export const TOOL_ARGS_TRACE_MAX_CHARS = 16_384;

/** 该步属于哪一类调用：普通多步 / D6 收束 / 后台记忆提炼。 */
export type ReasoningTracePhase = 'step' | 'wrap-up' | 'distill';

export interface ReasoningTraceToolCall {
  readonly callId: string;
  readonly name: string;
  /** JSON 序列化后截断到 `TOOL_ARGS_TRACE_MAX_CHARS`；解析失败时为原始参数串摘要。 */
  readonly argumentsSummary: string;
  readonly parseError?: string;
}

export interface ReasoningTraceStep {
  readonly step: number;
  readonly requestId: string;
  readonly phase: ReasoningTracePhase;
  readonly providerId: string;
  readonly modelId: string;
  readonly reasoning: string | null;
  readonly reasoningTruncated?: boolean;
  readonly assistantText: string;
  readonly assistantTextTruncated?: boolean;
  readonly toolCalls: readonly ReasoningTraceToolCall[];
  readonly stopReason: string;
  readonly usage: unknown;
  readonly recordedAtMs: number;
}

/** `ExperimentRecorder` 的可选依赖。 */
export interface ExperimentRecorderOptions {
  /**
   * 该实体是否仍然存在（可写转录）。
   *
   * 返回 `false` 时 `record()` 直接返回：不建目录、不写文件。
   * 详见构造函数注释。
   */
  readonly canRecordEntity?: (entityId: string) => boolean;
}

export interface TranscriptRecord {
  readonly schemaVersion: 1;
  readonly bootId: string;
  readonly requestId: string;
  readonly entityId: string;
  readonly taskType: string;
  readonly loopId?: string;
  readonly loopKind?: string;
  readonly lane?: 'foreground' | 'background';
  readonly providerId: string;
  readonly modelId: string;
  readonly paramsSnapshot: Readonly<Record<string, unknown>>;
  readonly configVersion: number;
  readonly runEpoch: number;
  readonly controlEpoch: number;
  readonly personaFingerprint: string;
  readonly systemConstraintsVersion: string;
  readonly assemblyOrderVersion: string;
  readonly meter: string;
  readonly sentEventIds: readonly string[];
  readonly resultCode: string;
  readonly usage: unknown;
  readonly prompt: string | null;
  readonly rawResponse: string | null;
  readonly segments: readonly SegmentMeter[];
  readonly recordedAtMs: number;
  /**
   * 多步思考过程与调用轨迹（`captureReasoning` 开关）。
   *
   * **向后兼容原则**：开关关闭时调用方**不传这个字段** —— JSON 序列化后完全不出现
   * 该键，关闭态磁盘格式与既有测试零差异。绝不要写成 `reasoningSteps: undefined`。
   */
  readonly reasoningSteps?: readonly ReasoningTraceStep[];
}

export class ExperimentRecorder {
  readonly #dataDir: string;
  readonly #bootId: string;
  readonly #histogram: IntervalHistogram;
  readonly #canRecordEntity: ((entityId: string) => boolean) | undefined;
  #globalCallCount = 0;
  readonly #resultCodeCounts = new Map<string, number>();

  /**
   * @param options.canRecordEntity 可选的实体存在性守卫。
   *
   * 为什么需要它：`record()` 会 `mkdir(dir, { recursive: true })`。一条被
   * `markDeleting` 中止的在途回合或记忆提炼，如果拖到 `purge` **之后**才走到
   * 失败转录分支，那次 `mkdir` 会把刚被彻底删掉的 `entities/<id>/transcripts/`
   * 重新创建出来 —— 磁盘上多一个谁都管不到的僵尸目录（它不是 UUID 注册项，
   * 启动期的孤儿扫描也清不掉它，因为 `orphanIds` 只报告不删除）。
   *
   * 判据交给调用方（`Kernel` 注入 `state.entities[id] !== undefined`）：
   * `deleting` 态实体仍在 `state.entities` 里，所以回收站里的实体行为不变；
   * 只有真正 `purge` 掉的实体才被拦下。
   */
  constructor(dataDir: string, bootId: string, options: ExperimentRecorderOptions = {}) {
    this.#dataDir = dataDir;
    this.#bootId = bootId;
    this.#canRecordEntity = options.canRecordEntity;
    this.#histogram = monitorEventLoopDelay({ resolution: 10 });
    this.#histogram.enable();
  }

  get bootId(): string {
    return this.#bootId;
  }

  get globalCallCount(): number {
    return this.#globalCallCount;
  }

  get resultCodeCounts(): Readonly<Record<string, number>> {
    return Object.fromEntries(this.#resultCodeCounts);
  }

  /** 全局计数（无正文）。 */
  countCall(resultCode: string): void {
    this.#globalCallCount += 1;
    this.#resultCodeCounts.set(
      resultCode,
      (this.#resultCodeCounts.get(resultCode) ?? 0) + 1,
    );
  }

  latencyPercentiles(): { readonly p50Ms: number; readonly p99Ms: number } {
    const p50 = this.#histogram.percentile(50) / 1e6;
    const p99 = this.#histogram.percentile(99) / 1e6;
    return {
      p50Ms: Number.isFinite(p50) ? Number(p50.toFixed(3)) : 0,
      p99Ms: Number.isFinite(p99) ? Number(p99.toFixed(3)) : 0,
    };
  }

  static transcriptPath(dataDir: string, entityId: string, bootId: string): string {
    return join(dataDir, 'entities', entityId, 'transcripts', `${bootId}.jsonl`);
  }

  /** 写一条 owner 转录。失败抛 TRANSCRIPT_WRITE_FAILED（不吞掉）。 */
  async record(entityId: string, record: TranscriptRecord): Promise<void> {
    // 守卫必须在 mkdir **之前**：本条的唯一目的就是阻止「彻底删除之后，
    // 一条迟到的转录把 entities/<id>/transcripts/ 重新建出来」。
    // 放在 mkdir 之后就没有意义了 —— 目录已经成立了。
    if (this.#canRecordEntity !== undefined && !this.#canRecordEntity(entityId)) {
      return;
    }
    const dir = join(this.#dataDir, 'entities', entityId, 'transcripts');
    const path = join(dir, `${this.#bootId}.jsonl`);
    try {
      await mkdir(dir, { recursive: true });
      await appendFile(path, `${JSON.stringify(record)}\n`, 'utf8');
    } catch (err: unknown) {
      throw new WispError(
        'TRANSCRIPT_WRITE_FAILED',
        `转录写入失败：${path}`,
        { cause: err instanceof Error ? err.message : String(err) },
      );
    }
  }

  async flush(): Promise<void> {
    this.#histogram.disable();
  }
}

/**
 * 构造一条推理轨迹步。
 *
 * 放在这里而不是 `entity-loop.ts` / `distiller.ts` 各写一份：两处的入参形状几乎一致，
 * 两份实现必然漂移（一处忘了截断、另一处忘了 `parseError`），而"漏截断"是会写满磁盘的缺陷。
 */
export function buildReasoningTraceStep(input: {
  readonly step: number;
  readonly requestId: string;
  readonly phase: ReasoningTracePhase;
  readonly providerId: string;
  readonly modelId: string;
  readonly reasoning: string | null | undefined;
  readonly assistantText: string | null | undefined;
  readonly toolCalls?:
    | readonly {
        readonly callId: string;
        readonly name: string;
        readonly arguments: unknown;
        readonly rawArguments?: string;
        readonly parseError?: string;
      }[]
    | undefined;
  readonly stopReason: string;
  readonly usage: unknown;
  readonly recordedAtMs: number;
}): ReasoningTraceStep {
  const reasoningText = input.reasoning ?? '';
  const reasoningBound = boundTraceText(reasoningText, REASONING_TRACE_MAX_CHARS);
  const assistantBound = boundTraceText(
    input.assistantText ?? '',
    ASSISTANT_TEXT_TRACE_MAX_CHARS,
  );
  const toolCalls: ReasoningTraceToolCall[] = (input.toolCalls ?? []).map((tc) => ({
    callId: tc.callId,
    name: tc.name,
    argumentsSummary: summarizeToolArguments({
      arguments: tc.arguments,
      ...(tc.rawArguments === undefined ? {} : { rawArguments: tc.rawArguments }),
      ...(tc.parseError === undefined ? {} : { parseError: tc.parseError }),
    }),
    ...(tc.parseError === undefined ? {} : { parseError: tc.parseError }),
  }));

  return {
    step: input.step,
    requestId: input.requestId,
    phase: input.phase,
    providerId: input.providerId,
    modelId: input.modelId,
    reasoning: reasoningText === '' ? null : reasoningBound.text,
    ...(reasoningBound.truncated ? { reasoningTruncated: true } : {}),
    assistantText: assistantBound.text,
    ...(assistantBound.truncated ? { assistantTextTruncated: true } : {}),
    toolCalls,
    stopReason: input.stopReason,
    usage: input.usage,
    recordedAtMs: input.recordedAtMs,
  };
}

/** 全局 telemetry 只允许无正文指标。 */
export interface GlobalMetricSnapshot {
  readonly bootId: string;
  readonly globalCallCount: number;
  readonly resultCodeCounts: Readonly<Record<string, number>>;
  readonly latency: { readonly p50Ms: number; readonly p99Ms: number };
  readonly recordedAtMs: number;
}

// ---------------------------------------------------------------------------
// 推理轨迹的有界裁剪工具
// ---------------------------------------------------------------------------
//
// 这些函数只做"截断 + 标记"，不做内容改写：思考过程是排障证据，掐头去尾会毁掉证据价值。
// 统一用 code point 计数，避免把代理对切成半个字符写进 jsonl。

function codePointLength(text: string): number {
  return [...text].length;
}

export interface BoundedText {
  readonly text: string;
  readonly truncated: boolean;
}

const TRUNCATION_SUFFIX = '…[truncated]';

/**
 * 截断到 `maxChars` 个 code point（**含**截断标记）。
 *
 * 契约是「单条字段不超过 maxChars」—— 所以标记本身也算在预算内：
 * 若先把 maxChars 个码点原样留下再追加标记，实际长度会超出上限，
 * 下游按这个常量二次切分时会把标记本身切掉。
 */
export function boundTraceText(text: string, maxChars: number): BoundedText {
  if (maxChars <= 0) return { text: '', truncated: text !== '' };
  if (codePointLength(text) <= maxChars) return { text, truncated: false };
  const budget = Math.max(0, maxChars - codePointLength(TRUNCATION_SUFFIX));
  const head = [...text].slice(0, budget).join('');
  return { text: `${head}${TRUNCATION_SUFFIX}`, truncated: true };
}

/**
 * 工具参数摘要：优先取可读的 JSON，失败时回退原始串。
 *
 * 只做截断，不做 schema 化 —— 参数形状由模型决定，二次加工会丢失"模型到底错在哪"。
 */
export function summarizeToolArguments(input: {
  readonly arguments: unknown;
  readonly rawArguments?: string;
  readonly parseError?: string;
}): string {
  let text: string;
  if (input.parseError !== undefined && input.rawArguments !== undefined) {
    text = input.rawArguments;
  } else {
    try {
      const serialized = JSON.stringify(input.arguments);
      text = serialized === undefined ? String(input.arguments) : serialized;
    } catch {
      text = String(input.arguments);
    }
  }
  return boundTraceText(text, TOOL_ARGS_TRACE_MAX_CHARS).text;
}
