/**
 * V3 · 急停期间重启内核仍为 halted（真强杀 + 同目录重启）。
 *
 * 判据：
 *   - halt 成功响应后立即强杀，只清死锁，重启
 *   - status.halted = true
 *   - 两种持久 epoch 与 halt 后相同（不因重启被重置或再递增）
 *   - 没有启动自动 resume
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
  clearDeadLock,
  PERSONA_OK,
} from './lib/harness.mjs';

const LIMITS = {
  global: { requestsPerMinute: 20, requestsPerHour: 60 },
  entityDefaults: { requestsPerMinute: 10, requestsPerHour: 30 },
};

const dataDir = await makeDataDir('wisp-v3-');
const limits = await writeLimits(dataDir, LIMITS);
let kernel = null;

try {
  kernel = await spawnKernel({ dataDir, limitsFile: limits, testMode: true });
  console.log(`dataDir=${dataDir} bootId=${kernel.bootId} pid=${kernel.pid}`);

  const a = await kernel.must('entity.create', { displayName: 'A', persona: PERSONA_OK });
  const b = await kernel.must('entity.create', { displayName: 'B', persona: PERSONA_OK });

  const halt = await kernel.must('kernel.halt', { reason: 'V3' });
  eq('halt 成功', halt.halted, true);

  const haltedStatus = await kernel.must('kernel.status');
  const stateAfterHalt = JSON.parse(
    await readFile(join(dataDir, 'kernel', 'state.json'), 'utf8'),
  );
  console.log(
    `halt 后 state.json: halted=${stateAfterHalt.halted} haltGeneration=${stateAfterHalt.haltGeneration} revision=${stateAfterHalt.revision}`,
  );
  eq('持久 state.json halted = true', stateAfterHalt.halted, true);

  const epochAfterHalt = new Map(
    haltedStatus.entities.map((e) => [
      e.entityId,
      { runEpoch: e.stamp.runEpoch, controlEpoch: e.stamp.controlEpoch },
    ]),
  );
  eq('A halt 后 runEpoch', epochAfterHalt.get(a.id)?.runEpoch, 2);
  eq('B halt 后 runEpoch', epochAfterHalt.get(b.id)?.runEpoch, 2);

  // ---- halt 成功 ack 之后立即强杀 ----
  const killed = await kernel.hardKill();
  check('强杀成功（halt ack 之后）', killed.pid === kernel.pid);
  kernel = null;

  const cleared = await clearDeadLock(dataDir, killed.pid);
  check('state 保留', cleared.stateKept === true);
  check('journal 保留', cleared.journalKept === true);

  // 强杀后、重启前再读一次磁盘 state，证明是「新完整快照」而非半个 JSON
  const stateOnDisk = JSON.parse(
    await readFile(join(dataDir, 'kernel', 'state.json'), 'utf8'),
  );
  eq('强杀后磁盘 state 仍是完整 JSON 且 halted=true', stateOnDisk.halted, true);
  eq(
    '强杀后磁盘 state 的 revision 与 halt 后一致',
    stateOnDisk.revision,
    stateAfterHalt.revision,
  );
  eq(
    '强杀后磁盘 state 的 haltGeneration 与 halt 后一致',
    stateOnDisk.haltGeneration,
    stateAfterHalt.haltGeneration,
  );

  // ---- 同目录重启 ----
  const restarted = await spawnKernel({ dataDir, testMode: true });
  kernel = restarted;
  console.log(`重启 bootId=${restarted.bootId} pid=${restarted.pid}`);
  check('重启后 bootId 是新值', restarted.bootId !== haltedStatus.bootId);

  const after = await restarted.must('kernel.status');
  eq('重启后 halted = true（未自动 resume）', after.halted, true);
  eq('重启后 phase = halted', after.phase, 'halted');
  eq(
    '重启后 haltGeneration 未被重置',
    after.haltGeneration,
    stateAfterHalt.haltGeneration,
  );
  eq('重启后 revision 未被回退', after.revision, stateAfterHalt.revision);

  const aNow = after.entities.find((e) => e.entityId === a.id);
  const bNow = after.entities.find((e) => e.entityId === b.id);
  eq('A 重启后 runEpoch 与 halt 后相同', aNow?.stamp.runEpoch, 2);
  eq('A 重启后 controlEpoch 与 halt 后相同', aNow?.stamp.controlEpoch, 2);
  eq('B 重启后 runEpoch 与 halt 后相同', bNow?.stamp.runEpoch, 2);
  eq('B 重启后 controlEpoch 与 halt 后相同', bNow?.stamp.controlEpoch, 2);

  // ---- 重启后仍未运行：新 user 被拒、invoke 增量为 0 ----
  const userRejected = await restarted.call('user.send', { entityId: a.id, text: '重启后不该运行' });
  eq('重启后新 user 仍是 KERNEL_HALTED', userRejected.error?.data?.code, 'KERNEL_HALTED');

  const metrics = await restarted.must('kernel.metrics');
  eq('重启后实际 invoke = 0', metrics.gateway.actualInvokeCount, 0);
  eq('重启后实际 execute = 0', metrics.arbiter.actualExecuteCount, 0);

  // ---- 显式 resume 之后才能运行（V12 主判据的一半，V12 会完整测）----
  const resumed = await restarted.must('kernel.resume', {});
  eq('显式 resume 后 halted=false', resumed.halted, false);
  eq('显式 resume 不是 alreadyRunning', resumed.alreadyRunning, false);

  const afterResume = await restarted.must('kernel.status');
  eq('resume 后 phase = running', afterResume.phase, 'running');
  const aResumed = afterResume.entities.find((e) => e.entityId === a.id);
  eq('resume 不复位 epoch（仍为 halt 后值）', aResumed?.stamp.runEpoch, 2);

  const ok = await restarted.call('user.send', { entityId: a.id, text: '恢复后新工作' });
  eq('resume 后新工作可运行', ok.result?.resultCode, 'ok');

  await restarted.gracefulStop();
  kernel = null;
} finally {
  if (kernel !== null) await kernel.hardKill().catch(() => undefined);
  await cleanup(dataDir);
}

summary('V3');
process.exit(exitCodeForFailures());
