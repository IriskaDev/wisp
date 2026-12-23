/**
 * 实时思绪流与流式思考/工具调用回归测试：
 *   1. OpenAI / Anthropic 增量流式 SSE 解析器（reasoning / text / tool_calls）
 *   2. 流式 `ui_say` JSON 部分字段提取（转义/截断边界）
 *   3. LiveTraceHub 三轨分类（chat / world / subbrain）、并发隔离、脱敏与环形淘汰
 *   4. Desktop 白名单投影（projectLiveTraceEvent / projectChatTracesRecent）
 *   5. 渲染层主聊天内联默认折叠流式思考 + 右侧思绪分轨并发 + 独立小窗模式
 */

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

import { repoRoot } from './lib/harness.mjs';

const {
  createOpenAiStreamParser,
  parseSseChunks,
} = await import(new URL('../dist/provider/protocol-registry.js', import.meta.url));
const {
  createAnthropicStreamParser,
  parseAnthropicStream,
} = await import(new URL('../dist/provider/anthropic-protocol.js', import.meta.url));
const {
  LiveTraceHub,
  classifyTraceTrack,
  extractPartialJsonStringField,
  resolveLoopLabel,
} = await import(new URL('../dist/telemetry/live-trace.js', import.meta.url));
const {
  readTraceImage,
  saveTraceImage,
} = await import(new URL('../dist/telemetry/trace-image-store.js', import.meta.url));
const {
  projectChatTracesRecent,
  projectLiveTraceEvent,
} = await import(new URL('../dist/desktop/projection.js', import.meta.url));
const {
  expandModelParams,
  resolveSceneReasoningEffort,
  validateModelParams,
} = await import(new URL('../dist/entity/schema.js', import.meta.url));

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

console.log('=== 实时思绪流与流式思考/工具调用 ===');

await check('OpenAI 增量 SSE 解析实时吐出 reasoning / text / tool-call，且结果与一次性解析完全一致', async () => {
  const chunks = [
    'data: {"choices":[{"delta":{"reasoning_content":"先检查"}}]}\n',
    'data: {"choices":[{"delta":{"reasoning_content":"背包材料"}}]}\n',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"ui_say","arguments":"{\\"te"}}]}}]}\n',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"xt\\":\\"主人好~\\"}"}}]}}]}\n',
    'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":12,"completion_tokens":8}}\n',
    'data: [DONE]\n',
  ];

  const deltas = [];
  const parser = createOpenAiStreamParser((d) => deltas.push(d));
  // 故意按半行切块喂入，验证行缓冲拼接正确
  const full = chunks.join('');
  for (let i = 0; i < full.length; i += 19) {
    parser.push(full.slice(i, i + 19));
  }
  const incResult = parser.finish();
  const batchResult = parseSseChunks(full);

  assert.deepStrictEqual(incResult, batchResult);
  assert.strictEqual(incResult.reasoning, '先检查背包材料');
  assert.strictEqual(incResult.toolCalls.length, 1);
  assert.strictEqual(incResult.toolCalls[0].name, 'ui_say');
  assert.deepStrictEqual(incResult.toolCalls[0].arguments, { text: '主人好~' });

  const reasoningJoined = deltas.filter((d) => d.kind === 'reasoning').map((d) => d.text).join('');
  assert.strictEqual(reasoningJoined, '先检查背包材料');
  assert.ok(deltas.some((d) => d.kind === 'tool-call' && d.name === 'ui_say'));
});

await check('Anthropic 增量 SSE 解析实时吐出 thinking_delta / text_delta / input_json_delta', async () => {
  const full = [
    'data: {"type":"message_start","message":{"usage":{"input_tokens":20,"output_tokens":0}}}\n',
    'data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n',
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"分析地形"}}\n',
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"坡度"}}\n',
    'data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_1","name":"ui_say"}}\n',
    'data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"text\\":\\"收到！\\"}"}}\n',
    'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":15}}\n',
  ].join('');

  const deltas = [];
  const parser = createAnthropicStreamParser((d) => deltas.push(d));
  for (let i = 0; i < full.length; i += 23) {
    parser.push(full.slice(i, i + 23));
  }
  const incResult = parser.finish();
  const batchResult = parseAnthropicStream(full);

  assert.deepStrictEqual(incResult, batchResult);
  assert.strictEqual(incResult.reasoning, '分析地形坡度');
  assert.strictEqual(
    deltas.filter((d) => d.kind === 'reasoning').map((d) => d.text).join(''),
    '分析地形坡度',
  );
  assert.ok(deltas.some((d) => d.kind === 'tool-call' && d.name === 'ui_say'));
});

await check('extractPartialJsonStringField 正确处理分片转义与未闭合尾部', async () => {
  assert.strictEqual(extractPartialJsonStringField('{"text":"你', 'text'), '你');
  assert.strictEqual(extractPartialJsonStringField('{"text":"第一行\\', 'text'), '第一行');
  assert.strictEqual(extractPartialJsonStringField('{"text":"第一行\\n第二行', 'text'), '第一行\n第二行');
  assert.strictEqual(extractPartialJsonStringField('{"text":"\\u4e3b', 'text'), '主');
  assert.strictEqual(extractPartialJsonStringField('{"text":"\\u4e', 'text'), '');
  assert.strictEqual(
    extractPartialJsonStringField('{"text":"说\\"你好\\"","continueTurn":false}', 'text'),
    '说"你好"',
  );
});

await check('LiveTraceHub 正确分轨、合帧、脱敏、隔离实体且不淘汰活跃回合', async () => {
  assert.strictEqual(classifyTraceTrack('main', 'ui-user'), 'chat');
  assert.strictEqual(classifyTraceTrack('main', 'external'), 'world');
  assert.strictEqual(classifyTraceTrack('main', 'observation'), 'world');
  assert.strictEqual(classifyTraceTrack('reflection', 'external'), 'subbrain');
  assert.strictEqual(classifyTraceTrack('memory-distill', 'memory-distill'), 'subbrain');
  assert.strictEqual(classifyTraceTrack('mc-blueprint', 'external'), 'subbrain');
  assert.strictEqual(resolveLoopLabel({ loopKind: 'main', sourceKind: 'schedule' }), '自发念头');
  assert.strictEqual(resolveLoopLabel({ loopKind: 'reflection', sourceKind: 'external' }), '自我复盘');
  assert.strictEqual(resolveLoopLabel({ loopKind: 'memory-distill', sourceKind: 'memory-distill' }), '记忆提炼');
  assert.strictEqual(
    resolveLoopLabel({ loopKind: 'mc-blueprint', sourceKind: 'external', displayName: '蓝图设计' }),
    '蓝图设计',
  );

  const hub = new LiveTraceHub({ maxTurnsPerEntity: 2, flushIntervalMs: 0 });
  const events = [];
  hub.subscribe((ev) => events.push(ev));

  // 运行中的回合 1（世界轨道）
  hub.startTurn({
    turnId: 't-run',
    entityId: 'e1',
    loopId: 'main',
    loopKind: 'main',
    sourceKind: 'observation',
    triggerSummary: '携带 Bearer secret_token_1234567890 的观察',
    modelId: 'deepseek-flash',
    startedAtMs: 1000,
  });
  hub.startStep({
    entityId: 'e1',
    turnId: 't-run',
    stepIndex: 0,
    phase: 'step',
    modelId: 'deepseek-flash',
    reasoningEffort: 'high',
    startedAtMs: 1001,
  });
  hub.pushDelta('e1', 't-run', 0, 'reasoning', '检查 sk-1234567890abcdef123456 图像 data:image/png;base64,AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA');
  hub.startTool({ entityId: 'e1', turnId: 't-run', stepIndex: 0, callId: 'c1', name: 'probe_world', argsSummary: '{}', startedAtMs: 1010 });
  hub.endTool({ entityId: 'e1', turnId: 't-run', stepIndex: 0, callId: 'c1', ok: true, resultSummary: 'ok', finishedAtMs: 1030 });
  hub.recordSpeech('e1', 't-run', { channel: 'world-chat', text: '我看到村庄啦', recordedAtMs: 1035 });

  // 再插入两个已完成回合触发淘汰：活跃回合 t-run 绝不能被淘汰
  for (const id of ['t-done-1', 't-done-2']) {
    hub.startTurn({
      turnId: id,
      entityId: 'e1',
      loopId: 'reflection',
      loopKind: 'reflection',
      displayName: '自我复盘',
      sourceKind: 'external',
      triggerSummary: '复盘',
      modelId: 'deepseek-flash',
      startedAtMs: 2000,
    });
    hub.endTurn({ entityId: 'e1', turnId: id, status: 'completed', finishedAtMs: 2500, finalText: '总结' });
  }

  const turns = hub.recentTurns('e1', 10);
  assert.strictEqual(turns.length, 2);
  const running = turns.find((t) => t.turnId === 't-run');
  assert.ok(running, '活跃回合不应被环形缓冲淘汰');
  assert.ok(!running.triggerSummary.includes('secret_token_1234567890'), 'Bearer 令牌必须脱敏');
  assert.ok(!running.steps[0].reasoning.includes('sk-1234567890abcdef123456'), 'sk- 密钥必须脱敏');
  assert.ok(!running.steps[0].reasoning.includes('AAAAAAAAAAAA'), 'base64 图像必须剥离');
  assert.strictEqual(running.speeches[0].text, '我看到村庄啦');

  // 白名单投影全部通过
  const projected = projectChatTracesRecent({ entityId: 'e1', turns });
  assert.strictEqual(projected.turns.length, 2);
  const projectedRunning = projected.turns.find((t) => t.turnId === 't-run');
  assert.strictEqual(projectedRunning.steps[0].reasoningEffort, 'high', '步骤思考强度应通过投影透传');
  for (const ev of events) {
    const pEv = projectLiveTraceEvent(ev);
    assert.strictEqual(pEv.type, ev.type);
  }

  hub.clearEntity('e1');
  assert.strictEqual(hub.recentTurns('e1').length, 0);
  hub.dispose();
});

await check('投影层拒绝非法 track / 未知事件类型', async () => {
  assert.throws(() => projectLiveTraceEvent({ type: 'unknown-ev' }));
  assert.throws(() =>
    projectChatTracesRecent({
      entityId: 'e1',
      turns: [{ turnId: 't1', entityId: 'e1', loopId: 'main', loopKind: 'main', loopLabel: 'x', track: 'evil', sourceKind: 'ui-user', triggerSummary: '', modelId: 'm', status: 'running', startedAtMs: 1, steps: [], replyText: '', speeches: [] }],
    }),
  );
});

await check('渲染层 ui-core mindTrace：主聊天折叠块默认折叠、手动展开保活、并发多轨互不穿插', async () => {
  const uiCoreSrc = await readFile(join(repoRoot, 'dist/desktop/renderer/ui-core.js'), 'utf8');

  class FakeEl {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this.className = '';
      this.children = [];
      this.attrs = Object.create(null);
      this.listeners = Object.create(null);
      this.open = false;
      this._text = '';
    }
    get firstChild() { return this.children[0] || null; }
    set textContent(v) { this._text = String(v ?? ''); this.children = []; }
    get textContent() {
      if (this.children.length === 0) return this._text;
      return this.children.map((c) => c.textContent).join('');
    }
    appendChild(child) { this.children.push(child); return child; }
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) this.children.splice(idx, 1);
      return child;
    }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    getAttribute(k) { return this.attrs[k] ?? null; }
    addEventListener(type, fn) {
      if (!this.listeners[type]) this.listeners[type] = [];
      this.listeners[type].push(fn);
    }
    dispatch(type) {
      for (const fn of this.listeners[type] || []) fn({ type });
    }
  }

  const sandbox = {
    document: {
      createElement: (tag) => new FakeEl(tag),
      createElementNS: (_ns, tag) => new FakeEl(tag),
      createTextNode: (text) => { const n = new FakeEl('#text'); n._text = String(text); return n; },
      getElementById: () => null,
      addEventListener: () => {},
    },
    console,
    setTimeout,
    clearTimeout,
    localStorage: { getItem: () => null, setItem: () => {} },
    matchMedia: () => ({ matches: false, addEventListener: () => {} }),
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(uiCoreSrc, sandbox);

  const mt = sandbox.__wisp.mindTrace;
  assert.ok(mt, 'ui-core 应导出 wisp.mindTrace');

  // 1. 推送主聊天流式事件
  mt.applyEvent({
    type: 'turn-start',
    turn: {
      turnId: 'chat-1',
      entityId: 'e1',
      loopId: 'main',
      loopKind: 'main',
      loopLabel: '桌面对话',
      track: 'chat',
      sourceKind: 'ui-user',
      triggerSummary: '你好呀',
      modelId: 'deepseek-flash',
      status: 'running',
      startedAtMs: 1000,
      steps: [],
      replyText: '',
      speeches: [],
    },
  });
  mt.applyEvent({
    type: 'step-start',
    entityId: 'e1',
    turnId: 'chat-1',
    step: { stepIndex: 0, phase: 'step', modelId: 'deepseek-flash', reasoningEffort: 'high', status: 'running', reasoning: '', text: '', replyText: '', toolCalls: [], startedAtMs: 1005 },
  });
  mt.applyEvent({ type: 'delta', entityId: 'e1', turnId: 'chat-1', stepIndex: 0, kind: 'reasoning', text: '想一下怎么回答主人' });
  mt.applyEvent({ type: 'delta', entityId: 'e1', turnId: 'chat-1', stepIndex: 0, kind: 'reply', text: '主人好呀~' });

  const turn = mt.getTurns('e1')[0];
  assert.strictEqual(turn.replyText, '主人好呀~');
  const fold1 = mt.buildInlineChatFold(turn);
  assert.ok(fold1, '有思考过程时应生成内联折叠块');
  assert.strictEqual(fold1.open, false, '思考块默认必须折叠');

  // 模拟用户手动展开后继续流式增量，再重建时必须保持展开
  fold1.open = true;
  fold1.dispatch('toggle');
  mt.applyEvent({ type: 'delta', entityId: 'e1', turnId: 'chat-1', stepIndex: 0, kind: 'reasoning', text: '，用软糯口吻' });
  const fold2 = mt.buildInlineChatFold(mt.getTurns('e1')[0]);
  assert.strictEqual(fold2.open, true, '用户手动展开后流式刷新应保持展开态');
  assert.ok(fold2.textContent.includes('想一下怎么回答主人，用软糯口吻'));
  assert.ok(fold2.textContent.includes('思考:高'), '步骤头应实时回显该步思考强度');

  // 2. 并发加入世界轨道 + 蓝图副脑 + 记忆提炼副脑
  mt.applyEvent({
    type: 'turn-start',
    turn: {
      turnId: 'world-1',
      entityId: 'e1',
      loopId: 'main',
      loopKind: 'main',
      loopLabel: '世界对话',
      track: 'world',
      sourceKind: 'external',
      triggerSummary: '玩家: 把床放墙边',
      modelId: 'deepseek-flash',
      status: 'running',
      startedAtMs: 2000,
      steps: [],
      replyText: '',
      speeches: [],
    },
  });
  mt.applyEvent({
    type: 'speech',
    entityId: 'e1',
    turnId: 'world-1',
    speech: { channel: 'world-chat', text: '好嘞主人，这就摆好~', recordedAtMs: 2050 },
  });
  mt.applyEvent({
    type: 'turn-start',
    turn: {
      turnId: 'bp-1',
      entityId: 'e1',
      loopId: 'mc-blueprint:house:1',
      loopKind: 'mc-blueprint',
      loopLabel: '蓝图设计',
      track: 'subbrain',
      sourceKind: 'external',
      triggerSummary: '生成二层木屋蓝图',
      modelId: 'deepseek-flash',
      status: 'running',
      startedAtMs: 2100,
      steps: [],
      replyText: '',
      speeches: [],
    },
  });

  const hostAll = new FakeEl('div');
  const summaryAll = mt.renderMindFeed(hostAll, 'e1', 'all');
  assert.strictEqual(summaryAll.runningTotal, 3);
  assert.strictEqual(summaryAll.runningByTrack.chat, 1);
  assert.strictEqual(summaryAll.runningByTrack.world, 1);
  assert.strictEqual(summaryAll.runningByTrack.subbrain, 1);
  assert.ok(hostAll.textContent.includes('蓝图设计'));
  assert.ok(hostAll.textContent.includes('好嘞主人，这就摆好~'));

  const hostSub = new FakeEl('div');
  mt.renderMindFeed(hostSub, 'e1', 'subbrain');
  assert.ok(hostSub.textContent.includes('蓝图设计'));
  assert.ok(hostSub.textContent.includes('后台'), '后台轨道徽章应使用自然文案「后台」');
  assert.ok(!hostSub.textContent.includes('副脑'), 'GUI 不应向用户暴露「副脑」工程词');
  assert.ok(!hostSub.textContent.includes('把床放墙边'), '后台轨道筛选不应混入世界轨道');
  assert.ok(!hostSub.textContent.includes('你好呀'), '后台轨道筛选不应混入桌面聊天');
});

await check('模型思考强度主配置 + 四档显式场景覆写：默认严格跟随主设置，显式覆写按档生效', async () => {
  const base = expandModelParams({ reasoningEffort: 'medium' });
  assert.strictEqual(resolveSceneReasoningEffort(base, 'world'), 'medium');
  assert.strictEqual(resolveSceneReasoningEffort(base, 'quick'), 'medium');
  assert.strictEqual(resolveSceneReasoningEffort(base, 'reflection'), 'medium');
  assert.strictEqual(resolveSceneReasoningEffort(base, 'distill'), 'medium');

  const tiered = validateModelParams({
    ...base,
    reasoningEffortWorld: 'high',
    reasoningEffortQuick: 'low',
    reasoningEffortReflection: 'max',
    reasoningEffortDistill: 'none',
  });
  assert.strictEqual(resolveSceneReasoningEffort(tiered, 'world'), 'high');
  assert.strictEqual(resolveSceneReasoningEffort(tiered, 'quick'), 'low');
  assert.strictEqual(resolveSceneReasoningEffort(tiered, 'reflection'), 'max');
  assert.strictEqual(resolveSceneReasoningEffort(tiered, 'distill'), 'none');

  assert.throws(() => validateModelParams({ ...base, reasoningEffortWorld: 'turbo' }), /reasoningEffortWorld/);
});

await check('LiveTraceHub 落盘持久化、重启恢复、主聊天轨道保护与 purge 防僵尸目录守卫', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wisp-live-trace-persist-'));
  try {
    const alive = new Set(['e1']);
    const hub1 = new LiveTraceHub({
      dataDir: dir,
      maxTurnsPerEntity: 6,
      flushIntervalMs: 0,
      canPersistEntity: (id) => alive.has(id),
    });

    // 1. 写入 2 轮主聊天 + 1 轮世界活动 + 1 轮未结束的活跃回合
    for (const [idx, text] of [[1, '主人晚上好呀~'], [2, '我陪主人一起收拾小屋~']]) {
      const turnId = `chat-${idx}`;
      hub1.startTurn({
        turnId,
        entityId: 'e1',
        loopId: 'main',
        loopKind: 'main',
        sourceKind: 'ui-user',
        triggerSummary: `用户消息 ${idx}`,
        modelId: 'deepseek-flash',
        startedAtMs: 1000 * idx,
      });
      hub1.startStep({
        entityId: 'e1',
        turnId,
        stepIndex: 0,
        phase: 'step',
        modelId: 'deepseek-flash',
        reasoningEffort: 'max',
        startedAtMs: 1000 * idx + 10,
      });
      hub1.pushDelta('e1', turnId, 0, 'reasoning', `第${idx}轮思考 sk-secret1234567890abcdef`);
      hub1.startTool({
        entityId: 'e1',
        turnId,
        stepIndex: 0,
        callId: `c-${idx}`,
        name: 'recall_memory',
        argsSummary: '{"query":"小屋"}',
        startedAtMs: 1000 * idx + 20,
      });
      hub1.endTool({
        entityId: 'e1',
        turnId,
        stepIndex: 0,
        callId: `c-${idx}`,
        ok: true,
        resultSummary: '命中 2 条记忆',
        finishedAtMs: 1000 * idx + 50,
      });
      hub1.endStep({ entityId: 'e1', turnId, stepIndex: 0, status: 'completed', finishedAtMs: 1000 * idx + 60 });
      hub1.endTurn({
        entityId: 'e1',
        turnId,
        status: 'completed',
        finishedAtMs: 1000 * idx + 80,
        finalText: text,
      });
    }

    hub1.startTurn({
      turnId: 'world-1',
      entityId: 'e1',
      loopId: 'main',
      loopKind: 'main',
      sourceKind: 'observation',
      triggerSummary: '世界巡检',
      modelId: 'deepseek-flash',
      startedAtMs: 3000,
    });
    hub1.recordSpeech('e1', 'world-1', { channel: 'world-chat', text: '把门关好啦', recordedAtMs: 3050 });
    hub1.endTurn({ entityId: 'e1', turnId: 'world-1', status: 'completed', finishedAtMs: 3100 });

    // 活跃未完结回合不得写入磁盘
    hub1.startTurn({
      turnId: 'chat-inflight',
      entityId: 'e1',
      loopId: 'main',
      loopKind: 'main',
      sourceKind: 'ui-user',
      triggerSummary: '正在思考的问题',
      modelId: 'deepseek-flash',
      startedAtMs: 4000,
    });

    // 已 purge 的实体即使 endTurn 也绝不能建出僵尸目录
    hub1.startTurn({
      turnId: 'purged-1',
      entityId: 'e-purged',
      loopId: 'main',
      loopKind: 'main',
      sourceKind: 'ui-user',
      triggerSummary: '已删除实体',
      modelId: 'deepseek-flash',
      startedAtMs: 4100,
    });
    hub1.endTurn({ entityId: 'e-purged', turnId: 'purged-1', status: 'completed', finishedAtMs: 4200 });

    await hub1.flushPersistence();
    hub1.dispose();

    const persistedPath = LiveTraceHub.traceFilePath(dir, 'e1');
    const rawDisk = await readFile(persistedPath, 'utf8');
    assert.ok(!rawDisk.includes('sk-secret1234567890abcdef'), '落盘文件不得含明文密钥');
    assert.ok(!rawDisk.includes('chat-inflight'), '未完结活跃回合不得落盘');
    await assert.rejects(() => stat(join(dir, 'entities', 'e-purged')), '已 purge 实体不得创建目录');

    // 2. 模拟内核重启，构造新 LiveTraceHub 并恢复
    const hub2 = new LiveTraceHub({
      dataDir: dir,
      maxTurnsPerEntity: 6,
      flushIntervalMs: 0,
      canPersistEntity: (id) => alive.has(id),
    });
    const loadedCount = await hub2.hydrateEntity('e1');
    assert.strictEqual(loadedCount, 3, '重启后应恢复全部 3 轮已完结思考记录');
    const restored = hub2.recentTurns('e1', 80);
    assert.strictEqual(restored.length, 3);
    assert.strictEqual(restored[0].turnId, 'chat-1');
    assert.strictEqual(restored[0].finalText, '主人晚上好呀~');
    assert.strictEqual(restored[0].steps[0].reasoningEffort, 'max');
    assert.ok(restored[0].steps[0].reasoning.includes('第1轮思考'));
    assert.strictEqual(restored[0].steps[0].toolCalls[0].name, 'recall_memory');
    assert.strictEqual(restored[2].speeches[0].text, '把门关好啦');
    assert.strictEqual(projectChatTracesRecent({ entityId: 'e1', turns: restored }).turns.length, 3);

    // 3. 高频世界活动冲刷时，主聊天轨道（chat-1 / chat-2）受配额保护不被挤出
    for (let i = 2; i <= 10; i += 1) {
      const tid = `world-${i}`;
      hub2.startTurn({
        turnId: tid,
        entityId: 'e1',
        loopId: 'main',
        loopKind: 'main',
        sourceKind: 'observation',
        triggerSummary: `巡检 ${i}`,
        modelId: 'deepseek-flash',
        startedAtMs: 5000 + i * 100,
      });
      hub2.endTurn({ entityId: 'e1', turnId: tid, status: 'completed', finishedAtMs: 5050 + i * 100 });
    }
    const afterFlood = hub2.recentTurns('e1', 80);
    assert.strictEqual(afterFlood.length, 6);
    assert.ok(afterFlood.some((t) => t.turnId === 'chat-1'), 'chat-1 应受轨道配额保护');
    assert.ok(afterFlood.some((t) => t.turnId === 'chat-2'), 'chat-2 应受轨道配额保护');

    // 4. 损坏 JSON 与遗留 running 态均 fail-open 安全处理
    const corruptPath = LiveTraceHub.traceFilePath(dir, 'e-corrupt');
    await mkdir(dirname(corruptPath), { recursive: true });
    await writeFile(corruptPath, '{not valid json', 'utf8');
    assert.strictEqual(await hub2.hydrateEntity('e-corrupt'), 0);

    const stalePath = LiveTraceHub.traceFilePath(dir, 'e-stale');
    await mkdir(dirname(stalePath), { recursive: true });
    await writeFile(
      stalePath,
      JSON.stringify({
        schemaVersion: 1,
        entityId: 'e-stale',
        updatedAtMs: 9000,
        turns: [
          {
            turnId: 'stale-run',
            entityId: 'e-stale',
            loopId: 'main',
            loopKind: 'main',
            loopLabel: '桌面对话',
            track: 'chat',
            sourceKind: 'ui-user',
            triggerSummary: '卡住的回合',
            modelId: 'm',
            status: 'running',
            startedAtMs: 8000,
            steps: [
              {
                stepIndex: 0,
                phase: 'step',
                modelId: 'm',
                status: 'running',
                reasoning: '半截思考',
                text: '',
                replyText: '',
                toolCalls: [{ callId: 'c-s', name: 'probe', status: 'running', argsSummary: '{}', startedAtMs: 8010 }],
                startedAtMs: 8005,
              },
            ],
            replyText: '',
            speeches: [],
          },
        ],
      }),
      'utf8',
    );
    assert.strictEqual(await hub2.hydrateEntity('e-stale'), 1);
    const staleRestored = hub2.recentTurns('e-stale', 10)[0];
    assert.strictEqual(staleRestored.status, 'aborted', '遗留 running 回合恢复后应归一化为 aborted');
    assert.strictEqual(staleRestored.steps[0].status, 'failed');
    assert.strictEqual(staleRestored.steps[0].toolCalls[0].status, 'error');

    // 5. clearEntity 同步清理持久化文件
    hub2.clearEntity('e1');
    await hub2.flushEntityPersistence('e1');
    await assert.rejects(() => stat(persistedPath), 'clearEntity 应同步清理持久化文件');
    hub2.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await check('LiveTraceHub 思绪附图落盘、白名单投影、防路径穿越与 clearEntity 同步清理', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wisp-trace-img-'));
  // Minimal valid 1x1 PNG bytes
  const pngBytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
  try {
    // 1. Store rejects traversal & non-image payloads
    assert.strictEqual(await saveTraceImage(dir, '../evil', '0123456789abcdef', pngBytes), null);
    assert.strictEqual(await saveTraceImage(dir, 'ent_img', '../bad', pngBytes), null);
    assert.strictEqual(await saveTraceImage(dir, 'ent_img', '0123456789abcdef', Buffer.from('not-png')), null);

    const events = [];
    const hub = new LiveTraceHub({ dataDir: dir, flushIntervalMs: 10 });
    hub.subscribe((ev) => events.push(ev));

    hub.startTurn({
      turnId: 'bp-turn-1',
      entityId: 'ent_img',
      loopId: 'mc-blueprint:bridge:1',
      loopKind: 'mc-blueprint',
      sourceKind: 'schedule',
      triggerSummary: '设计石拱桥',
      modelId: 'gemini-3-pro',
      startedAtMs: 1000,
    });
    hub.startStep({
      entityId: 'ent_img',
      turnId: 'bp-turn-1',
      stepIndex: 0,
      phase: 'step',
      modelId: 'gemini-3-pro',
      startedAtMs: 1010,
    });
    hub.startTool({
      entityId: 'ent_img',
      turnId: 'bp-turn-1',
      stepIndex: 0,
      callId: 'cam-1',
      name: 'mc_blueprint_camera',
      argsSummary: '{"view":"six_views"}',
      startedAtMs: 1020,
    });
    hub.endTool({
      entityId: 'ent_img',
      turnId: 'bp-turn-1',
      stepIndex: 0,
      callId: 'cam-1',
      ok: true,
      resultSummary: '{"ok":true,"view":"six_views"}',
      attachedImages: [
        { mimeType: 'image/png', base64: pngBytes.toString('base64'), altText: '六向正交视图 [剖切: y>72]' },
      ],
      finishedAtMs: 1200,
    });
    hub.endStep({ entityId: 'ent_img', turnId: 'bp-turn-1', stepIndex: 0, status: 'completed', finishedAtMs: 1250 });
    hub.endTurn({ entityId: 'ent_img', turnId: 'bp-turn-1', status: 'completed', finishedAtMs: 1300 });
    await hub.flushEntityPersistence('ent_img');
    await new Promise((r) => setTimeout(r, 80));

    const toolEndEv = events.find((e) => e.type === 'tool-end');
    assert.ok(toolEndEv, '应收到 tool-end 事件');
    assert.strictEqual(toolEndEv.toolCall.images.length, 1);
    const imgRef = toolEndEv.toolCall.images[0];
    assert.strictEqual(imgRef.mimeType, 'image/png');
    assert.ok(imgRef.altText.includes('六向正交视图'));

    // 2. Projection preserves image refs cleanly
    const projectedEv = projectLiveTraceEvent(toolEndEv);
    assert.strictEqual(projectedEv.toolCall.images.length, 1);
    assert.strictEqual(projectedEv.toolCall.images[0].imageId, imgRef.imageId);

    // 3. Disk file readable & live-traces.json contains no base64
    const loaded = await readTraceImage(dir, 'ent_img', imgRef.imageId);
    assert.ok(loaded !== null, '附图应已落盘可读');
    assert.strictEqual(loaded.mimeType, 'image/png');
    assert.deepStrictEqual(Buffer.from(loaded.bytes), pngBytes);
    const persistedJson = await readFile(LiveTraceHub.traceFilePath(dir, 'ent_img'), 'utf8');
    assert.ok(!persistedJson.includes('iVBORw0KGgo'), 'live-traces.json 不得内联 base64');

    // 4. Hydrate preserves image ref, clearEntity deletes both json and image dir
    const hub2 = new LiveTraceHub({ dataDir: dir });
    await hub2.hydrateEntity('ent_img');
    const restored = hub2.recentTurns('ent_img', 10);
    assert.strictEqual(restored[0].steps[0].toolCalls[0].images[0].imageId, imgRef.imageId);
    hub2.clearEntity('ent_img');
    await hub2.flushEntityPersistence('ent_img');
    assert.strictEqual(await readTraceImage(dir, 'ent_img', imgRef.imageId), null, 'clearEntity 应同步清理附图');
    hub.dispose();
    hub2.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

console.log(`\n共 ${checks} 项，失败 ${failures} 项`);
if (failures > 0) process.exit(1);
