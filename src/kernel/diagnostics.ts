/**
 * 内核诊断配置（`kernel/diagnostics.json`）与运行期热切换。
 *
 * 设计要点（任务书 §2.1）：
 *   - **持久化**：`join(dataDir, 'kernel', 'diagnostics.json')`，与 `scheduler.json` 同级；
 *     严格 JSON 解析（拒绝重复键） + 原子写，沿用 `fsutil` 的既有纪律。
 *   - **环境变量覆写**：`WISP_CAPTURE_REASONING`，大小写不敏感地接受 `1/true/0/false`；
 *     非法值在启动读取阶段直接抛 `INVALID_CONFIG`，**不静默忽略**（否则用户以为开了其实没开）。
 *   - **来源标识**：`env` > `config` > `default`。来源为 `env` 时禁止热改，
 *     避免「界面点了开关、实际被环境变量锁住」这种假成功。
 *   - **热切换**：内存快照 + 串行写锁；切换后下一轮 / 下一步 LLM 请求立即生效。
 *
 * 这个模块只表达「要不要采集推理过程」。采集本身在 provider / loop / memory 层实现，
 * 这里不碰任何模型响应内容，也不把正文写进配置。
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { WispError } from './errors.js';
import { atomicWriteFile, isNonNegativeSafeInt, isPlainObject } from './fsutil.js';
import { parseStrictJson } from './jsonstrict.js';

/** 环境变量名。导出便于测试与控制面错误提示共用同一份常量。 */
export const DIAGNOSTICS_ENV_VAR = 'WISP_CAPTURE_REASONING';

/** 配置文件相对 `dataDir` 的路径。 */
export const DIAGNOSTICS_FILE_SEGMENTS = ['kernel', 'diagnostics.json'] as const;

export type DiagnosticsSource = 'env' | 'config' | 'default';

export interface KernelDiagnosticsConfigFile {
  readonly schemaVersion: 1;
  readonly captureReasoning: boolean;
  readonly updatedAtMs: number;
}

export interface KernelDiagnosticsView {
  readonly captureReasoning: boolean;
  readonly source: DiagnosticsSource;
  readonly updatedAtMs: number | null;
}

const CONFIG_KEYS = ['schemaVersion', 'captureReasoning', 'updatedAtMs'] as const;

/**
 * 解析 `WISP_CAPTURE_REASONING`。
 *
 * 返回值语义：
 *   - `true` / `false`：环境变量有效
 *   - `null`：未设置（`undefined` 或空串），交给配置文件
 *
 * 非法的非空值直接抛错。这里**不做宽容猜测**：把 `yes` / `on` 当真是典型的
 * 「用户以为开了、其实没开」来源。
 */
export function parseCaptureReasoningEnv(raw: string | undefined): boolean | null {
  if (raw === undefined) return null;
  const text = raw.trim();
  if (text === '') return null;
  const lowered = text.toLowerCase();
  if (lowered === '1' || lowered === 'true') return true;
  if (lowered === '0' || lowered === 'false') return false;
  throw new WispError(
    'INVALID_CONFIG',
    `${DIAGNOSTICS_ENV_VAR} 的值非法：${JSON.stringify(raw)}（只接受 1/true/0/false 或留空）`,
    { env: DIAGNOSTICS_ENV_VAR },
  );
}

/** 严格解析 `kernel/diagnostics.json`。 */
export function parseDiagnosticsConfig(
  text: string,
  where = 'diagnostics.json',
): KernelDiagnosticsConfigFile {
  let raw: unknown;
  try {
    raw = parseStrictJson(text, where);
  } catch (err: unknown) {
    throw new WispError('STATE_CORRUPT', `${where} 解析失败`, {
      cause: err instanceof Error ? err.message : String(err),
    });
  }
  if (!isPlainObject(raw)) corrupt(`${where} 顶层必须是对象`);
  for (const key of Object.keys(raw)) {
    if (!(CONFIG_KEYS as readonly string[]).includes(key)) {
      corrupt(`${where} 含未知字段：${key}`);
    }
  }
  if (raw['schemaVersion'] !== 1) corrupt(`${where} schemaVersion 不支持`);
  if (typeof raw['captureReasoning'] !== 'boolean') {
    corrupt(`${where}.captureReasoning 必须是布尔值`);
  }
  if (!isNonNegativeSafeInt(raw['updatedAtMs'])) {
    corrupt(`${where}.updatedAtMs 非法`);
  }
  return {
    schemaVersion: 1,
    captureReasoning: raw['captureReasoning'] as boolean,
    updatedAtMs: raw['updatedAtMs'] as number,
  };
}

/** 序列化为磁盘格式（键序固定，便于人工复核）。 */
export function serializeDiagnosticsConfig(config: KernelDiagnosticsConfigFile): string {
  return `${JSON.stringify(
    {
      schemaVersion: 1,
      captureReasoning: config.captureReasoning,
      updatedAtMs: config.updatedAtMs,
    },
    null,
    2,
  )}\n`;
}

function corrupt(message: string): never {
  throw new WispError('STATE_CORRUPT', `diagnostics.json 非法：${message}`);
}

function isEnoent(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { code?: unknown }).code === 'ENOENT'
  );
}

/**
 * 诊断开关的持有者（由 `Kernel` 装配并持有）。
 *
 * 线程/并发语义：`set()` 内部串行化，避免两次并发切换把磁盘与内存写成不同值。
 */
export class KernelDiagnostics {
  readonly #path: string;
  readonly #now: () => number;
  #captureReasoning: boolean;
  #source: DiagnosticsSource;
  #updatedAtMs: number | null;
  #lock: Promise<void> = Promise.resolve();

  private constructor(
    path: string,
    now: () => number,
    captureReasoning: boolean,
    source: DiagnosticsSource,
    updatedAtMs: number | null,
  ) {
    this.#path = path;
    this.#now = now;
    this.#captureReasoning = captureReasoning;
    this.#source = source;
    this.#updatedAtMs = updatedAtMs;
  }

  /**
   * 启动期读取：先看环境变量，再读配置文件，最后回落默认值。
   *
   * 文件不存在 = 默认 `false`，**不强制首次启动写盘**（任务书 §2.1 第 1 条）。
   */
  static async load(
    dataDir: string,
    envValue: string | undefined,
    options: { readonly now?: () => number } = {},
  ): Promise<KernelDiagnostics> {
    const now = options.now ?? (() => Date.now());
    const path = join(dataDir, ...DIAGNOSTICS_FILE_SEGMENTS);

    // 环境变量优先级最高：解析失败会抛 INVALID_CONFIG，直接作为启动失败。
    const envCapture = parseCaptureReasoningEnv(envValue);

    let fileConfig: KernelDiagnosticsConfigFile | null = null;
    try {
      const text = await readFile(path, 'utf8');
      fileConfig = parseDiagnosticsConfig(text, path);
    } catch (err: unknown) {
      if (!isEnoent(err)) throw err;
    }

    if (envCapture !== null) {
      // env 源下 `updatedAtMs` 归 null：配置文件里的时间戳描述的是**另一个**
      // （已被环境变量完全覆盖的）值，继续回显会让人以为"这个时间是当前生效值的
      // 最后变更时间"。env 源不会被 set() 改写，也就没有"本次生效值的变更时间"可言。
      return new KernelDiagnostics(path, now, envCapture, 'env', null);
    }
    if (fileConfig !== null) {
      return new KernelDiagnostics(
        path,
        now,
        fileConfig.captureReasoning,
        'config',
        fileConfig.updatedAtMs,
      );
    }
    return new KernelDiagnostics(path, now, false, 'default', null);
  }

  /** 当前只读视图（每次返回新对象，调用方改不了内部状态）。 */
  view(): KernelDiagnosticsView {
    return {
      captureReasoning: this.#captureReasoning,
      source: this.#source,
      updatedAtMs: this.#updatedAtMs,
    };
  }

  /** 布尔判定快捷方式：采集侧每步都会调，避免多次分配对象。 */
  isCaptureReasoningEnabled(): boolean {
    return this.#captureReasoning;
  }

  /**
   * 运行期热切换。
   *
   * - 来源为 `env` 时**显式失败**：环境变量是运维侧的锁定口，界面热改只能是假成功。
   * - 写入持久文件成功后才更新内存快照；写失败时内存保持旧值，不制造「界面显示已开、
   *   重启后回退」的错觉。
   */
  async set(input: { readonly captureReasoning: boolean }): Promise<KernelDiagnosticsView> {
    if (typeof input.captureReasoning !== 'boolean') {
      throw new WispError('INVALID_PARAMS', 'captureReasoning 必须是布尔值');
    }
    let release: () => void = () => undefined;
    const previous = this.#lock;
    this.#lock = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      if (this.#source === 'env') {
        throw new WispError(
          'INVALID_STATE',
          `当前由环境变量 ${DIAGNOSTICS_ENV_VAR} 锁定，界面与 RPC 暂不可覆盖`,
          { source: this.#source, env: DIAGNOSTICS_ENV_VAR },
        );
      }
      if (this.#source !== 'default' && this.#captureReasoning === input.captureReasoning) {
        // 值未变化：不写盘，保持 `updatedAtMs` 的「最后一次真实变更」语义。
        return this.view();
      }
      const next: KernelDiagnosticsConfigFile = {
        schemaVersion: 1,
        captureReasoning: input.captureReasoning,
        updatedAtMs: this.#now(),
      };
      try {
        await atomicWriteFile(this.#path, serializeDiagnosticsConfig(next));
      } catch (err: unknown) {
        throw new WispError('STATE_WRITE_FAILED', '诊断配置写入失败', {
          path: this.#path,
          cause: err instanceof Error ? err.message : String(err),
        });
      }
      this.#captureReasoning = next.captureReasoning;
      this.#source = 'config';
      this.#updatedAtMs = next.updatedAtMs;
      return this.view();
    } finally {
      release();
    }
  }

  /** 配置文件绝对路径（诊断与测试断言用，不含任何密钥）。 */
  get path(): string {
    return this.#path;
  }
}
