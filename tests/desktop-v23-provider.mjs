/**
 * V2 / V3 · 提供商配置的**界面**端到端。
 *
 * 契约原文：
 *   V2「经界面配置提供商并保存成功」       验法「操作后列表中可见」
 *   V3「拉取模型列表；填错地址时给出明确错误」验法「两种输入各跑一次」
 *
 * 为什么不能只测内核：`provider-config-crud.mjs` / `provider-config-lifecycle.mjs`（原 `provider-config.mjs` 已拆分）已经覆盖了 `provider.create` 的
 * 全部契约，但那是**直接调 RPC**。本文件要走的是真实用户路径：
 * 点「新增」→ 填字段 → 勾确认 → 点保存 → 列表出现 → 密钥变掩码 → 清空输入框；
 * 再把基址填错 → 点「拉取模型」→ 错误要可读、要给出「可手填」的降级指引。
 *
 * 这条路径长、依赖多，是最容易出现「代码通了但界面用不了」的地方。
 */

import { spawn } from 'node:child_process';
import { mkdir, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { check, summary, exitCodeForFailures, repoRoot } from './lib/harness.mjs';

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

console.log('=== V2 / V3 · 提供商表单端到端 ===');

if (!(await exists(electronBin))) {
  console.log('SKIP  electron 未安装');
  process.exit(2);
}
if (!(await exists(desktopEntry))) {
  console.log('SKIP  未构建（先跑 npm run build）');
  process.exit(2);
}

const dataDir = join(tmpdir(), `wisp-v23-${process.pid}-${Date.now()}`);
await rm(dataDir, { recursive: true, force: true });
await mkdir(dataDir, { recursive: true });

const shotPath = join(tmpdir(), 'v23-provider.png');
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
        WISP_SMOKE_V23: '1',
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
  }, 120_000);

  child.on('exit', () => {
    clearTimeout(timer);
    resolve({ out, err, timedOut: false });
  });
});

const line = ui.out.split('\n').find((l) => l.includes('WISP_SMOKE_V23 '));

if (line === undefined) {
  check(
    'UI 回传了 V2/V3 探测结果',
    false,
    `stdout 尾部：\n${ui.out.slice(-1500)}\nstderr 尾部：\n${ui.err.slice(-800)}`,
  );
} else {
  let p = null;
  try {
    p = JSON.parse(line.slice(line.indexOf('{')));
  } catch {
    p = null;
  }

  check('V2/V3 探测结果可解析', p !== null, line.slice(0, 400));

  if (p !== null && p.thrown !== undefined) {
    check('V2/V3 探测未抛错', false, String(p.thrown));
  } else if (p !== null) {
    // ---- V2 · 经界面配置提供商并保存 ----
    console.log('\n--- V2 · 界面配置提供商 ---');
    check('V2 点「新增」后表单可见', p.formVisible === true, '');
    check('V2 表单标题是「新增提供商」', p.formTitleIsNew === true, '');

    // ---- 预设：主流供应商的基址自动填好 ----
    console.log('\n--- 预设 · 主流供应商一键填基址 ---');
    check(
      '预设下拉里有多家供应商（≥12）',
      typeof p.presetOptionCount === 'number' && p.presetOptionCount >= 12,
      `实际 ${String(p.presetOptionCount)} 项`,
    );
    check('预设里有 DeepSeek', p.deepseekFound === true, String(p.selectedPreset));
    check(
      '选中 DeepSeek 后基址自动填成官方地址',
      p.baseUrlAutoFilled === true,
      String(p.filledBaseUrl),
    );
    check('选中 DeepSeek 后名称也自动填好', p.nameAutoFilled === true, String(p.filledName));
    check('换一家供应商后基址跟着换', p.switchWorks === true, String(p.switchedBaseUrl));
    check(
      '选 DeepSeek 时协议停在 OpenAI 兼容',
      p.protocolAfterPreset === 'openai-compatible',
      String(p.protocolAfterPreset),
    );
    check(
      '选 Claude 时协议自动切到 Anthropic Messages',
      p.protocolAfterClaude === 'anthropic-messages',
      String(p.protocolAfterClaude),
    );
    check(
      'Claude 的基址是官方域名',
      p.claudeBaseUrl === 'https://api.anthropic.com',
      String(p.claudeBaseUrl),
    );

    check('V2 点保存后提示「已保存」', p.saveOk === true, `实际提示：${String(p.saveMessage)}`);
    check('V2 保存后列表里出现该提供商', p.listHasProvider === true, '');

    // 密钥不得以明文出现在列表或整个页面里
    check('V2 列表里没有明文密钥', p.listHasPlaintextKey === false, '');
    check('V2 整个页面文本里没有明文密钥', p.bodyHasPlaintextKey === false, '');
    check('V2 密钥以掩码形式呈现', p.listHasMask === true, '');

    // 提交后的清理（这是"不把密钥留在界面上"的一部分）
    check('V2 提交后密钥输入框已清空', p.secretCleared === true, '');
    check('V2 提交后「未加密存储」勾选已复位', p.ackCleared === true, '');

    // ---- V3 · 错地址的错误可读性 + 降级指引 ----
    console.log('\n--- V3 · 拉取模型的错误可读性 ---');
    check('V3 点「拉取模型」后出现过「正在拉取」状态', p.sawFetching === true, '');
    check(
      'V3 拉取有终态反馈（且与保存后的提示不同，不是残留）',
      p.fetchMessageChanged === true,
      `实际：${String(p.fetchErrorText)}`,
    );
    check('V3 错误信息可读（含中文或明确错误码）', p.fetchErrorReadable === true, `实际：${String(p.fetchErrorText)}`);
    check(
      'V3 失败时给出「可手填模型」的降级指引',
      p.fetchErrorMentionsManual === true,
      `实际：${String(p.fetchErrorText)}`,
    );

    // ---- V4 · 编辑已有服务商并切换 API 协议 ----
    //
    // 抽屉里 #pf-protocol 一直可改，但早先三处白名单（view-providers 提交、
    // 主进程 IPC、内核 #parsePatch）都漏了 protocol —— 用户改了协议点保存，
    // 界面提示「已保存」，数据库与实际请求仍走旧协议。这条覆盖那个缺口。
    console.log('\n--- V4 · 编辑服务商切换 API 协议 ---');
    const editProto = p.editProto && typeof p.editProto === 'object' ? p.editProto : {};
    check(
      'V4 列表里能找到该服务商的「编辑」按钮',
      editProto.editFound === true,
      JSON.stringify(editProto).slice(0, 240),
    );
    check('V4 抽屉标题切换到「编辑服务商」', editProto.formTitleIsEdit === true, String(editProto.formTitleIsEdit));
    check(
      'V4 编辑前能读到当前协议（抽屉回填成功）',
      editProto.protocolBefore === 'openai-compatible' ||
        editProto.protocolBefore === 'anthropic-messages',
      String(editProto.protocolBefore),
    );
    check('V4 切换协议并保存成功', editProto.saveOk === true, String(editProto.saveStatus));
    check(
      'V4 重新打开编辑看到新协议（真的落盘而非静默丢弃）',
      editProto.persisted === true,
      `before=${String(editProto.protocolBefore)} target=${String(editProto.targetProto)} after=${String(editProto.protocolAfter)}`,
    );
    // 独立取证：直接读内核记录里的 protocol，不依赖抽屉回填。
    // 只靠 persisted（回填 === 目标值）的话，「回填坏了」与「保存坏了」
    // 两种故障会呈现为同一个结果，分不开。
    check(
      'V4 内核记录里的 protocol 确实是新值（独立取证，不靠抽屉回填）',
      editProto.kernelPersisted === true,
      `target=${String(editProto.targetProto)} kernel=${String(editProto.protocolFromKernel)}`,
    );
  }
}

// 截图留证
const shotExists = await exists(shotPath);
check('V2/V3 截图已生成', shotExists, shotPath);

await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);

summary('V2/V3');
process.exit(exitCodeForFailures());
