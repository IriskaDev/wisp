/**
 * EntityActor —— 单实体运行态门面（L1 统一循环委托层）。
 *
 * Actor 只持有本实体的冻结 PersonaView、专属 MemoryHandle、Gate 守卫与
 * `executeMainTurn` 委托入口；不直接接触 GatewayRegistry、账本写端、
 * MemoryProvisioner 或其他实体的句柄与路径。
 *
 * 所有业务回合（用户对话、世界事件、身体观察、互聊消息、受控测试任务）统一经
 * `EntityLoopRunner` 原生 Tool Calling 循环执行，并由 `ResultCommitFence` 与
 * `WorkStamp` 守卫最终提交。
 */

import { WispError } from '../kernel/errors.js';
import type { Gate } from '../kernel/gate.js';
import type { KernelState } from '../kernel/state.js';
import type { EntityConfig } from './schema.js';
import type { MemoryHandle } from '../memory/index.js';
import type { LoadedPersona } from '../persona/index.js';
import type { WorkStamp } from '../scheduler/index.js';
import type { TriggerInput } from '@wisp/plugin-api';
import type { ExecuteTurnOptions, TurnExecutionDetail } from '../loop/entity-loop.js';

export type IngressKind = 'user' | 'external' | 'peer-initial' | 'connectivity-test' | 'retry';

export interface ActorDeps {
  readonly bootId: string;
  readonly config: EntityConfig;
  readonly persona: LoadedPersona;
  readonly handle: MemoryHandle;
  readonly gate: Gate;
  readonly getState: () => KernelState;
  /**
   * 统一 L1 `EntityLoopRunner` 主循环执行入口（由 `Kernel` 装配注入）。
   * 所有对话 / 外部 / 观察 / 互聊 / 测试任务均经由此入口走原生 Tool Calling 循环。
   */
  readonly executeMainTurn: (
    input: TriggerInput,
    options?: ExecuteTurnOptions,
  ) => Promise<TurnExecutionDetail>;
}

export interface ActorOutcome {
  readonly requestId: string;
  readonly resultCode: string;
  readonly text: string | null;
  readonly actionsExecuted: number;
  readonly factsCommitted: number;
  readonly decisionKind: 'respond' | 'ignore' | null;
  /** queued 表示只入等待槽，终态通过 scheduler 通知 / request.get 取回。 */
  readonly state: 'finished' | 'queued' | 'recorded';
  readonly expiresAtMs: number | null;
}

export class EntityActor {
  readonly #deps: ActorDeps;

  constructor(deps: ActorDeps) {
    this.#deps = deps;
  }

  get entityId(): string {
    return this.#deps.config.id;
  }

  get config(): EntityConfig {
    return this.#deps.config;
  }

  get persona(): LoadedPersona {
    return this.#deps.persona;
  }

  /** 当前工作戳：每次重新读持久注册项，保证与 state 同步。 */
  currentStamp(): WorkStamp {
    const entry = this.#deps.getState().entities[this.entityId];
    if (entry === undefined) {
      throw new WispError('ENTITY_UNAVAILABLE', '实体未注册', { entityId: this.entityId });
    }
    return {
      bootId: this.#deps.bootId,
      entityId: this.entityId,
      runEpoch: entry.runEpoch,
      controlEpoch: entry.controlEpoch,
      configVersion: this.#deps.config.configVersion,
      personaFingerprint: this.#deps.config.persona.fingerprint,
      session: null,
    };
  }

  /**
   * 判定工作戳是否仍然有效（halt / 暂停 / 删除 / 重启 / 改档案都会使其失效）。
   *
   * ## 为什么必须比 `configVersion` 与 `personaFingerprint`
   *
   * 只比 bootId + status + 两个 epoch 是**不够的**，哪怕当前的 `entity.update`
   * 每次都会把两个 epoch 各 +1：那是一条隐式约定，任何未来「只改配置不递增
   * epoch」的路径（例如启动期 fingerprint 自愈、或某次批量迁移）都会让在途的
   * 旧回合带着旧人格、旧模型参数把结果提交成功 —— 而且没有任何报错。
   *
   * `WorkStamp` 里本来就带着这两个字段，比对成本是两行。这里的判据与
   * 「本轮用的是哪份配置」完全一致：戳里的版本/指纹必须等于**此刻**
   * Actor 构造期快照里的那一份，否则这一轮跑的就是过期配置。
   *
   * 顺序放在 epoch 之后：epoch 变化是最常见的失效原因，先报它更易读；
   * 版本/指纹比对只在「epoch 没变但配置变了」时才会命中，属兜底。
   */
  isStampCurrent(stamp: WorkStamp): { readonly ok: boolean; readonly reason?: string } {
    if (stamp.bootId !== this.#deps.bootId) {
      return { ok: false, reason: 'bootId 不匹配' };
    }
    const entry = this.#deps.getState().entities[this.entityId];
    if (entry === undefined) return { ok: false, reason: '实体已不在注册表' };
    if (entry.status !== 'active') {
      return { ok: false, reason: `实体状态为 ${entry.status}` };
    }
    if (entry.runEpoch !== stamp.runEpoch) {
      return { ok: false, reason: `runEpoch ${stamp.runEpoch} → ${entry.runEpoch}` };
    }
    if (entry.controlEpoch !== stamp.controlEpoch) {
      return { ok: false, reason: `controlEpoch ${stamp.controlEpoch} → ${entry.controlEpoch}` };
    }
    // 配置同期：跑在旧配置上的回合不允许提交。
    if (stamp.configVersion !== this.#deps.config.configVersion) {
      return {
        ok: false,
        reason: `configVersion ${stamp.configVersion} → ${this.#deps.config.configVersion}`,
      };
    }
    if (stamp.personaFingerprint !== this.#deps.config.persona.fingerprint) {
      return { ok: false, reason: 'personaFingerprint 已变化' };
    }
    if (!this.#deps.gate.running) {
      return { ok: false, reason: `gate=${this.#deps.gate.phase}` };
    }
    return { ok: true };
  }

  // -------------------------------------------------------------------------
  // 统一输入入口（全量经由 EntityLoopRunner 执行）
  // -------------------------------------------------------------------------

  /** 用户直接对话：halted 时拒绝，不允许沉默。 */
  async sendUserMessage(text: string): Promise<ActorOutcome> {
    this.#deps.gate.assertAdmitting('actor.user');
    this.currentStamp();
    return this.#runViaLoop(
      {
        sourceKind: 'ui-user',
        sourceActorId: null,
        content: text,
        allowSilence: false,
        meta: { via: 'control.user.send' },
      },
      { returnOnQueued: true },
    );
  }

  /** 世界事件替身：running 时触发一次 external 回合（允许沉默）。 */
  async sendWorldEvent(payload: unknown): Promise<ActorOutcome> {
    this.#deps.gate.assertAdmitting('actor.world');
    this.currentStamp();
    return this.#runViaLoop(
      {
        sourceKind: 'external',
        sourceActorId: 'test-world-stub',
        content: `世界事件：${typeof payload === 'string' ? payload : JSON.stringify(payload)}`,
        allowSilence: true,
        meta: { test: true, via: 'test.world.inject' },
      },
      { returnOnQueued: true },
    );
  }

  /**
   * 身体/环境观察输入（允许沉默）。
   *
   * 外部玩家发言按 `external` 触发，其余感知按 `observation` 触发；
   * 是否开口由实体经由原生渠道工具或 `stay_silent` 决定。
   */
  async sendBodyObservation(observation: {
    readonly text: string;
    readonly payload: unknown;
    readonly sourceKind?: 'external-player' | 'observation';
    readonly sourceActorId?: string | null;
  }): Promise<ActorOutcome> {
    this.#deps.gate.assertAdmitting('actor.observation');
    this.currentStamp();
    return this.#runViaLoop(
      {
        sourceKind: observation.sourceKind === 'external-player' ? 'external' : 'observation',
        sourceActorId: observation.sourceActorId ?? null,
        content: observation.text,
        allowSilence: true,
        meta: { via: 'plugin.observe' },
      },
      { returnOnQueued: true },
    );
  }

  /**
   * 互聊消息：
   *   - `phase === 'initial'`：经主循环与 Scheduler 执行（允许沉默）；
   *   - `phase === 'terminal-reply'`：running 时经 `@wisp/plugin-peer-chat` 钩子短路落库；
   *     halted 时仅记录原始事件（`disposition: 'halted'`），绝不调用模型。
   */
  async sendPeerMessage(input: {
    readonly messageId: string;
    readonly senderId: string;
    readonly phase: 'initial' | 'terminal-reply';
    readonly text: string;
  }): Promise<ActorOutcome> {
    if (input.phase === 'terminal-reply') {
      if (this.#deps.gate.running) {
        return this.#runViaLoop({
          eventId: input.messageId,
          sourceKind: 'peer',
          sourceActorId: input.senderId,
          content: input.text,
          allowSilence: true,
          meta: { phase: 'terminal-reply', messageId: input.messageId, test: true },
        });
      }
      // halted 时仅收件留痕：不唤醒模型，不生成新 initial
      await this.#deps.handle.append({
        kind: 'event',
        eventId: input.messageId,
        sourceKind: 'peer',
        sourceActorId: input.senderId,
        sourceRef: { phase: 'terminal-reply', test: true },
        payload: { text: input.text },
        createdAtMs: Date.now(),
        disposition: 'halted',
      });
      return {
        requestId: '',
        resultCode: 'recorded-halted',
        text: null,
        actionsExecuted: 0,
        factsCommitted: 0,
        decisionKind: null,
        state: 'recorded',
        expiresAtMs: null,
      };
    }

    this.#deps.gate.assertAdmitting('actor.peer');
    this.currentStamp();
    return this.#runViaLoop(
      {
        eventId: input.messageId,
        sourceKind: 'peer',
        sourceActorId: input.senderId,
        content: input.text,
        allowSilence: true,
        meta: { phase: 'initial', messageId: input.messageId, test: true },
      },
      { returnOnQueued: true },
    );
  }

  /**
   * `test.task.submit` 使用：经同一主循环与 Scheduler 提交 `connectivity-test` / `retry`，
   * 消耗与普通任务同样的额度。
   */
  async runTestTask(
    taskType: 'connectivity-test' | 'retry',
    _payload: unknown,
  ): Promise<ActorOutcome> {
    this.#deps.gate.assertAdmitting('actor.testTask');
    this.currentStamp();
    return this.#runViaLoop(
      {
        sourceKind: 'schedule',
        sourceActorId: null,
        content: `系统任务：${taskType}`,
        allowSilence: true,
        meta: { test: true, taskType },
      },
      { returnOnQueued: true, taskTypeOverride: taskType },
    );
  }

  async #runViaLoop(
    input: TriggerInput,
    options?: ExecuteTurnOptions,
  ): Promise<ActorOutcome> {
    const detail = await this.#deps.executeMainTurn(input, options);
    if (detail.state === 'queued') {
      return {
        requestId: detail.requestId,
        resultCode: 'queued',
        text: null,
        actionsExecuted: 0,
        factsCommitted: 0,
        decisionKind: null,
        state: 'queued',
        expiresAtMs: detail.expiresAtMs,
      };
    }
    if (detail.state === 'recorded') {
      return {
        requestId: detail.requestId,
        resultCode: detail.resultCode,
        text: null,
        actionsExecuted: 0,
        factsCommitted: 0,
        decisionKind: null,
        state: 'recorded',
        expiresAtMs: null,
      };
    }
    if (detail.outcome.status === 'halted' || detail.outcome.status === 'failed') {
      if (detail.error instanceof WispError) {
        if (detail.error.code === 'STALE_WORK_STAMP') {
          throw new WispError('KERNEL_HALTED', detail.error.message, detail.error.data);
        }
        throw detail.error;
      }
      const code =
        detail.outcome.errorCode === 'STALE_WORK_STAMP'
          ? 'KERNEL_HALTED'
          : (detail.outcome.errorCode ?? 'INTERNAL');
      throw new WispError(code, detail.outcome.errorMessage ?? '循环回合失败', {
        entityId: this.entityId,
        ...(detail.requestId !== '' ? { requestId: detail.requestId } : {}),
      });
    }
    return {
      requestId: detail.requestId,
      resultCode: detail.resultCode,
      text: detail.outcome.text,
      actionsExecuted: detail.actionsExecuted,
      factsCommitted: detail.factsCommitted,
      decisionKind:
        detail.outcome.status === 'responded'
          ? 'respond'
          : detail.outcome.status === 'silent'
            ? 'ignore'
            : null,
      state: 'finished',
      expiresAtMs: null,
    };
  }
}
