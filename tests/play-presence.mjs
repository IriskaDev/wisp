/**
 * T3 \u6d4b\u8bd5\uff1a\u7528\u6237\u4f4d\u7f6e\uff08`UserPresence`\uff09\u4e0e `play.*` \u7ba1\u7406\u9762\u3002
 *
 * \u5b88\u4e09\u4ef6\u4e8b\uff1a
 *
 *   1. **presence \u53ea\u5b58\u5730\u5740**\u3002\u5b9e\u4f53\u7684\u8eab\u4efd/\u51ed\u636e\u7edd\u4e0d\u8fdb\u8fd9\u4e2a\u6587\u4ef6\u3002
 *   2. **\u8fc7\u671f\u5373\u672a\u77e5**\u3002\u8fc7\u671f\u540e\u4e0d\u80fd\u518d\u6807\u300c\u7528\u6237\u5728\u8fd9\u91cc\u300d\uff0c
 *      \u5426\u5219\u5b9e\u4f53\u4f1a\u8dd1\u53bb\u4e00\u4e2a\u7a7a\u670d\u3002
 *   3. **\u63a7\u5236\u9762\u4e0d\u56de\u663e\u8eab\u4efd\u503c**\u3002`play.inspect` \u53ef\u4ee5\u8bf4\u300c\u6709\u8eab\u4efd\u300d\uff0c
 *      \u4f46\u4e0d\u80fd\u628a\u8eab\u4efd\u5185\u5bb9\u5410\u7ed9\u770b\u65e5\u5fd7\u7684\u4eba\u3002
 */

import assert from 'node:assert';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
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

const { UserPresence, PresenceError, DEFAULT_PRESENCE_TTL_MS } = await import(
  new URL('../dist/play/presence.js', import.meta.url)
);
const { PlaySaveStore } = await import(new URL('../dist/play/save-store.js', import.meta.url));
const { makePlayControlHandlers, PLAY_CONTROL_METHODS, isPlayControlMethod, PlayControlError } =
  await import(new URL('../dist/play/control.js', import.meta.url));

async function freshDir() {
  return mkdtemp(join(tmpdir(), 'wisp-presence-'));
}

/** \u53ef\u63a7\u65f6\u949f\u3002 */
function makeClock(startMs = Date.parse('2026-11-25T10:00:00.000Z')) {
  let t = startMs;
  return {
    now: () => t,
    advance: (ms) => {
      t += ms;
    },
  };
}

const ADDRESS = { host: '127.0.0.1', port: 25565, version: '1.21.6', offlineMode: true };

// ============ presence \u57fa\u672c ============

await check('\u4ece\u672a\u4e0a\u62a5\u65f6 snapshot \u7684 current \u4e3a null', async () => {
  const dir = await freshDir();
  try {
    const clock = makeClock();
    const p = new UserPresence({ dataDir: dir, now: clock.now });
    const snap = await p.snapshot();
    assert.strictEqual(snap.current, null);
    assert.strictEqual(snap.stored, null);
    assert.strictEqual(snap.presenceRevision, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await check('\u4e0a\u62a5\u540e\u80fd\u8bfb\u56de\uff0c\u4e14 revision \u9012\u589e', async () => {
  const dir = await freshDir();
  try {
    const clock = makeClock();
    const p = new UserPresence({ dataDir: dir, now: clock.now });

    await p.report({
      pluginId: 'wisp-plugin-minecraft',
      address: ADDRESS,
      addressDigest: 'sha256:aaa',
      label: '\u8001\u5e08\u7684\u751f\u5b58\u670d',
      source: 'control-report',
    });
    const s1 = await p.snapshot();
    assert.ok(s1.current !== null, '\u5e94\u6709\u5f53\u524d\u4f4d\u7f6e');
    assert.strictEqual(s1.current.pluginId, 'wisp-plugin-minecraft');
    assert.strictEqual(s1.presenceRevision, 1);

    await p.report({
      pluginId: 'wisp-plugin-minecraft',
      address: ADDRESS,
      addressDigest: 'sha256:bbb',
      label: '\u8001\u5e08\u7684\u751f\u5b58\u670d v2',
      source: 'control-report',
    });
    const s2 = await p.snapshot();
    assert.strictEqual(s2.presenceRevision, 2, 'revision \u5e94\u5355\u8c03\u9012\u589e');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await check('presence \u6587\u4ef6\u4e0d\u542b\u4efb\u4f55\u8eab\u4efd\u952e', async () => {
  const dir = await freshDir();
  try {
    const clock = makeClock();
    const p = new UserPresence({ dataDir: dir, now: clock.now });
    await p.report({
      pluginId: 'wisp-plugin-minecraft',
      address: ADDRESS,
      addressDigest: 'sha256:aaa',
      label: 'x',
      source: 'control-report',
    });

    const text = await readFile(join(dir, 'kernel', 'user-presence.json'), 'utf8');
    for (const banned of ['identity', 'username', 'secretRefs', 'password', 'token']) {
      assert.ok(
        !text.toLowerCase().includes(banned.toLowerCase()),
        `presence \u6587\u4ef6\u4e0d\u5e94\u542b "${banned}"\uff0c\u5b9e\u9645\u5185\u5bb9\uff1a${text}`,
      );
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ============ \u8fc7\u671f ============

await check('TTL \u8fc7\u671f\u540e current \u4e3a null\uff0c\u4f46 stored \u4fdd\u7559', async () => {
  const dir = await freshDir();
  try {
    const clock = makeClock();
    const p = new UserPresence({ dataDir: dir, now: clock.now });
    await p.report({
      pluginId: 'wisp-plugin-minecraft',
      address: ADDRESS,
      addressDigest: 'sha256:aaa',
      label: 'x',
      source: 'control-report',
      ttlMs: 60_000,
    });

    // \u8fc7\u671f\u524d
    let snap = await p.snapshot();
    assert.ok(snap.current !== null);

    // \u8df3\u5230\u8fc7\u671f\u540e
    clock.advance(61_000);
    snap = await p.snapshot();
    assert.strictEqual(snap.current, null, '\u8fc7\u671f\u540e\u4e0d\u80fd\u518d\u5f53\u4f5c\u5f53\u524d\u4f4d\u7f6e');
    assert.ok(snap.stored !== null, '\u4ed3\u5e93\u91cc\u7684\u539f\u59cb\u503c\u5e94\u4fdd\u7559\uff08\u4f9b\u8bca\u65ad\uff09');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await check('\u9ed8\u8ba4 TTL \u4e0d\u5f97\u8fc7\u77ed', async () => {
  // \u592a\u77ed\u4f1a\u8ba9\u5b9e\u4f53\u53cd\u590d\u8bef\u5224\u300c\u7528\u6237\u4e0d\u5728\u4e86\u300d\u800c\u53cd\u590d\u8fdb\u51fa
  assert.ok(DEFAULT_PRESENCE_TTL_MS >= 60 * 60 * 1000, '\u9ed8\u8ba4 TTL \u5e94\u81f3\u5c11 1 \u5c0f\u65f6');
});

await check('ttlMs \u975e\u6b63\u6570\u65f6\u62a5\u9519', async () => {
  const dir = await freshDir();
  try {
    const clock = makeClock();
    const p = new UserPresence({ dataDir: dir, now: clock.now });
    for (const ttl of [0, -1, Number.NaN]) {
      let threw = null;
      try {
        await p.report({
          pluginId: 'p1',
          address: ADDRESS,
          addressDigest: 'd',
          label: 'x',
          source: 'control-report',
          ttlMs: ttl,
        });
      } catch (err) {
        threw = err;
      }
      assert.ok(threw instanceof PresenceError, `ttlMs=${String(ttl)} \u5e94\u62a5\u9519`);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ============ \u4e24\u9053\u95e8\u69db ============

await check('\u672a\u58f0\u660e join \u7684\u63d2\u4ef6\u4e0d\u80fd\u4e0a\u62a5\uff08\u5b83\u7684\u4e16\u754c\u5bf9\u5b9e\u4f53\u4e0d\u53ef\u8fbe\uff09', async () => {
  const dir = await freshDir();
  try {
    const clock = makeClock();
    const p = new UserPresence({
      dataDir: dir,
      now: clock.now,
      isJoinable: () => false,
    });
    let threw = null;
    try {
      await p.report({
        pluginId: 'p1',
        address: ADDRESS,
        addressDigest: 'd',
        label: 'x',
        source: 'control-report',
      });
    } catch (err) {
      threw = err;
    }
    assert.ok(threw instanceof PresenceError);
    assert.strictEqual(threw.code, 'PRESENCE_PLUGIN_NOT_JOINABLE');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await check('\u5730\u5740\u4e0d\u8fc7 addressSchema \u65f6\u62d2\u7edd\u4e0a\u62a5', async () => {
  const dir = await freshDir();
  try {
    const clock = makeClock();
    const p = new UserPresence({
      dataDir: dir,
      now: clock.now,
      isJoinable: () => true,
      validateAddress: () => ({ ok: false, detail: '\u7f3a host' }),
    });
    let threw = null;
    try {
      await p.report({
        pluginId: 'p1',
        address: {},
        addressDigest: 'd',
        label: 'x',
        source: 'control-report',
      });
    } catch (err) {
      threw = err;
    }
    assert.ok(threw instanceof PresenceError);
    assert.strictEqual(threw.code, 'PRESENCE_ADDRESS_INVALID');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ============ \u574f\u6587\u4ef6 ============

await check('presence \u6587\u4ef6\u574f\u6389\u65f6\u62a5 CORRUPT', async () => {
  const dir = await freshDir();
  try {
    const clock = makeClock();
    await mkdir(join(dir, 'kernel'), { recursive: true });
    await writeFile(join(dir, 'kernel', 'user-presence.json'), '{ not json', 'utf8');

    const p = new UserPresence({ dataDir: dir, now: clock.now });
    let threw = null;
    try {
      await p.snapshot();
    } catch (err) {
      threw = err;
    }
    assert.ok(threw instanceof PresenceError);
    assert.strictEqual(threw.code, 'PRESENCE_CORRUPT');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ============ \u63a7\u5236\u9762 ============

await check('PLAY_CONTROL_METHODS \u4e0e isPlayControlMethod \u5bf9\u5f97\u4e0a', () => {
  assert.ok(PLAY_CONTROL_METHODS.includes('play.presence.report'));
  assert.ok(PLAY_CONTROL_METHODS.includes('play.saves.list'));
  assert.strictEqual(isPlayControlMethod('play.presence.report'), true);
  assert.strictEqual(isPlayControlMethod('plugin.list'), false);
});

/** \u9020\u4e00\u5957\u63a7\u5236\u9762\u4f9d\u8d56\u3002 */
async function makeDeps(dir) {
  const clock = makeClock();
  const presence = new UserPresence({ dataDir: dir, now: clock.now, isJoinable: () => true });
  const saves = new PlaySaveStore({ dataDir: dir, now: () => new Date(clock.now()).toISOString() });
  return {
    presence,
    saves,
    clock,
    deps: {
      presence,
      saves,
      entityExists: (id) => id === 'e1' || id === 'e2',
      gameIdOf: () => 'minecraft',
      saveKeyOf: () => 'p-0123456789abcdef',
    },
  };
}

await check('play.presence.report \u5199\u5165\u5e76\u8fd4\u56de\u8131\u654f\u4fe1\u606f\uff08\u4e0d\u56de\u663e\u5730\u5740\uff09', async () => {
  const dir = await freshDir();
  try {
    const { deps } = await makeDeps(dir);
    const h = makePlayControlHandlers(deps);

    const res = await h.get('play.presence.report')({
      pluginId: 'wisp-plugin-minecraft',
      addressDigest: 'sha256:abc',
      label: '\u8001\u5e08\u7684\u670d',
      address: ADDRESS,
    });
    assert.strictEqual(res.ok, true);
    assert.ok(!JSON.stringify(res).includes('25565'), '\u56de\u5305\u4e0d\u5e94\u56de\u663e\u5730\u5740\u5b9e\u503c');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await check('play.presence.get \u533a\u5206\u300c\u4ece\u672a\u4e0a\u62a5\u300d\u4e0e\u300c\u8fc7\u671f\u300d', async () => {
  const dir = await freshDir();
  try {
    const { deps, clock } = await makeDeps(dir);
    const h = makePlayControlHandlers(deps);

    // \u4ece\u672a\u4e0a\u62a5
    let got = await h.get('play.presence.get')({});
    assert.strictEqual(got.current, null);
    assert.strictEqual(got.expired, false, '\u4ece\u672a\u4e0a\u62a5\u4e0d\u7b49\u4e8e\u8fc7\u671f');

    // \u4e0a\u62a5\u540e\u8fc7\u671f
    await h.get('play.presence.report')({
      pluginId: 'p1',
      addressDigest: 'd',
      label: 'x',
      address: ADDRESS,
      ttlMs: 1000,
    });
    clock.advance(2000);
    got = await h.get('play.presence.get')({});
    assert.strictEqual(got.current, null);
    assert.strictEqual(got.expired, true, '\u8fc7\u671f\u5e94\u6807\u8bb0\u4e3a true');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await check('play.inspect \u4e0d\u56de\u663e\u8eab\u4efd\u503c\uff08\u53ea\u7ed9\u952e\u540d\uff09', async () => {
  const dir = await freshDir();
  try {
    const { deps, saves } = await makeDeps(dir);
    const KEY = 'p-0123456789abcdef';
    await saves.update('e1', 'p1', 'minecraft', KEY, (s) => ({
      ...s,
      identity: { values: { username: 'super-secret-name' }, secretRefs: {} },
    }));

    const h = makePlayControlHandlers(deps);
    const res = await h.get('play.inspect')({ entityId: 'e1', saveKey: KEY });

    assert.strictEqual(res.found, true);
    assert.strictEqual(res.identityInfo.present, true);
    assert.ok(res.identityInfo.keys.includes('username'), '\u53ef\u4ee5\u544a\u8bc9\u952e\u540d');
    assert.ok(
      !JSON.stringify(res).includes('super-secret-name'),
      '\u7edd\u4e0d\u80fd\u56de\u663e\u8eab\u4efd\u503c\uff0c\u5b9e\u9645\uff1a' + JSON.stringify(res),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await check('play.saves.list \u5bf9\u4e0d\u5b58\u5728\u7684\u5b9e\u4f53\u62a5 ENTITY_NOT_FOUND', async () => {
  const dir = await freshDir();
  try {
    const { deps } = await makeDeps(dir);
    const h = makePlayControlHandlers(deps);
    let threw = null;
    try {
      await h.get('play.saves.list')({ entityId: 'nobody' });
    } catch (err) {
      threw = err;
    }
    assert.ok(threw instanceof PlayControlError);
    assert.strictEqual(threw.code, 'ENTITY_NOT_FOUND');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await check('play.forget \u5e42\u7b49\uff1a\u4e0d\u5b58\u5728\u65f6\u4ecd\u8fd4\u56de ok', async () => {
  const dir = await freshDir();
  try {
    const { deps } = await makeDeps(dir);
    const h = makePlayControlHandlers(deps);
    const res = await h.get('play.forget')({ entityId: 'e1', saveKey: 'p-0123456789abcdef' });
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.removed, null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await check('play.inspect \u62d2\u7edd\u975e\u6cd5 saveKey', async () => {
  const dir = await freshDir();
  try {
    const { deps } = await makeDeps(dir);
    const h = makePlayControlHandlers(deps);
    for (const evil of ['../x', 'p-short', 'not-a-key']) {
      let threw = null;
      try {
        await h.get('play.inspect')({ entityId: 'e1', saveKey: evil });
      } catch (err) {
        threw = err;
      }
      assert.ok(threw instanceof PlayControlError, `saveKey=${evil} \u5e94\u62a5\u9519`);
    }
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
