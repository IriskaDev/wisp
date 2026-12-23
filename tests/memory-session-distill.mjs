/**
 * C52：游玩高光缓冲、异步记忆提炼（主动离场 / 被动断线 / 长局分段）、
 * 防空跑门控、强溯源校验、防自评分、幂等防重、迟到丢弃与最低优先级调度。
 */

import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Kernel } from '../dist/kernel/kernel.js';
import { PlayBroker } from '../dist/play/broker.js';
import { PlaySaveStore } from '../dist/play/save-store.js';
import { UserPresence } from '../dist/play/presence.js';
import { WorldNotesStore } from '../dist/play/world-notes.js';
import {
  SessionMemoryBuffer,
  MAX_BUFFER_ITEMS,
  deriveTrustKindForItem,
  captureCommittedTurnForSessionBuffer,
} from '../dist/memory/session-buffer.js';
import {
  SessionDistiller,
  buildDistillPrompt,
  parseDistillOutput,
  resolveSentEventSource,
  DISTILL_SCHEMA_VERSION,
} from '../dist/memory/distiller.js';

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

/**
 * 最小 Cordis 形态的 joinable（`PlayJoinablePlugin`）。
 *
 * 只填 broker 真正会读的字段：`pluginId` / `gameId` / `displayName` /
 * `active` / `saveKey` / 两个 schema。不经过旧协议固件，
 * 因此这里没有 `wisp-plugin/2` / `wisp-hsm/2` 之类已退役的 manifest 字段。
 */
function makeJoinable(pluginId, gameId, saveKey) {
  return {
    pluginId,
    pluginInstanceId: `inst-${pluginId}`,
    gameId,
    displayName: gameId,
    active: true,
    saveKey,
    addressSchema: {
      type: 'object',
      additionalProperties: true,
      properties: { host: { type: 'string' } },
      required: [],
    },
    identitySchema: {
      type: 'object',
      additionalProperties: false,
      properties: { username: { type: 'string' } },
      required: ['username'],
    },
  };
}

function makeFacade(joinables) {
  return {
    listJoinable: () => joinables,
    bindBody: async ({ entityId, pluginId }) => ({
      ok: true,
      bodyId: `body-${pluginId}-${entityId.slice(0, 6)}`,
      connected: true,
      connectError: null,
    }),
    unbindBody: async () => {},
    bindingsOf: () => [],
    isBindingLive: () => true,
    validateAddress: () => ({ ok: true }),
    onLifecycle: () => () => {},
  };
}

function runtimeGetterOf(kernel) {
  return (entityId) => {
    const rt = kernel.entityManager().get(entityId);
    const entry = kernel.state.entities[entityId];
    if (rt === undefined || entry === undefined) return null;
    const policy = kernel.requirePolicy();
    return {
      config: rt.config,
      persona: rt.persona,
      handle: rt.handle,
      status: entry.status,
      stamp: {
        bootId: kernel.bootId,
        entityId,
        runEpoch: entry.runEpoch,
        controlEpoch: entry.controlEpoch,
        configVersion: rt.config.configVersion,
        personaFingerprint: rt.config.persona.fingerprint,
        session: null,
      },
      entityPolicy: policy.entities[entityId] ?? policy.entityDefaults,
    };
  };
}

async function seedPersistedEvents(handle, specs) {
  for (const sp of specs) {
    await handle.append({
      kind: 'event',
      eventId: sp.eventId,
      sourceKind: sp.sourceKind,
      sourceActorId: sp.sourceActorId ?? null,
      sourceRef: { via: 'test' },
      payload: {},
      createdAtMs: sp.timestampMs,
      disposition: 'accepted',
    });
  }
}

const BASE_PERSONA = {
  identity: '你是测试同伴。',
  conduct: '遇到不明确的地方要先追问确认。',
  speechStyle: '自然简洁。如果不清楚，请先问一句：“你指的是哪个目标或哪条安排呢？”',
  relationships: '',
};

console.log('=== C52 memory-session-distill ===');

await test('1. parseDistillOutput 严格拒绝自评分字段，同时对无害冗余/可归并类别/轻微超限与超长数组做容错兼容', async () => {
  const withImportance = parseDistillOutput(
    JSON.stringify({
      schemaVersion: DISTILL_SCHEMA_VERSION,
      episodes: [{ summary: '一起通关', sourceEventIds: ['ev-1'], importance: 0.9 }],
      profileUpdates: [],
      worldNotes: [],
    }),
  );
  assert.equal(withImportance.ok, false, '应拒绝 episodes.importance');

  const withSalience = parseDistillOutput(
    JSON.stringify({
      schemaVersion: DISTILL_SCHEMA_VERSION,
      episodes: [{ summary: '一起通关', sourceEventIds: ['ev-1'], salienceCount: 3 }],
      profileUpdates: [],
      worldNotes: [],
    }),
  );
  assert.equal(withSalience.ok, false, '应拒绝 episodes.salienceCount');

  const withConfidence = parseDistillOutput(
    JSON.stringify({
      schemaVersion: DISTILL_SCHEMA_VERSION,
      episodes: [],
      profileUpdates: [
        {
          key: 'pref.pace',
          category: 'preference',
          value: '慢节奏',
          sourceEventId: 'ev-1',
          confidence: 0.8,
        },
      ],
      worldNotes: [],
    }),
  );
  assert.equal(withConfidence.ok, false, '应拒绝 profileUpdates.confidence');

  const withTrustKind = parseDistillOutput(
    JSON.stringify({
      schemaVersion: DISTILL_SCHEMA_VERSION,
      episodes: [],
      profileUpdates: [
        {
          key: 'pref.pace',
          category: 'preference',
          value: '慢节奏',
          sourceEventId: 'ev-1',
          trustKind: 'user_statement',
        },
      ],
      worldNotes: [],
    }),
  );
  assert.equal(withTrustKind.ok, false, '应拒绝 profileUpdates.trustKind');

  const tooManyEpisodes = parseDistillOutput(
    JSON.stringify({
      schemaVersion: DISTILL_SCHEMA_VERSION,
      episodes: [
        { summary: 'a', sourceEventIds: ['e1'] },
        { summary: 'b', sourceEventIds: ['e2'] },
        { summary: 'c', sourceEventIds: ['e3'] },
        { summary: 'd', sourceEventIds: ['e4'] },
      ],
      profileUpdates: [],
      worldNotes: [],
    }),
  );
  assert.equal(tooManyEpisodes.ok, true, 'episodes 超过 3 条应截断保留前 3 条');
  assert.equal(tooManyEpisodes.output.episodes.length, 3);
  assert.ok((tooManyEpisodes.warnings?.length ?? 0) > 0);

  const extraFieldsAndAliases = parseDistillOutput(
    JSON.stringify({
      episodes: [
        { id: 'ep-temp-1', summary: '字'.repeat(180), emotionTag: '喜悦'.repeat(20), sourceEventIds: ['E1'] },
      ],
      profileUpdates: [
        { key: 'communication.tone', category: 'communication', value: '好'.repeat(220), sourceEventId: 'E1' },
        { key: 'bad.cat', category: 'completely_unknown_cat', value: '应仅跳过本条', sourceEventId: 'E1' },
      ],
      worldNotes: [
        {
          key: 'bases/main_house',
          action: 'upsert',
          value: '屋'.repeat(260),
          sourceEventId: 'E2',
          valueNote: null,
          category: 'base',
        },
        {
          key: 'containers/chest_1',
          action: 'upsert',
          value: '放了铁锭',
          sourceEventIds: ['E3'],
          value_note: '',
        },
      ],
    }),
  );
  assert.equal(extraFieldsAndAliases.ok, true, '无害冗余字段/缺省schemaVersion/可归并类别/轻微超限不应整批拒收');
  assert.equal(extraFieldsAndAliases.output.schemaVersion, DISTILL_SCHEMA_VERSION);
  assert.equal(extraFieldsAndAliases.output.episodes.length, 1);
  assert.equal([...extraFieldsAndAliases.output.episodes[0].summary].length, 160);
  assert.equal([...extraFieldsAndAliases.output.episodes[0].emotionTag].length, 32);
  assert.equal(extraFieldsAndAliases.output.profileUpdates.length, 1, '未知 category 仅跳过该条，保留同批有效条目');
  assert.equal(extraFieldsAndAliases.output.profileUpdates[0].category, 'preference');
  assert.equal([...extraFieldsAndAliases.output.profileUpdates[0].value].length, 200);
  assert.equal(extraFieldsAndAliases.output.worldNotes.length, 2);
  assert.equal([...extraFieldsAndAliases.output.worldNotes[0].value].length, 240);
});

await test('2. SessionMemoryBuffer 上限 60 条按优先级保留高显著项，且支持 25 分钟 + 20 条长局分段检查点', async () => {
  const buf = new SessionMemoryBuffer();
  const startMs = 1_700_000_000_000;
  buf.startSession({
    entityId: 'e1',
    pluginId: 'p1',
    gameId: 'game-a',
    saveKey: 'p-0123456789abcdef',
    worldKey: 'w-1',
    worldLabel: '世界一',
    startedAtMs: startMs,
  });

  // 塞入 1 条 milestone + 70 条普通低显著项 → 总量卡在 60 且 milestone 绝不被裁
  buf.record('e1', {
    eventId: 'ev-milestone',
    sourceKind: 'observation',
    sourceActorId: null,
    text: '里程碑事件',
    timestampMs: startMs + 1,
    salience: 'high',
    memoryHint: 'milestone',
  });
  for (let i = 0; i < 70; i += 1) {
    buf.record('e1', {
      eventId: `ev-norm-${i}`,
      sourceKind: 'observation',
      sourceActorId: null,
      text: `普通记录 ${i}`,
      timestampMs: startMs + 100 + i,
      salience: 'normal',
    });
  }
  const peeked = buf.peekItems('e1');
  assert.equal(peeked.length, MAX_BUFFER_ITEMS);
  assert.ok(peeked.some((it) => it.eventId === 'ev-milestone'), 'milestone 必须保留');

  // 24 分钟未到检查点，25 分钟到达后抽出 batchIndex=0 且清空缓冲保留会话
  assert.equal(buf.drainCheckpoint('e1', startMs + 24 * 60_000), null);
  const cp0 = buf.drainCheckpoint('e1', startMs + 25 * 60_000);
  assert.ok(cp0 !== null);
  assert.equal(cp0.batchIndex, 0);
  assert.equal(cp0.reason, 'checkpoint');
  assert.equal(cp0.items.length, MAX_BUFFER_ITEMS);
  assert.equal(buf.peekItems('e1').length, 0);

  // 继续记录 3 条后离场，batchIndex 推进至 1
  for (let i = 0; i < 3; i += 1) {
    buf.record('e1', {
      eventId: `ev-after-${i}`,
      sourceKind: 'external-player',
      sourceActorId: 'user',
      text: `离场前对话 ${i}`,
      timestampMs: startMs + 26 * 60_000 + i,
      salience: 'normal',
      isSpeech: true,
    });
  }
  const endBatch = buf.endSession('e1', startMs + 27 * 60_000, 'leave');
  assert.ok(endBatch !== null);
  assert.equal(endBatch.batchIndex, 1);
  assert.equal(endBatch.reason, 'leave');
  assert.equal(endBatch.items.length, 3);
});

await test('3. 主动 performLeave / 被动断线触发提炼、客观 salienceCount 与 trustKind、worldNotes 隔离、防空跑与幂等', async () => {
  const dir = await makeTempDir('wisp-mem-distill-flow-');
  const kernel = new Kernel({
    dataDir: dir,
    stubMode: 'respond',
    testMode: true,
    limitsOverride: {
      global: { requestsPerMinute: 60, requestsPerHour: 200, maxConcurrent: 4 },
      entityDefaults: { requestsPerMinute: 60, requestsPerHour: 200, maxConcurrent: 2 },
    },
  });
  try {
    await kernel.start();
    const ent = await kernel.createEntity({ displayName: 'DistillWisp', persona: BASE_PERSONA });
    const rt = kernel.entityManager().require(ent.id);

    const saveKey = 'p-1111222233334444';
    const joinable = makeJoinable('p-alpha', 'alpha-game', saveKey);
    const saves = new PlaySaveStore({ dataDir: dir });
    const presence = new UserPresence({ dataDir: dir });
    const worldNotes = new WorldNotesStore({ dataDir: dir });
    const buffer = new SessionMemoryBuffer();
    const distiller = new SessionDistiller({
      scheduler: kernel.scheduler,
      fence: kernel.fence(),
      gate: kernel.gate(),
      worldNotes,
      getEntityRuntime: runtimeGetterOf(kernel),
    });

    const distillPromises = [];
    const broker = new PlayBroker({
      facade: makeFacade([joinable]),
      saves,
      presence,
      now: () => Date.now(),
      entityDisplayName: () => 'DistillWisp',
      onSessionStart: async (ev) => {
        buffer.startSession({
          entityId: ev.entityId,
          pluginId: ev.pluginId,
          gameId: ev.gameId,
          saveKey: ev.saveKey,
          worldKey: ev.worldKey,
          worldLabel: ev.worldLabel,
          startedAtMs: ev.atMs,
        });
        await worldNotes.preload(ev.entityId, ev.saveKey, ev.worldKey);
      },
      onSessionEnd: (ev) => {
        const batch = buffer.endSession(ev.entityId, ev.atMs, ev.trigger);
        if (batch !== null) {
          distillPromises.push(distiller.distillBatch(batch));
        }
      },
    });

    // (a) 主动加入并写入 3 条真实落库事件（含 2 条高显著：high + reflex）
    const joined = await broker.joinByAddress(ent.id, {
      pluginId: 'p-alpha',
      address: { host: 'alpha.local' },
    });
    assert.equal(joined.ok, true);

    const baseTs = Date.now();
    const evList = [
      {
        eventId: 'ev-d1',
        sourceKind: 'external-player',
        sourceActorId: 'Alice',
        text: '我们一起把北部信号塔修好吧',
        timestampMs: baseTs + 1,
        salience: 'normal',
        isSpeech: true,
      },
      {
        eventId: 'ev-d2',
        sourceKind: 'observation',
        sourceActorId: null,
        text: '风暴来袭，能源过载预警',
        timestampMs: baseTs + 2,
        salience: 'high',
        memoryHint: 'highlight',
      },
      {
        eventId: 'ev-d3',
        sourceKind: 'observation',
        sourceActorId: null,
        text: '身体自动反应：紧急撤离掩体',
        timestampMs: baseTs + 3,
        salience: 'high',
        isReflex: true,
      },
    ];
    await seedPersistedEvents(rt.handle, evList);
    for (const item of evList) buffer.record(ent.id, item);

    kernel.primaryStub.setScript([
      {
        schemaVersion: DISTILL_SCHEMA_VERSION,
        episodes: [
          {
            summary: '在风暴预警下紧急撤离掩体并修好了北部信号塔',
            emotionTag: '惊险',
            sourceEventIds: ['ev-d1', 'ev-d2', 'ev-d3'],
          },
        ],
        profileUpdates: [
          {
            key: 'play_style.teamwork',
            category: 'play_style',
            value: '喜欢分工协作修复关键设施',
            sourceEventId: 'ev-d1',
          },
        ],
        worldNotes: [
          {
            key: 'tower.north',
            action: 'upsert',
            value: '北部信号塔备用线路位于二层东侧',
          },
        ],
      },
    ]);

    const left = await broker.performLeave(ent.id, { reason: '休息一会' });
    assert.equal(left.ok, true);
    assert.equal(distillPromises.length, 1);
    const outcome1 = await distillPromises[0];
    assert.equal(outcome1.ok, true);
    assert.equal(outcome1.status, 'committed');
    assert.equal(outcome1.episodesWritten, 1);
    assert.equal(outcome1.profileUpdated, 1);
    assert.equal(outcome1.worldNotesUpdated, 1);

    // 验证落库结果：客观 salienceCount === 2（ev-d2 + ev-d3），external-player 不得提权为 user_statement（应为 self_observation），worldNotes 不在 memory.db
    const recalled = await rt.handle.recall({ query: '备用线路', nowMs: Date.now() + 1000 });
    assert.equal(recalled.recentEpisodes.length, 1);
    assert.equal(recalled.recentEpisodes[0].salienceCount, 2, 'salience_count 必须由内核按高显著/反射事件客观计数');
    assert.equal(recalled.profile.length, 1);
    assert.equal(recalled.profile[0].profileKey, 'play_style.teamwork');
    assert.equal(recalled.profile[0].trustKind, 'self_observation');
    assert.equal(recalled.matchedMemories.length, 0, 'worldNotes 严禁写入 memory.db');

    const storedNotes = await worldNotes.list(ent.id, saveKey, joined.worldKey);
    assert.equal(storedNotes.length, 1);
    assert.equal(storedNotes[0].key, 'tower.north');

    // 验证账本落账为 memory-distill
    const distillReserves = kernel.ledger
      .snapshot()
      .reserves.filter((r) => r.taskType === 'memory-distill');
    assert.equal(distillReserves.length, 1, '提炼调用必须记入 QuotaLedger 且 taskType=memory-distill');

    // (b) 幂等性：重复提交同批次不重复调 LLM、不重复落库
    const beforeCalls = kernel.primaryStub.invokeCount;
    const dupBatch = {
      entityId: ent.id,
      sessionId: recalled.recentEpisodes[0].sessionId,
      batchIndex: 0,
      pluginId: 'p-alpha',
      gameId: 'alpha-game',
      saveKey,
      worldKey: joined.worldKey,
      worldLabel: 'alpha.local',
      startedAtMs: baseTs,
      endedAtMs: baseTs + 5000,
      reason: 'leave',
      items: evList,
    };
    const dupRes = await distiller.distillBatch(dupBatch);
    assert.equal(dupRes.status, 'skipped-duplicate');
    assert.equal(kernel.primaryStub.invokeCount, beforeCalls);

    // (c) 防空跑门控：少于 3 条直接跳过 LLM
    const joined2 = await broker.performJoin(ent.id, {
      offerId: 'rejoin-2',
      pluginId: 'p-alpha',
      saveKey,
      worldKey: joined.worldKey,
      replaceCurrent: false,
      bypassCooldown: true,
    });
    assert.equal(joined2.ok, true);
    buffer.record(ent.id, { ...evList[0], eventId: 'ev-d1' });
    const left2 = await broker.performLeave(ent.id, { reason: '短暂看一眼' });
    assert.equal(left2.ok, true);
    const outcome2 = await distillPromises[1];
    assert.equal(outcome2.status, 'skipped-too-few');
    assert.equal(kernel.primaryStub.invokeCount, beforeCalls, '少于 3 条不得调用模型');

    // (d) 被动断线（onBodyEvent('lost')）同样触发提炼
    const joined3 = await broker.performJoin(ent.id, {
      offerId: 'rejoin-3',
      pluginId: 'p-alpha',
      saveKey,
      worldKey: joined.worldKey,
      replaceCurrent: false,
      bypassCooldown: true,
    });
    assert.equal(joined3.ok, true);
    for (const item of evList) buffer.record(ent.id, item);
    kernel.primaryStub.setScript([
      {
        schemaVersion: DISTILL_SCHEMA_VERSION,
        episodes: [
          {
            summary: '断线前一起整理了应急物资',
            emotionTag: null,
            sourceEventIds: ['ev-d1'],
          },
        ],
        profileUpdates: [],
        worldNotes: [],
      },
    ]);
    const lostRes = await broker.onBodyEvent({
      entityId: ent.id,
      pluginId: 'p-alpha',
      kind: 'lost',
    });
    assert.equal(lostRes.changed, true);
    const outcome3 = await distillPromises[2];
    assert.equal(outcome3.status, 'committed');
    assert.equal(outcome3.episodesWritten, 1);

    await kernel.stop();
  } finally {
    await kernel.stop().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});

await test('4. 全部来源伪造拒收零落库；部分伪造或单条 episode-only 画像则仅过滤坏条目，保留有效记忆落库', async () => {
  const dir = await makeTempDir('wisp-mem-distill-forge-');
  const kernel = new Kernel({ dataDir: dir, stubMode: 'respond', testMode: true });
  try {
    await kernel.start();
    const ent = await kernel.createEntity({ displayName: 'GuardWisp', persona: BASE_PERSONA });
    const rt = kernel.entityManager().require(ent.id);

    const nowMs = Date.now();
    const items = [
      { eventId: 'ev-real-1', sourceKind: 'external-player', sourceActorId: 'U', text: 'A', timestampMs: nowMs, salience: 'normal', isSpeech: true },
      { eventId: 'ev-real-2', sourceKind: 'observation', sourceActorId: null, text: 'B', timestampMs: nowMs + 1, salience: 'high' },
      { eventId: 'ev-real-self', sourceKind: 'self', sourceActorId: null, text: 'C', timestampMs: nowMs + 2, salience: 'normal' },
    ];
    await seedPersistedEvents(rt.handle, items);

    const worldNotes = new WorldNotesStore({ dataDir: dir });
    const distiller = new SessionDistiller({
      scheduler: kernel.scheduler,
      fence: kernel.fence(),
      gate: kernel.gate(),
      worldNotes,
      getEntityRuntime: runtimeGetterOf(kernel),
    });

    // (a) 全部来源伪造且无其它有效项 → rejected-provenance，零落库
    kernel.primaryStub.setScript([
      {
        schemaVersion: DISTILL_SCHEMA_VERSION,
        episodes: [
          {
            summary: '完全捏造的高光事件',
            emotionTag: null,
            sourceEventIds: ['ev-forged-999'],
          },
        ],
        profileUpdates: [],
        worldNotes: [],
      },
    ]);

    const res = await distiller.distillBatch({
      entityId: ent.id,
      sessionId: 'sess-forge-all',
      batchIndex: 0,
      pluginId: 'p-x',
      gameId: 'g-x',
      saveKey: 'p-aaaaaaaaaaaaaaaa',
      worldKey: 'w-1',
      worldLabel: 'W1',
      startedAtMs: nowMs,
      endedAtMs: nowMs + 1000,
      reason: 'leave',
      items,
    });
    assert.equal(res.ok, false);
    assert.equal(res.status, 'rejected-provenance');

    const insp0 = await rt.handle.inspect();
    assert.equal(insp0.counts.episodes, 0, '全伪造来源必须零落库');
    assert.equal(insp0.counts.profile_kv, 0);

    // (b) 同一 episode 混入 1 个真来源 + 1 个伪造来源 → 过滤掉伪造来源并落库有效部分
    kernel.primaryStub.setScript([
      {
        schemaVersion: DISTILL_SCHEMA_VERSION,
        episodes: [
          {
            summary: '部分真来源的高光事件',
            emotionTag: null,
            sourceEventIds: ['ev-real-1', 'ev-forged-999'],
          },
        ],
        profileUpdates: [
          {
            key: 'pref.self_only',
            category: 'preference',
            value: '不应落库',
            sourceEventId: 'ev-real-self',
          },
        ],
        worldNotes: [{ key: 'bases/main', action: 'upsert', value: '有效世界笔记不应陪葬' }],
      },
    ]);
    const partialRes = await distiller.distillBatch({
      entityId: ent.id,
      sessionId: 'sess-forge-partial',
      batchIndex: 0,
      pluginId: 'p-x',
      gameId: 'g-x',
      saveKey: 'p-aaaaaaaaaaaaaaaa',
      worldKey: 'w-1',
      worldLabel: 'W1',
      startedAtMs: nowMs,
      endedAtMs: nowMs + 2000,
      reason: 'leave',
      items,
    });
    assert.equal(partialRes.ok, true);
    assert.equal(partialRes.status, 'committed');
    assert.equal(partialRes.episodesWritten, 1);
    assert.equal(partialRes.profileUpdated, 0, 'episode-only 来源的 profileUpdate 应单条跳过');
    assert.equal(partialRes.worldNotesUpdated, 1, '同批有效 worldNotes 不应被连坐丢弃');

    const recalled = await rt.handle.recall({ query: '', maxFacts: 0 });
    assert.equal(recalled.recentEpisodes.length, 1);
    assert.deepEqual(recalled.recentEpisodes[0]?.sourceEventIds, ['ev-real-1'], '伪造 ID 必须被剔除，绝不入库');

    await kernel.stop();
  } finally {
    await kernel.stop().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});

await test('5. 急停与实体删除期间迟到的提炼结果一律丢弃且零写入', async () => {
  const dir = await makeTempDir('wisp-mem-distill-stale-');
  const kernel = new Kernel({ dataDir: dir, stubMode: 'respond', testMode: true });
  try {
    await kernel.start();
    const entHalt = await kernel.createEntity({ displayName: 'HaltWisp', persona: BASE_PERSONA });
    const entDel = await kernel.createEntity({ displayName: 'DelWisp', persona: BASE_PERSONA });
    const rtHalt = kernel.entityManager().require(entHalt.id);
    const rtDel = kernel.entityManager().require(entDel.id);

    const nowMs = Date.now();
    const makeItems = (prefix) => [
      { eventId: `${prefix}-1`, sourceKind: 'external-player', sourceActorId: 'U', text: '一', timestampMs: nowMs, salience: 'normal', isSpeech: true },
      { eventId: `${prefix}-2`, sourceKind: 'observation', sourceActorId: null, text: '二', timestampMs: nowMs + 1, salience: 'high' },
      { eventId: `${prefix}-3`, sourceKind: 'observation', sourceActorId: null, text: '三', timestampMs: nowMs + 2, salience: 'normal' },
    ];
    const itemsH = makeItems('ev-h');
    const itemsD = makeItems('ev-d');
    await seedPersistedEvents(rtHalt.handle, itemsH);
    await seedPersistedEvents(rtDel.handle, itemsD);

    const worldNotes = new WorldNotesStore({ dataDir: dir });
    const distiller = new SessionDistiller({
      scheduler: kernel.scheduler,
      fence: kernel.fence(),
      gate: kernel.gate(),
      worldNotes,
      getEntityRuntime: runtimeGetterOf(kernel),
    });

    // (a) 实体 mark-deleting 期间迟到
    kernel.primaryStub.setScript([
      {
        schemaVersion: DISTILL_SCHEMA_VERSION,
        episodes: [{ summary: '迟到删除', sourceEventIds: ['ev-d-1'] }],
        profileUpdates: [],
        worldNotes: [{ key: 'note.late', action: 'upsert', value: '不应写入' }],
      },
    ]);
    const barrierDel = kernel.primaryStub.armBarrier();
    const pDel = distiller.distillBatch({
      entityId: entDel.id,
      sessionId: 'sess-del',
      batchIndex: 0,
      pluginId: 'p-x',
      gameId: 'g-x',
      saveKey: 'p-bbbbbbbbbbbbbbbb',
      worldKey: 'w-del',
      worldLabel: 'W-Del',
      startedAtMs: nowMs,
      endedAtMs: nowMs + 1000,
      reason: 'leave',
      items: itemsD,
    });
    // 等待进入 gateway
    while (kernel.primaryStub.inFlightCount === 0) {
      await new Promise((r) => setTimeout(r, 10));
    }
    await kernel.entityManager().markDeleting(entDel.id);
    barrierDel.release();
    const resDel = await pDel;
    assert.equal(resDel.ok, false);
    assert.equal(resDel.status, 'dropped-stale');
    assert.equal((await worldNotes.list(entDel.id, 'p-bbbbbbbbbbbbbbbb', 'w-del')).length, 0);

    // (b) 全局急停期间迟到
    kernel.primaryStub.setScript([
      {
        schemaVersion: DISTILL_SCHEMA_VERSION,
        episodes: [{ summary: '迟到急停', sourceEventIds: ['ev-h-1'] }],
        profileUpdates: [],
        worldNotes: [{ key: 'note.halt', action: 'upsert', value: '不应写入' }],
      },
    ]);
    const barrierHalt = kernel.primaryStub.armBarrier();
    const pHalt = distiller.distillBatch({
      entityId: entHalt.id,
      sessionId: 'sess-halt',
      batchIndex: 0,
      pluginId: 'p-x',
      gameId: 'g-x',
      saveKey: 'p-cccccccccccccccc',
      worldKey: 'w-halt',
      worldLabel: 'W-Halt',
      startedAtMs: nowMs,
      endedAtMs: nowMs + 1000,
      reason: 'leave',
      items: itemsH,
    });
    while (kernel.primaryStub.inFlightCount === 0) {
      await new Promise((r) => setTimeout(r, 10));
    }
    await kernel.halt('测试急停');
    barrierHalt.release();
    const resHalt = await pHalt;
    assert.equal(resHalt.ok, false);
    assert.equal(resHalt.status, 'dropped-stale');
    const inspH = await rtHalt.handle.inspect();
    assert.equal(inspH.counts.episodes, 0, '急停期间迟到结果不得落库');
    assert.equal((await worldNotes.list(entHalt.id, 'p-cccccccccccccccc', 'w-halt')).length, 0);

    await kernel.stop();
  } finally {
    await kernel.stop().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});

await test('6. GlobalScheduler 最低优先级：存在排队用户请求时 memory-distill 立即退让，绝不抢占槽位', async () => {
  const dir = await makeTempDir('wisp-mem-distill-prio-');
  const kernel = new Kernel({
    dataDir: dir,
    stubMode: 'respond',
    testMode: true,
    limitsOverride: {
      global: { maxConcurrent: 2, requestsPerMinute: 60, requestsPerHour: 200 },
      entityDefaults: { maxConcurrent: 1, requestsPerMinute: 60, requestsPerHour: 200 },
    },
  });
  try {
    await kernel.start();
    const ent1 = await kernel.createEntity({ displayName: 'Prio1', persona: BASE_PERSONA });
    const ent2 = await kernel.createEntity({ displayName: 'Prio2', persona: BASE_PERSONA });
    const rt2 = kernel.entityManager().require(ent2.id);
    const nowMs = Date.now();
    const items = [
      { eventId: 'ev-p1', sourceKind: 'external-player', sourceActorId: 'U', text: '1', timestampMs: nowMs, salience: 'normal', isSpeech: true },
      { eventId: 'ev-p2', sourceKind: 'observation', sourceActorId: null, text: '2', timestampMs: nowMs + 1, salience: 'high' },
      { eventId: 'ev-p3', sourceKind: 'observation', sourceActorId: null, text: '3', timestampMs: nowMs + 2, salience: 'normal' },
    ];
    await seedPersistedEvents(rt2.handle, items);

    // 占住 ent1 槽并排队第二条 user 消息 → waitingUser.size === 1，即使 global 仍有空余并发槽，ent2 的 memory-distill 也必须退让
    const barrier = kernel.primaryStub.armBarrier();
    const pUser1 = kernel.actor(ent1.id).sendUserMessage('消息一');
    while (kernel.primaryStub.inFlightCount === 0) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const queuedUser2 = await kernel.actor(ent1.id).sendUserMessage('消息二');
    assert.equal(queuedUser2.state, 'queued');
    assert.equal(kernel.scheduler.slots.waitingUser, 1);

    const distiller = new SessionDistiller({
      scheduler: kernel.scheduler,
      fence: kernel.fence(),
      gate: kernel.gate(),
      getEntityRuntime: runtimeGetterOf(kernel),
    });
    const res = await distiller.distillBatch({
      entityId: ent2.id,
      sessionId: 'sess-prio',
      batchIndex: 0,
      pluginId: 'p-x',
      gameId: 'g-x',
      saveKey: 'p-dddddddddddddddd',
      worldKey: 'w-prio',
      worldLabel: 'W-Prio',
      startedAtMs: nowMs,
      endedAtMs: nowMs + 1000,
      reason: 'leave',
      items,
    });
    assert.equal(res.ok, false);
    assert.equal(res.status, 'scheduler-rejected', '有等待用户消息时 memory-distill 必须立即退让');

    barrier.release();
    await pUser1;
    await kernel.stop();
  } finally {
    await kernel.stop().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});

await test('7. enqueue 退让重试成功、同会话乱序水位保护、paused 丢弃迟到与 WorldNotes 无效删不落盘', async () => {
  const dir = await makeTempDir('wisp-mem-distill-retry-');
  const kernel = new Kernel({
    dataDir: dir,
    stubMode: 'respond',
    testMode: true,
    limitsOverride: {
      global: { maxConcurrent: 2, requestsPerMinute: 60, requestsPerHour: 200 },
      entityDefaults: { maxConcurrent: 1, requestsPerMinute: 60, requestsPerHour: 200 },
    },
  });
  try {
    await kernel.start();
    const ent1 = await kernel.createEntity({ displayName: 'Retry1', persona: BASE_PERSONA });
    const ent2 = await kernel.createEntity({ displayName: 'Retry2', persona: BASE_PERSONA });
    const rt2 = kernel.entityManager().require(ent2.id);
    const nowMs = Date.now();
    const items = [
      { eventId: 'ev-r1', sourceKind: 'external-player', sourceActorId: 'U', text: '1', timestampMs: nowMs, salience: 'normal', isSpeech: true },
      { eventId: 'ev-r2', sourceKind: 'observation', sourceActorId: null, text: '2', timestampMs: nowMs + 1, salience: 'high' },
      { eventId: 'ev-r3', sourceKind: 'observation', sourceActorId: null, text: '3', timestampMs: nowMs + 2, salience: 'normal' },
    ];
    await seedPersistedEvents(rt2.handle, items);

    const worldNotes = new WorldNotesStore({ dataDir: dir });
    const distiller = new SessionDistiller({
      scheduler: kernel.scheduler,
      fence: kernel.fence(),
      gate: kernel.gate(),
      worldNotes,
      getEntityRuntime: runtimeGetterOf(kernel),
    });

    // (a) WorldNotesStore.applyBatch 对不存在键的 remove 不应写盘建文件
    const noopCount = await worldNotes.applyBatch(ent2.id, 'p-eeeeeeeeeeeeeeee', 'w-noop', [
      { key: 'nonexistent.key', action: 'remove' },
    ]);
    assert.equal(noopCount, 0);
    const { existsSync } = await import('node:fs');
    assert.equal(
      existsSync(join(dir, 'entities', ent2.id, 'play', 'world-notes', 'p-eeeeeeeeeeeeeeee', 'w-noop.json')),
      false,
      '无实际变更的 applyBatch 不应创建空文件',
    );

    // (b) 制造 priority-yield 拥堵，enqueue() 退避重试并在槽释放后成功落库
    const barrier = kernel.primaryStub.armBarrier();
    const pUser1 = kernel.actor(ent1.id).sendUserMessage('消息一');
    while (kernel.primaryStub.inFlightCount === 0) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const queuedUser2 = await kernel.actor(ent1.id).sendUserMessage('消息二');
    assert.equal(queuedUser2.state, 'queued');

    // pUser1 已在 gateway 屏障内（未消费本脚本），脚本仅对应排队中的 queuedUser2（经 ui_say 显式回复）与退让重试成功的 enqueue 提炼
    kernel.primaryStub.setScript([
      {
        text: '',
        toolCalls: [
          {
            callId: 'u2-ui-say',
            name: 'ui_say',
            arguments: { text: '收到消息二' },
          },
        ],
        stopReason: 'tool_use',
      },
      {
        schemaVersion: DISTILL_SCHEMA_VERSION,
        episodes: [{ summary: '退让后成功补提炼的高光经历', emotionTag: '稳妥', sourceEventIds: ['ev-r1', 'ev-r2'] }],
        profileUpdates: [
          { key: 'pref.order', category: 'preference', value: '最新偏好值', sourceEventId: 'ev-r1' },
        ],
        worldNotes: [{ key: 'base.gate', action: 'upsert', value: '最新世界笔记' }],
      },
    ]);

    const pEnqueue = distiller.enqueue(
      {
        entityId: ent2.id,
        sessionId: 'sess-order',
        batchIndex: 1,
        pluginId: 'p-x',
        gameId: 'g-x',
        saveKey: 'p-eeeeeeeeeeeeeeee',
        worldKey: 'w-order',
        worldLabel: 'W-Order',
        startedAtMs: nowMs,
        endedAtMs: nowMs + 5000,
        reason: 'leave',
        items,
      },
      { maxYieldRetries: 8, retryDelayMs: 40 },
    );

    // 45ms 后放行用户消息，等待 enqueue 自动重试成功
    await new Promise((r) => setTimeout(r, 45));
    barrier.release();
    await pUser1;
    await queuedUser2.done;

    const r1 = await pEnqueue;
    assert.equal(r1.ok, true, `enqueue 退避重试应成功，实际：${r1.status} ${r1.reason ?? ''}`);
    assert.equal(r1.status, 'committed');

    // (c) 同会话旧 batchIndex=0 迟到提交：不得反向覆盖 batchIndex=1 写入的 profile_kv / worldNotes
    kernel.primaryStub.setScript([
      {
        schemaVersion: DISTILL_SCHEMA_VERSION,
        episodes: [{ summary: '较早分段回忆', emotionTag: null, sourceEventIds: ['ev-r1'] }],
        profileUpdates: [
          { key: 'pref.order', category: 'preference', value: '过时旧偏好值', sourceEventId: 'ev-r1' },
        ],
        worldNotes: [{ key: 'base.gate', action: 'upsert', value: '过时旧世界笔记' }],
      },
    ]);
    const r0 = await distiller.distillBatch({
      entityId: ent2.id,
      sessionId: 'sess-order',
      batchIndex: 0,
      pluginId: 'p-x',
      gameId: 'g-x',
      saveKey: 'p-eeeeeeeeeeeeeeee',
      worldKey: 'w-order',
      worldLabel: 'W-Order',
      startedAtMs: nowMs,
      endedAtMs: nowMs + 1000,
      reason: 'checkpoint',
      items,
    });
    assert.equal(r0.ok, true);
    assert.equal(r0.profileUpdated, 0, '旧 batchIndex 不得覆盖新 batchIndex 的 profile_kv');
    assert.equal(r0.worldNotesUpdated, 0, '旧 batchIndex 不得覆盖新 batchIndex 的 worldNotes');
    const profAfter = (await rt2.handle.recall({ query: '', maxFacts: 0, maxEpisodes: 0 })).profile;
    assert.equal(profAfter[0].valueText, '最新偏好值');
    const notesAfter = await worldNotes.list(ent2.id, 'p-eeeeeeeeeeeeeeee', 'w-order');
    assert.equal(notesAfter[0].value, '最新世界笔记');

    // (d) paused 实体迟到提炼必须丢弃且零写入
    kernel.primaryStub.setScript([
      {
        schemaVersion: DISTILL_SCHEMA_VERSION,
        episodes: [{ summary: '暂停期间迟到结果', emotionTag: null, sourceEventIds: ['ev-r1'] }],
        profileUpdates: [],
        worldNotes: [],
      },
    ]);
    const barrierPause = kernel.primaryStub.armBarrier();
    const pPause = distiller.distillBatch({
      entityId: ent2.id,
      sessionId: 'sess-pause',
      batchIndex: 0,
      pluginId: 'p-x',
      gameId: 'g-x',
      saveKey: 'p-eeeeeeeeeeeeeeee',
      worldKey: 'w-order',
      worldLabel: 'W-Order',
      startedAtMs: nowMs,
      endedAtMs: nowMs + 6000,
      reason: 'leave',
      items,
    });
    while (kernel.primaryStub.inFlightCount === 0) {
      await new Promise((r) => setTimeout(r, 10));
    }
    await kernel.entityManager().setStatus(ent2.id, 'paused');
    barrierPause.release();
    const rPause = await pPause;
    assert.equal(rPause.ok, false);
    assert.equal(rPause.status, 'dropped-stale', 'paused 实体迟到结果必须丢弃');

    await kernel.stop();
  } finally {
    await kernel.stop().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});

await test('8. R2-F6 & R2-F7：信任度防提权（仅 ui-user 为 user_statement）、外部缺省称呼「外部角色」及高显著/reflex 观察采集', async () => {
  const base = {
    eventId: 'ev-trust',
    sourceActorId: null,
    text: 'sample',
    timestampMs: 1_700_000_000_000,
    salience: 'normal',
  };

  // R2-F6: trust derivation invariant
  assert.equal(deriveTrustKindForItem({ ...base, sourceKind: 'ui-user' }), 'user_statement');
  assert.equal(
    deriveTrustKindForItem({ ...base, sourceKind: 'external-player', isSpeech: true }),
    'self_observation',
    'external-player 即使 isSpeech=true 也不得提权为 user_statement',
  );
  assert.equal(
    deriveTrustKindForItem({ ...base, sourceKind: 'observation', isSpeech: true }),
    'self_observation',
    'observation 即使 isSpeech=true 也不得提权为 user_statement',
  );
  assert.equal(deriveTrustKindForItem({ ...base, sourceKind: 'observation' }), 'self_observation');
  assert.equal(deriveTrustKindForItem({ ...base, sourceKind: 'peer' }), 'peer_statement');
  assert.equal(deriveTrustKindForItem({ ...base, sourceKind: 'self' }), null);
  assert.equal(deriveTrustKindForItem({ ...base, sourceKind: 'system' }), null);
  assert.equal(deriveTrustKindForItem({ ...base, sourceKind: 'unknown' }), null);

  // R2-F6 speaker fallback + R2-F7 observation salience/reflex capture
  const buf = new SessionMemoryBuffer();
  const ts = 1_700_000_000_000;
  buf.startSession({
    entityId: 'ent-r2',
    pluginId: 'mc',
    gameId: 'minecraft',
    saveKey: 'p-1234567890abcdef',
    worldKey: 'w-1',
    worldLabel: '主世界',
    startedAtMs: ts,
  });

  const makeRecord = (overrides) => ({
    entityId: 'ent-r2',
    loopId: 'main',
    loopKind: 'main',
    turnId: `t-${overrides.eventId}`,
    eventId: overrides.eventId,
    trigger: {
      eventId: overrides.eventId,
      sourceKind: overrides.sourceKind,
      sourceActorId: overrides.sourceActorId ?? null,
      content: overrides.content,
      allowSilence: overrides.sourceKind !== 'ui-user',
      taskType: overrides.sourceKind === 'ui-user' ? 'user' : 'external',
      maxStepsPerTurn: 4,
      rootId: null,
      createdAtMs: ts,
      meta: overrides.meta ?? {},
    },
    outcome: {
      turnId: `t-${overrides.eventId}`,
      eventId: overrides.eventId,
      loopId: 'main',
      loopKind: 'main',
      status: 'silent',
      text: null,
      externalSpeeches: [],
      stepsUsed: 1,
    },
    committedAtMs: overrides.committedAtMs ?? ts + 10,
  });

  // External speaker with null / empty sourceActorId -> '外部角色', NOT '用户'
  captureCommittedTurnForSessionBuffer(
    buf,
    makeRecord({ eventId: 'ev-ext-null', sourceKind: 'external', sourceActorId: null, content: '一起挖矿吧' }),
  );
  captureCommittedTurnForSessionBuffer(
    buf,
    makeRecord({ eventId: 'ev-ext-empty', sourceKind: 'external', sourceActorId: '   ', content: '小心苦力怕' }),
  );
  captureCommittedTurnForSessionBuffer(
    buf,
    makeRecord({ eventId: 'ev-ui-null', sourceKind: 'ui-user', sourceActorId: null, content: '桌面消息' }),
  );

  // R2-F7: observation with salience=high, salience=critical, kind=reflex (all without memoryHint) MUST be captured!
  captureCommittedTurnForSessionBuffer(
    buf,
    makeRecord({
      eventId: 'ev-obs-high',
      sourceKind: 'observation',
      content: '生命值骤降',
      meta: { salience: 'high' },
    }),
  );
  captureCommittedTurnForSessionBuffer(
    buf,
    makeRecord({
      eventId: 'ev-obs-critical',
      sourceKind: 'observation',
      content: '坠入岩浆',
      meta: { salience: 'critical' },
    }),
  );
  captureCommittedTurnForSessionBuffer(
    buf,
    makeRecord({
      eventId: 'ev-obs-reflex',
      sourceKind: 'observation',
      content: '紧急架盾格挡',
      meta: { kind: 'reflex' },
    }),
  );
  // Plain normal observation without memoryHint/reflex MUST still be ignored
  captureCommittedTurnForSessionBuffer(
    buf,
    makeRecord({
      eventId: 'ev-obs-normal',
      sourceKind: 'observation',
      content: '风平浪静',
      meta: { salience: 'normal' },
    }),
  );

  const items = buf.peekItems('ent-r2');
  const byId = new Map(items.map((it) => [it.eventId, it]));

  assert.equal(byId.get('ev-ext-null')?.text, '外部角色：一起挖矿吧');
  assert.equal(byId.get('ev-ext-empty')?.text, '外部角色：小心苦力怕');
  assert.equal(byId.get('ev-ui-null')?.text, '用户：桌面消息');

  assert.equal(byId.get('ev-obs-high')?.salience, 'high');
  assert.equal(byId.get('ev-obs-high')?.isReflex, false);

  assert.equal(byId.get('ev-obs-critical')?.salience, 'critical');
  assert.equal(byId.get('ev-obs-critical')?.isReflex, false);

  assert.equal(byId.get('ev-obs-reflex')?.isReflex, true);
  assert.equal(byId.get('ev-obs-reflex')?.salience, 'high');

  assert.equal(byId.has('ev-obs-normal'), false, '普通低/中显著观察不应进入高光缓冲');

  // 单回合多次 ui_say 调用（如 continueTurn: true）时，outcome.text 与 externalSpeeches 不得重复拼接
  captureCommittedTurnForSessionBuffer(buf, {
    entityId: 'ent-r2',
    loopId: 'main',
    loopKind: 'main',
    turnId: 't-multi-ui',
    eventId: 'ev-multi-ui',
    trigger: {
      eventId: 'ev-multi-ui',
      sourceKind: 'ui-user',
      taskType: 'user',
      sourceActorId: 'user-1',
      content: '分两段说一下',
      allowSilence: false,
      maxStepsPerTurn: 6,
      rootId: null,
      createdAtMs: ts + 100,
      meta: {},
    },
    outcome: {
      turnId: 't-multi-ui',
      eventId: 'ev-multi-ui',
      loopId: 'main',
      loopKind: 'main',
      status: 'responded',
      text: '第一句。\n第二句。',
      externalSpeeches: [
        { channel: 'ui', text: '第一句。', recordedAtMs: ts + 105 },
        { channel: 'ui', text: '第二句。', recordedAtMs: ts + 108 },
      ],
      stepsUsed: 2,
    },
    committedAtMs: ts + 110,
  });
  const multiSpeechItems = buf
    .peekItems('ent-r2')
    .filter((it) => it.eventId === 'ev-multi-ui' && it.sourceKind === 'self');
  assert.equal(multiSpeechItems.length, 1);
  assert.equal(multiSpeechItems[0]?.text, '我回复：第一句。\n第二句。');
});

await test('9. 短编号 [E1..En] / ev: / [ev:...] / 唯一UUID前缀 溯源规范化、episode-only 标注、sentEventIds 落盘与拒收 onLog', async () => {
  const nowMs = Date.now();
  const idUuid = 'd4fd9b67-1111-2222-3333-444455556666';
  const idAutonomy = 'play-autonomy:9999aaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const idSelf = 'ev-self-only';
  const idSys = 'ev-sys-only';
  const idMixed = 'ev-mixed-id';

  // (a) resolveSentEventSource 纯函数语义 + 短编号 + 唯一 UUID 前缀 + 安全边界
  const lookup = new Map([
    [idUuid, [{ eventId: idUuid, sourceKind: 'ui-user', sourceActorId: 'u1', text: 'u', timestampMs: nowMs, salience: 'normal' }]],
    [idAutonomy, [{ eventId: idAutonomy, sourceKind: 'observation', sourceActorId: null, text: 'a', timestampMs: nowMs + 1, salience: 'high' }]],
    ['ev:literal-prefixed', [{ eventId: 'ev:literal-prefixed', sourceKind: 'observation', sourceActorId: null, text: 'p', timestampMs: nowMs + 2, salience: 'normal' }]],
  ]);
  const shortMap = new Map([
    ['E1', idUuid],
    ['E2', idAutonomy],
  ]);
  assert.equal(resolveSentEventSource(idUuid, lookup)?.eventId, idUuid);
  assert.equal(resolveSentEventSource(`ev:${idUuid}`, lookup)?.eventId, idUuid);
  assert.equal(resolveSentEventSource(`EV:${idUuid}`, lookup)?.eventId, idUuid);
  assert.equal(resolveSentEventSource(`[ev:${idUuid}]`, lookup)?.eventId, idUuid);
  assert.equal(resolveSentEventSource(`ev:${idAutonomy}`, lookup)?.eventId, idAutonomy);
  assert.equal(resolveSentEventSource(`[ev:${idAutonomy}]`, lookup)?.eventId, idAutonomy);
  assert.equal(resolveSentEventSource('ev:literal-prefixed', lookup)?.eventId, 'ev:literal-prefixed');
  assert.equal(resolveSentEventSource('[ev:literal-prefixed]', lookup)?.eventId, 'ev:literal-prefixed');
  assert.equal(resolveSentEventSource(`  ev:${idUuid}  `, lookup)?.eventId, idUuid);
  assert.equal(resolveSentEventSource('E1', lookup, shortMap)?.eventId, idUuid);
  assert.equal(resolveSentEventSource('e1', lookup, shortMap)?.eventId, idUuid);
  assert.equal(resolveSentEventSource('[E1]', lookup, shortMap)?.eventId, idUuid);
  assert.equal(resolveSentEventSource('ev:E2', lookup, shortMap)?.eventId, idAutonomy);
  assert.equal(resolveSentEventSource('1', lookup, shortMap)?.eventId, idUuid);
  assert.equal(resolveSentEventSource('d4fd9b67', lookup, shortMap)?.eventId, idUuid);
  assert.equal(resolveSentEventSource('d4fd9b67...', lookup, shortMap)?.eventId, idUuid);
  assert.equal(resolveSentEventSource('E99', lookup, shortMap), null);
  assert.equal(resolveSentEventSource('', lookup), null);
  assert.equal(resolveSentEventSource('ev:', lookup), null);
  assert.equal(resolveSentEventSource('[ev:]', lookup), null);
  assert.equal(resolveSentEventSource('[]', lookup), null);
  assert.equal(resolveSentEventSource(`ev:ev:${idUuid}`, lookup), null, '仅剥离单个前导 ev:');
  assert.equal(resolveSentEventSource(`[ev:ev:${idUuid}]`, lookup), null, '剥除方括号后亦仅剥离单个 ev:');
  assert.equal(resolveSentEventSource('ev:forged-id', lookup), null);
  assert.equal(resolveSentEventSource('[ev:forged-id]', lookup), null);

  // (b) buildDistillPrompt: 使用短编号 [E1]..[En] 并保持 episode-only 标注语义
  const promptBatch = {
    entityId: 'ent-prompt',
    sessionId: 'sess-prompt',
    batchIndex: 0,
    pluginId: 'p-x',
    gameId: 'g-x',
    saveKey: 'p-1234567890abcdef',
    worldKey: 'w-1',
    worldLabel: 'W1',
    startedAtMs: nowMs,
    endedAtMs: nowMs + 10_000,
    reason: 'leave',
    items: [
      { eventId: idSelf, sourceKind: 'self', sourceActorId: null, text: '我自己的独白', timestampMs: nowMs + 1, salience: 'normal' },
      { eventId: idSys, sourceKind: 'system', sourceActorId: null, text: '系统提示事件', timestampMs: nowMs + 2, salience: 'normal' },
      { eventId: idMixed, sourceKind: 'ui-user', sourceActorId: 'u1', text: '用户发言', timestampMs: nowMs + 3, salience: 'normal', isSpeech: true },
      { eventId: idMixed, sourceKind: 'self', sourceActorId: null, text: '我回复：收到', timestampMs: nowMs + 4, salience: 'normal' },
    ],
  };
  const builtPrompt = buildDistillPrompt({
    identityText: '我是测试伙伴。',
    batch: promptBatch,
    existingProfile: [],
    maxInputTokens: 4096,
  });
  const sysMsg = builtPrompt.assembly.messages[0].content;
  const userMsg = builtPrompt.assembly.messages[1].content;
  assert.ok(sysMsg.includes('填 "E1"'), '协议应明确说明填写短编号 "E1"');
  assert.ok(sysMsg.includes('episode-only'), 'profileUpdates 规范应明确不引用 episode-only 条目');
  assert.equal(builtPrompt.shortIdToEventId.get('E1'), idSelf);
  assert.equal(builtPrompt.shortIdToEventId.get('E2'), idSys);
  assert.equal(builtPrompt.shortIdToEventId.get('E3'), idMixed);
  const eventLines = userMsg.split('\n').filter((l) => /^\[E\d+\]/.test(l));
  const selfLine = eventLines.find((l) => l.startsWith('[E1]'));
  const sysLine = eventLines.find((l) => l.startsWith('[E2]'));
  const mixedLines = eventLines.filter((l) => l.startsWith('[E3]'));
  assert.ok(selfLine?.includes('episode-only'), 'self 事件应标有 episode-only');
  assert.ok(sysLine?.includes('episode-only'), 'system 事件应标有 episode-only');
  assert.equal(mixedLines.length, 2);
  assert.equal(mixedLines.some((l) => l.includes('episode-only')), false, '同 eventId 下存在可推导条目时不得标 episode-only');

  // (c) E2E：同时支持短编号 E1/E2 与兼容旧格式 ev:/[ev:...]/play-autonomy: 并落裸 ID，且写入 sentEventIds
  const dir = await makeTempDir('wisp-mem-distill-ev-norm-');
  const kernel = new Kernel({ dataDir: dir, stubMode: 'respond', testMode: true });
  try {
    await kernel.start();
    await kernel.setDiagnostics({ captureReasoning: true });
    const ent = await kernel.createEntity({ displayName: 'NormWisp', persona: BASE_PERSONA });
    const rt = kernel.entityManager().require(ent.id);

    const items = [
      { eventId: idUuid, sourceKind: 'ui-user', sourceActorId: 'user-1', text: '以后叫我老师就好', timestampMs: nowMs + 1, salience: 'normal', isSpeech: true },
      { eventId: idAutonomy, sourceKind: 'observation', sourceActorId: null, text: '一起打下了北方据点', timestampMs: nowMs + 2, salience: 'high', memoryHint: 'highlight' },
      { eventId: idSelf, sourceKind: 'self', sourceActorId: null, text: '我心里很开心', timestampMs: nowMs + 3, salience: 'normal' },
    ];
    await seedPersistedEvents(rt.handle, items);

    const logLines = [];
    const distiller = new SessionDistiller({
      scheduler: kernel.scheduler,
      fence: kernel.fence(),
      gate: kernel.gate(),
      recorder: kernel.recorder(),
      shouldCaptureReasoning: () => kernel.isCaptureReasoningEnabled(),
      bootId: kernel.bootId,
      systemConstraintsVersion: kernel.requirePersonaConfig().systemConstraintsVersion,
      assemblyOrderVersion: kernel.requirePersonaConfig().assemblyOrderVersion,
      onLog: (msg) => logLines.push(String(msg)),
      getEntityRuntime: runtimeGetterOf(kernel),
    });

    kernel.primaryStub.setScript([
      {
        reasoning: '规范化测试思考',
        text: JSON.stringify({
          schemaVersion: DISTILL_SCHEMA_VERSION,
          episodes: [
            {
              summary: '和老师一起拿下了北方据点',
              emotionTag: '雀跃',
              sourceEventIds: [idUuid, `ev:${idUuid}`, 'E2', `[ev:${idAutonomy}]`],
            },
            {
              summary: '自己暗自记录下了这份开心',
              emotionTag: null,
              sourceEventIds: [`ev:${idAutonomy}`, 'E3'],
            },
          ],
          profileUpdates: [
            {
              key: 'user.addressing',
              category: 'relationship',
              value: '喜欢被称呼为老师',
              sourceEventId: 'E1',
            },
          ],
          worldNotes: [],
        }),
        stopReason: 'end_turn',
      },
    ]);

    const okRes = await distiller.distillBatch({
      entityId: ent.id,
      sessionId: 'sess-norm-ok',
      batchIndex: 0,
      pluginId: 'p-x',
      gameId: 'g-x',
      saveKey: 'p-ffffffffffffffff',
      worldKey: 'w-norm',
      worldLabel: 'W-Norm',
      startedAtMs: nowMs,
      endedAtMs: nowMs + 5000,
      reason: 'leave',
      items,
    });
    assert.equal(okRes.ok, true, `预期成功提交，实际：${okRes.status} ${okRes.reason ?? ''}`);
    assert.equal(okRes.status, 'committed');
    assert.equal(okRes.episodesWritten, 2);
    assert.equal(okRes.profileUpdated, 1);

    const recalled = await rt.handle.recall({ query: '北方据点', nowMs: Date.now() + 1000 });
    assert.equal(recalled.recentEpisodes.length, 2);
    const ep0 = recalled.recentEpisodes.find((e) => e.summary === '和老师一起拿下了北方据点');
    const ep1 = recalled.recentEpisodes.find((e) => e.summary === '自己暗自记录下了这份开心');
    assert.deepEqual(ep0?.sourceEventIds, [idUuid, idAutonomy], '应去重保序并落库为裸 eventId');
    assert.equal(ep0?.salienceCount, 1, '高显著条目同义去重后只计数一次');
    assert.deepEqual(ep1?.sourceEventIds, [idAutonomy, idSelf], '短编号 E3 与 ev:play-autonomy:<uuid> 应落库为裸 eventId');
    assert.equal(recalled.profile.length, 1);
    assert.equal(recalled.profile[0]?.sourceEventId, idUuid, '短编号 E1 应落库为裸 eventId');
    assert.equal(recalled.profile[0]?.trustKind, 'user_statement');

    const tracePath = join(dir, 'entities', ent.id, 'transcripts', `${kernel.bootId}.jsonl`);
    const traceLines = (await readFile(tracePath, 'utf8'))
      .split('\n')
      .filter((l) => l.trim() !== '')
      .map((l) => JSON.parse(l));
    const okTrace = traceLines.find((r) => r.taskType === 'memory-distill' && r.resultCode === 'ok');
    assert.ok(okTrace !== undefined, '应写入 ok 提炼转录');
    assert.deepEqual(okTrace.sentEventIds, [idUuid, idAutonomy, idSelf], '推理转录 sentEventIds 必须非空且与实际 sentItems 一致');

    // (d) 伪造 "ev:forged-id" / "[ev:forged-id]" 与 episode-only 来源用于 profileUpdates 均严格返回 rejected-provenance 并触发 onLog
    const rejectPayloads = [
      {
        label: 'episode ev:forged-id',
        payload: {
          schemaVersion: DISTILL_SCHEMA_VERSION,
          episodes: [{ summary: '伪造来源', emotionTag: null, sourceEventIds: ['ev:forged-id'] }],
          profileUpdates: [],
          worldNotes: [],
        },
      },
      {
        label: 'profileUpdate [ev:forged-id]',
        payload: {
          schemaVersion: DISTILL_SCHEMA_VERSION,
          episodes: [],
          profileUpdates: [{ key: 'pref.fake', category: 'preference', value: '伪造画像', sourceEventId: '[ev:forged-id]' }],
          worldNotes: [],
        },
      },
      {
        label: 'profileUpdate episode-only self',
        payload: {
          schemaVersion: DISTILL_SCHEMA_VERSION,
          episodes: [],
          profileUpdates: [{ key: 'pref.self_only', category: 'preference', value: '不可推导来源', sourceEventId: `ev:${idSelf}` }],
          worldNotes: [],
        },
      },
      {
        label: 'episode forged control-char injection',
        payload: {
          schemaVersion: DISTILL_SCHEMA_VERSION,
          episodes: [{ summary: '控制符注入测试', emotionTag: null, sourceEventIds: ['forged\n\x1b[31mFAKE_LOG\r\nLINE2'] }],
          profileUpdates: [],
          worldNotes: [],
        },
      },
    ];

    for (let idx = 0; idx < rejectPayloads.length; idx += 1) {
      const { label, payload } = rejectPayloads[idx];
      const beforeLogs = logLines.length;
      kernel.primaryStub.setScript([
        { reasoning: `reject-${idx}`, text: JSON.stringify(payload), stopReason: 'end_turn' },
      ]);
      const rejRes = await distiller.distillBatch({
        entityId: ent.id,
        sessionId: `sess-reject-${idx}`,
        batchIndex: 0,
        pluginId: 'p-x',
        gameId: 'g-x',
        saveKey: 'p-ffffffffffffffff',
        worldKey: 'w-norm',
        worldLabel: 'W-Norm',
        startedAtMs: nowMs,
        endedAtMs: nowMs + 6000 + idx,
        reason: 'leave',
        items,
      });
      assert.equal(rejRes.ok, false, `${label} 必须失败`);
      assert.equal(rejRes.status, 'rejected-provenance', `${label} 必须返回 rejected-provenance`);
      assert.ok(!(rejRes.reason ?? '').includes('\n') && !(rejRes.reason ?? '').includes('\x1b'), 'reason 必须脱敏控制字符与 ANSI 转义');
      assert.ok(logLines.length > beforeLogs, `${label} 必须调用 onLog 记录具体拒绝原因`);
      const newLogs = logLines.slice(beforeLogs);
      assert.ok(
        newLogs.some((l) => l.includes('溯源校验拒收')),
        `${label} onLog 应包含溯源拒收原因`,
      );
      assert.equal(
        newLogs.some((l) => l.includes('\n') || l.includes('\r') || l.includes('\x1b')),
        false,
        `${label} onLog 不得包含未脱敏控制符/换行`,
      );
    }

    const postRejectLines = (await readFile(tracePath, 'utf8'))
      .split('\n')
      .filter((l) => l.trim() !== '')
      .map((l) => JSON.parse(l));
    const rejTrace = postRejectLines.find((r) => r.taskType === 'memory-distill' && r.resultCode === 'rejected-provenance');
    assert.ok(rejTrace !== undefined, 'rejected-provenance 也应记录推理转录');
    assert.deepEqual(rejTrace.sentEventIds, [idUuid, idAutonomy, idSelf]);

    const inspAfter = await rt.handle.inspect();
    assert.equal(inspAfter.counts.episodes, 2, '拒收批次不得新增 episodes');
    assert.equal(inspAfter.counts.profile_kv, 1, '拒收批次不得新增 profile_kv');

    // (e) 紧预算截断场景：按实际 sentItems 构建 sentByEventId 并动态计算 episode-only，sentEventIds 仅包含保留条目
    const entTrunc = await kernel.createEntity({ displayName: 'TruncWisp', persona: BASE_PERSONA });
    const rtTrunc = kernel.entityManager().require(entTrunc.id);
    const idDropOld = 'ev-trunc-drop-old';
    const idMixedTrunc = 'ev-trunc-mixed';
    const idSurviveObs = 'ev-trunc-survive-obs';
    const idSurviveExtra = 'ev-trunc-survive-extra';
    const truncItems = [
      { eventId: idDropOld, sourceKind: 'ui-user', sourceActorId: 'u1', text: '极长旧发言 '.repeat(90), timestampMs: nowMs + 1, salience: 'normal', isSpeech: true },
      { eventId: idMixedTrunc, sourceKind: 'ui-user', sourceActorId: 'u1', text: '会被截断的用户同ID部分 '.repeat(80), timestampMs: nowMs + 2, salience: 'normal', isSpeech: true },
      { eventId: idMixedTrunc, sourceKind: 'self', sourceActorId: null, text: '我会记住这一刻', timestampMs: nowMs + 3, salience: 'high' },
      { eventId: idSurviveObs, sourceKind: 'observation', sourceActorId: null, text: '发现重要营地', timestampMs: nowMs + 4, salience: 'high', memoryHint: 'highlight' },
      { eventId: idSurviveExtra, sourceKind: 'observation', sourceActorId: null, text: '看到篝火亮着', timestampMs: nowMs + 5, salience: 'high' },
    ];
    await seedPersistedEvents(rtTrunc.handle, [truncItems[0], truncItems[1], truncItems[3], truncItems[4]]);

    const keptProbe = buildDistillPrompt({
      identityText: rtTrunc.persona.content.files['IDENTITY.md'],
      batch: {
        entityId: entTrunc.id,
        sessionId: 'sess-trunc-probe',
        batchIndex: 0,
        pluginId: 'p-x',
        gameId: 'g-x',
        saveKey: 'p-ffffffffffffffff',
        worldKey: 'w-trunc',
        worldLabel: 'W-Trunc',
        startedAtMs: nowMs,
        endedAtMs: nowMs + 10_000,
        reason: 'leave',
        items: truncItems.slice(2),
      },
      existingProfile: [],
      maxInputTokens: 100_000,
    });
    const tightCap = keptProbe.assembly.totalUnits + 10;
    const tightBuilt = buildDistillPrompt({
      identityText: rtTrunc.persona.content.files['IDENTITY.md'],
      batch: {
        entityId: entTrunc.id,
        sessionId: 'sess-trunc-probe',
        batchIndex: 0,
        pluginId: 'p-x',
        gameId: 'g-x',
        saveKey: 'p-ffffffffffffffff',
        worldKey: 'w-trunc',
        worldLabel: 'W-Trunc',
        startedAtMs: nowMs,
        endedAtMs: nowMs + 10_000,
        reason: 'leave',
        items: truncItems,
      },
      existingProfile: [],
      maxInputTokens: tightCap,
    });
    assert.deepEqual(tightBuilt.sentItems.map((it) => it.eventId), [idMixedTrunc, idSurviveObs, idSurviveExtra], '紧预算下应丢弃最旧两条 normal 条目');
    assert.equal(tightBuilt.shortIdToEventId.get('E1'), idMixedTrunc);
    assert.ok(
      tightBuilt.assembly.messages[1].content
        .split('\n')
        .find((l) => l.startsWith('[E1]'))
        ?.includes('episode-only'),
      'ui-user 被截断后剩余 self 同 ID 应动态标记为 episode-only',
    );

    const truncDistiller = new SessionDistiller({
      scheduler: kernel.scheduler,
      fence: kernel.fence(),
      gate: kernel.gate(),
      maxInputTokens: tightCap,
      recorder: kernel.recorder(),
      shouldCaptureReasoning: () => kernel.isCaptureReasoningEnabled(),
      bootId: kernel.bootId,
      systemConstraintsVersion: kernel.requirePersonaConfig().systemConstraintsVersion,
      assemblyOrderVersion: kernel.requirePersonaConfig().assemblyOrderVersion,
      onLog: (msg) => logLines.push(String(msg)),
      getEntityRuntime: runtimeGetterOf(kernel),
    });

    // e1: 引用已被预算丢弃的 ev-trunc-drop-old（带 [ev:...] 包装）必须被拒收
    kernel.primaryStub.setScript([
      {
        reasoning: 'trunc-drop',
        text: JSON.stringify({
          schemaVersion: DISTILL_SCHEMA_VERSION,
          episodes: [{ summary: '引用了被裁掉的发言', emotionTag: null, sourceEventIds: [`[ev:${idDropOld}]`] }],
          profileUpdates: [],
          worldNotes: [],
        }),
        stopReason: 'end_turn',
      },
    ]);
    const truncDropRes = await truncDistiller.distillBatch({
      entityId: entTrunc.id,
      sessionId: 'sess-trunc-drop',
      batchIndex: 0,
      pluginId: 'p-x',
      gameId: 'g-x',
      saveKey: 'p-ffffffffffffffff',
      worldKey: 'w-trunc',
      worldLabel: 'W-Trunc',
      startedAtMs: nowMs,
      endedAtMs: nowMs + 10_000,
      reason: 'leave',
      items: truncItems,
    });
    assert.equal(truncDropRes.status, 'rejected-provenance', '被预算丢弃的条目即使存在原 batch 也必须拒收');

    // e2: 引用因 ui-user 被截断而降级为 episode-only 的 idMixedTrunc 作为 profileUpdates 必须拒收
    kernel.primaryStub.setScript([
      {
        reasoning: 'trunc-downgraded',
        text: JSON.stringify({
          schemaVersion: DISTILL_SCHEMA_VERSION,
          episodes: [],
          profileUpdates: [{ key: 'pref.trunc', category: 'preference', value: '不应通过', sourceEventId: idMixedTrunc }],
          worldNotes: [],
        }),
        stopReason: 'end_turn',
      },
    ]);
    const truncDowngradedRes = await truncDistiller.distillBatch({
      entityId: entTrunc.id,
      sessionId: 'sess-trunc-downgraded',
      batchIndex: 0,
      pluginId: 'p-x',
      gameId: 'g-x',
      saveKey: 'p-ffffffffffffffff',
      worldKey: 'w-trunc',
      worldLabel: 'W-Trunc',
      startedAtMs: nowMs,
      endedAtMs: nowMs + 11_000,
      reason: 'leave',
      items: truncItems,
    });
    assert.equal(truncDowngradedRes.status, 'rejected-provenance', '动态降级为 episode-only 的事件不可用于 profileUpdates');

    // e3: 仅引用保留条目（含降级条目进 episode + observation 进 profile）成功提交且 sentEventIds 仅含保留条目
    kernel.primaryStub.setScript([
      {
        reasoning: 'trunc-ok',
        text: JSON.stringify({
          schemaVersion: DISTILL_SCHEMA_VERSION,
          episodes: [{ summary: '记住发现营地这一刻', emotionTag: null, sourceEventIds: [`ev:${idMixedTrunc}`, `[ev:${idSurviveObs}]`] }],
          profileUpdates: [{ key: 'play.camp', category: 'play_style', value: '喜欢探索营地', sourceEventId: `ev:${idSurviveObs}` }],
          worldNotes: [],
        }),
        stopReason: 'end_turn',
      },
    ]);
    const truncOkRes = await truncDistiller.distillBatch({
      entityId: entTrunc.id,
      sessionId: 'sess-trunc-ok',
      batchIndex: 0,
      pluginId: 'p-x',
      gameId: 'g-x',
      saveKey: 'p-ffffffffffffffff',
      worldKey: 'w-trunc',
      worldLabel: 'W-Trunc',
      startedAtMs: nowMs,
      endedAtMs: nowMs + 12_000,
      reason: 'leave',
      items: truncItems,
    });
    assert.equal(truncOkRes.ok, true);
    assert.equal(truncOkRes.status, 'committed');
    const truncTracePath = join(dir, 'entities', entTrunc.id, 'transcripts', `${kernel.bootId}.jsonl`);
    const truncTraces = (await readFile(truncTracePath, 'utf8'))
      .split('\n')
      .filter((l) => l.trim() !== '')
      .map((l) => JSON.parse(l));
    const truncOkTrace = truncTraces.find((r) => r.taskType === 'memory-distill' && r.resultCode === 'ok');
    assert.ok(truncOkTrace !== undefined);
    assert.deepEqual(truncOkTrace.sentEventIds, [idMixedTrunc, idSurviveObs, idSurviveExtra], '截断后 sentEventIds 仅应记录实际发送的保留事件 ID');

    await kernel.stop();
  } finally {
    await kernel.stop().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});

console.log(`\n结果：${passed} 通过，${failed} 失败`);
if (failed > 0) process.exit(1);
