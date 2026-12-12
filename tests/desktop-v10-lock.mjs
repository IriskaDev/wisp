/**
 * V10 · 数据目录被占用时 UI 提示是否明确。
 *
 * 契约原文（task-contract.md V10）：
 *   「数据目录被占用时 UI 提示明确」 —— 验法「先用 CLI 占锁，再启动 UI」。
 *
 * 本脚本做的事：
 *   1. 用 CLI（`dist/main.js`）起一个真实内核，占住数据目录的锁
 *   2. 在同一数据目录上起 UI（Electron）
 *   3. 断言界面呈现的是**可读的占用提示**，而不是一个抽象错误码
 *
 * 为什么不能只测内核：内核的 `KERNEL_LOCKED` 已被 `cli-e2e.mjs` 覆盖；
 * 这里要验的是**用户看得懂**——锁路径、占用进程 pid、以及不附着/不清锁的说明。
 *
 * 判定看三处互证：
 *   ① DOM 里出现「已被占用」与锁路径
 *   ② DOM 里出现占用进程 pid（或明确的"pid 未知"降级文案）
 *   ③ bridge 的 `desktop.state().error.code` 是 KERNEL_LOCKED（不是 UI 自己编的）
 */

import { spawn } from 'node:child_process';
import { mkdir, rm, access, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { check, eq, summary, exitCodeForFailures, repoRoot, waitForCondition } from './lib/harness.mjs';

const electronBin = join(repoRoot, 'node_modules', 'electron', 'cli.js');
const mainEntry = join(repoRoot, 'dist', 'main.js');
const desktopEntry = join(repoRoot, 'dist', 'desktop', 'main.js');

async function exists(p) {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

/** 跨平台判断 pid 是否存活（`process.kill(pid, 0)` 只探活、不发信号）。 */
function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // ESRCH = 没有这个进程；EPERM = 存在但无权限（也算活着）
    return err?.code === 'EPERM';
  }
}

function waitForLine(child, pattern, timeoutMs) {  return new Promise((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`等待 ${pattern} 超时。已收到的输出：\n${buffer.slice(-2000)}`));
    }, timeoutMs);
    const onData = (chunk) => {
      buffer += String(chunk);
      const line = buffer.split('\n').find((l) => pattern.test(l));
      if (line !== undefined) {
        cleanup();
        resolve(line);
      }
    };
    const cleanup = () => {
      clearTimeout(timer);
      child.stdout?.off('data', onData);
      child.stderr?.off('data', onData);
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
  });
}

/**
 * 读锁文件并解析出占用者 pid；拿不到（文件未落盘 / 半截 JSON）时返回 null。
 *
 * CLI 的就绪有两路**互不等价**的信号：
 *   ① 文本行 `[cli] 内核就绪 pid=…`（走 stderr）
 *   ② 锁文件落盘且能被解析出 pid
 * 原先只等 ①，而正则写的是 `/内核已启动|listening|ready/i` —— 与真实文案
 * `内核就绪` 不匹配，于是**每次**都白等满 30s（E3 的唯一耗时来源）。
 * 这里补上 ②，两路任一先到即可放行。
 */
async function readLockPid(lockPath) {
  try {
    const parsed = JSON.parse(await readFile(lockPath, 'utf8'));
    return typeof parsed.pid === 'number' ? parsed.pid : null;
  } catch {
    return null;
  }
}

/**
 * 等 CLI「占住数据目录」的**任一**先到信号，返回命中的那一路。
 *
 * ⚠️ 这是**正向**等待（等到某状态成立才继续），所以条件早返是安全的；
 * 反面用法（"等满窗口断言没发生"）绝不能改成这种形式。
 */
async function waitCliHoldingLock(child, lockPath, timeoutMs) {
  /** 任一路先到就把另一路的轮询停掉，免得空转到超时。 */
  let settled = false;
  const linePromise = waitForLine(
    // 真实就绪行是 `[cli] 内核就绪 pid=… bootId=…`，其余几个是历史/兼容写法
    child,
    /内核就绪|内核已启动|listening|ready/i,
    timeoutMs,
  ).then((line) => {
    settled = true;
    return { via: 'line', line };
  });
  const lockPromise = waitForCondition(
    async () => settled || (await readLockPid(lockPath)) !== null,
    timeoutMs,
    10,
    () => `锁文件 ${lockPath} 仍未落盘或解析不出 pid`,
  ).then(() => ({ via: 'lock' }));

  try {
    // Promise.race 会给两路都挂上处理器，落败那路的 reject 不会变成
    // 未处理的 rejection。
    const first = await Promise.race([linePromise, lockPromise]);
    if (first.via === 'line') return first;
  } catch {
    // 一路超时：再看另一路；两路都失败时把锁内容作为观测概要抛出
  }
  settled = true;
  // 不论谁先到，都确认锁真的可解析（下面「前置」断言依赖它）
  const pid = await readLockPid(lockPath);
  if (pid === null) {
    throw new Error(`等待 CLI 占锁超时：既没有就绪文本行，锁文件 ${lockPath} 也不可解析`);
  }
  return { via: 'lock', pid };
}

console.log('=== V10 · 数据目录被占用时的 UI 提示 ===');

if (!(await exists(electronBin))) {
  console.log('SKIP  electron 未安装');
  process.exit(2);
}
if (!(await exists(mainEntry)) || !(await exists(desktopEntry))) {
  console.log('SKIP  未构建（先跑 npm run build）');
  process.exit(2);
}

const dataDir = join(tmpdir(), `wisp-v10-${process.pid}-${Date.now()}`);
await rm(dataDir, { recursive: true, force: true });
await mkdir(dataDir, { recursive: true });

/** ① 用 CLI 占住锁。 */
const cli = spawn(process.execPath, [mainEntry, '--data-dir', dataDir], {
  cwd: repoRoot,
  env: { ...process.env, NODE_ENV: 'development' },
});

const lockPath = join(dataDir, 'kernel', 'kernel.lock');

let cliHolderPid = null;
try {
  // 两路任一先到即放行：`[cli] 内核就绪` 文本行，或锁文件已落盘且解析得出 pid。
  // 拿不到也不致命（V10 允许 "pid 未知" 的两段文案），下面用锁文件本身判定。
  // 30s 只作**上限**保留；正常路径 1s 内即返回（原先每次白等满 30s）。
  const ready = await waitCliHoldingLock(cli, lockPath, 30_000).catch(() => null);
  if (ready !== null && ready.via === 'line') {
    const m = /pid[=:\s]+(\d+)/i.exec(ready.line);
    if (m !== null) cliHolderPid = Number(m[1]);
  }
} catch {
  // 忽略：下面用锁文件本身判定
}

/** 锁文件必须真的存在，否则这个用例是假测。 */
const lockExists = await exists(lockPath);
check('前置：CLI 已占住数据目录锁', lockExists, lockPath);

// 锁文件里的 pid 才是**权威**的占用者 pid。stdout 解析可能拿不到或拿错，
// 所以以锁内容为准，并交叉核对它确实是我们起的那个 CLI 进程。
if (lockExists) {
  try {
    const lockRaw = await readFile(lockPath, 'utf8');
    const lockJson = JSON.parse(lockRaw);
    if (typeof lockJson.pid === 'number') cliHolderPid = lockJson.pid;
  } catch {
    // 锁内容不可读：留给下面的断言判定
  }
}
check(
  '前置：锁文件里的 pid 是一个真实存活的进程',
  cliHolderPid !== null && isProcessAlive(cliHolderPid),
  // 注意：锁 pid ≠ CLI 父进程 pid。`dist/main.js` 会 fork 出独立的内核子进程，
  // 锁是**子进程**拿的（这是有意的进程拓扑：内核不跑在 CLI 里）。
  `锁 pid=${String(cliHolderPid)}，CLI 父进程 pid=${String(cli.pid)}（不同属正常）`,
);

/** ② 在同一数据目录上起 UI。 */
const shotPath = join(tmpdir(), 'v10-lock.png');
await rm(shotPath, { force: true });

const ui = await new Promise((resolve) => {
  const child = spawn(
    process.execPath,
    [
      electronBin,
      desktopEntry,
      '--data-dir',
      dataDir,
      // Electron 里 process.execPath 是 electron.exe，必须显式传真实 node
      '--wisp-node-exec',
      process.execPath,
    ],
    {
      cwd: repoRoot,
      env: {
        ...process.env,
        NODE_ENV: 'development',
        WISP_SMOKE: '1',
        WISP_SMOKE_SHOT: shotPath,
        WISP_SMOKE_V10: '1',
        // 把 CLI 的真实 pid 传进去，让探测比对"文本里的 pid 是不是真的占用者"
        ...(cliHolderPid === null ? {} : { WISP_SMOKE_V10_EXPECT_PID: String(cliHolderPid) }),
      },
    },
  );

  let out = '';
  let err = '';
  child.stdout.on('data', (c) => {
    out += String(c);
  });
  child.stderr.on('data', (c) => {
    err += String(c);
  });

  const timer = setTimeout(() => {
    child.kill();
    resolve({ out, err, timedOut: true });
  }, 90_000);

  child.on('exit', () => {
    clearTimeout(timer);
    resolve({ out, err, timedOut: false });
  });
});

// 从 stdout 里抓 V10 探测结果行
const line = ui.out.split('\n').find((l) => l.includes('WISP_SMOKE_V10_RESULT'));

console.log('\n--- V10 · UI 提示可读性 ---');

if (line === undefined) {
  check('UI 回传了锁占用探测结果', false, `stdout 尾部：\n${ui.out.slice(-1500)}\nstderr 尾部：\n${ui.err.slice(-800)}`);
  console.log(`\n[诊断] 内核状态行：${ui.out.split('\n').filter((l) => l.includes('WISP_SMOKE_KERNEL')).join(' | ')}`);
} else {
  let probe = null;
  try {
    probe = JSON.parse(line.slice(line.indexOf('{')));
  } catch {
    probe = null;
  }

  check('UI 探测结果可解析', probe !== null, line.slice(0, 400));

  if (probe !== null) {
    // ③ bridge 报的必须是内核真实错误码，不是 UI 编的
    eq('V10 bridge 报 KERNEL_LOCKED', probe.errorCode, 'KERNEL_LOCKED');
    check('V10 界面出现「已被占用」', probe.hasOccupiedText === true, String(probe.statusText).slice(0, 400));
    check('V10 界面给出锁路径', probe.hasLockPath === true, String(probe.statusText).slice(0, 400));
    check(
      'V10 界面给出占用进程 pid 或明确降级为「pid 未知」',
      probe.hasPidOrUnknown === true,
      String(probe.statusText).slice(0, 400),
    );
    check(
      'V10 界面说明不会附着已有实例',
      probe.hasNoAttachNotice === true,
      String(probe.statusText).slice(0, 400),
    );
    check('V10 界面不是空白页（有可见文本）', probe.hasVisibleText === true, '');
  }
}

// ---- 「不附着」必须是行为，不只是文案 ----
// 界面若真的"附着"了已有实例，表现会是：抢走/删掉别人的锁，或把 CLI 挤掉。
// 所以这里事后查验：锁文件仍在、CLI 进程仍活着。
console.log('\n--- V10 · 「不附着」的行为证据 ---');
check('V10 运行后锁文件仍存在（UI 没有清锁）', await exists(lockPath), lockPath);
check(
  'V10 运行后 CLI 进程仍存活（UI 没有挤掉占用者）',
  cli.exitCode === null && cli.signalCode === null,
  `exitCode=${String(cli.exitCode)} signalCode=${String(cli.signalCode)}`,
);

// 清理：先杀 UI 再杀 CLI（顺序反了会留下持锁进程）
try {
  cli.kill();
} catch {
  // 忽略
}
await new Promise((r) => setTimeout(r, 800));
await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);

summary('V10');
process.exit(exitCodeForFailures());
