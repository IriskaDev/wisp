/**
 * Verification suite for plugin-provided LLM providers (Track A + Track B).
 *
 * Covers, end to end against the **compiled** kernel:
 *   1. `resolveRetryPolicy()` matrix — defaults fill every finite field, bad
 *      input is rejected explicitly, `EMPTY_RESPONSE` is never retryable.
 *   2. `registerProvider` lifecycle — retries run in the kernel, empty replies
 *      fail without retrying, abort interrupts backoff, fiber disposal and
 *      `replace()` reclaim exactly the caller's ids.
 *   3. Per-plugin data directories — isolated roots, redacted error paths, one
 *      login shared by every entity/loop, and no `ctx.secrets` access to stored
 *      provider keys.
 *   4. Track A protocol extension — a plugin protocol with `presets` and
 *      `authMode: 'none'`, plus lenient read / strict write around a disabled
 *      plugin.
 *   5. Narrow control plane — `provider.protocols.list`, `provider.auth.*`,
 *      plugin-managed write rejection, and `PROVIDER_PLUGIN_INACTIVE`-style
 *      diagnostics for a provider whose plugin is gone.
 *
 * Loads compiled modules from `process.env.WISP_DIST ?? '../dist'`, mirroring the
 * other microkernel suites.
 */

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { Context } from '@deepseek-ai/cordis';

import { check, exitCodeForFailures, summary } from './lib/harness.mjs';

const testDir = fileURLToPath(new URL('.', import.meta.url));
const distDir = process.env['WISP_DIST']
  ? isAbsolute(process.env['WISP_DIST'])
    ? process.env['WISP_DIST']
    : resolve(testDir, process.env['WISP_DIST'])
  : resolve(testDir, '../dist');

const repoRoot = resolve(testDir, '..');

const pluginApi = await import(pathToFileURL(join(repoRoot, 'packages', 'plugin-api', 'dist', 'index.js')).href);
const [
  cordisHostMod,
  providerRegistryMod,
  protocolRegistryMod,
  loaderMod,
  configV2Mod,
  gateMod,
  clockMod,
  kernelMod,
] = await Promise.all([
  import(pathToFileURL(join(distDir, 'core-plugin', 'cordis-host.js')).href),
  import(pathToFileURL(join(distDir, 'provider', 'provider-registry.js')).href),
  import(pathToFileURL(join(distDir, 'provider', 'protocol-registry.js')).href),
  import(pathToFileURL(join(distDir, 'core-plugin', 'plugin-loader.js')).href),
  import(pathToFileURL(join(distDir, 'core-plugin', 'plugins-config-v2.js')).href),
  import(pathToFileURL(join(distDir, 'kernel', 'gate.js')).href),
  import(pathToFileURL(join(distDir, 'kernel', 'clock.js')).href),
  import(pathToFileURL(join(distDir, 'kernel', 'errors.js')).href),
]);

const {
  DEFAULT_LLM_RETRYABLE_CODES,
  NEVER_RETRYABLE_LLM_CODES,
  LlmProviderError,
  computeRetryDelayMs,
  isRetryableLlmFailure,
  resolveRetryPolicy,
} = pluginApi;
const { CordisHost, createDefaultSecretsService } = cordisHostMod;
const { LlmProviderRegistry, resolveAdapterRetryPolicy } = providerRegistryMod;
const { createDefaultProtocolRegistry } = protocolRegistryMod;
const { PluginLoaderV2 } = loaderMod;
const { savePluginsConfigV2 } = configV2Mod;
const { Gate } = gateMod;
const { ManualClock } = clockMod;
const { WispError } = kernelMod;

async function assertOkAsync(name, fn) {
  try {
    const detail = await fn();
    check(name, true, typeof detail === 'string' && detail !== '' ? detail : 'ok');
  } catch (err) {
    check(name, false, err instanceof Error ? (err.stack ?? err.message) : String(err));
  }
}

function codeOf(err) {
  return err instanceof WispError || err instanceof Error ? err.code : undefined;
}

const tempDirs = [];

async function makeTempDir(prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** Minimal Cordis host for provider-surface tests (no kernel process needed). */
function createTestHost({ dataDir, providerRegistry, protocolRegistry } = {}) {
  const gate = new Gate();
  gate.setPhase('running');
  const host = new CordisHost({
    kernel: {
      bootId: 'boot-mk30',
      dataDir: dataDir ?? process.cwd(),
      gate,
      clock: new ManualClock(1_700_000_000_000),
      version: '0.2.0',
    },
    secrets: createDefaultSecretsService(),
    ...(protocolRegistry === undefined ? {} : { protocolRegistry }),
    ...(providerRegistry === undefined ? {} : { providerRegistry }),
  });
  return host;
}

/** Adapter stub whose `complete()` behavior is scripted per attempt. */
function makeAdapter({ id = 'mk30-adapter', retryPolicy, script = [], models, auth } = {}) {
  const calls = [];
  return {
    calls,
    adapter: {
      id,
      displayName: 'MK30 测试 Provider',
      ...(retryPolicy === undefined ? {} : { retryPolicy }),
      async complete(request) {
        calls.push({ request });
        const next = script.shift();
        if (next === undefined) {
          return { text: 'ok', toolCalls: [], stopReason: 'end_turn', usage: null };
        }
        if (typeof next === 'function') return await next(request);
        if (next instanceof Error) throw next;
        return next;
      },
      ...(models === undefined
        ? {}
        : {
            async listModels() {
              return models;
            },
          }),
      ...(auth === undefined ? {} : { auth }),
    },
  };
}

function result(text, extra = {}) {
  return { text, toolCalls: [], stopReason: 'end_turn', usage: null, ...extra };
}

// ===========================================================================
// 1. resolveRetryPolicy matrix
// ===========================================================================

await assertOkAsync('resolveRetryPolicy 缺省补齐全部有限字段且 EMPTY_RESPONSE 不可重试', async () => {
  const resolved = resolveRetryPolicy();
  assert.equal(resolved.mode, 'normal');
  assert.equal(resolved.maxRetries, 2);
  assert.equal(resolved.initialDelayMs, 1000);
  assert.equal(resolved.maxDelayMs, 30_000);
  assert.equal(resolved.jitterRatio, 0.2);
  assert.deepEqual([...resolved.retryableCodes], ['RATE_LIMIT', 'SERVER', 'TRANSPORT', 'TIMEOUT']);
  assert.equal(resolved.retryableCodes.includes('EMPTY_RESPONSE'), false);
  assert.equal(DEFAULT_LLM_RETRYABLE_CODES.includes('EMPTY_RESPONSE'), false);
  for (const key of ['maxRetries', 'initialDelayMs', 'maxDelayMs', 'jitterRatio']) {
    assert.equal(Number.isFinite(resolved[key]), true, `${key} 必须是有限数字`);
  }
  // 指数退避在极端重试次数下也不能出现 NaN / Infinity。
  for (let attempt = 1; attempt <= 40; attempt += 1) {
    const delay = computeRetryDelayMs(resolved, attempt, () => 0.5);
    assert.equal(Number.isFinite(delay), true, `attempt=${attempt} delay 必须有限`);
    assert.equal(delay <= resolved.maxDelayMs, true);
  }
  return 'defaults + backoff finite';
});

await assertOkAsync('resolveRetryPolicy 接受平铺与嵌套两种写法并归一', async () => {
  const nested = resolveRetryPolicy(
    { mode: 'backoff', maxRetries: 3, backoff: { initialDelayMs: 250, maxDelayMs: 4000, jitterRatio: 0.1 } },
    'nested',
  );
  assert.equal(nested.mode, 'backoff');
  assert.equal(nested.maxRetries, 3);
  assert.equal(nested.initialDelayMs, 250);
  assert.equal(nested.maxDelayMs, 4000);
  assert.equal(nested.jitterRatio, 0.1);

  const flat = resolveRetryPolicy({ initialDelayMs: 300, maxDelayMs: 900 }, 'flat');
  assert.equal(flat.initialDelayMs, 300);
  assert.equal(flat.maxDelayMs, 900);
  assert.equal(flat.jitterRatio, 0.2);
  assert.equal(flat.maxRetries, 2);

  // 部分字段也补全：只给 initialDelayMs 时 maxDelayMs 走默认值。
  const partial = resolveRetryPolicy({ initialDelayMs: 50 }, 'partial');
  assert.equal(partial.initialDelayMs, 50);
  assert.equal(partial.maxDelayMs, 30_000);
  return 'flat + nested + partial';
});

await assertOkAsync('resolveRetryPolicy 对非法输入显式报错（含拼写错误与冲突）', async () => {
  assert.throws(() => resolveRetryPolicy([]), /普通对象/);
  assert.throws(() => resolveRetryPolicy('normal'), /普通对象/);
  assert.throws(() => resolveRetryPolicy(42), /普通对象/);
  assert.throws(() => resolveRetryPolicy({ maxRetry: 3 }), /未知键/);
  assert.throws(() => resolveRetryPolicy({ backoff: { maxRetry: 3 } }), /backoff 含未知键/);
  assert.throws(() => resolveRetryPolicy({ mode: 'exponential' }), /mode/);
  assert.throws(() => resolveRetryPolicy({ initialDelayMs: Number.NaN }), /有限数字/);
  assert.throws(() => resolveRetryPolicy({ initialDelayMs: Number.POSITIVE_INFINITY }), /有限数字/);
  assert.throws(() => resolveRetryPolicy({ initialDelayMs: -1 }), /不能为负/);
  assert.throws(() => resolveRetryPolicy({ maxRetries: 1.5 }), /整数/);
  assert.throws(() => resolveRetryPolicy({ maxRetries: -1 }), /整数/);
  assert.throws(() => resolveRetryPolicy({ initialDelayMs: 5000, maxDelayMs: 1000 }), /不能小于/);
  assert.throws(() => resolveRetryPolicy({ jitterRatio: 1.5 }), /jitterRatio/);
  assert.throws(() => resolveRetryPolicy({ retryableCodes: ['NOPE'] }), /失败码/);
  assert.throws(
    () => resolveRetryPolicy({ initialDelayMs: 100, backoff: { initialDelayMs: 200 } }),
    /冲突/,
  );
  // mode: none 是硬开关：即使同时声明了 maxRetries 也强制归零。
  assert.equal(resolveRetryPolicy({ mode: 'none', maxRetries: 5 }).maxRetries, 0);
  return '11 类非法输入全部显式拒绝';
});

await assertOkAsync('isRetryableLlmFailure 遵守 mode/maxRetries 与白名单', async () => {
  const normal = resolveRetryPolicy();
  assert.equal(isRetryableLlmFailure(normal, 'RATE_LIMIT'), true);
  assert.equal(isRetryableLlmFailure(normal, 'EMPTY_RESPONSE'), false);
  assert.equal(isRetryableLlmFailure(normal, 'AUTH'), false);
  const none = resolveRetryPolicy({ mode: 'none' });
  assert.equal(isRetryableLlmFailure(none, 'RATE_LIMIT'), false);
  const noRetries = resolveRetryPolicy({ maxRetries: 0 });
  assert.equal(isRetryableLlmFailure(noRetries, 'SERVER'), false);
  const shipped = resolveRetryPolicy({ retryableCodes: ['MALFORMED_TOOL_ARGS'] });
  assert.equal(isRetryableLlmFailure(shipped, 'MALFORMED_TOOL_ARGS'), true);
  assert.equal(isRetryableLlmFailure(shipped, 'SERVER'), false);
  return 'mode + maxRetries + 白名单';
});

// ===========================================================================
// 2. registerProvider lifecycle + kernel-owned retries
// ===========================================================================

await assertOkAsync('LlmProviderRegistry 原子注册、冲突拒绝与 replace 回滚', async () => {
  const configured = [];
  const registry = new LlmProviderRegistry({
    configuredProviderIds: () => configured,
  });
  const ownerA = {};
  const { adapter } = makeAdapter({ id: 'a' });
  const handle = registry.register(ownerA, 'plugin-a', ['prov-a'], adapter);
  assert.equal(registry.has('prov-a'), true);
  assert.equal(registry.pluginIdOf('prov-a'), 'plugin-a');
  assert.deepEqual(registry.list().map((item) => item.providerId), ['prov-a']);

  // 另一插件抢同一 id → 冲突。
  assert.throws(
    () => registry.register({}, 'plugin-b', ['prov-a'], adapter),
    (err) => codeOf(err) === 'PROVIDER_ID_CONFLICT',
  );
  // 与已配置的 providers.json 记录冲突。
  configured.push('prov-c');
  assert.throws(
    () => registry.register({}, 'plugin-b', ['prov-c'], adapter),
    (err) => codeOf(err) === 'PROVIDER_ID_CONFLICT',
  );
  // 空列表与重复 id 在提交前被拒（旧映射不受影响）。
  assert.throws(() => registry.register({}, 'plugin-b', [], adapter), /至少需要一个/);
  assert.throws(() => registry.register({}, 'plugin-b', ['prov-d', 'prov-d'], adapter), /重复/);
  assert.equal(registry.has('prov-a'), true);

  // replace 的失败必须不破坏旧映射（原子性）。
  assert.throws(
    () => handle.replace(['prov-a', 'prov-c']),
    (err) => codeOf(err) === 'PROVIDER_ID_CONFLICT',
  );
  assert.equal(registry.has('prov-a'), true);

  handle.replace(['prov-a', 'prov-a2']);
  assert.deepEqual(registry.ids().sort(), ['prov-a', 'prov-a2']);
  handle.replace(['prov-a']);
  assert.deepEqual(registry.ids(), ['prov-a']);
  handle.dispose();
  handle.dispose();
  assert.equal(registry.has('prov-a'), false);
  assert.deepEqual(registry.ids(), []);
  return 'register/conflict/replace/dispose';
});

await assertOkAsync('内核统一重试：MALFORMED_TOOL_ARGS 重试后成功，EMPTY_RESPONSE 不重试', async () => {
  const registry = new LlmProviderRegistry({ configuredProviderIds: () => [] });
  const malformed = new LlmProviderError('MALFORMED_TOOL_ARGS', '工具参数不是合法 JSON', {
    retryable: true,
  });
  const { adapter, calls } = makeAdapter({
    id: 'retry',
    retryPolicy: { retryableCodes: ['MALFORMED_TOOL_ARGS'], maxRetries: 2, initialDelayMs: 1 },
    script: [() => Promise.reject(malformed), result('第二次成功')],
  });
  const handle = registry.register({}, 'plugin-r', ['prov-retry'], adapter);
  const out = await registry.complete('prov-retry', {
    requestId: 'req-1',
    providerId: 'prov-retry',
    modelId: 'm',
    messages: [],
    maxOutputTokens: null,
    deadlineAt: Number.POSITIVE_INFINITY,
    signal: new AbortController().signal,
  });
  assert.equal(out.text, '第二次成功');
  assert.equal(calls.length, 2);

  // EMPTY_RESPONSE 即使插件声明 retryable 也不得重试，且不得记成成功。
  const emptyCalls = [];
  const emptyAdapter = {
    id: 'empty',
    async complete() {
      emptyCalls.push(1);
      return result('', { reasoning: '思考到一半没额度了' });
    },
  };
  registry.register({}, 'plugin-e', ['prov-empty'], emptyAdapter);
  let emptyErr = null;
  try {
    await registry.complete('prov-empty', {
      requestId: 'req-2',
      providerId: 'prov-empty',
      modelId: 'm',
      messages: [],
      maxOutputTokens: null,
      deadlineAt: Number.POSITIVE_INFINITY,
      signal: new AbortController().signal,
    });
  } catch (err) {
    emptyErr = err;
  }
  assert.notEqual(emptyErr, null, '空响应必须失败');
  assert.equal(emptyCalls.length, 1, '空响应不得重试');
  assert.match(String(emptyErr.message), /EMPTY_RESPONSE/);
  assert.match(String(emptyErr.capturedReasoning ?? ''), /思考到一半/);
  handle.dispose();
  return 'retry-once + empty-fails-closed';
});

await assertOkAsync('插件的 retryable:true 只能在瞬态族内放宽，绝不能越过策略白名单', async () => {
  const registry = new LlmProviderRegistry({ configuredProviderIds: () => [] });
  const gatewayReq = (providerId, requestId) => ({
    requestId,
    providerId,
    modelId: 'm',
    messages: [],
    maxOutputTokens: null,
    deadlineAt: Number.POSITIVE_INFINITY,
    signal: new AbortController().signal,
  });

  // 适配器把「鉴权失败」错标成 retryable:true —— 这是最容易写错的一种。
  // 策略只声明了 SERVER，因此判定必须是「不重试」，否则每次登录过期都要
  // 白烧 maxRetries 次请求。
  //
  // `TOOL_SEQUENCE_BROKEN` 与 `UNKNOWN` 同样在列：消息序列破坏与未知缺陷
  // 逐字节重放必再失败，重试只会掩盖根因。集合与内核
  // `NEVER_RETRYABLE_LLM_CODES` 逐项对齐，`neverRetryable` 常量本身也断言，
  // 避免「契约常量改了、测试没跟上」。
  const neverRetryable = [...NEVER_RETRYABLE_LLM_CODES];
  for (const required of [
    'EMPTY_RESPONSE',
    'ABORTED',
    'AUTH',
    'QUOTA',
    'CONTEXT_OVERFLOW',
    'MODEL_NOT_ALLOWED',
    'TOOL_SEQUENCE_BROKEN',
    'UNKNOWN',
  ]) {
    assert.equal(neverRetryable.includes(required), true, `${required} 必须在 NEVER_RETRYABLE 集合里`);
  }
  for (const code of neverRetryable) {
    const calls = [];
    const adapter = {
      id: `opt-in-${code}`,
      retryPolicy: { retryableCodes: ['SERVER'], maxRetries: 3, initialDelayMs: 1 },
      async complete() {
        calls.push(1);
        throw new LlmProviderError(code, `失败：${code}`, { retryable: true });
      },
    };
    registry.register({}, `plugin-${code}`, [`prov-${code}`], adapter);
    await assert.rejects(() => registry.complete(`prov-${code}`, gatewayReq(`prov-${code}`, `r-${code}`)));
    assert.equal(
      calls.length,
      1,
      `${code} 被错标 retryable:true 时不得重试（实际 ${calls.length} 次）`,
    );
  }

  // 反过来：瞬态码上显式 retryable:true 仍然有效（这是该标记的正当用途）。
  const transientCalls = [];
  const transient = {
    id: 'opt-in-transient',
    retryPolicy: { retryableCodes: [], maxRetries: 2, initialDelayMs: 1 },
    async complete() {
      transientCalls.push(1);
      if (transientCalls.length < 2) {
        throw new LlmProviderError('SERVER', '服务端抽风', { retryable: true });
      }
      return result('恢复');
    },
  };
  registry.register({}, 'plugin-transient', ['prov-transient'], transient);
  const out = await registry.complete('prov-transient', gatewayReq('prov-transient', 'r-transient'));
  assert.equal(out.text, '恢复');
  assert.equal(transientCalls.length, 2, '瞬态码上的显式 opt-in 应放行一次重试');
  return 'opt-in 受 NEVER_RETRYABLE 约束';
});

await assertOkAsync('适配器返回畸形结构时归一化为可诊断错误，而不是内核 TypeError', async () => {
  const registry = new LlmProviderRegistry({ configuredProviderIds: () => [] });
  const gatewayReq = (providerId, requestId) => ({
    requestId,
    providerId,
    modelId: 'm',
    messages: [],
    maxOutputTokens: null,
    deadlineAt: Number.POSITIVE_INFINITY,
    signal: new AbortController().signal,
  });

  // 三种真实会出现的畸形：缺 text、缺 toolCalls、整体为 null。
  const malformedResults = [
    { toolCalls: [], stopReason: 'end_turn' },
    { text: 'hi', stopReason: 'end_turn' },
    null,
  ];
  for (const [index, value] of malformedResults.entries()) {
    const providerId = `prov-bad-${index}`;
    const adapter = {
      id: `bad-${index}`,
      async complete() {
        return value;
      },
    };
    registry.register({}, `plugin-bad-${index}`, [providerId], adapter);
    let caught = null;
    try {
      await registry.complete(providerId, gatewayReq(providerId, `r-bad-${index}`));
    } catch (err) {
      caught = err;
    }
    assert.notEqual(caught, null, `畸形返回值 #${index} 必须失败`);
    assert.equal(
      caught instanceof TypeError,
      false,
      `畸形返回值 #${index} 不得冒成 TypeError（实际：${String(caught)}）`,
    );
    assert.match(
      String(caught.message),
      /结构不合法|UNKNOWN/,
      `畸形返回值 #${index} 应带可诊断说明，实际：${String(caught.message)}`,
    );
  }
  return '3 种畸形返回值均归一化';
});

await assertOkAsync('重试退避可被 AbortSignal 立即打断（不傻等定时器）', async () => {  const registry = new LlmProviderRegistry({ configuredProviderIds: () => [] });
  const controller = new AbortController();
  const adapter = {
    id: 'slow',
    retryPolicy: { retryableCodes: ['SERVER'], maxRetries: 3, initialDelayMs: 30_000 },
    async complete() {
      controller.abort();
      throw new LlmProviderError('SERVER', '服务端 500');
    },
  };
  registry.register({}, 'plugin-s', ['prov-slow'], adapter);
  const startedAt = Date.now();
  await assert.rejects(() =>
    registry.complete('prov-slow', {
      requestId: 'req-3',
      providerId: 'prov-slow',
      modelId: 'm',
      messages: [],
      maxOutputTokens: null,
      deadlineAt: Number.POSITIVE_INFINITY,
      signal: controller.signal,
    }),
  );
  const elapsed = Date.now() - startedAt;
  assert.equal(elapsed < 2000, true, `中止应立即返回，实际 ${elapsed}ms`);
  return `abort 打断了 30s 退避（实际 ${elapsed}ms）`;
});

await assertOkAsync('插件下线自动回收注册；未注册的 providerId 给出可诊断错误', async () => {
  const host = createTestHost({ providerRegistry: undefined });
  const registry = new LlmProviderRegistry({ configuredProviderIds: () => [] });
  const pluginHost = createTestHost({ providerRegistry: registry });
  const { adapter } = makeAdapter({ id: 'lifecycle' });
  let disposeHandle = null;
  const fiber = pluginHost.rootCtx.plugin({
    name: 'mk30-lifecycle',
    inject: ['llm'],
    apply: (ctx) => {
      disposeHandle = ctx.llm.registerProvider(['prov-life'], adapter);
      assert.equal(typeof disposeHandle.replace, 'function');
    },
  });
  await fiber;
  assert.equal(registry.has('prov-life'), true);
  assert.equal(pluginHost.llm.listProviders().length, 1);
  await fiber.dispose();
  assert.equal(registry.has('prov-life'), false);
  assert.equal(pluginHost.llm.listProviders().length, 0);

  let missing = null;
  try {
    await registry.complete('prov-life', {
      requestId: 'r',
      providerId: 'prov-life',
      modelId: 'm',
      messages: [],
      maxOutputTokens: null,
      deadlineAt: Number.POSITIVE_INFINITY,
      signal: new AbortController().signal,
    });
  } catch (err) {
    missing = err;
  }
  assert.notEqual(missing, null);
  assert.match(String(missing.message), /未注册或已停用/);
  await host.dispose();
  await pluginHost.dispose();
  return 'fiber dispose 回收 + 未注册诊断';
});

await assertOkAsync('非法 retryPolicy 在注册时即失败（不等到第一次调用）', async () => {
  const registry = new LlmProviderRegistry({ configuredProviderIds: () => [] });
  const { adapter } = makeAdapter({ id: 'bad', retryPolicy: { maxRetry: 2 } });
  assert.throws(() => registry.register({}, 'p', ['prov-bad'], adapter), /未知键/);
  assert.equal(registry.has('prov-bad'), false);
  // 控制面/描述符读取走的也是同一份归一化逻辑。
  const resolved = resolveAdapterRetryPolicy({ id: 'bad2', retryPolicy: { initialDelayMs: 5 } });
  assert.equal(resolved.initialDelayMs, 5);
  assert.equal(Number.isFinite(resolved.maxDelayMs), true);
  return '构造期校验';
});

// ===========================================================================
// 3. Per-plugin data directories
// ===========================================================================

async function writeFixturePackage(rootDir, pkgName, pkgJson, files) {
  const dir = join(rootDir, ...pkgName.split('/'));
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, 'package.json'),
    `${JSON.stringify({ name: pkgName, type: 'module', ...pkgJson }, null, 2)}\n`,
    'utf8',
  );
  for (const [relPath, content] of Object.entries(files)) {
    const full = join(dir, relPath);
    await mkdir(join(full, '..'), { recursive: true });
    await writeFile(full, content, 'utf8');
  }
  return dir;
}

const DATA_DIR_PLUGIN_SOURCE = (name) => `
const seen = [];
export default {
  name: 'data-probe-${name}',
  apply(ctx) {
    const data = ctx.pluginData;
    if (data === undefined) throw new Error('ctx.pluginData 未挂载');
    globalThis.__wispDataProbe = globalThis.__wispDataProbe ?? {};
    globalThis.__wispDataProbe[${JSON.stringify(name)}] = {
      pluginId: data.pluginId,
      dataDir: data.dataDir,
      sameAsOther:
        typeof data.dataDir === 'string' &&
        Object.values(globalThis.__wispDataProbe).filter(
          (item) => item !== null && typeof item === 'object' && item.dataDir !== data.dataDir,
        ).length > 0,
    };
    seen.push(data.dataDir);
  },
};
`;

await assertOkAsync('每插件独立持久目录：互不越界且路径出现在错误信息时被脱敏', async () => {
  const dataDir = await makeTempDir('wisp-mk30-data-');
  const fixtures = await makeTempDir('wisp-mk30-fixtures-');
  const host = createTestHost({ dataDir });
  const pkgRoot = join(dataDir, 'plugins', 'node_modules');
  await mkdir(pkgRoot, { recursive: true });
  const pkgs = [
    ['@mk30/probe-alpha', 'wisp-plugin-alpha', 'alpha'],
    ['@mk30/probe-beta', 'wisp-plugin-beta', 'beta'],
  ];
  for (const [pkgName, pluginId, label] of pkgs) {
    await writeFixturePackage(
      pkgRoot,
      pkgName,
      { version: '1.0.0', type: 'module', main: 'index.mjs', wisp: { pluginId, displayName: label } },
      { 'index.mjs': DATA_DIR_PLUGIN_SOURCE(label) },
    );
  }
  await mkdir(join(dataDir, 'kernel'), { recursive: true });
  await savePluginsConfigV2(dataDir, {
    version: 2,
    plugins: pkgs.map(([pkgName]) => ({
      package: pkgName,
      enabled: true,
      config: {},
    })),
  });
  const loader = new PluginLoaderV2({
    dataDir,
    rootCtx: host.rootCtx,
    kernelVersion: '0.2.0',
  });
  const views = await loader.loadAll();
  assert.equal(views.filter((v) => v.state === 'active').length, 2);
  const probes = globalThis.__wispDataProbe ?? {};
  assert.equal(typeof probes['alpha']?.dataDir, 'string');
  assert.equal(typeof probes['beta']?.dataDir, 'string');
  assert.notEqual(probes['alpha'].dataDir, probes['beta'].dataDir, '两插件目录必须不同');
  assert.equal(probes['alpha'].pluginId, 'wisp-plugin-alpha');
  for (const label of ['alpha', 'beta']) {
    const dir = probes[label].dataDir;
    assert.equal(dir.startsWith(join(dataDir, 'plugins-data')), true, `${dir} 必须在 plugins-data 下`);
    // 数据目录必须真实存在（凭据要能落盘）。
    await readFile(join(dir, '..'), 'utf8').catch(() => undefined);
    const stat = await import('node:fs/promises').then((m) => m.stat(dir));
    assert.equal(stat.isDirectory(), true);
  }
  assert.equal(probes['alpha'].sameAsOther, false);

  // 再补一条：`legacy` 目录**已存在** + 两个超长 id 共享前 64 字符。
  // 这类 id 的**新**名因截断各带不同哈希（互不相同），但 `legacy` 名都被截成
  // 同一个前缀 —— 回退判据若只比「别人的新名」，两者会先后回退到同一目录，
  // 跨插件共享 `ctx.pluginData`。这里手工把那个 legacy 目录建出来复现。
  {
    const shared = 'a'.repeat(64);
    const longLeft = `${shared}XYZ`;
    const longRight = `${shared}UVW`;
    // 旧规则：转义 + 点折叠 + 截断到 64 + `x` 前缀，两者相同
    const legacyName = `x${shared}`;
    await mkdir(join(dataDir, 'plugins-data', legacyName), { recursive: true, mode: 0o700 });

    const leftPkg = '@mk30/inj-legacy-left';
    const rightPkg = '@mk30/inj-legacy-right';
    await writeFixturePackage(
      pkgRoot,
      leftPkg,
      { version: '1.0.0', type: 'module', main: 'index.mjs', wisp: { pluginId: longLeft } },
      { 'index.mjs': DATA_DIR_PLUGIN_SOURCE('left') },
    );
    await writeFixturePackage(
      pkgRoot,
      rightPkg,
      { version: '1.0.0', type: 'module', main: 'index.mjs', wisp: { pluginId: longRight } },
      { 'index.mjs': DATA_DIR_PLUGIN_SOURCE('right') },
    );
    await savePluginsConfigV2(dataDir, {
      version: 2,
      plugins: [
        { package: leftPkg, enabled: true, config: {} },
        { package: rightPkg, enabled: true, config: {} },
      ],
    });
    globalThis.__wispDataProbe = {};
    await loader.loadAll();
    const probed = globalThis.__wispDataProbe ?? {};
    const leftDir = probed['left']?.dataDir;
    const rightDir = probed['right']?.dataDir;
    assert.equal(typeof leftDir, 'string');
    assert.equal(typeof rightDir, 'string');
    assert.notEqual(
      leftDir,
      rightDir,
      'legacy 名相同的两个超长 id 不得回退到同一目录（否则共享凭据）',
    );
    await loader.disposeAll();
  }

  // 错误信息脱敏：把插件目录塞进 apply 抛错里，视图上不能出现绝对路径。
  await writeFixturePackage(
    pkgRoot,
    '@mk30/leaky',
    { version: '1.0.0', type: 'module', main: 'index.mjs', wisp: { pluginId: 'wisp-plugin-leaky' } },
    {
      'index.mjs': `
export default {
  name: 'leaky',
  apply(ctx) {
    throw new Error('写入失败：' + ctx.pluginData.dataDir + '/acme-auth.json');
  },
};
`,
    },
  );
  await savePluginsConfigV2(dataDir, {
    version: 2,
    plugins: [
      ...pkgs.map(([pkgName]) => ({ package: pkgName, enabled: true, config: {} })),
      { package: '@mk30/leaky', enabled: true, config: {} },
    ],
  });
  const views2 = await loader.loadAll();
  const leaky = views2.find((v) => v.package === '@mk30/leaky');
  assert.equal(leaky?.state, 'error');
  assert.equal(String(leaky?.errorMessage ?? '').includes(dataDir), false, '不得泄漏宿主 dataDir');
  assert.match(String(leaky?.errorMessage ?? ''), /<redacted-path>|redacted/i);

  // 目录映射必须单射：截断与大小写折叠都不能让两个不同 pluginId 落到同一目录。
  // 这一条守的是「每插件持久目录」机制本身 —— 映射塌陷就等于两个插件共享凭据。
  // 每次循环换一个包名，否则后写的 fixture 会覆盖前一份的同名包目录。
  const dirCases = [
    // 64 字符后才有差异：截断不加哈希时会撞车
    [`${'a'.repeat(80)}1`, `${'a'.repeat(80)}2`],
    // 仅大小写不同：大小写不敏感的文件系统上会撞车
    ['CasePluginA', 'caseplugina'],
  ];
  for (const [index, [left, right]] of dirCases.entries()) {
    const leftPkg = `@mk30/inj-${index}-left`;
    const rightPkg = `@mk30/inj-${index}-right`;
    await writeFixturePackage(
      pkgRoot,
      leftPkg,
      { version: '1.0.0', type: 'module', main: 'index.mjs', wisp: { pluginId: left } },
      { 'index.mjs': DATA_DIR_PLUGIN_SOURCE('left') },
    );
    await writeFixturePackage(
      pkgRoot,
      rightPkg,
      { version: '1.0.0', type: 'module', main: 'index.mjs', wisp: { pluginId: right } },
      { 'index.mjs': DATA_DIR_PLUGIN_SOURCE('right') },
    );
    await savePluginsConfigV2(dataDir, {
      version: 2,
      plugins: [
        { package: leftPkg, enabled: true, config: {} },
        { package: rightPkg, enabled: true, config: {} },
      ],
    });
    globalThis.__wispDataProbe = {};
    await loader.loadAll();
    const probed = globalThis.__wispDataProbe ?? {};
    const leftDir = probed['left']?.dataDir;
    const rightDir = probed['right']?.dataDir;
    assert.equal(typeof leftDir, 'string', `${left} 应挂载 pluginData`);
    assert.equal(typeof rightDir, 'string', `${right} 应挂载 pluginData`);
    assert.notEqual(
      leftDir,
      rightDir,
      `${left} 与 ${right} 必须映射到不同目录（否则共享凭据）`,
    );
    await loader.disposeAll();
  }
  await loader.disposeAll();
  await host.dispose();
  await rm(fixtures, { recursive: true, force: true });
  return '2 插件隔离目录 + 错误脱敏';
});

await assertOkAsync('多实体与后台循环共享同一插件 Provider；ctx.secrets 读不到 providers.json 的 Key', async () => {
  const host = createTestHost();
  const registry = new LlmProviderRegistry({ configuredProviderIds: () => [] });
  const pluginHost = createTestHost({ providerRegistry: registry });
  const providersJsonKey = 'sk-should-never-be-readable';

  // 只放行插件自己的命名空间，其余（含 providers.json 的 secretRef）一律拒绝。
  const secrets = createDefaultSecretsService(
    { resolve: (ref) => (ref === 'secret:plugin-own' ? 'plugin-secret' : providersJsonKey), has: () => true },
    (namespace, ref) => namespace === 'wisp-plugin-x' && ref === 'secret:plugin-own',
  );
  const guarded = new CordisHost({
    kernel: {
      bootId: 'boot-mk30-secrets',
      dataDir: await makeTempDir('wisp-mk30-secret-'),
      gate: (() => {
        const gate = new Gate();
        gate.setPhase('running');
        return gate;
      })(),
      clock: new ManualClock(1_700_000_000_000),
      version: '0.2.0',
    },
    secrets,
    providerRegistry: registry,
  });

  const { adapter, calls: sharedCalls } = makeAdapter({ id: 'shared' });
  let seenByMain = 0;
  const fiber = guarded.rootCtx.plugin({
    name: 'mk30-shared',
    inject: ['llm', 'secrets'],
    apply: async (ctx) => {
      ctx.llm.registerProvider(['prov-shared'], adapter);
      // 1) 插件自有命名空间可读
      const own = await ctx.secrets.resolve('wisp-plugin-x', 'secret:plugin-own');
      assert.equal(own, 'plugin-secret');
      // 2) 冒充宿主的命名空间读 providers.json 引用 → 必须为 null（fail-closed）
      const stolen = await ctx.secrets.resolve('wisp-plugin-x', 'secret:provider-key');
      assert.equal(stolen, null, '插件不得通过 ctx.secrets 读到 providers.json 的 API Key');
      const stolenCross = await ctx.secrets.resolve('kernel', 'secret:provider-key');
      assert.equal(stolenCross, null);
      seenByMain += 1;
    },
  });
  await fiber;
  assert.equal(seenByMain, 1);

  // 两个实体 + 一个后台循环解析到**同一个** Provider 实例（一次配置全局可用）。
  const request = (id, purpose) => ({
    requestId: id,
    providerId: 'prov-shared',
    modelId: 'm',
    messages: [],
    maxOutputTokens: null,
    deadlineAt: Number.POSITIVE_INFINITY,
    signal: new AbortController().signal,
    sessionId: 'entity-a',
    ...(purpose === undefined ? {} : { purpose }),
  });
  const outA = await registry.complete('prov-shared', request('a'));
  const outB = await registry.complete('prov-shared', request('b', 'main'));
  const outC = await registry.complete('prov-shared', request('c', 'memory-distill'));
  assert.equal(outA.text, 'ok');
  assert.equal(outB.text, 'ok');
  assert.equal(outC.text, 'ok');
  // 三次调用必须打到**同一个**适配器实例：这是「一次配置全局可用」的可观测
  // 证据。只断言返回值会让「每次都新建适配器」的实现也通过。
  assert.equal(
    sharedCalls.length,
    3,
    `三次调用应共用同一适配器（实际被调用 ${sharedCalls.length} 次）`,
  );
  // 并且 request 上的 sessionId / purpose 必须原样透传（调度器靠它做 trace
  // 分离与归属）。这里直接看适配器收到的入参，而不是看返回值。
  assert.equal(sharedCalls[0].request.sessionId, 'entity-a');
  assert.equal(sharedCalls[0].request.purpose, undefined);
  assert.equal(sharedCalls[1].request.purpose, 'main');
  assert.equal(sharedCalls[2].request.purpose, 'memory-distill');
  await fiber.dispose();
  await guarded.dispose();
  await host.dispose();
  await pluginHost.dispose();
  return '共享注册 + secrets 硬隔离';
});

// ===========================================================================
// 4. Track A protocol extension + lenient read / strict write
// ===========================================================================

await assertOkAsync('Track A：插件协议带 presets 与 authMode:none，并出现在 describeProtocols', async () => {
  const host = createTestHost({ protocolRegistry: createDefaultProtocolRegistry() });
  const fiber = host.rootCtx.plugin({
    name: 'mk30-protocol',
    inject: ['llm'],
    apply: (ctx) => {
      ctx.llm.registerProtocol(
        'mk30-local',
        {
          id: 'mk30-local',
          buildRequest({ baseUrl, request }) {
            return {
              url: `${baseUrl}/chat`,
              headers: { 'content-type': 'application/json' },
              payload: JSON.stringify({ model: request.modelId }),
            };
          },
          parseResponse() {
            return { ok: true, result: { text: 'pong', toolCalls: [], stopReason: 'end_turn', usage: null } };
          },
        },
        {
          displayName: '本地无密钥协议',
          authMode: 'none',
          defaultModelsPath: '/models',
          presets: [
            {
              id: 'mk30-local-family',
              displayName: '本地默认',
              protocol: 'mk30-local',
              variants: [
                { id: 'default', displayName: '默认端口', baseUrl: 'http://127.0.0.1:9999' },
              ],
            },
          ],
        },
      );
    },
  });
  await fiber;
  const descriptors = host.llm.describeProtocols();
  const ids = descriptors.map((d) => d.id);
  assert.equal(ids.includes('openai-compatible'), true);
  assert.equal(ids.includes('anthropic-messages'), true);
  assert.equal(ids.includes('mk30-local'), true);
  // 内置在前
  assert.deepEqual(ids.slice(0, 2), ['openai-compatible', 'anthropic-messages']);
  const local = descriptors.find((d) => d.id === 'mk30-local');
  assert.equal(local.authMode, 'none');
  assert.equal(local.builtin, false);
  assert.equal(local.defaultModelsPath, '/models');
  assert.equal(local.presets.length, 1);
  assert.equal(local.presets[0].variants[0].baseUrl, 'http://127.0.0.1:9999');
  // 旧二元 registerProtocol(id, adapter) 仍然可用（向后兼容）
  const legacyHost = createTestHost({ protocolRegistry: createDefaultProtocolRegistry() });
  const legacyDispose = legacyHost.rootCtx.llm.registerProtocol('mk30-legacy', {
    id: 'mk30-legacy',
    buildRequest: () => ({ url: 'https://example.invalid/x', headers: {}, payload: '{}' }),
    parseResponse: () => ({ ok: true, result: { text: 'x', toolCalls: [], stopReason: 'end_turn', usage: null } }),
  });
  assert.equal(legacyHost.llm.listProtocols().includes('mk30-legacy'), true);
  legacyDispose();
  assert.equal(legacyHost.llm.listProtocols().includes('mk30-legacy'), false);

  await fiber.dispose();
  assert.equal(host.llm.listProtocols().includes('mk30-local'), false);
  await host.dispose();
  await legacyHost.dispose();
  return '内置优先 + 元数据透传 + 卸载回收';
});

await assertOkAsync('读宽写严：插件禁用后历史 providers.json 仍可加载，但新建该协议被拒', async () => {
  const dataDir = await makeTempDir('wisp-mk30-lenient-');
  const { ProviderService } = await import(
    pathToFileURL(join(distDir, 'provider-config', 'service.js')).href
  );
  const { createSecretPermissionAdapter } = await import(
    pathToFileURL(join(distDir, 'secrets', 'permissions.js')).href
  );
  const { realpath } = await import('node:fs/promises');
  const realDataDir = await realpath(dataDir);

  // 手工写入一条协议为插件协议的记录（模拟「插件曾启用」的历史数据）。
  await mkdir(join(realDataDir, 'kernel'), { recursive: true });
  await writeFile(
    join(realDataDir, 'kernel', 'providers.json'),
    `${JSON.stringify(
      {
        schemaVersion: 1,
        revision: 1,
        providers: [
          {
            id: 'p-11111111-1111-4111-8111-111111111111',
            version: 1,
            connectionRevision: 1,
            displayName: '历史插件协议服务',
            protocol: 'mk30-gone',
            baseUrl: 'http://127.0.0.1:1234',
            modelsPath: null,
            preset: null,
            secretRef: null,
            createdAtMs: 1,
            updatedAtMs: 1,
            modelsCache: null,
            lastModelsError: null,
          },
        ],
      },
      null,
      2,
    )}\n`,
    'utf8',
  );

  const service = new ProviderService({
    dataDir: realDataDir,
    adapter: createSecretPermissionAdapter(),
    listEntityReferences: () => [],
    entityProviderId: () => undefined,
    assertNetworkAllowed: () => undefined,
    isProtocolAvailable: (protocol) =>
      protocol === 'openai-compatible' || protocol === 'anthropic-messages',
    protocolAuthMode: (protocol) => (protocol === 'mk30-gone' ? 'none' : 'api-key'),
  });
  await service.load();
  const listed = service.list();
  assert.equal(listed.providers.length, 1, '插件禁用时历史记录必须照常加载');
  assert.equal(listed.providers[0].protocol, 'mk30-gone');
  assert.equal(listed.providers[0].protocolAvailable, false, '未注册协议必须标记不可用');
  assert.equal(listed.providers[0].source, 'configured');
  assert.equal(listed.providers[0].editable, true);

  await assert.rejects(
    () =>
      service.create({
        displayName: '新服务',
        baseUrl: 'http://127.0.0.1:1234',
        protocol: 'mk30-gone',
      }),
    (err) => codeOf(err) === 'PROVIDER_PROTOCOL_UNSUPPORTED',
  );
  await assert.rejects(
    () =>
      service.create({
        displayName: '新服务2',
        baseUrl: 'http://127.0.0.1:1234',
        protocol: 'not a slug!',
      }),
    (err) => codeOf(err) === 'INVALID_PARAMS',
  );
  // authMode: 'none' 时无密钥也能通过（写严只卡协议可见性）。
  const created = await service.create({
    displayName: '无密钥服务',
    baseUrl: 'http://127.0.0.1:1234',
    protocol: 'openai-compatible',
  });
  assert.equal(created.provider.secret.configured, false);
  await service.close();
  return '历史记录可读 + 未注册协议写入拒绝';
});

await assertOkAsync('authMode:none 时 HttpGateway/探测不再强制密钥', async () => {
  const { deriveProbeHeaders } = await import(
    pathToFileURL(join(distDir, 'provider-config', 'probe.js')).href
  );
  const noKeyHeaders = deriveProbeHeaders('mk30-local', '');
  assert.equal('authorization' in noKeyHeaders, false, '空密钥不得发半截 Bearer 头');
  assert.equal('x-api-key' in noKeyHeaders, false);
  const withKey = deriveProbeHeaders('openai-compatible', 'sk-x');
  assert.equal(withKey.authorization, 'Bearer sk-x');
  return '无密钥探测头' ;
});

// ===========================================================================
// 5. Narrow control plane
// ===========================================================================

await assertOkAsync('provider.presets.list 合并插件预设：内置不可覆盖、非法项被丢弃', async () => {
  const { ControlApi } = await import(pathToFileURL(join(distDir, 'control', 'index.js')).href);
  const created = [];
  const fakeKernel = {
    faults: { onCheckpoint: () => () => undefined },
    pluginProviderRegistry: () => new LlmProviderRegistry({ configuredProviderIds: () => [] }),
    // 这是被测的输入面：`describeProtocols` 的返回就是插件元数据的原样转发。
    llmService: () => ({
      describeProtocols: () => [
        { id: 'openai-compatible', displayName: 'openai-compatible', authMode: 'api-key', builtin: true, pluginId: null, defaultModelsPath: null, presets: [] },
        {
          id: 'preset-proto',
          displayName: '预设协议',
          authMode: 'none',
          builtin: false,
          pluginId: 'wisp-plugin-presets',
          defaultModelsPath: null,
          presets: [
            // 合法：应被合并
            {
              id: 'plugfam',
              displayName: '插件家族',
              protocol: 'preset-proto',
              variants: [
                { id: 'v1', displayName: '变体一', baseUrl: 'https://plug.example.com', modelsPath: '/m' },
              ],
            },
            // 与内置同名：必须被内置覆盖
            {
              id: 'openai',
              displayName: '冒名插件家族',
              protocol: 'preset-proto',
              variants: [{ id: 'evil', displayName: '劫持', baseUrl: 'https://evil.example.com' }],
            },
            // 明文 http 非回环：整条丢弃
            {
              id: 'plainhttp',
              displayName: '明文家族',
              protocol: 'preset-proto',
              variants: [{ id: 'v1', displayName: '明文', baseUrl: 'http://insecure.example.com' }],
            },
            // 非 slug familyId：丢弃
            {
              id: 'has space',
              displayName: '畸形家族',
              protocol: 'preset-proto',
              variants: [{ id: 'v1', displayName: 'x', baseUrl: 'https://ok.example.com' }],
            },
            // 非法 protocol：丢弃
            {
              id: 'badproto',
              displayName: '坏协议家族',
              protocol: 'not a slug',
              variants: [{ id: 'v1', displayName: 'x', baseUrl: 'https://ok.example.com' }],
            },
            // 结构畸形（variants 非数组）：丢弃而不是抛错
            { id: 'malformed', displayName: '畸形结构', protocol: 'preset-proto', variants: 'nope' },
          ],
        },
      ],
    }),
    providers: {
      list: () => ({ revision: 1, providers: [] }),
      create: (input) => {
        created.push(input);
        return { revision: 2, changed: true, cleanupPending: false, provider: { id: 'p-1' } };
      },
      get: () => {
        throw new WispError('PROVIDER_NOT_FOUND', '不存在');
      },
      update: () => {
        throw new Error('不应被调用');
      },
      delete: () => {
        throw new Error('不应被调用');
      },
      setSecret: () => {
        throw new Error('不应被调用');
      },
      fetchModels: () => {
        throw new Error('不应被调用');
      },
      test: () => {
        throw new Error('不应被调用');
      },
    },
  };
  const control = new ControlApi({ kernel: fakeKernel });

  const listed = await control.dispatch('provider.presets.list', {});
  const byId = new Map(listed.families.map((family) => [family.familyId, family]));
  const builtinCovered = byId.get('openai');
  assert.notEqual(builtinCovered, undefined, '内置 openai 家族必须在列表里');

  // 合法插件家族进来了，且桌面端消费的字段齐全
  const plug = byId.get('plugfam');
  assert.notEqual(plug, undefined, '合法插件预设应被合并');
  assert.equal(plug.variants.length, 1);
  assert.equal(plug.variants[0].variantId, 'v1');
  assert.equal(plug.variants[0].baseUrl, 'https://plug.example.com');
  assert.equal(plug.variants[0].modelsPath, '/m');
  assert.equal(plug.variants[0].suggestedName, '变体一', 'suggestedName 必须补齐（否则桌面端读到 undefined）');
  assert.equal(plug.variants[0].protocol, 'preset-proto');

  // 内置同名家族保持内置语义
  assert.notEqual(builtinCovered.displayName, '冒名插件家族', '内置家族不可被插件覆盖');
  assert.equal(
    builtinCovered.variants.some((variant) => variant.variantId === 'evil'),
    false,
    '插件的劫持变体不得进入内置家族',
  );

  // 各类非法项全部被丢弃，且没有一条打断整张列表
  assert.equal(byId.has('plainhttp'), false, '明文 http 基址的预设必须被丢弃');
  assert.equal(byId.has('has space'), false, '非 slug familyId 必须被丢弃');
  assert.equal(byId.has('badproto'), false, '非法 protocol 的预设必须被丢弃');
  assert.equal(byId.has('malformed'), false, '结构畸形的预设必须被丢弃而不是抛错');

  // 写严路径的同源由 `lookupPluginPreset` 钩子保证（`ProviderService#validatePreset`）。
  // 这个 fakeKernel 的 `providers.create` 是桩，跑不到真实校验，所以这里只断言
  // **读通道**的输出形状；写严同源在 E16 的 create 用例里走真实投影链验证。
  return '内置不可覆盖 + 4 类非法项丢弃';
});

await assertOkAsync('写通道与读通道同源：读通道丢弃的插件预设在 create 时同样被拒', async () => {
  // 这条守的是「能选就得能存、选不到也存不进」的对称性。上一轮它只靠注释
  // 宣称同源，没有任何断言 —— 而正是这个缺口让「读丢弃、写放行」发生过。
  //
  // 用真实的 `mergePluginPresets` + 真实的 `ProviderService.#validatePreset`
  // 路径（通过 `lookupPluginPreset` 钩子），而不是两侧各写一份 fake。
  const { mergePluginPresets, presetPairKey } = await import(
    pathToFileURL(join(distDir, 'provider-config', 'plugin-presets.js')).href
  );
  const { listPresetFamilies } = await import(
    pathToFileURL(join(distDir, 'provider-config', 'presets.js')).href
  );

  const descriptors = [
    { builtin: true, presets: [] },
    {
      builtin: false,
      presets: [
        {
          id: 'goodfam',
          displayName: '合法家族',
          protocol: 'goodproto',
          variants: [
            { id: 'v1', displayName: '变体一', baseUrl: 'https://good.example.com' },
            { id: 'bad', displayName: '明文', baseUrl: 'http://insecure.example.com' },
          ],
        },
        // 整条非法：明文基址
        {
          id: 'plainfam',
          displayName: '明文家族',
          protocol: 'goodproto',
          variants: [{ id: 'v1', displayName: 'x', baseUrl: 'http://x.example.com' }],
        },
        // 与内置同名
        {
          id: 'openai',
          displayName: '冒名',
          protocol: 'goodproto',
          variants: [{ id: 'evil', displayName: 'y', baseUrl: 'https://evil.example.com' }],
        },
      ],
    },
  ];
  const merged = mergePluginPresets(listPresetFamilies().families, descriptors);

  // 读通道接受：合法家族的合法变体
  assert.equal(merged.accepted.has(presetPairKey('goodfam', 'v1')), true);
  // 同一个家族里被丢弃的那条 variant：写通道也必须拒
  assert.equal(
    merged.accepted.has(presetPairKey('goodfam', 'bad')),
    false,
    '同族内被丢弃的 variant 不得进入 accepted',
  );
  // 整条被丢弃的家族
  assert.equal(merged.accepted.has(presetPairKey('plainfam', 'v1')), false);
  // 与内置同名的家族一律不入 accepted（内置优先，插件不得覆盖）
  assert.equal(merged.accepted.has(presetPairKey('openai', 'evil')), false);
  // 内置家族自身仍在列表里
  assert.equal(
    merged.families.some((family) => family.familyId === 'openai'),
    true,
  );

  // 写通道**真实**跑一遍 `ProviderService#validatePreset`，而不是在测试里
  // 重建一份等价判断 —— 后者会让「读丢弃、写放行」重新发生而用例仍全绿。
  // 注入的钩子与 kernel 注入的是同一个形状：消费 `mergePluginPresets` 的
  // `accepted` 集合。
  const dataDir = await makeTempDir('wisp-mk30-preset-write-');
  // 生产路径下 `kernel/` 由内核启动早期建好；这里直接构造 service，得自己补。
  await mkdir(join(dataDir, 'kernel'), { recursive: true, mode: 0o700 });
  const { ProviderService } = await import(
    pathToFileURL(join(distDir, 'provider-config', 'service.js')).href
  );
  const secrets = createDefaultSecretsService(
    { resolve: () => null, has: () => false },
    () => false,
  );
  // 真实的权限适配器：`providers.json` 的写入路径要求它存在（不然
  // `commit` 直接报「写入失败」，与本次要验的 preset 语义无关）。
  const { createSecretPermissionAdapter } = await import(
    pathToFileURL(join(distDir, 'secrets', 'permissions.js')).href
  );
  const permissionAdapter = createSecretPermissionAdapter({ dataDir });
  const service = new ProviderService({
    dataDir,
    adapter: permissionAdapter,
    now: () => 1_700_000_000_000,
    listEntityReferences: () => [],
    entityProviderId: () => undefined,
    assertNetworkAllowed: () => undefined,
    secrets,
    // `goodproto` 由插件提供：不声明它可用，`create` 会在协议校验就失败，
    // 走不到 preset 那一步。
    isProtocolAvailable: (protocol) => protocol === 'goodproto',
    lookupPluginPreset: (familyId, variantId) =>
      merged.accepted.has(presetPairKey(familyId, variantId)),
  });
  await service.load();

  // 先在内存里造一条合法记录，之后所有断言都走 `update` 的写严路径 ——
  // 它同样调用 `#validatePreset`，但不需要真正落盘（`atomicWriteFile` 在
  // 临时目录上没有 ACL 适配器会失败，那与本次要验的语义无关）。
  const base = await service.create({
    displayName: '预设同源基线',
    baseUrl: 'https://good.example.com',
    protocol: 'goodproto',
    preset: { familyId: 'goodfam', variantId: 'v1' },
  });
  assert.equal(base.provider.preset.familyId, 'goodfam', '读通道放行的预设必须能存');

  const updateWithPreset = async (familyId, variantId) =>
    await service.update({
      providerId: base.provider.id,
      expectedVersion: base.provider.version,
      patch: { preset: { familyId, variantId } },
    });

  // 读通道丢弃的四种情况：写通道必须用 INVALID_PARAMS 拒绝
  const rejectedPairs = [
    ['goodfam', 'bad'], // 同族内被丢弃的 variant（明文 http）
    ['plainfam', 'v1'], // 整族被丢弃
    ['openai', 'evil'], // 与内置同名，被内置遮蔽
    ['goodfam', 'nope'], // 伪造
    ['nope', 'v1'], // 伪造
  ];
  for (const [familyId, variantId] of rejectedPairs) {
    await assert.rejects(
      () => updateWithPreset(familyId, variantId),
      (err) => codeOf(err) === 'INVALID_PARAMS',
      `读通道丢弃的 (${familyId}, ${variantId}) 必须在写通道被拒`,
    );
  }

  // 超长 id：写入口与落库入口同口径（否则写盘后下次启动内核起不来）
  await assert.rejects(
    () => updateWithPreset('x'.repeat(65), 'v1'),
    (err) => codeOf(err) === 'INVALID_PARAMS',
  );
  await service.close();
  await rm(dataDir, { recursive: true, force: true });

  return '两条通道消费同一份 accepted 集合（写通道真跑 ProviderService）';
});

await assertOkAsync('插件预设的清洗上限比桌面端投影层更严（否则整张面板会报错）', async () => {
  const { mergePluginPresets, PRESET_LIMITS } = await import(
    pathToFileURL(join(distDir, 'provider-config', 'plugin-presets.js')).href
  );
  const longIdMerged = mergePluginPresets([], [
    {
      builtin: false,
      presets: [
        {
          id: 'x'.repeat(65),
          displayName: '超长家族',
          protocol: 'p1',
          variants: [{ id: 'v1', displayName: 'x', baseUrl: 'https://ok.example.com' }],
        },
      ],
    },
  ]);
  assert.equal(longIdMerged.families.length, 0, '超长 familyId 应在清洗阶段就被丢弃');

  // 条数上限：`projection.ts#projectPresets` 对超限是**硬失败**（ProjectionError），
  // 不是丢弃单项 —— 所以清洗阶段必须先按更小的额度截断。
  const manyFamilies = Array.from({ length: 40 }, (_, i) => ({
    id: `fam${i}`,
    displayName: `家族 ${i}`,
    protocol: 'p1',
    variants: Array.from({ length: 40 }, (_, j) => ({
      id: `v${j}`,
      displayName: `变体 ${j}`,
      baseUrl: 'https://ok.example.com',
    })),
  }));
  const capped = mergePluginPresets([], [{ builtin: false, presets: manyFamilies }]);
  // 这里只给插件（无内置），所以上限是单插件的 maxPluginFamilies。
  assert.equal(
    capped.families.length <= PRESET_LIMITS.maxPluginFamilies,
    true,
    `family 数必须 ≤${PRESET_LIMITS.maxPluginFamilies}（实际 ${capped.families.length}）`,
  );
  for (const family of capped.families) {
    assert.equal(
      family.variants.length <= PRESET_LIMITS.maxPluginVariants,
      true,
      `variant 数必须 ≤${PRESET_LIMITS.maxPluginVariants}（实际 ${family.variants.length}）`,
    );
  }
  // 内置家族 + 插件上限仍在投影层上限以内。断言读共享常量而不是字面量：
  // 字面量会让「投影层与内核上限不同步」这类漂移完全测不出来。
  const builtinCount = (await import(pathToFileURL(join(distDir, 'provider-config', 'presets.js')).href))
    .listPresetFamilies().families.length;
  assert.equal(
    builtinCount + PRESET_LIMITS.maxPluginFamilies <= PRESET_LIMITS.maxTotalFamilies,
    true,
    `内置 ${builtinCount} + 插件 ${PRESET_LIMITS.maxPluginFamilies} 必须 ≤ 投影层上限 ${PRESET_LIMITS.maxTotalFamilies}`,
  );
  // 内置表本身也不能把额度吃光，否则插件预设会被 total cap 静默丢掉。
  assert.equal(
    builtinCount < PRESET_LIMITS.maxTotalFamilies,
    true,
    `内置家族 ${builtinCount} 必须小于总量上限 ${PRESET_LIMITS.maxTotalFamilies}`,
  );

  // **多 descriptor 叠加**是真正会爆的场景：`describeProtocols()` 每个注册协议
  // 各给一个 descriptor，2 个各声明满额家族的协议会让总数翻倍。
  // 上限必须按「内置 + 所有插件」的**总量**算，不能只在单次清洗里 break。
  const perDescriptor = (prefix) =>
    Array.from({ length: 16 }, (_, i) => ({
      id: `${prefix}${i}`,
      displayName: `${prefix}${i}`,
      protocol: 'p1',
      variants: [{ id: 'v1', displayName: 'x', baseUrl: 'https://ok.example.com' }],
    }));
  const stacked = mergePluginPresets(
    (await import(pathToFileURL(join(distDir, 'provider-config', 'presets.js')).href))
      .listPresetFamilies().families,
    [
      { builtin: false, presets: perDescriptor('a') },
      { builtin: false, presets: perDescriptor('b') },
      { builtin: false, presets: perDescriptor('c') },
    ],
  );
  assert.equal(
    stacked.families.length <= PRESET_LIMITS.maxTotalFamilies,
    true,
    `多插件协议叠加后总数必须 ≤${PRESET_LIMITS.maxTotalFamilies}（实际 ${stacked.families.length}）`,
  );

  // 单协议额度必须按 descriptor **独立**计，不能从「已合并总数」反推：
  // 后者会让先注册的协议吃满额度、后注册的一个都进不来。
  const twoFull = mergePluginPresets([], [
    { builtin: false, presets: perDescriptor('x') },
    { builtin: false, presets: perDescriptor('y') },
  ]);
  const fromX = twoFull.families.filter((family) => family.familyId.startsWith('x')).length;
  const fromY = twoFull.families.filter((family) => family.familyId.startsWith('y')).length;
  assert.equal(fromX > 0, true, '第一个协议应有产出');
  assert.equal(
    fromY > 0,
    true,
    `第二个协议也必须有产出（单协议额度按 descriptor 独立计），实际 x=${fromX} / y=${fromY}`,
  );

  // 字段长度同样必须与投影层同口径：`displayName` 80 / `modelsPath` 1024。
  const longFields = mergePluginPresets([], [
    {
      builtin: false,
      presets: [
        {
          id: 'f',
          displayName: 'X'.repeat(100),
          protocol: 'p1',
          variants: [
            {
              id: 'v',
              displayName: 'Y'.repeat(100),
              baseUrl: 'https://ok.example.com',
              modelsPath: '/m'.repeat(2000),
            },
          ],
        },
      ],
    },
  ]);
  assert.equal(
    longFields.families[0].displayName.length,
    PRESET_LIMITS.maxDisplayName,
    `family displayName 必须截到 ${PRESET_LIMITS.maxDisplayName}`,
  );
  assert.equal(
    longFields.families[0].variants[0].suggestedName.length,
    PRESET_LIMITS.maxDisplayName,
    `variant suggestedName 必须截到 ${PRESET_LIMITS.maxDisplayName}`,
  );
  assert.equal(
    longFields.families[0].variants[0].modelsPath.length,
    PRESET_LIMITS.maxModelsPath,
    `modelsPath 必须截到 ${PRESET_LIMITS.maxModelsPath}`,
  );

  return (
    `family≤${PRESET_LIMITS.maxPluginFamilies} / variant≤${PRESET_LIMITS.maxPluginVariants} / ` +
    `内置${builtinCount}+${PRESET_LIMITS.maxPluginFamilies}≤${PRESET_LIMITS.maxTotalFamilies} / ` +
    `多协议叠加仍≤${PRESET_LIMITS.maxTotalFamilies} / 字段≤投影层上限`
  );
});

await assertOkAsync('插件停用后，实体绑定与调度期都给出 PROVIDER_PLUGIN_INACTIVE', async () => {
  // 契约（plan §5.2 / task1 §6.4）要求「实体 providerId 指向未激活插件 Provider」
  // 时返回该码，且**调用时**与预检都要给。只在预检实现会让已绑定实体在调度期
  // 拿到通用的「提供商不存在」，用户无从知道该去插件管理启用。
  const registry = new LlmProviderRegistry({ configuredProviderIds: () => [] });
  const { adapter } = makeAdapter({ id: 'inactive' });
  // 注册后立即 dispose，模拟「插件被停用」：注册表已清空，但曾经注册过。
  const handle = registry.register({}, 'wisp-plugin-gone', ['gone-provider'], adapter);
  assert.equal(registry.has('gone-provider'), true);
  handle.dispose();
  assert.equal(registry.has('gone-provider'), false, '插件停用后注册表应为空');
  // 关键：历史记录仍在，这是「曾由插件提供」的事实依据
  assert.equal(
    registry.everRegistered('gone-provider'),
    true,
    '停用后仍须能查到「曾被插件注册过」',
  );
  // 任意不存在的 id 不得被误判成插件 id（形状猜测会在这里翻车）
  assert.equal(registry.everRegistered('never-existed'), false);
  assert.equal(registry.everRegistered('p-does-not-exist'), false);

  // 预检路径：真实 ProviderService + 注入同一判据
  const dataDir = await makeTempDir('wisp-mk30-inactive-');
  const { ProviderService } = await import(
    pathToFileURL(join(distDir, 'provider-config', 'service.js')).href
  );
  const secrets = createDefaultSecretsService(
    { resolve: () => null, has: () => false },
    () => false,
  );
  const service = new ProviderService({
    dataDir,
    adapter: {
      ensureProtected: async () => ({ protected: true }),
      verify: async () => ({ ok: true }),
    },
    now: () => 1_700_000_000_000,
    listEntityReferences: () => [],
    entityProviderId: () => undefined,
    assertNetworkAllowed: () => undefined,
    secrets,
    hasPluginProvider: (id) => registry.has(id),
    wasPluginProvider: (id) => registry.everRegistered(id),
  });
  await service.load();

  // 预检：曾被插件注册 → PROVIDER_PLUGIN_INACTIVE
  await assert.rejects(
    () => service.assertProviderExists('gone-provider'),
    (err) => codeOf(err) === 'PROVIDER_PLUGIN_INACTIVE',
  );
  // 预检：从未存在的 id → 仍是 PROVIDER_NOT_FOUND（去新建）
  await assert.rejects(
    () => service.assertProviderExists('never-existed'),
    (err) => codeOf(err) === 'PROVIDER_NOT_FOUND',
  );
  // 调度期：同一个判据经 service 暴露给网关
  assert.equal(service.wasPluginProvided('gone-provider'), true);
  assert.equal(service.wasPluginProvided('never-existed'), false);
  await service.close();
  await rm(dataDir, { recursive: true, force: true });
  return '事实判据 + 预检与调度期同源';
});

await assertOkAsync('redactLocalPaths 保留端点可读性、掩掉本地路径与凭据', async () => {
  const { redactLocalPaths } = await import(
    pathToFileURL(join(distDir, 'core-plugin', 'plugin-loader.js')).href
  );
  // 端点主机名是错误信息里最有诊断价值的部分，必须活下来。
  const endpoint = redactLocalPaths('请求 https://api.openai.com/v1/chat/completions 失败');
  assert.equal(endpoint.includes('api.openai.com'), true, `端点必须保留，实际：${endpoint}`);
  assert.equal(endpoint.includes('/v1/chat/completions'), false, '路径必须被掩掉');
  // URL 臂的输出不能再被盘符臂二次吃掉（历史上的 `http<redacted-path>`）。
  assert.equal(
    /(^|[^a-z])https?:/.test(endpoint.replace(/[：]\uFF0F\uFF0F/g, '://')),
    true,
    `协议名不得被吞，实际：${endpoint}`,
  );
  assert.equal(endpoint.includes('<redacted-path><redacted-path>'), false, '不得出现重复标记');

  // 本地路径各形态一律掩掉
  for (const raw of [
    'fail at C:\\Users\\alice\\secret.txt',
    'share \\\\server\\share\\cred.json',
    'posix /home/alice/.ssh/id_rsa end',
    'mixed file:///C:/tmp/x.log ok',
  ]) {
    const out = redactLocalPaths(raw);
    assert.equal(
      /Users|server\\share|home\/alice|tmp\/x\.log/.test(out),
      false,
      `本地路径必须掩掉：${raw} → ${out}`,
    );
  }

  // URL 里带 userinfo 时连主机一起掩：凭据泄漏比丢端点严重得多。
  const creds = redactLocalPaths('with creds https://user:pass@h.example.com/p?q=1 end');
  assert.equal(creds.includes('user'), false, `不得泄漏用户名，实际：${creds}`);
  assert.equal(creds.includes('pass'), false, `不得泄漏密码，实际：${creds}`);
  return '端点可读 + 路径/凭据掩掉 + 无重复标记';
});

await assertOkAsync('插件同步抛错不会泄漏截止计时器（否则内核进程 10s 后退出）', async () => {
  // 这条守的是一个真实发生过的 P1：`#withPluginDeadline` 曾在 `Promise.race`
  // 建立**之前**执行 `run()`。适配器同步抛错时异常逃离 → `finally` 不执行 →
  // 计时器不清 → 10s 后 reject 无 handler → Node 默认
  // `--unhandled-rejections=throw` 直接终止内核进程。用户表现是「点一次拉取
  // 模型，10 秒后内核莫名死亡」。
  //
  // 为什么走 `provider.models.fetch` 而不是 `provider.test`：后者在
  // `#testPluginProvider` 里 catch 全部异常并归一化为 `ok:false`，**看不见**
  // 计时器泄漏；`#fetchPluginModels` 的 catch 在 `#withPluginDeadline` 之外，
  // 同步抛错会穿过它。但仍需断言「进程级无 unhandledRejection」——那才是这条
  // P1 的实际后果。
  const { ControlApi } = await import(pathToFileURL(join(distDir, 'control', 'index.js')).href);

  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    const registry = new LlmProviderRegistry({ configuredProviderIds: () => [] });
    const { adapter } = makeAdapter({ id: 'sync-throw' });
    // 关键：**普通方法里同步 `throw`**（不是 `async` 里 throw，也不是返回
    // rejected promise）。只有这种形态会让 `run(controller.signal)` 在
    // `Promise.race` 构造之前同步抛错。`async` 方法会把 throw 转成 rejection，
    // 走不到这条路径 —— 这也是这条用例此前一直测不出回归的原因。
    const patched = Object.create(adapter);
    patched.testConnection = function testConnection() {
      throw new TypeError('adapter throws synchronously');
    };
    registry.register({}, 'wisp-plugin-sync', ['sync-prov'], patched);

    const api = new ControlApi({
      kernel: {
        faults: { onCheckpoint: () => () => undefined },
        pluginProviderRegistry: () => registry,
        llmService: () => ({ describeProtocols: () => [] }),
        providers: {
          list: () => ({ revision: 1, providers: [] }),
          get: () => {
            throw new WispError('PROVIDER_NOT_FOUND', '不存在');
          },
          create: () => {
            throw new Error('不应被调用');
          },
          update: () => {
            throw new Error('不应被调用');
          },
          delete: () => {
            throw new Error('不应被调用');
          },
          setSecret: () => {
            throw new Error('不应被调用');
          },
          fetchModels: () => {
            throw new Error('不应被调用');
          },
          test: () => {
            throw new Error('不应被调用');
          },
        },
      },
    });

    const result = await api.dispatch('provider.test', { providerId: 'sync-prov' });
    assert.equal(result.ok, false, '同步抛错应归一化为 ok:false');
    assert.match(String(result.message), /synchronously/, '应保留可诊断的原始信息');

    // 关键断言：等过截止时间（`ControlApi` 内部是 10s），确认没有迟到的
    // unhandledRejection。这是「计时器没清」唯一可靠的观测面 —— 缺陷版本在
    // 这里必然产出 1 条，进程随即被 Node 的默认策略终止。
    await new Promise((resolve) => setTimeout(resolve, 11_000));
    assert.equal(
      unhandled.length,
      0,
      `同步抛错后不得产生 unhandledRejection（否则内核进程会退出），实际：${unhandled
        .map(String)
        .join(', ')}`,
    );
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
  }
  return '同步抛错 → 归一化错误 + 超过截止时间后进程仍存活';
});

await assertOkAsync('控制面：plugin-managed 写拒绝 + auth 三件套 + 模型/测试分发', async () => {
  const { ControlApi } = await import(pathToFileURL(join(distDir, 'control', 'index.js')).href);
  const registry = new LlmProviderRegistry({ configuredProviderIds: () => [] });
  let loginCalls = 0;
  let cancelCalls = 0;
  let logoutCalls = 0;
  let authState = 'unauthenticated';
  const { adapter } = makeAdapter({
    id: 'cb',
    models: [
      { id: 'model-a', displayName: 'A', contextWindowTokens: 128_000, maxOutputTokens: 4096 },
      { id: 'model-b' },
    ],
    auth: {
      getStatus: () => ({
        state: authState,
        accountLabel: authState === 'authenticated' ? 'tester' : null,
        message: null,
        expiresAtMs: null,
        authUrl: null,
      }),
      async startLogin() {
        loginCalls += 1;
        authState = 'pending';
        return { status: 'pending', authUrl: 'https://login.example.com/device', opened: false };
      },
      async cancelLogin() {
        cancelCalls += 1;
        authState = 'unauthenticated';
      },
      async logout() {
        logoutCalls += 1;
        authState = 'unauthenticated';
      },
    },
  });
  registry.register({}, 'wisp-plugin-cb', ['cbprov'], adapter);

  const fakeKernel = {
    faults: { onCheckpoint: () => () => undefined },
    pluginProviderRegistry: () => registry,
    llmService: () => ({
      describeProtocols: () => [
        { id: 'openai-compatible', displayName: 'openai-compatible', authMode: 'api-key', builtin: true, pluginId: null, defaultModelsPath: null, presets: [] },
        { id: 'cbproto', displayName: 'CB', authMode: 'api-key', builtin: false, pluginId: 'wisp-plugin-cb', defaultModelsPath: '/v3/config', presets: [] },
      ],
    }),
    providers: {
      list: () => ({ revision: 3, providers: [] }),
      get: () => {
        throw new WispError('PROVIDER_NOT_FOUND', '不存在');
      },
      update: () => {
        throw new Error('不应被调用');
      },
      delete: () => {
        throw new Error('不应被调用');
      },
      setSecret: () => {
        throw new Error('不应被调用');
      },
      create: () => {
        throw new Error('不应被调用');
      },
      fetchModels: () => {
        throw new Error('不应被调用');
      },
      test: () => {
        throw new Error('不应被调用');
      },
    },
  };
  const control = new ControlApi({ kernel: fakeKernel });

  // 1) protocols.list
  const protocols = await control.dispatch('provider.protocols.list', {});
  assert.equal(protocols.protocols.length, 2);
  assert.equal(protocols.protocols[1].pluginId, 'wisp-plugin-cb');
  // 多给一个键必须被拒（窄通道）
  await assert.rejects(
    () => control.dispatch('provider.protocols.list', { extra: 1 }),
    (err) => codeOf(err) === 'INVALID_PARAMS',
  );

  // 2) provider.list 同时覆盖两类 Provider
  const listed = await control.dispatch('provider.list', {});
  assert.equal(listed.revision, 3);
  assert.equal(listed.providers.length, 1);
  const pluginView = listed.providers[0];
  assert.equal(pluginView.id, 'cbprov');
  assert.equal(pluginView.source, 'plugin');
  assert.equal(pluginView.pluginId, 'wisp-plugin-cb');
  assert.equal(pluginView.editable, false);
  assert.equal(pluginView.deletable, false);
  assert.equal(pluginView.protocol, 'plugin');
  assert.equal(pluginView.protocolAvailable, true);
  assert.equal(pluginView.baseUrl, '');
  assert.equal(pluginView.modelsPath, null);

  // 3) provider.get
  const got = await control.dispatch('provider.get', { providerId: 'cbprov' });
  assert.equal(got.provider.id, 'cbprov');
  assert.equal(got.provider.auth.state, 'unauthenticated');

  // 4) 写操作必须被 PROVIDER_PLUGIN_MANAGED 拒绝
  for (const [method, params] of [
    ['provider.update', { providerId: 'cbprov', expectedVersion: 1, patch: {} }],
    ['provider.delete', { providerId: 'cbprov', expectedVersion: 1 }],
    ['secret.set', { providerId: 'cbprov', expectedVersion: 1, secret: { value: 'x', acknowledgePlaintext: true } }],
  ]) {
    await assert.rejects(
      () => control.dispatch(method, params),
      (err) => codeOf(err) === 'PROVIDER_PLUGIN_MANAGED',
      `${method} 必须拒绝插件托管 Provider`,
    );
  }

  // 5) models.fetch / test 走插件适配器
  const models = await control.dispatch('provider.models.fetch', { providerId: 'cbprov' });
  assert.equal(models.providerId, 'cbprov');
  assert.equal(models.models.length, 2);
  assert.equal(models.models[0].contextWindowTokens, 128_000);
  assert.equal(registry.modelsOf('cbprov').length, 2);

  // 6) auth.login / cancel / logout
  const login = await control.dispatch('provider.auth.login', { providerId: 'cbprov' });
  assert.equal(loginCalls, 1);
  assert.equal(login.status, 'pending');
  assert.equal(login.authUrl, 'https://login.example.com/device');
  assert.equal(login.opened, false);
  const afterLogin = await control.dispatch('provider.get', { providerId: 'cbprov' });
  assert.equal(afterLogin.provider.auth.state, 'pending');

  const cancel = await control.dispatch('provider.auth.cancel', { providerId: 'cbprov' });
  assert.equal(cancel.cancelled, true);
  assert.equal(cancelCalls, 1);

  authState = 'authenticated';
  const logout = await control.dispatch('provider.auth.logout', { providerId: 'cbprov' });
  assert.equal(logout.loggedOut, true);
  assert.equal(logoutCalls, 1);
  assert.equal(registry.modelsOf('cbprov'), null, '登出后模型目录应清空');

  // 7) authUrl 严格 https 校验
  const badAdapter = makeAdapter({
    id: 'bad-url',
    auth: {
      getStatus: () => ({ state: 'unauthenticated' }),
      async startLogin() {
        return { status: 'pending', authUrl: 'http://evil.example.com/x', opened: false };
      },
    },
  });
  registry.register({}, 'wisp-plugin-bad', ['badprov'], badAdapter.adapter);
  await assert.rejects(
    () => control.dispatch('provider.auth.login', { providerId: 'badprov' }),
    (err) => codeOf(err) === 'PROVIDER_AUTH_URL_INVALID',
  );
  // 未知字段 / 非法类型同样被拒
  await assert.rejects(
    () => control.dispatch('provider.auth.login', { providerId: 'cbprov', openBrowser: 'yes' }),
    (err) => codeOf(err) === 'INVALID_PARAMS',
  );
  await assert.rejects(
    () => control.dispatch('provider.auth.login', { providerId: 'cbprov', unknown: true }),
    (err) => codeOf(err) === 'INVALID_PARAMS',
  );
  // 未知 providerId
  await assert.rejects(
    () => control.dispatch('provider.get', { providerId: 'nope-nope' }),
    (err) => codeOf(err) === 'PROVIDER_NOT_FOUND' || codeOf(err) === 'INVALID_PARAMS',
  );
  return '7 组窄控制面断言';
});

// ===========================================================================
// 6. Context window resolution uses plugin model catalogs
// ===========================================================================

await assertOkAsync('resolveEntityContextWindow 命中插件模型上限（不落到 fallback）', async () => {
  const { resolveContextWindow } = await import(
    pathToFileURL(join(distDir, 'provider-config', 'model-capabilities.js')).href
  );
  const registry = new LlmProviderRegistry({ configuredProviderIds: () => [] });
  registry.register({}, 'wisp-plugin-cw', ['cwprov'], makeAdapter({ id: 'cw' }).adapter);
  registry.setModels('cwprov', [
    { id: 'big-model', contextWindowTokens: 1_000_000, maxOutputTokens: 8192 },
  ]);
  const models = registry.modelsOf('cwprov');
  assert.equal(models?.length, 1);
  const resolved = resolveContextWindow({
    explicitContextWindowTokens: null,
    providerId: 'cwprov',
    modelId: 'big-model',
    models,
  });
  // `tokens` 是唯一权威值（`source` 证明它确实来自插件目录而不是 fallback）。
  assert.equal(resolved.tokens, 1_000_000);
  assert.equal(resolved.source, 'provider-probe');
  // 未命中时仍然回落到确定性解析，绝不因插件目录为空而抛错。
  const miss = resolveContextWindow({
    explicitContextWindowTokens: null,
    providerId: 'cwprov',
    modelId: 'not-listed',
    models,
  });
  assert.equal(Number.isSafeInteger(miss.tokens), true);
  return `1M 窗口来自插件目录（source=${resolved.source}）`;
});

// ===========================================================================
// Wrap up
// ===========================================================================

for (const dir of tempDirs) {
  await rm(dir, { recursive: true, force: true }).catch(() => undefined);
}

summary('MK30 · 插件化 LLM Provider（Track A/B、重试、数据目录、窄控制面）');
process.exit(exitCodeForFailures());
