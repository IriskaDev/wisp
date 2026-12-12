/**
 * V2 · 急停后运行 epoch 全部递增（逐实体，不是聚合总数）。
 *
 * 判据（design.md §4.2 末段）：
 *   affectedIds.length = N
 *   逐 ID：runDelta = 1 且 controlDelta = 1
 *   sum(runDelta) = N、sum(controlDelta) = N
 *   不能把两种 epoch 相加得到 2N 再叫"运行增量"，也不能只断言总和而让 A+2 / B+0 通过。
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
  global: { requestsPerMinute: 20, requestsPerHour: 60 },
  entityDefaults: { requestsPerMinute: 10, requestsPerHour: 30 },
};

const dataDir = await makeDataDir('wisp-v2-');
const limits = await writeLimits(dataDir, LIMITS);
let kernel = null;

try {
  kernel = await spawnKernel({ dataDir, limitsFile: limits, testMode: true });
  console.log(`dataDir=${dataDir} bootId=${kernel.bootId} pid=${kernel.pid}`);

  // ---- 造 2 实体（V2 分母固定在 halt 前，不并发创建改变分母）----
  const a = await kernel.must('entity.create', {
    displayName: '实体A',
    persona: PERSONA_OK,
  });
  const b = await kernel.must('entity.create', {
    displayName: '实体B',
    persona: PERSONA_OK,
  });
  check('两个实体都是不同 UUID', a.id !== b.id);

  const before = await kernel.must('kernel.status');
  eq('status 前照：实体数 = 2', before.entities.length, 2);
  const beforeById = new Map(before.entities.map((e) => [e.entityId, e]));

  const aBefore = beforeById.get(a.id);
  const bBefore = beforeById.get(b.id);
  check('前照含实体 A', aBefore !== undefined);
  check('前照含实体 B', bBefore !== undefined);
  eq('A 初始 runEpoch=1', aBefore?.stamp.runEpoch, 1);
  eq('A 初始 controlEpoch=1', aBefore?.stamp.controlEpoch, 1);
  eq('B 初始 runEpoch=1', bBefore?.stamp.runEpoch, 1);
  eq('B 初始 controlEpoch=1', bBefore?.stamp.controlEpoch, 1);

  // ---- 急停 ----
  const halt = await kernel.must('kernel.halt', { reason: 'V2' });
  console.log(`halt ${JSON.stringify(halt)}`);

  eq('halt.halted = true', halt.halted, true);
  eq('halt.alreadyHalted = false', halt.alreadyHalted, false);
  eq('affectedIds 数 = 2', halt.affectedIds.length, 2);
  check(
    'affectedIds 恰好是两实体',
    halt.affectedIds.includes(a.id) && halt.affectedIds.includes(b.id),
  );

  // ---- 逐实体断言（关键：不能只看总和）----
  const aAfter = halt.entities.find((e) => e.entityId === a.id);
  const bAfter = halt.entities.find((e) => e.entityId === b.id);

  check('halt 明细含 A', aAfter !== undefined);
  check('halt 明细含 B', bAfter !== undefined);

  const aRunDelta = (aAfter?.after.runEpoch ?? 0) - (aAfter?.before.runEpoch ?? 0);
  const aControlDelta =
    (aAfter?.after.controlEpoch ?? 0) - (aAfter?.before.controlEpoch ?? 0);
  const bRunDelta = (bAfter?.after.runEpoch ?? 0) - (bAfter?.before.runEpoch ?? 0);
  const bControlDelta =
    (bAfter?.after.controlEpoch ?? 0) - (bAfter?.before.controlEpoch ?? 0);

  eq('A · runDelta = 1', aRunDelta, 1);
  eq('A · controlDelta = 1', aControlDelta, 1);
  eq('B · runDelta = 1', bRunDelta, 1);
  eq('B · controlDelta = 1', bControlDelta, 1);

  const sumRun = halt.entities.reduce(
    (sum, e) => sum + (e.after.runEpoch - e.before.runEpoch),
    0,
  );
  const sumControl = halt.entities.reduce(
    (sum, e) => sum + (e.after.controlEpoch - e.before.controlEpoch),
    0,
  );
  eq('sum(runDelta) = 2', sumRun, 2);
  eq('sum(controlDelta) = 2', sumControl, 2);

  // 反例守卫：两种 epoch 不能混加成 4
  check(
    '两种 epoch 不是混加得到的 2N（runDelta 与 controlDelta 分开统计）',
    sumRun === 2 && sumControl === 2,
  );

  // ---- 持久状态与内存状态一致 ----
  const after = await kernel.must('kernel.status');
  eq('status.halted = true', after.halted, true);
  const aNow = after.entities.find((e) => e.entityId === a.id);
  const bNow = after.entities.find((e) => e.entityId === b.id);
  eq('A 持久 runEpoch=2', aNow?.stamp.runEpoch, 2);
  eq('A 持久 controlEpoch=2', aNow?.stamp.controlEpoch, 2);
  eq('B 持久 runEpoch=2', bNow?.stamp.runEpoch, 2);
  eq('B 持久 controlEpoch=2', bNow?.stamp.controlEpoch, 2);
  check('revision 递增', after.revision > before.revision, `${before.revision} → ${after.revision}`);
  eq('haltGeneration = 1', after.haltGeneration, 1);

  // ---- 新 user 被拒 ----
  const userRejected = await kernel.call('user.send', { entityId: a.id, text: '急停后不该运行' });
  check(
    'halted 后新 user 被 KERNEL_HALTED 拒绝',
    userRejected.error?.data?.code === 'KERNEL_HALTED',
    JSON.stringify(userRejected.error ?? userRejected.result),
  );
  eq(
    '拒绝发生在 Actor 之前（JSON-RPC -32001）',
    userRejected.error?.code,
    -32001,
  );

  // ---- 直接 Scheduler submit 被拒 ----
  const schedulerRejected = await kernel.call('test.task.submit', {
    entityId: a.id,
    taskType: 'connectivity-test',
    payload: {},
  });
  check(
    'halted 后 test.task.submit（Scheduler 提交）同样被拒',
    schedulerRejected.error?.data?.code === 'KERNEL_HALTED',
    JSON.stringify(schedulerRejected.error ?? schedulerRejected.result),
  );

  // ---- 重复 halt 幂等（不重复增 epoch）----
  const halt2 = await kernel.must('kernel.halt', { reason: 'V2-again' });
  eq('第二次 halt · alreadyHalted = true', halt2.alreadyHalted, true);
  const after2 = await kernel.must('kernel.status');
  const aNow2 = after2.entities.find((e) => e.entityId === a.id);
  const bNow2 = after2.entities.find((e) => e.entityId === b.id);
  eq('A epoch 未被二次递增', aNow2?.stamp.runEpoch, 2);
  eq('B epoch 未被二次递增', bNow2?.stamp.runEpoch, 2);
  eq('haltGeneration 未重复递增', after2.haltGeneration, 1);

  await kernel.gracefulStop();
  kernel = null;
} finally {
  if (kernel !== null) await kernel.hardKill().catch(() => undefined);
  await cleanup(dataDir);
}

summary('V2');
process.exit(exitCodeForFailures());
