/**
 * C50：memory.db Schema v2 迁移、容量上限 FIFO 淘汰、memory_fts 同步与无 FTS5 降级。
 */

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

import {
  MemoryProvisioner,
  MemoryStore,
  MAX_EPISODES,
  MAX_FACTS,
  MAX_PROFILE_KV,
} from '../dist/memory/index.js';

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

async function makeTempDir(prefix) {
  return mkdtemp(join(tmpdir(), prefix));
}

function createPristineV1Db(dbPath, ownerId, opts = {}) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE owner_meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        owner_id TEXT NOT NULL,
        schema_version INTEGER NOT NULL
      );
      CREATE TABLE events (
        event_id TEXT PRIMARY KEY,
        source_kind TEXT NOT NULL,
        source_actor_id TEXT,
        source_ref_json TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        disposition TEXT NOT NULL
      );
      CREATE TABLE turns (
        turn_id TEXT PRIMARY KEY,
        event_id TEXT NOT NULL REFERENCES events(event_id),
        role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
        content TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        request_id TEXT${opts.withTurnKind ? ",\n        turn_kind TEXT NOT NULL DEFAULT 'chat' CHECK (turn_kind IN ('chat', 'body_event', 'play_event'))" : ''}
      );
      CREATE TABLE facts (
        fact_id TEXT PRIMARY KEY,
        content TEXT NOT NULL,
        source_event_id TEXT NOT NULL REFERENCES events(event_id),
        source_actor_id TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'valid' CHECK (status IN ('valid', 'corrected', 'retracted')),
        trust_kind TEXT NOT NULL CHECK (trust_kind IN ('user_statement', 'self_observation', 'peer_statement'))
      );
      PRAGMA user_version = 1;
    `);
    db.prepare('INSERT INTO owner_meta (id, owner_id, schema_version) VALUES (1, ?, 1)').run(ownerId);
    db.prepare(
      'INSERT INTO events (event_id, source_kind, source_actor_id, source_ref_json, payload_json, created_at_ms, disposition) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run('ev-v1-1', 'ui-user', null, '{}', '{"text":"hello"}', 1001, 'accepted');
    if (opts.withTurnKind) {
      db.prepare(
        'INSERT INTO turns (turn_id, event_id, role, content, created_at_ms, request_id, turn_kind) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).run('t-v1-chat', 'ev-v1-1', 'user', '桌面旧聊天', 1001, 'req-1', 'chat');
      db.prepare(
        'INSERT INTO turns (turn_id, event_id, role, content, created_at_ms, request_id, turn_kind) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).run('t-v1-body', 'ev-v1-1', 'user', '旧身体事件', 1002, 'req-2', 'body_event');
    } else {
      db.prepare(
        'INSERT INTO turns (turn_id, event_id, role, content, created_at_ms, request_id) VALUES (?, ?, ?, ?, ?, ?)',
      ).run('t-v1-chat', 'ev-v1-1', 'user', '旧版本聊天记录', 1001, 'req-1');
    }
    db.prepare(
      'INSERT INTO facts (fact_id, content, source_event_id, source_actor_id, created_at_ms, status, trust_kind) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run('fact-v1-valid', '用户喜欢在周末清晨喝拿铁咖啡', 'ev-v1-1', ownerId, 1005, 'valid', 'user_statement');
    db.prepare(
      'INSERT INTO facts (fact_id, content, source_event_id, source_actor_id, created_at_ms, status, trust_kind) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run('fact-v1-retracted', '已撤回的旧拿铁记录', 'ev-v1-1', ownerId, 1006, 'retracted', 'user_statement');
  } finally {
    db.close();
  }
}

console.log('=== C50 memory-v2-migration ===');

await test('1. 原始 v1 老库（无 turn_kind/game_id）原地事务迁移至 v2 且零数据丢失、FTS5 自动回填', async () => {
  const dir = await makeTempDir('wisp-mem-v2-mig1-');
  const store = new MemoryStore();
  try {
    const ownerId = randomUUID();
    const dbPath = MemoryProvisioner.ownerDbPath(dir, ownerId);
    await mkdir(join(dir, 'entities', ownerId), { recursive: true });
    createPristineV1Db(dbPath, ownerId, { withTurnKind: false });

    const info = await store.start();
    assert.equal(typeof info.fts5Available, 'boolean');

    const provisioner = new MemoryProvisioner(store, dir);
    const handle = await provisioner.openHandle(ownerId);
    const inspection = await handle.inspect();

    assert.equal(inspection.userVersion, 4, '迁移后 user_version 应为 4');
    assert.equal(inspection.ownerInDb, ownerId);
    assert.equal(inspection.counts.events, 1);
    assert.equal(inspection.counts.turns, 1);
    assert.equal(inspection.counts.facts, 2);
    assert.equal(inspection.counts.episodes, 0);
    assert.equal(inspection.counts.profile_kv, 0);

    const turns = await handle.readRecent(10, { kinds: ['chat'] });
    assert.equal(turns.length, 1);
    assert.equal(turns[0].content, '旧版本聊天记录');
    assert.equal(turns[0].turnKind, 'chat');

    // 验证已回填 FTS5（仅回填 valid，不回填 retracted）
    if (inspection.fts5Enabled) {
      assert.equal(inspection.ftsCount, 1, '仅 valid fact 应回填进 memory_fts');
    }
    const recalled = await handle.recall({ query: '清晨拿铁', nowMs: 5000 });
    assert.equal(recalled.matchedMemories.length, 1);
    assert.equal(recalled.matchedMemories[0].kind, 'fact');
    assert.equal(recalled.matchedMemories[0].fact.factId, 'fact-v1-valid');

    handle.revoke();
    await store.stop();
  } finally {
    await store.stop().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});

await test('2. A1 阶段 v1 库（已含 turns.turn_kind）幂等升级至 v2 保留各通道 turn_kind', async () => {
  const dir = await makeTempDir('wisp-mem-v2-mig2-');
  const store = new MemoryStore();
  try {
    const ownerId = randomUUID();
    const dbPath = MemoryProvisioner.ownerDbPath(dir, ownerId);
    await mkdir(join(dir, 'entities', ownerId), { recursive: true });
    createPristineV1Db(dbPath, ownerId, { withTurnKind: true });

    await store.start();
    const provisioner = new MemoryProvisioner(store, dir);
    const handle = await provisioner.openHandle(ownerId);
    const inspection = await handle.inspect();
    assert.equal(inspection.userVersion, 4);

    const chatTurns = await handle.readRecent(10, { kinds: ['chat'] });
    const bodyTurns = await handle.readRecent(10, { kinds: ['body_event'] });
    assert.equal(chatTurns.length, 1);
    assert.equal(chatTurns[0].content, '桌面旧聊天');
    assert.equal(bodyTurns.length, 1);
    assert.equal(bodyTurns[0].content, '旧身体事件');

    handle.revoke();
    await store.stop();
  } finally {
    await store.stop().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});

await test('3. user_version > 4 与非空 user_version = 0 严格 fail-closed 拒载', async () => {
  const dir = await makeTempDir('wisp-mem-v4-failclosed-');
  const store = new MemoryStore();
  try {
    const ownerFuture = randomUUID();
    const dbFuture = MemoryProvisioner.ownerDbPath(dir, ownerFuture);
    await mkdir(join(dir, 'entities', ownerFuture), { recursive: true });
    const d1 = new DatabaseSync(dbFuture);
    d1.exec('CREATE TABLE dummy (id INTEGER); PRAGMA user_version = 5;');
    d1.close();

    const ownerZero = randomUUID();
    const dbZero = MemoryProvisioner.ownerDbPath(dir, ownerZero);
    await mkdir(join(dir, 'entities', ownerZero), { recursive: true });
    const d2 = new DatabaseSync(dbZero);
    d2.exec('CREATE TABLE stray (id INTEGER); PRAGMA user_version = 0;');
    d2.close();

    await store.start();
    const provisioner = new MemoryProvisioner(store, dir);

    await assert.rejects(
      () => provisioner.openHandle(ownerFuture),
      (err) => err?.code === 'DB_SCHEMA_UNSUPPORTED',
      'user_version=5 必须抛 DB_SCHEMA_UNSUPPORTED',
    );

    await assert.rejects(
      () => provisioner.openHandle(ownerZero),
      (err) => err?.code === 'DB_SCHEMA_UNSUPPORTED',
      '非空 user_version=0 必须抛 DB_SCHEMA_UNSUPPORTED',
    );

    await store.stop();
  } finally {
    await store.stop().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});

await test('4. 三表容量硬上限（facts 500 / episodes 500 / profile_kv 64）FIFO 淘汰与 memory_fts / retract 同步清理', async () => {
  const dir = await makeTempDir('wisp-mem-v2-cap-');
  const store = new MemoryStore();
  try {
    const ownerId = randomUUID();
    await store.start();
    const provisioner = new MemoryProvisioner(store, dir);
    const handle = await provisioner.openHandle(ownerId);

    const baseEv = 'ev-cap-root';
    await handle.append({
      kind: 'event',
      eventId: baseEv,
      sourceKind: 'ui-user',
      sourceActorId: null,
      sourceRef: {},
      payload: {},
      createdAtMs: 1000,
      disposition: 'accepted',
    });

    // 写入 505 条 facts
    for (let i = 0; i < MAX_FACTS + 5; i += 1) {
      await handle.append({
        kind: 'fact',
        factId: `fact-${String(i).padStart(4, '0')}`,
        content: `独立事实标记 ftok${String(i).padStart(4, '0')} 备忘`,
        sourceEventId: baseEv,
        sourceActorId: ownerId,
        createdAtMs: 10_000 + i,
        trustKind: 'user_statement',
        gameId: 'demo-alpha',
      });
    }

    // 写入 505 条 episodes
    for (let i = 0; i < MAX_EPISODES + 5; i += 1) {
      await handle.append({
        kind: 'episode',
        episodeId: `ep-${String(i).padStart(4, '0')}`,
        summary: `共同经历标记 etok${String(i).padStart(4, '0')} 留念`,
        gameId: 'demo-alpha',
        worldLabel: 'alpha-1',
        sessionId: 'sess-cap',
        sourceEventIds: [baseEv],
        salienceCount: 1,
        emotionTag: '开心',
        createdAtMs: 20_000 + i,
      });
    }

    // 写入 70 个不同 profile_kv key
    for (let i = 0; i < MAX_PROFILE_KV + 6; i += 1) {
      await handle.append({
        kind: 'profile_upsert',
        profileKey: `pref.item_${String(i).padStart(3, '0')}`,
        category: 'preference',
        valueText: `偏好条目 ${i}`,
        sourceEventId: baseEv,
        trustKind: 'user_statement',
        updatedAtMs: 30_000 + i,
      });
    }

    const insp = await handle.inspect();
    assert.equal(insp.counts.facts, MAX_FACTS, `facts 应截断在 ${MAX_FACTS}`);
    assert.equal(insp.counts.episodes, MAX_EPISODES, `episodes 应截断在 ${MAX_EPISODES}`);
    assert.equal(insp.counts.profile_kv, MAX_PROFILE_KV, `profile_kv 应截断在 ${MAX_PROFILE_KV}`);
    if (insp.fts5Enabled) {
      // 索引覆盖三张表：facts / episodes / profile_kv。
      //
      // 早先这条断言只算 facts + episodes —— 那时 `insertFts` 确实只有两个
      // 调用点，`profile_kv` 从没进过索引，于是记忆页签的画像分区在
      // 关键词筛选下**恒为零命中**。补上 profile 的写入路径后，
      // 不变式随之扩到三表。
      assert.equal(
        insp.ftsCount,
        MAX_FACTS + MAX_EPISODES + MAX_PROFILE_KV,
        'memory_fts 行数应与 valid facts + episodes + profile_kv 精确一致',
      );
    }

    // 最旧的 ftok0000 / etok0000 已被 FIFO 淘汰，无法命中；最新的 ftok0504 / etok0504 可命中
    const oldFactRecall = await handle.recall({ query: 'ftok0000', nowMs: 999_999_999 });
    assert.equal(oldFactRecall.matchedMemories.length, 0, '被淘汰的最旧 fact 不得在索引中命中');

    const newFactRecall = await handle.recall({ query: 'ftok0504', nowMs: 999_999_999 });
    assert.equal(newFactRecall.matchedMemories.length, 1);
    assert.equal(newFactRecall.matchedMemories[0].kind, 'fact');
    assert.equal(newFactRecall.matchedMemories[0].fact.factId, 'fact-0504');

    const oldEpRecall = await handle.recall({ query: 'etok0000', nowMs: 999_999_999 });
    assert.equal(oldEpRecall.matchedMemories.length, 0, '被淘汰的最旧 episode 不得在索引中命中');

    const newEpRecall = await handle.recall({ query: 'etok0504', nowMs: 999_999_999 });
    assert.equal(newEpRecall.matchedMemories.length, 1);
    assert.equal(newEpRecall.matchedMemories[0].kind, 'episode');
    assert.equal(newEpRecall.matchedMemories[0].episode.episodeId, 'ep-0504');

    // retract 后同步从 memory_fts 删除
    await handle.retract('fact-0504');
    const afterRetract = await handle.recall({ query: 'ftok0504', nowMs: 999_999_999 });
    assert.equal(afterRetract.matchedMemories.length, 0, 'retract 后不得再被召回');
    const inspAfter = await handle.inspect();
    if (inspAfter.fts5Enabled) {
      // 上面只撤回了一条 fact（fact-0504），索引因此少一行。
      // profile 行不受影响，仍计满 MAX_PROFILE_KV。
      assert.equal(
        inspAfter.ftsCount,
        MAX_FACTS + MAX_EPISODES + MAX_PROFILE_KV - 1,
        '撤回 fact 后索引应同步少一行',
      );
    }

    handle.revoke();
    await store.stop();
  } finally {
    await store.stop().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});

await test('5. 无 FTS5 降级路径（WISP_MEMORY_DISABLE_FTS5=1）：仍可正常启动、写入与中文 2-gram 排序召回', async () => {
  const dir = await makeTempDir('wisp-mem-v2-nofts-');
  const prevEnv = process.env['WISP_MEMORY_DISABLE_FTS5'];
  process.env['WISP_MEMORY_DISABLE_FTS5'] = '1';
  const store = new MemoryStore();
  try {
    const info = await store.start();
    assert.equal(info.fts5Available, false, '显式禁用 FTS5 时探针应报告 false');

    const ownerId = randomUUID();
    const provisioner = new MemoryProvisioner(store, dir);
    const handle = await provisioner.openHandle(ownerId);

    const insp = await handle.inspect();
    assert.equal(insp.userVersion, 4);
    assert.equal(insp.fts5Enabled, false);

    await handle.append({
      kind: 'event',
      eventId: 'ev-fb-1',
      sourceKind: 'ui-user',
      sourceActorId: null,
      sourceRef: {},
      payload: {},
      createdAtMs: 1000,
      disposition: 'accepted',
    });
    await handle.append({
      kind: 'fact',
      factId: 'fb-low-hit',
      content: '天气晴朗的时候喜欢去公园散步',
      sourceEventId: 'ev-fb-1',
      sourceActorId: ownerId,
      createdAtMs: 5000,
      trustKind: 'user_statement',
    });
    await handle.append({
      kind: 'fact',
      factId: 'fb-high-hit',
      content: '周末常在海边咖啡馆听海浪写手账',
      sourceEventId: 'ev-fb-1',
      sourceActorId: ownerId,
      createdAtMs: 2000,
      trustKind: 'user_statement',
    });

    const res = await handle.recall({ query: '海边咖啡馆手账', nowMs: 10_000 });
    assert.ok(res.matchedMemories.length >= 1, '降级路径应命中中文 2-gram');
    assert.equal(res.matchedMemories[0].kind, 'fact');
    assert.equal(res.matchedMemories[0].fact.factId, 'fb-high-hit');

    handle.revoke();
    await store.stop();
  } finally {
    if (prevEnv === undefined) delete process.env['WISP_MEMORY_DISABLE_FTS5'];
    else process.env['WISP_MEMORY_DISABLE_FTS5'] = prevEnv;
    await store.stop().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});

await test('6. v2 老库事务迁移至 v3 并支持 reflection 表与 insight FTS 同步', async () => {
  const dir = await makeTempDir('wisp-mem-v3-mig-');
  const store = new MemoryStore();
  try {
    const ownerId = randomUUID();
    const dbPath = MemoryProvisioner.ownerDbPath(dir, ownerId);
    await mkdir(join(dir, 'entities', ownerId), { recursive: true });
    // 构建标准 v2 库
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA foreign_keys = ON;
        CREATE TABLE owner_meta (id INTEGER PRIMARY KEY CHECK (id = 1), owner_id TEXT NOT NULL, schema_version INTEGER NOT NULL);
        CREATE TABLE events (event_id TEXT PRIMARY KEY, source_kind TEXT NOT NULL, source_actor_id TEXT, source_ref_json TEXT NOT NULL, payload_json TEXT NOT NULL, created_at_ms INTEGER NOT NULL, disposition TEXT NOT NULL);
        CREATE TABLE turns (turn_id TEXT PRIMARY KEY, event_id TEXT NOT NULL REFERENCES events(event_id), role TEXT NOT NULL CHECK (role IN ('user', 'assistant')), content TEXT NOT NULL, created_at_ms INTEGER NOT NULL, request_id TEXT, turn_kind TEXT NOT NULL DEFAULT 'chat' CHECK (turn_kind IN ('chat', 'body_event', 'play_event')));
        CREATE TABLE facts (fact_id TEXT PRIMARY KEY, content TEXT NOT NULL, source_event_id TEXT NOT NULL REFERENCES events(event_id), source_actor_id TEXT NOT NULL, created_at_ms INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'valid' CHECK (status IN ('valid', 'corrected', 'retracted')), trust_kind TEXT NOT NULL CHECK (trust_kind IN ('user_statement', 'self_observation', 'peer_statement')), game_id TEXT);
        CREATE TABLE episodes (episode_id TEXT PRIMARY KEY, summary TEXT NOT NULL, game_id TEXT, world_label TEXT, session_id TEXT NOT NULL, source_event_ids_json TEXT NOT NULL, salience_count INTEGER NOT NULL DEFAULT 0 CHECK (salience_count >= 0), emotion_tag TEXT, created_at_ms INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'valid' CHECK (status IN ('valid', 'retracted')));
        CREATE TABLE profile_kv (profile_key TEXT PRIMARY KEY, category TEXT NOT NULL CHECK (category IN ('preference', 'play_style', 'schedule', 'taboo', 'relationship')), value_text TEXT NOT NULL, source_event_id TEXT NOT NULL REFERENCES events(event_id), trust_kind TEXT NOT NULL CHECK (trust_kind IN ('user_statement', 'self_observation', 'peer_statement')), updated_at_ms INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'valid' CHECK (status IN ('valid', 'retracted')));
        PRAGMA user_version = 2;
      `);
      db.prepare('INSERT INTO owner_meta (id, owner_id, schema_version) VALUES (1, ?, 2)').run(ownerId);
      db.prepare('INSERT INTO events VALUES (?, ?, ?, ?, ?, ?, ?)').run(
        'ev-v2-1', 'ui-user', null, '{}', '{}', 2000, 'accepted',
      );
      db.prepare('INSERT INTO facts VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
        'fact-v2-1', '晚上喜欢看星星', 'ev-v2-1', ownerId, 2001, 'valid', 'user_statement', null,
      );
    } finally {
      db.close();
    }

    await store.start();
    const provisioner = new MemoryProvisioner(store, dir);
    let handle = await provisioner.openHandle(ownerId);
    const insp1 = await handle.inspect();
    assert.equal(insp1.userVersion, 4, 'v2 库应升级为 user_version=4');
    assert.equal(insp1.counts.facts, 1, 'v2 原有 facts 保留');

    await handle.upsertReflectionExperiment({
      expId: 'exp-mig-1',
      domain: 'game:minecraft',
      slot: 'combat_engage',
      name: '先拉侧翼',
      version: 1,
      matcher: { entityTypes: ['skeleton'] },
      specificity: 100,
      artifactRef: { kind: 'tactic', strategyId: 'flank' },
      rationale: '避免正面吃箭',
      status: 'testing',
      minTrials: 10,
      nowMs: 3000,
    });
    await handle.recordReflectionTrial({
      trialId: 'trl-mig-1',
      expId: 'exp-mig-1',
      domain: 'game:minecraft',
      slot: 'combat_engage',
      context: { foeKey: 'skeleton' },
      outcome: 'success',
      metrics: { damageTaken: 2, durationMs: 3200 },
      timelineText: '侧身躲箭后近身解决',
      recordedAtMs: 3100,
    });
    const savedInsight = await handle.upsertReflectionInsight({
      insightId: 'ins-mig-1',
      scope: 'game:minecraft',
      kind: 'strategy',
      situation: '遇到持弓骷髅',
      content: '先横向绕近再贴身，比正面硬冲少掉血。',
      nowMs: 3200,
    });
    assert.equal(savedInsight.insight.status, 'valid');

    const insp2 = await handle.inspect();
    if (insp2.fts5Enabled) {
      assert.equal(insp2.ftsCount, 2, 'valid fact + valid insight 应各有一条 FTS');
    }

    await handle.retireReflectionInsight({ insightId: 'ins-mig-1', nowMs: 3300 });
    const insp3 = await handle.inspect();
    if (insp3.fts5Enabled) {
      assert.equal(insp3.ftsCount, 1, 'retire 后应从 FTS 剔除 insight');
    }

    handle.revoke();
    await store.stop();

    // 重新打开验证 FTS reconcile 一致性
    const store2 = new MemoryStore();
    await store2.start();
    const prov2 = new MemoryProvisioner(store2, dir);
    const handle2 = await prov2.openHandle(ownerId);
    const exps = await handle2.listReflectionExperiments({ domain: 'game:minecraft' });
    const trials = await handle2.queryReflectionTrials({ domain: 'game:minecraft' });
    assert.equal(exps.length, 1);
    assert.equal(trials.length, 1);
    const inspReopen = await handle2.inspect();
    if (inspReopen.fts5Enabled) {
      assert.equal(inspReopen.ftsCount, 1);
    }
    handle2.revoke();
    await store2.stop();
  } finally {
    await store.stop().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});

await test('8. v3 库原地迁移 v4 回填 reflection_experiment_refs，且 FIFO 淘汰不影响层 2', async () => {
  const dir = await makeTempDir('wisp-mem-v3-mig-');
  const store = new MemoryStore();
  try {
    const ownerId = randomUUID();
    const dbPath = MemoryProvisioner.ownerDbPath(dir, ownerId);
    await mkdir(join(dir, 'entities', ownerId), { recursive: true });
    const db = new DatabaseSync(dbPath);
    const legacyLongText = `v3-full-trajectory:${'T'.repeat(900)}`;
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
        CREATE TABLE reflection_insights (insight_id TEXT PRIMARY KEY, scope TEXT NOT NULL, kind TEXT NOT NULL, situation TEXT NOT NULL, content TEXT NOT NULL, plugin_version TEXT, source_event_ids_json TEXT NOT NULL, status TEXT NOT NULL, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL);
        PRAGMA user_version = 3;
      `);
      db.prepare('INSERT INTO owner_meta (id, owner_id, schema_version) VALUES (1, ?, 3)').run(ownerId);
      db.prepare('INSERT INTO reflection_experiments VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        'exp-v3-legacy', 'game:minecraft', 'combat_engage', 'v3旧战术', 1, '{}', 0, null, 'legacy', 'testing', 10, null, 1000, 1000,
      );
      db.prepare('INSERT INTO reflection_trials VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        'trl-v3-1', 'exp-v3-legacy', 'game:minecraft', 'combat_engage', '{"foeKey":"zombie"}', 'success', '{"damageTaken":3}', legacyLongText, null, 1100,
      );
    } finally {
      db.close();
    }

    await store.start();
    const prov = new MemoryProvisioner(store, dir);
    const handle = await prov.openHandle(ownerId);
    const insp = await handle.inspect();
    assert.equal(insp.userVersion, 4);
    assert.equal(insp.counts.reflection_trials, 1);
    assert.equal(insp.counts.reflection_experiment_refs, 1);

    const refs = await handle.listReflectionExperimentReferences({ domain: 'game:minecraft', expId: 'exp-v3-legacy' });
    assert.equal(refs.length, 1);
    assert.equal(refs[0].totalTrials, 1);
    assert.equal(refs[0].referenceTrials[0].timelineText, legacyLongText);

    // 用 maxLiveTrials=2 连续插入 3 条另一实验，把 trl-v3-1 从层 1 FIFO 挤掉，验证层 2 依然保留 exp-v3-legacy
    for (let i = 0; i < 3; i += 1) {
      await handle.recordReflectionTrial({
        trialId: `trl-push-${i}`,
        expId: 'exp-v4-other',
        domain: 'game:minecraft',
        slot: 'combat_assist',
        context: { foeKey: 'skeleton' },
        outcome: 'failure',
        metrics: { damageTaken: 5 },
        timelineText: `push-${i}`,
        recordedAtMs: 2000 + i,
        maxLiveTrials: 2,
      });
    }
    const live = await handle.queryReflectionTrials({ domain: 'game:minecraft', limit: 20 });
    assert.equal(live.length, 2);
    assert.equal(live.some((t) => t.expId === 'exp-v3-legacy'), false);

    const refsAfter = await handle.listReflectionExperimentReferences({ domain: 'game:minecraft', expId: 'exp-v3-legacy' });
    assert.equal(refsAfter.length, 1);
    assert.equal(refsAfter[0].totalTrials, 1);
    assert.equal(refsAfter[0].referenceTrials[0].timelineText, legacyLongText);

    handle.revoke();
    await store.stop();
  } finally {
    await store.stop().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});

console.log(`\n结果：${passed} 通过，${failed} 失败`);
if (failed > 0) process.exit(1);
