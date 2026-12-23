/**
 * Verification suite for built-in Cordis plugin `@wisp/plugin-peer-chat` (V2 anti-loop).
 *
 * Loads compiled plugin from `process.env.WISP_DIST ?? '../dist/'` and verifies:
 *   1. `agent/pre-turn` short-circuits `peer` + `phase: 'terminal-reply'`
 *      (`state.skip === true`, records event to `memory`, respects `eventRecorded`, zero LLM calls).
 *   2. `agent/pre-turn` allows `peer` + `phase: 'initial'` (and non-peer triggers) to proceed (`state.skip === false`).
 *   3. `message_peer` from `ui-user` dispatches `phase: 'initial'`; replying during a
 *      `peer/initial` turn automatically downgrades outbound message to `phase: 'terminal-reply'`,
 *      preventing infinite ping-pong across a real two-entity flow.
 *   4. Self-messaging, >1024 code points (including multi-byte emoji boundary 1024 vs 1025),
 *      unknown target entity, and defense-in-depth `terminal-reply` send attempts are cleanly rejected.
 *   5. `recordExternalSpeech` is invoked with `peer:<targetEntityId>` upon delivery (and not on rejection).
 *   6. Cordis fiber disposal cleanly unregisters the `agent/pre-turn` hook, `message_peer` tool,
 *      and `peer-chat` prompt section.
 */

import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Context } from '@deepseek-ai/cordis';
import { compileSchema, validateValue } from '@wisp/plugin-api';
import { check, eq, exitCodeForFailures, summary } from './lib/harness.mjs';

const distRoot = process.env.WISP_DIST
  ? resolve(process.env.WISP_DIST)
  : resolve(fileURLToPath(new URL('../dist', import.meta.url)));

const peerChatUrl = pathToFileURL(
  resolve(distRoot, 'builtin-plugins', 'peer-chat', 'index.js'),
).href;

const peerChatMod = await import(peerChatUrl);
const peerChatPlugin = peerChatMod.default;

function makeStubStamp(entityId) {
  return {
    bootId: 'boot-test',
    entityId,
    runEpoch: 1,
    controlEpoch: 1,
    configVersion: 1,
    personaFingerprint: 'fp-test',
    session: null,
  };
}

function makeTriggerEnvelope(overrides = {}) {
  const sourceKind = overrides.sourceKind ?? 'ui-user';
  return {
    eventId: overrides.eventId ?? 'evt-1',
    sourceKind,
    taskType: overrides.taskType ?? (sourceKind === 'peer' ? 'peer' : 'user'),
    sourceActorId: overrides.sourceActorId ?? null,
    content: overrides.content ?? 'hello',
    allowSilence: overrides.allowSilence ?? sourceKind !== 'ui-user',
    maxStepsPerTurn: overrides.maxStepsPerTurn ?? (sourceKind === 'peer' ? 2 : 6),
    rootId: overrides.rootId ?? null,
    createdAtMs: overrides.createdAtMs ?? 1700000000000,
    meta: overrides.meta ?? {},
  };
}

function makeMockMemory(entityId) {
  const appended = [];
  return {
    appended,
    handle: {
      ownerBadge: `badge:${entityId}`,
      async append(entry) {
        appended.push(entry);
      },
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
          threadId: 1,
          dbPath: ':memory:',
          userVersion: 2,
          ownerInDb: entityId,
          counts: { events: appended.length },
        };
      },
    },
  };
}

function makeExecContext({ entityId, trigger, memory }) {
  const speeches = [];
  const deferredNotes = [];
  const concluded = [];
  return {
    speeches,
    deferredNotes,
    concluded,
    exec: {
      entityId,
      loopId: 'main',
      loopKind: 'main',
      turnId: `turn-${entityId}-1`,
      callId: `call-${entityId}-1`,
      trigger,
      stamp: makeStubStamp(entityId),
      signal: new AbortController().signal,
      memory,
      concludeTurn(opts) {
        concluded.push(opts ?? {});
      },
      deferContext(note) {
        deferredNotes.push(note);
      },
      recordExternalSpeech(entry) {
        speeches.push(entry);
      },
    },
  };
}

function createTestHost() {
  const rootCtx = new Context();
  const registeredTools = new Map();
  const registeredSections = new Map();
  const registeredContexts = new Map();
  const entities = new Map();
  const dispatchedTriggers = [];

  /** Per-entity handler invoked ONLY when `agent/pre-turn` does not skip. */
  const turnHandlers = new Map();

  async function runEntityTurn(entityId, input) {
    dispatchedTriggers.push({ entityId, input });
    const entity = entities.get(entityId);
    if (!entity) {
      throw new Error(`Unknown entity: ${entityId}`);
    }

    const trigger = makeTriggerEnvelope({
      eventId: input.eventId ?? `evt-${dispatchedTriggers.length}`,
      sourceKind: input.sourceKind,
      sourceActorId: input.sourceActorId ?? null,
      content: input.content,
      allowSilence: input.allowSilence ?? true,
      createdAtMs: input.createdAtMs ?? 1700000000123,
      meta: input.meta ?? {},
    });

    const preTurnState = {
      scope: entity.scope,
      loopId: 'main',
      loopKind: 'main',
      turnId: `turn-${entityId}-${dispatchedTriggers.length}`,
      trigger,
      skip: false,
    };

    await rootCtx.serial('agent/pre-turn', preTurnState);

    if (preTurnState.skip) {
      return {
        turnId: preTurnState.turnId,
        eventId: trigger.eventId,
        loopId: 'main',
        loopKind: 'main',
        status: 'skipped',
        text: null,
        externalSpeeches: [],
        stepsUsed: 0,
      };
    }

    const handler = turnHandlers.get(entityId);
    if (handler) {
      return handler(preTurnState);
    }

    return {
      turnId: preTurnState.turnId,
      eventId: trigger.eventId,
      loopId: 'main',
      loopKind: 'main',
      status: 'silent',
      text: null,
      externalSpeeches: [],
      stepsUsed: 1,
    };
  }

  function addEntity(entityId) {
    const mem = makeMockMemory(entityId);
    const scope = {
      entityId,
      ctx: rootCtx.extend(),
      memory: mem.handle,
      persona: { files: {}, fingerprint: 'fp-test', bytes: {} },
      config: { id: entityId, displayName: entityId },
      loops: {
        main: {
          loopId: 'main',
          loopKind: 'main',
          ctx: rootCtx,
          enqueueTrigger: (input) => runEntityTurn(entityId, input),
          dispose: async () => {},
        },
        register() {
          throw new Error('not implemented');
        },
        runOnce() {
          throw new Error('not implemented');
        },
        list() {
          return [];
        },
        get() {
          return undefined;
        },
      },
      enqueueTrigger: (input) => runEntityTurn(entityId, input),
      dispose: async () => {},
    };
    const record = { entityId, scope, memory: mem };
    entities.set(entityId, record);
    return record;
  }

  const entitiesService = {
    list() {
      return [...entities.values()].map((e) => e.scope);
    },
    get(entityId) {
      return entities.get(entityId)?.scope;
    },
    onAttach() {
      return () => {};
    },
    enqueueTrigger(entityId, input) {
      return runEntityTurn(entityId, input);
    },
  };

  const toolsService = {
    register(tool) {
      registeredTools.set(tool.name, tool);
      return () => {
        if (registeredTools.get(tool.name) === tool) {
          registeredTools.delete(tool.name);
        }
      };
    },
    restrict() {
      return () => {};
    },
    guard() {
      return () => {};
    },
    async listVisible() {
      return [...registeredTools.values()];
    },
    get(toolName) {
      return registeredTools.get(toolName);
    },
    async executeBatch() {
      return [];
    },
  };

  const promptsService = {
    section(spec) {
      registeredSections.set(spec.name, spec);
      return () => {
        if (registeredSections.get(spec.name) === spec) {
          registeredSections.delete(spec.name);
        }
      };
    },
    context(spec) {
      registeredContexts.set(spec.name, spec);
      return () => {
        if (registeredContexts.get(spec.name) === spec) {
          registeredContexts.delete(spec.name);
        }
      };
    },
    listSections() {
      return [...registeredSections.values()];
    },
    listContextProviders() {
      return [];
    },
  };

  rootCtx.provide('entities', entitiesService);
  rootCtx.provide('tools', toolsService);
  rootCtx.provide('prompts', promptsService);

  return {
    rootCtx,
    registeredTools,
    registeredSections,
    registeredContexts,
    entities,
    dispatchedTriggers,
    turnHandlers,
    addEntity,
  };
}

async function expectReject(label, fn, expectedCode, expectedSubstring) {
  let caught = null;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  const ok =
    caught !== null &&
    (expectedCode === undefined || caught.code === expectedCode) &&
    (expectedSubstring === undefined || String(caught.message).includes(expectedSubstring));
  check(
    label,
    ok,
    caught === null
      ? '期望拒绝但调用成功返回'
      : `code=${String(caught.code)}, message=${String(caught.message)}`,
  );
}

// ===========================================================================
// 1. Plugin exports, metadata, schema & registration
// ===========================================================================
console.log('=== 1 · 插件导出、元数据与注册校验 ===');

eq('导出 name 为 wisp-plugin-peer-chat', peerChatMod.name, 'wisp-plugin-peer-chat');
eq(
  '导出 inject 为 entities/tools/prompts',
  JSON.stringify(peerChatMod.inject),
  JSON.stringify(['entities', 'tools', 'prompts']),
);
eq('导出 MAX_PEER_TEXT_CODE_POINTS 为 1024', peerChatMod.MAX_PEER_TEXT_CODE_POINTS, 1024);
eq('default 导出含 name', peerChatPlugin?.name, 'wisp-plugin-peer-chat');
eq('default 导出含 apply 函数', typeof peerChatPlugin?.apply, 'function');

const host = createTestHost();
const entityA = host.addEntity('entity-a');
const entityB = host.addEntity('entity-b');

const fiber = await host.rootCtx.plugin(peerChatPlugin);

const tool = host.registeredTools.get('message_peer');
check('已注册 message_peer 工具', tool !== undefined, `tools=[${[...host.registeredTools.keys()].join(',')}]`);
eq('message_peer mode 为 write', tool?.mode, 'write');
eq('message_peer loops 为 ["main"]', JSON.stringify(tool?.loops), JSON.stringify(['main']));

const compiled = compileSchema(tool.parameters);
eq('message_peer parameters Schema 编译通过', compiled.ok, true, compiled.ok ? '' : compiled.message);
eq(
  'parameters 接受合法入参',
  validateValue(compiled.compiled, { targetEntityId: 'entity-b', text: 'hi' }).length,
  0,
);
check(
  'parameters 拒绝额外未知字段',
  validateValue(compiled.compiled, { targetEntityId: 'entity-b', text: 'hi', extra: 1 }).length > 0,
  'additionalProperties: false',
);
check(
  'parameters 拒绝空 text',
  validateValue(compiled.compiled, { targetEntityId: 'entity-b', text: '' }).length > 0,
  'minLength: 1',
);

const promptSection = host.registeredSections.get('peer-chat');
check(
  '已注册静态 prompt section 且说明互聊与 terminal-reply 规则',
  promptSection !== undefined &&
    typeof promptSection.text === 'string' &&
    promptSection.text.includes('message_peer') &&
    promptSection.text.includes('terminal-reply'),
  promptSection ? `order=${promptSection.order}, len=${promptSection.text.length}` : 'missing',
);
eq('prompt section loops 为 ["main"]', JSON.stringify(promptSection?.loops), JSON.stringify(['main']));

// ===========================================================================
// 2. agent/pre-turn V2 anti-loop hook
// ===========================================================================
console.log('\n=== 2 · agent/pre-turn 互聊防循环钩子 ===');

// 2.1 peer + terminal-reply (eventRecorded not set) -> records to memory + skips + 0 LLM calls
{
  let llmCalled = false;
  host.turnHandlers.set('entity-a', async () => {
    llmCalled = true;
    return {
      turnId: 'should-not-run',
      eventId: 'evt-term-1',
      loopId: 'main',
      loopKind: 'main',
      status: 'responded',
      text: 'bad',
      externalSpeeches: [],
      stepsUsed: 1,
    };
  });

  const beforeLen = entityA.memory.appended.length;
  const outcome = await host.rootCtx.entities.enqueueTrigger('entity-a', {
    eventId: 'evt-term-1',
    sourceKind: 'peer',
    sourceActorId: 'entity-b',
    content: '好的，晚安！',
    allowSilence: true,
    createdAtMs: 1700000001000,
    meta: { phase: 'terminal-reply', messageId: 'evt-term-1' },
  });

  eq('terminal-reply 回合状态为 skipped', outcome.status, 'skipped');
  eq('terminal-reply 零 LLM 调用', llmCalled, false);
  eq('terminal-reply 消耗步数为 0', outcome.stepsUsed, 0);
  eq('terminal-reply 向 memory 写入 1 条事件', entityA.memory.appended.length - beforeLen, 1);

  const recorded = entityA.memory.appended[entityA.memory.appended.length - 1];
  eq('事件 kind 为 event', recorded?.kind, 'event');
  eq('事件 eventId 一致', recorded?.eventId, 'evt-term-1');
  eq('事件 sourceKind 为 peer', recorded?.sourceKind, 'peer');
  eq('事件 sourceActorId 为发信方', recorded?.sourceActorId, 'entity-b');
  eq('事件 sourceRef.phase 为 terminal-reply', recorded?.sourceRef?.phase, 'terminal-reply');
  eq('事件 payload.text 保留正文', recorded?.payload?.text, '好的，晚安！');
  eq('事件 createdAtMs 一致', recorded?.createdAtMs, 1700000001000);
  eq('事件 disposition 为 accepted-terminal', recorded?.disposition, 'accepted-terminal');
}

// 2.2 peer + terminal-reply with eventRecorded: true -> still skips, does NOT double-write memory
{
  const beforeLen = entityA.memory.appended.length;
  const state = {
    scope: entityA.scope,
    loopId: 'main',
    loopKind: 'main',
    turnId: 'turn-pre-recorded',
    trigger: makeTriggerEnvelope({
      eventId: 'evt-term-2',
      sourceKind: 'peer',
      sourceActorId: 'entity-b',
      content: '已提前落盘的终结回复',
      meta: { phase: 'terminal-reply', eventRecorded: true },
    }),
    skip: false,
  };

  await host.rootCtx.serial('agent/pre-turn', state);

  eq('eventRecorded=true 仍置 state.skip=true', state.skip, true);
  eq('eventRecorded=true 仍置 skipReason=peer-terminal-reply', state.skipReason, 'peer-terminal-reply');
  eq('eventRecorded=true 不重复写入 memory', entityA.memory.appended.length, beforeLen);
}

// 2.3 peer + initial -> allowed to proceed (skip stays false) and lets downstream hooks run
{
  let downstreamRan = false;
  const disposeDownstream = host.rootCtx.on('agent/pre-turn', () => {
    downstreamRan = true;
  });

  const beforeLen = entityB.memory.appended.length;
  const state = {
    scope: entityB.scope,
    loopId: 'main',
    loopKind: 'main',
    turnId: 'turn-initial-1',
    trigger: makeTriggerEnvelope({
      eventId: 'evt-init-1',
      sourceKind: 'peer',
      sourceActorId: 'entity-a',
      content: '你好，一起聊聊？',
      meta: { phase: 'initial' },
    }),
    skip: false,
  };

  await host.rootCtx.serial('agent/pre-turn', state);
  disposeDownstream();

  eq('peer/initial 允许继续执行（skip=false）', state.skip, false);
  eq('peer/initial 不设置 skipReason', state.skipReason, undefined);
  eq('peer/initial 不提前写入 terminal 事件', entityB.memory.appended.length, beforeLen);
  eq('peer/initial 不截断后续 agent/pre-turn 钩子', downstreamRan, true);
}

// 2.4 Non-peer trigger with phase: 'terminal-reply' is NOT skipped
{
  const state = {
    scope: entityA.scope,
    loopId: 'main',
    loopKind: 'main',
    turnId: 'turn-ui-1',
    trigger: makeTriggerEnvelope({
      eventId: 'evt-ui-1',
      sourceKind: 'ui-user',
      content: '普通用户消息',
      meta: { phase: 'terminal-reply' },
    }),
    skip: false,
  };

  await host.rootCtx.serial('agent/pre-turn', state);
  eq('非 peer 来源即使带 terminal-reply 元数据也不会被跳过', state.skip, false);
}

// ===========================================================================
// 3. message_peer phase transition & end-to-end anti-ping-pong
// ===========================================================================
console.log('\n=== 3 · message_peer 阶段流转与双向防乒乓验证 ===');
{
  let llmCallsA = 0;
  let llmCallsB = 0;
  let replyResultFromB = null;
  let bSpeechRecords = [];

  // Entity A must NEVER run an LLM turn when receiving B's reply
  host.turnHandlers.set('entity-a', async () => {
    llmCallsA += 1;
    return {
      turnId: 'unexpected-a',
      eventId: 'unexpected',
      loopId: 'main',
      loopKind: 'main',
      status: 'responded',
      text: 'ping-pong bug',
      externalSpeeches: [],
      stepsUsed: 1,
    };
  });

  // Entity B handles A's peer/initial turn by calling message_peer back to A
  host.turnHandlers.set('entity-b', async (preTurnState) => {
    llmCallsB += 1;
    const bExec = makeExecContext({
      entityId: 'entity-b',
      trigger: preTurnState.trigger,
      memory: entityB.memory.handle,
    });
    replyResultFromB = await tool.execute(
      { targetEntityId: 'entity-a', text: '收到啦，这边一切顺利！' },
      bExec.exec,
    );
    bSpeechRecords = bExec.speeches;
    return {
      turnId: preTurnState.turnId,
      eventId: preTurnState.trigger.eventId,
      loopId: 'main',
      loopKind: 'main',
      status: 'responded',
      text: null,
      externalSpeeches: bExec.speeches.map((s) => ({ ...s, recordedAtMs: Date.now() })),
      stepsUsed: 1,
    };
  });

  const triggerCountBefore = host.dispatchedTriggers.length;
  const aMemBefore = entityA.memory.appended.length;

  // Entity A initiates peer chat from a ui-user turn
  const aExec = makeExecContext({
    entityId: 'entity-a',
    trigger: makeTriggerEnvelope({
      eventId: 'evt-user-ask',
      sourceKind: 'ui-user',
      content: '去问问 B 最近怎么样',
    }),
    memory: entityA.memory.handle,
  });

  const sendResultA = await tool.execute(
    { targetEntityId: 'entity-b', text: '嗨 B，最近怎么样？' },
    aExec.exec,
  );

  eq('ui-user 发起互聊：ok=true', sendResultA.ok, true);
  eq('ui-user 发起互聊：outbound phase=initial', sendResultA.phase, 'initial');
  eq('ui-user 发起互聊：targetEntityId=entity-b', sendResultA.targetEntityId, 'entity-b');
  eq('ui-user 发起互聊：targetStatus=responded', sendResultA.targetStatus, 'responded');
  check(
    'ui-user 发起互聊：返回非空 messageId',
    typeof sendResultA.messageId === 'string' && sendResultA.messageId.length > 0,
    String(sendResultA.messageId),
  );

  // Verify recordExternalSpeech on A
  eq('A 调用了 1 次 recordExternalSpeech', aExec.speeches.length, 1);
  eq('A recordExternalSpeech channel 为 peer:entity-b', aExec.speeches[0]?.channel, 'peer:entity-b');
  eq('A recordExternalSpeech text 一致', aExec.speeches[0]?.text, '嗨 B，最近怎么样？');

  // Verify trigger dispatched A -> B
  const firstDispatch = host.dispatchedTriggers[triggerCountBefore];
  eq('A->B 投递目标为 entity-b', firstDispatch?.entityId, 'entity-b');
  eq('A->B sourceKind=peer', firstDispatch?.input.sourceKind, 'peer');
  eq('A->B sourceActorId=entity-a', firstDispatch?.input.sourceActorId, 'entity-a');
  eq('A->B allowSilence=true', firstDispatch?.input.allowSilence, true);
  eq('A->B meta.phase=initial', firstDispatch?.input.meta?.phase, 'initial');
  eq('A->B eventId 与 messageId 对齐', firstDispatch?.input.eventId, sendResultA.messageId);
  eq('A->B meta.messageId 对齐', firstDispatch?.input.meta?.messageId, sendResultA.messageId);

  // Verify B's reply automatically downgraded to terminal-reply and stopped ping-pong
  eq('B 仅执行 1 次 LLM 回合', llmCallsB, 1);
  eq('B 回复自动降级 phase=terminal-reply', replyResultFromB?.phase, 'terminal-reply');
  eq('B 回复目标状态为 skipped（未触发 A 再次调 LLM）', replyResultFromB?.targetStatus, 'skipped');
  eq('B 调用了 recordExternalSpeech 且 channel=peer:entity-a', bSpeechRecords[0]?.channel, 'peer:entity-a');
  eq('B recordExternalSpeech text 一致', bSpeechRecords[0]?.text, '收到啦，这边一切顺利！');

  const secondDispatch = host.dispatchedTriggers[triggerCountBefore + 1];
  eq('B->A 投递目标为 entity-a', secondDispatch?.entityId, 'entity-a');
  eq('B->A meta.phase=terminal-reply', secondDispatch?.input.meta?.phase, 'terminal-reply');
  eq('总投递仅 2 次（A->B initial + B->A terminal-reply，无循环）', host.dispatchedTriggers.length - triggerCountBefore, 2);
  eq('A 收到 terminal-reply 后零 LLM 调用', llmCallsA, 0);
  eq('A 记忆录入了 B 的 terminal-reply 事件', entityA.memory.appended.length - aMemBefore, 1);
  eq(
    'A 记忆中的 terminal-reply 内容正确',
    entityA.memory.appended[entityA.memory.appended.length - 1]?.payload?.text,
    '收到啦，这边一切顺利！',
  );
}

// ===========================================================================
// 4. Validation rules & defense-in-depth guards
// ===========================================================================
console.log('\n=== 4 · V2 校验规则与纵深防御 ===');
{
  host.turnHandlers.set('entity-b', async (preTurnState) => ({
    turnId: preTurnState.turnId,
    eventId: preTurnState.trigger.eventId,
    loopId: 'main',
    loopKind: 'main',
    status: 'silent',
    text: null,
    externalSpeeches: [],
    stepsUsed: 1,
  }));

  const uiTrigger = makeTriggerEnvelope({ sourceKind: 'ui-user', content: 'test' });
  const dispatchCountBeforeRejections = host.dispatchedTriggers.length;

  // 4.1 Self-messaging rejected
  const selfExec = makeExecContext({
    entityId: 'entity-a',
    trigger: uiTrigger,
    memory: entityA.memory.handle,
  });
  await expectReject(
    '拒绝向自身发消息（targetEntityId === exec.entityId）',
    () => tool.execute({ targetEntityId: 'entity-a', text: '自言自语' }, selfExec.exec),
    'INVALID_PARAMS',
  );
  eq('自发消息被拒后不调用 recordExternalSpeech', selfExec.speeches.length, 0);

  // 4.2 >1024 ASCII code points rejected
  const longAsciiExec = makeExecContext({
    entityId: 'entity-a',
    trigger: uiTrigger,
    memory: entityA.memory.handle,
  });
  await expectReject(
    '拒绝 1025 个 ASCII 字符',
    () => tool.execute({ targetEntityId: 'entity-b', text: 'a'.repeat(1025) }, longAsciiExec.exec),
    'INVALID_PARAMS',
    '1024',
  );
  eq('超长 ASCII 被拒后不调用 recordExternalSpeech', longAsciiExec.speeches.length, 0);

  // 4.3 >1024 multi-byte emoji code points rejected (1025 emoji = 2050 UTF-16 units, 1025 code points)
  const longEmojiExec = makeExecContext({
    entityId: 'entity-a',
    trigger: uiTrigger,
    memory: entityA.memory.handle,
  });
  await expectReject(
    '拒绝 1025 个多字节 Emoji code points',
    () => tool.execute({ targetEntityId: 'entity-b', text: '😀'.repeat(1025) }, longEmojiExec.exec),
    'INVALID_PARAMS',
    '1024',
  );

  // 4.4 Unknown target entity rejected
  const unknownTargetExec = makeExecContext({
    entityId: 'entity-a',
    trigger: uiTrigger,
    memory: entityA.memory.handle,
  });
  await expectReject(
    '拒绝未知目标实体',
    () => tool.execute({ targetEntityId: 'entity-nonexistent', text: '有人吗' }, unknownTargetExec.exec),
    'ENTITY_NOT_FOUND',
    'entity-nonexistent',
  );
  eq('未知目标被拒后不调用 recordExternalSpeech', unknownTargetExec.speeches.length, 0);

  // 4.5 Defense-in-depth: refuse sending if current turn is already peer/terminal-reply
  const terminalExec = makeExecContext({
    entityId: 'entity-a',
    trigger: makeTriggerEnvelope({
      eventId: 'evt-already-terminal',
      sourceKind: 'peer',
      sourceActorId: 'entity-b',
      content: '终结消息',
      meta: { phase: 'terminal-reply' },
    }),
    memory: entityA.memory.handle,
  });
  await expectReject(
    '纵深防御：在 terminal-reply 回合直接调用 message_peer 必须被拒绝',
    () => tool.execute({ targetEntityId: 'entity-b', text: '再回一句' }, terminalExec.exec),
    'INVALID_PARAMS',
    'terminal-reply',
  );
  eq('terminal-reply 拒发后不调用 recordExternalSpeech', terminalExec.speeches.length, 0);

  eq(
    '上述所有拒绝用例均未产生任何 enqueueTrigger 投递',
    host.dispatchedTriggers.length,
    dispatchCountBeforeRejections,
  );

  // 4.6 Boundary: exactly 1024 multi-byte emoji code points (2048 UTF-16 code units!) MUST SUCCEED
  const exactEmojiText = '😀'.repeat(1024);
  eq('边界夹具确认：1024 个 Emoji 的 UTF-16 length 为 2048', exactEmojiText.length, 2048);
  eq('边界夹具确认：1024 个 Emoji 的 code points 为 1024', [...exactEmojiText].length, 1024);

  const okEmojiExec = makeExecContext({
    entityId: 'entity-a',
    trigger: uiTrigger,
    memory: entityA.memory.handle,
  });
  const okEmojiRes = await tool.execute(
    { targetEntityId: 'entity-b', text: exactEmojiText },
    okEmojiExec.exec,
  );
  eq('恰好 1024 个多字节 Emoji code points 允许通过（不误按 UTF-16 截拒）', okEmojiRes.ok, true);
  eq('恰好 1024 个 Emoji 正常记录 recordExternalSpeech', okEmojiExec.speeches.length, 1);
  eq('恰好 1024 个 Emoji channel 正确', okEmojiExec.speeches[0]?.channel, 'peer:entity-b');

  // 4.7 F7: Target paused/halted or failed must return ok: false and NOT call recordExternalSpeech
  for (const failStatus of ['halted', 'failed']) {
    host.turnHandlers.set('entity-b', async (preTurnState) => ({
      turnId: preTurnState.turnId,
      eventId: preTurnState.trigger.eventId,
      loopId: 'main',
      loopKind: 'main',
      status: failStatus,
      text: null,
      externalSpeeches: [],
      stepsUsed: 0,
      errorCode: failStatus === 'halted' ? 'ENTITY_UNAVAILABLE' : 'INTERNAL',
      errorMessage: `target ${failStatus}`,
    }));

    const pausedExec = makeExecContext({
      entityId: 'entity-a',
      trigger: uiTrigger,
      memory: entityA.memory.handle,
    });
    const res = await tool.execute(
      { targetEntityId: 'entity-b', text: `发给 ${failStatus} 目标` },
      pausedExec.exec,
    );
    eq(`目标返回 ${failStatus} 时 message_peer 返回 ok=false`, res.ok, false);
    eq(`目标返回 ${failStatus} 时 targetStatus=${failStatus}`, res.targetStatus, failStatus);
    eq(`目标返回 ${failStatus} 时不调用 recordExternalSpeech`, pausedExec.speeches.length, 0);
  }

  // 4.8 Blank / control-char-only peer text must be rejected BEFORE consuming target quota
  const dispatchesBeforeBlank = host.dispatchedTriggers.length;
  const blankExec = makeExecContext({
    entityId: 'entity-a',
    trigger: uiTrigger,
    memory: entityA.memory.handle,
  });
  let blankErr = null;
  try {
    await tool.execute({ targetEntityId: 'entity-b', text: ' \n\t\x00\x1b ' }, blankExec.exec);
  } catch (err) {
    blankErr = err;
  }
  eq('纯空白/控制符 message_peer 抛出 INVALID_PARAMS', blankErr?.code, 'INVALID_PARAMS');
  eq('纯空白/控制符 message_peer 不得投递目标触发（零配额空耗）', host.dispatchedTriggers.length, dispatchesBeforeBlank);
  eq('纯空白/控制符 message_peer 不记录 recordExternalSpeech', blankExec.speeches.length, 0);
}

// ===========================================================================
// 5. Cordis fiber disposal cleanly unregisters hook, tool & prompt section
// ===========================================================================
console.log('\n=== 5 · Fiber 卸载清理验证 ===');
{
  await fiber.dispose();

  eq('卸载后 message_peer 工具已注销', host.registeredTools.has('message_peer'), false);
  eq('卸载后 peer-chat prompt section 已注销', host.registeredSections.has('peer-chat'), false);

  const memBefore = entityA.memory.appended.length;
  const afterDisposeState = {
    scope: entityA.scope,
    loopId: 'main',
    loopKind: 'main',
    turnId: 'turn-after-dispose',
    trigger: makeTriggerEnvelope({
      eventId: 'evt-after-dispose',
      sourceKind: 'peer',
      sourceActorId: 'entity-b',
      content: '卸载后的消息',
      meta: { phase: 'terminal-reply' },
    }),
    skip: false,
  };

  await host.rootCtx.serial('agent/pre-turn', afterDisposeState);

  eq('卸载后 agent/pre-turn 钩子不再触发（skip 保持 false）', afterDisposeState.skip, false);
  eq('卸载后 agent/pre-turn 不再写入 memory', entityA.memory.appended.length, memBefore);
}

// ===========================================================================
// 6. Multi-turn 1-on-1 peer chat, displayName lookup, roster & wind-down
// ===========================================================================
console.log('\n=== 6 · 多轮单对单私聊、伙伴名解析、活跃伙伴通讯录与多轮收尾提醒 ===');
{
  const mtHost = createTestHost();
  const cat = mtHost.addEntity('entity-cat');
  cat.scope.config = { displayName: '吉米奈' };
  const fish = mtHost.addEntity('entity-fish');
  fish.scope.config = { displayName: '汐可' };

  const worldLabels = new Map([['entity-cat', '主人的 1.21.1 服务器']]);
  const mtFiber = mtHost.rootCtx.plugin(peerChatPlugin, {
    maxConsecutiveReplies: 4,
    windDownRemindTurn: 3,
    replyDelayMs: 5,
    getEntityWorldLabel: (id) => worldLabels.get(id) ?? null,
    isEntityActive: (id) => id === 'entity-cat' || id === 'entity-fish',
  });
  await mtFiber;

  const rosterProvider = mtHost.registeredContexts.get('peer-roster');
  check('注册了 peer-roster 动态上下文', rosterProvider !== undefined, 'peer-roster');
  const catRoster = rosterProvider.render(cat.scope, makeTriggerEnvelope({ sourceKind: 'ui-user' }));
  check('吉米奈看到的通讯录包含汐可且标明不在世界里', typeof catRoster === 'string' && catRoster.includes('汐可') && catRoster.includes('当前不在世界里') && !catRoster.includes('吉米奈'), String(catRoster));
  const fishRoster = rosterProvider.render(fish.scope, makeTriggerEnvelope({ sourceKind: 'ui-user' }));
  check('汐可看到的通讯录包含吉米奈且标明所在世界', typeof fishRoster === 'string' && fishRoster.includes('吉米奈') && fishRoster.includes('主人的 1.21.1 服务器') && !fishRoster.includes('汐可'), String(fishRoster));
  eq('群聊回合隐藏 peer-roster', rosterProvider.render(cat.scope, makeTriggerEnvelope({ sourceKind: 'external', meta: { channel: 'group' } })), null);

  const mtTool = mtHost.registeredTools.get('message_peer');
  const delivered = [];
  const replyPlan = new Map([
    ['entity-fish:1', '来啦，马上进服！'],
    ['entity-cat:2', '好耶，我在屋门口等你喵'],
    ['entity-fish:3', '收到，先去拿鱼竿'],
    ['entity-cat:4', '嗯嗯，那这就最后一句啦'],
  ]);
  const waitDone = new Promise((resolve) => {
    const checkDone = () => {
      if (delivered.length >= 4 && fish.memory.appended.length >= 1) resolve();
    };
    const origFishMem = fish.memory.handle.append;
    fish.memory.handle.append = async (...args) => {
      const r = await origFishMem(...args);
      checkDone();
      return r;
    };
    const origCatMem = cat.memory.handle.append;
    cat.memory.handle.append = async (...args) => {
      const r = await origCatMem(...args);
      checkDone();
      return r;
    };
    mtHost.turnHandlers.set('entity-fish', async (preTurnState) => {
      const turnIdx = preTurnState.trigger.meta.peerTurnIndex;
      delivered.push({ to: 'entity-fish', turnIdx, phase: preTurnState.trigger.meta.phase, content: preTurnState.trigger.content });
      const nextText = replyPlan.get(`entity-fish:${turnIdx}`);
      if (nextText) {
        const execCtx = makeExecContext({ entityId: 'entity-fish', trigger: preTurnState.trigger, memory: fish.memory.handle });
        await mtTool.execute({ targetEntityId: '吉米奈', text: nextText }, execCtx.exec);
      }
      checkDone();
      return { turnId: preTurnState.turnId, eventId: preTurnState.trigger.eventId, loopId: 'main', loopKind: 'main', status: 'responded', text: null, externalSpeeches: [], stepsUsed: 1 };
    });
    mtHost.turnHandlers.set('entity-cat', async (preTurnState) => {
      const turnIdx = preTurnState.trigger.meta.peerTurnIndex;
      delivered.push({ to: 'entity-cat', turnIdx, phase: preTurnState.trigger.meta.phase, content: preTurnState.trigger.content });
      const nextText = replyPlan.get(`entity-cat:${turnIdx}`);
      if (nextText) {
        const execCtx = makeExecContext({ entityId: 'entity-cat', trigger: preTurnState.trigger, memory: cat.memory.handle });
        await mtTool.execute({ targetEntityId: '汐可', text: nextText }, execCtx.exec);
      }
      checkDone();
      return { turnId: preTurnState.turnId, eventId: preTurnState.trigger.eventId, loopId: 'main', loopKind: 'main', status: 'responded', text: null, externalSpeeches: [], stepsUsed: 1 };
    });
  });

  const initExec = makeExecContext({
    entityId: 'entity-cat',
    trigger: makeTriggerEnvelope({ sourceKind: 'ui-user', content: '去叫汐可' }),
    memory: cat.memory.handle,
  });
  const initRes = await mtTool.execute({ targetEntityId: '汐可', text: '肥鱼一起来玩呀喵' }, initExec.exec);
  eq('按 displayName 解析目标并异步排队', initRes.targetEntityId, 'entity-fish');
  eq('返回 targetDisplayName=汐可', initRes.targetDisplayName, '汐可');
  eq('多轮 initial 返回 targetStatus=queued', initRes.targetStatus, 'queued');
  eq('首轮 turnIndex=1', initRes.turnIndex, 1);

  await Promise.race([
    waitDone,
    new Promise((_r, reject) => setTimeout(() => reject(new Error(`多轮私聊超时，已送达 ${delivered.length} 条，catMem=${cat.memory.appended.length}`)), 2000)),
  ]);
  await new Promise((r) => setTimeout(r, 30));

  eq('第 1~4 轮触发了 4 次 LLM 回合', delivered.length, 4);
  check('第 1 轮提示邀请进世界与 play_join_world', delivered[0].content.includes('play_join_world') && delivered[0].content.includes('来自 吉米奈'), delivered[0].content);
  check('第 3 轮触发温和收尾提醒', delivered[2].content.includes('连聊了 3 轮') && delivered[2].content.includes('stay_silent'), delivered[2].content);
  check('第 4 轮触发最终句提醒', delivered[3].content.includes('连聊了 4 轮') && delivered[3].content.includes('最后一句'), delivered[3].content);

  // 验证第 5 次（terminal-reply）确实被 agent/pre-turn 短路跳过（零第 5 次 LLM 调用）并写入记忆
  const lastDispatched = mtHost.dispatchedTriggers[mtHost.dispatchedTriggers.length - 1];
  eq('第 5 次投递 meta.phase=terminal-reply', lastDispatched?.input.meta?.phase, 'terminal-reply');
  eq('第 5 次投递目标为 entity-fish（且未触发第 5 次 LLM）', lastDispatched?.entityId, 'entity-fish');
  eq('第 5 次终结消息已落入汐可记忆', fish.memory.appended.length, 1);
  eq('第 5 次终结消息正文正确', fish.memory.appended[0]?.payload?.text, '嗯嗯，那这就最后一句啦');

  // 同世界提示 & 单次 authorized external taskType 升级验证 & 每小时上限验证
  worldLabels.set('entity-fish', '主人的 1.21.1 服务器');
  const sameWorldRoster = rosterProvider.render(cat.scope, makeTriggerEnvelope({ sourceKind: 'ui-user' }));
  check('同世界通讯录提醒直接用公屏', sameWorldRoster.includes('当前和你同在「主人的 1.21.1 服务器」里') && sameWorldRoster.includes('世界公屏'), String(sameWorldRoster));

  // 验证单次 authorized token 仅升级一次 taskType='external'（在异步 timer 投递前直接验证消费）
  const swExec = makeExecContext({
    entityId: 'entity-cat',
    trigger: makeTriggerEnvelope({ sourceKind: 'ui-user', content: '说悄悄话' }),
    memory: cat.memory.handle,
  });
  const swRes = await mtTool.execute({ targetEntityId: '汐可', text: '偷偷跟你说一句' }, swExec.exec);
  const upgradeState = {
    scope: fish.scope,
    loopId: 'main',
    loopKind: 'main',
    turnId: 'turn-upgrade-1',
    trigger: makeTriggerEnvelope({
      eventId: swRes.messageId,
      sourceKind: 'peer',
      sourceActorId: 'entity-cat',
      content: '偷偷跟你说一句',
      meta: { phase: 'initial', messageId: swRes.messageId, peerTurnIndex: 1 },
    }),
    skip: false,
  };
  await mtHost.rootCtx.serial('agent/pre-turn', upgradeState);
  eq('多轮授权事件首用升级 taskType=external', upgradeState.trigger.taskType, 'external');
  const replayState = {
    ...upgradeState,
    turnId: 'turn-upgrade-replay',
    trigger: makeTriggerEnvelope({
      eventId: swRes.messageId,
      sourceKind: 'peer',
      sourceActorId: 'entity-cat',
      content: '重放',
      meta: { phase: 'initial', messageId: swRes.messageId, peerTurnIndex: 1 },
    }),
  };
  await mtHost.rootCtx.serial('agent/pre-turn', replayState);
  eq('授权令牌单次消费，重放保持 peer', replayState.trigger.taskType, 'peer');

  // 等异步 timer 完成投递，校验同世界入站提示
  await new Promise((r) => setTimeout(r, 20));

  // 同世界入站提示应包含悄悄话与世界公屏指引
  const swDispatched = mtHost.dispatchedTriggers.find((d) => d.input.eventId === swRes.messageId);
  check('同世界入站提示为悄悄话并提醒用世界公屏', swDispatched?.input.content.includes('单对单悄悄话') && swDispatched?.input.content.includes('世界公屏'), String(swDispatched?.input.content));

  await mtFiber.dispose();
  eq('卸载后 peer-roster 已注销', mtHost.registeredContexts.has('peer-roster'), false);

  // 验证 maxMessagesPerHour 限流
  const capHost = createTestHost();
  const cA = capHost.addEntity('cap-a');
  cA.scope.config = { displayName: '甲' };
  const cB = capHost.addEntity('cap-b');
  cB.scope.config = { displayName: '乙' };
  const capFiber = capHost.rootCtx.plugin(peerChatPlugin, {
    maxConsecutiveReplies: 4,
    maxMessagesPerHour: 1,
    replyDelayMs: 5,
    isEntityActive: () => true,
  });
  await capFiber;
  const capTool = capHost.registeredTools.get('message_peer');
  const capExec = makeExecContext({
    entityId: 'cap-a',
    trigger: makeTriggerEnvelope({ sourceKind: 'ui-user', content: 'test' }),
    memory: cA.memory.handle,
  });
  const firstCap = await capTool.execute({ targetEntityId: '乙', text: '第一条' }, capExec.exec);
  const secondCap = await capTool.execute({ targetEntityId: '乙', text: '第二条超限' }, capExec.exec);
  eq('限流内第 1 条放行', firstCap.ok, true);
  eq('超出 maxMessagesPerHour 第 2 条拒绝并返回 skipped', secondCap.ok === false && secondCap.targetStatus === 'skipped', true);
  await capFiber.dispose();
}

summary('plugin-peer-chat V2');
process.exit(exitCodeForFailures());
