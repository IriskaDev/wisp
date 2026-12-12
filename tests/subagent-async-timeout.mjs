/**
 * R1 verification suite (`MK28`) for true async sub-agent timeout, streaming idle watchdog,
 * loop attribution + reasoning capture on caller cancellation, 8/4 default concurrency with
 * 3-tier wakeup, and legacy `scheduler.json` migration.
 */

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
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
const { EntityLoopRunner } = await import(distUrl('loop/entity-loop.js'));
const { GlobalScheduler } = await import(distUrl('scheduler/index.js'));
const { QuotaLedger } = await import(distUrl('kernel/quota-ledger.js'));
const { Gate, ResultCommitFence } = await import(distUrl('kernel/gate.js'));
const { ManualClock, SystemClock } = await import(distUrl('kernel/clock.js'));
const { DEFAULT_POLICY } = await import(distUrl('kernel/policy.js'));
const { Kernel } = await import(distUrl('kernel/kernel.js'));
const { GatewayRegistry, StubGateway } = await import(distUrl('provider/index.js'));
const { HttpGateway } = await import(distUrl('provider/http-gateway.js'));
const { MemoryStore, MemoryProvisioner } = await import(distUrl('memory/index.js'));
const { ExperimentRecorder } = await import(distUrl('telemetry/index.js'));

const memoryPlugin = (await import(distUrl('builtin-plugins/memory/index.js'))).default;
const silencePlugin = (await import(distUrl('builtin-plugins/silence/index.js'))).default;
const uiChannelPlugin = (await import(distUrl('builtin-plugins/ui-channel/index.js'))).default;
const peerChatPlugin = (await import(distUrl('builtin-plugins/peer-chat/index.js'))).default;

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
    'IDENTITY.md': `我是${name}，测试实体。`,
    'CONDUCT.md': '如实表达，遵守边界。',
    'SPEECH_STYLE.md': '简洁自然。',
    'RELATIONSHIPS.md': '用户是朋友。',
  };
  return {
    files,
    fingerprint: `sha256:${'a'.repeat(64)}`,
    bytes: Object.fromEntries(
      Object.entries(files).map(([k, v]) => [k, Buffer.byteLength(v, 'utf8')]),
    ),
  };
}

function makeEntityConfig(entityId, displayName) {
  return {
    schemaVersion: 1,
    id: entityId,
    displayName,
    createdAt: '2026-12-07T00:00:00.000Z',
    updatedAt: '2026-12-07T00:00:00.000Z',
    configVersion: 1,
    persona: { dir: 'persona', fingerprint: `sha256:${'a'.repeat(64)}` },
    model: {
      providerId: 'stub',
      modelId: 'stub-v1',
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

function makeStamp(bootId, entityId, runEpoch = 1, controlEpoch = 1) {
  return {
    bootId,
    entityId,
    runEpoch,
    controlEpoch,
    configVersion: 1,
    personaFingerprint: `sha256:${'a'.repeat(64)}`,
    session: null,
  };
}

async function createLoopHarness() {
  const dataDir = await makeDataDir('wisp-subagent-loop-');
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
      maxConcurrent: 8,
      requestsPerMinute: 100,
      requestsPerHour: 1000,
      tokensPerHour: null,
    },
    providerDefaults: {
      maxConcurrent: 4,
      requestsPerMinute: null,
      requestsPerHour: null,
    },
    entityDefaults: {
      maxConcurrent: 1,
      backgroundMaxConcurrent: 2,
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
  const recorder = new ExperimentRecorder(dataDir, bootId);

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
    recorder,
    shouldCaptureReasoning: () => false,
    getWorkStamp: (entityId) => makeStamp(bootId, entityId, runEpoch, controlEpoch),
    isCurrentStamp: isStampCurrent,
    isEntityActive: (entityId) => activeEntities.has(entityId),
    getEntityPolicy: () => policy.entityDefaults,
    maxInputTokens: policy.request.maxInputTokens,
  });
  host.entities.setTurnExecutor(runner.asExecutor());

  const handles = new Map();
  async function attachEntity(displayName) {
    const entityId = randomUUID();
    const memory = await provisioner.openHandle(entityId);
    handles.set(entityId, memory);
    activeEntities.add(entityId);
    const scope = await host.entities.attachEntity({
      entityId,
      memory,
      persona: makePersona(displayName),
      config: makeEntityConfig(entityId, displayName),
    });
    return { entityId, scope, memory };
  }

  return {
    dataDir,
    bootId,
    gate,
    stub,
    scheduler,
    attachEntity,
    bumpWorkStamp() {
      runEpoch += 1;
      controlEpoch += 1;
    },
    async readTranscripts(entityId) {
      const p = join(dataDir, 'entities', entityId, 'transcripts', `${bootId}.jsonl`);
      const text = await readFile(p, 'utf8').catch(() => '');
      return text
        .split('\n')
        .filter((l) => l.trim() !== '')
        .map((l) => JSON.parse(l));
    },
    async destroy() {
      runner.dispose();
      stub.releaseAllBarriers();
      await host.dispose();
      for (const h of handles.values()) h.revoke();
      handles.clear();
      await memoryStore.stop();
      await ledger.close();
      await cleanup(dataDir);
    },
  };
}

// ===========================================================================
// 1. GlobalScheduler + HttpGateway: timeoutMs=null, streamIdleTimeoutMs, cancel
// ===========================================================================
console.log('=== 1. GlobalScheduler + HttpGateway Streaming Idle & Cancel ===');

await runCase('1 · timeoutMs=null 配合流式心跳不断刷新，静默卡死触发 stream_idle_timeout，主动 cancel 结算 cancelled', async () => {
  const dataDir = await makeDataDir('wisp-subagent-http-');
  await mkdir(join(dataDir, 'kernel'), { recursive: true });
  let mode = 'slow-chunks';
  let onServerSawRequest = null;

  const server = createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      onServerSawRequest?.();
      onServerSawRequest = null;

      if (mode === 'slow-chunks') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const chunks = ['c0', 'c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7'];
        let i = 0;
        let timer = null;
        const send = () => {
          if (res.destroyed || res.writableEnded) return;
          if (i < chunks.length) {
            res.write(`data: {"choices":[{"delta":{"content":"${chunks[i]}"}}]}\n\n`);
            i += 1;
            timer = setTimeout(send, 35);
          } else {
            res.write('data: {"choices":[],"usage":{"prompt_tokens":4,"completion_tokens":8}}\n\n');
            res.write('data: [DONE]\n\n');
            res.end();
          }
        };
        res.on('close', () => {
          if (timer !== null) clearTimeout(timer);
        });
        send();
        return;
      }

      if (mode === 'stalled-sse') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: {"choices":[{"delta":{"content":"head"}}]}\n\n');
        const fallback = setTimeout(() => {
          if (!res.writableEnded) res.end();
        }, 5000);
        res.on('close', () => {
          clearTimeout(fallback);
          if (!res.writableEnded) res.end();
        });
        return;
      }

      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const fallback = setTimeout(() => {
        if (!res.writableEnded) res.end();
      }, 5000);
      res.on('close', () => {
        clearTimeout(fallback);
        if (!res.writableEnded) res.end();
      });
    });
  });

  await new Promise((resolveListen) => {
    server.listen(0, '127.0.0.1', resolveListen);
  });
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${String(port)}/v1`;

  const providerService = {
    store: {
      find: (id) =>
        id === 'dyn-p'
          ? {
              id: 'dyn-p',
              version: 1,
              connectionRevision: 1,
              displayName: 'dyn',
              protocol: 'openai-compatible',
              baseUrl,
              modelsPath: null,
              preset: null,
              secretRef: 'sec-1',
              createdAtMs: 1,
              updatedAtMs: 1,
              modelsCache: null,
              lastModelsError: null,
            }
          : undefined,
    },
    secrets: { resolve: (ref) => (ref === 'sec-1' ? 'sk-test-token' : null) },
  };

  const ledger = await QuotaLedger.open(join(dataDir, 'kernel', 'quota.journal'), {
    createIfMissing: true,
  });
  try {
    const clock = new SystemClock();
    const gate = new Gate();
    gate.setPhase('running');
    const registry = new GatewayRegistry();
    registry.registerDynamic(
      new HttpGateway({
        providerService,
        sleepImpl: async () => {},
      }),
    );

    const policy = {
      ...DEFAULT_POLICY,
      global: { ...DEFAULT_POLICY.global, requestsPerMinute: 100, requestsPerHour: 1000 },
      entityDefaults: { ...DEFAULT_POLICY.entityDefaults, requestsPerMinute: 100, requestsPerHour: 1000 },
    };
    const bootId = `boot-${randomUUID()}`;
    const entityId = randomUUID();
    const scheduler = new GlobalScheduler({
      policy,
      ledger,
      clock,
      gate,
      registry,
      bootId,
      isCurrentStamp: () => ({ ok: true }),
    });

    const baseReq = (tag, streamIdleTimeoutMs) => ({
      entityId,
      taskType: 'external',
      lane: 'background',
      providerId: 'dyn-p',
      modelId: 'm1',
      rootId: null,
      stamp: makeStamp(bootId, entityId),
      entityPolicy: policy.entityDefaults,
      contextWindowTokens: 8192,
      maxInputTokens: 4096,
      maxOutputTokens: 128,
      timeoutMs: null,
      streamIdleTimeoutMs,
      assemble: async () => ({
        messages: [{ role: 'user', content: tag }],
        segments: [],
        totalUnits: 16,
        maxInputTokens: 4096,
      }),
      validateStamp: () => undefined,
    });

    // 1A: 8 * 35ms (~280ms) > streamIdleTimeoutMs(140ms) succeeds because SSE chunks refresh timer
    mode = 'slow-chunks';
    const subOk = scheduler.submit(baseReq('slow', 140));
    assert.equal(subOk.expiresAtMs, null);
    const resOk = await subOk.done;
    assert.equal(resOk.resultCode, 'ok');
    assert.equal(resOk.rawText, 'c0c1c2c3c4c5c6c7');

    // 1B: stalled SSE triggers stream_idle_timeout cleanly
    mode = 'stalled-sse';
    const subStall = scheduler.submit(baseReq('stall', 100));
    let stallErr = null;
    try {
      await subStall.done;
    } catch (err) {
      stallErr = err;
    }
    assert.equal(stallErr?.code, 'REQUEST_TIMEOUT');
    assert.equal(stallErr?.data?.reason, 'stream_idle_timeout');

    // 1C: explicit cancel on unlimited step rejects cleanly with KERNEL_HALTED
    mode = 'hang';
    const seen = new Promise((r) => {
      onServerSawRequest = r;
    });
    const subCancel = scheduler.submit(baseReq('cancel', 5000));
    await seen;
    assert.equal(scheduler.cancel(subCancel.requestId, 'user-stop'), true);
    let cancelErr = null;
    try {
      await subCancel.done;
    } catch (err) {
      cancelErr = err;
    }
    assert.equal(cancelErr?.code, 'KERNEL_HALTED');
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolveClose) => {
      server.close(resolveClose);
    });
    await ledger.close();
    await cleanup(dataDir);
  }
});

// ===========================================================================
// 2. EntityLoopRunner: Sub-agent captureReasoning + loop attribution + signal
// ===========================================================================
console.log('\n=== 2. EntityLoopRunner Sub-Agent Reasoning & Signal ===');

await runCase('2 · 子Agent独立开启 captureReasoning 与 loopId/lane 归属，signal 取消保留前置推理而系统急停零落盘', async () => {
  const h = await createLoopHarness();
  try {
    const { entityId, scope } = await h.attachEntity('建筑伙伴');

    let signalToAbort = null;
    scope.ctx.tools.register(
      defineTool({
        name: 'blueprint_probe',
        description: 'Probe terrain in sub-agent',
        mode: 'read',
        loops: ['mc-blueprint'],
        parameters: { type: 'object', properties: {} },
        async execute() {
          return { ok: true };
        },
      }),
    );
    scope.ctx.tools.register(
      defineTool({
        name: 'abort_after_step0',
        description: 'Trigger caller abort after step 0',
        mode: 'read',
        loops: ['mc-blueprint'],
        parameters: { type: 'object', properties: {} },
        async execute() {
          signalToAbort?.abort('user-cancel');
          return { aborted: true };
        },
      }),
    );
    scope.ctx.tools.register(
      defineTool({
        name: 'halt_kernel_now',
        description: 'Trigger kernel workstamp halt',
        mode: 'read',
        loops: ['mc-blueprint'],
        parameters: { type: 'object', properties: {} },
        async execute() {
          h.bumpWorkStamp();
          h.gate.setPhase('halting');
          return { halted: true };
        },
      }),
    );

    // 2A: Global captureReasoning=false: main omits reasoningSteps, sub-agent persists them + attribution
    h.stub.setScript([
      {
        reasoning: 'main secret thought should stay omitted',
        text: '',
        toolCalls: [{ callId: 'm-ui-1', name: 'ui_say', arguments: { text: '收到。' } }],
        stopReason: 'tool_use',
      },
      {
        reasoning: 'sub-step0 地形评估',
        text: '',
        toolCalls: [{ callId: 'bp-1', name: 'blueprint_probe', arguments: {} }],
        stopReason: 'tool_use',
      },
      {
        reasoning: 'sub-step1 定稿总结',
        text: '蓝图就绪',
        toolCalls: [],
        stopReason: 'end_turn',
      },
    ]);

    const mainOut = await scope.enqueueTrigger({
      sourceKind: 'ui-user',
      content: '帮我规划屋子',
    });
    assert.equal(mainOut.status, 'responded');

    const subSpec = {
      loopId: 'mc-blueprint:cabin',
      loopKind: 'mc-blueprint',
      commitMode: 'side-effect-only',
      lane: 'background',
      defaultTaskType: 'external',
      maxStepsPerTurn: 16,
      includePersona: false,
      includeRecentChat: false,
      timeoutMs: null,
      streamIdleTimeoutMs: 15_000,
      captureReasoning: true,
    };

    const subOut = await scope.loops.runOnce(subSpec, {
      sourceKind: 'external',
      content: '设计林间木屋',
      allowSilence: true,
    });
    assert.equal(subOut.status, 'responded');

    const rowsA = await h.readTranscripts(entityId);
    const mainRow = rowsA.find((r) => r.loopId === 'main');
    const subRow = rowsA.find((r) => r.loopId === 'mc-blueprint:cabin');
    assert.ok(mainRow, 'main transcript row exists');
    assert.equal(Object.hasOwn(mainRow, 'reasoningSteps'), false, 'main omits reasoningSteps when global toggle false');
    assert.equal(mainRow.loopKind, 'main');
    assert.equal(mainRow.lane, 'foreground');

    assert.ok(subRow, 'sub-agent transcript row exists');
    assert.equal(subRow.loopKind, 'mc-blueprint');
    assert.equal(subRow.lane, 'background');
    assert.equal(subRow.reasoningSteps?.length, 2);
    assert.equal(subRow.reasoningSteps?.[0]?.reasoning, 'sub-step0 地形评估');
    assert.equal(subRow.reasoningSteps?.[1]?.reasoning, 'sub-step1 定稿总结');

    // 2B: Caller spec.signal mid-turn abort preserves Step 0 reasoning with resultCode='cancelled'
    const ac = new AbortController();
    signalToAbort = ac;
    h.stub.setScript([
      {
        reasoning: 'step0 thought before caller cancel',
        text: '',
        toolCalls: [{ callId: 'bp-abort-1', name: 'abort_after_step0', arguments: {} }],
        stopReason: 'tool_use',
      },
    ]);
    const cancelledOut = await scope.loops.runOnce(
      {
        ...subSpec,
        loopId: 'mc-blueprint:cancelled',
        signal: ac.signal,
      },
      {
        sourceKind: 'external',
        content: '将被主动取消的蓝图',
        allowSilence: true,
      },
    );
    assert.equal(cancelledOut.status, 'halted');

    const rowsB = await h.readTranscripts(entityId);
    const cancelRow = rowsB.find((r) => r.loopId === 'mc-blueprint:cancelled');
    assert.ok(cancelRow, 'cancelled sub-agent transcript row persisted while kernel live');
    assert.equal(cancelRow.resultCode, 'cancelled');
    assert.equal(cancelRow.lane, 'background');
    assert.equal(cancelRow.reasoningSteps?.length, 1);
    assert.equal(cancelRow.reasoningSteps?.[0]?.reasoning, 'step0 thought before caller cancel');

    // 2C: Contrast with Kernel halt / stale stamp: zero transcript rows added
    h.stub.setScript([
      {
        reasoning: 'thought during system halt must NOT be committed',
        text: '',
        toolCalls: [{ callId: 'bp-halt-1', name: 'halt_kernel_now', arguments: {} }],
        stopReason: 'tool_use',
      },
    ]);
    const haltedOut = await scope.loops.runOnce(
      {
        ...subSpec,
        loopId: 'mc-blueprint:sys-halt',
      },
      {
        sourceKind: 'external',
        content: '系统急停不写转录',
        allowSilence: true,
      },
    );
    assert.equal(haltedOut.status, 'halted');

    const rowsC = await h.readTranscripts(entityId);
    const sysHaltRow = rowsC.find((r) => r.loopId === 'mc-blueprint:sys-halt');
    assert.equal(sysHaltRow, undefined, 'KERNEL_HALTED / stale stamp writes zero transcript');
  } finally {
    await h.destroy();
  }
});

// ===========================================================================
// 3. Concurrency 8/4, continuationOfTurn priority-yield, and 3-tier wakeup
// ===========================================================================
console.log('\n=== 3. Concurrency 8/4 & 3-Tier Wakeup ===');

await runCase('3 · DEFAULT_POLICY(8/4) 下前后台真并行、续步不退让，且三级唤醒严格按 fgCont > fgWait > bgCont 出队', async () => {
  const dataDir = await makeDataDir('wisp-subagent-conc-');
  await mkdir(join(dataDir, 'kernel'), { recursive: true });
  const ledger = await QuotaLedger.open(join(dataDir, 'kernel', 'quota.journal'), {
    createIfMissing: true,
  });

  try {
    // 3A: Exact DEFAULT_POLICY (global 8, providerDefaults 4) allows same-entity fg + bg concurrency
    assert.equal(DEFAULT_POLICY.global.maxConcurrent, 8);
    assert.equal(DEFAULT_POLICY.providerDefaults.maxConcurrent, 4);

    const clock = new SystemClock();
    const gate = new Gate();
    gate.setPhase('running');
    const registry = new GatewayRegistry();
    const stub = new StubGateway('stub', { mode: 'scripted', usageKnown: true });
    registry.register(stub);
    const bootId = `boot-${randomUUID()}`;
    const schedulerA = new GlobalScheduler({
      policy: DEFAULT_POLICY,
      ledger,
      clock,
      gate,
      registry,
      bootId,
      isCurrentStamp: () => ({ ok: true }),
    });

    const entityA = randomUUID();
    const b3a = stub.armBarrier();
    stub.setScript([{ text: 'fg-done' }, { text: 'bg-done' }]);
    const mkSubmit = (scheduler, opts) =>
      scheduler.submit({
        entityId: opts.entityId,
        taskType: opts.taskType,
        ...(opts.lane ? { lane: opts.lane } : {}),
        ...(opts.allowBackgroundIdle !== undefined
          ? { allowBackgroundIdle: opts.allowBackgroundIdle }
          : {}),
        ...(opts.continuationOfTurn !== undefined
          ? { continuationOfTurn: opts.continuationOfTurn }
          : {}),
        providerId: 'stub',
        modelId: 'stub-v1',
        rootId: null,
        stamp: makeStamp(bootId, opts.entityId),
        entityPolicy: opts.entityPolicy,
        contextWindowTokens: 4096,
        maxInputTokens: 4096,
        maxOutputTokens: 64,
        timeoutMs: 10_000,
        assemble: async () => {
          opts.onAssemble?.();
          return {
            messages: [{ role: 'user', content: opts.tag }],
            segments: [],
            totalUnits: 10,
            maxInputTokens: 4096,
          };
        },
        validateStamp: () => undefined,
      });

    const fgSub = mkSubmit(schedulerA, {
      entityId: entityA,
      taskType: 'user',
      lane: 'foreground',
      entityPolicy: DEFAULT_POLICY.entityDefaults,
      tag: 'fg',
    });
    await waitUntil(() => stub.inFlightCount === 1, 2000, 'fg in-flight');

    const b3b = stub.armBarrier();
    const bgSub = mkSubmit(schedulerA, {
      entityId: entityA,
      taskType: 'external',
      lane: 'background',
      entityPolicy: DEFAULT_POLICY.entityDefaults,
      tag: 'bg',
    });
    assert.equal(fgSub.state, 'started');
    assert.equal(bgSub.state, 'started');
    await waitUntil(() => stub.inFlightCount === 2, 2000, 'fg + bg concurrent under 8/4');
    b3a.release();
    b3b.release();
    await Promise.all([fgSub.done, bgSub.done]);

    // 3B & 3C: maxConcurrent=1 tests yield difference + 3-tier wakeup order
    const policy1 = {
      ...DEFAULT_POLICY,
      global: { maxConcurrent: 1, requestsPerMinute: 100, requestsPerHour: 1000, tokensPerHour: null },
      providerDefaults: { maxConcurrent: 1, requestsPerMinute: null, requestsPerHour: null },
      entityDefaults: {
        maxConcurrent: 1,
        backgroundMaxConcurrent: 1,
        requestsPerMinute: 100,
        requestsPerHour: 1000,
      },
      taskTypes: {
        peer: { requestsPerHour: 100 },
        idle: { requestsPerHour: 100 },
      },
    };
    const stub1 = new StubGateway('stub', { mode: 'scripted', usageKnown: true });
    const reg1 = new GatewayRegistry();
    reg1.register(stub1);
    const scheduler1 = new GlobalScheduler({
      policy: policy1,
      ledger,
      clock,
      gate,
      registry: reg1,
      bootId,
      isCurrentStamp: () => ({ ok: true }),
    });

    const assembledOrder = [];
    const holderBarrier = stub1.armBarrier();
    const holder = mkSubmit(scheduler1, {
      entityId: randomUUID(),
      taskType: 'user',
      lane: 'foreground',
      entityPolicy: policy1.entityDefaults,
      tag: 'holder',
      onAssemble: () => assembledOrder.push('holder'),
    });
    await waitUntil(() => stub1.inFlightCount === 1, 2000, 'holder in-flight');

    // Enqueue Tier 3 (bgCont), Tier 2 (fgWait), then Tier 1 (fgCont) while slot full
    const bgCont = mkSubmit(scheduler1, {
      entityId: randomUUID(),
      taskType: 'external',
      lane: 'background',
      continuationOfTurn: true,
      entityPolicy: policy1.entityDefaults,
      tag: 'bgCont',
      onAssemble: () => assembledOrder.push('bgCont'),
    });
    const fgWait = mkSubmit(scheduler1, {
      entityId: randomUUID(),
      taskType: 'user',
      lane: 'foreground',
      entityPolicy: policy1.entityDefaults,
      tag: 'fgWait',
      onAssemble: () => assembledOrder.push('fgWait'),
    });

    // While #waitingUser is occupied: background idle step 0 yields, background continuationOfTurn does NOT
    let idleYieldErr = null;
    try {
      await mkSubmit(scheduler1, {
        entityId: randomUUID(),
        taskType: 'idle',
        lane: 'background',
        allowBackgroundIdle: true,
        continuationOfTurn: false,
        entityPolicy: policy1.entityDefaults,
        tag: 'idle-yield',
      }).done;
    } catch (err) {
      idleYieldErr = err;
    }
    assert.equal(idleYieldErr?.code, 'QUOTA_EXHAUSTED');
    assert.equal(idleYieldErr?.data?.scope, 'priority-yield');

    const fgCont = mkSubmit(scheduler1, {
      entityId: randomUUID(),
      taskType: 'user',
      lane: 'foreground',
      continuationOfTurn: true,
      entityPolicy: policy1.entityDefaults,
      tag: 'fgCont',
      onAssemble: () => assembledOrder.push('fgCont'),
    });

    eq('bgCont entered queue cleanly without priority-yield', bgCont.state, 'queued');
    eq('fgWait entered queue cleanly', fgWait.state, 'queued');
    eq('fgCont entered queue cleanly', fgCont.state, 'queued');

    holderBarrier.release();
    await Promise.all([holder.done, fgCont.done, fgWait.done, bgCont.done]);

    eq(
      '3-tier wakeup dispatch order matches fgCont -> fgWait -> bgCont',
      assembledOrder.join(','),
      'holder,fgCont,fgWait,bgCont',
    );
  } finally {
    await ledger.close();
    await cleanup(dataDir);
  }
});

// ===========================================================================
// 4. Kernel legacy scheduler.json 2/1 -> 8/4 migration & --limits preservation
// ===========================================================================
console.log('\n=== 4. Legacy scheduler.json Migration ===');

await runCase('4 · 存量 scheduler.json 默认 2/1 自动迁移至 8/4，显式 --limits 2/1 保留且冲突报 POLICY_MISMATCH', async () => {
  const migDir = await makeDataDir('wisp-subagent-mig-');
  const explicitDir = await makeDataDir('wisp-subagent-explicit-');
  try {
    await Promise.all([
      // 4A: Migration of legacy 2/1 + 8192 when restarted without explicit concurrency override
      (async () => {
        const k1 = new Kernel({ dataDir: migDir, testMode: true });
        await k1.start();
        await k1.stop();

        const migSchedPath = join(migDir, 'kernel', 'scheduler.json');
        const disk1 = JSON.parse(await readFile(migSchedPath, 'utf8'));
        disk1.global.maxConcurrent = 2;
        disk1.providerDefaults.maxConcurrent = 1;
        disk1.providers = {};
        disk1.request.maxInputTokens = 8192;
        await writeFile(migSchedPath, `${JSON.stringify(disk1, null, 2)}\n`, 'utf8');

        const k2 = new Kernel({ dataDir: migDir, testMode: true });
        await k2.start();
        const migrated = JSON.parse(await readFile(migSchedPath, 'utf8'));
        eq('global.maxConcurrent 迁移为 8', migrated.global.maxConcurrent, 8);
        eq('providerDefaults.maxConcurrent 迁移为 4', migrated.providerDefaults.maxConcurrent, 4);
        eq('request.maxInputTokens 迁移为 null', migrated.request.maxInputTokens, null);
        await k2.stop();
      })(),
      // 4B: Explicit --limits 2/1 stays 2/1 and rejects conflicting --limits with POLICY_MISMATCH
      (async () => {
        const k3 = new Kernel({
          dataDir: explicitDir,
          testMode: true,
          limitsOverride: {
            global: { maxConcurrent: 2 },
            providerDefaults: { maxConcurrent: 1 },
          },
        });
        await k3.start();
        await k3.stop();

        const expSchedPath = join(explicitDir, 'kernel', 'scheduler.json');
        const k4 = new Kernel({
          dataDir: explicitDir,
          testMode: true,
          limitsOverride: {
            global: { maxConcurrent: 2 },
            providerDefaults: { maxConcurrent: 1 },
          },
        });
        await k4.start();
        const preserved = JSON.parse(await readFile(expSchedPath, 'utf8'));
        eq('显式 global.maxConcurrent=2 被保留', preserved.global.maxConcurrent, 2);
        eq('显式 providerDefaults.maxConcurrent=1 被保留', preserved.providerDefaults.maxConcurrent, 1);
        await k4.stop();

        const k5 = new Kernel({
          dataDir: explicitDir,
          testMode: true,
          limitsOverride: { global: { maxConcurrent: 3 } },
        });
        let mismatchErr = null;
        try {
          await k5.start();
        } catch (err) {
          mismatchErr = err;
        } finally {
          await k5.stop().catch(() => {});
        }
        eq('冲突 --limits 抛出 POLICY_MISMATCH', mismatchErr?.code, 'POLICY_MISMATCH');
      })(),
    ]);
  } finally {
    await cleanup(migDir);
    await cleanup(explicitDir);
  }
});

summary('MK28 · Sub-Agent Async Timeout & 8/4 Concurrency');
process.exit(exitCodeForFailures());
