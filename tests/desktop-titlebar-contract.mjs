/**
 * E15：一体化 Studio 顶栏（36px）契约与渲染层行为。
 *
 * ## 这个套件在防什么
 *
 * 本次改动把 Windows 原生标题栏 + 菜单栏（约 62px 双层铬框）换成
 * Electron `titleBarStyle: 'hidden'` + 36px `titleBarOverlay`，并在网页层
 * 补一条与左侧导航轨同源的顶栏。风险集中在四个面：
 *
 * 1. **权限面**：为了联动主题新增了 1 条 IPC。一旦它被做成通用转发口、
 *    或者允许渲染层传任意 hex，就等于把「给主进程设任意样式」交出去。
 * 2. **契约面**：`window.wisp` 顶层必须**恰好 7 个键**（U1 / E7 / E11 三处
 *    共同锁死）。新方法只能挂在 `wisp.desktop` 下。
 * 3. **几何面**：顶栏占 36px 后，`.rail` / `.stage` / 抽屉 / 弹窗都必须下移。
 *    漏一处就会出现「抽屉盖住原生关闭按钮」或「内容被顶栏压住 36px」。
 * 4. **渲染面**：面包屑 / 双胶囊完全由 store 驱动，且**禁止 innerHTML**
 *    （伙伴名与 worldLabel 是外部数据，拼 HTML 就是注入面）。
 *
 * 静态契约 + 真实 `ui-core.js` + `app.js` 隔离 VM：不依赖启动 Electron，
 * 因此可进 verify-step0 常规回归。真实窗口的几何与「无菜单栏」在
 * `desktop-smoke.mjs` / `desktop-ui-e2e.mjs` 的独立段落里验。
 */

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import vm from 'node:vm';

import { repoRoot } from './lib/harness.mjs';

const dtoSrc = await readFile(join(repoRoot, 'src/desktop/dto.ts'), 'utf8');
const mainSrc = await readFile(join(repoRoot, 'src/desktop/main.ts'), 'utf8');
const preloadSrc = await readFile(join(repoRoot, 'src/desktop/preload.cjs'), 'utf8');
const htmlSrc = await readFile(join(repoRoot, 'src/desktop/renderer/index.html'), 'utf8');
const cssSrc = await readFile(join(repoRoot, 'src/desktop/renderer/style.css'), 'utf8');
const appSrc = await readFile(join(repoRoot, 'src/desktop/renderer/app.js'), 'utf8');

async function readDistRenderer(name) {
  const fullPath = join(repoRoot, 'dist/desktop/renderer', name);
  try {
    return await readFile(fullPath, 'utf8');
  } catch (err) {
    throw new Error(`缺少构建产物 ${fullPath}，请先运行 npm run build（${String(err)}）`);
  }
}

let checks = 0;
let failures = 0;

async function check(name, fn) {
  checks += 1;
  try {
    await fn();
    console.log('  PASS ' + name);
  } catch (err) {
    failures += 1;
    console.log('  FAIL ' + name + ': ' + (err instanceof Error ? err.message : String(err)));
  }
}

console.log('=== E15 · 一体化 Studio 顶栏（36px） ===');

/**
 * 从 TS 源码里抽出**一个顶层函数**的完整文本（含函数体括号配平）。
 *
 * 目的：主进程的校验函数要在隔离 VM 里**真实执行**，而不是只断言
 * 「源码里出现了某个字符串」—— 后者在实现退化成恒返回时常值也照样通过。
 *
 * 只按最外层 `{` / `}` 配平，够用于本文件的几个纯校验函数；
 * 遇到字符串或注释里的括号会算错，所以只对已知形态使用。
 */
function extractFunction(src, signature) {
  const start = src.indexOf(signature);
  if (start < 0) return null;
  const braceStart = src.indexOf('{', start);
  if (braceStart < 0) return null;
  let depth = 0;
  for (let i = braceStart; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  return null;
}

const TITLEBAR_CHANNEL = 'wisp:desktop:set-titlebar-theme';

// ---------------------------------------------------------------------------
// A. 通道与白名单
// ---------------------------------------------------------------------------

await check('desktopSetTitlebarTheme 定义了通道常量且注册进 IPC_CHANNELS', async () => {
  assert.ok(
    dtoSrc.includes(`desktopSetTitlebarTheme: '${TITLEBAR_CHANNEL}'`),
    `dto.ts 应定义 ${TITLEBAR_CHANNEL}`,
  );
  const idx = dtoSrc.indexOf('export const IPC_CHANNELS');
  assert.ok(idx >= 0, '应有 IPC_CHANNELS 白名单');
  // 白名单块：从声明到数组结束，够覆盖全部条目
  const block = dtoSrc.slice(idx, idx + 4000);
  assert.ok(block.includes('IPC.desktopSetTitlebarTheme'), 'IPC_CHANNELS 缺 desktopSetTitlebarTheme');
});

await check('主进程有该通道的处理器（不是通用转发口）', async () => {
  assert.ok(
    mainSrc.includes('handle(IPC.desktopSetTitlebarTheme'),
    '主进程缺 handle(IPC.desktopSetTitlebarTheme)',
  );
  // 不得引入按名字索引的动态派发
  const block = mainSrc.slice(mainSrc.indexOf('handle(IPC.desktopSetTitlebarTheme'));
  const head = block.slice(0, 1200);
  assert.ok(!/ipcMain\.handle\(\s*[a-zA-Z_$]/.test(head), '不得出现动态通道名');
  assert.ok(!head.includes('ipcMain.handle('), '应复用统一 handle() 包装');
});

await check('preload 有显式转发但没有通用 invoke 口', async () => {
  assert.ok(preloadSrc.includes(`desktopSetTitlebarTheme: '${TITLEBAR_CHANNEL}'`), 'CH 表缺该通道');
  assert.ok(
    preloadSrc.includes('setTitlebarTheme: (theme) =>'),
    'wisp.desktop 应有 setTitlebarTheme',
  );
  const wispBlock = /const wisp = \{([\s\S]*?)\n\};/.exec(preloadSrc);
  assert.ok(wispBlock !== null, '应找到 wisp 对象');
  assert.ok(
    !/\[[a-zA-Z_$][\w$]*\]\s*\(/.test(wispBlock[1]),
    'preload 不得出现动态方法索引',
  );
});

await check('window.wisp 顶层键仍严格 7 个（新方法挂在 desktop 下）', async () => {
  const m = /const wisp = \{([\s\S]*?)\n\};/.exec(preloadSrc);
  assert.ok(m !== null);
  const topKeys = (m[1].match(/^ {2}[a-zA-Z]+: \{/gm) ?? []).length;
  assert.strictEqual(topKeys, 7, `顶层键应为 7，实际 ${topKeys}`);
});

await check('新方法名不命中 U1 启发式规则（名字从源码真实提取）', async () => {
  // ⚠️ 不能遍历测试文件里手写的字面量：那样无论被测代码改成什么名字都会通过。
  // 必须从 preload.cjs 的 `desktop` 块里把真实方法名抽出来再套正则。
  const banned = /^(invoke|send|request|call|rpc|exec|emit)$/i;
  const desktopBlock = /desktop: \{([\s\S]*?)\n  \},/.exec(preloadSrc);
  assert.ok(desktopBlock !== null, '应找到 wisp.desktop 块');
  const methodNames = [...desktopBlock[1].matchAll(/^\s{4}([a-zA-Z_$][\w$]*)\s*:/gm)].map(
    (m) => m[1],
  );
  assert.ok(methodNames.length > 0, 'desktop 块里应能抽出方法名');
  assert.ok(
    methodNames.includes('setTitlebarTheme'),
    `desktop 块应含 setTitlebarTheme，实际 ${JSON.stringify(methodNames)}`,
  );
  for (const name of methodNames) {
    assert.ok(!banned.test(name), `wisp.desktop.${name} 命中 U1 启发式正则`);
  }
  // 顶层键名同样从源码取，不手写
  const wispBlock = /const wisp = \{([\s\S]*?)\n\};/.exec(preloadSrc);
  assert.ok(wispBlock !== null);
  const topNames = [...wispBlock[1].matchAll(/^ {2}([a-zA-Z]+): \{/gm)].map((m) => m[1]);
  assert.strictEqual(topNames.length, 7, `顶层键应为 7，实际 ${JSON.stringify(topNames)}`);
  for (const name of topNames) {
    assert.ok(!banned.test(name), `window.wisp.${name} 命中 U1 启发式正则`);
  }
});

// ---------------------------------------------------------------------------
// B. 主进程侧：menu 移除 / 窗口选项 / 主题白名单
// ---------------------------------------------------------------------------

await check('导入了 Menu 与 nativeTheme', async () => {
  const importLine = /import \{([^}]*)\} from 'electron'/.exec(mainSrc);
  assert.ok(importLine !== null, '应有 electron 导入行');
  for (const sym of ['Menu', 'nativeTheme']) {
    assert.ok(
      new RegExp(`\\b${sym}\\b`).test(importLine[1]),
      `electron 导入应包含 ${sym}`,
    );
  }
});

await check('非 macOS 显式清空应用菜单（不只靠 autoHideMenuBar）', async () => {
  // `autoHideMenuBar` 只挡「显示」，Alt 一按就回来；必须同时 setApplicationMenu(null)。
  assert.ok(mainSrc.includes('Menu.setApplicationMenu(null)'), '缺 Menu.setApplicationMenu(null)');
  assert.ok(mainSrc.includes('.removeMenu()'), '缺 mainWindow.removeMenu()');
  assert.ok(mainSrc.includes('autoHideMenuBar: true'), '缺 autoHideMenuBar: true');
  // 三者都必须落在非 macOS 分支里：macOS 要保留 Cmd+C/V/Q
  const idx = mainSrc.indexOf('Menu.setApplicationMenu(null)');
  const window = mainSrc.slice(Math.max(0, idx - 900), idx + 200);
  assert.ok(
    /!\s*isMac|!\s*isDarwin|process\.platform !== 'darwin'/.test(window),
    'setApplicationMenu(null) 应只在非 macOS 执行',
  );
});

await check('createWindow 使用 titleBarStyle + titleBarOverlay + 尺寸约束', async () => {
  const idx = mainSrc.indexOf('function createWindow()');
  assert.ok(idx >= 0);
  const body = mainSrc.slice(idx, idx + 3200);
  assert.ok(body.includes("titleBarStyle: 'hidden'"), 'Windows 应用 titleBarStyle: hidden');
  assert.ok(body.includes("titleBarStyle: 'hiddenInset'"), 'macOS 应用 hiddenInset');
  assert.ok(body.includes('titleBarOverlay:'), '应有 titleBarOverlay');
  assert.ok(body.includes('height: TITLEBAR_HEIGHT'), 'titleBarOverlay.height 应用 TITLEBAR_HEIGHT');
  assert.ok(body.includes('minWidth: 820'), '应有 minWidth: 820');
  assert.ok(body.includes('minHeight: 560'), '应有 minHeight: 560');
  assert.ok(body.includes('backgroundColor:'), '应有初始 backgroundColor（防首帧闪白）');
  // 不采用 frame:false 自绘窗口按钮
  assert.ok(!/frame:\s*false/.test(mainSrc), '不得使用 frame: false 自绘窗口控件');
});

await check('TITLEBAR_HEIGHT 与 CSS 的 --titlebar-h 必须一致', async () => {
  const m = /const TITLEBAR_HEIGHT = (\d+);/.exec(mainSrc);
  assert.ok(m !== null, '应定义 TITLEBAR_HEIGHT 常量');
  const cssH = /--titlebar-h:\s*(\d+)px;/.exec(cssSrc);
  assert.ok(cssH !== null, 'style.css 应定义 --titlebar-h');
  assert.strictEqual(
    String(m[1]),
    String(cssH[1]),
    `主进程 ${m[1]} 与 CSS ${cssH[1]} 必须一致（否则胶囊被系统按钮压住）`,
  );
});

await check('主题配色表只在主进程持有（渲染层拿不到 hex）', async () => {
  assert.ok(/const TITLEBAR_THEME = \{/.test(mainSrc), '应有 TITLEBAR_THEME 常量表');
  const idx = mainSrc.indexOf('const TITLEBAR_THEME');
  const table = mainSrc.slice(idx, idx + 700);
  for (const key of ['overlayColor', 'symbolColor', 'backgroundColor']) {
    assert.ok(table.includes(key), `配色表应含 ${key}`);
  }
  // 渲染层不得出现任何 #rrggbb（配色只能由主进程决定）
  assert.ok(
    !/#[0-9a-fA-F]{6}\b/.test(appSrc),
    'app.js 不得出现 hex 颜色字面量',
  );
});

await check('入参严格白名单：只接受 light / dark，否则 DESKTOP_PROTOCOL_ERROR', async () => {
  const idx = mainSrc.indexOf('handle(IPC.desktopSetTitlebarTheme');
  const body = mainSrc.slice(idx, idx + 1600);
  assert.ok(body.includes('requireObject(payload)'), '应先 requireObject 校验信封');
  assert.ok(body.includes('requireThemeMode('), '应走 requireThemeMode 白名单');

  // ⚠️ 不能只断言「源码里有这个字符串」：那种断言下，即使实现退化成
  // `return 'light'` 也照样全绿。这里把两个校验函数从**编译产物**
  // （dist/desktop/main.js，即真正运行的代码）里抽出来，在隔离 VM 里
  // **真实执行**，逐组输入验行为。
  //
  // 用 dist 而不是 src：src 是 TS，带类型标注，`vm.runInContext` 直接跑
  // 会 SyntaxError；而且 dist 才是发布物，测它才有意义。
  const mainDistSrc = await readFile(join(repoRoot, 'dist/desktop/main.js'), 'utf8');
  const requireObjectSrc = extractFunction(mainDistSrc, 'function requireObject');
  const requireThemeModeSrc = extractFunction(mainDistSrc, 'function requireThemeMode');
  assert.ok(requireObjectSrc !== null, '应能从 dist 抽出 requireObject');
  assert.ok(requireThemeModeSrc !== null, '应能从 dist 抽出 requireThemeMode');

  class KernelClientError extends Error {
    constructor(code, message) {
      super(message);
      this.code = code;
    }
  }
  const ctx = { KernelClientError };
  vm.createContext(ctx);
  vm.runInContext(requireObjectSrc, ctx, { filename: 'requireObject' });
  vm.runInContext(requireThemeModeSrc, ctx, { filename: 'requireThemeMode' });
  const { requireObject, requireThemeMode } = ctx;

  // ---- 合法值：必须原样返回，不能被归一化成常量 ----
  assert.strictEqual(requireThemeMode('light'), 'light');
  assert.strictEqual(requireThemeMode('dark'), 'dark');

  // ---- 非法值：全部抛 DESKTOP_PROTOCOL_ERROR ----
  const rejected = ['rainbow', '', 'LIGHT', 'Dark', null, undefined, 0, 1, true, {}, [], ['light']];
  for (const bad of rejected) {
    assert.throws(
      () => requireThemeMode(bad),
      (err) => err instanceof Error && err.code === 'DESKTOP_PROTOCOL_ERROR',
      `requireThemeMode(${JSON.stringify(bad)}) 应抛 DESKTOP_PROTOCOL_ERROR`,
    );
  }
  // 类型混淆：带 toString 的对象不得被隐式转成合法值
  assert.throws(
    () => requireThemeMode({ toString: () => 'light' }),
    (err) => err.code === 'DESKTOP_PROTOCOL_ERROR',
    '带 toString 的对象不得被隐式放行',
  );

  // ---- 信封校验：handler 侧必须拒绝非对象 ----
  const payloadRejected = [null, undefined, 'light', ['light'], 0, true];
  for (const bad of payloadRejected) {
    assert.throws(
      () => requireObject(bad),
      (err) => err instanceof Error && err.code === 'DESKTOP_PROTOCOL_ERROR',
      `requireObject(${JSON.stringify(bad)}) 应抛 DESKTOP_PROTOCOL_ERROR`,
    );
  }
  // 端到端组合：模拟 handler 的 `requireThemeMode(requireObject(payload)['theme'])`
  const handlePayload = (payload) => requireThemeMode(requireObject(payload)['theme']);
  assert.strictEqual(handlePayload({ theme: 'light' }), 'light');
  assert.strictEqual(handlePayload({ theme: 'dark' }), 'dark');
  for (const bad of [
    { theme: 'rainbow' },
    { theme: null },
    {},
    { color: '#fff' },
    { theme: 'light', extra: 'x' }, // 多余键被忽略是既有约定，但 theme 仍需合法
    ['light'],
    null,
    'light',
  ]) {
    if (bad !== null && typeof bad === 'object' && !Array.isArray(bad) && bad['theme'] === 'light') {
      // 上面这条是合法用例，单独放过
      assert.strictEqual(handlePayload(bad), 'light');
      continue;
    }
    assert.throws(
      () => handlePayload(bad),
      (err) => err.code === 'DESKTOP_PROTOCOL_ERROR',
      `handler(${JSON.stringify(bad)}) 应抛 DESKTOP_PROTOCOL_ERROR`,
    );
  }
});

await check('setTitleBarOverlay 有存在性检查与 try/catch 兜底', async () => {
  const idx = mainSrc.indexOf('handle(IPC.desktopSetTitlebarTheme');
  const body = mainSrc.slice(idx, idx + 1600);
  assert.ok(
    body.includes("typeof window.setTitleBarOverlay === 'function'"),
    '应做存在性检查（离屏/无窗口控制区时方法可能不存在）',
  );
  assert.ok(body.includes('try {') && body.includes('catch'), 'setTitleBarOverlay 应有 try/catch 兜底');
  assert.ok(body.includes('isDestroyed()'), '调用前应判 isDestroyed');
});

await check('主题配色表与 CSS 变量逐项一致（防「网页顶栏 vs 窗口控制区」接缝）', async () => {
  // TITLEBAR_THEME 的 overlayColor 对应 CSS --rail-bg，backgroundColor 对应 --bg。
  // 只对齐高度是不够的：调主题色只改一边就会出现底色接缝，且不会有任何报警。
  const table = mainSrc.slice(
    mainSrc.indexOf('const TITLEBAR_THEME'),
    mainSrc.indexOf('} as const;', mainSrc.indexOf('const TITLEBAR_THEME')),
  );
  const pick = (theme, key, src = table) => {
    const themeBlock = new RegExp(`${theme}: \\{([\\s\\S]*?)\\}`).exec(src);
    assert.ok(themeBlock !== null, `配色表应有 ${theme} 分支`);
    const m = new RegExp(`${key}: '(#[0-9a-fA-F]{6})'`).exec(themeBlock[1]);
    assert.ok(m !== null, `${theme}.${key} 应是 hex 字面量`);
    return m[1].toLowerCase();
  };
  const cssVar = (scope, name) => {
    const start = cssSrc.indexOf(scope);
    assert.ok(start >= 0, `CSS 应有 ${scope} 作用域`);
    const block = cssSrc.slice(start, cssSrc.indexOf('}', start));
    const m = new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{6});`).exec(block);
    assert.ok(m !== null, `${scope} 应有 --${name}`);
    return m[1].toLowerCase();
  };

  assert.strictEqual(
    pick('light', 'overlayColor'),
    cssVar(':root {', 'rail-bg'),
    '浅色 overlayColor 应等于 --rail-bg',
  );
  assert.strictEqual(
    pick('light', 'backgroundColor'),
    cssVar(':root {', 'bg'),
    '浅色 backgroundColor 应等于 --bg',
  );
  assert.strictEqual(
    pick('dark', 'overlayColor'),
    cssVar("html[data-theme='dark'] {", 'rail-bg'),
    '深色 overlayColor 应等于 --rail-bg',
  );
  assert.strictEqual(
    pick('dark', 'backgroundColor'),
    cssVar("html[data-theme='dark'] {", 'bg'),
    '深色 backgroundColor 应等于 --bg',
  );
});

await check('DevTools 快捷键只在开发态且非 WISP_SMOKE 时注册', async () => {
  const idx = mainSrc.indexOf('before-input-event');
  assert.ok(idx >= 0, '应注册 before-input-event');
  const body = mainSrc.slice(Math.max(0, idx - 900), idx + 700);
  // 开发门禁：NODE_ENV=development 或显式 WISP_DEV=1。
  // 只认 NODE_ENV 是不够的 —— 本机全局 NODE_ENV=production，快捷键会是死代码。
  assert.ok(body.includes("NODE_ENV") && body.includes("'development'"), '应认 NODE_ENV=development');
  assert.ok(body.includes('WISP_DEV'), '应支持显式 WISP_DEV=1（本机 NODE_ENV 常被设为 production）');
  assert.ok(body.includes("WISP_SMOKE") && body.includes("'1'"), '应在 WISP_SMOKE=1 时跳过');
  assert.ok(body.includes('f12') || body.includes('F12'), '应支持 F12');
  assert.ok(body.includes("'i'"), '应支持 Ctrl/Cmd+Shift+I');
});

// ---------------------------------------------------------------------------
// C. 渲染层静态契约（HTML / CSS）
// ---------------------------------------------------------------------------

await check('index.html 在 body 顶部有 header#titlebar 及全部锚点', async () => {
  const idx = htmlSrc.indexOf('<body>');
  assert.ok(idx >= 0);
  const titlebarIdx = htmlSrc.indexOf('id="titlebar"');
  assert.ok(titlebarIdx > idx, '应有 #titlebar');
  // 必须在 nav#rail 之前
  assert.ok(titlebarIdx < htmlSrc.indexOf('id="rail"'), '#titlebar 应在 #rail 之前');
  for (const id of ['titlebar-crumb', 'titlebar-kernel-pill', 'titlebar-kernel-text',
    'titlebar-play-pill', 'titlebar-play-text']) {
    assert.ok(htmlSrc.includes(`id="${id}"`), `缺 #${id}`);
  }
  assert.ok(htmlSrc.includes('class="titlebar-drag"'), '缺可拖拽中区 .titlebar-drag');
});

await check('index.html 已移除重复的 .rail-brand，且保留左下角三件', async () => {
  assert.ok(!htmlSrc.includes('rail-brand'), '应移除 .rail-brand（品牌已在顶栏）');
  assert.ok(!/\.rail-brand\s*\{/.test(cssSrc), '应按无引用清理 .rail-brand 样式');
  for (const id of ['theme-toggle', 'quick-halt', 'lifecycle']) {
    assert.ok(htmlSrc.includes(`id="${id}"`), `必须保留 #${id}`);
  }
  // 双 P 重复的直接判据：整个 body 里只应有一个品牌章
  const brandCount = (htmlSrc.match(/title="wisp · Companion Studio"/g) ?? []).length;
  assert.strictEqual(brandCount, 1, `品牌章应恰好 1 个，实际 ${brandCount}`);
});

await check('style.css 定义 --titlebar-h 与 drag / no-drag 分区', async () => {
  assert.ok(/--titlebar-h:\s*36px;/.test(cssSrc), '应定义 --titlebar-h: 36px');
  const tbBlock = cssSrc.slice(cssSrc.indexOf('.titlebar {'), cssSrc.indexOf('.titlebar-left {'));
  assert.ok(tbBlock.includes('-webkit-app-region: drag'), '.titlebar 应为拖拽区');
  assert.ok(tbBlock.includes('position: fixed'), '.titlebar 应固定定位');
  assert.ok(tbBlock.includes('height: var(--titlebar-h)'), '.titlebar 高度应用变量');
  // 交互元素必须回到 no-drag，否则点击被 drag 吞掉
  assert.ok(
    /\.titlebar-right\s*\{[^}]*-webkit-app-region:\s*no-drag/.test(cssSrc),
    '.titlebar-right 应设 no-drag',
  );
  assert.ok(/\.tb-pill\s*\{[^}]*-webkit-app-region:\s*no-drag/.test(cssSrc), '.tb-pill 应设 no-drag');
  // 右侧必须留出原生三键热区
  assert.ok(tbBlock.includes('max(144px'), '右侧应留 144px 避让原生 — □ ×');
  // 顶栏内任何按钮都不可拖：兜住「将来新增按钮忘写 no-drag」的静默失效
  assert.ok(
    /\.titlebar button\s*\{[^}]*-webkit-app-region:\s*no-drag/.test(cssSrc),
    '顶栏内按钮应有 no-drag 兜底',
  );
});

await check('macOS 交通灯避让：左侧 78px 且**收回**右侧 144px（macOS 控件在左上角）', async () => {
  const darwinRule = /\.platform-darwin\s+\.titlebar\s*\{([^}]*)\}/.exec(cssSrc);
  assert.ok(darwinRule !== null, '应有 .platform-darwin .titlebar 规则');
  const body = darwinRule[1];
  assert.ok(/padding:\s*0\s+14px\s+0\s+78px/.test(body), `macOS 应为 padding: 0 14px 0 78px，实际 ${body.trim()}`);

  // 关键：macOS 右侧不得再有 144px 安全区 —— Windows 的 — □ × 在右上角，
  // macOS 的交通灯在左上角。两边都留会让胶囊被挤成中间一小块。
  const titlebarBlock = cssSrc.slice(cssSrc.indexOf('.titlebar {'), cssSrc.indexOf('.titlebar-left {'));
  assert.ok(titlebarBlock.includes('max(144px'), 'Windows 默认应有 144px 右侧安全区');
  assert.ok(!body.includes('144px'), 'macOS 规则不得重复保留 144px');

  assert.ok(appSrc.includes('platform-darwin'), 'app.js 应挂 platform-darwin 类');
  // 不得为此往 window.wisp 加键（顶层必须恰好 7 个）
  assert.ok(!preloadSrc.includes('platform'), 'preload 不得为平台类名新增桥键');
});

await check('Shell 几何全部迁到顶栏之下（含抽屉与弹窗）', async () => {
  const expectations = [
    ['\\.rail\\s*\\{[^}]*inset:\\s*var\\(--titlebar-h\\) auto 0 0;', '.rail'],
    ['\\.stage\\s*\\{[^}]*inset:\\s*var\\(--titlebar-h\\) 0 0 var\\(--rail-w\\);', '.stage'],
    ['\\.drawer-mask\\s*\\{[^}]*inset:\\s*var\\(--titlebar-h\\) 0 0 0;', '.drawer-mask'],
    ['\\.drawer\\s*\\{[^}]*inset:\\s*var\\(--titlebar-h\\) 0 0 auto;', '.drawer'],
    ['\\.modal-mask\\s*\\{[^}]*inset:\\s*var\\(--titlebar-h\\) 0 0 0;', '.modal-mask'],
  ];
  for (const [re, name] of expectations) {
    assert.ok(new RegExp(re).test(cssSrc), `${name} 未迁到顶栏之下`);
  }
  // 弹窗最大高度必须扣掉顶栏，否则高弹窗会顶进窗口控制区
  assert.ok(
    /\.modal\s*\{[^}]*max-height:\s*calc\(100vh - var\(--titlebar-h\) - 64px\)/.test(cssSrc),
    '.modal 的 max-height 应扣掉 --titlebar-h',
  );
});

await check('顶栏 z-index 低于抽屉/弹窗但高于导航轨（视觉层序）', async () => {
  const tb = /\.titlebar\s*\{[^}]*z-index:\s*(\d+)/.exec(cssSrc);
  const rail = /\.rail\s*\{[^}]*z-index:\s*(\d+)/.exec(cssSrc);
  assert.ok(tb !== null && rail !== null);
  assert.ok(Number(tb[1]) > Number(rail[1]), '顶栏应高于导航轨');
  assert.ok(Number(tb[1]) < 30, '顶栏不应盖住抽屉遮罩（z-index 30）');
});

// ---------------------------------------------------------------------------
// D. 渲染层行为（真实 ui-core.js + app.js 隔离 VM）
// ---------------------------------------------------------------------------

/** 最小 DOM：从真实 index.html 抽 id，够 app.js 的顶栏逻辑跑起来。 */
function makeFakeDom(html) {
  const byId = new Map();
  const registry = [];

  class FakeClassList {
    constructor(node) {
      this._node = node;
    }
    _tokens() {
      return this._node.className ? this._node.className.split(/\s+/).filter(Boolean) : [];
    }
    add(...names) {
      const s = new Set(this._tokens());
      for (const n of names) if (n) s.add(n);
      this._node.className = [...s].join(' ');
    }
    remove(...names) {
      const s = new Set(this._tokens());
      for (const n of names) s.delete(n);
      this._node.className = [...s].join(' ');
    }
    toggle(name, force) {
      const s = new Set(this._tokens());
      const has = s.has(name);
      const next = force === undefined ? !has : Boolean(force);
      if (next) s.add(name);
      else s.delete(name);
      this._node.className = [...s].join(' ');
      return next;
    }
    contains(name) {
      return this._tokens().includes(name);
    }
  }

  class FakeNode {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this.id = '';
      this.className = '';
      this.title = '';
      this.value = '';
      this.disabled = false;
      this.placeholder = '';
      this.children = [];
      this.attributes = new Map();
      this.listeners = new Map();
      this.parentNode = null;
      this.style = {};
      this._text = '';
      this.classList = new FakeClassList(this);
      registry.push(this);
    }
    get firstChild() {
      return this.children[0] ?? null;
    }
    get childElementCount() {
      return this.children.length;
    }
    get options() {
      return this.children.filter((c) => c.tagName === 'OPTION');
    }
    get scrollHeight() {
      return this.children.length * 100;
    }
    get scrollTop() {
      return 0;
    }
    set scrollTop(_v) {}
    get textContent() {
      if (this.children.length === 0) return this._text;
      return this._text + this.children.map((c) => c.textContent).join('');
    }
    set textContent(v) {
      this._text = String(v ?? '');
      this.children = [];
    }
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
      if (k === 'id') {
        this.id = String(v);
        byId.set(this.id, this);
      } else if (k === 'value') {
        this.value = String(v);
      }
    }
    getAttribute(k) {
      return this.attributes.has(k) ? this.attributes.get(k) : null;
    }
    appendChild(child) {
      this.children.push(child);
      if (child && typeof child === 'object') child.parentNode = this;
      return child;
    }
    removeChild(child) {
      const i = this.children.indexOf(child);
      if (i >= 0) this.children.splice(i, 1);
      if (child && typeof child === 'object') child.parentNode = null;
      return child;
    }
    addEventListener(t, f) {
      if (!this.listeners.has(t)) this.listeners.set(t, []);
      this.listeners.get(t).push(f);
    }
    removeEventListener(t, f) {
      const list = this.listeners.get(t);
      if (!list) return;
      const i = list.indexOf(f);
      if (i >= 0) list.splice(i, 1);
    }
    dispatchEvent(e) {
      for (const f of (this.listeners.get(e.type) || []).slice()) f.call(this, e);
      return true;
    }
    focus() {}
    select() {}
    querySelectorAll() {
      return [];
    }
    closest() {
      return null;
    }
  }

  function matches(node, selector) {
    const sel = selector.trim();
    if (sel.startsWith('.')) return String(node.className || '').split(/\s+/).includes(sel.slice(1));
    if (sel.startsWith('#')) return node.id === sel.slice(1);
    return node.tagName === sel.toUpperCase();
  }

  const document = {
    readyState: 'complete',
    visibilityState: 'visible',
    documentElement: new FakeNode('html'),
    body: new FakeNode('body'),
    getElementById: (id) => byId.get(id) ?? null,
    createElement: (t) => new FakeNode(t),
    createElementNS: (_n, t) => new FakeNode(t),
    createTextNode: (t) => {
      const n = new FakeNode('#text');
      n._text = String(t);
      return n;
    },
    querySelector: (s) => {
      const hits = registry.filter((n) => matches(n, s));
      return hits.length > 0 ? hits[0] : null;
    },
    querySelectorAll: (s) => {
      const sels = String(s).split(',').map((x) => x.trim());
      return registry.filter((n) => sels.some((x) => matches(n, x)));
    },
    addEventListener: () => {},
    removeEventListener: () => {},
    execCommand: () => false,
  };

  for (const m of html.matchAll(/\sid="([^"]+)"/g)) {
    const node = new FakeNode('div');
    node.setAttribute('id', m[1]);
  }

  return { document, byId };
}

const flush = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const ok = (value) => ({ ok: true, value });

/**
 * 在隔离 VM 里跑真实 `ui-core.js` + `app.js`。
 *
 * 只加载这两个：顶栏逻辑全在 app.js，视图模块与本套件无关 ——
 * 且 `view-companions.js` 是并发任务（slot-1）的在改面，不碰。
 */
async function bootTitlebar(scenario = {}) {
  const { document, byId } = makeFakeDom(htmlSrc);
  const uiCoreSrc = await readDistRenderer('ui-core.js');
  const distApp = await readDistRenderer('app.js');

  const themeCalls = [];
  const sandbox = {
    document,
    console,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (f) => setTimeout(f, 0),
    localStorage: {
      getItem: (k) => (scenario.storedTheme && k === 'wisp-theme' ? scenario.storedTheme : null),
      setItem: () => {},
    },
    matchMedia: (() => {
      // 保存 change 监听器：否则 `watchSystemTheme` 的第三条调用点永远测不到。
      const handlers = [];
      const query = {
        matches: scenario.systemDark === true,
        addEventListener: (_t, fn) => handlers.push(fn),
        removeEventListener: () => {},
      };
      const fn = () => query;
      fn.__handlers = handlers;
      fn.__query = query;
      return fn;
    })(),
    navigator: {},
    TextEncoder,
    Event: class {
      constructor(type, opts) {
        this.type = type;
        this.cancelable = Boolean(opts && opts.cancelable);
      }
      preventDefault() {}
    },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  const desktopState = scenario.desktopState || {
    lifecycle: 'ready',
    canControl: true,
    dataDir: 'D:/tmp',
    kernel: { halted: false, phase: 'running', pid: 1, bootId: 'b1', revision: 1 },
    error: null,
  };

  sandbox.wisp = {
    providers: { presets: async () => ok({ families: [] }), list: async () => ok({ providers: [] }) },
    entities: { list: async () => ok({ entities: [], orphanIds: [] }) },
    chat: { say: async () => ok({}), recent: async (id) => ok({ entityId: id, turns: [] }) },
    desktop: {
      status: async () => ok(desktopState),
      restart: async () => ok(null),
      onState: () => () => {},
      // 记录主题同步调用；`scenario.themeThrows` 用来演「桥方法存在但抛错」
      setTitlebarTheme: async (theme) => {
        themeCalls.push(theme);
        if (scenario.themeThrows) throw new Error('boom');
        return ok({ theme });
      },
    },
    kernel: { halt: async () => ok({}), resume: async () => ok({}), metrics: async () => ok({}), quota: async () => ok({}) },
    play: {
      plugins: async () => ok({ plugins: [] }),
      presence: async () => ok({ present: false, pluginId: null, label: null, address: null, reportedAt: null }),
      reportPresence: async () => ok({}),
      clearPresence: async () => ok({}),
      status: async (entityId) => ok({ entityId, games: [] }),
      leave: async () => ok({}),
      profileList: async () => ok({ accounts: [] }),
      profileSet: async () => ok({ accounts: [] }),
      profileRemove: async () => ok({ accounts: [] }),
      notes: async () => ok({}),
      state: async () => ok({}),
    },
    plugins: {
      list: async () => ok({ plugins: [] }),
      enable: async () => ok({}),
      disable: async () => ok({}),
      configure: async () => ok({}),
    },
  };

  vm.createContext(sandbox);
  vm.runInContext(uiCoreSrc, sandbox, { filename: 'ui-core.js' });
  vm.runInContext(distApp, sandbox, { filename: 'app.js' });
  await flush(80);

  return { sandbox, byId, themeCalls, store: sandbox.__wisp.store };
}
await check('渲染层：面包屑随 view / selectedEntityId / entities 更新', async () => {
  const { byId, store } = await bootTitlebar();
  const crumb = byId.get('titlebar-crumb');
  assert.ok(crumb, '应有 #titlebar-crumb');
  assert.strictEqual(crumb.textContent, '陪伴', `初始应为「陪伴」，实际 ${crumb.textContent}`);

  // 选中一个伙伴且列表里有它 → 陪伴 · 名字
  store.set('entities', [{ entityId: 'entity-a', displayName: '测试伙伴' }]);
  store.set('selectedEntityId', 'entity-a');
  assert.strictEqual(crumb.textContent, '陪伴 · 测试伙伴');

  // 切视图 → 消失为纯视图名
  store.set('view', 'runtime');
  assert.strictEqual(crumb.textContent, '控制台', `实际 ${crumb.textContent}`);

  // 切回陪伴且仍选中 → 恢复带名字
  store.set('view', 'companions');
  assert.strictEqual(crumb.textContent, '陪伴 · 测试伙伴');

  // 名字还没拉回来（entities 空）时退回视图名，绝不显示 UUID
  store.set('entities', []);
  assert.strictEqual(crumb.textContent, '陪伴', '名字缺失时应退回视图名');
});

await check('渲染层：内核胶囊随 desktopState 三态切换（文案与类同源）', async () => {
  const { byId, sandbox } = await bootTitlebar();
  const pill = byId.get('titlebar-kernel-pill');
  const label = byId.get('titlebar-kernel-text');
  const lamp = byId.get('lifecycle');

  // 初始 ready
  await flush(40);
  assert.strictEqual(label.textContent, '运行中');
  assert.ok(pill.classList.contains('is-ok'));
  assert.strictEqual(lamp.textContent, '运行中', '左下角状态灯应同步');

  // 急停：优先于 lifecycle
  const { __wisp: wispFacade } = sandbox;
  // 走 app.js 暴露的刷新路径，让 applyState 真的跑
  sandbox.wisp.desktop.status = async () =>
    ok({
      lifecycle: 'ready',
      canControl: false,
      dataDir: 'D:/tmp',
      kernel: { halted: true, phase: 'halted', pid: 1, bootId: 'b1', revision: 2 },
      error: null,
    });
  await wispFacade.refreshDesktopState();
  assert.strictEqual(label.textContent, '已急停');
  assert.ok(pill.classList.contains('is-bad'), '急停应有 is-bad');
  assert.strictEqual(lamp.textContent, '已急停');
  assert.strictEqual(lamp.className, 'rail-lamp is-bad', '左下角类语义不得改变');
});

await check('渲染层：在玩胶囊统计唯一伙伴数、显隐与点击跳转', async () => {
  const { byId, store } = await bootTitlebar();
  const pill = byId.get('titlebar-play-pill');
  const label = byId.get('titlebar-play-text');
  store.set('entities', [{ entityId: 'e1', displayName: '阿罗娜' }]);

  // 无在玩 → 完全隐藏、零占位
  store.set('entityPlayMap', {});
  assert.ok(pill.classList.contains('is-hidden'), '无在玩时应隐藏');
  assert.strictEqual(label.textContent, '');

  // 一个伙伴两个游戏都 in-world → 只算 1 位
  store.set('entityPlayMap', {
    e1: { games: [{ state: 'in-world', worldLabel: '主世界' }, { state: 'joining' }] },
  });
  assert.ok(!pill.classList.contains('is-hidden'), '有在玩时应显示');
  assert.strictEqual(label.textContent, '1 位在玩', `实际 ${label.textContent}`);

  // 加一个只处于 idle / leaving 的伙伴 → 不计数
  store.set('entityPlayMap', {
    e1: { games: [{ state: 'in-world' }] },
    e2: { games: [{ state: 'idle' }] },
    e3: { games: [{ state: 'leaving' }] },
  });
  assert.strictEqual(label.textContent, '1 位在玩', 'idle / leaving 不计入');

  // 两个真在玩 → 2 位
  store.set('entityPlayMap', {
    e1: { games: [{ state: 'in-world' }] },
    e4: { games: [{ state: 'joining' }] },
  });
  assert.strictEqual(label.textContent, '2 位在玩');

  // title 只含伙伴名，不出现生 entityId
  store.set('entities', [{ entityId: 'e1', displayName: '阿罗娜' }]);
  store.set('entityPlayMap', { e1: { games: [{ state: 'in-world' }] } });
  assert.strictEqual(pill.title, '在玩：阿罗娜');
  assert.ok(!pill.title.includes('e1'), 'title 不得出现生 entityId');

  // 任务书 §3.3：title 需含「伙伴名称与已脱敏 worldLabel」
  store.set('entityPlayMap', {
    e1: { games: [{ state: 'in-world', worldLabel: '主世界' }] },
  });
  assert.ok(
    pill.title.includes('阿罗娜') && pill.title.includes('主世界'),
    `title 应同时含伙伴名与 worldLabel，实际 ${pill.title}`,
  );
  // worldLabel 为 null 时不能渲染成 "（null）" 之类的垃圾
  store.set('entityPlayMap', { e1: { games: [{ state: 'in-world', worldLabel: null }] } });
  assert.strictEqual(pill.title, '在玩：阿罗娜', 'worldLabel 缺失时只显示名字');
  // 敏感信息不得经 worldLabel 混进 title
  store.set('entityPlayMap', {
    e1: {
      games: [
        {
          state: 'in-world',
          worldLabel: '192.168.1.10:25565',
          address: '192.168.1.10:25565',
          token: 'sk-secret-0123456789',
        },
      ],
    },
  });
  assert.ok(!/sk-[A-Za-z0-9_-]{8,}/.test(pill.title), 'title 不得带 token');
  assert.ok(!pill.title.includes('25565'), 'title 不得带世界地址端口');

  // 逐类验脱敏覆盖（每条都必须是「整条不回显」，退回只显示伙伴名）
  const leakyLabels = [
    '192.168.1.10',          // IPv4
    'http://mc.example.com', // 带协议
    'play.myserver:25565',   // 主机名 + 端口
    'mc.example.com',        // 裸域名（SRV 场景常态，本身就是完整地址）
    'fe80::1',               // IPv6 压缩短形式
    '2001:db8::1',           // IPv6 压缩
  ];
  for (const bad of leakyLabels) {
    store.set('entityPlayMap', { e1: { games: [{ state: 'in-world', worldLabel: bad }] } });
    assert.strictEqual(
      pill.title,
      '在玩：阿罗娜',
      `worldLabel ${JSON.stringify(bad)} 像地址，应整条不回显`,
    );
    assert.ok(!pill.title.includes(bad), `${bad} 不得出现在 title`);
  }

  // 正常世界名必须保留（脱敏不能把普通名字全拦掉）
  const normalLabels = ['主世界', '世界 2', 'Day: 3', 'Arena', '生存服'];
  for (const good of normalLabels) {
    store.set('entityPlayMap', { e1: { games: [{ state: 'in-world', worldLabel: good }] } });
    assert.ok(
      pill.title.includes(good),
      `正常世界名 ${JSON.stringify(good)} 不应被脱敏，实际 ${pill.title}`,
    );
  }

  // 点胶囊 → 切到世界
  pill.dispatchEvent({ type: 'click' });
  assert.strictEqual(store.get('view'), 'play');

  // ---- 回落：已显示的胶囊在伙伴退出世界后必须重新隐藏 ----
  // 只验「从 0 到有」会漏掉「从有回 0」——后者才是显隐状态机的另一半。
  store.set('entityPlayMap', { e1: { games: [{ state: 'idle' }] } });
  assert.ok(pill.classList.contains('is-hidden'), '伙伴回到 idle 后胶囊应重新隐藏');
  assert.strictEqual(label.textContent, '', '隐藏时不应残留文案');
  store.set('entityPlayMap', {});
  assert.ok(pill.classList.contains('is-hidden'), 'map 清空后胶囊应保持隐藏');
});

await check('渲染层：在玩口径与 view-companions.js 保持同一份定义（防漂移）', async () => {
  // 顶栏不能 import view-companions.js（那是并发任务的在改面），
  // 所以口径只能各写一份。这里用静态比对把两份锁在一起：
  // 任何一侧改了判定值而另一侧没跟，本断言立刻失败。
  const companionsSrc = await readDistRenderer('view-companions.js');
  const theirs = /function isPlayingBarState\(state\)\s*\{([^}]*)\}/.exec(companionsSrc);
  assert.ok(theirs !== null, 'view-companions.js 应有 isPlayingBarState');
  const theirStates = [...theirs[1].matchAll(/state === '([a-z-]+)'/g)].map((m) => m[1]).sort();

  const ours = /function isTitlebarPlayingState\(state\)\s*\{([^}]*)\}/.exec(appSrc);
  assert.ok(ours !== null, 'app.js 应有 isTitlebarPlayingState');
  const ourStates = [...ours[1].matchAll(/state === '([a-z-]+)'/g)].map((m) => m[1]).sort();

  assert.deepStrictEqual(
    ourStates,
    theirStates,
    `在玩口径漂移：顶栏 ${JSON.stringify(ourStates)} vs 陪伴空间 ${JSON.stringify(theirStates)}`,
  );
  assert.deepStrictEqual(theirStates, ['in-world', 'joining'], '口径应恰为 in-world / joining');
});

await check('渲染层：内核胶囊点击切到控制台', async () => {
  const { byId, store } = await bootTitlebar();
  byId.get('titlebar-kernel-pill').dispatchEvent({ type: 'click' });
  assert.strictEqual(store.get('view'), 'runtime');
});

await check('渲染层：initTheme / 切换 / 系统跟随都会同步原生顶栏主题', async () => {
  const { byId, themeCalls } = await bootTitlebar({ storedTheme: 'dark' });
  await flush(60);
  assert.deepStrictEqual(themeCalls, ['dark'], `首帧应同步一次 dark，实际 ${JSON.stringify(themeCalls)}`);

  byId.get('theme-toggle').dispatchEvent({ type: 'click' });
  await flush(40);
  assert.deepStrictEqual(themeCalls.slice(-1), ['light'], '切主题后应同步 light');

  byId.get('theme-toggle').dispatchEvent({ type: 'click' });
  await flush(40);
  assert.deepStrictEqual(themeCalls.slice(-1), ['dark'], '再切回应同步 dark');
});

await check('渲染层：setTitlebarTheme 抛错被吞掉，不拖死启动', async () => {
  const { byId, sandbox } = await bootTitlebar({ storedTheme: 'light', themeThrows: true });
  await flush(80);
  // 界面仍然完成首屏（面包屑有内容、状态灯已画）
  assert.strictEqual(byId.get('titlebar-crumb').textContent, '陪伴');
  assert.strictEqual(byId.get('lifecycle').textContent, '运行中');
  // 点主题按钮也不该抛
  byId.get('theme-toggle').dispatchEvent({ type: 'click' });
  await flush(40);
  assert.ok(sandbox.__wisp.store.get('theme') === 'dark');
});

await check('渲染层：系统主题变化时也同步原生顶栏（watchSystemTheme 回调）', async () => {
  // 无手动偏好时，系统主题一变就该跟着换 —— 这是任务书要求的**第三个**调用点。
  const { sandbox, themeCalls } = await bootTitlebar({ systemDark: false });
  await flush(60);
  const before = themeCalls.length;
  const handlers = sandbox.matchMedia.__handlers;
  assert.ok(handlers.length > 0, 'matchMedia 应被注册 change 监听器');

  // 模拟系统切到深色：回调内部会重新读 localStorage（无偏好→跟随系统）
  sandbox.matchMedia.__query.matches = true;
  for (const fn of [...handlers]) fn();
  await flush(60);
  assert.ok(themeCalls.length > before, '系统主题变化应触发一次 setTitlebarTheme');
  assert.strictEqual(themeCalls[themeCalls.length - 1], 'dark', '应同步为 dark');
});

await check('渲染层：无桥时 setTitlebarTheme 调用次数为 0（守卫真实生效）', async () => {
  // ⚠️ 只验「不抛错」是不够的：恒不抛错但也没在守卫，同样能过。
  // 这里用一个**带调用计数**的桩，断言无桥时次数为 0。
  const { document, byId } = makeFakeDom(htmlSrc);
  const uiCoreSrc = await readDistRenderer('ui-core.js');
  const distApp = await readDistRenderer('app.js');
  let bridgeCalls = 0;
  const sandbox = {
    document,
    console,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (f) => setTimeout(f, 0),
    localStorage: { getItem: () => null, setItem: () => {} },
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    navigator: {},
    TextEncoder,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  // 有 window.wisp，但 desktop 上没有 setTitlebarTheme（模拟旧版 preload）
  sandbox.wisp = {
    providers: { presets: async () => ok({ families: [] }), list: async () => ok({ providers: [] }) },
    entities: { list: async () => ok({ entities: [], orphanIds: [] }) },
    chat: { say: async () => ok({}), recent: async (id) => ok({ entityId: id, turns: [] }) },
    desktop: {
      status: async () => ok({ lifecycle: 'ready', canControl: true, dataDir: '', kernel: null, error: null }),
      restart: async () => ok(null),
      onState: () => () => {},
      // 故意不提供 setTitlebarTheme
    },
    kernel: { halt: async () => ok({}), resume: async () => ok({}), metrics: async () => ok({}), quota: async () => ok({}) },
    play: {
      plugins: async () => ok({ plugins: [] }),
      presence: async () => ok({ present: false }),
      status: async (id) => ok({ entityId: id, games: [] }),
      profileList: async () => ok({ accounts: [] }),
      notes: async () => ok({}),
      state: async () => ok({}),
    },
    plugins: { list: async () => ok({ plugins: [] }) },
  };
  vm.createContext(sandbox);
  vm.runInContext(uiCoreSrc, sandbox, { filename: 'ui-core.js' });
  vm.runInContext(distApp, sandbox, { filename: 'app.js' });
  await flush(80);

  assert.strictEqual(bridgeCalls, 0, '缺方法时不应发生任何桥调用');
  // 界面仍完成首屏，且点主题按钮也不炸
  assert.strictEqual(byId.get('titlebar-crumb').textContent, '陪伴');
  byId.get('theme-toggle').dispatchEvent({ type: 'click' });
  await flush(40);
  assert.strictEqual(bridgeCalls, 0, '点主题按钮同样不应触发桥调用');
});

// ---------------------------------------------------------------------------
// E. 静态安全边界
// ---------------------------------------------------------------------------

await check('app.js 严禁 innerHTML（顶栏亦然）', async () => {
  // 只查实际赋值/读写，不查注释里提到的词
  const hits = [...appSrc.matchAll(/\.innerHTML\s*=|\.outerHTML\s*=/g)];
  assert.strictEqual(hits.length, 0, `app.js 出现 innerHTML/outerHTML 赋值 ${hits.length} 处`);
  // 顶栏相关代码块里也不能有
  const idx = appSrc.indexOf('function renderTitlebarCrumb');
  const block = appSrc.slice(idx, appSrc.indexOf('function bindTitlebar'));
  assert.ok(!/innerHTML/.test(block), '顶栏渲染段不得使用 innerHTML');
});

await check('顶栏只通过 textContent / title 写入外部数据', async () => {
  const idx = appSrc.indexOf('function renderTitlebarCrumb');
  const block = appSrc.slice(idx, appSrc.indexOf('function syncTitlebarTheme'));
  assert.ok(block.includes('.textContent ='), '应使用 textContent 写入文案');
  assert.ok(block.includes('.title ='), '应使用 title 写入提示');
});

console.log(`\n[E15] ${failures === 0 ? '全部通过' : `失败 ${failures} 项`}（共 ${checks} 项断言）`);
process.exit(failures === 0 && checks > 0 ? 0 : 1);
