# wisp 模块技术参考

> 这套文档是工程资产参考：描述模块职责、结构/流程、接口/字段、不变量、依赖与当前实现状态，供功能实现和缺陷排查前建立上下文。不是入门教程，也不代替设计论证。

## 使用边界

- [`docs/architecture/microkernel-plugin-architecture.md`](../architecture/microkernel-plugin-architecture.md) 与 [`arch-final.md`](../arch-final.md) 是架构设计依据；[`src/`](../../src) 与 [`packages/`](../../packages) 是**当前行为的核对依据**。
- [`REQUIREMENTS.md`](../../REQUIREMENTS.md) 定义需求/实验目标；[`DEVELOPMENT.md`](../DEVELOPMENT.md) 定义运行环境；本目录不重复维护这些内容。
- 源码接口、模块结构或验证套件变更时，需同步更新所属正文与本索引。

## 结构与模块索引

| 模块/子域 | 文档 | 当前状态 | 负责 |
|---|---|---|---|
| kernel 装配/微内核宿主 | [kernel.md](kernel.md) | 已实现（Cordis 微内核） | 资源所有权、L0/L1 底盘装配、持久状态快照、启停与急停广播 |
| kernel 运行门/急停 | [halt-and-scheduling.md](halt-and-scheduling.md) | 已实现 | gate、持久 halt/resume、提交栅栏 |
| kernel 额度账本 | [quota-ledger.md](quota-ledger.md) | 已实现 | 帧式 reserve/settle、严格恢复 |
| kernel 基础设施 | [kernel-infrastructure.md](kernel-infrastructure.md) | 已实现 | policy / 锁 / 原子文件 / 错误 / 时钟 / 故障注入 |
| entity | [entity-runtime.md](entity-runtime.md) | 已实现（L1 统一循环委托） | 注册配置、轻量化 `EntityActor` 门面、`ActionArbiter` 测试出口 |
| plugin / loop / play | [plugin.md](plugin.md) | 已实现并装配 | `@wisp/plugin-api`、`@wisp/play-api`、`CordisHost`、`EntityLoopRunner`、内置插件、`@wisp/play`、`PluginLoaderV2` |
| scheduler | [scheduler.md](scheduler.md) | 已实现 | 模型许可、多维额度、前后台车道与低优提炼退让、预算计量 |
| memory | [memory.md](memory.md) | 已实现（Schema v2） | owner 句柄、FTS5/2-gram 三路召回、FIFO 上限、高光缓冲与异步提炼 |
| persona | [persona.md](persona.md) | 已实现 | 四初始文件、规范化/校验、六输入内容指纹 |
| control | [control-api.md](control-api.md) | 已实现 | CLI / 桌面端控制方法、WebSocket、Cordis `ctx.control` 扩展桥 |
| provider | [provider-gateway.md](provider-gateway.md) | 已实现（原生 Tool Calling） | `StubGateway` + `HttpGateway` + `LlmProtocolRegistry`（OpenAI / Anthropic SSE） |
| telemetry | [telemetry.md](telemetry.md) | 已实现 | owner JSONL 转录、内存计数/事件循环延迟 |
| peer | [peer.md](peer.md) | 已实现（V2 防环插件） | `PeerIngressStub` + `@wisp/plugin-peer-chat` 互聊工具与防环策略 |
| world | [world.md](world.md) | 入口已实现 | external 测试注入；真实游戏世界接入由 `@wisp/play` 与外部游戏插件承担 |
| reflex | [reflex.md](reflex.md) | 已退役 | 旧 `wisp-plugin/2` / `wisp-hsm/2` 反射层已移除，下沉至具体游戏插件内部 |
| main / kernel-entry | [process-entry.md](process-entry.md) | 已实现 | CLI fork、token/IPC、子进程入口、挂载 `@wisp/play` 与 `PluginLoaderV2` |

附：[peer/world 共同导航](peer-and-world.md)、[写作模板](_template.md)。

### 调用链定位

```text
main / Desktop → fork kernel-entry → Kernel → ControlApi ↔ ctx.control
                                       ├→ EntityManager → Persona / Memory owner 资源
                                       ├→ CordisHost（L0）→ 内置插件 + @wisp/play + PluginLoaderV2
                                       └→ EntityLoopRunner（L1 多步多循环）
user / peer / world / plugin → EntityActor / loop.trigger → EntityLoopRunner
                                                              ├→ GlobalScheduler → QuotaLedger → Gateway (OpenAI / Anthropic / Stub)
                                                              ├→ ToolRegistryService（6 阶段流水线 + 内核安全守卫）
                                                              └→ ResultCommitFence → MemoryHandle / ExperimentRecorder
```

## 文档维护约定

每篇必须回答四方面：**是什么、怎么设计的、依赖关系、目前状态**。接口名称与字段按源码核对，已退役模块明确标注退役状态并指向替代架构。

源码接口/数据格式改变时同步所属正文、状态/覆盖与本索引；[`.agent-workflow/modules/index.md`](../../.agent-workflow/modules/index.md) 作为 Agent 关键词入口，链接到同一套正文，不另维护业务事实副本。
