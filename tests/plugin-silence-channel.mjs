/**
 * Unit & integration verification for `@wisp/plugin-silence` (T1.4b, architecture D6).
 *
 * Uses a real `@deepseek-ai/cordis` Context with lightweight mock `tools` and `prompts`
 * services to verify:
 *   1. Standard Cordis plugin exports (`name`, `inject`, `apply`, default export) and
 *      dependency-gated activation.
 *   2. Dynamic `restrict` visibility: hides `stay_silent` when `allowSilence === false`
 *      (`ui-user`) and exposes it when `allowSilence === true` (`observation` / `external` /
 *      `peer` / `schedule`), without hiding unrelated tools.
 *   3. Executing `stay_silent` when `allowSilence === true` calls `exec.concludeTurn({ silent: true })`
 *      and returns `{ ok: true, silent: true, ...(reason ? { reason } : {}) }`.
 *   4. Executing `stay_silent` defensively when `allowSilence === false` refuses to call
 *      `concludeTurn` and rejects with an error.
 *   5. Fiber disposal cleanly unregisters the tool, restrict predicate, and prompt section
 *      (verified with both Cordis Service mocks and plain `ctx.provide` object mocks).
 */

import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { Context, Service } from '@deepseek-ai/cordis';
import { compileSchema, validateValue } from '@wisp/plugin-api';

import { check, eq, exitCodeForFailures, summary } from './lib/harness.mjs';

const testsDir = dirname(fileURLToPath(import.meta.url));
const distBase = process.env.WISP_DIST
  ? process.env.WISP_DIST.startsWith('file://')
    ? fileURLToPath(process.env.WISP_DIST)
    : resolve(process.env.WISP_DIST)
  : resolve(testsDir, '../dist');

const silencePluginUrl = pathToFileURL(
  resolve(distBase, 'builtin-plugins/silence/index.js'),
).href;
const uiChannelPluginUrl = pathToFileURL(
  resolve(distBase, 'builtin-plugins/ui-channel/index.js'),
).href;

const silenceMod = await import(silencePluginUrl);
const uiChannelMod = await import(uiChannelPluginUrl);

function assertOk(label, fn) {
  try {
    fn();
    check(label, true, 'ok');
  } catch (err) {
    check(label, false, err instanceof Error ? err.message : String(err));
  }
}

async function assertOkAsync(label, fn) {
  try {
    await fn();
    check(label, true, 'ok');
  } catch (err) {
    check(label, false, err instanceof Error ? err.message : String(err));
  }
}

// ---------------------------------------------------------------------------
// Lightweight mock services backed by real Cordis Service / plain objects
// ---------------------------------------------------------------------------

function createMockToolState() {
  const tools = new Map();
  const predicates = new Set();
  const guards = new Set();

  return {
    tools,
    predicates,
    guards,
    api: {
      register(tool) {
        tools.set(tool.name, tool);
        return () => {
          if (tools.get(tool.name) === tool) {
            tools.delete(tool.name);
          }
        };
      },
      restrict(predicate) {
        predicates.add(predicate);
        return () => {
          predicates.delete(predicate);
        };
      },
      guard(fn) {
        guards.add(fn);
        return () => {
          guards.delete(fn);
        };
      },
      async listVisible(restrictCtx) {
        const visible = [];
        for (const tool of tools.values()) {
          const loops = tool.loops ?? ['main'];
          if (loops !== 'all' && !loops.includes(restrictCtx.loopKind)) {
            continue;
          }
          let allowed = true;
          for (const pred of predicates) {
            if (!(await pred(tool, restrictCtx))) {
              allowed = false;
              break;
            }
          }
          if (allowed) {
            visible.push(tool);
          }
        }
        return visible;
      },
      get(name) {
        return tools.get(name);
      },
      async executeBatch() {
        return [];
      },
    },
  };
}

function createMockPromptState() {
  const sections = new Set();
  const contextProviders = new Set();

  return {
    sections,
    contextProviders,
    api: {
      section(spec) {
        sections.add(spec);
        return () => {
          sections.delete(spec);
        };
      },
      context(provider) {
        contextProviders.add(provider);
        return () => {
          contextProviders.delete(provider);
        };
      },
      listSections(loopKind = 'main') {
        return [...sections]
          .filter((s) => {
            const loops = s.loops ?? ['main'];
            return loops === 'all' || loops.includes(loopKind);
          })
          .sort((a, b) => a.order - b.order);
      },
      listContextProviders(loopKind = 'main') {
        return [...contextProviders]
          .filter((p) => {
            const loops = p.loops ?? ['main'];
            return loops === 'all' || loops.includes(loopKind);
          })
          .sort((a, b) => a.order - b.order);
      },
    },
  };
}

class MockToolsService extends Service {
  constructor(ctx, state) {
    super(ctx, 'tools');
    this._state = state;
  }

  register(tool) {
    return this.ctx.effect(() => this._state.api.register(tool));
  }

  restrict(predicate) {
    return this.ctx.effect(() => this._state.api.restrict(predicate));
  }

  guard(fn) {
    return this.ctx.effect(() => this._state.api.guard(fn));
  }

  listVisible(restrictCtx) {
    return this._state.api.listVisible(restrictCtx);
  }

  get(name) {
    return this._state.api.get(name);
  }

  executeBatch(calls, execFactory) {
    return this._state.api.executeBatch(calls, execFactory);
  }
}

class MockPromptsService extends Service {
  constructor(ctx, state) {
    super(ctx, 'prompts');
    this._state = state;
  }

  section(spec) {
    return this.ctx.effect(() => this._state.api.section(spec));
  }

  context(provider) {
    return this.ctx.effect(() => this._state.api.context(provider));
  }

  listSections(loopKind) {
    return this._state.api.listSections(loopKind);
  }

  listContextProviders(loopKind) {
    return this._state.api.listContextProviders(loopKind);
  }
}

const DEFAULT_TASK_TYPE = {
  'ui-user': 'user',
  external: 'external',
  observation: 'external',
  peer: 'peer',
  schedule: 'idle',
};

function makeTrigger(sourceKind, allowSilence, overrides = {}) {
  return {
    eventId: `evt-${sourceKind}-${allowSilence ? 'silent-ok' : 'no-silent'}`,
    sourceKind,
    taskType: DEFAULT_TASK_TYPE[sourceKind] ?? 'external',
    sourceActorId: sourceKind === 'ui-user' ? 'user-1' : 'source-1',
    content: `trigger content (${sourceKind})`,
    allowSilence,
    maxStepsPerTurn: sourceKind === 'ui-user' ? 6 : 4,
    rootId: null,
    createdAtMs: 1_700_000_000_000,
    meta: {},
    ...overrides,
  };
}

function makeRestrictCtx(trigger, loopKind = 'main') {
  return {
    scope: { entityId: 'entity-1' },
    loopId: `${loopKind}-1`,
    loopKind,
    trigger,
  };
}

function makeExecCtx(trigger) {
  const concludeCalls = [];
  const deferredNotes = [];
  const externalSpeeches = [];
  const controller = new AbortController();

  const exec = {
    entityId: 'entity-1',
    loopId: 'main-1',
    loopKind: 'main',
    turnId: 'turn-1',
    callId: 'call-1',
    trigger,
    stamp: {
      bootId: 'boot-1',
      entityId: 'entity-1',
      runEpoch: 1,
      controlEpoch: 1,
      configVersion: 1,
      personaFingerprint: 'fp-1',
      session: null,
    },
    signal: controller.signal,
    memory: { ownerBadge: 'entity-1' },
    concludeTurn(options) {
      concludeCalls.push(options ?? {});
    },
    deferContext(note) {
      deferredNotes.push(note);
    },
    recordExternalSpeech(entry) {
      externalSpeeches.push(entry);
    },
  };

  return { exec, concludeCalls, deferredNotes, externalSpeeches };
}

// ===========================================================================
// 1. Standard Cordis plugin export shape
// ===========================================================================

assertOk('导出标准 Cordis 插件结构（named + default）', () => {
  assert.equal(silenceMod.name, 'wisp-plugin-silence');
  assert.deepEqual([...silenceMod.inject], ['tools', 'prompts']);
  assert.equal(typeof silenceMod.apply, 'function');

  assert.ok(silenceMod.default && typeof silenceMod.default === 'object');
  assert.equal(silenceMod.default.name, 'wisp-plugin-silence');
  assert.deepEqual([...silenceMod.default.inject], ['tools', 'prompts']);
  assert.equal(silenceMod.default.apply, silenceMod.apply);
});

// ===========================================================================
// 2. Service-backed Cordis lifecycle, registration, schema & prompt section
// ===========================================================================

const root = new Context();
const toolState = createMockToolState();
const promptState = createMockPromptState();

// Register unrelated tools before loading silence plugin.
const unrelatedReadTool = {
  name: 'recall_memory',
  description: 'Read long-term facts',
  mode: 'read',
  loops: ['main'],
  parameters: { type: 'object', additionalProperties: false },
  async execute() {
    return { facts: [] };
  },
};
const unrelatedChannelTool = {
  name: 'mc_say',
  description: 'Speak in Minecraft chat',
  mode: 'write',
  loops: ['main'],
  parameters: {
    type: 'object',
    properties: { text: { type: 'string' } },
    required: ['text'],
    additionalProperties: false,
  },
  async execute() {
    return { sent: true };
  },
};
toolState.api.register(unrelatedReadTool);
toolState.api.register(unrelatedChannelTool);

// Load plugin BEFORE services exist — Cordis inject must gate activation.
const fiber = root.plugin(silenceMod.default);

await assertOkAsync('未提供 tools/prompts 服务前插件保持等待，不提前注册', async () => {
  await Promise.resolve();
  assert.equal(toolState.tools.has('stay_silent'), false);
  assert.equal(toolState.predicates.size, 0);
  assert.equal(promptState.sections.size, 0);
});

// Provide mock services via real Cordis Service subclasses.
const toolsServiceFiber = root.plugin((ctx) => {
  new MockToolsService(ctx, toolState);
});
const promptsServiceFiber = root.plugin((ctx) => {
  new MockPromptsService(ctx, promptState);
});
await toolsServiceFiber;
await promptsServiceFiber;
await fiber;

assertOk('服务就绪后注册 stay_silent 工具、restrict 谓词与静态提示词段', () => {
  const staySilent = toolState.tools.get('stay_silent');
  assert.ok(staySilent, 'stay_silent tool should be registered');
  assert.equal(staySilent.mode, 'write');
  assert.deepEqual(staySilent.loops, ['main']);
  assert.deepEqual(staySilent.parameters, {
    type: 'object',
    properties: {
      reason: { type: 'string', maxLength: 256 },
    },
    additionalProperties: false,
  });

  // Verify restricted JSON Schema compilation and validation rules.
  const compiled = compileSchema(staySilent.parameters);
  assert.equal(compiled.ok, true, compiled.ok ? '' : compiled.message);
  assert.deepEqual(validateValue(compiled.compiled, {}), []);
  assert.deepEqual(validateValue(compiled.compiled, { reason: 'no reply needed' }), []);
  assert.equal(validateValue(compiled.compiled, { reason: 'x'.repeat(257) }).length, 1);
  assert.equal(validateValue(compiled.compiled, { extra: true }).length, 1);

  assert.equal(toolState.predicates.size, 1);

  const mainSections = promptState.api.listSections('main');
  assert.equal(mainSections.length, 1);
  assert.equal(mainSections[0].name, 'channel-silence-policy');
  assert.equal(mainSections[0].order, 15);
  assert.deepEqual(mainSections[0].loops, ['main']);
  assert.ok(
    typeof mainSections[0].text === 'string' &&
      mainSections[0].text.includes('stay_silent') &&
      mainSections[0].text.includes('第一人称视角') &&
      mainSections[0].text.includes('无需每次额外输出独白'),
    'prompt section should reference stay_silent, first-person thinking, and no forced monologue',
  );
  assert.equal(promptState.api.listSections('reflection').length, 0);
});

// ===========================================================================
// 3. Dynamic visibility via restrict
// ===========================================================================

await assertOkAsync('ui-user (allowSilence=false) 隐藏 stay_silent 且不影响无关工具', async () => {
  const visible = await toolState.api.listVisible(
    makeRestrictCtx(makeTrigger('ui-user', false)),
  );
  const names = visible.map((t) => t.name).sort();
  assert.deepEqual(names, ['mc_say', 'recall_memory']);
});

await assertOkAsync('非 ui-user 但显式 allowSilence=false 时同样隐藏 stay_silent', async () => {
  const visible = await toolState.api.listVisible(
    makeRestrictCtx(makeTrigger('external', false)),
  );
  const names = visible.map((t) => t.name).sort();
  assert.deepEqual(names, ['mc_say', 'recall_memory']);
});

for (const sourceKind of ['observation', 'external', 'peer', 'schedule']) {
  await assertOkAsync(
    `${sourceKind} (allowSilence=true) 暴露 stay_silent 并保留无关工具`,
    async () => {
      const visible = await toolState.api.listVisible(
        makeRestrictCtx(makeTrigger(sourceKind, true)),
      );
      const names = visible.map((t) => t.name).sort();
      assert.deepEqual(names, ['mc_say', 'recall_memory', 'stay_silent']);
    },
  );
}

// ===========================================================================
// 4. Executing stay_silent when allowSilence === true
// ===========================================================================

await assertOkAsync('allowSilence=true 无 reason 时调用 concludeTurn({ silent: true }) 并返回 { ok: true, silent: true }', async () => {
  const staySilent = toolState.tools.get('stay_silent');
  const { exec, concludeCalls } = makeExecCtx(makeTrigger('observation', true));

  const result = await staySilent.execute({}, exec);
  assert.deepEqual(concludeCalls, [{ silent: true }]);
  assert.deepEqual(result, { ok: true, silent: true });
  assert.equal('reason' in result, false);
});

await assertOkAsync('allowSilence=true 带 reason 时透传 reason 并调用 concludeTurn({ silent: true })', async () => {
  const staySilent = toolState.tools.get('stay_silent');
  const { exec, concludeCalls } = makeExecCtx(makeTrigger('external', true));

  const result = await staySilent.execute({ reason: 'ambient chatter' }, exec);
  assert.deepEqual(concludeCalls, [{ silent: true }]);
  assert.deepEqual(result, { ok: true, silent: true, reason: 'ambient chatter' });
});

await assertOkAsync('allowSilence=true 空白 reason 被省略且仍正常静默结束', async () => {
  const staySilent = toolState.tools.get('stay_silent');
  const { exec, concludeCalls } = makeExecCtx(makeTrigger('schedule', true));

  const result = await staySilent.execute({ reason: '   ' }, exec);
  assert.deepEqual(concludeCalls, [{ silent: true }]);
  assert.deepEqual(result, { ok: true, silent: true });
  assert.equal('reason' in result, false);
});

// ===========================================================================
// 5. Defensive guard when allowSilence === false
// ===========================================================================

await assertOkAsync('allowSilence=false (ui-user) 防御性拒绝执行且不调用 concludeTurn', async () => {
  const staySilent = toolState.tools.get('stay_silent');
  const { exec, concludeCalls } = makeExecCtx(makeTrigger('ui-user', false));

  await assert.rejects(
    () => staySilent.execute({ reason: 'trying to ignore user' }, exec),
    /allowSilence/i,
  );
  assert.equal(concludeCalls.length, 0);
});

await assertOkAsync('allowSilence=false (peer) 同样拒绝执行且不调用 concludeTurn', async () => {
  const staySilent = toolState.tools.get('stay_silent');
  const { exec, concludeCalls } = makeExecCtx(makeTrigger('peer', false));

  await assert.rejects(() => staySilent.execute({}, exec), /allowSilence/i);
  assert.equal(concludeCalls.length, 0);
});

// ===========================================================================
// 6. Fiber disposal cleanup (Cordis Service + plain ctx.provide)
// ===========================================================================

await assertOkAsync('Fiber dispose 干净注销工具、restrict 谓词与 prompt section，保留无关工具', async () => {
  await fiber.dispose();

  assert.equal(toolState.tools.has('stay_silent'), false);
  assert.equal(toolState.tools.has('recall_memory'), true);
  assert.equal(toolState.tools.has('mc_say'), true);
  assert.equal(toolState.predicates.size, 0);
  assert.equal(promptState.sections.size, 0);
});

await toolsServiceFiber.dispose();
await promptsServiceFiber.dispose();

await assertOkAsync('纯对象 mock（ctx.provide，无 Service 内部 effect）在 fiber dispose 后同样彻底清理', async () => {
  const plainRoot = new Context();
  const plainTools = createMockToolState();
  const plainPrompts = createMockPromptState();

  plainRoot.provide('tools', plainTools.api);
  plainRoot.provide('prompts', plainPrompts.api);

  const plainFiber = plainRoot.plugin(silenceMod);
  await plainFiber;

  eq('纯对象 mock 加载后注册 1 个工具', plainTools.tools.size, 1);
  eq('纯对象 mock 加载后注册 1 个 restrict', plainTools.predicates.size, 1);
  eq('纯对象 mock 加载后注册 1 个 section', plainPrompts.sections.size, 1);

  await plainFiber.dispose();

  eq('纯对象 mock dispose 后工具归零', plainTools.tools.size, 0);
  eq('纯对象 mock dispose 后 restrict 归零', plainTools.predicates.size, 0);
  eq('纯对象 mock dispose 后 section 归零', plainPrompts.sections.size, 0);
});

// ===========================================================================
// 7. @wisp/plugin-ui-channel (`ui_say`) unit & contract checks
// ===========================================================================

await assertOkAsync('内置 @wisp/plugin-ui-channel：导出契约、loops=main、参数校验与 concludeTurn 行为', async () => {
  assert.equal(uiChannelMod.name, 'wisp-plugin-ui-channel');
  assert.deepEqual([...uiChannelMod.inject], ['tools']);
  assert.equal(uiChannelMod.UI_SPEECH_CHANNEL, 'ui');
  assert.equal(uiChannelMod.UI_SAY_TOOL_NAME, 'ui_say');
  assert.equal(typeof uiChannelMod.apply, 'function');

  const uiRoot = new Context();
  const uiTools = createMockToolState();
  uiRoot.provide('tools', uiTools.api);
  const uiFiber = uiRoot.plugin(uiChannelMod.default);
  await uiFiber;

  const uiSay = uiTools.tools.get('ui_say');
  assert.ok(uiSay, 'ui_say tool must be registered');
  assert.equal(uiSay.mode, 'write');
  assert.deepEqual(uiSay.loops, ['main']);

  // Schema checks
  const compiled = compileSchema(uiSay.parameters);
  assert.equal(compiled.ok, true, compiled.ok ? '' : compiled.message);
  assert.deepEqual(validateValue(compiled.compiled, { text: '你好' }), []);
  assert.deepEqual(validateValue(compiled.compiled, { text: '你好', continueTurn: true }), []);
  assert.equal(validateValue(compiled.compiled, {}).length, 1);
  assert.equal(validateValue(compiled.compiled, { text: '' }).length, 1);
  assert.equal(validateValue(compiled.compiled, { text: '你好', extra: 1 }).length, 1);

  // Runtime validation: empty / whitespace / >4096 code points rejected without side effects
  {
    const { exec, concludeCalls, externalSpeeches } = makeExecCtx(makeTrigger('ui-user', false));
    await assert.rejects(() => uiSay.execute({ text: '   \n\t ' }, exec), /不能为空/);
    assert.equal(externalSpeeches.length, 0);
    assert.equal(concludeCalls.length, 0);
  }
  {
    const { exec, concludeCalls, externalSpeeches } = makeExecCtx(makeTrigger('ui-user', false));
    await assert.rejects(() => uiSay.execute({ text: '啊'.repeat(4097) }, exec), /4096/);
    assert.equal(externalSpeeches.length, 0);
    assert.equal(concludeCalls.length, 0);
  }
  {
    const { exec, concludeCalls, externalSpeeches } = makeExecCtx(makeTrigger('ui-user', false));
    await assert.rejects(() => uiSay.execute({ text: '\x00\x1b \n\t' }, exec), /不能为空/);
    assert.equal(externalSpeeches.length, 0);
    assert.equal(concludeCalls.length, 0);
  }
  {
    const { exec, concludeCalls, externalSpeeches } = makeExecCtx(makeTrigger('ui-user', false));
    const res = await uiSay.execute({ text: '第一行\x00\n第二行\x1b[31m!' }, exec);
    assert.deepEqual(res, { sent: true, channel: 'ui' });
    assert.deepEqual(externalSpeeches, [{ channel: 'ui', text: '第一行\n第二行[31m!' }]);
    assert.deepEqual(concludeCalls, [{}]);
  }

  // Default behavior: records speech on channel 'ui' AND calls concludeTurn()
  {
    const { exec, concludeCalls, externalSpeeches } = makeExecCtx(makeTrigger('ui-user', false));
    const res = await uiSay.execute({ text: '早上好！' }, exec);
    assert.deepEqual(res, { sent: true, channel: 'ui' });
    assert.deepEqual(externalSpeeches, [{ channel: 'ui', text: '早上好！' }]);
    assert.deepEqual(concludeCalls, [{}]);
  }

  // continueTurn: true skips concludeTurn()
  {
    const { exec, concludeCalls, externalSpeeches } = makeExecCtx(makeTrigger('ui-user', false));
    const res = await uiSay.execute({ text: '我先去查看一下。', continueTurn: true }, exec);
    assert.deepEqual(res, { sent: true, channel: 'ui', continuing: true });
    assert.deepEqual(externalSpeeches, [{ channel: 'ui', text: '我先去查看一下。' }]);
    assert.equal(concludeCalls.length, 0);
  }

  // Available in reflection? No, restricted to ['main'].
  const mainVisible = await uiTools.api.listVisible(makeRestrictCtx(makeTrigger('external', true), 'main'));
  assert.equal(mainVisible.some((t) => t.name === 'ui_say'), true);
  const reflVisible = await uiTools.api.listVisible(makeRestrictCtx(makeTrigger('schedule', true), 'reflection'));
  assert.equal(reflVisible.some((t) => t.name === 'ui_say'), false);

  await uiFiber.dispose();
  assert.equal(uiTools.tools.has('ui_say'), false);
});

summary('plugin-silence-channel (T1.4b)');
process.exit(exitCodeForFailures());
