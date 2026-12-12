/**
 * T10 \u6d4b\u8bd5\uff1a\u7528\u6237\u6863\u6848\u4e0e\u6e38\u620f\u5185\u76ee\u51fb\uff08S2\uff09\u3002
 *
 * \u5b88\u56db\u4ef6\u4e8b\uff1a
 *
 *   1. **\u6863\u6848\u53ea\u5b58\u8d26\u53f7\u540d**\uff0c\u4e0d\u5b58\u4efb\u4f55\u5bc6\u7801 / \u4ee4\u724c\u3002
 *   2. **\u540c\u4e00\u6e38\u620f\u53ea\u4fdd\u7559\u4e00\u4e2a\u8d26\u53f7**\u2014\u2014\u591a\u4e2a\u7684\u8bdd\u300c\u54ea\u4e2a\u624d\u662f\u7528\u6237\u300d\u6ca1\u6cd5\u5224\u5b9a\u3002
 *   3. **\u76ee\u51fb\u53ea\u770b\u8bf4\u8bdd\u8005\u540d\u5b57**\uff0c\u4e0d\u4ece\u804a\u5929\u5185\u5bb9\u731c\u3002
 *   4. **\u5b81\u53ef\u9519\u8fc7\uff0c\u4e0d\u80fd\u8ba4\u9519**\u3002\u628a\u522b\u4eba\u5f53\u6210\u7528\u6237\u6bd4\u6ca1\u8ba4\u51fa\u6765\u66f4\u7cdf\u3002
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

const { UserProfile, UserProfileError } = await import(
  new URL('../dist/play/user-profile.js', import.meta.url)
);
const { makePlayControlHandlers } = await import(
  new URL('../dist/play/control.js', import.meta.url)
);
const { judgeSighting } = await import(new URL('../dist/play/sighting.js', import.meta.url));

async function freshDir() {
  return mkdtemp(join(tmpdir(), 'wisp-profile-'));
}

const PID = 'wisp-plugin-minecraft';

// ============ \u6863\u6848\u57fa\u672c ============

await check('\u4ece\u672a\u767b\u8bb0\u65f6 list \u4e3a\u7a7a\u4e14 accountFor \u4e3a null', async () => {
  const dir = await freshDir();
  try {
    const p = new UserProfile({ dataDir: dir });
    assert.deepStrictEqual(await p.list(), []);
    assert.strictEqual(await p.accountFor(PID), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await check('\u767b\u8bb0\u540e\u80fd\u8bfb\u56de', async () => {
  const dir = await freshDir();
  try {
    const p = new UserProfile({ dataDir: dir });
    await p.set({ pluginId: PID, account: 'Teacher', note: '\u8001\u5e08\u7684 MC \u8d26\u53f7' });

    assert.strictEqual(await p.accountFor(PID), 'Teacher');
    const list = await p.list();
    assert.strictEqual(list.length, 1);
    assert.strictEqual(list[0].account, 'Teacher');
    assert.strictEqual(list[0].note, '\u8001\u5e08\u7684 MC \u8d26\u53f7');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await check('\u6863\u6848\u6587\u4ef6\u4e0d\u542b\u5bc6\u7801 / \u4ee4\u724c\u5b57\u6837', async () => {
  const dir = await freshDir();
  try {
    const p = new UserProfile({ dataDir: dir });
    await p.set({ pluginId: PID, account: 'Teacher' });

    const text = await readFile(join(dir, 'kernel', 'user-profile.json'), 'utf8');
    for (const banned of ['password', 'token', 'secret', 'apiKey']) {
      assert.ok(
        !text.toLowerCase().includes(banned.toLowerCase()),
        `\u6863\u6848\u4e0d\u5e94\u542b "${banned}"\uff0c\u5b9e\u9645\uff1a${text}`,
      );
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ============ \u540c\u4e00\u6e38\u620f\u53ea\u4fdd\u7559\u4e00\u4e2a ============

await check('\u540c\u4e00\u63d2\u4ef6\u518d\u6b21 set \u4f1a\u8986\u76d6\uff08\u4e0d\u4f1a\u53d8\u4e24\u4e2a\uff09', async () => {
  const dir = await freshDir();
  try {
    const p = new UserProfile({ dataDir: dir });
    await p.set({ pluginId: PID, account: 'Old' });
    await p.set({ pluginId: PID, account: 'New' });

    const list = await p.list();
    assert.strictEqual(list.length, 1, '\u540c\u4e00\u6e38\u620f\u53ea\u5e94\u6709\u4e00\u4e2a\u8d26\u53f7');
    assert.strictEqual(await p.accountFor(PID), 'New');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await check('\u4e0d\u540c\u6e38\u620f\u5404\u81ea\u4fdd\u7559', async () => {
  const dir = await freshDir();
  try {
    const p = new UserProfile({ dataDir: dir });
    await p.set({ pluginId: PID, account: 'Teacher' });
    await p.set({ pluginId: 'wisp-plugin-other', account: 'Teach' });

    const list = await p.list();
    assert.strictEqual(list.length, 2);
    assert.strictEqual(await p.accountFor(PID), 'Teacher');
    assert.strictEqual(await p.accountFor('wisp-plugin-other'), 'Teach');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await check('\u7a7a\u5b57\u7b26\u4e32\u88ab\u62d2', async () => {
  const dir = await freshDir();
  try {
    const p = new UserProfile({ dataDir: dir });
    for (const bad of [
      { pluginId: '', account: 'x' },
      { pluginId: PID, account: '' },
      { pluginId: '  ', account: 'x' },
      { pluginId: PID, account: '   ' },
    ]) {
      let threw = null;
      try {
        await p.set(bad);
      } catch (err) {
        threw = err;
      }
      assert.ok(threw instanceof UserProfileError, JSON.stringify(bad) + ' \u5e94\u62a5\u9519');
      assert.strictEqual(threw.code, 'PROFILE_BAD_ARG');
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await check('remove \u5e42\u7b49', async () => {
  const dir = await freshDir();
  try {
    const p = new UserProfile({ dataDir: dir });
    assert.strictEqual(await p.remove(PID), false, '\u4e0d\u5b58\u5728\u65f6\u5e94\u8fd4 false');

    await p.set({ pluginId: PID, account: 'T' });
    assert.strictEqual(await p.remove(PID), true);
    assert.strictEqual(await p.accountFor(PID), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await check('\u574f\u6863\u6848\u6587\u4ef6\u62a5 CORRUPT', async () => {
  const dir = await freshDir();
  try {
    await mkdir(join(dir, 'kernel'), { recursive: true });
    await writeFile(join(dir, 'kernel', 'user-profile.json'), '{ bad json', 'utf8');
    const p = new UserProfile({ dataDir: dir });
    let threw = null;
    try {
      await p.list();
    } catch (err) {
      threw = err;
    }
    assert.ok(threw instanceof UserProfileError);
    assert.strictEqual(threw.code, 'PROFILE_CORRUPT');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ============ \u76ee\u51fb\u5224\u5b9a ============

await check('\u540d\u5b57\u547d\u4e2d\u65f6\u5224\u4e3a\u76ee\u51fb\u6210\u529f', async () => {
  const dir = await freshDir();
  try {
    const profile = new UserProfile({ dataDir: dir });
    await profile.set({ pluginId: PID, account: 'Teacher' });

    const v = await judgeSighting({ pluginId: PID, profile, speakerName: 'Teacher' });
    assert.strictEqual(v.hit, true, '\u5e94\u547d\u4e2d\uff0c\u5b9e\u9645\uff1a' + JSON.stringify(v));
    assert.strictEqual(v.account, 'Teacher');
    assert.strictEqual(v.speakerName, 'Teacher');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await check('\u6ca1\u6709\u8bf4\u8bdd\u8005\u65f6\u4e0d\u547d\u4e2d\uff08no-speaker\uff09', async () => {
  const dir = await freshDir();
  try {
    const profile = new UserProfile({ dataDir: dir });
    await profile.set({ pluginId: PID, account: 'Teacher' });

    for (const name of [null, '', '   ']) {
      const v = await judgeSighting({ pluginId: PID, profile, speakerName: name });
      assert.strictEqual(v.hit, false);
      assert.strictEqual(v.reason, 'no-speaker');
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await check('\u6ca1\u767b\u8bb0\u8d26\u53f7\u65f6\u4e0d\u547d\u4e2d\uff08no-user-account\uff09', async () => {
  const dir = await freshDir();
  try {
    const profile = new UserProfile({ dataDir: dir });
    const v = await judgeSighting({ pluginId: PID, profile, speakerName: 'Teacher' });
    assert.strictEqual(v.hit, false);
    assert.strictEqual(v.reason, 'no-user-account');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await check('\u540d\u5b57\u4e0d\u5bf9\u65f6\u4e0d\u547d\u4e2d\uff08not-user\uff09', async () => {
  const dir = await freshDir();
  try {
    const profile = new UserProfile({ dataDir: dir });
    await profile.set({ pluginId: PID, account: 'Teacher' });

    for (const name of ['Someone', 'teacher', 'Teacher2', 'Teacher ']) {
      const v = await judgeSighting({ pluginId: PID, profile, speakerName: name });
      assert.strictEqual(v.hit, false, `${name} \u5e94\u4e0d\u547d\u4e2d`);
      assert.strictEqual(v.reason, 'not-user');
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await check('\u4e0d\u540c\u6e38\u620f\u7684\u8d26\u53f7\u4e0d\u4e92\u76f8\u8ba4', async () => {
  const dir = await freshDir();
  try {
    const profile = new UserProfile({ dataDir: dir });
    await profile.set({ pluginId: 'wisp-plugin-other', account: 'Teacher' });

    // \u5728 MC \u91cc\u770b\u5230 "Teacher" \u4e0d\u7b97\u76ee\u51fb\uff08MC \u6ca1\u767b\u8bb0\u8be5\u8d26\u53f7\uff09
    const v = await judgeSighting({ pluginId: PID, profile, speakerName: 'Teacher' });
    assert.strictEqual(v.hit, false);
    assert.strictEqual(v.reason, 'no-user-account');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ============ \u63a7\u5236\u9762 ============

await check('play.profile.* \u5df2\u767b\u8bb0\u5230\u63a7\u5236\u9762\u6e05\u5355', async () => {
  const { PLAY_CONTROL_METHODS, isPlayControlMethod } = await import(
    new URL('../dist/play/control.js', import.meta.url)
  );
  for (const m of ['play.profile.list', 'play.profile.set', 'play.profile.remove']) {
    assert.ok(PLAY_CONTROL_METHODS.includes(m), `\u5e94\u767b\u8bb0 ${m}`);
    assert.strictEqual(isPlayControlMethod(m), true);
  }
});

await check('play.profile.set / list / remove \u7aef\u5230\u7aef\u53ef\u7528', async () => {
  const dir = await freshDir();
  try {
    const { makePlayControlHandlers } = await import(new URL('../dist/play/control.js', import.meta.url));
    const { PlaySaveStore } = await import(new URL('../dist/play/save-store.js', import.meta.url));
    const { UserPresence } = await import(new URL('../dist/play/presence.js', import.meta.url));

    const profile = new UserProfile({ dataDir: dir });
    const h = makePlayControlHandlers({
      presence: new UserPresence({ dataDir: dir }),
      saves: new PlaySaveStore({ dataDir: dir }),
      profile,
    });

    const setRes = await h.get('play.profile.set')({ pluginId: PID, account: 'Teacher' });
    assert.strictEqual(setRes.ok, true);

    const listRes = await h.get('play.profile.list')({});
    assert.strictEqual(listRes.accounts.length, 1);
    assert.strictEqual(listRes.accounts[0].account, 'Teacher');

    const rmRes = await h.get('play.profile.remove')({ pluginId: PID });
    assert.strictEqual(rmRes.ok, true);
    assert.strictEqual(rmRes.removed, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---- 档案变更要通知刷新（P1-11） ----

await check('play.profile.set 后应通知内核刷新用户快照', async () => {
  // 内核的 `userAccounts` 是启动时读一次的内存快照
  // （路由在热路径上，不能每次 await 读盘）。
  //
  // 不通知的话，刚加的账号要等到进程重启才被认成用户——
  // 这期间实体把老师的话当路人说的。
  const dir = await mkdtemp(join(tmpdir(), 'profile-refresh-'));
  try {
    const profile = new UserProfile({ dataDir: dir });
    let refreshes = 0;

    const handlers = makePlayControlHandlers({
      presence: null,
      saves: null,
      profile,
      broker: null,
      onProfileChanged: () => {
        refreshes += 1;
      },
    });

    const set = handlers.get('play.profile.set');
    assert.ok(set !== undefined, '应存在 play.profile.set');

    await set({ pluginId: 'mc', account: 'alice' });
    assert.equal(refreshes, 1, 'set 后应通知一次');

    const remove = handlers.get('play.profile.remove');
    await remove({ pluginId: 'mc' });
    assert.equal(refreshes, 2, 'remove 后应再通知一次');

    // 幂等：删不存在的不应多通知（快照本来就没变）
    await remove({ pluginId: 'never-existed' });
    assert.equal(refreshes, 2, '删不存在的时快照没变，不应通知');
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
