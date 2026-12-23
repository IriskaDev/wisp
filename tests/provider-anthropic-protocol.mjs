/**
 * Anthropic Messages 协议适配的端到端验证。
 *
 * 与 `provider-http-gateway.mjs` 同一套路：打本地 fixture 服务，
 * 断言**请求真的长成 Anthropic 要求的样子**，而不是只断言"有返回"。
 *
 * 两套协议的任何一条差异处理错都会导致请求失败或用量记错：
 *   路径 / 鉴权头 / 版本头 / system 位置 / max_tokens / 流式事件名 / 用量位置
 * 所以下面逐条验。
 */

import { createServer } from 'node:http';
import { check, eq, summary, exitCodeForFailures } from './lib/harness.mjs';
import {
  splitSystemPrompt,
  deriveMessagesUrl,
  buildAnthropicBody,
  buildAnthropicHeaders,
  parseAnthropicStream,
  ANTHROPIC_API_VERSION,
} from '../dist/provider/anthropic-protocol.js';
import { HttpGateway } from '../dist/provider/http-gateway.js';

// ---------------------------------------------------------------------------
// 1 · 纯函数
// ---------------------------------------------------------------------------
console.log('=== 1 · URL 拼接 ===');
eq(
  '裸域名补 /v1/messages',
  deriveMessagesUrl('https://api.anthropic.com'),
  'https://api.anthropic.com/v1/messages',
);
eq(
  '已带 /v1 只补 /messages',
  deriveMessagesUrl('https://api.anthropic.com/v1'),
  'https://api.anthropic.com/v1/messages',
);
eq(
  '尾斜杠不产生双斜杠',
  deriveMessagesUrl('https://api.anthropic.com/'),
  'https://api.anthropic.com/v1/messages',
);

console.log('\n=== 2 · system 提取 ===');
const split1 = splitSystemPrompt([
  { role: 'system', content: '你是助手' },
  { role: 'user', content: '你好' },
]);
eq('system 被提到顶层', split1.system, '你是助手');
eq('messages 里不再有 system', split1.messages.length, 1);
eq('剩下的消息 role 是 user', split1.messages[0].role, 'user');

const split2 = splitSystemPrompt([{ role: 'user', content: '你好' }]);
eq('没有 system 时返回 null', split2.system, null);

const split3 = splitSystemPrompt([
  { role: 'system', content: 'A' },
  { role: 'system', content: 'B' },
  { role: 'user', content: 'C' },
]);
eq('多条 system 被拼接', split3.system, 'A\n\nB');

console.log('\n=== 3 · 请求体 ===');
const body = JSON.parse(
  buildAnthropicBody({
    modelId: 'claude-sonnet-4',
    messages: [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'hi' },
    ],
    maxOutputTokens: 256,
  }),
);
eq('model 字段', body.model, 'claude-sonnet-4');
eq('max_tokens 必填且透传', body.max_tokens, 256);
eq('system 在顶层', body.system, 'sys');
eq('messages 不含 system', body.messages.length, 1);
eq('要求流式', body.stream, true);
check(
  '不带 OpenAI 的 stream_options（Anthropic 不认这个字段）',
  body.stream_options === undefined,
  JSON.stringify(body),
);

console.log('\n=== 4 · 请求头 ===');
const headers = buildAnthropicHeaders('sk-ant-test');
eq('用 x-api-key 而不是 Authorization', headers['x-api-key'], 'sk-ant-test');
check(
  '没有 Authorization 头',
  headers['authorization'] === undefined,
  JSON.stringify(Object.keys(headers)),
);
eq('带 anthropic-version', headers['anthropic-version'], ANTHROPIC_API_VERSION);
eq('版本号是 2023-06-01', ANTHROPIC_API_VERSION, '2023-06-01');

// ---------------------------------------------------------------------------
// 5 · 流式解析
// ---------------------------------------------------------------------------
console.log('\n=== 5 · 流式解析 ===');

// Anthropic 的真实事件序列（简化）
const stream = [
  'event: message_start',
  'data: {"type":"message_start","message":{"id":"msg_1","usage":{"input_tokens":15,"output_tokens":1}}}',
  '',
  'event: content_block_start',
  'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
  '',
  'event: content_block_delta',
  'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"你好"}}',
  '',
  'event: content_block_delta',
  'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"，世界"}}',
  '',
  'event: content_block_stop',
  'data: {"type":"content_block_stop","index":0}',
  '',
  'event: message_delta',
  'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":42}}',
  '',
  'event: message_stop',
  'data: {"type":"message_stop"}',
  '',
].join('\n');

const parsed = parseAnthropicStream(stream);
eq('正文拼接正确', parsed.text, '你好，世界');
eq('input_tokens 来自 message_start', parsed.usage?.inputTokens, 15);
eq('output_tokens 来自 message_delta', parsed.usage?.outputTokens, 42);
eq('meter 标为服务端上报', parsed.usage?.meter, 'server-reported');
eq('stop_reason 被记录', parsed.stopReason, 'end_turn');
eq('没有错误', parsed.errorMessage, null);

// 流内错误事件
const errorStream = [
  'data: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
  '',
].join('\n');
const errParsed = parseAnthropicStream(errorStream);
eq('流内错误被识别', errParsed.errorMessage, 'Overloaded');
eq('错误流没有正文', errParsed.text, '');

// thinking_delta 不计入正文
const thinkStream = [
  'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"内部思考"}}',
  'data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"真正的回答"}}',
  '',
].join('\n');
eq('thinking 不计入正文', parseAnthropicStream(thinkStream).text, '真正的回答');

// ---------------------------------------------------------------------------
// 6 · 真实 HTTP：走 HttpGateway 的 anthropic 分支
// ---------------------------------------------------------------------------
console.log('\n=== 6 · 真实 HTTP（anthropic 协议）===');

const received = [];
const server = createServer((req, res) => {
  let reqBody = '';
  req.on('data', (c) => {
    reqBody += c;
  });
  req.on('end', () => {
    received.push({
      method: req.method,
      url: req.url,
      headers: req.headers,
      body: reqBody,
    });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":9,"output_tokens":1}}}\n\n',
    );
    res.write(
      'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"anthropic-ok"}}\n\n',
    );
    res.write(
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":7}}\n\n',
    );
    res.end();
  });
});

await new Promise((resolve) => {
  server.listen(0, '127.0.0.1', resolve);
});
const port = server.address().port;
const baseUrl = `http://127.0.0.1:${port}`;

function fakeService(protocol) {
  return {
    store: {
      find: (id) =>
        id === 'p1'
          ? {
              id: 'p1',
              version: 1,
              connectionRevision: 1,
              displayName: 'f',
              protocol,
              baseUrl,
              modelsPath: null,
              preset: null,
              secretRef: 'ref-1',
              createdAtMs: 1,
              updatedAtMs: 1,
              modelsCache: null,
              lastModelsError: null,
            }
          : undefined,
    },
    secrets: { resolve: (ref) => (ref === 'ref-1' ? 'sk-ant-test' : null) },
  };
}

function makeRequest() {
  return {
    requestId: 'req-a',
    providerId: 'p1',
    modelId: 'claude-sonnet-4',
    messages: [
      { role: 'system', content: '你是助手' },
      { role: 'user', content: 'hi' },
    ],
    maxOutputTokens: 128,
    deadlineAt: Date.now() + 10_000,
    signal: new AbortController().signal,
  };
}

try {
  const gw = new HttpGateway({
    providerService: fakeService('anthropic-messages'),
    sleepImpl: async () => {},
  });
  const result = await gw.invoke(makeRequest());

  eq('拿回正文', result.rawText, 'anthropic-ok');
  eq('inputTokens 正确', result.usage?.inputTokens, 9);
  eq('outputTokens 正确', result.usage?.outputTokens, 7);

  const r = received[received.length - 1];
  eq('发的是 POST', r.method, 'POST');
  eq('路径是 /v1/messages（不是 /chat/completions）', r.url, '/v1/messages');
  eq('用 x-api-key', r.headers['x-api-key'], 'sk-ant-test');
  check('没有 Authorization 头', r.headers['authorization'] === undefined, '');
  eq('带 anthropic-version', r.headers['anthropic-version'], '2023-06-01');

  const sentBody = JSON.parse(r.body);
  eq('system 在顶层', sentBody.system, '你是助手');
  eq('messages 里没有 system', sentBody.messages.length, 1);
  eq('max_tokens 有值', sentBody.max_tokens, 128);
  check('不带 stream_options', sentBody.stream_options === undefined, r.body.slice(0, 200));
  check('请求体里没有密钥字样', !r.body.includes('sk-ant-test'), r.body.slice(0, 200));

  // -------------------------------------------------------------------------
  // 7 · 对照：同一份请求走 openai 协议，路径与头必须不同
  // -------------------------------------------------------------------------
  console.log('\n=== 7 · 协议分派对照 ===');
  const gwOai = new HttpGateway({
    providerService: fakeService('openai-compatible'),
    sleepImpl: async () => {},
  });
  // fixture 只会回 Anthropic 格式，这里只关心"请求长什么样"，
  // 因此不判返回值，直接看服务端收到的内容
  await gwOai.invoke(makeRequest()).catch(() => undefined);
  const oai = received[received.length - 1];
  eq('openai 走 /chat/completions', oai.url, '/chat/completions');
  eq('openai 用 Bearer', oai.headers['authorization'], 'Bearer sk-ant-test');
  check('openai 没有 x-api-key', oai.headers['x-api-key'] === undefined, '');
  check('openai 没有 anthropic-version', oai.headers['anthropic-version'] === undefined, '');
  const oaiBody = JSON.parse(oai.body);
  check('openai 把 system 放在 messages 里', oaiBody.messages.length === 2, JSON.stringify(oaiBody.messages));
  eq('openai 带 stream_options', oaiBody.stream_options?.include_usage, true);

  console.log('\n=== 8 · Anthropic reasoningEffort 映射 ===');
  const antMax = JSON.parse(
    buildAnthropicBody({
      modelId: 'claude-sonnet-4',
      messages: [{ role: 'user', content: 'hi' }],
      maxOutputTokens: null,
      reasoningEffort: 'max',
    }),
  );
  eq('maxOutputTokens=null + max -> thinking.type=enabled', antMax.thinking?.type, 'enabled');
  eq('maxOutputTokens=null + max -> budget_tokens=16384', antMax.thinking?.budget_tokens, 16384);
  eq('maxOutputTokens=null + max -> max_tokens=20480', antMax.max_tokens, 20480);

  const antClamped = JSON.parse(
    buildAnthropicBody({
      modelId: 'claude-sonnet-4',
      messages: [{ role: 'user', content: 'hi' }],
      maxOutputTokens: 4096,
      reasoningEffort: 'high',
    }),
  );
  eq('maxOutputTokens=4096 + high -> budget_tokens=3072', antClamped.thinking?.budget_tokens, 3072);
  eq('maxOutputTokens=4096 -> max_tokens=4096', antClamped.max_tokens, 4096);

  const antNone = JSON.parse(
    buildAnthropicBody({
      modelId: 'claude-sonnet-4',
      messages: [{ role: 'user', content: 'hi' }],
      maxOutputTokens: null,
      reasoningEffort: 'none',
    }),
  );
  check('reasoningEffort=none 不带 thinking 字段', antNone.thinking === undefined, JSON.stringify(antNone));

  const antForcedTool = JSON.parse(
    buildAnthropicBody({
      modelId: 'claude-sonnet-4',
      messages: [{ role: 'user', content: 'hi' }],
      maxOutputTokens: null,
      reasoningEffort: 'high',
      tools: [
        {
          name: 'ping',
          description: 'ping',
          parameters: { type: 'object', properties: {} },
        },
      ],
      toolChoice: 'required',
    }),
  );
  check(
    'toolChoice=required 时不启用 thinking，避免 Anthropic 400',
    antForcedTool.thinking === undefined,
    JSON.stringify(antForcedTool),
  );

  const antPriorToolUse = JSON.parse(
    buildAnthropicBody({
      modelId: 'claude-sonnet-4',
      messages: [
        { role: 'user', content: 'hi' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [{ callId: 'tc_1', name: 'ping', arguments: {} }],
        },
        { role: 'tool', callId: 'tc_1', content: '{"ok":true}' },
      ],
      maxOutputTokens: null,
      reasoningEffort: 'high',
      tools: [
        {
          name: 'ping',
          description: 'ping',
          parameters: { type: 'object', properties: {} },
        },
      ],
    }),
  );
  check(
    '历史消息含 assistant tool_use 时不启用 thinking，避免缺少 signature 报 400',
    antPriorToolUse.thinking === undefined,
    JSON.stringify(antPriorToolUse),
  );

  // 8 · Anthropic cache_control 断点、signed thinking 回放、cache usage 解析与 DeepSeek Anthropic 映射
  const bigSystem = '规则文本 '.repeat(1200);
  const antCachedBody = JSON.parse(
    buildAnthropicBody({
      modelId: 'claude-sonnet-4-5',
      messages: [
        { role: 'system', content: bigSystem },
        { role: 'user', content: '先看周边' },
        {
          role: 'assistant',
          content: '',
          reasoning: '准备观察地形',
          reasoningSignature: 'sig-abc-123',
          toolCalls: [{ callId: 'tc_sig', name: 'mc_observe', arguments: {} }],
        },
        { role: 'tool', toolCallId: 'tc_sig', name: 'mc_observe', content: '{"ok":true}' },
        { role: 'assistant', content: '已检查完毕。' },
        { role: 'user', content: '继续下一步' },
      ],
      maxOutputTokens: null,
      reasoningEffort: 'high',
      tools: [
        {
          name: 'mc_observe',
          description: 'observe',
          parameters: { type: 'object', properties: {} },
        },
      ],
    }),
  );
  check(
    '非 DeepSeek 且前缀 >= 1024 tokens 时 system 转为带 ephemeral cache_control 的块',
    Array.isArray(antCachedBody.system) && antCachedBody.system[0]?.cache_control?.type === 'ephemeral',
    JSON.stringify(antCachedBody.system),
  );
  check(
    'tools 末项带 ephemeral cache_control',
    antCachedBody.tools?.[0]?.cache_control?.type === 'ephemeral',
    JSON.stringify(antCachedBody.tools),
  );
  check(
    '历史倒数第二条 user 消息末块带 ephemeral cache_control',
    antCachedBody.messages?.[2]?.content?.[0]?.cache_control?.type === 'ephemeral',
    JSON.stringify(antCachedBody.messages?.[2]),
  );
  check(
    '带 signature 的历史 tool_use 保留 thinking 启用并原样回放 thinking+signature 块',
    antCachedBody.thinking?.type === 'enabled' &&
      antCachedBody.messages?.[1]?.content?.[0]?.type === 'thinking' &&
      antCachedBody.messages?.[1]?.content?.[0]?.signature === 'sig-abc-123',
    JSON.stringify(antCachedBody.messages?.[1]),
  );

  // DeepSeek Anthropic 端不加 cache_control，且通过 output_config.effort 传参
  const dsAntBody = JSON.parse(
    buildAnthropicBody({
      modelId: 'deepseek-flash',
      baseUrl: 'https://api.deepseek.com/anthropic',
      messages: [
        { role: 'system', content: bigSystem },
        { role: 'user', content: '查一下周围' },
        {
          role: 'assistant',
          content: '',
          reasoning: '准备思考',
          toolCalls: [{ callId: 'tc_ds', name: 'mc_observe', arguments: {} }],
        },
        { role: 'tool', toolCallId: 'tc_ds', name: 'mc_observe', content: '{"ok":true}' },
      ],
      maxOutputTokens: null,
      reasoningEffort: 'low',
      tools: [{ name: 'mc_observe', description: 'obs', parameters: { type: 'object', properties: {} } }],
    }),
  );
  check(
    'DeepSeek Anthropic 端不注入 Anthropic 专有 cache_control 并透传 output_config.effort=low',
    typeof dsAntBody.system === 'string' &&
      dsAntBody.tools?.[0]?.cache_control === undefined &&
      dsAntBody.output_config?.effort === 'low' &&
      dsAntBody.messages?.[1]?.content?.[0]?.type === 'thinking',
    JSON.stringify(dsAntBody),
  );

  // Anthropic SSE 解析 signature_delta + cache_read/cache_creation_input_tokens
  const antCacheStream = [
    'data: {"type":"message_start","message":{"usage":{"input_tokens":500,"output_tokens":1,"cache_read_input_tokens":18000,"cache_creation_input_tokens":1200}}}',
    'data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":"先想想"}}',
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig_part_1"}}',
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"_part_2"}}',
    'data: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":"好的"}}',
    'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":35}}',
  ].join('\n');
  const antParsed = parseAnthropicStream(antCacheStream);
  eq('Anthropic inputTokens 含未命中+命中+写入总和', antParsed.usage?.inputTokens, 19700);
  eq('Anthropic cacheReadTokens 正确解析', antParsed.usage?.cacheReadTokens, 18000);
  eq('Anthropic cacheWriteTokens 正确解析', antParsed.usage?.cacheWriteTokens, 1200);
  eq('Anthropic reasoningSignature 拼接正确', antParsed.reasoningSignature, 'sig_part_1_part_2');
  eq('signature_delta 不污染正文', antParsed.text, '好的');
  eq('signature_delta 不污染推理文本', antParsed.reasoning, '先想想');

  // DeepSeek defer_loading + 多轮 Append-Only cache_control 断点放置
  const dsDeferBody = JSON.parse(
    buildAnthropicBody({
      modelId: 'deepseek-flash',
      baseUrl: 'https://api.deepseek.com/anthropic',
      messages: [
        { role: 'system', content: bigSystem },
        { role: 'user', content: 'check' },
      ],
      maxOutputTokens: null,
      tools: [
        { name: 'mc_observe', description: 'obs', parameters: { type: 'object', properties: {} }, deferLoading: true },
        { name: 'mc_say', description: 'say', parameters: { type: 'object', properties: {} } },
      ],
    }),
  );
  check(
    'DeepSeek Anthropic 端按 tool.deferLoading 序列化 defer_loading: true',
    dsDeferBody.tools?.[0]?.defer_loading === true &&
      dsDeferBody.tools?.[1]?.defer_loading === undefined,
    JSON.stringify(dsDeferBody.tools),
  );

  const claudeAppendBody = JSON.parse(
    buildAnthropicBody({
      modelId: 'claude-sonnet-4-20250514',
      baseUrl: 'https://api.anthropic.com',
      messages: [
        { role: 'system', content: bigSystem },
        { role: 'user', content: 'turn0 trigger' },
        { role: 'assistant', content: 'turn0 reply' },
        { role: 'user', content: 'turn1 delta' },
        { role: 'assistant', content: 'turn1 reply' },
        { role: 'user', content: 'turn2 delta' },
      ],
      maxOutputTokens: null,
      tools: [
        { name: 'mc_observe', description: 'obs', parameters: { type: 'object', properties: {} }, deferLoading: true },
      ],
    }),
  );
  check(
    '非 DeepSeek Claude 不传 defer_loading 且在倒数第二条 user 消息打上 ephemeral 断点',
    claudeAppendBody.tools?.[0]?.defer_loading === undefined &&
      claudeAppendBody.tools?.[0]?.cache_control?.type === 'ephemeral' &&
      Array.isArray(claudeAppendBody.messages?.[2]?.content) &&
      claudeAppendBody.messages[2].content.at(-1)?.cache_control?.type === 'ephemeral' &&
      typeof claudeAppendBody.messages?.[4]?.content === 'string',
    JSON.stringify({ tools: claudeAppendBody.tools, msgs: claudeAppendBody.messages }),
  );
} finally {
  await new Promise((resolve) => {
    server.close(resolve);
  });
  // close 的回调触发时，内部仍有 pending 的 handle；立刻 process.exit
  // 会撞上 libuv 的 "handle->flags & UV_HANDLE_CLOSING" 断言（Windows 上表现为 exit 1）。
  // 让出一个 tick，给它收尾的机会。
  await new Promise((resolve) => setTimeout(resolve, 50));
}

summary('Anthropic协议');
process.exit(exitCodeForFailures());
