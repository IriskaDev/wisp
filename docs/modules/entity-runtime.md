# entity：实体管理、Actor 门面与动作出口

> 源码：[`index.ts`](../../src/entity/index.ts)、[`schema.ts`](../../src/entity/schema.ts)、[`actor.ts`](../../src/entity/actor.ts)、[`arbiter.ts`](../../src/entity/arbiter.ts) · 配套循环引擎：[`src/loop/entity-loop.ts`](../../src/loop/entity-loop.ts)

## 是什么

实体模块负责单实体的持久配置、生命周期状态与隔离资源管理，并通过轻量化 `EntityActor` 门面将外部输入统一委托给 L1 `EntityLoopRunner` 原生 Tool Calling 循环。

```text
ControlApi → EntityManager（创建/加载/暂停/mark-deleting）
输入（user / world / observation / peer / testTask）
  → EntityActor（Gate / WorkStamp 入口守卫）
    → EntityLoopRunner（7 钩子多步原生 Tool Calling 循环）
        ├→ GlobalScheduler → QuotaLedger → Gateway
        ├→ ToolRegistryService（6 阶段流水线 + 内核安全守卫）
        │    ├→ @wisp/plugin-memory（remember_fact / recall_memory）
        │    ├→ @wisp/plugin-silence（stay_silent）
        │    ├→ @wisp/plugin-ui-channel（ui_say）
        │    ├→ @wisp/play（play_join_world / play_leave_world）
        │    └→ test_noop → ActionArbiter → TestActionSink（仅 testMode）
        └→ ResultCommitFence → MemoryHandle / ExperimentRecorder
```

**负责**：配置校验、实体创建/加载/暂停/删除标记、专属资源绑定、工作戳构造与比对、统一回合入口委托、测试动作出口。

**不负责**：SQLite SQL（[memory](memory.md)）、人格哈希（[persona](persona.md)）、全局额度（[scheduler](scheduler.md)）、工具流水线与多步循环编排（[plugin](plugin.md)）。

## 怎么设计的

### 文件与对象职责

| 文件/对象 | 职责 |
|---|---|
| `schema.ts` | 创建输入展开、持久 `entity.json` 校验、code points / 时间 / slug 校验 |
| `EntityManager` | 运行资源表、注册实体加载、管理变更串行锁与提交栅栏排空 |
| `EntityManager.update` | 档案热更新：读-验-算-写全在管理锁内，预检全过才落盘；无差异幂等短路 |
| `EntityRuntime` | 持有单实体 `config`、`persona`、`MemoryHandle`、`status`、`runEpoch`、`controlEpoch` |
| `EntityActor` | 轻量化单实体门面：持有 `config` / `persona` / `handle` / `gate` 与 `executeMainTurn` 委托入口；不直接持有 Gateway、账本写端或旧协议解析器 |
| `ActionArbiter` / `TestActionSink` | 无 `await` 的最终 Gate / WorkStamp 同步检查与 `test.noop` 执行计数（由 `test_noop` 工具经 `EntityLoopRunner` 调用） |

旧的 `body-port.ts`、`play-port.ts`、`body-epoch.ts` 及 `EntityActor` 内置的 `parseDecision` / `parseTurnOutput` / `runBodyTurn` / `runPlayTurn` 双轨分支已全部退役移除。

### entity.json 字段

持久配置字段均必填；不以创建默认值填补存量缺失。

| 字段 | 类型/取值 | 含义 |
|---|---|---|
| `schemaVersion` | `1` | 格式 |
| `id` | 小写 UUID v4 | 与注册键一致 |
| `displayName` | string，trim 后 1–80 code points | 显示名，拒绝控制字符 |
| `createdAt` / `updatedAt` | UTC ISO `YYYY-MM-DDTHH:mm:ss.sssZ` | 必须真实日期且可 round-trip |
| `configVersion` | 正安全整数 | 创建 1，启动检测人格变化时加 1 |
| `persona.dir` | `persona` | 固定相对目录 |
| `persona.fingerprint` | `sha256:<64位小写hex>` | 内核六输入计算 |
| `model.providerId` | 1–64 位 ASCII slug | 默认 `stub` |
| `model.modelId` | 1–128 code points | 默认 `stub-v0` |
| `model.params` | 完整 `ModelParams` | 温度 / topP / 输出上限 / 上下文窗口 / 超时 |
| `world` | null 或 `{pluginId, connection}` | 兼容字段；具体游戏接入由 `@wisp/play` 管理 |
| `flags.memory` | `full` \| `window-only` | 控制 `@wisp/plugin-memory` 是否执行长期召回 |
| `flags.idle` | `false` | 前台空闲任务保留开关（后台循环独立配置） |

### 创建、加载与状态管理

- **创建**：校验/展开输入 → 人格内容检查 → 管理变更锁 → 检查 `state` 注册键 → 建 `persona/` 并写四文件算指纹 → 建 `transcripts/` → worker 打开 `memory.db` → 原子写 `entity.json` → **最后原子写 `state.json` 注册项**（`active`，`runEpoch = 1`、`controlEpoch = 1`）。`Kernel.createEntity()` 随后挂载 `EntityScope` 并补造 `EntityActor`。
- **启动加载**：只遍历 `state.entities`，不自动收养未注册目录（孤儿目录经 `orphanIds()` 暴露）。重新计算人格指纹，若变化则更新 `entity.json` 并递增 `configVersion`。
  - **回收站实体（`deleting`）不开库**：`handle` 为 `null`。它可能长期停在这个状态，而只要 `memory.db` 被占着，Windows 上 `purge` 的 `rename`/`rm` 就必然 `EBUSY`。
  - **启动期崩溃自愈**：先扫 `entities/.purging-<uuid>`（非 UUID 前缀，不会被 `orphanIds()` 误判）。若 `state.json` 仍含该实体则改名回 `<uuid>`（这是 `purge` 步骤 1 与 2 之间被强杀的形态）；若已不含则直接删掉（步骤 2 与 3 之间被强杀）。自愈失败只记 stderr，不让内核拒绝启动。
- **暂停与移入回收站**：`setStatus(entityId, 'active' | 'paused')` 与 `markDeleting(entityId)` 均执行提交栅栏排空 + 管理锁串行更新 + 取消在途调度与循环（`onCancelWork` / `loopRunner.abortEntity`）+ 双 epoch 递增；`markDeleting` 二次排空栅栏后撤销 `MemoryHandle`、**关闭 SQLite 连接并把运行表项的 `handle` 置 `null`**，分离 `EntityScope`，返回 `revoked: true, dataDeleted: false`。

### 回收站（`entity.restore` / `entity.purge`）

| 操作 | 前置条件 | 行为 |
|---|---|---|
| `entity.restore` | 目标**必须**是 `deleting`，否则 `INVALID_STATE` | 先 `openHandle` 重开库，再 `commitState` 写回 `active` 且双 epoch 递增，最后重建运行表项；`commitState` 失败则撤销并关闭刚开的句柄。人格重读重算指纹，变化则写回 `entity.json` 并 `configVersion + 1` |
| `entity.purge` | 目标**必须**是 `deleting`，否则 `INVALID_STATE` | 三步暂存删除（见下），返回 `purged: true, dataDeleted: true` |

**恢复为 `active` 而非 `paused`**：回收站诉求是误删兜底，恢复完立刻可用才符合直觉；移入时已解绑游戏世界且 `flags.idle === false`，所以不会自动进服、也不会发起未被请求的模型调用（内核 `halted` 时仍由 Gate 拦截）。

**`purge` 的三步暂存序**（顺序不可换）：

1. `rename(entities/<id>, entities/.purging-<id>)`。Windows 下目录内任一文件被占用时 `rename` 立刻失败，此时 `state.json` 与原目录零改动，实体完好留在回收站可重试。反过来「先 `rm` 后 `commitState`」中途强杀会让 `state.json` 留下缺 `entity.json` 的注册项，内核此后**永久**以 `STATE_CORRUPT` 拒绝启动。
2. `commitState` 从 `state.entities` 删掉该 id 并递增 `revision`；失败则把暂存目录改名回去再抛错。
3. 从运行表移除并 `rm` 暂存目录；失败只记 stderr、**不回滚已提交状态**，残留由启动自愈清掉。

**`MemoryStore.closeOwner` 的同步确认**：worker 侧执行完 `conn.db.close()` 后才回 `mgmtReply`（按 `requestId`），主线程 `closeOwner(ownerId, timeoutMs = 5000)` 等到这条确认（或超时）才返回。没有这一步，`purge` 的 `rename`/`rm` 会在句柄尚未释放时撞上 `EBUSY`。超时与 worker 已退出都按「已释放」处理 —— 关闭语义是尽力释放，不能让「彻底删除」永远返回不了。

**迟到转录守卫**：`ExperimentRecorder` 接可选 `canRecordEntity`（`Kernel` 注入 `state.entities[id] !== undefined`），`record()` 在 `mkdir` **之前**先判。否则一条被 `markDeleting` 中止、却拖到 `purge` 之后才落盘的失败转录，会把刚删掉的 `entities/<id>/transcripts/` 重新建出来（它不是 UUID 注册项，孤儿扫描只报告不删除）。`deleting` 实体仍在 `state.entities` 里，故回收站里的行为不变。

### `Kernel` 的三个生命周期门面

`markEntityDeleting` / `restoreEntity` / `purgeEntity` 依次负责：清掉持有已撤销句柄的旧 `EntityActor`、把异步 `detachEntity` 记进 `#pendingDetaches`、并在 restore / purge 入口 `await` 它收尾。不这样做的两个真实后果：

- 复用旧 Actor → 恢复后第一次对话直接 `MEMORY_HANDLE_REVOKED`；
- 不等 detach → 新作用域会挂到正在 dispose 的旧树上，或存档写入拖到目录被 `rm` 之后。


### Actor 入口与统一循环语义

| 接口 | 触发来源 | 行为 |
|---|---|---|
| `currentStamp(): WorkStamp` | — | 读取最新注册项，返回 `bootId / entityId / runEpoch / controlEpoch / configVersion / personaFingerprint / session: null` |
| `isStampCurrent(stamp)` | — | 核对 `bootId`、实体 `active`、两种 epoch 与 `gate.running` |
| `sendUserMessage(text)` | `ui-user` | `allowSilence: false`，委托 `executeMainTurn`（`returnOnQueued: true`），必须通过显式发言工具发声（否则触发 `USER_RESPONSE_REQUIRED`） |
| `sendWorldEvent(payload)` | `external` | `allowSilence: true`，委托 `executeMainTurn`（`returnOnQueued: true`） |
| `sendBodyObservation(obs)` | `external` / `observation` | `allowSilence: true`，委托 `executeMainTurn`（`returnOnQueued: true`） |
| `sendPeerMessage(input)` | `peer` | `initial` 委托 `executeMainTurn`；`terminal-reply` 在 `running` 时经 `@wisp/plugin-peer-chat` 钩子短路落库，在 `halted` 时直接以 `disposition: 'halted'` 写事件且零模型调用 |
| `runTestTask(taskType, payload)` | `schedule` | 经同一主循环与 Scheduler 提交 `connectivity-test` / `retry` |

`EntityLoopRunner` 提供的核心提交纪律：

1. **多步循环与 7 钩子**：`agent/pre-turn` → `prompt/assemble` → `step/pre-llm` → `step/post-llm` → `tools.executeBatch` → `turn/commit`（在 `ResultCommitFence` 内）→ `turn/post-commit`（栅栏外，错误隔离）。
2. **统一 Tool-Only Output 与渠道按场景路由（D6）**：在全部分支触发源上，模型原始普通输出文本仅作内部思考归档至 `transcripts/*.jsonl`，绝不直接作为 `outcome.text`、绝不直投桌面 UI 或游戏频道；一切对外发言必须显式调用对应渠道工具（桌面 1v1 私聊调用 `@wisp/plugin-ui-channel` 的 `ui_say`，游戏内聊天调用具体游戏插件的发言工具，同伴互聊调用 `message_peer`）。即使在世界内交互期间，`ui_say` 与游戏发言工具仍同时保持可用，由模型依据交互场景决定发言通道：仅 `ui_say` 写入 `turn_kind = 'chat'` 与 `outcome.text`，非 UI 发言独立写入 `turn_kind = 'play_event'`，互不混入。`ui-user` 禁止沉默且隐藏 `stay_silent`；外部/观察/互聊/定时触发允许沉默，若未调用任何发言工具（或调用 `stay_silent`）则安静提交。
3. **权威记忆溯源**：`@wisp/plugin-memory` 的 `remember_fact` 始终从内核 `TriggerEnvelope.eventId` 与 `sourceKind` 推导 `trustKind`（`ui-user` → `user_statement`，`external` / `observation` / `schedule` → `self_observation`，`peer` → `peer_statement`），不采信模型自填字段。
4. **S4 迟到零提交**：每步模型返回后、工具执行后及 `ResultCommitFence` 临界区内均同步复核 Gate、实体 `active` 与 `WorkStamp`，急停或删除后迟到的结果零记忆提交、零动作执行。

### 动作出口

`ActionArbiter.tryExecute(request)` 保持同步无 `await` 守卫（`gate` → `testMode` → 仅 `test.noop` → `isCurrentStamp` → 再次 `gate` → `TestActionSink.execute`）。在 `testMode === true` 时，`Kernel.start()` 通过内置插件 `wisp-builtin-test-tools` 将其封装为原生 `test_noop` 工具供主循环调用。

### 档案热更新（`EntityManager.update`）

人类用户在桌面端「档案」页改名称 / 模型绑定 / 五项模型参数 / 四份人格时走这条路径。与 `setStatus` / `markDeleting` 同样的锁序：先 `fence.drain()` 排空在途提交，再进管理变更锁。

提交序列固定为「预检全过才动磁盘」：

1. 读现值 → 合并补丁 → 跑既有 `validateDisplayName` / `validateProviderId` / `validateModelId` / `validateModelParams` / `validatePersonaContent` + 单文件 16KiB 检查
2. **上下文预算预检**：`estimateProtectedPersonaTokens`（与 `assembleLoopPrompt` 的 `protectedTokens` 基础段同源）若超过生效预算（实体窗口与 policy `request.maxInputTokens` 取更小者），抛 `CONTEXT_BUDGET_FAILURE`
3. 无任何差异 → 直接返回 `changed:false`，**不取消在途工作、不动版本号与 `updatedAt`**
4. 有变更 → `onCancelWork('entity-update')` 取消在飞旧推理 → 逐文件 `atomicWriteFile` 写人格 → `loadPersona` 回读算指纹 → 原子写 `entity.json` → `commitState`（revision 与两个 epoch 各 +1）→ 二次 `fence.drain()` → 整体替换 `#runtime` 项

**刻意不做的事**：不碰 `MemoryHandle`（记忆全保留）、不改 `status`、不触发作用域 detach。`Kernel.updateEntity` 随后用同一把 handle 重建 `EntityActor` 并调 `EntityScopeManager.updateEntitySnapshot` **原地**刷新插件快照 —— `EntityScope` 的 `config` / `persona` 是 getter，已分发出去的 scope 引用立刻读到新值。

## 依赖关系

| 方向 | 模块 | 关联 |
|---|---|---|
| 使用（运行导入） | [kernel基础设施](kernel-infrastructure.md)、[persona](persona.md) | `WispError` / `fsutil` / `state` / `gate`、人格读写与校验 |
| 使用（类型/注入） | [memory](memory.md)、[loop / plugin](plugin.md)、[scheduler](scheduler.md) | `MemoryHandle`、`EntityLoopRunner` 执行委托、`WorkStamp` |
| 被使用 | [kernel](kernel.md) | 构造 `EntityManager`、`EntityActor`、`ActionArbiter` |
| 被使用（协作） | [control](control-api.md)、[peer](peer.md)、[world](world.md) | 经 `Kernel` 暴露的实体管理与输入路由接口 |

## 目前状态

- 实体注册配置、状态转换、统一 `EntityLoopRunner` 主/后台并发循环、原生工具调用与受控测试动作出口已完整实现并验证。
- 回收站（软删除 / 恢复 / 彻底物理删除）已实现：`deleting` 复用为回收站态（`state.json` schema 零迁移），恢复经 `entity.restore` 重开记忆库并双 epoch 递增，彻底删除经 `entity.purge` 三步暂存移除磁盘数据并解除服务商引用；`.purging-*` 残留由启动期自愈处理。
- 刻意不做：`state.json` 不新增墓碑字段、不做回收站 TTL 自动清理、不提供批量清空 RPC、`entity.set-status` 仍永久拒绝 `deleting`（复活只有 `entity.restore` 一条出口）。
- 主要验证套件：`entity-lifecycle.mjs`（E1）、`entity-update.mjs`（E1b，档案热编辑）、`entity-recycle-bin.mjs`（MK26，回收站）、`lifecycle-layout.mjs`（S7）、`ownership-isolation.mjs`（S5）、`halt-late-result.mjs`（S4）、`companion-turn-isolation.mjs`（C49）、`loop-entity-loop.mjs`（MK9）、`plugin-memory-dual-track.mjs`（MK6）、`plugin-silence-channel.mjs`（MK7）、`plugin-peer-chat-v2.mjs`（MK8）。
