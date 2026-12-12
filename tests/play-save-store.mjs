/**
 * T2 \u6d4b\u8bd5\uff1a\u5b9e\u4f53\u79c1\u6709\u7684\u6e38\u73a9\u5b58\u6863\u5b58\u50a8\uff08`PlaySaveStore`\uff09\u3002
 *
 * \u5b83\u5b88\u56db\u4ef6\u4e8b\uff1a
 *
 *   1. **\u79c1\u6709\u6027**\u3002A \u5b9e\u4f53\u5199\u7684\u4e1c\u897f B \u8bfb\u4e0d\u5230\uff0c\u4e14 API \u4e0a\u6ca1\u6709
 *      \u300c\u5217\u51fa\u6240\u6709\u5b9e\u4f53\u300d\u7684\u65b9\u6cd5\u3002
 *   2. **\u5e76\u53d1**\u3002\u540c\u4e00\u5b9e\u4f53\u5e76\u53d1\u5199\u4e0d\u80fd\u4e92\u76f8\u8986\u76d6\uff0c`revision` \u5fc5\u987b\u5355\u8c03\u3002
 *   3. **\u574f\u6587\u4ef6 fail-closed**\u3002\u89e3\u6790\u5931\u8d25\u4e0d\u8986\u76d6\u3001\u4e0d\u731c\u6d4b\u3001\u4e0d\u964d\u7ea7\u6210\u7a7a\u5b58\u6863\u3002
 *   4. **\u8def\u5f84\u5b89\u5168**\u3002`../` \u4e4b\u7c7b\u4e0d\u80fd\u628a\u6587\u4ef6\u5199\u5230\u522b\u5904\u3002
 */

import assert from 'node:assert';
import { mkdtemp, readFile, writeFile, mkdir, rm, stat } from 'node:fs/promises';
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

const { PlaySaveStore, PlayStoreError } = await import(
  new URL('../dist/play/save-store.js', import.meta.url)
);
const { emptySave, parsePlaySave, MAX_SAVES_PER_ENTITY, SAVE_KEY_RE } = await import(
  new URL('../dist/play/save-schema.js', import.meta.url)
);

/** \u9020\u4e00\u4e2a\u4e34\u65f6 dataDir\u3002 */
async function freshDir() {
  return mkdtemp(join(tmpdir(), 'wisp-play-'));
}

/** \u56fa\u5b9a\u65f6\u95f4\u6e90\uff0c\u4fdd\u8bc1\u65ad\u8a00\u7a33\u5b9a\u3002 */
function fixedNow() {
  let t = Date.parse('2026-11-25T10:00:00.000Z');
  return () => {
    t += 1000;
    return new Date(t).toISOString();
  };
}

const KEY_A = 'p-0123456789abcdef';
const KEY_B = 'p-fedcba9876543210';

// ============ \u79c1\u6709\u6027 ============

await check('A \u5b9e\u4f53\u5199\u7684\u5b58\u6863 B \u5b9e\u4f53\u8bfb\u4e0d\u5230', async () => {
  const dir = await freshDir();
  try {
    const store = new PlaySaveStore({ dataDir: dir, now: fixedNow() });
    await store.update('entity-A', 'p1', 'g1', KEY_A, (s) => ({ ...s, policy: { ...s.policy, followUser: 'avoid' } }));

    const readByB = await store.read('entity-B', 'p1', 'g1', KEY_A);
    assert.strictEqual(readByB.exists, false, 'B \u4e0d\u5e94\u8bfb\u5230 A \u7684\u5b58\u6863');
    assert.deepStrictEqual(readByB.save.worlds, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await check('API \u4e0a\u6ca1\u6709\u300c\u5217\u51fa\u6240\u6709\u5b9e\u4f53\u5b58\u6863\u300d\u7684\u65b9\u6cd5', async () => {
  const dir = await freshDir();
  try {
    const store = new PlaySaveStore({ dataDir: dir, now: fixedNow() });
    // listSaves \u5fc5\u987b\u5e26 entityId\uff0c\u4e0d\u80fd\u65e0\u53c2\u6570\u5217\u5168\u90e8
    assert.strictEqual(typeof store.listSaves, 'function');
    assert.ok(store.listSaves.length >= 1, 'listSaves \u5e94\u81f3\u5c11\u9700\u8981\u4e00\u4e2a\u53c2\u6570\uff08entityId\uff09');
    // \u4e0d\u5e94\u5b58\u5728 listAll / listEntities \u8fd9\u79cd\u5168\u5c40\u5217\u4e3e
    for (const banned of ['listAll', 'listEntities', 'allSaves', 'globalSaves']) {
      assert.strictEqual(store[banned], undefined, `\u4e0d\u5e94\u5b58\u5728 ${banned}\u2014\u2014\u90a3\u4f1a\u6253\u7834\u79c1\u6709\u6027`);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ============ \u8def\u5f84\u5b89\u5168 ============

await check('entityId \u542b\u8def\u5f84\u5b57\u7b26\u65f6\u62a5 BAD_ARG', async () => {
  const dir = await freshDir();
  try {
    const store = new PlaySaveStore({ dataDir: dir, now: fixedNow() });
    for (const evil of ['../escape', 'a/b', 'a\\b', '']) {
      let threw = null;
      try {
        await store.read(evil, 'p1', 'g1', KEY_A);
      } catch (err) {
        threw = err;
      }
      assert.ok(threw instanceof PlayStoreError, `entityId=${JSON.stringify(evil)} \u5e94\u62a5\u9519`);
      assert.strictEqual(threw.code, 'PLAY_STORE_BAD_ARG');
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await check('saveKey \u4e0d\u7b26\u5408\u6b63\u5219\u65f6\u62a5 BAD_ARG\uff08\u800c\u4e0d\u662f\u5199\u5230\u522b\u5904\uff09', async () => {
  const dir = await freshDir();
  try {
    const store = new PlaySaveStore({ dataDir: dir, now: fixedNow() });
    for (const evil of ['../evil', 'p-XYZ', 'p-123', 'not-a-key']) {
      let threw = null;
      try {
        await store.read('e1', 'p1', 'g1', evil);
      } catch (err) {
        threw = err;
      }
      assert.ok(threw instanceof PlayStoreError, `saveKey=${JSON.stringify(evil)} \u5e94\u62a5\u9519`);
      assert.strictEqual(threw.code, 'PLAY_STORE_BAD_ARG');
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ============ \u57fa\u672c\u8bfb\u5199 ============

await check('\u6587\u4ef6\u4e0d\u5b58\u5728\u65f6\u8fd4\u56de\u7a7a\u5b58\u6863\u4e14 exists=false', async () => {
  const dir = await freshDir();
  try {
    const store = new PlaySaveStore({ dataDir: dir, now: fixedNow() });
    const r = await store.read('e1', 'p1', 'g1', KEY_A);
    assert.strictEqual(r.exists, false);
    assert.strictEqual(r.save.revision, 0);
    assert.strictEqual(r.save.current.state, 'idle');
    assert.deepStrictEqual(r.save.worlds, []);

    // \u4e0d\u5e94\u56e0\u4e3a\u8bfb\u4e86\u4e00\u6b21\u5c31\u843d\u76d8
    const fileExists = await store.exists('e1', KEY_A);
    assert.strictEqual(fileExists, false, '\u8bfb\u7a7a\u5b58\u6863\u4e0d\u5e94\u843d\u76d8');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await check('update \u540e revision \u9012\u589e\u4e14\u80fd\u8bfb\u56de', async () => {
  const dir = await freshDir();
  try {
    const store = new PlaySaveStore({ dataDir: dir, now: fixedNow() });
    const s1 = await store.update('e1', 'p1', 'g1', KEY_A, (s) => ({
      ...s,
      policy: { ...s.policy, followUser: 'avoid' },
    }));
    assert.strictEqual(s1.revision, 1);
    assert.strictEqual(s1.policy.followUser, 'avoid');

    const s2 = await store.update('e1', 'p1', 'g1', KEY_A, (s) => ({
      ...s,
      policy: { ...s.policy, followUser: 'neutral' },
    }));
    assert.strictEqual(s2.revision, 2);

    const back = await store.read('e1', 'p1', 'g1', KEY_A);
    assert.strictEqual(back.exists, true);
    assert.strictEqual(back.save.revision, 2);
    assert.strictEqual(back.save.policy.followUser, 'neutral');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await check('update \u4e0d\u5141\u8bb8 patch \u6539\u5173\u952e\u6807\u8bc6\uff08revision/entityId/saveKey/pluginId\uff09', async () => {
  const dir = await freshDir();
  try {
    const store = new PlaySaveStore({ dataDir: dir, now: fixedNow() });
    const s = await store.update('e1', 'p1', 'g1', KEY_A, (cur) => ({
      ...cur,
      // \u6076\u610f patch\uff1a\u628a revision \u5f80\u56de\u8c03\u3001\u628a entityId \u6539\u6210\u522b\u4eba
      revision: 999,
      entityId: 'entity-OTHER',
      saveKey: KEY_B,
      pluginId: 'other-plugin',
    }));

    assert.strictEqual(s.revision, 1, 'revision \u5e94\u7531\u5b58\u50a8\u5c42\u51b3\u5b9a\uff0c\u4e0d\u80fd\u88ab patch \u6539');
    assert.strictEqual(s.entityId, 'e1');
    assert.strictEqual(s.saveKey, KEY_A);
    assert.strictEqual(s.pluginId, 'p1');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ============ \u4e50\u89c2\u9501 ============

await check('expectRevision \u4e0d\u7b26\u65f6\u62a5 REVISION_CONFLICT \u4e14\u4e0d\u5199\u76d8', async () => {
  const dir = await freshDir();
  try {
    const store = new PlaySaveStore({ dataDir: dir, now: fixedNow() });
    await store.update('e1', 'p1', 'g1', KEY_A, (s) => s); // revision 1
    await store.update('e1', 'p1', 'g1', KEY_A, (s) => s); // revision 2

    let threw = null;
    try {
      await store.update('e1', 'p1', 'g1', KEY_A, (s) => ({ ...s, policy: { ...s.policy, followUser: 'avoid' } }), 99);
    } catch (err) {
      threw = err;
    }
    assert.ok(threw instanceof PlayStoreError);
    assert.strictEqual(threw.code, 'PLAY_STORE_REVISION_CONFLICT');

    const back = await store.read('e1', 'p1', 'g1', KEY_A);
    assert.strictEqual(back.save.revision, 2, '\u51b2\u7a81\u4e0d\u5e94\u5199\u76d8');
    assert.strictEqual(back.save.policy.followUser, 'prefer', '\u51b2\u7a81\u4e0d\u5e94\u6539\u5185\u5bb9');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ============ \u5e76\u53d1 ============

await check('\u5e76\u53d1 20 \u6b21\u5199\u540c\u4e00\u5b58\u6863\uff1arevision \u5355\u8c03\u4e14\u6700\u7ec8\u503c\u6b63\u786e', async () => {
  const dir = await freshDir();
  try {
    const store = new PlaySaveStore({ dataDir: dir, now: fixedNow() });
    const tasks = [];
    for (let i = 0; i < 20; i += 1) {
      tasks.push(store.update('e1', 'p1', 'g1', KEY_A, (s) => s));
    }
    await Promise.all(tasks);

    const back = await store.read('e1', 'p1', 'g1', KEY_A);
    assert.strictEqual(
      back.save.revision,
      20,
      `20 \u6b21\u5199\u5e94\u5f97\u5230 revision=20\uff0c\u5b9e\u9645 ${back.save.revision}\u2014\u2014\u8bf4\u660e\u6709\u4e22\u5199`,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await check('\u4e0d\u540c\u5b9e\u4f53\u7684\u5e76\u53d1\u5199\u4e92\u4e0d\u963b\u585e', async () => {
  const dir = await freshDir();
  try {
    const store = new PlaySaveStore({ dataDir: dir, now: fixedNow() });
    await Promise.all([
      store.update('eA', 'p1', 'g1', KEY_A, (s) => s),
      store.update('eB', 'p1', 'g1', KEY_A, (s) => s),
      store.update('eC', 'p1', 'g1', KEY_A, (s) => s),
    ]);
    for (const e of ['eA', 'eB', 'eC']) {
      const r = await store.read(e, 'p1', 'g1', KEY_A);
      assert.strictEqual(r.exists, true, `${e} \u5e94\u6709\u5b58\u6863`);
      assert.strictEqual(r.save.revision, 1);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ============ \u574f\u6587\u4ef6 ============

await check('\u574f JSON \u65f6\u62a5 CORRUPT \u4e14\u6587\u4ef6\u5b57\u8282\u4e0d\u53d8', async () => {
  const dir = await freshDir();
  try {
    const store = new PlaySaveStore({ dataDir: dir, now: fixedNow() });
    await store.update('e1', 'p1', 'g1', KEY_A, (s) => s);
    const path = join(dir, 'entities', 'e1', 'play', 'saves', KEY_A + '.json');

    const junk = '{ this is not json';
    await writeFile(path, junk, 'utf8');
    const before = await stat(path);

    let threw = null;
    try {
      await store.read('e1', 'p1', 'g1', KEY_A);
    } catch (err) {
      threw = err;
    }
    assert.ok(threw instanceof PlayStoreError);
    assert.strictEqual(threw.code, 'PLAY_STORE_CORRUPT');

    const after = await stat(path);
    assert.strictEqual(after.size, before.size, 'fail-closed\uff1a\u574f\u6587\u4ef6\u4e0d\u5e94\u88ab\u6539\u5199');
    const text = await readFile(path, 'utf8');
    assert.strictEqual(text, junk, '\u574f\u6587\u4ef6\u5e94\u539f\u6837\u4fdd\u7559');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await check('\u7ed3\u6784\u4e0d\u5408\u6cd5\uff08\u7f3a\u5b57\u6bb5\uff09\u65f6\u62a5 CORRUPT', async () => {
  const dir = await freshDir();
  try {
    const store = new PlaySaveStore({ dataDir: dir, now: fixedNow() });
    const savesDir = join(dir, 'entities', 'e1', 'play', 'saves');
    await mkdir(savesDir, { recursive: true });

    // \u7f3a entityId / pluginId / gameId \u7b49\u5fc5\u586b
    await writeFile(join(savesDir, KEY_A + '.json'), JSON.stringify({ schemaVersion: 1 }), 'utf8');

    let threw = null;
    try {
      await store.read('e1', 'p1', 'g1', KEY_A);
    } catch (err) {
      threw = err;
    }
    assert.ok(threw instanceof PlayStoreError);
    assert.strictEqual(threw.code, 'PLAY_STORE_CORRUPT');
    assert.ok(threw.detail.length > 0, '\u5e94\u7ed9\u51fa\u5177\u4f53\u8bca\u65ad');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await check('\u5b58\u6863\u91cc\u7684 entityId \u4e0e\u76ee\u5f55\u4e0d\u7b26\u65f6\u62a5 CORRUPT\uff08\u9632\u4e32\u95e8\uff09', async () => {
  const dir = await freshDir();
  try {
    const store = new PlaySaveStore({ dataDir: dir, now: fixedNow() });
    await store.update('e1', 'p1', 'g1', KEY_A, (s) => s);

    // \u628a A \u7684\u5b58\u6863\u62f7\u5230 B \u7684\u76ee\u5f55\u4e0b
    const src = join(dir, 'entities', 'e1', 'play', 'saves', KEY_A + '.json');
    const dstDir = join(dir, 'entities', 'e2', 'play', 'saves');
    await mkdir(dstDir, { recursive: true });
    await writeFile(join(dstDir, KEY_A + '.json'), await readFile(src, 'utf8'), 'utf8');

    let threw = null;
    try {
      await store.read('e2', 'p1', 'g1', KEY_A);
    } catch (err) {
      threw = err;
    }
    assert.ok(threw instanceof PlayStoreError, '\u5e94\u62d2\u7edd\u8bfb\u4e00\u4efd entityId \u4e0d\u5bf9\u7684\u5b58\u6863');
    assert.strictEqual(threw.code, 'PLAY_STORE_CORRUPT');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ============ \u4e16\u754c\u7c3f\u4e0e\u5f53\u524d\u6240\u5728 ============

await check('current \u6307\u5411\u4e0d\u5728\u4e16\u754c\u7c3f\u91cc\u7684 worldKey \u65f6\u62a5 CORRUPT', async () => {
  const dir = await freshDir();
  try {
    const store = new PlaySaveStore({ dataDir: dir, now: fixedNow() });
    const savesDir = join(dir, 'entities', 'e1', 'play', 'saves');
    await mkdir(savesDir, { recursive: true });

    const bad = {
      schemaVersion: 1,
      saveKey: KEY_A,
      pluginId: 'p1',
      gameId: 'g1',
      entityId: 'e1',
      revision: 1,
      createdAt: '2026-11-25T10:00:00.000Z',
      updatedAt: '2026-11-25T10:00:00.000Z',
      identity: { values: {}, secretRefs: {} },
      worlds: [],
      // current \u6307\u5411\u4e00\u4e2a\u4e0d\u5b58\u5728\u7684\u4e16\u754c\u2014\u2014\u8fd9\u5c31\u662f\u90a3\u79cd\u534a\u622a\u72b6\u6001
      current: { state: 'in-world', worldKey: 'wk-doesnotexist', bodyId: 'b1', since: '2026-11-25T10:00:00.000Z' },
      policy: { followUser: 'prefer', allowSelfInitiatedJoin: true, rejoinOnRestart: true, joinCooldownMs: 60000, maxFailStreak: 3 },
      history: [],
    };
    await writeFile(join(savesDir, KEY_A + '.json'), JSON.stringify(bad), 'utf8');

    let threw = null;
    try {
      await store.read('e1', 'p1', 'g1', KEY_A);
    } catch (err) {
      threw = err;
    }
    assert.ok(threw instanceof PlayStoreError);
    assert.strictEqual(threw.code, 'PLAY_STORE_CORRUPT');
    assert.ok(
      threw.detail.some((x) => x.path === '/current/worldKey'),
      '\u5e94\u6307\u51fa current/worldKey \u6709\u95ee\u9898\uff0c\u5b9e\u9645\uff1a' + JSON.stringify(threw.detail),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await check('worldKey \u91cd\u590d\u65f6\u62a5 CORRUPT', async () => {
  const dir = await freshDir();
  try {
    const store = new PlaySaveStore({ dataDir: dir, now: fixedNow() });
    const savesDir = join(dir, 'entities', 'e1', 'play', 'saves');
    await mkdir(savesDir, { recursive: true });

    const w = {
      worldKey: 'wk-dup',
      label: 'x',
      address: {},
      addressDigest: 'd',
      origin: 'self-discovered',
      firstSeenAt: '2026-11-25T10:00:00.000Z',
      lastJoinAttemptAt: null,
      lastJoinResult: null,
      lastJoinedAt: null,
      joinCount: 0,
      failStreak: 0,
    };
    const bad = {
      schemaVersion: 1,
      saveKey: KEY_A,
      pluginId: 'p1',
      gameId: 'g1',
      entityId: 'e1',
      revision: 1,
      createdAt: '2026-11-25T10:00:00.000Z',
      updatedAt: '2026-11-25T10:00:00.000Z',
      identity: { values: {}, secretRefs: {} },
      worlds: [w, w],
      current: { state: 'idle' },
      policy: { followUser: 'prefer', allowSelfInitiatedJoin: true, rejoinOnRestart: true, joinCooldownMs: 60000, maxFailStreak: 3 },
      history: [],
    };
    await writeFile(join(savesDir, KEY_A + '.json'), JSON.stringify(bad), 'utf8');

    let threw = null;
    try {
      await store.read('e1', 'p1', 'g1', KEY_A);
    } catch (err) {
      threw = err;
    }
    assert.ok(threw instanceof PlayStoreError);
    assert.strictEqual(threw.code, 'PLAY_STORE_CORRUPT');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await check('secretRefs \u975e\u7a7a\u65f6\u88ab\u62d2\uff08\u672c\u8f6e\u4e0d\u652f\u6301\u51ed\u636e\uff09', async () => {
  const dir = await freshDir();
  try {
    const store = new PlaySaveStore({ dataDir: dir, now: fixedNow() });
    const savesDir = join(dir, 'entities', 'e1', 'play', 'saves');
    await mkdir(savesDir, { recursive: true });

    const bad = {
      schemaVersion: 1,
      saveKey: KEY_A,
      pluginId: 'p1',
      gameId: 'g1',
      entityId: 'e1',
      revision: 1,
      createdAt: '2026-11-25T10:00:00.000Z',
      updatedAt: '2026-11-25T10:00:00.000Z',
      identity: { values: { username: 'u' }, secretRefs: { token: 'ref-1' } },
      worlds: [],
      current: { state: 'idle' },
      policy: { followUser: 'prefer', allowSelfInitiatedJoin: true, rejoinOnRestart: true, joinCooldownMs: 60000, maxFailStreak: 3 },
      history: [],
    };
    await writeFile(join(savesDir, KEY_A + '.json'), JSON.stringify(bad), 'utf8');

    let threw = null;
    try {
      await store.read('e1', 'p1', 'g1', KEY_A);
    } catch (err) {
      threw = err;
    }
    assert.ok(threw instanceof PlayStoreError);
    assert.strictEqual(threw.code, 'PLAY_STORE_CORRUPT');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ============ \u5f53\u524d\u6240\u5728\u552f\u4e00\u6027 ============

await check('\u4e24\u4efd\u5b58\u6863\u540c\u65f6 in-world \u65f6 assertNoOtherInWorld \u62a5\u9519', async () => {
  const dir = await freshDir();
  try {
    const store = new PlaySaveStore({ dataDir: dir, now: fixedNow() });

    const withWorld = (saveKey, worldKey) =>
      store.update('e1', 'p1', 'g1', saveKey, (s) => ({
        ...s,
        worlds: [
          {
            worldKey,
            label: 'x',
            address: {},
            addressDigest: 'd-' + worldKey,
            origin: 'self-discovered',
            firstSeenAt: '2026-11-25T10:00:00.000Z',
            lastJoinAttemptAt: null,
            lastJoinResult: null,
            lastJoinedAt: null,
            joinCount: 0,
            failStreak: 0,
          },
        ],
        current: { state: 'in-world', worldKey, bodyId: 'b1', since: '2026-11-25T10:00:00.000Z' },
      }));

    await withWorld(KEY_A, 'wk-a');
    await withWorld(KEY_B, 'wk-b');

    let threw = null;
    try {
      await store.assertNoOtherInWorld('e1', KEY_A);
    } catch (err) {
      threw = err;
    }
    assert.ok(threw instanceof PlayStoreError);
    assert.strictEqual(threw.code, 'PLAY_SAVE_DUPLICATE_CURRENT');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await check('\u53ea\u6709\u4e00\u4efd in-world \u65f6\u4e0d\u62a5\u9519', async () => {
  const dir = await freshDir();
  try {
    const store = new PlaySaveStore({ dataDir: dir, now: fixedNow() });
    await store.update('e1', 'p1', 'g1', KEY_A, (s) => ({
      ...s,
      worlds: [
        {
          worldKey: 'wk-a',
          label: 'x',
          address: {},
          addressDigest: 'd',
          origin: 'self-discovered',
          firstSeenAt: '2026-11-25T10:00:00.000Z',
          lastJoinAttemptAt: null,
          lastJoinResult: null,
          lastJoinedAt: null,
          joinCount: 0,
          failStreak: 0,
        },
      ],
      current: { state: 'in-world', worldKey: 'wk-a', bodyId: 'b1', since: '2026-11-25T10:00:00.000Z' },
    }));

    await store.assertNoOtherInWorld('e1', KEY_A); // \u4e0d\u5e94\u629b
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ============ ensure / forget / listSaves ============

await check('ensure \u5e42\u7b49\uff1a\u5df2\u5b58\u5728\u65f6\u4e0d\u91cd\u5efa', async () => {
  const dir = await freshDir();
  try {
    const store = new PlaySaveStore({ dataDir: dir, now: fixedNow() });
    const a = await store.ensure('e1', 'p1', 'g1', KEY_A);
    const b = await store.ensure('e1', 'p1', 'g1', KEY_A);
    assert.strictEqual(a.revision, b.revision, '\u91cd\u590d ensure \u4e0d\u5e94\u6539 revision');
    assert.strictEqual(b.revision, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await check('forget \u5e42\u7b49\uff1a\u4e0d\u5b58\u5728\u65f6\u8fd4\u56de null', async () => {
  const dir = await freshDir();
  try {
    const store = new PlaySaveStore({ dataDir: dir, now: fixedNow() });
    const r = await store.forget('e1', KEY_A);
    assert.strictEqual(r, null);

    await store.ensure('e1', 'p1', 'g1', KEY_A);
    const del = await store.forget('e1', KEY_A);
    assert.ok(del !== null, '\u5220\u5b58\u5728\u7684\u5e94\u8fd4\u56de\u6458\u8981');
    assert.strictEqual(del.saveKey, KEY_A);
    assert.strictEqual(await store.exists('e1', KEY_A), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await check('forget \u8fd4\u56de\u7684\u6458\u8981\u4e0d\u542b\u8eab\u4efd\u503c', async () => {
  const dir = await freshDir();
  try {
    const store = new PlaySaveStore({ dataDir: dir, now: fixedNow() });
    await store.update('e1', 'p1', 'g1', KEY_A, (s) => ({
      ...s,
      identity: { values: { username: 'super-secret-name' }, secretRefs: {} },
    }));
    const del = await store.forget('e1', KEY_A);
    const asText = JSON.stringify(del);
    assert.ok(
      !asText.includes('super-secret-name'),
      '\u6458\u8981\u4e0d\u5e94\u6cc4\u9732\u8eab\u4efd\u503c\uff0c\u5b9e\u9645\uff1a' + asText,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await check('listSaves \u53ea\u5217\u5f53\u524d\u5b9e\u4f53\u7684\uff0c\u4e14\u6458\u8981\u4e0d\u542b\u8eab\u4efd', async () => {
  const dir = await freshDir();
  try {
    const store = new PlaySaveStore({ dataDir: dir, now: fixedNow() });
    await store.update('e1', 'p1', 'g1', KEY_A, (s) => ({
      ...s,
      identity: { values: { username: 'secret-A' }, secretRefs: {} },
    }));
    await store.update('e2', 'p1', 'g1', KEY_A, (s) => s);

    const list = await store.listSaves('e1');
    assert.strictEqual(list.length, 1);
    const asText = JSON.stringify(list);
    assert.ok(!asText.includes('secret-A'), '\u5217\u8868\u4e0d\u5e94\u542b\u8eab\u4efd\u503c');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await check('\u5b58\u6863\u6570\u8d85\u8fc7\u4e0a\u9650\u65f6\u62a5 PLAY_SAVE_LIMIT', async () => {
  const dir = await freshDir();
  try {
    const store = new PlaySaveStore({ dataDir: dir, now: fixedNow() });
    // \u5148\u9020 MAX_SAVES_PER_ENTITY \u4efd
    for (let i = 0; i < MAX_SAVES_PER_ENTITY; i += 1) {
      const key = 'p-' + i.toString(16).padStart(16, '0');
      await store.ensure('e1', 'p1', 'g1', key);
    }
    let threw = null;
    try {
      await store.ensure('e1', 'p1', 'g1', KEY_A);
    } catch (err) {
      threw = err;
    }
    assert.ok(threw instanceof PlayStoreError);
    assert.strictEqual(threw.code, 'PLAY_SAVE_LIMIT');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ============ \u7248\u672c\u8fc1\u79fb ============

await check('schemaVersion \u9ad8\u4e8e\u5f53\u524d\u65f6 fail-closed', async () => {
  const dir = await freshDir();
  try {
    const store = new PlaySaveStore({ dataDir: dir, now: fixedNow() });
    const savesDir = join(dir, 'entities', 'e1', 'play', 'saves');
    await mkdir(savesDir, { recursive: true });

    const future = {
      schemaVersion: 99,
      saveKey: KEY_A,
      pluginId: 'p1',
      gameId: 'g1',
      entityId: 'e1',
      revision: 1,
      createdAt: '2026-11-25T10:00:00.000Z',
      updatedAt: '2026-11-25T10:00:00.000Z',
      identity: { values: {}, secretRefs: {} },
      worlds: [],
      current: { state: 'idle' },
      policy: { followUser: 'prefer', allowSelfInitiatedJoin: true, rejoinOnRestart: true, joinCooldownMs: 60000, maxFailStreak: 3 },
      history: [],
    };
    await writeFile(join(savesDir, KEY_A + '.json'), JSON.stringify(future), 'utf8');

    let threw = null;
    try {
      await store.read('e1', 'p1', 'g1', KEY_A);
    } catch (err) {
      threw = err;
    }
    assert.ok(threw instanceof PlayStoreError, '\u672a\u6765\u7248\u672c\u5e94 fail-closed');
    assert.strictEqual(threw.code, 'PLAY_STORE_CORRUPT');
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
