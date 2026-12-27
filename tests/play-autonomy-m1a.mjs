/**
 * MK15 — WISP 通用游戏陪伴自主架构 M1-A 全面验证：
 *
 *   1. ActionLogStore 单元测试：参数校验（PlayActionError）、90s 同类折叠与显著度提升、
 *      100 条环形上限、30min 过期清理（含乱序 occurredAtMs 清理）、sinceSeq/kind/limit 查询与 bodyId 对账；
 *   2. Cordis @wisp/play 集成：recordAction 绑定守卫、onBodyBound 就绪后再起周期时钟（join 慢握手不误触）、
 *      leave / onBodyLost / 插件卸载 / 实体离场四点同步清理；
 *   3. 纯聊天实体零污染与动态工具显隐：非游玩实体及 reflection 后台循环零注入、零 play_* 工具；
 *   4. Playbook 分层供给：索引 2400 字裁剪、play_consult_playbook 8000 字裁剪 + 附带 WorldNotes + 缺省章节提示；
 *   5. 真实 EntityLoopRunner + GlobalScheduler + @wisp/plugin-silence + @wisp/play：
 *      - 调度器单次签发 eventId 在 agent/pre-turn 转 external 并遵守 stay_silent 零幻觉入库；
 *      - 伪造 sourceKind:'schedule' 仍被 GlobalScheduler 以 TASK_DISABLED 拒收；
 *      - 入队后失活/离场事件按 play-autonomy-stale 干净跳过；
 *      - 第 0 步 DEFAULT_POLICY.taskTypes.idle (12/h) 与直接前台 idle 拒收契约零回归；
 *   6. 自适应节律 25s->45s 退避与高显著行动立即拉回、120/h 滑窗配额、活跃回合防撞车（含 pre-turn skip 防卡死）、modelOverride；
 *   7. 自主求助防骚扰门控（45s 冷却 / 2 次未回应 4min 退避 / ui-user 与游戏玩家账号触发均不受限并立即清零）与生命周期撤防；
 *   8. M1-A 内核文件零游戏专词静态门禁扫描。
 */

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  PLAY_ACTION_LOG_COLLAPSE_WINDOW_MS,
  PLAY_ACTION_LOG_MAX_ENTRIES,
  PLAY_ACTION_LOG_RECENT_PROMPT_LIMIT,
  PLAY_ACTION_LOG_TTL_MS,
  PLAY_PLAYBOOK_INDEX_MAX_CHARS,
  PLAY_PLAYBOOK_SECTION_MAX_CHARS,
  PlayActionError,
} from '@wisp/play-api';
import { defineTool } from '@wisp/plugin-api';

import { check, cleanup, eq, exitCodeForFailures, makeDataDir, repoRoot, summary } from './lib/harness.mjs';

const testsDir = fileURLToPath(new URL('.', import.meta.url));
const distDir = process.env['WISP_DIST']
  ? isAbsolute(process.env['WISP_DIST'])
    ? process.env['WISP_DIST']
    : resolve(testsDir, process.env['WISP_DIST'])
  : resolve(testsDir, '../dist');

const distUrl = (rel) => pathToFileURL(join(distDir, rel)).href;

const { CordisHost } = await import(distUrl('core-plugin/index.js'));
const { ToolRegistryService } = await import(distUrl('loop/tool-registry.js'));
const { registerKernelSafetyGuards } = await import(distUrl('loop/tool-pipeline.js'));
const { PromptRegistryService } = await import(distUrl('loop/prompt-registry.js'));
const { EntityLoopRunner } = await import(distUrl('loop/entity-loop.js'));
const { GlobalScheduler } = await import(distUrl('scheduler/index.js'));
const { QuotaLedger } = await import(distUrl('kernel/quota-ledger.js'));
const { Gate, ResultCommitFence } = await import(distUrl('kernel/gate.js'));
const { ManualClock } = await import(distUrl('kernel/clock.js'));
const { DEFAULT_POLICY } = await import(distUrl('kernel/policy.js'));
const { GatewayRegistry, StubGateway } = await import(distUrl('provider/index.js'));
const { MemoryStore, MemoryProvisioner } = await import(distUrl('memory/index.js'));
const { WorldNotesStore } = await import(distUrl('play/world-notes.js'));
const { ActionLogStore } = await import(distUrl('play/action-log-store.js'));
const { DEFAULT_PLAY_AUTONOMY_CONFIG } = await import(distUrl('play/autonomy-scheduler.js'));
const playMod = await import(distUrl('builtin-plugins/play/index.js'));
const { default: playPlugin, fetchPlaybookIndexSafe } = playMod;
const { renderPlaySituationContext } = await import(distUrl('builtin-plugins/play/prompt-context.js'));
const memoryPlugin = (await import(distUrl('builtin-plugins/memory/index.js'))).default;
const silencePlugin = (await import(distUrl('builtin-plugins/silence/index.js'))).default;
const uiChannelPlugin = (await import(distUrl('builtin-plugins/ui-channel/index.js'))).default;

function uiSayFrame(callId, text, thought = '') {
  return {
    text: thought,
    toolCalls: [{ callId, name: 'ui_say', arguments: { text } }],
    stopReason: 'tool_use',
  };
}

async function runCase(label, fn) {
  try {
    await fn();
    check(label, true, 'ok');
  } catch (err) {
    check(label, false, err instanceof Error ? `${err.message}\n${err.stack}` : String(err));
  }
}

function createFakeTimerHarness(clock) {
  let nextId = 1;
  const timers = new Map();
  return {
    timers,
    setTimer(fn, ms) {
      const id = nextId++;
      timers.set(id, { id, fn, delayMs: ms, fireAtMs: clock.wallNow() + ms });
      return id;
    },
    clearTimer(handle) {
      timers.delete(handle);
    },
    activeList() {
      return [...timers.values()].sort((a, b) => a.fireAtMs - b.fireAtMs || a.id - b.id);
    },
    async fireNext(advanceClock = true) {
      const sorted = this.activeList();
      if (sorted.length === 0) {
        throw new Error('Expected at least 1 active autonomy timer, got 0');
      }
      const next = sorted[0];
      timers.delete(next.id);
      if (advanceClock) {
        const delta = Math.max(0, next.fireAtMs - clock.wallNow());
        if (delta > 0) clock.advance(delta);
      }
      next.fn();
      await new Promise((r) => setImmediate(r));
      return next;
    },
  };
}

function makePersona(name) {
  const files = {
    'IDENTITY.md': `我是${name}，运行在 wisp 微内核里的测试伙伴。`,
    'SAFETY.md': '如实表达，不编造记忆，遵守安全边界。',
    'SPEECH_STYLE.md': '简洁自然。',
    'RELATIONSHIPS.md': '用户是长期相伴的朋友。',
  };
  return {
    files,
    fingerprint: `sha256:${'a'.repeat(64)}`,
    bytes: {
      'IDENTITY.md': Buffer.byteLength(files['IDENTITY.md'], 'utf8'),
      'SAFETY.md': Buffer.byteLength(files['SAFETY.md'], 'utf8'),
      'SPEECH_STYLE.md': Buffer.byteLength(files['SPEECH_STYLE.md'], 'utf8'),
      'RELATIONSHIPS.md': Buffer.byteLength(files['RELATIONSHIPS.md'], 'utf8'),
    },
  };
}

function makeEntityConfig(entityId, displayName) {
  return {
    schemaVersion: 1,
    id: entityId,
    displayName,
    createdAt: '2026-11-30T00:00:00.000Z',
    updatedAt: '2026-11-30T00:00:00.000Z',
    configVersion: 1,
    persona: { dir: 'persona', fingerprint: `sha256:${'a'.repeat(64)}` },
    model: {
      providerId: 'stub',
      modelId: 'stub-model',
      params: {
        temperature: 0.7,
        topP: 1,
        maxOutputTokens: 256,
        contextWindowTokens: 8192,
        timeoutMs: 10_000,
      },
    },
    flags: {
      memory: 'full',
      idle: false,
    },
  };
}

function makeTrigger(overrides = {}) {
  return {
    eventId: `evt-${randomUUID()}`,
    sourceKind: 'ui-user',
    taskType: 'user',
    sourceActorId: 'user-1',
    content: '最近怎么样？',
    allowSilence: false,
    maxStepsPerTurn: 6,
    rootId: null,
    createdAtMs: 1_800_000_000_000,
    meta: {},
    ...overrides,
  };
}

function makeFakeGameAdapter(overrides = {}) {
  const joinedCalls = [];
  const leftCalls = [];
  const liveBodies = new Map();
  const bodyLostListeners = new Set();
  let bodySeq = 0;

  const pluginId = overrides.pluginId ?? 'wisp-plugin-fakegame';
  const adapter = {
    gameId: overrides.gameId ?? 'sandbox-craft',
    pluginId,
    displayName: overrides.displayName ?? 'Sandbox Craft',
    addressSchema: {
      type: 'object',
      properties: {
        host: { type: 'string', minLength: 1 },
        port: { type: 'integer', minimum: 1, maximum: 65535 },
      },
      required: ['host', 'port'],
    },
    identitySchema: {
      type: 'object',
      properties: {
        username: { type: 'string', minLength: 1 },
      },
      required: ['username'],
    },
    identityUsernameOnly: true,
    defaultIdentity(displayName) {
      const clean = displayName.replace(/[^a-zA-Z0-9_]/g, '') || 'Wisp';
      return { username: clean.slice(0, 16) };
    },
    async join(scope, request) {
      joinedCalls.push({ entityId: scope.entityId, request });
      if (typeof overrides.onJoin === 'function') {
        const custom = await overrides.onJoin(scope, request);
        if (custom && !custom.ok) return custom;
        const bodyId = custom?.bodyId ?? `body-${++bodySeq}`;
        liveBodies.set(scope.entityId, bodyId);
        return { ok: true, bodyId };
      }
      const bodyId = `body-${++bodySeq}`;
      liveBodies.set(scope.entityId, bodyId);
      return { ok: true, bodyId };
    },
    async leave(scope, reason) {
      leftCalls.push({ entityId: scope.entityId, reason });
      liveBodies.delete(scope.entityId);
    },
    isBodyLive(entityId) {
      return liveBodies.has(entityId);
    },
    onBodyLost(cb) {
      bodyLostListeners.add(cb);
      return () => bodyLostListeners.delete(cb);
    },
    ...(overrides.playbook !== undefined ? { playbook: overrides.playbook } : {}),
    ...(overrides.speechChannel !== undefined ? { speechChannel: overrides.speechChannel } : {}),
  };

  return {
    adapter,
    joinedCalls,
    leftCalls,
    liveBodies,
    bodyLostListeners,
    emitBodyLost(entityId, kind = 'disconnected', detail = 'lost') {
      liveBodies.delete(entityId);
      for (const cb of [...bodyLostListeners]) {
        cb(entityId, kind, detail);
      }
    },
  };
}

/**
 * 为实体造一个确定的自选角色名。
 *
 * 内核不再把中文显示名静默哈希成名字，所以想进服就得像模型一样自己取一个。
 */
function chosenNameOf(entityId) {
  const ascii = String(entityId).replace(/[^A-Za-z0-9_]/g, '_');
  const body = ascii.length >= 3 ? ascii : `${ascii}bot`;
  return body.slice(0, 16);
}

async function createFullHarness(options = {}) {
  const dataDir = await makeDataDir('wisp-m1a-');
  await mkdir(join(dataDir, 'kernel'), { recursive: true });

  const clock = new ManualClock(1_800_000_000_000);
  const timerHarness = createFakeTimerHarness(clock);
  const gate = new Gate();
  gate.setPhase('running');
  const commitFence = new ResultCommitFence();

  const ledger = await QuotaLedger.open(join(dataDir, 'kernel', 'quota.journal'), {
    createIfMissing: true,
  });

  const policy = {
    ...DEFAULT_POLICY,
    global: {
      maxConcurrent: 4,
      requestsPerMinute: 200,
      requestsPerHour: 2000,
      tokensPerHour: null,
    },
    providerDefaults: {
      maxConcurrent: 4,
      requestsPerMinute: null,
      requestsPerHour: null,
    },
    entityDefaults: {
      maxConcurrent: 1,
      requestsPerMinute: 200,
      requestsPerHour: 2000,
    },
  };

  const registry = new GatewayRegistry();
  const stub = new StubGateway('stub', { mode: 'scripted', usageKnown: true });
  registry.register(stub);

  const bootId = `boot-${randomUUID()}`;
  const activeEntities = new Set();
  const entityStatuses = new Map();

  const makeStamp = (entityId) => ({
    bootId,
    entityId,
    runEpoch: 1,
    controlEpoch: 1,
    configVersion: 1,
    personaFingerprint: `sha256:${'a'.repeat(64)}`,
    session: null,
  });

  const isStampCurrent = (stamp) => {
    if (stamp.bootId !== bootId) return { ok: false, reason: 'bootId mismatch' };
    if (!activeEntities.has(stamp.entityId)) return { ok: false, reason: 'entity inactive' };
    return { ok: true };
  };

  const scheduler = new GlobalScheduler({
    policy,
    ledger,
    clock,
    gate,
    registry,
    bootId,
    isCurrentStamp: isStampCurrent,
  });

  const memoryStore = new MemoryStore();
  await memoryStore.start();
  const provisioner = new MemoryProvisioner(memoryStore, dataDir);
  const worldNotesStore = new WorldNotesStore({ dataDir, now: () => clock.wallNow() });

  const host = new CordisHost({
    kernel: {
      bootId,
      dataDir,
      gate,
      clock,
      version: '0.2.0-test',
    },
  });

  const tools = new ToolRegistryService(host.rootCtx);
  const prompts = new PromptRegistryService(host.rootCtx);

  registerKernelSafetyGuards(tools, {
    gate,
    isCurrentStamp: (stamp) => isStampCurrent(stamp).ok,
    isEntityActive: (entityId) => activeEntities.has(entityId),
  });

  let autonomyScheduler = null;
  let brokerRef = null;
  let runnerRef = null;

  await options.beforePlayPlugin?.(host.rootCtx, dataDir);
  host.rootCtx.plugin(memoryPlugin);
  host.rootCtx.plugin(silencePlugin);
  host.rootCtx.plugin(uiChannelPlugin);
  const playFiber = host.rootCtx.plugin(playPlugin, {
    dataDir,
    now: () => clock.wallNow(),
    worldNotesStore,
    entityInactive: (entityId) => (entityStatuses.get(entityId) ?? 'active') !== 'active',
    ...(options.skipIsMainLoopBusy === true
      ? {}
      : { isMainLoopBusy: (entityId) => runnerRef?.isLoopBusy(entityId, 'main') ?? false }),
    ...(options.playbookIndexTimeoutMs === undefined
      ? {}
      : { playbookIndexTimeoutMs: options.playbookIndexTimeoutMs }),
    autonomy: options.autonomy ?? {},
    autonomyTimers: {
      setTimer: (fn, ms) => timerHarness.setTimer(fn, ms),
      clearTimer: (h) => timerHarness.clearTimer(h),
    },
    onBrokerReady: (b) => {
      brokerRef = b;
    },
    onAutonomySchedulerReady: (s) => {
      autonomyScheduler = s;
    },
  });
  await playFiber.inertia;

  const runner = new EntityLoopRunner({
    scheduler,
    tools,
    prompts,
    gate,
    commitFence,
    clock,
    getWorkStamp: makeStamp,
    isCurrentStamp: isStampCurrent,
    isEntityActive: (entityId) => activeEntities.has(entityId),
    getEntityPolicy: () => policy.entityDefaults,
    maxInputTokens: policy.request.maxInputTokens,
  });
  runnerRef = runner;
  host.entities.setTurnExecutor(runner.asExecutor());

  const handles = new Map();

  async function attachEntity(displayName) {
    const entityId = `ent-${randomUUID().slice(0, 8)}`;
    const memory = await provisioner.openHandle(entityId);
    handles.set(entityId, memory);
    activeEntities.add(entityId);
    entityStatuses.set(entityId, 'active');
    const scope = await host.entities.attachEntity({
      entityId,
      memory,
      persona: makePersona(displayName),
      config: makeEntityConfig(entityId, displayName),
    });
    return { entityId, scope, memory };
  }


  async function joinWorldForEntity(entityId, adapterInfo, label = '测试服', addr = { host: '127.0.0.1', port: 25565 }) {
    await host.control.dispatch('play.presence.report', {
      pluginId: adapterInfo.adapter.pluginId,
      label,
      address: addr,
    });
    const sit = await host.rootCtx.play.situationOf(entityId);
    assert.ok(sit.offers.length > 0, 'joinable offer should exist');
    const offerId = sit.offers[0].offerId;
    const scope = host.entities.get(entityId);
    const [joinResult] = await host.rootCtx.tools.executeBatch(
      [
        {
          callId: `join-${randomUUID()}`,
          name: 'play_join_world',
          arguments: { offerId, username: chosenNameOf(entityId) },
        },
      ],
      (call) => ({
        entityId,
        loopId: 'main',
        loopKind: 'main',
        turnId: `turn-${randomUUID()}`,
        trigger: makeTrigger(),
        callId: call.callId,
        stamp: makeStamp(entityId),
        signal: new AbortController().signal,
        memory: scope.memory,
        concludeTurn: () => {},
        deferContext: () => {},
        recordExternalSpeech: () => {},
      }),
      scope.ctx,
    );
    assert.equal(joinResult.isError, false, joinResult.content);
    assert.ok(joinResult.content.includes('已加入'), joinResult.content);
    return brokerRef.activeWorldOf(entityId);
  }

  function setEntityStatus(entityId, status) {
    entityStatuses.set(entityId, status);
    if (status === 'active') activeEntities.add(entityId);
    else activeEntities.delete(entityId);
    autonomyScheduler?.onEntityStatusChange(entityId, status);
  }

  async function destroy() {
    runner.dispose();
    stub.releaseAllBarriers();
    await host.dispose();
    for (const h of handles.values()) h.revoke();
    handles.clear();
    await memoryStore.stop();
    await ledger.close();
    await cleanup(dataDir);
  }

  return {
    dataDir,
    clock,
    timerHarness,
    gate,
    scheduler,
    ledger,
    stub,
    host,
    tools,
    prompts,
    runner,
    worldNotesStore,
    entityStatuses,
    setEntityStatus,
    get autonomyScheduler() {
      return autonomyScheduler;
    },
    get broker() {
      return brokerRef;
    },
    attachEntity,
    joinWorldForEntity,
    makeStamp,
    destroy,
  };
}

// ===========================================================================
// 1. ActionLogStore 单元测试
// ===========================================================================
console.log('=== 1. ActionLogStore 单元测试 ===');

await runCase('1a. ActionLogStore 参数校验、90s 折叠、显著度提升与 seq 单调递增', async () => {
  let now = 1_800_000_000_000;
  const store = new ActionLogStore({ now: () => now });

  // 非法入参抛 PlayActionError('ACTION_BAD_ARG')
  assert.throws(
    () =>
      store.record({
        entityId: '',
        pluginId: 'p1',
        kind: 'acquire',
        activityName: 'gather',
        summary: 'test',
      }),
    (err) => err instanceof PlayActionError && err.code === 'ACTION_BAD_ARG',
  );
  assert.throws(
    () =>
      store.record({
        entityId: 'e1',
        pluginId: 'p1',
        kind: 'invalid_kind',
        activityName: 'gather',
        summary: 'test',
      }),
    (err) => err instanceof PlayActionError && err.code === 'ACTION_BAD_ARG',
  );
  assert.throws(
    () =>
      store.record({
        entityId: 'e1',
        pluginId: 'p1',
        kind: 'acquire',
        activityName: 'gather',
        summary: '   ',
      }),
    (err) => err instanceof PlayActionError && err.code === 'ACTION_BAD_ARG',
  );

  const r1 = store.record({
    entityId: 'e1',
    pluginId: 'p1',
    bodyId: 'b1',
    kind: 'acquire',
    activityName: 'collect',
    collapseKey: 'res-a',
    summary: '取得材料 A ×1',
    salience: 'low',
  });
  eq('r1.seq', r1.seq, 1);

  const r2 = store.record({
    entityId: 'e1',
    pluginId: 'p1',
    bodyId: 'b1',
    kind: 'notice',
    activityName: 'env',
    summary: '经过补给点',
    salience: 'normal',
  });
  eq('r2.seq', r2.seq, 2);

  // 40s 后同类折叠 -> 合并 count=3，提升最高 salience='high'，seq=3，且移至最新位置
  now += 40_000;
  const r3 = store.record({
    entityId: 'e1',
    pluginId: 'p1',
    bodyId: 'b1',
    kind: 'acquire',
    activityName: 'collect',
    collapseKey: 'res-a',
    summary: '取得材料 A 累计 3 次',
    count: 2,
    salience: 'high',
  });
  eq('r3.seq', r3.seq, 3);
  eq('r3.count', r3.count, 3);
  eq('r3.salience', r3.salience, 'high');

  const afterCollapse = store.readByEntity({ entityId: 'e1' });
  eq('折叠后条数为 2', afterCollapse.entries.length, 2);
  eq('最新条为折叠后的 seq 3', afterCollapse.entries[1].seq, 3);

  // 超过 90s 不再折叠，开新条目
  now += PLAY_ACTION_LOG_COLLAPSE_WINDOW_MS + 1;
  const r4 = store.record({
    entityId: 'e1',
    pluginId: 'p1',
    bodyId: 'b1',
    kind: 'acquire',
    activityName: 'collect',
    collapseKey: 'res-a',
    summary: '新一轮采集',
  });
  eq('超窗新记录 seq=4', r4.seq, 4);
  eq('超窗新记录 count=1', r4.count, 1);
  eq('列表长度变为 3', store.readByEntity({ entityId: 'e1' }).entries.length, 3);

  // 清理后 seq 依然单调递增不回绕
  store.clearByPlugin('e1', 'p1');
  const r5 = store.record({
    entityId: 'e1',
    pluginId: 'p1',
    kind: 'mode',
    activityName: 'follow',
    summary: '继续跟随',
  });
  eq('清理后 seq 继续从 5 递增', r5.seq, 5);
});

await runCase('1b. 100 条环形上限、30min 过期清理（含乱序 occurredAtMs）与 bodyId 对账', async () => {
  let now = 1_800_000_000_000;
  const store = new ActionLogStore({ now: () => now });

  // 验证 100 条上限
  for (let i = 1; i <= PLAY_ACTION_LOG_MAX_ENTRIES + 5; i += 1) {
    store.record({
      entityId: 'e-ring',
      pluginId: 'p1',
      kind: 'notice',
      activityName: 'step',
      summary: `记录 #${i}`,
    });
  }
  const ringAll = store.readByEntity({ entityId: 'e-ring', limit: 50 });
  eq('limit 硬上限限制为 50', ringAll.entries.length, 50);
  eq('latestSeq=105', ringAll.latestSeq, 105);
  const firstHalf = store.readByEntity({ entityId: 'e-ring', sinceSeq: 0, limit: 50 });
  // recentForPrompt(limit=100) 返回最近 50 条，内部环形保留 100 条（seq 6..105）
  const since5 = store.readByEntity({ entityId: 'e-ring', sinceSeq: 5, limit: 50 });
  assert.ok(since5.entries[0].seq >= 56, 'newest 50 retained when sinceSeq=5 & limit=50');
  const since6 = store.readByEntity({ entityId: 'e-ring', sinceSeq: 6, limit: 50 });
  assert.equal(since6.entries.length, 50);
  assert.ok(firstHalf.entries.length === 50);
  // 校验 seq<=5 已被淘汰（用 100 上限验证：sinceSeq=0 limit=1 的方式不可反向看头，可用小 maxEntries 精准验证或 sinceSeq）
  const smallStore = new ActionLogStore({ now: () => now, maxEntries: 5 });
  for (let i = 1; i <= 8; i += 1) {
    smallStore.record({ entityId: 'e-sm', pluginId: 'p1', kind: 'notice', activityName: 'a', summary: `s${i}` });
  }
  const smallRes = smallStore.readByEntity({ entityId: 'e-sm' });
  assert.deepEqual(smallRes.entries.map((e) => e.seq), [4, 5, 6, 7, 8]);

  // 乱序 occurredAtMs 过期清理：先写一条当前 fresh，再写一条已接近过期的高龄 occurredAtMs
  const ttlStore = new ActionLogStore({ now: () => now });
  ttlStore.record({
    entityId: 'e-ttl',
    pluginId: 'p1',
    kind: 'notice',
    activityName: 'fresh',
    summary: '新鲜事件',
    occurredAtMs: now,
  });
  ttlStore.record({
    entityId: 'e-ttl',
    pluginId: 'p1',
    kind: 'notice',
    activityName: 'late-old',
    summary: '延迟上报的高龄事件',
    occurredAtMs: now - (PLAY_ACTION_LOG_TTL_MS - 1_000),
  });
  now += 2_000;
  const afterTtl = ttlStore.readByEntity({ entityId: 'e-ttl' });
  eq('乱序高龄事件必须被清理，新鲜事件保留', afterTtl.entries.length, 1);
  eq('保留的新鲜事件为 fresh', afterTtl.entries[0].activityName, 'fresh');

  // 已过期补报不挤出满桶新鲜记录（先于时钟推进验证）
  const staleOut = smallStore.record({
    entityId: 'e-sm',
    pluginId: 'p1',
    kind: 'notice',
    activityName: 'ancient',
    summary: '已过期历史事件',
    occurredAtMs: now - PLAY_ACTION_LOG_TTL_MS - 1_000,
  });
  eq('已超 TTL 历史补报返回 seq=0 不污染环形桶', staleOut.seq, 0);
  assert.deepEqual(
    smallStore.readByEntity({ entityId: 'e-sm' }).entries.map((e) => e.seq),
    [4, 5, 6, 7, 8],
    '满桶有效记录绝不能被已过期事件挤出',
  );

  // 未来时间戳夹紧 <= now
  const futureEntry = ttlStore.record({
    entityId: 'e-fut',
    pluginId: 'p1',
    kind: 'notice',
    activityName: 'future-clamped',
    summary: '未来事件被夹紧',
    occurredAtMs: now + 9_999_999,
  });
  eq('未来时间戳必须被夹紧至 now', futureEntry.lastAtMs, now);
  now += PLAY_ACTION_LOG_TTL_MS + 1;
  eq('夹紧后的事件按正常 TTL 过期', ttlStore.readByEntity({ entityId: 'e-fut' }).entries.length, 0);

  // reconcileBoundBody 与 bodyId 精确清理
  const recStore = new ActionLogStore({ now: () => now });
  recStore.record({ entityId: 'e-b', pluginId: 'p1', bodyId: 'old-body', kind: 'task', activityName: 't1', summary: '旧连接残留' });
  recStore.record({ entityId: 'e-b', pluginId: 'p1', kind: 'task', activityName: 't2', summary: '握手预写' });
  recStore.reconcileBoundBody('e-b', 'p1', 'new-body');
  const afterRec = recStore.readByEntity({ entityId: 'e-b' });
  eq('reconcile 驱逐 old-body 保留并补绑 new-body', afterRec.entries.length, 1);
  eq('补绑为 new-body', afterRec.entries[0].bodyId, 'new-body');

  recStore.clearByPlugin('e-b', 'p1', 'old-body');
  eq('旧 bodyId 清理不得误删 new-body', recStore.readByEntity({ entityId: 'e-b' }).entries.length, 1);
  recStore.clearByPlugin('e-b', 'p1', 'new-body');
  eq('匹配 bodyId 后清理成功', recStore.readByEntity({ entityId: 'e-b' }).entries.length, 0);
});

// ===========================================================================
// 2. Cordis @wisp/play 集成与四点清理
// ===========================================================================
console.log('\n=== 2. Cordis @wisp/play 集成与四点清理 ===');

await runCase('2. recordAction 绑定守卫、join 延迟就绪不起早钟，四点生命周期全清理', async () => {
  const h = await createFullHarness();
  try {
    const { entityId, scope } = await h.attachEntity('白子');

    let resolveJoin = null;
    let markJoinEntered = null;
    const joinEntered = new Promise((r) => {
      markJoinEntered = r;
    });
    const fake = makeFakeGameAdapter({
      playbook: {
        getIndex: () => ({ guardrails: ['红线'], topics: [{ sectionId: 'a', title: 'A', summary: 'S' }] }),
        getSection: () => null,
      },
      async onJoin() {
        markJoinEntered();
        await new Promise((r) => {
          resolveJoin = r;
        });
        return { ok: true, bodyId: 'body-slow-1' };
      },
    });
    const disposeAdapter = h.host.rootCtx.play.registerGame(fake.adapter);

    // 未绑定前 recordAction 拒收
    assert.throws(
      () =>
        h.host.rootCtx.play.recordAction({
          entityId,
          pluginId: fake.adapter.pluginId,
          kind: 'task',
          activityName: 'prep',
          summary: '未绑定',
        }),
      (err) => err instanceof PlayActionError && err.code === 'ACTION_BODY_UNKNOWN',
    );

    await h.host.control.dispatch('play.presence.report', {
      pluginId: fake.adapter.pluginId,
      label: '慢连接服',
      address: { host: '10.0.0.8', port: 25565 },
    });
    const sit = await h.host.rootCtx.play.situationOf(entityId);
    const offerId = sit.offers[0].offerId;
    const target = await h.broker.resolveOfferTarget(entityId, offerId);
    const joinPromise = h.broker.performJoin(entityId, {
      offerId,
      pluginId: target.pluginId,
      saveKey: target.saveKey,
      worldKey: target.worldKey,
      chosenUsername: chosenNameOf(entityId),
    });

    // 等确定进入 onJoin() 且未 bindBody 期间：不起自主时钟，也不提前露出在世工具/目录与上下文
    await joinEntered;
    eq('慢 join 未完成 bindBody 前不得起自主时钟', h.timerHarness.timers.size, 0);
    const midJoinTools = await h.tools.listVisible({ scope, loopId: 'main', loopKind: 'main', trigger: makeTrigger() });
    eq(
      '慢 join 未 bindBody 前不露出 play_consult_playbook/play_read_action_log/play_set_goal/play_update_goal/play_world_notes_*',
      midJoinTools.some(
        (t) =>
          t.name === 'play_consult_playbook' ||
          t.name === 'play_read_action_log' ||
          t.name === 'play_set_goal' ||
          t.name === 'play_update_goal' ||
          t.name === 'play_world_notes_get' ||
          t.name === 'play_world_notes_query' ||
          t.name === 'play_world_notes_upsert' ||
          t.name === 'play_world_notes_delete',
      ),
      false,
    );
    const midJoinProviders = h.prompts.listContextProviders('main', scope.ctx);
    for (const pName of ['play-goal', 'play-playbook-index', 'play-action-recent', 'play-autonomy-guidance']) {
      const provider = midJoinProviders.find((item) => item.name === pName);
      assert.ok(provider !== undefined, `${pName} should be registered on main loop`);
      const rendered = await Promise.resolve(provider.render(scope, makeTrigger()));
      eq(`慢 join 未 bindBody 前 ${pName} 返回 null`, rendered, null);
    }

    resolveJoin();
    const joinRes = await joinPromise;
    eq('join 成功', joinRes.ok, true);
    eq('onBodyBound 后自动起 1 个自主时钟', h.timerHarness.timers.size, 1);

    // 错 bodyId 拒收，正确或省略 bodyId 放行
    assert.throws(
      () =>
        h.host.rootCtx.play.recordAction({
          entityId,
          pluginId: fake.adapter.pluginId,
          bodyId: 'wrong-body',
          kind: 'mode',
          activityName: 'escort',
          summary: '应被拒',
        }),
      (err) => err instanceof PlayActionError && err.code === 'ACTION_BODY_UNKNOWN',
    );
    const logged = h.host.rootCtx.play.recordAction({
      entityId,
      pluginId: fake.adapter.pluginId,
      kind: 'mode',
      activityName: 'escort',
      summary: '开始陪伴巡逻',
    });
    eq('自动补绑正式 bodyId', logged.bodyId, 'body-slow-1');
    eq('actionLog 可读 1 条', h.host.rootCtx.play.readActionLog({ entityId }).entries.length, 1);

    // (a) leave 清理
    await h.broker.performLeave(entityId, { reason: 'done' });
    eq('leave 后 actionLogs 清空', h.host.rootCtx.play.readActionLog({ entityId }).entries.length, 0);
    eq('leave 后自主时钟撤销', h.timerHarness.timers.size, 0);

    // 重新入服再测 (b) onBodyLost 清理
    fake.adapter.join = async (s) => {
      fake.liveBodies.set(s.entityId, 'body-2');
      return { ok: true, bodyId: 'body-2' };
    };
    await h.joinWorldForEntity(entityId, fake);
    h.host.rootCtx.play.recordAction({
      entityId,
      pluginId: fake.adapter.pluginId,
      kind: 'notice',
      activityName: 'probe',
      summary: '掉线前记录',
    });
    eq('重连后重新挂起自主时钟', h.timerHarness.timers.size, 1);
    fake.emitBodyLost(entityId, 'lost');
    for (
      let w = 0;
      w < 400 &&
      (h.broker.activeWorldOf(entityId) !== null ||
        h.host.rootCtx.play.readActionLog({ entityId }).entries.length !== 0 ||
        h.timerHarness.timers.size !== 0);
      w += 1
    ) {
      await new Promise((r) => setTimeout(r, 5));
    }
    eq('onBodyLost 后 actionLogs 清空', h.host.rootCtx.play.readActionLog({ entityId }).entries.length, 0);
    eq('onBodyLost 后自主时钟撤销', h.timerHarness.timers.size, 0);

    // 重新入服再测 (c) adapter 注销（插件卸载）清理（先越过 60s 重连冷却窗）
    h.clock.advance(60_001);
    await h.joinWorldForEntity(entityId, fake);
    h.host.rootCtx.play.recordAction({
      entityId,
      pluginId: fake.adapter.pluginId,
      kind: 'notice',
      activityName: 'probe',
      summary: '卸载前记录',
    });
    disposeAdapter();
    for (
      let w = 0;
      w < 400 &&
      (h.broker.activeWorldOf(entityId) !== null ||
        h.host.rootCtx.play.readActionLog({ entityId }).entries.length !== 0 ||
        h.timerHarness.timers.size !== 0);
      w += 1
    ) {
      await new Promise((r) => setTimeout(r, 5));
    }
    eq('插件卸载后 actionLogs 清空', h.host.rootCtx.play.readActionLog({ entityId }).entries.length, 0);
    eq('插件卸载后自主时钟撤销', h.timerHarness.timers.size, 0);

    // (d) 实体离场清理
    const fake2 = makeFakeGameAdapter({ pluginId: 'wisp-plugin-fake2' });
    h.host.rootCtx.play.registerGame(fake2.adapter);
    await h.joinWorldForEntity(entityId, fake2, '二号服');
    h.host.rootCtx.play.recordAction({
      entityId,
      pluginId: fake2.adapter.pluginId,
      kind: 'notice',
      activityName: 'probe',
      summary: '离场前记录',
    });

    // 离场前存档必须真的写着「在世界里」——否则下面那条复位断言是空转。
    const beforeDetachSit = await h.host.rootCtx.play.situationOf(entityId);
    eq(
      '(d0) 离场前存档处于 in-world',
      beforeDetachSit.current?.state ?? null,
      'in-world',
    );

    await h.host.entities.detachEntity(scope.entityId);
    eq('实体离场后 actionLogs 清空', h.host.rootCtx.play.readActionLog({ entityId }).entries.length, 0);
    eq('实体离场后自主时钟撤销', h.timerHarness.timers.size, 0);

    // 离场必须把**存档**一起复位为 idle。
    //
    // 只解绑身体、只删内存投影而把存档留在 in-world，会造出一个「存档说在
    // 世界里、实际没有任何身体」的谎言态。它不会自己好，而且会持续骗人：
    //   - `play.status` 照存档报「在玩二号服」，用户看到不存在的连接；
    //   - 对同一世界再 `join` 会以 `already-in-world` 被拒，用户彻底卡住；
    //   - `hasActiveWorld` 为 false，自主性据此永不恢复。
    const afterDetachSit = await h.host.rootCtx.play.situationOf(entityId);
    eq(
      '(d1) 离场后 current 复位（存档不再谎称在世界里）',
      afterDetachSit.current,
      null,
      JSON.stringify(afterDetachSit.current),
    );
    eq(
      '(d2) 离场后内存活跃世界投影已清空',
      h.broker.activeWorldOf(entityId),
      null,
    );
  } finally {
    await h.destroy();
  }
});

// ===========================================================================
// 3. 纯聊天实体零污染 & 动态工具显隐
// ===========================================================================
console.log('\n=== 3. 纯聊天实体零污染与动态工具显隐 ===');

await runCase('3. 纯聊天实体与 reflection 后台循环对 Playbook / ActionLog / Guidance 零露出', async () => {
  const h = await createFullHarness();
  try {
    const chat = await h.attachEntity('纯聊');
    const player = await h.attachEntity('在玩');

    const fake = makeFakeGameAdapter({
      playbook: {
        getIndex: () => ({
          guardrails: ['红线：始终优先保障生存'],
          topics: [{ sectionId: 'modes', title: '模式列表', summary: '包含跟随与采集模式' }],
        }),
        getSection: (_e, sid) => (sid === 'modes' ? { sectionId: 'modes', title: '模式列表', content: '详情' } : null),
      },
    });
    h.host.rootCtx.play.registerGame(fake.adapter);

    // 纯聊实体（无 offers 且未入服）
    const chatProvidersMain = h.prompts.listContextProviders('main', chat.scope.ctx);
    const uiTrigger = makeTrigger({ sourceKind: 'ui-user' });
    for (const p of chatProvidersMain) {
      if (p.name.startsWith('play-')) {
        const rendered = await Promise.resolve(p.render(chat.scope, uiTrigger));
        eq(`纯聊实体 ${p.name} 返回 null`, rendered, null);
      }
    }
    const chatTools = await h.tools.listVisible({
      scope: chat.scope,
      loopId: 'main',
      loopKind: 'main',
      trigger: uiTrigger,
    });
    eq(
      '纯聊实体可见 0 个 play_* 工具',
      chatTools.filter((t) => t.name.startsWith('play_')).length,
      0,
    );

    // reflection 后台循环对所有实体的 play-* provider 均为 0 注入
    const reflProviders = h.prompts.listContextProviders('reflection', player.scope.ctx);
    eq(
      'reflection 循环零 play-* 上下文',
      reflProviders.filter((p) => p.name.startsWith('play-')).length,
      0,
    );

    // player 入服后主循环工具完整可见
    await h.joinWorldForEntity(player.entityId, fake);
    const inWorldTools = await h.tools.listVisible({
      scope: player.scope,
      loopId: 'main',
      loopKind: 'main',
      trigger: uiTrigger,
    });
    const inWorldPlayNames = inWorldTools
      .map((t) => t.name)
      .filter((n) => n.startsWith('play_'))
      .sort();
    assert.deepEqual(inWorldPlayNames, [
      'play_consult_playbook',
      'play_leave_world',
      'play_read_action_log',
      'play_set_goal',
      'play_update_goal',
      'play_world_board',
      'play_world_notes_delete',
      'play_world_notes_get',
      'play_world_notes_query',
      'play_world_notes_upsert',
    ]);
  } finally {
    await h.destroy();
  }
});

// ===========================================================================
// 4. Playbook 分层供给、WorldNotes 附带与 ActionLog 工具/最近上下文
// ===========================================================================
console.log('\n=== 4. Playbook 分层供给与 ActionLog 工具 ===');

await runCase('4. Playbook 目录 2400 码点上限、章节 8000 码点上限+WorldNotes、缺失枚举与最近行动上下文', async () => {
  const h = await createFullHarness();
  try {
    const { entityId, scope } = await h.attachEntity('指引员');
    const longContent = '策略规范细节。'.repeat(1500);
    const fake = makeFakeGameAdapter({
      playbook: {
        getIndex: () => ({
          guardrails: Array.from({ length: 10 }, (_, i) => `红线规则-${i}：` + '严谨执行安全协议。'.repeat(6)),
          topics: Array.from({ length: 24 }, (_, i) => ({
            sectionId: `sec_${i}`,
            title: `主题标题 ${i}`,
            summary: '非常长的专题介绍内容。'.repeat(10),
          })),
          suggestedSections: ['sec_0', 'modes'],
        }),
        getSection: (_eid, sid) =>
          sid === 'modes'
            ? {
                sectionId: 'modes',
                title: '模式调度详述',
                content: longContent,
                relatedSections: ['sec_0'],
              }
            : null,
      },
    });
    h.host.rootCtx.play.registerGame(fake.adapter);
    const active = await h.joinWorldForEntity(entityId, fake, '指引测试服');
    await h.worldNotesStore.upsert(entityId, active.saveKey, active.worldKey, 'base_camp', '西侧山丘有安全营地');

    // 验证 play-playbook-index 严格 <= PLAY_PLAYBOOK_INDEX_MAX_CHARS 码点且保留高优建议章节
    const providers = h.prompts.listContextProviders('main', scope.ctx);
    const indexProvider = providers.find((p) => p.name === 'play-playbook-index');
    const indexText = await indexProvider.render(scope, makeTrigger());
    assert.ok(typeof indexText === 'string' && [...indexText].length <= PLAY_PLAYBOOK_INDEX_MAX_CHARS);
    assert.ok(indexText.includes('play_consult_playbook'));
    assert.ok(indexText.includes('当前建议先读：sec_0、modes'), '满载截断下高优建议章节必须保留');

    const execCtx = (call) => ({
      entityId,
      loopId: 'main',
      loopKind: 'main',
      turnId: 't-pb',
      trigger: makeTrigger(),
      callId: call.callId,
      stamp: h.makeStamp(entityId),
      signal: new AbortController().signal,
      memory: scope.memory,
      concludeTurn: () => {},
      deferContext: () => {},
      recordExternalSpeech: () => {},
    });

    // 查阅命中章节 -> <= PLAY_PLAYBOOK_SECTION_MAX_CHARS 码点且附带 worldNotes
    const [hit] = await h.tools.executeBatch(
      [{ callId: 'c1', name: 'play_consult_playbook', arguments: { sectionId: 'modes' } }],
      execCtx,
      scope.ctx,
    );
    eq('consult 命中无错', hit.isError, false);
    assert.ok(hit.content.includes('模式调度详述 (modes)'), hit.content);
    assert.ok(hit.content.includes('西侧山丘有安全营地'), hit.content);
    const bodyPart = hit.content.split('\n\n相关章节：')[0].replace(/^\[[^\]]+\]\n/, '');
    eq(`consult 正文精确裁剪至 ${PLAY_PLAYBOOK_SECTION_MAX_CHARS} 码点`, [...bodyPart].length, PLAY_PLAYBOOK_SECTION_MAX_CHARS);

    // 查阅缺失章节 -> section-not-found + availableSections
    const [miss] = await h.tools.executeBatch(
      [{ callId: 'c2', name: 'play_consult_playbook', arguments: { sectionId: 'unknown_sec' } }],
      execCtx,
      scope.ctx,
    );
    eq('consult 缺省无工具报错', miss.isError, false);
    assert.ok(miss.content.includes('section-not-found'), miss.content);
    assert.ok(miss.content.includes('sec_0'), miss.content);

    // 写入 7 条不同行动，验证 play-action-recent 只取最近 5 条 + play_read_action_log 支持 kind 过滤
    for (let i = 1; i <= 7; i += 1) {
      h.host.rootCtx.play.recordAction({
        entityId,
        pluginId: fake.adapter.pluginId,
        kind: i % 2 === 0 ? 'task' : 'notice',
        activityName: `act_${i}`,
        summary: `完成第 ${i} 项行动`,
        outcome: 'completed',
      });
    }
    const recentProvider = providers.find((p) => p.name === 'play-action-recent');
    const recentText = recentProvider.render(scope, makeTrigger());
    const bulletLines = recentText.split('\n').filter((l) => l.startsWith('- #'));
    eq('play-action-recent 最多渲染 5 条', bulletLines.length, PLAY_ACTION_LOG_RECENT_PROMPT_LIMIT);
    assert.ok(recentText.includes('当前最新行动序号：7'));

    const [filteredLog] = await h.tools.executeBatch(
      [{ callId: 'c3', name: 'play_read_action_log', arguments: { kind: 'task', sinceSeq: 2, limit: 2 } }],
      execCtx,
      scope.ctx,
    );
    eq('read_action_log 无错', filteredLog.isError, false);
    assert.ok(filteredLog.content.includes('#4 [task/act_4]'), filteredLog.content);
    assert.ok(filteredLog.content.includes('#6 [task/act_6]'), filteredLog.content);
    assert.ok(!filteredLog.content.includes('#2 [task/act_2]'), filteredLog.content);
    assert.ok(filteredLog.content.includes('latestSeq=7'), filteredLog.content);
  } finally {
    await h.destroy();
  }
});

await runCase('4b. playbook.getIndex 悬挂超时、同步抛错与畸形 topics 隔离：不阻塞主循环与工具降级', async () => {
  const h = await createFullHarness({ playbookIndexTimeoutMs: 40 });
  try {
    const { entityId, scope } = await h.attachEntity('响应测试');
    const fakeHang = makeFakeGameAdapter({
      pluginId: 'wisp-plugin-hang',
      gameId: 'game-hang',
      playbook: {
        getIndex: () => new Promise(() => {}),
        getSection: () => null,
      },
    });
    h.host.rootCtx.play.registerGame(fakeHang.adapter);
    await h.joinWorldForEntity(entityId, fakeHang, '悬挂测试服', { host: '10.0.4.1', port: 25565 });

    h.stub.setScript([uiSayFrame('ui-hang-1', '我正常回复你！')]);
    const outcome = await scope.enqueueTrigger({ sourceKind: 'ui-user', content: '卡住了吗？' });
    eq('getIndex 永不返回时 ui-user 仍正常完成', outcome.status, 'responded');
    eq('ui-user 文本不受影响', outcome.text, '我正常回复你！');

    const execCtx = (call) => ({
      entityId,
      loopId: 'main',
      loopKind: 'main',
      turnId: `t-4b-${call.callId}`,
      trigger: makeTrigger(),
      callId: call.callId,
      stamp: h.makeStamp(entityId),
      signal: new AbortController().signal,
      memory: scope.memory,
      concludeTurn: () => {},
      deferContext: () => {},
      recordExternalSpeech: () => {},
    });

    // 同步抛错与 NaN 超时值兜底验证
    const syncThrowProvider = {
      getIndex: () => {
        throw new Error('sync getIndex boom');
      },
      getSection: () => null,
    };
    eq(
      'fetchPlaybookIndexSafe 同步抛错与 NaN timeout 安全降级为 null',
      await fetchPlaybookIndexSafe(syncThrowProvider, entityId, Number.NaN),
      null,
    );

    await h.broker.performLeave(entityId, { reason: 'switch-to-sync-throw' });
    h.clock.advance(60_001);
    const fakeThrow = makeFakeGameAdapter({
      pluginId: 'wisp-plugin-sync-throw',
      gameId: 'game-sync-throw',
      playbook: syncThrowProvider,
    });
    h.host.rootCtx.play.registerGame(fakeThrow.adapter);
    await h.joinWorldForEntity(entityId, fakeThrow, '同步异常服', { host: '10.0.4.2', port: 25565 });

    h.stub.setScript([uiSayFrame('ui-throw-1', '同步报错也不卡！')]);
    const throwTurn = await scope.enqueueTrigger({ sourceKind: 'ui-user', content: '同步抛出呢？' });
    eq('getIndex 同步抛错时 ui-user 仍正常完成', throwTurn.status, 'responded');
    const [throwMiss] = await h.tools.executeBatch(
      [{ callId: 'miss-throw', name: 'play_consult_playbook', arguments: { sectionId: 'missing' } }],
      execCtx,
      scope.ctx,
    );
    eq('getIndex 同步抛错时 consult 缺失仍结构化返回', throwMiss.isError, false);
    assert.ok(throwMiss.content.includes('section-not-found'), throwMiss.content);

    // topics 含 null / 非对象元素时的缺省回退与上下文渲染过滤
    await h.broker.performLeave(entityId, { reason: 'switch-to-malformed-topics' });
    h.clock.advance(60_001);
    const fakeMalformed = makeFakeGameAdapter({
      pluginId: 'wisp-plugin-malformed-topics',
      gameId: 'game-malformed-topics',
      playbook: {
        getIndex: () => ({
          guardrails: [],
          topics: [null, 'bad', { sectionId: 'valid_sec', title: 'Valid', summary: 'Summary' }],
        }),
        getSection: () => null,
      },
    });
    h.host.rootCtx.play.registerGame(fakeMalformed.adapter);
    await h.joinWorldForEntity(entityId, fakeMalformed, '畸形目录服', { host: '10.0.4.3', port: 25565 });
    const [malformedMiss] = await h.tools.executeBatch(
      [{ callId: 'miss-malformed', name: 'play_consult_playbook', arguments: { sectionId: 'missing' } }],
      execCtx,
      scope.ctx,
    );
    eq('畸形 topics 回退不抛工具异常', malformedMiss.isError, false);
    assert.ok(malformedMiss.content.includes('valid_sec'), malformedMiss.content);
    h.stub.setScript([uiSayFrame('ui-mal-1', '畸形目录已忽略')]);
    const malformedTurn = await scope.enqueueTrigger({ sourceKind: 'ui-user', content: '读取畸形目录' });
    eq('畸形 topics 下 ui-user 上下文渲染正常完成', malformedTurn.status, 'responded');
  } finally {
    await h.destroy();
  }
});

await runCase('4c. 领域中立游戏百科查询（play_consult_playbook query 模式：命中渲染、裁剪、WorldNotes 与错误隔离）', async () => {
  const h = await createFullHarness({ playbookIndexTimeoutMs: 40 });
  try {
    const { entityId, scope } = await h.attachEntity('百科查询员');
    const longWikiBody = '材料说明。'.repeat(1200);
    const fakeWiki = makeFakeGameAdapter({
      pluginId: 'wisp-plugin-wiki',
      gameId: 'game-wiki',
      playbook: {
        getIndex: () => ({
          guardrails: ['保持自主探索与自身状态维护。'],
          topics: [{ sectionId: 'basics', title: '基础规则', summary: '玩法简介' }],
          suggestedSections: ['basics'],
        }),
        getSection: (_eid, sid) =>
          sid === 'basics' ? { sectionId: 'basics', title: '基础规则', content: '章节内容' } : null,
        search: (_eid, q) => {
          if (q === 'boom') throw new Error('wiki search crash');
          if (q === 'hang') return new Promise(() => {});
          if (q === 'none') return { query: q, entries: [] };
          if (q === 'many') {
            return {
              query: q,
              entries: Array.from({ length: 10 }, (_, idx) => ({
                id: `hit_${idx}\u202e\n_bad`,
                title: `条目 ${idx}\u0007 标题`,
                summary: `摘要 ${idx}`,
                content: '条目长正文。'.repeat(120),
                relatedSections: ['basics', 'craft_s', 'build_s', 'mine_s'],
              })),
              note: '多条参考\u202e说明',
            };
          }
          return {
            query: q,
            entries: [
              {
                id: 'wiki:craft_tool',
                title: '基础加工台配方',
                summary: '需要 4 份基础原料。',
                content: longWikiBody,
                relatedSections: ['basics'],
              },
            ],
            note: '仅作资料参考',
          };
        },
      },
    });
    h.host.rootCtx.play.registerGame(fakeWiki.adapter);
    const active = await h.joinWorldForEntity(entityId, fakeWiki, '百科测试服', { host: '10.0.4.9', port: 25565 });
    await h.worldNotesStore.upsert(entityId, active.saveKey, active.worldKey, 'workshop_note', '东侧营地已备好加工台');

    const indexProvider = h.prompts.listContextProviders('main', scope.ctx).find((p) => p.name === 'play-playbook-index');
    const idxText = await indexProvider.render(scope, makeTrigger());
    assert.ok(typeof idxText === 'string' && [...idxText].length <= PLAY_PLAYBOOK_INDEX_MAX_CHARS);
    assert.ok(idxText.includes('传入 `query`'), '支持 search 时目录应提示 query 百科检索');

    const execCtx = (call) => ({
      entityId,
      loopId: 'main',
      loopKind: 'main',
      turnId: `t-4c-${call.callId}`,
      trigger: makeTrigger(),
      callId: call.callId,
      stamp: h.makeStamp(entityId),
      signal: new AbortController().signal,
      memory: scope.memory,
      concludeTurn: () => {},
      deferContext: () => {},
      recordExternalSpeech: () => {},
    });

    const [hit] = await h.tools.executeBatch(
      [{ callId: 'q1', name: 'play_consult_playbook', arguments: { query: '加工台' } }],
      execCtx,
      scope.ctx,
    );
    eq('wiki query 命中无报错', hit.isError, false);
    assert.ok(hit.content.includes('[游戏百科检索：加工台]'), hit.content);
    assert.ok(hit.content.includes('基础加工台配方 (wiki:craft_tool)'), hit.content);
    assert.ok(hit.content.includes('东侧营地已备好加工台'), hit.content);
    assert.ok([...hit.content].length <= PLAY_PLAYBOOK_SECTION_MAX_CHARS + 1200, '总输出受字数上限保护');

    const [zeroHit] = await h.tools.executeBatch(
      [{ callId: 'q0', name: 'play_consult_playbook', arguments: { query: 'none' } }],
      execCtx,
      scope.ctx,
    );
    eq('wiki query 零命中回退可用章节', zeroHit.isError, false);
    assert.ok(zeroHit.content.includes('basics'), zeroHit.content);

    const [bothArgs, bothWithWhitespace] = await h.tools.executeBatch(
      [
        { callId: 'qboth', name: 'play_consult_playbook', arguments: { sectionId: 'basics', query: '加工台' } },
        { callId: 'qboth-ws', name: 'play_consult_playbook', arguments: { sectionId: 'modes', query: '   ' } },
      ],
      execCtx,
      scope.ctx,
    );
    eq('同时传 sectionId 与 query 拒绝返回 bad-args', bothArgs.isError, false);
    assert.ok(bothArgs.content.includes('bad-args'), bothArgs.content);
    eq('同时传 sectionId 与纯空白 query 同样拒绝返回 bad-args', bothWithWhitespace.isError, false);
    assert.ok(bothWithWhitespace.content.includes('bad-args'), bothWithWhitespace.content);

    const [manyHit] = await h.tools.executeBatch(
      [{ callId: 'qmany', name: 'play_consult_playbook', arguments: { query: 'many' } }],
      execCtx,
      scope.ctx,
    );
    eq('多条目检索裁剪无报错', manyHit.isError, false);
    assert.equal(manyHit.content.includes('\u202e') || manyHit.content.includes('\u0007'), false, '必须剥离控制符与 Bidi 字符');
    assert.equal(manyHit.content.includes('hit_6'), false, '条目数不得超过 PLAY_PLAYBOOK_SEARCH_MAX_ENTRIES=6');
    assert.ok([...manyHit.content].length <= PLAY_PLAYBOOK_SECTION_MAX_CHARS + 1150, '多条目与 relatedSections 组合输出仍受上限保护');

    const [emptyArgs] = await h.tools.executeBatch(
      [{ callId: 'qe', name: 'play_consult_playbook', arguments: {} }],
      execCtx,
      scope.ctx,
    );
    eq('空参数返回 bad-args 且不抛工具错', emptyArgs.isError, false);
    assert.ok(emptyArgs.content.includes('bad-args'), emptyArgs.content);

    const [boomHit] = await h.tools.executeBatch(
      [{ callId: 'qb', name: 'play_consult_playbook', arguments: { query: 'boom' } }],
      execCtx,
      scope.ctx,
    );
    eq('search 同步抛错隔离为 provider-error', boomHit.isError, false);
    assert.ok(boomHit.content.includes('provider-error'), boomHit.content);

    const [hangHit] = await h.tools.executeBatch(
      [{ callId: 'qh', name: 'play_consult_playbook', arguments: { query: 'hang' } }],
      execCtx,
      scope.ctx,
    );
    eq('search 超时挂起隔离为 provider-error', hangHit.isError, false);
    assert.ok(hangHit.content.includes('provider-error'), hangHit.content);

    // 验证未实现 search() 的插件返回 search-unavailable 并提示可用章节
    await h.broker.performLeave(entityId, { reason: 'switch-no-search' });
    h.clock.advance(60_001);
    const fakeNoSearch = makeFakeGameAdapter({
      pluginId: 'wisp-plugin-no-search',
      gameId: 'game-no-search',
      playbook: {
        getIndex: () => ({ guardrails: ['rule'], topics: [{ sectionId: 'rules', title: '规则', summary: '概要' }] }),
        getSection: () => null,
      },
    });
    h.host.rootCtx.play.registerGame(fakeNoSearch.adapter);
    await h.joinWorldForEntity(entityId, fakeNoSearch, '无检索测试服', { host: '10.0.4.10', port: 25565 });
    const [unavail] = await h.tools.executeBatch(
      [{ callId: 'qu', name: 'play_consult_playbook', arguments: { query: 'anything' } }],
      execCtx,
      scope.ctx,
    );
    eq('未实现 search 返回 search-unavailable', unavail.isError, false);
    assert.ok(unavail.content.includes('search-unavailable') && unavail.content.includes('rules'), unavail.content);
  } finally {
    await h.destroy();
  }
});

// ===========================================================================
// 5. 真实 EntityLoopRunner + GlobalScheduler 契约、防伪造、stale 与静默
// ===========================================================================
console.log('\n=== 5. 真实 EntityLoopRunner 与不可伪造通道 ===');

await runCase('5. 授权 tick 转 external + stay_silent 零幻觉；伪造 schedule 被 TASK_DISABLED 拦截；第 0 步 idle 不变', async () => {
  eq('第 0 步 DEFAULT_POLICY.taskTypes.idle 保持 12/h', DEFAULT_POLICY.taskTypes.idle.requestsPerHour, 12);

  const h = await createFullHarness();
  try {
    const { entityId, scope, memory } = await h.attachEntity('小桃');

    // 直接对 GlobalScheduler 提交 foreground idle 仍抛出 TASK_DISABLED
    assert.throws(
      () =>
        h.scheduler.submit({
          entityId,
          taskType: 'idle',
          providerId: 'stub',
          modelId: 'stub-model',
          rootId: null,
          stamp: h.makeStamp(entityId),
          entityPolicy: { maxConcurrent: 1, requestsPerMinute: 200, requestsPerHour: 2000 },
          contextWindowTokens: 4096,
          maxInputTokens: 4096,
          maxOutputTokens: 64,
          timeoutMs: 10_000,
          assemble: async () => ({ messages: [{ role: 'user', content: 'x' }], estimatedInputTokens: 8, meter: 'test' }),
          validateStamp: () => undefined,
        }),
      (err) => err?.code === 'TASK_DISABLED',
    );

    const fake = makeFakeGameAdapter();
    h.host.rootCtx.play.registerGame(fake.adapter);
    await h.joinWorldForEntity(entityId, fake);

    // 5a. 伪造 sourceKind:'schedule' 触发 -> 必须以 TASK_DISABLED 失败，绝不打 LLM
    const spoofedOutcome = await scope.enqueueTrigger({
      sourceKind: 'schedule',
      content: '伪造自主节律',
      allowSilence: true,
      meta: { playAutonomy: true },
    });
    eq('伪造 schedule 触发被 TASK_DISABLED 拦截', spoofedOutcome.errorCode, 'TASK_DISABLED');
    eq('伪造触发零 LLM 调用', h.stub.invokeCount, 0);

    // 5b. 授权 tick -> stay_silent -> 提交 silent，memory.db 0 条 assistant chat turn
    h.stub.setScript([
      {
        text: '（心里默念：继续当前探索，不需要打扰老师。）',
        toolCalls: [{ callId: 'sil-1', name: 'stay_silent', arguments: {} }],
        stopReason: 'tool_use',
      },
    ]);
    const dispatched = [];
    const unsubCommit = h.host.rootCtx.on('turn/post-commit', (rec) => dispatched.push(rec));

    await h.timerHarness.fireNext();
    // 等待异步 enqueueTrigger 完成
    for (let i = 0; i < 40 && dispatched.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    unsubCommit();
    eq('授权自主巡检完成 1 个回合', dispatched.length, 1);
    eq('授权巡检在 agent/pre-turn 转为 external', dispatched[0].trigger.taskType, 'external');
    eq('授权巡检保留 sourceKind=schedule', dispatched[0].trigger.sourceKind, 'schedule');
    eq('授权巡检静默提交 status=silent', dispatched[0].outcome.status, 'silent');
    assert.ok(
      h.stub.requests[0].tools.some((t) => t.name === 'stay_silent'),
      '自主巡检允许并露出 stay_silent',
    );
    const chatTurns = await memory.readRecent(10, { kinds: ['chat'] });
    eq('静默巡检零 assistant chat 入库', chatTurns.length, 0);

    // 验证 QuotaLedger 记为 external 而非 idle
    const snap = h.ledger.snapshot();
    assert.ok(snap.reserves.length >= 1);
    eq('QuotaLedger taskType 为 external', snap.reserves[0].taskType, 'external');

    const staleTrigger = {
      eventId: `stale-evt-${randomUUID()}`,
      sourceKind: 'schedule',
      allowSilence: true,
      content: '滞后巡检',
      meta: {},
    };
    const authRes = h.autonomyScheduler.consumeAuthorizedEvent(staleTrigger.eventId, entityId, 'unused');
    eq('非调度器签发 eventId 返回 unauthorized', authRes.status, 'unauthorized');
  } finally {
    await h.destroy();
  }
});

await runCase('5b. 真实入队后会话结束 -> agent/pre-turn 命中 stale-autonomy 干净 skipped', async () => {
  const h = await createFullHarness({ skipIsMainLoopBusy: true });
  try {
    const { entityId, scope } = await h.attachEntity('柚子');
    const fake = makeFakeGameAdapter();
    h.host.rootCtx.play.registerGame(fake.adapter);
    await h.joinWorldForEntity(entityId, fake);

    const observedPreTurns = [];
    const unsubPreTurn = scope.ctx.on('agent/pre-turn', (s) => {
      observedPreTurns.push({
        eventId: s.trigger.eventId,
        sourceKind: s.trigger.sourceKind,
        skip: s.skip,
        skipReason: s.skipReason,
      });
      return s;
    });

    let enteredSlowPrompt = false;
    let releasePrompt = null;
    const promptBarrier = new Promise((r) => {
      releasePrompt = r;
    });
    const disposeSlowPrompt = scope.ctx.prompts.context({
      name: 'test-slow-prompt',
      order: 99,
      loops: ['main'],
      async render() {
        enteredSlowPrompt = true;
        await promptBarrier;
        return null;
      },
    });

    h.stub.setScript([uiSayFrame('ui-stale-1', '用户响应')]);
    const userTurn = scope.enqueueTrigger({ sourceKind: 'ui-user', content: '先拼装提示词' });
    for (let w = 0; w < 40 && !enteredSlowPrompt; w += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    eq('ui-user 已进入 prompt/assemble 阶段并占用 main FIFO 队列', enteredSlowPrompt, true);

    const sorted = h.timerHarness.activeList();
    eq('此时仍有 1 个自主定时器', sorted.length, 1);
    const next = sorted[0];
    h.timerHarness.timers.delete(next.id);
    h.clock.advance(next.delayMs);
    next.fn(); // 入队到 main FIFO（卡在 userTurn 后），尚未进入 agent/pre-turn

    // 排队等待期间立刻离场，使该自主事件失效
    await h.broker.performLeave(entityId, { reason: 'concurrent-leave' });
    releasePrompt();
    await userTurn;
    disposeSlowPrompt();

    for (let w = 0; w < 40 && !observedPreTurns.some((r) => r.sourceKind === 'schedule'); w += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    unsubPreTurn();

    eq('总 LLM 调用数仅包含 ui-user 的 1 次', h.stub.invokeCount, 1);
    const staleHit = observedPreTurns.find((r) => r.sourceKind === 'schedule');
    assert.ok(staleHit !== undefined, 'must observe schedule pre-turn hook execution');
    eq('滞后巡检必须标记 skip=true', staleHit.skip, true);
    eq('滞后巡检 skipReason 必须为 play-autonomy-stale', staleHit.skipReason, 'play-autonomy-stale');
  } finally {
    await h.destroy();
  }
});

await runCase('5c. gate.halt -> resume 对在途排队未消费巡检令牌的废止隔离（V12 不回放）', async () => {
  let markAutonomyEntered = null;
  let releasePreTurn = null;
  const autonomyEntered = new Promise((r) => {
    markAutonomyEntered = r;
  });
  const preTurnGate = new Promise((r) => {
    releasePreTurn = r;
  });
  const preTurnHits = [];

  const h = await createFullHarness({
    beforePlayPlugin(rootCtx) {
      rootCtx.on('agent/pre-turn', async (s) => {
        if (s.trigger.sourceKind === 'schedule') {
          markAutonomyEntered();
          await preTurnGate;
        }
        return s;
      });
    },
  });
  try {
    const { entityId, scope } = await h.attachEntity('莲见');
    const unsubPostPlay = scope.ctx.on('agent/pre-turn', (s) => {
      if (s.trigger.sourceKind === 'schedule') {
        preTurnHits.push({ skip: s.skip, skipReason: s.skipReason });
      }
      return s;
    });
    const fake = makeFakeGameAdapter();
    h.host.rootCtx.play.registerGame(fake.adapter);
    await h.joinWorldForEntity(entityId, fake);

    const sorted = h.timerHarness.activeList();
    const next = sorted[0];
    h.timerHarness.timers.delete(next.id);
    h.clock.advance(next.delayMs);
    next.fn(); // 在前置 pre-turn 钩子停住，尚未经过 @wisp/play 授权校验
    await autonomyEntered;

    // 发生急停并在放行前快速恢复
    h.gate.setPhase('halted');
    eq('halt 时撤防全部定时器', h.timerHarness.timers.size, 0);
    h.gate.setPhase('running');
    eq('resume 时重挂新定时器', h.timerHarness.timers.size, 1);

    releasePreTurn();
    for (let w = 0; w < 40 && preTurnHits.length === 0; w += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    unsubPostPlay();
    eq('急停前的排队旧巡检 LLM 调用数为 0', h.stub.invokeCount, 0);
    eq('旧巡检被 skip=true', preTurnHits[0].skip, true);
    eq('旧巡检 skipReason=play-autonomy-stale', preTurnHits[0].skipReason, 'play-autonomy-stale');
  } finally {
    await h.destroy();
  }
});

// ===========================================================================
// 6. 自适应节律 25s->45s 退避/拉回、120/h 配额、防撞车与 modelOverride
// ===========================================================================
console.log('\n=== 6. 自适应节律、配额、防撞车与 modelOverride ===');

await runCase('6a. 默认参数对齐、25s->45s 平静退避与高显著行动立即拉回 25s', async () => {
  eq('activeIntervalMs', DEFAULT_PLAY_AUTONOMY_CONFIG.activeIntervalMs, 25_000);
  eq('calmIntervalMs', DEFAULT_PLAY_AUTONOMY_CONFIG.calmIntervalMs, 45_000);
  eq('maxCalmIntervalMs', DEFAULT_PLAY_AUTONOMY_CONFIG.maxCalmIntervalMs, 300_000);
  eq('activeRecentWindowMs', DEFAULT_PLAY_AUTONOMY_CONFIG.activeRecentWindowMs, 180_000);
  eq('calmThresholdTicks', DEFAULT_PLAY_AUTONOMY_CONFIG.calmThresholdTicks, 3);
  eq('maxRequestsPerHour', DEFAULT_PLAY_AUTONOMY_CONFIG.maxRequestsPerHour, 120);
  eq('helpCooldownMs', DEFAULT_PLAY_AUTONOMY_CONFIG.helpCooldownMs, 45_000);
  eq('helpMaxUnanswered', DEFAULT_PLAY_AUTONOMY_CONFIG.helpMaxUnanswered, 2);
  eq('helpBackoffMs', DEFAULT_PLAY_AUTONOMY_CONFIG.helpBackoffMs, 240_000);

  const h = await createFullHarness();
  try {
    const { entityId } = await h.attachEntity('爱丽丝');
    const fake = makeFakeGameAdapter();
    h.host.rootCtx.play.registerGame(fake.adapter);
    await h.joinWorldForEntity(entityId, fake);

    // 初始 25s
    eq('初始定时器 delay=25s', h.timerHarness.activeList()[0].delayMs, 25_000);

    // 连续 3 次安静无外部变化（并跨过 180s activeRecentWindowMs）
    for (let i = 0; i < 8; i += 1) {
      h.stub.setScript([{ text: '', toolCalls: [{ callId: `s-${i}`, name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' }]);
      await h.timerHarness.fireNext();
      for (let w = 0; w < 400 && h.timerHarness.timers.size === 0; w += 1) {
        await new Promise((r) => setTimeout(r, 5));
      }
    }
    const calmTimer = h.timerHarness.activeList()[0];
    eq('连续平静且超活跃窗后切换为 45s 退避', calmTimer.delayMs, 45_000);

    // 继续静默触发多级指数退避：90s -> 180s -> 300s（封顶）
    const expectedBackoffs = [90_000, 180_000, 300_000];
    for (let j = 0; j < expectedBackoffs.length; j += 1) {
      h.stub.setScript([{ text: '', toolCalls: [{ callId: `sb-${j}`, name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' }]);
      await h.timerHarness.fireNext();
      for (let w = 0; w < 400 && h.timerHarness.timers.size === 0; w += 1) {
        await new Promise((r) => setTimeout(r, 5));
      }
      eq(`多级退避第 ${j + 2} 级为 ${expectedBackoffs[j]}ms`, h.timerHarness.activeList()[0].delayMs, expectedBackoffs[j]);
    }

    // 刚重装 300s 时立刻写入一条 high 显著度行动日志 -> 立刻将挂起的 300s 收紧为 25s！
    h.host.rootCtx.play.recordAction({
      entityId,
      pluginId: fake.adapter.pluginId,
      kind: 'safety',
      activityName: 'hazard_escape',
      summary: '遭遇突发危险，已脱离',
      salience: 'high',
    });
    const tightened = h.timerHarness.activeList()[0];
    eq('高显著行动立即将 300s 退避时钟收紧为 25s', tightened.delayMs, 25_000);
  } finally {
    await h.destroy();
  }
});

await runCase('6b. maxRequestsPerHour 限额、活跃回合防撞车与 fast modelOverride 隔离', async () => {
  const h = await createFullHarness({
    autonomy: {
      maxRequestsPerHour: 2,
      activeIntervalMs: 1_000,
      calmIntervalMs: 2_000,
      modelOverride: { providerId: 'stub', modelId: 'stub-fast-autonomy' },
    },
  });
  try {
    const { entityId, scope } = await h.attachEntity('千夏');
    const fake = makeFakeGameAdapter();
    h.host.rootCtx.play.registerGame(fake.adapter);
    await h.joinWorldForEntity(entityId, fake);

    // 1. 前台 ui-user 在途撞车测试：先发一个卡在 barrier 的 ui-user，期间触发 timer -> 跳过且不积压
    const barrier = h.stub.armBarrier();
    h.stub.setScript([uiSayFrame('ui-busy-1', '收到啦')]);
    const userTurn = scope.enqueueTrigger({ sourceKind: 'ui-user', content: '打个招呼' });
    for (let i = 0; i < 40 && h.stub.inFlightCount === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    // 撞车期内触发周期钟 -> 顺延而不调用 stub（也不消耗 2/h 配额）
    await h.timerHarness.fireNext();
    eq('活跃非自主回合期顺延不排队', h.stub.invokeCount, 1);
    eq('仍只保持 1 个重排定时器', h.timerHarness.timers.size, 1);

    barrier.release();
    await userTurn;
    eq('ui-user 使用主模型 stub-model', h.stub.requests[0].modelId, 'stub-model');

    // 测试 pre-turn 提前 skip 的非自主回合不永久占用防撞车锁
    const skipUnsub = scope.ctx.on('agent/pre-turn', (s) => {
      if (s.trigger.meta?.forceSkipForTest === true) {
        s.skip = true;
        s.skipReason = 'test-skip';
      }
      return s;
    });
    const skippedRes = await scope.enqueueTrigger({
      sourceKind: 'external',
      content: '应被 skip',
      meta: { forceSkipForTest: true },
    });
    eq('前置 skip 正常返回 skipped', skippedRes.status, 'skipped');
    skipUnsub();

    // 测试 step/pre-llm 之后失败路径（无 turn/post-commit）不会卡死 60s（isMainLoopBusy 立即释放）
    h.stub.armTemporaryFailure('transient gateway failure');
    const failedRes = await scope.enqueueTrigger({
      sourceKind: 'external',
      content: '触发模型临时失败',
    });
    eq('step/pre-llm 之后失败返回 failed', failedRes.status, 'failed');

    // 2. 耗尽 2/h 配额并校验 modelOverride 仅作用于授权巡检（且失败后仅推进 1_000ms 即恢复）
    let postCommits = 0;
    const unsubCommits = h.host.rootCtx.on('turn/post-commit', () => {
      postCommits += 1;
    });
    h.stub.setScript([
      { text: '', toolCalls: [{ callId: 'a1', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 'a2', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' },
    ]);
    await h.timerHarness.fireNext();
    for (let w = 0; w < 40 && postCommits < 1; w += 1) await new Promise((r) => setTimeout(r, 5));
    eq('失败回合后第 1 次授权巡检立即恢复并提交', postCommits, 1);
    await h.timerHarness.fireNext();
    for (let w = 0; w < 40 && postCommits < 2; w += 1) await new Promise((r) => setTimeout(r, 5));
    eq('第 2 次授权巡检已提交完成', postCommits, 2);

    const fastReqs = h.stub.requests.filter((r) => r.modelId === 'stub-fast-autonomy');
    eq('2 次授权巡检均使用了 fast modelOverride', fastReqs.length, 2);

    // 巡检后追发一次 ui-user，确认主模型未泄漏成 fast modelOverride
    h.stub.setScript([uiSayFrame('ui-post-1', '主模型正常')]);
    const postUserRes = await scope.enqueueTrigger({ sourceKind: 'ui-user', content: '再聊一句' });
    eq('巡检后 ui-user 正常', postUserRes.status, 'responded');
    eq('巡检后 ui-user 仍使用主模型 stub-model', h.stub.requests.at(-1).modelId, 'stub-model');

    // 第 3 次配额已满 -> 不再派发，并按 >1h 滑窗重排等待
    const reqsBeforeQuotaBlock = h.stub.requests.length;
    await h.timerHarness.fireNext(false);
    eq('配额耗尽当拍不得新增 LLM 调用', h.stub.requests.length, reqsBeforeQuotaBlock);
    const waitTimer = h.timerHarness.activeList()[0];
    assert.ok(waitTimer.delayMs > 3_500_000, '配额耗尽后等待滑窗出窗');

    // 配额阻塞期间即使收到 high 显著度日志或穿插 ui-user 回合，也不能把等待时钟拉回 1_000ms 空转
    h.host.rootCtx.play.recordAction({
      entityId,
      pluginId: fake.adapter.pluginId,
      kind: 'safety',
      activityName: 'urgent',
      summary: '高显著但配额已满',
      salience: 'high',
    });
    assert.ok(h.timerHarness.activeList()[0].delayMs > 3_500_000, '配额阻塞期 high 行动不缩回 1s 空转');

    h.stub.setScript([uiSayFrame('ui-quota-1', '配额满时我仍在陪你聊')]);
    const userDuringQuota = await scope.enqueueTrigger({ sourceKind: 'ui-user', content: '配额满后聊一句' });
    eq('配额阻塞期 ui-user 正常回复', userDuringQuota.status, 'responded');
    assert.ok(
      h.timerHarness.activeList()[0].delayMs > 3_500_000,
      '配额阻塞期 ui-user 提交重排仍保留配额长等待',
    );

    // 拨过 1 小时后配额恢复
    const commitsBeforeRollover = postCommits;
    const reqsBeforeRollover = h.stub.requests.length;
    h.stub.setScript([{ text: '', toolCalls: [{ callId: 'a3', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' }]);
    await h.timerHarness.fireNext(true);
    for (let w = 0; w < 40 && postCommits < commitsBeforeRollover + 1; w += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    unsubCommits();
    eq('跨小时窗后恢复自主巡检', h.stub.requests.length, reqsBeforeRollover + 1);
  } finally {
    await h.destroy();
  }
});

await runCase('6c. 多步工具回合跨 15s 墙钟：play-action-recent 与 guidance 字节稳定零 delta 灌入', async () => {
  const h = await createFullHarness();
  try {
    const { entityId, scope } = await h.attachEntity('小雪');
    const fake = makeFakeGameAdapter({
      playbook: {
        getIndex: () => ({ guardrails: ['保持稳定'], topics: [{ sectionId: 'm1', title: '常规', summary: '说明' }] }),
        getSection: () => ({ sectionId: 'm1', title: '常规', content: '详情' }),
      },
    });
    h.host.rootCtx.play.registerGame(fake.adapter);

    scope.ctx.tools.register(
      defineTool({
        name: 'step_clock_probe',
        description: 'Advance clock mid-turn',
        mode: 'read',
        loops: ['main'],
        parameters: { type: 'object', properties: {} },
        execute() {
          h.clock.advance(15_000);
          return { advancedMs: 15_000 };
        },
      }),
    );
    scope.ctx.tools.register(
      defineTool({
        name: 'say_once',
        description: 'Say once',
        mode: 'write',
        loops: ['main'],
        parameters: { type: 'object', properties: { text: { type: 'string', minLength: 1 } }, required: ['text'] },
        execute(args, exec) {
          exec.recordExternalSpeech({ channel: 'game', text: args.text });
          return { ok: true };
        },
      }),
    );

    await h.joinWorldForEntity(entityId, fake);
    // 将 presence 上报时间越过 UserPresence 60s 秒级区间并稳落「2 分钟前」分桶，专注校验 M1-A 组件步间稳定性
    h.clock.advance(70_000);
    h.stub.setScript([
      { text: '', toolCalls: [{ callId: 'sp1', name: 'say_once', arguments: { text: '在看路了' } }], stopReason: 'tool_use' },
      { text: '', toolCalls: [], stopReason: 'end_turn' },
    ]);
    await h.timerHarness.fireNext();
    for (let w = 0; w < 40 && h.autonomyScheduler.helpGateOf(entityId).reason !== 'cooldown'; w += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }

    h.host.rootCtx.play.recordAction({
      entityId,
      pluginId: fake.adapter.pluginId,
      kind: 'explore',
      activityName: 'scout',
      summary: '巡逻周边区域',
      occurredAtMs: h.clock.wallNow() - 50_000,
    });

    const reqBefore = h.stub.requests.length;
    h.stub.setScript([
      { text: '', toolCalls: [{ callId: 'clk1', name: 'step_clock_probe', arguments: {} }], stopReason: 'tool_use' },
      { text: '', toolCalls: [], stopReason: 'end_turn' },
    ]);
    await scope.enqueueTrigger({
      sourceKind: 'observation',
      content: '观察附近地形',
      allowSilence: true,
    });

    const turnReqs = h.stub.requests.slice(reqBefore);
    eq('多步观察回合共调用 2 步 LLM', turnReqs.length, 2);
    const step0MsgText = turnReqs[0].messages
      .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
      .join('\n');
    assert.ok(step0MsgText.includes('[近期游玩行动记录]'), 'Step 0 应包含 play-action-recent');
    assert.ok(step0MsgText.includes('巡逻周边区域'), 'Step 0 应包含行动摘要');
    assert.ok(step0MsgText.includes('[自主游玩节律指引]'), 'Step 0 应包含 play-autonomy-guidance');
    const countDeltas = (msgs) =>
      msgs.filter((m) => typeof m.content === 'string' && m.content.includes('[dynamic_context_delta]')).length;
    const step0Deltas = countDeltas(turnReqs[0].messages);
    const step1Deltas = countDeltas(turnReqs[1].messages);
    eq(
      '跨 60s 分钟边界推进 15s 仍不得产生新增 [dynamic_context_delta] 重复灌入',
      step1Deltas,
      step0Deltas,
    );
  } finally {
    await h.destroy();
  }
});

await runCase('6d. 跨世界切换期滞后在途巡检收尾绝不污染新世界会话与行动游标', async () => {
  const h = await createFullHarness();
  try {
    const { entityId, scope } = await h.attachEntity('弦叶');
    const fake1 = makeFakeGameAdapter({ pluginId: 'wisp-plugin-w1', gameId: 'game-1' });
    const fake2 = makeFakeGameAdapter({ pluginId: 'wisp-plugin-w2', gameId: 'game-2' });
    h.host.rootCtx.play.registerGame(fake1.adapter);
    h.host.rootCtx.play.registerGame(fake2.adapter);

    scope.ctx.tools.register(
      defineTool({
        name: 'cross_say',
        description: 'Speak during world switch race',
        mode: 'write',
        loops: ['main'],
        parameters: { type: 'object', properties: { text: { type: 'string', minLength: 1 } }, required: ['text'] },
        execute(args, exec) {
          exec.recordExternalSpeech({ channel: 'game', text: args.text });
          return { ok: true };
        },
      }),
    );

    await h.joinWorldForEntity(entityId, fake1, '一服', { host: '10.0.1.1', port: 25565 });

    // 让 world-1 的自主巡检进入 Gateway barrier
    const barrier = h.stub.armBarrier();
    h.stub.setScript([
      { text: '', toolCalls: [{ callId: 'cs1', name: 'cross_say', arguments: { text: '一服发言' } }], stopReason: 'tool_use' },
      { text: '', toolCalls: [], stopReason: 'end_turn' },
    ]);
    await h.timerHarness.fireNext();
    for (let w = 0; w < 40 && h.stub.inFlightCount === 0; w += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }

    // 趁一服巡检挂起在途中，切离一服并入驻二服，写入二服行动日志
    await h.broker.performLeave(entityId, { reason: 'switch-world' });
    h.clock.advance(60_001);
    await h.joinWorldForEntity(entityId, fake2, '二服', { host: '10.0.2.2', port: 25565 });
    h.host.rootCtx.play.recordAction({
      entityId,
      pluginId: fake2.adapter.pluginId,
      kind: 'mode',
      activityName: 'guard',
      summary: '二服已就位',
    });

    let commits = 0;
    const unsubCommit = h.host.rootCtx.on('turn/post-commit', () => {
      commits += 1;
    });
    barrier.release();
    for (let w = 0; w < 40 && commits === 0; w += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    unsubCommit();

    const gateAfter = h.host.rootCtx.play.autonomyHelpGateOf(entityId);
    eq('一服滞后发言不得污染二服 helpGate allowed', gateAfter.allowed, true);
    eq('一服滞后发言不得污染二服 unansweredCount', gateAfter.unansweredCount, 0);
    const inc = h.autonomyScheduler.incrementalActionsOf(entityId);
    eq('一服滞后提交不得吞掉二服尚未回顾的行动日志', inc.entries.length, 1);
    eq('二服行动摘要完好保留', inc.entries[0].summary, '二服已就位');

    // Phase B: 非自主 observation 回合在二服发起、切回一服后才提交游戏发言，也不得污染一服 helpGate
    const obsBarrier = h.stub.armBarrier();
    h.stub.setScript([
      { text: '', toolCalls: [{ callId: 'obs1', name: 'cross_say', arguments: { text: '二服滞后观察发言' } }], stopReason: 'tool_use' },
      { text: '', toolCalls: [], stopReason: 'end_turn' },
    ]);
    const obsTurnPromise = scope.enqueueTrigger({
      sourceKind: 'observation',
      content: '二服观察事件',
      allowSilence: true,
    });
    for (let w = 0; w < 40 && h.stub.inFlightCount === 0; w += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }

    await h.broker.performLeave(entityId, { reason: 'return-to-w1' });
    h.clock.advance(60_001);
    await h.joinWorldForEntity(entityId, fake1, '一服', { host: '10.0.1.1', port: 25565 });

    obsBarrier.release();
    await obsTurnPromise;
    const gateBackInW1 = h.host.rootCtx.play.autonomyHelpGateOf(entityId);
    eq('二服滞后 observation 发言不得污染一服 helpGate allowed', gateBackInW1.allowed, true);
    eq('二服滞后 observation 发言不得污染一服 unansweredCount', gateBackInW1.unansweredCount, 0);
  } finally {
    await h.destroy();
  }
});

// ===========================================================================
// 7. 求助防骚扰门控（45s 冷却 / 2 次退避 4min / 玩家发言清零）与生命周期撤防
// ===========================================================================
console.log('\n=== 7. 求助防骚扰门控与生命周期撤防 ===');

await runCase('7. 45s 冷却、2 次未回应进入 4min 退避、玩家双端发言清零与 gate/status 撤防', async () => {
  const h = await createFullHarness();
  try {
    const { entityId, scope } = await h.attachEntity('亚子');
    const fake = makeFakeGameAdapter();
    h.host.rootCtx.play.registerGame(fake.adapter);

    // 注册游戏内玩家账号（与 external trigger isPlayerInteraction 对齐）
    await h.host.control.dispatch('play.profile.set', {
      pluginId: fake.adapter.pluginId,
      account: 'SenseiPlayer',
    });

    // 注册外部游戏发言工具
    scope.ctx.tools.register(
      defineTool({
        name: 'test_game_say',
        description: 'Speak in game chat',
        mode: 'write',
        loops: ['main'],
        parameters: {
          type: 'object',
          properties: { text: { type: 'string', minLength: 1 } },
          required: ['text'],
        },
        execute(args, exec) {
          exec.recordExternalSpeech({ channel: 'game', text: args.text });
          return { sent: true };
        },
      }),
    );

    // 注册检查门控的只读工具（验证玩家回合内工具执行时已立即清零退避）
    let gateDuringPlayerTurn = null;
    scope.ctx.tools.register(
      defineTool({
        name: 'inspect_help_gate_in_turn',
        description: 'Inspect help gate inside player turn',
        mode: 'read',
        loops: ['main'],
        parameters: { type: 'object', properties: {} },
        execute(_args, exec) {
          gateDuringPlayerTurn = h.host.rootCtx.play.autonomyHelpGateOf(exec.entityId);
          return gateDuringPlayerTurn;
        },
      }),
    );

    await h.joinWorldForEntity(entityId, fake);

    // 第 1 次自主求助对外发言（来自 schedule 巡检）
    h.stub.setScript([
      { text: '', toolCalls: [{ callId: 'say1', name: 'test_game_say', arguments: { text: '老师这里缺材料，能来看看吗？' } }], stopReason: 'tool_use' },
      { text: '', toolCalls: [], stopReason: 'end_turn' },
    ]);
    await h.timerHarness.fireNext();
    for (let w = 0; w < 400 && h.autonomyScheduler.helpGateOf(entityId).unansweredCount < 1; w += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    const afterFirst = h.host.rootCtx.play.autonomyHelpGateOf(entityId);
    eq('第 1 次自主发言进入 45s cooldown', afterFirst.allowed, false);
    eq('第 1 次 reason=cooldown', afterFirst.reason, 'cooldown');
    eq('unansweredCount=1', afterFirst.unansweredCount, 1);

    // 经过 45_001ms 后冷却解除
    h.clock.advance(45_001);
    eq('冷却结束 allowed=true', h.host.rootCtx.play.autonomyHelpGateOf(entityId).allowed, true);

    // 第 2 次非玩家自主发言来自 observation -> 同样累计并触发 4 分钟 backoff！
    h.stub.setScript([
      { text: '', toolCalls: [{ callId: 'say2', name: 'test_game_say', arguments: { text: '突发警告：缺燃料！' } }], stopReason: 'tool_use' },
      { text: '', toolCalls: [], stopReason: 'end_turn' },
    ]);
    await scope.enqueueTrigger({
      sourceKind: 'observation',
      content: '看到燃料表见底',
      allowSilence: true,
    });
    const afterSecond = h.host.rootCtx.play.autonomyHelpGateOf(entityId);
    eq('observation 非玩家自主发言累计并触发 4min backoff', afterSecond.allowed, false);
    eq('reason=backoff', afterSecond.reason, 'backoff');
    assert.ok(afterSecond.retryAfterMs > 200_000 && afterSecond.retryAfterMs <= 240_000);

    // 校验 play-autonomy-guidance：非玩家 external 提示退避；ui-user、SenseiPlayer 与 peer 均返回 null！
    const guidance = h.prompts.listContextProviders('main', scope.ctx).find((p) => p.name === 'play-autonomy-guidance');
    const npcObsText = guidance.render(scope, makeTrigger({ sourceKind: 'external', sourceActorId: 'WorldSys' }));
    assert.ok(typeof npcObsText === 'string' && npcObsText.includes('主动发言退避中'));
    eq('ui-user 永远不受求助节流约束', guidance.render(scope, makeTrigger({ sourceKind: 'ui-user' })), null);
    eq(
      '游戏内玩家账号 external 永远不受求助节流约束',
      guidance.render(scope, makeTrigger({ sourceKind: 'external', sourceActorId: 'SenseiPlayer' })),
      null,
    );
    eq(
      'peer 互聊回合不受游戏求助节流文案干扰',
      guidance.render(scope, makeTrigger({ sourceKind: 'peer', taskType: 'peer', sourceActorId: 'peer-2' })),
      null,
    );

    // 验证 ui-user 回合入口即清零退避：在回合内执行工具 inspect_help_gate_in_turn 时已为 allowed=true
    h.stub.setScript([
      { text: '', toolCalls: [{ callId: 'chk1', name: 'inspect_help_gate_in_turn', arguments: {} }], stopReason: 'tool_use' },
      uiSayFrame('chk-ui-done', '我在呢！'),
    ]);
    await scope.enqueueTrigger({ sourceKind: 'ui-user', content: '怎么了？' });
    eq('ui-user 回合工具执行期 helpGate 已立即清零 allowed=true', gateDuringPlayerTurn.allowed, true);
    eq('ui-user 回合内 unansweredCount=0', gateDuringPlayerTurn.unansweredCount, 0);

    // 再次进入冷却后测试游戏内玩家账号 SenseiPlayer 清零与 peer 不计数
    h.stub.setScript([
      { text: '', toolCalls: [{ callId: 'say3', name: 'test_game_say', arguments: { text: '再次请求支援' } }], stopReason: 'tool_use' },
      { text: '', toolCalls: [], stopReason: 'end_turn' },
    ]);
    await h.timerHarness.fireNext();
    for (let w = 0; w < 400 && h.autonomyScheduler.helpGateOf(entityId).unansweredCount < 1; w += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    eq('再次进入 cooldown', h.host.rootCtx.play.autonomyHelpGateOf(entityId).reason, 'cooldown');

    // peer 互聊发言不增加 helpUnansweredCount
    scope.ctx.tools.register(
      defineTool({
        name: 'test_peer_only_say',
        description: 'Peer speech only',
        mode: 'write',
        loops: ['main'],
        parameters: { type: 'object', properties: { text: { type: 'string', minLength: 1 } }, required: ['text'] },
        execute(args, exec) {
          exec.recordExternalSpeech({ channel: 'peer:ent-other', text: args.text });
          return { ok: true };
        },
      }),
    );
    h.stub.setScript([
      { text: '', toolCalls: [{ callId: 'ps1', name: 'test_peer_only_say', arguments: { text: '你好同伴' } }], stopReason: 'tool_use' },
      { text: '', toolCalls: [], stopReason: 'end_turn' },
    ]);
    await scope.enqueueTrigger({ sourceKind: 'peer', taskType: 'peer', sourceActorId: 'ent-other', content: '嗨', allowSilence: true });
    eq('peer 互聊不递增 unansweredCount', h.host.rootCtx.play.autonomyHelpGateOf(entityId).unansweredCount, 1);

    // 同世界同伴公屏聊天（sourceKind=external, meta.isCompanion=true）触发的公屏回复同样不递增 unansweredCount、不受退避提示干扰
    h.stub.setScript([
      { text: '', toolCalls: [{ callId: 'comp-chat-1', name: 'test_game_say', arguments: { text: '煤炭我看着呢' } }], stopReason: 'tool_use' },
      { text: '', toolCalls: [], stopReason: 'end_turn' },
    ]);
    await scope.enqueueTrigger({
      sourceKind: 'external',
      sourceActorId: 'DeepSeekChan',
      content: '[公屏聊天] DeepSeekChan（同伴·DeepSeek）：胡萝卜烤好啦',
      allowSilence: true,
      meta: { channel: 'test', kind: 'chat', isCompanion: true, speaker: 'DeepSeekChan' },
    });
    eq(
      '同世界同伴公屏聊天触发回复不递增 unansweredCount',
      h.host.rootCtx.play.autonomyHelpGateOf(entityId).unansweredCount,
      1,
    );
    eq(
      '同伴公屏聊天回合不受主动发言退避文案干扰',
      guidance.render(
        scope,
        makeTrigger({
          sourceKind: 'external',
          taskType: 'external',
          sourceActorId: 'DeepSeekChan',
          meta: { isCompanion: true },
        }),
      ),
      null,
    );

    // 玩家通过游戏内对应账号发话 -> 立即清零冷却/退避！
    h.stub.setScript([
      { text: '', toolCalls: [{ callId: 'rep', name: 'test_game_say', arguments: { text: '来啦来啦！' } }], stopReason: 'tool_use' },
      { text: '', toolCalls: [], stopReason: 'end_turn' },
    ]);
    await scope.enqueueTrigger({
      sourceKind: 'external',
      sourceActorId: 'SenseiPlayer',
      content: '我来了，需要什么？',
      allowSilence: true,
    });
    const afterPlayer = h.host.rootCtx.play.autonomyHelpGateOf(entityId);
    eq('玩家回应后立即清零退避 allowed=true', afterPlayer.allowed, true);
    eq('玩家回应后 unansweredCount=0', afterPlayer.unansweredCount, 0);

    // 离开世界立即清空 helpGate 状态
    h.stub.setScript([
      { text: '', toolCalls: [{ callId: 'say4', name: 'test_game_say', arguments: { text: '离场前发言' } }], stopReason: 'tool_use' },
      { text: '', toolCalls: [], stopReason: 'end_turn' },
    ]);
    await h.timerHarness.fireNext();
    for (let w = 0; w < 400 && h.autonomyScheduler.helpGateOf(entityId).unansweredCount < 1; w += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    eq('离场前处于 cooldown', h.host.rootCtx.play.autonomyHelpGateOf(entityId).allowed, false);
    await h.broker.performLeave(entityId, { reason: 'done' });
    const afterLeaveGate = h.host.rootCtx.play.autonomyHelpGateOf(entityId);
    eq('离场后 helpGate 立即复位为 allowed=true', afterLeaveGate.allowed, true);
    eq('离场后 unansweredCount=0', afterLeaveGate.unansweredCount, 0);

    // 重新入服再测 gate.halt 与 entity paused 撤防与恢复
    h.clock.advance(60_001);
    await h.joinWorldForEntity(entityId, fake);
    assert.ok(h.timerHarness.timers.size === 1);
    h.gate.setPhase('halted');
    eq('gate.halt 立即撤防全部定时器', h.timerHarness.timers.size, 0);
    h.gate.setPhase('running');
    eq('gate.running 恢复自主定时器', h.timerHarness.timers.size, 1);

    h.setEntityStatus(entityId, 'paused');
    eq('entity paused 撤防定时器', h.timerHarness.timers.size, 0);
    h.setEntityStatus(entityId, 'active');
    eq('entity active 恢复自主定时器', h.timerHarness.timers.size, 1);
  } finally {
    await h.destroy();
  }
});

await runCase('7b. 启动预载 user-profile.json 与并发 play.profile.set 一致性', async () => {
  const prebootPluginId = 'wisp-plugin-preboot';
  const h = await createFullHarness({
    async beforePlayPlugin(_rootCtx, dataDir) {
      await mkdir(join(dataDir, 'kernel'), { recursive: true });
      await writeFile(
        join(dataDir, 'kernel', 'user-profile.json'),
        JSON.stringify({
          schemaVersion: 1,
          accounts: [
            {
              pluginId: prebootPluginId,
              account: 'PreBootPlayer',
              note: null,
              addedAt: '2026-11-30T00:00:00.000Z',
            },
          ],
        }),
        'utf8',
      );
    },
  });
  try {
    const { entityId, scope } = await h.attachEntity('爱丽丝');
    const fake = makeFakeGameAdapter({ pluginId: prebootPluginId, gameId: 'game-preboot' });
    h.host.rootCtx.play.registerGame(fake.adapter);

    scope.ctx.tools.register(
      defineTool({
        name: 'say_in_preboot',
        description: 'Speak in game',
        mode: 'write',
        loops: ['main'],
        parameters: { type: 'object', properties: { text: { type: 'string', minLength: 1 } }, required: ['text'] },
        execute(args, exec) {
          exec.recordExternalSpeech({ channel: 'game', text: args.text });
          return { ok: true };
        },
      }),
    );

    // 立即入服，验证 onSessionStart 等待 userAccountsTail 加载了启动前的 PreBootPlayer
    await h.joinWorldForEntity(entityId, fake);
    h.stub.setScript([
      { text: '', toolCalls: [{ callId: 'pb1', name: 'say_in_preboot', arguments: { text: '你好' } }], stopReason: 'tool_use' },
      { text: '', toolCalls: [], stopReason: 'end_turn' },
    ]);
    await h.timerHarness.fireNext();
    for (let w = 0; w < 400 && h.autonomyScheduler.helpGateOf(entityId).unansweredCount < 1; w += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    eq('进入 cooldown', h.host.rootCtx.play.autonomyHelpGateOf(entityId).allowed, false);

    h.stub.setScript([{ text: '见到你了', toolCalls: [], stopReason: 'end_turn' }]);
    await scope.enqueueTrigger({
      sourceKind: 'external',
      sourceActorId: 'PreBootPlayer',
      content: '上线啦',
      allowSilence: true,
    });
    eq('启动预载账号 PreBootPlayer 立即识别并清零 cooldown', h.host.rootCtx.play.autonomyHelpGateOf(entityId).allowed, true);

    // 切离并在重新入服并行发起 play.profile.set -> UpdatedPlayer 必须同步就绪
    await h.broker.performLeave(entityId, { reason: 'profile-refresh' });
    h.clock.advance(60_001);
    const [setRes] = await Promise.all([
      h.host.control.dispatch('play.profile.set', {
        pluginId: prebootPluginId,
        account: 'UpdatedPlayer',
      }),
      h.joinWorldForEntity(entityId, fake),
    ]);
    eq('play.profile.set 成功', setRes.ok, true);

    h.stub.setScript([
      { text: '', toolCalls: [{ callId: 'pb2', name: 'say_in_preboot', arguments: { text: '再来一句' } }], stopReason: 'tool_use' },
      { text: '', toolCalls: [], stopReason: 'end_turn' },
    ]);
    await h.timerHarness.fireNext();
    for (let w = 0; w < 400 && h.autonomyScheduler.helpGateOf(entityId).unansweredCount < 1; w += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    eq('再次进入 cooldown', h.host.rootCtx.play.autonomyHelpGateOf(entityId).allowed, false);

    h.stub.setScript([{ text: '新账号收到', toolCalls: [], stopReason: 'end_turn' }]);
    await scope.enqueueTrigger({
      sourceKind: 'external',
      sourceActorId: 'UpdatedPlayer',
      content: '我改名了',
      allowSilence: true,
    });
    eq('并发更新账号 UpdatedPlayer 立即生效并清零 cooldown', h.host.rootCtx.play.autonomyHelpGateOf(entityId).allowed, true);
  } finally {
    await h.destroy();
  }
});

await runCase('7c. speechChannel 通用渠道注入、in-world 隔离 recent_dialogue 与 hasAutonomousGameSpeech 忽略 ui 渠道', async () => {
  const h = await createFullHarness();
  try {
    const { entityId, scope, memory } = await h.attachEntity('花凛');
    const fake = makeFakeGameAdapter({
      pluginId: 'wisp-plugin-chan-spec',
      gameId: 'sandbox-chat',
      speechChannel: { channel: 'sandbox-chat', toolName: 'game_say' },
    });
    h.host.rootCtx.play.registerGame(fake.adapter);

    scope.ctx.tools.register(
      defineTool({
        name: 'game_say',
        description: 'Speak inside sandbox-chat world',
        mode: 'write',
        loops: ['main'],
        parameters: {
          type: 'object',
          properties: { text: { type: 'string', minLength: 1 } },
          required: ['text'],
        },
        execute(args, exec) {
          exec.recordExternalSpeech({ channel: 'sandbox-chat', text: args.text });
          exec.concludeTurn();
          return { sent: true };
        },
      }),
    );

    // 1. Seed a real desktop chat turn before joining world so we can observe [recent_dialogue] filtering
    h.stub.setScript([uiSayFrame('seed-ui', '待会一起上线吧')]);
    const preJoinUi = await scope.enqueueTrigger({ sourceKind: 'ui-user', content: '我准备开服了' });
    eq('入服前桌面聊天通过 ui_say 成功', preJoinUi.text, '待会一起上线吧');

    await h.joinWorldForEntity(entityId, fake);

    // Observe trigger.meta produced by play/index.ts `agent/pre-turn`
    const observedMeta = [];
    const unsubObserve = scope.ctx.on('prompt/assemble', (state) => {
      observedMeta.push({
        sourceKind: state.trigger.sourceKind,
        includeRecentChat: state.trigger.meta.includeRecentChat,
        activeSpeechToolName: state.trigger.meta.activeSpeechToolName,
      });
      return state;
    });

    // 2. While in-world, observation & external omit [recent_dialogue] and inject activeSpeechToolName='game_say'
    h.stub.setScript([{ text: '只是看一眼环境', toolCalls: [], stopReason: 'end_turn' }]);
    const reqIdxObs = h.stub.requests.length;
    const obsRes = await scope.enqueueTrigger({
      sourceKind: 'observation',
      content: '看到河边有萤火虫',
      allowSilence: true,
    });
    eq('in-world observation 纯文本保持 silent', obsRes.status, 'silent');
    assert.equal(
      h.stub.requests[reqIdxObs].messages.some((m) => m.content.includes('[recent_dialogue]')),
      false,
      'in-world observation 不得注入桌面 [recent_dialogue]',
    );

    h.stub.setScript([
      { text: '', toolCalls: [{ callId: 'gs-1', name: 'game_say', arguments: { text: '这就来啦' } }], stopReason: 'tool_use' },
    ]);
    const reqIdxExt = h.stub.requests.length;
    const extRes = await scope.enqueueTrigger({
      sourceKind: 'external',
      sourceActorId: 'WorldPlayer',
      content: 'WorldPlayer: 过来帮忙',
      allowSilence: true,
    });
    eq('in-world external 经 game_say 回复成功且 outcome.text=null', extRes.text, null);
    assert.equal(
      h.stub.requests[reqIdxExt].messages.some((m) => m.content.includes('[recent_dialogue]')),
      false,
      'in-world external 不得注入桌面 [recent_dialogue]',
    );

    // 3. Authorized schedule tick returning non-empty plain text stays silent in 1 step (0 retry)
    h.stub.setScript([{ text: '巡检内部独白：暂时不用喊玩家。', toolCalls: [], stopReason: 'end_turn' }]);
    const commitsBeforeSched = h.stub.requests.length;
    const schedDispatched = [];
    const unsubSched = h.host.rootCtx.on('turn/post-commit', (rec) => schedDispatched.push(rec));
    await h.timerHarness.fireNext();
    for (let w = 0; w < 40 && schedDispatched.length === 0; w += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    eq('授权 schedule 非空普通文本直接 1 步静默提交', schedDispatched[0].outcome.status, 'silent');
    eq('授权 schedule 非空普通文本不重试 (stepsUsed=1)', schedDispatched[0].outcome.stepsUsed, 1);
    eq('授权 schedule 请求只消耗 1 次 LLM', h.stub.requests.length - commitsBeforeSched, 1);
    assert.equal(
      h.stub.requests[commitsBeforeSched].messages.some((m) => m.content.includes('[recent_dialogue]')),
      false,
      '授权 schedule (authorized 提前返回路径) 同样设置 includeRecentChat=false 并跳过 [recent_dialogue]',
    );

    // 4. While in-world, ui-user KEEPS [recent_dialogue] AND receives activeSpeechToolName='game_say'
    //    (also resets helpUnansweredCount to 0 after non-player WorldPlayer external speech above)
    h.stub.setScript([uiSayFrame('inworld-ui-1', '桌面这边我也听着呢')]);
    const reqIdxUi = h.stub.requests.length;
    const inWorldUiRes = await scope.enqueueTrigger({ sourceKind: 'ui-user', content: '桌面能收到吗？' });
    eq('in-world ui-user 经 ui_say 正常回复', inWorldUiRes.text, '桌面这边我也听着呢');
    assert.ok(
      h.stub.requests[reqIdxUi].messages.some((m) => m.content.includes('[recent_dialogue]')),
      'in-world ui-user 必须保留桌面 [recent_dialogue]',
    );
    eq('ui-user 后 helpGate unansweredCount=0', h.host.rootCtx.play.autonomyHelpGateOf(entityId).unansweredCount, 0);

    // 5. Calling ui_say during observation or autonomous schedule MUST NOT trigger helpGate (channel === 'ui' ignored)
    h.clock.advance(10_000);
    h.stub.setScript([uiSayFrame('obs-ui-1', '我在桌面悄悄提醒你一下')]);
    await scope.enqueueTrigger({
      sourceKind: 'observation',
      content: '突发事项需走桌面联系',
      allowSilence: true,
    });
    eq(
      'observation 调用 ui_say（channel=ui）不得计入游戏内求助 helpGate',
      h.host.rootCtx.play.autonomyHelpGateOf(entityId).unansweredCount,
      0,
    );

    const schedUiCountBefore = schedDispatched.length;
    h.stub.setScript([uiSayFrame('sched-ui-1', '桌面主动问候')]);
    await h.timerHarness.fireNext();
    for (let w = 0; w < 40 && schedDispatched.length === schedUiCountBefore; w += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    unsubSched();
    eq(
      '自主 schedule 调用 ui_say（channel=ui）同样不得计入游戏内求助 helpGate',
      h.host.rootCtx.play.autonomyHelpGateOf(entityId).unansweredCount,
      0,
    );

    unsubObserve();

    const bySource = new Map(observedMeta.map((m) => [m.sourceKind, m]));
    eq('observation includeRecentChat=false', bySource.get('observation')?.includeRecentChat, false);
    eq('observation activeSpeechToolName=game_say', bySource.get('observation')?.activeSpeechToolName, 'game_say');
    eq('external includeRecentChat=false', bySource.get('external')?.includeRecentChat, false);
    eq('external activeSpeechToolName=game_say', bySource.get('external')?.activeSpeechToolName, 'game_say');
    eq('schedule authorized includeRecentChat=false', bySource.get('schedule')?.includeRecentChat, false);
    eq('schedule authorized activeSpeechToolName=game_say', bySource.get('schedule')?.activeSpeechToolName, 'game_say');
    assert.notEqual(bySource.get('ui-user')?.includeRecentChat, false, 'ui-user 不应被强关 includeRecentChat');
    eq('ui-user activeSpeechToolName=game_say', bySource.get('ui-user')?.activeSpeechToolName, 'game_say');

    // 6. renderPlaySituationContext emits speechToolName reminder referencing both game_say & ui_say
    const renderedWithTool = renderPlaySituationContext(
      {
        current: {
          pluginId: 'wisp-plugin-chan-spec',
          gameId: 'sandbox-chat',
          label: '测试世界',
          state: 'in-world',
          saveKey: 'p-1234',
          worldKey: 'w-1',
        },
        offers: [],
      },
      '',
      'game_say',
    );
    assert.ok(
      typeof renderedWithTool === 'string' &&
        renderedWithTool.includes('game_say') &&
        renderedWithTool.includes('ui_say'),
      'renderPlaySituationContext 注入 speechToolName 后应同时提示游戏工具与 ui_say',
    );
    assert.ok(
      renderedWithTool.includes('完全吵不到现实中的用户'),
      'renderPlaySituationContext 在游戏内时应明确虚实物理边界',
    );
    const renderedUserAbsent = renderPlaySituationContext(
      {
        current: {
          pluginId: 'wisp-plugin-chan-spec',
          gameId: 'sandbox-chat',
          label: '测试世界',
          state: 'in-world',
          saveKey: 'p-1234',
          worldKey: 'w-1',
        },
        offers: [
          {
            offerId: 'off-1',
            pluginId: 'wisp-plugin-chan-spec',
            label: '测试世界',
            joinable: false,
            blockedReason: null,
            userIsHere: false,
            selfIsHere: true,
            joinCount: 1,
          },
        ],
      },
      '',
      'game_say',
    );
    assert.ok(
      typeof renderedUserAbsent === 'string' && renderedUserAbsent.includes('用户当前不在游戏内：不必干等'),
      '用户不在游戏内时应提示不必干等',
    );

    // Ensure chat channel kept strictly UI turns
    const chats = await memory.readRecent(20, { kinds: ['chat'] });
    eq('game_say 回复未混入桌面 chat 通道', chats.some((t) => t.content.includes('这就来啦')), false);

    // 7. While joining (bodyId === null), neither play-situation nor agent/pre-turn exposes activeSpeechToolName
    await h.broker.performLeave(entityId, { reason: 'check-joining-gate' });
    let releaseJoin = () => {};
    const slowFake = makeFakeGameAdapter({
      pluginId: 'wisp-plugin-slow-join',
      gameId: 'sandbox-chat',
      speechChannel: { channel: 'sandbox-chat', toolName: 'game_say' },
      onJoin: () => new Promise((resolve) => {
        releaseJoin = () => resolve({ ok: true, bodyId: 'slow-body-1' });
      }),
    });
    h.host.rootCtx.play.registerGame(slowFake.adapter);
    await h.host.control.dispatch('play.presence.report', {
      pluginId: slowFake.adapter.pluginId,
      label: '慢连接世界',
      address: { host: '127.0.0.1', port: 25566 },
    });
    const offersSlow = (await h.host.rootCtx.play.situationOf(entityId)).offers;
    const slowOffer = offersSlow.find((o) => o.label === '慢连接世界');
    assert.ok(slowOffer !== undefined, '慢连接世界 offer 应已生成');
    const slowTarget = await h.broker.resolveOfferTarget(entityId, slowOffer.offerId);
    assert.ok(slowTarget !== null, 'resolveOfferTarget 应解析慢连接世界目标');
    const joinSlowPromise = h.broker.performJoin(entityId, {
      offerId: slowOffer.offerId,
      pluginId: slowTarget.pluginId,
      saveKey: slowTarget.saveKey,
      worldKey: slowTarget.worldKey,
      replaceCurrent: true,
      chosenUsername: chosenNameOf(entityId),
    });
    for (let w = 0; w < 20 && slowFake.joinedCalls.length === 0; w += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    eq('bindBody 未完成前 bodyId 仍为 null', h.broker.activeWorldOf(entityId)?.bodyId, null);
    const playSituationProvider = scope.ctx.prompts
      .listContextProviders('main')
      .find((p) => p.name === 'play-situation');
    const joiningRendered = await playSituationProvider.render(scope, {
      eventId: 'evt-joining',
      sourceKind: 'external',
      taskType: 'external',
      sourceActorId: 'WorldPlayer',
      content: 'hi',
      allowSilence: true,
      maxStepsPerTurn: 4,
      rootId: null,
      createdAtMs: h.clock.wallNow(),
      meta: {},
    });
    eq('joining (bodyId=null) 时 play-situation 不注入 game_say', joiningRendered?.includes('game_say'), false);
    const joinMetaState = {
      scope,
      loopId: 'main',
      loopKind: 'main',
      turnId: 't-joining',
      trigger: {
        eventId: 'evt-joining-meta',
        sourceKind: 'external',
        taskType: 'external',
        sourceActorId: 'WorldPlayer',
        content: 'hi',
        allowSilence: true,
        maxStepsPerTurn: 4,
        rootId: null,
        createdAtMs: h.clock.wallNow(),
        meta: {},
      },
      skip: false,
    };
    await h.host.rootCtx.serial('agent/pre-turn', joinMetaState);
    eq('joining (bodyId=null) 时 agent/pre-turn 不注入 activeSpeechToolName', joinMetaState.trigger.meta.activeSpeechToolName, undefined);
    eq('joining (bodyId=null) 非 ui-user 仍设置 includeRecentChat=false', joinMetaState.trigger.meta.includeRecentChat, false);
    releaseJoin();
    const SlowJoinResult = await joinSlowPromise;
    eq('慢连接放行后入服成功', SlowJoinResult.ok, true);
  } finally {
    await h.destroy();
  }
});

// ===========================================================================
// 9. 前台任务静默顺延 + 卡滞兜底唤醒
// ===========================================================================
await runCase('9. 前台一次性任务进展期不唤醒巡检、零消耗配额，卡滞超阈值后触发兜底唤醒', async () => {
  const h = await createFullHarness({
    autonomy: {
      activeIntervalMs: 1_000,
      calmIntervalMs: 2_000,
      foregroundStallTimeoutMs: 3_000,
    },
  });
  try {
    const { entityId } = await h.attachEntity('小测');
    const fake = makeFakeGameAdapter();
    h.host.rootCtx.play.registerGame(fake.adapter);
    await h.joinWorldForEntity(entityId, fake);

    // 上报 foreground 一次性任务运行中，且有位置/状态推进
    h.host.rootCtx.play.reportState({
      entityId,
      pluginId: fake.adapter.pluginId,
      activity: { name: 'goto_position', state: '运行中', scope: 'foreground' },
      slots: [{ slotId: 'self.pos', title: '位置', text: '(10, 64, 10)' }],
    });

    h.clock.advance(1_100);
    await h.timerHarness.fireNext();
    eq('前台任务活跃期间 1.1s 巡检直接静默跳过（未调用 LLM）', h.stub.invokeCount, 0);

    // 模拟前台任务 2s 内仍有状态进展 -> 持续静默
    h.clock.advance(2_000);
    h.host.rootCtx.play.reportState({
      entityId,
      pluginId: fake.adapter.pluginId,
      activity: { name: 'goto_position', state: '运行中', scope: 'foreground' },
      slots: [{ slotId: 'self.pos', title: '位置', text: '(24, 64, 10)' }],
    });
    h.clock.advance(1_100);
    await h.timerHarness.fireNext();
    eq('前台任务持续推进 4.2s 依然保持零唤醒省 Token', h.stub.invokeCount, 0);

    // 状态冻结超过 foregroundStallTimeoutMs (3000ms) -> 触发卡滞兜底唤醒
    h.clock.advance(3_200);
    h.stub.setScript([{ text: '', toolCalls: [], stopReason: 'end_turn' }]);
    await h.timerHarness.fireNext();
    for (let w = 0; w < 400 && h.stub.invokeCount < 1; w += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    eq('前台任务超过卡滞阈值零进展时唤醒 LLM 兜底', h.stub.invokeCount, 1);
    const promptSent = JSON.stringify(h.stub.requests[0] ?? '');
    assert.ok(promptSent.includes('是不是卡住了'), `唤醒消息应包含第一人称卡滞念头: ${promptSent.slice(0, 300)}`);
  } finally {
    await h.destroy();
  }
});

// ===========================================================================
// 7c. 连续闲置立目标轻推 + 同世界共享心愿板 WorldBoardStore & play_world_board
// ===========================================================================
console.log('\n=== 7c. 连续闲置自主立目标轻推 & 同世界共享心愿板 ===');

await runCase('7c. 连续闲置自主立目标轻推 + 同世界共享心愿板（跨实体/跨重启/空板零占用/隔离）', async () => {
  const { WorldBoardStore, PLAY_WORLD_BOARD_TOOL, PLAY_WORLD_BOARD_CONTEXT_NAME } = await import(
    '../dist/builtin-plugins/play/index.js'
  );
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');

  const boardDir = mkdtempSync(join(tmpdir(), 'wisp-world-board-'));
  try {
    // 1) WorldBoardStore 单体：空板零渲染、add/去重/claim/unclaim/complete/remove 及跨实例重加载持久化
    let clockNow = 1000;
    const storeA = new WorldBoardStore({ dataDir: boardDir, now: () => clockNow });
    await storeA.preload('wisp-plugin-chan-spec', 'world-alpha');
    eq('空心愿板 renderCachedSummary 返回 null', storeA.renderCachedSummary('wisp-plugin-chan-spec', 'world-alpha'), null);

    const add1 = await storeA.add('wisp-plugin-chan-spec', 'world-alpha', {
      title: '建造附魔塔与甘蔗园',
      note: '需要 15 个书架',
      source: 'player',
      entityId: 'ent-a',
      entityName: '吉米奈',
    });
    eq('新增心愿成功', add1.ok, true);
    const dup = await storeA.add('wisp-plugin-chan-spec', 'world-alpha', {
      title: '  建造附魔塔与甘蔗园 ',
      source: 'companion',
      entityId: 'ent-b',
      entityName: 'DeepSeek',
    });
    eq('同名未完成项自动去重', dup.ok && dup.deduplicated === true && dup.item.id === add1.item.id, true);

    clockNow += 500;
    const add2 = await storeA.add('wisp-plugin-chan-spec', 'world-alpha', {
      title: '扩建牛羊牧场',
      entityId: 'ent-b',
      entityName: 'DeepSeek',
      claim: true,
    });
    eq('add + claim:true 直接置为 in_progress', add2.ok && add2.item.status === 'in_progress', true);

    const claimed = await storeA.claim('wisp-plugin-chan-spec', 'world-alpha', {
      id: add1.item.id,
      entityId: 'ent-a',
      entityName: '吉米奈',
    });
    eq('claim 成功', claimed.ok && claimed.item.claimedByName === '吉米奈', true);
    const unclaimed = await storeA.unclaim('wisp-plugin-chan-spec', 'world-alpha', { id: add1.item.id });
    eq('unclaim 成功回到 open', unclaimed.ok && unclaimed.item.status === 'open', true);

    // 模拟重启：全新 WorldBoardStore 实例读同目录
    const storeB = new WorldBoardStore({ dataDir: boardDir, now: () => clockNow });
    await storeB.preload('wisp-plugin-chan-spec', 'world-alpha');
    const summaryB = storeB.renderCachedSummary('wisp-plugin-chan-spec', 'world-alpha');
    assert.ok(
      typeof summaryB === 'string' &&
        summaryB.includes('[同世界共享心愿板]') &&
        summaryB.includes('扩建牛羊牧场') &&
        summaryB.includes('建造附魔塔与甘蔗园') &&
        summaryB.includes('认领:DeepSeek'),
      `重启重加载应完整保留进行中与待办条目: ${summaryB}`,
    );
    const comp2 = await storeB.complete('wisp-plugin-chan-spec', 'world-alpha', { id: add2.item.id });
    eq('complete 成功', comp2.ok && comp2.item.status === 'done', true);
    const rem1 = await storeB.remove('wisp-plugin-chan-spec', 'world-alpha', { id: add1.item.id });
    eq('remove 成功', rem1.ok, true);

    // 1b) 远期企划（kind: 'project' + milestones[]）：日常摘要静默零刷屏、空闲轻声提示、里程碑增删改完与重启持久化
    const projBoard = 'world-projects';
    const projRes = await storeB.add('wisp-plugin-chan-spec', projBoard, {
      title: '完成终局大挑战',
      note: '不急着赶，慢慢备齐',
      kind: 'project',
      milestones: ['凑齐基础准备', '打通前置关卡'],
      entityId: 'ent-a',
      entityName: '吉米奈',
    });
    eq('新增远期企划成功', projRes.ok && projRes.item.kind === 'project' && projRes.item.milestones?.length === 2, true);
    eq(
      '仅含远期企划时 renderCachedSummary 返回 null（日常零刷屏）',
      storeB.renderCachedSummary('wisp-plugin-chan-spec', projBoard),
      null,
    );
    const idleHint0 = storeB.renderIdleProjectHint('wisp-plugin-chan-spec', projBoard);
    assert.ok(
      typeof idleHint0 === 'string' &&
        idleHint0.includes('远期企划') &&
        idleHint0.includes('0/2') &&
        idleHint0.includes('m1'),
      `空闲提示应展示远期企划进度与下一前置里程碑: ${idleHint0}`,
    );
    const full0 = storeB.renderFullListSummary('wisp-plugin-chan-spec', projBoard);
    assert.ok(
      typeof full0 === 'string' &&
        full0.includes('[远期企划]') &&
        full0.includes('[ ] m1') &&
        full0.includes('[ ] m2'),
      `完整清单应展开里程碑明细: ${full0}`,
    );

    const msAdd = await storeB.addMilestone('wisp-plugin-chan-spec', projBoard, {
      id: projRes.item.id,
      label: '约同伴热身演练',
    });
    eq('addMilestone 生成 m3', msAdd.ok && msAdd.item.milestones?.some((m) => m.id === 'm3'), true);
    const msRem = await storeB.removeMilestone('wisp-plugin-chan-spec', projBoard, {
      id: projRes.item.id,
      milestoneId: 'm2',
    });
    eq('removeMilestone 删除 m2', msRem.ok && msRem.item.milestones?.length === 2, true);
    const msDone1 = await storeB.completeMilestone('wisp-plugin-chan-spec', projBoard, {
      id: projRes.item.id,
      milestoneId: 'm1',
      entityName: '吉米奈',
    });
    eq('完成 m1 时 allMilestonesDone=false', msDone1.ok && msDone1.allMilestonesDone === false, true);
    const claimedProj = await storeB.claim('wisp-plugin-chan-spec', projBoard, {
      id: projRes.item.id,
      entityId: 'ent-a',
      entityName: '吉米奈',
    });
    eq('认领远期企划成功', claimedProj.ok && claimedProj.item.kind === 'project', true);
    const unclaimedProj = await storeB.unclaim('wisp-plugin-chan-spec', projBoard, {
      id: projRes.item.id,
    });
    eq(
      'unclaim 保留远期企划 kind 与 milestones',
      unclaimedProj.ok && unclaimedProj.item.kind === 'project' && unclaimedProj.item.milestones?.length === 2,
      true,
    );
    const msDone2 = await storeB.completeMilestone('wisp-plugin-chan-spec', projBoard, {
      id: projRes.item.id,
      milestoneId: 'm3',
      entityName: 'DeepSeek',
    });
    eq('完成最后里程碑 m3 时 allMilestonesDone=true', msDone2.ok && msDone2.allMilestonesDone === true, true);
    const readyHint = storeB.renderIdleProjectHint('wisp-plugin-chan-spec', projBoard);
    assert.ok(
      typeof readyHint === 'string' && readyHint.includes('已全部就绪'),
      `前置全部就绪时提示应鼓励自由决定尝试: ${readyHint}`,
    );

    const storeC = new WorldBoardStore({ dataDir: boardDir, now: () => clockNow });
    await storeC.preload('wisp-plugin-chan-spec', projBoard);
    const reloaded = (await storeC.list('wisp-plugin-chan-spec', projBoard)).find((it) => it.id === projRes.item.id);
    eq(
      '重启后远期企划 kind 与里程碑完成态完整保留',
      reloaded?.kind === 'project' &&
        reloaded.milestones?.length === 2 &&
        reloaded.milestones.every((m) => m.done),
      true,
    );

    // 验证里程碑无数量上限（10 条初始 + 2 条追加 = 12 条，重启后全部保留）
    const manyProj = await storeC.add('wisp-plugin-chan-spec', projBoard, {
      title: '超长里程碑企划',
      kind: 'project',
      milestones: Array.from({ length: 10 }, (_, i) => `阶段准备 ${String(i + 1)}`),
      entityId: 'ent-a',
      entityName: '吉米奈',
    });
    eq('10 条初始里程碑创建成功', manyProj.ok && manyProj.item.milestones?.length === 10, true);
    const extra11 = await storeC.addMilestone('wisp-plugin-chan-spec', projBoard, {
      id: manyProj.item.id,
      label: '阶段准备 11',
    });
    const extra12 = await storeC.addMilestone('wisp-plugin-chan-spec', projBoard, {
      id: manyProj.item.id,
      label: '阶段准备 12',
    });
    eq('追加第 11/12 条里程碑无上限', extra11.ok && extra12.ok && extra12.item.milestones?.length === 12, true);
    const storeD = new WorldBoardStore({ dataDir: boardDir, now: () => clockNow });
    await storeD.preload('wisp-plugin-chan-spec', projBoard);
    const reloadedMany = (await storeD.list('wisp-plugin-chan-spec', projBoard)).find((it) => it.id === manyProj.item.id);
    eq('重启后全部 12 条里程碑完整保留', reloadedMany?.milestones?.length === 12, true);
    const fullMany = storeD.renderFullListSummary('wisp-plugin-chan-spec', projBoard);
    assert.ok(
      typeof fullMany === 'string' && fullMany.includes('m12 阶段准备 12'),
      `完整清单应完整展示 m12: ${fullMany}`,
    );
  } finally {
    rmSync(boardDir, { recursive: true, force: true });
  }

  // 2) 全链路 Kernel/Cordis：两位同世界伙伴共享心愿板、连续闲置立目标轻推、纯聊/reflection 工具隔离
  const h = await createFullHarness();
  try {
    const attached = await h.attachEntity('吉米奈');
    const entityA = attached.entityId;
    const scopeA = attached.scope;
    const attachedB = await h.attachEntity('DeepSeek');
    const entityB = attachedB.entityId;
    const pureChat = await h.attachEntity('PureChat');
    const pureChatScope = pureChat.scope;

    const fake = makeFakeGameAdapter({
      pluginId: 'wisp-plugin-board-e2e',
      gameId: 'board-game',
    });
    const fakeDisposer = h.host.rootCtx.play.registerGame(fake.adapter);
    try {
      await h.joinWorldForEntity(entityA, fake);

      // 连续闲置第 2 拍（calmStreak >= 1, goal === null）唤醒应包含心愿板与立目标轻推
      h.stub.setScript([{ text: '', toolCalls: [], stopReason: 'end_turn' }]);
      const firstTickIdx = h.stub.requests.length;
      await h.timerHarness.fireNext();
      for (let w = 0; w < 200 && h.stub.requests.length <= firstTickIdx; w += 1) {
        await new Promise((r) => setTimeout(r, 5));
      }
      // 等待 first tick commit 完成（写入 calmStreak=1 并重排 timer）
      for (let w = 0; w < 200 && h.timerHarness.activeList().length === 0; w += 1) {
        await new Promise((r) => setTimeout(r, 5));
      }
      const reqCountAfterFirstTick = h.stub.requests.length;
      eq(
        '首拍未超闲置前不重复冗余轻推',
        JSON.stringify(h.stub.requests[firstTickIdx] ?? '').includes('发呆好一阵'),
        false,
      );

      h.stub.setScript([
        {
          text: '',
          toolCalls: [
            {
              callId: 'wb-add-1',
              name: PLAY_WORLD_BOARD_TOOL,
              arguments: { op: 'add', title: '去东边探索找村庄', note: '顺路采点甘蔗', claim: true },
            },
          ],
          stopReason: 'tool_use',
        },
        { text: '', toolCalls: [{ callId: 'sil-done', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' },
      ]);
      const secondTickIdx = h.stub.requests.length;
      await h.timerHarness.fireNext();
      for (let w = 0; w < 200 && h.stub.requests.length < reqCountAfterFirstTick + 2; w += 1) {
        await new Promise((r) => setTimeout(r, 5));
      }
      const secondTickMsgs = h.stub.requests[secondTickIdx]?.messages ?? [];
      const secondTickUser = secondTickMsgs
        .filter((m) => m.role === 'user')
        .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
        .pop() ?? '';
      assert.ok(
        secondTickUser.includes('发呆好一阵') &&
          secondTickUser.includes('play_world_board') &&
          secondTickUser.includes('play_set_goal') &&
          !secondTickUser.includes('play_consult_playbook'),
        `连续闲置巡检应包含原创立目标轻推且不再诱导翻 play_consult_playbook: ${secondTickUser.slice(0, 400)}`,
      );

      // 让同世界另一伙伴加入同一世界，在下一回合的 system prompt 中也能通过 play-world-board 上下文看见该共享待办
      await h.joinWorldForEntity(entityB, fake);
      h.stub.setScript([{ text: '', toolCalls: [], stopReason: 'end_turn' }]);
      const beforePartnerIdx = h.stub.requests.length;
      await attachedB.scope.enqueueTrigger({
        sourceKind: 'observation',
        content: '周围一切正常',
        allowSilence: true,
      });
      const partnerAllMsgs = (h.stub.requests[beforePartnerIdx]?.messages ?? [])
        .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
        .join('\n');
      assert.ok(
        partnerAllMsgs.includes('[同世界共享心愿板]') && partnerAllMsgs.includes('去东边探索找村庄'),
        `同世界伙伴 B 应通过 play-world-board 共享看见该待办: ${partnerAllMsgs.slice(0, 400)}`,
      );

      // 通过真实工具管线新增远期企划（同时验证 JSON Schema 与 execute）-> 普通 observation 不刷屏，仅空闲自发巡检轻声提示
      h.stub.setScript([
        {
          text: '',
          toolCalls: [
            {
              callId: 'wb-proj-add',
              name: PLAY_WORLD_BOARD_TOOL,
              arguments: {
                op: 'add',
                title: '远期探索大企划',
                kind: 'project',
                milestones: ['收集地图线索', '筹备远程物资'],
              },
            },
          ],
          stopReason: 'tool_use',
        },
        {
          text: '',
          toolCalls: [
            {
              callId: 'wb-proj-list',
              name: PLAY_WORLD_BOARD_TOOL,
              arguments: { op: 'list' },
            },
          ],
          stopReason: 'tool_use',
        },
        { text: '', toolCalls: [{ callId: 'wb-proj-sil', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' },
      ]);
      const listReqIdx = h.stub.requests.length + 2;
      await attached.scope.enqueueTrigger({
        sourceKind: 'observation',
        content: '记录一个远期大企划并查看清单',
        allowSilence: true,
      });
      const listReqText = JSON.stringify(h.stub.requests[listReqIdx] ?? '');
      assert.ok(
        listReqText.includes('[远期企划]') &&
          listReqText.includes('收集地图线索') &&
          listReqText.includes('筹备远程物资'),
        `工具 list 结果应展开远期企划里程碑明细: ${listReqText.slice(0, 600)}`,
      );
      const projIdMatch = /\[#(p\d+)\]\s*远期探索大企划/.exec(listReqText);
      assert.ok(projIdMatch, `应能从工具结果解析远期企划 ID: ${listReqText.slice(0, 600)}`);
      const projId = projIdMatch[1];

      // 普通 observation 回合：play-world-board 摘要不得泄漏远期企划详情
      h.stub.setScript([{ text: '', toolCalls: [], stopReason: 'end_turn' }]);
      const normalObsIdx = h.stub.requests.length;
      await attachedB.scope.enqueueTrigger({
        sourceKind: 'observation',
        content: '日常闲聊观察',
        allowSilence: true,
      });
      const normalObsText = (h.stub.requests[normalObsIdx]?.messages ?? [])
        .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
        .join('\n');
      eq('普通 observation 回合不把远期企划刷进上下文', normalObsText.includes('远期探索大企划'), false);

      // 完成 m1 后，下一次空闲自发巡检应在 [自主游玩节律指引] 中轻声提示 m2
      h.stub.setScript([
        {
          text: '',
          toolCalls: [
            {
              callId: 'wb-proj-m1-done',
              name: PLAY_WORLD_BOARD_TOOL,
              arguments: { op: 'milestone_done', id: projId, milestoneId: 'm1' },
            },
          ],
          stopReason: 'tool_use',
        },
        { text: '', toolCalls: [{ callId: 'wb-m1-sil', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' },
      ]);
      const afterM1Idx = h.stub.requests.length + 1;
      await attached.scope.enqueueTrigger({
        sourceKind: 'observation',
        content: '勾销第一个前置里程碑',
        allowSilence: true,
      });
      const afterM1Text = (h.stub.requests[afterM1Idx]?.messages ?? [])
        .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
        .join('\n');
      assert.ok(
        afterM1Text.includes('"allMilestonesDone":false') && afterM1Text.includes('[x] m1'),
        `工具 milestone_done 应返回 allMilestonesDone:false 且标记 m1 完成: ${afterM1Text.slice(-600)}`,
      );

      h.stub.setScript([{ text: '', toolCalls: [], stopReason: 'end_turn' }]);
      const projTickIdx = h.stub.requests.length;
      await h.timerHarness.fireNext();
      for (let w = 0; w < 200 && h.stub.requests.length <= projTickIdx; w += 1) {
        await new Promise((r) => setTimeout(r, 5));
      }
      const projTickText = (h.stub.requests[projTickIdx]?.messages ?? [])
        .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
        .join('\n');
      assert.ok(
        projTickText.includes('远期企划') &&
          projTickText.includes('远期探索大企划') &&
          projTickText.includes('1/2') &&
          projTickText.includes('m2 筹备远程物资'),
        `空闲自发巡检应轻声提示远期企划下一前置里程碑: ${projTickText.slice(0, 600)}`,
      );

      // 工具可见性：在场主循环可见，纯聊实体与 reflection 不可见
      const isVisible = async (sc, loopKind, sourceKind) => {
        const list = await h.tools.listVisible({
          scope: sc,
          loopId: loopKind,
          loopKind,
          trigger: makeTrigger({ sourceKind }),
        });
        return list.some((t) => t.name === PLAY_WORLD_BOARD_TOOL);
      };
      eq('在场 main 可见 play_world_board', await isVisible(scopeA, 'main', 'observation'), true);
      eq('reflection 不可见 play_world_board', await isVisible(scopeA, 'reflection', 'observation'), false);
      eq('纯聊实体不可见 play_world_board', await isVisible(pureChatScope, 'main', 'ui-user'), false);
      eq('PLAY_WORLD_BOARD_CONTEXT_NAME 对齐', PLAY_WORLD_BOARD_CONTEXT_NAME, 'play-world-board');
    } finally {
      fakeDisposer();
    }
  } finally {
    await h.destroy();
  }
});

// ===========================================================================
// 8. 静态零游戏专词门禁扫描
// ===========================================================================
console.log('\n=== 8. M1-A 内核零游戏专词静态扫描 ===');

await runCase('8. M1-A 内核文件零游戏专属词汇', async () => {
  const forbidden = [
    'minecraft',
    'mineflayer',
    'prismarine',
    'mc_say',
    '方块',
    '挖掘',
    '红石',
    '钻石',
    '岩浆',
    '僵尸',
    '寻路',
    '背包',
    '合成',
  ];
  const files = [
    join(repoRoot, 'packages/play-api/src/index.ts'),
    join(repoRoot, 'src/play/action-log-store.ts'),
    join(repoRoot, 'src/play/goal-store.ts'),
    join(repoRoot, 'src/play/world-board.ts'),
    join(repoRoot, 'src/play/autonomy-scheduler.ts'),
    join(repoRoot, 'src/builtin-plugins/play/playbook.ts'),
    join(repoRoot, 'src/builtin-plugins/play/tools.ts'),
    join(repoRoot, 'src/builtin-plugins/play/prompt-context.ts'),
    join(repoRoot, 'src/builtin-plugins/play/index.ts'),
    join(repoRoot, 'src/builtin-plugins/play/adapter-registry.ts'),
    join(repoRoot, 'src/builtin-plugins/silence/index.ts'),
    join(repoRoot, 'src/builtin-plugins/ui-channel/index.ts'),
    join(repoRoot, 'src/loop/channels.ts'),
    join(repoRoot, 'src/loop/entity-loop.ts'),
    join(repoRoot, 'src/loop/prompt-assembler.ts'),
  ];
  for (const filePath of files) {
    const content = (await readFile(filePath, 'utf8')).toLowerCase();
    for (const term of forbidden) {
      assert.equal(content.includes(term), false, `禁止在游戏无关内核文件 ${filePath} 中出现专词 "${term}"`);
    }
  }
});

await runCase('9. KV-Cache 排序与绝对时间：play-action-recent 使用 MM-DD HH:MM 且动态段按稳定性递增排序', async () => {
  const h = await createFullHarness({ autonomy: { enabled: true } });
  try {
    const { entityId, scope } = await h.attachEntity('排序验证');
    const providers = h.prompts.listContextProviders('main', scope.ctx);
    const byName = new Map(providers.map((p) => [p.name, p.order]));
    assert.ok(byName.get('play-playbook-index') < byName.get('play-goal'));
    assert.ok(byName.get('play-goal') < byName.get('play-world-board'));
    assert.ok(byName.get('play-world-board') < byName.get('play-situation'));
    assert.ok(byName.get('play-situation') < byName.get('play-autonomy-guidance'));
    assert.ok(byName.get('play-autonomy-guidance') < byName.get('play-action-recent'));

    const fake = makeFakeGameAdapter({ pluginId: 'wisp-plugin-order', gameId: 'game-order' });
    h.host.rootCtx.play.registerGame(fake.adapter);
    await h.joinWorldForEntity(entityId, fake);

    const epochMs = Math.max(h.clock.wallNow(), Date.UTC(2026, 11, 19, 13, 5, 0));
    h.host.rootCtx.play.recordAction({
      entityId,
      pluginId: fake.adapter.pluginId,
      kind: 'task',
      activityName: 'scout',
      summary: '巡查周边道路',
      outcome: 'completed',
      occurredAtMs: epochMs,
    });
    const recentProvider = providers.find((p) => p.name === 'play-action-recent');
    const text1 = recentProvider.render(scope, makeTrigger({ createdAtMs: epochMs + 60_000 }));
    const text2 = recentProvider.render(scope, makeTrigger({ createdAtMs: epochMs + 180_000 }));
    assert.ok(text1 && text2);
    assert.equal(text1.includes('分钟前') || text1.includes('刚刚'), false, `真实时间戳不得渲染相对时间: ${text1}`);
    assert.equal(text1, text2, '推进 2 分钟后 play-action-recent 仍必须逐字节一致');
  } finally {
    await h.destroy();
  }
});

await runCase('10. PlayAutonomyScheduler 集成 SelfScheduleStore：不抢拍、保活、自定 prompt 触发与回退巡检', async () => {
  const { PlayAutonomyScheduler } = await import('../dist/play/autonomy-scheduler.js');
  const { SelfScheduleStore } = await import('../dist/autonomy/self-schedule-store.js');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');

  const dir = mkdtempSync(join(tmpdir(), 'wisp-play-self-sched-'));
  try {
    let nowMs = Date.UTC(2026, 11, 24, 23, 0, 0);
    const clock = { wallNow: () => nowMs, advance: (ms) => { nowMs += ms; } };
    const timerHarness = createFakeTimerHarness(clock);
    const dispatched = [];
    const selfStore = new SelfScheduleStore({ dataDir: dir, now: () => nowMs });
    const entityId = '22222222-2222-4222-8222-222222222222';
    const scheduler = new PlayAutonomyScheduler(
      {
        now: () => nowMs,
        setTimer: (fn, ms) => timerHarness.setTimer(fn, ms),
        clearTimer: (h) => timerHarness.clearTimer(h),
        isGateRunning: () => true,
        isEntityInactive: () => false,
        hasActiveWorld: () => true,
        hasEntityScope: () => true,
        dispatchMainTrigger: async (_eid, input) => {
          dispatched.push(input);
          return { status: 'silent', turnId: `t-${dispatched.length}`, externalSpeeches: [] };
        },
        getIncrementalActions: () => [],
        latestActionSeq: () => 0,
        selfScheduleStore: selfStore,
      },
      { enabled: true, activeIntervalMs: 25_000, jitterRatio: 0 },
    );

    scheduler.onSessionStart({
      entityId,
      pluginId: 'wisp-plugin-alpha',
      worldKey: 'world-one',
      worldLabel: '世界一号',
    });
    eq('无自定闹钟时默认按 25s 兜底巡检排程', timerHarness.activeList()[0]?.delayMs, 25_000);

    // 设定 120s 自定闹钟 -> 立刻重排为 120_000ms，且行动记录不得缩短回 25s
    await selfStore.set(entityId, {
      scope: 'play',
      prompt: '去看看刚种下的东西怎么样了',
      delayMs: 120_000,
      pluginId: 'wisp-plugin-alpha',
      worldKey: 'world-one',
    });
    scheduler.onSelfScheduleUpdated(entityId);
    eq('设定 120s 闹钟后调度器即时重排至 120000ms', timerHarness.activeList()[0]?.delayMs, 120_000);

    scheduler.onActionRecorded(entityId, {
      seq: 1,
      pluginId: 'wisp-plugin-alpha',
      activityName: 'scout',
      kind: 'task',
      summary: '顺路逛逛',
      outcome: 'completed',
      count: 1,
      salience: 'high',
      firstAtMs: nowMs,
      lastAtMs: nowMs,
    });
    eq('新行动日志不得覆盖自定 120s 闹钟', timerHarness.activeList()[0]?.delayMs, 120_000);

    // 模拟重启进入同一世界 -> 保留剩余时间
    clock.advance(40_000);
    scheduler.onSessionEnd(entityId, 'wisp-plugin-alpha');
    scheduler.onSessionStart({
      entityId,
      pluginId: 'wisp-plugin-alpha',
      worldKey: 'world-one',
      worldLabel: '世界一号',
    });
    eq('重启重入同一世界后保留剩余 80000ms', timerHarness.activeList()[0]?.delayMs, 80_000);

    // 到达时间触发 -> 唤醒文案携带自写 prompt 且消费闹钟
    await timerHarness.fireNext();
    eq('触发 1 次唤醒', dispatched.length, 1);
    assert.ok(
      dispatched[0].content.includes('去看看刚种下的东西怎么样了'),
      `唤醒消息应包含自写 prompt: ${dispatched[0].content}`,
    );
    for (let w = 0; w < 20 && selfStore.getCached(entityId, 'play') !== null; w += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    eq('触发后闹钟已消费清空', selfStore.getCached(entityId, 'play'), null);
    eq('未重新定闹钟时自动回退 25s 巡检兜底', timerHarness.activeList()[0]?.delayMs, 25_000);

    // 切入不同世界时清理旧世界闹钟
    await selfStore.set(entityId, {
      scope: 'play',
      prompt: '属于旧世界的闹钟',
      delayMs: 90_000,
      pluginId: 'wisp-plugin-alpha',
      worldKey: 'world-one',
    });
    scheduler.onSessionEnd(entityId, 'wisp-plugin-alpha');
    scheduler.onSessionStart({
      entityId,
      pluginId: 'wisp-plugin-alpha',
      worldKey: 'world-two',
      worldLabel: '世界二号',
    });
    eq('切到不同世界后按常规 25s 兜底巡检排程', timerHarness.activeList()[0]?.delayMs, 25_000);
    scheduler.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await runCase('11. 桌面群聊严格隔离游戏退避/上下文，且 group_say 不计入游戏未回应计数', async () => {
  const h = await createFullHarness();
  try {
    const { entityId, scope } = await h.attachEntity('群聊隔离测试');
    const fake = makeFakeGameAdapter({
      pluginId: 'wisp-plugin-group-iso',
      gameId: 'game-group-iso',
      playbook: {
        getIndex: () => ({
          topics: [{ sectionId: 'basics', title: '基础', summary: '测试章节' }],
        }),
        getSection: () => null,
      },
    });
    h.host.rootCtx.play.registerGame(fake.adapter);
    await h.joinWorldForEntity(entityId, fake, '隔离测试服', { host: '10.0.9.1', port: 25565 });

    // 设定一个活跃游戏目标 & 写入一条行动记录 & 进入主动发言退避
    const [setGoalRes] = await h.tools.executeBatch(
      [
        {
          callId: 'grp-iso-goal-1',
          name: 'play_set_goal',
          arguments: {
            title: '往西北方向探路',
            source: 'self',
            steps: [{ id: 's1', label: '插路标向前探查' }],
          },
        },
      ],
      (call) => ({
        entityId,
        loopId: 'main',
        loopKind: 'main',
        turnId: 't-grp-iso-goal',
        trigger: makeTrigger(),
        callId: call.callId,
        stamp: h.makeStamp(entityId),
        signal: new AbortController().signal,
        memory: scope.memory,
        concludeTurn: () => {},
        deferContext: () => {},
        recordExternalSpeech: () => {},
      }),
      scope.ctx,
    );
    eq('play_set_goal 无错', setGoalRes.isError, false);
    h.host.rootCtx.play.recordAction({
      entityId,
      pluginId: fake.adapter.pluginId,
      kind: 'task',
      activityName: 'scout',
      summary: '往西北走',
      outcome: 'completed',
    });

    // 连续触发 3 次自主游戏内发言以进入 helpGate backoff（用真实 consumeAuthorizedEvent 授权，走 onMainTurnCommitted）
    for (let i = 0; i < 3; i += 1) {
      h.autonomyScheduler.onMainTurnCommitted(
        {
          entityId,
          turnId: `auto-spk-${i}`,
          eventId: `evt-auto-${i}`,
          loopId: 'main',
          loopKind: 'main',
          trigger: makeTrigger({
            eventId: `evt-auto-${i}`,
            sourceKind: 'external',
          }),
          outcome: {
            turnId: `auto-spk-${i}`,
            eventId: `evt-auto-${i}`,
            loopId: 'main',
            loopKind: 'main',
            status: 'responded',
            text: null,
            externalSpeeches: [{ channel: 'game:chat', text: '喂', recordedAtMs: h.clock.wallNow() }],
            stepsUsed: 1,
          },
          committedAtMs: h.clock.wallNow(),
        },
        { isPlayerInteraction: false },
      );
    }
    // 使用真实 helpGate 判定：确保对普通非群聊/非玩家触发时确处于退避或受限态
    const providers = h.prompts.listContextProviders('main', scope.ctx);
    const byName = new Map(providers.map((p) => [p.name, p]));
    const groupTrigger = makeTrigger({
      sourceKind: 'external',
      content: '[群聊] @测试 慢慢玩哦',
      meta: { channel: 'group', groupId: 'room-1', inWorldSession: false },
    });

    // 直接断言 group 回合下各上下文严格隔离
    eq('group 回合 play-autonomy-guidance 返回 null', await byName.get('play-autonomy-guidance').render(scope, groupTrigger), null);
    eq('group 回合 play-playbook-index 返回 null', await byName.get('play-playbook-index').render(scope, groupTrigger), null);
    eq('group 回合 play-world-board 返回 null', await byName.get('play-world-board').render(scope, groupTrigger), null);
    eq('group 回合 play-action-recent 返回 null', await byName.get('play-action-recent').render(scope, groupTrigger), null);
    const groupGoalText = await byName.get('play-goal').render(scope, groupTrigger);
    assert.ok(
      typeof groupGoalText === 'string' &&
        groupGoalText.includes('[后台游戏简况]') &&
        groupGoalText.includes('往西北方向探路') &&
        groupGoalText.includes('用户未必在游戏里'),
      `group 回合 play-goal 应仅返回单行后台简况，实际: ${String(groupGoalText)}`,
    );

    // 验证 group_say（channel='group:room-1'）不累加游戏内未回应发言计数
    const beforeGate = h.autonomyScheduler.helpGateOf(entityId);
    h.autonomyScheduler.onMainTurnCommitted(
      {
        entityId,
        turnId: 'grp-turn-1',
        eventId: 'evt-grp-1',
        loopId: 'main',
        loopKind: 'main',
        trigger: makeTrigger({
          eventId: 'evt-grp-1',
          sourceKind: 'external',
          meta: { channel: 'group', groupId: 'room-1', inWorldSession: false },
        }),
        outcome: {
          turnId: 'grp-turn-1',
          eventId: 'evt-grp-1',
          loopId: 'main',
          loopKind: 'main',
          status: 'responded',
          text: null,
          externalSpeeches: [
            { channel: 'group:room-1', text: '嗯嗯，我在呢~', recordedAtMs: h.clock.wallNow() },
          ],
          stepsUsed: 1,
        },
        committedAtMs: h.clock.wallNow(),
      },
      { isPlayerInteraction: false },
    );
    const afterGate = h.autonomyScheduler.helpGateOf(entityId);
    eq('group_say 不增加游戏未回应计数', afterGate.unansweredCount, beforeGate.unansweredCount);

    // 群聊回合内工具隔离：游玩中仅放行 play_leave_world，其余 play_* 工具继续隐藏；退出后 play_leave_world 也隐藏
    const groupToolsInWorld = await h.tools.listVisible({
      scope,
      loopId: 'main',
      loopKind: 'main',
      trigger: groupTrigger,
    });
    const groupToolNames = new Set(groupToolsInWorld.map((t) => t.name));
    eq('游玩中群聊回合可见 play_leave_world', groupToolNames.has('play_leave_world'), true);
    for (const hiddenTool of [
      'play_join_world',
      'play_set_goal',
      'play_update_goal',
      'play_world_notes_query',
      'play_world_board',
      'play_consult_playbook',
    ]) {
      eq(`群聊回合隐藏 ${hiddenTool}`, groupToolNames.has(hiddenTool), false);
    }

    const [leaveRes] = await h.tools.executeBatch(
      [{ callId: 'grp-leave-1', name: 'play_leave_world', arguments: { reason: 'user_asked_in_group' } }],
      (call) => ({
        entityId,
        loopId: 'main',
        loopKind: 'main',
        turnId: 'grp-turn-leave',
        trigger: groupTrigger,
        callId: call.callId,
        stamp: h.makeStamp(entityId),
        signal: new AbortController().signal,
        memory: scope.memory,
        concludeTurn: () => {},
        deferContext: () => {},
        recordExternalSpeech: () => {},
      }),
      scope.ctx,
    );
    eq('群聊回合执行 play_leave_world 无错', leaveRes.isError, false);
    assert.ok(
      String(leaveRes.content || '').includes('已离开当前游戏世界') ||
        String(leaveRes.content || '').includes('idle'),
      `群聊回合 play_leave_world 应成功离服，实际: ${String(leaveRes.content)}`,
    );

    const groupToolsAfterLeave = await h.tools.listVisible({
      scope,
      loopId: 'main',
      loopKind: 'main',
      trigger: groupTrigger,
    });
    eq(
      '离服后群聊回合隐藏 play_leave_world',
      groupToolsAfterLeave.some((t) => t.name === 'play_leave_world'),
      false,
    );
  } finally {
    await h.destroy();
  }
});

const ok = summary('MK15 play-autonomy-m1a');
process.exitCode = ok ? exitCodeForFailures() : 1;
