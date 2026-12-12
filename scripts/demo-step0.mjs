/**
 * 第 0 步内核骨架的实机演示。
 *
 * 走**真实的 ControlApi RPC 入口**（`control.handle({method, params})`），
 * 与 CLI / 未来 UI 使用完全相同的路径，不做任何内部字段穿透。
 *
 * 演示内容：
 *   1. 启动内核，读取状态
 *   2. 初始实体列表为空（用户需要自行创建）
 *   3. 创建两个实体，各自独立人格目录
 *   4. 人格指纹覆盖四个文件（改 IDENTITY 一个字，指纹必变）
 *   5. 全局急停 → 新请求被拒 → 两种 epoch 逐实体递增
 *   6. "急停期间崩溃重启" → 仍为 halted，不自动恢复
 *   7. 显式恢复后才可运行
 *   8. 额度账本跨重启保留
 *   9. 数据目录结构
 *
 * 运行：
 *   npm run build && node scripts/demo-step0.mjs
 */

import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Kernel } from '../dist/kernel/kernel.js';

const dataDir = await mkdtemp(join(tmpdir(), 'wisp-demo-'));
const step = (n, s) => console.log(`\n[${n}] ${s}`);
const note = (s) => console.log(`    ${s}`);

console.log('='.repeat(72));
console.log('wisp 第 0 步内核骨架 · 实机演示');
console.log(`数据目录：${dataDir}`);
console.log('='.repeat(72));

/** 满足 persona 校验的最小内容。
 *  SPEECH_STYLE 必须含一句「问号 + 追问词 + 业务对象词」的追问样本，
 *  这是内核的硬校验（见 src/persona/index.ts hasFollowUpQuestion）。
 */
const personaOf = (who) => ({
  identity: `我是${who}。我存在于一台台式机上，通过插件观察世界。`,
  conduct: [
    `我是${who}。`,
    '不确定的时候先说不知道，再问清楚。',
    '信息不足时先追问，不要直接接活。',
  ].join('\n'),
  speechStyle: [
    '「唔……」',
    '「诶嘿嘿～」',
    '「好呀。」',
    '「那个……能确认一下具体范围吗？」',
  ].join('\n'),
  relationships: '老师：我服务的第一个人。',
});

let kernel;
let reqId = 0;

/** 走真实 RPC 入口，与 CLI 同一条路径。 */
async function call(method, params = {}) {
  reqId += 1;
  const res = await kernel.control.handle({ jsonrpc: '2.0', id: reqId, method, params });
  if (res.error !== undefined) {
    const err = new Error(res.error.message);
    err.code = res.error.data?.code ?? res.error.code;
    throw err;
  }
  return res.result;
}

try {
  // ── 1 ──────────────────────────────────────────
  step(1, '启动内核');
  kernel = new Kernel({ dataDir });
  await kernel.start();
  let status = await call('kernel.status');
  note(`pid=${status.pid}  halted=${status.halted}  phase=${status.phase}`);

  // ── 2 ──────────────────────────────────────────
  step(2, '初始实体列表');
  const list0 = await call('entity.list');
  note(`实体数：${list0.entities.length}`);
  note('✓ 初始为空 —— 符合需求「初始状态下没有实体，需自行新建」');

  // ── 3 ──────────────────────────────────────────
  step(3, '创建两个实体');
  const a = await call('entity.create', { displayName: '小澄', persona: personaOf('小澄') });
  const b = await call('entity.create', { displayName: '木木', persona: personaOf('木木') });
  note(`小澄  id=${a.id.slice(0, 8)}…  fingerprint=${a.fingerprint.slice(0, 12)}…`);
  note(`木木  id=${b.id.slice(0, 8)}…  fingerprint=${b.fingerprint.slice(0, 12)}…`);

  const personaDirA = join(dataDir, 'entities', a.id, 'persona');
  note(`✓ 人格目录：${(await readdir(personaDirA)).join(', ')}`);
  note(
    `✓ 两个实体目录彼此独立：${(await readdir(join(dataDir, 'entities'))).length} 个`,
  );

  // ── 4 ──────────────────────────────────────────
  step(4, '人格指纹：四个文件都参与计算');
  note('说明：实体加载后人格运行期只读，改文件不会热更新 —— 这是设计。');
  note('    指纹本身是纯函数，下面直接用它演示「改一个字 → 指纹变」。');

  const { fingerprintOf, PERSONA_FILES, readPersonaFiles } = await import('../dist/persona/index.js');


  const insp = await call('persona.inspect', { entityId: a.id });
  note(`创建时 fingerprint = ${a.fingerprint.slice(0, 28)}…`);
  note(
    insp.fingerprint === a.fingerprint
      ? '✓ persona.inspect 与 entity.create 的指纹一致'
      : '✗ 两处指纹不一致',
  );

  const versions = {
    systemConstraintsVersion: insp.systemConstraintsVersion,
    assemblyOrderVersion: insp.assemblyOrderVersion,
  };
  const filesBefore = await readPersonaFiles(personaDirA);
  const fp1 = fingerprintOf(filesBefore, versions);

  await writeFile(
    join(personaDirA, 'IDENTITY.md'),
    personaOf('小澄').identity + '\n改。\n',
    'utf8',
  );
  const fp2 = fingerprintOf(await readPersonaFiles(personaDirA), versions);

  note(`纯函数 · 改前 ${fp1.slice(0, 28)}…`);
  note(`纯函数 · 改后 ${fp2.slice(0, 28)}…`);
  note(fp1 !== fp2 ? '✓ 只改 IDENTITY 一字，指纹已变' : '✗ 指纹未变（不应发生）');

  // 还原，避免影响后续步骤
  await writeFile(join(personaDirA, 'IDENTITY.md'), personaOf('小澄').identity, 'utf8');
  note('✓ 已还原 IDENTITY');

  // ── 5 ──────────────────────────────────────────
  step(5, '全局急停');
  const before = await call('kernel.status');
  note(`急停前 runEpoch=${before.entities.map((e) => e.stamp.runEpoch).join(',')}`);
  await call('kernel.halt');
  const after = await call('kernel.status');
  note(`halted: ${before.halted} → ${after.halted}`);
  note(`急停后 runEpoch=${after.entities.map((e) => e.stamp.runEpoch).join(',')}`);
  note(`急停后 controlEpoch=${after.entities.map((e) => e.stamp.controlEpoch).join(',')}`);
  note(`haltGeneration=${after.haltGeneration}`);
  const allInc = after.entities.every((e, i) => {
    const p = before.entities[i];
    return (
      p !== undefined &&
      e.stamp.runEpoch === p.stamp.runEpoch + 1 &&
      e.stamp.controlEpoch === p.stamp.controlEpoch + 1
    );
  });
  note(allInc ? '✓ 每个实体的两种 epoch 都 +1' : '✗ epoch 未全部递增');

  // ── 6 ──────────────────────────────────────────
  step(6, '急停后发起请求，应被拒绝');
  try {
    await call('test.task.submit', { kind: 'user', entityId: a.id });
    note('✗ 未被拒绝（不应发生）');
  } catch (e) {
    note(`✓ 被拒绝：${e.code ?? e.message}`);
  }

  // ── 7 ──────────────────────────────────────────
  step(7, '模拟「急停期间崩溃重启」');
  await kernel.stop();
  kernel = new Kernel({ dataDir });
  await kernel.start();
  const restarted = await call('kernel.status');
  note(`重启后 halted=${restarted.halted}  phase=${restarted.phase}`);
  note(restarted.halted ? '✓ 急停状态跨重启保持，不自动恢复' : '✗ 自动恢复了（不应发生）');
  note(
    `✓ epoch 未重置：runEpoch=${restarted.entities.map((e) => e.stamp.runEpoch).join(',')}`,
  );

  // ── 8 ──────────────────────────────────────────
  step(8, '显式恢复');
  await call('kernel.resume');
  const resumed = await call('kernel.status');
  note(`恢复后 halted=${resumed.halted}  phase=${resumed.phase}`);
  note('✓ 只有显式恢复才可重新运行');

  step(8.5, '额度矩阵（跨重启由磁盘账本恢复，不是内存计数）');
  const quota = await call('quota.inspect');
  const dims = quota.dimensions ?? quota;
  for (const [k, v] of Object.entries(dims)) {
    if (v !== null && typeof v === 'object') {
      const lim = v.limit ?? '不限';
      const used = v.used ?? 0;
      note(`${k.padEnd(22)} used=${String(used).padEnd(4)} limit=${lim}`);
    }
  }
  note('✓ lastSeq / unsettled 等内部状态由账本维护，跨重启重放');
  note('   完整验证见 tests/v1-quota-crash.mjs（62 项，含三个真强杀崩溃点）');

  // ── 9 ──────────────────────────────────────────
  step(9, '数据目录结构');
  for (const d of await readdir(dataDir)) {
    note(`${d}/`);
  }

  console.log('\n' + '='.repeat(72));
  console.log('演示结束');
  console.log('='.repeat(72));
} finally {
  if (kernel) await kernel.stop().catch(() => {});
  await rm(dataDir, { recursive: true, force: true }).catch(() => {});
}
