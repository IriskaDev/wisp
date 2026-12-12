/**
 * V7 / V8 · 工程门禁（design.md §5.2）。
 *
 * V7：构建**产物**存在且不早于对应 `src` 源文件（不重复执行 `npm run build`——
 *     构建由 `npm test` / `npm run build` 统一跑，本套件再跑一遍纯属重复）。
 * V8：`tsc --noEmit` 实际 exit 0（**单次**实跑），且严格配置**不降低**。
 *
 * ## 为什么不再自己跑 build / 负类型工程 / 变异探针
 *
 * 这三件事原本都堆在本套件里，实测 14.4s，其中绝大多数是重复劳动：
 *
 *   - `npm run build`：`npm test` 已经跑过一次，这里再跑一遍是纯重复；
 *     本套件真正要守的是「dist 不是旧的」——比 mtime 即可，不必重新编译。
 *   - `tsc -p tests/type-negative`：`tests/v4-handle-isolation.mjs`（V4）已经跑，
 *     且它把负类型工程当成自己的核心证据，重复跑没有新增信息。
 *   - 往 `src/` 写 `__typecheck_probe.ts` 再跑两次全量 `tsc`：这是拿**真实源码树**
 *     做变异测试。一旦进程被中断（Ctrl+C / 超时 / 崩溃），探针就残留在 `src/` 里，
 *     下一次构建直接失败——风险远大于收益。它想证明的是「tsc 真的在检查 src」，
 *     这一点用**纯静态校验**同样能守住：`include` 必须覆盖 `src`、`exclude` 不得
 *     剔除 `src`、没有 `files` / `references` 缩小检查面、严格项逐条为开启值。
 *
 * 最终只保留一次 `tsc --noEmit`（约 3–5s）。这是本套件无法避免的固定成本：
 * 「类型检查真的通过」这件事只能实跑才算数。
 */

import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';

import { check, eq, summary, exitCodeForFailures, repoRoot } from './lib/harness.mjs';

// ===========================================================================
// V7 · 构建产物（不重新编译）
// ===========================================================================
console.log('=== V7 · 构建产物存在且不早于 src ===');

/**
 * `dist` 产物 ↔ `src` 源文件配对。
 *
 * 选的都是「缺了就说明构建没跑成 / 只跑了一半」的关键入口与热点模块，
 * 不追求覆盖全部输出文件（那样只会让本套件变成 tsc 的镜子）。
 */
const ARTIFACT_PAIRS = [
  ['dist/main.js', 'src/main.ts'],
  ['dist/kernel-entry.js', 'src/kernel-entry.ts'],
  ['dist/memory/worker.js', 'src/memory/worker.ts'],
  ['dist/scheduler/prompt.js', 'src/scheduler/prompt.ts'],
  ['dist/play/broker.js', 'src/play/broker.ts'],
];

for (const [distRel, srcRel] of ARTIFACT_PAIRS) {
  const distPath = join(repoRoot, distRel);
  const srcPath = join(repoRoot, srcRel);

  const distInfo = await stat(distPath).catch(() => null);
  check(
    `V7 · ${distRel} 存在且非空`,
    distInfo !== null && distInfo.size > 0,
    distInfo === null ? '缺失（先跑 npm run build）' : `${distInfo.size} bytes`,
  );
  if (distInfo === null) continue;

  const srcInfo = await stat(srcPath).catch(() => null);
  if (srcInfo === null) {
    check(`V7 · ${srcRel} 存在`, false, '源文件缺失');
    continue;
  }
  // mtime 早于对应源文件 = dist 是旧的，跑测试等于在测上一版代码
  check(
    `V7 · ${distRel} 不早于 ${srcRel}（dist 不是旧产物）`,
    distInfo.mtimeMs >= srcInfo.mtimeMs,
    `dist=${new Date(distInfo.mtimeMs).toISOString()} src=${new Date(srcInfo.mtimeMs).toISOString()}`,
  );
}

// ===========================================================================
// V8 · typecheck（严格选项未降低）
// ===========================================================================
console.log('\n=== V8 · 严格选项静态校验 ===');
const tsconfigRaw = JSON.parse(await readFile(join(repoRoot, 'tsconfig.json'), 'utf8'));
const opts = tsconfigRaw.compilerOptions ?? {};

eq('V8 · strict = true', opts.strict, true);
eq('V8 · noUncheckedIndexedAccess = true', opts.noUncheckedIndexedAccess, true);
eq('V8 · noImplicitOverride = true', opts.noImplicitOverride, true);
eq('V8 · noFallthroughCasesInSwitch = true', opts.noFallthroughCasesInSwitch, true);
eq('V8 · exactOptionalPropertyTypes = true', opts.exactOptionalPropertyTypes, true);
eq('V8 · noPropertyAccessFromIndexSignature = true', opts.noPropertyAccessFromIndexSignature, true);
eq('V8 · module = NodeNext', opts.module, 'NodeNext');
eq('V8 · moduleResolution = NodeNext', opts.moduleResolution, 'NodeNext');
eq('V8 · verbatimModuleSyntax = true', opts.verbatimModuleSyntax, true);
check(
  'V8 · 没有把 strict 拆成 false',
  opts.strictNullChecks !== false && opts.noImplicitAny !== false,
  `strictNullChecks=${String(opts.strictNullChecks)} noImplicitAny=${String(opts.noImplicitAny)}`,
);

// ---- 检查面没有被缩小（原「变异探针」要守的东西，改用静态证据） ----
//
// 原实现往 src/ 写一个必错文件再跑 tsc，用来证明「tsc 真的在检查 src」。
// 换个角度守同一件事：只要 include 覆盖 src、exclude 不剔除 src、
// 没有 files / references 这类白名单，tsc 就必然检查全量 src。
const includeList = Array.isArray(tsconfigRaw.include) ? tsconfigRaw.include : [];
const excludeList = Array.isArray(tsconfigRaw.exclude) ? tsconfigRaw.exclude : [];
check(
  'V8 · include 覆盖全量 src（tsc 不是在空工程上跑）',
  includeList.includes('src/**/*.ts'),
  `include=${JSON.stringify(includeList)}`,
);
check(
  'V8 · exclude 未剔除 src（含子路径）',
  // 只判 `=== 'src'` 会漏掉 `src/types/**` 这类**子路径剔除** —— 那同样是缩小检查面。
  // 这里按前缀匹配：任何以 `src` 开头（或 `./src` / 尾斜杠变体）的条目都算剔除。
  !excludeList.some((p) => {
    const norm = String(p).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
    return norm === 'src' || norm.startsWith('src/');
  }),
  `exclude=${JSON.stringify(excludeList)}`,
);
check(
  'V8 · 没有用 files / references 缩小检查面',
  tsconfigRaw.files === undefined && tsconfigRaw.references === undefined,
  `files=${JSON.stringify(tsconfigRaw.files)} references=${JSON.stringify(tsconfigRaw.references)}`,
);

// ---- 单次 tsc --noEmit 实跑 ----
//
// 直接调本地 typescript 的 bin，绕开 npm 的启动开销（每次约 300–500ms）。
console.log('\n=== V8 · tsc --noEmit（单次） ===');
const startedAt = Date.now();
const typecheck = spawnSync(
  process.execPath,
  [join(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc'), '--noEmit'],
  { cwd: repoRoot, encoding: 'utf8' },
);
const elapsedMs = Date.now() - startedAt;
const tcOut = `${typecheck.stdout ?? ''}${typecheck.stderr ?? ''}`.trim();
console.log(`$ tsc --noEmit  → exit=${String(typecheck.status)}（${elapsedMs}ms）`);
if (tcOut !== '') console.log(tcOut);

eq('V8 · tsc --noEmit exit 0', typecheck.status, 0);

console.log(
  '\n（负类型工程 tests/type-negative 由 V4 覆盖：tests/v4-handle-isolation.mjs 通过 ' +
    'tests/v4-compile-negative.mjs 实际执行 tsc -p tests/type-negative；' +
    '这里不再重复跑。）',
);

summary('V7/V8');
process.exit(exitCodeForFailures());
