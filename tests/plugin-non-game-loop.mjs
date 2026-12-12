/**
 * Verification suite for T3.2: Standalone non-game multi-loop Cordis plugin
 * (`examples/wisp-plugin-reflection`).
 *
 * Proves that a non-game plugin with ZERO kernel edits and ZERO `@wisp/play-api`
 * dependency dynamically loads into real `CordisHost` + `ToolRegistryService` +
 * `PromptRegistryService`, contributes loop-isolated sections & tools, runs an
 * independent background `'reflection'` loop on `'main'` responded commits,
 * isolates per-entity state, avoids recursion, contains errors, and cleans up
 * completely on entity detach and plugin fiber unload.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { check, exitCodeForFailures, summary } from './lib/harness.mjs';

const testDir = fileURLToPath(new URL('.', import.meta.url));
const repoRoot = resolve(testDir, '..');
const pluginDir = join(repoRoot, 'examples', 'wisp-plugin-reflection');
const pluginSrcPath = join(pluginDir, 'src', 'index.ts');
const pluginPkgPath = join(pluginDir, 'package.json');
const pluginTsconfigPath = join(pluginDir, 'tsconfig.json');
const pluginDistEntry = join(pluginDir, 'dist', 'index.js');

const distDir = process.env['WISP_DIST']
  ? isAbsolute(process.env['WISP_DIST'])
    ? process.env['WISP_DIST']
    : resolve(testDir, process.env['WISP_DIST'])
  : resolve(testDir, '../dist');

async function test(label, fn) {
  try {
    const detail = await fn();
    check(label, true, typeof detail === 'string' && detail !== '' ? detail : 'ok');
  } catch (err) {
    check(label, false, err instanceof Error ? err.stack ?? err.message : String(err));
  }
}

// ---------------------------------------------------------------------------
// 1. Build standalone example plugin via TypeScript compiler
// ---------------------------------------------------------------------------
await test('1. 独立编译 examples/wisp-plugin-reflection (tsc -p)', async () => {
  const tscBin = join(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc');
  execFileSync(process.execPath, [tscBin, '-p', pluginTsconfigPath], {
    cwd: repoRoot,
    stdio: 'pipe',
  });
  return 'tsc exit 0';
});

// ---------------------------------------------------------------------------
// 2. Boundary & metadata assertions (ZERO @wisp/play-api / ZERO kernel internal imports)
// ---------------------------------------------------------------------------
await test('2. 边界断言：零 @wisp/play-api 与零内核内部路径依赖，且源码 <= 180 行', async () => {
  const src = await readFile(pluginSrcPath, 'utf8');
  const pkg = JSON.parse(await readFile(pluginPkgPath, 'utf8'));

  assert.equal(src.includes('@wisp/play-api'), false, 'src/index.ts must not reference @wisp/play-api');
  assert.equal(/from\s+['"][^'"]*src\//.test(src), false, 'src/index.ts must not import wisp/wisp/src/*');
  assert.equal(/from\s+['"]\.\.\//.test(src), false, 'src/index.ts must not use parent relative imports');
  assert.equal(src.includes('wisp/wisp/src'), false, 'src/index.ts must not reference wisp/wisp/src');

  // Verify only @deepseek-ai/cordis and @wisp/plugin-api are imported
  const specifiers = [...src.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);
  assert.deepEqual(
    specifiers.sort(),
    ['@deepseek-ai/cordis', '@wisp/plugin-api'],
    `Unexpected imports: ${JSON.stringify(specifiers)}`,
  );

  const lineCount = src.trimEnd().split(/\r?\n/).length;
  assert.ok(lineCount <= 180, `src/index.ts has ${lineCount} lines (limit: 180)`);

  // Verify package.json contract
  assert.equal(pkg.name, '@wisp/plugin-reflection');
  assert.equal(pkg.version, '0.2.0');
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.engines?.wisp, '^0.2.0');
  assert.equal(pkg.peerDependencies?.['@wisp/play-api'], undefined);
  assert.ok(pkg.peerDependencies?.['@deepseek-ai/cordis']);
  assert.ok(pkg.peerDependencies?.['@wisp/plugin-api']);
  assert.equal(pkg.wisp?.pluginId, 'wisp-plugin-reflection');
  assert.equal(pkg.wisp?.category, 'cognition');

  return `imports=[${specifiers.join(', ')}], lines=${lineCount}`;
});

// ---------------------------------------------------------------------------
// Load REAL L0/L1 runtime modules and compiled plugin dynamically
// ---------------------------------------------------------------------------
const corePluginMod = await import(pathToFileURL(join(distDir, 'core-plugin', 'index.js')).href);
const toolRegistryMod = await import(pathToFileURL(join(distDir, 'loop', 'tool-registry.js')).href);
const promptRegistryMod = await import(pathToFileURL(join(distDir, 'loop', 'prompt-registry.js')).href);
const gateMod = await import(pathToFileURL(join(distDir, 'kernel', 'gate.js')).href);
const clockMod = await import(pathToFileURL(join(distDir, 'kernel', 'clock.js')).href);
const pluginMod = await import(pathToFileURL(pluginDistEntry).href);

const { CordisHost, runSerialVoid } = corePluginMod;
const { ToolRegistryService } = toolRegistryMod;
const { PromptRegistryService } = promptRegistryMod;
const { Gate } = gateMod;
const { ManualClock } = clockMod;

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

function makeEntityParams(entityId) {
  return {
    entityId,
    memory: makeFakeMemory(entityId),
    persona: {
      files: {
        'IDENTITY.md': `Identity of ${entityId}`,
        'CONDUCT.md': 'Be clear.',
        'SPEECH_STYLE.md': 'Concise.',
        'RELATIONSHIPS.md': '',
      },
      fingerprint: `fp-${entityId}`,
      bytes: {
        'IDENTITY.md': 20,
        'CONDUCT.md': 9,
        'SPEECH_STYLE.md': 8,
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
    },
  };
}

function makeTrigger(overrides = {}) {
  return {
    eventId: overrides.eventId ?? 'ev-1',
    sourceKind: overrides.sourceKind ?? 'ui-user',
    taskType: overrides.taskType ?? 'user',
    sourceActorId: overrides.sourceActorId === undefined ? 'user-1' : overrides.sourceActorId,
    content: overrides.content ?? '今天学了 Cordis 插件架构',
    allowSilence: overrides.allowSilence ?? false,
    maxStepsPerTurn: overrides.maxStepsPerTurn ?? 6,
    rootId: null,
    createdAtMs: overrides.createdAtMs ?? 1_700_000_000_000,
    meta: overrides.meta ?? {},
  };
}

function makeStamp(entityId) {
  return {
    bootId: 'boot-t32',
    entityId,
    runEpoch: 1,
    controlEpoch: 1,
    configVersion: 1,
    personaFingerprint: `fp-${entityId}`,
    session: null,
  };
}

function makeToolExec(scope, { loopId, loopKind, turnId, callId, trigger }) {
  return {
    entityId: scope.entityId,
    loopId,
    loopKind,
    turnId,
    callId,
    trigger,
    stamp: makeStamp(scope.entityId),
    signal: new AbortController().signal,
    memory: scope.memory,
    concludeTurn() {},
    deferContext() {},
    recordExternalSpeech() {},
  };
}

function createRuntimeHarness(turnExecutor) {
  const gate = new Gate();
  gate.setPhase('running');
  const clock = new ManualClock(1_700_000_000_000);
  const host = new CordisHost({
    kernel: {
      bootId: 'boot-t32',
      dataDir: '/tmp/wisp-t32',
      gate,
      clock,
      version: '0.2.0',
    },
    turnExecutor,
  });
  const toolRegistry = new ToolRegistryService(host.rootCtx);
  const promptRegistry = new PromptRegistryService(host.rootCtx);
  return { host, toolRegistry, promptRegistry };
}

// ---------------------------------------------------------------------------
// 3. Dynamic load + loop-isolated prompt sections & tools (zero cross-loop leakage)
// ---------------------------------------------------------------------------
await test('3. 静态段与工具按 loopKind 严格隔离（main vs reflection 零串台）', async () => {
  assert.equal(pluginMod.name, 'wisp-plugin-reflection');
  assert.deepEqual([...pluginMod.inject], ['entities', 'prompts', 'tools']);
  assert.equal(typeof pluginMod.apply, 'function');
  assert.equal(pluginMod.default?.name, 'wisp-plugin-reflection');
  assert.equal(pluginMod.default?.apply, pluginMod.apply);

  const { host, toolRegistry, promptRegistry } = createRuntimeHarness();
  try {
    await host.rootCtx.plugin(pluginMod.default);
    const scopeA = await host.entities.attachEntity(makeEntityParams('entity-a'));

    // Prompt sections: reflection-guide ONLY in main; reflection-system ONLY in reflection
    const mainSections = promptRegistry.listSections('main', scopeA.loops.main.ctx);
    const reflSections = promptRegistry.listSections('reflection', scopeA.ctx);

    assert.deepEqual(
      mainSections.map((s) => s.name),
      ['reflection-guide'],
    );
    assert.equal(mainSections[0].order, 40);

    assert.deepEqual(
      reflSections.map((s) => s.name),
      ['reflection-system'],
    );
    assert.equal(reflSections[0].order, 10);

    // Tools: inspect_reflection_notes ONLY in main; save_reflection_note ONLY in reflection
    const mainTrigger = makeTrigger();
    const reflTrigger = makeTrigger({
      eventId: 'ev-refl',
      sourceKind: 'schedule',
      taskType: 'external',
      allowSilence: true,
    });

    const mainTools = await toolRegistry.listVisible({
      scope: scopeA,
      loopId: 'main',
      loopKind: 'main',
      trigger: mainTrigger,
    });
    assert.deepEqual(
      mainTools.map((t) => ({ name: t.name, mode: t.mode })),
      [{ name: 'inspect_reflection_notes', mode: 'read' }],
    );

    const reflTools = await toolRegistry.listVisible({
      scope: scopeA,
      loopId: 'reflection:once:1',
      loopKind: 'reflection',
      trigger: reflTrigger,
    });
    assert.deepEqual(
      reflTools.map((t) => ({ name: t.name, mode: t.mode })),
      [{ name: 'save_reflection_note', mode: 'write' }],
    );

    // Cross-loop direct execution must be rejected by ToolPipeline stage 1
    const leakToMain = await toolRegistry.executeBatch(
      [{ callId: 'c-leak-1', name: 'save_reflection_note', arguments: { summary: 'should fail' } }],
      (call) =>
        makeToolExec(scopeA, {
          loopId: 'main',
          loopKind: 'main',
          turnId: 't-main-1',
          callId: call.callId,
          trigger: mainTrigger,
        }),
      scopeA.loops.main.ctx,
    );
    assert.equal(leakToMain[0].isError, true);

    const leakToRefl = await toolRegistry.executeBatch(
      [{ callId: 'c-leak-2', name: 'inspect_reflection_notes', arguments: {} }],
      (call) =>
        makeToolExec(scopeA, {
          loopId: 'reflection:once:1',
          loopKind: 'reflection',
          turnId: 't-refl-1',
          callId: call.callId,
          trigger: reflTrigger,
        }),
      scopeA.ctx,
    );
    assert.equal(leakToRefl[0].isError, true);

    return 'sections & tools strictly loop-isolated';
  } finally {
    await host.dispose();
  }
});

// ---------------------------------------------------------------------------
// 4. turn/post-commit drives background reflection runOnce + per-entity note isolation
// ---------------------------------------------------------------------------
await test('4. turn/post-commit 驱动独立 reflection 后台循环并严格隔离实体 A / B 笔记', async () => {
  const runs = [];
  let toolRegistryRef = null;
  let controller = null;

  const turnExecutor = async (scope, spec, loopCtx, input) => {
    runs.push({ entityId: scope.entityId, spec, input });

    const trigger = makeTrigger({
      eventId: input.eventId ?? `refl-ev-${runs.length}`,
      sourceKind: input.sourceKind,
      taskType: spec.defaultTaskType,
      sourceActorId: input.sourceActorId ?? null,
      content: input.content,
      allowSilence: input.allowSilence ?? true,
      maxStepsPerTurn: spec.maxStepsPerTurn ?? 2,
      meta: input.meta ?? {},
    });

    // Verify only reflection tools are visible inside this temporary runOnce loopCtx
    const visible = await toolRegistryRef.listVisible({
      scope,
      loopId: spec.loopId,
      loopKind: spec.loopKind,
      trigger,
    });
    assert.deepEqual(
      visible.map((t) => t.name),
      ['save_reflection_note'],
    );

    // Execute save_reflection_note via REAL ToolRegistryService 6-stage pipeline
    const batch = await toolRegistryRef.executeBatch(
      [
        {
          callId: `call-save-${runs.length}`,
          name: 'save_reflection_note',
          arguments: {
            summary: `复盘要点(${scope.entityId}): 掌握了非游戏多循环插件模式`,
            tag: 'architecture',
          },
        },
      ],
      (call) =>
        makeToolExec(scope, {
          loopId: spec.loopId,
          loopKind: spec.loopKind,
          turnId: `turn-refl-${runs.length}`,
          callId: call.callId,
          trigger,
        }),
      loopCtx,
    );
    assert.equal(batch.length, 1);
    assert.equal(batch[0].isError, false, `save_reflection_note failed: ${batch[0].content}`);

    const outcome = {
      turnId: `turn-refl-${runs.length}`,
      eventId: trigger.eventId,
      loopId: spec.loopId,
      loopKind: spec.loopKind,
      status: 'silent',
      text: null,
      externalSpeeches: [],
      stepsUsed: 1,
    };

    // Emit turn/post-commit for the reflection turn itself — must NEVER recurse!
    await runSerialVoid(loopCtx, 'turn/post-commit', [
      {
        entityId: scope.entityId,
        loopId: spec.loopId,
        loopKind: spec.loopKind,
        turnId: outcome.turnId,
        eventId: outcome.eventId,
        trigger,
        outcome,
        committedAtMs: 1_700_000_001_000,
      },
    ]);

    return outcome;
  };

  const { host, toolRegistry } = createRuntimeHarness(turnExecutor);
  toolRegistryRef = toolRegistry;

  try {
    await host.rootCtx.plugin(pluginMod.default, {
      onReady(ctrl) {
        controller = ctrl;
      },
    });
    assert.ok(controller !== null, 'onReady controller must be provided');

    const scopeA = await host.entities.attachEntity(makeEntityParams('entity-a'));
    const scopeB = await host.entities.attachEntity(makeEntityParams('entity-b'));

    const mainTriggerA = makeTrigger({
      eventId: 'ev-main-a-1',
      content: '帮我总结一下微内核插件机制',
    });

    await runSerialVoid(scopeA.loops.main.ctx, 'turn/post-commit', [
      {
        entityId: 'entity-a',
        loopId: 'main',
        loopKind: 'main',
        turnId: 'turn-main-a-1',
        eventId: mainTriggerA.eventId,
        trigger: mainTriggerA,
        outcome: {
          turnId: 'turn-main-a-1',
          eventId: mainTriggerA.eventId,
          loopId: 'main',
          loopKind: 'main',
          status: 'responded',
          text: '微内核通过三层上下文隔离不同循环。',
          externalSpeeches: [],
          stepsUsed: 1,
        },
        committedAtMs: 1_700_000_000_500,
      },
    ]);

    // Deterministically await background reflection completion
    await controller.awaitIdle();
    await pluginMod.awaitIdle();

    assert.equal(runs.length, 1, 'Expected exactly 1 background reflection run');
    assert.equal(runs[0].entityId, 'entity-a');
    assert.equal(runs[0].spec.loopKind, 'reflection');
    assert.equal(runs[0].spec.commitMode, 'side-effect-only');
    assert.equal(runs[0].spec.lane, 'background');
    assert.equal(runs[0].spec.defaultTaskType, 'external');
    assert.equal(runs[0].spec.maxStepsPerTurn, 2);
    assert.equal(runs[0].spec.includePersona, false);
    assert.equal(runs[0].spec.includeRecentChat, false);
    assert.deepEqual([...runs[0].spec.allowedTools], ['save_reflection_note']);
    assert.equal(runs[0].input.sourceKind, 'schedule');
    assert.equal(runs[0].input.allowSilence, true);
    assert.ok(runs[0].input.content.includes('微内核通过三层上下文隔离不同循环'));

    // Entity A reads its own saved note via inspect_reflection_notes in main loop
    const inspectA = await toolRegistry.executeBatch(
      [{ callId: 'call-inspect-a', name: 'inspect_reflection_notes', arguments: {} }],
      (call) =>
        makeToolExec(scopeA, {
          loopId: 'main',
          loopKind: 'main',
          turnId: 'turn-main-a-2',
          callId: call.callId,
          trigger: mainTriggerA,
        }),
      scopeA.loops.main.ctx,
    );
    assert.equal(inspectA[0].isError, false);
    const parsedA = JSON.parse(inspectA[0].content);
    assert.equal(parsedA.entityId, 'entity-a');
    assert.equal(parsedA.count, 1);
    assert.equal(parsedA.notes[0].summary, '复盘要点(entity-a): 掌握了非游戏多循环插件模式');
    assert.equal(parsedA.notes[0].tag, 'architecture');
    assert.equal(parsedA.notes[0].sourceTurnId, 'turn-main-a-1');

    // Entity B reads inspect_reflection_notes -> MUST be empty (zero cross-entity leak!)
    const inspectB = await toolRegistry.executeBatch(
      [{ callId: 'call-inspect-b', name: 'inspect_reflection_notes', arguments: {} }],
      (call) =>
        makeToolExec(scopeB, {
          loopId: 'main',
          loopKind: 'main',
          turnId: 'turn-main-b-1',
          callId: call.callId,
          trigger: makeTrigger({ eventId: 'ev-main-b-1' }),
        }),
      scopeB.loops.main.ctx,
    );
    assert.equal(inspectB[0].isError, false);
    const parsedB = JSON.parse(inspectB[0].content);
    assert.equal(parsedB.entityId, 'entity-b');
    assert.equal(parsedB.count, 0);
    assert.deepEqual(parsedB.notes, []);

    // Entity detach must clean up per-entity notes
    await host.entities.detachEntity('entity-a');
    const scopeAReattached = await host.entities.attachEntity(makeEntityParams('entity-a'));
    const inspectAAfterDetach = await toolRegistry.executeBatch(
      [{ callId: 'call-inspect-a-2', name: 'inspect_reflection_notes', arguments: {} }],
      (call) =>
        makeToolExec(scopeAReattached, {
          loopId: 'main',
          loopKind: 'main',
          turnId: 'turn-main-a-3',
          callId: call.callId,
          trigger: mainTriggerA,
        }),
      scopeAReattached.loops.main.ctx,
    );
    const parsedAAfterDetach = JSON.parse(inspectAAfterDetach[0].content);
    assert.equal(parsedAAfterDetach.count, 0, 'Entity detach must clear per-entity reflection notes');

    return 'entity-a saved 1 note, entity-b saw 0 notes, detach cleared state';
  } finally {
    await host.dispose();
  }
});

// ---------------------------------------------------------------------------
// 5. Non-recursion on 'reflection' commits, non-responded filtering & error containment
// ---------------------------------------------------------------------------
await test('5. reflection 回合不递归触发、非 responded 忽略、且后台异常不波及主回合', async () => {
  let runCount = 0;
  let shouldFail = false;
  const capturedErrors = [];
  let controller = null;

  const turnExecutor = async (scope, spec) => {
    runCount += 1;
    if (shouldFail) {
      throw new Error('simulated reflection llm outage');
    }
    return {
      turnId: `refl-${runCount}`,
      eventId: `ev-${runCount}`,
      loopId: spec.loopId,
      loopKind: spec.loopKind,
      status: 'silent',
      text: null,
      externalSpeeches: [],
      stepsUsed: 1,
    };
  };

  const { host } = createRuntimeHarness(turnExecutor);
  try {
    await host.rootCtx.plugin(pluginMod.default, {
      onReady(ctrl) {
        controller = ctrl;
      },
      onReflectionError(entityId, err) {
        capturedErrors.push({ entityId, message: err instanceof Error ? err.message : String(err) });
      },
    });

    const scopeA = await host.entities.attachEntity(makeEntityParams('entity-a'));
    const trig = makeTrigger();

    // (a) loopKind === 'reflection' even with status === 'responded' -> MUST NOT trigger
    await runSerialVoid(scopeA.ctx, 'turn/post-commit', [
      {
        entityId: 'entity-a',
        loopId: 'reflection:once:99',
        loopKind: 'reflection',
        turnId: 't-refl-responded',
        eventId: 'ev-r1',
        trigger: trig,
        outcome: {
          turnId: 't-refl-responded',
          eventId: 'ev-r1',
          loopId: 'reflection:once:99',
          loopKind: 'reflection',
          status: 'responded',
          text: 'self reflection',
          externalSpeeches: [],
          stepsUsed: 1,
        },
        committedAtMs: 1_700_000_002_000,
      },
    ]);

    // (b) loopKind === 'main' with non-responded statuses -> MUST NOT trigger
    for (const status of ['silent', 'skipped', 'halted', 'failed']) {
      await runSerialVoid(scopeA.loops.main.ctx, 'turn/post-commit', [
        {
          entityId: 'entity-a',
          loopId: 'main',
          loopKind: 'main',
          turnId: `t-main-${status}`,
          eventId: `ev-${status}`,
          trigger: trig,
          outcome: {
            turnId: `t-main-${status}`,
            eventId: `ev-${status}`,
            loopId: 'main',
            loopKind: 'main',
            status,
            text: null,
            externalSpeeches: [],
            stepsUsed: 0,
          },
          committedAtMs: 1_700_000_003_000,
        },
      ]);
    }

    await controller.awaitIdle();
    assert.equal(runCount, 0, 'Non-main and non-responded commits must not schedule reflection');

    // (c) Error containment: failing background reflection must not throw into main post-commit
    shouldFail = true;
    await runSerialVoid(scopeA.loops.main.ctx, 'turn/post-commit', [
      {
        entityId: 'entity-a',
        loopId: 'main',
        loopKind: 'main',
        turnId: 't-main-err',
        eventId: 'ev-main-err',
        trigger: trig,
        outcome: {
          turnId: 't-main-err',
          eventId: 'ev-main-err',
          loopId: 'main',
          loopKind: 'main',
          status: 'responded',
          text: '主循环正常完成',
          externalSpeeches: [],
          stepsUsed: 1,
        },
        committedAtMs: 1_700_000_004_000,
      },
    ]);

    await controller.awaitIdle();
    assert.equal(runCount, 1);
    assert.deepEqual(capturedErrors, [
      { entityId: 'entity-a', message: 'simulated reflection llm outage' },
    ]);

    return 'non-recursion & error containment verified';
  } finally {
    await host.dispose();
  }
});

// ---------------------------------------------------------------------------
// 6. Unloading plugin Cordis fiber cleanly removes all tools, sections, and hooks
// ---------------------------------------------------------------------------
await test('6. 卸载插件 Cordis Fiber 后所有工具、静态段与钩子彻底注销（零残留）', async () => {
  let runCount = 0;
  let controller = null;

  const { host, toolRegistry, promptRegistry } = createRuntimeHarness(async (scope, spec) => {
    runCount += 1;
    return {
      turnId: `refl-${runCount}`,
      eventId: `ev-${runCount}`,
      loopId: spec.loopId,
      loopKind: spec.loopKind,
      status: 'silent',
      text: null,
      externalSpeeches: [],
      stepsUsed: 1,
    };
  });

  try {
    const scopeA = await host.entities.attachEntity(makeEntityParams('entity-a'));
    const pluginFiber = host.rootCtx.plugin(pluginMod.default, {
      onReady(ctrl) {
        controller = ctrl;
      },
    });
    await pluginFiber;

    // Confirm active before unload
    assert.equal(promptRegistry.listSections('main', scopeA.ctx).length, 1);
    assert.equal(promptRegistry.listSections('reflection', scopeA.ctx).length, 1);
    assert.ok(toolRegistry.get('inspect_reflection_notes', scopeA.ctx));
    assert.ok(toolRegistry.get('save_reflection_note', scopeA.ctx));

    // Unload plugin fiber
    await pluginFiber.dispose();

    // All sections must be gone
    assert.deepEqual(promptRegistry.listSections('main', scopeA.ctx), []);
    assert.deepEqual(promptRegistry.listSections('reflection', scopeA.ctx), []);

    // All tools must be gone
    assert.equal(toolRegistry.get('inspect_reflection_notes', scopeA.ctx), undefined);
    assert.equal(toolRegistry.get('save_reflection_note', scopeA.ctx), undefined);

    const mainTrigger = makeTrigger();
    assert.deepEqual(
      await toolRegistry.listVisible({
        scope: scopeA,
        loopId: 'main',
        loopKind: 'main',
        trigger: mainTrigger,
      }),
      [],
    );
    assert.deepEqual(
      await toolRegistry.listVisible({
        scope: scopeA,
        loopId: 'reflection:once:1',
        loopKind: 'reflection',
        trigger: makeTrigger({ sourceKind: 'schedule', allowSilence: true }),
      }),
      [],
    );

    // Emitting turn/post-commit after unload MUST NOT trigger reflection
    await runSerialVoid(scopeA.loops.main.ctx, 'turn/post-commit', [
      {
        entityId: 'entity-a',
        loopId: 'main',
        loopKind: 'main',
        turnId: 't-after-unload',
        eventId: 'ev-after-unload',
        trigger: mainTrigger,
        outcome: {
          turnId: 't-after-unload',
          eventId: 'ev-after-unload',
          loopId: 'main',
          loopKind: 'main',
          status: 'responded',
          text: '卸载后的主循环回复',
          externalSpeeches: [],
          stepsUsed: 1,
        },
        committedAtMs: 1_700_000_005_000,
      },
    ]);

    await controller.awaitIdle();
    assert.equal(runCount, 0, 'Unloaded plugin must not handle turn/post-commit');

    return 'zero residual tools, sections, or hooks after fiber.dispose()';
  } finally {
    await host.dispose();
  }
});

summary('plugin-non-game-loop (T3.2)');
process.exit(exitCodeForFailures());
