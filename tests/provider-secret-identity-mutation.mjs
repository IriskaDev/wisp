/**
 * A2-P1-2 反证脚本：证明 P0-1 的测试**有判别力**。
 *
 * 做法：临时把 `src/secrets/store.ts` 的 `sameIdentity` 改成"永远返回 true"
 * （等价于把身份比对整段删掉），重跑 `tests/provider-secret-identity.mjs`，
 * **必须变红**；随后恢复并**自验**恢复结果。
 *
 * ---------------------------------------------------------------------------
 * 安全纪律（第 3 轮复审 A3-P1-1…4 全部落实）
 * ---------------------------------------------------------------------------
 * 这个脚本会动生产源码，因此它自己必须是"不可能静默留下变异体"的：
 *
 *  1. **try 内禁止 process.exit**：`process.exit()` 不展开栈，`finally` 不执行，
 *     变异体会永久留在源码里。所有失败路径一律 `throw`，由 finally 收拾。
 *  2. **恢复必须自验**：写回后 `readFile` 回读、逐字节比对、再比 hash；
 *     恢复后的 build 退出码必须为 0。任一不满足 → `RESTORE_FAILED` + 非 0 退出。
 *  3. **中断兜底**：`SIGINT` / `SIGTERM` / `uncaughtException` / `exit` 全部注册
 *     **同步**恢复（`writeFileSync`，exit 处理器里只能用同步 API）。
 *     并在写入变异体前落一个 `store.ts.mutation-in-progress` 标记，
 *     下次启动若发现该标记 → **拒绝运行并报错**（说明上轮没恢复干净）。
 *  4. **互斥锁**：`O_EXCL` 锁文件带 pid+时间戳；已有锁且 pid 存活 → 拒绝运行。
 *     避免两个 `npm test` 并发互相读到对方的变异体。
 *  5. **先跑 baseline**：变异前先跑一次未变异版本，必须 `exit 0` 且 0 条 FAIL。
 *     否则"变异后变红"毫无意义（可能本来就在红）。
 */

import { readFile, writeFile, rm } from 'node:fs/promises';
import {
  writeFileSync,
  readFileSync,
  existsSync,
  unlinkSync,
  openSync,
  closeSync,
  renameSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

import { repoRoot } from './lib/harness.mjs';

const storePath = join(repoRoot, 'src', 'secrets', 'store.ts');
const markerPath = `${storePath}.mutation-in-progress`;
const lockPath = join(repoRoot, 'tests', '.mutation.lock');
const tscBin = join(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc');

/** 逐字节归一化：仓库在不同 core.autocrlf 下可能是 CRLF（A3-P2-4）。 */
function normalize(text) {
  return text.replace(/\r\n/g, '\n');
}

function sha256(text) {
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

// ---------------------------------------------------------------------------
// 0 · 互斥锁（A3-P1-4）
// ---------------------------------------------------------------------------
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM = 存在但没权限 → 视为存活
    return err.code === 'EPERM';
  }
}

let lockFd = null;
try {
  lockFd = openSync(lockPath, 'wx'); // O_EXCL：原子创建
  writeFileSync(lockFd, `${process.pid}\n${new Date().toISOString()}\n`);
} catch (err) {
  if (err.code !== 'EEXIST') throw err;
  const held = readFileSync(lockPath, 'utf8').split('\n');
  const holderPid = Number.parseInt(held[0] ?? '', 10);
  if (pidAlive(holderPid)) {
    console.error(`反证拒绝运行：已有反证在跑（pid=${holderPid}，锁 ${lockPath}）。`);
    console.error('并发跑会互相读到对方的变异体。等它结束后重试；确认是残留锁再手工删掉。');
    process.exitCode = 1;
    process.exit(1);
  }
  // 持有者已死 → 残留锁。用 **rename 接管**，不能用 unlink+create 二连。
  //
  // unlink→create 是非原子的：P1、P2 同时判定持有者已死 → P1 unlink 后 create 成功，
  // P2 的 unlink 会把 P1 刚建的锁删掉 → P2 也 create 成功 →
  // 两个进程同时在变异窗口内改 src/ 和 dist/（第 4 轮复审 A4-P1-3）。
  //
  // rename 是原子的：只有一个进程能把这把锁"抢走"，抢输的一方 rename 会因
  // 源文件已消失而抛 ENOENT，直接退出。
  const reclaimPath = `${lockPath}.reclaim.${process.pid}`;
  try {
    renameSync(lockPath, reclaimPath);
  } catch (err) {
    // 抢输了（别人已经 rename 走），或者锁已经不在了 → 两种都别再往下走
    console.error(`反证拒绝运行：无法接管残留锁（${String(err?.code ?? err)}）。可能另一个实例抢先接管了。`);
    process.exitCode = 1;
    process.exit(1);
  }
  try {
    lockFd = openSync(lockPath, 'wx');
    writeFileSync(lockFd, `${process.pid}\n${new Date().toISOString()}\nreclaimed-stale=true\n`);
  } catch (err) {
    // 极端情况：rename 成功后又有别人建了新锁
    console.error(`反证拒绝运行：接管残留锁后仍无法新建（${String(err?.code ?? err)}）。`);
    process.exitCode = 1;
    process.exit(1);
  } finally {
    try {
      unlinkSync(reclaimPath);
    } catch {
      /* 清理失败不影响正确性 */
    }
  }
}
if (lockFd !== null) closeSync(lockFd);

// ---------------------------------------------------------------------------
// 1 · 上次是否留下变异体？（A3-P1-3）
// ---------------------------------------------------------------------------
if (existsSync(markerPath)) {
  console.error('反证拒绝运行：发现 store.ts.mutation-in-progress 标记。');
  console.error('这说明**上一次反证没有恢复干净**（被强杀 / 崩溃 / 断电）。');
  console.error(`请先用 git diff 检查 ${storePath}，确认无 MUTANT 残留后删除标记：`);
  console.error(`  del "${markerPath}"`);
  unlinkSync(lockPath);
  process.exit(1);
}

// ---------------------------------------------------------------------------
// 2 · 读原文并定位变异点
// ---------------------------------------------------------------------------
const originalRaw = await readFile(storePath, 'utf8');
const original = normalize(originalRaw);
const originalSha = sha256(original);

const needle = `function sameIdentity(a: ObjectIdentity | null, b: ObjectIdentity | null): boolean {
  // 任一侧拿不到身份 → 无法证明同一对象 → fail-closed
  if (a === null || b === null) return false;
  return a.volumeSerial === b.volumeSerial && a.fileIndex === b.fileIndex && a.nlinks === b.nlinks;
}`;

if (!original.includes(needle)) {
  console.error('反证失败：在 store.ts 里找不到 sameIdentity 的原始实现，无法构造反证。');
  console.error('（实现已被改写 → 请更新本脚本的 needle；或用 WISP_SKIP_MUTATION=1 显式跳过）');
  unlinkSync(lockPath);
  process.exit(1);
}

const mutated = `function sameIdentity(a: ObjectIdentity | null, b: ObjectIdentity | null): boolean {
  void a;
  void b;
  return true; // MUTANT: 身份比对被禁用
}`;

/**
 * 按原文的换行风格构造 needle / mutant。
 *
 * **不能**直接用 `originalRaw.replace(normalize(needle), ...)`：
 * `normalize()` 只把 `\r\n` 塌成 `\n`，而 `originalRaw` 在 CRLF 检出下仍是 CRLF，
 * 于是归一化后的 needle 永远匹配不上，`replace` **静默返回原串** ——
 * 变异根本没写进去，build 通过，测试跑的是原始实现、当然全绿。
 *
 * 这条曾真实发生过：脚本报「反证不成立：禁用身份比对后测试仍然通过」，
 * 看起来像"测试没有判别力"，实际是"变异从未生效"。
 * 两者结论完全相反，所以下面必须显式断言替换真的发生了。
 */
const usesCrlf = originalRaw.includes('\r\n');
const withEol = (text) => (usesCrlf ? text.replace(/\n/g, '\r\n') : text);
const mutatedRaw = originalRaw.replace(withEol(needle), withEol(mutated));

if (mutatedRaw === originalRaw) {
  console.error('反证失败：变异没有写进源码（needle 未匹配）。');
  console.error(`  原文换行：${usesCrlf ? 'CRLF' : 'LF'}`);
  console.error('  这通常意味着 sameIdentity 的实现被改写过 → 请更新本脚本的 needle；');
  console.error('  或用 WISP_SKIP_MUTATION=1 显式跳过。');
  console.error('  注意：绝不能把"变异未生效"当成"反证不成立"——两者的结论相反。');
  unlinkSync(lockPath);
  process.exit(1);
}

// ---------------------------------------------------------------------------
// 3 · 中断兜底：任何退出路径都同步恢复（A3-P1-3）
// ---------------------------------------------------------------------------
let mutationApplied = false;
let restored = false;
/**
 * 唯一允许删除 marker/lock 的开关（第 4 轮复审 P0-1）。
 *
 * 与 `mutationApplied`（"我动过文件"）、`restored`（"同步恢复写回成功"）都不同：
 * 只有**回读比对 + sha 校验 + 重建退出码**全部通过才置 true。
 *
 * 任何"没动过文件所以可以删"的写法都是错的 —— 恢复失败时
 * `mutationApplied` 恰恰是 false，那会把最后一道防线自己删掉。
 */
let safeToRemoveMarker = false;

/** exit 处理器里只能用同步 API。 */
function syncRestore(reason) {
  if (!mutationApplied || restored) return;
  try {
    writeFileSync(storePath, originalRaw, 'utf8');
    const back = readFileSync(storePath, 'utf8');
    if (normalize(back) !== original) {
      console.error(`关键：同步恢复后回读不一致（触发原因：${reason}）`);
      console.error(`请立即手工恢复 ${storePath}（sha256 应为 ${originalSha}）`);
      return;
    }
    restored = true;
    // 同步恢复同样做了回读逐字节比对，所以它也是"已确证恢复干净"。
    // 不置这一位的话，SIGINT/SIGTERM 路径会留下 marker 与锁（源已经是干净的）。
    // 注意：这**不是**放宽 P0-1 —— 仍然必须回读比对通过才置，没通过就 return 了。
    safeToRemoveMarker = true;
    console.error(`（已同步恢复 store.ts，触发原因：${reason}）`);
  } catch (err) {
    console.error(`关键：同步恢复失败（${reason}）：${String(err)}`);
    console.error(`请立即手工恢复 ${storePath}（sha256 应为 ${originalSha}）`);
  }
}

process.on('SIGINT', () => {
  syncRestore('SIGINT');
  process.exit(130);
});
process.on('SIGTERM', () => {
  syncRestore('SIGTERM');
  process.exit(143);
});
process.on('uncaughtException', (err) => {
  syncRestore('uncaughtException');
  console.error(err);
  process.exit(1);
});
process.on('exit', () => {
  syncRestore('exit');
  // 删除标记/锁的唯一条件：**已确证恢复干净**。
  //
  // 这里曾经写的是 `if (restored || !mutationApplied)`，其中 `!mutationApplied`
  // 是致命错误：`mutationApplied` 的语义是"我动过文件"，却被当成了"已确证恢复"。
  // 恢复失败路径必然把它置 false，于是 exit 处理器会把 marker 和 lock 一起删掉，
  // 而 store.ts 里还留着变异体 —— 下次运行看到"无标记"就正常继续，
  // 在身份绑定已被静默削弱的源码上跑出一片绿（第 4 轮复审 P0-1）。
  //
  // 现在只认 safeToRemoveMarker：没有任何"没动过文件"之类的旁路。
  if (safeToRemoveMarker) {
    try {
      if (existsSync(markerPath)) unlinkSync(markerPath);
      if (existsSync(lockPath)) unlinkSync(lockPath);
    } catch {
      /* 尽力而为 */
    }
  } else if (mutationApplied) {
    console.error('关键：进程退出时源码仍处于变异状态，marker 已保留。');
    console.error(`下次运行会被拒绝；请先 git diff ${storePath} 确认，再删除 ${markerPath}`);
  }
});

// ---------------------------------------------------------------------------
// baseline 的信任来源
// ---------------------------------------------------------------------------
//
// baseline（未变异时 P3 必须全绿）是「变异后变红」有意义的前提，
// 所以**不能无条件跳过**——那样反证就退化成「变异后跑一遍，红不红都行」。
//
// 但它在编排器里是纯重复：`verify-step0` 刚刚跑完 P3 且全绿，
// P4 立刻又跑一遍完整 P3（约 6s）。190 个套件串起来时这笔开销很可观。
//
// 所以做成「有条件跳过」：
//   --skip-baseline            命令行显式要求
//   WISP_P3_JUST_PASSED=1       环境变量（编排器在 P3 通过后设置）
// 两者必须**同时**满足才跳过。只给其中一个都不行——
// 这样手动单跑 P4 时永远会跑 baseline，判别力不受影响。
//
// 跳过时会在输出里明确写「baseline 由调用方保证」，不冒充自己验证过。
const SKIP_BASELINE =
  process.argv.includes('--skip-baseline') && process.env['WISP_P3_JUST_PASSED'] === '1';

// ---------------------------------------------------------------------------
// 4 · baseline：变异前必须全绿（A3-P2-1）
// ---------------------------------------------------------------------------
function runP3() {
  const run = spawnSync(
    process.execPath,
    [join(repoRoot, 'tests', 'provider-secret-identity.mjs')],
    {
      cwd: repoRoot,
      encoding: 'utf8',
      env: { ...process.env, NODE_ENV: 'development' },
      timeout: 10 * 60 * 1000,
    },
  );
  const stdout = `${run.stdout ?? ''}${run.stderr ?? ''}`;
  return {
    status: run.status,
    signal: run.signal ?? null,
    stdout,
    failedLines: stdout.split('\n').filter((l) => l.startsWith('FAIL')),
    passCount: (stdout.match(/^PASS {2}/gm) ?? []).length,
  };
}

function runTsc() {
  return spawnSync(process.execPath, [tscBin], { cwd: repoRoot, encoding: 'utf8' });
}

console.log('=== A2-P1-2 反证：禁用 sameIdentity 后重跑身份测试 ===');
console.log(`store.ts sha256(前16)=${originalSha}`);

if (SKIP_BASELINE) {
  // 调用方保证了 baseline 全绿（P3 刚刚 exit 0）。
  // 这里**不伪装**自己验证过，而是如实写出来源。
  console.log(
    'SKIP  baseline 由调用方保证（编排器在 P3 通过后传入 --skip-baseline）',
  );
} else {
  const baseline = runP3();
  console.log(
    `baseline（未变异）：exit=${String(baseline.status)} PASS=${baseline.passCount} FAIL=${baseline.failedLines.length}`,
  );
  if (baseline.status !== 0 || baseline.failedLines.length > 0) {
    console.error('反证失败：baseline（未变异）本身就不是全绿，"变异后变红"没有意义。');
    for (const line of baseline.failedLines.slice(0, 10)) console.error(`  ${line}`);
    unlinkSync(lockPath);
    process.exit(1);
  }
  console.log('PASS  baseline 全绿（未变异时测试通过，变异才有对照意义）');
}

// ---------------------------------------------------------------------------
// 5 · 应用变异 → build → 跑 P3
// ---------------------------------------------------------------------------
let mutantExitCode = null;
let mutantSignal = null;
let mutantStdout = '';
let restoreVerified = false;
let restoreBuildStatus = null;

try {
  // 标记必须在写变异体**之前**落盘：断电/强杀后下次能发现
  writeFileSync(markerPath, `${process.pid}\n${new Date().toISOString()}\n`);
  // 同理，`mutationApplied` 也必须在 writeFile **之前**置位（第 4 轮复审 P0-2）。
  // writeFile 内部是 open('w')（立即截断）→ 写 → close；若信号落在
  // "截断后、写完前"，syncRestore 会因 mutationApplied=false 直接 return，
  // store.ts 就被留成空/半截文件。write-ahead 才是唯一正确顺序。
  mutationApplied = true;
  // A4-P1-4 的负面验证钩子：注入**必然编译失败**的变异体，用来真正走到
  // `build.status !== 0` 分支。正常变异体是合法 TS，tsc 恒成功，
  // 那条分支在其它实验里一次都没被执行过 —— 回退成 process.exit(1) 也没人知道。
  const compilable = process.env['WISP_TEST_UNCOMPILABLE_MUTANT'] !== '1';
  await writeFile(
    storePath,
    compilable ? mutatedRaw : `${mutatedRaw}\nconst __uncompilable: number = 'not a number';\n`,
    'utf8',
  );

  // ---- 仅供 tests/provider-mutation-safety.mjs 的负面验证 ----
  // 模拟"变异窗口内被 Ctrl+C"。用 `process.emit` 而不是 `process.kill(self,'SIGINT')`：
  // Windows 上向自身发 SIGINT 会直接终止进程、**不触发 handler**（Node 在
  // Windows 的信号语义与 POSIX 不同），那样测到的是"进程死了"而不是"handler 恢复了"。
  // emit 精确验证我们要测的东西：handler 里的同步恢复逻辑。
  // 生产路径永远走不到这里（必须显式设置 WISP_TEST_KILL_AFTER_MUTATE）。
  if (process.env['WISP_TEST_KILL_AFTER_MUTATE'] === '1') {
    const handled = process.emit('SIGINT', 'SIGINT');
    if (!handled) throw new Error('SIGINT 没有注册处理器（中断兜底失效）');
    // handler 会恢复并 exit(130)，正常不会执行到这里
    throw new Error('SIGINT 处理器没有退出进程（中断兜底失效）');
  }

  const build = runTsc();
  if (build.status !== 0) {
    // 关键：**throw 而不是 process.exit**（A3-P1-1）
    throw new Error(
      `变异体编译失败（tsc exit=${String(build.status)}）\n${`${build.stdout ?? ''}${build.stderr ?? ''}`.slice(0, 800)}`,
    );
  }

  const run = runP3();
  mutantExitCode = run.status;
  mutantSignal = run.signal;
  mutantStdout = run.stdout;
} finally {
  // ---- 恢复 + 自验（A3-P1-2）----
  // 负面验证钩子：模拟"恢复写盘静默失败"（例如磁盘满、权限被改、文件被占用）。
  // 只有 WISP_TEST_BREAK_RESTORE=1 时才走这条；生产路径正常写回。
  const breakRestore = process.env['WISP_TEST_BREAK_RESTORE'] === '1';
  if (breakRestore) {
    // 故意写一个"看起来成功但内容错误"的结果：这正是最危险的情形 ——
    // 如果脚本不做回读比对，它会以为恢复成功了。
    //
    // **必须用语义等价、但文本不同、且不含 MUTANT 字样的内容**（A4-P1-2）：
    // 早先这里写的是 mutatedRaw（含 `// MUTANT` 注释），于是
    // `distStore.includes('MUTANT')` 那道**兜底**检查必然命中，
    // 即使把回读比对整段删掉，实验 1 仍然 PASS —— 等于没测到回读比对。
    // 现在只有"回读逐字节比对"这一条路径能发现它。
    await writeFile(
      storePath,
      `${originalRaw}\n// restore-verification-canary\n`,
      'utf8',
    );
  } else {
    await writeFile(storePath, originalRaw, 'utf8');
  }
  mutationApplied = false;

  const back = await readFile(storePath, 'utf8');
  if (normalize(back) !== original) {
    // 不 throw（会盖住原始错误），但必须显式标记失败
    console.error('RESTORE_FAILED：写回后回读内容与原文件不一致！');
    console.error(`  期望 sha256=${originalSha}，实际 sha256=${sha256(normalize(back))}`);
    console.error(`  请立即手工恢复 ${storePath}`);
    restoreVerified = false;
  } else if (sha256(normalize(back)) !== originalSha) {
    console.error('RESTORE_FAILED：sha256 校验不一致！');
    restoreVerified = false;
  } else {
    restoreVerified = true;
    restored = true;
  }

  // 恢复后必须重新编译，且**校验**它的退出码（原实现丢弃了）
  const rebuild = runTsc();
  restoreBuildStatus = rebuild.status;
  if (rebuild.status !== 0) {
    console.error(`RESTORE_FAILED：恢复后重新编译失败（tsc exit=${String(rebuild.status)}）`);
    console.error(`${`${rebuild.stdout ?? ''}${rebuild.stderr ?? ''}`.slice(0, 800)}`);
    restoreVerified = false;
  }

  // 确认 dist 里不再有变异体特征
  try {
    const distStore = await readFile(join(repoRoot, 'dist', 'secrets', 'store.js'), 'utf8');
    if (distStore.includes('MUTANT')) {
      console.error('RESTORE_FAILED：dist/secrets/store.js 仍含 MUTANT 标记！');
      restoreVerified = false;
    }
  } catch {
    /* dist 可能还不存在，交给 build 判定 */
  }

  // 恢复干净后才删标记与锁，并**只在此处**允许 exit 处理器也同样认为安全。
  //
  // 注意顺序：`safeToRemoveMarker` 必须在**全部三项校验都通过之后**才置位，
  // 不能在 `restoreVerified = true` 那一行就置 —— 那时还没检查 rebuild 与 dist。
  if (restoreVerified) {
    safeToRemoveMarker = true;
    await rm(markerPath, { force: true });
    await rm(lockPath, { force: true });
  } else {
    // 恢复失败：marker 必须留着，让下次运行拒绝继续（P0-1 的核心承诺）
    console.error('');
    console.error(`marker 已保留：${markerPath}`);
    console.error('下次运行会拒绝执行，直到确认源码已还原并手工删除该 marker。');
  }
}

// ---------------------------------------------------------------------------
// 6 · 判定
// ---------------------------------------------------------------------------
if (!restoreVerified) {
  console.error('');
  console.error('RESTORE_FAILED  反证过程未能确认源码已恢复 —— 这一轮结果不予采信。');
  process.exit(1);
}

const failedLines = mutantStdout.split('\n').filter((l) => l.startsWith('FAIL'));
const mentionsIdentity = failedLines.some((line) => line.includes('IDENTITY_CHANGED'));
// 崩溃 ≠ 仍然全绿（A3-P2-3）
const crashed = mutantSignal !== null || mutantExitCode === null;

console.log('');
console.log(`变异体：exit=${String(mutantExitCode)} signal=${String(mutantSignal)} FAIL=${failedLines.length}`);
for (const line of failedLines) console.log(`  ${line}`);
console.log(`恢复：回读一致 ✓  sha256=${originalSha}  重新编译 exit=${String(restoreBuildStatus)} ✓`);

if (crashed) {
  console.error('');
  console.error('FAIL  反证不成立：变异后的测试**崩溃**了（signal/timeout），不是"变红"。');
  console.error('      崩溃不能证明判别力 —— 需要它正常跑完并给出 FAIL 断言。');
  process.exit(1);
}

if (mutantExitCode === 1 && failedLines.length > 0) {
  console.log('');
  console.log(`PASS  反证成立：禁用身份比对后测试确实变红（${failedLines.length} 条 FAIL）`);
  if (!mentionsIdentity) {
    console.error('FAIL  但变红的不是 IDENTITY_CHANGED 那条 → 判别力落点不对');
    process.exit(1);
  }
  console.log('PASS  变红的正是"拒绝原因必须是 IDENTITY_CHANGED"这条（判别力落在身份绑定上）');
  process.exit(0);
}

console.log('');
console.log('FAIL  反证不成立：禁用身份比对后测试仍然通过 → 该测试没有判别力');
process.exit(1);
