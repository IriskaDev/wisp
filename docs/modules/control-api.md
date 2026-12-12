# control：控制 RPC 与 WebSocket 传输

> 源码：[`index.ts`](../../src/control/index.ts)（ControlApi）、[`server.ts`](../../src/control/server.ts)（传输） · 已实现；当前只有control端点，尚无插件/user角色的独立服务。

## 是什么

控制模块把本地WebSocket JSON请求分发到Kernel限定接口，提供生命周期、实体管理、上下文诊断、用户输入与第0步测试命令。

```text
CLI → WebSocket Bearer鉴权 → handleMessage → ControlApi.handle
 → dispatch → Kernel/EntityManager/Actor/Scheduler
通知 ← subscribe / notify ← FaultController checkpoint
```

**负责**：本地控制监听、令牌/Origin检查、响应包装、方法分发与入口参数检查。

**不负责**：token生成与内核进程启动（[进程入口](process-entry.md)）、额度/最终执行许可（[scheduler](scheduler.md) / [Arbiter](entity-runtime.md)）、插件协议服务（[plugin](plugin.md)）。

## 怎么设计的

### 传输与鉴权

`startControlServer({control,token}):Promise<ControlServerHandle>`监听`127.0.0.1`随机端口，返回`{port,address:'ws://127.0.0.1:<port>',close()}`。

| 检查 | 实际行为 |
|---|---|
| 普通HTTP请求 | 一律401并返回UNAUTHORIZED JSON，不提供REST业务 |
| WebSocket升级带Origin | 403并关闭socket；不限于特定浏览器域名 |
| Authorization | 必须`Bearer <token>`；长度相同后timingSafeEqual比较 |
| WebSocket最大payload | 1000000字节，十进制1MB，不是1MiB |
| ControlApi.handle角色 | 只有control可执行；显式plugin/user/none均UNAUTHORIZED |

**当前缺省角色**：`ControlApiDeps.capability?`省略时构造函数实际取`'control'`，不是注释/旧文档所述的none。`kernel.start`与`kernel-entry`均省略该参数。`dispatch`是公开方法且不检查角色；角色检查只在handle。传输调用handle且有Bearer鉴权，但直接对象调用不是独立安全沙箱；这是与“必须显式能力”的设计差异，不在本次文档任务改码。

### 请求、响应、通知

| 结构 | 字段/行为 |
|---|---|
| `RpcRequest` | `method:string`，可选`jsonrpc,id,params` |
| `RpcResponse` | `jsonrpc:'2.0',id`；成功result，失败error |
| `error` | `code:number,message:string,data:Record<string,unknown>`；WispError含data.code领域码 |
| `ControlNotification` | `jsonrpc:'2.0',method,params`，无id |

WS层普通JSON.parse；检查顶层非null对象和method字符串，但目前不强制jsonrpc='2.0'或id格式，也不拒绝所有未知顶层字段。handle把缺id变null、缺params变{}；dispatch要求params为对象。没有完整JSON-RPC批处理/客户端notification语义。

同一连接各消息并行handle，不以请求全局await排序；响应用id关联。`subscribe(sink)`返回取消函数；`notify(method,params)`广播，单sink异常隔离。实际已有服务端通知是`test.checkpoint`，没有实现scheduler.completed或kernel.stopping通知。

### 内核与实体命令

| 方法 | 参数 | 返回/说明 |
|---|---|---|
| `kernel.status` | `{}` | [KernelStatus](kernel.md)：bootId/pid/dataDir/phase/initialized/halted/revision/haltGeneration/entities/faultedReason，外加 `diagnostics`（诊断开关视图） |
| `kernel.metrics` | `{}` | gateway、arbiter、scheduler、recorder、memory诊断集合；无正文 |
| `kernel.diagnostics.get` | `{}` | `{captureReasoning:boolean, source:'env'\|'config'\|'default', updatedAtMs:number\|null}`；拒绝未知字段 |
| `kernel.diagnostics.set` | `{captureReasoning:boolean}` | 同上视图；只接受这一个键，非布尔报 `INVALID_PARAMS`；`source==='env'` 时报 `INVALID_STATE`（环境变量锁定） |
| `kernel.halt` | `{reason?:string\|null}` | 持久halt结果，原因≤256 code points |
| `kernel.resume` | `{}` | `{halted:false,revision,alreadyRunning}` |
| `kernel.stop` | `{}` | 先返回`{stopping:true}`，setImmediate触发Kernel.stop |
| `entity.create` | [创建白名单](entity-runtime.md)：`id?,displayName,persona,model?,world?,flags?` | `{id,status,fingerprint,configVersion,config,warnings}`，随后补装Actor |
| `entity.list` | `{}` | `{entities:[{entityId,displayName,status,configVersion,fingerprint}],orphanIds}` |
| `entity.set-status` | `{entityId,status:'active'\|'paused'}` | `{entityId,status,runEpoch,controlEpoch,changed}` |
| `entity.update` | `{entityId,displayName?,model?:{providerId?,modelId?,params?},persona?:{identity?,conduct?,speechStyle?,relationships?}}` | `{entityId,status,changed,configVersion,runEpoch,controlEpoch,fingerprint,warnings}`；见下文 |
| `entity.mark-deleting` | `{entityId}` | `{entityId,status:'deleting',revoked:true,dataDeleted:false,runEpoch,controlEpoch}`；把伙伴移入回收站（**不删数据**） |
| `entity.restore` | `{entityId}` | `{entityId,status:'active',runEpoch,controlEpoch}`；目标必须在回收站（`deleting`），否则 `INVALID_STATE` |
| `entity.purge` | `{entityId}` | `{entityId,purged:true,dataDeleted:true}`；目标必须在回收站，否则 `INVALID_STATE` |

**回收站三个动作的语义分工**（`entity.restore` / `entity.purge` 做未知字段拒绝；`entity.mark-deleting` 沿用既有实现，只解析 `entityId`）：

| 动作 | 语义 | 失败码 |
|---|---|---|
| `entity.mark-deleting` | 软删除：断开世界、取消在途任务、撤销并关闭记忆库、分离插件作用域；数据全部保留 | 已 `deleting` → `ENTITY_UNAVAILABLE` |
| `entity.restore` | 重开记忆库、重载人格与配置、回到 `active`，双 epoch 递增使旧 `WorkStamp` 继续失效 | 非 `deleting` → `INVALID_STATE` |
| `entity.purge` | 三步暂存彻底删除：改名 → 提交状态 → 物理清理；解除服务商引用 | 非 `deleting` → `INVALID_STATE`；目录被占用 → `STATE_WRITE_FAILED` |

`entity.set-status` 仍**永久拒绝** `deleting`：复活只有 `entity.restore` 一条出口，防止启停接口被误用成「从回收站恢复」。细节见 [entity-runtime](entity-runtime.md)。

创建是严格字段白名单；其他命令按所读取字段检查，并非统一拒绝params未知字段。

`entity.update` 是**人类用户**改档案的唯一入口（AI 实体自身没有任何写回通道）：

- 顶层只放行 `entityId` / `displayName` / `model` / `persona`。`id`、`status`、`createdAt`、`configVersion`、`fingerprint`、`world`、`flags` 一律 `INVALID_PARAMS` —— 它们是主键、生命周期状态或内核派生标识，可写会绕过「暂停/恢复」「删除伙伴」两处唯一入口。
- 三项都可选，至少提交一项；完全相同的提交返回 `changed:false`，不动 `configVersion`、不取消在途工作。
- `model.params` 与现值**合并后**再跑 `validateModelParams`，因此只改 `temperature` 时 `maxOutputTokens < contextWindowTokens` 依然成立。
- 落盘前做**上下文预算预检**（口径与 `assembleLoopPrompt` 的 `protectedTokens` 基础段同源，取实体窗口与 policy `request.maxInputTokens` 中更小的那个）：装不下则 `CONTEXT_BUDGET_FAILURE`，**不写任何字节**。
- 成功后 `configVersion` 与两个 epoch 各 +1（旧 `WorkStamp` 因此失效），`status` 原样保持；记忆句柄与插件作用域**不重建**，游戏世界会话连接保持在线。
- `deleting` 拒绝（`ENTITY_UNAVAILABLE`）：该状态是回收站，不是终态，复活只能走 `entity.restore`。

### 人格、记忆、对话、额度

| 方法 | 参数 | 返回/说明 |
|---|---|---|
| `persona.inspect` | `{entityId}` | `{entityId,fingerprint,bytes,warnings,systemConstraintsVersion,assemblyOrderVersion,assemblyOrder}` |
| `memory.read-recent` | `{entityId,limit?}` | `{entityId,limit,turns}`；默认20，1–100 |
| `memory.inspect` | `{entityId}` | owner/threadId/dbPath/userVersion/ownerInDb/counts，附entityId |
| `user.send` | `{entityId,text}` | 状态/文本结果，见下文 |
| `request.get` | `{requestId}` | `{requestId,state,resultCode,settled,reserved}`；unknown并不报不存在错误 |
| `quota.inspect` | `{entityId?,taskType?,providerId?}` | 全局/实体/提供商/任务窗口及journal诊断；当前taskType是类型断言，providerId以String转换 |

`user.send`先检查gate，再验实体ID/text，再取active Actor。text需trim后非空、原字符串≤4096 code points，传入Actor保留原text。非running不占槽、不预留、不调用。

返回字段：`entityId,state,started,queued,requestId,expiresAtMs,resultCode,text,actionsExecuted,factsCommitted,decisionKind`。queued立即返回，无正文；`request.get`只读状态/额度，不返回将来完整ActorOutcome。排队生命周期缺口见[scheduler](scheduler.md)。

memory命令先在控制边界选择owner，再调用资源，不改变Actor句柄无owner参数契约。

### 测试命令（仅test mode）

| 方法 | 参数/行为 |
|---|---|
| `test.stub.configure` | `{mode?,usageKnown?,emitTestAction?}`；只改primaryStub，返回configured/invokeCount |
| `test.task.submit` | `{entityId,taskType:'connectivity-test'\|'retry'\|'idle',payload?}`；idle仍TASK_DISABLED |
| `test.world.inject` | `{entityId,payload}`；服务端生成eventId，返回WorldReceipt |
| `test.peer.inject` | `{senderId,recipientId,phase:'initial'\|'terminal-reply',text}`；服务端生成messageId，返回PeerReceipt |
| `test.action.try` | `{entityId,stamp?}`；缺省当前戳，显式戳检查六字段类型，也允许忽略`session`附加字段，走test.noop |
| `test.memory.append-event` | `{entityId,payload}`；system/test原始event，返回entityId/eventId |
| `test.fault.arm` | `{phase,requestId?,shortWriteBytes?}`；shortWriteBytes用于mid-reserve |
| `test.fault.disarm` | `{}`；撤销未命中故障，无故障报INVALID_PARAMS |
| `test.fault.release` | `{checkpointId}`；释放已命中barrier |
| `test.await-idle` | `{deadlineMs?}`默认10000；测试协调，不是业务idle |

非test mode调用test方法报TASK_DISABLED。测试也走同一个Scheduler/ledger/Arbiter，不另建绕过额度的模型出口。故障phase声明和未接线项见[基础设施](kernel-infrastructure.md)。

### 错误与设计选择

数字RPC映射见 [kernel-infrastructure.md](kernel-infrastructure.md)。常见领域码：UNAUTHORIZED、INVALID_PARAMS、METHOD_NOT_FOUND、KERNEL_*、ENTITY_UNAVAILABLE、TASK_DISABLED、QUOTA_EXHAUSTED、WAIT_SLOT_OCCUPIED、REQUEST_TIMEOUT、CONTEXT_BUDGET_FAILURE、FORMAT_FAILURE、STATE_WRITE_FAILED。

WS解析失败返回数字-32600、id:null、data.code=INVALID_PARAMS；ControlApi捕获的WispError按rpcCode返回，未知异常数字-32603。不能把全部错误描述为某个统一-32001。

| 选择 | 理由 |
|---|---|
| 本地随机端口+本次token | token只在本次父子启动链路，不做凭据发现/旧实例附着 |
| Origin拒绝 | 控制端点不作为网页可访问接口 |
| 独立消息处理与id关联 | 挂起输入不占整个控制连接，halt可并行到达 |
| 入口检查与执行检查分开 | 控制层给参数/状态错误；最终许可在Scheduler/Arbiter |

已实现不变量：未正确Bearer或带Origin不升级；显式非control角色handle拒绝；test命令受testMode；新user在非running先失败；外部控制的entityId不传为MemoryHandle业务路由字段。缺省能力/dispatch直调尚不满足更强的显式鉴权保证。

## 依赖关系

| 方向 | 模块 | 关联 |
|---|---|---|
| 使用（运行导入） | kernel/errors、Node http/crypto、ws | 错误封装、传输/鉴权 |
| 使用（类型） | Kernel、TaskType、StubMode、ActionStamp | 方法输入与装配协作；不在control导入业务实现类 |
| 被使用 | [kernel](kernel.md)、[进程入口](process-entry.md) | 构造API、启动server |
| 调用协作 | entity、memory、persona、provider、scheduler、peer、world、telemetry | 经Kernel限定实例调用；不等同于全部直接runtime imports |

## 目前状态

CLI控制、Bearer/Origin阻断、上述命令和checkpoint通知已实现。Electron中转属第5步；插件角色/握手属第3步；无命令级速率限制、审计存储、批处理、业务完成推送。

已核准缺口：缺省capability=control、public dispatch不鉴权、非完整JSON-RPC校验、queued不回完整结果。源码事实优先于旧文档/注释。

验证：`cli-e2e.mjs`（30，令牌/Origin/显式角色负例、并发控制）、`v11-halted-block.mjs`（50）、`v12-resume.mjs`（42）、`lifecycle-layout.mjs`（92）。显式角色负例不证明“省略capability拒绝”成立。设计依据：[`arch-final.md`](../arch-final.md) §1.2、§2.8、§5.7。
