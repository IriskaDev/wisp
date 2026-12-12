/**
 * A3-P1-2 / A3-P1-3 的**负面验证**：证明加固后的恢复机制真的会报警。
 *
 * 三个实验，全部针对 `tests/provider-secret-identity-mutation.mjs`：
 *   1. 恢复失败 → 必须打印 RESTORE_FAILED 且非 0 退出（A3-P1-2）
 *   2. 变异窗口内 SIGINT → 源码必须完好、标记与锁必须清掉（A3-P1-3）
 *   3. 残留标记 → 下次必须拒绝运行（A3-P1-3）
 *
 * 做法：不修改被测脚本本身，而是用**环境钩子**在子进程里注入故障：
 *   - `WISP_TEST_BREAK_RESTORE=1` → mutation 脚本把恢复写盘指向一个不可写路径
 *   - `WISP_TEST_KILL_AFTER_MUTATE=1` → 脚本写完变异体后对自己发 SIGINT
 *
 * 这些钩子只在 `WISP_TEST_*` 存在时生效，生产路径不受影响。
 *
 * ## ⚠️ 中途杀进程会污染源码
 *
 * 本套件在实验期间会把 `src/secrets/store.ts` 的 `sameIdentity`
 * **真的换成** `return true; // MUTANT`（这是有意的：不真改就证明不了判别力）。
 *
 * 如果在这个窗口内被外部强杀（`kill` / `Stop-Process` / 上层 `spawnSync` 超时），
 * 源码就**留在变异态**：
 *   - `git status` 会看到 `M src/secrets/store.ts`
 *   - 后续 P4 / P5 全部失败，且会卡住不退出
 *
 * **恢复办法**：`git checkout -- src/secrets/store.ts` 然后 `npm run build`。
 *
 * 所以：**不要为了"它好像卡住了"就杀掉本套件**。它跑完会自己还原。
 * 判断是否真卡住，看 `src/secrets/store.ts` 是否仍含 `MUTANT` 字样。
 */

import { readFile, writeFile, rm, access } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

import { check, eq, skip, summary, exitCodeForFailures } from './lib/harness.mjs';
import { repoRoot as root } from './lib/harness.mjs';

const mutationScript = join(root, 'tests', 'provider-secret-identity-mutation.mjs');
const storePath = join(root, 'src', 'secrets', 'store.ts');
const markerPath = `${storePath}.mutation-in-progress`;
const lockPath = join(root, 'tests', '.mutation.lock');

async function fileExists(p) {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

async function cleanup() {
  await rm(markerPath, { force: true });
  await rm(lockPath, { force: true });
}

// 结算前状态：确保干净
await cleanup();
const beforeSource = await readFile(storePath, 'utf8');

try {
  // =========================================================================
  // 1 · 恢复失败 → RESTORE_FAILED + 非 0（A3-P1-2）
  // =========================================================================
  console.log('=== 1 · 恢复失败必须被检出（A3-P1-2）===');
  {
    const result = spawnSync(process.execPath, [mutationScript], {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        NODE_ENV: 'development',
        WISP_TEST_BREAK_RESTORE: '1',
      },
      timeout: 15 * 60 * 1000,
    });
    const out = `${result.stdout ?? ''}${result.stderr ?? ''}`;

    check(
      '注入"恢复写盘失败"后脚本非 0 退出',
      result.status !== 0,
      `exit=${String(result.status)}`,
    );
    check(
      '输出里出现 RESTORE_FAILED',
      out.includes('RESTORE_FAILED'),
      out.split('\n').filter((l) => l.includes('RESTORE_FAILED')).join(' | ') || '（未出现）',
    );
    // A4-P1-2：必须是**回读比对**发现的问题，不是 dist 里残留 MUTANT 那道兜底。
    // 破坏钩子写入的内容语义等价、不含 MUTANT 字样，所以只有回读比对能发现它。
    check(
      'RESTORE_FAILED 的来源是"回读内容不一致"（而不是 dist 兜底）',
      out.includes('写回后回读内容与原文件不一致'),
      out.split('\n').filter((l) => l.includes('回读')).join(' | ') || '（未出现）',
    );
    // P0-1：恢复失败时 marker 必须**保留**，绝不能被 exit 处理器删掉
    const q1MarkerKept = await fileExists(markerPath);
    check(
      '恢复失败后 marker 被保留（exit 处理器没有自己删掉最后一道防线）',
      q1MarkerKept,
      q1MarkerKept ? markerPath : '标记被删掉了 —— P0-1 未修好',
    );
    check(
      '输出提示 marker 已保留',
      out.includes('marker 已保留'),
      out.split('\n').filter((l) => l.includes('marker')).join(' | ') || '（未出现）',
    );
    check(
      '输出里没有把失败谎报成 PASS',
      !/PASS\s+反证成立/.test(out),
      out.split('\n').filter((l) => l.includes('反证成立')).join(' | ') || '（无）',
    );

    // 该实验里恢复是"故意失败"的，源码可能真的是变异体 → 手工还原
    const nowSource = await readFile(storePath, 'utf8');
    if (nowSource !== beforeSource) {
      await writeFile(storePath, beforeSource, 'utf8');
      console.log('（实验 1 确实留下了变异体 → 已手工还原，这正说明自验有意义）');
    }
    await cleanup();
    const rebuild = spawnSync(
      process.execPath,
      [join(root, 'node_modules', 'typescript', 'bin', 'tsc')],
      { cwd: root, encoding: 'utf8' },
    );
    check('实验 1 后重新编译成功（dist 已回到干净状态）', rebuild.status === 0, String(rebuild.status));
  }

  // =========================================================================
  // 2 · 变异窗口内 SIGINT → 源码完好（A3-P1-3）
  // =========================================================================
  console.log('\n=== 2 · 变异窗口内 SIGINT 必须恢复源码（A3-P1-3）===');
  {
    const originalSha = await readFile(storePath, 'utf8');
    const result = spawnSync(process.execPath, [mutationScript], {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        NODE_ENV: 'development',
        WISP_TEST_KILL_AFTER_MUTATE: '1',
      },
      timeout: 15 * 60 * 1000,
    });
    const out = `${result.stdout ?? ''}${result.stderr ?? ''}`;

    // A4-P1-1：原来只判 `status !== 0`，但"没有注册处理器 → 抛错 → finally 恢复 → exit(1)"
    // 也满足 `!== 0`，于是删掉信号注册后实验 2 依然 6/6 全绿。
    // 必须精确到 handler 的退出码 130（=128+SIGINT）。
    eq('SIGINT handler 以 130 退出（证明真的走了信号路径）', result.status, 130);
    // 文案必须**只认**同步恢复那句话；早先写成 `includes('已同步恢复') || includes('SIGINT')`，
    // 被错误消息里的 "SIGINT 没有注册处理器" 命中，等于没测。
    check(
      '输出里说明是同步恢复（只认"已同步恢复"）',
      out.includes('已同步恢复'),
      out.split('\n').filter((l) => l.includes('恢复')).join(' | ') || '（未出现）',
    );

    const afterSource = await readFile(storePath, 'utf8');
    check(
      '源码逐字节完好（没有留下变异体）',
      afterSource === originalSha,
      afterSource.includes('MUTANT') ? '源码里仍有 MUTANT！' : '（内容不同但无 MUTANT）',
    );
    check('源码里不含 MUTANT 标记', !afterSource.includes('MUTANT'), '');
    check('进行中标记已清除', !(await fileExists(markerPath)), markerPath);
    check('锁文件已清除', !(await fileExists(lockPath)), lockPath);
  }

  // =========================================================================
  // 3 · 残留标记 → 拒绝运行（A3-P1-3）
  // =========================================================================
  console.log('\n=== 3 · 上次没恢复干净时必须拒绝运行（A3-P1-3）===');
  {
    await writeFile(markerPath, '999999\n2026-01-01T00:00:00.000Z\n', 'utf8');
    const result = spawnSync(process.execPath, [mutationScript], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, NODE_ENV: 'development' },
      timeout: 5 * 60 * 1000,
    });
    const out = `${result.stdout ?? ''}${result.stderr ?? ''}`;

    check('发现残留标记 → 非 0 退出', result.status !== 0, `exit=${String(result.status)}`);
    check(
      '输出指明"上一次没有恢复干净"',
      out.includes('没有恢复干净') || out.includes('mutation-in-progress'),
      out.split('\n').slice(0, 4).join(' | '),
    );
    check('残留标记存在时完全不执行变异（没有 baseline 输出）', !out.includes('baseline'), '');
    await cleanup();
  }

  // =========================================================================
  // 4 · 并发锁（A3-P1-4）
  // =========================================================================
  console.log('\n=== 4 · 并发必须被拒绝（A3-P1-4）===');
  {
    // 用一个**存活**的 pid 占锁
    await writeFile(lockPath, `${process.pid}\n2026-01-01T00:00:00.000Z\n`, 'utf8');
    const result = spawnSync(process.execPath, [mutationScript], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, NODE_ENV: 'development' },
      timeout: 5 * 60 * 1000,
    });
    const out = `${result.stdout ?? ''}${result.stderr ?? ''}`;
    check('已有存活持有者 → 拒绝运行', result.status !== 0, `exit=${String(result.status)}`);
    check(
      '输出说明是并发/锁问题',
      out.includes('已有反证在跑') || out.includes('并发'),
      out.split('\n').slice(0, 3).join(' | '),
    );
    await cleanup();
  }

  // =========================================================================
  // 5 · 编译失败的变异体必须走对分支（A4-P1-4）
  //
  // 其余实验用的变异体是合法 TS（`void a; return true`），tsc 恒成功，
  // 于是 `build.status !== 0` 那条分支**一次都没被执行过** ——
  // 把它回退成 `process.exit(1)`（而不是 throw）也没人会发现。
  // 这里注入必然编译失败的变异体，真正走到那条分支。
  // =========================================================================
  console.log('\n=== 5 · 编译失败的变异体必须被正确处理（A4-P1-4）===');
  {
    const originalContent = await readFile(storePath, 'utf8');
    const result = spawnSync(process.execPath, [mutationScript], {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        NODE_ENV: 'development',
        WISP_TEST_UNCOMPILABLE_MUTANT: '1',
      },
      timeout: 15 * 60 * 1000,
    });
    const out = `${result.stdout ?? ''}${result.stderr ?? ''}`;

    check('变异体编译失败 → 脚本非 0 退出', result.status !== 0, `exit=${String(result.status)}`);
    check(
      '输出里说明是"变异体编译失败"',
      out.includes('变异体编译失败'),
      out.split('\n').filter((l) => l.includes('编译')).join(' | ') || '（未出现）',
    );
    // 核心：这条分支若是 process.exit 而不是 throw，finally 不会执行 → 源码留在变异态
    const afterContent = await readFile(storePath, 'utf8');
    check(
      '编译失败后源码已恢复（证明走了 throw 而不是 process.exit）',
      afterContent === originalContent,
      afterContent.includes('__uncompilable')
        ? '源码里仍有 __uncompilable —— finally 未执行，A3-P1-1 回归了'
        : '（内容不同但无 __uncompilable）',
    );
    check(
      '编译失败后 marker 已清除（恢复被确证）',
      !(await fileExists(markerPath)),
      markerPath,
    );
    check('编译失败后锁已清除', !(await fileExists(lockPath)), lockPath);
    check(
      '编译失败后没有谎报反证成立',
      !/PASS\s+反证成立/.test(out),
      out.split('\n').filter((l) => l.includes('反证成立')).join(' | ') || '（无）',
    );
    await cleanup();
  }

  // =========================================================================
  // 6 · 陈旧锁回收必须原子（A4-P1-3）
  // =========================================================================
  console.log('\n=== 6 · 陈旧锁回收（A4-P1-3）===');
  {
    // 预置一把"持有者已死"的锁：用一个几乎不可能存活的 pid
    await writeFile(lockPath, `999999\n2026-01-01T00:00:00.000Z\n`, 'utf8');
    const result = spawnSync(process.execPath, [mutationScript], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, NODE_ENV: 'development' },
      timeout: 15 * 60 * 1000,
    });
    const out = `${result.stdout ?? ''}${result.stderr ?? ''}`;
    check(
      '陈旧锁可被接管并正常完成反证（而不是拒绝或崩溃）',
      result.status === 0,
      `exit=${String(result.status)}；${out.split('\n').slice(-3).join(' | ')}`,
    );
    check(
      '接管后没有留下 reclaim 残留文件',
      !(await fileExists(`${lockPath}.reclaim.${process.pid}`)),
      '',
    );
    check('接管后锁已清除', !(await fileExists(lockPath)), lockPath);
    await cleanup();
  }
} finally {
  await cleanup();
  // 无论如何都确保源码干净
  const finalSource = await readFile(storePath, 'utf8');
  if (finalSource !== beforeSource) {
    await writeFile(storePath, beforeSource, 'utf8');
    console.log('（收尾：源码已还原为实验前状态）');
    spawnSync(process.execPath, [join(root, 'node_modules', 'typescript', 'bin', 'tsc')], {
      cwd: root,
      encoding: 'utf8',
    });
  }
}

void skip;
summary('A3-反证机制自检');
process.exit(exitCodeForFailures());
