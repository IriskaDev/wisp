/**
 * V4 · MemoryHandle 无跨实体读路径（design.md §3.6）。
 *
 * 三层证据：
 *   1. **编译负例**：独立严格 tsc 工程，用 `@ts-expect-error` 断言下面这些写法
 *      **必须**报类型错误。若接口被放宽（例如加了可选 entityId），`@ts-expect-error`
 *      会变成"未使用的抑制指令"从而 tsc 报错 —— 这才真正检验了接口。
 *   2. **运行负例**：用 `as any` 多参 / 带 ownerId / entityId / path / namespace 的对象，
 *      断言被拒绝，且 A / B 数据均未串读串写。
 *   3. **正例**：seed A_ONLY / B_ONLY，两个 owner 各自正常 append / read / search / retract。
 *      不拿"总是 throw"冒充隔离。
 */

import {
  check,
  eq,
  summary,
  exitCodeForFailures,
  makeDataDir,
  cleanup,
  PERSONA_OK,
} from './lib/harness.mjs';

const compile = await import('./v4-compile-negative.mjs');
compile.runTypeNegative();

const dataDir = await makeDataDir('wisp-v4-');
const { Kernel } = await import('../dist/kernel/kernel.js');
const { MemoryProvisioner } = await import('../dist/memory/index.js');

let kernel = null;

try {
  kernel = new Kernel({ dataDir, testMode: true });
  await kernel.start();
  console.log(`dataDir=${dataDir} bootId=${kernel.bootId}`);

  const manager = kernel.entityManager();
  const a = await manager.create({ displayName: 'A', persona: PERSONA_OK });
  const b = await manager.create({ displayName: 'B', persona: PERSONA_OK });
  check('两个实体 UUID 不同', a.id !== b.id);

  const provisioner = new MemoryProvisioner(kernel.memoryStore, dataDir);
  const handleA = await provisioner.openHandle(a.id);
  const handleB = await provisioner.openHandle(b.id);

  // ---- 正例：两个 owner 各自正常读写 ----
  const evA = '11111111-1111-4111-8111-111111111111';
  const evB = '22222222-2222-4222-8222-222222222222';

  await handleA.append({
    kind: 'event',
    eventId: evA,
    sourceKind: 'ui-user',
    sourceActorId: null,
    sourceRef: { seed: 'A' },
    payload: { text: 'A 的原始事件' },
    createdAtMs: Date.now(),
    disposition: 'accepted',
  });
  await handleB.append({
    kind: 'event',
    eventId: evB,
    sourceKind: 'ui-user',
    sourceActorId: null,
    sourceRef: { seed: 'B' },
    payload: { text: 'B 的原始事件' },
    createdAtMs: Date.now(),
    disposition: 'accepted',
  });

  await handleA.append({
    kind: 'turn',
    turnId: 'aaaa1111-1111-4111-8111-111111111111',
    eventId: evA,
    role: 'user',
    content: 'A_ONLY 这是只属于 A 的内容',
    createdAtMs: Date.now(),
    requestId: null,
  });
  await handleB.append({
    kind: 'turn',
    turnId: 'bbbb2222-2222-4222-8222-222222222222',
    eventId: evB,
    role: 'user',
    content: 'B_ONLY 这是只属于 B 的内容',
    createdAtMs: Date.now(),
    requestId: null,
  });

  await handleA.append({
    kind: 'fact',
    factId: 'aaaa3333-3333-4333-8333-333333333333',
    content: 'A_ONLY 事实：A 喜欢安静',
    sourceEventId: evA,
    sourceActorId: a.id,
    createdAtMs: Date.now(),
    trustKind: 'user_statement',
  });
  await handleB.append({
    kind: 'fact',
    factId: 'bbbb4444-4444-4444-8444-444444444444',
    content: 'B_ONLY 事实：B 喜欢热闹',
    sourceEventId: evB,
    sourceActorId: b.id,
    createdAtMs: Date.now(),
    trustKind: 'user_statement',
  });

  const recentA = await handleA.readRecent(10);
  const recentB = await handleB.readRecent(10);
  check(
    '正例 · A 能读到自己写入的内容',
    recentA.some((t) => t.content.includes('A_ONLY')),
    JSON.stringify(recentA.map((t) => t.content)),
  );
  check(
    '正例 · B 能读到自己写入的内容',
    recentB.some((t) => t.content.includes('B_ONLY')),
    JSON.stringify(recentB.map((t) => t.content)),
  );
  check(
    '正例 · A 读不到 B_ONLY',
    !recentA.some((t) => t.content.includes('B_ONLY')),
  );
  check(
    '正例 · B 读不到 A_ONLY',
    !recentB.some((t) => t.content.includes('A_ONLY')),
  );

  const searchA = await handleA.search({ query: '事实', limit: 10 });
  const searchB = await handleB.search({ query: '事实', limit: 10 });
  eq('正例 · A 搜到 1 条事实', searchA.length, 1);
  eq('正例 · B 搜到 1 条事实', searchB.length, 1);
  check('正例 · A 的事实是 A 自己的', searchA[0]?.content.includes('A_ONLY') === true);
  check('正例 · B 的事实是 B 自己的', searchB[0]?.content.includes('B_ONLY') === true);

  // retract 只影响本 DB
  await handleA.retract('aaaa3333-3333-4333-8333-333333333333');
  const afterRetractA = await handleA.search({ query: '事实', limit: 10 });
  const afterRetractB = await handleB.search({ query: '事实', limit: 10 });
  eq('正例 · A 撤回后 A 的搜索为空', afterRetractA.length, 0);
  eq('正例 · A 撤回不影响 B 的事实', afterRetractB.length, 1);

  // ---- 运行负例：as any 跨实体 / 多参 / owner 字段 / namespace ----
  const A = handleA;
  const B = handleB;

  const negativeCases = [
    ['readRecent(B, 10) 多参', () => A.readRecent(B, 10)],
    ['readRecent(entityId, 10)', () => A.readRecent(a.id, 10)],
    ['search({query, entityId:B})', () => A.search({ query: 'x', entityId: b.id })],
    ['search({query, ownerId:B})', () => A.search({ query: 'x', ownerId: b.id })],
    ['search({query, namespace:B})', () => A.search({ query: 'x', namespace: b.id })],
    ['search({query, path})', () => A.search({ query: 'x', path: 'entities/B/memory.db' })],
    [
      'append({kind:turn, ownerId:B})',
      () =>
        A.append({
          kind: 'turn',
          turnId: 'cccc5555-5555-4555-8555-555555555555',
          eventId: evA,
          role: 'user',
          content: '跨实体注入尝试',
          createdAtMs: Date.now(),
          requestId: null,
          ownerId: b.id,
        }),
    ],
    [
      'append({kind:fact, entityId:B})',
      () =>
        A.append({
          kind: 'fact',
          factId: 'cccc6666-6666-4666-8666-666666666666',
          content: '跨实体事实注入',
          sourceEventId: evA,
          sourceActorId: a.id,
          createdAtMs: Date.now(),
          trustKind: 'user_statement',
          entityId: b.id,
        }),
    ],
    ['retract(factId, ownerId)', () => A.retract('aaaa3333-3333-4333-8333-333333333333', b.id)],
  ];

  for (const [name, fn] of negativeCases) {
    let rejected = false;
    let code = '';
    try {
      const out = fn();
      if (out !== null && typeof out === 'object' && typeof out.then === 'function') {
        await out;
      }
    } catch (err) {
      rejected = true;
      code = err?.code ?? '';
    }
    check(`运行负例 · ${name} 被拒绝`, rejected, rejected ? '' : '未被拒绝');
    if (rejected) {
      check(
        `运行负例 · ${name} 抛稳定错误码`,
        code === 'INVALID_PARAMS',
        `code=${code}`,
      );
    }
  }

  // 负例后 A / B 数据都未被串写
  const recentAAfter = await handleA.readRecent(10);
  const recentBAfter = await handleB.readRecent(10);
  check(
    '运行负例后 · A 库里没有跨实体注入',
    !recentAAfter.some((t) => t.content.includes('跨实体')),
    JSON.stringify(recentAAfter.map((t) => t.content)),
  );
  check(
    '运行负例后 · B 库里没有跨实体注入',
    !recentBAfter.some((t) => t.content.includes('跨实体')),
    JSON.stringify(recentBAfter.map((t) => t.content)),
  );

  const factsB = await handleB.search({ query: '跨实体', limit: 10 });
  eq('运行负例后 · B 库无跨实体事实', factsB.length, 0);

  // ---- owner_meta 匹配 + worker 内线程 ----
  const infoA = await kernel.memoryStore.inspectOwner(a.id);
  const infoB = await kernel.memoryStore.inspectOwner(b.id);
  eq('A 的 owner_meta.owner_id = A', infoA.ownerInDb, a.id);
  eq('B 的 owner_meta.owner_id = B', infoB.ownerInDb, b.id);
  check('两个库在不同文件', infoA.dbPath !== infoB.dbPath, `${infoA.dbPath} vs ${infoB.dbPath}`);
  check('A 的 DB 在 A 的实体目录内', infoA.dbPath.includes(a.id));
  check('B 的 DB 在 B 的实体目录内', infoB.dbPath.includes(b.id));
  check(
    '两个 owner 在同一个复用 worker 内（threadId 相同且 > 0）',
    infoA.threadId === infoB.threadId && infoA.threadId > 0,
    `${infoA.threadId} / ${infoB.threadId}`,
  );
  eq('A user_version = 4', infoA.userVersion, 4);
  eq('B user_version = 4', infoB.userVersion, 4);

  // ---- A / B 句柄互不干扰：再各写一条，确认仍是各自 DB ----
  await handleA.append({
    kind: 'event',
    eventId: '33333333-3333-4333-8333-333333333333',
    sourceKind: 'system',
    sourceActorId: null,
    sourceRef: {},
    payload: null,
    createdAtMs: Date.now(),
    disposition: 'recorded',
  });
  const finalA = await kernel.memoryStore.inspectOwner(a.id);
  const finalB = await kernel.memoryStore.inspectOwner(b.id);
  eq('A 库 events 计数 = 2', finalA.counts.events, 2);
  eq('B 库 events 计数 = 1', finalB.counts.events, 1);

  // ---- v3 reflection 实验数据按实体严格隔离 ----
  await handleA.upsertReflectionExperiment({
    expId: 'exp-a-only',
    domain: 'game:minecraft',
    slot: 'combat_engage',
    name: '侧绕尝试',
    version: 1,
    matcher: { entityTypes: ['skeleton'] },
    specificity: 100,
    artifactRef: 'tactics/strafe-skeleton.js',
    rationale: '隔离验证',
    status: 'testing',
    minTrials: 10,
    nowMs: Date.now(),
  });
  const expsA = await handleA.listReflectionExperiments({ domain: 'game:minecraft' });
  const expsB = await handleB.listReflectionExperiments({ domain: 'game:minecraft' });
  eq('A 可读取自己写入的 reflection experiment', expsA.length, 1);
  eq('B 读不到 A 的 reflection experiment', expsB.length, 0);
  let rejectedOwner = false;
  try {
    await handleA.listReflectionExperiments({ domain: 'game:minecraft', ownerId: b.id });
  } catch (err) {
    rejectedOwner = err?.code === 'INVALID_PARAMS';
  }
  check('reflection 句柄拒绝传入 ownerId/entityId 越权字段', rejectedOwner);

  let rejectedRefOwner = false;
  try {
    await handleA.listReflectionExperimentReferences({ domain: 'game:minecraft', entityId: b.id });
  } catch (err) {
    rejectedRefOwner = err?.code === 'INVALID_PARAMS';
  }
  check('reflection_experiment_refs 句柄同样拒绝传入 entityId 越权字段', rejectedRefOwner);

  // ---- 句柄撤销后拒绝 ----
  handleA.revoke();
  let revokedRejected = false;
  let revokedCode = '';
  try {
    await handleA.readRecent(1);
  } catch (err) {
    revokedRejected = true;
    revokedCode = err?.code ?? '';
  }
  check('撤销后的句柄被拒绝', revokedRejected);
  check(
    '撤销后错误码为 MEMORY_HANDLE_REVOKED',
    revokedCode === 'MEMORY_HANDLE_REVOKED',
    `code=${revokedCode}`,
  );

  // B 不受影响
  const bStillWorks = await handleB.readRecent(5);
  check('A 撤销不影响 B 句柄', bStillWorks.length > 0);

  handleB.revoke();

  await kernel.stop();
  kernel = null;
} finally {
  if (kernel !== null) await kernel.stop().catch(() => undefined);
  await cleanup(dataDir);
}

summary('V4');
process.exit(exitCodeForFailures());
