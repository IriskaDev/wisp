# memory：owner 绑定的 SQLite 多级索引与本地 ONNX 混合记忆（Schema v5）

> 源码：[`index.ts`](../../src/memory/index.ts)（主线程管理/句柄/异步向量调度）、[`worker.ts`](../../src/memory/worker.ts)（SQLite Schema v5 + FTS5/2-gram + 本地向量 RRF 融合 + L0/L1/L2 多级索引与归档摘要）、[`embedder.ts`](../../src/memory/embedder.ts)（纯 TS BERT WordPiece 分词 + `onnxruntime-node` 本地 `bge-small-zh-v1.5` 向量引擎）、[`tokenizer.ts`](../../src/memory/tokenizer.ts)（确定性中英文分词）、[`session-buffer.ts`](../../src/memory/session-buffer.ts)（游玩高光缓冲）、[`distiller.ts`](../../src/memory/distiller.ts)（离场/分段异步提炼） · 纯 `node:sqlite` + 内置 FTS5 + 本地 ONNX 向量（零独立向量库进程，离线可平滑降级）。

## 是什么

每个实体一个memory.db、一个独立数据库连接和专属MessagePort；一个复用worker执行全部SQLite操作。Actor持有owner已绑定的MemoryHandle，不用entityId选择数据库。

```text
Kernel → MemoryStore（一个worker）→ MemoryProvisioner.openHandle(ownerId)
 → 专属MessageChannel → MemoryHandle → {requestId,method,args}
 → worker接收端port闭包 → 此owner的数据库/预编译语句
```

**负责**：SQLite Schema v2 存储与 v1→v2 事务迁移、FTS5 探针与无 FTS5 降级、三表容量上限 FIFO 淘汰、worker 生命周期、owner 句柄签发/撤销、事件/对话/事实/高光回忆/动态画像读写与三路召回、游玩高光缓冲与异步提炼管线。

**不负责**：提示词八段渲染与裁剪（[scheduler](scheduler.md)）、人格四文件（[persona](persona.md)）、存档侧世界功能笔记落盘（`play/world-notes.ts`，物理隔离于 `memory.db`）、完整物理删除流程（EntityManager）。

## 怎么设计的

### 资源与消息边界

| 组件 | 持有资源/权限 |
|---|---|
| `MemoryStore` | Worker、管理消息；openOwner/inspectOwner/closeOwner |
| `MemoryProvisioner` | dataDir与Store；计算ownerDbPath、打开句柄 |
| `OwnerPort`（未导出） | 绑定owner、MessagePort、pending RPC；实际封装消息 |
| `MemoryHandle` | 私有OwnerPort与ownerBadge；无owner/path参数的业务方法 |
| worker `OwnerConnection` | 本owner DB/语句/port/路径闭包 |

管理消息可以有`ownerId/dbPath`，但只在可信装配边界；业务操作消息是`{requestId,method,args}`，没有owner路由键。wrapper检查参数个数和字段白名单，worker再次拒绝ownerId/entityId/path/dbPath/namespace及未知键。

`MemoryHandle`构造函数是TypeScript private，类本身导出；静态`issueFor(port)`由Provisioner使用。它不是OS沙箱或对同进程恶意代码的安全隔离；真正运行路由由未导出的OwnerPort与worker闭包决定。

### worker 启动与数据库

1. 动态 import `node:sqlite`，在真实 worker 路径创建临时探针 DB，验证常规读写并显式探测 FTS5 可用性（`WISP_MEMORY_DISABLE_FTS5=1` 可强制走降级路径），成功后报告 ready。
2. Store 接 ready 后向管理端发送 `openOwner` 并转移 port2；句柄持有 port1 封装；重复打开同一 `ownerId` 前会先显式关闭旧连接；`OwnerPort` 在回包与 `#revokeAll` 时清理 pending 定时器。
3. 每 owner 打开 `entities/<id>/memory.db`，设置 WAL、`synchronous=FULL`、`foreign_keys=ON`、`busy_timeout=5000`。
4. 全新空库在事务内建 Schema v2 全部表及 `memory_fts`（`user_version=2`）；存量 v1 库（兼容纯 v1 与含 `turns.turn_kind` 的 A1 库）在核对 `owner_meta` 归属后原地事务迁移至 v2 并自动回填 `memory_fts`；`user_version > 2` 或非空 `user_version = 0` 一律 fail-closed 拒载；已迁移 v2 库在启用 FTS5 打开时自动核对 `memory_fts` 与主表一致性（兼容禁用 FTS5 后重新启用）。
5. 操作由该 port 绑定的预编译语句执行；`close`/`revoke` 关闭端口或管理资源。

当前 `DatabaseSync` 默认会创建缺失 DB；`Store.openOwner` 还会创建父目录。每 owner 资源仍在一个 worker 内同步执行，长操作会串行占用 worker，不阻塞内核主线程但并非每实体独立执行线程。

### 存储字段（Schema v2）

| 表 | 列/约束与容量上限 |
|---|---|
| `owner_meta` | `id INTEGER PRIMARY KEY CHECK(id=1), owner_id TEXT NOT NULL, schema_version INTEGER NOT NULL` |
| `events` | `event_id TEXT PRIMARY KEY, source_kind TEXT NOT NULL, source_actor_id TEXT nullable, source_ref_json TEXT NOT NULL, payload_json TEXT NOT NULL, created_at_ms INTEGER NOT NULL, disposition TEXT NOT NULL` |
| `turns` | `turn_id TEXT PRIMARY KEY, event_id TEXT NOT NULL REFERENCES events, role TEXT CHECK(user/assistant), content TEXT NOT NULL, created_at_ms INTEGER NOT NULL, request_id TEXT nullable, turn_kind TEXT DEFAULT 'chat' CHECK(chat/body_event/play_event)` |
| `facts` | `fact_id TEXT PRIMARY KEY, content TEXT NOT NULL, source_event_id TEXT NOT NULL REFERENCES events, source_actor_id TEXT NOT NULL, created_at_ms INTEGER NOT NULL, status TEXT CHECK(valid/corrected/retracted), trust_kind TEXT CHECK(user_statement/self_observation/peer_statement), game_id TEXT nullable`；硬上限 **500** 条（超限按 `created_at_ms ASC` FIFO 淘汰并删 `memory_fts`） |
| `episodes` | `episode_id TEXT PRIMARY KEY, summary TEXT NOT NULL, game_id TEXT nullable, world_label TEXT nullable, session_id TEXT NOT NULL, source_event_ids_json TEXT NOT NULL, salience_count INTEGER DEFAULT 0 CHECK(>=0), emotion_tag TEXT nullable, created_at_ms INTEGER NOT NULL, status TEXT CHECK(valid/retracted)`；硬上限 **500** 条（超限 FIFO 淘汰并删 `memory_fts`）；写入用 `INSERT OR IGNORE` 幂等，并校验每个 `sourceEventId` 存在 |
| `profile_kv` | `profile_key TEXT PRIMARY KEY, category TEXT CHECK(preference/play_style/schedule/taboo/relationship), value_text TEXT NOT NULL, source_event_id TEXT NOT NULL REFERENCES events, trust_kind TEXT CHECK(...), updated_at_ms INTEGER NOT NULL, status TEXT CHECK(valid/retracted)`；同 key 覆写；硬上限 **64** 条（超限按 `updated_at_ms ASC` FIFO 淘汰） |
| `memory_fts` | 虚拟表 `USING fts5(item_kind UNINDEXED, item_id UNINDEXED, content_tokens)`（FTS5 不可用时自动降级跳过） |

不引入 `importance`、`confidence`、`last_recalled_at_ms` 与衰减/强度公式。`retract` 对 `valid` 事实做状态撤回并同步删除 `memory_fts` 行。

`MemoryAppend` 为五种联合：

| kind | 必填/可选字段 |
|---|---|
| `event` | `eventId, sourceKind, sourceActorId: null\|string, sourceRef, payload, createdAtMs, disposition` |
| `turn` | `turnId, eventId, role, content, createdAtMs, requestId: null\|string, turnKind?` |
| `fact` | `factId, content, sourceEventId, sourceActorId, createdAtMs, trustKind, gameId?` |
| `episode` | `episodeId, summary, sessionId, sourceEventIds, salienceCount, createdAtMs, gameId?, worldLabel?, emotionTag?` |
| `profile_upsert` | `profileKey, category, valueText, sourceEventId, trustKind, updatedAtMs` |

字段按白名单严格校验，编译期（`tests/type-negative/handle-negative.ts`）与运行期均拒绝 `ownerId`/`entityId`/`path`/`dbPath`/`namespace` 及模型自评字段 `importance`/`confidence`。

### 接口、分词与三路召回

| 接口 | 语义 |
|---|---|
| `MemoryHandle.append(entry: MemoryAppend): Promise<void>` | 按 kind 写入 `event/turn/fact/episode/profile_upsert` |
| `recall(input: MemoryRecallInput): Promise<MemoryRecallResult>` | 单次往返三路召回：`profile`（类别优先级 + 更新时间）+ `recentEpisodes`（24h 近期游玩余温，不依赖关键词匹配）+ `matchedMemories`（FTS5 分路 `JOIN facts`/`JOIN episodes`，各自 `ORDER BY bm25(memory_fts) ASC, created_at_ms DESC, rowid DESC LIMIT ?`，与 `recentEpisodes` 去重）；无 FTS5 时自动降级分词命中计数主序 + 时间次序 |
| `search({query, limit?}): Promise<readonly Fact[]>` | 保留向后兼容的 LIKE 事实检索（query ≤ 512 code points；limit 1–100） |
| `readRecent(limit, opts?): Promise<readonly MemoryTurn[]>` | 支持按 `kinds`（`chat` / `body_event` / `play_event`）过滤 |
| `retract(factId): Promise<void>` | 状态撤回并同步删 `memory_fts` |
| `inspect(): Promise<MemoryOwnerInspection>` | 返回 `ownerId, threadId, dbPath, userVersion, ownerInDb, fts5Enabled?, ftsCount?, counts` |
| `SessionMemoryBuffer` | 每实体游玩高光内存缓冲（上限 60 条按显著性优先保留；25 分钟且 ≥20 条抽出长局分段批次；离场/断线抽出余量批次） |
| `SessionDistiller` | 异步提炼管线：`parseDistillOutput` 严检 `wisp-memory-distill/1`（拒未知键与模型自评分）、`resolveSentEventSource` 仅在真实发送的 `sentItems` 集合内规范化单层 `[ev:<ID>]`/`ev:<ID>` 包装后落裸 `eventId` 并按 `episode-only` 门控 `profileUpdates`（拒收经 `onLog` 脱敏输出且转录记录 `sentEventIds`）、内核派生 `salience_count` / `trust_kind`、`worldNotes` 路由至 `WorldNotesStore`；按实体串行 + 会话 `batchIndex` 单调水位 + `ResultCommitFence` 门控；`enqueue()` 对 `priority-yield`/`concurrency` 提供有界退避重试，`cancelEntity`/`cancelAll` 主动取消调度器任务；`buildDistillPrompt` 采用角色第一人称回忆视角整理 `episodes`（去工单腔、禁内部代码/错误码）、要求 `worldNotes` 用自然人类备忘口吻且禁泄带下划线的内部行为/脚本/工具/模式名与英文错误码，并含域中立防固化护栏禁止将临时能力/工具/交互范围受限或消极等待变通规矩写入 `profileUpdates` / `episodes` / `worldNotes`（`remember_fact` 提示词与 Schema 说明亦同步约束自然语言记事、禁泄内部标识与不写入 `facts`） |

`tokenizer.ts` 按原文从左到右单趟提取 `[a-z0-9]+`（与 SQLite `unicode61` 边界一致）与连续 CJK 重叠 2-gram；`extractSearchTokens` 在中英文总词元超 32 时均衡分配双方配额，防止长英文前缀饿死中文关键词。

错误：INVALID_PARAMS、MEMORY_WORKER_UNAVAILABLE、MEMORY_HANDLE_REVOKED、DB_SCHEMA_UNSUPPORTED、MEMORY_OWNER_MISMATCH；未知操作METHOD_NOT_FOUND。worker/port通常以15s操作超时诊断；错误保留来源码，数字RPC映射见[基础设施](kernel-infrastructure.md)。

### 设计选择与不变量

| 选择 | 理由 |
|---|---|
| 同步SQLite放worker | 内核主线程保留事件/控制响应能力 |
| 一个worker、owner独立连接 | 实体数不设上限；线程数不随实体增长 |
| 端口闭包绑定owner | 普通操作不从可编辑参数选择资源 |
| 数据库外键与owner_meta | 本库引用关系和资源归属可验证 |
| 原始事件、turn、fact分表 | 输入记录、可回灌对话与可检索事实是不同用途 |

已实现不变量：业务句柄不接受entityId/path/namespace；业务消息无owner路由键；每owner独立DB连接与语句；SQL只在worker；retracted不进入search；wrapper与worker均校验参数。运行时只读类型不等同于深度冻结所有返回值。

## 依赖关系

| 方向 | 模块 | 关联 |
|---|---|---|
| 使用 | kernel/errors、Node worker_threads/fs/path/crypto/sqlite | 错误、消息、路径、唯一ID、数据库 |
| 被使用（运行导入） | [kernel](kernel.md) | Store/Provisioner装配与健康检查 |
| 被使用（类型/注入） | [entity](entity-runtime.md) | 创建owner、Actor上下文/结果读写 |
| 被使用（类型/注入） | [peer](peer.md)、[world](world.md) | 非running或terminal原事件写入 |
| 被使用（管理协作） | [control](control-api.md) | read-recent/inspect经Kernel选择owner |

类型导入的MemoryHandle不会形成运行时模块加载边，但调用协作确实存在，不能从emit依赖图省掉它们的说明。

## 目前状态

Schema v5（`facts`/`episodes` 新增 `topic`/`title`/`tags_json`、`memory_digests` 主题与超限自动滚动归档摘要、`memory_embeddings` 本地向量 BLOB 存储，兼容 v1/v2/v3/v4 原地事务迁移）、L0 记忆主题目录 → L1 混合召回（FTS5 + 本地 `Xenova/bge-small-zh-v1.5` ONNX 向量 RRF 融合）→ L2 `read_memory_detail` 精确展开与来源对话溯源均已实现。不依赖独立向量库进程，向量引擎不可用或未缓存时平滑降级为 FTS5/2-gram。

验证：`v4-handle-isolation.mjs`（含编译/运行反例）、`v10-sqlite-worker.mjs`、`ownership-isolation.mjs`、`memory-v2-migration.mjs`（C50）、`memory-v2-recall.mjs`（C51）、`memory-session-distill.mjs`（C52）、`companion-cross-scene-e2e.mjs`（C53）、`memory-multilevel-hybrid.mjs`（MK33）。设计依据：[`arch-final.md`](../arch-final.md) §3。
