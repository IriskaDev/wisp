# kernel：额度账本（QuotaLedger）

> 源码：[`src/kernel/quota-ledger.ts`](../../src/kernel/quota-ledger.ts) · 已实现。

## 是什么

`QuotaLedger` 是追加式额度事实存储：记录模型请求的预留与结算，启动时恢复历史，供调度器重新计算窗口用量。

```text
Scheduler → appendReserve/fsync → Gateway.invoke → appendSettle/fsync
                    ↓                                  ↓
               kernel/quota.journal → 重启恢复 → 内存索引
```

**负责**：帧编码、可靠追加、严格恢复、损坏识别、reserve/settle索引与健康状态。

**不负责**：窗口/并发判定（[scheduler](scheduler.md)）、策略默认值（[基础设施](kernel-infrastructure.md)）、网络调用（[provider](provider-gateway.md)）、账本轮转。

## 怎么设计的

### 物理格式

文件头 7 字节：ASCII `WISPQL1\n`。每帧：

```text
uint32BE(payload UTF-8字节数)     4字节
payload                         紧凑JSON，1–16384字节
sha256(payload原字节)           32字节二进制摘要
```

不是 JSONL，不把十六进制摘要写入帧。校验摘要后才解析 JSON。

### 写入与恢复

写入：分配下一 seq → 编码整帧 → 从 `#writeOffset` 循环写剩余字节 → `FileHandle.sync()` → 更新写偏移及内存索引。使用 `r+` 与显式偏移写入，并非依赖文件句柄的 append 模式。短写/写失败后实例 poisoned，不再追加。

恢复：读取整个文件 → 校验头 → 逐帧校验长度、摘要、严格JSON、字段与seq → 构造索引。每扫描512帧让出事件循环，但仍一次性读整份文件。

| EOF/损坏情况 | 处理 |
|---|---|
| EOF恰在完整帧后 | 接受完整前缀，写偏移为文件长度 |
| 尾部长度/payload/摘要物理不完整 | 截断至 lastGoodOffset 并 sync；只丢残尾 |
| 文件头不完整/不符 | LEDGER_CORRUPT |
| 长度0/超过16KiB、完整摘要不符、JSON/schema不合法 | LEDGER_CORRUPT |
| seq不是上一条+1、重复reserve、settle引用不存在/已结算reserve | LEDGER_CORRUPT |

开放写入前自检磁盘文件长度等于写偏移。已初始化内核的 journal 缺失由 Kernel/QuotaLedger 拒绝，不重建空账本。

### 字段

| `ReserveRecord` 字段 | 类型 | 含义 |
|---|---|---|
| `schemaVersion` / `kind` | `1` / `reserve` | 格式与记录种类 |
| `seq` | 正安全整数 | 全journal连续序号 |
| `requestId` / `entityId` | string | 请求与额度归属 |
| `providerId` / `modelId` | string | 网关与模型 |
| `taskType` | `user / external / peer / idle / connectivity-test / retry` | 任务类型；idle当前不开放 |
| `rootId` | string \| null | 根链关联，当前Actor传null |
| `chargeAtMs` / `recordAtMs` | 非负安全整数 | 计费归属时间/写入时间 |
| `calls` | `1` | 此次消耗调用次数 |
| `reservedInputTokens` / `reservedOutputTokens` | 非负安全整数 | 预测用量；单位看meter |
| `meter` | string | 计量版本 |
| `configVersion` | 正安全整数 | 冻结配置版本 |
| `personaFingerprint` | string | 冻结人格指纹 |

| `SettleRecord` 字段 | 类型 | 含义 |
|---|---|---|
| `schemaVersion` / `kind` | `1` / `settle` | 格式与记录种类 |
| `seq` | 正安全整数 | 全journal序号 |
| `requestId` | string | 指向已存在且未结算reserve |
| `recordAtMs` | 非负安全整数 | 结算时间 |
| `resultCode` | `ok / ignore / format_failure / cancelled / timeout / provider_error / not_dispatched` | 声明的终态枚举；实际调度解析边界见[scheduler](scheduler.md) |
| `usage` | `Usage \| null` | 实耗未知时null |

`Usage={inputTokens:number,outputTokens:number,meter:string}`。有效usage要求两个非负安全整数单位数和string类型meter（不检查已知计量版本集合）；不是只有两个数值字段。`ReserveInput` 是 ReserveRecord 去除自动分配的 schemaVersion/seq/kind/calls。

`LedgerSnapshot`：`lastSeq`、全部 `reserves`、`settles:ReadonlyMap<requestId,SettleRecord>`、`lastObservedRecordAtMs`、`truncatedTailBytes`。

### 接口

| 接口 | 行为 |
|---|---|
| `QuotaLedger.open(path,{createIfMissing}):Promise<QuotaLedger>` | 严格恢复；只有调用方授权首次创建才创建文件 |
| `appendReserve(input:ReserveInput):Promise<ReserveRecord>` | 完整预留落盘后返回 |
| `appendSettle(requestId,resultCode,usage,recordAtMs):Promise<SettleRecord>` | 位置参数，不是单个 input 对象 |
| `snapshot():LedgerSnapshot` | 返回内存索引观测 |
| `reserveOf(requestId)` / `settleOf(requestId)` | 查记录，可能undefined |
| `isSettled(requestId)` / `unsettledCount()` | 结算状态/未结算数量 |
| `path` / `lastSeq` / `lastObservedRecordAtMs` / `unhealthy` | 只读观测 |
| `close():Promise<void>` | 关闭写端 |
| `setFaultHooks(hooks)` | 注入 beforeAppend/shortWrite/afterShortWrite；测试同一实际writer |
| `isValidUsage(value)` | 用量运行时校验 |

错误码：恢复/引用非法为 LEDGER_CORRUPT；写失败为 STATE_WRITE_FAILED。写错后即使当前帧未成功提交，实例也不在坏尾后继续追加。

### 设计选择与不变量

| 选择 | 理由 |
|---|---|
| 追加帧与逐帧校验 | 保留有效前缀，区分物理不完整与完整但损坏 |
| reserve落盘后才调用 | 崩溃恢复能重建已消耗额度；请求成败不改变调用次数 |
| 未结算沿用预留 | 没有提供商确认的用量时保守计量 |
| seq连续与一对一引用 | 记录链可验证，不从异常帧猜补缺失事实 |

已实现的恢复/消费约束：提交点为完整帧sync成功；有效前缀不截断；恢复只接受seq从1连续、每request至多一次reserve/settle的记录链；settle不改calls；未结算预留仍计已用；poisoned实例不再追加。

当前append方法没有自身的写入互斥锁或完整schema前置校验；调用方须协调写入，不能由恢复校验推断任意并行append都安全。Scheduler串行admission覆盖reserve，结算路径与reserve/其他结算之间没有统一账本写锁；并行追加的完整正确性未独立核准。

## 依赖关系

| 方向 | 模块 | 内容 |
|---|---|---|
| 使用 | kernel/errors、fsutil、jsonstrict、clock | 错误/数值校验、严格JSON、批次让出事件循环 |
| 被使用 | [kernel](kernel.md) | 启动恢复、健康检查、关闭、故障钩子 |
| 被使用 | [scheduler](scheduler.md) | reserve/settle、窗口快照、usage检查 |
| 被使用（类型） | [provider](provider-gateway.md)、[control](control-api.md) | Usage / TaskType 契约，不因此运行时加载账本写端 |

## 目前状态

追加、恢复、物理尾截断、损坏拒绝与崩溃额度保持已实现；无轮转、压缩或自动修复损坏文件。历史越长，恢复文件读取与索引内存随之增长，没有无界运行承载承诺。

验证：`v1-quota-crash.mjs`（62，三处真实强杀）、`p0-regression.mjs`（52，重启写偏移/journal缺失）、`scheduler-dims.mjs`（29）、`clock-concurrency.mjs`（39）。`format_failure/ignore`枚举存在不等于当前Actor解析结果已回写账本。

设计依据：[`arch-final.md`](../arch-final.md) §5.5–5.6；验证口径见[索引](README.md)。
