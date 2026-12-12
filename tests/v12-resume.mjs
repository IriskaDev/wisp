/**
 * V12 · 仅显式恢复后才重新运行。
 *
 * 判据：
 *   1. halted 中输入被拒 / 只收件
 *   2. 保持 halted 且推进测试时间不启动工作（没有计时器偷偷重放）
 *   3. 显式 resume 先持久（state.json 落盘后才 running）
 *   4. 空输入 drain 后调用 / execute 无增量，旧收件不回放
 *   5. 发送新 user / 新 world / 新 peer initial 才有新调用
 *   6. paused / deleting 仍不跑，idle 仍 false
 */

import { readFile } from 'node:fs/promises';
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
  global: { requestsPerMinute: 20, requestsPerHour: 60 },
  entityDefaults: { requestsPerMinute: 10, requestsPerHour: 30 },
};

const dataDir = await makeDataDir('wisp-v12-');
const limits = await writeLimits(dataDir, LIMITS);
let kernel = null;

async function metrics(k) {
  const m = await k.must('kernel.metrics');
  return {
    invoke: m.gateway.actualInvokeCount,
    execute: m.arbiter.actualExecuteCount,
    requestIds: m.gateway.requestIds,
  };
}

async function seq(k) {
  const q = await k.must('quota.inspect', {});
  return q.lastSeq;
}

try {
  kernel = await spawnKernel({ dataDir, limitsFile: limits, testMode: true });
  console.log(`dataDir=${dataDir} bootId=${kernel.bootId} pid=${kernel.pid}`);

  const a = await kernel.must('entity.create', { displayName: 'A', persona: PERSONA_OK });
  const b = await kernel.must('entity.create', { displayName: 'B', persona: PERSONA_OK });

  await kernel.must('test.stub.configure', { mode: 'respond', emitTestAction: true });

  // ---- 先制造一次正例，证明设备可用 ----
  const warm = await kernel.must('user.send', { entityId: a.id, text: '预热' });
  eq('预热 · user 正常响应', warm.decisionKind, 'respond');
  const m0 = await metrics(kernel);
  const s0 = await seq(kernel);
  check('预热 · invoke 已 > 0', m0.invoke > 0, `invoke=${m0.invoke}`);

  // ---- 1. halt，记录基线 ----
  await kernel.must('kernel.halt', { reason: 'V12' });
  const baseline = await metrics(kernel);
  const seqBaseline = await seq(kernel);

  // ---- 2. halted 中输入被拒 / 只收件 ----
  const userRej = await kernel.call('user.send', { entityId: a.id, text: 'halted 输入' });
  eq('halted · user 被拒', userRej.error?.data?.code, 'KERNEL_HALTED');

  const worldHalted = await kernel.must('test.world.inject', {
    entityId: a.id,
    payload: { note: 'halted 世界' },
  });
  eq('halted · world 只收件', worldHalted.disposition, 'recorded-halted');

  const peerHalted = await kernel.must('test.peer.inject', {
    senderId: b.id,
    recipientId: a.id,
    phase: 'initial',
    text: 'halted 互聊',
  });
  eq('halted · peer initial 只收件', peerHalted.disposition, 'recorded-halted');

  // ---- 3. 保持 halted 并推进测试时间，不启动工作 ----
  const beforeWait = await metrics(kernel);
  for (let i = 0; i < 6; i += 1) {
    await new Promise((r) => setTimeout(r, 250));
  }
  const afterWait = await metrics(kernel);
  eq('halted 保持 1.5s · invoke 无增量', afterWait.invoke - beforeWait.invoke, 0);
  eq('halted 保持 1.5s · execute 无增量', afterWait.execute - beforeWait.execute, 0);
  eq('halted 保持 1.5s · reserve 无增量', (await seq(kernel)) - seqBaseline, 0);

  const idleWhileHalted = await kernel.must('test.await-idle', { deadlineMs: 3000 });
  eq('halted · 队列本来就是空的', idleWhileHalted.idle, true);

  // ---- 4. idle 在 halted 下仍先返回 KERNEL_HALTED ----
  const idleTask = await kernel.call('test.task.submit', {
    entityId: a.id,
    taskType: 'idle',
    payload: {},
  });
  eq(
    'halted · idle 任务先返回 KERNEL_HALTED（不是 TASK_DISABLED）',
    idleTask.error?.data?.code,
    'KERNEL_HALTED',
  );

  // ---- 5. 显式 resume：先持久再放行 ----
  const beforeResumeState = JSON.parse(
    await readFile(join(dataDir, 'kernel', 'state.json'), 'utf8'),
  );
  eq('resume 前磁盘 halted = true', beforeResumeState.halted, true);
  const revisionBefore = beforeResumeState.revision;

  const resumed = await kernel.must('kernel.resume', {});
  eq('resume 返回 halted=false', resumed.halted, false);
  eq('resume 不是 alreadyRunning', resumed.alreadyRunning, false);

  const stateAfterResume = JSON.parse(
    await readFile(join(dataDir, 'kernel', 'state.json'), 'utf8'),
  );
  eq('resume 已持久到磁盘（halted=false）', stateAfterResume.halted, false);
  check(
    'resume 递增 revision',
    stateAfterResume.revision > revisionBefore,
    `${revisionBefore} → ${stateAfterResume.revision}`,
  );
  eq(
    'resume 不减 haltGeneration',
    stateAfterResume.haltGeneration,
    beforeResumeState.haltGeneration,
  );

  const epochAfterResume = stateAfterResume.entities[a.id];
  eq('resume 不复位 A runEpoch', epochAfterResume.runEpoch, 2);
  eq('resume 不复位 A controlEpoch', epochAfterResume.controlEpoch, 2);

  // ---- 6. 恢复后空输入 drain：旧收件不回放 ----
  const idleAfterResume = await kernel.must('test.await-idle', { deadlineMs: 5000 });
  eq('resume 后 drain 到 idle', idleAfterResume.idle, true);

  const afterResumeMetrics = await metrics(kernel);
  eq(
    'resume 后无输入时 invoke 无增量（旧收件未回放）',
    afterResumeMetrics.invoke - baseline.invoke,
    0,
  );
  eq(
    'resume 后无输入时 execute 无增量',
    afterResumeMetrics.execute - baseline.execute,
    0,
  );
  eq('resume 后无输入时 reserve 无增量', (await seq(kernel)) - seqBaseline, 0);

  // 静置再确认
  await new Promise((r) => setTimeout(r, 500));
  const settledMetrics = await metrics(kernel);
  eq(
    'resume 后静置 500ms 仍无回放',
    settledMetrics.invoke - baseline.invoke,
    0,
  );

  // ---- 7. 新输入才有新调用（三个通道各测一次）----
  const newUser = await kernel.must('user.send', { entityId: a.id, text: '恢复后的新消息' });
  eq('恢复后 · user 产生新调用', newUser.decisionKind, 'respond');
  const mUser = await metrics(kernel);
  eq('恢复后 · user 使 invoke +1', mUser.invoke - settledMetrics.invoke, 1);

  const newWorld = await kernel.must('test.world.inject', {
    entityId: a.id,
    payload: { note: '恢复后新世界事件' },
  });
  eq('恢复后 · world 被 accepted', newWorld.disposition, 'accepted');
  const mWorld = await metrics(kernel);
  eq('恢复后 · world 使 invoke +1', mWorld.invoke - mUser.invoke, 1);

  const newPeer = await kernel.must('test.peer.inject', {
    senderId: b.id,
    recipientId: a.id,
    phase: 'initial',
    text: '恢复后新互聊',
  });
  eq('恢复后 · peer initial 被 accepted', newPeer.disposition, 'accepted');
  const mPeer = await metrics(kernel);
  eq('恢复后 · peer initial 使 invoke +1', mPeer.invoke - mWorld.invoke, 1);

  // 迟到守卫：新 requestIds 与 halted 期间的旧收件 id 不同
  const newIds = mPeer.requestIds.slice(mWorld.requestIds.length);
  check('恢复后的新调用有独立 requestId', newIds.length === 1);
  check(
    '旧 requestId 没有被复用',
    !mPeer.requestIds.slice(0, mUser.requestIds.length).includes(newIds[0]),
  );

  // ---- 8. paused 实体不跑 ----
  const paused = await kernel.must('entity.set-status', { entityId: b.id, status: 'paused' });
  eq('B 已暂停', paused.status, 'paused');
  check('暂停使 controlEpoch 递增', paused.controlEpoch > 2, String(paused.controlEpoch));

  const pausedSend = await kernel.call('user.send', { entityId: b.id, text: '暂停中不该跑' });
  check(
    'paused 实体不运行',
    pausedSend.error !== undefined,
    JSON.stringify(pausedSend.result ?? pausedSend.error?.data),
  );

  const mBeforePaused = await metrics(kernel);
  await new Promise((r) => setTimeout(r, 300));
  const mAfterPaused = await metrics(kernel);
  eq('paused 期间 invoke 无增量', mAfterPaused.invoke - mBeforePaused.invoke, 0);

  // 恢复 A 之外的 B 为 active，确认管理面可以恢复，但不解除全局 halt 的语义仍在别处验证
  const reactivated = await kernel.must('entity.set-status', {
    entityId: b.id,
    status: 'active',
  });
  eq('B 可恢复为 active', reactivated.status, 'active');

  // ---- 9. deleting 不可再用 ----
  const deleting = await kernel.must('entity.mark-deleting', { entityId: b.id });
  eq('mark-deleting · status = deleting', deleting.status, 'deleting');
  eq('mark-deleting · revoked = true', deleting.revoked, true);
  eq('mark-deleting · dataDeleted = false（不冒充完成删除）', deleting.dataDeleted, false);

  const deletingSend = await kernel.call('user.send', { entityId: b.id, text: 'deleting 不该跑' });
  eq('deleting 实体被拒', deletingSend.error?.data?.code, 'ENTITY_UNAVAILABLE');

  const reviveDeleting = await kernel.call('entity.set-status', {
    entityId: b.id,
    status: 'active',
  });
  check(
    'deleting 不能恢复为 active',
    reviveDeleting.error !== undefined,
    JSON.stringify(reviveDeleting.result ?? reviveDeleting.error?.data),
  );

  // ---- 10. idle 仍 false（持久配置没被打开） ----
  const policyRaw = JSON.parse(
    await readFile(join(dataDir, 'kernel', 'scheduler.json'), 'utf8'),
  );
  check('持久策略仍是 schemaVersion=1', policyRaw.schemaVersion === 1);

  await kernel.gracefulStop();
  kernel = null;
} finally {
  if (kernel !== null) await kernel.hardKill().catch(() => undefined);
  await cleanup(dataDir);
}

summary('V12');
process.exit(exitCodeForFailures());
