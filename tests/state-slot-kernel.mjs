/**
 * E13：Phase 2-B-2 实时状态槽全链路验证（新微内核 Cordis 架构）。
 *
 * 覆盖五个层次：
 *   A. StateSlotStore 语义与不变量（覆盖式快照、独立 activity TTL、精确 expired 判据、
 *      workingNotes 过期清理、原子校验、码点边界、多插件选主、bodyId 守卫清理）
 *   B. `@wisp/play` Cordis 真实集成（ctx.play.reportState/clearState 绑定校验、bodyId 防旧包覆盖、
 *      leave / onBodyLost / 插件卸载 / 实体 detach 四处自动清理、play.state.get 零触盘）
 *   C. 桌面端投影层（projectPlayState 逐字段重建、主进程现算 durationSec、时钟回拨安全、多余字段剥离）
 *   D. 渲染层隔离 VM（真实 ui-core.js + view-companions.js + app.js：未上报/正常/过期/切人竞态/失败保旧/U1）
 *   E. 零游戏专词静态审计
 */

import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';

import {
  PLAY_STATE_DEFAULT_TTL_MS,
  PLAY_STATE_MAX_SLOTS,
  PLAY_STATE_MAX_TTL_MS,
  PLAY_STATE_MAX_WORKING_NOTES,
  PLAY_STATE_MIN_TTL_MS,
  PlayStateError,
} from '@wisp/play-api';
import { CordisHost } from '../dist/core-plugin/index.js';
import { ToolRegistryService } from '../dist/loop/tool-registry.js';
import { PromptRegistryService } from '../dist/loop/prompt-registry.js';
import { Gate } from '../dist/kernel/gate.js';
import { ManualClock } from '../dist/kernel/clock.js';
import playPlugin from '../dist/builtin-plugins/play/index.js';
import { GameAdapterRegistry } from '../dist/builtin-plugins/play/adapter-registry.js';
import { StateSlotStore } from '../dist/play/state-slot-store.js';
import { makePlayControlHandlers } from '../dist/play/control.js';
import { projectPlayState } from '../dist/desktop/projection.js';
import { check, exitCodeForFailures, repoRoot, summary } from './lib/harness.mjs';

const LIVE_SANDBOXES = [];

function cleanupSandboxes() {
  for (const sb of LIVE_SANDBOXES.splice(0)) {
    try {
      sb.__wisp.showView('providers');
    } catch {
      /* ignore */
    }
  }
}

async function runCase(label, fn) {
  try {
    await fn();
    check(label, true, 'ok');
  } catch (err) {
    check(label, false, err instanceof Error ? err.stack ?? err.message : String(err));
  } finally {
    cleanupSandboxes();
  }
}

console.log('=== E13 · Phase 2-B-2 实时状态槽（Cordis 微内核） ===');

// ===========================================================================
// A. StateSlotStore 核心语义与边界不变量
// ===========================================================================

await runCase('A1. 覆盖式快照：第二轮缺席的槽被删除，不留幽灵槽', () => {
  let now = 1_700_000_000_000;
  const store = new StateSlotStore({ now: () => now });

  store.report({
    entityId: 'ent-1',
    pluginId: 'wisp-plugin-alpha',
    bodyId: 'body-1',
    activity: { name: 'gather_resource', state: 'running' },
    slots: [
      { slotId: 'status.hp', title: '状态', text: '正常' },
      { slotId: 'status.task', title: '当前进度', text: '3/10' },
    ],
    workingNotes: ['先完成阶段一'],
  });

  const first = store.read('ent-1', 'wisp-plugin-alpha');
  assert.ok(first !== null);
  assert.equal(first.slots.length, 2);
  assert.equal(first.expired, false);
  assert.equal(first.activity?.name, 'gather_resource');
  assert.deepEqual(first.workingNotes, ['先完成阶段一']);

  now += 5_000;
  store.report({
    entityId: 'ent-1',
    pluginId: 'wisp-plugin-alpha',
    bodyId: 'body-1',
    activity: { name: 'gather_resource', state: 'finishing' },
    slots: [{ slotId: 'status.hp', title: '状态', text: '良好' }],
    workingNotes: [],
  });

  const second = store.read('ent-1', 'wisp-plugin-alpha');
  assert.ok(second !== null);
  assert.deepEqual(
    second.slots.map((s) => s.slotId),
    ['status.hp'],
    '第二轮未上报的旧槽必须被覆盖移除',
  );
  assert.equal(second.activity?.startedAt, first.activity?.startedAt, '同活动连续上报应保留 startedAt');
  assert.equal(second.activity?.state, 'finishing');
  assert.deepEqual(second.workingNotes, []);
});

await runCase('A2. 空 slots + activity=null 为正常空闲态（expired 必为 false），绝不反推过期', () => {
  let now = 1_700_000_000_000;
  const store = new StateSlotStore({ now: () => now });

  store.report({
    entityId: 'ent-idle',
    pluginId: 'wisp-plugin-alpha',
    activity: null,
    slots: [],
    workingNotes: [],
  });

  const live0 = store.read('ent-idle', 'wisp-plugin-alpha');
  assert.ok(live0 !== null);
  assert.equal(live0.expired, false);
  assert.equal(live0.hadContent, false);

  // 即便过了很久，本来就没有任何内容的空闲快照也不能标为「状态信息已过期」
  now += PLAY_STATE_DEFAULT_TTL_MS * 10;
  const liveLater = store.read('ent-idle', 'wisp-plugin-alpha');
  assert.ok(liveLater !== null);
  assert.equal(liveLater.expired, false, '正常空闲态超时后仍不能误判为 expired');
});

await runCase('A3. activity 独立 TTL 与 workingNotes 过期清零（slots=[] 时也不会永久挂住）', () => {
  let now = 1_700_000_000_000;
  const store = new StateSlotStore({ now: () => now });

  store.report({
    entityId: 'ent-act',
    pluginId: 'wisp-plugin-alpha',
    activity: { name: 'patrol_area', state: 'active' },
    slots: [],
    workingNotes: ['正在巡逻北侧'],
  });

  now += PLAY_STATE_DEFAULT_TTL_MS;
  const atBoundary = store.read('ent-act', 'wisp-plugin-alpha');
  assert.equal(atBoundary?.activity?.name, 'patrol_area', '恰好在 TTL 边界内仍存活');
  assert.deepEqual(atBoundary?.workingNotes, ['正在巡逻北侧']);
  assert.equal(atBoundary?.expired, false);

  now += 1;
  const pastBoundary = store.read('ent-act', 'wisp-plugin-alpha');
  assert.equal(pastBoundary?.activity, null, '超过默认 TTL 后 activity 必须独立过期');
  assert.deepEqual(pastBoundary?.workingNotes, [], '快照过期后 workingNotes 必须同步清零');
  assert.equal(pastBoundary?.expired, true, '原本有活动/备忘现全部过期 → expired=true');
});

await runCase('A4. TTL 夹紧 [1s, 10min] 且 null/undefined 均回退默认 30s', () => {
  let now = 1_700_000_000_000;
  const store = new StateSlotStore({ now: () => now });

  store.report({
    entityId: 'ent-ttl',
    pluginId: 'wisp-plugin-alpha',
    activity: null,
    slots: [
      { slotId: 'slot.min', title: '短', text: 'a', ttlMs: 10 },
      { slotId: 'slot.max', title: '长', text: 'b', ttlMs: 99_999_999 },
      { slotId: 'slot.null', title: '空', text: 'c', ttlMs: null },
      { slotId: 'slot.undef', title: '省', text: 'd' },
    ],
  });

  const snap = store.read('ent-ttl', 'wisp-plugin-alpha');
  assert.ok(snap !== null);
  const byId = new Map(snap.slots.map((s) => [s.slotId, Date.parse(s.expiresAt) - now]));
  assert.equal(byId.get('slot.min'), PLAY_STATE_MIN_TTL_MS);
  assert.equal(byId.get('slot.max'), PLAY_STATE_MAX_TTL_MS);
  assert.equal(byId.get('slot.null'), PLAY_STATE_DEFAULT_TTL_MS);
  assert.equal(byId.get('slot.undef'), PLAY_STATE_DEFAULT_TTL_MS);
});

await runCase('A5. 原子校验：非法包拒收且绝不污染原快照或活动起始时刻', () => {
  let now = 1_700_000_000_000;
  const store = new StateSlotStore({ now: () => now });

  store.report({
    entityId: 'ent-atom',
    pluginId: 'wisp-plugin-alpha',
    bodyId: 'b1',
    activity: { name: 'task_a', state: 'running' },
    slots: [{ slotId: 's1', title: 't', text: 'v' }],
  });
  const origStart = store.read('ent-atom', 'wisp-plugin-alpha')?.activity?.startedAt;

  now += 10_000;
  // 换了新活动名，但槽非法（重复 slotId）
  assert.throws(
    () =>
      store.report({
        entityId: 'ent-atom',
        pluginId: 'wisp-plugin-alpha',
        bodyId: 'b1',
        activity: { name: 'task_b', state: 'running' },
        slots: [
          { slotId: 'dup.id', title: 'a', text: '1' },
          { slotId: 'dup.id', title: 'b', text: '2' },
        ],
      }),
    (err) => err instanceof PlayStateError && err.code === 'STATE_BAD_ARG',
  );

  // 确认原快照和 task_a 计时起点完好无损
  const afterFail = store.read('ent-atom', 'wisp-plugin-alpha');
  assert.equal(afterFail?.activity?.name, 'task_a');
  assert.equal(afterFail?.activity?.startedAt, origStart);

  // 再换回 task_b 的合法包：起始时刻应是当前 now（而非那次失败上报的时刻）
  now += 5_000;
  store.report({
    entityId: 'ent-atom',
    pluginId: 'wisp-plugin-alpha',
    bodyId: 'b1',
    activity: { name: 'task_b', state: 'running' },
    slots: [{ slotId: 's1', title: 't', text: 'v2' }],
  });
  assert.equal(store.read('ent-atom', 'wisp-plugin-alpha')?.activity?.startedAt, new Date(now).toISOString());

  // 超过槽数 / 备忘数上限严格抛错
  assert.throws(
    () =>
      store.report({
        entityId: 'ent-atom',
        pluginId: 'wisp-plugin-alpha',
        activity: null,
        slots: Array.from({ length: PLAY_STATE_MAX_SLOTS + 1 }, (_, i) => ({
          slotId: `slot_${i}`,
          title: 't',
          text: 'v',
        })),
      }),
    (err) => err instanceof PlayStateError && err.code === 'STATE_TOO_MANY_SLOTS',
  );
  assert.throws(
    () =>
      store.report({
        entityId: 'ent-atom',
        pluginId: 'wisp-plugin-alpha',
        activity: null,
        slots: [],
        workingNotes: Array.from({ length: PLAY_STATE_MAX_WORKING_NOTES + 1 }, (_, i) => `n${i}`),
      }),
    (err) => err instanceof PlayStateError && err.code === 'STATE_TOO_MANY_NOTES',
  );
});

await runCase('A6. Unicode 码点裁剪与校验（Emoji 不撕裂代理对）及重连新 bodyId 重置活动计时', () => {
  let now = 1_700_000_000_000;
  const store = new StateSlotStore({ now: () => now });

  const name64Emoji = '🔥'.repeat(64); // 128 UTF-16 code units, 64 code points -> 合法
  const name65Emoji = '🔥'.repeat(65); // 65 code points -> 必须拒绝
  const title60Emoji = '✨'.repeat(60); // 应截断为 48 个完整 emoji

  store.report({
    entityId: 'ent-uni',
    pluginId: 'wisp-plugin-alpha',
    bodyId: 'body-old',
    activity: { name: name64Emoji, state: '🎯'.repeat(60) },
    slots: [{ slotId: 'slot.uni', title: title60Emoji, text: '🚀'.repeat(250) }],
    workingNotes: ['💡'.repeat(250)],
  });

  const snap = store.read('ent-uni', 'wisp-plugin-alpha');
  assert.equal([...(snap?.activity?.name ?? '')].length, 64);
  assert.equal([...(snap?.activity?.state ?? '')].length, 48);
  assert.equal([...(snap?.slots[0]?.title ?? '')].length, 48);
  assert.equal([...(snap?.slots[0]?.text ?? '')].length, 200);
  assert.equal([...(snap?.workingNotes[0] ?? '')].length, 200);
  assert.ok(!/[\uD800-\uDFFF]/.test(snap?.slots[0]?.title.replace(/\p{Extended_Pictographic}/gu, '') ?? ''));

  assert.throws(
    () =>
      store.report({
        entityId: 'ent-uni',
        pluginId: 'wisp-plugin-alpha',
        bodyId: 'body-old',
        activity: { name: name65Emoji, state: 'ok' },
        slots: [],
      }),
    (err) => err instanceof PlayStateError && err.code === 'STATE_BAD_ARG',
  );

  // 重连换了新 bodyId：即便同名活动，startedAt 也必须重置为新会话开始时刻
  now += 15_000;
  store.report({
    entityId: 'ent-uni',
    pluginId: 'wisp-plugin-alpha',
    bodyId: 'body-new',
    activity: { name: name64Emoji, state: 'ok' },
    slots: [],
  });
  assert.equal(store.read('ent-uni', 'wisp-plugin-alpha')?.activity?.startedAt, new Date(now).toISOString());

  // 旧 bodyId 清理不能误删新 bodyId 的快照
  store.clearByPlugin('ent-uni', 'wisp-plugin-alpha', 'body-old');
  assert.ok(store.read('ent-uni', 'wisp-plugin-alpha') !== null, '旧 bodyId 清理不应误删新 bodyId');
  store.clearByPlugin('ent-uni', 'wisp-plugin-alpha', 'body-new');
  assert.equal(store.read('ent-uni', 'wisp-plugin-alpha'), null, '匹配 bodyId 时应清理');
});

await runCase('A7. 多插件 readByEntity 选主：新鲜度绝对优先于长 TTL 存活槽数；全过期仍返回最新', () => {
  let now = 1_700_000_000_000;
  const store = new StateSlotStore({ now: () => now });

  // 插件 A 很早上报了 3 个 5 分钟长槽
  store.report({
    entityId: 'ent-multi',
    pluginId: 'wisp-plugin-a',
    activity: null,
    slots: [
      { slotId: 'a1', title: 'A1', text: '1', ttlMs: 300_000 },
      { slotId: 'a2', title: 'A2', text: '2', ttlMs: 300_000 },
      { slotId: 'a3', title: 'A3', text: '3', ttlMs: 300_000 },
    ],
  });

  // 40 秒后插件 A 的 reportedAt 已超 30s 默认新鲜窗口，插件 B 刚上报 1 个槽
  now += 40_000;
  store.report({
    entityId: 'ent-multi',
    pluginId: 'wisp-plugin-b',
    activity: { name: 'fresh_task', state: 'active' },
    slots: [{ slotId: 'b1', title: 'B1', text: 'fresh' }],
  });

  const pickFresh = store.readByEntity('ent-multi');
  assert.equal(pickFresh?.pluginId, 'wisp-plugin-b', '新鲜上报的插件 B 必须赢过旧长槽插件 A');

  // 回归：插件 C 较晚仅上报 1s 短槽（activity=null）且 5 秒后已过期，即使仍在 30s 窗口内，
  // 也不得掩盖仍存活的插件 B 与长 TTL 插件 A
  now += 2_000;
  store.report({
    entityId: 'ent-multi',
    pluginId: 'wisp-plugin-c',
    activity: null,
    slots: [{ slotId: 'c1', title: 'C1', text: 'short', ttlMs: 1_000 }],
  });
  now += 2_000; // C 已过期(expired=true)，B 仍新鲜未过期，A 仍有长 TTL 存活槽
  const pickOverShortExpired = store.readByEntity('ent-multi');
  assert.equal(pickOverShortExpired?.pluginId, 'wisp-plugin-b', '已过期的短槽插件 C 不得掩盖仍存活的插件 B');
  assert.equal(pickOverShortExpired?.expired, false);

  // 再过 35 秒：B 与 C 均已彻底过期，但 A 的 300s 长槽依然存活 → 必须选 A 而非更晚过期的 C
  now += 35_000;
  const pickLongLived = store.readByEntity('ent-multi');
  assert.equal(pickLongLived?.pluginId, 'wisp-plugin-a', '长 TTL 仍存活的插件 A 必须赢过已过期的插件 B/C');
  assert.equal(pickLongLived?.expired, false);

  // 过了 10 分钟后全都过期：仍返回 reportedAt 最新的插件 C（expired=true）
  now += 600_000;
  const pickStale = store.readByEntity('ent-multi');
  assert.equal(pickStale?.pluginId, 'wisp-plugin-c');
  assert.equal(pickStale?.expired, true);

  // 回归：若存在很久以前的陈旧空快照（>30s 且无存活槽），也不得掩盖较晚出现的已过期快照
  let now2 = 1_700_000_000_000;
  const store2 = new StateSlotStore({ now: () => now2 });
  store2.report({
    entityId: 'ent-empty-vs-stale',
    pluginId: 'wisp-plugin-old-empty',
    activity: null,
    slots: [],
  });
  now2 += 60_000;
  store2.report({
    entityId: 'ent-empty-vs-stale',
    pluginId: 'wisp-plugin-newer',
    activity: { name: 'task_x', state: 'running' },
    slots: [{ slotId: 's1', title: 'S1', text: 'v', ttlMs: 5_000 }],
  });
  now2 += 60_000; // old-empty 已过 120s（陈旧空快照），newer 已过 60s（已过期）
  const pickNewerStale = store2.readByEntity('ent-empty-vs-stale');
  assert.equal(pickNewerStale?.pluginId, 'wisp-plugin-newer', '陈旧空快照不得掩盖较晚出现的已过期快照');
  assert.equal(pickNewerStale?.expired, true);
});

// ===========================================================================
// B. @wisp/play Cordis 真实集成（ctx.play.reportState / clearState + 4 处清理）
// ===========================================================================

function makeFakeMemory(entityId) {
  return {
    ownerBadge: `owner:${entityId}`,
    async append() {},
    async readRecent() { return []; },
    async search() { return []; },
    async recall() { return { profile: [], recentEpisodes: [], matchedMemories: [] }; },
    async retract() {},
    async inspect() {
      return { ownerId: entityId, threadId: 0, dbPath: `:memory:${entityId}`, userVersion: 2, ownerInDb: entityId, counts: {} };
    },
  };
}

function makeFakePersona(entityId) {
  return {
    files: { 'IDENTITY.md': entityId, 'CONDUCT.md': 'ok', 'SPEECH_STYLE.md': 'ok', 'RELATIONSHIPS.md': 'ok' },
    fingerprint: `fp-${entityId}`,
    bytes: { 'IDENTITY.md': 4, 'CONDUCT.md': 2, 'SPEECH_STYLE.md': 2, 'RELATIONSHIPS.md': 2 },
  };
}

function makeFakeConfig(entityId, displayName = 'Tester') {
  return {
    schemaVersion: 1,
    id: entityId,
    displayName,
    createdAt: '2026-11-30T00:00:00.000Z',
    updatedAt: '2026-11-30T00:00:00.000Z',
    configVersion: 1,
    persona: { dir: 'persona', fingerprint: `fp-${entityId}` },
    model: {
      providerId: 'stub',
      modelId: 'stub-model',
      params: { temperature: 0.7, topP: 1, maxOutputTokens: null, contextWindowTokens: 8192, timeoutMs: 10_000 },
    },
    flags: { memory: 'full', idle: false },
  };
}

function makeFakeAdapter(pluginId = 'wisp-plugin-sim') {
  let seq = 0;
  const liveBodies = new Map();
  const lostListeners = new Set();
  const adapter = {
    gameId: 'simworld',
    pluginId,
    displayName: 'SimWorld',
    addressSchema: {
      type: 'object',
      required: ['host', 'port'],
      additionalProperties: false,
      properties: { host: { type: 'string', minLength: 1 }, port: { type: 'integer', minimum: 1, maximum: 65535 } },
    },
    identitySchema: {
      type: 'object',
      required: ['username'],
      additionalProperties: false,
      properties: { username: { type: 'string', minLength: 1 } },
    },
    identityUsernameOnly: true,
    async join(scope) {
      const bodyId = `${pluginId}-body-${++seq}`;
      liveBodies.set(scope.entityId, bodyId);
      return { ok: true, bodyId };
    },
    async leave(scope) {
      liveBodies.delete(scope.entityId);
    },
    isBodyLive(entityId) {
      return liveBodies.has(entityId);
    },
    onBodyLost(listener) {
      lostListeners.add(listener);
      return () => lostListeners.delete(listener);
    },
  };
  return {
    adapter,
    liveBodies,
    emitLost(entityId, kind = 'lost', detail = 'disconnected') {
      liveBodies.delete(entityId);
      for (const fn of [...lostListeners]) fn(entityId, kind, detail);
    },
  };
}

async function createCordisPlayRuntime() {
  const dataDir = await mkdtemp(join(tmpdir(), 'wisp-e13-'));
  const clock = new ManualClock(1_700_000_000_000);
  const gate = new Gate();
  gate.setPhase('running');
  const host = new CordisHost({
    kernel: {
      bootId: 'boot-e13',
      dataDir,
      gate,
      clock,
      version: '0.2.0-test',
    },
  });
  new ToolRegistryService(host.rootCtx);
  new PromptRegistryService(host.rootCtx);
  const playFiber = host.rootCtx.plugin(playPlugin, { dataDir, now: () => clock.wallNow() });
  await playFiber.inertia;

  return {
    dataDir,
    clock,
    host,
    rootCtx: host.rootCtx,
    playFiber,
    async cleanup() {
      await host.dispose();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

await runCase('B1. Cordis ctx.play.reportState 绑定校验、bodyId 竞态防护与 play.state.get 读取', async () => {
  const rt = await createCordisPlayRuntime();
  try {
    await rt.host.entities.attachEntity({
      entityId: 'ent-c1',
      memory: makeFakeMemory('ent-c1'),
      persona: makeFakePersona('ent-c1'),
      config: makeFakeConfig('ent-c1', 'Arona'),
    });

    const fake = makeFakeAdapter('wisp-plugin-sim');
    const gameFiber = rt.rootCtx.plugin({
      name: 'sim-game-plugin',
      inject: ['play'],
      apply(ctx) {
        ctx.play.registerGame(fake.adapter);
      },
    });
    await gameFiber.inertia;

    // 1) 未入场时上报必须被拒（STATE_BODY_UNKNOWN）
    assert.throws(
      () =>
        rt.rootCtx.play.reportState({
          entityId: 'ent-c1',
          pluginId: 'wisp-plugin-sim',
          activity: { name: 'idle_walk', state: 'running' },
          slots: [],
        }),
      (err) => err instanceof PlayStateError && err.code === 'STATE_BODY_UNKNOWN',
    );

    // 2) 未上报过时 play.state.get 返回 snapshot: null, stale: false, scope: 'entity'
    const emptyRes = await rt.host.control.dispatch('play.state.get', { entityId: 'ent-c1' });
    assert.deepEqual(emptyRes, { entityId: 'ent-c1', scope: 'entity', snapshot: null, stale: false });

    // 3) 不存在实体查询 play.state.get 抛 ENTITY_NOT_FOUND
    await assert.rejects(
      () => rt.host.control.dispatch('play.state.get', { entityId: 'ent-missing' }),
      (err) => err && err.code === 'ENTITY_NOT_FOUND',
    );

    // 4) 通过控制面 play.join 入场
    const joined = await rt.host.control.dispatch('play.join', {
      entityId: 'ent-c1',
      pluginId: 'wisp-plugin-sim',
      address: { host: '127.0.0.1', port: 25565 },
      identity: { username: 'Arona' },
    });
    assert.equal(joined.ok, true);
    const bodyId1 = joined.bodyId;

    // 5) 正确 bodyId 上报成功
    rt.rootCtx.play.reportState({
      entityId: 'ent-c1',
      pluginId: 'wisp-plugin-sim',
      bodyId: bodyId1,
      activity: { name: 'explore_zone', state: 'running' },
      slots: [
        { slotId: 'vitals.energy', title: '活力', text: '18/20' },
        { slotId: 'env.zone', title: '位置', text: '北坡营地' },
      ],
      workingNotes: ['收集补给'],
    });

    const read1 = await rt.host.control.dispatch('play.state.get', { entityId: 'ent-c1' });
    assert.equal(read1.scope, 'entity');
    assert.equal(read1.stale, false);
    assert.equal(read1.snapshot.activity.name, 'explore_zone');
    assert.equal(read1.snapshot.slots.length, 2);
    assert.deepEqual(read1.snapshot.workingNotes, ['收集补给']);
    assert.equal('bodyId' in read1.snapshot, false, 'play.state.get 不得暴露内部 bodyId');

    // 6) 传入不匹配的旧 bodyId 必须拒绝（防断线重连旧包覆盖新身体）
    assert.throws(
      () =>
        rt.rootCtx.play.reportState({
          entityId: 'ent-c1',
          pluginId: 'wisp-plugin-sim',
          bodyId: 'stale-old-body',
          activity: { name: 'rogue', state: 'stale' },
          slots: [],
        }),
      (err) => err instanceof PlayStateError && err.code === 'STATE_BODY_UNKNOWN',
    );
    const readStillGood = await rt.host.control.dispatch('play.state.get', { entityId: 'ent-c1' });
    assert.equal(readStillGood.snapshot.activity.name, 'explore_zone', '拒绝旧 bodyId 不得破坏现有快照');

    // 7) play.leave 离场后自动清理状态槽
    await rt.host.control.dispatch('play.leave', { entityId: 'ent-c1', reason: 'done' });
    const afterLeave = await rt.host.control.dispatch('play.state.get', { entityId: 'ent-c1' });
    assert.equal(afterLeave.snapshot, null, 'play.leave 后必须立即清空状态槽');

    await gameFiber.dispose();
  } finally {
    await rt.cleanup();
  }
});

await runCase('B2. 其余三处自动清理：onBodyLost(lost/died)、游戏插件卸载、实体 detach', async () => {
  const rt = await createCordisPlayRuntime();
  try {
    const scope = await rt.host.entities.attachEntity({
      entityId: 'ent-clean',
      memory: makeFakeMemory('ent-clean'),
      persona: makeFakePersona('ent-clean'),
      config: makeFakeConfig('ent-clean', 'Plana'),
    });

    const fake = makeFakeAdapter('wisp-plugin-clean');
    let gameFiber = rt.rootCtx.plugin({
      name: 'clean-game-plugin',
      inject: ['play'],
      apply(ctx) {
        ctx.play.registerGame(fake.adapter);
      },
    });
    await gameFiber.inertia;

    // 1) onBodyLost('lost') 自动清理
    await rt.host.control.dispatch('play.join', {
      entityId: 'ent-clean',
      pluginId: 'wisp-plugin-clean',
      address: { host: '127.0.0.1', port: 25565 },
      identity: { username: 'Plana' },
    });
    rt.rootCtx.play.reportState({
      entityId: 'ent-clean',
      pluginId: 'wisp-plugin-clean',
      activity: { name: 'act_lost', state: 'running' },
      slots: [{ slotId: 's.a', title: 'A', text: '1' }],
    });
    assert.ok((await rt.host.control.dispatch('play.state.get', { entityId: 'ent-clean' })).snapshot !== null);
    fake.emitLost('ent-clean', 'lost', 'timeout');
    assert.equal(
      (await rt.host.control.dispatch('play.state.get', { entityId: 'ent-clean' })).snapshot,
      null,
      'onBodyLost 后必须立即清空状态槽',
    );
    // 等待 onBodyEvent 异步回写存档为 idle，再推进时钟跳过断线冷却期
    let becameIdle = false;
    for (let i = 0; i < 40; i += 1) {
      const st = await rt.host.control.dispatch('play.status', { entityId: 'ent-clean' });
      const entry = (st.games ?? []).find((s) => s.pluginId === 'wisp-plugin-clean');
      if (!entry || entry.state === 'idle') {
        becameIdle = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(becameIdle, true, 'onBodyEvent 应在等待窗口内将存档状态回写为 idle');
    rt.clock.advance(60_000);

    // 2) 游戏插件 Fiber 卸载（deactivated）自动清理
    const join2 = await rt.host.control.dispatch('play.join', {
      entityId: 'ent-clean',
      pluginId: 'wisp-plugin-clean',
      address: { host: '127.0.0.1', port: 25565 },
      identity: { username: 'Plana' },
    });
    assert.equal(join2.ok, true, `二次入场应成功，实际：${JSON.stringify(join2)}`);
    rt.rootCtx.play.reportState({
      entityId: 'ent-clean',
      pluginId: 'wisp-plugin-clean',
      activity: { name: 'act_unload', state: 'running' },
      slots: [],
    });
    await gameFiber.dispose();
    assert.equal(
      (await rt.host.control.dispatch('play.state.get', { entityId: 'ent-clean' })).snapshot,
      null,
      '卸载游戏插件后必须立即清空该插件全部状态槽',
    );

    // 3) 实体 detach 自动清理
    const fake2 = makeFakeAdapter('wisp-plugin-clean2');
    gameFiber = rt.rootCtx.plugin({
      name: 'clean-game-plugin-2',
      inject: ['play'],
      apply(ctx) {
        ctx.play.registerGame(fake2.adapter);
      },
    });
    await gameFiber.inertia;
    await rt.host.control.dispatch('play.join', {
      entityId: 'ent-clean',
      pluginId: 'wisp-plugin-clean2',
      address: { host: '127.0.0.1', port: 25565 },
      identity: { username: 'Plana' },
    });
    rt.rootCtx.play.reportState({
      entityId: 'ent-clean',
      pluginId: 'wisp-plugin-clean2',
      activity: { name: 'act_detach', state: 'running' },
      slots: [],
    });
    await rt.host.entities.detachEntity(scope.entityId);
    // 重新挂载同名实体检查旧快照已被彻底清除
    await rt.host.entities.attachEntity({
      entityId: 'ent-clean',
      memory: makeFakeMemory('ent-clean'),
      persona: makeFakePersona('ent-clean'),
      config: makeFakeConfig('ent-clean', 'Plana'),
    });
    assert.equal(
      (await rt.host.control.dispatch('play.state.get', { entityId: 'ent-clean' })).snapshot,
      null,
      '实体 detach 时必须清空该实体名下全部状态槽',
    );
    await gameFiber.dispose();
  } finally {
    await rt.cleanup();
  }
});

await runCase('B3. play.state.get 纯内存只读，绝不触碰存档盘（saves.listSaves === 0）', async () => {
  let diskReads = 0;
  const store = new StateSlotStore({ now: () => 1_700_000_000_000 });
  store.report({
    entityId: 'ent-mem',
    pluginId: 'wisp-plugin-sim',
    activity: { name: 'check_io', state: 'ok' },
    slots: [{ slotId: 's.io', title: 'IO', text: 'zero-disk' }],
  });

  const handlers = makePlayControlHandlers({
    presence: {},
    saves: {
      async listSaves() {
        diskReads += 1;
        throw new Error('play.state.get 不得调用 listSaves 读盘');
      },
      async read() {
        diskReads += 1;
        throw new Error('play.state.get 不得调用 saves.read 读盘');
      },
    },
    profile: {},
    broker: {},
    entityExists: (id) => id === 'ent-mem',
    stateSlots: store,
  });

  const handler = handlers.get('play.state.get');
  assert.ok(handler !== undefined);
  const res = await handler({ entityId: 'ent-mem' });
  assert.equal(diskReads, 0, 'play.state.get 必须零磁盘访问');
  assert.equal(res.scope, 'entity');
  assert.equal(res.snapshot.activity.name, 'check_io');
});

await runCase('B4. 竞态防护：异步 leave 期间拒绝滞后上报；join 失败回滚清理预上报快照', async () => {
  const rt = await createCordisPlayRuntime();
  try {
    await rt.host.entities.attachEntity({
      entityId: 'ent-race',
      memory: makeFakeMemory('ent-race'),
      persona: makeFakePersona('ent-race'),
      config: makeFakeConfig('ent-race', 'Race'),
    });

    let live = false;
    let failNextJoin = false;
    let releaseLeave = null;
    const lostListeners = new Set();

    const adapter = {
      gameId: 'raceworld',
      pluginId: 'wisp-plugin-race',
      displayName: 'RaceWorld',
      addressSchema: {
        type: 'object',
        required: ['host', 'port'],
        additionalProperties: false,
        properties: { host: { type: 'string', minLength: 1 }, port: { type: 'integer', minimum: 1, maximum: 65535 } },
      },
      identitySchema: {
        type: 'object',
        required: ['username'],
        additionalProperties: false,
        properties: { username: { type: 'string', minLength: 1 } },
      },
      identityUsernameOnly: true,
      async join(scope) {
        live = true;
        // 模拟 join 握手尾部在返回前同步预上报状态
        rt.rootCtx.play.reportState({
          entityId: scope.entityId,
          pluginId: 'wisp-plugin-race',
          activity: { name: 'handshake_init', state: 'booting' },
          slots: [{ slotId: 'init.s', title: '初始化', text: 'ready' }],
        });
        if (failNextJoin) {
          live = false;
          return { ok: false, reason: 'body-connect-failed', detail: 'simulated handshake abort' };
        }
        return { ok: true, bodyId: 'race-body-1' };
      },
      async leave() {
        await new Promise((resolve) => {
          releaseLeave = resolve;
        });
        live = false;
      },
      isBodyLive() {
        return live;
      },
      onBodyLost(fn) {
        lostListeners.add(fn);
        return () => lostListeners.delete(fn);
      },
    };

    const fiber = rt.rootCtx.plugin({
      name: 'race-plugin',
      inject: ['play'],
      apply(ctx) {
        ctx.play.registerGame(adapter);
      },
    });
    await fiber.inertia;

    // 1) join 握手期间预上报后失败：孤儿快照必须被自动清理
    failNextJoin = true;
    const failRes = await rt.host.control.dispatch('play.join', {
      entityId: 'ent-race',
      pluginId: 'wisp-plugin-race',
      address: { host: '127.0.0.1', port: 25565 },
      identity: { username: 'Race' },
    });
    assert.equal(failRes.ok, false);
    assert.equal(
      (await rt.host.control.dispatch('play.state.get', { entityId: 'ent-race' })).snapshot,
      null,
      'join 失败后握手期间预上报的孤儿快照必须被清空',
    );

    // 2) 正常 join 成功后，join 尾部省略 bodyId 的预上报应被对账补绑为 race-body-1
    rt.clock.advance(60_000);
    failNextJoin = false;
    const okRes = await rt.host.control.dispatch('play.join', {
      entityId: 'ent-race',
      pluginId: 'wisp-plugin-race',
      address: { host: '127.0.0.1', port: 25565 },
      identity: { username: 'Race' },
    });
    assert.equal(okRes.ok, true);
    // 用不匹配的旧 bodyId 调 clearState 不得误删已被补绑为 race-body-1 的预上报快照
    rt.rootCtx.play.clearState({ entityId: 'ent-race', pluginId: 'wisp-plugin-race', bodyId: 'old-body-0' });
    assert.equal(
      (await rt.host.control.dispatch('play.state.get', { entityId: 'ent-race' })).snapshot?.activity?.name,
      'handshake_init',
      '对账补绑 bodyId 后，旧 bodyId 的 clearState 不得误删新身体快照',
    );

    // 3) 异步 leave 进行中（#bindings 已删但 isBodyLive 仍为 true）：滞后 reportState 必须被拒
    const leavePromise = rt.host.control.dispatch('play.leave', { entityId: 'ent-race', reason: 'bye' });
    for (let i = 0; i < 40 && releaseLeave === null; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.ok(releaseLeave !== null, '应进入异步 leave 挂起点');
    assert.throws(
      () =>
        rt.rootCtx.play.reportState({
          entityId: 'ent-race',
          pluginId: 'wisp-plugin-race',
          bodyId: 'rogue-old-body',
          activity: { name: 'late_tick', state: 'bad' },
          slots: [],
        }),
      (err) => err instanceof PlayStateError && err.code === 'STATE_BODY_UNKNOWN',
      '异步 leave 窗口内不得绕过 #bindings 写入滞后状态',
    );
    releaseLeave();
    await leavePromise;
    assert.equal(
      (await rt.host.control.dispatch('play.state.get', { entityId: 'ent-race' })).snapshot,
      null,
      'leave 完成后快照必须保持为空',
    );

    await fiber.dispose();

    // 4) GameAdapterRegistry 并发 bindBody 拒入与热重载旧实例 join 迟到隔离
    const reg = new GameAdapterRegistry({ get: (id) => rt.host.entities.get(id) });
    const unboundEvents = [];
    reg.onBodyUnbound((ev) => unboundEvents.push(ev));

    let resolveJoin1 = null;
    const adapter1 = {
      ...adapter,
      pluginId: 'wisp-plugin-hot',
      async join() {
        await new Promise((r) => {
          resolveJoin1 = r;
        });
        return { ok: true, bodyId: 'hot-body-1' };
      },
      async leave() {},
      isBodyLive: () => true,
    };
    const unreg1 = reg.registerGame(adapter1);
    const pJoin1 = reg.bindBody({
      entityId: 'ent-race',
      pluginId: 'wisp-plugin-hot',
      address: { host: '127.0.0.1', port: 25565 },
      identity: { username: 'Race' },
    });
    for (let i = 0; i < 20 && resolveJoin1 === null; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    // 同键并发 bindBody 必须被拒绝
    const dupJoin = await reg.bindBody({
      entityId: 'ent-race',
      pluginId: 'wisp-plugin-hot',
      address: { host: '127.0.0.1', port: 25565 },
      identity: { username: 'Race' },
    });
    assert.equal(dupJoin.ok, false);
    assert.equal(dupJoin.reason, 'already-bound');

    // 热重载：在 adapter1.join() 挂起期间卸载 adapter1 并注册 adapter2 完成绑定
    unreg1();
    const adapter2 = {
      ...adapter,
      pluginId: 'wisp-plugin-hot',
      async join() {
        return { ok: true, bodyId: 'hot-body-2' };
      },
      async leave() {},
      isBodyLive: () => true,
    };
    const unreg2 = reg.registerGame(adapter2);
    const join2Res = await reg.bindBody({
      entityId: 'ent-race',
      pluginId: 'wisp-plugin-hot',
      address: { host: '127.0.0.1', port: 25565 },
      identity: { username: 'Race' },
    });
    assert.equal(join2Res.ok, true);
    assert.equal(join2Res.bodyId, 'hot-body-2');

    // 旧实例 adapter1.join() 迟到返回：不得发出通配符 bodyUnbound 破坏 adapter2，也不得破坏其绑定
    const unboundCountBefore = unboundEvents.length;
    resolveJoin1();
    const join1Res = await pJoin1;
    assert.equal(join1Res.ok, false);
    assert.equal(join1Res.reason, 'plugin-not-active');
    assert.equal(unboundEvents.length, unboundCountBefore, '已注销旧实例迟到返回不得发出 bodyUnbound 误伤新实例');
    assert.equal(reg.isBindingLive('ent-race', 'wisp-plugin-hot'), true, '热重载新实例绑定必须保持存活');
    unreg2();
    reg.dispose();
  } finally {
    await rt.cleanup();
  }
});

// ===========================================================================
// C. 桌面端投影层（projectPlayState）
// ===========================================================================

await runCase('C1. projectPlayState：现算 durationSec、时钟回拨给 null、严格剥离多余字段', () => {
  const nowMs = Date.parse('2026-11-30T12:05:30.000Z');

  // 1) 未上报
  assert.deepEqual(projectPlayState({ snapshot: null, stale: true }, nowMs), {
    activity: null,
    slots: [],
    workingNotes: [],
    reportedAt: null,
    stale: false,
  });

  // 2) 正常快照 + 注入敏感/内部字段
  const view = projectPlayState(
    {
      entityId: 'ent-1',
      scope: 'entity',
      stale: false,
      secretLeak: 'should-be-stripped',
      snapshot: {
        pluginId: 'wisp-plugin-sim',
        bodyId: 'internal-body-id-012345678901234567890123456789',
        reportedAt: '2026-11-30T12:05:25.000Z',
        activity: {
          name: 'follow_companion',
          state: 'active',
          startedAt: '2026-11-30T12:02:18.000Z',
          extra: 'drop-me',
        },
        slots: [
          {
            slotId: 'status.hp',
            title: '生命',
            text: '16/20',
            updatedAt: '2026-11-30T12:05:25.000Z',
            expiresAt: '2026-11-30T12:05:55.000Z',
            internalToken: 'secret',
          },
        ],
        workingNotes: ['备忘一条'],
      },
    },
    nowMs,
  );

  assert.equal(view.activity?.name, 'follow_companion');
  assert.equal(view.activity?.durationSec, 192, '12:02:18 → 12:05:30 应为 192 秒');
  assert.equal(view.slots.length, 1);
  assert.deepEqual(view.workingNotes, ['备忘一条']);
  const serialized = JSON.stringify(view);
  assert.ok(!serialized.includes('should-be-stripped'), '外层多余字段必须剥离');
  assert.ok(!serialized.includes('internal-body-id'), 'bodyId 必须剥离');
  assert.ok(!serialized.includes('drop-me'), 'activity 多余字段必须剥离');
  assert.ok(!serialized.includes('internalToken'), 'slot 多余字段必须剥离');

  // 3) 时钟回拨（startedAt 晚于 nowMs）不能产生负数
  const futureView = projectPlayState(
    {
      stale: false,
      snapshot: {
        reportedAt: '2026-11-30T12:05:30.000Z',
        activity: {
          name: 'future_task',
          state: 'active',
          startedAt: '2026-11-30T12:06:00.000Z',
        },
        slots: [],
        workingNotes: [],
      },
    },
    nowMs,
  );
  assert.equal(futureView.activity?.durationSec, null, '时钟回拨时 durationSec 必须为 null 而非负数');
});

// ===========================================================================
// D. 渲染层隔离 VM（真实 ui-core.js + view-companions.js + app.js）
// ===========================================================================

function createFakeDom() {
  const byId = new Map();
  class FakeEl {
    constructor(tag) {
      this.tagName = tag.toUpperCase();
      this.id = '';
      this.className = '';
      this.value = '';
      this.disabled = false;
      this.hidden = false;
      this.open = false;
      this.style = {};
      this.dataset = {};
      this.scrollTop = 0;
      this.scrollHeight = 0;
      this.children = [];
      this.attrs = {};
      this.listeners = new Map();
      this._text = '';
      this.classList = {
        add: (...cls) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          for (const c of cls) set.add(c);
          this.className = [...set].join(' ');
        },
        remove: (...cls) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          for (const c of cls) set.delete(c);
          this.className = [...set].join(' ');
        },
        toggle: (c, force) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          const has = set.has(c);
          const next = force === undefined ? !has : Boolean(force);
          if (next) set.add(c);
          else set.delete(c);
          this.className = [...set].join(' ');
          return next;
        },
        contains: (c) => this.className.split(/\s+/).filter(Boolean).includes(c),
      };
    }
    get textContent() {
      if (this.children.length === 0) return this._text;
      return this.children.map((c) => c.textContent).join('');
    }
    set textContent(v) {
      this._text = String(v ?? '');
      this.children = [];
    }
    get firstChild() {
      return this.children[0] ?? null;
    }
    appendChild(child) {
      this.children.push(child);
      return child;
    }
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) this.children.splice(idx, 1);
      return child;
    }
    setAttribute(k, v) {
      this.attrs[k] = String(v);
      if (k === 'id') {
        this.id = String(v);
        byId.set(this.id, this);
      }
      if (k === 'class') this.className = String(v);
    }
    getAttribute(k) {
      return this.attrs[k] ?? null;
    }
    removeAttribute(k) {
      delete this.attrs[k];
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    querySelectorAll() {
      return [];
    }
    querySelector() {
      return null;
    }
  }

  const ensureId = (id, tag = 'div') => {
    if (!byId.has(id)) {
      const node = new FakeEl(tag);
      node.id = id;
      byId.set(id, node);
    }
    return byId.get(id);
  };

  // 预建 view-companions 需要的关键 DOM 节点
  for (const id of [
    'chat-peer-name',
    'chat-peer-sub',
    'chat-playbar',
    'chat-turns',
    'chat-input',
    'chat-send',
    'entity-list',
    'chat-entity',
    'play-entity',
    'insp-play-list',
    'insp-play-leave',
    'insp-state-section',
    'insp-state-count',
    'insp-state-activity',
    'insp-state-list',
    'insp-state-notes-wrap',
    'insp-state-notes',
    'insp-state-hint',
    'insp-notes-list',
    'insp-notes-count',
    'insp-notes-world',
    'ed-kv',
    'ed-title',
    'ed-persona',
    'ed-toggle-status',
    'ed-delete',
    'ed-lifecycle-hint',
  ]) {
    ensureId(id);
  }

  const document = {
    visibilityState: 'visible',
    documentElement: { setAttribute() {}, removeAttribute() {} },
    body: new FakeEl('body'),
    getElementById: (id) => ensureId(id),
    createElement: (tag) => new FakeEl(tag),
    createElementNS: (_ns, tag) => new FakeEl(tag),
    createTextNode: (text) => {
      const n = new FakeEl('#text');
      n.textContent = text;
      return n;
    },
    querySelectorAll: () => [],
    querySelector: () => null,
    addEventListener() {},
  };

  return { document, byId };
}

async function bootRendererSandbox(stateHandler, statusHandler) {
  const uiCore = await readFile(join(repoRoot, 'dist/desktop/renderer/ui-core.js'), 'utf8');
  const appJs = await readFile(join(repoRoot, 'dist/desktop/renderer/app.js'), 'utf8');
  const viewCompanions = await readFile(join(repoRoot, 'dist/desktop/renderer/view-companions.js'), 'utf8');
  const { document, byId } = createFakeDom();

  const ok = (value) => ({ ok: true, value });
  const entities = [
    { entityId: 'ent-a', displayName: 'Arona', status: 'active', configVersion: 1, fingerprint: 'fp-a', providerId: 'p1', modelId: 'm1' },
    { entityId: 'ent-b', displayName: 'Plana', status: 'active', configVersion: 1, fingerprint: 'fp-b', providerId: 'p1', modelId: 'm1' },
  ];

  const sandbox = {
    console,
    Date,
    Math,
    Number,
    String,
    Array,
    Object,
    JSON,
    Promise,
    Set,
    Map,
    RegExp,
    Error,
    setTimeout,
    clearTimeout,
    document,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    window: null,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.wisp = {
    providers: { presets: async () => ok({ families: [] }), list: async () => ok({ revision: 1, providers: [] }) },
    entities: {
      list: async () => ok({ entities, orphanIds: [] }),
      inspect: async (entityId) =>
        ok({
          entity: {
            entityId,
            displayName: entityId === 'ent-a' ? 'Arona' : 'Plana',
            status: 'active',
            configVersion: 1,
            model: { providerId: 'p1', modelId: 'm1', params: {} },
            persona: { identity: 'id', conduct: 'c', speechStyle: 's', relationships: 'r' },
            fingerprint: 'fp',
            warnings: [],
          },
        }),
      setStatus: async () => ok({}),
      markDeleting: async () => ok({}),
    },
    chat: {
      say: async () => ok({}),
      recent: async (entityId) => ok({ entityId, turns: [] }),
      memoryList: async () => ok({ counts: { profile: 0, episodes: 0, facts: 0 }, fts5Available: true, profile: [], episodes: [], facts: [] }),
      memoryRetract: async () => ok({ retracted: true, reason: null }),
      memoryFilter: async () => ok({ mode: 'fts', factIds: [], episodeIds: [], profileKeys: [] }),
    },
    desktop: {
      status: async () => ok({ lifecycle: 'ready', canControl: true, dataDir: '/tmp', kernel: { halted: false, entities }, error: null }),
      restart: async () => ok({}),
      onState: () => () => {},
    },
    kernel: { halt: async () => ok({}), resume: async () => ok({}), metrics: async () => ok({}), quota: async () => ok({}) },
    play: {
      plugins: async () => ok({ plugins: [] }),
      presence: async () => ok({ present: false }),
      reportPresence: async () => ok({ present: false }),
      clearPresence: async () => ok({ present: false }),
      status:
        statusHandler ??
        (async (entityId) =>
          ok({
            entityId,
            games: [
              {
                pluginId: 'wisp-plugin-sim',
                gameId: 'simworld',
                state: 'in-world',
                worldLabel: '演示世界',
                identityMode: 'default-name',
                identityFieldNames: [],
                joinCount: 1,
                lastJoinResult: 'joined',
              },
            ],
          })),
      leave: async () => ok({ entityId: 'ent-a', games: [] }),
      profileList: async () => ok({ accounts: [] }),
      profileSet: async () => ok({ accounts: [] }),
      profileRemove: async () => ok({ accounts: [] }),
      notes: async () => ok({ worldLabel: null, notes: [] }),
      state: stateHandler,
    },
    plugins: { list: async () => ok({ plugins: [] }), enable: async () => ok({}), disable: async () => ok({}), configure: async () => ok({}) },
  };

  vm.createContext(sandbox);
  vm.runInContext(uiCore, sandbox, { filename: 'ui-core.js' });
  vm.runInContext(viewCompanions, sandbox, { filename: 'view-companions.js' });
  vm.runInContext(appJs, sandbox, { filename: 'app.js' });
  LIVE_SANDBOXES.push(sandbox);

  await new Promise((r) => setTimeout(r, 40));
  sandbox.__wisp.showView('companions');
  await new Promise((r) => setTimeout(r, 60));

  return { sandbox, byId };
}

await runCase('D1. 渲染层：未上报提示、正常摘要与完整槽/备忘、过期态、IPC 失败保留旧值、切人防竞态与 U1 折叠', async () => {
  let mode = 'never-reported';
  let statusMode = 'in-world';
  let slowResolveA = null;
  let delayedStatusResolve = null;

  const ok = (value) => ({ ok: true, value });
  const { sandbox, byId } = await bootRendererSandbox(
    async (entityId) => {
      if (mode === 'never-reported') {
        return ok({ activity: null, slots: [], workingNotes: [], reportedAt: null, stale: false });
      }
      if (mode === 'active') {
        return ok({
          activity: {
            name: 'very_long_identifier_012345678901234567890123456789',
            state: 'running',
            startedAt: '2026-11-30T12:00:00.000Z',
            durationSec: 125,
          },
          slots: [
            { slotId: 'slot.one', title: '状态一', text: '正常', updatedAt: '2026-11-30T12:02:00.000Z' },
            { slotId: 'slot.two', title: '状态二', text: '良好', updatedAt: '2026-11-30T12:02:00.000Z' },
            { slotId: 'slot.three', title: '状态三', text: '稳健', updatedAt: '2026-11-30T12:02:00.000Z' },
          ],
          workingNotes: ['完成清单第一项'],
          reportedAt: '2026-11-30T12:02:05.000Z',
          stale: false,
        });
      }
      if (mode === 'ipc-error') {
        return { ok: false, error: { code: 'TEMPORARY_ERROR', message: '网络抖动' } };
      }
      if (mode === 'stale') {
        return ok({
          activity: null,
          slots: [],
          workingNotes: [],
          reportedAt: '2026-11-30T11:00:00.000Z',
          stale: true,
        });
      }
      if (mode === 'race' && entityId === 'ent-a') {
        return await new Promise((resolve) => {
          slowResolveA = resolve;
        });
      }
      return ok({
        activity: { name: 'plana_task', state: 'idle', startedAt: '2026-11-30T12:03:00.000Z', durationSec: 10 },
        slots: [],
        workingNotes: [],
        reportedAt: '2026-11-30T12:03:10.000Z',
        stale: false,
      });
    },
    async (entityId) => {
      if (statusMode === 'delay-in-world') {
        await new Promise((resolve) => {
          delayedStatusResolve = resolve;
        });
      }
      return ok({
        entityId,
        games: [
          {
            pluginId: 'wisp-plugin-sim',
            gameId: 'simworld',
            state: statusMode === 'idle' ? 'idle' : 'in-world',
            worldLabel: '演示世界',
            identityMode: 'default-name',
            identityFieldNames: [],
            joinCount: 1,
            lastJoinResult: statusMode === 'idle' ? null : 'joined',
          },
        ],
      });
    },
  );

  // 触发首次选中 ent-a
  const chatEntity = byId.get('chat-entity');
  chatEntity.value = 'ent-a';
  for (const fn of chatEntity.listeners.get('change') ?? []) fn();
  await new Promise((r) => setTimeout(r, 30));

  // 1) 未上报：明确显示「尚未收到状态上报」，备忘区隐藏
  assert.ok(
    byId.get('chat-playbar').textContent.includes('尚未收到状态上报'),
    `顶栏应明确提示尚未收到状态上报，实际 playbar=${JSON.stringify(byId.get('chat-playbar').textContent)} peer=${JSON.stringify(byId.get('chat-peer-name').textContent)} entityMsg=${JSON.stringify(byId.get('entity-message').textContent)}`,
  );
  assert.ok(byId.get('insp-state-list').textContent.includes('尚未收到状态上报'), '检视器应提示尚未收到状态上报');
  assert.equal(byId.get('insp-state-notes-wrap').hidden, true, '无工作备忘时应隐藏折叠块');

  // 2) 正常活跃态：顶栏显示活动+持续时长+前 2 槽+「还有 1 项」；检视器显示 3 槽 + 备忘可见；长串折叠过 U1
  mode = 'active';
  await sandbox.__wisp.views.companions.onEnter();
  await new Promise((r) => setTimeout(r, 30));
  const playbarText = byId.get('chat-playbar').textContent;
  assert.ok(playbarText.includes('已持续 2 分 5 秒'), `顶栏应含持续时长，实际：${playbarText}`);
  assert.ok(playbarText.includes('状态一：正常'), '顶栏应展示前两槽');
  assert.ok(playbarText.includes('还有 1 项'), '超过两槽应显示「还有 N 项」');
  assert.equal(byId.get('insp-state-count').textContent, '3');
  assert.equal(byId.get('insp-state-notes-wrap').hidden, false);
  assert.ok(byId.get('insp-state-notes').textContent.includes('完成清单第一项'));

  // U1 40-char token 扫描检查
  const tokenRe = /[A-Za-z0-9_-]{40,}/g;
  assert.equal(playbarText.match(tokenRe), null, `顶栏不得含 >=40 连续串：${playbarText}`);
  assert.equal(
    byId.get('insp-state-activity').textContent.match(tokenRe),
    null,
    '检视器活动行不得含 >=40 连续串',
  );

  // 3) 单次 IPC 失败：保留上一份好数据，不闪空
  mode = 'ipc-error';
  await sandbox.__wisp.views.companions.onEnter();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(byId.get('insp-state-count').textContent, '3', 'IPC 临时失败不得清空上一份好数据');
  assert.ok(byId.get('insp-state-hint').textContent.includes('读取失败'));

  // 4) 过期态（不重复渲染两行「状态信息已过期」）
  mode = 'stale';
  await sandbox.__wisp.views.companions.onEnter();
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(byId.get('chat-playbar').textContent.includes('状态信息已过期'));
  assert.equal(byId.get('insp-state-activity').textContent, '', '过期态活动行应留空避免与槽列表重复');
  assert.ok(byId.get('insp-state-list').textContent.includes('状态信息已过期'));
  assert.equal(byId.get('insp-state-notes-wrap').hidden, true);

  // 5) 切人竞态：ent-a 慢包发出去后立刻切 ent-b，ent-a 慢包后到不得覆盖 ent-b
  mode = 'race';
  await sandbox.__wisp.views.companions.onEnter();
  chatEntity.value = 'ent-b';
  for (const fn of chatEntity.listeners.get('change') ?? []) fn();
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(byId.get('insp-state-activity').textContent.includes('plana_task'));

  if (slowResolveA !== null) {
    slowResolveA(
      ok({
        activity: { name: 'late_arona_stale_packet', state: 'bad', startedAt: '2026-11-30T12:00:00.000Z', durationSec: 99 },
        slots: [],
        workingNotes: [],
        reportedAt: '2026-11-30T12:04:00.000Z',
        stale: false,
      }),
    );
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.ok(
    byId.get('insp-state-activity').textContent.includes('plana_task'),
    '切人后 ent-a 的慢回包不得覆盖 ent-b 的状态',
  );
  assert.ok(!byId.get('insp-state-activity').textContent.includes('late_arona_stale_packet'));

  // 5b) 其他实体写入 entityPlayMap 不得误清当前选中伙伴的实时状态槽；
  //     真实 idle 游玩态下即使 loadPlayState 返回非空对象 { reportedAt: null }，
  //     也必须直命中 snap !== null && !hasActivePlay 分支展示「暂无状态数据」而非「尚未收到状态上报」
  const otherMap = Object.assign({}, sandbox.__wisp.store.get('entityPlayMap') || {});
  otherMap['ent-a'] = { entityId: 'ent-a', games: [{ pluginId: 'wisp-plugin-sim', gameId: 'simworld', state: 'idle' }] };
  sandbox.__wisp.store.set('entityPlayMap', otherMap);
  assert.ok(
    byId.get('insp-state-activity').textContent.includes('plana_task'),
    '其他伙伴写入 entityPlayMap 不得误清当前选中伙伴的状态槽',
  );

  // 切为真实 idle 状态 + never-reported 空快照：play.status 与 play.state 双返回后仍为「暂无状态数据」
  statusMode = 'idle';
  mode = 'never-reported';
  await sandbox.__wisp.views.companions.refresh();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(byId.get('insp-state-activity').textContent, '', 'idle 游玩态活动行应为空');
  assert.ok(
    byId.get('insp-state-list').textContent.includes('暂无状态数据'),
    'idle 游玩态下收到 { reportedAt: null } 空快照必须展示「暂无状态数据」',
  );
  assert.ok(
    !byId.get('insp-state-list').textContent.includes('尚未收到状态上报'),
    'idle 游玩态不得误显示「尚未收到状态上报」',
  );

  // 5c) 时序竞态：loadPlayState 先返回 { reportedAt: null }，随后 refreshPlayStatus 返回 in-world
  //     → 文案必须自动从「暂无状态数据」切换为「尚未收到状态上报」
  statusMode = 'delay-in-world';
  delayedStatusResolve = null;
  const refreshPromise = sandbox.__wisp.views.companions.refresh();
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(delayedStatusResolve !== null, 'play.status 应处于挂起状态');
  assert.ok(
    byId.get('insp-state-list').textContent.includes('暂无状态数据'),
    'play.status 尚未切到 in-world 前仍显示「暂无状态数据」',
  );
  delayedStatusResolve();
  await refreshPromise;
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(
    byId.get('insp-state-list').textContent.includes('尚未收到状态上报'),
    'play.status 随后确认 in-world 时必须自动切换为「尚未收到状态上报」',
  );
  statusMode = 'in-world';

  // 6) 取消选中（clearSelection）必须立即清空检视器实时状态区，不得残留上一个伙伴
  chatEntity.value = '';
  for (const fn of chatEntity.listeners.get('change') ?? []) fn();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(byId.get('insp-state-activity').textContent, '', '取消选中后活动行必须清空');
  assert.equal(byId.get('insp-state-count').textContent, '', '取消选中后槽计数必须清空');
  assert.ok(byId.get('insp-state-list').textContent.includes('暂无状态数据'), '取消选中后应回落为暂无状态数据');
  assert.equal(byId.get('insp-state-notes-wrap').hidden, true, '取消选中后工作备忘应隐藏');
});

// ===========================================================================
// E. 零游戏专词静态审计
// ===========================================================================

await runCase('E1. 状态槽内核与桌面端实现零具体游戏专词（且无 innerHTML）', async () => {
  const bannedWords = [
    'minecraft',
    'mineflayer',
    'prismarine',
    '挖矿',
    '方块',
    '血量',
    '红石',
    '钻石',
    '岩浆',
    '僵尸',
    '背包',
    '合成',
  ];
  const files = [
    'packages/play-api/src/index.ts',
    'src/play/state-slot-store.ts',
    'src/builtin-plugins/play/index.ts',
    'src/builtin-plugins/play/adapter-registry.ts',
  ];
  for (const rel of files) {
    const src = await readFile(join(repoRoot, rel), 'utf8');
    const lower = src.toLowerCase();
    for (const word of bannedWords) {
      assert.ok(!lower.includes(word), `${rel} 含游戏专词「${word}」`);
    }
  }
  const viewSrc = await readFile(join(repoRoot, 'src/desktop/renderer/view-companions.js'), 'utf8');
  assert.ok(!viewSrc.includes('innerHTML'), 'view-companions.js 严禁使用 innerHTML');
});

summary('E13 Phase 2-B-2 实时状态槽全链路验证');
process.exit(exitCodeForFailures());
