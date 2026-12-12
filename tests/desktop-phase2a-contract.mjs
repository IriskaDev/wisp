/**
 * Phase 2-A 契约测试（E11）：伙伴生命周期 / 运行监控 / 我的游戏账号。
 *
 * 这三组能力都建立在**既有内核 RPC** 之上，本次只扩了桌面 IPC 白名单、
 * 严格投影与渲染层。所以这套件盯的是「扩展后红线是否仍成立」：
 *
 *   A. **通道与投影的形状** —— 七条新通道各有处理器，四个投影函数逐字段重建
 *      并且**剥掉内部字段**（requestIds / modes / dbPath / lastSeq 等）。
 *   B. **脱敏** —— 监控数据里不得出现密钥、路径、query 串。
 *   C. **渲染层行为** —— 生命周期按钮的禁用组合、暂停禁言、删除二次确认、
 *      监控数值格式（无样本不显示 0）、账号列表增删。
 *
 * 为什么这些必须测：`E7` 只管 `wisp:play:*` 白名单与顶层键数，管不到
 * `entities.setStatus` / `kernel.metrics` 这些新面；而监控卡片是「把内部
 * 数字摆到界面上」，一旦透传多一个字段就是把内部结构暴露给渲染进程。
 */

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';

import {
  projectEntityStatusChange,
  projectEntityMarkDeleting,
  projectEntityPurge,
  projectEntityRestore,
  projectEntityUpdate,
  projectKernelMetrics,
  projectPlayProfiles,
  projectQuotaSnapshot,
} from '../dist/desktop/projection.js';
import { repoRoot, waitForCondition } from './lib/harness.mjs';

const dtoSrc = await readFile(join(repoRoot, 'src/desktop/dto.ts'), 'utf8');
const mainSrc = await readFile(join(repoRoot, 'src/desktop/main.ts'), 'utf8');
const preloadSrc = await readFile(join(repoRoot, 'src/desktop/preload.cjs'), 'utf8');
const htmlSrc = await readFile(join(repoRoot, 'src/desktop/renderer/index.html'), 'utf8');

async function readDistRenderer(name) {
  const fullPath = join(repoRoot, 'dist/desktop/renderer', name);
  try {
    return await readFile(fullPath, 'utf8');
  } catch (err) {
    throw new Error(`缺少构建产物 ${fullPath}，请先运行 npm run build（${String(err)}）`);
  }
}

let checks = 0;
let failures = 0;

async function check(name, fn) {
  checks += 1;
  try {
    await fn();
    console.log('  PASS ' + name);
  } catch (err) {
    failures += 1;
    console.log('  FAIL ' + name + ': ' + (err instanceof Error ? err.message : String(err)));
  }
}

console.log('=== E11 · Phase 2-A 契约（生命周期 / 监控 / 游戏账号） ===');

// ---------------------------------------------------------------------------
// A. 通道与处理器
// ---------------------------------------------------------------------------

const NEW_CHANNELS = [
  { key: 'entitySetStatus', channel: 'wisp:entity:set-status' },
  { key: 'entityMarkDeleting', channel: 'wisp:entity:mark-deleting' },
  // 已归档：恢复 / 彻底清除。两条独立通道，语义与 mark-deleting 各不相同，
  // 必须各自进白名单、各有主进程处理器与 preload 转发。
  { key: 'entityRestore', channel: 'wisp:entity:restore' },
  { key: 'entityPurge', channel: 'wisp:entity:purge' },
  { key: 'entityUpdate', channel: 'wisp:entity:update' },
  { key: 'kernelMetrics', channel: 'wisp:kernel:metrics' },
  { key: 'kernelQuota', channel: 'wisp:kernel:quota' },
  { key: 'playProfileList', channel: 'wisp:play:profile-list' },
  { key: 'playProfileSet', channel: 'wisp:play:profile-set' },
  { key: 'playProfileRemove', channel: 'wisp:play:profile-remove' },
  // 自动上下文窗口的只读预览（挂在 providers 命名空间内，不新增顶层键）
  {
    key: 'providerResolveModelContext',
    channel: 'wisp:provider:resolve-model-context',
  },
];

await check('新增通道都定义了常量、进了白名单、有主进程处理器', async () => {
  const whitelistIdx = dtoSrc.indexOf('export const IPC_CHANNELS');
  const whitelist = dtoSrc.slice(whitelistIdx, whitelistIdx + 4000);
  for (const { key, channel } of NEW_CHANNELS) {
    assert.ok(dtoSrc.includes(`'${channel}'`), `缺通道定义：${channel}`);
    const ref = 'IPC.' + key;
    assert.ok(whitelist.includes(ref), `白名单缺 ${ref}（${channel}）`);
    assert.ok(mainSrc.includes(`handle(${ref}`), `主进程缺处理器：${ref}`);
  }
});

await check('新增通道都有 preload 转发，且没有通用转发口', async () => {
  // 实体
  assert.ok(preloadSrc.includes('setStatus: (entityId, status)'), 'preload 应有 entities.setStatus');
  assert.ok(preloadSrc.includes('markDeleting: (entityId)'), 'preload 应有 entities.markDeleting');
  // 已归档的两条固定方法（不接受动态转发）
  assert.ok(preloadSrc.includes('restore: (entityId)'), 'preload 应有 entities.restore');
  assert.ok(preloadSrc.includes('purge: (entityId)'), 'preload 应有 entities.purge');
  // 档案热编辑
  assert.ok(preloadSrc.includes('update: (input)'), 'preload 应有 entities.update');
  // 内核
  assert.ok(preloadSrc.includes('metrics: () =>'), 'preload 应有 kernel.metrics');
  assert.ok(preloadSrc.includes('quota: (entityId)'), 'preload 应有 kernel.quota');
  // 账号
  assert.ok(preloadSrc.includes('profileList: () =>'), 'preload 应有 play.profileList');
  assert.ok(preloadSrc.includes('profileSet: (input)'), 'preload 应有 play.profileSet');
  assert.ok(preloadSrc.includes('profileRemove: (pluginId)'), 'preload 应有 play.profileRemove');

  // 不得引入按名字索引的动态转发
  const wispBlock = /const wisp = \{([\s\S]*?)\n\};/.exec(preloadSrc);
  assert.ok(wispBlock !== null, '应找到 wisp 对象');
  assert.ok(!/\[[a-zA-Z_$][\w$]*\]\s*\(/.test(wispBlock[1]), 'preload 不得出现动态方法索引');
});

await check('wisp 顶层命名空间为 7 个（含插件管理 plugins，Phase 2-A 未额外开新命名空间）', async () => {
  const m = /const wisp = \{([\s\S]*?)\n\};/.exec(preloadSrc);
  assert.ok(m !== null);
  const topKeys = (m[1].match(/^ {2}[a-zA-Z]+: \{/gm) ?? []).length;
  assert.strictEqual(topKeys, 7, `顶层键应为 7，实际 ${topKeys}`);
});

await check('app.js 对新增方法都是显式转发（E7 同款约束）', async () => {
  const appSrc = await readDistRenderer('app.js');
  for (const forward of [
    'window.wisp.entities.setStatus(',
    'window.wisp.entities.markDeleting(',
    // 已归档两条必须显式转发，不得走 api.entities[method] 动态索引
    'window.wisp.entities.restore(',
    'window.wisp.entities.purge(',
    'window.wisp.entities.update(',
    'window.wisp.kernel.metrics(',
    'window.wisp.kernel.quota(',
    'window.wisp.play.profileList(',
    'window.wisp.play.profileSet(',
    'window.wisp.play.profileRemove(',
  ]) {
    assert.ok(appSrc.includes(forward), `app.js 应显式转发：${forward}`);
  }
});

// ---------------------------------------------------------------------------
// B. 投影：形状 + 剥离内部字段
// ---------------------------------------------------------------------------

await check('projectEntityStatusChange 放行 active/paused，拒绝其它状态', async () => {
  const view = projectEntityStatusChange({ entityId: 'e1', status: 'paused', controlEpoch: 7 });
  assert.deepStrictEqual({ ...view }, { entityId: 'e1', status: 'paused', controlEpoch: 7 });

  for (const bad of ['deleting', 'unknown', 'ACTIVE', 0, null]) {
    assert.throws(
      () => projectEntityStatusChange({ entityId: 'e1', status: bad, controlEpoch: 1 }),
      /结构不符合契约/,
      `status=${JSON.stringify(bad)} 应被拒绝`,
    );
  }
});

await check('projectEntityStatusChange 不泄露 config / persona 等内部字段', async () => {
  const view = projectEntityStatusChange({
    entityId: 'e1',
    status: 'active',
    controlEpoch: 3,
    config: { persona: { identity: 'SECRET-PERSONA' }, providerId: 'SECRET-PROVIDER' },
    persona: { fingerprint: 'sha256:deadbeef' },
    secretRefs: { password: 'SECRET-REF' },
  });
  const s = JSON.stringify(view);
  for (const secret of ['SECRET-PERSONA', 'SECRET-PROVIDER', 'SECRET-REF', 'deadbeef']) {
    assert.ok(!s.includes(secret), `不得泄露 ${secret}，实际 ${s}`);
  }
  assert.deepStrictEqual(Object.keys(view).sort(), ['controlEpoch', 'entityId', 'status']);
});

await check('projectEntityMarkDeleting 固定 status=deleting', async () => {
  const view = projectEntityMarkDeleting({ entityId: 'e9', controlEpoch: 2, deletedAt: 'x', extra: 'y' });
  assert.deepStrictEqual({ ...view }, { entityId: 'e9', status: 'deleting', controlEpoch: 2 });
});

await check('projectEntityRestore 固定 status=active，且拒绝非 active', async () => {
  const view = projectEntityRestore({
    entityId: 'e9',
    status: 'active',
    controlEpoch: 5,
    runEpoch: 9,
    config: { persona: { identity: 'SECRET-PERSONA' } },
  });
  // 白名单投影：只放行三个字段，`runEpoch` / `config` 一律不进 renderer
  assert.deepStrictEqual({ ...view }, { entityId: 'e9', status: 'active', controlEpoch: 5 });
  // 恢复的语义就是「回到可用状态」：回别的值说明两侧理解已经不一致
  for (const bad of ['paused', 'deleting', 'ACTIVE', 0, null, undefined]) {
    assert.throws(
      () => projectEntityRestore({ entityId: 'e9', status: bad, controlEpoch: 1 }),
      /结构不符合契约/,
      `status=${JSON.stringify(bad)} 应被拒绝`,
    );
  }
});

await check('projectEntityPurge 要求 purged 与 dataDeleted 严格为 true', async () => {
  const view = projectEntityPurge({
    entityId: 'e9',
    purged: true,
    dataDeleted: true,
    config: { persona: { identity: 'SECRET-PERSONA' } },
    dbPath: 'SECRET-PATH',
  });
  assert.deepStrictEqual({ ...view }, { entityId: 'e9', purged: true, dataDeleted: true });
  const s = JSON.stringify(view);
  for (const secret of ['SECRET-PERSONA', 'SECRET-PATH']) {
    assert.ok(!s.includes(secret), `不得泄露 ${secret}，实际 ${s}`);
  }
  // 界面拿到这个结果就会把条目抹掉；未删干净却报 true 等于让用户失去重试机会
  for (const bad of [{ purged: true, dataDeleted: false }, { purged: false, dataDeleted: true }, {}]) {
    assert.throws(
      () => projectEntityPurge({ entityId: 'e9', ...bad }),
      /结构不符合契约/,
      `purge 结果 ${JSON.stringify(bad)} 应被拒绝`,
    );
  }
});

// ---------------------------------------------------------------------------
// B2. 档案热编辑：投影白名单 + 状态机边界
// ---------------------------------------------------------------------------

await check('主进程 entity.update handler 与 create 共用同一套 model / persona 白名单', async () => {
  // 抽共享函数的动机：这段校验原本内联在 entityCreate 里 70 行，
  // 加第二个调用点时极易复制走样。
  //
  // ⚠️ 这一段是**结构断言**（源码字符串），它的价值只有「别再复制第二份」这一条；
  // 真正的行为保证在下面 `共享白名单函数本体` 与渲染层往返用例里。位置调整
  // 会让它误红，这是刻意的：抽出的函数被内联回去时就该有人看一眼。
  const createBlock = mainSrc.slice(
    mainSrc.indexOf('handle(IPC.entityCreate'),
    mainSrc.indexOf('handle(IPC.entityUpdate'),
  );
  const updateBlock = mainSrc.slice(
    mainSrc.indexOf('handle(IPC.entityUpdate'),
    mainSrc.indexOf('// 实体详情（design §8.2）'),
  );
  assert.ok(createBlock.includes('sanitizeEntityModelInput('), 'entityCreate 应复用 model 白名单');
  assert.ok(updateBlock.includes('sanitizeEntityModelInput('), 'entityUpdate 应复用 model 白名单');
  assert.ok(createBlock.includes('sanitizeEntityPersonaInput('), 'entityCreate 应复用 persona 白名单');
  assert.ok(updateBlock.includes('sanitizeEntityPersonaInput('), 'entityUpdate 应复用 persona 白名单');
  // 更新入口必须校验 entityId 形状（裸 UUID v4，与 create 的 providerId 前缀不同）
  assert.ok(updateBlock.includes('requireEntityId('), 'entityUpdate 应校验 entityId');
  // 空提交（只有 entityId）必须被拒
  assert.ok(
    updateBlock.includes('至少需要提交一项可改内容'),
    'entityUpdate 应拒绝空提交',
  );
});

await check('共享白名单函数**行为**：未知键 / 越界 / 交叉约束逐条拒绝（不是只查源码）', async () => {
  // 上面那条结构断言只证明「两处都调了同一个函数」，这条证明「函数本身是对的」——
  // 两条合起来才覆盖「没有第二份实现 + 唯一那份正确」。
  //
  // 主进程那段是 inline 在 Electron 入口里的，没法直接 import（会带起 app 逻辑），
  // 所以行为断言落在**最终闸门**：内核 schema 的 `validateModelParams`。
  const { validateModelParams } = await import(
    pathToFileURL(join(repoRoot, 'dist', 'entity', 'schema.js')).href
  );
  const base = {
    temperature: 1,
    topP: 1,
    maxOutputTokens: null,
    contextWindowTokens: null,
    timeoutMs: 30000,
  };
  // 正面：合法值通过（含边界 0 / 1 / 2M / 256K）
  assert.doesNotThrow(() => validateModelParams({ ...base, temperature: 0 }));
  assert.doesNotThrow(() => validateModelParams({ ...base, topP: 1 }));
  assert.doesNotThrow(() => validateModelParams({ ...base, maxOutputTokens: 65535 }));
  assert.doesNotThrow(() =>
    validateModelParams({ ...base, contextWindowTokens: 2_097_152 }),
  );
  assert.doesNotThrow(() =>
    validateModelParams({
      ...base,
      contextWindowTokens: 2_097_152,
      maxOutputTokens: 262_144,
    }),
  );
  // 反面：逐条越界
  const badCases = [
    ['temperature 上越界', { temperature: 2.5 }],
    ['temperature 下越界', { temperature: -0.1 }],
    ['topP 为 0', { topP: 0 }],
    ['topP 上越界', { topP: 1.1 }],
    ['contextWindowTokens 非整数', { contextWindowTokens: 1024.5 }],
    ['contextWindowTokens 超 2M 上限', { contextWindowTokens: 2_097_153 }],
    ['maxOutputTokens 超 256K 上限', { maxOutputTokens: 262_145 }],
    ['timeoutMs 越界', { timeoutMs: 120001 }],
    ['未知键', { nope: 1 }],
    [
      'maxOutputTokens >= contextWindowTokens',
      { contextWindowTokens: 65_536, maxOutputTokens: 65_536 },
    ],
  ];
  for (const [name, patch] of badCases) {
    assert.throws(
      () => validateModelParams({ ...base, ...patch }),
      /INVALID_PARAMS|不符合|必须|未知/,
      `${name} 应被拒绝`,
    );
  }
});

await check('共享白名单函数本体：五个参数逐个校验 + 交叉检查', async () => {
  const fnBlock = mainSrc.slice(
    mainSrc.indexOf('function sanitizeEntityModelInput'),
    mainSrc.indexOf('function sanitizeEntityPersonaInput'),
  );
  for (const key of ['temperature', 'topP', 'maxOutputTokens', 'contextWindowTokens', 'timeoutMs']) {
    assert.ok(fnBlock.includes(`'${key}'`), `白名单应含 ${key}`);
  }
  assert.ok(
    fnBlock.includes('model.params.maxOutputTokens 必须小于 contextWindowTokens'),
    '应保留交叉校验',
  );
  // 上限必须来自内核单一常量源，不再各自写死 131072
  assert.ok(
    fnBlock.includes('MAX_CONTEXT_WINDOW_TOKENS') &&
      fnBlock.includes('MAX_OUTPUT_TOKENS_LIMIT'),
    '主进程白名单应引用内核常量 MAX_CONTEXT_WINDOW_TOKENS / MAX_OUTPUT_TOKENS_LIMIT',
  );
  // 上限必须来自内核单一常量源，不再各自写死 131072。
  // 断言前先剥掉注释：正文里保留「不再写死 131072」这类说明是有价值的，
  // 但代码里出现字面量就说明常量源又漏了一处。
  const fnCode = fnBlock
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '');
  assert.ok(
    !/131_?072/.test(fnCode),
    '主进程白名单代码里不应再出现硬编码 131072（注释除外）',
  );
  // 上下文窗口允许 null（自动跟随模型）
  assert.ok(
    fnBlock.includes("v !== null") ||
      (fnBlock.includes("paramsRaw['contextWindowTokens']") && fnBlock.includes('null')),
    'contextWindowTokens 应允许 null（自动模式）',
  );
  // 跨域键必须拒绝（不能把 providerId 混进 params）
  assert.ok(fnBlock.includes('model.params 含未知字段'), 'params 未知键应被拒');
});

await check('projectEntityUpdate 只放出六个字段，剥离 config / personaContent', async () => {
  const view = projectEntityUpdate({
    entityId: 'entity-a',
    status: 'active',
    changed: true,
    configVersion: 3,
    runEpoch: 7,
    controlEpoch: 7,
    fingerprint: 'sha256:' + 'a'.repeat(64),
    warnings: ['SPEECH_QA_STYLE_WARNING'],
    // 内核回包里带着这些，一个都不许进 renderer
    config: { displayName: 'SECRET-NAME', persona: { fingerprint: 'SECRET-FP' } },
    personaContent: { files: { 'IDENTITY.md': 'SECRET-PERSONA' } },
  });
  assert.deepStrictEqual(Object.keys(view).sort(), [
    'changed',
    'configVersion',
    'entityId',
    'fingerprint',
    'status',
    'warnings',
  ]);
  const s = JSON.stringify(view);
  for (const secret of ['SECRET-NAME', 'SECRET-FP', 'SECRET-PERSONA', 'runEpoch', 'controlEpoch']) {
    assert.ok(!s.includes(secret), `不得泄露 ${secret}，实际 ${s}`);
  }
});

await check('projectEntityUpdate 保留 changed=false 与 status=paused', async () => {
  const view = projectEntityUpdate({
    entityId: 'entity-a',
    status: 'paused',
    changed: false,
    configVersion: 1,
    fingerprint: 'sha256:' + 'b'.repeat(64),
    warnings: [],
  });
  assert.strictEqual(view.changed, false);
  assert.strictEqual(view.status, 'paused');
  assert.deepStrictEqual(view.warnings, []);
});

await check('projectEntityUpdate 拒绝未知状态与坏形状', async () => {
  const base = {
    entityId: 'entity-a',
    changed: true,
    configVersion: 1,
    fingerprint: 'sha256:' + 'c'.repeat(64),
  };
  // 状态是状态机的三值之一，别的值说明两侧版本不一致，必须报协议错误
  for (const bad of ['unknown', 'ACTIVE', 0, null]) {
    assert.throws(
      () => projectEntityUpdate({ ...base, status: bad }),
      /结构不符合契约/,
      `status=${JSON.stringify(bad)} 应被拒绝`,
    );
  }
  // changed 必须是布尔：拿它做 if 判断的地方不接受 truthy 字符串
  assert.throws(() => projectEntityUpdate({ ...base, status: 'active', changed: 'yes' }));
  // configVersion 从 1 起（update 只会递增）
  assert.throws(() =>
    projectEntityUpdate({ ...base, status: 'active', changed: true, configVersion: 0 }),
  );
});

await check('projectQuotaSnapshot 保留窗口数值并剥离内部账本字段', async () => {
  const view = projectQuotaSnapshot({
    ledgerNow: 1_700_000_000_000,
    lastSeq: 424242,
    unsettled: 3,
    meter: 'internal-meter-name',
    healthy: true,
    lastObservedRecordAtMs: 1_700_000_000_001,
    truncatedTailBytes: 512,
    dimensions: {
      globalMinute: { limit: 60, used: 12, windowMs: 60_000 },
      globalHour: { limit: 600, used: 100, windowMs: 3_600_000 },
      globalTokensHour: { limit: null, used: 5000, windowMs: 3_600_000 },
      globalConcurrent: { limit: 4, used: 1 },
      entity: {
        entityId: 'e1',
        minute: { limit: 10, used: 2 },
        hour: { limit: 100, used: 20 },
        concurrent: { limit: 2, used: 0 },
      },
    },
    slots: { global: 1, waitingUser: 0, latestExternal: 0 },
  });

  assert.strictEqual(view.globalMinute.limit, 60);
  assert.strictEqual(view.globalMinute.used, 12);
  assert.strictEqual(view.globalTokensHour.limit, null, '不限额必须保留为 null，不能变成 0');
  assert.strictEqual(view.globalConcurrent.windowMs, null, '并发维度没有窗口，应为 null');
  assert.strictEqual(view.unsettled, 3);
  assert.strictEqual(view.healthy, true);
  assert.strictEqual(view.entity.entityId, 'e1');

  const s = JSON.stringify(view);
  for (const internal of ['lastSeq', 'meter', 'internal-meter-name', 'truncatedTailBytes', 'lastObservedRecordAtMs', 'slots']) {
    assert.ok(!s.includes(internal), `不得透传内部字段 ${internal}，实际 ${s}`);
  }
});

await check('projectQuotaSnapshot 在 entityId 维度缺失时给 null', async () => {
  const view = projectQuotaSnapshot({
    ledgerNow: 1,
    unsettled: 0,
    healthy: true,
    dimensions: {
      globalMinute: { limit: 1, used: 0 },
      globalHour: { limit: 1, used: 0 },
      globalTokensHour: { limit: null, used: 0 },
      globalConcurrent: { limit: 1, used: 0 },
    },
  });
  assert.strictEqual(view.entity, null);
});

await check('projectKernelMetrics 剥离 requestIds / modes / dbPath 等内部字段', async () => {
  const view = projectKernelMetrics({
    bootId: 'boot-abc-123',
    gateway: {
      actualInvokeCount: 10,
      inFlight: 2,
      requestIds: ['req-AAAAAAAAAAAA', 'req-BBBBBBBBBBBB'],
      modes: [{ providerId: 'SECRET-PROVIDER', mode: 'stub' }],
    },
    arbiter: { actualExecuteCount: 9, cancelCount: 1, releaseCount: 8 },
    scheduler: {
      slots: { global: 1, byEntity: {}, byProvider: {}, waitingUser: 0, latestExternal: 0 },
      rejections: { quota: 3, halted: 1 },
      cancelCount: 2,
      gatewayDispatched: 10,
    },
    recorder: {
      globalCallCount: 10,
      resultCodeCounts: { success: 8, timeout: 2 },
      // 上游真实形状：只有 p50Ms / p99Ms（事件循环延迟）
      latency: { p50Ms: 120, p99Ms: 1500 },
    },
    memory: {
      // 上游真实形状：WorkerInfo（无 alive/faulted，含 workerPath）
      nodeVersion: 'v24.0.0',
      isMainThread: false,
      threadId: 3,
      sqliteVersion: '3.45.0',
      probeRows: 1,
      fts5Available: true,
      workerPath: 'C:/Users/SECRET-PATH/memory-worker.mjs',
    },
  });

  assert.strictEqual(view.inFlight, 2);
  assert.strictEqual(view.gatewayDispatched, 10);
  assert.strictEqual(view.globalCallCount, 10);
  assert.strictEqual(view.latency.p50, 120, 'p50 应从 p50Ms 映射');
  assert.strictEqual(view.latency.p99, 1500, 'p99 应从 p99Ms 映射');
  assert.strictEqual(view.latency.p95, null, '上游不提供 p95');
  assert.strictEqual(view.latency.count, null, '上游不提供样本数');
  assert.strictEqual(view.memoryWorker.started, true, 'info 非 null 即已启动');
  assert.strictEqual(view.memoryWorker.fts5Available, true);
  assert.deepStrictEqual({ ...view.rejections }, { quota: 3, halted: 1 });
  assert.deepStrictEqual({ ...view.resultCodeCounts }, { success: 8, timeout: 2 });

  const s = JSON.stringify(view);
  for (const internal of [
    'req-AAAAAAAAAAAA',
    'SECRET-PROVIDER',
    'SECRET-PATH',
    'workerPath',
    'dbPath',
    'workerId',
    'isMainThread',
    'stub',
    'actualInvokeCount',
    'releaseCount',
  ]) {
    assert.ok(!s.includes(internal), `不得透传内部字段 ${internal}，实际 ${s}`);
  }
});

await check('projectKernelMetrics 无样本时延迟为 null 而不是 0', async () => {
  const view = projectKernelMetrics({
    bootId: 'b',
    gateway: { inFlight: 0 },
    scheduler: { slots: {}, rejections: {}, cancelCount: 0, gatewayDispatched: 0 },
    // 上游无样本时返回 p50Ms: 0 / p99Ms: 0
    recorder: { globalCallCount: 0, resultCodeCounts: {}, latency: { p50Ms: 0, p99Ms: 0 } },
    memory: null,
  });
  assert.strictEqual(view.latency.p50, null, '0 应视为无样本，不能显示成 0ms');
  assert.strictEqual(view.latency.p99, null);
  assert.strictEqual(view.latency.p95, null);
  assert.strictEqual(view.latency.count, null);
  assert.strictEqual(view.memoryWorker.started, false, 'info 为 null 应表示未启动');
});

await check('projectKernelMetrics 对畸形输入不抛错', async () => {
  for (const input of [{}, { bootId: 'b' }, { bootId: 'b', gateway: null, scheduler: null, recorder: null, memory: null }]) {
    const view = projectKernelMetrics(input);
    assert.ok(typeof view.bootId === 'string');
    assert.strictEqual(typeof view.inFlight, 'number');
  }
});

await check('projectPlayProfiles 逐字段重建并限制数量', async () => {
  const view = projectPlayProfiles({
    accounts: [
      { pluginId: 'p1', account: 'Arona', note: '主号', addedAt: '2026-11-27T00:00:00Z', secret: 'SECRET' },
      { pluginId: 'p2', account: 'Plana', note: null, addedAt: null },
    ],
  });
  assert.strictEqual(view.accounts.length, 2);
  assert.deepStrictEqual({ ...view.accounts[0] }, {
    pluginId: 'p1',
    account: 'Arona',
    note: '主号',
    addedAt: '2026-11-27T00:00:00Z',
  });
  assert.ok(!JSON.stringify(view).includes('SECRET'), '不得透传多余字段');
});

await check('projectPlayProfiles 超过 64 条时拒绝（投影层是硬边界）', async () => {
  const many = { accounts: Array.from({ length: 65 }, (_, i) => ({ pluginId: 'p' + String(i), account: 'a' })) };
  assert.throws(() => projectPlayProfiles(many), /结构不符合契约/);
});

// ---------------------------------------------------------------------------
// C. 渲染层行为
// ---------------------------------------------------------------------------

function makeFakeDom(html) {
  const byId = new Map();
  const registry = [];
  /** 当前聚焦元素。真实 DOM 由浏览器维护，这里最小模拟，供 confirm 的焦点闸门断言用。 */
  let activeEl = null;
  /** 文档级监听器（`confirm()` 的 Escape / Enter 挂在 document 捕获阶段）。 */
  const docListeners = new Map();

  class FakeClassList {
    constructor(node) {
      this._node = node;
    }
    _tokens() {
      return this._node.className ? this._node.className.split(/\s+/).filter(Boolean) : [];
    }
    add(...names) {
      const s = new Set(this._tokens());
      for (const n of names) if (n) s.add(n);
      this._node.className = [...s].join(' ');
    }
    remove(...names) {
      const s = new Set(this._tokens());
      for (const n of names) s.delete(n);
      this._node.className = [...s].join(' ');
    }
    toggle(name, force) {
      const s = new Set(this._tokens());
      const has = s.has(name);
      const next = force === undefined ? !has : Boolean(force);
      if (next) s.add(name);
      else s.delete(name);
      this._node.className = [...s].join(' ');
      return next;
    }
    contains(name) {
      return this._tokens().includes(name);
    }
  }

  class FakeNode {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this.id = '';
      this.className = '';
      this.title = '';
      this.value = '';
      this.disabled = false;
      this.placeholder = '';
      this.children = [];
      this.attributes = new Map();
      this.listeners = new Map();
      this.parentNode = null;
      this.style = {};
      this._text = '';
      this._scrollTop = 0;
      this.classList = new FakeClassList(this);
      registry.push(this);
    }
    get firstChild() {
      return this.children[0] ?? null;
    }
    get childElementCount() {
      return this.children.length;
    }
    get options() {
      return this.children.filter((c) => c.tagName === 'OPTION');
    }
    get scrollHeight() {
      return this.children.length * 100;
    }
    get scrollTop() {
      return this._scrollTop;
    }
    set scrollTop(v) {
      this._scrollTop = Number(v) || 0;
    }
    get textContent() {
      if (this.children.length === 0) return this._text;
      return this._text + this.children.map((c) => c.textContent).join('');
    }
    set textContent(v) {
      this._text = String(v ?? '');
      this.children = [];
    }
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
      if (k === 'id') {
        this.id = String(v);
        byId.set(this.id, this);
      } else if (k === 'value') {
        this.value = String(v);
      }
    }
    getAttribute(k) {
      return this.attributes.has(k) ? this.attributes.get(k) : null;
    }
    appendChild(child) {
      this.children.push(child);
      if (child && typeof child === 'object') child.parentNode = this;
      return child;
    }
    removeChild(child) {
      const i = this.children.indexOf(child);
      if (i >= 0) this.children.splice(i, 1);
      if (child && typeof child === 'object') child.parentNode = null;
      return child;
    }
    addEventListener(t, f) {
      if (!this.listeners.has(t)) this.listeners.set(t, []);
      this.listeners.get(t).push(f);
    }
    removeEventListener(t, f) {
      // 必须真的摘掉：`confirm()` 的 finish 会成对移除 keydown，
      // 若这里空实现，测「监听是否泄漏」的用例会因为桩不离场而**永远对称**，
      // 反而掩盖真实的泄漏缺陷。
      const list = this.listeners.get(t);
      if (!list) return;
      const i = list.indexOf(f);
      if (i >= 0) list.splice(i, 1);
    }
    dispatchEvent(e) {
      // 真实浏览器里 `click` 是**冒泡**的，事件委托（`list.addEventListener`
      // 加 `event.target.closest(...)`）正是建立在这一点上。桩若不冒泡，
      // 委托路径永远走不到 —— 表现为「点了没反应，但测试还是绿的」。
      //
      // 同理必须设 `target` / `currentTarget`：委托代码读的是 `event.target`，
      // 桩里留空会让 handler 在第一行就 `return`。
      // 冒泡过程中 `target` 保持最初那个节点，`currentTarget` 逐层变化。
      const bubbles = e.bubbles !== false;
      if (e.target === undefined || e.target === null) e.target = this;
      e.currentTarget = this;
      for (const f of (this.listeners.get(e.type) || []).slice()) f.call(this, e);
      if (bubbles && this.parentNode && typeof this.parentNode.dispatchEvent === 'function') {
        this.parentNode.dispatchEvent(e);
      }
      e.currentTarget = null;
      return true;
    }
    focus() {
      // ⚠️ 必须模拟真实浏览器的关键语义：`display: none` 的元素上
      // `focus()` 是**空操作**，`document.activeElement` 不会变。
      //
      // `ui-core.js` 的修复正是靠这条语义成立的 —— 焦点必须等主体挂上
      // `is-in`（`display: flex`）之后再设。如果这里无条件把 activeEl
      // 指到自己，「focus 在可见之后执行」这个断言在同步/异步两种实现下
      // 都会通过，就成了假覆盖。
      //
      // 判据：从自身向上找，链上须存在带 `is-in` 的 `.modal`
      // （与 style.css 的 `.modal.is-in { display: flex }` 对齐）。
      if (!this.isRendered()) return;
      activeEl = this;
    }
    /**
     * 该元素在当前 fake DOM 里是否处于「可被聚焦」的显示态。
     *
     * 只建模本工程真正依赖的那一条规则：`.modal` 默认 `display:none`，
     * 元素自身带 `is-in` 才可见。其余元素（输入框、按钮等）恒为可见。
     */
    isRendered() {
      let node = this;
      while (node) {
        if (node.classList && node.classList.contains('modal')) {
          return node.classList.contains('is-in');
        }
        node = node.parentNode;
      }
      return true;
    }
    select() {}
    querySelectorAll() {
      return [];
    }
    /**
     * 从自身向上找第一个匹配的元素。
     *
     * 必须真实现而不是恒返回 `null`：已归档的按钮用的是**事件委托**
     * （列表会被整块重绘，逐条 bind 会积累失效监听器），委托靠的正是
     * `event.target.closest('[data-trash-action]')`。桩里恒返回 null 会让
     * 那条路径永远走不到，测试反而变成「点了没反应也绿」。
     */
    closest(selector) {
      let node = this;
      while (node) {
        if (node.tagName && matches(node, selector)) return node;
        node = node.parentNode;
      }
      return null;
    }
    /** 该节点上某类监听器的当前数量（断言成对挂载 / 摘除用）。 */
    listenerCount(t) {
      return (this.listeners.get(t) || []).length;
    }
  }

  function matches(node, selector) {
    const sel = selector.trim();
    if (sel.startsWith('.')) return String(node.className || '').split(/\s+/).includes(sel.slice(1));
    if (sel.startsWith('#')) return node.id === sel.slice(1);
    const attr = /^\[([a-zA-Z-]+)="([^"]*)"\]$/.exec(sel);
    if (attr) return node.getAttribute(attr[1]) === attr[2];
    // 「属性存在」选择器（`[data-trash-action]`）。事件委托常用这种写法 ——
    // 少了这条，`closest('[data-trash-action]')` 永远返回 null，
    // 委托路径在桩里根本走不到。
    const attrExists = /^\[([a-zA-Z-]+)\]$/.exec(sel);
    if (attrExists) return node.getAttribute(attrExists[1]) !== null;
    return node.tagName === sel.toUpperCase();
  }

  const document = {
    readyState: 'complete',
    visibilityState: 'visible',
    documentElement: new FakeNode('html'),
    body: new FakeNode('body'),
    get activeElement() {
      // 真实 DOM 由浏览器维护焦点；这里最小模拟，够 `confirm()` 的
      // 「Enter 是否只在弹窗内生效」闸门使用即可。
      return activeEl;
    },
    getElementById: (id) => byId.get(id) ?? null,
    createElement: (t) => new FakeNode(t),
    createElementNS: (_n, t) => new FakeNode(t),
    createTextNode: (t) => {
      const n = new FakeNode('#text');
      n._text = String(t);
      return n;
    },
    querySelector: (s) => {
      const hits = registry.filter((n) => matches(n, s));
      return hits.length > 0 ? hits[0] : null;
    },
    querySelectorAll: (s) => {
      const sels = String(s).split(',').map((x) => x.trim());
      return registry.filter((n) => sels.some((x) => matches(n, x)));
    },
    addEventListener: (t, f) => {
      if (!docListeners.has(t)) docListeners.set(t, []);
      docListeners.get(t).push(f);
    },
    removeEventListener: (t, f) => {
      const list = docListeners.get(t);
      if (!list) return;
      const i = list.indexOf(f);
      if (i >= 0) list.splice(i, 1);
    },
    /** 派发文档级事件（模拟用户在页面任意处按下按键）。 */
    __dispatch: (e) => {
      for (const f of (docListeners.get(e.type) || []).slice()) f.call(document, e);
    },
    /**
     * 真实 DOM 的 `dispatchEvent`。
     *
     * 与 `__dispatch` 的区别是**会遵守 `preventDefault()`**：视图里
     * 「嵌套 confirm 按 Escape 不误关底层弹窗」的判据正是 `event.defaultPrevented`，
     * 用不看 `preventDefault` 的桩去验那条闸门永远验不出来。
     */
    dispatchEvent: (e) => {
      const evt = e ?? {};
      let prevented = evt.defaultPrevented === true;
      if (typeof evt.preventDefault !== 'function') {
        evt.preventDefault = () => {
          prevented = true;
        };
      } else {
        const rawPrevent = evt.preventDefault.bind(evt);
        evt.preventDefault = () => {
          prevented = true;
          rawPrevent();
        };
      }
      Object.defineProperty(evt, 'defaultPrevented', {
        configurable: true,
        get: () => prevented,
      });
      for (const f of (docListeners.get(evt.type) || []).slice()) f.call(document, evt);
      return !prevented;
    },
    /**
     * 构造一个**已处于** `preventDefault()` 状态的键盘事件。
     *
     * 用于验证「嵌套 confirm 里按 Escape 不得误关底层弹窗」：`ui-core.js`
     * 的 `confirm()` 在 document 捕获阶段 `preventDefault()` 但不
     * `stopPropagation()`，于是事件继续传到已归档弹窗的监听器上 ——
     * 那边必须看 `defaultPrevented` 才不误关。
     *
     * 直接对普通事件 `defineProperty` 会撞上不可重定义的 `defaultPrevented`
     * （它是 Event 原型上的 getter），所以这里造一个只为该断言服务的替身。
     */
    __makePreventedKeyEvent: (key) => ({
      type: 'keydown',
      key,
      bubbles: true,
      cancelable: true,
      defaultPrevented: true,
      preventDefault: () => undefined,
    }),
    /** 当前注册的文档级监听器数量（断言成对挂载 / 摘除用）。 */
    __listenerCount: (t) => (docListeners.get(t) || []).length,
    execCommand: () => false,
  };

  // 节点清单从**真实 HTML** 抽，而不是手写：手写会掩盖「HTML 漏了某个 id」。
  for (const m of html.matchAll(/\sid="([^"]+)"/g)) {
    const id = m[1];
    const node = new FakeNode(
      id === 'chat-turns' || id === 'entity-list' || id === 'insp-play-list'
        ? 'ul'
        : id === 'chat-entity' || id === 'play-entity' || id === 'play-profile-plugin'
          ? 'select'
          : 'div',
    );
    node.id = id;
    byId.set(id, node);
  }
  for (const m of html.matchAll(/<button[^>]*class="insp-tab[^"]*"[^>]*data-insp="([^"]+)"[^>]*>/g)) {
    const tab = new FakeNode('button');
    tab.className = 'insp-tab' + (m[1] === 'profile' ? ' is-active' : '');
    tab.setAttribute('data-insp', m[1]);
  }
  for (const m of html.matchAll(/<div[^>]*class="insp-panel[^"]*"[^>]*data-insp-panel="([^"]+)"[^>]*>/g)) {
    const panel = new FakeNode('div');
    panel.className = 'insp-panel' + (m[1] === 'profile' ? ' is-active' : '');
    panel.setAttribute('data-insp-panel', m[1]);
  }

  return { document, byId };
}

const flush = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const ok = (value) => ({ ok: true, value });

/** 递归收集节点的全部文本（等价于 outerHTML 的可扫文本内容）。 */
function collectText(node) {
  if (!node) return '';
  let out = String(node.textContent || '');
  for (const child of node.children || []) out += ' ' + collectText(child);
  return out;
}

/**
 * 等渲染层把某一屏真正画出来（**正向**等待：状态成立才继续）。
 *
 * 这里替掉的是「无条件 `await flush(ms)` 硬睡」的盲等：原先每条用例都要先睡
 * 40–320ms，赌 bootstrap 的首屏与视图拉取已经跑完。改成等条件后，正常路径
 * 在几个 tick 内就返回，`ms` 只作**上限**保留（时序语义不变、只是不再白等）。
 *
 * ⚠️ 负向断言（"等满窗口确认没发生"）不得改成本函数 —— 提前返回即假绿。
 */
const until = (pred, ms = 2000, describe = undefined) => waitForCondition(pred, ms, 2, describe);

/**
 * bootstrap 是否已经把首屏「陪伴」视图挂起来。
 *
 * 判据取 `#entity-list`（左栏伙伴列表）里出现了**真实条目**（不是
 * `li.is-empty` 空态）：bootstrap 末尾会 `showView('companions')`，
 * `onEnter` → `loadEntities()` → `selectEntity()`（先拉详情）→ `renderList()`
 * 才建出可点的 `.companion` 按钮。
 *
 * ⚠️ 不能用「children.length > 0」：`clearSelection()` 会先塞一条
 * `is-empty` 的「还没有伙伴」，那个假阳性会让所有「首屏已就绪」的判断提前
 * 返回，后续依赖详情/服务商列表的用例就会看到半成品状态。
 */
const booted = (byId) => () =>
  (byId.get('entity-list')?.children ?? []).some((n) => !String(n.className || '').includes('is-empty'));

/**
 * 详情区是否已经落地。
 *
 * `renderDetail()` 有三个分支，节点形状各不相同，这里都认：
 *   - 有详情：`#ed-kv` 首个子节点是 `<dt>`
 *   - 详情未到：首个子节点是 `div.empty-state`
 *   - 拉取失败（如 deleting 时 inspect 必抛）：首个子节点是 `div.hint.is-error`
 *
 * 「未到」不算落地 —— 那正是旧代码靠硬睡熬过去的那段窗口。
 */
const detailSettled = (byId) => () => {
  const first = byId.get('ed-kv')?.children?.[0];
  if (!first) return false;
  return first.tagName === 'DT' || String(first.className || '').includes('is-error');
};

/** 同上，但判据取 document（`bootRenderer` 没解构 `byId` 的用例用这个）。 */
const bootedDoc = (doc) => () =>
  (doc.getElementById('entity-list')?.children ?? []).some(
    (n) => !String(n.className || '').includes('is-empty'),
  );

/**
 * 首屏伙伴区块是否已经渲染过一轮（**允许正常列表为空**）。
 *
 * `booted()` 要求正常列表里出现真实条目，那个判据在「伙伴都在已归档中」
 * 的场景下永远不会成立 —— 正常列表本来就该是空的。
 *
 * 这里改用两个与拆分结果直接相关的信号之一：左栏出现了任何子节点
 * （空态 `li.is-empty` 也算「渲染过一轮」），或已归档入口已经按拆分结果
 * 打上了 `has-items`。前者覆盖「两名册都空」，后者覆盖「只有已归档有内容」。
 */
const companionsRendered = (byId) => () => {
  const listChildren = byId.get('entity-list')?.children.length ?? 0;
  if (listChildren > 0) return true;
  return byId.get('entity-trash-open')?.classList.contains('has-items') === true;
};

/** 编辑档案弹窗是否已挂上 `is-in`（`openEditor()` 是 async，不是同步可见）。 */
const editorOpen = (byId) => () => byId.get('entity-edit-modal')?.classList.contains('is-in') === true;

/** 世界页账号列表是否已经渲染（空态也算渲染完成 —— 那是内核真的没账号）。 */
const playLoaded = (byId) => () => (byId.get('play-profile-list')?.children.length ?? 0) > 0;

/**
 * 世界页「账号 + 插件下拉」两块都拉完了没有。
 *
 * `loadProfiles()` 与 `loadPlugins()` 是两条独立 IPC，账号列表先落地时为真、
 * 但插件下拉还是空的 —— 那时候 `#play-profile-plugin` 里没有任何 `<option>`，
 * 「选中插件再提交」的用例会静默把 `value` 设成空串。
 * 判据取 `calls.profileList > 0 && 下拉非空`。
 */
const playReady = (byId, calls) => () =>
  calls.profileList > 0 && (byId.get('play-profile-plugin')?.children.length ?? 0) > 0;

/** 真实 `confirm()` 弹窗是否已进入可见态（靠 rAF 切显示，故不能同步断言）。 */
const modalVisible = (doc) => () => {
  const mask = doc.body.children.find((n) => n.classList.contains('modal-mask')) ?? null;
  if (mask === null) return false;
  return mask.classList.contains('is-in');
};

async function bootRenderer(scenario = {}) {
  const { document, byId } = makeFakeDom(htmlSrc);
  const uiCoreSrc = await readDistRenderer('ui-core.js');
  const views = ['view-companions.js', 'view-play.js', 'view-providers.js', 'view-runtime.js'];
  const contents = [];
  for (const v of views) contents.push(await readDistRenderer(v));
  const appSrc = await readDistRenderer('app.js');

  const calls = {
    setStatus: [],
    markDeleting: [],
    restore: [],
    purge: [],
    update: [],
    metrics: 0,
    quota: 0,
    profileList: 0,
    profileSet: [],
    profileRemove: [],
  };
  const store = new Map();
  const sandbox = {
    document,
    console,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (f) => setTimeout(f, 0),
    localStorage: { getItem: () => null, setItem: () => {} },
    matchMedia: () => ({ matches: false, addEventListener: () => {} }),
    navigator: {},
    TextEncoder,
    Event: class {
      constructor(type, opts) {
        this.type = type;
        this.cancelable = Boolean(opts && opts.cancelable);
      }
      preventDefault() {}
    },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  sandbox.wisp = {
    providers: {
      presets: async () => ok({ families: [] }),
      // 服务商列表：默认一个，用例可以传 `scenario.providers` 造多个。
      // 编辑弹窗打开时会拉一次并同步进 store（详情页按 id 反查中文名靠它）。
      list: async () => ok({ providers: scenario.providers || [
        { id: 'prov-1', displayName: '提供商一' },
      ] }),
      // 拉模型：`scenario.fetchModels` 可给「按 providerId 返回不同延迟」的实现，
      // 用来验「切换服务商后迟到响应不得覆盖新候选」。
      fetchModels: async (providerId) => {
        if (scenario.fetchModels) return scenario.fetchModels(providerId);
        return ok({ models: ['model-' + providerId] });
      },
    },
    entities: {
      // ⚠️ 用**可变**的两份状态：`list` 的摘要与 `inspect` 的详情各自独立变化，
      // 这样才测得出「列表已 paused 但详情还是 active」这类不同步。
      list: async () =>
        ok({
          entities: (scenario.entities || [
            {
              entityId: 'entity-a',
              displayName: '阿罗娜',
              configVersion: 1,
              fingerprint: 'sha256:abcdef0123456789',
              providerId: 'prov-1',
              modelId: 'deepseek-flash',
            },
          ]).map((e) => ({
            ...e,
            // 列表状态跟随 live 状态（模拟内核权威）
            status: scenario.entityStatus || 'active',
          })),
          orphanIds: [],
        }),
      // ⚠️ `deleting` 实体 inspect **必须失败** —— 这是内核实况。
      //
      // `entity.inspect` → `manager.require()` → `src/entity/index.ts` 的
      // `require()` 对 `status === 'deleting'` 显式抛 ENTITY_UNAVAILABLE。
      // 早先的桩让 deleting 也能成功 inspect，于是掩盖了「终态不能靠详情渲染」
      // 这个真实约束。
      inspect: async (entityId) => {
        const target = (scenario.entities || []).find((e) => e.entityId === entityId);
        const status = scenario.entityStatus || (target && target.status) || 'active';
        if (status === 'deleting') {
          throw new Error('ENTITY_UNAVAILABLE: 实体正在删除');
        }
        return ok({
          entity: {
            entityId,
            displayName: (scenario.detailOverrides && scenario.detailOverrides.displayName) || '阿罗娜',
            status,
            configVersion: 1,
            fingerprint: 'sha256:abcdef0123456789',
            model: {
              providerId: 'prov-1',
              modelId: 'deepseek-flash',
              params: {
                temperature: 0.3,
                topP: 1,
                maxOutputTokens: 2048,
                contextWindowTokens: 65536,
                timeoutMs: 30000,
              },
            },
            persona: (scenario.detailOverrides && scenario.detailOverrides.persona) || {},
          },
        });
      },
      create: async () => ok({}),
      setStatus: async (entityId, status) => {
        calls.setStatus.push({ entityId, status });
        // 内核权威状态变了，列表与详情都要跟着变
        scenario.entityStatus = status;
        return ok({ entityId, status, controlEpoch: 2 });
      },
      markDeleting: async (entityId) => {
        calls.markDeleting.push({ entityId });
        scenario.entityStatus = 'deleting';
        return ok({ entityId, status: 'deleting', controlEpoch: 3 });
      },
      // 恢复。内核语义是「只要目标在 deleting 就回到 active」，
      // 其它状态抛 INVALID_STATE —— 桩里同样保持这条，否则界面上的
      // 「只有已归档中才有恢复按钮」就测不出真实约束。
      //
      // 注：错误文案与 `src/entity/index.ts` 的 `WispError` 保持逐字一致。
      // 内核那句仍是旧词「回收站」——内核不在本轮范围内，若这里单方面改成
      // 「已归档」，桩就会跑在真值前面，任何依赖该文案的断言都无法暴露不一致。
      restore: async (entityId) => {
        calls.restore.push({ entityId });
        if (scenario.restoreError) throw scenario.restoreError;
        if (String(scenario.entityStatus || 'active') !== 'deleting') {
          throw new Error('INVALID_STATE: 只有回收站中的实体才能恢复');
        }
        scenario.entityStatus = 'active';
        return ok({ entityId, status: 'active', controlEpoch: 4 });
      },
      // 彻底清除。同样要求目标已在已归档中（错误文案同上，与内核逐字一致）。
      purge: async (entityId) => {
        calls.purge.push({ entityId });
        if (scenario.purgeError) throw scenario.purgeError;
        if (String(scenario.entityStatus || 'active') !== 'deleting') {
          throw new Error('INVALID_STATE: 只有回收站中的实体才能彻底删除');
        }
        // 删完就从注册表里消失：列表不再返回它
        scenario.entityStatus = 'active';
        scenario.entities = [];
        return ok({ entityId, purged: true, dataDeleted: true });
      },
      // 档案热编辑。`updateError` 用来演「内核拒绝保存」——
      // 界面必须保持弹窗打开并保留输入，否则用户刚敲的长文本会蒸发。
      update: async (input) => {
        calls.update.push(input);
        if (scenario.updateError) throw scenario.updateError;
        // 模拟内核：写入后详情与列表都跟着变
        scenario.detailOverrides = {
          displayName: input.displayName,
          persona: input.persona,
        };
        return ok({
          entityId: input.entityId,
          status: scenario.entityStatus || 'active',
          changed: true,
          configVersion: 2,
          fingerprint: 'sha256:abcdef0123456789',
          warnings: [],
        });
      },
    },
    chat: { say: async () => ok({}), recent: async (entityId) => ok({ entityId, turns: [] }) },
    desktop: {
      status: async () =>
        ok({
          lifecycle: 'ready',
          canControl: true,
          dataDir: 'D:/tmp',
          kernel: { halted: false, phase: 'running', pid: 1, bootId: 'b1', revision: 1 },
          error: null,
        }),
      restart: async () => ok(null),
      onState: () => () => {},
    },
    kernel: {
      halt: async () => ok({}),
      resume: async () => ok({}),
      metrics: async () => {
        calls.metrics += 1;
        if (scenario.metricsError) throw scenario.metricsError;
        return ok(
          scenario.metrics || {
            bootId: 'b1',
            inFlight: 2,
            gatewayDispatched: 10,
            schedulerSlots: { global: 1, waitingUser: 0, latestExternal: 0 },
            rejections: {},
            cancelCount: 0,
            globalCallCount: 10,
            resultCodeCounts: { success: 8 },
            // 无样本：上游给 0，投影转成 null
            latency: { p50: null, p95: null, p99: null, count: null },
            memoryWorker: { started: false, nodeVersion: null, sqliteVersion: null, fts5Available: null, probeRows: null },
          },
        );
      },
      quota: async (entityId) => {
        calls.quota += 1;
        if (scenario.quotaError) throw scenario.quotaError;
        return ok(
          scenario.quota || {
            ledgerNow: 1,
            unsettled: 0,
            healthy: true,
            globalMinute: { limit: 60, used: 12, windowMs: 60000 },
            globalHour: { limit: 600, used: 12, windowMs: 3600000 },
            globalTokensHour: { limit: null, used: 100, windowMs: 3600000 },
            globalConcurrent: { limit: 4, used: 1, windowMs: null },
            entity: entityId
              ? {
                  entityId,
                  minute: { limit: 10, used: 2, windowMs: 60000 },
                  hour: { limit: 100, used: 2, windowMs: 3600000 },
                  concurrent: { limit: 2, used: 0, windowMs: null },
                }
              : null,
          },
        );
      },
    },
    play: {
      plugins: async () =>
        ok({
          plugins: [
            { pluginId: 'wisp-plugin-minecraft', displayName: 'Minecraft', gameId: 'minecraft', ready: true, active: true },
          ],
        }),
      presence: async () => ok({ present: false, pluginId: null, label: null, address: null, reportedAt: null }),
      reportPresence: async () => ok({}),
      clearPresence: async () => ok({}),
      status: async (entityId) => ok({ entityId, games: [] }),
      leave: async () => ok({ ok: true }),
      profileList: async () => {
        calls.profileList += 1;
        return ok({
          accounts: (scenario.accounts || []).map((a) => ({
            pluginId: a.pluginId,
            account: a.account,
            note: a.note ?? null,
            addedAt: a.addedAt ?? null,
          })),
        });
      },
      // ⚠️ 这里要区分**两层**形状，别混在一起：
      //
      //   内核 RPC 层（`src/play/control.ts`）：
      //     play.profile.set    → { ok, pluginId, account, addedAt }  单条
      //     play.profile.remove → { ok, removed }                    只有布尔
      //   桌面桥 DTO 层（`main.ts` 的 handler）：
      //     三个方法都返回 { accounts: [...] } 全量（写操作后回读 list）
      //
      // 渲染层拿到的是**桥 DTO**，所以这里的桩应返回 `{ accounts }`。
      // 内核层的单条/布尔形状由下面那条「写操作必须回读全量列表」的
      // 静态断言去锁（它读 main.ts 源码，验的就是内核层）。
      //
      // 早先这两层被混成一件事：桩返回 `{accounts}` 而 main 直接把 set 的
      // 返回投影 —— 于是「列表被刷空」的真缺陷测不出来。
      profileSet: async (input) => {
        calls.profileSet.push(input);
        const next = (scenario.accounts || []).filter((a) => a.pluginId !== input.pluginId);
        next.push({
          pluginId: input.pluginId,
          account: input.account,
          note: input.note || null,
          addedAt: 'x',
        });
        scenario.accounts = next;
        // 模拟 main.ts 的行为：写成功后回读 list 再投影
        return ok({ accounts: scenario.accounts.map((a) => ({ ...a })) });
      },
      profileRemove: async (pluginId) => {
        calls.profileRemove.push({ pluginId });
        scenario.accounts = (scenario.accounts || []).filter((a) => a.pluginId !== pluginId);
        return ok({ accounts: scenario.accounts.map((a) => ({ ...a })) });
      },
    },
  };

  vm.createContext(sandbox);
  // 只跑 ui-core + 四个视图 + app（顺序与真实 index.html 一致）
  vm.runInContext(uiCoreSrc, sandbox, { filename: 'ui-core.js' });
  for (let i = 0; i < contents.length; i += 1) {
    vm.runInContext(contents[i], sandbox, { filename: views[i] });
  }
  vm.runInContext(appSrc, sandbox, { filename: 'app.js' });
  // 原：`await flush(60)` —— 等 bootstrap 的首屏渲染落地。改成等条件（60ms 作上限）。
  //
  // 判据用 `companionsRendered` 而不是 `booted`：后者要求正常列表里有真实条目，
  // 而「伙伴都在已归档中」的场景下正常列表本来就该是空的（那正是本次要验证的
  // 列表分离），用 `booted` 会让这类用例在起跑线上超时。
  await until(
    companionsRendered(byId),
    60,
    () =>
      `#entity-list 未渲染（children=${byId.get('entity-list')?.children.length ?? 'n/a'}，` +
      `trash-open=${String(byId.get('entity-trash-open')?.className ?? 'n/a')}）`,
  );

  return { sandbox, byId, calls, store, document };
}

await check('渲染层：paused 伙伴禁言且按钮切成「恢复伙伴」', async () => {
  const { byId } = await bootRenderer({ entityStatus: 'paused' });
  await until(detailSettled(byId), 40); // 原 flush：等条件成立

  const toggle = byId.get('ed-toggle-status');
  assert.ok(toggle, 'index.html 应有 #ed-toggle-status');
  assert.strictEqual(toggle.textContent, '恢复伙伴', `paused 时按钮应为「恢复伙伴」，实际 ${toggle.textContent}`);

  const input = byId.get('chat-input');
  assert.strictEqual(input.disabled, true, 'paused 时对话输入必须禁用');
  assert.ok(
    String(input.placeholder || '').includes('暂停'),
    `placeholder 应说明原因，实际 ${JSON.stringify(input.placeholder)}`,
  );
  assert.strictEqual(byId.get('chat-send').disabled, true, 'paused 时发送按钮必须禁用');
});

await check('渲染层：active 伙伴可对话，按钮为「暂停伙伴」', async () => {
  const { byId } = await bootRenderer({ entityStatus: 'active' });
  await until(detailSettled(byId), 40); // 原 flush：等条件成立
  assert.strictEqual(byId.get('ed-toggle-status').textContent, '暂停伙伴');
  assert.strictEqual(byId.get('chat-input').disabled, false);
  assert.strictEqual(byId.get('chat-send').disabled, false);
});

await check('渲染层：点「暂停伙伴」调用 entity.set-status(paused)', async () => {
  const { byId, calls, sandbox } = await bootRenderer({ entityStatus: 'active' });
  await until(detailSettled(byId), 40); // 原 flush：等条件成立

  const toggle = byId.get('ed-toggle-status');
  toggle.dispatchEvent({ type: 'click' });
  await until(() => calls.setStatus.length === 1, 80); // 原 flush：等条件成立

  assert.strictEqual(calls.setStatus.length, 1, `应调用一次 setStatus，实际 ${calls.setStatus.length}`);
  assert.deepStrictEqual(calls.setStatus[0], { entityId: 'entity-a', status: 'paused' });
  void sandbox;
});

await check('渲染层：归档必须二次确认，取消则不调用', async () => {
  const { byId, calls, sandbox } = await bootRenderer({ entityStatus: 'active' });
  await until(detailSettled(byId), 40); // 原 flush：等条件成立

  // 让 confirm 返回 false（用户点了取消）
  sandbox.__wisp.confirm = async () => false;

  byId.get('ed-delete').dispatchEvent({ type: 'click' });
  // ⚠️ 负向断言：必须等满观察窗口再断言「未调用」（早返 = 假绿）。
  await flush(80); // 观察窗口（负向：确认取消后不得 markDeleting）

  assert.strictEqual(
    calls.markDeleting.length,
    0,
    '用户取消时不得调用 markDeleting（归档也必须先确认）',
  );
});

await check('渲染层：删除确认后调用 entity.mark-deleting，且文案不得谎称不可逆', async () => {
  const { byId, calls, sandbox } = await bootRenderer({ entityStatus: 'active' });
  await until(detailSettled(byId), 40); // 原 flush：等条件成立

  let confirmed = 0;
  sandbox.__wisp.confirm = async (opts) => {
    confirmed += 1;
    const body = String(opts.body || '');
    // 这条路径现在是**可逆**的（已归档中能恢复）。继续写「删除不可逆」
    // 就是在骗用户 —— 文案必须与产品行为一致。
    assert.ok(
      /已归档/.test(body) && /恢复/.test(body),
      `归档文案应说明可恢复，实际 ${body}`,
    );
    // 这条路径**可逆**（已归档里能恢复），所以它不该自称不可逆。
    //
    // 这里有两道判据，**主次不同，改动时别搞反**：
    //   ① 基线那两条固定短语（`删除不可逆`）—— 当前文案不含该词，
    //      它们**不触发**，且已被 ② 完全覆盖；保留只为记录曾发生的原句。
    //      删掉不损失当前守护力。
    //   ② 下面这条反向限定 —— **真正生效的那道**：含不可逆 / 无法恢复
    //      一类表述的句子必须同时含「彻底清除 / 彻底删除」，否则违规。
    //
    // 已知边界（刻意不修）：豁免以**整句**为单位，所以把归档声明与彻底清除
    // 并进同一句（「彻底清除不可逆，归档后不可恢复」）会整句放过。补它就
    // 必然回到「小句切分 + 主语判定 + 并列拦截」的语义引擎 —— 早先试过，
    // 48 行、五个正则，每轮复审都能找出新边界。那超出本条测试的职责：
    // 它只需要守住「归档别自称不可逆」，不做自然语言理解。
    //
    // 所以下面词表**只覆盖已知回归面**，不声称完备：并列句、近义改写、
    // 跨句表达都可能漏。真需要更强守护时，应该做的是把文案本身钉死
    // （断言精确串），而不是继续堆语义规则。
    assert.ok(
      !/^删除不可逆/.test(body) && !/删除不可逆。/.test(body),
      `归档文案不该自称不可逆，实际 ${body}`,
    );
    const denialWithoutPurge = body
      .split(/[。！？；\n]/)
      .filter((sentence) => /不可逆|无法再恢复|无法恢复|不可恢复|不能恢复|不可撤销|永久删除/.test(sentence))
      .filter((sentence) => !/彻底清除|彻底删除/.test(sentence));
    assert.deepStrictEqual(
      denialWithoutPurge,
      [],
      `不可逆 / 无法恢复一类表述必须与「彻底清除」同句出现，实际 ${JSON.stringify(denialWithoutPurge)}`,
    );
    // 纯文本渲染：不得漏出未渲染的 Markdown 星号
    assert.ok(!body.includes('**'), `确认文案不得含 Markdown 星号，实际 ${body}`);
    return true;
  };

  byId.get('ed-delete').dispatchEvent({ type: 'click' });
  await until(() => calls.markDeleting.length === 1, 80); // 原 flush：等条件成立

  assert.strictEqual(confirmed, 1, '应弹出一次确认');
  assert.strictEqual(calls.markDeleting.length, 1, '确认后应调用 markDeleting');
  assert.deepStrictEqual(calls.markDeleting[0], { entityId: 'entity-a' });
});

await check('渲染层：归档后该伙伴从列表/选择器移出并进入已归档计数', async () => {
  const { byId, calls, sandbox } = await bootRenderer({ entityStatus: 'active' });
  await until(detailSettled(byId), 40); // 原 flush：等条件成立
  sandbox.__wisp.confirm = async () => true;

  assert.strictEqual(
    (byId.get('entity-list')?.children ?? []).filter(
      (n) => !String(n.className || '').includes('is-empty'),
    ).length,
    1,
    '归档之前正常列表里应有 1 个伙伴',
  );

  byId.get('ed-delete').dispatchEvent({ type: 'click' });
  await until(() => calls.markDeleting.length === 1, 80); // 原 flush：等条件成立
  // 等列表按新状态重绘：该伙伴离开正常列表、已归档计数变 1
  await until(
    () => Number(byId.get('entity-trash-count').textContent) === 1,
    150,
  );

  const rows = (byId.get('entity-list')?.children ?? []).filter(
    (n) => !String(n.className || '').includes('is-empty'),
  );
  assert.strictEqual(rows.length, 0, `归档后正常列表应为空，实际 ${rows.length} 行`);
  assert.strictEqual(
    byId.get('entity-trash-count').textContent,
    '1',
    '已归档计数徽章应为 1',
  );
  assert.strictEqual(
    byId.get('entity-trash-count').classList.contains('is-hidden'),
    false,
    '有内容时计数徽章不得隐藏',
  );
  // 隐藏选择器与世界视图下拉都必须不再包含该伙伴
  const pickerValues = (byId.get('chat-entity')?.children ?? []).map((c) => c.value);
  assert.ok(
    !pickerValues.includes('entity-a'),
    `已归档伙伴不得出现在 #chat-entity 里，实际 ${JSON.stringify(pickerValues)}`,
  );
  assert.ok(
    !(byId.get('play-entity')?.children ?? []).some((c) => c.value === 'entity-a'),
    '已归档伙伴不得出现在 #play-entity 里',
  );
});

await check('渲染层：已归档弹窗逐条列出伙伴，可恢复回正常列表', async () => {
  const { byId, calls, sandbox } = await bootRenderer({ entityStatus: 'deleting' });
  await until(companionsRendered(byId), 60); // 原 flush：等条件成立

  // 有 1 条时计数徽章必须可见（空态隐藏由下面恢复后的断言覆盖）
  assert.strictEqual(
    byId.get('entity-trash-count').classList.contains('is-hidden'),
    false,
    '有 1 条时计数徽章应可见',
  );

  // 入口文案是本轮唯一交付物：只断言 id 存在等于没验，文案回退时依然绿。
  //
  // 这里必须查 `htmlSrc` 而不是假 DOM 的 `textContent` —— 假 DOM 只从 HTML 里
  // 抽 `id="..."` 建空节点，从不解析文本（见 `makeFakeDom` 的种子逻辑），
  // 对它断言文案只会得到空串。真实文本由 E2E（真窗）覆盖。
  //
  // 匹配范围必须**限定在入口 button 内部**：无上限的 `[\s\S]*?` 会一路吃到
  // 文件尾部，日后别处再出现一个 `<span>已归档</span>` 就会让本条假绿。
  const entryBtn = /id="entity-trash-open"[^>]*>[\s\S]{0,400}?<\/button>/.exec(htmlSrc);
  assert.ok(entryBtn !== null, 'index.html 应能找到 #entity-trash-open 的 button 块');
  assert.ok(
    entryBtn[0].includes('<span>已归档</span>'),
    `左栏入口文案应为「已归档」，实际 ${entryBtn[0]}`,
  );
  assert.ok(
    !entryBtn[0].includes('回收站'),
    `左栏入口不得残留「回收站」，实际 ${entryBtn[0]}`,
  );

  // 同型假绿：档案区 CTA 与弹窗标题也改了文案，只守入口等于只守了三分之一。
  assert.ok(
    /id="ed-delete"[^>]*>归档伙伴<\/button>/.test(htmlSrc),
    'index.html 的档案区按钮文案应为「归档伙伴」',
  );
  assert.ok(
    /id="entity-trash-modal"[\s\S]{0,400}?<h3 class="modal-title">已归档<\/h3>/.test(htmlSrc),
    'index.html 的已归档弹窗标题应为「已归档」',
  );
  // 弹窗说明是本轮唯一承载「归档保留数据」这句产品承诺的文案，
  // 也是全篇最容易被写成谎话的复合句（同时讲可恢复与不可逆动作），
  // 只守入口 / CTA / 标题而漏掉它等于漏掉了核心承诺。
  const trashHint = /<p class="hint trash-hint">([\s\S]*?)<\/p>/.exec(htmlSrc);
  assert.ok(trashHint !== null, 'index.html 应有 .trash-hint 说明段');
  const hintText = trashHint[1].trim();
  assert.ok(
    hintText.includes('记忆与资料将完整保留'),
    `弹窗说明应写明归档保留数据，实际 ${hintText}`,
  );
  assert.ok(
    hintText.includes('彻底清除') && hintText.includes('恢复'),
    `弹窗说明应同时提到「恢复」与「彻底清除」，实际 ${hintText}`,
  );
  assert.ok(
    !hintText.includes('回收站'),
    `弹窗说明不得残留「回收站」，实际 ${hintText}`,
  );

  byId.get('entity-trash-open').dispatchEvent({ type: 'click' });
  await until(
    () => byId.get('entity-trash-modal')?.classList.contains('is-in') === true,
    150,
    () =>
      `modal=${String(byId.get('entity-trash-modal')?.className ?? 'n/a')} ` +
      `open-listeners=${byId.get('entity-trash-open')?.listenerCount?.('click') ?? 'n/a'} ` +
      `status=${JSON.stringify(byId.get('entity-trash-status')?.textContent ?? '')}`,
  );

  assert.ok(
    byId.get('entity-trash-mask').classList.contains('is-in'),
    '遮罩应挂 is-in（只挂主体会让点击穿透到页面背后）',
  );
  assert.strictEqual(
    byId.get('entity-trash-modal').getAttribute('aria-hidden'),
    'false',
    '打开后 aria-hidden 应为 false',
  );

  const listRows = byId.get('entity-trash-list').children;
  assert.strictEqual(listRows.length, 1, `已归档应列出 1 条，实际 ${listRows.length}`);
  const rowText = String(listRows[0].textContent || '');
  assert.ok(rowText.includes('阿罗娜'), `已归档条目应显示名称，实际 ${rowText}`);
  // 已归档中不得出现 40+ 连续串（U1 红线）：指纹必须折叠
  const hits = rowText.match(/[A-Za-z0-9_-]{40,}/g) || [];
  assert.deepStrictEqual(hits, [], `已归档条目不得出现 40+ 连续串：${JSON.stringify(hits)}`);

  assert.strictEqual(calls.restore.length, 0, '恢复前不应有 restore 调用');
  const restoreBtn = listRows[0].children
    .flatMap((n) => n.children ?? [])
    .find((n) => String(n.getAttribute?.('data-trash-action') || '') === 'restore');
  assert.ok(restoreBtn, '每条已归档项目应有恢复按钮');
  restoreBtn.dispatchEvent({ type: 'click' });
  await until(() => calls.restore.length === 1, 120);
  assert.deepStrictEqual(calls.restore[0], { entityId: 'entity-a' });
  // 恢复后计数归零、徽章重新隐藏
  await until(() => byId.get('entity-trash-count').textContent === '0', 150);
  assert.strictEqual(
    byId.get('entity-trash-count').classList.contains('is-hidden'),
    true,
    '已归档清空后计数徽章应重新隐藏',
  );
});

await check('渲染层：彻底清除必须二次确认且写明不可逆，取消则留在已归档', async () => {
  const { byId, calls, sandbox } = await bootRenderer({ entityStatus: 'deleting' });
  await until(companionsRendered(byId), 60); // 原 flush：等条件成立
  byId.get('entity-trash-open').dispatchEvent({ type: 'click' });
  await until(
    () => byId.get('entity-trash-modal')?.classList.contains('is-in') === true,
    150,
  );

  let confirmed = 0;
  sandbox.__wisp.confirm = async (opts) => {
    confirmed += 1;
    const body = String(opts.body || '');
    // 彻底清除才是真正的不可逆动作，必须写明
    assert.ok(/不可逆/.test(body), `彻底清除确认文案应写明不可逆，实际 ${body}`);
    assert.ok(!body.includes('**'), `确认文案不得含 Markdown 星号，实际 ${body}`);
    return false; // 用户取消
  };

  const row = byId.get('entity-trash-list').children[0];
  const purgeBtn = row.children
    .flatMap((n) => n.children ?? [])
    .find((n) => String(n.getAttribute?.('data-trash-action') || '') === 'purge');
  assert.ok(purgeBtn, '每条已归档项目应有彻底清除按钮');
  purgeBtn.dispatchEvent({ type: 'click' });

  await until(() => confirmed === 1, 120);
  // 负向断言：等满观察窗口确认取消确实没有下发 purge
  await flush(120);
  assert.strictEqual(calls.purge.length, 0, '取消时不得调用 purge');
  // 取消后弹窗仍在、条目仍在
  assert.ok(
    byId.get('entity-trash-modal').classList.contains('is-in'),
    '取消彻底清除后已归档弹窗应保持打开',
  );
  assert.strictEqual(
    byId.get('entity-trash-list').children.length,
    1,
    '取消后条目应仍在已归档中',
  );
});

await check('渲染层：确认彻底清除后调用 purge，条目与计数一并消失', async () => {
  const { byId, calls, sandbox } = await bootRenderer({ entityStatus: 'deleting' });
  await until(companionsRendered(byId), 60); // 原 flush：等条件成立
  byId.get('entity-trash-open').dispatchEvent({ type: 'click' });
  await until(
    () => byId.get('entity-trash-modal')?.classList.contains('is-in') === true,
    150,
  );

  sandbox.__wisp.confirm = async () => true;

  const row = byId.get('entity-trash-list').children[0];
  const purgeBtn = row.children
    .flatMap((n) => n.children ?? [])
    .find((n) => String(n.getAttribute?.('data-trash-action') || '') === 'purge');
  purgeBtn.dispatchEvent({ type: 'click' });

  await until(() => calls.purge.length === 1, 150);
  assert.deepStrictEqual(calls.purge[0], { entityId: 'entity-a' });
  await until(
    () => String(byId.get('entity-trash-list').textContent || '').includes('暂无已归档伙伴'),
    200,
  );
  assert.strictEqual(
    byId.get('entity-trash-count').textContent,
    '0',
    '彻底清除后计数应归零',
  );
});

await check('渲染层：嵌套 confirm 里按 Escape 不得连底层已归档弹窗一起关掉', async () => {
  // `ui-core.js` 的 `wisp.confirm()` 在 document **捕获**阶段拦 Escape 并
  // `preventDefault()`（但不 stopPropagation）。所以事件仍会冒泡到
  // 已归档弹窗的监听器上 —— 那边必须看 `defaultPrevented`，否则用户按一次
  // Esc 取消「彻底清除」，却把整个已归档也关了。
  const { byId, sandbox } = await bootRenderer({ entityStatus: 'deleting' });
  await until(companionsRendered(byId), 60); // 原 flush：等条件成立
  byId.get('entity-trash-open').dispatchEvent({ type: 'click' });
  await until(
    () => byId.get('entity-trash-modal')?.classList.contains('is-in') === true,
    150,
  );

  // 用一个「已 preventDefault」的事件模拟确认框已经处理过这次 Esc
  const evt = sandbox.document.__makePreventedKeyEvent('Escape');
  sandbox.document.dispatchEvent(evt);
  await flush(40);

  assert.ok(
    byId.get('entity-trash-modal').classList.contains('is-in'),
    '确认框处理过的 Escape 不得关掉底层已归档弹窗',
  );

  // 对照组：未被 preventDefault 的 Escape 应当正常关闭
  const evt2 = new sandbox.Event('keydown', { cancelable: true });
  Object.defineProperty(evt2, 'key', { value: 'Escape' });
  sandbox.document.dispatchEvent(evt2);
  await until(
    () => byId.get('entity-trash-modal')?.classList.contains('is-in') === false,
    120,
  );
  assert.strictEqual(
    byId.get('entity-trash-modal').classList.contains('is-in'),
    false,
    '未被拦截的 Escape 应关闭已归档弹窗',
  );
});

await check('渲染层：已归档中的伙伴不出现在正常列表，且没有对话/编辑入口', async () => {
  // 这是列表分离的核心：`deleting` 的伙伴**只**存在于已归档。
  // `inspect` 对它必失败（内核实况），所以生命周期区必须从列表摘要渲染。
  const { byId } = await bootRenderer({ entityStatus: 'deleting' });
  await until(companionsRendered(byId), 60); // 原 flush：等条件成立

  const rows = (byId.get('entity-list')?.children ?? []).filter(
    (n) => !String(n.className || '').includes('is-empty'),
  );
  assert.strictEqual(rows.length, 0, `已归档伙伴不得出现在正常列表，实际 ${rows.length} 行`);

  // 隐藏选择器里同样不得出现：V8c 那条「选回 deleting 实体」的旧探针已不再成立，
  // 若这里还能选到，说明拆分漏了下游。
  const pickerValues = (byId.get('chat-entity')?.children ?? []).map((c) => c.value);
  assert.ok(
    !pickerValues.includes('entity-a'),
    `已归档伙伴不得出现在 #chat-entity 里，实际 ${JSON.stringify(pickerValues)}`,
  );

  // 打开已归档后确认它确实在那里
  byId.get('entity-trash-open').dispatchEvent({ type: 'click' });
  await until(
    () => byId.get('entity-trash-modal')?.classList.contains('is-in') === true,
    150,
  );
  assert.strictEqual(
    byId.get('entity-trash-list').children.length,
    1,
    '已归档中应有该伙伴',
  );

  // 已归档中**不开放**对话与档案编辑：要查看或继续使用必须先恢复。
  // 判据取「已归档弹窗内没有 chat / 编辑入口」，而不是主界面输入框的禁用态 ——
  // 后者在「没有选中任何正常伙伴」时本来就是禁用的，用它断言等于什么都没验。
  const trashModal = byId.get('entity-trash-modal');
  const controls = trashModal.querySelectorAll?.('textarea, input') ?? [];
  assert.deepStrictEqual(
    controls,
    [],
    '已归档弹窗内不得出现对话/编辑输入控件（要继续使用请先恢复）',
  );
});

// ---------------------------------------------------------------------------
// C2. 档案热编辑：渲染层入口可用性与弹窗往返
// ---------------------------------------------------------------------------

await check('渲染层：#ed-edit 存在于真实 index.html，active 时可点', async () => {
  // 从**真实 HTML** 抽 id（假 DOM 的节点清单就来自 htmlSrc），
  // HTML 漏了按钮这条会直接红。
  assert.ok(htmlSrc.includes('id="ed-edit"'), 'index.html 应有 #ed-edit');
  const { byId } = await bootRenderer({ entityStatus: 'active' });
  await until(detailSettled(byId), 60); // 原 flush：等条件成立
  assert.ok(byId.get('ed-edit'), '假 DOM 应建出 #ed-edit');
  assert.strictEqual(byId.get('ed-edit').disabled, false, 'active 时编辑档案应可点');
});

await check('渲染层：paused 时编辑入口同样可用（改档案不影响生命周期状态）', async () => {
  const { byId } = await bootRenderer({ entityStatus: 'paused' });
  await until(detailSettled(byId), 60); // 原 flush：等条件成立
  assert.strictEqual(
    byId.get('ed-edit').disabled,
    false,
    'paused 只是不接受对话，不阻止改档案',
  );
});

await check('渲染层：编辑弹窗打开 → 回填 → 取消，全程不误发 update', async () => {
  const { byId, calls } = await bootRenderer({ entityStatus: 'active' });
  await until(detailSettled(byId), 60); // 原 flush：等条件成立

  byId.get('ed-edit').dispatchEvent({ type: 'click' });
  await until(editorOpen(byId), 80); // 原 flush：等条件成立

  // 打开态：遮罩与弹窗本体**同时**挂 is-in，且 aria-hidden 翻成 false。
  // 只挂一边是这类弹窗最典型的「点了没反应」缺陷。
  assert.ok(
    byId.get('entity-edit-modal').classList.contains('is-in'),
    '弹窗本应挂 is-in',
  );
  assert.ok(byId.get('entity-edit-mask').classList.contains('is-in'), '遮罩应挂 is-in');
  assert.strictEqual(
    byId.get('entity-edit-modal').getAttribute('aria-hidden'),
    'false',
    '打开后 aria-hidden 应为 false',
  );

  // 回填：值来自 detail，不是空表单
  assert.strictEqual(byId.get('ee-name').value, '阿罗娜', '应回填当前名称');
  assert.strictEqual(byId.get('ee-model').value, 'deepseek-flash', '应回填当前模型');

  // 取消：关闭且不发请求
  assert.strictEqual(calls.update.length, 0, '仅打开/取消不应下发 update');
  byId.get('ee-cancel').dispatchEvent({ type: 'click' });
  await until(() => byId.get('entity-edit-modal').classList.contains('is-in') === false, 60); // 原 flush：等条件成立
  assert.ok(
    !byId.get('entity-edit-modal').classList.contains('is-in'),
    '取消后应去掉 is-in',
  );
  assert.strictEqual(
    byId.get('entity-edit-modal').getAttribute('aria-hidden'),
    'true',
    '关闭后 aria-hidden 应为 true',
  );
  assert.strictEqual(calls.update.length, 0, '取消后仍不应下发 update');
});

await check('渲染层：保存把表单内容整体提交，且成功后刷新详情与列表', async () => {
  const { byId, calls } = await bootRenderer({ entityStatus: 'active' });
  await until(detailSettled(byId), 60); // 原 flush：等条件成立

  byId.get('ed-edit').dispatchEvent({ type: 'click' });
  await until(editorOpen(byId), 80); // 原 flush：等条件成立
  byId.get('ee-name').value = '新名字';
  byId.get('ee-name').dispatchEvent({ type: 'input' });
  byId.get('ee-identity').value = '改过的人格';
  byId.get('ee-identity').dispatchEvent({ type: 'input' });
  // 显式清空「最大输出 token」：详情里回填的是 2048，
  // 清空后提交必须是 null（= 不限），而不是「省略该键」或字符串 ''。
  byId.get('ee-max-out').value = '';
  byId.get('ee-save').dispatchEvent({ type: 'click' });
  await until(
    () => calls.update.length === 1 && byId.get('entity-edit-modal').classList.contains('is-in') === false,
    120,
  ); // 原 flush：等条件成立

  assert.strictEqual(calls.update.length, 1, `应下发一次 update，实际 ${calls.update.length}`);
  const sent = calls.update[0];
  assert.strictEqual(sent.entityId, 'entity-a', '提交的应是当前实体');
  assert.strictEqual(sent.displayName, '新名字');
  assert.strictEqual(sent.persona.identity, '改过的人格');
  // maxOutputTokens 清空后必须提交 null（显式清回不限），不能省略或传字符串
  assert.strictEqual(
    sent.model.params.maxOutputTokens,
    null,
    '留空应提交 null 表示不限',
  );
  assert.strictEqual(
    byId.get('entity-edit-modal').classList.contains('is-in'),
    false,
    '保存成功后应自动关闭',
  );
});

await check('渲染层：保存失败时弹窗保持打开且保留用户输入', async () => {
  const { byId, calls } = await bootRenderer({
    entityStatus: 'active',
    updateError: new Error('CONTEXT_BUDGET_FAILURE: 受保护输入超出预算'),
  });
  await until(detailSettled(byId), 60); // 原 flush：等条件成立

  byId.get('ed-edit').dispatchEvent({ type: 'click' });
  await until(editorOpen(byId), 80); // 原 flush：等条件成立
  byId.get('ee-name').value = '不该丢的名字';
  byId.get('ee-name').dispatchEvent({ type: 'input' });
  byId.get('ee-save').dispatchEvent({ type: 'click' });
  await until(
    () => calls.update.length === 1 && String(byId.get('ee-status').textContent || '').includes('CONTEXT_BUDGET_FAILURE'),
    120,
  ); // 原 flush：等条件成立

  assert.strictEqual(calls.update.length, 1, '应尝试过一次');
  assert.ok(
    byId.get('entity-edit-modal').classList.contains('is-in'),
    '失败时弹窗必须保持打开',
  );
  assert.strictEqual(byId.get('ee-name').value, '不该丢的名字', '失败不得清空用户输入');
  assert.ok(
    String(byId.get('ee-status').textContent || '').length > 0,
    `应显示具体失败原因，实际 ${JSON.stringify(byId.get('ee-status').textContent)}`,
  );
});

// ---------------------------------------------------------------------------
// C2b. 编辑弹窗里的 API 换绑交互（#ee-provider 切换 + 迟到响应竞态）
// ---------------------------------------------------------------------------

/** 打开编辑弹窗并把候选框填成非空、包裹层显出来，作为「切换前」的前置状态。 */
function seedEditorModels(byId) {
  const pick = byId.get('ee-model-pick');
  const wrap = byId.get('ee-models-wrap');
  const opt = new (Object.getPrototypeOf(pick).constructor)('option');
  opt.setAttribute('value', 'stale-model');
  pick.appendChild(opt);
  wrap.classList.remove('is-hidden');
  return { pick, wrap };
}

await check('渲染层：#ee-provider 切换后清空旧模型候选、隐藏包裹层并给文案', async () => {
  const { byId } = await bootRenderer({
    entityStatus: 'active',
    providers: [
      { id: 'prov-1', displayName: '提供商一' },
      { id: 'prov-2', displayName: '提供商二' },
    ],
  });
  await until(detailSettled(byId), 60); // 原 flush：等条件成立

  byId.get('ed-edit').dispatchEvent({ type: 'click' });
  await until(() => byId.get('ee-provider').options.length === 2, 100); // 原 flush：等条件成立

  const select = byId.get('ee-provider');
  assert.strictEqual(select.options.length, 2, `下拉应含两个服务商，实际 ${select.options.length}`);

  const { pick, wrap } = seedEditorModels(byId);
  assert.strictEqual(pick.children.length, 1, '前置：候选框应已有旧候选');

  // 前置：模型名输入框里有旧服务商的模型名（真实场景就是打开时回填的值）
  byId.get('ee-model').value = 'model-from-provider-1';
  assert.strictEqual(byId.get('ee-model').value, 'model-from-provider-1', '前置：模型名应有值');

  // 切到第二个服务商
  select.value = 'prov-2';
  select.dispatchEvent({ type: 'change' });
  await until(() => String(byId.get('ee-models-status').textContent || '').includes('已切换服务商'), 40); // 原 flush：等条件成立

  assert.strictEqual(pick.children.length, 0, '切换服务商后旧模型候选必须清空');
  assert.ok(wrap.classList.contains('is-hidden'), '切换服务商后候选包裹层必须隐藏');
  // 关键：`#ee-model` 才是 readEditorForm 真正提交的字段。只清候选列表的话，
  // 用户切到 B 后点保存，写进档案的仍是「B 的 providerId + A 的 modelId」。
  assert.strictEqual(
    byId.get('ee-model').value,
    '',
    '切换服务商后模型名输入框必须清空（否则会写出「新服务商 + 旧模型名」）',
  );
  assert.ok(
    String(byId.get('ee-models-status').textContent || '').includes('已切换服务商'),
    `应给出可读提示，实际 ${JSON.stringify(byId.get('ee-models-status').textContent)}`,
  );
});

await check('渲染层：切换服务商后迟到的模型响应不得覆盖新候选（单调序号）', async () => {
  // prov-1 的响应刻意比 prov-2 慢：先发 prov-1、再切到 prov-2 并拉一次，
  // prov-2 先回，prov-1 迟到。若没有序号防护，迟到的 prov-1 会覆盖成
  // 「当前选的是 prov-2、候选却是 prov-1 的模型」—— 用户点一下就写到错的
  // 服务商上。
  const order = [];
  const { byId } = await bootRenderer({
    entityStatus: 'active',
    providers: [
      { id: 'prov-1', displayName: '提供商一' },
      { id: 'prov-2', displayName: '提供商二' },
    ],
    fetchModels: async (providerId) => {
      order.push('req:' + providerId);
      if (providerId === 'prov-1') {
        await flush(120); // 桩内刻意制造的「慢响应」（被测对象是迟到竞态，不是等待）
        order.push('res:prov-1');
        return ok({ models: ['slow-model-from-prov-1'] });
      }
      await flush(10); // 桩内刻意制造的「快响应」
      order.push('res:' + providerId);
      return ok({ models: ['fast-model-from-prov-2'] });
    },
  });
  await until(detailSettled(byId), 60); // 原 flush：等条件成立

  byId.get('ed-edit').dispatchEvent({ type: 'click' });
  await until(editorOpen(byId), 100); // 原 flush：等条件成立

  const select = byId.get('ee-provider');
  const pick = byId.get('ee-model-pick');

  // ① 对 prov-1 发一次拉取（响应慢）
  byId.get('ee-fetch-models').dispatchEvent({ type: 'click' });
  // ② 立刻切到 prov-2 并再拉一次（响应快）
  select.value = 'prov-2';
  select.dispatchEvent({ type: 'change' });
  byId.get('ee-fetch-models').dispatchEvent({ type: 'click' });

  // 等两条响应都回来
  await until(() => order.includes('res:prov-1') && order.includes('res:prov-2'), 200); // 原 flush：等条件成立

  const values = pick.children.map((c) => c.getAttribute('value'));
  assert.deepStrictEqual(
    values,
    ['fast-model-from-prov-2'],
    `迟到的 prov-1 响应不得覆盖 prov-2 的候选，实际 ${JSON.stringify(values)}（顺序 ${JSON.stringify(order)}）`,
  );
  assert.ok(
    !String(byId.get('ee-models-status').textContent || '').includes('prov-1'),
    '状态文案也不该被迟到响应改写',
  );
});

// ---------------------------------------------------------------------------
// C2c. 提交在途时的输入锁定（防止「已保存」与实际绑定不一致）
//
// `submitEditor()` 里 `input` 是提交瞬间的快照。若此刻用户还能改 `#ee-provider`，
// 下拉变了但请求已经带着旧 providerId 发出去了；保存成功后弹窗被强制关闭并提示
// 「已保存档案」—— 用户以为换绑生效，下次打开却还是旧服务商。
// ---------------------------------------------------------------------------

await check('渲染层：提交在途时锁住服务商与模型输入，结束后解锁', async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const { sandbox, byId } = await bootRenderer({ entityStatus: 'active' });
  await until(detailSettled(byId), 60); // 原 flush：等条件成立
  // 让 update 卡住，制造一个可观察的「在途」窗口
  sandbox.wisp.entities.update = async (input) => {
    await gate;
    return ok({
      entityId: input.entityId,
      status: 'active',
      changed: true,
      configVersion: 2,
      fingerprint: 'sha256:abcdef0123456789',
      warnings: [],
    });
  };

  byId.get('ed-edit').dispatchEvent({ type: 'click' });
  await until(editorOpen(byId), 100); // 原 flush：等条件成立
  assert.strictEqual(byId.get('ee-provider').disabled, false, '打开时应可用');

  byId.get('ee-save').dispatchEvent({ type: 'click' });
  await until(() => byId.get('ee-provider').disabled === true, 40); // 原 flush：等条件成立

  assert.strictEqual(byId.get('ee-provider').disabled, true, '提交在途时必须锁住服务商下拉');
  assert.strictEqual(byId.get('ee-model').disabled, true, '提交在途时必须锁住模型输入');
  assert.strictEqual(
    byId.get('ee-fetch-models').disabled,
    true,
    '提交在途时必须禁止再拉模型（候选列表会与新绑定不一致）',
  );

  release();
  await until(() => byId.get('entity-edit-modal').classList.contains('is-in') === false, 150); // 原 flush：等条件成立
  // 保存成功会关闭弹窗；重新打开必须复位，不能残留 disabled
  byId.get('ed-edit').dispatchEvent({ type: 'click' });
  await until(
    () => editorOpen(byId)() && byId.get('ee-provider').disabled === false,
    120,
  ); // 原 flush：等条件成立
  assert.strictEqual(
    byId.get('ee-provider').disabled,
    false,
    '重新打开后服务商下拉必须恢复可用（否则下一次编辑永远改不了绑定）',
  );
  assert.strictEqual(byId.get('ee-model').disabled, false, '重新打开后模型输入必须恢复可用');
});

await check('渲染层：保存失败后服务商与模型输入必须解锁（否则再也改不了绑定）', async () => {
  const { byId } = await bootRenderer({
    entityStatus: 'active',
    updateError: new Error('PROVIDER_NOT_FOUND: 服务商不存在'),
  });
  await until(detailSettled(byId), 60); // 原 flush：等条件成立

  byId.get('ed-edit').dispatchEvent({ type: 'click' });
  await until(editorOpen(byId), 100); // 原 flush：等条件成立
  byId.get('ee-save').dispatchEvent({ type: 'click' });
  await until(
    () => String(byId.get('ee-status').textContent || '').includes('PROVIDER_NOT_FOUND'),
    150,
  ); // 原 flush：等条件成立

  // 失败时弹窗保持打开，控件必须回到可用态 —— 否则用户被卡在一个
  // 既关不掉（能关）也改不了的弹窗里，只能重新打开
  assert.ok(
    byId.get('entity-edit-modal').classList.contains('is-in'),
    '保存失败时弹窗应保持打开',
  );
  assert.strictEqual(
    byId.get('ee-provider').disabled,
    false,
    '保存失败后服务商下拉必须解锁',
  );
  assert.strictEqual(byId.get('ee-model').disabled, false, '保存失败后模型输入必须解锁');
  assert.strictEqual(
    byId.get('ee-fetch-models').disabled,
    false,
    '保存失败后应允许重新拉模型',
  );
});

await check('渲染层：向导侧切换服务商同样清空候选与模型名，且丢弃迟到响应', async () => {
  // 向导是创建入口：写错会直接落成一条错误档案，所以与编辑弹窗同等的防护
  // 必须存在（早先只修了编辑弹窗，向导这条路径完全没防护）。
  const order = [];
  const { byId } = await bootRenderer({
    entityStatus: 'active',
    providers: [
      { id: 'prov-1', displayName: '提供商一' },
      { id: 'prov-2', displayName: '提供商二' },
    ],
    fetchModels: async (providerId) => {
      order.push('req:' + providerId);
      if (providerId === 'prov-1') {
        await flush(120); // 桩内刻意制造的「慢响应」（被测对象是迟到竞态，不是等待）
        order.push('res:prov-1');
        return ok({ models: ['wizard-slow-from-prov-1'] });
      }
      await flush(10); // 桩内刻意制造的「快响应」
      order.push('res:' + providerId);
      return ok({ models: ['wizard-fast-from-prov-2'] });
    },
  });
  await until(detailSettled(byId), 60); // 原 flush：等条件成立
  const wizardProvider = byId.get('ef-provider');
  const wizardPick = byId.get('ef-model-pick');
  const wizardWrap = byId.get('ef-models-wrap');
  assert.ok(wizardProvider, 'index.html 应有 #ef-provider');

  // 前置：候选框与模型名里都留着上一家的值
  const stale = new (Object.getPrototypeOf(wizardPick).constructor)('option');
  stale.setAttribute('value', 'stale-wizard-model');
  wizardPick.appendChild(stale);
  wizardWrap.classList.remove('is-hidden');
  byId.get('ef-model').value = 'stale-wizard-model';

  // ① 对 prov-1 发一次拉取（响应慢）
  byId.get('ef-fetch-models').dispatchEvent({ type: 'click' });
  // ② 切到 prov-2（应立刻清空）
  wizardProvider.value = 'prov-2';
  wizardProvider.dispatchEvent({ type: 'change' });
  assert.strictEqual(wizardPick.children.length, 0, '向导切服务商后旧候选必须清空');
  assert.ok(wizardWrap.classList.contains('is-hidden'), '向导切服务商后候选包裹层必须隐藏');
  assert.strictEqual(
    byId.get('ef-model').value,
    '',
    '向导切服务商后模型名输入框必须清空',
  );

  // ③ 再对 prov-2 拉一次，等响应落地
  byId.get('ef-fetch-models').dispatchEvent({ type: 'click' });
  // 注意：`#ef-provider` 只有开向导时才会被填充，本用例没开向导，所以
  // ① 那次拉取其实因 providerId 为空而提前返回，只有 prov-2 这条会落地。
  // 这里等「候选已写入」，上限沿用原来的 220ms。
  await until(() => wizardPick.children.length === 1, 220);

  const values = wizardPick.children.map((c) => c.getAttribute('value'));
  assert.deepStrictEqual(
    values,
    ['wizard-fast-from-prov-2'],
    `迟到的 prov-1 响应不得覆盖向导的新候选，实际 ${JSON.stringify(values)}（顺序 ${JSON.stringify(order)}）`,
  );
});

await check('渲染层：重新打开编辑弹窗会丢弃上一轮在途的模型响应', async () => {
  const { byId } = await bootRenderer({
    entityStatus: 'active',
    providers: [{ id: 'prov-1', displayName: '提供商一' }],
    fetchModels: async () => {
      await flush(120); // 桩内刻意制造的「慢响应」
      return ok({ models: ['late-model'] });
    },
  });
  await until(detailSettled(byId), 60); // 原 flush：等条件成立

  byId.get('ed-edit').dispatchEvent({ type: 'click' });
  await until(editorOpen(byId), 100); // 原 flush：等条件成立
  byId.get('ee-fetch-models').dispatchEvent({ type: 'click' });

  // 响应还在路上就关掉再重开
  byId.get('ee-cancel').dispatchEvent({ type: 'click' });
  // 这三处是**铺陈时序**（关掉→重开→等迟到响应回来），不是等某个可观测状态：#ee-model-pick 在重开前后都可能是空的，用条件早返会让迟到响应还没落地就断言。保留精确等待。
  await flush(30); // 关闭后到重开之间的间隔
  byId.get('ed-edit').dispatchEvent({ type: 'click' });
  await flush(30); // 重开后再给迟到响应一点时间
  await flush(200); // 越过 fetchModels 桩的 120ms，让迟到响应真正写回

  const pick = byId.get('ee-model-pick');
  assert.strictEqual(
    pick.children.length,
    0,
    `上一轮的迟到响应不得写进新打开的表单，实际 ${JSON.stringify(pick.children.map((c) => c.getAttribute('value')))}`,
  );
});

// ---------------------------------------------------------------------------
// C2c. 向导与编辑弹窗的 DOM 嵌套约束（根因防回归）
//
// 「闪 0.18 秒后消失」的根因就是主体与遮罩在 DOM 里平级：`.modal` 自身没有
// position / z-index，只靠 modal-pop 动画期间的 transform 临时拿到层叠上下文。
// 这类缺陷在任何只查类名/display 的断言下都是绿的，所以这里直接钉死结构。
// ---------------------------------------------------------------------------

await check('结构：#entity-edit-modal 与 #wizard 必须是各自 .modal-mask 的子节点', async () => {
  const html = htmlSrc;
  // 用真实的包含关系断言，不靠「文件里出现过某段字符串」——
  // 那种写法在把主体挪出遮罩后依然成立。
  const maskOpen = /<div[^>]*id="entity-edit-mask"[^>]*>/g;
  assert.ok(maskOpen.test(html), 'index.html 应存在 #entity-edit-mask');
  const editMaskIdx = html.indexOf('id="entity-edit-mask"');
  const editModalIdx = html.indexOf('id="entity-edit-modal"');
  assert.ok(editMaskIdx >= 0 && editModalIdx > editMaskIdx, '#entity-edit-modal 应出现在遮罩之后');
  // 遮罩的起始标签在主体之前，且两者之间没有闭合掉遮罩
  const between = html.slice(editMaskIdx, editModalIdx);
  assert.ok(
    (between.match(/<\/div>/g) || []).length === 0,
    `遮罩与主体之间不得出现闭合标签（说明主体是兄弟不是子节点）：${JSON.stringify(between.slice(0, 200))}`,
  );

  const wizardMaskIdx = html.indexOf('id="wizard-mask"');
  const wizardIdx = html.indexOf('id="wizard"');
  assert.ok(wizardMaskIdx >= 0 && wizardIdx > wizardMaskIdx, '#wizard 应出现在遮罩之后');
  const wizBetween = html.slice(wizardMaskIdx, wizardIdx);
  assert.ok(
    (wizBetween.match(/<\/div>/g) || []).length === 0,
    `向导遮罩与主体之间不得出现闭合标签：${JSON.stringify(wizBetween.slice(0, 200))}`,
  );
});

await check('渲染层：点向导内部（冒泡到 #wizard-mask）不关闭向导，点遮罩本体才关', async () => {
  const { byId } = await bootRenderer();
  await until(companionsRendered(byId), 60); // 原 flush：等条件成立

  // 不调 openWizard()：它会把表单 reset 一遍，而假 DOM 的 `<form>` 是
  // 普通 FakeNode、没有 reset()（这不是本用例要验的东西）。
  // 直接把「打开态」的类名摆上去，再从遮罩派发两种 target 的 click。
  const mask = byId.get('wizard-mask');
  const wizard = byId.get('wizard');
  mask.classList.add('is-in');
  wizard.classList.add('is-in');

  // ① 点内部：事件从子元素冒泡到遮罩，`event.target` 是子元素 —— 不得关闭
  const inner = byId.get('ef-name');
  assert.ok(inner, 'index.html 应有 #ef-name');
  mask.dispatchEvent({ type: 'click', target: inner });
  await flush(40); // 观察窗口（负向：点内部不得关闭向导）
  assert.ok(
    wizard.classList.contains('is-in'),
    '点向导内部（target 是子元素）不得关闭向导 —— 嵌套后这是最容易被踩的回退',
  );

  // ② 点遮罩本体：target 就是遮罩 —— 必须关闭
  mask.dispatchEvent({ type: 'click', target: mask });
  await until(() => wizard.classList.contains('is-in') === false, 40); // 原 flush：等条件成立
  assert.ok(!wizard.classList.contains('is-in'), '点遮罩本体应关闭向导');
});

await check('渲染层：编辑弹窗回填服务商时把最新列表同步进 store（详情页中文名不退化）', async () => {
  // 用户先在服务商页建了新服务商，然后打开编辑档案换绑。详情页按 id 反查
  // 中文名依赖 store.providers；`ensureProvidersLoaded()` 见 store 非空就跳过，
  // 所以编辑弹窗拉到的这份最新列表必须自己写回 store，否则右栏显示裸 id。
  const { byId, sandbox } = await bootRenderer({
    entityStatus: 'active',
    providers: [
      { id: 'prov-1', displayName: '提供商一' },
      { id: 'prov-2', displayName: '提供商二' },
    ],
  });
  await until(detailSettled(byId), 60); // 原 flush：等条件成立
  // 制造「store 里是旧的一份」的状态。store 挂在 `__wisp` 上（app.js 里
  // `wisp.store = store`），不是 `wisp.api` 那个桩。
  sandbox.__wisp.store.set('providers', [{ id: 'prov-1', displayName: '旧名字' }]);

  byId.get('ed-edit').dispatchEvent({ type: 'click' });
  await until(() => (sandbox.__wisp.store.get('providers') || []).length === 2, 120); // 原 flush：等条件成立

  const stored = sandbox.__wisp.store.get('providers') || [];  assert.strictEqual(stored.length, 2, `store 应被更新成最新的两个服务商，实际 ${JSON.stringify(stored)}`);
  assert.ok(
    stored.some((p) => p.id === 'prov-2' && p.displayName === '提供商二'),
    'store 里应含新服务商的中文名',
  );
});

await check('渲染层：无样本延迟显示 —，有样本时显示真实数值（正反对照）', async () => {
  // 正反对照才有效：只断言「出现 —」的话，任何一个无关格子、
  // 或仅一个分位出现 — 就能让断言恒真。
  const { byId, sandbox } = await bootRenderer();
  await until(booted(byId), 40); // 原 flush：等条件成立

  // 反面：无样本
  sandbox.__wisp.showView('runtime');
  await flush(150); // 观察窗口（负向：无样本时不得出现任何 ms 数值）
  const emptyText = byId.get('monitor-metrics').textContent;
  assert.ok(!/\d+ms/.test(emptyText), `无样本时不得出现任何 ms 数值，实际 ${JSON.stringify(emptyText)}`);

  // 正面：有样本。重新拉一次，让 metrics 返回真实分位
  sandbox.wisp.kernel.metrics = async () =>
    ok({
      bootId: 'b1',
      inFlight: 2,
      gatewayDispatched: 10,
      schedulerSlots: { global: 1, waitingUser: 0, latestExternal: 0 },
      rejections: {},
      cancelCount: 0,
      globalCallCount: 10,
      resultCodeCounts: {},
      latency: { p50: 120, p95: null, p99: 2500, count: null },
      memoryWorker: { started: true, nodeVersion: 'v24', sqliteVersion: '3.45', fts5Available: true, probeRows: 1 },
    });
  await sandbox.__wisp.views.runtime.loadMonitor();
  await until(() => String(byId.get('monitor-metrics').textContent || '').includes('120ms'), 150); // 原 flush：等条件成立

  const sampleText = byId.get('monitor-metrics').textContent;
  assert.ok(sampleText.includes('120ms'), `有样本时应显示 p50 实际值，实际 ${JSON.stringify(sampleText)}`);
  assert.ok(sampleText.includes('2.50s'), `p99 2500ms 应格式化为 2.50s，实际 ${JSON.stringify(sampleText)}`);
  assert.ok(sampleText.includes('已启动'), `Worker 启动时应显示「已启动」，实际 ${JSON.stringify(sampleText)}`);
});

await check('渲染层：控制台进入即拉 quota 与 metrics', async () => {
  // 只验「进入视图真的拉了两块数据」。
  // 「无样本显示什么」由上面那条正反对照用例覆盖 ——
  // 早先在这里断言「整个容器包含任意一个 —」是无效的：
  // 任何一个无关格子出现 — 就能让断言恒真，永久显示 — 也能通过。
  const { byId, calls, sandbox } = await bootRenderer();
  await until(booted(byId), 40); // 原 flush：等条件成立

  sandbox.__wisp.showView('runtime');
  await until(() => calls.quota > 0 && calls.metrics > 0, 120); // 原 flush：等条件成立

  assert.ok(calls.quota > 0, '进入控制台应拉一次配额');
  assert.ok(calls.metrics > 0, '进入控制台应拉一次指标');
});

await check('渲染层：配额卡片显示用量与上限，不限额显示「不限额」', async () => {
  const { byId, sandbox } = await bootRenderer();
  await until(booted(byId), 40); // 原 flush：等条件成立
  sandbox.__wisp.showView('runtime');
  await until(
    () => {
      const quotaText = String(byId.get('monitor-quota').textContent || '');
      return quotaText.includes('12') && quotaText.includes('不限额');
    },
    120,
  ); // 原 flush：等条件成立

  const quotaText = byId.get('monitor-quota').textContent;
  assert.ok(quotaText.includes('12'), `应显示已用量 12，实际 ${JSON.stringify(quotaText)}`);
  assert.ok(quotaText.includes('60'), `应显示上限 60，实际 ${JSON.stringify(quotaText)}`);
  assert.ok(quotaText.includes('不限额'), `token 维度 limit 为 null 时应写「不限额」，实际 ${JSON.stringify(quotaText)}`);
});

await check('渲染层：两块监控独立容错（配额挂了指标仍显示）', async () => {
  const { byId, sandbox } = await bootRenderer({ quotaError: new Error('quota down') });
  await until(booted(byId), 40); // 原 flush：等条件成立
  sandbox.__wisp.showView('runtime');
  await until(
    () =>
      String(byId.get('monitor-quota-hint').textContent || '').includes('拉取失败') &&
      String(byId.get('monitor-metrics').textContent || '').includes('总调用'),
    150,
  ); // 原 flush：等条件成立

  const quotaHint = byId.get('monitor-quota-hint').textContent;
  assert.ok(quotaHint.includes('拉取失败'), `配额失败应写 hint，实际 ${JSON.stringify(quotaHint)}`);
  // 指标那边不该被连坐
  const metricsText = byId.get('monitor-metrics').textContent;
  assert.ok(metricsText.includes('总调用'), `指标仍应有内容，实际 ${JSON.stringify(metricsText)}`);
});

await check('preload 真的能跑起来：每条通道都解析出合法 channel（不是 undefined）', async () => {
  // ⚠️ 这条是本单最重要的回归。
  //
  // 早先 E11 只做**字符串检查**（`preloadSrc.includes('metrics: () =>')`），
  // 于是「preload 里 `CH` 常量表漏补 7 个键」这个致命缺陷完全测不出来 ——
  // 转发写的是 `CH.kernelMetrics`，而 `CH` 上没有这个键 → `invoke(undefined)`
  // → 三项新能力在真实 Electron 里**全部不可用**，测试却全绿。
  //
  // 做法：用假的 `electron` 模块把 preload 真正 `require` 起来，
  // 逐个调用暴露出来的方法，断言每次 invoke 收到的 channel 是**非空字符串**
  // 且落在 dto 的白名单内。
  const MODULE = await import('node:module');
  const preloadPath = join(repoRoot, 'src/desktop/preload.cjs');

  const invoked = [];
  const fakeElectron = {
    contextBridge: {
      exposeInMainWorld: (key, value) => {
        assert.strictEqual(key, 'wisp', '应挂到 window.wisp');
        exposed = value;
      },
    },
    ipcRenderer: {
      invoke: async (channel, payload) => {
        invoked.push({ channel, payload });
        return { ok: true, value: {} };
      },
      on: () => {},
      removeListener: () => {},
    },
  };
  let exposed = null;

  const originalLoad = MODULE.default._load;
  MODULE.default._load = function (request, parent, isMain) {
    if (request === 'electron') return fakeElectron;
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    delete MODULE.default._cache[preloadPath];
    // eslint-disable-next-line no-eval
    const req = MODULE.default.createRequire(import.meta.url);
    req(preloadPath);
  } finally {
    MODULE.default._load = originalLoad;
  }

  assert.ok(exposed !== null, 'preload 应调用 contextBridge.exposeInMainWorld');

  // 从 dto 源码里取出全部 channel 字符串作为白名单
  const allChannels = new Set([...dtoSrc.matchAll(/'(wisp:[a-z-]+:[a-z-]+)'/g)].map((m) => m[1]));
  assert.ok(allChannels.size >= 29, `白名单应至少 29 条，实际 ${allChannels.size}`);

  // 逐个调用（都传最小合法参数）
  const calls = [
    ['entities.setStatus', () => exposed.entities.setStatus('entity-a', 'paused')],
    ['entities.markDeleting', () => exposed.entities.markDeleting('entity-a')],
    ['kernel.metrics', () => exposed.kernel.metrics()],
    ['kernel.quota', () => exposed.kernel.quota()],
    ['kernel.quota(with entityId)', () => exposed.kernel.quota('entity-a')],
    ['play.profileList', () => exposed.play.profileList()],
    ['play.profileSet', () => exposed.play.profileSet({ pluginId: 'p', account: 'a' })],
    ['play.profileRemove', () => exposed.play.profileRemove('p')],
  ];
  for (const [name, fn] of calls) {
    invoked.length = 0;
    await fn();
    assert.strictEqual(invoked.length, 1, `${name} 应恰好 invoke 一次，实际 ${invoked.length}`);
    const ch = invoked[0].channel;
    assert.strictEqual(
      typeof ch,
      'string',
      `${name} 的 channel 是 ${String(ch)} —— CH 常量表漏了这个键，真实 Electron 里会 invoke(undefined)`,
    );
    assert.ok(ch.length > 0, `${name} 的 channel 不能为空`);
    assert.ok(
      allChannels.has(ch),
      `${name} 的 channel ${ch} 不在 dto 白名单内`,
    );
  }
});

await check('preload 里每个 CH.xxx 引用都在 CH 对象里有定义（静态交叉核对）', async () => {
  // 上一条靠「真跑」抓漏；这条靠「静态对齐」抓反向问题（CH 里留了没人用的键）。
  // 两条都要，因为真跑只覆盖被调用的那几个方法。
  const chBlock = /const CH = \{([\s\S]*?)\n\};/.exec(preloadSrc);
  assert.ok(chBlock !== null, '应找到 CH 对象');
  const defined = new Set([...chBlock[1].matchAll(/^\s{2}([a-zA-Z]+):/gm)].map((m) => m[1]));

  // 排除 CH 对象自身那一段，只扫其余部分的 CH.xxx 引用
  const restSrc = preloadSrc.replace(chBlock[0], '');
  const referenced = new Set([...restSrc.matchAll(/\bCH\.([a-zA-Z]+)/g)].map((m) => m[1]));

  for (const key of referenced) {
    assert.ok(
      defined.has(key),
      `preload 引用了 CH.${key}，但 CH 对象里没有这个键 → 真实调用会 invoke(undefined)`,
    );
  }
  // 反向：CH 里定义了却没人用，说明漏了转发
  for (const key of defined) {
    assert.ok(referenced.has(key), `CH.${key} 定义了但没有任何转发方法用它`);
  }
});

await check('账号写操作必须回读全量列表（set 回单条、remove 回布尔）', async () => {
  // 这条钉住一个真实缺陷：`play.profile.set` 返回的是**单条记录**
  // `{ ok, pluginId, account, addedAt }`，`play.profile.remove` 返回
  // `{ ok, removed }`。把它们的返回直接喂给 `projectPlayProfiles` 会因缺
  // `accounts` 而投影成空列表 —— 用户刚存的账号在界面上直接消失。
  const setIdx = mainSrc.indexOf('handle(IPC.playProfileSet');
  const removeIdx = mainSrc.indexOf('handle(IPC.playProfileRemove');
  assert.ok(setIdx >= 0 && removeIdx > setIdx, '应能定位两个写操作 handler');

  const setBlock = mainSrc.slice(setIdx, removeIdx);
  const removeBlock = mainSrc.slice(removeIdx, mainSrc.indexOf('handle(IPC.', removeIdx + 10) + 1);

  for (const [name, block] of [['playProfileSet', setBlock], ['playProfileRemove', removeBlock]]) {
    assert.ok(
      /rpc\(\s*'play\.profile\.list'/.test(block),
      `${name} 必须在写操作后回读 play.profile.list（否则返回形状对不上，列表会被刷空）`,
    );
  }

  // 反向确认：不得把写操作的返回值直接投影
  assert.ok(
    !/projectPlayProfiles\(\s*(?:result|await rpc\(\s*'play\.profile\.set')/.test(setBlock),
    'playProfileSet 不得把 set 的返回直接投影',
  );
  assert.ok(
    !/projectPlayProfiles\(\s*await rpc\(\s*'play\.profile\.remove'/.test(removeBlock),
    'playProfileRemove 不得把 remove 的返回直接投影',
  );
});

await check('渲染层：暂停成功后界面切到恢复态（detail 必须回读）', async () => {
  // ⚠️ 这条钉住一个真实 P1：`selectedStatus()` 优先读 `state.detail.status`，
  // 而 `loadEntities()` 只更新列表**不碰 detail**。早先 toggleStatus 只调
  // `loadEntities()`，于是暂停成功后 detail 仍是 active：
  //   - 按钮还显示「暂停伙伴」、输入框仍可用；
  //   - 再点一次下发 paused，内核幂等返回 → 界面永远切不到恢复态。
  // 即「暂停成功但无法恢复」。
  const { byId, calls, sandbox } = await bootRenderer({ entityStatus: 'active' });
  await until(detailSettled(byId), 40); // 原 flush：等条件成立

  // 让 inspect 跟随 setStatus 的结果变化（模拟内核权威状态）
  const entityState = { status: 'active' };
  const realSetStatus = sandbox.wisp.entities.setStatus;
  sandbox.wisp.entities.setStatus = async (entityId, status) => {
    const r = await realSetStatus(entityId, status);
    entityState.status = status;
    return r;
  };
  const realInspect = sandbox.wisp.entities.inspect;
  sandbox.wisp.entities.inspect = async (entityId) => {
    const r = await realInspect(entityId);
    // 覆写成当前权威状态
    r.value.entity.status = entityState.status;
    return r;
  };

  byId.get('ed-toggle-status').dispatchEvent({ type: 'click' });
  await until(() => byId.get('ed-toggle-status').textContent === '恢复伙伴', 120); // 原 flush：等条件成立

  assert.strictEqual(calls.setStatus.length, 1);
  assert.strictEqual(calls.setStatus[0].status, 'paused');

  assert.strictEqual(
    byId.get('ed-toggle-status').textContent,
    '恢复伙伴',
    '暂停成功后按钮必须切成「恢复伙伴」，否则用户无法恢复（只能重启）',
  );
  assert.strictEqual(
    byId.get('chat-input').disabled,
    true,
    '暂停成功后输入框必须禁用',
  );
});

await check('渲染层：切伙伴时立刻清掉上一位的 detail（不残留旧状态）', async () => {
  // 切人时若保留上一位的 detail，`selectedStatus()` 会读到 A 的 status，
  // 于是等待 B 的 inspect 期间点「暂停」操作的是 B、按钮文案却来自 A。
  const { byId, sandbox } = await bootRenderer({
    entities: [
      { entityId: 'entity-a', displayName: '阿罗娜', status: 'active', configVersion: 1, fingerprint: 'sha256:aaaaaaaaaaaaaaaa', providerId: 'prov-1', modelId: 'm1' },
      { entityId: 'entity-b', displayName: '普拉娜', status: 'paused', configVersion: 1, fingerprint: 'sha256:bbbbbbbbbbbbbbbb', providerId: 'prov-1', modelId: 'm1' },
    ],
  });
  await until(detailSettled(byId), 40); // 原 flush：等条件成立

  // 先选中 A（active）
  await sandbox.__wisp.api.entities.inspect('entity-a');
  byId.get('chat-entity').value = 'entity-a';
  byId.get('chat-entity').dispatchEvent({ type: 'change' });
  await until(() => byId.get('ed-toggle-status').disabled === false, 80); // 原 flush：等条件成立

  // 让 B 的 inspect 挂住，模拟慢响应
  let release;
  const gate = new Promise((r) => {
    release = r;
  });
  const realInspect = sandbox.wisp.entities.inspect;
  sandbox.wisp.entities.inspect = async (entityId) => {
    if (entityId === 'entity-b') await gate;
    return realInspect(entityId);
  };

  byId.get('chat-entity').value = 'entity-b';
  byId.get('chat-entity').dispatchEvent({ type: 'change' });
  await flush(30); // 观察窗口（负向：详情未到期间按钮必须保持禁用）

  // 等待 B 的详情期间：不能还留着 A 的状态
  assert.strictEqual(
    byId.get('ed-toggle-status').disabled,
    true,
    '切人等待期间生命周期按钮应禁用（还没拿到新伙伴的档案）',
  );

  release();
  await until(() => byId.get('ed-toggle-status').disabled === false, 120); // 等放行后的重绘落地
});

await check('渲染层：从 paused 伙伴取消选中后，输入框必须解禁（空态不锁死）', async () => {
  // 实测复现的 P1：空态分支早先直接 return，不走禁言闸门，
  // 于是 paused/deleting 伙伴取消选中后 chat-input 保持 disabled、
  // placeholder 还写着「伙伴已暂停」，对话框永久锁死。
  const { byId, sandbox } = await bootRenderer({ entityStatus: 'paused' });
  await until(detailSettled(byId), 40); // 原 flush：等条件成立

  // 确认确实是禁言态
  assert.strictEqual(byId.get('chat-input').disabled, true, '前置：paused 时应禁言');

  // 取消选中
  byId.get('chat-entity').value = '';
  byId.get('chat-entity').dispatchEvent(new sandbox.Event('change'));
  await until(() => byId.get('chat-input').disabled === false, 80); // 原 flush：等条件成立

  assert.strictEqual(
    byId.get('chat-input').disabled,
    false,
    '取消选中后输入框必须解禁（空态不该沿用上一个伙伴的禁言态）',
  );
  assert.ok(
    !String(byId.get('chat-input').placeholder || '').includes('暂停'),
    `placeholder 不该残留暂停文案，实际 ${JSON.stringify(byId.get('chat-input').placeholder)}`,
  );
});

await check('渲染层：连点删除只发一次请求（重入锁）', async () => {
  const { byId, calls, sandbox } = await bootRenderer({ entityStatus: 'active' });
  await until(detailSettled(byId), 40); // 原 flush：等条件成立

  // 确认弹窗挂住，模拟用户在弹窗上停留
  let releaseConfirm;
  const gate = new Promise((r) => {
    releaseConfirm = r;
  });
  sandbox.__wisp.confirm = async () => {
    await gate;
    return true;
  };

  const del = byId.get('ed-delete');
  del.dispatchEvent({ type: 'click' });
  await flush(20); // 铺陈：确认未返回的窗口内再点一次（负向断言依赖它）
  // 弹窗还没关，用户又点了一次
  del.dispatchEvent({ type: 'click' });
  await flush(20); // 同上：必须等满，早返会让第二次点击落在窗口外

  releaseConfirm();
  // **先等第一次落地，再补一个固定观察窗口**。
  //
  // 不能只写 `until(() => calls.markDeleting.length === 1)`：它在**第一次**请求落地
  // 当轮就返回，若重入锁被去掉、第二次请求随后才到，`length === 1` 照样成立 ——
  // 「恰好一次」就退化成「至少一次」，是假绿。
  // 第一次落地用条件等（快），随后的「没有第二次」是负向语义，必须等满窗口。
  await until(() => calls.markDeleting.length >= 1, 150);
  await flush(150); // 负向观察窗口：确认第二次点击确实没有发出请求

  assert.strictEqual(
    calls.markDeleting.length,
    1,
    `连点应只发一次 markDeleting，实际 ${calls.markDeleting.length}（第二次会被内核拒，界面会闪错误）`,
  );
});

await check('渲染层：用户自填的长连续串不得直出 DOM（U1 的 40 字符红线）', async () => {
  // `U1` 拿渲染层 outerHTML 扫 /[A-Za-z0-9_-]{40,}/g，命中即失败。
  // 那条规则本意是防密钥/base64 直出，但 `account` / `note` 是**用户自填**的：
  // 粘一个 40 字符以上的英文 ID 就直接触发误报，而投影层的 128 上限
  // 拦不住它（128 > 40，正好落在阈值之内）。
  const longAccount = 'A'.repeat(60);
  const longNote = 'B'.repeat(50);
  const { byId, calls, sandbox } = await bootRenderer({
    accounts: [{ pluginId: 'wisp-plugin-minecraft', account: longAccount, note: longNote, addedAt: 'x' }],
  });
  await until(booted(byId), 40); // 原 flush：等条件成立
  sandbox.__wisp.showView('play');
  await until(playReady(byId, calls), 150); // 原 flush：等条件成立

  // 把整块账号卡片的 HTML 拼出来（等价于 outerHTML 的可扫内容）
  const listDom = collectText(byId.get('play-profile-list'));
  const selectDom = byId.get('play-profile-plugin').children.map((c) => c.textContent).join(' ');
  const combined = listDom + ' ' + selectDom;

  const hits = combined.match(/[A-Za-z0-9_-]{40,}/g) || [];
  assert.deepStrictEqual(
    hits,
    [],
    `DOM 文本不得出现 40+ 连续串（会击穿 U1），实际命中：${JSON.stringify(hits)}`,
  );

  // 但用户仍然能读到自己的账号名（信息不能丢）
  assert.ok(
    combined.includes('AAAA'),
    `折叠后仍应保留可读的账号名，实际 ${JSON.stringify(combined.slice(0, 120))}`,
  );
});

await check('渲染层：世界页账号表单提交会调 profile-set 并回填列表', async () => {
  const { byId, calls, sandbox } = await bootRenderer();
  await until(booted(byId), 40); // 原 flush：等条件成立
  sandbox.__wisp.showView('play');
  await until(playReady(byId, calls), 150); // 原 flush：等条件成立

  const select = byId.get('play-profile-plugin');
  assert.ok(select, 'index.html 应有 #play-profile-plugin');
  select.value = 'wisp-plugin-minecraft';
  byId.get('play-profile-account').value = 'Arona';
  byId.get('play-profile-note').value = '主号';

  byId.get('play-profile-form').dispatchEvent(new sandbox.Event('submit', { cancelable: true }));
  // 等「写操作已回读并重绘列表」：`saveProfile` 里 set 成功后会用返回的
  // accounts 重新 `renderProfiles()`，比只看 calls 更接近真实完成点。
  await until(
    () => calls.profileSet.length === 1 && String(byId.get('play-profile-list').textContent || '').includes('Arona'),
    120,
  );

  assert.strictEqual(calls.profileSet.length, 1, '应调用一次 profile-set');
  assert.strictEqual(calls.profileSet[0].pluginId, 'wisp-plugin-minecraft');
  assert.strictEqual(calls.profileSet[0].account, 'Arona');
  assert.strictEqual(calls.profileSet[0].note, '主号');

  const listText = byId.get('play-profile-list').textContent;
  assert.ok(listText.includes('Arona'), `列表应回填新账号，实际 ${JSON.stringify(listText)}`);
  assert.ok(
    !listText.includes('还没有登记过游戏账号'),
    `保存后不得退化成空态（写操作返回形状对不上会刷空列表），实际 ${JSON.stringify(listText)}`,
  );
});

await check('渲染层：已绑定插件仍在下拉里，且选中后回填当前账号（支持更新）', async () => {
  // 任务书要求「更新」。早先下拉把已绑定的插件滤掉了 ——
  // 想改账号名只能先解绑再重加，那不是更新，且解绑是破坏性操作
  // （期间伙伴会把用户的话当路人说的）。
  const { byId, calls, sandbox } = await bootRenderer({
    accounts: [{ pluginId: 'wisp-plugin-minecraft', account: 'Arona', note: '主号', addedAt: 'x' }],
  });
  await until(booted(byId), 40); // 原 flush：等条件成立
  sandbox.__wisp.showView('play');
  await until(playReady(byId, calls), 150); // 原 flush：等条件成立

  const select = byId.get('play-profile-plugin');
  const values = select.children.map((c) => c.value);
  assert.ok(
    values.includes('wisp-plugin-minecraft'),
    `已绑定的插件必须仍在下拉里（否则无法更新），实际 ${JSON.stringify(values)}`,
  );

  // 选中后应回填当前账号与备注
  select.value = 'wisp-plugin-minecraft';
  select.dispatchEvent(new sandbox.Event('change'));
  await until(() => byId.get('play-profile-account').value === 'Arona', 40); // 原 flush：等条件成立
  assert.strictEqual(byId.get('play-profile-account').value, 'Arona', '应回填当前账号名');
  assert.strictEqual(byId.get('play-profile-note').value, '主号', '应回填当前备注');
});

await check('渲染层：保存失败时保留用户输入（不清空，可直接重试）', async () => {
  const { byId, calls, sandbox } = await bootRenderer();
  await until(booted(byId), 40); // 原 flush：等条件成立
  sandbox.__wisp.showView('play');
  await until(playReady(byId, calls), 150); // 原 flush：等条件成立

  sandbox.wisp.play.profileSet = async () => {
    throw new Error('IPC 挂了');
  };

  byId.get('play-profile-plugin').value = 'wisp-plugin-minecraft';
  byId.get('play-profile-account').value = 'Arona';
  byId.get('play-profile-note').value = '主号';
  byId.get('play-profile-form').dispatchEvent(new sandbox.Event('submit', { cancelable: true }));
  await until(() => String(byId.get('play-profile-hint').textContent || '').includes('IPC 挂了'), 120); // 原 flush：等条件成立

  assert.strictEqual(
    byId.get('play-profile-account').value,
    'Arona',
    '保存失败时账号输入框必须保留原值（清空等于让用户重打一遍）',
  );
  assert.strictEqual(byId.get('play-profile-note').value, '主号', '备注同理');
});

await check('渲染层：账号表单空账号不下发请求', async () => {
  const { byId, calls, sandbox } = await bootRenderer();
  await until(booted(byId), 40); // 原 flush：等条件成立
  sandbox.__wisp.showView('play');
  await until(playReady(byId, calls), 150); // 原 flush：等条件成立

  byId.get('play-profile-plugin').value = 'wisp-plugin-minecraft';
  byId.get('play-profile-account').value = '   ';
  byId.get('play-profile-form').dispatchEvent(new sandbox.Event('submit', { cancelable: true }));
  await flush(80); // 观察窗口（负向：空账号不得下发请求）

  assert.strictEqual(calls.profileSet.length, 0, '账号为空时不应下发请求');
});

await check('渲染层：解绑也要二次确认', async () => {
  const { byId, calls, sandbox } = await bootRenderer({
    accounts: [{ pluginId: 'wisp-plugin-minecraft', account: 'Arona', note: null, addedAt: 'x' }],
  });
  await until(booted(byId), 40); // 原 flush：等条件成立
  sandbox.__wisp.showView('play');
  await until(playReady(byId, calls), 150); // 原 flush：等条件成立

  sandbox.__wisp.confirm = async () => false;
  const list = byId.get('play-profile-list');
  // 找到那一行里的「解绑」按钮
  let unbind = null;
  (function walk(node) {
    for (const child of node.children) {
      if (child.tagName === 'BUTTON' && String(child.textContent).includes('解绑')) unbind = child;
      walk(child);
    }
  })(list);
  assert.ok(unbind, '账号行里应有「解绑」按钮');

  unbind.dispatchEvent({ type: 'click' });
  await flush(80); // 观察窗口（负向：取消时不得解绑）
  assert.strictEqual(calls.profileRemove.length, 0, '用户取消时不得解绑');
});

// ---------------------------------------------------------------------------
// C. 通用确认弹窗（真实 ui-core.js confirm()，不替身）
//
// 为什么必须**不替身**：
//   上面「删除必须二次确认」那两条用 `sandbox.__wisp.confirm = ...` 顶掉了真实
//   实现，于是只验到了调用方（取消不删 / 确认才删），验不到 `ui-core.js`
//   自己是否正确地把弹窗**显示出来**。真机上「点删除没有弹窗、也删不掉」
//   正是从这条缝里漏出去的：`confirm()` 只给遮罩加了 `is-in`，主体
//   `.modal` 恒为 `display: none`，而 `style.css` 的唯一可见开关就是
//   元素自身的 `.modal.is-in`。
//
//   本节直接把真实 `wisp.confirm()` 跑起来，断言：
//     1. 遮罩**与**主体都带 `is-in`（缺一即不可见）；
//     2. 焦点在 `is-in` **之后**才落到弹窗内（`display:none` 时 focus 是空操作）；
//     3. 取消 / Escape / 点遮罩 / 点确认 四路各自给对 promise 值；
//     4. `Enter` 只在焦点位于弹窗内时生效，且不越过焦点所在的按钮。
// ---------------------------------------------------------------------------

/** 弹窗打开期间，从 document.body 往下找到的遮罩与主体。 */
function findModal(doc) {
  const mask = doc.body.children.find((n) => n.classList.contains('modal-mask')) ?? null;
  const box = mask === null ? null : (mask.children.find((n) => n.classList.contains('modal')) ?? null);
  return { mask, box };
}

/** 主体里的两个按钮：取消在前、确认在后（与 confirm() 的 append 顺序一致）。 */
function modalButtons(box) {
  const foot = box.children.find((n) => n.classList.contains('modal-foot')) ?? null;
  const all = foot === null ? [] : foot.children.filter((n) => n.tagName === 'BUTTON');
  return { cancel: all[0] ?? null, ok: all[1] ?? null };
}

await check('真实 confirm：遮罩与 .modal 主体都带 is-in（否则主体 display:none 不可见）', async () => {
  const { sandbox, document: doc } = await bootRenderer();
  await until(bootedDoc(doc), 40); // 原 flush：等条件成立

  const pending = sandbox.__wisp.confirm({ title: '确认删除？', body: '删除不可逆。', danger: true });

  // 未进 rAF 前不应有 is-in：真实实现靠 rAF 切显示态
  const before = findModal(doc);
  assert.ok(before.mask !== null, '应已插入 .modal-mask');
  assert.ok(before.box !== null, '.modal-mask 内应有 .modal 主体');

  await until(modalVisible(doc), 60); // 原 flush：等条件成立
  const { mask, box } = findModal(doc);
  assert.ok(mask.classList.contains('is-in'), '遮罩必须带 is-in，否则不可点击');
  assert.ok(
    box.classList.contains('is-in'),
    '弹窗主体必须带 is-in —— style.css 里 .modal 默认 display:none，' +
      '唯一可见开关是元素自身的 .modal.is-in；只给遮罩加 is-in 就会出现' +
      '「只有半透明遮罩、看不到确认框」',
  );

  modalButtons(box).cancel.dispatchEvent({ type: 'click' });
  assert.strictEqual(await pending, false);
});

await check('真实 confirm：焦点在 is-in 之后落到弹窗内，且 danger 默认聚焦「取消」', async () => {
  const { sandbox, document: doc } = await bootRenderer();
  await until(bootedDoc(doc), 40); // 原 flush：等条件成立

  const pending = sandbox.__wisp.confirm({ title: '确认删除？', danger: true });
  await until(modalVisible(doc), 60); // 原 flush：等条件成立

  const { box } = findModal(doc);
  const { cancel, ok: okBtn } = modalButtons(box);

  // 真实浏览器语义：display:none 时 focus() 无效，所以焦点必须在切显示态之后才设。
  // 这里用「焦点已进弹窗 + 主体已带 is-in」同时成立来锁住时序 —— 若把
  // focusTarget.focus() 挪回同步位置，本断言会因主体尚未 is-in 而失败。
  assert.ok(box.classList.contains('is-in'), '焦点设置时主体应已进入可见态');
  assert.strictEqual(doc.activeElement, cancel, 'danger 弹窗默认焦点应在「取消」而非「删除」');
  assert.notStrictEqual(doc.activeElement, okBtn, 'danger 弹窗不得默认聚焦确认按钮');

  cancel.dispatchEvent({ type: 'click' });
  assert.strictEqual(await pending, false);
});

await check('真实 confirm：非 danger 弹窗默认聚焦确认按钮', async () => {
  const { sandbox, document: doc } = await bootRenderer();
  await until(bootedDoc(doc), 40); // 原 flush：等条件成立

  const pending = sandbox.__wisp.confirm({ title: '确认继续？' });
  await until(modalVisible(doc), 60); // 原 flush：等条件成立

  const { box } = findModal(doc);
  const { ok: okBtn } = modalButtons(box);
  assert.strictEqual(doc.activeElement, okBtn, '非 danger 弹窗默认焦点应在确认按钮');

  okBtn.dispatchEvent({ type: 'click' });
  assert.strictEqual(await pending, true);
});

await check('真实 confirm：Escape 取消、点遮罩取消、点确认通过（四路互不串味）', async () => {
  const { sandbox, document: doc } = await bootRenderer();
  await until(bootedDoc(doc), 40); // 原 flush：等条件成立
  // 文档级键盘事件的「默认行为被拦下了吗」记录：Enter 闸门靠它判断是否放行。
  const prevented = [];
  const key = (k) => {
    const e = { type: 'keydown', key: k, cancelable: true, preventDefault: () => prevented.push(k) };
    doc.__dispatch(e);
    return e;
  };

  // ① Escape
  let pending = sandbox.__wisp.confirm({ title: 'A' });
  await until(modalVisible(doc), 60); // 原 flush：等条件成立
  key('Escape');
  assert.strictEqual(await pending, false, 'Escape 应取消');
  assert.strictEqual(findModal(doc).mask, null, 'Escape 后遮罩应被移除');

  // ② 点遮罩（event.target 是 mask 自身）
  pending = sandbox.__wisp.confirm({ title: 'B' });
  await until(modalVisible(doc), 60); // 原 flush：等条件成立
  const m = findModal(doc).mask;
  m.dispatchEvent({ type: 'click', target: m });
  assert.strictEqual(await pending, false, '点遮罩应取消');

  // ③ 点主体内部不应被当成点遮罩
  pending = sandbox.__wisp.confirm({ title: 'C' });
  await until(modalVisible(doc), 60); // 原 flush：等条件成立
  const { mask, box } = findModal(doc);
  mask.dispatchEvent({ type: 'click', target: box });
  await flush(40); // 观察窗口（负向：点主体内部不得关闭弹窗）
  assert.ok(findModal(doc).mask !== null, '点弹窗主体内部不得关闭弹窗');
  modalButtons(box).cancel.dispatchEvent({ type: 'click' });
  assert.strictEqual(await pending, false);

  // ④ 点确认
  pending = sandbox.__wisp.confirm({ title: 'D' });
  await until(modalVisible(doc), 60); // 原 flush：等条件成立
  modalButtons(findModal(doc).box).ok.dispatchEvent({ type: 'click' });
  assert.strictEqual(await pending, true, '点确认应通过');
});

await check('真实 confirm：Enter 仅在焦点位于弹窗内时放行，绝不越过焦点按钮', async () => {
  const { sandbox, byId: ids, document: doc } = await bootRenderer();
  await until(bootedDoc(doc), 40); // 原 flush：等条件成立
  const key = (k) => {
    const e = { type: 'keydown', key: k, cancelable: true, defaultPrevented: false };
    e.preventDefault = () => {
      e.defaultPrevented = true;
    };
    doc.__dispatch(e);
    return e;
  };

  const pending = sandbox.__wisp.confirm({ title: '确认删除？', danger: true });
  await until(modalVisible(doc), 60); // 原 flush：等条件成立
  const { box } = findModal(doc);
  const { cancel } = modalButtons(box);

  // ① 焦点不在弹窗内（模拟用户还在聊天框）：Enter 必须被吞掉，不能盲确认
  ids.get('chat-input').focus();
  const outside = key('Enter');
  await flush(40); // 观察窗口（负向：焦点不在弹窗内必须吞掉 Enter）
  assert.strictEqual(outside.defaultPrevented, true, '焦点不在弹窗内时 Enter 必须被吞掉');
  assert.ok(findModal(doc).mask !== null, '焦点不在弹窗内时按 Enter 不得凭空确认（弹窗应仍在）');

  // ② 焦点在「取消」上：Enter 应交给浏览器激活当前按钮（取消），
  //    confirm() 不得抢先 finish(true) —— 否则用户点着取消却被删除。
  cancel.focus();
  const inside = key('Enter');
  await flush(40); // 观察窗口（负向：不得抢在原生按钮激活前 finish）
  assert.strictEqual(inside.defaultPrevented, false, '焦点在弹窗内时应放行，交回原生按钮激活');
  assert.ok(
    findModal(doc).mask !== null,
    '焦点在「取消」上按 Enter 时 confirm() 不得抢先 finish(true)',
  );

  cancel.dispatchEvent({ type: 'click' });
  assert.strictEqual(await pending, false);
});

await check('真实 confirm：finish 后成对摘除 document 的 keydown 监听，不留残留', async () => {
  const { sandbox, document: doc } = await bootRenderer();
  await until(bootedDoc(doc), 40); // 原 flush：等条件成立

  const baseline = doc.__listenerCount('keydown');
  const pending = sandbox.__wisp.confirm({ title: 'X' });
  await until(() => doc.__listenerCount('keydown') === baseline + 1, 60); // 原 flush：等条件成立
  assert.strictEqual(
    doc.__listenerCount('keydown'),
    baseline + 1,
    '弹窗打开期间应挂上一条 keydown',
  );

  // 节点级监听同样要能被摘掉。`FakeNode.removeEventListener` 若退化成空实现，
  // 这条断言就会变成恒真 —— 所以它同时也在守测试桩自身的真实性。
  const { box } = findModal(doc);
  const cancelBtn = modalButtons(box).cancel;
  const boxClickBaseline = cancelBtn.listenerCount('click');
  assert.ok(boxClickBaseline >= 1, '取消按钮上应挂了 click 监听');

  doc.__dispatch({ type: 'keydown', key: 'Escape', preventDefault: () => {} });
  await pending;
  assert.strictEqual(
    doc.__listenerCount('keydown'),
    baseline,
    '关闭后必须摘除 document keydown，否则多次弹窗会叠加监听',
  );
});

await check('真实 confirm：节点级 removeEventListener 真能摘除（守住测试桩真实性）', async () => {
  const { sandbox, document: doc } = await bootRenderer();
  await until(bootedDoc(doc), 40); // 原 flush：等条件成立

  // 直接验桩：若 FakeNode.removeEventListener 是空实现，add → remove 后
  // 计数仍为 1，本断言立刻变红。它是上面「监听不泄漏」结论的前提。
  const node = doc.createElement('button');
  let hits = 0;
  const fn = () => {
    hits += 1;
  };
  node.addEventListener('click', fn);
  assert.strictEqual(node.listenerCount('click'), 1, 'addEventListener 后应有 1 条');
  node.removeEventListener('click', fn);
  assert.strictEqual(node.listenerCount('click'), 0, 'removeEventListener 后必须归零');
  node.dispatchEvent({ type: 'click' });
  assert.strictEqual(hits, 0, '摘除后的监听不得再被触发');

  void sandbox;
});

await check('真实 confirm：同帧内被关掉时不操作已移除的节点（rAF 守卫）', async () => {
  const { sandbox, document: doc } = await bootRenderer();
  await until(bootedDoc(doc), 40); // 原 flush：等条件成立

  // 打开后立刻把遮罩点掉（rAF 还没跑），模拟极短命弹窗
  const pending = sandbox.__wisp.confirm({ title: 'Y' });
  const { mask } = findModal(doc);
  mask.dispatchEvent({ type: 'click', target: mask });
  assert.strictEqual(await pending, false);

  // rAF 仍会触发一次；此时 mask 已脱离文档，不得抛错
  await flush(60); // 观察窗口（负向：已关闭的弹窗不得被 rAF 重新挂回）
  assert.strictEqual(findModal(doc).mask, null, '已关闭的弹窗不得被 rAF 重新挂回来');
});

await check('真实 confirm：任何确认文案都不得含未渲染的 Markdown 标记', async () => {
  // 确认弹窗正文一律走 `textContent`（见 ui-core.js 的 el()），所以传进来
  // 的 `**`、`__`、`#` 之类 Markdown 标记会被**原样显示**给用户。
  //
  // 静态扫全部渲染层源文件里 `wisp.confirm({ ... })` 的 body/title 字面量，
  // 比逐个调用点写用例更稳：新增调用点自动纳入，不会漏。
  const offenders = [];
  for (const name of [
    'app.js',
    'view-companions.js',
    'view-play.js',
    'view-providers.js',
    'view-runtime.js',
  ]) {
    const src = await readDistRenderer(name);
    // 逐个 confirm 调用点截取大括号块，粗粒度即可（只找字面量里的标记）
    const marks = src.match(/wisp\.confirm\(\{[\s\S]{0,900}?\n\s{0,8}\}\);/g) ?? [];
    for (const block of marks) {
      // 只看字符串字面量，注释里的 `**` 是文档强调，不影响渲染
      for (const lit of block.match(/'(?:[^'\\]|\\.)*'/g) ?? []) {
        if (/\*\*|__\w|`/.test(lit)) offenders.push(`${name}: ${lit.slice(0, 80)}`);
      }
    }
  }
  assert.deepStrictEqual(
    offenders,
    [],
    '确认弹窗正文走 textContent，含 Markdown 标记会原样显示给用户：\n' +
      offenders.join('\n'),
  );
});

await check('弹窗打开时输入框的 Enter 尊重 defaultPrevented（不在模态之上发消息）', async () => {
  const { sandbox, byId } = await bootRenderer();
  await until(booted(byId), 40); // 原 flush：等条件成立

  // 记录 sendMessage 是否被触发：拦在 chat.say 上最准
  const sayCalls = [];
  sandbox.wisp.chat.say = async (payload) => {
    sayCalls.push(payload);
    return ok({});
  };

  const input = byId.get('chat-input');
  assert.ok(input, '应有 #chat-input');

  // ① 弹窗未打开：Enter 应正常触发发送链路（对照组，证明断言不是恒真）
  input.value = '你好';
  const plain = { type: 'keydown', key: 'Enter', shiftKey: false, defaultPrevented: false, preventDefault: () => { plain.defaultPrevented = true; } };
  input.dispatchEvent(plain);
  await until(() => sayCalls.length === 1, 60); // 原 flush：等条件成立
  assert.strictEqual(plain.defaultPrevented, true, '无弹窗时 Enter 应被输入框处理');
  assert.strictEqual(sayCalls.length, 1, '无弹窗时 Enter 应触发一次发送');

  // ② 弹窗打开且焦点已被 Tab 移出弹窗（document 捕获层吞掉 Enter）：
  //    输入框必须看 `defaultPrevented` 让路，不能在模态之上再发一条。
  const pending = sandbox.__wisp.confirm({ title: '确认删除？', danger: true });
  await until(() => findModal(sandbox.document).box?.classList.contains('is-in') === true, 60); // 原 flush：等条件成立

  input.value = '弹窗期间不该发出去';
  const blocked = { type: 'keydown', key: 'Enter', shiftKey: false, defaultPrevented: true, preventDefault: () => {} };
  input.dispatchEvent(blocked);
  await flush(60); // 观察窗口（负向：弹窗打开时 Enter 不得再发消息）
  assert.strictEqual(sayCalls.length, 1, '模态弹窗打开时 Enter 不得再发出消息');

  // 收尾：点掉弹窗，避免影响后续
  const { box } = findModal(sandbox.document);
  if (box) modalButtons(box).cancel.dispatchEvent({ type: 'click' });
  await pending;
});

// ---------------------------------------------------------------------------
// 汇总
// ---------------------------------------------------------------------------

console.log('');
if (failures > 0) {
  console.log(failures + ' / ' + checks + ' 项失败');
  process.exit(1);
}
console.log(checks + ' 项通过');
// 显式退出：渲染层桩里的 `wisp.toast()` 会留下 3200ms TTL + 220ms 收尾定时器，
// 它们只用于把 toast 从假 DOM 上摘掉。全部断言此时都已结束，留着只会让进程
// 多挂 3.4s（整包「跑完但迟迟不退」的观感来源）。退出码语义不变：0 = 全通过。
process.exit(0);