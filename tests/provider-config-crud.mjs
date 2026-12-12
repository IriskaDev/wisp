/**
 * T4-a · 提供商配置契约 / DTO / 掩码 / 去密 / 地址与路径派生（design.md §4 / §5）。
 *
 * 由原 `tests/provider-config.mjs` 拆分而来，断言逐条搬运、语义不变。
 * 分区依据是**实测成本均衡**（每次带密钥写盘约 1s 的 ACL 校验是主要成本），
 * 详见三个套件文件头的「分工」注释。
 *
 * 本套件覆盖（原章节号 → 断言数）：
 *   §1  预设表                        11
 *   §1b provider.get 可被投影消费        3
 *   §1c 旧 preset variantId 迁移        5
 *   §2  无密钥 create + DTO           10
 *   §3  Key 校验（5 类 × 4 + 2）        22
 *   §4  带密钥 create + 落盘证据        10
 *   §5  短 Key 掩码                     2
 *   §6  名称/版本冲突                    6
 *   §11 地址校验（非 loopback 明文等）    12
 *   §12c-2 / 12c-2b 基址 → /v1 折叠规则   2 / 2
 *   §12c-3 Anthropic 响应形状            5
 *   §15 provider.list query             5
 *   §16 参数白名单                       3
 *   §17 非法 JSON 不回显                 4
 *   §18 方法可达性                       1
 *   §19 生产默认 PROBE_DEADLINE_MS      1（新增常量断言）
 */

import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// §19 用：生产默认探测截止时间的常量必须仍可从 dist 读到
import * as probeModule from '../dist/provider-config/probe.js';
import { check, eq, summary, exitCodeForFailures } from './lib/harness.mjs';
import {
  FAKE_KEY,
  SHORT_KEY,
  startFixture,
  startProviderKernel,
  codeOf,
  rpcCodeOf,
  readProvidersFile,
  openRawSocket,
  sendRawAndAwaitReply,
} from './fixtures/provider-config-fixture.mjs';

const testMode = false;

const fixture = await startFixture();
const dataDir = await mkdtemp(join(tmpdir(), 'wisp-t4-crud-'));
const kernel = await startProviderKernel({ dataDir, testMode });
let exitCode = 1;

try {
  // =========================================================================
  // 1 · 预设
  // =========================================================================
  console.log('=== 1 · provider.presets.list ===');
  const presets = await kernel.must('provider.presets.list', {});
  check(
    '预设覆盖主流供应商（≥12 个家族）',
    presets.families.length >= 12,
    `实际 ${presets.families.length}：${presets.families.map((f) => f.familyId).join(',')}`,
  );
  // 用户明确要求带上的几家，逐个点名 —— 只断言"数量够"会让漏掉某一家也能过
  const requiredFamilies = [
    'deepseek',
    'openai',
    'openrouter',
    'gemini',
    'moonshot',
    'zhipu',
    'dashscope',
    'siliconflow',
    'ark',
    'hunyuan',
    'minimax',
    'baichuan',
  ];
  const missing = requiredFamilies.filter(
    (id) => !presets.families.some((f) => f.familyId === id),
  );
  check(
    '点名要求的主流供应商全部在预设里',
    missing.length === 0,
    missing.length === 0 ? '无缺失' : `缺：${missing.join(',')}`,
  );

  const dashscope = presets.families.find((f) => f.familyId === 'dashscope');
  check(
    '同一家族的地区/协议合并在 variants 里（不复制供应商行）',
    dashscope !== undefined && dashscope.variants.length >= 2,
    JSON.stringify(dashscope?.variants?.map((v) => v.variantId)),
  );
  check(
    '预设别名含中文与域名（供搜索）',
    dashscope.aliases.some((a) => a.includes('阿里云')) &&
      dashscope.aliases.some((a) => a.includes('dashscope.aliyuncs.com')),
    JSON.stringify(dashscope.aliases),
  );

  // 每个变体必须能直接填进「基址」框：有 baseUrl 且是合法 URL
  const badBaseUrl = [];
  for (const family of presets.families) {
    for (const variant of family.variants) {
      try {
        new URL(variant.baseUrl);
      } catch {
        badBaseUrl.push(`${family.familyId}/${variant.variantId}=${variant.baseUrl}`);
      }
    }
  }
  eq('所有预设的基址都是合法 URL', badBaseUrl.join(' | ') || '全部合法', '全部合法');

  // 选中预设要能顺手把「名称」也填好，所以每个变体都得有 suggestedName
  const noName = [];
  for (const family of presets.families) {
    for (const variant of family.variants) {
      if (typeof variant.suggestedName !== 'string' || variant.suggestedName.trim() === '') {
        noName.push(`${family.familyId}/${variant.variantId}`);
      }
    }
  }
  eq('所有预设都带预填名称', noName.join(',') || '全部具备', '全部具备');

  // DeepSeek 是用户点名要的，断言它填出来的就是官方地址
  // 官方文档：base_url (OpenAI) = https://api.deepseek.com（**不带 /v1**）
  const deepseek = presets.families.find((f) => f.familyId === 'deepseek');
  eq(
    'DeepSeek 的 OpenAI 基址是官方写法（不带 /v1）',
    deepseek?.variants?.find((v) => v.protocol === 'openai-compatible')?.baseUrl,
    'https://api.deepseek.com',
  );
  eq(
    'DeepSeek 另有 Anthropic 协议变体',
    deepseek?.variants?.find((v) => v.protocol === 'anthropic-messages')?.baseUrl,
    'https://api.deepseek.com/anthropic',
  );

  // 同时支持两套协议的厂商，两个变体都要在
  const dualProtocol = ['deepseek', 'moonshot', 'zhipu', 'hunyuan', 'minimax', 'dashscope'];
  const missingAnthropic = dualProtocol.filter((id) => {
    const fam = presets.families.find((f) => f.familyId === id);
    return fam === undefined || !fam.variants.some((v) => v.protocol === 'anthropic-messages');
  });
  eq(
    '同时支持两套协议的厂商都提供了 Anthropic 变体',
    missingAnthropic.join(',') || '全部具备',
    '全部具备',
  );

  // 变体的 variantId 不能重名（同家族内），否则界面 value 会撞
  const dupVariant = [];
  for (const family of presets.families) {
    const seen = new Set();
    for (const v of family.variants) {
      if (seen.has(v.variantId)) dupVariant.push(`${family.familyId}/${v.variantId}`);
      seen.add(v.variantId);
    }
  }
  eq('同一家族内 variantId 不重复', dupVariant.join(',') || '无重复', '无重复');

  const presetExtraField = await kernel.call('provider.presets.list', { extra: 1 });
  eq('预设方法拒绝未知字段', codeOf(presetExtraField), 'INVALID_PARAMS');

  // -------------------------------------------------------------------------
  // 1b · provider.get 必须能被投影层吃下（点「编辑」时走的就是这条）
  //
  // 这里锁死一个已真实发生过的缺陷：main.ts 把控制面的 {provider:{...}}
  // 信封整个传给 projectProviderView，投影按 provider.id 取值取不到，
  // 报 DESKTOP_PROTOCOL_ERROR，界面上点「编辑」必崩、表单打不开。
  // -------------------------------------------------------------------------
  console.log('\n=== 1b · provider.get 的返回可被详情投影消费 ===');
  {
    const created = await kernel.must('provider.create', {
      displayName: '投影取信封测试',
      baseUrl: 'https://api.example.invalid/v1',
    });
    const id = created.provider.id;
    const gotten = await kernel.must('provider.get', { providerId: id });
    check('控制面返回带 provider 信封', typeof gotten.provider === 'object', Object.keys(gotten).join(','));

    const { projectProviderView } = await import('../dist/desktop/projection.js');
    // 正确用法：剥掉信封取里面那一层
    let okInner = true;
    let innerErr = '';
    try {
      projectProviderView(gotten.provider, 'provider.get');
    } catch (err) {
      okInner = false;
      innerErr = err instanceof Error ? err.message : String(err);
    }
    check('传信封内部对象能投影成功', okInner, innerErr);

    // 反证：直接把信封传进去必须失败 —— 证明这个断言不是恒真
    let envelopeFails = false;
    try {
      projectProviderView(gotten, 'provider.get');
    } catch {
      envelopeFails = true;
    }
    check(
      '反证：直接传整个信封会被投影拒绝（说明断言有判别力）',
      envelopeFails,
      '信封也被接受了，说明投影没有真正做字段校验',
    );
  }

  // -------------------------------------------------------------------------
  // 1c · 旧 variantId 必须能迁移到当前表里的合法 ID
  //
  // 改预设表的 variantId 会让已保存的 {familyId, variantId} 指向不存在的变体；
  // 读取时如果直接 null，上层就报数据不合契约。
  // -------------------------------------------------------------------------
  console.log('\n=== 1c · 旧预设变体 ID 的兼容 ===');
  {
    const { migratePresetBinding, findPresetVariant } = await import(
      '../dist/provider-config/presets.js'
    );
    eq(
      'deepseek/default 迁移到 deepseek/openai',
      migratePresetBinding('deepseek', 'default').variantId,
      'openai',
    );
    eq(
      'moonshot/cn 迁移到 moonshot/cn-openai',
      migratePresetBinding('moonshot', 'cn').variantId,
      'cn-openai',
    );
    eq(
      '未登记的组合原样返回',
      migratePresetBinding('openai', 'default').variantId,
      'default',
    );
    // findPresetVariant 必须能吃下旧 ID
    const found = findPresetVariant('deepseek', 'default');
    check('旧 ID 也能查到变体（不再是 null）', found !== null, found === null ? 'null' : found.variant.variantId);
    check(
      '反证：完全不存在的变体仍然返回 null',
      findPresetVariant('deepseek', 'no-such-variant') === null,
      '不存在的变体被接受了',
    );
  }

  // =========================================================================
  // 2 · 未配密钥即可创建配置型提供商
  // =========================================================================
  console.log('\n=== 2 · provider.create（无密钥）===');
  const createdNoSecret = await kernel.must('provider.create', {
    displayName: '  仅配置  ',
    baseUrl: `${fixture.baseUrl}/`,
    modelsPath: null,
  });
  const providerNoSecret = createdNoSecret.provider;
  check('create 返回 changed=true', createdNoSecret.changed === true);
  eq('displayName 被 trim 保留显示文本', providerNoSecret.displayName, '仅配置');
  eq(
    'baseUrl 末尾斜杠被规范化去掉',
    providerNoSecret.baseUrl,
    fixture.baseUrl,
  );
  eq('未配密钥 configured=false', providerNoSecret.secret.configured, false);
  eq('未配密钥 mask=null', providerNoSecret.secret.mask, null);
  eq('storage 标记为 plain-restricted', providerNoSecret.secret.storage, 'plain-restricted');
  eq('新提供商 version=1', providerNoSecret.version, 1);
  check('DTO 不含 secretRef', !('secretRef' in providerNoSecret), JSON.stringify(Object.keys(providerNoSecret)));
  check('DTO 不含 value/apiKey/token', !('value' in providerNoSecret.secret) && !('apiKey' in providerNoSecret));
  check('新提供商 id 形如 p-<uuid>', /^p-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(providerNoSecret.id), providerNoSecret.id);

  // =========================================================================
  // 3 · Key 校验：四类拒绝 + 不回显
  // =========================================================================
  console.log('\n=== 3 · Key 校验 ===');
  const keyCases = [
    { name: '空 Key', value: '', reason: 'EMPTY' },
    { name: '超长 Key', value: 'a'.repeat(4097), reason: 'TOO_LARGE' },
    { name: '非 ASCII Key', value: 'sk-密钥abcd', reason: 'NON_ASCII' },
    { name: '含空格 Key', value: 'sk-abc def', reason: 'WHITESPACE_OR_CONTROL' },
    { name: '含换行 Key', value: 'sk-abc\ndef', reason: 'WHITESPACE_OR_CONTROL' },
  ];
  for (const item of keyCases) {
    const response = await kernel.call('provider.create', {
      displayName: `密钥用例-${item.reason}-${item.value.length}`,
      baseUrl: fixture.baseUrl,
      secret: { value: item.value, acknowledgePlaintext: true },
    });
    eq(`Key 拒绝 ${item.name} → SECRET_INVALID`, codeOf(response), 'SECRET_INVALID');
    eq(`Key 拒绝 ${item.name} → reason=${item.reason}`, response?.error?.data?.reason, item.reason);
    eq(`Key 拒绝 ${item.name} → 数值码 -32602`, rpcCodeOf(response), -32602);
    const text = JSON.stringify(response);
    check(
      `Key 拒绝 ${item.name} → 拒绝值不回显`,
      item.value === '' || !text.includes(item.value),
      text.slice(0, 200),
    );
  }

  const unacked = await kernel.call('provider.create', {
    displayName: '未确认',
    baseUrl: fixture.baseUrl,
    secret: { value: FAKE_KEY, acknowledgePlaintext: false },
  });
  eq('未确认明文存储 → SECRET_ACK_REQUIRED', codeOf(unacked), 'SECRET_ACK_REQUIRED');

  const unknownSecretField = await kernel.call('provider.create', {
    displayName: '秘密多字段',
    baseUrl: fixture.baseUrl,
    secret: { value: FAKE_KEY, acknowledgePlaintext: true, extra: 1 },
  });
  eq('secret 含未知字段被拒', codeOf(unknownSecretField), 'SECRET_INVALID');

  // =========================================================================
  // 4 · 带密钥创建：落盘只有 secretRef、Key 不出现
  // =========================================================================
  console.log('\n=== 4 · 带密钥创建与磁盘证据 ===');
  const withSecret = await kernel.must('provider.create', {
    displayName: '带密钥的服务',
    baseUrl: fixture.baseUrl,
    preset: { familyId: 'openai', variantId: 'default' },
    secret: { value: FAKE_KEY, acknowledgePlaintext: true },
  });
  const providerWithSecret = withSecret.provider;
  eq('已配密钥 configured=true', providerWithSecret.secret.configured, true);
  eq('长 Key 掩码 = 8 星 + 后 4 位', providerWithSecret.secret.mask, `********${FAKE_KEY.slice(-4)}`);
  eq('掩码不得包含长度信息', providerWithSecret.secret.mask.length, 12);
  check(
    '掩码不得泄露前缀',
    !providerWithSecret.secret.mask.includes(FAKE_KEY.slice(0, 8)),
    providerWithSecret.secret.mask,
  );
  eq('preset 被接受', providerWithSecret.preset?.familyId, 'openai');

  const disk = await readProvidersFile(dataDir);
  check(
    'providers.json 里绝不出现 Key 本体',
    !disk.text.includes(FAKE_KEY) && !disk.text.includes(FAKE_KEY.slice(-12)),
    disk.text.slice(0, 400),
  );
  const onDisk = disk.json.providers.find((p) => p.id === providerWithSecret.id);
  check(
    'providers.json 只存 secretRef',
    typeof onDisk.secretRef === 'string' && onDisk.secretRef.startsWith('secret:'),
    JSON.stringify(onDisk.secretRef),
  );
  check(
    '磁盘记录没有 value/apiKey 字段',
    !('value' in onDisk) && !('apiKey' in onDisk) && !('key' in onDisk),
    JSON.stringify(Object.keys(onDisk)),
  );

  const secretsText = await readFile(join(dataDir, 'kernel', 'secrets.json'), 'utf8');
  check('secrets.json 确实写了 Key（受限文件）', secretsText.includes(FAKE_KEY));
  check(
    'secrets.json 有未加密明示确认时间',
    typeof JSON.parse(secretsText).secrets[onDisk.secretRef].acknowledgedPlaintextAtMs === 'number',
  );

  // =========================================================================
  // 5 · 短 Key 掩码不可完整泄露
  // =========================================================================
  console.log('\n=== 5 · 短 Key 掩码 ===');
  const shortKeyProvider = await kernel.must('provider.create', {
    displayName: '短密钥服务',
    baseUrl: fixture.baseUrl,
    secret: { value: SHORT_KEY, acknowledgePlaintext: true },
  });
  eq('≤8 位 Key 掩码固定 8 个星号', shortKeyProvider.provider.secret.mask, '********');
  check(
    '短 Key 不得因为掩码策略完整泄露',
    !shortKeyProvider.provider.secret.mask.includes(SHORT_KEY.slice(-4)),
    shortKeyProvider.provider.secret.mask,
  );

  // =========================================================================
  // 6 · 名称冲突 / 版本冲突
  // =========================================================================
  console.log('\n=== 6 · 冲突 ===');
  const dupCreate = await kernel.call('provider.create', {
    displayName: '仅配置',
    baseUrl: fixture.baseUrl,
  });
  eq('同名 create → PROVIDER_NAME_CONFLICT', codeOf(dupCreate), 'PROVIDER_NAME_CONFLICT');
  eq('同名冲突给数值码 -32008', rpcCodeOf(dupCreate), -32008);
  check('同名冲突给出 conflictingProviderId', typeof dupCreate?.error?.data?.conflictingProviderId === 'string');

  const dupNormalized = await kernel.call('provider.create', {
    displayName: '  仅配置  ',
    baseUrl: fixture.baseUrl,
  });
  eq('trim+NFKC 后同名也算冲突', codeOf(dupNormalized), 'PROVIDER_NAME_CONFLICT');

  const staleUpdate = await kernel.call('provider.update', {
    providerId: providerNoSecret.id,
    expectedVersion: 99,
    patch: { displayName: '改名' },
  });
  eq('版本冲突 → PROVIDER_VERSION_CONFLICT', codeOf(staleUpdate), 'PROVIDER_VERSION_CONFLICT');
  eq('版本冲突给出 currentVersion', staleUpdate?.error?.data?.currentVersion, 1);

  // =========================================================================
  // 11 · 地址校验：非 loopback 明文 / localhost / 凭据 / query / 穿越路径 / 不可达
  // =========================================================================
  console.log('\n=== 11 · 地址校验 ===');
  const plainRemote = await kernel.call('provider.create', {
    displayName: '明文远程',
    baseUrl: 'http://api.example.invalid/v1',
  });
  eq('非 loopback 的明文 http 被拒', codeOf(plainRemote), 'INVALID_PARAMS');
  eq('明文远程拒绝 reason=URL_PLAINTEXT', plainRemote?.error?.data?.reason, 'URL_PLAINTEXT');

  // B2-P1-7：localhost 是主机名而非回环字面量，不能因此放行明文
  const localhostPlain = await kernel.call('provider.create', {
    displayName: 'localhost 明文',
    baseUrl: 'http://localhost:8080/v1',
  });
  eq('localhost 的明文 http 被拒', codeOf(localhostPlain), 'INVALID_PARAMS');
  eq('localhost 拒绝原因同样是 URL_PLAINTEXT', localhostPlain?.error?.data?.reason, 'URL_PLAINTEXT');
  check(
    'localhost 的拒绝信息说明了改用 127.0.0.1',
    String(localhostPlain?.error?.message ?? '').includes('127.0.0.1'),
    String(localhostPlain?.error?.message ?? ''),
  );

  // 反向：localhost 走 https 是允许的（只是不能明文）
  const localhostHttps = await kernel.call('provider.create', {
    displayName: 'localhost https',
    baseUrl: 'https://localhost:8443/v1',
  });
  check(
    'localhost 的 https 基址被接受',
    localhostHttps.error === undefined,
    JSON.stringify(localhostHttps.error?.data ?? null),
  );

  // 反向：127.0.0.1 明文被接受
  const loopbackOk = await kernel.call('provider.create', {
    displayName: '回环字面量',
    baseUrl: 'http://127.0.0.1:11434/v1',
  });
  check('127.0.0.1 明文被接受', loopbackOk.error === undefined, JSON.stringify(loopbackOk.error?.data ?? null));

  const withCreds = await kernel.call('provider.create', {
    displayName: '带凭据地址',
    baseUrl: 'https://user:pw@api.example.invalid/v1',
  });
  eq('URL 含用户密码被拒', codeOf(withCreds), 'INVALID_PARAMS');

  const withQuery = await kernel.call('provider.create', {
    displayName: '带 query 地址',
    baseUrl: 'https://api.example.invalid/v1?x=1',
  });
  eq('URL 含 query 被拒', codeOf(withQuery), 'INVALID_PARAMS');

  const badPath = await kernel.call('provider.create', {
    displayName: '穿越路径',
    modelsPath: '/v1/../etc/models',
    baseUrl: 'https://api.example.invalid/v1',
  });
  eq('modelsPath 含 .. 穿越被拒', codeOf(badPath), 'INVALID_PARAMS');

  const crossOriginPath = await kernel.call('provider.create', {
    displayName: '跨源路径',
    modelsPath: '//other.invalid/models',
    baseUrl: 'https://api.example.invalid/v1',
  });
  eq('modelsPath 协议相对被拒', codeOf(crossOriginPath), 'INVALID_PARAMS');

  // 不可达：端口 1 必然被拒。断言只关心稳定码归因，与 HTTP 语义无关。
  const unreachable = await kernel.must('provider.create', {
    displayName: '不可达服务',
    baseUrl: 'http://127.0.0.1:1/v1',
    secret: { value: FAKE_KEY, acknowledgePlaintext: true },
  });
  const netFail = await kernel.call('provider.models.fetch', {
    providerId: unreachable.provider.id,
  });
  eq('连接被拒 → PROVIDER_NETWORK_FAILED', codeOf(netFail), 'PROVIDER_NETWORK_FAILED');

  // =========================================================================
  // 15 · list 的 query 过滤（中文名 / 域名 / 别名）
  //
  // ⚠️ 原文件里「改名后的服务」这个名字是 §12 改名的副作用。本套件不跑 §12，
  // 因此先显式改名，把 §15 依赖的前提补齐 —— 否则中文名搜索会红在
  // 一个与搜索逻辑无关的地方。该 update 本身不计断言。
  // =========================================================================
  console.log('\n=== 15 · provider.list query ===');
  const beforeRenameForSearch = await kernel.must('provider.get', {
    providerId: providerWithSecret.id,
  });
  await kernel.must('provider.update', {
    providerId: providerWithSecret.id,
    expectedVersion: beforeRenameForSearch.provider.version,
    patch: { displayName: '改名后的服务' },
  });
  const chineseQuery = await kernel.must('provider.list', { query: '改名后的服务' });
  check('中文名可搜到', chineseQuery.providers.some((p) => p.id === providerWithSecret.id));
  const partialQuery = await kernel.must('provider.list', { query: '仅配置' });
  check('中文部分匹配可搜到', partialQuery.providers.some((p) => p.id === providerNoSecret.id));
  const domainQuery = await kernel.must('provider.list', { query: '127.0.0.1' });
  check('域名可搜到', domainQuery.providers.length >= 1);
  const aliasQuery = await kernel.must('provider.list', { query: 'depth-seek-nothing' });
  eq('无匹配返回空列表', aliasQuery.providers.length, 0);
  const longQuery = await kernel.call('provider.list', { query: 'x'.repeat(200) });
  eq('query 超 128 code points 被拒', codeOf(longQuery), 'INVALID_PARAMS');

  // =========================================================================
  // 16 · 未知参数不得注入密钥字段
  // =========================================================================
  console.log('\n=== 16 · 参数白名单 ===');
  const injected = await kernel.call('provider.get', {
    providerId: providerWithSecret.id,
    secret: { value: FAKE_KEY },
  });
  eq('provider.get 拒绝额外字段', codeOf(injected), 'INVALID_PARAMS');
  eq('拒绝时 reason=UNKNOWN_FIELD', injected?.error?.data?.reason, 'UNKNOWN_FIELD');

  const injectedList = await kernel.call('provider.list', { apiKey: FAKE_KEY });
  eq('provider.list 拒绝未知字段', codeOf(injectedList), 'INVALID_PARAMS');

  // =========================================================================
  // 17 · 非法 JSON 请求不回显输入片段
  //
  // 走真实 WebSocket：JSON 解析与固定文案都在 control/server.ts 里。
  // =========================================================================
  console.log('\n=== 17 · 非法 JSON 不回声 ===');
  const directWs = await openRawSocket({ address: kernel.address, token: kernel.token });
  const invalidJsonReply = await sendRawAndAwaitReply(
    directWs,
    `{"method":"kernel.status", broken ${FAKE_KEY}`,
  );
  eq('非法 JSON 返回 -32600', invalidJsonReply?.error?.code, -32600);
  eq('非法 JSON 固定文案', invalidJsonReply?.error?.message, '请求不是合法 JSON');
  check(
    '非法 JSON 不回显输入片段（含 Key）',
    !JSON.stringify(invalidJsonReply).includes(FAKE_KEY),
    JSON.stringify(invalidJsonReply).slice(0, 200),
  );
  check(
    '非法 JSON 不回显 SyntaxError 片段',
    !JSON.stringify(invalidJsonReply).includes('Unexpected'),
    JSON.stringify(invalidJsonReply).slice(0, 200),
  );
  directWs.close();

  // =========================================================================
  // 18 · 角色负例：非 control 拿不到 provider 方法（由 CLI 侧已有测试覆盖 ws 鉴权，
  //       这里确认方法确实在 control 分发里，而不是被悄悄做成公开 HTTP）
  // =========================================================================
  console.log('\n=== 18 · 方法可达性 ===');
  const unknown = await kernel.call('provider.raw', {});
  eq('未知 provider 方法 → METHOD_NOT_FOUND', codeOf(unknown), 'METHOD_NOT_FOUND');

  // =========================================================================
  // 12c-2 / 12c-2b · 基址 → /v1 的折叠规则
  //
  // 与 §12c 的「鉴权头」部分是同一节的两半：鉴权头在
  // provider-config-probe.mjs 里，路径派生留在本套件（都属于「基址怎么拼」）。
  // =========================================================================
  console.log('\n=== 12c-2 / 12c-2b · 基址不可 /v1 结尾时的折叠 ===');
  // ⚠️ 必须用**真正不以 /v1 结尾**的基址。早先用
  // `fixture.baseUrl.replace(/\/v1$/,'')` 推导，foo 掉后拼回来又是 `/v1/models`，
  // 两条断言的期望值变成同一个 —— 那把折叠规则写成「无脑加 /v1」时，这条仍绿。
  // 现在直接用 origin（无路径），与 `…/v1` 形态构成真正的正反对照。
  const originUrl = new URL(fixture.baseUrl).origin;
  const rootProbe = await kernel.must('provider.create', {
    displayName: 'V23根基址anthropic提供商',
    baseUrl: originUrl,
    protocol: 'anthropic-messages',
    secret: { value: FAKE_KEY, acknowledgePlaintext: true },
  });
  await kernel.must('provider.models.fetch', { providerId: rootProbe.provider.id });
  eq(
    'anthropic-messages 在无路径基址上补 /v1/models（而非 /models）',
    fixture.state.lastUrl,
    '/v1/models',
  );
  const cleanupRoot = await kernel.call('provider.delete', {
    providerId: rootProbe.provider.id,
    expectedVersion: rootProbe.provider.version,
  });
  eq('12c-2 收尾：删除根基址服务商成功', codeOf(cleanupRoot), null);

  // 12c-2b：presets 里 anthropic 变体的真实形态 —— `…/anthropic`（无 /v1）。
  // 这是本功能的主要用户路径，必须单独钉住：若把折叠规则改成「只在根路径补
  // /v1」，presets 会全挂而上面两条仍绿。
  const anthropicStyleUrl = `${originUrl}/anthropic`;
  const presetStyleProbe = await kernel.must('provider.create', {
    displayName: 'V23 anthropic路径提供商',
    baseUrl: anthropicStyleUrl,
    protocol: 'anthropic-messages',
    secret: { value: FAKE_KEY, acknowledgePlaintext: true },
  });
  await kernel.must('provider.models.fetch', { providerId: presetStyleProbe.provider.id });
  eq(
    'anthropic-messages 在 …/anthropic 基址上打 …/anthropic/v1/models（presets 真实形态）',
    fixture.state.lastUrl,
    '/anthropic/v1/models',
  );
  const cleanupPresetStyle = await kernel.call('provider.delete', {
    providerId: presetStyleProbe.provider.id,
    expectedVersion: presetStyleProbe.provider.version,
  });
  eq('12c-2b 收尾：删除 anthropic 路径服务商成功', codeOf(cleanupPresetStyle), null);

  // =========================================================================
  // 12c-3 · Anthropic 形状的响应（display_name 而非 name）必须能解析
  // =========================================================================
  console.log('\n=== 12c-3 · Anthropic 响应形状 ===');
  fixture.state.mode = 'anthropic-shape';
  try {
    const shapeProbe = await kernel.must('provider.create', {
      displayName: 'V23 Anthropic形状提供商',
      baseUrl: fixture.baseUrl,
      protocol: 'anthropic-messages',
      secret: { value: FAKE_KEY, acknowledgePlaintext: true },
    });
    const shapeResult = await kernel.must('provider.models.fetch', {
      providerId: shapeProbe.provider.id,
    });
    const shapeModels = shapeResult.models ?? [];
    eq('Anthropic 形状能解析出三个模型', shapeModels.length, 3);
    const byIdOf = (id) => shapeModels.find((m) => m.id === id) ?? null;
    eq(
      'Anthropic 形状的 display_name 被读成展示名',
      byIdOf('claude-sonnet-4-5')?.displayName,
      'Claude Sonnet 4.5',
    );
    // name 为 null 时必须回退到 display_name（`== null` 判据的专门覆盖；
    // 若简化回 `=== undefined`，这条会红）
    eq(
      'name 为 null 时回退到 display_name',
      byIdOf('claude-opus-4-1')?.displayName,
      'Claude Opus 4.1',
    );
    // 两者都有时 name 优先（与 probe.ts 头注释约定一致）
    eq(
      'name 与 display_name 同时存在时 name 优先',
      byIdOf('claude-haiku-4-5')?.displayName,
      'Haiku 别名',
    );
    const cleanupShape = await kernel.call('provider.delete', {
      providerId: shapeProbe.provider.id,
      expectedVersion: shapeProbe.provider.version,
    });
    eq('12c-3 收尾：删除形状服务商成功', codeOf(cleanupShape), null);
  } finally {
    fixture.state.mode = 'ok';
  }

  // =========================================================================
  // 19 · 生产默认探测截止时间未被改动（新增常量断言）
  //
  // 拆分后「慢响应必须被 deadline 截断」的用例改为注入短 probeDeadlineMs
  // （见 provider-config-probe.mjs §11）。这条断言是「短超时只在测试期生效、
  // 生产默认仍然是 10s」的唯一取证点。
  // =========================================================================
  console.log('\n=== 19 · 生产默认 PROBE_DEADLINE_MS 未被降低 ===');
  eq('生产默认探测截止必须仍是 10s', probeModule.PROBE_DEADLINE_MS, 10_000);

  const summaryOut = summary('T4-a 配置契约与地址派生');
  console.log(`\n数据目录：${dataDir}`);
  exitCode = exitCodeForFailures();
  if (!summaryOut) console.log('存在失败断言，见上。');
} finally {
  await kernel.close();
  await fixture.close();
  await rm(dataDir, { recursive: true, force: true });
}

process.exit(exitCode);
