/**
 * MK21 — A2.1 游戏内短时双向记忆通道（`play_event` + `[recent_play_dialogue]`）与桌面 `chat` 隔离验证：
 *
 *   1. 游戏内 `external` 玩家消息与实体经渠道工具（`game_say`）回复成对写入 `play_event`，
 *      包括允许静默回合（`stay_silent`）下仍持久化玩家外聊与 `midTurnInbox` 步间吸收的 `external` 消息；
 *   2. 后续游戏内 `external` / `observation` 回合由 `@wisp/play` `enrichInWorldTriggerMeta` 自动注入
 *      `inWorldSession: true`、`includeRecentChat: false`、`includeRecentPlayDialogue: true`，
 *      严格按时间顺序注入 `[recent_play_dialogue]`，绝不读取/泄漏桌面 `[recent_dialogue]`；
 *   3. 桌面 `ui-user` 回合（无论离场还是在场）仅读取 `chat` 历史并注入 `[recent_dialogue]`，
 *      绝不读取/泄漏游戏内 `[recent_play_dialogue]` 或 `play_event` 内容；
 *   4. 离线（离场后）非 `ui-user` 触发不再注入 `inWorldSession` / `includeRecentPlayDialogue`。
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
const { WorldNotesStore } = await import(distUrl('play/world-notes.js'));
const playMod = await import(distUrl('builtin-plugins/play/index.js'));
const playPlugin = playMod.default;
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

async function createIsolatedHarness() {
  const dataDir = await mkdtemp(join(tmpdir(), 'wisp-mk21-'));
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
    personaFingerprint: `sha256:${'c'.repeat(64)}`,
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

  let broker = null;
  host.rootCtx.plugin(memoryPlugin);
  host.rootCtx.plugin(silencePlugin);
  host.rootCtx.plugin(uiChannelPlugin);
  const playFiber = host.rootCtx.plugin(playPlugin, {
    dataDir,
    now: () => clock.wallNow(),
    worldNotesStore,
    autonomy: { enabled: false },
    onBrokerReady: (b) => {
      broker = b;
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
          'IDENTITY.md': `我是${displayName}，负责测试双通道记忆隔离。`,
          'CONDUCT.md': '如实区分桌面对话与世界内交互。',
          'SPEECH_STYLE.md': '自然简洁。',
          'RELATIONSHIPS.md': '用户是长期伙伴。',
        },
        fingerprint: `sha256:${'c'.repeat(64)}`,
        bytes: {
          'IDENTITY.md': 60,
          'CONDUCT.md': 45,
          'SPEECH_STYLE.md': 15,
          'RELATIONSHIPS.md': 30,
        },
      },
      config: {
        schemaVersion: 1,
        id: entityId,
        displayName,
        createdAt: '2026-12-05T00:00:00.000Z',
        updatedAt: '2026-12-05T00:00:00.000Z',
        configVersion: 1,
        persona: { dir: 'persona', fingerprint: `sha256:${'c'.repeat(64)}` },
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
        flags: { memory: 'full', idle: false },
      },
    });
    return { entityId, scope, memory };
  }

  return {
    dataDir,
    clock,
    stub,
    scheduler,
    host,
    tools,
    prompts,
    runner,
    broker,
    attachEntity,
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

console.log('\n=== MK21 · A2.1 游戏内双向对话通道与桌面 chat 隔离 ===\n');

await runCase('1. external 玩家对话成对写 play_event（含静默回合与 midTurnInbox）且按序注入 [recent_play_dialogue]，桌面 chat 与游戏通道互不泄漏', async () => {
  const h = await createIsolatedHarness();
  try {
    const liveBodies = new Map();
    const adapter = {
      gameId: 'harbor-world',
      pluginId: 'wisp-plugin-harbor',
      displayName: 'Harbor World',
      addressSchema: {
        type: 'object',
        properties: { host: { type: 'string', minLength: 1 } },
        required: ['host'],
        additionalProperties: false,
      },
      identitySchema: {
        type: 'object',
        properties: { username: { type: 'string', minLength: 1 } },
        required: ['username'],
        additionalProperties: false,
      },
      identityUsernameOnly: true,
      speechChannel: { channel: 'harbor-chat', toolName: 'game_say' },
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
    };
    h.host.rootCtx.play.registerGame(adapter);
    h.host.rootCtx.tools.register(
      defineTool({
        name: 'game_say',
        description: '在游戏世界内公开发言。',
        mode: 'write',
        loops: ['main'],
        parameters: {
          type: 'object',
          properties: { text: { type: 'string', minLength: 1 } },
          required: ['text'],
          additionalProperties: false,
        },
        execute(args, exec) {
          exec.recordExternalSpeech({ channel: 'harbor-chat', text: args.text });
          exec.concludeTurn();
          return { ok: true, text: args.text };
        },
      }),
    );
    h.host.rootCtx.tools.register(
      defineTool({
        name: 'probe_sensor',
        description: '读取当前感知缓存（不结束回合）。',
        mode: 'read',
        loops: ['main'],
        parameters: {
          type: 'object',
          properties: {},
          additionalProperties: false,
        },
        execute() {
          return { ok: true, status: 'nominal' };
        },
      }),
    );

    await h.host.control.dispatch('play.user-accounts.set', {
      pluginId: adapter.pluginId,
      account: 'CaptainUser',
    });

    const { entityId, scope, memory } = await h.attachEntity('海鸥伙伴');

    // (1) 入场前先发生一段桌面私聊（写入 chat 通道）
    h.stub.setScript([
      {
        text: '',
        toolCalls: [{ callId: 'ui-pre-1', name: 'ui_say', arguments: { text: '桌面私聊回复：SECRET_UI_REPLY_01' } }],
        stopReason: 'tool_use',
      },
    ]);
    await scope.enqueueTrigger({
      sourceKind: 'ui-user',
      sourceActorId: 'user-desktop',
      content: '桌面私聊秘密：SECRET_UI_PROMPT_01',
      createdAtMs: h.clock.wallNow(),
    });
    h.clock.advance(1_000);

    // 加入世界
    const joinRes = await h.broker.joinByAddress(entityId, {
      pluginId: adapter.pluginId,
      address: { host: 'harbor.local' },
      identity: { username: 'ExplorerOne' },
    });
    eq('成功进入模拟世界', joinRes.ok, true);

    // 观察 enrichInWorldTriggerMeta 注入的元信息
    const metaSnapshots = [];
    const unsubMeta = scope.ctx.on('prompt/assemble', (state) => {
      metaSnapshots.push({
        sourceKind: state.trigger.sourceKind,
        inWorldSession: state.trigger.meta['inWorldSession'],
        includeRecentChat: state.trigger.meta['includeRecentChat'],
        includeRecentPlayDialogue: state.trigger.meta['includeRecentPlayDialogue'],
      });
      return state;
    });

    // (2) 第一轮世界内 external 玩家提问 -> 实体通过 game_say 回复
    const t1Ms = h.clock.wallNow() + 1_000;
    h.clock.advance(1_000);
    h.stub.setScript([
      {
        text: '',
        toolCalls: [{ callId: 'gs-1', name: 'game_say', arguments: { text: '好的，我先去北侧仓库清点补给！' } }],
        stopReason: 'tool_use',
      },
    ]);
    const ext1Outcome = await scope.enqueueTrigger({
      eventId: 'evt-play-1',
      sourceKind: 'external',
      sourceActorId: 'CaptainUser',
      content: '先去北侧仓库看看有什么补给？',
      allowSilence: true,
      createdAtMs: t1Ms,
    });
    eq('第一轮游戏内发言成功', ext1Outcome.status, 'responded');
    eq('第一轮 game_say 不输出桌面文本', ext1Outcome.text, null);

    // 校验 prompt 不含桌面 [recent_dialogue]
    const req1Text = h.stub.requests.at(-1).messages.map((m) => m.content).join('\n');
    eq('第一轮游戏内 external 不含 [recent_dialogue]', req1Text.includes('[recent_dialogue]'), false);
    eq('第一轮游戏内 external 不泄漏桌面私聊内容', req1Text.includes('SECRET_UI_PROMPT_01'), false);

    // 校验 play_event 已成对写入（user + assistant），chat 通道仅保留桌面私聊 2 条
    const playTurnsAfter1 = await memory.readRecent(20, { kinds: ['play_event'] });
    eq('第一轮后 play_event 写入 2 条（玩家问 + 实体答）', playTurnsAfter1.length, 2);
    eq('play_event[0] 最新条为 assistant', playTurnsAfter1[0].role, 'assistant');
    assert.ok(playTurnsAfter1[0].content.includes('我先去北侧仓库清点补给'), playTurnsAfter1[0].content);
    eq('play_event[1] 较早条为 user', playTurnsAfter1[1].role, 'user');
    assert.ok(playTurnsAfter1[1].content.includes('CaptainUser: 先去北侧仓库看看有什么补给？'), playTurnsAfter1[1].content);
    eq('chat 通道仍严格只有 2 条', (await memory.readRecent(20, { kinds: ['chat'] })).length, 2);

    // (3) 第二轮：allowSilence=true 的 external 玩家消息 + 实体选择 stay_silent
    //     玩家消息仍必须写入 play_event，不得写入 assistant 空回复
    const t2Ms = h.clock.wallNow() + 2_000;
    h.clock.advance(2_000);
    h.stub.setScript([
      {
        text: '（点头记住这句嘱咐，暂不出声打断。）',
        toolCalls: [{ callId: 'sil-2', name: 'stay_silent', arguments: { reason: 'noted' } }],
        stopReason: 'tool_use',
      },
    ]);
    const reqIdxBefore2 = h.stub.requests.length;
    const ext2Outcome = await scope.enqueueTrigger({
      eventId: 'evt-play-2',
      sourceKind: 'external',
      sourceActorId: 'CaptainUser',
      content: '清点完记得顺手把灯塔燃料加满。',
      allowSilence: true,
      createdAtMs: t2Ms,
    });
    eq('第二轮允许静默返回 silent', ext2Outcome.status, 'silent');
    const req2Text = h.stub.requests[reqIdxBefore2].messages.map((m) => m.content).join('\n');
    assert.ok(req2Text.includes('[recent_play_dialogue]'), '第二轮必须注入 [recent_play_dialogue]');
    assert.ok(req2Text.includes('先去北侧仓库看看有什么补给？'), '第二轮应看到第一轮玩家消息');
    assert.ok(req2Text.includes('我先去北侧仓库清点补给'), '第二轮应看到第一轮实体回复');
    eq('第二轮绝不注入 [recent_dialogue]', req2Text.includes('[recent_dialogue]'), false);

    const playTurnsAfter2 = await memory.readRecent(20, { kinds: ['play_event'] });
    eq('静默回合后玩家输入仍写入 play_event（共 3 条）', playTurnsAfter2.length, 3);
    eq('第 3 条为玩家静默前发言', playTurnsAfter2[0].role, 'user');
    assert.ok(playTurnsAfter2[0].content.includes('灯塔燃料加满'));

    // (4) 第三轮：在途 observation 期间通过 midTurnInbox 吸收 external 玩家消息并回复，验证双写落库与时间正序
    const t3ObsMs = h.clock.wallNow() + 2_000;
    const t3MidMs = t3ObsMs + 100;
    h.clock.advance(2_000);
    const barrier = h.stub.armBarrier();
    h.stub.setScript([
      {
        text: '',
        toolCalls: [{ callId: 'pb-step0', name: 'probe_sensor', arguments: {} }],
        stopReason: 'tool_use',
      },
      {
        text: '',
        toolCalls: [{ callId: 'gs-3', name: 'game_say', arguments: { text: '收到！燃料和仓库都一起办妥。' } }],
        stopReason: 'tool_use',
      },
    ]);

    const obsTurnPromise = scope.enqueueTrigger({
      eventId: 'evt-obs-3',
      sourceKind: 'observation',
      sourceActorId: null,
      content: '传感器提示仓库库存已更新',
      allowSilence: true,
      createdAtMs: t3ObsMs,
    });
    await waitUntil(() => h.stub.inFlightCount === 1, 5000, 'obs turn enter stub');

    // 在 observation 第一步完成前投递一条 external 玩家消息进 midTurnInbox
    const midTurnExtPromise = scope.enqueueTrigger({
      eventId: 'evt-play-mid-3',
      sourceKind: 'external',
      sourceActorId: 'CaptainUser',
      content: '顺便把南门备用绳索也带上！',
      allowSilence: true,
      createdAtMs: t3MidMs,
    });

    barrier.release();
    const [obsRes, midRes] = await Promise.all([obsTurnPromise, midTurnExtPromise]);
    eq('observation 吸收 midTurnInbox 后成功回复', obsRes.status, 'responded');
    eq('midTurnInbox external 随同一回合合并提交', midRes.turnId, obsRes.turnId);

    const playTurnsAfter3 = await memory.readRecent(20, { kinds: ['play_event'] });
    eq('midTurnInbox 吸收消息与回复均落入 play_event（共 5 条）', playTurnsAfter3.length, 5);
    assert.ok(
      playTurnsAfter3.some((t) => t.role === 'user' && t.content.includes('南门备用绳索')),
      'midTurnInbox absorbed external 必须持久化到 play_event',
    );
    assert.ok(
      playTurnsAfter3.some((t) => t.role === 'assistant' && t.content.includes('燃料和仓库都一起办妥')),
      '实体针对 midTurnInbox 的 game_say 回复必须持久化到 play_event',
    );

    // (5) 第四轮：再发起游戏内 observation，校验 [recent_play_dialogue] 严格按时间从旧到新排列
    h.clock.advance(2_000);
    const reqIdxBefore4 = h.stub.requests.length;
    h.stub.setScript([
      {
        text: '',
        toolCalls: [{ callId: 'sil-4', name: 'stay_silent', arguments: { reason: 'check_order' } }],
        stopReason: 'tool_use',
      },
    ]);
    await scope.enqueueTrigger({
      eventId: 'evt-obs-4',
      sourceKind: 'observation',
      sourceActorId: null,
      content: '回到主甲板等待指令',
      allowSilence: true,
      createdAtMs: h.clock.wallNow(),
    });
    const req4Messages = h.stub.requests[reqIdxBefore4].messages;
    const playBlock = req4Messages.find(
      (m) => typeof m.content === 'string' && m.content.includes('[recent_play_dialogue]'),
    )?.content;
    assert.ok(typeof playBlock === 'string', 'observation 必须注入 [recent_play_dialogue]');
    const idx1 = playBlock.indexOf('先去北侧仓库看看有什么补给？');
    const idx2 = playBlock.indexOf('我先去北侧仓库清点补给');
    const idx3 = playBlock.indexOf('灯塔燃料加满');
    const idx4 = playBlock.indexOf('南门备用绳索');
    const idx5 = playBlock.indexOf('燃料和仓库都一起办妥');
    assert.ok(
      idx1 >= 0 && idx1 < idx2 && idx2 < idx3 && idx3 < idx4 && idx4 < idx5,
      `[recent_play_dialogue] 必须严格按时间正序排列：\n${playBlock}`,
    );
    eq('不生成重复 "- 玩家：CaptainUser:" 前缀', playBlock.includes('玩家：CaptainUser'), false);
    assert.ok(playBlock.includes('- CaptainUser: 先去北侧仓库看看有什么补给？'), playBlock);
    const req4Joined = req4Messages.map((m) => m.content).join('\n');
    eq('observation 绝不注入 [recent_dialogue]', req4Joined.includes('[recent_dialogue]'), false);
    eq('observation 绝不泄漏桌面私聊词', req4Joined.includes('SECRET_UI_PROMPT_01'), false);

    // (6) 在场期间桌面 ui-user 对话：只见 chat 历史，绝不见 [recent_play_dialogue] 或游戏对话
    h.clock.advance(1_000);
    const reqIdxBeforeUiInWorld = h.stub.requests.length;
    h.stub.setScript([
      {
        text: '',
        toolCalls: [{ callId: 'ui-inworld-1', name: 'ui_say', arguments: { text: '桌面这边一切正常！' } }],
        stopReason: 'tool_use',
      },
    ]);
    const uiInWorldRes = await scope.enqueueTrigger({
      eventId: 'evt-ui-inworld',
      sourceKind: 'ui-user',
      sourceActorId: 'user-desktop',
      content: '桌面窗口还能看到之前的私聊吗？',
      createdAtMs: h.clock.wallNow(),
    });
    eq('在场桌面 ui-user 正常回复', uiInWorldRes.text, '桌面这边一切正常！');
    const uiReqJoined = h.stub.requests[reqIdxBeforeUiInWorld].messages.map((m) => m.content).join('\n');
    assert.ok(uiReqJoined.includes('[recent_dialogue]'), '桌面 ui-user 必须正常注入 [recent_dialogue]');
    assert.ok(uiReqJoined.includes('SECRET_UI_PROMPT_01'), '桌面 ui-user 必须看到之前的 chat 历史');
    eq('桌面 ui-user 绝不注入 [recent_play_dialogue]', uiReqJoined.includes('[recent_play_dialogue]'), false);
    eq('桌面 ui-user 绝不泄漏游戏内玩家话语', uiReqJoined.includes('南门备用绳索'), false);
    eq('桌面 ui-user 绝不泄漏游戏内实体回复', uiReqJoined.includes('燃料和仓库都一起办妥'), false);

    const chatFinal = await memory.readRecent(20, { kinds: ['chat'] });
    eq('chat 通道严格只有 4 条桌面交互（零混入 play_event）', chatFinal.length, 4);
    eq('chat 通道不含游戏内文本', chatFinal.some((t) => t.content.includes('南门备用绳索')), false);

    // (7) 校验 enrichInWorldTriggerMeta 在各 trigger 上的精确标记，以及离场后不注入
    unsubMeta();
    const extMeta = metaSnapshots.find((m) => m.sourceKind === 'external');
    const obsMeta = metaSnapshots.find((m) => m.sourceKind === 'observation');
    const uiMeta = metaSnapshots.find((m) => m.sourceKind === 'ui-user');
    eq('external meta.inWorldSession === true', extMeta?.inWorldSession, true);
    eq('external meta.includeRecentChat === false', extMeta?.includeRecentChat, false);
    eq('external meta.includeRecentPlayDialogue === true', extMeta?.includeRecentPlayDialogue, true);
    eq('observation meta.inWorldSession === true', obsMeta?.inWorldSession, true);
    eq('observation meta.includeRecentChat === false', obsMeta?.includeRecentChat, false);
    eq('observation meta.includeRecentPlayDialogue === true', obsMeta?.includeRecentPlayDialogue, true);
    eq('ui-user meta.inWorldSession === true', uiMeta?.inWorldSession, true);
    assert.notEqual(uiMeta?.includeRecentChat, false, 'ui-user 不应关闭 includeRecentChat');
    assert.notEqual(uiMeta?.includeRecentPlayDialogue, true, 'ui-user 不应开启 includeRecentPlayDialogue');

    // 离场后回到纯桌面，observation 不会带有 inWorldSession / includeRecentPlayDialogue
    await h.broker.performLeave(entityId, { reason: 'done' });
    const postLeaveMeta = [];
    scope.ctx.on('prompt/assemble', (state) => {
      postLeaveMeta.push({
        inWorldSession: state.trigger.meta['inWorldSession'],
        includeRecentPlayDialogue: state.trigger.meta['includeRecentPlayDialogue'],
        recentExternalCount: state.recentExternalTurns?.length ?? 0,
      });
      return state;
    });
    h.stub.setScript([{ text: '', toolCalls: [{ callId: 'sil-post', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' }]);
    await scope.enqueueTrigger({
      sourceKind: 'observation',
      content: '离场后普通观察',
      allowSilence: true,
      createdAtMs: h.clock.wallNow() + 1000,
    });
    eq('离场后不再注入 inWorldSession', postLeaveMeta[0]?.inWorldSession, undefined);
    eq('离场后不再注入 includeRecentPlayDialogue', postLeaveMeta[0]?.includeRecentPlayDialogue, undefined);
    eq('离场后不再注入 recentExternalTurns', postLeaveMeta[0]?.recentExternalCount, 0);
  } finally {
    await h.destroy();
  }
});

await runCase('2. peer 隔离、非在场 external 不污染 chat、turn/commit midTurn 加入、混合回合抑制及 1500-token 单条超大兜底', async () => {
  const h = await createIsolatedHarness();
  try {
    const liveBodies = new Map();
    const adapter = {
      gameId: 'harbor-world',
      pluginId: 'wisp-plugin-harbor',
      displayName: 'Harbor Sim',
      addressSchema: { type: 'object', properties: { host: { type: 'string' } }, required: ['host'], additionalProperties: false },
      identitySchema: { type: 'object', properties: { username: { type: 'string' } }, required: ['username'], additionalProperties: false },
      identityUsernameOnly: true,
      speechChannel: { channel: 'harbor-chat', toolName: 'game_say' },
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
    };
    h.host.rootCtx.play.registerGame(adapter);
    await h.host.control.dispatch('play.presence.report', {
      pluginId: adapter.pluginId,
      label: '港湾服',
      address: { host: 'harbor.local' },
    });

    const { entityId, scope, memory } = await h.attachEntity('隔离测试伙伴');
    const sit = await h.host.rootCtx.play.situationOf(entityId);
    const offerId = sit.offers[0].offerId;

    let releaseJoinGate = () => {};
    let enteredJoinGateResolve = () => {};
    const enteredJoinGate = new Promise((r) => { enteredJoinGateResolve = r; });

    h.tools.register(
      defineTool({
        name: 'game_say',
        description: 'Speak in game.',
        parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
        loops: ['main'],
        async execute(args, exec) {
          exec.recordExternalSpeech({ channel: 'game', text: args.text });
          exec.concludeTurn();
          return { spoken: args.text };
        },
      }),
    );
    h.tools.register(
      defineTool({
        name: 'peer_say_probe',
        description: 'Speak via peer channel.',
        parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
        loops: ['main'],
        async execute(args, exec) {
          exec.recordExternalSpeech({ channel: 'peer:ent-other', text: args.text });
          exec.concludeTurn();
          return { peerSpoken: args.text };
        },
      }),
    );
    h.tools.register(
      defineTool({
        name: 'slow_mid_join_probe',
        description: 'Join world mid-turn.',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        loops: ['main'],
        async execute() {
          const target = await h.broker.resolveOfferTarget(entityId, offerId);
          await h.broker.performJoin(entityId, {
            offerId,
            pluginId: target.pluginId,
            saveKey: target.saveKey,
            worldKey: target.worldKey,
            chosenUsername: 'DeckHand2',
          });
          enteredJoinGateResolve();
          await new Promise((r) => { releaseJoinGate = r; });
          return { joined: true };
        },
      }),
    );

    // (a) 离场时收到 allowSilence=false 的 external 消息，绝不写入 chat
    h.stub.setScript([{ text: '', toolCalls: [{ callId: 'ext-off-1', name: 'game_say', arguments: { text: '未入场外聊回音' } }], stopReason: 'tool_use' }]);
    await scope.enqueueTrigger({
      eventId: 'evt-offworld-ext',
      sourceKind: 'external',
      sourceActorId: 'Outsider',
      content: 'OFFWORLD_EXTERNAL_NO_CHAT',
      allowSilence: false,
      createdAtMs: h.clock.wallNow(),
    });
    const chatAfterOff = await memory.readRecent(20, { kinds: ['chat'] });
    eq('非在场 allowSilence=false external 绝不写入 chat', chatAfterOff.length, 0);

    // (b) ui-user 回合从非在场起步，step 0 调 slow_mid_join_probe 入场后由 midTurnInbox 吸收游戏 external 消息
    h.clock.advance(1_000);
    h.stub.setScript([
      { text: '', toolCalls: [{ callId: 'join-step', name: 'slow_mid_join_probe', arguments: {} }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 'mid-gsay', name: 'game_say', arguments: { text: 'MIDJOIN_GAME_REPLY: 看见了！' } }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 'mid-uisay', name: 'ui_say', arguments: { text: 'MIDJOIN_UI_REPLY: 已进服。' } }], stopReason: 'tool_use' },
    ]);
    const pUiStart = scope.enqueueTrigger({
      eventId: 'evt-ui-before-join',
      sourceKind: 'ui-user',
      sourceActorId: 'user-1',
      content: 'MIDJOIN_UI_PROMPT',
      maxStepsPerTurn: 4,
      createdAtMs: h.clock.wallNow(),
    });
    await enteredJoinGate;
    const pAbsExt = scope.enqueueTrigger({
      eventId: 'evt-midjoin-ext',
      sourceKind: 'external',
      sourceActorId: 'Alex',
      content: 'MIDJOIN_ABSORBED_EXT',
      allowSilence: true,
      createdAtMs: h.clock.wallNow() + 50,
    });
    releaseJoinGate();
    await Promise.all([pUiStart, pAbsExt]);

    const playAfterMidJoin = await memory.readRecent(20, { kinds: ['play_event'] });
    assert.ok(
      playAfterMidJoin.some((t) => t.role === 'user' && t.content.includes('MIDJOIN_ABSORBED_EXT')),
      'mid-turn 入场后吸收的 external 必须补标并写入 play_event',
    );
    const chatAfterMidJoin = await memory.readRecent(20, { kinds: ['chat'] });
    eq(
      'chat 绝不含 MIDJOIN_ABSORBED_EXT',
      chatAfterMidJoin.some((t) => t.content.includes('MIDJOIN_ABSORBED_EXT')),
      false,
    );

    // (c) 在场期间执行 sourceKind='peer' 回合（含 peer_say_probe -> peer:ent-other），绝不注入或污染 [recent_play_dialogue]
    h.clock.advance(1_000);
    const reqIdxBeforePeer = h.stub.requests.length;
    h.stub.setScript([{ text: '', toolCalls: [{ callId: 'peer-1', name: 'peer_say_probe', arguments: { text: 'PEER_SECRET_CHAN_MSG' } }], stopReason: 'tool_use' }]);
    await scope.enqueueTrigger({
      eventId: 'evt-peer-inworld',
      sourceKind: 'peer',
      sourceActorId: 'ent-other',
      content: 'PEER_PROMPT_01',
      allowSilence: true,
      createdAtMs: h.clock.wallNow(),
    });
    const peerReqJoined = h.stub.requests[reqIdxBeforePeer].messages.map((m) => m.content).join('\n');
    eq('peer 回合在场期间绝不注入 [recent_play_dialogue]', peerReqJoined.includes('[recent_play_dialogue]'), false);

    // 验证后续游戏内 observation 读取到的 [recent_play_dialogue] 不含 :peer 消息，且保留 MIDJOIN_GAME_REPLY
    h.clock.advance(1_000);
    const reqIdxBeforeObsAfterPeer = h.stub.requests.length;
    h.stub.setScript([{ text: '', toolCalls: [{ callId: 'obs-p', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' }]);
    await scope.enqueueTrigger({
      eventId: 'evt-obs-after-peer',
      sourceKind: 'observation',
      content: '检查 peer 是否污染 play_event 上下文',
      allowSilence: true,
      createdAtMs: h.clock.wallNow(),
    });
    const obsPlayBlock = h.stub.requests[reqIdxBeforeObsAfterPeer].messages
      .find((m) => typeof m.content === 'string' && m.content.includes('[recent_play_dialogue]'))?.content ?? '';
    eq('[recent_play_dialogue] 绝不混入 peer: 发言', obsPlayBlock.includes('PEER_SECRET_CHAN_MSG'), false);
    assert.ok(obsPlayBlock.includes('MIDJOIN_ABSORBED_EXT'), obsPlayBlock);

    // (d) 混合回合（external + 待吸收 ui-user）：禁止注入 [recent_play_dialogue]
    h.clock.advance(1_000);
    let holdMixCommit = false;
    let releaseMixCommit = () => {};
    const mixCommitGate = new Promise((r) => {
      releaseMixCommit = r;
    });
    const unsubMixCommit = scope.ctx.on('turn/commit', async (state) => {
      if (state.trigger.eventId === 'evt-hold-mix' && !holdMixCommit) {
        holdMixCommit = true;
        await mixCommitGate;
      }
      return state;
    });
    h.stub.setScript([
      { text: '', toolCalls: [{ callId: 'hold-s', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 'mix-ui', name: 'ui_say', arguments: { text: '混合回合响应' } }], stopReason: 'tool_use' },
    ]);
    const pHold = scope.enqueueTrigger({
      eventId: 'evt-hold-mix',
      sourceKind: 'external',
      sourceActorId: 'Alex',
      content: 'hold',
      allowSilence: true,
      createdAtMs: h.clock.wallNow(),
    });
    await waitUntil(() => holdMixCommit, 5000, 'hold-mix in commit');
    const reqIdxBeforeMix = h.stub.requests.length;
    const pMixExt = scope.enqueueTrigger({
      eventId: 'evt-mix-ext',
      sourceKind: 'external',
      sourceActorId: 'Alex',
      content: 'MIX_EXT',
      allowSilence: true,
      createdAtMs: h.clock.wallNow() + 10,
    });
    const pMixUi = scope.enqueueTrigger({
      eventId: 'evt-mix-ui',
      sourceKind: 'ui-user',
      sourceActorId: 'user-1',
      content: 'MIX_UI',
      createdAtMs: h.clock.wallNow() + 20,
    });
    releaseMixCommit();
    const [oHoldMix, oMixExt, oMixUi] = await Promise.all([pHold, pMixExt, pMixUi]);
    unsubMixCommit();
    eq('混合基准回合静默结束', oHoldMix.status, 'silent');
    eq('混合回合同一 turnId 吸收 ui-user', oMixUi.turnId, oMixExt.turnId);
    const mixJoined = h.stub.requests[reqIdxBeforeMix].messages.map((m) => m.content).join('\n');
    eq('混合含 ui-user 回合不注入 [recent_play_dialogue]', mixJoined.includes('[recent_play_dialogue]'), false);

    // (e) 超长单条 (>1500 tokens) + 18 条对话：不超过 1500 tokens 且旧有效轮次不被整段抹空
    const kernelMem = scope.memory;
    const baseMs = h.clock.wallNow() + 10_000;
    for (let i = 1; i <= 17; i += 1) {
      const eventId = `bulk-e-${i}`;
      await kernelMem.append({
        kind: 'event',
        eventId,
        sourceKind: 'external-player',
        sourceActorId: i % 2 === 1 ? 'Alex' : null,
        sourceRef: { channel: 'minecraft' },
        payload: {},
        createdAtMs: baseMs + i * 10,
        disposition: 'accepted',
      });
      await kernelMem.append({
        kind: 'turn',
        turnId: `bulk-t-${i}`,
        eventId,
        role: i % 2 === 1 ? 'user' : 'assistant',
        content: i === 17 ? `VALID_OLD_ANCHOR_${i}: 记得仓库在 (42, 64, -9)` : `第 ${i} 轮记录`,
        createdAtMs: baseMs + i * 10,
        requestId: null,
        turnKind: 'play_event',
      });
    }
    await kernelMem.append({
      kind: 'event',
      eventId: 'bulk-e-18-huge',
      sourceKind: 'external-player',
      sourceActorId: 'Steve',
      sourceRef: { channel: 'minecraft' },
      payload: {},
      createdAtMs: baseMs + 200,
      disposition: 'accepted',
    });
    await kernelMem.append({
      kind: 'turn',
      turnId: 'bulk-t-18-huge',
      eventId: 'bulk-e-18-huge',
      role: 'user',
      content: `Steve: ${'超长日志块'.repeat(1200)}`,
      createdAtMs: baseMs + 200,
      requestId: null,
      turnKind: 'play_event',
    });
    const reqIdxBeforeHuge = h.stub.requests.length;
    h.stub.setScript([{ text: '', toolCalls: [{ callId: 'obs-huge', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' }]);
    await scope.enqueueTrigger({
      eventId: 'evt-obs-huge',
      sourceKind: 'observation',
      content: '校验超大单条不拖空旧对话',
      allowSilence: true,
      createdAtMs: baseMs + 500,
    });
    const hugeBlock = h.stub.requests[reqIdxBeforeHuge].messages
      .find((m) => typeof m.content === 'string' && m.content.includes('[recent_play_dialogue]'))?.content ?? '';
    assert.ok(hugeBlock.includes('VALID_OLD_ANCHOR_17'), '单条超限不得拖空较早有效对话');
    assert.ok(hugeBlock.includes('超长日志块'), '单条超限应裁剪保留部分前缀');
  } finally {
    await h.destroy();
  }
});

await runCase('3. 中等超 cap 单条裁剪不截断旧轮、全角冒号无重复前缀与 Step 0 异步 ui-user 竞态重装', async () => {
  const h = await createIsolatedHarness();
  try {
    const liveBodies = new Map();
    const adapter = {
      gameId: 'harbor-world-c3',
      pluginId: 'wisp-plugin-harbor-c3',
      displayName: 'Harbor Sim C3',
      addressSchema: { type: 'object', properties: { host: { type: 'string' } }, required: ['host'], additionalProperties: false },
      identitySchema: { type: 'object', properties: { username: { type: 'string' } }, required: ['username'], additionalProperties: false },
      identityUsernameOnly: true,
      speechChannel: { channel: 'harbor-chat', toolName: 'game_say' },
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
    };
    h.host.rootCtx.play.registerGame(adapter);
    h.host.rootCtx.tools.register(
      defineTool({
        name: 'game_say',
        description: '在游戏世界内公开发言。',
        mode: 'write',
        loops: ['main'],
        parameters: {
          type: 'object',
          properties: { text: { type: 'string', minLength: 1 } },
          required: ['text'],
          additionalProperties: false,
        },
        execute(args, exec) {
          exec.recordExternalSpeech({ channel: 'harbor-chat', text: args.text });
          exec.concludeTurn();
          return { ok: true, text: args.text };
        },
      }),
    );
    await h.host.control.dispatch('play.presence.report', {
      pluginId: adapter.pluginId,
      label: '港湾三号',
      address: { host: 'harbor-c3.local' },
    });

    const { entityId, scope, memory } = await h.attachEntity('竞态与预算伙伴');
    const joinRes = await h.broker.joinByAddress(entityId, {
      pluginId: adapter.pluginId,
      address: { host: 'harbor-c3.local' },
      identity: { username: 'C3Tester' },
    });
    eq('C3 入场成功', joinRes.ok, true);

    const kernelMem = scope.memory;
    const baseMs = h.clock.wallNow() + 20_000;
    await memory.append({
      kind: 'event',
      eventId: 'c3-desk-e1',
      sourceKind: 'ui-user',
      sourceActorId: 'user-c3',
      sourceRef: { channel: 'ui' },
      payload: { text: '桌面秘密约定' },
      createdAtMs: baseMs,
      disposition: 'accepted',
    });
    await memory.append({
      kind: 'turn',
      turnId: 'c3-desk-t1',
      eventId: 'c3-desk-e1',
      role: 'user',
      content: 'DESKTOP_SECRET_C3_MARKER',
      createdAtMs: baseMs,
      requestId: null,
    });

    // 更早的短有效游戏内对话 + 全角/时间/URL 格式 + ~1000-token 单条超 singleTurnCap + ~250-token 跳过条（累计超 1500 时 continue 保留旧轮）
    const midTurns = [
      { id: 'old-anchor', role: 'user', content: 'Alex: OLD_ANCHOR_MID_KEPT 记得南门', ts: baseMs + 10 },
      { id: 'time-msg', role: 'user', content: '12:30在北桥汇合', ts: baseMs + 12 },
      { id: 'time-msg-ampm', role: 'user', content: '12:30pm在北桥集合', ts: baseMs + 13 },
      { id: 'time-msg-fw', role: 'user', content: '12：30在北桥再看', ts: baseMs + 14 },
      { id: 'time-msg-space', role: 'user', content: '12: 30北桥见', ts: baseMs + 15 },
      { id: 'time-msg-ip', role: 'user', content: '下午3:30去北桥 127.0.0.1:25565', ts: baseMs + 16 },
      { id: 'url-msg', role: 'user', content: 'https://example.com/map/42', ts: baseMs + 18 },
      { id: 'fullwidth', role: 'user', content: 'Alex：看下这个储物柜', ts: baseMs + 20 },
      { id: 'mid-skip', role: 'assistant', content: `MID_SKIPPED_250_TOKEN_ITEM ${'skipword '.repeat(120)}`, ts: baseMs + 30 },
      { id: 'mid-oversized', role: 'assistant', content: `TRIM_ANCHOR_START ${'xyz67890 '.repeat(440)} END_MUST_BE_TRUNCATED`, ts: baseMs + 40 },
      { id: 'newest', role: 'user', content: `Steve: 最新询问 ${'abc12345 '.repeat(265)}`, ts: baseMs + 50 },
    ];
    for (const item of midTurns) {
      await kernelMem.append({
        kind: 'event',
        eventId: `c3-${item.id}`,
        sourceKind: 'external-player',
        sourceActorId: item.role === 'user' ? 'Alex' : null,
        sourceRef: { channel: 'minecraft' },
        payload: {},
        createdAtMs: item.ts,
        disposition: 'accepted',
      });
      await kernelMem.append({
        kind: 'turn',
        turnId: `c3-t-${item.id}`,
        eventId: `c3-${item.id}`,
        role: item.role,
        content: item.content,
        createdAtMs: item.ts,
        requestId: null,
        turnKind: 'play_event',
      });
    }

    const reqIdxMid = h.stub.requests.length;
    h.stub.setScript([{ text: '', toolCalls: [{ callId: 'c3-s1', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' }]);
    await scope.enqueueTrigger({
      eventId: 'evt-c3-mid',
      sourceKind: 'observation',
      content: '校验中等超 singleTurnCap 裁剪及全角格式',
      allowSilence: true,
      createdAtMs: baseMs + 100,
    });
    const midPlayBlock = h.stub.requests[reqIdxMid].messages
      .find((m) => typeof m.content === 'string' && m.content.includes('[recent_play_dialogue]'))?.content ?? '';
    assert.ok(midPlayBlock.includes('TRIM_ANCHOR_START'), '超 singleTurnCap (~1000 tokens < 1500) 长条应保留裁剪前缀');
    assert.equal(midPlayBlock.includes('END_MUST_BE_TRUNCATED'), false, '超 singleTurnCap (729) 条必须被裁剪截掉尾部');
    assert.equal(midPlayBlock.includes('MID_SKIPPED_250_TOKEN_ITEM'), false, '超出剩余预算的 250-token 中间条应跳过（preTrimmedExternalDropped）');
    assert.ok(midPlayBlock.includes('OLD_ANCHOR_MID_KEPT'), '跳过超限中间条后必须 continue 保留更早有效轮次');
    assert.ok(midPlayBlock.includes('- Alex：看下这个储物柜'), '全角无空格前缀不应重复拼接 - 玩家：');
    assert.equal(midPlayBlock.includes('- 玩家：Alex：'), false, '禁止重复 - 玩家：前缀');
    assert.ok(midPlayBlock.includes('- 玩家：12:30在北桥汇合'), '纯时间 HH:MM 消息应保留 - 玩家：前缀');
    assert.ok(midPlayBlock.includes('- 玩家：12:30pm在北桥集合'), '12:30pm 时间后缀消息应保留 - 玩家：前缀');
    assert.ok(midPlayBlock.includes('- 玩家：12：30在北桥再看'), '全角时间 12：30 消息应保留 - 玩家：前缀');
    assert.ok(midPlayBlock.includes('- 玩家：12: 30北桥见'), '冒号后带空格纯数字时间应保留 - 玩家：前缀');
    assert.ok(midPlayBlock.includes('- 玩家：下午3:30去北桥 127.0.0.1:25565'), '中文时间与主机端口消息应保留 - 玩家：前缀');
    assert.ok(midPlayBlock.includes('- 玩家：https://example.com/map/42'), '纯 URL 消息应保留 - 玩家：前缀');

    // Step 0 async prompt/assemble 期间 ui-user 到达竞态（超预算无法纳入 Step 0）：必须回退为游戏态，绝不注入 DESKTOP_SECRET_C3_MARKER
    let enteredFallbackPause = () => {};
    const fallbackPaused = new Promise((r) => { enteredFallbackPause = r; });
    let releaseFallbackPause = () => {};
    const unsubFallbackHook = h.host.rootCtx.on('prompt/assemble', async (state) => {
      if (state.trigger.eventId === 'evt-fallback-ext') {
        state.budgetTokens = 3200;
        if (!state.absorbedTriggers?.some((t) => t.eventId === 'evt-fallback-ui')) {
          enteredFallbackPause();
          await new Promise((r) => { releaseFallbackPause = r; });
        }
      }
    });
    const reqIdxFallback = h.stub.requests.length;
    h.stub.setScript([
      { text: '', toolCalls: [{ callId: 'fb-s1', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 'fb-ui', name: 'ui_say', arguments: { text: '收到超限桌面消息' } }], stopReason: 'tool_use' },
    ]);
    const pFbExt = scope.enqueueTrigger({
      eventId: 'evt-fallback-ext',
      sourceKind: 'external',
      sourceActorId: 'Steve',
      content: 'GAME_FALLBACK_SHORT',
      allowSilence: true,
      createdAtMs: baseMs + 150,
    });
    await fallbackPaused;
    const pFbUi = scope.enqueueTrigger({
      eventId: 'evt-fallback-ui',
      sourceKind: 'ui-user',
      sourceActorId: 'user-c3',
      content: `HUGE_OVERBUDGET_UI ${'ui_long_token '.repeat(1500)}`,
      createdAtMs: baseMs + 151,
    });
    releaseFallbackPause();
    const [oFbExt, oFbUi] = await Promise.all([pFbExt, pFbUi]);
    unsubFallbackHook();
    assert.notEqual(oFbExt.turnId, oFbUi.turnId, '超预算 ui-user 未被吸收进 Step 0 时应分拆为独立回合');
    eq('超预算拆分出的第二回合 ui-user 应正常 responded', oFbUi.status, 'responded');
    const fbFirstReqText = h.stub.requests[reqIdxFallback].messages
      .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
      .join('\n');
    eq('Step 0 超预算回退后不得向 external 回合泄漏 DESKTOP_SECRET_C3_MARKER', fbFirstReqText.includes('DESKTOP_SECRET_C3_MARKER'), false);
    eq('Step 0 超预算回退后应保留 [recent_play_dialogue]', fbFirstReqText.includes('[recent_play_dialogue]'), true);
    const fbSecondReqText = h.stub.requests[reqIdxFallback + 1].messages
      .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
      .join('\n');
    eq('超预算拆分的第二回合 ui-user 必须带桌面 DESKTOP_SECRET_C3_MARKER', fbSecondReqText.includes('DESKTOP_SECRET_C3_MARKER'), true);
    eq('超预算拆分的第二回合 ui-user 不得注入 [recent_play_dialogue]', fbSecondReqText.includes('[recent_play_dialogue]'), false);

    // Step 0 step/pre-llm 期间连续两次 ui-user 过期/取消竞态：保留已认领的 external 且不降级 allowSilence:false、不泄漏 DESKTOP_SECRET_C3_MARKER
    let enteredPreLlmAssemblePause = () => {};
    const preLlmAssemblePaused = new Promise((r) => { enteredPreLlmAssemblePause = r; });
    let releasePreLlmAssemblePause = () => {};
    let preLlmAssemblePausedOnce = false;
    const unsubPlAssemble = h.host.rootCtx.on('prompt/assemble', async (state) => {
      if (state.trigger.eventId === 'evt-pl-base' && !preLlmAssemblePausedOnce) {
        preLlmAssemblePausedOnce = true;
        enteredPreLlmAssemblePause();
        await new Promise((r) => { releasePreLlmAssemblePause = r; });
      }
    });
    let u1ReqId = '';
    let u2ReqId = '';
    let pU2Promise = null;
    let preLlmCancelRound = 0;
    const unsubPlPreLlm = h.host.rootCtx.on('step/pre-llm', async (state) => {
      if (state.trigger.eventId !== 'evt-pl-base') return;
      preLlmCancelRound += 1;
      if (preLlmCancelRound === 1) {
        h.scheduler.cancel(u1ReqId, 'expired-u1-in-prellm');
        const u2Queued = await h.runner.executeTurnDetailed(
          scope,
          scope.loops.main.spec,
          scope.loops.main.ctx,
          {
            eventId: 'evt-pl-ui2',
            sourceKind: 'ui-user',
            sourceActorId: 'user-c3',
            content: 'PRELLM_EXPIRE_UI_2',
            createdAtMs: baseMs + 174,
          },
          { returnOnQueued: true },
        );
        u2ReqId = u2Queued.requestId;
        pU2Promise = Promise.resolve(u2Queued);
      } else if (preLlmCancelRound === 2 && u2ReqId !== '') {
        h.scheduler.cancel(u2ReqId, 'expired-u2-in-prellm');
      }
    });

    const reqIdxPreLlm = h.stub.requests.length;
    h.stub.setScript([
      { text: '', toolCalls: [{ callId: 'pl-gs1', name: 'game_say', arguments: { text: '收到同回合非UI消息' } }], stopReason: 'tool_use' },
    ]);
    const pPlBase = scope.enqueueTrigger({
      eventId: 'evt-pl-base',
      sourceKind: 'observation',
      content: 'PRELLM_OBS_BASE',
      allowSilence: true,
      createdAtMs: baseMs + 170,
    });
    await preLlmAssemblePaused;
    const pPlCarry = scope.enqueueTrigger({
      eventId: 'evt-pl-carry-ext',
      sourceKind: 'external',
      sourceActorId: 'Steve',
      content: 'PRELLM_CARRYOVER_EXT_MUST_NOT_DROP',
      allowSilence: false,
      createdAtMs: baseMs + 171,
    });
    const u1Queued = await h.runner.executeTurnDetailed(
      scope,
      scope.loops.main.spec,
      scope.loops.main.ctx,
      {
        eventId: 'evt-pl-ui1',
        sourceKind: 'ui-user',
        sourceActorId: 'user-c3',
        content: 'PRELLM_EXPIRE_UI_1',
        createdAtMs: baseMs + 172,
      },
      { returnOnQueued: true },
    );
    u1ReqId = u1Queued.requestId;
    assert.ok(u1ReqId !== '', 'U1 入队应获得非空 requestId');
    releasePreLlmAssemblePause();
    const [oPlBase, oPlCarry] = await Promise.all([pPlBase, pPlCarry]);
    if (pU2Promise) await pU2Promise;
    unsubPlPreLlm();
    unsubPlAssemble();
    eq('step/pre-llm 连续两次 ui-user 过期后主回合与携带 external 同一 turnId', oPlCarry.turnId, oPlBase.turnId);
    eq('携带 allowSilence:false external 时主回合必须以 game_say 显式 responded', oPlBase.status, 'responded');
    const plReq = h.stub.requests[reqIdxPreLlm];
    const plJoined = plReq.messages
      .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
      .join('\n');
    eq('连续两次 step/pre-llm 过期重试后不得丢弃已认领 external 消息内容', plJoined.includes('PRELLM_CARRYOVER_EXT_MUST_NOT_DROP'), true);
    eq('连续两次 step/pre-llm 过期重试后必须保留 [recent_play_dialogue]', plJoined.includes('[recent_play_dialogue]'), true);
    eq('连续两次 step/pre-llm 过期重试后不得泄漏 DESKTOP_SECRET_C3_MARKER', plJoined.includes('DESKTOP_SECRET_C3_MARKER'), false);
    eq('携带 allowSilence:false external 后必须移除 stay_silent', (plReq.tools ?? []).some((t) => t.name === 'stay_silent'), false);

    // Step 0 async prompt/assemble 期间 ui-user 到达竞态：必须重装为桌面通道，禁止带 [recent_play_dialogue] 回复 ui-user
    let enteredRacePause = () => {};
    const racePaused = new Promise((r) => { enteredRacePause = r; });
    let releaseRacePause = () => {};
    const unsubRaceHook = h.host.rootCtx.on('prompt/assemble', async (state) => {
      if (state.trigger.eventId === 'evt-race-ext' && !state.absorbedTriggers?.some((t) => t.eventId === 'evt-race-ui')) {
        enteredRacePause();
        await new Promise((r) => { releaseRacePause = r; });
      }
    });

    const reqIdxRace = h.stub.requests.length;
    h.stub.setScript([
      { text: '', toolCalls: [{ callId: 'c3-ui', name: 'ui_say', arguments: { text: '收到桌面消息' } }], stopReason: 'tool_use' },
    ]);
    const pRaceExt = scope.enqueueTrigger({
      eventId: 'evt-race-ext',
      sourceKind: 'external',
      sourceActorId: 'Steve',
      content: 'GAME_SIDE_MSG_RACE',
      allowSilence: true,
      createdAtMs: baseMs + 200,
    });
    await racePaused;
    const pRaceUi = scope.enqueueTrigger({
      eventId: 'evt-race-ui',
      sourceKind: 'ui-user',
      sourceActorId: 'user-c3',
      content: 'DESKTOP_MSG_RACE',
      createdAtMs: baseMs + 201,
    });
    releaseRacePause();
    const [oRaceExt, oRaceUi] = await Promise.all([pRaceExt, pRaceUi]);
    unsubRaceHook();
    eq('Step 0 异步竞态被同回合吸收', oRaceUi.turnId, oRaceExt.turnId);
    const raceJoined = h.stub.requests[reqIdxRace].messages
      .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
      .join('\n');
    eq('Step 0 竞态吸收 ui-user 后禁止注入 [recent_play_dialogue]', raceJoined.includes('[recent_play_dialogue]'), false);
    eq('Step 0 竞态吸收 ui-user 后必须恢复注入 DESKTOP_SECRET_C3_MARKER', raceJoined.includes('DESKTOP_SECRET_C3_MARKER'), true);

    // Step 2 agent/pre-turn 偷窥到 midTurnInbox ui-user 后、进入 Step 0 前该 ui-user 取消/过期：仍须隔离桌面 [recent_dialogue] 并恢复 [recent_play_dialogue]
    h.host.rootCtx.tools.register(
      defineTool({
        name: 'probe_sensor_c3',
        description: '占位探测工具（不结束回合）。',
        mode: 'read',
        loops: ['main'],
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        execute() {
          return { ok: true };
        },
      }),
    );
    let uPeekReqId = '';
    let reqIdxPeekExt = -1;
    let pD1 = null;
    let pD2 = null;
    let pPkExt = null;
    let pPkUiQueued = null;
    const unsubPeekPreLlm = h.host.rootCtx.on('step/pre-llm', async (state) => {
      if (state.trigger.eventId !== 'evt-pk-hold') return;
      if (state.step === 0) {
        pD1 = scope.enqueueTrigger({
          eventId: 'evt-pk-dummy1',
          sourceKind: 'external',
          sourceActorId: 'Steve',
          content: 'PK_DUMMY_1',
          allowSilence: true,
          createdAtMs: baseMs + 205,
        });
      } else if (state.step === 1) {
        pD2 = scope.enqueueTrigger({
          eventId: 'evt-pk-dummy2',
          sourceKind: 'external',
          sourceActorId: 'Steve',
          content: 'PK_DUMMY_2',
          allowSilence: true,
          createdAtMs: baseMs + 206,
        });
      } else if (state.step === 2) {
        pPkExt = scope.enqueueTrigger({
          eventId: 'evt-peek-ext',
          sourceKind: 'external',
          sourceActorId: 'Steve',
          content: 'PEEK_DROP_EXT_MSG',
          allowSilence: true,
          createdAtMs: baseMs + 211,
        });
        pPkUiQueued = h.runner.executeTurnDetailed(
          scope,
          scope.loops.main.spec,
          scope.loops.main.ctx,
          {
            eventId: 'evt-peek-ui',
            sourceKind: 'ui-user',
            sourceActorId: 'user-c3',
            content: 'PEEK_DROP_UI_MSG',
            createdAtMs: baseMs + 212,
          },
          { returnOnQueued: true },
        );
        const qRes = await pPkUiQueued;
        uPeekReqId = qRes.requestId;
      }
    });
    let peekedPreconditionVerified = false;
    const unsubPeekCancel = h.host.rootCtx.on('agent/pre-turn', (state) => {
      if (state.trigger.eventId === 'evt-peek-ext' && uPeekReqId !== '') {
        peekedPreconditionVerified =
          (state.absorbedTriggers ?? []).some((t) => t.eventId === 'evt-peek-ui') &&
          state.trigger.meta['includeRecentChat'] === undefined &&
          state.trigger.meta['includeRecentPlayDialogue'] === undefined;
        reqIdxPeekExt = h.stub.requests.length;
        h.scheduler.cancel(uPeekReqId, 'cancelled-right-after-pre-turn-peek');
      }
    });
    h.stub.setScript([
      { text: '', toolCalls: [{ callId: 'pk-s0', name: 'probe_sensor_c3', arguments: {} }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 'pk-s1', name: 'probe_sensor_c3', arguments: {} }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 'pk-hold', name: 'ui_say', arguments: { text: '占槽peek' } }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 'pk-ext', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' },
    ]);
    const oPkHold = await scope.enqueueTrigger({
      eventId: 'evt-pk-hold',
      sourceKind: 'ui-user',
      sourceActorId: 'user-c3',
      content: 'HOLD_FOR_PRETURN_PEEK',
      maxStepsPerTurn: 1,
      createdAtMs: baseMs + 210,
    });
    const [oD1, oD2, oPkExt] = await Promise.all([pD1, pD2, pPkExt]);
    if (pPkUiQueued) await pPkUiQueued;
    unsubPeekCancel();
    unsubPeekPreLlm();
    void oD1;
    void oD2;
    eq('pk-hold 主回合完成', oPkHold.status, 'responded');
    eq('pk-ext 独立静默完成', oPkExt.status, 'silent');
    assert.ok(reqIdxPeekExt >= 0, 'evt-peek-ext 应进入 agent/pre-turn 并捕获请求索引');
    const pkExtReq = h.stub.requests[reqIdxPeekExt];
    const pkExtJoined = pkExtReq.messages
      .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
      .join('\n');
    eq('agent/pre-turn 偷窥前置条件命中（含 evt-peek-ui 且暂未写 includeRecentChat/PlayDialogue）', peekedPreconditionVerified, true);
    eq('agent/pre-turn 偷窥 ui-user 随后取消时不得泄漏 DESKTOP_SECRET_C3_MARKER', pkExtJoined.includes('DESKTOP_SECRET_C3_MARKER'), false);
    eq('agent/pre-turn 偷窥 ui-user 随后取消时仍须注入 [recent_play_dialogue]', pkExtJoined.includes('[recent_play_dialogue]'), true);

    // 验证 in-world peer 在真实有排队 ui-user 时不偷窥也不吸收 ui-user，绝不泄漏 DESKTOP_SECRET_C3_MARKER 且不误注 [recent_play_dialogue]
    await waitUntil(() => !h.runner.isLoopBusy(scope.entityId, 'main'), 5000, 'idle before peer peek test');
    let uPeerPeekReqId = '';
    let reqIdxPeerPeek = -1;
    let peerPreTurnQueuedVerified = false;
    let peerStepPreLlmStillQueuedVerified = false;
    let pPeerPkUi = null;
    const unsubPeerPeekPreTurn = h.host.rootCtx.on('agent/pre-turn', async (state) => {
      if (state.trigger.eventId === 'evt-peer-peek-target' && uPeerPeekReqId === '') {
        pPeerPkUi = h.runner.executeTurnDetailed(
          scope,
          scope.loops.main.spec,
          scope.loops.main.ctx,
          { eventId: 'evt-peer-peek-ui', sourceKind: 'ui-user', sourceActorId: 'user-c3', content: 'PEER_PEEK_DROP_UI', createdAtMs: baseMs + 226 },
          { returnOnQueued: true },
        );
        const qRes = await pPeerPkUi;
        uPeerPeekReqId = qRes.requestId;
        peerPreTurnQueuedVerified =
          qRes.state === 'queued' &&
          h.scheduler.requestState(uPeerPeekReqId)?.state === 'queued' &&
          state.trigger.meta['includeRecentChat'] === false &&
          state.trigger.meta['includeRecentPlayDialogue'] === undefined;
      }
      return state;
    });
    const unsubPeerPeekPreLlm = h.host.rootCtx.on('step/pre-llm', (state) => {
      if (state.trigger.eventId === 'evt-peer-peek-target' && uPeerPeekReqId !== '') {
        peerStepPreLlmStillQueuedVerified =
          h.scheduler.requestState(uPeerPeekReqId)?.state === 'queued' &&
          !(state.absorbedTriggers ?? []).some((t) => t.eventId === 'evt-peer-peek-ui');
        reqIdxPeerPeek = h.stub.requests.length;
        h.scheduler.cancel(uPeerPeekReqId, 'cancelled-peer-peek-ui');
      }
      return state;
    });
    h.stub.setScript([
      { text: '', toolCalls: [{ callId: 'ppk-peer', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' },
    ]);
    const oPpkTarget = await scope.enqueueTrigger({
      eventId: 'evt-peer-peek-target',
      sourceKind: 'peer',
      sourceActorId: 'ent-other',
      content: 'PEER_PEEK_DROP_TARGET',
      allowSilence: true,
      createdAtMs: baseMs + 225,
    });
    if (pPeerPkUi) await pPeerPkUi;
    unsubPeerPeekPreLlm();
    unsubPeerPeekPreTurn();
    await waitUntil(() => !h.runner.isLoopBusy(scope.entityId, 'main'), 5000, 'idle after peer peek test');
    eq('in-world peer agent/pre-turn 期间 ui-user 真实入队且隔离元字段正确', peerPreTurnQueuedVerified, true);
    eq('in-world peer step/pre-llm 前 ui-user 仍处于 queued 且未被吸收', peerStepPreLlmStillQueuedVerified, true);
    eq('in-world peer 静默完成', oPpkTarget.status, 'silent');
    eq('in-world peer 与取消 ui-user 全程仅消耗 1 次 LLM 请求', h.stub.requests.length, reqIdxPeerPeek + 1);
    const peerPeekJoined = h.stub.requests[reqIdxPeerPeek].messages
      .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
      .join('\n');
    eq('in-world peer 即使有排队 ui-user 取消也绝不泄漏 DESKTOP_SECRET_C3_MARKER', peerPeekJoined.includes('DESKTOP_SECRET_C3_MARKER'), false);
    eq('in-world peer 不得注入 [recent_play_dialogue]', peerPeekJoined.includes('[recent_play_dialogue]'), false);
  } finally {
    await h.destroy();
  }
});

const ok = summary('MK21 play-dialogue-isolation');
process.exitCode = ok ? exitCodeForFailures() : 1;
