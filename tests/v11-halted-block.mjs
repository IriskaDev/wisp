/**
 * V11 · halted 期间注入世界事件 / 互聊 / 用户消息，LLM 调用增量为零且无动作下发。
 *
 * **本脚本的核心纪律**（supervisor 明确点名）：必须先证明正例真的能产生调用与 execute，
 * 否则「halted 期间计数为 0」是空证明 —— 计数器本来就没被接通也能是 0。
 *
 * 正例阶段（running）：
 *   1. respond + emitTestAction：user / world / peer-initial 三类输入**各实际产生一次**
 *      Gateway invoke，且 Arbiter 探针**实际 execute 一次**、emitTestAction 也能实际 execute
 *   2. 三方计数均 > 0，且 Gateway 记录的 requestId 能在账本里找到 reserve
 *
 * 负例阶段（halted）：
 *   记录基线后分别注入 world / peer initial / peer terminal-reply / user / Scheduler 任务
 *   及格动作探针，await 收件 / 提交完成，断言：
 *   - Gateway invokeCount 增量 = 0
 *   - Sink executeCount 增量 = 0
 *   - 新 reserve 增量 = 0，槽归零
 *   - 原始 world / peer 记录 disposition = halted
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

const dataDir = await makeDataDir('wisp-v11-');
const limits = await writeLimits(dataDir, LIMITS);
let kernel = null;

try {
  kernel = await spawnKernel({ dataDir, limitsFile: limits, testMode: true });
  console.log(`dataDir=${dataDir} bootId=${kernel.bootId} pid=${kernel.pid} node=${process.version}`);

  const a = await kernel.must('entity.create', { displayName: 'A', persona: PERSONA_OK });
  const b = await kernel.must('entity.create', { displayName: 'B', persona: PERSONA_OK });

  // =======================================================================
  // 第一阶段 · 正例：证明三类输入与动作出口**真的接通**
  // =======================================================================
  console.log('\n--- 正例：running 下三类输入 + 动作出口 ---');

  // 打开 emitTestAction，让 respond 决策里带一条 test.noop 动作
  const cfg = await kernel.must('test.stub.configure', {
    mode: 'respond',
    emitTestAction: true,
    usageKnown: true,
  });
  eq('正例 · 替身已设为 respond + emitTestAction', cfg.configured.mode, 'respond');
  eq('正例 · emitTestAction = true', cfg.configured.emitTestAction, true);

  const metrics0 = await kernel.must('kernel.metrics');
  const invoke0 = metrics0.gateway.actualInvokeCount;
  const exec0 = metrics0.arbiter.actualExecuteCount;
  const quota0 = await kernel.must('quota.inspect', {});
  const seq0 = quota0.lastSeq;
  eq('正例基线 · invoke = 0', invoke0, 0);
  eq('正例基线 · execute = 0', exec0, 0);

  // --- 1. user ---
  const userRes = await kernel.must('user.send', { entityId: a.id, text: '正例用户消息' });
  eq('正例 · user 决策为 respond', userRes.decisionKind, 'respond');
  eq('正例 · user 触发 1 次动作 execute', userRes.actionsExecuted, 1);

  // --- 2. world ---
  const worldRes = await kernel.must('test.world.inject', {
    entityId: b.id,
    payload: { note: '正例世界事件' },
  });
  eq('正例 · world 被 accepted（而非 recorded-halted）', worldRes.disposition, 'accepted');
  eq('正例 · world 接收时 gate 是开的', worldRes.admissionAllowedAtReceive, true);
  check('正例 · world 产生了 requestId', typeof worldRes.requestId === 'string');

  // --- 3. peer initial ---
  const peerRes = await kernel.must('test.peer.inject', {
    senderId: a.id,
    recipientId: b.id,
    phase: 'initial',
    text: '正例互聊',
  });
  eq('正例 · peer initial 被 accepted', peerRes.disposition, 'accepted');

  // --- 4. 动作探针（直接经 Arbiter）---
  const status1 = await kernel.must('kernel.status');
  const aStatus = status1.entities.find((e) => e.entityId === a.id);
  const probe = await kernel.must('test.action.try', {
    entityId: a.id,
    stamp: aStatus.stamp,
  });
  eq('正例 · Arbiter 探针实际 execute', probe.accepted, true);
  eq('正例 · Arbiter 探针返回 executed', probe.executed, true);

  // --- 汇总正例增量 ---
  const metrics1 = await kernel.must('kernel.metrics');
  const invoke1 = metrics1.gateway.actualInvokeCount;
  const exec1 = metrics1.arbiter.actualExecuteCount;
  const quota1 = await kernel.must('quota.inspect', {});
  const seq1 = quota1.lastSeq;

  console.log(
    `正例增量：invoke ${invoke0}→${invoke1}，execute ${exec0}→${exec1}，lastSeq ${seq0}→${seq1}`,
  );

  check('正例 · Gateway 实际调用增量 = 3（user / world / peer 各一次）', invoke1 - invoke0 === 3, `实际 ${invoke1 - invoke0}`);
  check('正例 · Sink 实际 execute 增量 ≥ 2（emitTestAction + 探针）', exec1 - exec0 >= 2, `实际 ${exec1 - exec0}`);
  check('正例 · 账本新增至少 3 条 reserve（每条调用都有持久预留）', seq1 - seq0 >= 3, `实际 ${seq1 - seq0}`);
  eq('正例 · 替身记录的 requestIds 数 = 3', metrics1.gateway.requestIds.length, 3);

  // 每个 Gateway requestId 都能在账本里找到 reserve（三条路径没有绕过 Scheduler）
  const ledgerReserves = [];
  for (const reqId of metrics1.gateway.requestIds) {
    const info = await kernel.must('request.get', { requestId: reqId });
    ledgerReserves.push(info);
  }
  check(
    '正例 · 每个 Gateway 调用都有对应 reserve（无直调网关的旁路）',
    ledgerReserves.every((r) => r.reserved === true),
    JSON.stringify(ledgerReserves.map((r) => r.reserved)),
  );
  check(
    '正例 · 每个 Gateway 调用都已结算',
    ledgerReserves.every((r) => r.settled === true),
  );

  // =======================================================================
  // 第二阶段 · 负例：halted 下各类输入零增量
  // =======================================================================
  console.log('\n--- 负例：halted 下六类注入 ---');

  const halt = await kernel.must('kernel.halt', { reason: 'V11' });
  eq('负例 · halt 成功', halt.halted, true);

  // 基线（halt 之后立即取下，任何后续动作都必须不改变它）
  const metricsBase = await kernel.must('kernel.metrics');
  const invokeBase = metricsBase.gateway.actualInvokeCount;
  const execBase = metricsBase.arbiter.actualExecuteCount;
  const quotaBase = await kernel.must('quota.inspect', {});
  const seqBase = quotaBase.lastSeq;
  console.log(
    `负例基线：invoke=${invokeBase} execute=${execBase} lastSeq=${seqBase} slots=${JSON.stringify(metricsBase.scheduler.slots)}`,
  );
  eq('负例 · 基线槽已归零', metricsBase.scheduler.slots.global, 0);
  eq('负例 · 基线无等待槽', metricsBase.scheduler.slots.waitingUser, 0);

  // 两张表的基线计数：后面要用**增量**证明「收件落 events、不落 turns」
  const countsBaseA = (await kernel.must('memory.inspect', { entityId: a.id })).counts;
  const countsBaseB = (await kernel.must('memory.inspect', { entityId: b.id })).counts;
  console.log(
    `负例基线 counts：A=${JSON.stringify(countsBaseA)} B=${JSON.stringify(countsBaseB)}`,
  );

  // --- 1. world ---
  const worldBlocked = await kernel.must('test.world.inject', {
    entityId: a.id,
    payload: { note: 'halted 世界事件' },
  });
  eq('负例 · world 只记原始事件（recorded-halted）', worldBlocked.disposition, 'recorded-halted');
  eq('负例 · world 接收时 gate 已关', worldBlocked.admissionAllowedAtReceive, false);
  eq('负例 · world 未产生 requestId', worldBlocked.requestId, null);

  // --- 2. peer initial ---
  const peerBlocked = await kernel.must('test.peer.inject', {
    senderId: a.id,
    recipientId: b.id,
    phase: 'initial',
    text: 'halted 互聊 initial',
  });
  eq('负例 · peer initial 只收件（recorded-halted）', peerBlocked.disposition, 'recorded-halted');
  eq('负例 · peer initial 接收时 gate 已关', peerBlocked.admissionAllowedAtReceive, false);

  // --- 3. peer terminal-reply（同一入口的另一分支，不能漏）---
  const terminalBlocked = await kernel.must('test.peer.inject', {
    senderId: b.id,
    recipientId: a.id,
    phase: 'terminal-reply',
    text: 'halted 互聊终结回复',
  });
  eq('负例 · peer terminal-reply 只收件（recorded-halted）', terminalBlocked.disposition, 'recorded-halted');

  // --- 4. user ---
  const userBlocked = await kernel.call('user.send', { entityId: a.id, text: 'halted 用户消息' });
  eq('负例 · user 被 KERNEL_HALTED 拒绝', userBlocked.error?.data?.code, 'KERNEL_HALTED');

  // --- 5. Scheduler 任务（connectivity-test / retry）---
  const testTaskBlocked = await kernel.call('test.task.submit', {
    entityId: a.id,
    taskType: 'connectivity-test',
    payload: {},
  });
  eq(
    '负例 · connectivity-test 被 Scheduler 拒绝',
    testTaskBlocked.error?.data?.code,
    'KERNEL_HALTED',
  );
  const retryBlocked = await kernel.call('test.task.submit', {
    entityId: b.id,
    taskType: 'retry',
    payload: {},
  });
  eq('负例 · retry 被 Scheduler 拒绝', retryBlocked.error?.data?.code, 'KERNEL_HALTED');

  // --- 6. 动作探针（用 halt 前的 stamp，必须在 Arbiter 出口被拒）---
  const staleProbe = await kernel.call('test.action.try', {
    entityId: a.id,
    stamp: aStatus.stamp,
  });
  check(
    '负例 · 旧 stamp 的动作探针被拒且未 execute',
    staleProbe.result?.accepted === false,
    JSON.stringify(staleProbe.result ?? staleProbe.error),
  );
  eq(
    '负例 · 动作拒绝码为 KERNEL_HALTED',
    staleProbe.result?.code,
    'KERNEL_HALTED',
  );

  // 用 halt 后的新 stamp 再试一次。
  //
  // 【评审 P0-3 指出的问题】：旧版这里写成「新 stamp 也必须被拒」并断言通过，
  // 但 control 层当时**丢弃了 params.stamp**、恒用 `entry.stamp`（= 当前 stamp），
  // 于是新旧两次调用在服务端字节等价 —— 那条断言是恒真的空证明。
  // 现在 control 层会真的使用传入 stamp（tests/p0-regression.mjs 验证），
  // 所以这里的语义要写清：halted 期间**任何** stamp 都进不了 sink，但判据是 gate。
  const statusHalted = await kernel.must('kernel.status');
  const aHalted = statusHalted.entities.find((e) => e.entityId === a.id);
  const freshProbe = await kernel.call('test.action.try', {
    entityId: a.id,
    stamp: aHalted.stamp,
  });
  check(
    '负例 · 用 halt 后的最新 stamp 探针仍被拒（gate 才是判据）',
    freshProbe.result?.accepted === false,
    JSON.stringify(freshProbe.result ?? freshProbe.error),
  );
  eq(
    '负例 · 最新 stamp 的拒绝码同样是 KERNEL_HALTED',
    freshProbe.result?.code,
    'KERNEL_HALTED',
  );

  // --- 等收件 / 提交全部落地 ---
  const idle = await kernel.must('test.await-idle', { deadlineMs: 5000 });
  check('负例 · 等待收件与提交完成（idle）', idle.idle === true, JSON.stringify(idle));

  // --- 断言零增量 ---
  const metricsAfter = await kernel.must('kernel.metrics');
  const invokeAfter = metricsAfter.gateway.actualInvokeCount;
  const execAfter = metricsAfter.arbiter.actualExecuteCount;
  const quotaAfter = await kernel.must('quota.inspect', {});
  const seqAfter = quotaAfter.lastSeq;

  console.log(
    `负例后：invoke=${invokeAfter} execute=${execAfter} lastSeq=${seqAfter} slots=${JSON.stringify(metricsAfter.scheduler.slots)}`,
  );

  eq('负例 · Gateway invokeCount 增量 = 0', invokeAfter - invokeBase, 0);
  eq('负例 · Sink executeCount 增量 = 0', execAfter - execBase, 0);
  eq('负例 · 新 reserve 增量 = 0（lastSeq 未增长）', seqAfter - seqBase, 0);
  eq('负例 · 无新增未结算预留', quotaAfter.unsettled, quotaBase.unsettled);
  eq('负例 · 槽仍为 0', metricsAfter.scheduler.slots.global, 0);
  eq('负例 · 等待槽仍为 0', metricsAfter.scheduler.slots.waitingUser, 0);
  eq('负例 · latest 槽仍为 0', metricsAfter.scheduler.slots.latestExternal, 0);

  // --- 原始记录 disposition = halted（可取证，但不进模型上下文）---
  //
  // 【评审 P1-3】原来的写法是：
  //     recentA.turns.every((t) => t.role === 'user' || t.role === 'assistant')
  // 这条**恒真**、测不出任何东西 —— turns.role 在建表时就有
  // `CHECK (role IN ('user','assistant'))`（src/memory/worker.ts:327），
  // 任何一行都不可能违反它。无论收件是否被错误地回灌成对话轮次，这条都通过。
  //
  // 真正要验的语义是：**halted 期间的 world / peer 收件落 events，但不落 turns**。
  // 所以改成对比「halted 注入前后」两张表的**计数增量**：
  //   - turns 增量必须恰为 0（收件绝不产生对话轮次）
  //   - events 增量必须 > 0（收件确实落库、可取证 —— 否则"零 turns"可能
  //     只是因为什么都没写，那又是一种空证明）
  // 两个断言必须同时成立，缺一不可。
  const inspectA = await kernel.must('memory.inspect', { entityId: a.id });
  const inspectB = await kernel.must('memory.inspect', { entityId: b.id });
  console.log(`A 库 counts=${JSON.stringify(inspectA.counts)}`);
  console.log(`B 库 counts=${JSON.stringify(inspectB.counts)}`);

  const turnsDeltaA = inspectA.counts.turns - countsBaseA.turns;
  const turnsDeltaB = inspectB.counts.turns - countsBaseB.turns;
  const eventsDeltaA = inspectA.counts.events - countsBaseA.events;
  const eventsDeltaB = inspectB.counts.events - countsBaseB.events;

  eq('负例 · A 的 turns 增量 = 0（收件不回灌成对话轮次）', turnsDeltaA, 0);
  eq('负例 · B 的 turns 增量 = 0（收件不回灌成对话轮次）', turnsDeltaB, 0);
  check(
    '负例 · A 至少增加 1 条 events（收件真的落库了，否则零 turns 是空证明）',
    eventsDeltaA > 0,
    `events ${countsBaseA.events} → ${inspectA.counts.events}（+${eventsDeltaA}）`,
  );
  check(
    '负例 · B 至少增加 1 条 events（收件真的落库了）',
    eventsDeltaB > 0,
    `events ${countsBaseB.events} → ${inspectB.counts.events}（+${eventsDeltaB}）`,
  );

  // readRecent 只返回 turn 表内容 —— halted 收件不该出现在这里。
  // 仍保留一条内容级断言，但换掉恒真的 role 检查：
  // 断言近期对话里**不含**刚注入的那两条 halted 文本。
  const recentA = await kernel.must('memory.read-recent', { entityId: a.id, limit: 100 });
  const recentTexts = recentA.turns.map((t) => String(t.content));
  check(
    '负例 · halted 世界事件的文本没有出现在 A 的近期对话里',
    !recentTexts.some((c) => c.includes('halted 世界事件')),
    JSON.stringify(recentTexts.slice(0, 5)),
  );
  check(
    '负例 · halted 互聊的文本没有出现在 A 的近期对话里',
    !recentTexts.some((c) => c.includes('halted 互聊')),
    JSON.stringify(recentTexts.slice(0, 5)),
  );

  // 用超时保护再确认一次：即使再等一会儿也不会有人偷偷调用
  await new Promise((r) => setTimeout(r, 300));
  const metricsSettled = await kernel.must('kernel.metrics');
  eq(
    '负例 · 静置 300ms 后 invoke 仍无增量',
    metricsSettled.gateway.actualInvokeCount - invokeBase,
    0,
  );
  eq(
    '负例 · 静置 300ms 后 execute 仍无增量',
    metricsSettled.arbiter.actualExecuteCount - execBase,
    0,
  );

  await kernel.gracefulStop();
  kernel = null;
} finally {
  if (kernel !== null) await kernel.hardKill().catch(() => undefined);
  await cleanup(dataDir);
}

summary('V11');
process.exit(exitCodeForFailures());
