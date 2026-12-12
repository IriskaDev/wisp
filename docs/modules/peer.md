# peer：互聊测试收件入口

> 源码：[`src/peer/index.ts`](../../src/peer/index.ts) · 入口已实现；不是完整PeerBus。

## 是什么

`PeerIngressStub`接收测试构造的实体消息，把initial交给收件Actor，把terminal-reply或非running收件写入收件owner的原始events。

```text
test.peer.inject → receive → 接收时Gate快照
  ├─ 非running → recipient MemoryHandle.append(event halted)
  ├─ running terminal-reply → append(accepted-terminal)
  └─ running initial → 注入sink → recipient Actor → Scheduler
```

**负责**：phase/文本基础校验、接收时运行状态冻结、测试收件路由、终结收件零模型后继。

**不负责**：messageId生成（[control](control-api.md)）、根链/去重/主动发言/自动生成回复（未来PeerBus）、peer事实归类（[entity](entity-runtime.md)）、游戏回声归因（第3步[plugin](plugin.md)）。

## 怎么设计的

### 输入与回执

```ts
receive(input: {
  readonly senderId: string;
  readonly recipientId: string;
  readonly messageId: string;
  readonly phase: 'initial' | 'terminal-reply';
  readonly text: string;
}): Promise<PeerReceipt>
```

| 字段 | 当前检查/来源 |
|---|---|
| senderId / recipientId | 不得相等；RPC层仅检查非空string，不在Ingress查发件实体是否注册 |
| messageId | RPC每次randomUUID；Ingress不去重、不验证有效期 |
| phase | initial或terminal-reply |
| text | 必须string、≤1024 code points；当前允许空串 |

`PeerReceipt={messageId,phase,recipientId,disposition,admissionAllowedAtReceive}`。disposition取`accepted / terminal-recorded / recorded-halted`；没有requestId或生成的终结回复字段。

`PeerIngressDeps={gate,getHandle(entityId)}`；构造另注入`sink(recipientId,senderId,messageId,phase:'initial',text):Promise<void>`。正常initial只调用sink，若sink失败则receive抛错，不会伪造accepted回执。

### 原始记录与运行流程

在任何await之前冻结`admissionAllowedAtReceive=gate.running`。非running取收件方句柄，写：`kind:event,eventId:messageId,sourceKind:peer,sourceActorId:senderId,sourceRef:{phase,test:true},payload:{text},createdAtMs,disposition:halted`。

running terminal-reply相同，只将disposition改为accepted-terminal，然后返回terminal-recorded；该分支不调用sink/Scheduler。running initial由Actor生成/使用该messageId的封套并提交peer任务。若接收时running但sink前门已关闭，Actor/Scheduler仍可拒绝；冻结true不是持久调用许可。

接收时非running的原事件，即使写记忆期间resume，也仍标halted、不唤醒。取不到合法收件句柄、DB写失败会抛相应ENTITY_UNAVAILABLE/MEMORY错误。

### 设计选择与不变量

- phase把普通输入与终结收件分开；terminal-reply的实现路径只有append，无LLM调用。
- gate在接收时快照决定是否有资格交sink，异步持久化不重新把旧收件升为可运行。
- owner资源由可信getHandle选择，操作本身仍经专属MemoryHandle，不接受模型路由字段。
- test:true明确这不是已核准的真实游戏身份。

已实现不变量：terminal-reply零模型后继；非running收件不占LLM槽或reserve；文本上限按code points；不自发创建新的initial。**hopDepth/rootId/parentMessageId/TTL当前根本不在结构中**，架构的两跳/去重上界还不能由此完整证明。

## 依赖关系

| 方向 | 模块 | 内容 |
|---|---|---|
| 使用（运行） | kernel/errors | 参数领域错误 |
| 使用（类型/注入） | kernel Gate、[memory](memory.md) | 接收状态与收件owner能力 |
| 被使用（装配） | [kernel](kernel.md) | 构造入口并注入Actor sink |
| 被使用（控制协作） | [control](control-api.md) | test.peer.inject |
| 调用协作 | [entity](entity-runtime.md)、[scheduler](scheduler.md) | initial经Actor使用收件方人格/模型/上下文 |

## 目前状态

可调用测试入口与终结收件已实现；完整PeerBus尚未实现。去重/根链/期限及第1步V2a完整证明不能从第0步入口测试推定；本工程任务分期把完整互聊接入、setPeerRegistry、游戏回声归因放第3步，规划细节见 [`arch-final.md`](../arch-final.md) §6、§十一。

未实现：主动发起initial、自动terminal投递、messageId去重、root额度、parent关联、hopDepth≤1交叉检查、过期过滤。root模型字段不存在，不等于根链服务已可用。

验证：`v11-halted-block.mjs`（50，含peer initial/terminal阻断）、`v12-resume.mjs`（42，收件不回放）、`halt-late-result.mjs`（31）。计数是整套件，不是完整PeerBus测试。
