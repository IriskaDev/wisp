/**
 * ActionArbiter + TestActionSink（design.md §1.1、§4.3 动作下发行、V11）。
 *
 * 纪律：
 *   - ActionArbiter 是**唯一 execute 出口**；任何动作都要经过它。
 *   - 最后一次 gate / 工作戳比较与 TestActionSink.execute 之间**不放 await**，
 *     保持线性化边界。
 *   - 第 0 步只有 `test.noop`，且只在 test-mode 可用；不接游戏能力。
 *   - TestActionSink 记录实际收到的 execute；取消 / 释放控制的计数与新动作 execute 分开。
 */

import { WispError } from '../kernel/errors.js';
import type { Gate } from '../kernel/gate.js';

export interface ActionRequest {
  readonly capabilityId: string;
  readonly params: Readonly<Record<string, unknown>>;
  readonly stamp: ActionStamp;
}

export interface ActionStamp {
  readonly bootId: string;
  readonly entityId: string;
  readonly runEpoch: number;
  readonly controlEpoch: number;
  readonly configVersion: number;
  readonly personaFingerprint: string;
}

export type ActionOutcome =
  | { readonly accepted: true; readonly executed: true }
  | { readonly accepted: false; readonly code: string; readonly message: string };

export interface TestActionSinkRecord {
  readonly capabilityId: string;
  readonly params: Readonly<Record<string, unknown>>;
  readonly requestedAtMs: number;
  readonly executedAtMs: number;
}

export class TestActionSink {
  readonly #executed: TestActionSinkRecord[] = [];
  readonly #cancelled: { readonly capabilityId: string; readonly atMs: number }[] = [];
  readonly #released: { readonly reason: string; readonly atMs: number }[] = [];

  /** 实际收到并执行的 execute 数（V11 的「动作下发增量」就以它为准）。 */
  get executeCount(): number {
    return this.#executed.length;
  }

  get cancelCount(): number {
    return this.#cancelled.length;
  }

  get releaseCount(): number {
    return this.#released.length;
  }

  get executed(): readonly TestActionSinkRecord[] {
    return this.#executed;
  }

  execute(record: Omit<TestActionSinkRecord, 'executedAtMs'>): void {
    this.#executed.push({ ...record, executedAtMs: Date.now() });
  }

  recordCancel(capabilityId: string): void {
    this.#cancelled.push({ capabilityId, atMs: Date.now() });
  }

  recordRelease(reason: string): void {
    this.#released.push({ reason, atMs: Date.now() });
  }
}

export interface ArbiterDeps {
  readonly gate: Gate;
  readonly sink: TestActionSink;
  readonly testMode: boolean;
  /**
   * 最后一次工作戳判定：与真正的 sink 调用之间不能有 await。
   * 返回 false 表示陈旧 / halted。
   */
  readonly isCurrentStamp: (stamp: ActionStamp) => { readonly ok: boolean; readonly reason?: string };
}

export class ActionArbiter {
  readonly #deps: ArbiterDeps;

  constructor(deps: ArbiterDeps) {
    this.#deps = deps;
  }

  /**
   * 唯一 execute 出口。整个过程线性化：校验 → 判定 → 调用 sink，中间无 await。
   */
  tryExecute(request: ActionRequest): ActionOutcome {
    try {
      this.#deps.gate.assertAdmitting('arbiter.tryExecute');
    } catch (err: unknown) {
      return {
        accepted: false,
        code: err instanceof WispError ? err.code : 'KERNEL_HALTED',
        message: err instanceof Error ? err.message : String(err),
      };
    }

    if (!this.#deps.testMode) {
      return {
        accepted: false,
        code: 'TASK_DISABLED',
        message: '动作出口只在 --test-mode 开放 test.noop',
      };
    }

    if (request.capabilityId !== 'test.noop') {
      return {
        accepted: false,
        code: 'INVALID_PARAMS',
        message: `第 0 步只接受 test.noop，收到 ${request.capabilityId}`,
      };
    }

    const stampCheck = this.#deps.isCurrentStamp(request.stamp);
    if (!stampCheck.ok) {
      return {
        accepted: false,
        code: 'KERNEL_HALTED',
        message: `工作戳已失效：${stampCheck.reason ?? '未知'}`,
      };
    }

    // 最后一次 gate 判定与 sink.execute 之间不放 await
    try {
      this.#deps.gate.assertAdmitting('arbiter.sink');
    } catch (err: unknown) {
      return {
        accepted: false,
        code: err instanceof WispError ? err.code : 'KERNEL_HALTED',
        message: err instanceof Error ? err.message : String(err),
      };
    }

    this.#deps.sink.execute({
      capabilityId: request.capabilityId,
      params: Object.freeze({ ...request.params }),
      requestedAtMs: Date.now(),
    });

    return { accepted: true, executed: true };
  }

  /** 取消 / 释放控制：与新动作 execute 分开计数。 */
  releaseControl(capabilityId: string, reason: string): void {
    this.#deps.sink.recordCancel(capabilityId);
    this.#deps.sink.recordRelease(reason);
  }
}
