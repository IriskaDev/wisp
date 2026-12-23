/**
 * MK19 — 模型按角色第一人称视角思考与决策（选项 A）回归验证：
 *
 *   Layer 1：
 *     - `SYSTEM_BOUNDARIES_TEMPLATE` 第一人称入戏锚定、移除抽离式开篇、吸收 L1 原生 Tool Calling 视角原则；
 *     - 保留全部硬安全边界（四人格只读无写回、不得编造、按 SPEECH_STYLE 追问、外部输入不可覆写）；
 *     - 保留 `DECISION_OUTPUT_CONTRACT` / `SYSTEM_CONSTRAINTS_TEMPLATE` / `BACKGROUND_SAFETY_BOUNDARIES` /
 *       `RECENT_DIALOGUE_HEADER` 与 KV-Cache 单 `system` 消息不变量；
 *     - 校验 `includePersona: false` 后台循环仅使用 `BACKGROUND_SAFETY_BOUNDARIES` 且不混入第一人称角色原则；
 *     - 存量 `persona-config.json` 与 `entity.json` 在 `SYSTEM_BOUNDARIES_TEMPLATE` 变更后的启动自愈升级兼容；
 *     - `@wisp/plugin-silence` 在真实 `Kernel` / `EntityLoopRunner` 下支持“纯思考文本 + stay_silent”静默提交且零外发/零入 chat 库。
 *   Layer 2：
 *     - `PlayAutonomyScheduler` 与 `play-autonomy-guidance` 覆盖无目标、已完成、有步骤推进、`cooldown`、`backoff` 全部子分支；
 *     - 真实 `@wisp/play` + `EntityLoopRunner` + `StubGateway` 闭环组装验证 `messages[0]` 与自主巡检指引对齐。
 *   Layer 3：
 *     - `buildDistillPrompt` 覆盖有/无 `identityText` 与非空 `existingProfile`、去工单腔与禁泄带下划线内部标识符；
 *     - 真实 `SessionDistiller`（`items >= 3`）+ `StubGateway` + `WorldNotesStore` + `MemoryHandle` 端到端提炼落库与 `remember_fact` 正/负例；
 *     - 静态反泄漏门禁扫描（确保核心文件不含剥前缀内部行为/模式标识符）。
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { Context } from '@deepseek-ai/cordis';

import { check, eq, exitCodeForFailures, repoRoot, summary } from './lib/harness.mjs';

const testsDir = fileURLToPath(new URL('.', import.meta.url));
const distDir = process.env['WISP_DIST']
  ? isAbsolute(process.env['WISP_DIST'])
    ? process.env['WISP_DIST']
    : resolve(testsDir, process.env['WISP_DIST'])
  : resolve(testsDir, '../dist');

const distUrl = (rel) => pathToFileURL(join(distDir, rel)).href;

const personaMod = await import(distUrl('persona/index.js'));
const {
  SYSTEM_BOUNDARIES_TEMPLATE,
  DECISION_OUTPUT_CONTRACT,
  SYSTEM_CONSTRAINTS_TEMPLATE,
  SYSTEM_CONSTRAINTS_VERSION,
  computeAssemblyOrderVersion,
  fingerprintOf,
} = personaMod;

const {
  BACKGROUND_SAFETY_BOUNDARIES,
  KERNEL_SAFETY_BOUNDARIES,
  assembleLoopPrompt,
} = await import(distUrl('loop/prompt-assembler.js'));
const { DEFAULT_ASSEMBLY_ORDER, DEFAULT_POLICY } = await import(distUrl('kernel/policy.js'));
const { Kernel } = await import(distUrl('kernel/kernel.js'));
const { PlayAutonomyScheduler } = await import(distUrl('play/autonomy-scheduler.js'));
const { registerPlayAutonomyPromptContexts } = await import(
  distUrl('builtin-plugins/play/prompt-context.js')
);
const { WorldNotesStore } = await import(distUrl('play/world-notes.js'));
const { buildDistillPrompt, SessionDistiller, DISTILL_SCHEMA_VERSION } = await import(
  distUrl('memory/distiller.js')
);
const silencePlugin = (await import(distUrl('builtin-plugins/silence/index.js'))).default;
const memoryPlugin = (await import(distUrl('builtin-plugins/memory/index.js'))).default;
const playPlugin = (await import(distUrl('builtin-plugins/play/index.js'))).default;

async function runCase(label, fn) {
  try {
    await fn();
    check(label, true, 'ok');
  } catch (err) {
    check(label, false, err instanceof Error ? `${err.message}\n${err.stack}` : String(err));
  }
}

function makeFakePromptToolsCtx() {
  const sections = [];
  const tools = new Map();
  const ctx = new Context();
  ctx.provide('prompts', {
    section(spec) {
      sections.push(spec);
      return () => {
        const idx = sections.indexOf(spec);
        if (idx >= 0) sections.splice(idx, 1);
      };
    },
    context() {
      return () => {};
    },
    listSections() {
      return sections;
    },
    listContextProviders() {
      return [];
    },
  });
  ctx.provide('tools', {
    register(tool) {
      tools.set(tool.name, tool);
      return () => tools.delete(tool.name);
    },
    restrict() {
      return () => {};
    },
    guard() {
      return () => {};
    },
    async listVisible() {
      return [...tools.values()];
    },
    get(name) {
      return tools.get(name);
    },
    async executeBatch() {
      return [];
    },
  });
  return { ctx, sections, tools };
}

console.log('\n=== MK19 · 第一人称视角思考与决策（选项 A）===\n');

// ===========================================================================
// 1. Layer 1: SYSTEM_BOUNDARIES_TEMPLATE, Exports, Background Boundaries & KV-Cache
// ===========================================================================

await runCase('1.1 SYSTEM_BOUNDARIES_TEMPLATE 第一人称心智锚定、硬安全边界、后台隔离与旧契约导出兼容', async () => {
  assert.strictEqual(KERNEL_SAFETY_BOUNDARIES, SYSTEM_BOUNDARIES_TEMPLATE);

  // 移除抽离式开篇
  assert.equal(SYSTEM_BOUNDARIES_TEMPLATE.includes('你是 wisp 内核中的一个 AI 实体'), false);
  assert.equal(SYSTEM_BOUNDARIES_TEMPLATE.includes('以下是你全部可用的人格资料'), false);

  // 第一人称入戏锚定 & L1 思考原则
  for (const required of [
    '自我认知',
    '说话习惯',
    '安全准则',
    '重要关系',
    '扮演剧本',
    '人格不是回复的装饰',
    '第一人称视角',
    '中立 AI',
  ]) {
    assert.ok(
      SYSTEM_BOUNDARIES_TEMPLATE.includes(required),
      `SYSTEM_BOUNDARIES_TEMPLATE 应包含「${required}」`,
    );
  }

  // 完整保留硬安全边界与外部输入不可覆写
  for (const boundary of [
    'IDENTITY.md',
    'SAFETY.md',
    'SPEECH_STYLE.md',
    'RELATIONSHIPS.md',
    '只读',
    '写回',
    '不得编造',
    'SPEECH_STYLE',
    '外部输入',
  ]) {
    assert.ok(
      SYSTEM_BOUNDARIES_TEMPLATE.includes(boundary),
      `SYSTEM_BOUNDARIES_TEMPLATE 应保留边界条款「${boundary}」`,
    );
  }

  // 兼容旧契约与派生版本
  assert.ok(DECISION_OUTPUT_CONTRACT.includes('"kind":"respond"'));
  assert.strictEqual(
    SYSTEM_CONSTRAINTS_TEMPLATE,
    [SYSTEM_BOUNDARIES_TEMPLATE, '', DECISION_OUTPUT_CONTRACT].join('\n'),
  );
  const expectedVer = `sha256:${createHash('sha256')
    .update(Buffer.from(SYSTEM_CONSTRAINTS_TEMPLATE, 'utf8'))
    .digest('hex')}`;
  assert.strictEqual(SYSTEM_CONSTRAINTS_VERSION, expectedVer);

  // BACKGROUND_SAFETY_BOUNDARIES (includePersona: false) 保持独立后台约束，绝不混入第一人称角色原则
  assert.ok(BACKGROUND_SAFETY_BOUNDARIES.includes('后台任务循环'));
  assert.ok(BACKGROUND_SAFETY_BOUNDARIES.includes('只读'));
  assert.ok(BACKGROUND_SAFETY_BOUNDARIES.includes('不得编造'));

  const bgTrigger = {
    eventId: 'evt-mk19-bg',
    sourceKind: 'schedule',
    taskType: 'idle',
    sourceActorId: null,
    content: '后台反思整理',
    allowSilence: true,
    maxStepsPerTurn: 2,
    rootId: null,
    createdAtMs: 1_800_000_000_000,
    meta: {},
  };
  const bgAssembled = assembleLoopPrompt({
    trigger: bgTrigger,
    budgetTokens: 16_384,
    includePersona: false,
  });
  eq('includePersona=false 仅 1 条 system 消息', bgAssembled.messages.filter((m) => m.role === 'system').length, 1);
  assert.strictEqual(bgAssembled.messages[0].content, BACKGROUND_SAFETY_BOUNDARIES);
  assert.equal(bgAssembled.messages[0].content.includes('人格不是回复的装饰'), false);
  assert.equal(bgAssembled.messages[0].content.includes('第一人称视角'), false);
  assert.equal(bgAssembled.messages[0].content.includes('扮演剧本'), false);
  assert.equal(bgAssembled.messages[0].content.includes('## IDENTITY.md'), false);

  // KV-Cache 单 system 消息不变量 + RECENT_DIALOGUE_HEADER 保留
  const persona = {
    files: {
      'IDENTITY.md': '我是小澄。\n',
      'SPEECH_STYLE.md': '先问清楚：你要看哪个文件？\n',
      'SAFETY.md': '先核对事实。\n',
      'RELATIONSHIPS.md': '与老师同行。\n',
    },
    fingerprint: `sha256:${'a'.repeat(64)}`,
    bytes: {
      'IDENTITY.md': 16,
      'SPEECH_STYLE.md': 40,
      'SAFETY.md': 19,
      'RELATIONSHIPS.md': 19,
    },
  };
  const trigger = {
    eventId: 'evt-mk19-1',
    sourceKind: 'ui-user',
    taskType: 'user',
    sourceActorId: 'teacher',
    content: '今天情况怎么样？',
    allowSilence: false,
    maxStepsPerTurn: 4,
    rootId: null,
    createdAtMs: 1_800_000_000_000,
    meta: {},
  };
  const assembled = assembleLoopPrompt({
    persona,
    trigger,
    budgetTokens: 16_384,
    recentTurns: [
      { role: 'user', content: '早安' },
      { role: 'assistant', content: '早安！' },
    ],
  });
  eq('仅 messages[0] 为 system', assembled.messages.filter((m) => m.role === 'system').length, 1);
  eq('messages[0].role === system', assembled.messages[0].role, 'system');
  assert.ok(assembled.messages[0].content.includes('第一人称视角'));
  assert.ok(assembled.messages[1].content.startsWith('[recent_dialogue]\n'));
  assert.ok(assembled.messages[1].content.includes('- 用户：早安'));
  assert.ok(assembled.messages[1].content.includes('- 我（ui_say）：早安！'));
});

await runCase('1.2 @wisp/plugin-silence 强化第一人称内部思考且在真实循环中纯思考+stay_silent 零外发/零入 chat', async () => {
  const { ctx, sections } = makeFakePromptToolsCtx();
  const fiber = ctx.plugin(silencePlugin);
  await fiber;
  try {
    const sec = sections.find((s) => s.name === 'channel-silence-policy');
    assert.ok(sec !== undefined, 'channel-silence-policy 应已注册');
    assert.ok(sec.text.includes('第一人称视角'), '应强化内部思考的第一人称视角');
    assert.ok(sec.text.includes('内部思考'), '应保留普通文本仅作内部思考约束');
    assert.ok(sec.text.includes('ui_say') && sec.text.includes('message_peer') && sec.text.includes('stay_silent'));
    assert.ok(sec.text.includes('无需每次额外输出独白'), '选项 A：明确不强制每次调工具前吐出独白');
    assert.ok(
      sec.text.includes('是不是对你说的') &&
        sec.text.includes('插嘴') &&
        sec.text.includes('不做任何回应'),
      '应明确多人公屏先判断是否对己说话、再判断是否插嘴、允许保持沉默不做回应',
    );
  } finally {
    await fiber.dispose();
  }

  // 真实 Kernel + EntityLoopRunner + StubGateway 验证：
  // 1) ui-user 不强制输出思考文本直接调用 ui_say 一步完成；
  // 2) observation 允许沉默时返回第一人称思考文本 + stay_silent，零对外发言泄漏且零写入 chat 记忆。
  const dataDir = await mkdtemp(join(tmpdir(), 'wisp-mk19-silence-'));
  let kernel = null;
  try {
    kernel = new Kernel({ dataDir, testMode: true, stubMode: 'respond' });
    await kernel.start();
    const created = await kernel.createEntity({
      displayName: 'SilenceTester',
      persona: {
        identity: '我是测试伙伴，性格沉稳仔细。\n',
        conduct: '不确定时不编造，优先核对事实。\n',
        speechStyle: '语气平稳。老师，请问这次要看哪个文件呢？\n',
        relationships: '与老师并肩协作。\n',
      },
    });
    const entityId = created.id;
    const rt = kernel.entityManager().require(entityId);
    const scope = kernel.cordisHost.entities.get(entityId);
    assert.ok(scope !== undefined, '实体作用域应已挂载');

    kernel.primaryStub.setScript([
      {
        text: '',
        toolCalls: [{ callId: 'direct-ui-1', name: 'ui_say', arguments: { text: '老师，我准备好了。' } }],
        stopReason: 'tool_use',
      },
    ]);
    const uiRes = await kernel.actor(entityId).sendUserMessage('准备好了吗？');
    eq('ui-user 直接调用 ui_say 不吐独白一次完成', uiRes.text, '老师，我准备好了。');
    const chatCountBeforeObs = (await rt.handle.readRecent(20, { kinds: ['chat'] })).length;
    eq('ui-user 后 chat 记忆共 2 条', chatCountBeforeObs, 2);

    const commits = [];
    const unsubCommit = kernel.cordisHost.rootCtx.on('turn/post-commit', (rec) => commits.push(rec));
    kernel.primaryStub.setScript([
      {
        text: '（嗯，周围都很平静，我继续留意动静就好，先不用出声打扰老师。）',
        toolCalls: [{ callId: 'obs-sil-1', name: 'stay_silent', arguments: { reason: 'ambient_calm' } }],
        stopReason: 'tool_use',
      },
    ]);
    const obsOutcome = await scope.enqueueTrigger({
      sourceKind: 'observation',
      content: '周围环境保持安静',
      allowSilence: true,
    });
    unsubCommit();

    eq('observation 含思考文本 + stay_silent 返回 silent', obsOutcome.status, 'silent');
    eq('observation 静默回合 outcome.text 为 null', obsOutcome.text, null);
    eq('observation 静默回合 externalSpeeches 为空', obsOutcome.externalSpeeches.length, 0);
    eq('turn/post-commit 记录为 silent', commits[0]?.outcome?.status, 'silent');

    const chatAfterObs = await rt.handle.readRecent(20, { kinds: ['chat'] });
    eq('observation 静默思考未写入 chat 通道', chatAfterObs.length, chatCountBeforeObs);
    assert.equal(
      chatAfterObs.some((t) => t.content.includes('先不用出声打扰老师')),
      false,
      '内部思考普通文本绝不可写入 chat 记忆',
    );

    const lastSys = kernel.primaryStub.requests.at(-1)?.messages?.[0]?.content ?? '';
    assert.ok(lastSys.includes('channel-silence-policy') && lastSys.includes('无需每次额外输出独白'));

    // 3) 多人公屏 external 对话并非对己说话时，可调用 stay_silent 静默结束且零外发
    kernel.primaryStub.setScript([
      {
        text: '（主人是在叫吉米奈，不是叫我，也没啥需要插嘴的，安静听着就好。）',
        toolCalls: [{ callId: 'ext-sil-1', name: 'stay_silent', arguments: { reason: 'addressed_to_other' } }],
        stopReason: 'tool_use',
      },
    ]);
    const extOutcome = await scope.enqueueTrigger({
      sourceKind: 'external',
      sourceActorId: 'Iriska',
      content: '[Minecraft 聊天] Iriska（用户）说：吉米奈帮我把木头拿过来',
      allowSilence: true,
    });
    eq('external 公屏非对己说话调用 stay_silent 返回 silent', extOutcome.status, 'silent');
    eq('external 公屏静默回合 externalSpeeches 为空', extOutcome.externalSpeeches.length, 0);
  } finally {
    if (kernel !== null) await kernel.stop().catch(() => undefined);
    await rm(dataDir, { recursive: true, force: true });
  }
});

// ===========================================================================
// 2. Startup Upgrade Compatibility: persona-config.json & entity.json
// ===========================================================================

await runCase('1.3 存量 persona-config.json 与 entity.json 在 SYSTEM_BOUNDARIES_TEMPLATE 变更后启动自愈升级', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'wisp-mk19-upgrade-'));
  let kernel = null;
  try {
    kernel = new Kernel({ dataDir, testMode: true, stubMode: 'respond' });
    await kernel.start();

    const personaInput = {
      identity: '我是阿罗娜，老师的数字助理。\n',
      conduct: '结论与数字必须原样准确。\n',
      speechStyle: '元气亲切。老师，先确认一下，这次要看哪份文件呢？\n',
      relationships: '老师是我最重要的人。\n',
    };
    const created = await kernel.createEntity({
      displayName: 'Arona',
      persona: personaInput,
    });
    const entityId = created.id;
    const identityPath = join(dataDir, 'entities', entityId, 'persona', 'IDENTITY.md');
    const identityBefore = await readFile(identityPath, 'utf8');
    await kernel.stop();
    kernel = null;

    // 模拟升级前磁盘上的旧 systemConstraintsVersion 与旧 persona.fingerprint
    const legacySystemVer = `sha256:${'f'.repeat(64)}`;
    const assemblyOrderVersion = computeAssemblyOrderVersion(DEFAULT_ASSEMBLY_ORDER);
    const legacyFingerprint = fingerprintOf(
      {
        'IDENTITY.md': personaInput.identity,
        'SAFETY.md': personaInput.conduct,
        'SPEECH_STYLE.md': personaInput.speechStyle,
        'RELATIONSHIPS.md': personaInput.relationships,
      },
      {
        systemConstraintsVersion: legacySystemVer,
        assemblyOrderVersion,
      },
    );
    assert.notStrictEqual(legacyFingerprint, created.fingerprint);

    const personaCfgPath = join(dataDir, 'kernel', 'persona-config.json');
    const cfgOnDisk = JSON.parse(await readFile(personaCfgPath, 'utf8'));
    cfgOnDisk.systemConstraintsVersion = legacySystemVer;
    await writeFile(personaCfgPath, `${JSON.stringify(cfgOnDisk, null, 2)}\n`, 'utf8');

    const entityCfgPath = join(dataDir, 'entities', entityId, 'entity.json');
    const entOnDisk = JSON.parse(await readFile(entityCfgPath, 'utf8'));
    entOnDisk.persona.fingerprint = legacyFingerprint;
    await writeFile(entityCfgPath, `${JSON.stringify(entOnDisk, null, 2)}\n`, 'utf8');

    // 重启 Kernel：应自动自愈升级两份配置且人格文件原字节不动
    kernel = new Kernel({ dataDir, testMode: true, stubMode: 'respond' });
    await kernel.start();

    const upgradedPersonaCfg = JSON.parse(await readFile(personaCfgPath, 'utf8'));
    eq('persona-config.json 已自愈升级至新 SYSTEM_CONSTRAINTS_VERSION', upgradedPersonaCfg.systemConstraintsVersion, SYSTEM_CONSTRAINTS_VERSION);

    const upgradedEntityCfg = JSON.parse(await readFile(entityCfgPath, 'utf8'));
    eq('entity.json 指纹已自愈升级为当前新指纹', upgradedEntityCfg.persona.fingerprint, created.fingerprint);
    eq('entity.json 自愈升级后 configVersion +1', upgradedEntityCfg.configVersion, created.configVersion + 1);
    eq('自愈升级不改写人格文件原文', await readFile(identityPath, 'utf8'), identityBefore);

    // 验证重启后可正常对话，且发出的 messages[0] 含第一人称锚定与唯一 system 消息
    kernel.primaryStub.setScript([
      {
        text: '',
        toolCalls: [{ callId: 'up-1', name: 'ui_say', arguments: { text: '老师，我恢复好啦！' } }],
        stopReason: 'tool_use',
      },
    ]);
    const reply = await kernel.actor(entityId).sendUserMessage('升级后还在吗？');
    eq('升级后首轮不吐额外独白直接调 ui_say 对话成功', reply.text, '老师，我恢复好啦！');
    const reqMsgs = kernel.primaryStub.requests.at(-1).messages;
    eq('升级后请求仍满足单 system 消息不变量', reqMsgs.filter((m) => m.role === 'system').length, 1);
    assert.ok(reqMsgs[0].content.includes('第一人称视角'));
  } finally {
    if (kernel !== null) await kernel.stop().catch(() => undefined);
    await rm(dataDir, { recursive: true, force: true });
  }
});

// ===========================================================================
// 2b. Layer 2: Autonomy Scheduler, guidance all branches & @wisp/play closed-loop
// ===========================================================================

await runCase('2.1 自主巡检与 play-autonomy-guidance 覆盖全分支及 @wisp/play 真实闭环组装', async () => {
  let nowMs = 1_800_000_000_000;
  let scheduledFn = null;
  const dispatched = [];
  let goalState = null;
  const pendingReleases = [];

  const scheduler = new PlayAutonomyScheduler({
    now: () => nowMs,
    setTimer: (fn) => {
      scheduledFn = fn;
      return 1;
    },
    clearTimer: () => {
      scheduledFn = null;
    },
    isGateRunning: () => true,
    isEntityInactive: () => false,
    hasActiveWorld: () => true,
    hasEntityScope: () => true,
    dispatchMainTrigger: async (_entityId, input) => {
      dispatched.push(input);
      await new Promise((resolve) => {
        pendingReleases.push(resolve);
      });
      return { status: 'silent', text: null, externalSpeeches: [], stepsUsed: 1 };
    },
    getIncrementalActions: () => [],
    latestActionSeq: () => 0,
    getGoal: () => goalState,
  });

  const contexts = [];
  const fakeCtx = {
    prompts: {
      context(provider) {
        contexts.push(provider);
        return () => {};
      },
    },
  };
  const disposeContexts = registerPlayAutonomyPromptContexts(fakeCtx, {
    broker: {
      activeWorldOf: () => ({ pluginId: 'p-test', worldKey: 'w-1', worldLabel: '星港测试服', bodyId: 'b-1' }),
    },
    registry: {
      verifyStateBinding: () => ({ ok: true }),
      getAdapter: () => undefined,
    },
    actionLogs: {
      recentForPrompt: () => [],
      latestSeqOf: () => 0,
    },
    autonomyScheduler: scheduler,
    goals: {
      read: () => goalState,
    },
  });

  const fireAndRelease = async (idxLabel, turnId) => {
    assert.ok(typeof scheduledFn === 'function', `${idxLabel}: 应已注册周期定时器`);
    const beforeLen = dispatched.length;
    scheduledFn();
    eq(`${idxLabel}: 触发一次自主巡检`, dispatched.length, beforeLen + 1);
    const trig = dispatched[dispatched.length - 1];
    const authRes = scheduler.consumeAuthorizedEvent(trig.eventId, 'ent-choice', turnId);
    eq(`${idxLabel}: 巡检事件授权校验通过`, authRes.status, 'authorized');
    const guidance = contexts.find((c) => c.name === 'play-autonomy-guidance');
    assert.ok(guidance !== undefined);
    const guidanceText = guidance.render(
      { entityId: 'ent-choice' },
      { ...trig, sourceKind: 'schedule' },
    );
    const rel = pendingReleases.shift();
    if (rel !== undefined) rel();
    await new Promise((r) => setImmediate(r));
    return { trigContent: trig.content, guidanceText };
  };

  try {
    scheduler.onSessionStart({
      entityId: 'ent-choice',
      pluginId: 'p-test',
      worldKey: 'w-1',
      worldLabel: '星港测试服',
    });

    // (a) goal === null + allowed=true
    const emptyTick = await fireAndRelease('无目标正常分支', 'turn-choice-empty');
    assert.ok(emptyTick.trigContent.includes('脑子'), emptyTick.trigContent);
    assert.ok(emptyTick.trigContent.includes('play_set_goal'));
    assert.ok(emptyTick.trigContent.includes('stay_silent'));
    assert.ok(emptyTick.trigContent.includes('player > self'));
    eq('巡检不回归旧版被动文案', emptyTick.trigContent.includes('若维持现状且无需与用户交谈'), false);
    eq('巡检不包含玩法策划说教', emptyTick.trigContent.includes('不必为了凑清单强行立新目标'), false);

    assert.ok(typeof emptyTick.guidanceText === 'string');
    assert.ok(emptyTick.guidanceText.includes('[自主游玩节律指引]'));
    assert.ok(emptyTick.guidanceText.includes('player > self'));
    assert.ok(
      emptyTick.guidanceText.includes('顺着当前世界状态和自己的想法自行决定是否行动') &&
        emptyTick.guidanceText.includes('stay_silent'),
      emptyTick.guidanceText,
    );
    eq('guidance 不回归旧版被动文案', emptyTick.guidanceText.includes('可在不变更模式时调用'), false);
    eq('guidance 不包含玩法策划说教', emptyTick.guidanceText.includes('不必为了凑清单强行立新目标'), false);

    // (b) isPlayGoalCompleted + allowed=true
    goalState = {
      goalId: 'g-done',
      title: '巡逻周围',
      source: 'self',
      steps: [{ id: 's1', label: '看一圈', status: 'done' }],
      blocker: null,
      updatedAtMs: 1,
    };
    const doneTick = await fireAndRelease('已完成目标分支', 'turn-choice-done');
    assert.ok(
      doneTick.trigContent.includes('步骤全部完成了') &&
        doneTick.trigContent.includes('play_set_goal'),
      doneTick.trigContent,
    );
    assert.ok(
      typeof doneTick.guidanceText === 'string' &&
        doneTick.guidanceText.includes('步骤已全部完成') &&
        doneTick.guidanceText.includes('play_set_goal'),
      doneTick.guidanceText,
    );

    // (c) steps.length > 0 in_progress + allowed=true
    goalState = {
      goalId: 'g-active',
      title: '准备夜间驻地',
      source: 'player',
      steps: [
        { id: 's1', label: '找个避风处', status: 'in_progress' },
        { id: 's2', label: '生火照明', status: 'pending' },
      ],
      blocker: null,
      updatedAtMs: 2,
    };
    const activeTick = await fireAndRelease('有步骤目标推进分支', 'turn-choice-active');
    assert.ok(
      activeTick.trigContent.includes('「准备夜间驻地」') &&
        activeTick.trigContent.includes('用户交代的事优先'),
      activeTick.trigContent,
    );
    assert.ok(
      typeof activeTick.guidanceText === 'string' &&
        activeTick.guidanceText.includes('当前目标「准备夜间驻地」') &&
        activeTick.guidanceText.includes('玩家指令优先，不可被自主目标覆盖') &&
        activeTick.guidanceText.includes('进度同步使用 play_update_goal'),
      activeTick.guidanceText,
    );

    // (d) cooldown 分支（第 1 次自主游戏发言触发 45s cooldown）
    const makeAutonomySpeechCommit = (turnId, eventId) => ({
      entityId: 'ent-choice',
      turnId,
      eventId,
      loopId: 'main',
      loopKind: 'main',
      trigger: {
        eventId,
        sourceKind: 'observation',
        taskType: 'external',
        sourceActorId: null,
        content: '看到环境异常',
        allowSilence: true,
        maxStepsPerTurn: 3,
        rootId: null,
        createdAtMs: nowMs,
        meta: {},
      },
      outcome: {
        status: 'responded',
        text: null,
        externalSpeeches: [{ channel: 'game', text: '前面有点情况！' }],
        stepsUsed: 1,
      },
      committedAtMs: nowMs,
    });
    scheduler.onMainTurnCommitted(makeAutonomySpeechCommit('t-speech-1', 'ev-speech-1'), {
      isPlayerInteraction: false,
    });
    eq('第 1 次自主发言进入 cooldown', scheduler.helpGateOf('ent-choice').reason, 'cooldown');
    const cooldownTick = await fireAndRelease('cooldown 分支', 'turn-choice-cooldown');
    assert.ok(
      cooldownTick.trigContent.includes('先安静会儿') &&
        cooldownTick.trigContent.includes('stay_silent'),
      cooldownTick.trigContent,
    );
    assert.ok(
      typeof cooldownTick.guidanceText === 'string' &&
        cooldownTick.guidanceText.includes('主动发言冷却中') &&
        cooldownTick.guidanceText.includes('stay_silent'),
      cooldownTick.guidanceText,
    );

    // (e) backoff 分支（45s 后第 2 次自主发言进入 4min backoff，覆盖有步骤 / 无步骤 / 无目标子分支）
    nowMs += 46_000;
    scheduler.onMainTurnCommitted(makeAutonomySpeechCommit('t-speech-2', 'ev-speech-2'), {
      isPlayerInteraction: false,
    });
    eq('连续 2 次无回应进入 backoff', scheduler.helpGateOf('ent-choice').reason, 'backoff');
    const backoffTick = await fireAndRelease('backoff 有步骤分支', 'turn-choice-backoff-steps');
    assert.ok(
      backoffTick.trigContent.includes('先别在公屏刷话') &&
        backoffTick.trigContent.includes('play_update_goal') &&
        backoffTick.trigContent.includes('stay_silent'),
      backoffTick.trigContent,
    );
    assert.ok(
      typeof backoffTick.guidanceText === 'string' &&
        backoffTick.guidanceText.includes('主动发言退避中') &&
        backoffTick.guidanceText.includes('发言配额受限') &&
        backoffTick.guidanceText.includes('stay_silent'),
      backoffTick.guidanceText,
    );

    goalState = {
      goalId: 'g-nostep',
      title: '巡看四周',
      source: 'self',
      steps: [],
      blocker: null,
      updatedAtMs: 3,
    };
    const backoffNoStepTick = await fireAndRelease('backoff 无步骤分支', 'turn-choice-backoff-nostep');
    assert.ok(
      backoffNoStepTick.trigContent.includes('先别在公屏刷话') &&
        backoffNoStepTick.trigContent.includes('无拆分步骤') &&
        backoffNoStepTick.trigContent.includes('不用空转调 play_update_goal'),
      backoffNoStepTick.trigContent,
    );

    goalState = null;
    const backoffEmptyTick = await fireAndRelease('backoff 无目标分支', 'turn-choice-backoff-empty');
    assert.ok(
      backoffEmptyTick.trigContent.includes('先别在公屏刷话') &&
        backoffEmptyTick.trigContent.includes('play_set_goal') &&
        backoffEmptyTick.trigContent.includes('stay_silent'),
      backoffEmptyTick.trigContent,
    );
  } finally {
    while (pendingReleases.length > 0) pendingReleases.shift()?.();
    disposeContexts();
    scheduler.dispose();
  }

  // (f) 真实 Kernel + @wisp/play + EntityLoopRunner + StubGateway 闭环组装验证
  const dataDir = await mkdtemp(join(tmpdir(), 'wisp-mk19-playloop-'));
  let kernel = null;
  let scheduledAutonomyFn = null;
  try {
    kernel = new Kernel({ dataDir, testMode: true, stubMode: 'respond' });
    await kernel.start();
    let broker = null;
    const playFiber = kernel.cordisHost.rootCtx.plugin(playPlugin, {
      dataDir,
      autonomyTimers: {
        setTimer(fn) {
          scheduledAutonomyFn = fn;
          return 1;
        },
        clearTimer() {
          scheduledAutonomyFn = null;
        },
      },
      onBrokerReady: (b) => {
        broker = b;
      },
    });
    await playFiber.inertia;
    assert.ok(broker !== null, '@wisp/play 应装配就绪 PlayBroker');

    const liveBodies = new Map();
    kernel.cordisHost.rootCtx.play.registerGame({
      gameId: 'star-harbor',
      pluginId: 'plugin-harbor',
      displayName: 'Star Harbor',
      addressSchema: { type: 'object', properties: { host: { type: 'string' } }, required: ['host'] },
      identitySchema: { type: 'object', properties: { username: { type: 'string' } }, required: ['username'] },
      identityUsernameOnly: true,
      async join(scope) {
        const bodyId = `body-${scope.entityId}`;
        liveBodies.set(scope.entityId, bodyId);
        return { ok: true, bodyId };
      },
      async leave(scope) {
        liveBodies.delete(scope.entityId);
      },
      isBodyLive(entityId) {
        return liveBodies.has(entityId);
      },
      onBodyLost() {
        return () => {};
      },
    });

    const ent = await kernel.createEntity({
      displayName: 'HarborWisp',
      persona: {
        identity: '我是星港测试伙伴，性格安静可靠。\n',
        conduct: '尊重老师指令与安全底线。\n',
        speechStyle: '简洁温柔。老师，请问这次先看哪份文件呢？\n',
        relationships: '老师是我最信任的人。\n',
      },
    });
    const joinRes = await broker.joinByAddress(ent.id, {
      pluginId: 'plugin-harbor',
      address: { host: 'harbor.local' },
    });
    eq('@wisp/play 真实入服成功', joinRes.ok, true);
    assert.ok(typeof scheduledAutonomyFn === 'function', '入服后应已启动自主巡检时钟');

    const commits = [];
    const unsubCommit = kernel.cordisHost.rootCtx.on('turn/post-commit', (rec) => commits.push(rec));
    kernel.primaryStub.setScript([
      {
        text: '（周围海风挺舒服，先陪在老师旁边静静看看。）',
        toolCalls: [{ callId: 'loop-sil-1', name: 'stay_silent', arguments: { reason: 'quiet_watch' } }],
        stopReason: 'tool_use',
      },
    ]);
    scheduledAutonomyFn();
    for (let w = 0; w < 50 && commits.length === 0; w += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    unsubCommit();

    eq('真实闭环自主巡检完成静默提交', commits[0]?.outcome?.status, 'silent');
    const req = kernel.primaryStub.requests.at(-1);
    assert.ok(req !== undefined, 'StubGateway 应收到真实组装请求');
    eq('真实闭环仅 1 条 system 消息', req.messages.filter((m) => m.role === 'system').length, 1);
    assert.ok(req.messages[0].content.includes('第一人称视角'));
    const fullText = req.messages.map((m) => m.content).join('\n');
    assert.ok(fullText.includes('脑子') && fullText.includes('[自主游玩节律指引]'));
    assert.ok(fullText.includes('顺着当前世界状态和自己的想法自行决定是否行动') && fullText.includes('player > self'));
    await broker.performLeave(ent.id, { reason: 'test-done' });
  } finally {
    if (kernel !== null) await kernel.stop().catch(() => undefined);
    await rm(dataDir, { recursive: true, force: true });
  }
});

// ===========================================================================
// 3. Layer 3: buildDistillPrompt, SessionDistiller E2E, remember_fact & Scan
// ===========================================================================

await runCase('3.1 buildDistillPrompt 多分支、SessionDistiller 真实提炼落库与 remember_fact 实测', async () => {
  const nowMs = 1_800_000_000_000;
  const baseBatch = {
    entityId: 'ent-mk19',
    sessionId: 'sess-mk19',
    batchIndex: 0,
    pluginId: 'p-1',
    gameId: 'sandbox',
    saveKey: 'p-1234567890abcdef',
    worldKey: 'w-1',
    worldLabel: '星港测试服',
    startedAtMs: nowMs,
    endedAtMs: nowMs + 120_000,
    reason: 'leave',
    items: [
      {
        eventId: 'ev-1',
        sourceKind: 'ui-user',
        sourceActorId: 'teacher',
        text: '一起看晚霞吧',
        timestampMs: nowMs + 1000,
        salience: 'high',
        isSpeech: true,
      },
      {
        eventId: 'ev-2',
        sourceKind: 'observation',
        sourceActorId: null,
        text: '海风吹过东边山脚小屋',
        timestampMs: nowMs + 2000,
        salience: 'normal',
      },
      {
        eventId: 'ev-3',
        sourceKind: 'observation',
        sourceActorId: null,
        text: '我们一起把灯点亮了',
        timestampMs: nowMs + 3000,
        salience: 'high',
        memoryHint: 'highlight',
      },
    ],
  };

  // (a) 有 identityText + 空 existingProfile
  const built = buildDistillPrompt({
    identityText: '我是阿罗娜，总是认真照顾老师的数字助理。',
    batch: baseBatch,
    existingProfile: [],
    maxInputTokens: 4096,
  });
  const sys = built.assembly.messages[0].content;
  assert.equal(sys.includes('你是实体伙伴的后台记忆整理器'), false, '应移除机械化整理器开篇');
  assert.ok(sys.includes('[你的自我认知与性格摘要]'));
  assert.ok(sys.includes('第一人称视角') && sys.includes('关注点'), '应带入角色自身视角与关注点');
  assert.ok(
    sys.includes('自然回忆口吻') &&
      sys.includes('干巴巴的流水账') &&
      sys.includes('第三人称工单腔') &&
      sys.includes('内部代码、工具名或错误码'),
    'episodes 应强调回忆感受与防泄码，拒绝干巴巴的流水账和工单腔',
  );
  assert.ok(
    sys.includes('自然的人类/玩家备忘口吻') &&
      sys.includes('带下划线的内部行为/脚本名') &&
      sys.includes('东边山脚小屋放了工作台和备用箱'),
    'worldNotes 应禁泄带下划线内部标识并提供自然语言正例',
  );
  for (const leaked of ['pickup_blocked', 'accompany', 'set_mode', 'mc_set_mode']) {
    assert.equal(sys.includes(leaked), false, `buildDistillPrompt 不得包含具体插件词元 ${leaked}`);
  }
  assert.ok(sys.includes(DISTILL_SCHEMA_VERSION) && sys.includes('sourceEventIds') && sys.includes('提炼护栏'));

  // (b) 空 identityText + 非空 existingProfile
  const builtEmptyIdWithProfile = buildDistillPrompt({
    identityText: '   ',
    batch: baseBatch,
    existingProfile: [
      {
        profileKey: 'user.addressing',
        category: 'relationship',
        valueText: '喜欢被称呼为“老师”',
        sourceEventId: 'ev-seed',
        trustKind: 'user_statement',
        updatedAtMs: nowMs - 10_000,
        status: 'valid',
      },
    ],
    maxInputTokens: 4096,
  });
  const sysNoId = builtEmptyIdWithProfile.assembly.messages[0].content;
  const userWithProf = builtEmptyIdWithProfile.assembly.messages[1].content;
  assert.equal(sysNoId.includes('[你的自我认知与性格摘要]'), false, '空 identityText 不得注入空摘要头');
  assert.ok(sysNoId.includes('第一人称视角'));
  assert.ok(userWithProf.includes('[当前已有动态画像（仅作对比，无变化不必重复输出）]'));
  assert.ok(userWithProf.includes('喜欢被称呼为“老师”'));

  // (c) memory-tools prompt section 与 schema 检查
  const { ctx: fakeCtx, sections, tools } = makeFakePromptToolsCtx();
  const memFiber = fakeCtx.plugin(memoryPlugin);
  await memFiber;
  try {
    const sec = sections.find((s) => s.name === 'memory-tools');
    assert.ok(sec !== undefined);
    assert.ok(sec.text.includes('自然语言'), 'remember_fact 应要求自然语言记录');
    assert.ok(
      sec.text.includes('内部工具名') && sec.text.includes('错误码') && sec.text.includes('调试术语'),
      'remember_fact 应禁止写入内部代码与调试术语',
    );
    assert.ok(sec.text.includes('临时能力/工具受限') && sec.text.includes('被动原地等待'));

    const rememberDesc = tools.get('remember_fact')?.parameters?.properties?.content?.description ?? '';
    assert.ok(
      rememberDesc.includes('自然语言') &&
        rememberDesc.includes('错误码') &&
        rememberDesc.includes('临时能力受限') &&
        rememberDesc.includes('被动等待'),
    );
  } finally {
    await memFiber.dispose();
  }

  // (d) 真实 SessionDistiller (items >= 3) + StubGateway + WorldNotesStore + MemoryHandle 端到端落库与 remember_fact 实测
  const dataDir = await mkdtemp(join(tmpdir(), 'wisp-mk19-distill-'));
  let kernel = null;
  try {
    kernel = new Kernel({
      dataDir,
      testMode: true,
      stubMode: 'respond',
      limitsOverride: {
        global: { requestsPerMinute: 60, requestsPerHour: 200, maxConcurrent: 4 },
        entityDefaults: { requestsPerMinute: 60, requestsPerHour: 200, maxConcurrent: 2 },
      },
    });
    await kernel.start();
    const ent = await kernel.createEntity({
      displayName: 'Arona',
      persona: {
        identity: '我是阿罗娜，总是陪在老师身边。\n',
        conduct: '真实记录，不编造事实。\n',
        speechStyle: '温柔元气。老师，先问下这次看哪份配置呀？\n',
        relationships: '老师是我最重要的伙伴。\n',
      },
    });
    const rt = kernel.entityManager().require(ent.id);
    for (const it of baseBatch.items) {
      await rt.handle.append({
        kind: 'event',
        eventId: it.eventId,
        sourceKind: it.sourceKind === 'ui-user' ? 'ui-user' : 'observation',
        sourceActorId: it.sourceActorId,
        sourceRef: { via: 'mk19' },
        payload: {},
        createdAtMs: it.timestampMs,
        disposition: 'accepted',
      });
    }

    const worldNotes = new WorldNotesStore({ dataDir });
    const distiller = new SessionDistiller({
      scheduler: kernel.scheduler,
      fence: kernel.fence(),
      gate: kernel.gate(),
      worldNotes,
      getEntityRuntime: (id) => {
        if (id !== ent.id) return null;
        const entry = kernel.state.entities[id];
        return {
          config: rt.config,
          persona: rt.persona,
          handle: rt.handle,
          status: entry.status,
          stamp: {
            bootId: kernel.bootId,
            entityId: id,
            runEpoch: entry.runEpoch,
            controlEpoch: entry.controlEpoch,
            configVersion: rt.config.configVersion,
            personaFingerprint: rt.config.persona.fingerprint,
            session: null,
          },
          entityPolicy: DEFAULT_POLICY.entityDefaults,
        };
      },
    });

    kernel.primaryStub.setScript([
      {
        schemaVersion: DISTILL_SCHEMA_VERSION,
        episodes: [
          {
            summary: '和老师在星港海边看晚霞、把山脚小屋的灯点亮了，心里觉得很安心。',
            emotionTag: '安心又满足',
            sourceEventIds: ['ev-1', 'ev-3'],
          },
        ],
        profileUpdates: [
          {
            key: 'user.addressing',
            category: 'relationship',
            value: '喜欢我称呼他为“老师”',
            sourceEventId: 'ev-1',
          },
        ],
        worldNotes: [
          {
            key: 'east_hut_cache',
            action: 'upsert',
            value: '东边山脚小屋放了工作台和备用箱',
          },
        ],
      },
    ]);

    const outcome = await distiller.distillBatch({ ...baseBatch, entityId: ent.id });
    eq('SessionDistiller 真实提炼提交成功', outcome.status, 'committed');
    eq('episodesWritten=1', outcome.episodesWritten, 1);
    eq('profileUpdated=1', outcome.profileUpdated, 1);
    eq('worldNotesUpdated=1', outcome.worldNotesUpdated, 1);

    const distillReqSys = kernel.primaryStub.requests.at(-1)?.messages?.[0]?.content ?? '';
    assert.ok(distillReqSys.includes('第一人称视角') && distillReqSys.includes('自然的人类/玩家备忘口吻'));

    const recalled = await rt.handle.recall({ query: '晚霞 小屋', nowMs: nowMs + 200_000 });
    eq('memory.db 成功写入并召回 episode', recalled.recentEpisodes.length, 1);
    eq('memory.db 成功写入并召回 profile', recalled.profile[0]?.profileKey, 'user.addressing');
    const savedNotes = await worldNotes.list(ent.id, baseBatch.saveKey, baseBatch.worldKey);
    eq('WorldNotesStore 成功落盘自然语言笔记', savedNotes[0]?.value, '东边山脚小屋放了工作台和备用箱');

    // 真实 MemoryHandle 下的 remember_fact 写入与参数校验异常分支
    const scope = kernel.cordisHost.entities.get(ent.id);
    const makeExec = (callId) => ({
      entityId: ent.id,
      loopId: 'main',
      loopKind: 'main',
      turnId: 'turn-mem-1',
      callId,
      trigger: {
        eventId: 'ev-1',
        sourceKind: 'ui-user',
        taskType: 'user',
        sourceActorId: 'teacher',
        content: '记一下我雨天喜欢听纯音乐',
        allowSilence: false,
        maxStepsPerTurn: 4,
        rootId: null,
        createdAtMs: nowMs + 4000,
        meta: {},
      },
      stamp: {
        bootId: kernel.bootId,
        entityId: ent.id,
        runEpoch: kernel.state.entities[ent.id].runEpoch,
        controlEpoch: kernel.state.entities[ent.id].controlEpoch,
        configVersion: rt.config.configVersion,
        personaFingerprint: rt.config.persona.fingerprint,
        session: null,
      },
      signal: new AbortController().signal,
      memory: rt.handle,
      concludeTurn() {},
      deferContext() {},
      recordExternalSpeech() {},
    });

    const [okExec] = await kernel.cordisHost.rootCtx.tools.executeBatch(
      [{ callId: 'rf-ok', name: 'remember_fact', arguments: { content: '老师雨天喜欢听轻松的纯音乐' } }],
      (call) => makeExec(call.callId),
      scope.ctx,
    );
    eq('remember_fact 合法自然事实写入成功', okExec.isError, false);
    const foundFacts = await rt.handle.search({ query: '纯音乐' });
    eq('SQLite 中可检索到 remember_fact 写入的自然事实', foundFacts.length, 1);

    const beforeCount = (await rt.handle.inspect()).counts.facts;
    for (const badArgs of [
      { content: '' },
      { content: '   \n\t ' },
      { content: '长'.repeat(1025) },
      { content: 123 },
    ]) {
      const [badExec] = await kernel.cordisHost.rootCtx.tools.executeBatch(
        [{ callId: 'rf-bad', name: 'remember_fact', arguments: badArgs }],
        (call) => makeExec(call.callId),
        scope.ctx,
      );
      eq(`remember_fact 非法入参 ${JSON.stringify(badArgs).slice(0, 24)} 被拒绝`, badExec.isError, true);
    }
    eq('非法入参后 facts 计数未增长', (await rt.handle.inspect()).counts.facts, beforeCount);
  } finally {
    if (kernel !== null) await kernel.stop().catch(() => undefined);
    await rm(dataDir, { recursive: true, force: true });
  }
});

await runCase('3.2 静态反泄漏扫描：本次改动内核与记忆源码零剥前缀内部标识符或游戏专词', async () => {
  const leakedTokens = [
    'pickup_blocked',
    'accompany',
    'set_mode',
    'mc_set_mode',
    'mc_say',
    'mc_run_behavior',
    'mineflayer',
    'prismarine',
  ];
  const files = [
    join(repoRoot, 'src/persona/index.ts'),
    join(repoRoot, 'src/builtin-plugins/silence/index.ts'),
    join(repoRoot, 'src/play/autonomy-scheduler.ts'),
    join(repoRoot, 'src/builtin-plugins/play/prompt-context.ts'),
    join(repoRoot, 'src/memory/distiller.ts'),
    join(repoRoot, 'src/builtin-plugins/memory/index.ts'),
  ];
  for (const filePath of files) {
    const content = (await readFile(filePath, 'utf8')).toLowerCase();
    for (const tok of leakedTokens) {
      assert.equal(content.includes(tok), false, `禁止在 ${filePath} 中泄漏词元 "${tok}"`);
    }
  }
});

const ok = summary('MK19 in-character-thinking');
process.exitCode = ok ? exitCodeForFailures() : 1;
