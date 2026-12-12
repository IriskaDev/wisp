/**
 * 测试侧故障注入（design.md §4.5 `test.fault.*`、§5.3 末段）。
 *
 * 只能在 `--test-mode` 开放。checkpoint 在目标写入阶段**已实际到达**之后才通知，
 * 强杀由外部夹具执行 —— 本模块只负责「停在某个阶段」并广播 checkpoint，
 * 不使用 `process.exit()` 假装强杀（那会触发 JS 退出清理）。
 *
 * 释放使用有界 barrier：`release` 只释放一次，不重复调用。
 */

import { randomUUID } from 'node:crypto';

import { WispError } from './errors.js';

export type FaultPhase =
  | 'before-reserve'
  | 'mid-reserve'
  | 'after-reserve'
  | 'in-gateway'
  | 'mid-settle'
  | 'receipt-write'
  | 'commit-write'
  | 'state-before-rename'
  | 'state-after-rename';

export interface FaultCheckpoint {
  readonly checkpointId: string;
  readonly phase: FaultPhase;
  readonly requestId: string | null;
  readonly lastSeq: number | null;
  readonly armedAtMs: number;
  readonly hitAtMs: number;
}

export type CheckpointListener = (checkpoint: FaultCheckpoint) => void;

interface ArmedFault {
  readonly phase: FaultPhase;
  readonly requestId: string | null;
  resolve: (() => void) | null;
  released: boolean;
}

interface BarrierEntry {
  readonly checkpoint: FaultCheckpoint;
  readonly fault: ArmedFault;
  readonly promise: Promise<void>;
  release: () => void;
}

export class FaultController {
  readonly #enabled: boolean;
  #armed: ArmedFault | null = null;
  readonly #barriers = new Map<string, BarrierEntry>();
  readonly #listeners = new Set<CheckpointListener>();

  constructor(enabled: boolean) {
    this.#enabled = enabled;
  }

  get enabled(): boolean {
    return this.#enabled;
  }

  get armedPhase(): FaultPhase | null {
    return this.#armed?.phase ?? null;
  }

  onCheckpoint(listener: CheckpointListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** 挂起一个一次性故障；同一时刻只允许一条。 */
  arm(phase: FaultPhase, requestId: string | null = null): void {
    if (!this.#enabled) {
      throw new WispError('TASK_DISABLED', 'test.fault.* 只在 --test-mode 开放');
    }
    if (this.#armed !== null) {
      throw new WispError('INVALID_PARAMS', `已有未命中的故障：${this.#armed.phase}`);
    }
    this.#armed = { phase, requestId, resolve: null, released: false };
  }

  /** 放弃当前未命中的故障（清掉一次，不产生 checkpoint）。 */
  disarm(): FaultPhase | null {
    const armed = this.#armed;
    if (armed === null) return null;
    this.#armed = null;
    return armed.phase;
  }

  /** 命中检查点：若匹配则创建 barrier、广播 checkpoint，并返回等待 promise。 */
  async hit(
    phase: FaultPhase,
    context: { readonly requestId: string | null; readonly lastSeq: number | null },
  ): Promise<void> {
    const armed = this.#armed;
    if (armed === null || armed.phase !== phase) return;
    if (armed.requestId !== null && armed.requestId !== context.requestId) return;

    this.#armed = null;
    const checkpoint: FaultCheckpoint = {
      checkpointId: randomUUID(),
      phase,
      requestId: context.requestId,
      lastSeq: context.lastSeq,
      armedAtMs: Date.now(),
      hitAtMs: Date.now(),
    };

    let releaseFn: (() => void) | null = null;
    const promise = new Promise<void>((resolve) => {
      releaseFn = () => {
        armed.released = true;
        resolve();
      };
      armed.resolve = releaseFn;
    });

    this.#barriers.set(checkpoint.checkpointId, {
      checkpoint,
      fault: armed,
      promise,
      release: releaseFn ?? (() => undefined),
    });

    for (const listener of this.#listeners) {
      try {
        listener(checkpoint);
      } catch {
        /* 监听器失败不影响故障语义 */
      }
    }

    await promise;
  }

  /** 释放某 checkpoint；已释放 / 未知都报明确错误。 */
  release(checkpointId: string): void {
    const entry = this.#barriers.get(checkpointId);
    if (entry === undefined) {
      throw new WispError('INVALID_PARAMS', `未知 checkpointId：${checkpointId}`, {
        checkpointId,
      });
    }
    if (entry.fault.released) {
      throw new WispError('INVALID_PARAMS', `checkpoint 已释放：${checkpointId}`, {
        checkpointId,
      });
    }
    this.#barriers.delete(checkpointId);
    entry.release();
  }

  /** 进程正常停止时释放所有 barrier，避免夹具悬挂。 */
  releaseAll(): void {
    for (const [id, entry] of this.#barriers) {
      this.#barriers.delete(id);
      if (!entry.fault.released) entry.release();
    }
  }

  outstanding(): readonly FaultCheckpoint[] {
    return [...this.#barriers.values()].map((b) => b.checkpoint);
  }
}
