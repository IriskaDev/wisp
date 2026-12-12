/**
 * 实体回收站（`entity.mark-deleting` / `entity.restore` / `entity.purge`）—— 验什么与为什么这么验。
 *
 * ## 这条链路要守住的东西
 *
 * 1. **列表分离与不可用**：移入回收站后，`require` / `user.send` / `entity.update` /
 *    `entity.set-status` 必须全部拒绝，但 `entity.list` 仍要能看到它
 *    （界面的回收站列表就是读这份数据）。
 * 2. **恢复真的能恢复**：重启往返之后，`entity.inspect` / `memory.read-recent` /
 *    `user.send` 全部可用，且**原记忆完整保留**；删除前发出的旧 `WorkStamp`
 *    必须继续失效（双 epoch 递增）。
 * 3. **彻底删除是真的物理删除**：`entities/<id>` 从磁盘消失、`entity.list` 与
 *    `orphanIds` 都不再包含它、重启后不复活、此前被它引用的服务商可以正常删除。
 * 4. **状态机不可绕过**：`active` / `paused` 直接 `restore` / `purge` 一律
 *    `INVALID_STATE`；`deleting` 经 `entity.set-status` 复活仍是 `ENTITY_UNAVAILABLE`
 *    （V12 不退化）。
 * 5. **崩溃自愈**：`entities/.purging-<id>` 两种残留形态（状态里还有 / 已没有）
 *    在重启后分别被还原与清扫，绝不出现「内核拒绝启动」。
 * 6. **迟到转录不重建目录**：`ExperimentRecorder.record` 对已 purge 的实体是 no-op。
 *
 * ## 为什么必须在**真实子进程**上验一部分
 *
 * 「重新打开 SQLite、目录真的被删掉、重启后不复活」这三件事都发生在
 * worker 线程与真实文件系统上。进程内 `Kernel` 也能造出这些状态，但
 * 「Windows 上句柄没释放 → rename 失败」这类问题恰恰要在真实的
 * `DatabaseSync` 打开过的目录上才暴露。所以第 3、5 组用 `spawnKernel`
 * 起真实子进程；第 1、2、4、6 组用进程内 `Kernel` 直接观察 epoch 与句柄。
 *
 * ## 覆盖分组
 *
 *   A. 进程内：软删除语义、不可用面、列表可见性
 *   B. 进程内：恢复（记忆保留、双 epoch 递增、旧 stamp 失效、Actor 重建）
 *   C. 进程内：状态机非法调用防护
 *   D. 子进程：跨重启恢复 + 彻底删除（磁盘 / 列表 / orphan / 服务商解绑）
 *   E. 子进程：`.purging-*` 崩溃自愈两场景
 *   F. 进程内：迟到转录不得重建已删除目录
 */

import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  check,
  eq,
  exists,
  spawnKernel,
  summary,
  exitCodeForFailures,
} from './lib/harness.mjs';

const { Kernel } = await import('../dist/kernel/kernel.js');
const { ExperimentRecorder } = await import('../dist/telemetry/index.js');

/** 四文件齐全、SPEECH_STYLE 含合法追问短句。 */
const PERSONA_OK = {
  identity: '你是回收站用例伙伴。\n用户提过的事要记住。\n',
  conduct: '先理解再回答；不确定时如实说不知道。\n',
  speechStyle: '回答简洁。你想让我先看哪个文件呢？要不要我先说说之前的安排？\n',
  relationships: '用户：老朋友。\n',
};

const created = [];

async function makeDataDir(prefix = 'wisp-recycle-') {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  created.push(dir);
  return dir;
}

/** 某实体目录是否存在。 */
async function entityDirExists(dataDir, entityId) {
  return exists(join(dataDir, 'entities', entityId));
}

async function createEntity(kernel, displayName, providerId) {
  return kernel.createEntity({
    displayName,
    model: {
      ...(providerId === undefined ? {} : { providerId }),
      modelId: 'stub-v0',
    },
    persona: PERSONA_OK,
  });
}

// ---------------------------------------------------------------------------
// A / B / C / F：进程内 Kernel
// ---------------------------------------------------------------------------

{
  const dataDir = await makeDataDir();
  let kernel = null;
  try {
    kernel = new Kernel({ dataDir, testMode: true, stubMode: 'respond' });
    await kernel.start();
    check('A0 内核启动', kernel.status().phase === 'running', String(kernel.status().phase));

    const provider = await kernel.providers.create({
      displayName: '回收站用例提供商',
      baseUrl: 'https://api.example.invalid/v1',
    });
    // 进程内 `ProviderService.create` 也返回摘要信封（`{ provider: {...} }`）。
    const providerId = provider.provider?.id ?? provider.id;

    // testMode 下网关只解析注入的 `stub`：这个实体走默认提供商，
    // 因为 A/B 组要真的发一轮对话来验「记忆没丢」。
    const entity = await createEntity(kernel, '回收站用例伙伴');
    const entityId = entity.id;
    void providerId;

    // 先写一条可回读的记忆：恢复之后要能读回来，才算「记忆没丢」。
    const firstTurn = await kernel.actor(entityId).sendUserMessage('记住：我最喜欢的饮料是乌龙茶。');
    eq('A1 删除前对话成功', firstTurn.resultCode, 'ok');
    const beforeTurns = await kernel.control.dispatch('memory.read-recent', {
      entityId,
      limit: 10,
    });
    const beforeCount = Array.isArray(beforeTurns.turns) ? beforeTurns.turns.length : 0;
    check('A2 删除前能读到对话记录', beforeCount > 0, `turns=${beforeCount}`);

    // 抓一份删除前的 stamp：恢复后它必须仍然失效。
    const stampBefore = kernel.actor(entityId).currentStamp();

    // ---- A. 软删除 ----
    const marked = await kernel.control.dispatch('entity.mark-deleting', { entityId });
    eq('A3 mark-deleting 返回 status=deleting', marked.status, 'deleting');
    eq('A4 mark-deleting 不冒充删除数据', marked.dataDeleted, false);
    eq('A5 mark-deleting 撤销句柄', marked.revoked, true);

    // 回收站里的实体不再有可用句柄：这是 purge 能在 Windows 上删目录的前提。
    eq('A6 回收站实体不再持有记忆句柄', kernel.entityManager().get(entityId)?.handle, null);

    const listAfterDelete = await kernel.control.dispatch('entity.list', {});
    const listedRow = listAfterDelete.entities.find((e) => e.entityId === entityId);
    check(
      'A7 entity.list 仍返回回收站实体（界面要靠它渲染回收站）',
      listedRow !== undefined,
      JSON.stringify(listAfterDelete.entities.map((e) => e.entityId)),
    );
    eq('A8 列表里该实体状态为 deleting', listedRow?.status, 'deleting');

    const inspectWhileTrashed = await kernel.control.dispatch('entity.inspect', { entityId }).then(
      () => null,
      (err) => err,
    );
    eq(
      'A9 回收站实体 inspect 被拒',
      inspectWhileTrashed?.code ?? null,
      'ENTITY_UNAVAILABLE',
    );

    const updateWhileTrashed = await kernel.control
      .dispatch('entity.update', { entityId, displayName: '改名试试' })
      .then(
        () => null,
        (err) => err,
      );
    eq(
      'A10 回收站实体 entity.update 被拒',
      updateWhileTrashed?.code ?? null,
      'ENTITY_UNAVAILABLE',
    );

    const sendWhileTrashed = await kernel.control
      .dispatch('user.send', { entityId, text: '回收站里不该跑' })
      .then(
        () => null,
        (err) => err,
      );
    eq(
      'A11 回收站实体 user.send 被拒',
      sendWhileTrashed?.code ?? null,
      'ENTITY_UNAVAILABLE',
    );

    const setStatusWhileTrashed = await kernel.control
      .dispatch('entity.set-status', { entityId, status: 'active' })
      .then(
        () => null,
        (err) => err,
      );
    eq(
      'A12 deleting 经 set-status 复活仍被拒（V12 不退化）',
      setStatusWhileTrashed?.code ?? null,
      'ENTITY_UNAVAILABLE',
    );

    // ---- B. 恢复 ----
    const restored = await kernel.control.dispatch('entity.restore', { entityId });
    eq('B1 restore 返回 status=active', restored.status, 'active');
    check(
      'B2 restore 双 epoch 递增（旧 WorkStamp 继续失效）',
      restored.runEpoch > marked.runEpoch && restored.controlEpoch > marked.controlEpoch,
      `before=${marked.runEpoch}/${marked.controlEpoch} after=${restored.runEpoch}/${restored.controlEpoch}`,
    );

    // 行为层证明旧戳确实失效：只断言「字段变大了」是测实现细节 ——
    // 万一 Arbiter 的判定回归（例如漏比 runEpoch），戳照样在变大，
    // 而迟到结果照样能提交。这里走真实的拒绝/放行分支。
    const stampAfter = kernel.actor(entityId).currentStamp();
    check(
      'B3 恢复后 runEpoch 递增使在飞旧工作失效',
      stampAfter.runEpoch > stampBefore.runEpoch,
      `${String(stampBefore.runEpoch)} → ${String(stampAfter.runEpoch)}`,
    );
    check(
      'B4 恢复后 controlEpoch 同步递增',
      stampAfter.controlEpoch > stampBefore.controlEpoch,
      `${String(stampBefore.controlEpoch)} → ${String(stampAfter.controlEpoch)}`,
    );

    const staleTry = await kernel.control.dispatch('test.action.try', {
      entityId,
      stamp: stampBefore,
    });
    eq(
      'B4a 恢复后旧 WorkStamp 提交动作被拒',
      staleTry?.accepted ?? null,
      false,
    );
    const freshTry = await kernel.control.dispatch('test.action.try', { entityId });
    eq(
      'B4b 恢复后新 WorkStamp 提交同一动作被放行（证明拒绝来自印记而非其他闸门）',
      freshTry?.executed ?? null,
      true,
    );

    // 句柄必须换了一把可用的新句柄：复用被撤销的旧句柄会直接 MEMORY_HANDLE_REVOKED。
    const handleAfter = kernel.entityManager().get(entityId)?.handle;
    check(
      'B5 恢复后重新持有记忆句柄',
      handleAfter !== null && handleAfter !== undefined,
      handleAfter === null || handleAfter === undefined ? 'handle=null' : 'handle 已重建',
    );

    const inspectAfterRestore = await kernel.control.dispatch('entity.inspect', { entityId });
    eq('B6 恢复后 inspect 可用', inspectAfterRestore.entityId, entityId);

    const turnsAfterRestore = await kernel.control.dispatch('memory.read-recent', {
      entityId,
      limit: 10,
    });
    const afterCount = Array.isArray(turnsAfterRestore.turns) ? turnsAfterRestore.turns.length : 0;
    check(
      'B7 恢复后原记忆完整保留',
      afterCount >= beforeCount,
      `before=${beforeCount} after=${afterCount}`,
    );

    const turnAfterRestore = await kernel.actor(entityId).sendUserMessage('刚才那个饮料是什么？');
    eq('B8 恢复后对话可用', turnAfterRestore.resultCode, 'ok');

    check(
      'B9 恢复后实体目录仍在磁盘上',
      await entityDirExists(dataDir, entityId),
      join(dataDir, 'entities', entityId),
    );

    // ---- B10：恢复 → 再移入 → 立即恢复（快速连点竞态）----
    // 这是回收站最容易出问题的一组动作序列：`markDeleting` 会撤销句柄并异步
    // detach 作用域，紧接着的 `restore` 必须等到那次 detach 收尾、并**重建**
    // 一个新的 Actor（而不是复用持有已撤销句柄的旧 Actor）。若这一点回归，
    // 恢复后的第一条消息会直接 `MEMORY_HANDLE_REVOKED`。
    const quickDelete = await kernel.control.dispatch('entity.mark-deleting', { entityId });
    eq('B10a 快速连环：再次移入回收站成功', quickDelete.status, 'deleting');
    const quickRestore = await kernel.control.dispatch('entity.restore', { entityId });
    eq('B10b 快速连环：立即恢复成功', quickRestore.status, 'active');
    check(
      'B10c 快速连环：第二次恢复的 epoch 继续严格递增',
      quickRestore.runEpoch > quickDelete.runEpoch &&
        quickRestore.controlEpoch > quickDelete.controlEpoch,
      `${String(quickDelete.runEpoch)}/${String(quickDelete.controlEpoch)} → ` +
        `${String(quickRestore.runEpoch)}/${String(quickRestore.controlEpoch)}`,
    );
    // 真正的落地证明：恢复后能立刻发消息（句柄与作用域都必须是新的）
    const quickTurn = await kernel.actor(entityId).sendUserMessage('我刚被恢复，你还记得吗？');
    eq('B10d 快速连环：恢复后第一条消息成功', quickTurn.resultCode, 'ok');
    const quickTurns = await kernel.control.dispatch('memory.read-recent', { entityId, limit: 20 });
    check(
      'B10e 快速连环：原记忆与新增回合都在（数据未丢）',
      Array.isArray(quickTurns.turns) && quickTurns.turns.length >= beforeCount,
      `turns=${Array.isArray(quickTurns.turns) ? quickTurns.turns.length : 'n/a'}`,
    );

    // ---- C. 状态机非法调用 ----
    const restoreActive = await kernel.control
      .dispatch('entity.restore', { entityId })
      .then(
        () => null,
        (err) => err,
      );
    eq(
      'C1 对 active 实体 restore 报 INVALID_STATE',
      restoreActive?.code ?? null,
      'INVALID_STATE',
    );

    const purgeActive = await kernel.control
      .dispatch('entity.purge', { entityId })
      .then(
        () => null,
        (err) => err,
      );
    eq(
      'C2 对 active 实体 purge 报 INVALID_STATE（禁止跳过回收站直删）',
      purgeActive?.code ?? null,
      'INVALID_STATE',
    );

    const unknownId = '00000000-0000-4000-8000-000000000000';
    const restoreUnknown = await kernel.control
      .dispatch('entity.restore', { entityId: unknownId })
      .then(
        () => null,
        (err) => err,
      );
    eq(
      'C3 未知 ID restore 报 ENTITY_UNAVAILABLE',
      restoreUnknown?.code ?? null,
      'ENTITY_UNAVAILABLE',
    );
    const purgeUnknown = await kernel.control
      .dispatch('entity.purge', { entityId: unknownId })
      .then(
        () => null,
        (err) => err,
      );
    eq(
      'C4 未知 ID purge 报 ENTITY_UNAVAILABLE',
      purgeUnknown?.code ?? null,
      'ENTITY_UNAVAILABLE',
    );

    // 入参白名单：多传字段必须被拒（防止把 purge 变成半个通用写口）
    const restoreExtra = await kernel.control
      .dispatch('entity.restore', { entityId, force: true })
      .then(
        () => null,
        (err) => err,
      );
    eq(
      'C5 restore 拒绝未知字段',
      restoreExtra?.code ?? null,
      'INVALID_PARAMS',
    );
    const purgeExtra = await kernel.control
      .dispatch('entity.purge', { entityId, recursive: true })
      .then(
        () => null,
        (err) => err,
      );
    eq('C6 purge 拒绝未知字段', purgeExtra?.code ?? null, 'INVALID_PARAMS');

    // paused 实体也必须被拒（不是「只要不是 active 就允许」）
    const pausedEntity = await createEntity(kernel, '暂停态伙伴');
    await kernel.control.dispatch('entity.set-status', {
      entityId: pausedEntity.id,
      status: 'paused',
    });
    const restorePaused = await kernel.control
      .dispatch('entity.restore', { entityId: pausedEntity.id })
      .then(
        () => null,
        (err) => err,
      );
    eq(
      'C7 对 paused 实体 restore 报 INVALID_STATE',
      restorePaused?.code ?? null,
      'INVALID_STATE',
    );
    const purgePaused = await kernel.control
      .dispatch('entity.purge', { entityId: pausedEntity.id })
      .then(
        () => null,
        (err) => err,
      );
    eq(
      'C8 对 paused 实体 purge 报 INVALID_STATE',
      purgePaused?.code ?? null,
      'INVALID_STATE',
    );

    // ---- F. 迟到转录不得重建目录 ----
    const doomed = await createEntity(kernel, '迟到转录伙伴');
    await kernel.control.dispatch('entity.mark-deleting', { entityId: doomed.id });
    const purged = await kernel.control.dispatch('entity.purge', { entityId: doomed.id });
    eq('F1 purge 返回 purged=true', purged.purged, true);
    eq('F2 purge 返回 dataDeleted=true', purged.dataDeleted, true);
    check(
      'F3 purge 后目录已从磁盘移除',
      !(await entityDirExists(dataDir, doomed.id)),
      join(dataDir, 'entities', doomed.id),
    );

    // 迟到的转录写：必须被守卫拦下，不得把 transcripts 目录 mkdir 回来。
    const recorder = new ExperimentRecorder(dataDir, 'late-boot', {
      canRecordEntity: (id) => kernel.state.entities[id] !== undefined,
    });
    await recorder.record(doomed.id, {
      schemaVersion: 1,
      bootId: 'late-boot',
      requestId: 'late-1',
      entityId: doomed.id,
      taskType: 'main',
      providerId: 'stub',
      modelId: 'stub-v0',
      paramsSnapshot: {},
      configVersion: 1,
      runEpoch: 1,
      controlEpoch: 1,
      personaFingerprint: 'sha256:deadbeef',
      systemConstraintsVersion: 'v1',
      assemblyOrderVersion: 'v1',
      meter: 'none',
      sentEventIds: [],
      resultCode: 'ok',
      usage: {},
      prompt: null,
      rawResponse: null,
      segments: [],
      recordedAtMs: Date.now(),
    });
    check(
      'F4 迟到转录不得重建已删除实体的目录',
      !(await entityDirExists(dataDir, doomed.id)),
      join(dataDir, 'entities', doomed.id, 'transcripts'),
    );

    // 对照：仍在注册表里的实体（含回收站里的）写转录必须照常落盘，
    // 否则守卫就成了「顺手禁掉全部转录」。
    const trashedStillListed = await createEntity(kernel, '回收站里仍可写转录');
    await kernel.control.dispatch('entity.mark-deleting', {
      entityId: trashedStillListed.id,
    });
    await recorder.record(trashedStillListed.id, {
      schemaVersion: 1,
      bootId: 'late-boot',
      requestId: 'late-2',
      entityId: trashedStillListed.id,
      taskType: 'main',
      providerId: 'stub',
      modelId: 'stub-v0',
      paramsSnapshot: {},
      configVersion: 1,
      runEpoch: 2,
      controlEpoch: 2,
      personaFingerprint: 'sha256:deadbeef',
      systemConstraintsVersion: 'v1',
      assemblyOrderVersion: 'v1',
      meter: 'none',
      sentEventIds: [],
      resultCode: 'ok',
      usage: {},
      prompt: null,
      rawResponse: null,
      segments: [],
      recordedAtMs: Date.now(),
    });
    check(
      'F5 回收站中的实体（仍在注册表）转录照常落盘',
      await exists(join(dataDir, 'entities', trashedStillListed.id, 'transcripts', 'late-boot.jsonl')),
      join(dataDir, 'entities', trashedStillListed.id, 'transcripts', 'late-boot.jsonl'),
    );
  } catch (err) {
    check(
      'A–C/F 组执行未抛异常',
      false,
      err instanceof Error ? (err.stack ?? err.message) : String(err),
    );
  } finally {
    if (kernel !== null) await kernel.stop().catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------
// D. 跨重启恢复 + 彻底删除（真实子进程）
// ---------------------------------------------------------------------------

{
  const dataDir = await makeDataDir('wisp-recycle-rpc-');
  let kernel = null;
  try {
    kernel = await spawnKernel({ dataDir, testMode: true, stubMode: 'respond' });

    const provider = await kernel.must('provider.create', {
      displayName: '解绑用例提供商',
      baseUrl: 'https://unbind.example.invalid/v1',
    });
    // `provider.create` 返回的是**摘要信封**（`{ provider: {...} }`），不是裸记录。
    // 直接读 `provider.id` 会拿到 undefined，随后以非法 providerId 传给
    // `entity.create` 又会被默认值吞掉，直到 `provider.get` 才炸出来。
    const providerId = provider.provider?.id ?? provider.id;
    check('D0 provider.create 返回可用 id', typeof providerId === 'string' && providerId.startsWith('p-'), String(providerId));

    // 两个实体分别承担两件事：
    //   - `entityId`（**stub** 提供商）：跨重启的对话 / 记忆 / 恢复 / 彻底删除；
    //   - `providerBoundId`（自定义提供商）：只用来验服务商引用解绑。
    //
    // 不能合成一个：testMode 下网关只解析注入的 `stub`，用自定义 providerId 去
    // `user.send` 会被判 `ENTITY_UNAVAILABLE（未知 providerId）` —— 那是测试
    // 夹具的限制，不是回收站的行为。
    const createdEntity = await kernel.must('entity.create', {
      displayName: '跨重启伙伴',
      persona: PERSONA_OK,
    });
    const entityId = createdEntity.id;

    const providerBound = await kernel.must('entity.create', {
      displayName: '绑定自定义服务商的伙伴',
      model: { providerId, modelId: 'stub-v0' },
      persona: PERSONA_OK,
    });
    const providerBoundId = providerBound.id;

    const send = await kernel.must('user.send', { entityId, text: '记住这件事：我住在南区。' });
    eq('D1 建实体后对话成功', send.resultCode, 'ok');

    const marked = await kernel.must('entity.mark-deleting', { entityId });
    eq('D2 mark-deleting 成功', marked.status, 'deleting');

    // 此时服务商仍被该实体引用（实体还在注册表里，只是进了回收站）。
    //
    // 内核的 `provider.delete` 还要求 `expectedVersion`（乐观锁），必须显式取
    // 当前版本一起传 —— 少了它会在形状校验阶段就被判 `INVALID_PARAMS`，
    // 那条断言会「因为参数不对而失败」，测不到真正想验的 PROVIDER_IN_USE。
    await kernel.must('entity.mark-deleting', { entityId: providerBoundId });
    const providerRow = await kernel.must('provider.get', { providerId });
    const providerVersion = providerRow.version ?? 1;
    const providerDeleteBlocked = await kernel.call('provider.delete', {
      providerId,
      expectedVersion: providerVersion,
    });
    eq(
      'D3 回收站实体仍占用服务商引用（PROVIDER_IN_USE）',
      providerDeleteBlocked.error?.data?.code,
      'PROVIDER_IN_USE',
    );

    // ---- 重启：回收站状态必须跨重启保持 ----
    await kernel.gracefulStop();
    kernel = await spawnKernel({ dataDir, testMode: true, stubMode: 'respond' });

    const listAfterRestart = await kernel.must('entity.list', {});
    const rowAfterRestart = listAfterRestart.entities.find((e) => e.entityId === entityId);
    eq('D4 重启后该实体仍在回收站', rowAfterRestart?.status, 'deleting');
    check(
      'D5 重启后回收站实体目录仍存在（可被改名意味着未被句柄占用）',
      await entityDirExists(dataDir, entityId),
      join(dataDir, 'entities', entityId),
    );

    const sendWhileTrashed = await kernel.call('user.send', { entityId, text: '不该跑' });
    eq(
      'D6 重启后回收站实体仍不可对话',
      sendWhileTrashed.error?.data?.code,
      'ENTITY_UNAVAILABLE',
    );

    // ---- 跨重启恢复 ----
    const restored = await kernel.must('entity.restore', { entityId });
    eq('D7 重启后 restore 成功', restored.status, 'active');

    const turnsAfterRestore = await kernel.must('memory.read-recent', { entityId, limit: 10 });
    check(
      'D8 重启恢复后原记忆仍在',
      Array.isArray(turnsAfterRestore.turns) && turnsAfterRestore.turns.length > 0,
      `turns=${Array.isArray(turnsAfterRestore.turns) ? turnsAfterRestore.turns.length : 'n/a'}`,
    );

    const sendAfterRestore = await kernel.must('user.send', { entityId, text: '我住哪来着？' });
    eq('D9 重启恢复后对话可用', sendAfterRestore.resultCode, 'ok');

    const inspectAfterRestore = await kernel.must('entity.inspect', { entityId });
    eq('D10 重启恢复后 inspect 可用', inspectAfterRestore.entityId, entityId);

    // ---- 再次移入回收站并彻底删除 ----
    await kernel.must('entity.mark-deleting', { entityId });
    const purged = await kernel.must('entity.purge', { entityId });
    eq('D11 purge 返回 purged=true', purged.purged, true);
    eq('D12 purge 返回 dataDeleted=true', purged.dataDeleted, true);

    check(
      'D13 purge 后实体目录从磁盘消失',
      !(await entityDirExists(dataDir, entityId)),
      join(dataDir, 'entities', entityId),
    );

    const listAfterPurge = await kernel.must('entity.list', {});
    check(
      'D14 purge 后 entity.list 不再包含该实体',
      listAfterPurge.entities.every((e) => e.entityId !== entityId),
      JSON.stringify(listAfterPurge.entities.map((e) => e.entityId)),
    );
    check(
      'D15 purge 后 orphanIds 不含该实体（不是残留目录）',
      !listAfterPurge.orphanIds.includes(entityId),
      JSON.stringify(listAfterPurge.orphanIds),
    );

    // 服务商引用已解除：这是「彻底删除」相对「移入回收站」的关键收益。
    // 用第二个实体（绑自定义服务商）来验，它与 `entityId` 的删除路径完全同源。
    await kernel.must('entity.purge', { entityId: providerBoundId });
    const providerRowAfterPurge = await kernel.must('provider.get', { providerId });
    const providerDeleteAfterPurge = await kernel.call('provider.delete', {
      providerId,
      expectedVersion: providerRowAfterPurge.version ?? 1,
    });
    eq(
      'D16 purge 后此前被引用的服务商可正常删除',
      providerDeleteAfterPurge.error,
      undefined,
      JSON.stringify(providerDeleteAfterPurge.error?.data ?? null),
    );

    // ---- 重启：purge 掉的实体不得复活 ----
    await kernel.gracefulStop();
    kernel = await spawnKernel({ dataDir, testMode: true, stubMode: 'respond' });

    const listAfterFinalRestart = await kernel.must('entity.list', {});
    check(
      'D17 重启后已彻底删除的实体不再出现',
      listAfterFinalRestart.entities.every((e) => e.entityId !== entityId),
      JSON.stringify(listAfterFinalRestart.entities.map((e) => e.entityId)),
    );
    check(
      'D18 重启后未产生孤儿目录',
      !(await entityDirExists(dataDir, entityId)),
      join(dataDir, 'entities', entityId),
    );
    check(
      'D19 重启后 .purging 暂存目录已清理',
      (await readdir(join(dataDir, 'entities'))).every((n) => !n.startsWith('.purging-')),
      JSON.stringify(await readdir(join(dataDir, 'entities'))),
    );
  } catch (err) {
    check(
      'D 组执行未抛异常',
      false,
      err instanceof Error ? (err.stack ?? err.message) : String(err),
    );
  } finally {
    if (kernel !== null) await kernel.gracefulStop().catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------
// E. `.purging-*` 崩溃自愈（真实子进程）
// ---------------------------------------------------------------------------
/**
 * 场景 A：`state.json` 仍含 `deleting` 记录，但目录只剩 `.purging-<id>`。
 *
 * 这是「步骤 1 改名完成、步骤 2 提交状态之前」被强杀的形态。若不自愈，
 * `loadRegistered` 会因为「已注册实体缺 entity.json」抛 STATE_CORRUPT，
 * 内核对着一份完好的数据永久拒绝启动。
 */
{
  const dataDir = await makeDataDir('wisp-recycle-heal-a-');
  let kernel = null;
  try {
    kernel = await spawnKernel({ dataDir, testMode: true, stubMode: 'respond' });
    const entity = await kernel.must('entity.create', {
      displayName: '场景A伙伴',
      persona: PERSONA_OK,
    });
    const entityId = entity.id;
    await kernel.must('entity.mark-deleting', { entityId });
    await kernel.gracefulStop();
    kernel = null;

    // 手工还原「改名完成但状态未提交」的磁盘形态
    const entitiesRoot = join(dataDir, 'entities');
    await rm(join(entitiesRoot, `.purging-${entityId}`), { recursive: true, force: true });
    const { rename } = await import('node:fs/promises');
    await rename(join(entitiesRoot, entityId), join(entitiesRoot, `.purging-${entityId}`));

    kernel = await spawnKernel({ dataDir, testMode: true, stubMode: 'respond' });
    const list = await kernel.must('entity.list', {});
    const row = list.entities.find((e) => e.entityId === entityId);
    eq('E1 场景A：启动自愈后实体仍可加载', row?.entityId, entityId);
    eq('E2 场景A：自愈后仍在回收站', row?.status, 'deleting');
    check(
      'E3 场景A：暂存目录已归位为正式目录',
      await entityDirExists(dataDir, entityId),
      join(dataDir, 'entities', entityId),
    );
    check(
      'E4 场景A：.purging 残留已清空',
      (await readdir(join(dataDir, 'entities'))).every((n) => !n.startsWith('.purging-')),
      JSON.stringify(await readdir(join(dataDir, 'entities'))),
    );

    // 归位后恢复必须成功（证明自愈不只是「改名」，数据也确实是好的）
    const restored = await kernel.must('entity.restore', { entityId });
    eq('E5 场景A：自愈后 restore 成功', restored.status, 'active');
    const inspect = await kernel.must('entity.inspect', { entityId });
    eq('E6 场景A：自愈后 inspect 可用', inspect.entityId, entityId);
  } catch (err) {
    check(
      'E 场景A 执行未抛异常',
      false,
      err instanceof Error ? (err.stack ?? err.message) : String(err),
    );
  } finally {
    if (kernel !== null) await kernel.gracefulStop().catch(() => undefined);
  }
}

/**
 * 场景 B：`state.json` 已无该记录，只剩 `.purging-<id>`。
 *
 * 这是「步骤 2 提交完成、步骤 3 物理清理之前」被强杀的形态。启动必须
 * 正常（不能因为一个无主目录就拒绝启动），并且把暂存目录清掉。
 */
{
  const dataDir = await makeDataDir('wisp-recycle-heal-b-');
  let kernel = null;
  try {
    kernel = await spawnKernel({ dataDir, testMode: true, stubMode: 'respond' });
    const entity = await kernel.must('entity.create', {
      displayName: '场景B伙伴',
      persona: PERSONA_OK,
    });
    const entityId = entity.id;
    await kernel.must('entity.mark-deleting', { entityId });
    await kernel.must('entity.purge', { entityId });
    await kernel.gracefulStop();
    kernel = null;

    // 手工造出「状态已删、目录还没删」的残留
    const stagedDir = join(dataDir, 'entities', `.purging-${entityId}`);
    await mkdir(join(stagedDir, 'persona'), { recursive: true });
    await writeFile(join(stagedDir, 'entity.json'), '{}\n', 'utf8');

    kernel = await spawnKernel({ dataDir, testMode: true, stubMode: 'respond' });
    check(
      'E7 场景B：存在无主 .purging 目录时内核仍能启动',
      kernel !== null,
      'spawnKernel 已返回就绪句柄',
    );
    const list = await kernel.must('entity.list', {});
    check(
      'E8 场景B：已 purge 的实体不得复活',
      list.entities.every((e) => e.entityId !== entityId),
      JSON.stringify(list.entities.map((e) => e.entityId)),
    );
    check(
      'E9 场景B：无主 .purging 目录已被清扫',
      (await readdir(join(dataDir, 'entities'))).every((n) => !n.startsWith('.purging-')),
      JSON.stringify(await readdir(join(dataDir, 'entities'))),
    );
    check(
      'E10 场景B：孤儿扫描不把 .purging 当实体',
      !list.orphanIds.some((id) => id.includes('.purging')),
      JSON.stringify(list.orphanIds),
    );
  } catch (err) {
    check(
      'E 场景B 执行未抛异常',
      false,
      err instanceof Error ? (err.stack ?? err.message) : String(err),
    );
  } finally {
    if (kernel !== null) await kernel.gracefulStop().catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------
// 收尾
// ---------------------------------------------------------------------------

for (const dir of created) {
  await rm(dir, { recursive: true, force: true }).catch(() => undefined);
}

summary('实体回收站');
process.exit(exitCodeForFailures());
