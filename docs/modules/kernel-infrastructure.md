# kernel：基础设施与配置

> 源码：`src/kernel/{policy,lock,fsutil,jsonstrict,errors,clock,faults,config}.ts` · 已实现；具体调用点以[内核装配](kernel.md)为准。

## 是什么

这些文件提供所有运行模块共用的错误、时间、持久文件和配置校验，不包含实体业务或模型调用。

**负责**：调度配置 schema/默认值、排他锁、原子文件替换、严格 JSON、领域错误编码、可替换时钟、受控故障检查点。

**不负责**：持久控制状态的编排（[kernel](kernel.md)）、放行工作（[gate](halt-and-scheduling.md)）、执行额度判定（[scheduler](scheduler.md)）、账本帧写入（[quota-ledger](quota-ledger.md)）。

## 怎么设计的

### 配置（policy.ts）

`SchedulerPolicy` 持久化于 `kernel/scheduler.json`。配置对象展开后完整写入，重启时严格读取，不以默认值填补必填缺失。未知字段拒绝；数值为正安全整数，允许 `null` 的字段明确如下。

| 路径 | 字段 | 默认值 | 含义 |
|---|---|---|---|
| 顶层 | `schemaVersion` | `1` | 格式版本 |
| `global` | `maxConcurrent` / `requestsPerMinute` / `requestsPerHour` | `2 / 6 / 60` | 全局并发、分钟/小时次数 |
| `global` | `tokensPerHour` | `null` | 小时单位额度；null 不限制 |
| `providerDefaults` | `maxConcurrent` | `1` | 每提供商并发 |
| `providerDefaults` | `requestsPerMinute` / `requestsPerHour` | `null / null` | 提供商窗口额度；null 不限制 |
| `providers` | `Record<providerId, ProviderLimits>` | `{}` | 提供商完整覆盖项 |
| `entityDefaults` | `maxConcurrent` / `requestsPerMinute` / `requestsPerHour` | `1 / 3 / 30` | 每实体额度 |
| `entities` | `Record<entityId, EntityLimits>` | `{}` | 单实体完整覆盖项 |
| `taskTypes.peer` / `taskTypes.idle` | `requestsPerHour` | `12 / 12` | 独立子额度；idle 当前关闭 |
| `request` | `maxInputTokens` | `null` | 全局单请求输入上限（`null` 表示不额外封顶，按实体 `contextWindowTokens` 运行；正整数时在主循环与记忆提炼共同生效；存量默认值 `8192` 在 `--limits` 未显式指定 `request.maxInputTokens` 时自动升级为 `null`；需长期显式锁定 8192 时请通过启动参数持续传入） |
| `waiting` | `userPerEntity` / `externalLatestPerEntity` | `1 / 1` | 两字段校验为字面量 1 |
| `waiting` | `userTtlMs` | `60000` | 用户等待槽 TTL |

| 接口 | 语义 |
|---|---|
| `mergePolicyOverrides(base, overrides)` | 首次启动的逐层展开；固定层合并字段，映射按键合并；结果经严格校验 |
| `validatePolicy(raw)` | 返回深度冻结的配置副本；非法值报 `STATE_CORRUPT` |
| `policiesEqual(a, b)` | 比较 `JSON.stringify` 结果；不是任意键序 JSON 的语义等价比较 |
| `readJsonFile(path, where)` | 读取并严格解析；错误带路径/原因 |

`PersonaConfig` 存于 `kernel/persona-config.json`：`schemaVersion:1`、`systemConstraintsVersion:string`、`assemblyOrderVersion:string`、`assemblyOrder:string[]`。版本来自[persona](persona.md)的内容哈希；加载校验实际在 `Kernel.#validatePersonaConfig`。

默认八段：`system, identity, speechStyle, conduct, relationships, environment, memory, recent`。当前加载检查数组长度 8、各项是唯一字符串、前两项是 system/identity、两个版本与内容匹配；**尚未校验后六项属于固定段名集合**，不能将“八个合法段各一次”写成已实现性质。

### 实例锁（lock.ts）

`KernelLock.acquire(lockPath)` 解析绝对路径，用 `open(path,'wx')` 排他创建，写 JSON、sync、close，成功后置 `held=true`。

| `LockContents` 字段 | 类型 | 含义 |
|---|---|---|
| `pid` | number | 持锁进程 |
| `lockNonce` | string | 本次 randomUUID 所有权标记 |
| `acquiredAtMs` | number | 墙钟时间 |

文件存在，即使为空或不可读，也报 `KERNEL_LOCKED`，携带 `lockPath`、`pid`（可为 null）、`unreadable`。读取占用者时兼容旧版纯 pid 文本，不自动判断/删除死锁文件。

`release():Promise<void>` 仅在 held 且磁盘 nonce 匹配时 unlink；文件缺失或被其他锁替换不误删。强杀残锁的人工核准恢复流程见 [`DEVELOPMENT.md`](../DEVELOPMENT.md)。

### 原子替换（fsutil.ts）

```text
atomicWriteFile(targetPath, data)
 → 同目录 <target>.<随机nonce>.tmp，以 wx 创建
 → 循环 write 到完整字节长度
 → FileHandle.sync → close
 → rename(tmp,target)，不预先 unlink target
 → 尝试 sync 父目录
```

父目录 sync 异常被忽略（Windows 可能不支持）；不能将它表述为所有平台上均有目录 fsync 的断电保证。残 tmp 可能留下，恢复仍读正式目标。

其他工具：`removeQuietly(path)` 忽略 unlink 异常；`isPlainObject(value)` 实际只检查非 null、非数组对象；`requireExactKeys(value, allowed, where)` 只拒绝未知字段，**不检查必填字段**；安全整数 helpers；`stableStringify(value)` 实际是普通 `JSON.stringify`，键序由调用方构造，不做递归排序。`writeAll` 是 `quota-ledger.ts` 内部函数，不在 fsutil 导出。

### JSON 与错误

`parseStrictJson(text, where?)` 自定义解析器用于状态、策略、journal 和决策，拒绝重复对象键（含转义后重复）、非法数字/语法及尾部内容。其他入口使用普通 `JSON.parse`，不能将全工程描述为统一严格 JSON。

`WispError(code, message, data?)` 保存领域码 `code`、数字 `rpcCode`，并把领域码写入 `data.code`。控制响应形状见[control](control-api.md)。

| 领域码组 | 数字 RPC code |
|---|---|
| `INVALID_PARAMS` | `-32602` |
| `METHOD_NOT_FOUND` | `-32601` |
| `UNAUTHORIZED` | `-32600` |
| `KERNEL_HALTED` / `KERNEL_NOT_READY` / `KERNEL_STOPPING` / `KERNEL_FAULTED` | `-32001` |
| `QUOTA_EXHAUSTED` | `-32002` |
| `WAIT_SLOT_OCCUPIED` / `REQUEST_TIMEOUT` | `-32003` |
| `ENTITY_UNAVAILABLE` / `ENTITY_ID_CONFLICT` / `ENTITY_NOT_FOUND` / `TASK_DISABLED` | `-32004` |
| `CONTEXT_BUDGET_FAILURE` | `-32005` |
| `FORMAT_FAILURE` / `USER_RESPONSE_REQUIRED` | `-32006` |
| `STATE_WRITE_FAILED` / `STATE_CORRUPT` / `LEDGER_CORRUPT` / `MEMORY_WORKER_UNAVAILABLE` / `TRANSCRIPT_WRITE_FAILED` | `-32007` |
| `POLICY_MISMATCH` | `-32602` |
| `KERNEL_LOCKED` 及未映射领域码 | `-32603` |

人格/数据库等模块另有未映射领域码；它们通过 `data.code` 可识别，数字码回落 `-32603`。`errorCode(err)`、`errorMessage(err)` 和 `fail(code,message,data?)` 是统一错误辅助函数。完整映射见 [`errors.ts`](../../src/kernel/errors.ts)。

### 时钟与故障注入

| 接口 | 行为 |
|---|---|
| `Clock.wallNow()` | 持久时间；`SystemClock` 用 Date.now |
| `Clock.monotonicNow()` | 进程内 deadline；`SystemClock` 用 performance.now |
| `ManualClock(startMs, monoStartMs?)` | 测试时钟，可 `setWall(ms)` 回拨墙钟、`advance(ms)` 同时推进 |
| `yieldToEventLoop()` | setImmediate，让恢复扫描分批让出主线程 |
| `FaultController(enabled)` | 仅 enabled 时允许 arm；同一时刻一条未命中配置 |
| `arm(phase,requestId?)` / `disarm()` | 设置/撤销下一次匹配故障 |
| `hit(phase,{requestId,lastSeq})` | 生成一次 checkpoint，通知后在 barrier 等 release |
| `onCheckpoint(listener)` | 返回取消订阅函数 |
| `release(checkpointId)` / `releaseAll()` | 释放命中的 barrier |
| `outstanding()` | 当前命中未释放的检查点 |

`FaultCheckpoint`：`checkpointId`、`phase`、`requestId|null`、`lastSeq|null`、`armedAtMs`、`hitAtMs`。

声明 phase 集：`before-reserve, mid-reserve, after-reserve, in-gateway, mid-settle, receipt-write, commit-write, state-before-rename, state-after-rename`。并非每项已接到独立真实阶段（`receipt-write` / `state-after-rename` 尚未接入）。强杀由测试夹具执行，不由 FaultController 调 process.exit。

`loadKernelConfig():KernelConfig` 可从 `WISP_DATA_DIR` 或 `homedir()/.wisp` 算目录；当前 main/kernel-entry **未调用它**，实际启动要求显式环境目录，见[进程入口](process-entry.md)。

### 诊断配置（diagnostics.ts）

`KernelDiagnostics` 持有诊断开关 `captureReasoning`（默认 `false`），持久化于 `kernel/diagnostics.json`（与 `scheduler.json` 同级，严格 JSON + 原子写）。

| 项 | 语义 |
|---|---|
| 文件结构 | `{ schemaVersion:1, captureReasoning:boolean, updatedAtMs:number }`，未知字段拒绝 |
| 文件缺失 | 视为默认 `false`，**不强制首次启动写盘**；首次调用切换接口时才落盘 |
| 环境变量 | `WISP_CAPTURE_REASONING`，大小写不敏感地接受 `1/true/0/false`；空串或未设置为"未设置" |
| 非法环境变量值 | 启动期直接抛 `INVALID_CONFIG`，**不静默忽略** |
| 来源优先级 | `env` > `config` > `default`（`KernelDiagnosticsView.source`） |
| 热切换 | `set({captureReasoning})` 串行化写盘；写成功后才更新内存快照 |
| env 锁定 | `source==='env'` 时 `set()` 抛 `INVALID_STATE`，避免"界面显示已开、实际被环境变量锁住"的假成功 |
| 值未变 | 不写盘，保持 `updatedAtMs` 的"最后一次真实变更"语义 |
| env 源的 `updatedAtMs` | 恒为 `null`——配置文件里的时间描述的是已被覆盖的另一个值 |

`Kernel` 对外暴露 `diagnostics()`（只读视图，未装配时返回默认关闭）、`isCaptureReasoningEnabled()`（采集侧高频调用，不分配对象）与 `setDiagnostics()`；`kernel.status` 附带 `diagnostics` 字段。

### 设计选择与不变量

- 排他创建锁将“取得目录所有权”集中在一次文件操作；释放以 nonce 判所有权。
- 原子目标替换保证恢复有正式文件名，不从临时文件猜状态版本。
- 配置读写分开：创建可展开默认值，存量必填缺失是错误，不是新默认值。
- 持久时间与单调 deadline 分开；调度器另外实现账本逻辑时间不倒退。
- 故障检查点可释放且只命中一次；真实崩溃由外部进程制造。

## 依赖关系

| 方向 | 模块 | 内容 |
|---|---|---|
| 使用 | Node 内建 fs/path/crypto/perf_hooks/os | 文件、哈希、时间、目录 |
| 类型协作 | [persona](persona.md) / [scheduler](scheduler.md) | 人格组装配置、调度策略的数据契约；policy 本身不调用模型 |
| 被使用 | [kernel](kernel.md) | 加载、落盘、锁、故障编排 |
| 被使用 | entity、memory、peer、persona、provider、scheduler、telemetry、world、control | 各自导入 errors/fsutil/state/gate 等基础设施文件 |

以上反向基础设施边不是业务模块回调装配根；文件级引用位置见各篇依赖表。

## 目前状态

基础设施已可供第 0 步运行；真实提供商配置/密钥文件尚未在此加载。配置合法段集合、部分故障阶段接线、断电目录同步的跨平台能力不作已完成承诺。

验证：`v9-kernel-lock.mjs`（27）、`v7v8-build-typecheck.mjs`（18）、`clock-concurrency.mjs`（39）、`lifecycle-layout.mjs`（92）、`p0-regression.mjs`（52）、`p1-regression.mjs`（44），均为套件总数。架构理由见 [`arch-final.md`](../arch-final.md) §1.2、§2.8、§4.6、§5。
