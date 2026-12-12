/**
 * T6-UI 端到端冒烟：真实 Electron 窗口 + 真实 DOM 操作（V8 / V9 / V11）。
 *
 * 与 `desktop-smoke.mjs` 的分工：
 *   - desktop-smoke：安全探测 + 提供商链路（直接走 window.wisp 桥）
 *   - 本文件：**点真实按钮**，验证实体详情页与急停开关，并覆盖内核重启
 *
 * V9 的判定不看 DOM 文案单点，而看三处互证：
 *   ① DOM 上状态页显示「已急停」
 *   ② bridge 的 `desktop.status().kernel.halted === true`
 *   ③ **重启内核（bootId 变化）之后**重新查询，halted 仍为 true
 */

import { spawn } from 'node:child_process';
import { mkdir, access, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { check, eq, summary, exitCodeForFailures, repoRoot } from './lib/harness.mjs';

const shotDir = process.env['WISP_SHOT_DIR'] ?? tmpdir();
const shotPath = join(shotDir, 't6-ui.png');
const detailShotPath = join(shotDir, 't6-ui-detail.png');
const electronBin = join(repoRoot, 'node_modules', 'electron', 'cli.js');

async function exists(p) {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

console.log('=== T6-UI · 端到端（V8 / V9 / V11）===');

if (!(await exists(electronBin))) {
  console.log('SKIP  electron 未安装');
  process.exit(2);
}
await mkdir(shotDir, { recursive: true });
await rm(shotPath, { force: true });
await rm(detailShotPath, { force: true });

const smokeDataDir = join(tmpdir(), `wisp-t6ui-${process.pid}-${Date.now()}`);
await rm(smokeDataDir, { recursive: true, force: true });
await mkdir(smokeDataDir, { recursive: true });

const result = await new Promise((resolve) => {
  const child = spawn(
    process.execPath,
    [
      electronBin,
      join(repoRoot, 'dist', 'desktop', 'main.js'),
      '--data-dir',
      smokeDataDir,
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
        WISP_SMOKE_UI: '1',
        WISP_SMOKE_SHOT: shotPath,
        WISP_SMOKE_SHOT2: detailShotPath,
        ELECTRON_DISABLE_SECURITY_WARNINGS: '1',
        LIBGL_ALWAYS_SOFTWARE: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );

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
  }, 180_000);

  child.on('exit', (code) => {
    clearTimeout(timer);
    resolve({ status: code, stdout, stderr });
  });
});

console.log(`electron 退出码=${String(result.status)}`);

// ---- 解析主进程回传的 UI 冒烟结果 ----
const line = result.stdout.split('\n').find((l) => l.startsWith('WISP_SMOKE_UI {'));
check('主进程回传了 UI 冒烟结果', line !== undefined, result.stdout.slice(-400));

let ui = null;
if (line !== undefined) {
  try {
    ui = JSON.parse(line.slice('WISP_SMOKE_UI '.length));
  } catch {
    ui = null;
  }
}
check('UI 冒烟结果可解析', ui !== null, line ?? '');

if (ui !== null && ui.thrown === undefined) {
  // =========================================================================
  // 冒烟探针的等待健康度
  // =========================================================================
  //
  // 主进程侧的 `waitUi()` 超时**不抛错**（抛错会让整段 executeJavaScript 中断、
  // 跳过其余全部断言），只把 `{label, elapsedMs, message}` 攒进 `out.uiWaits`。
  // 这里必须把它读出来断言 —— 否则一次没等到的 UI 刷新会静默降级成「什么都不等」，
  // 后面的断言照样绿，而失败信息里看不出到底是哪一步没等到。
  const uiWaits = Array.isArray(ui.uiWaits) ? ui.uiWaits : [];
  check(
    '冒烟探针无等待超时（uiWaits 为空）',
    uiWaits.length === 0,
    uiWaits.map((w) => `${String(w.label)}(${String(w.elapsedMs)}ms)`).join('; '),
  );

  // =========================================================================
  // 前置：造数据
  // =========================================================================
  check('① 前置：创建提供商', ui.providerOk === true, '');
  check('① 前置：创建实体', ui.createOk === true, JSON.stringify(ui.createError));

  // =========================================================================
  // V8 · 实体列表 + 详情
  // =========================================================================
  console.log('\n--- V8 · 实体详情 ---');
  check('V8 实体列表渲染出实体', String(ui.entityListText).includes('UI冒烟实体'));
  check('V8 列表显示提供商名', ui.listShowsProvider === true, '');
  check('V8 列表显示模型', ui.listShowsModel === true, '');
  check('V8 列表只显示指纹前 8 位', ui.listFingerprintShort === true, String(ui.entityListText).slice(0, 200));

  check('V8 点到了「查看详情」按钮', ui.detailClicked === true, '');
  check('V8 详情面板已展开', ui.detailVisible === true, '');
  check('V8 详情标题含实体名', String(ui.detailTitle).includes('UI冒烟实体'), String(ui.detailTitle));
  check('V8 详情含 IDENTITY 正文', ui.hasIdentity === true, '');
  check('V8 详情含 CONDUCT 正文', ui.hasConduct === true, '');
  check('V8 详情含 SPEECH_STYLE 正文', ui.hasSpeech === true, '');
  check('V8 详情含 RELATIONSHIPS 正文', ui.hasRelationships === true, '');
  check('V8 详情含提供商（名 + id）', ui.hasProvider === true, '');
  check('V8 详情含模型 id', ui.hasModel === true, '');
  check('V8 详情含模型参数（params 逐项列出）', ui.hasParams === true, '');
  check('V8 详情含完整指纹', ui.hasFingerprint === true, '');

  // =========================================================================
  // V10 · 编辑档案弹窗（真实 DOM 点击 + 真实 IPC）
  // =========================================================================
  //
  // 判「弹窗打开」不能只看类名：`.modal` 默认 `display:none`，类加了但规则没生效
  // 一样看不见。探针同时检查 `is-in`、`aria-hidden`、`getComputedStyle().display`
  // 与边界盒宽高 —— 四个信号一致才算真的打开了。
  console.log('\n--- V10 · 编辑档案弹窗 ---');
  check('V10 生命周期区有「编辑档案」按钮', ui.editBtnFound === true, '');
  check(
    'V10 点击后弹窗真实可见（is-in + aria-hidden=false + display≠none + 边界盒 > 0）',
    ui.editModalVisible === true,
    JSON.stringify({
      visible: ui.editModalVisible,
      mask: ui.editMaskIn,
    }),
  );
  check('V10 遮罩同时打开', ui.editMaskIn === true, '');
  check('V10 表单回填了当前名称', ui.editFilledName === true, '');
  check('V10 表单回填了当前模型', ui.editFilledModel === true, '');
  check('V10 表单回填了当前人格正文', ui.editFilledIdentity === true, '');
  check('V10 表单回填了 temperature', ui.editFilledTemp === true, '');
  check(
    'V10 表单回填了 contextWindowTokens（自动模式 → 空 + 「自动」高亮）',
    ui.editFilledCtx === true && ui.editCtxAutoActive === true,
    JSON.stringify({ filled: ui.editFilledCtx, autoActive: ui.editCtxAutoActive }),
  );

  // ---- V10a：真实命中测试（modal-pop 结束后弹窗还必须在上层）----
  //
  // 前面四条可见性信号对「被埋在底层」的元素同样成立：`is-in` 加了、
  // `display` 不是 none、边界盒也有宽高 —— 只是被 `.stage` / `.rail` /
  // `.modal-mask` 压在下面，动画结束（0.18s，`animation-fill-mode: none`，
  // `transform` 退回 `none`、临时层叠上下文销毁）后即塌陷消失。
  // 唯一能抓到它的是浏览器自己的命中测试。
  console.log('\n--- V10a · 弹窗真实命中测试 ---');
  check(
    'V10a 弹窗中心 elementFromPoint 命中弹窗内部（不是遮罩 / .stage）',
    ui.editHitInside === true,
    `hit=${String(ui.editHitTag)} mask=${String(ui.editHitIsMask)} stage=${String(ui.editHitInStage)}`,
  );
  check(
    'V10a 命中点不在遮罩上（否则点任何地方都会关掉弹窗）',
    ui.editHitIsMask === false,
    `hit=${String(ui.editHitTag)}`,
  );
  check(
    'V10a 命中点不在 .stage 里（否则被主界面盖住）',
    ui.editHitInStage === false,
    `hit=${String(ui.editHitTag)}`,
  );
  check(
    'V10a 弹窗居中且完整落在视口内（宽 ≥300、高 ≥200）',
    ui.editHitInViewport === true,
    JSON.stringify(ui.editHitRect),
  );
  check(
    'V10a 点弹窗内部不关闭（is-in 与遮罩均仍在）',
    ui.editInnerClickKeptOpen === true,
    '',
  );

  // ---- V10b：伙伴级 API 换绑（编辑窗内真实切服务商 + 换模型）----
  console.log('\n--- V10b · 编辑窗内切换服务商与模型 ---');
  check('V10b 前置：创建第二个服务商（anthropic-messages）', ui.provider2Ok === true, '');
  check(
    'V10b #ee-provider 列出了第二个服务商',
    ui.editProviderHasSecond === true,
    `count=${String(ui.editProviderOptionCount)}`,
  );
  check(
    'V10b 切换服务商前旧模型候选确实在列表里（前置状态成立）',
    ui.editModelsWrapBeforeSwitch === true,
    '',
  );
  check(
    'V10b 切换服务商后旧模型候选被清空',
    ui.editModelsClearedOnSwitch === true,
    '',
  );
  check(
    'V10b 切换服务商后候选包裹层被隐藏',
    ui.editModelsWrapHiddenOnSwitch === true,
    '',
  );
  check(
    'V10b 切换服务商后模型名输入框被清空（否则会写出「新服务商 + 旧模型名」）',
    ui.editModelInputClearedOnSwitch === true,
    '',
  );
  check(
    'V10b 切换服务商后状态文案提示已切换',
    String(ui.editModelsStatusOnSwitch).includes('已切换服务商'),
    String(ui.editModelsStatusOnSwitch),
  );
  check('V10b 保存后弹窗关闭', ui.editSwitchClosed === true, '');
  check(
    'V10b 保存后右栏详情显示新服务商与新模型',
    ui.editSwitchDetailUsesProvider2 === true,
    String(ui.editSwitchDetailKv).slice(0, 240),
  );
  check(
    'V10b 保存后左栏列表显示新服务商与新模型',
    ui.editSwitchListUsesProvider2 === true,
    '',
  );
  check('V10b 换 API 后人格正文不丢', ui.editSwitchPersonaKept === true, '');
  check('V10b 换 API 后实体状态不丢（仍 active）', ui.editSwitchStatusKept === true, '');
  check('V10b 切回原服务商与模型成功（后续用例基线未污染）', ui.editSwitchBackOk === true, '');

  // ---- V10c：新建伙伴向导的同源命中测试 ----
  console.log('\n--- V10c · 新建伙伴向导命中测试 ---');
  check('V10c 向导已打开（is-in）', ui.wizardOpen === true, '');
  check('V10c 向导遮罩同时打开', ui.wizardMaskIn === true, '');
  check(
    'V10c 向导中心 elementFromPoint 命中向导内部（不是遮罩 / .stage）',
    ui.wizardHitInside === true,
    `hit=${String(ui.wizardHitTag)} mask=${String(ui.wizardHitIsMask)} stage=${String(ui.wizardHitInStage)}`,
  );
  check('V10c 命中点不在遮罩上', ui.wizardHitIsMask === false, `hit=${String(ui.wizardHitTag)}`);
  check('V10c 命中点不在 .stage 里', ui.wizardHitInStage === false, `hit=${String(ui.wizardHitTag)}`);
  check(
    'V10c 向导居中且完整落在视口内（宽 ≥300、高 ≥200）',
    ui.wizardHitInViewport === true,
    JSON.stringify(ui.wizardHitRect),
  );
  check(
    'V10c 点向导内部（事件冒泡到遮罩）不误关闭',
    ui.wizardInnerClickKeptOpen === true,
    '',
  );
  check('V10c 点遮罩本体可正常关闭向导', ui.wizardMaskClickClosed === true, '');

  check('V10 保存后弹窗关闭', ui.editModalClosed === true, '');
  check('V10 保存后有明确提示', ui.editToastShown === true, '');
  check('V10 保存后右栏档案标题已更新', ui.editNameApplied === true, String(ui.editDetailTitle));
  check('V10 保存后左栏列表已更新', ui.editListRefreshed === true, '');
  check(
    'V10 非法人格被拒时弹窗保持打开（不丢用户输入）',
    ui.editInvalidKeptOpen === true,
    '',
  );
  check('V10 非法人格被拒时显示了具体原因', ui.editInvalidHasReason === true, String(ui.editInvalidStatus));
  check('V10 取消可关闭弹窗', ui.editCancelClosed === true, '');
  check('V10 active 状态下编辑入口可用', ui.editEnabledWhenActive === true, '');

  // =========================================================================
  // V8b · 已归档端到端闭环（真实 Electron 窗口）
  //
  // 这一组专治「点删除没有确认框、也删不掉」：早先的探针只查
  // `.modal-mask.is-in` 就对按钮调 `.click()`，而 Chromium 对
  // `display: none` 元素的脚本点击照样派发事件 —— 弹窗主体从未显示，
  // E2E 却全绿。这里改为按「人眼能不能看见」取证：计算样式 + 边界盒。
  //
  // 本轮把旧的「deleting 终态不可恢复」契约升级成真实的已归档闭环：
  //   归档 → 从正常列表/选择器移出 → 打开已归档可见 → 恢复 →
  //   再归档 → 彻底清除（取消留在已归档 / 确认后彻底清除）。
  // =========================================================================
  console.log('\n--- V8b · 已归档端到端闭环 ---');
  check(
    'V8b 已归档用例实体已创建',
    ui.trashEntityCreateOk === true,
    `title=${String(ui.trashDetailTitle)}`,
  );
  check(
    'V8b 已选中已归档用例实体（点归档的目标必须就是它）',
    ui.trashSelectedTarget === true,
    `title=${String(ui.trashDetailTitle)}`,
  );
  check('V8b 找得到「归档伙伴」按钮', ui.deleteBtnFound === true, '');
  check('V8b 「归档伙伴」按钮可点（有选中且有详情）', ui.deleteBtnEnabled === true, '');
  // 同上：id 存在 + 可点，不等于文案对。文案是本轮交付物。
  check(
    'V8b 档案区按钮文案是「归档伙伴」',
    ui.deleteBtnText === '归档伙伴',
    String(ui.deleteBtnText),
  );
  check('V8b 探针未抛错', ui.thrown === undefined, String(ui.thrown));

  check('V8b 点删除后出现了确认弹窗', ui.deleteModalShown === true, '');
  check(
    'V8b 确认弹窗主体可见（display !== none）',
    ui.deleteModalDisplay !== null && ui.deleteModalDisplay !== 'none',
    `display=${String(ui.deleteModalDisplay)}`,
  );
  check(
    'V8b 确认弹窗有真实尺寸（宽高均 > 0）',
    Array.isArray(ui.deleteModalSize) &&
      Number(ui.deleteModalSize[0]) > 0 &&
      Number(ui.deleteModalSize[1]) > 0,
    `size=${JSON.stringify(ui.deleteModalSize)}`,
  );
  check('V8b 确认弹窗整体判定为可见', ui.deleteModalVisible === true, '');
  check(
    'V8b 归档文案不含未渲染的 Markdown 星号',
    ui.deleteModalNoMarkdown === true,
    String(ui.deleteModalText).slice(0, 200),
  );
  // 这条路径**可逆**，文案必须说明可恢复；继续自称「删除不可逆」就是在骗用户。
  check(
    'V8b 归档文案说明可恢复（不再谎称不可逆）',
    ui.deleteModalSaysRecoverable === true,
    String(ui.deleteModalText).slice(0, 200),
  );
  check(
    'V8b 归档文案没有「删除不可逆」的错误表述',
    ui.deleteModalFalselyIrreversible === false,
    String(ui.deleteModalText).slice(0, 200),
  );

  check('V8b 弹窗里有「取消」按钮', ui.deleteCancelFound === true, '');
  check('V8b 取消后弹窗关闭', ui.maskGoneAfterCancel === true, '');
  check(
    'V8b 取消后实体状态不变（仍为 active）',
    ui.statusAfterCancel === 'active',
    `status=${String(ui.statusAfterCancel)}`,
  );

  check('V8b 再次点删除能重新弹出（lifecycleBusy 已复位）', ui.deleteModalReshown === true, '');
  check('V8b 重新弹出的弹窗同样可见', ui.deleteModalRevisible === true, '');
  check('V8b 弹窗里有「归档」按钮', ui.deleteConfirmFound === true, '');
  check('V8b 确认后弹窗关闭', ui.maskGoneAfterConfirm === true, '');
  check(
    'V8b 确认后实体进入已归档（status=deleting）',
    ui.statusAfterDelete === 'deleting',
    `status=${String(ui.statusAfterDelete)}`,
  );

  // ---- 列表分离：归档后必须从三处正常入口消失 ----
  check(
    'V8b 归档后该伙伴从 #entity-list 移出',
    ui.entityIdStillInList === false,
    `list=${JSON.stringify(ui.listAfterTrash)}`,
  );
  check(
    'V8b 归档后不在 #chat-entity 选择器里',
    ui.inPickerAfterTrash === false,
    String(ui.inPickerAfterTrash),
  );
  check(
    'V8b 归档后不在 #play-entity 世界视图选择器里',
    ui.inPlayPickerAfterTrash === false,
    String(ui.inPlayPickerAfterTrash),
  );
  check(
    'V8b 已归档入口计数变成 1',
    ui.trashCountAfterTrash === '1',
    `count=${String(ui.trashCountAfterTrash)}`,
  );
  check(
    'V8b 有内容时已归档计数徽章可见',
    ui.trashBadgeHidden === false,
    `hidden=${String(ui.trashBadgeHidden)}`,
  );

  // ---- 已归档弹窗真实可见 ----
  check('V8b 左栏有「已归档」入口按钮', ui.trashEntryFound === true, '');
  // 只查 id 存在是不够的：文案是本轮唯一交付物，id 不变而文案回退时
  // 上一条依然绿。这里直接断言渲染出来的文字（计数徽章也在其中，故用 includes）。
  check(
    'V8b 左栏入口文案是「已归档」',
    typeof ui.trashEntryText === 'string' && ui.trashEntryText.includes('已归档'),
    String(ui.trashEntryText),
  );
  check('V8b 已归档弹窗已打开（is-in）', ui.trashModalShown === true, '');
  check(
    'V8b 弹窗标题是「已归档」',
    ui.trashModalTitle === '已归档',
    String(ui.trashModalTitle),
  );
  check(
    'V8b 已归档弹窗主体可见（display !== none）',
    ui.trashModalDisplay !== null && ui.trashModalDisplay !== 'none',
    `display=${String(ui.trashModalDisplay)}`,
  );
  check(
    'V8b 已归档弹窗有真实尺寸（宽高均 > 0）',
    Array.isArray(ui.trashModalSize) &&
      Number(ui.trashModalSize[0]) > 0 &&
      Number(ui.trashModalSize[1]) > 0,
    `size=${JSON.stringify(ui.trashModalSize)}`,
  );
  check('V8b 已归档弹窗整体判定为可见', ui.trashModalVisible === true, '');
  check(
    'V8b 打开后 aria-hidden=false',
    ui.trashModalAriaHidden === 'false',
    `aria-hidden=${String(ui.trashModalAriaHidden)}`,
  );
  check('V8b 已归档中列出了 1 条', ui.trashRowsCount === 1, `rows=${String(ui.trashRowsCount)}`);
  check('V8b 已归档条目有可读文本', ui.trashRowMentionsEntity === true, '');
  check(
    'V8b 已归档条目不得出现 40+ 连续串（U1 红线，指纹须折叠）',
    ui.trashRowsHaveLongRun === false,
    String(ui.trashRowsHaveLongRun),
  );

  // ---- 恢复 ----
  check('V8b 已归档条目有「恢复」按钮', ui.trashRestoreBtnFound === true, '');
  check(
    'V8b 恢复后该伙伴回到 active',
    ui.statusAfterRestore === 'active',
    `status=${String(ui.statusAfterRestore)}`,
  );
  check(
    'V8b 恢复后该伙伴重新出现在 #entity-list',
    ui.restoredBackInList === true,
    '',
  );
  check(
    'V8b 恢复后已归档计数归零',
    ui.trashCountAfterRestore === '0',
    `count=${String(ui.trashCountAfterRestore)}`,
  );
  // 恢复的是**可用**实体，不只是状态字段变回 active
  check(
    'V8b 恢复后可以正常查详情（证明记忆库已重新打开）',
    ui.inspectAfterRestoreOk === true,
    `status=${String(ui.inspectAfterRestoreStatus)}`,
  );

  // ---- 再次归档 → 彻底清除 ----
  check('V8b 再次归档时确认框可见', ui.trashAgainModalShown === true, '');
  check('V8b 再次归档后已归档弹窗仍开着', ui.trashModalStillOpen === true, '');
  check('V8b 已归档条目有「彻底清除」按钮', ui.trashPurgeBtnFound === true, '');

  check('V8b 点彻底清除后出现二次确认', ui.purgeModalShown === true, '');
  check(
    'V8b 彻底清除确认框主体可见',
    ui.purgeModalVisible === true,
    `display=${String(ui.purgeModalDisplay ?? 'n/a')}`,
  );
  check(
    'V8b 彻底清除确认框有真实尺寸（宽高均 > 0）',
    Array.isArray(ui.purgeModalSize) &&
      Number(ui.purgeModalSize[0]) > 0 &&
      Number(ui.purgeModalSize[1]) > 0,
    `size=${JSON.stringify(ui.purgeModalSize)}`,
  );
  // 真正的不可逆动作在这里，必须写明
  check(
    'V8b 彻底清除确认文案写明「不可逆」',
    ui.purgeModalSaysIrreversible === true,
    String(ui.purgeModalText).slice(0, 200),
  );
  check(
    'V8b 彻底清除确认文案不含未渲染的 Markdown 星号',
    ui.purgeModalNoMarkdown === true,
    String(ui.purgeModalText).slice(0, 200),
  );

  check('V8b 彻底清除确认框里有「取消」按钮', ui.purgeCancelFound === true, '');
  check(
    'V8b 取消彻底清除后伙伴仍留在已归档（status=deleting）',
    ui.statusAfterPurgeCancel === 'deleting',
    `status=${String(ui.statusAfterPurgeCancel)}`,
  );
  check(
    'V8b 取消彻底清除后已归档弹窗仍在',
    ui.trashStillOpenAfterPurgeCancel === true,
    '',
  );
  check(
    'V8b 取消彻底清除后条目数不变',
    ui.trashRowsAfterPurgeCancel === 1,
    `rows=${String(ui.trashRowsAfterPurgeCancel)}`,
  );

  // ---- 嵌套 confirm 按 Escape：只关确认框，不关底层已归档 ----
  check('V8b 嵌套确认框已弹出', ui.nestedConfirmShown === true, '');
  check(
    'V8b 嵌套 confirm 里按 Escape 关掉的是确认框',
    ui.nestedConfirmClosedAfterEscape === true,
    `closed=${String(ui.nestedConfirmClosedAfterEscape)}`,
  );
  check(
    'V8b 嵌套 confirm 里按 Escape 不得误关底层已归档弹窗',
    ui.trashSurvivedNestedEscape === true,
    `survived=${String(ui.trashSurvivedNestedEscape)}`,
  );

  // ---- 最终确认彻底清除 ----
  check('V8b 再次点彻底清除能重新弹出确认框', ui.finalConfirmShown === true, '');
  check('V8b 最终确认框里有「彻底清除」按钮', ui.purgeConfirmFound === true, '');
  check(
    'V8b 确认后该实体从 entity.list 消失',
    ui.purgedStillListed === false,
    `stillListed=${String(ui.purgedStillListed)}`,
  );
  check(
    'V8b 确认后 orphanIds 不含该实体（不是残留目录）',
    ui.orphanIdsAfterPurge === false,
    `orphan=${String(ui.orphanIdsAfterPurge)}`,
  );
  check(
    'V8b 确认后已归档条目清空',
    ui.trashRowsAfterPurge === 0,
    `rows=${String(ui.trashRowsAfterPurge)}`,
  );
  check(
    'V8b 确认后已归档显示空态',
    ui.trashEmptyHint === true,
    String(ui.trashEmptyHint),
  );
  check(
    'V8b 确认后已归档计数归零',
    ui.trashCountAfterPurge === '0',
    `count=${String(ui.trashCountAfterPurge)}`,
  );

  // =========================================================================
  // V11 · 检视器折叠按钮的箭头旋转（真实 Chromium 计算样式）
  //
  // 渲染单测跑在假 DOM 上，只能证明类名与属性挂对了。「箭头确实转了
  // 180 度」必须读 getComputedStyle 才算数，所以这段只在真窗口里做。
  // 探针的断言点全部安排在过渡结束（260ms > 180ms）之后，读的是端点而非
  // 中间态；否则会偶发读到 97.3deg 这类半路矩阵。
  //
  // 只保留「渲染单测证不了」的部分：计算样式、过渡参数、与 .inspector 的
  // 时长一致性。类名 / aria / 文案的往返由 E14 的假 DOM 用例覆盖，
  // 在这里重复只会摊薄信号、拉长 desktop 池耗时。
  // =========================================================================
  console.log('\n--- V11 · 检视器折叠按钮箭头旋转 ---');
  check(
    'V11 探针未抛错（失败不连坐其它断言）',
    ui.inspThrown === undefined,
    String(ui.inspThrown),
  );
  check('V11 找到 #inspector-toggle 与其中的 svg', ui.inspToggleFound === true && ui.inspToggleSvgFound === true,
    `toggleChildElementCount=${String(ui.inspIconChildCount)}`);
  check(
    'V11 初始 aria-controls=inspector（唯一的静态初值断言，JS 不写这个属性）',
    ui.inspControlsInitial === 'inspector',
    `aria-controls=${String(ui.inspControlsInitial)}`,
  );
  check(
    'V11 svg 的 transform 过渡为 0.18s ease（与任务书指定值一致）',
    // 运行机器若开着「减弱动态效果」，CSS 会把 transition 降级成 none ——
    // 那是正确行为，不能判成失败。此时改验「已归零」；降级分支的完整
    // 覆盖由 V11b 用 CDP 主动模拟，不依赖本机设置。
    ui.inspReducedMotion === true
      ? Number(ui.inspTransitionMs) === 0 || String(ui.inspTransitionDuration) === '0s'
      : ui.inspTransitionMentionsTransform === true &&
        Math.abs(Number(ui.inspTransitionMs) - 180) < 1,
    `reducedMotion=${String(ui.inspReducedMotion)} ${String(ui.inspTransitionText)}`,
  );
  check(
    'V11 过渡曲线为 ease',
    String(ui.inspTransitionTiming) === 'ease',
    `timing=${String(ui.inspTransitionTiming)}`,
  );
  check(
    'V11 箭头过渡时长与 .inspector 宽度过渡完全一致（面板与箭头同步到位）',
    // reduce 主机上箭头动画被降级、面板宽度过渡**仍保留**（@media 只作用于
    // #inspector-toggle svg），此时「两者同步」是空命题，不该硬比——
    // 否则这条会在开启减弱动态效果的机器上必然假红。降级分支本身由 V11b
    // 用 CDP 主动模拟覆盖，不依赖本机设置。
    ui.inspReducedMotion === true
      ? Number(ui.inspTransitionMs) === 0
      : ui.inspDurationMatchesPanel === true && ui.inspTimingMatchesPanel === true,
    `reducedMotion=${String(ui.inspReducedMotion)} svg=${String(ui.inspTransitionText)} panel=${String(ui.inspPanelDurationMs)}ms/${String(ui.inspPanelTiming)}`,
  );
  check(
    'V11 初始变换为未旋转（none 或单位矩阵）',
    ui.inspMatrixInitialIdentity === true,
    JSON.stringify(ui.inspMatrixInitial),
  );
  check(
    'V11 折叠后箭头计算变换为 180deg 旋转矩阵（a≈-1、d≈-1、b≈c≈0）',
    ui.inspMatrixCollapsedIs180 === true,
    JSON.stringify(ui.inspMatrixCollapsed),
  );
  check(
    'V11 恢复展开后箭头回到未旋转（none 或单位矩阵）',
    ui.inspMatrixExpandedIdentity === true,
    JSON.stringify(ui.inspMatrixExpanded),
  );

  // -------------------------------------------------------------------------
  // V11b · 减弱动态效果（prefers-reduced-motion: reduce）降级
  //
  // 这条分支正常运行时永远走不到。探针用 CDP 模拟媒体特性把系统设置成
  // 「减弱动态效果」，确认 transition 真被置为 none —— 否则把整块
  // @media 删掉也不会有任何测试变红。
  // -------------------------------------------------------------------------
  console.log('\n--- V11b · 减弱动态效果降级 ---');
  const rm = typeof ui.reducedMotion === 'object' && ui.reducedMotion !== null
    ? ui.reducedMotion
    : null;
  check('V11b 拿到了 reduced-motion 探针结果', rm !== null, JSON.stringify(ui.reducedMotion));
  if (rm !== null && rm.thrown === undefined) {
    check('V11b 模拟生效（matchMedia 命中 reduce）', rm.reducedMatches === true, '');
    check(
      'V11b 陪伴视图已真正激活（读到的计算样式不是隐藏元素的退化值）',
      rm.companionsActive === true,
      `companionsWasInactive=${String(rm.companionsWasInactive)} companionsActive=${String(rm.companionsActive)}`,
    );
    check('V11b 探针找得到 svg', rm.svgFound === true, '');
    check(
      'V11b 降级后 transition 时长归零（没有持续动画）',
      rm.durationIsZero === true,
      String(rm.transitionText),
    );
    check(
      'V11b 降级后仍能立即翻转到 180deg（跳过过渡而不是丢掉动画）',
      rm.reached180Immediately === true,
      `transform=${String(rm.transformAfterTick)}`,
    );
  } else if (rm !== null) {
    check('V11b 探针未抛错', false, String(rm.thrown));
  }


  // =========================================================================
  // V9 · 急停开关 + 重启后回显
  // =========================================================================
  console.log('\n--- V9 · 急停与重启回显 ---');
  // 急停与重启都要先过语义确认弹窗。这两个布尔此前**完全没有断言**，
  // 于是「弹窗不可见」时探针静默返回 false 也能一路绿到底。
  check(
    'V9 急停确认弹窗可见并点到了确定',
    ui.haltConfirmClicked === true,
    JSON.stringify(ui.confirmInvisible ?? {}),
  );
  check('V9 急停前状态是「运行中」', ui.beforeHalted === true, String(ui.beforeHaltText).slice(0, 160));
  check('V9 点急停后状态页显示「已急停」', ui.afterHalted === true, String(ui.afterHaltKv).slice(0, 200));
  check('V9 急停后有明确提示', String(ui.haltMessage).includes('已急停'), String(ui.haltMessage));
  check('V9 急停后「急停」按钮被禁用', ui.haltDisabled === true, '');
  check('V9 急停后「恢复」按钮可用', ui.resumeEnabled === true, '');
  eq('V9 急停后 bridge 复核 halted=true', ui.bridgeHalted, true);
  check('V9 急停提示说明"重启后仍保持"', String(ui.haltHint).includes('重启'), String(ui.haltHint));

  // ---- 重启内核 ----
  check(
    'V9 重启确认弹窗可见并点到了确定',
    ui.restartConfirmClicked === true,
    JSON.stringify(ui.confirmInvisible ?? {}),
  );
  check('V9 内核确实重启了（bootId 变化）', ui.bootIdChanged === true, `${String(ui.bootIdBefore)} → ${String(ui.bootIdAfter)}`);
  eq('V9 重启后 bridge 复核 halted 仍为 true', ui.haltedAfterRestart, true);
  check('V9 重启后状态页仍显示「已急停」', ui.kvAfterRestartHalted === true, String(ui.afterRestartKv).slice(0, 200));
  check(
    'V9 手动再刷新一次仍显示「已急停」（不是一次性渲染残留）',
    // 同时要求 `refreshLeftDisabled`：只断言文本的话，那段文本在点击之前就已经是
    // 「已急停」（上一行 `kvAfterRestartHalted` 刚确认过），条件在点击瞬间即成立，
    // 刷新真的坏掉也照样绿。禁用态「出现→复位」才证明这一轮 refresh 真的走完了。
    ui.stillHaltedAfterRefresh === true && ui.refreshLeftDisabled === true,
    JSON.stringify({
      stillHaltedAfterRefresh: ui.stillHaltedAfterRefresh,
      refreshWasEnabledBeforeClick: ui.refreshWasEnabledBeforeClick,
      refreshLeftDisabled: ui.refreshLeftDisabled,
      kvAfterManualRefresh: String(ui.kvAfterManualRefresh).slice(0, 200),
    }),
  );

  // =========================================================================
  // W1 · 控制台诊断开关（思考过程采集）UI 闭环
  // =========================================================================
  console.log('\n--- W1 · 控制台诊断开关 ---');
  check('W1 诊断卡片存在（#diag-reasoning-card）', ui.diagCardFound === true, '');
  check('W1 开关复选框存在（#diag-capture-reasoning）', ui.diagCheckboxFound === true, '');
  check(
    'W1 初始 bridge 读取成功',
    ui.diagInitialBridgeOk === true,
    String(ui.diagInitialSource),
  );
  eq('W1 初始 captureReasoning 为 false（默认关闭）', ui.diagInitialCapture, false);
  eq('W1 初始 UI 勾选态与 bridge 一致', ui.diagInitialChecked, false);
  eq('W1 初始未被禁用（非 env 锁定）', ui.diagInitialDisabled, false);
  check(
    'W1 初始提示说明了写入位置与安全边界',
    String(ui.diagHintText).includes('transcripts') ||
      (String(ui.diagHintText).includes('转录') &&
        String(ui.diagHintText).includes('不会注入')),
    String(ui.diagHintText).slice(0, 200),
  );

  if (ui.diagInitialDisabled !== true) {
    check('W1 点击后 bridge 返回值成功', ui.diagAfterSetBridgeOk === true, '');
    eq('W1 点击后 bridge 的 captureReasoning 与期望一致', ui.diagAfterSetCapture, ui.diagWanted);
    eq('W1 点击后复选框勾选态与 bridge 一致', ui.diagAfterSetChecked, ui.diagWanted);
    eq('W1 切换后来源变为 config', ui.diagAfterSetSource, 'config');
    check(
      'W1 切换后提示文案随状态变化',
      String(ui.diagHintAfterSet).includes('已开启') || String(ui.diagHintAfterSet).includes('已关闭'),
      String(ui.diagHintAfterSet).slice(0, 200),
    );
    check('W1 重新进入控制台后 bridge 仍可读', ui.diagReloadBridgeOk === true, '');
    eq(
      'W1 重新进入控制台后状态不弹回（与切换值一致）',
      ui.diagReloadCapture,
      ui.diagWanted,
    );
    eq('W1 重新进入控制台后 UI 勾选态一致', ui.diagReloadChecked, ui.diagWanted);
  }

  // ---- U1 不变量（不得因为新增诊断通道而破防）----
  //
  // 现状是 7 个顶层键（含 Wave 4 引入的 `plugins`）。任务书 §2.4 写的"恰好 6 个"
  // 描述的是引入 plugins 之前的基线；这里的判据以**仓库当前既有不变量**为准：
  // 其它既有套件（desktop-play-controls / desktop-memory-v2-contract /
  // desktop-phase2a-contract）都断言 7。**本次改动不得增加第 8 个键**。
  eq('U1 window.wisp 顶层键数保持现状（未因诊断开关新增命名空间）', ui.u1TopLevelCount, 7);
  check(
    'U1 顶层键名与预期一致',
    JSON.stringify(ui.u1TopLevelKeys) ===
      JSON.stringify([
        'chat',
        'desktop',
        'entities',
        'kernel',
        'play',
        'plugins',
        'providers',
      ]),
    JSON.stringify(ui.u1TopLevelKeys),
  );
  eq('U1 顶层无禁用泛型通道名', ui.u1BannedHits, 0);
  eq('U1 kernel 命名空间无禁用泛型通道名', ui.u1KernelBannedHits, 0);
  check(
    'U1 kernel 命名空间含新增的 diagnostics / setDiagnostics',
    Array.isArray(ui.u1KernelKeys) &&
      ui.u1KernelKeys.includes('diagnostics') &&
      ui.u1KernelKeys.includes('setDiagnostics'),
    JSON.stringify(ui.u1KernelKeys),
  );
  eq('U1 诊断卡片 DOM 无 40+ 连续 token（DOM 扫描红线）', ui.u1DiagTokenHits, 0);

  // =======================================================================
  // T10 · 一体化 Studio 顶栏（36px）
  //
  // 独立成节：只碰 #titlebar / #rail / #stage 与两个胶囊，
  // 与 V8b/V10 的 #inspector-toggle 相邻区域无关，降低与并行任务的合入冲突。
  //
  // 判「贴顶」不能只看元素存不存在：`.titlebar` 是 `position: fixed` +
  // `inset: 0 0 auto 0`，只要 CSS 被漏迁移 `rect.top` 就会变成 36（跟着
  // `.rail` 一起下移）。所以这里同时验 top/高度/与 rail 的相对关系。
  // =======================================================================
  console.log('\n--- T10 · 一体化顶栏 ---');
  const titlebar = (typeof ui.titlebar === 'object' && ui.titlebar !== null) ? ui.titlebar : null;

  check('T10 探测到顶栏结果', titlebar !== null, JSON.stringify(titlebar).slice(0, 200));
  if (titlebar !== null && titlebar.thrown === undefined) {
    check('T10 真实 DOM 里找得到 #titlebar', titlebar.found === true, '');

    // ---- 原生菜单栏确实被移除（主进程侧断言，不信渲染层自报）----
    check(
      'T10 非 macOS 下应用菜单已清空（Menu.getApplicationMenu() === null）',
      titlebar.menuAssertionApplies === false || titlebar.menuIsNull === true,
      `menuIsNull=${String(titlebar.menuIsNull)} applies=${String(titlebar.menuAssertionApplies)}`,
    );

    // ---- 窗口尺寸约束 ----
    const size = Array.isArray(titlebar.windowSize) ? titlebar.windowSize : [];
    const minSize = Array.isArray(titlebar.windowMinSize) ? titlebar.windowMinSize : [];
    check(
      'T10 窗口最小尺寸为 820 × 560',
      Number(minSize[0]) === 820 && Number(minSize[1]) === 560,
      `minSize=${JSON.stringify(minSize)}`,
    );
    check(
      'T10 窗口实际尺寸不小于最小尺寸',
      Number(size[0]) >= 820 && Number(size[1]) >= 560,
      `size=${JSON.stringify(size)}`,
    );

    // ---- 几何：贴顶、36px、不与导航轨重叠 ----
    const rect = titlebar.rect || {};
    check(
      'T10 顶栏贴顶（rect.top === 0）',
      Number(rect.top) === 0,
      `top=${String(rect.top)}`,
    );
    check(
      'T10 顶栏高度约 36px',
      Math.abs(Number(rect.height) - 36) <= 2,
      `height=${String(rect.height)}`,
    );
    check(
      'T10 顶栏横向铺满（left === 0 且 width === 视口宽）',
      Number(rect.left) === 0 &&
        Number(titlebar.innerWidth) > 0 &&
        Math.abs(Number(rect.width) - Number(titlebar.innerWidth)) <= 2,
      `left=${String(rect.left)} width=${String(rect.width)} innerWidth=${String(titlebar.innerWidth)}`,
    );
    check('T10 顶栏是 fixed 定位', titlebar.position === 'fixed', String(titlebar.position));

    if (titlebar.isMac === true) {
      // macOS 原生交通灯在左上角（style.css: padding: 0 14px 0 78px），右侧无系统三键
      check(
        'T10 macOS 左侧留出交通灯安全区（>=72px）且右侧留边距（>=12px）',
        Number(titlebar.leftSafeGap) >= 72 && Number(titlebar.rightSafeGap) >= 12,
        `leftSafeGap=${String(titlebar.leftSafeGap)} rightSafeGap=${String(titlebar.rightSafeGap)}`,
      );
    } else {
      // 右侧 144px 是原生 — □ × 的热区，顶栏右边界不得侵入
      check(
        'T10 右侧留出原生三键安全区（不侵入 144px）',
        Number(titlebar.rightSafeGap) >= 144,
        `rightSafeGap=${String(titlebar.rightSafeGap)}`,
      );
    }

    const railRect = titlebar.railRect || {};
    check(
      'T10 导航轨 #rail 从 36px 下沿开始（不被顶栏压住）',
      Number(railRect.top) >= 36,
      `rail.top=${String(railRect.top)}`,
    );
    const stageRect = titlebar.stageRect || {};
    check(
      'T10 工作区 #stage 同样从 36px 下沿开始',
      Number(stageRect.top) >= 36,
      `stage.top=${String(stageRect.top)}`,
    );

    // ---- 面包屑 ----
    // 先验「陪伴 · 伙伴名」这条分支：它最容易写错，也最容易被「只看视图名」
    // 的断言漏掉。若列表里找不到目标行，这里会直接失败而不是静默跳过。
    check(
      'T10 在陪伴视图选中伙伴后面包屑为「陪伴 · 伙伴名」',
      String(titlebar.crumbAfterSelect) === '陪伴 · UI冒烟改名',
      `crumb=${String(titlebar.crumbAfterSelect)}`,
    );
    check(
      'T10 面包屑不含生 entityId（缺名时退回视图名而非 UUID）',
      !/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}/i.test(String(titlebar.crumbAfterSelect)),
      `crumb=${String(titlebar.crumbAfterSelect)}`,
    );
    check(
      'T10 切到控制台后面包屑显示「控制台」',
      String(titlebar.crumbAfterRuntime) === '控制台',
      `crumb=${String(titlebar.crumbAfterRuntime)}`,
    );

    // ---- 内核胶囊 ----
    check(
      'T10 急停后内核胶囊显示「已急停」',
      String(titlebar.kernelText) === '已急停',
      `text=${String(titlebar.kernelText)}`,
    );
    check('T10 急停后内核胶囊带 is-bad 高亮', titlebar.kernelHasBad === true, '');
    // 点击前必须**不在** runtime，否则「点完还在 runtime」是恒真断言
    check(
      'T10 点胶囊前不在控制台（为点击断言建立前提）',
      titlebar.viewBeforeKernelClick === false,
      `before=${String(titlebar.viewBeforeKernelClick)}`,
    );
    check(
      'T10 点内核胶囊确实切到控制台视图',
      titlebar.viewAfterKernelClick === true,
      `after=${String(titlebar.viewAfterKernelClick)}`,
    );

    // ---- 在玩胶囊：无在玩伙伴时零占位 ----
    check(
      'T10 无在玩伙伴时在玩胶囊完全隐藏（display:none）',
      titlebar.playPillHidden === true,
      '',
    );
  } else if (titlebar !== null) {
    check('T10 顶栏探测未抛错', false, String(titlebar.thrown));
  }

  // =======================================================================
  // T9 · 游玩页（真实 DOM）
  // =======================================================================
  const play = (typeof ui.play === 'object' && ui.play !== null) ? ui.play : null;

  check('T9 探测到「游玩」页签', play !== null && play.tabFound === true,
    JSON.stringify(play).slice(0, 160));
  if (play !== null && play.thrown === undefined) {
    check('T9 游玩面板已激活', play.panelActive === true, '');
    check('T9 三块区域都在（插件 / 位置 / 状态）',
      play.hasPluginsList === true && play.hasPresenceForm === true && play.hasStatusList === true,
      JSON.stringify({ p: play.hasPluginsList, f: play.hasPresenceForm, s: play.hasStatusList }));
    check('T9 有「退出世界」按钮', play.hasLeaveButton === true, '');

    // e2e 用空临时 dataDir，没有 plugins.json，所以列表为空是正确的。
    // 真正验的是「不报错」与「为空时界面不崩」。
    check('T9 插件列表查询成功',
      typeof play.pluginOptionCount === 'number' && play.pluginOptionCount >= 0,
      'count=' + String(play.pluginOptionCount));
    check('T9 没有插件时页面给出可读提示',
      String(play.panelText).includes('没有可加入的游戏插件') || play.pluginOptionCount > 0,
      String(play.panelText).slice(0, 160).replace(/\n/g, ' '));
    check('T9 地址字段渲染与插件数量一致',
      Array.isArray(play.addressFieldNames) &&
      (play.pluginOptionCount === 0
        ? play.addressFieldNames.length === 0
        : play.addressFieldNames.length > 0),
      'fields=' + JSON.stringify(play.addressFieldNames));
    check('T9 实体下拉已填充',
      typeof play.entityOptionCount === 'number' && play.entityOptionCount > 0,
      'count=' + String(play.entityOptionCount));
    check('T9 页面说明了默认身份来源', play.mentionsDefaultName === true,
      String(play.panelText).slice(0, 160).replace(/\n/g, ' '));
  } else if (play !== null) {
    check('T9 游玩页探测未抛错', false, String(play.thrown));
  }
} else if (ui !== null) {
  // 走到这里说明 runUiSmoke 的整段脚本整体失败，后续所有 check 都已被跳过。
  // 若是**解析期**语法错误，V11 段的 try/catch 兜不住（整段 IIFE 都没跑起来），
  // 会表现成这里一条红、其余断言静默消失 —— 所以要把这个区分写在失败信息里。
  check(
    'UI 冒烟未抛错（若仅此条红且统计数骤减，先查模板字符串里的正则转义）',
    false,
    String(ui.thrown),
  );
}

// ---- 截图 ----
const shotExists = await exists(shotPath);
check('窗口截图已生成', shotExists, shotPath);
if (shotExists) {
  const info = await stat(shotPath);
  check('截图不是空白（> 10KB）', info.size > 10_240, `${info.size} bytes`);
  console.log(`截图：${shotPath}（${info.size} bytes）`);
}

await rm(smokeDataDir, { recursive: true, force: true }).catch(() => undefined);
summary('T6-UI');
process.exit(exitCodeForFailures());
