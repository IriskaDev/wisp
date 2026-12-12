/**
 * Integration verification suite for built-in Cordis plugin `@wisp/play` (T2.2 / D4).
 *
 * Uses REAL `@deepseek-ai/cordis`, REAL `CordisHost`, REAL `ToolRegistryService`,
 * REAL `PromptRegistryService`, REAL `@wisp/play` plugin, REAL Desktop projections,
 * and a fake `GameAdapter`.
 *
 * Loads compiled modules from `process.env.WISP_DIST ?? '../dist'`.
 */

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { compileSchema } from '@wisp/plugin-api';
import { check, exitCodeForFailures, summary } from './lib/harness.mjs';

const testsDir = fileURLToPath(new URL('.', import.meta.url));
const distDir = process.env['WISP_DIST']
  ? isAbsolute(process.env['WISP_DIST'])
    ? process.env['WISP_DIST']
    : resolve(testsDir, process.env['WISP_DIST'])
  : resolve(testsDir, '../dist');

const distImport = (relPath) => import(pathToFileURL(join(distDir, relPath)).href);

const { CordisHost } = await distImport('core-plugin/index.js');
const { ToolRegistryService } = await distImport('loop/tool-registry.js');
const { PromptRegistryService } = await distImport('loop/prompt-registry.js');
const { Gate } = await distImport('kernel/gate.js');
const { ManualClock } = await distImport('kernel/clock.js');
const { PlaySaveStore } = await distImport('play/save-store.js');
const { WorldNotesStore } = await distImport('play/world-notes.js');
const { saveKeyOf } = await distImport('play/facade-interface.js');
const { PLAY_CONTROL_METHODS } = await distImport('play/control.js');
const { projectPlayPlugins, projectEntityPlayStatus } = await distImport('desktop/projection.js');
const playPluginMod = await distImport('builtin-plugins/play/index.js');
const playPlugin = playPluginMod.default;

async function test(label, fn) {
  try {
    await fn();
    check(label, true, 'ok');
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
        userVersion: 2,
        ownerInDb: entityId,
        counts: {},
      };
    },
  };
}

function makeFakePersona(entityId) {
  return {
    files: {
      'IDENTITY.md': `Identity of ${entityId}`,
      'CONDUCT.md': 'Stay honest.',
      'SPEECH_STYLE.md': 'Concise.',
      'RELATIONSHIPS.md': 'Teacher',
    },
    fingerprint: `fp-${entityId}`,
    bytes: {
      'IDENTITY.md': 16,
      'CONDUCT.md': 12,
      'SPEECH_STYLE.md': 8,
      'RELATIONSHIPS.md': 7,
    },
  };
}

function makeFakeConfig(entityId, displayName = 'Arona') {
  return {
    schemaVersion: 1,
    id: entityId,
    displayName,
    createdAt: '2026-11-27T00:00:00.000Z',
    updatedAt: '2026-11-27T00:00:00.000Z',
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
  };
}

function makeTrigger(overrides = {}) {
  return {
    eventId: 'evt-1',
    sourceKind: 'ui-user',
    taskType: 'user',
    sourceActorId: 'user-1',
    content: '一起玩吗？',
    allowSilence: false,
    maxStepsPerTurn: 6,
    rootId: null,
    createdAtMs: Date.parse('2026-11-27T12:00:00.000Z'),
    meta: {},
    ...overrides,
  };
}

function makeWorkStamp(entityId) {
  return {
    bootId: 'boot-test-1',
    entityId,
    runEpoch: 1,
    controlEpoch: 1,
    configVersion: 1,
    personaFingerprint: `fp-${entityId}`,
    session: null,
  };
}

function makeExecContext(scope, call) {
  const controller = new AbortController();
  return {
    entityId: scope.entityId,
    loopId: 'main',
    loopKind: 'main',
    turnId: 'turn-1',
    callId: call.callId,
    trigger: makeTrigger(),
    stamp: makeWorkStamp(scope.entityId),
    signal: controller.signal,
    memory: scope.memory,
    concludeTurn() {},
    deferContext() {},
    recordExternalSpeech() {},
  };
}

/** Create a fully wired fake GameAdapter with controllable join/leave/bodyLost hooks. */
function makeFakeGameAdapter(overrides = {}) {
  const joinedCalls = [];
  const leftCalls = [];
  const liveBodies = new Map();
  const bodyLostListeners = new Set();
  let bodySeq = 0;

  const adapter = {
    gameId: 'sandbox-craft',
    pluginId: 'wisp-plugin-fakegame',
    displayName: 'Sandbox Craft',
    addressSchema: {
      type: 'object',
      properties: {
        host: { type: 'string', minLength: 1 },
        port: { type: 'integer', minimum: 1, maximum: 65535 },
        offlineMode: { type: 'boolean' },
      },
      required: ['host', 'port'],
      additionalProperties: false,
    },
    identitySchema: {
      type: 'object',
      properties: {
        username: { type: 'string', minLength: 1 },
      },
      required: ['username'],
      additionalProperties: false,
    },
    identityUsernameOnly: true,
    async join(scope, input) {
      joinedCalls.push({ entityId: scope.entityId, address: input.address, identity: input.identity });
      const bodyId = `fake-body-${++bodySeq}`;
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
    onBodyLost(listener) {
      bodyLostListeners.add(listener);
      return () => {
        bodyLostListeners.delete(listener);
      };
    },
    ...overrides,
  };

  return {
    adapter,
    joinedCalls,
    leftCalls,
    liveBodies,
    bodyLostListeners,
    emitBodyLost(entityId, kind, detail) {
      liveBodies.delete(entityId);
      for (const listener of [...bodyLostListeners]) {
        listener(entityId, kind, detail);
      }
    },
  };
}

/** Spin up a real CordisHost with ToolRegistryService, PromptRegistryService, and @wisp/play. */
async function createRuntime(opts = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'wisp-play-cordis-'));
  const clock = new ManualClock(Date.parse('2026-11-27T12:00:00.000Z'));
  const gate = new Gate();
  gate.setPhase('running');

  const host = new CordisHost({
    kernel: {
      bootId: 'boot-t22',
      dataDir,
      gate,
      clock,
      version: '0.1.0-test',
    },
  });

  // Mount real L1 ToolRegistryService & PromptRegistryService on rootCtx.
  new ToolRegistryService(host.rootCtx);
  new PromptRegistryService(host.rootCtx);

  const worldNotesStore = new WorldNotesStore({
    dataDir,
    now: () => clock.wallNow(),
  });

  const playFiber = host.rootCtx.plugin(playPlugin, {
    worldNotesStore,
    ...(opts.playConfig ?? {}),
  });
  await playFiber.inertia;

  return {
    dataDir,
    clock,
    host,
    rootCtx: host.rootCtx,
    playFiber,
    worldNotesStore,
    async cleanup() {
      await host.dispose();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

async function waitFor(predicate, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

console.log('=== T2.2 · @wisp/play Cordis 插件集成验证 ===');

// ---------------------------------------------------------------------------
// 1. Standard Cordis plugin metadata & pure chat entity zero-pollution
// ---------------------------------------------------------------------------

await test('1. 纯对话实体无游戏/无候选时看到零个 play_* 工具，且 play-situation 返回 null', async () => {
  assert.equal(playPluginMod.name, 'wisp-plugin-play');
  assert.deepEqual([...playPluginMod.inject], ['kernel', 'entities', 'tools', 'prompts', 'control']);
  assert.equal(typeof playPluginMod.apply, 'function');
  assert.equal(typeof playPluginMod.PlayServiceProvider, 'function');

  const rt = await createRuntime();
  try {
    // Register an unrelated tool to prove the restrict predicate only hides play_* tools.
    rt.rootCtx.tools.register({
      name: 'echo_note',
      description: 'unrelated test tool',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      mode: 'read',
      loops: ['main'],
      async execute() {
        return { ok: true };
      },
    });

    const scope = await rt.host.entities.attachEntity({
      entityId: 'ent-chat-only',
      memory: makeFakeMemory('ent-chat-only'),
      persona: makeFakePersona('ent-chat-only'),
      config: makeFakeConfig('ent-chat-only', 'Plana'),
    });

    const trigger = makeTrigger();
    const visibleTools = await rt.rootCtx.tools.listVisible({
      scope,
      loopId: 'main',
      loopKind: 'main',
      trigger,
    });
    const visibleNames = visibleTools.map((t) => t.name);
    assert.ok(visibleNames.includes('echo_note'), '无关工具应保持可见');
    assert.equal(
      visibleNames.filter((n) => n.startsWith('play_')).length,
      0,
      `纯对话实体不应看到任何 play_* 工具，实际：${visibleNames.join(', ')}`,
    );

    // Check play-situation dynamic context renders null.
    const providers = rt.rootCtx.prompts.listContextProviders('main', scope.ctx);
    const playProvider = providers.find((p) => p.name === 'play-situation');
    assert.ok(playProvider !== undefined, '应已注册 play-situation 动态上下文提供器');
    assert.equal(playProvider.order, 30);

    const rendered = await playProvider.render(scope, trigger);
    assert.equal(rendered, null, '纯对话实体 play-situation 必须返回 null（零提示词污染）');

    // Tool schemas must compile cleanly under strict @wisp/plugin-api compileSchema.
    for (const toolName of ['play_join_world', 'play_leave_world']) {
      const meta = rt.rootCtx.tools.get(toolName);
      assert.ok(meta !== undefined, `工具 ${toolName} 应已注册`);
      assert.equal(compileSchema(meta.parameters).ok, true, `${toolName} schema 应严格可编译`);
    }
  } finally {
    await rt.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 2. GameAdapter registration validation, writeOnly rejection, Desktop DTO parity,
//    presence reporting, and redacted play-situation rendering
// ---------------------------------------------------------------------------

await test('2. registerGame 拒绝含 writeOnly 的 addressSchema 与重复 pluginId；play.plugins 对齐桌面端 DTO 且 play-situation 严格脱敏', async () => {
  const rt = await createRuntime();
  try {
    const scope = await rt.host.entities.attachEntity({
      entityId: 'ent-1',
      memory: makeFakeMemory('ent-1'),
      persona: makeFakePersona('ent-1'),
      config: makeFakeConfig('ent-1', 'Arona'),
    });

    // Top-level writeOnly in addressSchema -> rejected.
    const badTop = makeFakeGameAdapter({
      pluginId: 'bad-top-wo',
      addressSchema: {
        type: 'object',
        properties: {
          host: { type: 'string' },
          secretToken: { type: 'string', writeOnly: true },
        },
        required: ['host'],
      },
    });
    assert.throws(
      () => rt.rootCtx.play.registerGame(badTop.adapter),
      (err) => err instanceof Error && /writeOnly/.test(err.message),
      '顶层含 writeOnly: true 的 addressSchema 必须被拒',
    );

    // Nested writeOnly in addressSchema -> rejected.
    const badNested = makeFakeGameAdapter({
      pluginId: 'bad-nested-wo',
      addressSchema: {
        type: 'object',
        properties: {
          host: { type: 'string' },
          auth: {
            type: 'object',
            properties: {
              password: { type: 'string', writeOnly: true },
            },
          },
        },
        required: ['host'],
      },
    });
    assert.throws(
      () => rt.rootCtx.play.registerGame(badNested.adapter),
      (err) => err instanceof Error && /writeOnly/.test(err.message),
      '嵌套含 writeOnly: true 的 addressSchema 也必须被拒',
    );

    // Valid adapter registration succeeds.
    const fake = makeFakeGameAdapter();
    const disposeFake = rt.rootCtx.play.registerGame(fake.adapter);

    // Duplicate pluginId rejected.
    assert.throws(
      () => rt.rootCtx.play.registerGame(fake.adapter),
      (err) => err instanceof Error && /重复注册|已注册/.test(err.message),
      '重复 pluginId 必须被拒',
    );

    // Invalid speechChannel declarations rejected.
    const badSpeechCases = [
      { label: 'speechChannel=null', speechChannel: null },
      { label: 'empty channel', speechChannel: { channel: '  ', toolName: 'game_say' } },
      { label: 'untrimmed channel', speechChannel: { channel: ' game ', toolName: 'game_say' } },
      { label: 'untrimmed toolName', speechChannel: { channel: 'game', toolName: ' game_say ' } },
      { label: 'reserved channel ui', speechChannel: { channel: 'ui', toolName: 'game_say' } },
      { label: 'reserved channel peer:*', speechChannel: { channel: 'peer:other', toolName: 'game_say' } },
      { label: 'reserved toolName ui_say', speechChannel: { channel: 'game', toolName: 'ui_say' } },
      { label: 'reserved toolName stay_silent', speechChannel: { channel: 'game', toolName: 'stay_silent' } },
      { label: 'reserved toolName message_peer', speechChannel: { channel: 'game', toolName: 'message_peer' } },
    ];
    badSpeechCases.forEach((tc, idx) => {
      assert.throws(
        () =>
          rt.rootCtx.play.registerGame(
            makeFakeGameAdapter({
              pluginId: `bad-speech-${idx}`,
              speechChannel: tc.speechChannel,
            }).adapter,
          ),
        (err) => err instanceof Error && /speechChannel/.test(err.message),
        `非法 speechChannel(${tc.label}) 必须被拒绝`,
      );
    });

    // play.plugins via ctx.control -> Desktop DTO parity via real projectPlayPlugins.
    const pluginsRes = await rt.host.control.dispatch('play.plugins', {});
    assert.ok(Array.isArray(pluginsRes.plugins), 'play.plugins 应返回 { plugins } 信封');
    const projected = projectPlayPlugins(pluginsRes.plugins);
    assert.equal(projected.length, 1);
    assert.equal(projected[0].pluginId, 'wisp-plugin-fakegame');
    assert.equal(projected[0].displayName, 'Sandbox Craft');
    assert.equal(projected[0].gameId, 'sandbox-craft');
    assert.equal(projected[0].ready, true);
    assert.equal(projected[0].identityUsernameOnly, true);
    assert.deepEqual(projected[0].identityFieldNames, ['username']);
    assert.deepEqual(
      projected[0].addressFields.map((f) => `${f.name}:${f.type}:${f.required}`),
      ['host:string:true', 'port:integer:true', 'offlineMode:boolean:false'],
    );

    // Invalid address rejected by play.presence.report (missing required port).
    await assert.rejects(
      () =>
        rt.host.control.dispatch('play.presence.report', {
          pluginId: 'wisp-plugin-fakegame',
          label: '坏地址服',
          address: { host: '10.20.30.40' },
        }),
      (err) => err && err.code === 'PRESENCE_ADDRESS_INVALID',
      '缺少必填字段的地址必须被 addressSchema 拒绝',
    );

    // Report valid user presence with sensitive raw IP/port and clean human label.
    const reportRes = await rt.host.control.dispatch('play.presence.report', {
      pluginId: 'wisp-plugin-fakegame',
      label: '老师的生存服',
      address: { host: '10.20.30.40', port: 25565, offlineMode: true },
    });
    assert.equal(reportRes.ok, true);
    assert.ok(!JSON.stringify(reportRes).includes('10.20.30.40'), 'presence.report 不应回显原始地址');

    // play_join_world now visible on main loop; play_leave_world still hidden.
    const trigger = makeTrigger();
    const visibleMain = await rt.rootCtx.tools.listVisible({
      scope,
      loopId: 'main',
      loopKind: 'main',
      trigger,
    });
    const mainToolNames = visibleMain.map((t) => t.name);
    assert.ok(mainToolNames.includes('play_join_world'), '存在可加入候选时 play_join_world 应可见');
    assert.ok(!mainToolNames.includes('play_leave_world'), '未在世界时 play_leave_world 应隐藏');

    // Background loop ('reflection') sees ZERO play_* tools and ZERO play-situation providers.
    const visibleBg = await rt.rootCtx.tools.listVisible({
      scope,
      loopId: 'reflection-1',
      loopKind: 'reflection',
      trigger,
    });
    assert.equal(
      visibleBg.filter((t) => t.name.startsWith('play_')).length,
      0,
      '后台 reflection 循环不应看到任何 play_* 工具',
    );
    const bgProviders = rt.rootCtx.prompts.listContextProviders('reflection', scope.ctx);
    assert.equal(
      bgProviders.some((p) => p.name === 'play-situation'),
      false,
      '后台 reflection 循环不应看到 play-situation 动态上下文',
    );

    // Rendered play-situation contains redacted offerId & label, NEVER raw address/credentials.
    const playProvider = rt.rootCtx.prompts
      .listContextProviders('main', scope.ctx)
      .find((p) => p.name === 'play-situation');
    const situation = await rt.rootCtx.play.situationOf('ent-1');
    assert.equal(situation.offers.length, 1);
    const offerId = situation.offers[0].offerId;

    const rendered = await playProvider.render(scope, trigger);
    assert.equal(typeof rendered, 'string');
    assert.ok(rendered.includes(offerId), 'play-situation 应包含 offerId');
    assert.ok(rendered.includes('老师的生存服'), 'play-situation 应包含人类可读标签');
    for (const forbidden of ['10.20.30.40', '25565', 'Arona', 'username']) {
      assert.ok(
        !rendered.includes(forbidden),
        `play-situation 绝不能泄露原始地址或身份凭据 (${forbidden})，实际：\n${rendered}`,
      );
    }

    disposeFake();
  } finally {
    await rt.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 3. Invoking play_join_world, default entity displayName identity, visibility flip,
//    world notes rendering, save persistence, and play_leave_world
// ---------------------------------------------------------------------------

await test('3. 调用 play_join_world 以默认实体名入服、切换工具显隐、持久化 in-world 并渲染世界功能笔记', async () => {
  const rt = await createRuntime();
  try {
    const scope = await rt.host.entities.attachEntity({
      entityId: 'ent-arona',
      memory: makeFakeMemory('ent-arona'),
      persona: makeFakePersona('ent-arona'),
      config: makeFakeConfig('ent-arona', 'Arona'),
    });

    const fake = makeFakeGameAdapter();
    rt.rootCtx.play.registerGame(fake.adapter);

    await rt.host.control.dispatch('play.presence.report', {
      pluginId: 'wisp-plugin-fakegame',
      label: '基沃托斯生存服',
      address: { host: '198.51.100.7', port: 25570, offlineMode: true },
    });

    const sitBefore = await rt.rootCtx.play.situationOf('ent-arona');
    const offerId = sitBefore.offers[0].offerId;

    // Invoke play_join_world via REAL ToolRegistryService 6-stage pipeline.
    const [joinExecResult] = await rt.rootCtx.tools.executeBatch(
      [{ callId: 'call-join-1', name: 'play_join_world', arguments: { offerId } }],
      (call) => makeExecContext(scope, call),
      scope.ctx,
    );

    assert.equal(joinExecResult.isError, false, `play_join_world 不应失败：${joinExecResult.content}`);
    assert.ok(joinExecResult.content.includes('基沃托斯生存服'), '结果应提及世界标签');
    for (const leak of ['198.51.100.7', '25570', 'Arona']) {
      assert.ok(
        !joinExecResult.content.includes(leak),
        `play_join_world 输出不得泄露原始地址或凭据 (${leak})`,
      );
    }

    // Verify adapter.join was invoked with derived default displayName identity.
    assert.equal(fake.joinedCalls.length, 1);
    assert.equal(fake.joinedCalls[0].entityId, 'ent-arona');
    assert.deepEqual(fake.joinedCalls[0].identity, { username: 'Arona' });
    assert.deepEqual(fake.joinedCalls[0].address, {
      host: '198.51.100.7',
      port: 25570,
      offlineMode: true,
    });

    // Save state persisted on disk as 'in-world'.
    const saveStore = new PlaySaveStore({ dataDir: rt.dataDir });
    const saveKey = saveKeyOf('wisp-plugin-fakegame');
    const persisted = await saveStore.read('ent-arona', 'wisp-plugin-fakegame', 'sandbox-craft', saveKey);
    assert.equal(persisted.exists, true);
    assert.equal(persisted.save.current.state, 'in-world');
    const worldKey = persisted.save.current.worldKey;

    // Desktop play.status DTO parity & zero identity value leakage.
    const statusRes = await rt.host.control.dispatch('play.status', { entityId: 'ent-arona' });
    const projectedStatus = projectEntityPlayStatus(statusRes);
    assert.equal(projectedStatus.entityId, 'ent-arona');
    assert.equal(projectedStatus.games.length, 1);
    assert.equal(projectedStatus.games[0].state, 'in-world');
    assert.equal(projectedStatus.games[0].worldLabel, '基沃托斯生存服');
    assert.equal(projectedStatus.games[0].joinCount, 1);
    assert.ok(!JSON.stringify(statusRes).includes('Arona'), 'play.status 不得回显身份值');
    assert.ok(!JSON.stringify(statusRes).includes('198.51.100.7'), 'play.status 不得回显服务器地址');

    // Visibility flipped: play_leave_world now appears!
    const visibleAfterJoin = await rt.rootCtx.tools.listVisible({
      scope,
      loopId: 'main',
      loopKind: 'main',
      trigger: makeTrigger(),
    });
    assert.ok(
      visibleAfterJoin.some((t) => t.name === 'play_leave_world'),
      '入服后 play_leave_world 应可见',
    );

    // Upsert active world note and confirm play-situation appends it while in-world.
    await rt.worldNotesStore.upsert('ent-arona', saveKey, worldKey, 'home_base', '白桦木小屋在河边');
    const playProvider = rt.rootCtx.prompts
      .listContextProviders('main', scope.ctx)
      .find((p) => p.name === 'play-situation');
    const renderedInWorld = await playProvider.render(scope, makeTrigger());
    assert.ok(renderedInWorld.includes('[当前世界功能笔记]'), '在世界内应追加当前世界功能笔记');
    assert.ok(renderedInWorld.includes('白桦木小屋在河边'), '应渲染已保存的世界笔记内容');
    assert.ok(!renderedInWorld.includes('198.51.100.7'), '含世界笔记时仍不得泄露原始地址');

    // Invoke play_leave_world tool -> calls adapter.leave & updates save back to idle.
    const [leaveExecResult] = await rt.rootCtx.tools.executeBatch(
      [{ callId: 'call-leave-1', name: 'play_leave_world', arguments: { reason: '先休息一下' } }],
      (call) => makeExecContext(scope, call),
      scope.ctx,
    );
    assert.equal(leaveExecResult.isError, false, `play_leave_world 不应失败：${leaveExecResult.content}`);
    assert.equal(fake.leftCalls.length, 1);
    assert.equal(fake.leftCalls[0].reason, '先休息一下');

    const afterLeave = await saveStore.read('ent-arona', 'wisp-plugin-fakegame', 'sandbox-craft', saveKey);
    assert.equal(afterLeave.save.current.state, 'idle');

    const visibleAfterLeave = await rt.rootCtx.tools.listVisible({
      scope,
      loopId: 'main',
      loopKind: 'main',
      trigger: makeTrigger(),
    });
    assert.ok(
      !visibleAfterLeave.some((t) => t.name === 'play_leave_world'),
      '离服后 play_leave_world 应重新隐藏',
    );
  } finally {
    await rt.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 4. Adapter firing onBodyLost -> save transitions back to 'idle' + user accounts & sighting
// ---------------------------------------------------------------------------

await test('4. adapter 触发 onBodyLost(lost/kicked) 同步回写存档为 idle；账号/身份/目击接口完整可用', async () => {
  const rt = await createRuntime();
  try {
    const scope = await rt.host.entities.attachEntity({
      entityId: 'ent-plana',
      memory: makeFakeMemory('ent-plana'),
      persona: makeFakePersona('ent-plana'),
      config: makeFakeConfig('ent-plana', 'Plana'),
    });

    const fake = makeFakeGameAdapter();
    rt.rootCtx.play.registerGame(fake.adapter);

    const reportRes = await rt.host.control.dispatch('play.presence.report', {
      pluginId: 'wisp-plugin-fakegame',
      label: '夏莱测试服',
      address: { host: '203.0.113.9', port: 25565 },
    });
    const addressDigest = reportRes.addressDigest;

    // Configure entity identity via play.identity.set (must not echo value).
    const setIdRes = await rt.host.control.dispatch('play.identity.set', {
      entityId: 'ent-plana',
      pluginId: 'wisp-plugin-fakegame',
      identity: { username: 'PlanaBot' },
    });
    assert.equal(setIdRes.ok, true);
    assert.deepEqual(setIdRes.keys, ['username']);
    assert.ok(!JSON.stringify(setIdRes).includes('PlanaBot'), 'play.identity.set 不得回显身份值');

    const getIdRes = await rt.host.control.dispatch('play.identity.get', {
      entityId: 'ent-plana',
      pluginId: 'wisp-plugin-fakegame',
    });
    assert.equal(getIdRes.present, true);
    assert.equal(getIdRes.mode, 'configured');
    assert.ok(!JSON.stringify(getIdRes).includes('PlanaBot'), 'play.identity.get 不得回显身份值');

    // Join world via play_join_world -> should use configured identity 'PlanaBot'.
    const sit = await rt.rootCtx.play.situationOf('ent-plana');
    const [joinRes] = await rt.rootCtx.tools.executeBatch(
      [{ callId: 'call-j', name: 'play_join_world', arguments: { offerId: sit.offers[0].offerId } }],
      (call) => makeExecContext(scope, call),
      scope.ctx,
    );
    assert.equal(joinRes.isError, false);
    assert.deepEqual(fake.joinedCalls[0].identity, { username: 'PlanaBot' });

    // User account registration via play.user-accounts.set -> synchronous isUserAccount + recordSighting.
    await rt.host.control.dispatch('play.user-accounts.set', {
      pluginId: 'wisp-plugin-fakegame',
      account: 'Sensei',
      note: '老师的测试账号',
    });
    assert.equal(rt.rootCtx.play.isUserAccount('wisp-plugin-fakegame', 'Sensei'), true);
    assert.equal(rt.rootCtx.play.isUserAccount(null, 'Sensei'), true);
    assert.equal(rt.rootCtx.play.isUserAccount('wisp-plugin-fakegame', 'Stranger'), false);

    // Clear presence and verify recordSighting re-establishes presence from entity save.
    await rt.host.control.dispatch('play.presence.clear', {});
    const clearedSnap = await rt.host.control.dispatch('play.presence.get', {});
    assert.equal(clearedSnap.current, null);

    await rt.rootCtx.play.recordSighting({
      pluginId: 'wisp-plugin-fakegame',
      addressDigest,
      speakerName: 'Sensei',
    });
    const sightedSnap = await rt.host.control.dispatch('play.presence.get', {});
    assert.ok(sightedSnap.current !== null, 'recordSighting 应基于实体世界簿恢复用户位置');
    assert.equal(sightedSnap.current.source, 'in-game-sighting');

    // Simulate adapter firing onBodyLost(entityId, 'lost', 'kicked').
    fake.emitBodyLost('ent-plana', 'lost', 'kicked');

    const saveStore = new PlaySaveStore({ dataDir: rt.dataDir });
    const saveKey = saveKeyOf('wisp-plugin-fakegame');
    await waitFor(async () => {
      const read = await saveStore.read('ent-plana', 'wisp-plugin-fakegame', 'sandbox-craft', saveKey);
      return read.save.current.state === 'idle';
    });

    const afterLost = await saveStore.read('ent-plana', 'wisp-plugin-fakegame', 'sandbox-craft', saveKey);
    assert.equal(afterLost.save.current.state, 'idle', 'onBodyLost 后存档 current 必须回落为 idle');
    assert.ok(
      afterLost.save.history.some((h) => h.kind === 'leave' && h.note && h.note.includes('lost')),
      'onBodyLost 应记录离场历史',
    );
  } finally {
    await rt.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 5. Cordis fiber disposal: unloading game plugin unregisters GameAdapter;
//    unloading @wisp/play removes all play.* RPC methods, play_* tools, and play-situation
// ---------------------------------------------------------------------------

await test('5. 卸载游戏插件 Fiber 自动注销 GameAdapter；卸载 @wisp/play 彻底清除 play.* RPC、play_* 工具与 play-situation', async () => {
  const rt = await createRuntime();
  try {
    const scope = await rt.host.entities.attachEntity({
      entityId: 'ent-lifecycle',
      memory: makeFakeMemory('ent-lifecycle'),
      persona: makeFakePersona('ent-lifecycle'),
      config: makeFakeConfig('ent-lifecycle', 'Shiroko'),
    });

    const fake = makeFakeGameAdapter();

    // Load a separate Cordis game plugin that injects `play` and registers via ctx.play.registerGame.
    const gamePlugin = {
      name: 'fake-game-plugin',
      inject: ['play'],
      apply(ctx) {
        ctx.play.registerGame(fake.adapter);
      },
    };
    const gameFiber = rt.rootCtx.plugin(gamePlugin);
    await gameFiber.inertia;

    // Verify adapter is live & bind entity into world so we also verify disconnect on unload.
    const pluginsBefore = await rt.host.control.dispatch('play.plugins', {});
    assert.equal(pluginsBefore.plugins.length, 1);
    assert.equal(fake.bodyLostListeners.size, 1);

    await rt.host.control.dispatch('play.presence.report', {
      pluginId: 'wisp-plugin-fakegame',
      label: '阿拜多斯服',
      address: { host: '127.0.0.1', port: 25565 },
    });
    const sit = await rt.rootCtx.play.situationOf('ent-lifecycle');
    await rt.rootCtx.tools.executeBatch(
      [{ callId: 'call-lc-1', name: 'play_join_world', arguments: { offerId: sit.offers[0].offerId } }],
      (call) => makeExecContext(scope, call),
      scope.ctx,
    );
    assert.equal(fake.liveBodies.has('ent-lifecycle'), true);

    // Unload game plugin fiber -> GameAdapter auto-unregisters, unsubscribes onBodyLost, leaves active bindings.
    await gameFiber.dispose();

    const pluginsAfterGameUnload = await rt.host.control.dispatch('play.plugins', {});
    assert.equal(pluginsAfterGameUnload.plugins.length, 0, '卸载游戏插件后 play.plugins 应立即清空');
    assert.equal(fake.bodyLostListeners.size, 0, '卸载游戏插件后应取消订阅 onBodyLost');
    assert.equal(fake.leftCalls.length, 1, '卸载游戏插件后应自动断开活跃身体绑定');
    assert.equal(fake.leftCalls[0].reason, 'adapter-unregistered');

    // Unload @wisp/play fiber -> all play.* RPC methods, play_* tools, and play-situation removed!
    await rt.playFiber.dispose();

    for (const method of PLAY_CONTROL_METHODS) {
      assert.equal(rt.host.control.has(method), false, `卸载 @wisp/play 后应移除 RPC：${method}`);
      await assert.rejects(
        () => rt.host.control.dispatch(method, {}),
        (err) => err && err.code === 'METHOD_NOT_FOUND',
        `调用已卸载的 ${method} 应抛 METHOD_NOT_FOUND`,
      );
    }

    assert.equal(rt.rootCtx.tools.get('play_join_world'), undefined, '卸载 @wisp/play 后应移除 play_join_world');
    assert.equal(rt.rootCtx.tools.get('play_leave_world'), undefined, '卸载 @wisp/play 后应移除 play_leave_world');
    assert.equal(
      rt.rootCtx.prompts.listContextProviders('main', scope.ctx).some((p) => p.name === 'play-situation'),
      false,
      '卸载 @wisp/play 后应移除 play-situation',
    );
  } finally {
    await rt.cleanup();
  }
});

summary('T2.2 @wisp/play Cordis 插件集成测试');
process.exit(exitCodeForFailures());
