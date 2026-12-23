/**
 * T4 \u6d4b\u8bd5\uff1a`PlayBroker` \u6838\u5fc3\u3002
 *
 * \u5b88\u56db\u4ef6\u4e8b\uff1a
 *
 *   1. **\u4e24\u5c42\u8fb9\u754c**\u3002broker \u53ea\u80fd\u901a\u8fc7 `PluginFacade` \u4e0e\u63d2\u4ef6\u6253\u4ea4\u9053\uff0c
 *      \u4e0d\u80fd\u78b0\u7b2c\u4e00\u5c42\u5185\u90e8\u4ef6\u3002\u8fd9\u91cc\u7528\u5047 facade\uff08\u6ca1\u6709 gateway/hosts\uff09\u6765\u9a8c\u8bc1\u5b83\u80fd\u8dd1\u3002
 *   2. **\u53d7\u7406 \u2260 \u5b8c\u6210**\u3002\u53d7\u7406\u9636\u6bb5\u7684\u62d2\u7edd\u4e0d\u5199\u5b58\u6863\u3002
 *   3. **\u5931\u8d25\u8bb0\u8d26**\u3002\u7ed1\u5b9a\u5931\u8d25\u8981\u5199 `failStreak`\uff0c\u8fbe\u4e0a\u9650\u540e\u4e0d\u518d\u5c1d\u8bd5\u3002
 *   4. **\u5019\u9009\u6392\u5e8f\u4e0e\u53ef\u52a0\u5165\u6027**\u3002\u7528\u6237\u5728\u7684\u4e16\u754c\u6392\u7b2c\u4e00\uff0c
 *      \u6ca1\u8eab\u4efd / \u63d2\u4ef6\u4e0d\u6d3b\u8dc3 / \u51b7\u5374\u4e2d / \u5931\u8d25\u8fc7\u591a \u90fd\u8981\u7ed9\u51fa\u539f\u56e0\u3002
 */

import assert from 'node:assert';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let checks = 0;
let failures = 0;

async function check(name, fn) {
  checks += 1;
  try {
    await fn();
    console.log('  PASS ' + name);
  } catch (err) {
    failures += 1;
    console.log('  FAIL ' + name + ': ' + err.message);
  }
}

const { PlayBroker, randomSaveKey } = await import(new URL('../dist/play/broker.js', import.meta.url));
const { PlaySaveStore } = await import(new URL('../dist/play/save-store.js', import.meta.url));
const { UserPresence } = await import(new URL('../dist/play/presence.js', import.meta.url));
const { UserProfile } = await import(new URL('../dist/play/user-profile.js', import.meta.url));
const { PLAY_CONTROL_METHODS, makePlayControlHandlers } = await import(
  new URL('../dist/play/control.js', import.meta.url)
);

async function freshDir() {
  return mkdtemp(join(tmpdir(), 'wisp-broker-'));
}

// ============ \u5047\u7b2c\u4e00\u5c42\uff08\u53ea\u6709 facade \u5f62\u72b6\uff0c\u6ca1\u6709\u4efb\u4f55\u5185\u90e8\u4ef6\uff09 ============

/**
 * \u9020\u4e00\u4e2a\u5047 facade\u3002
 *
 * \u5b83**\u6545\u610f\u4e0d\u5e26** gateway / hosts / halt / activities \u2014\u2014
 * \u5982\u679c broker \u80fd\u5728\u8fd9\u4e2a\u5bf9\u8c61\u4e0a\u8dd1\u901a\uff0c\u5c31\u8bc1\u660e\u5b83\u6ca1\u6709\u7a7f\u900f\u7b2c\u4e00\u5c42\u3002
 */
function makeFakeFacade(opts = {}) {
  const calls = { bind: 0, unbind: 0, listJoinable: 0, validate: [] };
  const bound = new Set();
  // 模拟重启：身体其实已经没了，但存档里还说 in-world。
  // 不模拟的话 restore 会以为它还活着而跳过，测不到真正要测的东西。
  const liveOverride = opts.live;
  const joinables = opts.joinables ?? [];
  const bindResult = opts.bindResult;
  // 地址校验结论可切换：默认通过；传 `{ ok: false, detail }` 即模拟插件拒绝地址。
  const validateResult = opts.validateResult;

  const facade = {
    listJoinable: () => {
      calls.listJoinable += 1;
      return joinables;
    },
    bindBody: async (req) => {
      calls.bind += 1;
      if (bindResult !== undefined) return bindResult;
      bound.add(req.entityId + '/' + req.pluginId);
      return { ok: true, bodyId: 'body-' + String(calls.bind), connected: null, connectError: null };
    },
    unbindBody: async (entityId, pluginId) => {
      calls.unbind += 1;
      bound.delete(entityId + '/' + pluginId);
    },
    bindingsOf: () => [],
    isBindingLive: () => (liveOverride === undefined ? bound.size > 0 : liveOverride),
    validateAddress: (pluginId, address) => {
      calls.validate.push({ pluginId, address });
      if (validateResult !== undefined) return validateResult;
      return { ok: true };
    },
    onLifecycle: () => () => {},
  };

  return { facade, calls, bound };
}

/** \u9020\u4e00\u4e2a\u53ef\u52a0\u5165\u63d2\u4ef6\u3002 */
function makeJoinable(overrides = {}) {
  // 最小 Cordis 形态的 joinable（`PlayJoinablePlugin`）：只填 broker 真正会读的字段。
  // 不经过任何旧协议固件，因此这里没有 `wisp-plugin/2` / `wisp-hsm/2` 之类已退役字段。
  const addressSchema = {
    type: 'object',
    additionalProperties: false,
    properties: { host: { type: 'string' }, port: { type: 'number' } },
    required: ['host'],
  };
  const identitySchema = {
    type: 'object',
    additionalProperties: false,
    properties: { username: { type: 'string' } },
    required: ['username'],
  };
  return {
    pluginId: 'p-mc',
    pluginInstanceId: 'inst-1',
    gameId: 'test-game',
    displayName: '测试游戏',
    active: true,
    saveKey: 'p-0123456789abcdef',
    addressSchema,
    identitySchema,
    ...overrides,
  };
}

/** \u9020\u4e00\u4efd\u5e26\u4e16\u754c\u4e0e\u8eab\u4efd\u7684\u5b58\u6863\u3002 */
async function seedSave(saves, entityId, opts = {}) {
  const saveKey = opts.saveKey ?? 'p-0123456789abcdef';
  const pluginId = opts.pluginId ?? 'p-mc';
  const worldKey = opts.worldKey ?? 'wk-test';

  await saves.update(entityId, pluginId, 'test-game', saveKey, (s) => ({
    ...s,
    identity: {
      values: opts.identity ?? { username: 'wisp-tester' },
      secretRefs: {},
    },
    policy: opts.policy ?? s.policy,
    worlds: [
      {
        worldKey,
        label: opts.label ?? '\u6d4b\u8bd5\u4e16\u754c',
        address: opts.address ?? { host: '127.0.0.1', port: 25565 },
        addressDigest: opts.addressDigest ?? 'digest-1',
        origin: 'self-discovered',
        firstSeenAt: '2026-11-25T10:00:00.000Z',
        lastJoinAttemptAt: opts.lastJoinAttemptAt ?? null,
        lastJoinResult: null,
        lastJoinedAt: null,
        joinCount: opts.joinCount ?? 0,
        failStreak: opts.failStreak ?? 0,
      },
    ],
    current: opts.current ?? s.current,
  }));

  return { saveKey, pluginId, worldKey };
}

// ============ \u4e24\u5c42\u8fb9\u754c ============

await check('broker \u53ea\u9760 facade \u5c31\u80fd\u8dd1\uff08\u5047 facade \u4e0a\u6ca1\u6709 gateway/hosts\uff09', async () => {
  const dir = await freshDir();
  try {
    const saves = new PlaySaveStore({ dataDir: dir });
    const presence = new UserPresence({ dataDir: dir });
    const { facade } = makeFakeFacade({ joinables: [makeJoinable()] });

    // \u6545\u610f\u65ad\u8a00\uff1a\u5047 facade \u4e0a\u786e\u5b9e\u6ca1\u6709\u7b2c\u4e00\u5c42\u5185\u90e8\u4ef6
    for (const banned of ['gateway', 'hosts', 'halt', 'activities', 'epochs']) {
      assert.strictEqual(facade[banned], undefined, `\u5047 facade \u4e0d\u5e94\u6709 ${banned}`);
    }

    const broker = new PlayBroker({ facade, saves, presence, now: () => Date.now() });
    await seedSave(saves, 'e1');
    const sit = await broker.situationOf('e1');

    assert.ok(Array.isArray(sit.offers), '\u80fd\u8dd1\u901a\uff0c\u8bf4\u660e broker \u6ca1\u6709\u7a7f\u900f\u7b2c\u4e00\u5c42');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ============ situationOf ============

await check('situationOf \u5217\u51fa\u5b58\u6863\u91cc\u7684\u4e16\u754c\uff0c\u4e14\u4e0d\u542b\u5730\u5740\u4e0e\u8eab\u4efd\u5b9e\u503c', async () => {
  const dir = await freshDir();
  try {
    const saves = new PlaySaveStore({ dataDir: dir });
    const presence = new UserPresence({ dataDir: dir });
    const { facade } = makeFakeFacade({ joinables: [makeJoinable()] });
    const broker = new PlayBroker({ facade, saves, presence, now: () => Date.now() });

    await seedSave(saves, 'e1');
    const sit = await broker.situationOf('e1');

    assert.strictEqual(sit.offers.length, 1);
    const asText = JSON.stringify(sit);
    for (const leak of ['127.0.0.1', 'wisp-tester', '25565']) {
      assert.ok(!asText.includes(leak), `situation \u4e0d\u5e94\u542b "${leak}"\uff0c\u5b9e\u9645\uff1a${asText}`);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await check('\u6ca1\u8eab\u4efd\u65f6 blockedReason=identity-missing', async () => {
  const dir = await freshDir();
  try {
    const saves = new PlaySaveStore({ dataDir: dir });
    const presence = new UserPresence({ dataDir: dir });
    const { facade } = makeFakeFacade({ joinables: [makeJoinable()] });
    const broker = new PlayBroker({ facade, saves, presence, now: () => Date.now() });

    await seedSave(saves, 'e1', { identity: {} });
    const sit = await broker.situationOf('e1');
    assert.strictEqual(sit.offers[0].blockedReason, 'identity-missing');
    assert.strictEqual(sit.offers[0].joinable, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await check('\u63d2\u4ef6\u4e0d\u6d3b\u8dc3\u65f6 blockedReason=plugin-not-active', async () => {
  const dir = await freshDir();
  try {
    const saves = new PlaySaveStore({ dataDir: dir });
    const presence = new UserPresence({ dataDir: dir });
    const { facade } = makeFakeFacade({ joinables: [makeJoinable({ active: false })] });
    const broker = new PlayBroker({ facade, saves, presence, now: () => Date.now() });

    await seedSave(saves, 'e1');
    const sit = await broker.situationOf('e1');
    assert.strictEqual(sit.offers[0].blockedReason, 'plugin-not-active');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await check('\u7b56\u7565\u7981\u6b62\u65f6 blockedReason=policy-forbids', async () => {
  const dir = await freshDir();
  try {
    const saves = new PlaySaveStore({ dataDir: dir });
    const presence = new UserPresence({ dataDir: dir });
    const { facade } = makeFakeFacade({ joinables: [makeJoinable()] });
    const broker = new PlayBroker({ facade, saves, presence, now: () => Date.now() });

    await seedSave(saves, 'e1', {
      policy: {
        followUser: 'prefer',
        allowSelfInitiatedJoin: false,
        rejoinOnRestart: true,
        joinCooldownMs: 60000,
        maxFailStreak: 3,
      },
    });
    const sit = await broker.situationOf('e1');
    assert.strictEqual(sit.offers[0].blockedReason, 'policy-forbids');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await check('\u51b7\u5374\u4e2d blockedReason=cooldown', async () => {
  const dir = await freshDir();
  try {
    const saves = new PlaySaveStore({ dataDir: dir });
    const presence = new UserPresence({ dataDir: dir });
    const { facade } = makeFakeFacade({ joinables: [makeJoinable()] });
    const nowMs = Date.parse('2026-11-25T10:00:00.000Z');
    const broker = new PlayBroker({ facade, saves, presence, now: () => nowMs });

    // \u4e0a\u6b21\u5c1d\u8bd5\u5c31\u5728 1 \u79d2\u524d\uff08\u9ed8\u8ba4\u51b7\u5374 60 \u79d2\uff09
    await seedSave(saves, 'e1', { lastJoinAttemptAt: new Date(nowMs - 1000).toISOString() });
    const sit = await broker.situationOf('e1');
    assert.strictEqual(sit.offers[0].blockedReason, 'cooldown');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await check('\u5931\u8d25\u6b21\u6570\u8fbe\u4e0a\u9650\u65f6 blockedReason=fail-streak', async () => {
  const dir = await freshDir();
  try {
    const saves = new PlaySaveStore({ dataDir: dir });
    const presence = new UserPresence({ dataDir: dir });
    const { facade } = makeFakeFacade({ joinables: [makeJoinable()] });
    const broker = new PlayBroker({ facade, saves, presence, now: () => Date.now() });

    await seedSave(saves, 'e1', { failStreak: 3 }); // \u9ed8\u8ba4 maxFailStreak=3
    const sit = await broker.situationOf('e1');
    assert.strictEqual(sit.offers[0].blockedReason, 'fail-streak');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await check('\u7528\u6237\u5728\u7684\u4e16\u754c\u6392\u5728\u7b2c\u4e00', async () => {
  const dir = await freshDir();
  try {
    const saves = new PlaySaveStore({ dataDir: dir });
    const nowMs = Date.parse('2026-11-25T10:00:00.000Z');
    const presence = new UserPresence({ dataDir: dir, now: () => nowMs });
    const { facade } = makeFakeFacade({ joinables: [makeJoinable()] });
    const broker = new PlayBroker({ facade, saves, presence, now: () => nowMs });

    // A \u4e16\u754c\uff1a\u5b58\u6863\u91cc\u6709\u3001\u7528\u6237\u4e0d\u5728\uff0c\u4f46 joinCount \u5f88\u9ad8
    await seedSave(saves, 'e1', {
      worldKey: 'wk-a',
      label: 'A',
      addressDigest: 'digest-a',
      joinCount: 99,
    });
    // B \u4e16\u754c\uff1a\u7528\u6237\u5728\u8fd9\u91cc
    await saves.update('e1', 'p-mc', 'test-game', 'p-0123456789abcdef', (s) => ({
      ...s,
      worlds: [
        ...s.worlds,
        {
          worldKey: 'wk-b',
          label: 'B',
          address: { host: 'h', port: 1 },
          addressDigest: 'digest-b',
          origin: 'self-discovered',
          firstSeenAt: '2026-11-25T10:00:00.000Z',
          lastJoinAttemptAt: null,
          lastJoinResult: null,
          lastJoinedAt: null,
          joinCount: 0,
          failStreak: 0,
        },
      ],
    }));

    await presence.report({
      pluginId: 'p-mc',
      address: { host: 'h', port: 1 },
      addressDigest: 'digest-b',
      label: 'B',
      source: 'control-report',
    });

    const sit = await broker.situationOf('e1');
    assert.ok(sit.offers.length >= 2, '\u5e94\u81f3\u5c11\u4e24\u4e2a\u5019\u9009');
    assert.strictEqual(sit.offers[0].label, 'B', '\u7528\u6237\u5728\u7684\u5e94\u6392\u7b2c\u4e00\uff0c\u5b9e\u9645\uff1a' + sit.offers[0].label);
    assert.strictEqual(sit.offers[0].userIsHere, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await check('\u4e0d\u77e5\u9053\u7528\u6237\u5728\u54ea\u65f6 offer \u4e0d\u6807 userIsHere', async () => {
  const dir = await freshDir();
  try {
    const saves = new PlaySaveStore({ dataDir: dir });
    const presence = new UserPresence({ dataDir: dir });
    const { facade } = makeFakeFacade({ joinables: [makeJoinable()] });
    const broker = new PlayBroker({ facade, saves, presence, now: () => Date.now() });

    await seedSave(saves, 'e1');
    const sit = await broker.situationOf('e1');
    assert.strictEqual(sit.offers[0].userIsHere, false);
    assert.strictEqual(sit.userPresenceNote, null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ============ \u53d7\u7406\u4e0e\u6267\u884c ============

await check('\u53d7\u7406\u62d2\u7edd\u65f6\u4e0d\u5199\u5b58\u6863', async () => {
  const dir = await freshDir();
  try {
    const saves = new PlaySaveStore({ dataDir: dir });
    const presence = new UserPresence({ dataDir: dir });
    const { facade } = makeFakeFacade({ joinables: [makeJoinable()] });
    const broker = new PlayBroker({ facade, saves, presence, now: () => Date.now() });

    const { saveKey, pluginId, worldKey } = await seedSave(saves, 'e1', { identity: {} });
    const before = await saves.read('e1', pluginId, 'test-game', saveKey);

    const r = await broker.acceptJoin('e1', {
      offerId: 'x',
      pluginId,
      saveKey,
      worldKey,
      replaceCurrent: false,
    });
    assert.strictEqual(r.ok, false);

    const after = await saves.read('e1', pluginId, 'test-game', saveKey);
    assert.strictEqual(after.save.revision, before.save.revision, '\u53d7\u7406\u9636\u6bb5\u62d2\u7edd\u4e0d\u5e94\u5199\u5b58\u6863');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await check('performJoin \u6210\u529f\u540e\u5b58\u6863 current=in-world', async () => {
  const dir = await freshDir();
  try {
    const saves = new PlaySaveStore({ dataDir: dir });
    const presence = new UserPresence({ dataDir: dir });
    const { facade, calls } = makeFakeFacade({ joinables: [makeJoinable()] });
    const broker = new PlayBroker({ facade, saves, presence, now: () => Date.now() });

    const { saveKey, pluginId, worldKey } = await seedSave(saves, 'e1');
    const r = await broker.performJoin('e1', {
      offerId: 'x',
      pluginId,
      saveKey,
      worldKey,
      replaceCurrent: false,
    });

    assert.strictEqual(r.ok, true, '\u5e94\u6210\u529f\uff0c\u5b9e\u9645\uff1a' + JSON.stringify(r));
    assert.strictEqual(calls.bind, 1);

    const after = await saves.read('e1', pluginId, 'test-game', saveKey);
    assert.strictEqual(after.save.current.state, 'in-world');
    assert.strictEqual(after.save.current.worldKey, worldKey);
    assert.strictEqual(after.save.worlds[0].joinCount, 1);
    assert.strictEqual(after.save.worlds[0].failStreak, 0);
    assert.ok(after.save.history.length > 0, '\u5e94\u8bb0\u4e00\u6761\u5386\u53f2');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await check('\u7ed1\u5b9a\u5931\u8d25\u65f6\u5199 failStreak \u4e0e\u5386\u53f2', async () => {
  const dir = await freshDir();
  try {
    const saves = new PlaySaveStore({ dataDir: dir });
    const presence = new UserPresence({ dataDir: dir });
    const { facade } = makeFakeFacade({
      joinables: [makeJoinable()],
      bindResult: { ok: false, reason: 'plugin-rejected', detail: 'transport-unavailable' },
    });
    const broker = new PlayBroker({ facade, saves, presence, now: () => Date.now() });

    const { saveKey, pluginId, worldKey } = await seedSave(saves, 'e1');
    const r = await broker.performJoin('e1', {
      offerId: 'x',
      pluginId,
      saveKey,
      worldKey,
      replaceCurrent: false,
    });
    assert.strictEqual(r.ok, false);

    const after = await saves.read('e1', pluginId, 'test-game', saveKey);
    assert.strictEqual(after.save.worlds[0].failStreak, 1, '\u5931\u8d25\u5e94\u8ba1\u5165 failStreak');
    assert.strictEqual(after.save.worlds[0].lastJoinResult, 'plugin-rejected');
    assert.strictEqual(after.save.current.state, 'idle', '\u5931\u8d25\u4e0d\u5e94\u628a current \u6539\u6210 in-world');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await check('replaceCurrent=false \u4e14\u5df2\u5728\u522b\u7684\u4e16\u754c\u65f6\u62a5 already-in-world', async () => {
  const dir = await freshDir();
  try {
    const saves = new PlaySaveStore({ dataDir: dir });
    const presence = new UserPresence({ dataDir: dir });
    const { facade } = makeFakeFacade({ joinables: [makeJoinable()] });
    const broker = new PlayBroker({ facade, saves, presence, now: () => Date.now() });

    // **顺序很重要**：先建含两个世界的合法存档，
    // 再把 current 指向其中一个。反过来写的话，
    // 第二次 update 读出来的存档已经是坏的（存档校验会拒绝）。
    const { saveKey, pluginId, worldKey } = await seedSave(saves, 'e1');
    await saves.update('e1', pluginId, 'test-game', saveKey, (s) => ({
      ...s,
      worlds: [
        ...s.worlds,
        {
          worldKey: 'wk-other',
          label: 'other',
          address: {},
          addressDigest: 'd2',
          origin: 'self-discovered',
          firstSeenAt: '2026-11-25T10:00:00.000Z',
          lastJoinAttemptAt: null,
          lastJoinResult: null,
          lastJoinedAt: null,
          joinCount: 1,
          failStreak: 0,
        },
      ],
    }));
    await saves.update('e1', pluginId, 'test-game', saveKey, (s) => ({
      ...s,
      current: { state: 'in-world', worldKey: 'wk-other', bodyId: 'b0', since: '2026-11-25T10:00:00.000Z' },
    }));

    const r = await broker.performJoin('e1', {
      offerId: 'x',
      pluginId,
      saveKey,
      worldKey,
      replaceCurrent: false,
    });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.reason, 'already-in-world');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await check('replaceCurrent=true 且已在别的世界时**不报** already-in-world', async () => {
  // 旧实现在 `#checkJoinable` 里只看 `bypassCooldown`：
  //
  //   if (entry.save.current.state === 'in-world' && spec.bypassCooldown !== true)
  //     return { ok: false, reason: 'already-in-world' };
  //
  // 于是 `replaceCurrent: true` 在这里就被拦死，`performJoin` 里那段
  // 「先 performLeave 再 performJoin」的换世界逻辑**永远走不到**。
  //
  // 表现是：模型说「换到那个世界去」，内核回 `already-in-world`。
  const dir = await freshDir();
  try {
    const saves = new PlaySaveStore({ dataDir: dir });
    const presence = new UserPresence({ dataDir: dir });
    const { facade } = makeFakeFacade({ joinables: [makeJoinable()] });
    const broker = new PlayBroker({ facade, saves, presence, now: () => Date.now() });

    const { saveKey, pluginId, worldKey } = await seedSave(saves, 'e1');
    await saves.update('e1', pluginId, 'test-game', saveKey, (s) => ({
      ...s,
      worlds: [
        ...s.worlds,
        {
          worldKey: 'wk-other',
          label: 'other',
          address: {},
          addressDigest: 'd2',
          origin: 'self-discovered',
          firstSeenAt: '2026-11-25T10:00:00.000Z',
          lastJoinAttemptAt: null,
          lastJoinResult: null,
          lastJoinedAt: null,
          joinCount: 1,
          failStreak: 0,
        },
      ],
    }));
    await saves.update('e1', pluginId, 'test-game', saveKey, (s) => ({
      ...s,
      current: { state: 'in-world', worldKey: 'wk-other', bodyId: 'b0', since: '2026-11-25T10:00:00.000Z' },
    }));

    const r = await broker.performJoin('e1', {
      offerId: 'x',
      pluginId,
      saveKey,
      worldKey,
      replaceCurrent: true,
    });

    // 关键：**不能是 already-in-world**。
    // 换世界路径会先 leave 再 join，这里的 fake facade 可能让 join 本身失败，
    // 但那不影响本条断言——我们只验证它没被门拦住。
    assert.notStrictEqual(
      r.reason,
      'already-in-world',
      `replaceCurrent=true 不应被 already-in-world 拦住，实际：${JSON.stringify(r)}`,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await check('replaceCurrent=true 但已在**目标**世界时仍报 already-in-world', async () => {
  // 已在目标世界里的「换世界」等于原地重进，
  // 那不是换世界，是重复加入——仍应拒。
  const dir = await freshDir();
  try {
    const saves = new PlaySaveStore({ dataDir: dir });
    const presence = new UserPresence({ dataDir: dir });
    const { facade } = makeFakeFacade({ joinables: [makeJoinable()] });
    const broker = new PlayBroker({ facade, saves, presence, now: () => Date.now() });

    const { saveKey, pluginId, worldKey } = await seedSave(saves, 'e1');
    await saves.update('e1', pluginId, 'test-game', saveKey, (s) => ({
      ...s,
      current: { state: 'in-world', worldKey, bodyId: 'b0', since: '2026-11-25T10:00:00.000Z' },
    }));

    const r = await broker.performJoin('e1', {
      offerId: 'x',
      pluginId,
      saveKey,
      worldKey,
      replaceCurrent: true,
    });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.reason, 'already-in-world');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await check('performLeave \u540e current \u53d8 idle \u4e14\u8bb0\u5386\u53f2', async () => {
  const dir = await freshDir();
  try {
    const saves = new PlaySaveStore({ dataDir: dir });
    const presence = new UserPresence({ dataDir: dir });
    const { facade, calls } = makeFakeFacade({ joinables: [makeJoinable()] });
    const broker = new PlayBroker({ facade, saves, presence, now: () => Date.now() });

    const { saveKey, pluginId, worldKey } = await seedSave(saves, 'e1');
    await broker.performJoin('e1', { offerId: 'x', pluginId, saveKey, worldKey, replaceCurrent: false });

    const r = await broker.performLeave('e1', { reason: '\u7d2f\u4e86' });
    assert.strictEqual(r.ok, true, '\u5e94\u6210\u529f\uff0c\u5b9e\u9645\uff1a' + JSON.stringify(r));
    assert.ok(calls.unbind >= 1, '\u5e94\u8c03\u8fc7 unbind');

    const after = await saves.read('e1', pluginId, 'test-game', saveKey);
    assert.strictEqual(after.save.current.state, 'idle');
    assert.ok(
      after.save.history.some((h) => h.kind === 'leave'),
      '\u5e94\u8bb0\u4e00\u6761 leave \u5386\u53f2',
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await check('\u4e0d\u5728\u4e16\u754c\u91cc\u65f6 performLeave \u62a5 not-in-world', async () => {
  const dir = await freshDir();
  try {
    const saves = new PlaySaveStore({ dataDir: dir });
    const presence = new UserPresence({ dataDir: dir });
    const { facade } = makeFakeFacade({ joinables: [makeJoinable()] });
    const broker = new PlayBroker({ facade, saves, presence, now: () => Date.now() });

    await seedSave(saves, 'e1');
    const r = await broker.performLeave('e1', { reason: null });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.reason, 'not-in-world');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ============ restore ============

await check('restore \u5bf9 in-world \u4e14 rejoinOnRestart \u7684\u5b58\u6863\u91cd\u65b0\u7ed1\u5b9a', async () => {
  const dir = await freshDir();
  try {
    const saves = new PlaySaveStore({ dataDir: dir });
    const presence = new UserPresence({ dataDir: dir });
    // isBindingLive \u8fd4\u56de false\uff0c\u6a21\u62df\u91cd\u542f\u540e\u8eab\u4f53\u6ca1\u4e86
    const { facade, calls } = makeFakeFacade({ joinables: [makeJoinable()], live: false });
    const broker = new PlayBroker({ facade, saves, presence, now: () => Date.now() });

    const { saveKey, pluginId, worldKey } = await seedSave(saves, 'e1', {
      policy: {
        followUser: 'prefer',
        allowSelfInitiatedJoin: true,
        rejoinOnRestart: true,
        joinCooldownMs: 0,
        maxFailStreak: 3,
      },
    });
    await broker.performJoin('e1', { offerId: 'x', pluginId, saveKey, worldKey, replaceCurrent: false });
    const bindsAfterJoin = calls.bind;

    const r = await broker.restore('e1');
    assert.ok(r.restored >= 1, `\u5e94\u6062\u590d\u81f3\u5c11\u4e00\u4efd\uff0c\u5b9e\u9645\uff1a${JSON.stringify(r)}`);
    assert.ok(calls.bind > bindsAfterJoin, '\u5e94\u91cd\u65b0\u7ed1\u5b9a\u4e00\u6b21');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await check('restore \u5bf9 rejoinOnRestart=false \u7684\u4e0d\u91cd\u5efa', async () => {
  const dir = await freshDir();
  try {
    const saves = new PlaySaveStore({ dataDir: dir });
    const presence = new UserPresence({ dataDir: dir });
    const { facade, calls } = makeFakeFacade({ joinables: [makeJoinable()] });
    const broker = new PlayBroker({ facade, saves, presence, now: () => Date.now() });

    const { saveKey, pluginId, worldKey } = await seedSave(saves, 'e1', {
      policy: {
        followUser: 'prefer',
        allowSelfInitiatedJoin: true,
        rejoinOnRestart: false,
        joinCooldownMs: 0,
        maxFailStreak: 3,
      },
    });
    await broker.performJoin('e1', { offerId: 'x', pluginId, saveKey, worldKey, replaceCurrent: false });
    const bindsAfterJoin = calls.bind;

    const r = await broker.restore('e1');
    assert.strictEqual(r.restored, 0);
    assert.strictEqual(calls.bind, bindsAfterJoin, '\u4e0d\u5e94\u91cd\u5efa');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ============ \u5b9e\u4f53\u4e0d\u5b58\u5728 / \u5220\u9664\u4e2d ============

await check('\u5b9e\u4f53\u4e0d\u5b58\u5728\u65f6\u62d2\u7edd\u52a0\u5165', async () => {
  const dir = await freshDir();
  try {
    const saves = new PlaySaveStore({ dataDir: dir });
    const presence = new UserPresence({ dataDir: dir });
    const { facade } = makeFakeFacade({ joinables: [makeJoinable()] });
    const broker = new PlayBroker({
      facade,
      saves,
      presence,
      now: () => Date.now(),
      entityExists: () => false,
    });

    const r = await broker.acceptJoin('nobody', {
      offerId: 'x',
      pluginId: 'p-mc',
      saveKey: 'p-0123456789abcdef',
      worldKey: 'wk-test',
      replaceCurrent: false,
    });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.reason, 'entity-not-found');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await check('\u5b9e\u4f53\u5220\u9664\u4e2d\u65f6\u62d2\u7edd\u52a0\u5165', async () => {
  const dir = await freshDir();
  try {
    const saves = new PlaySaveStore({ dataDir: dir });
    const presence = new UserPresence({ dataDir: dir });
    const { facade } = makeFakeFacade({ joinables: [makeJoinable()] });
    const broker = new PlayBroker({
      facade,
      saves,
      presence,
      now: () => Date.now(),
      entityDeleting: () => true,
    });

    const r = await broker.acceptJoin('e1', {
      offerId: 'x',
      pluginId: 'p-mc',
      saveKey: 'p-0123456789abcdef',
      worldKey: 'wk-test',
      replaceCurrent: false,
    });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.reason, 'entity-deleting');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await check('randomSaveKey \u7b26\u5408\u683c\u5f0f', () => {
  const k = randomSaveKey();
  assert.match(k, /^p-[0-9a-f]{16}$/);
});

// ============ joinByAddress / 控制面 play.join / play.leave ============
//
// 这一段接过了已删除的 `tests/play-join-entry.mjs` 里**别人没覆盖**的分支：
//   - `joinByAddress` 的 `not-joinable` / `address-invalid` / 自动建存档 / `user-declared`
//   - `play.join` 控制面的 `address-required` / `no-such-entity`
// 已在别处覆盖、这里不再重复：`performJoin` / `performLeave` 的受理与执行语义
// （本文件上半部分）、`already-in-world` 的三条分支（本文件）、
// `play.join` 成功入场与 `play.leave` 清槽（`tests/state-slot-kernel.mjs` E13）。

const ADDR = { host: '127.0.0.1', port: 25565 };

/** 造一份带身份的存档，避免 `identity-missing` 干扰本段要测的分支。 */
async function seedJoinableSave(saves, entityId) {
  await saves.update(entityId, 'p-mc', 'test-game', 'p-0123456789abcdef', (s) => ({
    ...s,
    identity: { values: { username: 'wisp-tester' }, secretRefs: {} },
  }));
}

await check('play.join / play.leave \u5df2\u767b\u8bb0\u5230\u63a7\u5236\u9762\u65b9\u6cd5\u8868', async () => {
  assert.ok(PLAY_CONTROL_METHODS.includes('play.join'), '\u5e94\u6709 play.join');
  assert.ok(PLAY_CONTROL_METHODS.includes('play.leave'), '\u5e94\u6709 play.leave');
});

await check('joinByAddress\uff1a\u5730\u5740\u5148\u8fc7\u63d2\u4ef6 schema\uff0c\u4e0d\u6302\u5730\u5740\u76f4\u63a5\u62d2', async () => {
  const dir = await freshDir();
  try {
    const saves = new PlaySaveStore({ dataDir: dir });
    const presence = new UserPresence({ dataDir: dir });
    const { facade, calls } = makeFakeFacade({
      joinables: [makeJoinable()],
      validateResult: { ok: false, detail: '\u5730\u5740\u4e0d\u5408 schema' },
    });
    const broker = new PlayBroker({ facade, saves, presence, now: () => Date.now() });
    await seedJoinableSave(saves, 'e1');

    const r = await broker.joinByAddress('e1', { pluginId: 'p-mc', address: ADDR });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.reason, 'address-invalid');
    assert.strictEqual(calls.validate.length, 1, '\u5e94\u6821\u9a8c\u4e00\u6b21\u5730\u5740');
    assert.strictEqual(calls.validate[0].pluginId, 'p-mc');

    const after = await saves.read('e1', 'p-mc', 'test-game', 'p-0123456789abcdef');
    assert.strictEqual(
      after.save.worlds.length,
      0,
      '\u5730\u5740\u4e0d\u5408\u6cd5\u4e0d\u5e94\u7559\u4e0b\u4e16\u754c\u7c3f\u6761\u76ee',
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await check('joinByAddress\uff1a\u672a\u58f0\u660e\u53ef\u52a0\u5165\u7684\u63d2\u4ef6\u62a5 not-joinable', async () => {
  const dir = await freshDir();
  try {
    const saves = new PlaySaveStore({ dataDir: dir });
    const presence = new UserPresence({ dataDir: dir });
    const { facade } = makeFakeFacade({ joinables: [] });
    const broker = new PlayBroker({ facade, saves, presence, now: () => Date.now() });

    const r = await broker.joinByAddress('e1', { pluginId: 'p-mc', address: ADDR });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.reason, 'not-joinable');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await check('joinByAddress\uff1a\u9996\u6b21\u73a9\u81ea\u52a8\u5efa\u5b58\u6863\uff08\u4e0d\u62a5 no-save\uff09', async () => {
  const dir = await freshDir();
  try {
    const saves = new PlaySaveStore({ dataDir: dir });
    const presence = new UserPresence({ dataDir: dir });
    const { facade } = makeFakeFacade({ joinables: [makeJoinable()] });
    const broker = new PlayBroker({ facade, saves, presence, now: () => Date.now() });

    // 完全没存档：应自动 ensure 一份，真正缺的只是身份
    const r = await broker.joinByAddress('brand-new', { pluginId: 'p-mc', address: ADDR });
    assert.notStrictEqual(r.reason ?? '', 'no-save', '\u5b9e\u9645\uff1a' + JSON.stringify(r));
    assert.strictEqual(r.reason, 'identity-missing');

    const created = await saves.read('brand-new', 'p-mc', 'test-game', 'p-0123456789abcdef');
    assert.strictEqual(created.exists, true, '\u5e94\u5df2\u81ea\u52a8\u5efa\u6863');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await check('joinByAddress\uff1a\u4eba\u7ed9\u7684\u5730\u5740\u8bb0\u4e3a user-declared\uff0c\u4e14 label \u53ef\u8ba4', async () => {
  const dir = await freshDir();
  try {
    const saves = new PlaySaveStore({ dataDir: dir });
    const presence = new UserPresence({ dataDir: dir });
    const { facade } = makeFakeFacade({ joinables: [makeJoinable()] });
    const broker = new PlayBroker({ facade, saves, presence, now: () => Date.now() });
    await seedJoinableSave(saves, 'e1');

    const r = await broker.joinByAddress('e1', { pluginId: 'p-mc', address: ADDR });
    assert.strictEqual(r.ok, true, '\u5e94\u52a0\u5165\u6210\u529f\uff0c\u5b9e\u9645\uff1a' + JSON.stringify(r));

    const after = await saves.read('e1', 'p-mc', 'test-game', 'p-0123456789abcdef');
    assert.strictEqual(after.save.current.state, 'in-world');
    assert.strictEqual(after.save.worlds.length, 1);
    assert.strictEqual(
      after.save.worlds[0].origin,
      'user-declared',
      '\u4eba\u660e\u786e\u7ed9\u7684\u5730\u5740\u5e94\u4e0e\u63a8\u65ad\u51fa\u7684\u533a\u5206\u5f00',
    );
    assert.strictEqual(after.save.worlds[0].label, '127.0.0.1:25565');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await check('joinByAddress\uff1a\u540c\u4e00\u5730\u5740\u518d\u6b21\u52a0\u5165\u4e0d\u91cd\u590d\u767b\u8bb0\u4e16\u754c', async () => {
  const dir = await freshDir();
  try {
    const saves = new PlaySaveStore({ dataDir: dir });
    const presence = new UserPresence({ dataDir: dir });
    const { facade } = makeFakeFacade({ joinables: [makeJoinable()] });
    const broker = new PlayBroker({ facade, saves, presence, now: () => Date.now() });
    await seedJoinableSave(saves, 'e1');

    await broker.joinByAddress('e1', { pluginId: 'p-mc', address: ADDR });

    // 已在世界时再走同一入口：应被 already-in-world 拦下，而不是重复入场
    const again = await broker.joinByAddress('e1', { pluginId: 'p-mc', address: ADDR });
    assert.strictEqual(again.ok, false);
    assert.strictEqual(again.reason, 'already-in-world');

    // 先离开再重进：这条路径才是「同一地址重复登记」的真正检验点
    await broker.performLeave('e1', { reason: 'test' });
    await broker.joinByAddress('e1', { pluginId: 'p-mc', address: ADDR });

    const after = await saves.read('e1', 'p-mc', 'test-game', 'p-0123456789abcdef');
    assert.strictEqual(after.save.worlds.length, 1, '\u540c\u4e00\u5730\u5740\u53ea\u5e94\u6709\u4e00\u6761\u4e16\u754c\u7c3f');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await check('play.join \u63a7\u5236\u9762\uff1a\u7f3a address \u65f6\u62a5 address-required\uff08\u4e0d\u9759\u9ed8\uff09', async () => {
  const dir = await freshDir();
  try {
    const saves = new PlaySaveStore({ dataDir: dir });
    const presence = new UserPresence({ dataDir: dir });
    const profile = new UserProfile({ dataDir: dir });
    const { facade } = makeFakeFacade({ joinables: [makeJoinable()] });
    const broker = new PlayBroker({ facade, saves, presence, now: () => Date.now() });
    const h = makePlayControlHandlers({
      presence,
      saves,
      profile,
      broker,
      entityExists: () => true,
    });

    const r = await h.get('play.join')({ entityId: 'e1', pluginId: 'p-mc' });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.reason, 'address-required');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await check('play.join \u63a7\u5236\u9762\uff1a\u5b9e\u4f53\u4e0d\u5b58\u5728\u65f6\u62a5 no-such-entity', async () => {
  const dir = await freshDir();
  try {
    const saves = new PlaySaveStore({ dataDir: dir });
    const presence = new UserPresence({ dataDir: dir });
    const profile = new UserProfile({ dataDir: dir });
    const { facade } = makeFakeFacade({ joinables: [makeJoinable()] });
    const broker = new PlayBroker({ facade, saves, presence, now: () => Date.now() });
    const h = makePlayControlHandlers({
      presence,
      saves,
      profile,
      broker,
      entityExists: () => false,
    });

    const r = await h.get('play.join')({ entityId: 'gone', pluginId: 'p-mc', address: ADDR });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.reason, 'no-such-entity');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await check('play.join \u63a7\u5236\u9762\uff1a\u6210\u529f\u5165\u573a\u8fd4\u56de accepted + bodyId\uff0cplay.leave \u80fd\u8ba9\u5b83\u51fa\u6765', async () => {
  const dir = await freshDir();
  try {
    const saves = new PlaySaveStore({ dataDir: dir });
    const presence = new UserPresence({ dataDir: dir });
    const profile = new UserProfile({ dataDir: dir });
    const { facade } = makeFakeFacade({ joinables: [makeJoinable()] });
    const broker = new PlayBroker({ facade, saves, presence, now: () => Date.now() });
    await seedJoinableSave(saves, 'e1');
    const h = makePlayControlHandlers({
      presence,
      saves,
      profile,
      broker,
      entityExists: () => true,
    });

    const joined = await h.get('play.join')({ entityId: 'e1', pluginId: 'p-mc', address: ADDR });
    assert.strictEqual(joined.ok, true, '\u5e94\u6210\u529f\uff0c\u5b9e\u9645\uff1a' + JSON.stringify(joined));
    assert.strictEqual(joined.accepted, true);
    assert.ok(typeof joined.bodyId === 'string', '\u5e94\u8fd4\u56de bodyId');

    const left = await h.get('play.leave')({ entityId: 'e1' });
    assert.strictEqual(left.ok, true, '\u5e94\u79bb\u5f00\u6210\u529f\uff0c\u5b9e\u9645\uff1a' + JSON.stringify(left));

    const after = await saves.read('e1', 'p-mc', 'test-game', 'p-0123456789abcdef');
    assert.strictEqual(after.save.current.state, 'idle');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await check('reconcileStaleOnStartup 将重启遗留的 in-world 存档重置为 idle 且绝不自动进服', async () => {
  const dir = await freshDir();
  try {
    const saves = new PlaySaveStore({ dataDir: dir });
    const presence = new UserPresence({ dataDir: dir });
    const { facade, calls } = makeFakeFacade({ joinables: [makeJoinable()], live: false });
    const broker = new PlayBroker({ facade, saves, presence, now: () => Date.now() });

    const { saveKey, pluginId, worldKey } = await seedSave(saves, 'e1', {
      policy: {
        followUser: 'prefer',
        allowSelfInitiatedJoin: true,
        rejoinOnRestart: true,
        joinCooldownMs: 0,
        maxFailStreak: 3,
      },
    });
    await broker.performJoin('e1', { offerId: 'x', pluginId, saveKey, worldKey, replaceCurrent: false });
    const bindsBefore = calls.bind;

    const rec = await broker.reconcileStaleOnStartup('e1');
    assert.strictEqual(rec.reset, 1, '应重置 1 份陈旧 in-world 存档');
    assert.strictEqual(calls.bind, bindsBefore, '启动核对绝不可自动 bindBody 进服');

    const after = await saves.read('e1', pluginId, 'test-game', saveKey);
    assert.strictEqual(after.save.current.state, 'idle', '重置后存档应为 idle');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await check('play.join(useKnownWorld=true) 自动解析位置入场：优先 presence，过期后回退历史已知世界，无世界报 no-known-world', async () => {
  const dir = await freshDir();
  try {
    const saves = new PlaySaveStore({ dataDir: dir });
    let nowMs = Date.parse('2026-12-14T00:00:00Z');
    const presence = new UserPresence({ dataDir: dir, now: () => nowMs });
    const profile = new UserProfile({ dataDir: dir });
    const { facade } = makeFakeFacade({ joinables: [makeJoinable()] });
    const broker = new PlayBroker({ facade, saves, presence, now: () => nowMs });
    const h = makePlayControlHandlers({
      presence,
      saves,
      profile,
      broker,
      entityExists: () => true,
    });

    // 1) 无 presence 且无历史世界 -> no-known-world
    const noWorld = await h.get('play.join')({ entityId: 'e-fresh', useKnownWorld: true });
    assert.strictEqual(noWorld.ok, false);
    assert.strictEqual(noWorld.reason, 'no-known-world');

    // 2) 上报 presence 后，一键进入成功并带上 label
    await seedJoinableSave(saves, 'e1');
    await presence.report({
      pluginId: 'p-mc',
      address: ADDR,
      addressDigest: 'wk-presence-test',
      label: '测试世界A',
      source: 'control-report',
      ttlMs: 1000,
    });
    const j1 = await h.get('play.join')({ entityId: 'e1', useKnownWorld: true });
    assert.strictEqual(j1.ok, true, `应通过 presence 进入成功: ${JSON.stringify(j1)}`);
    assert.strictEqual(j1.worldLabel, '测试世界A');

    // 3) 退出后让 presence 过期，仍能回退到存档里的已知世界且不受 60s 冷却阻拦
    await h.get('play.leave')({ entityId: 'e1' });
    nowMs += 5000;
    const j2 = await h.get('play.join')({ entityId: 'e1', useKnownWorld: true });
    assert.strictEqual(j2.ok, true, `presence 过期后应回退到实体历史已知世界并绕过冷却: ${JSON.stringify(j2)}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

console.log('');
if (failures > 0) {
  console.error(failures + ' / ' + checks + ' \u9879\u5931\u8d25');
  process.exit(1);
}
console.log(checks + ' \u9879\u901a\u8fc7');
