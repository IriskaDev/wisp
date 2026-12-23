/**
 * V1 · 崩溃重启后小时额度不清零（design.md §5.2 V1、§2.6 崩溃矩阵）。
 *
 * 两个崩溃点，各用**真强杀**（外部夹具 kill 子进程，不用 process.exit()）：
 *   A. settle 完成后强杀（请求已完整走完 reserve + settle）
 *   B. after-reserve（reserve 已 fsync、invoke 未开始 / 未结算）强杀
 *
 * 重启后必须：同目录同时间域，used 仍为 2、第三次 QUOTA_EXHAUSTED、实际 invoke 无增量、
 * 未结算按消耗保留。**只清已死亡实例的 kernel.lock，不删 state / journal / DB。**
 */

import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { QuotaLedger } from '../dist/kernel/quota-ledger.js';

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
  repoRoot,
} from './lib/harness.mjs';

const LIMITS = {
  global: { requestsPerMinute: 2, requestsPerHour: 2 },
  entityDefaults: { requestsPerMinute: 2, requestsPerHour: 2 },
  // providerDefaults 默认 null = 不限
};

async function entityCount(kernel) {
  const metrics = await kernel.must('kernel.metrics');
  return metrics.gateway.actualInvokeCount;
}

async function readJournalSize(dataDir) {
  const buf = await readFile(join(dataDir, 'kernel', 'quota.journal'));
  return buf.byteLength;
}

// ---------------------------------------------------------------------------
// A. settle 完成后强杀
// ---------------------------------------------------------------------------
async function scenarioASettleDone() {
  console.log('\n=== A · settle 完成后强杀 ===');
  const dataDir = await makeDataDir('wisp-v1a-');
  const limits = await writeLimits(dataDir, LIMITS);
  let kernel = null;

  try {
    kernel = await spawnKernel({ dataDir, limitsFile: limits, testMode: true });
    console.log(`dataDir=${dataDir}`);
    console.log(`bootId=${kernel.bootId} pid=${kernel.pid}`);

    const created = await kernel.must('entity.create', {
      displayName: 'A',
      persona: PERSONA_OK,
    });
    const entityId = created.id;
    // 限频只约束「实体自己发起」的任务（peer / idle）。
    // user.send 是用户直接对话 —— 一句话内部可能要跑很多次调用，
    // 次数无法预设，所以刻意不限频（见 scheduler/index.ts selfInitiated 注释）。
    // 本段要验的是「额度真的会拦下超额请求」，故用 peer 触发。
    const peerA = await kernel.must('entity.create', {
      displayName: 'A-peer',
      persona: PERSONA_OK,
    });

    const r1 = await kernel.must('test.peer.inject', {
      senderId: peerA.id,
      recipientId: entityId,
      phase: 'initial',
      text: '第一次',
    });
    const r2 = await kernel.must('test.peer.inject', {
      senderId: peerA.id,
      recipientId: entityId,
      phase: 'initial',
      text: '第二次',
    });
    check('A · 两次调用都成功', r1 !== undefined && r2 !== undefined, '');

    const quotaBefore = await kernel.must('quota.inspect', { entityId });
    eq('A · 崩溃前全局分钟 used=2', quotaBefore.dimensions.globalMinute.used, 2);
    eq('A · 崩溃前全局小时 used=2', quotaBefore.dimensions.globalHour.used, 2);
    eq('A · 崩溃前实体分钟 used=2', quotaBefore.dimensions.entity.minute.used, 2);
    eq('A · 崩溃前未结算数=0', quotaBefore.unsettled, 0);
    eq('A · 崩溃前实际 invoke=2', await entityCount(kernel), 2);

    const journalBefore = await readJournalSize(dataDir);
    console.log(`崩溃前 journal 字节=${journalBefore} lastSeq=${quotaBefore.lastSeq}`);

    const killed = await kernel.hardKill();
    check('A · 强杀成功（外部夹具 SIGKILL）', killed.pid === kernel.pid, `pid=${killed.pid}`);
    kernel = null;

    // 只清已死亡实例的锁
    const cleared = await clearDeadLock(dataDir, killed.pid);
    check('A · 只清 kernel.lock，state 保留', cleared.stateKept === true);
    check('A · 只清 kernel.lock，journal 保留', cleared.journalKept === true);
    const journalAfterKill = await readJournalSize(dataDir);
    eq('A · 强杀未改动 journal 大小', journalAfterKill, journalBefore);

    // 同目录、同时钟域重启（不传 --limits：读取持久策略，不隐式换策略）
    const restarted = await spawnKernel({ dataDir, testMode: true });
    kernel = restarted;
    console.log(`重启 bootId=${restarted.bootId} pid=${restarted.pid}`);

    const quotaAfter = await restarted.must('quota.inspect', { entityId });
    eq('A · 重启后全局分钟 used 仍为 2', quotaAfter.dimensions.globalMinute.used, 2);
    eq('A · 重启后全局小时 used 仍为 2', quotaAfter.dimensions.globalHour.used, 2);
    eq('A · 重启后实体小时 used 仍为 2', quotaAfter.dimensions.entity.hour.used, 2);
    eq('A · 重启后 lastSeq 一致', quotaAfter.lastSeq, quotaBefore.lastSeq);
    eq('A · 重启后实际 invoke 计数从 0 开始（新进程）', await entityCount(restarted), 0);

    // 第三次必须被窗口拒绝，且不能产生实际 invoke / reserve
    const third = await restarted.call('test.peer.inject', {
      senderId: peerA.id,
      recipientId: entityId,
      phase: 'initial',
      text: '第三次',
    });
    check(
      'A · 第三次被 QUOTA_EXHAUSTED 拒绝',
      third.error !== undefined && third.error.data.code === 'QUOTA_EXHAUSTED',
      JSON.stringify(third.error ?? third.result),
    );
    eq(
      'A · 拒绝响应带 scope',
      third.error?.data?.scope !== undefined && String(third.error.data.scope).length > 0,
      true,
    );
    eq(
      'A · 拒绝响应带 retryAtMs',
      typeof third.error?.data?.retryAtMs === 'number',
      true,
    );
    eq('A · 拒绝后实际 invoke 仍为 0', await entityCount(restarted), 0);

    const quotaFinal = await restarted.must('quota.inspect', { entityId });
    eq('A · 拒绝后 lastSeq 未增长（无新 reserve）', quotaFinal.lastSeq, quotaBefore.lastSeq);
    eq('A · 拒绝后全局小时 used 仍为 2', quotaFinal.dimensions.globalHour.used, 2);
    eq('A · 拒绝后未结算数=0', quotaFinal.unsettled, 0);

    await restarted.gracefulStop();
    kernel = null;

    // ---------------------------------------------------------------------
    // A2 · 关键补充（评审 P0-1 指出的缺口）：
    // 上面只验证了「重启后拒绝」。真正的退出条件是「重启后**继续正常工作**，
    // 且下下一次重启账本仍完好」。这一段专门测：
    //   重启 → 腾出额度 → **成功写入新 reserve** → 再重启 → 全部记录都在
    // ---------------------------------------------------------------------
    console.log('\n--- A2 · 重启后成功写入，再重启账本仍完好 ---');

    // 用一个更宽松的策略目录做 A2（V1 主用的 2/2 额度已满，无法写入）
    const a2Dir = await makeDataDir('wisp-v1a2-');
    try {
      const a2Limits = await writeLimits(a2Dir, {
        global: { requestsPerMinute: 5, requestsPerHour: 5 },
        entityDefaults: { requestsPerMinute: 5, requestsPerHour: 5 },
      });

      const k1 = await spawnKernel({ dataDir: a2Dir, limitsFile: a2Limits, testMode: true });
      const e1 = await k1.must('entity.create', { displayName: 'A2', persona: PERSONA_OK });
      await k1.must('user.send', { entityId: e1.id, text: '重启前第一条' });
      const q1 = await k1.must('quota.inspect', { entityId: e1.id });
      const size1 = await readJournalSize(a2Dir);
      console.log(`A2 · 第 1 轮 lastSeq=${q1.lastSeq} journal=${size1} 字节`);
      eq('A2 · 第 1 轮 used = 1', q1.dimensions.globalHour.used, 1);

      const k1pid = k1.pid;
      await k1.hardKill();
      await clearDeadLock(a2Dir, k1pid);

      // 第 2 轮：重启后必须能**成功**写入
      const k2 = await spawnKernel({ dataDir: a2Dir, testMode: true });
      const q2before = await k2.must('quota.inspect', { entityId: e1.id });
      eq('A2 · 重启后 lastSeq 恢复', q2before.lastSeq, q1.lastSeq);
      eq('A2 · 重启后 used 恢复 = 1', q2before.dimensions.globalHour.used, 1);

      const sent2 = await k2.must('user.send', { entityId: e1.id, text: '重启后成功写入' });
      eq('A2 · 重启后新工作真的成功', sent2.resultCode, 'ok');

      const q2 = await k2.must('quota.inspect', { entityId: e1.id });
      const size2 = await readJournalSize(a2Dir);
      console.log(`A2 · 第 2 轮写入后 lastSeq=${q2.lastSeq} journal=${size2} 字节`);
      check(
        'A2 · 重启后写入使 journal **真的变长**（不是原地覆盖）',
        size2 > size1,
        `${size1} → ${size2}（增长 ${size2 - size1}）`,
      );
      eq('A2 · 重启后 used = 2', q2.dimensions.globalHour.used, 2);
      eq('A2 · 重启后 lastSeq = 4', q2.lastSeq, 4);

      const k2pid = k2.pid;
      await k2.gracefulStop();
      void k2pid;

      // 第 3 轮：再启动必须成功，且三条历史都在
      const k3 = await spawnKernel({ dataDir: a2Dir, testMode: true });
      try {
        const q3 = await k3.must('quota.inspect', { entityId: e1.id });
        console.log(`A2 · 第 3 轮重启 lastSeq=${q3.lastSeq} used=${q3.dimensions.globalHour.used}`);
        eq('A2 · 第三次启动成功（账本未被破坏）', q3.healthy, true);
        eq('A2 · 第 3 轮 lastSeq = 4（记录都在）', q3.lastSeq, 4);
        eq('A2 · 第 3 轮 used = 2', q3.dimensions.globalHour.used, 2);
        eq('A2 · 第 3 轮 lastObservedRecordAtMs 未归零', q3.lastObservedRecordAtMs > 0, true);

        // 再写一条，证明不是"只能读不能写"
        const sent3 = await k3.must('user.send', { entityId: e1.id, text: '第三次重启后再写' });
        eq('A2 · 第三次重启后仍可写', sent3.resultCode, 'ok');
        const q4 = await k3.must('quota.inspect', { entityId: e1.id });
        eq('A2 · 第三次重启后 used = 3', q4.dimensions.globalHour.used, 3);
      } finally {
        await k3.gracefulStop();
      }
    } finally {
      await cleanup(a2Dir);
    }
  } finally {
    if (kernel !== null) {
      await kernel.hardKill().catch(() => undefined);
    }
    await cleanup(dataDir);
  }
}

// ---------------------------------------------------------------------------
// B. after-reserve（预留已 fsync、未结算）强杀
// ---------------------------------------------------------------------------
async function scenarioBAfterReserve() {
  console.log('\n=== B · after-reserve 未结算强杀 ===');
  const dataDir = await makeDataDir('wisp-v1b-');
  const limits = await writeLimits(dataDir, LIMITS);
  let kernel = null;

  try {
    kernel = await spawnKernel({ dataDir, limitsFile: limits, testMode: true });
    console.log(`dataDir=${dataDir}`);
    console.log(`bootId=${kernel.bootId} pid=${kernel.pid}`);

    const created = await kernel.must('entity.create', {
      displayName: 'B',
      persona: PERSONA_OK,
    });
    const entityId = created.id;
    // 用 peer 触发限频：user.send 不限频（见 A 段说明）
    const peerB = await kernel.must('entity.create', {
      displayName: 'B-peer',
      persona: PERSONA_OK,
    });

    // 第一次完整走完，占掉 1 个额度
    await kernel.must('test.peer.inject', {
      senderId: peerB.id,
      recipientId: entityId,
      phase: 'initial',
      text: '第一次',
    });
    const quotaBefore = await kernel.must('quota.inspect', { entityId });
    eq('B · 第一次后全局小时 used=1', quotaBefore.dimensions.globalHour.used, 1);
    eq('B · 第一次后实际 invoke=1', await entityCount(kernel), 1);

    // 第二次：在 reserve fsync 之后停住（未 invoke、未结算）
    const armed = await kernel.must('test.fault.arm', { phase: 'after-reserve' });
    eq('B · 已挂起 after-reserve 故障', armed.armed, 'after-reserve');

    const pending = kernel.call('test.peer.inject', {
      senderId: peerB.id,
      recipientId: entityId,
      phase: 'initial',
      text: '第二次',
    });
    void pending;

    const checkpoint = await kernel.waitCheckpoint('after-reserve');
    check('B · 收到 after-reserve checkpoint', checkpoint.phase === 'after-reserve');
    check(
      'B · checkpoint 带 requestId',
      typeof checkpoint.requestId === 'string' && checkpoint.requestId.length > 0,
    );
    console.log(
      `checkpoint requestId=${checkpoint.requestId} lastSeq=${checkpoint.lastSeq}`,
    );

    const quotaAtCheckpoint = await kernel.must('quota.inspect', { entityId });
    eq(
      'B · checkpoint 时全局小时 used 已为 2（预留已记账）',
      quotaAtCheckpoint.dimensions.globalHour.used,
      2,
    );
    eq('B · checkpoint 时未结算=1', quotaAtCheckpoint.unsettled, 1);
    eq(
      'B · checkpoint 时实际 invoke 仍为 1（未派发）',
      await entityCount(kernel),
      1,
    );

    const journalBefore = await readJournalSize(dataDir);
    const seqBefore = quotaAtCheckpoint.lastSeq;

    const killed = await kernel.hardKill();
    check('B · 强杀成功（预留未结算状态下）', killed.pid === kernel.pid);
    kernel = null;

    const cleared = await clearDeadLock(dataDir, killed.pid);
    check('B · state 保留', cleared.stateKept === true);
    check('B · journal 保留', cleared.journalKept === true);
    eq('B · 强杀未改动 journal 大小', await readJournalSize(dataDir), journalBefore);

    const restarted = await spawnKernel({ dataDir, testMode: true });
    kernel = restarted;
    console.log(`重启 bootId=${restarted.bootId} pid=${restarted.pid}`);

    const quotaAfter = await restarted.must('quota.inspect', { entityId });
    eq('B · 重启后全局小时 used 仍为 2', quotaAfter.dimensions.globalHour.used, 2);
    eq('B · 重启后 lastSeq 未回退', quotaAfter.lastSeq, seqBefore);
    eq(
      'B · 未结算预留重启后仍按消耗保留（unsettled=1）',
      quotaAfter.unsettled,
      1,
    );
    eq(
      'B · 重启后实际 invoke 计数从 0 开始（不补发旧请求）',
      await entityCount(restarted),
      0,
    );

    const third = await restarted.call('test.peer.inject', {
      senderId: peerB.id,
      recipientId: entityId,
      phase: 'initial',
      text: '第三次',
    });
    check(
      'B · 未结算按已消耗计，第三次被 QUOTA_EXHAUSTED',
      third.error !== undefined && third.error.data.code === 'QUOTA_EXHAUSTED',
      JSON.stringify(third.error ?? third.result),
    );
    eq('B · 拒绝后实际 invoke 仍为 0', await entityCount(restarted), 0);

    await restarted.gracefulStop();
    kernel = null;
  } finally {
    if (kernel !== null) {
      await kernel.hardKill().catch(() => undefined);
    }
    await cleanup(dataDir);
  }
}

// ---------------------------------------------------------------------------
// C. mid-reserve（物理不完整尾帧）强杀 + 恢复截尾
// ---------------------------------------------------------------------------
async function scenarioCMidReserve() {
  console.log('\n=== C · mid-reserve 物理残尾强杀 ===');
  const dataDir = await makeDataDir('wisp-v1c-');
  const limits = await writeLimits(dataDir, LIMITS);
  let kernel = null;

  try {
    kernel = await spawnKernel({ dataDir, limitsFile: limits, testMode: true });
    const created = await kernel.must('entity.create', {
      displayName: 'C',
      persona: PERSONA_OK,
    });
    const entityId = created.id;
    // 用 peer 触发限频：user.send 不限频（见 A 段说明）
    const peerC = await kernel.must('entity.create', {
      displayName: 'C-peer',
      persona: PERSONA_OK,
    });

    await kernel.must('test.peer.inject', {
      senderId: peerC.id,
      recipientId: entityId,
      phase: 'initial',
      text: '第一次',
    });
    const quotaBefore = await kernel.must('quota.inspect', { entityId });
    eq('C · 第一次后全局小时 used=1', quotaBefore.dimensions.globalHour.used, 1);
    const journalBefore = await readJournalSize(dataDir);
    const seqBefore = quotaBefore.lastSeq;

    // 第二次：reserve 只写前 20 字节（不足一帧），残尾落盘后停住
    await kernel.must('test.fault.arm', { phase: 'mid-reserve', shortWriteBytes: 20 });
    const pending = kernel.call('test.peer.inject', {
      senderId: peerC.id,
      recipientId: entityId,
      phase: 'initial',
      text: '第二次',
    });
    void pending;

    const checkpoint = await kernel.waitCheckpoint('mid-reserve');
    check('C · 收到 mid-reserve checkpoint', checkpoint.phase === 'mid-reserve');
    const journalAtCheckpoint = await readJournalSize(dataDir);
    check(
      'C · 残尾已落盘（journal 变大）',
      journalAtCheckpoint > journalBefore,
      `${journalBefore} → ${journalAtCheckpoint}`,
    );

    const killed = await kernel.hardKill();
    kernel = null;
    await clearDeadLock(dataDir, killed.pid);

    const restarted = await spawnKernel({ dataDir, testMode: true });
    kernel = restarted;

    const quotaAfter = await restarted.must('quota.inspect', { entityId });
    eq('C · 恢复后有效前缀保留，used 仍为 1', quotaAfter.dimensions.globalHour.used, 1);
    eq('C · 恢复后 lastSeq 未变（残尾不计入）', quotaAfter.lastSeq, seqBefore);
    check(
      'C · 丢弃了物理不完整尾帧',
      quotaAfter.truncatedTailBytes > 0,
      `truncatedTailBytes=${quotaAfter.truncatedTailBytes}`,
    );
    check('C · 账本仍健康', quotaAfter.healthy === true);
    eq('C · 未结算=0（残尾 reserve 从未提交）', quotaAfter.unsettled, 0);

    // 预算还剩 1 个名额：可以再发一次（证明恢复后可以继续写）
    const stillOk = await restarted.call('user.send', { entityId, text: '补一次' });
    check(
      'C · 恢复后仍可正常提交（有效前缀未被破坏）',
      stillOk.result?.resultCode === 'ok',
      JSON.stringify(stillOk.error ?? stillOk.result),
    );

    await restarted.gracefulStop();
    kernel = null;
  } finally {
    if (kernel !== null) {
      await kernel.hardKill().catch(() => undefined);
    }
    await cleanup(dataDir);
  }
}

async function scenarioDConcurrentReserveAndSettle() {
  console.log('\n── 场景 D：多实体并发 appendReserve / appendSettle 写串行化防零字节空洞 ──');
  const dataDir = await makeDataDir('v1-d-');
  try {
    const kernelDir = join(dataDir, 'kernel');
    await mkdir(kernelDir, { recursive: true });
    const journalPath = join(kernelDir, 'quota.journal');
    const ledger = await QuotaLedger.open(journalPath, { createIfMissing: true });
    try {
      const baseMs = Date.now();
      const firstBatch = await Promise.all(
        Array.from({ length: 12 }, (_, idx) =>
          ledger.appendReserve({
            requestId: `req-concurrent-init-${idx}`,
            entityId: idx % 2 === 0 ? 'entity-a' : 'entity-b',
            providerId: 'prov-1',
            modelId: 'deepseek-flash',
            taskType: 'external',
            rootId: null,
            chargeAtMs: baseMs + idx,
            recordAtMs: baseMs + idx,
            reservedInputTokens: 1000 + idx,
            reservedOutputTokens: 0,
            meter: 'approx-token-v1',
            configVersion: 1,
            personaFingerprint: 'sha256:0000000000000000000000000000000000000000000000000000000000000000',
          }),
        ),
      );
      // 模拟真实双伙伴场景：前 12 条的 settle 与后 12 条的新 reserve 同时并发到达
      const mixed = await Promise.all([
        ...firstBatch.map((r, idx) =>
          ledger.appendSettle(
            r.requestId,
            'ok',
            {
              inputTokens: 800 + idx,
              outputTokens: 120,
              meter: 'provider-exact',
              ...(idx === 0 ? { cacheReadTokens: 600, cacheWriteTokens: 150 } : {}),
            },
            baseMs + 100 + idx,
          ),
        ),
        ...Array.from({ length: 12 }, (_, idx) =>
          ledger.appendReserve({
            requestId: `req-concurrent-next-${idx}`,
            entityId: idx % 2 === 0 ? 'entity-b' : 'entity-a',
            providerId: 'prov-1',
            modelId: 'deepseek-flash',
            taskType: 'external',
            rootId: null,
            chargeAtMs: baseMs + 100 + idx,
            recordAtMs: baseMs + 100 + idx,
            reservedInputTokens: 2000 + idx,
            reservedOutputTokens: 0,
            meter: 'approx-token-v1',
            configVersion: 1,
            personaFingerprint: 'sha256:0000000000000000000000000000000000000000000000000000000000000000',
          }),
        ),
      ]);
      const allSeqs = [...firstBatch, ...mixed].map((r) => r.seq).sort((a, b) => a - b);
      eq('D · 36 条并发写入全部生成严格连续 seq 1..36', allSeqs.length, 36);
      check(
        'D · 并发写入无重复 seq 无跳号',
        allSeqs.every((s, idx) => s === idx + 1),
        `seqs=${allSeqs.slice(0, 6).join(',')}..${allSeqs.slice(-4).join(',')}`,
      );
    } finally {
      await ledger.close();
    }

    // 关键：重新 open 校验磁盘无零字节空洞、无覆写、每帧 SHA-256 完整
    const reopened = await QuotaLedger.open(journalPath, { createIfMissing: false });
    try {
      const snap = reopened.snapshot();
      eq('D · 重开账本 lastSeq 仍为 36', snap.lastSeq, 36);
      eq('D · 重开账本 truncatedTailBytes 为 0', snap.truncatedTailBytes, 0);
      eq('D · 重开账本 reserves=24', snap.reserves.length, 24);
      eq('D · 重开账本 settles=12', snap.settles.size, 12);
      const firstSettle = snap.settles.get('req-concurrent-init-0');
      eq('D · 重开账本保留 cacheReadTokens', firstSettle?.usage?.cacheReadTokens, 600);
      eq('D · 重开账本保留 cacheWriteTokens', firstSettle?.usage?.cacheWriteTokens, 150);
    } finally {
      await reopened.close();
    }
  } finally {
    await cleanup(dataDir);
  }
}

const startedAt = new Date().toISOString();
console.log(`V1 开始 ${startedAt}`);
console.log(`repo=${repoRoot}`);
console.log(`node=${process.version}`);

await scenarioASettleDone();
await scenarioBAfterReserve();
await scenarioCMidReserve();
await scenarioDConcurrentReserveAndSettle();

const ok = summary('V1');
process.exit(exitCodeForFailures());
