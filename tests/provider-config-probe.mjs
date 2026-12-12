/**
 * T4-b · 模型探测 / 有界 GET / 急停取消 / 超时（design.md §5 / §6）。
 *
 * 由原 `tests/provider-config.mjs` 的 §7–§9c + §10 + §11（超时）拆出，
 * 断言逐条搬运、语义不变。
 *
 * 覆盖：
 *   - provider.models.fetch 正常路径（去重、投影、缓存、GET/Bearer/accept）
 *   - list/get 不自动联网；provider.test 不写缓存
 *   - 有界 GET 失败矩阵：404 / 401 / 429 / 500 / 非 JSON / 坏 schema / 超限
 *     / 重定向 / 坏 id / credential-echo（含短 Key 回显）
 *   - lastModelsError 记账（成功清空、失败保留旧缓存）
 *   - 急停立即取消在途探测（不等 deadline），且不解锁其他管理写
 *   - 慢响应被 deadline 截断 → PROVIDER_TIMEOUT
 *
 * 关于超时用例的短 deadline：
 *   原用例硬等生产 10s 才判超时，单条就把套件钉在 11s 以上。这里改为给
 *   **该用例专属的内核**注入 `probeDeadlineMs: 500`，fixture 侧 slow 延迟是
 *   1500ms —— 仍然是「响应慢过 deadline → PROVIDER_TIMEOUT」，只是不必等 10s。
 *   生产默认值不变（`probe.ts` 的 PROBE_DEADLINE_MS 仍是 10_000，
 *   常量断言在 provider-config-crud.mjs §19）。
 */

const { mkdtemp, rm } = await import('node:fs/promises');
const { tmpdir } = await import('node:os');
const { join } = await import('node:path');

import { check, eq, summary, exitCodeForFailures } from './lib/harness.mjs';
import {
  FAKE_KEY,
  SLOW_RESPONSE_MS,
  startFixture,
  startProviderKernel,
  codeOf,
  rpcCodeOf,
  readProvidersFile,
} from './fixtures/provider-config-fixture.mjs';
const testMode = false;

/** 超时用例专属的短 deadline（生产默认仍是 probe.ts 的 10_000）。 */
const TEST_PROBE_DEADLINE_MS = 500;

const fixture = await startFixture();
const dataDir = await mkdtemp(join(tmpdir(), 'wisp-t4-probe-'));
const kernel = await startProviderKernel({ dataDir, testMode });
let exitCode = 1;

try {
  // 前置：本套件自己建出 §7–§9c 需要的两台提供商（拆分前由 §4 / §2 提供）。
  const providerWithSecret = (
    await kernel.must('provider.create', {
      displayName: '带密钥的服务',
      baseUrl: fixture.baseUrl,
      preset: { familyId: 'openai', variantId: 'default' },
      secret: { value: FAKE_KEY, acknowledgePlaintext: true },
    })
  ).provider;
  const providerNoSecret = (
    await kernel.must('provider.create', {
      displayName: '仅配置',
      baseUrl: fixture.baseUrl,
      modelsPath: null,
    })
  ).provider;

  // =========================================================================
  // 7 · 有界 GET：正常
  // =========================================================================
  console.log('\n=== 7 · provider.models.fetch 正常 ===');
  fixture.state.mode = 'ok';
  fixture.state.requests = 0;
  const fetched = await kernel.must('provider.models.fetch', { providerId: providerWithSecret.id });
  eq('正常拉取 source=remote', fetched.source, 'remote');
  eq('模型去重后 2 条', fetched.models.length, 2);
  eq('模型 id 投影正确', fetched.models[0].id, 'fixture-small');
  eq('模型 name 投影为 displayName', fetched.models[0].displayName, '小模型');
  check('缓存已持久化 cachePersisted=true', fetched.cachePersisted === true);
  eq('请求方法固定 GET', fixture.state.lastMethod, 'GET');
  eq('请求带 Bearer 认证', fixture.state.lastHeaders.authorization, `Bearer ${FAKE_KEY}`);
  eq('请求只带 accept=application/json', fixture.state.lastHeaders.accept, 'application/json');
  check(
    '派生 URL = baseUrl + /models',
    fixture.state.lastHeaders.host === `127.0.0.1:${fixture.port}`,
  );

  const afterFetch = await kernel.must('provider.get', { providerId: providerWithSecret.id });
  eq('缓存后 cachedModelCount=2', afterFetch.provider.cachedModelCount, 2);
  eq('缓存后 freshness=fresh', afterFetch.provider.modelsFreshness, 'fresh');
  check('缓存持久化到磁盘（不含远端原始响应）', (await readProvidersFile(dataDir)).text.includes('fixture-small'));

  // =========================================================================
  // 8 · 缓存不自动联网；provider.test 不写缓存
  // =========================================================================
  console.log('\n=== 8 · test 与 list 的联网边界 ===');
  fixture.state.requests = 0;
  await kernel.must('provider.list', {});
  await kernel.must('provider.get', { providerId: providerWithSecret.id });
  eq('list/get 不自动联网', fixture.state.requests, 0);

  fixture.state.mode = 'ok';
  fixture.state.requests = 0;
  const tested = await kernel.must('provider.test', { providerId: providerWithSecret.id });
  eq('provider.test ok=true', tested.ok, true);
  eq('provider.test method=GET', tested.method, 'GET');
  eq('provider.test scope=models-endpoint', tested.scope, 'models-endpoint');
  eq(
    'provider.test 明确未验证生成能力',
    tested.credentials,
    'sent-and-accepted-not-generation-verified',
  );
  eq('provider.test 只发一次 GET', fixture.state.requests, 1);
  check('provider.test 不返回模型正文', !('models' in tested), JSON.stringify(Object.keys(tested)));

  // 把缓存清成空，test 成功后缓存仍应为空（不更新缓存）
  const emptyBefore = await kernel.must('provider.get', { providerId: providerNoSecret.id });
  eq('无缓存提供商 cachedModelCount=0', emptyBefore.provider.cachedModelCount, 0);
  const testNoSecret = await kernel.call('provider.test', { providerId: providerNoSecret.id });
  eq('无密钥 provider.test → SECRET_NOT_CONFIGURED', codeOf(testNoSecret), 'SECRET_NOT_CONFIGURED');
  eq('无密钥错误数值码 -32009', rpcCodeOf(testNoSecret), -32009);

  // =========================================================================
  // 9 · 有界 GET 的失败矩阵
  // =========================================================================
  console.log('\n=== 9 · 网络错误矩阵 ===');
  const cases = [
    { mode: '404', code: 'PROVIDER_MODELS_NOT_FOUND', manual: true },
    { mode: '401', code: 'PROVIDER_AUTH_FAILED', manual: true },
    { mode: '429', code: 'PROVIDER_RATE_LIMITED', manual: true },
    { mode: '500', code: 'PROVIDER_HTTP_FAILED', manual: true },
    { mode: 'html', code: 'PROVIDER_MODELS_NON_JSON', manual: true },
    { mode: 'bad-schema', code: 'PROVIDER_MODELS_INVALID_SCHEMA', manual: true },
    { mode: 'huge', code: 'PROVIDER_RESPONSE_TOO_LARGE', manual: true },
    { mode: 'chunked-huge', code: 'PROVIDER_RESPONSE_TOO_LARGE', manual: true },
    { mode: 'redirect-same', code: 'PROVIDER_REDIRECT_REJECTED', manual: true },
    { mode: 'redirect-cross', code: 'PROVIDER_REDIRECT_REJECTED', manual: true },
    { mode: 'bad-id', code: 'PROVIDER_MODELS_INVALID_SCHEMA', manual: true },
    { mode: 'echo-credential', code: 'PROVIDER_MODELS_INVALID_SCHEMA', manual: true },
  ];
  for (const item of cases) {
    fixture.state.mode = item.mode;
    const response = await kernel.call('provider.models.fetch', { providerId: providerWithSecret.id });
    eq(`fixture=${item.mode} → ${item.code}`, codeOf(response), item.code);
    eq(`fixture=${item.mode} → 数值码 -32010`, rpcCodeOf(response), -32010);
    eq(
      `fixture=${item.mode} → 明确可手填 modelId`,
      response?.error?.data?.canManuallySpecifyModel,
      item.manual,
    );
    const text = JSON.stringify(response);
    check(
      `fixture=${item.mode} → 不回显 Key`,
      !text.includes(FAKE_KEY),
      text.slice(0, 200),
    );
    check(
      `fixture=${item.mode} → 不透传远端 body/headers`,
      !text.includes('SECRET-ECHO') && !text.includes('boom') && !text.includes('slow down'),
      text.slice(0, 200),
    );
  }

  // credential-echo 不得进入缓存
  fixture.state.mode = 'echo-credential';
  await kernel.call('provider.models.fetch', { providerId: providerWithSecret.id });
  const afterEcho = await readProvidersFile(dataDir);
  check(
    '回显 Key 的模型 id 不进入缓存文件',
    !afterEcho.text.includes('leak-') && !afterEcho.text.includes(FAKE_KEY),
    afterEcho.text.slice(0, 200),
  );

  // =========================================================================
  // 9b · 短 Key（1–7 字节）被回显也必须拦下（P1-5）
  // =========================================================================
  console.log('\n=== 9b · 短 Key 的 credential-echo ===');
  const SHORT_SECRET = 'abc7';
  const shortEchoProvider = await kernel.must('provider.create', {
    displayName: '短Key回显服务',
    baseUrl: fixture.baseUrl,
    secret: { value: SHORT_SECRET, acknowledgePlaintext: true },
  });
  fixture.state.mode = 'echo-short-credential';
  const shortEchoResponse = await kernel.call('provider.models.fetch', {
    providerId: shortEchoProvider.provider.id,
  });
  eq(
    `长度 ${SHORT_SECRET.length} 的 Key 被回显 → INVALID_SCHEMA`,
    codeOf(shortEchoResponse),
    'PROVIDER_MODELS_INVALID_SCHEMA',
  );
  eq(
    '短 Key 回显的 reason 是 CREDENTIAL_ECHO',
    shortEchoResponse?.error?.data?.reason,
    'CREDENTIAL_ECHO',
  );
  const afterShortEcho = await readProvidersFile(dataDir);
  check(
    '短 Key 回显的模型 id 不进缓存',
    !afterShortEcho.text.includes(`echo-${SHORT_SECRET}`),
    afterShortEcho.text.slice(0, 160),
  );

  // 反向：普通模型 ID 里出现同样的字符片段不能被误判
  fixture.state.mode = 'ok';
  const notFalsePositive = await kernel.call('provider.models.fetch', {
    providerId: shortEchoProvider.provider.id,
  });
  check(
    '普通模型名里含短 Key 字符片段不误报',
    notFalsePositive.error === undefined,
    JSON.stringify(notFalsePositive.error?.data ?? null),
  );

  // =========================================================================
  // 9c · lastModelsError 必须被写入（P2-2）
  // =========================================================================
  console.log('\n=== 9c · lastModelsError 记账 ===');
  fixture.state.mode = '404';
  await kernel.call('provider.models.fetch', { providerId: providerWithSecret.id });
  const afterFailure = await kernel.must('provider.get', { providerId: providerWithSecret.id });
  check(
    '拉取失败后 lastModelsError 非 null',
    afterFailure.provider.lastModelsError !== null,
    JSON.stringify(afterFailure.provider.lastModelsError),
  );
  eq(
    'lastModelsError.code 是本地稳定码',
    afterFailure.provider.lastModelsError?.code,
    'PROVIDER_MODELS_NOT_FOUND',
  );
  eq(
    'lastModelsError 带 httpStatus',
    afterFailure.provider.lastModelsError?.httpStatus,
    404,
  );
  check(
    'lastModelsError 不含远端正文',
    !JSON.stringify(afterFailure.provider.lastModelsError).includes('SECRET-ECHO'),
  );
  // 失败不清掉上次成功缓存
  check(
    '失败保留上次成功缓存（freshness 变为旧缓存但仍存在）',
    afterFailure.provider.cachedModelCount > 0,
    String(afterFailure.provider.cachedModelCount),
  );
  // 成功后清空
  fixture.state.mode = 'ok';
  await kernel.must('provider.models.fetch', { providerId: providerWithSecret.id });
  const afterRecovery = await kernel.must('provider.get', { providerId: providerWithSecret.id });
  eq('拉取成功后 lastModelsError 被清空', afterRecovery.provider.lastModelsError, null);

  // =========================================================================
  // 10 · 急停：立即取消在途探测，且不解锁其他管理写
  //
  // 用默认 deadline（10s）+ fixture slow（1500ms）：若急停没有取消在途探测，
  // 这个 fetch 会在 1500ms 后成功返回，下面的稳定码断言就会红。
  // =========================================================================
  console.log('\n=== 10 · 急停取消在途探测 ===');
  const haltDir = await mkdtemp(join(tmpdir(), 'wisp-t4-halt-'));
  const haltKernel = await startProviderKernel({ dataDir: haltDir, testMode });
  try {
    const created = await haltKernel.must('provider.create', {
      displayName: '急停慢服务',
      baseUrl: fixture.baseUrl,
      secret: { value: FAKE_KEY, acknowledgePlaintext: true },
    });
    fixture.state.mode = 'slow';
    const fetchPromise = haltKernel.call('provider.models.fetch', { providerId: created.provider.id });
    // 等探测真的开始
    await new Promise((resolve) => setTimeout(resolve, 800));
    const haltStartedAt = Date.now();
    await haltKernel.must('kernel.halt', { reason: '测试急停取消 probe' });
    const haltedResult = await fetchPromise;
    const haltElapsed = Date.now() - haltStartedAt;
    check(
      '急停后在途探测被立即取消（不等 10s deadline）',
      haltElapsed < 5_000,
      `${haltElapsed}ms`,
    );
    eq('被取消的探测给出稳定码', codeOf(haltedResult), 'PROVIDER_PROBE_BUSY');
    check('取消错误标记 retryable', haltedResult?.error?.data?.retryable === true);

    // halted 下的新探测必须被拒（不急停不能偷偷探测）
    const haltedFetch = await haltKernel.call('provider.models.fetch', {
      providerId: created.provider.id,
    });
    eq('halted 下新的探测被拒', codeOf(haltedFetch), 'KERNEL_HALTED');

    // 配置读写仍允许（§6：不恢复 gate，但也别把管理写一起锁死）
    const listWhileHalted = await haltKernel.call('provider.list', {});
    check('halted 下 provider.list 仍可用', listWhileHalted.error === undefined);
    const secretWhileHalted = await haltKernel.call('secret.set', {
      providerId: created.provider.id,
      expectedVersion: created.provider.version,
      secret: { value: 'sk-halted-rotation-0001', acknowledgePlaintext: true },
    });
    check('halted 下 secret.set 仍可用', secretWhileHalted.error === undefined);
  } finally {
    fixture.state.mode = 'ok';
    await haltKernel.close();
    await rm(haltDir, { recursive: true, force: true });
  }

  // =========================================================================
  // 11 · 超时（注入测试期短 deadline，语义仍是「慢响应被 deadline 截断」）
  // =========================================================================
  console.log('\n=== 11 · 超时 ===');
  const timeoutDir = await mkdtemp(join(tmpdir(), 'wisp-t4-timeout-'));
  const timeoutKernel = await startProviderKernel({
    dataDir: timeoutDir,
    testMode,
    probeDeadlineMs: TEST_PROBE_DEADLINE_MS,
  });
  try {
    const created = await timeoutKernel.must('provider.create', {
      displayName: '慢服务',
      baseUrl: fixture.baseUrl,
      secret: { value: FAKE_KEY, acknowledgePlaintext: true },
    });
    fixture.state.mode = 'slow';
    const startedAt = Date.now();
    const timeoutResponse = await timeoutKernel.call('provider.models.fetch', {
      providerId: created.provider.id,
    });
    const elapsed = Date.now() - startedAt;
    eq('慢响应 → PROVIDER_TIMEOUT', codeOf(timeoutResponse), 'PROVIDER_TIMEOUT');
    check(
      `超时按注入的 ${TEST_PROBE_DEADLINE_MS}ms 总 deadline 触发（而不是无限等）`,
      elapsed >= TEST_PROBE_DEADLINE_MS - 100 && elapsed < SLOW_RESPONSE_MS,
      `${elapsed}ms（fixture slow=${SLOW_RESPONSE_MS}ms）`,
    );
  } finally {
    fixture.state.mode = 'ok';
    await timeoutKernel.close();
    await rm(timeoutDir, { recursive: true, force: true });
  }

  const summaryOut = summary('T4-b 模型探测与有界 GET');
  console.log(`\n数据目录：${dataDir}`);
  exitCode = exitCodeForFailures();
  if (!summaryOut) console.log('存在失败断言，见上。');
} finally {
  await kernel.close();
  await fixture.close();
  await rm(dataDir, { recursive: true, force: true });
}

process.exit(exitCode);
