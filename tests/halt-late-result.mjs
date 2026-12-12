/**
 * 补充用例 D · 急停清槽 / 迟到结果 / 未结算结算（design.md §5.3 第 3 条、§4.2 §4.4）。
 *
 * 场景：
 *   halt 时一条 in-gateway、另一条 user queued、另一 external latest
 *   → 检查槽清零、用户取消
 *   → 显式 resume 后 release 迟到 respond
 *   → 断言旧 requestId 无记忆事实 / 无文字 / 无 execute 提交
 *   → 对新工作单独计数，避免把合法新调用算成旧回放
 *
 * 另外验证（risks Q8）：
 *   - 迟到结果**可以**结算 usage，calls 不减、不退款
 *   - 旧 invoke 未真正结束时它的并发槽仍占用，新用户按普通有界等待处理
 */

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
  global: { requestsPerMinute: 100, requestsPerHour: 100, maxConcurrent: 2 },
  providerDefaults: { maxConcurrent: 2, requestsPerMinute: null, requestsPerHour: null },
  entityDefaults: { maxConcurrent: 1, requestsPerMinute: 100, requestsPerHour: 100 },
};

const dataDir = await makeDataDir('wisp-late-');
const limits = await writeLimits(dataDir, LIMITS);
let kernel = null;

try {
  kernel = await spawnKernel({ dataDir, limitsFile: limits, testMode: true });
  console.log(`dataDir=${dataDir} bootId=${kernel.bootId}`);

  const a = await kernel.must('entity.create', { displayName: 'A', persona: PERSONA_OK });
  const b = await kernel.must('entity.create', { displayName: 'B', persona: PERSONA_OK });

  await kernel.must('test.stub.configure', { mode: 'respond', usageKnown: true });

  // 基线
  const baseMetrics = await kernel.must('kernel.metrics');
  const baseQuota = await kernel.must('quota.inspect', {});
  const baseAInspect = await kernel.must('memory.inspect', { entityId: a.id });
  console.log(
    `基线：invoke=${baseMetrics.gateway.actualInvokeCount} execute=${baseMetrics.arbiter.actualExecuteCount} lastSeq=${baseQuota.lastSeq}`,
  );

  // ---------------------------------------------------------------------
  // 1. 用 in-gateway 卡住一条调用（A 实体，占住 A 的实体并发槽）
  // ---------------------------------------------------------------------
  await kernel.must('test.fault.arm', { phase: 'in-gateway' });
  const inflight = kernel.call('user.send', { entityId: a.id, text: '急停进行中的调用' });
  void inflight;

  const cp = await kernel.waitCheckpoint('in-gateway');
  check('已到达 in-gateway checkpoint', cp.phase === 'in-gateway');
  const inflightRequestId = cp.requestId;
  console.log(`被卡住的 requestId=${inflightRequestId}`);

  const duringHaltPrep = await kernel.must('kernel.metrics');
  eq('急停前 inFlight = 1', duringHaltPrep.gateway.inFlight, 1);
  eq('急停前全局槽 = 1', duringHaltPrep.scheduler.slots.global, 1);

  // ---------------------------------------------------------------------
  // 2. 让 A 再排一条（A 的实体并发槽已占，进等待槽）
  // ---------------------------------------------------------------------
  const aSecond = await kernel.call('user.send', { entityId: a.id, text: 'A 的第二条' });
  eq(
    'A 的实体并发槽被占用时，第二条进入等待槽（queued + expiresAt）',
    aSecond.result?.queued,
    true,
  );
  check(
    '等待槽响应带 expiresAt',
    typeof aSecond.result?.expiresAtMs === 'number' && aSecond.result.expiresAtMs > 0,
    JSON.stringify(aSecond.result),
  );

  // 同一实体再来第三条：进入有界步间消息队列（不再被单槽 WAIT_SLOT_OCCUPIED 拒绝）
  const aThird = await kernel.call('user.send', { entityId: a.id, text: 'A 的第三条' });
  eq(
    'A 的第三条同样进入有界步间排队（queued=true）',
    aThird.result?.queued,
    true,
  );
  check(
    '第三条带有效 expiresAtMs 且生成独立 requestId',
    typeof aThird.result?.expiresAtMs === 'number' &&
      aThird.result.expiresAtMs > 0 &&
      aThird.result.requestId !== aSecond.result?.requestId,
    JSON.stringify(aThird.result),
  );

  // 让 B 也卡一条调用，占满全局并发 2
  const cursorBeforeB = kernel.cursor();
  await kernel.must('test.fault.arm', { phase: 'in-gateway' });
  const bInflight = kernel.call('user.send', { entityId: b.id, text: 'B 的进行中调用' });
  void bInflight;
  const cpB = await kernel.waitCheckpoint('in-gateway', cursorBeforeB);
  check('B 的调用也卡在 Gateway', cpB.phase === 'in-gateway');
  check('B 的 checkpoint 与 A 的是不同 requestId', cpB.requestId !== inflightRequestId);

  const twoInflight = await kernel.must('kernel.metrics');
  eq('两条调用同时在 Gateway 内（inFlight = 2）', twoInflight.gateway.inFlight, 2);
  eq('全局槽已用满 = 2', twoInflight.scheduler.slots.global, 2);
  eq('A 实体仍有 1 条等待中的 user', twoInflight.scheduler.slots.waitingUser, 1);

  // 现在再来一条都会进等待槽 / 被拒
  const queuedAttempt = await kernel.call('user.send', { entityId: a.id, text: '应该排队或拒绝' });
  check(
    '全局并发满时新 user 进入等待槽或被拒（不 reserve）',
    queuedAttempt.result?.queued === true || queuedAttempt.error !== undefined,
    JSON.stringify(queuedAttempt.result ?? queuedAttempt.error?.data),
  );

  const beforeHaltQuota = await kernel.must('quota.inspect', {});
  console.log(`急停前 lastSeq=${beforeHaltQuota.lastSeq} unsettled=${beforeHaltQuota.unsettled}`);

  // ---------------------------------------------------------------------
  // 3. halt：清槽、取消
  // ---------------------------------------------------------------------
  const halt = await kernel.must('kernel.halt', { reason: '迟到测试' });
  eq('halt 成功', halt.halted, true);
  eq('halt 影响 2 个实体', halt.affectedIds.length, 2);

  const afterHalt = await kernel.must('kernel.metrics');
  console.log(
    `急停后：slots=${JSON.stringify(afterHalt.scheduler.slots)} inFlight=${afterHalt.gateway.inFlight}`,
  );
  eq('急停后全局槽 = 0', afterHalt.scheduler.slots.global, 0);
  eq('急停后等待槽 = 0', afterHalt.scheduler.slots.waitingUser, 0);
  eq('急停后 latest 槽 = 0', afterHalt.scheduler.slots.latestExternal, 0);
  check(
    '急停取消了控制（cancel / release 计数 > 0）',
    afterHalt.arbiter.cancelCount > 0 || afterHalt.scheduler.cancelCount > 0,
    JSON.stringify({
      sinkCancel: afterHalt.arbiter.cancelCount,
      schedulerCancel: afterHalt.scheduler.cancelCount,
    }),
  );

  // 被卡住的两条 invoke 仍未真正结束（外部 barrier 还挂着）——
  // 这正是 H6 要验证的：不能因为客户端 Promise 被取消就提前归还真实并发槽。
  check(
    '急停后仍在 Gateway 内的调用未被伪称结束（inFlight 仍 > 0）',
    afterHalt.gateway.inFlight >= 1,
    `inFlight=${afterHalt.gateway.inFlight}`,
  );

  const haltStatus = await kernel.must('kernel.status');
  eq('halted 期间 phase = halted', haltStatus.phase, 'halted');

  // ---------------------------------------------------------------------
  // 4. 显式 resume，然后释放迟到的 respond
  // ---------------------------------------------------------------------
  const resumed = await kernel.must('kernel.resume', {});
  eq('显式 resume 成功', resumed.halted, false);

  const beforeReleaseMetrics = await kernel.must('kernel.metrics');
  const beforeReleaseInspect = await kernel.must('memory.inspect', { entityId: a.id });
  const beforeReleaseQuota = await kernel.must('quota.inspect', {});

  // 释放两条迟到的调用：A 的 checkpoint 与 B 的 checkpoint 都已收到，
  // 这里只释放 A 的（B 的让它在 finally 里随 halt 清掉）
  await kernel.must('test.fault.release', { checkpointId: cp.checkpointId });

  const lateOutcome = await inflight;
  check(
    '迟到结果被丢弃（旧工作戳失效）',
    lateOutcome.error !== undefined,
    JSON.stringify(lateOutcome.result ?? lateOutcome.error?.data),
  );
  eq(
    '迟到结果错误码为 KERNEL_HALTED',
    lateOutcome.error?.data?.code,
    'KERNEL_HALTED',
  );

  // ---------------------------------------------------------------------
  // 5. 断言旧 requestId 无记忆 / 文字 / 动作提交
  // ---------------------------------------------------------------------
  const afterReleaseInspect = await kernel.must('memory.inspect', { entityId: a.id });
  const afterReleaseMetrics = await kernel.must('kernel.metrics');
  const afterReleaseQuota = await kernel.must('quota.inspect', {});

  console.log(
    `释放迟到结果：execute ${beforeReleaseMetrics.arbiter.actualExecuteCount}→${afterReleaseMetrics.arbiter.actualExecuteCount}，A turns ${beforeReleaseInspect.counts.turns}→${afterReleaseInspect.counts.turns}，A facts ${beforeReleaseInspect.counts.facts}→${afterReleaseInspect.counts.facts}`,
  );

  eq(
    '迟到结果没有提交任何记忆轮次',
    afterReleaseInspect.counts.turns,
    beforeReleaseInspect.counts.turns,
  );
  eq(
    '迟到结果没有提交任何事实',
    afterReleaseInspect.counts.facts,
    beforeReleaseInspect.counts.facts,
  );
  eq(
    '迟到结果没有触发任何动作 execute',
    afterReleaseMetrics.arbiter.actualExecuteCount,
    beforeReleaseMetrics.arbiter.actualExecuteCount,
  );

  // usage 结算可以完成且仍由旧 reserve 承担（不退款）
  check(
    '迟到结果的旧 reserve 仍留在账本里（未退款）',
    afterReleaseQuota.lastSeq >= beforeReleaseQuota.lastSeq,
    `lastSeq ${beforeReleaseQuota.lastSeq} → ${afterReleaseQuota.lastSeq}`,
  );

  // 旧 requestId 不能被"换新戳重放"，且入列排队的多条 user 请求均已取消
  const oldReq = await kernel.must('request.get', { requestId: inflightRequestId });
  check(
    '旧 requestId 的终态是取消，不是 finished',
    oldReq.state === 'cancelled' || oldReq.resultCode === 'cancelled' || oldReq.settled === true,
    JSON.stringify(oldReq),
  );
  const aSecondReq = await kernel.must('request.get', { requestId: aSecond.result.requestId });
  eq('A 的第二条排队请求在 halt 后 state=cancelled', aSecondReq.state, 'cancelled');
  const aThirdReq = await kernel.must('request.get', { requestId: aThird.result.requestId });
  eq('A 的第三条排队请求在 halt 后 state=cancelled', aThirdReq.state, 'cancelled');

  // ---------------------------------------------------------------------
  // 6. 新工作单独计数，不能被算成旧回放
  // ---------------------------------------------------------------------
  const beforeNew = await kernel.must('kernel.metrics');
  const newWork = await kernel.must('user.send', { entityId: a.id, text: '恢复后的新工作' });
  eq('恢复后新工作正常完成', newWork.decisionKind, 'respond');
  const afterNew = await kernel.must('kernel.metrics');

  eq(
    '新工作使 invoke +1（单独计数，不混旧回放）',
    afterNew.gateway.actualInvokeCount - beforeNew.gateway.actualInvokeCount,
    1,
  );
  check(
    '新 requestId 与旧的不同',
    afterNew.gateway.requestIds[afterNew.gateway.requestIds.length - 1] !== inflightRequestId,
  );

  await kernel.must('test.fault.release', { checkpointId: cpB.checkpointId }).catch(() => undefined);

  await kernel.gracefulStop();
  kernel = null;
} catch (err) {
  console.error('用例失败：', err);
  throw err;
} finally {
  if (kernel !== null) await kernel.hardKill().catch(() => undefined);
  await cleanup(dataDir);
}

summary('急停清槽与迟到结果');
process.exit(exitCodeForFailures());
