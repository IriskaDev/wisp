# scheduler：模型许可、并发与提示词预算

> 源码：[`index.ts`](../../src/scheduler/index.ts)、[`prompt.ts`](../../src/scheduler/prompt.ts) · 第 0 步调度已实现；公平队列、真实计量等仍未实现。

## 是什么

`GlobalScheduler` 是模型调用的唯一许可入口，检查窗口额度/并发，落盘 reserve 后调用注入的 Gateway，再落盘 settle。`assemblePrompt` 是同目录的纯组装函数，由 Actor 通过 assemble 回调调用。

```text
EntityActor → submit → preparing（三维并发占位）
 → assemblePrompt → admission 锁 → reserve/fsync
 → gate/戳/deadline复核 → Gateway.invoke → settle/fsync → done
 → EntityActor 解析决策、提交记忆/转录/动作
```

**负责**：全局/实体/任务窗口、全局/提供商/实体并发、准备态占槽、许可串行化、等待/最新槽、请求取消、账本时间、提示词段预算与计量。提供商速率字段目前仅进入配置/快照，未用于许可拒绝。

**不负责**：决策 schema 解析（[provider](provider-gateway.md)，由 Actor 调用）、正常业务结果提交（[entity](entity-runtime.md)）、持久帧格式（[quota-ledger](quota-ledger.md)）、限额默认值与校验（[kernel 基础设施](kernel-infrastructure.md)）。

## 怎么设计的

### 许可与结果流程

1. `submit` 同步检查 gate、禁用 idle、查注入的 provider、检查窗口。窗口耗尽立即拒绝，不进入等待。
2. 同步检查全局/提供商/实体三种并发；有空位便登记 preparing，一次登记同时占三维，不在检查与占位间 await。
3. 异步 assemble；预算错误或此时超时在 reserve 前失败，释放占位。
4. 进入全局 admission promise 锁，重查 gate、工作戳、槽所有权、deadline、全部窗口。锁保持到 reserve 完成并发布。
5. 写 reserve 并 fsync。失败/账本 poisoned 关 gate；没有持久许可不 invoke。
6. reserve 后再查 deadline、gate、戳，调用 `Gateway.invoke`，传 AbortSignal 与单调 deadline。
7. provider 成功返回写 `ok` settle；超时/取消/临时故障写相应 settle。settle 不退款调用次数。
8. 返回 `ScheduledResult`，finally 恰好一次释放槽和定时器、更新请求状态。

**当前结算边界**：Scheduler 不解析决策；成功网关返回先记 `ok`，Actor 随后才 `parseDecision`。因此格式失败/ignore 的业务结果不一定反映在账本，不能用 `settle.resultCode='ok'` 推断决策合法。`format_failure` 独立计账暂未启用（延期事项）。

### 窗口与并发

有效账本时间 `t=max(clock.wallNow(),lastObservedLedgerTime)`，初值来自 journal。窗口为 `(t-windowMs,t]`，按 reserve 的 `chargeAtMs` 归属；分钟 60000ms，小时 3600000ms。

| 维度 | 使用量 | 默认限制 |
|---|---|---|
| 全局分钟/小时 | 窗口内 reserve 数 | 6 / 60 |
| 实体分钟/小时 | 本实体 reserve 数 | 3 / 30 |
| 提供商分钟/小时 | 快照可统计本provider reserve数 | null / null；许可流程尚未检查该速率维度 |
| peer/idle 小时 | 对应 taskType reserve 数 | 12 / 12；idle 不开放 |
| 全局小时单位额度 | 有有效 usage 用实耗，否则输入+输出预留 | null（不限制） |
| 并发：全局/提供商/实体 | preparing、reserving、inflight 持有的 hold | 2 / 1 / 1 |

多维耗尽的 `retryAtMs` 取所有耗尽窗口都释放所需名额的最晚时刻。时间回拨冻结逻辑时间，不退款；进程内 timeout 用单调时钟另算。

### 等待与最新槽

| taskType | 并发暂满 | 窗口耗尽 |
|---|---|---|
| `user` | 每实体 1 等待槽，TTL 默认60s；再次等待报 WAIT_SLOT_OCCUPIED | QUOTA_EXHAUSTED，附 scope/retryAtMs |
| `external` | 每实体 1 latest 槽，新覆盖旧，旧 promise 报 SUPERSEDED | QUOTA_EXHAUSTED |
| `peer / connectivity-test / retry` | QUOTA_EXHAUSTED，不等待 | QUOTA_EXHAUSTED |
| `memory-distill` | 最低优先级：若 `#waitingUser` 或 `#latestExternal` 非空立即以 `scope: 'priority-yield'` 退让（不抢占交互槽）；并发满时同样不入等待槽（由 `SessionDistiller.enqueue` 做有界退避重试）；每次执行仍计入 `QuotaLedger` | QUOTA_EXHAUSTED |
| `idle` | running 时 TASK_DISABLED | gate 非 running 时先报 KERNEL_* |

hold 释放后，用 queueMicrotask 唤醒没有该实体 hold 的待办，重新执行整个 submit；没有按任务优先级/实体 round-robin 实现通用公平队列。等待槽本身不 reserve。

### 核心字段与接口

| 结构 | 字段 |
|---|---|
| `WorkStamp` | `bootId, entityId, runEpoch, controlEpoch, configVersion, personaFingerprint, session:null` |
| `SubmitRequest` | `entityId, taskType, providerId, modelId, rootId:null或string, stamp, entityPolicy`；输入/上下文/输出上限、`timeoutMs`；`assemble()` 与 `validateStamp()` 回调 |
| `ScheduledResult` | `requestId, resultCode, rawText:string\|null, usage:Usage\|null, prompt:PromptAssembly\|null, settledAtMs` |
| `RequestState` | `requestId, state, entityId, taskType, createdAtMs, expiresAtMs:number\|null, resultCode` |
| `RequestState.state` | `preparing / reserving / inflight / queued / finished / cancelled / rejected` |

| 接口 | 行为 |
|---|---|
| `submit(request)` | 同步返回 `{requestId,state:'started'\|'queued',expiresAtMs,done:Promise<ScheduledResult>}`，入口可同步抛错 |
| `cancel(requestId,reason):boolean` | 取消匹配的在途/排队工作 |
| `cancelEntity(entityId,reason):number` / `cancelAll(reason):number` | 实体/全局取消 |
| `clearWaitingSlots():void` | 清用户/latest 槽 |
| `requestState(requestId)` | 内存请求状态，可能 undefined |
| `quotaSnapshot({entityId?,taskType?,providerId?})` | 窗口 `{limit,used,windowMs}`、并发、journal元信息 |
| `ledgerNow()` / `observeLedgerTime(ms)` | 不倒退的逻辑计费时间 |
| `slots` / `rejectionCounts` / `cancelCount` | 无正文诊断 |
| `gatewayDispatchedCount` | 当前在 invoke 成功返回后累加；不等于替身 invoke 入口次数 |

错误码：KERNEL_*、TASK_DISABLED、ENTITY_UNAVAILABLE（未知 provider）、QUOTA_EXHAUSTED、WAIT_SLOT_OCCUPIED、REQUEST_TIMEOUT、CONTEXT_BUDGET_FAILURE、STATE_WRITE_FAILED；external 覆盖还可报 SUPERSEDED。临时 provider 错误目前映射为 FORMAT_FAILURE，但 settle 为 provider_error。

### 提示词结构与计量

`assemblePrompt(input:AssembleInput):PromptAssembly` 每次新建消息数组。默认八段顺序由 persona-config 提供：system → identity → speechStyle → conduct → relationships → environment → memory → recent；触发封套作为最后一条 user 消息。

| 输入/输出 | 字段 |
|---|---|
| `AssembleInput` | `persona, assemblyOrder, contextWindowTokens, maxInputTokens, trigger:{eventId,label,content}, sentEventIds, recentTurns, facts, environment?` |
| `PromptAssembly` | 冻结的 `messages:[{role,content}]`、`segments`、`totalUnits`、`maxInputTokens` |
| `SegmentMeter` | `name, beforeUnits, afterUnits, truncated, retainedEnvelopeIds` |
| `RecentTurn` | `turnId, role:'user'\|'assistant', content` |
| `MemoryFactView` | `factId, content` |

`METER='approx-token-v1'`（见 `src/kernel/token-meter.ts`）：CJK/全角/非 BMP 字符按 `1` token 计，其余字符按 `Math.ceil(utf8Bytes / 4)` 计，同时统计工具 Schema 近似开销（含每工具固定结构折算）。该计量仅用于离线预算分配与账本记账，服务端 HTTP 调用仍以 `server-reported` 为准。

当前组装算法（`prompt-assembler.ts` 四层工作守恒软配额；`scheduler/prompt.ts` 兼容入口）：

1. `budget=policy.request.maxInputTokens === null ? contextWindowTokens : min(maxInputTokens, contextWindowTokens)`；先计算系统边界、四份只读人格和完整触发封套等受保护输入，超出即抛 `CONTEXT_BUDGET_FAILURE`（含 `budgetSource`、`entityContextWindowTokens`、`policyMaxInputTokens`、`meter` 诊断字段）。
2. Step 0 留白（`entity-loop.ts`）：启用多步工具时结合 `computeStep0Budget`（最多预留 `min(8192, floor(budget * 0.25))`）与大窗口 `optionalSoftReserve`（`budget >= 16384` 时按总上限不超过 `floor(budget * 0.25)` 联合封顶）；`prompt-assembler.ts` 中 `optionalSoftReserve` 最多占用当前剩余预算 50%，避免清空近期对话。
3. 四层工作守恒软配额（与最终消息输出顺序解耦）：首先为最新 `recent` 保留保底轮次（最多 `4` 轮且在其它段非空时最多占剩余 30%）；再将非空辅助段按 `deferredNotes : dynamicContexts : memorySnippets = 15 : 45 : 35` 在 95% 池内比例分配；随后剩余交由更旧 `recent` 轮次（按条由新到旧跳过超长项）；最后未用完的余量按 `dynamic → memory → notes` 回流补全。
4. `memory` 段仍落在既有固定 8 段内（不增第 9 段）：传入 `memoryRecall` 时按 `profile` → `recentEpisodes` → `matchedMemories` 顺序渲染，超预算按逆序裁剪；未传 `memoryRecall` 时兼容直接渲染 `facts`。
5. 根据配置顺序输出消息（`system → recent → memory → dynamic → deferredNotes → trigger`），附 `[event:<id>] <label>\n<content>` 触发；记录各段前后单位与保留 ID。

**与架构 §4.6 的差异**：算法未预留输出上限；保护预算未计入各段标题等包装开销；可选段的选择次序并非架构指定的完整缩减优先级。`sentEventIds` 参数目前未用于计算输出可引用集，Actor 自己固定为本轮 envelope ID；同伴事实渲染仅使用 content，没有加来源措辞。当前 environment 恒为空。

### 设计选择与不变量

- reserve fsync 是许可提交点，admission 锁覆盖余额复核到许可发布，集中防止并发重复消费。
- 准备态即占并发，异步 assemble 的资源也计入执行占位。
- 用户有界等待、external 最新者胜、peer 不等待是分类型槽，而非无限队列。
- 保护输入在预算检查中不截断；可选历史按条保留，不按字符切断。
- 所有 reserve 都计一次调用，包括重试/连通性测试；没有 settle 不意味着可退款。

## 依赖关系

| 方向 | 模块 | 关联 |
|---|---|---|
| 使用 | [kernel 基础设施](kernel-infrastructure.md)、[账本](quota-ledger.md) | 错误、有效usage检查；通过注入持有 Clock/Gate/Policy/Faults/ledger |
| 使用 | [persona](persona.md) | prompt 使用系统模板、规范化、人格文件 |
| 使用 | [provider](provider-gateway.md) | 通过 registry 查 Gateway、识别 AbortError/TemporaryError |
| 被使用 | [kernel](kernel.md) | 构造唯一调度器、取消、观测 |
| 被使用 | [entity](entity-runtime.md) | submit、assemblePrompt；这是实际运行时导入边 |
| 被使用（类型/注入协作） | [control](control-api.md)、[telemetry](telemetry.md) | 额度/请求查询，SegmentMeter 类型 |

## 目前状态

第 0 步可运行：持久许可、多维限额、三维并发、有界槽、取消与替身调用。真实 tokenizer、429冷却、公平轮转、根链额度尚未完成，分别随第 2/3 步接入；业务 idle 属第 4 步。

当前已核准的限制：

- 用户等待 TTL/清槽会改变请求状态，但未完整结算其外层 done promise；唤醒重新 submit 会生成新 requestId。
- Actor 对 queued 立即返回，没有登记将来 done 的业务提交回调；不能承诺排队后一定有文字/记忆/转录，也没有实际 scheduler.completed 通知。
- `request.maxInputTokens` 为 `number | null`（默认 `null`，按实体 `contextWindowTokens` 运行；正整数时在 `EntityLoopRunner` 与 `SessionDistiller` 共同取 `min` 生效）；`maxOutputTokens` 为可选输出软留白与协议上限，未额外从受保护输入预算硬扣。
- 提供商分钟/小时字段可诊断但未进admission拒绝；global.tokensPerHour检查已有用量是否达到阈值，不预加本次预留，因此不是完整硬单位预算。提供商速率延期已记录在TODO。
- `rootId` 在 Actor 任务中恒 null；不代表已接 PeerBus 根链。

验证：`scheduler-dims.mjs`（29）、`clock-concurrency.mjs`（39）、`halt-late-result.mjs`（31）、`ownership-isolation.mjs`（60）、`p1-regression.mjs`（44）、`v1-quota-crash.mjs`（62）。既有测试绿不证明上述未覆盖路径。设计理由见 [`arch-final.md`](../arch-final.md) §4.6、§5.2–5.6。
