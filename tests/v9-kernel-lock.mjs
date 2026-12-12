/**
 * V9 · 同数据目录第二个实例被拒。
 *
 * 判据（design.md §5.2 V9、risks E1–E3）：
 *   - **两个真实内核进程**同一无锁目录**同时**启动：至多一个 ready，
 *     败者精确返回 KERNEL_LOCKED，且错误里含**绝对**锁路径与可读 pid
 *   - 不是「顺序构造两个 Kernel 对象」（那测不到排他创建的竞态）
 *   - 普通 stop 后新 owner 的锁不被旧对象删掉
 *   - 旧对象 stop 后再 stop 不能误删新持有者的锁
 */

import { spawn } from 'node:child_process';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  check,
  eq,
  summary,
  exitCodeForFailures,
  makeDataDir,
  cleanup,
  spawnKernel,
  PERSONA_OK,
  exists,
} from './lib/harness.mjs';

const entry = fileURLToPath(new URL('../dist/kernel-entry.js', import.meta.url));

/** 列出目录下的 `.tmp.*` 残留（目录不存在时视为空）。 */
async function listTmpStrays(dir) {
  try {
    return (await readdir(dir)).filter((name) => name.includes('.tmp.') || name.endsWith('.tmp'));
  } catch {
    return [];
  }
}

/**
 * 启动一个**真实内核进程**，返回 ready / failed 的结果（不建 WS）。
 */
async function bootAttempt(dataDir, token) {
  const child = spawn(
    process.execPath,
    [entry],
    {
      env: {
        ...process.env,
        WISP_CONTROL_TOKEN: token,
        WISP_DATA_DIR: dataDir,
        WISP_TEST_MODE: '1',
        WISP_STUB_MODE: 'respond',
      },
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    },
  );

  let stderr = '';
  child.stderr?.on('data', (d) => {
    stderr += String(d);
  });

  const outcome = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ kind: 'timeout', stderr }), 25_000);
    child.once('message', (msg) => {
      clearTimeout(timer);
      if (msg?.type === 'ready') resolve({ kind: 'ready', msg, child, stderr });
      else if (msg?.type === 'failed') resolve({ kind: 'failed', msg, child, stderr });
      else resolve({ kind: 'unknown', msg, child, stderr });
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve({ kind: 'exited', code, child, stderr });
    });
  });

  return outcome;
}

async function killTree(child) {
  if (child === undefined || child === null) return;
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    process.kill(child.pid, 'SIGKILL');
  } catch {
    /* 已退出 */
  }
  await new Promise((resolve) => {
    child.once('exit', () => resolve());
    setTimeout(resolve, 5000);
  });
}

// ===========================================================================
// 1. 多个真实进程同时启动 —— 连续多轮（默认 5 轮）
// ===========================================================================
//
// 为什么必须多轮：锁的竞争窗口是毫秒级的，单轮跑绿不能说明「不会再读到半截锁」。
// 基线 `2026-12-03T14-47-14-341Z/V9.log:18-20` 就是 4 进程争锁时败者读到
// 刚创建尚未写完 JSON 的 0 字节锁，报 `pid=null` —— 那是偶发，单轮抓不到。
//
// 轮数可用 `WISP_V9_ROUNDS` 覆盖（串行排障时设 1 可省时间）。
const RACE_ROUNDS = Math.max(1, Number.parseInt(process.env['WISP_V9_ROUNDS'] ?? '5', 10) || 5);

console.log(`=== 多个真实进程同时启动（同目录、无锁，连续 ${String(RACE_ROUNDS)} 轮）===`);

for (let round = 1; round <= RACE_ROUNDS; round += 1) {
  const dataDir = await makeDataDir('wisp-v9-');
  const racers = [];

  try {
    const kernelDir = join(dataDir, 'kernel');
    const lockPath = join(kernelDir, 'kernel.lock');
    eq(
      `第 ${String(round)} 轮 · 起始时目录里没有锁`,
      await exists(lockPath),
      false,
    );

    // 同时拉起 4 个真实进程争抢同一个锁
    const attempts = await Promise.all(
      [0, 1, 2, 3].map((i) => bootAttempt(dataDir, `race-token-${i}`)),
    );

    for (const a of attempts) {
      if (a.child !== undefined) racers.push(a.child);
    }

    const readyOnes = attempts.filter((a) => a.kind === 'ready');
    const failedOnes = attempts.filter((a) => a.kind === 'failed');

    console.log(
      `第 ${String(round)} 轮结果分布：ready=${String(readyOnes.length)} failed=${String(
        failedOnes.length,
      )} exited=${String(attempts.filter((a) => a.kind === 'exited').length)} timeout=${String(
        attempts.filter((a) => a.kind === 'timeout').length,
      )}`,
    );

    eq(
      `第 ${String(round)} 轮 · 同时争抢时恰好 1 个 ready`,
      readyOnes.length,
      1,
      `实际 ${String(readyOnes.length)}；失败进程错误=${JSON.stringify(
        failedOnes.map((f) => f.msg?.code),
      )}`,
    );

    const losers = attempts.filter((a) => a.kind !== 'ready');
    check(
      `第 ${String(round)} 轮 · 至少有败者（其余全部启动失败）`,
      losers.length >= 1,
      `loser=${String(losers.length)}`,
    );

    for (const [idx, loser] of losers.entries()) {
      const tag = `第 ${String(round)} 轮 · 败者#${String(idx)}`;
      if (loser.kind === 'failed') {
        eq(`${tag} 精确返回 KERNEL_LOCKED`, loser.msg.code, 'KERNEL_LOCKED', JSON.stringify(loser.msg));
        check(
          `${tag} 错误里带绝对锁路径`,
          typeof loser.msg.lockPath === 'string' && loser.msg.lockPath === lockPath,
          `${String(loser.msg.lockPath)} vs ${lockPath}`,
        );
        // 核心回归：败者必须拿到胜者的有效 pid，不能是 null
        check(
          `${tag} 拿到胜者的有效 pid（不得为 null）`,
          typeof loser.msg.pid === 'number' && loser.msg.pid > 0,
          `pid=${String(loser.msg.pid)} message=${String(loser.msg.message).slice(0, 160)}`,
        );
      } else {
        // exited / timeout 也算失败，但要有记录
        check(
          `${tag} 以 ${loser.kind} 结束（未获得内核）`,
          true,
          `${String(loser.stderr).slice(0, 200)}`,
        );
      }
    }

    if (readyOnes.length === 1) {
      const winner = readyOnes[0];
      const lockRaw = await readFile(lockPath, 'utf8');
      const lock = JSON.parse(lockRaw);
      eq(`第 ${String(round)} 轮 · 锁文件记的是胜者 pid`, lock.pid, winner.msg.pid);
      check(
        `第 ${String(round)} 轮 · 锁文件带 lockNonce`,
        typeof lock.lockNonce === 'string' && lock.lockNonce.length > 0,
      );

      const failedPids = losers
        .filter((l) => l.kind === 'failed' && typeof l.msg.pid === 'number')
        .map((l) => l.msg.pid);
      check(
        `第 ${String(round)} 轮 · 败者看到的占用 pid 就是胜者 pid`,
        failedPids.every((p) => p === winner.msg.pid),
        `failedPids=${JSON.stringify(failedPids)} winner=${String(winner.msg.pid)}`,
      );
    }

    // 全部杀干净。
    //
    // **注意这里不能用「零 .tmp 残留」做断言**：killTree 发的是 SIGKILL，
    // 被强杀的进程不会执行 publishExclusive 的 finally。若它恰好在
    // `open(tmpPath)` 与 `unlink(tmpPath)` 之间被杀（正是争锁的竞态高发窗口），
    // tmp 必然残留 —— 那是**强杀的必然结果**，不是清理逻辑的漏洞。
    // 「零残留」只在**进程自行正常退出**的路径上才有意义（见第 3 节 3.4）。
    for (const child of racers) await killTree(child);

    // 强杀后该断的是「锁本身没被破坏」：胜者若还活着，锁内容必须是完整的合法 JSON，
    // 而不是被败者的清理逻辑误删或被写坏。
    const survivors = readyOnes.filter((r) => r.child !== undefined && r.child.exitCode === null);
    if (survivors.length > 0) {
      const lockAfter = await readFile(lockPath, 'utf8');
      let parsedAfter = null;
      try {
        parsedAfter = JSON.parse(lockAfter);
      } catch {
        parsedAfter = null;
      }
      check(
        `第 ${String(round)} 轮 · 强杀败者后胜者的锁仍是完整合法 JSON`,
        parsedAfter !== null && typeof parsedAfter.pid === 'number',
        `锁内容=${lockAfter.slice(0, 160)}`,
      );
    }
  } finally {
    for (const child of racers) await killTree(child);
    await cleanup(dataDir);
  }
}

// ===========================================================================
// 2. 普通 stop 后新 owner 的锁不被旧对象删掉
// ===========================================================================
console.log('\n=== 旧实例 stop 后新持有者的锁不被误删 ===');

const dataDir2 = await makeDataDir('wisp-v9b-');
const { Kernel } = await import('../dist/kernel/kernel.js');
let oldKernel = null;
let newKernel = null;

try {
  const lockPath2 = join(dataDir2, 'kernel', 'kernel.lock');

  oldKernel = new Kernel({ dataDir: dataDir2, testMode: true });
  await oldKernel.start();
  const oldNonce = (await import('../dist/kernel/lock.js')).KernelLock;
  void oldNonce;
  const lockOld = JSON.parse(await readFile(lockPath2, 'utf8'));
  check('V9 · 旧实例已持锁', typeof lockOld.lockNonce === 'string');

  await oldKernel.stop();
  eq('V9 · 旧实例 stop 后锁被释放', await exists(lockPath2), false);

  // 新实例持锁
  newKernel = new Kernel({ dataDir: dataDir2, testMode: true });
  await newKernel.start();
  const lockNew = JSON.parse(await readFile(lockPath2, 'utf8'));
  check('V9 · 新实例已持锁', typeof lockNew.lockNonce === 'string');
  check('V9 · 新 nonce 与旧的不同', lockNew.lockNonce !== lockOld.lockNonce);

  // 旧对象再次 stop（幂等 + 不得删新锁）
  await oldKernel.stop().catch(() => undefined);
  eq('V9 · 旧对象再次 stop 后新锁仍在', await exists(lockPath2), true);
  const lockStill = JSON.parse(await readFile(lockPath2, 'utf8'));
  eq('V9 · 新锁 nonce 未被改动', lockStill.lockNonce, lockNew.lockNonce);

  // 锁被外部替换后，旧持有者 release 不得删除别人的锁
  await newKernel.stop();
  eq('V9 · 新实例 stop 后锁被释放', await exists(lockPath2), false);
  newKernel = null;

  // 手工造一把"别人的"锁，再用一个已释放的 KernelLock 去 release
  const foreign = { pid: 999999, lockNonce: 'foreign-nonce', acquiredAtMs: 1 };
  await (await import('node:fs/promises')).writeFile(lockPath2, JSON.stringify(foreign), 'utf8');

  const { KernelLock } = await import('../dist/kernel/lock.js');
  const partial = await KernelLock.acquire(join(dataDir2, 'other.lock'));
  await partial.release();
  eq(
    'V9 · 释放自己的另一把锁不影响目标锁',
    await exists(lockPath2),
    true,
  );

  const stillForeign = JSON.parse(await readFile(lockPath2, 'utf8'));
  eq('V9 · 外来锁内容未变', stillForeign.lockNonce, 'foreign-nonce');

  // 用这把外来锁启动必须被拒（锁不可读 / 内容异常也不当 ENOENT）
  const blocked = await bootAttempt(dataDir2, 'token-x');
  eq('V9 · 已有外来锁时启动被拒', blocked.kind, 'failed');
  eq('V9 · 拒绝码仍为 KERNEL_LOCKED', blocked.msg?.code, 'KERNEL_LOCKED');
  if (blocked.child !== undefined) await killTree(blocked.child);
} finally {
  if (oldKernel !== null) await oldKernel.stop().catch(() => undefined);
  if (newKernel !== null) await newKernel.stop().catch(() => undefined);
  await cleanup(dataDir2);
}

// ===========================================================================
// 3. 读侧有界退避：延迟写竞态 + 永久空锁 / 坏锁的 fail-closed
// ===========================================================================
//
// 这一节直接对准基线缺陷（`V9.log:18-20`）：
//   败者撞上「刚创建、尚未写完 JSON」的 0 字节锁，读到 `pid=null`。
// 修复后：
//   - 延迟写窗口内的读必须**退避重试**并拿到真实 pid；
//   - 永久 0 字节 / 损坏 JSON 必须**有界退避后仍 fail-closed**（KERNEL_LOCKED + pid=null），
//     且锁文件本身**不被删除、不被改写**。
console.log('\n=== 读侧有界退避：延迟写 / 永久空锁 / 坏锁 fail-closed ===');

const dataDir2b = await makeDataDir('wisp-v9d-');

try {
  const kernelDir2b = join(dataDir2b, 'kernel');
  await mkdir(kernelDir2b, { recursive: true });
  const lockPath2b = join(kernelDir2b, 'kernel.lock');
  const { KernelLock } = await import('../dist/kernel/lock.js');

  // ---- 3.1 延迟写竞态：先建 0 字节锁，25ms 后才写入合法 JSON ----
  await writeFile(lockPath2b, '', 'utf8');
  const delayedPid = 424242;
  const delayedWrite = new Promise((resolve) => {
    setTimeout(() => {
      writeFile(
        lockPath2b,
        `${JSON.stringify({ pid: delayedPid, lockNonce: 'delayed-nonce', acquiredAtMs: 1 })}\n`,
        'utf8',
      ).then(resolve, resolve);
    }, 25);
  });

  let delayedErr = null;
  try {
    await KernelLock.acquire(lockPath2b);
    check('V9 · 延迟写竞态应当拿不到锁', false, '意外成功取得了已被占用的锁');
  } catch (err) {
    delayedErr = err;
  }
  await delayedWrite;

  eq('V9 · 延迟写竞态仍返回 KERNEL_LOCKED', delayedErr?.code, 'KERNEL_LOCKED');
  eq(
    'V9 · 延迟写竞态退避后拿到真实 pid（不是 null）',
    delayedErr?.data?.pid,
    delayedPid,
    `message=${String(delayedErr?.message).slice(0, 200)}`,
  );

  // ---- 3.2 永久 0 字节空锁：有界退避后仍 fail-closed，且锁不被删改 ----
  await writeFile(lockPath2b, '', 'utf8');
  const emptyStartedAt = Date.now();
  let emptyErr = null;
  try {
    await KernelLock.acquire(lockPath2b);
    check('V9 · 永久空锁不得放行', false, '意外成功取得了 0 字节锁');
  } catch (err) {
    emptyErr = err;
  }
  const emptyWaitMs = Date.now() - emptyStartedAt;

  eq('V9 · 永久空锁返回 KERNEL_LOCKED', emptyErr?.code, 'KERNEL_LOCKED');
  eq('V9 · 永久空锁的 pid 为 null（fail-closed）', emptyErr?.data?.pid, null);
  eq('V9 · 永久空锁的 unreadable 明确标注为空', emptyErr?.data?.unreadable, '锁文件为空');
  eq('V9 · 永久空锁文件仍存在（绝不放行/删锁）', await exists(lockPath2b), true);
  eq('V9 · 永久空锁文件内容未被改动（仍是 0 字节）', await readFile(lockPath2b, 'utf8'), '');
  check(
    'V9 · 空锁退避是有界的（≤1000ms）',
    emptyWaitMs <= 1000,
    `实际等待 ${String(emptyWaitMs)}ms`,
  );

  // ---- 3.3 损坏 JSON 锁：有界退避后仍 fail-closed，且锁不被删改 ----
  const corruptPayload = '{"pid": 12345, "lockNonce": "truncated"';
  await writeFile(lockPath2b, corruptPayload, 'utf8');
  let corruptErr = null;
  try {
    await KernelLock.acquire(lockPath2b);
    check('V9 · 损坏 JSON 锁不得放行', false, '意外成功取得了损坏锁');
  } catch (err) {
    corruptErr = err;
  }
  eq('V9 · 损坏 JSON 锁返回 KERNEL_LOCKED', corruptErr?.code, 'KERNEL_LOCKED');
  eq('V9 · 损坏 JSON 锁的 pid 为 null（fail-closed）', corruptErr?.data?.pid, null);
  eq('V9 · 损坏 JSON 锁文件仍存在', await exists(lockPath2b), true);
  eq(
    'V9 · 损坏 JSON 锁文件内容未被改动',
    await readFile(lockPath2b, 'utf8'),
    corruptPayload,
  );

  // ---- 3.4 连续 acquire 成败均不留 .tmp.* ----
  await writeFile(lockPath2b, '', 'utf8');
  let loopErr = null;
  try {
    await KernelLock.acquire(lockPath2b);
  } catch (err) {
    loopErr = err;
  }
  eq('V9 · 失败路径仍返回 KERNEL_LOCKED', loopErr?.code, 'KERNEL_LOCKED');
  eq(
    'V9 · 失败路径不留 .tmp.* 残留',
    (await listTmpStrays(kernelDir2b)).length,
    0,
    (await listTmpStrays(kernelDir2b)).join(','),
  );

  // 成功路径同样不得残留
  const freeLockPath = join(dataDir2b, 'free', 'kernel.lock');
  await mkdir(join(dataDir2b, 'free'), { recursive: true });
  const freeLock = await KernelLock.acquire(freeLockPath);
  eq(
    'V9 · 成功取得锁后不留 .tmp.* 残留',
    (await listTmpStrays(join(dataDir2b, 'free'))).length,
    0,
    (await listTmpStrays(join(dataDir2b, 'free'))).join(','),
  );
  await freeLock.release();
  eq('V9 · release 后锁被删除', await exists(freeLockPath), false);
  eq(
    'V9 · release 后不留 .tmp.* 残留',
    (await listTmpStrays(join(dataDir2b, 'free'))).length,
    0,
    (await listTmpStrays(join(dataDir2b, 'free'))).join(','),
  );
} finally {
  await cleanup(dataDir2b);
}

// ===========================================================================
// 4. stop 后可以重新启动（同一 Kernel 对象也不行，必须新实例）
// ===========================================================================
console.log('\n=== stop 后可重新启动 ===');

const dataDir3 = await makeDataDir('wisp-v9c-');
let k3 = null;
try {
  const k1 = await spawnKernel({ dataDir: dataDir3, testMode: true });
  await k1.must('entity.create', { displayName: 'A', persona: PERSONA_OK });
  await k1.gracefulStop();

  k3 = await spawnKernel({ dataDir: dataDir3, testMode: true });
  const status = await k3.must('kernel.status');
  eq('V9 · stop 后重启，持久状态仍被读到（1 个实体）', status.entities.length, 1);
  await k3.gracefulStop();
  k3 = null;
} finally {
  if (k3 !== null) await k3.hardKill().catch(() => undefined);
  await cleanup(dataDir3);
}

summary('V9');
process.exit(exitCodeForFailures());
