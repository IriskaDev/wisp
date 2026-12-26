/**
 * 构建期资源复制（明确清单，不做无界扫描）。
 *
 * 两类资源：
 *   1. Windows ACL helper —— 必须随 dist 分发，否则 `dist/secrets/permissions-win32.ps1`
 *      不存在，密钥保存会在第一步就 fail-closed。
 *   2. Electron renderer 静态资源 —— `src/desktop/main.ts` 用
 *      `join(HERE, 'renderer', 'index.html')` 加载，HERE 是 `dist/desktop`。
 *      少了这三件（html/js/css）就是**白屏**，而且不会报错，只是窗口一片空白。
 *
 * 清单是显式的：新增资源必须手动登记，避免 `**\/*` 把测试夹具或源码映射带进产物。
 */

import { copyFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

/** 固定清单：源（相对仓库根） → 目标（相对 dist）。 */
export const ASSETS = [
  ['src/secrets/permissions-win32.ps1', 'dist/secrets/permissions-win32.ps1'],
  // ACP stdio-to-HTTP MCP bridge (zero-dependency ESM script spawned on fallback)
  ['src/acp/mcp-stdio-bridge.mjs', 'dist/acp/mcp-stdio-bridge.mjs'],
  // renderer：无打包器，原样复制（app-types.d.ts 只供 IDE/tsc 检查，不进运行时）
  //
  // 七份 JS 必须全部登记，且**加载顺序由 index.html 的 <script defer> 决定**：
  // 少了任何一份都是白屏（不会报错，只是某个视图永远出不来）。
  ['src/desktop/renderer/index.html', 'dist/desktop/renderer/index.html'],
  ['src/desktop/renderer/style.css', 'dist/desktop/renderer/style.css'],
  ['src/desktop/renderer/ui-core.js', 'dist/desktop/renderer/ui-core.js'],
  ['src/desktop/renderer/view-companions.js', 'dist/desktop/renderer/view-companions.js'],
  ['src/desktop/renderer/view-play.js', 'dist/desktop/renderer/view-play.js'],
  ['src/desktop/renderer/view-providers.js', 'dist/desktop/renderer/view-providers.js'],
  ['src/desktop/renderer/view-plugins.js', 'dist/desktop/renderer/view-plugins.js'],
  ['src/desktop/renderer/view-runtime.js', 'dist/desktop/renderer/view-runtime.js'],
  ['src/desktop/renderer/app.js', 'dist/desktop/renderer/app.js'],
  // preload 是 CJS，tsc 不会编译 .cjs，必须单独复制
  ['src/desktop/preload.cjs', 'dist/desktop/preload.cjs'],
];

const results = [];
for (const [from, to] of ASSETS) {
  const source = join(repoRoot, from);
  const target = join(repoRoot, to);
  await mkdir(dirname(target), { recursive: true });
  await copyFile(source, target);
  results.push(`${from} -> ${to}`);
}

console.log(`复制资源 ${results.length} 项：`);
for (const line of results) console.log(`  ${line}`);
