/**
 * T4-c · 更新 / 协议切换 / 密钥轮换 / 删除语义（design.md §5 / §6 / §7）。
 *
 * 由原 `tests/provider-config.mjs` 的 §12 + §12b + §13 + §14 拆出，
 * 断言逐条搬运、语义不变。
 *
 * 覆盖：
 *   - provider.update：关键字段保留、版本推进、无变化不推进、改基址清缓存
 *   - patch 白名单：不能写 secretRef / id
 *   - protocol 可改：connectionRevision 递增、缓存清空、省略即保持、非法值被拒
 *   - secret.set 轮换：旧引用被 GC、同值的其他引用不被误删、新 Key 生效
 *   - 删除：被引用 → PROVIDER_IN_USE（含 -32008）、版本冲突、成功路径、
 *     删除后清密钥引用、重复删除 → NOT_FOUND
 *
 * 关于 §12b 的前置：
 *   原用例在「改协议清缓存」之前先拉一次模型把缓存填上，并**断言缓存真的非空**
 *   （否则「清空缓存」是恒真断言）。本套件自建该提供商并前置拉取，保持判别力。
 */

import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { check, eq, summary, exitCodeForFailures } from './lib/harness.mjs';
import {
  FAKE_KEY,
  SHORT_KEY,
  startFixture,
  startProviderKernel,
  codeOf,
  rpcCodeOf,
  readProvidersFile,
} from './fixtures/provider-config-fixture.mjs';

const testMode = false;

const fixture = await startFixture();
const dataDir = await mkdtemp(join(tmpdir(), 'wisp-t4-lifecycle-'));
const kernel = await startProviderKernel({ dataDir, testMode });
let exitCode = 1;

try {
  // 前置：本套件自建全部被测记录（拆分前它们由 §2/§4/§5/§11 提供）。
  //
  // §13 的「同值 Key 不被误删」断言依赖 dataDir 里**恰好还有另一台**用同一把
  // FAKE_KEY 的配置 —— 原文件里那台就是 §11 的「不可达服务」，这里必须一并重建，
  // 否则 fakeKeyHolders.length 会变成 0，断言红在与轮换无关的地方。
  const providerWithSecret = (
    await kernel.must('provider.create', {
      displayName: '带密钥的服务',
      baseUrl: fixture.baseUrl,
      preset: { familyId: 'openai', variantId: 'default' },
      secret: { value: FAKE_KEY, acknowledgePlaintext: true },
    })
  ).provider;

  const shortKeyProvider = (
    await kernel.must('provider.create', {
      displayName: '短密钥服务',
      baseUrl: fixture.baseUrl,
      secret: { value: SHORT_KEY, acknowledgePlaintext: true },
    })
  ).provider;

  // §11「不可达服务」：持有同一把 FAKE_KEY 的第二台配置（供 §13 的反证）。
  await kernel.must('provider.create', {
    displayName: '不可达服务',
    baseUrl: 'http://127.0.0.1:1/v1',
    secret: { value: FAKE_KEY, acknowledgePlaintext: true },
  });

  // =========================================================================
  // 12 · update 语义：关键字段替换、版本推进、缓存失效
  // =========================================================================
  console.log('\n=== 12 · update 语义 ===');
  const beforeRename = await kernel.must('provider.get', { providerId: providerWithSecret.id });
  const renamed = await kernel.must('provider.update', {
    providerId: providerWithSecret.id,
    expectedVersion: beforeRename.provider.version,
    patch: { displayName: '改名后的服务' },
  });
  eq('只改名称 preserved baseUrl', renamed.provider.baseUrl, beforeRename.provider.baseUrl);
  eq('只改名称 preserved version+1', renamed.provider.version, beforeRename.provider.version + 1);
  eq('只改名称保留密钥掩码', renamed.provider.secret.mask, beforeRename.provider.secret.mask);
  eq('只改名称不动缓存', renamed.provider.cachedModelCount, beforeRename.provider.cachedModelCount);

  const noop = await kernel.must('provider.update', {
    providerId: providerWithSecret.id,
    expectedVersion: renamed.provider.version,
    patch: { displayName: '改名后的服务' },
  });
  eq('无实质变化 changed=false', noop.changed, false);
  eq('无实质变化不动 version', noop.provider.version, renamed.provider.version);

  const rebased = await kernel.must('provider.update', {
    providerId: providerWithSecret.id,
    expectedVersion: noop.provider.version,
    patch: { baseUrl: `${fixture.baseUrl}/v2` },
  });
  eq('改基址后缓存失效', rebased.provider.cachedModelCount, 0);
  eq('改基址后 freshness=empty', rebased.provider.modelsFreshness, 'empty');
  eq('改基址保留密钥掩码', rebased.provider.secret.mask, `********${FAKE_KEY.slice(-4)}`);

  const readonlyPatch = await kernel.call('provider.update', {
    providerId: providerWithSecret.id,
    expectedVersion: rebased.provider.version,
    patch: { secretRef: 'secret:00000000-0000-4000-8000-000000000000' },
  });
  eq('patch 不能写 secretRef', codeOf(readonlyPatch), 'INVALID_PARAMS');

  const idPatch = await kernel.call('provider.update', {
    providerId: providerWithSecret.id,
    expectedVersion: rebased.provider.version,
    patch: { id: 'p-11111111-1111-4111-8111-111111111111' },
  });
  eq('patch 不能写 id', codeOf(idPatch), 'INVALID_PARAMS');

  // ---- 12b · protocol 可改（provider.update 全链路）----
  //
  // 界面上「编辑服务商」抽屉里 protocol 是可改的，但早先三处白名单
  // （view-providers 提交、main.ts IPC、service #parsePatch）都漏了它，
  // 结果用户改了协议点保存 —— 界面提示「已保存」，数据库与实际请求仍走旧协议。
  console.log('\n=== 12b · protocol 可改 ===');
  // `connectionRevision` 不在 DTO 投影里（renderer 不需要它），只能读磁盘记录。
  // 这是「协议变更必须计入连接变化」的唯一可靠取证点：计入之后才会取消在途
  // 探测、清 modelsCache、让旧端点上正在飞的请求作废。
  const diskRecordOf = (doc, id) => (doc.providers || []).find((p) => p.id === id) ?? null;
  const readRev = async () =>
    diskRecordOf(JSON.parse((await readProvidersFile(dataDir)).text), providerWithSecret.id)
      .connectionRevision;
  const revBeforeProto = await readRev();
  const beforeProto = await kernel.must('provider.get', { providerId: providerWithSecret.id });
  eq('初始协议为 openai-compatible', beforeProto.provider.protocol, 'openai-compatible');
  // 先拉一次模型把缓存填上，才能验「改协议会清缓存」。
  // 必须前置断言缓存真的非空：拉取失败时 cachedModelCount 恒为 0，
  // 「改协议清空缓存」就成了恒真断言，测不出「根本没清」的实现。
  // 失败原因要带进断言里：否则 fixture 侧回归只会报「前置不满足」，
  // 看不出到底是网络/HTTP 失败还是缓存语义出问题。
  const prefetchResult = await kernel.call('provider.models.fetch', {
    providerId: providerWithSecret.id,
  });
  const withCache = await kernel.must('provider.get', { providerId: providerWithSecret.id });
  check(
    '前置：模型缓存已填上（否则「清缓存」断言无判别力）',
    withCache.provider.cachedModelCount > 0,
    `cachedModelCount=${String(withCache.provider.cachedModelCount)} ` +
      `fetchError=${JSON.stringify(prefetchResult?.error?.data ?? null)}`,
  );

  const toAnthropic = await kernel.must('provider.update', {
    providerId: providerWithSecret.id,
    expectedVersion: withCache.provider.version,
    patch: { protocol: 'anthropic-messages' },
  });
  eq('改协议 changed=true', toAnthropic.changed, true);
  eq('改协议后 provider.get 返回新协议', toAnthropic.provider.protocol, 'anthropic-messages');
  // `connectionRevision` 不在 DTO 投影里（renderer 不需要它），只能读磁盘记录。
  // 这是「协议变更必须计入连接变化」的唯一可靠取证点：计入之后才会取消在途
  // 探测、清 modelsCache、让旧端点上正在飞的请求作废。
  eq('改协议递增 connectionRevision', await readRev(), revBeforeProto + 1);
  eq('改协议清空 modelsCache', toAnthropic.provider.cachedModelCount, 0);
  eq('改协议后 modelsFreshness=empty', toAnthropic.provider.modelsFreshness, 'empty');

  const protoReget = await kernel.must('provider.get', { providerId: providerWithSecret.id });
  eq('重查仍为新协议', protoReget.provider.protocol, 'anthropic-messages');

  // 省略 protocol 必须保持原值，且不递增 connectionRevision。
  //
  // ⚠️ 这里改的名字**必须与当前值不同**：改成本来就一样的名字会走
  // service.ts 的 `!contentChanged` 提前返回（changed=false），protocol 解析、
  // 持久化与 connectionChanged 计算全被跳过 —— 那样「省略 protocol 被误算成
  // 连接变化」或「省略时兜成默认值」这两类缺陷在本用例下恒绿。
  const OMIT_PROTO_NAME = '省略协议改名后的服务';
  const revBeforeRename = await readRev();
  const renameOnly = await kernel.must('provider.update', {
    providerId: providerWithSecret.id,
    expectedVersion: protoReget.provider.version,
    patch: { displayName: OMIT_PROTO_NAME },
  });
  eq('省略 protocol 的改动确实生效（changed=true）', renameOnly.changed, true);
  eq('省略 protocol 时保持原协议', renameOnly.provider.protocol, 'anthropic-messages');
  eq('省略 protocol 时名称已更新', renameOnly.provider.displayName, OMIT_PROTO_NAME);
  eq('只改名称不递增 connectionRevision', await readRev(), revBeforeRename);
  // 基准取「改协议之后」的值：改协议已经把缓存清成 0，拿改协议**前**的
  // cachedModelCount 当基准会让这条断言红在一个与「改名该不该清缓存」无关的地方。
  eq(
    '只改名称不清缓存（沿用改协议后的 0）',
    renameOnly.provider.cachedModelCount,
    protoReget.provider.cachedModelCount,
  );

  // 改回 15 节 search 依赖的名字，避免污染后续用例
  const restoreName = await kernel.must('provider.update', {
    providerId: providerWithSecret.id,
    expectedVersion: renameOnly.provider.version,
    patch: { displayName: '改名后的服务' },
  });
  eq('名称已还原（供 15 节 search 使用）', restoreName.provider.displayName, '改名后的服务');
  eq('还原名称同样不动协议', restoreName.provider.protocol, 'anthropic-messages');

  // 切回 openai-compatible（同一条通路双向可用）
  const renameProtoReget = await kernel.must('provider.get', { providerId: providerWithSecret.id });
  const revBeforeBack = await readRev();
  const backToOpenai = await kernel.must('provider.update', {
    providerId: providerWithSecret.id,
    expectedVersion: renameProtoReget.provider.version,
    patch: { protocol: 'openai-compatible' },
  });
  eq('协议可切回 openai-compatible', backToOpenai.provider.protocol, 'openai-compatible');
  eq('切回同样递增 connectionRevision', await readRev(), revBeforeBack + 1);

  // 非法值必须被拒，且原记录不变。
  // 特别注意 null：create 路径把 null 当「未传」兜成默认值，但 update 路径
  // 静默兜底会悄悄换掉用户正在用的协议族，所以这里必须显式拒绝。
  const badProtoValues = [null, 'unknown-proto', '', 42, { kind: 'anthropic' }];
  for (const bad of badProtoValues) {
    const rejected = await kernel.call('provider.update', {
      providerId: providerWithSecret.id,
      expectedVersion: backToOpenai.provider.version,
      patch: { protocol: bad },
    });
    eq(`非法 protocol ${JSON.stringify(bad)} 被拒（INVALID_PARAMS）`, codeOf(rejected), 'INVALID_PARAMS');
    eq(
      `非法 protocol ${JSON.stringify(bad)} 标记 UNKNOWN_PROTOCOL`,
      rejected?.error?.data?.reason,
      'UNKNOWN_PROTOCOL',
    );
  }
  const afterRejects = await kernel.must('provider.get', { providerId: providerWithSecret.id });
  eq('非法 protocol 被拒后原记录不变（协议）', afterRejects.provider.protocol, 'openai-compatible');
  eq('非法 protocol 被拒后原记录不变（版本）', afterRejects.provider.version, backToOpenai.provider.version);

  // =========================================================================
  // 12c · 模型探测按协议族选鉴权头
  //
  // 不区分协议的探测在 anthropic-messages 服务商上必然被 401，用户会以为
  // 是密钥填错了。这里直接断言真正发出去的请求头。
  //
  // 与 12c 同节的「基址 → /v1 折叠规则」与「Anthropic 响应形状」在
  // provider-config-crud.mjs —— 本节按「鉴权头 / 路径派生 / 响应形状」三半拆开，
  // 是为了让三个套件的墙钟接近（本套件若不拆会逼近 12s 上限）。
  // =========================================================================
  console.log('\n=== 12c · 探测鉴权头按协议切换 ===');
  const probeProvider = await kernel.must('provider.create', {
    displayName: 'V23探测鉴权头提供商',
    baseUrl: fixture.baseUrl,
    protocol: 'anthropic-messages',
    secret: { value: FAKE_KEY, acknowledgePlaintext: true },
  });
  await kernel.must('provider.models.fetch', { providerId: probeProvider.provider.id });
  const anthropicHeaders = fixture.state.lastHeaders ?? {};
  eq(
    'anthropic-messages 用 x-api-key 传密钥',
    anthropicHeaders['x-api-key'],
    FAKE_KEY,
  );
  eq(
    'anthropic-messages 带 anthropic-version',
    anthropicHeaders['anthropic-version'],
    '2023-06-01',
  );
  check(
    'anthropic-messages 不再发 Authorization: Bearer',
    anthropicHeaders['authorization'] === undefined,
    `authorization=${String(anthropicHeaders['authorization'])}`,
  );
  // 路径也必须跟着协议走，且必须复刻真实调用侧的 /v1 折叠规则：
  // baseUrl 是 `…/v1` 时补 `/models`（不能拼出 `…/v1/v1/models`）。
  // 只改鉴权头不改路径的话，官方端点用户点「拉取模型」仍会恒 404。
  eq(
    'anthropic-messages 在 …/v1 基址上补 /models（不重复 /v1）',
    fixture.state.lastUrl,
    '/v1/models',
  );

  // 切回 openai-compatible：同一个服务商、同一次探测，头必须跟着换
  await kernel.must('provider.update', {
    providerId: probeProvider.provider.id,
    expectedVersion: probeProvider.provider.version,
    patch: { protocol: 'openai-compatible' },
  });
  await kernel.must('provider.models.fetch', { providerId: probeProvider.provider.id });
  const openaiHeaders = fixture.state.lastHeaders ?? {};
  eq(
    'openai-compatible 用 Authorization: Bearer 传密钥',
    openaiHeaders['authorization'],
    `Bearer ${FAKE_KEY}`,
  );
  check(
    'openai-compatible 不带 x-api-key',
    openaiHeaders['x-api-key'] === undefined,
    `x-api-key=${String(openaiHeaders['x-api-key'])}`,
  );
  // openai 分支的路径也要断言：fixture 对任意路径都返回同一份响应，
  // 若把 else 分支写成 `${basePath}/v1/models`（拼出 /v1/v1/models）或拼错斜杠，
  // 只断鉴权头的现有断言一条都不会红 —— 这次重构新写的 else 分支会零覆盖。
  eq(
    'openai-compatible 在 …/v1 基址上补 /models（不重复 /v1）',
    fixture.state.lastUrl,
    '/v1/models',
  );

  // 清理：这个服务商不再参与后续断言
  const cleanupProbe = await kernel.call('provider.delete', {
    providerId: probeProvider.provider.id,
    expectedVersion: probeProvider.provider.version + 1,
  });
  // 清理失败必须在这里暴露：它持有同一把 FAKE_KEY，残留会让下面
  // 「持有者个数」类断言红在一个与删除毫不相干的地方。
  eq(
    '12c 收尾：删除探测用服务商成功',
    codeOf(cleanupProbe),
    null,
  );

  // =========================================================================
  // 13 · secret.set 轮换：旧引用被 GC，新 Key 生效
  // =========================================================================
  console.log('\n=== 13 · 密钥轮换 ===');
  const beforeRotate = await kernel.must('provider.get', { providerId: providerWithSecret.id });
  const oldSecrets = JSON.parse(await readFile(join(dataDir, 'kernel', 'secrets.json'), 'utf8'));
  const oldRef = Object.entries(oldSecrets.secrets).find(([, entry]) => entry.value === FAKE_KEY);
  check('轮换前 secrets.json 里能定位到旧 Key 的引用', oldRef !== undefined);
  const ROTATED_KEY = 'sk-rotated-2567890abcdefghij';
  const rotated = await kernel.must('secret.set', {
    providerId: providerWithSecret.id,
    expectedVersion: beforeRotate.provider.version,
    secret: { value: ROTATED_KEY, acknowledgePlaintext: true },
  });
  eq('轮换后掩码变化', rotated.provider.secret.mask, `********${ROTATED_KEY.slice(-4)}`);
  const newSecrets = JSON.parse(await readFile(join(dataDir, 'kernel', 'secrets.json'), 'utf8'));
  check(
    '轮换后旧 secret 引用被回收',
    oldRef === undefined || !(oldRef[0] in newSecrets.secrets),
    JSON.stringify(Object.keys(newSecrets.secrets)),
  );
  check('轮换后新 Key 已落盘', JSON.stringify(newSecrets).includes(ROTATED_KEY));
  // 同一个 FAKE_KEY 也在「不可达服务」那条配置上用过：轮换只应回收本提供商的旧引用，
  // 不能把仍被其他配置引用的同一份 Key 一起丢掉。
  const fakeKeyHolders = Object.entries(newSecrets.secrets).filter(
    ([, entry]) => entry.value === FAKE_KEY,
  );
  eq('仍被其他配置引用的同值 Key 不被误删', fakeKeyHolders.length, 1);
  check(
    '被误删的那个不是本提供商的新引用',
    !fakeKeyHolders.some(([ref]) => ref === oldRef?.[0]),
  );

  fixture.state.mode = 'ok';
  fixture.state.requests = 0;
  await kernel.must('provider.models.fetch', { providerId: providerWithSecret.id });
  eq(
    '轮换后请求使用新 Key',
    fixture.state.lastHeaders.authorization,
    `Bearer ${ROTATED_KEY}`,
  );

  // =========================================================================
  // 14 · 删除语义
  // =========================================================================
  console.log('\n=== 14 · 删除 ===');
  const entity = await kernel.must('entity.create', {
    displayName: '引用者',
    persona: {
      identity: '我是引用测试实体。\n',
      conduct: '只做引用测试。\n',
      speechStyle: '唔，先确认下，你要哪份文件？\n',
    },
    model: { providerId: providerWithSecret.id, modelId: 'fixture-small' },
  });

  const inUse = await kernel.call('provider.delete', {
    providerId: providerWithSecret.id,
    expectedVersion: rotated.provider.version,
  });
  eq('被实体引用 → PROVIDER_IN_USE', codeOf(inUse), 'PROVIDER_IN_USE');
  eq('IN_USE 给出 referencedByCount', inUse?.error?.data?.referencedByCount, 1);
  eq('IN_USE 给出 entityId 列表', inUse?.error?.data?.referencedEntityIds?.[0], entity.id);
  eq('IN_USE 数值码 -32008', rpcCodeOf(inUse), -32008);

  const withRefs = await kernel.must('provider.get', { providerId: providerWithSecret.id });
  eq('详情显示引用数', withRefs.provider.referencedByCount, 1);
  eq('详情列出引用实体', withRefs.provider.referencedBy[0].entityId, entity.id);

  const deleteWrongVersion = await kernel.call('provider.delete', {
    providerId: shortKeyProvider.id,
    expectedVersion: 99,
  });
  eq('删除时版本冲突', codeOf(deleteWrongVersion), 'PROVIDER_VERSION_CONFLICT');

  const deleted = await kernel.must('provider.delete', {
    providerId: shortKeyProvider.id,
    expectedVersion: shortKeyProvider.version,
  });
  eq('未被引用可删除', deleted.deleted, true);
  const afterDelete = await kernel.call('provider.get', { providerId: shortKeyProvider.id });
  eq('删除后 get → PROVIDER_NOT_FOUND', codeOf(afterDelete), 'PROVIDER_NOT_FOUND');
  eq('NOT_FOUND 数值码 -32008', rpcCodeOf(afterDelete), -32008);

  const secretsAfterDelete = JSON.parse(await readFile(join(dataDir, 'kernel', 'secrets.json'), 'utf8'));
  check(
    '删除后该密钥引用被清',
    !JSON.stringify(secretsAfterDelete).includes(SHORT_KEY),
    JSON.stringify(Object.keys(secretsAfterDelete.secrets)),
  );

  const deleteTwice = await kernel.call('provider.delete', {
    providerId: shortKeyProvider.id,
    expectedVersion: shortKeyProvider.version,
  });
  eq('重复删除 → PROVIDER_NOT_FOUND', codeOf(deleteTwice), 'PROVIDER_NOT_FOUND');

  const summaryOut = summary('T4-c 生命周期与密钥轮换');
  console.log(`\n数据目录：${dataDir}`);
  exitCode = exitCodeForFailures();
  if (!summaryOut) console.log('存在失败断言，见上。');
} finally {
  await kernel.close();
  await fixture.close();
  await rm(dataDir, { recursive: true, force: true });
}

process.exit(exitCode);
