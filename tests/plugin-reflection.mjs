/**
 * Phase 1 验证套件：`@wisp/builtin-reflection` v3 跨游戏实验演化引擎。
 *
 * 覆盖 7 组测试：
 *   1. Cordis 服务挂载（ctx.reflection）、slot 生命周期、loop 隔离（main 零复盘工具、零工程术语）与卸载清理。
 *   2. 严格跨游戏 domain 隔离（game:minecraft / game:terraria / 纯聊天互不泄漏，且不出现工程术语）。
 *   3. minTrials = 10 硬门槛、同 slot+matcher 晋升取代旧 proven、淘汰、以及真实 SQLite MemoryStore 重载持久化。
 *   4. 确定性上下文分片统计（reflection_query_trials 按 foeKind / countTier / outcome / metrics 聚合）。
 *   5. 事件驱动触发（crashed 立即熔断+高优复盘、baseline_friction、notifySignal、includePersona:true、priority-yield 重试 vs QUOTA_EXHAUSTED 不重试、1-active+1-merged 队列）。
 *   6. 第一人称自然心得 CRUD（list/upsert/retire）+ 一次性轻量回执（consumed 后不重复出现）。
 *   7. 旧版 lessons.json 一次性兼容迁移（attach 后立即 render 竞态安全、不重复导入）。
 */

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { check, exitCodeForFailures, summary } from './lib/harness.mjs';

const testDir = fileURLToPath(new URL('.', import.meta.url));
const distDir = process.env['WISP_DIST']
  ? resolve(testDir, process.env['WISP_DIST'])
  : resolve(testDir, '../dist');

const distUrl = (rel) => pathToFileURL(join(distDir, rel)).href;

const corePluginMod = await import(distUrl('core-plugin/index.js'));
const toolRegistryMod = await import(distUrl('loop/tool-registry.js'));
const promptRegistryMod = await import(distUrl('loop/prompt-registry.js'));
const gateMod = await import(distUrl('kernel/gate.js'));
const clockMod = await import(distUrl('kernel/clock.js'));
const memoryMod = await import(distUrl('memory/index.js'));
const reflectionMod = await import(distUrl('builtin-plugins/reflection/index.js'));

const { CordisHost } = corePluginMod;
const { ToolRegistryService } = toolRegistryMod;
const { PromptRegistryService } = promptRegistryMod;
const { Gate } = gateMod;
const { ManualClock } = clockMod;
const { MemoryStore, MemoryProvisioner } = memoryMod;

const reflectionPlugin = reflectionMod.default;
const {
  name: PLUGIN_NAME,
  REFLECTION_SYSTEM_SECTION_NAME,
  REFLECTION_INSIGHTS_CONTEXT_NAME,
  REFLECTION_LIST_EXPERIMENTS_TOOL_NAME,
  REFLECTION_QUERY_TRIALS_TOOL_NAME,
  REFLECTION_PROMOTE_EXPERIMENT_TOOL_NAME,
  REFLECTION_RETIRE_EXPERIMENT_TOOL_NAME,
  REFLECTION_LIST_INSIGHTS_TOOL_NAME,
  REFLECTION_UPSERT_INSIGHT_TOOL_NAME,
  REFLECTION_RETIRE_INSIGHT_TOOL_NAME,
} = reflectionMod;

async function test(label, fn) {
  try {
    const detail = await fn();
    check(label, true, typeof detail === 'string' && detail !== '' ? detail : 'ok');
  } catch (err) {
    check(label, false, err instanceof Error ? err.stack ?? err.message : String(err));
  }
}

function makeFakeMemory(entityId) {
  return {
    ownerBadge: `owner:${entityId}`,
    async append() {},
    async readRecent() {
      return [];
    },
    async search() {
      return [];
    },
    async recall() {
      return { profile: [], recentEpisodes: [], matchedMemories: [] };
    },
    async retract() {},
    async inspect() {
      return {
        ownerId: entityId,
        threadId: 0,
        dbPath: `:memory:${entityId}`,
        userVersion: 3,
        ownerInDb: entityId,
        counts: {},
      };
    },
  };
}

function makeEntityParams(entityId, memory = makeFakeMemory(entityId)) {
  return {
    entityId,
    memory,
    persona: {
      files: {
        'IDENTITY.md': `我叫小喵 (${entityId})`,
        'CONDUCT.md': '实战中谨慎观察再行动',
        'SPEECH_STYLE.md': '自然第一人称口吻',
        'RELATIONSHIPS.md': '',
      },
      fingerprint: `fp-${entityId}`,
      bytes: {
        'IDENTITY.md': 24,
        'CONDUCT.md': 30,
        'SPEECH_STYLE.md': 24,
        'RELATIONSHIPS.md': 0,
      },
    },
    config: {
      schemaVersion: 1,
      id: entityId,
      displayName: entityId,
      createdAt: '2026-12-07T00:00:00.000Z',
      updatedAt: '2026-12-07T00:00:00.000Z',
      configVersion: 1,
      persona: { dir: 'persona', fingerprint: `fp-${entityId}` },
      model: {
        providerId: 'stub',
        modelId: 'stub-model',
        params: {
          temperature: 0.7,
          topP: 1,
          maxOutputTokens: null,
          contextWindowTokens: 8192,
          timeoutMs: 10_000,
        },
      },
      flags: { memory: 'full', idle: false },
    },
  };
}

function makeTrigger(overrides = {}) {
  return {
    eventId: overrides.eventId ?? 'ev-1',
    sourceKind: overrides.sourceKind ?? 'ui-user',
    taskType: overrides.taskType ?? 'user',
    sourceActorId: overrides.sourceActorId === undefined ? 'user-1' : overrides.sourceActorId,
    content: overrides.content ?? '去林子里探索一下',
    allowSilence: overrides.allowSilence ?? false,
    maxStepsPerTurn: overrides.maxStepsPerTurn ?? 6,
    rootId: null,
    createdAtMs: overrides.createdAtMs ?? 1_700_000_000_000,
    meta: overrides.meta ?? {},
  };
}

function makeStamp(entityId) {
  return {
    bootId: 'boot-refl-v3',
    entityId,
    runEpoch: 1,
    controlEpoch: 1,
    configVersion: 1,
    personaFingerprint: `fp-${entityId}`,
    session: null,
  };
}

function makeToolExec(scope, { loopId, loopKind, turnId, callId, trigger }) {
  return {
    entityId: scope.entityId,
    loopId,
    loopKind,
    turnId,
    callId,
    trigger,
    stamp: makeStamp(scope.entityId),
    signal: new AbortController().signal,
    memory: scope.memory,
    concludeTurn() {},
    deferContext() {},
    recordExternalSpeech() {},
  };
}

async function createHarness(opts = {}) {
  const dir = opts.dataDir ?? (await mkdtemp(join(tmpdir(), 'wisp-refl-v3-')));
  const cleanupDir = opts.dataDir ? false : true;
  const clock = opts.clock ?? new ManualClock(1_700_000_000_000);
  const gate = new Gate();
  gate.setPhase('running');

  const host = new CordisHost({
    kernel: {
      bootId: 'boot-refl-v3',
      dataDir: dir,
      gate,
      clock,
      version: '0.3.0',
    },
    turnExecutor: opts.turnExecutor,
  });

  const toolRegistry = new ToolRegistryService(host.rootCtx);
  const promptRegistry = new PromptRegistryService(host.rootCtx);

  let activeGameId = opts.initialGameId ?? null;
  if (opts.withPlayService !== false) {
    host.rootCtx.provide('play', {
      async situationOf(entityId) {
        if (!activeGameId) {
          return { current: null, offers: [] };
        }
        return {
          current: { offerId: `offer:${activeGameId}:${entityId}` },
          offers: [
            {
              offerId: `offer:${activeGameId}:${entityId}`,
              gameId: activeGameId,
              selfIsHere: true,
            },
          ],
        };
      },
    });
  }

  return {
    dir,
    clock,
    host,
    toolRegistry,
    promptRegistry,
    setActiveGameId(gameId) {
      activeGameId = gameId;
    },
    async cleanup() {
      await host.dispose().catch(() => undefined);
      if (cleanupDir) {
        await rm(dir, { recursive: true, force: true });
      }
    },
  };
}

async function execReflTool(
  harness,
  scope,
  name,
  args = {},
  trigger = makeTrigger({ sourceKind: 'schedule', taskType: 'external', allowSilence: true }),
) {
  const results = await harness.toolRegistry.executeBatch(
    [{ callId: `call-${Math.random().toString(36).slice(2, 8)}`, name, arguments: args }],
    (call) =>
      makeToolExec(scope, {
        loopId: 'reflection:once:1',
        loopKind: 'reflection',
        turnId: 'turn-refl-1',
        callId: call.callId,
        trigger,
      }),
    scope.ctx,
  );
  return JSON.parse(results[0].content);
}

console.log('=== Reflection Evolution Engine v3 Tests ===');

// ---------------------------------------------------------------------------
// 1. Cordis service + slot lifecycle + tool/prompt isolation + zero jargon
// ---------------------------------------------------------------------------
await test('1. ctx.reflection 服务、slot 生命周期、main/reflection 严格隔离及卸载清理', async () => {
  const harness = await createHarness();
  try {
    assert.equal(PLUGIN_NAME, 'wisp-builtin-reflection');
    const fiber = await harness.host.rootCtx.plugin(reflectionPlugin);

    const svc = harness.host.rootCtx.reflection;
    assert.ok(svc, 'ctx.reflection 必须同步挂载');

    const disposeSlot = svc.registerSlot({
      domain: 'game:minecraft',
      slot: 'combat_engage',
      displayName: '接敌策略槽位',
      description: '接敌跑动与切入微策略',
      minTrials: 10,
      contextDimensions: ['foeKind', 'countTier'],
      primaryMetrics: ['durationMs', 'damageTaken', 'hpDelta'],
    });

    assert.equal(svc.listSlots({ domain: 'game:minecraft' }).length, 1);
    assert.equal(svc.listSlots({ domain: 'game:terraria' }).length, 0);

    const scopeA = await harness.host.entities.attachEntity(makeEntityParams('entity-a'));
    const mainTools = await harness.toolRegistry.listVisible({
      scope: scopeA,
      loopId: 'main',
      loopKind: 'main',
      trigger: makeTrigger(),
    });
    assert.deepEqual(
      mainTools.map((t) => t.name),
      [],
      'main loop 不得暴露任何复盘或脚手架工具',
    );

    const reflTools = await harness.toolRegistry.listVisible({
      scope: scopeA,
      loopId: 'reflection:once:1',
      loopKind: 'reflection',
      trigger: makeTrigger({ sourceKind: 'schedule', taskType: 'external', allowSilence: true }),
    });
    const expectedReflTools = [
      REFLECTION_LIST_EXPERIMENTS_TOOL_NAME,
      REFLECTION_QUERY_TRIALS_TOOL_NAME,
      REFLECTION_PROMOTE_EXPERIMENT_TOOL_NAME,
      REFLECTION_RETIRE_EXPERIMENT_TOOL_NAME,
      REFLECTION_LIST_INSIGHTS_TOOL_NAME,
      REFLECTION_UPSERT_INSIGHT_TOOL_NAME,
      REFLECTION_RETIRE_INSIGHT_TOOL_NAME,
    ].sort();
    assert.deepEqual(reflTools.map((t) => t.name).sort(), expectedReflTools);

    const mainSections = harness.promptRegistry
      .listSections('main', scopeA.loops.main.ctx)
      .map((s) => s.name);
    const reflSections = harness.promptRegistry
      .listSections('reflection', scopeA.ctx)
      .map((s) => s.name);
    assert.equal(mainSections.includes(REFLECTION_SYSTEM_SECTION_NAME), false);
    assert.equal(reflSections.includes(REFLECTION_SYSTEM_SECTION_NAME), true);

    const mainCtxProviders = harness.promptRegistry
      .listContextProviders('main', scopeA.loops.main.ctx)
      .map((p) => p.name);
    assert.deepEqual(mainCtxProviders, [REFLECTION_INSIGHTS_CONTEXT_NAME]);

    disposeSlot();
    assert.equal(svc.listSlots({ domain: 'game:minecraft' }).length, 0);

    // 卸载插件后清理彻底
    await fiber.dispose();
    assert.equal(harness.host.rootCtx.reflection, undefined);
    const afterUnloadTools = await harness.toolRegistry.listVisible({
      scope: scopeA,
      loopId: 'reflection:once:1',
      loopKind: 'reflection',
      trigger: makeTrigger({ sourceKind: 'schedule', taskType: 'external', allowSilence: true }),
    });
    assert.deepEqual(afterUnloadTools, []);

    return `reflTools=${expectedReflTools.length}, mainTools=0`;
  } finally {
    await harness.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 2. Strict cross-game domain isolation & zero jargon in main context
// ---------------------------------------------------------------------------
await test('2. 跨游戏 domain 严格隔离（MC / Terraria / 纯聊天互不泄漏，主循环无工程术语）', async () => {
  const harness = await createHarness({ initialGameId: null });
  try {
    await harness.host.rootCtx.plugin(reflectionPlugin);
    const svc = harness.host.rootCtx.reflection;
    const scope = await harness.host.entities.attachEntity(makeEntityParams('entity-iso'));

    await svc.registerExperiment(scope.entityId, {
      expId: 'mc-strafe',
      domain: 'game:minecraft',
      slot: 'combat_engage',
      name: '骷髅绕侧接近',
      version: 1,
      matcher: { entityTypes: ['skeleton'] },
      specificity: 100,
      artifactRef: 'tactics/strafe-skeleton.js',
      rationale: '避开正面弓箭连射',
      status: 'testing',
    });

    await execReflTool(harness, scope, REFLECTION_UPSERT_INSIGHT_TOOL_NAME, {
      insightId: 'ins-gen',
      scope: 'general',
      kind: 'habit',
      situation: '出门探索前',
      content: '先把背包里的食物放在顺手位置，省得忙中出错。',
    });
    await execReflTool(harness, scope, REFLECTION_UPSERT_INSIGHT_TOOL_NAME, {
      insightId: 'ins-mc',
      scope: 'game:minecraft',
      kind: 'strategy',
      situation: '夜里听到拉弓声',
      content: '面对弓箭骷髅先横向绕着靠近，正面硬顶很容易连续掉血。',
    });
    await execReflTool(harness, scope, REFLECTION_UPSERT_INSIGHT_TOOL_NAME, {
      insightId: 'ins-tr',
      scope: 'game:terraria',
      kind: 'strategy',
      situation: '地下矿道开荒',
      content: '在纵井旁边记得先垫一格落脚平台再跳下去。',
    });

    const provider = harness.promptRegistry
      .listContextProviders('main', scope.loops.main.ctx)
      .find((p) => p.name === REFLECTION_INSIGHTS_CONTEXT_NAME);
    assert.ok(provider);

    // 1) 纯聊天（activeGameId = null）-> 仅 general
    harness.setActiveGameId(null);
    const chatPrompt = await provider.render(scope, makeTrigger({ sourceActorId: 'user-1' }));
    assert.equal(chatPrompt.includes('背包里的食物'), true);
    assert.equal(chatPrompt.includes('弓箭骷髅'), false, '纯聊天不得注入 MC 心得');
    assert.equal(chatPrompt.includes('纵井旁边'), false, '纯聊天不得注入 Terraria 心得');
    // 无工程术语校验
    for (const jargon of ['game:', 'testing', 'proven', 'expId', 'strategyId', 'baseline', 'slot']) {
      assert.equal(chatPrompt.includes(jargon), false, `main context 不得包含工程术语 ${jargon}`);
    }

    // 2) Minecraft 场景 -> general + game:minecraft，不含 Terraria
    harness.setActiveGameId('minecraft');
    const mcPrompt = await provider.render(scope, makeTrigger({ sourceActorId: 'user-1' }));
    assert.equal(mcPrompt.includes('背包里的食物'), true);
    assert.equal(mcPrompt.includes('弓箭骷髅'), true);
    assert.equal(mcPrompt.includes('纵井旁边'), false, 'MC 不得注入 Terraria 心得');

    // 3) Terraria 场景 -> general + game:terraria，不含 MC
    harness.setActiveGameId('terraria');
    const trPrompt = await provider.render(scope, makeTrigger({ sourceActorId: 'user-1' }));
    assert.equal(trPrompt.includes('背包里的食物'), true);
    assert.equal(trPrompt.includes('纵井旁边'), true);
    assert.equal(trPrompt.includes('弓箭骷髅'), false, 'Terraria 不得注入 MC 心得');

    // 4) experiments 按 domain 严格隔离
    const mcExps = await svc.listExperiments(scope.entityId, { domain: 'game:minecraft' });
    const trExps = await svc.listExperiments(scope.entityId, { domain: 'game:terraria' });
    assert.equal(mcExps.length, 1);
    assert.equal(trExps.length, 0);

    return 'chat/mc/terraria isolation verified';
  } finally {
    await harness.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 3. 10-trial promotion gate + SQLite MemoryStore persistence across reload
// ---------------------------------------------------------------------------
await test('3. 至少 10 场真打才允许晋升、取代同匹配旧策略、淘汰与 SQLite 重载持久化', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wisp-refl-sqlite-'));
  const clock = new ManualClock(1_700_100_000_000);
  const entityId = randomUUID();
  const store1 = new MemoryStore();
  let handle1 = null;

  try {
    await store1.start();
    const prov1 = new MemoryProvisioner(store1, dir);
    handle1 = await prov1.openHandle(entityId);

    // 直接通过 SQLite 句柄放入一个已生效的旧版 proven，验证同 matcher 新版晋升时会将其自动归档
    await handle1.upsertReflectionExperiment({
      expId: 'exp-old-proven',
      domain: 'game:minecraft',
      slot: 'combat_engage',
      name: '旧版正面微调',
      version: 1,
      matcher: { entityTypes: ['skeleton'], countTier: 'single' },
      specificity: 100,
      artifactRef: 'tactics/old-flank.js',
      rationale: '旧版侧绕',
      status: 'proven',
      minTrials: 10,
      nowMs: clock.wallNow(),
    });

    const h1 = await createHarness({ dataDir: dir, clock });
    const events = [];
    await h1.host.rootCtx.plugin(reflectionPlugin);
    const svc = h1.host.rootCtx.reflection;
    const unsub = svc.onExperimentChanged((ev) => events.push(ev));

    const scope1 = await h1.host.entities.attachEntity(makeEntityParams(entityId, handle1));

    const candidate = await svc.registerExperiment(entityId, {
      expId: 'exp-flank-v2',
      domain: 'game:minecraft',
      slot: 'combat_engage',
      name: '绕盾拉侧贴脸',
      version: 2,
      matcher: { countTier: 'single', entityTypes: ['skeleton'] },
      specificity: 100,
      artifactRef: 'tactics/flank-close.js',
      rationale: '借走位逼近弓箭死角',
      status: 'testing',
      minTrials: 10,
    });

    // 写入 9 场：不足 10 场，必须拒绝晋升
    for (let i = 0; i < 9; i += 1) {
      clock.advance(1000);
      await svc.recordTrial(entityId, {
        expId: candidate.expId,
        domain: 'game:minecraft',
        slot: 'combat_engage',
        context: { foeKey: 'skeleton', foeKind: 'skeleton', countTier: 'single' },
        outcome: 'success',
        metrics: { durationMs: 3000 + i * 100, damageTaken: 1, hpDelta: -1 },
        timelineText: `第 ${i + 1} 场贴身成功`,
      });
    }

    const blockedPromote = await execReflTool(h1, scope1, REFLECTION_PROMOTE_EXPERIMENT_TOOL_NAME, {
      domain: 'game:minecraft',
      expId: candidate.expId,
    });
    assert.equal(blockedPromote.ok, false);
    assert.equal(blockedPromote.promoted, false);
    assert.equal(blockedPromote.reason, 'insufficient_trials');
    assert.equal(blockedPromote.currentTrials, 9);
    assert.equal(blockedPromote.minTrials, 10);

    // 写入第 10 场
    clock.advance(1000);
    await svc.recordTrial(entityId, {
      expId: candidate.expId,
      domain: 'game:minecraft',
      slot: 'combat_engage',
      context: { foeKey: 'skeleton', foeKind: 'skeleton', countTier: 'single' },
      outcome: 'success',
      metrics: { durationMs: 2800, damageTaken: 0, hpDelta: 0 },
      timelineText: '第 10 场无伤击杀',
    });

    const promoted = await execReflTool(h1, scope1, REFLECTION_PROMOTE_EXPERIMENT_TOOL_NAME, {
      domain: 'game:minecraft',
      expId: candidate.expId,
    });
    assert.equal(promoted.ok, true);
    assert.equal(promoted.promoted, true);
    assert.equal(promoted.experiment.status, 'proven');
    assert.deepEqual(promoted.retiredIds, ['exp-old-proven'], '同 slot+matcher 的旧 proven 应被自动归档');
    assert.equal(events.some((e) => e.reason === 'promoted' && e.experiment.expId === candidate.expId), true);
    assert.equal(events.some((e) => e.reason === 'retired' && e.experiment.expId === 'exp-old-proven'), true);

    // 验证淘汰工具也生效
    const expExtra = await svc.registerExperiment(entityId, {
      expId: 'exp-to-retire',
      domain: 'game:minecraft',
      slot: 'combat_engage',
      name: '待淘汰方案',
      version: 1,
      matcher: { entityTypes: ['zombie'] },
      specificity: 50,
      artifactRef: 'tactics/bad-idea.js',
      rationale: '测试淘汰',
      status: 'testing',
    });
    const retired = await execReflTool(h1, scope1, REFLECTION_RETIRE_EXPERIMENT_TOOL_NAME, {
      domain: 'game:minecraft',
      expId: expExtra.expId,
    });
    assert.equal(retired.ok, true);
    assert.equal(retired.experiment.status, 'retired');
    assert.equal(events.some((e) => e.reason === 'retired' && e.experiment.expId === expExtra.expId), true);

    unsub();
    handle1.revoke();
    await h1.cleanup();
    await store1.stop();

    // 第二轮全新启动，确认所有 SQLite 实验和试验持久化 intact
    const store2 = new MemoryStore();
    await store2.start();
    const prov2 = new MemoryProvisioner(store2, dir);
    const handle2 = await prov2.openHandle(entityId);
    const h2 = await createHarness({ dataDir: dir, clock });
    await h2.host.rootCtx.plugin(reflectionPlugin);
    await h2.host.entities.attachEntity(makeEntityParams(entityId, handle2));

    const svc2 = h2.host.rootCtx.reflection;
    const provenAfterReload = await svc2.listExperiments(entityId, {
      domain: 'game:minecraft',
      slot: 'combat_engage',
      statuses: ['proven'],
    });
    assert.equal(provenAfterReload.length, 1);
    assert.equal(provenAfterReload[0].expId, 'exp-flank-v2');

    const retiredAfterReload = await svc2.listExperiments(entityId, {
      domain: 'game:minecraft',
      statuses: ['retired'],
    });
    assert.equal(retiredAfterReload.some((e) => e.expId === 'exp-old-proven'), true);
    assert.equal(retiredAfterReload.some((e) => e.expId === 'exp-to-retire'), true);

    handle2.revoke();
    await h2.cleanup();
    await store2.stop();

    return 'minTrials=10 + supersede + SQLite reload verified';
  } finally {
    await store1.stop().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. Deterministic slice analytics (reflection_query_trials)
// ---------------------------------------------------------------------------
await test('4. reflection_query_trials 按多维上下文分片精确聚合胜率与指标均值', async () => {
  const harness = await createHarness();
  try {
    await harness.host.rootCtx.plugin(reflectionPlugin);
    const svc = harness.host.rootCtx.reflection;
    svc.registerSlot({
      domain: 'game:minecraft',
      slot: 'combat_engage',
      displayName: '接敌策略',
      description: 'MC 接敌微策略',
      contextDimensions: ['foeKind', 'countTier'],
      primaryMetrics: ['damageTaken', 'durationMs'],
    });

    const scope = await harness.host.entities.attachEntity(makeEntityParams('entity-analytics'));

    await svc.registerExperiment(scope.entityId, {
      expId: 'exp-charge',
      domain: 'game:minecraft',
      slot: 'combat_engage',
      name: '正面强冲',
      version: 1,
      matcher: {},
      specificity: 0,
      artifactRef: 'tactics/naive_charge.js',
      rationale: '基线强冲',
      status: 'baseline',
    });

    // 3 场单僵尸：全胜，damageTaken=[2, 4, 0] (avg=2)
    for (const dmg of [2, 4, 0]) {
      await svc.recordTrial(scope.entityId, {
        expId: 'exp-charge',
        domain: 'game:minecraft',
        slot: 'combat_engage',
        context: { foeKind: 'zombie', countTier: 'single' },
        outcome: 'success',
        metrics: { damageTaken: dmg, durationMs: 2000 },
      });
    }
    // 2 场群苦力怕+骷髅：1撤退(failure)、1死亡(died)，damageTaken=[12, 20] (avg=16)
    await svc.recordTrial(scope.entityId, {
      expId: 'exp-charge',
      domain: 'game:minecraft',
      slot: 'combat_engage',
      context: { foeKind: 'creeper+skeleton', countTier: 'pack' },
      outcome: 'failure',
      metrics: { damageTaken: 12, durationMs: 5000 },
    });
    await svc.recordTrial(scope.entityId, {
      expId: 'exp-charge',
      domain: 'game:minecraft',
      slot: 'combat_engage',
      context: { foeKind: 'creeper+skeleton', countTier: 'pack' },
      outcome: 'died',
      metrics: { damageTaken: 20, durationMs: 4000 },
    });

    const res = await execReflTool(harness, scope, REFLECTION_QUERY_TRIALS_TOOL_NAME, {
      domain: 'game:minecraft',
      slot: 'combat_engage',
      expId: 'exp-charge',
    });

    assert.equal(res.totalTrials, 5);
    assert.equal(res.experiments.length, 1);
    assert.equal(Math.round(res.experiments[0].successRate * 100), 60);
    assert.equal(Math.round(res.experiments[0].deathRate * 100), 20);
    assert.equal(res.experiments[0].metrics.damageTaken.avg, 7.6);

    const zombieSlice = res.contextSlices.find((s) => s.dimension === 'foeKind' && s.value === 'zombie');
    const packSlice = res.contextSlices.find((s) => s.dimension === 'countTier' && s.value === 'pack');
    assert.ok(zombieSlice);
    assert.equal(zombieSlice.trialCount, 3);
    assert.equal(zombieSlice.successRate, 1);
    assert.equal(zombieSlice.metrics.damageTaken.avg, 2);
    assert.ok(packSlice);
    assert.equal(packSlice.trialCount, 2);
    assert.equal(packSlice.successRate, 0);
    assert.equal(packSlice.deathRate, 0.5);
    assert.equal(packSlice.metrics.damageTaken.avg, 16);

    return `total=${res.totalTrials}, slices=${res.contextSlices.length}`;
  } finally {
    await harness.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 5. Triggers (crashed, baseline_friction, signal, persona, priority-yield vs QUOTA)
// ---------------------------------------------------------------------------
await test('5. 触发队列（crashed 熔断、基线摩擦、notifySignal、includePersona:true、重试边界与冷却合并）', async () => {
  const clock = new ManualClock(1_700_200_000_000);
  const runs = [];
  let releaseFirst = null;
  let controller = null;
  let attemptCount = 0;

  const harness = await createHarness({
    clock,
    turnExecutor: async (scope, spec, _loopCtx, input) => {
      attemptCount += 1;
      runs.push({ entityId: scope.entityId, spec, input, attempt: attemptCount });
      if (attemptCount === 1) {
        const err = new Error('priority-yield: concurrency slot full');
        err.code = 'CONCURRENCY_LIMIT';
        err.details = { scope: 'priority-yield' };
        throw err;
      }
      if (attemptCount === 2) {
        await new Promise((res) => {
          releaseFirst = res;
        });
      }
      return {
        turnId: `refl-${attemptCount}`,
        eventId: 'ev-r',
        loopId: 'reflection:once',
        loopKind: 'reflection',
        status: 'silent',
        text: '复盘发现单手硬冲骷髅太吃箭，先绕柱贴近。',
        externalSpeeches: [],
        stepsUsed: 1,
      };
    },
  });

  try {
    await harness.host.rootCtx.plugin(reflectionPlugin, {
      cooldownMs: 30_000,
      highUrgencyCooldownMs: 5_000,
      baselineFrictionMinTrials: 3,
      onReady: (c) => {
        controller = c;
      },
    });
    const svc = harness.host.rootCtx.reflection;
    const changed = [];
    svc.onExperimentChanged((e) => changed.push(e));
    const scope = await harness.host.entities.attachEntity(makeEntityParams('entity-trig'));

    // (a) crashed trial -> 自动标为 crashed 并触发 high-urgency 复盘 (第一次因 priority-yield 重试成功)
    await svc.registerExperiment(scope.entityId, {
      expId: 'exp-buggy',
      domain: 'game:minecraft',
      slot: 'combat_engage',
      name: '易崩溃脚本',
      version: 1,
      matcher: {},
      specificity: 10,
      artifactRef: 'tactics/buggy.js',
      rationale: '测试崩溃自动熔断',
      status: 'testing',
    });

    await svc.recordTrial(scope.entityId, {
      expId: 'exp-buggy',
      domain: 'game:minecraft',
      slot: 'combat_engage',
      context: { foeKind: 'skeleton' },
      outcome: 'crashed',
      metrics: { damageTaken: 6 },
      timelineText: 'TypeError: cannot read x of undefined',
    });

    const buggyAfter = await svc.listExperiments(scope.entityId, { domain: 'game:minecraft' });
    assert.equal(buggyAfter[0].status, 'crashed');
    assert.equal(changed.some((e) => e.reason === 'crashed' && e.experiment.expId === 'exp-buggy'), true);

    // 等第2次（重试后那次）停在 releaseFirst（1200ms 退避，等足 3500ms）
    for (let i = 0; i < 140 && releaseFirst === null; i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(releaseFirst, 'priority-yield 后必须自动重试启动第 2 次复盘');
    assert.equal(runs[0].spec.includePersona, true, 'reflection loop 必须保留 includePersona: true');

    // 第 2 次还在运行中，连发 2 次同槽位 notifySignal -> 冷却合并为最多 1 次 pending
    clock.advance(6_000);
    svc.notifySignal(scope.entityId, {
      domain: 'game:minecraft',
      slot: 'combat_engage',
      kind: 'milestone',
      summary: '连续遭遇偷袭',
    });
    svc.notifySignal(scope.entityId, {
      domain: 'game:minecraft',
      slot: 'combat_engage',
      kind: 'user_feedback',
      summary: '合并后的最新信号',
    });

    releaseFirst();
    await controller.awaitIdle();
    // attempt 1 (yield) + attempt 2 (crashed turn) + attempt 3 (1 merged pending)
    assert.equal(runs.length, 3, `合并后应总共运行 3 次 attempt，实际 ${runs.length}`);
    assert.equal(runs[2].input.content.includes('合并后的最新信号'), true);

    // (b) QUOTA_EXHAUSTED 绝不重试
    clock.advance(40_000);
    const errors = [];
    const hQuota = await createHarness({
      clock,
      turnExecutor: async () => {
        const err = new Error('quota');
        err.code = 'QUOTA_EXHAUSTED';
        throw err;
      },
    });
    let quotaRuns = 0;
    let qController = null;
    await hQuota.host.rootCtx.plugin(reflectionPlugin, {
      cooldownMs: 1000,
      onReady: (c) => {
        qController = c;
      },
      onReflectionScheduled: () => {
        quotaRuns += 1;
      },
      onReflectionError: (_id, err) => {
        errors.push(err);
      },
    });
    const qScope = await hQuota.host.entities.attachEntity(makeEntityParams('entity-q'));
    hQuota.host.rootCtx.reflection.notifySignal(qScope.entityId, {
      domain: 'game:minecraft',
      slot: 'combat_engage',
      kind: 'setback',
      summary: '触发配额测试',
    });
    await qController.awaitIdle();
    assert.equal(quotaRuns, 1, 'QUOTA_EXHAUSTED 时只调 1 次、不得死循环重试');
    assert.equal(errors.length, 1);
    await hQuota.cleanup();

    // (c) baseline_friction 触发
    clock.advance(40_000);
    await svc.registerExperiment(scope.entityId, {
      expId: 'exp-base',
      domain: 'game:minecraft',
      slot: 'combat_engage',
      name: '正面直冲基线',
      version: 1,
      matcher: {},
      specificity: 0,
      artifactRef: 'tactics/naive_charge.js',
      rationale: '基线',
      status: 'baseline',
    });
    const runsBeforeFriction = runs.length;
    for (let i = 0; i < 3; i += 1) {
      await svc.recordTrial(scope.entityId, {
        expId: 'exp-base',
        domain: 'game:minecraft',
        slot: 'combat_engage',
        context: { foeKind: 'creeper' },
        outcome: 'died',
        metrics: { damageTaken: 20 },
      });
    }
    await controller.awaitIdle();
    assert.equal(runs.length > runsBeforeFriction, true, '基线连续受挫 3 次必须触发复盘思考新方案');

    return `runs=${runs.length}, quotaAttempts=${quotaRuns}`;
  } finally {
    await harness.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 6. First-person insights CRUD & one-shot receipt consumption
// ---------------------------------------------------------------------------
await test('6. 第一人称心得 list/upsert/retire 与一次性轻量回执消费', async () => {
  let controller = null;
  const harness = await createHarness({
    initialGameId: 'minecraft',
    turnExecutor: async () => ({
      turnId: 'refl-receipt',
      eventId: 'ev-r',
      loopId: 'reflection:once',
      loopKind: 'reflection',
      status: 'silent',
      text: '刚才发现绕树贴近骷髅少挨两箭，下次还想再试几把！',
      externalSpeeches: [],
      stepsUsed: 1,
    }),
  });

  try {
    await harness.host.rootCtx.plugin(reflectionPlugin, {
      cooldownMs: 1000,
      onReady: (c) => {
        controller = c;
      },
    });
    const svc = harness.host.rootCtx.reflection;
    const scope = await harness.host.entities.attachEntity(makeEntityParams('entity-ins'));

    const up = await execReflTool(harness, scope, REFLECTION_UPSERT_INSIGHT_TOOL_NAME, {
      insightId: 'ins-1',
      scope: 'game:minecraft',
      kind: 'strategy',
      situation: '被骷髅架弓瞄准',
      content: '别直直往前莽，借树木或石头侧身贴近。',
    });
    assert.equal(up.ok, true);

    const listed = await execReflTool(harness, scope, REFLECTION_LIST_INSIGHTS_TOOL_NAME, {
      scopes: ['game:minecraft'],
    });
    assert.equal(listed.count, 1);

    svc.notifySignal(scope.entityId, {
      domain: 'game:minecraft',
      slot: 'combat_engage',
      kind: 'user_feedback',
      summary: '复盘回执测试',
    });
    await controller.awaitIdle();

    const provider = harness.promptRegistry
      .listContextProviders('main', scope.loops.main.ctx)
      .find((p) => p.name === REFLECTION_INSIGHTS_CONTEXT_NAME);

    const firstRender = await provider.render(scope, makeTrigger());
    assert.equal(firstRender.includes('绕树贴近骷髅少挨两箭'), true, '首次 render 应带出一次性回执');

    const secondRender = await provider.render(scope, makeTrigger());
    assert.equal(secondRender.includes('绕树贴近骷髅少挨两箭'), false, '回执消费后不得重复出现');

    const retired = await execReflTool(harness, scope, REFLECTION_RETIRE_INSIGHT_TOOL_NAME, {
      insightId: 'ins-1',
    });
    assert.equal(retired.ok, true);
    assert.equal(retired.removed, true);

    const listedAfter = await execReflTool(harness, scope, REFLECTION_LIST_INSIGHTS_TOOL_NAME, {});
    assert.equal(listedAfter.count, 0);

    return 'insight CRUD + one-shot receipt verified';
  } finally {
    await harness.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 7. Legacy lessons.json one-time migration & attach-to-render race safety
// ---------------------------------------------------------------------------
await test('7. 旧版 lessons.json 一次性兼容迁移（attach 后立即 render 竞态安全、不重复）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wisp-refl-legacy-'));
  try {
    const entityId = 'entity-legacy';
    const legacyDir = join(dir, 'entities', entityId, 'reflection');
    await mkdir(legacyDir, { recursive: true });
    await writeFile(
      join(legacyDir, 'lessons.json'),
      JSON.stringify({
        lessons: [
          {
            scope: 'global',
            situation: '晚上在野外赶路',
            lesson: '听到嘶嘶声立刻转身拉开距离，不要站在原地犹豫。',
            updatedAtMs: 1_700_000_000_123,
          },
          {
            scope: 'game:minecraft',
            situation: '进矿洞前',
            lesson: '带够火把和顺手武器再去深层探索。',
            updatedAtMs: 1_700_000_000_456,
          },
        ],
      }),
      'utf8',
    );

    const harness = await createHarness({ dataDir: dir, initialGameId: 'minecraft' });
    await harness.host.rootCtx.plugin(reflectionPlugin);

    // attach 后**不加任何 sleep** 立即 render，验证 legacyMigrationPromise await 起效
    const scope = await harness.host.entities.attachEntity(makeEntityParams(entityId));
    const provider = harness.promptRegistry
      .listContextProviders('main', scope.loops.main.ctx)
      .find((p) => p.name === REFLECTION_INSIGHTS_CONTEXT_NAME);

    const rendered = await provider.render(scope, makeTrigger());
    assert.equal(rendered.includes('听到嘶嘶声立刻转身拉开距离'), true, 'global 迁移后应在 general 中立即生效');
    assert.equal(rendered.includes('带够火把和顺手武器'), true, 'game:minecraft 迁移后应在 MC 场景立即生效');

    const list1 = await execReflTool(harness, scope, REFLECTION_LIST_INSIGHTS_TOOL_NAME, {});
    assert.equal(list1.count, 2);

    // 重新 detach + attach 后不重复迁移
    await harness.host.entities.detachEntity(entityId);
    const scope2 = await harness.host.entities.attachEntity(makeEntityParams(entityId));
    const list2 = await execReflTool(harness, scope2, REFLECTION_LIST_INSIGHTS_TOOL_NAME, {});
    assert.equal(list2.count, 2, '已有记录时不重复导入 legacy lessons.json');

    await harness.cleanup();
    return 'legacy lessons migration + race protection verified';
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 8. Cooldown drop must NOT commit watermarks (testing_ready & baseline_friction)
// ---------------------------------------------------------------------------
await test('8. 冷却期丢弃触发不得提前提交计数水位（testing_ready 与 baseline_friction 阈值不翻倍）', async () => {
  const clock = new ManualClock(1_700_300_000_000);
  const runs = [];
  let controller = null;
  const harness = await createHarness({
    clock,
    turnExecutor: async (_scope, _spec, _loopCtx, input) => {
      runs.push(input.meta ?? {});
      return {
        turnId: `refl-cd-${runs.length}`,
        eventId: 'ev-cd',
        loopId: 'reflection:once',
        loopKind: 'reflection',
        status: 'silent',
        text: 'ok',
        externalSpeeches: [],
        stepsUsed: 1,
      };
    },
  });

  try {
    await harness.host.rootCtx.plugin(reflectionPlugin, {
      cooldownMs: 30_000,
      highUrgencyCooldownMs: 5_000,
      baselineFrictionMinTrials: 3,
      onReady: (c) => {
        controller = c;
      },
    });
    const svc = harness.host.rootCtx.reflection;
    const scope = await harness.host.entities.attachEntity(makeEntityParams('entity-cd'));

    // 8a. testing_ready hits cooldown after an earlier normal signal
    svc.notifySignal(scope.entityId, {
      domain: 'game:minecraft',
      slot: 'combat_engage',
      kind: 'milestone',
      summary: '开启冷却期',
    });
    await controller.awaitIdle();
    assert.equal(runs.length, 1);

    await svc.registerExperiment(scope.entityId, {
      expId: 'exp-cd-test',
      domain: 'game:minecraft',
      slot: 'combat_engage',
      name: '冷却测试实验',
      version: 1,
      matcher: {},
      specificity: 5,
      artifactRef: 'tactics/cd_test.js',
      rationale: '测试冷却期不提交 watermark',
      status: 'testing',
      minTrials: 5,
    });

    // Advance only 5s (< 30s cooldownMs) and record minTrials (5) trials -> dropped by cooldown
    clock.advance(5_000);
    for (let i = 0; i < 5; i += 1) {
      await svc.recordTrial(scope.entityId, {
        expId: 'exp-cd-test',
        domain: 'game:minecraft',
        slot: 'combat_engage',
        context: { foeKind: 'zombie' },
        outcome: 'success',
        metrics: { damageTaken: 1 },
      });
    }
    await controller.awaitIdle();
    assert.equal(runs.length, 1, '冷却期内达到门槛不应派发复盘');

    // Advance past 30s cooldownMs and record 1 more trial (6th total, NOT 10th) -> MUST trigger immediately
    clock.advance(30_000);
    await svc.recordTrial(scope.entityId, {
      expId: 'exp-cd-test',
      domain: 'game:minecraft',
      slot: 'combat_engage',
      context: { foeKind: 'zombie' },
      outcome: 'success',
      metrics: { damageTaken: 1 },
    });
    await controller.awaitIdle();
    assert.equal(runs.length, 2, '冷却期后第 minTrials+1 场必须立即触发，不得翻倍等待 2*minTrials');
    assert.equal(runs[1].reason, 'testing_ready');

    // 8b. baseline_friction hits cooldown in another slot
    svc.notifySignal(scope.entityId, {
      domain: 'game:minecraft',
      slot: 'encounter_reaction',
      kind: 'milestone',
      summary: '遇怪槽位开启冷却期',
    });
    await controller.awaitIdle();
    assert.equal(runs.length, 3);

    await svc.registerExperiment(scope.entityId, {
      expId: 'exp-cd-base',
      domain: 'game:minecraft',
      slot: 'encounter_reaction',
      name: '遇怪基线',
      version: 1,
      matcher: {},
      specificity: 0,
      artifactRef: 'tactics/base_react.js',
      rationale: '基线',
      status: 'baseline',
    });

    // Advance only 5s (< 30s cooldownMs) and record 3 setbacks ('failure', urgency=normal)
    clock.advance(5_000);
    for (let i = 0; i < 3; i += 1) {
      await svc.recordTrial(scope.entityId, {
        expId: 'exp-cd-base',
        domain: 'game:minecraft',
        slot: 'encounter_reaction',
        context: { foeKind: 'skeleton' },
        outcome: 'failure',
        metrics: { damageTaken: 4 },
      });
    }
    await controller.awaitIdle();
    assert.equal(runs.length, 3, '冷却期内达基线摩擦门槛不应派发复盘');

    // Advance past 30s cooldownMs and record 1 more setback (4th total, NOT 6th) -> MUST trigger immediately
    clock.advance(30_000);
    await svc.recordTrial(scope.entityId, {
      expId: 'exp-cd-base',
      domain: 'game:minecraft',
      slot: 'encounter_reaction',
      context: { foeKind: 'skeleton' },
      outcome: 'failure',
      metrics: { damageTaken: 4 },
    });
    await controller.awaitIdle();
    assert.equal(runs.length, 4, '冷却期后第 step+1 次受挫必须立即触发 baseline_friction，不得翻倍等待 2*step');
    assert.equal(runs[3].reason, 'baseline_friction');

    return 'cooldown watermark non-commit verified';
  } finally {
    await harness.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 9. Unmounted testing experiment does not suppress baseline_friction + Layer 1 FIFO vs Layer 2 preservation + un-truncated timelineText
// ---------------------------------------------------------------------------
await test('9. 同槽存在未挂载 testing 实验时 baseline_friction 仍触发 + 双层隔离与零截断 timelineText', async () => {
  const clock = new ManualClock(1_700_300_000_000);
  const runs = [];
  const harness = await createHarness({
    clock,
    turnExecutor: async (scope, spec, _loopCtx, input) => {
      runs.push({ reason: input.content });
      return {
        turnId: `refl-l2-${runs.length}`,
        eventId: 'ev-l2',
        loopId: 'reflection:l2',
        status: 'completed',
        text: '复盘完成',
        externalSpeeches: [],
        toolCalls: [],
        stepsUsed: 1,
        committedAtMs: clock.wallNow(),
      };
    },
  });

  try {
    let controller = null;
    await harness.host.rootCtx.plugin(reflectionPlugin, {
      cooldownMs: 1000,
      highUrgencyCooldownMs: 500,
      baselineFrictionMinTrials: 3,
      maxLiveTrials: 5,
      onReady: (c) => {
        controller = c;
      },
    });
    const scope = await harness.host.entities.attachEntity(makeEntityParams('entity-two-layer'));
    const svc = harness.host.rootCtx.reflection;

    // 9a. 注册默认 baseline 与同槽未挂载的 testing 实验
    await svc.registerExperiment(scope.entityId, {
      expId: 'exp-base-slot',
      domain: 'game:minecraft',
      slot: 'combat_engage',
      name: '默认迎敌',
      version: 1,
      matcher: {},
      specificity: 0,
      rationale: '默认基线',
      status: 'baseline',
    });
    await svc.registerExperiment(scope.entityId, {
      expId: 'exp-unmounted-testing',
      domain: 'game:minecraft',
      slot: 'combat_engage',
      name: '库中候选：盾反骨架',
      version: 1,
      matcher: { entityTypes: ['skeleton'] },
      specificity: 120,
      rationale: '待伙伴挂载的候选',
      status: 'testing',
    });

    // 连续记录 3 场默认基线受挫，即使同槽存在 unmounted testing，也必须正常触发 baseline_friction
    const longTimeline = `起手遭遇骷髅射箭:${'X'.repeat(1100)}:最终撤退`;
    assert.equal(longTimeline.length > 1000, true);
    for (let i = 0; i < 3; i += 1) {
      clock.advance(2_000);
      await svc.recordTrial(scope.entityId, {
        expId: 'exp-base-slot',
        domain: 'game:minecraft',
        slot: 'combat_engage',
        context: { foeKey: 'skeleton', countTier: 'single' },
        outcome: 'failure',
        metrics: { damageTaken: 10 + i, durationMs: 3000 },
        timelineText: i === 0 ? longTimeline : `baseline trial ${i}`,
      });
    }
    await controller.awaitIdle();
    assert.equal(runs.length >= 1, true, '同槽存在未挂载 testing 实验时 baseline_friction 仍须正常触发');

    // 9b. 注册另一个高频战术并再写 6 条实时战报，使层 1 (maxLiveTrials=5) 滚出早期的 4 条（含 longTimeline 与第 1/2 条）
    await svc.registerExperiment(scope.entityId, {
      expId: 'exp-lowfreq-ref',
      domain: 'game:minecraft',
      slot: 'combat_assist',
      name: '专属护主脚本',
      version: 1,
      matcher: { entityTypes: ['creeper'] },
      specificity: 120,
      rationale: '苦力怕护主对照',
      status: 'proven',
    });
    clock.advance(2_000);
    await svc.recordTrial(scope.entityId, {
      expId: 'exp-lowfreq-ref',
      domain: 'game:minecraft',
      slot: 'combat_assist',
      context: { foeKey: 'creeper', triggerKind: 'nearby' },
      outcome: 'success',
      metrics: { damageTaken: 1, durationMs: 900 },
      timelineText: longTimeline,
    });

    // 再写 5 条战斗（全部走另一个战术），将上面的低频与早先记录完全挤出层 1 (cap=5)
    for (let j = 0; j < 5; j += 1) {
      clock.advance(2_000);
      await svc.recordTrial(scope.entityId, {
        expId: 'exp-base-slot',
        domain: 'game:minecraft',
        slot: 'combat_engage',
        context: { foeKey: 'zombie', countTier: 'single' },
        outcome: 'success',
        metrics: { damageTaken: 2, durationMs: 1200 },
        timelineText: j === 4 ? `最新长轨迹:${'Z'.repeat(1050)}:收尾` : `spam-${j}`,
      });
    }
    await controller.awaitIdle();

    // 验证层 1 只保留最近 5 条，且完整保留了 >1000 字符轨迹，无截断
    const liveAll = await svc.queryTrials(scope.entityId, { domain: 'game:minecraft', limit: 100 });
    assert.equal(liveAll.length, 5, '层 1 实时记录必须严格遵循 maxLiveTrials=5 的 FIFO 上限');
    assert.equal(liveAll.some((t) => t.expId === 'exp-lowfreq-ref'), false, '早先低频记录应按时间 FIFO 移出层 1');
    assert.equal(
      liveAll[0].timelineText,
      `最新长轨迹:${'Z'.repeat(1050)}:收尾`,
      '层 1 查询返回的 timelineText 必须完整无截断',
    );

    // 验证层 2 独立保留低频战术的累计对照数据与无截断代表样本
    const refs = await svc.listExperimentReferences(scope.entityId, {
      domain: 'game:minecraft',
      expId: 'exp-lowfreq-ref',
    });
    assert.equal(refs.length, 1);
    assert.equal(refs[0].totalTrials, 1, '层 2 统计不得随层 1 FIFO 淘汰丢失');
    assert.equal(refs[0].referenceTrials[0].timelineText, longTimeline, '层 2 参考样本必须零截断保留 >1000 字符完整轨迹');

    // 验证 reflection_query_trials 融合输出同时带有层 2 统计与层 1 recentLiveTrials
    const queryRes = await execReflTool(harness, scope, REFLECTION_QUERY_TRIALS_TOOL_NAME, {
      domain: 'game:minecraft',
      recentLimit: 10,
    });
    assert.equal(queryRes.recentLiveTrials.length, 5);
    assert.equal(queryRes.recentLiveTrials[0].timelineText.length > 1000, true);
    const lowFreqSummary = queryRes.experiments.find((e) => e.expId === 'exp-lowfreq-ref');
    assert.ok(lowFreqSummary, '即使层 1 已被完全淘汰，层 2 仍应在分析中保留该实验统计');
    assert.equal(lowFreqSummary.trialCount, 1);
    assert.equal(lowFreqSummary.recentTimelines[0].includes(longTimeline), true);

    return 'two-layer + zero-truncation + baseline_friction verified';
  } finally {
    await harness.cleanup();
  }
});

summary('reflection-evolution-v3');
process.exitCode = exitCodeForFailures();
