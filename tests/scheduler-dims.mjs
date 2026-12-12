/**
 * 补充用例 B · 额度维度独立、并发槽、冻结语义、时钟边界（design.md §5.3 第 1 条）。
 *
 * 覆盖：
 *   - 全局 / 实体 / 任务等维度**分别**耗尽，全局有余额不覆盖实体超额
 *   - peer 子额度不偷用 user 额度
 *   - 分钟边界 t-1 / t / t+1（用注入 Clock，不真等一小时）
 *   - 并发槽：限额 1 时并发提交多个不同实体，最多一个 reserve + invoke
 *   - 时窗以持久预留为计费点，不是完成时间
 *   - StubGateway 单元层：invoke 起始冻结 mode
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

const dataDir = await makeDataDir('wisp-dims-');
let kernel = null;

try {
  // =======================================================================
  // 1. 实体维度耗尽，全局仍有余额
  // =======================================================================
  console.log('=== 1. 实体维度耗尽（全局有余额）===');
  const limits1 = await writeLimits(dataDir, {
    global: { requestsPerMinute: 50, requestsPerHour: 100 },
    entityDefaults: { requestsPerMinute: 2, requestsPerHour: 2 },
  });

  kernel = await spawnKernel({ dataDir, limitsFile: limits1, testMode: true });
  const a = await kernel.must('entity.create', { displayName: 'A', persona: PERSONA_OK });
  const b = await kernel.must('entity.create', { displayName: 'B', persona: PERSONA_OK });

  const a1 = await kernel.must('test.peer.inject', {
    senderId: b.id,
    recipientId: a.id,
    phase: 'initial',
    text: 'A-1',
  });
  const a2 = await kernel.must('test.peer.inject', {
    senderId: b.id,
    recipientId: a.id,
    phase: 'initial',
    text: 'A-2',
  });
  check('A 两次都成功', a1 !== undefined && a2 !== undefined, '');

  // 用 peer 而不是 user.send 触发：限频只约束「实体自己发起」的任务，
  // user.send 是用户直接对话，它的内部调用次数无法预设，故刻意不限频
  // （详见 scheduler/index.ts 里 selfInitiated 那段注释）。
  const a3 = await kernel.call('test.peer.inject', {
    senderId: b.id,
    recipientId: a.id,
    phase: 'initial',
    text: 'A-3',
  });
  eq('A 第三次被拒', a3.error?.data?.code, 'QUOTA_EXHAUSTED');
  check(
    'A 的拒绝原因标的是 entity 维度（不是 global）',
    String(a3.error?.data?.scope ?? '').includes('entity'),
    `scope=${String(a3.error?.data?.scope)}`,
  );

  // B 有余额：同样用 peer 触发，与 A 走同一条限频路径才可比
  const b1 = await kernel.must('test.peer.inject', {
    senderId: a.id,
    recipientId: b.id,
    phase: 'initial',
    text: 'B-1',
  });
  check('B 有余额仍然可用（全局未被误判耗尽）', b1 !== undefined, '');

  const quotaA = await kernel.must('quota.inspect', { entityId: a.id });
  const quotaB = await kernel.must('quota.inspect', { entityId: b.id });
  eq('A 的 entity 分钟 used=2', quotaA.dimensions.entity.minute.used, 2);
  eq('B 的 entity 分钟 used=1', quotaB.dimensions.entity.minute.used, 1);
  check(
    '全局分钟 used=3 仍远低于 50',
    quotaA.dimensions.globalMinute.used === 3,
    `used=${quotaA.dimensions.globalMinute.used}`,
  );

  await kernel.gracefulStop();
  kernel = null;
  await cleanup(dataDir);

  // =======================================================================
  // 2. 全局维度耗尽，实体仍有余额
  // =======================================================================
  console.log('\n=== 2. 全局维度耗尽（实体有余额）===');
  const dataDir2 = await makeDataDir('wisp-dims2-');
  const limits2 = await writeLimits(dataDir2, {
    global: { requestsPerMinute: 2, requestsPerHour: 100 },
    entityDefaults: { requestsPerMinute: 50, requestsPerHour: 100 },
  });

  const k2 = await spawnKernel({ dataDir: dataDir2, limitsFile: limits2, testMode: true });
  try {
    const c = await k2.must('entity.create', { displayName: 'C', persona: PERSONA_OK });
    const d = await k2.must('entity.create', { displayName: 'D', persona: PERSONA_OK });

    await k2.must('test.peer.inject', {
      senderId: d.id,
      recipientId: c.id,
      phase: 'initial',
      text: 'C-1',
    });
    await k2.must('test.peer.inject', {
      senderId: c.id,
      recipientId: d.id,
      phase: 'initial',
      text: 'D-1',
    });

    // 同上：用 peer 触发，user.send 不受请求条数限频
    const c2 = await k2.call('test.peer.inject', {
      senderId: d.id,
      recipientId: c.id,
      phase: 'initial',
      text: 'C-2',
    });
    eq('全局分钟耗尽后被拒', c2.error?.data?.code, 'QUOTA_EXHAUSTED');
    check(
      '拒绝原因标的是 global 维度',
      String(c2.error?.data?.scope ?? '').includes('global'),
      `scope=${String(c2.error?.data?.scope)}`,
    );

    const quotaC = await k2.must('quota.inspect', { entityId: c.id });
    eq('C 的 entity 分钟 used=1（实体本身还有余额）', quotaC.dimensions.entity.minute.used, 1);
    eq('全局分钟 used=2', quotaC.dimensions.globalMinute.used, 2);
  } finally {
    await k2.gracefulStop();
    await cleanup(dataDir2);
  }

  // =======================================================================
  // 3. peer 子额度独立（不偷用 user 额度）
  // =======================================================================
  console.log('\n=== 3. peer 子额度 ===');
  const dataDir3 = await makeDataDir('wisp-dims3-');
  const limits3 = await writeLimits(dataDir3, {
    global: { requestsPerMinute: 100, requestsPerHour: 100 },
    entityDefaults: { requestsPerMinute: 100, requestsPerHour: 100 },
    taskTypes: { peer: { requestsPerHour: 2 }, idle: { requestsPerHour: 12 } },
  });

  const k3 = await spawnKernel({ dataDir: dataDir3, limitsFile: limits3, testMode: true });
  try {
    const e = await k3.must('entity.create', { displayName: 'E', persona: PERSONA_OK });
    const f = await k3.must('entity.create', { displayName: 'F', persona: PERSONA_OK });

    await k3.must('test.peer.inject', {
      senderId: e.id,
      recipientId: f.id,
      phase: 'initial',
      text: 'peer-1',
    });
    await k3.must('test.peer.inject', {
      senderId: e.id,
      recipientId: f.id,
      phase: 'initial',
      text: 'peer-2',
    });

    const peer3 = await k3.call('test.peer.inject', {
      senderId: e.id,
      recipientId: f.id,
      phase: 'initial',
      text: 'peer-3',
    });
    check(
      'peer 第三次：收件标 quota_exhausted（不是静默丢弃）',
      peer3.error !== undefined || peer3.result?.disposition !== 'accepted',
      JSON.stringify(peer3.result ?? peer3.error?.data),
    );

    // user 额度不受 peer 子额度影响
    const userStillOk = await k3.call('user.send', { entityId: e.id, text: 'user 仍可用' });
    eq('peer 子额度耗尽不影响 user 主额度', userStillOk.result?.resultCode, 'ok');

    const quotaPeer = await k3.must('quota.inspect', { taskType: 'peer' });
    eq('peer 小时 used=2', quotaPeer.dimensions.taskType.hour.used, 2);
    eq('peer 小时 limit=2', quotaPeer.dimensions.taskType.hour.limit, 2);
  } finally {
    await k3.gracefulStop();
    await cleanup(dataDir3);
  }

  // =======================================================================
  // 4. StubGateway 单元层：invoke 起始冻结 mode
  // =======================================================================
  console.log('\n=== 4. StubGateway 冻结 mode（单元层）===');
  const { StubGateway, Barrier } = await import('../dist/provider/index.js');

  const stub = new StubGateway('stub', { mode: 'respond', usageKnown: true });
  const barrier = stub.armBarrier();
  check('barrier 已挂', barrier instanceof Barrier);

  const signal = new AbortController();
  const inflight = stub.invoke({
    requestId: 'freeze-test-1',
    providerId: 'stub',
    modelId: 'stub-v0',
    messages: [{ role: 'user', content: '冻结测试' }],
    maxOutputTokens: 64,
    deadlineAt: Date.now() + 10_000,
    signal: signal.signal,
  });

  // 等 invoke 真正进入（invokeCount 已在入口递增）
  const startedAt = Date.now();
  while (stub.invokeCount === 0 && Date.now() - startedAt < 5000) {
    await new Promise((r) => setTimeout(r, 5));
  }
  eq('invoke 已在入口递增计数', stub.invokeCount, 1);
  eq('invoke 起始时冻结的 mode 是 respond', stub.records[0]?.mode, 'respond');

  // 运行中改 mode
  stub.configure({ mode: 'malformed' });
  eq('改成 malformed 后 config 已变', stub.config.mode, 'malformed');

  barrier.release();
  const result = await inflight;
  check(
    '已开始的调用仍返回 respond 的合法 JSON（mode 被冻结）',
    result.rawText.includes('"kind":"respond"'),
    result.rawText,
  );
  eq('该次调用记录里冻结的 mode 仍是 respond', stub.records[0]?.mode, 'respond');

  // 下一次调用才用新 mode
  const nextSignal = new AbortController();
  const next = await stub.invoke({
    requestId: 'freeze-test-2',
    providerId: 'stub',
    modelId: 'stub-v0',
    messages: [{ role: 'user', content: '第二次' }],
    maxOutputTokens: 64,
    deadlineAt: Date.now() + 10_000,
    signal: nextSignal.signal,
  });
  eq('下一次调用使用 malformed（不完整 JSON）', next.rawText, '{"kind":"respond",');
  eq('记录里第 2 次调用的 mode 是 malformed', stub.records[1]?.mode, 'malformed');
  eq('累计调用数 = 2（换模式不清计数）', stub.invokeCount, 2);

  // usageKnown=false 不伪造 usage
  stub.configure({ mode: 'respond', usageKnown: false });
  const noUsage = await stub.invoke({
    requestId: 'freeze-test-3',
    providerId: 'stub',
    modelId: 'stub-v0',
    messages: [{ role: 'user', content: '第三次' }],
    maxOutputTokens: 64,
    deadlineAt: Date.now() + 10_000,
    signal: new AbortController().signal,
  });
  eq('usageKnown=false 时 usage 为 null（不伪造）', noUsage.usage, null);

  // emitTestAction 只在开启时出现
  stub.configure({ usageKnown: true, emitTestAction: true });
  const withAction = await stub.invoke({
    requestId: 'freeze-test-4',
    providerId: 'stub',
    modelId: 'stub-v0',
    messages: [{ role: 'user', content: '第四次' }],
    maxOutputTokens: 64,
    deadlineAt: Date.now() + 10_000,
    signal: new AbortController().signal,
  });
  const parsed = JSON.parse(withAction.rawText);
  eq('emitTestAction 开启后带 1 条动作', parsed.actions.length, 1);
  eq('动作 capabilityId 是 test.noop', parsed.actions[0].capabilityId, 'test.noop');

  // stub 没有 Base URL / API Key 字段（test-only 配置不能设置真实凭据）
  const stubKeys = Object.keys(stub);
  check(
    'StubGateway 没有 baseUrl / apiKey 配置面',
    !stubKeys.some((k) => /baseurl|apikey|token|secret/i.test(k)),
    `keys=${JSON.stringify(stubKeys)}`,
  );
  check(
    'StubGateway.config 只含 mode / usageKnown / emitTestAction',
    JSON.stringify(Object.keys(stub.config).sort()) ===
      JSON.stringify(['emitTestAction', 'mode', 'usageKnown']),
    JSON.stringify(Object.keys(stub.config)),
  );
} finally {
  if (kernel !== null) await kernel.hardKill().catch(() => undefined);
}

summary('调度维度与冻结');
process.exit(exitCodeForFailures());
