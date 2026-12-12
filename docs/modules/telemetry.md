# telemetry：owner 转录与事件循环指标

> 源码：[`src/telemetry/index.ts`](../../src/telemetry/index.ts) · 已实现薄记录器。

## 是什么

`ExperimentRecorder`把本次启动的模型结果证据写到实体自己的transcripts目录，保留无正文的内存计数和事件循环延迟直方图。

```text
Kernel构造Recorder → EntityActor.commit → record(entityId,TranscriptRecord)
 → entities/<entityId>/transcripts/<bootId>.jsonl
ControlApi.kernel.metrics → recorder计数/延迟
```

**负责**：转录文件路径、JSONL追加、写失败报告、结果计数与事件循环延迟采样。

**不负责**：判定某结果是否允许提交（[entity](entity-runtime.md)）、持久额度（[quota-ledger](quota-ledger.md)）、全局调度统计（[scheduler](scheduler.md)）、请求耗时/模型延迟测量。

## 怎么设计的

### 存储与流程

`record(entityId,record)`以构造时dataDir/bootId算路径，递归建transcripts目录，`appendFile`写一行紧凑JSON加换行；失败抛TRANSCRIPT_WRITE_FAILED。它不做journal式fsync、摘要或恢复验证；路径参数与record.entityId一致性由可信调用方负责。

每次启动按bootId分文件，实体之间不合并；分文件**不限制总容量或单启动文件增长**。全局telemetry目录目前只创建，没有集中正文转录。

`countCall(resultCode)`增加globalCallCount与该码计数。当前由Actor在成功写转录后调用，所以表示已记录业务提交数，**不等于全部Gateway.invoke入口数**；失败/queued/迟到结果未必增加。实际网关计数取kernel.metrics.gateway.actualInvokeCount。

### 字段

| TranscriptRecord字段 | 类型/含义 |
|---|---|
| `schemaVersion` | `1` |
| `bootId,requestId,entityId` | string，启动/请求/owner |
| `taskType,providerId,modelId` | string，任务/模型路由 |
| `paramsSnapshot` | 只读对象，模型配置快照 |
| `configVersion,runEpoch,controlEpoch` | number，工作版本/代次 |
| `personaFingerprint` | string，人格内容哈希 |
| `systemConstraintsVersion,assemblyOrderVersion` | string，系统与排序版本 |
| `meter` | string，计量单位版本 |
| `sentEventIds` | string[]，本轮封套ID |
| `resultCode` | string，当前来自ScheduledResult |
| `usage` | unknown，调用方提供实耗/null |
| `prompt,rawResponse` | string或null，完整正文，只在owner目录 |
| `segments` | SegmentMeter[]，各段前后单位/截断/保留ID |
| `recordedAtMs` | number，墙钟时间 |

`GlobalMetricSnapshot={bootId,globalCallCount,resultCodeCounts,latency:{p50Ms,p99Ms},recordedAtMs}`是声明的数据接口；没有正文。ControlApi实际返回组合诊断，不是直接返回该接口。

### 接口与计量

| 接口 | 行为 |
|---|---|
| `ExperimentRecorder(dataDir,bootId)` | 开启monitorEventLoopDelay，resolution=10ms |
| `record(entityId,record):Promise<void>` | JSONL追加 |
| `countCall(resultCode):void` | 内存计数 |
| `latencyPercentiles()` | 直方图纳秒除1e6转ms，保留3位小数；非法值归0 |
| `flush():Promise<void>` | 仅disable直方图，**不是转录fsync或写队列排空** |
| `ExperimentRecorder.transcriptPath(dataDir,entityId,bootId)` | 静态路径计算 |
| `bootId,globalCallCount,resultCodeCounts` | 只读观测；resultCodeCounts返回对象快照 |
| `buildReasoningTraceStep(input)` | 构造一条有界推理轨迹步（见下节） |
| `boundTraceText(text,maxChars)` | 截断到 `maxChars` 个 code point（**含** `…[truncated]` 标记） |
| `summarizeToolArguments(input)` | 工具参数摘要（JSON 或原始串，同样截断） |

### 推理轨迹（`reasoningSteps`）

`captureReasoning` 诊断开关打开时，`TranscriptRecord` 可携带 `reasoningSteps`；关闭时该键**完全不出现**（JSON 里没有这个字段，磁盘格式与开关引入前一致）。

| 字段 | 含义 |
|---|---|
| `step` | 本回合内的步号 |
| `requestId` | 该步的模型请求 ID |
| `phase` | `step`（普通多步）/ `wrap-up`（D6 收束）/ `distill`（后台记忆提炼） |
| `providerId,modelId` | 该步的实际路由 |
| `reasoning` | 提供商原生思考过程（OpenAI `reasoning_content`/`reasoning`、Anthropic `thinking_delta`、内联 `<think>` 只读提取）；无则 `null` |
| `reasoningTruncated` | 超限截断时出现，`true` |
| `assistantText` | 该步显式正文（与 `reasoning` 分开存） |
| `assistantTextTruncated` | 同上 |
| `toolCalls[]` | `callId` / `name` / `argumentsSummary`（有界）/ 可选 `parseError` |
| `stopReason,usage,recordedAtMs` | 该步的结束原因、用量与写入时刻 |

上限：`REASONING_TRACE_MAX_CHARS=65536`、`ASSISTANT_TEXT_TRACE_MAX_CHARS=32768`、`TOOL_ARGS_TRACE_MAX_CHARS=16384`，均为**含截断标记**的严格上限。

单向只写语义：思考过程只进该实体自己的 `entities/<id>/transcripts/<bootId>.jsonl`；**绝不**进入 `LlmMessage[]`、prompt 组装、`ui_say`/`mc_say`、`memory.db`、`GlobalMetricSnapshot` 或日志。空响应判据不看它（`GATEWAY_EMPTY_RESPONSE` 仍是 `text` 与 `toolCalls` 双空即失败）。

### 设计选择与不变量

| 选择 | 理由 |
|---|---|
| owner目录转录 | 与实体记忆/删除边界一致，全局不聚合正文（架构§3.2） |
| bootId分文件 | 明确本次启动的证据归属 |
| 记录指纹/段预算/封套ID | 将模型输入的可复现变量保存在同条转录 |
| 写失败抛错 | Actor不会把转录失败当成证据已完整写入 |
| 推理轨迹仅开关开启时写入 | 思考过程体量大，默认关闭避免无条件放大磁盘与写入开销 |
| 截断标记计入上限 | 保证"单字段不超过声明上限"的契约成立，下游二次切分不会切掉标记 |

当前不变量：正常转录写在调用方owner目录；记录器全局指标无prompt/response/密钥；写失败不被record吞掉；延迟值是事件循环延迟，不是模型响应时间；`reasoningSteps` 不存在于开关关闭态。失败回合若采集到推理，会额外写一条 `resultCode` 为失败码的转录（不再随 `return` 丢弃）。

## 依赖关系

| 方向 | 模块 | 内容 |
|---|---|---|
| 使用（运行） | kernel/errors、Node fs/path/perf_hooks | 领域错误、JSONL、事件循环采样 |
| 使用（类型） | scheduler/prompt.ts | SegmentMeter；不存在运行时导入Scheduler |
| 被使用（装配） | [kernel](kernel.md) | 创建、停止flush |
| 被使用（注入） | [entity](entity-runtime.md) | 写正常结果转录、countCall |
| 被使用（控制协作） | [control](control-api.md) | kernel.metrics |

## 目前状态

JSONL记录、内存结果计数、事件循环p50/p99已实现。无轮转/清理、加密、索引/查询服务、聚合报表、持久全局指标。完整实体删除尚未实现，不能据目录布局宣称转录已随删除擦除。

当前调用点限制：Actor写taskType固定user；Scheduler先ok结算再Actor解析；**失败回合只有在采集到推理轨迹时才额外写一条失败转录**，其余失败/queued路径仍不保证有转录。因此"每个实际模型请求都有准确taskType/业务结果的转录"尚未兑现。

覆盖：`ownership-isolation.mjs`（60）、`v4-handle-isolation.mjs`（46）、`halt-late-result.mjs`（31）间接验证owner归属与迟到不正常提交；`reasoning-trace-capture.mjs`（W1，113 项断言）覆盖推理轨迹的采集、截断、归属隔离、失败态落盘与零回灌。无独立telemetry套件或容量/断电持久性测试。设计依据：[`arch-final.md`](../arch-final.md) §1.2、§3.2、§4.6。
