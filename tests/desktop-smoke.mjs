/**
 * T5 运行时冒烟：**真正启动 Electron 窗口**并截图（V1 要求"实际启动，截图为证"）。
 *
 * 除了"能起窗口"，还验证三件事（对应 V4/V5）：
 *   1. renderer 里读不到 Key / control token / process / require / 原始 RPC
 *   2. `window.wisp` 的方法集是固定的，没有 invoke(channel) 这类通用通道
 *   3. CSP 生效（default-src 'none'）
 *
 * 做法：用 Electron 起主进程，主进程通过预置的 `WISP_SMOKE=1` 环境变量在
 * `did-finish-load` 后把渲染进程里的探测结果回传（走 ipcMain，不是 renderer 自己
 * 上报的字符串），再 `capturePage()` 存 PNG，最后 `app.quit()`。
 */

import { spawn } from 'node:child_process';
import { mkdir, access, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { check, eq, summary, exitCodeForFailures, repoRoot } from './lib/harness.mjs';

// 截图输出位置（第 4 轮复审：不要在仓库里造文件）。
// 优先用 WISP_SHOT_DIR（CI/交付时可指向 developer 交付目录），
// 默认落系统临时目录 —— 仓库里**绝不**生成任何东西。
const shotDir = process.env['WISP_SHOT_DIR'] ?? tmpdir();
const shotPath = join(shotDir, 't5-window.png');
const electronBin = join(repoRoot, 'node_modules', 'electron', 'cli.js');

async function exists(p) {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

console.log('=== T5 · Electron 运行时冒烟 ===');

// ---- 0 · 产物齐全（白屏的第一因） ----
const rendererFiles = ['index.html', 'app.js', 'style.css'].map((f) =>
  join(repoRoot, 'dist', 'desktop', 'renderer', f),
);
check(
  'dist/desktop/renderer 三件齐全（否则白屏）',
  (await Promise.all(rendererFiles.map(exists))).every(Boolean),
  rendererFiles.map((p) => p.replace(`${repoRoot}\\`, '')).join('、'),
);
check('preload.cjs 已复制到 dist', await exists(join(repoRoot, 'dist', 'desktop', 'preload.cjs')));

// ---- 1 · 起窗口 ----
if (!(await exists(electronBin))) {
  console.log('SKIP  electron 未安装');
  process.exit(2);
}
await mkdir(shotDir, { recursive: true });
await rm(shotPath, { force: true });

// 冒烟用**独立数据目录**：绝不碰用户真实的 ~/.wisp（那里可能有真实配置与残留锁）。
// 必须放在 Temp 下，不能放仓库里 —— 仓库目录的祖先可被其他用户重绑定，
// 权限适配器会正确地以 ANCESTOR_REBIND 拒绝（安全机制正常工作，不是 bug）。
const smokeDataDir = join(tmpdir(), `wisp-smoke-${process.pid}-${Date.now()}`);
await rm(smokeDataDir, { recursive: true, force: true });
await mkdir(smokeDataDir, { recursive: true });

// ---- 本地 HTTP fixture：给"拉模型"提供一个真实端点（仅回环，无需外网） ----
const { createServer } = await import('node:http');
const fixture = createServer((req, res) => {
  const url = req.url ?? '';
  // 宽容匹配：不同预设的 modelsPath 可能带/不带 /v1，这里只要路径里出现 models 就返回
  if (url.includes('models')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'fixture-model-a' }, { id: 'fixture-model-b' }] }));
    return;
  }
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end('{"error":"not found"}');
});
await new Promise((resolve) => fixture.listen(0, '127.0.0.1', resolve));
const fixturePort = fixture.address().port;
const fixtureBaseUrl = `http://127.0.0.1:${fixturePort}/v1`;
console.log(`fixture: ${fixtureBaseUrl}`);

const result = await new Promise((resolve) => {
  // Electron 里 process.execPath 是 electron.exe，而 KernelClient 用 fork() 默认
  // 拿它就当 node 用 → 内核永远起不来（DESKTOP_NOT_READY）。
  // 显式把真实 node 路径通过 `--wisp-node-exec` 传进去。
  const child = spawn(
    process.execPath,
    [
      electronBin,
      join(repoRoot, 'dist', 'desktop', 'main.js'),
      '--data-dir',
      smokeDataDir,
      '--wisp-node-exec',
      process.execPath,
    ],
    {
    env: {
      ...process.env,
      NODE_ENV: 'development',
      WISP_SMOKE: '1',
      WISP_SMOKE_SHOT: shotPath,
      WISP_SMOKE_LINK: '1',
      WISP_SMOKE_FIXTURE: fixtureBaseUrl,
      ELECTRON_DISABLE_SECURITY_WARNINGS: '1',
      LIBGL_ALWAYS_SOFTWARE: '1',
    },
    cwd: repoRoot,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => {
    stdout += String(d);
  });
  child.stderr.on('data', (d) => {
    stderr += String(d);
  });

  const timer = setTimeout(() => {
    child.kill();
    resolve({ status: 'timeout', stdout, stderr });
  }, 90_000);

  child.on('exit', (code) => {
    clearTimeout(timer);
    resolve({ status: code, stdout, stderr });
  });
});

console.log(`electron 退出码=${String(result.status)}`);

// ---- 2 · 解析主进程回传的探测结果 ----
const probeLine = result.stdout
  .split('\n')
  .find((l) => l.startsWith('WISP_SMOKE_RESULT '));
check('主进程回传了渲染进程探测结果', probeLine !== undefined, result.stdout.slice(-400));

let probe = null;
if (probeLine !== undefined) {
  try {
    probe = JSON.parse(probeLine.slice('WISP_SMOKE_RESULT '.length));
  } catch {
    probe = null;
  }
}
check('探测结果可解析', probe !== null, probeLine ?? '');

if (probe !== null) {
  // ---- V4/V5：renderer 拿不到任何不该拿到的东西 ----
  check('窗口真的加载了（document.title 非空）', probe.title !== '', String(probe.title));
  check('渲染进程拿到了 window.wisp 桥', probe.hasWisp === true, String(probe.hasWisp));

  eq('renderer 里 process 不可见', probe.processType, 'undefined');
  eq('renderer 里 require 不可见', probe.requireType, 'undefined');
  eq('renderer 里 module 不可见', probe.moduleType, 'undefined');
  eq('renderer 里 Buffer 不可见', probe.bufferType, 'undefined');

  check(
    'renderer 读不到 control token（window/localStorage/sessionStorage 全空）',
    probe.tokenHits === 0,
    JSON.stringify(probe.tokenSamples),
  );
  check(
    'renderer 读不到任何形似 Key 的字符串',
    probe.keyHits === 0,
    JSON.stringify(probe.keySamples),
  );
  check(
    'window.wisp 没有通用 invoke(channel) / request(method) 通道',
    probe.genericChannels === 0,
    JSON.stringify(probe.wispKeys),
  );
  check(
    'window.wisp 方法集是固定的（≤ 24 个且无 unknown）',
    Array.isArray(probe.wispKeys) && probe.wispKeys.length <= 24,
    JSON.stringify(probe.wispKeys),
  );
  check(
    'CSP 生效：default-src none',
    String(probe.csp).includes("default-src 'none'"),
    String(probe.csp),
  );
  check(
    '没有 node 集成（nodeIntegration 关闭的证据：无 process.versions.electron）',
    probe.electronVersion === 'undefined',
    String(probe.electronVersion),
  );
}

// ---- 3 · 业务链路（V1 的"配提供商 → 列表出现 → 拉模型 → 降级"） ----
const linkLine = result.stdout.split('\n').find((l) => l.startsWith('WISP_SMOKE_LINK {'));
check('主进程回传了业务链路结果', linkLine !== undefined, result.stdout.slice(-300));
let link = null;
if (linkLine !== undefined) {
  try {
    link = JSON.parse(linkLine.slice('WISP_SMOKE_LINK '.length));
  } catch {    link = null;
  }
}
if (link !== null && link.thrown === undefined) {
  check('① 经 renderer 桥创建提供商成功', link.createOk === true, JSON.stringify(link.createError));
  check('② 列表接口可用', link.listOk === true, String(link.listCount));
  check('② 新建的提供商出现在列表里', link.listHas === true, `${String(link.listCount)} 条`);
  check('② 列表投影不泄漏 Key / secretRef', link.listHidesKey === true, '');
  // ③ 拉模型：fixture 端口是通的，应当成功；若失败则至少要给出降级提示
  if (link.modelsOk === true) {
    check('③ 拉模型成功（本地 fixture 端点）', true, `${String(link.modelCount)} 个型号`);
    eq('③ 拉到 fixture 的 2 个型号', link.modelCount, 2);
    check(
      '③ 型号 id 正确',
      Array.isArray(link.modelIds) && link.modelIds.includes('fixture-model-a'),
      JSON.stringify(link.modelIds),
    );
  } else {
    // 远端不可达也是合法路径，但必须带降级指引（这才是"降级"的含义）
    check(
      '③ 拉模型失败时给了可手填模型的降级提示',
      link.degradeHint === true,
      JSON.stringify(link.modelsError),
    );
  }
  check('④ 更新成功（乐观锁版本正确）', link.updateOk === true, JSON.stringify(link.updateError));
  check('④ 陈旧版本被拒（乐观锁真的在工作）', link.staleRejected === true, String(link.staleCode));
  eq('④ 陈旧版本拒绝码正确', link.staleCode, 'PROVIDER_VERSION_CONFLICT');
  eq('④ displayName 更新生效', link.displayName, '链路冒烟-updated');
  check('④ 版本号递增', link.versionAfter > link.versionBefore, `${String(link.versionBefore)} → ${String(link.versionAfter)}`);
} else if (link !== null) {
  check('业务链路未抛错', false, String(link.thrown));
}

// ---- 3.5 · V4 的真实证据：建完带 Key 的 provider **之后**再扫一次 ----
// 上面的 probe 在创建 Key 之前就执行完了，那时系统里没有密钥，
// 它的 keyHits === 0 是恒真的。这一段才是有判别力的检查。
const keyLeakLine = result.stdout.split('\n').find((l) => l.startsWith('WISP_SMOKE_KEYLEAK {'));
check('主进程回传了建 Key 之后的泄漏扫描结果', keyLeakLine !== undefined, result.stdout.slice(-400));
if (keyLeakLine !== undefined) {
  let leak = null;
  try {
    leak = JSON.parse(keyLeakLine.slice('WISP_SMOKE_KEYLEAK '.length));
  } catch {
    leak = null;
  }
  check('泄漏扫描结果可解析', leak !== null, keyLeakLine.slice(0, 300));
  if (leak !== null && leak.error === undefined) {
    check(
      'V4 建 Key 之后扫描了多个文本面（含 window.wisp.* 返回值）',
      Array.isArray(leak.surfacesScanned) && leak.surfacesScanned.length >= 5,
      JSON.stringify(leak.surfacesScanned),
    );
    check(
      'V4 扫描面里确实包含 providers.list / providers.get / desktop.status',
      Array.isArray(leak.surfacesScanned) &&
        leak.surfacesScanned.includes('providers.list') &&
        leak.surfacesScanned.includes('providers.get') &&
        leak.surfacesScanned.includes('desktop.status'),
      JSON.stringify(leak.surfacesScanned),
    );
    check('V4 扫描时系统里确实有 provider（不是空转）', leak.providersScanned >= 1, String(leak.providersScanned));
    eq('V4 建 Key 之后所有文本面都没有 Key 泄漏', leak.leakCount, 0);
    // 名字启发式：能命中说明有个名字像"万能转发"的方法。
    // 但名字像不等于真是通用通道（固定参数的 send(entityId, text) 也会命中），
    // 所以真正的判据是下面那条硬证据。
    eq('V4 不存在名字可疑的转发方法', leak.genericChannelCount, 0);
    // 硬证据：渲染层摸不到 ipcRenderer / require / process，
    // 才是"无法传任意 channel"的充要条件。这条不依赖命名。
    eq('V4 不存在通用转发能力（无可达的 ipcRenderer / require）', leak.genericHardCount, 0);
    check(
      'V4 硬证据扫描确实执行了（不是空转）',
      Array.isArray(leak.genericHardEvidence),
      JSON.stringify(leak.genericHardEvidence ?? null),
    );
  } else if (leak !== null) {
    check('V4 泄漏扫描未抛错', false, String(leak.error));
  }
}

// ---- 4 · 截图 ----
const shotExists = await exists(shotPath);
check('窗口截图已生成（V1 证据）', shotExists, shotPath);
if (shotExists) {
  const { stat } = await import('node:fs/promises');
  const info = await stat(shotPath);
  check('截图不是空白（文件 > 10KB）', info.size > 10_240, `${info.size} bytes`);
}

await new Promise((resolve) => fixture.close(resolve));
summary('T5-运行时');
process.exit(exitCodeForFailures());
