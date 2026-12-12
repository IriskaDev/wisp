/**
 * C54：世界功能记忆隔离（WorldNotesStore）与跨场景全链路端到端验证（基于 @wisp/play Cordis 插件与原生 Tool Calling）：
 *   桌面闲聊 → 进入游戏 A（世界 A1）→ 积累高光并离场异步提炼
 *   → 回到桌面闲聊（呼应 A 的共同高光与画像，且零泄漏 A 的 WorldNotes）
 *   → 切换游戏 B（呼应 A 的共同高光与画像，只见 B 的 WorldNotes，零泄漏 A 的 WorldNotes）
 *   → 回到游戏 A（仅见 A 的 WorldNotes，零泄漏 B 的 WorldNotes）
 *   → 跨插件 replaceCurrent=true 直切游戏 B。
 */

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { defineTool } from '@wisp/plugin-api';

const testsDir = fileURLToPath(new URL('.', import.meta.url));
const distDir = process.env['WISP_DIST']
  ? isAbsolute(process.env['WISP_DIST'])
    ? process.env['WISP_DIST']
    : resolve(testsDir, process.env['WISP_DIST'])
  : resolve(testsDir, '../dist');
const distImport = (relPath) => import(pathToFileURL(join(distDir, relPath)).href);

const { Kernel } = await distImport('kernel/kernel.js');
const { estimateApproxTokens } = await distImport('kernel/token-meter.js');
const { WorldNotesStore, MAX_WORLD_NOTES } = await distImport('play/world-notes.js');
const { saveKeyOf } = await distImport('play/facade-interface.js');
const { SessionMemoryBuffer } = await distImport('memory/session-buffer.js');
const { SessionDistiller, DISTILL_SCHEMA_VERSION } = await distImport('memory/distiller.js');
const playPluginMod = await distImport('builtin-plugins/play/index.js');
const playPlugin = playPluginMod.default;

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

function makeFakeGameAdapter(pluginId, gameId, displayName) {
  const liveBodies = new Map();
  const bodyLostListeners = new Set();
  let seq = 0;

  return {
    gameId,
    pluginId,
    displayName,
    addressSchema: {
      type: 'object',
      properties: { host: { type: 'string', minLength: 1 } },
      required: ['host'],
      additionalProperties: true,
    },
    identitySchema: {
      type: 'object',
      properties: { username: { type: 'string', minLength: 1 } },
      required: ['username'],
      additionalProperties: false,
    },
    identityUsernameOnly: true,
    async join(scope) {
      const bodyId = `body-${pluginId}-${++seq}`;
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
      bodyLostListeners.add(listener);
      return () => {
        bodyLostListeners.delete(listener);
      };
    },
  };
}

const BASE_PERSONA = {
  identity: '你是热爱结伴探索的智能伙伴。',
  conduct: '遇到不明确的地方要先追问确认。',
  speechStyle: '自然简洁、有温度。如果不清楚，请先问一句：“你指的是哪个目标或哪条安排呢？”',
  relationships: '',
};

console.log('=== C54 companion-cross-scene-e2e ===');

await test('1. WorldNotesStore 单元隔离：路径防穿越、坏文件 fail-closed、v2 废除 64 条截断、Level 0/pinned 与删改', async () => {
  const dir = await makeTempDir('wisp-world-notes-');
  try {
    let clock = 1_700_000_000_000;
    const store = new WorldNotesStore({ dataDir: dir, now: () => (clock += 10) });
    const saveKey = 'p-0123456789abcdef';

    await assert.rejects(
      () => store.upsert('../escape', saveKey, 'w1', 'k.one', 'v'),
      (err) => err?.code === 'WORLD_NOTES_BAD_ARG',
    );
    await assert.rejects(
      () => store.upsert('e1', 'bad-save', 'w1', 'k.one', 'v'),
      (err) => err?.code === 'WORLD_NOTES_BAD_ARG',
    );
    await assert.rejects(
      () => store.upsert('e1', saveKey, '../w', 'k.one', 'v'),
      (err) => err?.code === 'WORLD_NOTES_BAD_ARG',
    );

    assert.equal(MAX_WORLD_NOTES, 2000, 'v2 应提升上限至 2000 废除 64 条强截断');

    // 写入 75 条（含 3 条 pinned + 分层 key）→ 全部保留，不再被 64 条 FIFO 截断
    for (let i = 0; i < 75; i += 1) {
      const key =
        i < 3
          ? `base/pin_${String(i)}`
          : `zone/k_${String(i).padStart(3, '0')}`;
      await store.upsert('e1', saveKey, 'world-a', key, `值 ${i}`, {
        pinned: i < 3,
        tags: i < 3 ? ['core'] : ['field'],
      });
    }
    const list = await store.list('e1', saveKey, 'world-a');
    assert.equal(list.length, 75, '写入 75 条应全部保留');
    assert.ok(list.some((n) => n.key === 'base/pin_0' && n.pinned === true), '最旧 pinned 笔记应保留');
    assert.ok(list.some((n) => n.key === 'zone/k_074'), '最新笔记应保留');

    // Level 0 摘要索引 <= 200 tokens 且包含目录计数与 pinned 条目
    const envLevel0 = store.renderCachedForEnvironment('e1', saveKey, 'world-a');
    assert.ok(envLevel0.includes('共 75 条，置顶 3 条'), envLevel0);
    assert.ok(envLevel0.includes('目录：') && envLevel0.includes('zone/(72)'), envLevel0);
    assert.ok(envLevel0.includes('[置顶] base/pin_0'), envLevel0);
    assert.ok(!envLevel0.includes('zone/k_050'), 'Level 0 不得平铺非置顶长列表');
    assert.ok(estimateApproxTokens(envLevel0) <= 200, `Level 0 应严格 <= 200 tokens，实际 ${estimateApproxTokens(envLevel0)}`);

    const removed = await store.remove('e1', saveKey, 'world-a', 'zone/k_074');
    assert.equal(removed, true);
    assert.equal((await store.list('e1', saveKey, 'world-a')).length, 74);

    // 坏文件 fail-closed
    const corruptDir = join(dir, 'entities', 'e2', 'play', 'world-notes', saveKey);
    await mkdir(corruptDir, { recursive: true });
    await writeFile(join(corruptDir, 'world-bad.json'), '{not-valid-json', 'utf8');
    await assert.rejects(
      () => store.list('e2', saveKey, 'world-bad'),
      (err) => err?.code === 'WORLD_NOTES_CORRUPT',
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await test('2. 跨场景全链路（@wisp/play Cordis）：桌面 → 游戏 A → 离场提炼 → 桌面呼应 → 切游戏 B（不泄漏 A 功能笔记）→ 返回游戏 A', async () => {
  const dir = await makeTempDir('wisp-cross-scene-e2e-');
  const kernel = new Kernel({
    dataDir: dir,
    stubMode: 'respond',
    testMode: true,
    limitsOverride: {
      global: { requestsPerMinute: 120, requestsPerHour: 500, maxConcurrent: 4 },
      entityDefaults: { requestsPerMinute: 120, requestsPerHour: 500, maxConcurrent: 2 },
    },
  });

  const capturedPrompts = [];

  try {
    await kernel.start();

    const stub = kernel.primaryStub;
    const origInvoke = stub.invoke.bind(stub);
    stub.invoke = async (req) => {
      capturedPrompts.push({
        requestId: req.requestId,
        text: req.messages.map((m) => `${m.role}: ${m.content}`).join('\n\n'),
      });
      return origInvoke(req);
    };

    const host = kernel.cordisHost;
    const worldNotes = new WorldNotesStore({ dataDir: dir });
    const sessionBuffer = new SessionMemoryBuffer();
    const distiller = new SessionDistiller({
      scheduler: kernel.scheduler,
      fence: kernel.fence(),
      gate: kernel.gate(),
      worldNotes,
      getEntityRuntime: (eid) => {
        const rt = kernel.entityManager().get(eid);
        const entry = kernel.state.entities[eid];
        if (rt === undefined || entry === undefined) return null;
        const policy = kernel.requirePolicy();
        return {
          config: rt.config,
          persona: rt.persona,
          handle: rt.handle,
          status: entry.status,
          stamp: {
            bootId: kernel.bootId,
            entityId: eid,
            runEpoch: entry.runEpoch,
            controlEpoch: entry.controlEpoch,
            configVersion: rt.config.configVersion,
            personaFingerprint: rt.config.persona.fingerprint,
            session: null,
          },
          entityPolicy: policy.entities[eid] ?? policy.entityDefaults,
        };
      },
    });

    const distillQueue = [];
    let broker = null;

    // 挂载真实内置 @wisp/play Cordis 插件（与 kernel-entry.ts 一致的生产接线）
    const playFiber = host.rootCtx.plugin(playPlugin, {
      dataDir: dir,
      worldNotesStore: worldNotes,
      onSessionStart: async (ev) => {
        sessionBuffer.startSession({
          entityId: ev.entityId,
          pluginId: ev.pluginId,
          gameId: ev.gameId,
          saveKey: ev.saveKey,
          worldKey: ev.worldKey,
          worldLabel: ev.worldLabel,
          startedAtMs: ev.atMs,
        });
      },
      onSessionEnd: (ev) => {
        const batch = sessionBuffer.endSession(ev.entityId, ev.atMs, ev.trigger);
        if (batch !== null) distillQueue.push(distiller.distillBatch(batch));
      },
      onBrokerReady: (b) => {
        broker = b;
      },
    });
    await playFiber.inertia;
    assert.ok(broker !== null, '@wisp/play 应装配就绪 PlayBroker');

    // 通过 ctx.play.registerGame 注册两个独立游戏的 GameAdapter
    const adapterAlpha = makeFakeGameAdapter('plugin-alpha', 'star-harbor', 'Star Harbor');
    const adapterBeta = makeFakeGameAdapter('plugin-beta', 'card-arena', 'Card Arena');
    const saveKeyA = saveKeyOf('plugin-alpha');
    const saveKeyB = saveKeyOf('plugin-beta');
    host.rootCtx.play.registerGame(adapterAlpha);
    host.rootCtx.play.registerGame(adapterBeta);

    // 注册模拟游戏内渠道发言工具（原生 Tool Calling + recordExternalSpeech）
    host.rootCtx.tools.register(
      defineTool({
        name: 'game_say',
        description: '在当前游戏世界内向玩家发言。',
        parameters: {
          type: 'object',
          properties: { text: { type: 'string', minLength: 1 } },
          required: ['text'],
          additionalProperties: false,
        },
        mode: 'write',
        loops: ['main'],
        async execute(args, exec) {
          exec.recordExternalSpeech({ channel: 'game', text: args.text });
          exec.concludeTurn();
          return { ok: true, text: args.text };
        },
      }),
    );

    // 订阅 turn/post-commit，将游玩期事件与发言喂入 SessionMemoryBuffer（对齐 kernel-entry.ts）
    host.rootCtx.on('turn/post-commit', (record) => {
      if (record.loopKind !== 'main') return;
      if (sessionBuffer.activeSession(record.entityId) === null) return;

      const isSpeech =
        record.trigger.sourceKind === 'ui-user' ||
        record.trigger.sourceKind === 'external' ||
        record.trigger.sourceKind === 'peer';

      const sourceKind =
        record.trigger.sourceKind === 'external'
          ? 'external-player'
          : record.trigger.sourceKind === 'peer'
            ? 'peer'
            : record.trigger.sourceKind === 'ui-user'
              ? 'ui-user'
              : 'observation';

      if (record.trigger.content.trim() !== '') {
        sessionBuffer.record(record.entityId, {
          eventId: record.eventId,
          sourceKind,
          sourceActorId: record.trigger.sourceActorId,
          salience: isSpeech ? 'normal' : 'high',
          memoryHint: 'highlight',
          isSpeech,
          text: record.trigger.content.trim(),
          timestampMs: record.committedAtMs,
        });
      }

      const spoken =
        record.outcome.externalSpeeches.length > 0
          ? record.outcome.externalSpeeches.map((s) => s.text).join('\n')
          : (record.outcome.text ?? '');
      if (spoken.trim() !== '') {
        sessionBuffer.record(record.entityId, {
          eventId: record.eventId,
          sourceKind: 'self',
          sourceActorId: null,
          salience: 'normal',
          memoryHint: 'highlight',
          isSpeech: true,
          text: `伙伴回复：${spoken.trim()}`,
          timestampMs: record.committedAtMs + 1,
        });
      }
    });

    const ent = await kernel.createEntity({ displayName: 'CrossWisp', persona: BASE_PERSONA });
    const entityId = ent.id;

    // ---- 阶段 1：桌面初次闲聊（通过显式 ui_say 工具输出） ----
    stub.setScript([
      {
        text: '',
        toolCalls: [
          { callId: 'desk-0', name: 'ui_say', arguments: { text: '晚上好呀，随时可以一起玩。' } },
        ],
        stopReason: 'tool_use',
      },
    ]);
    const chat0 = await kernel.actor(entityId).sendUserMessage('晚上好呀');
    assert.equal(chat0.text, '晚上好呀，随时可以一起玩。');

    // ---- 阶段 2：进入游戏 A（star-harbor / world A1）并经历 3 轮互动 ----
    const joinARes = await broker.joinByAddress(entityId, {
      pluginId: 'plugin-alpha',
      address: { host: 'harbor-1.local' },
    });
    assert.equal(joinARes.ok, true);

    stub.setScript([
      {
        text: '',
        toolCalls: [{ callId: 'g-1', name: 'game_say', arguments: { text: '收到，一起看主控台！' } }],
      },
      {
        text: '',
        toolCalls: [{ callId: 'g-2', name: 'game_say', arguments: { text: '小心过载！' } }],
      },
      {
        text: '',
        toolCalls: [{ callId: 'g-3', name: 'game_say', arguments: { text: '太好了，躲过去了！' } }],
      },
    ]);

    await kernel.actor(entityId).sendBodyObservation({
      text: '玩家说：一起去修星港动力核心',
      sourceKind: 'external-player',
      sourceActorId: 'Teacher',
      payload: { salience: 'normal' },
    });
    await kernel.actor(entityId).sendBodyObservation({
      text: '星港动力核心过载警报拉响',
      sourceKind: 'observation',
      payload: { salience: 'high', memoryHint: 'highlight' },
    });
    await kernel.actor(entityId).sendBodyObservation({
      text: '身体自动反应：紧急切断阀门',
      sourceKind: 'observation',
      payload: { salience: 'high' },
    });

    const bufferedA = sessionBuffer.peekItems(entityId);
    assert.ok(bufferedA.length >= 3, `缓冲应至少收集 3 条，实际 ${bufferedA.length}`);
    const evIdsA = [...new Set(bufferedA.map((b) => b.eventId))];
    assert.ok(evIdsA.length >= 3);

    // ---- 阶段 3：离开游戏 A，触发异步提炼 ----
    stub.setScript([
      {
        schemaVersion: DISTILL_SCHEMA_VERSION,
        episodes: [
          {
            summary: '在星港过载警报中紧急切断阀门并修好了动力核心',
            emotionTag: '默契又惊险',
            sourceEventIds: evIdsA.slice(0, 3),
          },
        ],
        profileUpdates: [
          {
            key: 'play_style.crisis',
            category: 'play_style',
            value: '遇到突发危机时果断与伙伴分工应对',
            sourceEventId: evIdsA[0],
          },
        ],
        worldNotes: [
          {
            key: 'dock.valve_north',
            action: 'upsert',
            value: 'ALPHA专用功能笔记：三号泊位备用能源阀在北侧通道',
          },
        ],
      },
    ]);

    const leaveARes = await broker.performLeave(entityId, { reason: '回到桌面休息' });
    assert.equal(leaveARes.ok, true);
    assert.equal(distillQueue.length, 1);
    const distillA = await distillQueue[0];
    assert.equal(distillA.ok, true);
    assert.equal(distillA.status, 'committed');
    assert.equal(distillA.episodesWritten, 1);
    assert.equal(distillA.profileUpdated, 1);
    assert.equal(distillA.worldNotesUpdated, 1);

    // ---- 阶段 4：回到桌面聊无关话题 → 应见 A 高光 + 画像，绝不见 A 的 WorldNotes ----
    stub.setScript([
      {
        text: '',
        toolCalls: [
          {
            callId: 'desk-1',
            name: 'ui_say',
            arguments: { text: '哈哈刚才修动力核心真是惊险！' },
          },
        ],
        stopReason: 'tool_use',
      },
    ]);
    const beforeDesktopIdx = capturedPrompts.length;
    const deskReply = await kernel.actor(entityId).sendUserMessage('今晚喝点热茶歇一歇');
    assert.equal(deskReply.text, '哈哈刚才修动力核心真是惊险！');
    const desktopPrompt = capturedPrompts[beforeDesktopIdx].text;
    assert.ok(
      desktopPrompt.includes('在星港过载警报中紧急切断阀门并修好了动力核心'),
      '桌面应召回 24h 内 A 游戏高光',
    );
    assert.ok(
      desktopPrompt.includes('遇到突发危机时果断与伙伴分工应对'),
      '桌面应注入动态画像',
    );
    assert.ok(!desktopPrompt.includes('ALPHA专用功能笔记'), '桌面严禁泄漏 A 游戏世界功能笔记');
    assert.ok(!desktopPrompt.includes('dock.valve_north'), '桌面严禁泄漏 A 游戏世界笔记键');

    // ---- 阶段 5：切换游戏 B（card-arena / world B1）→ 见 A 高光 + 画像 + B 功能笔记，绝不见 A 功能笔记 ----
    const joinBRes = await broker.joinByAddress(entityId, {
      pluginId: 'plugin-beta',
      address: { host: 'arena-1.local' },
    });
    assert.equal(joinBRes.ok, true);
    await worldNotes.upsert(
      entityId,
      saveKeyB,
      joinBRes.worldKey,
      'arena.deck_plan',
      'BETA专用功能笔记：防守反击卡组留费解场',
    );

    stub.setScript([
      {
        text: '',
        toolCalls: [{ callId: 'b-silent', name: 'stay_silent', arguments: { reason: '观察牌局' } }],
      },
    ]);
    const beforeBetaIdx = capturedPrompts.length;
    await kernel.actor(entityId).sendBodyObservation({
      text: '牌局开局，对手先手出牌',
      sourceKind: 'observation',
      payload: { salience: 'high' },
    });
    const betaPrompt = capturedPrompts[beforeBetaIdx].text;
    assert.ok(
      betaPrompt.includes('在星港过载警报中紧急切断阀门并修好了动力核心'),
      '游戏 B 应可见游戏 A 共同高光',
    );
    assert.ok(betaPrompt.includes('遇到突发危机时果断与伙伴分工应对'), '游戏 B 应可见动态画像');
    assert.ok(betaPrompt.includes('BETA专用功能笔记'), '游戏 B 应渲染当前游戏 B 的功能笔记');
    assert.ok(!betaPrompt.includes('ALPHA专用功能笔记'), '游戏 B 严禁泄漏游戏 A 的功能笔记');

    // ---- 阶段 6：离开游戏 B 重返游戏 A → 恢复仅见 A 功能笔记，零泄漏 B 功能笔记 ----
    await broker.performLeave(entityId, { reason: '切回星港' });
    const rejoinARes = await broker.performJoin(entityId, {
      offerId: 'rejoin-a',
      pluginId: 'plugin-alpha',
      saveKey: saveKeyA,
      worldKey: joinARes.worldKey,
      replaceCurrent: false,
      bypassCooldown: true,
    });
    assert.equal(rejoinARes.ok, true);

    stub.setScript([
      {
        text: '',
        toolCalls: [{ callId: 'a-return-silent', name: 'stay_silent', arguments: { reason: '回到甲板' } }],
      },
    ]);
    const beforeAlphaReturnIdx = capturedPrompts.length;
    await kernel.actor(entityId).sendBodyObservation({
      text: '重新回到星港甲板',
      sourceKind: 'observation',
      payload: { salience: 'high' },
    });
    const alphaReturnPrompt = capturedPrompts[beforeAlphaReturnIdx].text;
    assert.ok(alphaReturnPrompt.includes('ALPHA专用功能笔记'), '重返游戏 A 时应按需恢复游戏 A 的世界功能笔记');
    assert.ok(!alphaReturnPrompt.includes('BETA专用功能笔记'), '重返游戏 A 时严禁泄漏游戏 B 的功能笔记');

    // ---- 阶段 7：跨插件 replaceCurrent=true 直切游戏 B（自动先离场游戏 A 再入场游戏 B，无双世界冲突） ----
    const switchBRes = await broker.performJoin(entityId, {
      offerId: 'switch-to-b',
      pluginId: 'plugin-beta',
      saveKey: saveKeyB,
      worldKey: joinBRes.worldKey,
      replaceCurrent: true,
      bypassCooldown: true,
    });
    assert.equal(switchBRes.ok, true, '跨插件 replaceCurrent=true 应自动离开游戏 A 并切入游戏 B');
    assert.equal(broker.activeWorldOf(entityId)?.pluginId, 'plugin-beta');

    await kernel.stop();
  } finally {
    await kernel.stop().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});

console.log(`\n结果：${passed} 通过，${failed} 失败`);
if (failed > 0) process.exit(1);
