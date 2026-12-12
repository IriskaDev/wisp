/**
 * 实体自主取名（self-chosen username）回归测试。
 *
 * 守六件事（对应任务书 AC-1 ~ AC-6）：
 *
 *   1. **候选不被藏掉**。中文显示名实体在「仅需用户名的游戏」里仍能看到可加入世界，
 *      情境标出「需先自取角色名」与规则提示，而不是因 `identity-missing` 被隐藏。
 *   2. **不再静默哈希**。不传 `username` 时返回 `username-required`，
 *      不写存档、不增 `failStreak`、不写 `lastJoinAttemptAt`（不触发冷却）。
 *   3. **非法名字同样无惩罚**。`username-invalid` 且 `bindBody` 未被调用。
 *   4. **名字在真的进服之后才落盘**。成功后存档 `identity.values` 有它、历史记 `self-chosen`，
 *      而对外（情境 / offer）永不回显这个值。
 *   5. **连接失败不落盘**。本次自选的名字不该污染存档。
 *   6. **兼容旧契约**。英文显示名可沿用；未注入 `entityDisplayName` 仍报 `identity-missing`；
 *      凭据型插件传 `username` 被拒为 `identity-managed-externally`。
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

const { PlayBroker, DEFAULT_USERNAME_RULE_HINT, validateUsernameForPlugin, isUsernameOnlyPlugin } =
  await import(new URL('../dist/play/broker.js', import.meta.url));
const { PlaySaveStore } = await import(new URL('../dist/play/save-store.js', import.meta.url));
const { UserPresence } = await import(new URL('../dist/play/presence.js', import.meta.url));
const { renderPlaySituationContext } = await import(
  new URL('../dist/builtin-plugins/play/prompt-context.js', import.meta.url)
);
const { CordisHost } = await import(new URL('../dist/core-plugin/index.js', import.meta.url));
const { ToolRegistryService } = await import(new URL('../dist/loop/tool-registry.js', import.meta.url));
const { PromptRegistryService } = await import(
  new URL('../dist/loop/prompt-registry.js', import.meta.url)
);
const { Gate } = await import(new URL('../dist/kernel/gate.js', import.meta.url));
const { ManualClock } = await import(new URL('../dist/kernel/clock.js', import.meta.url));
const { GameAdapterRegistry } = await import(
  new URL('../dist/builtin-plugins/play/adapter-registry.js', import.meta.url)
);
const { WorldNotesStore } = await import(new URL('../dist/play/world-notes.js', import.meta.url));
const playPluginMod = await import(new URL('../dist/builtin-plugins/play/index.js', import.meta.url));

const PID = 'wisp-plugin-fakegame';
const SAVE_KEY = 'p-0123456789abcdef';
const GAME_ID = 'sandbox-craft';
const ADDR = { host: '198.51.100.7', port: 25570 };

/** 造一个「仅需用户名」的可加入插件；可覆盖规则提示与校验器。 */
function makeJoinable(overrides = {}) {
  return {
    pluginId: PID,
    pluginInstanceId: 'inst-1',
    gameId: GAME_ID,
    displayName: 'Sandbox Craft',
    active: true,
    saveKey: SAVE_KEY,
    addressSchema: {
      type: 'object',
      properties: { host: { type: 'string' }, port: { type: 'number' } },
      required: ['host'],
    },
    identitySchema: {
      type: 'object',
      properties: { username: { type: 'string' } },
      required: ['username'],
    },
    identityUsernameOnly: true,
    ...overrides,
  };
}

/** 造一个凭据型（多字段）插件。 */
function makeCredentialJoinable() {
  return makeJoinable({
    identityUsernameOnly: false,
    identitySchema: {
      type: 'object',
      properties: { username: { type: 'string' }, token: { type: 'string' } },
      required: ['username', 'token'],
    },
  });
}

function makeFacade({ joinables, bindOk = true, duringBind }) {
  const calls = { bind: [], unbind: 0 };
  return {
    calls,
    listJoinable: () => joinables,
    bindBody: async (req) => {
      calls.bind.push(req);
      // 模拟「连接建立期间另一条路写了存档」。
      if (typeof duringBind === 'function') await duringBind(req);
      const ok = typeof bindOk === 'function' ? bindOk() : bindOk;
      return ok
        ? { ok: true, bodyId: 'body-1', connected: true, connectError: null }
        : { ok: false, reason: 'body-connect-failed', detail: '连不上' };
    },
    unbindBody: async () => {
      calls.unbind += 1;
    },
    bindingsOf: () => [],
    isBindingLive: () => false,
    validateAddress: () => ({ ok: true }),
    onLifecycle: () => () => {},
  };
}

async function setup({
  joinables,
  bindOk,
  duringBind,
  displayName,
  withWorld = true,
  isReservedUsername,
} = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'wisp-username-'));
  const facade = makeFacade({
    joinables: joinables ?? [makeJoinable()],
    ...(bindOk === undefined ? {} : { bindOk }),
    ...(duringBind === undefined ? {} : { duringBind }),
  });
  const saves = new PlaySaveStore({ dataDir: dir });
  const presence = new UserPresence({ dataDir: dir });
  // 可推进的时钟：重连要跨过 joinCooldownMs，否则测的是冷却而不是沿用。
  let nowMs = Date.parse('2026-12-01T12:00:00.000Z');
  const broker = new PlayBroker({
    facade,
    saves,
    presence,
    now: () => nowMs,
    ...(displayName === undefined ? {} : { entityDisplayName: () => displayName }),
    ...(isReservedUsername === undefined ? {} : { isReservedUsername }),
  });

  // 空身份存档 + 一条世界记录（走 performJoin 需要有 worldKey）
  await saves.update('e1', PID, GAME_ID, SAVE_KEY, (s) => ({
    ...s,
    identity: { values: {}, secretRefs: {} },
    worlds: withWorld
      ? [
          {
            worldKey: 'wk-test',
            label: '老师的生存服',
            address: ADDR,
            addressDigest: 'digest-1',
            origin: 'user-declared',
            firstSeenAt: '2026-12-01T10:00:00.000Z',
            lastJoinAttemptAt: null,
            lastJoinResult: null,
            lastJoinedAt: null,
            joinCount: 0,
            failStreak: 0,
          },
        ]
      : [],
  }));

  const spec = {
    offerId: 'offer-1',
    pluginId: PID,
    saveKey: SAVE_KEY,
    worldKey: 'wk-test',
    replaceCurrent: false,
  };

  return {
    dir,
    facade,
    saves,
    presence,
    broker,
    spec,
    advance: (ms = 61_000) => {
      nowMs += ms;
    },
  };
}

const teardown = (dir) => rm(dir, { recursive: true, force: true });

// ============================================================
// 纯函数：规则提取与校验器
// ============================================================

await check('isUsernameOnlyPlugin 认 schema 形态，也尊重适配器显式否认为 false', async () => {
  assert.strictEqual(isUsernameOnlyPlugin(makeJoinable()), true);
  assert.strictEqual(isUsernameOnlyPlugin(makeCredentialJoinable()), false);
  assert.strictEqual(isUsernameOnlyPlugin(null), false);
  // 必填为空但有 username 属性 + 显式声明：仍算只认用户名
  assert.strictEqual(
    isUsernameOnlyPlugin(
      makeJoinable({ identitySchema: { type: 'object', properties: { username: { type: 'string' } } } }),
    ),
    true,
  );
});

await check('插件给出完整理由时，不再叠加通用规则文本', async () => {
  // 两套措辞并存会让模型在两条规则间反复比对，按错的那条重试。
  const own = 'Minecraft 用户名须为 3–16 位英文字母、数字或下划线';
  const picky = makeJoinable({
    usernameRuleHint: '3–16 位英文字母、数字或下划线，不可含空格、中文或特殊符号',
    validateUsername: () => ({ ok: false, reason: own }),
  });

  const { dir, broker, spec } = await setup({ displayName: '阿罗娜', joinables: [picky] });
  try {
    const r = await broker.performJoin('e1', { ...spec, chosenUsername: 'Arona' });
    assert.strictEqual(r.reason, 'username-invalid');
    assert.strictEqual(r.detail, own, 'detail 应当就是插件给的那句，不追加别的内容');
    assert.ok(!r.detail.includes('（规则：'), `不应再附通用规则：${r.detail}`);
  } finally {
    await teardown(dir);
  }
});

await check('插件校验器抛异常时只给固定文案，不回显异常原文', async () => {
  // 异常消息可能带着插件内部路径或配置片段，而这段 reason 会原样进实体回执。
  const boom = makeJoinable({
    validateUsername: () => {
      throw new Error('/secret/path/to/plugin-config.json 读取失败');
    },
  });

  const verdict = validateUsernameForPlugin(boom, 'Arona');
  assert.strictEqual(verdict.ok, false);
  assert.ok(!verdict.reason.includes('/secret/path'), `回执不得回显异常原文：${verdict.reason}`);
  assert.ok(!verdict.reason.includes('plugin-config'), `回执不得回显异常原文：${verdict.reason}`);
});

await check('不可见的双向与零宽字符同样被拦', async () => {
  const plain = makeJoinable();
  // 这些字符在回执里看不见，却能让同一个名字展示成另一个样子。
  const sneaky = [
    'Aro\u200bna', // ZERO WIDTH SPACE
    'Aro\u200ena', // ZERO WIDTH NON-JOINER
    'Aro\u200fna', // RIGHT-TO-LEFT MARK
    'Aro\u202ana', // LEFT-TO-RIGHT EMBEDDING
    'Aro\u202bna', // RIGHT-TO-LEFT EMBEDDING
    'Aro\u202cna', // POP DIRECTIONAL FORMATTING
    'Aro\u202dna', // LEFT-TO-RIGHT OVERRIDE
    'Aro\u202ena', // RIGHT-TO-LEFT OVERRIDE
    'Aro\u2066na', // LEFT-TO-RIGHT ISOLATE
    'Aro\u2067na', // RIGHT-TO-LEFT ISOLATE
    'Aro\u2068na', // FIRST STRONG ISOLATE
    'Aro\u2069na', // POP DIRECTIONAL ISOLATE
    'Aro\ufeffna', // ZERO WIDTH NO-BREAK SPACE / BOM
    'Aro\u00adna', // SOFT HYPHEN
    'Aro\u0085na', // NEXT LINE (NEL)
    'Aro\u180ena', // MONGOLIAN VOWEL SEPARATOR
    'Aro\u200cna', // ZERO WIDTH NON-JOINER
    'Aro\u2028na', // LINE SEPARATOR
    'Aro\u2029na', // PARAGRAPH SEPARATOR
    'Aro\u2060na', // WORD JOINER
    'Aro\u2064na', // INVISIBLE PLUS
    'Aro\u115fna', // HANGUL CHOSEONG FILLER
    'Aro\u1160na', // HANGUL JUNGSEONG FILLER
    'Aro\u3164na', // HANGUL FILLER
    'Aro\uffa0na', // HALFWIDTH HANGUL FILLER
    `Aro${String.fromCodePoint(0xe0041)}na`, // TAG LATIN CAPITAL LETTER A
    `Aro${String.fromCodePoint(0xe0001)}na`, // LANGUAGE TAG
  ];
  for (const value of sneaky) {
    assert.strictEqual(validateUsernameForPlugin(plain, value).ok, false, `${JSON.stringify(value)} 应被拦`);
  }
  // 它们也不能进到 bindBody
});

await check('无插件校验器时按通用基线兜底；插件校验器优先且异常不炸穿', async () => {
  const plain = makeJoinable();
  assert.strictEqual(validateUsernameForPlugin(plain, 'Arona').ok, true);
  assert.strictEqual(validateUsernameForPlugin(plain, 'ab').ok, false);
  assert.strictEqual(validateUsernameForPlugin(plain, '阿罗娜').ok, false);
  assert.strictEqual(validateUsernameForPlugin(plain, ' Arona').ok, false);
  assert.strictEqual(validateUsernameForPlugin(plain, 'Ar\u0000na').ok, false);
  assert.strictEqual(validateUsernameForPlugin(plain, '   ').ok, false);

  const custom = makeJoinable({
    validateUsername: (u) => (u.startsWith('X') ? { ok: true } : { ok: false, reason: '必须以 X 开头' }),
  });
  assert.strictEqual(validateUsernameForPlugin(custom, 'Xavier').ok, true);
  const rejected = validateUsernameForPlugin(custom, 'Arona');
  assert.strictEqual(rejected.ok, false);
  assert.strictEqual(rejected.reason, '必须以 X 开头');

  const throwing = makeJoinable({
    validateUsername: () => {
      throw new Error('boom');
    },
  });
  assert.strictEqual(validateUsernameForPlugin(throwing, 'Arona').ok, false);
});

// ============================================================
// AC-1：中文显示名实体仍能看到可加入世界
// ============================================================

await check('AC-1 中文显示名 + 无身份：世界仍 joinable，并标出 needsUsername 与规则提示', async () => {
  const { dir, broker } = await setup({ displayName: '阿罗娜' });
  try {
    const sit = await broker.situationOf('e1');
    assert.strictEqual(sit.offers.length, 1);
    const offer = sit.offers[0];
    assert.strictEqual(offer.joinable, true, '不能因缺身份把世界藏成不可加入');
    assert.strictEqual(offer.blockedReason, null);
    assert.strictEqual(offer.needsUsername, true);
    assert.strictEqual(offer.usernameHint, DEFAULT_USERNAME_RULE_HINT, '未声明规则时应回落到通用规则');

    const rendered = renderPlaySituationContext(sit);
    assert.ok(rendered !== null);
    assert.ok(rendered.includes('需先自取角色名'), '情境应提示需要自己取名');
    assert.ok(rendered.includes(DEFAULT_USERNAME_RULE_HINT), '情境应带出规则');
    assert.ok(!rendered.includes('阿罗娜'), '情境不得回显显示名/身份值');
    assert.ok(!rendered.includes('198.51.100.7'), '情境不得回显地址');
  } finally {
    await teardown(dir);
  }
});

await check('AC-1 插件声明了规则提示时，情境与 offer 都用插件的规则', async () => {
  const { dir, broker } = await setup({
    displayName: '阿罗娜',
    joinables: [makeJoinable({ usernameRuleHint: '只能 3–16 位英数与下划线' })],
  });
  try {
    const sit = await broker.situationOf('e1');
    assert.strictEqual(sit.offers[0].usernameHint, '只能 3–16 位英数与下划线');
    assert.ok(renderPlaySituationContext(sit).includes('只能 3–16 位英数与下划线'));
  } finally {
    await teardown(dir);
  }
});

await check('AC-1 needsUsername 变化会刷新 offersRevision', async () => {
  const { dir, broker, saves } = await setup({ displayName: '阿罗娜' });
  try {
    const before = await broker.situationOf('e1');
    assert.strictEqual(before.offers[0].needsUsername, true);
    await saves.update('e1', PID, GAME_ID, SAVE_KEY, (s) => ({
      ...s,
      identity: { values: { username: 'Arona' }, secretRefs: {} },
    }));
    const after = await broker.situationOf('e1');
    assert.strictEqual(after.offers[0].needsUsername, undefined);
    assert.notStrictEqual(after.offersRevision, before.offersRevision);
  } finally {
    await teardown(dir);
  }
});

// ============================================================
// AC-2：不传 username 时明确要求取名，且无惩罚
// ============================================================

await check('AC-2 不传 username：返回 username-required，不写档、不记失败、不进冷却', async () => {
  const { dir, facade, saves, broker, spec } = await setup({ displayName: '阿罗娜' });
  try {
    const r = await broker.performJoin('e1', spec);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.reason, 'username-required');
    assert.ok(typeof r.detail === 'string' && r.detail !== '', '应带出规则提示');
    assert.strictEqual(facade.calls.bind.length, 0, 'bindBody 不该被调用');

    const after = await saves.read('e1', PID, GAME_ID, SAVE_KEY);
    assert.deepStrictEqual(after.save.identity.values, {}, '不得静默写入哈希用户名');
    assert.strictEqual(after.save.worlds[0].failStreak, 0, '取名协商不该计入失败次数');
    assert.strictEqual(after.save.worlds[0].lastJoinAttemptAt, null, '不该写尝试时间（会触发冷却）');
    assert.strictEqual(after.save.current.state, 'idle');
    assert.strictEqual(
      JSON.stringify(after.save.identity.values).includes('Wisp'),
      false,
      '不得出现 Wisp<hash>',
    );

    // 同回合可以立刻重试，不被冷却挡住
    const retry = await broker.performJoin('e1', { ...spec, chosenUsername: 'Arona' });
    assert.strictEqual(retry.ok, true, '同一回合带名字重试应成功');
  } finally {
    await teardown(dir);
  }
});

// ============================================================
// AC-3：非法名字无惩罚
// ============================================================

await check('AC-3 非法 username：username-invalid、bindBody 未调用、存档不写脏', async () => {
  const invalid = ['阿罗娜', 'Aro na', 'ab', 'A'.repeat(17), 'Ar\u0000na', ''];
  for (const value of invalid) {
    const { dir, facade, saves, broker, spec } = await setup({ displayName: '阿罗娜' });
    try {
      const r = await broker.performJoin('e1', { ...spec, chosenUsername: value });
      assert.strictEqual(r.ok, false, `「${value}」应被拒绝`);
      assert.strictEqual(r.reason, 'username-invalid', `「${value}」应报 username-invalid，实际 ${r.reason}`);
      assert.strictEqual(facade.calls.bind.length, 0, `「${value}」不该走到 bindBody`);

      const after = await saves.read('e1', PID, GAME_ID, SAVE_KEY);
      assert.deepStrictEqual(after.save.identity.values, {});
      assert.strictEqual(after.save.worlds[0].failStreak, 0);
      assert.strictEqual(after.save.worlds[0].lastJoinAttemptAt, null);
    } finally {
      await teardown(dir);
    }
  }
});

await check('AC-3 插件校验器的拒绝理由会透出，且仍不产生副作用', async () => {
  const { dir, facade, saves, broker, spec } = await setup({
    displayName: '阿罗娜',
    joinables: [makeJoinable({ validateUsername: () => ({ ok: false, reason: '这个名字已被占用' }) })],
  });
  try {
    const r = await broker.performJoin('e1', { ...spec, chosenUsername: 'Arona' });
    assert.strictEqual(r.reason, 'username-invalid');
    assert.ok(r.detail.includes('这个名字已被占用'));
    assert.strictEqual(facade.calls.bind.length, 0);
    const after = await saves.read('e1', PID, GAME_ID, SAVE_KEY);
    assert.strictEqual(after.save.worlds[0].failStreak, 0);
  } finally {
    await teardown(dir);
  }
});

// ============================================================
// AC-4：合法名字在成功后落盘，且不外泄
// ============================================================

await check('AC-4 传入合法 username：入服成功后才持久化，历史记 self-chosen，对外不回显', async () => {
  const { dir, facade, saves, broker, spec, advance } = await setup({ displayName: '阿罗娜' });
  try {
    const r = await broker.performJoin('e1', { ...spec, chosenUsername: 'Arona_01' });
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.deepStrictEqual(facade.calls.bind[0].identity, { username: 'Arona_01' });

    const after = await saves.read('e1', PID, GAME_ID, SAVE_KEY);
    assert.deepStrictEqual(after.save.identity.values, { username: 'Arona_01' });
    assert.strictEqual(after.save.current.state, 'in-world');
    const identityEntry = after.save.history.find((h) => h.kind === 'identity');
    assert.ok(identityEntry !== undefined, '应记一条身份历史');
    assert.strictEqual(identityEntry.note, 'self-chosen');
    assert.ok(after.save.history.some((h) => h.kind === 'join'), '加入历史仍要保留');

    // 名字已定：情境不再催取名，也不会回显这个名字
    const sit = await broker.situationOf('e1');
    assert.strictEqual(sit.offers[0].needsUsername, undefined);
    const rendered = renderPlaySituationContext(sit);
    assert.ok(!rendered.includes('Arona_01'), '情境不得回显已定的角色名');
    assert.ok(!rendered.includes('需先自取角色名'), '已有名字后不再催促取名');
    assert.ok(!JSON.stringify(sit).includes('Arona_01'), '情境对象不得含身份实值');

    // 日常重连留空即沿用
    await broker.performLeave('e1', { reason: 'test' });
    advance();
    const rejoin = await broker.performJoin('e1', spec);
    assert.strictEqual(rejoin.ok, true, `重连应沿用已定名字：${JSON.stringify(rejoin)}`);
    assert.deepStrictEqual(facade.calls.bind[1].identity, { username: 'Arona_01' });
  } finally {
    await teardown(dir);
  }
});

await check('AC-4 已在世界里改名：需先退服，退服后带新名字重进生效', async () => {
  const { dir, facade, saves, broker, spec, advance } = await setup({ displayName: '阿罗娜' });
  try {
    assert.strictEqual((await broker.performJoin('e1', spec)).ok, false);
    assert.strictEqual((await broker.performJoin('e1', { ...spec, chosenUsername: 'Arona' })).ok, true);
    // 在服时再带新名字：走 already-in-world，不热改
    const hot = await broker.performJoin('e1', { ...spec, chosenUsername: 'Arona_02' });
    assert.strictEqual(hot.ok, false);
    assert.strictEqual(hot.reason, 'already-in-world');

    await broker.performLeave('e1', { reason: '改名' });
    advance();
    const renamed = await broker.performJoin('e1', { ...spec, chosenUsername: 'Arona_02' });
    assert.strictEqual(renamed.ok, true, JSON.stringify(renamed));
    assert.deepStrictEqual(facade.calls.bind.at(-1).identity, { username: 'Arona_02' });

    // 快用接受不够：改名必须真的写进存档，否则下次重连会悄悄变回旧名字。
    const afterRename = await saves.read('e1', PID, GAME_ID, SAVE_KEY);
    assert.deepStrictEqual(
      afterRename.save.identity.values,
      { username: 'Arona_02' },
      '改名后存档必须是新名字',
    );
    const renameHistory = afterRename.save.history.filter((h) => h.kind === 'identity');
    assert.strictEqual(renameHistory.length, 2, '两次取名各留一条身份历史');
    assert.deepStrictEqual(
      renameHistory.map((h) => h.note),
      ['self-chosen', 'self-chosen'],
      '两次都是实体自己定的名字',
    );

    // 日常重连不带名字：既不改身份，也不往历史里堆无意义的身份条目。
    await broker.performLeave('e1', { reason: '重连' });
    advance();
    const silentRejoin = await broker.performJoin('e1', spec);
    assert.strictEqual(silentRejoin.ok, true);
    const afterRejoin = await saves.read('e1', PID, GAME_ID, SAVE_KEY);
    assert.deepStrictEqual(afterRejoin.save.identity.values, { username: 'Arona_02' });
    assert.strictEqual(
      afterRejoin.save.history.filter((h) => h.kind === 'identity').length,
      2,
      '重连不应新增身份历史',
    );
  } finally {
    await teardown(dir);
  }
});

// ============================================================
// AC-5：连接失败不落盘
// ============================================================

await check('AC-5 bindBody 失败时，本次自选的 username 不写进存档', async () => {
  const { dir, saves, broker, spec } = await setup({ displayName: '阿罗娜', bindOk: false });
  try {
    const r = await broker.performJoin('e1', { ...spec, chosenUsername: 'Arona' });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.reason, 'body-connect-failed');

    const after = await saves.read('e1', PID, GAME_ID, SAVE_KEY);
    assert.deepStrictEqual(after.save.identity.values, {}, '连接失败不得留下这个名字');
    assert.strictEqual(after.save.current.state, 'idle');
    // 连接失败按既有规则记账（这不是取名协商，是一次真实的加入尝试）
    assert.strictEqual(after.save.worlds[0].failStreak, 1);
  } finally {
    await teardown(dir);
  }
});

await check('AC-5 连接失败后下次可以换一个名字成功', async () => {
  let allowBind = false;
  const { dir, facade, saves, broker, spec, advance } = await setup({
    displayName: '阿罗娜',
    bindOk: () => allowBind,
  });
  try {
    const first = await broker.performJoin('e1', { ...spec, chosenUsername: 'Arona_A' });
    assert.strictEqual(first.ok, false);
    assert.strictEqual(first.reason, 'body-connect-failed');

    const mid = await saves.read('e1', PID, GAME_ID, SAVE_KEY);
    assert.deepStrictEqual(mid.save.identity.values, {});
    assert.strictEqual(mid.save.worlds[0].failStreak, 1);

    advance();
    allowBind = true;
    const retry = await broker.performJoin('e1', { ...spec, chosenUsername: 'Arona_B' });
    assert.strictEqual(retry.ok, true);
    assert.strictEqual(facade.calls.bind.length, 2);
    assert.deepStrictEqual(facade.calls.bind[1].identity, { username: 'Arona_B' });

    const after = await saves.read('e1', PID, GAME_ID, SAVE_KEY);
    assert.deepStrictEqual(after.save.identity.values, { username: 'Arona_B' });
    assert.strictEqual(after.save.worlds[0].failStreak, 0);
  } finally {
    await teardown(dir);
  }
});

// ============================================================
// AC-6：兼容旧契约
// ============================================================

await check('AC-6 英文合法显示名：未传 username 时沿用显示名并落盘，历史记 default-display-name', async () => {
  const { dir, facade, saves, broker, spec } = await setup({ displayName: 'Arona' });
  try {
    const r = await broker.performJoin('e1', spec);
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.deepStrictEqual(facade.calls.bind[0].identity, { username: 'Arona' });

    const after = await saves.read('e1', PID, GAME_ID, SAVE_KEY);
    assert.deepStrictEqual(after.save.identity.values, { username: 'Arona' });
    const identityEntry = after.save.history.find((h) => h.kind === 'identity');
    assert.strictEqual(identityEntry.note, 'default-display-name');

    const sit = await broker.situationOf('e1');
    assert.strictEqual(sit.offers[0].needsUsername, undefined, '名字合法时不该催取名');
  } finally {
    await teardown(dir);
  }
});

await check('AC-6 英文合法显示名 + 显式传 username：以自选名为准', async () => {
  const { dir, facade, broker, spec } = await setup({ displayName: 'Arona' });
  try {
    const r = await broker.performJoin('e1', { ...spec, chosenUsername: 'Arona_01' });
    assert.strictEqual(r.ok, true);
    assert.deepStrictEqual(facade.calls.bind[0].identity, { username: 'Arona_01' });
  } finally {
    await teardown(dir);
  }
});

await check('AC-6 未注入 entityDisplayName：保持旧行为，仍是 identity-missing', async () => {
  const { dir, broker, spec } = await setup({ displayName: undefined });
  try {
    const sit = await broker.situationOf('e1');
    assert.strictEqual(sit.offers[0].blockedReason, 'identity-missing');
    assert.strictEqual(sit.offers[0].joinable, false);

    const r = await broker.performJoin('e1', spec);
    assert.strictEqual(r.reason, 'identity-missing');
  } finally {
    await teardown(dir);
  }
});

await check('AC-6 凭据型插件传 username：identity-managed-externally，不写档不惩罚', async () => {
  const { dir, facade, saves, broker, spec } = await setup({
    displayName: '阿罗娜',
    joinables: [makeCredentialJoinable()],
  });
  try {
    const r = await broker.performJoin('e1', { ...spec, chosenUsername: 'Arona' });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.reason, 'identity-managed-externally');
    assert.strictEqual(facade.calls.bind.length, 0);

    const after = await saves.read('e1', PID, GAME_ID, SAVE_KEY);
    assert.deepStrictEqual(after.save.identity.values, {});
    assert.strictEqual(after.save.worlds[0].failStreak, 0);
    assert.strictEqual(after.save.worlds[0].lastJoinAttemptAt, null);
  } finally {
    await teardown(dir);
  }
});

await check('AC-6 凭据型插件已有身份：多传的 username 被忽略，不影响加入', async () => {
  const { dir, facade, saves, broker, spec } = await setup({
    displayName: '阿罗娜',
    joinables: [makeCredentialJoinable()],
  });
  try {
    // 人已在控制面配好完整凭据身份。
    await saves.update('e1', PID, GAME_ID, SAVE_KEY, (s) => ({
      ...s,
      identity: { values: { username: 'HumanCfg', token: 'tk' }, secretRefs: {} },
    }));

    const r = await broker.performJoin('e1', { ...spec, chosenUsername: 'Arona_99' });
    assert.strictEqual(r.ok, true, `多传的 username 不应把这次加入变成失败：${JSON.stringify(r)}`);
    // 仍然用人配的身份进去，不被本次多传的名字改写。
    assert.deepStrictEqual(facade.calls.bind[0].identity, { username: 'HumanCfg', token: 'tk' });
    const after = await saves.read('e1', PID, GAME_ID, SAVE_KEY);
    assert.deepStrictEqual(after.save.identity.values, { username: 'HumanCfg', token: 'tk' });
  } finally {
    await teardown(dir);
  }
});

await check('AC-6 凭据型插件不传 username：维持 identity-missing，不催取名', async () => {
  const { dir, broker, spec } = await setup({
    displayName: '阿罗娜',
    joinables: [makeCredentialJoinable()],
  });
  try {
    const sit = await broker.situationOf('e1');
    assert.strictEqual(sit.offers[0].blockedReason, 'identity-missing');
    assert.strictEqual(sit.offers[0].needsUsername, undefined);
    const r = await broker.performJoin('e1', spec);
    assert.strictEqual(r.reason, 'identity-missing');
  } finally {
    await teardown(dir);
  }
});

// ============================================================
// replaceCurrent：拒绝不能发生在离场之后
// ============================================================

await check('replaceCurrent + 没取名：当前世界不得被踢出去', async () => {
  const { dir, facade, saves, broker, spec, advance } = await setup({ displayName: '阿罗娜' });
  try {
    // 先用一个合法名字进第一个世界。
    const first = await broker.performJoin('e1', { ...spec, chosenUsername: 'Arona' });
    assert.strictEqual(first.ok, true, JSON.stringify(first));
    const inWorld = await saves.read('e1', PID, GAME_ID, SAVE_KEY);
    assert.strictEqual(inWorld.save.current.state, 'in-world');

    // 再指向另一个世界，希望 replaceCurrent 换过去、但忘了带名字。
    await saves.update('e1', PID, GAME_ID, SAVE_KEY, (s) => ({
      ...s,
      identity: { values: {}, secretRefs: {} },
      worlds: [
        ...s.worlds,
        {
          worldKey: 'wk-second',
          label: '第二个世界',
          address: { host: '198.51.100.9', port: 25570 },
          addressDigest: 'digest-2',
          origin: 'user-declared',
          firstSeenAt: '2026-12-01T11:00:00.000Z',
          lastJoinAttemptAt: null,
          lastJoinResult: null,
          lastJoinedAt: null,
          joinCount: 0,
          failStreak: 0,
        },
      ],
    }));
    advance();

    const before = await saves.read('e1', PID, GAME_ID, SAVE_KEY);
    const leaveHistoryBefore = before.save.history.filter((h) => h.kind === 'leave').length;

    const r = await broker.performJoin('e1', {
      ...spec,
      worldKey: 'wk-second',
      replaceCurrent: true,
    });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.reason, 'username-required');

    // 关键：拒绝不能有副作用——实体仍应在原世界里。
    const after = await saves.read('e1', PID, GAME_ID, SAVE_KEY);
    assert.strictEqual(after.save.current.state, 'in-world', '拒绝不得把实体踢下线');
    assert.strictEqual(after.save.current.worldKey, 'wk-test');
    assert.strictEqual(
      after.save.history.filter((h) => h.kind === 'leave').length,
      leaveHistoryBefore,
      '拒绝不得写离场历史',
    );
    assert.strictEqual(facade.calls.unbind, 0, '拒绝不得解绑旧身体');
  } finally {
    await teardown(dir);
  }
});

// ============================================================
// 竞态：绑定期间别人写了身份
// ============================================================

await check('绑定期间人给了身份：整笔撤回，不留不一致残留', async () => {
  // 预检时存档还没身份，但 bindBody 期间另一条路（人在控制面配身份）已经写进去了。
  // 拿开始时的空快照覆盖下去，就是拿陈旧结论改人家的存档。
  const { dir, facade, saves, broker, spec } = await setup({
    displayName: '阿罗娜',
    duringBind: async () => {
      await saves.update('e1', PID, GAME_ID, SAVE_KEY, (s) => ({
        ...s,
        identity: { values: { username: 'HumanGave' }, secretRefs: {} },
      }));
    },
  });
  try {
    const r = await broker.performJoin('e1', { ...spec, chosenUsername: 'Arona_99' });

    // 身份已经是别人的了，本次取名的前提不成立 → 整笔撤回。
    assert.strictEqual(r.ok, false, '不应当按本次取名继续走下去');
    assert.strictEqual(r.reason, 'join-superseded');
    assert.strictEqual(facade.calls.unbind, 1, '已建立的身体必须解绑');

    const after = await saves.read('e1', PID, GAME_ID, SAVE_KEY);
    // 人给的身份保留，未被本次取名覆盖。
    assert.deepStrictEqual(after.save.identity.values, { username: 'HumanGave' });

    // 而且整笔撤回：没把 current 写成 in-world，也没写入身份历史。
    assert.notStrictEqual(after.save.current.state, 'in-world', '撤回就不能自称在线');
    assert.strictEqual(
      after.save.history.filter((h) => h.kind === 'identity').length,
      0,
    );
    assert.strictEqual(
      after.save.history.filter((h) => h.kind === 'join').length,
      0,
      '没真正加入成功，不应留 join 历史',
    );
  } finally {
    await teardown(dir);
  }
});

await check('用户在的世界：中文显示名时仍可作为候选并标出需要取名', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wisp-username-'));
  try {
    const facade = makeFacade({ joinables: [makeJoinable()] });
    const saves = new PlaySaveStore({ dataDir: dir });
    const presence = new UserPresence({ dataDir: dir });
    const broker = new PlayBroker({
      facade,
      saves,
      presence,
      now: () => Date.parse('2026-12-01T12:00:00.000Z'),
      entityDisplayName: () => '阿罗娜',
    });
    await presence.report({
      pluginId: PID,
      address: ADDR,
      addressDigest: 'digest-presence',
      label: '老师的生存服',
      source: 'manual',
    });

    const sit = await broker.situationOf('e1');
    const offer = sit.offers.find((o) => o.userIsHere === true);
    assert.ok(offer !== undefined, '用户所在世界应出现在候选里');
    assert.strictEqual(offer.joinable, true, '需要取名也应保持 joinable，否则工具会被隐藏');
    assert.strictEqual(offer.needsUsername, true);
    assert.strictEqual(offer.usernameHint, DEFAULT_USERNAME_RULE_HINT);
  } finally {
    await teardown(dir);
  }
});

// ============================================================
// 盲审回归：覆盖边界复用、竞态零写盘、保留名冲突与 Cordis 全链路
// ============================================================

await check('A-1 已有存档身份但面对 user-presence 新世界时不再要求取名，且复用原存档策略', async () => {
  const { dir, saves, presence, broker } = await setup({ displayName: '阿罗娜' });
  try {
    // 存档已经有显式身份，但还没有新发现的 user-presence 世界记录
    await saves.update('e1', PID, GAME_ID, SAVE_KEY, (s) => ({
      ...s,
      identity: { values: { username: 'SavedArona' }, secretRefs: {} },
    }));
    await presence.report({
      pluginId: PID,
      address: { host: '198.51.100.88', port: 25571 },
      addressDigest: 'digest-new-presence',
      label: '新开的活动服',
      source: 'manual',
    });

    const sit = await broker.situationOf('e1');
    const offer = sit.offers.find((o) => o.userIsHere === true && o.knownInSave === false);
    assert.ok(offer !== undefined, 'user-presence 新世界应生成候选');
    assert.strictEqual(offer.joinable, true);
    assert.strictEqual(offer.needsUsername, undefined, '已有身份时新世界不得再催取名');

    // 若既有存档策略禁止自主入服，新 user-presence 世界同样应被 blocked，且不标 needsUsername
    await saves.update('e1', PID, GAME_ID, SAVE_KEY, (s) => ({
      ...s,
      identity: { values: {}, secretRefs: {} },
      policy: { ...s.policy, allowSelfInitiatedJoin: false },
    }));
    const sitBlocked = await broker.situationOf('e1');
    const blockedOffer = sitBlocked.offers.find((o) => o.userIsHere === true && o.knownInSave === false);
    assert.ok(blockedOffer !== undefined);
    assert.strictEqual(blockedOffer.joinable, false);
    assert.strictEqual(blockedOffer.blockedReason, 'policy-forbids');
    assert.strictEqual(blockedOffer.needsUsername, undefined);
  } finally {
    await teardown(dir);
  }
});

await check('B-1 bind 期间 play.forget 删档：join-superseded 且绝不复活已删除存档', async () => {
  const { dir, facade, saves, broker, spec } = await setup({
    displayName: '阿罗娜',
    duringBind: async () => {
      await saves.forget('e1', SAVE_KEY);
    },
  });
  try {
    const r = await broker.performJoin('e1', { ...spec, chosenUsername: 'Arona_01' });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.reason, 'join-superseded');
    assert.strictEqual(facade.calls.unbind, 1);

    const after = await saves.read('e1', PID, GAME_ID, SAVE_KEY);
    assert.strictEqual(after.exists, false, '已被删除的存档绝不得被失败加入复活');
  } finally {
    await teardown(dir);
  }
});

await check('B-2 bind 期间改写身份（含日常重连与改名）：零写盘（revision 不涨）且退回 join-superseded', async () => {
  // 场景 1：日常重连（已有身份且本次未传 chosenUsername）期间别人清空或改写了身份
  {
    let revAfterTamper = 0;
    const { dir, facade, saves, broker, spec } = await setup({
      displayName: '阿罗娜',
      duringBind: async () => {
        const updated = await saves.update('e1', PID, GAME_ID, SAVE_KEY, (s) => ({
          ...s,
          identity: { values: { username: 'OtherHumanSet' }, secretRefs: {} },
        }));
        revAfterTamper = updated.revision;
      },
    });
    try {
      await saves.update('e1', PID, GAME_ID, SAVE_KEY, (s) => ({
        ...s,
        identity: { values: { username: 'OriginalName' }, secretRefs: {} },
      }));
      const r = await broker.performJoin('e1', spec);
      assert.strictEqual(r.ok, false);
      assert.strictEqual(r.reason, 'join-superseded');
      assert.strictEqual(facade.calls.unbind, 1);

      const after = await saves.read('e1', PID, GAME_ID, SAVE_KEY);
      assert.strictEqual(after.save.revision, revAfterTamper, '中止后不得再增加 revision');
      assert.notStrictEqual(after.save.current.state, 'in-world');
      assert.deepStrictEqual(after.save.identity.values, { username: 'OtherHumanSet' });
    } finally {
      await teardown(dir);
    }
  }

  // 场景 2：改名（已有身份并传新 chosenUsername）期间别人改写了 identity.values
  {
    let revAfterTamper = 0;
    const { dir, facade, saves, broker, spec } = await setup({
      displayName: '阿罗娜',
      duringBind: async () => {
        const updated = await saves.update('e1', PID, GAME_ID, SAVE_KEY, (s) => ({
          ...s,
          identity: { values: { username: 'HumanOverwrite' }, secretRefs: {} },
        }));
        revAfterTamper = updated.revision;
      },
    });
    try {
      await saves.update('e1', PID, GAME_ID, SAVE_KEY, (s) => ({
        ...s,
        identity: { values: { username: 'OldArona' }, secretRefs: {} },
      }));
      const r = await broker.performJoin('e1', { ...spec, chosenUsername: 'NewArona' });
      assert.strictEqual(r.ok, false);
      assert.strictEqual(r.reason, 'join-superseded');
      assert.strictEqual(facade.calls.unbind, 1);

      const after = await saves.read('e1', PID, GAME_ID, SAVE_KEY);
      assert.strictEqual(after.save.revision, revAfterTamper);
      assert.notStrictEqual(after.save.current.state, 'in-world');
      assert.deepStrictEqual(after.save.identity.values, { username: 'HumanOverwrite' });
    } finally {
      await teardown(dir);
    }
  }

  // 场景 3：首次进入 user-presence 世界且 bindBody 期间 presence 被清空，仍能正确追加世界并落盘
  {
    let clearDuringBind = null;
    const { dir, saves, presence, broker } = await setup({
      displayName: '阿罗娜',
      withWorld: false,
      duringBind: async () => {
        if (clearDuringBind !== null) await clearDuringBind();
      },
    });
    clearDuringBind = () => presence.clear();
    try {
      await presence.report({
        pluginId: PID,
        address: { host: '198.51.100.90', port: 25572 },
        addressDigest: 'digest-transient',
        label: '瞬时存在服',
        source: 'manual',
      });
      const sit = await broker.situationOf('e1');
      const offer = sit.offers.find((o) => o.userIsHere === true);
      assert.ok(offer !== undefined);
      const r = await broker.performJoin('e1', {
        offerId: offer.offerId,
        pluginId: PID,
        saveKey: SAVE_KEY,
        worldKey: 'digest-transient',
        replaceCurrent: false,
        chosenUsername: 'TransientBot',
      });
      assert.strictEqual(r.ok, true);
      const after = await saves.read('e1', PID, GAME_ID, SAVE_KEY);
      const recordedWorld = after.save.worlds.find((w) => w.worldKey === 'digest-transient');
      assert.ok(recordedWorld !== undefined, '首次加入的 user-presence 世界应写进 worlds');
      assert.strictEqual(recordedWorld.origin, 'user-presence');
    } finally {
      await teardown(dir);
    }
  }
});

await check('B-4 保留用户名冲突检查（大小写不敏感、零回显、同时拦显示名与自选名）', async () => {
  const { dir, facade, saves, broker, spec } = await setup({
    displayName: 'Sensei',
    isReservedUsername: (_pluginId, username) => username.toLowerCase() === 'sensei',
  });
  try {
    // 实体显示名就是人类账号：情境要求另起名，直接加入返回 username-required
    const sit = await broker.situationOf('e1');
    assert.strictEqual(sit.offers[0].needsUsername, true);
    const noArg = await broker.performJoin('e1', spec);
    assert.strictEqual(noArg.ok, false);
    assert.strictEqual(noArg.reason, 'username-required');
    assert.strictEqual(facade.calls.bind.length, 0);

    // 显式传与人类账号同名的名字（不同大小写）：被拒且绝不回显用户账号
    const chosenCollide = await broker.performJoin('e1', { ...spec, chosenUsername: 'sensei' });
    assert.strictEqual(chosenCollide.ok, false);
    assert.strictEqual(chosenCollide.reason, 'username-invalid');
    assert.ok(!String(chosenCollide.detail ?? '').toLowerCase().includes('sensei'), '不得回显保留账号名');
    assert.strictEqual(facade.calls.bind.length, 0);

    // 换个不冲突的名字即可加入
    const ok = await broker.performJoin('e1', { ...spec, chosenUsername: 'Arona_Helper' });
    assert.strictEqual(ok.ok, true);
    const after = await saves.read('e1', PID, GAME_ID, SAVE_KEY);
    assert.deepStrictEqual(after.save.identity.values, { username: 'Arona_Helper' });
  } finally {
    await teardown(dir);
  }
});

await check('A-2 / B-3 / C-1 类适配器 private field this 绑定、null verdict、C1 控制符与长提示清洗', async () => {
  // 1. 类适配器私有字段 this 绑定（经由 GameAdapterRegistry.listJoinable() 调用）
  class PrivateFieldAdapter {
    #requiredPrefix = 'Cls_';
    pluginId = 'wisp-plugin-class-test';
    gameId = 'class-game';
    displayName = 'Class Game';
    addressSchema = {
      type: 'object',
      properties: { host: { type: 'string' } },
      required: ['host'],
    };
    identitySchema = {
      type: 'object',
      properties: { username: { type: 'string' } },
      required: ['username'],
    };
    identityUsernameOnly = true;
    usernameRuleHint = '必须包含 Cls_ 前缀';
    validateUsername(username) {
      return username.startsWith(this.#requiredPrefix)
        ? { ok: true }
        : { ok: false, reason: '缺少\n要求\u009b前缀' };
    }
    async join() {
      return { ok: true, bodyId: 'b1' };
    }
    async leave() {}
    isBodyLive() {
      return false;
    }
    onBodyLost() {
      return () => {};
    }
  }

  const registry = new GameAdapterRegistry({ get: () => undefined });
  registry.registerGame(new PrivateFieldAdapter());
  const listed = registry.listJoinable()[0];
  assert.deepStrictEqual(listed.validateUsername('Cls_Arona'), { ok: true });
  const badRes = listed.validateUsername('NoPrefix');
  assert.strictEqual(badRes.ok, false);

  // 2. null verdict 失败兜底 + C1 控制符拦截 + hint 换行清洗与限长
  const pluginNullVerdict = makeJoinable({
    validateUsername: () => null,
    usernameRuleHint: '第一行\n第二行\u009b测试' + 'a'.repeat(250),
  });
  assert.strictEqual(validateUsernameForPlugin(pluginNullVerdict, 'Arona').ok, false);
  assert.strictEqual(validateUsernameForPlugin(makeJoinable(), 'Arona\u009b[31m').ok, false);

  const { dir, broker } = await setup({
    displayName: '阿罗娜',
    joinables: [pluginNullVerdict],
  });
  try {
    const sit = await broker.situationOf('e1');
    const hint = sit.offers[0].usernameHint;
    assert.ok(typeof hint === 'string' && hint.length > 0);
    assert.ok(!/[\r\n\t\u009b]/.test(hint), 'hint 必须折叠换行与控制符');
    assert.ok([...hint].length <= 200, 'hint 必须按码点限长 <= 200');
  } finally {
    await teardown(dir);
  }
});

await check('A-4 / A-5 / A-6 acceptJoin 一致性、blocked 候选不标 needsUsername、可选扩展字段不误判', async () => {
  // Optional non-username property without explicit opt-in -> NOT username-only
  assert.strictEqual(
    isUsernameOnlyPlugin(
      makeJoinable({
        identityUsernameOnly: undefined,
        identitySchema: {
          type: 'object',
          properties: { username: { type: 'string' }, token: { type: 'string' } },
          required: ['username'],
        },
      }),
    ),
    false,
  );

  // acceptJoin parity + blocked cooldown/fail-streak offer does not mark needsUsername
  const { dir, broker, spec } = await setup({ displayName: '阿罗娜', bindOk: false });
  try {
    const reqMissing = await broker.acceptJoin('e1', spec);
    assert.deepStrictEqual(reqMissing, { ok: false, reason: 'username-required' });

    const reqInvalid = await broker.acceptJoin('e1', { ...spec, chosenUsername: '阿罗娜' });
    assert.deepStrictEqual(reqInvalid, { ok: false, reason: 'username-invalid' });

    const reqValid = await broker.acceptJoin('e1', { ...spec, chosenUsername: 'Arona_01' });
    assert.deepStrictEqual(reqValid, { ok: true, offerId: spec.offerId, state: 'joining' });

    // Trigger bindOk: false -> enters cooldown (blocked)
    const failJoin = await broker.performJoin('e1', { ...spec, chosenUsername: 'Arona_01' });
    assert.strictEqual(failJoin.ok, false);

    const sitBlocked = await broker.situationOf('e1');
    assert.strictEqual(sitBlocked.offers[0].joinable, false);
    assert.strictEqual(sitBlocked.offers[0].blockedReason, 'cooldown');
    assert.strictEqual(sitBlocked.offers[0].needsUsername, undefined);
    assert.strictEqual(sitBlocked.offers[0].usernameHint, undefined);

    const renderedBlocked = renderPlaySituationContext(sitBlocked);
    assert.ok(!renderedBlocked.includes('需先自取角色名'));
    assert.ok(!renderedBlocked.includes('需先通过 play_join_world'));
  } finally {
    await teardown(dir);
  }

  // Credential plugin without explicit identity + acceptJoin with chosenUsername -> identity-managed-externally
  const { dir: dir2, broker: broker2, spec: spec2 } = await setup({
    joinables: [makeCredentialJoinable()],
    displayName: '阿罗娜',
  });
  try {
    const credRes = await broker2.acceptJoin('e1', { ...spec2, chosenUsername: 'Arona_01' });
    assert.deepStrictEqual(credRes, { ok: false, reason: 'identity-managed-externally' });
  } finally {
    await teardown(dir2);
  }
});

await check('A-3 / C-3 Cordis 全链路：空字符串不忽略、33字符过L1进校验、用户账号保留名、同/异世界 already-in-world 引导', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'wisp-username-cordis-'));
  const clock = new ManualClock(Date.parse('2026-12-01T12:00:00.000Z'));
  const gate = new Gate();
  gate.setPhase('running');
  const host = new CordisHost({
    kernel: {
      bootId: 'boot-username-e2e',
      dataDir,
      gate,
      clock,
      version: '0.1.0-test',
    },
  });
  new ToolRegistryService(host.rootCtx);
  new PromptRegistryService(host.rootCtx);
  const worldNotesStore = new WorldNotesStore({ dataDir, now: () => clock.wallNow() });
  const playFiber = host.rootCtx.plugin(playPluginMod.default, { worldNotesStore });
  await playFiber.inertia;

  try {
    const scope = await host.entities.attachEntity({
      entityId: 'ent-arona',
      memory: {
        ownerBadge: 'owner:ent-arona',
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
            ownerId: 'ent-arona',
            threadId: 0,
            dbPath: ':memory:ent-arona',
            userVersion: 2,
            ownerInDb: 'ent-arona',
            counts: {},
          };
        },
      },
      persona: {
        files: {
          'IDENTITY.md': 'Arona',
          'CONDUCT.md': 'Honest',
          'SPEECH_STYLE.md': 'Concise',
          'RELATIONSHIPS.md': 'Sensei',
        },
        fingerprint: 'fp-arona',
        bytes: { 'IDENTITY.md': 5, 'CONDUCT.md': 6, 'SPEECH_STYLE.md': 7, 'RELATIONSHIPS.md': 6 },
      },
      config: {
        schemaVersion: 1,
        id: 'ent-arona',
        displayName: '阿罗娜',
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
        configVersion: 1,
        persona: { dir: 'persona', fingerprint: 'fp-arona' },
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
      },
    });

    const joinedCalls = [];
    const liveBodies = new Map();
    const adapter = {
      gameId: 'sandbox-craft',
      pluginId: 'wisp-plugin-fakegame',
      displayName: 'Sandbox Craft',
      addressSchema: {
        type: 'object',
        properties: { host: { type: 'string', minLength: 1 }, port: { type: 'integer' } },
        required: ['host', 'port'],
        additionalProperties: false,
      },
      identitySchema: {
        type: 'object',
        properties: { username: { type: 'string', minLength: 1, maxLength: 16 } },
        required: ['username'],
        additionalProperties: false,
      },
      identityUsernameOnly: true,
      usernameRuleHint: '只能3到16位字母数字下划线',
      validateUsername: (u) =>
        /^[A-Za-z0-9_]{3,16}$/.test(u)
          ? { ok: true }
          : { ok: false, reason: '只能3到16位字母数字下划线（自定义规则）' },
      async join(s, input) {
        joinedCalls.push(input);
        liveBodies.set(s.entityId, 'body-cordis-1');
        return { ok: true, bodyId: 'body-cordis-1' };
      },
      async leave(s) {
        liveBodies.delete(s.entityId);
      },
      isBodyLive(entityId) {
        return liveBodies.has(entityId);
      },
      onBodyLost() {
        return () => {};
      },
    };
    host.rootCtx.play.registerGame(adapter);

    await host.control.dispatch('play.user-accounts.set', {
      pluginId: 'wisp-plugin-fakegame',
      account: 'Sensei',
    });
    await host.control.dispatch('play.presence.report', {
      pluginId: 'wisp-plugin-fakegame',
      label: '世界一',
      address: { host: '198.51.100.10', port: 25565 },
    });

    const makeCtx = (call) => ({
      entityId: scope.entityId,
      loopId: 'main',
      loopKind: 'main',
      turnId: 'turn-1',
      callId: call.callId,
      trigger: {
        eventId: 'evt-1',
        sourceKind: 'ui-user',
        taskType: 'user',
        sourceActorId: 'user-1',
        content: '一起玩',
        allowSilence: false,
        maxStepsPerTurn: 6,
        rootId: null,
        createdAtMs: clock.wallNow(),
        meta: {},
      },
      stamp: {
        bootId: 'boot-username-e2e',
        entityId: scope.entityId,
        runEpoch: 1,
        controlEpoch: 1,
        configVersion: 1,
        personaFingerprint: 'fp-arona',
        session: null,
      },
      signal: new AbortController().signal,
      memory: scope.memory,
      concludeTurn() {},
      deferContext() {},
      recordExternalSpeech() {},
    });

    const sit1 = await host.rootCtx.play.situationOf('ent-arona');
    const offer1 = sit1.offers[0].offerId;

    // 1. 空字符串 `""` 不被当作未传，而是报 username-invalid（不透传到 adapter.join）
    const [emptyRes] = await host.rootCtx.tools.executeBatch(
      [{ callId: 'c-empty', name: 'play_join_world', arguments: { offerId: offer1, username: '' } }],
      makeCtx,
      scope.ctx,
    );
    assert.strictEqual(emptyRes.isError, false);
    assert.ok(emptyRes.content.includes('原因：username-invalid'), emptyRes.content);
    assert.strictEqual(joinedCalls.length, 0);

    // 2. 33 字符名字通过 L1 Schema（maxLength: 128），命中插件规则校验并拿到插件指导
    const [longRes] = await host.rootCtx.tools.executeBatch(
      [
        {
          callId: 'c-long',
          name: 'play_join_world',
          arguments: { offerId: offer1, username: 'A'.repeat(33) },
        },
      ],
      makeCtx,
      scope.ctx,
    );
    assert.strictEqual(longRes.isError, false);
    assert.ok(longRes.content.includes('原因：username-invalid'), longRes.content);
    assert.ok(longRes.content.includes('只能3到16位字母数字下划线（自定义规则）'), longRes.content);
    assert.strictEqual(joinedCalls.length, 0);

    // 3. 人类账号保留名（大小写不敏感）被拒且不回显保留名
    const [resCollide] = await host.rootCtx.tools.executeBatch(
      [{ callId: 'c-res', name: 'play_join_world', arguments: { offerId: offer1, username: 'sensei' } }],
      makeCtx,
      scope.ctx,
    );
    assert.ok(resCollide.content.includes('原因：username-invalid'), resCollide.content);
    assert.ok(!resCollide.content.toLowerCase().includes('sensei'), resCollide.content);
    assert.strictEqual(joinedCalls.length, 0);

    // 4. 用合法自选名加入世界一
    const [joinOk] = await host.rootCtx.tools.executeBatch(
      [{ callId: 'c-ok', name: 'play_join_world', arguments: { offerId: offer1, username: 'Arona_1' } }],
      makeCtx,
      scope.ctx,
    );
    assert.ok(joinOk.content.includes('已加入世界'), joinOk.content);
    assert.strictEqual(joinedCalls.length, 1);

    // 5. 同世界再试改名（跨过冷却使 play_join_world 仍可见）-> already-in-world 且提示先 play_leave_world
    clock.advance(61_000);
    const [sameWorldRetry] = await host.rootCtx.tools.executeBatch(
      [{ callId: 'c-same', name: 'play_join_world', arguments: { offerId: offer1, username: 'Arona_2' } }],
      makeCtx,
      scope.ctx,
    );
    assert.ok(sameWorldRetry.content.includes('原因：already-in-world'), sameWorldRetry.content);
    assert.ok(sameWorldRetry.content.includes('play_leave_world'), sameWorldRetry.content);
    assert.ok(!sameWorldRetry.content.includes('replaceCurrent: true'), sameWorldRetry.content);

    // 6. 上报世界二并直接尝试加入 -> already-in-world 引导 replaceCurrent: true；且 play-situation 不回显角色名
    await host.control.dispatch('play.presence.report', {
      pluginId: 'wisp-plugin-fakegame',
      label: '世界二',
      address: { host: '198.51.100.11', port: 25565 },
    });
    const sit2 = await host.rootCtx.play.situationOf('ent-arona');
    const offer2 = sit2.offers.find((o) => o.label === '世界二').offerId;
    const [otherWorldTry] = await host.rootCtx.tools.executeBatch(
      [{ callId: 'c-other', name: 'play_join_world', arguments: { offerId: offer2 } }],
      makeCtx,
      scope.ctx,
    );
    assert.ok(otherWorldTry.content.includes('原因：already-in-world'), otherWorldTry.content);
    assert.ok(otherWorldTry.content.includes('replaceCurrent: true'), otherWorldTry.content);

    const playProvider = host.rootCtx.prompts
      .listContextProviders('main', scope.ctx)
      .find((p) => p.name === 'play-situation');
    const rendered = await playProvider.render(scope, makeCtx({ callId: 'c-ctx' }).trigger);
    assert.ok(typeof rendered === 'string');
    assert.ok(!rendered.includes('Arona_1'), 'play-situation 绝不得回显已保存的游戏用户名');
  } finally {
    await host.dispose();
    await rm(dataDir, { recursive: true, force: true });
  }
});

console.log('');
if (failures > 0) {
  console.error(failures + ' / ' + checks + ' 项失败');
  process.exit(1);
}
console.log(checks + ' 项通过');
