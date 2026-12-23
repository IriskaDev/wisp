/**
 * GlobalScheduler —— 所有模型调用的唯一入口（design.md §2.1–§2.6）。
 *
 * 计费点是**持久预留**（reserve），不是完成时间；结算（settle）只观测实耗，
 * 从不返还调用次数。
 *
 * submit 的确定顺序（design.md §2.3）：
 *   1. 入口校验 gate / 实体 / 任务类型 / 输入大小，捕获工作戳
 *   2. 同步检查已恢复窗口 + 本地槽：能执行者标记 preparing，**从此占三并发槽**；
 *      主线程同步改状态，无 await 夹在检查与标记中间
 *   3. preparing 组装输入（context_budget_failure 在 reserve 前返回并释放槽）
 *   4. 进入全局 admission 临界区，再查 gate / 戳 / 全部窗口 / 槽所有权
 *   5. preparing → reserving，追加完整 reserve 并 fsync（失败 → 账本 unhealthy，不调用）
 *   6. reserve 提交后再查 gate / 戳 / 超时，把许可交给 Gateway.invoke
 *   7. 整体解析 / 校验一次，追加 settle 并 fsync；调用次数始终 1
 *   8. 交回结果
 *   9. 恰好一次完成与释放槽位
 */

import { randomUUID } from 'node:crypto';

import { attachInternalCapturedReasoning, WispError } from '../kernel/errors.js';
import type { Clock } from '../kernel/clock.js';
import type { Gate } from '../kernel/gate.js';
import type { FaultController } from '../kernel/faults.js';
import type {
  QuotaLedger,
  ReserveRecord,
  SettleResultCode,
  TaskType,
  Usage,
} from '../kernel/quota-ledger.js';
import { isValidUsage } from '../kernel/quota-ledger.js';
import type { SchedulerPolicy } from '../kernel/policy.js';
import type {
  GatewayRegistry,
  GatewayResult,
  LlmMessage,
  LlmStreamDelta,
  ReasoningEffort,
  StopReason,
  ToolCall,
  ToolChoice,
  ToolSchema,
} from '../provider/index.js';
import { AbortError, GatewayTemporaryError } from '../provider/index.js';
import type { LlmCallPurpose } from '@wisp/plugin-api';
import { METER } from './prompt.js';
import type { PromptAssembly } from './prompt.js';

export const MINUTE_MS = 60_000;
export const HOUR_MS = 3_600_000;
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 120_000;

export type SchedulerLane = 'foreground' | 'background';

export interface WorkStamp {
  readonly bootId: string;
  readonly entityId: string;
  readonly runEpoch: number;
  readonly controlEpoch: number;
  readonly configVersion: number;
  readonly personaFingerprint: string;
  readonly session: null;
}

export interface EntityPolicy {
  readonly maxConcurrent: number;
  readonly backgroundMaxConcurrent?: number;
  readonly requestsPerMinute: number;
  readonly requestsPerHour: number;
}

/**
 * 归一化后的调度提示词载荷（支持原生 Tool Calling 的完整 `LlmMessage[]`，同时
 * 保留 `segments` / `totalUnits` / `maxInputTokens` 以 100% 兼容既有调用方）。
 */
export interface SchedulerPromptAssembly {
  readonly messages: readonly LlmMessage[];
  readonly segments: readonly PromptAssembly['segments'][number][];
  readonly totalUnits: number;
  readonly maxInputTokens: number;
  readonly estimatedInputTokens?: number;
  readonly meter?: string;
}

/**
 * 多步工具循环可返回的精简提示词载荷（无需构造旧版 8 段 `segments`）。
 */
export interface MinimalPromptPayload {
  readonly messages: readonly LlmMessage[];
  readonly estimatedInputTokens: number;
  readonly meter?: string;
  readonly totalUnits?: number;
  readonly segments?: readonly PromptAssembly['segments'][number][];
  readonly maxInputTokens?: number;
}

export type SchedulablePrompt =
  | PromptAssembly
  | SchedulerPromptAssembly
  | MinimalPromptPayload;

export interface SubmitRequest {
  readonly entityId: string;
  readonly taskType: TaskType;
  /** 调度并发泳道：默认 `'foreground'`；`'background'` 独立占后台槽并在前台等待时主动退让。 */
  readonly lane?: SchedulerLane;
  /** 允许 `'background'` 泳道提交 `'idle'` 任务（前台 `idle` 仍严格抛 `TASK_DISABLED`）。 */
  readonly allowBackgroundIdle?: boolean;
  /** 标记当前提交为活跃多步回合的续步（step > 0 或收束步），排队时绕过 `#waitingUser` / `#latestExternal`，走专用 `#pendingContinuations` FIFO。 */
  readonly continuationOfTurn?: boolean;
  readonly providerId: string;
  readonly modelId: string;
  readonly rootId: string | null;
  readonly stamp: WorkStamp;
  readonly entityPolicy: EntityPolicy;
  readonly contextWindowTokens: number;
  readonly maxInputTokens: number;
  /** 输出上限。`null` = 不传，由服务端决定。 */
  readonly maxOutputTokens: number | null;
  readonly reasoningEffort?: ReasoningEffort | null;
  readonly timeoutMs: number | null;
  /** Optional per-step streaming idle/stall timeout in ms (reset on headers / stream chunks). */
  readonly streamIdleTimeoutMs?: number;
  /** 原生 Tool Calling 可见工具 Schema（可选）。 */
  readonly tools?: readonly ToolSchema[];
  /** 原生 Tool Calling 选择策略（可选）。 */
  readonly toolChoice?: ToolChoice;
  /** 组装输入；在 admission 之前执行。必须自己处理预算，抛 CONTEXT_BUDGET_FAILURE。 */
  readonly assemble: () => Promise<SchedulablePrompt>;
  /** 结果提交前对当前工作戳的最终校验（halt / 暂停 / 迟到判定）。 */
  readonly validateStamp: () => void;
  /**
   * 调用用途（`'main'` / `'subagent'` / `'memory-distill'` / `'reflection'`）。
   *
   * 只透传给网关：后台辅助循环要用它跟主对话的追踪链隔离。
   * 省略时按「未声明」处理，既有调用点行为不变。
   */
  readonly purpose?: LlmCallPurpose;
  /** 可选实时流式增量观测回调（仅只读透传至网关，不影响计费与结算）。 */
  readonly onDelta?: (delta: LlmStreamDelta) => void;
}

export interface ScheduledResult {
  readonly requestId: string;
  readonly resultCode: SettleResultCode;
  readonly rawText: string | null;
  readonly toolCalls?: readonly ToolCall[];
  readonly stopReason?: StopReason;
  readonly usage: Usage | null;
  readonly prompt: SchedulerPromptAssembly | null;
  readonly settledAtMs: number;
  /**
   * 提供商原生思考过程（只读观测）。
   *
   * 只有网关真的返回了非空片段时才出现；调度层不做任何加工、不参与结算、
   * 不进账本，纯粹转交给上层决定是否落盘（见 `EntityLoopRunnerDeps.shouldCaptureReasoning`）。
   */
  readonly reasoning?: string | null;
  readonly reasoningSignature?: string | null;
}

export interface RequestState {
  readonly requestId: string;
  state: 'preparing' | 'reserving' | 'inflight' | 'queued' | 'finished' | 'cancelled' | 'rejected';
  readonly entityId: string;
  readonly taskType: TaskType;
  readonly createdAtMs: number;
  readonly expiresAtMs: number | null;
  resultCode: SettleResultCode | null;
}

interface SlotHold {
  readonly requestId: string;
  readonly entityId: string;
  readonly providerId: string;
  readonly taskType: TaskType;
  readonly lane: SchedulerLane;
}

interface AdmissionTicket {
  readonly entityId: string;
  readonly providerId: string;
}

export interface SchedulerDeps {
  readonly policy: SchedulerPolicy;
  readonly ledger: QuotaLedger;
  readonly clock: Clock;
  readonly gate: Gate;
  readonly registry: GatewayRegistry;
  readonly faults?: FaultController | undefined;
  readonly bootId: string;
  /** 提交结果前对「工作戳仍然有效」的最终判定；由内核注入。 */
  readonly isCurrentStamp: (stamp: WorkStamp) => { readonly ok: boolean; readonly reason?: string };
}

export class QuotaExceededError extends WispError {
  constructor(
    message: string,
    data: { readonly scope: string; readonly retryAtMs: number },
  ) {
    super('QUOTA_EXHAUSTED', message, data);
  }
}

export class GlobalScheduler {
  readonly #deps: SchedulerDeps;
  readonly #holds = new Map<string, SlotHold>();
  readonly #requests = new Map<string, RequestState>();
  readonly #waitingUser = new Map<
    string,
    {
      readonly requestId: string;
      readonly providerId: string;
      readonly expiresAtMs: number;
      readonly turnManaged: boolean;
      readonly inboxManaged?: boolean;
      waking?: boolean;
      run: () => void;
      resolveTurn?: () => void;
      rejectDone: (err: unknown) => void;
      readonly timer: NodeJS.Timeout | undefined;
    }
  >();
  readonly #turnInboxRequests = new Map<
    string,
    {
      readonly requestId: string;
      readonly entityId: string;
      readonly providerId: string;
      readonly taskType: 'user' | 'external';
      readonly expiresAtMs: number | null;
      readonly timer: NodeJS.Timeout | null;
      readonly onCancel: ((requestId: string) => void) | undefined;
      readonly resolveTurn: () => void;
      readonly rejectDone: (err: unknown) => void;
    }
  >();
  readonly #latestExternal = new Map<
    string,
    {
      readonly requestId: string;
      readonly providerId: string;
      readonly turnManaged: boolean;
      waking?: boolean;
      bump: (err?: unknown) => void;
      resolveTurn?: () => void;
      run: () => void;
    }
  >();
  readonly #pendingContinuations: Array<{
    readonly requestId: string;
    readonly entityId: string;
    readonly providerId: string;
    readonly lane: SchedulerLane;
    readonly entityPolicy: EntityPolicy;
    waking: boolean;
    settled: boolean;
    run: () => void;
    rejectDone: (err: unknown) => void;
  }> = [];
  readonly #forwardedRequestId = new Map<string, string>();
  readonly #rejectionCounts = new Map<string, number>();
  readonly #cancelCount = { value: 0 };
  readonly #actualGatewayCalls = { value: 0 };
  readonly #aborts = new Map<string, AbortController>();

  /** 上次观察到的账本时间：时间不倒退。 */
  #lastObservedLedgerTimeMs = 0;
  #admissionLock: Promise<void> = Promise.resolve();

  constructor(deps: SchedulerDeps) {
    this.#deps = deps;
    this.#lastObservedLedgerTimeMs = deps.ledger.lastObservedRecordAtMs;
  }

  // -------------------------------------------------------------------------
  // 时间
  // -------------------------------------------------------------------------

  /** 有效账本时间 t = max(rawNow, lastObservedLedgerTime)。 */
  ledgerNow(): number {
    const raw = this.#deps.clock.wallNow();
    const t = Math.max(raw, this.#lastObservedLedgerTimeMs);
    if (raw < this.#lastObservedLedgerTimeMs) {
      // 时钟倒退只冻结逻辑时间，不退款
      this.#lastObservedLedgerTimeMs = t;
      return t;
    }
    this.#lastObservedLedgerTimeMs = t;
    return t;
  }

  /** 推进观察到的账本时间（例如刚写入的记录）。 */
  observeLedgerTime(ms: number): void {
    if (ms > this.#lastObservedLedgerTimeMs) this.#lastObservedLedgerTimeMs = ms;
  }

  // -------------------------------------------------------------------------
  // 窗口
  // -------------------------------------------------------------------------

  #activeReserves(windowMs: number, t: number): readonly ReserveRecord[] {
    const out: ReserveRecord[] = [];
    for (const r of this.#deps.ledger.snapshot().reserves) {
      if (r.chargeAtMs > t - windowMs && r.chargeAtMs <= t) out.push(r);
    }
    return out;
  }

  #globalUsed(windowMs: number, t: number): number {
    return this.#activeReserves(windowMs, t).length;
  }

  #entityUsed(entityId: string, windowMs: number, t: number): number {
    let n = 0;
    for (const r of this.#activeReserves(windowMs, t)) {
      if (r.entityId === entityId) n += 1;
    }
    return n;
  }

  #providerUsed(providerId: string, windowMs: number, t: number): number {
    let n = 0;
    for (const r of this.#activeReserves(windowMs, t)) {
      if (r.providerId === providerId) n += 1;
    }
    return n;
  }

  #taskUsed(taskType: TaskType, windowMs: number, t: number): number {
    let n = 0;
    for (const r of this.#activeReserves(windowMs, t)) {
      if (r.taskType === taskType) n += 1;
    }
    return n;
  }

  #tokenUsed(t: number): number {
    let sum = 0;
    for (const r of this.#activeReserves(HOUR_MS, t)) {
      const settle = this.#deps.ledger.settleOf(r.requestId);
      if (settle !== undefined && settle.usage !== null && isValidUsage(settle.usage)) {
        sum += settle.usage.inputTokens + settle.usage.outputTokens;
      } else {
        sum += r.reservedInputTokens + r.reservedOutputTokens;
      }
    }
    return sum;
  }

  #concurrentGlobal(): number {
    return this.#holds.size;
  }

  #concurrentEntity(entityId: string, lane?: SchedulerLane): number {
    let n = 0;
    for (const hold of this.#holds.values()) {
      if (hold.entityId !== entityId) continue;
      if (lane !== undefined && hold.lane !== lane) continue;
      n += 1;
    }
    return n;
  }

  #concurrentProvider(providerId: string): number {
    let n = 0;
    for (const hold of this.#holds.values()) if (hold.providerId === providerId) n += 1;
    return n;
  }

  /**
   * 计算「最早足以腾出名额」的时刻；同时耗尽多维时取让全部条件满足的时刻。
   * 返回 null 表示窗口维度本身没有超额（只有并发暂满）。
   */
  #computeRetryAt(input: {
    readonly entityId: string;
    readonly providerId: string;
    readonly taskType: TaskType;
    readonly entityPolicy: EntityPolicy;
    readonly t: number;
  }): { readonly exhausted: boolean; readonly retryAtMs: number; readonly scope: string } {
    const { policy } = this.#deps;
    const t = input.t;
    const candidates: number[] = [];
    let exhausted = false;
    const scopes: string[] = [];

    /**
     * 检查一个维度：limit 与窗口 + 一个「哪些 reserve 算这个维度」的谓词。
     * 恢复时刻 = 腾出 (used - limit + 1) 个名额所需的第 need 早到期时刻 + 窗口。
     */
    const checkDimension = (
      limit: number | null,
      windowMs: number,
      matches: (r: ReserveRecord) => boolean,
      scope: string,
    ): void => {
      if (limit === null) return;
      const inWindow = this.#deps.ledger
        .snapshot()
        .reserves.filter((r) => r.chargeAtMs > t - windowMs && r.chargeAtMs <= t)
        .filter(matches)
        .sort((a, b) => a.chargeAtMs - b.chargeAtMs);

      const used = inWindow.length;
      if (used < limit) return;
      exhausted = true;
      scopes.push(scope);

      const need = used - limit + 1;
      const pivot = inWindow[need - 1];
      if (pivot !== undefined) candidates.push(pivot.chargeAtMs + windowMs);
    };

    /**
     * 限频只约束「实体**自己主动发起**」的任务，不约束用户/外部触发引起的调用。
     *
     * 为什么这样分：用户说一句话，模型为了完成它可能内部要跑很多次调用
     * （多轮工具调用、自我修正、分步推理）。这个次数**无法预先给定** ——
     * 用户说了"帮我查一下这个"，可能需要 8 次调用才能收尾。
     * 按「每次 model 调用」计数的限频会把它卡在半路，等于让模型没法工作。
     *
     * 真正需要防的是失控循环：实体自己给自己发消息（peer）、空闲时自触发（idle）。
     * 这两类是**实体主动发起**的，频率独立于用户输入，才该限。
     *
     * 所以：
     *   - user / external：不查请求条数限额（并发槽仍生效，见 slots 部分）
     *   - peer / idle：查各自的 taskType 限额
     */
    const selfInitiated = input.taskType === 'peer' || input.taskType === 'idle';

    if (selfInitiated) {
      checkDimension(
        policy.global.requestsPerMinute,
        MINUTE_MS,
        () => true,
        'global-minute',
      );
      checkDimension(
        policy.global.requestsPerHour,
        HOUR_MS,
        () => true,
        'global-hour',
      );
      checkDimension(
        input.entityPolicy.requestsPerMinute,
        MINUTE_MS,
        (r) => r.entityId === input.entityId,
        'entity-minute',
      );
      checkDimension(
        input.entityPolicy.requestsPerHour,
        HOUR_MS,
        (r) => r.entityId === input.entityId,
        'entity-hour',
      );

      // 任务类型子额度只约束它自己的类型，不能拿 peer 的余额去勒住 idle
      if (input.taskType === 'peer') {
        checkDimension(
          policy.taskTypes.peer.requestsPerHour,
          HOUR_MS,
          (r) => r.taskType === 'peer',
          'task-peer-hour',
        );
      } else {
        checkDimension(
          policy.taskTypes.idle.requestsPerHour,
          HOUR_MS,
          (r) => r.taskType === 'idle',
          'task-idle-hour',
        );
      }
    }

    if (policy.global.tokensPerHour !== null) {
      const budget = policy.global.tokensPerHour;
      const inWindow = this.#deps.ledger
        .snapshot()
        .reserves.filter((r) => r.chargeAtMs > t - HOUR_MS && r.chargeAtMs <= t)
        .sort((a, b) => a.chargeAtMs - b.chargeAtMs);

      let used = 0;
      for (const r of inWindow) {
        const settle = this.#deps.ledger.settleOf(r.requestId);
        used +=
          settle !== undefined && settle.usage !== null && isValidUsage(settle.usage)
            ? settle.usage.inputTokens + settle.usage.outputTokens
            : r.reservedInputTokens + r.reservedOutputTokens;
      }

      if (used >= budget) {
        exhausted = true;
        scopes.push('global-tokens');
        // 预算恢复时间仍以对应 reserve 的 chargeAtMs 为锚
        let acc = 0;
        for (const r of inWindow) {
          const settle = this.#deps.ledger.settleOf(r.requestId);
          const cost =
            settle !== undefined && settle.usage !== null && isValidUsage(settle.usage)
              ? settle.usage.inputTokens + settle.usage.outputTokens
              : r.reservedInputTokens + r.reservedOutputTokens;
          acc += cost;
          if (used - acc < budget) {
            candidates.push(r.chargeAtMs + HOUR_MS);
            break;
          }
        }
      }
    }

    if (!exhausted) return { exhausted: false, retryAtMs: 0, scope: '' };
    const retryAtMs =
      candidates.length === 0
        ? t + MINUTE_MS
        : Math.max(...candidates, t);
    return { exhausted, retryAtMs, scope: scopes.join('+') };
  }

  #bumpRejection(reason: string): void {
    this.#rejectionCounts.set(reason, (this.#rejectionCounts.get(reason) ?? 0) + 1);
  }

  // -------------------------------------------------------------------------
  // 提交
  // -------------------------------------------------------------------------

  #shouldYieldBackgroundPriority(input: {
    readonly lane: SchedulerLane;
    readonly taskType: TaskType;
    readonly providerId: string;
    readonly continuationOfTurn: boolean;
    readonly alreadyHoldsSlot: boolean;
  }): boolean {
    if (input.lane !== 'background' && input.taskType !== 'memory-distill') {
      return false;
    }
    // 多步后台回合续步绝不因 priority-yield 废弃已积累工作；并发满时入 #pendingContinuations 等槽。
    if (input.continuationOfTurn) {
      return false;
    }
    const hasForegroundWaiter =
      this.#waitingUser.size > 0 ||
      this.#latestExternal.size > 0 ||
      this.#hasForegroundInboxWaiters() ||
      this.#pendingContinuations.some((c) => c.lane === 'foreground');
    if (!hasForegroundWaiter) {
      return false;
    }
    if (input.taskType === 'idle' || input.taskType === 'memory-distill') {
      return true;
    }
    if (this.#waitingUser.size > 0) {
      return true;
    }
    const providerLimit =
      this.#deps.policy.providers[input.providerId]?.maxConcurrent ??
      this.#deps.policy.providerDefaults.maxConcurrent;
    const offset = input.alreadyHoldsSlot ? 0 : 1;
    const nextGlobal = this.#concurrentGlobal() + offset;
    const nextProvider = this.#concurrentProvider(input.providerId) + offset;
    return nextGlobal >= this.#deps.policy.global.maxConcurrent || nextProvider >= providerLimit;
  }

  /**
   * 同步入口：返回 requestId 与终态 promise。
   * 抛错表示入口即被拒（KERNEL_HALTED / QUOTA_EXHAUSTED / WAIT_SLOT_OCCUPIED / TASK_DISABLED）。
   */
  submit(request: SubmitRequest): {
    readonly requestId: string;
    readonly state: 'started' | 'queued';
    readonly expiresAtMs: number | null;
    readonly done: Promise<ScheduledResult>;
  } {
    const t = this.ledgerNow();
    const requestId = randomUUID();

    // --- 步骤 1：入口校验（全部同步） ---
    this.#deps.gate.assertAdmitting('scheduler.submit');

    const lane: SchedulerLane = request.lane ?? 'foreground';

    if (
      request.taskType === 'idle' &&
      !(lane === 'background' && request.allowBackgroundIdle === true)
    ) {
      this.#bumpRejection('TASK_DISABLED');
      throw new WispError('TASK_DISABLED', '第 0 步不开放 idle 任务', {
        taskType: 'idle',
      });
    }

    const gateway = this.#deps.registry.resolve(request.providerId);
    if (gateway === undefined) {
      this.#bumpRejection('PROVIDER_UNKNOWN');
      throw new WispError(
        'ENTITY_UNAVAILABLE',
        `未知 providerId：${request.providerId}（只解析已注入的 stub 提供商）`,
        { providerId: request.providerId },
      );
    }

    // 窗口硬限：耗尽立即拒绝，不进入等待
    const retry = this.#computeRetryAt({
      entityId: request.entityId,
      providerId: request.providerId,
      taskType: request.taskType,
      entityPolicy: request.entityPolicy,
      t,
    });
    if (retry.exhausted) {
      this.#bumpRejection('QUOTA_EXHAUSTED');
      throw new QuotaExceededError(
        `额度已耗尽（${retry.scope}），最早 ${retry.retryAtMs} 恢复`,
        { scope: retry.scope, retryAtMs: retry.retryAtMs },
      );
    }

    // --- 步骤 2：同步检查本地并发槽，能执行就先占住 ---
    // background / memory-distill 为低优先级后台任务：idle / memory-distill 对前台等待无条件退让；
    // 明确发起的后台子 Agent 仅在起始步且用户等待或无并发余量时退让，有余量则前后台真并行
    if (
      this.#shouldYieldBackgroundPriority({
        lane,
        taskType: request.taskType,
        providerId: request.providerId,
        continuationOfTurn: request.continuationOfTurn === true,
        alreadyHoldsSlot: false,
      })
    ) {
      this.#bumpRejection('CONCURRENCY_FULL');
      throw new WispError(
        'QUOTA_EXHAUSTED',
        `当前存在待处理用户或外部任务，低优先级 ${lane === 'background' ? 'background' : request.taskType} 任务退让`,
        { scope: 'priority-yield', retryAtMs: t + 1000 },
      );
    }

    const entitySlotFree =
      lane === 'background'
        ? this.#concurrentEntity(request.entityId, 'background') <
          (request.entityPolicy.backgroundMaxConcurrent ?? 1)
        : this.#concurrentEntity(request.entityId, 'foreground') < request.entityPolicy.maxConcurrent;

    const slotsFree =
      this.#concurrentGlobal() < this.#deps.policy.global.maxConcurrent &&
      this.#concurrentProvider(request.providerId) <
        (this.#deps.policy.providers[request.providerId]?.maxConcurrent ??
          this.#deps.policy.providerDefaults.maxConcurrent) &&
      entitySlotFree;

    if (!slotsFree) {
      // R2-F3: 活跃多步回合的续步（step > 0 或收束步）绝不读写/碰撞 #waitingUser 或 #latestExternal，
      // 进入独立 #pendingContinuations FIFO，在并发槽释放时优先于新回合等待槽唤醒。
      if (request.continuationOfTurn === true) {
        let resolveOuter: (value: ScheduledResult) => void = () => undefined;
        let rejectOuter: (err: unknown) => void = () => undefined;
        const contEntry: {
          readonly requestId: string;
          readonly entityId: string;
          readonly providerId: string;
          readonly lane: SchedulerLane;
          readonly entityPolicy: EntityPolicy;
          waking: boolean;
          settled: boolean;
          run: () => void;
          rejectDone: (err: unknown) => void;
        } = {
          requestId,
          entityId: request.entityId,
          providerId: request.providerId,
          lane,
          entityPolicy: request.entityPolicy,
          waking: false,
          settled: false,
          run: () => undefined,
          rejectDone: () => undefined,
        };
        const done = new Promise<ScheduledResult>((resolve, reject) => {
          resolveOuter = (val) => {
            if (contEntry.settled) return;
            contEntry.settled = true;
            resolve(val);
          };
          rejectOuter = (err) => {
            if (contEntry.settled) return;
            contEntry.settled = true;
            reject(err);
          };
        });
        contEntry.rejectDone = rejectOuter;
        contEntry.run = () => {
          const idx = this.#pendingContinuations.indexOf(contEntry);
          if (idx >= 0) {
            this.#pendingContinuations.splice(idx, 1);
          }
          if (contEntry.settled) {
            this.#wakeWaiters();
            return;
          }
          const reqState = this.#requests.get(requestId);
          if (reqState?.state === 'cancelled') {
            rejectOuter(
              new WispError('KERNEL_HALTED', '多步续步请求已取消', {
                entityId: request.entityId,
                requestId,
              }),
            );
            this.#wakeWaiters();
            return;
          }
          try {
            const s = this.submit(request);
            this.#forwardedRequestId.set(requestId, s.requestId);
            void s.done.then(
              (val) => {
                this.#forwardedRequestId.delete(requestId);
                this.completeTurnWaitRequest(requestId, 'finished', 'ok');
                resolveOuter(val);
              },
              (err) => {
                this.#forwardedRequestId.delete(requestId);
                this.completeTurnWaitRequest(requestId, 'cancelled', 'cancelled');
                rejectOuter(err);
              },
            );
          } catch (err: unknown) {
            this.completeTurnWaitRequest(requestId, 'cancelled', 'cancelled');
            rejectOuter(err);
            this.#wakeWaiters();
          }
        };

        this.#pendingContinuations.push(contEntry);
        this.#requests.set(requestId, {
          requestId,
          state: 'queued',
          entityId: request.entityId,
          taskType: request.taskType,
          createdAtMs: t,
          expiresAtMs: null,
          resultCode: null,
        });
        return { requestId, state: 'queued', expiresAtMs: null, done };
      }

      // 并发暂满：按任务类型决定等待 / 覆盖 / 直接失败（仅 foreground 任务可使用前台等待槽）
      if (lane === 'foreground' && request.taskType === 'user') {
        const existing = this.#waitingUser.get(request.entityId);
        if (existing !== undefined) {
          this.#bumpRejection('WAIT_SLOT_OCCUPIED');
          throw new WispError(
            'WAIT_SLOT_OCCUPIED',
            '该实体已有 1 条等待中的用户消息',
            { entityId: request.entityId, expiresAtMs: existing.expiresAtMs },
          );
        }
        const expiresAtMs = t + this.#deps.policy.waiting.userTtlMs;
        let resolver: (() => void) | null = null;
        let settled = false;
        let resolveOuter: (value: ScheduledResult) => void = () => undefined;
        let rejectOuter: (err: unknown) => void = () => undefined;
        const done = new Promise<ScheduledResult>((resolve, reject) => {
          resolveOuter = (val) => {
            if (settled) return;
            settled = true;
            resolve(val);
          };
          rejectOuter = (err) => {
            if (settled) return;
            settled = true;
            reject(err);
          };
          resolver = () => {
            if (settled) return;
            const reqState = this.#requests.get(requestId);
            const current = this.#waitingUser.get(request.entityId);
            if (
              reqState?.state === 'cancelled' ||
              current === undefined ||
              current.requestId !== requestId
            ) {
              rejectOuter(
                new WispError('KERNEL_HALTED', '等待槽请求已取消', {
                  entityId: request.entityId,
                  requestId,
                }),
              );
              this.#wakeWaiters();
              return;
            }
            this.#waitingUser.delete(request.entityId);
            if (current.timer !== undefined) clearTimeout(current.timer);
            this.#syncInboxWaitingSlot(request.entityId);
            try {
              const s = this.submit(request);
              this.#forwardedRequestId.set(requestId, s.requestId);
              void s.done.then(
                (val) => {
                  this.#forwardedRequestId.delete(requestId);
                  this.completeTurnWaitRequest(requestId, 'finished', 'ok');
                  resolveOuter(val);
                },
                (err) => {
                  this.#forwardedRequestId.delete(requestId);
                  this.completeTurnWaitRequest(requestId, 'cancelled', 'cancelled');
                  rejectOuter(err);
                },
              );
            } catch (err) {
              this.completeTurnWaitRequest(requestId, 'cancelled', 'cancelled');
              rejectOuter(err);
              this.#wakeWaiters();
            }
          };
        });
        const timer = setTimeout(() => {
          const current = this.#waitingUser.get(request.entityId);
          if (current !== undefined && current.requestId === requestId) {
            this.#waitingUser.delete(request.entityId);
            this.#syncInboxWaitingSlot(request.entityId);
          }
          this.#bumpRejection('REQUEST_TIMEOUT');
          const state = this.#requests.get(requestId);
          if (state !== undefined) {
            state.state = 'cancelled';
            state.resultCode = 'timeout';
          }
          rejectOuter(
            new WispError('REQUEST_TIMEOUT', '用户等待槽超时', {
              entityId: request.entityId,
              requestId,
            }),
          );
          this.#wakeWaiters();
        }, this.#deps.policy.waiting.userTtlMs);
        timer.unref?.();
        this.#waitingUser.set(request.entityId, {
          requestId,
          providerId: request.providerId,
          expiresAtMs,
          turnManaged: false,
          waking: false,
          run: resolver ?? (() => undefined),
          rejectDone: rejectOuter,
          timer,
        });
        this.#requests.set(requestId, {
          requestId,
          state: 'queued',
          entityId: request.entityId,
          taskType: request.taskType,
          createdAtMs: t,
          expiresAtMs,
          resultCode: null,
        });
        return { requestId, state: 'queued', expiresAtMs, done };
      }

      if (lane === 'foreground' && request.taskType === 'external') {
        // 每实体 1 个 latest 槽，新覆盖旧并记录 superseded。
        //
        // 关键：**不在 Promise 执行器里同步重入 submit()**。实体槽仍满时重入会再次
        // 走这个分支 → 再同步重入 → 无限递归爆栈（P1-1 已实测 RangeError）。
        // latest 槽只登记"待办"，真正的提交由 #releaseHold 在槽释放后
        // 经 queueMicrotask 唤醒（与 waitingUser 同构，不重入当前栈）。
        const previous = this.#latestExternal.get(request.entityId);
        if (previous !== undefined) {
          this.#bumpRejection('SUPERSEDED');
          const prevState = this.#requests.get(previous.requestId);
          if (prevState !== undefined) {
            prevState.state = 'cancelled';
            prevState.resultCode = 'cancelled';
          }
          previous.bump();
        }

        let settled = false;
        let resolveOuter: (value: ScheduledResult) => void = () => undefined;
        let rejectOuter: (err: unknown) => void = () => undefined;
        const done = new Promise<ScheduledResult>((resolve, reject) => {
          resolveOuter = (val) => {
            if (settled) return;
            settled = true;
            resolve(val);
          };
          rejectOuter = (err) => {
            if (settled) return;
            settled = true;
            reject(err);
          };
        });

        const bump = (err?: unknown): void => {
          rejectOuter(
            err ??
              new WispError('SUPERSEDED', '外部事件被更新的事件覆盖', {
                entityId: request.entityId,
              }),
          );
        };

        const run = (): void => {
          if (settled) return;
          // 槽释放后被唤醒时才真正提交；若期间已被覆盖 / 取消则不再提交
          const reqState = this.#requests.get(requestId);
          if (reqState?.state === 'cancelled') {
            bump(
              new WispError('KERNEL_HALTED', '外部等待请求已取消', {
                entityId: request.entityId,
                requestId,
              }),
            );
            this.#wakeWaiters();
            return;
          }
          const slot = this.#latestExternal.get(request.entityId);
          if (slot === undefined || slot.requestId !== requestId) {
            bump();
            this.#wakeWaiters();
            return;
          }
          this.#latestExternal.delete(request.entityId);
          try {
            const s = this.submit(request);
            this.#forwardedRequestId.set(requestId, s.requestId);
            void s.done.then(
              (val) => {
                this.#forwardedRequestId.delete(requestId);
                this.completeTurnWaitRequest(requestId, 'finished', 'ok');
                resolveOuter(val);
              },
              (err) => {
                this.#forwardedRequestId.delete(requestId);
                this.completeTurnWaitRequest(requestId, 'cancelled', 'cancelled');
                rejectOuter(err);
              },
            );
          } catch (err: unknown) {
            this.completeTurnWaitRequest(requestId, 'cancelled', 'cancelled');
            rejectOuter(err);
            this.#wakeWaiters();
          }
        };

        this.#latestExternal.set(request.entityId, {
          requestId,
          providerId: request.providerId,
          turnManaged: false,
          waking: false,
          bump,
          run,
        });
        this.#requests.set(requestId, {
          requestId,
          state: 'queued',
          entityId: request.entityId,
          taskType: request.taskType,
          createdAtMs: t,
          expiresAtMs: null,
          resultCode: null,
        });
        return { requestId, state: 'queued', expiresAtMs: null, done };
      }

      // peer initial / connectivity-test / retry / background：不等待
      this.#bumpRejection('CONCURRENCY_FULL');
      throw new WispError(
        'QUOTA_EXHAUSTED',
        `并发暂满，${request.taskType} 任务不等待`,
        { scope: 'concurrency', retryAtMs: t + 1000 },
      );
    }

    // 占住三个并发槽（同步，不 await）
    this.#holds.set(requestId, {
      requestId,
      entityId: request.entityId,
      providerId: request.providerId,
      taskType: request.taskType,
      lane,
    });
    this.#requests.set(requestId, {
      requestId,
      state: 'preparing',
      entityId: request.entityId,
      taskType: request.taskType,
      createdAtMs: t,
      expiresAtMs: null,
      resultCode: null,
    });

    const done = this.#runPipeline(requestId, request, gateway);
    return { requestId, state: 'started', expiresAtMs: null, done };
  }

  /**
   * 为 `EntityLoopRunner` 登记回合级前台等待槽（F2 回合级互斥与调度器等待槽统一协调）。
   *
   * 执行与 `submit()` 一致的同步准入校验（gate / idle / provider / 窗口限额），
   * 并登记到 `#waitingUser` / `#latestExternal` 中（标记 `turnManaged: true`），
   * 使 `slots.waitingUser`、`slots.latestExternal`、`WAIT_SLOT_OCCUPIED`、`SUPERSEDED`、
   * `userTtlMs` 超时、`priority-yield` 退让与 `clearWaitingSlots`/`cancel*` 保持全局一致，
   * 同时避免单步 LLM 释放 hold 时提前唤醒下一回合。
   */
  enqueueTurnWaitSlot(input: {
    readonly entityId: string;
    readonly taskType: TaskType;
    readonly providerId: string;
    readonly entityPolicy: EntityPolicy;
  }): {
    readonly requestId: string;
    readonly expiresAtMs: number | null;
    readonly done: Promise<void>;
  } {
    const t = this.ledgerNow();
    const requestId = randomUUID();

    this.#deps.gate.assertAdmitting('scheduler.enqueueTurnWaitSlot');

    if (input.taskType === 'idle') {
      this.#bumpRejection('TASK_DISABLED');
      throw new WispError('TASK_DISABLED', '第 0 步不开放 idle 任务', {
        taskType: 'idle',
      });
    }

    const gateway = this.#deps.registry.resolve(input.providerId);
    if (gateway === undefined) {
      this.#bumpRejection('PROVIDER_UNKNOWN');
      throw new WispError(
        'ENTITY_UNAVAILABLE',
        `未知 providerId：${input.providerId}（只解析已注入的 stub 提供商）`,
        { providerId: input.providerId },
      );
    }

    const retry = this.#computeRetryAt({
      entityId: input.entityId,
      providerId: input.providerId,
      taskType: input.taskType,
      entityPolicy: input.entityPolicy,
      t,
    });
    if (retry.exhausted) {
      this.#bumpRejection('QUOTA_EXHAUSTED');
      throw new QuotaExceededError(
        `额度已耗尽（${retry.scope}），最早 ${retry.retryAtMs} 恢复`,
        { scope: retry.scope, retryAtMs: retry.retryAtMs },
      );
    }

    if (input.taskType === 'user') {
      const existing = this.#waitingUser.get(input.entityId);
      if (existing !== undefined) {
        this.#bumpRejection('WAIT_SLOT_OCCUPIED');
        throw new WispError(
          'WAIT_SLOT_OCCUPIED',
          '该实体已有 1 条等待中的用户消息',
          { entityId: input.entityId, expiresAtMs: existing.expiresAtMs },
        );
      }

      const expiresAtMs = t + this.#deps.policy.waiting.userTtlMs;
      let settled = false;
      let resolveOuter: () => void = () => undefined;
      let rejectOuter: (err: unknown) => void = () => undefined;
      const done = new Promise<void>((resolve, reject) => {
        resolveOuter = () => {
          if (settled) return;
          settled = true;
          resolve();
        };
        rejectOuter = (err) => {
          if (settled) return;
          settled = true;
          reject(err);
        };
      });

      const timer = setTimeout(() => {
        const current = this.#waitingUser.get(input.entityId);
        if (current !== undefined && current.requestId === requestId) {
          this.#waitingUser.delete(input.entityId);
          this.#syncInboxWaitingSlot(input.entityId);
        }
        this.#bumpRejection('REQUEST_TIMEOUT');
        const state = this.#requests.get(requestId);
        if (state !== undefined) {
          state.state = 'cancelled';
          state.resultCode = 'timeout';
        }
        rejectOuter(
          new WispError('REQUEST_TIMEOUT', '用户等待槽超时', {
            entityId: input.entityId,
            requestId,
          }),
        );
      }, this.#deps.policy.waiting.userTtlMs);
      timer.unref?.();

      this.#waitingUser.set(input.entityId, {
        requestId,
        providerId: input.providerId,
        expiresAtMs,
        turnManaged: true,
        run: () => undefined,
        resolveTurn: resolveOuter,
        rejectDone: rejectOuter,
        timer,
      });
      this.#requests.set(requestId, {
        requestId,
        state: 'queued',
        entityId: input.entityId,
        taskType: input.taskType,
        createdAtMs: t,
        expiresAtMs,
        resultCode: null,
      });
      return { requestId, expiresAtMs, done };
    }

    if (input.taskType === 'external') {
      const previous = this.#latestExternal.get(input.entityId);
      if (previous !== undefined) {
        this.#bumpRejection('SUPERSEDED');
        const prevState = this.#requests.get(previous.requestId);
        if (prevState !== undefined) {
          prevState.state = 'cancelled';
          prevState.resultCode = 'cancelled';
        }
        previous.bump();
      }

      let settled = false;
      let resolveOuter: () => void = () => undefined;
      let rejectOuter: (err: unknown) => void = () => undefined;
      const done = new Promise<void>((resolve, reject) => {
        resolveOuter = () => {
          if (settled) return;
          settled = true;
          resolve();
        };
        rejectOuter = (err) => {
          if (settled) return;
          settled = true;
          reject(err);
        };
      });

      const bump = (err?: unknown): void => {
        rejectOuter(
          err ??
            new WispError('SUPERSEDED', '外部事件被更新的事件覆盖', {
              entityId: input.entityId,
            }),
        );
      };

      this.#latestExternal.set(input.entityId, {
        requestId,
        providerId: input.providerId,
        turnManaged: true,
        bump,
        resolveTurn: resolveOuter,
        run: () => undefined,
      });
      this.#requests.set(requestId, {
        requestId,
        state: 'queued',
        entityId: input.entityId,
        taskType: input.taskType,
        createdAtMs: t,
        expiresAtMs: null,
        resultCode: null,
      });
      return { requestId, expiresAtMs: null, done };
    }

    this.#bumpRejection('CONCURRENCY_FULL');
    throw new WispError(
      'QUOTA_EXHAUSTED',
      `并发暂满，${input.taskType} 任务不等待`,
      { scope: 'concurrency', retryAtMs: t + 1000 },
    );
  }

  /**
   * 认领并摘除由 `enqueueTurnWaitSlot` 登记的回合级等待槽。
   * 仅在该等待槽仍存活（未超时 / 未被覆盖 / 未被急停或取消）时返回 `true`。
   */
  claimTurnWaitSlot(entityId: string, requestId: string, taskType: 'user' | 'external'): boolean {
    if (taskType === 'user') {
      const waiter = this.#waitingUser.get(entityId);
      if (waiter === undefined || waiter.requestId !== requestId || !waiter.turnManaged) {
        return false;
      }
      this.#waitingUser.delete(entityId);
      if (waiter.timer !== undefined) clearTimeout(waiter.timer);
      this.#syncInboxWaitingSlot(entityId);
      const state = this.#requests.get(requestId);
      if (state !== undefined && state.state === 'queued') {
        state.state = 'preparing';
      }
      waiter.resolveTurn?.();
      return true;
    }

    const latest = this.#latestExternal.get(entityId);
    if (latest === undefined || latest.requestId !== requestId || !latest.turnManaged) {
      return false;
    }
    this.#latestExternal.delete(entityId);
    const state = this.#requests.get(requestId);
    if (state !== undefined && state.state === 'queued') {
      state.state = 'preparing';
    }
    latest.resolveTurn?.();
    return true;
  }

  /**
   * 为 `'main'` 循环步间消息队列登记一条排队等待请求（与单槽 `#waitingUser`/`#latestExternal` 解耦）。
   * - 执行与 `submit()` 一致的准入校验（gate / idle / provider / 窗口限额）。
   * - `'user'` 任务享有 `userTtlMs` 超时并与 `#waitingUser` 保持代表槽位同步（`slots.waitingUser === 1`）。
   * - `'external'` 玩家对话各自独立追踪，不互相 `SUPERSEDED`。
   */
  enqueueTurnInboxSlot(input: {
    readonly entityId: string;
    readonly taskType: 'user' | 'external';
    readonly providerId: string;
    readonly entityPolicy: EntityPolicy;
    readonly onTimeout?: (requestId: string) => void;
    readonly onCancel?: (requestId: string) => void;
  }): {
    readonly requestId: string;
    readonly expiresAtMs: number | null;
    readonly done: Promise<void>;
  } {
    const t = this.ledgerNow();
    const requestId = randomUUID();

    this.#deps.gate.assertAdmitting('scheduler.enqueueTurnInboxSlot');

    const gateway = this.#deps.registry.resolve(input.providerId);
    if (gateway === undefined) {
      this.#bumpRejection('PROVIDER_UNKNOWN');
      throw new WispError(
        'ENTITY_UNAVAILABLE',
        `未知 providerId：${input.providerId}（只解析已注入的 stub 提供商）`,
        { providerId: input.providerId },
      );
    }

    const retry = this.#computeRetryAt({
      entityId: input.entityId,
      providerId: input.providerId,
      taskType: input.taskType,
      entityPolicy: input.entityPolicy,
      t,
    });
    if (retry.exhausted) {
      this.#bumpRejection('QUOTA_EXHAUSTED');
      throw new QuotaExceededError(
        `额度已耗尽（${retry.scope}），最早 ${retry.retryAtMs} 恢复`,
        { scope: retry.scope, retryAtMs: retry.retryAtMs },
      );
    }

    let settled = false;
    let resolveOuter: () => void = () => undefined;
    let rejectOuter: (err: unknown) => void = () => undefined;
    const done = new Promise<void>((resolve, reject) => {
      resolveOuter = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      rejectOuter = (err) => {
        if (settled) return;
        settled = true;
        reject(err);
      };
    });

    const expiresAtMs =
      input.taskType === 'user' ? t + this.#deps.policy.waiting.userTtlMs : null;

    let timer: NodeJS.Timeout | null = null;
    if (input.taskType === 'user') {
      timer = setTimeout(() => {
        const entry = this.#turnInboxRequests.get(requestId);
        if (entry === undefined) return;
        this.#turnInboxRequests.delete(requestId);
        this.#bumpRejection('REQUEST_TIMEOUT');
        const state = this.#requests.get(requestId);
        if (state !== undefined && state.state !== 'finished' && state.state !== 'cancelled') {
          state.state = 'cancelled';
          state.resultCode = 'timeout';
        }
        this.#syncInboxWaitingSlot(input.entityId);
        try {
          input.onTimeout?.(requestId);
        } catch {
          // ignore timeout hook error
        }
        rejectOuter(
          new WispError('REQUEST_TIMEOUT', '用户步间排队消息超时', {
            entityId: input.entityId,
            requestId,
          }),
        );
      }, this.#deps.policy.waiting.userTtlMs);
      timer.unref?.();
    }

    this.#turnInboxRequests.set(requestId, {
      requestId,
      entityId: input.entityId,
      providerId: input.providerId,
      taskType: input.taskType,
      expiresAtMs,
      timer,
      onCancel: input.onCancel,
      resolveTurn: resolveOuter,
      rejectDone: rejectOuter,
    });
    this.#requests.set(requestId, {
      requestId,
      state: 'queued',
      entityId: input.entityId,
      taskType: input.taskType,
      createdAtMs: t,
      expiresAtMs,
      resultCode: null,
    });
    if (input.taskType === 'user') {
      this.#syncInboxWaitingSlot(input.entityId);
    }
    return { requestId, expiresAtMs, done };
  }

  /**
   * 认领并摘除由 `enqueueTurnInboxSlot` 登记的一批步间排队请求。
   * 返回仍存活（未超时 / 未被取消）的 `requestId` 集合。
   */
  claimTurnInboxRequests(entityId: string, requestIds: readonly string[]): string[] {
    const claimed: string[] = [];
    for (const requestId of requestIds) {
      const entry = this.#turnInboxRequests.get(requestId);
      if (entry === undefined || entry.entityId !== entityId) continue;
      this.#turnInboxRequests.delete(requestId);
      if (entry.timer !== null) {
        clearTimeout(entry.timer);
      }
      const state = this.#requests.get(requestId);
      if (state !== undefined && state.state === 'queued') {
        state.state = 'preparing';
      }
      entry.resolveTurn();
      claimed.push(requestId);
    }
    this.#syncInboxWaitingSlot(entityId);
    return claimed;
  }

  #syncInboxWaitingSlot(entityId: string): void {
    let firstUser:
      | {
          readonly requestId: string;
          readonly providerId: string;
          readonly expiresAtMs: number;
        }
      | undefined;
    let maxExpiresAtMs = 0;
    for (const entry of this.#turnInboxRequests.values()) {
      if (entry.entityId !== entityId || entry.taskType !== 'user') continue;
      const exp = entry.expiresAtMs ?? 0;
      if (firstUser === undefined) {
        firstUser = { requestId: entry.requestId, providerId: entry.providerId, expiresAtMs: exp };
      }
      if (exp > maxExpiresAtMs) {
        maxExpiresAtMs = exp;
      }
    }

    const existing = this.#waitingUser.get(entityId);
    if (firstUser === undefined) {
      if (existing !== undefined && existing.inboxManaged === true) {
        this.#waitingUser.delete(entityId);
      }
      return;
    }

    if (existing !== undefined && existing.inboxManaged !== true) {
      // 保留非 inbox 托管的既有等待槽（如直接调用 submit）
      return;
    }

    this.#waitingUser.set(entityId, {
      requestId: firstUser.requestId,
      providerId: firstUser.providerId,
      expiresAtMs: maxExpiresAtMs,
      turnManaged: true,
      inboxManaged: true,
      run: () => undefined,
      rejectDone: () => undefined,
      timer: undefined,
    });
  }

  #hasForegroundInboxWaiters(): boolean {
    return this.#turnInboxRequests.size > 0;
  }

  /** 更新回合级等待占位请求在回合结束时的观测终态（供 `request.get` 查询）。 */
  completeTurnWaitRequest(
    requestId: string,
    state: 'finished' | 'cancelled',
    resultCode: SettleResultCode,
  ): void {
    const req = this.#requests.get(requestId);
    if (req === undefined) return;
    if (req.state === 'finished' || req.state === 'cancelled') return;
    req.state = state;
    req.resultCode = resultCode;
  }

  #releaseHold(requestId: string): void {
    if (!this.#holds.delete(requestId)) return;
    this.#wakeWaiters();
  }

  #wakeWaiters(): void {
    // 三级公平优先级唤醒：
    //   1. foreground 进行中多步回合续步（#pendingContinuations FIFO）
    //   2. foreground 新回合等待槽（#waitingUser 与 #latestExternal）
    //   3. background 多步回合续步（使用剩余全局 / provider / entity-background 并发容量）
    // 同时按全局、provider、entity×lane 统计 waking 中请求，防止同 provider 惊群或 Tier 3 抢占前台名额。
    const maxGlobal = this.#deps.policy.global.maxConcurrent;
    let pendingWaking = 0;
    const pendingByProvider = new Map<string, number>();
    const pendingByEntityLane = new Map<string, number>();
    for (const cont of this.#pendingContinuations) {
      if (cont.waking && !cont.settled) {
        pendingWaking += 1;
        pendingByProvider.set(cont.providerId, (pendingByProvider.get(cont.providerId) ?? 0) + 1);
        const elKey = `${cont.entityId}\0${cont.lane}`;
        pendingByEntityLane.set(elKey, (pendingByEntityLane.get(elKey) ?? 0) + 1);
      }
    }
    for (const [entityId, waiter] of this.#waitingUser) {
      if (waiter.waking) {
        pendingWaking += 1;
        pendingByProvider.set(
          waiter.providerId,
          (pendingByProvider.get(waiter.providerId) ?? 0) + 1,
        );
        const fgElKey = `${entityId}\0foreground`;
        pendingByEntityLane.set(fgElKey, (pendingByEntityLane.get(fgElKey) ?? 0) + 1);
      }
    }
    for (const [entityId, latest] of this.#latestExternal) {
      if (latest.waking) {
        pendingWaking += 1;
        pendingByProvider.set(
          latest.providerId,
          (pendingByProvider.get(latest.providerId) ?? 0) + 1,
        );
        const fgElKey = `${entityId}\0foreground`;
        pendingByEntityLane.set(fgElKey, (pendingByEntityLane.get(fgElKey) ?? 0) + 1);
      }
    }

    const providerLimitOf = (providerId: string): number =>
      this.#deps.policy.providers[providerId]?.maxConcurrent ??
      this.#deps.policy.providerDefaults.maxConcurrent;

    const wakeContinuations = (targetLane: SchedulerLane): void => {
      for (const cont of this.#pendingContinuations) {
        if (cont.lane !== targetLane) continue;
        if (this.#concurrentGlobal() + pendingWaking >= maxGlobal) break;
        if (cont.settled || cont.waking) continue;
        const providerLimit = providerLimitOf(cont.providerId);
        const wakingForProvider = pendingByProvider.get(cont.providerId) ?? 0;
        if (this.#concurrentProvider(cont.providerId) + wakingForProvider >= providerLimit) continue;
        const elKey = `${cont.entityId}\0${cont.lane}`;
        const wakingForEntityLane = pendingByEntityLane.get(elKey) ?? 0;
        const entityLimit =
          cont.lane === 'background'
            ? (cont.entityPolicy.backgroundMaxConcurrent ?? 1)
            : cont.entityPolicy.maxConcurrent;
        if (this.#concurrentEntity(cont.entityId, cont.lane) + wakingForEntityLane >= entityLimit) {
          continue;
        }
        cont.waking = true;
        pendingWaking += 1;
        pendingByProvider.set(cont.providerId, wakingForProvider + 1);
        pendingByEntityLane.set(elKey, wakingForEntityLane + 1);
        queueMicrotask(() => cont.run());
      }
    };

    // Tier 1: foreground 续步
    wakeContinuations('foreground');

    // Tier 2: 前台 waitingUser / latestExternal（仅查该实体 foreground 槽，保留 map 条目至微任务执行防竞态 R2-F2）
    for (const [entityId, waiter] of this.#waitingUser) {
      if (this.#concurrentGlobal() + pendingWaking >= maxGlobal) break;
      if (waiter.turnManaged || waiter.waking) continue;
      const fgElKey = `${entityId}\0foreground`;
      const wakingForFgEntity = pendingByEntityLane.get(fgElKey) ?? 0;
      if (this.#concurrentEntity(entityId, 'foreground') + wakingForFgEntity > 0) continue;
      const providerLimit = providerLimitOf(waiter.providerId);
      const wakingForProvider = pendingByProvider.get(waiter.providerId) ?? 0;
      if (this.#concurrentProvider(waiter.providerId) + wakingForProvider >= providerLimit) continue;
      waiter.waking = true;
      pendingWaking += 1;
      pendingByProvider.set(waiter.providerId, wakingForProvider + 1);
      pendingByEntityLane.set(fgElKey, wakingForFgEntity + 1);
      queueMicrotask(() => waiter.run());
    }
    for (const [entityId, latest] of this.#latestExternal) {
      if (this.#concurrentGlobal() + pendingWaking >= maxGlobal) break;
      if (latest.turnManaged || latest.waking) continue;
      const fgElKey = `${entityId}\0foreground`;
      const wakingForFgEntity = pendingByEntityLane.get(fgElKey) ?? 0;
      if (this.#concurrentEntity(entityId, 'foreground') + wakingForFgEntity > 0) continue;
      const providerLimit = providerLimitOf(latest.providerId);
      const wakingForProvider = pendingByProvider.get(latest.providerId) ?? 0;
      if (this.#concurrentProvider(latest.providerId) + wakingForProvider >= providerLimit) continue;
      latest.waking = true;
      pendingWaking += 1;
      pendingByProvider.set(latest.providerId, wakingForProvider + 1);
      pendingByEntityLane.set(fgElKey, wakingForFgEntity + 1);
      queueMicrotask(() => latest.run());
    }

    // Tier 3: background 续步（使用剩余容量，绝不抢占 Tier 1 / Tier 2 前台名额）
    wakeContinuations('background');
  }

  /** 取消一个进行中 / 等待中的请求（急停、暂停、删除用）。 */
  cancel(requestId: string, reason: string): boolean {
    const forwarded = this.#forwardedRequestId.get(requestId);
    if (forwarded !== undefined) {
      this.#forwardedRequestId.delete(requestId);
      this.cancel(forwarded, reason);
    }

    const state = this.#requests.get(requestId);
    if (state === undefined) return false;
    if (state.state === 'finished' || state.state === 'cancelled') return false;

    let cancelledWakingContinuation = false;
    for (let i = this.#pendingContinuations.length - 1; i >= 0; i -= 1) {
      const cont = this.#pendingContinuations[i]!;
      if (cont.requestId === requestId) {
        this.#pendingContinuations.splice(i, 1);
        if (cont.waking) cancelledWakingContinuation = true;
        cont.rejectDone(
          new WispError('KERNEL_HALTED', `多步续步请求已取消：${reason}`, {
            entityId: cont.entityId,
            requestId,
            reason,
          }),
        );
      }
    }
    const inboxEntry = this.#turnInboxRequests.get(requestId);
    if (inboxEntry !== undefined) {
      this.#turnInboxRequests.delete(requestId);
      if (inboxEntry.timer !== null) {
        clearTimeout(inboxEntry.timer);
      }
      this.#syncInboxWaitingSlot(inboxEntry.entityId);
      try {
        inboxEntry.onCancel?.(requestId);
      } catch {
        // ignore cancel hook error
      }
      inboxEntry.rejectDone(
        new WispError('KERNEL_HALTED', `步间队列请求已取消：${reason}`, {
          entityId: inboxEntry.entityId,
          requestId,
          reason,
        }),
      );
    }
    for (const [entityId, waiter] of this.#waitingUser) {
      if (waiter.inboxManaged === true) continue;
      if (waiter.requestId === requestId) {
        this.#waitingUser.delete(entityId);
        if (waiter.timer !== undefined) clearTimeout(waiter.timer);
        this.#syncInboxWaitingSlot(entityId);
        waiter.rejectDone(
          new WispError('KERNEL_HALTED', `等待槽请求已取消：${reason}`, {
            entityId,
            requestId,
            reason,
          }),
        );
      }
    }
    for (const [entityId, latest] of this.#latestExternal) {
      if (latest.requestId === requestId) {
        this.#latestExternal.delete(entityId);
        latest.bump(
          new WispError('KERNEL_HALTED', `外部等待请求已取消：${reason}`, {
            entityId,
            requestId,
            reason,
          }),
        );
      }
    }

    const controller = this.#aborts.get(requestId);
    if (controller !== undefined) controller.abort();

    state.state = 'cancelled';
    state.resultCode = 'cancelled';
    this.#cancelCount.value += 1;
    this.#releaseHold(requestId);
    if (cancelledWakingContinuation) {
      this.#wakeWaiters();
    }
    return true;
  }

  /** 取消某实体的全部排队 / 进行中工作（先清等待槽再释放活跃 hold，避免释放时误唤醒待取消请求）。 */
  cancelEntity(entityId: string, reason: string): number {
    let cancelled = 0;
    const queuedIds: string[] = [];
    const activeIds: string[] = [];
    for (const [requestId, state] of this.#requests) {
      if (state.entityId !== entityId) continue;
      if (state.state === 'finished' || state.state === 'cancelled') continue;
      if (state.state === 'queued') {
        queuedIds.push(requestId);
      } else {
        activeIds.push(requestId);
      }
    }
    for (const requestId of queuedIds) {
      if (this.cancel(requestId, reason)) cancelled += 1;
    }
    for (const requestId of activeIds) {
      if (this.cancel(requestId, reason)) cancelled += 1;
    }
    return cancelled;
  }

  cancelAll(reason: string): number {
    let cancelled = 0;
    const queuedIds: string[] = [];
    const activeIds: string[] = [];
    for (const [requestId, state] of this.#requests) {
      if (state.state === 'finished' || state.state === 'cancelled') continue;
      if (state.state === 'queued') {
        queuedIds.push(requestId);
      } else {
        activeIds.push(requestId);
      }
    }
    for (const requestId of queuedIds) {
      if (this.cancel(requestId, reason)) cancelled += 1;
    }
    for (const requestId of activeIds) {
      if (this.cancel(requestId, reason)) cancelled += 1;
    }
    return cancelled;
  }

  /** 清空全部等待槽（急停时用）。 */
  clearWaitingSlots(): void {
    const continuations = this.#pendingContinuations.splice(0, this.#pendingContinuations.length);
    for (const cont of continuations) {
      const state = this.#requests.get(cont.requestId);
      if (state !== undefined) {
        state.state = 'cancelled';
        state.resultCode = 'cancelled';
      }
      cont.rejectDone(
        new WispError('KERNEL_HALTED', '多步续步等待队列已被急停清空', {
          entityId: cont.entityId,
          requestId: cont.requestId,
        }),
      );
    }
    for (const [requestId, inboxEntry] of this.#turnInboxRequests) {
      this.#turnInboxRequests.delete(requestId);
      if (inboxEntry.timer !== null) {
        clearTimeout(inboxEntry.timer);
      }
      const state = this.#requests.get(requestId);
      if (state !== undefined) {
        state.state = 'cancelled';
        state.resultCode = 'cancelled';
      }
      try {
        inboxEntry.onCancel?.(requestId);
      } catch {
        // ignore cancel hook error
      }
      inboxEntry.rejectDone(
        new WispError('KERNEL_HALTED', '步间等待队列已被急停清空', {
          entityId: inboxEntry.entityId,
          requestId,
        }),
      );
    }
    for (const [entityId, waiter] of this.#waitingUser) {
      this.#waitingUser.delete(entityId);
      if (waiter.inboxManaged === true) continue;
      if (waiter.timer !== undefined) clearTimeout(waiter.timer);
      const state = this.#requests.get(waiter.requestId);
      if (state !== undefined) {
        state.state = 'cancelled';
        state.resultCode = 'cancelled';
      }
      waiter.rejectDone(
        new WispError('KERNEL_HALTED', '等待槽已被急停清空', {
          entityId,
          requestId: waiter.requestId,
        }),
      );
    }
    for (const [entityId, latest] of this.#latestExternal) {
      this.#latestExternal.delete(entityId);
      const state = this.#requests.get(latest.requestId);
      if (state !== undefined) {
        state.state = 'cancelled';
        state.resultCode = 'cancelled';
      }
      latest.bump(
        new WispError('KERNEL_HALTED', '外部等待槽已被急停清空', {
          entityId,
          requestId: latest.requestId,
        }),
      );
    }
  }

  // -------------------------------------------------------------------------
  // pipeline
  // -------------------------------------------------------------------------

  async #runPipeline(
    requestId: string,
    request: SubmitRequest,
    gateway: NonNullable<ReturnType<GatewayRegistry['resolve']>>,
  ): Promise<ScheduledResult> {
    const state = this.#requests.get(requestId);
    if (state !== undefined) state.state = 'preparing';

    const controller = new AbortController();
    this.#aborts.set(requestId, controller);
    const hasWallTimeout = request.timeoutMs !== null && Number.isFinite(request.timeoutMs);
    // 内部所有超时比较都用单调钟（`monotonicNow()`），不受系统时间回拨影响；
    // `timeoutMs === null` 时关闭总墙钟上限，仅靠流式空闲超时（idleTimeoutMs）与取消信号兜底。
    const deadlineAt = hasWallTimeout
      ? this.#deps.clock.monotonicNow() + request.timeoutMs!
      : Number.POSITIVE_INFINITY;
    // 传给 gateway 的截止时刻必须换算到**墙钟域**：gateway 在进程外，
    // 拿不到本进程的 hrtime 起点，只能与 Date.now() 比较。
    const gatewayDeadlineAt = hasWallTimeout
      ? this.#deps.clock.wallNow() + request.timeoutMs!
      : Number.POSITIVE_INFINITY;
    const idleTimeoutMs =
      request.streamIdleTimeoutMs !== undefined &&
      Number.isFinite(request.streamIdleTimeoutMs) &&
      request.streamIdleTimeoutMs > 0
        ? Math.floor(request.streamIdleTimeoutMs)
        : !hasWallTimeout
          ? DEFAULT_STREAM_IDLE_TIMEOUT_MS
          : null;

    let finalised = false;
    let wallTimedOut = false;
    let idleTimedOut = false;
    let timeoutTimer: NodeJS.Timeout | undefined;
    let idleTimer: NodeJS.Timeout | undefined;
    let resultCode: SettleResultCode = 'cancelled';
    let rawText: string | null = null;
    let usage: Usage | null = null;
    let prompt: SchedulerPromptAssembly | null = null;
    let reserved: ReserveRecord | null = null;

    const clearIdleTimer = (): void => {
      if (idleTimer !== undefined) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      }
    };

    const armIdleTimer = (): void => {
      if (idleTimeoutMs === null || finalised || controller.signal.aborted) return;
      clearIdleTimer();
      idleTimer = setTimeout(() => {
        idleTimedOut = true;
        controller.abort();
      }, idleTimeoutMs);
      idleTimer.unref?.();
    };

    const isTimedOut = (): boolean =>
      wallTimedOut || idleTimedOut || this.#deps.clock.monotonicNow() > deadlineAt;

    const finalize = async (): Promise<void> => {
      if (finalised) return;
      finalised = true;
      clearIdleTimer();
      this.#aborts.delete(requestId);
      this.#releaseHold(requestId);
      const s = this.#requests.get(requestId);
      if (s !== undefined) {
        s.state = s.state === 'cancelled' ? 'cancelled' : 'finished';
        s.resultCode = resultCode;
      }
    };

    if (hasWallTimeout) {
      timeoutTimer = setTimeout(() => {
        wallTimedOut = true;
        controller.abort();
      }, request.timeoutMs!);
      timeoutTimer.unref?.();
    }
    armIdleTimer();

    try {
      // --- 步骤 3：组装输入（无持久许可） ---
      try {
        const rawPrompt = await request.assemble();
        prompt = normalizePromptPayload(rawPrompt, request.maxInputTokens);
        const policyCap = this.#deps.policy.request.maxInputTokens;
        const requestCap =
          typeof request.maxInputTokens === 'number' &&
          Number.isFinite(request.maxInputTokens) &&
          request.maxInputTokens > 0
            ? request.maxInputTokens
            : null;
        const effectiveCap =
          policyCap !== null && requestCap !== null
            ? Math.min(policyCap, requestCap)
            : (policyCap ?? requestCap);
        if (effectiveCap !== null && prompt.totalUnits > effectiveCap) {
          const exceededPolicy = policyCap !== null && prompt.totalUnits > policyCap;
          throw new WispError(
            'CONTEXT_BUDGET_FAILURE',
            exceededPolicy
              ? `输入 ${prompt.totalUnits} 单位超出策略上限 policy.request.maxInputTokens=${policyCap}`
              : `输入 ${prompt.totalUnits} 单位超出请求窗口上限 maxInputTokens=${effectiveCap}`,
            {
              protectedTokens: prompt.totalUnits,
              budgetTokens: effectiveCap,
              budgetSource: exceededPolicy ? 'policy' : 'window',
              policyMaxInputTokens: policyCap,
              requestId,
              meter: prompt.meter ?? METER,
            },
          );
        }
      } catch (err: unknown) {
        resultCode = 'not_dispatched';
        throw err;
      }

      // 预算与超时都在 reserve 之前检查
      if (isTimedOut()) {
        resultCode = 'timeout';
        throw new WispError(
          'REQUEST_TIMEOUT',
          idleTimedOut ? '流式响应空闲超时' : '组装阶段已超时',
          idleTimedOut ? { requestId, reason: 'stream_idle_timeout' } : { requestId },
        );
      }

      // --- 步骤 4/5：全局 admission 临界区 ---
      const reserveResult = await this.#admit(
        requestId,
        request,
        prompt,
        isTimedOut,
        () => idleTimedOut,
      );
      reserved = reserveResult.reserve;

      // --- 步骤 6：reserve 后再查 gate / 戳 / 超时（不再有其它异步等待） ---
      if (isTimedOut()) {
        resultCode = 'timeout';
        await this.#settle(requestId, 'timeout', null);
        throw new WispError(
          'REQUEST_TIMEOUT',
          idleTimedOut ? '流式响应空闲超时' : 'reserve 完成后已超时',
          idleTimedOut ? { requestId, reason: 'stream_idle_timeout' } : { requestId },
        );
      }
      try {
        this.#deps.gate.assertAdmitting('scheduler.dispatch');
        request.validateStamp();
      } catch (err: unknown) {
        // 已预留但未派发：not_dispatched，保留额度
        resultCode = 'not_dispatched';
        await this.#settle(requestId, 'not_dispatched', null);
        throw err;
      }

      // --- 步骤 6b：真正 invoke（Gateway 入口递增实际调用数） ---
      const s = this.#requests.get(requestId);
      if (s !== undefined) s.state = 'inflight';

      // `in-gateway` checkpoint 由 StubGateway 的 entry hook 在**计数已递增之后**触发，
      // 不放在这里：放在这里 checkpoint 会落在"还没进网关"之前，
      // 此时 inFlight 还是 0，用它做断言就成了空证明。

      let gatewayResult: GatewayResult;
      try {
        armIdleTimer();
        gatewayResult = await gateway.invoke({
          requestId,
          providerId: request.providerId,
          modelId: request.modelId,
          messages: prompt.messages,
          ...(request.tools !== undefined ? { tools: request.tools } : {}),
          ...(request.toolChoice !== undefined ? { toolChoice: request.toolChoice } : {}),
          maxOutputTokens: request.maxOutputTokens,
          ...(request.reasoningEffort === undefined
            ? {}
            : { reasoningEffort: request.reasoningEffort }),
          deadlineAt: gatewayDeadlineAt,
          signal: controller.signal,
          ...(idleTimeoutMs !== null ? { onActivity: armIdleTimer } : {}),
          ...(request.onDelta !== undefined ? { onDelta: request.onDelta } : {}),
          // 会话标识只用实体 id：它是调度域里已有的不透明标识，不含任何
          // 消息正文；插件拿它派生稳定的追踪链，不会因此看到对话内容。
          sessionId: request.entityId,
          ...(request.purpose === undefined ? {} : { purpose: request.purpose }),
        });
        this.#actualGatewayCalls.value += 1;
      } catch (err: unknown) {
        if (err instanceof AbortError) {
          const timedOut = isTimedOut();
          resultCode = timedOut ? 'timeout' : 'cancelled';
          await this.#settle(requestId, resultCode, null);
          if (timedOut) {
            throw new WispError(
              'REQUEST_TIMEOUT',
              idleTimedOut ? '流式响应空闲超时' : '调用超时',
              idleTimedOut ? { requestId, reason: 'stream_idle_timeout' } : { requestId },
            );
          }
          throw new WispError('KERNEL_HALTED', '调用被取消', { requestId });
        }
        if (err instanceof GatewayTemporaryError) {
          resultCode = 'provider_error';
          await this.#settle(requestId, 'provider_error', null);
          // 失败态也可能已经拿到推理片段（例如推理耗尽 max_tokens 后的空响应）。
          // 通过内部 WeakMap 随异常传递到循环/提炼层写转录，绝不写入可 JSON 序列化的 data。
          const wispErr = new WispError('FORMAT_FAILURE', `提供商临时故障：${err.message}`, {
            requestId,
          });
          attachInternalCapturedReasoning(wispErr, err.capturedReasoning);
          throw wispErr;
        }
        resultCode = 'provider_error';
        await this.#settle(requestId, 'provider_error', null);
        throw err;
      }

      rawText = gatewayResult.rawText;
      usage = gatewayResult.usage;

      // --- 步骤 7：结算 ---
      if (isTimedOut()) {
        resultCode = 'timeout';
        await this.#settle(requestId, 'timeout', usage);
        throw new WispError(
          'REQUEST_TIMEOUT',
          idleTimedOut ? '流式响应空闲超时' : '返回处理阶段超时',
          idleTimedOut ? { requestId, reason: 'stream_idle_timeout' } : { requestId },
        );
      }

      resultCode = 'ok';
      await this.#settle(requestId, 'ok', usage);

      return {
        requestId,
        resultCode,
        rawText,
        toolCalls: gatewayResult.toolCalls,
        stopReason: gatewayResult.stopReason,
        usage,
        prompt,
        settledAtMs: this.ledgerNow(),
        ...(typeof gatewayResult.reasoning === 'string' && gatewayResult.reasoning !== ''
          ? { reasoning: gatewayResult.reasoning }
          : {}),
        ...(typeof gatewayResult.reasoningSignature === 'string' &&
        gatewayResult.reasoningSignature !== ''
          ? { reasoningSignature: gatewayResult.reasoningSignature }
          : {}),
      };
    } catch (err: unknown) {
      if (reserved === null) {
        // 未预留：没有任何持久事实需要结算
        resultCode = resultCode === 'cancelled' ? mapErrorToResult(err) : resultCode;
      }
      throw err;
    } finally {
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
      clearIdleTimer();
      await finalize();
    }
  }

  async #admit(
    requestId: string,
    request: SubmitRequest,
    prompt: SchedulerPromptAssembly,
    isTimedOut: () => boolean,
    isIdleTimedOut: () => boolean,
  ): Promise<{ readonly reserve: ReserveRecord }> {
    // 串行化 admission：从检查余额到 reserve fsync 完成与内存登记连续持有，
    // 防止两个 async submit 都读到同一个余量。
    const gateOpen = { release: (): void => undefined };
    const previous = this.#admissionLock;
    this.#admissionLock = new Promise<void>((resolve) => {
      gateOpen.release = resolve;
    });
    await previous;
    try {
      // 再查 gate / 戳
      this.#deps.gate.assertAdmitting('scheduler.admit');
      request.validateStamp();

      // 再查该请求的 preparing 槽所有权（并发计数已含本请求，不再要求额外空槽）
      if (!this.#holds.has(requestId)) {
        throw new WispError('KERNEL_HALTED', '请求的并发槽已失效', { requestId });
      }

      // 组装期间若有新的前台等待者，且符合低优先级退让规则，则主动退让（continuationOfTurn 与已有余量的并行子 Agent 除外）
      const lane: SchedulerLane = request.lane ?? 'foreground';
      if (
        this.#shouldYieldBackgroundPriority({
          lane,
          taskType: request.taskType,
          providerId: request.providerId,
          continuationOfTurn: request.continuationOfTurn === true,
          alreadyHoldsSlot: true,
        })
      ) {
        this.#bumpRejection('CONCURRENCY_FULL');
        throw new WispError(
          'QUOTA_EXHAUSTED',
          `组装期间出现待处理用户或外部任务，低优先级 ${lane === 'background' ? 'background' : request.taskType} 任务退让`,
          { scope: 'priority-yield', retryAtMs: this.ledgerNow() + 1000 },
        );
      }

      if (isTimedOut()) {
        const idle = isIdleTimedOut();
        throw new WispError(
          'REQUEST_TIMEOUT',
          idle ? '流式响应空闲超时' : 'admission 阶段已超时',
          idle ? { requestId, reason: 'stream_idle_timeout' } : { requestId },
        );
      }

      const t = this.ledgerNow();
      const retry = this.#computeRetryAt({
        entityId: request.entityId,
        providerId: request.providerId,
        taskType: request.taskType,
        entityPolicy: request.entityPolicy,
        t,
      });
      if (retry.exhausted) {
        this.#bumpRejection('QUOTA_EXHAUSTED');
        throw new QuotaExceededError(
          `额度已耗尽（${retry.scope}），最早 ${retry.retryAtMs} 恢复`,
          { scope: retry.scope, retryAtMs: retry.retryAtMs },
        );
      }

      const s = this.#requests.get(requestId);
      if (s !== undefined) s.state = 'reserving';

      if (this.#deps.faults !== undefined) {
        await this.#deps.faults.hit('before-reserve', {
          requestId,
          lastSeq: this.#deps.ledger.lastSeq,
        });
      }

      const reserve = await this.#appendReserveOrFault(requestId, request, prompt, t);
      this.observeLedgerTime(reserve.recordAtMs);

      // reserve 已 fsync、invoke 尚未开始：这正是「未结算预留」崩溃点的注入位置
      if (this.#deps.faults !== undefined) {
        await this.#deps.faults.hit('after-reserve', {
          requestId,
          lastSeq: reserve.seq,
        });
      }

      return { reserve };
    } finally {
      gateOpen.release();
    }
  }

  /**
   * 追加 reserve；**无论成功或抛错**都检查账本健康。
   *
   * design §2.6 `:236`：写句柄出错即 poisoned，当前进程不再追加或调用。
   * 短写分支在 ledger 内部直接 throw，如果只在成功返回后检查 unhealthy，
   * 那条路径上的 gate 永远不会关 —— 进程会继续白占槽、白组装 prompt，
   * 直到下一条请求才报错（P1-5）。
   */
  async #appendReserveOrFault(
    requestId: string,
    request: SubmitRequest,
    prompt: SchedulerPromptAssembly,
    t: number,
  ): Promise<ReserveRecord> {
    try {
      const reserve = await this.#deps.ledger.appendReserve({
        requestId,
        entityId: request.entityId,
        providerId: request.providerId,
        modelId: request.modelId,
        taskType: request.taskType,
        rootId: request.rootId,
        chargeAtMs: t,
        recordAtMs: t,
        reservedInputTokens: prompt.totalUnits,
        // 未指定输出上限时按 0 预留：账本里的输出量是"预留额度"，
        // null 表示根本没向服务端承诺上限，预留一个臆测值会让 tokensPerHour
        // 的统计失真。实际用量由服务端回报后走 settle 记账。
        reservedOutputTokens: request.maxOutputTokens ?? 0,
        meter: prompt.meter ?? METER,
        configVersion: request.stamp.configVersion,
        personaFingerprint: request.stamp.personaFingerprint,
      });
      if (this.#deps.ledger.unhealthy) {
        this.#deps.gate.fault('账本不健康，关闭后续调度');
        throw new WispError('STATE_WRITE_FAILED', '账本进入不健康状态', { requestId });
      }
      return reserve;
    } catch (err: unknown) {
      // 失败路径同样必须关 gate：poisoned 语义不能只做一半
      if (this.#deps.ledger.unhealthy && this.#deps.gate.phase === 'running') {
        this.#deps.gate.fault('账本写入失败（poisoned），关闭后续调度');
      }
      throw err;
    }
  }

  async #settle(
    requestId: string,
    resultCode: SettleResultCode,
    usage: Usage | null,
  ): Promise<void> {
    if (this.#deps.ledger.isSettled(requestId)) return;
    if (this.#deps.ledger.reserveOf(requestId) === undefined) return;

    if (this.#deps.faults !== undefined) {
      await this.#deps.faults.hit('mid-settle', {
        requestId,
        lastSeq: this.#deps.ledger.lastSeq,
      });
    }

    const t = this.ledgerNow();
    try {
      await this.#deps.ledger.appendSettle(
        requestId,
        resultCode,
        usage !== null && isValidUsage(usage) ? usage : null,
        t,
      );
    } catch (err: unknown) {
      // 结算失败不改变调用已发生的事实：预留仍然有效，但写句柄已 poisoned，
      // 必须立刻关 gate（同 P1-5 的语义：不只在成功路径检查）
      this.#deps.gate.fault('结算写入失败，关闭后续调度');
      throw err;
    }
  }

  // -------------------------------------------------------------------------
  // 观测
  // -------------------------------------------------------------------------

  requestState(requestId: string): RequestState | undefined {
    return this.#requests.get(requestId);
  }

  get slots(): {
    readonly global: number;
    readonly byEntity: Readonly<Record<string, number>>;
    readonly byProvider: Readonly<Record<string, number>>;
    readonly waitingUser: number;
    readonly latestExternal: number;
  } {
    const byEntity: Record<string, number> = {};
    const byProvider: Record<string, number> = {};
    for (const hold of this.#holds.values()) {
      byEntity[hold.entityId] = (byEntity[hold.entityId] ?? 0) + 1;
      byProvider[hold.providerId] = (byProvider[hold.providerId] ?? 0) + 1;
    }
    return {
      global: this.#holds.size,
      byEntity,
      byProvider,
      waitingUser: this.#waitingUser.size,
      latestExternal: this.#latestExternal.size,
    };
  }

  get rejectionCounts(): Readonly<Record<string, number>> {
    return Object.fromEntries(this.#rejectionCounts);
  }

  get cancelCount(): number {
    return this.#cancelCount.value;
  }

  get gatewayDispatchedCount(): number {
    return this.#actualGatewayCalls.value;
  }

  quotaSnapshot(input: {
    readonly entityId?: string | undefined;
    readonly taskType?: TaskType | undefined;
    readonly providerId?: string | undefined;
  }): unknown {
    const t = this.ledgerNow();
    const { policy } = this.#deps;

    const dimensions: Record<string, unknown> = {
      globalMinute: {
        limit: policy.global.requestsPerMinute,
        used: this.#globalUsed(MINUTE_MS, t),
        windowMs: MINUTE_MS,
      },
      globalHour: {
        limit: policy.global.requestsPerHour,
        used: this.#globalUsed(HOUR_MS, t),
        windowMs: HOUR_MS,
      },
      globalTokensHour:
        policy.global.tokensPerHour === null
          ? { limit: null, used: this.#tokenUsed(t), windowMs: HOUR_MS }
          : {
              limit: policy.global.tokensPerHour,
              used: this.#tokenUsed(t),
              windowMs: HOUR_MS,
            },
      globalConcurrent: {
        limit: policy.global.maxConcurrent,
        used: this.#concurrentGlobal(),
      },
    };

    if (input.entityId !== undefined) {
      const entityPolicy =
        policy.entities[input.entityId] ?? policy.entityDefaults;
      dimensions['entity'] = {
        entityId: input.entityId,
        minute: {
          limit: entityPolicy.requestsPerMinute,
          used: this.#entityUsed(input.entityId, MINUTE_MS, t),
        },
        hour: {
          limit: entityPolicy.requestsPerHour,
          used: this.#entityUsed(input.entityId, HOUR_MS, t),
        },
        concurrent: {
          limit: entityPolicy.maxConcurrent,
          used: this.#concurrentEntity(input.entityId),
        },
      };
    }

    if (input.providerId !== undefined) {
      const providerPolicy =
        policy.providers[input.providerId] ?? policy.providerDefaults;
      dimensions['provider'] = {
        providerId: input.providerId,
        minute: {
          limit: providerPolicy.requestsPerMinute,
          used: this.#providerUsed(input.providerId, MINUTE_MS, t),
        },
        hour: {
          limit: providerPolicy.requestsPerHour,
          used: this.#providerUsed(input.providerId, HOUR_MS, t),
        },
        concurrent: {
          limit: providerPolicy.maxConcurrent,
          used: this.#concurrentProvider(input.providerId),
        },
      };
    }

    if (input.taskType !== undefined) {
      const limit =
        input.taskType === 'peer'
          ? policy.taskTypes.peer.requestsPerHour
          : input.taskType === 'idle'
            ? policy.taskTypes.idle.requestsPerHour
            : null;
      dimensions['taskType'] = {
        taskType: input.taskType,
        hour: { limit, used: this.#taskUsed(input.taskType, HOUR_MS, t) },
      };
    }

    const ledger = this.#deps.ledger;
    return {
      ledgerNow: t,
      lastSeq: ledger.lastSeq,
      unsettled: ledger.unsettledCount(),
      meter: METER,
      healthy: !ledger.unhealthy,
      lastObservedRecordAtMs: ledger.lastObservedRecordAtMs,
      truncatedTailBytes: ledger.snapshot().truncatedTailBytes,
      dimensions,
      slots: this.slots,
    };
  }
}

function normalizePromptPayload(
  raw: SchedulablePrompt,
  fallbackMaxInputTokens: number,
): SchedulerPromptAssembly {
  let totalUnits = 0;
  if ('totalUnits' in raw && raw.totalUnits !== undefined) {
    if (
      typeof raw.totalUnits !== 'number' ||
      !Number.isFinite(raw.totalUnits) ||
      raw.totalUnits < 0
    ) {
      throw new WispError('CONTEXT_BUDGET_FAILURE', '提示词计量 totalUnits 必须是非负有限数字', {
        totalUnits: raw.totalUnits,
      });
    }
    totalUnits = raw.totalUnits;
  } else if ('estimatedInputTokens' in raw && raw.estimatedInputTokens !== undefined) {
    if (
      typeof raw.estimatedInputTokens !== 'number' ||
      !Number.isFinite(raw.estimatedInputTokens) ||
      raw.estimatedInputTokens < 0
    ) {
      throw new WispError(
        'CONTEXT_BUDGET_FAILURE',
        '提示词计量 estimatedInputTokens 必须是非负有限数字',
        { estimatedInputTokens: raw.estimatedInputTokens },
      );
    }
    totalUnits = raw.estimatedInputTokens;
  }
  const segments =
    'segments' in raw && raw.segments !== undefined ? raw.segments : [];
  const maxInputTokens =
    'maxInputTokens' in raw &&
    typeof raw.maxInputTokens === 'number' &&
    Number.isFinite(raw.maxInputTokens) &&
    raw.maxInputTokens > 0
      ? raw.maxInputTokens
      : fallbackMaxInputTokens;
  const estimatedInputTokens =
    'estimatedInputTokens' in raw && typeof raw.estimatedInputTokens === 'number'
      ? raw.estimatedInputTokens
      : undefined;
  const meter =
    'meter' in raw && typeof raw.meter === 'string'
      ? raw.meter
      : undefined;

  return {
    messages: raw.messages,
    segments,
    totalUnits,
    maxInputTokens,
    ...(estimatedInputTokens !== undefined ? { estimatedInputTokens } : {}),
    ...(meter !== undefined ? { meter } : {}),
  };
}

function mapErrorToResult(err: unknown): SettleResultCode {
  if (err instanceof WispError) {
    if (err.code === 'KERNEL_HALTED') return 'cancelled';
    if (err.code === 'REQUEST_TIMEOUT') return 'timeout';
    if (err.code === 'QUOTA_EXHAUSTED') return 'not_dispatched';
  }
  return 'not_dispatched';
}
