/**
 * V24 · 对话面板的**界面**端到端。
 *
 * 为什么需要这个套件：
 *   内核侧的「用户说话 → 组装八段 prompt → 调模型 → 回复写回 memory」这条链
 *   早就在跑（`scheduler-dims` / `p0-regression` 等都在用 `user.send`），
 *   但**界面一直没有入口** —— 实体能说话，用户却没地方跟它说。
 *   本套件验的就是这个入口：IPC → 投影 → DOM 渲染 → 轮询等回复 → 刷新后仍在。
 *
 * 不验模型质量：冒烟环境走内置 stub，回复是一段固定格式的文本，
 * 足以判断「闭环通了」这件事。
 */

import { spawn } from 'node:child_process';
import { mkdir, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { check, eq, summary, exitCodeForFailures, repoRoot } from './lib/harness.mjs';

const electronBin = join(repoRoot, 'node_modules', 'electron', 'cli.js');
const desktopEntry = join(repoRoot, 'dist', 'desktop', 'main.js');

async function exists(p) {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

console.log('=== V24 · 对话面板端到端 ===');

if (!(await exists(electronBin))) {
  console.log('SKIP  electron 未安装');
  process.exit(2);
}
if (!(await exists(desktopEntry))) {
  console.log('SKIP  未构建（先跑 npm run build）');
  process.exit(2);
}

const dataDir = join(tmpdir(), `wisp-v24-${process.pid}-${Date.now()}`);
await rm(dataDir, { recursive: true, force: true });
await mkdir(dataDir, { recursive: true });

const shotPath = join(tmpdir(), 'v24-chat.png');
await rm(shotPath, { force: true });

const ui = await new Promise((resolve) => {
  const child = spawn(
    process.execPath,
    [
      electronBin,
      desktopEntry,
      '--data-dir',
      dataDir,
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
        WISP_SMOKE_CHAT: '1',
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
    child.kill('SIGKILL');
    resolve({ out, err, timedOut: true });
  }, 180_000);

  child.on('exit', (code) => {
    clearTimeout(timer);
    resolve({ out, err, code });
  });
});

if (ui.timedOut === true) {
  check('探针在 180 秒内结束', false, '超时被强杀');
  summary('V24 对话面板');
  process.exit(exitCodeForFailures());
}

const line = ui.out.split('\n').find((l) => l.startsWith('WISP_SMOKE_CHAT '));
if (line === undefined) {
  check('探针产生结果', false, `stdout 尾部：${ui.out.slice(-400)}`);
  summary('V24 对话面板');
  process.exit(exitCodeForFailures());
}

let p;
try {
  p = JSON.parse(line.slice('WISP_SMOKE_CHAT '.length));
} catch (err) {
  check('探针结果可解析', false, String(err));
  summary('V24 对话面板');
  process.exit(exitCodeForFailures());
}

check('探针未抛异常', p.threw === undefined, String(p.threw ?? ''));
check('前置实体创建成功', p.createOk === true, JSON.stringify(p.createError ?? ''));

// ---- 页签与面板 ----
console.log('\n--- 页签与面板 ---');
check('对话页签存在', p.tabFound === true, '');
check('点开后对话面板可见', p.panelVisible === true, '');
check(
  '实体下拉至少有一个可选项（含占位）',
  typeof p.entityOptionCount === 'number' && p.entityOptionCount >= 2,
  `实际 ${String(p.entityOptionCount)}`,
);
check('能选中刚建的实体', p.selectedEntity === p.entityId, String(p.selectedEntity));
check('未选实体或空记录时显示空态', p.emptyStateShown === true, '');

// ---- 输入校验 ----
console.log('\n--- 输入校验 ---');
check('空消息被拒绝', p.emptyRejected === true, '');

// ---- IPC 直连（与界面路径分开验，便于定位失败层）----
console.log('\n--- IPC 直连 ---');
check('chat.send 走通', p.directSendOk === true, JSON.stringify(p.directSendValue ?? ''));
check(
  'chat.recent 能读到记录',
  p.directRecentOk === true && typeof p.directRecentCount === 'number' && p.directRecentCount > 0,
  `条数 ${String(p.directRecentCount)}`,
);
check(
  'user.send 返回 started 且非 queued',
  typeof p.directSendValue === 'object' &&
    p.directSendValue !== null &&
    p.directSendValue.started === true &&
    p.directSendValue.queued === false,
  JSON.stringify(p.directSendValue ?? ''),
);

// ---- 界面发送 ----
console.log('\n--- 界面发送 ---');
check('发送后给出「已发送」反馈', String(p.sentMessage ?? '').includes('已发送'), String(p.sentMessage ?? ''));
check('发送后输入框清空', p.inputClearedAfterSend === true, String(p.domInputAfterSubmit ?? ''));
check('用户消息出现在气泡里', p.userTurnShown === true, '');
check('实体回复出现在气泡里', p.assistantTurnShown === true, '');
check(
  '回复内容非空',
  typeof p.assistantText === 'string' && p.assistantText.trim() !== '',
  String(p.assistantText ?? ''),
);

// ---- 角色区分 ----
console.log('\n--- 角色区分 ---');
check(
  '用户与实体各有气泡（数量都 > 0）',
  typeof p.userBubbles === 'number' && p.userBubbles > 0 &&
    typeof p.assistantBubbles === 'number' && p.assistantBubbles > 0,
  `user=${String(p.userBubbles)} assistant=${String(p.assistantBubbles)}`,
);

// ---- 持久化 ----
console.log('\n--- 持久化 ---');
check('刷新后记录还在', p.persistedAfterRefresh === true, '');
check('取消选择后回到空态', p.clearedOnDeselect === true, '');

// ---- 截图 ----
if (await exists(shotPath)) {
  check('对话面板截图已生成', true, shotPath);
} else {
  check('对话面板截图已生成', false, '未找到截图');
}

summary('V24 对话面板');
process.exit(exitCodeForFailures());
