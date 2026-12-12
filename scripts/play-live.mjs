/**
 * \u672c\u5730\u8bd5\u73a9\uff1a\u628a\u4e00\u4e2a wisp \u5b9e\u4f53\u9001\u8fdb MC \u670d\u52a1\u5668\uff0c\u8ba9\u4f60\u80fd\u5728\u6e38\u620f\u91cc\u770b\u5230\u5b83\u3002
 *
 * \u8fd9\u4e0d\u662f\u6d4b\u8bd5\uff0c\u662f\u4e00\u4e2a**\u4eba\u53ef\u4ee5\u76f4\u63a5\u8dd1\u7684\u5de5\u5177**\u2014\u2014
 * \u4e4b\u524d\u6ca1\u6709\u8fd9\u4e2a\u4e1c\u897f\uff0c\u53ea\u6709 e2e \u811a\u672c\uff08\u8dd1\u5b8c\u5c31\u65ad\uff09\u3002
 *
 * \u7528\u6cd5\uff1a
 *
 *     node scripts/play-live.mjs
 *     node scripts/play-live.mjs --host 127.0.0.1 --port 25565 --username Wisp --seconds 600
 *
 * \u505c\u4e0b\u6765\uff1aCtrl-C\u3002\u811a\u672c\u4f1a\u4f18\u96c5\u65ad\u5f00 MC \u8fde\u63a5\u3002
 *
 * \u5b83\u8d70\u7684\u662f**\u4e24\u5c42\u4e2d\u95f4\u4ef6\u7684\u771f\u5b9e\u8def\u5f84**\uff1a
 *
 *     \u5b58\u6863\uff08\u8eab\u4efd + \u4e16\u754c\u7c3f\uff09\u2192 PlayBroker.performJoin \u2192 facade.bindBody \u2192 \u771f\u5b9e\u8fde\u63a5
 *
 * \u4e0d\u662f\u7ed5\u8fc7\u4e2d\u95f4\u5c42\u76f4\u63a5\u53eb\u63d2\u4ef6\u3002
 */

import { mkdir, writeFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DIST = join(ROOT, 'dist');

// ---- \u53c2\u6570 ----
const argv = process.argv.slice(2);
const argOf = (name, fallback) => {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback;
};

const HOST = argOf('host', '127.0.0.1');
const PORT = Number(argOf('port', '25565'));
const USERNAME = argOf('username', 'Wisp');
const VERSION = argOf('version', '1.21.1');
const SECONDS = Number(argOf('seconds', '0')); // 0 = \u4e00\u76f4\u8dd1\u5230 Ctrl-C
const DATA_DIR = argOf('data-dir', join(ROOT, '.wisp-live'));

// ---- \u73af\u5883 ----
const MC_ROOT = resolve(ROOT, '../wisp-plugin-minecraft');
const MC_DIST = join(MC_ROOT, 'packages/minecraft/dist/main.js');

function requireFile(path, what) {
  if (!existsSync(path)) {
    console.error(`\u2717 \u627e\u4e0d\u5230${what}\uff1a${path}`);
    console.error('  \u5148\u8dd1 npm run build\uff08\u63d2\u4ef6\u4fa7\u9700\u5355\u72ec build\uff09');
    process.exit(1);
  }
}

requireFile(join(DIST, 'kernel-entry.js'), ' \u5185\u6838');
requireFile(MC_DIST, ' MC \u63d2\u4ef6');

// ---- \u52a8\u6001\u52a0\u8f7d\uff08\u5fc5\u987b\u5728\u73af\u5883\u53d8\u91cf\u8bbe\u597d\u4e4b\u540e\uff09----
const { spawnKernel } = await import(new URL('../tests/lib/spawn-kernel.mjs', import.meta.url)).catch(
  async () => ({ spawnKernel: undefined }),
);

/**
 * \u542f\u52a8\u5185\u6838\u3002
 *
 * \u76f4\u63a5\u7528 child_process \u800c\u4e0d\u7528\u6d4b\u8bd5\u91cc\u7684 spawnKernel\uff1a
 * \u90a3\u4e2a\u5e26 testMode \u4e0e stub\uff0c\u4e0d\u9002\u5408\u771f\u4eba\u8bd5\u73a9\u3002
 */
async function startKernel() {
  const { fork } = await import('node:child_process');

  await mkdir(join(DATA_DIR, 'kernel'), { recursive: true });
  await writeFile(
    join(DATA_DIR, 'kernel', 'plugins.json'),
    JSON.stringify(
      {
        version: 1,
        plugins: [
          {
            pluginId: 'wisp-plugin-minecraft',
            command: [process.execPath, MC_DIST],
            cwd: MC_ROOT,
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

  // ready 走 IPC（process.send），所以必须用 fork 而不是 spawn。
  //
  // 第一版用 spawn + 解析 stdout：内核都装配完、插件都拉起了，
  // 启动器却一直等不到 ready —— 因为那条消息根本没走 stdout。
  const child = fork(join(DIST, 'kernel-entry.js'), [], {
    cwd: ROOT,
    env: {
      ...process.env,
      WISP_DATA_DIR: DATA_DIR,
      WISP_CONTROL_TOKEN: 'live-play-token',
      NODE_ENV: 'production',
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });

  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');

  // ready 走 IPC（process.send），不是 stdout。
  //
  // 第一版用 spawn + 解析 stdout，于是内核都装配完了、插件都拉起了，
  // 启动器却一直等不到 ready。
  const ready = await new Promise((res, rej) => {
    const timer = setTimeout(() => rej(new Error('内核 40 秒内没就绪')), 40_000);

    child.on('message', (msg) => {
      if (msg !== null && typeof msg === 'object' && msg.type === 'ready') {
        clearTimeout(timer);
        res(msg);
      }
    });

    child.stderr.on('data', (c) => {
      const t = String(c).trim();
      if (t !== '') console.log('  [kernel] ' + t);
    });

    child.once('exit', (code) => {
      clearTimeout(timer);
      rej(new Error('内核退出，码 ' + String(code)));
    });
  });

  return { child, ready };
}

/** \u6781\u7b80 WebSocket JSON-RPC \u5ba2\u6237\u7aef\uff08\u4e0d\u5f15\u5165\u4f9d\u8d56\uff09\u3002 */
async function connectControl(address, token) {
  const { WebSocket } = await import('ws').catch(() => ({ WebSocket: undefined }));
  if (WebSocket === undefined) {
    throw new Error('\u7f3a ws \u6a21\u5757\uff08npm i \u5e94\u5df2\u5b89\u88c5\uff09');
  }

  // 鉴权走 HTTP 头 `Authorization: Bearer <token>`，不是消息体里的字段。
  //
  // 之前把 token 塞进每条 JSON-RPC 消息，服务端在握手阶段就拒了（401）。
  const ws = new WebSocket(address, {
    headers: { Authorization: 'Bearer ' + token },
  });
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

  const call = (method, params = {}) =>
    new Promise((res, rej) => {
      const id = ++seq;
      const timer = setTimeout(() => {
        pending.delete(id);
        rej(new Error(method + ' \u8d85\u65f6'));
      }, 60_000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        if (msg.error !== undefined) rej(new Error(method + ': ' + JSON.stringify(msg.error)));
        else res(msg.result);
      });
      ws.send(JSON.stringify({ id, method, params }));
    });

  return { ws, call, close: () => ws.close() };
}

// ---- \u4e3b\u6d41\u7a0b ----
console.log('=== wisp \u672c\u5730\u8bd5\u73a9 ===\n');
console.log(`  \u76ee\u6807\u670d\u52a1\u5668  ${HOST}:${PORT}`);
console.log(`  \u5b9e\u4f53\u540d\u5b57  ${USERNAME}`);
console.log(`  \u6570\u636e\u76ee\u5f55  ${DATA_DIR}\n`);

let child;
let ctl;
let cleaned = false;

const cleanup = async () => {
  if (cleaned) return;
  cleaned = true;
  console.log('\n\u6b63\u5728\u65ad\u5f00\u2026');
  try {
    ctl?.close();
  } catch {
    /* ignore */
  }
  if (child !== undefined) {
    child.kill();
    await new Promise((r) => setTimeout(r, 800));
  }
  console.log('\u5df2\u65ad\u5f00\u3002\u6570\u636e\u7559\u5728 ' + DATA_DIR + '\uff08\u4e0b\u6b21\u8fd8\u80fd\u63a5\u7740\u7528\uff09');
};

process.on('SIGINT', () => {
  void cleanup().then(() => process.exit(0));
});

try {
  console.log('[1/4] \u542f\u52a8\u5185\u6838\u2026');
  const started = await startKernel();
  child = started.child;
  console.log(`      \u5185\u6838\u5c31\u7eea\uff08${started.ready.address}:${String(started.ready.port)}\uff09`);

  console.log('[2/4] \u8fde\u63a7\u5236\u9762\u2026');
  // address 本身已包含 ws:// 与端口，不要再拼一次
  ctl = await connectControl(started.ready.address, 'live-play-token');
  console.log('      \u5df2\u8fde');

  console.log('[3/4] \u544a\u8bc9\u5b83\u4f60\u5728\u8fd9\u4e2a\u670d\u91cc\u2026');
  await ctl.call('play.presence.report', {
    pluginId: 'wisp-plugin-minecraft',
    address: { host: HOST, port: PORT, version: VERSION, offlineMode: true },
    source: 'user-declared',
  });
  console.log('      \u5df2\u4e0a\u62a5');

  console.log('[4/4] \u5efa\u5b9e\u4f53\u5e76\u8ba9\u5b83\u81ea\u5df1\u52a0\u5165\u2026');
  const created = await ctl.call('entity.create', {
    displayName: USERNAME,
    // persona 是三段结构（identity / conduct / speechStyle），不是自由文本。
    persona: {
      identity: '我是 ' + USERNAME + '，一个在这个世界里陪人玩的存在。\n',
      conduct: '在游戏里就像一个普通玩家。不要报菜名、不要说自己是 AI。\n',
      speechStyle: '嗯，先确认下，你要去哪个目标？\n',
    },
  });
  console.log(`      \u5b9e\u4f53\u5df2\u5efa\uff1a${created.id}`);

  // \u7b2c\u4e8c\u5c42\u7684\u5165\u53e3\uff1a\u4e0d\u76f4\u63a5\u53eb plugin.attach\uff0c\u800c\u662f\u8ba9\u5b9e\u4f53\u81ea\u5df1\u52a0\u5165
  const joined = await ctl.call('play.join', {
    entityId: created.id,
    pluginId: 'wisp-plugin-minecraft',
    address: { host: HOST, port: PORT, version: VERSION, offlineMode: true },
    // 身份必须由人给——实体自己不可能知道它在这个游戏里该叫什么。
    identity: { username: USERNAME },
    replaceCurrent: false,
  });

  const ok = joined?.accepted === true || joined?.ok === true;
  console.log(`      \u52a0\u5165\u7ed3\u679c\uff1a${ok ? '\u6210\u529f' : JSON.stringify(joined).slice(0, 300)}`);

  if (!ok) {
    console.error('\n\u2717 \u52a0\u5165\u5931\u8d25\uff0c\u4e0a\u9762\u662f\u539f\u56e0\u3002');
    await cleanup();
    process.exit(1);
  }

  console.log('\n\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550');
  console.log(`  \u73b0\u5728\u6253\u5f00 MC\uff0c\u8fde ${HOST}:${PORT}`);
  console.log(`  \u4f60\u5e94\u8be5\u80fd\u770b\u5230\u4e00\u4e2a\u53eb ${USERNAME} \u7684\u73a9\u5bb6`);
  console.log('');
  console.log('  \u5b83\u4f1a\u81ea\u5df1\u505a\u4e8b\u3002\u5728\u6e38\u620f\u91cc\u5bf9\u5b83\u8bf4\u8bdd\u8bd5\u8bd5\u3002');
  console.log('  Ctrl-C \u505c\u4e0b\u3002');
  console.log('\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\n');

  if (SECONDS > 0) {
    await new Promise((r) => setTimeout(r, SECONDS * 1000));
    await cleanup();
  } else {
    // \u4e00\u76f4\u8dd1
    await new Promise(() => undefined);
  }
} catch (err) {
  console.error('\n\u2717 ' + (err instanceof Error ? err.message : String(err)));
  await cleanup();
  process.exit(1);
}
