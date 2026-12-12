/**
 * 真实 HTTP 网关的端到端验证。
 *
 * 所有用例都打**本地 fixture 服务**，不联网、不用真实 Key。
 * 目的是证明网关真的会：读配置 → 拼 URL → 带密钥 → 发 POST → 解析 SSE → 报出用量。
 *
 * 判别力说明：fixture 会把收到的请求方法 / 路径 / 鉴权头 / 请求体记录下来，
 * 断言这些内容 —— 只断言"有返回"的话，网关就算发了个空 GET 也能过。
 */

import { createServer } from 'node:http';
import { check, eq, summary, exitCodeForFailures, skip } from './lib/harness.mjs';
import { HttpGateway, deriveChatCompletionsUrl, parseSseChunks } from '../dist/provider/http-gateway.js';

// ---------------------------------------------------------------------------
// 纯函数：URL 拼接
// ---------------------------------------------------------------------------
console.log('=== 1 · URL 拼接 ===');
eq(
  '标准 baseUrl 拼出 /chat/completions',
  deriveChatCompletionsUrl('https://api.example.com/v1'),
  'https://api.example.com/v1/chat/completions',
);
eq(
  '带尾斜杠不多出双斜杠',
  deriveChatCompletionsUrl('https://api.example.com/v1/'),
  'https://api.example.com/v1/chat/completions',
);
eq(
  '带多级路径',
  deriveChatCompletionsUrl('https://api.example.com/compatible-mode/v1'),
  'https://api.example.com/compatible-mode/v1/chat/completions',
);

// ---------------------------------------------------------------------------
// 纯函数：SSE 解析
// ---------------------------------------------------------------------------
console.log('\n=== 2 · SSE 解析 ===');

const sseBasic = [
  'data: {"choices":[{"delta":{"content":"你好"}}]}',
  'data: {"choices":[{"delta":{"content":"，世界"}}]}',
  'data: [DONE]',
  '',
].join('\n');
eq('拼接多块 delta', parseSseChunks(sseBasic).text, '你好，世界');
eq('没有 usage 块时如实返回 null', parseSseChunks(sseBasic).usage, null);

const sseUsage = [
  'data: {"choices":[{"delta":{"content":"hi"}}]}',
  'data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":34}}',
  'data: [DONE]',
  '',
].join('\n');
const parsedUsage = parseSseChunks(sseUsage);
eq('usage 的 inputTokens', parsedUsage.usage?.inputTokens, 12);
eq('usage 的 outputTokens', parsedUsage.usage?.outputTokens, 34);
eq('usage 的 meter 标为服务端上报', parsedUsage.usage?.meter, 'server-reported');

// 坏块不能让整轮失败
const sseWithJunk = [
  'data: {"choices":[{"delta":{"content":"A"}}]}',
  'data: {this is not json}',
  'data: {"choices":[{"delta":{"content":"B"}}]}',
  'data: [DONE]',
  '',
].join('\n');
eq('单个坏块被跳过，前后内容仍拼接', parseSseChunks(sseWithJunk).text, 'AB');

// ---------------------------------------------------------------------------
// 本地 fixture 服务
// ---------------------------------------------------------------------------
console.log('\n=== 3 · 真实 HTTP 调用（本地 fixture）===');

/** 记录 fixture 收到的请求，用于断言网关真的发了什么。 */
const received = [];
let nextBehavior = 'ok';

const server = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => {
    body += c;
  });
  req.on('end', () => {
    received.push({
      method: req.method,
      url: req.url,
      auth: req.headers['authorization'] ?? null,
      contentType: req.headers['content-type'] ?? null,
      body,
    });

    if (nextBehavior === 'fail500') {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end('{"error":"boom"}');
      return;
    }
    if (nextBehavior === 'fail400') {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end('{"error":"bad model"}');
      return;
    }
    if (nextBehavior === 'empty') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: [DONE]\n\n');
      return;
    }
    if (nextBehavior === 'slow-stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const parts = ['s1-', 's2-', 's3-', 's4-', 's5'];
      let idx = 0;
      let timer = null;
      const sendNext = () => {
        if (res.destroyed || res.writableEnded) return;
        if (idx < parts.length) {
          res.write(`data: {"choices":[{"delta":{"content":"${parts[idx]}"}}]}\n\n`);
          idx += 1;
          timer = setTimeout(sendNext, 25);
        } else {
          res.write('data: {"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":5}}\n\n');
          res.write('data: [DONE]\n\n');
          res.end();
        }
      };
      res.on('close', () => {
        if (timer !== null) clearTimeout(timer);
      });
      sendNext();
      return;
    }
    if (nextBehavior === 'stalled-stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"partial-"}}]}\n\n');
      const fallbackEnd = setTimeout(() => {
        if (!res.writableEnded) res.end();
      }, 5000);
      res.on('close', () => {
        clearTimeout(fallbackEnd);
        if (!res.writableEnded) res.end();
      });
      return;
    }

    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"content":"fixture"}}]}\n\n');
    res.write('data: {"choices":[{"delta":{"content":"-ok"}}]}\n\n');
    res.write('data: {"choices":[],"usage":{"prompt_tokens":7,"completion_tokens":11}}\n\n');
    res.write('data: [DONE]\n\n');
    res.end();
  });
});

await new Promise((resolve) => {
  server.listen(0, '127.0.0.1', resolve);
});
const port = /** @type {any} */ (server.address()).port;
const baseUrl = `http://127.0.0.1:${String(port)}/v1`;

/** 最小可用的 ProviderService 替身：只需要 store.find 与 secrets.resolve。 */
function fakeService(overrides = {}) {
  const record = {
    id: 'p1',
    version: 1,
    connectionRevision: 1,
    displayName: 'fixture',
    protocol: 'openai-compatible',
    baseUrl,
    modelsPath: null,
    preset: null,
    secretRef: 'ref-1',
    createdAtMs: 1,
    updatedAtMs: 1,
    modelsCache: null,
    lastModelsError: null,
    ...overrides,
  };
  return {
    store: { find: (id) => (id === 'p1' ? record : undefined) },
    secrets: { resolve: (ref) => (ref === 'ref-1' ? 'sk-fixture-secret' : null) },
  };
}

function makeRequest(signal = new AbortController().signal) {
  return {
    requestId: 'req-1',
    providerId: 'p1',
    modelId: 'fixture-model',
    messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'hello' }],
    maxOutputTokens: 128,
    deadlineAt: Date.now() + 10_000,
    signal,
  };
}

try {
  // ---- 3.1 正常路径 ----
  const gw = new HttpGateway({
    providerService: /** @type {any} */ (fakeService()),
    sleepImpl: async () => {},
  });
  const result = await gw.invoke(makeRequest());

  eq('拿回模型输出', result.rawText, 'fixture-ok');
  eq('拿回真实用量 inputTokens', result.usage?.inputTokens, 7);
  eq('拿回真实用量 outputTokens', result.usage?.outputTokens, 11);

  const first = received[received.length - 1];
  eq('发的是 POST', first.method, 'POST');
  eq('拼到了 /chat/completions', first.url, '/v1/chat/completions');
  eq('带上了 Bearer 密钥', first.auth, 'Bearer sk-fixture-secret');
  eq('声明了 JSON 请求体', first.contentType, 'application/json');

  const sentBody = JSON.parse(first.body);
  eq('请求体带 model', sentBody.model, 'fixture-model');
  eq('请求体要求流式', sentBody.stream, true);
  eq('请求体要求返回用量', sentBody.stream_options?.include_usage, true);
  eq('请求体透传 max_tokens', sentBody.max_tokens, 128);
  eq('请求体带了消息数组', Array.isArray(sentBody.messages) && sentBody.messages.length, 2);
  check(
    '请求体里没有任何密钥字样（密钥只在 header）',
    !first.body.includes('sk-fixture-secret'),
    first.body.slice(0, 200),
  );

  // ---- 3.2 400 不可重试 ----
  nextBehavior = 'fail400';
  const before400 = received.length;
  let err400 = null;
  try {
    await gw.invoke(makeRequest());
  } catch (err) {
    err400 = err;
  }
  check('400 会抛错', err400 !== null, String(err400));
  check('400 的错误信息含状态码', String(err400?.message).includes('400'), String(err400?.message));
  eq('400 不重试（只发了 1 次）', received.length - before400, 1);

  // ---- 3.3 500 会重试 ----
  nextBehavior = 'fail500';
  const before500 = received.length;
  let err500 = null;
  try {
    await gw.invoke(makeRequest());
  } catch (err) {
    err500 = err;
  }
  check('500 重试后仍失败会抛错', err500 !== null, String(err500));
  eq('500 重试了（共 3 次 = 1 次 + 2 次重试）', received.length - before500, 3);

  // ---- 3.4 空响应不能当成"合法的沉默" ----
  nextBehavior = 'empty';
  let errEmpty = null;
  try {
    await gw.invoke(makeRequest());
  } catch (err) {
    errEmpty = err;
  }
  check('空响应会抛错（沉默应由模型输出表达，不是空响应）', errEmpty !== null, String(errEmpty));
  check(
    '空响应错误信息可读',
    String(errEmpty?.message).includes('空内容'),
    String(errEmpty?.message),
  );

  // ---- 3.5 未配置密钥时根本不发请求 ----
  nextBehavior = 'ok';
  const noKeyGw = new HttpGateway({
    providerService: /** @type {any} */ (fakeService({ secretRef: null })),
    sleepImpl: async () => {},
  });
  const beforeNoKey = received.length;
  let errNoKey = null;
  try {
    await noKeyGw.invoke(makeRequest());
  } catch (err) {
    errNoKey = err;
  }
  check('没有密钥引用时抛错', errNoKey !== null, String(errNoKey));
  eq('没有密钥时一次请求都没发', received.length - beforeNoKey, 0);

  // ---- 3.6 提供商不存在 ----
  const ghostGw = new HttpGateway({
    providerService: /** @type {any} */ (fakeService()),
    sleepImpl: async () => {},
  });
  let errGhost = null;
  try {
    await ghostGw.invoke({ ...makeRequest(), providerId: 'nope' });
  } catch (err) {
    errGhost = err;
  }
  check('提供商不存在时抛错', errGhost !== null, String(errGhost));

  // ---- 3.7 取消 ----
  const ac = new AbortController();
  nextBehavior = 'ok';
  const abortPromise = gw.invoke(makeRequest(ac.signal)).catch((err) => err);
  ac.abort();
  const abortResult = await abortPromise;
  check(
    '取消后抛 AbortError',
    abortResult instanceof Error && abortResult.name === 'AbortError',
    String(abortResult),
  );

  // ---- 3.8 无限 deadlineAt + 持续流式分片不断回调 onActivity ----
  nextBehavior = 'slow-stream';
  let slowActivityCount = 0;
  const slowResult = await gw.invoke({
    ...makeRequest(),
    deadlineAt: Number.POSITIVE_INFINITY,
    onActivity: () => {
      slowActivityCount += 1;
    },
  });
  eq('无限截止期仍能完整收集慢速 SSE 分片', slowResult.rawText, 's1-s2-s3-s4-s5');
  eq('慢速 SSE 携带最终用量', slowResult.usage?.outputTokens, 5);
  check(
    '每次收到响应与数据分片都会触发 onActivity 回调',
    slowActivityCount >= 5,
    String(slowActivityCount),
  );

  // ---- 3.9 静默卡死 SSE 可被基于 onActivity 的空闲计时器快速中止 ----
  nextBehavior = 'stalled-stream';
  const idleAc = new AbortController();
  let stalledActivityCount = 0;
  let idleTimer = setTimeout(() => idleAc.abort(), 80);
  const resetIdle = () => {
    stalledActivityCount += 1;
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => idleAc.abort(), 80);
  };
  let stalledErr = null;
  try {
    await gw.invoke({
      ...makeRequest(idleAc.signal),
      deadlineAt: Number.POSITIVE_INFINITY,
      onActivity: resetIdle,
    });
  } catch (err) {
    stalledErr = err;
  } finally {
    clearTimeout(idleTimer);
  }
  check(
    '静默卡死 SSE 触发空闲中止 AbortError',
    stalledErr instanceof Error && stalledErr.name === 'AbortError',
    String(stalledErr),
  );
  check(
    '卡死前首包曾触发过 onActivity 才进入静默等待',
    stalledActivityCount >= 1,
    String(stalledActivityCount),
  );
} finally {
  server.closeAllConnections?.();
  await new Promise((resolve) => {
    server.close(resolve);
  });
}

// ---------------------------------------------------------------------------
// 4 · 接线验证：网关必须真的被内核装配，而不是躺在仓库里没人用
// ---------------------------------------------------------------------------
console.log('\n=== 4 · 内核接线 ===');

const { Kernel } = await import('../dist/kernel/kernel.js');
const { mkdtemp, rm } = await import('node:fs/promises');
const { tmpdir } = await import('node:os');
const { join } = await import('node:path');

const dataDir = await mkdtemp(join(tmpdir(), 'wisp-gw-wire-'));
try {
  // 4.1 默认（不开启）：只有 stub，没有动态网关
  const plain = new Kernel({ dataDir, testMode: true, stubMode: 'respond' });
  await plain.start();
  const plainReg = plain.registry();
  eq('默认只注册了 stub', plainReg.ids().join(','), 'stub');
  check(
    '默认没有动态网关（不会偷偷触网）',
    plainReg.has('any-provider') === false,
    plainReg.ids().join(','),
  );
  await plain.stop();

  // 4.2 显式开启：动态网关就位，且任意 providerId 都能解析到它
  const withHttp = new Kernel({ dataDir, testMode: true, useHttpGateway: true });
  await withHttp.start();
  const httpReg = withHttp.registry();
  check(
    '开启后注册了动态网关',
    httpReg.ids().includes('<dynamic>'),
    httpReg.ids().join(','),
  );
  const resolved = httpReg.resolve('some-user-configured-provider');
  check(
    '未单独注册的 providerId 会回落到动态网关',
    resolved !== undefined && resolved.constructor.name === 'HttpGateway',
    resolved === undefined ? 'undefined' : resolved.constructor.name,
  );
  check(
    'stub 仍可直接解析（精确注册优先）',
    httpReg.resolve('stub')?.constructor.name === 'StubGateway',
    String(httpReg.resolve('stub')?.constructor.name),
  );
  await withHttp.stop();
} finally {
  await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
}

summary('第2步-真实网关');
process.exit(exitCodeForFailures());
