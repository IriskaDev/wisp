/**
 * `P1x` · 提供商配置的**跨进程**控制面契约（轻量）。
 *
 * ## 为什么单独一套
 *
 * `P1` 原先是单文件 1433 行、跑 40s，被拆成
 * `provider-config-{crud,probe,lifecycle}.mjs`。拆分时为了让
 * `probeDeadlineMs` 只在测试构造期注入（不接环境变量，避免生产被外部注入），
 * 内核从 `spawnKernel`（fork 子进程）改成了**进程内**装配。
 *
 * 代价是「fork 出独立内核进程 + 经自己的控制端口走 WebSocket」这一层
 * 在那三个套件里不再覆盖。本套件把这一层单独补回来 —— 但只测**跨进程特有**的东西，
 * 方法语义仍由拆分后的三个套件证明，不在这里重复。
 *
 * 判据（跨进程才成立的）：
 *   1. 内核是真的**另一个进程**（pid 与测试进程不同、且确实是活着的子进程）
 *   2. 控制面确实是**独立端口**上的 WebSocket，不是进程内直接调 handle()
 *   3. 走这条通路的 provider 方法语义与进程内一致（抽查一条 CRUD）
 *   4. 密钥不出现在子进程 stdout/stderr（跨进程最容易泄露的位置）
 */
import { createServer } from 'node:http';

import WebSocket from 'ws';

import {
  check,
  eq,
  summary,
  exitCodeForFailures,
  makeDataDir,
  cleanup,
  spawnKernel,
} from './lib/harness.mjs';

const FAKE_KEY = 'sk-xproc-0123456789abcdef-KEY';

console.log('\n[P1x · 提供商控制面的跨进程契约]\n');

const dataDir = await makeDataDir('wisp-p1x-');
let kernel = null;

try {
  kernel = await spawnKernel({ dataDir, testMode: false });

  // ---- 1. 真的是另一个进程 ----
  check(
    'P1x · 内核是独立子进程（pid ≠ 测试进程）',
    typeof kernel.pid === 'number' && kernel.pid > 0 && kernel.pid !== process.pid,
    `kernel.pid=${String(kernel.pid)} process.pid=${String(process.pid)}`,
  );
  check(
    'P1x · 子进程确实活着',
    kernel.child.exitCode === null && kernel.child.signalCode === null,
    `exitCode=${String(kernel.child.exitCode)} signalCode=${String(kernel.child.signalCode)}`,
  );

  // ---- 2. 控制面是独立端口上的真实 WebSocket ----
  check(
    'P1x · 控制面地址是 ws:// 且带端口（不是进程内 handle）',
    typeof kernel.address === 'string' && /^ws:\/\/.+:\d+/.test(kernel.address),
    `address=${String(kernel.address)}`,
  );

  // 再开一条独立连接，证明服务端真的在监听、可并发接入
  const second = new WebSocket(kernel.address, {
    headers: { authorization: `Bearer ${kernel.token}` },
  });
  const secondOpened = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), 10_000);
    second.once('open', () => {
      clearTimeout(timer);
      resolve(true);
    });
    second.once('error', () => {
      clearTimeout(timer);
      resolve(false);
    });
  });
  check('P1x · 第二个 WebSocket 客户端能独立接入同一控制端口', secondOpened);
  try {
    second.close();
  } catch {
    /* 已关闭 */
  }

  // ---- 3. 走跨进程通路的方法语义与进程内一致 ----
  const created = await kernel.must('provider.create', {
    displayName: '跨进程测试',
    baseUrl: 'https://api.example.invalid/v1',
    secret: { value: FAKE_KEY, acknowledgePlaintext: true },
  });
  const createdId = created.provider.id;
  check('P1x · 跨进程 provider.create 成功', typeof createdId === 'string' && createdId !== '');

  const gotten = await kernel.must('provider.get', { providerId: createdId });
  check(
    'P1x · 跨进程 provider.get 投影已去密（不回显明文 Key）',
    JSON.stringify(gotten).includes(FAKE_KEY) === false,
    `回包片段=${JSON.stringify(gotten).slice(0, 240)}`,
  );

  // 负例：参数白名单在跨进程通路同样生效
  const badParams = await kernel.call('provider.get', { providerId: createdId, extra: 1 });
  eq(
    'P1x · 跨进程通路的参数白名单同样生效',
    badParams?.error?.data?.code ?? null,
    'INVALID_PARAMS',
  );

  // 负例：版本冲突在跨进程通路同样生效（错误码走真实 WS 信封）
  const staleUpdate = await kernel.call('provider.update', {
    providerId: createdId,
    expectedVersion: 99,
    patch: { displayName: '改名' },
  });
  eq(
    'P1x · 跨进程通路的版本冲突码一致',
    staleUpdate?.error?.data?.code ?? null,
    'PROVIDER_VERSION_CONFLICT',
  );

  // ---- 4. 密钥不出现在子进程输出 ----
  const childOutput = `${kernel.stderrText()}`;
  check(
    'P1x · 子进程 stderr 不含密钥明文',
    childOutput.includes(FAKE_KEY) === false,
    childOutput.slice(0, 400),
  );

  await kernel.gracefulStop();
  kernel = null;

  // ---- 5. 探测截止不得被环境变量注入 ----
  //
  // `probeDeadlineMs` 是**构造期**选项：`kernel-entry.ts` 从环境变量装配 Kernel 时
  // 不透传它，所以生产侧只能拿到 `probe.ts` 的 `PROBE_DEADLINE_MS = 10_000`。
  //
  // 这条断言把这个「不得接环境变量」的约定从注释变成回归事实：如果将来有人
  // 顺手给 kernel-entry 加一行 `WISP_PROBE_DEADLINE_MS` 透传（照 `WISP_LIMITS_FILE`
  // 的现成模式抄一行就够），生产就会被外部注入一个更短/更长的探测窗口，
  // 而在此之前的 271 条断言全是绿的、发现不了。
  //
  // 断言方式：把这个明显的 env 名字设成 1ms 再起一个真实子进程，
  // 然后看 provider 探测的**实际行为**是否仍是 10s 档（用一个 800ms 的慢响应，
  // 若 deadline 真被压到 1ms 就会立刻超时失败）。
  const injectedDir = await makeDataDir('wisp-p1x-env-');
  let injected = null;
  const slowServer = createServer((req, res) => {
    setTimeout(() => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'env-model' }] }));
    }, 800);
  });
  try {
    await new Promise((resolve) => slowServer.listen(0, '127.0.0.1', resolve));
    const slowPort = slowServer.address().port;

    const prevEnv = process.env['WISP_PROBE_DEADLINE_MS'];
    process.env['WISP_PROBE_DEADLINE_MS'] = '1';
    try {
      injected = await spawnKernel({ dataDir: injectedDir, testMode: false });
    } finally {
      if (prevEnv === undefined) delete process.env['WISP_PROBE_DEADLINE_MS'];
      else process.env['WISP_PROBE_DEADLINE_MS'] = prevEnv;
    }

    const created2 = await injected.must('provider.create', {
      displayName: '环境变量注入测试',
      baseUrl: `http://127.0.0.1:${slowPort}/v1`,
      modelsPath: null,
      secret: { value: FAKE_KEY, acknowledgePlaintext: true },
    });
    const fetched = await injected.call('provider.models.fetch', {
      providerId: created2.provider.id,
    });
    check(
      'P1x · WISP_PROBE_DEADLINE_MS 环境变量不能缩短探测截止（800ms 慢响应仍成功）',
      fetched?.error === undefined,
      `error=${JSON.stringify(fetched?.error ?? null).slice(0, 240)}`,
    );
  } finally {
    if (injected !== null) await injected.hardKill().catch(() => undefined);
    await new Promise((resolve) => slowServer.close(resolve));
    await cleanup(injectedDir);
  }
} finally {
  if (kernel !== null) {
    await kernel.hardKill().catch(() => undefined);
  }
  await cleanup(dataDir);
}

process.exit(exitCodeForFailures(summary('P1x')));
