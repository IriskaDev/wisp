/**
 * 补充用例 F · CLI 控制面端到端（design.md §4.5、risks E6 / E7）。
 *
 * 覆盖：
 *   - `node dist/main.js --data-dir ... --test-mode` 真实拉起：stdin 一行一个 JSON-RPC，
 *     stdout 一行一个响应
 *   - **token 不出现在锁文件 / 日志 / stdout**；CLI 不从锁文件领取凭据
 *   - 同一连接上挂起的请求不能挡住 halt（按 id 关联，不全局串行）
 *   - 第二个 CLI 启动被锁拒绝，且**不附着**已有实例
 *   - 带浏览器 Origin 的 WS 连接被拒
 *   - 未鉴权连接被拒
 *   - plugin 角色不能调控制面方法
 */

import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { randomBytes } from 'node:crypto';

import {
  check,
  eq,
  summary,
  exitCodeForFailures,
  makeDataDir,
  cleanup,
  PERSONA_OK,
  exists,
} from './lib/harness.mjs';

const repoRootPath = fileURLToPath(new URL('..', import.meta.url));
const mainPath = join(repoRootPath, 'dist', 'main.js');
const entryPath = join(repoRootPath, 'dist', 'kernel-entry.js');

/** 起一个真实的 CLI 进程（`node dist/main.js`），返回行式读写句柄。 */
async function spawnCli(dataDir, extraArgs = []) {
  const child = spawn(
    process.execPath,
    [mainPath, '--data-dir', dataDir, '--test-mode', ...extraArgs],
    { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, NODE_ENV: 'development' } },
  );

  const lines = [];
  const waiters = [];
  let stderr = '';

  const rl = createInterface({ input: child.stdout });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (trimmed === '') return;
    let parsed = null;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      parsed = { unparsed: trimmed };
    }
    lines.push(parsed);
    for (const w of [...waiters]) {
      if (w.match(parsed)) {
        waiters.splice(waiters.indexOf(w), 1);
        w.resolve(parsed);
      }
    }
  });

  child.stderr.on('data', (d) => {
    stderr += String(d);
  });

  // 退出/关流状态：`exit` 只代表进程结束，管道里可能还有未冲出的 stderr
  //（CLI 是 `write` 完立刻 `process.exit`）。判定"提前退出"要等 `close`，
  // 否则会把真实原因截断。
  let closed = false;
  child.once('close', () => {
    closed = true;
  });
  const settleStreams = async (maxWaitMs = 1000) => {
    if (closed) return;
    await new Promise((resolve) => {
      child.once('close', () => resolve());
      setTimeout(resolve, maxWaitMs);
    });
  };

  let nextId = 1;
  const call = (method, params = {}, timeoutMs = 25_000) => {
    const id = `cli-${nextId}`;
    nextId += 1;
    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`CLI RPC 超时：${method}`));
      }, timeoutMs);
      waiters.push({
        match: (p) => p.id === id,
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
      });
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    return promise;
  };

  /** 发请求但不等待（用于"挂起请求不能挡住 halt"）。 */
  const callNoWait = (method, params = {}) => {
    const id = `cli-fire-${nextId}`;
    nextId += 1;
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    return id;
  };

  const waitExit = (timeoutMs = 20_000) =>
    new Promise((resolve) => {
      if (child.exitCode !== null) {
        resolve(child.exitCode);
        return;
      }
      child.once('exit', (code) => resolve(code));
      setTimeout(() => resolve(null), timeoutMs);
    });

  // 等 CLI 打出"[cli] 内核就绪"（走 stderr）。
  //
  // ⚠️ 轮询必须同时看**子进程是否已退出**：被锁拒绝的那个 CLI 会立刻
  // 失败退出（`[cli] 失败: 内核启动失败 KERNEL_LOCKED…`，exit 1），
  // 早先这里只看文本，于是每次白等满 25s（S6 的唯一耗时来源）。
  // 现在提前退出就带着已捕获的 stdout/stderr 立刻报错。
  // 25s 只作**上限**保留：正常路径 1s 内返回。
  const startedAt = Date.now();
  while (!stderr.includes('内核就绪')) {
    if (child.exitCode !== null || child.signalCode !== null) {
      // 进程已结束，但管道里可能还有没冲出来的 stderr（CLI 是 write 完立刻 exit）
      await settleStreams();
      if (stderr.includes('内核就绪')) break;
      throw new Error(
        `CLI 未就绪且已提前退出（exitCode=${String(child.exitCode)} signalCode=${String(
          child.signalCode,
        )}）；stderr=${stderr.slice(-2000)}；stdout(尾 10 行)=${JSON.stringify(lines.slice(-10))}`,
      );
    }
    if (Date.now() - startedAt >= 25_000) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  if (!stderr.includes('内核就绪')) {
    throw new Error(`CLI 未就绪；stderr=${stderr}`);
  }

  return {
    child,
    call,
    callNoWait,
    waitExit,
    lines,
    stderrText: () => stderr,
    stdin: child.stdin,
    kill: () => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* 已退出 */
      }
    },
  };
}

// ===========================================================================
// 1. CLI 真实拉起 + 基本驱动
// ===========================================================================
console.log('=== 1. CLI 端到端 ===');

const dataDir = await makeDataDir('wisp-cli-');
let cli = null;

try {
  cli = await spawnCli(dataDir);

  const status = await cli.call('kernel.status');
  check('CLI 能拿到 kernel.status', status.result !== undefined, JSON.stringify(status));
  eq('status 显示 running', status.result.phase, 'running');
  eq('status 显示 testMode 可用（能建实体）', status.result.initialized, true);

  // ---- token 不外泄 ----
  const lockPath = join(dataDir, 'kernel', 'kernel.lock');
  const lockRaw = await readFile(lockPath, 'utf8');
  check('锁文件里没有 control token', !lockRaw.toLowerCase().includes('token'), lockRaw);
  check('锁文件里没有 Bearer', !lockRaw.includes('Bearer'));
  check(
    'stdout 里没有 token',
    !JSON.stringify(cli.lines).includes('Bearer'),
  );
  check(
    'stderr 里没有 token',
    !cli.stderrText().includes('Bearer') && !/token=[0-9a-f]{32,}/.test(cli.stderrText()),
  );
  check('CLI 没有写 token 发现文件', !(await exists(join(dataDir, 'kernel', 'control-token'))));

  // ---- 实体 + 对话 ----
  const created = await cli.call('entity.create', {
    displayName: 'CLI实体',
    persona: PERSONA_OK,
  });
  check('CLI 能创建实体', created.result?.id !== undefined, JSON.stringify(created));
  const entityId = created.result.id;

  const sent = await cli.call('user.send', { entityId, text: 'CLI 对话' });
  eq('CLI 能发用户消息并拿到终态', sent.result?.resultCode, 'ok');

  // ===========================================================================
  // 2. 挂起请求不能挡住 halt（按 id 关联，不全局串行）
  // ===========================================================================
  console.log('\n=== 2. 挂起请求不挡 halt ===');

  // 先把一条调用卡在 Gateway，让它保持挂起
  const armed = await cli.call('test.fault.arm', { phase: 'in-gateway' });
  eq('已挂起 in-gateway 故障', armed.result?.armed, 'in-gateway');

  const hangId = cli.callNoWait('user.send', { entityId, text: '会被卡住的请求' });

  // 等 checkpoint 出现在 stdout 通知里
  const logStart = Date.now();
  let checkpoint = null;
  while (checkpoint === null && Date.now() - logStart < 15_000) {
    checkpoint = cli.lines.find((l) => l.method === 'test.checkpoint') ?? null;
    if (checkpoint === null) await new Promise((r) => setTimeout(r, 50));
  }
  check('stdout 收到了 test.checkpoint 通知', checkpoint !== null);
  eq('checkpoint 阶段是 in-gateway', checkpoint?.params?.phase, 'in-gateway');

  // 在被卡住的情况下照常查询状态 / 急停
  const statusWhileHung = await cli.call('kernel.status', {}, 8000);
  check(
    '有请求挂起时 kernel.status 仍有响应',
    statusWhileHung.result !== undefined,
    JSON.stringify(statusWhileHung),
  );

  const haltWhileHung = await cli.call('kernel.halt', { reason: 'CLI 测试' }, 15_000);
  check(
    '有请求挂起时 kernel.halt 仍有响应（不被挂起请求挡住）',
    haltWhileHung.result !== undefined,
    JSON.stringify(haltWhileHung.error ?? haltWhileHung.result),
  );
  eq('halt 后 halted = true', haltWhileHung.result?.halted, true);

  // ---- 第二个 CLI 启动被锁拒绝，且不附着已有实例 ----
  console.log('\n=== 3. 第二个 CLI 被拒 ===');
  let secondError = null;
  try {
    const second = await spawnCli(dataDir);
    // 若真的起来了，立刻记下来（这将是失败证据）
    secondError = { started: true, stderr: second.stderrText() };
    second.kill();
  } catch (err) {
    secondError = { started: false, message: String(err?.message ?? err) };
  }
  eq('第二个 CLI 不能启动（被锁拒绝）', secondError.started, false);
  check(
    '第二个 CLI 的失败信息里提到锁',
    String(secondError.message ?? '').includes('锁') ||
      String(secondError.message ?? '').includes('KERNEL_LOCKED'),
    secondError.message,
  );

  // 释放迟到调用，让内核能正常停下
  if (checkpoint !== null) {
    await cli.call('test.fault.release', { checkpointId: checkpoint.params.checkpointId }).catch(
      () => undefined,
    );
  }
  void hangId;

  const stopResponse = await cli.call('kernel.stop', {}).catch(() => null);
  check('kernel.stop 有响应', stopResponse !== null);
  const code = await cli.waitExit();
  console.log(`CLI 退出码=${String(code)}`);
} finally {
  if (cli !== null) cli.kill();
  await cleanup(dataDir);
}

// ===========================================================================
// 4. 鉴权与角色负例（直接对 kernel-entry 的 WS 端点）
// ===========================================================================
console.log('\n=== 4. 鉴权 / Origin / 角色负例 ===');

const authDir = await makeDataDir('wisp-auth-');
let authChild = null;

try {
  const token = randomBytes(32).toString('hex');
  authChild = spawn(process.execPath, [entryPath], {
    env: {
      ...process.env,
      WISP_CONTROL_TOKEN: token,
      WISP_DATA_DIR: authDir,
      WISP_TEST_MODE: '1',
      WISP_STUB_MODE: 'respond',
    },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });

  const ready = await new Promise((resolve, reject) => {
    authChild.once('message', (msg) => {
      if (msg?.type === 'ready') resolve(msg);
      else reject(new Error(`启动失败：${JSON.stringify(msg)}`));
    });
    authChild.once('exit', (c) => reject(new Error(`提前退出 exit=${c}`)));
  });

  const WebSocket = (await import('ws')).default;

  // 4a. 无 token
  const noAuth = await new Promise((resolve) => {
    const ws = new WebSocket(ready.address);
    ws.on('unexpected-response', (_req, res) => resolve(res.statusCode));
    ws.on('error', () => resolve('error'));
    ws.on('open', () => {
      ws.close();
      resolve('opened');
    });
  });
  check('未鉴权连接被拒（非 101）', noAuth !== 'opened', String(noAuth));

  // 4b. 错误 token
  const wrongAuth = await new Promise((resolve) => {
    const ws = new WebSocket(ready.address, {
      headers: { authorization: 'Bearer wrong-token' },
    });
    ws.on('unexpected-response', (_req, res) => resolve(res.statusCode));
    ws.on('error', () => resolve('error'));
    ws.on('open', () => {
      ws.close();
      resolve('opened');
    });
  });
  check('错误 token 被拒', wrongAuth !== 'opened', String(wrongAuth));

  // 4c. 带浏览器 Origin
  const withOrigin = await new Promise((resolve) => {
    const ws = new WebSocket(ready.address, {
      headers: {
        authorization: `Bearer ${token}`,
        origin: 'https://evil.example.com',
      },
    });
    ws.on('unexpected-response', (_req, res) => resolve(res.statusCode));
    ws.on('error', () => resolve('error'));
    ws.on('open', () => {
      ws.close();
      resolve('opened');
    });
  });
  check('带浏览器 Origin 的连接被拒', withOrigin !== 'opened', String(withOrigin));

  // 4d. 正确 token 可以连
  const goodWs = await new Promise((resolve, reject) => {
    const ws = new WebSocket(ready.address, {
      headers: { authorization: `Bearer ${token}` },
    });
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });

  const rpc = (ws, method, params = {}) =>
    new Promise((resolve) => {
      const id = randomBytes(4).toString('hex');
      const handler = (data) => {
        const parsed = JSON.parse(String(data));
        if (parsed.id === id) {
          ws.off('message', handler);
          resolve(parsed);
        }
      };
      ws.on('message', handler);
      ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    });

  const goodStatus = await rpc(goodWs, 'kernel.status');
  check('正确 token 可以调控制面', goodStatus.result !== undefined);

  goodWs.close();

  // 4e. plugin 角色不能绕过（直接用 ControlApi 构造非 control 角色）
  const { Kernel: KernelClass } = await import('../dist/kernel/kernel.js');
  const { ControlApi: ControlApiClass } = await import('../dist/control/index.js');

  const localDir = await makeDataDir('wisp-role-');
  const k = new KernelClass({ dataDir: localDir, testMode: true });
  await k.start();
  try {
    for (const role of ['plugin', 'user', 'none']) {
      const api = new ControlApiClass({ kernel: k, capability: role });
      const res = await api.handle({
        jsonrpc: '2.0',
        id: 1,
        method: 'kernel.halt',
        params: {},
      });
      check(
        `角色 ${role} 不能调 kernel.halt`,
        res.error !== undefined,
        JSON.stringify(res.result ?? res.error?.data),
      );
      eq(
        `角色 ${role} 的拒绝码是 UNAUTHORIZED`,
        res.error?.data?.code,
        'UNAUTHORIZED',
      );
    }

    // control 角色可以
    const controlApi = new ControlApiClass({ kernel: k, capability: 'control' });
    const ok = await controlApi.handle({
      jsonrpc: '2.0',
      id: 2,
      method: 'kernel.status',
      params: {},
    });
    check('control 角色可以调控制面', ok.result !== undefined);
  } finally {
    await k.stop().catch(() => undefined);
    await cleanup(localDir);
  }
} finally {
  if (authChild !== null) {
    try {
      authChild.kill('SIGKILL');
    } catch {
      /* 已退出 */
    }
  }
  await cleanup(authDir);
}

summary('CLI 与鉴权');
process.exit(exitCodeForFailures());
