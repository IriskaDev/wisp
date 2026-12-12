/**
 * V1–V12 共用的测试工具（过程内 / 跨进程两种形态）。
 *
 * 纪律：
 *   - 每个用例使用**隔离临时 dataDir**，不动 ~/.wisp。
 *   - 强杀由**外部夹具**执行（父进程 kill 子进程），不用 process.exit() 假装强杀。
 *   - 重启前只清理已确认死亡实例的 `kernel/kernel.lock`；
 *     **绝不**删除 state / journal / DB / 整个 kernel 目录。
 */

import { fork } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, unlink, writeFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

export const repoRoot = fileURLToPath(new URL('../..', import.meta.url));

let failures = 0;
let skips = 0;
const records = [];

/**
 * 一条**真正执行过**的断言。
 *
 * `ok` 必须是实测结果。**不要**用 `check(name, true, 'skipped…')` 表示"没跑"——
 * 那会把"没测"记成"通过"，让回归报警器变哑（第 2 轮复审 B2-P1-1）。
 * 没跑请用 `skip()`。
 */
export function check(name, ok, detail = undefined) {
  // 防御 1：历史写法 `check(name, true, 'skipped…')` 在这里直接炸。
  if (ok === true && typeof detail === 'string' && /^skipped/i.test(detail)) {
    throw new Error(
      `check() 不接受 skip 语义：${name}。请改用 skip()（B2-P1-1）。`,
    );
  }
  // 防御 2（只告警不拦截）：`check(name, true)` 且没有 detail。
  //
  // 这类写法在既有 830 条断言里很常见（前面的计算已经得出结论，这里只做记录），
  // 直接拦截会把整套回归打崩 —— 那不是修 B3-P1-3，那是把既有测试当敌人。
  // 真正要禁的是「平台分支里把没跑记成通过」，那类代码已全部改成 skip()；
  // 这里保留一条显式告警，让新写的这类代码在日志里可见，但不阻断。
  if (ok === true && detail === undefined) {
    console.log(`WARN  ${name} — ok 为字面量 true 且无 detail；若非"前面的计算已证明"，请改用 skip()（B3-P1-3）`);
  }
  // 统一 PASS 判定：只有严格 true 才算通过（B3-P2-2：原实现用 `if (ok)`，
  // 与上面的 `ok === true` 防御口径不一致，truthy 值会绕过防御又计通过）。
  const passed = ok === true;
  records.push({ name, ok: passed, detail });
  if (passed) {
    console.log(`PASS  ${name}${detail === undefined ? '' : ` — ${detail}`}`);
  } else {
    failures += 1;
    console.log(`FAIL  ${name}${detail === undefined ? '' : ` — ${detail}`}`);
  }
  return passed;
}

/**
 * 一条**因为环境/语义限制而没有执行**的用例。
 *
 * 不进入 records，不计通过，也不计失败；单独在汇总里报 SKIP 数。
 * `verify-step0.mjs` 据此区分 PASS / SKIP / FAIL。
 */
export function skip(name, reason) {
  skips += 1;
  console.log(`SKIP  ${name} — ${reason}`);
  return true;
}

export function eq(name, actual, expected, extra = '') {
  return check(
    name,
    Object.is(actual, expected),
    `期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}${extra === '' ? '' : `；${extra}`}`,
  );
}

export function summary(label) {
  const failed = records.filter((r) => !r.ok);
  const parts = [`PASS ${records.length - failed.length}`];
  if (skips > 0) parts.push(`SKIP ${skips}`);
  parts.push(`FAIL ${failed.length}`);

  // 0 项执行 = 什么都没测，不能算"全部通过"（B2-P1-2 的 harness 层保护）。
  if (records.length === 0) {
    console.log(`\n[${label}] 未执行任何断言（PASS 0 / SKIP ${skips}）`);
    return false;
  }

  // 部分跳过也要有阈值（B3-P2-5）：99 条 skip + 1 条 pass 不许全绿。
  // 规则：skip 数不得超过已执行断言数；超过说明这条链路基本没被验证。
  if (skips > records.length) {
    console.log(
      `\n[${label}] 跳过过多（SKIP ${skips} > 已执行 ${records.length}）：该套件不足以构成有效验证`,
    );
    return false;
  }

  console.log(
    `\n[${label}] ${failed.length === 0 ? '全部通过' : `失败 ${failed.length} 项`}（${parts.join(' / ')}，共 ${records.length} 项断言）`,
  );
  return failed.length === 0;
}

/** 本 suite 实际执行了几条断言（0 表示什么都没测）。 */
export function executedCount() {
  return records.length;
}

/** 本 suite 跳过几条。 */
export function skippedCount() {
  return skips;
}

export function exitCodeForFailures() {
  // 0 项执行同样不能给 0（B2-P1-2）。返回专用码 2 = 整包跳过。
  if (records.length === 0) return 2;
  if (failures !== 0) return 1;
  // 跳过过多 → 该套件不构成有效验证
  if (skips > records.length) return 1;
  return 0;
}

/**
 * 轮询 `pred()` 直到为真或超时（**正向**等待：等某状态成立才继续）。
 *
 * 用途：替换「无条件 `await flush(ms)` 硬睡一段固定时间」的盲等。
 *
 * 语义与纪律：
 *   - `pred` 可以返回 Promise；抛错视为「尚未成立」（继续等，不立刻炸）。
 *   - 超时抛错，错误信息带**超时值**与**最后一次观测概要**（由 `describe` 提供，
 *     缺省取最后一次 predicate 的返回值），便于定位卡在哪一步。
 *   - 用 `setTimeout` 让出事件循环，**不忙等**。
 *
 * ⚠️ **负向断言禁止使用本函数**。典型反例：「并发乱序不得覆盖」「防抖窗口内不得
 * 发请求」「删了就不该再出现」—— 这类必须**等满窗口**再断言「没发生」，
 * 提前返回等于把「还没发生」当成「不会发生」，是假绿。
 *
 * @param {() => unknown} pred 谓词；真值即「已成立」
 * @param {number} timeoutMs 上限（保留原盲等时长作上限，超时即保持原有时序语义）
 * @param {number} intervalMs 轮询间隔
 * @param {string|(() => string)} describe 超时时的观测概要
 */
export async function waitForCondition(pred, timeoutMs = 2000, intervalMs = 10, describe = undefined) {
  const startedAt = Date.now();
  let last;
  let lastError;
  for (;;) {
    try {
      last = await pred();
      lastError = undefined;
    } catch (err) {
      last = undefined;
      lastError = err;
    }
    if (last) return last;
    if (Date.now() - startedAt >= timeoutMs) {
      let observed;
      if (typeof describe === 'function') {
        try {
          observed = describe();
        } catch (err) {
          observed = `<describe 抛错：${err instanceof Error ? err.message : String(err)}>`;
        }
      } else if (describe !== undefined) {
        observed = describe;
      } else {
        observed = String(lastError === undefined ? last : `已抛出 ${String(lastError)}`);
      }
      throw new Error(
        `waitForCondition 超时（${timeoutMs}ms，间隔 ${intervalMs}ms）；最后一次观测：${String(observed).slice(0, 800)}`,
      );
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

export async function makeDataDir(prefix = 'wisp-v-') {
  return mkdtemp(join(tmpdir(), prefix));
}

export async function writeLimits(dir, limits) {
  const path = join(dir, 'limits.json');
  await writeFile(path, JSON.stringify(limits), 'utf8');
  return path;
}

export async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

export async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// 跨进程内核
// ---------------------------------------------------------------------------

/**
 * 拉起一个**真实的** kernel-entry 子进程。
 * token 只经子进程环境交付；父进程从 IPC 只拿 ready 地址 / pid / bootId。
 */
export async function spawnKernel(options) {
  const entry = fileURLToPath(new URL('../../dist/kernel-entry.js', import.meta.url));
  const token = randomBytes(32).toString('hex');

  const child = fork(entry, [], {
    env: {
      ...process.env,
      WISP_CONTROL_TOKEN: token,
      WISP_DATA_DIR: options.dataDir,
      ...(options.limitsFile === undefined ? {} : { WISP_LIMITS_FILE: options.limitsFile }),
      WISP_STUB_MODE: options.stubMode ?? 'respond',
      WISP_TEST_MODE: options.testMode === false ? '0' : '1',
      ...(options.useHttpGateway === true ? { WISP_HTTP_GATEWAY: '1' } : {}),
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });

  let stderr = '';
  child.stderr?.on('data', (d) => {
    stderr += String(d);
  });
  child.stdout?.on('data', () => undefined);

  const ready = await new Promise((resolveReady, rejectReady) => {
    const timer = setTimeout(() => {
      rejectReady(new Error(`内核启动超时；stderr=${stderr}`));
    }, 30_000);
    child.once('message', (msg) => {
      clearTimeout(timer);
      if (msg?.type === 'ready') {
        resolveReady(msg);
        return;
      }
      if (msg?.type === 'failed') {
        rejectReady(Object.assign(new Error(msg.message), { code: msg.code }));
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      rejectReady(new Error(`内核提前退出 exit=${code}；stderr=${stderr}`));
    });
  });

  const ws = new WebSocket(ready.address, {
    headers: { authorization: `Bearer ${token}` },
  });
  const notifications = [];
  const pending = new Map();
  let nextId = 1;

  ws.on('message', (data) => {
    const parsed = JSON.parse(String(data));
    if (parsed.id !== undefined && parsed.id !== null && pending.has(parsed.id)) {
      const { resolve } = pending.get(parsed.id);
      pending.delete(parsed.id);
      resolve(parsed);
      return;
    }
    if (typeof parsed.method === 'string') notifications.push(parsed);
  });

  await new Promise((resolveOpen, rejectOpen) => {
    ws.once('open', () => resolveOpen());
    ws.once('error', rejectOpen);
  });

  const rpc = (method, params = {}) => {
    const id = nextId;
    nextId += 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`RPC 超时：${method}`));
      }, 30_000);
      pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
      });
      ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    });
  };

  /** 发请求并返回 result；出错时返回 {error}。 */
  const call = async (method, params = {}) => {
    const res = await rpc(method, params);
    return res;
  };

  /** 发请求并要求成功，返回 result。 */
  const must = async (method, params = {}) => {
    const res = await rpc(method, params);
    if (res.error !== undefined) {
      throw new Error(`${method} 失败：${res.error.data.code} ${res.error.message}`);
    }
    return res.result;
  };

  /**
   * 等到**新的**某个 test.checkpoint 出现。
   * `since` 是上次看到的位置，避免拿到历史里的同阶段 checkpoint 而误判。
   */
  const waitCheckpoint = async (phase, since = 0, timeoutMs = 15_000) => {
    const startedAt = Date.now();
    let cursor = since;
    for (;;) {
      for (; cursor < notifications.length; cursor += 1) {
        const n = notifications[cursor];
        if (
          n.method === 'test.checkpoint' &&
          n.params.phase === phase
        ) {
          return n.params;
        }
      }
      if (Date.now() - startedAt > timeoutMs) {
        throw new Error(`等待 checkpoint ${phase} 超时（已扫描 ${notifications.length} 条通知）`);
      }
      await new Promise((r) => setTimeout(r, 20));
    }
  };

  /** 当前通知游标（配合 waitCheckpoint 的 since 使用）。 */
  const cursor = () => notifications.length;

  /**
   * 等子进程退出，最多等 `timeoutMs`。
   *
   * **必须 clearTimeout**：裸 `setTimeout(resolve, 15_000)` 在子进程正常退出时不会被取消，
   * 那个 timer 句柄会让事件循环继续存活到超时为止 —— 套件所有断言早已跑完，
   * 进程却还要多挂 15s（MK20 从 16.9s 降到 2.0s 的关键就是这一处）。
   * 全仓 60 个套件里凡起过 kernel 的都受影响。
   */
  const waitExit = (child, timeoutMs) =>
    new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve();
        return;
      }
      let timer = null;
      const done = () => {
        if (timer !== null) clearTimeout(timer);
        timer = null;
        // 超时分支也要摘掉监听器：否则长生命周期里 exit 监听器会在 child 上累积
        // （每个套件虽只起 1 个内核，但 MaxListeners 超阈值仍会告警）。
        child.removeListener('exit', done);
        resolve();
      };
      child.once('exit', done);
      timer = setTimeout(done, timeoutMs);
      timer.unref?.();
    });

  /**
   * 真强杀：从父进程杀子进程。Windows 上 Node 的 SIGKILL 走 TerminateProcess，
   * 不触发 JS 退出清理 —— 这是真强杀，不是 process.exit()。
   */
  const hardKill = async () => {
    try {
      ws.close();
    } catch {
      /* 已关闭 */
    }
    const pid = child.pid;
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* 已退出 */
    }
    await waitExit(child, 10_000);
    return { pid, stderr };
  };

  /** 优雅停止（走 kernel.stop 控制面，不是 OS 信号）。 */
  const gracefulStop = async () => {
    try {
      await rpc('kernel.stop', {});
    } catch {
      /* 连接可能先断 */
    }
    await waitExit(child, 15_000);
    try {
      ws.close();
    } catch {
      /* 已关闭 */
    }
    return { stderr };
  };

  const readyInfo = ready;

  return {
    child,
    token,
    ready: readyInfo,
    pid: readyInfo.pid ?? child.pid,
    bootId: readyInfo.bootId,
    address: readyInfo.address,
    call,
    must,
    rpc,
    notifications,
    waitCheckpoint,
    cursor,
    hardKill,
    gracefulStop,
    stderrText: () => stderr,
  };
}

/** pid 是否仍然存在。 */
export function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

/**
 * 强杀后重启前的唯一允许清理：删除**已确认死亡**实例的 kernel.lock。
 * 断言：目标确实是本次 dataDir 下的绝对路径，且 state / journal / DB 全部保留。
 */
export async function clearDeadLock(dataDir, pid) {
  if (pidAlive(pid)) {
    throw new Error(`拒绝清锁：pid ${pid} 仍存活`);
  }
  const lockPath = join(dataDir, 'kernel', 'kernel.lock');
  if (!lockPath.startsWith(dataDir)) {
    throw new Error(`拒绝清锁：路径不在 dataDir 内：${lockPath}`);
  }
  if (existsSync(lockPath)) {
    await unlink(lockPath);
  }
  // 证明没有顺手清掉持久数据
  return {
    lockPath,
    stateKept: existsSync(join(dataDir, 'kernel', 'state.json')),
    journalKept: existsSync(join(dataDir, 'kernel', 'quota.journal')),
  };
}

export async function cleanup(dataDir) {
  await rm(dataDir, { recursive: true, force: true });
}

export const PERSONA_OK = {
  identity: '我是小澄，一个只在这台机器上运行的陪伴实体。\n',
  conduct: '先确认需求再动手；不确定时不要编造。\n',
  speechStyle: '唔，先确认下，你要哪份文件？\n',
};
