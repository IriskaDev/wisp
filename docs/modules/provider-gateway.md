# provider：统一网关、原生 Tool Calling 与协议注册表

> 源码：[`index.ts`](../../src/provider/index.ts)、[`http-gateway.ts`](../../src/provider/http-gateway.ts)、[`protocol-registry.ts`](../../src/provider/protocol-registry.ts)、[`anthropic-protocol.ts`](../../src/provider/anthropic-protocol.ts)

## 是什么

provider 模块提供统一的 LLM 调用网关契约、可扩展的协议适配器注册表（`LlmProtocolRegistry`）、真实流式 HTTP/SSE 网关（`HttpGateway`）以及确定性测试替身（`StubGateway`）。所有模型调用统一支持原生 Tool Calling，旧的 `decision.ts`（`parseDecision` 四字段 JSON 输出解析器）已彻底退役移除。

```text
Kernel → LlmProtocolRegistry（内置 openai-compatible / anthropic-messages；支持 ctx.llm.registerProtocol 扩展）
      → GatewayRegistry（StubGateway + 可选动态 HttpGateway）
GlobalScheduler → resolve(providerId) → invoke(GatewayRequest) → GatewayResult { text, toolCalls, stopReason, usage }
```

**负责**：Gateway 请求/响应与 `LlmMessage` / `ToolSchema` / `ToolCall` 类型契约、OpenAI/Anthropic 流式 SSE 与原生 Tool Calling 编解码、429/5xx 退避重试与字节上限保护、确定性多模式替身与脚本化工具调用。

**不负责**：额度记账与并发排队（[scheduler](scheduler.md) / [quota-ledger](quota-ledger.md)）、多步循环与工具执行（[plugin](plugin.md) / `src/loop/`）、提供商增删改查与密钥存储（`src/provider-config/` / `src/secrets/`）。

## 怎么设计的

### 统一网关契约与原生 Tool Calling

| 类型 / 字段 | 说明 |
|---|---|
| `LlmMessage` | 联合类型：`system`、`user`、`assistant`（含可选 `toolCalls?: ToolCall[]`）、`tool`（含 `toolCallId`、`name`、`content`、`isError?`） |
| `ToolSchema` | `{ name, description, parameters: JsonSchema }` |
| `ToolCall` | `{ callId, name, arguments: Json, parseError?, rawArguments? }`；参数 JSON 畸形时不崩溃，保留 `parseError` 与 `rawArguments` 交工具流水线回传 `isError` 供模型自纠 |
| `GatewayRequest` | `{ requestId, providerId, modelId, messages, tools?, toolChoice?, maxOutputTokens: number \| null, deadlineAt, signal }`；`deadlineAt` 统一为墙钟 UTC epoch 毫秒 |
| `GatewayResult` | `{ rawText, text, toolCalls, stopReason, usage }`；`stopReason` 归一化为 `'end_turn' \| 'tool_use' \| 'max_tokens' \| 'stop' \| 'unknown'`；`rawText` 与 `text` 等值以兼容既有消费方 |

### 协议适配器注册表（`LlmProtocolRegistry`）

`LlmProtocolAdapter` 将协议序列化与流式解析从 `HttpGateway` 解耦，接口为 `{ id, buildRequest, parseStream }`：

- **`openai-compatible`**（`protocol-registry.ts`）：
  - 端点：`deriveChatCompletionsUrl(baseUrl)` 直接拼接 `/chat/completions`（不擅自补 `/v1`）；
  - 强制 `stream: true` + `stream_options: { include_usage: true }`，仅在 `tools` 非空时发送 `tools` 与 `tool_choice`；
  - SSE 按 `choices[0].delta.tool_calls[k].index` 增量拼接多路并行 `tool_calls` 的 `id` / `function.name` / `function.arguments`，跳过单个损坏块；
  - `usage` 仅在收到有效数值时产出 `meter: 'server-reported'`，否则返回 `null`。
- **`anthropic-messages`**（`anthropic-protocol.ts`）：
  - 端点：`deriveMessagesUrl(baseUrl)`（`/v1/messages`），请求头携带 `x-api-key` 与 `anthropic-version`；
  - 自动将 `system` 消息提取至顶层 `system` 字段，工具参数使用 `input_schema`，连续 `tool` 结果自动合并为符合 Anthropic 协议的 `user` content blocks（含 `is_error`）；
  - SSE 增量解析 `content_block_start` / `content_block_delta`（`text_delta` & `input_json_delta`）/ `message_delta` 与流内 `event: error`。
- **插件扩展**：`LlmProtocolRegistry.register(adapter)` 采用栈式覆盖并返回幂等 disposer，经由 `CordisHost` 的 `ctx.llm.registerProtocol(...)` 暴露给 Cordis 插件，插件卸载时自动恢复原协议适配器。

### 真实流式网关（`HttpGateway`）

- 以 `DYNAMIC_PROVIDER_ID` 注册到 `GatewayRegistry` 动态槽位，单实例按 `request.providerId` 经 `ProviderService.store.find()` 与 `ProviderService.secrets.resolve()` 实时解析端点与密钥（不触碰投影视图，密钥不出内核）。
- **容错与上限**：单次响应上限 8 MiB、单事件上限 1 MiB；429 / 5xx / 瞬态网络错误最多指数退避重试 2 次（500ms 起步）；4xx（非 429）不重试；`AbortError` 原样上抛。
- **空响应判定**：允许纯 `toolCalls` 无正文响应；仅当 `text.trim() === '' && toolCalls.length === 0` 时报错（`GATEWAY_EMPTY_RESPONSE`）。**推理片段不参与该判定**——推理模型把 `max_tokens` 花光时正文为空，仍必须判失败。

### 原生思考过程（`reasoning`，单向只写观测）

`GatewayResult` / `ProtocolParsedResult` 可选携带 `reasoning`（**无内容时整个字段省略**，不写成 `undefined`）。采集来源：

| 协议 | 来源 |
|---|---|
| `openai-compatible` | `delta.reasoning_content`（优先）/ `delta.reasoning`（兼容代理）/ 内联 `<think>…</think>` 只读提取（仅在前两者都没出现时兜底，标签大小写不敏感；**绝不剥离或改写 `text`**） |
| `anthropic-messages` | `content_block_start(type:'thinking')` 初值 + `thinking_delta` 累加；`redacted_thinking` 记标记 `[redacted_thinking]`；`signature_delta` 不计入任何人类可读文本 |

带 `errorMessage` 的流内错误也会带上已采集的 `reasoning`：网关把它以有界片段（8 KiB）挂在 `GatewayTemporaryError.capturedReasoning` 上，供上层在失败转录里留存"它想了什么"。

`StubScriptItem` 同样支持可选 `reasoning`（供 `captureReasoning` 闭环测试使用），且不参与空响应判定。

### 受控替身（`StubGateway`）

支持同一实例运行期切换四种模式（在每次 `invoke` 入口冻结配置，不重建 Scheduler、不清账本）：

| mode | 原生 Tool Calling 模式行为（`request.tools !== undefined`） | 非工具调用模式行为（如后台提炼） |
|---|---|---|
| `respond` | `ui_say` 可见且无 `stay_silent`（或启用工具调用默认分支）时返回 `ui_say` 工具调用；若 `emitTestAction: true` 且 `test_noop` 同样可见，则先带 `continueTurn: true` 调 `ui_say` 再调 `test_noop`；否则按兜底文本返回 | 兼容返回最小 JSON |
| `ignore` | 若 `stay_silent` 在 `request.tools` 中则发出 `stay_silent` 工具调用；否则返回空文本（在 `ui-user` 触发 `USER_RESPONSE_REQUIRED`） | 返回空/沉默响应 |
| `malformed` | 返回带 `parseError` 且 `name === ''` 的损坏工具调用帧（触发 `FORMAT_FAILURE`） | 返回截断 JSON |
| `scripted` | 按队列逐条弹出：支持纯字符串、结构化 `StubScriptItem`（`{ text?, toolCalls?, stopReason?, usage?, reasoning? }`）或 JSON 对象；脚本耗尽时返回空文本（合法沉默） | 同左 |

`StubGateway` 记录完整 `requests` 快照（含 `messages` / `tools` / `toolChoice`），并提供 `armBarrier()`、`armTemporaryFailure()`、`setEntryHook()` 供故障注入与并发验证使用。

### 提供商配置的更新契约（`provider.update`）

`ProviderService.update()` 的可写 patch 字段：`displayName` / `baseUrl` / `modelsPath` / `protocol` / `preset`，其余一律 `INVALID_PARAMS` + `UNKNOWN_FIELD`。

`protocol` 的语义需要特别注意它与**创建**路径不同：

| 路径 | 传入 `null` / 省略 | 理由 |
|---|---|---|
| `provider.create` | 视作「未传」，由预设或默认推导成 `openai-compatible` | 创建时还没有「用户正在用的协议」可言 |
| `provider.update` | 省略 = 保持当前值；**`null` / `''` / 其它非法值一律拒绝**（`INVALID_PARAMS` + `reason: 'UNKNOWN_PROTOCOL'`）| 静默兜底会悄悄换掉用户正在用的协议族 —— 请求格式、鉴权头、SSE 事件名全都不同 |

协议变更被计入 **`connectionChanged`**，与改 `baseUrl` / `modelsPath` / 换密钥同级，因此会：

1. `cancelProbeFor(providerId, 'connection-changed')` —— 终止在途模型探测，避免旧端点继续收到本该发给新端点的 `Authorization`；
2. `modelsCache` 置 `null`（内存与 `providers.json` 同时失效，`modelsFreshness` 变 `empty`）；
3. `connectionRevision` 递增，使此前基于旧连接构造的异步结果可被识别为过期；
4. `version` +1 并 `store.commit` 落盘。

只改 `displayName` / `preset` 不动连接，因此不递增 `connectionRevision`、不清缓存。

`HttpGateway.invoke` 每次调用实时读 `store.find(providerId)` 再按 `record.protocol` 查适配器，**不存在「换协议后仍用旧协议缓存字段」的问题**；但已在飞行中的请求不会被协议变更中断（见 §目前状态 的残留风险）。

## 依赖关系

| 方向 | 模块 | 关联 |
|---|---|---|
| 使用 | [quota-ledger](quota-ledger.md)、`provider-config` | `Usage` 类型；`HttpGateway` 经 `ProviderService` 解析提供商与密钥 |
| 被使用 | [kernel](kernel.md)、[scheduler](scheduler.md)、[control](control-api.md)、`core-plugin` | `GatewayRegistry`、`LlmProtocolRegistry`、`StubGateway` / `HttpGateway` 装配与调度 |

## 目前状态

- `GatewayRegistry`、`StubGateway`、`HttpGateway`、`LlmProtocolRegistry` 及 OpenAI / Anthropic 双协议原生 Tool Calling 流式支持均已完整实现并装配。
- 主要验证套件：`stub-modes.mjs`（S1）、`provider-http-gateway.mjs`（P1b）、`provider-anthropic-protocol.mjs`（P1c）、`provider-tool-calling-openai.mjs`（MK1）、`provider-tool-calling-anthropic.mjs`（MK2）、`provider-config-crud.mjs` / `provider-config-probe.mjs` / `provider-config-lifecycle.mjs`（2026-12-04 由原 `provider-config.mjs` 拆分而来；provider.update 的 protocol 变更与拒绝在 lifecycle 侧）、`provider-config-cross-process.mjs`（跨进程控制面契约）。
- **残留风险（已知、未修）**：`scheduler` 派发前的 `validateStamp()` 只校实体存活与急停，不校 `connectionRevision`。因此若在一条已发出、尚未完成的对话请求上切换协议，该请求会按构造时的旧协议跑完并可能成功返回。改动前 `protocol` 不可改，这条路径不可达；本变更使其变为可达。彻底修法需要对对话通道复用探测通道同款 abort 语义（在 `HttpGateway.invoke` 入口或重试前按 `connectionRevision` 复核），属调度层改造，另行立项。
  - **完整记录见** [`issues/KI-0001-provider-protocol-switch-inflight.md`](../../issues/KI-0001-provider-protocol-switch-inflight.md)：含四段代码实证、与探测通道（`fetchModels` 已正确复核 `connectionRevision`）的对照，以及 A/B/C 三个候选修法与取舍。
