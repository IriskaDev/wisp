# plugin：L0/L1 微内核插件平台与共享游玩层

> 源码：[`packages/plugin-api/`](../../packages/plugin-api/) · [`packages/play-api/`](../../packages/play-api/) · [`src/core-plugin/`](../../src/core-plugin/) · [`src/loop/`](../../src/loop/) · [`src/builtin-plugins/`](../../src/builtin-plugins/) · [`src/play/`](../../src/play/)
> 设计依据：[`arch-final.md`](../arch-final.md)

## 是什么

wisp 插件系统基于 `@deepseek-ai/cordis` 微内核底盘（L0）与统一原生 Tool Calling 多循环引擎（L1）构建。内核自身保持游戏无关，业务能力（记忆、沉默渠道、互聊防环、共享游玩调度、具体游戏接入、后台反思循环等）统一以标准 Cordis 插件形态挂载。

旧的跨进程 `wisp-plugin/2` / `wisp-hsm/2` 宿主协议栈、内核 DSL 校验器、`BodyTurnPort` / `PlayPort` 桥接层已彻底退役并移除。

## 模块结构

| 层级 | 目录 | 职责 | 关键文件 |
|---|---|---|---|
| 公共契约 | `packages/plugin-api/` | `@wisp/plugin-api`：L0/L1 类型、服务模块扩展、受限 JSON Schema 校验器、`defineTool`、领域无关 VFS 契约（`ctx.vfs` / `normalizeVfsPath` / `applyVfsEdits`） | `types.ts` `llm.ts` `tool.ts` `prompt.ts` `loop.ts` `events.ts` `reflection.ts` `vfs.ts` `json-schema.ts` |
| 游玩契约 | `packages/play-api/` | `@wisp/play-api`：`GameAdapter`（含可选 `playbook`（含 `getIndex`/`getSection` 及可选只读 `search`）与 `speechChannel`）、`PlayService`（含 `reportState`/`clearState`/`recordAction`/`readActionLog`/`clearActionLog`/`autonomyHelpGateOf`/`goalOf`/`setGoal`/`updateGoalStep`/`clearGoal` 与可选 `upsertWorldNote`/`removeWorldNote`/`getWorldNote`/`queryWorldNotes`）、`PlaySituation` / `PlayGoalState`（含 `parentStack`/`PlayGoalParentFrame`/`PLAY_GOAL_MAX_STACK_DEPTH`/`createdAtMs`/`lastProgressAtMs`） / `PlayArchivedStaleGoal` / `PlayActionFailureStreak` / `PlayWorldNote*` / `PlaybookSearchResult` 等共享游玩契约 | `index.ts` |
| L0 微内核底盘 | `src/core-plugin/` | `CordisHost`、三层作用域管理（`rootCtx` → `entityCtx` → `loopCtx`）、`ControlBridge`、`PluginLoaderV2`、`plugins.json` v2 与 `plugins.*` 控制面 | `cordis-host.ts` `entity-scope.ts` `pipeline.ts` `control-bridge.ts` `plugin-loader.ts` `plugins-config-v2.js` `plugin-control-v2.ts` |
| L1 循环运行时 | `src/loop/` | 统一工具注册表与 6 阶段流水线、Prompt 注册表与 KV-Cache 安全组装器、多步多循环 `EntityLoopRunner` | `tool-registry.ts` `tool-pipeline.ts` `prompt-registry.ts` `prompt-assembler.ts` `entity-loop.ts` `trigger.ts` |
| 核心内置插件 | `src/builtin-plugins/` | 随 `Kernel.start()` 挂载的标准 Cordis 插件 | `memory/` `silence/` `ui-channel/` `peer-chat/` `compute/` `reflection/` `vfs/` |
| 共享游玩内置插件 | `src/builtin-plugins/play/` + `src/play/` | `@wisp/play`：提供 `ctx.play`、`GameAdapterRegistry`、`PlayBroker`、`PlaySaveStore`、`UserPresence`、`UserProfile`、`WorldNotesStore`、`StateSlotStore`、`ActionLogStore`、`PlayGoalStore`、`PlayAutonomyScheduler`、Playbook 规约助手、`play_*` 工具、游玩动态上下文与 `play.*` RPC | `builtin-plugins/play/index.ts` `adapter-registry.ts` `playbook.ts` `tools.ts` `prompt-context.ts` `play/broker.ts` `play/save-store.ts` `play/world-notes.ts` `play/state-slot-store.ts` `play/action-log-store.ts` `play/goal-store.ts` `play/autonomy-scheduler.ts` |

## 怎么设计的

### L0 三层 Cordis 作用域与服务注入

```text
rootCtx (KernelService / SecretsService / LlmService / ControlService / EntityService / ToolRegistryService / PromptRegistryService / VfsService)
  └── entityScope.ctx (per-entity Fiber；实体 mark-deleting 或停机时自动 dispose)
        ├── loopCtx('main')        前台主循环（默认挂载）
        └── loopCtx('<custom>')    插件按需注册的并发后台循环（如 reflection / planner）
```

- **不可伪造隔离**：`ctx.secrets` 按插件命名空间隔离，并通过 `Kernel` 过滤器拒绝插件读取 LLM 提供商 API Key。
- **自动资源回收**：插件通过 `ctx.effect(...)` 注册的工具、Prompt 段、动态上下文提供器、控制面 RPC、协议适配器与 `GameAdapter` 均绑定到调用方 Fiber；插件卸载或实体删除时由 Cordis 自动清理，无悬挂监听或句柄泄漏。
- **急停广播**：`Kernel.halt()` / `Kernel.resume()` 通过 `CordisHost.dispatchHalt()` / `dispatchResume()` 向全部插件广播 `kernel/halt` / `kernel/resume`，同时中止所有在飞 `EntityLoopRunner` 回合。

### L1 工具流水线与 Prompt 组装

- **6 阶段工具流水线（`ToolRegistryService`）**：`tool/resolve` → 参数严格 Schema 校验 → `tool/before-execute`（含不可绕过的内核单调安全守卫：校验 Gate、实体 active 状态、WorkStamp）→ 按 `mode: 'read' | 'write'` 批调度（连续读并发、写串行屏障）→ `tool/after-execute` → `tool/render`。
- **KV-Cache 安全组装（`assembleLoopPrompt`）**：`messages[0]` 是唯一 `role: 'system'` 消息，仅包含最小内核安全边界（`SYSTEM_BOUNDARIES_TEMPLATE`）、四份只读人格与按 `order` 排序的静态插件段；近期聊天、长期记忆片段、动态上下文与延迟备忘均放在尾部 `user` 消息，不破坏服务端前缀缓存。
- **原生 Tool Calling 与统一显式工具输出（D6）**：彻底废除旧 JSON 决策包装，并统一将所有触发类型的普通输出文本降级为内部思考（绝不直接输出给桌面 UI 或外部渠道，也绝不再以 bare `role: 'assistant'` 注入 `recentTurns`，改为只读 `[recent_dialogue]` user 块）。桌面 1v1 对话通过内置 `@wisp/plugin-ui-channel`（`ui_say`）发送；游戏与外部对话通过各渠道工具（经 `exec.recordExternalSpeech(...)`）发送，仅 `channel === 'ui'` 写入 `chat` 通道与 `outcome.text`，非 UI 发言（含游戏内玩家外聊成对记录）写入 `play_event` 通道（`:peer` 独立标记并过滤于 `[recent_play_dialogue]` 读取之外），且在世界内非 `ui-user`/`peer` 回合注入独立 `[recent_play_dialogue]`（≤16 条 / 1500 tokens 软上限）并隔离于桌面 `[recent_dialogue]`；`ui-user` 隐藏 `stay_silent` 且要求非空显式发言工具输出；`external` / `observation` / `peer` / `schedule` 允许沉默；处于游戏世界内时非 UI 触发在 `agent/pre-turn` 自动关闭桌面近期聊天注入（`includeRecentChat = false`）并附带 `activeSpeechToolName`。同时 `EntityLoopRunner` 支持外部低优观测按 `coalesceKey` 合并、`runId`/`expiresAtMs`/`supersedeIfActive` 陈旧剪枝及多步步内 `[dynamic_context_delta]` 节流。

### 共享游玩插件 `@wisp/play`

- 仅在 `kernel-entry.ts`（`WISP_PLUGINS !== '0'`）挂载，不侵入纯对话内核核心。
- 游戏接入插件注入 `play` 服务，通过 `ctx.play.registerGame(adapter: GameAdapter)` 注册自身：
  - 入口编译校验 `addressSchema` 与 `identitySchema`（使用 `@wisp/plugin-api` 受限 JSON Schema）；
  - 递归拒绝 `addressSchema` 中任意层级的 `writeOnly: true`（凭据必须隔离在 `identitySchema`）；
  - 可选声明 `usernameRuleHint`（面向慢脑 LLM 的静态命名规则提示，不含身份值与地址）与 `validateUsername`（插件侧格式校验器）；声明了的会被入口校验并要求非空/无首尾空白/为函数；
  - 通过 `adapter.onBodyLost(...)` 自动回写存档状态为 `idle` 并触发离场记忆提炼。
- **实体自主取名**：存档无身份且插件只认 `username` 时，内核不再静默哈希成 `Wisp<hash>`。显示名本身合法且未与已配置用户游戏账号冲突时（如 `Arona`）沿用，否则在候选可加入时保持 `joinable: true` 并在 `PlayOffer` 上标 `needsUsername` + `usernameHint`；实体调用 `play_join_world({ offerId, username })` 自选名字。`username-required` / `username-invalid`（含撞人类用户保留账号名，不区分大小写且不回显用户账号）在 `bindBody` 之前以**无惩罚**方式拒绝（不写档、不增 `failStreak`、不写 `lastJoinAttemptAt`），因此可以同回合换名重试；选定的名字只在 `bindBody` 成功后才随 `current: 'in-world'` 原子落盘（历史记 `self-chosen` / `default-display-name`），连接失败则不落盘。存档已有身份时传 `username` 视为**改名**（须先退服，同世界触发 `already-in-world` 时工具引导先调 `play_leave_world`）：成功后覆盖旧名并追加一条 `self-chosen` 身份历史（日常重连不传名则不改存档）；若绑定期间另一条路已写入/清空身份或删除存档，整笔在 `saves.update` 闭包内直接抛 `PlayJoinSupersededError` 中止（零触盘、不自增 `revision`、不复活已删存档、解绑身体，返回 `join-superseded` 且不计 `failStreak`），不会留下不一致态。凭据型插件（身份需外部配置、非「只要用户名」）已有身份时，多传的 `username` 视为多余参数**忽略**，不做改名覆盖。情境与工具回执永不回显已定角色名。
- `play_join_world` / `play_leave_world` / `play_consult_playbook`（支持按 `sectionId` 查章节或按 `query` 自由检索插件只读百科，非 `peer` 回合可附带 `worldNotes`）/ `play_world_notes_query` / `play_world_notes_get` / `play_read_action_log` / `play_set_goal` / `play_update_goal` 工具按实体当前是否在世界（含 `verifyStateBinding` 活体校验）、是否 `peer` 回合（隐藏 `play_world_notes_query` / `play_world_notes_get` 并抑制 `play_consult_playbook` 的 `worldNotes`）、候选列表及游戏是否提供 `playbook` 动态显隐；无游戏/无候选的纯对话实体看到零个 `play_*` 工具且全部 `play-*` 上下文（`play-situation`、`play-goal`、`play-playbook-index`、`play-action-recent`、`play-autonomy-guidance`）返回 `null`（零提示词污染）。
- `WorldNotesStore` v2 按 `(entityId, saveKey, worldKey)` 物理隔离世界功能笔记，废弃 64 条 FIFO 硬截断并升级三级按需索引（Level 0 注入目录与 `pinned` 核心条目 `≤ 200` tokens；Level 1/2 由 `play_world_notes_query` / `play_world_notes_get` 按需检索）；仅在实体处于绑定世界且非 `peer` 回合时由 `play-situation` 与 `play_consult_playbook` 注入，桌面闲聊与其他游戏均不可见。
- `StateSlotStore` 按 `(entityId, pluginId)` 维护纯内存实时状态槽（覆盖式快照、独立 `activity` TTL、4 处生命周期自动清理与 `bodyId` 竞态对账）；游戏插件经 `ctx.play.reportState` / `clearState` 上报，桌面端经纯内存只读 RPC `play.state.get` 轮询展示，绝不落盘或污染事件/记忆日志。
- `ActionLogStore`（`M1-A` + `errorSignature` 连续失败熔断）按 `(entityId, pluginId)` 维护纯内存会话内有界语义行动日志（环形 `100` 条、`30min` TTL、`90s` 同类折叠与显著度提升、同一 `(activityName, errorSignature ?? normalizeSummaryForStreak(summary))` 连续 `>= 3` 次失败触发 `ActionLogStore.getFailureStreaks` 与强熔断警告、单实体单调 `seq`、`bodyId` 竞态对账与 4 处生命周期同步清理）；`play-action-recent` 注入最近 `5` 条摘要，`play_read_action_log` 支持按 `sinceSeq` / `kind` / `limit` 回溯。
- `PlayGoalStore` 按 `(entityId, pluginId)` 维护纯内存会话级阶段目标（单目标至多 `4` 步、支持至多 `PLAY_GOAL_MAX_STACK_DEPTH = 4` 层 `parentStack` Means-Ends 前置子目标压栈、全部完成自动弹栈恢复上层目标及 `popSubgoal` 手动弹栈、不可变快照、零敏感主机/账号回显）：严格强制跨栈 `player > self` 优先级（活跃且未陈旧 `source: 'player'` 目标或其祖先帧在全部步骤 `done` 或由 `player` 主动替换/清理前，拒绝 `self` 覆写/清理整栈及非玩家触发的 `source: 'player'` 伪造；当 `source: 'player'` 目标 15 分钟无步骤推进或全步 `blocked` 进入软过期且无新鲜玩家父目标时，允许 `self` 附原因归档至 `archivedStaleGoal`，支持 `PlayPluginConfig.goalStaleMs` 覆盖），工具层同步校验 `verifyStateBinding` 与原子更新；`play-goal` 与 `play_set_goal` / `play_update_goal` 仅限在场 `main` 循环可见，且在生命周期钩子与 `gate.onPhaseChange` 自动清理，绝不落盘。
- `PlayAutonomyScheduler`（`M1-A` + 目标驱动巡检 + 4s 活跃目标短衔接）在且仅在 `in-world` + body 已绑定 + `gate.running` + 实体活跃时激活：默认 `25s` 巡检、连续平静且超活跃窗后自适应退避至 `45s`，存在未完成且未陈旧活动目标且刚停回 idle 时可触发受 `120/h` 配额与连续上限保护的 `4s` 默认短衔接唤醒（`activeGoalBridgeDelayMs` 支持 `1–15s` 配置，对应 planner 的 3–5s 区间约束）。

### 外部插件加载器 `PluginLoaderV2`

- 读取 `<dataDir>/kernel/plugins.json`（v2 Schema），执行 `engines.wisp` 版本门禁、配置 Schema 校验、`$secretRef` 密钥引用解析与坏插件异常隔离（单个外部插件加载失败不阻断内核及其他插件）。
- 向 `ControlApi` 注册 `plugins.list` / `plugins.enable` / `plugins.disable` / `plugins.configure` 管理 RPC，并由 `kernel-entry.ts` 汇总外部插件活跃 `$secretRef` 防止被提供商 GC 误删。

## 依赖关系

- 公共契约包 `@wisp/plugin-api`、`@wisp/play-api` 零业务依赖，仅依赖 `node:*` 与 `@deepseek-ai/cordis`。
- L0/L1 底盘依赖 [kernel](kernel.md)（Gate / Fence / Clock / Errors）、[scheduler](scheduler.md)（额度许可）、[provider](provider-gateway.md)（协议注册表与原生 Tool Calling）、[persona](persona.md)（只读边界与人格内容）、[memory](memory.md)（隔离句柄与异步提炼）。
- 源码严格保持游戏无关，不含任何特定游戏 SDK 依赖。

## 测试与目前状态

已全面装配并在生产 `Kernel` / `kernel-entry` 链路运行，主要验证套件（登记在 `tests/verify-step0.mjs`）：

| ID | 脚本 | 覆盖 |
|---|---|---|
| C1 | `tests/plugin-json-schema.mjs` | `@wisp/plugin-api` 受限 JSON Schema 校验、RFC 6901 路径、开放 kind |
| C33–C35 / C40 | `tests/play-save-store.mjs` 等 | 游玩私有存档、UserPresence、PlayBroker、UserProfile 与目击判定 |
| C49 | `tests/companion-turn-isolation.mjs` | turns 通道隔离、`remember_fact` 权威溯源 `self_observation`、`readRecent` 边界 |
| C54 | `tests/companion-cross-scene-e2e.mjs` | `@wisp/play` Cordis 跨场景全链路与 `WorldNotesStore` 物理隔离 |
| MK0 | `tests/plugin-api-contract.mjs` | `@wisp/plugin-api` / `@wisp/play-api` 契约边界与类型合并 |
| MK3 | `tests/core-cordis-scope.mjs` | L0 `CordisHost`、三层作用域、`runPipeline` 与 Fiber 自动清理 |
| MK4 | `tests/loop-tool-pipeline.mjs` | L1 `ToolRegistry`、6 阶段流水线、不可绕过安全守卫与读写批调度 |
| MK5 | `tests/loop-prompt-assembler.mjs` | L1 `PromptRegistry` 与 KV-Cache 安全组装器 |
| MK6–MK8 | `tests/plugin-{memory-dual-track,silence-channel,peer-chat-v2}.mjs` | 三大核心内置 Cordis 插件行为与边界 |
| MK9 | `tests/loop-entity-loop.mjs` | 多步多循环 `EntityLoopRunner`、7 钩子、每步计费、并发循环与 S4 急停 |
| MK10 | `tests/play-cordis-plugin.mjs` | `@wisp/play` 插件化、`GameAdapter`、工具动态显隐与 `play.*` RPC |
| MK11 | `tests/plugin-loader-v2.mjs` | `PluginLoaderV2`、`plugins.json` v2、`engines.wisp` 门禁与坏插件隔离 |
| MK12 | `tests/plugin-non-game-loop.mjs` | 非游戏双循环插件样板（内核零改动挂载 `main` + `reflection`） |
| MK16 | `tests/play-username.mjs` | 实体自主取名：`username-required` / `username-invalid` 无惩罚、成功后原子落盘、零身份回显与旧契约兼容 |
| E13 | `tests/state-slot-kernel.mjs` | Phase 2-B-2 实时状态槽：`@wisp/play-api`、`StateSlotStore`、Cordis 生命周期清理、`play.state.get` 零触盘与桌面端投影/渲染 |
| MK15 | `tests/play-autonomy-m1a.mjs` | M1-A 通用游玩自主节律、Playbook 分层供给与有界行动日志：`ActionLogStore`、`PlayAutonomyScheduler`、双通道防伪造、自适应节律、防撞车与求助防骚扰门控 |
| MK18 | `tests/play-goals-memory-guard.mjs` | 会话级游玩目标层（`PlayGoalStore`、`play_set_goal`/`play_update_goal`、`play-goal`、`player > self` 防覆盖与防伪造、多生命周期清理）、目标驱动 `[自主巡检]` 与记忆提炼护栏 |
| MK19 | `tests/in-character-thinking.mjs` | 第一人称视角思考与决策（选项 A）：心智锚定、启动自愈、自主选择权与记忆去工单化 |
| MK20 | `tests/model-context-window.mjs` | 模型感知动态上下文窗口与预算配额（Tier 1 真实窗口探测、动态 `policy`/`model` 预算推导、`step/pre-llm` 模型热切换预算重钳制） |
| MK21 | `tests/mk21-play-dialogue-isolation.mjs` | A2.1 游戏内 `[recent_play_dialogue]` / `play_event` 双向通道、单条超 cap 裁剪及 Step 0 `ui-user` 隔离 |
| MK22 | `tests/mk22-world-notes-v2.mjs` | A2.2 WorldNotes v2 迁移、三级按需索引（Level 0 `≤ 200` tokens）、隔离与静态域中立门禁 |
| MK23 | `tests/mk23-goal-stale-circuit-autonomy.mjs` | A2.3/A2.4 目标软过期、`errorSignature` 失败熔断、观测合并、`runId` 防反杀、4s 短衔接与步内 delta 节流 |
| MK29 | `tests/plugin-vfs.mjs` | 内置插件 `wisp-builtin-vfs`：`ctx.vfs` 挂载服务、`fs_ls`/`fs_read`/`fs_grep`/`fs_edit` 与零挂载动态隐藏 |
