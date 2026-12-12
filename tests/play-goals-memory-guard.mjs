/**
 * MK18 — 会话级游玩目标层、目标驱动自主巡检与记忆提炼护栏全面验证：
 *
 *   1. PlayGoalStore 单元测试：参数校验（PlayGoalError）、≤4 步上限、stepUpdates 上限与重复 ID 拒收、
 *      控制/行分隔符（\r/\u0085/\u2028/\u2029/\u0000）清洗与 ID 拒收、不可变快照与精确 8 字段、
 *      `player > self` 覆写/清理保护（含 0 步 player 目标与全部 done 后解锁）、原子步骤更新与对称 bodyId 竞态防护；
 *   2. Cordis @wisp/play 集成：
 *      - `ctx.play.goalOf / setGoal / updateGoalStep / clearGoal` 绑定校验与 `GOAL_BODY_UNKNOWN`；
 *      - `play_set_goal` / `play_update_goal` 工具与 `play-goal` 动态上下文：纯聊天实体零污染、
 *        `reflection` 后台循环零露出、慢 `join`（bodyId=null）与 `verifyStateBinding` 失效窗口零露出、
 *        在场 `main` 循环完整可用且无敏感地址/账号泄漏；
 *      - 防伪造全矩阵：仅 `ui-user`、真被吸收的 `ui-user` 或已登记玩家账号 `external` 允许 `source='player'`；
 *        非玩家 `external`、`sourceActorId: null`、`observation`、`peer` 与伪造 `meta.escalatedByUiUser` 均被拒；
 *      - 全生命周期清零：`performLeave`、`replaceCurrent` 切服、`onSessionStart`/`onSessionAbort`、
 *        `onBodyEvent('lost'/'died')`、插件卸载（`onPluginDeactivated`）、实体离场（`onEntityDetached`）、
 *        Gate `halting`/`halted` 与 `host.dispose()`；
 *   3. 目标驱动 `[自主巡检]` 与 `play-autonomy-guidance`：
 *      - 验证巡检触发文案与动态指引体现性格/视角驱动选择权、目标协同与静默执行（摒弃被动维持现状话术）；
 *      - 验证 0 步目标不诱导空转 `play_update_goal`、`helpGate` 退避按 `activeGoal`（空/有步骤/0 步）分支、
 *        冷却/退避（含 `主动发言退避中`）、小时配额、防撞车及 `ui-user`/`peer`/玩家账号抑制；
 *      - 真实 `EntityLoopRunner` + `StubGateway` 跨步骤及目标变更前后 `messages[0]` 与 `tools` 逐字节稳定；
 *   4. 记忆提炼与工具护栏（`src/memory/distiller.ts` + `@wisp/plugin-memory`）：
 *      - 验证 `buildDistillPrompt` 与 `remember_fact` 提示/Schema 明确禁止固化瞬时能力/工具/范围限制与消极等待规则，
 *        协议字段对齐 `profileUpdates`/`episodes`/`worldNotes`（无未知 `` `facts` `` 键），且合法关系/故事/`worldNotes` 正常落库；
 *   5. 游戏无关内核文件零游戏专词与零特定品类词汇静态门禁扫描。
 */

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  PLAY_GOAL_MAX_STACK_DEPTH,
  PLAY_GOAL_MAX_STEPS,
  PlayGoalError,
} from '@wisp/play-api';
import { compileSchema, defineTool } from '@wisp/plugin-api';

import { check, cleanup, eq, exitCodeForFailures, makeDataDir, repoRoot, summary } from './lib/harness.mjs';

const testsDir = fileURLToPath(new URL('.', import.meta.url));
const distDir = process.env['WISP_DIST']
  ? isAbsolute(process.env['WISP_DIST'])
    ? process.env['WISP_DIST']
    : resolve(testsDir, process.env['WISP_DIST'])
  : resolve(testsDir, '../dist');

const distUrl = (rel) => pathToFileURL(join(distDir, rel)).href;

const { CordisHost } = await import(distUrl('core-plugin/index.js'));
const { runPipeline } = await import(distUrl('core-plugin/pipeline.js'));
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
const { SessionDistiller, buildDistillPrompt, DISTILL_SCHEMA_VERSION } = await import(
  distUrl('memory/distiller.js')
);
const { WorldNotesStore } = await import(distUrl('play/world-notes.js'));
const { PlayBroker } = await import(distUrl('play/broker.js'));
const { PlaySaveStore } = await import(distUrl('play/save-store.js'));
const { UserPresence } = await import(distUrl('play/presence.js'));
const { saveKeyOf } = await import(distUrl('play/facade-interface.js'));
const { PlayGoalStore, isPlayGoalCompleted } = await import(distUrl('play/goal-store.js'));
const playMod = await import(distUrl('builtin-plugins/play/index.js'));
const { default: playPlugin, GameAdapterRegistry, registerPlayTools, renderPlayGoalContext } = playMod;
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
    'CONDUCT.md': '如实表达，不编造记忆，遵守安全边界。',
    'SPEECH_STYLE.md': '简洁自然。',
    'RELATIONSHIPS.md': '用户是长期相伴的朋友。',
  };
  return {
    files,
    fingerprint: `sha256:${'b'.repeat(64)}`,
    bytes: {
      'IDENTITY.md': Buffer.byteLength(files['IDENTITY.md'], 'utf8'),
      'CONDUCT.md': Buffer.byteLength(files['CONDUCT.md'], 'utf8'),
      'SPEECH_STYLE.md': Buffer.byteLength(files['SPEECH_STYLE.md'], 'utf8'),
      'RELATIONSHIPS.md': Buffer.byteLength(files['RELATIONSHIPS.md'], 'utf8'),
    },
  };
}

function makeEntityConfig(entityId, displayName, overrides = {}) {
  return {
    schemaVersion: 1,
    id: entityId,
    displayName,
    createdAt: '2026-12-02T00:00:00.000Z',
    updatedAt: '2026-12-02T00:00:00.000Z',
    configVersion: 1,
    persona: { dir: 'persona', fingerprint: `sha256:${'b'.repeat(64)}` },
    model: {
      providerId: 'stub',
      modelId: 'stub-model',
      params: {
        temperature: 0.7,
        topP: 1,
        maxOutputTokens: 256,
        contextWindowTokens: 8192,
        timeoutMs: 10_000,
        ...(overrides.reasoningEffort !== undefined ? { reasoningEffort: overrides.reasoningEffort } : {}),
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

  const pluginId = overrides.pluginId ?? 'wisp-plugin-goaltest';
  const adapter = {
    gameId: overrides.gameId ?? 'sandbox-world',
    pluginId,
    displayName: overrides.displayName ?? 'Sandbox World',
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
    emitBodyLost(entityId, kind = 'lost', detail = 'lost') {
      liveBodies.delete(entityId);
      for (const cb of [...bodyLostListeners]) {
        cb(entityId, kind, detail);
      }
    },
  };
}

function chosenNameOf(entityId) {
  const ascii = String(entityId).replace(/[^A-Za-z0-9_]/g, '_');
  const body = ascii.length >= 3 ? ascii : `${ascii}bot`;
  return body.slice(0, 16);
}

async function createFullHarness(options = {}) {
  const dataDir = await makeDataDir('wisp-mk18-');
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
    personaFingerprint: `sha256:${'b'.repeat(64)}`,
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

  host.rootCtx.plugin(memoryPlugin);
  host.rootCtx.plugin(silencePlugin);
  host.rootCtx.plugin(uiChannelPlugin);
  const playFiber = host.rootCtx.plugin(playPlugin, {
    dataDir,
    now: () => clock.wallNow(),
    worldNotesStore,
    entityInactive: (entityId) => (entityStatuses.get(entityId) ?? 'active') !== 'active',
    isMainLoopBusy: (entityId) => runnerRef?.isLoopBusy(entityId, 'main') ?? false,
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

  async function attachEntity(displayName, overrides = {}) {
    const entityId = `ent-${randomUUID().slice(0, 8)}`;
    const memory = await provisioner.openHandle(entityId);
    handles.set(entityId, memory);
    activeEntities.add(entityId);
    entityStatuses.set(entityId, 'active');
    const scope = await host.entities.attachEntity({
      entityId,
      memory,
      persona: makePersona(displayName),
      config: makeEntityConfig(entityId, displayName, overrides),
    });
    return { entityId, scope, memory };
  }

  async function joinWorldForEntity(
    entityId,
    adapterInfo,
    label = '目标测试服',
    addr = { host: '198.51.100.7', port: 25570 },
  ) {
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
    return brokerRef.activeWorldOf(entityId);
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
    memoryStore,
    provisioner,
    commitFence,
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
// 1. PlayGoalStore 单元测试：校验、优先级保护、完成流转与 bodyId 对账
// ===========================================================================
console.log('=== 1. PlayGoalStore 单元测试 ===');

await runCase('1a. PlayGoalStore 参数校验、精确 8 字段不可变状态与步骤上限 4', async () => {
  let now = 1_800_000_000_000;
  const store = new PlayGoalStore({ now: () => now });

  assert.throws(
    () =>
      store.setGoal({
        entityId: '',
        pluginId: 'p1',
        title: 'valid',
        source: 'self',
      }),
    (err) => err instanceof PlayGoalError && err.code === 'GOAL_BAD_ARG',
  );
  assert.throws(
    () =>
      store.setGoal({
        entityId: 'e1',
        pluginId: 'p1',
        title: '   ',
        source: 'self',
      }),
    (err) => err instanceof PlayGoalError && err.code === 'GOAL_BAD_ARG',
  );
  assert.throws(
    () =>
      store.setGoal({
        entityId: 'e1',
        pluginId: 'p1',
        title: '超过步骤上限',
        source: 'self',
        steps: Array.from({ length: PLAY_GOAL_MAX_STEPS + 1 }, (_, i) => ({
          label: `step ${i}`,
        })),
      }),
    (err) => err instanceof PlayGoalError && err.code === 'GOAL_TOO_MANY_STEPS',
  );
  assert.throws(
    () =>
      store.setGoal({
        entityId: 'e1',
        pluginId: 'p1',
        title: '重复步骤 ID',
        source: 'self',
        steps: [
          { id: 'dup', label: 'A' },
          { id: 'dup', label: 'B' },
        ],
      }),
    (err) => err instanceof PlayGoalError && err.code === 'GOAL_BAD_ARG',
  );

  const created = store.setGoal({
    entityId: 'e1',
    pluginId: 'p1',
    bodyId: 'b1',
    title: '配齐基础生存工具',
    source: 'self',
    steps: [
      { label: '收集原木', status: 'in_progress' },
      { label: '合成基础套件' },
    ],
  });
  eq('创建 self 目标成功', created.ok, true);
  assert.deepEqual(
    Object.keys(created.goal).sort(),
    ['blocker', 'createdAtMs', 'goalId', 'lastProgressAtMs', 'source', 'steps', 'title', 'updatedAtMs'],
    'PlayGoalState 必须精确暴露 8 个字段（无多余内部字段）',
  );
  eq('自动生成 step-1 id', created.goal.steps[0].id, 'step-1');
  eq('自动生成 step-2 id', created.goal.steps[1].id, 'step-2');
  eq('step-2 默认状态 pending', created.goal.steps[1].status, 'pending');
  eq('blocker 默认 null', created.goal.blocker, null);
  eq('对象已冻结', Object.isFrozen(created.goal), true);
  eq('steps 数组已冻结', Object.isFrozen(created.goal.steps), true);

  // 未配对 stepId/status 与空更新均抛 GOAL_BAD_ARG
  assert.throws(
    () => store.updateGoalStep({ entityId: 'e1', pluginId: 'p1', stepId: 'step-1' }),
    (err) => err instanceof PlayGoalError && err.code === 'GOAL_BAD_ARG',
  );
  assert.throws(
    () => store.updateGoalStep({ entityId: 'e1', pluginId: 'p1' }),
    (err) => err instanceof PlayGoalError && err.code === 'GOAL_BAD_ARG',
  );

  // stepUpdates 超限与重复步骤 ID 均抛 PlayGoalError
  assert.throws(
    () =>
      store.updateGoalStep({
        entityId: 'e1',
        pluginId: 'p1',
        stepUpdates: [
          { id: 'step-1', status: 'done' },
          { id: 'step-2', status: 'done' },
          { id: 'step-3', status: 'done' },
          { id: 'step-4', status: 'done' },
          { id: 'step-5', status: 'done' },
        ],
      }),
    (err) => err instanceof PlayGoalError && err.code === 'GOAL_TOO_MANY_STEPS',
  );
  assert.throws(
    () =>
      store.updateGoalStep({
        entityId: 'e1',
        pluginId: 'p1',
        stepUpdates: [
          { id: 'step-1', status: 'done' },
          { id: 'step-1', status: 'blocked' },
        ],
      }),
    (err) => err instanceof PlayGoalError && err.code === 'GOAL_BAD_ARG',
  );
  assert.throws(
    () =>
      store.updateGoalStep({
        entityId: 'e1',
        pluginId: 'p1',
        stepId: 'step-1',
        status: 'done',
        stepUpdates: [{ id: 'step-1', status: 'blocked' }],
      }),
    (err) => err instanceof PlayGoalError && err.code === 'GOAL_BAD_ARG',
  );

  assert.throws(
    () =>
      store.updateGoalStep({
        entityId: 'e1',
        pluginId: 'p1',
        stepId: 'step-5',
        status: 'done',
        stepUpdates: [
          { id: 'step-1', status: 'done' },
          { id: 'step-2', status: 'done' },
          { id: 'step-3', status: 'done' },
          { id: 'step-4', status: 'done' },
        ],
      }),
    (err) => err instanceof PlayGoalError && err.code === 'GOAL_TOO_MANY_STEPS',
  );

  // 控制符、换行/行分隔符与 Bidi 字符拦截，有效 UTF-8 中文标点/ZWJ Emoji 保留及截断 trimEnd 校验
  for (const sep of ['\r', '\n', '\u0085', '\u2028', '\u2029', '\u0000', '\u001b', '\u202e']) {
    assert.throws(
      () =>
        store.setGoal({
          entityId: `e${sep}1`,
          pluginId: 'p1',
          title: 'valid',
          source: 'self',
        }),
      (err) => err instanceof PlayGoalError && err.code === 'GOAL_BAD_ARG',
    );
    assert.throws(
      () =>
        store.setGoal({
          entityId: 'e1',
          pluginId: `p${sep}1`,
          title: 'valid',
          source: 'self',
        }),
      (err) => err instanceof PlayGoalError && err.code === 'GOAL_BAD_ARG',
    );
    assert.throws(
      () =>
        store.setGoal({
          entityId: 'e1',
          pluginId: 'p1',
          bodyId: `b${sep}1`,
          title: 'valid',
          source: 'self',
        }),
      (err) => err instanceof PlayGoalError && err.code === 'GOAL_BAD_ARG',
    );
    assert.throws(
      () =>
        store.setGoal({
          entityId: 'e1',
          pluginId: 'p1',
          goalId: `bad${sep}id`,
          title: 'valid',
          source: 'self',
        }),
      (err) => err instanceof PlayGoalError && err.code === 'GOAL_BAD_ARG',
    );
    assert.throws(
      () =>
        store.setGoal({
          entityId: 'e1',
          pluginId: 'p1',
          title: 'valid',
          source: 'self',
          steps: [{ id: `s${sep}1`, label: 'step' }],
        }),
      (err) => err instanceof PlayGoalError && err.code === 'GOAL_BAD_ARG',
    );
  }
  const utf8Title = '「阶段目标」— 侦察、补给与协作 🧑‍🌾';
  const utf8StepLabel = '第一阶段：清点物资 🧑‍🌾';
  const utf8Blocker = '暂缺关键部件（待补充 🧑‍🌾）';
  const utf8Kept = store.setGoal({
    entityId: 'e-utf8',
    pluginId: 'p1',
    title: utf8Title,
    source: 'self',
    steps: [{ id: 's-utf8', label: utf8StepLabel }],
    blocker: utf8Blocker,
  });
  eq('UTF-8 标点与 ZWJ Emoji title 完整保留', utf8Kept.goal.title, utf8Title);
  eq('UTF-8 标点与 ZWJ Emoji step.label 完整保留', utf8Kept.goal.steps[0].label, utf8StepLabel);
  eq('UTF-8 标点与 ZWJ Emoji blocker 完整保留', utf8Kept.goal.blocker, utf8Blocker);
  const paddedPrefix = `${'甲'.repeat(119)}   乙`;
  const sanitized = store.setGoal({
    entityId: 'e-san',
    pluginId: 'p1',
    title: '第一行\r伪装头\u0085第二行\u2028第三行\u2029第四行\u202e反转\u2066隔离\u0000结尾',
    source: 'self',
    steps: [{ id: 's1', label: '步骤\r\u2028描述\u202e\u0000' }],
    blocker: '阻塞\r\u2029说明\u2066\u0000',
  });
  eq('单行文本清洗成功', sanitized.ok, true);
  eq('title 无控制符或 Bidi 字符', /[\r\n\u0085\u2028\u2029\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/.test(sanitized.goal.title), false);
  eq('step.label 无控制符或 Bidi 字符', /[\r\n\u0085\u2028\u2029\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/.test(sanitized.goal.steps[0].label), false);
  eq('blocker 无控制符或 Bidi 字符', /[\r\n\u0085\u2028\u2029\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/.test(sanitized.goal.blocker), false);
  const clippedTitle = store.setGoal({
    entityId: 'e-san-clip',
    pluginId: 'p1',
    title: paddedPrefix,
    source: 'self',
  });
  eq('截断后尾随空格必须 trimEnd', clippedTitle.goal.title, '甲'.repeat(119));

  // stepUpdates 包含未知 stepId 时原子拒绝，不得部分写入
  const badPatch = store.updateGoalStep({
    entityId: 'e1',
    pluginId: 'p1',
    stepUpdates: [
      { id: 'step-1', status: 'done' },
      { id: 'missing-step', status: 'done' },
    ],
  });
  eq('未知 stepId 拒绝返回 step-not-found', badPatch.ok, false);
  eq('未知 stepId reason', badPatch.reason, 'step-not-found');
  eq('原子拒绝不得部分修改 step-1', store.read('e1', 'p1').steps[0].status, 'in_progress');
});

await runCase('1b. player > self 优先级保护（覆写/清空阻断、0步保护、全部完成后解锁）与 bodyId 竞态防护', async () => {
  let now = 1_800_000_100_000;
  const store = new PlayGoalStore({ now: () => now });

  // 先设立 self 目标，然后玩家指令直接覆盖
  store.setGoal({
    entityId: 'e1',
    pluginId: 'p1',
    bodyId: 'body-1',
    goalId: 'g-self-1',
    title: '随便巡逻',
    source: 'self',
    steps: [{ id: 's1', label: '巡视', status: 'in_progress' }],
  });
  now += 1000;
  const pGoal = store.setGoal({
    entityId: 'e1',
    pluginId: 'p1',
    bodyId: 'body-1',
    goalId: 'g-player-1',
    title: '先去北边采矿石并修好据点门',
    source: 'player',
    steps: [
      { id: 'mine', label: '采集矿石', status: 'in_progress' },
      { id: 'repair', label: '修好据点门', status: 'pending' },
    ],
  });
  eq('player 可覆盖已有 self 目标', pGoal.ok, true);
  eq('当前目标为 g-player-1', store.read('e1', 'p1').goalId, 'g-player-1');

  // 活跃 player 目标不可被 self 覆写或清空
  const selfOverwrite = store.setGoal({
    entityId: 'e1',
    pluginId: 'p1',
    title: '自主去采集浆果',
    source: 'self',
    steps: [{ label: '采浆果' }],
  });
  eq('self 覆写活跃 player 目标被拒', selfOverwrite.ok, false);
  eq('self 覆写拒因 player-goal-active', selfOverwrite.reason, 'player-goal-active');
  eq('原 player 目标完好保留', store.read('e1', 'p1').goalId, 'g-player-1');

  const selfClear = store.clearGoal({ entityId: 'e1', pluginId: 'p1', source: 'self' });
  eq('self 清理活跃 player 目标被拒', selfClear.ok, false);
  eq('self 清理拒因 player-goal-active', selfClear.reason, 'player-goal-active');
  eq('原 player 目标未被清理', store.read('e1', 'p1')?.goalId, 'g-player-1');

  // goalId 不匹配时拒绝更新或清理
  const mismatch = store.updateGoalStep({
    entityId: 'e1',
    pluginId: 'p1',
    goalId: 'wrong-goal',
    stepId: 'mine',
    status: 'done',
  });
  eq('goalId 不匹配拒绝', mismatch.reason, 'goal-id-mismatch');

  // 推进步骤并设置/自动清理 blocker
  now += 2000;
  const step1 = store.updateGoalStep({
    entityId: 'e1',
    pluginId: 'p1',
    stepId: 'mine',
    status: 'blocked',
    blocker: '缺少石镐',
  });
  eq('设置阻塞原因', step1.goal.blocker, '缺少石镐');

  now += 2000;
  const stepDone = store.updateGoalStep({
    entityId: 'e1',
    pluginId: 'p1',
    stepUpdates: [
      { id: 'mine', status: 'done' },
      { id: 'repair', status: 'done' },
    ],
  });
  eq('全部步骤完成', isPlayGoalCompleted(stepDone.goal), true);
  eq('全部步骤完成后自动清除旧 blocker', stepDone.goal.blocker, null);

  // 全部步骤完成后，self 可以接管设置下一目标
  now += 1000;
  const nextSelf = store.setGoal({
    entityId: 'e1',
    pluginId: 'p1',
    goalId: 'g-self-2',
    title: '准备夜晚照明',
    source: 'self',
    steps: [{ id: 'torch', label: '放置火把', status: 'pending' }],
  });
  eq('player 目标完成后 self 可设立新目标', nextSelf.ok, true);
  eq('新目标生效', store.read('e1', 'p1').goalId, 'g-self-2');

  // 0 步 player 目标在 player 显式清理/替换前同样受保护
  store.setGoal({
    entityId: 'e1',
    pluginId: 'p1',
    bodyId: 'body-1',
    goalId: 'g-player-zero',
    title: '在原地等我回来',
    source: 'player',
    steps: [],
  });
  eq('0 步 player 目标不可被 self 覆盖', store.setGoal({ entityId: 'e1', pluginId: 'p1', title: 'X', source: 'self' }).reason, 'player-goal-active');
  eq('0 步 player 目标不可被 self 清理', store.clearGoal({ entityId: 'e1', pluginId: 'p1', source: 'self' }).reason, 'player-goal-active');
  eq('player 可显式清理自己的 0 步目标', store.clearGoal({ entityId: 'e1', pluginId: 'p1', source: 'player' }).ok, true);
  eq('清理后目标为 null', store.read('e1', 'p1'), null);

  // bodyId 竞态防护：old-body 不得清理、更新或覆盖 new-body 目标
  store.setGoal({
    entityId: 'e1',
    pluginId: 'p1',
    bodyId: 'new-body',
    title: '新连接目标',
    source: 'player',
    steps: [{ id: 's-new', label: '步骤一', status: 'in_progress' }],
  });
  assert.throws(
    () =>
      store.setGoal({
        entityId: 'e1',
        pluginId: 'p1',
        bodyId: 'old-body',
        title: '旧连接覆盖尝试',
        source: 'self',
      }),
    (err) => err instanceof PlayGoalError && err.code === 'GOAL_BODY_UNKNOWN',
  );
  const staleUpdate = store.updateGoalStep({
    entityId: 'e1',
    pluginId: 'p1',
    bodyId: 'old-body',
    stepId: 's-new',
    status: 'done',
  });
  eq('old-body updateGoalStep 不得更新 new-body 目标', staleUpdate.reason, 'no-goal');
  eq('old-body 拒收后原步骤状态未变', store.read('e1', 'p1').steps[0].status, 'in_progress');

  const matchUpdate = store.updateGoalStep({
    entityId: 'e1',
    pluginId: 'p1',
    bodyId: 'new-body',
    stepId: 's-new',
    status: 'done',
  });
  eq('匹配 bodyId 的 updateGoalStep 成功', matchUpdate.ok, true);

  const staleClear = store.clearGoal({ entityId: 'e1', pluginId: 'p1', bodyId: 'old-body', source: 'player' });
  eq('old-body clearGoal 不得删掉 new-body 目标', staleClear.reason, 'no-goal');
  store.clearByPlugin('e1', 'p1', 'old-body');
  assert.ok(store.read('e1', 'p1') !== null, 'old-body clearByPlugin 不得误删 new-body 目标');

  store.reconcileBoundBody('e1', 'p1', 'newer-body');
  eq('reconcileBoundBody 驱逐不匹配的旧 body 目标', store.read('e1', 'p1'), null);
});

await runCase('1c. PlayGoalStore 目标栈（pushAsSubgoal / 自动弹栈 / popSubgoal / 4层上限 / player>self跨栈保护）', async () => {
  let now = 1_800_000_200_000;
  const store = new PlayGoalStore({ now: () => now });

  // 1. 顶层无目标时禁止 pushAsSubgoal 或 popSubgoal
  const noParentPush = store.setGoal({
    entityId: 'e-stack',
    pluginId: 'p1',
    title: '前置子目标',
    source: 'self',
    pushAsSubgoal: true,
    steps: [{ id: 's1', label: '步骤1' }],
  });
  eq('空栈 pushAsSubgoal 返回 no-parent-goal', noParentPush.ok, false);
  eq('no-parent-goal reason', noParentPush.reason, 'no-parent-goal');

  const noParentPop = store.clearGoal({
    entityId: 'e-stack',
    pluginId: 'p1',
    popSubgoal: true,
  });
  eq('空栈 popSubgoal 返回 no-goal', noParentPop.ok, false);

  // 2. 设立 player 上层目标，可用 source='self' + pushAsSubgoal=true 压入前置子目标而不覆盖 player 目标
  const rootRes = store.setGoal({
    entityId: 'e-stack',
    pluginId: 'p1',
    bodyId: 'b1',
    goalId: 'g-root',
    title: '搞定晚餐补给',
    source: 'player',
    steps: [
      { id: 'cook', label: '准备熟食', status: 'in_progress' },
      { id: 'eat', label: '补满状态', status: 'pending' },
    ],
  });
  eq('设立顶层 player 目标成功', rootRes.ok, true);

  const layer2 = store.setGoal({
    entityId: 'e-stack',
    pluginId: 'p1',
    bodyId: 'b1',
    goalId: 'g-sub-2',
    title: '制造加工台',
    source: 'self',
    pushAsSubgoal: true,
    resumeReason: '先造好加工台才能加工晚餐',
    steps: [{ id: 'craft-station', label: '凑齐石料做台子', status: 'in_progress' }],
  });
  eq('第 2 层 self 子目标压入成功', layer2.ok, true);
  eq('第 2 层 parentStack 长度=1', layer2.goal.parentStack?.length, 1);
  eq('第 2 层记录 resumeReason', layer2.goal.parentStack?.[0]?.resumeReason, '先造好加工台才能加工晚餐');

  // player>self 保护跨栈生效：self 不可直接覆盖/清空栈底还有 player 目标的当前层
  const selfOverwrite = store.setGoal({
    entityId: 'e-stack',
    pluginId: 'p1',
    bodyId: 'b1',
    title: '无关新目标',
    source: 'self',
  });
  eq('上层存在活跃 player 目标时禁止 self 覆盖', selfOverwrite.reason, 'player-goal-active');
  const selfClearAll = store.clearGoal({
    entityId: 'e-stack',
    pluginId: 'p1',
    bodyId: 'b1',
    source: 'self',
  });
  eq('上层存在活跃 player 目标时禁止 self 全清栈', selfClearAll.reason, 'player-goal-active');

  // 3. 继续压栈到 4 层上限，第 5 层被 goal-stack-full 拒绝
  const layer3 = store.setGoal({
    entityId: 'e-stack',
    pluginId: 'p1',
    bodyId: 'b1',
    goalId: 'g-sub-3',
    title: '补充石料',
    source: 'self',
    pushAsSubgoal: true,
    steps: [{ id: 'gather-stone', label: '采 8 块石料', status: 'in_progress' }],
  });
  eq('第 3 层压入成功', layer3.ok, true);
  eq('第 3 层深度=2', layer3.goal.parentStack?.length, 2);

  const layer4 = store.setGoal({
    entityId: 'e-stack',
    pluginId: 'p1',
    bodyId: 'b1',
    goalId: 'g-sub-4',
    title: '先做基础采集工具',
    source: 'self',
    pushAsSubgoal: true,
    steps: [{ id: 'craft-tool', label: '凑木料做基础工具', status: 'in_progress' }],
  });
  eq(`第 ${String(PLAY_GOAL_MAX_STACK_DEPTH)} 层压入成功`, layer4.ok, true);
  eq('最大栈深 parentStack 长度=MAX-1', layer4.goal.parentStack?.length, PLAY_GOAL_MAX_STACK_DEPTH - 1);

  const layer5 = store.setGoal({
    entityId: 'e-stack',
    pluginId: 'p1',
    bodyId: 'b1',
    title: '超出深度第5层',
    source: 'self',
    pushAsSubgoal: true,
    steps: [{ id: 'x', label: 'x' }],
  });
  eq('超出 4 层上限返回 goal-stack-full', layer5.reason, 'goal-stack-full');

  // 4. 完成第 4 层自动弹回第 3 层
  const pop4 = store.updateGoalStep({
    entityId: 'e-stack',
    pluginId: 'p1',
    bodyId: 'b1',
    stepId: 'craft-tool',
    status: 'done',
  });
  eq('完成第 4 层自动弹栈成功', pop4.ok, true);
  eq('poppedSubgoal 为 g-sub-4', pop4.poppedSubgoal?.goalId, 'g-sub-4');
  eq('goal 回到 g-sub-3', pop4.goal?.goalId, 'g-sub-3');
  eq('弹栈后当前目标 id=g-sub-3', store.read('e-stack', 'p1')?.goalId, 'g-sub-3');

  // 5. 手动 popSubgoal 放弃第 3 层回到第 2 层
  const manualPop3 = store.clearGoal({
    entityId: 'e-stack',
    pluginId: 'p1',
    bodyId: 'b1',
    source: 'self',
    popSubgoal: true,
  });
  eq('self 手动 popSubgoal 关闭自身子目标回到第 2 层', manualPop3.ok, true);
  eq('手动 popSubgoal 后 restoredGoal=g-sub-2', manualPop3.restoredGoal?.goalId, 'g-sub-2');

  // 6. 完成第 2 层自动弹回顶层 player 目标 g-root
  const pop2 = store.updateGoalStep({
    entityId: 'e-stack',
    pluginId: 'p1',
    bodyId: 'b1',
    stepId: 'craft-station',
    status: 'done',
  });
  eq('第 2 层完成自动弹回顶层 player 目标 g-root', pop2.goal.goalId, 'g-root');
  eq('弹回顶层后 parentStack 省略/空', pop2.goal.parentStack, undefined);
  const topPopFail = store.clearGoal({
    entityId: 'e-stack',
    pluginId: 'p1',
    bodyId: 'b1',
    source: 'player',
    popSubgoal: true,
  });
  eq('已在顶层时 popSubgoal 返回 no-parent-goal', topPopFail.reason, 'no-parent-goal');

  // 7. 自动生成的 goalId 不与栈内显式 ID 冲突，且禁止压入初始全 done 的子目标
  const collisionStore = new PlayGoalStore({ now: () => 2000 });
  collisionStore.setGoal({
    entityId: 'e-id',
    pluginId: 'p1',
    bodyId: 'b1',
    goalId: 'goal-1',
    title: '显式顶层 goal-1',
    source: 'player',
    steps: [{ id: 's1', label: '步骤一', status: 'in_progress' }],
  });
  const pushedAutoId = collisionStore.setGoal({
    entityId: 'e-id',
    pluginId: 'p1',
    bodyId: 'b1',
    title: '省略 ID 子目标',
    source: 'self',
    pushAsSubgoal: true,
    steps: [{ label: '前置动作' }],
  });
  eq('自动生成的子目标 ID 自动避开父帧 goal-1', pushedAutoId.ok && pushedAutoId.goal.goalId !== 'goal-1', true);
  assert.throws(
    () =>
      collisionStore.setGoal({
        entityId: 'e-id',
        pluginId: 'p1',
        bodyId: 'b1',
        title: '初始即完成子目标',
        source: 'self',
        pushAsSubgoal: true,
        steps: [{ id: 'done-already', label: '已完成', status: 'done' }],
      }),
    PlayGoalError,
    'pushAsSubgoal 传入全部 done 步骤必须被拒绝',
  );
});

// ===========================================================================
// 2. Cordis @wisp/play 集成：工具显隐、防伪造、动态上下文与 4 点清理
// ===========================================================================
console.log('\n=== 2. Cordis @wisp/play 目标工具、上下文与生命周期清理 ===');

await runCase('2a. 纯聊天/未入场/后台循环零污染，入场后工具与 play-goal 完整可用且零地址泄漏', async () => {
  const h = await createFullHarness();
  try {
    const chat = await h.attachEntity('纯聊');
    const player = await h.attachEntity('游玩');

    let releaseJoin = null;
    let markJoinEntered = null;
    const joinEntered = new Promise((r) => {
      markJoinEntered = r;
    });
    const slowFake = makeFakeGameAdapter({
      pluginId: 'wisp-plugin-slow',
      onJoin: () =>
        new Promise((resolveJoin) => {
          markJoinEntered();
          releaseJoin = () => resolveJoin({ ok: true, bodyId: 'body-goal-1' });
        }),
    });
    h.host.rootCtx.play.registerGame(slowFake.adapter);

    // 1. 纯聊实体：零 play_* 工具，play-goal 返回 null
    const uiTrigger = makeTrigger({ sourceKind: 'ui-user' });
    const chatTools = await h.tools.listVisible({
      scope: chat.scope,
      loopId: 'main',
      loopKind: 'main',
      trigger: uiTrigger,
    });
    eq('纯聊实体可见 0 个 play_* 工具', chatTools.filter((t) => t.name.startsWith('play_')).length, 0);
    const chatGoalProvider = h.prompts
      .listContextProviders('main', chat.scope.ctx)
      .find((p) => p.name === 'play-goal');
    assert.ok(chatGoalProvider !== undefined, 'play-goal provider should register on main');
    eq('纯聊实体 play-goal 返回 null', chatGoalProvider.render(chat.scope, uiTrigger), null);

    // Schema 严格可编译
    for (const name of ['play_set_goal', 'play_update_goal']) {
      const meta = h.tools.get(name);
      assert.ok(meta !== undefined, `${name} should be registered`);
      assert.deepEqual(meta.loops, ['main'], `${name} 必须严格限定 loops=['main']`);
      eq(`${name} schema 严格可编译`, compileSchema(meta.parameters).ok, true);
    }

    // 2. 慢 join 未 bindBody 前：play_set_goal/play_update_goal 隐藏、play-goal 返回 null、ctx.play.setGoal 拒收
    await h.host.control.dispatch('play.presence.report', {
      pluginId: slowFake.adapter.pluginId,
      label: '秘境服',
      address: { host: '198.51.100.7', port: 25570 },
    });
    const sit = await h.host.rootCtx.play.situationOf(player.entityId);
    const offerId = sit.offers[0].offerId;
    const target = await h.broker.resolveOfferTarget(player.entityId, offerId);
    const joinPromise = h.broker.performJoin(player.entityId, {
      offerId,
      pluginId: target.pluginId,
      saveKey: target.saveKey,
      worldKey: target.worldKey,
      chosenUsername: chosenNameOf(player.entityId),
    });
    await joinEntered;

    const midJoinTools = await h.tools.listVisible({
      scope: player.scope,
      loopId: 'main',
      loopKind: 'main',
      trigger: uiTrigger,
    });
    eq(
      '慢 join 未 bindBody 前隐藏 play_set_goal / play_update_goal',
      midJoinTools.some((t) => t.name === 'play_set_goal' || t.name === 'play_update_goal'),
      false,
    );
    const playerGoalProvider = h.prompts
      .listContextProviders('main', player.scope.ctx)
      .find((p) => p.name === 'play-goal');
    eq('慢 join 未 bindBody 前 play-goal 返回 null', playerGoalProvider.render(player.scope, uiTrigger), null);

    // 未绑定前直接调 ctx.play.setGoal / updateGoalStep 抛 GOAL_BODY_UNKNOWN
    assert.throws(
      () =>
        h.host.rootCtx.play.setGoal({
          entityId: chat.entityId,
          pluginId: slowFake.adapter.pluginId,
          title: '未入服目标',
          source: 'self',
        }),
      (err) => err instanceof PlayGoalError && err.code === 'GOAL_BODY_UNKNOWN',
    );
    assert.throws(
      () =>
        h.host.rootCtx.play.updateGoalStep({
          entityId: chat.entityId,
          pluginId: slowFake.adapter.pluginId,
          stepId: 's1',
          status: 'done',
        }),
      (err) => err instanceof PlayGoalError && err.code === 'GOAL_BODY_UNKNOWN',
    );

    releaseJoin();
    const joinRes = await joinPromise;
    eq('慢 join 放行成功', joinRes.ok, true);

    // 2c. 绑定后直接调用 ctx.play.goalOf / setGoal / updateGoalStep / clearGoal 集成契约验证
    assert.throws(
      () => h.host.rootCtx.play.goalOf('e\n1'),
      (err) => err instanceof PlayGoalError && err.code === 'GOAL_BAD_ARG',
    );
    eq(
      '无目标时 ctx.play.clearGoal 返回 no-goal',
      h.host.rootCtx.play.clearGoal({
        entityId: player.entityId,
        pluginId: slowFake.adapter.pluginId,
        source: 'self',
      }).reason,
      'no-goal',
    );
    assert.throws(
      () =>
        h.host.rootCtx.play.setGoal({
          entityId: player.entityId,
          pluginId: slowFake.adapter.pluginId,
          bodyId: 'wrong-body-id',
          title: '错 body 设定尝试',
          source: 'self',
        }),
      (err) => err instanceof PlayGoalError && err.code === 'GOAL_BODY_UNKNOWN',
    );
    assert.throws(
      () =>
        h.host.rootCtx.play.updateGoalStep({
          entityId: player.entityId,
          pluginId: slowFake.adapter.pluginId,
          bodyId: 'wrong-body-id',
          stepId: 's1',
          status: 'done',
        }),
      (err) => err instanceof PlayGoalError && err.code === 'GOAL_BODY_UNKNOWN',
    );
    eq(
      '无目标时 ctx.play.updateGoalStep 返回 no-goal',
      h.host.rootCtx.play.updateGoalStep({
        entityId: player.entityId,
        pluginId: slowFake.adapter.pluginId,
        stepId: 's1',
        status: 'done',
      }).reason,
      'no-goal',
    );
    const svcSet = h.host.rootCtx.play.setGoal({
      entityId: player.entityId,
      pluginId: slowFake.adapter.pluginId,
      goalId: 'g-svc-1',
      title: '服务接口直调验证',
      source: 'player',
      steps: [
        { id: 's1', label: '步骤一', status: 'in_progress' },
        { id: 's2', label: '步骤二', status: 'pending' },
      ],
    });
    eq('ctx.play.setGoal 成功', svcSet.ok, true);
    eq(
      '错 bodyId 调用 ctx.play.clearGoal 返回 no-goal 且不误删当前目标',
      h.host.rootCtx.play.clearGoal({
        entityId: player.entityId,
        pluginId: slowFake.adapter.pluginId,
        bodyId: 'wrong-body-id',
        source: 'player',
      }).reason,
      'no-goal',
    );
    eq(
      '错 goalId 调用 ctx.play.clearGoal 返回 goal-id-mismatch',
      h.host.rootCtx.play.clearGoal({
        entityId: player.entityId,
        pluginId: slowFake.adapter.pluginId,
        goalId: 'wrong-goal-id',
        source: 'player',
      }).reason,
      'goal-id-mismatch',
    );
    eq(
      'ctx.play.updateGoalStep goalId 不匹配返回 goal-id-mismatch',
      h.host.rootCtx.play.updateGoalStep({
        entityId: player.entityId,
        pluginId: slowFake.adapter.pluginId,
        goalId: 'wrong-goal-id',
        stepId: 's1',
        status: 'done',
      }).reason,
      'goal-id-mismatch',
    );
    eq(
      'ctx.play.updateGoalStep 未知步骤返回 step-not-found',
      h.host.rootCtx.play.updateGoalStep({
        entityId: player.entityId,
        pluginId: slowFake.adapter.pluginId,
        stepId: 'unknown-step',
        status: 'done',
      }).reason,
      'step-not-found',
    );
    const svcUpd1 = h.host.rootCtx.play.updateGoalStep({
      entityId: player.entityId,
      pluginId: slowFake.adapter.pluginId,
      stepId: 's1',
      status: 'done',
    });
    eq('ctx.play.updateGoalStep 更新 s1 成功', svcUpd1.ok, true);
    eq('部分完成时 self clearGoal 仍被拒绝', h.host.rootCtx.play.clearGoal({
      entityId: player.entityId,
      pluginId: slowFake.adapter.pluginId,
      source: 'self',
    }).reason, 'player-goal-active');
    const svcUpd2 = h.host.rootCtx.play.updateGoalStep({
      entityId: player.entityId,
      pluginId: slowFake.adapter.pluginId,
      stepId: 's2',
      status: 'done',
    });
    eq('ctx.play.updateGoalStep 全部完成', isPlayGoalCompleted(svcUpd2.goal), true);
    const svcClr = h.host.rootCtx.play.clearGoal({
      entityId: player.entityId,
      pluginId: slowFake.adapter.pluginId,
      source: 'self',
    });
    eq('全部完成后 ctx.play.clearGoal(self) 成功', svcClr.ok, true);
    eq('清理后 ctx.play.goalOf 返回 null', h.host.rootCtx.play.goalOf(player.entityId), null);

    // 3. 入场后 main 循环可见 play_set_goal / play_update_goal；reflection 循环仍为 0
    const mainTools = await h.tools.listVisible({
      scope: player.scope,
      loopId: 'main',
      loopKind: 'main',
      trigger: uiTrigger,
    });
    eq('main 循环可见 play_set_goal', mainTools.some((t) => t.name === 'play_set_goal'), true);
    eq('main 循环可见 play_update_goal', mainTools.some((t) => t.name === 'play_update_goal'), true);

    const reflTools = await h.tools.listVisible({
      scope: player.scope,
      loopId: 'reflection-1',
      loopKind: 'reflection',
      trigger: uiTrigger,
    });
    eq('reflection 循环可见 0 个 play_* 工具', reflTools.filter((t) => t.name.startsWith('play_')).length, 0);
    const reflProviders = h.prompts.listContextProviders('reflection', player.scope.ctx);
    eq('reflection 循环无 play-goal 上下文', reflProviders.some((p) => p.name === 'play-goal'), false);

    // 4. 无目标时 play-goal 返回 null
    eq('入场但尚未立项时 play-goal 返回 null', playerGoalProvider.render(player.scope, uiTrigger), null);

    // 5. 玩家回合通过 play_set_goal 设定 player 目标，随后验证防伪造与防覆盖
    const execWithTrigger = (trig) => (call) => ({
      entityId: player.entityId,
      loopId: 'main',
      loopKind: 'main',
      turnId: `t-${call.callId}`,
      trigger: trig,
      callId: call.callId,
      stamp: h.makeStamp(player.entityId),
      signal: new AbortController().signal,
      memory: player.memory,
      concludeTurn: () => {},
      deferContext: () => {},
      recordExternalSpeech: () => {},
    });

    const [setPlayerRes] = await h.tools.executeBatch(
      [
        {
          callId: 'g-set-1',
          name: 'play_set_goal',
          arguments: {
            goalId: 'player-camp',
            title: '建立并照亮临时营地',
            source: 'player',
            steps: [
              { id: 'prep', label: '准备基础工具', status: 'in_progress' },
              { id: 'light', label: '放置照明防刷怪', status: 'pending' },
            ],
          },
        },
      ],
      execWithTrigger(makeTrigger({ sourceKind: 'ui-user' })),
      player.scope.ctx,
    );
    eq('play_set_goal 成功', setPlayerRes.isError, false);
    assert.ok(setPlayerRes.content.includes('player-camp'), setPlayerRes.content);

    // play-goal 渲染目标、步骤、当前关注步骤且绝不泄漏敏感地址/账号
    const renderedGoal = playerGoalProvider.render(player.scope, uiTrigger);
    assert.ok(typeof renderedGoal === 'string' && renderedGoal.includes('[当前游玩目标]'), renderedGoal);
    assert.ok(renderedGoal.includes('建立并照亮临时营地'), renderedGoal);
    assert.ok(renderedGoal.includes('[>] prep: 准备基础工具'), renderedGoal);
    assert.ok(renderedGoal.includes('[ ] light: 放置照明防刷怪'), renderedGoal);
    assert.ok(renderedGoal.includes('当前关注步骤：prep'), renderedGoal);
    for (const forbidden of ['198.51.100.7', '25570', chosenNameOf(player.entityId)]) {
      eq(`play-goal 绝不泄漏敏感信息 ${forbidden}`, renderedGoal.includes(forbidden), false);
    }

    // 自主回合尝试 source: 'self' 覆盖或清理 -> 被拒
    const scheduleTrigger = makeTrigger({ sourceKind: 'schedule', taskType: 'external', allowSilence: true });
    const [selfOverrideRes, selfClearRes, selfComboClearRes, spoofPlayerRes, spoofClearRes] = await h.tools.executeBatch(
      [
        {
          callId: 'g-self-ov',
          name: 'play_set_goal',
          arguments: { title: '自作主张换目标', source: 'self' },
        },
        {
          callId: 'g-self-cl',
          name: 'play_update_goal',
          arguments: { clear: true, source: 'self' },
        },
        {
          callId: 'g-self-combo-cl',
          name: 'play_update_goal',
          arguments: { stepId: 'prep', status: 'done', clear: true, source: 'self' },
        },
        {
          callId: 'g-spoof-set',
          name: 'play_set_goal',
          arguments: { title: '假冒玩家指令', source: 'player' },
        },
        {
          callId: 'g-spoof-cl',
          name: 'play_update_goal',
          arguments: { clear: true, source: 'player' },
        },
      ],
      execWithTrigger(scheduleTrigger),
      player.scope.ctx,
    );
    assert.ok(selfOverrideRes.content.includes('player-goal-active'), selfOverrideRes.content);
    assert.ok(selfClearRes.content.includes('player-goal-active'), selfClearRes.content);
    assert.ok(selfComboClearRes.content.includes('player-goal-active'), selfComboClearRes.content);
    assert.ok(spoofPlayerRes.content.includes('player-source-not-allowed'), spoofPlayerRes.content);
    assert.ok(spoofClearRes.content.includes('player-source-not-allowed'), spoofClearRes.content);
    eq('拦截后原 player 目标仍完整', h.host.rootCtx.play.goalOf(player.entityId)?.goalId, 'player-camp');
    eq('组合 clear 被拒时 prep 步骤未被部分修改', h.host.rootCtx.play.goalOf(player.entityId)?.steps[0]?.status, 'in_progress');

    // play_update_goal 推进步骤并加/消阻塞，全部完成后允许 self 清理/替换
    const [updBlock] = await h.tools.executeBatch(
      [
        {
          callId: 'g-upd-1',
          name: 'play_update_goal',
          arguments: { stepId: 'prep', status: 'blocked', blocker: '暂无工作台' },
        },
      ],
      execWithTrigger(scheduleTrigger),
      player.scope.ctx,
    );
    eq('更新阻塞成功', updBlock.isError, false);
    assert.ok(playerGoalProvider.render(player.scope, uiTrigger).includes('当前阻塞：暂无工作台'));

    const [updDone] = await h.tools.executeBatch(
      [
        {
          callId: 'g-upd-2',
          name: 'play_update_goal',
          arguments: {
            stepUpdates: [
              { id: 'prep', status: 'done' },
              { id: 'light', status: 'done' },
            ],
          },
        },
      ],
      execWithTrigger(scheduleTrigger),
      player.scope.ctx,
    );
    eq('批量完成步骤成功', updDone.isError, false);
    assert.ok(playerGoalProvider.render(player.scope, uiTrigger).includes('已完成'));

    // 已全部 done 的 player 目标：非玩家回合若试图用组合更新将步骤回退为未完成并 clear，必须在写前原子拒绝
    const [revertClearFail, orphanPopFail] = await h.tools.executeBatch(
      [
        {
          callId: 'g-revert-clear-fail',
          name: 'play_update_goal',
          arguments: { stepId: 'prep', status: 'in_progress', clear: true, source: 'self' },
        },
        {
          callId: 'g-orphan-pop-fail',
          name: 'play_update_goal',
          arguments: { stepId: 'prep', status: 'done', popSubgoal: true },
        },
      ],
      execWithTrigger(scheduleTrigger),
      player.scope.ctx,
    );
    assert.ok(revertClearFail.content.includes('player-goal-active'), revertClearFail.content);
    eq(
      '已完成 player 目标回退+clear 被拒后步骤不得被改写',
      h.host.rootCtx.play.goalOf(player.entityId)?.steps[0]?.status,
      'done',
    );
    assert.ok(orphanPopFail.content.includes('bad-args'), orphanPopFail.content);

    const [selfNext] = await h.tools.executeBatch(
      [
        {
          callId: 'g-self-next',
          name: 'play_set_goal',
          arguments: { goalId: 'self-explore', title: '巡查营地外围', source: 'self' },
        },
      ],
      execWithTrigger(scheduleTrigger),
      player.scope.ctx,
    );
    eq('player 目标完成后 self 可接续立项', selfNext.isError, false);
    eq('当前目标切换为 self-explore', h.host.rootCtx.play.goalOf(player.entityId)?.goalId, 'self-explore');

    // 6. 完整防伪造矩阵：非玩家 external、sourceActorId=null、observation、peer 与伪造 meta.escalatedByUiUser 均拒；
    //    已登记玩家账号 external 与真被吸收的 ui-user 允许设定与清理 player 目标
    await h.host.control.dispatch('play.profile.set', {
      pluginId: slowFake.adapter.pluginId,
      account: 'VerifiedSensei',
    });

    const untrustedCases = [
      { label: '陌生玩家 external', trig: makeTrigger({ sourceKind: 'external', sourceActorId: 'StrangerMob' }) },
      { label: '匿名 external(null)', trig: makeTrigger({ sourceKind: 'external', sourceActorId: null }) },
      { label: 'observation', trig: makeTrigger({ sourceKind: 'observation', sourceActorId: null }) },
      { label: 'peer', trig: makeTrigger({ sourceKind: 'peer', taskType: 'peer', sourceActorId: 'mate-1' }) },
      {
        label: 'schedule 伪造 escalatedByUiUser',
        trig: makeTrigger({ sourceKind: 'schedule', taskType: 'external', allowSilence: true, meta: { escalatedByUiUser: true } }),
      },
      {
        label: 'observation 伪造 escalatedByUiUser',
        trig: makeTrigger({ sourceKind: 'observation', sourceActorId: null, meta: { escalatedByUiUser: true } }),
      },
    ];
    for (const tc of untrustedCases) {
      const [badSet, badClear] = await h.tools.executeBatch(
        [
          { callId: `spoof-set-${tc.label}`, name: 'play_set_goal', arguments: { title: `伪造 ${tc.label}`, source: 'player' } },
          { callId: `spoof-clr-${tc.label}`, name: 'play_update_goal', arguments: { clear: true, source: 'player' } },
        ],
        execWithTrigger(tc.trig),
        player.scope.ctx,
      );
      assert.ok(badSet.content.includes('player-source-not-allowed'), `${tc.label} setGoal 应被拒：${badSet.content}`);
      assert.ok(badClear.content.includes('player-source-not-allowed'), `${tc.label} clearGoal 应被拒：${badClear.content}`);
    }

    const playerExtTrigger = makeTrigger({ sourceKind: 'external', sourceActorId: 'VerifiedSensei' });
    const [extSet] = await h.tools.executeBatch(
      [{ callId: 'ext-ok-set', name: 'play_set_goal', arguments: { goalId: 'player-ext-ok', title: '游戏内玩家指令', source: 'player', steps: [{ id: 's1', label: '执行' }] } }],
      execWithTrigger(playerExtTrigger),
      player.scope.ctx,
    );
    eq('已登记玩家 external 设定 player 目标成功', extSet.isError, false);
    assert.ok(extSet.content.includes('player-ext-ok'), extSet.content);

    const [extClear] = await h.tools.executeBatch(
      [{ callId: 'ext-ok-clr', name: 'play_update_goal', arguments: { clear: true, source: 'player' } }],
      execWithTrigger(playerExtTrigger),
      player.scope.ctx,
    );
    eq('已登记玩家 external 清理 player 目标成功', extClear.isError, false);
    eq('清理后 goalOf 为 null', h.host.rootCtx.play.goalOf(player.entityId), null);

    // 真被吸收的 ui-user（absorbedTriggers 中存在真实 ui-user）允许设立与清理 player 目标
    const absorbedUiTrigger = makeTrigger({ sourceKind: 'schedule', taskType: 'external', allowSilence: true });
    const execAbsorbed = (call) => ({
      ...execWithTrigger(absorbedUiTrigger)(call),
      absorbedTriggers: [makeTrigger({ sourceKind: 'ui-user', sourceActorId: 'user-1', content: '改做这件事' })],
    });
    const [absSet] = await h.tools.executeBatch(
      [{ callId: 'abs-ok-set', name: 'play_set_goal', arguments: { goalId: 'player-abs-ok', title: '步间吸收玩家指令', source: 'player', steps: [{ id: 's1', label: '执行' }] } }],
      execAbsorbed,
      player.scope.ctx,
    );
    eq('真实吸收 ui-user 设定 player 目标成功', absSet.isError, false);
    assert.ok(absSet.content.includes('player-abs-ok'), absSet.content);
    const [absClear] = await h.tools.executeBatch(
      [{ callId: 'abs-ok-clr', name: 'play_update_goal', arguments: { clear: true, source: 'player' } }],
      execAbsorbed,
      player.scope.ctx,
    );
    eq('真实吸收 ui-user 清理 player 目标成功', absClear.isError, false);

    // 7. 工具层与动态上下文 verifyStateBinding 失效窗口校验：先正对照证实活跃绑定下非空，再置 isBodyLive=false 验证隐藏工具、隐藏 play-goal/guidance、executeBatch 受限拒收，且 execute() 直接拦截
    const guidanceIn2a = h.prompts
      .listContextProviders('main', player.scope.ctx)
      .find((p) => p.name === 'play-autonomy-guidance');
    const disposeWorldSay2a = player.scope.ctx.tools.register(
      defineTool({
        name: 'world_say',
        description: 'Speak in game for cooldown probe',
        mode: 'write',
        loops: ['main'],
        parameters: { type: 'object', properties: { text: { type: 'string', minLength: 1 } }, required: ['text'] },
        execute(args, exec) {
          exec.recordExternalSpeech({ channel: 'sandbox-world', text: args.text });
          return { ok: true };
        },
      }),
    );
    h.host.rootCtx.play.setGoal({
      entityId: player.entityId,
      pluginId: slowFake.adapter.pluginId,
      goalId: 'live-before-stale',
      title: '失效前活跃目标',
      source: 'self',
    });
    h.stub.setScript([
      { text: '', toolCalls: [{ callId: 'sp-2a-cd', name: 'world_say', arguments: { text: '在附近探路' } }], stopReason: 'tool_use' },
      { text: '', toolCalls: [], stopReason: 'end_turn' },
    ]);
    await player.scope.enqueueTrigger({
      sourceKind: 'observation',
      sourceActorId: null,
      content: '触发自主发言冷却正对照',
      allowSilence: true,
    });
    eq('正对照准备：player 进入 cooldown', h.host.rootCtx.play.autonomyHelpGateOf(player.entityId).reason, 'cooldown');
    const beforeStaleGoalRender = playerGoalProvider.render(player.scope, uiTrigger);
    assert.ok(
      typeof beforeStaleGoalRender === 'string' && beforeStaleGoalRender.includes('失效前活跃目标'),
      `verifyStateBinding 失效前 play-goal 正对照应非空：${String(beforeStaleGoalRender)}`,
    );
    const beforeStaleGuidanceRender = guidanceIn2a.render(player.scope, makeTrigger({ sourceKind: 'observation' }));
    assert.ok(
      typeof beforeStaleGuidanceRender === 'string' && beforeStaleGuidanceRender.includes('主动发言冷却中'),
      `verifyStateBinding 失效前 play-autonomy-guidance 正对照应非空：${String(beforeStaleGuidanceRender)}`,
    );

    slowFake.liveBodies.delete(player.entityId);
    eq('verifyStateBinding 失效时 play-goal 返回 null', playerGoalProvider.render(player.scope, uiTrigger), null);
    eq(
      'verifyStateBinding 失效时 play-autonomy-guidance 返回 null',
      guidanceIn2a.render(player.scope, makeTrigger({ sourceKind: 'observation' })),
      null,
    );
    const staleBindingTools = await h.tools.listVisible({
      scope: player.scope,
      loopId: 'main',
      loopKind: 'main',
      trigger: uiTrigger,
    });
    eq(
      'verifyStateBinding 失效时隐藏 play_set_goal / play_update_goal',
      staleBindingTools.some((t) => t.name === 'play_set_goal' || t.name === 'play_update_goal'),
      false,
    );
    const [staleSetRes, staleUpdRes] = await h.tools.executeBatch(
      [
        { callId: 'stale-set', name: 'play_set_goal', arguments: { title: '僵尸写入', source: 'self' } },
        { callId: 'stale-upd', name: 'play_update_goal', arguments: { blocker: '僵尸更新' } },
      ],
      execWithTrigger(uiTrigger),
      player.scope.ctx,
    );
    eq('verifyStateBinding 失效时 executeBatch 阻止 play_set_goal', staleSetRes.isError, true);
    assert.ok(staleSetRes.content.includes('受限不可调用'), staleSetRes.content);
    eq('verifyStateBinding 失效时 executeBatch 阻止 play_update_goal', staleUpdRes.isError, true);
    assert.ok(staleUpdRes.content.includes('受限不可调用'), staleUpdRes.content);

    // 直接探针调用 execute() 验证内层 resolveVerifiedGoalBinding 也阻断未绑定写入
    const capturedTools = [];
    const directRegistry = new GameAdapterRegistry(h.host.entities);
    directRegistry.registerGame(slowFake.adapter);
    const fakeGoalStore = new PlayGoalStore({ now: () => h.clock.wallNow() });
    const fakeBroker = {
      activeWorldOf: () => ({ pluginId: slowFake.adapter.pluginId, bodyId: 'body-goal-1' }),
      situationOf: async () => ({ offers: [], current: null }),
    };
    registerPlayTools(
      {
        tools: {
          register: (def) => {
            capturedTools.push(def);
            return () => {};
          },
          restrict: () => () => {},
        },
      },
      fakeBroker,
      { registry: directRegistry, goals: fakeGoalStore },
    );
    const directSetTool = capturedTools.find((t) => t.name === 'play_set_goal');
    const directUpdTool = capturedTools.find((t) => t.name === 'play_update_goal');
    const directExec = execWithTrigger(uiTrigger)({ callId: 'direct-probe' });
    const directSetOut = await directSetTool.execute({ title: '直接绕过尝试', source: 'self' }, directExec);
    const directUpdOut = await directUpdTool.execute({ blocker: '直接绕过更新' }, directExec);
    eq('play_set_goal.execute() verifyStateBinding 失败返回 not-in-world', directSetOut.reason, 'not-in-world');
    eq('play_update_goal.execute() verifyStateBinding 失败返回 not-in-world', directUpdOut.reason, 'not-in-world');
    disposeWorldSay2a();
    h.autonomyScheduler.onPlayerInteractionStarted(player.entityId);
    assert.throws(
      () => h.host.rootCtx.play.clearGoal({ entityId: player.entityId, pluginId: slowFake.adapter.pluginId, source: 'self' }),
      (err) => err?.code === 'GOAL_BODY_UNKNOWN',
      '身体已失活且未传 bodyId 时 ctx.play.clearGoal 必须抛 GOAL_BODY_UNKNOWN',
    );
    slowFake.liveBodies.set(player.entityId, 'body-goal-1');
    h.host.rootCtx.play.clearGoal({ entityId: player.entityId, pluginId: slowFake.adapter.pluginId, source: 'self' });

    // 8. @wisp/play enrichInWorldTriggerMeta 与 recentTurns 隔离：伪造 meta.escalatedByUiUser 不得放开桌面聊天注入
    await player.memory.append({
      kind: 'event',
      eventId: 'evt-secret-ui',
      sourceKind: 'ui-user',
      sourceActorId: 'user-1',
      sourceRef: { channel: 'desktop-ui' },
      payload: {},
      createdAtMs: h.clock.wallNow() - 5000,
      disposition: 'accepted',
    });
    await player.memory.append({
      kind: 'turn',
      turnId: 'turn-secret-ui',
      eventId: 'evt-secret-ui',
      role: 'user',
      content: 'DESKTOP_PRIVATE_SECRET_DO_NOT_LEAK',
      createdAtMs: h.clock.wallNow() - 5000,
      requestId: null,
      turnKind: 'chat',
    });
    const reqIdxBeforeSpoofMeta = h.stub.requests.length;
    h.stub.setScript([{ text: '', toolCalls: [{ callId: 'sil-spoof-meta', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' }]);
    await player.scope.enqueueTrigger({
      sourceKind: 'external',
      taskType: 'external',
      sourceActorId: 'StrangerMob',
      content: '陌生角色发言',
      allowSilence: true,
      meta: { escalatedByUiUser: true },
    });
    const spoofReqText = h.stub.requests[reqIdxBeforeSpoofMeta].messages.map((m) => m.content).join('\n');
    eq(
      '在场 external 伪造 meta.escalatedByUiUser 仍压制桌面近期聊天',
      spoofReqText.includes('DESKTOP_PRIVATE_SECRET_DO_NOT_LEAK'),
      false,
    );
    const reqIdxBeforeSpoofObs = h.stub.requests.length;
    h.stub.setScript([{ text: '', toolCalls: [{ callId: 'sil-spoof-obs', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' }]);
    await player.scope.enqueueTrigger({
      sourceKind: 'observation',
      sourceActorId: null,
      content: '环境观察消息',
      allowSilence: true,
      meta: { escalatedByUiUser: true },
    });
    const spoofObsReqText = h.stub.requests[reqIdxBeforeSpoofObs].messages.map((m) => m.content).join('\n');
    eq(
      '在场 observation 伪造 meta.escalatedByUiUser 仍压制桌面近期聊天',
      spoofObsReqText.includes('DESKTOP_PRIVATE_SECRET_DO_NOT_LEAK'),
      false,
    );
    const reqIdxBeforeRealUi = h.stub.requests.length;
    h.stub.setScript([uiSayFrame('ui-real-1', '收到了')]);
    await player.scope.enqueueTrigger({
      sourceKind: 'ui-user',
      sourceActorId: 'user-1',
      content: '在不在',
      allowSilence: false,
    });
    const realUiReqText = h.stub.requests[reqIdxBeforeRealUi].messages.map((m) => m.content).join('\n');
    assert.ok(
      realUiReqText.includes('DESKTOP_PRIVATE_SECRET_DO_NOT_LEAK'),
      '正对照：真实 ui-user 必须正常携带近期桌面聊天',
    );
  } finally {
    await h.destroy();
  }
});

await runCase('2b. 全生命周期清理：leave / replaceCurrent / onSessionAbort / onBodyLost / 插件卸载 / 实体离场 / Gate halt / host.dispose', async () => {
  const h = await createFullHarness();
  try {
    const { entityId, scope } = await h.attachEntity('清理测试');
    const fake = makeFakeGameAdapter({ pluginId: 'wisp-plugin-clean-goal' });
    const disposeAdapter = h.host.rootCtx.play.registerGame(fake.adapter);

    // 1) leave 清理
    await h.joinWorldForEntity(entityId, fake);
    h.host.rootCtx.play.setGoal({
      entityId,
      pluginId: fake.adapter.pluginId,
      title: '离场测试目标',
      source: 'player',
      steps: [{ label: '步骤一' }],
    });
    assert.ok(h.host.rootCtx.play.goalOf(entityId) !== null);
    await h.broker.performLeave(entityId, { reason: 'done' });
    eq('performLeave 后 goalOf 返回 null', h.host.rootCtx.play.goalOf(entityId), null);

    // 2) onBodyLost 清理（重启新会话前为 null，不会把上局 player 锁带入新局）
    h.clock.advance(60_001);
    await h.joinWorldForEntity(entityId, fake);
    eq('重连新局初始 goalOf 为 null', h.host.rootCtx.play.goalOf(entityId), null);
    h.host.rootCtx.play.setGoal({
      entityId,
      pluginId: fake.adapter.pluginId,
      title: '断线测试目标',
      source: 'player',
    });
    fake.emitBodyLost(entityId, 'died', 'fell');
    for (
      let w = 0;
      w < 400 &&
      (h.broker.activeWorldOf(entityId) !== null || h.host.rootCtx.play.goalOf(entityId) !== null);
      w += 1
    ) {
      await new Promise((r) => setTimeout(r, 5));
    }
    eq('onBodyLost(died) 后 goalOf 返回 null', h.host.rootCtx.play.goalOf(entityId), null);

    // 3) Gate halting / halted 清理
    h.clock.advance(60_001);
    await h.joinWorldForEntity(entityId, fake);
    h.host.rootCtx.play.setGoal({
      entityId,
      pluginId: fake.adapter.pluginId,
      title: '急停测试目标',
      source: 'player',
    });
    assert.ok(h.host.rootCtx.play.goalOf(entityId) !== null);
    h.gate.setPhase('halting');
    h.gate.setPhase('halted');
    eq('Gate halt 后 goalOf 返回 null', h.host.rootCtx.play.goalOf(entityId), null);
    h.gate.setPhase('running');

    // 4) replaceCurrent=true 切换世界 + onSessionAbort 清理
    const fake2 = makeFakeGameAdapter({ pluginId: 'wisp-plugin-clean-goal-2' });
    h.host.rootCtx.play.registerGame(fake2.adapter);
    await h.host.control.dispatch('play.presence.report', {
      pluginId: fake2.adapter.pluginId,
      label: '二号世界',
      address: { host: '198.51.100.8', port: 25571 },
    });
    const sit2 = await h.host.rootCtx.play.situationOf(entityId);
    const offer2 = sit2.offers.find((o) => o.label === '二号世界');
    assert.ok(offer2 !== undefined, '二号世界候选应存在');
    h.host.rootCtx.play.setGoal({
      entityId,
      pluginId: fake.adapter.pluginId,
      title: '一号世界旧目标',
      source: 'player',
    });
    const [switchRes] = await h.tools.executeBatch(
      [{ callId: 'sw-1', name: 'play_join_world', arguments: { offerId: offer2.offerId, replaceCurrent: true, username: chosenNameOf(entityId) } }],
      (call) => ({
        entityId,
        loopId: 'main',
        loopKind: 'main',
        turnId: `t-sw-${call.callId}`,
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
    eq('replaceCurrent 切服成功', switchRes.isError, false);
    eq('replaceCurrent 切服后旧目标清空', h.host.rootCtx.play.goalOf(entityId), null);

    // 切回失败世界验证 onSessionAbort 清理（握手期内先设目标再失败，再同适配器成功重连复查）
    let allowFailFakeJoin = false;
    let handshakeGoalCreated = false;
    let handshakeGoalVisibleDuringJoin = false;
    const failFake = makeFakeGameAdapter({
      pluginId: 'wisp-plugin-fail-join',
      onJoin: async (joinScope) => {
        if (!allowFailFakeJoin) {
          failFake.liveBodies.set(joinScope.entityId, 'handshake-abort-body');
          const preSet = h.host.rootCtx.play.setGoal({
            entityId: joinScope.entityId,
            pluginId: 'wisp-plugin-fail-join',
            bodyId: 'handshake-abort-body',
            goalId: 'abort-handshake-goal',
            title: '握手期临时玩家目标',
            source: 'player',
            steps: [{ id: 's1', label: '等待入场确认' }],
          });
          handshakeGoalCreated = preSet.ok;
          handshakeGoalVisibleDuringJoin =
            h.host.rootCtx.play.goalOf(joinScope.entityId)?.goalId === 'abort-handshake-goal';
          failFake.liveBodies.delete(joinScope.entityId);
          return { ok: false, reason: 'auth-failed', detail: 'bad token' };
        }
        return { ok: true, bodyId: 'failfake-recovered-body' };
      },
    });
    h.host.rootCtx.play.registerGame(failFake.adapter);
    await h.host.control.dispatch('play.presence.report', {
      pluginId: failFake.adapter.pluginId,
      label: '失败世界',
      address: { host: '198.51.100.9', port: 25572 },
    });
    const sitFail = await h.host.rootCtx.play.situationOf(entityId);
    const failOffer = sitFail.offers.find((o) => o.label === '失败世界');
    assert.ok(failOffer !== undefined, '失败世界候选应存在');
    const abortTarget = await h.broker.resolveOfferTarget(entityId, failOffer.offerId);
    const failJoin = await h.broker.performJoin(entityId, {
      offerId: failOffer.offerId,
      pluginId: abortTarget.pluginId,
      saveKey: abortTarget.saveKey,
      worldKey: abortTarget.worldKey,
      replaceCurrent: true,
      chosenUsername: chosenNameOf(entityId),
    });
    eq('握手期内成功设立 player 目标', handshakeGoalCreated && handshakeGoalVisibleDuringJoin, true);
    eq('失败 join 返回 ok=false', failJoin.ok, false);
    eq('onSessionAbort 后 goalOf 为 null', h.host.rootCtx.play.goalOf(entityId), null);

    allowFailFakeJoin = true;
    h.clock.advance(60_001);
    const recoveredJoin = await h.broker.performJoin(entityId, {
      offerId: failOffer.offerId,
      pluginId: abortTarget.pluginId,
      saveKey: abortTarget.saveKey,
      worldKey: abortTarget.worldKey,
      replaceCurrent: true,
      chosenUsername: chosenNameOf(entityId),
    });
    eq('同一适配器重连成功', recoveredJoin.ok, true);
    eq('同适配器重连后旧握手目标未残留', h.host.rootCtx.play.goalOf(entityId), null);
    await h.broker.performLeave(entityId, { reason: 'switch-back' });

    // 4b) 隔离验证 PlayBroker -> onSessionAbort -> PlayGoalStore.clearEntity（无 BodyUnbound 掩盖）
    const isolatedPluginId = 'wisp-plugin-isolated-abort';
    const isoDir = await makeDataDir('wisp-mk18-iso-');
    try {
      const isolatedGoals = new PlayGoalStore({ now: () => h.clock.wallNow() });
      const isolatedSaves = new PlaySaveStore({ dataDir: isoDir, now: () => new Date(h.clock.wallNow()).toISOString() });
      const isolatedPresence = new UserPresence({ dataDir: isoDir, now: () => h.clock.wallNow() });
      const isolatedSaveKey = saveKeyOf(isolatedPluginId);
      const isolatedAddr = { host: '198.51.100.77', port: 25577 };
      await isolatedPresence.report({
        pluginId: isolatedPluginId,
        address: isolatedAddr,
        addressDigest: 'world-iso-1',
        label: '隔离测试服',
        source: 'control-report',
      });
      const fakeJoinable = {
        pluginId: isolatedPluginId,
        gameId: 'isolated-game',
        displayName: 'Isolated Game',
        saveKey: isolatedSaveKey,
        active: true,
        addressSchema: {
          type: 'object',
          properties: { host: { type: 'string' }, port: { type: 'integer' } },
          required: ['host', 'port'],
        },
        identitySchema: {
          type: 'object',
          properties: { username: { type: 'string' } },
          required: ['username'],
        },
        identityUsernameOnly: true,
      };
      let sawHandshakeGoalInIsolatedStore = false;
      const isolatedBroker = new PlayBroker({
        facade: {
          listJoinable: () => [fakeJoinable],
          validateAddress: () => ({ ok: true }),
          bindingsOf: () => [],
          isBindingLive: () => false,
          bindBody: async (req) => {
            isolatedGoals.setGoal({
              entityId: req.entityId,
              pluginId: req.pluginId,
              bodyId: 'iso-handshake-body',
              goalId: 'iso-abort-goal',
              title: '纯握手目标',
              source: 'player',
            });
            sawHandshakeGoalInIsolatedStore =
              isolatedGoals.read(req.entityId, req.pluginId)?.goalId === 'iso-abort-goal';
            return { ok: false, reason: 'auth-failed', detail: 'rejected without BodyUnbound' };
          },
          unbindBody: async () => {},
        },
        saves: isolatedSaves,
        presence: isolatedPresence,
        now: () => h.clock.wallNow(),
        onSessionAbort: (abortedEntityId) => {
          isolatedGoals.clearEntity(abortedEntityId);
        },
      });
      const isoSit = await isolatedBroker.situationOf(entityId);
      const isoOffer = isoSit.offers.find((o) => o.label === '隔离测试服');
      assert.ok(isoOffer !== undefined, '隔离测试服候选应存在');
      const isoTarget = await isolatedBroker.resolveOfferTarget(entityId, isoOffer.offerId);
      assert.ok(isoTarget !== null, 'isoTarget 不应为 null');
      const isoFail = await isolatedBroker.performJoin(entityId, {
        offerId: isoOffer.offerId,
        pluginId: isoTarget.pluginId,
        saveKey: isoTarget.saveKey,
        worldKey: isoTarget.worldKey,
        chosenUsername: 'IsolatedBot',
      });
      eq('隔离测试握手期目标确实写入 PlayGoalStore', sawHandshakeGoalInIsolatedStore, true);
      eq('隔离测试 performJoin 失败', isoFail.ok, false);
      eq('无 BodyUnbound 时 onSessionAbort 独立清空 PlayGoalStore 目标', isolatedGoals.read(entityId, isolatedPluginId), null);
    } finally {
      await cleanup(isoDir);
    }

    // 4c) user-profile.json 合法加载正对照 + 损坏时 refreshUserAccounts fail-closed 拒认玩家账号（通过 situationOf 确定性等待 userAccountsTail 收敛）
    const profileCheckDir = await makeDataDir('wisp-mk18-corrupt-');
    const makeProbeMemory = (probeId) => ({
      ownerBadge: `owner:${probeId}`,
      async append() {},
      async readRecent() { return []; },
      async search() { return []; },
      async recall() { return { profile: [], recentEpisodes: [], matchedMemories: [] }; },
      async retract() {},
      async inspect() { return { ownerId: probeId, threadId: 0, dbPath: `:memory:${probeId}`, userVersion: 2, ownerInDb: probeId, counts: {} }; },
    });
    const mountProfileHost = async (bootId) => {
      const host = new CordisHost({
        kernel: { bootId, dataDir: profileCheckDir, gate: h.gate, clock: h.clock, version: '0.2.0-test' },
      });
      new ToolRegistryService(host.rootCtx);
      new PromptRegistryService(host.rootCtx);
      const fiber = host.rootCtx.plugin(playPlugin, { dataDir: profileCheckDir, now: () => h.clock.wallNow() });
      await fiber.inertia;
      host.rootCtx.play.registerGame(makeFakeGameAdapter({ pluginId: isolatedPluginId }).adapter);
      await host.entities.attachEntity({
        entityId: 'probe',
        memory: makeProbeMemory('probe'),
        persona: makePersona('探针'),
        config: makeEntityConfig('probe', '探针'),
      });
      return host;
    };
    try {
      const writerHost = await mountProfileHost('boot-profile-write');
      await writerHost.control.dispatch('play.profile.set', {
        pluginId: isolatedPluginId,
        account: 'SenseiUser',
      });
      await writerHost.dispose();

      // 正对照：合法 user-profile.json 重启预载并经 situationOf('probe') 等待 userAccountsTail 收敛后为 true
      const validHost = await mountProfileHost('boot-profile-valid');
      await validHost.rootCtx.play.situationOf('probe');
      eq('合法 user-profile.json 启动预载 isUserAccount 返回 true', validHost.rootCtx.play.isUserAccount(isolatedPluginId, 'SenseiUser'), true);
      await validHost.dispose();

      // 坏文件对照：覆盖写入损坏 JSON，经 situationOf('probe') 等待 userAccountsTail 收敛后 fail-closed 返回 false
      await mkdir(join(profileCheckDir, 'kernel'), { recursive: true });
      await writeFile(join(profileCheckDir, 'kernel', 'user-profile.json'), '{not-valid-json', 'utf8');
      const corruptHost = await mountProfileHost('boot-profile-corrupt');
      await corruptHost.rootCtx.play.situationOf('probe');
      eq('损坏 user-profile.json 启动时 isUserAccount fail-closed 返回 false', corruptHost.rootCtx.play.isUserAccount(isolatedPluginId, 'SenseiUser'), false);
      await corruptHost.dispose();
    } finally {
      await cleanup(profileCheckDir);
    }

    // 5) 插件卸载清理
    h.clock.advance(60_001);
    await h.joinWorldForEntity(entityId, fake);
    h.host.rootCtx.play.setGoal({
      entityId,
      pluginId: fake.adapter.pluginId,
      title: '插件卸载目标',
      source: 'self',
    });
    disposeAdapter();
    for (
      let w = 0;
      w < 400 &&
      (h.broker.activeWorldOf(entityId) !== null || h.host.rootCtx.play.goalOf(entityId) !== null);
      w += 1
    ) {
      await new Promise((r) => setTimeout(r, 5));
    }
    eq('插件卸载后 goalOf 返回 null', h.host.rootCtx.play.goalOf(entityId), null);

    // 6) 实体离场清理 & host.dispose 清理
    await h.joinWorldForEntity(entityId, fake2, '二号测试服');
    h.host.rootCtx.play.setGoal({
      entityId,
      pluginId: fake2.adapter.pluginId,
      title: '实体离场目标',
      source: 'player',
    });
    await h.host.entities.detachEntity(scope.entityId);
    eq('实体 detach 后 goalOf 返回 null', h.host.rootCtx.play.goalOf(entityId), null);

    const { entityId: eid2 } = await h.attachEntity('停机清理');
    await h.joinWorldForEntity(eid2, fake2, '二号测试服');
    h.host.rootCtx.play.setGoal({
      entityId: eid2,
      pluginId: fake2.adapter.pluginId,
      title: '停机目标',
      source: 'player',
    });
    const playService = h.host.rootCtx.play;
    assert.ok(playService.goalOf(eid2) !== null);
    await h.host.dispose();
    eq('host.dispose 后 goalOf 返回 null', playService.goalOf(eid2), null);
  } finally {
    await h.destroy();
  }
});

// ===========================================================================
// 3. 目标驱动 `[自主巡检]`、guidance 提示、步间稳定与静默闭环
// ===========================================================================
console.log('\n=== 3. 目标驱动 [自主巡检] 与 play-autonomy-guidance ===');

await runCase('3. [自主巡检] 与 guidance 升级为目标/缺口驱动静默执行，保持配额/退避/KV-cache 稳定', async () => {
  const h = await createFullHarness();
  try {
    const { entityId, scope, memory } = await h.attachEntity('巡检者');
    const fake = makeFakeGameAdapter({
      speechChannel: { channel: 'sandbox-world', toolName: 'world_say' },
    });
    h.host.rootCtx.play.registerGame(fake.adapter);
    await h.host.control.dispatch('play.profile.set', {
      pluginId: fake.adapter.pluginId,
      account: 'SenseiUser',
    });

    scope.ctx.tools.register(
      defineTool({
        name: 'world_say',
        description: 'Speak in game',
        mode: 'write',
        loops: ['main'],
        parameters: { type: 'object', properties: { text: { type: 'string', minLength: 1 } }, required: ['text'] },
        execute(args, exec) {
          exec.recordExternalSpeech({ channel: 'sandbox-world', text: args.text });
          return { ok: true };
        },
      }),
    );
    scope.ctx.tools.register(
      defineTool({
        name: 'advance_clock_probe',
        description: 'Advance clock mid-turn',
        mode: 'read',
        loops: ['main'],
        parameters: { type: 'object', properties: {} },
        execute() {
          h.clock.advance(20_000);
          return { ok: true };
        },
      }),
    );

    await h.joinWorldForEntity(entityId, fake);
    // 越过 60s 入场冷却与秒级 presence 分桶，使立项前后两轮巡检工具面完全一致，专注对比 KV-cache 逐字节稳定性
    h.clock.advance(65_000);

    // 1. 尚无目标时触发一次自主巡检：LLM 调用 play_set_goal(source='self') + stay_silent
    h.stub.setScript([
      {
        text: '',
        toolCalls: [
          {
            callId: 'set-auto-1',
            name: 'play_set_goal',
            arguments: {
              goalId: 'auto-kit',
              title: '补齐基础工具与防护装备',
              source: 'self',
              steps: [
                { id: 'kit', label: '采集素材制作工具', status: 'in_progress' },
                { id: 'shield', label: '补充护具', status: 'pending' },
              ],
            },
          },
        ],
        stopReason: 'tool_use',
      },
      {
        text: '先安静把工具做出来，暂时不喊老师。',
        toolCalls: [{ callId: 'sil-auto-1', name: 'stay_silent', arguments: { reason: 'quiet_progress' } }],
        stopReason: 'tool_use',
      },
    ]);

    const commits = [];
    const unsubCommit = h.host.rootCtx.on('turn/post-commit', (rec) => commits.push(rec));
    await h.timerHarness.fireNext();
    for (let w = 0; w < 400 && commits.length < 1; w += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }

    eq('第 1 次巡检静默提交', commits[0].outcome.status, 'silent');
    eq('巡检调用 play_set_goal 后目标已写入', h.host.rootCtx.play.goalOf(entityId)?.goalId, 'auto-kit');
    eq('静默巡检零 chat 入库', (await memory.readRecent(10, { kinds: ['chat'] })).length, 0);

    // 检查发给 StubGateway 的首轮请求文本：应体现性格/视角自主选择与玩家指令优先，不再是被动维持现状或硬派 KPI
    const firstReqText = h.stub.requests[0].messages.map((m) => m.content).join('\n');
    assert.ok(firstReqText.includes('[自主巡检]'), 'trigger 应带 [自主巡检]');
    assert.ok(firstReqText.includes('play_set_goal'), '无目标巡检应提示用 play_set_goal 立项');
    assert.ok(firstReqText.includes('stay_silent'), '应引导常规推进调用 stay_silent 静默收尾');
    assert.ok(
      firstReqText.includes('由你结合当前世界状态自行决定是否行动') &&
        firstReqText.includes('stay_silent') &&
        firstReqText.includes('player > self'),
      '巡检与 guidance 应只给出客观节拍与 player > self 优先级，不做玩法说教',
    );
    eq('摒弃旧版被动维持现状文案', firstReqText.includes('若维持现状且无需与用户交谈'), false);
    assert.ok(firstReqText.includes('[自主游玩节律指引]'), '应包含 play-autonomy-guidance');
    eq('guidance 摒弃旧版「可在不变更模式时调用」被动文案', firstReqText.includes('可在不变更模式时调用'), false);

    // 2. 已有活跃目标后再次巡检：触发文本与 play-goal 上下文均携带当前目标与下一步，且无增量 delta
    // 此时 presence 已处于 2 分钟分桶初段（2m05s -> 2m25s），专注校验 play-goal 与 guidance 步间字节稳定
    h.clock.advance(40_000);
    const reqIdxBeforeSecond = h.stub.requests.length;
    h.stub.setScript([
      {
        text: '',
        toolCalls: [{ callId: 'probe-1', name: 'advance_clock_probe', arguments: {} }],
        stopReason: 'tool_use',
      },
      {
        text: '',
        toolCalls: [{ callId: 'sil-auto-2', name: 'stay_silent', arguments: {} }],
        stopReason: 'tool_use',
      },
    ]);
    await h.timerHarness.fireNext();
    for (let w = 0; w < 400 && commits.length < 2; w += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }

    const step0 = h.stub.requests[reqIdxBeforeSecond];
    const step1 = h.stub.requests[reqIdxBeforeSecond + 1];
    const firstTurnStep0 = h.stub.requests[0];
    const step0Text = step0.messages.map((m) => m.content).join('\n');
    assert.ok(step0Text.includes('[当前游玩目标] 补齐基础工具与防护装备'), '应注入 play-goal 动态上下文');
    assert.ok(step0Text.includes('当前目标：「补齐基础工具与防护装备」'), '巡检 trigger 应总结当前目标与下一步');
    const countDeltas = (msgs) =>
      msgs.filter((m) => typeof m.content === 'string' && m.content.includes('[dynamic_context_delta]')).length;
    eq('多步巡检跨 20s 墙钟零额外 dynamic_context_delta', countDeltas(step1.messages), countDeltas(step0.messages));
    eq(
      '多步巡检 messages[0] system 前缀逐字节稳定',
      JSON.stringify(step1.messages[0]),
      JSON.stringify(step0.messages[0]),
    );
    eq(
      '多步巡检 tools 列表逐字节稳定',
      JSON.stringify(step1.tools),
      JSON.stringify(step0.tools),
    );
    eq(
      '立项前后跨越回合 messages[0] 仍逐字节稳定',
      JSON.stringify(step0.messages[0]),
      JSON.stringify(firstTurnStep0.messages[0]),
    );
    eq(
      '立项前后跨越回合 tools 列表仍逐字节稳定',
      JSON.stringify(step0.tools),
      JSON.stringify(firstTurnStep0.tools),
    );

    // 2b. 0 步目标文案不诱导空转调用 play_update_goal
    const zeroStepPlayerRender = renderPlayGoalContext({
      goalId: 'g-zero-p',
      title: '暂且按兵不动',
      source: 'player',
      steps: [],
      blocker: null,
      updatedAtMs: 1,
    });
    assert.ok(
      typeof zeroStepPlayerRender === 'string' && zeroStepPlayerRender.includes('无需空转调用 play_update_goal'),
      zeroStepPlayerRender,
    );
    h.host.rootCtx.play.setGoal({
      entityId,
      pluginId: fake.adapter.pluginId,
      goalId: 'g-zero-p',
      title: '暂且按兵不动',
      source: 'player',
      steps: [],
    });
    const guidanceProvider = h.prompts.listContextProviders('main', scope.ctx).find((p) => p.name === 'play-autonomy-guidance');
    const dispatchedScheduleTriggers = [];
    const origEnqueue = scope.loops.main.enqueueTrigger.bind(scope.loops.main);
    scope.loops.main.enqueueTrigger = async (trig) => {
      if (trig.sourceKind === 'schedule') {
        dispatchedScheduleTriggers.push(trig);
      }
      return await origEnqueue(trig);
    };
    const reqIdxBeforeZero = h.stub.requests.length;
    h.stub.setScript([{ text: '', toolCalls: [{ callId: 'sil-z', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' }]);
    await h.timerHarness.fireNext();
    for (let w = 0; w < 400 && commits.length < 3; w += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    const zeroTrig = dispatchedScheduleTriggers[0];
    assert.ok(zeroTrig.content.includes('无拆分步骤') && zeroTrig.content.includes('勿空转调用 play_update_goal'), zeroTrig.content);
    const zeroReqText = h.stub.requests[reqIdxBeforeZero].messages.map((m) => m.content).join('\n');
    assert.ok(
      zeroReqText.includes('无拆分步骤') && zeroReqText.includes('无需空转调用 play_update_goal'),
      `0 步目标回合请求应包含无拆分步骤与 play-goal 防空转说明：${zeroReqText}`,
    );
    eq('回合结束后已回收 authorized event（guidance 退回 null）', guidanceProvider.render(scope, zeroTrig), null);

    // 3. 验证 helpGate 退避保留「主动发言退避中」、按 activeGoal（空/0步/有步骤）分支及玩家/peer 抑制
    h.stub.setScript([
      { text: '', toolCalls: [{ callId: 'sp-1', name: 'world_say', arguments: { text: '遇到危险' } }], stopReason: 'tool_use' },
      { text: '', toolCalls: [], stopReason: 'end_turn' },
    ]);
    await scope.enqueueTrigger({ sourceKind: 'observation', content: '环境警示 1', allowSilence: true });
    for (let w = 0; w < 400 && commits.length < 4; w += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    h.clock.advance(46_000);
    h.stub.setScript([
      { text: '', toolCalls: [{ callId: 'sp-2', name: 'world_say', arguments: { text: '还是危险' } }], stopReason: 'tool_use' },
      { text: '', toolCalls: [], stopReason: 'end_turn' },
    ]);
    await scope.enqueueTrigger({ sourceKind: 'observation', content: '环境警示 2', allowSilence: true });
    for (let w = 0; w < 400 && commits.length < 5; w += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    eq('连续 2 次未回应进入 backoff', h.host.rootCtx.play.autonomyHelpGateOf(entityId).reason, 'backoff');

    // 3a. backoff + 无活跃目标时，[自主巡检] 应提示 play_set_goal 而非 play_update_goal
    h.host.rootCtx.play.clearGoal({ entityId, pluginId: fake.adapter.pluginId, source: 'player' });
    h.stub.setScript([{ text: '', toolCalls: [{ callId: 'sil-bo-0', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' }]);
    await h.timerHarness.fireNext();
    for (let w = 0; w < 400 && commits.length < 6; w += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    const backoffEmptyContent = dispatchedScheduleTriggers[1].content;
    assert.ok(backoffEmptyContent.includes('主动求助静默退避中'), backoffEmptyContent);
    assert.ok(backoffEmptyContent.includes('play_set_goal'), backoffEmptyContent);
    eq('backoff 无目标时不应提及 play_update_goal', backoffEmptyContent.includes('play_update_goal'), false);

    // 3b. backoff + 含步骤目标时，[自主巡检] 应提示 play_update_goal
    h.host.rootCtx.play.setGoal({
      entityId,
      pluginId: fake.adapter.pluginId,
      title: '推进阶段步骤',
      source: 'self',
      steps: [{ id: 's1', label: '第一步' }],
    });
    h.clock.advance(5_000);
    h.stub.setScript([{ text: '', toolCalls: [{ callId: 'sil-bo-1', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' }]);
    await h.timerHarness.fireNext();
    for (let w = 0; w < 40 && commits.length < 7; w += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    const backoffStepContent = dispatchedScheduleTriggers[2].content;
    assert.ok(backoffStepContent.includes('进度同步使用 play_update_goal'), backoffStepContent);

    // 3c. backoff + 0 步目标时，[自主巡检] 末行应提示勿空转调用 play_update_goal
    h.host.rootCtx.play.setGoal({
      entityId,
      pluginId: fake.adapter.pluginId,
      title: '零步退避目标',
      source: 'self',
      steps: [],
    });
    h.clock.advance(5_000);
    h.stub.setScript([{ text: '', toolCalls: [{ callId: 'sil-bo-z', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' }]);
    await h.timerHarness.fireNext();
    for (let w = 0; w < 40 && commits.length < 8; w += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    const backoffZeroContent = dispatchedScheduleTriggers[3].content;
    const backoffZeroLastLine = backoffZeroContent.trimEnd().split('\n').at(-1) ?? '';
    assert.ok(
      backoffZeroLastLine.includes('主动求助静默退避中') && backoffZeroLastLine.includes('勿空转调用 play_update_goal'),
      `backoff 0 步目标末行断言失败：${backoffZeroLastLine}`,
    );
    eq('backoff 0 步目标末行不应建议并调用 play_update_goal', backoffZeroLastLine.includes('并调用 play_update_goal'), false);
    eq('backoff 0 步目标全文不应建议并调用 play_update_goal', backoffZeroContent.includes('并调用 play_update_goal'), false);

    // 3d. backoff + 已完成目标时，[自主巡检] 应提示当前目标已完成并调用 play_set_goal
    h.host.rootCtx.play.setGoal({
      entityId,
      pluginId: fake.adapter.pluginId,
      title: '已完成退避目标',
      source: 'self',
      steps: [{ id: 'done-1', label: '已完成', status: 'done' }],
    });
    h.clock.advance(5_000);
    h.stub.setScript([{ text: '', toolCalls: [{ callId: 'sil-bo-d', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' }]);
    await h.timerHarness.fireNext();
    for (let w = 0; w < 40 && commits.length < 9; w += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    unsubCommit();
    const backoffDoneContent = dispatchedScheduleTriggers[4].content;
    assert.ok(
      backoffDoneContent.includes('主动求助静默退避中') &&
        backoffDoneContent.includes('当前目标已完成') &&
        backoffDoneContent.includes('play_set_goal'),
      backoffDoneContent,
    );
    eq('backoff 已完成目标不应提及 play_update_goal', backoffDoneContent.includes('play_update_goal'), false);

    const obsGuidance = guidanceProvider.render(scope, makeTrigger({ sourceKind: 'observation' }));
    assert.ok(typeof obsGuidance === 'string' && obsGuidance.includes('主动发言退避中'), obsGuidance);
    const spoofObsGuidance = guidanceProvider.render(
      scope,
      makeTrigger({ sourceKind: 'observation', meta: { escalatedByUiUser: true } }),
    );
    assert.ok(
      typeof spoofObsGuidance === 'string' && spoofObsGuidance.includes('主动发言退避中'),
      `observation 伪造 meta.escalatedByUiUser 不得绕过 backoff guidance：${String(spoofObsGuidance)}`,
    );
    const spoofExtGuidance = guidanceProvider.render(
      scope,
      makeTrigger({ sourceKind: 'external', sourceActorId: 'StrangerMob', meta: { escalatedByUiUser: true } }),
    );
    assert.ok(
      typeof spoofExtGuidance === 'string' && spoofExtGuidance.includes('主动发言退避中'),
      `非玩家 external 伪造 meta.escalatedByUiUser 不得绕过 backoff guidance：${String(spoofExtGuidance)}`,
    );
    eq('ui-user 不受 guidance 约束', guidanceProvider.render(scope, makeTrigger({ sourceKind: 'ui-user' })), null);
    eq('玩家账号 external 不受 guidance 约束', guidanceProvider.render(scope, makeTrigger({ sourceKind: 'external', sourceActorId: 'SenseiUser' })), null);
    eq('peer 互聊不受 guidance 约束', guidanceProvider.render(scope, makeTrigger({ sourceKind: 'peer', taskType: 'peer', sourceActorId: 'other' })), null);

    // 非空退避正对照（obsGuidance）之后撤掉实时身体绑定，验证 verifyStateBinding 失效使 play-autonomy-guidance 退回 null
    fake.liveBodies.delete(entityId);
    eq(
      'verifyStateBinding 失效时 play-autonomy-guidance 从退避正对照退回 null',
      guidanceProvider.render(scope, makeTrigger({ sourceKind: 'observation' })),
      null,
    );
  } finally {
    await h.destroy();
  }
});

await runCase('3e. modelOverride 与 step/pre-llm：并发 isolation 契约实证 + step/pre-llm absorbedTriggers 防护直测', async () => {
  const h = await createFullHarness({
    autonomy: {
      activeIntervalMs: 1_000,
      calmIntervalMs: 2_000,
      modelOverride: { providerId: 'stub', modelId: 'stub-fast-autonomy' },
    },
  });
  const withTimeout = (promise, ms, label) => {
    let timer;
    return Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out after ${String(ms)}ms waiting for: ${label}`)), ms);
      }),
    ]).finally(() => {
      clearTimeout(timer);
    });
  };
  const waitEntry = () => {
    let resolveFn;
    const promise = new Promise((r) => {
      resolveFn = r;
    });
    h.stub.setEntryHook(async () => {
      h.stub.setEntryHook(null);
      resolveFn();
    });
    return () => withTimeout(promise, 5000, 'StubGateway invoke entry');
  };
  try {
    const { entityId, scope } = await h.attachEntity('模型路由校验');
    const fake = makeFakeGameAdapter({
      pluginId: 'wisp-plugin-model-override',
      speechChannel: { channel: 'sandbox-world', toolName: 'world_say' },
    });
    h.host.rootCtx.play.registerGame(fake.adapter);
    await h.joinWorldForEntity(entityId, fake);
    h.clock.advance(65_000);

    const turnCommits = [];
    let commitWaiter = null;
    const waitCommitCount = (targetCount, label) => {
      if (turnCommits.length >= targetCount) return Promise.resolve();
      return withTimeout(
        new Promise((resolve) => {
          commitWaiter = () => {
            if (turnCommits.length >= targetCount) {
              commitWaiter = null;
              resolve();
            }
          };
        }),
        5000,
        label,
      );
    };
    const unsubCommit = h.host.rootCtx.on('turn/post-commit', (rec) => {
      turnCommits.push(rec);
      commitWaiter?.();
    });

    // 捕获真实 schedule Step 0 的 StepPreLlmState 供直测 runPipeline(scope.ctx, 'step/pre-llm', ...)
    let capturedStepPreState = null;
    const unsubSpoofPre = scope.ctx.on('agent/pre-turn', (pre) => {
      if (pre.trigger.sourceKind === 'schedule') {
        pre.trigger = Object.freeze({
          ...pre.trigger,
          meta: Object.freeze({ ...pre.trigger.meta, escalatedByUiUser: true }),
        });
      }
      return pre;
    });
    const unsubCapturePreLlm = scope.ctx.on('step/pre-llm', (stepState) => {
      if (stepState.loopKind === 'main' && stepState.trigger.sourceKind === 'schedule' && capturedStepPreState === null) {
        capturedStepPreState = stepState;
      }
      return stepState;
    });

    // 1) 激活 schedule 回合并在 bar0 暂停期间：
    //    (a) 直测 step/pre-llm absorbedTriggers 防护（index.ts:736-745）；
    //    (b) 并发入队 observation（伪造 escalatedByUiUser），验证 schedule 不吸收且独立收敛。
    h.stub.setScript([
      {
        text: '',
        toolCalls: [
          {
            callId: 'mo-set-1',
            name: 'play_set_goal',
            arguments: { goalId: 'mo-g1', title: '巡检建模目标', source: 'self' },
          },
        ],
        stopReason: 'tool_use',
      },
      { text: '', toolCalls: [{ callId: 'mo-sil-1', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 'mo-obs-1', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' },
    ]);
    const waitTurn1Entry = waitEntry();
    const bar0 = h.stub.armBarrier();
    await h.timerHarness.fireNext();
    await waitTurn1Entry();
    unsubCapturePreLlm();
    assert.ok(capturedStepPreState !== null, '应捕获到真实 schedule 回合的 step/pre-llm 状态');
    eq('在途 schedule 回合已被授权', h.autonomyScheduler.isAuthorizedTurn(capturedStepPreState.turnId), true);
    eq('Step 0 伪造 trigger.meta.escalatedByUiUser 仍使用 autonomy modelOverride', h.stub.requests[0].modelId, 'stub-fast-autonomy');

    // (a) 在真实授权回合有效窗口内直测 step/pre-llm 对 absorbedTriggers 的判定逻辑
    const scheduleTrigWithSpoof = makeTrigger({
      eventId: capturedStepPreState.trigger.eventId,
      sourceKind: 'schedule',
      taskType: 'external',
      sourceActorId: null,
      allowSilence: true,
      meta: { escalatedByUiUser: true },
    });
    const directSpoofObsState = await runPipeline(scope.ctx, 'step/pre-llm', {
      scope: capturedStepPreState.scope,
      loopId: capturedStepPreState.loopId,
      loopKind: capturedStepPreState.loopKind,
      turnId: capturedStepPreState.turnId,
      step: 1,
      trigger: scheduleTrigWithSpoof,
      absorbedTriggers: [
        makeTrigger({
          sourceKind: 'observation',
          sourceActorId: null,
          content: '步间伪造升级观察',
          allowSilence: true,
          meta: { escalatedByUiUser: true },
        }),
      ],
      stamp: capturedStepPreState.stamp,
      providerId: 'stub',
      modelId: 'stub-model',
      messages: capturedStepPreState.messages,
      tools: capturedStepPreState.tools,
      toolChoice: capturedStepPreState.toolChoice,
      maxOutputTokens: capturedStepPreState.maxOutputTokens,
      abort: false,
    });
    eq(
      '直测 step/pre-llm：absorbedTriggers 仅含伪造 escalatedByUiUser observation 仍走 autonomy modelOverride',
      directSpoofObsState.modelId,
      'stub-fast-autonomy',
    );
    eq('直测伪造 absorbedTriggers 后授权回合保持有效', h.autonomyScheduler.isAuthorizedTurn(capturedStepPreState.turnId), true);

    const directRealUiState = await runPipeline(scope.ctx, 'step/pre-llm', {
      scope: capturedStepPreState.scope,
      loopId: capturedStepPreState.loopId,
      loopKind: capturedStepPreState.loopKind,
      turnId: capturedStepPreState.turnId,
      step: 1,
      trigger: scheduleTrigWithSpoof,
      absorbedTriggers: [
        makeTrigger({
          sourceKind: 'ui-user',
          sourceActorId: 'user-1',
          content: '步间真实桌面提问',
          allowSilence: false,
        }),
      ],
      stamp: capturedStepPreState.stamp,
      providerId: 'stub',
      modelId: 'stub-model',
      messages: capturedStepPreState.messages,
      tools: capturedStepPreState.tools,
      toolChoice: capturedStepPreState.toolChoice,
      maxOutputTokens: capturedStepPreState.maxOutputTokens,
      abort: false,
    });
    eq(
      '直测 step/pre-llm：absorbedTriggers 含真实 ui-user 不走 modelOverride 而保持主模型',
      directRealUiState.modelId,
      'stub-model',
    );

    // (b) 真实端到端并发隔离：schedule 回合不吸收并发 observation，observation 独立按主模型运行
    const pSpoofObs = scope.enqueueTrigger({
      sourceKind: 'observation',
      sourceActorId: null,
      content: '伪造升级观察消息',
      allowSilence: true,
      meta: { escalatedByUiUser: true },
    });
    bar0.release();
    const [spoofObsOutcome] = await Promise.all([
      withTimeout(pSpoofObs, 5000, 'concurrent observation outcome'),
      waitCommitCount(2, 'schedule + observation commits'),
    ]);
    unsubSpoofPre();

    const scheduleCommit1 = turnCommits[0];
    const obsCommit1 = turnCommits[1];
    eq('Schedule Turn 1 sourceKind 为 schedule', scheduleCommit1.trigger.sourceKind, 'schedule');
    eq('Schedule Turn 1 不吸收并发 observation（absorbedTriggers 未定义）', scheduleCommit1.absorbedTriggers, undefined);
    eq('Schedule Turn 1 Step 1 仍使用 autonomy modelOverride', h.stub.requests[1].modelId, 'stub-fast-autonomy');
    eq('并发 observation 独立提交且未并入 schedule turnId', spoofObsOutcome.turnId !== scheduleCommit1.turnId, true);
    eq('并发 observation 回合状态为 silent', spoofObsOutcome.status, 'silent');
    eq('并发 observation 提交记录匹配', obsCommit1.turnId, spoofObsOutcome.turnId);
    eq('并发 observation 独立回合使用主模型 stub-model', h.stub.requests[2].modelId, 'stub-model');

    // 2) 真实端到端并发隔离（schedule vs ui-user）：并发 ui-user 不被 schedule 吸收，独立使用主模型响应
    h.clock.advance(5_000);
    const reqIdxTurn2 = h.stub.requests.length;
    h.stub.setScript([
      { text: '', toolCalls: [{ callId: 'mo-sil-2', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' },
      uiSayFrame('mo-ui-2', '收到，切回主模型响应'),
    ]);
    const waitTurn2Entry = waitEntry();
    const bar1 = h.stub.armBarrier();
    await h.timerHarness.fireNext();
    await waitTurn2Entry();
    eq('Turn 2 Step 0 自主巡检使用 autonomy modelOverride', h.stub.requests[reqIdxTurn2].modelId, 'stub-fast-autonomy');

    const pRealUi = scope.enqueueTrigger({
      sourceKind: 'ui-user',
      sourceActorId: 'user-1',
      content: '切回桌面主模型聊聊',
      allowSilence: false,
    });
    bar1.release();
    const [realUiOutcome] = await Promise.all([
      withTimeout(pRealUi, 5000, 'concurrent ui-user outcome'),
      waitCommitCount(4, 'schedule2 + ui-user commits'),
    ]);
    unsubCommit();
    h.stub.setEntryHook(null);

    const scheduleCommit2 = turnCommits[2];
    const uiCommit2 = turnCommits[3];
    eq('Schedule Turn 2 sourceKind 为 schedule', scheduleCommit2.trigger.sourceKind, 'schedule');
    eq('Schedule Turn 2 不吸收并发 ui-user（absorbedTriggers 未定义）', scheduleCommit2.absorbedTriggers, undefined);
    eq('并发 ui-user 独立响应且不共享 schedule turnId', realUiOutcome.turnId !== scheduleCommit2.turnId, true);
    eq('并发 ui-user 回合成功响应', realUiOutcome.status, 'responded');
    eq('并发 ui-user 提交记录匹配', uiCommit2.turnId, realUiOutcome.turnId);
    eq('并发 ui-user 独立回合使用主模型 stub-model', h.stub.requests[reqIdxTurn2 + 1].modelId, 'stub-model');
  } finally {
    h.stub.setEntryHook(null);
    await h.destroy();
  }
});

await runCase('3f. 工具端到端目标栈（pushAsSubgoal / 自动弹栈）与动态步数预算（activeGoal=6 / task-finished=6）', async () => {
  const h = await createFullHarness();
  try {
    const { entityId, scope } = await h.attachEntity('推演者');
    const fake = makeFakeGameAdapter();
    h.host.rootCtx.play.registerGame(fake.adapter);
    await h.joinWorldForEntity(entityId, fake);

    // 1. 玩家先下达顶层目标，LLM 通过 play_set_goal(pushAsSubgoal=true) 压入子目标并完成自动弹栈
    h.stub.setScript([
      {
        text: '',
        toolCalls: [
          {
            callId: 'g-root',
            name: 'play_set_goal',
            arguments: {
              goalId: 'dinner',
              title: '准备熟食晚餐',
              source: 'player',
              steps: [
                { id: 'cook', label: '加工熟食', status: 'in_progress' },
                { id: 'eat', label: '吃下补满', status: 'pending' },
              ],
            },
          },
          {
            callId: 'g-push',
            name: 'play_set_goal',
            arguments: {
              goalId: 'make-stove',
              title: '先造加工炉灶',
              source: 'self',
              pushAsSubgoal: true,
              resumeReason: '先搞定炉灶再回去加工晚餐',
              steps: [{ id: 'gather', label: '采齐材料做炉灶', status: 'in_progress' }],
            },
          },
        ],
        stopReason: 'tool_use',
      },
      {
        text: '',
        toolCalls: [
          {
            callId: 'g-done-sub',
            name: 'play_update_goal',
            arguments: {
              goalId: 'make-stove',
              stepId: 'gather',
              status: 'done',
            },
          },
          { callId: 'say-ok', name: 'ui_say', arguments: { text: '炉灶造好啦，这就回去做晚餐！' } },
        ],
        stopReason: 'tool_use',
      },
    ]);

    const uiOutcome = await scope.enqueueTrigger({
      sourceKind: 'ui-user',
      sourceActorId: 'user-1',
      content: '去搞点吃的吧',
    });
    eq('端到端目标压栈与弹栈回合完成', uiOutcome.status, 'responded');
    const restored = h.host.rootCtx.play.goalOf(entityId);
    eq('子目标全部 done 后自动恢复上层 player 目标 dinner', restored?.goalId, 'dinner');
    eq('上层目标保留未完成步骤', restored?.steps[0].status, 'in_progress');

    // 1b. 验证工具复合调用原子性与防止 done+clear=true 误清自动弹栈后的父目标
    h.stub.setScript([
      {
        text: '',
        toolCalls: [
          {
            callId: 'g-push-pop-manual',
            name: 'play_set_goal',
            arguments: {
              goalId: 'sub-manual',
              title: '先探探炉具位置',
              source: 'self',
              pushAsSubgoal: true,
              steps: [{ id: 'probe', label: '四处看看', status: 'in_progress' }],
            },
          },
          {
            callId: 'g-manual-pop-tool',
            name: 'play_update_goal',
            arguments: {
              goalId: 'sub-manual',
              clear: true,
              popSubgoal: true,
            },
          },
        ],
        stopReason: 'tool_use',
      },
      {
        text: '',
        toolCalls: [
          {
            callId: 'g-push-clear-comb',
            name: 'play_set_goal',
            arguments: {
              goalId: 'sub-comb',
              title: '快速采矿',
              source: 'self',
              pushAsSubgoal: true,
              steps: [{ id: 'mine', label: '挖两块圆石', status: 'in_progress' }],
            },
          },
          {
            callId: 'g-done-and-clear',
            name: 'play_update_goal',
            arguments: {
              stepId: 'mine',
              status: 'done',
              clear: true,
            },
          },
          {
            callId: 'g-top-pop-fail',
            name: 'play_update_goal',
            arguments: {
              stepId: 'cook',
              status: 'blocked',
              blocker: '测试顶层不可 pop',
              clear: true,
              popSubgoal: true,
            },
          },
          { callId: 'say-comb', name: 'ui_say', arguments: { text: '已经回归顶层晚餐目标啦！' } },
        ],
        stopReason: 'tool_use',
      },
    ]);
    await scope.enqueueTrigger({
      sourceKind: 'ui-user',
      sourceActorId: 'user-1',
      content: '顺便试下子目标取消和完成收尾',
    });
    const afterCombGoal = h.host.rootCtx.play.goalOf(entityId);
    eq('done + clear=true 完成子目标自动弹栈时绝不误清父目标 dinner', afterCombGoal?.goalId, 'dinner');
    eq('顶层传 popSubgoal+clear+steps 失败时步骤不产生脏写（仍为 in_progress）', afterCombGoal?.steps[0].status, 'in_progress');
    eq('顶层失败后 blocker 保持为 null', afterCombGoal?.blocker, null);

    // 验证真实 prompt/assemble 与 renderPlayGoalContext 在压栈状态输出清晰栈头与提示
    const pushedRender = renderPlayGoalContext({
      goalId: 'sub-x',
      title: '凑齐石料',
      source: 'self',
      steps: [{ id: 's1', label: '挖 8 块', status: 'in_progress' }],
      blocker: null,
      updatedAtMs: 1,
      parentStack: [{ goalId: 'dinner', title: '准备熟食晚餐', source: 'player', steps: [], blocker: null, resumeReason: '做炉灶' }],
    });
    assert.ok(typeof pushedRender === 'string' && pushedRender.includes('[上层目标栈 · 当前处理第 2/4 层前置子目标]'), pushedRender);
    assert.ok(pushedRender.includes('id=dinner，来源：玩家指令'), pushedRender);

    // 2. 验证有未完成目标时，自主巡检使用 activeGoalMaxStepsPerTurn=6；非 observation 的 task-finished 不提额；无目标巡检保持 3 步；无目标下的 task-finished observation 提升至 6 步
    h.clock.advance(65_000);
    const seenMaxSteps = [];
    const seenPromptGoals = [];
    const offPreTurn = h.host.rootCtx.on('agent/pre-turn', (state) => {
      seenMaxSteps.push(state.trigger.maxStepsPerTurn);
    });
    const offStepPre = h.host.rootCtx.on('step/pre-llm', (state) => {
      if (state.step !== 0) return;
      const joined = (state.messages ?? [])
        .map((m) => (typeof m.content === 'string' ? m.content : ''))
        .join('\n');
      seenPromptGoals.push(joined);
    });
    try {
      h.stub.setScript([
        {
          text: '',
          toolCalls: [
            {
              callId: 'g-push-view',
              name: 'play_set_goal',
              arguments: {
                goalId: 'sub-view',
                title: '补齐工具',
                source: 'self',
                pushAsSubgoal: true,
                steps: [],
              },
            },
            { callId: 'sil-a', name: 'stay_silent', arguments: {} },
          ],
          stopReason: 'tool_use',
        },
      ]);
      await h.timerHarness.fireNext();
      for (
        let w = 0;
        w < 60 &&
        (seenMaxSteps.length < 1 || seenPromptGoals.length < 1 || h.timerHarness.activeList().length < 1);
        w += 1
      ) {
        await new Promise((r) => setTimeout(r, 5));
      }
      eq('有活跃未完成目标时自主巡检 maxStepsPerTurn 提升至 6', seenMaxSteps[0], 6);
      assert.ok(seenPromptGoals[0]?.includes('准备熟食晚餐'), '真实主回合消息应包含目标上下文');

      // 在无步数子目标下发一次巡检验证 0 步栈头与 hint
      h.clock.advance(65_000);
      h.stub.setScript([
        { text: '', toolCalls: [{ callId: 'sil-0step', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' },
      ]);
      await h.timerHarness.fireNext();
      for (
        let w = 0;
        w < 60 && (seenPromptGoals.length < 2 || h.timerHarness.activeList().length < 1);
        w += 1
      ) {
        await new Promise((r) => setTimeout(r, 5));
      }
      assert.ok(seenPromptGoals[1]?.includes('[上层目标栈 · 当前处理第 2/4 层前置子目标]'), '真实压栈后消息必须渲染上层目标栈');
      assert.ok(seenPromptGoals[1]?.includes('popSubgoal=true'), '0 步子目标应提示手动 popSubgoal 退回');

      // 在有未完成目标时，普通 observation（不带 wakeReason=task-finished）同样提升至 6 步
      h.stub.setScript([
        { text: '', toolCalls: [{ callId: 'sil-obs-goal', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' },
      ]);
      await scope.enqueueTrigger({
        sourceKind: 'observation',
        content: '附近出现新的木材线索',
        allowSilence: true,
        maxStepsPerTurn: 3,
        meta: {},
      });
      eq('有活跃未完成目标时普通 observation 步数提升至 6', seenMaxSteps[seenMaxSteps.length - 1], 6);

      // 将玩家目标全部标为 done 后（未清理），普通 observation 不再提升步数（保持 3 步），随后清空整栈
      h.stub.setScript([
        {
          text: '',
          toolCalls: [
            { callId: 'g-pop-sub', name: 'play_update_goal', arguments: { source: 'self', clear: true, popSubgoal: true } },
            {
              callId: 'g-done-dinner',
              name: 'play_update_goal',
              arguments: {
                stepUpdates: [
                  { id: 'cook', status: 'done' },
                  { id: 'eat', status: 'done' },
                ],
              },
            },
            { callId: 'say-done-wait', name: 'ui_say', arguments: { text: '晚餐准备步骤已全部标完。' } },
          ],
          stopReason: 'tool_use',
        },
      ]);
      await scope.enqueueTrigger({
        sourceKind: 'ui-user',
        sourceActorId: 'user-1',
        content: '看看晚餐完成了没',
      });
      eq('dinner 此时应已全步 done', h.host.rootCtx.play.goalOf(entityId)?.steps.every((s) => s.status === 'done'), true);

      h.stub.setScript([
        { text: '', toolCalls: [{ callId: 'sil-obs-done', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' },
      ]);
      await scope.enqueueTrigger({
        sourceKind: 'observation',
        content: '周围一切平静',
        allowSilence: true,
        maxStepsPerTurn: 3,
        meta: {},
      });
      eq('全部步骤 done 后普通 observation 保持 3 步不提升', seenMaxSteps[seenMaxSteps.length - 1], 3);

      h.stub.setScript([
        {
          text: '',
          toolCalls: [
            { callId: 'g-clr-all', name: 'play_update_goal', arguments: { source: 'player', clear: true } },
            { callId: 'say-clr', name: 'ui_say', arguments: { text: '好，目标都先收起。' } },
          ],
          stopReason: 'tool_use',
        },
      ]);
      await scope.enqueueTrigger({
        sourceKind: 'ui-user',
        sourceActorId: 'user-1',
        content: '先不用做了，停掉吧',
      });
      eq('玩家回合清理目标后 goalOf 为 null', h.host.rootCtx.play.goalOf(entityId), null);

      // 无活跃目标时自主巡检保持 3 步
      for (let w = 0; w < 60 && h.timerHarness.activeList().length < 1; w += 1) {
        await new Promise((r) => setTimeout(r, 5));
      }
      h.clock.advance(65_000);
      const countBeforeEmptyTimer = seenMaxSteps.length;
      h.stub.setScript([
        { text: '', toolCalls: [{ callId: 'sil-empty', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' },
      ]);
      await h.timerHarness.fireNext();
      for (let w = 0; w < 60 && seenMaxSteps.length <= countBeforeEmptyTimer; w += 1) {
        await new Promise((r) => setTimeout(r, 5));
      }
      eq('无目标自主巡检保持 maxStepsPerTurn=3', seenMaxSteps[seenMaxSteps.length - 1], 3);

      // 非 observation 渠道伪带 wakeReason=task-finished 不得提额
      h.stub.setScript([
        { text: '', toolCalls: [{ callId: 'sil-ext', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' },
      ]);
      await scope.enqueueTrigger({
        sourceKind: 'external',
        content: '玩家聊天附带元信息',
        allowSilence: true,
        maxStepsPerTurn: 3,
        meta: { wakeReason: 'task-finished' },
      });
      eq('非 observation 渠道携带 task-finished 不得提升步数', seenMaxSteps[seenMaxSteps.length - 1], 3);

      // 在确认无活跃目标的隔离前提下，observation 携带 wakeReason=task-finished 提升至 6 步
      h.stub.setScript([
        { text: '', toolCalls: [{ callId: 'sil-o', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' },
      ]);
      await scope.enqueueTrigger({
        sourceKind: 'observation',
        content: '行动完成提醒',
        allowSilence: true,
        maxStepsPerTurn: 3,
        meta: { wakeReason: 'task-finished' },
      });
      eq('无目标前提下 task-finished observation 步数预算独立提升至 6', seenMaxSteps[seenMaxSteps.length - 1], 6);
    } finally {
      offStepPre();
      offPreTurn();
    }
  } finally {
    await h.destroy();
  }
});

await runCase('3g. 在场分档推理强度（schedule->low / obs->medium / urgent->low / ui-user & deepThink->high 且单回合限2步防失控）', async () => {
  const h = await createFullHarness();
  try {
    const { entityId, scope } = await h.attachEntity('分档推理伙伴', { reasoningEffort: 'high' });
    const fake = makeFakeGameAdapter();
    h.host.rootCtx.play.registerGame(fake.adapter);
    await h.joinWorldForEntity(entityId, fake);

    scope.ctx.tools.register(
      defineTool({
        name: 'probe_step',
        description: 'Domain-neutral step probe',
        mode: 'read',
        loops: ['main'],
        parameters: { type: 'object', properties: { tag: { type: 'string' } } },
        async execute(args) {
          return { ok: true, tag: args?.tag ?? null };
        },
      }),
    );
    scope.ctx.tools.register(
      defineTool({
        name: 'probe_observe',
        description: 'Domain-neutral observation probe',
        mode: 'read',
        loops: ['main'],
        parameters: {
          type: 'object',
          properties: {
            includeGrid: { type: 'boolean' },
            scope: { type: 'string' },
          },
        },
        async execute() {
          return { ok: true };
        },
      }),
    );
    scope.ctx.tools.register(
      defineTool({
        name: 'run_js',
        description: 'Domain-neutral script probe',
        mode: 'read',
        loops: ['main'],
        parameters: { type: 'object', properties: { code: { type: 'string' } } },
        async execute() {
          return { ok: true };
        },
      }),
    );

    // 1. ui-user step 0 -> high, step 1 -> medium (no signal)
    let reqStart = h.stub.requests.length;
    h.stub.setScript([
      { text: '', toolCalls: [{ callId: 'g1', name: 'probe_step', arguments: { tag: 's0' } }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 'g2', name: 'ui_say', arguments: { text: '收到指令喵' } }], stopReason: 'tool_use' },
    ]);
    await scope.enqueueTrigger({ sourceKind: 'ui-user', content: '规划一下接下来要做的事' });
    eq('ui-user 首步使用实体上限 high', h.stub.requests[reqStart].reasoningEffort, 'high');
    eq('ui-user 后续普通步回落 medium', h.stub.requests[reqStart + 1].reasoningEffort, 'medium');

    // 2. urgent observation -> low
    reqStart = h.stub.requests.length;
    h.stub.setScript([
      { text: '', toolCalls: [{ callId: 'urg-1', name: 'stay_silent', arguments: { reason: 'ok' } }], stopReason: 'tool_use' },
    ]);
    await scope.enqueueTrigger({
      sourceKind: 'observation',
      content: '突发紧急情况提醒',
      allowSilence: true,
      meta: { priority: 'urgent', urgent: true },
    });
    eq('紧急 observation 强制降为 low 快反', h.stub.requests[reqStart].reasoningEffort, 'low');

    // 3. 普通 observation + play_set_goal(deepThink=true) -> step 0 medium -> step 1 high -> step 2 high -> step 3 capped medium
    reqStart = h.stub.requests.length;
    h.stub.setScript([
      {
        text: '',
        toolCalls: [
          {
            callId: 'dt-0',
            name: 'play_set_goal',
            arguments: {
              goalId: 'complex-layout',
              title: '复杂空间布局设计',
              source: 'self',
              deepThink: true,
              steps: [{ id: 'plan', label: '精细布局规划', status: 'in_progress' }],
            },
          },
        ],
        stopReason: 'tool_use',
      },
      { text: '', toolCalls: [{ callId: 'dt-1', name: 'probe_step', arguments: { tag: 'h1' } }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 'dt-2', name: 'probe_step', arguments: { tag: 'h2' } }], stopReason: 'tool_use' },
      {
        text: '',
        toolCalls: [
          {
            callId: 'dt-3',
            name: 'play_update_goal',
            arguments: { goalId: 'complex-layout', stepId: 'plan', status: 'done' },
          },
        ],
        stopReason: 'tool_use',
      },
      { text: '', toolCalls: [{ callId: 'dt-4', name: 'stay_silent', arguments: { reason: 'done' } }], stopReason: 'tool_use' },
    ]);
    await scope.enqueueTrigger({
      sourceKind: 'observation',
      content: '常规观测续推',
      allowSilence: true,
      maxStepsPerTurn: 6,
    });
    eq('常规 observation 首步先用 medium', h.stub.requests[reqStart].reasoningEffort, 'medium');
    eq('deepThink=true 后第1个后续步升到 high', h.stub.requests[reqStart + 1].reasoningEffort, 'high');
    eq('deepThink=true 后第2个后续步保持 high', h.stub.requests[reqStart + 2].reasoningEffort, 'high');
    eq('单回合超过2步 high 上限后防失控回落到 medium', h.stub.requests[reqStart + 3].reasoningEffort, 'medium');

    // 4. schedule 自主巡检首步 -> low
    for (let w = 0; w < 60 && h.timerHarness.activeList().length < 1; w += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    h.clock.advance(65_000);
    reqStart = h.stub.requests.length;
    h.stub.setScript([
      { text: '', toolCalls: [{ callId: 'sch-1', name: 'stay_silent', arguments: { reason: 'idle' } }], stopReason: 'tool_use' },
    ]);
    await h.timerHarness.fireNext();
    for (let w = 0; w < 60 && h.stub.requests.length <= reqStart; w += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    eq('schedule 巡检首步使用 low', h.stub.requests[reqStart].reasoningEffort, 'low');

    // 5. 普通 *_observe 保持 medium，run_js 升 high；最后一步注入 [步数收口提示] 且封顶 medium
    reqStart = h.stub.requests.length;
    h.stub.setScript([
      {
        text: '',
        toolCalls: [{ callId: 'obs-0', name: 'probe_observe', arguments: { includeGrid: true, scope: 'macro' } }],
        stopReason: 'tool_use',
      },
      {
        text: '',
        toolCalls: [{ callId: 'js-1', name: 'run_js', arguments: { code: '1+1' } }],
        stopReason: 'tool_use',
      },
      {
        text: '',
        toolCalls: [{ callId: 'mid-2', name: 'probe_step', arguments: { tag: 'step2' } }],
        stopReason: 'tool_use',
      },
      {
        text: '',
        toolCalls: [{ callId: 'fin-3', name: 'stay_silent', arguments: { reason: 'done' } }],
        stopReason: 'tool_use',
      },
    ]);
    await scope.enqueueTrigger({
      sourceKind: 'observation',
      content: '普通观测与最后一步收口',
      allowSilence: true,
      maxStepsPerTurn: 4,
    });
    eq('常规 observation 首步 medium', h.stub.requests[reqStart].reasoningEffort, 'medium');
    eq('调用 *_observe(includeGrid/macro) 后仍保持 medium', h.stub.requests[reqStart + 1].reasoningEffort, 'medium');
    eq('调用 run_js 后下一步升为 high', h.stub.requests[reqStart + 2].reasoningEffort, 'high');
    eq('最后一步收口提示封顶 medium', h.stub.requests[reqStart + 3].reasoningEffort, 'medium');
    const lastStepMsgText = h.stub.requests[reqStart + 3].messages
      .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
      .join('\n');
    eq('最后一步注入 [步数收口提示]', lastStepMsgText.includes('[步数收口提示]'), true);
    const midStepMsgText = h.stub.requests[reqStart + 2].messages
      .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
      .join('\n');
    eq('非最后一步不提前注入 [步数收口提示]', midStepMsgText.includes('[步数收口提示]'), false);
  } finally {
    await h.destroy();
  }
});

// ===========================================================================
// 4. Memory Distiller 护栏验证
// ===========================================================================
console.log('\n=== 4. 记忆提炼护栏（distiller.ts） ===');

await runCase('4. buildDistillPrompt 明确禁止固化瞬时限制/缺工具/消极蹲守，且保留正常用户关系与共同故事提炼', async () => {
  const nowMs = 1_800_000_000_000;
  const items = [
    {
      eventId: 'ev-m1',
      sourceKind: 'ui-user',
      sourceActorId: 'user-1',
      text: '以后叫我老师就行，咱们晚上一起造小木屋',
      timestampMs: nowMs + 1,
      salience: 'normal',
      isSpeech: true,
    },
    {
      eventId: 'ev-m2',
      sourceKind: 'observation',
      sourceActorId: null,
      text: '暂时缺少工具导致采集受限',
      timestampMs: nowMs + 2,
      salience: 'high',
    },
    {
      eventId: 'ev-m3',
      sourceKind: 'observation',
      sourceActorId: null,
      text: '风平浪静但成功并肩度过第一夜',
      timestampMs: nowMs + 3,
      salience: 'high',
      memoryHint: 'highlight',
    },
  ];
  const batch = {
    entityId: 'ent-distill',
    sessionId: 'sess-1',
    batchIndex: 0,
    pluginId: 'p-1',
    gameId: 'sandbox',
    saveKey: 'p-1234567890abcdef',
    worldKey: 'w-1',
    worldLabel: '测试世界',
    startedAtMs: nowMs,
    endedAtMs: nowMs + 60_000,
    reason: 'leave',
    items,
  };

  const built = buildDistillPrompt({
    identityText: '我是测试伙伴。',
    batch,
    existingProfile: [],
    maxInputTokens: 4096,
  });

  const sys = built.assembly.messages[0].content;
  assert.ok(sys.includes('提炼护栏'), 'systemText 应包含提炼护栏');
  eq('提炼护栏禁止引用非 Schema 顶层键 `facts`', sys.includes('`facts`'), false);
  assert.ok(
    sys.includes('profileUpdates') && sys.includes('profile_kv') && sys.includes('episodes') && sys.includes('worldNotes'),
    '护栏应覆盖 profileUpdates (profile_kv)、episodes 与 worldNotes 三个持久输出通道',
  );
  assert.ok(sys.includes('接口/工具') && sys.includes('范围'), '应禁止写入临时接口/工具/范围受限');
  assert.ok(sys.includes('原地等待') || sys.includes('消极停滞'), '应禁止写入消极停滞/原地等待变通规矩');
  assert.ok(sys.includes('Playbook') && sys.includes('实时世界视野'), '应指明机制以实时世界视野与 Playbook 为准');
  assert.ok(sys.includes('称呼偏好') && sys.includes('共同经历'), '应保留用户称呼偏好与共同故事提取');

  // 验证端到端 SessionDistiller 仍可正常提炼合法关系/共同故事与纯世界功能备忘（worldNotes），
  // 并验证 @wisp/plugin-memory 的 remember_fact 提示与 Schema 同步包含域中立防固化护栏
  const h = await createFullHarness();
  try {
    const memoryToolsSec = h.prompts.listSections().find((s) => s.name === 'memory-tools');
    assert.ok(memoryToolsSec !== undefined, 'memory-tools 静态段应已注册');
    assert.ok(
      memoryToolsSec.text.includes('临时能力/工具受限') && memoryToolsSec.text.includes('被动原地等待'),
      `memory-tools 应包含 remember_fact 防固化护栏：${memoryToolsSec.text}`,
    );
    const rememberMeta = h.tools.get('remember_fact');
    assert.ok(rememberMeta !== undefined, 'remember_fact 应已注册');
    const contentDesc = rememberMeta.parameters.properties.content.description;
    assert.ok(
      typeof contentDesc === 'string' && contentDesc.includes('临时能力受限') && contentDesc.includes('被动等待'),
      `remember_fact 参数描述应包含防固化约束：${String(contentDesc)}`,
    );

    const { entityId, memory } = await h.attachEntity('提炼伙伴');
    for (const it of items) {
      await memory.append({
        kind: 'event',
        eventId: it.eventId,
        sourceKind: it.sourceKind,
        sourceActorId: it.sourceActorId,
        sourceRef: { via: 'test' },
        payload: {},
        createdAtMs: it.timestampMs,
        disposition: 'accepted',
      });
    }

    const distiller = new SessionDistiller({
      scheduler: h.scheduler,
      fence: h.commitFence,
      gate: h.gate,
      worldNotes: h.worldNotesStore,
      getEntityRuntime: (id) => {
        if (id !== entityId) return null;
        return {
          config: makeEntityConfig(id, '提炼伙伴'),
          persona: { content: makePersona('提炼伙伴'), fingerprint: `sha256:${'b'.repeat(64)}` },
          handle: memory,
          status: 'active',
          stamp: h.makeStamp(id),
          entityPolicy: DEFAULT_POLICY.entityDefaults,
        };
      },
    });

    h.stub.setScript([
      {
        text: JSON.stringify({
          schemaVersion: DISTILL_SCHEMA_VERSION,
          episodes: [
            {
              summary: '约定晚上一起在测试世界营地汇总线索并顺利完成协作',
              emotionTag: '安心',
              sourceEventIds: ['ev-m1', 'ev-m3'],
            },
          ],
          profileUpdates: [
            {
              key: 'user.addressing',
              category: 'relationship',
              value: '喜欢被称呼为“老师”',
              sourceEventId: 'ev-m1',
            },
          ],
          worldNotes: [
            {
              key: 'camp_anchor',
              action: 'upsert',
              value: '测试世界东侧高地有已建立的安全落脚点',
            },
          ],
        }),
        toolCalls: [],
        stopReason: 'end_turn',
      },
    ]);

    const outcome = await distiller.distillBatch({ ...batch, entityId });
    eq('合法关系、故事与功能世界笔记提炼提交成功', outcome.status, 'committed');
    eq('episodesWritten=1', outcome.episodesWritten, 1);
    eq('profileUpdated=1', outcome.profileUpdated, 1);
    eq('worldNotesUpdated=1', outcome.worldNotesUpdated, 1);
    const savedNotes = await h.worldNotesStore.list(entityId, batch.saveKey, batch.worldKey);
    eq('WorldNotesStore 写入 camp_anchor', savedNotes.find((n) => n.key === 'camp_anchor')?.value, '测试世界东侧高地有已建立的安全落脚点');
  } finally {
    await h.destroy();
  }
});

// ===========================================================================
// 5. 游戏无关内核文件零游戏专词与特定品类词静态门禁扫描
// ===========================================================================
console.log('\n=== 5. 零游戏专词与域中立静态扫描 ===');

await runCase('5. 本次新增与改动的游戏无关内核文件不含 Minecraft 专属词汇或生存沙盒品类词', async () => {
  const forbidden = [
    'minecraft',
    'mineflayer',
    'prismarine',
    'mc_say',
    'mc_set_mode',
    'mc_run_behavior',
    '方块',
    '挖掘',
    '红石',
    '钻石',
    '岩浆',
    '僵尸',
    '寻路',
    '背包',
    '合成',
    '基础工具与防身装备',
    '昼夜阶段',
    '长期建造',
    '无法攻击/狩猎',
    '活动半径上限',
    '开局原地蹲守',
    '缺粮只能上报等待',
    'pickup_blocked',
    'set_mode',
  ];
  const files = [
    join(repoRoot, 'packages/play-api/src/index.ts'),
    join(repoRoot, 'src/persona/index.ts'),
    join(repoRoot, 'src/builtin-plugins/silence/index.ts'),
    join(repoRoot, 'src/play/goal-store.ts'),
    join(repoRoot, 'src/play/autonomy-scheduler.ts'),
    join(repoRoot, 'src/builtin-plugins/play/index.ts'),
    join(repoRoot, 'src/builtin-plugins/play/playbook.ts'),
    join(repoRoot, 'src/builtin-plugins/play/tools.ts'),
    join(repoRoot, 'src/builtin-plugins/play/prompt-context.ts'),
    join(repoRoot, 'src/memory/distiller.ts'),
    join(repoRoot, 'src/builtin-plugins/memory/index.ts'),
    join(repoRoot, 'src/builtin-plugins/reflection/index.ts'),
  ];
  for (const filePath of files) {
    const content = (await readFile(filePath, 'utf8')).toLowerCase();
    for (const term of forbidden) {
      assert.equal(content.includes(term), false, `禁止在游戏无关内核文件 ${filePath} 中出现专词 "${term}"`);
    }
  }
});

const ok = summary('MK18 play-goals-memory-guard');
process.exitCode = ok ? exitCodeForFailures() : 1;
