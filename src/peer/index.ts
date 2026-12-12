/**
 * PeerIngressStub —— 互聊输入占位（design.md §1.1、§4.3、§2.8）。
 *
 * 本轮真实可调用的验证入口，**不是**完整 PeerBus：
 *   - 只接受内核构造的 sender / recipient / messageId / phase / 有界 text
 *   - initial：最多触发这个一次性测试任务（走同一 Scheduler）
 *   - terminal-reply：**只收件，不调用模型**，不生成新 initial
 *
 * halted 阻断：在同一入口判 gate，两条分支都不能另开遗漏的路径。
 * 接收时冻结 `admissionAllowedAtReceive`；原始事件异步写完后即使恰好已 resume，
 * 也不能把「接收时 halted」改成 eligible。
 */

import { WispError } from '../kernel/errors.js';
import type { Gate } from '../kernel/gate.js';
import type { MemoryHandle } from '../memory/index.js';

export interface PeerIngressDeps {
  readonly gate: Gate;
  readonly getHandle: (entityId: string) => MemoryHandle;
}

export interface PeerReceipt {
  readonly messageId: string;
  readonly phase: 'initial' | 'terminal-reply';
  readonly recipientId: string;
  readonly disposition: 'accepted' | 'terminal-recorded' | 'recorded-halted';
  readonly admissionAllowedAtReceive: boolean;
}

export const MAX_PEER_TEXT_CODE_POINTS = 1024;

export class PeerIngressStub {
  readonly #deps: PeerIngressDeps;
  readonly #sink: (
    recipientId: string,
    senderId: string,
    messageId: string,
    phase: 'initial',
    text: string,
  ) => Promise<void>;

  constructor(
    deps: PeerIngressDeps,
    sink: (
      recipientId: string,
      senderId: string,
      messageId: string,
      phase: 'initial',
      text: string,
    ) => Promise<void>,
  ) {
    this.#deps = deps;
    this.#sink = sink;
  }

  async receive(input: {
    readonly senderId: string;
    readonly recipientId: string;
    readonly messageId: string;
    readonly phase: 'initial' | 'terminal-reply';
    readonly text: string;
  }): Promise<PeerReceipt> {
    validatePeerMessage(input);

    const admissionAllowedAtReceive = this.#deps.gate.running;

    if (!admissionAllowedAtReceive) {
      const handle = this.#deps.getHandle(input.recipientId);
      await handle.append({
        kind: 'event',
        eventId: input.messageId,
        sourceKind: 'peer',
        sourceActorId: input.senderId,
        sourceRef: { phase: input.phase, test: true },
        payload: { text: input.text },
        createdAtMs: Date.now(),
        disposition: 'halted',
      });
      return {
        messageId: input.messageId,
        phase: input.phase,
        recipientId: input.recipientId,
        disposition: 'recorded-halted',
        admissionAllowedAtReceive,
      };
    }

    if (input.phase === 'terminal-reply') {
      const handle = this.#deps.getHandle(input.recipientId);
      await handle.append({
        kind: 'event',
        eventId: input.messageId,
        sourceKind: 'peer',
        sourceActorId: input.senderId,
        sourceRef: { phase: 'terminal-reply', test: true },
        payload: { text: input.text },
        createdAtMs: Date.now(),
        disposition: 'accepted-terminal',
      });
      return {
        messageId: input.messageId,
        phase: 'terminal-reply',
        recipientId: input.recipientId,
        disposition: 'terminal-recorded',
        admissionAllowedAtReceive,
      };
    }

    await this.#sink(
      input.recipientId,
      input.senderId,
      input.messageId,
      'initial',
      input.text,
    );
    return {
      messageId: input.messageId,
      phase: 'initial',
      recipientId: input.recipientId,
      disposition: 'accepted',
      admissionAllowedAtReceive,
    };
  }
}

function validatePeerMessage(input: {
  readonly senderId: string;
  readonly recipientId: string;
  readonly messageId: string;
  readonly phase: 'initial' | 'terminal-reply';
  readonly text: string;
}): void {
  if (input.senderId === input.recipientId) {
    throw new WispError('INVALID_PARAMS', '互聊 sender 与 recipient 不能是同一实体');
  }
  if (typeof input.text !== 'string') {
    throw new WispError('INVALID_PARAMS', '互聊 text 必须是字符串');
  }
  if ([...input.text].length > MAX_PEER_TEXT_CODE_POINTS) {
    throw new WispError(
      'INVALID_PARAMS',
      `互聊 text 超过 ${MAX_PEER_TEXT_CODE_POINTS} code points`,
    );
  }
  if (input.phase !== 'initial' && input.phase !== 'terminal-reply') {
    throw new WispError('INVALID_PARAMS', '互聊 phase 只能是 initial / terminal-reply');
  }
}
