/**
 * C49：turns 通道隔离、原生 Tool Calling 记忆溯源（self_observation）与 readRecent 隔离边界测试。
 *
 * 覆盖（基于 Cordis + EntityLoopRunner 统一架构）：
 *   1. 写入 20 条真实桌面聊天后，再连续执行 30 次非聊天观察回合（含 stay_silent 与静默思考）并写入 body_event：
 *      - 桌面 readRecent(20) / readRecent(20, { kinds: ['chat'] }) 仍完整保留最近 20 条真实聊天，零挤出；
 *      - body_event 独立落入 turn_kind='body_event'，绝不污染桌面发送给模型的对话上下文；
 *   2. 外部渠道工具调用 `recordExternalSpeech` 后，实际说出口的话落入 `play_event` 通道且不污染桌面 `chat` 通道；
 *   3. `observation` 来源下调用 `remember_fact` 工具写入的事实由内核权威推导为 `self_observation`；
 *   4. `ui-user` / `peer` 路径正常走主循环且 `terminal-reply` 不调用模型；
 *   5. `MemoryHandle.readRecent` 严格拒绝跨实体/未知键（ownerId / entityId / 非法 kinds / 非纯对象）；
 *   6. 存量 v1 SQLite 库（无 turn_kind 列）原地补列兼容验证。
 */

import { randomUUID } from 'node:crypto';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { defineTool } from '@wisp/plugin-api';
import {
  check,
  eq,
  summary,
  exitCodeForFailures,
  makeDataDir,
  cleanup,
  PERSONA_OK,
} from './lib/harness.mjs';

const testsDir = fileURLToPath(new URL('.', import.meta.url));
const distDir = process.env['WISP_DIST']
  ? isAbsolute(process.env['WISP_DIST'])
    ? process.env['WISP_DIST']
    : resolve(testsDir, process.env['WISP_DIST'])
  : resolve(testsDir, '../dist');
const distImport = (relPath) => import(pathToFileURL(join(distDir, relPath)).href);

const dataDir = await makeDataDir('wisp-c49-iso-');
const { Kernel } = await distImport('kernel/kernel.js');
const { DEFAULT_POLICY } = await distImport('kernel/policy.js');
const { MemoryProvisioner } = await distImport('memory/index.js');

let kernel = null;

try {
  kernel = new Kernel({
    dataDir,
    testMode: true,
    limitsOverride: {
      ...DEFAULT_POLICY,
      global: { ...DEFAULT_POLICY.global, requestsPerMinute: 200, requestsPerHour: 2000 },
      entityDefaults: {
        ...DEFAULT_POLICY.entityDefaults,
        requestsPerMinute: 200,
        requestsPerHour: 2000,
      },
    },
  });
  await kernel.start();

  // 挂载一个轻量 Cordis 渠道插件工具，模拟游戏内渠道发言（经 recordExternalSpeech）
  const disposeGameSay = kernel.cordisHost.rootCtx.tools.register(
    defineTool({
      name: 'mock_game_say',
      description: '在模拟游戏世界内向玩家说一句话。',
      parameters: {
        type: 'object',
        properties: { text: { type: 'string', minLength: 1 } },
        required: ['text'],
        additionalProperties: false,
      },
      mode: 'write',
      loops: ['main'],
      async execute(args, exec) {
        exec.recordExternalSpeech({ channel: 'game', text: args.text });
        exec.concludeTurn();
        return { ok: true, channel: 'game', text: args.text };
      },
    }),
  );

  const manager = kernel.entityManager();
  const created = await kernel.createEntity({ displayName: 'CompanionA', persona: PERSONA_OK });
  const rt = manager.get(created.id);
  const actor = kernel.actor(created.id);
  const handle = rt.handle;
  const stub = kernel.primaryStub;

  // 1. 写入 20 条真实桌面聊天（10 组 user + assistant）
  const baseMs = Date.now() - 100_000;
  for (let i = 1; i <= 10; i += 1) {
    const evId = randomUUID();
    await handle.append({
      kind: 'event',
      eventId: evId,
      sourceKind: 'ui-user',
      sourceActorId: null,
      sourceRef: { via: 'seed-chat' },
      payload: { text: `桌面聊天问题-${i}` },
      createdAtMs: baseMs + i * 20,
      disposition: 'accepted',
    });
    await handle.append({
      kind: 'turn',
      turnId: randomUUID(),
      eventId: evId,
      role: 'user',
      content: `桌面聊天问题-${i}`,
      createdAtMs: baseMs + i * 20,
      requestId: null,
      turnKind: 'chat',
    });
    await handle.append({
      kind: 'turn',
      turnId: randomUUID(),
      eventId: evId,
      role: 'assistant',
      content: `桌面聊天回复-${i}`,
      createdAtMs: baseMs + i * 20 + 1,
      requestId: null,
      turnKind: 'chat',
    });
  }

  // 2. 连续执行 30 次非聊天观察回合（交替走 stay_silent 工具调用与 D6 静默内部思考）
  //    同时写入 10 条独立 body_event 轮次，确认两类非聊天活动都零挤出桌面 20 条 chat
  const obsScript = [];
  for (let i = 1; i <= 30; i += 1) {
    if (i % 2 === 1) {
      obsScript.push({
        text: '',
        toolCalls: [
          {
            callId: `silent-${i}`,
            name: 'stay_silent',
            arguments: { reason: `常规环境观察-${i}` },
          },
        ],
      });
    } else {
      // D6：observation 允许沉默时，纯文本仅视为内部思考，不写 chat 轮次
      obsScript.push({ text: `内部思考：观察到状态-${i}` });
    }
  }
  stub.setScript(obsScript);

  for (let i = 1; i <= 30; i += 1) {
    const res = await actor.sendBodyObservation({
      text: `身体反射/高显著观察-${i}`,
      payload: {
        observationId: `obs-${i}`,
        category: 'vitals',
        salience: 'high',
        eventKey: `ev:body:${i}`,
        speech: null,
        actor: null,
      },
      sourceKind: 'observation',
      sourceActorId: null,
    });
    if (res.state !== 'finished' || res.decisionKind !== 'ignore') {
      throw new Error(`第 ${i} 轮非聊天观察回合状态异常：${JSON.stringify(res)}`);
    }
  }

  for (let i = 1; i <= 10; i += 1) {
    const evId = randomUUID();
    await handle.append({
      kind: 'event',
      eventId: evId,
      sourceKind: 'observation',
      sourceActorId: null,
      sourceRef: { via: 'body-event-record' },
      payload: { text: `身体动作摘要-${i}` },
      createdAtMs: Date.now() + i,
      disposition: 'accepted',
    });
    await handle.append({
      kind: 'turn',
      turnId: randomUUID(),
      eventId: evId,
      role: 'assistant',
      content: `[动作] 巡逻区域-${i}`,
      createdAtMs: Date.now() + i,
      requestId: null,
      turnKind: 'body_event',
    });
  }

  // 验证：桌面默认 readRecent(20) 仍完整保留最近 20 条真实聊天，零挤出！
  const desktopRecent = await handle.readRecent(20);
  eq('30 条非聊天观察回合后，桌面 readRecent(20) 仍保留 20 条', desktopRecent.length, 20);
  check(
    '桌面 readRecent(20) 全部是真实聊天，零观察/身体事件混入',
    desktopRecent.every(
      (t) =>
        t.turnKind === 'chat' &&
        (t.content.startsWith('桌面聊天问题-') || t.content.startsWith('桌面聊天回复-')),
    ),
    JSON.stringify(desktopRecent.slice(0, 4).map((t) => ({ k: t.turnKind, c: t.content }))),
  );

  // 验证：body_event 通道独立可查且互不污染
  const bodyRecent = await handle.readRecent(10, { kinds: ['body_event'] });
  eq('body_event 通道独立保留 10 条记录', bodyRecent.length, 10);
  check(
    'body_event 查询仅返回 body_event 类型',
    bodyRecent.every((t) => t.turnKind === 'body_event'),
    `kinds=${[...new Set(bodyRecent.map((t) => t.turnKind))].join(',')}`,
  );

  // 3. 桌面纯对话（sendUserMessage）发送给模型的 prompt 零观察/body_event 污染
  const reqIdxBeforeDesk = stub.requests.length;
  stub.setScript([
    {
      text: '',
      toolCalls: [
        {
          callId: 'desk-ui-say-1',
          name: 'ui_say',
          arguments: { text: '桌面聊天正常，完全不受观察刷屏影响。' },
        },
      ],
      stopReason: 'tool_use',
    },
  ]);
  const deskOutcome = await actor.sendUserMessage('回到桌面聊两句');
  eq('桌面 sendUserMessage 通过 ui_say 返回回复', deskOutcome.text, '桌面聊天正常，完全不受观察刷屏影响。');
  const deskPrompt = stub.requests[reqIdxBeforeDesk]?.messages ?? [];
  check(
    '桌面 sendUserMessage 的 recent 段零 observation / body_event 混入',
    !deskPrompt.some(
      (m) => m.content.includes('身体反射/高显著观察-') || m.content.includes('[动作] 巡逻区域-'),
    ),
    JSON.stringify(deskPrompt.map((m) => m.content.slice(0, 40))),
  );

  // 4. 外部玩家触发渠道工具发言（recordExternalSpeech）必须落入 play_event 通道且不污染桌面 chat 通道
  stub.setScript([
    {
      text: '',
      toolCalls: [
        {
          callId: 'say-game-1',
          name: 'mock_game_say',
          arguments: { text: '收到啦，我马上过来' },
        },
      ],
    },
  ]);
  const speechObsRes = await actor.sendBodyObservation({
    text: 'game 频道 Alice：过来一下',
    payload: { speech: { channel: 'game', text: '过来一下' } },
    sourceKind: 'external-player',
    sourceActorId: 'Alice',
  });
  eq('渠道发言回合判定为 respond', speechObsRes.decisionKind, 'respond');
  const chatAfterSpeech = await handle.readRecent(4, { kinds: ['chat'] });
  check(
    '外部渠道工具发言绝不污染桌面 chat 通道',
    !chatAfterSpeech.some((t) => t.content.includes('收到啦，我马上过来')),
    JSON.stringify(chatAfterSpeech),
  );
  const defaultRecentAfterSpeech = await handle.readRecent(20);
  check(
    '桌面默认 readRecent(20) 也不含外部渠道发言',
    !defaultRecentAfterSpeech.some((t) => t.content.includes('收到啦，我马上过来')),
    JSON.stringify(defaultRecentAfterSpeech.slice(0, 4)),
  );
  const playRecentAfterSpeech = await handle.readRecent(4, { kinds: ['play_event'] });
  check(
    '外部渠道工具发言已独立落入 play_event 通道',
    playRecentAfterSpeech.some(
      (t) =>
        t.role === 'assistant' &&
        t.turnKind === 'play_event' &&
        t.content.includes('收到啦，我马上过来'),
    ),
    JSON.stringify(playRecentAfterSpeech),
  );

  // 5. observation 来源调用 remember_fact 工具 → 内核权威推导 trustKind 为 self_observation
  stub.setScript([
    {
      text: '',
      toolCalls: [
        {
          callId: 'fact-obs-1',
          name: 'remember_fact',
          arguments: { content: '观察到环境发生明显变化' },
        },
      ],
    },
    {
      text: '',
      toolCalls: [
        {
          callId: 'silent-after-fact',
          name: 'stay_silent',
          arguments: { reason: '已记录观察事实，无需打扰' },
        },
      ],
    },
  ]);
  const obsFactOutcome = await actor.sendBodyObservation({
    text: '环境发生明显变化',
    payload: { detail: 'shift' },
    sourceKind: 'observation',
    sourceActorId: null,
  });
  eq('observation 来源通过 remember_fact 成功提交 1 条事实', obsFactOutcome.factsCommitted, 1);
  const searched = await handle.search({ query: '观察到环境发生明显变化', limit: 5 });
  eq('已入库事实 trustKind 权威推导为 self_observation', searched[0]?.trustKind, 'self_observation');

  // 5b. peer terminal-reply 经 @wisp/plugin-peer-chat 短路落库，零 LLM 调用
  const invokesBeforeTerminal = stub.invokeCount;
  const termOutcome = await actor.sendPeerMessage({
    messageId: randomUUID(),
    senderId: randomUUID(),
    phase: 'terminal-reply',
    text: '好的，那就先聊到这里',
  });
  eq('peer terminal-reply 返回 recorded', termOutcome.state, 'recorded');
  eq('peer terminal-reply 零 LLM 调用', stub.invokeCount, invokesBeforeTerminal);

  // 6. readRecent 参数边界负例：拒绝 ownerId / entityId / 未知键 / 非法 kinds / 非纯对象（如句柄实例）
  const badCalls = [
    ['options.ownerId', () => handle.readRecent(5, { ownerId: created.id })],
    ['options.entityId', () => handle.readRecent(5, { entityId: created.id })],
    ['options.unknownKey', () => handle.readRecent(5, { extra: true })],
    ['options.kinds 空数组', () => handle.readRecent(5, { kinds: [] })],
    ['options.kinds 非法枚举', () => handle.readRecent(5, { kinds: ['secret'] })],
    ['options 非对象', () => handle.readRecent(5, 'chat')],
    ['options 非纯对象（句柄实例）', () => handle.readRecent(5, handle)],
  ];
  for (const [label, fn] of badCalls) {
    let errCode = '';
    try {
      await fn();
    } catch (err) {
      errCode = err?.code ?? '';
    }
    eq(`readRecent 负例拒绝：${label}`, errCode, 'INVALID_PARAMS');
  }

  // 7. 存量 v1 SQLite 库（无 turn_kind 列）原地补列兼容验证
  let legacyDir = null;
  {
    const { DatabaseSync } = await import('node:sqlite');
    const { mkdirSync } = await import('node:fs');
    legacyDir = await makeDataDir('wisp-c49-legacy-');
    const legacyOwner = randomUUID();
    const entityDir = join(legacyDir, 'entities', legacyOwner);
    mkdirSync(entityDir, { recursive: true });
    const dbPath = join(entityDir, 'memory.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE owner_meta (id INTEGER PRIMARY KEY CHECK (id = 1), owner_id TEXT NOT NULL, schema_version INTEGER NOT NULL);
      CREATE TABLE events (event_id TEXT PRIMARY KEY, source_kind TEXT NOT NULL, source_actor_id TEXT, source_ref_json TEXT NOT NULL, payload_json TEXT NOT NULL, created_at_ms INTEGER NOT NULL, disposition TEXT NOT NULL);
      CREATE TABLE turns (turn_id TEXT PRIMARY KEY, event_id TEXT NOT NULL REFERENCES events(event_id), role TEXT NOT NULL CHECK (role IN ('user','assistant')), content TEXT NOT NULL, created_at_ms INTEGER NOT NULL, request_id TEXT);
      CREATE TABLE facts (fact_id TEXT PRIMARY KEY, content TEXT NOT NULL, source_event_id TEXT NOT NULL REFERENCES events(event_id), source_actor_id TEXT NOT NULL, created_at_ms INTEGER NOT NULL, status TEXT NOT NULL CHECK (status IN ('valid','corrected','retracted')), trust_kind TEXT NOT NULL CHECK (trust_kind IN ('user_statement','self_observation','peer_statement')));
      INSERT INTO owner_meta (id, owner_id, schema_version) VALUES (1, '${legacyOwner}', 1);
      INSERT INTO events VALUES ('ev-old-1', 'ui-user', NULL, '{}', '{}', 1000, 'accepted');
      INSERT INTO turns VALUES ('t-old-1', 'ev-old-1', 'user', '存量老对话', 1000, NULL);
      PRAGMA user_version = 1;
    `);
    db.close();

    const provisioner = new MemoryProvisioner(kernel.memoryStore, legacyDir);
    const legacyHandle = await provisioner.openHandle(legacyOwner);
    const legacyTurns = await legacyHandle.readRecent(10);
    eq('存量 v1 库原地补列后旧聊天完整保留', legacyTurns.length, 1);
    eq('存量旧聊天默认归类为 chat', legacyTurns[0]?.turnKind, 'chat');
    eq('存量旧聊天内容无损', legacyTurns[0]?.content, '存量老对话');
    legacyHandle.revoke();
    await provisioner.close(legacyOwner);
  }

  disposeGameSay();
  await kernel.stop();
  kernel = null;
  if (legacyDir !== null) await cleanup(legacyDir);
} finally {
  if (kernel !== null) await kernel.stop().catch(() => undefined);
  await cleanup(dataDir);
}

summary('companion-turn-isolation');
process.exit(exitCodeForFailures());
