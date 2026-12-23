/**
 * MK33：个人长期记忆多级索引（L0 目录 / L1 主题与语义+词法混合召回 / L2 精确展开与来源溯源）、
 * 超限自动滚动归档摘要、纯 TS BERT WordPiece 分词与本地 ONNX 向量 RRF 融合测试。
 */

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { Context } from '@deepseek-ai/cordis';
import { compileSchema, validateValue } from '@wisp/plugin-api';

import {
  BertWordPieceTokenizer,
  MAX_FACTS,
  MemoryProvisioner,
  MemoryStore,
  decodeFloat32Vector,
  dotProductNormalized,
  encodeFloat32Vector,
  normalizeL2,
} from '../dist/memory/index.js';
import memoryPlugin from '../dist/builtin-plugins/memory/index.js';
import { parseDistillOutput, DISTILL_SCHEMA_VERSION } from '../dist/memory/distiller.js';

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  FAIL  ${name}: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  }
}

/** 构造确定性概念向量引擎（零网络、零模型依赖，专测跨字面同义词语义召回与 RRF 融合）。 */
function createSemanticConceptEmbedder() {
  const dims = 8;
  const concepts = [
    ['甜', '糖', '奶茶', '饮品', '咖啡', '拿铁', '全糖', '无糖'], // dim 0: 饮品甜度
    ['小屋', '木屋', '房子', '建筑', '山坡', '烟囱', '院子', '住处'], // dim 1: 居住建筑
    ['熬夜', '睡觉', '半夜', '休息', '吵醒', '作息', '早睡'], // dim 2: 作息睡眠
    ['音乐', '钢琴', '旋律', '爵士', '歌曲', '乐器'], // dim 3: 音乐爱好
    ['钓鱼', '鱼竿', '河边', '海边', '湖畔'], // dim 4: 钓鱼水边
    ['约定', '承诺', '周末', '一起', '计划'], // dim 5: 约定计划
  ];

  let status = 'ready';
  return {
    modelId: 'stub-semantic-zh-8d',
    dimensions: dims,
    get status() {
      return status;
    },
    lastError: null,
    async ensureReady() {
      status = 'ready';
      return true;
    },
    async embed(text) {
      const vec = new Float32Array(dims);
      for (let i = 0; i < concepts.length; i += 1) {
        let score = 0;
        for (const kw of concepts[i]) {
          if (text.includes(kw)) score += 1;
        }
        vec[i] = score;
      }
      // 无概念命中时映射到正交维度 7，保证与概念文本相似度为 0
      let sum = 0;
      for (let i = 0; i < 6; i += 1) sum += vec[i];
      if (sum === 0) vec[7] = 1;
      return normalizeL2(vec);
    },
    async dispose() {
      status = 'unavailable';
    },
  };
}

console.log('=== MK33 memory-multilevel-hybrid ===');

await test('1. BertWordPieceTokenizer：中英文切分、标点分离、大写回退小写与向量编码往返', async () => {
  const vocab = [
    '[PAD]',
    '[UNK]',
    '[CLS]',
    '[SEP]',
    '主',
    '人',
    '喜',
    '欢',
    '喝',
    '茶',
    'deep',
    '##seek',
    '!',
    '，',
  ].join('\n');
  const tok = new BertWordPieceTokenizer(vocab, 16);
  assert.equal(tok.vocabSize, 14);
  const enc = tok.encode('主人喜欢喝茶，DeepSeek!');
  // [CLS]=2, 主=4, 人=5, 喜=6, 欢=7, 喝=8, 茶=9, ，=13, deep=10, ##seek=11, !=12, [SEP]=3
  assert.deepEqual(
    Array.from(enc.inputIds, Number),
    [2, 4, 5, 6, 7, 8, 9, 13, 10, 11, 12, 3],
  );
  assert.equal(enc.length, 12);

  const v = normalizeL2(new Float32Array([3, 4, 0, 0]));
  const bytes = encodeFloat32Vector(v);
  const back = decodeFloat32Vector(bytes, 4);
  assert.ok(back !== null);
  assert.ok(Math.abs(dotProductNormalized(v, back) - 1) < 1e-6);
});

await test('2. v4 存量库原地迁移至 v5：自动回填 title/topic、创建 digests/embeddings 表且零丢数据', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wisp-mem-v5-mig-'));
  const store = new MemoryStore();
  try {
    const ownerId = randomUUID();
    const dbPath = MemoryProvisioner.ownerDbPath(dir, ownerId);
    await mkdir(join(dir, 'entities', ownerId), { recursive: true });
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE owner_meta (id INTEGER PRIMARY KEY CHECK (id = 1), owner_id TEXT NOT NULL, schema_version INTEGER NOT NULL);
        CREATE TABLE events (event_id TEXT PRIMARY KEY, source_kind TEXT NOT NULL, source_actor_id TEXT, source_ref_json TEXT NOT NULL, payload_json TEXT NOT NULL, created_at_ms INTEGER NOT NULL, disposition TEXT NOT NULL);
        CREATE TABLE turns (turn_id TEXT PRIMARY KEY, event_id TEXT NOT NULL REFERENCES events(event_id), role TEXT NOT NULL CHECK (role IN ('user', 'assistant')), content TEXT NOT NULL, created_at_ms INTEGER NOT NULL, request_id TEXT, turn_kind TEXT NOT NULL DEFAULT 'chat' CHECK (turn_kind IN ('chat', 'body_event', 'play_event')));
        CREATE TABLE facts (fact_id TEXT PRIMARY KEY, content TEXT NOT NULL, source_event_id TEXT NOT NULL REFERENCES events(event_id), source_actor_id TEXT NOT NULL, created_at_ms INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'valid' CHECK (status IN ('valid', 'corrected', 'retracted')), trust_kind TEXT NOT NULL CHECK (trust_kind IN ('user_statement', 'self_observation', 'peer_statement')), game_id TEXT);
        CREATE TABLE episodes (episode_id TEXT PRIMARY KEY, summary TEXT NOT NULL, game_id TEXT, world_label TEXT, session_id TEXT NOT NULL, source_event_ids_json TEXT NOT NULL, salience_count INTEGER NOT NULL DEFAULT 0 CHECK (salience_count >= 0), emotion_tag TEXT, created_at_ms INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'valid' CHECK (status IN ('valid', 'retracted')));
        CREATE TABLE profile_kv (profile_key TEXT PRIMARY KEY, category TEXT NOT NULL CHECK (category IN ('preference', 'play_style', 'schedule', 'taboo', 'relationship')), value_text TEXT NOT NULL, source_event_id TEXT NOT NULL REFERENCES events(event_id), trust_kind TEXT NOT NULL CHECK (trust_kind IN ('user_statement', 'self_observation', 'peer_statement')), updated_at_ms INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'valid' CHECK (status IN ('valid', 'retracted')));
        CREATE TABLE reflection_experiments (exp_id TEXT PRIMARY KEY, domain TEXT NOT NULL, slot TEXT NOT NULL, name TEXT NOT NULL, version INTEGER NOT NULL, matcher_json TEXT NOT NULL, specificity INTEGER NOT NULL, artifact_ref TEXT, rationale TEXT NOT NULL, status TEXT NOT NULL, min_trials INTEGER NOT NULL, plugin_version TEXT, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL);
        CREATE TABLE reflection_trials (trial_id TEXT PRIMARY KEY, exp_id TEXT NOT NULL, domain TEXT NOT NULL, slot TEXT NOT NULL, context_json TEXT NOT NULL, outcome TEXT NOT NULL, metrics_json TEXT NOT NULL, timeline_text TEXT NOT NULL, plugin_version TEXT, recorded_at_ms INTEGER NOT NULL);
        CREATE TABLE reflection_experiment_refs (exp_id TEXT PRIMARY KEY, domain TEXT NOT NULL, slot TEXT NOT NULL, total_trials INTEGER NOT NULL DEFAULT 0, outcome_counts_json TEXT NOT NULL, metric_stats_json TEXT NOT NULL, context_slices_json TEXT NOT NULL, ref_samples_json TEXT NOT NULL, updated_at_ms INTEGER NOT NULL);
        CREATE TABLE reflection_insights (insight_id TEXT PRIMARY KEY, scope TEXT NOT NULL, kind TEXT NOT NULL, situation TEXT NOT NULL, content TEXT NOT NULL, plugin_version TEXT, source_event_ids_json TEXT NOT NULL, status TEXT NOT NULL, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL);
        PRAGMA user_version = 4;
      `);
      db.prepare('INSERT INTO owner_meta (id, owner_id, schema_version) VALUES (1, ?, 4)').run(ownerId);
      db.prepare('INSERT INTO events VALUES (?, ?, ?, ?, ?, ?, ?)').run(
        'ev-v4-1', 'ui-user', null, '{}', '{"text":"喜欢红茶"}', 1000, 'accepted',
      );
      db.prepare('INSERT INTO facts VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
        'f-v4-1', '用户冬天最爱喝热红茶配姜饼。周末常去书店。', 'ev-v4-1', ownerId, 1001, 'valid', 'user_statement', null,
      );
    } finally {
      db.close();
    }

    await store.start();
    const prov = new MemoryProvisioner(store, dir);
    const handle = await prov.openHandle(ownerId);
    const insp = await handle.inspect();
    assert.equal(insp.userVersion, 5);
    assert.equal(insp.counts.facts, 1);
    assert.equal(insp.counts.memory_digests, 0);
    assert.equal(insp.counts.memory_embeddings, 0);

    const detail = await handle.readDetails({ ids: ['f-v4-1'] });
    assert.equal(detail.items.length, 1);
    assert.equal(detail.items[0].kind, 'fact');
    assert.equal(detail.items[0].fact.topic, 'general');
    assert.equal(detail.items[0].fact.title, '用户冬天最爱喝热红茶配姜饼');
    assert.equal(detail.items[0].sourceEvents.length, 1);
    assert.ok(detail.items[0].sourceEvents[0].excerpt.includes('喜欢红茶'));

    handle.revoke();
    await store.stop();
  } finally {
    await store.stop().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});

await test('3. L0 目录 + L1 语义/词法混合召回（零字面重合也能命中）+ L2 精确展开与来源溯源', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wisp-mem-hybrid-'));
  const embedder = createSemanticConceptEmbedder();
  const store = new MemoryStore({ embedder });
  try {
    await store.start();
    const ownerId = randomUUID();
    const prov = new MemoryProvisioner(store, dir);
    const handle = await prov.openHandle(ownerId);
    const nowMs = 1_800_000_000_000;

    await handle.append({
      kind: 'event',
      eventId: 'ev-h1',
      sourceKind: 'ui-user',
      sourceActorId: 'user-1',
      sourceRef: {},
      payload: { text: '我喝东西一定要全糖，无糖美式完全喝不下' },
      createdAtMs: nowMs - 100_000,
      disposition: 'accepted',
    });
    await handle.append({
      kind: 'turn',
      turnId: 'turn-h1',
      eventId: 'ev-h1',
      role: 'user',
      content: '我喝东西一定要全糖，无糖美式完全喝不下',
      createdAtMs: nowMs - 100_000,
      requestId: null,
      turnKind: 'chat',
    });

    await handle.append({
      kind: 'fact',
      factId: 'f-sweet',
      content: '主人偏好偏甜的饮品，点单时通常要全糖，完全不爱喝无糖咖啡，尤其是冰美式。' + '详细记录补充说明。'.repeat(8),
      sourceEventId: 'ev-h1',
      sourceActorId: ownerId,
      createdAtMs: nowMs - 90_000,
      trustKind: 'user_statement',
      topic: 'preference/drink',
      title: '偏爱全糖甜饮品',
      tags: ['甜口', '饮品偏好'],
    });
    await handle.append({
      kind: 'fact',
      factId: 'f-house',
      content: '我们在北边山坡草地搭了一座带红砖烟囱的双层橡木小屋，正门朝南。',
      sourceEventId: 'ev-h1',
      sourceActorId: ownerId,
      createdAtMs: nowMs - 80_000,
      trustKind: 'self_observation',
      topic: 'story/base',
      title: '北坡红砖烟囱木屋',
      tags: ['住处', '主基地'],
    });
    await handle.append({
      kind: 'episode',
      episodeId: 'ep-night-1',
      summary: '在星港河边一起钓鱼直到傍晚，收获满满还聊了很久。',
      sessionId: 'sess-h1',
      sourceEventIds: ['ev-h1'],
      salienceCount: 2,
      emotionTag: '惬意',
      createdAtMs: nowMs - 72 * 3_600_000,
      topic: 'story/leisure',
      title: '河边傍晚钓鱼',
      tags: ['湖畔', '休闲'],
    });
    await handle.upsertDigest({
      digestId: 'topic:sleep',
      topic: 'preference/sleep',
      title: '作息与夜间习惯摘要',
      summary: '主人晚上十一点后准备睡觉，半夜不喜欢被打扰吵醒。',
      kind: 'topic',
      itemCount: 3,
      nowMs: nowMs - 50_000,
    });

    // 等待异步向量落盘 + 确认向量计数
    await handle.syncEmbeddings(64);
    const insp = await handle.inspect();
    assert.equal(insp.embeddingsCount, 4, '应为 2 fact + 1 episode + 1 digest 全部写入向量');

    // L0 目录概览
    const dirEntries = await handle.listDirectory();
    assert.ok(dirEntries.some((d) => d.topic === 'preference/drink' && d.factCount === 1));
    assert.ok(dirEntries.some((d) => d.topic === 'story/base' && d.factCount === 1));
    assert.ok(dirEntries.some((d) => d.topic === 'preference/sleep' && d.digestCount === 1));

    // L1 跨字面语义召回：查询「奶茶」与 f-sweet 零字面重合，仅凭本地向量命中！
    const semanticRes = await handle.recall({ query: '待会儿买杯奶茶', nowMs });
    assert.equal(semanticRes.retrievalMode, 'hybrid');
    assert.ok(
      semanticRes.matchedMemories.some((m) => m.kind === 'fact' && m.fact.factId === 'f-sweet'),
      '零字面重合的「奶茶」查询必须通过本地向量召回 f-sweet',
    );
    assert.ok(
      !semanticRes.matchedMemories.some((m) => m.kind === 'fact' && m.fact.factId === 'f-house'),
      '无关的木屋事实不得被误召回',
    );

    // L1 语义召回高层摘要 digest（「熬夜」与「睡觉/半夜」同属 dim 2）
    const digestRes = await handle.recall({ query: '不要熬夜', nowMs });
    assert.ok(
      digestRes.digests?.some((d) => d.digestId === 'topic:sleep'),
      '高层摘要应支持本地向量召回',
    );

    // L1 纯主题前缀目录浏览（空 query + topicPrefix）
    const browseRes = await handle.recall({ query: '', topicPrefix: 'story', nowMs });
    assert.ok(browseRes.matchedMemories.some((m) => m.kind === 'fact' && m.fact.factId === 'f-house'));
    assert.ok(browseRes.matchedMemories.some((m) => m.kind === 'episode' && m.episode.episodeId === 'ep-night-1'));
    assert.ok(!browseRes.matchedMemories.some((m) => m.kind === 'fact' && m.fact.factId === 'f-sweet'));

    // L2 精确展开 + 原始对话摘录 + 缺失 ID 报告
    const details = await handle.readDetails({
      ids: ['f-sweet', 'topic:sleep', 'id-missing'],
      includeSourceEvents: true,
    });
    assert.equal(details.items.length, 2);
    assert.deepEqual([...details.missingIds], ['id-missing']);
    const sweetDetail = details.items.find((x) => x.id === 'f-sweet');
    assert.ok(sweetDetail && sweetDetail.kind === 'fact');
    assert.ok(sweetDetail.fact.content.includes('详细记录补充说明'));
    assert.ok(sweetDetail.sourceEvents?.[0]?.excerpt.includes('无糖美式完全喝不下'));

    // 隔离负例：新方法严禁接受 ownerId/entityId/path/dbPath/namespace
    for (const forbidden of ['ownerId', 'entityId', 'path', 'dbPath', 'namespace']) {
      await assert.rejects(
        () => handle.readDetails({ ids: ['f-sweet'], [forbidden]: 'other' }),
        (err) => err?.code === 'INVALID_PARAMS',
      );
      await assert.rejects(
        () =>
          handle.upsertDigest({
            digestId: 'd-bad',
            topic: 'general',
            title: 'x',
            summary: 'y',
            kind: 'topic',
            [forbidden]: 'other',
          }),
        (err) => err?.code === 'INVALID_PARAMS',
      );
    }

    handle.revoke();
    await store.stop();
  } finally {
    await store.stop().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});

await test('4. 超限淘汰自动滚动归档进 memory_digests，防止满 500 条后彻底忘光', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wisp-mem-archive-'));
  const store = new MemoryStore();
  try {
    await store.start();
    const ownerId = randomUUID();
    const prov = new MemoryProvisioner(store, dir);
    const handle = await prov.openHandle(ownerId);

    await handle.append({
      kind: 'event',
      eventId: 'ev-arc',
      sourceKind: 'ui-user',
      sourceActorId: null,
      sourceRef: {},
      payload: {},
      createdAtMs: 1000,
      disposition: 'accepted',
    });

    for (let i = 0; i < MAX_FACTS + 3; i += 1) {
      const code = `hcode${String(i).padStart(4, '0')}`;
      await handle.append({
        kind: 'fact',
        factId: `arc-f-${i}`,
        content: `古老备忘 ${code} 港口纪念品`,
        sourceEventId: 'ev-arc',
        sourceActorId: ownerId,
        createdAtMs: 10_000 + i,
        trustKind: 'user_statement',
        topic: 'story/harbor',
        title: `港口_${code}`,
      });
    }

    const insp = await handle.inspect();
    assert.equal(insp.counts.facts, MAX_FACTS, 'facts 主表仍严格封顶 MAX_FACTS');
    assert.ok(insp.counts.memory_digests >= 1, '超限淘汰的旧事实应自动滚动归档进 memory_digests');

    // 通过 digests 仍能找回被淘汰的最旧记忆概要，且 L2 可读完整归档摘要
    const recalled = await handle.recall({ query: 'hcode0000', nowMs: 999_999_999 });
    assert.equal(recalled.matchedMemories.length, 0, '旧 fact 已从活跃主表移除');
    assert.ok(
      recalled.digests?.some((d) => d.digestId === 'archive:fact:story/harbor' && d.summary.includes('hcode0000')),
      '被淘汰旧事实概要必须保留在对应主题的 archive digest 中',
    );

    handle.revoke();
    await store.stop();
  } finally {
    await store.stop().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});

await test('5. @wisp/plugin-memory 端到端 L0 目录注入 + L1 紧凑渲染 + L2 read_memory_detail + distiller 主题标签解析', async () => {
  // 5a. distiller 解析带可选 topic/title/tags 的 episode
  const parsed = parseDistillOutput(
    JSON.stringify({
      schemaVersion: DISTILL_SCHEMA_VERSION,
      episodes: [
        {
          summary: '和主人一起在山谷边搭起避雨营地，烤完鱼后看着星空聊天。',
          emotionTag: '安心',
          sourceEventIds: ['ev-1'],
          topic: 'story/camp',
          title: '山谷避雨营地之夜',
          tags: ['营地', '星空'],
        },
      ],
      profileUpdates: [],
      worldNotes: [],
    }),
  );
  assert.equal(parsed.ok, true);
  assert.equal(parsed.output.episodes[0].topic, 'story/camp');
  assert.equal(parsed.output.episodes[0].title, '山谷避雨营地之夜');
  assert.deepEqual([...parsed.output.episodes[0].tags], ['营地', '星空']);

  // 5b. @wisp/plugin-memory 注册 3 工具并打通 L0->L1->L2
  const dir = await mkdtemp(join(tmpdir(), 'wisp-mem-plugin-l012-'));
  const embedder = createSemanticConceptEmbedder();
  const store = new MemoryStore({ embedder });
  const ctx = new Context();
  const sections = [];
  const toolMap = new Map();
  ctx.provide('prompts', {
    section(s) {
      sections.push(s);
      return () => {};
    },
    context() {
      return () => {};
    },
  });
  ctx.provide('tools', {
    register(t) {
      toolMap.set(t.name, t);
      return () => toolMap.delete(t.name);
    },
    restrict() {
      return () => {};
    },
    guard() {
      return () => {};
    },
  });
  const fiber = ctx.plugin(memoryPlugin);
  await fiber;

  try {
    const readDetailTool = toolMap.get('read_memory_detail');
    assert.ok(readDetailTool !== undefined, '应注册 L2 工具 read_memory_detail');
    assert.equal(compileSchema(readDetailTool.parameters).ok, true);
    assert.deepEqual(validateValue(compileSchema(readDetailTool.parameters).compiled, { ids: ['f1'] }), []);

    await store.start();
    const entityId = randomUUID();
    const prov = new MemoryProvisioner(store, dir);
    const handle = await prov.openHandle(entityId);
    const nowMs = Date.now();
    await handle.append({
      kind: 'event',
      eventId: 'ev-p1',
      sourceKind: 'ui-user',
      sourceActorId: 'user-1',
      sourceRef: {},
      payload: { text: '记一下我喜欢听古典钢琴和爵士乐' },
      createdAtMs: nowMs - 2000,
      disposition: 'accepted',
    });

    const rememberTool = toolMap.get('remember_fact');
    const recallTool = toolMap.get('recall_memory');
    const exec = {
      entityId,
      loopId: 'main',
      loopKind: 'main',
      turnId: 't1',
      callId: 'c1',
      trigger: {
        eventId: 'ev-p1',
        sourceKind: 'ui-user',
        sourceActorId: 'user-1',
        content: '记一下',
        allowSilence: false,
        maxStepsPerTurn: 4,
        createdAtMs: nowMs,
        meta: {},
      },
      memory: handle,
    };

    const longBody =
      '主人工作写代码时非常喜欢循环播放柔和的古典钢琴曲与低保真爵士乐，尤其偏爱安静没有歌词干扰的纯器乐专辑，这样思路会特别清晰且不容易分心。';
    const saved = await rememberTool.execute(
      {
        content: longBody,
        topic: 'preference/music',
        title: '工作时偏爱纯音乐与爵士钢琴',
        tags: ['纯音乐', '钢琴'],
      },
      exec,
    );
    await handle.syncEmbeddings(32);

    // L1 检索（用「乐器旋律」跨字面语义命中）+ 默认紧凑渲染不吐整段长文
    const l1Res = await recallTool.execute({ query: '选点合适的乐器旋律' }, exec);
    const l1Text = recallTool.render({ query: '选点合适的乐器旋律' }, l1Res);
    assert.ok(l1Text.includes('[记忆目录 L0]') && l1Text.includes('preference/music(1)'));
    assert.ok(l1Text.includes(saved.factId));
    assert.ok(l1Text.includes('read_memory_detail'), '超长记忆在 L1 应折叠提示调用 read_memory_detail 展开');

    // L2 展开完整正文
    const l2Res = await readDetailTool.execute({ ids: [saved.factId] }, exec);
    const l2Text = readDetailTool.render({ ids: [saved.factId] }, l2Res);
    assert.ok(l2Text.includes('不容易分心'), 'L2 必须返回完整未截断正文');
    assert.ok(l2Text.includes('古典钢琴和爵士乐'), 'L2 必须附带原始来源事件摘录');

    handle.revoke();
    await store.stop();
  } finally {
    await fiber.dispose();
    await store.stop().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});

console.log(`\n[MK33 memory-multilevel-hybrid] 总结：${passed} 通过，${failed} 失败`);
if (failed > 0) process.exit(1);
