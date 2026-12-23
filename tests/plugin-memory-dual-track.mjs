/**
 * Dual-track tests for built-in Cordis plugin `@wisp/plugin-memory` (T1.4a / D8).
 *
 * Verifies:
 *   1. Standard Cordis exports (`name`, `inject`, `apply`, default export) & schema validity.
 *   2. Track 1 (`flags.memory === 'full'`): injects recent chat turns AND recalled
 *      profile / episode / fact snippets on `prompt/assemble`, plus fallback to `search`,
 *      pre-populated recentTurns preservation, background loop opt-out, and query clipping.
 *   3. Track 1 (`flags.memory === 'window-only'` — S5 / V4 invariant): injects ONLY recent
 *      chat turns and NEVER invokes `recall` or `search` or injects long-term snippets.
 *   4. Track 2 (`remember_fact`): authoritative provenance (`sourceEventId`, `sourceActorId`,
 *      `trustKind`) across all 5 `TriggerSourceKind` values, spoofing resistance, and
 *      whitespace-only content rejection.
 *   5. Track 2 (`recall_memory`): calls `exec.memory.recall`, caps `maxEpisodes`, returns
 *      structured `{ profile, recentEpisodes, matchedMemories }`, and falls back to `search`.
 *   6. Real SQLite `MemoryStore` end-to-end round-trip (`remember_fact` -> `prompt/assemble`
 *      in full vs window-only -> `recall_memory`).
 *   7. Disposing the Cordis plugin fiber cleanly removes hooks, prompt section, and tools.
 */

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { Context } from '@deepseek-ai/cordis';
import { compileSchema, validateValue } from '@wisp/plugin-api';

import { check, exitCodeForFailures, summary } from './lib/harness.mjs';

function resolveDistModuleUrl(relPath) {
  const raw = process.env.WISP_DIST;
  if (!raw) {
    return new URL(`../dist/${relPath}`, import.meta.url).href;
  }
  if (raw.startsWith('file://')) {
    const base = raw.endsWith('/') ? raw : `${raw}/`;
    return new URL(relPath, base).href;
  }
  const absDir = resolve(raw);
  const withSlash = absDir.endsWith('/') || absDir.endsWith('\\') ? absDir : `${absDir}/`;
  return new URL(relPath, pathToFileURL(withSlash)).href;
}

const memoryPluginModule = await import(resolveDistModuleUrl('builtin-plugins/memory/index.js'));
const memoryPlugin = memoryPluginModule.default;
const { deriveTrustKind } = memoryPluginModule;

async function test(label, fn) {
  try {
    await fn();
    check(label, true, 'ok');
  } catch (err) {
    check(label, false, err instanceof Error ? err.stack ?? err.message : String(err));
  }
}

function createFakePromptsService() {
  const sections = [];
  const contexts = [];
  return {
    sections,
    contexts,
    section(spec) {
      sections.push(spec);
      return () => {
        const idx = sections.indexOf(spec);
        if (idx !== -1) sections.splice(idx, 1);
      };
    },
    context(provider) {
      contexts.push(provider);
      return () => {
        const idx = contexts.indexOf(provider);
        if (idx !== -1) contexts.splice(idx, 1);
      };
    },
    listSections(loopKind = 'main') {
      return sections.filter((s) => {
        const loops = s.loops ?? ['main'];
        return loops === 'all' || loops.includes(loopKind);
      });
    },
    listContextProviders(loopKind = 'main') {
      return contexts.filter((c) => {
        const loops = c.loops ?? ['main'];
        return loops === 'all' || loops.includes(loopKind);
      });
    },
  };
}

function createFakeToolsService() {
  const registry = new Map();
  const predicates = [];
  const guards = [];
  return {
    registry,
    register(tool) {
      registry.set(tool.name, tool);
      return () => {
        if (registry.get(tool.name) === tool) {
          registry.delete(tool.name);
        }
      };
    },
    restrict(predicate) {
      predicates.push(predicate);
      return () => {
        const idx = predicates.indexOf(predicate);
        if (idx !== -1) predicates.splice(idx, 1);
      };
    },
    guard(fn) {
      guards.push(fn);
      return () => {
        const idx = guards.indexOf(fn);
        if (idx !== -1) guards.splice(idx, 1);
      };
    },
    async listVisible(ctx) {
      const out = [];
      for (const tool of registry.values()) {
        const loops = tool.loops ?? ['main'];
        if (loops !== 'all' && !loops.includes(ctx.loopKind)) continue;
        let visible = true;
        for (const p of predicates) {
          if (!(await p(tool, ctx))) {
            visible = false;
            break;
          }
        }
        if (visible) out.push(tool);
      }
      return out;
    },
    get(toolName) {
      return registry.get(toolName);
    },
    async executeBatch() {
      return [];
    },
  };
}

function createFakeMemoryHandle(options = {}) {
  const calls = {
    readRecent: [],
    recall: [],
    search: [],
    append: [],
  };
  const recentTurns = options.recentTurns ?? [];
  const recallResult = options.recallResult ?? {
    profile: [],
    recentEpisodes: [],
    matchedMemories: [],
  };
  const searchResults = options.searchResults ?? [];

  const handle = {
    ownerBadge: options.ownerBadge ?? 'entity-test-1',
    async readRecent(limit, opts) {
      calls.readRecent.push({ limit, opts });
      if (options.readRecentError) throw options.readRecentError;
      return recentTurns;
    },
    async recall(input) {
      calls.recall.push(input);
      if (options.recallError) throw options.recallError;
      return recallResult;
    },
    async search(input) {
      calls.search.push(input);
      if (options.searchError) throw options.searchError;
      return searchResults;
    },
    async append(entry) {
      calls.append.push(entry);
    },
    async retract() {},
    async inspect() {
      return {
        ownerId: options.ownerBadge ?? 'entity-test-1',
        threadId: 1,
        dbPath: ':memory:',
        userVersion: 2,
        ownerInDb: options.ownerBadge ?? 'entity-test-1',
        counts: {},
      };
    },
  };

  return { handle, calls };
}

function makeTrigger(overrides = {}) {
  return {
    eventId: overrides.eventId ?? `ev-${randomUUID()}`,
    sourceKind: overrides.sourceKind ?? 'ui-user',
    taskType: overrides.taskType ?? 'user',
    sourceActorId: overrides.sourceActorId === undefined ? null : overrides.sourceActorId,
    content: overrides.content ?? '还记得我喜欢喝什么茶吗？',
    allowSilence: overrides.allowSilence ?? false,
    maxStepsPerTurn: overrides.maxStepsPerTurn ?? 6,
    rootId: null,
    createdAtMs: overrides.createdAtMs ?? Date.now(),
    meta: overrides.meta ?? {},
  };
}

function makeEntityScope(ctx, memory, memoryFlag = 'full', entityId = 'entity-test-1') {
  return {
    entityId,
    ctx,
    memory,
    persona: {
      files: {
        'IDENTITY.md': 'test',
        'SAFETY.md': 'test',
        'SPEECH_STYLE.md': 'test',
        'RELATIONSHIPS.md': 'test',
      },
      fingerprint: 'fp-test',
      bytes: {
        'IDENTITY.md': 4,
        'SAFETY.md': 4,
        'SPEECH_STYLE.md': 4,
        'RELATIONSHIPS.md': 4,
      },
    },
    config: {
      schemaVersion: 1,
      id: entityId,
      displayName: 'TestBuddy',
      createdAt: '2026-11-27T00:00:00.000Z',
      updatedAt: '2026-11-27T00:00:00.000Z',
      configVersion: 1,
      persona: { dir: 'persona', fingerprint: 'fp-test' },
      model: {
        providerId: 'p1',
        modelId: 'm1',
        params: {
          temperature: 0.7,
          topP: 1,
          maxOutputTokens: null,
          contextWindowTokens: 8192,
          timeoutMs: 30_000,
        },
      },
      flags: {
        memory: memoryFlag,
        idle: false,
      },
    },
    loops: {
      main: {
        loopId: 'main',
        loopKind: 'main',
        ctx,
        async enqueueTrigger() {
          throw new Error('not used');
        },
        async dispose() {},
      },
      register() {
        throw new Error('not used');
      },
      async runOnce() {
        throw new Error('not used');
      },
      list() {
        return [];
      },
      get() {
        return undefined;
      },
    },
    async enqueueTrigger() {
      throw new Error('not used');
    },
    async dispose() {},
  };
}

function makeAssemblyState(scope, trigger, overrides = {}) {
  return {
    scope,
    loopId: overrides.loopId ?? 'main',
    loopKind: overrides.loopKind ?? 'main',
    trigger,
    step: overrides.step ?? 0,
    sections: [],
    memorySnippets: [],
    recentTurns: overrides.recentTurns ?? [],
    dynamicContexts: [],
    deferredNotes: [],
    visibleTools: [],
    messages: [],
    budgetTokens: 8192,
  };
}

function makeToolExec(memory, trigger, entityId = 'entity-test-1') {
  const controller = new AbortController();
  return {
    entityId,
    loopId: 'main',
    loopKind: 'main',
    turnId: 'turn-1',
    callId: 'call-1',
    trigger,
    stamp: {
      bootId: 'boot-1',
      entityId,
      runEpoch: 1,
      controlEpoch: 1,
      configVersion: 1,
      personaFingerprint: 'fp-test',
      session: null,
    },
    signal: controller.signal,
    memory,
    concludeTurn() {},
    deferContext() {},
    recordExternalSpeech() {},
  };
}

async function setupPluginContext(config = undefined) {
  const ctx = new Context();
  const prompts = createFakePromptsService();
  const tools = createFakeToolsService();
  ctx.provide('prompts', prompts);
  ctx.provide('tools', tools);
  const fiber = config === undefined ? ctx.plugin(memoryPlugin) : ctx.plugin(memoryPlugin, config);
  await fiber;
  return { ctx, prompts, tools, fiber };
}

console.log('\n=== T1.4a plugin-memory-dual-track ===\n');

// ---------------------------------------------------------------------------
// 1. Plugin metadata, Cordis inject gating, prompt section & tool schemas
// ---------------------------------------------------------------------------

await test('1. 标准 Cordis 导出形态、inject 依赖门控、静态提示段与受限 JSON Schema 校验', async () => {
  assert.equal(memoryPluginModule.name, 'wisp-plugin-memory');
  assert.deepEqual([...memoryPluginModule.inject], ['prompts', 'tools']);
  assert.equal(typeof memoryPluginModule.apply, 'function');
  assert.equal(typeof deriveTrustKind, 'function');
  assert.equal(memoryPlugin.name, 'wisp-plugin-memory');
  assert.deepEqual([...memoryPlugin.inject], ['prompts', 'tools']);
  assert.equal(memoryPlugin.apply, memoryPluginModule.apply);

  // Verify Cordis inject gating: plugin waits until both prompts & tools are provided
  const ctx = new Context();
  const prompts = createFakePromptsService();
  const tools = createFakeToolsService();
  const fiber = ctx.plugin(memoryPlugin);
  assert.equal(prompts.sections.length, 0);
  assert.equal(tools.registry.size, 0);

  ctx.provide('prompts', prompts);
  assert.equal(prompts.sections.length, 0, '缺少 tools 服务前插件不应激活');
  ctx.provide('tools', tools);
  await fiber;

  assert.equal(prompts.sections.length, 1);
  assert.equal(prompts.sections[0].name, 'memory-tools');
  assert.equal(prompts.sections[0].order, 20);
  assert.equal(prompts.sections[0].loops, 'all');
  assert.ok(prompts.sections[0].text.includes('remember_fact'));
  assert.ok(prompts.sections[0].text.includes('recall_memory'));

  const rememberTool = tools.get('remember_fact');
  const recallTool = tools.get('recall_memory');
  assert.ok(rememberTool !== undefined, '应注册 remember_fact');
  assert.ok(recallTool !== undefined, '应注册 recall_memory');
  assert.equal(rememberTool.mode, 'write');
  assert.equal(rememberTool.loops, 'all');
  assert.equal(recallTool.mode, 'read');
  assert.equal(recallTool.loops, 'all');

  // Compile both parameter schemas with @wisp/plugin-api restricted compiler
  const cRemember = compileSchema(rememberTool.parameters);
  assert.equal(cRemember.ok, true, cRemember.ok ? '' : cRemember.message);
  assert.deepEqual(validateValue(cRemember.compiled, { content: '用户喜欢乌龙茶' }), []);
  assert.ok(
    validateValue(cRemember.compiled, {
      content: '用户喜欢乌龙茶',
      sourceEventId: 'spoof',
      trustKind: 'user_statement',
    }).length > 0,
    'remember_fact Schema 必须拒绝额外溯源字段（additionalProperties: false）',
  );

  const cRecall = compileSchema(recallTool.parameters);
  assert.equal(cRecall.ok, true, cRecall.ok ? '' : cRecall.message);
  assert.deepEqual(validateValue(cRecall.compiled, { query: '乌龙茶', limit: 5 }), []);
  assert.ok(validateValue(cRecall.compiled, { query: '乌龙茶', limit: 0 }).length > 0);
  assert.ok(validateValue(cRecall.compiled, { query: '乌龙茶', limit: 21 }).length > 0);
  assert.ok(validateValue(cRecall.compiled, { query: '乌龙茶', extra: true }).length > 0);

  await fiber.dispose();
});

// ---------------------------------------------------------------------------
// 2. Track 1 — flags.memory === 'full' injection + fallback + opt-out
// ---------------------------------------------------------------------------

await test('2. Track 1（flags.memory=full）：自动注入近期对话与三路记忆（profile/episodes/facts）', async () => {
  const { ctx, fiber } = await setupPluginContext();
  try {
    const nowMs = Date.now();
    const { handle, calls } = createFakeMemoryHandle({
      recentTurns: [
        {
          turnId: 't-2',
          eventId: 'ev-prev-1',
          role: 'assistant',
          content: '好的，我记下了。',
          createdAtMs: nowMs - 2000,
          requestId: 'req-1',
          turnKind: 'chat',
        },
        {
          turnId: 't-1',
          eventId: 'ev-prev-1',
          role: 'user',
          content: '我平时喜欢喝乌龙茶。',
          createdAtMs: nowMs - 3000,
          requestId: 'req-1',
          turnKind: 'chat',
        },
      ],
      recallResult: {
        profile: [
          {
            profileKey: 'pref.drink',
            category: 'preference',
            valueText: '偏好热乌龙茶，不加糖',
            sourceEventId: 'ev-seed',
            trustKind: 'user_statement',
            updatedAtMs: nowMs - 10_000,
            status: 'valid',
          },
        ],
        recentEpisodes: [
          {
            episodeId: 'ep-1',
            summary: '昨晚一起整理书单并讨论茶饮',
            sessionId: 'sess-1',
            sourceEventIds: ['ev-seed'],
            salienceCount: 2,
            emotionTag: '惬意',
            createdAtMs: nowMs - 3_600_000,
            status: 'valid',
          },
        ],
        matchedMemories: [
          {
            kind: 'fact',
            fact: {
              factId: 'f-1',
              content: '用户最常买武夷岩茶',
              sourceEventId: 'ev-seed',
              sourceActorId: 'entity-test-1',
              createdAtMs: nowMs - 86_400_000,
              status: 'valid',
              trustKind: 'user_statement',
            },
          },
          {
            kind: 'episode',
            episode: {
              episodeId: 'ep-old',
              summary: '上个月试喝冷泡乌龙茶',
              sessionId: 'sess-old',
              sourceEventIds: ['ev-seed'],
              salienceCount: 1,
              emotionTag: null,
              createdAtMs: nowMs - 10 * 86_400_000,
              status: 'valid',
            },
          },
        ],
      },
    });

    const scope = makeEntityScope(ctx, handle, 'full');
    const trigger = makeTrigger({ content: '今天泡点什么茶？' });
    const state = makeAssemblyState(scope, trigger);

    await ctx.serial('prompt/assemble', state);

    assert.equal(calls.readRecent.length, 1);
    assert.deepEqual(calls.readRecent[0], { limit: 20, opts: { kinds: ['chat'] } });
    assert.equal(state.recentTurns.length, 2);
    assert.equal(state.recentTurns[0].role, 'assistant');
    assert.equal(state.recentTurns[0].content, '好的，我记下了。');
    assert.equal(state.recentTurns[1].role, 'user');
    assert.equal(state.recentTurns[1].content, '我平时喜欢喝乌龙茶。');

    assert.equal(calls.recall.length, 1);
    assert.deepEqual(calls.recall[0], {
      query: '今天泡点什么茶？',
      maxFacts: 8,
      maxEpisodes: 4,
      maxProfileItems: 8,
    });
    assert.equal(calls.search.length, 0, 'recall 已有匹配记忆时无需额外调用 search');

    assert.equal(state.memorySnippets.length, 4);
    assert.ok(state.memorySnippets[0].includes('偏好热乌龙茶，不加糖'), 'profile 应排在最前');
    assert.ok(state.memorySnippets[1].includes('昨晚一起整理书单并讨论茶饮'), 'recentEpisodes 应次之');
    assert.ok(state.memorySnippets[2].includes('用户最常买武夷岩茶'), 'matched fact 应被格式化注入');
    assert.ok(state.memorySnippets[3].includes('上个月试喝冷泡乌龙茶'), 'matched episode 应被格式化注入');
  } finally {
    await fiber.dispose();
  }
});

await test('3. Track 1：recall 返回空或抛错时降级到 search；已填充 recentTurns 或后台循环关闭时跳过 readRecent', async () => {
  const { ctx, fiber } = await setupPluginContext();
  try {
    const nowMs = Date.now();
    // 3a: recall returns empty -> fallback to search
    const fallbackMock = createFakeMemoryHandle({
      recallResult: { profile: [], recentEpisodes: [], matchedMemories: [] },
      searchResults: [
        {
          factId: 'f-fallback-1',
          content: '通过 search 降级命中的旧事实',
          sourceEventId: 'ev-old',
          sourceActorId: 'entity-test-1',
          createdAtMs: nowMs - 10_000,
          status: 'valid',
          trustKind: 'user_statement',
        },
      ],
    });
    const scope1 = makeEntityScope(ctx, fallbackMock.handle, 'full');
    const state1 = makeAssemblyState(scope1, makeTrigger({ content: '旧事实' }));
    await ctx.serial('prompt/assemble', state1);

    assert.equal(fallbackMock.calls.recall.length, 1);
    assert.equal(fallbackMock.calls.search.length, 1);
    assert.deepEqual(fallbackMock.calls.search[0], { query: '旧事实', limit: 8 });
    assert.equal(state1.memorySnippets.length, 1);
    assert.ok(state1.memorySnippets[0].includes('通过 search 降级命中的旧事实'));

    // 3b: recall throws -> fallback to search + clips overlong query
    const errMock = createFakeMemoryHandle({
      recallError: new Error('simulated recall error'),
      searchResults: [
        {
          factId: 'f-err-fallback',
          content: 'recall 异常后由 search 兜底',
          sourceEventId: 'ev-old',
          sourceActorId: 'entity-test-1',
          createdAtMs: nowMs - 5000,
          status: 'valid',
          trustKind: 'self_observation',
        },
      ],
    });
    const scope2 = makeEntityScope(ctx, errMock.handle, 'full');
    const longQuery = '长查询内容'.repeat(300); // 1500 code points > 1024 and > 512
    const state2 = makeAssemblyState(scope2, makeTrigger({ content: longQuery }));
    await ctx.serial('prompt/assemble', state2);

    assert.equal([...errMock.calls.recall[0].query].length, 1024, 'recall query 应裁剪到 1024 code points');
    assert.equal([...errMock.calls.search[0].query].length, 512, 'search query 应裁剪到 512 code points');
    assert.ok(state2.memorySnippets.some((s) => s.includes('recall 异常后由 search 兜底')));

    // 3c: already populated recentTurns -> skip readRecent
    const prePopMock = createFakeMemoryHandle({
      recentTurns: [
        {
          turnId: 'should-not-read',
          eventId: 'ev-x',
          role: 'user',
          content: '不该覆盖',
          createdAtMs: nowMs,
          requestId: null,
        },
      ],
    });
    const scope3 = makeEntityScope(ctx, prePopMock.handle, 'full');
    const state3 = makeAssemblyState(scope3, makeTrigger({ content: 'hi' }), {
      recentTurns: [{ role: 'user', content: '已有轮次', createdAtMs: nowMs - 100 }],
    });
    await ctx.serial('prompt/assemble', state3);
    assert.equal(prePopMock.calls.readRecent.length, 0, '已有 recentTurns 时不应重复调 readRecent');
    assert.equal(state3.recentTurns.length, 1);
    assert.equal(state3.recentTurns[0].content, '已有轮次');

    // 3d: background loop opt-out via trigger.meta.includeRecentChat === false
    const bgMock = createFakeMemoryHandle({
      recentTurns: [
        {
          turnId: 'bg-skip',
          eventId: 'ev-bg',
          role: 'user',
          content: '后台循环不读近期聊天',
          createdAtMs: nowMs,
          requestId: null,
        },
      ],
    });
    const scope4 = makeEntityScope(ctx, bgMock.handle, 'full');
    const state4 = makeAssemblyState(
      scope4,
      makeTrigger({ content: '反思任务', meta: { includeRecentChat: false } }),
      { loopId: 'reflection', loopKind: 'reflection' },
    );
    await ctx.serial('prompt/assemble', state4);
    assert.equal(bgMock.calls.readRecent.length, 0, '后台循环显式关闭 includeRecentChat 时必须跳过 readRecent');
    assert.equal(state4.recentTurns.length, 0);
  } finally {
    await fiber.dispose();
  }
});

// ---------------------------------------------------------------------------
// 3. Track 1 — flags.memory === 'window-only' (S5 / V4 hard invariant!)
// ---------------------------------------------------------------------------

await test('4. Track 1（flags.memory=window-only · S5 不变量）：只注近期对话，绝不调用 recall/search 或注入长期记忆', async () => {
  const { ctx, fiber } = await setupPluginContext();
  try {
    const nowMs = Date.now();
    const { handle, calls } = createFakeMemoryHandle({
      recentTurns: [
        {
          turnId: 't-win-1',
          eventId: 'ev-w1',
          role: 'user',
          content: '窗口模式近期对话内容',
          createdAtMs: nowMs - 1000,
          requestId: null,
          turnKind: 'chat',
        },
      ],
      recallResult: {
        profile: [
          {
            profileKey: 'secret.profile',
            category: 'preference',
            valueText: '绝不可泄露的画像_S5',
            sourceEventId: 'ev-w0',
            trustKind: 'user_statement',
            updatedAtMs: nowMs - 5000,
            status: 'valid',
          },
        ],
        recentEpisodes: [
          {
            episodeId: 'ep-secret',
            summary: '绝不可泄露的高光_S5',
            sessionId: 'sess-s5',
            sourceEventIds: ['ev-w0'],
            salienceCount: 3,
            emotionTag: '惊喜',
            createdAtMs: nowMs - 4000,
            status: 'valid',
          },
        ],
        matchedMemories: [
          {
            kind: 'fact',
            fact: {
              factId: 'f-secret',
              content: '绝不可泄露的长期事实_S5',
              sourceEventId: 'ev-w0',
              sourceActorId: 'entity-test-1',
              createdAtMs: nowMs - 3000,
              status: 'valid',
              trustKind: 'user_statement',
            },
          },
        ],
      },
      searchResults: [
        {
          factId: 'f-secret-search',
          content: '绝不可泄露的搜索事实_S5',
          sourceEventId: 'ev-w0',
          sourceActorId: 'entity-test-1',
          createdAtMs: nowMs - 3000,
          status: 'valid',
          trustKind: 'user_statement',
        },
      ],
    });

    const scope = makeEntityScope(ctx, handle, 'window-only');
    const state = makeAssemblyState(scope, makeTrigger({ content: '测试窗口模式' }));

    await ctx.serial('prompt/assemble', state);

    assert.equal(calls.readRecent.length, 1);
    assert.deepEqual(calls.readRecent[0], { limit: 20, opts: { kinds: ['chat'] } });
    assert.equal(state.recentTurns.length, 1);
    assert.equal(state.recentTurns[0].content, '窗口模式近期对话内容');

    assert.equal(calls.recall.length, 0, 'window-only 严禁调用 recall');
    assert.equal(calls.search.length, 0, 'window-only 严禁调用 search');
    assert.equal(state.memorySnippets.length, 0, 'window-only 严禁注入任何 memorySnippets');
  } finally {
    await fiber.dispose();
  }
});

// ---------------------------------------------------------------------------
// 4. Track 2 — remember_fact authoritative provenance across all 5 sourceKinds
// ---------------------------------------------------------------------------

await test('5. Track 2（remember_fact）：全 5 种 TriggerSourceKind 权威溯源、防伪造与空白拒收', async () => {
  const expectedMapping = [
    ['ui-user', 'user_statement', null, 'entity-alpha'],
    ['external', 'self_observation', 'ext-player-9', 'ext-player-9'],
    ['peer', 'peer_statement', 'entity-beta', 'entity-beta'],
    ['observation', 'self_observation', null, 'entity-alpha'],
    ['schedule', 'self_observation', 'cron-idle', 'cron-idle'],
  ];

  // Direct unit check on exported deriveTrustKind
  for (const [sourceKind, expectedTrust] of expectedMapping) {
    assert.equal(
      deriveTrustKind(sourceKind),
      expectedTrust,
      `deriveTrustKind('${sourceKind}') 必须返回 '${expectedTrust}'`,
    );
  }

  const { tools, fiber } = await setupPluginContext();
  try {
    const rememberTool = tools.get('remember_fact');
    assert.ok(rememberTool !== undefined);

    const { handle, calls } = createFakeMemoryHandle({ ownerBadge: 'entity-alpha' });

    for (const [sourceKind, expectedTrust, triggerActorId, expectedActorId] of expectedMapping) {
      const eventId = `ev-auth-${sourceKind}`;
      const trigger = makeTrigger({
        eventId,
        sourceKind,
        sourceActorId: triggerActorId,
        content: `来自 ${sourceKind} 的消息`,
      });
      const exec = makeToolExec(handle, trigger, 'entity-alpha');

      // Intentionally pass spoofed provenance properties on args to prove tool ignores them
      const spoofedArgs = {
        content: `  来自 ${sourceKind} 的重要事实  `,
        sourceEventId: 'ev-SPOOFED-by-model',
        sourceActorId: 'actor-SPOOFED-by-model',
        trustKind: sourceKind === 'ui-user' ? 'peer_statement' : 'user_statement',
      };

      const res = await rememberTool.execute(spoofedArgs, exec);
      assert.equal(res.ok, true);
      assert.equal(res.content, `来自 ${sourceKind} 的重要事实`);
      assert.equal(res.sourceEventId, eventId);
      assert.equal(res.sourceActorId, expectedActorId);
      assert.equal(res.trustKind, expectedTrust);
      assert.match(res.factId, /^[0-9a-f-]{36}$/i);

      const appended = calls.append[calls.append.length - 1];
      assert.deepEqual(appended, {
        kind: 'fact',
        factId: res.factId,
        content: `来自 ${sourceKind} 的重要事实`,
        sourceEventId: eventId,
        sourceActorId: expectedActorId,
        createdAtMs: res.createdAtMs,
        trustKind: expectedTrust,
      });

      const rendered = rememberTool.render(spoofedArgs, res);
      assert.ok(rendered.includes(res.factId));
      assert.ok(rendered.includes(res.content));
    }

    // Empty / whitespace-only content must be rejected without calling append
    const countBefore = calls.append.length;
    const execEmpty = makeToolExec(handle, makeTrigger({ sourceKind: 'ui-user' }), 'entity-alpha');
    await assert.rejects(() => rememberTool.execute({ content: '' }, execEmpty));
    await assert.rejects(() => rememberTool.execute({ content: '   \n\t  ' }, execEmpty));
    assert.equal(calls.append.length, countBefore, '空白内容不得触发 memory.append');
  } finally {
    await fiber.dispose();
  }
});

// ---------------------------------------------------------------------------
// 5. Track 2 — recall_memory tool + search fallback
// ---------------------------------------------------------------------------

await test('6. Track 2（recall_memory）：调用 exec.memory.recall 返回结构化结果并支持 search 降级', async () => {
  const { tools, fiber } = await setupPluginContext();
  try {
    const recallTool = tools.get('recall_memory');
    assert.ok(recallTool !== undefined);

    const nowMs = Date.now();
    const expectedRecall = {
      profile: [
        {
          profileKey: 'pref.music',
          category: 'preference',
          valueText: '工作时喜欢听纯音乐',
          sourceEventId: 'ev-1',
          trustKind: 'user_statement',
          updatedAtMs: nowMs - 20_000,
          status: 'valid',
        },
      ],
      recentEpisodes: [
        {
          episodeId: 'ep-r1',
          summary: '刚才聊到了配乐风格',
          sessionId: 'sess-r1',
          sourceEventIds: ['ev-1'],
          salienceCount: 1,
          emotionTag: '放松',
          createdAtMs: nowMs - 10_000,
          status: 'valid',
        },
      ],
      matchedMemories: [
        {
          kind: 'fact',
          fact: {
            factId: 'f-music-1',
            content: '用户收藏了一张爵士钢琴专辑',
            sourceEventId: 'ev-1',
            sourceActorId: 'entity-test-1',
            createdAtMs: nowMs - 30_000,
            status: 'valid',
            trustKind: 'user_statement',
          },
        },
      ],
    };

    const primaryMock = createFakeMemoryHandle({ recallResult: expectedRecall });
    const exec1 = makeToolExec(primaryMock.handle, makeTrigger());

    // Explicit limit=12 -> maxFacts=12, maxEpisodes=min(12,5)=5
    const out1 = await recallTool.execute({ query: '  钢琴专辑  ', limit: 12 }, exec1);
    assert.equal(primaryMock.calls.recall.length, 1);
    assert.deepEqual(primaryMock.calls.recall[0], {
      query: '钢琴专辑',
      maxFacts: 12,
      maxEpisodes: 5,
    });
    assert.equal(primaryMock.calls.search.length, 0);
    assert.deepEqual(out1, expectedRecall);
    const rendered1 = recallTool.render({ query: '钢琴专辑', limit: 12 }, out1);
    assert.ok(rendered1.includes('工作时喜欢听纯音乐'));
    assert.ok(rendered1.includes('用户收藏了一张爵士钢琴专辑'));

    // Default limit=8 and small limit=3 -> maxEpisodes=3
    await recallTool.execute({ query: '音乐' }, exec1);
    assert.deepEqual(primaryMock.calls.recall[1], {
      query: '音乐',
      maxFacts: 8,
      maxEpisodes: 5,
    });
    await recallTool.execute({ query: '音乐', limit: 3 }, exec1);
    assert.deepEqual(primaryMock.calls.recall[2], {
      query: '音乐',
      maxFacts: 3,
      maxEpisodes: 3,
    });

    // Fallback to search when recall returns empty
    const fallbackMock = createFakeMemoryHandle({
      recallResult: { profile: [], recentEpisodes: [], matchedMemories: [] },
      searchResults: [
        {
          factId: 'f-s-1',
          content: '茶具放在书桌左上角',
          sourceEventId: 'ev-2',
          sourceActorId: 'entity-test-1',
          createdAtMs: nowMs - 5000,
          status: 'valid',
          trustKind: 'self_observation',
        },
      ],
    });
    const exec2 = makeToolExec(fallbackMock.handle, makeTrigger());
    const out2 = await recallTool.execute({ query: '茶', limit: 4 }, exec2);
    assert.equal(fallbackMock.calls.recall.length, 1);
    assert.equal(fallbackMock.calls.search.length, 1);
    assert.deepEqual(fallbackMock.calls.search[0], { query: '茶', limit: 4 });
    assert.deepEqual(out2.profile, []);
    assert.deepEqual(out2.recentEpisodes, []);
    assert.equal(out2.matchedMemories.length, 1);
    assert.equal(out2.matchedMemories[0].kind, 'fact');
    assert.equal(out2.matchedMemories[0].fact.factId, 'f-s-1');

    // Reject empty/whitespace query
    await assert.rejects(() => recallTool.execute({ query: '   ' }, exec1));
  } finally {
    await fiber.dispose();
  }
});

// ---------------------------------------------------------------------------
// 6. Real SQLite MemoryStore end-to-end round-trip
// ---------------------------------------------------------------------------

await test('7. 真实 MemoryStore (SQLite Worker) 端到端闭环：写入事实 → full/window-only 组装 → 主动检索', async () => {
  const { MemoryProvisioner, MemoryStore } = await import(resolveDistModuleUrl('memory/index.js'));
  const tempDir = await mkdtemp(resolve(tmpdir(), 'wisp-plugin-memory-e2e-'));
  const store = new MemoryStore();
  const { ctx, tools, fiber } = await setupPluginContext();
  try {
    await store.start();
    const entityId = randomUUID();
    const provisioner = new MemoryProvisioner(store, tempDir);
    const realHandle = await provisioner.openHandle(entityId);
    const nowMs = Date.now();

    // Seed inbound event (required by SQLite FK), chat turn, profile, and episode
    const seedEventId = `ev-real-${randomUUID()}`;
    await realHandle.append({
      kind: 'event',
      eventId: seedEventId,
      sourceKind: 'ui-user',
      sourceActorId: null,
      sourceRef: { test: true },
      payload: { text: 'seed' },
      createdAtMs: nowMs - 5000,
      disposition: 'accepted',
    });
    await realHandle.append({
      kind: 'turn',
      turnId: randomUUID(),
      eventId: seedEventId,
      role: 'user',
      content: '上次聊到的抹茶拿铁真好喝',
      createdAtMs: nowMs - 4000,
      requestId: null,
      turnKind: 'chat',
    });
    await realHandle.append({
      kind: 'profile_upsert',
      profileKey: 'pref.drink_real',
      category: 'preference',
      valueText: '喜欢低糖抹茶拿铁',
      sourceEventId: seedEventId,
      trustKind: 'user_statement',
      updatedAtMs: nowMs - 3000,
    });
    await realHandle.append({
      kind: 'episode',
      episodeId: `ep-real-${randomUUID()}`,
      summary: '周末午后一起在咖啡馆调试插件架构',
      sessionId: 'sess-real-1',
      sourceEventIds: [seedEventId],
      salienceCount: 2,
      emotionTag: '专注',
      createdAtMs: nowMs - 2000,
    });

    // Write fact via plugin's remember_fact tool against real SQLite handle
    const rememberTool = tools.get('remember_fact');
    const recallTool = tools.get('recall_memory');
    const triggerForWrite = makeTrigger({
      eventId: seedEventId,
      sourceKind: 'ui-user',
      sourceActorId: null,
      content: '记住我最喜欢的甜点是提拉米苏',
    });
    const writeRes = await rememberTool.execute(
      { content: '用户最喜欢的甜点是提拉米苏' },
      makeToolExec(realHandle, triggerForWrite, entityId),
    );
    assert.equal(writeRes.ok, true);
    assert.equal(writeRes.sourceEventId, seedEventId);
    assert.equal(writeRes.trustKind, 'user_statement');

    // Track 1 under full mode
    const fullScope = makeEntityScope(ctx, realHandle, 'full', entityId);
    const fullState = makeAssemblyState(fullScope, makeTrigger({ content: '今天想吃提拉米苏' }));
    await ctx.serial('prompt/assemble', fullState);

    assert.equal(fullState.recentTurns.length, 1);
    assert.equal(fullState.recentTurns[0].content, '上次聊到的抹茶拿铁真好喝');
    assert.ok(fullState.memorySnippets.some((s) => s.includes('喜欢低糖抹茶拿铁')));
    assert.ok(fullState.memorySnippets.some((s) => s.includes('周末午后一起在咖啡馆调试插件架构')));
    assert.ok(fullState.memorySnippets.some((s) => s.includes('用户最喜欢的甜点是提拉米苏')));

    // Track 1 under window-only mode (S5)
    const winScope = makeEntityScope(ctx, realHandle, 'window-only', entityId);
    const winState = makeAssemblyState(winScope, makeTrigger({ content: '今天想吃提拉米苏' }));
    await ctx.serial('prompt/assemble', winState);

    assert.equal(winState.recentTurns.length, 1);
    assert.equal(winState.memorySnippets.length, 0, '真实库下 window-only 也必须零注入长期记忆');

    // Track 2 recall_memory against real SQLite handle
    const recallRes = await recallTool.execute(
      { query: '提拉米苏', limit: 5 },
      makeToolExec(realHandle, makeTrigger({ content: '查提拉米苏' }), entityId),
    );
    assert.ok(recallRes.profile.some((p) => p.valueText.includes('抹茶拿铁')));
    assert.ok(
      recallRes.matchedMemories.some(
        (m) => m.kind === 'fact' && m.fact.factId === writeRes.factId,
      ),
      'recall_memory 应检索出刚由 remember_fact 写入的真实 SQLite 事实',
    );

    realHandle.revoke();
  } finally {
    await fiber.dispose();
    await store.stop().catch(() => undefined);
    await rm(tempDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 7. Cordis Fiber Disposal Cleanliness
// ---------------------------------------------------------------------------

await test('8. 卸载 Cordis 插件 Fiber 后，hooks / prompt section / tools 全部干净移除', async () => {
  const { ctx, prompts, tools, fiber } = await setupPluginContext();

  assert.equal(prompts.listSections('main').length, 1);
  assert.ok(tools.get('remember_fact') !== undefined);
  assert.ok(tools.get('recall_memory') !== undefined);

  await fiber.dispose();

  assert.equal(prompts.listSections('main').length, 0, '卸载后静态提示段必须移除');
  assert.equal(prompts.listSections('reflection').length, 0);
  assert.equal(tools.get('remember_fact'), undefined, '卸载后 remember_fact 必须注销');
  assert.equal(tools.get('recall_memory'), undefined, '卸载后 recall_memory 必须注销');

  // Dispatching prompt/assemble after disposal must be a complete no-op
  const { handle, calls } = createFakeMemoryHandle({
    recentTurns: [
      {
        turnId: 't-after-dispose',
        eventId: 'ev-d',
        role: 'user',
        content: '不应被读取',
        createdAtMs: Date.now(),
        requestId: null,
      },
    ],
    recallResult: {
      profile: [],
      recentEpisodes: [],
      matchedMemories: [
        {
          kind: 'fact',
          fact: {
            factId: 'f-after-dispose',
            content: '不应被注入',
            sourceEventId: 'ev-d',
            sourceActorId: 'entity-test-1',
            createdAtMs: Date.now(),
            status: 'valid',
            trustKind: 'user_statement',
          },
        },
      ],
    },
  });

  const scope = makeEntityScope(ctx, handle, 'full');
  const state = makeAssemblyState(scope, makeTrigger({ content: '卸载后触发' }));
  await ctx.serial('prompt/assemble', state);

  assert.equal(calls.readRecent.length, 0, '卸载后 prompt/assemble 钩子不得再调用 readRecent');
  assert.equal(calls.recall.length, 0, '卸载后 prompt/assemble 钩子不得再调用 recall');
  assert.equal(calls.search.length, 0, '卸载后 prompt/assemble 钩子不得再调用 search');
  assert.equal(state.recentTurns.length, 0);
  assert.equal(state.memorySnippets.length, 0);
});

await test('9. KV-Cache 前缀稳定：近期经历使用不可变绝对时间 + 游戏内对话分块滑动（16..24 再踢 8）', async () => {
  const { ctx, fiber } = await setupPluginContext();
  try {
    const baseMs = Date.UTC(2026, 11, 19, 13, 0, 0); // 2026-12-19 21:00 CST
    const playTurns = [];
    const { handle } = createFakeMemoryHandle({
      recallResult: {
        profile: [],
        recentEpisodes: [
          {
            episodeId: 'ep-abs-1',
            summary: '在矿洞里发现一片露天铁矿',
            sessionId: 's1',
            sourceEventIds: ['ev-1'],
            salienceCount: 1,
            emotionTag: null,
            createdAtMs: baseMs,
          },
        ],
        matchedMemories: [],
      },
      recentTurns: [],
    });
    handle.readRecent = async (_limit, opts) => {
      if (opts?.kinds?.includes('play_event')) {
        return [...playTurns].reverse();
      }
      return [];
    };

    const scope = makeEntityScope(ctx, handle, 'full', 'ent-kv-chunk');

    // Mock Clock jump +3 minutes: episode snippet MUST remain byte-identical!
    const origNow = Date.now;
    let fakeNow = baseMs + 23 * 60_000;
    Date.now = () => fakeNow;
    let epLineA;
    let epLineB;
    try {
      const sA = makeAssemblyState(scope, makeTrigger({ content: '测试1' }));
      await ctx.serial('prompt/assemble', sA);
      epLineA = sA.memorySnippets.find((s) => s.includes('在矿洞里发现一片露天铁矿'));

      fakeNow += 3 * 60_000;
      const sB = makeAssemblyState(scope, makeTrigger({ content: '测试1' }));
      await ctx.serial('prompt/assemble', sB);
      epLineB = sB.memorySnippets.find((s) => s.includes('在矿洞里发现一片露天铁矿'));
    } finally {
      Date.now = origNow;
    }
    assert.ok(epLineA && epLineB);
    assert.equal(epLineA.includes('分钟前'), false, `不得含相对分钟数: ${epLineA}`);
    assert.equal(epLineA, epLineB, '跨分钟推进后近期经历行必须逐字节一致');

    // Seed 1..24 play turns: line 0 (oldest kept = m0) must NEVER shift while growing 16 -> 24
    for (let i = 0; i < 16; i += 1) {
      playTurns.push({
        turnId: `pt-${i}`,
        eventId: `ev-${i}`,
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `m${i}`,
        createdAtMs: baseMs + i * 10_000,
        requestId: null,
      });
    }
    const assembleExt = async () => {
      const st = makeAssemblyState(scope, makeTrigger({ sourceKind: 'observation', content: 'obs' }));
      st.includeRecentExternalDialogue = true;
      st.recentExternalTurns = [];
      await ctx.serial('prompt/assemble', st);
      return st.recentExternalTurns;
    };

    const ext16 = await assembleExt();
    assert.equal(ext16.length, 16);
    assert.equal(ext16[ext16.length - 1].content, 'm0');

    for (let i = 16; i < 24; i += 1) {
      playTurns.push({
        turnId: `pt-${i}`,
        eventId: `ev-${i}`,
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `m${i}`,
        createdAtMs: baseMs + i * 10_000,
        requestId: null,
      });
      const extCur = await assembleExt();
      assert.equal(extCur.length, i + 1);
      assert.equal(extCur[extCur.length - 1].content, 'm0', `第 ${i + 1} 条时首条历史仍应保持 m0`);
    }

    // 25th turn (>24): chunk-evict oldest 8 -> oldest kept becomes m8 (17 turns retained: m8..m24)
    playTurns.push({
      turnId: 'pt-24',
      eventId: 'ev-24',
      role: 'user',
      content: 'm24',
      createdAtMs: baseMs + 24 * 10_000,
      requestId: null,
    });
    const ext25 = await assembleExt();
    assert.equal(ext25.length, 17, '超过 24 条后应批量淘汰最老 8 条，保留 m8..m24 共 17 条');
    assert.equal(ext25[ext25.length - 1].content, 'm8');
    assert.equal(ext25[0].content, 'm24');
  } finally {
    await fiber.dispose();
  }
});

summary('T1.4a @wisp/plugin-memory 双轨记忆插件');
process.exit(exitCodeForFailures());
