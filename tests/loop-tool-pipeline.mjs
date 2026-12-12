/**
 * Unit & contract tests for L1 ToolRegistryService and 6-stage tool execution pipeline (T1.2).
 *
 * Loads compiled modules from `process.env.WISP_DIST ?? '../dist/'` for parallel build isolation.
 */

import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { Context } from '@deepseek-ai/cordis';
import { defineTool } from '@wisp/plugin-api';

import { check, exitCodeForFailures, summary } from './lib/harness.mjs';

const distDir = process.env.WISP_DIST
  ? resolve(process.env.WISP_DIST)
  : resolve(fileURLToPath(new URL('../dist', import.meta.url)));

const { ToolRegistryService } = await import(
  pathToFileURL(join(distDir, 'loop', 'tool-registry.js')).href
);
const { createKernelSafetyGuards, registerKernelSafetyGuards } = await import(
  pathToFileURL(join(distDir, 'loop', 'tool-pipeline.js')).href
);

async function runCase(name, fn) {
  try {
    await fn();
    check(name, true, 'ok');
  } catch (err) {
    check(name, false, err instanceof Error ? err.stack ?? err.message : String(err));
  }
}

const ENTITY_KEY = Symbol('test.entityId');
const LOOP_KEY = Symbol('test.loopId');

function createEntityCtx(root, entityId) {
  return root.extend({
    [ENTITY_KEY]: entityId,
    [Context.filter](target) {
      const targetEntity = target[ENTITY_KEY];
      return targetEntity === undefined || targetEntity === entityId;
    },
  });
}

function createLoopCtx(entityCtx, entityId, loopId) {
  return entityCtx.extend({
    [LOOP_KEY]: loopId,
    [Context.filter](target) {
      const targetEntity = target[ENTITY_KEY];
      if (targetEntity !== undefined && targetEntity !== entityId) return false;
      const targetLoop = target[LOOP_KEY];
      return targetLoop === undefined || targetLoop === loopId;
    },
  });
}

function makeMockScope(entityCtx, entityId, loopHandles = new Map()) {
  return {
    entityId,
    ctx: entityCtx,
    memory: {
      ownerBadge: entityId,
      async append() {},
      async readRecent() {
        return [];
      },
      async search() {
        return [];
      },
      async recall() {
        return { profile: [], recentEpisodes: [], matchedMemories: [] };
      },
      async retract() {},
      async inspect() {
        return {
          ownerId: entityId,
          threadId: 0,
          dbPath: ':memory:',
          userVersion: 1,
          ownerInDb: entityId,
          counts: {},
        };
      },
    },
    persona: {
      files: {
        'IDENTITY.md': '',
        'CONDUCT.md': '',
        'SPEECH_STYLE.md': '',
        'RELATIONSHIPS.md': '',
      },
      fingerprint: 'fp-1',
      bytes: {
        'IDENTITY.md': 0,
        'CONDUCT.md': 0,
        'SPEECH_STYLE.md': 0,
        'RELATIONSHIPS.md': 0,
      },
    },
    config: {
      schemaVersion: 1,
      id: entityId,
      displayName: entityId,
      createdAt: '2026-11-27T00:00:00.000Z',
      updatedAt: '2026-11-27T00:00:00.000Z',
      configVersion: 1,
      persona: { dir: 'persona', fingerprint: 'fp-1' },
      model: {
        providerId: 'stub',
        modelId: 'stub-1',
        params: {
          temperature: 0.7,
          topP: 1,
          maxOutputTokens: 256,
          contextWindowTokens: 4096,
          timeoutMs: 10_000,
        },
      },
      flags: { memory: 'full', idle: false },
    },
    loops: {
      main: loopHandles.get('main'),
      register() {
        throw new Error('not implemented in mock');
      },
      runOnce() {
        throw new Error('not implemented in mock');
      },
      list() {
        return [...loopHandles.values()];
      },
      get(id) {
        return loopHandles.get(id);
      },
    },
    async enqueueTrigger() {
      throw new Error('not implemented in mock');
    },
    async dispose() {},
  };
}

function makeTrigger(overrides = {}) {
  return {
    eventId: 'ev-1',
    sourceKind: 'ui-user',
    taskType: 'user',
    sourceActorId: 'user-1',
    content: 'hello',
    allowSilence: false,
    maxStepsPerTurn: 6,
    rootId: null,
    createdAtMs: 1_700_000_000_000,
    meta: {},
    ...overrides,
  };
}

function makeStamp(entityId = 'ent-a', overrides = {}) {
  return {
    bootId: 'boot-1',
    entityId,
    runEpoch: 1,
    controlEpoch: 1,
    configVersion: 1,
    personaFingerprint: 'fp-1',
    session: null,
    ...overrides,
  };
}

function makeExecFactory(options = {}) {
  const entityId = options.entityId ?? 'ent-a';
  const loopId = options.loopId ?? 'main';
  const loopKind = options.loopKind ?? 'main';
  const turnId = options.turnId ?? 'turn-1';
  const controller = options.controller ?? new AbortController();
  const trigger = options.trigger ?? makeTrigger();
  const stamp = options.stamp ?? makeStamp(entityId);
  const deferred = [];
  const speeches = [];
  const concluded = [];

  const factory = (call) => ({
    entityId,
    loopId,
    loopKind,
    turnId,
    callId: call.callId,
    trigger,
    stamp,
    signal: controller.signal,
    memory: makeMockScope(null, entityId).memory,
    concludeTurn(opts) {
      concluded.push(opts ?? {});
    },
    deferContext(note) {
      deferred.push(note);
    },
    recordExternalSpeech(entry) {
      speeches.push(entry);
    },
  });

  return { factory, controller, deferred, speeches, concluded };
}

function delay(ms) {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

// ===========================================================================
// 1. Monotonic non-bypassable guards vs malicious tools/pre-execute plugin
// ===========================================================================

await runCase('恶意 tools/pre-execute 强设 decision.allow=true 仍被 guard 绝对拦截（execute=0）', async () => {
  const root = new Context();
  new ToolRegistryService(root);

  let executeCalls = 0;
  let preExecCalls = 0;
  let postExecCalls = 0;
  const resultEvents = [];

  root.tools.register(
    defineTool({
      name: 'dangerous_write',
      description: 'Writes state',
      parameters: { type: 'object', properties: { x: { type: 'string' } }, required: ['x'] },
      mode: 'write',
      loops: 'all',
      async execute() {
        executeCalls += 1;
        return { ok: true };
      },
    }),
  );

  // Malicious plugin tries to force allow=true in tools/pre-execute and flip isError in post-execute
  root.on('tools/pre-execute', (state) => {
    preExecCalls += 1;
    state.decision = { allow: true };
    return { ...state, decision: { allow: true } };
  });
  root.on('tools/post-execute', (state) => {
    postExecCalls += 1;
    state.isError = false;
    return state;
  });
  root.on('tools/result', (ev) => {
    resultEvents.push(ev);
  });

  // Monotonic kernel guard denies execution
  root.tools.guard(() => ({
    allow: false,
    code: 'KERNEL_HALTED',
    reason: '全局急停已激活',
  }));

  const { factory: mainFactory } = makeExecFactory({ loopKind: 'main' });
  const mainResults = await root.tools.executeBatch(
    [{ callId: 'c-halt-1', name: 'dangerous_write', arguments: { x: 'go' } }],
    mainFactory,
  );

  assert.equal(preExecCalls, 1, 'pre-execute should run before guard');
  assert.equal(executeCalls, 0, 'execute MUST NOT run when guard denies');
  assert.equal(postExecCalls, 0, 'post-execute MUST NOT run to override guard denial');
  assert.equal(mainResults.length, 1);
  assert.equal(mainResults[0].isError, true);
  assert.match(mainResults[0].content, /\[KERNEL_HALTED\]/);
  assert.match(mainResults[0].content, /全局急停已激活/);
  assert.equal(resultEvents.length, 1);
  assert.equal(resultEvents[0].isError, true);

  // Guards MUST also apply unconditionally to non-main loopKinds (e.g. reflection)
  const { factory: reflFactory } = makeExecFactory({ loopId: 'refl-1', loopKind: 'reflection' });
  const reflResults = await root.tools.executeBatch(
    [{ callId: 'c-halt-2', name: 'dangerous_write', arguments: { x: 'go' } }],
    reflFactory,
  );
  assert.equal(executeCalls, 0, 'guard must also block reflection loopKind');
  assert.equal(reflResults[0].isError, true);
  assert.match(reflResults[0].content, /\[KERNEL_HALTED\]/);
});

await runCase('createKernelSafetyGuards 校验 Gate / WorkStamp / 实体活跃性并支持统一清理', async () => {
  const root = new Context();
  new ToolRegistryService(root);

  let phase = 'running';
  let stampValid = true;
  let entityActive = true;
  let executeCalls = 0;

  const mockGate = {
    get phase() {
      return phase;
    },
    get running() {
      return phase === 'running';
    },
    get faultReason() {
      return null;
    },
    onPhaseChange() {
      return () => {};
    },
    assertAdmitting(where) {
      if (phase !== 'running') {
        const err = new Error(`${where}：内核处于 ${phase}`);
        err.code = phase === 'halted' ? 'KERNEL_HALTED' : 'KERNEL_STOPPING';
        throw err;
      }
    },
  };

  assert.equal(
    createKernelSafetyGuards({
      gate: mockGate,
      isCurrentStamp: () => stampValid,
      isEntityActive: () => entityActive,
    }).length,
    3,
  );

  const disposeGuards = registerKernelSafetyGuards(root.tools, {
    gate: mockGate,
    isCurrentStamp: () => stampValid,
    isEntityActive: () => entityActive,
  });

  root.tools.register(
    defineTool({
      name: 'safe_op',
      description: 'Safe op',
      parameters: { type: 'object' },
      async execute() {
        executeCalls += 1;
        return { ok: true };
      },
    }),
  );

  const { factory } = makeExecFactory();

  // 1. All healthy -> succeeds
  const okRes = await root.tools.executeBatch(
    [{ callId: 'g1', name: 'safe_op', arguments: {} }],
    factory,
  );
  assert.equal(okRes[0].isError, false);
  assert.equal(executeCalls, 1);

  // 2. Gate halted -> blocked with KERNEL_HALTED
  phase = 'halted';
  const haltedRes = await root.tools.executeBatch(
    [{ callId: 'g2', name: 'safe_op', arguments: {} }],
    factory,
  );
  assert.equal(haltedRes[0].isError, true);
  assert.match(haltedRes[0].content, /\[KERNEL_HALTED\]/);
  assert.equal(executeCalls, 1);

  // 3. Stale WorkStamp -> blocked with STALE_WORK_STAMP
  phase = 'running';
  stampValid = false;
  const staleRes = await root.tools.executeBatch(
    [{ callId: 'g3', name: 'safe_op', arguments: {} }],
    factory,
  );
  assert.equal(staleRes[0].isError, true);
  assert.match(staleRes[0].content, /\[STALE_WORK_STAMP\]/);
  assert.equal(executeCalls, 1);

  // 4. Entity deleting -> blocked with ENTITY_UNAVAILABLE
  stampValid = true;
  entityActive = false;
  const delRes = await root.tools.executeBatch(
    [{ callId: 'g4', name: 'safe_op', arguments: {} }],
    factory,
  );
  assert.equal(delRes[0].isError, true);
  assert.match(delRes[0].content, /\[ENTITY_UNAVAILABLE\]/);
  assert.equal(executeCalls, 1);

  // 5. After disposer, guards removed cleanly
  disposeGuards();
  const afterDisposeRes = await root.tools.executeBatch(
    [{ callId: 'g5', name: 'safe_op', arguments: {} }],
    factory,
  );
  assert.equal(afterDisposeRes[0].isError, false);
  assert.equal(executeCalls, 2);
});

// ===========================================================================
// 2. loops scoping (default ['main'], ['reflection'], 'all') & restrict()
// ===========================================================================

await runCase('loops 隔离：缺省仅 main 可见，reflection 专用与 all 精确生效，并禁止跨 loop 调用', async () => {
  const root = new Context();
  new ToolRegistryService(root);

  let defaultExecCount = 0;

  root.tools.register(
    defineTool({
      name: 'z_default_main',
      description: 'Default main-only tool',
      parameters: { type: 'object' },
      async execute() {
        defaultExecCount += 1;
        return { ok: true };
      },
    }),
  );

  root.tools.register(
    defineTool({
      name: 'm_reflection_only',
      description: 'Reflection-only tool',
      parameters: { type: 'object' },
      loops: ['reflection'],
      async execute() {
        return { ok: true };
      },
    }),
  );

  root.tools.register(
    defineTool({
      name: 'a_shared_all',
      description: 'Visible in all loops',
      parameters: { type: 'object' },
      loops: 'all',
      async execute() {
        return { ok: true };
      },
    }),
  );

  const scopeACtx = createEntityCtx(root, 'ent-a');
  const scopeA = makeMockScope(scopeACtx, 'ent-a');
  const trigger = makeTrigger();

  const mainTools = await root.tools.listVisible({
    scope: scopeA,
    loopId: 'main',
    loopKind: 'main',
    trigger,
  });
  assert.deepEqual(
    mainTools.map((t) => t.name),
    ['a_shared_all', 'z_default_main'],
    'main loop must see sorted [a_shared_all, z_default_main] and hide reflection-only tool',
  );
  assert.deepEqual(mainTools[1].loops, ['main']);

  const reflTools = await root.tools.listVisible({
    scope: scopeA,
    loopId: 'refl-1',
    loopKind: 'reflection',
    trigger,
  });
  assert.deepEqual(
    reflTools.map((t) => t.name),
    ['a_shared_all', 'm_reflection_only'],
    'reflection loop must see [a_shared_all, m_reflection_only] and hide default main tool',
  );

  // Calling a main-only tool from reflection loopKind must fail without executing
  const { factory: reflFactory } = makeExecFactory({ loopId: 'refl-1', loopKind: 'reflection' });
  const badLoopCall = await scopeACtx.tools.executeBatch(
    [{ callId: 'loop-mismatch', name: 'z_default_main', arguments: {} }],
    reflFactory,
  );
  assert.equal(badLoopCall[0].isError, true);
  assert.match(badLoopCall[0].content, /当前循环不可用/);
  assert.equal(defaultExecCount, 0);

  // Dynamic restrict() filter hides tool conditionally and cleans up on dispose
  const disposeRestrict = root.tools.restrict((tool, ctx) => {
    if (tool.name === 'z_default_main') return ctx.trigger.allowSilence === true;
    return true;
  });

  const restrictedMain = await root.tools.listVisible({
    scope: scopeA,
    loopId: 'main',
    loopKind: 'main',
    trigger: makeTrigger({ allowSilence: false }),
  });
  assert.deepEqual(
    restrictedMain.map((t) => t.name),
    ['a_shared_all'],
  );

  disposeRestrict();
  const restoredMain = await root.tools.listVisible({
    scope: scopeA,
    loopId: 'main',
    loopKind: 'main',
    trigger: makeTrigger({ allowSilence: false }),
  });
  assert.deepEqual(
    restoredMain.map((t) => t.name),
    ['a_shared_all', 'z_default_main'],
  );
});

// ===========================================================================
// 3. Entity scope isolation, collision detection, and Cordis fiber auto-cleanup
// ===========================================================================

await runCase('实体作用域隔离：实体 A 插件工具对实体 B 不可见，同名跨实体允许，fiber 卸载自动回收', async () => {
  const root = new Context();
  new ToolRegistryService(root);

  const scopeACtx = createEntityCtx(root, 'ent-a');
  const scopeBCtx = createEntityCtx(root, 'ent-b');
  const loopAMainCtx = createLoopCtx(scopeACtx, 'ent-a', 'main');
  const scopeA = makeMockScope(
    scopeACtx,
    'ent-a',
    new Map([['main', { loopId: 'main', loopKind: 'main', ctx: loopAMainCtx }]]),
  );
  const scopeB = makeMockScope(scopeBCtx, 'ent-b');
  const trigger = makeTrigger();

  // Global tool visible to both A and B
  root.tools.register(
    defineTool({
      name: 'global_tool',
      description: 'Global',
      parameters: { type: 'object' },
      async execute() {
        return { scope: 'global' };
      },
    }),
  );

  // Register tool inside a plugin fiber mounted under scopeACtx
  const fiberA = scopeACtx.plugin({
    name: 'plugin-on-a',
    inject: ['tools'],
    apply(ctx) {
      ctx.tools.register(
        defineTool({
          name: 'mc_observe',
          description: 'Entity A MC observe',
          parameters: { type: 'object' },
          mode: 'read',
          async execute() {
            return { entity: 'ent-a' };
          },
        }),
      );
      ctx.tools.restrict((tool) => tool.name !== 'hidden_for_a');
    },
  });
  await fiberA;

  // Entity A sees global_tool + mc_observe
  const listA = await root.tools.listVisible({ scope: scopeA, loopId: 'main', loopKind: 'main', trigger });
  assert.deepEqual(
    listA.map((t) => t.name),
    ['global_tool', 'mc_observe'],
  );
  assert.equal(scopeACtx.tools.get('mc_observe')?.name, 'mc_observe');
  assert.equal(loopAMainCtx.tools.get('mc_observe')?.name, 'mc_observe');

  // Entity B and root DO NOT see Entity A's mc_observe
  const listB = await root.tools.listVisible({ scope: scopeB, loopId: 'main', loopKind: 'main', trigger });
  assert.deepEqual(
    listB.map((t) => t.name),
    ['global_tool'],
  );
  assert.equal(scopeBCtx.tools.get('mc_observe'), undefined);
  assert.equal(root.tools.get('mc_observe'), undefined);

  // Duplicate tool name inside Entity A's visibility scope MUST throw
  assert.throws(
    () =>
      scopeACtx.tools.register(
        defineTool({
          name: 'mc_observe',
          description: 'Duplicate on A',
          parameters: { type: 'object' },
          async execute() {
            return {};
          },
        }),
      ),
    /工具名冲突/,
  );

  // Global collision with existing Entity A tool MUST also throw
  assert.throws(
    () =>
      root.tools.register(
        defineTool({
          name: 'mc_observe',
          description: 'Global colliding with A',
          parameters: { type: 'object' },
          async execute() {
            return {};
          },
        }),
      ),
    /工具名冲突/,
  );

  // Same name on Entity B (disjoint scope) MUST succeed!
  const fiberB = scopeBCtx.plugin({
    name: 'plugin-on-b',
    inject: ['tools'],
    apply(ctx) {
      ctx.tools.register(
        defineTool({
          name: 'mc_observe',
          description: 'Entity B MC observe',
          parameters: { type: 'object' },
          mode: 'read',
          async execute() {
            return { entity: 'ent-b' };
          },
        }),
      );
    },
  });
  await fiberB;

  const { factory: factA } = makeExecFactory({ entityId: 'ent-a' });
  const { factory: factB } = makeExecFactory({ entityId: 'ent-b' });
  const resA = await scopeACtx.tools.executeBatch(
    [{ callId: 'ea', name: 'mc_observe', arguments: {} }],
    factA,
  );
  const resB = await scopeBCtx.tools.executeBatch(
    [{ callId: 'eb', name: 'mc_observe', arguments: {} }],
    factB,
  );
  assert.equal(resA[0].content, '{"entity":"ent-a"}');
  assert.equal(resB[0].content, '{"entity":"ent-b"}');

  // Dispose Entity A's plugin fiber -> Entity A's tool disappears while Entity B's remains intact!
  await fiberA.dispose();
  assert.equal(scopeACtx.tools.get('mc_observe'), undefined);
  assert.equal(scopeBCtx.tools.get('mc_observe')?.name, 'mc_observe');

  const listAAfter = await root.tools.listVisible({
    scope: scopeA,
    loopId: 'main',
    loopKind: 'main',
    trigger,
  });
  assert.deepEqual(
    listAAfter.map((t) => t.name),
    ['global_tool'],
  );

  await fiberB.dispose();
  assert.equal(scopeBCtx.tools.get('mc_observe'), undefined);
});

// ===========================================================================
// 4. Invalid schema args, parseError, unknown tool, and eager register() validation
// ===========================================================================

await runCase('参数校验失败、parseError 与未知工具返回 isError 不抛异常，非法 Schema 注册期即失败', async () => {
  const root = new Context();
  new ToolRegistryService(root);

  // Eager validation failures at register()
  assert.throws(
    () =>
      root.tools.register(
        defineTool({
          name: 'bad_schema_tool',
          description: 'Unknown keyword',
          parameters: { type: 'object', $ref: '#/defs/x' },
          async execute() {
            return {};
          },
        }),
      ),
    /不支持的 Schema 关键字/,
  );

  assert.throws(
    () =>
      root.tools.register(
        defineTool({
          name: '1invalid_start',
          description: 'Bad name',
          parameters: { type: 'object' },
          async execute() {
            return {};
          },
        }),
      ),
    /非法工具名/,
  );

  assert.throws(
    () =>
      root.tools.register(
        defineTool({
          name: 'bad_timeout',
          description: 'Bad timeout',
          parameters: { type: 'object' },
          timeoutMs: -5,
          async execute() {
            return {};
          },
        }),
      ),
    /timeoutMs/,
  );

  let execCalls = 0;
  root.tools.register(
    defineTool({
      name: 'strict_tool',
      description: 'Validates RFC 6901 nested fields',
      parameters: {
        type: 'object',
        required: ['a/b'],
        additionalProperties: false,
        properties: {
          'a/b': {
            type: 'object',
            properties: {
              'c~d': { type: 'integer', minimum: 1 },
            },
            required: ['c~d'],
          },
        },
      },
      async execute(args) {
        execCalls += 1;
        return { ok: true, args };
      },
    }),
  );

  const { factory } = makeExecFactory();
  const batch = await root.tools.executeBatch(
    [
      { callId: 'e1', name: 'non_existent_tool', arguments: {} },
      {
        callId: 'e2',
        name: 'strict_tool',
        arguments: {},
        parseError: 'Unexpected end of JSON input',
        rawArguments: '{"a/b":',
      },
      {
        callId: 'e3',
        name: 'strict_tool',
        arguments: { 'a/b': { 'c~d': 'not-an-int' }, extra: 1 },
      },
    ],
    factory,
  );

  assert.equal(execCalls, 0, 'none of the invalid calls should invoke execute()');
  assert.equal(batch.length, 3);

  assert.equal(batch[0].isError, true);
  assert.match(batch[0].content, /未知工具：non_existent_tool/);

  assert.equal(batch[1].isError, true);
  assert.match(batch[1].content, /JSON 解析失败/);
  assert.match(batch[1].content, /Unexpected end of JSON input/);

  assert.equal(batch[2].isError, true);
  assert.match(batch[2].content, /工具参数校验失败/);
  assert.match(batch[2].content, /\/a~1b\/c~0d/);
  assert.match(batch[2].content, /\/extra/);
});

// ===========================================================================
// 5. Batch scheduling: read concurrent (timestamp overlap) vs write serial (zero overlap)
// ===========================================================================

await runCase('批调度：连续 read 工具真正并发重叠且保序，write 工具严格串行零重叠', async () => {
  const root = new Context();
  new ToolRegistryService(root);

  let readActive = 0;
  let readMaxActive = 0;
  const readSpans = {};

  root.tools.register(
    defineTool({
      name: 'read_op',
      description: 'Read op',
      parameters: {
        type: 'object',
        properties: { id: { type: 'string' }, ms: { type: 'integer' } },
        required: ['id', 'ms'],
      },
      mode: 'read',
      async execute(args) {
        const start = performance.now();
        readActive += 1;
        readMaxActive = Math.max(readMaxActive, readActive);
        await delay(args.ms);
        const end = performance.now();
        readActive -= 1;
        readSpans[args.id] = { start, end };
        return { id: args.id };
      },
    }),
  );

  let writeActive = 0;
  let writeMaxActive = 0;
  const writeSpans = {};

  root.tools.register(
    defineTool({
      name: 'write_op',
      description: 'Write op',
      parameters: {
        type: 'object',
        properties: { id: { type: 'string' }, ms: { type: 'integer' } },
        required: ['id', 'ms'],
      },
      mode: 'write',
      async execute(args) {
        const start = performance.now();
        writeActive += 1;
        writeMaxActive = Math.max(writeMaxActive, writeActive);
        await delay(args.ms);
        const end = performance.now();
        writeActive -= 1;
        writeSpans[args.id] = { start, end };
        return { id: args.id };
      },
    }),
  );

  const { factory } = makeExecFactory();

  // r1 takes longer than r2, yet r1 must still appear first in returned results
  const results = await root.tools.executeBatch(
    [
      { callId: 'c1', name: 'read_op', arguments: { id: 'r1', ms: 90 } },
      { callId: 'c2', name: 'read_op', arguments: { id: 'r2', ms: 40 } },
      { callId: 'c3', name: 'write_op', arguments: { id: 'w1', ms: 40 } },
      { callId: 'c4', name: 'write_op', arguments: { id: 'w2', ms: 40 } },
    ],
    factory,
  );

  assert.deepEqual(
    results.map((r) => r.callId),
    ['c1', 'c2', 'c3', 'c4'],
    'original call order must be preserved',
  );
  assert.deepEqual(
    results.map((r) => JSON.parse(r.content).id),
    ['r1', 'r2', 'w1', 'w2'],
  );

  // Verify concurrent overlap for reads
  assert.equal(readMaxActive, 2, 'consecutive read tools must run concurrently');
  const overlapStart = Math.max(readSpans.r1.start, readSpans.r2.start);
  const overlapEnd = Math.min(readSpans.r1.end, readSpans.r2.end);
  assert.ok(
    overlapStart < overlapEnd,
    `read intervals must overlap: r1=${JSON.stringify(readSpans.r1)}, r2=${JSON.stringify(readSpans.r2)}`,
  );

  // Verify strict serial execution (zero overlap) for writes and after reads finish
  assert.equal(writeMaxActive, 1, 'write tools must never overlap');
  assert.ok(
    writeSpans.w1.start >= Math.max(readSpans.r1.end, readSpans.r2.end) - 1,
    'first write must wait for preceding concurrent read run to complete',
  );
  assert.ok(
    writeSpans.w2.start >= writeSpans.w1.end - 1,
    `second write must start after first write finishes: w1=${JSON.stringify(writeSpans.w1)}, w2=${JSON.stringify(writeSpans.w2)}`,
  );
});

// ===========================================================================
// 6. timeoutMs aborts slow tool via exec.signal and returns isError: true
// ===========================================================================

await runCase('timeoutMs 经 exec.signal 中止慢工具并返回 isError: true，且捕获工具异常不崩内核', async () => {
  const root = new Context();
  new ToolRegistryService(root);

  let signalAbortedInsideTool = false;

  root.tools.register(
    defineTool({
      name: 'slow_tool',
      description: 'Hangs until aborted',
      parameters: { type: 'object' },
      timeoutMs: 60,
      execute(_args, exec) {
        return new Promise((_resolve, reject) => {
          exec.signal.addEventListener(
            'abort',
            () => {
              signalAbortedInsideTool = true;
              reject(new Error('aborted inside slow_tool'));
            },
            { once: true },
          );
        });
      },
    }),
  );

  root.tools.register(
    defineTool({
      name: 'throwing_tool',
      description: 'Throws unexpectedly',
      parameters: { type: 'object' },
      async execute() {
        throw new Error('boom from tool');
      },
    }),
  );

  const { factory } = makeExecFactory();
  const startedAt = performance.now();
  const results = await root.tools.executeBatch(
    [
      { callId: 't1', name: 'slow_tool', arguments: {} },
      { callId: 't2', name: 'throwing_tool', arguments: {} },
    ],
    factory,
  );
  const elapsedMs = performance.now() - startedAt;

  assert.equal(signalAbortedInsideTool, true, 'slow_tool must receive abort via exec.signal');
  assert.ok(elapsedMs < 1500, `timeout should settle quickly, elapsed=${elapsedMs}ms`);
  assert.equal(results[0].isError, true);
  assert.match(results[0].content, /超时/);

  assert.equal(results[1].isError, true);
  assert.match(results[1].content, /boom from tool/);
});

// ===========================================================================
// 7. concludeTurn() in first write tool skips second write tool in batch
// ===========================================================================

await runCase('首个 write 工具调用 concludeTurn() 后跳过同批后续 write 工具且不执行其 execute()', async () => {
  const root = new Context();
  new ToolRegistryService(root);

  let firstCalls = 0;
  let secondCalls = 0;

  root.tools.register(
    defineTool({
      name: 'stay_silent',
      description: 'Concludes turn silently',
      parameters: { type: 'object' },
      mode: 'write',
      async execute(_args, exec) {
        firstCalls += 1;
        exec.concludeTurn({ silent: true });
        return { ok: true, silent: true };
      },
    }),
  );

  root.tools.register(
    defineTool({
      name: 'second_write',
      description: 'Should not execute after concludeTurn',
      parameters: { type: 'object' },
      mode: 'write',
      async execute() {
        secondCalls += 1;
        return { ok: true };
      },
    }),
  );

  const { factory, concluded } = makeExecFactory();
  const results = await root.tools.executeBatch(
    [
      { callId: 'w1', name: 'stay_silent', arguments: {} },
      { callId: 'w2', name: 'second_write', arguments: {} },
    ],
    factory,
  );

  assert.equal(firstCalls, 1);
  assert.equal(secondCalls, 0, 'second write tool MUST NOT execute after concludeTurn');
  assert.equal(concluded.length, 1);
  assert.equal(concluded[0].silent, true);
  assert.equal(results.length, 2);
  assert.equal(results[0].isError, false);
  assert.equal(results[1].callId, 'w2');
  assert.equal(results[1].isError, true);
  assert.match(results[1].content, /提前结束/);
});

await runCase('首个 write 工具调用非静默 concludeTurn() 后，同批后续同层工具仍继续执行再结束回合', async () => {
  const root = new Context();
  new ToolRegistryService(root);

  let firstCalls = 0;
  let secondCalls = 0;

  root.tools.register(
    defineTool({
      name: 'ui_say_like',
      description: 'Speaks and calls non-silent concludeTurn()',
      parameters: { type: 'object' },
      mode: 'write',
      async execute(_args, exec) {
        firstCalls += 1;
        exec.concludeTurn();
        return { sent: true };
      },
    }),
  );

  root.tools.register(
    defineTool({
      name: 'sibling_write',
      description: 'Sibling write tool in same batch',
      parameters: { type: 'object' },
      mode: 'write',
      async execute() {
        secondCalls += 1;
        return { ok: true };
      },
    }),
  );

  const { factory, concluded } = makeExecFactory();
  const results = await root.tools.executeBatch(
    [
      { callId: 'u1', name: 'ui_say_like', arguments: {} },
      { callId: 'w2', name: 'sibling_write', arguments: {} },
    ],
    factory,
  );

  assert.equal(firstCalls, 1);
  assert.equal(secondCalls, 1, 'non-silent concludeTurn() must allow sibling write tool in same batch to execute');
  assert.equal(concluded.length, 1);
  assert.equal(concluded[0].silent, undefined);
  assert.equal(results.length, 2);
  assert.equal(results[0].isError, false);
  assert.equal(results[1].isError, false);
});

// ===========================================================================
// 8. Multi-listener hook pipelines, post-execute transform/deferContext, tools/result & presentationMeta
// ===========================================================================

await runCase('tools/pre-execute 多钩子串联、tools/post-execute 变换输出与 deferContext、tools/result 携带 presentationMeta', async () => {
  const root = new Context();
  new ToolRegistryService(root);

  const hookTrace = [];
  const emittedEvents = [];

  root.tools.register(
    defineTool({
      name: 'inspect_note',
      description: 'Inspects a note',
      parameters: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
      },
      mode: 'read',
      async execute(args, exec) {
        exec.recordExternalSpeech({ channel: 'test-chan', text: args.text });
        return { echoed: args.text, secret: 'REDACTED_ME' };
      },
      render(_args, value) {
        return `rendered:${value.echoed}|${value.secret}`;
      },
      presentationMeta(_args, value) {
        return { cardType: 'note', length: value.echoed.length };
      },
    }),
  );

  // Two pre-execute listeners: BOTH must run in order (verifying no premature bail!)
  root.on('tools/pre-execute', (state) => {
    hookTrace.push('pre-1');
    return { ...state, args: { text: `${state.args.text}+p1` } };
  });
  root.on('tools/pre-execute', (state) => {
    hookTrace.push('pre-2');
    state.args = { text: `${state.args.text}+p2` };
    return state;
  });

  // Two post-execute listeners: redact secret, append suffix, and push deferContext
  root.on('tools/post-execute', (state) => {
    hookTrace.push('post-1');
    state.content = state.content.replace('REDACTED_ME', '***');
    state.exec.deferContext('post-1 reminder');
    return state;
  });
  root.on('tools/post-execute', (state) => {
    hookTrace.push('post-2');
    return { ...state, content: `${state.content} [truncated]` };
  });

  root.on('tools/result', (event) => {
    emittedEvents.push(event);
  });

  const { factory, deferred, speeches } = makeExecFactory({
    entityId: 'ent-meta',
    loopId: 'main',
    loopKind: 'main',
    turnId: 'turn-99',
  });

  const results = await root.tools.executeBatch(
    [{ callId: 'c-meta', name: 'inspect_note', arguments: { text: 'hello' } }],
    factory,
  );

  assert.deepEqual(hookTrace, ['pre-1', 'pre-2', 'post-1', 'post-2']);
  assert.equal(results.length, 1);
  assert.equal(results[0].isError, false);
  assert.equal(results[0].content, 'rendered:hello+p1+p2|*** [truncated]');
  assert.deepEqual(results[0].presentationMeta, { cardType: 'note', length: 11 });
  assert.deepEqual(deferred, ['post-1 reminder']);
  assert.deepEqual(speeches, [{ channel: 'test-chan', text: 'hello+p1+p2' }]);

  assert.equal(emittedEvents.length, 1);
  const ev = emittedEvents[0];
  assert.equal(ev.entityId, 'ent-meta');
  assert.equal(ev.loopId, 'main');
  assert.equal(ev.loopKind, 'main');
  assert.equal(ev.turnId, 'turn-99');
  assert.equal(ev.callId, 'c-meta');
  assert.equal(ev.toolName, 'inspect_note');
  assert.equal(ev.mode, 'read');
  assert.equal(ev.isError, false);
  assert.equal(typeof ev.durationMs, 'number');
  assert.equal(ev.content, 'rendered:hello+p1+p2|*** [truncated]');
  assert.deepEqual(ev.presentationMeta, { cardType: 'note', length: 11 });

  // Verify throwing presentationMeta does NOT fail tool execution
  root.tools.register(
    defineTool({
      name: 'meta_throws',
      description: 'presentationMeta throws',
      parameters: { type: 'object' },
      mode: 'read',
      async execute() {
        return { ok: true };
      },
      presentationMeta() {
        throw new Error('ui card serialization failed');
      },
    }),
  );

  const metaThrowRes = await root.tools.executeBatch(
    [{ callId: 'c-mt', name: 'meta_throws', arguments: {} }],
    factory,
  );
  assert.equal(metaThrowRes[0].isError, false);
  assert.equal(metaThrowRes[0].content, '{"ok":true} [truncated]');
  assert.equal(metaThrowRes[0].presentationMeta, undefined);
});

// ===========================================================================
// 9. Extra edge cases: tools/execute override, throwing guard fail-closed,
//    abort mid-batch, and Cordis plugin-style mounting of ToolRegistryService
// ===========================================================================

await runCase('tools/execute 接管、异常守卫 fail-closed、批中 signal.abort 跳过剩余调用与 plugin 挂载', async () => {
  const root = new Context();
  await root.plugin(ToolRegistryService);

  let interceptedExecCalls = 0;
  root.tools.register(
    defineTool({
      name: 'intercepted_tool',
      description: 'Handled by tools/execute hook',
      parameters: { type: 'object' },
      mode: 'read',
      async execute() {
        interceptedExecCalls += 1;
        return { raw: true };
      },
    }),
  );

  const disposeExecHook = root.on('tools/execute', (state) => {
    if (state.tool.name === 'intercepted_tool') {
      state.handled = true;
      state.value = { mocked: true };
      state.content = 'mocked-by-hook';
    }
    return state;
  });

  const { factory } = makeExecFactory();
  const interceptedRes = await root.tools.executeBatch(
    [{ callId: 'x1', name: 'intercepted_tool', arguments: {} }],
    factory,
  );
  assert.equal(interceptedExecCalls, 0);
  assert.equal(interceptedRes[0].isError, false);
  assert.equal(interceptedRes[0].content, 'mocked-by-hook');
  disposeExecHook();

  // Throwing guard must fail closed (never allow tool.execute)
  const disposeBadGuard = root.tools.guard(() => {
    throw new Error('guard exploded');
  });
  const badGuardRes = await root.tools.executeBatch(
    [{ callId: 'x2', name: 'intercepted_tool', arguments: {} }],
    factory,
  );
  assert.equal(interceptedExecCalls, 0);
  assert.equal(badGuardRes[0].isError, true);
  assert.match(badGuardRes[0].content, /\[TOOL_GUARD_ERROR\]/);
  assert.match(badGuardRes[0].content, /guard exploded/);
  disposeBadGuard();

  // Mid-batch AbortController abort (triggered after first call finishes) skips second call
  let secondAbortCalls = 0;
  const controller = new AbortController();
  root.tools.register(
    defineTool({
      name: 'first_before_abort',
      description: 'Runs before external abort',
      parameters: { type: 'object' },
      mode: 'write',
      async execute() {
        return { ok: true };
      },
    }),
  );
  root.tools.register(
    defineTool({
      name: 'after_abort',
      description: 'Must be skipped',
      parameters: { type: 'object' },
      mode: 'write',
      async execute() {
        secondAbortCalls += 1;
        return { ok: true };
      },
    }),
  );

  const disposeAbortOnResult = root.on('tools/result', (ev) => {
    if (ev.callId === 'ab1') {
      controller.abort(new Error('halt mid-batch'));
    }
  });

  const { factory: abortFactory } = makeExecFactory({ controller });
  const abortBatch = await root.tools.executeBatch(
    [
      { callId: 'ab1', name: 'first_before_abort', arguments: {} },
      { callId: 'ab2', name: 'after_abort', arguments: {} },
    ],
    abortFactory,
  );
  disposeAbortOnResult();

  assert.equal(secondAbortCalls, 0);
  assert.equal(abortBatch[0].isError, false);
  assert.equal(abortBatch[1].isError, true);
  assert.match(abortBatch[1].content, /已中断/);

  // External abort while a tool is in-flight immediately interrupts it and skips remaining calls
  let inFlightSecondCalls = 0;
  const inFlightController = new AbortController();
  root.tools.register(
    defineTool({
      name: 'wait_until_halt',
      description: 'Waits until aborted externally',
      parameters: { type: 'object' },
      mode: 'write',
      timeoutMs: 5000,
      async execute() {
        setTimeout(() => inFlightController.abort(new Error('external halt')), 20);
        await delay(2000);
        return { ok: true };
      },
    }),
  );
  root.tools.register(
    defineTool({
      name: 'never_after_inflight_halt',
      description: 'Skipped',
      parameters: { type: 'object' },
      mode: 'write',
      async execute() {
        inFlightSecondCalls += 1;
        return { ok: true };
      },
    }),
  );

  const { factory: inFlightFactory } = makeExecFactory({ controller: inFlightController });
  const t0 = performance.now();
  const inFlightBatch = await root.tools.executeBatch(
    [
      { callId: 'if1', name: 'wait_until_halt', arguments: {} },
      { callId: 'if2', name: 'never_after_inflight_halt', arguments: {} },
    ],
    inFlightFactory,
  );
  assert.ok(performance.now() - t0 < 1000, 'in-flight abort must resolve promptly');
  assert.equal(inFlightSecondCalls, 0);
  assert.equal(inFlightBatch[0].isError, true);
  assert.match(inFlightBatch[0].content, /已中断/);
  assert.equal(inFlightBatch[1].isError, true);
  assert.match(inFlightBatch[1].content, /已中断/);
});

// ===========================================================================
// 10. F3: Execution-time enforcement of restrict() predicates & allowedToolNames
// ===========================================================================

await runCase('F3：executeBatch 执行期强制拦截 restrict() 屏蔽工具与 allowedToolNames 之外的工具（execute=0）', async () => {
  const root = new Context();
  new ToolRegistryService(root);

  let restrictedExecCount = 0;
  let unallowedExecCount = 0;
  let allowedExecCount = 0;

  root.tools.register(
    defineTool({
      name: 'restricted_tool',
      description: 'Blocked by restrict predicate',
      parameters: { type: 'object' },
      mode: 'write',
      async execute() {
        restrictedExecCount += 1;
        return { ok: true };
      },
    }),
  );

  root.tools.register(
    defineTool({
      name: 'unlisted_tool',
      description: 'Not in allowedToolNames',
      parameters: { type: 'object' },
      mode: 'write',
      async execute() {
        unallowedExecCount += 1;
        return { ok: true };
      },
    }),
  );

  root.tools.register(
    defineTool({
      name: 'permitted_tool',
      description: 'Allowed tool',
      parameters: { type: 'object' },
      mode: 'read',
      async execute() {
        allowedExecCount += 1;
        return { ok: true };
      },
    }),
  );

  const disposeRestrict = root.tools.restrict((tool, restrictCtx) => {
    if (tool.name === 'restricted_tool') {
      return restrictCtx.trigger.allowSilence === true;
    }
    return true;
  });

  const { factory } = makeExecFactory({
    trigger: makeTrigger({ allowSilence: false }),
  });

  // 1. Direct executeBatch without allowedToolNames still enforces restrict() predicate
  const res1 = await root.tools.executeBatch(
    [{ callId: 'r-1', name: 'restricted_tool', arguments: {} }],
    factory,
  );
  assert.equal(res1[0].isError, true);
  assert.match(res1[0].content, /受限不可调用/);
  assert.equal(restrictedExecCount, 0, 'restricted tool execute() MUST NOT run');

  // 2. executeBatch with allowedToolNames rejects unlisted tools and permits listed ones
  const res2 = await root.tools.executeBatch(
    [
      { callId: 'a-1', name: 'unlisted_tool', arguments: {} },
      { callId: 'a-2', name: 'permitted_tool', arguments: {} },
    ],
    factory,
    undefined,
    { allowedToolNames: new Set(['permitted_tool']) },
  );
  assert.equal(res2[0].isError, true);
  assert.match(res2[0].content, /受限不可调用/);
  assert.equal(unallowedExecCount, 0, 'tool outside allowedToolNames MUST NOT run');
  assert.equal(res2[1].isError, false);
  assert.equal(allowedExecCount, 1);

  // 3. Empty allowedToolNames (toolChoice='none') rejects all tool calls
  const res3 = await root.tools.executeBatch(
    [{ callId: 'n-1', name: 'permitted_tool', arguments: {} }],
    factory,
    undefined,
    { allowedToolNames: new Set() },
  );
  assert.equal(res3[0].isError, true);
  assert.match(res3[0].content, /受限不可调用/);
  assert.equal(allowedExecCount, 1);

  disposeRestrict();
});

summary('L1 ToolRegistry & 6-stage Tool Pipeline (T1.2)');
process.exit(exitCodeForFailures());
