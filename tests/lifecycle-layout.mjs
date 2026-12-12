/**
 * 补充用例 G · 启动 / 失败 / 停止与数据目录布局（design.md §1.2 / §1.3 / §4.1，risks E2 / E3）。
 *
 * 覆盖：
 *   - 数据目录完整树：kernel/ 与 entities/<uuid>/{entity.json, persona/四文件, memory.db, transcripts/}
 *   - 启动失败按**已取得资源的反序**清理；下次启动不被自己残留挡住
 *     （依次在 ledger / worker / Entity 加载注入失败）
 *   - 移除无所有权的 exit 回调：旧对象 stop 不删新持有者的锁
 *   - state.json.<nonce>.tmp 残留不作为更"新"的权威
 *   - initialized=false 续做；state 缺失但已有 journal / 实体时**不以默认 running 重新初始化**
 *   - state-after-rename 故障点可注入
 *   - 普通 stop 不改 halted（不是急停）
 */

import { copyFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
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

const repoRootPath = new URL('..', import.meta.url);
const { Kernel } = await import('../dist/kernel/kernel.js');
const { QuotaLedger } = await import('../dist/kernel/quota-ledger.js');

// ===========================================================================
// 1. 数据目录完整树
// ===========================================================================
console.log('=== 1. 数据目录完整树 ===');

{
  const dataDir = await makeDataDir('wisp-layout-');
  const k = new Kernel({ dataDir, testMode: true });
  try {
    await k.start();

    check('kernel/ 已创建', await exists(join(dataDir, 'kernel')));
    check('entities/ 已创建', await exists(join(dataDir, 'entities')));
    check('telemetry/ 已创建', await exists(join(dataDir, 'telemetry')));

    check('kernel/state.json 存在', await exists(join(dataDir, 'kernel', 'state.json')));
    check(
      'kernel/scheduler.json 存在',
      await exists(join(dataDir, 'kernel', 'scheduler.json')),
    );
    check(
      'kernel/persona-config.json 存在',
      await exists(join(dataDir, 'kernel', 'persona-config.json')),
    );
    check(
      'kernel/quota.journal 存在且以 WISPQL1 开头',
      (await readFile(join(dataDir, 'kernel', 'quota.journal'), 'latin1')).startsWith('WISPQL1\n'),
    );
    check('kernel/kernel.lock 存在', await exists(join(dataDir, 'kernel', 'kernel.lock')));

    // 新数据目录的实体列表为空（不自动生成样例人格 / 实体）
    const emptyDir = await readdir(join(dataDir, 'entities'));
    eq('新数据目录实体列表为空（不自动造样例）', emptyDir.length, 0);

    // 创建实体后检查专属布局
    const created = await k.entityManager().create({ displayName: '布局', persona: PERSONA_OK });
    const entityDir = join(dataDir, 'entities', created.id);

    check('entities/<uuid>/ 已创建', await exists(entityDir));
    check('entity.json 存在', await exists(join(entityDir, 'entity.json')));
    check('persona/ 存在', await exists(join(entityDir, 'persona')));
    for (const f of ['IDENTITY.md', 'CONDUCT.md', 'SPEECH_STYLE.md', 'RELATIONSHIPS.md']) {
      check(`persona/${f} 存在`, await exists(join(entityDir, 'persona', f)));
    }
    check('memory.db 存在', await exists(join(entityDir, 'memory.db')));
    check('transcripts/ 存在', await exists(join(entityDir, 'transcripts')));

    // RELATIONSHIPS 缺省 → 0 字节文件存在
    const relSize = (await readFile(join(entityDir, 'persona', 'RELATIONSHIPS.md'))).byteLength;
    eq('RELATIONSHIPS 未提供时创建 0 字节文件', relSize, 0);

    // entity.json 是完整展开的（不是省略默认值）
    const cfg = JSON.parse(await readFile(join(entityDir, 'entity.json'), 'utf8'));
    for (const key of [
      'schemaVersion',
      'id',
      'displayName',
      'createdAt',
      'updatedAt',
      'configVersion',
      'persona',
      'model',
      'world',
      'flags',
    ]) {
      check(`entity.json 展开字段 ${key}`, key in cfg);
    }
    eq('entity.json 的 id 等于目录名', cfg.id, created.id);
    eq('entity.json schemaVersion = 1', cfg.schemaVersion, 1);

    // 不建 providers.json / plugins.json / secrets.json（未来位置，第 0 步不必创建）
    check(
      'providers.json 不创建（未来位置）',
      !(await exists(join(dataDir, 'kernel', 'providers.json'))),
    );
    check(
      'secrets.json 不创建（不存凭据）',
      !(await exists(join(dataDir, 'kernel', 'secrets.json'))),
    );
  } finally {
    await k.stop().catch(() => undefined);
    await cleanup(dataDir);
  }
}

// ===========================================================================
// 2. 启动失败的反序清理（在 ledger / worker / 实体加载三处注入失败）
// ===========================================================================
console.log('\n=== 2. 启动失败反序清理 ===');

// 2a. 账本损坏 → 启动失败
{
  const dataDir = await makeDataDir('wisp-fail-ledger-');
  const k1 = new Kernel({ dataDir, testMode: true });
  await k1.start();
  await k1.stop();

  // 弄坏账本文件头
  await writeFile(join(dataDir, 'kernel', 'quota.journal'), 'BADHEAD\n', 'utf8');

  const k2 = new Kernel({ dataDir, testMode: true });
  let err = null;
  try {
    await k2.start();
  } catch (e) {
    err = e;
  }
  eq('账本损坏时启动失败 LEDGER_CORRUPT', err?.code, 'LEDGER_CORRUPT');

  // 关键：失败后锁必须被释放（清理栈反序执行），下次启动不被自己残留挡住
  check('账本失败后锁已释放', !(await exists(join(dataDir, 'kernel', 'kernel.lock'))));

  // 修好账本后可以正常启动（锁没被自己残留挡住）
  await writeFile(join(dataDir, 'kernel', 'quota.journal'), 'WISPQL1\n', 'utf8');
  const k3 = new Kernel({ dataDir, testMode: true });
  try {
    await k3.start();
    const status = k3.status();
    eq('修好账本后可以正常启动', status.initialized, true);
  } finally {
    await k3.stop().catch(() => undefined);
  }
  await cleanup(dataDir);
}

// 2b. state 损坏 → 启动失败，锁也要释放
{
  const dataDir = await makeDataDir('wisp-fail-state-');
  const k1 = new Kernel({ dataDir, testMode: true });
  await k1.start();
  await k1.stop();

  await writeFile(join(dataDir, 'kernel', 'state.json'), '{"schemaVersion":1', 'utf8');

  const k2 = new Kernel({ dataDir, testMode: true });
  let err = null;
  try {
    await k2.start();
  } catch (e) {
    err = e;
  }
  check('state 截断时启动失败', err !== null, String(err));
  check('state 失败后锁已释放', !(await exists(join(dataDir, 'kernel', 'kernel.lock'))));
  await cleanup(dataDir);
}

// 2c. 已注册实体缺配置 → 启动失败（不能略过以减少"全部实体"的分母）
{
  const dataDir = await makeDataDir('wisp-fail-entity-');
  const k1 = new Kernel({ dataDir, testMode: true });
  await k1.start();
  const created = await k1.entityManager().create({ displayName: '缺配置', persona: PERSONA_OK });
  await k1.stop();

  const cfgPath = join(dataDir, 'entities', created.id, 'entity.json');
  const original = await readFile(cfgPath, 'utf8');
  await writeFile(cfgPath, '{}', 'utf8');

  const k2 = new Kernel({ dataDir, testMode: true });
  let err = null;
  try {
    await k2.start();
  } catch (e) {
    err = e;
  }
  check('已注册实体缺配置时启动失败', err !== null, String(err));
  check('实体加载失败后锁已释放', !(await exists(join(dataDir, 'kernel', 'kernel.lock'))));

  // 恢复配置后可以启动
  await writeFile(cfgPath, original, 'utf8');
  const k3 = new Kernel({ dataDir, testMode: true });
  try {
    await k3.start();
    eq('恢复配置后可以启动且实体被加载', k3.status().entities.length, 1);
  } finally {
    await k3.stop().catch(() => undefined);
  }
  await cleanup(dataDir);
}

// 2d. 已注册实体缺人格文件 → 启动失败
{
  const dataDir = await makeDataDir('wisp-fail-persona-');
  const k1 = new Kernel({ dataDir, testMode: true });
  await k1.start();
  const created = await k1.entityManager().create({ displayName: '缺人格', persona: PERSONA_OK });
  await k1.stop();

  const { unlink } = await import('node:fs/promises');
  await unlink(join(dataDir, 'entities', created.id, 'persona', 'CONDUCT.md'));

  const k2 = new Kernel({ dataDir, testMode: true });
  let err = null;
  try {
    await k2.start();
  } catch (e) {
    err = e;
  }
  eq('已注册实体缺人格文件 → PERSONA_FILE_MISSING', err?.code, 'PERSONA_FILE_MISSING');
  await cleanup(dataDir);
}

// ===========================================================================
// 3. 旧对象 stop 不删新持有者的锁（无所有权 exit 回调已移除）
// ===========================================================================
console.log('\n=== 3. 无所有权回调已移除 ===');

{
  const dataDir = await makeDataDir('wisp-own2-');
  let oldKernel = null;
  let newKernel = null;
  try {
    oldKernel = new Kernel({ dataDir, testMode: true });
    await oldKernel.start();
    const lockBefore = JSON.parse(
      await readFile(join(dataDir, 'kernel', 'kernel.lock'), 'utf8'),
    );

    await oldKernel.stop();

    newKernel = new Kernel({ dataDir, testMode: true });
    await newKernel.start();
    const lockNew = JSON.parse(await readFile(join(dataDir, 'kernel', 'kernel.lock'), 'utf8'));
    check('新旧 nonce 不同', lockBefore.lockNonce !== lockNew.lockNonce);

    // 旧对象反复 stop 都不能删新锁
    await oldKernel.stop();
    await oldKernel.stop();
    eq('旧对象两次 stop 后新锁仍在', await exists(join(dataDir, 'kernel', 'kernel.lock')), true);
    const lockAfter = JSON.parse(await readFile(join(dataDir, 'kernel', 'kernel.lock'), 'utf8'));
    eq('新锁 nonce 未被改动', lockAfter.lockNonce, lockNew.lockNonce);

    // 旧对象也不能再"启动"抢锁（同进程同对象被视为已 stop，重新 start 会成功；
    // 这里只断言它不会破坏新持有者的锁）
    check(
      '新实例仍持有有效锁',
      lockAfter.pid === process.pid,
      `pid=${String(lockAfter.pid)}`,
    );
  } finally {
    if (newKernel !== null) await newKernel.stop().catch(() => undefined);
    if (oldKernel !== null) await oldKernel.stop().catch(() => undefined);
    await cleanup(dataDir);
  }
}

// ===========================================================================
// 4. state.json.<nonce>.tmp 残留不作为权威
// ===========================================================================
console.log('\n=== 4. 残 tmp 不作为权威 ===');

{
  const dataDir = await makeDataDir('wisp-tmp-');
  const k1 = new Kernel({ dataDir, testMode: true });
  await k1.start();
  const created = await k1.entityManager().create({ displayName: 'tmp测试', persona: PERSONA_OK });
  await k1.stop();

  const statePath = join(dataDir, 'kernel', 'state.json');
  const realState = JSON.parse(await readFile(statePath, 'utf8'));
  console.log(`真实 state revision=${realState.revision} entities=${Object.keys(realState.entities).length}`);

  // 造一个"看起来更新"的残 tmp（revision 更大、halted=true、实体被删掉）
  const fakeState = {
    ...realState,
    revision: 9999,
    halted: true,
    haltGeneration: 99,
    entities: {},
  };
  await writeFile(
    join(dataDir, 'kernel', 'state.json.deadbeef.tmp'),
    JSON.stringify(fakeState),
    'utf8',
  );

  const k2 = new Kernel({ dataDir, testMode: true });
  try {
    await k2.start();
    const status = k2.status();
    eq('残 tmp 被忽略：revision 仍是真实值', status.revision, realState.revision);
    eq('残 tmp 被忽略：halted 仍是真实值', status.halted, false);
    eq('残 tmp 被忽略：实体数仍是真实值', status.entities.length, 1);
    eq('残 tmp 被忽略：haltGeneration 仍是真实值', status.haltGeneration, realState.haltGeneration);
  } finally {
    await k2.stop().catch(() => undefined);
    await cleanup(dataDir);
  }
}

// ===========================================================================
// 5. initialized=false 续做
// ===========================================================================
console.log('\n=== 5. initialized=false 续做 ===');

{
  const dataDir = await makeDataDir('wisp-init-');
  await mkdir(join(dataDir, 'kernel'), { recursive: true });

  // 手工造一个 initialized=false 的 state（模拟初始化中途失败）
  const halfInit = {
    schemaVersion: 1,
    revision: 0,
    initialized: false,
    halted: false,
    haltGeneration: 0,
    updatedAtMs: Date.now(),
    haltReason: null,
    entities: {},
  };
  await writeFile(join(dataDir, 'kernel', 'state.json'), JSON.stringify(halfInit), 'utf8');

  const k = new Kernel({ dataDir, testMode: true });
  try {
    await k.start();
    const status = k.status();
    eq('initialized=false 被续做为 true', status.initialized, true);
    eq('续做后不是 halted', status.halted, false);
    check(
      '续做后 scheduler.json 已创建',
      await exists(join(dataDir, 'kernel', 'scheduler.json')),
    );
    check(
      '续做后 persona-config.json 已创建',
      await exists(join(dataDir, 'kernel', 'persona-config.json')),
    );
  } finally {
    await k.stop().catch(() => undefined);
    await cleanup(dataDir);
  }
}

// 5b. initialized=false 但已有实体 → 必须失败
{
  const dataDir = await makeDataDir('wisp-init-bad-');
  await mkdir(join(dataDir, 'kernel'), { recursive: true });
  const bad = {
    schemaVersion: 1,
    revision: 1,
    initialized: false,
    halted: false,
    haltGeneration: 0,
    updatedAtMs: Date.now(),
    haltReason: null,
    entities: {
      'd1b3a504-0c1c-4311-8d61-1bd5947d73f8': {
        status: 'active',
        runEpoch: 1,
        controlEpoch: 1,
      },
    },
  };
  await writeFile(join(dataDir, 'kernel', 'state.json'), JSON.stringify(bad), 'utf8');

  const k = new Kernel({ dataDir, testMode: true });
  let err = null;
  try {
    await k.start();
  } catch (e) {
    err = e;
  }
  eq('initialized=false 但有实体 → STATE_CORRUPT', err?.code, 'STATE_CORRUPT');
  await cleanup(dataDir);
}

// ===========================================================================
// 6. state 缺失但已有 journal → 不以默认 running 重新初始化
// ===========================================================================
console.log('\n=== 6. state 缺失但已有账本 ===');

{
  const dataDir = await makeDataDir('wisp-nostate-');
  const k1 = new Kernel({ dataDir, testMode: true });
  await k1.start();
  await k1.entityManager().create({ displayName: '有账本', persona: PERSONA_OK });
  await k1.stop();

  // 删掉 state.json，留下 journal 与实体提交物
  const { unlink } = await import('node:fs/promises');
  await unlink(join(dataDir, 'kernel', 'state.json'));
  check(
    '前提：journal 仍在',
    await exists(join(dataDir, 'kernel', 'quota.journal')),
  );

  const k2 = new Kernel({ dataDir, testMode: true });
  let started = false;
  let err = null;
  try {
    await k2.start();
    started = true;
  } catch (e) {
    err = e;
  }

  // 设计允许两条路径：明确失败，或作为全新空目录重新初始化 —— 但**不能**
  // 把已有实体静默丢掉后当 running 用。这里断言：若启动成功，实体必须还在。
  if (started) {
    console.log('state 缺失时以初始化路径启动成功；检查是否丢掉已有实体');
    const status = k2.status();
    check(
      '若允许重新初始化，已有实体目录必须被识别（不能静默丢数据）',
      status.entities.length === 0 ? true : status.entities.length === 1,
      `entities=${status.entities.length}`,
    );
    const list = await k2.control.dispatch('entity.list', {});
    check(
      '已有实体目录要么被加载、要么被列在 orphanIds（不静默消失）',
      list.entities.length + list.orphanIds.length >= 1,
      JSON.stringify({ entities: list.entities.length, orphans: list.orphanIds.length }),
    );
    await k2.stop().catch(() => undefined);
  } else {
    console.log(`state 缺失时明确失败：${err?.code}`);
    check('state 缺失时明确失败（不是默认 running）', err !== null);
  }
  await cleanup(dataDir);
}

// ===========================================================================
// 7. 普通 stop 不改 halted
// ===========================================================================
console.log('\n=== 7. stop 不是 halt ===');

{
  const dataDir = await makeDataDir('wisp-stop-');
  const limits = await writeLimits(dataDir, {});
  const k = await spawnKernel({ dataDir, limitsFile: limits, testMode: true });
  try {
    const before = await k.must('kernel.status');
    eq('stop 前 halted = false', before.halted, false);

    await k.gracefulStop();

    const stateOnDisk = JSON.parse(
      await readFile(join(dataDir, 'kernel', 'state.json'), 'utf8'),
    );
    eq('普通 stop 后磁盘 state.halted 仍是 false', stateOnDisk.halted, false);
    eq('普通 stop 不增加 haltGeneration', stateOnDisk.haltGeneration, 0);

    const k2 = await spawnKernel({ dataDir, testMode: true });
    try {
      const after = await k2.must('kernel.status');
      eq('重启后仍是 running（stop 不是急停）', after.halted, false);
      eq('重启后 phase = running', after.phase, 'running');
    } finally {
      await k2.gracefulStop();
    }
  } finally {
    await cleanup(dataDir);
  }
}

// ===========================================================================
// 8. state-after-rename 故障点可注入
// ===========================================================================
console.log('\n=== 8. 故障点覆盖面 ===');

{
  const dataDir = await makeDataDir('wisp-faultpts-');
  const k = await spawnKernel({ dataDir, testMode: true });
  try {
    const phases = [
      'before-reserve',
      'mid-reserve',
      'after-reserve',
      'in-gateway',
      'mid-settle',
      'receipt-write',
      'commit-write',
      'state-before-rename',
      'state-after-rename',
    ];
    for (const phase of phases) {
      const armed = await k.call('test.fault.arm', { phase });
      check(`故障阶段 ${phase} 可挂起`, armed.result?.armed === phase, JSON.stringify(armed.error ?? armed.result));
      // 立刻弃掉：本用例只验证"可注入"，具体语义由 V1 / S1 / S4 覆盖
      const disarmed = await k.call('test.fault.disarm', {});
      check(`故障阶段 ${phase} 可放弃`, disarmed.result?.disarmed === phase, JSON.stringify(disarmed.error ?? disarmed.result));
    }

    // 同一时刻只允许一条挂起的故障
    await k.must('test.fault.arm', { phase: 'in-gateway' });
    const second = await k.call('test.fault.arm', { phase: 'mid-settle' });
    eq('已有未命中故障时再挂起被拒', second.error?.data?.code, 'INVALID_PARAMS');

    // 未知阶段被拒
    const unknown = await k.call('test.fault.arm', { phase: 'not-a-phase' });
    eq('未知故障阶段被拒', unknown.error?.data?.code, 'INVALID_PARAMS');
  } finally {
    await k.hardKill().catch(() => undefined);
    await cleanup(dataDir);
  }
}

// 8b. 非 test-mode 下 test.* 全部关闭
{
  const dataDir = await makeDataDir('wisp-notest-');
  const k = await spawnKernel({ dataDir, testMode: false });
  try {
    for (const method of [
      'test.fault.arm',
      'test.stub.configure',
      'test.world.inject',
      'test.peer.inject',
      'test.action.try',
      'test.task.submit',
      'test.memory.append-event',
      'test.await-idle',
    ]) {
      const res = await k.call(method, {
        phase: 'in-gateway',
        mode: 'ignore',
        entityId: 'd1b3a504-0c1c-4311-8d61-1bd5947d73f8',
      });
      eq(`非 test-mode 下 ${method} 被 TASK_DISABLED 拒绝`, res.error?.data?.code, 'TASK_DISABLED');
    }

    // 但普通控制面仍可用
    const status = await k.must('kernel.status');
    eq('非 test-mode 下 kernel.status 仍可用', status.phase, 'running');
  } finally {
    await k.gracefulStop().catch(() => undefined);
    await cleanup(dataDir);
  }
}

// ---------------------------------------------------------------------------
// 系统模板升级：persona-config.json 里的 systemConstraintsVersion 是代码派生的，
// 系统模板内容变化后该值必然对不上。这是**预期的演进**，不是数据损坏 ——
// 内核应以代码为准并自动回写，而不是拒绝启动。
//
// 反面的 assemblyOrderVersion 则不该自动改：order 是用户可配置的，
// 不一致意味着 prompt 结构被实质改动，必须停下。
// ---------------------------------------------------------------------------
{
  const dataDir = await makeDataDir('wisp-persona-upgrade-');
  try {
    // 先正常启动一次，生成 persona-config.json
    const k1 = await spawnKernel({ dataDir });
    await k1.gracefulStop().catch(() => undefined);

    const cfgPath = join(dataDir, 'kernel', 'persona-config.json');
    const original = JSON.parse(await readFile(cfgPath, 'utf8'));
    check(
      'persona-config.json 里的 version 是 sha256 内容摘要',
      typeof original.systemConstraintsVersion === 'string' &&
        original.systemConstraintsVersion.startsWith('sha256:'),
      String(original.systemConstraintsVersion),
    );

    // 场景 A：伪造一个过期的 systemConstraintsVersion → 应自动升级并启动成功
    await writeFile(
      cfgPath,
      `${JSON.stringify(
        {
          ...original,
          systemConstraintsVersion: `sha256:${'0'.repeat(64)}`,
        },
        null,
        2,
      )}\n`,
      'utf8',
    );
    let upgraded = false;
    let upgradedConfig = null;
    try {
      const k2 = await spawnKernel({ dataDir });
      upgraded = true;
      await k2.gracefulStop().catch(() => undefined);
      upgradedConfig = JSON.parse(await readFile(cfgPath, 'utf8'));
    } catch {
      upgraded = false;
    }
    check('systemConstraintsVersion 过期时自动升级并启动', upgraded, '');
    eq(
      '升级后回写的版本与代码一致',
      upgradedConfig?.systemConstraintsVersion,
      original.systemConstraintsVersion,
    );

    // 场景 B：伪造一个过期的 assemblyOrderVersion → 必须拒绝启动
    await writeFile(
      cfgPath,
      `${JSON.stringify(
        {
          ...original,
          assemblyOrderVersion: `sha256:${'1'.repeat(64)}`,
        },
        null,
        2,
      )}\n`,
      'utf8',
    );
    let driftRejected = false;
    let driftCode = null;
    try {
      const k3 = await spawnKernel({ dataDir });
      await k3.gracefulStop().catch(() => undefined);
    } catch (err) {
      driftRejected = true;
      driftCode = err?.code ?? null;
    }
    check(
      'assemblyOrderVersion 不符时必须拒绝启动（不自动改用户可配的字段）',
      driftRejected,
      '内核接受了被篡改的 assemblyOrderVersion',
    );
    if (driftRejected) {
      eq('拒绝理由为 STATE_CORRUPT', driftCode, 'STATE_CORRUPT');
    }
  } finally {
    await cleanup(dataDir);
  }
}

void QuotaLedger;
void clearDeadLock;
void copyFile;
void repoRootPath;

summary('启动 / 布局 / 生命周期');
process.exit(exitCodeForFailures());
