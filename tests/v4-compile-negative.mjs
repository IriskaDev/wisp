/**
 * 实际执行 V4 的编译负例工程（`tsc -p tests/type-negative`）。
 *
 * 它检验的性质是：**每一条 `@ts-expect-error` 都真的对应一个类型错误**。
 * 如果 MemoryHandle 接口被放宽（比如 append 接受 ownerId、readRecent 接受 entityId），
 * 抑制指令就变成"未使用的 @ts-expect-error"，tsc 直接失败 —— 接口不可能悄悄放宽。
 */

import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { check } from './lib/harness.mjs';

export function runTypeNegative() {
  const here = dirname(fileURLToPath(import.meta.url));
  const repoRoot = join(here, '..');
  const projectPath = join(here, 'type-negative', 'tsconfig.json');
  const tscBin = join(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc');

  const result = spawnSync(process.execPath, [tscBin, '-p', projectPath], {
    encoding: 'utf8',
    cwd: repoRoot,
  });

  const stdout = result.stdout ?? '';
  const stderr = result.stderr ?? '';
  const combined = `${stdout}${stderr}`.trim();

  const passed = check(
    'V4 编译负例 · tsc -p tests/type-negative exit 0（19 条 @ts-expect-error 全部真的报错）',
    result.status === 0,
    `status=${result.status} ${combined}`.slice(0, 1200),
  );

  if (combined !== '') {
    console.log(`  tsc 输出：\n${combined}`);
  }

  return { passed, status: result.status, output: combined };
}
