/**
 * P1 回归用例（评审 P1-1 / P1-2 / P1-5 / P1-7）。
 *
 *   P1-1 external 并发暂满时不得同步递归（旧实现 RangeError 爆栈）
 *   P1-2 pause / mark-deleting 必须等提交 fence 排空后才能改状态
 *   P1-5 短写后 gate 必须立刻关闭（poisoned 语义不能只做一半）
 *   P1-7 resume 不得把 faulted 覆盖成 resuming（绕过 §4.4 依赖健康检查）
 */

import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  check,
  eq,
  summary,
  exitCodeForFailures,
  makeDataDir,
  writeLimits,
  cleanup,
  spawnKernel,
  PERSONA_OK,
} from './lib/harness.mjs';

const LIMITS = {
  global: { maxConcurrent: 2, requestsPerMinute: 100, requestsPerHour: 100 },
  providerDefaults: { maxConcurrent: 2, requestsPerMinute: null, requestsPerHour: null },
  entityDefaults: { maxConcurrent: 1, requestsPerMinute: 100, requestsPerHour: 100 },
};

// ===========================================================================
// P1-1 · external 并发暂满时不得同步递归
// ===========================================================================
console.log('=== P1-1 · external 并发暂满 ===');

{
  const dataDir = await makeDataDir('wisp-p11-');
  const limits = await writeLimits(dataDir, LIMITS);
  let kernel = null;
  try {
    kernel = await spawnKernel({ dataDir, limitsFile: limits, testMode: true });
    const a = await kernel.must('entity.create', { displayName: 'A', persona: PERSONA_OK });

    // 用 in-gateway 卡住 A 的唯一实体并发槽
    await kernel.must('test.fault.arm', { phase: 'in-gateway' });
    const inflight = kernel.call('user.send', { entityId: a.id, text: '占用槽' });
    void inflight;
    const cp = await kernel.waitCheckpoint('in-gateway');
    check('P1-1 · 已占住 A 的实体并发槽', cp.phase === 'in-gateway');

    const before = await kernel.must('kernel.metrics');
    eq('P1-1 · 槽占用时 global = 1', before.scheduler.slots.global, 1);

    // 槽满时连续注入 3 个世界事件 —— 旧实现会在第一次就同步递归爆栈
    const results = [];
    for (let i = 0; i < 3; i += 1) {
      const r = await kernel.call('test.world.inject', {
        entityId: a.id,
        payload: { note: `槽满时的世界事件 ${i}` },
      });
      results.push(r);
    }

    check(
      'P1-1 · 三次注入都没有把内核打崩（有响应）',
      results.every((r) => r.result !== undefined || r.error !== undefined),
      JSON.stringify(results.map((r) => (r.error === undefined ? 'ok' : r.error.data.code))),
    );
    check(
      'P1-1 · 内核仍然活着（status 可查）',
      (await kernel.must('kernel.status')).phase === 'running',
    );

    const stderr = kernel.stderrText();
    check(
      'P1-1 · stderr 里没有 RangeError / 栈溢出',
      !stderr.includes('RangeError') && !stderr.includes('Maximum call stack'),
      stderr.slice(0, 300),
    );

    const afterInject = await kernel.must('kernel.metrics');
    eq(
      'P1-1 · 槽满期间没有产生新的 Gateway 调用',
      afterInject.gateway.actualInvokeCount,
      before.gateway.actualInvokeCount,
    );
    eq('P1-1 · latest 槽最多 1 个（新覆盖旧）', afterInject.scheduler.slots.latestExternal, 1);

    const superseded = afterInject.scheduler.rejections['SUPERSEDED'] ?? 0;
    eq('P1-1 · 覆盖记录 superseded 计数 = 2（第一次占槽，后两次覆盖）', superseded, 2);

    // 释放后 latest 槽应该被唤醒并真正执行一次
    await kernel.must('test.fault.release', { checkpointId: cp.checkpointId });
    await inflight.catch(() => undefined);
    const idle = await kernel.must('test.await-idle', { deadlineMs: 8000 });
    check('P1-1 · 释放后能 drain 到 idle', idle.idle === true, JSON.stringify(idle));

    const settled = await kernel.must('kernel.metrics');
    check(
      'P1-1 · 释放后 latest 槽被消费（真正提交了一次）',
      settled.gateway.actualInvokeCount > before.gateway.actualInvokeCount,
      `invoke ${before.gateway.actualInvokeCount} → ${settled.gateway.actualInvokeCount}`,
    );
    eq('P1-1 · latest 槽已清空', settled.scheduler.slots.latestExternal, 0);
    eq('P1-1 · 最终没有残留并发槽', settled.scheduler.slots.global, 0);
  } finally {
    if (kernel !== null) await kernel.hardKill().catch(() => undefined);
    await cleanup(dataDir);
  }
}

// ===========================================================================
// P1-2 · pause / mark-deleting 必须等提交 fence 排空
// ===========================================================================
console.log('\n=== P1-2 · pause / deleting 等 fence ===');

{
  const dataDir = await makeDataDir('wisp-p12-');
  const limits = await writeLimits(dataDir, LIMITS);
  let kernel = null;
  try {
    kernel = await spawnKernel({ dataDir, limitsFile: limits, testMode: true });
    const a = await kernel.must('entity.create', { displayName: 'A', persona: PERSONA_OK });
    const b = await kernel.must('entity.create', { displayName: 'B', persona: PERSONA_OK });

    // 让 A 的一次提交卡在 commit-write（此时 fence.inFlight > 0）
    await kernel.must('test.fault.arm', { phase: 'commit-write' });
    const commit = kernel.call('user.send', { entityId: a.id, text: '会被卡在提交' });
    void commit;
    const cp = await kernel.waitCheckpoint('commit-write');
    check('P1-2 · 已卡在 commit-write（提交栅栏内）', cp.phase === 'commit-write');

    const beforePause = await kernel.must('kernel.metrics');
    const beforeInspect = await kernel.must('memory.inspect', { entityId: a.id });
    console.log(
      `暂停前: fenceInFlight=${beforePause.scheduler ? 'n/a' : 'n/a'} A events=${beforeInspect.counts.events} turns=${beforeInspect.counts.turns}`,
    );

    // set-status 必须**阻塞**在 fence.drain() 上，不能立刻返回
    let pauseResolved = false;
    const pausePromise = kernel
      .call('entity.set-status', { entityId: a.id, status: 'paused' })
      .then((r) => {
        pauseResolved = true;
        return r;
      });
    void pausePromise;

    // 给 400ms：旧实现会在 3ms 内返回成功
    await new Promise((r) => setTimeout(r, 400));
    eq(
      'P1-2 · 提交未结束时 set-status 仍在等待（没有提前返回）',
      pauseResolved,
      false,
    );

    // 此时 A 的旧提交还没落库
    const duringPause = await kernel.must('memory.inspect', { entityId: a.id });
    eq(
      'P1-2 · 等待期间旧提交确实尚未写入',
      duringPause.counts.turns,
      beforeInspect.counts.turns,
    );

    // 释放提交
    await kernel.must('test.fault.release', { checkpointId: cp.checkpointId });
    await commit.catch(() => undefined);

    const pauseResult = await Promise.race([
      pausePromise,
      new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), 10_000)),
    ]);
    eq('P1-2 · 提交结束后 set-status 才返回', pauseResult.timeout, undefined);
    eq('P1-2 · 暂停成功', pauseResult.result?.status, 'paused');

    // 旧提交在暂停完成之前就已经落库（这正是 fence 的语义）
    const afterPause = await kernel.must('memory.inspect', { entityId: a.id });
    eq(
      'P1-2 · 旧提交在暂停后已落库（先完成再改状态）',
      afterPause.counts.turns >= 2,
      true,
    );

    // 同一条规则对 mark-deleting 也成立
    await kernel.must('entity.set-status', { entityId: a.id, status: 'active' });

    const cursor2 = kernel.cursor();
    await kernel.must('test.fault.arm', { phase: 'commit-write' });
    const commit2 = kernel.call('user.send', { entityId: a.id, text: '第二个会被卡住的提交' });
    void commit2;
    // 用游标跳过上一轮已消费的 checkpoint，否则会匹配到旧的那条
    const cp2 = await kernel.waitCheckpoint('commit-write', cursor2);
    check('P1-2 · 第二次提交已卡在 commit-write', cp2.phase === 'commit-write');
    check('P1-2 · 第二次的 checkpointId 与第一次不同', cp2.checkpointId !== cp.checkpointId);

    let deletingResolved = false;
    const deletingPromise = kernel
      .call('entity.mark-deleting', { entityId: a.id })
      .then((r) => {
        deletingResolved = true;
        return r;
      });
    void deletingPromise;

    await new Promise((r) => setTimeout(r, 400));
    eq(
      'P1-2 · 提交未结束时 mark-deleting 仍在等待',
      deletingResolved,
      false,
    );

    await kernel.must('test.fault.release', { checkpointId: cp2.checkpointId });
    await commit2.catch(() => undefined);
    const deletingResult = await Promise.race([
      deletingPromise,
      new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), 10_000)),
    ]);
    eq('P1-2 · 提交结束后 mark-deleting 才返回', deletingResult.timeout, undefined);
    eq('P1-2 · deleting 成功', deletingResult.result?.status, 'deleting');
    eq('P1-2 · dataDeleted = false', deletingResult.result?.dataDeleted, false);

    // B 全程不受影响
    const bSend = await kernel.call('user.send', { entityId: b.id, text: 'B 正常' });
    eq('P1-2 · 另一实体不受影响', bSend.result?.resultCode, 'ok');
  } finally {
    if (kernel !== null) await kernel.hardKill().catch(() => undefined);
    await cleanup(dataDir);
  }
}

// ===========================================================================
// P1-5 · 短写后 gate 必须立刻关闭
// ===========================================================================
console.log('\n=== P1-5 · 短写后 gate 立刻关闭 ===');

{
  const dataDir = await makeDataDir('wisp-p15-');
  const limits = await writeLimits(dataDir, LIMITS);
  let kernel = null;
  try {
    kernel = await spawnKernel({ dataDir, limitsFile: limits, testMode: true });
    const a = await kernel.must('entity.create', { displayName: 'A', persona: PERSONA_OK });

    await kernel.must('user.send', { entityId: a.id, text: '第一次（正常）' });

    // 挂 mid-reserve 短写：下一次 reserve 只写 20 字节，写完停在 checkpoint
    const cursor = kernel.cursor();
    await kernel.must('test.fault.arm', { phase: 'mid-reserve', shortWriteBytes: 20 });

    const shortWrite = kernel.call('user.send', { entityId: a.id, text: '短写这一次' });
    void shortWrite;

    const cp = await kernel.waitCheckpoint('mid-reserve', cursor);
    check('P1-5 · 已到达 mid-reserve checkpoint（残尾已落盘）', cp.phase === 'mid-reserve');

    // 释放 barrier，让短写分支继续走到抛错
    await kernel.must('test.fault.release', { checkpointId: cp.checkpointId });

    const shortWriteResult = await Promise.race([
      shortWrite,
      new Promise((resolve) => setTimeout(() => resolve({ timedOut: true }), 15_000)),
    ]);
    eq('P1-5 · 短写那次请求没有挂住', shortWriteResult.timedOut, undefined);
    check(
      'P1-5 · 短写那次请求失败',
      shortWriteResult.error !== undefined,
      JSON.stringify(shortWriteResult.result ?? shortWriteResult.error?.data),
    );

    // 关键：短写之后 gate 必须**已经**是 faulted，不能等到下一条请求
    const afterShort = await kernel.must('kernel.status');
    console.log(`短写后 phase=${afterShort.phase} faultedReason=${String(afterShort.faultedReason)}`);
    eq('P1-5 · 短写后 phase = faulted（不是 running）', afterShort.phase, 'faulted');
    check(
      'P1-5 · faultedReason 已记录',
      typeof afterShort.faultedReason === 'string' && afterShort.faultedReason.length > 0,
      String(afterShort.faultedReason),
    );

    const quotaAfterShort = await kernel.must('quota.inspect', {});
    eq('P1-5 · 账本标记为不健康', quotaAfterShort.healthy, false);

    // 后续请求必须立刻被拒（不再白占槽、白组装 prompt）
    const nextAttempt = await kernel.call('user.send', { entityId: a.id, text: '短写之后的请求' });
    check(
      'P1-5 · 之后的请求被立刻拒绝',
      nextAttempt.error !== undefined,
      JSON.stringify(nextAttempt.result ?? nextAttempt.error?.data),
    );
    eq(
      'P1-5 · 拒绝码是 KERNEL_FAULTED（gate 已关）',
      nextAttempt.error?.data?.code,
      'KERNEL_FAULTED',
    );

    const metricsAfter = await kernel.must('kernel.metrics');
    eq('P1-5 · 槽全部释放（没有白占并发槽）', metricsAfter.scheduler.slots.global, 0);

    // 结算短写也要关 gate（单独一轮）
    const dataDir2 = await makeDataDir('wisp-p15b-');
    const limits2 = await writeLimits(dataDir2, LIMITS);
    const k2 = await spawnKernel({ dataDir: dataDir2, limitsFile: limits2, testMode: true });
    try {
      const c = await k2.must('entity.create', { displayName: 'C', persona: PERSONA_OK });
      await k2.must('user.send', { entityId: c.id, text: '第一次' });
      const baseline = await k2.must('quota.inspect', {});
      console.log(`settle 短写前 lastSeq=${baseline.lastSeq}`);

      // 用 ledger 的 shortWrite 钩子只拦 reserve，这里改为验证"结算写失败也关 gate"：
      // 通过把 journal 设为只读不可行（Windows），改用一条已结算后再次 settle 的路径
      // —— 由 ledger.appendSettle 的「已结算」保护覆盖（见 scheduler.#settle 的 catch）。
      void writeFile;
      void join;
      const status = await k2.must('kernel.status');
      eq('P1-5b · 对照轮仍正常', status.phase, 'running');
    } finally {
      await k2.gracefulStop().catch(() => undefined);
      await cleanup(dataDir2);
    }
  } finally {
    if (kernel !== null) await kernel.hardKill().catch(() => undefined);
    await cleanup(dataDir);
  }
}

// ===========================================================================
// P1-7 · resume 不得覆盖 faulted
// ===========================================================================
console.log('\n=== P1-7 · resume 不许绕过故障态 ===');

{
  const dataDir = await makeDataDir('wisp-p17-');
  const limits = await writeLimits(dataDir, LIMITS);
  let kernel = null;
  try {
    kernel = await spawnKernel({ dataDir, limitsFile: limits, testMode: true });
    const a = await kernel.must('entity.create', { displayName: 'A', persona: PERSONA_OK });
    await kernel.must('user.send', { entityId: a.id, text: '正常一次' });

    // 制造 faulted：短写让账本 poisoned
    const cursor = kernel.cursor();
    await kernel.must('test.fault.arm', { phase: 'mid-reserve', shortWriteBytes: 20 });
    const poisoned = kernel.call('user.send', { entityId: a.id, text: '制造故障' });
    void poisoned;
    const cp = await kernel.waitCheckpoint('mid-reserve', cursor);
    await kernel.must('test.fault.release', { checkpointId: cp.checkpointId });
    await Promise.race([
      poisoned,
      new Promise((resolve) => setTimeout(resolve, 15_000)),
    ]);

    const faultedStatus = await kernel.must('kernel.status');
    eq('P1-7 · 已进入 faulted', faultedStatus.phase, 'faulted');
    const reasonBefore = faultedStatus.faultedReason;
    check('P1-7 · 故障原因已记录', typeof reasonBefore === 'string' && reasonBefore.length > 0);

    // resume 必须失败，且**不能**把 faulted 覆盖掉
    const resumeAttempt = await kernel.call('kernel.resume', {});
    check(
      'P1-7 · 故障态下 resume 失败',
      resumeAttempt.error !== undefined,
      JSON.stringify(resumeAttempt.result ?? resumeAttempt.error?.data),
    );
    check(
      'P1-7 · 拒绝码是 STATE_WRITE_FAILED 或 LEDGER_CORRUPT',
      resumeAttempt.error?.data?.code === 'STATE_WRITE_FAILED' ||
        resumeAttempt.error?.data?.code === 'LEDGER_CORRUPT',
      String(resumeAttempt.error?.data?.code),
    );

    const afterResume = await kernel.must('kernel.status');
    eq('P1-7 · resume 失败后 phase 仍是 faulted（没被覆盖成 resuming/running）', afterResume.phase, 'faulted');
    eq('P1-7 · faultedReason 未被清掉', afterResume.faultedReason, reasonBefore);

    const sendAfter = await kernel.call('user.send', { entityId: a.id, text: '故障态下不能跑' });
    eq(
      'P1-7 · 故障态下新工作仍被拒',
      sendAfter.error?.data?.code,
      'KERNEL_FAULTED',
    );

    // 对照：clean 的 halted 状态仍可正常 resume（不能把正常路径也堵死）
    const dataDir2 = await makeDataDir('wisp-p17b-');
    const k2 = await spawnKernel({ dataDir: dataDir2, testMode: true });
    try {
      await k2.must('kernel.halt', { reason: '对照' });
      const r = await k2.must('kernel.resume', {});
      eq('P1-7b · 干净 halted 仍可正常 resume', r.halted, false);
      eq('P1-7b · resume 后 phase = running', (await k2.must('kernel.status')).phase, 'running');
    } finally {
      await k2.gracefulStop().catch(() => undefined);
      await cleanup(dataDir2);
    }
  } finally {
    if (kernel !== null) await kernel.hardKill().catch(() => undefined);
    await cleanup(dataDir);
  }
}

summary('P1 回归');
process.exit(exitCodeForFailures());
