/**
 * Anthropic Messages 原生 Tool Calling SSE 验证。
 *
 * 全部打本地 `node:http` mock 服务，零外部网络请求。
 * 覆盖：
 *   1. `tools` → `input_schema` 与 `toolChoice`（auto/required→any/none）映射
 *   2. `assistant` 含 `toolCalls` 转为 `text` + `tool_use` content 块数组
 *   3. **连续多条 `role: 'tool'` 合并为单条 `role: 'user'`**（含 `is_error: true` 保留），
 *      被 `assistant` 分隔的多组 `role: 'tool'` 保持为独立 `user` 消息
 *   4. SSE 解析：`content_block_start(tool_use)` + 多片 `input_json_delta` + `content_block_stop` + `message_delta(stop_reason)`
 *   5. 文本 + 并行多 `tool_use` 块、`thinking_delta` 忽略、零参 `tool_use`、非法 JSON 标 `parseError` + `rawArguments`
 *   6. `HttpGateway` 端到端：纯 `tool_use` 无文本不触发空响应失败、流内 `error` 仍失败、空流仍失败、自定义 `LlmProtocolRegistry` 注入
 */

import { createServer } from 'node:http';
import { check, eq, summary, exitCodeForFailures } from './lib/harness.mjs';
import {
  splitSystemPrompt,
  buildAnthropicBody,
  parseAnthropicStream,
  normalizeAnthropicStopReason,
} from '../dist/provider/anthropic-protocol.js';
import { HttpGateway } from '../dist/provider/http-gateway.js';
import {
  createDefaultProtocolRegistry,
} from '../dist/provider/protocol-registry.js';

const SAMPLE_TOOLS = [
  {
    name: 'recall_memory',
    description: '检索长期记忆',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 20 },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'remember_fact',
    description: '记录一条事实',
    parameters: {
      type: 'object',
      properties: {
        content: { type: 'string' },
      },
      required: ['content'],
      additionalProperties: false,
    },
  },
];

// ---------------------------------------------------------------------------
// 1 · 消息转换与连续 role: 'tool' 合并
// ---------------------------------------------------------------------------
console.log('=== 1 · 消息转换与连续 tool 合并 ===');

const multiStepMessages = [
  { role: 'system', content: '系统设定' },
  { role: 'user', content: '查一下我喜欢什么，再记住我喜欢抹茶' },
  {
    role: 'assistant',
    content: '我先查一下记忆。',
    toolCalls: [
      { callId: 'toolu_1', name: 'recall_memory', arguments: { query: '喜欢' } },
      { callId: 'toolu_2', name: 'remember_fact', arguments: { content: '用户喜欢抹茶' } },
    ],
  },
  {
    role: 'tool',
    toolCallId: 'toolu_1',
    name: 'recall_memory',
    content: '["喜欢咖啡"]',
  },
  {
    role: 'tool',
    toolCallId: 'toolu_2',
    name: 'remember_fact',
    content: '写入失败：模拟错误',
    isError: true,
  },
  {
    role: 'assistant',
    content: '',
    toolCalls: [
      // 非对象 arguments（如上游 parseError 产生 null）须兜底为空对象 {}
      { callId: 'toolu_3', name: 'remember_fact', arguments: null, parseError: 'bad json', rawArguments: '{' },
    ],
  },
  {
    role: 'tool',
    toolCallId: 'toolu_3',
    name: 'remember_fact',
    content: '{"ok":true}',
  },
];

const split = splitSystemPrompt(multiStepMessages);
eq('system 提取到顶层', split.system, '系统设定');
// user(1) + assistant(2) + merged user[2 tool_results](3) + assistant(4) + user[1 tool_result](5) = 5 条
eq('连续 2 条 tool 合并后消息总数为 5 条', split.messages.length, 5);

const asst1 = split.messages[1];
eq('assistant[1].role', asst1.role, 'assistant');
check('assistant[1].content 为块数组', Array.isArray(asst1.content), JSON.stringify(asst1.content));
eq('assistant[1] 含 1 text + 2 tool_use = 3 块', asst1.content.length, 3);
eq('assistant[1][0] 为 text 块', asst1.content[0]?.type, 'text');
eq('assistant[1][0].text', asst1.content[0]?.text, '我先查一下记忆。');
eq('assistant[1][1] 为 tool_use', asst1.content[1]?.type, 'tool_use');
eq('assistant[1][1].id', asst1.content[1]?.id, 'toolu_1');
eq('assistant[1][1].input.query', asst1.content[1]?.input?.query, '喜欢');
eq('assistant[1][2].id', asst1.content[2]?.id, 'toolu_2');

const mergedToolUser = split.messages[2];
eq('连续 tool 合并为单条 user', mergedToolUser.role, 'user');
check(
  '合并后的 user.content 为数组且含 2 个 tool_result',
  Array.isArray(mergedToolUser.content) && mergedToolUser.content.length === 2,
  JSON.stringify(mergedToolUser.content),
);
eq('第 1 个 tool_result.type', mergedToolUser.content[0]?.type, 'tool_result');
eq('第 1 个 tool_result.tool_use_id', mergedToolUser.content[0]?.tool_use_id, 'toolu_1');
eq('第 1 个 tool_result.content', mergedToolUser.content[0]?.content, '["喜欢咖啡"]');
eq('非错误 tool_result 不带 is_error', mergedToolUser.content[0]?.is_error, undefined);
eq('第 2 个 tool_result.tool_use_id', mergedToolUser.content[1]?.tool_use_id, 'toolu_2');
eq('错误 tool_result 带 is_error=true', mergedToolUser.content[1]?.is_error, true);

const asst2 = split.messages[3];
eq('空文本 assistant 只含 tool_use 块（不生空 text 块）', asst2.content.length, 1);
eq('非对象 arguments 兜底为 {}', JSON.stringify(asst2.content[0]?.input), '{}');

const secondToolUser = split.messages[4];
eq('被 assistant 分隔的第二组 tool 为独立 user 消息', secondToolUser.role, 'user');
eq('第二组仅含 1 个 tool_result', secondToolUser.content.length, 1);
eq('第二组 tool_use_id', secondToolUser.content[0]?.tool_use_id, 'toolu_3');

// F9 回归：连续 user 合并、tool_result 与 user 合并（tool_result 在前）、连续 assistant 合并、首条 assistant 补 user
const consecutiveUsers = splitSystemPrompt([
  { role: 'system', content: 'sys' },
  { role: 'user', content: '记忆段' },
  { role: 'user', content: '动态上下文' },
  { role: 'user', content: '' },
  { role: 'user', content: '延迟笔记' },
  { role: 'user', content: '用户输入' },
]);
eq('4 条连续非空 user 合并为 1 条', consecutiveUsers.messages.length, 1);
eq('合并后 role=user', consecutiveUsers.messages[0]?.role, 'user');
eq(
  '连续 user 用 \\n\\n 拼接且跳过空串',
  consecutiveUsers.messages[0]?.content,
  '记忆段\n\n动态上下文\n\n延迟笔记\n\n用户输入',
);

const toolThenUser = splitSystemPrompt([
  { role: 'user', content: '开始' },
  {
    role: 'assistant',
    content: '',
    toolCalls: [{ callId: 'toolu_x', name: 'recall_memory', arguments: { query: 'q' } }],
  },
  { role: 'tool', toolCallId: 'toolu_x', name: 'recall_memory', content: '{"ok":true}' },
  { role: 'user', content: '补充提示' },
]);
eq('tool 后紧跟 user 合并为同 1 条 user（总 3 条）', toolThenUser.messages.length, 3);
check(
  'tool + user 合并后 tool_result 位于 text 之前',
  Array.isArray(toolThenUser.messages[2]?.content) &&
    toolThenUser.messages[2].content.length === 2 &&
    toolThenUser.messages[2].content[0]?.type === 'tool_result' &&
    toolThenUser.messages[2].content[0]?.tool_use_id === 'toolu_x' &&
    toolThenUser.messages[2].content[1]?.type === 'text' &&
    toolThenUser.messages[2].content[1]?.text === '补充提示',
  JSON.stringify(toolThenUser.messages[2]),
);

const userThenTool = splitSystemPrompt([
  { role: 'user', content: '前置说明' },
  { role: 'tool', toolCallId: 'toolu_y', name: 'recall_memory', content: 'res' },
]);
eq('user 后紧跟 tool 合并为 1 条 user', userThenTool.messages.length, 1);
check(
  'user + tool 合并后仍保证 tool_result 排在 text 之前',
  Array.isArray(userThenTool.messages[0]?.content) &&
    userThenTool.messages[0].content[0]?.type === 'tool_result' &&
    userThenTool.messages[0].content[1]?.type === 'text',
  JSON.stringify(userThenTool.messages[0]),
);

const leadingAndConsecutiveAsst = splitSystemPrompt([
  { role: 'system', content: 'sys' },
  { role: 'assistant', content: '外部发言1' },
  { role: 'assistant', content: '外部发言2' },
  { role: 'user', content: '玩家回应' },
  { role: 'assistant', content: '准备调用' },
  {
    role: 'assistant',
    content: '',
    toolCalls: [{ callId: 'toolu_z', name: 'recall_memory', arguments: { query: 'z' } }],
  },
]);
eq('首条为 assistant 时前插占位 user（总 4 条且严格交替）', leadingAndConsecutiveAsst.messages.length, 4);
eq('[0] 为占位 user', leadingAndConsecutiveAsst.messages[0]?.role, 'user');
eq('[0] 内容为 [上下文延续]', leadingAndConsecutiveAsst.messages[0]?.content, '[上下文延续]');
eq('[1] 两条连续 assistant 文本合并', leadingAndConsecutiveAsst.messages[1]?.role, 'assistant');
eq('[1] 合并内容', leadingAndConsecutiveAsst.messages[1]?.content, '外部发言1\n\n外部发言2');
eq('[2] 为 user', leadingAndConsecutiveAsst.messages[2]?.role, 'user');
eq('[3] assistant 文本 + toolCalls 合并为块数组', leadingAndConsecutiveAsst.messages[3]?.role, 'assistant');
check(
  '[3] 含 text 与 tool_use 两块',
  Array.isArray(leadingAndConsecutiveAsst.messages[3]?.content) &&
    leadingAndConsecutiveAsst.messages[3].content.length === 2 &&
    leadingAndConsecutiveAsst.messages[3].content[0]?.type === 'text' &&
    leadingAndConsecutiveAsst.messages[3].content[1]?.type === 'tool_use',
  JSON.stringify(leadingAndConsecutiveAsst.messages[3]),
);

// ---------------------------------------------------------------------------
// 2 · buildAnthropicBody（tools / input_schema / toolChoice 映射）
// ---------------------------------------------------------------------------
console.log('\n=== 2 · Anthropic 请求体序列化 ===');

const bodyAuto = JSON.parse(
  buildAnthropicBody({
    modelId: 'claude-sonnet-4',
    messages: multiStepMessages,
    maxOutputTokens: 1024,
    tools: SAMPLE_TOOLS,
    toolChoice: 'auto',
  }),
);
eq('tools 数量 = 2', bodyAuto.tools?.length, 2);
eq('tools[0].name', bodyAuto.tools?.[0]?.name, 'recall_memory');
eq('tools[0].input_schema.type', bodyAuto.tools?.[0]?.input_schema?.type, 'object');
eq('tools[0].input_schema.required[0]', bodyAuto.tools?.[0]?.input_schema?.required?.[0], 'query');
eq('toolChoice=auto -> { type: "auto" }', bodyAuto.tool_choice?.type, 'auto');
eq('stream 保持 true', bodyAuto.stream, true);

const bodyRequired = JSON.parse(
  buildAnthropicBody({
    modelId: 'claude-sonnet-4',
    messages: [{ role: 'user', content: 'hi' }],
    maxOutputTokens: null,
    tools: SAMPLE_TOOLS,
    toolChoice: 'required',
  }),
);
eq('toolChoice=required -> { type: "any" }', bodyRequired.tool_choice?.type, 'any');
eq('maxOutputTokens=null 兜底 8192', bodyRequired.max_tokens, 8192);

const bodyNone = JSON.parse(
  buildAnthropicBody({
    modelId: 'claude-sonnet-4',
    messages: multiStepMessages,
    maxOutputTokens: 512,
    tools: SAMPLE_TOOLS,
    toolChoice: 'none',
  }),
);
eq('toolChoice=none -> { type: "none" }', bodyNone.tool_choice?.type, 'none');
eq('toolChoice=none 保留 tools（兼容含历史 tool_use/tool_result 的收束调用）', bodyNone.tools?.length, 2);

// ---------------------------------------------------------------------------
// 3 · parseAnthropicStream（分片 input_json_delta / 多工具 / 思考忽略 / 非法 JSON）
// ---------------------------------------------------------------------------
console.log('\n=== 3 · Anthropic SSE 流式解析 ===');

const sseMultiTool = [
  'event: message_start',
  'data: {"type":"message_start","message":{"id":"msg_tc","usage":{"input_tokens":120,"output_tokens":2}}}',
  '',
  'event: content_block_start',
  'data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}',
  'event: content_block_delta',
  'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"内部推理不泄漏"}}',
  'event: content_block_stop',
  'data: {"type":"content_block_stop","index":0}',
  '',
  'event: content_block_start',
  'data: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}',
  'event: content_block_delta',
  'data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"马上帮你查。"}}',
  'event: content_block_stop',
  'data: {"type":"content_block_stop","index":1}',
  '',
  'event: content_block_start',
  'data: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"toolu_a","name":"recall_memory","input":{}}}',
  'event: content_block_delta',
  'data: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\\"que"}}',
  'event: content_block_delta',
  'data: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"ry\\":\\"抹茶\\","}}',
  'event: content_block_delta',
  'data: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"\\"limit\\":5}"}}',
  'event: content_block_stop',
  'data: {"type":"content_block_stop","index":2}',
  '',
  'event: content_block_start',
  'data: {"type":"content_block_start","index":3,"content_block":{"type":"tool_use","id":"toolu_b","name":"remember_fact","input":{}}}',
  'event: content_block_delta',
  'data: {"type":"content_block_delta","index":3,"delta":{"type":"input_json_delta","partial_json":"{\\"content\\":\\"喜欢绿茶\\"}"}}',
  'event: content_block_stop',
  'data: {"type":"content_block_stop","index":3}',
  '',
  'event: message_delta',
  'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":64}}',
  'event: message_stop',
  'data: {"type":"message_stop"}',
  '',
].join('\n');

const parsedMulti = parseAnthropicStream(sseMultiTool);
eq('忽略 thinking_delta 且保留 text_delta', parsedMulti.text, '马上帮你查。');
eq('解析出 2 个并行 tool_use', parsedMulti.toolCalls.length, 2);
eq('toolCalls[0].callId', parsedMulti.toolCalls[0]?.callId, 'toolu_a');
eq('toolCalls[0].name', parsedMulti.toolCalls[0]?.name, 'recall_memory');
eq('toolCalls[0].arguments.query 跨片中文拼接正确', parsedMulti.toolCalls[0]?.arguments?.query, '抹茶');
eq('toolCalls[0].arguments.limit', parsedMulti.toolCalls[0]?.arguments?.limit, 5);
eq('toolCalls[1].callId', parsedMulti.toolCalls[1]?.callId, 'toolu_b');
eq('toolCalls[1].arguments.content', parsedMulti.toolCalls[1]?.arguments?.content, '喜欢绿茶');
eq('stopReason 为 tool_use', parsedMulti.stopReason, 'tool_use');
eq('usage.inputTokens', parsedMulti.usage?.inputTokens, 120);
eq('usage.outputTokens', parsedMulti.usage?.outputTokens, 64);

// 零参 tool_use（无 input_json_delta）
const sseZeroArg = [
  'data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_zero","name":"mc_status","input":{}}}',
  'data: {"type":"content_block_stop","index":0}',
  'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":10}}',
  '',
].join('\n');
const parsedZero = parseAnthropicStream(sseZeroArg);
eq('零参 tool_use 解析为 {}', JSON.stringify(parsedZero.toolCalls[0]?.arguments), '{}');
eq('零参 tool_use 无 parseError', parsedZero.toolCalls[0]?.parseError, undefined);

// 非法 JSON input_json_delta 不抛异常
const sseBadJson = [
  'data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_bad","name":"recall_memory","input":{}}}',
  'data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"query\\":"}}',
  'data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"BROKEN"}}',
  'data: {"type":"content_block_stop","index":0}',
  'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"}}',
  '',
].join('\n');
const parsedBad = parseAnthropicStream(sseBadJson);
eq('非法 JSON 不抛异常且产出 1 条 toolCall', parsedBad.toolCalls.length, 1);
eq('非法 JSON arguments=null', parsedBad.toolCalls[0]?.arguments, null);
check(
  '非法 JSON 填充 parseError',
  typeof parsedBad.toolCalls[0]?.parseError === 'string' &&
    parsedBad.toolCalls[0].parseError.length > 0,
  String(parsedBad.toolCalls[0]?.parseError),
);
eq('非法 JSON 保留 rawArguments', parsedBad.toolCalls[0]?.rawArguments, '{"query":BROKEN');

// stopReason 归一化
eq('stop_sequence 映射为 stop', normalizeAnthropicStopReason('stop_sequence', false), 'stop');
eq('max_tokens 映射为 max_tokens', normalizeAnthropicStopReason('max_tokens', false), 'max_tokens');
eq('null + 有 toolCalls 映射为 tool_use', normalizeAnthropicStopReason(null, true), 'tool_use');

// ---------------------------------------------------------------------------
// 4 · 本地 HTTP Mock 端到端（走 HttpGateway + LlmProtocolRegistry）
// ---------------------------------------------------------------------------
console.log('\n=== 4 · Anthropic HTTP Mock 端到端 ===');

const received = [];
let mode = 'pure-tool';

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

    if (mode === 'pure-tool') {
      res.write(
        'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":60,"output_tokens":1}}}\n\n',
      );
      res.write(
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_http_1","name":"recall_memory","input":{}}}\n\n',
      );
      res.write(
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"query\\":\\""}}\n\n',
      );
      res.write(
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"咖啡\\",\\"limit\\":3}"}}\n\n',
      );
      res.write(
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      );
      res.write(
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":28}}\n\n',
      );
      res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
      res.end();
      return;
    }

    if (mode === 'bad-json') {
      res.write(
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_http_bad","name":"remember_fact","input":{}}}\n\n',
      );
      res.write(
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"content\\":bad}"}}\n\n',
      );
      res.write(
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":12}}\n\n',
      );
      res.end();
      return;
    }

    if (mode === 'stream-error') {
      res.write(
        'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Anthropic busy"}}\n\n',
      );
      res.end();
      return;
    }

    if (mode === 'empty') {
      res.write(
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n',
      );
      res.end();
      return;
    }

    res.end();
  });
});

await new Promise((resolve) => {
  server.listen(0, '127.0.0.1', resolve);
});
const port = server.address().port;
const baseUrl = `http://127.0.0.1:${port}`;

function makeProviderService() {
  return {
    store: {
      find: (id) =>
        id === 'p-ant'
          ? {
              id: 'p-ant',
              version: 1,
              connectionRevision: 1,
              displayName: 'mock-ant',
              protocol: 'anthropic-messages',
              baseUrl,
              modelsPath: null,
              preset: null,
              secretRef: 'ref-ant',
              createdAtMs: 1,
              updatedAtMs: 1,
              modelsCache: null,
              lastModelsError: null,
            }
          : undefined,
    },
    secrets: { resolve: (ref) => (ref === 'ref-ant' ? 'sk-ant-tool-secret' : null) },
  };
}

try {
  const customRegistry = createDefaultProtocolRegistry();
  const gw = new HttpGateway({
    providerService: makeProviderService(),
    protocolRegistry: customRegistry,
    sleepImpl: async () => {},
  });
  check(
    '传入的 protocolRegistry 被 HttpGateway 直接复用',
    gw.protocolRegistry === customRegistry,
    'same registry instance',
  );

  // 4.1 纯 tool_use 响应（无文本）必须成功，并核对线上请求体含合并后的 tool_result
  mode = 'pure-tool';
  const res1 = await gw.invoke({
    requestId: 'req-ant-1',
    providerId: 'p-ant',
    modelId: 'claude-sonnet-4',
    messages: multiStepMessages,
    tools: SAMPLE_TOOLS,
    toolChoice: 'required',
    maxOutputTokens: 256,
    deadlineAt: Date.now() + 10_000,
    signal: new AbortController().signal,
  });

  eq('纯 tool_use：text 为空串', res1.text, '');
  eq('纯 tool_use：rawText 与 text 等值', res1.rawText, '');
  eq('纯 tool_use：stopReason 为 tool_use', res1.stopReason, 'tool_use');
  eq('纯 tool_use：toolCalls=1', res1.toolCalls.length, 1);
  eq('纯 tool_use：callId', res1.toolCalls[0]?.callId, 'toolu_http_1');
  eq('纯 tool_use：arguments.query', res1.toolCalls[0]?.arguments?.query, '咖啡');
  eq('纯 tool_use：arguments.limit', res1.toolCalls[0]?.arguments?.limit, 3);
  eq('纯 tool_use：usage.inputTokens', res1.usage?.inputTokens, 60);
  eq('纯 tool_use：usage.outputTokens', res1.usage?.outputTokens, 28);

  const wire = received[received.length - 1];
  eq('线上走 /v1/messages', wire.url, '/v1/messages');
  eq('线上带 x-api-key', wire.headers['x-api-key'], 'sk-ant-tool-secret');
  const wireBody = JSON.parse(wire.body);
  eq('线上 system 顶层', wireBody.system, '系统设定');
  eq('线上 tools[0].input_schema 存在', wireBody.tools?.[0]?.input_schema?.type, 'object');
  eq('线上 tool_choice 为 any', wireBody.tool_choice?.type, 'any');
  eq('线上连续 2 条 tool 合并为 1 条 user（总消息 5 条）', wireBody.messages?.length, 5);
  eq('线上合并 user 含 2 个 tool_result', wireBody.messages?.[2]?.content?.length, 2);
  eq('线上第 2 个 tool_result 带 is_error=true', wireBody.messages?.[2]?.content?.[1]?.is_error, true);

  // 4.2 非法 JSON 参数不抛异常
  mode = 'bad-json';
  const resBad = await gw.invoke({
    requestId: 'req-ant-2',
    providerId: 'p-ant',
    modelId: 'claude-sonnet-4',
    messages: [{ role: 'user', content: 'hi' }],
    tools: SAMPLE_TOOLS,
    maxOutputTokens: 256,
    deadlineAt: Date.now() + 10_000,
    signal: new AbortController().signal,
  });
  eq('HTTP SSE 非法 JSON 产出 1 条 toolCall', resBad.toolCalls.length, 1);
  eq('HTTP SSE 非法 JSON arguments=null', resBad.toolCalls[0]?.arguments, null);
  check(
    'HTTP SSE 非法 JSON 带 parseError',
    typeof resBad.toolCalls[0]?.parseError === 'string' &&
      resBad.toolCalls[0].parseError.length > 0,
    String(resBad.toolCalls[0]?.parseError),
  );
  eq('HTTP SSE 非法 JSON 带 rawArguments', resBad.toolCalls[0]?.rawArguments, '{"content":bad}');

  // 4.3 流内 error 事件仍抛错
  mode = 'stream-error';
  let errStream = null;
  try {
    await gw.invoke({
      requestId: 'req-ant-3',
      providerId: 'p-ant',
      modelId: 'claude-sonnet-4',
      messages: [{ role: 'user', content: 'hi' }],
      maxOutputTokens: 256,
      deadlineAt: Date.now() + 10_000,
      signal: new AbortController().signal,
    });
  } catch (err) {
    errStream = err;
  }
  check(
    '流内 error 抛出错误并带出服务端原因',
    errStream !== null && String(errStream.message).includes('Anthropic busy'),
    String(errStream?.message),
  );

  // 4.4 无文本也无 tool_use 仍判空响应失败
  mode = 'empty';
  let errEmpty = null;
  try {
    await gw.invoke({
      requestId: 'req-ant-4',
      providerId: 'p-ant',
      modelId: 'claude-sonnet-4',
      messages: [{ role: 'user', content: 'hi' }],
      maxOutputTokens: 256,
      deadlineAt: Date.now() + 10_000,
      signal: new AbortController().signal,
    });
  } catch (err) {
    errEmpty = err;
  }
  check(
    '空流仍抛空响应错误',
    errEmpty !== null && String(errEmpty.message).includes('空内容'),
    String(errEmpty?.message),
  );
} finally {
  server.closeAllConnections?.();
  await new Promise((resolve) => {
    server.close(resolve);
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
}

summary('Anthropic Tool Calling');
process.exit(exitCodeForFailures());
