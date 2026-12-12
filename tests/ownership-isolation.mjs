/**
 * 补充用例 E · 数据归属与正文隔离（design.md §1.2 末段、§1.4、risks M7 / M6 / P5）。
 *
 * 覆盖：
 *   - 正文只在对应实体的 memory.db / transcripts；全局账本 / 指标 / stderr 不含正文
 *   - 转录每条记录带 personaFingerprint / 两个版本 / 八段计量
 *   - window-only：仍写事件与近期对话，但**不 search、不注入长期事实**
 *   - 人格文件运行期不被模型改写（原字节不变）
 *   - 保护段装不下 → CONTEXT_BUDGET_FAILURE，且**不 reserve、不调用**
 *   - 实体删除后 transcripts 仍只在该实体目录
 */

import { readdir, readFile, writeFile } from 'node:fs/promises';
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
  repoRoot,
} from './lib/harness.mjs';

const { Kernel } = await import('../dist/kernel/kernel.js');
const { DEFAULT_POLICY } = await import('../dist/kernel/policy.js');
const { DEFAULT_MODEL_PARAMS } = await import('../dist/entity/schema.js');
const { SessionDistiller } = await import('../dist/memory/distiller.js');

const SECRETS = {
  a: 'A_SECRET_MARKER_7f3a「只属于A的正文」',
  b: 'B_SECRET_MARKER_9c1d「只属于B的正文」',
};

const LIMITS = {
  global: { requestsPerMinute: 100, requestsPerHour: 100 },
  entityDefaults: { requestsPerMinute: 100, requestsPerHour: 100 },
};

const dataDir = await makeDataDir('wisp-own-');
const limits = await writeLimits(dataDir, LIMITS);
let kernel = null;

try {
  kernel = await spawnKernel({ dataDir, limitsFile: limits, testMode: true, stubMode: 'respond' });
  console.log(`dataDir=${dataDir} bootId=${kernel.bootId}`);

  const a = await kernel.must('entity.create', {
    displayName: 'A',
    persona: {
      identity: `我是 A。${SECRETS.a}\n`,
      conduct: `先确认需求。${SECRETS.a}\n`,
      speechStyle: '唔，先确认下，你要哪份文件？\n',
      relationships: '',
    },
  });
  const b = await kernel.must('entity.create', {
    displayName: 'B',
    persona: {
      identity: `我是 B。${SECRETS.b}\n`,
      conduct: `先确认需求。${SECRETS.b}\n`,
      speechStyle: '唔，先问一下，你要哪个版本？\n',
      relationships: '',
    },
  });

  check('两个实体指纹不同', a.fingerprint !== b.fingerprint);

  // ---- 各自对话 ----
  const aSend = await kernel.must('user.send', {
    entityId: a.id,
    text: `A 的用户消息 ${SECRETS.a}`,
  });
  const bSend = await kernel.must('user.send', {
    entityId: b.id,
    text: `B 的用户消息 ${SECRETS.b}`,
  });
  eq('A 对话成功', aSend.resultCode, 'ok');
  eq('B 对话成功', bSend.resultCode, 'ok');

  // =====================================================================
  // 1. 全局账本 / 指标不含正文
  // =====================================================================
  console.log('\n=== 1. 全局文件不含正文 ===');
  const journalRaw = await readFile(join(dataDir, 'kernel', 'quota.journal'), 'latin1');
  check('kernel/quota.journal 不含 A 的正文', !journalRaw.includes(SECRETS.a));
  check('kernel/quota.journal 不含 B 的正文', !journalRaw.includes(SECRETS.b));

  const stateRaw = await readFile(join(dataDir, 'kernel', 'state.json'), 'utf8');
  check('kernel/state.json 不含正文', !stateRaw.includes(SECRETS.a) && !stateRaw.includes(SECRETS.b));

  const metrics = await kernel.must('kernel.metrics');
  const metricsText = JSON.stringify(metrics);
  check('kernel.metrics 不含 A 的正文', !metricsText.includes(SECRETS.a));
  check('kernel.metrics 不含 B 的正文', !metricsText.includes(SECRETS.b));

  const stderr = kernel.stderrText();
  check('内核 stderr 不含正文', !stderr.includes(SECRETS.a) && !stderr.includes(SECRETS.b));

  // telemetry 目录只允许无正文指标
  const telemetryFiles = await readdir(join(dataDir, 'telemetry')).catch(() => []);
  for (const f of telemetryFiles) {
    const content = await readFile(join(dataDir, 'telemetry', f), 'utf8').catch(() => '');
    check(`telemetry/${f} 不含正文`, !content.includes(SECRETS.a) && !content.includes(SECRETS.b));
  }

  // =====================================================================
  // 2. transcripts 只在本实体目录
  // =====================================================================
  console.log('\n=== 2. transcripts 归属 ===');
  const transcriptDirA = join(dataDir, 'entities', a.id, 'transcripts');
  const transcriptDirB = join(dataDir, 'entities', b.id, 'transcripts');

  const filesA = await readdir(transcriptDirA);
  const filesB = await readdir(transcriptDirB);
  eq('A 有 1 个转录文件', filesA.length, 1);
  eq('B 有 1 个转录文件', filesB.length, 1);
  check('A 的转录按 bootId 命名', filesA[0]?.startsWith(kernel.bootId) === true, filesA[0]);

  const transcriptA = await readFile(join(transcriptDirA, filesA[0]), 'utf8');
  const transcriptB = await readFile(join(transcriptDirB, filesB[0]), 'utf8');

  check('A 的转录含 A 的正文', transcriptA.includes(SECRETS.a));
  check('A 的转录**不含** B 的正文', !transcriptA.includes(SECRETS.b));
  check('B 的转录含 B 的正文', transcriptB.includes(SECRETS.b));
  check('B 的转录**不含** A 的正文', !transcriptB.includes(SECRETS.a));

  // 每条转录记录的必填字段
  const recA = JSON.parse(transcriptA.trim().split('\n')[0]);
  const requiredKeys = [
    'schemaVersion',
    'bootId',
    'requestId',
    'entityId',
    'taskType',
    'providerId',
    'modelId',
    'paramsSnapshot',
    'configVersion',
    'runEpoch',
    'controlEpoch',
    'personaFingerprint',
    'systemConstraintsVersion',
    'assemblyOrderVersion',
    'meter',
    'sentEventIds',
    'resultCode',
    'usage',
    'prompt',
    'rawResponse',
    'segments',
    'recordedAtMs',
  ];
  for (const key of requiredKeys) {
    check(`转录记录含字段 ${key}`, key in recA, `缺少 ${key}`);
  }
  eq('转录 schemaVersion = 1', recA.schemaVersion, 1);
  eq('转录 entityId 是 A', recA.entityId, a.id);
  eq('转录 personaFingerprint 与实体一致', recA.personaFingerprint, a.fingerprint);
  eq('转录 meter = approx-token-v1', recA.meter, 'approx-token-v1');
  check('转录 systemConstraintsVersion 是内容摘要', String(recA.systemConstraintsVersion).startsWith('sha256:'));
  check('转录 assemblyOrderVersion 是内容摘要', String(recA.assemblyOrderVersion).startsWith('sha256:'));
  eq('转录 sentEventIds 恰好 1 条', recA.sentEventIds.length, 1);
  eq('转录八段计量齐全', recA.segments.length, 8);
  eq(
    '八段顺序与 persona-config 一致',
    recA.segments.map((s) => s.name).join(','),
    'system,identity,speechStyle,conduct,relationships,environment,memory,recent',
  );
  check(
    '受保护段 afterUnits = beforeUnits（未被裁剪）',
    ['system', 'identity', 'speechStyle', 'conduct', 'relationships'].every((name) => {
      const seg = recA.segments.find((s) => s.name === name);
      return seg !== undefined && seg.afterUnits === seg.beforeUnits && seg.truncated === false;
    }),
    JSON.stringify(recA.segments.filter((s) => s.truncated)),
  );

  // =====================================================================
  // 3. window-only 不注入长期事实
  // =====================================================================
  console.log('\n=== 3. window-only ===');
  const c = await kernel.must('entity.create', {
    displayName: 'C',
    persona: PERSONA_OK,
    flags: { memory: 'window-only', idle: false },
  });

  // 先用 test.memory.append-event + 手工事实 seed（控制面写库不算模型检索）
  const seededEvent = await kernel.must('test.memory.append-event', {
    entityId: c.id,
    payload: { text: 'WINDOW_ONLY_FACT_SOURCE' },
  });
  void seededEvent;

  // 检查 C 的 flags 被持久化
  const cConfig = (await kernel.must('entity.list')).entities.find((e) => e.entityId === c.id);
  check('window-only 实体已创建', cConfig !== undefined);

  const cSend = await kernel.must('user.send', { entityId: c.id, text: 'window-only 的对话' });
  eq('window-only 实体仍能正常对话', cSend.resultCode, 'ok');

  const cInspect = await kernel.must('memory.inspect', { entityId: c.id });
  check(
    'window-only 仍写事件与近期对话',
    cInspect.counts.events >= 1 && cInspect.counts.turns >= 1,
    JSON.stringify(cInspect.counts),
  );

  const cTranscriptFiles = await readdir(join(dataDir, 'entities', c.id, 'transcripts'));
  const cTranscript = await readFile(
    join(dataDir, 'entities', c.id, 'transcripts', cTranscriptFiles[0]),
    'utf8',
  );
  const cRec = JSON.parse(cTranscript.trim().split('\n')[0]);
  const memorySeg = cRec.segments.find((s) => s.name === 'memory');
  eq(
    'window-only 的 memory 段保留 0 条事实（不 search 长期事实）',
    memorySeg.retainedEnvelopeIds.length,
    0,
  );

  // =====================================================================
  // 4. 人格文件运行期不被改写
  // =====================================================================
  console.log('\n=== 4. 人格文件只读 ===');
  const identityPath = join(dataDir, 'entities', a.id, 'persona', 'IDENTITY.md');
  const identityBefore = await readFile(identityPath, 'utf8');

  // 再跑几轮对话（模型会产出 respond）
  await kernel.must('user.send', { entityId: a.id, text: '第二轮' });
  await kernel.must('test.action.try', {
    entityId: a.id,
    stamp: (await kernel.must('kernel.status')).entities.find((e) => e.entityId === a.id).stamp,
  });

  const identityAfter = await readFile(identityPath, 'utf8');
  eq('多轮对话后 IDENTITY.md 原字节不变', identityAfter, identityBefore);

  const personaInspectA = await kernel.must('persona.inspect', { entityId: a.id });
  eq('persona.inspect 指纹与创建时一致', personaInspectA.fingerprint, a.fingerprint);
  check(
    'persona.inspect 给出四文件规范化长度',
    Object.keys(personaInspectA.bytes).length === 4,
    JSON.stringify(personaInspectA.bytes),
  );
  check(
    'persona.inspect 读出两个内容派生版本',
    String(personaInspectA.systemConstraintsVersion).startsWith('sha256:') &&
      String(personaInspectA.assemblyOrderVersion).startsWith('sha256:'),
  );

  // =====================================================================
  // 5. context_budget_failure：受保护段装不下 → 不 reserve、不调用
  // =====================================================================
  console.log('\n=== 5. context_budget_failure ===');
  const beforeBudgetMetrics = await kernel.must('kernel.metrics');
  const beforeBudgetQuota = await kernel.must('quota.inspect', {});

  // 造一个上下文窗口极小、人格又装不下的实体
  const tiny = await kernel.must('entity.create', {
    displayName: 'tiny',
    persona: PERSONA_OK,
    model: { params: { contextWindowTokens: 64, maxOutputTokens: 8 } },
  });

  const tinySend = await kernel.call('user.send', {
    entityId: tiny.id,
    text: '这条消息本身不长，但受保护人格装不下',
  });
  eq(
    '受保护输入装不下 → CONTEXT_BUDGET_FAILURE',
    tinySend.error?.data?.code,
    'CONTEXT_BUDGET_FAILURE',
  );

  const afterBudgetMetrics = await kernel.must('kernel.metrics');
  const afterBudgetQuota = await kernel.must('quota.inspect', {});

  eq(
    'context_budget_failure 没有产生 Gateway 调用',
    afterBudgetMetrics.gateway.actualInvokeCount - beforeBudgetMetrics.gateway.actualInvokeCount,
    0,
  );
  eq(
    'context_budget_failure 没有产生新 reserve',
    afterBudgetQuota.lastSeq - beforeBudgetQuota.lastSeq,
    0,
  );
  eq(
    'context_budget_failure 后槽已释放',
    afterBudgetMetrics.scheduler.slots.global,
    0,
  );

  await kernel.gracefulStop();
  kernel = null;
} finally {
  if (kernel !== null) await kernel.hardKill().catch(() => undefined);
  await cleanup(dataDir);
}

// =====================================================================
// 6. R1 上下文策略重构：64K 默认窗口、存量 8192 -> null 迁移与严格 POLICY_MISMATCH
// =====================================================================
console.log('\n=== 6. Context 策略默认值、存量 8192 迁移与上限钳制 ===');
{
  eq('DEFAULT_MODEL_PARAMS.contextWindowTokens 默认 null（自动跟随模型）', DEFAULT_MODEL_PARAMS.contextWindowTokens, null);
  eq('DEFAULT_POLICY.request.maxInputTokens 默认 null', DEFAULT_POLICY.request.maxInputTokens, null);

  const migDir = await makeDataDir('wisp-ctx-mig-');
  const explicitDir = await makeDataDir('wisp-ctx-exp8192-');
  const capDir = await makeDataDir('wisp-ctx-cap512-');
  let migKernel = null;
  let expKernel = null;
  let capKernel = null;

  try {
    // 6a. 首次初始化后在磁盘写入存量 legacy request.maxInputTokens = 8192
    migKernel = await spawnKernel({ dataDir: migDir, testMode: true, stubMode: 'respond' });
    await migKernel.gracefulStop();
    migKernel = null;

    const schedulerPath = join(migDir, 'kernel', 'scheduler.json');
    const legacyPolicy = JSON.parse(await readFile(schedulerPath, 'utf8'));
    legacyPolicy.request = { maxInputTokens: 8192 };
    await writeFile(schedulerPath, `${JSON.stringify(legacyPolicy, null, 2)}\n`, 'utf8');

    // 不传 --limits 重启：迁移 8192 -> null 并持久化，真实 arona 人格默认 65536 对话成功
    migKernel = await spawnKernel({ dataDir: migDir, testMode: true, stubMode: 'respond' });
    const migratedPolicy = JSON.parse(await readFile(schedulerPath, 'utf8'));
    eq('存量 legacy scheduler.json (8192) 无覆盖重启时已迁移为 null', migratedPolicy.request.maxInputTokens, null);

    const aronaDir = join(repoRoot, 'examples', 'personas', 'arona');
    const aronaCreated = await migKernel.must('entity.create', {
      displayName: 'Arona',
      persona: {
        identity: await readFile(join(aronaDir, 'IDENTITY.md'), 'utf8'),
        speechStyle: await readFile(join(aronaDir, 'SPEECH_STYLE.md'), 'utf8'),
        conduct: await readFile(join(aronaDir, 'CONDUCT.md'), 'utf8'),
        relationships: await readFile(join(aronaDir, 'RELATIONSHIPS.md'), 'utf8'),
      },
    });
    const aronaInspect = await migKernel.must('entity.inspect', { entityId: aronaCreated.id });
    eq(
      'arona 创建省略 contextWindowTokens 时展开为 null（自动跟随模型）',
      aronaInspect?.model?.params?.contextWindowTokens,
      null,
    );
    // 自动模式下有效窗口由四级解析给出：`stub` 命中内置目录的 64K 基线。
    eq(
      'arona 自动模式有效窗口来自 model-catalog（stub → 65536）',
      aronaInspect?.model?.effectiveContextWindowTokens,
      65536,
    );
    eq(
      'arona 自动模式窗口来源标注为 model-catalog',
      aronaInspect?.model?.contextWindowSource,
      'model-catalog',
    );
    const aronaSend = await migKernel.must('user.send', {
      entityId: aronaCreated.id,
      text: '老师测试阿罗娜默认自动上下文窗口是否正常回应',
    });
    eq('真实 examples/personas/arona 自动窗口下对话成功', aronaSend.resultCode, 'ok');
    await migKernel.gracefulStop();
    migKernel = null;

    // 6b. 严格 POLICY_MISMATCH：迁移后带不同 --limits 重启必须拒收
    let mismatchCode = null;
    const mismatchKernel = new Kernel({
      dataDir: migDir,
      testMode: true,
      limitsOverride: { request: { maxInputTokens: 4096 } },
    });
    try {
      await mismatchKernel.start();
    } catch (err) {
      mismatchCode = err?.code ?? null;
    } finally {
      await mismatchKernel.stop().catch(() => undefined);
    }
    eq('POLICY_MISMATCH 约束在重构后严格保留', mismatchCode, 'POLICY_MISMATCH');

    // 6c. 显式配置 8192 时不触发存量迁移，reboot 后仍保持 8192
    const init8192 = new Kernel({
      dataDir: explicitDir,
      testMode: true,
      limitsOverride: { request: { maxInputTokens: 8192 } },
    });
    await init8192.start();
    await init8192.stop();

    expKernel = new Kernel({
      dataDir: explicitDir,
      testMode: true,
      limitsOverride: { request: { maxInputTokens: 8192 } },
    });
    await expKernel.start();
    eq('显式指定 request.maxInputTokens=8192 时不做静默迁移', expKernel.requirePolicy().request.maxInputTokens, 8192);
    await expKernel.stop();
    expKernel = null;

    // 6d. 显式 request.maxInputTokens=512 时强制钳制预算、带出诊断来源且不产生 reserve/invoke；SessionDistiller 同样受控
    capKernel = new Kernel({
      dataDir: capDir,
      testMode: true,
      limitsOverride: {
        global: { requestsPerMinute: 100, requestsPerHour: 100 },
        entityDefaults: { requestsPerMinute: 100, requestsPerHour: 100 },
        request: { maxInputTokens: 512 },
      },
    });
    await capKernel.start();
    const capEnt = await capKernel.createEntity({
      displayName: 'Cap512',
      persona: PERSONA_OK,
    });
    const capRt = capKernel.entityManager().require(capEnt.id);
    eq('未传 contextWindowTokens 创建实体默认 null（自动）', capRt.config.model.params.contextWindowTokens, null);

    const beforeCapQuota = capKernel.ledger.snapshot().reserves.length;
    const beforeCapInvokes = capKernel.primaryStub.requests.length;
    let capErr = null;
    try {
      await capKernel.actor(capEnt.id).sendUserMessage('验'.repeat(500));
    } catch (err) {
      capErr = err;
    }
    eq('显式 maxInputTokens=512 拦截超限输入为 CONTEXT_BUDGET_FAILURE', capErr?.code, 'CONTEXT_BUDGET_FAILURE');
    eq('预算诊断明确归因为 policy', capErr?.data?.budgetSource, 'policy');
    eq('预算诊断记录实体有效窗口（自动模式解析为 65536）', capErr?.data?.entityContextWindowTokens, 65536);
    eq('预算诊断记录 policyMaxInputTokens=512', capErr?.data?.policyMaxInputTokens, 512);
    eq('strategy-cap 拦截前 zero reserve', capKernel.ledger.snapshot().reserves.length - beforeCapQuota, 0);
    eq('strategy-cap 拦截前 zero invoke', capKernel.primaryStub.requests.length - beforeCapInvokes, 0);

    // 验证 SessionDistiller 也尊崇显式 policy maxInputTokens=64 钳制
    const capStateEntry = capKernel.state.entities[capEnt.id];
    const tinyDistiller = new SessionDistiller({
      scheduler: capKernel.scheduler,
      fence: capKernel.fence(),
      gate: capKernel.gate(),
      maxInputTokens: 64,
      getEntityRuntime: (id) =>
        id === capEnt.id
          ? {
              config: capRt.config,
              persona: capRt.persona,
              handle: capRt.handle,
              status: capStateEntry.status,
              stamp: {
                bootId: capKernel.bootId,
                entityId: capEnt.id,
                runEpoch: capStateEntry.runEpoch,
                controlEpoch: capStateEntry.controlEpoch,
                configVersion: capRt.config.configVersion,
                personaFingerprint: capRt.config.persona.fingerprint,
                session: null,
              },
              entityPolicy: capKernel.requirePolicy().entityDefaults,
            }
          : null,
    });
    const distillOut = await tinyDistiller.distillBatch({
      batchId: 'batch-cap-64',
      entityId: capEnt.id,
      pluginId: 'test-plugin',
      gameId: 'test-game',
      saveKey: 'save-cap',
      worldKey: 'world-cap',
      worldLabel: 'cap-world',
      reason: 'periodic',
      batchIndex: 1,
      startedAtMs: 1_000,
      endedAtMs: 61_000,
      items: [
        {
          eventId: 'ev-cap-1',
          sourceKind: 'observation',
          sourceActorId: null,
          text: '高显著超长内容验证提炼预算裁剪边界',
          timestampMs: 2_000,
          salience: 'high',
          isSpeech: false,
        },
        {
          eventId: 'ev-cap-2',
          sourceKind: 'observation',
          sourceActorId: null,
          text: '第二条事件',
          timestampMs: 3_000,
          salience: 'normal',
          isSpeech: false,
        },
        {
          eventId: 'ev-cap-3',
          sourceKind: 'observation',
          sourceActorId: null,
          text: '第三条事件',
          timestampMs: 4_000,
          salience: 'normal',
          isSpeech: false,
        },
      ],
    });
    eq('SessionDistiller 尊崇显式 maxInputTokens=64 被预算门槛拒绝', distillOut.status, 'scheduler-rejected');
    check(
      'SessionDistiller 拒绝原因为 CONTEXT_BUDGET_FAILURE / 预算超限',
      String(distillOut.reason ?? '').includes('预算') || String(distillOut.reason ?? '').includes('CONTEXT_BUDGET_FAILURE'),
      distillOut.reason,
    );

    await capKernel.stop();
    capKernel = null;
  } finally {
    if (migKernel !== null) await migKernel.hardKill().catch(() => undefined);
    if (expKernel !== null) await expKernel.stop().catch(() => undefined);
    if (capKernel !== null) await capKernel.stop().catch(() => undefined);
    await cleanup(migDir);
    await cleanup(explicitDir);
    await cleanup(capDir);
  }
}

summary('数据归属与正文隔离');
process.exit(exitCodeForFailures());
