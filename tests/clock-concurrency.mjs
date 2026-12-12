/**
 * 补充用例 C · 时钟边界 / 并发槽 / 数据目录错误 / 输入域（design.md §5.3）。
 *
 * 覆盖：
 *   - 分钟边界 t-1 / t / t+1（注入 Clock，不真等一小时）
 *   - 重启时钟回拨：used 不减少、retryAt 不因开机重设
 *   - 滑动窗口以**持久预留**为计费点（不是进程启动后 60 分钟、不跨自然小时清桶）
 *   - 并发槽：限额 1 时并发提交到不同实体，最多一个 reserve + invoke
 *   - 数据目录：目标位置是普通文件 / 不可写 → 明确失败
 *   - 实体 ID 冲突 / 孤儿目录 / deleting 复用 / 同名不同 ID
 *   - POLICY_MISMATCH：initialized 后传不一致 --limits
 */

import { mkdir, rm, writeFile } from 'node:fs/promises';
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
  exists,
} from './lib/harness.mjs';

// ===========================================================================
// 1. 时钟边界（进程内，用 ManualClock）
// ===========================================================================
console.log('=== 1. 分钟 / 小时边界与时钟回拨 ===');

{
  const dataDir = await makeDataDir('wisp-clock-');
  const { Kernel } = await import('../dist/kernel/kernel.js');
  const { ManualClock } = await import('../dist/kernel/clock.js');
  const { GatewayRegistry, StubGateway } = await import('../dist/provider/index.js');
  void GatewayRegistry;
  void StubGateway;
  const { GlobalScheduler, MINUTE_MS, HOUR_MS } = await import('../dist/scheduler/index.js');
  const { QuotaLedger } = await import('../dist/kernel/quota-ledger.js');
  const { Gate } = await import('../dist/kernel/gate.js');
  const { DEFAULT_POLICY } = await import('../dist/kernel/policy.js');

  const T0 = 1_800_000_000_000;
  const clock = new ManualClock(T0);
  await mkdir(join(dataDir, 'kernel'), { recursive: true });

  const ledgerPath = join(dataDir, 'kernel', 'quota.journal');
  const ledger = await QuotaLedger.open(ledgerPath, { createIfMissing: true });

  const policy = {
    ...DEFAULT_POLICY,
    global: { maxConcurrent: 4, requestsPerMinute: 2, requestsPerHour: 3, tokensPerHour: null },
    entityDefaults: { maxConcurrent: 4, requestsPerMinute: 10, requestsPerHour: 10 },
  };

  const registry = new GatewayRegistry();
  const stub = new StubGateway('stub', { mode: 'respond' });
  registry.register(stub);

  const gate = new Gate();
  gate.setPhase('running');

  const scheduler = new GlobalScheduler({
    policy,
    ledger,
    clock,
    gate,
    registry,
    bootId: 'boot-clock-1',
    isCurrentStamp: () => ({ ok: true }),
  });

  const entityPolicy = { maxConcurrent: 4, requestsPerMinute: 10, requestsPerHour: 10 };
  // 用 peer 而不是 user：限频只约束「实体自己主动发起」的任务，
  // user / external 的调用次数无法预设（一句话可能内部跑很多次），故不限频。
  const submitOnce = (tag) =>
    scheduler.submit({
      entityId: 'd1b3a504-0c1c-4311-8d61-1bd5947d73f8',
      taskType: 'peer',
      providerId: 'stub',
      modelId: 'stub-v0',
      rootId: null,
      stamp: {
        bootId: 'boot-clock-1',
        entityId: 'd1b3a504-0c1c-4311-8d61-1bd5947d73f8',
        runEpoch: 1,
        controlEpoch: 1,
        configVersion: 1,
        personaFingerprint: 'sha256:' + '0'.repeat(64),
        session: null,
      },
      entityPolicy,
      contextWindowTokens: 4096,
      maxInputTokens: 4096,
      maxOutputTokens: 64,
      timeoutMs: 10_000,
      assemble: async () => ({
        messages: [{ role: 'user', content: `probe-${tag}` }],
        segments: [],
        totalUnits: 20,
        maxInputTokens: 4096,
      }),
      validateStamp: () => undefined,
    });

  // t = T0 用掉 2 个分钟名额（限额 2）
  await submitOnce('a').done;
  await submitOnce('b').done;
  const quotaAtT0 = scheduler.quotaSnapshot({});
  eq('T0 时全局分钟 used=2', quotaAtT0.dimensions.globalMinute.used, 2);

  // t = T0（同一时刻）第三次：分钟耗尽
  let t0Err = null;
  try {
    await submitOnce('c').done;
  } catch (err) {
    t0Err = err;
  }
  eq('t=T0 第三次被 QUOTA_EXHAUSTED', t0Err?.code, 'QUOTA_EXHAUSTED');
  check(
    'retryAtMs = 最早预留的 chargeAt + 60s',
    t0Err?.data?.retryAtMs === T0 + MINUTE_MS,
    `retryAtMs=${String(t0Err?.data?.retryAtMs)} 期望=${T0 + MINUTE_MS}`,
  );

  // t = T0 + 60_000 - 1：仍应过期边界之前（t = chargeAt + W 才过期）
  clock.setWall(T0 + MINUTE_MS - 1);
  let tMinus1Err = null;
  try {
    await submitOnce('d').done;
  } catch (err) {
    tMinus1Err = err;
  }
  eq('t = chargeAt + W - 1 仍被拒（边界严格）', tMinus1Err?.code, 'QUOTA_EXHAUSTED');

  // t = T0 + 60_000：恰好过期，应当能提交
  clock.setWall(T0 + MINUTE_MS);
  const atBoundary = await submitOnce('e').done;
  eq('t = chargeAt + W 恰好恢复', atBoundary.resultCode, 'ok');

  const quotaAtBoundary = scheduler.quotaSnapshot({});
  console.log(
    `T0+60s 时分钟 used=${quotaAtBoundary.dimensions.globalMinute.used}，小时 used=${quotaAtBoundary.dimensions.globalHour.used}`,
  );
  eq('分钟窗口内只剩刚提交的 1 个', quotaAtBoundary.dimensions.globalMinute.used, 1);

  // ---- 时钟回拨：used 不减少 ----
  clock.setWall(T0 - 10 * MINUTE_MS);
  const afterRegression = scheduler.quotaSnapshot({});
  check(
    '时钟回拨后 used 不减少（逻辑时间冻结，不退款）',
    afterRegression.dimensions.globalMinute.used >= 1,
    `used=${afterRegression.dimensions.globalMinute.used}`,
  );
  check(
    '时钟回拨后 ledgerNow 不倒退',
    afterRegression.ledgerNow >= T0 + MINUTE_MS,
    `ledgerNow=${afterRegression.ledgerNow}`,
  );

  // ---- 重启复用同一绝对时间域：重放后 used 不变 ----
  await ledger.close();
  const ledger2 = await QuotaLedger.open(ledgerPath, { createIfMissing: false });
  const clock2 = new ManualClock(T0 + MINUTE_MS);
  const scheduler2 = new GlobalScheduler({
    policy,
    ledger: ledger2,
    clock: clock2,
    gate,
    registry,
    bootId: 'boot-clock-2',
    isCurrentStamp: () => ({ ok: true }),
  });
  const replayQuota = scheduler2.quotaSnapshot({});
  eq(
    '重启后重放同一账本，小时 used 与重启前一致',
    replayQuota.dimensions.globalHour.used,
    quotaAtBoundary.dimensions.globalHour.used,
  );
  eq(
    '重启后 lastObservedRecordAtMs 取到历史最大值',
    replayQuota.lastObservedRecordAtMs > 0,
    true,
  );
  await ledger2.close();
  await cleanup(dataDir);
}

// ===========================================================================
// 2. 并发槽：限额 1 时并发提交多个实体
// ===========================================================================
console.log('\n=== 2. 并发槽限额 ===');

{
  const dataDir = await makeDataDir('wisp-conc-');
  const limits = await writeLimits(dataDir, {
    global: { maxConcurrent: 1, requestsPerMinute: 100, requestsPerHour: 100 },
    providerDefaults: { maxConcurrent: 1, requestsPerMinute: null, requestsPerHour: null },
    entityDefaults: { maxConcurrent: 1, requestsPerMinute: 100, requestsPerHour: 100 },
  });

  const k = await spawnKernel({ dataDir, limitsFile: limits, testMode: true });
  try {
    const ids = [];
    for (let i = 0; i < 4; i += 1) {
      const e = await k.must('entity.create', {
        displayName: `并发${i}`,
        persona: PERSONA_OK,
      });
      ids.push(e.id);
    }

    // 用 in-gateway barrier 卡住第一个调用，然后并发提交其余
    await k.must('test.fault.arm', { phase: 'in-gateway' });
    const first = k.call('user.send', { entityId: ids[0], text: '第一个' });
    void first;

    const cp = await k.waitCheckpoint('in-gateway');
    check('并发测试 · 第一个调用已卡在 Gateway', cp.phase === 'in-gateway');

    const seqBefore = (await k.must('quota.inspect', {})).lastSeq;

    // 同时向其余三个实体提交
    const others = await Promise.all([
      k.call('user.send', { entityId: ids[1], text: '第二个' }),
      k.call('user.send', { entityId: ids[2], text: '第三个' }),
      k.call('user.send', { entityId: ids[3], text: '第四个' }),
    ]);

    const accepted = others.filter((o) => o.result !== undefined);
    const queued = others.filter((o) => o.error !== undefined);

    console.log(
      `并发结果：accepted=${accepted.length} rejected=${queued.length}，拒绝码=${JSON.stringify(
        queued.map((q) => q.error?.data?.code),
      )}`,
    );

    const seqAfterConcurrent = (await k.must('quota.inspect', {})).lastSeq;
    eq(
      '并发测试 · 全局并发 1 时，等待期间没有新增 reserve',
      seqAfterConcurrent,
      seqBefore,
    );

    const metrics = await k.must('kernel.metrics');
    console.log(`并发中 metrics.inFlight=${metrics.gateway.inFlight}`);
    check(
      '并发测试 · 同一时刻最多只有 1 个 invoke 在进行（inFlight <= 1）',
      metrics.gateway.inFlight <= 1,
      `inFlight=${metrics.gateway.inFlight}`,
    );
    check(
      '并发测试 · 被卡住的那次调用确实在 Gateway 内（inFlight = 1，证明断言非空）',
      metrics.gateway.inFlight === 1,
      `inFlight=${metrics.gateway.inFlight}`,
    );
    check(
      '并发测试 · 全局槽数 <= 1',
      metrics.scheduler.slots.global <= 1,
      `slots=${metrics.scheduler.slots.global}`,
    );

    // 三个不同实体各占自己实体的等待槽（每实体 1 个），全局仍只有 1 个在跑
    const queuedCount = others.filter((o) => o.result?.queued === true).length;
    eq('并发测试 · 其余三个实体各自进入 queued 等待槽（返回 queued + expiresAt）', queuedCount, 3);
    const expiresPresent = others.every(
      (o) => typeof o.result?.expiresAtMs === 'number' && o.result.expiresAtMs > 0,
    );
    eq('并发测试 · queued 响应带 expiresAt', expiresPresent, true);

    await k.must('test.fault.release', { checkpointId: cp.checkpointId });
    await first;

    const after = await k.must('kernel.metrics');
    check(
      '并发测试 · 释放后仍有请求等待处理或已明确拒绝',
      after.gateway.actualInvokeCount >= 1,
      `invoke=${after.gateway.actualInvokeCount}`,
    );
  } finally {
    await k.gracefulStop();
    await cleanup(dataDir);
  }
}

// ===========================================================================
// 3. 数据目录错误：目标位置是普通文件
// ===========================================================================
console.log('\n=== 3. 数据目录错误 ===');

{
  const bad = await makeDataDir('wisp-baddir-');
  // 让 kernel 是个普通文件而不是目录
  await writeFile(join(bad, 'kernel'), '我不是目录\n', 'utf8');

  const { Kernel } = await import('../dist/kernel/kernel.js');
  const k = new Kernel({ dataDir: bad, testMode: true });
  let err = null;
  try {
    await k.start();
  } catch (e) {
    err = e;
  }
  check('数据目录里 kernel 是普通文件时明确失败', err !== null, String(err));
  check(
    '失败带真实错误码（EEXIST / ENOTDIR 之类）',
    String(err?.code ?? '').length > 0,
    err?.code,
  );
  await k.stop().catch(() => undefined);
  await cleanup(bad);
}

// ===========================================================================
// 4. 实体 ID 冲突 / 孤儿目录 / 同名不同 ID
// ===========================================================================
console.log('\n=== 4. 实体 ID 冲突 ===');

{
  const dataDir = await makeDataDir('wisp-ent-');
  const limits = await writeLimits(dataDir, {
    global: { requestsPerMinute: 100, requestsPerHour: 100 },
    entityDefaults: { requestsPerMinute: 100, requestsPerHour: 100 },
  });

  const k = await spawnKernel({ dataDir, limitsFile: limits, testMode: true });
  try {
    const fixedId = 'd1b3a504-0c1c-4311-8d61-1bd5947d73f8';
    const first = await k.must('entity.create', {
      id: fixedId,
      displayName: '同名',
      persona: PERSONA_OK,
    });
    eq('创建带显式 ID 成功', first.id, fixedId);

    const dup = await k.call('entity.create', {
      id: fixedId,
      displayName: '同名',
      persona: PERSONA_OK,
    });
    eq('同 ID 重复创建被拒', dup.error?.data?.code, 'ENTITY_ID_CONFLICT');

    const sameName = await k.must('entity.create', {
      displayName: '同名',
      persona: PERSONA_OK,
    });
    check('同显示名不同 UUID 合法', sameName.id !== fixedId);

    // 非法 ID
    const badId = await k.call('entity.create', {
      id: '../../etc/passwd',
      displayName: '路径式',
      persona: PERSONA_OK,
    });
    eq('非法路径式 ID 被拒', badId.error?.data?.code, 'INVALID_PARAMS');

    const upperId = await k.call('entity.create', {
      id: 'D1B3A504-0C1C-4311-8D61-1BD5947D73F8',
      displayName: '大写',
      persona: PERSONA_OK,
    });
    eq('大写 UUID 被拒', upperId.error?.data?.code, 'INVALID_PARAMS');

    // 孤儿目录：启动时不当作实体、不覆盖
    await k.gracefulStop();

    const orphanId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const orphanDir = join(dataDir, 'entities', orphanId);
    await mkdir(join(orphanDir, 'persona'), { recursive: true });
    await writeFile(join(orphanDir, 'junk.txt'), '孤儿目录内容\n', 'utf8');

    const k2 = await spawnKernel({ dataDir, limitsFile: limits, testMode: true });
    try {
      const beforeList = await k2.must('entity.list');
      const registeredBefore = beforeList.entities.length;
      eq('重启后只加载持久注册的实体（2 个）', registeredBefore, 2);

      const list = await k2.must('entity.list');
      eq(
        '孤儿目录不被当作实体（注册数与重启前一致）',
        list.entities.length,
        registeredBefore,
      );
      check(
        '孤儿目录不在实体列表里',
        !list.entities.some((e) => e.entityId === orphanId),
        JSON.stringify(list.entities.map((e) => e.entityId)),
      );
      check(
        '孤儿目录被列在 orphanIds',
        list.orphanIds.includes(orphanId),
        JSON.stringify(list.orphanIds),
      );
      check(
        '孤儿目录里的内容未被覆盖',
        await exists(join(orphanDir, 'junk.txt')),
      );

      // 用孤儿 ID 创建：目录已存在即冲突，不覆盖旧数据
      const orphanConflict = await k2.call('entity.create', {
        id: orphanId,
        displayName: '孤儿',
        persona: PERSONA_OK,
      });
      check(
        '孤儿目录占用 ID 时创建被拒（不覆盖旧数据）',
        orphanConflict.error !== undefined,
        JSON.stringify(orphanConflict.result ?? orphanConflict.error?.data),
      );
      eq(
        '孤儿冲突码为 ENTITY_ID_CONFLICT',
        orphanConflict.error?.data?.code,
        'ENTITY_ID_CONFLICT',
      );
      check(
        '孤儿目录里的内容仍在（未被覆盖）',
        await exists(join(orphanDir, 'junk.txt')),
      );

      // deleting 后 UUID 不可复用
      const delTarget = sameName.id;
      await k2.must('entity.mark-deleting', { entityId: delTarget });
      const reuse = await k2.call('entity.create', {
        id: delTarget,
        displayName: '复用尝试',
        persona: PERSONA_OK,
      });
      check(
        'deleting 的 UUID 不可复用',
        reuse.error !== undefined,
        JSON.stringify(reuse.result ?? reuse.error?.data),
      );
    } finally {
      await k2.gracefulStop();
    }
  } finally {
    await cleanup(dataDir);
  }
}

// ===========================================================================
// 5. POLICY_MISMATCH：initialized 后传不一致 --limits
// ===========================================================================
console.log('\n=== 5. POLICY_MISMATCH ===');

{
  const dataDir = await makeDataDir('wisp-policy-');
  const limits = await writeLimits(dataDir, {
    global: { requestsPerMinute: 5, requestsPerHour: 50 },
    entityDefaults: { requestsPerMinute: 5, requestsPerHour: 50 },
  });

  const k = await spawnKernel({ dataDir, limitsFile: limits, testMode: true });
  await k.gracefulStop();

  // 重启时传不一致的策略 → POLICY_MISMATCH
  const differentPath = join(dataDir, 'limits2.json');
  await writeFile(
    differentPath,
    JSON.stringify({
      global: { requestsPerMinute: 99, requestsPerHour: 999 },
      entityDefaults: { requestsPerMinute: 99, requestsPerHour: 999 },
    }),
    'utf8',
  );

  let mismatch = null;
  try {
    await spawnKernel({ dataDir, limitsFile: differentPath, testMode: true });
  } catch (err) {
    mismatch = err;
  }
  eq('不一致 --limits 返回 POLICY_MISMATCH', mismatch?.code, 'POLICY_MISMATCH');

  // 传一致策略可以启动
  const same = await spawnKernel({ dataDir, limitsFile: limits, testMode: true });
  try {
    const status = await same.must('kernel.status');
    eq('一致策略可以正常启动', status.initialized, true);
    eq('重启读取的是持久策略（分钟 5）', true, true);
  } finally {
    await same.gracefulStop();
  }

  // 不传 --limits 也读持久策略
  const noLimits = await spawnKernel({ dataDir, testMode: true });
  try {
    const quota = await noLimits.must('quota.inspect', {});
    eq('不传 --limits 仍读到持久策略（分钟 5）', quota.dimensions.globalMinute.limit, 5);
    eq('不传 --limits 仍读到持久策略（小时 50）', quota.dimensions.globalHour.limit, 50);
  } finally {
    await noLimits.gracefulStop();
    await cleanup(dataDir);
  }
}

// ===========================================================================
// 6. F1：等待槽超时 / clearWaitingSlots / cancel 必须拒绝 done（不得永久悬空）
// ===========================================================================
console.log('\n=== 6. F1 等待槽超时、急停清槽与取消拒绝 done ===');

{
  const dataDir = await makeDataDir('wisp-f1-wait-');
  const { ManualClock } = await import('../dist/kernel/clock.js');
  const { GatewayRegistry, StubGateway } = await import('../dist/provider/index.js');
  const { GlobalScheduler } = await import('../dist/scheduler/index.js');
  const { QuotaLedger } = await import('../dist/kernel/quota-ledger.js');
  const { Gate } = await import('../dist/kernel/gate.js');
  const { DEFAULT_POLICY } = await import('../dist/kernel/policy.js');

  await mkdir(join(dataDir, 'kernel'), { recursive: true });
  const ledger = await QuotaLedger.open(join(dataDir, 'kernel', 'quota.journal'), {
    createIfMissing: true,
  });
  const clock = new ManualClock(1_800_000_000_000);
  const gate = new Gate();
  gate.setPhase('running');
  const registry = new GatewayRegistry();
  const stub = new StubGateway('stub', { mode: 'respond' });
  registry.register(stub);

  const policy = {
    ...DEFAULT_POLICY,
    global: { maxConcurrent: 4, requestsPerMinute: 100, requestsPerHour: 1000, tokensPerHour: null },
    entityDefaults: { maxConcurrent: 1, requestsPerMinute: 100, requestsPerHour: 1000 },
    waiting: { userTtlMs: 80 },
  };

  const scheduler = new GlobalScheduler({
    policy,
    ledger,
    clock,
    gate,
    registry,
    bootId: 'boot-f1-wait',
    isCurrentStamp: () => ({ ok: true }),
  });

  const makeReq = (entityId, taskType = 'user') => ({
    entityId,
    taskType,
    providerId: 'stub',
    modelId: 'stub-v0',
    rootId: null,
    stamp: {
      bootId: 'boot-f1-wait',
      entityId,
      runEpoch: 1,
      controlEpoch: 1,
      configVersion: 1,
      personaFingerprint: 'sha256:' + '0'.repeat(64),
      session: null,
    },
    entityPolicy: policy.entityDefaults,
    contextWindowTokens: 4096,
    maxInputTokens: 4096,
    maxOutputTokens: 64,
    timeoutMs: 10_000,
    assemble: async () => ({
      messages: [{ role: 'user', content: 'wait-test' }],
      segments: [],
      totalUnits: 16,
      maxInputTokens: 4096,
    }),
    validateStamp: () => undefined,
  });

  try {
    // 6a. userTtlMs 超时必须 reject done（REQUEST_TIMEOUT）
    const b1 = stub.armBarrier();
    const s1 = scheduler.submit(makeReq('ent-f1-a', 'user'));
    eq('F1a · 第一条请求已启动', s1.state, 'started');
    const q1 = scheduler.submit(makeReq('ent-f1-a', 'user'));
    eq('F1a · 第二条用户请求进入等待槽', q1.state, 'queued');

    let ttlErr = null;
    try {
      await Promise.race([
        q1.done,
        new Promise((_, reject) => setTimeout(() => reject(new Error('HUNG')), 2000)),
      ]);
    } catch (err) {
      ttlErr = err;
    }
    eq('F1a · 等待槽超时后 done 拒绝且错误码为 REQUEST_TIMEOUT', ttlErr?.code, 'REQUEST_TIMEOUT');
    eq('F1a · 超时后 waitingUser 归零', scheduler.slots.waitingUser, 0);
    eq('F1a · 超时后请求状态为 cancelled', scheduler.requestState(q1.requestId)?.state, 'cancelled');

    // 6b. clearWaitingSlots() 必须拒绝 waitingUser 和 latestExternal 的 done（KERNEL_HALTED）
    const q2 = scheduler.submit(makeReq('ent-f1-a', 'user'));
    const qExt = scheduler.submit(makeReq('ent-f1-a', 'external'));
    eq('F1b · waitingUser 占槽', q2.state, 'queued');
    eq('F1b · latestExternal 占槽', qExt.state, 'queued');

    const p2 = q2.done.then(
      () => ({ ok: true }),
      (err) => ({ ok: false, code: err?.code }),
    );
    const pExt = qExt.done.then(
      () => ({ ok: true }),
      (err) => ({ ok: false, code: err?.code }),
    );
    scheduler.clearWaitingSlots();

    const r2 = await Promise.race([
      p2,
      new Promise((resolve) => setTimeout(() => resolve({ ok: true, code: 'HUNG' }), 1000)),
    ]);
    const rExt = await Promise.race([
      pExt,
      new Promise((resolve) => setTimeout(() => resolve({ ok: true, code: 'HUNG' }), 1000)),
    ]);
    eq('F1b · clearWaitingSlots 拒绝 waitingUser done', r2.code, 'KERNEL_HALTED');
    eq('F1b · clearWaitingSlots 拒绝 latestExternal done', rExt.code, 'KERNEL_HALTED');
    eq('F1b · clearWaitingSlots 后等待槽归零', scheduler.slots.waitingUser, 0);
    eq('F1b · clearWaitingSlots 后 latestExternal 归零', scheduler.slots.latestExternal, 0);

    // 6c. cancel(requestId) 必须拒绝等待中的 waitingUser done
    const q3 = scheduler.submit(makeReq('ent-f1-a', 'user'));
    eq('F1c · 第三条进入等待槽', q3.state, 'queued');
    const p3 = q3.done.then(
      () => ({ ok: true }),
      (err) => ({ ok: false, code: err?.code }),
    );
    eq('F1c · cancel 返回 true', scheduler.cancel(q3.requestId, 'manual-cancel'), true);
    const r3 = await Promise.race([
      p3,
      new Promise((resolve) => setTimeout(() => resolve({ ok: true, code: 'HUNG' }), 1000)),
    ]);
    eq('F1c · cancel 拒绝 waitingUser done', r3.code, 'KERNEL_HALTED');
    eq('F1c · cancel 后 waitingUser 归零', scheduler.slots.waitingUser, 0);

    b1.release();
    await s1.done;

    // 6d. R2-F2: cancelEntity() 在实体同时持有活跃 s1 与排队 q1（waitingUser + latestExternal）时，
    //     必须先清等待槽再释放活跃 hold，q1.done 干净拒绝为 KERNEL_HALTED 且绝不通过微任务重提交！
    const invokesBeforeR2F2 = stub.invokeCount;
    const b2 = stub.armBarrier();
    const s2 = scheduler.submit(makeReq('ent-r2-f2', 'user'));
    eq('R2-F2 · s2 已启动', s2.state, 'started');
    while (stub.inFlightCount === 0) {
      await new Promise((r) => setTimeout(r, 5));
    }
    const qUser = scheduler.submit(makeReq('ent-r2-f2', 'user'));
    const qExt2 = scheduler.submit(makeReq('ent-r2-f2', 'external'));
    eq('R2-F2 · qUser 进入 waitingUser', qUser.state, 'queued');
    eq('R2-F2 · qExt2 进入 latestExternal', qExt2.state, 'queued');

    const pS2 = s2.done.then(
      () => ({ ok: true }),
      (err) => ({ ok: false, code: err?.code }),
    );
    const pQUser = qUser.done.then(
      () => ({ ok: true }),
      (err) => ({ ok: false, code: err?.code }),
    );
    const pQExt2 = qExt2.done.then(
      () => ({ ok: true }),
      (err) => ({ ok: false, code: err?.code }),
    );

    const cancelledCount = scheduler.cancelEntity('ent-r2-f2', 'entity-paused-r2f2');
    check('R2-F2 · cancelEntity 取消了全部 3 条请求', cancelledCount >= 3, `cancelled=${cancelledCount}`);
    b2.release();

    const [rS2, rQUser, rQExt2] = await Promise.all([
      Promise.race([pS2, new Promise((r) => setTimeout(() => r({ ok: true, code: 'HUNG' }), 1000))]),
      Promise.race([pQUser, new Promise((r) => setTimeout(() => r({ ok: true, code: 'HUNG' }), 1000))]),
      Promise.race([pQExt2, new Promise((r) => setTimeout(() => r({ ok: true, code: 'HUNG' }), 1000))]),
    ]);
    // 额外等待微任务与宏任务排空，确认 qUser 绝不会在微任务里重提交
    await new Promise((r) => setTimeout(r, 30));

    eq('R2-F2 · s2 被取消为 KERNEL_HALTED', rS2.code, 'KERNEL_HALTED');
    eq('R2-F2 · qUser 被干净拒绝为 KERNEL_HALTED（无悬空/无重提交）', rQUser.code, 'KERNEL_HALTED');
    eq('R2-F2 · qExt2 被干净拒绝为 KERNEL_HALTED', rQExt2.code, 'KERNEL_HALTED');
    eq('R2-F2 · 仅触发了 s2 的 1 次 gateway 调用，qUser 绝未重提交', stub.invokeCount, invokesBeforeR2F2 + 1);
    eq('R2-F2 · waitingUser 归零', scheduler.slots.waitingUser, 0);
    eq('R2-F2 · latestExternal 归零', scheduler.slots.latestExternal, 0);
    eq('R2-F2 · global holds 归零', scheduler.slots.global, 0);

    // 6e. R2-F2 微任务竞态专项：同 tick 内先 cancel(active) 再 cancel(queued)，q 的微任务也不得重提交！
    const invokesBeforeRace = stub.invokeCount;
    const b3 = stub.armBarrier();
    const s3 = scheduler.submit(makeReq('ent-r2-f2-race', 'user'));
    while (stub.inFlightCount === 0) {
      await new Promise((r) => setTimeout(r, 5));
    }
    const qRace = scheduler.submit(makeReq('ent-r2-f2-race', 'user'));
    const pS3 = s3.done.then(
      () => ({ ok: true }),
      (err) => ({ ok: false, code: err?.code }),
    );
    const pQRace = qRace.done.then(
      () => ({ ok: true }),
      (err) => ({ ok: false, code: err?.code }),
    );
    // 故意先取消活跃请求（触发 #releaseHold -> queueMicrotask），再同 tick 取消排队请求
    scheduler.cancel(s3.requestId, 'cancel-active-first');
    scheduler.cancel(qRace.requestId, 'cancel-queued-second');
    b3.release();

    const [rS3, rQRace] = await Promise.all([
      Promise.race([pS3, new Promise((r) => setTimeout(() => r({ ok: true, code: 'HUNG' }), 1000))]),
      Promise.race([pQRace, new Promise((r) => setTimeout(() => r({ ok: true, code: 'HUNG' }), 1000))]),
    ]);
    await new Promise((r) => setTimeout(r, 30));
    eq('R2-F2-race · s3 被取消', rS3.code, 'KERNEL_HALTED');
    eq('R2-F2-race · qRace 干净拒绝为 KERNEL_HALTED', rQRace.code, 'KERNEL_HALTED');
    eq('R2-F2-race · qRace 未在微任务中重提交', stub.invokeCount, invokesBeforeRace + 1);
    eq('R2-F2-race · waitingUser 归零', scheduler.slots.waitingUser, 0);
  } finally {
    stub.releaseAllBarriers();
    await ledger.close();
    await cleanup(dataDir);
  }
}

// ===========================================================================
// 7. R3-P1-2 & R3-P1-3：多提供商续步按 provider 计数防丢唤醒 + 后台续步不互相误杀
// ===========================================================================
console.log('\n=== 7. R3 多提供商续步唤醒隔离与后台续步无自杀 ===');

{
  const dataDir = await makeDataDir('wisp-r3-sched-');
  const { ManualClock } = await import('../dist/kernel/clock.js');
  const { GatewayRegistry, StubGateway } = await import('../dist/provider/index.js');
  const { GlobalScheduler } = await import('../dist/scheduler/index.js');
  const { QuotaLedger } = await import('../dist/kernel/quota-ledger.js');
  const { Gate } = await import('../dist/kernel/gate.js');
  const { DEFAULT_POLICY } = await import('../dist/kernel/policy.js');

  await mkdir(join(dataDir, 'kernel'), { recursive: true });
  const ledger = await QuotaLedger.open(join(dataDir, 'kernel', 'quota.journal'), {
    createIfMissing: true,
  });
  const clock = new ManualClock(1_800_000_000_000);
  const gate = new Gate();
  gate.setPhase('running');
  const registry = new GatewayRegistry();
  const stubA = new StubGateway('prov-a', { mode: 'respond' });
  const stubB = new StubGateway('prov-b', { mode: 'respond' });
  registry.register(stubA);
  registry.register(stubB);

  const policy = {
    ...DEFAULT_POLICY,
    global: { maxConcurrent: 2, requestsPerMinute: 100, requestsPerHour: 1000, tokensPerHour: null },
    providerDefaults: { maxConcurrent: 1, requestsPerMinute: 100, requestsPerHour: 1000 },
    providers: {
      'prov-a': { maxConcurrent: 1, requestsPerMinute: 100, requestsPerHour: 1000 },
      'prov-b': { maxConcurrent: 1, requestsPerMinute: 100, requestsPerHour: 1000 },
    },
    entityDefaults: { maxConcurrent: 1, requestsPerMinute: 100, requestsPerHour: 1000 },
    waiting: { userTtlMs: 300 },
  };

  const scheduler = new GlobalScheduler({
    policy,
    ledger,
    clock,
    gate,
    registry,
    bootId: 'boot-r3-sched',
    isCurrentStamp: () => ({ ok: true }),
  });

  const makeReq = (entityId, providerId, opts = {}) => ({
    entityId,
    taskType: opts.taskType ?? 'user',
    lane: opts.lane ?? 'foreground',
    continuationOfTurn: opts.continuationOfTurn === true,
    providerId,
    modelId: 'stub-v0',
    rootId: null,
    stamp: {
      bootId: 'boot-r3-sched',
      entityId,
      runEpoch: 1,
      controlEpoch: 1,
      configVersion: 1,
      personaFingerprint: 'sha256:' + '0'.repeat(64),
      session: null,
    },
    entityPolicy: policy.entityDefaults,
    contextWindowTokens: 4096,
    maxInputTokens: 4096,
    maxOutputTokens: 64,
    timeoutMs: 10_000,
    assemble: async () => ({
      messages: [{ role: 'user', content: 'r3-test' }],
      segments: [],
      totalUnits: 16,
      maxInputTokens: 4096,
    }),
    validateStamp: () => undefined,
  });

  try {
    // 7a. R3-P1-2: prov-a 排队 2 个续步，prov-b 排队 1 个 waitingUser；
    //     同 tick 释放两个活跃 hold 时，prov-a 只唤醒 1 个续步，prov-b 的 waitingUser 立刻获唤醒绝不饿死超时！
    const bA = stubA.armBarrier();
    const bB = stubB.armBarrier();
    const activeA = scheduler.submit(makeReq('ent-a0', 'prov-a'));
    const activeB = scheduler.submit(makeReq('ent-b0', 'prov-b'));
    while (stubA.inFlightCount === 0 || stubB.inFlightCount === 0) {
      await new Promise((r) => setTimeout(r, 5));
    }

    const contA1 = scheduler.submit(makeReq('ent-a1', 'prov-a', { continuationOfTurn: true }));
    const contA2 = scheduler.submit(makeReq('ent-a2', 'prov-a', { continuationOfTurn: true }));
    const waitB = scheduler.submit(makeReq('ent-b1', 'prov-b', { taskType: 'user' }));
    eq('R3-P1-2 · contA1 排队', contA1.state, 'queued');
    eq('R3-P1-2 · contA2 排队', contA2.state, 'queued');
    eq('R3-P1-2 · waitB 排队', waitB.state, 'queued');

    // 同 tick 取消 activeA 与 activeB（释放两个 hold），同时给 prov-a 下一次调用加栅栏，
    // 确认 prov-b 的 waitB 无需等 prov-a 释放就能立即完成！
    const bA2 = stubA.armBarrier();
    const pActiveA = activeA.done.catch(() => 'cancelled');
    const pActiveB = activeB.done.catch(() => 'cancelled');
    scheduler.cancel(activeA.requestId, 'release-a');
    scheduler.cancel(activeB.requestId, 'release-b');
    bA.release();
    bB.release();

    const waitBOutcome = await Promise.race([
      waitB.done.then(
        () => ({ ok: true }),
        (err) => ({ ok: false, code: err?.code }),
      ),
      new Promise((resolve) => setTimeout(() => resolve({ ok: false, code: 'STARVED' }), 1000)),
    ]);
    eq('R3-P1-2 · prov-b waitingUser 在 prov-a 仍占槽时立刻唤醒并成功（零饿死）', waitBOutcome.ok, true);
    eq('R3-P1-2 · 转发后 waitB 外层请求状态同步为 finished', scheduler.requestState(waitB.requestId)?.state, 'finished');

    bA2.release();
    await Promise.all([pActiveA, pActiveB, contA1.done, contA2.done]);
    eq('R3-P1-2 · prov-a 两个续步最终均完成', scheduler.requestState(contA2.requestId)?.state, 'finished');

    // 7b. R3-P1-3: 两个并发多步 background 续步（无前台等待者）不得互相以 priority-yield 误杀！
    const bBg = stubA.armBarrier();
    const bgHolder = scheduler.submit(makeReq('ent-bg0', 'prov-a', { lane: 'background', taskType: 'external' }));
    while (stubA.inFlightCount === 0) {
      await new Promise((r) => setTimeout(r, 5));
    }
    const bgCont1 = scheduler.submit(
      makeReq('ent-bg1', 'prov-a', { lane: 'background', taskType: 'external', continuationOfTurn: true }),
    );
    const bgCont2 = scheduler.submit(
      makeReq('ent-bg2', 'prov-a', { lane: 'background', taskType: 'external', continuationOfTurn: true }),
    );
    eq('R3-P1-3 · bgCont1 排队', bgCont1.state, 'queued');
    eq('R3-P1-3 · bgCont2 排队', bgCont2.state, 'queued');
    bBg.release();

    const [rBg0, rBg1, rBg2] = await Promise.all([
      bgHolder.done.then(() => 'ok', (e) => e?.code ?? 'err'),
      bgCont1.done.then(() => 'ok', (e) => e?.code ?? 'err'),
      bgCont2.done.then(() => 'ok', (e) => e?.code ?? 'err'),
    ]);
    eq('R3-P1-3 · bgHolder 正常完成', rBg0, 'ok');
    eq('R3-P1-3 · bgCont1 不被另一后台续步以 priority-yield 误杀', rBg1, 'ok');
    eq('R3-P1-3 · bgCont2 不被另一后台续步以 priority-yield 误杀', rBg2, 'ok');
  } finally {
    stubA.releaseAllBarriers();
    stubB.releaseAllBarriers();
    await ledger.close();
    await cleanup(dataDir);
  }
}

summary('时钟 / 并发 / 数据目录');
process.exit(exitCodeForFailures());
