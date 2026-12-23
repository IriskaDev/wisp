/**
 * 回归测试（E10）：陪伴空间游玩状态同步 + 存档汇总字段。
 *
 * 覆盖一次实机联调（Minecraft）暴露的问题：伙伴已经真的进游戏了、磁盘
 * 存档也写全了，但陪伴空间右侧检视器「游玩」页签还停在
 * 「这位伙伴还没进过任何世界」，对话顶栏 `#chat-playbar` 不出现、
 * 左栏微标也不切换。
 *
 * 分成两大块，失败时能直接定位是哪一层错了：
 *
 *   A. **`buildPlayStatus` 运行时单元**（直接 import `dist/desktop/projection.js`）
 *      —— 上游 `play.saves.list` **不含** `joinCount` / `lastJoinResult`，
 *      它们只在 `play.inspect` 返回的 `detail.worlds[]` 里。旧实现读顶层
 *      `rec['joinCount']`，所以这两个值恒为 `0` / `null`；
 *      `worldLabel` 也只在**用户位置未过期**时才取得到，用户位置一过期
 *      （4 小时）或手动清除，仍在世界里的伙伴就丢了世界名。
 *
 *   B. **渲染层隔离 vm DOM 集成**（按 E8 / E9 同款模式加载
 *      `ui-core.js` + `view-companions.js` + `app.js`）
 *      —— 6 处刷新断口：发完消息不刷、点「游玩」页签不刷、点顶栏刷新
 *      不刷、`loadEntities()` 走到「已选中仍在列表里」分支不刷、
 *      `entityPlayMap` 没有订阅、离开视图没有停表钩子。
 *
 * 断言都刻意写成「行为级」而不是「源码字符串级」：`E7` 已经负责静态审计，
 * 这里要证明的是**跑起来真的会更新**。
 */

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import vm from 'node:vm';

import { projectEntityPlayStatus } from '../dist/desktop/projection.js';
import * as projectionModule from '../dist/desktop/projection.js';
import { repoRoot } from './lib/harness.mjs';

/**
 * `buildPlayStatus` 目前住在 `main.ts` 私有副本里（本次修复要迁到 projection.ts）。
 *
 * 这里**不**用静态 import：那样「导出还不存在」会让整个套件在模块加载期
 * 直接崩掉，A/B 两块的其它断言一条都跑不到，先红证据也没法逐条给出。
 * 取不到时退化成「调用即抛错」，失败信息仍然指向根因。
 */
const buildPlayStatus =
  typeof projectionModule.buildPlayStatus === 'function'
    ? projectionModule.buildPlayStatus
    : () => {
        throw new Error(
          'projection.ts 未导出 buildPlayStatus —— 它应该从 main.ts 迁出来，' +
            '否则纯 Node 里无法实测（且会与 main.ts 的私有副本漂移）',
        );
      };

const projectionSrc = await readFile(join(repoRoot, 'src/desktop/projection.ts'), 'utf8');
const mainSrc = await readFile(join(repoRoot, 'src/desktop/main.ts'), 'utf8');

async function readDistRenderer(name) {
  const fullPath = join(repoRoot, 'dist/desktop/renderer', name);
  try {
    return await readFile(fullPath, 'utf8');
  } catch (err) {
    throw new Error(`缺少构建产物 ${fullPath}，请先运行 npm run build（${String(err)}）`);
  }
}

const uiCoreSrc = await readDistRenderer('ui-core.js');
const viewCompanionsSrc = await readDistRenderer('view-companions.js');
const appSrc = await readDistRenderer('app.js');
/**
 * 真实的 `index.html` 源。
 *
 * 假 DOM 的节点清单从这里抽，而不是手写：手写清单会掩盖「HTML 漏了某个 id」，
 * 而渲染层对 `maybeById` 拿不到的节点是静默跳过的。
 */
const realHtmlSrc = await readFile(join(repoRoot, 'src/desktop/renderer/index.html'), 'utf8');

let checks = 0;
let failures = 0;

/** 所有已启动沙箱的定时器清单，供收尾时统一清理（见 bootRenderer 内注释）。 */
const LIVE_SANDBOXES = [];

function cleanupAllSandboxes() {
  for (const entry of LIVE_SANDBOXES) {
    for (const handle of entry.timers.slice()) {
      clearTimeout(handle);
    }
    entry.timers.length = 0;
  }
  LIVE_SANDBOXES.length = 0;
}

async function check(name, fn) {
  checks += 1;
  try {
    await fn();
    console.log('  PASS ' + name);
  } catch (err) {
    failures += 1;
    console.log('  FAIL ' + name + ': ' + (err instanceof Error ? err.message : String(err)));
  } finally {
    // 每个用例都收掉自己起的定时器：否则上一条的轮询会串到下一条的断言里，
    // 也可能让进程迟迟不退出。
    cleanupAllSandboxes();
  }
}

// ---------------------------------------------------------------------------
// A. buildPlayStatus 运行时单元
// ---------------------------------------------------------------------------

/**
 * 构造 `play.saves.list` + `play.inspect` 拼起来的输入。
 *
 * 形态严格照主进程 `IPC.playStatus` 的拼法：把 `saves.list` 的每一项展开，
 * 再把 `play.inspect` 的返回值塞进 `detail`。
 *
 * 关键：`saves.list` 那一层**没有** `joinCount` / `lastJoinResult`
 * （见 `src/play/control.ts` 的 `play.saves.list` handler），
 * 它们在 `detail.worlds[]` 里。
 */
function makeSaves(overrides = {}) {
  const detail = {
    found: true,
    corrupt: false,
    saveKey: 'p-61d578a00707113c',
    pluginId: 'wisp-plugin-minecraft',
    gameId: 'minecraft',
    revision: 5,
    current: { state: 'in-world', worldKey: 'wk-aaaabbbbcccc', bodyId: 'b1', since: '2026-11-27T19:40:00Z' },
    policy: {},
    identityInfo: { present: false, keyCount: 0, keys: [], secretRefCount: 0 },
    worlds: [
      {
        worldKey: 'wk-aaaabbbbcccc',
        label: 'wisp-plugin-minecraft',
        addressDigest: 'wk-aaaabbbbcccc',
        origin: 'user-presence',
        joinCount: 2,
        failStreak: 0,
        lastJoinResult: 'joined',
      },
    ],
    historyCount: 8,
    ...(overrides.detail || {}),
  };
  return {
    saves: [
      {
        saveKey: 'p-61d578a00707113c',
        pluginId: 'wisp-plugin-minecraft',
        gameId: 'minecraft',
        revision: 5,
        currentState: 'in-world',
        worldCount: 1,
        detail,
      },
    ],
  };
}

const noPresence = { present: false, pluginId: null, label: null, address: null, reportedAt: null };

console.log('=== E10 · 陪伴空间游玩状态同步与存档汇总字段回归 ===');

await check('buildPlayStatus 从 detail.worlds[] 汇总 joinCount（而非读顶层）', async () => {
  const games = buildPlayStatus(makeSaves(), noPresence, 'entity-a');
  assert.strictEqual(games.length, 1, '应输出一个游戏条目');
  assert.strictEqual(
    games[0].joinCount,
    2,
    `joinCount 必须从 detail.worlds[] 累加得来（存档实值为 2）；` +
      `读顶层 rec['joinCount'] 会恒得 0。实际 ${JSON.stringify(games[0].joinCount)}`,
  );
});

await check('buildPlayStatus 从 detail.worlds[] 取 lastJoinResult（当前世界优先）', async () => {
  const games = buildPlayStatus(makeSaves(), noPresence, 'entity-a');
  assert.strictEqual(
    games[0].lastJoinResult,
    'joined',
    `lastJoinResult 应取当前 worldKey 命中项的 joined；` +
      `读顶层 rec['lastJoinResult'] 会恒得 null。实际 ${JSON.stringify(games[0].lastJoinResult)}`,
  );
});

await check('buildPlayStatus 跨世界累加 joinCount，且当前世界优先取 lastJoinResult', async () => {
  const saves = {
    saves: [
      {
        saveKey: 'p-2',
        pluginId: 'wisp-plugin-minecraft',
        gameId: 'minecraft',
        revision: 9,
        currentState: 'in-world',
        worldCount: 3,
        detail: {
          found: true,
          saveKey: 'p-2',
          pluginId: 'wisp-plugin-minecraft',
          gameId: 'minecraft',
          revision: 9,
          current: { state: 'in-world', worldKey: 'wk-b', bodyId: 'b1', since: 'x' },
          identityInfo: { present: false, keyCount: 0, keys: [], secretRefCount: 0 },
          worlds: [
            { worldKey: 'wk-a', label: '世界甲', joinCount: 3, lastJoinResult: 'joined' },
            { worldKey: 'wk-b', label: '世界乙', joinCount: 4, lastJoinResult: 'refused' },
            { worldKey: 'wk-c', label: '世界丙', joinCount: 1, lastJoinResult: 'cooldown' },
          ],
        },
      },
    ],
  };
  const games = buildPlayStatus(saves, noPresence, 'entity-a');
  assert.strictEqual(games[0].joinCount, 8, `跨世界应累加为 8，实际 ${JSON.stringify(games[0].joinCount)}`);
  assert.strictEqual(
    games[0].lastJoinResult,
    'refused',
    'lastJoinResult 应取当前 worldKey（wk-b）那一项，而不是列表末项或顶层',
  );
});

await check('buildPlayStatus 在用户位置缺失时仍从存档解析 worldLabel', async () => {
  // 这是实机最要命的一条：用户位置可能 4 小时过期或被手动清除，
  // 但伙伴还在世界里，界面不该因此显示「正在 游戏 里」。
  const games = buildPlayStatus(makeSaves(), noPresence, 'entity-a');
  assert.strictEqual(games[0].state, 'in-world', '前置：状态应为 in-world');
  assert.strictEqual(
    games[0].worldLabel,
    'wisp-plugin-minecraft',
    `用户位置为空时必须回退到 detail.worlds[] 里 worldKey 命中项的 label；` +
      `旧实现只在 presence 命中时取 label，这里会得 null。实际 ${JSON.stringify(games[0].worldLabel)}`,
  );
});

await check('buildPlayStatus 在 presence 为 null / present:false 两种形态下都不崩且正确', async () => {
  for (const presence of [null, { present: false }, { present: false, current: null }]) {
    const games = buildPlayStatus(makeSaves(), presence, 'entity-a');
    assert.strictEqual(games[0].worldLabel, 'wisp-plugin-minecraft', `presence=${JSON.stringify(presence)} 时应仍解析出世界名`);
    assert.strictEqual(games[0].joinCount, 2);
  }
});

await check('buildPlayStatus 在 idle 时 worldLabel 为 null（dto 契约）', async () => {
  const saves = makeSaves({
    detail: {
      current: { state: 'idle' },
    },
  });
  saves.saves[0].currentState = 'idle';
  const games = buildPlayStatus(saves, { present: true, current: { pluginId: 'wisp-plugin-minecraft', label: '用户所在世界' } }, 'entity-a');
  assert.strictEqual(games[0].state, 'idle');
  assert.strictEqual(
    games[0].worldLabel,
    null,
    `idle 时 worldLabel 必须为 null（dto.ts 契约写明「idle 时 null」），实际 ${JSON.stringify(games[0].worldLabel)}`,
  );
});

await check('buildPlayStatus 的 joining 状态也给 worldLabel 与 is-playing 语义', async () => {
  const saves = makeSaves();
  saves.saves[0].currentState = 'joining';
  saves.saves[0].detail.current = { state: 'joining', worldKey: 'wk-aaaabbbbcccc', bodyId: null, since: 'x' };
  const games = buildPlayStatus(saves, noPresence, 'entity-a');
  assert.strictEqual(games[0].state, 'joining');
  assert.strictEqual(
    games[0].worldLabel,
    'wisp-plugin-minecraft',
    'joining 也算「正在前往某个世界」，应给出世界名而不是 null',
  );
});

await check('buildPlayStatus 绝不泄露 identity 实值 / 凭据 / 地址', async () => {
  const saves = makeSaves();
  // 刻意往每个可能的位置塞敏感值：上游真的会带这些东西。
  saves.saves[0].detail.identityInfo = {
    present: true,
    keyCount: 1,
    keys: ['username'],
    secretRefCount: 1,
  };
  saves.saves[0].detail.identity = {
    values: { username: 'SECRET-VALUE-token', token: 'SECRET-TOKEN-abc' },
    secretRefs: { password: 'SECRET-REF-xyz' },
  };
  saves.saves[0].detail.worlds[0].address = { host: 'SECRET-HOST.example.com', port: 25565 };
  saves.saves[0].detail.worlds[0].addressDigest = 'wk-aaaabbbbcccc';
  saves.saves[0].secretRefs = { password: 'SECRET-REF-xyz' };
  saves.saves[0].address = { host: 'SECRET-HOST.example.com' };

  const games = buildPlayStatus(saves, noPresence, 'entity-a');
  const serialized = JSON.stringify(games);
  for (const secret of ['SECRET-VALUE-token', 'SECRET-TOKEN-abc', 'SECRET-REF-xyz', 'SECRET-HOST.example.com']) {
    assert.ok(!serialized.includes(secret), `输出不得包含敏感实值 ${secret}，实际 ${serialized.slice(0, 300)}`);
  }
  // 身份只报形式：键名可以给，值不行
  assert.strictEqual(games[0].identityMode, 'configured', '配过身份应报 configured');
  assert.deepStrictEqual(games[0].identityFieldNames, ['username'], '只回键名');
});

await check('buildPlayStatus 对畸形输入不抛错（缺 detail / worlds 非数组 / 负数 joinCount）', async () => {
  const cases = [
    { saves: [{ pluginId: 'p1', gameId: 'g1', currentState: 'idle' }] },
    { saves: [{ pluginId: 'p1', gameId: 'g1', currentState: 'in-world', detail: { worlds: 'not-an-array' } }] },
    { saves: [{ pluginId: 'p1', gameId: 'g1', currentState: 'in-world', detail: { worlds: [{ joinCount: -5, lastJoinResult: 42 }] } }] },
    { saves: [null, 42, 'x'] },
    {},
  ];
  for (const input of cases) {
    const games = buildPlayStatus(input, noPresence, 'entity-a');
    assert.ok(Array.isArray(games), '任何畸形输入都必须返回数组而不是抛错');
    for (const g of games) {
      assert.ok(Number.isSafeInteger(g.joinCount) && g.joinCount >= 0, `joinCount 必须是非负安全整数，实际 ${JSON.stringify(g.joinCount)}`);
    }
  }
});

await check('projectEntityPlayStatus 与 buildPlayStatus 串起来仍是合法契约', async () => {
  const games = buildPlayStatus(makeSaves(), noPresence, 'entity-a');
  const view = projectEntityPlayStatus({ entityId: 'entity-a', games });
  assert.strictEqual(view.games.length, 1);
  assert.strictEqual(view.games[0].joinCount, 2);
  assert.strictEqual(view.games[0].lastJoinResult, 'joined');
  assert.strictEqual(view.games[0].worldLabel, 'wisp-plugin-minecraft');
});

await check('buildPlayStatus 认 play.presence.get 的真实形态（无 present 字段）', async () => {
  // 真实 RPC 返回的是 `{ current, presenceRevision, freshnessNote, expired }`，
  // **没有** `present` 布尔字段（见 src/play/control.ts 的 play.presence.get）。
  // 若只认 `present === true`，真实调用路径永远认为"没有位置"，
  // 存档里没有 label 时世界名就丢了。
  const saves = makeSaves();
  // 让存档那条世界记录没有 label —— 此时唯一的来源就是 presence
  saves.saves[0].detail.worlds[0].label = '';

  const realShape = {
    current: { pluginId: 'wisp-plugin-minecraft', label: '真实世界名', addressDigest: 'wk-aaaabbbbcccc' },
    presenceRevision: 3,
    freshnessNote: '3 分钟前上报',
    expired: false,
  };
  const games = buildPlayStatus(saves, realShape, 'entity-a');
  assert.strictEqual(
    games[0].worldLabel,
    '真实世界名',
    `必须认 { current: {...} } 形态（真实 RPC 形状）。实际 ${JSON.stringify(games[0].worldLabel)}`,
  );

  // current 为 null 时不能崩，也不能凭空造出世界名
  const expiredShape = { current: null, presenceRevision: 4, freshnessNote: null, expired: true };
  const games2 = buildPlayStatus(saves, expiredShape, 'entity-a');
  assert.strictEqual(games2[0].worldLabel, null, 'current 为 null（位置过期）时不应造出世界名');

  // 投影后的形态（present: true）仍要认
  const projectedShape = {
    present: true,
    pluginId: 'wisp-plugin-minecraft',
    label: '投影形态世界名',
    address: null,
    reportedAt: '2026-11-27T19:00:00Z',
  };
  const games3 = buildPlayStatus(saves, projectedShape, 'entity-a');
  assert.strictEqual(games3[0].worldLabel, '投影形态世界名', 'projectUserPresence() 的形态也要认');
});

await check('buildPlayStatus 的输出永远能被 projectEntityPlayStatus 接受（超长字段闭环）', async () => {
  // 这两个函数相邻、策略却相反：`buildPlayStatus` 宽松读上游，而
  // `projectEntityPlayStatus` 用 `asString(...,128)` / `asOptionalString(...,64)`
  // / `asArray(...,32)` **严格拒绝**。任一侧没对齐就会让**整条** play.status
  // 失败（主进程把它映射成 DESKTOP_PROTOCOL_ERROR），界面全空。
  //
  // 这条用例把「两者策略一致」变成可执行契约：不管输入多脏，闭环必须成立。
  const longStr = (n) => 'X'.repeat(n);

  const cases = [
    {
      name: '超长 worldLabel（200 字符）',
      saves: {
        saves: [
          {
            pluginId: 'wisp-plugin-minecraft',
            gameId: 'minecraft',
            currentState: 'in-world',
            detail: {
              current: { state: 'in-world', worldKey: 'wk-a' },
              worlds: [{ worldKey: 'wk-a', label: longStr(200), joinCount: 1, lastJoinResult: 'joined' }],
            },
          },
        ],
      },
      presence: { current: null },
    },
    {
      name: '超长 pluginId / gameId / lastJoinResult / 身份字段名',
      saves: {
        saves: [
          {
            pluginId: longStr(300),
            gameId: longStr(200),
            currentState: 'in-world',
            detail: {
              current: { state: 'in-world', worldKey: 'wk-a' },
              worlds: [{ worldKey: 'wk-a', label: 'ok', joinCount: 1, lastJoinResult: longStr(200) }],
              identityInfo: { present: true, keyCount: 5, keys: [longStr(200), longStr(120), 'a', 'b', 'c'] },
            },
          },
        ],
      },
      presence: { current: null },
    },
    {
      name: '53 份存档（超过 32 上限）',
      saves: {
        saves: Array.from({ length: 53 }, (_, i) => ({
          pluginId: 'plugin-' + String(i),
          gameId: 'g' + String(i),
          currentState: 'idle',
          detail: { current: { state: 'idle' }, worlds: [] },
        })),
      },
      presence: { current: null },
    },
    {
      name: 'worlds 超过 32 项',
      saves: {
        saves: [
          {
            pluginId: 'p',
            gameId: 'g',
            currentState: 'in-world',
            detail: {
              current: { state: 'in-world', worldKey: 'wk-0' },
              worlds: Array.from({ length: 60 }, (_, i) => ({
                worldKey: 'wk-' + String(i),
                label: 'w' + String(i),
                joinCount: 1,
                lastJoinResult: 'joined',
              })),
            },
          },
        ],
      },
      presence: { current: null },
    },
  ];

  for (const c of cases) {
    const games = buildPlayStatus(c.saves, c.presence, 'entity-a');
    // 闭环：输出必须合法
    let view;
    try {
      view = projectEntityPlayStatus({ entityId: 'entity-a', games });
    } catch (err) {
      const detail = err && err.detail ? String(err.detail) : String(err);
      assert.fail(`${c.name}：buildPlayStatus 的输出被投影拒绝（整条 play.status 会失败）—— ${detail}`);
    }
    assert.ok(Array.isArray(view.games), `${c.name}：投影应返回 games 数组`);
    // 截断而非丢失：超长 label 仍应有前缀内容
    for (const g of view.games) {
      assert.ok(
        g.worldLabel === null || [...g.worldLabel].length <= 128,
        `${c.name}：worldLabel 必须 <= 128 code points，实际 ${g.worldLabel === null ? 'null' : [...g.worldLabel].length}`,
      );
      assert.ok([...g.pluginId].length <= 128, `${c.name}：pluginId 必须 <= 128`);
      assert.ok([...g.gameId].length <= 64, `${c.name}：gameId 必须 <= 64`);
      for (const n of g.identityFieldNames) {
        assert.ok([...n].length <= 64, `${c.name}：identityFieldNames 项必须 <= 64`);
      }
    }
    assert.ok(view.games.length <= 32, `${c.name}：games 不得超过 32 项，实际 ${view.games.length}`);
  }
});

await check('presence.present:false 时不得用顶层 label 兜底（会显示失效世界名）', async () => {
  // 用户已经清除位置，但上游若把 label 留在顶层，界面不该再显示那个世界。
  const saves = makeSaves();
  saves.saves[0].detail.worlds[0].label = ''; // 逼它必须走 presence 兜底

  const stalePresence = {
    present: false,
    pluginId: 'wisp-plugin-minecraft',
    label: '残留世界名',
    address: null,
    reportedAt: null,
  };
  const games = buildPlayStatus(saves, stalePresence, 'entity-a');
  assert.strictEqual(
    games[0].worldLabel,
    null,
    `present:false 时 worldLabel 必须为 null，实际 ${JSON.stringify(games[0].worldLabel)}`,
  );

  // 变体：present 缺失但 current 为 null（内核真实形态下的"无位置"）
  const games2 = buildPlayStatus(saves, { current: null, label: '残留世界名' }, 'entity-a');
  assert.strictEqual(
    games2[0].worldLabel,
    null,
    `current 为 null 时也不得取顶层 label，实际 ${JSON.stringify(games2[0].worldLabel)}`,
  );
});

await check('leaving 状态有明确呈现且不丢 worldLabel', async () => {
  // `PlayCurrentState` 明确含 'leaving'（save-store.ts），旧实现把它降级成
  // `unknown` —— 用户点「退出世界」到真正落地之间，界面从「正在 X 里」
  // 直接跳到「状态未知」。
  const saves = makeSaves();
  saves.saves[0].currentState = 'leaving';
  saves.saves[0].detail.current = { state: 'leaving', worldKey: 'wk-aaaabbbbcccc', bodyId: 'b1', since: 'x' };
  const games = buildPlayStatus(saves, noPresence, 'entity-a');

  assert.strictEqual(
    games[0].state,
    'leaving',
    `leaving 应被保留而不是降级成 unknown，实际 ${JSON.stringify(games[0].state)}`,
  );
  assert.strictEqual(
    games[0].worldLabel,
    'wisp-plugin-minecraft',
    `退出途中仍应知道在离开哪个世界，实际 ${JSON.stringify(games[0].worldLabel)}`,
  );
  // 闭环：新增的枚举值也必须能通过投影
  const view = projectEntityPlayStatus({ entityId: 'entity-a', games });
  assert.strictEqual(view.games[0].state, 'leaving', '投影层必须放行 leaving');
});

await check('内核对 worlds 的「新条目在首部」语义未变（lastJoinResult 兜底的前提）', async () => {
  // `buildPlayStatus` 的 lastJoinResult 兜底取 worlds **首项**，依据是
  // `src/play/broker.ts:pushWorld()` 的 `[entry, ...rest]` —— 新世界插首部。
  // 这是个隐式契约：若将来有人把它改成 append，那条兜底会静默返回最旧的结果。
  // 这里把契约显式钉住，改动时会立刻红。
  const brokerSrc = await readFile(join(repoRoot, 'src/play/broker.ts'), 'utf8');
  const idx = brokerSrc.indexOf('function pushWorld(');
  assert.ok(idx >= 0, '找不到 pushWorld');
  const body = brokerSrc.slice(idx, idx + 600);
  assert.ok(
    /\[\s*entry\s*,\s*\.\.\.rest\s*\]/.test(body),
    'pushWorld 必须把新条目放在数组首部（`[entry, ...rest]`）—— ' +
      'buildPlayStatus 的 lastJoinResult 兜底依赖这条语义',
  );
  assert.ok(
    !/\[\.\.\.rest\s*,\s*entry\s*\]/.test(body),
    'pushWorld 不得改成 append —— 那会让「最近一条」取到最旧的结果',
  );
});

await check('main.ts 不再自带 buildPlayStatus 私有副本（已迁到 projection）', async () => {
  // 迁移到 projection 是为了能在纯 Node 里实测；两份副本并存会立刻漂移。
  assert.ok(
    /buildPlayStatus[\s\S]{0,80}from '\.\/projection\.js'/.test(mainSrc) ||
      /import\s*\{[^}]*buildPlayStatus[^}]*\}\s*from\s*'\.\/projection\.js'/.test(mainSrc),
    'main.ts 应从 ./projection.js 导入 buildPlayStatus',
  );
  assert.ok(
    !/^function buildPlayStatus\(/m.test(mainSrc),
    'main.ts 不应再保留 buildPlayStatus 的私有实现（否则两份会漂移）',
  );
  assert.ok(
    /export function buildPlayStatus\(/.test(projectionSrc),
    'projection.ts 应导出一份 buildPlayStatus',
  );
});

// ---------------------------------------------------------------------------
// B. 渲染层：隔离 vm DOM
// ---------------------------------------------------------------------------

function makeFakeDom() {
  const byId = new Map();
  /** `document.querySelectorAll('.insp-tab')` 之类要真能匹配到。 */
  const registry = [];

  class FakeClassList {
    constructor(node) {
      this._node = node;
    }
    _tokens() {
      return this._node.className ? this._node.className.split(/\s+/).filter(Boolean) : [];
    }
    add(...names) {
      const set = new Set(this._tokens());
      for (const n of names) if (n) set.add(n);
      this._node.className = [...set].join(' ');
    }
    remove(...names) {
      const set = new Set(this._tokens());
      for (const n of names) set.delete(n);
      this._node.className = [...set].join(' ');
    }
    toggle(name, force) {
      const set = new Set(this._tokens());
      const has = set.has(name);
      const next = force === undefined ? !has : Boolean(force);
      if (next) set.add(name);
      else set.delete(name);
      this._node.className = [...set].join(' ');
      return next;
    }
    contains(name) {
      return this._tokens().includes(name);
    }
  }

  class FakeNode {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this.id = '';
      this.className = '';
      this.title = '';
      this.value = '';
      this.disabled = false;
      this.children = [];
      this.attributes = new Map();
      this.listeners = new Map();
      this.parentNode = null;
      this._text = '';
      this._scrollTop = 0;
      this.classList = new FakeClassList(this);
      registry.push(this);
    }
    get firstChild() {
      return this.children[0] ?? null;
    }
    get childElementCount() {
      return this.children.length;
    }
    get options() {
      return this.children.filter((c) => c.tagName === 'OPTION');
    }
    get scrollHeight() {
      return this.children.length * 100;
    }
    get scrollTop() {
      return this._scrollTop;
    }
    set scrollTop(v) {
      this._scrollTop = Number(v) || 0;
    }
    get textContent() {
      if (this.children.length === 0) return this._text;
      return this._text + this.children.map((c) => c.textContent).join('');
    }
    set textContent(v) {
      this._text = String(v ?? '');
      this.children = [];
    }
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
      if (k === 'id') {
        this.id = String(v);
        byId.set(this.id, this);
      } else if (k === 'value') {
        this.value = String(v);
      }
    }
    getAttribute(k) {
      return this.attributes.has(k) ? this.attributes.get(k) : null;
    }
    appendChild(child) {
      this.children.push(child);
      if (child && typeof child === 'object') child.parentNode = this;
      if (this.tagName === 'SELECT' && child.tagName === 'OPTION' && this.value === '') {
        this.value = child.value;
      }
      return child;
    }
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) this.children.splice(idx, 1);
      if (child && typeof child === 'object') child.parentNode = null;
      return child;
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    removeEventListener(type, fn) {
      const list = this.listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    }
    dispatchEvent(event) {
      const list = this.listeners.get(event.type) || [];
      for (const fn of [...list]) fn.call(this, event);
      return true;
    }
    focus() {}
    select() {}
    querySelectorAll() {
      return [];
    }
    closest() {
      return null;
    }
  }

  /** 按选择器做**最小可用**匹配：只支持 `.class` / `[attr="v"]` / `#id` 与标签名。 */
  function matches(node, selector) {
    const sel = selector.trim();
    if (sel.startsWith('.')) {
      return String(node.className || '').split(/\s+/).includes(sel.slice(1));
    }
    if (sel.startsWith('#')) return node.id === sel.slice(1);
    const attrMatch = /^\[([a-zA-Z-]+)="([^"]*)"\]$/.exec(sel);
    if (attrMatch) return node.getAttribute(attrMatch[1]) === attrMatch[2];
    return node.tagName === sel.toUpperCase();
  }

  const documentElement = new FakeNode('html');
  const body = new FakeNode('body');
  const docListeners = new Map();

  const document = {
    readyState: 'complete',
    documentElement,
    body,
    visibilityState: 'visible',
    getElementById: (id) => {
      const hit = byId.get(id);
      if (hit) return hit;
      // **不自动创建**：源码里有 `wisp.byId(id)`（找不到就抛）与
      // `wisp.maybeById(id)`（找不到返回 null）两种用法，自动创建会让
      // `#insp-play-refresh` 这类"应该由 index.html 提供"的节点凭空存在 ——
      // 于是 HTML 漏掉了按钮，测试照样绿。
      return null;
    },
    createElement: (tag) => new FakeNode(tag),
    createElementNS: (_ns, tag) => new FakeNode(tag),
    createTextNode: (text) => {
      const n = new FakeNode('#text');
      n._text = String(text);
      return n;
    },
    querySelectorAll: (selector) => {
      const selectors = String(selector).split(',').map((s) => s.trim()).filter(Boolean);
      return registry.filter((node) => selectors.some((sel) => matches(node, sel)));
    },
    addEventListener: (type, fn) => {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener: () => {},
    execCommand: () => false,
  };

  /**
   * 预建 `index.html` 里已经存在的节点。
   *
   * **清单从真实 HTML 抽出来**，不是手写一张"我以为有哪些"的表：
   * 手写的清单会掩盖「HTML 里漏了某个 id」这类缺陷 ——
   * 渲染层用 `maybeById` 拿不到节点时会静默跳过，测试却以为节点在。
   * 现在若 HTML 没有 `#insp-play-refresh`，这里就不会建它，
   * 对应用例会如实失败。
   */
  const htmlIds = new Set();
  for (const m of realHtmlSrc.matchAll(/\sid="([^"]+)"/g)) {
    htmlIds.add(m[1]);
  }
  assert.ok(htmlIds.size > 0, 'index.html 应能抽出 id 清单');
  for (const id of htmlIds) {
    const node = new FakeNode(
      // 只对少数需要特殊语义（列表/下拉）的 id 用对应标签，其余用 div。
      id === 'chat-turns' || id === 'entity-list' || id === 'insp-play-list'
        ? 'ul'
        : id === 'chat-entity'
          ? 'select'
          : 'div',
    );
    node.id = id;
    byId.set(id, node);
  }

  /** 检视器页签与面板：HTML 里用 `data-insp` 标记，按真实标记建。 */
  const tabIds = [];
  for (const m of realHtmlSrc.matchAll(/<button[^>]*class="insp-tab[^"]*"[^>]*data-insp="([^"]+)"[^>]*>/g)) {
    tabIds.push(m[1]);
  }
  const panels = [];
  for (const m of realHtmlSrc.matchAll(/<div[^>]*class="insp-panel[^"]*"[^>]*data-insp-panel="([^"]+)"[^>]*>/g)) {
    panels.push(m[1]);
  }
  for (const name of tabIds) {
    const tab = new FakeNode('button');
    tab.className = 'insp-tab' + (name === 'profile' ? ' is-active' : '');
    tab.setAttribute('data-insp', name);
  }
  for (const name of panels) {
    const panel = new FakeNode('div');
    panel.className = 'insp-panel' + (name === 'profile' ? ' is-active' : '');
    panel.setAttribute('data-insp-panel', name);
  }

  return {
    document,
    byId,
    FakeNode,
    fireDoc: (type) => {
      for (const fn of docListeners.get(type) || []) fn({ type, target: document });
    },
  };
}

function flushMicrotasks(ms = 30) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const ok = (value) => ({ ok: true, value });
const fail = (code, message) => ({ ok: false, error: { code, message } });

/** 一个 `play.status` 视图：`games` 为空表示「没进过任何世界」。 */
function playStatusView(entityId, games) {
  return { entityId, games };
}

/**
 * 起一个装好三份渲染脚本的沙箱。
 *
 * `scenario.playStatus.mode`：
 *   - `'static'`：一直返回 `scenario.playStatus.value`
 *   - `'function'`：每次调用 `scenario.playStatus.get(entityId)`
 *
 * 记录 `play.calls`：每次 `play.status()` 的 `{ entityId, at }`，
 * 轮询与各触发链路的断言都靠它。
 */
async function bootRenderer(scenario = {}) {
  const { document, byId, fireDoc } = makeFakeDom();

  const storage = new Map();
  const playCalls = [];
  const stateListeners = [];
  const timers = [];
  /**
   * 所有起过的沙箱都要能在收尾时统一切掉。
   *
   * 轮询用例会真的排 4s 定时器；不清理的话 Node 会一直等到最后一个定时器
   * 触发才退出，套件看起来"卡住"（实测跑满 5 分钟被杀）。
   */
  LIVE_SANDBOXES.push({ timers });
  const control = {
    playStatus: scenario.playStatus || { mode: 'static', value: [] },
    lifecycle: scenario.lifecycle || 'ready',
    kernelHalted: false,
  };

  /**
   * 包一层 setTimeout。
   *
   * 两个作用：
   *   1. 把句柄收进 `timers`，便于断言「有没有真的停表」与收尾清理；
   *   2. **压缩长等待**：轮询间隔是 4s，四个启停用例真等要 ~20s，
   *      而本套件登记在 `tier: fast`。这里把 ≥1s 的延时按 1/40 缩放
   *      （100ms 下限），语义不变（仍是"延后执行"），只是把真实时间缩短。
   *      被压缩的只是**测试的等待**，产品里的 4s 常量没有被改，也没有为
   *      测试在生产代码里开后门。
   */
  const TIME_SCALE = 40;
  function trackedSetTimeout(fn, ms) {
    const realMs = Number(ms) || 0;
    const scaled = realMs >= 1000 ? Math.max(100, Math.round(realMs / TIME_SCALE)) : realMs;
    const handle = setTimeout(() => {
      const idx = timers.indexOf(handle);
      if (idx >= 0) timers.splice(idx, 1);
      fn();
    }, scaled);
    timers.push(handle);
    return handle;
  }
  function trackedClearTimeout(handle) {
    const idx = timers.indexOf(handle);
    if (idx >= 0) timers.splice(idx, 1);
    clearTimeout(handle);
  }

  const sandbox = {
    document,
    console,
    setTimeout: trackedSetTimeout,
    clearTimeout: trackedClearTimeout,
    requestAnimationFrame: (fn) => trackedSetTimeout(fn, 0),
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
    },
    matchMedia: () => ({ matches: false, addEventListener: () => {} }),
    navigator: {},
    TextEncoder,
    Event: class Event {
      constructor(type, opts) {
        this.type = type;
        this.cancelable = Boolean(opts && opts.cancelable);
        this.defaultPrevented = false;
        this.target = null;
      }
      preventDefault() {
        this.defaultPrevented = true;
      }
    },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  sandbox.wisp = {
    providers: {
      presets: async () => ok({ families: [] }),
      list: async () => ok({ providers: [{ id: 'prov-1', displayName: '深度求索 DeepSeek' }] }),
    },
    entities: {
      list: async () => {
        const list = scenario.entities || [
          {
            entityId: 'entity-a',
            displayName: '阿罗娜',
            status: 'active',
            configVersion: 1,
            fingerprint: 'sha256:abcdef0123456789',
            providerId: 'prov-1',
            modelId: 'deepseek-flash',
          },
        ];
        return ok({ entities: list, orphanIds: [] });
      },
      inspect: async (entityId) => {
        // 用例可以指定某个实体的 inspect 被卡住，用来观察「切人进行中」的界面。
        if (scenario.slowInspectFor === entityId && scenario.inspectGate) {
          await scenario.inspectGate.promise;
        }
        return ok({
          entity: {
            entityId,
            displayName: entityId === 'entity-b' ? '普拉娜' : '阿罗娜',
            status: 'active',
            configVersion: 1,
            fingerprint: 'sha256:abcdef0123456789',
            model: { providerId: 'prov-1', modelId: 'deepseek-flash' },
            persona: { identity: '我是阿罗娜', conduct: '先确认', speechStyle: '嗯' },
          },
        });
      },
      create: async () => ok({ entityId: 'entity-new' }),
    },
    chat: {
      say: async () => (scenario.say ? scenario.say() : ok({ state: 'started', started: true, queued: false })),
      recent: async (entityId) => ok({ entityId, turns: [] }),
    },
    desktop: {
      status: async () =>
        ok({
          lifecycle: control.lifecycle,
          canControl: true,
          dataDir: 'D:/tmp',
          kernel: { halted: control.kernelHalted, phase: 'running', pid: 1, bootId: 'b1', revision: 1 },
          error: null,
        }),
      restart: async () => ok(null),
      onState: (cb) => {
        stateListeners.push(cb);
        return () => {};
      },
    },
    kernel: { halt: async () => ok({}), resume: async () => ok({}) },
    play: {
      plugins: async () => ok({ plugins: [] }),
      presence: async () => ok({ present: false, pluginId: null, label: null, address: null, reportedAt: null }),
      reportPresence: async () => ok({}),
      clearPresence: async () => ok({}),
      status: async (entityId) => {
        playCalls.push({ entityId, at: Date.now() });
        const src = control.playStatus;
        if (src.mode === 'function') {
          const result = await src.get(entityId);
          return result;
        }
        return ok(playStatusView(entityId, src.value));
      },
      join: async (entityId, pluginId) => {
        if (typeof control.onJoin === 'function') return await control.onJoin(entityId, pluginId);
        return ok({ ok: true, pluginId: pluginId ?? 'wisp-plugin-minecraft', worldLabel: '测试世界' });
      },
      leave: async () => ok({ ok: true }),
    },
  };

  vm.createContext(sandbox);
  vm.runInContext(uiCoreSrc, sandbox, { filename: 'ui-core.js' });
  vm.runInContext(viewCompanionsSrc, sandbox, { filename: 'view-companions.js' });
  vm.runInContext(appSrc, sandbox, { filename: 'app.js' });
  await flushMicrotasks();

  return {
    sandbox,
    byId,
    document,
    playCalls,
    control,
    timers,
    fireDoc,
    pushState: (snapshot) => {
      for (const cb of stateListeners) cb(snapshot);
    },
    stateListenerCount: () => stateListeners.length,
  };
}

// ---- 渲染层辅助断言 ----

/** 检视器「游玩」列表的文本。 */
function inspPlayText(byId) {
  return byId.get('insp-play-list').textContent;
}

/** 左栏伙伴微标的 class（`.micro`）。 */
function microClass(byId) {
  const list = byId.get('entity-list');
  const found = [];
  (function walk(node) {
    for (const child of node.children) {
      if (String(child.className || '').split(/\s+/).includes('micro')) found.push(child);
      walk(child);
    }
  })(list);
  assert.ok(found.length > 0, '左栏应至少有一个 .micro 微标节点');
  return String(found[0].className || '');
}

const inWorldGames = [
  {
    pluginId: 'wisp-plugin-minecraft',
    gameId: 'minecraft',
    state: 'in-world',
    worldLabel: 'wisp-plugin-minecraft',
    identityMode: 'default-name',
    identityFieldNames: [],
    lastJoinResult: 'joined',
    joinCount: 2,
  },
];

const idleGames = [
  {
    pluginId: 'wisp-plugin-minecraft',
    gameId: 'minecraft',
    state: 'idle',
    worldLabel: null,
    identityMode: 'default-name',
    identityFieldNames: [],
    lastJoinResult: 'joined',
    joinCount: 2,
  },
];

// ---- Case A：初始空态与按钮禁用 ----

await check('Case A · 初始空态显示未进过世界，且退出世界按钮禁用', async () => {
  const { byId } = await bootRenderer({
    playStatus: { mode: 'static', value: [] },
  });
  await flushMicrotasks();

  assert.ok(
    inspPlayText(byId).includes('这位伙伴还没进过任何世界'),
    `空态文案应保留原文，实际 ${JSON.stringify(inspPlayText(byId))}`,
  );
  assert.strictEqual(
    byId.get('insp-play-join').disabled,
    false,
    '伙伴不在任何世界时，「让它进入世界」应可用',
  );
  assert.strictEqual(
    byId.get('insp-play-leave').disabled,
    true,
    '伙伴不在任何世界时，「让它退出世界」必须禁用（旧实现始终可点）',
  );
});

// ---- Case B：对话邀请后即时同步 ----

await check('Case B · 对话邀请成功后游玩态即时同步（列表/顶栏/左栏/按钮）', async () => {
  // 先空态，发完消息后后端切到 in-world —— 这正是 T9 的真实时序：
  // `chat.say` 要等内核把这一轮（含 join-world 动作）跑完才返回。
  let current = [];
  const { sandbox, byId } = await bootRenderer({
    playStatus: {
      mode: 'function',
      get: async (entityId) => ok(playStatusView(entityId, current)),
    },
  });
  await flushMicrotasks();

  assert.ok(inspPlayText(byId).includes('这位伙伴还没进过任何世界'), '前置：初始为空态');

  // 伙伴进世界了
  current = inWorldGames;

  const form = byId.get('chat-form');
  const input = byId.get('chat-input');
  input.value = '来玩 minecraft 呀';
  form.dispatchEvent(new sandbox.Event('submit', { cancelable: true }));
  await flushMicrotasks(80);

  assert.ok(
    inspPlayText(byId).includes('wisp-plugin-minecraft'),
    `发完消息后检视器「游玩」应立即更新，不该停在「还没进过任何世界」。实际 ${JSON.stringify(inspPlayText(byId))}`,
  );
  assert.ok(
    !String(byId.get('chat-playbar').className || '').includes('is-hidden'),
    '顶栏游玩条应取消 is-hidden',
  );
  assert.ok(
    String(byId.get('chat-playbar').textContent || '').includes('wisp-plugin-minecraft'),
    `顶栏应显示世界名，实际 ${JSON.stringify(byId.get('chat-playbar').textContent)}`,
  );
  assert.strictEqual(
    byId.get('insp-play-join').disabled,
    true,
    'in-world 时「让它进入世界」应禁用',
  );
  assert.strictEqual(
    byId.get('insp-play-leave').disabled,
    false,
    'in-world 时「让它退出世界」应可用',
  );
  assert.ok(
    microClass(byId).includes('is-playing'),
    `左栏微标应切为 is-playing，实际 ${JSON.stringify(microClass(byId))}`,
  );
});

// ---- Case C：检视器切页 + 跨视图 entityPlayMap ----

await check('Case C · 点「游玩」页签会主动刷新，且按钮随状态禁用', async () => {
  let current = inWorldGames;
  const { byId, playCalls, document } = await bootRenderer({
    playStatus: {
      mode: 'function',
      get: async (entityId) => ok(playStatusView(entityId, current)),
    },
  });
  await flushMicrotasks();

  // 后端在他处已变为 idle（例如游戏内死亡/掉线），但界面还没刷
  current = idleGames;
  const before = playCalls.length;

  // 页签节点由 bootRenderer 预置，经 `document.querySelectorAll('.insp-tab')` 绑定
  const playTabNode = document
    .querySelectorAll('.insp-tab')
    .find((n) => n.getAttribute('data-insp') === 'play');
  assert.ok(playTabNode, '应能拿到 data-insp="play" 的页签节点');
  playTabNode.dispatchEvent({ type: 'click', preventDefault() {} });
  await flushMicrotasks(80);

  assert.ok(
    playCalls.length > before,
    '点击「游玩」页签必须触发一次 play.status 拉取（旧实现只切样式）',
  );
  assert.ok(
    inspPlayText(byId).includes('不在任何世界'),
    `切页后应看到最新状态，实际 ${JSON.stringify(inspPlayText(byId))}`,
  );
  assert.strictEqual(
    byId.get('insp-play-join').disabled,
    false,
    'idle 时「让它进入世界」应恢复可用',
  );
  assert.strictEqual(
    byId.get('insp-play-leave').disabled,
    true,
    'idle 时「让它退出世界」应重新禁用',
  );
});

await check('Case C2 · 其它视图更新 entityPlayMap 时陪伴空间不需额外 RPC 即同步重绘', async () => {
  const { sandbox, byId, playCalls } = await bootRenderer({
    playStatus: { mode: 'static', value: [] },
  });
  await flushMicrotasks();

  assert.ok(inspPlayText(byId).includes('这位伙伴还没进过任何世界'), '前置：初始空态');
  const before = playCalls.length;

  // 模拟「世界」页 `loadStatus()` 写入共享 Store（它在别的进程内路径里做这件事）
  sandbox.__wisp.store.set('entityPlayMap', {
    'entity-a': playStatusView('entity-a', inWorldGames),
  });
  await flushMicrotasks(60);

  assert.strictEqual(
    playCalls.length,
    before,
    '消费 entityPlayMap 不该再发一次 RPC（单向数据流，避免双份请求与抖动）',
  );
  assert.ok(
    inspPlayText(byId).includes('wisp-plugin-minecraft'),
    `订阅 entityPlayMap 后应立即重绘，实际 ${JSON.stringify(inspPlayText(byId))}`,
  );
  assert.ok(
    microClass(byId).includes('is-playing'),
    `左栏微标也应同步，实际 ${JSON.stringify(microClass(byId))}`,
  );
});

// ---- Case D：四条手动刷新链路 ----

await check('Case D1 · #chat-refresh 同时刷新对话与游玩态', async () => {
  let current = [];
  const { byId, playCalls } = await bootRenderer({
    playStatus: { mode: 'function', get: async (e) => ok(playStatusView(e, current)) },
  });
  await flushMicrotasks();
  current = inWorldGames;
  const before = playCalls.length;

  byId.get('chat-refresh').dispatchEvent({ type: 'click', preventDefault() {} });
  await flushMicrotasks(60);

  assert.ok(playCalls.length > before, '#chat-refresh 必须触发 play.status（旧实现只刷对话）');
  assert.ok(
    inspPlayText(byId).includes('wisp-plugin-minecraft'),
    `顶栏刷新后游玩态应更新，实际 ${JSON.stringify(inspPlayText(byId))}`,
  );
});

await check('Case D2 · #insp-play-refresh 手动刷新并防连点', async () => {
  let current = [];
  const gate = deferred();
  let callCount = 0;
  const { byId } = await bootRenderer({
    playStatus: {
      mode: 'function',
      get: async (e) => {
        callCount += 1;
        if (callCount === 1) return ok(playStatusView(e, current));
        // 第二次（手动刷新）挂起，用来验证 disabled 锁
        await gate.promise;
        return ok(playStatusView(e, current));
      },
    },
  });
  await flushMicrotasks();
  current = inWorldGames;

  const refreshBtn = byId.get('insp-play-refresh');
  assert.ok(refreshBtn, 'index.html 应新增 #insp-play-refresh 手动刷新按钮');

  refreshBtn.dispatchEvent({ type: 'click', preventDefault() {} });
  await flushMicrotasks(20);
  assert.strictEqual(
    refreshBtn.disabled,
    true,
    '请求在飞时应禁用刷新按钮，防连点堆积',
  );

  // 关键：`disabled` 只是**视觉**约束。真浏览器里 disabled 的按钮点不动，
  // 但那条推理不该替代行为验证 —— 这里真的再点一次，确认没有多发请求。
  const callsWhileDisabled = callCount;
  refreshBtn.dispatchEvent({ type: 'click', preventDefault() {} });
  refreshBtn.dispatchEvent({ type: 'click', preventDefault() {} });
  await flushMicrotasks(20);
  assert.strictEqual(
    callCount,
    callsWhileDisabled,
    `禁用期间连点不得再发请求（点击前 ${callsWhileDisabled}，点击后 ${callCount}）`,
  );

  gate.resolve();
  await flushMicrotasks(80);
  assert.strictEqual(refreshBtn.disabled, false, '请求返回后应恢复可点');
  assert.ok(
    inspPlayText(byId).includes('wisp-plugin-minecraft'),
    `手动刷新后应更新，实际 ${JSON.stringify(inspPlayText(byId))}`,
  );
});

await check('Case D3 · loadEntities() 走到「已选中仍在列表里」分支也会补拉游玩态', async () => {
  // 这条覆盖两条真实链路：从「世界」页切回「陪伴」页（onEnter → loadEntities）
  // 与内核 ready 补拉（onKernelReady → loadEntities）。
  let current = [];
  const { sandbox, byId, playCalls } = await bootRenderer({
    playStatus: { mode: 'function', get: async (e) => ok(playStatusView(e, current)) },
  });
  await flushMicrotasks();
  assert.ok(sandbox.__wisp.companionsState.selectedId, '前置：应已自动选中第一个伙伴');

  current = inWorldGames;
  const before = playCalls.length;
  await sandbox.__wisp.views.companions.loadEntities();
  await flushMicrotasks(60);

  assert.ok(
    playCalls.length > before,
    '已选中且仍在列表里时，loadEntities 也必须补拉游玩态（旧实现直接跳过）',
  );
  assert.ok(
    inspPlayText(byId).includes('wisp-plugin-minecraft'),
    `补拉后检视器应更新，实际 ${JSON.stringify(inspPlayText(byId))}`,
  );
});

await check('Case D4 · 内核 ready 推送会经 onKernelReady 补拉游玩态', async () => {
  let current = [];
  const { byId, pushState, control } = await bootRenderer({
    lifecycle: 'starting',
    playStatus: { mode: 'function', get: async (e) => ok(playStatusView(e, current)) },
  });
  await flushMicrotasks();

  current = inWorldGames;
  control.lifecycle = 'ready';
  pushState({
    lifecycle: 'ready',
    canControl: true,
    dataDir: 'D:/tmp',
    kernel: { halted: false, phase: 'running', pid: 1, bootId: 'b1', revision: 1 },
    error: null,
  });
  await flushMicrotasks(120);

  assert.ok(
    inspPlayText(byId).includes('wisp-plugin-minecraft'),
    `内核就绪后应经既有 onKernelReady 链路补拉到游玩态，实际 ${JSON.stringify(inspPlayText(byId))}`,
  );
});

// ---- Case E：乱序回包防护 ----

await check('Case E · 慢响应不得覆盖切伙伴后的新状态', async () => {
  // 真实竞态：A 的 play.status 很慢，用户在它回来之前切到了 B。
  // 若没有请求序号守卫，A 的旧包会在切人之后落地，把 B 的界面刷成 A 的世界。
  const gateA = deferred();
  const { sandbox, byId } = await bootRenderer({
    entities: [
      {
        entityId: 'entity-a',
        displayName: '阿罗娜',
        status: 'active',
        configVersion: 1,
        fingerprint: 'sha256:abcdef0123456789',
        providerId: 'prov-1',
        modelId: 'deepseek-flash',
      },
      {
        entityId: 'entity-b',
        displayName: '普拉娜',
        status: 'active',
        configVersion: 1,
        fingerprint: 'sha256:abcdef0123456789',
        providerId: 'prov-1',
        modelId: 'deepseek-flash',
      },
    ],
    playStatus: {
      mode: 'function',
      get: async (entityId) => {
        if (entityId === 'entity-a') {
          // A 的响应挂起，模拟慢往返
          await gateA.promise;
          return ok(
            playStatusView(entityId, [
              { ...inWorldGames[0], worldLabel: 'STALE-WORLD-FROM-A' },
            ]),
          );
        }
        return ok(playStatusView(entityId, idleGames));
      },
    },
  });
  await flushMicrotasks();

  // 选中 A：它的 play.status 在飞且被卡住
  const selectA = sandbox.__wisp.views.companions.select('entity-a');
  await flushMicrotasks(20);

  // 用户切到 B。B 的请求立即返回 idle。
  await sandbox.__wisp.views.companions.select('entity-b');
  await flushMicrotasks(60);
  assert.ok(
    inspPlayText(byId).includes('不在任何世界'),
    `前置：B 的游玩态应已渲染为 idle，实际 ${JSON.stringify(inspPlayText(byId))}`,
  );

  // 现在放行 A 的旧响应 —— 它必须被序号挡掉
  gateA.resolve();
  await selectA;
  await flushMicrotasks(80);

  assert.ok(
    !inspPlayText(byId).includes('STALE-WORLD-FROM-A'),
    `切伙伴后 A 的旧回包不得写进 B 的界面，实际 ${JSON.stringify(inspPlayText(byId))}`,
  );
  assert.ok(
    inspPlayText(byId).includes('不在任何世界'),
    `B 的游玩态应保持 idle，实际 ${JSON.stringify(inspPlayText(byId))}`,
  );
  const bar = byId.get('chat-playbar');
  assert.ok(
    String(bar.className || '').includes('is-hidden'),
    `顶栏游玩条不得因为 A 的旧包冒出来，实际 ${JSON.stringify(bar.className)}`,
  );
});

await check('Case E2 · clearSelection 会作废在途请求（不让迟到的包写回）', async () => {
  const gate = deferred();
  const { sandbox, byId } = await bootRenderer({
    playStatus: {
      mode: 'function',
      get: async (entityId) => {
        await gate.promise;
        return ok(playStatusView(entityId, inWorldGames));
      },
    },
  });
  await flushMicrotasks();

  // 取消选择：此时应清掉游玩态并作废在途请求
  const select = byId.get('chat-entity');
  select.value = '';
  select.dispatchEvent({ type: 'change' });
  await flushMicrotasks(20);

  assert.ok(
    inspPlayText(byId).includes('这位伙伴还没进过任何世界'),
    '取消选择后游玩态应清空',
  );

  gate.resolve();
  await flushMicrotasks(80);
  assert.ok(
    inspPlayText(byId).includes('这位伙伴还没进过任何世界'),
    `取消选择后迟到的回包不得把状态写回来，实际 ${JSON.stringify(inspPlayText(byId))}`,
  );
});

await check('Case E3 · 连续快速切人时，先发出的旧 select 不得作废后发的那次', async () => {
  // 真实竞态（B 席实测）：点 A → 它的 entities.inspect 慢；用户不等就点了 B。
  // 若旧 select 在 inspect 返回后仍继续往下跑，它会发一次 A 的 play.status，
  // 那个请求内部递增全局序号，把 B 正在飞的请求作废 ——
  // 结果是选中 B、map 里却只有 A，B 的游玩页永远是空的。
  const gateInspectA = deferred();
  const { sandbox, byId, playCalls } = await bootRenderer({
    entities: [
      {
        entityId: 'entity-a',
        displayName: '阿罗娜',
        status: 'active',
        configVersion: 1,
        fingerprint: 'sha256:abcdef0123456789',
        providerId: 'prov-1',
        modelId: 'deepseek-flash',
      },
      {
        entityId: 'entity-b',
        displayName: '普拉娜',
        status: 'active',
        configVersion: 1,
        fingerprint: 'sha256:abcdef0123456789',
        providerId: 'prov-1',
        modelId: 'deepseek-flash',
      },
    ],
    slowInspectFor: 'entity-a',
    inspectGate: gateInspectA,
    playStatus: {
      mode: 'function',
      get: async (entityId) =>
        ok(
          playStatusView(
            entityId,
            entityId === 'entity-b' ? inWorldGames : idleGames,
          ),
        ),
    },
  });
  await flushMicrotasks();

  // 点 A（它的 inspect 被卡住），不等直接点 B
  const pendingA = sandbox.__wisp.views.companions.select('entity-a');
  await flushMicrotasks(20);
  await sandbox.__wisp.views.companions.select('entity-b');
  await flushMicrotasks(60);

  // 现在放行 A 的 inspect
  gateInspectA.resolve();
  await pendingA;
  await flushMicrotasks(120);

  const selected = sandbox.__wisp.companionsState.selectedId;
  assert.strictEqual(selected, 'entity-b', `选中应仍是 B，实际 ${JSON.stringify(selected)}`);

  // B 的游玩态必须在界面上，且 A 的状态不得出现在可见处
  assert.ok(
    inspPlayText(byId).includes('wisp-plugin-minecraft'),
    `选中 B 时检视器应显示 B 的 in-world，实际 ${JSON.stringify(inspPlayText(byId))}`,
  );
  assert.strictEqual(
    byId.get('insp-play-leave').disabled,
    false,
    'B 在 in-world，退出按钮应可用',
  );
});

await check('Case E4 · 外部写入 entityPlayMap 会作废本视图在飞请求（不被迟到旧包覆盖）', async () => {
  // 真实竞态（B 席实测）：本视图发了一次 play.status（结果会是旧 idle），
  // 同时「世界」页刷新后写入更新的 in-world。若不作废那次在飞请求，
  // 迟到的 idle 包会把刚渲染好的 in-world 冲掉。
  //
  // 注意 `inspectorTab` 保持 `profile`：停在「游玩」页签会启用条件式轮询，
  // 轮询随后会自己再拉一次，把这条用例变成"测轮询"而不是"测竞态"。
  const gate = deferred();
  const bootDone = { flag: false };
  /** 记录挂起请求的进入/放行次数，确保外部写入时**确实**有请求在飞。 */
  const gateStats = { suspended: 0, released: 0, log: [] };
  const { sandbox, byId, playCalls } = await bootRenderer({
    playStatus: {
      mode: 'function',
      get: async (entityId) => {
        gateStats.log.push('call');
        // 首次（启动期 selectEntity 那次）立即返回旧态，让界面先有个 idle
        if (!bootDone.flag) return ok(playStatusView(entityId, idleGames));
        // 之后每一次都挂起 —— 模拟"迟到的旧包"
        gateStats.suspended += 1;
        gateStats.log.push('suspend#' + gateStats.suspended);
        await gate.promise;
        gateStats.released += 1;
        gateStats.log.push('release#' + gateStats.released);
        return ok(playStatusView(entityId, idleGames));
      },
    },
  });
  await flushMicrotasks();
  bootDone.flag = true;

  // 让这条用例全程停在 profile 页签（不启用「停留游玩页签」那一路轮询）。
  // **不要**在此时清空 entityPlayMap：那会被 syncFromPlayMap 当成一次外部写入，
  // 污染 lastEntryRef 的基线，后面真正的竞态就测不准了。
  sandbox.__wisp.store.set('inspectorTab', 'profile');
  await flushMicrotasks(40);

  // 触发一次会挂住的请求
  gateStats.log.push('--- refresh() ---');
  sandbox.__wisp.views.companions.refresh();
  await flushMicrotasks(40);

  // 前提：必须有请求真的停在 gate 上，否则这条用例证明不了任何事
  assert.ok(
    gateStats.suspended > 0,
    '前置：应有一次 play.status 正挂在 gate 上（否则后面的断言恒真）',
  );
  assert.strictEqual(gateStats.released, 0, '前置：挂起的那次还没放行');

  // 外部（世界页）写入更新的数据 —— 此时本视图的请求仍在飞
  const beforeRef = sandbox.__wisp.store.get('entityPlayMap');
  sandbox.__wisp.store.set('entityPlayMap', {
    ...(beforeRef || {}),
    'entity-a': playStatusView('entity-a', inWorldGames),
  });
  await flushMicrotasks(80);
  assert.ok(
    inspPlayText(byId).includes('wisp-plugin-minecraft'),
    `外部写入后应显示 in-world，实际 ${JSON.stringify(inspPlayText(byId))}`,
  );

  // 记下放行前已挂起的次数：放行后产品会因「伙伴已在世界里」自动起轮询
  // （那是正确行为，见 Case F1），所以这里不约束总次数，只看竞态本身。
  const suspendedBeforeRelease = gateStats.suspended;

  // 放行那份迟到的 idle 包，**在它落地的同一微任务批次后立刻断言**。
  //
  // 不能等太久：产品随后会因「伙伴已在世界里」自动起一次轮询（正确行为），
  // 而本用例的 RPC mock 恒返回 idle —— 那一轮会把状态刷成 idle，
  // 与本条竞态无关。这里只关心"旧包有没有盖掉刚写入的 in-world"。
  gate.resolve();
  // 一次微任务冲刷足够让被 await 的那个 promise 恢复执行
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();

  assert.ok(
    inspPlayText(byId).includes('wisp-plugin-minecraft'),
    `外部写入应作废在飞请求；迟到的 idle 不得覆盖 in-world。` +
      `实际 ${JSON.stringify(inspPlayText(byId))}；` +
      `放行前挂起 ${suspendedBeforeRelease} 次，调用序 ${JSON.stringify(gateStats.log)}`,
  );
});

await check('Case E5 · 外部写入「别的实体」不得作废当前选中伙伴的在飞请求', async () => {
  // B 席实测 P1：选 B、B 的 play.status 挂起 → 世界页写下 A 的条目 →
  // 若无条件作废，B 的包被丢弃，结果 selected=B、map 里只有 A、检视器空。
  const gateB = deferred();
  const { sandbox, byId } = await bootRenderer({
    entities: [
      {
        entityId: 'entity-a',
        displayName: '阿罗娜',
        status: 'active',
        configVersion: 1,
        fingerprint: 'sha256:abcdef0123456789',
        providerId: 'prov-1',
        modelId: 'deepseek-flash',
      },
      {
        entityId: 'entity-b',
        displayName: '普拉娜',
        status: 'active',
        configVersion: 1,
        fingerprint: 'sha256:abcdef0123456789',
        providerId: 'prov-1',
        modelId: 'deepseek-flash',
      },
    ],
    playStatus: {
      mode: 'function',
      get: async (entityId) => {
        if (entityId === 'entity-b') {
          await gateB.promise;
          return ok(playStatusView(entityId, inWorldGames));
        }
        return ok(playStatusView(entityId, idleGames));
      },
    },
  });
  await flushMicrotasks();

  // 选 B：它的 play.status 在飞且被卡住
  const selectB = sandbox.__wisp.views.companions.select('entity-b');
  await flushMicrotasks(20);

  // 世界页写入**另一个实体** A 的条目
  sandbox.__wisp.store.set('entityPlayMap', {
    ...(sandbox.__wisp.store.get('entityPlayMap') || {}),
    'entity-a': playStatusView('entity-a', idleGames),
  });
  await flushMicrotasks(60);

  // 放行 B
  gateB.resolve();
  await selectB;
  await flushMicrotasks(120);

  assert.ok(
    inspPlayText(byId).includes('wisp-plugin-minecraft'),
    `B 的在飞请求不得因为「别的实体被写入」而作废，检视器应显示 B 的 in-world。` +
      `实际 ${JSON.stringify(inspPlayText(byId))}`,
  );
});

await check('Case E6 · 切人瞬间顶栏不得残留上一位伙伴的世界', async () => {
  // 实测表现：切到 B 之后顶栏还写着 A 的世界，且那个退出按钮操作的是 B。
  // 根因是 `renderChatHeader()` 在 `state.playStatus` 换成 B 之前就先画了一帧。
  const gateInspectB = deferred();
  const { sandbox, byId } = await bootRenderer({
    entities: [
      {
        entityId: 'entity-a',
        displayName: '阿罗娜',
        status: 'active',
        configVersion: 1,
        fingerprint: 'sha256:abcdef0123456789',
        providerId: 'prov-1',
        modelId: 'deepseek-flash',
      },
      {
        entityId: 'entity-b',
        displayName: '普拉娜',
        status: 'active',
        configVersion: 1,
        fingerprint: 'sha256:abcdef0123456789',
        providerId: 'prov-1',
        modelId: 'deepseek-flash',
      },
    ],
    slowInspectFor: 'entity-b',
    inspectGate: gateInspectB,
    playStatus: {
      mode: 'function',
      get: async (entityId) =>
        ok(playStatusView(entityId, entityId === 'entity-a' ? inWorldGames : [])),
    },
  });
  await flushMicrotasks();

  // 先选 A 并让它的 in-world 落到界面上
  await sandbox.__wisp.views.companions.select('entity-a');
  await flushMicrotasks(80);
  assert.ok(
    String(byId.get('chat-playbar').className || '').includes('is-hidden') === false,
    '前置：A 在 world 里，顶栏应显示',
  );

  // 切到 B（B 的 inspect 被卡住，界面停在"正在切"的那一刻）
  const pendingB = sandbox.__wisp.views.companions.select('entity-b');
  await flushMicrotasks(20);

  assert.ok(
    String(byId.get('chat-playbar').className || '').includes('is-hidden'),
    `切到 B 的瞬间顶栏必须隐藏 —— 否则会把 A 的世界名配着 B 的名字显示出来，` +
      `且退出按钮操作的是 B。实际 ${JSON.stringify(byId.get('chat-playbar').textContent)}`,
  );

  gateInspectB.resolve();
  await pendingB;
  await flushMicrotasks(80);
});

// ---- Case F：条件式轮询启停 ----

await check('Case F1 · 停留在游玩页签且 kernel ready 时会排入条件式轮询', async () => {
  const { byId, playCalls, sandbox } = await bootRenderer({
    playStatus: { mode: 'static', value: inWorldGames },
  });
  await flushMicrotasks(120);

  // 切到「游玩」页签（轮询允许条件之一）
  sandbox.__wisp.store.set('inspectorTab', 'play');
  const before = playCalls.length;
  await flushMicrotasks(260);

  assert.ok(
    playCalls.length > before,
    `停留在游玩页签、内核 ready、窗口可见时应每 ~4s 串行轮询一次。实际新增调用 ${playCalls.length - before} 次`,
  );
});

await check('Case F2 · 切离「陪伴」视图时立即停表（不产生新调用）', async () => {
  const { playCalls, sandbox } = await bootRenderer({
    playStatus: { mode: 'static', value: inWorldGames },
  });
  await flushMicrotasks(120);
  sandbox.__wisp.store.set('inspectorTab', 'play');

  // 先证明「轮询真的排上了」—— 否则这条用例在「压根没有轮询」的实现上也会绿。
  // 记录切页签那一刻的基线，等到至少多一次调用才继续。
  const baseline = playCalls.length;
  await flushMicrotasks(300);
  assert.ok(
    playCalls.length > baseline,
    `前置：停留在游玩页签时应真的在轮询（基线 ${baseline}，实际 ${playCalls.length}）`,
  );

  // 切到「世界」视图 → app.js:showView 应调 companions.onLeave()
  sandbox.__wisp.showView('play');
  await flushMicrotasks(60);
  const afterLeave = playCalls.length;
  await flushMicrotasks(320);

  assert.strictEqual(
    playCalls.length,
    afterLeave,
    `离开陪伴视图后不得再轮询。离开后又新增了 ${playCalls.length - afterLeave} 次调用`,
  );
});

await check('Case F3 · 内核急停与窗口隐藏都会停表', async () => {
  const { playCalls, control, sandbox } = await bootRenderer({
    playStatus: { mode: 'static', value: inWorldGames },
  });
  await flushMicrotasks(120);
  sandbox.__wisp.store.set('inspectorTab', 'play');

  // 同样先证明轮询真的在跑
  const baseline = playCalls.length;
  await flushMicrotasks(300);
  assert.ok(
    playCalls.length > baseline,
    `前置：急停前应已有轮询在跑（基线 ${baseline}，实际 ${playCalls.length}）`,
  );

  // 急停
  control.kernelHalted = true;
  sandbox.__wisp.store.set('desktopState', {
    lifecycle: 'ready',
    canControl: true,
    kernel: { halted: true, phase: 'running', pid: 1 },
    error: null,
  });
  await flushMicrotasks(60);
  const afterHalt = playCalls.length;
  await flushMicrotasks(320);
  assert.strictEqual(
    playCalls.length,
    afterHalt,
    `内核急停后必须停表。急停后又新增了 ${playCalls.length - afterHalt} 次调用`,
  );
});

await check('Case F4 · 恢复到可见时立即刷一次并恢复轮询', async () => {
  const { playCalls, document, fireDoc, sandbox } = await bootRenderer({
    playStatus: { mode: 'static', value: inWorldGames },
  });
  await flushMicrotasks(120);
  sandbox.__wisp.store.set('inspectorTab', 'play');
  await flushMicrotasks(260);

  // 窗口隐藏
  document.visibilityState = 'hidden';
  fireDoc('visibilitychange');
  await flushMicrotasks(60);
  const afterHidden = playCalls.length;
  await flushMicrotasks(260);
  assert.strictEqual(
    playCalls.length,
    afterHidden,
    `窗口隐藏后必须停表。隐藏后又新增了 ${playCalls.length - afterHidden} 次调用`,
  );

  // 重新可见：应立刻刷一次
  document.visibilityState = 'visible';
  fireDoc('visibilitychange');
  await flushMicrotasks(120);
  assert.ok(
    playCalls.length > afterHidden,
    '恢复可见时应立即刷新一次（用户切回来看到的是最新状态）',
  );
});

await check('Case G · 点「让它进入世界」按钮直接调用 play.join 并即时同步为在世界里', async () => {
  let current = idleGames;
  const joinCalls = [];
  const { byId, control } = await bootRenderer({
    playStatus: {
      mode: 'function',
      get: async (entityId) => ok(playStatusView(entityId, current)),
    },
  });
  control.onJoin = async (entityId, pluginId) => {
    joinCalls.push({ entityId, pluginId });
    current = inWorldGames;
    return ok({ ok: true, pluginId: 'wisp-plugin-minecraft', worldLabel: '主人的 1.21.1 服务器' });
  };
  await flushMicrotasks();

  const joinBtn = byId.get('insp-play-join');
  const leaveBtn = byId.get('insp-play-leave');
  assert.strictEqual(joinBtn.disabled, false, 'idle 时进入按钮应可点');
  assert.strictEqual(leaveBtn.disabled, true, 'idle 时退出按钮应禁用');

  joinBtn.dispatchEvent({ type: 'click', preventDefault() {} });
  await flushMicrotasks(80);

  assert.strictEqual(joinCalls.length, 1, '点击「让它进入世界」应触发一次 play.join');
  assert.strictEqual(joinBtn.disabled, true, '进入后「让它进入世界」应禁用');
  assert.strictEqual(leaveBtn.disabled, false, '进入后「让它退出世界」应启用');
  assert.ok(
    inspPlayText(byId).includes('wisp-plugin-minecraft') && !inspPlayText(byId).includes('不在任何世界'),
    `进入后界面应更新为在世界里，实际 ${JSON.stringify(inspPlayText(byId))}`,
  );
});

// ---- 汇总 ----

cleanupAllSandboxes();

console.log('');
if (failures > 0) {
  console.log(failures + ' / ' + checks + ' 项失败');
  process.exit(1);
}
console.log(checks + ' 项通过');
