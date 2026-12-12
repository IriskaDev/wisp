# kernel：装配、微内核宿主与持久状态

> 源码：[`src/kernel/kernel.ts`](../../src/kernel/kernel.ts)、[`state.ts`](../../src/kernel/state.ts) · 子进程入口：[`src/kernel-entry.ts`](../../src/kernel-entry.ts)

## 是什么

`Kernel` 是 headless 进程的装配根：持有唯一数据目录、排他实例锁、持久状态快照、额度账本、模型网关、调度器以及 L0/L1 微内核底盘（`CordisHost`、`ToolRegistryService`、`PromptRegistryService`、`EntityLoopRunner`），并将控制面、实体门面与插件系统有序组装在一起。

```text
kernel-entry → Kernel.start
  ├─ KernelLock → state.json / scheduler.json / persona-config.json / QuotaLedger 恢复
  ├─ ProviderService（providers.json + SecretStore 私有权限校验）
  ├─ MemoryStore（SQLite Worker）→ MemoryProvisioner → EntityManager
  ├─ GatewayRegistry（StubGateway + 可选 HttpGateway + LlmProtocolRegistry）
  ├─ GlobalScheduler / ActionArbiter / ExperimentRecorder
  ├─ CordisHost（L0）+ ToolRegistryService + PromptRegistryService + 内核安全守卫
  │    ├→ 核心内置插件：@wisp/plugin-memory / @wisp/plugin-silence / @wisp/plugin-peer-chat / wisp-builtin-compute / wisp-builtin-reflection / wisp-builtin-vfs（+ testMode 下 test_noop）
  │    └→ EntityLoopRunner（L1 多步多循环引擎）
  ├─ EntityScope × N + EntityActor × N
  └─ ControlApi（绑定 ctx.control）/ WorldIngressStub / PeerIngressStub

kernel-entry（WISP_PLUGINS !== '0'）
  ├─ 挂载 @wisp/play（ctx.play + play_* 工具 + play-situation + play.* RPC + WorldNotesStore + SessionDistiller）
  └─ 启动 PluginLoaderV2（加载 plugins.json v2 外部 Cordis 插件 + 注册 plugins.* RPC）
```

**负责**：资源所有权与启停顺序、状态快照原子持久化、模块依赖注入、L0/L1 底盘装配、工作戳复核、急停/恢复与插件广播编排。

**不负责**：控制 WebSocket 传输（[control](control-api.md)）、HTTP/SSE 协议实现（[provider](provider-gateway.md)）、额度记账细节（[scheduler](scheduler.md) / [quota-ledger](quota-ledger.md)）、具体游戏或领域插件业务（[plugin](plugin.md)）。

## 怎么设计的

### 文件边界

| 内核子域 | 文档 | 源码 |
|---|---|---|
| 装配、注册表、生命周期 | 本文 | `kernel.ts`、`state.ts` |
| 急停与提交栅栏 | [halt-and-scheduling.md](halt-and-scheduling.md) | `kernel.ts`、`gate.ts` |
| 额度记录及恢复 | [quota-ledger.md](quota-ledger.md) | `quota-ledger.ts` |
| 策略、锁、原子文件、错误、时钟、故障注入 | [kernel-infrastructure.md](kernel-infrastructure.md) | 其余内核文件 |

### 启动流程

1. 构造时 `resolve(options.dataDir)`，生成本次 `bootId`，默认使用 `SystemClock`，并订阅 `Gate` 阶段变更同步投影到 `phase`。
2. `start()` 进入 `starting`，按「出生即私有」策略准备 `dataDir` 与 `kernel/`，并创建 `entities/`、`telemetry/`。
3. 排他获取 `kernel/kernel.lock`，加载/初始化 `state.json`、`scheduler.json`、`persona-config.json`，打开并恢复 `quota.journal`，随后在锁保护下加载 `ProviderService`。
4. 启动独立 SQLite Memory Worker，加载 `state.entities` 中已注册的实体（校验配置、人格四文件与指纹、DB owner 与版本）。
5. 装配 `GatewayRegistry`、`LlmProtocolRegistry`（内置 OpenAI 兼容与 Anthropic Messages 双协议）、可选 `HttpGateway`、`ExperimentRecorder`、`GlobalScheduler`、`ActionArbiter`。
6. 装配 L0 `CordisHost`（注入 `KernelService`、命名空间隔离且屏蔽 LLM API Key 的 `SecretsService`、`LlmService`）及 L1 `ToolRegistryService`、`PromptRegistryService`，注册不可绕过的内核工具安全守卫，挂载 `@wisp/plugin-memory`、`@wisp/plugin-silence`、`@wisp/plugin-peer-chat`、`wisp-builtin-compute`、`wisp-builtin-reflection` 与 `wisp-builtin-vfs`（`testMode` 下额外挂载 `wisp-builtin-test-tools`），装配 `EntityLoopRunner` 并绑定到 `cordisHost.entities`。
7. 为每个非 `deleting` 实体挂载 `EntityScope` 并构造轻量化 `EntityActor`（注入 `executeMainTurn`）；装配 `WorldIngressStub`、`PeerIngressStub`、`ControlApi` 并绑定 `cordisHost.control`。
8. 按持久 `state.halted` 开放或关闭 `Gate`（`running` / `halted`），启动保活定时器并返回 `KernelStatus`。

启动失败时按已注册 `cleanup` 逆序清理，单个清理异常不阻断余下资源释放；`KernelLock.release()` 仅释放本实例持有且 nonce 匹配的锁。

### 初始化与恢复分支

| 磁盘状态 | 当前处理 |
|---|---|
| `state.json` 不存在 | 写 `EMPTY_STATE`、默认策略与人格配置，再写 `initialized = true` 快照；本次允许新建 `quota.journal` |
| `initialized = false` | 要求无实体且非 halted；允许补建缺失配置并完成初始化 |
| `initialized = true` | 必须读取既有配置与 `quota.journal`；缺失或损坏拒绝静默重建；`systemConstraintsVersion` 随代码演进时允许自动对齐回写，`assemblyOrder` 变动则拒绝 |
| 指定 `limitsOverride` | 首次初始化应用覆盖；已初始化启动若与持久策略不一致报 `POLICY_MISMATCH` |
| 残留 `*.tmp` | 只读取正式目标文件，不采信残留临时文件 |

### 数据目录与字段

```text
dataDir/
  kernel/
    kernel.lock
    state.json
    scheduler.json
    persona-config.json
    quota.journal
    providers.json            # 提供商配置（不含明文密钥）
    secrets.json              # 受限 DACL/权限保护的密钥存储
    plugins.json              # PluginLoaderV2 外部插件声明（v2）
    user-presence.json        # @wisp/play 用户当前所在世界位置
    user-profile.json         # @wisp/play 用户跨游戏账号映射
  entities/<小写 UUID v4>/
    entity.json
    persona/{IDENTITY,CONDUCT,SPEECH_STYLE,RELATIONSHIPS}.md
    memory.db                 # SQLite Schema v2（events/turns/facts/profile_kv/episodes/FTS5）
    play/saves/<saveKey>.json # @wisp/play 实体私有游玩存档
    play/world-notes/<saveKey>/<worldKey>.json
    transcripts/<bootId>.jsonl
  telemetry/
```

`KernelState` 字段：`schemaVersion (1)`、`revision`、`initialized`、`halted`、`haltGeneration`、`updatedAtMs`、`haltReason`、`entities: Record<UUID, { status, runEpoch, controlEpoch }>`。`parseState` 使用严格 JSON 解析器拒绝重复键与未知字段。

### 急停、恢复与停止顺序

- **`halt(reason)`**：同步置 `Gate` 为 `halting` → 中止在途模型探测 → `fence.drain()` → 串行原子写入 `halted = true`、全实体 `runEpoch + 1` & `controlEpoch + 1` → 置 `Gate` 为 `halted` → `loopRunner.abortAll()`、清空调度器等待槽并取消在途任务 → `cordisHost.dispatchHalt(reason)` 广播给全部 Cordis 插件 → `arbiter.releaseControl(...)`。
- **`resume()`**：校验非 `faulted`、账本与 Memory Worker 健康 → 串行原子写入 `halted = false`（两种 epoch 与 `haltGeneration` 绝不复位）→ `cordisHost.dispatchResume()` 广播给全部插件 → 恢复 `Gate` 为 `running`。
- **`stop()`**：幂等且并发调用共享同一 Promise。先置 `stopping` 并释放等待者与故障 barrier → 依次执行外围 `onBeforeStop` 钩子（停止提炼器与外部插件）→ 销毁 `EntityLoopRunner`、取消调度器在飞与等待任务、`fence.drain()` → 销毁 `CordisHost` → 关闭 `ProviderService` → 撤销并关闭实体句柄 → flush 转录 → 停止 Memory Worker → 关闭账本 → 释放实例锁。普通 `stop()` 绝不清除持久 `halted`。

### 主要接口

| 接口 | 说明 |
|---|---|
| `start()` / `stop()` / `wait()` / `status()` | 内核生命周期与状态查询 |
| `createEntity(input)` | 唯一实体创建门面（先持 Provider 校验 `providerId`，再创建实体、挂载 `EntityScope`、构造 `EntityActor`） |
| `halt(reason)` / `resume()` | 持久急停与显式恢复 |
| `onStateCommitted` / `onEntityStatusChange` / `onBeforeStop` | 生命周期事件与停机清理钩子 |
| `setPluginSecretRefsProvider(fn)` | 向 `ProviderService` 报告外部插件活跃 `$secretRef`，防止 GC 误删 |
| `cordisHost` / `tools` / `prompts` / `loopRunner` / `providers` / `scheduler` / `ledger` / `control` / `memoryStore` | 核心服务与底盘访问器 |
| `actor(entityId)` / `actorForNewEntity(entityId)` | 单实体运行门面访问 |

旧的 `setBodyPort`、`setPlayPort`、`setBodyHaltBridge`、`setBodyTurnListener`、`bodyPort()`、`worldsToBind()` 桥接方法已随旧插件栈移除。

## 依赖关系

| 方向 | 模块 | 关联 |
|---|---|---|
| 使用（装配） | `core-plugin`、`loop`、`builtin-plugins`、[control](control-api.md)、[entity](entity-runtime.md)、[memory](memory.md)、[peer](peer.md)、[persona](persona.md)、[provider](provider-gateway.md)、`provider-config`、`secrets`、[scheduler](scheduler.md)、[telemetry](telemetry.md)、[world](world.md) | 构造实例、挂载核心内置插件、编排启停与急停 |
| 被使用 | `src/kernel-entry.ts` | 进程启动、挂载 `@wisp/play` 与 `PluginLoaderV2`、控制服务监听与收尾 |
| 被使用（基础设施） | 各运行模块 | 导入 `kernel/errors`、`gate`、`state`、`fsutil`、`clock`、`policy` 等基础设施 |

## 目前状态

- L0/L1 微内核底盘装配、核心内置插件、急停广播、安全停机排空顺序、提供商/密钥服务与真实 SQLite Worker 均已落地运行。
- 主要验证套件：`v1`–`v12`、`S1`–`S7`、`R0`–`R1`、`P1`–`P6`、`MK3`、`MK9`、`MK10`、`MK11`、`MK29`。
