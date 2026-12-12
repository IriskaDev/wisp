/**
 * WorldIngressStub —— 世界事件输入占位（design.md §1.1、§4.3）。
 *
 * 把本次控制输入明确登记为 **test 来源**的 external-player 封套
 * （sourceRef 含 `test:true`），不冒充真实游戏会话。
 *   - running：触发一次 external 任务（走同一 Scheduler）
 *   - halted：只写原始事件，disposition=halted，不交决策、不占槽、不 reserve
 */

import { WispError } from '../kernel/errors.js';
import type { Gate } from '../kernel/gate.js';
import type { MemoryHandle } from '../memory/index.js';

export interface WorldIngressDeps {
  readonly gate: Gate;
  readonly getHandle: (entityId: string) => MemoryHandle;
}

export interface WorldReceipt {
  readonly eventId: string;
  readonly disposition: 'accepted' | 'recorded-halted';
  readonly admissionAllowedAtReceive: boolean;
  readonly requestId: string | null;
}

export const MAX_WORLD_PAYLOAD_BYTES = 64 * 1024;

export class WorldIngressStub {
  readonly #deps: WorldIngressDeps;
  readonly #sink: (
    entityId: string,
    payload: unknown,
  ) => Promise<string | null>;

  constructor(
    deps: WorldIngressDeps,
    sink: (entityId: string, payload: unknown) => Promise<string | null>,
  ) {
    this.#deps = deps;
    this.#sink = sink;
  }

  /**
   * 接收一次世界事件。
   * 接收瞬间冻结 gate 状态；halted 时只记原始事件。
   */
  async receive(
    entityId: string,
    eventId: string,
    payload: unknown,
  ): Promise<WorldReceipt> {
    const encoded = JSON.stringify(payload ?? null);
    if (Buffer.byteLength(encoded, 'utf8') > MAX_WORLD_PAYLOAD_BYTES) {
      throw new WispError('INVALID_PARAMS', '世界事件 payload 超过 64KiB');
    }

    const admissionAllowedAtReceive = this.#deps.gate.running;

    if (!admissionAllowedAtReceive) {
      const handle = this.#deps.getHandle(entityId);
      await handle.append({
        kind: 'event',
        eventId,
        sourceKind: 'external-player',
        sourceActorId: 'test-world-stub',
        sourceRef: { test: true, via: 'test.world.inject' },
        payload,
        createdAtMs: Date.now(),
        disposition: 'halted',
      });
      return {
        eventId,
        disposition: 'recorded-halted',
        admissionAllowedAtReceive,
        requestId: null,
      };
    }

    const requestId = await this.#sink(entityId, payload);
    return {
      eventId,
      disposition: 'accepted',
      admissionAllowedAtReceive,
      requestId,
    };
  }
}
