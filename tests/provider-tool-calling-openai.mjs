/**
 * OpenAI Chat Completions 原生 Tool Calling SSE + LlmProtocolRegistry + StubGateway 扩展验证。
 *
 * 全部打本地 `node:http` mock 服务，零外部网络请求。
 * 覆盖：
 *   1. 请求体序列化（`tools`、`tool_choice`、`stream: true`、`assistant.toolCalls`、`role: 'tool'`）
 *   2. 多 chunk 任意分片 JSON `delta.tool_calls[i].function.arguments` 拼接
 *   3. 单响应并行多工具（含乱序 index、text + tool_calls 并存、零参空串）
 *   4. 纯 tool_calls 无正文允许通过（不触发空响应失败），纯空白无工具仍失败
 *   5. 非法 JSON arguments 不抛异常，标记 `parseError` + `rawArguments` + `arguments: null`
 *   6. `LlmProtocolRegistry.register()` 自定义协议注册、分派、幂等注销与内置协议恢复
 *   7. `StubGateway` 结构化 scripted `toolCalls` / `usage`、旧 JSON 对象兼容、`requests`/`lastRequest` 快照隔离
 */

import { createServer } from 'node:http';
import { check, eq, summary, exitCodeForFailures } from './lib/harness.mjs';
import {
  HttpGateway,
  buildOpenAiBody,
  parseSseChunks,
} from '../dist/provider/http-gateway.js';
import {
  LlmProtocolRegistry,
  createDefaultProtocolRegistry,
} from '../dist/provider/protocol-registry.js';
import { StubGateway } from '../dist/provider/index.js';

const SAMPLE_TOOLS = [
  {
    name: 'mc_observe',
    description: '观察周围环境',
    parameters: {
      type: 'object',
      properties: {
        radius: { type: 'integer', minimum: 1, maximum: 64 },
        includeBlocks: { type: 'boolean' },
      },
      required: ['radius'],
      additionalProperties: false,
    },
  },
  {
    name: 'mc_say',
    description: '在游戏内发言',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', minLength: 1 },
      },
      required: ['text'],
      additionalProperties: false,
    },
  },
];

// ---------------------------------------------------------------------------
// 1 · 请求体序列化（纯函数）
// ---------------------------------------------------------------------------
console.log('=== 1 · OpenAI 请求体序列化 ===');

const bodyWithTools = JSON.parse(
  buildOpenAiBody({
    modelId: 'gpt-test',
    messages: [
      { role: 'system', content: '你是伙伴' },
      { role: 'user', content: '看看周围并打个招呼' },
      {
        role: 'assistant',
        content: '',
        toolCalls: [
          { callId: 'call_1', name: 'mc_observe', arguments: { radius: 16, includeBlocks: false } },
        ],
      },
      {
        role: 'tool',
        toolCallId: 'call_1',
        name: 'mc_observe',
        content: '{"position":{"x":1,"y":64,"z":2}}',
      },
    ],
    tools: SAMPLE_TOOLS,
    toolChoice: 'required',
    maxOutputTokens: 512,
  }),
);

eq('始终保持 stream=true', bodyWithTools.stream, true);
eq('保留 stream_options.include_usage=true', bodyWithTools.stream_options?.include_usage, true);
eq('max_tokens 透传', bodyWithTools.max_tokens, 512);
eq('tool_choice 序列化为 required', bodyWithTools.tool_choice, 'required');
eq('tools 数量正确', bodyWithTools.tools?.length, 2);
eq('tools[0].type 为 function', bodyWithTools.tools?.[0]?.type, 'function');
eq('tools[0].function.name', bodyWithTools.tools?.[0]?.function?.name, 'mc_observe');
eq(
  'tools[0].function.parameters 完整透传',
  bodyWithTools.tools?.[0]?.function?.parameters?.required?.[0],
  'radius',
);
eq('messages 长度保持 4 条', bodyWithTools.messages?.length, 4);
eq('assistant 空正文带 toolCalls 时 content 为 null', bodyWithTools.messages?.[2]?.content, null);
eq(
  'assistant.tool_calls[0].id 正确',
  bodyWithTools.messages?.[2]?.tool_calls?.[0]?.id,
  'call_1',
);
eq(
  'assistant.tool_calls[0].function.arguments 序列化为 JSON 字符串',
  bodyWithTools.messages?.[2]?.tool_calls?.[0]?.function?.arguments,
  '{"radius":16,"includeBlocks":false}',
);
eq('tool 消息 role=tool', bodyWithTools.messages?.[3]?.role, 'tool');
eq('tool 消息 tool_call_id 正确', bodyWithTools.messages?.[3]?.tool_call_id, 'call_1');
eq(
  'tool 消息 content 原样透传',
  bodyWithTools.messages?.[3]?.content,
  '{"position":{"x":1,"y":64,"z":2}}',
);

const bodyNoTools = JSON.parse(
  buildOpenAiBody({
    modelId: 'gpt-test',
    messages: [{ role: 'user', content: 'hi' }],
    tools: [],
    toolChoice: 'auto',
    maxOutputTokens: null,
  }),
);
check('空 tools 不输出 tools 字段', bodyNoTools.tools === undefined, JSON.stringify(bodyNoTools));
check(
  '空 tools 不输出 tool_choice 字段',
  bodyNoTools.tool_choice === undefined,
  JSON.stringify(bodyNoTools),
);
check(
  'maxOutputTokens=null 不输出 max_tokens 字段',
  bodyNoTools.max_tokens === undefined,
  JSON.stringify(bodyNoTools),
);

// ---------------------------------------------------------------------------
// 2 · SSE 流式解析（分片 JSON / 多工具 / 文本+工具 / 非法 JSON / finish_reason）
// ---------------------------------------------------------------------------
console.log('\n=== 2 · OpenAI SSE 流式解析 ===');

// 2.1 多 chunk 跨片 JSON + 中文 + 两个并行工具（且 index 乱序到达）
const sseParallelSplit = [
  'data: {"choices":[{"index":0,"delta":{"role":"assistant","content":"先看看再说话。"}}]}',
  'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":1,"id":"call_b","type":"function","function":{"name":"mc_say","arguments":"{\\"text\\":\\"你好"}}]}}]}',
  'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_a","type":"function","function":{"name":"mc_observe","arguments":""}}]}}]}',
  'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"rad"}}]}}]}',
  'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":1,"function":{"arguments":"，世界！\\"}"}}]}}]}',
  'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"ius\\":12,\\"includeBlocks\\":true}"}}]}}]}',
  'data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}',
  'data: {"choices":[],"usage":{"prompt_tokens":80,"completion_tokens":35}}',
  'data: [DONE]',
  '',
].join('\n');

const parsedParallel = parseSseChunks(sseParallelSplit);
eq('text + toolCalls 并存时保留正文', parsedParallel.text, '先看看再说话。');
eq('并行多工具数量 = 2', parsedParallel.toolCalls.length, 2);
eq('按 index 升序排列：[0] 为 call_a', parsedParallel.toolCalls[0]?.callId, 'call_a');
eq('[0].name 为 mc_observe', parsedParallel.toolCalls[0]?.name, 'mc_observe');
eq('[0].arguments.radius 拼接并解析正确', parsedParallel.toolCalls[0]?.arguments?.radius, 12);
eq(
  '[0].arguments.includeBlocks 解析正确',
  parsedParallel.toolCalls[0]?.arguments?.includeBlocks,
  true,
);
eq('[0] 无 parseError', parsedParallel.toolCalls[0]?.parseError, undefined);
eq('[1] 为 call_b', parsedParallel.toolCalls[1]?.callId, 'call_b');
eq('[1].name 为 mc_say', parsedParallel.toolCalls[1]?.name, 'mc_say');
eq('[1].arguments.text 中文跨片拼接正确', parsedParallel.toolCalls[1]?.arguments?.text, '你好，世界！');
eq('finish_reason=tool_calls 映射为 tool_use', parsedParallel.stopReason, 'tool_use');
eq('usage.inputTokens 正确', parsedParallel.usage?.inputTokens, 80);
eq('usage.outputTokens 正确', parsedParallel.usage?.outputTokens, 35);

// 2.2 零参工具（arguments 为空串）
const sseEmptyArgs = [
  'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_status","type":"function","function":{"name":"mc_status","arguments":""}}]}}]}',
  'data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}',
  'data: [DONE]',
  '',
].join('\n');
const parsedEmptyArgs = parseSseChunks(sseEmptyArgs);
eq('空串 arguments 视为 {}', JSON.stringify(parsedEmptyArgs.toolCalls[0]?.arguments), '{}');
eq('空串 arguments 无 parseError', parsedEmptyArgs.toolCalls[0]?.parseError, undefined);

// 2.3 非法 JSON arguments 不抛异常，标记 parseError + rawArguments
const sseBadJson = [
  'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_bad","type":"function","function":{"name":"mc_observe","arguments":"{\\"radius\\":"}}]}}]}',
  'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"not_a_num}"}}]}}]}',
  'data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}',
  'data: [DONE]',
  '',
].join('\n');
const parsedBadJson = parseSseChunks(sseBadJson);
eq('非法 JSON 仍返回 1 条 ToolCall（不抛异常）', parsedBadJson.toolCalls.length, 1);
eq('非法 JSON 的 arguments 为 null', parsedBadJson.toolCalls[0]?.arguments, null);
check(
  '非法 JSON 填充 parseError',
  typeof parsedBadJson.toolCalls[0]?.parseError === 'string' &&
    parsedBadJson.toolCalls[0].parseError.length > 0,
  String(parsedBadJson.toolCalls[0]?.parseError),
);
eq(
  '非法 JSON 保留原始 rawArguments',
  parsedBadJson.toolCalls[0]?.rawArguments,
  '{"radius":not_a_num}',
);

// 2.4 finish_reason 映射（length -> max_tokens, stop -> end_turn）
eq(
  'finish_reason=length 映射为 max_tokens',
  parseSseChunks('data: {"choices":[{"delta":{"content":"截断"},"finish_reason":"length"}]}\n').stopReason,
  'max_tokens',
);
eq(
  'finish_reason=stop 映射为 end_turn',
  parseSseChunks('data: {"choices":[{"delta":{"content":"结束"},"finish_reason":"stop"}]}\n').stopReason,
  'end_turn',
);

// 2.5 F10 回归：SSE 流内 error 立即返回 errorMessage，不提交半截正文
const sseMidErrorObj = [
  'data: {"choices":[{"delta":{"content":"半截正文"}}]}',
  'data: {"error":{"message":"upstream overloaded","type":"server_error"}}',
  'data: {"choices":[{"delta":{"content":"后续忽略"}}]}',
  '',
].join('\n');
const parsedMidErr = parseSseChunks(sseMidErrorObj);
eq('SSE 流内 error 对象提取 errorMessage', parsedMidErr.errorMessage, 'upstream overloaded');
eq('SSE 流内 error 不返回半截正文', parsedMidErr.text, '');

const parsedMidErrStr = parseSseChunks('data: {"error":"rate limit hit"}\n');
eq('SSE 流内 error 字符串提取 errorMessage', parsedMidErrStr.errorMessage, 'rate limit hit');

// 2.6 F10 回归：省略 index 的多 tool_calls 不互相覆盖，且无 id 续片准确拼到当前工具
const sseNoIndexMultiTool = [
  'data: {"choices":[{"delta":{"tool_calls":[{"id":"call_ni_1","type":"function","function":{"name":"mc_observe","arguments":"{\\"rad"}}]}}]}',
  'data: {"choices":[{"delta":{"tool_calls":[{"function":{"arguments":"ius\\":9}"}}]}}]}',
  'data: {"choices":[{"delta":{"tool_calls":[{"id":"call_ni_2","type":"function","function":{"name":"mc_say","arguments":"{\\"text\\":\\"hi"}}]}}]}',
  'data: {"choices":[{"delta":{"tool_calls":[{"function":{"arguments":"!\\"}"}}]}}]}',
  'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}',
  'data: [DONE]',
  '',
].join('\n');
const parsedNoIdx = parseSseChunks(sseNoIndexMultiTool);
eq('省略 index 的双 tool_calls 产出 2 条独立调用', parsedNoIdx.toolCalls.length, 2);
eq('省略 index [0].callId', parsedNoIdx.toolCalls[0]?.callId, 'call_ni_1');
eq('省略 index [0].name', parsedNoIdx.toolCalls[0]?.name, 'mc_observe');
eq('省略 index [0].arguments.radius', parsedNoIdx.toolCalls[0]?.arguments?.radius, 9);
eq('省略 index [1].callId', parsedNoIdx.toolCalls[1]?.callId, 'call_ni_2');
eq('省略 index [1].name', parsedNoIdx.toolCalls[1]?.name, 'mc_say');
eq('省略 index [1].arguments.text', parsedNoIdx.toolCalls[1]?.arguments?.text, 'hi!');

// ---------------------------------------------------------------------------
// 3 · 本地 HTTP Mock 端到端（纯 tool_calls / 文本+工具 / 非法 JSON / 空响应 / 自定义协议）
// ---------------------------------------------------------------------------
console.log('\n=== 3 · 本地 HTTP Mock 端到端 ===');

const received = [];
let mode = 'pure-tool';

const server = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => {
    body += c;
  });
  req.on('end', () => {
    received.push({
      method: req.method,
      url: req.url,
      headers: req.headers,
      body,
    });

    if (req.url === '/custom/invoke') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          reply: 'custom-protocol-ok',
          calls: [{ callId: 'cust_1', name: 'mc_status', arguments: {} }],
        }),
      );
      return;
    }

    res.writeHead(200, { 'content-type': 'text/event-stream' });

    if (mode === 'pure-tool') {
      // 纯 tool_calls 无文本，跨 4 次 write 分片
      res.write(
        'data: {"choices":[{"index":0,"delta":{"role":"assistant","content":null,"tool_calls":[{"index":0,"id":"call_http_1","type":"function","function":{"name":"mc_observe","arguments":""}}]}}]}\n\n',
      );
      res.write(
        'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"radius\\":"}}]}}]}\n\n',
      );
      res.write(
        'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"24}"}}]}}]}\n\n',
      );
      res.write('data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
      res.write('data: {"choices":[],"usage":{"prompt_tokens":41,"completion_tokens":19}}\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    if (mode === 'text-and-multi-tools') {
      res.write('data: {"choices":[{"index":0,"delta":{"content":"我来查看并回复。"}}]}\n\n');
      res.write(
        'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"c_1","type":"function","function":{"name":"mc_observe","arguments":"{\\"radius\\":8}"}},{"index":1,"id":"c_2","type":"function","function":{"name":"mc_say","arguments":"{\\"text\\":\\"收到\\"}"}}]}}]}\n\n',
      );
      res.write('data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    if (mode === 'bad-json') {
      res.write(
        'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"c_bad","type":"function","function":{"name":"mc_say","arguments":"{\\"text\\":\\"unterminated"}}]}}]}\n\n',
      );
      res.write('data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    if (mode === 'whitespace-only') {
      res.write('data: {"choices":[{"index":0,"delta":{"content":"   \\n\\t  "}}]}\n\n');
      res.write('data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    res.end('data: [DONE]\n\n');
  });
});

await new Promise((resolve) => {
  server.listen(0, '127.0.0.1', resolve);
});
const port = server.address().port;
const baseUrl = `http://127.0.0.1:${port}/v1`;

function makeProviderService(protocol = 'openai-compatible') {
  return {
    store: {
      find: (id) =>
        id === 'p1'
          ? {
              id: 'p1',
              version: 1,
              connectionRevision: 1,
              displayName: 'mock-oai',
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
    secrets: { resolve: (ref) => (ref === 'ref-1' ? 'sk-oai-test' : null) },
  };
}

function makeGatewayRequest(overrides = {}) {
  return {
    requestId: 'req-oai-tc',
    providerId: 'p1',
    modelId: 'gpt-tool-test',
    messages: [
      { role: 'system', content: '你是测试助手' },
      { role: 'user', content: '帮我观察周围' },
    ],
    tools: SAMPLE_TOOLS,
    toolChoice: 'auto',
    maxOutputTokens: 256,
    deadlineAt: Date.now() + 10_000,
    signal: new AbortController().signal,
    ...overrides,
  };
}

try {
  const gw = new HttpGateway({
    providerService: makeProviderService('openai-compatible'),
    sleepImpl: async () => {},
  });

  // 3.1 纯 tool_calls 无文本响应必须通过（不触发空响应失败）
  mode = 'pure-tool';
  const pureRes = await gw.invoke(makeGatewayRequest());
  eq('纯 tool_calls：text 为空串', pureRes.text, '');
  eq('纯 tool_calls：rawText 与 text 等值', pureRes.rawText, '');
  eq('纯 tool_calls：stopReason 为 tool_use', pureRes.stopReason, 'tool_use');
  eq('纯 tool_calls：toolCalls 数量 = 1', pureRes.toolCalls.length, 1);
  eq('纯 tool_calls：callId 正确', pureRes.toolCalls[0]?.callId, 'call_http_1');
  eq('纯 tool_calls：arguments.radius 正确', pureRes.toolCalls[0]?.arguments?.radius, 24);
  eq('纯 tool_calls：usage.inputTokens 正确', pureRes.usage?.inputTokens, 41);
  eq('纯 tool_calls：usage.outputTokens 正确', pureRes.usage?.outputTokens, 19);

  const wire1 = JSON.parse(received[received.length - 1].body);
  eq('线上请求保持 stream=true', wire1.stream, true);
  eq('线上请求带 tools', wire1.tools?.length, 2);
  eq('线上请求带 tool_choice=auto', wire1.tool_choice, 'auto');

  // 3.2 文本 + 多工具并出
  mode = 'text-and-multi-tools';
  const multiRes = await gw.invoke(makeGatewayRequest());
  eq('文本+多工具：text 保留', multiRes.text, '我来查看并回复。');
  eq('文本+多工具：rawText 与 text 等值', multiRes.rawText, '我来查看并回复。');
  eq('文本+多工具：toolCalls 数量 = 2', multiRes.toolCalls.length, 2);
  eq('文本+多工具：第 1 个工具名', multiRes.toolCalls[0]?.name, 'mc_observe');
  eq('文本+多工具：第 2 个工具名', multiRes.toolCalls[1]?.name, 'mc_say');
  eq('文本+多工具：第 2 个参数', multiRes.toolCalls[1]?.arguments?.text, '收到');

  // 3.3 非法 JSON arguments 经 HTTP SSE 不抛异常
  mode = 'bad-json';
  const badRes = await gw.invoke(makeGatewayRequest());
  eq('HTTP SSE 非法 JSON 不抛异常且返回 1 条 toolCall', badRes.toolCalls.length, 1);
  eq('HTTP SSE 非法 JSON arguments=null', badRes.toolCalls[0]?.arguments, null);
  check(
    'HTTP SSE 非法 JSON 带 parseError',
    typeof badRes.toolCalls[0]?.parseError === 'string' &&
      badRes.toolCalls[0].parseError.length > 0,
    String(badRes.toolCalls[0]?.parseError),
  );
  eq(
    'HTTP SSE 非法 JSON 带 rawArguments',
    badRes.toolCalls[0]?.rawArguments,
    '{"text":"unterminated',
  );

  // 3.4 仅有空白字符且无 toolCalls 仍触发空响应失败
  mode = 'whitespace-only';
  let wsErr = null;
  try {
    await gw.invoke(makeGatewayRequest());
  } catch (err) {
    wsErr = err;
  }
  check(
    '纯空白无 toolCalls 仍判空响应失败',
    wsErr !== null && String(wsErr.message).includes('空内容'),
    String(wsErr?.message),
  );

  // 3.5 F10 回归：OpenAI SSE 中途 error 事件 -> HttpGateway 抛错拒绝提交半截文本
  {
    let fetchCalls = 0;
    const errGw = new HttpGateway({
      providerService: makeProviderService('openai-compatible'),
      sleepImpl: async () => {},
      fetchImpl: async () => {
        fetchCalls += 1;
        return new Response(
          [
            'data: {"choices":[{"delta":{"content":"已输出一半"}}]}\n\n',
            'data: {"error":{"message":"mid-stream backend reset"}}\n\n',
          ].join(''),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        );
      },
    });
    let midErr = null;
    try {
      await errGw.invoke(makeGatewayRequest());
    } catch (err) {
      midErr = err;
    }
    check(
      'OpenAI SSE 中途 error 抛出 GatewayTemporaryError',
      midErr !== null && String(midErr.message).includes('mid-stream backend reset'),
      String(midErr?.message),
    );
    eq('HTTP 200 流内 error 不重复发包', fetchCalls, 1);
  }

  // 3.6 F10 回归：#readBounded 单片超过 MAX_EVENT_BYTES 或总字节超过 MAX_RESPONSE_BYTES 显式报错且不重试
  {
    let oversizeChunkCalls = 0;
    let oversizeChunkCancelled = false;
    const chunkGw = new HttpGateway({
      providerService: makeProviderService('openai-compatible'),
      sleepImpl: async () => {},
      fetchImpl: async () => {
        oversizeChunkCalls += 1;
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(1024 * 1024 + 16));
          },
          cancel() {
            oversizeChunkCancelled = true;
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      },
    });
    let chunkErr = null;
    try {
      await chunkGw.invoke(makeGatewayRequest());
    } catch (err) {
      chunkErr = err;
    }
    check(
      '单个分片超过 1 MiB 显式抛 RESPONSE_TOO_LARGE（不静默跳过）',
      chunkErr !== null && String(chunkErr.message).includes('RESPONSE_TOO_LARGE'),
      String(chunkErr?.message),
    );
    eq('单分片超限不重试（仅发 1 次）', oversizeChunkCalls, 1);
    eq('单分片超限及时取消 reader', oversizeChunkCancelled, true);

    let largeAcceptedRes = null;
    let largeAcceptedErr = null;
    const largeAcceptGw = new HttpGateway({
      providerService: makeProviderService('openai-compatible'),
      sleepImpl: async () => {},
      fetchImpl: async () => {
        // ~9 MiB SSE stream (>8 MiB old cap) of per-token frames <512 KiB per chunk
        const chunkPayload =
          'data: {"id":"big","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"reasoning_content":"r"}}]}\n\n'.repeat(
            200,
          );
        const enc = new TextEncoder();
        const chunkBytes = enc.encode(chunkPayload);
        let emitted = 0;
        const maxChunks = Math.ceil((9 * 1024 * 1024) / chunkBytes.byteLength);
        const tailBytes = enc.encode(
          'data: {"id":"big","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"done"}}]}\n\n' +
            'data: {"id":"big","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n' +
            'data: [DONE]\n\n',
        );
        const stream = new ReadableStream({
          pull(controller) {
            emitted += 1;
            if (emitted <= maxChunks) {
              controller.enqueue(chunkBytes);
            } else if (emitted === maxChunks + 1) {
              controller.enqueue(tailBytes);
            } else {
              controller.close();
            }
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      },
    });
    try {
      largeAcceptedRes = await largeAcceptGw.invoke(makeGatewayRequest());
    } catch (err) {
      largeAcceptedErr = err;
    }
    check(
      '默认 HttpGateway 放行 >8 MiB 合法深度思考 SSE 流（不触发 RESPONSE_TOO_LARGE）',
      largeAcceptedErr === null &&
        largeAcceptedRes !== null &&
        largeAcceptedRes.text === 'done' &&
        (largeAcceptedRes.reasoning?.length ?? 0) > 1000,
      largeAcceptedErr ? String(largeAcceptedErr.message) : `text=${largeAcceptedRes?.text}`,
    );

    let oversizeTotalCalls = 0;
    let oversizeTotalCancelled = false;
    const totalGw = new HttpGateway({
      providerService: makeProviderService('openai-compatible'),
      sleepImpl: async () => {},
      maxResponseBytes: 2 * 1024 * 1024,
      fetchImpl: async () => {
        oversizeTotalCalls += 1;
        let emitted = 0;
        const block = new Uint8Array(512 * 1024);
        const stream = new ReadableStream({
          pull(controller) {
            emitted += 1;
            if (emitted <= 6) {
              controller.enqueue(block);
            } else {
              controller.close();
            }
          },
          cancel() {
            oversizeTotalCancelled = true;
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      },
    });
    let totalErr = null;
    try {
      await totalGw.invoke(makeGatewayRequest());
    } catch (err) {
      totalErr = err;
    }
    check(
      '响应总字节超过 maxResponseBytes 上限显式抛 RESPONSE_TOO_LARGE（不静默截断）',
      totalErr !== null && String(totalErr.message).includes('RESPONSE_TOO_LARGE'),
      String(totalErr?.message),
    );
    eq('总字节超限不重试（仅发 1 次）', oversizeTotalCalls, 1);
    eq('总字节超限及时取消 reader', oversizeTotalCancelled, true);
  }

  // -------------------------------------------------------------------------
  // 4 · LlmProtocolRegistry 自定义协议注册与注销
  // -------------------------------------------------------------------------
  console.log('\n=== 4 · LlmProtocolRegistry 自定义协议 ===');
  const defaultReg = createDefaultProtocolRegistry();
  check(
    '默认注册表预装 openai-compatible',
    defaultReg.list().includes('openai-compatible'),
    defaultReg.list().join(','),
  );
  check(
    '默认注册表预装 anthropic-messages',
    defaultReg.list().includes('anthropic-messages'),
    defaultReg.list().join(','),
  );

  const customGw = new HttpGateway({
    providerService: makeProviderService('custom-echo-v1'),
    sleepImpl: async () => {},
  });

  // 未注册自定义协议时抛不支持错误
  let unknownProtoErr = null;
  try {
    await customGw.invoke(makeGatewayRequest());
  } catch (err) {
    unknownProtoErr = err;
  }
  check(
    '未注册协议抛出明确错误',
    unknownProtoErr !== null && String(unknownProtoErr.message).includes('custom-echo-v1'),
    String(unknownProtoErr?.message),
  );

  // 通过 gw.protocolRegistry.register() 注册自定义协议
  const disposeCustom = customGw.protocolRegistry.register({
    id: 'custom-echo-v1',
    buildRequest({ apiKey, request }) {
      return {
        url: `http://127.0.0.1:${port}/custom/invoke`,
        headers: {
          'content-type': 'application/json',
          'x-custom-key': apiKey,
        },
        body: JSON.stringify({ model: request.modelId, count: request.messages.length }),
      };
    },
    parseStream(raw) {
      const data = JSON.parse(raw);
      return {
        text: data.reply,
        toolCalls: data.calls,
        stopReason: 'tool_use',
        usage: { inputTokens: 3, outputTokens: 4, meter: 'custom-meter' },
      };
    },
  });

  check(
    '自定义协议出现在 list() 中',
    customGw.protocolRegistry.list().includes('custom-echo-v1'),
    customGw.protocolRegistry.list().join(','),
  );

  const customRes = await customGw.invoke(makeGatewayRequest());
  eq('自定义协议返回正文', customRes.text, 'custom-protocol-ok');
  eq('自定义协议返回 toolCalls', customRes.toolCalls[0]?.callId, 'cust_1');
  eq('自定义协议返回 usage', customRes.usage?.meter, 'custom-meter');
  const customWire = received[received.length - 1];
  eq('自定义协议走了自定义路径', customWire.url, '/custom/invoke');
  eq('自定义协议带了自定义头', customWire.headers['x-custom-key'], 'sk-oai-test');

  // 注销（并验证幂等）
  disposeCustom();
  disposeCustom();
  eq('注销后 get() 返回 undefined', customGw.protocolRegistry.get('custom-echo-v1'), undefined);

  // 覆盖内置协议并注销应恢复内置协议
  const reg = createDefaultProtocolRegistry();
  const origOpenAi = reg.get('openai-compatible');
  const disposeOverride = reg.register({
    id: 'openai-compatible',
    buildRequest: origOpenAi.buildRequest,
    parseStream: origOpenAi.parseStream,
  });
  check('覆盖生效', reg.get('openai-compatible') !== origOpenAi, 'override active');
  disposeOverride();
  check('注销覆盖后自动恢复原内置协议', reg.get('openai-compatible') === origOpenAi, 'restored');
} finally {
  server.closeAllConnections?.();
  await new Promise((resolve) => {
    server.close(resolve);
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
}

// ---------------------------------------------------------------------------
// 5 · StubGateway 升级验证（结构化 toolCalls + 旧兼容 + 请求快照记录）
// ---------------------------------------------------------------------------
console.log('\n=== 5 · StubGateway 升级 ===');
{
  const stub = new StubGateway('stub', { mode: 'respond', usageKnown: true });
  stub.setScript([
    {
      toolCalls: [{ callId: 'tc_1', name: 'mc_observe', arguments: { radius: 10 } }],
    },
    {
      text: '周围很安全。',
      stopReason: 'end_turn',
      usage: { inputTokens: 15, outputTokens: 9, meter: 'scripted-test' },
    },
    {
      text: '未知用量回复',
      usage: null,
    },
    // 旧格式 JSON 对象（含 kind/actions/facts，必须走 JSON.stringify 兼容路径）
    { kind: 'respond', text: '旧协议回复', actions: [], facts: [] },
    // 原始字符串
    'raw-string-item',
  ]);

  const mutableMessages = [{ role: 'user', content: '步骤1' }];
  const s1 = await stub.invoke({
    requestId: 'stub-1',
    providerId: 'stub',
    modelId: 'm1',
    messages: mutableMessages,
    tools: SAMPLE_TOOLS,
    toolChoice: 'auto',
    maxOutputTokens: 128,
    deadlineAt: Date.now() + 5000,
    signal: new AbortController().signal,
  });

  eq('stub step1：text 为空', s1.text, '');
  eq('stub step1：toolCalls=1', s1.toolCalls.length, 1);
  eq('stub step1：callId=tc_1', s1.toolCalls[0]?.callId, 'tc_1');
  eq('stub step1：默认 stopReason=tool_use', s1.stopReason, 'tool_use');
  check(
    'stub step1：usage 按 approx-token-v1 计量',
    s1.usage !== null && s1.usage.meter === 'approx-token-v1',
    JSON.stringify(s1.usage),
  );

  // 调用后修改原数组，验证已记录的快照不受污染
  mutableMessages.push(
    { role: 'assistant', content: '', toolCalls: s1.toolCalls },
    { role: 'tool', toolCallId: 'tc_1', name: 'mc_observe', content: '{"ok":true}' },
  );

  const s2 = await stub.invoke({
    requestId: 'stub-2',
    providerId: 'stub',
    modelId: 'm1',
    messages: mutableMessages,
    tools: SAMPLE_TOOLS,
    toolChoice: 'none',
    maxOutputTokens: 128,
    deadlineAt: Date.now() + 5000,
    signal: new AbortController().signal,
  });

  eq('stub step2：结构化 text', s2.text, '周围很安全。');
  eq('stub step2：rawText 与 text 等值', s2.rawText, '周围很安全。');
  eq('stub step2：toolCalls 为空', s2.toolCalls.length, 0);
  eq('stub step2：自定义 usage 生效', s2.usage?.meter, 'scripted-test');
  eq('stub step2：自定义 usage.inputTokens', s2.usage?.inputTokens, 15);

  const s3 = await stub.invoke({
    requestId: 'stub-3',
    providerId: 'stub',
    modelId: 'm1',
    messages: [{ role: 'user', content: '步骤3' }],
    maxOutputTokens: null,
    deadlineAt: Date.now() + 5000,
    signal: new AbortController().signal,
  });
  eq('stub step3：显式 usage=null 生效', s3.usage, null);

  const s4 = await stub.invoke({
    requestId: 'stub-4',
    providerId: 'stub',
    modelId: 'm1',
    messages: [{ role: 'user', content: '步骤4' }],
    maxOutputTokens: null,
    deadlineAt: Date.now() + 5000,
    signal: new AbortController().signal,
  });
  eq(
    'stub step4：旧 JSON 对象仍走 JSON.stringify（不被误判为结构化项）',
    JSON.parse(s4.rawText).kind,
    'respond',
  );
  eq('stub step4：旧 JSON 对象 text 保留在 JSON 内', JSON.parse(s4.rawText).text, '旧协议回复');

  const s5 = await stub.invoke({
    requestId: 'stub-5',
    providerId: 'stub',
    modelId: 'm1',
    messages: [{ role: 'user', content: '步骤5' }],
    maxOutputTokens: null,
    deadlineAt: Date.now() + 5000,
    signal: new AbortController().signal,
  });
  eq('stub step5：原始字符串原样返回', s5.rawText, 'raw-string-item');

  // 检查请求快照记录
  eq('stub.requests 记录了 5 次调用', stub.requests.length, 5);
  eq('stub.requests[0].messages 未被后续 push 污染（仍为 1 条）', stub.requests[0]?.messages.length, 1);
  eq('stub.requests[0].tools 记录了 2 个工具', stub.requests[0]?.tools?.length, 2);
  eq('stub.requests[0].toolChoice 为 auto', stub.requests[0]?.toolChoice, 'auto');
  eq('stub.requests[1].messages 记录了 3 条（含 tool）', stub.requests[1]?.messages.length, 3);
  eq('stub.requests[1].toolChoice 为 none', stub.requests[1]?.toolChoice, 'none');
  eq('stub.lastRequest 指向第 5 次调用', stub.lastRequest?.requestId, 'stub-5');
}

// ---------------------------------------------------------------------------
// 7 · reasoning_effort / DeepSeek thinking / assistant reasoning_content 序列化
// ---------------------------------------------------------------------------
console.log('\n=== 7 · reasoningEffort 与同轮 reasoning_content 回传 ===');

const dsMaxBody = JSON.parse(
  buildOpenAiBody({
    modelId: 'deepseek-flash',
    baseUrl: 'https://api.deepseek.com',
    messages: [
      { role: 'user', content: '规划路线' },
      {
        role: 'assistant',
        content: '',
        reasoning: '先看周围地形再调用观察工具',
        toolCalls: [{ callId: 'call_ds1', name: 'mc_observe', arguments: { radius: 16 } }],
      },
      { role: 'tool', toolCallId: 'call_ds1', name: 'mc_observe', content: '{"ok":true}' },
    ],
    maxOutputTokens: null,
    reasoningEffort: 'max',
  }),
);
eq('DeepSeek max 传出 reasoning_effort=max', dsMaxBody.reasoning_effort, 'max');
eq('DeepSeek max 传出 thinking.type=enabled', dsMaxBody.thinking?.type, 'enabled');
eq(
  'assistant tool_calls 消息回传 reasoning_content',
  dsMaxBody.messages?.[1]?.reasoning_content,
  '先看周围地形再调用观察工具',
);

const dsOffBody = JSON.parse(
  buildOpenAiBody({
    modelId: 'deepseek-flash',
    messages: [
      { role: 'assistant', content: '好的', reasoning: '纯文本内部思考' },
      { role: 'user', content: '继续' },
    ],
    maxOutputTokens: null,
    reasoningEffort: 'none',
  }),
);
eq('DeepSeek none 传出 reasoning_effort=none', dsOffBody.reasoning_effort, 'none');
eq('DeepSeek none 传出 thinking.type=disabled', dsOffBody.thinking?.type, 'disabled');
eq('纯文本 assistant 同样回传非空 reasoning_content', dsOffBody.messages?.[0]?.reasoning_content, '纯文本内部思考');

const gptHighBody = JSON.parse(
  buildOpenAiBody({
    modelId: 'gpt-test',
    baseUrl: 'https://api.openai.com/v1',
    messages: [{ role: 'user', content: 'hi' }],
    maxOutputTokens: null,
    reasoningEffort: 'high',
  }),
);
eq('非 DeepSeek 模型传出 reasoning_effort=high', gptHighBody.reasoning_effort, 'high');
check('非 DeepSeek 模型不附带 DeepSeek thinking 字段', gptHighBody.thinking === undefined, JSON.stringify(gptHighBody));

const unsetEffortBody = JSON.parse(
  buildOpenAiBody({
    modelId: 'deepseek-chat',
    messages: [{ role: 'user', content: 'hi' }],
    maxOutputTokens: null,
    reasoningEffort: null,
  }),
);
check(
  'reasoningEffort=null 不传 reasoning_effort 与 thinking',
  unsetEffortBody.reasoning_effort === undefined && unsetEffortBody.thinking === undefined,
  JSON.stringify(unsetEffortBody),
);

console.log('\n=== 8 · DeepSeek / OpenAI Prompt Cache 用量解析 ===');

const dsCacheSse = [
  'data: {"choices":[{"delta":{"content":"收到"}}]}',
  'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":24500,"completion_tokens":120,"prompt_cache_hit_tokens":21000,"prompt_cache_miss_tokens":3500}}',
  'data: [DONE]',
].join('\n');
const dsCacheParsed = parseSseChunks(dsCacheSse);
eq('DeepSeek cacheReadTokens 来自 prompt_cache_hit_tokens', dsCacheParsed.usage?.cacheReadTokens, 21000);
eq('DeepSeek cacheWriteTokens 来自 prompt_cache_miss_tokens', dsCacheParsed.usage?.cacheWriteTokens, 3500);

const oaiCacheSse = [
  'data: {"choices":[{"delta":{"content":"ok"}}]}',
  'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":12000,"completion_tokens":30,"prompt_tokens_details":{"cached_tokens":9600}}}',
  'data: [DONE]',
].join('\n');
const oaiCacheParsed = parseSseChunks(oaiCacheSse);
eq('OpenAI cacheReadTokens 来自 prompt_tokens_details.cached_tokens', oaiCacheParsed.usage?.cacheReadTokens, 9600);
eq('OpenAI 未提供 miss 字段时不伪造 cacheWriteTokens', oaiCacheParsed.usage?.cacheWriteTokens, undefined);

summary('OpenAI Tool Calling');
process.exit(exitCodeForFailures());
