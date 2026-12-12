/**
 * MK23 — A2.3 目标软过期/失败熔断 与 A2.4 观测合并/陈旧跳过/短衔接唤醒/步内 delta 节流验证：
 *
 *   A2.3：
 *     1. `source: 'player'` 目标在 5 分钟时拒收 `source: 'self'` 覆写与清理；
 *     2. 16 分钟无进展超时进入软过期（`isPlayGoalStale` + `renderPlayGoalContext` 提示），
 *        修复后的 `play_update_goal` 在 `wantsClear && wantsStepOrBlocker && source === 'self'` 下
 *        允许陈旧玩家目标被自解归档并产出 `archivedStaleGoal`；
 *     3. 全步骤 `blocked` 在 15 分钟内即刻进入软过期，允许 `play_set_goal(source='self', reason=...)` 归档替换；
 *     4. 同 `(activityName, errorSignature)` 连续失败 3 次触发 `play-action-recent` 醒目熔断警告，
 *        禁止原样重试并在收到 `completed` 后自动解除。
 *
 *   A2.4：
 *     5. 5 条同 `coalesceKey` 低优观测在途排队合并，仅执行最后 1 条（其余 4 条 `skipped/coalesced`）；
 *     6. 过期 TTL（`expiresAtMs`）与陈旧 `runId` / `runSeq` / `supersedeIfActive` 静默跳过（零 LLM 调用）；
 *     7. `activeGoalBridgeDelayMs`（4s，处于 3–5s）仅在存在活跃未陈旧目标且 `isIdleActivity=true` 时触发短衔接唤醒，
 *        忙碌态/无目标/陈旧目标/超出连续桥接上限后回退 `25s`；
 *     8. 4 步多步回合步内 `[dynamic_context_delta]` 节流替换已过期旧段，保留 Step 1 首次非重叠 delta 与 Step 0 逐字节不可变。
 */

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { defineTool } from '@wisp/plugin-api';

import { check, eq, exitCodeForFailures, summary } from './lib/harness.mjs';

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
const { isPlayGoalStale } = await import(distUrl('play/goal-store.js'));
const { WorldNotesStore } = await import(distUrl('play/world-notes.js'));
const playMod = await import(distUrl('builtin-plugins/play/index.js'));
const { default: playPlugin, renderPlayGoalContext, consultPlaybookSection, searchPlaybookWiki, resolveActivePlaybook, registerPlayTools } = playMod;
const memoryPlugin = (await import(distUrl('builtin-plugins/memory/index.js'))).default;
const silencePlugin = (await import(distUrl('builtin-plugins/silence/index.js'))).default;
const uiChannelPlugin = (await import(distUrl('builtin-plugins/ui-channel/index.js'))).default;

async function runCase(label, fn) {
  try {
    await fn();
    check(label, true, 'ok');
  } catch (err) {
    check(label, false, err instanceof Error ? `${err.message}\n${err.stack}` : String(err));
  }
}

async function waitUntil(pred, timeoutMs = 5000, desc = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`Timed out after ${String(timeoutMs)}ms waiting for ${desc}`);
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
      if (sorted.length === 0) throw new Error('No active timer');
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

async function createFullHarness(options = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'wisp-mk23-'));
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
    global: { ...DEFAULT_POLICY.global, requestsPerMinute: 300, requestsPerHour: 3000, maxConcurrent: 4 },
    entityDefaults: {
      ...DEFAULT_POLICY.entityDefaults,
      requestsPerMinute: 300,
      requestsPerHour: 3000,
      maxConcurrent: 2,
    },
  };

  const registry = new GatewayRegistry();
  const stub = new StubGateway('stub', { mode: 'scripted', usageKnown: true });
  registry.register(stub);

  const bootId = `boot-${randomUUID()}`;
  const activeEntities = new Set();
  const makeStamp = (entityId) => ({
    bootId,
    entityId,
    runEpoch: 1,
    controlEpoch: 1,
    configVersion: 1,
    personaFingerprint: `sha256:${'e'.repeat(64)}`,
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
    kernel: { bootId, dataDir, gate, clock, version: '0.2.0-test' },
  });
  const tools = new ToolRegistryService(host.rootCtx);
  const prompts = new PromptRegistryService(host.rootCtx);
  registerKernelSafetyGuards(tools, {
    gate,
    isCurrentStamp: (s) => isStampCurrent(s).ok,
    isEntityActive: (eid) => activeEntities.has(eid),
  });

  let broker = null;
  let autonomyScheduler = null;
  let runnerRef = null;
  host.rootCtx.plugin(memoryPlugin);
  host.rootCtx.plugin(silencePlugin);
  host.rootCtx.plugin(uiChannelPlugin);
  const playFiber = host.rootCtx.plugin(playPlugin, {
    dataDir,
    now: () => clock.wallNow(),
    worldNotesStore,
    ...(options.goalStaleMs !== undefined ? { goalStaleMs: options.goalStaleMs } : {}),
    isMainLoopBusy: (eid) => runnerRef?.isLoopBusy(eid, 'main') ?? false,
    autonomy: options.autonomy ?? {},
    autonomyTimers: {
      setTimer: (fn, ms) => timerHarness.setTimer(fn, ms),
      clearTimer: (handle) => timerHarness.clearTimer(handle),
    },
    onBrokerReady: (b) => { broker = b; },
    onAutonomySchedulerReady: (s) => { autonomyScheduler = s; },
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
    isEntityActive: (eid) => activeEntities.has(eid),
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
    const scope = await host.entities.attachEntity({
      entityId,
      memory,
      persona: {
        files: {
          'IDENTITY.md': `我是${displayName}。`,
          'CONDUCT.md': '遇到阻塞先排查替代手段。',
          'SPEECH_STYLE.md': '简明清晰。',
          'RELATIONSHIPS.md': '用户是长期搭档。',
        },
        fingerprint: `sha256:${'e'.repeat(64)}`,
        bytes: { 'IDENTITY.md': 24, 'CONDUCT.md': 36, 'SPEECH_STYLE.md': 15, 'RELATIONSHIPS.md': 27 },
      },
      config: {
        schemaVersion: 1,
        id: entityId,
        displayName,
        createdAt: '2026-12-05T00:00:00.000Z',
        updatedAt: '2026-12-05T00:00:00.000Z',
        configVersion: 1,
        persona: { dir: 'persona', fingerprint: `sha256:${'e'.repeat(64)}` },
        model: {
          providerId: 'stub',
          modelId: 'stub-model',
          params: { temperature: 0.7, topP: 1, maxOutputTokens: 256, contextWindowTokens: 8192, timeoutMs: 10_000 },
        },
        flags: { memory: 'full', idle: false },
      },
    });
    return { entityId, scope, memory };
  }

  return {
    dataDir,
    clock,
    timerHarness,
    scheduler,
    stub,
    host,
    tools,
    prompts,
    runner,
    broker,
    autonomyScheduler,
    attachEntity,
    makeStamp,
    async destroy() {
      runner.dispose();
      stub.releaseAllBarriers();
      await host.dispose();
      for (const h of handles.values()) h.revoke();
      handles.clear();
      await memoryStore.stop();
      await ledger.close();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

function makeFakeAdapter(pluginId = 'wisp-plugin-mk23') {
  const liveBodies = new Map();
  return {
    liveBodies,
    adapter: {
      gameId: 'sim-orbit',
      pluginId,
      displayName: 'Sim Orbit',
      addressSchema: { type: 'object', properties: { host: { type: 'string' } }, required: ['host'], additionalProperties: false },
      identitySchema: { type: 'object', properties: { username: { type: 'string' } }, required: ['username'], additionalProperties: false },
      identityUsernameOnly: true,
      async join(scope) {
        const bodyId = `body-${scope.entityId}`;
        liveBodies.set(scope.entityId, bodyId);
        return { ok: true, bodyId };
      },
      async leave(scope) {
        liveBodies.delete(scope.entityId);
      },
      isBodyLive: (eid) => liveBodies.has(eid),
      onBodyLost: () => () => {},
    },
  };
}

console.log('\n=== MK23 · A2.3 目标软过期/失败熔断 & A2.4 观测合并/TTL/短衔接/步内 delta 节流 ===\n');

// ===========================================================================
// A2.3: Goal stale (5min vs 16min & all-blocked), play_update_goal self-clear, failure streaks
// ===========================================================================

await runCase('A2.3a source=player 5分钟拒 self、16分钟超时软过期与全 blocked 归档，及 play_update_goal 陈旧自清', async () => {
  const h = await createFullHarness();
  try {
    const fake = makeFakeAdapter();
    h.host.rootCtx.play.registerGame(fake.adapter);
    const { entityId, scope } = await h.attachEntity('航线测试');
    const joinRes = await h.broker.joinByAddress(entityId, {
      pluginId: fake.adapter.pluginId,
      address: { host: 'orbit.local' },
      identity: { username: 'OrbitTester' },
    });
    eq('入场成功', joinRes.ok, true);

    const execWithTrigger = (sourceKind) => (call) => ({
      entityId,
      loopId: 'main',
      loopKind: 'main',
      turnId: `t-${call.callId}`,
      trigger: {
        eventId: `evt-${call.callId}`,
        sourceKind,
        taskType: sourceKind === 'ui-user' ? 'user' : 'external',
        sourceActorId: sourceKind === 'ui-user' ? 'user-1' : null,
        content: 'test',
        allowSilence: sourceKind !== 'ui-user',
        maxStepsPerTurn: 4,
        rootId: null,
        createdAtMs: h.clock.wallNow(),
        meta: {},
      },
      callId: call.callId,
      stamp: h.makeStamp(entityId),
      signal: new AbortController().signal,
      memory: scope.memory,
      concludeTurn() {},
      deferContext() {},
      recordExternalSpeech() {},
    });

    // 1. 玩家在 t=0 设立 player 目标
    const [setP] = await h.tools.executeBatch(
      [
        {
          callId: 'set-p1',
          name: 'play_set_goal',
          arguments: {
            goalId: 'p-orbit-1',
            title: '修复北侧信标塔',
            source: 'player',
            blocker: '缺备用零件',
            steps: [
              { id: 's1', label: '定位信标塔', status: 'in_progress' },
              { id: 's2', label: '完成校准', status: 'pending' },
            ],
          },
        },
      ],
      execWithTrigger('ui-user'),
      scope.ctx,
    );
    eq('设立 player 目标成功', setP.isError, false);

    const goalProvider = h.prompts.listContextProviders('main', scope.ctx).find((p) => p.name === 'play-goal');

    // 2. 推进 5 分钟（未过 15 分钟软过期阈值）-> self 覆盖、clear 与组合 clear 均被拒
    h.clock.advance(5 * 60_000);
    const goal5m = h.host.rootCtx.play.goalOf(entityId);
    eq('5 分钟时尚未进入 stale', isPlayGoalStale(goal5m, h.clock.wallNow()), false);
    const render5m = goalProvider.render(scope);
    eq('5 分钟时 play-goal 无陈旧提示', render5m.includes('陈旧'), false);

    const [rejectSet5m, rejectClear5m, rejectCombo5m] = await h.tools.executeBatch(
      [
        { callId: 'r-set-5', name: 'play_set_goal', arguments: { title: '自作主张', source: 'self' } },
        { callId: 'r-clr-5', name: 'play_update_goal', arguments: { clear: true, source: 'self' } },
        {
          callId: 'r-cmb-5',
          name: 'play_update_goal',
          arguments: { stepId: 's1', status: 'blocked', clear: true, source: 'self', reason: '试图绕过' },
        },
      ],
      execWithTrigger('schedule'),
      scope.ctx,
    );
    assert.ok(rejectSet5m.content.includes('player-goal-active'), rejectSet5m.content);
    assert.ok(rejectClear5m.content.includes('player-goal-active'), rejectClear5m.content);
    assert.ok(rejectCombo5m.content.includes('player-goal-active'), rejectCombo5m.content);
    eq('5 分钟拒收后原 s1 状态保持 in_progress', h.host.rootCtx.play.goalOf(entityId)?.steps[0]?.status, 'in_progress');

    // 3. 再推进 11 分钟（累计 16 分钟无进展 >= 15 分钟）-> 进入软过期！
    h.clock.advance(11 * 60_000);
    const goal16m = h.host.rootCtx.play.goalOf(entityId);
    eq('16 分钟时进入软过期', isPlayGoalStale(goal16m, h.clock.wallNow()), true);

    const render16mDirect = renderPlayGoalContext(goal16m, h.clock.wallNow());
    const render16mProvider = goalProvider.render(scope);
    assert.ok(
      render16mDirect.includes('陈旧') && render16mDirect.includes('source="self"'),
      `renderPlayGoalContext 应输出陈旧归档提示：${render16mDirect}`,
    );
    assert.ok(
      render16mProvider.includes('长期无进展') && render16mProvider.includes('play_update_goal'),
      `play-goal 应使用注入时钟渲染陈旧提示：${render16mProvider}`,
    );

    // 重点验证修复后的 tools.ts:872-912：wantsClear && wantsStepOrBlocker && source === 'self' 允许陈旧玩家目标自解归档！
    const [staleComboClear] = await h.tools.executeBatch(
      [
        {
          callId: 'stale-cmb-16',
          name: 'play_update_goal',
          arguments: {
            stepId: 's1',
            status: 'blocked',
            blocker: '路径长期受阻无法抵达',
            clear: true,
            source: 'self',
            reason: '16分钟无进展自解归档',
          },
        },
      ],
      execWithTrigger('schedule'),
      scope.ctx,
    );
    eq('16 分钟后组合 update+clear(self) 成功', staleComboClear.isError, false);
    assert.ok(
      staleComboClear.content.includes('已归档') &&
        staleComboClear.content.includes('修复北侧信标塔') &&
        staleComboClear.content.includes('16分钟无进展自解归档'),
      staleComboClear.content,
    );
    eq('自解归档后当前目标已清空为 null', h.host.rootCtx.play.goalOf(entityId), null);

    // 3b. 验证带有旧 blocker 的 16 分钟陈旧目标传入 blocker: null + clear: true 不会在半途意外刷新 lastProgressAtMs
    await h.tools.executeBatch(
      [
        {
          callId: 'set-p-unblock',
          name: 'play_set_goal',
          arguments: {
            goalId: 'p-unblock',
            title: '临时清理旧阻塞目标',
            source: 'player',
            blocker: '初始阻塞',
            steps: [{ id: 's1', label: '步骤一', status: 'in_progress' }],
          },
        },
      ],
      execWithTrigger('ui-user'),
      scope.ctx,
    );
    h.clock.advance(16 * 60_000);
    const [clearNullBlocker] = await h.tools.executeBatch(
      [
        {
          callId: 'clr-null-blk',
          name: 'play_update_goal',
          arguments: { blocker: null, clear: true, source: 'self', reason: '超时释放' },
        },
      ],
      execWithTrigger('schedule'),
      scope.ctx,
    );
    eq('陈旧目标传 blocker:null + clear:true 原子清理成功', clearNullBlocker.isError, false);
    assert.ok(clearNullBlocker.content.includes('超时释放'), clearNullBlocker.content);
    eq('原子清理后 goalOf 为 null', h.host.rootCtx.play.goalOf(entityId), null);

    // 4. 全步骤 blocked（即使仅过去 1 分钟）立即进入陈旧并允许 play_set_goal(source='self') 归档替换
    await h.tools.executeBatch(
      [
        {
          callId: 'set-p2',
          name: 'play_set_goal',
          arguments: {
            goalId: 'p-blocked',
            title: '穿过东谷深渊',
            source: 'player',
            steps: [
              { id: 'b1', label: '搭建索道', status: 'in_progress' },
              { id: 'b2', label: '通过峡谷', status: 'pending' },
            ],
          },
        },
      ],
      execWithTrigger('ui-user'),
      scope.ctx,
    );
    h.clock.advance(60_000);
    await h.tools.executeBatch(
      [
        {
          callId: 'blk-all',
          name: 'play_update_goal',
          arguments: {
            stepUpdates: [
              { id: 'b1', status: 'blocked' },
              { id: 'b2', status: 'blocked' },
            ],
            blocker: '两步均缺关键条件',
          },
        },
      ],
      execWithTrigger('schedule'),
      scope.ctx,
    );
    const blockedGoal = h.host.rootCtx.play.goalOf(entityId);
    eq('全 blocked 目标在 1 分钟内即刻 stale', isPlayGoalStale(blockedGoal, h.clock.wallNow()), true);
    const renderAllBlocked = goalProvider.render(scope);
    assert.ok(renderAllBlocked.includes('所有步骤已标记为阻塞（blocked）'), renderAllBlocked);

    const [replaceBlocked] = await h.tools.executeBatch(
      [
        {
          callId: 'set-self-rep',
          name: 'play_set_goal',
          arguments: {
            goalId: 'self-alt',
            title: '先收集基础补给',
            source: 'self',
            reason: '峡谷双步骤全部阻塞，先改做补给',
            steps: [{ id: 'g1', label: '搜寻周边物资', status: 'in_progress' }],
          },
        },
      ],
      execWithTrigger('schedule'),
      scope.ctx,
    );
    eq('全 blocked 玩家目标允许 self 归档替换', replaceBlocked.isError, false);
    assert.ok(
      replaceBlocked.content.includes('已归档陈旧目标「穿过东谷深渊」') &&
        replaceBlocked.content.includes('峡谷双步骤全部阻塞，先改做补给'),
      replaceBlocked.content,
    );
    eq('新自主目标已生效', h.host.rootCtx.play.goalOf(entityId)?.goalId, 'self-alt');
  } finally {
    await h.destroy();
  }
});

await runCase('A2.3b 连续 3 次同源失败渲染熔断警告，并在成功进展后解除', async () => {
  const h = await createFullHarness();
  try {
    const fake = makeFakeAdapter('wisp-plugin-circuit');
    h.host.rootCtx.play.registerGame(fake.adapter);
    const { entityId, scope } = await h.attachEntity('熔断测试');
    const joinRes = await h.broker.joinByAddress(entityId, {
      pluginId: fake.adapter.pluginId,
      address: { host: 'circuit.local' },
      identity: { username: 'CircuitTester' },
    });
    eq('入场成功', joinRes.ok, true);

    const recentProvider = h.prompts
      .listContextProviders('main', scope.ctx)
      .find((p) => p.name === 'play-action-recent');
    assert.ok(recentProvider !== undefined, 'play-action-recent provider 应已注册');

    const dummyTrigger = {
      eventId: 'evt-circuit',
      sourceKind: 'observation',
      taskType: 'external',
      sourceActorId: null,
      content: 'check',
      allowSilence: true,
      maxStepsPerTurn: 3,
      rootId: null,
      createdAtMs: h.clock.wallNow(),
      meta: {},
    };

    // 连续 2 次同错失败 -> 未达阈值 3，不渲染熔断警告
    for (let i = 1; i <= 2; i += 1) {
      h.clock.advance(1_000);
      h.host.rootCtx.play.recordAction({
        entityId,
        pluginId: fake.adapter.pluginId,
        kind: 'acquire',
        activityName: 'harvest_crystal',
        errorSignature: 'E_TOOL_TIER_LOW',
        summary: `第 ${i} 次采集晶体失败`,
        outcome: 'failed',
      });
    }
    const textAt2 = recentProvider.render(scope, dummyTrigger);
    assert.ok(typeof textAt2 === 'string' && textAt2.includes('harvest_crystal'), textAt2);
    eq('失败 2 次不触发熔断警告', textAt2.includes('熔断'), false);

    // 第 3 次同错误签名失败 -> 立即渲染醒目熔断警告
    h.clock.advance(1_000);
    h.host.rootCtx.play.recordAction({
      entityId,
      pluginId: fake.adapter.pluginId,
      kind: 'acquire',
      activityName: 'harvest_crystal',
      errorSignature: 'E_TOOL_TIER_LOW',
      summary: '第 3 次采集晶体仍失败',
      outcome: 'failed',
    });
    const textAt3 = recentProvider.render(scope, dummyTrigger);
    assert.ok(typeof textAt3 === 'string', 'textAt3 必须非空');
    assert.ok(textAt3.includes('[连续失败熔断记录]'), `应包含熔断记录头：${textAt3}`);
    assert.ok(textAt3.includes('harvest_crystal'), `应点名 activityName：${textAt3}`);
    assert.ok(textAt3.includes('E_TOOL_TIER_LOW'), `应包含同源错误签名：${textAt3}`);
    assert.ok(textAt3.includes('3 次'), `应标明连续次数 3：${textAt3}`);
    assert.equal(textAt3.includes('禁止原样重试'), false, `熔断记录不应包含玩法说教：${textAt3}`);

    // 记录 1 次 completed -> 连续失败打断，熔断警告解除
    h.clock.advance(1_000);
    h.host.rootCtx.play.recordAction({
      entityId,
      pluginId: fake.adapter.pluginId,
      kind: 'craft',
      activityName: 'upgrade_tool',
      summary: '升级操作装置完成',
      outcome: 'completed',
    });
    const textAfterOk = recentProvider.render(scope, dummyTrigger);
    eq('成功后熔断记录解除', textAfterOk.includes('[连续失败熔断记录]'), false);
  } finally {
    await h.destroy();
  }
});

// ===========================================================================
// A2.4: coalesceKey, TTL / stale runId skip, 4s bridge vs 25s, delta throttle
// ===========================================================================

await runCase('A2.4a 5条同 coalesceKey 低优观测合并、过期 TTL 与陈旧 runId 静默跳过', async () => {
  const h = await createFullHarness({ autonomy: { enabled: false } });
  try {
    const { entityId, scope } = await h.attachEntity('调度观测');

    // 1. 5 条同 coalesceKey 低优观测在途排队合并：前 4 条 skipped，仅最后第 5 条进入 StubGateway
    const barrier = h.stub.armBarrier();
    h.stub.setScript([
      { text: '', toolCalls: [{ callId: 't0-ui', name: 'ui_say', arguments: { text: '先回复桌面' } }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 't-obs-5', name: 'stay_silent', arguments: { reason: 'latest_obs' } }], stopReason: 'tool_use' },
    ]);

    const t0Promise = scope.enqueueTrigger({
      eventId: 'evt-hold-0',
      sourceKind: 'ui-user',
      sourceActorId: 'user-1',
      content: '占用主循环中',
      createdAtMs: h.clock.wallNow(),
    });
    await waitUntil(() => h.stub.inFlightCount === 1, 5000, 't0 enter stub');

    const obsPromises = [];
    for (let i = 1; i <= 5; i += 1) {
      obsPromises.push(
        scope.enqueueTrigger({
          eventId: `evt-coal-${i}`,
          sourceKind: 'observation',
          sourceActorId: null,
          content: `低优周期环境扫描 #${i}`,
          allowSilence: true,
          createdAtMs: h.clock.wallNow() + i,
          meta: { coalesceKey: 'env:nearby_scan', priority: 'low' },
        }),
      );
    }

    barrier.release();
    const [t0Out, ...obsOuts] = await Promise.all([t0Promise, ...obsPromises]);
    eq('占槽回合 t0 正常完成', t0Out.status, 'responded');
    for (let i = 0; i < 4; i += 1) {
      eq(`第 ${i + 1} 条同 coalesceKey 观测被合并跳过`, obsOuts[i].status, 'skipped');
    }
    eq('第 5 条最新观测被保留执行（stay_silent -> silent）', obsOuts[4].status, 'silent');
    eq('5 条同键观测合计仅发起 1 次额外 LLM 请求（总共 2 次）', h.stub.requests.length, 2);
    const obsReqText = h.stub.requests[1].messages.map((m) => m.content).join('\n');
    assert.ok(obsReqText.includes('低优周期环境扫描 #5'), obsReqText);
    eq('已合并的旧观测 #1 未送入 LLM', obsReqText.includes('低优周期环境扫描 #1'), false);

    // 2. 过期 TTL（expiresAtMs <= now）与陈旧 runId 静默跳过（零 LLM 调用）
    const reqCountBeforeSkip = h.stub.requests.length;
    const expiredOut = await scope.enqueueTrigger({
      eventId: 'evt-expired-ttl',
      sourceKind: 'observation',
      content: '这条观测已经过期',
      allowSilence: true,
      meta: { expiresAtMs: h.clock.wallNow() - 10 },
    });
    eq('过期 TTL 观测静默跳过', expiredOut.status, 'skipped');
    eq('过期 TTL 消耗 0 次 LLM 请求', h.stub.requests.length, reqCountBeforeSkip);

    // 建立 run-2 (runSeq=2) 为最新，随后投递 run-1 (runSeq=1) 与 supersedeIfActive 观察
    h.stub.setScript([{ text: '', toolCalls: [{ callId: 'run2-ok', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' }]);
    const run2Out = await scope.enqueueTrigger({
      eventId: 'evt-run-2',
      sourceKind: 'observation',
      content: '当前动作 run-2 进行中',
      allowSilence: true,
      meta: { actionSlot: 'nav', runId: 'run-2', runSeq: 2, latestRunId: 'run-2', latestRunSeq: 2, runStatus: 'started' },
    });
    eq('最新 run-2 正常执行', run2Out.status, 'silent');
    const reqCountAfterRun2 = h.stub.requests.length;

    const staleRunOut = await scope.enqueueTrigger({
      eventId: 'evt-run-1-stale',
      sourceKind: 'observation',
      content: '迟到的旧动作 run-1 报告',
      allowSilence: true,
      meta: { actionSlot: 'nav', runId: 'run-1', runSeq: 1 },
    });
    eq('陈旧 runId/runSeq 静默跳过', staleRunOut.status, 'skipped');
    eq('陈旧 runId 消耗 0 次 LLM 请求', h.stub.requests.length, reqCountAfterRun2);

    const supersededByActiveOut = await scope.enqueueTrigger({
      eventId: 'evt-sup-active',
      sourceKind: 'observation',
      content: '无匹配 runId 且有活跃动作时应被压制',
      allowSilence: true,
      meta: { actionSlot: 'nav', supersedeIfActive: true },
    });
    eq('supersedeIfActive 在活跃 run-2 下静默跳过', supersededByActiveOut.status, 'skipped');
    eq('supersedeIfActive 消耗 0 次 LLM 请求', h.stub.requests.length, reqCountAfterRun2);
  } finally {
    await h.destroy();
  }
});

await runCase('A2.4b activeGoalBridgeDelayMs 4s 短衔接唤醒 vs 平稳期 25s 及忙碌/陈旧回退', async () => {
  const h = await createFullHarness({
    autonomy: {
      activeIntervalMs: 25_000,
      calmIntervalMs: 45_000,
      activeGoalBridgeDelayMs: 4_000,
      maxConsecutiveGoalBridges: 2,
      calmThresholdTicks: 3,
    },
  });
  try {
    const fake = makeFakeAdapter('wisp-plugin-bridge');
    h.host.rootCtx.play.registerGame(fake.adapter);
    const { entityId, scope } = await h.attachEntity('短衔接测试');
    const joinRes = await h.broker.joinByAddress(entityId, {
      pluginId: fake.adapter.pluginId,
      address: { host: 'bridge.local' },
      identity: { username: 'BridgeTester' },
    });
    eq('入场成功', joinRes.ok, true);

    // 刚入场无目标时初始定时器应为 activeIntervalMs = 25_000
    eq('无目标入场初期定时器为 25000ms', h.timerHarness.activeList()[0]?.delayMs, 25_000);

    // 设立活跃未完成目标（当前未报活动态，isIdleActivity === true）
    h.host.rootCtx.play.setGoal({
      entityId,
      pluginId: fake.adapter.pluginId,
      goalId: 'g-bridge',
      title: '分步完成据点巡检',
      source: 'self',
      steps: [
        { id: 's1', label: '第一步', status: 'in_progress' },
        { id: 's2', label: '第二步', status: 'pending' },
      ],
    });

    // 非玩家 observation 回合提交且处于 idle -> 触发 4s 短衔接唤醒 (<= 2 次上限)
    h.stub.setScript([{ text: '', toolCalls: [{ callId: 'b-obs-1', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' }]);
    await scope.enqueueTrigger({ sourceKind: 'observation', content: '步骤1完成通知', allowSilence: true });
    eq('有活跃未陈旧目标且 idle 时第 1 次短衔接延迟为 4000ms', h.timerHarness.activeList()[0]?.delayMs, 4_000);

    // 触发第 1 次 4s 唤醒后，仍允许第 2 次 4s 衔接
    h.stub.setScript([{ text: '', toolCalls: [{ callId: 'b-tick-1', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' }]);
    await h.timerHarness.fireNext();
    await waitUntil(() => h.timerHarness.activeList().length === 1, 5000, 're-arm bridge 2');
    eq('第 2 次短衔接延迟仍为 4000ms', h.timerHarness.activeList()[0]?.delayMs, 4_000);

    // 第 2 次 4s 唤醒后再提交 -> 连续桥接达上限 2，回退为 25000ms
    h.stub.setScript([{ text: '', toolCalls: [{ callId: 'b-tick-2', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' }]);
    await h.timerHarness.fireNext();
    await waitUntil(() => h.timerHarness.activeList().length === 1, 5000, 're-arm after cap');
    eq('连续短衔接达上限后回退为 25000ms', h.timerHarness.activeList()[0]?.delayMs, 25_000);

    // 玩家交互重置 consecutiveGoalBridges，随后先测试活动态非 idle (running) -> 不触发短衔接，保持 25000ms
    h.stub.setScript([{ text: '', toolCalls: [{ callId: 'ui-rst', name: 'ui_say', arguments: { text: '收到' } }], stopReason: 'tool_use' }]);
    await scope.enqueueTrigger({ sourceKind: 'ui-user', content: '继续吧' });
    eq('玩家回合本身重排为 25000ms', h.timerHarness.activeList()[0]?.delayMs, 25_000);

    h.host.rootCtx.play.reportState({
      entityId,
      pluginId: fake.adapter.pluginId,
      bodyId: joinRes.bodyId,
      activity: { name: 'survey', state: 'running' },
      slots: [],
    });
    h.stub.setScript([{ text: '', toolCalls: [{ callId: 'b-busy', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' }]);
    await scope.enqueueTrigger({ sourceKind: 'observation', content: '执行中脉冲', allowSilence: true });
    eq('忙碌活动态（非 idle）不触发短衔接，保持 25000ms', h.timerHarness.activeList()[0]?.delayMs, 25_000);

    // 切回 idle 态（activity.state === 'idle'）-> 立即恢复 4000ms 短衔接
    h.host.rootCtx.play.reportState({
      entityId,
      pluginId: fake.adapter.pluginId,
      bodyId: joinRes.bodyId,
      activity: { name: 'standby', state: 'idle' },
      slots: [],
    });
    h.stub.setScript([{ text: '', toolCalls: [{ callId: 'b-idle', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' }]);
    await scope.enqueueTrigger({ sourceKind: 'observation', content: '任务已恢复空闲', allowSilence: true });
    eq('activity.state=idle 恢复 4000ms 短衔接', h.timerHarness.activeList()[0]?.delayMs, 4_000);

    // 目标超过 15 分钟进入陈旧后 -> 不再短衔接，回退 25000ms
    h.clock.advance(16 * 60_000);
    h.stub.setScript([{ text: '', toolCalls: [{ callId: 'b-stale', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' }]);
    await scope.enqueueTrigger({ sourceKind: 'observation', content: '陈旧目标下脉冲', allowSilence: true });
    eq('目标进入陈旧后回退为 25000ms', h.timerHarness.activeList()[0]?.delayMs, 25_000);
  } finally {
    await h.destroy();
  }
});

await runCase('A2.4c 多步回合 step>=2 步内 [dynamic_context_delta] 节流且不破坏 Step 1 首次 delta 与 Step 0 不可变', async () => {
  const h = await createFullHarness({ autonomy: { enabled: false } });
  try {
    const { scope } = await h.attachEntity('节流测试');

    let meterStep = 0;
    let companionVersion = 0;
    scope.ctx.prompts.context({
      name: 'dyn-meter',
      order: 60,
      loops: ['main'],
      render: () => `meter-val=v${String(meterStep)}`,
    });
    scope.ctx.prompts.context({
      name: 'dyn-companion',
      order: 61,
      loops: ['main'],
      render: () => `companion-val=c${String(companionVersion)}`,
    });
    scope.ctx.tools.register(
      defineTool({
        name: 'step_advance_probe',
        description: '推进动态上下文状态并进入下一步。',
        mode: 'read',
        loops: ['main'],
        parameters: {
          type: 'object',
          properties: { nextMeter: { type: 'integer' }, nextCompanion: { type: 'integer' } },
          required: ['nextMeter'],
          additionalProperties: false,
        },
        execute(args) {
          meterStep = args.nextMeter;
          if (args.nextCompanion !== undefined) {
            companionVersion = args.nextCompanion;
          }
          return { meterStep, companionVersion };
        },
      }),
    );

    const reqBefore = h.stub.requests.length;
    h.stub.setScript([
      {
        text: '',
        toolCalls: [{ callId: 'st-0', name: 'step_advance_probe', arguments: { nextMeter: 1, nextCompanion: 1 } }],
        stopReason: 'tool_use',
      },
      {
        text: '',
        toolCalls: [{ callId: 'st-1', name: 'step_advance_probe', arguments: { nextMeter: 2 } }],
        stopReason: 'tool_use',
      },
      {
        text: '',
        toolCalls: [{ callId: 'st-2', name: 'step_advance_probe', arguments: { nextMeter: 3 } }],
        stopReason: 'tool_use',
      },
      {
        text: '',
        toolCalls: [{ callId: 'st-3-ui', name: 'ui_say', arguments: { text: '四步检测全部完成。' } }],
        stopReason: 'tool_use',
      },
    ]);

    const outcome = await scope.enqueueTrigger({
      sourceKind: 'ui-user',
      sourceActorId: 'user-1',
      content: '连续四步测试增量节流',
      maxStepsPerTurn: 6,
      createdAtMs: h.clock.wallNow(),
    });
    eq('四步回合正常结束', outcome.stepsUsed, 4);

    const reqs = h.stub.requests.slice(reqBefore);
    eq('共产生 4 次 LLM 请求', reqs.length, 4);
    const [r0, r1, r2, r3] = reqs;

    // Step 0 不可变校验
    const sys0 = JSON.stringify(r0.messages[0]);
    for (let s = 1; s < 4; s += 1) {
      eq(`Step ${s} messages[0] 与 Step 0 逐字节一致`, JSON.stringify(reqs[s].messages[0]), sys0);
    }
    const r0Joined = r0.messages.map((m) => m.content).join('\n');
    assert.ok(r0Joined.includes('meter-val=v0') && r0Joined.includes('companion-val=c0'), 'Step 0 包含初始上下文');
    eq('Step 0 零 [dynamic_context_delta]', r0Joined.includes('[dynamic_context_delta]'), false);

    // Step 1 首次 delta 同时包含 dyn-meter(v1) 与 dyn-companion(c1)
    const r1Deltas = r1.messages.filter((m) => typeof m.content === 'string' && m.content.includes('[dynamic_context_delta]'));
    eq('Step 1 恰好产生 1 条首次 delta', r1Deltas.length, 1);
    assert.ok(
      r1Deltas[0].content.includes('meter-val=v1') && r1Deltas[0].content.includes('companion-val=c1'),
      `Step 1 首次 delta 应含 v1 与 c1：${r1Deltas[0].content}`,
    );

    // Step 2：dyn-meter 升至 v2（取代 Step 1 中的 v1），但 Step 1 中的 companion-val=c1 必须保留
    const r2Deltas = r2.messages.filter((m) => typeof m.content === 'string' && m.content.includes('[dynamic_context_delta]'));
    const r2DeltaText = r2Deltas.map((m) => m.content).join('\n');
    eq('Step 2 已节流移除过时的 meter-val=v1', r2DeltaText.includes('meter-val=v1'), false);
    assert.ok(r2DeltaText.includes('meter-val=v2'), 'Step 2 包含最新 meter-val=v2');
    assert.ok(r2DeltaText.includes('companion-val=c1'), 'Step 2 保留未重叠的 Step 1 companion-val=c1');

    // Step 3：dyn-meter 升至 v3（取代 Step 2 中的 v2），Step 1 的 companion-val=c1 仍完好，且历史里无 v1/v2 冗余块
    const r3Deltas = r3.messages.filter((m) => typeof m.content === 'string' && m.content.includes('[dynamic_context_delta]'));
    const r3DeltaText = r3Deltas.map((m) => m.content).join('\n');
    eq('Step 3 已节流移除过时的 meter-val=v1', r3DeltaText.includes('meter-val=v1'), false);
    eq('Step 3 已节流移除过时的 meter-val=v2', r3DeltaText.includes('meter-val=v2'), false);
    assert.ok(r3DeltaText.includes('meter-val=v3'), 'Step 3 包含最新 meter-val=v3');
    assert.ok(r3DeltaText.includes('companion-val=c1'), 'Step 3 仍保留 Step 1 的 companion-val=c1');
    eq('Step 3 节流后 [dynamic_context_delta] 消息数不膨胀（仍为 2 条）', r3Deltas.length, 2);

    // 校验 Step 0 原始动态块在 r3 中完全不可变（仍保持初始 v0/c0 位于原 index）
    const r0DynIdx = r0.messages.findIndex((m) => typeof m.content === 'string' && m.content.includes('[dynamic_context]\n'));
    assert.ok(r0DynIdx > 0, 'Step 0 应存在 [dynamic_context]');
    eq('Step 3 仍逐字节保留 Step 0 不可变 [dynamic_context] 前缀', JSON.stringify(r3.messages[r0DynIdx]), JSON.stringify(r0.messages[r0DynIdx]));
  } finally {
    await h.destroy();
  }
});

await runCase('A2.3c 自定义 goalStaleMs、blocked 子目标不得抹除新鲜 player 父目标及 clearGoal 未传 bodyId 校验', async () => {
  const customStaleMs = 60_000;
  const h = await createFullHarness({ goalStaleMs: customStaleMs, autonomy: { enabled: false } });
  try {
    const fake = makeFakeAdapter('wisp-plugin-custom-stale');
    fake.adapter.playbook = {
      async getIndex() {
        return {
          guardrails: ['测试守则'],
          topics: [{ sectionId: 'sec1', title: '章节一', summary: '测试手册' }],
        };
      },
      async getSection(_eid, sectionId) {
        return { sectionId, title: '章节一', content: '标准章节内容', relatedSections: [] };
      },
    };
    h.host.rootCtx.play.registerGame(fake.adapter);
    const { entityId, scope } = await h.attachEntity('目标守卫');
    await h.broker.joinByAddress(entityId, {
      pluginId: fake.adapter.pluginId,
      address: { host: 'stale.local' },
      identity: { username: 'GuardUser' },
    });

    // 设立活跃 player 父目标，压入 self 子目标并把 self 子目标全部标 blocked
    h.host.rootCtx.play.setGoal({
      entityId,
      pluginId: fake.adapter.pluginId,
      goalId: 'p-root',
      title: '完成东区据点侦察',
      source: 'player',
      steps: [{ id: 'p1', label: '抵达东区高地', status: 'in_progress' }],
    });
    h.host.rootCtx.play.setGoal({
      entityId,
      pluginId: fake.adapter.pluginId,
      goalId: 's-child',
      title: '先补充火把材料',
      source: 'self',
      pushAsSubgoal: true,
      steps: [{ id: 'c1', label: '采木碳', status: 'pending' }],
    });
    h.host.rootCtx.play.updateGoalStep({
      entityId,
      pluginId: fake.adapter.pluginId,
      goalId: 's-child',
      stepId: 'c1',
      status: 'blocked',
      blocker: '缺矿稿',
    });

    // self 子目标 blocked 时，整栈覆盖与 !popSubgoal 清理仍必须被新鲜 player 父目标拦截
    eq(
      'blocked self 子目标不允许 non-push setGoal(self) 抹除新鲜 player 父目标',
      h.host.rootCtx.play.setGoal({
        entityId,
        pluginId: fake.adapter.pluginId,
        goalId: 'evil-replace',
        title: '另起炉灶',
        source: 'self',
      }).reason,
      'player-goal-active',
    );
    eq(
      'blocked self 子目标不允许 !popSubgoal clearGoal(self) 抹除新鲜 player 父目标',
      h.host.rootCtx.play.clearGoal({
        entityId,
        pluginId: fake.adapter.pluginId,
        source: 'self',
        popSubgoal: false,
      }).reason,
      'player-goal-active',
    );

    // 但 popSubgoal=true 仍可弹出 blocked self 子目标并恢复新鲜 player 父目标
    const popRes = h.host.rootCtx.play.clearGoal({
      entityId,
      pluginId: fake.adapter.pluginId,
      source: 'self',
      popSubgoal: true,
      reason: '子目标缺条件先退回',
    });
    eq('blocked self 子目标允许 popSubgoal=true 弹回 player 父目标', popRes.ok, true);
    eq('弹栈恢复后当前目标为 player 父目标', popRes.ok ? popRes.restoredGoal?.goalId : null, 'p-root');

    // 验证自定义 1 分钟阈值（goalStaleMs=60_000）生效
    h.clock.advance(61_000);
    const goalProvider = h.prompts.listContextProviders('main', scope.ctx).find((p) => p.name === 'play-goal');
    const renderedCustom = goalProvider.render(scope);
    assert.ok(renderedCustom.includes('超过 1 分钟'), `应渲染自定义 1 分钟阈值，实际：\n${renderedCustom}`);
    const clearCustomStale = h.host.rootCtx.play.clearGoal({
      entityId,
      pluginId: fake.adapter.pluginId,
      source: 'self',
      reason: '自定义 1 分钟无进展归档',
    });
    eq('到达自定义 goalStaleMs 后允许 self 归档清理', clearCustomStale.ok, true);

    // nested player subgoal blocked/stale over fresh player parent: play-goal guides popSubgoal=true,
    // non-popSubgoal play_update_goal(clear=true, source="self") rejects WITHOUT half-writing step/blocker!
    h.host.rootCtx.play.setGoal({
      entityId,
      pluginId: fake.adapter.pluginId,
      goalId: 'p-root',
      title: '完成东区据点侦察',
      source: 'player',
      steps: [{ id: 'p1', label: '抵达东区高地', status: 'in_progress' }],
    });
    h.host.rootCtx.play.setGoal({
      entityId,
      pluginId: fake.adapter.pluginId,
      goalId: 'p-sub',
      title: '先处理东区分支',
      source: 'player',
      pushAsSubgoal: true,
      blocker: 'initial-blocker',
      steps: [{ id: 'pc1', label: '清理路障', status: 'blocked' }],
    });
    const goalProviderSub = h.prompts.listContextProviders('main', scope.ctx).find((p) => p.name === 'play-goal');
    const renderedSub = goalProviderSub.render(scope);
    assert.ok(
      renderedSub.includes('popSubgoal=true'),
      `新鲜 player 父目标上存在陈旧 player 子目标时应提示 popSubgoal=true，实际：\n${renderedSub}`,
    );
    const makeToolExecCtx = (sourceKind) => (call) => ({
      entityId,
      loopId: 'main',
      loopKind: 'main',
      turnId: `t-${call.callId}`,
      trigger: {
        eventId: `evt-${call.callId}`,
        sourceKind,
        taskType: sourceKind === 'ui-user' ? 'user' : 'external',
        sourceActorId: sourceKind === 'ui-user' ? 'user-1' : 'Alex',
        content: 'subgoal & playbook verify',
        allowSilence: true,
        maxStepsPerTurn: 4,
        rootId: null,
        createdAtMs: h.clock.wallNow(),
        meta: {},
      },
      callId: call.callId,
      stamp: h.makeStamp(entityId),
      signal: new AbortController().signal,
      memory: scope.memory,
      concludeTurn() {},
      deferContext() {},
      recordExternalSpeech() {},
    });
    const [bypassBatchRes] = await h.tools.executeBatch(
      [
        {
          callId: 'sub-bypass',
          name: 'play_update_goal',
          arguments: {
            stepId: 'pc1',
            status: 'blocked',
            blocker: 'halfway-mutated-blocker',
            clear: true,
            source: 'self',
            reason: 'bypass-parent',
          },
        },
      ],
      makeToolExecCtx('observation'),
      scope.ctx,
    );
    eq('陈旧 player 子目标压在新鲜 player 父目标上时，!popSubgoal 被拒收', bypassBatchRes.content.includes('player-goal-active'), true);
    eq(
      '被拒收的 play_update_goal 不得留下半途修改的 blocker',
      h.host.rootCtx.play.goalOf(entityId)?.blocker,
      'initial-blocker',
    );
    const [popBatchRes] = await h.tools.executeBatch(
      [
        {
          callId: 'sub-pop',
          name: 'play_update_goal',
          arguments: {
            clear: true,
            popSubgoal: true,
            source: 'self',
            reason: '先退回上层玩家目标',
          },
        },
      ],
      makeToolExecCtx('observation'),
      scope.ctx,
    );
    eq('popSubgoal=true 工具执行不报错', popBatchRes.isError, false);
    eq('弹栈后回到 player 父目标', h.host.rootCtx.play.goalOf(entityId)?.goalId, 'p-root');

    // 验证 verifyStateBinding 失效（isBodyLive=false）时 play_consult_playbook 与底层 playbook 函数均拒收
    fake.liveBodies.delete(entityId);
    const visibleAfterStaleBody = await h.tools.listVisible({
      scope,
      loopId: 'main',
      loopKind: 'main',
      trigger: {
        eventId: 'ev-vis-stale',
        sourceKind: 'external',
        sourceActorId: 'Alex',
        content: 'check vis',
        taskType: 'external',
        allowSilence: true,
        createdAtMs: h.clock.wallNow(),
        maxStepsPerTurn: 4,
        meta: {},
      },
    });
    eq(
      'body 失活时 play_consult_playbook 不再暴露',
      visibleAfterStaleBody.some((t) => t.name === 'play_consult_playbook'),
      false,
    );
    const [staleConsultBatchRes] = await h.tools.executeBatch(
      [
        {
          callId: 'stale-consult',
          name: 'play_consult_playbook',
          arguments: { sectionId: 'sec1' },
        },
      ],
      makeToolExecCtx('external'),
      scope.ctx,
    );
    eq('body 失活时 executeBatch 阻止 play_consult_playbook', staleConsultBatchRes.isError, true);

    const staleRegistryStub = {
      getAdapter: () => fake.adapter,
      verifyStateBinding: () => ({ ok: false, reason: 'body-not-live' }),
    };
    eq('verifyStateBinding 失效时 resolveActivePlaybook 返回 null', resolveActivePlaybook(h.broker, staleRegistryStub, entityId), null);
    eq(
      'verifyStateBinding 失效时 consultPlaybookSection 返回 not-in-world',
      (await consultPlaybookSection({ broker: h.broker, registry: staleRegistryStub, entityId, sectionId: 'sec1' })).reason,
      'not-in-world',
    );
    eq(
      'verifyStateBinding 失效时 searchPlaybookWiki 返回 not-in-world',
      (await searchPlaybookWiki({ broker: h.broker, registry: staleRegistryStub, entityId, query: 'sec1' })).reason,
      'not-in-world',
    );
    const capturedPlayTools = [];
    const disposeStubTools = registerPlayTools(
      { tools: { register: (def) => { capturedPlayTools.push(def); return () => {}; }, restrict: () => () => {} } },
      h.broker,
      { registry: staleRegistryStub },
    );
    const directConsultTool = capturedPlayTools.find((t) => t.name === 'play_consult_playbook');
    const directConsultOut = await directConsultTool.execute({ sectionId: 'sec1' }, makeToolExecCtx('external')({ callId: 'direct-consult' }));
    eq('body 失活时 play_consult_playbook.execute 直接调用返回 not-in-world', directConsultOut.reason, 'not-in-world');
    disposeStubTools();
    fake.liveBodies.set(entityId, `body-${entityId}`);

    // 验证离场解绑后省略 bodyId 调 clearGoal 抛出 GOAL_BODY_UNKNOWN
    await h.broker.performLeave(entityId, { reason: 'verify-unbind' });
    assert.throws(
      () => h.host.rootCtx.play.clearGoal({ entityId, pluginId: fake.adapter.pluginId, source: 'player' }),
      (err) => err?.code === 'GOAL_BODY_UNKNOWN',
    );
  } finally {
    await h.destroy();
  }
});

await runCase('A2.4c 高优/不可合并观测防降级、runId 边界与外部取消结算 halted', async () => {
  const h = await createFullHarness({ autonomy: { enabled: false } });
  try {
    const { entityId, scope } = await h.attachEntity('高优队列守卫');

    // 1. 高优（critical）与 coalescible:false 观测不会被同 key 低优覆盖
    const barrier = h.stub.armBarrier();
    h.stub.setScript([
      { text: '', toolCalls: [{ callId: 'h0', name: 'ui_say', arguments: { text: '占用主循环' } }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 'h-crit', name: 'stay_silent', arguments: { reason: 'crit' } }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 'h-nc', name: 'stay_silent', arguments: { reason: 'no-coalesce' } }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 'h-low', name: 'stay_silent', arguments: { reason: 'low' } }], stopReason: 'tool_use' },
    ]);
    const pHold = scope.enqueueTrigger({ eventId: 'e-h0', sourceKind: 'ui-user', sourceActorId: 'u', content: 'hold', createdAtMs: h.clock.wallNow() });
    await waitUntil(() => h.stub.inFlightCount === 1, 5000, 'hold turn inflight');

    const pCrit = scope.enqueueTrigger({
      eventId: 'e-crit',
      sourceKind: 'observation',
      content: 'CRIT_DANGER_ALERT',
      allowSilence: true,
      createdAtMs: h.clock.wallNow() + 1,
      meta: { coalesceKey: 'env:alert', priority: 'critical' },
    });
    const pNoCoal = scope.enqueueTrigger({
      eventId: 'e-nocoal',
      sourceKind: 'observation',
      content: 'NO_COALESCE_EVENT',
      allowSilence: true,
      createdAtMs: h.clock.wallNow() + 2,
      meta: { coalesceKey: 'env:alert', coalescible: false },
    });
    const pLowAfterCrit = scope.enqueueTrigger({
      eventId: 'e-low-after',
      sourceKind: 'observation',
      content: 'LOW_ROUTINE_NOISE',
      allowSilence: true,
      createdAtMs: h.clock.wallNow() + 3,
      meta: { coalesceKey: 'env:alert', priority: 'low' },
    });
    barrier.release();
    const [oHold, oCrit, oNoCoal, oLowAfterCrit] = await Promise.all([pHold, pCrit, pNoCoal, pLowAfterCrit]);
    eq('占槽回合成功', oHold.status, 'responded');
    eq('先入队高优观测必须保留执行而非被低优覆盖', oCrit.status, 'silent');
    eq('coalescible:false 观测不会被合并跳过', oNoCoal.status, 'silent');
    eq('低优观测仍独立执行不吞掉高优', oLowAfterCrit.status, 'silent');
    assert.ok(h.stub.requests[1].messages.map((m) => m.content).join('\n').includes('CRIT_DANGER_ALERT'), '高优应先送入 LLM');
    assert.ok(h.stub.requests[2].messages.map((m) => m.content).join('\n').includes('NO_COALESCE_EVENT'), 'coalescible:false 必须送入 LLM');

    // 1b. enqueueTurnWaitSlot 失败（schedule 触发无 waiting 槽）不误删 fifoQueue；scheduler.cancel 取消 waitingExternal 结算为 halted
    const barCancel = h.stub.armBarrier();
    h.stub.setScript([{ text: '', toolCalls: [{ callId: 'c0', name: 'ui_say', arguments: { text: '准备取消验证' } }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 'c-fifo', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' },
    ]);
    const pHoldC = scope.enqueueTrigger({ eventId: 'e-c0', sourceKind: 'ui-user', sourceActorId: 'u', content: 'hold-cancel', createdAtMs: h.clock.wallNow() + 10 });
    await waitUntil(() => h.stub.inFlightCount === 1, 5000, 'hold-cancel inflight');
    const pFifo = scope.enqueueTrigger({
      eventId: 'e-fifo-keep',
      sourceKind: 'observation',
      content: 'FIFO_PRESERVED_ON_WAITSLOT_FAIL',
      allowSilence: true,
      createdAtMs: h.clock.wallNow() + 11,
      meta: { coalesceKey: 'sched:check', priority: 'low' },
    });
    const queuedWaitRes = await h.runner.executeTurnDetailed(
      scope,
      scope.loops.main.spec,
      scope.loops.main.ctx,
      {
        eventId: 'e-wait-slot',
        sourceKind: 'observation',
        content: 'WAIT_TO_CANCEL',
        allowSilence: true,
        createdAtMs: h.clock.wallNow() + 12,
        meta: { coalesceKey: 'wait:cancel' },
      },
      { returnOnQueued: true },
    );
    eq('returnOnQueued 进入 waitingExternal 排队', queuedWaitRes.state, 'queued');
    const pWaitingBlocked = scope.enqueueTrigger({
      eventId: 'e-wait-blocked',
      sourceKind: 'observation',
      content: 'WAIT_TO_CANCEL_MERGED',
      allowSilence: true,
      createdAtMs: h.clock.wallNow() + 13,
      meta: { coalesceKey: 'wait:cancel' },
    });
    const schedFailOut = await h.runner.executeTurnDetailed(
      scope,
      scope.loops.main.spec,
      scope.loops.main.ctx,
      {
        eventId: 'e-sched-reject',
        sourceKind: 'observation',
        content: 'SHOULD_NOT_DROP_FIFO',
        allowSilence: true,
        createdAtMs: h.clock.wallNow() + 14,
        meta: { coalesceKey: 'sched:check' },
      },
      { returnOnQueued: true, taskTypeOverride: 'schedule' },
    );
    eq('schedule 等待槽被调度器拒绝返回 failed/QUOTA_EXHAUSTED', schedFailOut.resultCode, 'QUOTA_EXHAUSTED');
    h.scheduler.cancel(queuedWaitRes.requestId, 'test-cancel-wait');
    barCancel.release();
    const [oHoldC, oFifoKeep, oWaitHalted] = await Promise.all([pHoldC, pFifo, pWaitingBlocked]);
    eq('hold-cancel 正常完成', oHoldC.status, 'responded');
    eq('enqueueTurnWaitSlot 失败后既有的 fifoQueue 观测必须继续执行而不双丢', oFifoKeep.status, 'silent');
    eq('外部 scheduler.cancel 等待槽应结算为 halted 而非 coalesced/skipped', oWaitHalted.status, 'halted');

    // 2. #observeRunMetadata：explicitLatest 带 trigger.createdAtMs 不会误杀更早 runStartedAtMs，且无 runSeq 新 runId 与迟到 activeRunId:null 不误伤
    const baseMs = h.clock.wallNow() + 5_000;
    h.stub.setScript([
      { text: '', toolCalls: [{ callId: 'r-init', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 'r-5-a', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 'r-6-noseq', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 'r-late-null', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 'r-sup-after', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' },
    ]);
    await scope.enqueueTrigger({
      eventId: 'evt-r-init',
      sourceKind: 'observation',
      content: 'run-2 seq=2',
      allowSilence: true,
      createdAtMs: baseMs + 100,
      meta: { actionSlot: 'nav', runId: 'run-2', runSeq: 2, latestRunId: 'run-5', runStartedAtMs: baseMs + 50 },
    });
    const outR5 = await scope.enqueueTrigger({
      eventId: 'evt-r-5',
      sourceKind: 'observation',
      content: 'run-5 start',
      allowSilence: true,
      createdAtMs: baseMs + 120,
      meta: { actionSlot: 'nav', runId: 'run-5', runStartedAtMs: baseMs + 80, runStatus: 'started' },
    });
    eq('explicitLatest 后的同 runId 早 startedAtMs 不应自我误杀', outR5.status, 'silent');

    const outR6NoSeq = await scope.enqueueTrigger({
      eventId: 'evt-r-6',
      sourceKind: 'observation',
      content: 'run-6 without seq',
      allowSilence: true,
      createdAtMs: baseMs + 200,
      meta: { actionSlot: 'nav', runId: 'run-6', runStartedAtMs: baseMs + 200, runStatus: 'started' },
    });
    eq('曾经用过 runSeq 后，无 runSeq 的新 runId 应被放行', outR6NoSeq.status, 'silent');

    // 迟到的旧运行 activeRunId: null 不应清掉 run-6 的活跃轨道
    const outLateNull = await scope.enqueueTrigger({
      eventId: 'evt-late-null',
      sourceKind: 'observation',
      content: 'late finished report',
      allowSilence: true,
      createdAtMs: baseMs + 210,
      meta: { actionSlot: 'nav', runId: 'run-2', activeRunId: null, runStatus: 'completed', runStartedAtMs: baseMs + 50 },
    });
    eq('迟到的旧 runId 结束报告应跳过且不破坏新活跃轨', outLateNull.status, 'skipped');

    const outSupAfterLate = await scope.enqueueTrigger({
      eventId: 'evt-sup-still-active',
      sourceKind: 'observation',
      content: 'should still be suppressed by run-6',
      allowSilence: true,
      createdAtMs: baseMs + 220,
      meta: { actionSlot: 'nav', supersedeIfActive: true },
    });
    eq('迟到 activeRunId:null 未清空 run-6，supersedeIfActive 仍生效', outSupAfterLate.status, 'skipped');

    // abortEntity 与 abortAll 清理 #runTracks（仅验证可干净重入不再受旧轨阻塞）
    h.runner.abortEntity(entityId);
    const outAfterAbort = await scope.enqueueTrigger({
      eventId: 'evt-after-abort',
      sourceKind: 'observation',
      content: 'clean after abortEntity',
      allowSilence: true,
      createdAtMs: baseMs + 300,
      meta: { actionSlot: 'nav', supersedeIfActive: true },
    });
    eq('abortEntity 清理 #runTracks 后 supersedeIfActive 不再受旧轨压制', outAfterAbort.status, 'silent');

    // 重新建立活跃运行轨，再验证 abortAll() 清理全部 #runTracks
    h.stub.setScript([
      { text: '', toolCalls: [{ callId: 'pre-all', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 'after-all', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' },
    ]);
    await scope.enqueueTrigger({
      eventId: 'evt-before-abort-all',
      sourceKind: 'observation',
      content: 'mark active before abortAll',
      allowSilence: true,
      createdAtMs: baseMs + 330,
      meta: { actionSlot: 'nav', runId: 'run-pre-halt', runStatus: 'started' },
    });
    h.runner.abortAll(new Error('test-halt-all'));
    const outAfterAbortAll = await scope.enqueueTrigger({
      eventId: 'evt-after-abort-all',
      sourceKind: 'observation',
      content: 'clean after abortAll',
      allowSilence: true,
      createdAtMs: baseMs + 350,
      meta: { actionSlot: 'nav', supersedeIfActive: true },
    });
    eq('abortAll 清理 #runTracks 后 supersedeIfActive 不再受旧轨压制', outAfterAbortAll.status, 'silent');

    // returnOnQueued: true 低优观测不得挤掉已排队的 highPriority / coalescible:false waitingExternal
    const barRet = h.stub.armBarrier();
    h.stub.setScript([
      { text: '', toolCalls: [{ callId: 'rq-0', name: 'ui_say', arguments: { text: '占槽returnOnQueued' } }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 'rq-hi', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' },
    ]);
    const pRqHold = scope.enqueueTrigger({ eventId: 'e-rq-hold', sourceKind: 'ui-user', sourceActorId: 'u', content: 'rq-hold', createdAtMs: baseMs + 400 });
    await waitUntil(() => h.stub.inFlightCount === 1, 5000, 'rq-hold inflight');
    const rqHighQueued = await h.runner.executeTurnDetailed(
      scope,
      scope.loops.main.spec,
      scope.loops.main.ctx,
      {
        eventId: 'e-rq-hi',
        sourceKind: 'observation',
        content: 'HIGH_WAIT_KEEP',
        allowSilence: true,
        createdAtMs: baseMs + 401,
        meta: { coalesceKey: 'rq:hp', priority: 'critical' },
      },
      { returnOnQueued: true },
    );
    eq('returnOnQueued 高优先占 waitingExternal', rqHighQueued.resultCode, 'queued');
    const rqLowOverHigh = await h.runner.executeTurnDetailed(
      scope,
      scope.loops.main.spec,
      scope.loops.main.ctx,
      {
        eventId: 'e-rq-low',
        sourceKind: 'observation',
        content: 'LOW_MUST_NOT_CLOBBER',
        allowSilence: true,
        createdAtMs: baseMs + 402,
        meta: { coalesceKey: 'rq:hp', priority: 'low' },
      },
      { returnOnQueued: true },
    );
    eq('returnOnQueued 同 key 低优在已有高优 waitingExternal 时被跳过', rqLowOverHigh.resultCode, 'coalesced');
    const rqDiffLowOverHigh = await h.runner.executeTurnDetailed(
      scope,
      scope.loops.main.spec,
      scope.loops.main.ctx,
      {
        eventId: 'e-rq-diff-low',
        sourceKind: 'observation',
        content: 'DIFF_KEY_LOW_MUST_NOT_CLOBBER',
        allowSilence: true,
        createdAtMs: baseMs + 403,
        meta: { coalesceKey: 'rq:diff', priority: 'low' },
      },
      { returnOnQueued: true },
    );
    eq('returnOnQueued 异 key 低优在已有高优 waitingExternal 时同样被跳过', rqDiffLowOverHigh.resultCode, 'coalesced');
    const rqNullLowOverHigh = await h.runner.executeTurnDetailed(
      scope,
      scope.loops.main.spec,
      scope.loops.main.ctx,
      {
        eventId: 'e-rq-null-low',
        sourceKind: 'observation',
        content: 'NULL_KEY_LOW_MUST_NOT_CLOBBER',
        allowSilence: true,
        createdAtMs: baseMs + 404,
        meta: {},
      },
      { returnOnQueued: true },
    );
    eq('returnOnQueued 无 key 低优在已有高优 waitingExternal 时同样被跳过', rqNullLowOverHigh.resultCode, 'coalesced');
    const reqIdxBeforeHi = h.stub.requests.length;
    barRet.release();
    const oRqHold = await pRqHold;
    eq('rq-hold 完成', oRqHold.status, 'responded');
    await waitUntil(() => h.stub.requests.length >= reqIdxBeforeHi + 1, 5000, 'rq-hi drained');
    const rqHiJoined = h.stub.requests[reqIdxBeforeHi].messages.map((m) => m.content).join('\n');
    eq('高优 waitingExternal 内容保留执行（未降级为低优）', rqHiJoined.includes('HIGH_WAIT_KEEP'), true);

    const barNc = h.stub.armBarrier();
    h.stub.setScript([
      { text: '', toolCalls: [{ callId: 'rq-nc-hold', name: 'ui_say', arguments: { text: '占槽nc' } }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 'rq-nc-1', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 'rq-nc-2', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' },
    ]);
    const pNcHold = scope.enqueueTrigger({ eventId: 'e-nc-hold', sourceKind: 'ui-user', sourceActorId: 'u', content: 'nc-hold', createdAtMs: baseMs + 410 });
    await waitUntil(() => h.stub.inFlightCount === 1, 5000, 'nc-hold inflight');
    const rqNcProt = await h.runner.executeTurnDetailed(
      scope,
      scope.loops.main.spec,
      scope.loops.main.ctx,
      {
        eventId: 'e-nc-prot',
        sourceKind: 'observation',
        content: 'NC_WAIT_KEEP',
        allowSilence: true,
        createdAtMs: baseMs + 411,
        meta: { coalescible: false },
      },
      { returnOnQueued: true },
    );
    eq('returnOnQueued coalescible:false 先占 waitingExternal', rqNcProt.resultCode, 'queued');
    const rqOverNc = await h.runner.executeTurnDetailed(
      scope,
      scope.loops.main.spec,
      scope.loops.main.ctx,
      {
        eventId: 'e-rq-over-nc',
        sourceKind: 'observation',
        content: 'LOW_OVER_NC',
        allowSilence: true,
        createdAtMs: baseMs + 412,
        meta: { coalesceKey: 'rq:other', priority: 'low' },
      },
      { returnOnQueued: true },
    );
    eq('returnOnQueued 低优不得覆盖 coalescible:false waitingExternal', rqOverNc.resultCode, 'coalesced');
    const rqNullOverNc = await h.runner.executeTurnDetailed(
      scope,
      scope.loops.main.spec,
      scope.loops.main.ctx,
      {
        eventId: 'e-rq-null-nc',
        sourceKind: 'observation',
        content: 'LOW_NULL_OVER_NC',
        allowSilence: true,
        createdAtMs: baseMs + 413,
        meta: {},
      },
      { returnOnQueued: true },
    );
    eq('returnOnQueued 无 key 低优不得覆盖 coalescible:false waitingExternal', rqNullOverNc.resultCode, 'coalesced');
    const rqSecondNc = await h.runner.executeTurnDetailed(
      scope,
      scope.loops.main.spec,
      scope.loops.main.ctx,
      {
        eventId: 'e-nc-second',
        sourceKind: 'observation',
        content: 'NC_SECOND_SPILLED_FIFO',
        allowSilence: true,
        createdAtMs: baseMs + 414,
        meta: { coalescible: false },
      },
      { returnOnQueued: true },
    );
    eq('第二条 coalescible:false 分流至 fifoQueue 而不覆盖第一条', rqSecondNc.resultCode, 'queued');
    eq('分流至 fifoQueue 应分配独立 scheduler requestId', rqSecondNc.requestId !== '' && rqSecondNc.requestId !== rqNcProt.requestId, true);
    eq('分流至 fifoQueue 的独立 requestId 必须受 scheduler 跟踪', h.scheduler.requestState(rqSecondNc.requestId)?.state, 'queued');

    // 验证受保护 waitingExternal 存在时，schedule / idle / peer 与预过期 observation、abortEntity 行为严格正确
    const rqSchedOverProt = await h.runner.executeTurnDetailed(
      scope,
      scope.loops.main.spec,
      scope.loops.main.ctx,
      {
        eventId: 'e-sched-over-prot',
        sourceKind: 'observation',
        content: 'SCHED_MUST_REJECT_BY_SCHEDULER',
        allowSilence: true,
        createdAtMs: baseMs + 415,
        meta: {},
      },
      { returnOnQueued: true, taskTypeOverride: 'schedule' },
    );
    eq('受保护 waitingExternal 存在时 schedule 仍由调度器拒绝 QUOTA_EXHAUSTED', rqSchedOverProt.resultCode, 'QUOTA_EXHAUSTED');
    const rqIdleOverProt = await h.runner.executeTurnDetailed(
      scope,
      scope.loops.main.spec,
      scope.loops.main.ctx,
      {
        eventId: 'e-idle-over-prot',
        sourceKind: 'schedule',
        content: 'IDLE_MUST_REJECT_DISABLED',
        allowSilence: true,
        createdAtMs: baseMs + 416,
        meta: {},
      },
      { returnOnQueued: true, taskTypeOverride: 'idle' },
    );
    eq('受保护 waitingExternal 存在时 idle 仍拒绝 TASK_DISABLED', rqIdleOverProt.resultCode, 'TASK_DISABLED');
    const rqPeerOverProt = await h.runner.executeTurnDetailed(
      scope,
      scope.loops.main.spec,
      scope.loops.main.ctx,
      {
        eventId: 'e-peer-over-prot',
        sourceKind: 'peer',
        content: 'PEER_MUST_REJECT_CONCURRENCY',
        allowSilence: true,
        createdAtMs: baseMs + 417,
        meta: {},
      },
      { returnOnQueued: true },
    );
    eq('受保护 waitingExternal 存在时 peer 仍拒绝 QUOTA_EXHAUSTED', rqPeerOverProt.resultCode, 'QUOTA_EXHAUSTED');

    const reqIdxBeforeNc = h.stub.requests.length;
    barNc.release();
    const oNcHold = await pNcHold;
    eq('nc-hold 完成', oNcHold.status, 'responded');
    await waitUntil(() => h.stub.requests.length >= reqIdxBeforeNc + 2, 5000, 'both nc drained');
    await waitUntil(
      () => h.scheduler.requestState(rqSecondNc.requestId)?.state === 'finished',
      5000,
      'second nc finished',
    );
    const ncFirstJoined = h.stub.requests[reqIdxBeforeNc].messages.map((m) => m.content).join('\n');
    const ncSecondJoined = h.stub.requests[reqIdxBeforeNc + 1].messages.map((m) => m.content).join('\n');
    eq('coalescible:false 第一条保留执行', ncFirstJoined.includes('NC_WAIT_KEEP'), true);
    eq('coalescible:false 第二条同样完整执行', ncSecondJoined.includes('NC_SECOND_SPILLED_FIFO'), true);
    eq('分流至 fifoQueue 完成后 scheduler requestId 终态为 finished', h.scheduler.requestState(rqSecondNc.requestId)?.state, 'finished');

    // 已预过期 obsPreStale observation 不得驱逐既有新鲜 waitingExternal 槽位
    const barStale = h.stub.armBarrier();
    h.stub.setScript([
      { text: '', toolCalls: [{ callId: 'st-hold', name: 'ui_say', arguments: { text: '占槽stale' } }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 'st-keep', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' },
    ]);
    const pStHold = scope.enqueueTrigger({ eventId: 'e-st-hold', sourceKind: 'ui-user', sourceActorId: 'u', content: 'st-hold', createdAtMs: baseMs + 418 });
    await waitUntil(() => h.stub.inFlightCount === 1, 5000, 'st-hold inflight');
    const rqFreshWait = await h.runner.executeTurnDetailed(
      scope,
      scope.loops.main.spec,
      scope.loops.main.ctx,
      {
        eventId: 'e-fresh-wait',
        sourceKind: 'observation',
        content: 'FRESH_MUST_NOT_BE_EVICTED_BY_STALE',
        allowSilence: true,
        createdAtMs: baseMs + 419,
        meta: { coalesceKey: 'fresh:slot' },
      },
      { returnOnQueued: true },
    );
    eq('新鲜 observation 入 waitingExternal', rqFreshWait.resultCode, 'queued');
    const rqPreStaleIncoming = await h.runner.executeTurnDetailed(
      scope,
      scope.loops.main.spec,
      scope.loops.main.ctx,
      {
        eventId: 'e-pre-stale-evict',
        sourceKind: 'observation',
        content: 'PRE_STALE_MUST_SKIP_NOT_EVICT',
        allowSilence: true,
        createdAtMs: baseMs + 419,
        meta: { expiresAtMs: h.clock.wallNow() - 10, priority: 'critical' },
      },
      { returnOnQueued: true },
    );
    eq('已预过期 returnOnQueued observation 入口直接 skipped 且不驱逐新鲜 waitingExternal', rqPreStaleIncoming.outcome.status, 'skipped');
    const reqIdxBeforeFresh = h.stub.requests.length;
    barStale.release();
    await pStHold;
    await waitUntil(() => h.stub.requests.length >= reqIdxBeforeFresh + 1, 5000, 'fresh drained');
    const freshJoined = h.stub.requests[reqIdxBeforeFresh].messages.map((m) => m.content).join('\n');
    eq('新鲜 waitingExternal 未被预过期 observation 顶替且完整执行', freshJoined.includes('FRESH_MUST_NOT_BE_EVICTED_BY_STALE'), true);

    // 验证合并挂靠在 waitingExternal 上的 enqueueTrigger 被普通顶替时，结算为 skipped/coalesced 而非 halted
    const barSup = h.stub.armBarrier();
    h.stub.setScript([
      { text: '', toolCalls: [{ callId: 'sup-hold', name: 'ui_say', arguments: { text: '占槽sup' } }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 'sup-win', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' },
    ]);
    const pSupHold = scope.enqueueTrigger({ eventId: 'e-sup-hold', sourceKind: 'ui-user', sourceActorId: 'u', content: 'sup-hold', createdAtMs: baseMs + 420 });
    await waitUntil(() => h.stub.inFlightCount === 1, 5000, 'sup-hold inflight');
    const firstUnprot = await h.runner.executeTurnDetailed(
      scope,
      scope.loops.main.spec,
      scope.loops.main.ctx,
      {
        eventId: 'e-sup-1',
        sourceKind: 'observation',
        content: 'SUP_1',
        allowSilence: true,
        createdAtMs: baseMs + 421,
        meta: { coalesceKey: 'sup:unprot', priority: 'low' },
      },
      { returnOnQueued: true },
    );
    eq('普通低优进入 waitingExternal', firstUnprot.resultCode, 'queued');
    const pAttachedCaller = scope.enqueueTrigger({
      eventId: 'e-sup-2',
      sourceKind: 'observation',
      content: 'SUP_2_ATTACHED',
      allowSilence: true,
      createdAtMs: baseMs + 422,
      meta: { coalesceKey: 'sup:unprot', priority: 'low' },
    });
    const winnerQueued = await h.runner.executeTurnDetailed(
      scope,
      scope.loops.main.spec,
      scope.loops.main.ctx,
      {
        eventId: 'e-sup-3',
        sourceKind: 'observation',
        content: 'SUP_WINNER',
        allowSilence: true,
        createdAtMs: baseMs + 423,
        meta: { coalesceKey: 'sup:different', priority: 'low' },
      },
      { returnOnQueued: true },
    );
    eq('不同 key 正常顶替普通 waitingExternal', winnerQueued.resultCode, 'queued');
    barSup.release();
    const [oSupHold, oAttached] = await Promise.all([pSupHold, pAttachedCaller]);
    eq('sup-hold 完成', oSupHold.status, 'responded');
    eq('正常顶替时被附着的旧调用方应结算为 skipped（而非 halted）', oAttached.status, 'skipped');
    await waitUntil(() => h.stub.requests.some((r) => JSON.stringify(r.messages).includes('SUP_WINNER')), 5000, 'sup winner drained');

    // 验证 abortEntity 排空 fifoQueue 并将其挂起调用方结算为 halted，回合退出后不再误执行
    const barAbort = h.stub.armBarrier();
    h.stub.setScript([
      { text: '', toolCalls: [{ callId: 'ab-hold', name: 'ui_say', arguments: { text: '占槽abort' } }], stopReason: 'tool_use' },
    ]);
    const pAbHold = scope.enqueueTrigger({ eventId: 'e-ab-hold', sourceKind: 'ui-user', sourceActorId: 'u', content: 'ab-hold', createdAtMs: baseMs + 430 });
    await waitUntil(() => h.stub.inFlightCount === 1, 5000, 'ab-hold inflight');
    const pAbProt = scope.enqueueTrigger({
      eventId: 'e-ab-prot',
      sourceKind: 'observation',
      content: 'ABORT_PROT_WAIT',
      allowSilence: true,
      createdAtMs: baseMs + 431,
      meta: { coalescible: false },
    });
    const pAbFifo = scope.enqueueTrigger({
      eventId: 'e-ab-fifo',
      sourceKind: 'observation',
      content: 'ABORT_FIFO_MUST_NOT_RUN',
      allowSilence: true,
      createdAtMs: baseMs + 432,
      meta: { coalescible: false },
    });
    h.runner.abortEntity(scope.entityId);
    const [oAbProt, oAbFifo] = await Promise.all([pAbProt, pAbFifo]);
    barAbort.release();
    await pAbHold;
    eq('abortEntity 应将 waitingExternal 结算为 halted', oAbProt.status, 'halted');
    eq('abortEntity 应立即将 fifoQueue 排空并结算为 halted', oAbFifo.status, 'halted');
    await waitUntil(() => !h.runner.isLoopBusy(scope.entityId, 'main'), 5000, 'abort drained');
    eq('abortEntity 后 fifoQueue 内容绝不得再执行', h.stub.requests.some((r) => JSON.stringify(r.messages).includes('ABORT_FIFO_MUST_NOT_RUN')), false);

    // 验证 Round 5/6 修复：activeRunId 迟到/低 seq 拒绝并标 superseded；supersedeIfActive 保持最新 activeRunId；taskTypeOverride:'user' 预过期 observation 不占 waitingUser；normalizeTriggerInput 抛错不泄漏 activeWorkCount
    h.stub.setScript([
      { text: '', toolCalls: [{ callId: 'rs-new', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 'rs-old', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 'rs-seq-low', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 'rs-keep', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 'rs-sup-old', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 'rs-sup-clean', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 'rs-sup-after-mixed', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 'rs-term-seq', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 'rs-null-seq', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 'rs-mixed-ext', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 'rs-mixed-sup', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 'rs-fb-init', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 'rs-fb-same', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 'rs-warm-1', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 'rs-warm-2', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 'rs-warm-term', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 'rs-sup-old-start', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 'rs-sup-switch', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 'rs-sup-new-ok', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 'rs-fbn-init', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 'rs-fbn-same', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 'rs-has-active-no-inline-ok', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' },
    ]);
    await scope.enqueueTrigger({
      eventId: 'evt-rs-new',
      sourceKind: 'observation',
      content: 'RUN_NEW_200',
      allowSilence: true,
      createdAtMs: baseMs + 500,
      meta: { actionSlot: 'nav', runId: 'run-new-200', runSeq: 2, runStatus: 'started', runStartedAtMs: baseMs + 500 },
    });
    await waitUntil(() => h.runner.activeWorkCount === 0, 5000, 'idle before invalid trigger check');
    await assert.rejects(
      async () =>
        h.runner.executeTurnDetailed(
          scope,
          scope.loops.main.spec,
          scope.loops.main.ctx,
          { sourceKind: 'invalid-kind', content: 'BAD' },
        ),
      /INVALID_PARAMS|sourceKind|无效/,
    );
    eq('normalizeTriggerInput 同步抛错不得泄漏 #loopStates/activeWorkCount', h.runner.activeWorkCount, 0);

    await scope.enqueueTrigger({
      eventId: 'evt-rs-old-started',
      sourceKind: 'observation',
      content: 'OLD_ACTIVE_RUN_STARTED_MUST_NOT_HIJACK',
      allowSilence: true,
      createdAtMs: baseMs + 450,
      meta: { actionSlot: 'nav', activeRunId: 'run-old-100', runStatus: 'started', runStartedAtMs: baseMs + 450 },
    });
    await scope.enqueueTrigger({
      eventId: 'evt-rs-old-seq',
      sourceKind: 'observation',
      content: 'OLD_ACTIVE_SEQ_MUST_NOT_HIJACK',
      allowSilence: true,
      createdAtMs: baseMs + 501,
      meta: { actionSlot: 'nav', activeRunId: 'run-old-seq-1', runSeq: 1, runStatus: 'started' },
    });
    const oLaterReusedOld = await scope.enqueueTrigger({
      eventId: 'evt-rs-old-reused-no-ts',
      sourceKind: 'observation',
      content: 'OLD_REUSED_WITHOUT_TS_MUST_SKIP_SUPERSEDED',
      allowSilence: true,
      createdAtMs: baseMs + 502,
      meta: { actionSlot: 'nav', runId: 'run-old-100', runStatus: 'started' },
    });
    eq('曾被 staleAgainstExisting 拒绝的 activeRunId 后续缺时间戳再到达必须判定 superseded 跳过', oLaterReusedOld.status, 'skipped');
    const pNewAfterOld = await scope.enqueueTrigger({
      eventId: 'evt-rs-new-follow',
      sourceKind: 'observation',
      content: 'NEW_RUN_MUST_STAY_UNSUPERSEDED',
      allowSilence: true,
      createdAtMs: baseMs + 503,
      meta: { actionSlot: 'nav', runId: 'run-new-200', runStatus: 'running', runStartedAtMs: baseMs + 500 },
    });
    eq('携带最新 runId=run-new-200 的后续观察不得被旧 activeRunId(started) 反杀', pNewAfterOld.status, 'silent');
    const oSupIfActiveNew = await scope.enqueueTrigger({
      eventId: 'evt-rs-sup-active-new',
      sourceKind: 'observation',
      content: 'SUP_ACTIVE_NEW_OK',
      allowSilence: true,
      createdAtMs: baseMs + 504,
      meta: { actionSlot: 'nav', supersedeIfActive: true, activeRunId: 'run-old-100', runId: 'run-new-200', runStartedAtMs: baseMs + 500 },
    });
    eq('已 superseded 的内联 activeRunId=run-old-100 对新 run 不误杀', oSupIfActiveNew.status, 'silent');
    const oSupIfActiveClean = await scope.enqueueTrigger({
      eventId: 'evt-rs-sup-active-clean',
      sourceKind: 'observation',
      content: 'SUP_ACTIVE_CLEAN_OK',
      allowSilence: true,
      createdAtMs: baseMs + 505,
      meta: { actionSlot: 'nav', supersedeIfActive: true, runId: 'run-new-200', runStartedAtMs: baseMs + 500 },
    });
    eq('track.activeRunId 未被旧 run 劫持且 supersedeIfActive 对新 run 放行', oSupIfActiveClean.status, 'silent');
    const oOldObsWithActiveNew = await scope.enqueueTrigger({
      eventId: 'evt-rs-old-with-active-new',
      sourceKind: 'observation',
      content: 'OLD_OBS_CARRYING_NEW_ACTIVE',
      allowSilence: true,
      createdAtMs: baseMs + 506,
      meta: { actionSlot: 'nav', runId: 'run-old-100', runSeq: 1, activeRunId: 'run-new-200' },
    });
    eq('陈旧 runId=run-old-100 附带 activeRunId=run-new-200 仍应跳过且不反杀新 run', oOldObsWithActiveNew.status, 'skipped');
    const oSupAfterMixed = await scope.enqueueTrigger({
      eventId: 'evt-rs-sup-after-mixed',
      sourceKind: 'observation',
      content: 'SUP_AFTER_MIXED_OK',
      allowSilence: true,
      createdAtMs: baseMs + 507,
      meta: { actionSlot: 'nav', supersedeIfActive: true, runId: 'run-new-200', runStartedAtMs: baseMs + 500 },
    });
    eq('混有陈旧 runSeq 的观测未污染 run-new-200（supersedeIfActive 仍放行）', oSupAfterMixed.status, 'silent');

    // 验证 Round 7 闭环：run-old-seq-1 已进 supersededRunIds、低 runSeq 终态/activeRunId:null 不清轨、external 混合未入册旧 activeRunId 不劫持新 run
    const oReuseOldSeq = await scope.enqueueTrigger({
      eventId: 'evt-rs-reuse-old-seq',
      sourceKind: 'observation',
      content: 'REUSE_OLD_SEQ_MUST_SKIP',
      allowSilence: true,
      createdAtMs: baseMs + 508,
      meta: { actionSlot: 'nav', runId: 'run-old-seq-1', runStatus: 'started' },
    });
    eq('曾因 runSeqStale 拒绝的 activeRunId=run-old-seq-1 后续缺 seq 再到达判定 superseded 跳过', oReuseOldSeq.status, 'skipped');
    await scope.enqueueTrigger({
      eventId: 'evt-rs-term-seq-stale',
      sourceKind: 'observation',
      content: 'DELAYED_TERM_LOW_SEQ',
      allowSilence: true,
      createdAtMs: baseMs + 508,
      meta: { actionSlot: 'nav', runStatus: 'completed', runSeq: 1 },
    });
    await scope.enqueueTrigger({
      eventId: 'evt-rs-null-seq-stale',
      sourceKind: 'observation',
      content: 'DELAYED_NULL_LOW_SEQ',
      allowSilence: true,
      createdAtMs: baseMs + 508,
      meta: { actionSlot: 'nav', activeRunId: null, runSeq: 1 },
    });
    const oSupAfterLowSeqClears = await scope.enqueueTrigger({
      eventId: 'evt-rs-sup-after-low-seq-clears',
      sourceKind: 'observation',
      content: 'SUP_STILL_BLOCKED_AFTER_LOW_SEQ',
      allowSilence: true,
      createdAtMs: baseMs + 508,
      meta: { actionSlot: 'nav', supersedeIfActive: true },
    });
    eq('迟到低 runSeq 的终态 runStatus 与 activeRunId:null 均不得清空 run-new-200 活跃轨', oSupAfterLowSeqClears.status, 'skipped');

    await scope.enqueueTrigger({
      eventId: 'evt-rs-mixed-ext-unseen',
      sourceKind: 'external',
      sourceActorId: 'Steve',
      content: 'FRESH_RUN_WITH_UNSEEN_STALE_INLINE_ACTIVE',
      allowSilence: true,
      createdAtMs: baseMs + 509,
      meta: { actionSlot: 'nav', runId: 'run-new-200', runSeq: 2, activeRunId: 'run-unseen-stale-99', runStatus: 'running', runStartedAtMs: baseMs + 500 },
    });
    const oSupAfterUnseenInline = await scope.enqueueTrigger({
      eventId: 'evt-rs-sup-after-unseen-inline',
      sourceKind: 'observation',
      content: 'NEW_RUN_NOT_HIJACKED_BY_UNSEEN_INLINE_ACTIVE',
      allowSilence: true,
      createdAtMs: baseMs + 509,
      meta: { actionSlot: 'nav', supersedeIfActive: true, runId: 'run-new-200', runStartedAtMs: baseMs + 500 },
    });
    eq('新鲜 runId 携带未入册旧 activeRunId 不得被劫持或反杀', oSupAfterUnseenInline.status, 'silent');

    // 验证 latestExplicitFallbackAtMs 冷轨与温轨回退兜底（显式 runStartedAtMs 与无显式时间均拒绝，sameAsLatest 放行，温轨旧终态不误清）
    await scope.enqueueTrigger({
      eventId: 'evt-fb-cold-init',
      sourceKind: 'external',
      sourceActorId: 'Steve',
      content: 'FB_COLD_INIT',
      allowSilence: true,
      createdAtMs: baseMs + 1000,
      meta: { actionSlot: 'nav-fb', latestRunId: 'run-fb-2' },
    });
    const oFbColdExplicit = await scope.enqueueTrigger({
      eventId: 'evt-fb-cold-explicit-old',
      sourceKind: 'observation',
      content: 'FB_COLD_EXPLICIT_OLD',
      allowSilence: true,
      createdAtMs: baseMs + 1001,
      meta: { actionSlot: 'nav-fb', runId: 'run-fb-1', runStatus: 'started', runStartedAtMs: baseMs + 800 },
    });
    eq('冷轨无时间戳 explicitLatest 拒绝早于 fallback 的显式 runStartedAtMs(started)', oFbColdExplicit.status, 'skipped');
    const oFbColdNoTs = await scope.enqueueTrigger({
      eventId: 'evt-fb-cold-nots-old',
      sourceKind: 'observation',
      content: 'FB_COLD_NOTS_OLD',
      allowSilence: true,
      createdAtMs: baseMs + 900,
      meta: { actionSlot: 'nav-fb', runId: 'run-fb-1b', runStatus: 'started' },
    });
    eq('冷轨无时间戳 explicitLatest 拒绝早于 fallback 的纯 createdAtMs(started)', oFbColdNoTs.status, 'skipped');
    const oFbColdSame = await scope.enqueueTrigger({
      eventId: 'evt-fb-cold-same',
      sourceKind: 'observation',
      content: 'FB_COLD_SAME_LATEST_OK',
      allowSilence: true,
      createdAtMs: baseMs + 1002,
      meta: { actionSlot: 'nav-fb', runId: 'run-fb-2', runStatus: 'started', runStartedAtMs: baseMs + 750 },
    });
    eq('冷轨 explicitLatest 下同 runId=run-fb-2 早 startedAtMs 正常放行', oFbColdSame.status, 'silent');
    const oFbColdAfterSameOld = await scope.enqueueTrigger({
      eventId: 'evt-fb-cold-after-same-old',
      sourceKind: 'observation',
      content: 'FB_COLD_AFTER_SAME_OLD_MUST_SKIP',
      allowSilence: true,
      createdAtMs: baseMs + 1003,
      meta: { actionSlot: 'nav-fb', runId: 'run-fb-1c', runStatus: 'started', runStartedAtMs: baseMs + 850 },
    });
    eq('冷轨同 run 早 startedAtMs 放行后不得降低水位线（晚于 750 早于 1000 旧 run 仍拒绝）', oFbColdAfterSameOld.status, 'skipped');

    await scope.enqueueTrigger({
      eventId: 'evt-fbn-init',
      sourceKind: 'external',
      sourceActorId: 'Steve',
      content: 'FBN_INIT',
      allowSilence: true,
      createdAtMs: baseMs + 1000,
      meta: { actionSlot: 'nav-fb-nots', latestRunId: 'run-fbn-2' },
    });
    await scope.enqueueTrigger({
      eventId: 'evt-fbn-same-nots',
      sourceKind: 'observation',
      content: 'FBN_SAME_NO_TS',
      allowSilence: true,
      createdAtMs: baseMs + 950,
      meta: { actionSlot: 'nav-fb-nots', runId: 'run-fbn-2', runStatus: 'started' },
    });
    const oFbnOldAfterSame = await scope.enqueueTrigger({
      eventId: 'evt-fbn-old-after-same',
      sourceKind: 'observation',
      content: 'FBN_OLD_AFTER_SAME_MUST_SKIP',
      allowSilence: true,
      createdAtMs: baseMs + 1002,
      meta: { actionSlot: 'nav-fb-nots', runId: 'run-fbn-1', runStatus: 'started', runStartedAtMs: baseMs + 960 },
    });
    eq('冷轨同 run 无显式时间到达后仍保持 fallback 水位线不降级', oFbnOldAfterSame.status, 'skipped');

    await scope.enqueueTrigger({
      eventId: 'evt-warm-1',
      sourceKind: 'observation',
      content: 'WARM_1_START',
      allowSilence: true,
      createdAtMs: baseMs + 500,
      meta: { actionSlot: 'nav-warm', runId: 'run-w1', runStatus: 'started', runStartedAtMs: baseMs + 500 },
    });
    await scope.enqueueTrigger({
      eventId: 'evt-warm-2',
      sourceKind: 'external',
      sourceActorId: 'Steve',
      content: 'WARM_2_EXPLICIT_LATEST',
      allowSilence: true,
      createdAtMs: baseMs + 1000,
      meta: { actionSlot: 'nav-warm', latestRunId: 'run-w2', activeRunId: 'run-w2' },
    });
    const oWarmOldBetween = await scope.enqueueTrigger({
      eventId: 'evt-warm-old-between',
      sourceKind: 'observation',
      content: 'WARM_OLD_BETWEEN_MUST_SKIP',
      allowSilence: true,
      createdAtMs: baseMs + 1001,
      meta: { actionSlot: 'nav-warm', runId: 'run-w1b', runStatus: 'started', runStartedAtMs: baseMs + 700 },
    });
    eq('温轨切换无时间戳 explicitLatest 后，介于旧与新之间的迟到 started 必须跳过', oWarmOldBetween.status, 'skipped');
    await scope.enqueueTrigger({
      eventId: 'evt-warm-delayed-term',
      sourceKind: 'observation',
      content: 'WARM_DELAYED_TERM_NO_ID',
      allowSilence: true,
      createdAtMs: baseMs + 1002,
      meta: { actionSlot: 'nav-warm', runStatus: 'completed', runStartedAtMs: baseMs + 700 },
    });
    const oWarmSupBlocked = await scope.enqueueTrigger({
      eventId: 'evt-warm-sup-blocked',
      sourceKind: 'observation',
      content: 'WARM_ACTIVE_NOT_CLEARED_BY_OLD_TERM',
      allowSilence: true,
      createdAtMs: baseMs + 1003,
      meta: { actionSlot: 'nav-warm', supersedeIfActive: true },
    });
    eq('温轨早于 fallback 的无 runId 终态 runStatus 不得清掉 activeRunId=run-w2', oWarmSupBlocked.status, 'skipped');

    // 验证 #markSupersededRunId 淘汰旧 run 时同步清除残留 track.activeRunId，防止 hasActiveBehavior/track.activeRunId 误杀新 run
    await scope.enqueueTrigger({
      eventId: 'evt-sup-old-start',
      sourceKind: 'observation',
      content: 'SUP_OLD_START',
      allowSilence: true,
      createdAtMs: baseMs + 100,
      meta: { actionSlot: 'nav-sup', runId: 'run-sup-old', runStatus: 'started', runStartedAtMs: baseMs + 100 },
    });
    await scope.enqueueTrigger({
      eventId: 'evt-sup-switch-new',
      sourceKind: 'external',
      sourceActorId: 'Steve',
      content: 'SUP_SWITCH_NEW',
      allowSilence: true,
      createdAtMs: baseMs + 200,
      meta: { actionSlot: 'nav-sup', latestRunId: 'run-sup-new' },
    });
    const oSupNewUnblocked = await scope.enqueueTrigger({
      eventId: 'evt-sup-new-unblocked',
      sourceKind: 'observation',
      content: 'SUP_NEW_UNBLOCKED',
      allowSilence: true,
      createdAtMs: baseMs + 205,
      meta: { actionSlot: 'nav-sup', supersedeIfActive: true, runId: 'run-sup-new', hasActiveBehavior: true, activeRunId: 'run-sup-old' },
    });
    eq('#markSupersededRunId 清空残留 activeRunId 后新 run 不被 hasActiveBehavior/旧轨误杀', oSupNewUnblocked.status, 'silent');
    const oHasActiveNoInlineActiveRun = await scope.enqueueTrigger({
      eventId: 'evt-has-active-no-inline-ok',
      sourceKind: 'observation',
      content: 'HAS_ACTIVE_OMIT_INLINE_MATCHES_TRACK_OK',
      allowSilence: true,
      createdAtMs: baseMs + 510,
      meta: { actionSlot: 'nav', supersedeIfActive: true, hasActiveBehavior: true, runId: 'run-new-200', runStartedAtMs: baseMs + 500 },
    });
    eq('hasActiveBehavior:true 且省略内联 activeRunId 时匹配 track.activeRunId 的当前 run 必须放行', oHasActiveNoInlineActiveRun.status, 'silent');
    const oHasActiveNoInlineNullTrack = await scope.enqueueTrigger({
      eventId: 'evt-has-active-no-inline-null-track',
      sourceKind: 'observation',
      content: 'HAS_ACTIVE_OMIT_INLINE_NULL_TRACK_SKIPS',
      allowSilence: true,
      createdAtMs: baseMs + 206,
      meta: { actionSlot: 'nav-sup', supersedeIfActive: true, hasActiveBehavior: true, runId: 'run-sup-new' },
    });
    eq('hasActiveBehavior:true 且省略内联 activeRunId 且 track.activeRunId=null 时仍须跳过', oHasActiveNoInlineNullTrack.status, 'skipped');

    const barRunSt = h.stub.armBarrier();
    h.stub.setScript([
      { text: '', toolCalls: [{ callId: 'usr-hold', name: 'ui_say', arguments: { text: '占槽user' } }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 'usr-real', name: 'ui_say', arguments: { text: '真user入槽后完成' } }], stopReason: 'tool_use' },
    ]);
    const pUsrHold = scope.enqueueTrigger({ eventId: 'e-usr-hold', sourceKind: 'ui-user', sourceActorId: 'u', content: 'usr-hold', createdAtMs: baseMs + 510 });
    await waitUntil(() => h.stub.inFlightCount === 1, 5000, 'usr-hold inflight');
    const rqUserStaleObs = await h.runner.executeTurnDetailed(
      scope,
      scope.loops.main.spec,
      scope.loops.main.ctx,
      {
        eventId: 'e-usr-stale-obs',
        sourceKind: 'observation',
        content: 'STALE_USER_OVERRIDE_MUST_SKIP',
        allowSilence: true,
        createdAtMs: baseMs + 511,
        meta: { expiresAtMs: h.clock.wallNow() - 10 },
      },
      { returnOnQueued: true, taskTypeOverride: 'user' },
    );
    eq('预过期 observation 带 taskTypeOverride:user 在忙时必须直接 skipped 而不入等待槽', rqUserStaleObs.outcome.status, 'skipped');
    eq('预过期 observation 带 taskTypeOverride:user 必须返回 state=finished', rqUserStaleObs.state, 'finished');
    eq('预过期 observation 带 taskTypeOverride:user 必须返回 resultCode=observation-expired', rqUserStaleObs.resultCode, 'observation-expired');
    eq('预过期 observation 带 taskTypeOverride:user 必须返回空 requestId', rqUserStaleObs.requestId, '');
    eq('预过期 observation 不得占用 scheduler waitingUser 槽位', h.scheduler.slots.waitingUser, 0);
    const rqRealUser = await h.runner.executeTurnDetailed(
      scope,
      scope.loops.main.spec,
      scope.loops.main.ctx,
      { eventId: 'e-usr-real-wait', sourceKind: 'external', sourceActorId: 'Steve', content: 'REAL_USER_TASK_OVERRIDE', allowSilence: false, createdAtMs: baseMs + 512 },
      { returnOnQueued: true, taskTypeOverride: 'user' },
    );
    eq('真实 taskTypeOverride:user 在预过期 observation 之后仍可正常抢占 waitingUser（非 WAIT_SLOT_OCCUPIED）', rqRealUser.resultCode, 'queued');
    barRunSt.release();
    await pUsrHold;
    await waitUntil(() => !h.runner.isLoopBusy(scope.entityId, 'main'), 5000, 'usr override drained');
  } finally {
    await h.destroy();
  }
});

const ok = summary('MK23 goal-stale-circuit-autonomy');
process.exitCode = ok ? exitCodeForFailures() : 1;
