/**
 * C38 端到端实服验证：真实 `CordisHost` + `@wisp/play` + 真实 `@wisp/plugin-minecraft` 同进程集成。
 *
 * 验证完整链路：
 *   1. 离线地址校验（无服务器依赖）：非法地址在绑定前被 `MC_ADDRESS_SCHEMA` / `GameAdapterRegistry` 拒绝并记入存档；
 *   2. 实服闭环（需 `127.0.0.1:25565` 可达且 `../../wisp-plugin-minecraft/dist/index.js` 存在，否则如实 SKIP）：
 *      - 同进程挂载真实 `CordisHost` + `ToolRegistryService` + `PromptRegistryService` + `@wisp/play` + `@wisp/plugin-minecraft`；
 *      - 挂载实体 `e-live-c38`，保存世界地址与身份（`username`）到 `PlaySaveStore`，上报 `UserPresence`；
 *      - 验证 `broker.situationOf('e-live-c38')` 将 `userIsHere` 候选排第一；
 *      - 调用 `broker.performJoin()` -> 经 `McGameAdapter` 建立真实 Mineflayer 连接；
 *      - 验证全部 10 个 `mc_*` 工具挂载到实体 `ToolRegistry`，`mc-world-view` 动态上下文渲染实时坐标与体征；
 *      - 验证 `PlaySaveStore` 持久化 `current.state === 'in-world'` 与 `joinCount === 1`；
 *      - 经真实 `ToolRegistryService.executeBatch`（6 阶段流水线）执行 `mc_say` 与 `mc_run_behavior('look_around')`；
 *      - 干净离服（`broker.performLeave`），验证 `mc_*` 工具与动态上下文完全卸载、存档回归 `idle`，并销毁宿主。
 */

import assert from 'node:assert/strict';
import { access, mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const testsDir = fileURLToPath(new URL('.', import.meta.url));
const distDir = process.env['WISP_DIST']
  ? isAbsolute(process.env['WISP_DIST'])
    ? process.env['WISP_DIST']
    : resolve(testsDir, process.env['WISP_DIST'])
  : resolve(testsDir, '../dist');

const mcPluginDistPath = resolve(testsDir, '../../wisp-plugin-minecraft/dist/index.js');

const distImport = (relPath) => import(pathToFileURL(join(distDir, relPath)).href);

const { CordisHost } = await distImport('core-plugin/index.js');
const { ToolRegistryService } = await distImport('loop/tool-registry.js');
const { PromptRegistryService } = await distImport('loop/prompt-registry.js');
const { Gate } = await distImport('kernel/gate.js');
const { ManualClock } = await distImport('kernel/clock.js');
const { PlaySaveStore } = await distImport('play/save-store.js');
const { saveKeyOf } = await distImport('play/facade-interface.js');
const playPluginMod = await distImport('builtin-plugins/play/index.js');
const playPlugin = playPluginMod.default;

const HOST = process.env['WISP_MC_HOST'] ?? '127.0.0.1';
const PORT = Number(process.env['WISP_MC_PORT'] ?? 25565);
const SUFFIX = String(Date.now()).slice(-5);
const USERNAME = process.env['WISP_MC_USERNAME'] ?? `wispC38_${SUFFIX}`;

let checks = 0;
let failures = 0;
let skipped = 0;

async function check(name, fn) {
  checks += 1;
  try {
    await fn();
    console.log('  PASS ' + name);
  } catch (err) {
    failures += 1;
    console.log('  FAIL ' + name + ': ' + (err instanceof Error ? err.stack ?? err.message : String(err)));
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(predicate, timeoutMs = 15_000, intervalMs = 80) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(intervalMs);
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

function probeServer(host, port, timeoutMs = 2000) {
  return new Promise((resolveProbe) => {
    const sock = net.createConnection({ host, port });
    const done = (v) => {
      sock.destroy();
      resolveProbe(v);
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error', () => done(false));
  });
}

async function fileExists(p) {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

function makeFakeMemory(entityId) {
  return {
    ownerBadge: `owner:${entityId}`,
    async append() {},
    async readRecent() { return []; },
    async search() { return []; },
    async recall() { return { profile: [], recentEpisodes: [], matchedMemories: [] }; },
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
      'RELATIONSHIPS.md': 'Sensei',
    },
    fingerprint: `fp-${entityId}`,
    bytes: {
      'IDENTITY.md': 16,
      'CONDUCT.md': 12,
      'SPEECH_STYLE.md': 8,
      'RELATIONSHIPS.md': 6,
    },
  };
}

function makeFakeConfig(entityId, displayName) {
  return {
    schemaVersion: 1,
    id: entityId,
    displayName,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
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
    eventId: 'evt-c38-1',
    sourceKind: 'ui-user',
    taskType: 'user',
    sourceActorId: 'user-1',
    content: '一起进 MC 看看',
    allowSilence: false,
    maxStepsPerTurn: 6,
    rootId: null,
    createdAtMs: Date.now(),
    meta: {},
    ...overrides,
  };
}

function makeExecContext(scope, call, externalSpeeches) {
  const controller = new AbortController();
  return {
    entityId: scope.entityId,
    loopId: 'main',
    loopKind: 'main',
    turnId: 'turn-c38-1',
    callId: call.callId,
    trigger: makeTrigger(),
    stamp: {
      bootId: 'boot-c38',
      entityId: scope.entityId,
      runEpoch: 1,
      controlEpoch: 1,
      configVersion: 1,
      personaFingerprint: `fp-${scope.entityId}`,
      session: null,
    },
    signal: controller.signal,
    memory: scope.memory,
    concludeTurn() {},
    deferContext() {},
    recordExternalSpeech(entry) {
      externalSpeeches.push(entry);
    },
  };
}

/** 启动真实 CordisHost + ToolRegistryService + PromptRegistryService + @wisp/play + 可选 MC 插件。 */
async function createCordisPlayRuntime({ loadRealMcPlugin = false, mcConfig = {} } = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'wisp-c38-'));
  const clock = new ManualClock(Date.now());
  const gate = new Gate();
  gate.setPhase('running');

  const host = new CordisHost({
    kernel: {
      bootId: 'boot-c38',
      dataDir,
      gate,
      clock,
      version: '0.2.0',
    },
  });

  new ToolRegistryService(host.rootCtx);
  new PromptRegistryService(host.rootCtx);

  let broker = null;
  const playFiber = host.rootCtx.plugin(playPlugin, {
    worldNotesStore: null,
    onBrokerReady: (b) => {
      broker = b;
    },
  });
  await playFiber.inertia;
  assert.ok(broker !== null, '@wisp/play 应通过 onBrokerReady 暴露 PlayBroker');

  let mcFiber = null;
  let mcExports = null;
  if (loadRealMcPlugin) {
    mcExports = await import(pathToFileURL(mcPluginDistPath).href);
    mcFiber = host.rootCtx.plugin(mcExports.default, {
      dataDir,
      speechMinIntervalMs: 100,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      behaviorTimeoutMs: 20_000,
      ...mcConfig,
    });
    await mcFiber.inertia;
  }

  return {
    dataDir,
    host,
    broker,
    playFiber,
    mcFiber,
    mcExports,
    async cleanup() {
      await host.dispose();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

const hasMcDist = await fileExists(mcPluginDistPath);
const online = await probeServer(HOST, PORT);

console.log('=== C38 · CordisHost + @wisp/play + @wisp/plugin-minecraft 端到端验证 ===\n');

// ============ 1. 离线验证（无外部 MC 服务器依赖） ============

await check('地址不合 schema 时在绑定前就被拒（不会发起连接且失败计入存档）', async () => {
  const rt = await createCordisPlayRuntime({ loadRealMcPlugin: hasMcDist });
  try {
    // 若 MC 插件未构建，则注册同构测试适配器以保持离线校验可用
    const pluginId = 'wisp-plugin-minecraft';
    if (!hasMcDist) {
      rt.host.rootCtx.play.registerGame({
        gameId: 'minecraft',
        pluginId,
        displayName: 'Minecraft',
        addressSchema: {
          type: 'object',
          properties: {
            host: { type: 'string', minLength: 1 },
            port: { type: 'integer', minimum: 1, maximum: 65535 },
            version: { type: 'string' },
            offlineMode: { type: 'boolean' },
          },
          required: ['host', 'port'],
          additionalProperties: false,
        },
        identitySchema: {
          type: 'object',
          properties: { username: { type: 'string', minLength: 1 } },
          required: ['username'],
          additionalProperties: false,
        },
        identityUsernameOnly: true,
        async join() {
          throw new Error('地址非法时绝不应调用 adapter.join');
        },
        async leave() {},
        isBodyLive() { return false; },
        onBodyLost() { return () => {}; },
      });
    }

    await rt.host.entities.attachEntity({
      entityId: 'e-offline-bad-addr',
      memory: makeFakeMemory('e-offline-bad-addr'),
      persona: makeFakePersona('e-offline-bad-addr'),
      config: makeFakeConfig('e-offline-bad-addr', 'OfflineProbe'),
    });

    // play.presence.report 拒绝缺 port 的地址
    await assert.rejects(
      () =>
        rt.host.control.dispatch('play.presence.report', {
          pluginId,
          label: 'bad-mc',
          address: { host: '127.0.0.1' },
        }),
      (err) => err && err.code === 'PRESENCE_ADDRESS_INVALID',
      '缺少 port 的地址必须被 addressSchema 拒绝',
    );

    const saves = new PlaySaveStore({ dataDir: rt.dataDir });
    const saveKey = saveKeyOf(pluginId);
    await saves.update('e-offline-bad-addr', pluginId, 'minecraft', saveKey, (s) => ({
      ...s,
      identity: { values: { username: 'probe' }, secretRefs: {} },
      worlds: [
        {
          worldKey: 'wk-bad',
          label: 'bad',
          address: { host: '127.0.0.1' }, // 缺必填 port
          addressDigest: 'd-bad',
          origin: 'self-discovered',
          firstSeenAt: '2026-11-27T10:00:00.000Z',
          lastJoinAttemptAt: null,
          lastJoinResult: null,
          lastJoinedAt: null,
          joinCount: 0,
          failStreak: 0,
        },
      ],
    }));

    const joinRes = await rt.broker.performJoin('e-offline-bad-addr', {
      offerId: 'offer-bad',
      pluginId,
      saveKey,
      worldKey: 'wk-bad',
      replaceCurrent: false,
    });
    assert.equal(joinRes.ok, false, '地址不合法时 performJoin 必须失败');
    assert.equal(joinRes.reason, 'address-invalid');

    const after = await saves.read('e-offline-bad-addr', pluginId, 'minecraft', saveKey);
    assert.equal(after.save.worlds[0].failStreak, 1, '失败次数应记入存档');
  } finally {
    await rt.cleanup();
  }
});

// ============ 2. 真实 MC 服务器全链路同进程集成 ============

if (!online) {
  skipped += 1;
  console.log(`  SKIP 真实服务器用例：${HOST}:${String(PORT)} 不可达`);
} else if (!hasMcDist) {
  skipped += 1;
  console.log(`  SKIP 真实服务器用例：缺少 ${mcPluginDistPath}`);
} else {
  await check(
    `同进程 CordisHost + @wisp/play + @wisp/plugin-minecraft 加入真实服务器 ${HOST}:${String(PORT)} 全闭环`,
    async () => {
      const rt = await createCordisPlayRuntime({ loadRealMcPlugin: true });
      const entityId = 'e-live-c38';
      const pluginId = 'wisp-plugin-minecraft';
      const saveKey = saveKeyOf(pluginId);
      const address = { host: HOST, port: PORT, offlineMode: true };

      try {
        // 确认 @wisp/plugin-minecraft 已通过 ctx.play.registerGame 注册进 @wisp/play
        const pluginsRes = await rt.host.control.dispatch('play.plugins', {});
        assert.ok(
          pluginsRes.plugins.some((p) => p.pluginId === pluginId && p.gameId === 'minecraft'),
          `play.plugins 应包含 ${pluginId}`,
        );

        const scope = await rt.host.entities.attachEntity({
          entityId,
          memory: makeFakeMemory(entityId),
          persona: makeFakePersona(entityId),
          config: makeFakeConfig(entityId, 'PlanaC38'),
        });

        // 1) 上报用户在目标 MC 服，获取规范 addressDigest
        const reportRes = await rt.host.control.dispatch('play.presence.report', {
          pluginId,
          label: '本地测试 MC 服',
          address,
        });
        assert.equal(reportRes.ok, true);
        const addressDigest = reportRes.addressDigest;
        assert.equal(typeof addressDigest, 'string');

        // 2) 在 PlaySaveStore 写入实体身份（username）与世界地址条目
        const saves = new PlaySaveStore({ dataDir: rt.dataDir });
        await saves.update(entityId, pluginId, 'minecraft', saveKey, (s) => ({
          ...s,
          identity: { values: { username: USERNAME }, secretRefs: {} },
          worlds: [
            {
              worldKey: 'wk-live-c38',
              label: '本地测试 MC 服',
              address,
              addressDigest,
              origin: 'user-presence',
              firstSeenAt: new Date().toISOString(),
              lastJoinAttemptAt: null,
              lastJoinResult: null,
              lastJoinedAt: null,
              joinCount: 0,
              failStreak: 0,
            },
          ],
        }));

        // 3) 验证 broker.situationOf 将 userIsHere 候选排第一
        const sit = await rt.broker.situationOf(entityId);
        assert.ok(sit.offers.length >= 1, 'situationOf 应产出至少一个可加入候选');
        assert.equal(sit.offers[0].userIsHere, true, '用户在的服应排第一位');
        const topOffer = sit.offers[0];

        // 4) 入服前零个 mc_* 工具
        const visibleBefore = await rt.host.rootCtx.tools.listVisible({
          scope,
          loopId: 'main',
          loopKind: 'main',
          trigger: makeTrigger(),
        });
        assert.equal(
          visibleBefore.filter((t) => t.name.startsWith('mc_')).length,
          0,
          '入服前不应挂载任何 mc_* 工具',
        );

        // 5) 通过 PlayBroker.performJoin -> GameAdapterRegistry -> McGameAdapter 建立真实 Mineflayer 连接
        const joinRes = await rt.broker.performJoin(entityId, {
          offerId: topOffer.offerId,
          pluginId,
          saveKey,
          worldKey: 'wk-live-c38',
          replaceCurrent: false,
        });
        assert.equal(joinRes.ok, true, `broker.performJoin 应成功：${JSON.stringify(joinRes)}`);
        assert.ok(joinRes.bodyId.startsWith(`mc-${entityId}-`), `bodyId 前缀不符：${joinRes.bodyId}`);

        // 6) 验证 PlaySaveStore 持久化 in-world 与 joinCount === 1
        const savedInWorld = await saves.read(entityId, pluginId, 'minecraft', saveKey);
        assert.equal(savedInWorld.exists, true);
        assert.equal(savedInWorld.save.current.state, 'in-world');
        assert.equal(savedInWorld.save.current.worldKey, 'wk-live-c38');
        const worldRec = savedInWorld.save.worlds.find((w) => w.worldKey === 'wk-live-c38');
        assert.ok(worldRec !== undefined);
        assert.equal(worldRec.joinCount, 1);
        assert.equal(worldRec.failStreak, 0);

        // 7) 验证全部 10 个 mc_* 工具已挂载到实体 ToolRegistry
        const visibleAfterJoin = await rt.host.rootCtx.tools.listVisible({
          scope,
          loopId: 'main',
          loopKind: 'main',
          trigger: makeTrigger(),
        });
        const mcToolNames = visibleAfterJoin
          .map((t) => t.name)
          .filter((n) => n.startsWith('mc_'))
          .sort();
        const expectedMcTools = [...rt.mcExports.MC_TOOL_NAMES].sort();
        assert.deepEqual(
          mcToolNames,
          expectedMcTools,
          `应挂载全部 10 个 mc_* 工具，实际：${mcToolNames.join(', ')}`,
        );

        // 8) 等待区块加载，并验证 mc-world-view 动态上下文渲染实时坐标与体征
        const externalSpeeches = [];
        await waitFor(async () => {
          const [obsExec] = await rt.host.rootCtx.tools.executeBatch(
            [{ callId: 'call-obs-init', name: 'mc_observe', arguments: { radius: 12, includeBlocks: true } }],
            (call) => makeExecContext(scope, call, externalSpeeches),
            scope.ctx,
          );
          if (obsExec.isError) return false;
          const parsed = JSON.parse(obsExec.content);
          return parsed.position !== null && Array.isArray(parsed.nearbyBlocks) && parsed.nearbyBlocks.length > 0;
        }, 15_000, 200);

        const providers = rt.host.rootCtx.prompts.listContextProviders('main', scope.ctx);
        const worldViewProvider = providers.find(
          (p) => p.name === rt.mcExports.MC_WORLD_VIEW_CONTEXT_NAME,
        );
        assert.ok(worldViewProvider !== undefined, '应挂载 mc-world-view 动态上下文提供器');
        const renderedView = await worldViewProvider.render(scope, makeTrigger());
        assert.equal(typeof renderedView, 'string');
        assert.ok(renderedView.includes(USERNAME), `mc-world-view 应包含用户名 ${USERNAME}`);
        assert.ok(
          /\(-?\d+,\s*-?\d+,\s*-?\d+\)/.test(renderedView),
          `mc-world-view 应包含真实世界坐标：\n${renderedView}`,
        );

        // 9) 通过真实 6 阶段 ToolPipeline 执行 mc_say 与 mc_run_behavior('look_around')
        const sayText = `c38-live-ok-${SUFFIX}`;
        const [sayExec] = await rt.host.rootCtx.tools.executeBatch(
          [{ callId: 'call-c38-say', name: 'mc_say', arguments: { text: sayText } }],
          (call) => makeExecContext(scope, call, externalSpeeches),
          scope.ctx,
        );
        assert.equal(sayExec.isError, false, `mc_say 不应失败：${sayExec.content}`);
        const sayPayload = JSON.parse(sayExec.content);
        assert.equal(sayPayload.sent, true, `mc_say 应成功发送：${sayExec.content}`);
        assert.deepEqual(externalSpeeches, [{ channel: 'minecraft', text: sayText }]);

        const [lookExec] = await rt.host.rootCtx.tools.executeBatch(
          [
            {
              callId: 'call-c38-look',
              name: 'mc_run_behavior',
              arguments: { name: 'look_around', params: { radius: 10, pauseMs: 50, includeBlocks: true } },
            },
          ],
          (call) => makeExecContext(scope, call, externalSpeeches),
          scope.ctx,
        );
        assert.equal(lookExec.isError, false, `mc_run_behavior 不应失败：${lookExec.content}`);
        const lookRun = JSON.parse(lookExec.content);
        assert.equal(lookRun.ok, true, `look_around 启动失败：${lookExec.content}`);

        await waitFor(async () => {
          const [stExec] = await rt.host.rootCtx.tools.executeBatch(
            [{ callId: 'call-c38-st', name: 'mc_status', arguments: {} }],
            (call) => makeExecContext(scope, call, externalSpeeches),
            scope.ctx,
          );
          if (stExec.isError) return false;
          const st = JSON.parse(stExec.content);
          return st.activeBehavior === null && st.recentOutcomes.some((o) => o.runId === lookRun.runId);
        }, 15_000, 100);

        const [finalStExec] = await rt.host.rootCtx.tools.executeBatch(
          [{ callId: 'call-c38-st-final', name: 'mc_status', arguments: {} }],
          (call) => makeExecContext(scope, call, externalSpeeches),
          scope.ctx,
        );
        const finalSt = JSON.parse(finalStExec.content);
        const lookOutcome = finalSt.recentOutcomes.find((o) => o.runId === lookRun.runId);
        assert.ok(lookOutcome !== undefined);
        assert.equal(lookOutcome.status, 'completed');
        assert.equal(lookOutcome.output?.ok, true);

        // 10) 干净离服：卸载全部 mc_* 工具与 mc-world-view，存档回落 idle
        const leaveRes = await rt.broker.performLeave(entityId, {
          saveKey,
          reason: 'c38-e2e-done',
        });
        assert.equal(leaveRes.ok, true, `performLeave 失败：${JSON.stringify(leaveRes)}`);

        const visibleAfterLeave = await rt.host.rootCtx.tools.listVisible({
          scope,
          loopId: 'main',
          loopKind: 'main',
          trigger: makeTrigger(),
        });
        assert.equal(
          visibleAfterLeave.filter((t) => t.name.startsWith('mc_')).length,
          0,
          '离服后必须彻底卸载全部 mc_* 工具',
        );
        assert.equal(
          rt.host.rootCtx.prompts
            .listContextProviders('main', scope.ctx)
            .some((p) => p.name === rt.mcExports.MC_WORLD_VIEW_CONTEXT_NAME),
          false,
          '离服后必须卸载 mc-world-view 动态上下文',
        );

        const savedAfterLeave = await saves.read(entityId, pluginId, 'minecraft', saveKey);
        assert.equal(savedAfterLeave.save.current.state, 'idle', '离服后存档应回归 idle');
      } finally {
        await rt.cleanup();
        await sleep(400);
      }
    },
  );
}

console.log('');
if (failures > 0) {
  console.error(failures + ' / ' + checks + ' 项失败');
  process.exit(1);
}
console.log(checks + ' 项通过' + (skipped > 0 ? `（${String(skipped)} 组跳过）` : ''));
process.exit(0);
