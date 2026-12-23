/**
 * End-to-end integration & contract tests for L1 `EntityLoopRunner`,
 * `normalizeTriggerInput`, and `GlobalScheduler` foreground/background decoupling (T2.1).
 *
 * Uses REAL `CordisHost`, REAL `ToolRegistryService`, REAL `PromptRegistryService`,
 * REAL `@wisp/plugin-memory`, REAL `@wisp/plugin-silence`, REAL `@wisp/plugin-peer-chat`,
 * REAL `GlobalScheduler` + `QuotaLedger` + `StubGateway` + `Gate` +
 * `ResultCommitFence` + SQLite `MemoryStore`.
 *
 * Loads compiled modules from `process.env.WISP_DIST ?? '../dist/'` for parallel build isolation.
 */

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { defineTool } from '@wisp/plugin-api';

import { check, cleanup, eq, exitCodeForFailures, makeDataDir, summary } from './lib/harness.mjs';

const testDir = fileURLToPath(new URL('.', import.meta.url));
const distDir = process.env['WISP_DIST']
  ? isAbsolute(process.env['WISP_DIST'])
    ? process.env['WISP_DIST']
    : resolve(testDir, process.env['WISP_DIST'])
  : resolve(testDir, '../dist');

function distUrl(rel) {
  return pathToFileURL(join(distDir, rel)).href;
}

const { CordisHost } = await import(distUrl('core-plugin/index.js'));
const { ToolRegistryService } = await import(distUrl('loop/tool-registry.js'));
const { registerKernelSafetyGuards } = await import(distUrl('loop/tool-pipeline.js'));
const { PromptRegistryService } = await import(distUrl('loop/prompt-registry.js'));
const { DEFAULT_MAX_STEPS_BY_SOURCE, normalizeTriggerInput } = await import(
  distUrl('loop/trigger.js')
);
const { EntityLoopRunner } = await import(distUrl('loop/entity-loop.js'));
const { GlobalScheduler } = await import(distUrl('scheduler/index.js'));
const { QuotaLedger } = await import(distUrl('kernel/quota-ledger.js'));
const { Gate, ResultCommitFence } = await import(distUrl('kernel/gate.js'));
const { ManualClock } = await import(distUrl('kernel/clock.js'));
const { estimateApproxTokens } = await import(distUrl('kernel/token-meter.js'));
const { DEFAULT_POLICY, mergePolicyOverrides, validatePolicy } = await import(
  distUrl('kernel/policy.js')
);
const { GatewayRegistry, StubGateway } = await import(distUrl('provider/index.js'));
const { MemoryStore, MemoryProvisioner } = await import(distUrl('memory/index.js'));

const memoryPlugin = (await import(distUrl('builtin-plugins/memory/index.js'))).default;
const silencePlugin = (await import(distUrl('builtin-plugins/silence/index.js'))).default;
const uiChannelPlugin = (await import(distUrl('builtin-plugins/ui-channel/index.js'))).default;
const peerChatPlugin = (await import(distUrl('builtin-plugins/peer-chat/index.js'))).default;

function uiSayStep(callId, text, thought = '') {
  return {
    text: thought,
    toolCalls: [{ callId, name: 'ui_say', arguments: { text } }],
    stopReason: 'tool_use',
  };
}

async function runCase(name, fn) {
  try {
    await fn();
    check(name, true, 'ok');
  } catch (err) {
    check(name, false, err instanceof Error ? err.stack ?? err.message : String(err));
  }
}

async function waitUntil(predicate, timeoutMs = 5000, label = 'condition') {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`Timed out waiting for ${label}`);
    }
    await new Promise((r) => setTimeout(r, 10));
  }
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

function makeEntityConfig(entityId, displayName, overrides = {}) {
  return {
    schemaVersion: 1,
    id: entityId,
    displayName,
    createdAt: '2026-11-27T00:00:00.000Z',
    updatedAt: '2026-11-27T00:00:00.000Z',
    configVersion: 1,
    persona: { dir: 'persona', fingerprint: `sha256:${'a'.repeat(64)}` },
    model: {
      providerId: 'stub',
      modelId: 'stub-v1',
      params: {
        temperature: 0.7,
        topP: 1,
        maxOutputTokens: overrides.maxOutputTokens ?? 256,
        contextWindowTokens: overrides.contextWindowTokens ?? 8192,
        timeoutMs: 10_000,
        ...(overrides.reasoningEffort !== undefined ? { reasoningEffort: overrides.reasoningEffort } : {}),
      },
    },
    flags: {
      memory: overrides.memoryFlag ?? 'full',
      idle: false,
    },
  };
}

/**
 * Assemble a complete, real microkernel harness backed by SQLite MemoryStore
 * and disk-backed QuotaLedger inside an isolated temp directory.
 */
async function createHarness(options = {}) {
  const dataDir = await makeDataDir('wisp-entity-loop-');
  await mkdir(join(dataDir, 'kernel'), { recursive: true });

  const clock = new ManualClock(1_800_000_000_000);
  const gate = new Gate();
  gate.setPhase('running');
  const commitFence = new ResultCommitFence();

  const ledger = await QuotaLedger.open(join(dataDir, 'kernel', 'quota.journal'), {
    createIfMissing: true,
  });

  const policy = {
    ...DEFAULT_POLICY,
    global: {
      maxConcurrent: options.globalMaxConcurrent ?? 4,
      requestsPerMinute: 100,
      requestsPerHour: 1000,
      tokensPerHour: null,
    },
    providerDefaults: {
      maxConcurrent: options.providerMaxConcurrent ?? 4,
      requestsPerMinute: null,
      requestsPerHour: null,
    },
    entityDefaults: {
      maxConcurrent: options.entityMaxConcurrent ?? 1,
      requestsPerMinute: 100,
      requestsPerHour: 1000,
    },
    taskTypes: {
      peer: { requestsPerHour: 100 },
      idle: { requestsPerHour: 100 },
    },
  };

  const registry = new GatewayRegistry();
  const stub = new StubGateway('stub', { mode: 'scripted', usageKnown: true });
  registry.register(stub);

  const bootId = `boot-${randomUUID()}`;
  let runEpoch = 1;
  let controlEpoch = 1;
  const activeEntities = new Set();

  const makeStamp = (entityId) => ({
    bootId,
    entityId,
    runEpoch,
    controlEpoch,
    configVersion: 1,
    personaFingerprint: `sha256:${'a'.repeat(64)}`,
    session: null,
  });

  const isStampCurrent = (stamp) => {
    if (stamp.bootId !== bootId) return { ok: false, reason: 'bootId mismatch' };
    if (stamp.runEpoch !== runEpoch) return { ok: false, reason: 'runEpoch stale' };
    if (stamp.controlEpoch !== controlEpoch) return { ok: false, reason: 'controlEpoch stale' };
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

  const host = new CordisHost({
    kernel: {
      bootId,
      dataDir,
      gate,
      clock,
      version: '0.1.0-test',
    },
  });

  const tools = new ToolRegistryService(host.rootCtx);
  const prompts = new PromptRegistryService(host.rootCtx);

  registerKernelSafetyGuards(tools, {
    gate,
    isCurrentStamp: (stamp) => isStampCurrent(stamp).ok,
    isEntityActive: (entityId) => activeEntities.has(entityId),
  });

  host.rootCtx.plugin(memoryPlugin);
  host.rootCtx.plugin(silencePlugin);
  host.rootCtx.plugin(uiChannelPlugin);
  host.rootCtx.plugin(peerChatPlugin);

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

  host.entities.setTurnExecutor(runner.asExecutor());

  const handles = new Map();

  async function attachEntity(displayName, entityOverrides = {}) {
    const entityId = randomUUID();
    const memory = await provisioner.openHandle(entityId);
    handles.set(entityId, memory);
    activeEntities.add(entityId);
    const scope = await host.entities.attachEntity({
      entityId,
      memory,
      persona: makePersona(displayName),
      config: makeEntityConfig(entityId, displayName, entityOverrides),
    });
    return { entityId, scope, memory };
  }

  function bumpWorkStamp() {
    runEpoch += 1;
    controlEpoch += 1;
  }

  async function destroy() {
    runner.dispose();
    stub.releaseAllBarriers();
    await host.dispose();
    for (const handle of handles.values()) {
      handle.revoke();
    }
    handles.clear();
    await memoryStore.stop();
    await ledger.close();
    await cleanup(dataDir);
  }

  return {
    dataDir,
    clock,
    gate,
    commitFence,
    ledger,
    policy,
    registry,
    stub,
    scheduler,
    memoryStore,
    provisioner,
    host,
    tools,
    prompts,
    runner,
    attachEntity,
    bumpWorkStamp,
    destroy,
  };
}

// ===========================================================================
// 0. Trigger Normalization Unit Contract
// ===========================================================================
console.log('=== 0. Trigger Normalization Contract ===');

await runCase('normalizeTriggerInput maps sourceKind defaults, generates UUID, freezes meta', async () => {
  eq('DEFAULT_MAX_STEPS_BY_SOURCE ui-user', DEFAULT_MAX_STEPS_BY_SOURCE['ui-user'], 6);
  eq('DEFAULT_MAX_STEPS_BY_SOURCE external', DEFAULT_MAX_STEPS_BY_SOURCE.external, 4);
  eq('DEFAULT_MAX_STEPS_BY_SOURCE observation', DEFAULT_MAX_STEPS_BY_SOURCE.observation, 4);
  eq('DEFAULT_MAX_STEPS_BY_SOURCE peer', DEFAULT_MAX_STEPS_BY_SOURCE.peer, 2);
  eq('DEFAULT_MAX_STEPS_BY_SOURCE schedule', DEFAULT_MAX_STEPS_BY_SOURCE.schedule, 3);

  const ui = normalizeTriggerInput(
    { sourceKind: 'ui-user', content: '你好', meta: { tag: 'v1' } },
    { nowMs: 12345 },
  );
  assert.equal(ui.taskType, 'user');
  assert.equal(ui.allowSilence, false);
  assert.equal(ui.maxStepsPerTurn, 6);
  assert.equal(ui.createdAtMs, 12345);
  assert.ok(ui.eventId.length >= 32);
  assert.ok(Object.isFrozen(ui));
  assert.ok(Object.isFrozen(ui.meta));

  const obs = normalizeTriggerInput({ sourceKind: 'observation', content: '看到一只猫' });
  assert.equal(obs.taskType, 'external');
  assert.equal(obs.allowSilence, true);
  assert.equal(obs.maxStepsPerTurn, 4);

  const peer = normalizeTriggerInput({ sourceKind: 'peer', content: '嗨' });
  assert.equal(peer.taskType, 'peer');
  assert.equal(peer.allowSilence, true);
  assert.equal(peer.maxStepsPerTurn, 2);

  const sched = normalizeTriggerInput(
    { sourceKind: 'schedule', content: '定时反思' },
    { defaultMaxSteps: 5 },
  );
  assert.equal(sched.taskType, 'idle');
  assert.equal(sched.allowSilence, true);
  assert.equal(sched.maxStepsPerTurn, 5);
});

// ===========================================================================
// 1. 3-Step Multi-Tool Loop (recall_memory -> remember_fact -> final reply)
// ===========================================================================
console.log('\n=== 1. 3-Step Multi-Tool Loop + Real SQLite + QuotaLedger ===');

await runCase('3-step loop bills QuotaLedger 3 times and commits reply + fact to SQLite', async () => {
  const h = await createHarness();
  try {
    const { entityId, scope, memory } = await h.attachEntity('小澄');

    // Seed an existing fact so recall_memory finds real SQLite data.
    const seedEventId = randomUUID();
    await memory.append({
      kind: 'event',
      eventId: seedEventId,
      sourceKind: 'ui-user',
      sourceActorId: 'user-1',
      sourceRef: { seed: true },
      payload: { text: '我喜欢喝茉莉花茶' },
      createdAtMs: 1_799_999_000_000,
      disposition: 'accepted',
    });
    await memory.append({
      kind: 'fact',
      factId: randomUUID(),
      content: '用户喜欢喝茉莉花茶',
      sourceEventId: seedEventId,
      sourceActorId: 'user-1',
      createdAtMs: 1_799_999_000_001,
      trustKind: 'user_statement',
    });

    const hookOrder = [];
    scope.ctx.on('agent/pre-turn', (s) => {
      hookOrder.push('agent/pre-turn');
      return s;
    });
    scope.ctx.on('prompt/assemble', (s) => {
      hookOrder.push(`prompt/assemble:${s.step}`);
      return s;
    });
    scope.ctx.on('step/pre-llm', (s) => {
      hookOrder.push(`step/pre-llm:${s.step}`);
      return s;
    });
    scope.ctx.on('step/post-llm', (s) => {
      hookOrder.push(`step/post-llm:${s.step}`);
      return s;
    });
    scope.ctx.on('turn/commit', (s) => {
      hookOrder.push('turn/commit');
      return s;
    });
    scope.ctx.on('turn/post-commit', () => {
      hookOrder.push('turn/post-commit');
    });

    h.stub.setScript([
      {
        text: '',
        toolCalls: [
          { callId: 'call-1', name: 'recall_memory', arguments: { query: '茉莉花茶' } },
        ],
        stopReason: 'tool_use',
      },
      {
        text: '',
        toolCalls: [
          {
            callId: 'call-2',
            name: 'remember_fact',
            arguments: { content: '用户今天还买了桂花乌龙' },
          },
        ],
        stopReason: 'tool_use',
      },
      uiSayStep('call-3', '我记得你喜欢喝茉莉花茶，也把你今天买了桂花乌龙记下来啦！'),
    ]);

    const outcome = await scope.enqueueTrigger({
      sourceKind: 'ui-user',
      sourceActorId: 'user-1',
      content: '你还记得我喜欢喝什么茶吗？另外我今天买了桂花乌龙。',
    });

    assert.equal(outcome.status, 'responded');
    assert.equal(outcome.stepsUsed, 3);
    assert.equal(
      outcome.text,
      '我记得你喜欢喝茉莉花茶，也把你今天买了桂花乌龙记下来啦！',
    );

    // Verify QuotaLedger billed 3 separate reserves AND 3 settles!
    const snap = h.ledger.snapshot();
    assert.equal(snap.reserves.length, 3, `expected 3 reserves, got ${snap.reserves.length}`);
    assert.equal(snap.settles.size, 3, `expected 3 settles, got ${snap.settles.size}`);
    for (const r of snap.reserves) {
      assert.equal(r.entityId, entityId);
      assert.equal(r.taskType, 'user');
      assert.equal(snap.settles.get(r.requestId)?.resultCode, 'ok');
    }

    // Verify step 1 LLM saw recall_memory tool result, and step 2 saw both tool results.
    assert.equal(h.stub.requests.length, 3);
    assert.ok(
      !h.stub.requests[0].tools.some((t) => t.name === 'stay_silent'),
      'ui-user must hide stay_silent tool',
    );
    const step1ToolMsg = h.stub.requests[1].messages.find((m) => m.role === 'tool');
    assert.ok(step1ToolMsg && step1ToolMsg.content.includes('茉莉花茶'));
    const step2ToolMsgs = h.stub.requests[2].messages.filter((m) => m.role === 'tool');
    assert.equal(step2ToolMsgs.length, 2);
    assert.ok(step2ToolMsgs[1].content.includes('桂花乌龙'));

    // Verify SQLite memory.db persisted both turns AND the newly remembered fact!
    const recent = await memory.readRecent(10, { kinds: ['chat'] });
    assert.equal(recent.length, 2);
    assert.equal(recent[0].role, 'assistant');
    assert.equal(recent[0].content, outcome.text);
    assert.equal(recent[1].role, 'user');
    assert.ok(recent[1].content.includes('桂花乌龙'));

    const foundFacts = await memory.search({ query: '桂花乌龙', limit: 5 });
    assert.equal(foundFacts.length, 1);
    assert.equal(foundFacts[0].content, '用户今天还买了桂花乌龙');
    assert.equal(foundFacts[0].sourceEventId, outcome.eventId);
    assert.equal(foundFacts[0].trustKind, 'user_statement');

    // Verify KV-Cache prefix stability across all 3 steps even after step 1 wrote a new fact!
    const baseLen = h.stub.requests[0].messages.length;
    assert.deepEqual(
      h.stub.requests[1].messages.slice(0, baseLen),
      h.stub.requests[0].messages,
      'F4: step 1 must preserve exact KV-Cache baseMessages prefix from step 0',
    );
    assert.deepEqual(
      h.stub.requests[2].messages.slice(0, baseLen),
      h.stub.requests[0].messages,
      'F4: step 2 must preserve exact KV-Cache baseMessages prefix even after remember_fact',
    );

    // Verify exact hook lifecycle ordering across 3 steps (prompt/assemble fires ONCE at step 0).
    assert.deepEqual(hookOrder, [
      'agent/pre-turn',
      'prompt/assemble:0',
      'step/pre-llm:0',
      'step/post-llm:0',
      'step/pre-llm:1',
      'step/post-llm:1',
      'step/pre-llm:2',
      'step/post-llm:2',
      'turn/commit',
      'turn/post-commit',
    ]);
  } finally {
    await h.destroy();
  }
});

// ===========================================================================
// 2. maxStepsPerTurn Cap + UI Wrap-Up Call (speech-only auto wrap-up)
// ===========================================================================
console.log('\n=== 2. maxStepsPerTurn Cap + UI Wrap-Up (speech-only auto) ===');

await runCase('stops at maxStepsPerTurn=2 tool calls and issues 1 speech-only wrap-up call executing ui_say', async () => {
  const h = await createHarness();
  try {
    const { scope, memory } = await h.attachEntity('步数测试');
    let pingCount = 0;

    scope.ctx.tools.register(
      defineTool({
        name: 'ping_probe',
        description: 'Return step ping counter',
        mode: 'read',
        parameters: { type: 'object', properties: { n: { type: 'integer' } }, required: ['n'] },
        async execute(args) {
          pingCount += 1;
          return { ping: args.n, count: pingCount };
        },
      }),
    );

    h.stub.setScript([
      {
        text: '',
        toolCalls: [{ callId: 'p1', name: 'ping_probe', arguments: { n: 1 } }],
        stopReason: 'tool_use',
      },
      {
        text: '',
        toolCalls: [{ callId: 'p2', name: 'ping_probe', arguments: { n: 2 } }],
        stopReason: 'tool_use',
      },
      // 3rd call is the forced wrap-up exposing speech tools (`ui_say`) with toolChoice === 'auto'!
      uiSayStep('wrap-ui-1', '已经完成了两次探针查询，总结如下。'),
    ]);

    const outcome = await scope.enqueueTrigger({
      sourceKind: 'ui-user',
      content: '帮我查两次探针然后总结',
      maxStepsPerTurn: 2,
    });

    assert.equal(outcome.status, 'responded');
    assert.equal(outcome.text, '已经完成了两次探针查询，总结如下。');
    assert.equal(pingCount, 2, 'must execute exactly 2 tool steps before wrap-up');
    assert.equal(outcome.stepsUsed, 3, '2 tool steps + 1 wrap-up call = 3 billed steps');
    assert.equal(h.ledger.snapshot().reserves.length, 3);

    assert.equal(h.stub.requests.length, 3);
    assert.equal(h.stub.requests[0].toolChoice, 'auto');
    assert.equal(h.stub.requests[1].toolChoice, 'auto');
    assert.equal(h.stub.requests[2].toolChoice, 'auto', 'wrap-up call keeps toolChoice=auto for speech tools');
    const wrapToolNames = (h.stub.requests[2].tools ?? []).map((t) => t.name);
    assert.ok(wrapToolNames.includes('ui_say'), 'wrap-up call must expose ui_say');
    assert.ok(!wrapToolNames.includes('ping_probe'), 'wrap-up call must exclude non-speech tools');
    const wrapToolMsgs = h.stub.requests[2].messages.filter((m) => m.role === 'tool');
    assert.equal(wrapToolMsgs.length, 2, 'wrap-up call must include both tool results');

    const recent = await memory.readRecent(10, { kinds: ['chat'] });
    assert.equal(recent.length, 2);
    assert.equal(recent[0].content, '已经完成了两次探针查询，总结如下。');
  } finally {
    await h.destroy();
  }
});

// ===========================================================================
// 3. D6 External Silence vs Explicit Channel Speech Tool
// ===========================================================================
console.log('\n=== 3. D6 External Silence vs Channel Speech ===');

await runCase('observation plain monologue stays silent with 0 assistant turns; channel tool persists ONLY spoken text', async () => {
  const h = await createHarness();
  try {
    const { scope, memory } = await h.attachEntity('观察者');
    const channelDelivered = [];

    scope.ctx.tools.register(
      defineTool({
        name: 'mc_say',
        description: 'Speak in game chat',
        mode: 'write',
        loops: ['main'],
        parameters: {
          type: 'object',
          properties: { text: { type: 'string', minLength: 1 } },
          required: ['text'],
        },
        async execute(args, exec) {
          channelDelivered.push(args.text);
          exec.recordExternalSpeech({ channel: 'minecraft', text: args.text });
          return { sent: true };
        },
      }),
    );

    // Part A: Model outputs plain internal monologue WITHOUT calling mc_say -> legal silence!
    h.stub.setScript([
      {
        text: '（内心独白：先偷偷观察一下周围，不要出声。）',
        toolCalls: [],
        stopReason: 'end_turn',
      },
    ]);

    const silentOutcome = await scope.enqueueTrigger({
      sourceKind: 'observation',
      content: '看到远处有一只苦力怕走过。',
    });

    assert.equal(silentOutcome.status, 'silent');
    assert.equal(silentOutcome.text, null, 'plain monologue must never leak as outcome.text');
    assert.equal(silentOutcome.externalSpeeches.length, 0);
    assert.equal(channelDelivered.length, 0);
    assert.ok(
      h.stub.requests[0].tools.some((t) => t.name === 'stay_silent'),
      'observation turn (allowSilence=true) must expose stay_silent',
    );

    const turnsAfterSilent = await memory.readRecent(10, { kinds: ['chat'] });
    assert.equal(turnsAfterSilent.length, 0, 'legal silence must write ZERO assistant turns to memory.db');

    // Part B: Model outputs thinking text AND calls mc_say -> ONLY spoken text written as assistant turn!
    h.stub.setScript([
      {
        text: '内心思考：提醒同伴小心身后。',
        toolCalls: [
          { callId: 'say-1', name: 'mc_say', arguments: { text: '小心身后有苦力怕！' } },
        ],
        stopReason: 'tool_use',
      },
      {
        text: '内心总结：已经发完提醒了，不再说话。',
        toolCalls: [],
        stopReason: 'end_turn',
      },
    ]);

    const spokenOutcome = await scope.enqueueTrigger({
      sourceKind: 'observation',
      content: '苦力怕靠近了同伴。',
    });

    assert.equal(spokenOutcome.status, 'responded');
    assert.equal(spokenOutcome.text, null, 'external turn must never leak plain monologue in outcome.text');
    assert.equal(spokenOutcome.externalSpeeches.length, 1);
    assert.equal(spokenOutcome.externalSpeeches[0].channel, 'minecraft');
    assert.equal(spokenOutcome.externalSpeeches[0].text, '小心身后有苦力怕！');
    assert.deepEqual(channelDelivered, ['小心身后有苦力怕！']);

    const chatAfterSpeech = await memory.readRecent(10, { kinds: ['chat'] });
    assert.equal(chatAfterSpeech.length, 0, 'external/game speech must NEVER pollute desktop chat turns');
    const playTurnsAfterSpeech = await memory.readRecent(10, { kinds: ['play_event'] });
    assert.equal(playTurnsAfterSpeech.length, 1, 'must persist ONLY 1 play_event turn for genuinely spoken speech');
    assert.equal(playTurnsAfterSpeech[0].role, 'assistant');
    assert.equal(playTurnsAfterSpeech[0].turnKind, 'play_event');
    assert.equal(playTurnsAfterSpeech[0].content, '小心身后有苦力怕！');
  } finally {
    await h.destroy();
  }
});

// ===========================================================================
// 4. Multi-Loop Concurrency Within ONE Companion + Tool Isolation + Halt S4
// ===========================================================================
console.log('\n=== 4. Multi-Loop Concurrency + Tool Isolation + Global Halt S4 ===');

await runCase('foreground main and background reflection run concurrently with strict tool/turn isolation and S4 halt safety', async () => {
  // entityMaxConcurrent = 1 proves foreground/background decoupling works even with 1 foreground slot!
  const h = await createHarness({
    globalMaxConcurrent: 4,
    providerMaxConcurrent: 4,
    entityMaxConcurrent: 1,
  });

  try {
    const { scope, memory } = await h.attachEntity('双循环伙伴');

    // Register a main-only tool (default loops: ['main'])
    scope.ctx.tools.register(
      defineTool({
        name: 'fake_mc_tool',
        description: 'Main-only game action',
        mode: 'write',
        parameters: { type: 'object', properties: {} },
        async execute() {
          return { ok: true };
        },
      }),
    );

    // Register a reflection-only tool
    scope.ctx.tools.register(
      defineTool({
        name: 'reflect_note',
        description: 'Reflection-only internal tool',
        mode: 'write',
        loops: ['reflection'],
        parameters: {
          type: 'object',
          properties: { insight: { type: 'string', minLength: 1 } },
          required: ['insight'],
        },
        async execute(args) {
          return { noted: args.insight };
        },
      }),
    );

    const reflectionLoop = scope.loops.register({
      loopId: 'reflection',
      loopKind: 'reflection',
      commitMode: 'side-effect-only',
      lane: 'background',
      defaultTaskType: 'idle',
      maxStepsPerTurn: 3,
      includePersona: false,
      includeRecentChat: false,
    });

    // Verify foreground idle is STILL blocked by TASK_DISABLED (S2/S3/S7 compatibility)!
    const fgIdle = await scope.enqueueTrigger({
      sourceKind: 'schedule',
      content: 'foreground idle should be disabled',
    });
    assert.equal(fgIdle.status, 'failed');
    assert.equal(fgIdle.errorCode, 'TASK_DISABLED');

    // --- Part A: Background loop running does NOT block foreground ui-user chat ---
    const bgBarrier = h.stub.armBarrier();
    h.stub.setScript([
      // 1st to pop script.shift(): foreground ui-user (completes while reflection is blocked on bgBarrier!)
      uiSayStep('fg-ui-1', '前台聊天立刻回复，完全没被后台反思挡住！'),
      // 2nd to pop script.shift(): reflection step 0 (unblocked after bgBarrier.release())
      {
        text: '',
        toolCalls: [
          {
            callId: 'bg-fact-1',
            name: 'remember_fact',
            arguments: { content: '后台反思：用户偏好简洁回答' },
          },
        ],
        stopReason: 'tool_use',
      },
      // 3rd to pop script.shift(): reflection step 1
      {
        text: '反思完毕，无需聊天输出。',
        toolCalls: [],
        stopReason: 'end_turn',
      },
    ]);

    const bgPromise = reflectionLoop.enqueueTrigger({
      sourceKind: 'schedule',
      content: '整理今日交互要点',
    });

    await waitUntil(() => h.stub.inFlightCount === 1, 5000, 'reflection in-flight');
    const bgReq = h.stub.requests[0];
    const bgToolNames = (bgReq.tools ?? []).map((t) => t.name);
    assert.ok(bgToolNames.includes('reflect_note'), 'reflection must see reflect_note');
    assert.ok(bgToolNames.includes('remember_fact'), 'reflection must see loops:all remember_fact');
    assert.ok(!bgToolNames.includes('fake_mc_tool'), 'main tool must NOT leak into reflection');
    assert.ok(!bgToolNames.includes('stay_silent'), 'main stay_silent must NOT leak into reflection');

    // Now start foreground ui-user chat WHILE reflection is still blocked in StubGateway!
    const fgOutcome = await scope.enqueueTrigger({
      sourceKind: 'ui-user',
      content: '现在能马上回复我吗？',
    });

    assert.equal(fgOutcome.status, 'responded');
    assert.equal(fgOutcome.text, '前台聊天立刻回复，完全没被后台反思挡住！');
    assert.equal(
      h.stub.inFlightCount,
      1,
      'foreground completed while reflection was STILL blocked on barrier',
    );

    const fgReq = h.stub.requests[1];
    const fgToolNames = (fgReq.tools ?? []).map((t) => t.name);
    assert.ok(fgToolNames.includes('fake_mc_tool'), 'main must see fake_mc_tool');
    assert.ok(!fgToolNames.includes('reflect_note'), 'reflection tool must NOT leak into main');

    // Release reflection barrier and let reflection finish writing its fact.
    bgBarrier.release();
    const bgOutcome = await bgPromise;

    assert.equal(bgOutcome.status, 'responded');
    assert.equal(bgOutcome.text, null, 'side-effect-only loop must return text=null');
    assert.equal(bgOutcome.stepsUsed, 2);

    // Verify background loop wrote its fact to SQLite AND wrote ZERO rows to desktop turns table!
    const turnsAfterPartA = await memory.readRecent(20, { kinds: ['chat'] });
    assert.equal(turnsAfterPartA.length, 2, 'only foreground ui-user (user + assistant) in turns table');
    assert.equal(turnsAfterPartA[0].content, '前台聊天立刻回复，完全没被后台反思挡住！');
    const bgFacts = await memory.search({ query: '偏好简洁回答', limit: 5 });
    assert.equal(bgFacts.length, 1, 'background reflection must persist fact via remember_fact');

    // --- Part B: Global Gate halt + WorkStamp bump mid-turn aborts BOTH loops with ZERO late commits (S4) ---
    const barrierMain = h.stub.armBarrier();
    h.stub.setScript([
      uiSayStep('late-fg-1', '迟到的前台回复（绝不能落盘）'),
      {
        text: '',
        toolCalls: [
          {
            callId: 'late-bg-fact',
            name: 'remember_fact',
            arguments: { content: '迟到的后台事实（绝不能落盘）' },
          },
        ],
        stopReason: 'tool_use',
      },
    ]);

    const mainHaltPromise = scope.enqueueTrigger({
      sourceKind: 'ui-user',
      content: '急停前的前台消息',
    });
    await waitUntil(() => h.stub.inFlightCount === 1, 5000, 'main in-flight before halt');

    const barrierBg = h.stub.armBarrier();
    const bgHaltPromise = reflectionLoop.enqueueTrigger({
      sourceKind: 'schedule',
      content: '急停前的后台反思',
    });
    await waitUntil(() => h.stub.inFlightCount === 2, 5000, 'both main and reflection in-flight');

    const inspectBeforeHalt = await memory.inspect();

    // Global Gate halt + WorkStamp bump mid-turn!
    h.gate.setPhase('halting');
    h.bumpWorkStamp();
    h.gate.setPhase('halted');

    // Release both late LLM responses (simulating S4 late results after halt!).
    barrierMain.release();
    barrierBg.release();

    const [mainHaltOutcome, bgHaltOutcome] = await Promise.all([
      mainHaltPromise,
      bgHaltPromise,
    ]);

    assert.equal(mainHaltOutcome.status, 'halted', 'main turn must abort with status=halted');
    assert.equal(bgHaltOutcome.status, 'halted', 'reflection turn must abort with status=halted');

    const inspectAfterHalt = await memory.inspect();
    assert.equal(
      inspectAfterHalt.counts.turns,
      inspectBeforeHalt.counts.turns,
      'S4: ZERO late turns committed after halt',
    );
    assert.equal(
      inspectAfterHalt.counts.facts,
      inspectBeforeHalt.counts.facts,
      'S4: ZERO late facts committed after halt',
    );
  } finally {
    await h.destroy();
  }
});

// ===========================================================================
// 5. Peer Anti-Loop V2 End-to-End Through EntityLoop
// ===========================================================================
console.log('\n=== 5. Peer Anti-Loop V2 End-to-End Through EntityLoop ===');

await runCase('A -> B (peer/initial) -> A (peer/terminal-reply) skips at agent/pre-turn with 0 QuotaLedger reserves', async () => {
  const h = await createHarness({
    globalMaxConcurrent: 4,
    providerMaxConcurrent: 4,
    entityMaxConcurrent: 1,
  });

  try {
    const entityA = await h.attachEntity('甲');
    const entityB = await h.attachEntity('乙');

    // Part A: Direct peer terminal-reply skips at agent/pre-turn with 0 QuotaLedger reserves!
    const reservesBeforeDirect = h.ledger.snapshot().reserves.length;
    const directTerminal = await entityB.scope.enqueueTrigger({
      sourceKind: 'peer',
      sourceActorId: entityA.entityId,
      content: '终结消息，不应触发模型',
      meta: { phase: 'terminal-reply' },
    });

    assert.equal(directTerminal.status, 'skipped');
    assert.equal(directTerminal.stepsUsed, 0);
    assert.equal(directTerminal.text, null);
    assert.equal(
      h.ledger.snapshot().reserves.length,
      reservesBeforeDirect,
      'terminal-reply must consume ZERO QuotaLedger reserves',
    );
    assert.equal(h.stub.invokeCount, 0);

    const bInspectAfterDirect = await entityB.memory.inspect();
    assert.equal(bInspectAfterDirect.counts.events, 1, 'terminal-reply event must still be recorded');
    assert.equal(bInspectAfterDirect.counts.turns, 0, 'terminal-reply must not write assistant turns');

    // Part B: Full A -> B -> A ping-pong chain through real message_peer tool!
    h.stub.setScript([
      // 1. A (ui-user step 0) sends peer/initial to B
      {
        text: '',
        toolCalls: [
          {
            callId: 'a-peer-1',
            name: 'message_peer',
            arguments: { targetEntityId: entityB.entityId, text: '你好乙，一起玩吗？' },
          },
        ],
        stopReason: 'tool_use',
      },
      // 2. B (peer/initial step 0) replies to A -> plugin auto-downgrades to terminal-reply!
      //    A receives terminal-reply -> skips at agent/pre-turn with 0 LLM calls!
      {
        text: '',
        toolCalls: [
          {
            callId: 'b-peer-1',
            name: 'message_peer',
            arguments: { targetEntityId: entityA.entityId, text: '好呀甲，这就来！' },
          },
        ],
        stopReason: 'tool_use',
      },
      // 3. B (peer/initial step 1) finishes turn
      {
        text: '已经回复甲了。',
        toolCalls: [],
        stopReason: 'end_turn',
      },
      // 4. A (ui-user step 1) finishes reply to user via ui_say
      uiSayStep('a-ui-done', '我帮您联系了乙，乙说马上就来！'),
    ]);

    const chainOutcome = await entityA.scope.enqueueTrigger({
      sourceKind: 'ui-user',
      content: '去问问乙要不要一起玩',
    });

    assert.equal(chainOutcome.status, 'responded');
    assert.equal(chainOutcome.text, '我帮您联系了乙，乙说马上就来！');
    assert.equal(chainOutcome.stepsUsed, 2);

    // Exactly 4 LLM calls total (A step0, B step0, B step1, A step1) — ZERO 5th call for A's terminal-reply!
    assert.equal(h.stub.invokeCount, 4);
    assert.equal(h.ledger.snapshot().reserves.length, 4);
    const taskTypes = h.ledger.snapshot().reserves.map((r) => r.taskType);
    assert.deepEqual(taskTypes, ['user', 'peer', 'peer', 'user']);

    // Verify B's tool result observed targetStatus === 'skipped' and phase === 'terminal-reply'
    const bStep1ToolMsg = h.stub.requests[2].messages.find((m) => m.role === 'tool');
    assert.ok(bStep1ToolMsg);
    const bToolPayload = JSON.parse(bStep1ToolMsg.content);
    assert.equal(bToolPayload.phase, 'terminal-reply');
    assert.equal(bToolPayload.targetStatus, 'skipped');

    // Verify B isolated its spoken peer reply in play_event and kept desktop chat clean (D6)
    const bChatTurns = await entityB.memory.readRecent(10, { kinds: ['chat'] });
    assert.equal(bChatTurns.length, 0);
    const bPlayTurns = await entityB.memory.readRecent(10, { kinds: ['play_event'] });
    assert.equal(bPlayTurns.length, 1);
    assert.equal(bPlayTurns[0].content, '好呀甲，这就来！');
  } finally {
    await h.destroy();
  }
});

// ===========================================================================
// 6. Scheduler Lane Decoupling, Priority Yield, Same-Loop Serial & Post-Commit Fence
// ===========================================================================
console.log('\n=== 6. Scheduler Lane Decoupling, Priority Yield, Same-Loop Serial & Post-Commit Fence ===');

await runCase('background yields to foreground waiters, foreground wake ignores background holds, same-loop serializes, post-commit runs outside fence', async () => {
  const h = await createHarness({
    globalMaxConcurrent: 4,
    providerMaxConcurrent: 4,
    entityMaxConcurrent: 1,
  });

  try {
    const { entityId, scope } = await h.attachEntity('调度验证');
    const entityPolicy = h.policy.entityDefaults;
    const stamp = {
      bootId: h.host.kernel.bootId,
      entityId,
      runEpoch: 1,
      controlEpoch: 1,
      configVersion: 1,
      personaFingerprint: scope.persona.fingerprint,
      session: null,
    };

    const makeSubmitReq = (overrides = {}) => ({
      entityId,
      taskType: 'user',
      providerId: 'stub',
      modelId: 'stub-v1',
      rootId: null,
      stamp,
      entityPolicy,
      contextWindowTokens: 4096,
      maxInputTokens: 4096,
      maxOutputTokens: 64,
      timeoutMs: 10_000,
      assemble: async () => ({
        messages: [{ role: 'user', content: 'probe' }],
        estimatedInputTokens: 16,
        meter: 'approx-token-v1',
      }),
      validateStamp: () => undefined,
      ...overrides,
    });

    // 6a. idle without background+allowBackgroundIdle still throws TASK_DISABLED
    assert.throws(
      () => h.scheduler.submit(makeSubmitReq({ taskType: 'idle' })),
      (err) => err?.code === 'TASK_DISABLED',
    );
    assert.throws(
      () => h.scheduler.submit(makeSubmitReq({ taskType: 'idle', lane: 'background' })),
      (err) => err?.code === 'TASK_DISABLED',
    );

    // 6b. Background hold does NOT prevent #releaseHold from waking queued foreground user waiter,
    //     and background submission yields when foreground waiter exists!
    const bgBarrier = h.stub.armBarrier();
    h.stub.setScript([
      { text: 'fg-1', toolCalls: [], stopReason: 'end_turn' },
      { text: 'fg-2', toolCalls: [], stopReason: 'end_turn' },
      { text: 'bg-done', toolCalls: [], stopReason: 'end_turn' },
    ]);

    const bgSub = h.scheduler.submit(
      makeSubmitReq({ taskType: 'idle', lane: 'background', allowBackgroundIdle: true }),
    );
    assert.equal(bgSub.state, 'started');
    await waitUntil(() => h.stub.inFlightCount === 1, 5000, 'bg in-flight');

    // Second background hold for same entity rejected (max 1 background per entity)
    assert.throws(
      () =>
        h.scheduler.submit(
          makeSubmitReq({ taskType: 'idle', lane: 'background', allowBackgroundIdle: true }),
        ),
      (err) => err?.code === 'QUOTA_EXHAUSTED' && err?.data?.scope === 'concurrency',
    );

    // Start foreground #1 (held on fgBarrier) while background is STILL holding its slot
    const fgBarrier = h.stub.armBarrier();
    const fg1 = h.scheduler.submit(makeSubmitReq({ taskType: 'user', lane: 'foreground' }));
    assert.equal(fg1.state, 'started');
    await waitUntil(() => h.stub.inFlightCount === 2, 5000, 'bg + fg1 both in-flight');

    // Queue foreground #2 (entity foreground maxConcurrent=1 -> queued in #waitingUser)
    const fg2 = h.scheduler.submit(makeSubmitReq({ taskType: 'user', lane: 'foreground' }));
    assert.equal(fg2.state, 'queued');

    // While fg2 is waiting in #waitingUser, another entity's background task MUST yield (priority-yield)!
    const otherEntity = await h.attachEntity('另一伙伴');
    assert.throws(
      () =>
        h.scheduler.submit(
          makeSubmitReq({
            entityId: otherEntity.entityId,
            taskType: 'idle',
            lane: 'background',
            allowBackgroundIdle: true,
          }),
        ),
      (err) => err?.code === 'QUOTA_EXHAUSTED' && err?.data?.scope === 'priority-yield',
    );

    // Release fg1 while bg is STILL blocked -> #releaseHold must wake fg2 immediately!
    fgBarrier.release();
    const [fg1Res, fg2Res] = await Promise.all([fg1.done, fg2.done]);
    assert.equal(fg1Res.rawText, 'fg-1');
    assert.equal(fg2Res.rawText, 'fg-2');
    assert.equal(h.stub.inFlightCount, 1, 'bg is still in-flight while fg1 & fg2 both finished');

    bgBarrier.release();
    const bgRes = await bgSub.done;
    assert.equal(bgRes.rawText, 'bg-done');

    // 6c. Same-loop serial queue + turn/post-commit runs AFTER ResultCommitFence exits with error containment
    const order = [];
    let fenceInFlightDuringPostCommit = -1;
    scope.ctx.on('agent/pre-turn', (s) => {
      order.push(`start:${s.trigger.content}`);
      return s;
    });
    scope.ctx.on('turn/post-commit', (rec) => {
      fenceInFlightDuringPostCommit = h.commitFence.inFlight;
      order.push(`end:${rec.trigger.content}`);
      if (rec.trigger.content === 'turn-1') {
        throw new Error('non-fatal post-commit telemetry failure');
      }
    });

    const t1Barrier = h.stub.armBarrier();
    h.stub.setScript([
      uiSayStep('seq-1', 'reply-1'),
      uiSayStep('seq-2', 'reply-2'),
    ]);

    const p1 = scope.enqueueTrigger({ sourceKind: 'observation', content: 'turn-1', allowSilence: true });
    const p2 = scope.enqueueTrigger({ sourceKind: 'observation', content: 'turn-2', allowSilence: true });

    await waitUntil(() => h.stub.inFlightCount === 1, 5000, 'turn-1 in-flight');
    // Give microtasks a chance: turn-2 must NOT start while turn-1 is running on same (entityId, main) loop!
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(order, ['start:turn-1'], 'turn-2 must wait for turn-1 on same loop');

    t1Barrier.release();
    const [o1, o2] = await Promise.all([p1, p2]);
    assert.equal(o1.status, 'responded');
    assert.equal(o1.text, 'reply-1');
    assert.equal(o2.status, 'responded');
    assert.equal(o2.text, 'reply-2');
    assert.equal(fenceInFlightDuringPostCommit, 0, 'turn/post-commit must run outside ResultCommitFence');
    assert.deepEqual(order, ['start:turn-1', 'end:turn-1', 'start:turn-2', 'end:turn-2']);
  } finally {
    await h.destroy();
  }
});

await runCase('backgroundMaxConcurrent allows parallel background tasks per entity and validates policy overrides', async () => {
  const validMerged = mergePolicyOverrides(DEFAULT_POLICY, {
    entityDefaults: { backgroundMaxConcurrent: 3 },
  });
  assert.equal(validMerged.entityDefaults.backgroundMaxConcurrent, 3);
  const revalidated = validatePolicy(JSON.parse(JSON.stringify(validMerged)));
  assert.equal(revalidated.entityDefaults.backgroundMaxConcurrent, 3);
  assert.throws(
    () => mergePolicyOverrides(DEFAULT_POLICY, { entityDefaults: { backgroundMaxConcurrent: 0 } }),
    (err) => err?.code === 'STATE_CORRUPT' || err?.code === 'INVALID_PARAMS',
  );

  const h = await createHarness({
    globalMaxConcurrent: 5,
    providerMaxConcurrent: 5,
    entityMaxConcurrent: 1,
  });
  try {
    const { entityId, scope } = await h.attachEntity('并行起草验证');
    const stamp = {
      bootId: h.host.kernel.bootId,
      entityId,
      runEpoch: 1,
      controlEpoch: 1,
      configVersion: 1,
      personaFingerprint: scope.persona.fingerprint,
      session: null,
    };
    const parallelPolicy = { ...h.policy.entityDefaults, backgroundMaxConcurrent: 3 };
    h.stub.setScript([
      { text: 'bg-p1', toolCalls: [], stopReason: 'end_turn' },
      { text: 'bg-p2', toolCalls: [], stopReason: 'end_turn' },
      { text: 'bg-p3', toolCalls: [], stopReason: 'end_turn' },
    ]);

    const makeBgReq = () => ({
      entityId,
      taskType: 'idle',
      lane: 'background',
      allowBackgroundIdle: true,
      providerId: 'stub',
      modelId: 'stub-v1',
      rootId: null,
      stamp,
      entityPolicy: parallelPolicy,
      contextWindowTokens: 4096,
      maxInputTokens: 4096,
      maxOutputTokens: 64,
      timeoutMs: 10_000,
      assemble: async () => ({
        messages: [{ role: 'user', content: 'parallel-probe' }],
        estimatedInputTokens: 16,
        meter: 'approx-token-v1',
      }),
      validateStamp: () => undefined,
    });

    const b1 = h.stub.armBarrier();
    const s1 = h.scheduler.submit(makeBgReq());
    assert.equal(s1.state, 'started');
    await waitUntil(() => h.stub.inFlightCount === 1, 5000, 'bg-1 in-flight');

    const b2 = h.stub.armBarrier();
    const s2 = h.scheduler.submit(makeBgReq());
    assert.equal(s2.state, 'started');
    await waitUntil(() => h.stub.inFlightCount === 2, 5000, 'bg-2 in-flight');

    const b3 = h.stub.armBarrier();
    const s3 = h.scheduler.submit(makeBgReq());
    assert.equal(s3.state, 'started');
    await waitUntil(() => h.stub.inFlightCount === 3, 5000, '3 parallel bg in-flight');

    assert.throws(
      () => h.scheduler.submit(makeBgReq()),
      (err) => err?.code === 'QUOTA_EXHAUSTED' && err?.data?.scope === 'concurrency',
    );

    b1.release();
    b2.release();
    b3.release();
    const [r1, r2, r3] = await Promise.all([s1.done, s2.done, s3.done]);
    assert.deepEqual([r1.rawText, r2.rawText, r3.rawText].sort(), ['bg-p1', 'bg-p2', 'bg-p3']);
  } finally {
    await h.destroy();
  }
});

// ===========================================================================
// 7. F2: Turn-Level Mutual Exclusion on (entityId, main) During Async Tools
// ===========================================================================
console.log('\n=== 7. F2 Turn-Level Mutual Exclusion with returnOnQueued ===');

await runCase('F2: returnOnQueued=true queues multiple mid-turn messages cleanly and injects at Step 1 without concurrent turns', async () => {
  const h = await createHarness({
    globalMaxConcurrent: 4,
    providerMaxConcurrent: 4,
    entityMaxConcurrent: 1,
  });
  try {
    const { scope, memory } = await h.attachEntity('互斥伙伴');

    let toolStarted = false;
    let releaseTool = null;
    const toolGate = new Promise((resolve) => {
      releaseTool = resolve;
    });

    scope.ctx.tools.register(
      defineTool({
        name: 'slow_async_tool',
        description: 'Waits on external test gate',
        mode: 'write',
        parameters: { type: 'object', properties: {} },
        async execute() {
          toolStarted = true;
          await toolGate;
          return { done: true };
        },
      }),
    );

    const turnTrace = [];
    scope.ctx.on('agent/pre-turn', (s) => {
      turnTrace.push(`pre:${s.trigger.content}`);
      return s;
    });
    scope.ctx.on('turn/post-commit', (rec) => {
      const absorbed = (rec.absorbedTriggers ?? []).map((t) => t.content).join(',');
      turnTrace.push(
        absorbed !== '' ? `post:${rec.trigger.content}(+${absorbed})` : `post:${rec.trigger.content}`,
      );
    });

    h.stub.setScript([
      // Turn 1 Step 0 -> calls slow_async_tool (scheduler releases its step-0 hold once LLM returns!)
      {
        text: '',
        toolCalls: [{ callId: 'slow-1', name: 'slow_async_tool', arguments: {} }],
        stopReason: 'tool_use',
      },
      // Turn 1 Step 1 -> receives turn-2 and turn-3 via [incoming_messages] and replies via ui_say
      uiSayStep('f2-t1', '回合一已合并回复二与三'),
      // External 2 (test.world.inject) Step 0 -> runs ONLY after Turn 1 finishes (External 1 was superseded)
      { text: '外部事件二处理完毕', toolCalls: [], stopReason: 'end_turn' },
    ]);

    const mainSpec = scope.loops.main.spec ?? {
      loopId: 'main',
      loopKind: 'main',
      commitMode: 'chat-turn',
      lane: 'foreground',
      defaultTaskType: 'user',
      includePersona: true,
      includeRecentChat: true,
    };

    const t1Promise = h.runner.executeTurnDetailed(
      scope,
      mainSpec,
      scope.loops.main.ctx,
      { sourceKind: 'ui-user', content: 'turn-1' },
      { returnOnQueued: true },
    );

    await waitUntil(() => toolStarted, 5000, 'slow_async_tool started');
    // At this moment, GlobalScheduler has ZERO active holds (Step 0 LLM already returned)!
    assert.equal(h.scheduler.slots.global, 0, 'step 0 hold released while tool executes');

    // Submit Turn 2 and Turn 3 (user, returnOnQueued=true) WHILE Turn 1 is inside slow_async_tool
    const t2Queued = await h.runner.executeTurnDetailed(
      scope,
      mainSpec,
      scope.loops.main.ctx,
      { sourceKind: 'ui-user', content: 'turn-2', createdAtMs: Date.now() + 1 },
      { returnOnQueued: true },
    );
    assert.equal(t2Queued.state, 'queued');
    assert.equal(h.scheduler.slots.waitingUser, 1);

    // 3rd user message enters bounded mid-turn inbox cleanly (NOT rejected by single-slot WAIT_SLOT_OCCUPIED)
    const t3Queued = await h.runner.executeTurnDetailed(
      scope,
      mainSpec,
      scope.loops.main.ctx,
      { sourceKind: 'ui-user', content: 'turn-3', createdAtMs: Date.now() + 2 },
      { returnOnQueued: true },
    );
    assert.equal(t3Queued.state, 'queued');
    assert.notEqual(t3Queued.requestId, t2Queued.requestId);
    assert.equal(h.scheduler.slots.waitingUser, 1, 'representative waitingUser remains 1');
    assert.equal(h.scheduler.rejectionCounts['WAIT_SLOT_OCCUPIED'] ?? 0, 0);

    // Submit 2 test.world.inject external triggers -> 1st superseded by 2nd cleanly via #latestExternal
    const ext1 = await h.runner.executeTurnDetailed(
      scope,
      mainSpec,
      scope.loops.main.ctx,
      { sourceKind: 'external', content: 'ext-1', allowSilence: true, meta: { via: 'test.world.inject' } },
      { returnOnQueued: true },
    );
    assert.equal(ext1.state, 'queued');
    const ext2 = await h.runner.executeTurnDetailed(
      scope,
      mainSpec,
      scope.loops.main.ctx,
      { sourceKind: 'external', content: 'ext-2', allowSilence: true, meta: { via: 'test.world.inject' } },
      { returnOnQueued: true },
    );
    assert.equal(ext2.state, 'queued');
    assert.equal(h.scheduler.slots.latestExternal, 1);
    assert.equal(h.scheduler.rejectionCounts['SUPERSEDED'], 1);

    // Give microtasks/timers time: Turn 2/3 MUST NOT enter agent/pre-turn while Turn 1 holds the turn mutex!
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(turnTrace, ['pre:turn-1'], 'Turn 2/3 must NOT run concurrently with Turn 1');

    // Release slow_async_tool and wait until Turn 1 absorbs turn-2 & turn-3 and ext-2 drains completely
    releaseTool();
    const t1Detail = await t1Promise;
    assert.equal(t1Detail.outcome.status, 'responded');
    assert.equal(t1Detail.outcome.text, '回合一已合并回复二与三');

    await waitUntil(() => h.runner.activeWorkCount === 0, 5000, 'all queued turns drained');
    assert.equal(h.scheduler.slots.waitingUser, 0);

    assert.deepEqual(turnTrace, [
      'pre:turn-1',
      'post:turn-1(+turn-2,turn-3)',
      'pre:ext-2',
      'post:ext-2',
    ]);
    const turns = await memory.readRecent(10, { kinds: ['chat'] });
    assert.equal(turns.length, 4, 'turn-1, turn-2, turn-3 users + 1 assistant committed cleanly');
  } finally {
    await h.destroy();
  }
});

// ===========================================================================
// 8. F3 + F4: toolChoice=none Execution Enforcement, Prefix Immutability & Budget Fit
// ===========================================================================
console.log('\n=== 8. F3/F4 Prefix Stability, Delta Tail & Step Message Token Budget ===');

await runCase('F4: dynamic context changes append delta tail without mutating prefix, and oversized tool results obey budgetTokens', async () => {
  const h = await createHarness();
  try {
    const { scope } = await h.attachEntity('缓存与预算伙伴');

    let worldTick = 1;
    scope.ctx.prompts.context({
      name: 'live-world',
      order: 10,
      loops: ['main'],
      render() {
        return `world-tick=${worldTick}`;
      },
    });

    let hugeToolCalls = 0;
    scope.ctx.tools.register(
      defineTool({
        name: 'huge_probe',
        description: 'Returns a large payload',
        mode: 'read',
        parameters: { type: 'object', properties: {} },
        async execute() {
          hugeToolCalls += 1;
          worldTick += 1;
          return { blob: 'X'.repeat(12000) };
        },
      }),
    );

    let tightBudget = 0;
    scope.ctx.on('prompt/assemble', (state) => {
      // Reserve enough room for base prompt + ~700 bytes of step messages
      state.budgetTokens = 2800;
      tightBudget = state.budgetTokens;
      return state;
    });

    h.stub.setScript([
      {
        text: '',
        toolCalls: [{ callId: 'huge-1', name: 'huge_probe', arguments: {} }],
        stopReason: 'tool_use',
      },
      uiSayStep('f4-ui-1', '已总结精简结果。'),
    ]);

    const outcome = await scope.enqueueTrigger({
      sourceKind: 'ui-user',
      content: '查一次大结果',
    });

    assert.equal(outcome.status, 'responded');
    assert.equal(hugeToolCalls, 1);
    assert.equal(h.stub.requests.length, 2);

    // 1. KV-Cache prefix byte-for-byte identical between step 0 and step 1
    const step0Msgs = h.stub.requests[0].messages;
    const step1Msgs = h.stub.requests[1].messages;
    assert.deepEqual(
      step1Msgs.slice(0, step0Msgs.length),
      step0Msgs,
      'step 1 must keep step 0 baseMessages prefix completely immutable',
    );

    // 2. Changed dynamic context appended as tail delta (never mutating baseMessages)
    assert.ok(
      step1Msgs.slice(step0Msgs.length).some(
        (m) => m.role === 'user' && m.content.includes('[dynamic_context_delta]') && m.content.includes('world-tick=2'),
      ),
      'dynamic context change should appear as tail delta message',
    );

    // 3. Oversized tool result was truncated and total step 1 input stayed within budgetTokens
    const step1ToolMsg = step1Msgs.find((m) => m.role === 'tool');
    assert.ok(step1ToolMsg && step1ToolMsg.content.includes('...[truncated]'));
    const totalStep1Units = step1Msgs.reduce(
      (sum, m) =>
        sum +
        estimateApproxTokens(m.content) +
        (m.role === 'assistant' && m.toolCalls
          ? estimateApproxTokens(JSON.stringify(m.toolCalls))
          : 0),
      0,
    );
    assert.ok(
      totalStep1Units <= tightBudget,
      `step 1 messages (${totalStep1Units}) must stay within budgetTokens (${tightBudget})`,
    );
  } finally {
    await h.destroy();
  }
});

// ===========================================================================
// 9. F5: Tool memory.append Inside ResultCommitFence + Abort Started LLM Request
// ===========================================================================
console.log('\n=== 9. F5 Tool Memory CommitFence Guard & Started Request Abort ===');

await runCase('F5: tool memory.append runs inside ResultCommitFence and started LLM step cancels immediately on halt', async () => {
  const h = await createHarness();
  try {
    const { scope, memory } = await h.attachEntity('栅栏伙伴');

    let observedFenceInFlight = 0;
    const origAppend = memory.append.bind(memory);
    memory.append = async (entry) => {
      if (entry.kind === 'fact') {
        observedFenceInFlight = h.commitFence.inFlight;
      }
      return origAppend(entry);
    };

    h.stub.setScript([
      {
        text: '',
        toolCalls: [
          { callId: 'f5-fact', name: 'remember_fact', arguments: { content: '栅栏内写入的事实' } },
        ],
        stopReason: 'tool_use',
      },
      uiSayStep('f5-ui-1', '已记下！'),
    ]);

    const res = await scope.enqueueTrigger({
      sourceKind: 'ui-user',
      content: '帮我记住这件事',
    });
    assert.equal(res.status, 'responded');
    assert.ok(
      observedFenceInFlight >= 1,
      `tool memory.append(fact) must execute inside ResultCommitFence (inFlight=${observedFenceInFlight})`,
    );

    // Part B: Started (non-queued) LLM request cancels immediately when Gate transitions to halting
    const barrier = h.stub.armBarrier();
    h.stub.setScript([uiSayStep('f5-halt-1', '不应到达')]);
    const startedPromise = scope.enqueueTrigger({
      sourceKind: 'ui-user',
      content: '进行中被急停',
    });
    await waitUntil(() => h.stub.inFlightCount === 1, 5000, 'started request in-flight');

    const cancelCountBefore = h.scheduler.cancelCount;
    h.gate.setPhase('halting');

    const haltedOutcome = await Promise.race([
      startedPromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('STARTED_ABORT_HUNG')), 2000)),
    ]);
    assert.equal(haltedOutcome.status, 'halted');
    assert.ok(
      h.scheduler.cancelCount > cancelCountBefore,
      'aborting turnSignal on a started LLM step must invoke scheduler.cancel()',
    );
    barrier.release();
  } finally {
    await h.destroy();
  }
});

// ===========================================================================
// 10. R2-F3: Multi-Step Turn Continuations Decoupled from #waitingUser / #latestExternal
// ===========================================================================
console.log('\n=== 10. R2-F3 Turn Continuation Priority Queue Decoupled from Wait Slots ===');

await runCase('R2-F3: maxConcurrent=1 multi-step Turn 1 + queued Turn 2 on Entity A + Entity B saturating concurrency never fails Step 1 with WAIT_SLOT_OCCUPIED or loses Turn 2', async () => {
  const h = await createHarness({
    globalMaxConcurrent: 1,
    providerMaxConcurrent: 1,
    entityMaxConcurrent: 1,
  });
  try {
    const entA = await h.attachEntity('续步伙伴A');
    const entB = await h.attachEntity('占用伙伴B');

    let toolStarted = false;
    let releaseTool = null;
    const toolGate = new Promise((resolve) => {
      releaseTool = resolve;
    });

    entA.scope.ctx.tools.register(
      defineTool({
        name: 'wait_cont_tool',
        description: 'Pauses Turn 1 between step 0 and step 1',
        mode: 'read',
        parameters: { type: 'object', properties: {} },
        async execute() {
          toolStarted = true;
          await toolGate;
          return { ok: true, value: 42 };
        },
      }),
    );

    const trace = [];
    entA.scope.ctx.on('turn/post-commit', (rec) => {
      const absorbed = (rec.absorbedTriggers ?? []).map((t) => t.content).join(',');
      const label = absorbed !== '' ? `${rec.trigger.content}+${absorbed}` : rec.trigger.content;
      trace.push(`A:${label}=>${rec.outcome.text ?? rec.outcome.status}`);
    });
    entB.scope.ctx.on('turn/post-commit', (rec) => {
      trace.push(`B:${rec.trigger.content}=>${rec.outcome.text ?? rec.outcome.status}`);
    });

    h.stub.setScript([
      // 1. Entity A Turn 1 Step 0 -> calls wait_cont_tool
      {
        text: '',
        toolCalls: [{ callId: 'cont-tool-1', name: 'wait_cont_tool', arguments: {} }],
        stopReason: 'tool_use',
      },
      // 2. Entity B Turn 1 -> grabs the single global slot while Entity A is in tool!
      uiSayStep('b-ui-1', 'B已完成'),
      // 3. Entity A Turn 1 Step 1 (continuationOfTurn=true) -> wakes from #pendingContinuations and absorbs A-turn-2
      uiSayStep('a1-ui-done', 'A回合一并回复二(42)'),
      // 4. Entity A Turn 1 Step 2 (re-opened by Point B for A-turn-3 queued while Step 1 waited in #pendingContinuations)
      uiSayStep('a3-ui-done', 'A回复三'),
      // 5. Entity A External Turn (was queued in #latestExternal) -> NOT superseded by Turn 1 Step 1/2!
      { text: 'A外部事件未被顶掉', toolCalls: [], stopReason: 'end_turn' },
    ]);

    const mainSpecA = entA.scope.loops.main.spec;
    const mainSpecB = entB.scope.loops.main.spec;

    const aTurn1Promise = h.runner.executeTurnDetailed(
      entA.scope,
      mainSpecA,
      entA.scope.loops.main.ctx,
      { sourceKind: 'ui-user', content: 'A-turn-1' },
      { returnOnQueued: true },
    );

    await waitUntil(() => toolStarted, 5000, 'Entity A tool started');
    assert.equal(h.scheduler.slots.global, 0, 'Step 0 hold released during tool execution');

    // Queue BOTH Turn 2 (user in mid-turn inbox) AND External trigger (test.world.inject in #latestExternal)
    const aTurn2Queued = await h.runner.executeTurnDetailed(
      entA.scope,
      mainSpecA,
      entA.scope.loops.main.ctx,
      { sourceKind: 'ui-user', content: 'A-turn-2' },
      { returnOnQueued: true },
    );
    assert.equal(aTurn2Queued.state, 'queued');
    assert.equal(h.scheduler.slots.waitingUser, 1);

    const aExtQueued = await h.runner.executeTurnDetailed(
      entA.scope,
      mainSpecA,
      entA.scope.loops.main.ctx,
      { sourceKind: 'external', content: 'A-ext-1', allowSilence: true, meta: { via: 'test.world.inject' } },
      { returnOnQueued: true },
    );
    assert.equal(aExtQueued.state, 'queued');
    assert.equal(h.scheduler.slots.latestExternal, 1);

    // Entity B grabs the ONLY global slot and holds it behind a barrier
    const bBarrier = h.stub.armBarrier();
    const bTurnPromise = h.runner.executeTurnDetailed(
      entB.scope,
      mainSpecB,
      entB.scope.loops.main.ctx,
      { sourceKind: 'ui-user', content: 'B-turn-1' },
      { returnOnQueued: true },
    );
    await waitUntil(() => h.stub.inFlightCount === 1, 5000, 'Entity B holds sole global slot');
    assert.equal(h.scheduler.slots.global, 1);

    // Release Entity A's tool while global concurrency is saturated by Entity B:
    // Step 1 claims A-turn-2 into Step 1 prompt and waits in #pendingContinuations (never touches #latestExternal).
    releaseTool();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(h.scheduler.slots.latestExternal, 1, 'External 1 must remain intact in latestExternal');

    // Queue A-turn-3 WHILE Step 1 is waiting in #pendingContinuations -> enters #waitingUser without colliding!
    const aTurn3Queued = await h.runner.executeTurnDetailed(
      entA.scope,
      mainSpecA,
      entA.scope.loops.main.ctx,
      { sourceKind: 'ui-user', content: 'A-turn-3' },
      { returnOnQueued: true },
    );
    assert.equal(aTurn3Queued.state, 'queued');
    assert.equal(h.scheduler.slots.waitingUser, 1, 'Turn 3 must remain intact in waitingUser alongside #pendingContinuations');
    assert.equal(h.scheduler.slots.latestExternal, 1, 'External 1 must remain intact in latestExternal');
    assert.equal(h.scheduler.rejectionCounts['WAIT_SLOT_OCCUPIED'] ?? 0, 0);
    assert.equal(h.scheduler.rejectionCounts['SUPERSEDED'] ?? 0, 0);

    // Release Entity B -> Entity A Step 1 wakes first, Point B re-opens Step 2 for A-turn-3, then A-ext-1 drains!
    bBarrier.release();
    const [bRes, a1Res] = await Promise.all([bTurnPromise, aTurn1Promise]);
    assert.equal(bRes.outcome.status, 'responded');
    assert.equal(a1Res.outcome.status, 'responded');
    assert.equal(a1Res.outcome.text, 'A回合一并回复二(42)\nA回复三');

    await waitUntil(() => h.runner.activeWorkCount === 0, 5000, 'all Entity A queued turns drained');

    assert.deepEqual(trace, [
      'B:B-turn-1=>B已完成',
      'A:A-turn-1+A-turn-2,A-turn-3=>A回合一并回复二(42)\nA回复三',
      'A:A-ext-1=>silent',
    ]);
    assert.equal(h.scheduler.rejectionCounts['WAIT_SLOT_OCCUPIED'] ?? 0, 0);
    assert.equal(h.scheduler.rejectionCounts['SUPERSEDED'] ?? 0, 0);
  } finally {
    await h.destroy();
  }
});

// ===========================================================================
// 11. R2-F4: AsyncLocalStorage #activeLoopStack Leak Prevention + A -> B -> A Preservation
// ===========================================================================
console.log('\n=== 11. R2-F4 AsyncLocalStorage Loop Stack Isolation ===');

await runCase('R2-F4: timer callbacks registered inside a tool NEVER bypass same-loop serialization (during or after Turn 1), while A -> B -> A nested peer re-entry still succeeds', async () => {
  const h = await createHarness({
    globalMaxConcurrent: 4,
    providerMaxConcurrent: 4,
    entityMaxConcurrent: 2,
  });
  try {
    const entA = await h.attachEntity('防泄漏甲');
    const entB = await h.attachEntity('防泄漏乙');

    const trace = [];
    entA.scope.ctx.on('agent/pre-turn', (s) => {
      trace.push(`pre:${s.trigger.content}`);
      return s;
    });
    entA.scope.ctx.on('turn/post-commit', (rec) => {
      trace.push(`post:${rec.trigger.content}`);
    });

    let releaseTurn1Tool = null;
    const turn1ToolGate = new Promise((resolve) => {
      releaseTurn1Tool = resolve;
    });
    let turn1ToolStarted = false;
    let duringTurnTimerFired = false;
    let duringTurnPromise = null;

    let capturedAsyncCallback = null;

    entA.scope.ctx.tools.register(
      defineTool({
        name: 'register_leaked_timers',
        description: 'Registers timers inheriting AsyncLocalStorage from Turn 1',
        mode: 'read',
        parameters: { type: 'object', properties: {} },
        async execute() {
          turn1ToolStarted = true;
          // Callback 1: fires WHILE Turn 1 is STILL running on (entityA, 'main')
          setTimeout(() => {
            duringTurnTimerFired = true;
            duringTurnPromise = entA.scope.enqueueTrigger({
              sourceKind: 'observation',
              content: 'timer-during-turn1',
              allowSilence: true,
            });
          }, 15);

          // Callback 2: captured inside Turn 1's AsyncLocalStorage (simulated setInterval / socket listener)
          // invoked LATER after Turn 1 completes while Turn 3 is running!
          capturedAsyncCallback = () =>
            new Promise((resolve) => {
              setTimeout(() => {
                resolve(
                  entA.scope.enqueueTrigger({
                    sourceKind: 'observation',
                    content: 'timer-after-turn1',
                    allowSilence: true,
                  }),
                );
              }, 0);
            });

          await turn1ToolGate;
          return { registered: true };
        },
      }),
    );

    let turn3ToolStarted = false;
    let releaseTurn3Tool = null;
    const turn3ToolGate = new Promise((resolve) => {
      releaseTurn3Tool = resolve;
    });
    entA.scope.ctx.tools.register(
      defineTool({
        name: 'hold_turn3',
        description: 'Holds Turn 3 active while leaked Turn 1 callback fires',
        mode: 'read',
        parameters: { type: 'object', properties: {} },
        async execute() {
          turn3ToolStarted = true;
          await turn3ToolGate;
          return { ok: true };
        },
      }),
    );

    h.stub.setScript([
      // Turn 1 Step 0 -> calls register_leaked_timers
      {
        text: '',
        toolCalls: [{ callId: 't1-reg', name: 'register_leaked_timers', arguments: {} }],
        stopReason: 'tool_use',
      },
      // Turn 1 Step 1 -> ends Turn 1
      uiSayStep('r2f4-t1', 'turn-1-done'),
      // timer-during-turn1 -> must run strictly AFTER Turn 1 finishes!
      uiSayStep('r2f4-during', 'during-done'),
      // Turn 3 Step 0 -> calls hold_turn3
      {
        text: '',
        toolCalls: [{ callId: 't3-hold', name: 'hold_turn3', arguments: {} }],
        stopReason: 'tool_use',
      },
      // Turn 3 Step 1 -> ends Turn 3
      uiSayStep('r2f4-t3', 'turn-3-done'),
      // timer-after-turn1 -> must run strictly AFTER Turn 3 finishes!
      uiSayStep('r2f4-after', 'after-done'),
    ]);

    const pTurn1 = entA.scope.enqueueTrigger({ sourceKind: 'ui-user', content: 'turn-1' });
    await waitUntil(() => turn1ToolStarted && duringTurnTimerFired, 5000, 'during-turn timer fired');
    // Give microtasks/timers time: timer-during-turn1 MUST NOT enter pre-turn while Turn 1 is active!
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(
      trace,
      ['pre:turn-1'],
      'timer callback firing during Turn 1 must NOT bypass self-mutex',
    );

    releaseTurn1Tool();
    const oTurn1 = await pTurn1;
    assert.equal(oTurn1.status, 'responded');
    const oDuring = await duringTurnPromise;
    assert.equal(oDuring.status, 'responded');

    // Now start Turn 3 (held in hold_turn3) and fire the leaked callback captured during Turn 1!
    const pTurn3 = entA.scope.enqueueTrigger({ sourceKind: 'ui-user', content: 'turn-3' });
    await waitUntil(() => turn3ToolStarted, 5000, 'turn-3 in tool');
    const pAfter = capturedAsyncCallback();
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(
      trace,
      ['pre:turn-1', 'post:turn-1', 'pre:timer-during-turn1', 'post:timer-during-turn1', 'pre:turn-3'],
      'timer callback captured during finished Turn 1 must NOT bypass Turn 3 mutex',
    );

    releaseTurn3Tool();
    const [oTurn3, oAfter] = await Promise.all([pTurn3, pAfter]);
    assert.equal(oTurn3.status, 'responded');
    assert.equal(oAfter.status, 'responded');
    assert.deepEqual(trace, [
      'pre:turn-1',
      'post:turn-1',
      'pre:timer-during-turn1',
      'post:timer-during-turn1',
      'pre:turn-3',
      'post:turn-3',
      'pre:timer-after-turn1',
      'post:timer-after-turn1',
    ]);

    // Verify A -> B -> A nested cross-loop peer re-entry STILL succeeds without deadlock!
    h.stub.setScript([
      {
        text: '',
        toolCalls: [
          {
            callId: 'r2f4-a2b',
            name: 'message_peer',
            arguments: { targetEntityId: entB.entityId, text: '甲问乙' },
          },
        ],
        stopReason: 'tool_use',
      },
      {
        text: '',
        toolCalls: [
          {
            callId: 'r2f4-b2a',
            name: 'message_peer',
            arguments: { targetEntityId: entA.entityId, text: '乙回甲' },
          },
        ],
        stopReason: 'tool_use',
      },
      { text: '乙收尾', toolCalls: [], stopReason: 'end_turn' },
      uiSayStep('r2f4-a-done', '甲完成互聊'),
    ]);

    const peerOutcome = await Promise.race([
      entA.scope.enqueueTrigger({ sourceKind: 'ui-user', content: '测试A->B->A' }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('PEER_REENTRY_DEADLOCK')), 3000)),
    ]);
    assert.equal(peerOutcome.status, 'responded');
    assert.equal(peerOutcome.text, '甲完成互聊');
  } finally {
    await h.destroy();
  }
});

// ===========================================================================
// 12. R2-F5: Step 0 Budget Headroom & Non-Emptying fitStepMessagesToBudget
// ===========================================================================
console.log('\n=== 12. R2-F5 Step Budget Headroom & Non-Emptying Budget Fit ===');

await runCase('R2-F5: Step 0 reserves multi-step headroom on long chat and ultra-tight budget never drops latest tool call/result or repeats tool infinitely', async () => {
  const h = await createHarness();
  try {
    const { scope, memory } = await h.attachEntity('预算守护伙伴');

    // Part A: Steady-state long chat history -> Step 0 reserves headroom so Step 1 tool results fit
    const now = h.clock.wallNow();
    await memory.append({
      kind: 'event',
      eventId: 'ev-long-hist',
      sourceKind: 'ui-user',
      sourceActorId: null,
      sourceRef: {},
      payload: { text: 'hist' },
      createdAtMs: now - 10_000,
      disposition: 'accepted',
    });
    for (let i = 0; i < 12; i += 1) {
      await memory.append({
        kind: 'turn',
        turnId: `hist-u-${i}`,
        eventId: 'ev-long-hist',
        role: 'user',
        content: `历史消息#${i}：` + 'A'.repeat(1200),
        createdAtMs: now - 9_000 + i * 20,
        requestId: null,
        turnKind: 'chat',
      });
      await memory.append({
        kind: 'turn',
        turnId: `hist-a-${i}`,
        eventId: 'ev-long-hist',
        role: 'assistant',
        content: `历史回复#${i}：` + 'B'.repeat(1200),
        createdAtMs: now - 9_000 + i * 20 + 10,
        requestId: null,
        turnKind: 'chat',
      });
    }

    let probeCalls = 0;
    scope.ctx.tools.register(
      defineTool({
        name: 'steady_probe',
        description: 'Returns a medium payload',
        mode: 'read',
        parameters: { type: 'object', properties: {} },
        async execute() {
          probeCalls += 1;
          return { summary: 'probe-ok', detail: 'Z'.repeat(300) };
        },
      }),
    );

    let budgetOverride = 2800;
    let customTightBaseMessages = null;
    scope.ctx.on('prompt/assemble', (state) => {
      state.budgetTokens = budgetOverride;
      if (customTightBaseMessages !== null) {
        state.messages = [...customTightBaseMessages];
      }
      return state;
    });

    h.stub.setScript([
      {
        text: '',
        toolCalls: [{ callId: 'steady-1', name: 'steady_probe', arguments: {} }],
        stopReason: 'tool_use',
      },
      uiSayStep('steady-ui-1', '稳态长对话下顺利拿到了工具结果！'),
    ]);

    const steadyOutcome = await scope.enqueueTrigger({
      sourceKind: 'ui-user',
      content: '在长对话里调一次工具',
    });
    assert.equal(steadyOutcome.status, 'responded');
    assert.equal(probeCalls, 1);
    assert.equal(h.stub.requests.length, 2);
    const steadyStep0Tokens = h.stub.requests[0].messages.reduce(
      (sum, m) => sum + estimateApproxTokens(m.content),
      0,
    );
    assert.ok(
      steadyStep0Tokens <= 2800 - 700,
      `Step 0 should reserve headroom (got ${steadyStep0Tokens} tokens for 2800 budget)`,
    );
    assert.ok(
      !h.stub.requests[0].messages.some((m) => m.content.includes('历史消息#0')),
      'approx-token-v1 下长历史总需求 >2800 时 Step 0 必须实际裁剪旧历史',
    );
    // 验证 hook budgetTokens 超出实体窗口时被向内钳制（128000 -> 65536）
    // 且大窗口（65536）下 computeStep0Budget 8K 上限 + optionalSoftReserve 联合封顶不超过 25%（16384）
    const { scope: bigScope } = await h.attachEntity('大窗口伙伴', {
      contextWindowTokens: 65536,
      maxOutputTokens: 16384,
    });
    bigScope.ctx.on('prompt/assemble', (state) => {
      state.budgetTokens = 128_000;
      for (let j = 0; j < 140; j += 1) {
        state.recentTurns.push({
          role: j % 2 === 0 ? 'user' : 'assistant',
          content: '超长高窗口对话历史填充块，确保占用充足上下文预算以便观察 64K 留白分配。'.repeat(15),
          createdAtMs: now - 2000 + j * 10,
        });
      }
      return state;
    });
    h.stub.setScript([
      uiSayStep('big-win-ui', '大窗口留白验证完成。'),
    ]);
    const bigWindowOutcome = await bigScope.enqueueTrigger({
      sourceKind: 'ui-user',
      content: '检查 64K 留白上限',
    });
    assert.equal(bigWindowOutcome.status, 'responded');
    const bigStep0Tokens = h.stub.requests[h.stub.requests.length - 1].messages.reduce(
      (sum, m) => sum + estimateApproxTokens(m.content),
      0,
    );
    assert.ok(
      bigStep0Tokens <= 65536 - 8192,
      `65536 窗口 Step 0 至少应预留 computeStep0Budget 8192（实际 ${bigStep0Tokens}）`,
    );
    assert.ok(
      bigStep0Tokens >= Math.floor(65536 * 0.72),
      `65536 窗口 Step 0 总留白不超过 25%+单条离散余量，不应被双倍扣光（实际 ${bigStep0Tokens}）`,
    );
    assert.deepEqual(
      h.stub.requests[1].messages.slice(0, h.stub.requests[0].messages.length),
      h.stub.requests[0].messages,
      'Step 1 must preserve Step 0 prefix immutably',
    );
    assert.ok(
      h.stub.requests[1].messages.some((m) => m.role === 'tool' && m.content.includes('probe-ok')),
      'Step 1 must retain the tool result cleanly inside reserved headroom',
    );

    // Part B: Ultra-tight budget where protected baseMessages alone leaves < 10 bytes for steps!
    // Must NOT drop the latest tool call/result and must NOT repeat the tool call infinitely!
    let tightToolCalls = 0;
    scope.ctx.tools.register(
      defineTool({
        name: 'tight_probe',
        description: 'Should execute only once under exhausted step budget',
        mode: 'read',
        parameters: { type: 'object', properties: {} },
        async execute() {
          tightToolCalls += 1;
          return { payload: 'Q'.repeat(800) };
        },
      }),
    );

    // Set baseMessages + budgetTokens so stepBudget is strictly 5 bytes (cannot fit even 1 tool group)
    const reqStartIdx = h.stub.requests.length;
    customTightBaseMessages = [
      { role: 'system', content: 'S'.repeat(600) },
      { role: 'user', content: '极紧预算测试' },
    ];
    budgetOverride =
      estimateApproxTokens(customTightBaseMessages[0].content) +
      estimateApproxTokens(customTightBaseMessages[1].content) +
      5;

    // Script: Step 0 calls tight_probe; Step 6 speech-only wrap-up (toolChoice='auto', speech tools only) calls ui_say.
    // Even if more steps tried to run, we put extra tool_use frames to prove the loop NEVER loops!
    h.stub.setScript([
      {
        text: '',
        toolCalls: [{ callId: 'tight-1', name: 'tight_probe', arguments: {} }],
        stopReason: 'tool_use',
      },
      uiSayStep('tight-wrap-ui', '极紧预算下收束回复成功。'),
      {
        text: '',
        toolCalls: [{ callId: 'tight-loop', name: 'tight_probe', arguments: {} }],
        stopReason: 'tool_use',
      },
    ]);

    const tightOutcome = await scope.enqueueTrigger({
      sourceKind: 'ui-user',
      content: '极紧预算测试',
      maxStepsPerTurn: 6,
    });

    assert.equal(tightOutcome.status, 'responded');
    assert.equal(tightOutcome.text, '极紧预算下收束回复成功。');
    assert.equal(tightToolCalls, 1, 'tool MUST execute exactly once (never repeated infinitely)');
    const tightReqs = h.stub.requests.slice(reqStartIdx);
    assert.equal(tightReqs.length, 2, 'Step 0 + single Step 6 speech-only wrap-up');
    const wrapReq = tightReqs[1];
    assert.equal(wrapReq.toolChoice, 'auto', 'budget exhaustion breaks into speech-only wrap-up');
    assert.ok(
      !(wrapReq.tools ?? []).some((t) => t.name === 'tight_probe'),
      'wrap-up excludes non-speech tight_probe tool',
    );
    assert.ok(
      (wrapReq.tools ?? []).some((t) => t.name === 'ui_say'),
      'wrap-up exposes ui_say speech tool',
    );
    assert.ok(
      wrapReq.messages.some(
        (m) => m.role === 'assistant' && Array.isArray(m.toolCalls) && m.toolCalls.some((tc) => tc.callId === 'tight-1'),
      ),
      'latest assistant toolCall must NEVER be dropped from wrap-up messages',
    );
    assert.ok(
      wrapReq.messages.some(
        (m) => m.role === 'tool' && m.toolCallId === 'tight-1' && m.content === '...[truncated]',
      ),
      'latest tool result must be preserved with minimal ...[truncated] content',
    );
    assert.ok(
      wrapReq.messages.some(
        (m) => m.role === 'user' && m.content.startsWith('[system_reminder]'),
      ),
      'wrap-up [system_reminder] must survive budget fit when only latest tool group remains',
    );
  } finally {
    await h.destroy();
  }
});

// ===========================================================================
// 13. Per-provider Incremental [dynamic_context_delta]
// ===========================================================================
console.log('\n=== 13. Per-provider Incremental [dynamic_context_delta] ===');

await runCase('per-provider dynamic_context_delta omits unchanged providers and marks cleared providers', async () => {
  const h = await createHarness();
  try {
    const { scope } = await h.attachEntity('增量动态上下文伙伴');
    let phase = 0;

    scope.ctx.prompts.context({
      name: 'static-provider',
      order: 10,
      loops: ['main'],
      render: () => 'STATIC_CONST_ENV_STATE',
    });
    scope.ctx.prompts.context({
      name: 'changing-provider',
      order: 20,
      loops: ['main'],
      render: () => (phase === 0 ? 'DYNAMIC_TICK_0' : 'DYNAMIC_TICK_1'),
    });
    scope.ctx.prompts.context({
      name: 'ephemeral-provider',
      order: 30,
      loops: ['main'],
      render: () => (phase === 0 ? 'EPHEMERAL_ALERT_ACTIVE' : null),
    });
    // 同名不同 order 的两个 provider：先项清除时，后项不得误重编号产生虚假更新
    scope.ctx.prompts.context({
      name: 'dup-banner',
      order: 40,
      loops: ['main'],
      render: () => (phase === 0 ? 'DUP_FIRST' : null),
    });
    scope.ctx.prompts.context({
      name: 'dup-banner',
      order: 50,
      loops: ['main'],
      render: () => 'DUP_SECOND_STEADY',
    });

    // 验证 prompt/assemble 钩子企图调高 budgetTokens 超出实体上限时被内核强钳制
    let seenHookBudgetClamped = false;
    scope.ctx.on('prompt/assemble', (state) => {
      state.budgetTokens = 999_999_999;
      return state;
    });
    scope.ctx.on('step/pre-llm', (preState) => {
      if (preState.step === 0) seenHookBudgetClamped = true;
      return preState;
    });

    scope.ctx.tools.register(
      defineTool({
        name: 'advance_phase',
        description: 'Advance dynamic state phase',
        mode: 'read',
        parameters: { type: 'object', properties: {} },
        async execute() {
          phase = 1;
          return { phase };
        },
      }),
    );

    h.stub.setScript([
      {
        text: '',
        toolCalls: [{ callId: 'dyn-1', name: 'advance_phase', arguments: {} }],
        stopReason: 'tool_use',
      },
      uiSayStep('dyn-ui-1', '已确认环境变动。'),
    ]);

    const outcome = await scope.enqueueTrigger({
      sourceKind: 'ui-user',
      content: '查看动态增量',
    });
    assert.equal(outcome.status, 'responded');
    assert.equal(h.stub.requests.length, 2);

    const step0Msgs = h.stub.requests[0].messages;
    const step1Tail = h.stub.requests[1].messages.slice(step0Msgs.length);
    const deltaMsg = step1Tail.find(
      (m) => m.role === 'user' && m.content.includes('[dynamic_context_delta]'),
    );
    assert.ok(deltaMsg, 'step 1 must emit [dynamic_context_delta] when providers change or clear');
    assert.ok(
      !deltaMsg.content.includes('static-provider') &&
        !deltaMsg.content.includes('STATIC_CONST_ENV_STATE'),
      'unchanged provider must be omitted from delta',
    );
    assert.ok(
      deltaMsg.content.includes('### changing-provider\nDYNAMIC_TICK_1'),
      'changed provider must appear in delta',
    );
    assert.ok(
      deltaMsg.content.includes('### ephemeral-provider\n（已清除）'),
      'cleared provider returning null/empty must emit cleared notice in delta',
    );
    assert.ok(
      deltaMsg.content.includes('### dup-banner\n（已清除）') &&
        !deltaMsg.content.includes('DUP_SECOND_STEADY'),
      'clearing earlier duplicate-name provider at different order must not emit false diff on later steady provider',
    );
    assert.ok(seenHookBudgetClamped, 'step/pre-llm ran after clamped prompt/assemble');
    // 进一步验证：若 hook 传非法或超大 budgetTokens + 超大历史导致实际调用，也不得突破 maxInputTokens=8192 默认测试夹具窗口
    assert.ok(
      h.stub.requests[h.stub.requests.length - 1].messages.reduce(
        (s, m) => s + estimateApproxTokens(m.content),
        0,
      ) <= 8192,
      'hook cannot raise budget above maxInputTokens',
    );
  } finally {
    await h.destroy();
  }
});

// ===========================================================================
// 14. GlobalScheduler Continuation Hard Cap & Non-Finite totalUnits Guard
// ===========================================================================
console.log('\n=== 14. Continuation Step Hard Cap & NaN/Negative totalUnits ===');

await runCase('GlobalScheduler blocks oversized continuationOfTurn step/pre-llm hook and NaN/negative totalUnits', async () => {
  const h = await createHarness();
  try {
    const { scope, entityId } = await h.attachEntity('续步硬限伙伴', {
      contextWindowTokens: 4096,
      maxOutputTokens: 128,
    });
    scope.ctx.tools.register(
      defineTool({
        name: 'echo_probe',
        description: 'Echoes short payload',
        mode: 'read',
        parameters: { type: 'object', properties: {} },
        async execute() {
          return { ok: true };
        },
      }),
    );

    let capturedStamp = null;
    scope.ctx.on('step/pre-llm', (state) => {
      capturedStamp = state.stamp;
      if (state.step === 1) {
        state.messages = [
          ...state.messages,
          { role: 'user', content: 'X'.repeat(20_000) },
        ];
      }
      return state;
    });

    h.stub.setScript([
      {
        text: '',
        toolCalls: [{ callId: 'cont-1', name: 'echo_probe', arguments: {} }],
        stopReason: 'tool_use',
      },
      uiSayStep('cont-ui-1', '不应该被放行到这里'),
    ]);

    const outcome = await scope.enqueueTrigger({
      sourceKind: 'ui-user',
      content: '触发两步并在续步注入超大消息',
    });
    assert.equal(outcome.status, 'failed');
    assert.equal(outcome.errorCode, 'CONTEXT_BUDGET_FAILURE');
    assert.equal(
      h.stub.requests.length,
      1,
      'Step 1 continuation exceeding maxInputTokens must be blocked BEFORE gateway dispatch',
    );
    assert.ok(capturedStamp, 'captured real WorkStamp from step/pre-llm');

    const makeDirectReq = (totalUnits, continuationOfTurn = false) => ({
      entityId,
      taskType: 'user',
      lane: 'foreground',
      ...(continuationOfTurn ? { continuationOfTurn: true } : {}),
      providerId: 'stub',
      modelId: 'stub-v1',
      rootId: randomUUID(),
      stamp: capturedStamp,
      entityPolicy: { maxConcurrent: 1, requestsPerMinute: 100, requestsPerHour: 1000 },
      contextWindowTokens: 4096,
      maxInputTokens: 1024,
      maxOutputTokens: 128,
      timeoutMs: 10_000,
      tools: [],
      toolChoice: 'none',
      assemble: async () => ({
        messages: [{ role: 'user', content: 'direct-probe' }],
        segments: [],
        totalUnits,
        maxInputTokens: 1024,
      }),
      validateStamp: () => undefined,
    });

    for (const [label, args] of [
      ['NaN totalUnits', [Number.NaN, false]],
      ['negative totalUnits', [-1, false]],
      ['oversized continuationOfTurn', [2048, true]],
    ]) {
      const sub = h.scheduler.submit(makeDirectReq(...args));
      await assert.rejects(
        sub.done,
        (err) => err && err.code === 'CONTEXT_BUDGET_FAILURE',
        `${label} must fail with CONTEXT_BUDGET_FAILURE`,
      );
    }
  } finally {
    await h.destroy();
  }
});

// ===========================================================================
// 15. Tool-Only Output & Multi-Channel Routing Regression (a-f + Step 6 maxSteps=1)
// ===========================================================================
console.log('\n=== 15. Tool-Only Output & Multi-Channel Routing Regression ===');

await runCase('Tool-Only Output (a-f): raw text is internal thinking, ui_say vs mc_say strictly isolated', async () => {
  const h = await createHarness();
  try {
    const { scope, memory } = await h.attachEntity('多渠道伙伴');
    const gameMessages = [];

    scope.ctx.tools.register(
      defineTool({
        name: 'mc_say',
        description: 'Send in-game chat message',
        mode: 'write',
        loops: ['main'],
        parameters: {
          type: 'object',
          properties: {
            text: { type: 'string', minLength: 1 },
            continueTurn: { type: 'boolean' },
          },
          required: ['text'],
          additionalProperties: false,
        },
        async execute(args, exec) {
          gameMessages.push(args.text);
          exec.recordExternalSpeech({ channel: 'minecraft', text: args.text });
          if (args.continueTurn !== true) {
            exec.concludeTurn();
          }
          return { sent: true, text: args.text };
        },
      }),
    );

    // (a) ui-user returns plain text once -> 1-shot [system_reminder] retry -> calls ui_say -> commits ui_say text ONLY
    const reqStartA = h.stub.requests.length;
    h.stub.setScript([
      { text: '内部思考草稿：绝对不能直接发给用户', toolCalls: [], stopReason: 'end_turn' },
      uiSayStep('a-ui-retry', '这是通过 ui_say 发出的正式回复', '内部思考2：已调用 ui_say'),
    ]);
    const outA = await scope.enqueueTrigger({
      sourceKind: 'ui-user',
      sourceActorId: 'user-1',
      content: '你好呀',
    });
    assert.equal(outA.status, 'responded');
    assert.equal(outA.text, '这是通过 ui_say 发出的正式回复', '(a) outcome.text must equal ui_say text, NOT raw draft');
    assert.equal(outA.stepsUsed, 2);
    const reqsA = h.stub.requests.slice(reqStartA);
    assert.equal(reqsA.length, 2);
    const retryMsgsA = reqsA[1].messages;
    assert.ok(
      retryMsgsA.some((m) => m.role === 'user' && m.content.includes('[system_reminder]')),
      '(a) Step 1 retry must inject [system_reminder]',
    );
    const chatA = await memory.readRecent(10, { kinds: ['chat'] });
    assert.equal(chatA.length, 2);
    assert.equal(chatA[0].role, 'assistant');
    assert.equal(chatA[0].content, '这是通过 ui_say 发出的正式回复');

    // Also check maxStepsPerTurn=1 wrap-up pushes assistant draft BEFORE [system_reminder]
    const reqStartMax1 = h.stub.requests.length;
    h.stub.setScript([
      { text: '步数耗尽前的思考草稿', toolCalls: [], stopReason: 'end_turn' },
      uiSayStep('max1-wrap', '单步上限下收束回复成功'),
    ]);
    const outMax1 = await scope.enqueueTrigger({
      sourceKind: 'ui-user',
      content: '单步收束测试',
      maxStepsPerTurn: 1,
    });
    assert.equal(outMax1.status, 'responded');
    assert.equal(outMax1.text, '单步上限下收束回复成功');
    const wrapMsgsMax1 = h.stub.requests.slice(reqStartMax1)[1].messages;
    const tailMax1 = wrapMsgsMax1.slice(-2);
    assert.equal(tailMax1[0].role, 'assistant', 'Step 6 after no-tool step must push assistant draft before user reminder');
    assert.equal(tailMax1[0].content, '步数耗尽前的思考草稿');
    assert.equal(tailMax1[1].role, 'user');
    assert.ok(tailMax1[1].content.includes('[system_reminder]'));

    // (b) ui-user returns plain text twice -> fails with USER_RESPONSE_REQUIRED, 0 new turns committed
    const countBeforeB = (await memory.inspect()).counts.turns;
    h.stub.setScript([
      { text: '第一次仍只说普通文本', toolCalls: [], stopReason: 'end_turn' },
      { text: '第二次还是不调工具', toolCalls: [], stopReason: 'end_turn' },
    ]);
    const outB = await scope.enqueueTrigger({
      sourceKind: 'ui-user',
      content: '必须调工具回答',
    });
    assert.equal(outB.status, 'failed');
    assert.equal(outB.errorCode, 'USER_RESPONSE_REQUIRED');
    assert.equal((await memory.inspect()).counts.turns, countBeforeB, '(b) failed ui-user must commit ZERO turns');

    // (c) ui-user calls BOTH ui_say(continueTurn=true) and mc_say -> isolated chat + play_event with distinct turnIds
    h.clock.advance(10);
    const countChatBeforeC = (await memory.readRecent(20, { kinds: ['chat'] })).length;
    const countPlayBeforeC = (await memory.readRecent(20, { kinds: ['play_event'] })).length;
    h.stub.setScript([
      {
        text: '思考：两边都要通知',
        toolCalls: [
          { callId: 'both-ui', name: 'ui_say', arguments: { text: '桌面提示：我去游戏里通知大家', continueTurn: true } },
          { callId: 'both-mc', name: 'mc_say', arguments: { text: '游戏通知：我到矿洞啦！' } },
        ],
        stopReason: 'tool_use',
      },
    ]);
    const outC = await scope.enqueueTrigger({
      sourceKind: 'ui-user',
      content: '你在哪一边说一下，顺便在游戏里喊一声',
    });
    assert.equal(outC.status, 'responded');
    assert.equal(outC.text, '桌面提示：我去游戏里通知大家', '(c) outcome.text must contain ONLY ui_say speech');
    assert.equal(outC.externalSpeeches.length, 2);
    const chatAfterC = await memory.readRecent(20, { kinds: ['chat'] });
    const playAfterC = await memory.readRecent(20, { kinds: ['play_event'] });
    assert.equal(chatAfterC.length, countChatBeforeC + 2, '(c) writes user+assistant chat turns');
    assert.equal(chatAfterC[0].content, '桌面提示：我去游戏里通知大家');
    assert.equal(playAfterC.length, countPlayBeforeC + 1, '(c) writes separate play_event turn without PK conflict');
    assert.equal(playAfterC[0].content, '游戏通知：我到矿洞啦！');

    // (d) ui-user calls ONLY mc_say -> 1 user chat row + 1 assistant play_event row, ZERO assistant chat row, outcome.text === null
    h.clock.advance(10);
    const chatBeforeD = await memory.readRecent(20, { kinds: ['chat'] });
    const playBeforeD = await memory.readRecent(20, { kinds: ['play_event'] });
    h.stub.setScript([
      {
        text: '思考：用户让我只在游戏里喊一声，不发桌面气泡',
        toolCalls: [{ callId: 'only-mc', name: 'mc_say', arguments: { text: '只在游戏频道说这句话' } }],
        stopReason: 'tool_use',
      },
    ]);
    const outD = await scope.enqueueTrigger({
      sourceKind: 'ui-user',
      content: '只在游戏里跟大家打声招呼就行',
    });
    assert.equal(outD.status, 'responded');
    assert.equal(outD.text, null, '(d) mc_say-only ui-user turn MUST return outcome.text === null');
    assert.deepEqual(
      outD.externalSpeeches.map((s) => ({ channel: s.channel, text: s.text })),
      [{ channel: 'minecraft', text: '只在游戏频道说这句话' }],
    );
    const chatAfterD = await memory.readRecent(20, { kinds: ['chat'] });
    const playAfterD = await memory.readRecent(20, { kinds: ['play_event'] });
    assert.equal(chatAfterD.length, chatBeforeD.length + 1, '(d) writes user chat row ONLY (0 assistant chat row)');
    assert.equal(chatAfterD[0].role, 'user');
    assert.equal(playAfterD.length, playBeforeD.length + 1);
    assert.equal(playAfterD[0].role, 'assistant');
    assert.equal(playAfterD[0].content, '只在游戏频道说这句话');

    // (e) external with activeSpeechToolName: 'mc_say' + non-empty plain text -> 1-shot nudge mentioning mc_say -> mc_say -> play_event only
    h.clock.advance(10);
    const reqStartE = h.stub.requests.length;
    const chatBeforeE = (await memory.readRecent(20, { kinds: ['chat'] })).length;
    const playBeforeE = (await memory.readRecent(20, { kinds: ['play_event'] })).length;
    h.stub.setScript([
      { text: '思考：嗯，我马上回应玩家', toolCalls: [], stopReason: 'end_turn' },
      {
        text: '',
        toolCalls: [{ callId: 'ext-mc-retry', name: 'mc_say', arguments: { text: '我收到游戏里的呼喊啦！' } }],
        stopReason: 'tool_use',
      },
    ]);
    const outE = await scope.enqueueTrigger({
      sourceKind: 'external',
      sourceActorId: 'PlayerOne',
      content: 'PlayerOne: 快来帮忙',
      allowSilence: true,
      meta: { activeSpeechToolName: 'mc_say', includeRecentChat: false },
    });
    assert.equal(outE.status, 'responded');
    assert.equal(outE.text, null, '(e) game reply must keep outcome.text === null');
    assert.equal(outE.stepsUsed, 2);
    const reqsE = h.stub.requests.slice(reqStartE);
    assert.equal(reqsE.length, 2);
    assert.equal(
      reqsE[0].messages.some((m) => m.content.includes('[recent_dialogue]')),
      false,
      '(e) meta.includeRecentChat === false must omit [recent_dialogue] in prompt',
    );
    assert.ok(
      reqsE[1].messages.some((m) => m.role === 'user' && m.content.includes('mc_say') && m.content.includes('stay_silent')),
      '(e) 1-shot external nudge must name mc_say and stay_silent',
    );
    assert.equal((await memory.readRecent(20, { kinds: ['chat'] })).length, chatBeforeE, '(e) 0 desktop chat rows added');
    const playAfterE = await memory.readRecent(20, { kinds: ['play_event'] });
    assert.equal(playAfterE.length, playBeforeE + 1);
    assert.equal(playAfterE[0].content, '我收到游戏里的呼喊啦！');

    // (f) observation / schedule returns non-empty plain text -> ZERO retry, immediate silent, 0 new turns
    h.clock.advance(10);
    const turnsBeforeF = (await memory.inspect()).counts.turns;
    const reqStartF = h.stub.requests.length;
    h.stub.setScript([
      { text: '内部观察独白：周边安全，不用通知任何人。', toolCalls: [], stopReason: 'end_turn' },
    ]);
    const outF = await scope.enqueueTrigger({
      sourceKind: 'observation',
      content: '周围树林很安静',
      allowSilence: true,
      meta: { activeSpeechToolName: 'mc_say', includeRecentChat: false },
    });
    assert.equal(outF.status, 'silent');
    assert.equal(outF.text, null);
    assert.equal(outF.stepsUsed, 1, '(f) observation raw text MUST NOT retry even when activeSpeechToolName is set');
    assert.equal(h.stub.requests.slice(reqStartF).length, 1);
    assert.equal((await memory.inspect()).counts.turns, turnsBeforeF, '(f) commits ZERO turns');

    // (g) Same-batch [ui_say (default concludeTurn), remember_fact] WITHOUT continueTurn executes BOTH and finishes in 1 step
    h.clock.advance(10);
    h.stub.setScript([
      {
        text: '',
        toolCalls: [
          { callId: 'batch-ui', name: 'ui_say', arguments: { text: '记下这个喜好了，没问题！' } },
          { callId: 'batch-fact', name: 'remember_fact', arguments: { content: '用户喜欢抹茶冰淇淋' } },
        ],
        stopReason: 'tool_use',
      },
    ]);
    const mainSpecG = scope.loops.main.spec ?? {
      loopId: 'main',
      loopKind: 'main',
      commitMode: 'chat-turn',
      lane: 'foreground',
      defaultTaskType: 'user',
      includePersona: true,
      includeRecentChat: true,
    };
    const resG = await h.runner.executeTurnDetailed(
      scope,
      mainSpecG,
      scope.loops.main.ctx,
      {
        sourceKind: 'ui-user',
        sourceActorId: 'user-1',
        content: '记住我喜欢抹茶冰淇淋',
      },
    );
    assert.equal(resG.outcome.status, 'responded');
    assert.equal(resG.outcome.stepsUsed, 1, '(g) single step concludes after batch completes');
    assert.equal(resG.outcome.text, '记下这个喜好了，没问题！');
    assert.equal(
      resG.factsCommitted,
      1,
      '(g) sibling remember_fact MUST execute in the same batch even after ui_say non-silent concludeTurn()',
    );
    const factsG = await memory.search({ query: '抹茶冰淇淋', limit: 5 });
    assert.equal(factsG.length, 1);

    // (h) step/pre-llm abort:true at step 0 on ui-user skips LLM and Step 6 wrap-up completely
    h.clock.advance(10);
    const reqStartH = h.stub.requests.length;
    const unsubAbortH = scope.ctx.on('step/pre-llm', (state) => {
      state.abort = true;
      state.abortReason = 'plugin-abort-step0';
      return state;
    });
    const outH = await scope.enqueueTrigger({
      sourceKind: 'ui-user',
      content: '触发步骤零中止',
    });
    unsubAbortH();
    assert.equal(outH.status, 'failed');
    assert.equal(outH.errorCode, 'USER_RESPONSE_REQUIRED');
    assert.equal(outH.stepsUsed, 0);
    assert.equal(h.stub.requests.length, reqStartH, '(h) aborted step 0 must consume ZERO LLM calls and bypass Step 6');

    // (i) maxStepsPerTurn=2: Step 0 plain text -> Step 1 real non-concluding probe tool -> Step 6 speech-only wrap-up succeeds
    h.clock.advance(10);
    let probeICalls = 0;
    scope.ctx.tools.register(
      defineTool({
        name: 'probe_read_i',
        description: 'Read-only probe tool that does not conclude turn',
        mode: 'read',
        loops: ['main'],
        parameters: {
          type: 'object',
          properties: { pad: { type: 'string' } },
          additionalProperties: false,
        },
        async execute() {
          probeICalls += 1;
          return { probe: 'ok', count: probeICalls };
        },
      }),
    );
    const reqStartI = h.stub.requests.length;
    h.stub.setScript([
      { text: '让我先做一次内部工具检查', toolCalls: [], stopReason: 'end_turn' },
      {
        text: '',
        toolCalls: [{ callId: 'i-probe', name: 'probe_read_i', arguments: {} }],
        stopReason: 'tool_use',
      },
      uiSayStep('i-wrap-ui', '先思考再查工具后在收束步成功发言！'),
    ]);
    const outI = await scope.enqueueTrigger({
      sourceKind: 'ui-user',
      content: '先查再答',
      maxStepsPerTurn: 2,
    });
    assert.equal(probeICalls, 1, '(i) real non-concluding tool must execute cleanly');
    assert.equal(outI.status, 'responded');
    assert.equal(outI.text, '先思考再查工具后在收束步成功发言！');
    assert.equal(outI.stepsUsed, 3);
    assert.equal(h.stub.requests.slice(reqStartI)[2].toolChoice, 'auto');

    // (j) Hard maxInputTokens ceiling in Step 6: when fitStepMessagesToBudget retains toolGroup + reminder > maxInputTokens,
    // Step 6 falls back to basePlusReminder without triggering GlobalScheduler CONTEXT_BUDGET_FAILURE
    h.clock.advance(10);
    const { scope: hardCapScope } = await h.attachEntity('硬顶护栏伙伴', {
      contextWindowTokens: 230,
      maxOutputTokens: 64,
      memoryFlag: 'none',
    });
    hardCapScope.ctx.tools.register(
      defineTool({
        name: 'hardcap_probe',
        description: 'Non-concluding probe for Step 6 hard cap fallback',
        mode: 'read',
        loops: ['main'],
        parameters: {
          type: 'object',
          properties: { pad: { type: 'string' } },
          additionalProperties: false,
        },
        async execute() {
          return { ok: true, detail: 'R'.repeat(200) };
        },
      }),
    );
    hardCapScope.ctx.on('prompt/assemble', (state) => {
      state.messages = [
        { role: 'system', content: 'S'.repeat(600) },
        { role: 'user', content: '短' },
      ];
      return state;
    });
    const reqStartJ = h.stub.requests.length;
    h.stub.setScript([
      {
        text: '',
        toolCalls: [{ callId: 'j-tool', name: 'hardcap_probe', arguments: { pad: 'A'.repeat(240) } }],
        stopReason: 'tool_use',
      },
      uiSayStep('j-ui', '超限硬顶降级后仍在收束步发出。'),
    ]);
    const outJ = await hardCapScope.enqueueTrigger({
      sourceKind: 'ui-user',
      content: '短',
      maxStepsPerTurn: 1,
    });
    assert.equal(outJ.status, 'responded');
    assert.equal(outJ.text, '超限硬顶降级后仍在收束步发出。');
    const jReqs = h.stub.requests.slice(reqStartJ);
    assert.equal(jReqs.length, 2);
    assert.ok(
      jReqs[1].messages.some((m) => m.role === 'user' && m.content.startsWith('[system_reminder]')),
      '(j) Step 6 hard-cap fallback keeps [system_reminder]',
    );
    assert.equal(
      jReqs[1].messages.some((m) => m.role === 'assistant' && Array.isArray(m.toolCalls)),
      false,
      '(j) Step 6 hard-cap fallback dropped oversized toolGroup to fit maxInputTokens',
    );

    // (k) prompt/assemble hook setting state.includeRecentChat = false hides [recent_dialogue] on ui-user
    h.clock.advance(10);
    const reqStartK = h.stub.requests.length;
    const unsubNoRecentK = scope.ctx.on('prompt/assemble', (state) => {
      state.includeRecentChat = false;
      return state;
    });
    h.stub.setScript([uiSayStep('k-ui', '已按钩子屏蔽最近私聊')]);
    const outK = await scope.enqueueTrigger({
      sourceKind: 'ui-user',
      content: '验证 prompt/assemble 开关',
    });
    unsubNoRecentK();
    assert.equal(outK.status, 'responded');
    assert.equal(
      h.stub.requests[reqStartK].messages.some((m) => m.content.includes('[recent_dialogue]')),
      false,
      '(k) prompt/assemble setting includeRecentChat=false must suppress [recent_dialogue]',
    );

    // (l) turn/commit hook suppression: clearing commitState.text OR setting commitState.silent=true cannot be bypassed
    h.clock.advance(10);
    const chatBeforeL1 = (await memory.readRecent(20, { kinds: ['chat'] })).length;
    const unsubClearText = scope.ctx.on('turn/commit', (state) => {
      state.text = null;
      return state;
    });
    h.stub.setScript([uiSayStep('l-ui-clear', '这条不该输出')]);
    const outL1 = await scope.enqueueTrigger({
      sourceKind: 'ui-user',
      content: '拦截测试一',
    });
    unsubClearText();
    assert.equal(outL1.text, null, '(l1) turn/commit text=null must suppress outcome.text');
    assert.equal(outL1.externalSpeeches.some((s) => s.channel === 'ui'), false, '(l1) suppressed UI speech removed');
    const chatAfterL1 = await memory.readRecent(20, { kinds: ['chat'] });
    assert.equal(chatAfterL1.length, chatBeforeL1 + 1, '(l1) writes user row ONLY, 0 assistant chat rows');

    h.clock.advance(10);
    const chatBeforeL2 = (await memory.readRecent(20, { kinds: ['chat'] })).length;
    const playBeforeL2 = (await memory.readRecent(20, { kinds: ['play_event'] })).length;
    const unsubForceSilent = scope.ctx.on('turn/commit', (state) => {
      state.silent = true;
      return state;
    });
    h.stub.setScript([
      {
        text: '',
        toolCalls: [{ callId: 'l-mc', name: 'mc_say', arguments: { text: '拦截掉的游戏发言' } }],
        stopReason: 'tool_use',
      },
    ]);
    const outL2 = await scope.enqueueTrigger({
      sourceKind: 'external',
      sourceActorId: 'PlayerOne',
      content: '触发拦截二',
      allowSilence: true,
    });
    unsubForceSilent();
    assert.equal(outL2.status, 'silent', '(l2) commitState.silent=true must force status=silent');
    assert.equal(outL2.text, null);
    assert.equal(outL2.externalSpeeches.length, 0);
    assert.equal((await memory.readRecent(20, { kinds: ['chat'] })).length, chatBeforeL2);
    assert.equal((await memory.readRecent(20, { kinds: ['play_event'] })).length, playBeforeL2);

    // (m) Same-batch [mc_say, stay_silent] does not flip concluded turn or side-effect-only outcome to silent
    h.clock.advance(10);
    h.stub.setScript([
      {
        text: '',
        toolCalls: [
          { callId: 'm-mc', name: 'mc_say', arguments: { text: '同批优先保留的发言' } },
          { callId: 'm-sil', name: 'stay_silent', arguments: { reason: 'contradiction' } },
        ],
        stopReason: 'tool_use',
      },
    ]);
    const resM = await h.runner.executeTurnDetailed(
      scope,
      {
        loopId: 'sidefx-m',
        loopKind: 'main',
        commitMode: 'side-effect-only',
        lane: 'foreground',
        defaultTaskType: 'external',
        includePersona: false,
        includeRecentChat: false,
      },
      scope.loops.main.ctx,
      {
        sourceKind: 'external',
        sourceActorId: 'PlayerOne',
        content: '同批冲突测试',
        allowSilence: true,
      },
    );
    assert.equal(resM.outcome.status, 'responded', '(m) side-effect-only must stay responded after speech in same batch');
    assert.equal(resM.outcome.externalSpeeches[0]?.text, '同批优先保留的发言');

    // (m2) side-effect-only with turn/commit setting silent=true clears externalSpeeches on outcome
    h.clock.advance(10);
    const unsubSideFxSilent = scope.ctx.on('turn/commit', (state) => {
      state.silent = true;
      return state;
    });
    h.stub.setScript([
      {
        text: '',
        toolCalls: [{ callId: 'm2-mc', name: 'mc_say', arguments: { text: '被钩子静默掉的旁路发言' } }],
        stopReason: 'tool_use',
      },
    ]);
    const resM2 = await h.runner.executeTurnDetailed(
      scope,
      {
        loopId: 'sidefx-m2',
        loopKind: 'main',
        commitMode: 'side-effect-only',
        lane: 'foreground',
        defaultTaskType: 'external',
        includePersona: false,
        includeRecentChat: false,
      },
      scope.loops.main.ctx,
      {
        sourceKind: 'external',
        sourceActorId: 'PlayerOne',
        content: '旁路静默校验',
        allowSilence: true,
      },
    );
    unsubSideFxSilent();
    assert.equal(resM2.outcome.status, 'silent');
    assert.deepEqual(resM2.outcome.externalSpeeches, [], '(m2) silent side-effect-only outcome must clear externalSpeeches');

    // (n) R2-A P1-1: Step 0 plain text retry -> Step 1 non-concluding tool -> Step 6 tight budget
    // MUST evict Step 0 draft + Step 0 reminder while preserving latest ToolGroup AND trailing Step 6 reminder
    h.clock.advance(10);
    const { scope: tightNScope } = await h.attachEntity('紧预算工具保活伙伴', {
      contextWindowTokens: 4096,
      memoryFlag: 'none',
    });
    tightNScope.ctx.tools.register(
      defineTool({
        name: 'probe_read_n',
        description: 'Non-concluding probe tool for R2-A P1-1',
        mode: 'read',
        loops: ['main'],
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        async execute() {
          return { p: 1 };
        },
      }),
    );
    tightNScope.ctx.on('prompt/assemble', (state) => {
      state.messages = [
        { role: 'system', content: 'S'.repeat(600) },
        { role: 'user', content: '测' },
      ];
      state.budgetTokens = 260; // base(151) + toolGroup(~26) + Step6Reminder(~59) = ~236 <= 260; with Step0Draft+Step0Reminder > 260
      return state;
    });
    const reqStartN = h.stub.requests.length;
    h.stub.setScript([
      { text: 'STEP0_DRAFT_' + '草'.repeat(80), toolCalls: [], stopReason: 'end_turn' },
      {
        text: '',
        toolCalls: [{ callId: 'n-probe', name: 'probe_read_n', arguments: {} }],
        stopReason: 'tool_use',
      },
      uiSayStep('n-wrap-ui', '保住最新工具调用组和收束提醒了！'),
    ]);
    const outN = await tightNScope.enqueueTrigger({
      sourceKind: 'ui-user',
      content: '测',
      maxStepsPerTurn: 2,
    });
    assert.equal(outN.status, 'responded');
    assert.equal(outN.text, '保住最新工具调用组和收束提醒了！');
    const nWrapMsgs = h.stub.requests.slice(reqStartN)[2].messages;
    assert.ok(
      nWrapMsgs.some(
        (m) => m.role === 'assistant' && Array.isArray(m.toolCalls) && m.toolCalls.some((tc) => tc.callId === 'n-probe'),
      ),
      '(n) Step 6 must NEVER evict latest tool call group in favor of Step 0 reminder',
    );
    assert.ok(
      nWrapMsgs.some((m) => m.role === 'tool' && m.toolCallId === 'n-probe'),
      '(n) Step 6 must retain latest tool result paired with assistant toolCalls',
    );
    assert.equal(
      nWrapMsgs.some((m) => m.content.includes('STEP0_DRAFT_')),
      false,
      '(n) Step 6 must evict old Step 0 draft under tight budget',
    );
    assert.equal(
      nWrapMsgs.filter((m) => m.role === 'user' && m.content.startsWith('[system_reminder]')).length,
      1,
      '(n) Step 0 reminder should be evicted while trailing Step 6 [system_reminder] survives',
    );
    assert.ok(
      nWrapMsgs.some(
        (m) => m.role === 'user' && m.content.startsWith('[system_reminder]') && m.content.includes('发送本回合回复'),
      ),
      '(n) Step 6 must retain trailing wrap-up [system_reminder]',
    );

    // (o) R2-A P1-2: [mc_say(continueTurn=true), stay_silent, probe_after] in same batch
    // must conclude turn cleanly in 1 step, skip probe_after, and still commit non-silent mc_say
    h.clock.advance(10);
    let afterCallsO = 0;
    scope.ctx.tools.register(
      defineTool({
        name: 'probe_after_o',
        description: 'Sibling tool after stay_silent',
        mode: 'write',
        loops: ['main'],
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        async execute() {
          afterCallsO += 1;
          return { ok: true };
        },
      }),
    );
    const reqStartO = h.stub.requests.length;
    h.stub.setScript([
      {
        text: '',
        toolCalls: [
          { callId: 'o-mc', name: 'mc_say', arguments: { text: '先说再结束批次', continueTurn: true } },
          { callId: 'o-sil', name: 'stay_silent', arguments: { reason: 'done' } },
          { callId: 'o-after', name: 'probe_after_o', arguments: {} },
        ],
        stopReason: 'tool_use',
      },
      { text: '不应执行到第二步', toolCalls: [], stopReason: 'end_turn' },
    ]);
    const outO = await scope.enqueueTrigger({
      sourceKind: 'external',
      sourceActorId: 'PlayerOne',
      content: '批内先说后静',
      allowSilence: true,
    });
    assert.equal(outO.status, 'responded', '(o) recorded speech prevents silent commit');
    assert.equal(outO.stepsUsed, 1, '(o) stay_silent must set concluded=true so Step 5 stops after batch');
    assert.equal(h.stub.requests.slice(reqStartO).length, 1);
    assert.equal(afterCallsO, 0, '(o) trailing tool after stay_silent skipped by executeToolBatch');
    assert.equal(outO.externalSpeeches[0]?.text, '先说再结束批次');
  } finally {
    await h.destroy();
  }
});

console.log('\n=== 15. stepRefresh: turn-start-only freezes dynamic context across steps ===');

await runCase('stepRefresh=turn-start-only renders only at step 0, skips mid-turn delta, and refreshes next turn', async () => {
  const h = await createHarness();
  try {
    const { scope } = await h.attachEntity('步间冻结上下文伙伴');
    let snapshotTick = 0;
    let frozenRenderCount = 0;

    scope.ctx.prompts.context({
      name: 'frozen-world-map',
      order: 40,
      loops: ['main'],
      stepRefresh: 'turn-start-only',
      render: () => {
        frozenRenderCount += 1;
        return `FROZEN_MAP_TICK_${snapshotTick}`;
      },
    });
    scope.ctx.prompts.context({
      name: 'live-status-banner',
      order: 45,
      loops: ['main'],
      stepRefresh: 'always',
      render: () => `LIVE_TICK_${snapshotTick}`,
    });

    scope.ctx.tools.register(
      defineTool({
        name: 'mutate_env_tick',
        description: 'Mutate dynamic state mid-turn',
        mode: 'read',
        parameters: { type: 'object', properties: {} },
        async execute() {
          snapshotTick += 1;
          return { snapshotTick };
        },
      }),
    );

    h.stub.setScript([
      {
        text: '',
        toolCalls: [{ callId: 'fr-1', name: 'mutate_env_tick', arguments: {} }],
        stopReason: 'tool_use',
      },
      uiSayStep('fr-ui-1', '首回合未注入地图delta'),
      uiSayStep('fr-ui-2', '次回合已拿到新地图快照'),
    ]);

    const out1 = await scope.enqueueTrigger({
      sourceKind: 'ui-user',
      content: '第一回合检查',
    });
    assert.equal(out1.status, 'responded');
    assert.equal(frozenRenderCount, 1, 'turn-start-only provider must NOT re-render during step >= 1');
    assert.equal(h.stub.requests.length, 2);

    const reqStep0Msgs = h.stub.requests[0].messages.map((m) => m.content).join('\n');
    const reqStep1Last = h.stub.requests[1].messages.filter((m) => m.content.includes('[dynamic_context_delta]'));
    const reqStep1Delta = reqStep1Last.map((m) => m.content).join('\n');
    assert.ok(reqStep0Msgs.includes('FROZEN_MAP_TICK_0'), 'step 0 renders initial frozen snapshot');
    assert.ok(reqStep1Delta.includes('LIVE_TICK_1'), 'always provider still emits delta on step 1');
    assert.equal(reqStep1Delta.includes('frozen-world-map'), false, 'frozen provider must emit neither update nor cleared notice');
    assert.equal(reqStep1Delta.includes('FROZEN_MAP_TICK_'), false, 'frozen provider value must not appear in step 1 delta');

    const out2 = await scope.enqueueTrigger({
      sourceKind: 'ui-user',
      content: '第二回合检查',
    });
    assert.equal(out2.status, 'responded');
    assert.equal(frozenRenderCount, 2, 'turn-start-only provider must refresh at Turn 2 step 0');
    const reqTurn2Msgs = h.stub.requests[2].messages.map((m) => m.content).join('\n');
    assert.ok(reqTurn2Msgs.includes('FROZEN_MAP_TICK_1'), 'Turn 2 step 0 sees mutated frozen snapshot');
  } finally {
    await h.destroy();
  }
});

console.log('\n=== 16. step/pre-llm per-step reasoningEffort override & mid-turn none-to-low safety clamp ===');

await runCase('step/pre-llm can dynamically override reasoningEffort per step and promotes mid-turn none to low after prior reasoning', async () => {
  const h = await createHarness();
  try {
    const { scope } = await h.attachEntity('动态思考强度伙伴', { reasoningEffort: 'high' });

    scope.ctx.tools.register(
      defineTool({
        name: 'probe_step_effort',
        description: 'Probe step tool',
        mode: 'read',
        parameters: { type: 'object', properties: {} },
        async execute() {
          return { ok: true };
        },
      }),
    );

    scope.ctx.on('step/pre-llm', (stepState) => {
      if (stepState.step === 0) {
        stepState.reasoningEffort = 'low';
      } else if (stepState.step === 1) {
        stepState.reasoningEffort = 'none';
      } else {
        stepState.reasoningEffort = 'high';
      }
      return stepState;
    });

    h.stub.setScript([
      {
        text: '',
        reasoning: 'step0 short thought',
        toolCalls: [{ callId: 'ef-1', name: 'probe_step_effort', arguments: {} }],
        stopReason: 'tool_use',
      },
      {
        text: '',
        reasoning: 'step1 thought after clamp',
        toolCalls: [{ callId: 'ef-2', name: 'probe_step_effort', arguments: {} }],
        stopReason: 'tool_use',
      },
      uiSayStep('ef-ui', '完成分步动态思考档位校验。', 'step2 deeper reasoning'),
    ]);

    const out = await scope.enqueueTrigger({
      sourceKind: 'ui-user',
      content: '检查动态思考强度',
    });
    assert.equal(out.status, 'responded');
    assert.equal(h.stub.requests.length, 3);
    assert.equal(h.stub.requests[0].reasoningEffort, 'low', 'step 0 uses step/pre-llm override low');
    assert.equal(
      h.stub.requests[1].reasoningEffort,
      'low',
      'step 1 clamps none -> low when step 0 already emitted reasoning_content',
    );
    assert.equal(h.stub.requests[2].reasoningEffort, 'high', 'step 2 uses step/pre-llm override high');
  } finally {
    await h.destroy();
  }
});

console.log('\n=== 17. Intra-turn repeat-tool-call reminder & reasoningSignature preservation ===');

await runCase('repeated identical read tool call appends reminder without mutating prior messages', async () => {
  const h = await createHarness();
  try {
    const { scope } = await h.attachEntity('重复提醒校验');

    scope.ctx.tools.register(
      defineTool({
        name: 'probe_repeat_read',
        description: 'Probe repeat read tool',
        mode: 'read',
        parameters: {
          type: 'object',
          properties: { q: { type: 'string' } },
          required: ['q'],
        },
        async execute(args) {
          return { seen: args.q };
        },
      }),
    );

    h.stub.setScript([
      {
        text: '',
        toolCalls: [{ callId: 'rp-1', name: 'probe_repeat_read', arguments: { q: 'same' } }],
        stopReason: 'tool_use',
      },
      {
        text: '',
        toolCalls: [{ callId: 'rp-2', name: 'probe_repeat_read', arguments: { q: 'same' } }],
        stopReason: 'tool_use',
      },
      uiSayStep('rp-ui', '收到提醒并结束。'),
    ]);

    const out = await scope.enqueueTrigger({
      sourceKind: 'ui-user',
      content: '测试重复工具提醒',
    });
    assert.equal(out.status, 'responded');
    assert.equal(h.stub.requests.length, 3);

    const step0 = h.stub.requests[0].messages;
    const step2 = h.stub.requests[2].messages;
    assert.equal(
      step2.some((m) => typeof m.content === 'string' && m.content.includes('本回合已重复调用相同参数的工具') && m.content.includes('probe_repeat_read')),
      true,
      '第 2 次重复只读调用后应追加防循环提醒',
    );
    assert.equal(
      JSON.stringify(step2.slice(0, step0.length)),
      JSON.stringify(step0),
      '追加提醒不得修改前序消息，保持 KV-Cache 前缀完整',
    );
  } finally {
    await h.destroy();
  }
});

summary('EntityLoop & Multi-Loop Orchestration (T2.1)');
process.exit(exitCodeForFailures());
