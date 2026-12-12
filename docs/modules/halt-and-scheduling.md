# kernel：急停、运行门与提交栅栏

> 源码：[`gate.ts`](../../src/kernel/gate.ts)、[`kernel.ts`](../../src/kernel/kernel.ts) · 急停与恢复已实现。
> 旧路径保留；调度器的完整参考已独立为 [scheduler.md](scheduler.md)。

## 是什么

`Gate` 表达当前是否允许新工作；`Kernel.halt/resume` 将急停状态落盘；`ResultCommitFence` 计数已进入的结果提交，用于急停等待旧提交排空。

```text
control.kernel.halt → 同步关 Gate → drain Fence
 → 持久写 halted + 全实体 epoch → 发布状态 → 取消请求/释放控制

新输入 → Gate（入口检查）→ Scheduler（LLM 最终检查）
                             ActionArbiter（动作最终检查）
```

**负责**：急停状态跨重启保留、过渡态阻断、急停与提交的顺序关系。

**不负责**：额度与等待队列（[scheduler](scheduler.md)）、动作能力/抢占（[entity](entity-runtime.md)）、世界连接/安全底线（未来 [plugin](plugin.md)）。

## 怎么设计的

### 状态与接口

`GatePhase = starting | running | halting | halted | resuming | stopping | faulted`。构造为 starting；仅 running 放行。Kernel 另有未启动的 idle 阶段。

| phase | `assertAdmitting(where)` |
|---|---|
| `running` | 返回 void |
| `halting / halted / resuming` | 抛 `KERNEL_HALTED` |
| `starting` | 抛 `KERNEL_NOT_READY` |
| `stopping` | 抛 `KERNEL_STOPPING` |
| `faulted` | 抛 `KERNEL_FAULTED`，附 faultReason |

| 接口 | 语义 |
|---|---|
| `phase` / `running` / `faultReason` | 只读当前门状态 |
| `setPhase(phase)` | 内部编排设置阶段并通知 |
| `fault(reason)` | 保存原因，转 faulted 并通知 |
| `onPhaseChange(listener)` | 订阅，返回取消函数 |
| `ResultCommitFence.inFlight` | 当前提交临界区计数 |
| `enter():Promise<void>` / `exit():void` | 增减计数；enter **不排队、不互斥** |
| `run<T>(body):Promise<T>` | enter / try-finally exit 包装 |
| `drain():Promise<void>` | 等已有计数降到零 |

`Gate` 本身没有 halt/resume/subscribe 方法；持久转换在 `Kernel`。

### halt

1. running 时同步转 halting，关闭新入口。
2. `fence.drain()` 等已经进入的提交完成；随后取内核状态串行锁。
3. 若持久 `halted=true`，返回 `alreadyHalted:true`，不重复增加 revision 或 epoch，并清等待槽。
4. 构造一次完整快照：`halted=true`、`haltReason=reason`、`haltGeneration+1`、`revision+1`，所有注册实体（含 paused/deleting）两种 epoch 各 +1。
5. 原子写 `kernel/state.json`；成功后才发布内存状态、转 halted、清空 waiting/latest、cancelAll，经 Arbiter 记录 cancel/release。
6. 返回 `{halted,alreadyHalted,affectedIds,entities:[{entityId,before,after}],haltGeneration,revision}`。

写失败报 `STATE_WRITE_FAILED` 并进入 faulted。`reason` 可为 null，最多 256 code points。并发 halt 经状态锁串行，重复 halt 不再增加代次。

### resume

只有显式控制调用恢复；running 时返回 `{halted:false,revision,alreadyRunning:true}`。先检查 gate 非 faulted、ledger 健康、worker 健康，再转 resuming 并经状态锁写 `halted=false/haltReason=null/revision+1`。发布成功后转 running。

resume 不减 `haltGeneration/runEpoch/controlEpoch`，不重放 halted 收件，也不偿还已预留额度。状态写失败保持 faulted。未健康依赖分别报 `STATE_WRITE_FAILED`、`LEDGER_CORRUPT`、`MEMORY_WORKER_UNAVAILABLE`。

### 阻断与提交

| 来源 | 非 running 的当前行为 |
|---|---|
| 用户对话 | ControlApi 与 Actor 拒绝；不占等待、不 reserve、不调用 |
| 新 LLM 任务 | Scheduler 拒绝；idle 在 running 也报 TASK_DISABLED |
| world / peer 测试入口 | 冻结接收时 running 值，非 running 只尝试写原始记录为 halted |
| terminal-reply | 即使 running 也只记录，不调用模型 |
| 动作 | Arbiter 拒绝，返回 `{accepted:false,code,message}` |
| 只读控制、创建/状态管理 | 不由 Gate 一律关闭；各命令仍遵循自己的实体/参数校验 |

Actor 成功结果的记忆、转录和动作在 fence.run 内处理。旧结果可留下 `stale-drop` 原始事件证据，不进入正常 turns/转录或执行动作；故障取证写失败被忽略以保留原错误。

### 设计选择与不变量

| 选择 | 理由 |
|---|---|
| 持久 halted 与 epoch 同时存在 | halted 阻止新任务；epoch 区分先前工作，两种作用不同 |
| halting/resuming 同样关门 | 持久转换的过渡阶段没有新许可 |
| LLM/动作各有最终门 | 两条执行链分别集中控制，而非仅靠控制 API 检查 |
| fence 是排空计数器 | 急停等待已开始提交；与管理锁分别承担完成屏障和串行写状态 |

已实现不变量：Gate.running 只对应 running；持久 halt 写成功后才取消/返回成功；每次非幂等 halt 全注册实体两种 epoch 各 +1；resume 不复位代次；halted 收件不在 resume 时重新派发。普通 stop 不是 halt，详见 [kernel](kernel.md)。

## 依赖关系

| 方向 | 模块 | 关联 |
|---|---|---|
| 使用 | kernel/errors、state、fsutil | 领域错误、快照、原子写 |
| 使用（编排） | scheduler、entity、memory | cancelAll、释放控制、恢复健康检查 |
| 被使用 | kernel | 状态转换与阶段投影 |
| 被使用（注入接口） | entity、scheduler、peer、world、control | 门判断、提交 fence；不必各自运行时导入 gate 类 |

## 目前状态

急停、恢复、跨重启代次及最终入口已实现。尚无真实游戏连接、反射或插件 cancel；文中的 cancel/release 当前是 `TestActionSink` 计数，不代表真实寻路已解除。

`fence.drain()` 不关闭入口，调用方必须自行编排关闭；当前 EntityManager 的 pause/delete 先 drain 再取消，与设计“先关闭 owner 新入口再 drain”仍有差异，见 [entity](entity-runtime.md)。

验证：`v2-halt-epoch.mjs`（35）、`v3-halt-restart.mjs`（27）、`v11-halted-block.mjs`（50）、`v12-resume.mjs`（42）、`halt-late-result.mjs`（31）、`p1-regression.mjs`（44）。架构依据：[`arch-final.md`](../arch-final.md) §5.7、§7.4；这些测试名是第 0 步测试编号，不等同于需求 V2/V3 实验完成。
