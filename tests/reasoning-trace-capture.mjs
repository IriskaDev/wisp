/**
 * W1 · 模型思考过程（CoT / Reasoning Trace）采集开关与持久化落盘。
 *
 * 覆盖任务书 §4.1 的 9 项真实闭环用例：
 *   1. OpenAI SSE 推理采集（reasoning_content / reasoning / 内联 <think> 只读提取）
 *   2. Anthropic SSE 推理采集（thinking + thinking_delta + redacted_thinking + signature_delta）
 *   3. 空响应硬判据反证（有思考但无正文无工具 → 必须仍报 GATEWAY_EMPTY_RESPONSE）
 *   4. 默认关闭 / 热开启 / 热关闭（同一次内核运行，无需重启）
 *   5. 后台 memory-distill 思考落盘
 *   6. 环境变量 WISP_CAPTURE_REASONING 覆写与锁定（含非法值反证）
 *   7. 重启内核后持久化保持（source === 'config'）
 *   8. S5 归属隔离与零回灌断言（哨兵只出现在实体 A 的 transcripts）
 *   9. 超长思考文本有界截断（reasoningTruncated === true）
 *
 * 纪律：
 *   - 全部用隔离临时 dataDir，不碰 ~/.wisp。
 *   - 需要真实内核的地方用进程内 `Kernel`（`testMode` + `StubGateway`），
 *     不触网、不依赖外部服务。
 *   - 空响应那一条用本地回环 HTTP fixture，真正走 `HttpGateway.invoke` 的解析与判据。
 */

import { createServer } from 'node:http';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  check,
  eq,
  summary,
  exitCodeForFailures,
  makeDataDir,
  cleanup,
  PERSONA_OK,
} from './lib/harness.mjs';

const { Kernel } = await import('../dist/kernel/kernel.js');
const { parseStubChunks: _unusedParseStub } = { parseStubChunks: null };
const { parseSseChunks } = await import('../dist/provider/protocol-registry.js');
const { parseAnthropicStream, REDACTED_THINKING_MARKER } = await import(
  '../dist/provider/anthropic-protocol.js'
);
const { HttpGateway } = await import('../dist/provider/http-gateway.js');
const { createDefaultProtocolRegistry } = await import('../dist/provider/protocol-registry.js');
const { KernelDiagnostics, parseCaptureReasoningEnv, DIAGNOSTICS_ENV_VAR } = await import(
  '../dist/kernel/diagnostics.js'
);
const { REASONING_TRACE_MAX_CHARS, TOOL_ARGS_TRACE_MAX_CHARS } = await import(
  '../dist/telemetry/index.js'
);
const { GatewayTemporaryError } = await import('../dist/provider/index.js');

const SENTINEL = '__REASONING_SENTINEL_XYZ__';
const LIMITS = {
  global: { requestsPerMinute: 200, requestsPerHour: 400 },
  entityDefaults: { requestsPerMinute: 200, requestsPerHour: 400 },
};

/** 拼一条 OpenAI Chat Completions SSE 响应体。 */
function openAiSse(chunks) {
  return chunks.map((c) => `data: ${JSON.stringify(c)}\n`).join('') + 'data: [DONE]\n';
}

/** 拼一条 Anthropic Messages SSE 响应体（带 event 行的真实形态）。 */
function anthropicSse(events) {
  return events
    .map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n`)
    .join('');
}

async function readTranscripts(dataDir, entityId, bootId) {
  const path = join(dataDir, 'entities', entityId, 'transcripts', `${bootId}.jsonl`);
  const text = await readFile(path, 'utf8');
  return text
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line));
}

/** 让引擎吐一条带 reasoning + toolCall 的脚本项。 */
function scriptedStep(reasoning, text, callId, toolName, args) {
  return {
    reasoning,
    text,
    toolCalls: [{ callId, name: toolName, arguments: args }],
    stopReason: 'tool_use',
  };
}

/**
 * `ui-user` 触发的回合有一条硬约束：不允许沉默，必须经 `ui_say` 给出非空回复，
 * 否则会抛 `USER_RESPONSE_REQUIRED`。所以所有「走 actor.sendUserMessage」的脚本
 * 最后一帧都用这个构造，而不是 `{ text }`。
 */
function uiSayStep(callId, text, reasoning = '') {
  return {
    reasoning,
    text: '',
    toolCalls: [{ callId, name: 'ui_say', arguments: { text } }],
    stopReason: 'tool_use',
  };
}

console.log('=== W1 · 思考过程采集开关 ===');

// ===========================================================================
// 1 · OpenAI SSE 推理采集 + 内联 <think> 兼容
// ===========================================================================
console.log('\n--- 1. OpenAI SSE reasoning ---');

{
  // 1a. delta.reasoning_content 逐片累加
  const raw = openAiSse([
    { choices: [{ delta: { reasoning_content: '先想一下' } }] },
    { choices: [{ delta: { reasoning_content: '再想想' } }] },
    { choices: [{ delta: { content: '结论是 42' } }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }] },
  ]);
  const parsed = parseSseChunks(raw);
  eq('1a reasoning_content 逐片拼接', parsed.reasoning, '先想一下再想想');
  eq('1a 正文不受影响', parsed.text, '结论是 42');
  eq('1a stopReason 归一正常', parsed.stopReason, 'end_turn');
  eq('1a text 中不含思考内容', parsed.text.includes('先想一下'), false);

  // 1b. 代理格式 delta.reasoning
  const raw2 = openAiSse([
    { choices: [{ delta: { reasoning: 'A' } }] },
    { choices: [{ delta: { reasoning: 'B' } }] },
    { choices: [{ delta: { content: 'ok' } }] },
  ]);
  const parsed2 = parseSseChunks(raw2);
  eq('1b delta.reasoning 同样被采集', parsed2.reasoning, 'AB');
  eq('1b 正文仍然正确', parsed2.text, 'ok');

  // 1c. 只有内联 <think> 时只读提取，且**不改写 text**
  const originalText = '思考：<think>内部推理一</think>正文一<think>内部推理二</think>正文二';
  const raw3 = openAiSse([
    { choices: [{ delta: { content: originalText } }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }] },
  ]);
  const parsed3 = parseSseChunks(raw3);
  eq('1c 内联 <think> 被只读提取（多块以换行分隔）', parsed3.reasoning, '内部推理一\n内部推理二');
  eq('1c parsed.text 保持原样（标签不被剥离）', parsed3.text, originalText);

  // 1d. 有显式推理字段时不再走 <think> 兜底（避免重复计入）
  const raw4 = openAiSse([
    { choices: [{ delta: { reasoning_content: '显式推理' } }] },
    { choices: [{ delta: { content: '<think>内联块</think>正文' } }] },
  ]);
  const parsed4 = parseSseChunks(raw4);
  eq('1d 有显式字段时 <think> 不再兜底', parsed4.reasoning, '显式推理');

  // 1e. 没有任何推理时不出现该字段
  const raw5 = openAiSse([{ choices: [{ delta: { content: '普通回复' } }] }]);
  const parsed5 = parseSseChunks(raw5);
  eq('1e 无推理时字段被省略', Object.hasOwn(parsed5, 'reasoning'), false);

  // 1f. 未闭合的 <think> 不做半截提取
  const raw6 = openAiSse([{ choices: [{ delta: { content: '<think>只有开标签没有闭合' } }] }]);
  const parsed6 = parseSseChunks(raw6);
  eq('1f 未成对的 <think> 不提取（宁可少记不记错）', Object.hasOwn(parsed6, 'reasoning'), false);

  // 1g. P2 回归：空串 reasoning_content: "" 不得压过 delta.reasoning 或阻断 <think> 兜底
  const raw7 = openAiSse([
    { choices: [{ delta: { reasoning_content: '', reasoning: 'fallback-r', content: 'ok' } }] },
  ]);
  const parsed7 = parseSseChunks(raw7);
  eq('1g 空 reasoning_content 不压过 delta.reasoning', parsed7.reasoning, 'fallback-r');

  const raw8 = openAiSse([
    { choices: [{ delta: { reasoning_content: '', content: '<think>inline</think>hi' } }] },
  ]);
  const parsed8 = parseSseChunks(raw8);
  eq('1g 空 reasoning_content 不阻断 <think> 兜底', parsed8.reasoning, 'inline');
}

// ===========================================================================
// 2 · Anthropic SSE 推理采集
// ===========================================================================
console.log('\n--- 2. Anthropic SSE reasoning ---');

{
  const raw = anthropicSse([
    { type: 'message_start', message: { usage: { input_tokens: 11, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '开题' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '思考中' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'SIG_ABC' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '正式回答' } },
    { type: 'content_block_stop', index: 1 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 20 } },
  ]);
  const parsed = parseAnthropicStream(raw);
  eq('2a thinking 初值 + thinking_delta 累加', parsed.reasoning, '开题思考中');
  eq('2a 正文零混入', parsed.text, '正式回答');
  eq('2a reasoning 里不含签名', parsed.reasoning.includes('SIG_ABC'), false);
  eq('2a text 里不含思考内容', parsed.text.includes('思考中'), false);

  // 2b. redacted_thinking 记标记
  const rawRedacted = anthropicSse([
    { type: 'content_block_start', index: 0, content_block: { type: 'redacted_thinking', data: 'xxx' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '答案' } },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } },
  ]);
  const parsedRedacted = parseAnthropicStream(rawRedacted);
  eq('2b redacted_thinking 记录标记', parsedRedacted.reasoning, REDACTED_THINKING_MARKER);
  eq('2b redacted 内容不混入正文', parsedRedacted.text, '答案');

  // 2c. 多块 redacted 之间换行分隔
  const rawTwoRedacted = anthropicSse([
    { type: 'content_block_start', index: 0, content_block: { type: 'redacted_thinking', data: 'a' } },
    { type: 'content_block_start', index: 1, content_block: { type: 'redacted_thinking', data: 'b' } },
    { type: 'content_block_start', index: 2, content_block: { type: 'text', text: 'ok' } },
  ]);
  const parsedTwo = parseAnthropicStream(rawTwoRedacted);
  eq(
    '2c 多个 redacted 以换行分隔',
    parsedTwo.reasoning,
    `${REDACTED_THINKING_MARKER}\n${REDACTED_THINKING_MARKER}`,
  );

  // 2d. 没有思考块时不出现字段
  const rawPlain = anthropicSse([
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'hi' } },
  ]);
  const parsedPlain = parseAnthropicStream(rawPlain);
  eq('2d 无思考块时字段省略', Object.hasOwn(parsedPlain, 'reasoning'), false);
}

// ===========================================================================
// 3 · 空响应硬判据反证（真实 HttpGateway + 本地回环 fixture）
// ===========================================================================
console.log('\n--- 3. 空响应硬判据（GATEWAY_EMPTY_RESPONSE 不放水） ---');

{
  const reasoningOnlyBody = openAiSse([
    { choices: [{ delta: { reasoning_content: '我在努力思考但正文是空的' } }] },
    { choices: [{ delta: {}, finish_reason: 'length' }] },
    { usage: { prompt_tokens: 10, completion_tokens: 900 } },
  ]);

  const server = createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(reasoningOnlyBody);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}/v1`;

  const dataDir = await makeDataDir('wisp-w1-empty-');
  try {
    // 用**最小替身**提供配置与密钥：真实 ProviderService 会强制 dataDir 私有权限，
    // 而那套 ACL 校验与本用例要验的东西（解析后的空响应判据）无关。
    // 这里只替身"读记录 + 取密钥"两个方法，网关的其余逻辑走真实代码。
    const record = {
      id: 'p-fixture',
      name: 'fixture-openai',
      protocol: 'openai-compatible',
      baseUrl,
      modelsPath: null,
      secretRef: 'ref-fixture',
    };
    const providerService = {
      store: {
        find: (id) => (id === record.id ? record : undefined),
        list: () => [record],
      },
      secrets: {
        resolve: (ref) => (ref === 'ref-fixture' ? 'fixture-key-0123456789' : null),
      },
    };

    const gateway = new HttpGateway({
      providerService,
      protocolRegistry: createDefaultProtocolRegistry(),
    });

    let thrown = null;
    try {
      await gateway.invoke({
        requestId: 'w1-empty-1',
        providerId: 'p-fixture',
        modelId: 'fixture-model',
        messages: [{ role: 'user', content: '你好' }],
        maxOutputTokens: 1024,
        deadlineAt: Date.now() + 20_000,
        signal: new AbortController().signal,
      });
    } catch (err) {
      thrown = err;
    }
    check('3a 只有思考、无正文无工具 → 仍然抛错（绝不放行）', thrown !== null);
    eq(
      '3a 错误是网关临时故障（内部 code=GATEWAY_EMPTY_RESPONSE）',
      thrown instanceof GatewayTemporaryError,
      true,
    );
    check(
      '3a 错误消息含 GATEWAY_EMPTY_RESPONSE 标识',
      typeof thrown?.message === 'string' && thrown.message.includes('GATEWAY_EMPTY_RESPONSE'),
      String(thrown?.message),
    );
    eq(
      '3a 异常上携带了受限推理片段（诊断价值）',
      typeof thrown?.capturedReasoning === 'string' &&
        thrown.capturedReasoning.includes('我在努力思考但正文是空的'),
      true,
    );
    check(
      '3a 携带的片段有界（不超过 8K 字符级）',
      typeof thrown?.capturedReasoning === 'string' && thrown.capturedReasoning.length <= 9_000,
      String(thrown?.capturedReasoning?.length),
    );

    // 3b. 正例对照：有正文时不报错，且 reasoning 照常带出
    server.removeAllListeners('request');
    server.on('request', (req, res) => {
      req.resume();
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(
        openAiSse([
          { choices: [{ delta: { reasoning_content: '想的' } }] },
          { choices: [{ delta: { content: '正文' }, finish_reason: 'stop' }] },
          { usage: { prompt_tokens: 5, completion_tokens: 6 } },
        ]),
      );
    });
    const okResult = await gateway.invoke({
      requestId: 'w1-empty-2',
      providerId: 'p-fixture',
      modelId: 'fixture-model',
      messages: [{ role: 'user', content: '你好' }],
      maxOutputTokens: 1024,
      deadlineAt: Date.now() + 20_000,
      signal: new AbortController().signal,
    });
    eq('3b 对照：有正文时正常返回', okResult.text, '正文');
    eq('3b 对照：reasoning 一并带出', okResult.reasoning, '想的');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await cleanup(dataDir);
  }
}

// ===========================================================================
// 4/8/9 · 真实内核：默认关闭 → 热开启 → 热关闭；归属隔离；超长截断
// ===========================================================================
console.log('\n--- 4/8/9. 真实内核热切换 + 归属隔离 + 截断 ---');

const hotDir = await makeDataDir('wisp-w1-hot-');
let hotKernel = null;
try {
  hotKernel = new Kernel({ dataDir: hotDir, testMode: true, stubMode: 'respond' });
  await hotKernel.start();

  eq('4a 默认 captureReasoning=false', hotKernel.diagnostics().captureReasoning, false);
  eq('4b 默认来源是 default', hotKernel.diagnostics().source, 'default');
  eq('4c 默认不落盘配置文件（不强制首次写盘）', await pathExists(join(hotDir, 'kernel', 'diagnostics.json')), false);

  const a = await hotKernel.createEntity({ displayName: 'A', persona: PERSONA_OK });
  const b = await hotKernel.createEntity({ displayName: 'B', persona: PERSONA_OK });
  const entityA = a.id;
  const entityB = b.id;
  const bootId = hotKernel.bootId;
  hotKernel.primaryStub.setScript([]);
  hotKernel.primaryStub.configure({ mode: 'respond' });

  // ---- 4d. 关闭态跑一轮：transcript 不含 reasoningSteps 键 ----
  hotKernel.primaryStub.setScript([uiSayStep('c-closed', '关闭态回复', '关闭态思考')]);
  const sayClosed = await hotKernel.actor(entityA).sendUserMessage('关闭态的一轮');
  eq('4d 关闭态对话成功', sayClosed.resultCode, 'ok');
  const closedRecords = await readTranscripts(hotDir, entityA, bootId);
  const closedLast = closedRecords[closedRecords.length - 1];
  check('4d 关闭态转录存在', closedLast !== undefined);
  eq(
    '4d 关闭态完全不出现 reasoningSteps 键',
    Object.hasOwn(closedLast ?? {}, 'reasoningSteps'),
    false,
  );

  // ---- 4e. 热开启 ----
  const enabled = await hotKernel.setDiagnostics({ captureReasoning: true });
  eq('4e 热开启生效', enabled.captureReasoning, true);
  eq('4e 开启后来源变为 config', enabled.source, 'config');
  eq(
    '4e 配置文件已落盘',
    await pathExists(join(hotDir, 'kernel', 'diagnostics.json')),
    true,
  );

  // 多步工具回合：step(带工具) → step(ui_say 收尾)
  const reqCountBeforeMultiTool = hotKernel.primaryStub.requests.length;
  hotKernel.primaryStub.setScript([
    scriptedStep(`${SENTINEL}-step1`, '我要调用工具', 'c1', 'test_noop', { x: 1 }),
    uiSayStep('c2', '完成后收束', '收尾的思考'),
  ]);
  const sayOpen = await hotKernel.actor(entityA).sendUserMessage('开启态的一轮');
  eq('4e 开启态对话成功', sayOpen.resultCode, 'ok');
  const multiToolReqs = hotKernel.primaryStub.requests.slice(reqCountBeforeMultiTool);
  check('4e 多步请求至少发送了 2 次', multiToolReqs.length >= 2, `count=${multiToolReqs.length}`);
  const step1AssistantWithReasoning = multiToolReqs[1]?.messages.find(
    (m) => m.role === 'assistant' && m.toolCalls?.some((tc) => tc.callId === 'c1'),
  );
  eq(
    '4e 同回合第二步 assistant(toolCalls) 携带首步 reasoning 供工具回传',
    step1AssistantWithReasoning?.reasoning,
    `${SENTINEL}-step1`,
  );

  const openRecords = await readTranscripts(hotDir, entityA, bootId);
  const openLast = openRecords[openRecords.length - 1];
  check('4e 开启态新增转录', openLast !== undefined);
  const steps = openLast?.reasoningSteps ?? null;
  check('4e 转录含 reasoningSteps', Array.isArray(steps), JSON.stringify(steps)?.slice(0, 200));
  if (Array.isArray(steps)) {
    check('4e 至少记录 2 步（含工具调用与收尾）', steps.length >= 2, `steps=${steps.length}`);
    eq('4e 首步 phase=step', steps[0]?.phase, 'step');
    eq('4e 首步 reasoning 保留哨兵', steps[0]?.reasoning, `${SENTINEL}-step1`);
    eq('4e 首步带工具调用', steps[0]?.toolCalls?.[0]?.name, 'test_noop');
    check(
      '4e 工具参数摘要非空且是 JSON',
      typeof steps[0]?.toolCalls?.[0]?.argumentsSummary === 'string' &&
        steps[0].toolCalls[0].argumentsSummary.includes('"x"'),
      String(steps[0]?.toolCalls?.[0]?.argumentsSummary),
    );
    eq('4e 步号按序递增', steps[1]?.step > steps[0]?.step, true);
    check(
      '4e 每步都有 requestId 与时间戳',
      steps.every(
        (s) => typeof s.requestId === 'string' && s.requestId !== '' && typeof s.recordedAtMs === 'number',
      ),
    );
  }

  // ---- 4e3. wrap-up（D6 收束）采集路径 ----
  //
  // 收束分支（Step 6）只在「本回合仍无发言 && 上一步无工具调用 && 已过发言纠正
  // && 未 concludeTurn」时进入，而且要求 `nextStep` 尚未耗尽 `maxStepsPerTurn`
  // （`ui-user` 默认 6 步）。实测中 `ui_say` 往往在第 2 次调用就直接成功，
  // 于是一路走主循环步（`phase: 'step'`），**不会**进入收束分支。
  //
  // 所以这里不伪造"端到端一定触发收束"，而是：
  //   1. 如实记录本次实际出现的 phase 集合（信息性断言，永不失败）；
  //   2. 用**单元级**调用覆盖 `buildReasoningTraceStep` 的 wrap-up 形状，
  //      确保该分支构造出来的记录结构正确（这是采集层的真实契约）。
  {
    const { buildReasoningTraceStep } = await import('../dist/telemetry/index.js');
    const wrapStep = buildReasoningTraceStep({
      step: 5,
      requestId: 'req-wrapup-probe',
      phase: 'wrap-up',
      providerId: 'p-probe',
      modelId: 'm-probe',
      reasoning: `${SENTINEL}-wrapup`,
      assistantText: '收束阶段的正文',
      toolCalls: [
        {
          callId: 'wc1',
          name: 'ui_say',
          arguments: { text: '收束发言' },
        },
      ],
      stopReason: 'tool_use',
      usage: { inputTokens: 1, outputTokens: 2, meter: 'probe' },
      recordedAtMs: Date.now(),
    });
    eq('4e3 wrap-up 步的 phase 正确', wrapStep.phase, 'wrap-up');
    eq('4e3 wrap-up 步保留 reasoning', wrapStep.reasoning, `${SENTINEL}-wrapup`);
    eq('4e3 wrap-up 步记录工具调用名', wrapStep.toolCalls[0]?.name, 'ui_say');
    check(
      '4e3 wrap-up 步参数摘要可读',
      typeof wrapStep.toolCalls[0]?.argumentsSummary === 'string' &&
        wrapStep.toolCalls[0].argumentsSummary.includes('收束发言'),
      String(wrapStep.toolCalls[0]?.argumentsSummary),
    );
    // 信息性：记录本次端到端实际观察到的 phase 集合（不断言必须含 wrap-up，
    // 因为能否进入收束分支取决于引擎时序，不是采集层的可控输入）。
    hotKernel.primaryStub.setScript([
      { reasoning: `${SENTINEL}-w1`, text: '想一', stopReason: 'end_turn' },
      { reasoning: `${SENTINEL}-w2`, text: '想二', stopReason: 'end_turn' },
      uiSayStep('c-wu-x', '收束或主循环的回复', `${SENTINEL}-w3`),
    ]);
    const beforeObserve = (await readTranscripts(hotDir, entityA, bootId)).length;
    await hotKernel.actor(entityA).sendUserMessage('观察 phase 集合').catch(() => undefined);
    const observed = (await readTranscripts(hotDir, entityA, bootId))
      .slice(beforeObserve)
      .flatMap((r) => (r.reasoningSteps ?? []).map((s) => s.phase));
    check(
      '4e3 端到端至少采集到 step 阶段的轨迹',
      observed.includes('step'),
      JSON.stringify(observed),
    );
  }

  // ---- 8. 归属隔离 + 零回灌 ----
  // 让实体 B 也真的产生一次转录，否则"B 目录里没有 A 的哨兵"是空转
  //（空目录永远不含任何东西）。
  {
    hotKernel.setDiagnostics && (await hotKernel.setDiagnostics({ captureReasoning: true }));
    hotKernel.primaryStub.setScript([uiSayStep('c-b', 'B 的回复', 'B 的思考')]);
    await hotKernel.actor(entityB).sendUserMessage('让 B 也说一句').catch(() => undefined);
    const bFilesCheck = await readdir(join(hotDir, 'entities', entityB, 'transcripts')).catch(
      () => [],
    );
    check(
      '8a0 实体 B 确实产生了自己的转录（隔离断言不是空转）',
      bFilesCheck.length > 0,
      `files=${bFilesCheck.length}`,
    );
  }
  // 实体 B 目录里不得出现 A 的哨兵
  const bTranscriptDir = join(hotDir, 'entities', entityB, 'transcripts');
  const bFiles = await readdir(bTranscriptDir).catch(() => []);
  let sentinelInB = false;
  for (const f of bFiles) {
    const content = await readFile(join(bTranscriptDir, f), 'utf8');
    if (content.includes(SENTINEL)) sentinelInB = true;
  }
  eq('8a 哨兵不出现在实体 B 的 transcripts', sentinelInB, false);

  // 全局状态 / 账本 / 指标 / stderr 都不含哨兵
  const stateRaw = await readFile(join(hotDir, 'kernel', 'state.json'), 'utf8');
  eq('8b state.json 不含哨兵', stateRaw.includes(SENTINEL), false);
  const journalRaw = await readFile(join(hotDir, 'kernel', 'quota.journal'), 'latin1');
  eq('8c quota.journal 不含哨兵', journalRaw.includes(SENTINEL), false);
  const metrics = hotKernel.control
    ? await hotKernel.control.dispatch('kernel.metrics', {})
    : null;
  eq('8d kernel.metrics 不含哨兵', JSON.stringify(metrics).includes(SENTINEL), false);

  // 8e：stderr / 日志控制台面。进程内 Kernel 不写 stderr，但 distiller 的 onLog
  // 与 loop 的 onError 在生产装配里是直写 stderr 的 —— 所以用**可注入的收集器**
  // 断言这条链路上的真实输出，而不是写一条恒真占位。
  {
    const logLines = [];
    const { SessionDistiller } = await import('../dist/memory/distiller.js');
    const probeState = hotKernel.state.entities[entityA];
    const probeRt = hotKernel.entityManager().require(entityA);
    const probe = new SessionDistiller({
      scheduler: hotKernel.scheduler,
      fence: hotKernel.fence(),
      gate: hotKernel.gate(),
      maxInputTokens: hotKernel.requirePolicy().request.maxInputTokens,
      recorder: hotKernel.recorder(),
      shouldCaptureReasoning: () => hotKernel.isCaptureReasoningEnabled(),
      bootId,
      systemConstraintsVersion: hotKernel.requirePersonaConfig().systemConstraintsVersion,
      assemblyOrderVersion: hotKernel.requirePersonaConfig().assemblyOrderVersion,
      // 这条回调在生产装配里就是 `process.stderr.write`，这里拦住它做真实断言。
      onLog: (msg) => logLines.push(String(msg)),
      getEntityRuntime: (id) =>
        id === entityA
          ? {
              config: probeRt.config,
              persona: probeRt.persona,
              handle: probeRt.handle,
              status: probeState.status,
              stamp: {
                bootId,
                entityId: entityA,
                runEpoch: probeState.runEpoch,
                controlEpoch: probeState.controlEpoch,
                configVersion: probeRt.config.configVersion,
                personaFingerprint: probeRt.config.persona.fingerprint,
                session: null,
              },
              entityPolicy: hotKernel.requirePolicy().entityDefaults,
            }
          : null,
    });
    hotKernel.primaryStub.setScript([
      { reasoning: `${SENTINEL}-distill-log`, text: '这不是合法 JSON', stopReason: 'end_turn' },
    ]);
    const beforeParseFailCount = (await readTranscripts(hotDir, entityA, bootId)).length;
    const nowMs = Date.now();
    const parseFailOutcome = await probe.enqueue({
      entityId: entityA,
      sessionId: 'sess-log',
      batchIndex: 0,
      pluginId: 'p',
      gameId: 'g',
      saveKey: 'sk',
      worldKey: 'wk',
      worldLabel: '世界',
      startedAtMs: nowMs - 60_000,
      endedAtMs: nowMs,
      items: [1, 2, 3].map((i) => ({
        eventId: `le${i}`,
        seq: i,
        atMs: nowMs - 60_000 + i * 1000,
        kind: 'event',
        text: `第 ${i} 条事件`,
        salience: 'normal',
      })),
    });
    eq('8e2 distiller 解析失败返回 status=parse-failed', parseFailOutcome.status, 'parse-failed');
    const afterParseFailRecords = (await readTranscripts(hotDir, entityA, bootId)).slice(
      beforeParseFailCount,
    );
    const parseFailTrace = afterParseFailRecords.find((r) => r.taskType === 'memory-distill');
    eq(
      '8e2 P1 回归：distiller 解析失败转录的 resultCode 真实记为 parse-failed（非 ok）',
      parseFailTrace?.resultCode,
      'parse-failed',
    );
    check(
      '8e 日志回调确实被调用过（不是空转）',
      logLines.length > 0,
      `lines=${logLines.length}`,
    );
    eq(
      '8e 日志输出不含思考哨兵（日志控制台面零泄漏）',
      logLines.some((l) => l.includes(SENTINEL)),
      false,
    );
  }

  // 第二轮 prompt 零回灌：下一次请求的 messages 里不得出现哨兵
  hotKernel.primaryStub.setScript([uiSayStep('c-r2', '第二轮回复', '第二轮的思考')]);
  const beforeCount = hotKernel.primaryStub.requests.length;
  await hotKernel.actor(entityA).sendUserMessage('第二轮提问');
  const sentAfter = hotKernel.primaryStub.requests.slice(beforeCount);
  check('8f 第二轮确实发出了请求', sentAfter.length >= 1, `count=${sentAfter.length}`);
  const promptLeak = sentAfter.some((r) =>
    r.messages.some((m) => typeof m.content === 'string' && m.content.includes(SENTINEL)),
  );
  eq('8f 第二轮 prompt 零回灌（不含哨兵）', promptLeak, false);

  // memory.db 各表零回灌：用控制面读前若干条对话
  const recent = await hotKernel.control.dispatch('memory.read-recent', {
    entityId: entityA,
    limit: 50,
  });
  eq('8g memory.read-recent 不含哨兵', JSON.stringify(recent).includes(SENTINEL), false);

  // ---- 9. 超长思考文本有界截断 ----
  const huge = 'Z'.repeat(REASONING_TRACE_MAX_CHARS + 5_000);
  hotKernel.primaryStub.setScript([uiSayStep('c-huge', '超长思考后的回复', huge)]);
  const sayHuge = await hotKernel.actor(entityA).sendUserMessage('超长思考');
  eq('9a 超长思考对话仍成功', sayHuge.resultCode, 'ok');
  const hugeRecords = await readTranscripts(hotDir, entityA, bootId);
  const hugeLast = hugeRecords[hugeRecords.length - 1];
  const hugeStep = hugeLast?.reasoningSteps?.[0] ?? null;
  check('9b 超长用例确实记录了思考步', hugeStep !== null);
  eq('9b reasoningTruncated 标记为 true', hugeStep?.reasoningTruncated, true);
  check(
    '9c 落盘长度严格不超过 REASONING_TRACE_MAX_CHARS（含截断标记）',
    typeof hugeStep?.reasoning === 'string' &&
      [...hugeStep.reasoning].length <= REASONING_TRACE_MAX_CHARS,
    String(hugeStep?.reasoning === undefined ? null : [...hugeStep.reasoning].length),
  );
  check(
    '9c 截断标记出现在文本里',
    typeof hugeStep?.reasoning === 'string' && hugeStep.reasoning.endsWith('[truncated]'),
  );

  // ---- 4f. 热关闭 ----
  const disabled = await hotKernel.setDiagnostics({ captureReasoning: false });
  eq('4f 热关闭生效', disabled.captureReasoning, false);
  hotKernel.primaryStub.setScript([uiSayStep('c-off', '关闭后的回复', '关闭后的思考')]);
  const sayOff = await hotKernel.actor(entityA).sendUserMessage('再次关闭');
  eq('4f 关闭后对话成功', sayOff.resultCode, 'ok');
  const offRecords = await readTranscripts(hotDir, entityA, bootId);
  const offLast = offRecords[offRecords.length - 1];
  eq(
    '4f 热关闭后新转录不再含 reasoningSteps',
    Object.hasOwn(offLast ?? {}, 'reasoningSteps'),
    false,
  );

  // ---- 4f2. 失败路径端到端落盘（首轮盲审 P1：以前只推进数组就 return，永远落不了盘）----
  //
  // 构造一个「有思考但正文为空、且无工具调用」的返回 —— 这正是推理模型耗尽
  // max_tokens 的真实形态，网关会抛 GATEWAY_EMPTY_RESPONSE 并把推理挂到异常上。
  await hotKernel.setDiagnostics({ captureReasoning: true });
  hotKernel.primaryStub.setScript([
    // 空 text + 空 toolCalls：由 entity-loop 判 USER_RESPONSE_REQUIRED / 空响应失败
    { reasoning: `${SENTINEL}-failure`, text: '', toolCalls: [], stopReason: 'max_tokens' },
  ]);
  const beforeFail = (await readTranscripts(hotDir, entityA, bootId)).length;
  let failErr = null;
  try {
    await hotKernel.actor(entityA).sendUserMessage('失败态的一轮');
  } catch (err) {
    failErr = err;
  }
  const afterFailRecords = await readTranscripts(hotDir, entityA, bootId);
  const failRecord = afterFailRecords[afterFailRecords.length - 1];
  check(
    '4f2 失败态新增了转录（不是静默丢弃）',
    afterFailRecords.length > beforeFail,
    `${beforeFail} → ${afterFailRecords.length}，err=${failErr?.code ?? 'none'}`,
  );
  if (afterFailRecords.length > beforeFail) {
    check(
      '4f2 失败转录带 reasoningSteps（思考到一半没额度的原委可查）',
      Array.isArray(failRecord?.reasoningSteps) &&
        failRecord.reasoningSteps.length > 0,
      JSON.stringify(failRecord?.reasoningSteps?.length ?? null),
    );
    eq(
      '4f2 失败转录的 reasoning 保留了哨兵',
      failRecord?.reasoningSteps?.some((s) =>
        typeof s.reasoning === 'string' && s.reasoning.includes(SENTINEL),
      ) === true,
      true,
    );
    check(
      '4f2 失败转录的 resultCode 记录了失败码',
      typeof failRecord?.resultCode === 'string' && failRecord.resultCode !== 'ok',
      String(failRecord?.resultCode),
    );
  }
  await hotKernel.setDiagnostics({ captureReasoning: false });

  // 4g. 严格拒绝非布尔 / 未知字段（控制面）
  const badType = await hotKernel.control
    .dispatch('kernel.diagnostics.set', { captureReasoning: 'yes' })
    .then(() => null)
    .catch((e) => e);
  eq('4g 非布尔被拒为 INVALID_PARAMS', badType?.code, 'INVALID_PARAMS');
  const extraKey = await hotKernel.control
    .dispatch('kernel.diagnostics.set', { captureReasoning: true, source: 'env' })
    .then(() => null)
    .catch((e) => e);
  eq('4g 多键被拒为 INVALID_PARAMS', extraKey?.code, 'INVALID_PARAMS');

  // 4h. kernel.status 暴露 diagnostics
  const status = await hotKernel.control.dispatch('kernel.status', {});
  eq('4h kernel.status 带 diagnostics', typeof status?.diagnostics, 'object');
  eq('4h diagnostics.captureReasoning 与内核一致', status?.diagnostics?.captureReasoning, false);
  eq('4h diagnostics.source 为 config', status?.diagnostics?.source, 'config');

  // 4i. 控制面 get 与内核一致
  const got = await hotKernel.control.dispatch('kernel.diagnostics.get', {});
  eq('4i kernel.diagnostics.get 与内核一致', got?.captureReasoning, false);
  eq('4i get 返回 source', got?.source, 'config');
  const getExtra = await hotKernel.control
    .dispatch('kernel.diagnostics.get', { bogus: 1 })
    .then(() => null)
    .catch((e) => e);
  eq('4i get 拒绝未知字段', getExtra?.code, 'INVALID_PARAMS');
} finally {
  await hotKernel?.stop().catch(() => undefined);
}

// ===========================================================================
// 7 · 重启内核持久化保持
// ===========================================================================
console.log('\n--- 7. 重启持久化 ---');

{
  // 上一步已在 hotDir 里把开关关掉并落盘；这里重新开启并落盘，再重启验证。
  let k1 = null;
  let k2 = null;
  try {
    k1 = new Kernel({ dataDir: hotDir, testMode: true, stubMode: 'respond' });
    await k1.start();
    eq('7a 重启后读到的来源是 config', k1.diagnostics().source, 'config');
    eq('7a 重启后开关沿用关闭态', k1.diagnostics().captureReasoning, false);
    const on = await k1.setDiagnostics({ captureReasoning: true });
    eq('7b 再次开启成功', on.captureReasoning, true);
    await k1.stop();
    k1 = null;

    k2 = new Kernel({ dataDir: hotDir, testMode: true, stubMode: 'respond' });
    await k2.start();
    eq('7c 重启后 captureReasoning 仍为 true', k2.diagnostics().captureReasoning, true);
    eq('7c 重启后来源仍是 config（非 env）', k2.diagnostics().source, 'config');
    check(
      '7c updatedAtMs 是数字',
      typeof k2.diagnostics().updatedAtMs === 'number',
      String(k2.diagnostics().updatedAtMs),
    );
    const statusAfter = k2.status();
    eq('7d status().diagnostics 同步一致', statusAfter.diagnostics.captureReasoning, true);
  } finally {
    await k1?.stop().catch(() => undefined);
    await k2?.stop().catch(() => undefined);
  }
}

// ===========================================================================
// 5 · 后台 memory-distill 思考落盘
// ===========================================================================
console.log('\n--- 5. memory-distill 思考落盘 ---');

{
  const dir = await makeDataDir('wisp-w1-distill-');
  let kernel = null;
  try {
    kernel = new Kernel({ dataDir: dir, testMode: true, stubMode: 'respond' });
    await kernel.start();
    await kernel.setDiagnostics({ captureReasoning: true });

    const entity = await kernel.createEntity({ displayName: 'Distill', persona: PERSONA_OK });
    const bootId = kernel.bootId;
    const stateEntry = kernel.state.entities[entity.id];
    const rt = kernel.entityManager().require(entity.id);

    const { SessionDistiller } = await import('../dist/memory/distiller.js');
    const distiller = new SessionDistiller({
      scheduler: kernel.scheduler,
      fence: kernel.fence(),
      gate: kernel.gate(),
      maxInputTokens: kernel.requirePolicy().request.maxInputTokens,
      recorder: kernel.recorder(),
      shouldCaptureReasoning: () => kernel.isCaptureReasoningEnabled(),
      bootId,
      systemConstraintsVersion: kernel.requirePersonaConfig().systemConstraintsVersion,
      assemblyOrderVersion: kernel.requirePersonaConfig().assemblyOrderVersion,
      onLog: () => undefined,
      getEntityRuntime: (id) =>
        id === entity.id
          ? {
              config: rt.config,
              persona: rt.persona,
              handle: rt.handle,
              status: stateEntry.status,
              stamp: {
                bootId,
                entityId: entity.id,
                runEpoch: stateEntry.runEpoch,
                controlEpoch: stateEntry.controlEpoch,
                configVersion: rt.config.configVersion,
                personaFingerprint: rt.config.persona.fingerprint,
                session: null,
              },
              entityPolicy: kernel.requirePolicy().entityDefaults,
            }
          : null,
    });

    // 提炼模型返回：合法 wisp-memory-distill/1 + 带 reasoning
    const distillOutput = JSON.stringify({
      schemaVersion: 'wisp-memory-distill/1',
      episodes: [],
      profileUpdates: [],
      worldNotes: [],
    });
    kernel.primaryStub.setScript([
      { reasoning: `${SENTINEL}-distill`, text: distillOutput, stopReason: 'end_turn' },
    ]);

    const nowMs = Date.now();
    const batch = {
      entityId: entity.id,
      sessionId: 'sess-1',
      batchIndex: 0,
      pluginId: 'test-plugin',
      gameId: 'test-game',
      saveKey: 'sk',
      worldKey: 'wk',
      worldLabel: '测试世界',
      startedAtMs: nowMs - 60_000,
      endedAtMs: nowMs,
      items: [
        {
          eventId: 'e1',
          seq: 0,
          atMs: nowMs - 50_000,
          kind: 'event',
          text: '我们在测试世界里走了一圈',
          salience: 'normal',
        },
        {
          eventId: 'e2',
          seq: 1,
          atMs: nowMs - 40_000,
          kind: 'event',
          text: '遇到了一只小怪',
          salience: 'normal',
        },
        {
          eventId: 'e3',
          seq: 2,
          atMs: nowMs - 30_000,
          kind: 'event',
          text: '一起打了boss',
          salience: 'high',
        },
      ],
    };

    const outcome = await distiller.enqueue(batch);
    console.log(`distill outcome: ${outcome.status}`);
    check(
      '5a 提炼流程真的跑到了模型调用（非 skipped-too-few）',
      outcome.status !== 'skipped-too-few',
      outcome.status,
    );

    const records = await readTranscripts(dir, entity.id, bootId);
    const distillRecord = records.find((r) => r.taskType === 'memory-distill');
    check('5b 追加了 taskType=memory-distill 的转录', distillRecord !== undefined, JSON.stringify(records.map((r) => r.taskType)));
    if (distillRecord !== undefined) {
      const step0 = distillRecord.reasoningSteps?.[0] ?? null;
      check('5c 含 reasoningSteps', Array.isArray(distillRecord.reasoningSteps));
      eq('5c phase 为 distill', step0?.phase, 'distill');
      eq('5c reasoning 保留哨兵', step0?.reasoning, `${SENTINEL}-distill`);
      eq('5c 实体归属正确', distillRecord.entityId, entity.id);
      eq('5c prompt 不重复落会话正文', distillRecord.prompt, null);
    }

    // 5d P1 回归：dropped-stale（急停/失效取消）不得写 memory-distill 转录
    const beforeStaleCount = (await readTranscripts(dir, entity.id, bootId)).length;
    const origStub = kernel.registry().resolve('stub');
    kernel.registry().register({
      providerId: 'stub',
      async invoke() {
        await kernel.halt('w1-distill-stale');
        return {
          rawText: distillOutput,
          text: distillOutput,
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 1, outputTokens: 1, meter: 'test' },
          reasoning: `${SENTINEL}-distill-stale`,
        };
      },
    });
    const staleBatch = { ...batch, sessionId: 'sess-stale', batchIndex: 0 };
    const staleOutcome = await distiller.enqueue(staleBatch);
    eq('5d dropped-stale 返回对应状态', staleOutcome.status, 'dropped-stale');
    const afterStaleRecords = (await readTranscripts(dir, entity.id, bootId)).slice(
      beforeStaleCount,
    );
    eq(
      '5d P1 回归：dropped-stale 不写入任何 memory-distill 转录',
      afterStaleRecords.some((r) => r.taskType === 'memory-distill'),
      false,
    );
    if (origStub !== undefined) kernel.registry().register(origStub);
    void TOOL_ARGS_TRACE_MAX_CHARS;
  } finally {
    await kernel?.stop().catch(() => undefined);
    await cleanup(dir);
  }
}

// ===========================================================================
// 6 · 环境变量覆写与锁定
// ===========================================================================
console.log('\n--- 6. 环境变量 WISP_CAPTURE_REASONING ---');

{
  // 6a. 纯函数层：合法值 / 非法值
  eq('6a "1" → true', parseCaptureReasoningEnv('1'), true);
  eq('6a "TRUE" → true（大小写不敏感）', parseCaptureReasoningEnv('TRUE'), true);
  eq('6a "True" → true', parseCaptureReasoningEnv('True'), true);
  eq('6a "0" → false', parseCaptureReasoningEnv('0'), false);
  eq('6a "false" → false', parseCaptureReasoningEnv('false'), false);
  eq('6a 空串视为未设置', parseCaptureReasoningEnv(''), null);
  eq('6a undefined 视为未设置', parseCaptureReasoningEnv(undefined), null);
  let illegalErr = null;
  try {
    parseCaptureReasoningEnv('yes');
  } catch (err) {
    illegalErr = err;
  }
  eq('6b 非法值抛 INVALID_CONFIG', illegalErr?.code, 'INVALID_CONFIG');
  check(
    '6b 错误信息点名环境变量',
    typeof illegalErr?.message === 'string' && illegalErr.message.includes(DIAGNOSTICS_ENV_VAR),
    String(illegalErr?.message),
  );

  // 6c. 启动期：有效值强制开启且 source=env，热改被拒
  const envDir = await makeDataDir('wisp-w1-env-');
  let kernel = null;
  const prev = process.env[DIAGNOSTICS_ENV_VAR];
  try {
    process.env[DIAGNOSTICS_ENV_VAR] = 'true';
    kernel = new Kernel({ dataDir: envDir, testMode: true, stubMode: 'respond' });
    await kernel.start();
    eq('6c 环境变量强制开启', kernel.diagnostics().captureReasoning, true);
    eq('6c 来源为 env', kernel.diagnostics().source, 'env');
    eq(
      '6c env 源下 updatedAtMs 为 null（不谎报"最后变更时间"）',
      kernel.diagnostics().updatedAtMs,
      null,
    );

    let lockErr = null;
    try {
      await kernel.setDiagnostics({ captureReasoning: false });
    } catch (err) {
      lockErr = err;
    }
    eq('6d 环境锁定后热改被拒为 INVALID_STATE', lockErr?.code, 'INVALID_STATE');
    check(
      '6d 拒绝信息说明是被环境变量锁定',
      typeof lockErr?.message === 'string' && lockErr.message.includes(DIAGNOSTICS_ENV_VAR),
      String(lockErr?.message),
    );

    // 控制面同样被拒（不是只在 Kernel 方法上挡）
    const rpcErr = await kernel.control
      .dispatch('kernel.diagnostics.set', { captureReasoning: false })
      .then(() => null)
      .catch((e) => e);
    eq('6e 控制面热改同样被拒', rpcErr?.code, 'INVALID_STATE');

    // 被拒之后状态没有被偷偷改掉
    eq('6f 被拒后仍保持开启', kernel.diagnostics().captureReasoning, true);
  } finally {
    await kernel?.stop().catch(() => undefined);
    await cleanup(envDir);
    if (prev === undefined) delete process.env[DIAGNOSTICS_ENV_VAR];
    else process.env[DIAGNOSTICS_ENV_VAR] = prev;
  }

  // 6g. 非法环境变量值 → 启动明确拒绝
  const badDir = await makeDataDir('wisp-w1-envbad-');
  let badKernel = null;
  const prev2 = process.env[DIAGNOSTICS_ENV_VAR];
  try {
    process.env[DIAGNOSTICS_ENV_VAR] = 'maybe';
    badKernel = new Kernel({ dataDir: badDir, testMode: true, stubMode: 'respond' });
    let startErr = null;
    try {
      await badKernel.start();
    } catch (err) {
      startErr = err;
    }
    eq('6g 非法环境变量值导致启动失败', startErr?.code, 'INVALID_CONFIG');
    eq('6g 启动失败后 phase 回到 idle', badKernel.phase, 'idle');
  } finally {
    await badKernel?.stop().catch(() => undefined);
    await cleanup(badDir);
    if (prev2 === undefined) delete process.env[DIAGNOSTICS_ENV_VAR];
    else process.env[DIAGNOSTICS_ENV_VAR] = prev2;
  }

  // 6h. 配置文件损坏要明确失败（不静默回落默认值）
  const corruptDir = await makeDataDir('wisp-w1-corrupt-');
  try {
    await mkdir(join(corruptDir, 'kernel'), { recursive: true });
    await writeFile(
      join(corruptDir, 'kernel', 'diagnostics.json'),
      '{"schemaVersion":1,"captureReasoning":"yes","updatedAtMs":1}',
      'utf8',
    );
    let corruptErr = null;
    try {
      await KernelDiagnostics.load(corruptDir, undefined);
    } catch (err) {
      corruptErr = err;
    }
    eq('6h 损坏的 diagnostics.json 报 STATE_CORRUPT', corruptErr?.code, 'STATE_CORRUPT');
  } finally {
    await cleanup(corruptDir);
  }
}

// ===========================================================================
// 10 · P0 错误通道零泄漏 + P1 EntityLoop 失败 requestId / halted 不落盘回归
// ===========================================================================
console.log('\n--- 10. P0 错误通道零泄漏与 P1 失败转录回归 ---');

{
  const p0Dir = await makeDataDir('wisp-w1-p0-');
  let p0Kernel = null;
  try {
    p0Kernel = new Kernel({ dataDir: p0Dir, testMode: true, stubMode: 'respond' });
    await p0Kernel.start();
    const ent = await p0Kernel.createEntity({ displayName: 'P0Check', persona: PERSONA_OK });
    const entityId = ent.id;
    const bootId = p0Kernel.bootId;

    let scenario = 'p0-off';
    let stepIdx = 0;
    let recordedStep0ReqId = null;
    let recordedStep1ReqId = null;
    const { AbortError } = await import('../dist/provider/index.js');

    p0Kernel.registry().register({
      providerId: 'stub',
      async invoke(req) {
        if (scenario === 'p0-off') {
          throw new GatewayTemporaryError('GATEWAY_EMPTY_RESPONSE', `${SENTINEL}-p0-off`);
        }
        if (scenario === 'p0-multistep') {
          stepIdx += 1;
          if (stepIdx === 1) {
            recordedStep0ReqId = req.requestId;
            return {
              rawText: '准备调用工具',
              text: '准备调用工具',
              toolCalls: [{ callId: 'p0-c1', name: 'test_noop', arguments: { step: 1 } }],
              stopReason: 'tool_use',
              usage: { inputTokens: 10, outputTokens: 5, meter: 'test' },
              reasoning: `${SENTINEL}-p0-s0`,
            };
          }
          recordedStep1ReqId = req.requestId;
          throw new GatewayTemporaryError('GATEWAY_EMPTY_RESPONSE', `${SENTINEL}-p0-s1`);
        }
        if (scenario === 'halted-turn') {
          stepIdx += 1;
          if (stepIdx === 1) {
            return {
              rawText: '第一步',
              text: '第一步',
              toolCalls: [{ callId: 'halt-c1', name: 'test_noop', arguments: { step: 1 } }],
              stopReason: 'tool_use',
              usage: { inputTokens: 10, outputTokens: 5, meter: 'test' },
              reasoning: `${SENTINEL}-halt-s0`,
            };
          }
          await p0Kernel.halt('w1-halt-test');
          throw new AbortError();
        }
        throw new Error(`unexpected scenario: ${scenario}`);
      },
    });

    // 10a. captureReasoning=false 时，GatewayTemporaryError 走通 ControlApi.handle，RPC 响应绝不含 CoT，也不写含 reasoningSteps 的转录
    const rpcOff = await p0Kernel.control.handle({
      jsonrpc: '2.0',
      id: 'rpc-p0-off',
      method: 'user.send',
      params: { entityId, text: '触发空响应失败（关闭态）' },
    });
    eq('10a 关闭态 Control RPC 返回 FORMAT_FAILURE', rpcOff?.error?.data?.code, 'FORMAT_FAILURE');
    eq(
      '10a P0 关闭态 Control RPC 序列化零泄漏（不含 CoT 哨兵）',
      JSON.stringify(rpcOff).includes(SENTINEL),
      false,
    );
    eq(
      '10a P0 关闭态 error.data 不含 capturedReasoning 键',
      Object.hasOwn(rpcOff?.error?.data ?? {}, 'capturedReasoning'),
      false,
    );
    const offTranscripts = await readTranscripts(p0Dir, entityId, bootId).catch(() => []);
    eq(
      '10a 关闭态失败不写带 reasoningSteps 的转录',
      offTranscripts.some((r) => Object.hasOwn(r, 'reasoningSteps')),
      false,
    );

    // 10b. captureReasoning=true + 多步：Step 0 成功(step0ReqId)，Step 1 抛 GatewayTemporaryError(step1ReqId)
    //     → RPC 仍零泄漏，但实体本地转录保留两步思考且顶层 requestId === step1ReqId
    await p0Kernel.setDiagnostics({ captureReasoning: true });
    scenario = 'p0-multistep';
    stepIdx = 0;
    const beforeMulti = (await readTranscripts(p0Dir, entityId, bootId).catch(() => [])).length;
    const rpcOn = await p0Kernel.control.handle({
      jsonrpc: '2.0',
      id: 'rpc-p0-on',
      method: 'user.send',
      params: { entityId, text: '触发多步空响应失败（开启态）' },
    });
    eq('10b 开启态 Control RPC 返回 FORMAT_FAILURE', rpcOn?.error?.data?.code, 'FORMAT_FAILURE');
    eq(
      '10b P0 开启态 Control RPC 序列化同样零泄漏（不含 CoT 哨兵）',
      JSON.stringify(rpcOn).includes(SENTINEL),
      false,
    );
    eq(
      '10b P0 开启态 error.data 不含 capturedReasoning 键',
      Object.hasOwn(rpcOn?.error?.data ?? {}, 'capturedReasoning'),
      false,
    );

    const multiRecords = (await readTranscripts(p0Dir, entityId, bootId)).slice(beforeMulti);
    const multiFailRecord = multiRecords[multiRecords.length - 1];
    check(
      '10b 开启态失败写出了本地转录',
      multiFailRecord !== undefined,
      `records=${multiRecords.length}`,
    );
    if (multiFailRecord !== undefined) {
      check(
        '10b 失败时两步 requestId 真实产生且不相等',
        Boolean(recordedStep0ReqId && recordedStep1ReqId && recordedStep0ReqId !== recordedStep1ReqId),
        `s0=${recordedStep0ReqId} s1=${recordedStep1ReqId}`,
      );
      eq(
        '10b P1 回归：失败转录顶层 requestId 对齐失败那一步（step1）而非 step0',
        multiFailRecord.requestId,
        recordedStep1ReqId,
      );
      const rSteps = multiFailRecord.reasoningSteps ?? [];
      eq('10b 记录了 Step 0 与 Step 1 两步轨迹', rSteps.length, 2);
      eq('10b Step 0 保留哨兵', rSteps[0]?.reasoning, `${SENTINEL}-p0-s0`);
      eq('10b Step 1 失败步也通过内部 WeakMap 保留哨兵', rSteps[1]?.reasoning, `${SENTINEL}-p0-s1`);
    }

    // 10c. P1 回归：多步途中触发 KERNEL_HALTED 时，即使此前已采集 Step 0 也不写 KERNEL_HALTED 转录
    scenario = 'halted-turn';
    stepIdx = 0;
    const beforeHalt = (await readTranscripts(p0Dir, entityId, bootId)).length;
    const rpcHalt = await p0Kernel.control.handle({
      jsonrpc: '2.0',
      id: 'rpc-halt',
      method: 'user.send',
      params: { entityId, text: '触发急停取消' },
    });
    eq('10c 急停回合返回 KERNEL_HALTED', rpcHalt?.error?.data?.code, 'KERNEL_HALTED');
    const afterHaltRecords = (await readTranscripts(p0Dir, entityId, bootId)).slice(beforeHalt);
    eq(
      '10c P1 回归：halted 回合不写入 KERNEL_HALTED 转录',
      afterHaltRecords.length,
      0,
    );
  } finally {
    await p0Kernel?.stop().catch(() => undefined);
    await cleanup(p0Dir);
  }
}

console.log('');
summary('W1');
await cleanup(hotDir).catch(() => undefined);
process.exit(exitCodeForFailures());

async function pathExists(path) {
  try {
    await readFile(path);
    return true;
  } catch {
    return false;
  }
}

void rm;
