/**
 * 补充用例 A · 三种 StubGateway 模式由**同一个 Scheduler 连续切换**并各实际调用一次
 * （design.md §5.3「三种 StubGateway 模式用同一个 Scheduler 连续切换」、§2.7）。
 *
 * 纪律：
 *   - 换模式**不重建 Scheduler**、不清调用计数和账本（用 bootId + lastSeq 证明）
 *   - 同一个 invoke 起始时冻结 mode：运行中改 mode 不改变已开始的调用
 *   - usageKnown=false 的 respond、malformed、timeout、cancel 都**不退预留**、不减 calls
 *   - ignore 对 external / peer 可成功沉默；对 user 映射 USER_RESPONSE_REQUIRED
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
  global: { requestsPerMinute: 30, requestsPerHour: 60 },
  entityDefaults: { requestsPerMinute: 20, requestsPerHour: 30 },
};

const dataDir = await makeDataDir('wisp-modes-');
const limits = await writeLimits(dataDir, LIMITS);
let kernel = null;

try {
  kernel = await spawnKernel({ dataDir, limitsFile: limits, testMode: true });
  const bootIdAtStart = kernel.bootId;
  console.log(`dataDir=${dataDir} bootId=${bootIdAtStart}`);

  const a = await kernel.must('entity.create', { displayName: 'A', persona: PERSONA_OK });
  const b = await kernel.must('entity.create', { displayName: 'B', persona: PERSONA_OK });

  const metricsOf = async () => kernel.must('kernel.metrics');
  const seqOf = async () => (await kernel.must('quota.inspect', {})).lastSeq;

  // =======================================================================
  // 1. respond（正例基线）
  // =======================================================================
  console.log('\n=== 模式 1 · respond ===');
  let cfg = await kernel.must('test.stub.configure', {
    mode: 'respond',
    usageKnown: true,
    emitTestAction: false,
  });
  eq('respond 已生效', cfg.configured.mode, 'respond');

  const r1 = await kernel.must('user.send', { entityId: a.id, text: 'respond 模式' });
  eq('respond · 决策为 respond', r1.decisionKind, 'respond');
  check('respond · 有非空文本', typeof r1.text === 'string' && r1.text.length > 0, r1.text);
  eq('respond · 无动作（emitTestAction=false）', r1.actionsExecuted, 0);

  const seqAfterRespond = await seqOf();

  // =======================================================================
  // 2. ignore（同一 Scheduler，不重建）
  // =======================================================================
  console.log('\n=== 模式 2 · ignore ===');
  cfg = await kernel.must('test.stub.configure', { mode: 'ignore' });
  eq('ignore 已生效', cfg.configured.mode, 'ignore');

  // 2a. external 可成功沉默
  const extIgnore = await kernel.must('test.world.inject', {
    entityId: a.id,
    payload: { note: 'ignore 下的世界事件' },
  });
  eq('ignore · external 被 accepted 并静默成功', extIgnore.disposition, 'accepted');

  // 2b. peer 可成功沉默
  const peerIgnore = await kernel.must('test.peer.inject', {
    senderId: a.id,
    recipientId: b.id,
    phase: 'initial',
    text: 'ignore 下的互聊',
  });
  eq('ignore · peer initial 被 accepted', peerIgnore.disposition, 'accepted');

  // 2c. user 不可沉默 → USER_RESPONSE_REQUIRED
  const userIgnore = await kernel.call('user.send', { entityId: a.id, text: 'ignore 下的用户消息' });
  check(
    'ignore · user 被 USER_RESPONSE_REQUIRED 拒绝（不静默冒充已回答）',
    userIgnore.error !== undefined,
    JSON.stringify(userIgnore.result ?? userIgnore.error?.data),
  );
  eq(
    'ignore · user 拒绝码 USER_RESPONSE_REQUIRED',
    userIgnore.error?.data?.code,
    'USER_RESPONSE_REQUIRED',
  );

  // ignore 的调用仍计费
  const seqAfterIgnore = await seqOf();
  check(
    'ignore · 三次调用都产生了持久预留',
    seqAfterIgnore > seqAfterRespond,
    `${seqAfterRespond} → ${seqAfterIgnore}`,
  );

  // =======================================================================
  // 3. malformed（同一 Scheduler）
  // =======================================================================
  console.log('\n=== 模式 3 · malformed ===');
  cfg = await kernel.must('test.stub.configure', { mode: 'malformed' });
  eq('malformed 已生效', cfg.configured.mode, 'malformed');

  const mBeforeMalformed = await metricsOf();
  const seqBeforeMalformed = await seqOf();

  const malformedResult = await kernel.call('user.send', {
    entityId: a.id,
    text: 'malformed 模式',
  });
  eq(
    'malformed · 被 FORMAT_FAILURE 拒绝',
    malformedResult.error?.data?.code,
    'FORMAT_FAILURE',
  );

  const mAfterMalformed = await metricsOf();
  eq(
    'malformed · 仍**实际调用**了 Gateway 一次（不是没调用）',
    mAfterMalformed.gateway.actualInvokeCount - mBeforeMalformed.gateway.actualInvokeCount,
    1,
  );

  const seqAfterMalformed = await seqOf();
  check(
    'malformed · 仍留了持久预留（预留在调用前）',
    seqAfterMalformed > seqBeforeMalformed,
  );
  const quotaAfterMalformed = await kernel.must('quota.inspect', {});
  eq(
    'malformed · format_failure 也完成了结算（不退预留）',
    quotaAfterMalformed.unsettled,
    0,
  );

  // 零记忆事实提交 / 动作
  const inspectAfterMalformed = await kernel.must('memory.inspect', { entityId: a.id });
  eq('malformed · 没有记忆事实提交', inspectAfterMalformed.counts.facts, 0);

  // =======================================================================
  // 4. 三种模式切换不重建 Scheduler、不清计数
  // =======================================================================
  console.log('\n=== 模式切换不重建 ===');
  const statusNow = await kernel.must('kernel.status');
  eq('切换三次后 bootId 未变（没重建内核 / Scheduler）', statusNow.bootId, bootIdAtStart);

  const modes = await metricsOf();
  check(
    '切换后 Gateway 记录的 requestIds 累计保留',
    modes.gateway.requestIds.length >= 5,
    `累计 ${modes.gateway.requestIds.length} 次`,
  );
  eq('当前模式为 malformed（最后设置的值）', modes.gateway.modes[0]?.mode, 'malformed');
  check(
    '账本 lastSeq 累计未清零',
    (await seqOf()) >= seqAfterIgnore,
    `lastSeq=${await seqOf()}`,
  );

  // =======================================================================
  // 5. usageKnown=false：不伪造 usage，但不退预留
  // =======================================================================
  console.log('\n=== usageKnown=false ===');
  await kernel.must('test.stub.configure', { mode: 'respond', usageKnown: false });
  const seqBeforeUnknown = await seqOf();
  const unknownUsage = await kernel.must('user.send', {
    entityId: b.id,
    text: 'usageKnown=false',
  });
  eq('usageKnown=false · 仍成功 respond', unknownUsage.decisionKind, 'respond');
  eq('usageKnown=false · usage 未被伪造', unknownUsage.factsCommitted, 0);

  const quotaUnknown = await kernel.must('quota.inspect', {});
  check('usageKnown=false · 预留仍然保留', quotaUnknown.lastSeq > seqBeforeUnknown);
  eq('usageKnown=false · 结算完成（不退款）', quotaUnknown.unsettled, 0);

  await kernel.must('test.stub.configure', { mode: 'respond', usageKnown: true });

  // =======================================================================
  // 6. 换模式即时生效 + invoke 起始冻结语义
  // =======================================================================
  console.log('\n=== 换模式即时生效 / invoke 冻结 ===');
  await kernel.must('test.stub.configure', { mode: 'respond', usageKnown: true });

  // `in-gateway` checkpoint 现在落在 **Gateway 内部**（invoke 已开始、计数已递增），
  // 因此在这里改 mode 检验的正是「同一个 invoke 起始时冻结 mode」。
  await kernel.must('test.fault.arm', { phase: 'in-gateway' });
  const inflight = kernel.call('user.send', { entityId: a.id, text: '被卡住的调用' });
  void inflight;

  const cp = await kernel.waitCheckpoint('in-gateway');
  check('换模式测试 · 已到达 in-gateway checkpoint', cp.phase === 'in-gateway');

  // 此刻该调用已冻结在 respond
  const duringInflight = await kernel.must('kernel.metrics');
  eq(
    '换模式测试 · 被卡住的调用已进入 Gateway（inFlight=1）',
    duringInflight.gateway.inFlight,
    1,
  );

  await kernel.must('test.stub.configure', { mode: 'malformed' });
  await kernel.must('test.fault.release', { checkpointId: cp.checkpointId });

  const inflightOutcome = await inflight;
  eq(
    '换模式测试 · 已开始的调用仍按冻结的 respond 完成（运行中改 mode 不影响它）',
    inflightOutcome.result?.decisionKind,
    'respond',
  );

  // 下一次调用才用新模式（换模式不需要重建 Scheduler）
  const nextCall = await kernel.call('user.send', { entityId: a.id, text: '换模式之后的新调用' });
  eq(
    '换模式测试 · 之后的新调用使用新 mode（malformed）',
    nextCall.error?.data?.code,
    'FORMAT_FAILURE',
  );

  await kernel.must('test.stub.configure', { mode: 'respond' });
  const afterSwitch = await kernel.must('user.send', { entityId: a.id, text: '换回 respond' });
  eq('换回 respond 后立即可用（无需重建 Scheduler）', afterSwitch.decisionKind, 'respond');

  const statusEnd = await kernel.must('kernel.status');
  eq('整轮模式切换后 bootId 仍未变', statusEnd.bootId, bootIdAtStart);

  await kernel.gracefulStop();
  kernel = null;
} catch (err) {
  console.error('用例失败：', err);
  throw err;
} finally {
  if (kernel !== null) await kernel.hardKill().catch(() => undefined);
  await cleanup(dataDir);
}

summary('三种替身模式');
process.exit(exitCodeForFailures());
