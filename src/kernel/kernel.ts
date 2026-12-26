/**
 * Kernel —— 第 0 步内核装配与生命周期（design.md §1.3、§4.1、§4.2）。
 *
 * 启动顺序（不得颠倒）：
 *   1. 解析唯一绝对 dataDir，准备 kernel / entities / telemetry（失败不换目录）
 *   2. `open(lock, 'wx')` 排他创建锁，写 pid / nonce；EEXIST → KERNEL_LOCKED
 *   3. 在锁下加载 / 初始化 state、scheduler、persona-config、QuotaLedger；
 *      完成恢复以后才能开放调度
 *   4. 启动单 memory worker，做 node:sqlite 探针；加载 state 注册的实体、校验配置 /
 *      四文件 / DB 版本与 owner
 *   5. 构造 Actor、Scheduler、两个输入占位、ActionArbiter、ControlApi；
 *      按持久 halted 开放或关闭运行 gate
 *   6. ready 仅在以上全部成功后发出
 *
 * 失败按**已取得资源的反序**清理；只释放自己的锁。
 * 移除「无所有权的 exit 路径删锁回调」：KernelLock 用 held + nonce 自行守卫。
 */

import { randomUUID } from 'node:crypto';
import { mkdir, readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { WispError } from './errors.js';
import { atomicWriteFile, isPlainObject } from './fsutil.js';
import {
  KernelDiagnostics,
  DIAGNOSTICS_ENV_VAR,
  type KernelDiagnosticsView,
} from './diagnostics.js';
import { SystemClock, type Clock } from './clock.js';
import { KernelLock } from './lock.js';
import { FaultController } from './faults.js';
import { Gate, ResultCommitFence } from './gate.js';
import {
  DEFAULT_ASSEMBLY_ORDER,
  LEGACY_DEFAULT_GLOBAL_MAX_CONCURRENT,
  LEGACY_DEFAULT_MAX_INPUT_TOKENS,
  LEGACY_DEFAULT_PROVIDER_MAX_CONCURRENT,
  mergePolicyOverrides,
  readJsonFile,
  validatePolicy,
  DEFAULT_POLICY,
  policiesEqual,
  type PersonaConfig,
  type SchedulerPolicy,
} from './policy.js';
import { QuotaLedger } from './quota-ledger.js';
import {
  EMPTY_STATE,
  isUuid,
  parseState,
  serializeState,
  type EntityRegistryEntry,
  type KernelState,
} from './state.js';
import { SYSTEM_CONSTRAINTS_VERSION, computeAssemblyOrderVersion } from '../persona/index.js';
import { GatewayRegistry, StubGateway, type StubMode } from '../provider/index.js';
import { HttpGateway } from '../provider/http-gateway.js';
import { LlmProviderRegistry } from '../provider/provider-registry.js';
import {
  createDefaultProtocolRegistry,
  type LlmProtocolRegistry,
} from '../provider/protocol-registry.js';
import { MemoryProvisioner, MemoryStore, type MemoryEmbedder } from '../memory/index.js';
import { GlobalScheduler } from '../scheduler/index.js';
import { ExperimentRecorder } from '../telemetry/index.js';
import { LiveTraceHub } from '../telemetry/live-trace.js';
import { ActionArbiter, TestActionSink } from '../entity/arbiter.js';
import { EntityManager, type EntityUpdateResult } from '../entity/index.js';
import type { EntityConfig } from '../entity/schema.js';
import { EntityActor } from '../entity/actor.js';
import { WorldIngressStub } from '../world/index.js';
import { PeerIngressStub } from '../peer/index.js';
import { ControlApi } from '../control/index.js';
import { ProviderService } from '../provider-config/service.js';
import { mergePluginPresets, presetPairKey } from '../provider-config/plugin-presets.js';
import { listPresetFamilies } from '../provider-config/presets.js';
import {
  resolveContextWindow,
  type ResolvedContextWindow,
} from '../provider-config/model-capabilities.js';
import { createSecretPermissionAdapter } from '../secrets/permissions.js';
import {
  CordisHost,
  createDefaultSecretsService,
  DEFAULT_MAIN_LOOP_SPEC,
  runSerialVoid,
} from '../core-plugin/index.js';
import { ToolRegistryService } from '../loop/tool-registry.js';
import { registerKernelSafetyGuards } from '../loop/tool-pipeline.js';
import { PromptRegistryService } from '../loop/prompt-registry.js';
import {
  EntityLoopRunner,
  type ExecuteTurnOptions,
  type TurnExecutionDetail,
} from '../loop/entity-loop.js';
import memoryPlugin from '../builtin-plugins/memory/index.js';
import silencePlugin from '../builtin-plugins/silence/index.js';
import uiChannelPlugin from '../builtin-plugins/ui-channel/index.js';
import peerChatPlugin from '../builtin-plugins/peer-chat/index.js';
import groupChatPlugin, { type GroupChatService } from '../builtin-plugins/group-chat/index.js';
import { AcpManager } from '../acp/manager.js';
import { SelfScheduleStore } from '../autonomy/self-schedule-store.js';
import companionAutonomyPlugin from '../builtin-plugins/companion-autonomy/index.js';
import computePlugin from '../builtin-plugins/compute/index.js';
import reflectionPlugin from '../builtin-plugins/reflection/index.js';
import vfsPlugin from '../builtin-plugins/vfs/index.js';
import { defineTool, type TriggerInput } from '@wisp/plugin-api';

export const WISP_KERNEL_VERSION = '0.2.0';

export interface KernelOptions {
  readonly dataDir: string;
  readonly stubMode?: StubMode;
  /**
   * 启用真实 HTTP 网关（读 providers.json + secrets，真发请求）。
   *
   * 仅在 UI 启动路径上显式开启；测试与 CLI 验收默认走 stub，
   * 保证验收不受网络与配额影响、也绝不触网。
   */
  readonly useHttpGateway?: boolean;
  /** 仅供测试：替换 fetch（指向本地 fixture 服务）。 */
  readonly fetchImpl?: typeof fetch;
  readonly testMode?: boolean;
  /** 首次初始化时用于展开策略的覆盖层（`--limits` 文件内容）。 */
  readonly limitsOverride?: unknown;
  readonly clock?: Clock;
  /** 仅供测试：替换 worker 脚本路径等。 */
  readonly acceptReady?: () => void;
  /**
   * 仅测试期：覆盖 provider 模型探测的截止时间（毫秒）。
   *
   * 生产默认值是 `probe.ts` 的 `PROBE_DEADLINE_MS`（10s），**不读环境变量**，
   * 免得生产被外部注入。只有调用方显式传值才生效；不传时行为与本字段不存在时
   * 完全一致（`ProviderService` 侧按 `undefined` 走默认）。
   *
   * 用途：回归测试里「慢响应必须被 deadline 截断」的用例无需硬等 10s。
   */
  readonly probeDeadlineMs?: number;
  /** 可选：显式开启/关闭本地 ONNX 记忆向量引擎（默认在真实运行态 `useHttpGateway && !testMode` 开启）。 */
  readonly enableLocalEmbeddings?: boolean;
  /** 可选（测试/扩展用）：直接注入自定义记忆向量引擎。 */
  readonly memoryEmbedder?: MemoryEmbedder | null;
}

export type KernelPhase =
  | 'idle'
  | 'starting'
  | 'running'
  | 'halting'
  | 'halted'
  | 'resuming'
  | 'stopping'
  | 'faulted';

export interface KernelStatus {
  readonly bootId: string;
  readonly pid: number;
  readonly dataDir: string;
  readonly initialized: boolean;
  readonly halted: boolean;
  readonly phase: KernelPhase;
  readonly revision: number;
  readonly haltGeneration: number;
  readonly entities: readonly {
    readonly entityId: string;
    readonly displayName: string;
    readonly status: string;
    readonly stamp: {
      readonly bootId: string;
      readonly entityId: string;
      readonly runEpoch: number;
      readonly controlEpoch: number;
      readonly configVersion: number;
      readonly personaFingerprint: string;
      readonly session: null;
    };
  }[];
  readonly faultedReason: string | null;
  /** 诊断开关的当前视图（`source` 说明生效来源：env / config / default）。 */
  readonly diagnostics: KernelDiagnosticsView;
}

export class Kernel {
  readonly #options: KernelOptions;
  readonly #dataDir: string;
  readonly #clock: Clock;
  readonly #bootId = randomUUID();
  readonly #gate = new Gate();
  readonly #fence = new ResultCommitFence();
  #phase: KernelPhase = 'idle';

  #lock: KernelLock | null = null;
  #ledger: QuotaLedger | null = null;
  #policy: SchedulerPolicy | null = null;
  #personaConfig: PersonaConfig | null = null;
  #state: KernelState = EMPTY_STATE;
  #stateLock: Promise<void> = Promise.resolve();
  #scheduler: GlobalScheduler | null = null;
  #registry: GatewayRegistry | null = null;
  #diagnostics: KernelDiagnostics | null = null;
  #memoryStore: MemoryStore | null = null;
  #provisioner: MemoryProvisioner | null = null;
  #entities: EntityManager | null = null;
  #actors = new Map<string, EntityActor>();
  /**
   * 进行中的「实体作用域拆分」Promise，按 entityId 索引。
   *
   * `#cordisHost.entities.detachEntity()` 内部会级联 dispose 该实体的 loop、
   * 插件 fiber 与 @wisp/play 的身体绑定，是**异步**的。于是有一条真实的竞态：
   * 用户点「移入回收站」后立刻点「恢复」（或「彻底删除」），新作用域的挂载
   * / 目录的删除会与那次尚未完成的 detach 撞在一起。
   *
   * 处理方式不是把所有 detach 改成同步等待（那会把 UI 的写操作卡在插件
   * dispose 上），而是**把 Promise 记下来**，由 `restoreEntity` / `purgeEntity`
   * 在入口处 await 一次。detach 完成即从表里摘掉，不会无限累积。
   */
  #pendingDetaches = new Map<string, Promise<void>>();
  readonly #entityStatusListeners = new Set<
    (entityId: string, status: 'active' | 'paused' | 'deleting') => void
  >();
  readonly #beforeStopHooks = new Set<() => void | Promise<void>>();

  /** 订阅实体状态变更（paused / active / deleting），用于联动清理外围缓冲与绑定。 */
  onEntityStatusChange(
    listener: (entityId: string, status: 'active' | 'paused' | 'deleting') => void,
  ): () => void {
    this.#entityStatusListeners.add(listener);
    return () => this.#entityStatusListeners.delete(listener);
  }

  /** 注册停机前清理钩子（在取消调度器、排空提交栅栏、撤销句柄之前触发）。 */
  onBeforeStop(hook: () => void | Promise<void>): () => void {
    this.#beforeStopHooks.add(hook);
    return () => this.#beforeStopHooks.delete(hook);
  }

  #arbiter: ActionArbiter | null = null;
  #sink: TestActionSink | null = null;
  #recorder: ExperimentRecorder | null = null;
  #liveTrace: LiveTraceHub | null = null;
  #faults: FaultController | null = null;
  #world: WorldIngressStub | null = null;
  #peer: PeerIngressStub | null = null;
  #control: ControlApi | null = null;
  #providers: ProviderService | null = null;
  #protocolRegistry: LlmProtocolRegistry | null = null;
  /** 插件自托管 Provider 注册表（Track B）；仅在装配后非 null。 */
  #pluginProviders: LlmProviderRegistry | null = null;
  #cordisHost: CordisHost | null = null;
  #tools: ToolRegistryService | null = null;
  #prompts: PromptRegistryService | null = null;
  #loopRunner: EntityLoopRunner | null = null;
  #pluginSecretRefsProvider: (() => Iterable<string>) | null = null;
  #isEntityInPlayFn: (entityId: string) => boolean = () => false;
  #getEntityWorldLabelFn: (entityId: string) => string | null = () => null;
  #getActivePlayWorldFn: (entityId: string) => {
    readonly pluginId: string;
    readonly worldKey: string;
    readonly worldLabel?: string;
  } | null = () => null;
  #notifyPlaySelfScheduleFn: (entityId: string) => void = () => {};
  #selfScheduleStore: SelfScheduleStore | null = null;
  #acpManager: AcpManager | null = null;
  #groupChatService: GroupChatService | null = null;

  /** 获取内核级通用外部 CLI / ACP 代理管理器（`ctx.acp`）。 */
  get acp(): AcpManager {
    if (this.#acpManager === null) {
      this.#acpManager = new AcpManager({
        dataDir: this.#dataDir,
        isGateRunning: () => this.#gate.running,
      });
    }
    return this.#acpManager;
  }

  /** 获取内核级共享自定下次思考闹钟存储。 */
  get selfScheduleStore(): SelfScheduleStore {
    if (this.#selfScheduleStore === null) {
      this.#selfScheduleStore = new SelfScheduleStore({
        dataDir: this.#dataDir,
        now: () => this.#clock.wallNow(),
      });
    }
    return this.#selfScheduleStore;
  }

  /** 注册当前实体是否正在游戏会话内的同步查询器（由装配层接入 PlayBroker）。 */
  setPlaySessionChecker(checker: (entityId: string) => boolean): void {
    this.#isEntityInPlayFn = checker;
  }

  /** 注册当前实体所在游戏世界展示名的同步查询器（由装配层接入 PlayBroker）。 */
  setPlayWorldLabelResolver(resolver: (entityId: string) => string | null): void {
    this.#getEntityWorldLabelFn = resolver;
  }

  /** 注册当前实体所在活跃世界标识查询器（用于隔离 play 自定闹钟）。 */
  setPlayActiveWorldResolver(
    resolver: (entityId: string) => {
      readonly pluginId: string;
      readonly worldKey: string;
      readonly worldLabel?: string;
    } | null,
  ): void {
    this.#getActivePlayWorldFn = resolver;
  }

  /** 注册 play 自定闹钟变更通知回调（用于即时重排在场自主调度器）。 */
  setPlaySelfScheduleNotifier(notifier: (entityId: string) => void): void {
    this.#notifyPlaySelfScheduleFn = notifier;
  }
  #pluginSecretAuthorize: ((namespace: string, ref: string) => boolean) | null = null;
  /** 密钥/配置权限适配器（与 ProviderService 共用同一份实现）。 */
  readonly #secretAdapter = createSecretPermissionAdapter();
  /** dataDir 私有化失败的原因（启动期探测结果，写密钥前如实拒绝）。 */
  #dataDirPrivacyIssue: string | null = null;
  #keepAliveTimer: NodeJS.Timeout | null = null;
  #waiters: Array<() => void> = [];
  #stopped = false;
  /** 并发的 stop() 调用共享同一个 promise（见 stop() 的幂等说明）。 */
  #stopPromise: Promise<void> | null = null;
  #snapshotListeners = new Set<(state: KernelState) => void>();
  /** `test.fault.arm:mid-reserve` 设置的下一次短写字节数。 */
  #shortWriteBytes: number | null = null;

  /** 只给 `test.fault.arm` 使用：让下一次 reserve 只写前 n 字节。 */
  armShortWrite(bytes: number): void {
    this.#shortWriteBytes = bytes;
  }

  constructor(options: KernelOptions) {
    this.#options = options;
    this.#dataDir = resolve(options.dataDir);
    this.#clock = options.clock ?? new SystemClock();

    // gate 是「是否放行工作」的唯一判据；status().phase 只是它的投影。
    // 任何地方（含 Scheduler / EntityManager 内部）调 gate.fault() 都必须
    // 立刻反映到对外状态，否则会出现「gate 已关但 status 仍报 running」。
    this.#gate.onPhaseChange((phase, faultReason) => {
      this.#phase = phase as KernelPhase;
      if (phase === 'faulted' && this.#cordisHost !== null) {
        this.#acpManager?.haltAll(faultReason ?? 'kernel-faulted');
        void this.#cordisHost.dispatchHalt(faultReason ?? 'kernel-faulted');
      }
    });
  }

  get dataDir(): string {
    return this.#dataDir;
  }

  get bootId(): string {
    return this.#bootId;
  }

  get phase(): KernelPhase {
    return this.#phase;
  }

  get state(): KernelState {
    return this.#state;
  }

  get scheduler(): GlobalScheduler {
    if (this.#scheduler === null) throw new Error('scheduler 尚未装配');
    return this.#scheduler;
  }

  get control(): ControlApi {
    if (this.#control === null) throw new Error('control 尚未装配');
    return this.#control;
  }

  get ledger(): QuotaLedger {
    if (this.#ledger === null) throw new Error('ledger 尚未装配');
    return this.#ledger;
  }

  get memoryStore(): MemoryStore {
    if (this.#memoryStore === null) throw new Error('memory worker 尚未装配');
    return this.#memoryStore;
  }

  /** 提供商配置服务（内核能力，不是给 renderer 的任意 RPC 通道）。 */
  get providers(): ProviderService {
    if (this.#providers === null) {
      throw new WispError('KERNEL_NOT_READY', '提供商配置尚未装配');
    }
    return this.#providers;
  }

  get cordisHost(): CordisHost {
    if (this.#cordisHost === null) {
      throw new WispError('KERNEL_NOT_READY', 'CordisHost 尚未装配');
    }
    return this.#cordisHost;
  }

  get tools(): ToolRegistryService {
    if (this.#tools === null) {
      throw new WispError('KERNEL_NOT_READY', 'ToolRegistryService 尚未装配');
    }
    return this.#tools;
  }

  get prompts(): PromptRegistryService {
    if (this.#prompts === null) {
      throw new WispError('KERNEL_NOT_READY', 'PromptRegistryService 尚未装配');
    }
    return this.#prompts;
  }

  get loopRunner(): EntityLoopRunner {
    if (this.#loopRunner === null) {
      throw new WispError('KERNEL_NOT_READY', 'EntityLoopRunner 尚未装配');
    }
    return this.#loopRunner;
  }

  get liveTrace(): LiveTraceHub {
    if (this.#liveTrace === null) {
      throw new WispError('KERNEL_NOT_READY', 'LiveTraceHub 尚未装配');
    }
    return this.#liveTrace;
  }

  /** 注册外部插件活跃密钥引用提供器（保护插件密钥不被提供商 GC 误删）。 */
  setPluginSecretRefsProvider(provider: (() => Iterable<string>) | null): void {
    this.#pluginSecretRefsProvider = provider;
  }

  /** 注册外部插件密钥命名空间授权判定器（严格隔离不同插件的 `$secretRef` 读取权限）。 */
  setPluginSecretAuthorize(
    authorize: ((namespace: string, ref: string) => boolean) | null,
  ): void {
    this.#pluginSecretAuthorize = authorize;
  }

  get faults(): FaultController {
    if (this.#faults === null) throw new Error('faults 尚未装配');
    return this.#faults;
  }

  get primaryStub(): StubGateway {
    const registry = this.#registry;
    if (registry === null) throw new Error('registry 尚未装配');
    const stub = registry.stubs()[0];
    if (stub === undefined) throw new Error('没有注入任何 StubGateway');
    return stub;
  }

  actor(entityId: string): EntityActor {
    // 实体级不可用先于"实体没装 Actor"判定：deleting / paused 要给出稳定码，
    // 而不是被 Scheduler 的工作戳判定误报成 KERNEL_HALTED。
    const entry = this.#state.entities[entityId];
    if (entry === undefined) {
      throw new WispError('ENTITY_UNAVAILABLE', `实体未注册：${entityId}`, { entityId });
    }
    if (entry.status !== 'active') {
      throw new WispError('ENTITY_UNAVAILABLE', `实体不可用（${entry.status}）：${entityId}`, {
        entityId,
        status: entry.status,
      });
    }
    const actor = this.#actors.get(entityId);
    if (actor === undefined) {
      throw new WispError('ENTITY_UNAVAILABLE', `实体不可用：${entityId}`, { entityId });
    }
    return actor;
  }

  // -------------------------------------------------------------------------
  // 启动
  // -------------------------------------------------------------------------

  async start(): Promise<KernelStatus> {
    if (this.#phase !== 'idle') {
      return this.status();
    }
    this.#phase = 'starting';
    this.#gate.setPhase('starting');

    const cleanup: Array<() => Promise<void>> = [];
    const runCleanup = async (): Promise<void> => {
      for (const step of cleanup.reverse()) {
        try {
          await step();
        } catch {
          /* 反序清理时单个失败不阻断后续 */
        }
      }
    };

    try {
      // ---- 1. 目录 ----
      // 先按「出生即私有」准备 dataDir 本身，再准备 kernel（§3.2 第 162 行点名
      // 要求 dataDir）。两者都优先走权限适配器；适配器不可用时回落普通 mkdir，
      // 但回落**不是安全保证** —— 真正确立安全性的是 SecretStore 首次写密钥时的
      // 完整校验（曾含密钥且不私有 → 永久 fail-closed，无静默修复路径）。
      await this.#ensureDataDir();
      await this.#ensureKernelDir();

      // ---- 1.5 诊断开关（环境变量 / 配置文件 / 默认值）----
      // 放在创建锁之后、装配各层之前：环境变量非法要在启动期就失败，
      // 而不是等到第一次模型调用才发现「开关根本没生效」。
      const diagnostics = await KernelDiagnostics.load(
        this.#dataDir,
        process.env[DIAGNOSTICS_ENV_VAR],
        { now: () => this.#clock.wallNow() },
      );
      this.#diagnostics = diagnostics;
      cleanup.push(async () => {
        this.#diagnostics = null;
      });

      await mkdir(join(this.#dataDir, 'entities'), { recursive: true });
      await mkdir(join(this.#dataDir, 'telemetry'), { recursive: true });

      // ---- 2. 排他锁 ----
      const lock = await KernelLock.acquire(join(this.#dataDir, 'kernel', 'kernel.lock'));
      this.#lock = lock;
      cleanup.push(async () => {
        await lock.release();
        this.#lock = null;
      });

      // ---- 3. 状态 / 策略 / 人格配置 / 账本 ----
      // `#loadOrInitializeState` 结束时 `this.#state.initialized` 已经是**持久化的最终值**：
      //   - 首次真正空目录 / initialized=false 续做 → true（本进程刚把它置 true）
      //   - 已有内核重启 → 沿用磁盘上的 true
      // 但"本次是否允许创建账本"必须用**进入本步骤前**的状态判断：
      // 只有「此前未初始化」才允许新建 journal；已有的内核**绝不允许**因为
      // journal 不见了就静默重建成空账本（那等于把额度清零）。
      await this.#loadOrInitializeState();
      cleanup.push(async () => {
        /* state 无需清理 */
      });

      const journalPath = join(this.#dataDir, 'kernel', 'quota.journal');
      const mayCreateJournal = this.#journalCreatedThisBoot;
      if (!mayCreateJournal && !(await existsFile(journalPath))) {
        throw new WispError(
          'LEDGER_CORRUPT',
          `已初始化内核的账本缺失：${journalPath}（不允许静默重建为空账本）`,
          { path: journalPath },
        );
      }

      const ledger = await QuotaLedger.open(journalPath, {
        createIfMissing: mayCreateJournal,
      });
      this.#ledger = ledger;
      cleanup.push(async () => {
        await ledger.close();
        this.#ledger = null;
      });

      this.#faults = new FaultController(this.#options.testMode === true);

      // ---- 3.5 提供商配置（锁后才有权读写 providers/secrets，§2.4 第 1 条） ----
      //
      // 协议可见性钩子读的是**属性**而不是构造期快照：协议注册表在下面第 5 步
      // 才创建，插件的 `registerProtocol` 更晚。用闭包读 `this.#protocolRegistry`
      // 保证「创建/校验时问的是此刻的真实注册表」。
      const isProtocolAvailable = (protocol: string): boolean =>
        this.#protocolRegistry?.has(protocol) ?? false;
      const protocolAuthMode = (protocol: string): 'api-key' | 'none' =>
        this.#cordisHost?.llm
          .describeProtocols()
          .find((descriptor) => descriptor.id === protocol)?.authMode ?? 'api-key';
      const providerService = new ProviderService({
        dataDir: this.#dataDir,
        adapter: this.#secretAdapter,
        now: () => this.#clock.wallNow(),
        listEntityReferences: () =>
          this.#entities === null
            ? []
            : this.#entities.list().map((rt) => ({
                entityId: rt.config.id,
                displayName: rt.config.displayName,
                status: this.#state.entities[rt.config.id]?.status ?? rt.status,
              })),
        entityProviderId: (entityId) => {
          const manager = this.#entities;
          if (manager === null) return undefined;
          const rt = manager.get(entityId);
          return rt === undefined ? undefined : rt.config.model.providerId;
        },
        assertNetworkAllowed: () => {
          const phase = this.#gate.phase;
          if (phase === 'halted' || phase === 'halting') {
            throw new WispError('KERNEL_HALTED', '内核处于急停状态，拒绝发起模型探测');
          }
          if (phase === 'stopping') {
            throw new WispError('KERNEL_STOPPING', '内核正在停止，拒绝发起模型探测');
          }
        },
        extraReferencedSecrets: () => this.#pluginSecretRefsProvider?.() ?? [],
        isProtocolAvailable,
        protocolAuthMode,
        // 插件 Provider 不写 `providers.json`，实体绑定必须能问到注册表。
        // 读属性而非构造期快照：注册表在第 5 步之后才建，插件注册更晚。
        hasPluginProvider: (providerId: string): boolean =>
          this.#pluginProviders?.has(providerId) ?? false,
        // 事实判据，不是形状猜测。
        //
        // 注册表自己记着「本进程内被插件注册过的 id」，插件被停用/卸载后仍在
        // 那份记录里。形状推断（「看起来像 slug 就一定是插件 id」）会把任意
        // 不存在的 id 报成「插件未启用」，把用户误导到插件管理页去找一个根本
        // 不存在的服务商 —— 而真正需要这个码的场景（插件刚被停用）有确定答案
        // 可查，没理由猜。
        wasPluginProvider: (providerId: string): boolean =>
          this.#pluginProviders?.everRegistered(providerId) === true,
        // 与 `provider.presets.list` **字面同源**：两侧都走
        // `mergePluginPresets`，写通道只认那次合并产出的 `accepted` 集合。
        //
        // 这一点不能靠「各写一份判据」实现。读通道会丢弃明文 http 基址、
        // 非法 protocol/id、结构畸形的家族与和内置同名的家族；如果写通道
        // 只做逐个 id 相等比较，被丢弃的那些仍能写进 `providers.json`
        // —— 插件就绕过了读通道的判型去污染宿主持久态。
        lookupPluginPreset: (familyId: string, variantId: string): boolean => {
          const llm = this.#cordisHost?.llm;
          if (llm === undefined) return false;
          // 每次调用都重算一遍合并，刻意不缓存：预设只是在保存服务商时才问
          // 一次（低频），而插件可以在任意时刻注册/卸载协议 —— 缓存会让
          // 「刚装好的插件预设要重启才认」或「刚卸载的插件预设还能存」。
          // 数据量是「内置家族 + 活跃插件声明的家族」，几十条量级。
          const { accepted } = mergePluginPresets(
            listPresetFamilies().families,
            llm.describeProtocols(),
          );
          return accepted.has(presetPairKey(familyId, variantId));
        },
        // 仅测试期：显式传入才覆盖探测截止时间；不传时 ProviderService 走
        // probe.ts 的 PROBE_DEADLINE_MS，生产行为不变。
        ...(this.#options.probeDeadlineMs === undefined
          ? {}
          : { probeDeadlineMs: this.#options.probeDeadlineMs }),
      });
      await providerService.load();
      this.#providers = providerService;
      cleanup.push(async () => {
        await providerService.close();
        this.#providers = null;
      });

      // 故障注入接到**同一个生产 writer** 上（不是另一份玩具日志格式）
      const faults = this.#faults;
      if (faults.enabled) {
        ledger.setFaultHooks({
          /**
           * mid-reserve 的两种用法：
           *   - 不带 shortWriteBytes：纯「写之前停住」，由外部夹具强杀；
           *   - 带 shortWriteBytes：只写前 N 字节留下物理残尾，再停在 checkpoint。
           *
           * 注意 `faults.hit` 是**一次性**的（命中即消费）。所以这里不能在
           * shortWrite 里就把它用掉，否则 afterShortWrite 的 hit 永远等不到
           * checkpoint，请求会一直挂在 barrier 上（P1-5 调试时踩到过）。
           */
          beforeAppend: async (kind, requestId) => {
            if (kind !== 'reserve') return;
            if (this.#shortWriteBytes !== null) return; // 短写场景在 afterShortWrite 停
            await faults.hit('mid-reserve', { requestId, lastSeq: ledger.lastSeq });
          },
          shortWrite: (kind) => {
            if (kind !== 'reserve') return Promise.resolve(null);
            const armed = this.#shortWriteBytes;
            if (armed === null) return Promise.resolve(null);
            this.#shortWriteBytes = null;
            return Promise.resolve(armed);
          },
          afterShortWrite: async (_kind, requestId) => {
            await faults.hit('mid-reserve', { requestId, lastSeq: ledger.lastSeq });
          },
        });
      }

      // ---- 4. memory worker + 探针 + 实体加载 ----
      const enableLocalEmbeddings =
        this.#options.enableLocalEmbeddings ??
        (this.#options.useHttpGateway === true && this.#options.testMode !== true);
      const store = new MemoryStore({
        dataDir: this.#dataDir,
        ...(this.#options.memoryEmbedder !== undefined
          ? { embedder: this.#options.memoryEmbedder }
          : { enableLocalEmbeddings }),
      });
      this.#memoryStore = store;
      cleanup.push(async () => {
        await store.stop();
        this.#memoryStore = null;
      });
      await store.start();

      const provisioner = new MemoryProvisioner(store, this.#dataDir);
      this.#provisioner = provisioner;

      const entityManager = new EntityManager({
        dataDir: this.#dataDir,
        provisioner,
        fence: this.#fence,
        personaConfig: this.requirePersonaConfig(),
        bootId: this.#bootId,
        getState: () => this.#state,
        commitState: (mutate) => this.commitState(mutate),
        resolveContextWindow: (input) => this.resolveEntityContextWindow(input),
        onCancelWork: (entityId, reason) => {
          this.#scheduler?.cancelEntity(entityId, reason);
          this.#loopRunner?.abortEntity(entityId, new WispError('ENTITY_UNAVAILABLE', reason, { entityId }));
        },
        onStatusChange: (entityId, status) => {
          this.#emitEntityStatusChange(entityId, status);
        },
      });
      this.#entities = entityManager;
      await entityManager.loadRegistered();
      // 非阻塞后台预热本地 ONNX 向量模型，并为既有实体的存量记忆异步补建向量索引
      void store.warmupEmbeddings().catch(() => undefined);
      cleanup.push(async () => {
        await entityManager.closeAll();
        this.#entities = null;
      });

      // ---- 5. 装配 ----
      const registry = new GatewayRegistry();
      const stub = new StubGateway('stub', {
        mode: this.#options.stubMode ?? 'respond',
      });
      // `in-gateway` 故障的真位置：invoke 已开始（计数已递增），在网关内部停住
      stub.setEntryHook(async (requestId) => {
        if (this.#faults === null) return;
        await this.#faults.hit('in-gateway', {
          requestId,
          lastSeq: this.#ledger?.lastSeq ?? null,
        });
      });
      registry.register(stub);
      // 显式配置的额外 provider 桶也创建同类 stub（绝不按这个键启动真实网络网关）
      for (const providerId of Object.keys(this.requirePolicy().providers)) {
        if (providerId === 'stub') continue;
        const extra = new StubGateway(providerId, {
          mode: this.#options.stubMode ?? 'respond',
        });
        extra.setEntryHook(async (requestId) => {
          if (this.#faults === null) return;
          await this.#faults.hit('in-gateway', {
            requestId,
            lastSeq: this.#ledger?.lastSeq ?? null,
          });
        });
        registry.register(extra);
      }

      // 真实 HTTP 网关：服务用户在界面上配置的提供商。
      //
      // 只有显式开启时才注册 —— `stubMode` 与它二选一：
      //   - 测试 / 验收走 stub（确定性，不受网络与配额影响）
      //   - 生产走 http（读 providers.json + secrets，真发请求）
      //
      // 不默认开启的理由：没配任何提供商时它每次都会抛「提供商不存在」，
      // 而 stub 至少能把这个缺口以确定性方式暴露出来；且测试绝不允许触网。
      const protocolRegistry = createDefaultProtocolRegistry();
      this.#protocolRegistry = protocolRegistry;

      // 插件自托管 Provider 注册表（Track B）。
      //
      // 与 HTTP 网关不同，这里**始终**装配：注册表本身不联网、不发请求，
      // 只有真有插件注册了 providerId 时才会被 `GatewayRegistry` 解析到。
      // 不装配的话，插件 `ctx.llm.registerProvider()` 会直接抛错。
      const pluginProviders = new LlmProviderRegistry({
        configuredProviderIds: () =>
          this.#providers?.store.list().map((record) => record.id) ?? [],
        onProvidersChanged: (providerId) => {
          const host = this.#cordisHost;
          if (host === null) return;
          host.rootCtx.emit('llm/providers-updated');
          if (providerId !== undefined) host.rootCtx.emit('llm/models-updated', providerId);
        },
      });
      this.#pluginProviders = pluginProviders;
      registry.setPluginResolver({
        resolve: (providerId: string) => pluginProviders.gatewayFor(providerId),
      });
      cleanup.push(async () => {
        registry.setPluginResolver(null);
        this.#pluginProviders = null;
      });

      if (this.#options.useHttpGateway === true) {
        const http = new HttpGateway({
          providerService,
          protocolRegistry,
          ...(this.#options.fetchImpl === undefined
            ? {}
            : { fetchImpl: this.#options.fetchImpl }),
        });
        http.setEntryHook(async (requestId) => {
          if (this.#faults === null) return;
          await this.#faults.hit('in-gateway', {
            requestId,
            lastSeq: this.#ledger?.lastSeq ?? null,
          });
        });
        registry.registerDynamic(http);
      }

      this.#registry = registry;

      const recorder = new ExperimentRecorder(this.#dataDir, this.#bootId, {
        // 迟到的转录不得把已 `purge` 的实体目录重新 mkdir 出来。
        // `deleting` 态实体仍在 `state.entities` 里，故回收站里的行为不变。
        canRecordEntity: (entityId: string) => this.#state.entities[entityId] !== undefined,
      });
      this.#recorder = recorder;
      const liveTrace = new LiveTraceHub({
        dataDir: this.#dataDir,
        // 与 ExperimentRecorder 同一守卫：已 `purge` 的实体不得再触发目录重建
        canPersistEntity: (entityId: string) => this.#state.entities[entityId] !== undefined,
      });
      this.#liveTrace = liveTrace;
      // 启动期静默恢复各已注册实体的持久化思考历史（缺失/损坏 fail-open）
      await liveTrace.hydrateEntities(entityManager.list().map((rt) => rt.config.id));
      cleanup.push(async () => {
        await liveTrace.flushPersistence();
        liveTrace.dispose();
        this.#liveTrace = null;
        await recorder.flush();
        this.#recorder = null;
      });

      const sink = new TestActionSink();
      this.#sink = sink;

      const scheduler = new GlobalScheduler({
        policy: this.requirePolicy(),
        ledger,
        clock: this.#clock,
        gate: this.#gate,
        registry,
        faults: this.#faults,
        bootId: this.#bootId,
        isCurrentStamp: (stamp) => this.#isStampCurrent(stamp),
      });
      this.#scheduler = scheduler;

      const arbiter = new ActionArbiter({
        gate: this.#gate,
        sink,
        testMode: this.#options.testMode === true,
        isCurrentStamp: (stamp) => this.#isStampCurrent(stamp),
      });
      this.#arbiter = arbiter;

      const personaConfig = this.requirePersonaConfig();

      // ---- 5.5 装配 L0/L1 Cordis 微内核底盘与统一 EntityLoopRunner ----
      const pluginSecrets = createDefaultSecretsService(
        providerService.secrets,
        (namespace, ref) => {
          // 1. 禁止插件通过 ctx.secrets 读取 LLM 提供商的 API Key（硬隔离边界）
          for (const rec of providerService.store.list()) {
            if (rec.secretRef === ref) return false;
          }
          // 2. 严格按外部插件命名空间授权（默认拒绝未登记归属的密钥引用）
          if (this.#pluginSecretAuthorize !== null) {
            return this.#pluginSecretAuthorize(namespace, ref);
          }
          return false;
        },
      );

      const cordisHost = new CordisHost({
        kernel: {
          bootId: this.#bootId,
          dataDir: this.#dataDir,
          version: WISP_KERNEL_VERSION,
          clock: this.#clock,
          gate: this.#gate,
        },
        secrets: pluginSecrets,
        acp: this.acp,
        protocolRegistry,
        providerRegistry: pluginProviders,
        resolveLlmRoute: (providerId) => {
          const rec = providerService.store.find(providerId);
          if (rec === undefined) return undefined;
          return {
            providerId: rec.id,
            protocol: rec.protocol,
            baseUrl: rec.baseUrl,
            available: rec.secretRef !== null,
            ...(rec.modelsPath !== null ? { modelsPath: rec.modelsPath } : {}),
          };
        },
        onListenerError: (err, where) => {
          process.stderr.write(
            `[cordis] 监听器异常（${where}）：${err instanceof Error ? err.message : String(err)}\n`,
          );
        },
      });
      this.#cordisHost = cordisHost;
      cleanup.push(async () => {
        await cordisHost.dispose();
        this.#cordisHost = null;
      });

      const tools = new ToolRegistryService(cordisHost.rootCtx);
      this.#tools = tools;
      const prompts = new PromptRegistryService(cordisHost.rootCtx);
      this.#prompts = prompts;

      // 不可绕过的内核安全守卫：所有 loopKind 工具调用前强制校验 Gate / 实体存活 / WorkStamp
      registerKernelSafetyGuards(tools, {
        gate: this.#gate,
        isEntityActive: (entityId) => this.#state.entities[entityId]?.status === 'active',
        isCurrentStamp: (stamp) => this.#isStampCurrent(stamp).ok,
      });

      // 挂载内置 Cordis 插件（双轨记忆 / 渠道沉默 / UI 显式发言渠道 / V2 互聊防环 / 隔离计算沙箱 / 通用虚拟文件系统）
      cordisHost.rootCtx.plugin(memoryPlugin);
      cordisHost.rootCtx.plugin(silencePlugin);
      cordisHost.rootCtx.plugin(uiChannelPlugin);
      cordisHost.rootCtx.plugin(peerChatPlugin, {
        maxConsecutiveReplies: this.#options.testMode === true ? 1 : 8,
        ...(this.#options.testMode === true ? { replyDelayMs: 0 } : {}),
        getEntityWorldLabel: (entityId: string) => this.#getEntityWorldLabelFn(entityId),
        isEntityActive: (entityId: string) => this.#state.entities[entityId]?.status === 'active',
      });
      cordisHost.rootCtx.plugin(groupChatPlugin, {
        dataDir: this.#dataDir,
        ...(this.#options.testMode === true ? { interTurnDelayMs: 50 } : {}),
        isEntityInPlay: (entityId: string) => this.#isEntityInPlayFn(entityId),
        isEntityActive: (entityId: string) => this.#state.entities[entityId]?.status === 'active',
        getEntityDisplayName: (entityId: string) =>
          this.#entities?.get(entityId)?.config.displayName ?? null,
        onReady: (svc: GroupChatService) => {
          this.#groupChatService = svc;
        },
      });
      cordisHost.rootCtx.plugin(companionAutonomyPlugin, {
        dataDir: this.#dataDir,
        selfScheduleStore: this.selfScheduleStore,
        now: () => this.#clock.wallNow(),
        isEntityInPlay: (entityId: string) => this.#isEntityInPlayFn(entityId),
        getActivePlayWorld: (entityId: string) => this.#getActivePlayWorldFn(entityId),
        onPlaySelfScheduleUpdated: (entityId: string) => this.#notifyPlaySelfScheduleFn(entityId),
        isEntityActive: (entityId: string) => this.#state.entities[entityId]?.status === 'active',
        isMainLoopBusy: (entityId: string) => this.#loopRunner?.isLoopBusy(entityId, 'main') ?? false,
        getGroupChatService: () => this.#groupChatService,
      });
      cordisHost.rootCtx.plugin(computePlugin);
      cordisHost.rootCtx.plugin(reflectionPlugin);
      cordisHost.rootCtx.plugin(vfsPlugin);

      // test-mode 注入受控动作工具 `test_noop`（经唯一 ActionArbiter 执行）
      if (this.#options.testMode === true) {
        cordisHost.rootCtx.plugin({
          name: 'wisp-builtin-test-tools',
          inject: ['tools'] as const,
          apply: (ctx) => {
            const noopTool = defineTool({
              name: 'test_noop',
              description: '测试模式受控空动作（经 ActionArbiter 门控执行）。',
              parameters: { type: 'object', properties: {}, additionalProperties: false },
              mode: 'write',
              loops: ['main'],
              execute: async (_args, exec) => {
                const outcome = arbiter.tryExecute({
                  capabilityId: 'test.noop',
                  params: {},
                  stamp: {
                    bootId: exec.stamp.bootId,
                    entityId: exec.stamp.entityId,
                    runEpoch: exec.stamp.runEpoch,
                    controlEpoch: exec.stamp.controlEpoch,
                    configVersion: exec.stamp.configVersion,
                    personaFingerprint: exec.stamp.personaFingerprint,
                  },
                });
                exec.concludeTurn();
                if (!outcome.accepted) {
                  throw new WispError(outcome.code, outcome.message);
                }
                return { ok: true, executed: outcome.executed };
              },
            });
            ctx.effect(() => ctx.tools.register(noopTool), 'wisp-builtin-test-tools:test_noop');
          },
        });
      }

      const loopRunner = new EntityLoopRunner({
        scheduler,
        tools,
        prompts,
        gate: this.#gate,
        commitFence: this.#fence,
        clock: this.#clock,
        getWorkStamp: (entityId) => this.#workStampFor(entityId),
        isCurrentStamp: (stamp) => this.#isStampCurrent(stamp),
        isEntityActive: (entityId) => this.#state.entities[entityId]?.status === 'active',
        getEntityPolicy: (entityId) => this.#entityPolicyFor(entityId),
        maxInputTokens: this.requirePolicy().request.maxInputTokens,
        resolveContextWindow: (input) => this.resolveEntityContextWindow(input),
        recorder,
        liveTrace,
        faults: this.#faults,
        assemblyOrder: personaConfig.assemblyOrder as never,
        systemConstraintsVersion: personaConfig.systemConstraintsVersion,
        assemblyOrderVersion: personaConfig.assemblyOrderVersion,
        bootId: this.#bootId,
        playSessionWindow: true,
        // 每步都问一次：任务书要求热切换在**下一步**就生效，不是下一轮回合。
        shouldCaptureReasoning: () => this.isCaptureReasoningEnabled(),
        onError: (err, where) => {
          process.stderr.write(
            `[loop] 隔离错误（${where}）：${err instanceof Error ? err.message : String(err)}\n`,
          );
        },
      });
      this.#loopRunner = loopRunner;
      cordisHost.entities.setTurnExecutor(loopRunner.asExecutor());
      cleanup.push(async () => {
        loopRunner.dispose();
        this.#loopRunner = null;
      });

      for (const rt of entityManager.list()) {
        // 回收站里的实体没有句柄，也不该有 Actor：跳过即可（`rt.handle === null`
        // 是 `deleting` 的必然结果，两个条件同时写是为了让意图在读代码时自明）。
        if (rt.status === 'deleting' || rt.handle === null) continue;
        await this.#ensureEntityScope(rt.config.id);
        const actor = new EntityActor({
          bootId: this.#bootId,
          config: rt.config,
          persona: rt.persona,
          handle: rt.handle,
          gate: this.#gate,
          getState: () => this.#state,
          executeMainTurn: (input, opts) => this.#executeEntityMainTurn(rt.config.id, input, opts),
        });
        this.#actors.set(rt.config.id, actor);
      }

      const world = new WorldIngressStub(
        {
          gate: this.#gate,
          getHandle: (entityId) => entityManager.require(entityId).handle,
        },
        async (entityId, payload) => {
          const actor = this.#actors.get(entityId);
          if (actor === undefined) return null;
          const outcome = await actor.sendWorldEvent(payload);
          return outcome.requestId;
        },
      );
      this.#world = world;

      const peer = new PeerIngressStub(
        {
          gate: this.#gate,
          getHandle: (entityId) => entityManager.require(entityId).handle,
        },
        async (recipientId, senderId, messageId, phase, text) => {
          const actor = this.#actors.get(recipientId);
          if (actor === undefined) {
            throw new WispError('ENTITY_UNAVAILABLE', `收件实体不可用：${recipientId}`, {
              entityId: recipientId,
            });
          }
          await actor.sendPeerMessage({ messageId, senderId, phase, text });
        },
      );
      this.#peer = peer;

      const control = new ControlApi({
        kernel: this,
      });
      this.#control = control;
      cordisHost.control.setTarget(control);

      // ---- 6. 按持久 halted 开放 gate ----
      if (this.#state.halted) {
        this.#phase = 'halted';
        this.#gate.setPhase('halted');
      } else {
        this.#phase = 'running';
        this.#gate.setPhase('running');
      }

      // 保活：普通 interval（unref 的定时器不保活）
      this.#keepAliveTimer = setInterval(() => {
        /* keep event loop alive */
      }, 60_000);

      this.#options.acceptReady?.();
      return this.status();
    } catch (err: unknown) {
      this.#phase = 'faulted';
      this.#gate.setPhase('faulted');
      await runCleanup();
      this.#phase = 'idle';
      throw err;
    }
  }

  /**
   * 准备 dataDir 本身（§3.2 第 162 行：「对本应用拥有的 dataDir 和 dataDir/kernel
   * 采用仅当前 SID 的私有目录」）。
   *
   * 之前只有 `SecretStore.writeDocument` 才调 `ensurePrivateDir(dataDir)`，
   * 于是「出生即私有」分支对 dataDir 永远不可达 —— 首次保存密钥时目录已存在，
   * 只能走 convert；而共享父目录场景下 convert 又会 fail-closed，**没有修复路径**。
   *
   * 这里在启动期就建好。失败不阻断启动（旧 dataDir 仍需可读），但会记在
   * `#dataDirPrivacyIssue` 上，由 SecretStore 在写密钥前如实拒绝。
   */
  async #ensureDataDir(): Promise<void> {
    const dataDir = this.#dataDir;
    try {
      const report = await this.#secretAdapter.ensurePrivateDir(dataDir, false);
      if (!report.ok) {
        this.#dataDirPrivacyIssue = report.reason ?? 'UNKNOWN';
      }
    } catch {
      this.#dataDirPrivacyIssue = 'ADAPTER_UNAVAILABLE';
    }
    // 无论私有化是否成功，都必须保证目录存在（旧 dataDir 的读取路径依赖它）
    await mkdir(dataDir, { recursive: true }).catch(() => undefined);
  }

  /**
   * 启动期的 dataDir 私有化结论（`null` = 已私有或无需关心）。
   *
   * 只作为诊断信息暴露：真正的强制点在 `SecretStore.writeDocument` 的
   * `#ensureDataDir` —— 它在**每次写密钥前**都重新校验，不依赖这个缓存值。
   */
  get dataDirPrivacyIssue(): string | null {
    return this.#dataDirPrivacyIssue;
  }

  /**
   * 准备 `kernel` 目录：同样优先「出生即私有」。
   */
  async #ensureKernelDir(): Promise<void> {
    const kernelDir = join(this.#dataDir, 'kernel');
    try {
      const report = await this.#secretAdapter.ensurePrivateDir(kernelDir, false);
      if (report.ok) return;
    } catch {
      /* 适配器不可用：下面回落 */
    }
    await mkdir(kernelDir, { recursive: true });
  }

  // -------------------------------------------------------------------------
  // state 持久化
  // -------------------------------------------------------------------------

  async #loadOrInitializeState(): Promise<void> {
    const statePath = join(this.#dataDir, 'kernel', 'state.json');
    const schedulerPath = join(this.#dataDir, 'kernel', 'scheduler.json');
    const personaConfigPath = join(this.#dataDir, 'kernel', 'persona-config.json');
    const ledgerPath = join(this.#dataDir, 'kernel', 'quota.journal');

    let existingState: KernelState | null = null;
    try {
      const text = await readFile(statePath, 'utf8');
      existingState = parseState(text, statePath);
    } catch (err: unknown) {
      if (!isEnoent(err)) throw err;
    }

    // 本次启动是否算「首次初始化」：决定能否新建 quota.journal。
    // 在写任何文件之前就定下来，后面的分支不得再改。
    this.#journalCreatedThisBoot = existingState === null || !existingState.initialized;

    if (existingState === null) {
      // 首次真正空目录：先建 initialized=false 的 state
      await atomicWriteFile(statePath, serializeState(EMPTY_STATE));
      const freshPolicy = this.#buildInitialPolicy();
      await atomicWriteFile(
        schedulerPath,
        `${JSON.stringify(freshPolicy, null, 2)}\n`,
      );
      const personaConfig = this.#buildPersonaConfig();
      await atomicWriteFile(
        personaConfigPath,
        `${JSON.stringify(personaConfig, null, 2)}\n`,
      );
      // 账本文件头由 QuotaLedger.open 创建
      void ledgerPath;
      const initialized: KernelState = {
        ...EMPTY_STATE,
        initialized: true,
        revision: EMPTY_STATE.revision + 1,
        updatedAtMs: this.#clock.wallNow(),
      };
      await atomicWriteFile(statePath, serializeState(initialized));
      this.#state = initialized;
      this.#policy = freshPolicy;
      this.#personaConfig = personaConfig;
      return;
    }

    if (!existingState.initialized) {
      // 仅在注册表为空、无 reserve、非 halted 的初始化状态续做
      if (Object.keys(existingState.entities).length > 0 || existingState.halted) {
        throw new WispError('STATE_CORRUPT', 'initialized=false 但已有实体或 halted');
      }
      // 续做阶段允许补建还没写出来的配置文件（initialized=true 之后不允许）
      this.#allowConfigCreate = true;
      let policy: SchedulerPolicy;
      let personaConfig: PersonaConfig;
      try {
        policy = await this.#loadOrInitPolicy(schedulerPath);
        personaConfig = await this.#loadOrInitPersonaConfig(personaConfigPath);
      } finally {
        this.#allowConfigCreate = false;
      }
      void ledgerPath;
      const initialized: KernelState = {
        ...existingState,
        initialized: true,
        revision: existingState.revision + 1,
        updatedAtMs: this.#clock.wallNow(),
      };
      await atomicWriteFile(statePath, serializeState(initialized));
      this.#state = initialized;
      this.#policy = policy;
      this.#personaConfig = personaConfig;
      return;
    }

    // initialized=true：任何缺失 / 不合法都失败
    this.#state = existingState;
    this.#policy = await this.#loadOrInitPolicy(schedulerPath);
    this.#personaConfig = await this.#loadOrInitPersonaConfig(personaConfigPath);
  }

  /**
   * 只在 `initialized=false` 的续做路径允许补建缺失的配置文件。
   * `initialized=true` 下任何缺失必须失败（不能用默认值悄悄补）。
   */
  #allowConfigCreate = false;
  /**
   * 本次启动是否**允许新建** `quota.journal`。
   *
   * 规则（design §4.1 `:490`、§2.6 恢复规则 3）：
   *   只有「此前未初始化」（真正空目录 或 `initialized===false` 续做）才允许建新账本；
   *   已初始化内核的 journal 缺失必须失败 —— 静默重建成空账本等于把额度清零。
   */
  #journalCreatedThisBoot = false;

  async #loadOrInitPolicy(path: string): Promise<SchedulerPolicy> {
    let raw: unknown;
    try {
      raw = await readJsonFile(path, 'scheduler.json');
    } catch (err: unknown) {
      if (!this.#allowConfigCreate || !isEnoentCause(err)) throw err;
      const fresh = this.#buildInitialPolicy();
      await atomicWriteFile(path, `${JSON.stringify(fresh, null, 2)}\n`);
      return fresh;
    }
    const policy = validatePolicy(raw);
    const overrideObj = this.#options.limitsOverride;
    if (overrideObj !== undefined) {
      const requested = mergePolicyOverrides(policy, overrideObj);
      if (!policiesEqual(requested, policy)) {
        throw new WispError(
          'POLICY_MISMATCH',
          '已 initialized 的持久策略与本次 --limits 不一致；本轮不提供在线改额度',
          { path },
        );
      }
    }
    const explicitRequestCap =
      isPlainObject(overrideObj) &&
      isPlainObject(overrideObj['request']) &&
      Object.hasOwn(overrideObj['request'], 'maxInputTokens');
    const explicitGlobalConcurrent =
      isPlainObject(overrideObj) &&
      isPlainObject(overrideObj['global']) &&
      Object.hasOwn(overrideObj['global'], 'maxConcurrent');
    const explicitProviderConcurrent =
      isPlainObject(overrideObj) &&
      isPlainObject(overrideObj['providerDefaults']) &&
      Object.hasOwn(overrideObj['providerDefaults'], 'maxConcurrent');
    const shouldMigrateMaxInput =
      policy.request.maxInputTokens === LEGACY_DEFAULT_MAX_INPUT_TOKENS && !explicitRequestCap;
    const shouldMigrateConcurrency =
      policy.global.maxConcurrent === LEGACY_DEFAULT_GLOBAL_MAX_CONCURRENT &&
      policy.providerDefaults.maxConcurrent === LEGACY_DEFAULT_PROVIDER_MAX_CONCURRENT &&
      Object.keys(policy.providers).length === 0 &&
      !explicitGlobalConcurrent &&
      !explicitProviderConcurrent;
    if (shouldMigrateMaxInput || shouldMigrateConcurrency) {
      const migrated = validatePolicy({
        ...policy,
        ...(shouldMigrateConcurrency
          ? {
              global: {
                ...policy.global,
                maxConcurrent: DEFAULT_POLICY.global.maxConcurrent,
              },
              providerDefaults: {
                ...policy.providerDefaults,
                maxConcurrent: DEFAULT_POLICY.providerDefaults.maxConcurrent,
              },
            }
          : {}),
        ...(shouldMigrateMaxInput ? { request: { maxInputTokens: null } } : {}),
      });
      const notes: string[] = [];
      if (shouldMigrateMaxInput) notes.push('request.maxInputTokens: 8192 -> null');
      if (shouldMigrateConcurrency) {
        notes.push(
          `concurrency: global 2 -> ${DEFAULT_POLICY.global.maxConcurrent}, providerDefaults 1 -> ${DEFAULT_POLICY.providerDefaults.maxConcurrent}`,
        );
      }
      const desc = notes.join(', ');
      try {
        await atomicWriteFile(path, `${JSON.stringify(migrated, null, 2)}\n`);
        process.stderr.write(`[kernel] 已迁移存量 scheduler.json 历史默认值（${desc}）\n`);
      } catch (err: unknown) {
        process.stderr.write(
          `[kernel] 警告：迁移存量 scheduler.json（${desc}）写入磁盘失败，本次仅在内存按新默认值运行：${err instanceof Error ? err.message : String(err)}\n`,
        );
      }
      return migrated;
    }
    return policy;
  }

  async #loadOrInitPersonaConfig(path: string): Promise<PersonaConfig> {
    let raw: unknown;
    try {
      raw = await readJsonFile(path, 'persona-config.json');
    } catch (err: unknown) {
      if (!this.#allowConfigCreate || !isEnoentCause(err)) throw err;
      const fresh = this.#buildPersonaConfig();
      await atomicWriteFile(path, `${JSON.stringify(fresh, null, 2)}\n`);
      return fresh;
    }

    /**
     * 升级路径：系统模板（`SYSTEM_CONSTRAINTS_TEMPLATE`）内容变了，
     * 派生出来的 `systemConstraintsVersion` 自然对不上 —— 这是预期中的演进，
     * 不是数据损坏。
     *
     * 处理原则：
     *   - `assemblyOrder` 是**用户可能改过**的配置，对它做版本校验但**不自动改**：
     *     顺序变了说明有人动过，必须停下来（改顺序会实质改变 prompt 结构）。
     *   - `systemConstraintsVersion` 是**代码派生**的，用户无从修改。
     *     它不一致只意味着"代码升级了"，直接以代码为准并回写。
     *
     * 回写失败不影响启动：配置本身仍然自洽（用的是代码里的新模板），
     * 下次启动会再试。
     */
    const validated = this.#validatePersonaConfig(raw, { allowSystemConstraintDrift: true });
    const onDisk = raw as Record<string, unknown>;
    if (onDisk['systemConstraintsVersion'] !== validated.systemConstraintsVersion) {
      try {
        await atomicWriteFile(path, `${JSON.stringify(validated, null, 2)}\n`);
      } catch {
        /* 回写失败不阻塞启动；下次再试 */
      }
    }
    return validated;
  }

  #buildInitialPolicy(): SchedulerPolicy {
    if (this.#options.limitsOverride === undefined) return DEFAULT_POLICY;
    return mergePolicyOverrides(DEFAULT_POLICY, this.#options.limitsOverride);
  }

  #buildPersonaConfig(): PersonaConfig {
    return this.#validatePersonaConfig({
      schemaVersion: 1,
      systemConstraintsVersion: SYSTEM_CONSTRAINTS_VERSION,
      assemblyOrderVersion: computeAssemblyOrderVersion(DEFAULT_ASSEMBLY_ORDER),
      assemblyOrder: [...DEFAULT_ASSEMBLY_ORDER],
    });
  }

  #validatePersonaConfig(
    raw: unknown,
    options: { readonly allowSystemConstraintDrift?: boolean } = {},
  ): PersonaConfig {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new WispError('STATE_CORRUPT', 'persona-config.json 必须是对象');
    }
    const obj = raw as Record<string, unknown>;
    const allowed = [
      'schemaVersion',
      'systemConstraintsVersion',
      'assemblyOrderVersion',
      'assemblyOrder',
    ];
    for (const key of Object.keys(obj)) {
      if (!allowed.includes(key)) {
        throw new WispError('STATE_CORRUPT', `persona-config.json 含未知字段：${key}`);
      }
    }
    if (obj['schemaVersion'] !== 1) {
      throw new WispError('STATE_CORRUPT', 'persona-config.json schemaVersion 不支持');
    }
    const order = obj['assemblyOrder'];
    if (!Array.isArray(order) || order.length !== 8) {
      throw new WispError('STATE_CORRUPT', 'assemblyOrder 必须是 8 段');
    }
    const seen = new Set<string>();
    for (const name of order) {
      if (typeof name !== 'string') {
        throw new WispError('STATE_CORRUPT', 'assemblyOrder 段名必须是字符串');
      }
      if (seen.has(name)) {
        throw new WispError('STATE_CORRUPT', `assemblyOrder 重复段：${name}`);
      }
      seen.add(name);
    }
    if (order[0] !== 'system' || order[1] !== 'identity') {
      throw new WispError('STATE_CORRUPT', 'assemblyOrder 前两位必须固定为 system / identity');
    }

    // 两版本都是内容派生：配置里的值必须与实际内容一致。
    //
    // assemblyOrder 允许用户改，所以不一致一律拒绝 —— 顺序变了意味着
    // prompt 结构实质变化，必须人工确认。
    //
    // systemConstraintsVersion 完全是代码派生的，用户无从修改；不一致
    // 只说明代码升级了。调用方允许时以代码为准（由 #loadOrInitPersonaConfig
    // 回写），这样系统模板迭代不需要用户手工改 JSON。
    const expectedSystem = SYSTEM_CONSTRAINTS_VERSION;
    const expectedOrder = computeAssemblyOrderVersion(order as readonly string[]);
    const driftAllowed = options.allowSystemConstraintDrift === true;
    if (obj['systemConstraintsVersion'] !== expectedSystem && !driftAllowed) {
      throw new WispError(
        'STATE_CORRUPT',
        'persona-config.json 的 systemConstraintsVersion 与实际系统模板不符',
        { expected: expectedSystem, actual: obj['systemConstraintsVersion'] },
      );
    }
    if (obj['assemblyOrderVersion'] !== expectedOrder) {
      throw new WispError(
        'STATE_CORRUPT',
        'persona-config.json 的 assemblyOrderVersion 与实际数组不符',
        { expected: expectedOrder, actual: obj['assemblyOrderVersion'] },
      );
    }

    return {
      schemaVersion: 1,
      systemConstraintsVersion: expectedSystem,
      assemblyOrderVersion: expectedOrder,
      assemblyOrder: [...(order as string[])],
    };
  }

  /** 所有 state 变更串行，写一个完整快照。 */
  async commitState(mutate: (current: KernelState) => KernelState): Promise<KernelState> {
    let release: () => void = () => undefined;
    const previous = this.#stateLock;
    this.#stateLock = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      const next = mutate(this.#state);
      const stamped: KernelState = {
        ...next,
        updatedAtMs: this.#clock.wallNow(),
      };

      if (this.#faults !== null && this.#faults.enabled) {
        await this.#faults.hit('state-before-rename', {
          requestId: null,
          lastSeq: this.#ledger?.lastSeq ?? null,
        });
      }

      const path = join(this.#dataDir, 'kernel', 'state.json');
      try {
        await atomicWriteFile(path, serializeState(stamped));
      } catch (err: unknown) {
        // 原子替换失败：不打开 gate、不删旧目标以重试
        this.#gate.fault('state 原子写失败');
        this.#phase = 'faulted';
        throw new WispError('STATE_WRITE_FAILED', 'state 原子写失败', {
          cause: err instanceof Error ? err.message : String(err),
        });
      }

      this.#state = stamped;
      for (const listener of this.#snapshotListeners) {
        try {
          listener(stamped);
        } catch {
          /* 监听器异常不影响状态提交 */
        }
      }
      return stamped;
    } finally {
      release();
    }
  }

  onStateCommitted(listener: (state: KernelState) => void): () => void {
    this.#snapshotListeners.add(listener);
    return () => this.#snapshotListeners.delete(listener);
  }

  requirePolicy(): SchedulerPolicy {
    if (this.#policy === null) throw new Error('策略尚未加载');
    return this.#policy;
  }

  requirePersonaConfig(): PersonaConfig {
    if (this.#personaConfig === null) throw new Error('persona-config 尚未加载');
    return this.#personaConfig;
  }

  entityManager(): EntityManager {
    if (this.#entities === null) throw new Error('EntityManager 尚未装配');
    return this.#entities;
  }

  /**
   * 创建实体（design §8.1 / §12.1 第 3 条）—— **唯一**的创建入口。
   *
   * 为什么必须走这里而不是直接 `entityManager().create()`：
   * `entity.create` 的入参里有 `model.providerId`，而提供商的生命周期由
   * `ProviderService` 管理。若创建的机器人与某个**不存在**的 providerId 绑定，
   * 后面每次调度都会在"用哪个端点/哪把 Key"上失败，而错误信息离创建点很远。
   *
   * 固定锁序 **Provider → Entity → state**，禁止反向：
   *   1. 持 ProviderLock：断言 providerId 存在（不存在 → PROVIDER_NOT_FOUND）
   *   2. 释放 ProviderLock，持 EntityManager 内部锁完成登记
   *   3. 构造 Actor、（可选）写入 state
   *
   * 不嵌套持锁：ProviderService 的 lock 与 EntityManager 的 lock 不同时持有，
   * 避免任一处新增反向调用时形成死锁。
   *
   * @param input 与 `entity.create` 完全相同的入参（透传给 EntityManager）
   */
  async createEntity(input: unknown): Promise<{
    readonly id: string;
    readonly status: 'active';
    readonly fingerprint: string;
    readonly configVersion: number;
    readonly config: EntityConfig;
    readonly warnings: readonly string[];
  }> {
    // ---- 1. Provider 段：如果显式指定了 providerId，必须先断言它存在 ----
    //
    // `model` 在 `expandCreateInput` 里是可选的（有 DEFAULT_PROVIDER_ID 兜底），
    // 所以这里不能要求必填 —— 只有调用方**真的指定**了提供商时才校验。
    // 一旦指定就不许悬空：否则实体会绑到一个不存在的提供商，故障点被推迟到调度期。
    const explicitProviderId = readExplicitProviderId(input);
    if (explicitProviderId !== null) {
      await this.providers.assertProviderExists(explicitProviderId);
    }

    // ---- 2. Entity 段：登记实体 ----
    const manager = this.entityManager();
    const created = await manager.create(input);

    // ---- 3. 挂载 EntityScope 并造 Actor（失败不回滚实体：孤儿由 orphanIds 兜底，可重试） ----
    try {
      await this.#ensureEntityScope(created.id);
      this.actorForNewEntity?.(created.id);
    } catch {
      /* Actor 构造失败不阻断创建：实体已登记，下一次调度会重建 */
    }

    return created;
  }

  /**
   * 更新实体档案（`entity.update`）—— **唯一**的更新入口。
   *
   * 与 `createEntity` 同一条纪律：`model.providerId` 归 `ProviderService` 管，
   * 换绑到一个不存在的提供商必须在此处就拒，而不是拖到下一次调度。
   *
   * 锁序 **Provider → Entity → state**，与 `createEntity` 逐字一致：
   *   1. 若本次提交**把 providerId 改成了另一个值**，先在不持有 Entity 锁时断言它存在
   *   2. 释放 ProviderLock 后进 `EntityManager` 完成读-验-算-写-刷新
   *   3. 成功后重建 Actor 并原地刷新插件作用域
   *
   * **只在「换成不同值」时断言**，与提交里有没有出现该字段无关。原因有两条：
   *   - 界面提交的是整张表单，「服务商没动」也会原样带上现值。若见到字段就断言，
   *     一次只改名字的保存也会因为提供商记录被外部删掉而失败 —— 那与本次改动无关。
   *   - 创建期已经断言过一次；只要值没变，那次的结论仍然成立。反过来，`stub` 这类
   *     由内核注入、并不落在 `providers.json` 里的提供商，见字段就断言会直接拒掉
   *     一条完全合法的幂等提交。
   *
   * @param rawInput 与 `entity.update` 控制面入参相同（由 `parseEntityUpdateInput` 解析）
   */
  async updateEntity(rawInput: unknown): Promise<EntityUpdateResult> {
    // ---- 1. Provider 段：仅当确实换绑时才断言 ----
    const explicitProviderId = readExplicitProviderId(rawInput);
    if (explicitProviderId !== null) {
      const entityId = readExplicitEntityId(rawInput);
      const currentProviderId =
        entityId === null ? null : (this.#entities?.get(entityId)?.config.model.providerId ?? null);
      if (currentProviderId === null || currentProviderId !== explicitProviderId) {
        await this.providers.assertProviderExists(explicitProviderId);
      }
    }

    // ---- 2. Entity 段：读-验-算-写（内部固定 fence → changeLock 锁序） ----
    const manager = this.entityManager();
    const updated = await manager.update(rawInput, {
      policyMaxInputTokens: this.requirePolicy().request.maxInputTokens,
    });

    if (!updated.changed) return updated;

    // ---- 3. 运行态刷新（**不** detach 作用域：那会清掉正在进行的游戏会话） ----
    //
    // Actor 持有的是构造期快照，必须用同一把 `rt.handle` 重建；
    // `#actors` 只增不删，直接覆盖同一 key 即可让下一次调度拿到新 config。
    const rt = manager.get(updated.entityId);
    if (rt !== undefined && rt.handle !== null && this.#loopRunner !== null) {
      const actor = new EntityActor({
        bootId: this.#bootId,
        config: rt.config,
        persona: rt.persona,
        handle: rt.handle,
        gate: this.#gate,
        getState: () => this.#state,
        executeMainTurn: (input, opts) =>
          this.#executeEntityMainTurn(updated.entityId, input, opts),
      });
      this.#actors.set(updated.entityId, actor);
    }

    // 插件作用域：只换快照，不 dispose。`EntityScope.config` / `persona` 是 getter，
    // 已分发出去的 scope 引用会立刻读到新值。
    //
    // 返回 `false` 有两种含义，必须分开看：
    //   - **未挂载作用域**：合法状态，`#ensureEntityScope` 下次挂载时会带上新快照；
    //   - **正在 dispose**：说明实体正在被拆（`deleting` 路径），此时这次热生效
    //     「落空」了。最终一致性由后续重新 attach 兜住，但界面以为已经生效，
    //     所以留一条 warn —— 这类静默落空在真机上极难从现象反推。
    const scopeRefreshed = this.#cordisHost?.entities.updateEntitySnapshot(updated.entityId, {
      config: updated.config,
      persona: updated.personaContent,
    });
    if (scopeRefreshed === false && this.#cordisHost !== null) {
      // 只有「宿主存在但没刷成」才 warn：宿主为 null 是 CLI / 测试路径，不是异常。
      // 用 stderr 而非沉默：这类「保存成功但热生效落空」在真机上无法从现象反推。
      process.stderr.write(
        `[entity.update] 插件作用域未刷新（实体可能正在 dispose）：` +
          `entityId=${updated.entityId} configVersion=${String(updated.configVersion)}\n`,
      );
    }

    return updated;
  }

  /**
   * 实体状态变更的统一出口。
   *
   * 抽成独立方法是因为 `entity.restore` 需要**推迟**发这条通知：恢复流程里
   * 「状态变成 active」发生在前，而新 Actor 与插件作用域的挂载在后。
   * 若照旧在 `EntityManager.restore` 内部就发，所有订阅方都会在那一刻看到
   * 一个没有 Actor、没有作用域的实体 —— play 自主性据此判定不 eligible 后
   * 不会自愈，直到用户主动说一句话才靠 `#ensureEntityMainTurn` 内联补挂。
   */
  #emitEntityStatusChange(entityId: string, status: 'active' | 'paused' | 'deleting'): void {
    if (status === 'deleting') {
      this.#loopRunner?.abortEntity(
        entityId,
        new WispError('ENTITY_UNAVAILABLE', '实体已进入 deleting 状态', { entityId }),
      );
      // 旧 Actor 必须立刻从表里摘掉：它持有的是刚被撤销的 `MemoryHandle`，
      // 留着会让恢复后的 `actorForNewEntity` 直接复用一个死句柄
      // （表现为「恢复成功了，但一发消息就 MEMORY_HANDLE_REVOKED」）。
      this.#actors.delete(entityId);
      this.#trackDetach(entityId);
    } else if (status === 'paused') {
      this.#loopRunner?.abortEntity(
        entityId,
        new WispError('ENTITY_UNAVAILABLE', '实体已暂停', { entityId }),
      );
    }
    if (this.#cordisHost !== null && (status === 'paused' || status === 'active')) {
      void runSerialVoid(
        this.#cordisHost.rootCtx,
        'entity/status-changed',
        [{ entityId, status }],
        {
          containErrors: true,
          onError: (err) => {
            process.stderr.write(
              `[cordis] 监听器异常（entity/status-changed）：${err instanceof Error ? err.message : String(err)}\n`,
            );
          },
        },
      );
    }
    for (const listener of this.#entityStatusListeners) {
      try {
        listener(entityId, status);
      } catch {
        /* 外围监听器异常不得阻断实体状态迁移 */
      }
    }
  }

  /**
   * 把实体移入回收站（`entity.mark-deleting`）—— 生命周期门面。
   *
   * 为什么不直接调 `EntityManager.markDeleting`：拆作用域是异步的，而恢复 /
   * 彻底删除必须能等它。这里把「已经发出的 detach」记进 `#pendingDetaches`，
   * 由 `restoreEntity` / `purgeEntity` 在入口 await。
   * Actor 的清理由 `onStatusChange('deleting')` 负责（见构造处）。
   */
  async markEntityDeleting(entityId: string): Promise<{
    readonly entityId: string;
    readonly status: 'deleting';
    readonly revoked: true;
    readonly dataDeleted: false;
    readonly runEpoch: number;
    readonly controlEpoch: number;
  }> {
    const manager = this.entityManager();
    const result = await manager.markDeleting(entityId);
    // 兜底：`onStatusChange` 里已经发起过一次 detach，若那时宿主还没装配
    // （CLI / 测试路径），这里补发一次。`#trackDetach` 对同一 id 幂等。
    if (this.#pendingDetaches.get(entityId) === undefined) {
      this.#trackDetach(entityId);
    }
    await this.#settleDetach(entityId);
    return result;
  }

  /**
   * 从回收站恢复实体（`entity.restore`）。
   *
   * 三条必须在**同一处**完成的动作，所以封装成门面而不是让 Control 逐个拼：
   *   1. 等该实体在途的 detach 结束（否则新作用域会挂到正在 dispose 的旧树上）；
   *   2. `EntityManager.restore` 重新开库、重载人格、双 epoch 递增并落盘；
   *   3. **无条件重建并替换** `#actors` 里那一项，再 `await` 新作用域挂载。
   *
   * 第 3 步不能写成「有就复用」：旧 Actor 持有的是移入回收站时被
   * `revoke()` 的那个 `MemoryHandle`，复用会让恢复后的第一次对话直接报
   * `MEMORY_HANDLE_REVOKED`。
   */
  async restoreEntity(entityId: string): Promise<{
    readonly entityId: string;
    readonly status: 'active';
    readonly runEpoch: number;
    readonly controlEpoch: number;
  }> {
    // 先等旧 detach 收尾：它内部会 dispose 旧的作用域并解绑身体，
    // 与即将进行的 attach 是互斥的。
    await this.#settleDetach(entityId);

    const manager = this.entityManager();
    const restored = await manager.restore(entityId);

    const rt = manager.get(entityId);
    if (rt !== undefined && rt.handle !== null && this.#loopRunner !== null) {
      const actor = new EntityActor({
        bootId: this.#bootId,
        config: rt.config,
        persona: rt.persona,
        handle: rt.handle,
        gate: this.#gate,
        getState: () => this.#state,
        executeMainTurn: (input, opts) => this.#executeEntityMainTurn(entityId, input, opts),
      });
      this.#actors.set(entityId, actor);
    }

    // 重新挂 Cordis 作用域。失败不回滚实体状态：实体已经是 active 且有句柄，
    // 下一次 `#executeEntityMainTurn` 的 `#ensureEntityScope` 会再试一次；
    // 回滚反而会把一个可用的实体重新塞回回收站。
    let scopeOk = true;
    try {
      await this.#ensureEntityScope(entityId);
    } catch (err: unknown) {
      scopeOk = false;
      process.stderr.write(
        `[entity.restore] 插件作用域重新挂载失败（${entityId}）：` +
          `${err instanceof Error ? err.message : String(err)}\n`,
      );
    }

    // 状态通知放在**最后**：此时 `#actors` 已有新 Actor、插件作用域也已就绪，
    // 订阅方（play 自主性、世界视图、插件工具可见性）收到 'active' 时看到的
    // 是一个真正可用的实体，而不是一个「状态是 active、但什么都还没有」的壳。
    //
    // 作用域挂载失败时仍然通知：实体确实已经恢复可用（能对话、能查详情），
    // 只是插件能力暂时缺位，让它保持「不可见」反而会掩盖问题。
    this.#emitEntityStatusChange(entityId, 'active');

    return restored;
  }

  /**
   * 彻底物理删除（`entity.purge`）。
   *
   * 与 `restoreEntity` 同样的第一条纪律：先等旧 detach 结束 —— 那次 detach 会
   * 去解绑 @wisp/play 的身体并写世界存档，若它拖到目录被 `rm` 之后，
   * 就会在已删除的目录下重新写文件。
   *
   * 顺序是先取消在途工作、等 detach、再交给 `EntityManager.purge` 做
   * 三步暂存删除；`#actors` 的清理必须在状态提交**之后**（purge 内部完成），
   * 因为它在失败时要保持 Actor 可用，让用户可以重试。
   */
  async purgeEntity(entityId: string): Promise<{
    readonly entityId: string;
    readonly purged: true;
    readonly dataDeleted: true;
  }> {
    // 取消调度与该实体在主循环上的在途回合（管理器内部还会再取消一次，幂等）。
    this.#scheduler?.cancelEntity(entityId, 'entity-purge');
    this.#loopRunner?.abortEntity(
      entityId,
      new WispError('ENTITY_UNAVAILABLE', '实体已被彻底删除', { entityId }),
    );

    await this.#settleDetach(entityId);
    await this.#liveTrace?.flushEntityPersistence(entityId);

    const manager = this.entityManager();
    const result = await manager.purge(entityId);
    this.#actors.delete(entityId);
    this.#pendingDetaches.delete(entityId);
    this.#liveTrace?.clearEntity(entityId);
    await this.#groupChatService?.removeMember(entityId).catch(() => undefined);
    return result;
  }

  /**
   * 发起一次实体作用域拆分并记录在案。
   *
   * 同一实体重复调用是幂等的：直接复用已在途的那个 Promise，不再发第二次
   * `detachEntity`（它虽然自身幂等，但并发的两次会各自 dispose 同一棵树）。
   */
  #trackDetach(entityId: string): void {
    if (this.#pendingDetaches.has(entityId)) return;
    const host = this.#cordisHost;
    if (host === null) return;
    const pending = host.entities
      .detachEntity(entityId)
      .catch(() => undefined)
      .finally(() => {
        // 只有"表里还是这一次"才摘：期间若被重新发起（新的一轮 detach），
        // 摘掉会让 `#settleDetach` 误以为已经收尾。
        if (this.#pendingDetaches.get(entityId) === pending) {
          this.#pendingDetaches.delete(entityId);
        }
      });
    this.#pendingDetaches.set(entityId, pending);
  }

  /** 等该实体在途的作用域拆分裂全部结束；没有在途项时立即返回。 */
  async #settleDetach(entityId: string): Promise<void> {
    // 循环而不是只 await 一次：await 期间可能又有新的 detach 被发起
    // （例如 restore 失败后用户再点一次移入回收站）。
    for (;;) {
      const pending = this.#pendingDetaches.get(entityId);
      if (pending === undefined) return;
      await pending;
      if (this.#pendingDetaches.get(entityId) === pending) {
        this.#pendingDetaches.delete(entityId);
        return;
      }
    }
  }

  worldIngress(): WorldIngressStub {
    if (this.#world === null) throw new Error('WorldIngress 尚未装配');
    return this.#world;
  }

  peerIngress(): PeerIngressStub {
    if (this.#peer === null) throw new Error('PeerIngress 尚未装配');
    return this.#peer;
  }

  actionArbiter(): ActionArbiter {
    if (this.#arbiter === null) throw new Error('Arbiter 尚未装配');
    return this.#arbiter;
  }

  actionSink(): TestActionSink {
    if (this.#sink === null) throw new Error('Sink 尚未装配');
    return this.#sink;
  }

  recorder(): ExperimentRecorder {
    if (this.#recorder === null) throw new Error('Recorder 尚未装配');
    return this.#recorder;
  }

  gate(): Gate {
    return this.#gate;
  }

  /**
   * 诊断开关的只读视图。
   *
   * 内核尚未完成装配时（`start()` 之前）返回默认关闭视图，而不是抛错：
   * 控制台可能在 ready 之前就拉一次 `kernel.status`，那时没有任何东西可诊断，
   * 「默认关闭」是如实答案。
   */
  diagnostics(): KernelDiagnosticsView {
    const holder = this.#diagnostics;
    if (holder === null) {
      return { captureReasoning: false, source: 'default', updatedAtMs: null };
    }
    return holder.view();
  }

  /** 采集侧高频调用：不走对象分配。 */
  isCaptureReasoningEnabled(): boolean {
    return this.#diagnostics?.isCaptureReasoningEnabled() ?? false;
  }

  /** 运行期热切换诊断开关（环境变量锁定时抛 INVALID_STATE）。 */
  async setDiagnostics(input: {
    readonly captureReasoning: boolean;
  }): Promise<KernelDiagnosticsView> {
    const holder = this.#diagnostics;
    if (holder === null) {
      throw new WispError('KERNEL_NOT_READY', '内核尚未完成装配，诊断配置不可修改');
    }
    return holder.set(input);
  }

  fence(): ResultCommitFence {
    return this.#fence;
  }

  clock(): Clock {
    return this.#clock;
  }

  registry(): GatewayRegistry {
    if (this.#registry === null) throw new Error('Registry 尚未装配');
    return this.#registry;
  }

  #entityPolicyFor(entityId: string): {
    readonly maxConcurrent: number;
    readonly requestsPerMinute: number;
    readonly requestsPerHour: number;
  } {
    const policy = this.requirePolicy();
    return policy.entities[entityId] ?? policy.entityDefaults;
  }

  testMode(): boolean {
    return this.#options.testMode === true;
  }

  /** 新建实体后补造 Actor（创建流程最后一步）。 */
  actorForNewEntity(entityId: string): EntityActor | null {
    const manager = this.#entities;
    if (manager === null) return null;
    const rt = manager.get(entityId);
    if (rt === undefined) return null;
    if (this.#actors.has(entityId)) return this.#actors.get(entityId) ?? null;
    // 回收站中的实体没有句柄，不能造 Actor —— `EntityActor` 的构造契约要求
    // 一个可用的 `MemoryHandle`，塞 `null` 进去只会在第一次 append 时炸。
    if (rt.handle === null) return null;

    if (this.#loopRunner === null) return null;

    const actor = new EntityActor({
      bootId: this.#bootId,
      config: rt.config,
      persona: rt.persona,
      handle: rt.handle,
      gate: this.#gate,
      getState: () => this.#state,
      executeMainTurn: (input, opts) => this.#executeEntityMainTurn(entityId, input, opts),
    });
    this.#actors.set(entityId, actor);
    return actor;
  }

  #workStampFor(entityId: string): {
    readonly bootId: string;
    readonly entityId: string;
    readonly runEpoch: number;
    readonly controlEpoch: number;
    readonly configVersion: number;
    readonly personaFingerprint: string;
    readonly session: null;
  } {
    const entry = this.#state.entities[entityId];
    const rt = this.#entities?.get(entityId);
    if (entry === undefined || rt === undefined) {
      throw new WispError('ENTITY_UNAVAILABLE', `实体未注册：${entityId}`, { entityId });
    }
    return {
      bootId: this.#bootId,
      entityId,
      runEpoch: entry.runEpoch,
      controlEpoch: entry.controlEpoch,
      configVersion: rt.config.configVersion,
      personaFingerprint: rt.config.persona.fingerprint,
      session: null,
    };
  }

  /**
   * 解析某个 provider/model 组合的有效上下文窗口（四级确定性解析）。
   *
   * 这是内核里**唯一**一处把「实体配置 + 提供商探测缓存 + 离线目录」汇总成
   * 有效窗口的计算点。`EntityLoopRunner`、`SessionDistiller`、
   * `EntityManager` 的预算预检与 `model.resolve-context` RPC 全部走这里，
   * 避免同一个口径在四处各写一遍、迟早漂移。
   *
   * 纯读：不写缓存、不发网络请求、不改任何状态。
   *
   * @param input `explicitContextWindowTokens` 为 `entity.json` 里的原值
   *   （`null` 表示自动跟随）；传入 `modelOverride` 场景时用**实际被调用**的
   *   provider/model，否则用实体绑定的那一组。`providerId` 为 `null`/空串表示
   *   「这个模型还没绑定提供商」（桌面端表单预览阶段），此时跳过探测缓存、
   *   直接查离线目录。
   */
  resolveEntityContextWindow(input: {
    readonly entityId?: string;
    readonly providerId: string | null;
    readonly modelId: string;
    readonly explicitContextWindowTokens: number | null;
  }): ResolvedContextWindow {
    const providerId = input.providerId !== null && input.providerId !== '' ? input.providerId : null;
    const record = providerId === null ? undefined : this.#providers?.store.find(providerId);
    // `providers.json` 里没有这个 id 时不立刻降级：插件 Provider 的模型目录
    // 同样带窗口上限，丢这条路径会让插件模型的预算永远走 fallback。
    const pluginModels =
      record === undefined && providerId !== null
        ? (this.#pluginProviders?.modelsOf(providerId) ?? null)
        : null;
    return resolveContextWindow({
      explicitContextWindowTokens: input.explicitContextWindowTokens,
      providerId: providerId ?? '',
      modelId: input.modelId,
      models: record?.modelsCache?.models ?? pluginModels,
    });
  }

  /** Plugin-managed LLM provider registry (`null` before assembly / after teardown). */
  pluginProviderRegistry(): LlmProviderRegistry | null {
    return this.#pluginProviders;
  }

  /** LLM service surface (protocol descriptors, provider catalog); `null` before assembly. */
  llmService(): CordisHost['llm'] | null {
    return this.#cordisHost?.llm ?? null;
  }

  async #ensureEntityScope(entityId: string): Promise<void> {
    const host = this.#cordisHost;
    const manager = this.#entities;
    if (host === null || manager === null) return;
    if (host.entities.get(entityId) !== undefined) return;
    const rt = manager.get(entityId);
    // 回收站里的实体既没有句柄、也不该有插件作用域：`handle === null` 时
    // 直接返回，免得把一个 null 记忆能力挂进作用域（插件会在第一次 memory 调用时炸）。
    if (rt === undefined || rt.status === 'deleting' || rt.handle === null) return;
    await host.entities.attachEntity({
      entityId: rt.config.id,
      memory: rt.handle,
      persona: rt.persona.content,
      config: rt.config,
    });
  }

  async #executeEntityMainTurn(
    entityId: string,
    input: TriggerInput,
    options?: ExecuteTurnOptions,
  ): Promise<TurnExecutionDetail> {
    const host = this.#cordisHost;
    const runner = this.#loopRunner;
    if (host === null || runner === null) {
      throw new WispError('KERNEL_NOT_READY', 'EntityLoopRunner 尚未装配', { entityId });
    }
    await this.#ensureEntityScope(entityId);
    const scope = host.entities.get(entityId);
    if (scope === undefined) {
      throw new WispError('ENTITY_UNAVAILABLE', `实体作用域不可用：${entityId}`, { entityId });
    }
    return await runner.executeTurnDetailed(
      scope,
      DEFAULT_MAIN_LOOP_SPEC,
      scope.loops.main.ctx,
      input,
      options,
    );
  }

  /** `test.task.submit`：经**同一** Scheduler 提交 connectivity-test / retry。 */
  async submitTestTask(
    actor: EntityActor,
    taskType: 'connectivity-test' | 'retry' | 'idle',
    payload: unknown,
  ): Promise<{
    readonly requestId: string;
    readonly resultCode: string;
    readonly text: string | null;
    readonly actionsExecuted: number;
  }> {
    if (taskType === 'idle') {
      throw new WispError('TASK_DISABLED', '第 0 步不开放 idle 任务');
    }
    return actor.runTestTask(taskType, payload);
  }

  /**
   * `test.await-idle`：等待本进程可释放任务 / 账本写 / 提交 fence 完成。
   * 不能在未释放 barrier 时假装 idle —— 超时即返回 busy。
   */
  async awaitIdle(deadlineMs: number): Promise<{
    readonly idle: boolean;
    readonly waitedMs: number;
    readonly snapshot: {
      readonly slotsGlobal: number;
      readonly slotsWaitingUser: number;
      readonly fenceInFlight: number;
      readonly outstandingCheckpoints: number;
    };
  }> {
    const startedAt = Date.now();
    const limit = Math.min(Math.max(deadlineMs, 1), 60_000);

    for (;;) {
      const slots = this.#scheduler?.slots;
      const snapshot = {
        slotsGlobal: slots?.global ?? 0,
        slotsWaitingUser: slots?.waitingUser ?? 0,
        fenceInFlight: this.#fence.inFlight,
        outstandingCheckpoints: this.#faults?.outstanding().length ?? 0,
      };
      const idle =
        snapshot.slotsGlobal === 0 &&
        snapshot.slotsWaitingUser === 0 &&
        (slots?.latestExternal ?? 0) === 0 &&
        (this.#loopRunner?.activeWorkCount ?? 0) === 0 &&
        snapshot.fenceInFlight === 0;
      if (idle) {
        return { idle: true, waitedMs: Date.now() - startedAt, snapshot };
      }
      if (Date.now() - startedAt > limit) {
        return { idle: false, waitedMs: Date.now() - startedAt, snapshot };
      }
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  /**
   * 工作戳同期性校验（Arbiter 与 Scheduler 共用）。
   *
   * 除了 bootId / status / 两个 epoch，还要比 `configVersion` 与
   * `personaFingerprint`：`entity.update` 虽然每次都递增 epoch（因此旧戳本就会
   * 失效），但那只是一种隐式约定。任何「只改配置不递增 epoch」的路径
   * （启动期 fingerprint 自愈、批量迁移）都会让在途旧回合带着旧人格把结果
   * 提交成功，且没有任何报错。这两个字段本来就在 stamp 里，比对成本两行。
   *
   * 参数类型显式列全（而不是只列四个），就是为了让「用了哪些字段」在签名上
   * 一眼可见 —— 之前正是收窄成四字段，才让这两项被悄悄漏掉。
   */
  #isStampCurrent(stamp: {
    readonly bootId: string;
    readonly entityId: string;
    readonly runEpoch: number;
    readonly controlEpoch: number;
    readonly configVersion: number;
    readonly personaFingerprint: string;
  }): { readonly ok: boolean; readonly reason?: string } {
    if (stamp.bootId !== this.#bootId) return { ok: false, reason: 'bootId 不匹配' };
    const entry = this.#state.entities[stamp.entityId];
    if (entry === undefined) return { ok: false, reason: '实体已不在注册表' };
    if (entry.status !== 'active') return { ok: false, reason: `实体状态 ${entry.status}` };
    if (entry.runEpoch !== stamp.runEpoch) {
      return { ok: false, reason: `runEpoch ${stamp.runEpoch} → ${entry.runEpoch}` };
    }
    if (entry.controlEpoch !== stamp.controlEpoch) {
      return { ok: false, reason: `controlEpoch ${stamp.controlEpoch} → ${entry.controlEpoch}` };
    }
    // 配置同期：戳里的版本/指纹必须等于该实体**此刻**的配置快照。
    const rt = this.#entities?.get(stamp.entityId);
    if (rt !== undefined) {
      if (stamp.configVersion !== rt.config.configVersion) {
        return {
          ok: false,
          reason: `configVersion ${stamp.configVersion} → ${rt.config.configVersion}`,
        };
      }
      if (stamp.personaFingerprint !== rt.config.persona.fingerprint) {
        return { ok: false, reason: 'personaFingerprint 已变化' };
      }
    }
    if (!this.#gate.running) return { ok: false, reason: `gate=${this.#gate.phase}` };
    return { ok: true };
  }

  // -------------------------------------------------------------------------
  // 急停 / 恢复
  // -------------------------------------------------------------------------

  /**
   * 全局急停（design.md §4.2）。
   *
   * 顺序固定：
   *   1. 同步关闭 gate 到 halting（不是返回"已持久急停"）
   *   2. 等 ResultCommitFence 结束，再取管理变更锁
   *   3. 若持久 halted 已 true → alreadyHalted=true，不重复递增
   *   4. affectedIds = 当前完整注册表；每个 affectedId 的 runEpoch+1 和 controlEpoch+1，
   *      在**一次**原子写里提交
   *   5. 持久提交成功后发布新内存快照、取消所有等待 / latest / 进行中请求
   *   6. 经动作出口 cancel / release 释放所有控制
   */
  async halt(reason: string | null): Promise<{
    readonly halted: boolean;
    readonly alreadyHalted: boolean;
    readonly affectedIds: readonly string[];
    readonly entities: readonly {
      readonly entityId: string;
      readonly before: { readonly runEpoch: number; readonly controlEpoch: number };
      readonly after: { readonly runEpoch: number; readonly controlEpoch: number };
    }[];
    readonly haltGeneration: number;
    readonly revision: number;
  }> {
    if (reason !== null && [...reason].length > 256) {
      throw new WispError('INVALID_PARAMS', 'halt 原因超过 256 code points');
    }

    // 1. 同步关闭 gate，并立即异步触发 `kernel/halt`（不等 fence.drain() 与 state 落盘，保证 Worker <20ms 急停）
    if (this.#gate.phase === 'running') {
      this.#gate.setPhase('halting');
      this.#phase = 'halting';
    }
    const earlyHaltDispatch =
      this.#cordisHost !== null
        ? this.#cordisHost.dispatchHalt(reason).catch(() => undefined)
        : null;

    // 1.5 立刻中止在途模型探测：不能等 10 秒网络锁，也不能让探测继续占着通道
    this.#providers?.cancelInFlightProbes();

    // 2. 等提交临界区结束
    await this.#fence.drain();

    // 3/4. 串行化：同一转换只发生一次
    let release: () => void = () => undefined;
    const previous = this.#stateLock;
    this.#stateLock = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      if (this.#state.halted) {
        this.#gate.setPhase('halted');
        this.#phase = 'halted';
        this.#scheduler?.clearWaitingSlots();
        return {
          halted: true,
          alreadyHalted: true,
          affectedIds: Object.keys(this.#state.entities),
          entities: [],
          haltGeneration: this.#state.haltGeneration,
          revision: this.#state.revision,
        };
      }

      const affectedIds = Object.keys(this.#state.entities);
      const before: Record<string, EntityRegistryEntry> = { ...this.#state.entities };

      const next: KernelState = {
        ...this.#state,
        halted: true,
        haltGeneration: this.#state.haltGeneration + 1,
        haltReason: reason,
        revision: this.#state.revision + 1,
        updatedAtMs: this.#clock.wallNow(),
        entities: Object.fromEntries(
          Object.entries(this.#state.entities).map(([id, entry]) => [
            id,
            {
              status: entry.status,
              runEpoch: entry.runEpoch + 1,
              controlEpoch: entry.controlEpoch + 1,
            },
          ]),
        ),
      };

      if (this.#faults !== null && this.#faults.enabled) {
        await this.#faults.hit('state-before-rename', {
          requestId: null,
          lastSeq: this.#ledger?.lastSeq ?? null,
        });
      }

      const path = join(this.#dataDir, 'kernel', 'state.json');
      try {
        await atomicWriteFile(path, serializeState(next));
      } catch (err: unknown) {
        // 持久写失败：保持 halting / faulted 的关闭 gate，不做 epoch++ 后假成功
        this.#phase = 'faulted';
        this.#gate.fault('halt 持久化失败');
        throw new WispError('STATE_WRITE_FAILED', 'halt 持久化失败', {
          cause: err instanceof Error ? err.message : String(err),
        });
      }

      this.#state = next;
      for (const listener of this.#snapshotListeners) {
        try {
          listener(next);
        } catch {
          /* 忽略 */
        }
      }

      // 5. 发布新内存快照后，取消所有工作与在途循环
      this.#gate.setPhase('halted');
      this.#phase = 'halted';
      this.#loopRunner?.abortAll(new WispError('KERNEL_HALTED', 'kernel.halt'));
      this.#scheduler?.clearWaitingSlots();
      this.#scheduler?.cancelAll('kernel.halt');

      // 5.5 等待提前触发的急停广播完成，并在终态 `halted` 下幂等广播 `kernel/halt`
      if (earlyHaltDispatch !== null) {
        await earlyHaltDispatch;
      }
      if (this.#cordisHost !== null) {
        this.#acpManager?.haltAll(reason ?? 'kernel-halt');
        await this.#cordisHost.dispatchHalt(reason);
      }

      // 6. 经动作出口 cancel / release
      for (const capabilityId of ['test.noop']) {
        this.#arbiter?.releaseControl(capabilityId, 'kernel.halt');
      }

      return {
        halted: true,
        alreadyHalted: false,
        affectedIds,
        entities: affectedIds.map((id) => {
          const b = before[id] ?? { runEpoch: 0, controlEpoch: 0 };
          const a = next.entities[id] ?? { runEpoch: 0, controlEpoch: 0 };
          return {
            entityId: id,
            before: { runEpoch: b.runEpoch, controlEpoch: b.controlEpoch },
            after: { runEpoch: a.runEpoch, controlEpoch: a.controlEpoch },
          };
        }),
        haltGeneration: next.haltGeneration,
        revision: next.revision,
      };
    } finally {
      release();
    }
  }

  /**
   * 显式恢复（design.md §4.4）。只有持有本次 control 凭据的调用能到这里。
   *
   * 依赖不健康不能靠 resume 旁路；haltGeneration 与实体两种 epoch **不减、不复位**。
   */
  async resume(): Promise<{
    readonly halted: false;
    readonly revision: number;
    readonly alreadyRunning: boolean;
  }> {
    if (this.#gate.phase === 'running') {
      return { halted: false, revision: this.#state.revision, alreadyRunning: true };
    }

    // 依赖健康检查：账本 / worker / **状态写端**（design §4.4 `:541`）。
    // 故障未解不能靠 resume 旁路 —— 所以 faulted 必须在这里被拦住，
    // 不能先 setPhase('resuming') 把 faulted 覆盖掉再往下走。
    if (this.#gate.phase === 'faulted') {
      throw new WispError(
        'STATE_WRITE_FAILED',
        `内核处于故障态，不能 resume：${this.#gate.faultReason ?? '未知故障'}`,
        { phase: this.#gate.phase, reason: this.#gate.faultReason },
      );
    }
    if (this.#ledger === null || this.#ledger.unhealthy) {
      throw new WispError('LEDGER_CORRUPT', '账本不健康，不能 resume');
    }
    if (this.#memoryStore === null || this.#memoryStore.faulted !== null) {
      throw new WispError('MEMORY_WORKER_UNAVAILABLE', 'memory worker 故障，不能 resume');
    }

    this.#gate.setPhase('resuming');
    this.#phase = 'resuming';

    let release: () => void = () => undefined;
    const previous = this.#stateLock;
    this.#stateLock = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      if (!this.#state.halted) {
        this.#gate.setPhase('running');
        this.#phase = 'running';
        return { halted: false, revision: this.#state.revision, alreadyRunning: true };
      }

      const next: KernelState = {
        ...this.#state,
        halted: false,
        haltReason: null,
        revision: this.#state.revision + 1,
        updatedAtMs: this.#clock.wallNow(),
      };

      const path = join(this.#dataDir, 'kernel', 'state.json');
      try {
        await atomicWriteFile(path, serializeState(next));
      } catch (err: unknown) {
        this.#gate.fault('resume 持久化失败');
        this.#phase = 'faulted';
        throw new WispError('STATE_WRITE_FAILED', 'resume 持久化失败', {
          cause: err instanceof Error ? err.message : String(err),
        });
      }

      this.#state = next;
      for (const listener of this.#snapshotListeners) {
        try {
          listener(next);
        } catch {
          /* 忽略 */
        }
      }

      // 广播 `kernel/resume` 给所有 Cordis 插件
      if (this.#cordisHost !== null) {
        await this.#cordisHost.dispatchResume();
      }

      this.#gate.setPhase('running');
      this.#phase = 'running';
      return { halted: false, revision: next.revision, alreadyRunning: false };
    } finally {
      release();
    }
  }

  // -------------------------------------------------------------------------
  // 状态与停止
  // -------------------------------------------------------------------------

  status(): KernelStatus {
    const entities: KernelStatus['entities'][number][] = [];
    const manager = this.#entities;
    if (manager !== null) {
      for (const rt of manager.list()) {
        const entry = this.#state.entities[rt.config.id];
        entities.push({
          entityId: rt.config.id,
          displayName: rt.config.displayName,
          status: entry?.status ?? rt.status,
          stamp: {
            bootId: this.#bootId,
            entityId: rt.config.id,
            runEpoch: entry?.runEpoch ?? rt.runEpoch,
            controlEpoch: entry?.controlEpoch ?? rt.controlEpoch,
            configVersion: rt.config.configVersion,
            personaFingerprint: rt.config.persona.fingerprint,
            session: null,
          },
        });
      }
    }
    return {
      bootId: this.#bootId,
      pid: process.pid,
      dataDir: this.#dataDir,
      initialized: this.#state.initialized,
      halted: this.#gate.phase === 'halted' || this.#gate.phase === 'halting',
      phase: this.#phase,
      revision: this.#state.revision,
      haltGeneration: this.#state.haltGeneration,
      entities,
      faultedReason: this.#gate.faultReason,
      diagnostics: this.diagnostics(),
    };
  }

  async wait(): Promise<void> {
    if (this.#stopped) return;
    await new Promise<void>((resolve) => {
      this.#waiters.push(resolve);
    });
  }

  /**
   * 普通 stop 是**资源关闭**：不把 halted 改回 false，也不是急停。
   * 最后停止 worker / 记录端 / 控制端点，再释放锁。
   */
  async stop(): Promise<void> {
    // 幂等且**可等待**：并发的第二次调用必须等第一次真正做完，而不是立即返回。
    //
    // 这一点很关键：control 的 `kernel.stop` RPC 用 setImmediate 触发 stop()，
    // 而 kernel-entry 的收尾路径也会 await stop()。如果第二次调用直接 return，
    // 收尾路径就等不到 #lock.release()，进程退出时锁文件残留 →
    // 下次启动 KERNEL_LOCKED（实测重现）。
    if (this.#stopPromise !== null) return this.#stopPromise;
    this.#stopPromise = this.#doStop();
    return this.#stopPromise;
  }

  async #doStop(): Promise<void> {
    if (this.#stopped) return;
    this.#stopped = true;
    this.#phase = 'stopping';
    this.#gate.setPhase('stopping');

    this.#releaseWaiters();

    let firstError: unknown = null;
    const attempt = async (fn: () => Promise<void>): Promise<void> => {
      try {
        await fn();
      } catch (err: unknown) {
        firstError ??= err;
      }
    };

    this.#faults?.releaseAll();

    // 先通知外围装配层停掉后台提炼/恢复循环，取消调度器排队与在飞任务，再排空 ResultCommitFence，
    // 确保任何已进入临界区的提交不会在半路撞上已撤销句柄或已停止的 memoryStore。
    for (const hook of [...this.#beforeStopHooks]) {
      await attempt(async () => {
        await hook();
      });
    }
    this.#loopRunner?.dispose();
    this.#scheduler?.cancelAll('kernel-stopping');
    this.#scheduler?.clearWaitingSlots();
    await attempt(async () => {
      await this.#fence.drain();
    });

    // 在撤销句柄和关闭 memoryStore 之前，有序释放 CordisHost（插件 fiber / 实体作用域 / 循环）。
    await attempt(async () => {
      this.#acpManager?.dispose();
      await this.#cordisHost?.dispose();
      this.#cordisHost = null;
      this.#tools = null;
      this.#prompts = null;
      this.#loopRunner = null;
    });

    // 提供商：先停止新探测/写入，再关实体与账本。不删任何密钥文件。
    await attempt(async () => {
      await this.#providers?.close();
      this.#providers = null;
    });
    await attempt(async () => {
      this.#entities?.revokeAll();
    });
    await attempt(async () => {
      await this.#entities?.closeAll();
    });
    await attempt(async () => {
      await this.#recorder?.flush();
    });
    await attempt(async () => {
      await this.#memoryStore?.stop();
    });
    await attempt(async () => {
      await this.#ledger?.close();
    });
    await attempt(async () => {
      await this.#lock?.release();
      this.#lock = null;
    });

    if (firstError !== null) throw firstError;
  }

  #releaseWaiters(): void {
    if (this.#keepAliveTimer !== null) {
      clearInterval(this.#keepAliveTimer);
      this.#keepAliveTimer = null;
    }
    const pending = this.#waiters;
    this.#waiters = [];
    for (const resolve of pending) resolve();
  }
}

function isEnoent(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { code?: unknown }).code === 'ENOENT'
  );
}

/** readJsonFile 把 ENOENT 包成 STATE_CORRUPT，但保留原始 cause；这里识别它。 */
function isEnoentCause(err: unknown): boolean {
  if (isEnoent(err)) return true;
  if (err instanceof WispError) {
    const cause = err.data['cause'];
    return typeof cause === 'string' && cause.includes('ENOENT');
  }
  return false;
}

/** 文件是否存在（只有 ENOENT 算不存在，权限错误照样向上抛）。 */
async function existsFile(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (err: unknown) {
    if (isEnoent(err)) return false;
    throw err;
  }
}

/**
 * 从 `entity.create` 入参里取出**显式指定**的 `model.providerId`（design §8.1）。
 *
 * 三种情况：
 *   - 没有 `model`，或 `model.providerId` 未提供 → 返回 `null`（用 EntityManager
 *     的默认值，不在这里校验）
 *   - 提供了但类型不对 → `INVALID_PARAMS`（交给下游只为让错误早一点、准一点）
 *   - 提供了合法字符串 → 返回它，由调用方断言存在
 */
function readExplicitProviderId(input: unknown): string | null {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return null;
  const model = (input as Record<string, unknown>)['model'];
  if (typeof model !== 'object' || model === null || Array.isArray(model)) return null;
  const providerId = (model as Record<string, unknown>)['providerId'];
  if (providerId === undefined) return null;
  if (typeof providerId !== 'string' || providerId === '') {
    throw new WispError('INVALID_PARAMS', 'model.providerId 必须是非空字符串');
  }
  return providerId;
}

/**
 * 从更新入参里取出要改的 `entityId`，取不到或**形状非法**时返回 `null`。
 *
 * 只用于「要不要去查提供商」这一个判断，因此合法值才会返回。形状非法的
 * entityId（例如 `"abc"`）在这里就短路成 `null`：否则会先拿它去
 * `assertProviderExists`，抛出一个 `PROVIDER_NOT_FOUND` —— 对一个连实体
 * 都还没定位到的请求来说，这个错误码是误导性的（真正的问题是 entityId 非法，
 * 由下游 `parseEntityUpdateInput` 报 `INVALID_PARAMS`）。
 */
function readExplicitEntityId(input: unknown): string | null {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return null;
  const entityId = (input as Record<string, unknown>)['entityId'];
  return typeof entityId === 'string' && isUuid(entityId) ? entityId : null;
}
