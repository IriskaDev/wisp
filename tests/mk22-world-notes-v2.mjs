/**
 * MK22 — A2.2 世界功能笔记 v2 三级按需索引、v1 无缝迁移与工具/服务隔离验证：
 *
 *   1. `v1` JSON 文件（`schemaVersion: 1`，无 `pinned` / `tags`）读时无缝迁移为 `v2` 并原子回写；
 *   2. 写入 80 条（跨多个 `/` 分层命名空间 + 标签 + 3 条 `pinned`）零 64 条截断，全部保留；
 *   3. Level 0 `renderCachedForEnvironment` 严格 `<= 200` tokens（含总条数、目录分组计数与 3 条置顶），不平铺长列表；
 *   4. `@wisp/play` 暴露 `play_world_notes_query`（`prefix` / `tag` / `query` / `pinnedOnly` / `limit`）
 *      与 `play_world_notes_get`（`key`），精准召回第 65–80 条；
 *      对纯聊天、慢 join 未 `bindBody`、解绑后及后台 `reflection` 循环严格隐藏；
 *   5. `ctx.play` 世界笔记方法（`upsertWorldNote` / `removeWorldNote` / `getWorldNote` / `queryWorldNotes`）
 *      正常读写与越界隔离（未入场 / 错 `pluginId` / 错 `bodyId` / `worldNotesStore === null` 抛 `WorldNotesError`）；
 *   6. `play.notes.list` + `projectWorldNotes` 完整投影 80 条并保留 `pinned` / `tags`（不伪造空数组）。
 */

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { compileSchema } from '@wisp/plugin-api';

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
const { Gate } = await import(distUrl('kernel/gate.js'));
const { ManualClock } = await import(distUrl('kernel/clock.js'));
const { estimateApproxTokens } = await import(distUrl('kernel/token-meter.js'));
const { saveKeyOf } = await import(distUrl('play/facade-interface.js'));
const { WorldNotesStore, WorldNotesError, WORLD_NOTES_SCHEMA_VERSION, MAX_WORLD_NOTES } = await import(
  distUrl('play/world-notes.js')
);
const { projectWorldNotes } = await import(distUrl('desktop/projection.js'));
const playMod = await import(distUrl('builtin-plugins/play/index.js'));
const playPlugin = playMod.default;

async function runCase(label, fn) {
  try {
    await fn();
    check(label, true, 'ok');
  } catch (err) {
    check(label, false, err instanceof Error ? `${err.message}\n${err.stack}` : String(err));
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
      return { ownerId: entityId, threadId: 0, dbPath: `:memory:${entityId}`, userVersion: 2, ownerInDb: entityId, counts: {} };
    },
  };
}

function makeFakePersona(entityId) {
  return {
    files: {
      'IDENTITY.md': `Identity ${entityId}`,
      'CONDUCT.md': 'Honest.',
      'SPEECH_STYLE.md': 'Clear.',
      'RELATIONSHIPS.md': 'Partner',
    },
    fingerprint: `sha256:${'d'.repeat(64)}`,
    bytes: { 'IDENTITY.md': 20, 'CONDUCT.md': 8, 'SPEECH_STYLE.md': 6, 'RELATIONSHIPS.md': 7 },
  };
}

function makeFakeConfig(entityId, displayName) {
  return {
    schemaVersion: 1,
    id: entityId,
    displayName,
    createdAt: '2026-12-05T00:00:00.000Z',
    updatedAt: '2026-12-05T00:00:00.000Z',
    configVersion: 1,
    persona: { dir: 'persona', fingerprint: `sha256:${'d'.repeat(64)}` },
    model: {
      providerId: 'stub',
      modelId: 'stub-model',
      params: { temperature: 0.7, topP: 1, maxOutputTokens: null, contextWindowTokens: 8192, timeoutMs: 10_000 },
    },
    flags: { memory: 'full', idle: false },
  };
}

function makeTrigger(overrides = {}) {
  return {
    eventId: `evt-${randomUUID()}`,
    sourceKind: 'ui-user',
    taskType: 'user',
    sourceActorId: 'user-1',
    content: '查询世界备忘',
    allowSilence: false,
    maxStepsPerTurn: 4,
    rootId: null,
    createdAtMs: 1_800_000_000_000,
    meta: {},
    ...overrides,
  };
}

console.log('\n=== MK22 · A2.2 世界功能笔记 v2 三级索引、迁移与工具/服务隔离 ===\n');

await runCase('1. v1 JSON 无缝迁移至 v2，写入 80 条不截断且 Level 0 摘要严格 <= 200 tokens', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wisp-mk22-store-'));
  try {
    let clockMs = 1_800_000_000_000;
    const store = new WorldNotesStore({ dataDir: dir, now: () => (clockMs += 10) });
    const entityId = 'ent-mig';
    const saveKey = 'p-0123456789abcdef';
    const worldKey = 'world-mig-1';
    const filePath = join(dir, 'entities', entityId, 'play', 'world-notes', saveKey, `${worldKey}.json`);
    await mkdir(join(dir, 'entities', entityId, 'play', 'world-notes', saveKey), { recursive: true });

    // 写入 legacy v1 JSON（无 pinned / tags）
    await writeFile(
      filePath,
      JSON.stringify(
        {
          schemaVersion: 1,
          entityId,
          saveKey,
          worldKey,
          notes: [
            {
              key: 'camp.main',
              value: '主驻地位于东岸高地',
              updatedAt: '2026-11-30T10:00:00.000Z',
              updatedAtMs: 1_799_000_000_000,
            },
            {
              key: 'route.pier',
              value: '南侧码头有快速联络灯塔',
              updatedAt: '2026-11-30T10:01:00.000Z',
              updatedAtMs: 1_799_000_060_000,
            },
          ],
        },
        null,
        2,
      ),
      'utf8',
    );

    const migrated = await store.list(entityId, saveKey, worldKey);
    eq('v1 迁移读取条数正确', migrated.length, 2);
    eq('迁移后默认不写入冗余 pinned=false 字段', migrated[0].pinned, undefined);
    eq('迁移后默认不写入冗余 tags=[] 字段', migrated[0].tags, undefined);

    // 验证 applyBatch 未传 pinned/tags 时保留既有条目的置顶与标签；显式传 false/[] 才覆写清除
    await store.upsert(entityId, saveKey, worldKey, 'base.keep', '初始据点说明', {
      pinned: true,
      tags: ['home', 'safe'],
    });
    await store.applyBatch(entityId, saveKey, worldKey, [
      { key: 'base.keep', action: 'upsert', value: '蒸馏补充描述' },
    ]);
    const keptAfterBatch = await store.get(entityId, saveKey, worldKey, 'base.keep');
    eq('applyBatch 省略 pinned 时保留原 pinned=true', keptAfterBatch?.pinned, true);
    assert.deepEqual([...(keptAfterBatch?.tags ?? [])], ['home', 'safe'], 'applyBatch 省略 tags 时保留原 tags');
    await store.applyBatch(entityId, saveKey, worldKey, [
      { key: 'base.keep', action: 'upsert', value: '显式清空属性', pinned: false, tags: [] },
    ]);
    const clearedAfterBatch = await store.get(entityId, saveKey, worldKey, 'base.keep');
    eq('applyBatch 显式传 pinned=false 后清除置顶', clearedAfterBatch?.pinned, undefined);
    eq('applyBatch 显式传 tags=[] 后清除标签', clearedAfterBatch?.tags, undefined);

    // 校验 '.' entityId 与控制字符/Bidi 字符 fail-closed 拦截
    await assert.rejects(
      () => store.list('.', saveKey, worldKey),
      (err) => err instanceof WorldNotesError && err.code === 'WORLD_NOTES_BAD_ARG',
    );
    await assert.rejects(
      () => store.upsert(entityId, saveKey, worldKey, 'bad/bidi', '带覆写符\u202e内容'),
      (err) => err instanceof WorldNotesError && err.code === 'WORLD_NOTES_BAD_ARG',
    );

    const diskAfterMig = JSON.parse(await readFile(filePath, 'utf8'));
    eq('磁盘 JSON 已原子升级至 schemaVersion=2', diskAfterMig.schemaVersion, WORLD_NOTES_SCHEMA_VERSION);
    eq('MAX_WORLD_NOTES 已扩至 2000', MAX_WORLD_NOTES, 2000);

    // 新世界写入 80 条（含 3 条 pinned + 多目录前缀 + 标签）
    const world80 = 'world-eighty';
    for (let i = 1; i <= 80; i += 1) {
      const idxStr = String(i).padStart(3, '0');
      if (i <= 3) {
        await store.upsert(entityId, saveKey, world80, `base/anchor_${idxStr}`, `核心锚点设施 ${i} 号`, {
          pinned: true,
          tags: ['anchor', 'critical'],
        });
      } else if (i <= 40) {
        await store.upsert(entityId, saveKey, world80, `supply/cache_${idxStr}`, `早期补给点编号 ${i}`, {
          tags: ['supply'],
        });
      } else if (i <= 64) {
        await store.upsert(entityId, saveKey, world80, `route/path_${idxStr}`, `中段路径路标 ${i}`, {
          tags: ['route'],
        });
      } else {
        await store.upsert(entityId, saveKey, world80, `archive/late_${idxStr}`, `第 ${i} 号深层档案记录`, {
          tags: ['late-batch', i % 2 === 0 ? 'even' : 'odd'],
        });
      }
    }

    const all80 = await store.list(entityId, saveKey, world80);
    eq('写入 80 条全部保留，不被 64 条 FIFO 截断', all80.length, 80);
    assert.ok(all80.some((n) => n.key === 'base/anchor_001' && n.pinned === true), '第 1 条 pinned 保留');
    assert.ok(all80.some((n) => n.key === 'supply/cache_004'), '第 4 条早期未置顶笔记保留');
    assert.ok(all80.some((n) => n.key === 'archive/late_080'), '第 80 条最新笔记保留');

    // Level 0 环境摘要严格 <= 200 tokens，含总计、目录计数与 3 条 pinned
    const level0 = store.renderCachedForEnvironment(entityId, saveKey, world80);
    const tokenCount = estimateApproxTokens(level0);
    assert.ok(tokenCount > 0 && tokenCount <= 200, `Level 0 必须 <= 200 tokens，实际 ${String(tokenCount)}`);
    assert.ok(level0.includes('共 80 条，置顶 3 条'), level0);
    assert.ok(level0.includes('目录：'), level0);
    assert.ok(level0.includes('supply/(37)'), level0);
    assert.ok(level0.includes('route/(24)'), level0);
    assert.ok(level0.includes('archive/(16)'), level0);
    assert.ok(level0.includes('[置顶] base/anchor_001'), level0);
    assert.ok(level0.includes('[置顶] base/anchor_002'), level0);
    assert.ok(level0.includes('[置顶] base/anchor_003'), level0);
    eq('Level 0 绝不平铺非置顶长条目', level0.includes('archive/late_075'), false);

    // 校验超 2000 条时优先保留 pinned
    const batchWorld = 'world-cap';
    const bigBatch = Array.from({ length: 2005 }, (_, idx) => ({
      key: idx < 5 ? `pin/p_${String(idx)}` : `bulk/b_${String(idx).padStart(4, '0')}`,
      action: 'upsert',
      value: `批量条目 ${idx}`,
      pinned: idx < 5,
    }));
    await store.applyBatch(entityId, saveKey, batchWorld, bigBatch);
    const capped = await store.list(entityId, saveKey, batchWorld);
    eq('超过 2000 上限时钳制为 2000', capped.length, 2000);
    for (let p = 0; p < 5; p += 1) {
      assert.ok(capped.some((n) => n.key === `pin/p_${String(p)}` && n.pinned === true), '超上限淘汰时 pinned 必须优先保留');
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await runCase('2. @wisp/play 工具显隐、play_world_notes_query/get 精准召回第 65-80 条、ctx.play 服务隔离与桌面投影', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'wisp-mk22-play-'));
  const clock = new ManualClock(1_800_000_000_000);
  const gate = new Gate();
  gate.setPhase('running');

  const host = new CordisHost({
    kernel: { bootId: 'boot-mk22', dataDir, gate, clock, version: '0.2.0-test' },
  });
  const tools = new ToolRegistryService(host.rootCtx);
  const prompts = new PromptRegistryService(host.rootCtx);
  const activeEntities = new Set();
  registerKernelSafetyGuards(tools, {
    gate,
    isCurrentStamp: (s) => s.bootId === 'boot-mk22' && activeEntities.has(s.entityId),
    isEntityActive: (eid) => activeEntities.has(eid),
  });

  const worldNotesStore = new WorldNotesStore({ dataDir, now: () => clock.wallNow() });
  let broker = null;
  host.rootCtx.plugin(playPlugin, {
    dataDir,
    now: () => clock.wallNow(),
    worldNotesStore,
    autonomy: { enabled: false },
    onBrokerReady: (b) => {
      broker = b;
    },
  });
  await host.rootCtx.inertia;

  try {
    for (const toolName of [
      'play_world_notes_query',
      'play_world_notes_get',
      'play_world_notes_upsert',
      'play_world_notes_delete',
    ]) {
      const meta = tools.get(toolName);
      assert.ok(meta !== undefined, `${toolName} 应已注册`);
      assert.deepEqual(meta.loops, ['main']);
      eq(`${toolName} schema 严格可编译`, compileSchema(meta.parameters).ok, true);
    }

    const chatScope = await host.entities.attachEntity({
      entityId: 'ent-chat',
      memory: makeFakeMemory('ent-chat'),
      persona: makeFakePersona('ent-chat'),
      config: makeFakeConfig('ent-chat', 'PureChat'),
    });
    const playerScope = await host.entities.attachEntity({
      entityId: 'ent-player',
      memory: makeFakeMemory('ent-player'),
      persona: makeFakePersona('ent-player'),
      config: makeFakeConfig('ent-player', 'Explorer'),
    });
    activeEntities.add('ent-chat');
    activeEntities.add('ent-player');

    // 纯聊天实体不可见 play_world_notes_*
    const chatTools = await tools.listVisible({
      scope: chatScope,
      loopId: 'main',
      loopKind: 'main',
      trigger: makeTrigger(),
    });
    eq(
      '纯聊天实体不可见 play_world_notes_*',
      chatTools.some(
        (t) =>
          t.name === 'play_world_notes_query' ||
          t.name === 'play_world_notes_get' ||
          t.name === 'play_world_notes_upsert' ||
          t.name === 'play_world_notes_delete',
      ),
      false,
    );

    // 注册慢 join 游戏适配器，验证 bindBody 完成前工具隐藏且 ctx.play.* 拒收
    let releaseJoin = () => {};
    let joinEnteredResolve = () => {};
    const joinEntered = new Promise((r) => { joinEnteredResolve = r; });
    const liveBodies = new Map();
    const adapter = {
      gameId: 'atlas-sim',
      pluginId: 'wisp-plugin-atlas',
      displayName: 'Atlas Sim',
      addressSchema: { type: 'object', properties: { host: { type: 'string' } }, required: ['host'], additionalProperties: false },
      identitySchema: { type: 'object', properties: { username: { type: 'string' } }, required: ['username'], additionalProperties: false },
      identityUsernameOnly: true,
      async join(scope) {
        joinEnteredResolve();
        await new Promise((r) => { releaseJoin = r; });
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
    host.rootCtx.play.registerGame(adapter);
    await host.control.dispatch('play.presence.report', {
      pluginId: adapter.pluginId,
      label: '星图测试服',
      address: { host: 'atlas.local' },
    });

    const sit = await host.rootCtx.play.situationOf('ent-player');
    const offerId = sit.offers[0].offerId;
    const target = await broker.resolveOfferTarget('ent-player', offerId);
    const joinPromise = broker.performJoin('ent-player', {
      offerId,
      pluginId: target.pluginId,
      saveKey: target.saveKey,
      worldKey: target.worldKey,
      chosenUsername: 'ExplorerOne',
    });
    await joinEntered;

    const midJoinTools = await tools.listVisible({
      scope: playerScope,
      loopId: 'main',
      loopKind: 'main',
      trigger: makeTrigger(),
    });
    eq(
      '慢 join 未 bindBody 前隐藏 play_world_notes_query / play_world_notes_get',
      midJoinTools.some((t) => t.name === 'play_world_notes_query' || t.name === 'play_world_notes_get'),
      false,
    );
    await worldNotesStore.upsert('ent-player', target.saveKey, target.worldKey, 'pre/existing', '历史世界笔记内容');
    const sitProvider = prompts.listContextProviders('main', playerScope.ctx).find((p) => p.name === 'play-situation');
    const midJoinSit = await sitProvider.render(playerScope, makeTrigger({ sourceKind: 'observation', allowSilence: true }));
    eq('慢 join 未 bindBody 前 play-situation 不提前注入 world-notes', midJoinSit?.includes('历史世界笔记内容') ?? false, false);
    await worldNotesStore.remove('ent-player', target.saveKey, target.worldKey, 'pre/existing');
    await assert.rejects(
      () =>
        host.rootCtx.play.upsertWorldNote({
          entityId: 'ent-player',
          pluginId: adapter.pluginId,
          key: 'early/note',
          value: '未完成 bindBody 不应放行',
        }),
      (err) => err instanceof WorldNotesError && err.code === 'WORLD_NOTES_BAD_ARG',
    );

    releaseJoin();
    const joinOutcome = await joinPromise;
    eq('慢 join 放行成功', joinOutcome.ok, true);

    // 绑定后 main 可见、reflection 仍不可见
    const mainTools = await tools.listVisible({
      scope: playerScope,
      loopId: 'main',
      loopKind: 'main',
      trigger: makeTrigger(),
    });
    assert.ok(mainTools.some((t) => t.name === 'play_world_notes_query'), '入场后 main 应可见 play_world_notes_query');
    assert.ok(mainTools.some((t) => t.name === 'play_world_notes_get'), '入场后 main 应可见 play_world_notes_get');

    const reflTools = await tools.listVisible({
      scope: playerScope,
      loopId: 'reflection-1',
      loopKind: 'reflection',
      trigger: makeTrigger(),
    });
    eq(
      'reflection 后台循环隐藏所有 play_world_notes_*',
      reflTools.some((t) => t.name === 'play_world_notes_query' || t.name === 'play_world_notes_get'),
      false,
    );

    // 通过 ctx.play.upsertWorldNote 写入 80 条笔记（跨目录 + tags + 3 条 pinned）
    for (let i = 1; i <= 80; i += 1) {
      clock.advance(10);
      const key =
        i <= 3
          ? `base/pin_${String(i).padStart(2, '0')}`
          : i <= 64
            ? `early/item_${String(i).padStart(2, '0')}`
            : `sector/late_${String(i).padStart(2, '0')}`;
      await host.rootCtx.play.upsertWorldNote({
        entityId: 'ent-player',
        pluginId: adapter.pluginId,
        bodyId: joinOutcome.bodyId,
        key,
        value: `第 ${i} 号世界观测与设施备忘`,
        pinned: i <= 3,
        tags: i >= 65 ? ['late', i === 77 ? 'target-77' : 'batch'] : i <= 3 ? ['core'] : ['early'],
      });
    }

    // 验证 ctx.play.getWorldNote & queryWorldNotes 正常召回
    const direct77 = await host.rootCtx.play.getWorldNote({
      entityId: 'ent-player',
      pluginId: adapter.pluginId,
      key: 'sector/late_77',
    });
    assert.ok(direct77 !== null && direct77.value.includes('第 77 号'), 'ctx.play.getWorldNote 应精准读取第 77 条');

    // 验证越界隔离：未入场实体、错 pluginId、错 bodyId 均抛 WorldNotesError
    await assert.rejects(
      () =>
        host.rootCtx.play.queryWorldNotes({
          entityId: 'ent-chat',
          pluginId: adapter.pluginId,
        }),
      (err) => err instanceof WorldNotesError && err.code === 'WORLD_NOTES_BAD_ARG',
    );
    await assert.rejects(
      () =>
        host.rootCtx.play.getWorldNote({
          entityId: 'ent-player',
          pluginId: 'other-plugin',
          key: 'sector/late_77',
        }),
      (err) => err instanceof WorldNotesError && err.code === 'WORLD_NOTES_BAD_ARG',
    );
    await assert.rejects(
      () =>
        host.rootCtx.play.upsertWorldNote({
          entityId: 'ent-player',
          pluginId: adapter.pluginId,
          bodyId: 'wrong-body',
          key: 'hack/note',
          value: '应被拒绝',
        }),
      (err) => err instanceof WorldNotesError && err.code === 'WORLD_NOTES_BAD_ARG',
    );
    await assert.rejects(
      () =>
        host.rootCtx.play.removeWorldNote({
          entityId: 'ent-player',
          pluginId: adapter.pluginId,
          bodyId: 'wrong-body',
          key: 'sector/late_77',
        }),
      (err) => err instanceof WorldNotesError && err.code === 'WORLD_NOTES_BAD_ARG',
    );

    // 验证 play-situation Level 0 <= 200 tokens 且只渲染目录计数与 3 条 pinned
    const sitProviderAfterJoin = prompts.listContextProviders('main', playerScope.ctx).find((p) => p.name === 'play-situation');
    const renderedSit = await sitProviderAfterJoin.render(playerScope, makeTrigger({ sourceKind: 'observation', allowSilence: true }));
    assert.ok(typeof renderedSit === 'string' && renderedSit.includes('共 80 条，置顶 3 条'), renderedSit);
    assert.ok(renderedSit.includes('历史记录可能过时，以实景为准'), renderedSit);
    assert.ok(renderedSit.includes('[当前世界功能笔记'), renderedSit);
    const notesBlock = renderedSit.slice(renderedSit.indexOf('[当前世界功能笔记'));
    assert.ok(estimateApproxTokens(notesBlock) <= 200, `play-situation 笔记段应 <= 200 tokens，实际 ${estimateApproxTokens(notesBlock)}`);
    eq('play-situation Level 0 不泄露第 77 条长条目正文', renderedSit.includes('第 77 号世界观测'), false);

    // 验证 sourceKind='peer' 回合隐藏 play_world_notes_* 工具并屏蔽 play-situation 的 worldNotes 注入
    const peerTrigger = makeTrigger({ sourceKind: 'peer', allowSilence: true, sourceActorId: 'ent-peer' });
    const peerVisibleTools = await tools.listVisible({
      scope: playerScope,
      loopId: 'main',
      loopKind: 'main',
      trigger: peerTrigger,
    });
    eq(
      'peer 回合隐藏 play_world_notes_*',
      peerVisibleTools.some((t) => t.name === 'play_world_notes_query' || t.name === 'play_world_notes_get'),
      false,
    );
    const peerSit = await sitProviderAfterJoin.render(playerScope, peerTrigger);
    eq('peer 回合 play-situation 不注入 [当前世界功能笔记]', peerSit?.includes('[当前世界功能笔记') ?? false, false);
    const peerDirectQuery = await tools
      .resolveDefinition('play_world_notes_query', playerScope.ctx)
      .definition.execute({ prefix: 'base/' }, {
        entityId: 'ent-player',
        loopId: 'main',
        loopKind: 'main',
        turnId: 't-peer-notes',
        trigger: peerTrigger,
        callId: 'peer-q',
        stamp: {
          bootId: 'boot-mk22',
          entityId: 'ent-player',
          runEpoch: 1,
          controlEpoch: 1,
          configVersion: 1,
          personaFingerprint: `sha256:${'d'.repeat(64)}`,
          session: null,
        },
        signal: new AbortController().signal,
        memory: playerScope.memory,
        concludeTurn() {},
        deferContext() {},
        recordExternalSpeech() {},
      });
    eq('peer 回合直接调 play_world_notes_query 防御拒绝', peerDirectQuery.ok ? 'ok' : peerDirectQuery.reason, 'not-in-world');

    // 通过真实 ToolRegistryService 调用 play_world_notes_query（prefix/tag/query/pinnedOnly/limit）与 play_world_notes_get 召回第 65–80 条
    const execCtx = (call) => ({
      entityId: 'ent-player',
      loopId: 'main',
      loopKind: 'main',
      turnId: 't-notes',
      trigger: makeTrigger(),
      callId: call.callId,
      stamp: {
        bootId: 'boot-mk22',
        entityId: 'ent-player',
        runEpoch: 1,
        controlEpoch: 1,
        configVersion: 1,
        personaFingerprint: `sha256:${'d'.repeat(64)}`,
        session: null,
      },
      signal: new AbortController().signal,
      memory: playerScope.memory,
      concludeTurn() {},
      deferContext() {},
      recordExternalSpeech() {},
    });

    const [qPrefix, qTag, qSearchLimit, qPinned, g65, g80, gMiss] = await tools.executeBatch(
      [
        { callId: 'q-prefix', name: 'play_world_notes_query', arguments: { prefix: 'sector/', limit: 20 } },
        { callId: 'q-tag', name: 'play_world_notes_query', arguments: { tag: 'target-77' } },
        { callId: 'q-kw', name: 'play_world_notes_query', arguments: { query: '深层', limit: 3 } },
        { callId: 'q-pin', name: 'play_world_notes_query', arguments: { pinnedOnly: true } },
        { callId: 'g-65', name: 'play_world_notes_get', arguments: { key: 'sector/late_65' } },
        { callId: 'g-80', name: 'play_world_notes_get', arguments: { key: 'sector/late_80' } },
        { callId: 'g-miss', name: 'play_world_notes_get', arguments: { key: 'sector/not_exists' } },
      ],
      execCtx,
      playerScope.ctx,
    );

    eq('prefix=sector/ 工具调用成功', qPrefix.isError, false);
    assert.ok(qPrefix.content.includes('共 16 条'), qPrefix.content);
    assert.ok(qPrefix.content.includes('sector/late_65') && qPrefix.content.includes('sector/late_80'), qPrefix.content);
    assert.ok(
      qPrefix.content.includes('历史记录') &&
        qPrefix.content.includes('play_world_notes_upsert') &&
        qPrefix.content.includes('play_world_notes_delete'),
      qPrefix.content,
    );

    eq('tag=target-77 工具调用成功', qTag.isError, false);
    assert.ok(qTag.content.includes('共 1 条') && qTag.content.includes('sector/late_77'), qTag.content);

    eq('pinnedOnly=true 工具调用成功', qPinned.isError, false);
    assert.ok(qPinned.content.includes('共 3 条') && qPinned.content.includes('base/pin_01'), qPinned.content);

    eq('query 关键词未命中返回空结果提示', qSearchLimit.isError, false);
    assert.ok(qSearchLimit.content.includes('未找到符合条件'), qSearchLimit.content);

    const [qValLimit] = await tools.executeBatch(
      [{ callId: 'q-val', name: 'play_world_notes_query', arguments: { query: '设施备忘', prefix: 'sector/', limit: 4 } }],
      execCtx,
      playerScope.ctx,
    );
    eq('prefix+query+limit=4 工具调用成功', qValLimit.isError, false);
    assert.ok(qValLimit.content.includes('共 4 条'), qValLimit.content);

    eq('get 召回第 65 条成功', g65.isError, false);
    assert.ok(g65.content.includes('第 65 号世界观测与设施备忘'), g65.content);
    assert.ok(
      g65.content.includes('历史记录') &&
        g65.content.includes('play_world_notes_upsert') &&
        g65.content.includes('play_world_notes_delete'),
      g65.content,
    );
    eq('get 召回第 80 条成功', g80.isError, false);
    assert.ok(g80.content.includes('第 80 号世界观测与设施备忘'), g80.content);
    eq('get 不存在键返回未找到提示', gMiss.isError, false);
    assert.ok(gMiss.content.includes('未找到键为「sector/not_exists」'), gMiss.content);

    // 直接探针调用 execute() 验证结构化返回值
    const directQueryRes = await tools
      .resolveDefinition('play_world_notes_query', playerScope.ctx)
      .definition.execute({ prefix: 'sector/', limit: 16 }, execCtx({ callId: 'direct-q' }));
    eq('direct query count=16', directQueryRes.ok && directQueryRes.count, 16);
    const directGet80 = await tools
      .resolveDefinition('play_world_notes_get', playerScope.ctx)
      .definition.execute({ key: 'sector/late_80' }, execCtx({ callId: 'direct-g80' }));
    eq('direct get 80 found=true', directGet80.ok && directGet80.found, true);
    eq('direct get 80 value', directGet80.found ? directGet80.note.value : '', '第 80 号世界观测与设施备忘');

    // 验证 play.notes.list RPC + projectWorldNotes 完整保留 80 条
    const rpcNotes = await host.control.dispatch('play.notes.list', {
      entityId: 'ent-player',
      saveKey: saveKeyOf(adapter.pluginId),
      worldKey: joinOutcome.worldKey,
    });
    const projected = projectWorldNotes(rpcNotes);
    eq('projectWorldNotes 完整投影 80 条', projected.notes.length, 80);
    assert.ok(projected.notes.some((n) => n.key === 'base/pin_01' && n.pinned === true));
    assert.ok(projected.notes.some((n) => n.key === 'sector/late_77' && n.tags?.includes('target-77')));

    // 验证 play_world_notes_upsert / play_world_notes_delete：写入置顶→读取→保留前缀拒绝→删除→不可再读
    const upsertTool = tools.resolveDefinition('play_world_notes_upsert', playerScope.ctx).definition;
    const deleteTool = tools.resolveDefinition('play_world_notes_delete', playerScope.ctx).definition;
    const upRes = await upsertTool.execute(
      { key: 'shelters/camp_alpha', value: '山洞临时窝 @(10,64,20)', pinned: true, tags: ['shelter'] },
      execCtx({ callId: 'u-1' }),
    );
    eq('play_world_notes_upsert 写入置顶成功', upRes.ok && upRes.note.pinned, true);
    const getUp = await tools
      .resolveDefinition('play_world_notes_get', playerScope.ctx)
      .definition.execute({ key: 'shelters/camp_alpha' }, execCtx({ callId: 'g-up' }));
    eq('写入后 play_world_notes_get 命中', getUp.ok && getUp.found ? getUp.note.value : '', '山洞临时窝 @(10,64,20)');

    const resvUp = await upsertTool.execute(
      { key: 'regions/358a/o_0_0', value: 'bad' },
      execCtx({ callId: 'u-resv' }),
    );
    eq('保留命名空间 regions/ 写入被拒', resvUp.ok ? 'ok' : resvUp.reason, 'reserved-namespace');
    const resvDel = await deleteTool.execute(
      { key: 'containers/358a/0_64_0' },
      execCtx({ callId: 'd-resv' }),
    );
    eq('保留命名空间 containers/ 删除被拒', resvDel.ok ? 'ok' : resvDel.reason, 'reserved-namespace');

    // 验证 shelters/*/temp_shelter_*：手动 upsert 仍受限，但手动 delete 允许清理
    await host.rootCtx.play.upsertWorldNote({
      entityId: 'ent-player',
      pluginId: adapter.pluginId,
      key: 'shelters/fp10test00/temp_shelter_test',
      value: '临时土洞 @(5,64,5)。若已拆毁或搬家请用 play_world_notes_delete 清理',
    });
    const resvShelterUp = await upsertTool.execute(
      { key: 'shelters/fp10test00/temp_shelter_test', value: 'hack' },
      execCtx({ callId: 'u-resv-shelter' }),
    );
    eq('保留前缀 shelters/*/temp_shelter_* 写入被拒', resvShelterUp.ok ? 'ok' : resvShelterUp.reason, 'reserved-namespace');
    const allowShelterDel = await deleteTool.execute(
      { key: 'shelters/fp10test00/temp_shelter_test' },
      execCtx({ callId: 'd-allow-shelter' }),
    );
    eq('shelters/*/temp_shelter_* 手动删除放行并返回 deleted=true', allowShelterDel.ok && allowShelterDel.deleted, true);

    const delRes = await deleteTool.execute(
      { key: 'shelters/camp_alpha' },
      execCtx({ callId: 'd-1' }),
    );
    eq('play_world_notes_delete 删除返回 deleted=true', delRes.ok && delRes.deleted, true);
    const getAfterDel = await tools
      .resolveDefinition('play_world_notes_get', playerScope.ctx)
      .definition.execute({ key: 'shelters/camp_alpha' }, execCtx({ callId: 'g-after-del' }));
    eq('删除后 play_world_notes_get 返回 found=false', getAfterDel.ok ? getAfterDel.found : true, false);

    // peer 回合直接调 play_world_notes_upsert / delete 同样拒收
    const peerUp = await upsertTool.execute(
      { key: 'home/peer_hack', value: 'bad' },
      { ...execCtx({ callId: 'peer-u' }), trigger: peerTrigger },
    );
    eq('peer 回合直接调 play_world_notes_upsert 拒收', peerUp.ok ? 'ok' : peerUp.reason, 'not-in-world');

    // 验证 removeWorldNote 后少 1 条
    eq(
      'ctx.play.removeWorldNote 删除第 80 条返回 true',
      await host.rootCtx.play.removeWorldNote({
        entityId: 'ent-player',
        pluginId: adapter.pluginId,
        key: 'sector/late_80',
      }),
      true,
    );
    eq(
      '删除后 getWorldNote 返回 null',
      await host.rootCtx.play.getWorldNote({
        entityId: 'ent-player',
        pluginId: adapter.pluginId,
        key: 'sector/late_80',
      }),
      null,
    );

    // 断线后失效保护
    liveBodies.delete('ent-player');
    const afterUnliveTools = await tools.listVisible({
      scope: playerScope,
      loopId: 'main',
      loopKind: 'main',
      trigger: makeTrigger(),
    });
    eq(
      '身体失活后隐藏 play_world_notes_*',
      afterUnliveTools.some(
        (t) =>
          t.name === 'play_world_notes_query' ||
          t.name === 'play_world_notes_get' ||
          t.name === 'play_world_notes_upsert' ||
          t.name === 'play_world_notes_delete',
      ),
      false,
    );
    await assert.rejects(
      () =>
        host.rootCtx.play.getWorldNote({
          entityId: 'ent-player',
          pluginId: adapter.pluginId,
          key: 'sector/late_65',
        }),
      (err) => err instanceof WorldNotesError && err.code === 'WORLD_NOTES_BAD_ARG',
    );
  } finally {
    await host.dispose();
    await rm(dataDir, { recursive: true, force: true });
  }
});

await runCase('3. worldNotesStore === null 时不注册世界笔记工具且 ctx.play.* 明确抛 WorldNotesError', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'wisp-mk22-null-'));
  const clock = new ManualClock(1_800_000_000_000);
  const gate = new Gate();
  gate.setPhase('running');
  const host = new CordisHost({
    kernel: { bootId: 'boot-mk22-null', dataDir, gate, clock, version: '0.2.0-test' },
  });
  const tools = new ToolRegistryService(host.rootCtx);
  new PromptRegistryService(host.rootCtx);
  host.rootCtx.plugin(playPlugin, {
    dataDir,
    now: () => clock.wallNow(),
    worldNotesStore: null,
    autonomy: { enabled: false },
  });
  await host.rootCtx.inertia;

  try {
    eq('worldNotesStore=null 时未注册 play_world_notes_query', tools.get('play_world_notes_query'), undefined);
    eq('worldNotesStore=null 时未注册 play_world_notes_get', tools.get('play_world_notes_get'), undefined);
    eq('worldNotesStore=null 时未注册 play_world_notes_upsert', tools.get('play_world_notes_upsert'), undefined);
    eq('worldNotesStore=null 时未注册 play_world_notes_delete', tools.get('play_world_notes_delete'), undefined);
    for (const fn of [
      () => host.rootCtx.play.upsertWorldNote({ entityId: 'e1', pluginId: 'p1', key: 'a/b', value: 'v' }),
      () => host.rootCtx.play.removeWorldNote({ entityId: 'e1', pluginId: 'p1', key: 'a/b' }),
      () => host.rootCtx.play.getWorldNote({ entityId: 'e1', pluginId: 'p1', key: 'a/b' }),
      () => host.rootCtx.play.queryWorldNotes({ entityId: 'e1', pluginId: 'p1' }),
    ]) {
      await assert.rejects(fn, (err) => err instanceof WorldNotesError && err.code === 'WORLD_NOTES_BAD_ARG');
    }
  } finally {
    await host.dispose();
    await rm(dataDir, { recursive: true, force: true });
  }
});

await runCase('4. Wave 2 源码（world-notes / action-log-store / entity-loop / prompt-assembler）零游戏专词静态边界检查', async () => {
  const repoRoot = resolve(testsDir, '..');
  const forbidden = [
    'minecraft',
    'mineflayer',
    'prismarine',
    'spruce',
    'creeper',
    'nether',
    'workbench',
    'voxel',
    '工作台',
    '苦力怕',
    '红石',
    '末影',
    '凋灵',
    '附魔台',
    '钻石矿',
    '黑曜石',
    '木镐',
    '石镐',
  ];
  for (const rel of [
    'src/play/world-notes.ts',
    'src/play/action-log-store.ts',
    'src/loop/prompt-assembler.ts',
    'src/loop/entity-loop.ts',
  ]) {
    const content = await readFile(join(repoRoot, rel), 'utf8');
    const lower = content.toLowerCase();
    for (const term of forbidden) {
      eq(`${rel} 不得包含游戏专词 ${term}`, lower.includes(term.toLowerCase()), false);
    }
  }
});

await runCase('5. play_consult_playbook 在并发换服同 bodyId TOCTOU 时严格拒绝并零跨世界泄漏', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'wisp-mk22-toctou-'));
  const clock = new ManualClock(1_800_000_000_000);
  const gate = new Gate();
  gate.setPhase('running');
  const activeEntities = new Set(['ent-toctou']);
  const liveBodies = new Map();
  let broker = null;

  const host = new CordisHost({
    kernel: { bootId: 'boot-mk22-toctou', dataDir, gate, clock, version: '0.2.0-test' },
  });
  const tools = new ToolRegistryService(host.rootCtx);
  registerKernelSafetyGuards(tools, {
    gate,
    isEntityActive: (id) => activeEntities.has(id),
    isCurrentStamp: () => true,
  });
  new PromptRegistryService(host.rootCtx);

  const worldNotesStore = new WorldNotesStore({ dataDir, now: () => clock.wallNow() });
  host.rootCtx.plugin(playPlugin, {
    dataDir,
    now: () => clock.wallNow(),
    worldNotesStore,
    autonomy: { enabled: false },
    onBrokerReady: (b) => {
      broker = b;
    },
  });
  await host.rootCtx.inertia;

  try {
    const scope = await host.entities.attachEntity({
      entityId: 'ent-toctou',
      memory: makeFakeMemory('ent-toctou'),
      persona: makeFakePersona('ent-toctou'),
      loops: [{ loopId: 'main', loopKind: 'main', maxStepsPerTurn: 6 }],
    });
    let enteredGetSection = () => {};
    let getSectionEntered = new Promise((r) => { enteredGetSection = r; });
    let releaseGetSection = () => {};
    let enteredSearch = () => {};
    let searchEntered = new Promise((r) => { enteredSearch = r; });
    let releaseSearch = () => {};
    const adapter = {
      gameId: 'toctou-world',
      pluginId: 'wisp-plugin-toctou',
      displayName: 'TOCTOU World',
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
      playbook: {
        getIndex: async () => ({
          guardrails: ['基础守则'],
          topics: [{ sectionId: 'basics', title: '基础指南', summary: '概览' }],
        }),
        getSection: async (_eid, sid) => {
          enteredGetSection();
          await new Promise((r) => { releaseGetSection = r; });
          if (sid === 'reject-after-leave') throw new Error('world disconnected');
          if (sid === 'missing') return null;
          return { sectionId: 'basics', title: '基础指南', content: '基础内容', relatedSections: [] };
        },
        search: async (_eid, q) => {
          enteredSearch();
          await new Promise((r) => { releaseSearch = r; });
          if (q === 'reject-after-leave') throw new Error('search world disconnected');
          return { query: q, entries: [] };
        },
      },
      async join(s) {
        const bodyId = `body-${s.entityId}`;
        liveBodies.set(s.entityId, bodyId);
        return { ok: true, bodyId };
      },
      async leave(s) {
        liveBodies.delete(s.entityId);
      },
      isBodyLive: (eid) => liveBodies.has(eid),
      onBodyLost: () => () => {},
    };
    host.rootCtx.play.registerGame(adapter);
    await host.control.dispatch('play.presence.report', { pluginId: adapter.pluginId, label: '世界A', address: { host: 'world-a.local' } });
    const joinA = await broker.joinByAddress('ent-toctou', {
      pluginId: adapter.pluginId,
      address: { host: 'world-a.local' },
      identity: { username: 'ToctouTester' },
    });
    eq('World A 入场成功', joinA.ok, true);
    await host.rootCtx.play.upsertWorldNote({
      entityId: 'ent-toctou',
      pluginId: adapter.pluginId,
      key: 'base/secret_a',
      value: 'WORLD_A_SECRET_NOTE',
      pinned: true,
    });

    const consultDef = tools.resolveDefinition('play_consult_playbook', scope.ctx).definition;
    const consultPromise = consultDef.execute(
      { sectionId: 'basics' },
      {
        entityId: 'ent-toctou',
        loopId: 'main',
        loopKind: 'main',
        turnId: 't-toctou',
        trigger: makeTrigger(),
        callId: 'c-toctou',
        stamp: {
          bootId: 'boot-mk22-toctou',
          entityId: 'ent-toctou',
          runEpoch: 1,
          controlEpoch: 1,
          configVersion: 1,
          personaFingerprint: `sha256:${'d'.repeat(64)}`,
          session: null,
        },
        signal: new AbortController().signal,
        memory: scope.memory,
        concludeTurn() {},
        deferContext() {},
        recordExternalSpeech() {},
      },
    );
    await getSectionEntered;
    await broker.performLeave('ent-toctou', { reason: 'switch-world' });
    await host.control.dispatch('play.presence.report', { pluginId: adapter.pluginId, label: '世界B', address: { host: 'world-b.local' } });
    const joinB = await broker.joinByAddress('ent-toctou', {
      pluginId: adapter.pluginId,
      address: { host: 'world-b.local' },
      identity: { username: 'ToctouTester' },
    });
    eq('同 bodyId 并发换服到 World B 成功', joinB.ok && joinB.bodyId === joinA.bodyId, true);
    releaseGetSection();
    const consultOut = await consultPromise;
    eq('异步期间换服后 play_consult_playbook 必须拒绝并返回 not-in-world', consultOut.ok === false && consultOut.reason, 'not-in-world');
    eq('异步期间换服后不得泄漏旧世界 worldNotes', JSON.stringify(consultOut).includes('WORLD_A_SECRET_NOTE'), false);

    // 同步验证 missing-section 与 search 路径的并发退场/换服 TOCTOU 拒绝
    searchEntered = new Promise((r) => { enteredSearch = r; });
    const searchPromise = consultDef.execute(
      { query: 'none' },
      {
        entityId: 'ent-toctou',
        loopId: 'main',
        loopKind: 'main',
        turnId: 't-toctou-search',
        trigger: makeTrigger(),
        callId: 'c-toctou-search',
        stamp: {
          bootId: 'boot-mk22-toctou',
          entityId: 'ent-toctou',
          runEpoch: 1,
          controlEpoch: 1,
          configVersion: 1,
          personaFingerprint: `sha256:${'d'.repeat(64)}`,
          session: null,
        },
        signal: new AbortController().signal,
        memory: scope.memory,
        concludeTurn() {},
        deferContext() {},
        recordExternalSpeech() {},
      },
    );
    await searchEntered;
    await broker.performLeave('ent-toctou', { reason: 'leave-during-search' });
    releaseSearch();
    const searchOut = await searchPromise;
    eq('search 期间退场必须拒绝并返回 not-in-world', searchOut.ok === false && searchOut.reason, 'not-in-world');

    await host.control.dispatch('play.presence.report', { pluginId: adapter.pluginId, label: '世界C', address: { host: 'world-c.local' } });
    const joinC = await broker.joinByAddress('ent-toctou', { pluginId: adapter.pluginId, address: { host: 'world-c.local' }, identity: { username: 'ToctouTester' } });
    eq('World C 入场成功', joinC.ok, true);
    getSectionEntered = new Promise((r) => { enteredGetSection = r; });
    const missPromise = consultDef.execute(
      { sectionId: 'missing' },
      {
        entityId: 'ent-toctou',
        loopId: 'main',
        loopKind: 'main',
        turnId: 't-toctou-miss',
        trigger: makeTrigger(),
        callId: 'c-toctou-miss',
        stamp: {
          bootId: 'boot-mk22-toctou',
          entityId: 'ent-toctou',
          runEpoch: 1,
          controlEpoch: 1,
          configVersion: 1,
          personaFingerprint: `sha256:${'d'.repeat(64)}`,
          session: null,
        },
        signal: new AbortController().signal,
        memory: scope.memory,
        concludeTurn() {},
        deferContext() {},
        recordExternalSpeech() {},
      },
    );
    await getSectionEntered;
    await broker.performLeave('ent-toctou', { reason: 'leave-during-missing-section' });
    releaseGetSection();
    const missOut = await missPromise;
    eq('section-not-found 分支退场必须拒绝并返回 not-in-world', missOut.ok === false && missOut.reason, 'not-in-world');

    // 验证离场导致 getSection/search reject（断连抛错）时，isSameActiveWorld 优先返回 not-in-world 而非 provider-error
    await host.control.dispatch('play.presence.report', { pluginId: adapter.pluginId, label: '世界D', address: { host: 'world-d.local' } });
    const joinD = await broker.joinByAddress('ent-toctou', { pluginId: adapter.pluginId, address: { host: 'world-d.local' }, identity: { username: 'ToctouTester' } });
    eq('World D 入场成功', joinD.ok, true);
    getSectionEntered = new Promise((r) => { enteredGetSection = r; });
    const rejectSecPromise = consultDef.execute(
      { sectionId: 'reject-after-leave' },
      {
        entityId: 'ent-toctou',
        loopId: 'main',
        loopKind: 'main',
        turnId: 't-toctou-sec-reject',
        trigger: makeTrigger(),
        callId: 'c-toctou-sec-reject',
        stamp: {
          bootId: 'boot-mk22-toctou',
          entityId: 'ent-toctou',
          runEpoch: 1,
          controlEpoch: 1,
          configVersion: 1,
          personaFingerprint: `sha256:${'d'.repeat(64)}`,
          session: null,
        },
        signal: new AbortController().signal,
        memory: scope.memory,
        concludeTurn() {},
        deferContext() {},
        recordExternalSpeech() {},
      },
    );
    await getSectionEntered;
    await broker.performLeave('ent-toctou', { reason: 'leave-before-sec-reject' });
    releaseGetSection();
    const rejectSecOut = await rejectSecPromise;
    eq('getSection 期间离场且 provider 抛错必须优先返回 not-in-world 而非 provider-error', rejectSecOut.ok === false && rejectSecOut.reason, 'not-in-world');

    await host.control.dispatch('play.presence.report', { pluginId: adapter.pluginId, label: '世界E', address: { host: 'world-e.local' } });
    const joinE = await broker.joinByAddress('ent-toctou', { pluginId: adapter.pluginId, address: { host: 'world-e.local' }, identity: { username: 'ToctouTester' } });
    eq('World E 入场成功', joinE.ok, true);
    searchEntered = new Promise((r) => { enteredSearch = r; });
    const rejectSearchPromise = consultDef.execute(
      { query: 'reject-after-leave' },
      {
        entityId: 'ent-toctou',
        loopId: 'main',
        loopKind: 'main',
        turnId: 't-toctou-search-reject',
        trigger: makeTrigger(),
        callId: 'c-toctou-search-reject',
        stamp: {
          bootId: 'boot-mk22-toctou',
          entityId: 'ent-toctou',
          runEpoch: 1,
          controlEpoch: 1,
          configVersion: 1,
          personaFingerprint: `sha256:${'d'.repeat(64)}`,
          session: null,
        },
        signal: new AbortController().signal,
        memory: scope.memory,
        concludeTurn() {},
        deferContext() {},
        recordExternalSpeech() {},
      },
    );
    await searchEntered;
    await broker.performLeave('ent-toctou', { reason: 'leave-before-search-reject' });
    releaseSearch();
    const rejectSearchOut = await rejectSearchPromise;
    eq('search 期间离场且 provider 抛错必须优先返回 not-in-world 而非 provider-error', rejectSearchOut.ok === false && rejectSearchOut.reason, 'not-in-world');
  } finally {
    await host.dispose();
    await rm(dataDir, { recursive: true, force: true });
  }
});

const ok = summary('MK22 world-notes-v2');
process.exitCode = ok ? exitCodeForFailures() : 1;
