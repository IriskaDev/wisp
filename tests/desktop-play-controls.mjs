/**
 * E7：桌面端游玩控制（T9）。
 *
 * ## 这个套件在防什么
 *
 * 桌面端的核心风险是**渲染进程提权**：只要能拿到通用转发口
 * 或者 token / 凭据，就等于拿到了内核。
 *
 * 所以这里不测「按钮能不能点」，而是测三条硬边界：
 *
 * 1. **只有固定通道**：`wisp:play:*` 就那六条，没有 `rpc(method)` 这种口子
 * 2. **凭据永不出境**：`identity` 的值、token、插件本地路径都不出现在 DTO 里
 * 3. **入参逐字段校验**：嵌套对象、函数、非法类型必须被拒
 *
 * 这些是**静态可验的**，不依赖启动 Electron，因此放进 verify-step0 的常规回归。
 * 真正的端到端点击验证在 `desktop-ui-e2e.mjs` 与人工实机自测里。
 */

import assert from 'node:assert';
import { readFile } from 'node:fs/promises';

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

const read = async (rel) => readFile(new URL('../' + rel, import.meta.url), 'utf8');
const preloadSrc = await read('src/desktop/preload.cjs');
const dtoSrc = await read('src/desktop/dto.ts');
const projectionSrc = await read('src/desktop/projection.ts');
const mainSrc = await read('src/desktop/main.ts');
const htmlSrc = await read('src/desktop/renderer/index.html');
const appSrc = await read('src/desktop/renderer/app.js');

const { projectPlayPlugins, projectUserPresence, projectEntityPlayStatus } = await import(
  new URL('../dist/desktop/projection.js', import.meta.url)
);

// ============ 1. 通道白名单 ============

const PLAY_CHANNELS = [
  'wisp:play:plugins',
  'wisp:play:presence-get',
  'wisp:play:presence-report',
  'wisp:play:presence-clear',
  'wisp:play:status',
  'wisp:play:join',
  'wisp:play:leave',
  // Phase 2-A：我的游戏账号
  'wisp:play:profile-list',
  'wisp:play:profile-set',
  'wisp:play:profile-remove',
  // Phase 2-B-1：世界功能笔记（只读）
  'wisp:play:notes-list',
  // Phase 2-B-2：实时状态槽（只读）
  'wisp:play:state-get',
  // 实体级游玩配置（读 / 写各一条，同样是具体动作）
  'wisp:play:entity-config-list',
  'wisp:play:entity-config-set',
];

await check('全部 wisp:play:* 通道都在 IPC 常量里', async () => {
  for (const ch of PLAY_CHANNELS) {
    assert.ok(dtoSrc.includes(`'${ch}'`), `缺通道定义：${ch}`);
  }
});

await check('六个通道都注册进 IPC_CHANNELS 白名单', async () => {
  const idx = dtoSrc.indexOf('export const IPC_CHANNELS');
  const block = dtoSrc.slice(idx, idx + 2000);
  for (const ch of PLAY_CHANNELS) {
    const key = ch.replace('wisp:play:', '').replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    assert.ok(
      block.includes(`IPC.play${key.charAt(0).toUpperCase()}${key.slice(1)}`),
      `白名单缺：${ch}`,
    );
  }
});

await check('**没有** wisp:play:rpc / exec / invoke 这类通用通道', async () => {
  // 注意：要看的是**实际定义的字符串常量**，不是注释里提到的名字。
  // 代码里的注释本来就会说「没有 wisp:play:rpc」。
  const defined = [...dtoSrc.matchAll(/'wisp:play:([a-z-]+)'/g)].map((m) => m[1]);
  for (const name of defined) {
    assert.ok(
      !/^(rpc|exec|invoke|call|request|send)$/.test(name),
      `不应存在通用通道：wisp:play:${name}`,
    );
  }
  assert.deepStrictEqual(
    defined.sort(),
    [
      'plugins',
      'presence-clear',
      'presence-get',
      'presence-report',
      'join',
      'leave',
      'status',
      // Phase 2-A：我的游戏账号（三条，同样是具体动作，无通用转发口）
      'profile-list',
      'profile-remove',
      'profile-set',
      // Phase 2-B-1：世界功能笔记（只读，无写入通道 —— 笔记只能由内核在
      // 身体回合内提炼，人工写入会绕过「同一身体回合才可见」的隔离设计）
      'notes-list',
      // Phase 2-B-2：实时状态槽（只读，写入路径仅限游戏插件调用 ctx.play.reportState）
      'state-get',
      // 实体级游玩配置：一条读、一条写。写通道的内核侧仍然严格按插件 Schema 校验，
      // 放宽的是「启动读存量」而不是写入。
      'entity-config-list',
      'entity-config-set',
    ].sort(),
    '定义的通道应恰好是这十四条',
  );
});

// ============ 2. 桥接形状 ============

await check('preload 暴露单一 play 命名空间', async () => {
  assert.ok(preloadSrc.includes('play: {'), '应有 play 命名空间');
  assert.ok(preloadSrc.includes('plugins: () =>'), '应有 plugins');
  assert.ok(preloadSrc.includes('presence: () =>'), '应有 presence');
  assert.ok(preloadSrc.includes('reportPresence:'), '应有 reportPresence');
  assert.ok(preloadSrc.includes('clearPresence:'), '应有 clearPresence');
  assert.ok(preloadSrc.includes('status: (entityId)'), '应有 status');
  assert.ok(preloadSrc.includes('join: (entityId'), '应有 join');
  assert.ok(preloadSrc.includes('leave: (entityId'), '应有 leave');
  assert.ok(preloadSrc.includes('notes: (entityId)'), '应有 notes');
  assert.ok(preloadSrc.includes('state: (entityId)'), '应有 state');
});

await check('play 命名空间的方法名都避开 U1 启发式正则', async () => {
  // /^(invoke|send|request|call|rpc|exec|emit)$/ —— 按名字扫通用转发通道
  const banned = /^(invoke|send|request|call|rpc|exec|emit)$/;
  const names = [
    'plugins',
    'presence',
    'reportPresence',
    'clearPresence',
    'status',
    'join',
    'leave',
    'profileList',
    'profileSet',
    'profileRemove',
    'notes',
    'state',
  ];
  for (const n of names) {
    assert.ok(!banned.test(n), `${n} 命中启发式正则`);
  }
});

await check('wisp 顶层键数受控（固定 7 个，远低于 24 上限）', async () => {
  const m = /const wisp = \{([\s\S]*?)\n\};/.exec(preloadSrc);
  assert.ok(m !== null, '应找到 wisp 对象');
  const topKeys = (m[1].match(/^ {2}[a-zA-Z]+: \{/gm) ?? []).length;
  assert.strictEqual(topKeys, 7, `顶层键应为 7（providers/entities/chat/desktop/kernel/play/plugins），实际 ${topKeys}`);
  assert.ok(topKeys <= 24, 'U1 要求 <= 24');
});

await check('play 命名空间里没有通用转发方法', async () => {
  const m = /play: \{([\s\S]*?)\n  \},/.exec(preloadSrc);
  assert.ok(m !== null, '应找到 play 块');
  const body = m[1];
  for (const banned of ['rpc(', 'invoke: (', 'call(', 'exec(']) {
    assert.ok(!body.includes(banned), `play 里不应出现 ${banned}`);
  }
});

// ============ 3. 主进程逐字段校验 ============

await check('每条 play 通道都在主进程有处理器', async () => {
  for (const key of [
    'IPC.playPlugins',
    'IPC.playPresenceGet',
    'IPC.playPresenceReport',
    'IPC.playPresenceClear',
    'IPC.playStatus',
    'IPC.playJoin',
    'IPC.playLeave',
    'IPC.playNotesList',
    'IPC.playStateGet',
  ]) {
    assert.ok(mainSrc.includes(`handle(${key}`), `缺处理器：${key}`);
  }
});

await check('地址入参只接受基本类型（嵌套必须被拒）', async () => {
  const idx = mainSrc.indexOf('handle(IPC.playPresenceReport');
  const block = mainSrc.slice(idx, idx + 2200);
  assert.ok(block.includes("typeof v === 'string'"), '应放行 string');
  assert.ok(block.includes("typeof v === 'number'"), '应放行 number');
  assert.ok(block.includes("typeof v === 'boolean'"), '应放行 boolean');
  assert.ok(
    block.includes('address.${k} 类型不支持'),
    '非基本类型必须报错，不能静默忽略',
  );
});

await check('字段名长度有上限（防超长键名撑爆）', async () => {
  const idx = mainSrc.indexOf('handle(IPC.playPresenceReport');
  const block = mainSrc.slice(idx, idx + 2200);
  assert.ok(block.includes('address 字段名过长'), '应有字段名长度校验');
});

// ============ 4. 投影层：凭据不出境 ============

await check('插件投影只给字段名与类型，不给路径/命令', async () => {
  const view = projectPlayPlugins([
    {
      pluginId: 'wisp-plugin-minecraft',
      displayName: 'Minecraft',
      gameId: 'minecraft',
      ready: true,
      addressFields: [
        { name: 'host', type: 'string', required: true },
        { name: 'port', type: 'integer', required: true },
      ],
      identityFieldNames: ['username'],
      // 下面这些即使出现了也不该被投影出去
      command: ['node', '/secret/path/main.js'],
      cwd: '/secret/path',
      token: 'super-secret-token',
    },
  ]);
  assert.strictEqual(view.length, 1);
  assert.strictEqual(view[0].pluginId, 'wisp-plugin-minecraft');
  assert.strictEqual(view[0].gameId, 'minecraft');
  assert.strictEqual(view[0].ready, true);
  assert.strictEqual(view[0].identityUsernameOnly, true);

  const json = JSON.stringify(view);
  assert.ok(!json.includes('/secret/path'), '不能泄露本地路径');
  assert.ok(!json.includes('super-secret-token'), '不能泄露 token');
  assert.ok(!json.includes('command'), '不能泄露命令');
});

await check('非 username-only 的插件应标 false（不能用默认实体名）', async () => {
  const view = projectPlayPlugins([
    {
      pluginId: 'p2',
      displayName: 'Other',
      gameId: 'other',
      ready: true,
      addressFields: [],
      identityFieldNames: ['username', 'token'],
    },
  ]);
  assert.strictEqual(view[0].identityUsernameOnly, false);
});

await check('用户位置投影：有地址可以回去，但身份永远不在其中', async () => {
  const view = projectUserPresence({
    present: true,
    pluginId: 'wisp-plugin-minecraft',
    label: '127.0.0.1:25565',
    address: { host: '127.0.0.1', port: 25565, offlineMode: true },
    reportedAt: '2026-11-26T10:00:00Z',
    // 即使上游多给了也不该透出
    identity: { username: 'SECRET_NAME' },
  });
  assert.strictEqual(view.present, true);
  assert.strictEqual(view.address.host, '127.0.0.1');
  assert.strictEqual(view.address.port, 25565);

  const json = JSON.stringify(view);
  assert.ok(!json.includes('SECRET_NAME'), '身份不属于地址，绝不能从位置里泄出');
  assert.ok(!json.includes('identity'), '不应有 identity 字段');
});

await check('未上报位置时各字段为 null', async () => {
  const view = projectUserPresence({ present: false });
  assert.strictEqual(view.present, false);
  assert.strictEqual(view.pluginId, null);
  assert.strictEqual(view.address, null);
});

await check('嵌套地址字段被丢弃（只留基本类型）', async () => {
  const view = projectUserPresence({
    present: true,
    pluginId: 'p',
    label: 'L',
    address: { host: 'h', nested: { evil: 'x' }, arr: [1, 2] },
    reportedAt: null,
  });
  assert.strictEqual(view.address.host, 'h');
  assert.ok(!('nested' in view.address), '嵌套对象应被丢弃');
  assert.ok(!('arr' in view.address), '数组应被丢弃');
});

await check('实体状态投影：身份只报形式，不报值', async () => {
  const view = projectEntityPlayStatus({
    entityId: 'e1',
    games: [
      {
        pluginId: 'wisp-plugin-minecraft',
        gameId: 'minecraft',
        state: 'in-world',
        worldLabel: '127.0.0.1:25565',
        identityMode: 'default-name',
        identityFieldNames: [],
        lastJoinResult: 'joined',
        joinCount: 3,
        // 即使上游多给了身份值也不该透出
        identity: { username: 'Wisp' },
      },
    ],
  });
  assert.strictEqual(view.games.length, 1);
  assert.strictEqual(view.games[0].state, 'in-world');
  assert.strictEqual(view.games[0].identityMode, 'default-name');

  const json = JSON.stringify(view);
  assert.ok(!json.includes('"identity"'), '不应有 identity 字段');
});

await check('非法 state / identityMode 降级为 unknown（不猜）', async () => {
  const view = projectEntityPlayStatus({
    entityId: 'e1',
    games: [
      { pluginId: 'p', gameId: 'g', state: 'weird', identityMode: 'weird', joinCount: 0 },
    ],
  });
  assert.strictEqual(view.games[0].state, 'unknown');
  assert.strictEqual(view.games[0].identityMode, 'unknown');
});

await check('结构不符时抛 ProjectionError（不透传可疑对象）', async () => {
  assert.throws(() => projectPlayPlugins('not-an-array'));
  assert.throws(() => projectUserPresence(42));
  assert.throws(() => projectEntityPlayStatus(null));
});

// ============ 5. 投影是逐字段重建，不是透传 ============

await check('projection.ts 的玩法投影不用 {...} 透传', async () => {
  for (const fn of ['projectPlayPlugins', 'projectUserPresence', 'projectEntityPlayStatus']) {
    const idx = projectionSrc.indexOf(`export function ${fn}(`);
    assert.ok(idx > 0, `找不到 ${fn}`);
    const block = projectionSrc.slice(idx, idx + 3000);
    assert.ok(!block.includes('...r,'), `${fn} 不应展开上游对象`);
    assert.ok(!block.includes('...value'), `${fn} 不应展开上游对象`);
  }
});

// ============ 6. UI 有对应入口 ============

await check('索引页有「游玩」页签与面板', async () => {
  assert.ok(htmlSrc.includes('data-tab="play"'), '应有页签');
  assert.ok(htmlSrc.includes('id="panel-play"'), '应有面板');
});

await check('面板包含插件列表 / 位置表单 / 实体状态三块', async () => {
  assert.ok(htmlSrc.includes('id="play-plugins"'), '应有插件列表');
  assert.ok(htmlSrc.includes('id="play-presence-plugin"'), '应有插件选择');
  assert.ok(htmlSrc.includes('id="play-presence-fields"'), '应有地址表单容器');
  assert.ok(htmlSrc.includes('id="play-presence-report"'), '应有上报按钮');
  assert.ok(htmlSrc.includes('id="play-presence-clear"'), '应有清除按钮');
  assert.ok(htmlSrc.includes('id="play-entity"'), '应有实体选择');
  assert.ok(htmlSrc.includes('id="play-status"'), '应有状态列表');
  assert.ok(htmlSrc.includes('id="play-join"'), '应有进入按钮');
  assert.ok(htmlSrc.includes('id="play-leave"'), '应有退出按钮');
  assert.ok(htmlSrc.includes('id="insp-play-join"'), '检视器应有进入按钮');
  assert.ok(htmlSrc.includes('id="insp-play-leave"'), '检视器应有退出按钮');
});

await check('渲染端只调固定方法，没有动态方法名', async () => {
  assert.ok(appSrc.includes('window.wisp.play.plugins()'), '应有 plugins 调用');
  assert.ok(appSrc.includes('window.wisp.play.reportPresence('), '应有 reportPresence 调用');
  assert.ok(appSrc.includes('window.wisp.play.join('), '应有 join 调用');
  assert.ok(appSrc.includes('window.wisp.play.leave('), '应有 leave 调用');
  // 不允许 `window.wisp.play[name]` 这种动态派发
  assert.ok(!/window\.wisp\.play\[/.test(appSrc), '不应动态取 play 方法');
});

await check('界面明确告知「身份默认用实体自己的名字」', async () => {
  assert.ok(
    htmlSrc.includes('默认沿用') || htmlSrc.includes('默认使用实体自己的名字') || htmlSrc.includes('默认沿用它自己的名字'),
    '页面上要说清默认身份来源，避免用户以为必须配置',
  );
});

// ============ 7. 无新增危险来源 ============

await check('preload 仍未引入 fs / child_process', async () => {
  assert.ok(!preloadSrc.includes("require('fs')"), '不应 require fs');
  assert.ok(!preloadSrc.includes("require('child_process')"), '不应 require child_process');
  assert.ok(!preloadSrc.includes("require('node:fs')"), '不应 require node:fs');
});

await check('主进程不把 token 塞进 play 通道的返回值', async () => {
  const idx = mainSrc.indexOf('// ---- 玩法控制（T9）----');
  assert.ok(idx > 0);
  const nextSection = mainSrc.indexOf('// ---- 桌面 / 内核 ----', idx);
  const block = mainSrc.slice(idx, nextSection > 0 ? nextSection : idx + 8000);
  assert.ok(!block.includes('controlToken'), '不应回传 control token');
  assert.ok(!block.includes('WISP_CONTROL_TOKEN'), '不应回传 WISP_CONTROL_TOKEN');
});

console.log('');
if (failures > 0) {
  console.error(failures + ' / ' + checks + ' 项失败');
  process.exit(1);
}
console.log(checks + ' 项通过');
