/**
 * V4 编译负例（独立严格 tsc 工程）。
 *
 * 这里每一条 `@ts-expect-error` 都是**真的期望报错**：
 *   - 如果接口被放宽（例如 append 接受 ownerId，或 readRecent 接受 entityId），
 *     抑制指令会变成"未使用的 @ts-expect-error"，tsc 直接失败。
 *   - 因此它真正检验了「句柄不接 entityId / path / namespace」这个性质，
 *     而不只是运行期参数校验。
 *
 * 本文件由 tests/v4-handle-isolation.mjs 调 `tsc -p` 实际执行，不参与主 tsconfig。
 */

import type { MemoryHandle } from '../../dist/memory/index.js';

declare const handleA: MemoryHandle;
declare const handleB: MemoryHandle;
declare const entityIdB: string;

// ---------------------------------------------------------------------------
// 1. 四个方法都不接受 entityId / ownerId / path / namespace
// ---------------------------------------------------------------------------

// @ts-expect-error readRecent 只接受一个 number
void handleA.readRecent(handleB, 10);

// @ts-expect-error readRecent 不接受 entityId 字符串
void handleA.readRecent(entityIdB, 10);

// @ts-expect-error readRecent.options 不接受 ownerId
void handleA.readRecent(10, { ownerId: entityIdB });

// @ts-expect-error readRecent.options 不接受 entityId
void handleA.readRecent(10, { entityId: entityIdB });

// @ts-expect-error readRecent.options 不接受 path
void handleA.readRecent(10, { path: 'entities/B/memory.db' });

// @ts-expect-error readRecent.options 不接受 namespace
void handleA.readRecent(10, { namespace: entityIdB });

// @ts-expect-error append turn 不接受非法 turnKind
void handleA.append({ kind: 'turn', turnId: 't', eventId: 'e', role: 'user', content: 'c', createdAtMs: 1, requestId: null, turnKind: 'invalid' });

// @ts-expect-error search 不接受 entityId 字段
void handleA.search({ query: 'x', entityId: entityIdB });

// @ts-expect-error search 不接受 ownerId 字段
void handleA.search({ query: 'x', ownerId: entityIdB });

// @ts-expect-error search 不接受 namespace 字段
void handleA.search({ query: 'x', namespace: entityIdB });

// @ts-expect-error search 不接受 path 字段
void handleA.search({ query: 'x', path: 'entities/B/memory.db' });

// @ts-expect-error append 不接受 ownerId（MemoryAppend 没有 owner 字段）
void handleA.append({ kind: 'turn', turnId: 't', eventId: 'e', role: 'user', content: 'c', createdAtMs: 1, requestId: null, ownerId: entityIdB });

// @ts-expect-error append 不接受 entityId
void handleA.append({ kind: 'fact', factId: 'f', content: 'c', sourceEventId: 'e', sourceActorId: 'a', createdAtMs: 1, trustKind: 'user_statement', entityId: entityIdB });

// @ts-expect-error retract 只接受 factId 一个参数
void handleA.retract('f', entityIdB);

// @ts-expect-error recall 不接受 ownerId 字段
void handleA.recall({ query: 'x', ownerId: entityIdB });

// @ts-expect-error recall 不接受 entityId 字段
void handleA.recall({ query: 'x', entityId: entityIdB });

// @ts-expect-error recall 不接受 path 字段
void handleA.recall({ query: 'x', path: 'entities/B/memory.db' });

// @ts-expect-error recall 不接受 namespace 字段
void handleA.recall({ query: 'x', namespace: entityIdB });

void handleA.append({
  kind: 'episode',
  episodeId: 'ep1',
  summary: '一起探险',
  sessionId: 's1',
  sourceEventIds: ['e1'],
  salienceCount: 1,
  createdAtMs: 1,
  // @ts-expect-error append episode 不接受模型自评 importance
  importance: 0.9,
});

void handleA.append({
  kind: 'profile_upsert',
  profileKey: 'play_style.pace',
  category: 'play_style',
  valueText: '喜欢慢节奏',
  sourceEventId: 'e1',
  trustKind: 'user_statement',
  updatedAtMs: 1,
  // @ts-expect-error append profile_upsert 不接受 confidence 或 ownerId
  confidence: 0.8,
});

// ---------------------------------------------------------------------------
// 2. 句柄没有「用 entityId 换 owner」的构造路径
// ---------------------------------------------------------------------------

// @ts-expect-error MemoryHandle 的构造函数是私有的，不接受 ownerId
void new handleA.constructor(entityIdB);

// @ts-expect-error 没有 byEntityId / forEntity 这类工厂
void handleA.constructor.byEntityId(entityIdB);

// @ts-expect-error 句柄不暴露 port
void handleA.port;

// @ts-expect-error 句柄不暴露 dbPath
void handleA.dbPath;

// @ts-expect-error 句柄不暴露 entityId 路由键
void handleA.entityId;

// ---------------------------------------------------------------------------
// 3. 正例必须仍然可用（防止"全是 any"的假通过）
// ---------------------------------------------------------------------------

const okRead: Promise<readonly unknown[]> = handleA.readRecent(10);
void okRead;

const okReadKinds: Promise<readonly unknown[]> = handleA.readRecent(10, {
  kinds: ['chat', 'body_event'],
});
void okReadKinds;

const okSearch: Promise<readonly unknown[]> = handleA.search({ query: 'x' });
void okSearch;

const okSearchLimit: Promise<readonly unknown[]> = handleA.search({ query: 'x', limit: 5 });
void okSearchLimit;

const okAppend: Promise<void> = handleA.append({
  kind: 'event',
  eventId: 'e',
  sourceKind: 'ui-user',
  sourceActorId: null,
  sourceRef: {},
  payload: null,
  createdAtMs: 1,
  disposition: 'accepted',
});
void okAppend;

const okRecall: Promise<unknown> = handleA.recall({ query: '一起玩的回忆' });
void okRecall;

// @ts-expect-error limit 必须是 number
void handleA.search({ query: 'x', limit: '5' });

// ---------------------------------------------------------------------------
// 4. Schema v3 reflection 句柄方法同样不接受跨实体/跨命名空间字段
// ---------------------------------------------------------------------------

// @ts-expect-error listReflectionExperiments 不接受 entityId 字段
void handleA.listReflectionExperiments({ domain: 'game:minecraft', entityId: entityIdB });

// @ts-expect-error listReflectionExperiments 不接受 ownerId 字段
void handleA.listReflectionExperiments({ domain: 'game:minecraft', ownerId: entityIdB });

// @ts-expect-error listReflectionExperiments 不接受 namespace 字段
void handleA.listReflectionExperiments({ domain: 'game:minecraft', namespace: entityIdB });

void handleA.recordReflectionTrial({
  expId: 'e1',
  domain: 'game:minecraft',
  slot: 'combat_engage',
  context: {},
  outcome: 'success',
  metrics: {},
  // @ts-expect-error recordReflectionTrial 不接受 entityId 字段
  entityId: entityIdB,
});

void handleA.recordReflectionTrial({
  expId: 'e1',
  domain: 'game:minecraft',
  slot: 'combat_engage',
  context: {},
  outcome: 'success',
  metrics: {},
  // @ts-expect-error recordReflectionTrial 不接受 ownerId 字段
  ownerId: entityIdB,
});

void handleA.recordReflectionTrial({
  expId: 'e1',
  domain: 'game:minecraft',
  slot: 'combat_engage',
  context: {},
  outcome: 'success',
  metrics: {},
  // @ts-expect-error recordReflectionTrial 不接受 namespace 字段
  namespace: entityIdB,
});

// @ts-expect-error listReflectionExperimentReferences 不接受 entityId 字段
void handleA.listReflectionExperimentReferences({ domain: 'game:minecraft', entityId: entityIdB });

// @ts-expect-error listReflectionExperimentReferences 不接受 ownerId 字段
void handleA.listReflectionExperimentReferences({ domain: 'game:minecraft', ownerId: entityIdB });

// @ts-expect-error listReflectionExperimentReferences 不接受 namespace 字段
void handleA.listReflectionExperimentReferences({ domain: 'game:minecraft', namespace: entityIdB });

// ---------------------------------------------------------------------------
// 5. Schema v5 多级索引方法同样不接受跨实体/跨命名空间字段
// ---------------------------------------------------------------------------

// @ts-expect-error listDirectory 不接受任何参数
void handleA.listDirectory(entityIdB);

// @ts-expect-error readDetails 不接受 entityId 字段
void handleA.readDetails({ ids: ['f1'], entityId: entityIdB });

// @ts-expect-error readDetails 不接受 ownerId 字段
void handleA.readDetails({ ids: ['f1'], ownerId: entityIdB });

// @ts-expect-error readDetails 不接受 namespace 字段
void handleA.readDetails({ ids: ['f1'], namespace: entityIdB });

// @ts-expect-error upsertDigest 不接受 entityId 字段
void handleA.upsertDigest({ digestId: 'd1', topic: 'story', title: 't', summary: 's', kind: 'topic', entityId: entityIdB });

// @ts-expect-error upsertDigest 不接受 namespace 字段
void handleA.upsertDigest({ digestId: 'd1', topic: 'story', title: 't', summary: 's', kind: 'topic', namespace: entityIdB });
