# world：世界事件测试入口

> 源码：[`src/world/index.ts`](../../src/world/index.ts) · 入口已实现；不是架构中的完整WorldProxy。

## 是什么

`WorldIngressStub`把测试payload交给实体external任务，或在非running时只记录原始事件，提供真实可调用的急停验证入口。

```text
test.world.inject → WorldIngressStub.receive
  ├─ running → sink(entityId,payload) → Actor → Scheduler
  └─ 非running → owner MemoryHandle.append(event halted)
```

**负责**：payload大小检查、接收时gate快照、测试来源标注、分支路由。

**不负责**：游戏会话/StateFrame、observe/peek缓存、stale判定、事件身份/回声归因（第3步[plugin](plugin.md)与WorldProxy）、高层决策（[entity](entity-runtime.md)）。

## 怎么设计的

```ts
receive(entityId: string, eventId: string, payload: unknown): Promise<WorldReceipt>
```

| 结构/字段 | 含义 |
|---|---|
| `WorldIngressDeps.gate` | 当前运行门 |
| `WorldIngressDeps.getHandle(entityId)` | 可信owner选择函数 |
| 构造sink | `(entityId,payload)=>Promise<string\|null>`，装配为Actor输入 |
| `WorldReceipt.eventId` | 调用方事件ID，RPC生成randomUUID |
| `disposition` | accepted或recorded-halted |
| `admissionAllowedAtReceive` | 接收时gate.running冻结值 |
| `requestId` | sink返回请求ID；非running为null |

流程：JSON.stringify(payload??null)后检查UTF-8≤65536字节 → 在await前冻结gate.running → running调用sink → 非running经专属句柄写event。

原始记录固定`sourceKind:'external-player'`、`sourceActorId:'test-world-stub'`、`sourceRef:{test:true,via:'test.world.inject'}`，非running的disposition=halted。不是来自已认证游戏玩家或SessionHandle。

JSON不可序列化会直接抛异常；显式大小超限为INVALID_PARAMS。实体不可用/DB失败来自注入的资源路径。当前receive不自行验证entityId，running的Kernel sink在找不到Actor时可返回null。

**事件ID边界**：receive传入的eventId在非running记录；running sink只传entityId/payload，Actor自行生成另一个封套eventId。因此当前回执eventId不保证等于正常turn/转录的sentEventIds。

### 设计选择与不变量

- 接收时冻结gate决定分支：halted事件不因异步append期间resume而重新交决策。
- payload在进入路径前有字节上限；test:true保留验证来源。
- 调度与动作继续经过最终门，running快照本身不是调用许可。

已实现不变量：非running分支不调用sink、不reserve、不占槽，requestId=null；没有resume回放队列。这里没有tick状态缓存，不应推断peek不发RPC/stale规则已实现。

## 依赖关系

| 方向 | 模块 | 内容 |
|---|---|---|
| 使用（运行） | kernel/errors | 超限错误 |
| 使用（类型/注入） | kernel Gate、[memory](memory.md) | 门与owner记录 |
| 被使用 | [kernel](kernel.md) | 构造入口与Actor sink |
| 被使用（控制协作） | [control](control-api.md) | test.world.inject |
| 调用协作 | [entity](entity-runtime.md)、[scheduler](scheduler.md) | external输入和模型许可 |

## 目前状态

测试注入与非running原始记录已实现。第3步才接真实游戏会话、状态缓存/订阅、observe大小边界、stale与generation；反射消费状态属第4步。

验证：`v11-halted-block.mjs`（50）、`v12-resume.mjs`（42）、`p1-regression.mjs`（44，external最新槽），均为套件总数。真实游戏输入归因与事件ID一致性尚未验证。设计依据：[`arch-final.md`](../arch-final.md) §2.4、§7.2、§十一第3步。
