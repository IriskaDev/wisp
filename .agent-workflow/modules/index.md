# 业务模块索引

> Agent按关键词定位模块后，读取下列链接的技术参考。业务正文统一维护在[`docs/modules/`](../../docs/modules/README.md)，此处只保留索引，避免事实副本分叉。
> 每次新增/更新模块参考，必须同步本索引的职责、关键词和实现状态。

## 模块索引表

| 模块ID | 模块名称 | 职责概述 | 实现状态 | 关键词（≤8个） | 文件链接 |
|---|---|---|---|---|---|
| kernel | 内核装配与微内核宿主 | 装配资源、L0/L1 Cordis 底盘、注册表快照和生命周期 | 已实现（Cordis 微内核） | kernel,boot,state,lifecycle,cordis,shutdown | [kernel.md](../../docs/modules/kernel.md) |
| kernel-gate | 运行门与急停 | 持久halt/resume及提交栅栏 | 已实现 | gate,halt,resume,epoch,fence,cancel | [halt-and-scheduling.md](../../docs/modules/halt-and-scheduling.md) |
| kernel-quota | 持久额度账本 | 帧式reserve/settle与严格恢复 | 已实现 | quota,ledger,journal,reserve,settle,crash | [quota-ledger.md](../../docs/modules/quota-ledger.md) |
| kernel-infrastructure | 内核基础设施 | 策略、锁、文件、错误、时钟、故障、诊断开关配置 | 已实现 | policy,lock,fsync,json,error,clock,fault,diagnostics | [kernel-infrastructure.md](../../docs/modules/kernel-infrastructure.md) |
| entity | 实体运行时与Actor门面 | 配置/注册/轻量化Actor委托EntityLoopRunner与测试动作出口；回收站（移入/恢复/彻底物理删除）与 `.purging` 启动自愈 | 已实现（L1统一循环委托 + 回收站） | entity,actor,config,create,pause,delete,restore,purge,trash | [entity-runtime.md](../../docs/modules/entity-runtime.md) |
| scheduler | 模型调度与预算 | 多维许可、并发、等待槽、低优memory-distill退让、固定8段prompt预算 | 已实现 | scheduler,admission,concurrency,waiting,prompt,budget,distill | [scheduler.md](../../docs/modules/scheduler.md) |
| memory | owner记忆与分层提炼 | Schema v2、FTS5/2-gram三路召回、FIFO上限、高光缓冲与异步提炼（含防固化护栏） | 已实现（Schema v2） | memory,sqlite,fts5,recall,episode,profile,distiller,buffer | [memory.md](../../docs/modules/memory.md) |
| persona | 人格文件与指纹 | 四文件规范化/校验/内容版本 | 已实现 | persona,identity,conduct,speech,relationships,fingerprint,utf8 | [persona.md](../../docs/modules/persona.md) |
| control | 控制RPC | WebSocket鉴权、控制方法、ctx.control扩展桥与测试命令；含实体回收站 `entity.restore` / `entity.purge` | 已实现 | control,rpc,websocket,token,origin,capability,restore,purge | [control-api.md](../../docs/modules/control-api.md) |
| provider | 统一网关与协议注册表 | StubGateway/HttpGateway、LlmProtocolRegistry、OpenAI/Anthropic原生Tool Calling、原生思考过程（reasoning）采集；`provider.update` patch 白名单（含 protocol 变更计入 connectionChanged） | 已实现（原生Tool Calling） | provider,gateway,stub,http,anthropic,openai,tool-calling,sse,reasoning,protocol-update | [provider-gateway.md](../../docs/modules/provider-gateway.md) |
| telemetry | 转录与指标 | owner JSONL、事件循环延迟与推理轨迹（reasoningSteps） | 已实现 | telemetry,transcript,jsonl,metrics,latency,recorder,reasoning | [telemetry.md](../../docs/modules/telemetry.md) |
| peer | 互聊入口 | PeerIngressStub与@wisp/plugin-peer-chat防环策略 | 已实现（V2防环插件） | peer,initial,terminal,message,root,dedup | [peer.md](../../docs/modules/peer.md) |
| world | 世界事件入口 | external测试注入；真实世界接入由@wisp/play与游戏插件承担 | 入口已实现 | world,event,external,observation,stale,session | [world.md](../../docs/modules/world.md) |
| plugin | L0/L1微内核插件平台与@wisp/play | CordisHost、EntityLoopRunner、工具流水线、内置插件、@wisp/play（含状态槽/行动日志/目标议程/自主节律/Playbook）、PluginLoaderV2 | 已实现并装配 | plugin,cordis,loop,tools,prompts,play,goal,loader | [plugin.md](../../docs/modules/plugin.md) |
| reflex | 反射层（已退役） | 旧wisp-plugin/2反射契约与存储已移除，下沉至具体游戏插件内部 | 已退役 | reflex,retired,halt,worker | [reflex.md](../../docs/modules/reflex.md) |
| process-entry | CLI与内核子进程 | fork/token/IPC/交互启动退出 | 已实现（第0步，有差异） | main,entry,cli,fork,ipc,token,ready,environment | [process-entry.md](../../docs/modules/process-entry.md) |

状态描述的是**源码能力**，不是文档写完与否；占位也有可用边界参考。kernel的四篇是同一源码模块的分域，不是四个业务模块。

## 按需加载与维护

1. 先匹配关键词、选择本模块及相关协作模块；不要求一次读全部。
2. 正文区分运行导入、类型/注入协作、设计预留，依赖两侧都要核对。
3. 更新正文后同步本表与[`docs/modules/README.md`](../../docs/modules/README.md)；不在本目录另存同一业务正文。
4. 若删除旧模块正文，保留其索引行并说明新入口/移除状态；现有路径本次均保留。

写作结构见[`模块模板`](../../docs/modules/_template.md)；分析流程骨架见[`09-module-analysis.md`](../workflows/09-module-analysis.md)。本索引落地正文路径遵循当前文档整理任务的明确要求，不表示项目阶段一流程分析已完成。
