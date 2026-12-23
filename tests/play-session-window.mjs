/**
 * Phase 2 E2E + Unit Verification for Bounded Append-Only Play Session Window,
 * 2-Tier Compaction (`ToolResultPruner` + prefix-reusing checkpoint compaction),
 * and Tool Result Spill Guard (`DEFAULT_MAX_TOOL_RESULT_CHARS`).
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
const {
  DEFAULT_MAX_TOOL_RESULT_CHARS,
  registerKernelSafetyGuards,
  truncateOversizedToolResult,
} = await import(distUrl('loop/tool-pipeline.js'));
const { PromptRegistryService } = await import(distUrl('loop/prompt-registry.js'));
const {
  DEFAULT_PLAY_SESSION_WINDOW_CONFIG,
  diffDynamicProviderText,
  sanitizeTurnMessagesForWindow,
} = await import(distUrl('loop/play-session-window.js'));
const { EntityLoopRunner } = await import(distUrl('loop/entity-loop.js'));
const { GlobalScheduler } = await import(distUrl('scheduler/index.js'));
const { QuotaLedger } = await import(distUrl('kernel/quota-ledger.js'));
const { Gate, ResultCommitFence } = await import(distUrl('kernel/gate.js'));
const { ManualClock } = await import(distUrl('kernel/clock.js'));
const { DEFAULT_POLICY } = await import(distUrl('kernel/policy.js'));
const { GatewayRegistry, StubGateway } = await import(distUrl('provider/index.js'));
const { MemoryStore, MemoryProvisioner } = await import(distUrl('memory/index.js'));

const memoryPlugin = (await import(distUrl('builtin-plugins/memory/index.js'))).default;
const silencePlugin = (await import(distUrl('builtin-plugins/silence/index.js'))).default;
const uiChannelPlugin = (await import(distUrl('builtin-plugins/ui-channel/index.js'))).default;

async function runCase(name, fn) {
  try {
    await fn();
    check(name, true, 'ok');
  } catch (err) {
    check(name, false, err instanceof Error ? err.stack ?? err.message : String(err));
  }
}

function makePersona(name) {
  const files = {
    'IDENTITY.md': `我是${name}，运行在测试内核里的 MC 伙伴。`,
    'SAFETY.md': '如实表达，遵守安全边界。',
    'SPEECH_STYLE.md': '简洁自然。',
    'RELATIONSHIPS.md': 'IriskaDev 是主人。',
  };
  return {
    files,
    fingerprint: `sha256:${'b'.repeat(64)}`,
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
    createdAt: '2026-12-20T00:00:00.000Z',
    updatedAt: '2026-12-20T00:00:00.000Z',
    configVersion: 1,
    persona: { dir: 'persona', fingerprint: `sha256:${'b'.repeat(64)}` },
    model: {
      providerId: 'stub',
      modelId: 'stub-v1',
      params: {
        temperature: 0.7,
        topP: 1,
        maxOutputTokens: overrides.maxOutputTokens ?? 512,
        contextWindowTokens: overrides.contextWindowTokens ?? 32768,
        timeoutMs: 10_000,
      },
    },
    flags: {
      memory: 'off',
      idle: false,
    },
  };
}

async function createPlayHarness(playWindowConfig) {
  const dataDir = await makeDataDir('wisp-play-win-');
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
    global: { maxConcurrent: 4, requestsPerMinute: 200, requestsPerHour: 2000, tokensPerHour: null },
    providerDefaults: { maxConcurrent: 4, requestsPerMinute: null, requestsPerHour: null },
    entityDefaults: { maxConcurrent: 2, requestsPerMinute: 200, requestsPerHour: 2000 },
    taskTypes: { peer: { requestsPerHour: 200 }, idle: { requestsPerHour: 200 } },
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
    personaFingerprint: `sha256:${'b'.repeat(64)}`,
    session: null,
  });
  const isStampCurrent = (stamp) =>
    stamp.bootId === bootId && activeEntities.has(stamp.entityId)
      ? { ok: true }
      : { ok: false, reason: 'stale' };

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
    kernel: { bootId, dataDir, gate, clock, version: '0.2.0-test' },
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

  const runnerErrors = [];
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
    playSessionWindow: playWindowConfig,
    onError: (err, ctx) => runnerErrors.push({ err, ctx }),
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

  async function destroy() {
    runner.dispose();
    stub.releaseAllBarriers();
    await host.dispose();
    for (const h of handles.values()) h.revoke();
    await memoryStore.stop();
    await ledger.close();
    await cleanup(dataDir);
  }

  return { clock, gate, host, tools, prompts, stub, runner, runnerErrors, attachEntity, destroy };
}

function inWorldTrigger(text, sessionKey = 'mc:world-1:bot-1', sourceKind = 'observation') {
  return {
    sourceKind,
    content: text,
    allowSilence: true,
    meta: {
      inWorldSession: true,
      playSessionKey: sessionKey,
      includeRecentChat: false,
      includeRecentPlayDialogue: true,
      activeSpeechToolName: 'game_say',
    },
  };
}

console.log('\n=== Play Session Window & Compaction Tests ===');

await runCase('1. Multi-turn Append-Only continuation keeps prefix byte-identical, dedups dynamic/memory, strips images', async () => {
  const h = await createPlayHarness(true);
  try {
    const { scope } = await h.attachEntity('吉米奈');
    let dynamicTick = 'pos=0,64,0';
    let memSnippets = ['[画像/偏好] 矿道不挖铜矿'];

    scope.ctx.prompts.context({
      name: 'live-pos',
      order: 36,
      loops: ['main'],
      render: () => dynamicTick,
    });
    scope.ctx.prompts.context({
      name: 'static-board',
      order: 28,
      loops: ['main'],
      render: () => 'board=east_hill_mine',
    });
    scope.ctx.on('prompt/assemble', (state) => {
      state.memorySnippets = [...memSnippets];
      return state;
    });

    scope.ctx.tools.register(
      defineTool({
        name: 'mc_observe_sim',
        description: 'observe mock',
        mode: 'read',
        parameters: { type: 'object', properties: { snap: { type: 'string' } } },
        async execute(_args, exec) {
          exec.attachImages?.([
            {
              type: 'image',
              mimeType: 'image/png',
              base64: Buffer.from('FAKE_PNG_DATA_' + 'A'.repeat(256)).toString('base64'),
              altText: 'first-person-view',
            },
          ]);
          return { ok: true, nearby: ['iron_ore@2,64,1'] };
        },
      }),
    );
    scope.ctx.tools.register(
      defineTool({
        name: 'game_say',
        description: 'say in game',
        mode: 'write',
        parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
        async execute(args, exec) {
          exec.recordExternalSpeech({ channel: 'minecraft', text: args.text });
          exec.concludeTurn();
          return { sent: true };
        },
      }),
    );

    h.stub.setScript([
      // Turn 0: tool call (with image) + tool result + speak
      { text: '', toolCalls: [{ callId: 'c0', name: 'mc_observe_sim', arguments: {} }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 'c1', name: 'game_say', arguments: { text: '找到铁矿啦' } }], stopReason: 'tool_use' },
      // Turn 1: direct reply reusing Turn 0 prefix & history
      { text: '', toolCalls: [{ callId: 'c2', name: 'game_say', arguments: { text: '正在向东走' } }], stopReason: 'tool_use' },
      // Turn 2: continuation again
      { text: '', toolCalls: [{ callId: 'c3', name: 'game_say', arguments: { text: '已到位' } }], stopReason: 'tool_use' },
    ]);

    const t0 = await scope.enqueueTrigger(inWorldTrigger('回合0巡检'));
    assert.equal(t0.status, 'responded');
    h.clock.advance(5_000);

    dynamicTick = 'pos=2,64,0';
    memSnippets = ['[画像/偏好] 矿道不挖铜矿', '[画像/偏好] 主人喜欢火把插右边'];
    const t1 = await scope.enqueueTrigger(inWorldTrigger('回合1巡检'));
    assert.equal(t1.status, 'responded');
    h.clock.advance(5_000);

    const t2 = await scope.enqueueTrigger(inWorldTrigger('回合2巡检'));
    assert.equal(t2.status, 'responded');

    assert.equal(h.stub.requests.length, 4);
    const req0Tail = h.stub.requests[1].messages; // Turn 0 step 1
    const req1 = h.stub.requests[2].messages; // Turn 1 step 0
    const req2 = h.stub.requests[3].messages; // Turn 2 step 0

    // Turn 1 prefix matches Turn 0 request messages element-by-element up to req0Tail minus ephemeral image replacement!
    eq('Turn 1 preserves Turn 0 system message byte-identically', req1[0].content, req0Tail[0].content);
    assert.ok(req1.length > req0Tail.length, 'Turn 1 must append onto Turn 0 history');

    // Verify Turn 2 starts byte-identically to Turn 1
    for (let i = 0; i < req1.length; i += 1) {
      assert.deepEqual(req2[i], req1[i], `Turn 2 prefix mismatch at index ${i}`);
    }

    // Turn 1 contains Turn 0 tool output + image stripped marker, zero base64 payload
    const req1Joined = JSON.stringify(req1);
    assert.ok(req1Joined.includes('iron_ore@2,64,1'), 'Turn 1 keeps Turn 0 tool result');
    assert.ok(
      req1Joined.includes('[旧视觉帧已释放]') || req1Joined.includes('[历史视觉截图已归档]'),
      'Turn 1 strips image into archive note',
    );
    assert.equal(req1Joined.includes('RkFLRV9QTkdfREFUQV'), false, 'base64 image must not leak into next turn');

    // Also unit-verify sanitizeTurnMessagesForWindow directly replaces image parts and drops trailing unpaired tool calls
    const sanitizedDirect = sanitizeTurnMessagesForWindow([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'view' },
          { type: 'image', mimeType: 'image/png', base64: 'AAAA' },
        ],
      },
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ callId: 'unanswered-1', name: 'mc_observe', arguments: {} }],
      },
    ]);
    eq('Direct sanitizeTurnMessagesForWindow drops trailing unanswered toolCalls', sanitizedDirect.length, 1);
    assert.ok(String(sanitizedDirect[0].content).includes('[历史视觉截图已归档]'));

    // Check delta message in Turn 1 omits unchanged static-board and deduplicates old memory snippet
    const turn1Delta = req1.at(-1).content;
    assert.ok(turn1Delta.includes('[dynamic_context_delta]') && turn1Delta.includes('pos=2,64,0'));
    assert.equal(turn1Delta.includes('static-board'), false, 'unchanged provider omitted from delta');
    assert.ok(turn1Delta.includes('主人喜欢火把插右边'), 'new memory snippet emitted');
    assert.equal(turn1Delta.includes('矿道不挖铜矿'), false, 'seen memory snippet deduplicated');
  } finally {
    await h.destroy();
  }
});

await runCase('2. Desktop ui-user / peer isolation & invalidation on sessionKey or tools change', async () => {
  const h = await createPlayHarness(true);
  try {
    const { scope } = await h.attachEntity('小蓝鲸');
    scope.ctx.tools.register(
      defineTool({
        name: 'world_probe',
        description: 'probe world tool',
        mode: 'read',
        parameters: { type: 'object', properties: { tag: { type: 'string' } } },
        async execute(args) {
          return { secret: args.tag };
        },
      }),
    );
    scope.ctx.tools.register(
      defineTool({
        name: 'game_say',
        description: 'say',
        mode: 'write',
        parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
        async execute(args, exec) {
          exec.recordExternalSpeech({ channel: 'minecraft', text: args.text });
          exec.concludeTurn();
          return { ok: true };
        },
      }),
    );

    h.stub.setScript([
      { text: '', toolCalls: [{ callId: 'wp0', name: 'world_probe', arguments: { tag: 'WORLD_A_TOOL_SECRET' } }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 'w0', name: 'game_say', arguments: { text: '世界第一句' } }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 'u1', name: 'ui_say', arguments: { text: '桌面私聊' } }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 'w1', name: 'game_say', arguments: { text: '回到游戏' } }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 'wp2', name: 'world_probe', arguments: { tag: 'WORLD_B_TOOL_SECRET' } }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 'w2', name: 'game_say', arguments: { text: '新存档问候' } }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 'w3', name: 'game_say', arguments: { text: '新工具重建' } }], stopReason: 'tool_use' },
    ]);

    await scope.enqueueTrigger(inWorldTrigger('世界0', 'mc:world-A:bot1'));
    const uiRes = await scope.enqueueTrigger({ sourceKind: 'ui-user', content: 'DESKTOP_SECRET_NOTE' });
    assert.equal(uiRes.status, 'responded');

    // ui-user turn must not include play window history
    const uiReqText = JSON.stringify(h.stub.requests[2].messages);
    assert.equal(uiReqText.includes('WORLD_A_TOOL_SECRET'), false, 'ui-user turn isolated from play window');

    // Next in-world turn resumes world-A continuation and never sees DESKTOP_SECRET_NOTE
    await scope.enqueueTrigger(inWorldTrigger('世界1', 'mc:world-A:bot1'));
    const w1Text = JSON.stringify(h.stub.requests[3].messages);
    assert.ok(w1Text.includes('WORLD_A_TOOL_SECRET'), 'in-world turn resumes world-A window');
    assert.equal(w1Text.includes('DESKTOP_SECRET_NOTE'), false, 'desktop secret must not leak');

    // Switch playSessionKey -> must reset window cleanly
    await scope.enqueueTrigger(inWorldTrigger('新世界', 'mc:world-B:bot1'));
    const w2Text = JSON.stringify(h.stub.requests[4].messages);
    assert.equal(w2Text.includes('WORLD_A_TOOL_SECRET'), false, 'sessionKey change invalidates previous world window');

    // Register new visible tool -> toolsFingerprint changes -> must rebuild Turn 0 window
    scope.ctx.tools.register(
      defineTool({
        name: 'mc_extra_tool',
        description: 'extra',
        mode: 'read',
        parameters: { type: 'object', properties: {} },
        async execute() { return { ok: true }; },
      }),
    );
    await scope.enqueueTrigger(inWorldTrigger('工具变化', 'mc:world-B:bot1'));
    const w3Text = JSON.stringify(h.stub.requests[6].messages);
    assert.equal(w3Text.includes('WORLD_B_TOOL_SECRET'), false, 'toolsFingerprint change invalidates window');
  } finally {
    await h.destroy();
  }
});

await runCase('3. Tier-1 model-free ToolResultPruner trims old tool outputs while protecting latest 2 turns', async () => {
  const h = await createPlayHarness({
    enabled: true,
    softPruneTokens: 1_500,
    hardCompactTokens: 12_000,
    retainRecentTurnsForPrune: 2,
    pruneToolResultThresholdChars: 800,
    pruneHeadChars: 120,
    pruneTailChars: 120,
  });
  try {
    const { scope } = await h.attachEntity('吉米奈');
    const hugeBody = `HEAD_MARKER_${'X'.repeat(6000)}_TAIL_MARKER`;
    let turnNo = 0;

    scope.ctx.tools.register(
      defineTool({
        name: 'mc_scan',
        description: 'scan',
        mode: 'read',
        parameters: { type: 'object', properties: {} },
        async execute() {
          if (turnNo === 0) return { data: hugeBody };
          return { data: `RECENT_KEEP_${turnNo}_${'Y'.repeat(1000)}` };
        },
      }),
    );

    h.stub.setScript([
      { text: '', toolCalls: [{ callId: 't0', name: 'mc_scan', arguments: {} }], stopReason: 'tool_use' },
      { text: '第0步完成', toolCalls: [], stopReason: 'end_turn' },
      { text: '', toolCalls: [{ callId: 't1', name: 'mc_scan', arguments: {} }], stopReason: 'tool_use' },
      { text: '第1步完成', toolCalls: [], stopReason: 'end_turn' },
      { text: '', toolCalls: [{ callId: 't2', name: 'mc_scan', arguments: {} }], stopReason: 'tool_use' },
      { text: '第2步完成', toolCalls: [], stopReason: 'end_turn' },
      { text: '第3步无需压缩调用直接剪枝', toolCalls: [], stopReason: 'end_turn' },
    ]);

    turnNo = 0; await scope.enqueueTrigger(inWorldTrigger('t0'));
    turnNo = 1; await scope.enqueueTrigger(inWorldTrigger('t1'));
    turnNo = 2; await scope.enqueueTrigger(inWorldTrigger('t2'));
    turnNo = 3; await scope.enqueueTrigger(inWorldTrigger('t3'));

    // 2 calls per turn for turns 0..2 + 1 call for turn 3 = 7 total (0 compaction LLM calls!)
    eq('Tier-1 prune incurs 0 extra compaction LLM calls', h.stub.requests.length, 7);

    const req3Joined = JSON.stringify(h.stub.requests[6].messages);
    assert.ok(req3Joined.includes('较早工具输出已按上下文预算裁剪'), 'turn 0 oversized tool output pruned');
    assert.ok(req3Joined.includes('HEAD_MARKER_') && req3Joined.includes('_TAIL_MARKER'), 'head & tail retained');
    assert.ok(req3Joined.includes(`RECENT_KEEP_1_${'Y'.repeat(1000)}`), 'turn 1 within recent=2 is NOT pruned');
    assert.ok(req3Joined.includes(`RECENT_KEEP_2_${'Y'.repeat(1000)}`), 'turn 2 within recent=2 is NOT pruned');
  } finally {
    await h.destroy();
  }
});

await runCase('4. Tier-2 prefix-reusing compaction rolls over at maxTurns and seeds <compacted-summary>', async () => {
  const h = await createPlayHarness({
    enabled: true,
    maxTurns: 3,
  });
  try {
    const { scope } = await h.attachEntity('吉米奈');
    scope.ctx.tools.register(
      defineTool({
        name: 'mc_probe_hist',
        description: 'probe',
        mode: 'read',
        parameters: { type: 'object', properties: {} },
        async execute() {
          return { detail: 'OLD_COMPACTED_TOOL_DETAIL_999' };
        },
      }),
    );
    scope.ctx.tools.register(
      defineTool({
        name: 'game_say',
        description: 'say',
        mode: 'write',
        parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
        async execute(args, exec) {
          exec.recordExternalSpeech({ channel: 'minecraft', text: args.text });
          exec.concludeTurn();
          return { ok: true };
        },
      }),
    );

    h.stub.setScript([
      // Turn 0
      { text: '', toolCalls: [{ callId: 'p0', name: 'mc_probe_hist', arguments: {} }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 'a0', name: 'game_say', arguments: { text: '矿点在东边100,64,-20' } }], stopReason: 'tool_use' },
      // Turn 1 & 2
      { text: '', toolCalls: [{ callId: 'a1', name: 'game_say', arguments: { text: '已放熔炉烧铁' } }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 'a2', name: 'game_say', arguments: { text: '跳过铜矿只采铁' } }], stopReason: 'tool_use' },
      // Compaction auxiliary call triggered at Turn 3 start
      { text: '## 当前目标与玩家约定\n- 东边(100,64,-20)只采铁绕铜\n\n## 同伴协作与待办下一步\n- 继续收铁矿', toolCalls: [], stopReason: 'end_turn' },
      // Fresh Turn 3 step 0
      { text: '', toolCalls: [{ callId: 'a3', name: 'game_say', arguments: { text: '检查点已接续' } }], stopReason: 'tool_use' },
    ]);

    await scope.enqueueTrigger(inWorldTrigger('第一轮'));
    await scope.enqueueTrigger(inWorldTrigger('第二轮'));
    await scope.enqueueTrigger(inWorldTrigger('第三轮'));

    const beforeTurn3Req0 = h.stub.requests[3].messages;
    const beforeTurn3Tools = h.stub.requests[3].tools;

    await scope.enqueueTrigger(inWorldTrigger('第四轮触发压缩'));

    eq('Compaction adds 1 auxiliary call + 1 Turn 3 call', h.stub.requests.length, 6);
    const compactReq = h.stub.requests[4];
    const freshTurn3Req = h.stub.requests[5];

    eq('Compaction disables tools via toolChoice=none', compactReq.toolChoice, 'none');
    assert.deepEqual(compactReq.tools, beforeTurn3Tools, 'Compaction reuses identical tool schemas for KV cache');
    assert.equal(compactReq.messages[0].content, beforeTurn3Req0[0].content, 'Compaction reuses system prefix');
    assert.ok(JSON.stringify(compactReq.messages).includes('OLD_COMPACTED_TOOL_DETAIL_999'), 'Compaction sees full prior window history');
    assert.ok(compactReq.messages.at(-1).content.includes('当前游玩窗口已达到压缩边界'), 'Compaction appends instruction at tail');

    const freshText = JSON.stringify(freshTurn3Req.messages);
    assert.ok(freshText.includes('<compacted-summary>'), 'Fresh window carries compacted summary checkpoint');
    assert.ok(freshText.includes('东边(100,64,-20)只采铁绕铜'), 'Fresh window retains compacted facts');
    assert.equal(freshText.includes('OLD_COMPACTED_TOOL_DETAIL_999'), false, 'Old compacted tool history replaced by checkpoint');
  } finally {
    await h.destroy();
  }
});

await runCase('5. Tier-2 compaction falls back to deterministic summary if compaction LLM call fails', async () => {
  const h = await createPlayHarness({
    enabled: true,
    maxTurns: 2,
  });
  try {
    const { scope } = await h.attachEntity('DeepSeek');
    h.stub.setScript([
      { text: '首轮记录东侧河岸有铁矿', toolCalls: [], stopReason: 'end_turn' },
      { text: '二轮准备过去开采', toolCalls: [], stopReason: 'end_turn' },
      // Turn 2 proceeds seamlessly with deterministic fallback summary after compaction fails
      { text: '兜底压缩后继续', toolCalls: [], stopReason: 'end_turn' },
    ]);

    await scope.enqueueTrigger(inWorldTrigger('t0'));
    await scope.enqueueTrigger(inWorldTrigger('t1'));
    h.stub.armTemporaryFailure('upstream 502 compaction failure');
    const t2 = await scope.enqueueTrigger(inWorldTrigger('t2'));
    assert.equal(t2.status, 'silent');

    const turn2Text = JSON.stringify(h.stub.requests[3].messages);
    assert.ok(turn2Text.includes('<compacted-summary>'), 'Fallback checkpoint injected');
    assert.ok(turn2Text.includes('首轮记录东侧河岸有铁矿'), 'Fallback extracts recent turn excerpt');
    assert.ok(h.runnerErrors.some((e) => e.ctx === 'play-session-compaction'), 'Error reported cleanly via onError');
  } finally {
    await h.destroy();
  }
});

await runCase('6. Tool pipeline spill guard trims >24k non-vfs_read results and preserves vfs_read', async () => {
  const direct = truncateOversizedToolResult('A'.repeat(30_000));
  assert.ok(direct.length < DEFAULT_MAX_TOOL_RESULT_CHARS);
  assert.ok(direct.includes('工具输出过长，已省略中间'));

  const h = await createPlayHarness(false);
  try {
    const { scope } = await h.attachEntity('工具检查员');
    const big = `START_${'Z'.repeat(29_000)}_END`;
    scope.ctx.tools.register(
      defineTool({
        name: 'big_probe',
        description: 'returns >24k chars',
        mode: 'read',
        parameters: { type: 'object', properties: {} },
        async execute() { return { payload: big }; },
      }),
    );
    scope.ctx.tools.register(
      defineTool({
        name: 'vfs_read',
        description: 'vfs read exempt from default cap',
        mode: 'read',
        parameters: { type: 'object', properties: {} },
        async execute() { return big; },
        render(_a, v) { return String(v); },
      }),
    );

    h.stub.setScript([
      {
        text: '',
        toolCalls: [
          { callId: 'b1', name: 'big_probe', arguments: {} },
          { callId: 'b2', name: 'vfs_read', arguments: {} },
        ],
        stopReason: 'tool_use',
      },
      { text: 'ok', toolCalls: [], stopReason: 'end_turn' },
    ]);

    await scope.enqueueTrigger({ sourceKind: 'ui-user', content: 'run big tools' });
    const step1Msgs = h.stub.requests[1].messages;
    const probeToolMsg = step1Msgs.find((m) => m.role === 'tool' && m.name === 'big_probe');
    const vfsToolMsg = step1Msgs.find((m) => m.role === 'tool' && m.name === 'vfs_read');

    assert.ok(probeToolMsg.content.length <= DEFAULT_MAX_TOOL_RESULT_CHARS);
    assert.ok(probeToolMsg.content.includes('工具输出过长，已省略中间'));
    eq('vfs_read output preserved past 24k guard', vfsToolMsg.content.length, big.length);
  } finally {
    await h.destroy();
  }
});

await runCase('7. Default softPruneTokens=null keeps historical tool outputs byte-identical across turns', async () => {
  eq('DEFAULT_PLAY_SESSION_WINDOW_CONFIG.softPruneTokens is null', DEFAULT_PLAY_SESSION_WINDOW_CONFIG.softPruneTokens, null);
  eq('DEFAULT_PLAY_SESSION_WINDOW_CONFIG.maxTurns is 50', DEFAULT_PLAY_SESSION_WINDOW_CONFIG.maxTurns, 50);
  eq('DEFAULT_PLAY_SESSION_WINDOW_CONFIG.hardCompactTokens is 80000', DEFAULT_PLAY_SESSION_WINDOW_CONFIG.hardCompactTokens, 80_000);

  const h = await createPlayHarness({ enabled: true, maxTurns: 12 });
  try {
    const { scope } = await h.attachEntity('吉米奈');
    const largeToolPayload = `TOOL_KEEP_${'K'.repeat(2400)}_END`;
    scope.ctx.tools.register(
      defineTool({
        name: 'mc_scan_keep',
        description: 'returns large immutable result',
        mode: 'read',
        parameters: { type: 'object', properties: {} },
        async execute() {
          return { data: largeToolPayload };
        },
      }),
    );

    h.stub.setScript([
      { text: '', toolCalls: [{ callId: 'k0', name: 'mc_scan_keep', arguments: {} }], stopReason: 'tool_use' },
      { text: '第0步完成', toolCalls: [], stopReason: 'end_turn' },
      { text: '第1步继续', toolCalls: [], stopReason: 'end_turn' },
      { text: '第2步继续', toolCalls: [], stopReason: 'end_turn' },
      { text: '第3步继续', toolCalls: [], stopReason: 'end_turn' },
    ]);

    await scope.enqueueTrigger(inWorldTrigger('k0'));
    await scope.enqueueTrigger(inWorldTrigger('k1'));
    await scope.enqueueTrigger(inWorldTrigger('k2'));
    await scope.enqueueTrigger(inWorldTrigger('k3'));

    eq('No Tier-1 compaction calls needed', h.stub.requests.length, 5);
    const req1Msgs = h.stub.requests[2].messages;
    const req3Msgs = h.stub.requests[4].messages;
    for (let i = 0; i < req1Msgs.length; i += 1) {
      assert.deepEqual(req3Msgs[i], req1Msgs[i], `Prefix byte-identical at index ${i}`);
    }
    const req3Joined = JSON.stringify(req3Msgs);
    assert.ok(req3Joined.includes(largeToolPayload), 'Large tool result remains intact');
    assert.equal(req3Joined.includes('较早工具输出已按上下文预算裁剪'), false, 'Default config never mutates history');
  } finally {
    await h.destroy();
  }
});

await runCase('8. Line-level diffDynamicProviderText & live PlaySessionWindow cross-turn/intra-turn deltas', async () => {
  // 8a. Unit tests for diffDynamicProviderText
  const staticGuide = '- 可用实时能力（mc_run_behavior）：' + 'dig_blocks、place_blocks、'.repeat(12);
  const staticCheats = '- 常用行动参数速查：' + 'mc_observe({ includeGrid: true })；'.repeat(10);
  const wvPrev = [
    '### Minecraft 当前世界视野（角色：Jiminai）',
    '- 运行状态：空闲待命',
    '- 自身状态：血量正常｜位置 (10, 64, 10)',
    '- 行动队列进度：第 1/2 步',
    staticGuide,
    staticCheats,
  ].join('\n');
  const wvNext = [
    '### Minecraft 当前世界视野（角色：Jiminai）',
    '- 运行状态：空闲待命',
    '- 自身状态：血量正常｜位置 (12, 64, 10)',
    staticGuide,
    staticCheats,
  ].join('\n');
  const wvDiff = diffDynamicProviderText(wvPrev, wvNext);
  assert.ok(wvDiff !== null && wvDiff.includes('（增量更新；未列出条目与上文一致）'));
  assert.ok(wvDiff.includes('- 自身状态：血量正常｜位置 (12, 64, 10)'));
  assert.ok(wvDiff.includes('- 行动队列进度：（已无/已清除）'));
  assert.equal(wvDiff.includes('可用实时能力'), false, 'unchanged static capabilities omitted');
  assert.equal(wvDiff.includes('常用行动参数速查'), false, 'unchanged cheatsheet omitted');

  // 8b. Numbered action log rows emit only newly appended #N rows and never emit cleared markers when #1 scrolls off
  const actPrev = [
    '[近期游玩行动记录]（回答用户或回顾刚才行动时可优先参考；翻更早记录请调 play_read_action_log）',
    '- #1 (12-20 15:24) [dig_blocks] 沿东边阶梯矿道清理圆石×10 寻找裸露铁矿石（completed）',
    '- #2 (12-20 15:24) [place_torches] 在东北侧暗角岩石上安全插好 1 支火把保持照明（completed）',
    '- #3 (12-20 15:24) [chat] 公屏发言：我顺着亮光往东继续开凿一段矿道试试看，你在背后帮我留意脚下（info）',
    '- #4 (12-20 15:24) [follow_player] 跟随同伴到位并保持安全距离观察前方水洞情况，随时准备补火把（completed）',
    '当前最新行动序号：4',
  ].join('\n');
  const actNext = [
    '[近期游玩行动记录]（回答用户或回顾刚才行动时可优先参考；翻更早记录请调 play_read_action_log）',
    '- #2 (12-20 15:24) [place_torches] 在东北侧暗角岩石上安全插好 1 支火把保持照明（completed）',
    '- #3 (12-20 15:24) [chat] 公屏发言：我顺着亮光往东继续开凿一段矿道试试看，你在背后帮我留意脚下（info）',
    '- #4 (12-20 15:24) [follow_player] 跟随同伴到位并保持安全距离观察前方水洞情况，随时准备补火把（completed）',
    '- #5 (12-20 15:25) [dig_blocks] 挖到铁矿石×4 并顺手拾取地面掉落粗铁（completed）',
    '当前最新行动序号：5',
  ].join('\n');
  const actDiff = diffDynamicProviderText(actPrev, actNext);
  assert.ok(actDiff !== null && actDiff.includes('- #5 (12-20 15:25) [dig_blocks] 挖到铁矿石×4'));
  assert.ok(actDiff.includes('当前最新行动序号：5'));
  assert.equal(actDiff.includes('- #2'), false, 'existing action #2 omitted');
  assert.equal(actDiff.includes('（已无/已清除）'), false, 'scrolled action #1 must not emit cleared marker');

  // 8c. Live Play Session Window cross-turn + intra-turn Step 1 delta
  const h = await createPlayHarness(true);
  try {
    const { scope } = await h.attachEntity('吉米奈');
    let posText = '位置 (10, 64, 10)';
    let extraBullet = '- 行动队列进度：第 1/2 步';
    scope.ctx.prompts.context({
      name: 'mc-world-view',
      order: 38,
      loops: ['main'],
      render: () =>
        [
          '### Minecraft 当前世界视野（角色：Jiminai）',
          '- 运行状态：空闲待命',
          `- 自身状态：${posText}`,
          ...(extraBullet ? [extraBullet] : []),
          staticGuide,
          staticCheats,
        ].join('\n'),
    });

    scope.ctx.tools.register(
      defineTool({
        name: 'probe_step',
        description: 'step tool',
        mode: 'read',
        parameters: { type: 'object', properties: {} },
        async execute() {
          posText = '位置 (15, 64, 10)';
          return { moved: true };
        },
      }),
    );

    h.stub.setScript([
      { text: 'Turn 0 done', toolCalls: [], stopReason: 'end_turn' },
      { text: '', toolCalls: [{ callId: 'p1', name: 'probe_step', arguments: {} }], stopReason: 'tool_use' },
      { text: 'Turn 1 done', toolCalls: [], stopReason: 'end_turn' },
    ]);

    await scope.enqueueTrigger(inWorldTrigger('t0'));
    posText = '位置 (12, 64, 10)';
    extraBullet = '';
    await scope.enqueueTrigger(inWorldTrigger('t1'));

    const turn1Step0Delta = h.stub.requests[1].messages.at(-1).content;
    assert.ok(turn1Step0Delta.includes('位置 (12, 64, 10)'), 'cross-turn emits changed line');
    assert.ok(turn1Step0Delta.includes('- 行动队列进度：（已无/已清除）'), 'cross-turn emits disappeared key marker');
    assert.equal(turn1Step0Delta.includes('常用行动参数速查'), false, 'cross-turn omits unchanged cheatsheet');

    const turn1Step1Delta = h.stub.requests[2].messages.at(-1).content;
    assert.ok(turn1Step1Delta.includes('[dynamic_context_delta]'));
    assert.ok(turn1Step1Delta.includes('位置 (15, 64, 10)'), 'intra-turn Step 1 emits changed line');
    assert.equal(turn1Step1Delta.includes('可用实时能力'), false, 'intra-turn Step 1 omits unchanged capabilities');
  } finally {
    await h.destroy();
  }
});

await runCase('9. Memory delta throttling keeps [画像/偏好] on observation turns and caps story snippets to 2 on human player chat', async () => {
  const h = await createPlayHarness(true);
  try {
    const { scope } = await h.attachEntity('大肥鱼');
    let snippets = ['[画像/偏好] 初始偏好A'];
    scope.ctx.on('prompt/assemble', (state) => {
      state.memorySnippets = [...snippets];
      return state;
    });

    h.stub.setScript([
      { text: 'turn0', toolCalls: [], stopReason: 'end_turn' },
      { text: 'turn1', toolCalls: [], stopReason: 'end_turn' },
      { text: 'turn2', toolCalls: [], stopReason: 'end_turn' },
      { text: 'turn3', toolCalls: [], stopReason: 'end_turn' },
    ]);

    await scope.enqueueTrigger(inWorldTrigger('初始巡检'));

    // Routine observation continuation: emits unseen profile, suppresses story snippets without marking them seen
    snippets = [
      '[画像/偏好] 初始偏好A',
      '[画像/偏好] 矿道优先找铁矿',
      '[相关回忆/story/coop · id=1] 昨晚一起挖山',
      '[相关回忆/story/crisis · id=2] 矿洞躲僵尸',
      '[相关回忆/story/life · id=3] 河岸盖小屋',
    ];
    await scope.enqueueTrigger(inWorldTrigger('常规观察继续'));
    const t1Delta = h.stub.requests[1].messages.at(-1).content;
    assert.ok(t1Delta.includes('矿道优先找铁矿'), 'profile snippet emitted on observation turn');
    assert.equal(t1Delta.includes('昨晚一起挖山'), false, 'non-profile story suppressed on routine observation');
    assert.equal(t1Delta.includes('矿洞躲僵尸'), false);
    assert.equal(t1Delta.includes('河岸盖小屋'), false);

    // Human player external chat: emits up to 2 previously suppressed story snippets
    const humanTrigger = {
      sourceKind: 'external',
      sourceActorId: 'IriskaDev',
      content: '[Minecraft 聊天] IriskaDev 说：你们挖到哪啦',
      allowSilence: true,
      meta: {
        inWorldSession: true,
        playSessionKey: 'mc:world-1:bot-1',
        includeRecentChat: false,
        includeRecentPlayDialogue: true,
        isHumanPlayerTrigger: true,
      },
    };
    await scope.enqueueTrigger(humanTrigger);
    const t2Delta = h.stub.requests[2].messages.at(-1).content;
    assert.ok(t2Delta.includes('昨晚一起挖山'), 'first unseen story emitted on human player turn');
    assert.ok(t2Delta.includes('矿洞躲僵尸'), 'second unseen story emitted on human player turn');
    assert.equal(t2Delta.includes('河岸盖小屋'), false, 'capped at 2 non-profile snippets per human turn');

    // Second human player external chat emits the 3rd snippet (which was not marked seen earlier)
    await scope.enqueueTrigger(humanTrigger);
    const t3Delta = h.stub.requests[3].messages.at(-1).content;
    assert.ok(t3Delta.includes('河岸盖小屋'), 'remaining 3rd story snippet still eligible on next human turn');
    assert.equal(t3Delta.includes('昨晚一起挖山'), false, 'already seen story snippet deduplicated');
  } finally {
    await h.destroy();
  }
});

summary('PlaySessionWindowPhase2');
process.exit(exitCodeForFailures());
