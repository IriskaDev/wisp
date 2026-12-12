/**
 * P0 回归用例（评审 P0-1 / P0-2 / P0-3）。
 *
 * 这三条是本轮**必须能红**的用例：修复前它们全部失败，修复后全部通过。
 * 红→绿两次输出都记在 `developer/verify-report.md`。
 *
 *   P0-1 账本重启后写偏移：干净重启 → 追加 reserve → 关闭 → 再打开，三条记录都在
 *   P0-2 journal 缺失：用满额度 → graceful stop → 删 journal → 启动必须 LEDGER_CORRUPT
 *   P0-3 动作探针 stamp：旧 runEpoch 的 stamp 必须被 Arbiter 的 isCurrentStamp 拒
 */

import { mkdtemp, rm, stat, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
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

const { QuotaLedger } = await import('../dist/kernel/quota-ledger.js');
const { Kernel } = await import('../dist/kernel/kernel.js');
const { ActionArbiter, TestActionSink } = await import('../dist/entity/arbiter.js');
const { Gate } = await import('../dist/kernel/gate.js');

function reserveInput(reqId, seq) {
  return {
    requestId: reqId,
    entityId: 'd1b3a504-0c1c-4311-8d61-1bd5947d73f8',
    providerId: 'stub',
    modelId: 'stub-v0',
    taskType: 'user',
    rootId: null,
    chargeAtMs: 1_800_000_000_000 + seq,
    recordAtMs: 1_800_000_000_000 + seq,
    reservedInputTokens: 10,
    reservedOutputTokens: 10,
    meter: 'approx-token-v1',
    configVersion: 1,
    personaFingerprint: 'sha256:' + '0'.repeat(64),
  };
}

// ===========================================================================
// P0-1 · 干净重启后写偏移必须落在文件末尾
// ===========================================================================
console.log('=== P0-1 · 账本干净重启后追加 ===');

{
  const dir = await mkdtemp(join(tmpdir(), 'wisp-p01-'));
  const path = join(dir, 'quota.journal');
  try {
    // --- 第 1 轮：写 2 条 ---
    let ledger = await QuotaLedger.open(path, { createIfMissing: true });
    await ledger.appendReserve(reserveInput('r1', 1));
    await ledger.appendReserve(reserveInput('r2', 2));
    const size1 = (await stat(path)).size;
    const snap1 = ledger.snapshot();
    eq('P0-1 · 第 1 轮 lastSeq = 2', snap1.lastSeq, 2);
    eq('P0-1 · 第 1 轮 reserves = 2', snap1.reserves.length, 2);
    await ledger.close();

    // --- 第 2 轮：干净重启（EOF 恰在完整帧之后，truncateTo === null）---
    ledger = await QuotaLedger.open(path, { createIfMissing: false });
    const snap2 = ledger.snapshot();
    eq('P0-1 · 干净重启后 lastSeq 恢复为 2', snap2.lastSeq, 2);
    eq('P0-1 · 干净重启后 reserves 恢复为 2', snap2.reserves.length, 2);
    eq('P0-1 · 干净重启没有残尾', snap2.truncatedTailBytes, 0);

    // 关键断言：重启后追加必须真的让文件变长（旧实现的文件长度会原地不动）
    await ledger.appendReserve(reserveInput('r3', 3));
    const size2 = (await stat(path)).size;
    check(
      'P0-1 · 重启后追加使文件增长（不是原地覆盖）',
      size2 > size1,
      `size ${size1} → ${size2}（增长 ${size2 - size1}）`,
    );
    eq('P0-1 · 重启后追加 lastSeq = 3', ledger.snapshot().lastSeq, 3);
    await ledger.close();

    // --- 第 3 轮：再打开，三条记录必须都在 ---
    // 缺陷存在时这里会抛 LEDGER_CORRUPT；用 try 包住，让用例报告成一条 FAIL
    // 而不是让整个脚本中断（否则后面的 P0-2 / P0-3 永远跑不到）。
    let reopened = null;
    let reopenError = null;
    try {
      reopened = await QuotaLedger.open(path, { createIfMissing: false });
    } catch (err) {
      reopenError = err;
    }
    check(
      'P0-1 · 再打开成功（账本未被覆盖破坏）',
      reopenError === null,
      reopenError === null ? '' : `${reopenError.code}: ${reopenError.message}`,
    );

    if (reopened !== null) {
      const snap3 = reopened.snapshot();
      eq('P0-1 · 再打开 lastSeq = 3', snap3.lastSeq, 3);
      eq('P0-1 · 再打开 reserves = 3（三条都在）', snap3.reserves.length, 3);
      eq(
        'P0-1 · 三条 reserve 的 requestId 顺序正确',
        snap3.reserves.map((r) => r.requestId).join(','),
        'r1,r2,r3',
      );
      eq(
        'P0-1 · 每条 seq 严格连续',
        snap3.reserves.map((r) => r.seq).join(','),
        '1,2,3',
      );
      await reopened.close();

      // --- 第 4 轮：再追加一次（证明不是只有第一次能对齐）---
      const again = await QuotaLedger.open(path, { createIfMissing: false });
      await again.appendReserve(reserveInput('r4', 4));
      await again.close();
      const final = await QuotaLedger.open(path, { createIfMissing: false });
      eq('P0-1 · 连续两轮追加后 lastSeq = 4', final.snapshot().lastSeq, 4);
      eq('P0-1 · 连续两轮追加后 reserves = 4', final.snapshot().reserves.length, 4);
      await final.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// ===========================================================================
// P0-1b · 残尾分支与干净分支都必须对齐（两条路径）
// ===========================================================================
console.log('\n=== P0-1b · 残尾分支后的写偏移 ===');

{
  const dir = await mkdtemp(join(tmpdir(), 'wisp-p01b-'));
  const path = join(dir, 'quota.journal');
  try {
    let ledger = await QuotaLedger.open(path, { createIfMissing: true });
    await ledger.appendReserve(reserveInput('r1', 1));
    const sizeGood = (await stat(path)).size;
    await ledger.close();

    // 手工追加一个物理不完整尾帧（长度字段说 100 字节，实际只给 5 字节）
    const { appendFile } = await import('node:fs/promises');
    const { writeFile: wf } = await import('node:fs/promises');
    await wf(path, await (await import('node:fs/promises')).readFile(path));
    await appendFile(path, Buffer.from([0, 0, 0, 100, 0x41, 0x42, 0x43, 0x44, 0x45]));

    ledger = await QuotaLedger.open(path, { createIfMissing: false });
    const snap = ledger.snapshot();
    check('P0-1b · 残尾被识别', snap.truncatedTailBytes > 0, `truncatedTailBytes=${snap.truncatedTailBytes}`);
    eq('P0-1b · 残尾截断后文件回到有效前缀长度', (await stat(path)).size, sizeGood);

    await ledger.appendReserve(reserveInput('r2', 2));
    check(
      'P0-1b · 截断后追加同样让文件变长',
      (await stat(path)).size > sizeGood,
      `size=${(await stat(path)).size}`,
    );
    await ledger.close();

    ledger = await QuotaLedger.open(path, { createIfMissing: false });
    eq('P0-1b · 再打开 reserves = 2', ledger.snapshot().reserves.length, 2);
    await ledger.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// ===========================================================================
// P0-2 · journal 缺失必须启动失败（不能静默重建成空账本）
// ===========================================================================
console.log('\n=== P0-2 · journal 缺失 ===');

{
  const dataDir = await makeDataDir('wisp-p02-');
  try {
    const limits = await writeLimits(dataDir, {
      global: { requestsPerMinute: 2, requestsPerHour: 2 },
      entityDefaults: { requestsPerMinute: 2, requestsPerHour: 2 },
    });

    // --- 第 1 轮：建实体、用满额度、正常 stop ---
    const k1 = new Kernel({ dataDir, testMode: true, limitsOverride: undefined });
    void limits;
    const k1b = await spawnKernel({ dataDir, limitsFile: limits, testMode: true });
    let entityId = null;
    try {
      const created = await k1b.must('entity.create', { displayName: 'P0-2', persona: PERSONA_OK });
      entityId = created.id;
      await k1b.must('user.send', { entityId, text: '第一条' });
      const quota = await k1b.must('quota.inspect', { entityId });
      eq('P0-2 · 轮1 全局分钟 used = 1', quota.dimensions.globalMinute.used, 1);
      check('P0-2 · 轮1 lastSeq > 0', quota.lastSeq > 0, `lastSeq=${quota.lastSeq}`);
      await k1b.gracefulStop();
    } finally {
      await k1b.hardKill().catch(() => undefined);
      void k1;
    }

    // --- 删掉 journal ---
    await unlink(join(dataDir, 'kernel', 'quota.journal'));
    check(
      'P0-2 · journal 已删除',
      await stat(join(dataDir, 'kernel', 'quota.journal')).then(
        () => false,
        () => true,
      ),
    );

    // --- 第 2 轮：启动必须失败 ---
    let startError = null;
    try {
      const k2 = await spawnKernel({ dataDir, testMode: true });
      startError = { unexpected: true, pid: k2.pid };
      await k2.hardKill().catch(() => undefined);
    } catch (err) {
      startError = { unexpected: false, code: err?.code, message: String(err?.message ?? err) };
    }
    eq('P0-2 · journal 缺失时启动失败', startError.unexpected, false);
    eq('P0-2 · 失败码为 LEDGER_CORRUPT', startError.code, 'LEDGER_CORRUPT');
    check(
      'P0-2 · 失败信息指出账本缺失',
      String(startError.message ?? '').includes('账本') ||
        String(startError.message ?? '').includes('journal'),
      startError.message,
    );

    // --- 启动失败后锁必须被释放（反序清理仍然生效）---
    check(
      'P0-2 · 启动失败后锁已释放',
      await stat(join(dataDir, 'kernel', 'kernel.lock')).then(
        () => false,
        () => true,
      ),
    );

    // --- state.json 仍在（没被顺手删掉）---
    const stateRaw = await (await import('node:fs/promises')).readFile(
      join(dataDir, 'kernel', 'state.json'),
      'utf8',
    );
    const state = JSON.parse(stateRaw);
    eq('P0-2 · state.json 仍是 initialized', state.initialized, true);
    check(
      'P0-2 · state 里实体还在（没有被静默丢弃）',
      Object.keys(state.entities).length === 1,
      `entities=${Object.keys(state.entities).length}`,
    );
  } finally {
    await cleanup(dataDir);
  }
}

// ===========================================================================
// P0-2b · 首次初始化仍可建 journal（不能把正常启动也堵死）
// ===========================================================================
console.log('\n=== P0-2b · 首次初始化仍可建 journal ===');

{
  const dataDir = await makeDataDir('wisp-p02b-');
  try {
    const k = await spawnKernel({ dataDir, testMode: true });
    try {
      const quota = await k.must('quota.inspect', {});
      eq('P0-2b · 首次启动 lastSeq = 0', quota.lastSeq, 0);
      const created = await k.must('entity.create', { displayName: 'A', persona: PERSONA_OK });
      await k.must('user.send', { entityId: created.id, text: '第一次' });
      const q2 = await k.must('quota.inspect', {});
      eq('P0-2b · 首次启动后可正常写入', q2.lastSeq, 2);
    } finally {
      await k.gracefulStop();
    }

    // 重启后仍可写（首次建的账本在第二次启动时是"已存在"）
    const k2 = await spawnKernel({ dataDir, testMode: true });
    try {
      const q = await k2.must('quota.inspect', {});
      eq('P0-2b · 重启后 lastSeq 保留 = 2', q.lastSeq, 2);
      eq('P0-2b · 重启后 used 保留 = 1', q.dimensions.globalMinute.used, 1);
    } finally {
      await k2.gracefulStop();
    }
  } finally {
    await cleanup(dataDir);
  }
}

// ===========================================================================
// P0-3 · 动作探针必须真的使用调用方传入的 stamp
// ===========================================================================
console.log('\n=== P0-3 · 动作探针 stamp ===');

{
  const dataDir = await makeDataDir('wisp-p03-');
  let kernel = null;
  try {
    kernel = await spawnKernel({ dataDir, testMode: true });
    const created = await kernel.must('entity.create', {
      displayName: 'P0-3',
      persona: PERSONA_OK,
    });
    const entityId = created.id;

    const status = await kernel.must('kernel.status');
    const current = status.entities.find((e) => e.entityId === entityId).stamp;
    console.log(`当前 stamp: runEpoch=${current.runEpoch} controlEpoch=${current.controlEpoch}`);

    // --- 正例：当前 stamp 必须真的 execute ---
    const good = await kernel.must('test.action.try', { entityId, stamp: current });
    eq('P0-3 · 当前 stamp 探针 accepted', good.accepted, true);
    eq('P0-3 · 当前 stamp 探针 executed', good.executed, true);

    const afterGood = await kernel.must('kernel.metrics');
    eq('P0-3 · 成功探针使 execute 计数 +1', afterGood.arbiter.actualExecuteCount, 1);

    // --- 负例 1：显式传入旧 runEpoch 的 stamp，必须被 isCurrentStamp 拒 ---
    const staleRun = { ...current, runEpoch: current.runEpoch - 1 };
    const staleResult = await kernel.must('test.action.try', { entityId, stamp: staleRun });
    eq('P0-3 · 旧 runEpoch 的 stamp 被拒（accepted=false）', staleResult.accepted, false);
    eq('P0-3 · 拒绝码为 KERNEL_HALTED', staleResult.code, 'KERNEL_HALTED');
    check(
      'P0-3 · 拒绝原因指出 runEpoch 不匹配',
      String(staleResult.message).includes('runEpoch'),
      staleResult.message,
    );

    // --- 负例 2：旧 controlEpoch ---
    const staleControl = { ...current, controlEpoch: current.controlEpoch - 1 };
    const staleControlResult = await kernel.must('test.action.try', {
      entityId,
      stamp: staleControl,
    });
    eq('P0-3 · 旧 controlEpoch 的 stamp 被拒', staleControlResult.accepted, false);
    check(
      'P0-3 · 拒绝原因指出 controlEpoch 不匹配',
      String(staleControlResult.message).includes('controlEpoch'),
      staleControlResult.message,
    );

    // --- 负例 3：伪造 bootId ---
    const staleBoot = { ...current, bootId: 'not-this-boot' };
    const staleBootResult = await kernel.must('test.action.try', {
      entityId,
      stamp: staleBoot,
    });
    eq('P0-3 · 伪造 bootId 的 stamp 被拒', staleBootResult.accepted, false);

    // --- 关键：负例真的没有 execute（不是"被拒但已经执行了"）---
    const afterStale = await kernel.must('kernel.metrics');
    eq(
      'P0-3 · 三次旧 stamp 被拒后 execute 计数没有增长',
      afterStale.arbiter.actualExecuteCount,
      1,
    );

    // --- 不传 stamp 时回退到当前 status（向后兼容）---
    const noStamp = await kernel.must('test.action.try', { entityId });
    eq('P0-3 · 不传 stamp 时回退到当前工作戳并 execute', noStamp.accepted, true);

    // --- 形状非法直接 INVALID_PARAMS ---
    const badShape = await kernel.call('test.action.try', {
      entityId,
      stamp: { runEpoch: 1 },
    });
    eq('P0-3 · 形状不全的 stamp 被 INVALID_PARAMS 拒绝', badShape.error?.data?.code, 'INVALID_PARAMS');

    const unknownKey = await kernel.call('test.action.try', {
      entityId,
      stamp: { ...current, extraField: 1 },
    });
    eq('P0-3 · 未知字段的 stamp 被拒', unknownKey.error?.data?.code, 'INVALID_PARAMS');
  } finally {
    if (kernel !== null) await kernel.hardKill().catch(() => undefined);
    await cleanup(dataDir);
  }
}

// ===========================================================================
// P0-3b · 直接构造 ActionRequest 打 Arbiter（绕过控制面，证明分支真的可达）
// ===========================================================================
console.log('\n=== P0-3b · Arbiter 层直接验证 isCurrentStamp 分支 ===');

{
  const gate = new Gate();
  gate.setPhase('running');
  const sink = new TestActionSink();

  // 只让 runEpoch=2 / controlEpoch=2 被认作当前
  const arbiter = new ActionArbiter({
    gate,
    sink,
    testMode: true,
    isCurrentStamp: (stamp) => {
      if (stamp.runEpoch !== 2) {
        return { ok: false, reason: `runEpoch ${stamp.runEpoch} → 2` };
      }
      if (stamp.controlEpoch !== 2) {
        return { ok: false, reason: `controlEpoch ${stamp.controlEpoch} → 2` };
      }
      return { ok: true };
    },
  });

  const baseStamp = {
    bootId: 'boot-x',
    entityId: 'd1b3a504-0c1c-4311-8d61-1bd5947d73f8',
    runEpoch: 2,
    controlEpoch: 2,
    configVersion: 1,
    personaFingerprint: 'sha256:' + '0'.repeat(64),
  };

  const okOutcome = arbiter.tryExecute({
    capabilityId: 'test.noop',
    params: {},
    stamp: baseStamp,
  });
  eq('P0-3b · 当前 stamp 被 execute', okOutcome.accepted, true);
  eq('P0-3b · sink 收到 1 次 execute', sink.executeCount, 1);

  const staleOutcome = arbiter.tryExecute({
    capabilityId: 'test.noop',
    params: {},
    stamp: { ...baseStamp, runEpoch: 1 },
  });
  eq('P0-3b · 旧 runEpoch 被 Arbiter 拒', staleOutcome.accepted, false);
  eq('P0-3b · 拒绝码 KERNEL_HALTED', staleOutcome.code, 'KERNEL_HALTED');
  eq('P0-3b · sink 仍只有 1 次 execute（拒绝不执行）', sink.executeCount, 1);

  // gate 关闭时同样拒绝（且与 stamp 无关）
  gate.setPhase('halted');
  const haltedOutcome = arbiter.tryExecute({
    capabilityId: 'test.noop',
    params: {},
    stamp: baseStamp,
  });
  eq('P0-3b · halted 下即使 stamp 合法也被拒', haltedOutcome.accepted, false);
  eq('P0-3b · halted 拒绝码 KERNEL_HALTED', haltedOutcome.code, 'KERNEL_HALTED');
  eq('P0-3b · sink 始终只有 1 次 execute', sink.executeCount, 1);
}

summary('P0 回归');
process.exit(exitCodeForFailures());
