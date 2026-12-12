/**
 * Verification suite for L0 Cordis microkernel host, three-level context
 * hierarchy, event pipeline dispatchers, EntityScopeManager, and ControlBridge.
 *
 * Loads compiled modules from `process.env.WISP_DIST ?? '../dist'`.
 */

import assert from 'node:assert/strict';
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

const corePluginMod = await import(
  pathToFileURL(join(distDir, 'core-plugin', 'index.js')).href
);
const gateMod = await import(
  pathToFileURL(join(distDir, 'kernel', 'gate.js')).href
);
const clockMod = await import(
  pathToFileURL(join(distDir, 'kernel', 'clock.js')).href
);

const {
  CordisHost,
  SCOPE_ENTITY_ID,
  SCOPE_LOOP_ID,
  SCOPE_LOOP_KIND,
  createDefaultSecretsService,
  getContextEntityId,
  getContextLoopId,
  getContextLoopKind,
  runPipeline,
  runSerialVoid,
} = corePluginMod;
const { Gate } = gateMod;
const { ManualClock } = clockMod;

async function assertOkAsync(name, fn) {
  try {
    const detail = await fn();
    check(name, true, typeof detail === 'string' && detail !== '' ? detail : 'ok');
  } catch (err) {
    check(name, false, err instanceof Error ? err.stack ?? err.message : String(err));
  }
}

function makeFakeMemory(entityId) {
  return {
    ownerBadge: `owner:${entityId}`,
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
        dbPath: `:memory:${entityId}`,
        userVersion: 2,
        ownerInDb: entityId,
        counts: {},
      };
    },
  };
}

function makeFakePersona(entityId) {
  return {
    files: {
      'IDENTITY.md': `Identity of ${entityId}`,
      'CONDUCT.md': 'Be clear.',
      'SPEECH_STYLE.md': 'Direct.',
      'RELATIONSHIPS.md': '',
    },
    fingerprint: `fp-${entityId}`,
    bytes: {
      'IDENTITY.md': 20,
      'CONDUCT.md': 9,
      'SPEECH_STYLE.md': 7,
      'RELATIONSHIPS.md': 0,
    },
  };
}

function makeFakeConfig(entityId) {
  return {
    schemaVersion: 1,
    id: entityId,
    displayName: entityId,
    createdAt: '2026-11-27T00:00:00.000Z',
    updatedAt: '2026-11-27T00:00:00.000Z',
    configVersion: 1,
    persona: { dir: 'persona', fingerprint: `fp-${entityId}` },
    model: {
      providerId: 'stub',
      modelId: 'stub-model',
      params: {
        temperature: 0.7,
        topP: 1,
        maxOutputTokens: null,
        contextWindowTokens: 8192,
        timeoutMs: 10_000,
      },
    },
    flags: { memory: 'full', idle: false },
  };
}

function makeEntityParams(entityId) {
  return {
    entityId,
    memory: makeFakeMemory(entityId),
    persona: makeFakePersona(entityId),
    config: makeFakeConfig(entityId),
  };
}

function createTestHost(overrides = {}) {
  const gate = new Gate();
  gate.setPhase('running');
  const clock = new ManualClock(1_700_000_000_000);
  const kernel = {
    bootId: 'boot-test-1',
    dataDir: '/tmp/wisp-test-data',
    gate,
    clock,
    version: '0.1.0',
  };
  return new CordisHost({
    kernel,
    ...overrides,
  });
}

// ===========================================================================
// 1. Three-level Cordis Context.filter isolation (root -> entity -> loop)
// ===========================================================================

await assertOkAsync(
  '1. 三层 Context.filter 严格隔离（root / entity / loop 双向验证）',
  async () => {
    const host = createTestHost();
    try {
      const scopeA = await host.entities.attachEntity(makeEntityParams('entity-a'));
      const scopeB = await host.entities.attachEntity(makeEntityParams('entity-b'));

      const loopMainA = scopeA.loops.main;
      const loopReflectionA = scopeA.loops.register({
        loopId: 'reflection',
        loopKind: 'reflection',
        commitMode: 'side-effect-only',
        lane: 'background',
        defaultTaskType: 'idle',
      });
      const loopMainB = scopeB.loops.main;

      // Verify metadata symbols on all 3 levels
      assert.equal(getContextEntityId(host.rootCtx), undefined);
      assert.equal(getContextLoopId(host.rootCtx), undefined);
      assert.equal(getContextLoopKind(host.rootCtx), undefined);

      assert.equal(getContextEntityId(scopeA.ctx), 'entity-a');
      assert.equal(getContextLoopId(scopeA.ctx), undefined);
      assert.equal(getContextLoopKind(scopeA.ctx), undefined);

      assert.equal(getContextEntityId(loopMainA.ctx), 'entity-a');
      assert.equal(getContextLoopId(loopMainA.ctx), 'main');
      assert.equal(getContextLoopKind(loopMainA.ctx), 'main');

      assert.equal(getContextEntityId(loopReflectionA.ctx), 'entity-a');
      assert.equal(getContextLoopId(loopReflectionA.ctx), 'reflection');
      assert.equal(getContextLoopKind(loopReflectionA.ctx), 'reflection');
      assert.equal(loopReflectionA.ctx[SCOPE_ENTITY_ID], 'entity-a');
      assert.equal(loopReflectionA.ctx[SCOPE_LOOP_ID], 'reflection');
      assert.equal(loopReflectionA.ctx[SCOPE_LOOP_KIND], 'reflection');

      // Register listeners at every level
      const hits = [];
      host.rootCtx.on('prompt/assemble', (state) => {
        hits.push(`root:${state.tag}`);
        return state;
      });
      scopeA.ctx.on('prompt/assemble', (state) => {
        hits.push(`scopeA:${state.tag}`);
        return state;
      });
      scopeB.ctx.on('prompt/assemble', (state) => {
        hits.push(`scopeB:${state.tag}`);
        return state;
      });
      loopMainA.ctx.on('prompt/assemble', (state) => {
        hits.push(`loopMainA:${state.tag}`);
        return state;
      });
      loopReflectionA.ctx.on('prompt/assemble', (state) => {
        hits.push(`loopReflectionA:${state.tag}`);
        return state;
      });
      loopMainB.ctx.on('prompt/assemble', (state) => {
        hits.push(`loopMainB:${state.tag}`);
        return state;
      });

      // Dispatch on Entity A's main loop: root + scopeA + loopMainA ONLY
      hits.length = 0;
      await runPipeline(loopMainA.ctx, 'prompt/assemble', { tag: 'A-main' });
      assert.deepEqual(hits, [
        'root:A-main',
        'scopeA:A-main',
        'loopMainA:A-main',
      ]);

      // Dispatch on Entity A's reflection loop: root + scopeA + loopReflectionA ONLY
      hits.length = 0;
      await runPipeline(loopReflectionA.ctx, 'prompt/assemble', { tag: 'A-refl' });
      assert.deepEqual(hits, [
        'root:A-refl',
        'scopeA:A-refl',
        'loopReflectionA:A-refl',
      ]);

      // Dispatch on Entity B's main loop: root + scopeB + loopMainB ONLY (ZERO leak from A!)
      hits.length = 0;
      await runPipeline(loopMainB.ctx, 'prompt/assemble', { tag: 'B-main' });
      assert.deepEqual(hits, [
        'root:B-main',
        'scopeB:B-main',
        'loopMainB:B-main',
      ]);

      // Direct Context.filter verification for entityScope.ctx
      assert.equal(scopeA.ctx[Context.filter](host.rootCtx), true);
      assert.equal(scopeA.ctx[Context.filter](scopeA.ctx), true);
      assert.equal(scopeA.ctx[Context.filter](loopMainA.ctx), true);
      assert.equal(scopeA.ctx[Context.filter](loopReflectionA.ctx), true);
      assert.equal(scopeA.ctx[Context.filter](scopeB.ctx), false);
      assert.equal(scopeA.ctx[Context.filter](loopMainB.ctx), false);

      return 'root/entity/loop 三层过滤命中精确无串扰';
    } finally {
      await host.dispose();
    }
  },
);

// ===========================================================================
// 2. runPipeline vs raw ctx.serial & runSerialVoid error containment
// ===========================================================================

await assertOkAsync(
  '2. runPipeline 跨 3 监听器贯通 state（对比原始 ctx.serial 早退），runSerialVoid 错误隔离全触达',
  async () => {
    const ctx = new Context();

    // First prove raw Cordis ctx.serial bails early when listener #1 returns state
    const rawSerialSeen = [];
    const dRaw1 = ctx.on('agent/pre-turn', (state) => {
      rawSerialSeen.push('raw-1');
      return { ...state, step1: true };
    });
    const dRaw2 = ctx.on('agent/pre-turn', (state) => {
      rawSerialSeen.push('raw-2');
      return { ...state, step2: true };
    });
    const rawResult = await ctx.serial(ctx, 'agent/pre-turn', { count: 0 });
    assert.deepEqual(rawSerialSeen, ['raw-1'], 'raw ctx.serial 应在首个非空返回值早退');
    assert.equal(rawResult.step1, true);
    assert.equal(rawResult.step2, undefined);
    dRaw1();
    dRaw2();

    // Now verify runPipeline threads both in-place mutation AND replaced state across all 3 listeners
    const order = [];
    ctx.on('agent/pre-turn', async (state) => {
      order.push('L1');
      // Replace object completely
      return { ...state, log: [...state.log, 'L1'], value: state.value + 1 };
    });
    ctx.on('agent/pre-turn', (state) => {
      order.push('L2');
      // Mutate in place and return undefined (void)
      state.log.push('L2');
      state.value *= 10;
    });
    ctx.on('agent/pre-turn', async (state) => {
      order.push('L3');
      // Replace again based on L2's mutation
      return { ...state, log: [...state.log, 'L3'], value: state.value + 5 };
    });

    const finalState = await runPipeline(ctx, 'agent/pre-turn', {
      log: [],
      value: 2,
    });
    assert.deepEqual(order, ['L1', 'L2', 'L3']);
    assert.deepEqual(finalState, { log: ['L1', 'L2', 'L3'], value: 35 });

    // Verify runPipeline containErrors: true keeps prior state and runs remaining listeners
    const pipeErrors = [];
    const ctx2 = new Context();
    ctx2.on('step/pre-llm', (s) => ({ ...s, trace: [...s.trace, 'ok1'] }));
    ctx2.on('step/pre-llm', () => {
      throw new Error('bad-pipeline-plugin');
    });
    ctx2.on('step/pre-llm', (s) => ({ ...s, trace: [...s.trace, 'ok3'] }));

    const recovered = await runPipeline(
      ctx2,
      'step/pre-llm',
      { trace: [] },
      { containErrors: true, onError: (err) => pipeErrors.push(err.message) },
    );
    assert.deepEqual(recovered.trace, ['ok1', 'ok3']);
    assert.deepEqual(pipeErrors, ['bad-pipeline-plugin']);

    // Verify runSerialVoid invokes ALL listeners even if one returns truthy AND another throws
    const haltSeen = [];
    const haltErrors = [];
    ctx2.on('kernel/halt', async (reason) => {
      haltSeen.push(`H1:${reason}`);
      return 'truthy-must-not-bail';
    });
    ctx2.on('kernel/halt', async (reason) => {
      haltSeen.push(`H2:${reason}`);
      throw new Error('faulty-halt-listener');
    });
    ctx2.on('kernel/halt', async (reason) => {
      haltSeen.push(`H3:${reason}`);
    });

    await runSerialVoid(ctx2, 'kernel/halt', ['emergency'], {
      containErrors: true,
      onError: (err) => haltErrors.push(err.message),
    });
    assert.deepEqual(haltSeen, ['H1:emergency', 'H2:emergency', 'H3:emergency']);
    assert.deepEqual(haltErrors, ['faulty-halt-listener']);

    // Without containErrors, runSerialVoid rethrows immediately
    let threw = false;
    try {
      await runSerialVoid(ctx2, 'kernel/halt', ['strict']);
    } catch (err) {
      threw = err instanceof Error && err.message === 'faulty-halt-listener';
    }
    assert.equal(threw, true);

    return 'runPipeline 3 段贯通且 runSerialVoid 含异常隔离全部触达';
  },
);

// ===========================================================================
// 3. onAttach backfill + future attach + plugin unload auto-disposal (entities + control + llm)
// ===========================================================================

await assertOkAsync(
  '3. onAttach 补调已有实体与后续新实体，插件卸载自动回收实体注册、自定义循环、RPC 方法与 LLM 协议',
  async () => {
    const targetLog = [];
    const externalTarget = {
      methods: new Map(),
      register(method, handler) {
        this.methods.set(method, handler);
        targetLog.push(`+target:${method}`);
      },
      unregister(method) {
        this.methods.delete(method);
        targetLog.push(`-target:${method}`);
      },
      notify(method, params) {
        targetLog.push(`notify:${method}:${JSON.stringify(params)}`);
      },
    };

    const fakeSecretStore = {
      map: new Map([['secret:test-1', 's3cr3t-val']]),
      resolve(ref) {
        return ref ? this.map.get(ref) ?? null : null;
      },
      has(ref) {
        return ref ? this.map.has(ref) : false;
      },
    };

    const host = createTestHost({
      controlTarget: externalTarget,
      secrets: createDefaultSecretsService(
        fakeSecretStore,
        (ns, ref) => ns === 'demo-plugin' && ref === 'secret:test-1',
      ),
      resolveLlmRoute: (providerId) =>
        providerId === 'stub'
          ? { providerId: 'stub', protocol: 'openai-compatible', available: true }
          : undefined,
    });

    try {
      // Attach entity-1 BEFORE loading the plugin (tests backfill!)
      const scope1 = await host.entities.attachEntity(makeEntityParams('entity-1'));

      const attachedIds = [];
      const disposedIds = [];
      const promptHits = [];
      let injectedAllOk = false;

      const pluginFiber = host.rootCtx.plugin({
        name: 'demo-plugin',
        inject: ['kernel', 'entities', 'control', 'secrets', 'llm'],
        async apply(ctx) {
          assert.equal(ctx.kernel.bootId, 'boot-test-1');
          assert.equal(await ctx.secrets.has('demo-plugin', 'secret:test-1'), true);
          assert.equal(await ctx.secrets.resolve('demo-plugin', 'secret:test-1'), 's3cr3t-val');
          assert.equal(await ctx.secrets.resolve('other-plugin', 'secret:test-1'), null);
          assert.equal(ctx.llm.resolveRoute('stub')?.protocol, 'openai-compatible');
          assert.equal(ctx.llm.listProtocols().includes('openai-compatible'), true);
          assert.equal(ctx.llm.listProtocols().includes('anthropic-messages'), true);
          injectedAllOk = true;

          // Register custom LLM protocol (must auto-unregister on plugin unload)
          ctx.llm.registerProtocol('demo-proto', {
            id: 'demo-proto',
            buildRequest({ baseUrl }) {
              return { url: `${baseUrl}/demo`, headers: {}, payload: '{}' };
            },
            parseResponse() {
              return {
                ok: true,
                result: { text: 'demo', toolCalls: [], stopReason: 'end_turn', usage: null },
              };
            },
          });

          // Register control RPC method (must auto-unregister on plugin unload)
          ctx.control.register('demo.echo', async (params) => ({
            echoed: params['msg'] ?? null,
          }));
          ctx.control.notify('demo.ready', { plugin: 'demo-plugin' });

          // Subscribe onAttach (backfills entity-1 immediately, fires for entity-2 later)
          ctx.entities.onAttach((scope) => {
            attachedIds.push(scope.entityId);
            scope.ctx.on('prompt/assemble', (state) => {
              promptHits.push(`demo:${scope.entityId}`);
              return state;
            });
            scope.loops.register({
              loopId: 'demo-bg',
              loopKind: 'reflection',
              commitMode: 'side-effect-only',
              lane: 'background',
              defaultTaskType: 'idle',
            });
            return () => {
              disposedIds.push(scope.entityId);
            };
          });
        },
      });
      await pluginFiber;

      assert.equal(injectedAllOk, true);
      assert.deepEqual(attachedIds, ['entity-1']);
      assert.ok(scope1.loops.get('demo-bg') !== undefined);
      assert.equal(host.protocolRegistry.has('demo-proto'), true);

      // Duplicate control method registration must be rejected with clear error
      assert.throws(
        () => host.control.register('demo.echo', () => ({})),
        (err) => err?.code === 'CONTROL_METHOD_CONFLICT' && /demo\.echo/.test(err.message),
      );

      // Dispatch control RPC while plugin is active
      assert.deepEqual(await host.control.dispatch('demo.echo', { msg: 'hi' }), {
        echoed: 'hi',
      });
      assert.equal(externalTarget.methods.has('demo.echo'), true);

      // Attach entity-2 AFTER plugin is active (tests forward notification)
      const scope2 = await host.entities.attachEntity(makeEntityParams('entity-2'));
      assert.deepEqual(attachedIds, ['entity-1', 'entity-2']);
      assert.ok(scope2.loops.get('demo-bg') !== undefined);

      // Listeners are active on both entities before unload
      await runPipeline(scope1.loops.main.ctx, 'prompt/assemble', {});
      await runPipeline(scope2.loops.main.ctx, 'prompt/assemble', {});
      assert.deepEqual(promptHits, ['demo:entity-1', 'demo:entity-2']);

      // Unload the plugin!
      await pluginFiber.dispose();

      // Verify ALL plugin registrations were automatically cleaned up:
      // 1) per-entity onAttach disposers ran (in reverse order)
      assert.deepEqual(disposedIds, ['entity-2', 'entity-1']);
      // 2) per-entity custom loops registered by plugin were removed
      assert.equal(scope1.loops.get('demo-bg'), undefined);
      assert.equal(scope2.loops.get('demo-bg'), undefined);
      // 3) per-entity prompt listeners no longer fire
      promptHits.length = 0;
      await runPipeline(scope1.loops.main.ctx, 'prompt/assemble', {});
      await runPipeline(scope2.loops.main.ctx, 'prompt/assemble', {});
      assert.deepEqual(promptHits, []);
      // 4) control RPC method unregistered & returns METHOD_NOT_FOUND
      assert.equal(host.control.has('demo.echo'), false);
      assert.equal(externalTarget.methods.has('demo.echo'), false);
      await assert.rejects(
        () => host.control.dispatch('demo.echo', {}),
        (err) => err?.code === 'METHOD_NOT_FOUND',
      );
      // 5) custom LLM protocol unregistered
      assert.equal(host.protocolRegistry.has('demo-proto'), false);
      // 6) future entity attachment does NOT fire unloaded plugin
      await host.entities.attachEntity(makeEntityParams('entity-3'));
      assert.deepEqual(attachedIds, ['entity-1', 'entity-2']);
      // 7) control method name can be re-registered after unload
      const dRe = host.control.register('demo.echo', () => ({ re: true }));
      assert.deepEqual(await host.control.dispatch('demo.echo', {}), { re: true });
      dRe();
      // Calling disposer twice is safe & idempotent
      dRe();

      // 8) async onAttach listener unloaded mid-flight still invokes its late-returned disposer once
      let releaseAsyncAttach;
      let lateDisposerCalls = 0;
      const asyncPluginFiber = host.rootCtx.plugin({
        name: 'async-attach-plugin',
        inject: ['entities'],
        apply(ctx) {
          ctx.entities.onAttach(async (scope) => {
            if (scope.entityId !== 'entity-1') return;
            await new Promise((r) => {
              releaseAsyncAttach = r;
            });
            return () => {
              lateDisposerCalls += 1;
            };
          });
        },
      });
      await asyncPluginFiber;
      assert.equal(typeof releaseAsyncAttach, 'function');
      const disposeTask = asyncPluginFiber.dispose();
      releaseAsyncAttach();
      await disposeTask;
      assert.equal(lateDisposerCalls, 1);

      return 'onAttach 补调/新挂、异步竞态清理、卸载自动撤销实体副作用+自定义循环+RPC+LLM协议全通过';
    } finally {
      await host.dispose();
    }
  },
);

// ===========================================================================
// 4. scopeA.dispose() cascades in reverse order with zero residual listeners
// ===========================================================================

await assertOkAsync(
  '4. scopeA.dispose() 按逆序级联销毁全部循环与监听器，零残留且不影响实体 B',
  async () => {
    const host = createTestHost();
    try {
      const scopeA = await host.entities.attachEntity(makeEntityParams('entity-a'));
      const scopeB = await host.entities.attachEntity(makeEntityParams('entity-b'));

      const disposalOrder = [];

      scopeA.loops.main.ctx.effect(() => () => {
        disposalOrder.push('main');
      });
      scopeA.ctx.effect(() => () => {
        disposalOrder.push('entity-a-root');
      });

      const loop1 = scopeA.loops.register({
        loopId: 'loop-1',
        loopKind: 'planner',
        commitMode: 'side-effect-only',
        lane: 'background',
        defaultTaskType: 'idle',
      });
      loop1.ctx.effect(() => () => {
        disposalOrder.push('loop-1');
      });

      const loop2 = scopeA.loops.register({
        loopId: 'loop-2',
        loopKind: 'reflection',
        commitMode: 'side-effect-only',
        lane: 'background',
        defaultTaskType: 'idle',
      });
      loop2.ctx.effect(() => () => {
        disposalOrder.push('loop-2');
      });

      assert.deepEqual(
        scopeA.loops.list().map((l) => l.loopId),
        ['main', 'loop-1', 'loop-2'],
      );

      // Register listeners across entity-a, loop-1, loop-2, main, and entity-b
      scopeA.ctx.on('prompt/assemble', () => {});
      scopeA.loops.main.ctx.on('prompt/assemble', () => {});
      loop1.ctx.on('prompt/assemble', () => {});
      loop2.ctx.on('prompt/assemble', () => {});
      scopeB.ctx.on('prompt/assemble', () => {});

      const hooksBefore = host.rootCtx.events._hooks['prompt/assemble'] ?? [];
      assert.equal(hooksBefore.length, 5);

      // Dispose scopeA (twice to also check idempotency)
      await scopeA.dispose();
      await scopeA.dispose();

      // Strict LIFO: loop-2 -> loop-1 -> main -> entity-a-root
      assert.deepEqual(disposalOrder, ['loop-2', 'loop-1', 'main', 'entity-a-root']);
      assert.equal(scopeA.loops.list().length, 0);
      assert.equal(host.entities.get('entity-a'), undefined);

      // Zero residual listeners for entity-a; entity-b listener remains intact
      const hooksAfter = host.rootCtx.events._hooks['prompt/assemble'] ?? [];
      assert.equal(hooksAfter.length, 1);
      assert.equal(getContextEntityId(hooksAfter[0].ctx), 'entity-b');

      // enqueueTrigger on detached entity throws ENTITY_UNAVAILABLE
      await assert.rejects(
        () =>
          host.entities.enqueueTrigger('entity-a', {
            sourceKind: 'ui-user',
            content: 'hello',
          }),
        (err) => err?.code === 'ENTITY_UNAVAILABLE',
      );

      return '逆序销毁顺序 loop-2→loop-1→main→entity-a-root 精确且零残留监听器';
    } finally {
      await host.dispose();
    }
  },
);

// ===========================================================================
// 5. runOnce disposes temporary loopCtx on success AND on executor error
// ===========================================================================

await assertOkAsync(
  '5. runOnce 成功与抛错分支均正确销毁临时 loopCtx（零残留监听器）且主循环委托正常',
  async () => {
    let tempCtxEffectDisposedCount = 0;
    const executedCalls = [];

    const host = createTestHost({
      turnExecutor: async (scope, spec, loopCtx, input) => {
        executedCalls.push({
          entityId: scope.entityId,
          loopId: spec.loopId,
          loopKind: spec.loopKind,
          ctxLoopId: getContextLoopId(loopCtx),
          content: input.content,
        });

        // Register listener & effect on temporary loopCtx during execution
        loopCtx.on('step/pre-llm', (s) => s);
        loopCtx.effect(() => () => {
          tempCtxEffectDisposedCount += 1;
        });

        if (input.content === 'BOOM') {
          throw new Error('executor-exploded');
        }

        return {
          turnId: `turn-${spec.loopId}`,
          eventId: input.eventId ?? 'ev-1',
          loopId: spec.loopId,
          loopKind: spec.loopKind,
          status: 'responded',
          text: `reply:${input.content}`,
          externalSpeeches: [],
          stepsUsed: 1,
        };
      },
    });

    try {
      const scopeA = await host.entities.attachEntity(makeEntityParams('entity-a'));

      // Verify entities.enqueueTrigger delegates to loops.main
      const mainOutcome = await host.entities.enqueueTrigger('entity-a', {
        sourceKind: 'ui-user',
        content: 'hello-main',
      });
      assert.equal(mainOutcome.loopId, 'main');
      assert.equal(mainOutcome.text, 'reply:hello-main');
      assert.equal(executedCalls[0].ctxLoopId, 'main');

      const hooksBaseline = (host.rootCtx.events._hooks['step/pre-llm'] ?? []).length;
      assert.equal(hooksBaseline, 1, 'main loop listener remains until scope dispose');

      // runOnce success path
      const onceOutcome = await scopeA.loops.runOnce(
        {
          loopKind: 'reflection',
          commitMode: 'side-effect-only',
          lane: 'background',
          defaultTaskType: 'idle',
        },
        { sourceKind: 'schedule', content: 'reflect-now' },
      );
      assert.equal(onceOutcome.loopKind, 'reflection');
      assert.equal(onceOutcome.text, 'reply:reflect-now');
      assert.equal(tempCtxEffectDisposedCount, 1);
      assert.equal(
        (host.rootCtx.events._hooks['step/pre-llm'] ?? []).length,
        hooksBaseline,
        '成功路径临时 loopCtx 监听器必须归零',
      );
      assert.equal(scopeA.loops.list().length, 1, 'runOnce 不应把临时循环留在常驻列表');

      // runOnce throwing path
      await assert.rejects(
        () =>
          scopeA.loops.runOnce(
            {
              loopKind: 'reflection',
              commitMode: 'side-effect-only',
              lane: 'background',
              defaultTaskType: 'idle',
            },
            { sourceKind: 'schedule', content: 'BOOM' },
          ),
        /executor-exploded/,
      );
      assert.equal(tempCtxEffectDisposedCount, 2);
      assert.equal(
        (host.rootCtx.events._hooks['step/pre-llm'] ?? []).length,
        hooksBaseline,
        '抛错路径临时 loopCtx 监听器仍必须归零',
      );

      return 'runOnce 成功与异常分支均零残留，enqueueTrigger 正确委派至 main 循环';
    } finally {
      await host.dispose();
    }
  },
);

// ===========================================================================
// 6. CordisHost halt/resume dispatch & deadlock-free teardown with dependent plugins
// ===========================================================================

await assertOkAsync(
  '6. CordisHost dispatchHalt/dispatchResume 错误隔离与跨插件依赖无死锁 dispose',
  async () => {
    const errors = [];
    const host = createTestHost({
      onListenerError: (err, ctxName) => {
        errors.push(`${ctxName}:${err instanceof Error ? err.message : String(err)}`);
      },
    });

    const events = [];
    const scopeA = await host.entities.attachEntity(makeEntityParams('entity-a'));

    // Register dependent plugin BEFORE provider plugin to exercise out-of-order teardown
    const consumerFiber = host.rootCtx.plugin({
      name: 'consumer-plugin',
      inject: ['customDep'],
      apply(ctx) {
        ctx.on('kernel/halt', (reason) => {
          events.push(`consumer:halt:${reason}`);
          throw new Error('consumer-halt-boom');
        });
        ctx.on('kernel/resume', () => {
          events.push('consumer:resume');
        });
      },
    });
    const providerFiber = host.rootCtx.plugin({
      name: 'provider-plugin',
      apply(ctx) {
        ctx.provide('customDep', { ok: true });
      },
    });
    await providerFiber;
    await consumerFiber;

    scopeA.ctx.on('kernel/halt', (reason) => {
      events.push(`scopeA:halt:${reason}`);
    });
    scopeA.ctx.on('kernel/resume', () => {
      events.push('scopeA:resume');
    });

    await host.dispatchHalt('operator-stop');
    assert.deepEqual(events, [
      'consumer:halt:operator-stop',
      'scopeA:halt:operator-stop',
    ]);
    assert.deepEqual(errors, ['kernel/halt:consumer-halt-boom']);

    events.length = 0;
    await host.dispatchResume();
    assert.deepEqual(events, ['consumer:resume', 'scopeA:resume']);

    // Host dispose must complete cleanly without deadlocking on dependent provisions
    await host.dispose();
    await host.dispose(); // idempotent
    assert.equal(host.entities.list().length, 0);

    return 'halt/resume 错误隔离且跨依赖插件 host.dispose() 无死锁完成';
  },
);

summary('L0 Cordis 宿主、三层作用域与事件流水线 (T1.1)');
process.exit(exitCodeForFailures());
