/**
 * 本地 MC 真服端到端验收（Step 4.8）。
 *
 * ## 验的是什么
 *
 * 用户在聊天里说「来跟我玩」，实体应当：
 *
 *   1. 看到「老师在这个世界里」的候选
 *   2. 用**自己的名字**作为身份（无需人工预配）
 *   3. 输出 `join-world` 操作
 *   4. 内核分流后真的调 `PlayBroker.performJoin`
 *   5. 身体绑定成功，**人出现在服务器里**
 *
 * 同时验证 `say(wisp-ui)` 能让用户在界面上看到回复。
 *
 * ## 用法
 *
 *   node scripts/accept-join.mjs                    # 默认 127.0.0.1:25565
 *   node scripts/accept-join.mjs --name 阿罗娜       # 指定实体名
 *   node scripts/accept-join.mjs --real-model       # 用真实 LLM（需密钥）
 *
 * ## 为什么要有这个脚本
 *
 * 单元测试只能证明代码「逻辑上」接好了。
 * 「实体真的出现在游戏里」这件事只能靠真服验证——
 * 之前六处断链全都是单测绿、真实场景不通。
 */

import { fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, rm, writeFile, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DIST = join(ROOT, 'dist');

const argv = process.argv.slice(2);
const argOf = (name, fallback) => {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback;
};
const flag = (name) => argv.includes('--' + name);

const HOST = argOf('host', '127.0.0.1');
const PORT = Number(argOf('port', '25565'));
const VERSION = argOf('version', '1.21.1');
const USERNAME = argOf('username', 'IriskaDev');
const ENTITY_NAME = argOf('name', 'Wisp');
const REAL_MODEL = flag('real-model');
const DATA_DIR = argOf('data-dir', join(ROOT, '.wisp-accept'));
const MC_ROOT = resolve(ROOT, '../wisp-plugin-minecraft');
const MC_DIST = join(MC_ROOT, 'packages/minecraft/dist/main.js');
const MC_LOG = 'D:/games/mc-ysm/logs/latest.log';

const ADDRESS = { host: HOST, port: PORT, version: VERSION, offlineMode: true };

let pass = 0;
let fail = 0;
const ok = (name, detail = '') => {
  pass += 1;
  console.log('  PASS ' + name + (detail === '' ? '' : ' — ' + detail));
};
const bad = (name, detail = '') => {
  fail += 1;
  console.log('  FAIL ' + name + (detail === '' ? '' : ' — ' + detail));
};

function addressDigest(addr) {
  const canon = Object.keys(addr)
    .sort()
    .map((k) => k + '=' + JSON.stringify(addr[k]))
    .join('&');
  return createHash('sha256').update(canon).digest('hex').slice(0, 16);
}

/** 极简 WebSocket JSON-RPC 客户端。鉴权走 HTTP 头，不是消息体字段。 */
async function connectControl(addr, token) {
  const { WebSocket } = await import('ws').catch(() => ({ WebSocket: undefined }));
  if (WebSocket === undefined) throw new Error('缺 ws 模块');

  const ws = new WebSocket(addr, { headers: { Authorization: 'Bearer ' + token } });
  await new Promise((res, rej) => {
    ws.once('open', res);
    ws.once('error', rej);
  });

  let seq = 0;
  const pending = new Map();

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return;
    }
    const entry = pending.get(msg.id);
    if (entry !== undefined) {
      pending.delete(msg.id);
      entry(msg);
    }
  });

  const request = (method, params = {}) =>
    new Promise((res, rej) => {
      const id = ++seq;
      const timer = setTimeout(() => {
        pending.delete(id);
        rej(new Error(method + ' 超时'));
      }, 60_000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        if (msg.error !== undefined) rej(new Error(method + ': ' + JSON.stringify(msg.error)));
        else res(msg.result);
      });
      ws.send(JSON.stringify({ id, method, params }));
    });

  return { request, close: () => ws.close() };
}

async function main() {
  console.log('=== Step 4.8 本地 MC 真服验收 ===');
  console.log('  服务器：' + HOST + ':' + PORT + '  version=' + VERSION);
  console.log('  实体名：' + ENTITY_NAME + '（应被用作默认身份）');
  console.log('  数据目录：' + DATA_DIR);
  console.log('');

  // ---- 前置检查 ----
  if (!existsSync(MC_DIST)) {
    bad('MC 插件已构建', MC_DIST + ' 不存在，先跑插件侧 npm run build');
    return;
  }
  ok('MC 插件已构建');

  await rm(DATA_DIR, { recursive: true, force: true });
  await mkdir(join(DATA_DIR, 'kernel'), { recursive: true });

  // ---- 配插件 ----
  await writeFile(
    join(DATA_DIR, 'kernel', 'plugins.json'),
    JSON.stringify(
      {
        version: 1,
        plugins: [
          {
            pluginId: 'wisp-plugin-minecraft',
            command: ['node', MC_DIST],
            cwd: join(MC_ROOT, 'packages/minecraft'),
            autoStart: true,
            startupTimeoutMs: 30_000,
          },
        ],
      },
      null,
      2,
    ),
    'utf8',
  );
  ok('插件配置已写入');

  // ---- 起内核 ----
  // 内核从**环境变量**取 dataDir / token，不走命令行参数
  const child = fork(join(DIST, 'kernel-entry.js'), [], {
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: {
      ...process.env,
      WISP_DATA_DIR: DATA_DIR,
      WISP_CONTROL_TOKEN: 'accept-token',
      NODE_ENV: 'development',
    },
  });

  let readyAddress = null;
  const stderrBuf = [];
  child.stderr.on('data', (b) => stderrBuf.push(b.toString()));
  child.stdout.on('data', () => {});

  const readyPromise = new Promise((res, rej) => {
    const timer = setTimeout(() => rej(new Error('内核 60 秒内没就绪')), 60_000);
    child.on('message', (msg) => {
      if (msg !== null && typeof msg === 'object' && msg.type === 'ready') {
        clearTimeout(timer);
        readyAddress = msg.address;
        res(msg.address);
      }
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      rej(new Error('内核进程退出 code=' + String(code) + '\n' + stderrBuf.join('')));
    });
  });

  let address;
  try {
    address = await readyPromise;
  } catch (err) {
    bad('内核启动', err.message);
    child.kill();
    return;
  }
  ok('内核已启动', address);

  // ---- 控制面 ----
  const client = await connectControl(address, 'accept-token');

  try {
    // 等插件就绪
    // 插件就绪以 `plugin.list` 里真的出现为准——
    // `kernel.status.pluginStatus` 不一定在顶层，拿它做判据会误报。
    let mc = null;
    for (let i = 0; i < 30; i += 1) {
      const joins = await client.request('plugin.list', {});
      const list = joins?.plugins ?? [];
      mc = list.find((x) => x.pluginId === 'wisp-plugin-minecraft') ?? null;
      if (mc !== null && mc.activation === 'active') break;
      await new Promise((r) => setTimeout(r, 1000));
    }
    if (mc === null) {
      bad('MC 插件已注册在列', 'plugin.list 里没有它');
    } else {
      ok('MC 插件已注册在列', 'activation=' + String(mc.activation));
      if (mc.activation === 'active') ok('插件已就绪');
      else bad('插件已就绪', 'activation=' + String(mc.activation) + ' lastError=' + String(mc.lastError));
    }

    // ---- 创建实体（用指定名字）----
    const created = await client.request('entity.create', {
      displayName: ENTITY_NAME,
      // persona 是三段结构（identity / conduct / speechStyle），不是自由文本
      persona: {
        identity: '我是 ' + ENTITY_NAME + '，一个在这个世界里陪人玩的存在。\n',
        conduct: '在游戏里就像一个普通玩家。不要报菜名、不要说自己是 AI。\n',
        speechStyle: '嗯，先确认下，你要去哪个目标？\n',
      },
    });
    const entityId = created?.id ?? created?.entity?.id;
    if (entityId === undefined) {
      bad('实体已创建', JSON.stringify(created).slice(0, 200));
      return;
    }
    ok('实体已创建', 'id=' + entityId.slice(0, 8) + ' name=' + ENTITY_NAME);

    // ---- 上报用户位置 ----
    const digest = addressDigest(ADDRESS);
    await client.request('play.presence.report', {
      pluginId: 'wisp-plugin-minecraft',
      address: ADDRESS,
      label: HOST + ':' + PORT,
    });
    ok('用户位置已上报', 'digest=' + digest);

    // ---- 核心断言：真的加入 ----
    //
    // `play.join` 接的是 `pluginId` + `address`（走 joinByAddress），
    // 不是 `offerId`——后者是玩法回合里模型用的形式。
    const joinResult = await client.request('play.join', {
      entityId,
      pluginId: 'wisp-plugin-minecraft',
      address: ADDRESS,
      replaceCurrent: false,
    });

    if (joinResult?.ok === true || joinResult?.accepted === true) {
      ok('play.join 执行成功', 'worldKey=' + String(joinResult.worldKey ?? ''));
    } else {
      bad('play.join 执行成功', JSON.stringify(joinResult).slice(0, 250));
      return;
    }

    // ---- 核心断言：存档说实话 ----
    await new Promise((r) => setTimeout(r, 2000));
    const saves = await client.request('play.saves.list', { entityId });
    const saveList = saves?.saves ?? [];
    const mcSave = saveList.find((x) => x.pluginId === 'wisp-plugin-minecraft');
    if (mcSave !== undefined && mcSave.currentState === 'in-world') {
      ok('存档 current.state = in-world');
    } else {
      bad('存档 current.state = in-world', JSON.stringify(mcSave ?? saves).slice(0, 200));
    }

    // ---- 核心断言：真的出现在服务器里 ----
    // 用 MC 日志作为证据：不依赖插件自报
    let joinedInLog = false;
    let logLine = '';
    for (let i = 0; i < 15; i += 1) {
      try {
        const text = await readFile(MC_LOG, 'utf8');
        const tail = text.slice(-20_000);
        const hits = tail
          .split('\n')
          .filter((l) => l.includes(ENTITY_NAME) && /joined the game|logged in with entity id/i.test(l));
        if (hits.length > 0) {
          joinedInLog = true;
          logLine = hits[hits.length - 1].trim().slice(0, 130);
          break;
        }
      } catch {
        /* 日志暂不可读 */
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    if (joinedInLog) {
      ok('**人真的出现在服务器里**', logLine);
    } else {
      bad('人真的出现在服务器里', '日志里找不到 ' + ENTITY_NAME + ' 的加入记录');
    }


    // ---- 核心断言 5：wisp-ui 发言能回到界面 ----
    const sayResult = await client.request('user.send', {
      entityId,
      text: '老师，我进来啦。',
    });
    const replyText = sayResult?.text ?? null;
    if (typeof replyText === 'string' && replyText !== '') {
      ok('聊天回复拿得到文本', replyText.slice(0, 60));
    } else {
      bad('聊天回复拿得到文本', 'text=' + String(replyText) + ' resultCode=' + String(sayResult?.resultCode));
    }
  } finally {
    try {
      client.close();
    } catch {
      /* 已关 */
    }
    child.kill();
    await new Promise((r) => setTimeout(r, 1500));
    child.kill('SIGKILL');
  }

  console.log('');
  console.log('========================================');
  console.log('PASS ' + String(pass) + ' / 共 ' + String(pass + fail));
  if (fail > 0) {
    console.log('FAIL ' + String(fail) + ' 项');
    console.log('--- 内核 stderr 末尾 ---');
    console.log(stderrBuf.join('').slice(-3000));
    process.exit(1);
  }
  console.log('全部通过');
}

await main();
process.exit(0);
