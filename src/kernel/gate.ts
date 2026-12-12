/**
 * 运行 gate 与结果提交栅栏（design.md §4.2 / §4.3）。
 *
 * Gate 阶段：
 *   starting → running ⇄ halting → halted → resuming → running
 *   任意 → stopping（普通资源关闭，不改 halted）
 *   写失败 / 账本损坏 → faulted（不再接受新的模型 / 动作许可）
 *
 * 规则：
 *   - halting / halted / resuming 一律视为「关闭」。
 *   - starting / stopping / faulted 返回各自的 KERNEL_* 错误。
 *   - **显式入口检查不能替代 Scheduler / ActionArbiter 的最终检查。**
 *
 * ResultCommitFence：内核内部提交临界区。急停要等已开始的数据库 / 转录提交先完成，
 * 再提交急停快照，防止「仅在异步写入前检查 epoch」留下隐藏写尾巴。
 */

import { WispError } from './errors.js';

export type GatePhase =
  | 'starting'
  | 'running'
  | 'halting'
  | 'halted'
  | 'resuming'
  | 'stopping'
  | 'faulted';

export class Gate {
  #phase: GatePhase = 'starting';
  #faultReason: string | null = null;
  readonly #listeners = new Set<(phase: GatePhase, faultReason: string | null) => void>();

  get phase(): GatePhase {
    return this.#phase;
  }

  get running(): boolean {
    return this.#phase === 'running';
  }

  get faultReason(): string | null {
    return this.#faultReason;
  }

  /**
   * 订阅阶段变化。Kernel 用它把 `status().phase` 与 gate 的实际状态保持同步 ——
   * gate 是「是否放行工作」的唯一判据，`status().phase` 只是它的投影，
   * 两者不一致会让「gate 已关但 status 仍显示 running」这种自相矛盾的状态泄漏出去。
   */
  onPhaseChange(
    listener: (phase: GatePhase, faultReason: string | null) => void,
  ): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #emit(): void {
    for (const listener of this.#listeners) {
      try {
        listener(this.#phase, this.#faultReason);
      } catch {
        /* 监听器异常不改变 gate 语义 */
      }
    }
  }

  setPhase(phase: GatePhase): void {
    this.#phase = phase;
    this.#emit();
  }

  fault(reason: string): void {
    this.#faultReason = reason;
    this.#phase = 'faulted';
    this.#emit();
  }

  /**
   * 断言当前允许新工作；否则按阶段抛精确错误码。
   * 这是「关闭」的统一判定点，Scheduler / Arbiter 都必须调它。
   */
  assertAdmitting(where: string): void {
    switch (this.#phase) {
      case 'running':
        return;
      case 'halting':
      case 'halted':
      case 'resuming':
        throw new WispError('KERNEL_HALTED', `${where}：内核已急停（${this.#phase}）`, {
          phase: this.#phase,
        });
      case 'starting':
        throw new WispError('KERNEL_NOT_READY', `${where}：内核尚未就绪`, {
          phase: this.#phase,
        });
      case 'stopping':
        throw new WispError('KERNEL_STOPPING', `${where}：内核正在停止`, {
          phase: this.#phase,
        });
      case 'faulted':
        throw new WispError('KERNEL_FAULTED', `${where}：内核故障：${this.#faultReason ?? '未知'}`, {
          phase: this.#phase,
        });
    }
  }
}

export class ResultCommitFence {
  #inFlight = 0;
  readonly #drains = new Set<() => void>();

  get inFlight(): number {
    return this.#inFlight;
  }

  /**
   * 进入提交临界区。返回值用于 `exit()`；即便 body 抛错也要 exit。
   */
  async enter(): Promise<void> {
    this.#inFlight += 1;
  }

  exit(): void {
    if (this.#inFlight > 0) this.#inFlight -= 1;
    if (this.#inFlight === 0) {
      const waiters = [...this.#drains];
      this.#drains.clear();
      for (const resolve of waiters) resolve();
    }
  }

  /** 等待所有已进入的提交临界区结束。 */
  async drain(): Promise<void> {
    if (this.#inFlight === 0) return;
    await new Promise<void>((resolve) => {
      this.#drains.add(resolve);
    });
  }

  /** 在栅栏内执行一段提交（自动 enter/exit）。 */
  async run<T>(body: () => Promise<T>): Promise<T> {
    await this.enter();
    try {
      return await body();
    } finally {
      this.exit();
    }
  }
}
