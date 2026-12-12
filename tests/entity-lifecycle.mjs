/**
 * T6 · 实体创建闭环（design §8.1 / §8.2 / §12.1 第 3 条）。
 *
 * 覆盖三件事：
 *   1. `Kernel.createEntity` 门面：显式 providerId 必须存在（PROVIDER_NOT_FOUND）
 *   2. `entity.inspect`：四人格正文 + providerId/modelId/params + 指纹，
 *      **重启后可查**（不靠创建响应缓存）
 *   3. `entity.list` 带 model 字段
 *   4. V7：缺追问样本被拒且原因保留到 RPC（SPEECH_FOLLOWUP_MISSING）
 */

import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { check, eq, summary, exitCodeForFailures } from './lib/harness.mjs';

const { KernelClient } = await import('../dist/launcher/kernel-client.js');

const ENTRY = fileURLToPath(new URL('../dist/kernel-entry.js', import.meta.url));

/** 四个生命文件齐全、且 SPEECH_STYLE 含追问短句（问号 + 追问词 + 业务对象词）。 */
const PERSONA_OK = {
  identity: '你是帕尔，一个陪伴型桌面助手，记得用户提过的偏好。',
  conduct: '先理解再回答；不确定时如实说不知道，不要编造事实。',
  speechStyle: '回答简洁，一句话说清。你想让我先看看哪个文件呢？要不要我先说说你之前提到的安排？',
  relationships: '用户：老朋友，习惯直接沟通。',
};

/** 缺追问短句：SPEECH_STYLE 里没有问号，应被拒绝并给出 SPEECH_FOLLOWUP_MISSING。 */
const PERSONA_NO_FOLLOWUP = {
  identity: '你是帕尔。',
  conduct: '如实回答。',
  speechStyle: '回答简洁。',
  relationships: '',
};

const created = [];
let exitCode = 1;

async function bootKernel(dataDir) {
  const client = new KernelClient({ dataDir, entryPath: ENTRY, stdio: 'capture' });
  await client.start();
  return client;
}

let kernel = null;
try {
  console.log('=== T6 · 实体创建闭环 ===');

  const dataDir = await mkdtemp(join(tmpdir(), 'wisp-t6-'));
  created.push(dataDir);
  kernel = await bootKernel(dataDir);
  check('内核启动', kernel.isConnected());

  // =========================================================================
  // 1 · 显式 providerId 必须存在（design §8.1）
  // =========================================================================
  console.log('\n=== 1 · 实体绑定不存在的提供商必须被拒 ===');
  let notFound = null;
  try {
    await kernel.request('entity.create', {
      displayName: '悬空提供商实体',
      persona: PERSONA_OK,
      model: { providerId: 'p-does-not-exist', modelId: 'gpt-4o-mini' },
    });
  } catch (err) {
    notFound = err;
  }
  check('绑定不存在的 providerId → 被拒', notFound !== null, String(notFound?.code));
  const rpcCode = notFound?.detail?.rpcError?.data?.code ?? notFound?.detail?.data?.code ?? null;
  eq('拒绝码是 PROVIDER_NOT_FOUND', rpcCode, 'PROVIDER_NOT_FOUND');

  // 反向：真的建一个提供商，再用它的 id 创建实体
  const provider = await kernel.request('provider.create', {
    displayName: 'T6 提供商',
    baseUrl: 'https://api.example.invalid/v1',
  });
  const providerId = provider.provider.id;
  check('已创建提供商', typeof providerId === 'string' && providerId.startsWith('p-'));

  // =========================================================================
  // 2 · 用存在的提供商创建实体
  // =========================================================================
  console.log('\n=== 2 · 创建实体并回读 ===');
  const entity = await kernel.request('entity.create', {
    displayName: 'T6 实体',
    persona: PERSONA_OK,
    model: { providerId, modelId: 'gpt-4o-mini', params: { temperature: 0.7 } },
  });
  const entityId = entity.id;
  check('创建成功并返回 UUID id', typeof entityId === 'string' && /^[0-9a-f-]{36}$/.test(entityId), entityId);
  eq('状态为 active', entity.status, 'active');
  check('有指纹', typeof entity.fingerprint === 'string' && entity.fingerprint.length > 0);
  eq('config 里绑定了正确的 providerId', entity.config?.model?.providerId, providerId);
  eq('config 里绑定了正确的 modelId', entity.config?.model?.modelId, 'gpt-4o-mini');

  // =========================================================================
  // 3 · entity.inspect：四个正文 + model + 指纹（design §8.2）
  // =========================================================================
  console.log('\n=== 3 · entity.inspect 详情 ===');
  const inspected = await kernel.request('entity.inspect', { entityId });
  eq('inspect 返回同一个实体', inspected.entityId, entityId);
  eq('inspect displayName 正确', inspected.displayName, 'T6 实体');
  eq('inspect 带 providerId', inspected.model?.providerId, providerId);
  eq('inspect 带 modelId', inspected.model?.modelId, 'gpt-4o-mini');
  eq('inspect 带 params.temperature', inspected.model?.params?.temperature, 0.7);
  check(
    'inspect 返回 IDENTITY.md 正文',
    typeof inspected.persona?.identity === 'string' &&
      inspected.persona.identity.includes('帕尔'),
    String(inspected.persona?.identity).slice(0, 40),
  );
  check(
    'inspect 返回 CONDUCT.md 正文',
    typeof inspected.persona?.conduct === 'string' && inspected.persona.conduct.length > 0,
    '',
  );
  check(
    'inspect 返回 SPEECH_STYLE.md 正文',
    typeof inspected.persona?.speechStyle === 'string' &&
      inspected.persona.speechStyle.includes('？'),
    '',
  );
  check(
    'inspect 返回 RELATIONSHIPS.md 正文',
    typeof inspected.persona?.relationships === 'string' &&
      inspected.persona.relationships.includes('老朋友'),
    '',
  );
  eq('inspect 的指纹与创建时一致', inspected.fingerprint, entity.fingerprint);

  // =========================================================================
  // 4 · entity.list 带 model（design §8.2）
  // =========================================================================
  console.log('\n=== 4 · entity.list 带 model 字段 ===');
  const listed = await kernel.request('entity.list', {});
  const row = listed.entities.find((e) => e.entityId === entityId);
  check('列表里能找到该实体', row !== undefined, `共 ${String(listed.entities.length)} 条`);
  eq('列表行的 providerId 正确', row?.model?.providerId, providerId);
  eq('列表行的 modelId 正确', row?.model?.modelId, 'gpt-4o-mini');

  // =========================================================================
  // 5 · V7：缺追问样本被拒，原因保留到 RPC
  // =========================================================================
  console.log('\n=== 5 · 缺追问样本 → 拒绝且原因可读（V7）===');
  let followup = null;
  try {
    await kernel.request('entity.create', {
      displayName: '缺追问实体',
      persona: PERSONA_NO_FOLLOWUP,
      model: { providerId, modelId: 'gpt-4o-mini' },
    });
  } catch (err) {
    followup = err;
  }
  check('缺追问样本 → 被拒', followup !== null, String(followup?.code));
  const followupData = followup?.detail?.rpcError?.data ?? followup?.detail?.data ?? null;
  eq('拒绝码是 PERSONA_CONTENT_EMPTY', followupData?.code, 'PERSONA_CONTENT_EMPTY');
  eq('reason 保留为 SPEECH_FOLLOWUP_MISSING', followupData?.reason, 'SPEECH_FOLLOWUP_MISSING');
  check(
    '错误消息说明了缺什么（可显示给用户）',
    String(followup?.detail?.rpcError?.message ?? '').includes('追问'),
    String(followup?.detail?.rpcError?.message ?? ''),
  );

  // =========================================================================
  // 6 · 重启后仍能查（不靠创建响应缓存）
  // =========================================================================
  console.log('\n=== 6 · 重启后 entity.inspect 仍可查 ===');
  await kernel.stop({ graceMs: 5_000 });
  kernel = null;

  // stop() 返回后子进程可能还在收尾，锁文件未必已经删掉。
  // 直接重启会撞 KERNEL_LOCKED（锁机制本身是对的，这里等它释放）。
  const lockPath = join(dataDir, 'kernel', 'kernel.lock');
  for (let i = 0; i < 100; i += 1) {
    let exists = true;
    try {
      await stat(lockPath);
    } catch {
      exists = false;
    }
    if (!exists) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  kernel = await bootKernel(dataDir);
  check('内核已重启（锁已释放并重新拿到）', kernel.isConnected());

  const afterRestart = await kernel.request('entity.inspect', { entityId });
  eq('重启后仍能查到同一实体', afterRestart.entityId, entityId);
  eq('重启后 providerId 仍在', afterRestart.model?.providerId, providerId);
  eq('重启后 modelId 仍在', afterRestart.model?.modelId, 'gpt-4o-mini');
  eq('重启后指纹不变（从磁盘重算一致）', afterRestart.fingerprint, entity.fingerprint);
  check(
    '重启后四个正文仍可读（不是缓存）',
    typeof afterRestart.persona?.identity === 'string' &&
      afterRestart.persona.identity.includes('帕尔') &&
      afterRestart.persona.relationships.includes('老朋友'),
    '',
  );
  check(
    '重启后列表仍列得出来',
    (await kernel.request('entity.list', {})).entities.some((e) => e.entityId === entityId),
  );

  summary('T6-实体闭环');
  exitCode = exitCodeForFailures();
} finally {
  if (kernel !== null) await kernel.stop({ graceMs: 5_000 }).catch(() => undefined);
  for (const dir of created) {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
  }
}

process.exit(exitCode);
