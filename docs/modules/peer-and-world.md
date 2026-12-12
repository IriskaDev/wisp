# peer / world：输入入口导航

> 本路径保留作为两个输入模块的共同导航；完整参考分别见 [peer.md](peer.md) 与 [world.md](world.md)，不在此复制接口字段。

## 是什么

两个测试入口将外部输入接到Actor/Scheduler。peer处理实体消息，world处理测试世界payload；二者不是完整PeerBus/WorldProxy。

**负责**：提供两条输入路径的定位与共同运行边界。

**不负责**：实际协议、字段与实现状态的第二份定义（分别由对应模块参考维护）。

## 怎么设计的

| 入口 | running | 非running | 定义 |
|---|---|---|---|
| PeerIngressStub initial | 收件Actor的peer任务 | 原始收件记为halted | [peer参考](peer.md) |
| PeerIngressStub terminal-reply | 仅accepted-terminal记录 | 原始收件记为halted | 同上；零模型后继 |
| WorldIngressStub | Actor的external任务 | 原始事件记为halted | [world参考](world.md) |

共同性质：在await前冻结接收时gate.running；接收时关闭的输入不因resume被重放；测试来源明确test:true。最终模型/动作许可仍在 [scheduler](scheduler.md) / [entity的Arbiter](entity-runtime.md)。

## 依赖关系

两入口由 [kernel](kernel.md) 装配、[control](control-api.md) 的test命令调用，通过注入的 [memory](memory.md) 句柄/Actor sink使用资源。运行导入与类型协作的细分见各自文档。

## 目前状态

最小入口已实现；完整互聊/游戏接入未实现，主要接入任务属第3步。`v11-halted-block.mjs`（50）和`v12-resume.mjs`（42）覆盖阻断，不代表完整互聊去重/根链或真实游戏状态验证完成。
