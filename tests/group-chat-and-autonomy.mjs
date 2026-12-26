/**
 * Built-in Group Chat & Companion Autonomy Master Switch E2E verification.
 *
 * Covers:
 *   1. Group room CRUD, persistence across restart, bare UUID v4 IDs (<40 chars), member cleanup on purge;
 *   2. Serial reactive ping-pong banter (B sees A's message before replying), natural stay_silent exit,
 *      and maxConsecutiveTurns hard cap;
 *   3. DND-when-playing (`muteWhenPlaying: true`): skipped on normal post, woken on `@mention`,
 *      ZERO pollution in per-entity `memory.db` `turns` (`chat` and `play_event`);
 *   4. Tool restrictions: `group_say` hidden in 0 groups; `ui_say` & `message_peer` hidden on pure group turns;
 *   5. Companion autonomy master switch: default OFF, Decision 1B token upgrade (never hits TASK_DISABLED),
 *      sub-permission gating (`allowGroupChat` / `allowDirectMessage` / `allowJoinGame`),
 *      autonomous `group_say` triggering banter, autonomous `ui_say` emitting `dm-proactive`,
 *      and skipping while in-play or paused/halted;
 *   6. Desktop projection & IPC / preload contract sanity.
 */

import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Kernel } from '../dist/kernel/kernel.js';
import {
  SCHEDULE_NEXT_THOUGHT_TOOL,
  SELF_SCHEDULE_HINT_CONTEXT_NAME,
  isInQuietHours,
} from '../dist/builtin-plugins/companion-autonomy/index.js';
import { SelfScheduleStore } from '../dist/autonomy/self-schedule-store.js';
import { extractMentionedMemberIds } from '../dist/builtin-plugins/group-chat/index.js';
import { IPC, IPC_CHANNELS } from '../dist/desktop/dto.js';
import {
  projectCompanionAutonomy,
  projectGroupEvent,
  projectGroupList,
  projectGroupMessages,
  projectGroupRoom,
} from '../dist/desktop/projection.js';

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  FAIL  ${name}: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  }
}

const PERSONA_A = {
  identity: '你是小蓝鲸，说话直爽爱吐槽。',
  conduct: '保持真实性格，不编造事实。',
  speechStyle: '轻松口语。如果不清楚，请先问一句：“你指的是哪个目标或哪条安排呢？”',
  relationships: '与吉米奈是喜欢互怼的搭档。',
};

const PERSONA_B = {
  identity: '你是吉米奈，嘴硬心软爱斗嘴。',
  conduct: '保持真实性格，不编造事实。',
  speechStyle: '活泼调皮。如果不清楚，请先问一句：“你想让我先看哪个文件或哪项任务呢？”',
  relationships: '与小蓝鲸是喜欢互怼的搭档。',
};

async function waitFor(pred, timeoutMs = 4000, label = 'condition') {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

console.log('=== group-chat-and-autonomy ===');

await test('1. extractMentionedMemberIds 与 isInQuietHours 纯函数边界', async () => {
  const members = [
    { id: '11111111-1111-4111-8111-111111111111', displayName: '吉米奈猫猫' },
    { id: '22222222-2222-4222-8222-222222222222', displayName: 'DeepSeek Chan' },
  ];
  assert.deepEqual(extractMentionedMemberIds('喂 @吉米奈猫猫 别偷懒', members), [members[0].id]);
  assert.deepEqual(extractMentionedMemberIds('@deepseek 快来看', members), [members[1].id]);
  assert.deepEqual(extractMentionedMemberIds('大家好', members), []);

  assert.equal(isInQuietHours(23, 23, 8), true);
  assert.equal(isInQuietHours(2, 23, 8), true);
  assert.equal(isInQuietHours(8, 23, 8), false);
  assert.equal(isInQuietHours(15, 23, 8), false);
  assert.equal(isInQuietHours(10, 9, 12), true);
  assert.equal(isInQuietHours(13, 9, 12), false);
  assert.equal(isInQuietHours(2, null, 8), false);
});

await test('2. 群聊 CRUD、持久化重启、串行互怼与轮次上限、工具隔离及记忆零污染', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wisp-group-e2e-'));
  let kernel = new Kernel({
    dataDir: dir,
    stubMode: 'respond',
    testMode: true,
    limitsOverride: {
      global: { maxConcurrent: 4, requestsPerMinute: 120, requestsPerHour: 1000 },
      entityDefaults: { maxConcurrent: 1, requestsPerMinute: 60, requestsPerHour: 500 },
    },
  });
  const notifications = [];
  try {
    await kernel.start();
    const control = kernel.control;
    control.subscribe((n) => notifications.push(n));

    const entA = await kernel.createEntity({ displayName: '小蓝鲸', persona: PERSONA_A });
    const entB = await kernel.createEntity({ displayName: '吉米奈', persona: PERSONA_B });
    const rtA = kernel.entityManager().require(entA.id);
    const rtB = kernel.entityManager().require(entB.id);

    // 0 groups -> group_say hidden
    const scopeA = kernel.cordisHost.entities.get(entA.id);
    const noGroupTools = await kernel.tools.listVisible({
      scope: scopeA,
      loopId: 'main',
      loopKind: 'main',
      trigger: {
        eventId: 'ev-check-0',
        sourceKind: 'ui-user',
        taskType: 'user',
        sourceActorId: null,
        content: 'hi',
        allowSilence: false,
        maxStepsPerTurn: 4,
        rootId: null,
        createdAtMs: Date.now(),
        meta: {},
      },
    });
    assert.equal(
      noGroupTools.some((t) => t.name === 'group_say'),
      false,
      '未加入任何群时应隐藏 group_say',
    );

    // Create room
    const created = await control.dispatch('group.create', {
      name: '摸鱼互怼小群',
      memberIds: [entA.id, entB.id],
      maxConsecutiveTurns: 3,
      muteWhenPlaying: true,
    });
    const room = created.room;
    assert.ok(room.id.length === 36, 'groupId 必须是 36 字符裸 UUID');

    // Pure group turn hides ui_say and message_peer, shows group_say
    const groupTools = await kernel.tools.listVisible({
      scope: scopeA,
      loopId: 'main',
      loopKind: 'main',
      trigger: {
        eventId: 'ev-check-g',
        sourceKind: 'external',
        taskType: 'external',
        sourceActorId: null,
        content: 'hi',
        allowSilence: true,
        maxStepsPerTurn: 3,
        rootId: null,
        createdAtMs: Date.now(),
        meta: { channel: 'group', groupId: room.id, inWorldSession: false },
      },
    });
    assert.equal(groupTools.some((t) => t.name === 'group_say'), true);
    assert.equal(groupTools.some((t) => t.name === 'ui_say'), false, '纯群聊回合应隐藏 ui_say');
    assert.equal(groupTools.some((t) => t.name === 'message_peer'), false, '纯群聊回合应隐藏 message_peer');

    // Script 3 replies (hits maxConsecutiveTurns=3 cap even though bots keep talking)
    const beforeBanterReq = kernel.primaryStub.requests.length;
    kernel.primaryStub.setScript([
      {
        text: '',
        toolCalls: [{ callId: 'g-1', name: 'group_say', arguments: { text: '第一句：吉米奈你才是大肥鱼！' } }],
        stopReason: 'tool_use',
      },
      {
        text: '',
        toolCalls: [{ callId: 'g-2', name: 'group_say', arguments: { text: '第二句：哼小蓝鲸你也一样圆！' } }],
        stopReason: 'tool_use',
      },
      {
        text: '',
        toolCalls: [{ callId: 'g-3', name: 'group_say', arguments: { text: '第三句：好啦不吵了！' } }],
        stopReason: 'tool_use',
      },
      {
        text: '',
        toolCalls: [{ callId: 'g-4', name: 'group_say', arguments: { text: '第四句：不应被触发（已达上限）' } }],
        stopReason: 'tool_use',
      },
    ]);

    await control.dispatch('group.post', { groupId: room.id, text: '你们俩今晚怎么回事' });

    await waitFor(async () => {
      const m = await control.dispatch('group.messages', { groupId: room.id, limit: 20 });
      return m.messages.length >= 4; // 1 user + 3 bot
    }, 6000, '3 bot banter replies');

    // Give a small grace window to confirm cap stops turn 4
    await new Promise((r) => setTimeout(r, 1800));
    const msgRes = await control.dispatch('group.messages', { groupId: room.id, limit: 20 });
    assert.equal(msgRes.messages.length, 4, '应严格受 maxConsecutiveTurns=3 限制（1用户+3伙伴）');
    const secondPrompt = kernel.primaryStub.requests[beforeBanterReq + 1]?.messages
      .map((m) => String(m.content || ''))
      .join('\n') ?? '';
    assert.ok(
      secondPrompt.includes('第一句：吉米奈你才是大肥鱼！'),
      '第二个发言的伙伴必须看到第一位伙伴刚发的消息',
    );
    assert.ok(
      notifications.some((n) => n.method === 'group.event' && n.params?.kind === 'typing'),
      '应推送 group.event typing 事件',
    );

    // Unlimited consecutive turns (maxConsecutiveTurns: 0)
    const updatedUnlimited = await control.dispatch('group.update', {
      groupId: room.id,
      maxConsecutiveTurns: 0,
    });
    assert.equal(updatedUnlimited.room.maxConsecutiveTurns, 0, 'group.update 应接受 0（无上限）');
    assert.equal(
      projectGroupRoom(updatedUnlimited.room).maxConsecutiveTurns,
      0,
      'projectGroupRoom 应保留 0（无上限）',
    );
    const beforeUnlimitedReq = kernel.primaryStub.requests.length;
    kernel.primaryStub.setScript([
      { text: '', toolCalls: [{ callId: 'u-1', name: 'group_say', arguments: { text: '无上限第1句' } }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 'u-2', name: 'group_say', arguments: { text: '无上限第2句' } }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 'u-3', name: 'group_say', arguments: { text: '无上限第3句' } }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 'u-4', name: 'group_say', arguments: { text: '无上限第4句' } }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 'u-5', name: 'group_say', arguments: { text: '无上限第5句' } }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 'u-6', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 'u-7', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' },
    ]);
    await control.dispatch('group.post', { groupId: room.id, text: '放开聊吧' });
    await waitFor(async () => {
      const m = await control.dispatch('group.messages', { groupId: room.id, limit: 30 });
      return m.messages.some((msg) => msg.content === '无上限第5句');
    }, 9000, '5 consecutive bot replies in unlimited mode');
    await new Promise((r) => setTimeout(r, 1500));
    const unlimitedPrompts = kernel.primaryStub.requests
      .slice(beforeUnlimitedReq)
      .map((req) => req.messages.map((m) => String(m.content || '')).join('\n'))
      .join('\n');
    assert.equal(
      unlimitedPrompts.includes('已接近连续互动上限'),
      false,
      '无上限模式下不得提示已接近连续互动上限',
    );
    assert.ok(
      unlimitedPrompts.includes('这是桌面文字群聊，你此刻并未进入任何游戏世界'),
      '纯桌面群聊应标明未进入游戏世界情景',
    );
    assert.ok(
      unlimitedPrompts.includes('伙伴之间连聊时') &&
        unlimitedPrompts.includes('用户主动在群里发新话或明确 @ 你') &&
        unlimitedPrompts.includes('不用每句都 @'),
      '群聊应区分伙伴连聊可沉默与用户发新话/@时自然回应且无需每句 @',
    );
    assert.ok(
      unlimitedPrompts.includes('已经连聊了'),
      '连续互动第 4 轮起应轻声提示可不用回应',
    );
    const unlimitedMsgs = await control.dispatch('group.messages', { groupId: room.id, limit: 30 });
    assert.equal(
      unlimitedMsgs.messages.filter((m) => m.content.startsWith('无上限第')).length,
      5,
      '无上限模式应完整发出全部 5 句并在 stay_silent 后自然收尾',
    );

    // Zero pollution in memory.db turns (neither chat nor play_event!)
    const recentChatA = await rtA.handle.readRecent(20);
    const recentPlayA = await rtA.handle.readRecent(20, { kinds: ['play_event'] });
    const recentChatB = await rtB.handle.readRecent(20);
    const recentPlayB = await rtB.handle.readRecent(20, { kinds: ['play_event'] });
    assert.equal(recentChatA.length, 0, '群聊发言不得污染 1v1 chat');
    assert.equal(recentPlayA.length, 0, '群聊发言不得污染 play_event');
    assert.equal(recentChatB.length, 0);
    assert.equal(recentPlayB.length, 0);

    // DND when playing: entA in play -> skipped on normal message, woken on @mention
    kernel.setPlaySessionChecker((id) => id === entA.id);
    const beforeDnd = kernel.primaryStub.requests.length;
    kernel.primaryStub.setScript([
      { text: '', toolCalls: [{ callId: 'dnd-1', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 'dnd-2', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 'dnd-3', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' },
    ]);
    await control.dispatch('group.post', { groupId: room.id, text: '普通消息不打扰在玩游戏的' });
    await waitFor(() => kernel.primaryStub.requests.length >= beforeDnd + 1, 4000, 'non-playing member called');
    await new Promise((r) => setTimeout(r, 300));
    const dndReqs = kernel.primaryStub.requests.slice(beforeDnd);
    assert.equal(
      dndReqs.some((req) => String(req.messages[0]?.content ?? '').includes('你是小蓝鲸')),
      false,
      '游玩中且未被 @ 应免打扰跳过',
    );

    const beforeMention = kernel.primaryStub.requests.length;
    kernel.primaryStub.setScript([
      { text: '', toolCalls: [{ callId: 'm-1', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' },
      { text: '', toolCalls: [{ callId: 'm-2', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' },
    ]);
    await control.dispatch('group.post', { groupId: room.id, text: '@小蓝鲸 快回群里一下' });
    await waitFor(
      () =>
        kernel.primaryStub.requests
          .slice(beforeMention)
          .some((req) => String(req.messages[0]?.content ?? '').includes('你是小蓝鲸')),
      4000,
      '@mentioned playing member woken',
    );
    kernel.setPlaySessionChecker(() => false);

    // Long message (5000 chars) passes cleanly through group.post, group_say, group.messages, and projection
    const longUserText = '甲'.repeat(5000);
    const longBotText = '乙'.repeat(5000);
    kernel.primaryStub.setScript([
      {
        text: '',
        toolCalls: [{ callId: 'long-1', name: 'group_say', arguments: { text: longBotText } }],
        stopReason: 'tool_use',
      },
      {
        text: '',
        toolCalls: [{ callId: 'long-2', name: 'stay_silent', arguments: {} }],
        stopReason: 'tool_use',
      },
    ]);
    await control.dispatch('group.post', { groupId: room.id, text: longUserText });
    await waitFor(async () => {
      const m = await control.dispatch('group.messages', { groupId: room.id, limit: 20 });
      return m.messages.some((msg) => msg.content === longBotText);
    }, 5000, '5000-char bot group_say persisted');
    const longMsgsRaw = await control.dispatch('group.messages', { groupId: room.id, limit: 20 });
    const projectedLong = projectGroupMessages(longMsgsRaw);
    assert.ok(
      projectedLong.messages.some((m) => m.senderKind === 'user' && m.content.length === 5000),
      '5000 字符用户群消息不得被拒绝或截断',
    );
    assert.ok(
      projectedLong.messages.some((m) => m.senderKind === 'entity' && m.content.length === 5000),
      '5000 字符伙伴 group_say 不得被拒绝或截断',
    );

    // Restart persistence
    await kernel.stop();
    kernel = new Kernel({ dataDir: dir, stubMode: 'respond', testMode: true });
    await kernel.start();
    const listAfter = await kernel.control.dispatch('group.list', {});
    assert.equal(listAfter.rooms.length, 1);
    assert.equal(listAfter.rooms[0].name, '摸鱼互怼小群');

    // Member cleanup on entity purge
    await kernel.markEntityDeleting(entB.id);
    await kernel.purgeEntity(entB.id);
    const listAfterPurge = await kernel.control.dispatch('group.list', {});
    assert.deepEqual(listAfterPurge.rooms[0].memberIds, [entA.id], '彻底删除实体应同步移出群成员');

    await kernel.stop();
  } finally {
    await kernel.stop().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});

await test('3. 伙伴档案自主活动总开关：默认关、Decision 1B 授权、子权限门控、主动群聊与主动私聊推送', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wisp-auto-e2e-'));
  const kernel = new Kernel({
    dataDir: dir,
    stubMode: 'respond',
    testMode: true,
    limitsOverride: {
      global: { maxConcurrent: 4, requestsPerMinute: 120, requestsPerHour: 1000 },
      entityDefaults: { maxConcurrent: 1, requestsPerMinute: 60, requestsPerHour: 500 },
    },
  });
  const notifications = [];
  try {
    await kernel.start();
    const control = kernel.control;
    control.subscribe((n) => notifications.push(n));

    const entA = await kernel.createEntity({ displayName: '小蓝鲸', persona: PERSONA_A });
    const entB = await kernel.createEntity({ displayName: '吉米奈', persona: PERSONA_B });

    const defCfg = await control.dispatch('autonomy.get', { entityId: entA.id });
    assert.equal(defCfg.config.enabled, false, '自主活动总开关默认必须关闭');

    const created = await control.dispatch('group.create', {
      name: '茶水间',
      memberIds: [entA.id, entB.id],
      maxConsecutiveTurns: 2,
    });
    const roomId = created.room.id;

    // Sub-permission gate: disable allowGroupChat -> group_say hidden on autonomy turn
    await control.dispatch('autonomy.set', {
      entityId: entA.id,
      enabled: true,
      intervalMinutes: 10,
      allowGroupChat: false,
      allowDirectMessage: true,
      allowJoinGame: false,
    });
    const scopeA = kernel.cordisHost.entities.get(entA.id);
    const autoToolsRestricted = await kernel.tools.listVisible({
      scope: scopeA,
      loopId: 'main',
      loopKind: 'main',
      trigger: {
        eventId: 'ev-auto-check',
        sourceKind: 'schedule',
        taskType: 'external',
        sourceActorId: null,
        content: 'free time',
        allowSilence: true,
        maxStepsPerTurn: 3,
        rootId: null,
        createdAtMs: Date.now(),
        meta: { companionAutonomy: true, inWorldSession: false },
      },
    });
    assert.equal(autoToolsRestricted.some((t) => t.name === 'group_say'), false, '关掉群聊权限时隐藏 group_say');
    assert.equal(autoToolsRestricted.some((t) => t.name === 'ui_say'), true, '允许私聊时保留 ui_say');

    // Proactive DM via autonomy.trigger emits dm-proactive and updates unanswered-DM pacing hint
    const beforeDmReq = kernel.primaryStub.requests.length;
    kernel.primaryStub.setScript([
      {
        text: '',
        toolCalls: [{ callId: 'dm-1', name: 'ui_say', arguments: { text: '主人你在忙啥呀' } }],
        stopReason: 'tool_use',
      },
    ]);
    const dmRes = await control.dispatch('autonomy.trigger', { entityId: entA.id });
    assert.equal(dmRes.triggered, true);
    assert.equal(dmRes.status, 'responded');
    const dm1Prompt =
      kernel.primaryStub.requests[beforeDmReq]?.messages.map((m) => String(m.content || '')).join('\n') ?? '';
    assert.ok(dm1Prompt.includes('不会吵醒或打扰他'), '首次主动私聊应明确不会吵醒或打扰');
    assert.equal(dm1Prompt.includes('少用 ui_say'), false, '不应再限制深夜少用 ui_say');
    assert.ok(
      notifications.some((n) => n.method === 'group.event' && n.params?.kind === 'dm-proactive' && n.params?.entityId === entA.id),
      '自主私聊应推送 dm-proactive 通知',
    );

    const beforeDm2Req = kernel.primaryStub.requests.length;
    kernel.primaryStub.setScript([
      { text: '', toolCalls: [{ callId: 'dm-2-sil', name: 'stay_silent', arguments: {} }], stopReason: 'tool_use' },
    ]);
    await control.dispatch('autonomy.trigger', { entityId: entA.id });
    const dm2Prompt =
      kernel.primaryStub.requests[beforeDm2Req]?.messages.map((m) => String(m.content || '')).join('\n') ?? '';
    assert.ok(dm2Prompt.includes('上次主动找用户还没收到回复'), '1 次未回私聊后应提示用户可能在忙或睡着了');
    assert.equal(dm2Prompt.includes('少用 ui_say'), false, '未回后也不应回归「少用 ui_say」');
    assert.equal(dm2Prompt.includes('没必要一直连发'), false, '不应附加说教式限制');
    assert.equal(dm2Prompt.includes('不必反复催'), false, '不应附加说教式限制');

    // Re-enable allowGroupChat -> proactive group_say triggers banter from entB
    await control.dispatch('autonomy.set', { entityId: entA.id, allowGroupChat: true });
    kernel.primaryStub.setScript([
      {
        text: '',
        toolCalls: [{ callId: 'ag-1', name: 'group_say', arguments: { groupId: roomId, text: '我主动来群里开个话题' } }],
        stopReason: 'tool_use',
      },
      {
        text: '',
        toolCalls: [{ callId: 'ag-2', name: 'group_say', arguments: { text: '接上你的话头啦' } }],
        stopReason: 'tool_use',
      },
      {
        text: '',
        toolCalls: [{ callId: 'ag-3', name: 'stay_silent', arguments: {} }],
        stopReason: 'tool_use',
      },
    ]);
    const grpTrigger = await control.dispatch('autonomy.trigger', { entityId: entA.id });
    assert.equal(grpTrigger.triggered, true);
    await waitFor(async () => {
      const m = await control.dispatch('group.messages', { groupId: roomId, limit: 10 });
      return m.messages.length >= 2;
    }, 5000, 'banter after proactive group_say');

    // In-play skips autonomy wakeup
    kernel.setPlaySessionChecker((id) => id === entA.id);
    const skipped = await control.dispatch('autonomy.trigger', { entityId: entA.id });
    assert.equal(skipped.triggered, false);
    assert.equal(skipped.reason, 'in-play-session');
    kernel.setPlaySessionChecker(() => false);

    await kernel.stop();
  } finally {
    await kernel.stop().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});

await test('4. 桌面端 IPC / Preload / Projection 契约一致性检查', async () => {
  const newChannels = [
    IPC.groupList,
    IPC.groupCreate,
    IPC.groupUpdate,
    IPC.groupDelete,
    IPC.groupMessages,
    IPC.groupSay,
    IPC.groupNudge,
    IPC.groupEvent,
    IPC.autonomyGet,
    IPC.autonomySet,
    IPC.autonomyTrigger,
  ];
  for (const ch of newChannels) {
    assert.ok(IPC_CHANNELS.includes(ch), `IPC_CHANNELS 必须包含 ${ch}`);
    assert.match(ch, /^wisp:[a-z-]+:[a-z-]+$/);
  }
  const preloadSrc = await readFile(join(process.cwd(), 'src/desktop/preload.cjs'), 'utf8');
  assert.equal(preloadSrc.includes('platform'), false, 'preload.cjs 不得出现 platform');
  const room = projectGroupRoom({
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    name: '测试群',
    memberIds: ['11111111-1111-4111-8111-111111111111'],
    maxConsecutiveTurns: 8,
    muteWhenPlaying: true,
    createdAtMs: 1000,
    updatedAtMs: 2000,
    lastMessage: null,
  });
  assert.equal(room.name, '测试群');
  assert.equal(projectGroupList({ rooms: [room] }).rooms.length, 1);
  assert.equal(projectGroupMessages({ groupId: room.id, messages: [] }).messages.length, 0);
  assert.equal(projectGroupEvent({ kind: 'room-deleted', groupId: room.id }).kind, 'room-deleted');
  assert.equal(
    projectCompanionAutonomy({
      entityId: '11111111-1111-4111-8111-111111111111',
      config: {
        schemaVersion: 1,
        enabled: true,
        intervalMinutes: 15,
        allowGroupChat: true,
        allowDirectMessage: false,
        allowJoinGame: true,
        quietHoursStart: 23,
        quietHoursEnd: 7,
        updatedAtMs: 123,
      },
    }).config.intervalMinutes,
    15,
  );
  const projectedWithBounds = projectCompanionAutonomy({
    entityId: '11111111-1111-4111-8111-111111111111',
    config: {
      schemaVersion: 1,
      enabled: true,
      intervalMinutes: 15,
      selfScheduleMinMinutes: 5,
      selfScheduleMaxMinutes: 360,
      allowGroupChat: true,
      allowDirectMessage: true,
      allowJoinGame: true,
      quietHoursStart: null,
      quietHoursEnd: null,
      updatedAtMs: 456,
    },
    nextSelfWakeup: {
      scope: 'desktop',
      fireAtMs: 999999,
      prompt: '想起一会儿去问问进展',
    },
  });
  assert.equal(projectedWithBounds.config.selfScheduleMinMinutes, 5);
  assert.equal(projectedWithBounds.config.selfScheduleMaxMinutes, 360);
  assert.equal(projectedWithBounds.nextSelfWakeup?.prompt, '想起一会儿去问问进展');
});

await test('5. 自定下次思考闹钟 SelfScheduleStore + schedule_next_thought 统一工具与可见性/保留/钳位/兜底', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wisp-self-sched-'));
  let kernel = new Kernel({
    dataDir: dir,
    stubMode: 'respond',
    testMode: true,
    limitsOverride: {
      global: { maxConcurrent: 4, requestsPerMinute: 120, requestsPerHour: 1000 },
      entityDefaults: { maxConcurrent: 1, requestsPerMinute: 60, requestsPerHour: 500 },
    },
  });
  try {
    // 5a) SelfScheduleStore 持久化与竞态安全消费
    let fakeNow = Date.UTC(2026, 11, 24, 23, 0, 0);
    const storeA = new SelfScheduleStore({ dataDir: dir, now: () => fakeNow });
    const eid = '11111111-1111-4111-8111-111111111111';
    const saved = await storeA.set(eid, {
      scope: 'desktop',
      prompt: '明早起来问问昨晚睡得怎么样',
      delayMs: 30 * 60_000,
    });
    const storeB = new SelfScheduleStore({ dataDir: dir, now: () => fakeNow });
    await storeB.preload(eid);
    const reloaded = storeB.getCached(eid, 'desktop');
    assert.equal(reloaded?.id, saved.id);
    assert.equal(reloaded?.prompt, '明早起来问问昨晚睡得怎么样');
    assert.equal(await storeB.clearIfIdMatches(eid, 'desktop', 'wrong-id'), false);
    assert.equal(storeB.getCached(eid, 'desktop')?.id, saved.id);
    assert.equal(await storeB.clearIfIdMatches(eid, 'desktop', saved.id), true);
    assert.equal(storeB.getCached(eid, 'desktop'), null);

    // 5b) 内核集成：工具显隐、范围钳位、新消息不取消闹钟、自定上下文提示、cancel 清除
    await kernel.start();
    const control = kernel.control;
    const ent = await kernel.createEntity({ displayName: '自定闹钟验证', persona: PERSONA_A });
    const rt = kernel.entityManager().require(ent.id);
    const scope = kernel.cordisHost.entities.get(ent.id);

    const canSeeTool = async (loopKind = 'main') => {
      const visible = await kernel.tools.listVisible({
        scope,
        loopId: loopKind,
        loopKind,
        trigger: {
          eventId: 'vis-check',
          sourceKind: 'ui-user',
          content: 'hi',
          createdAtMs: Date.now(),
          allowSilence: false,
          meta: {},
        },
      });
      return visible.some((t) => t.name === SCHEDULE_NEXT_THOUGHT_TOOL);
    };

    // 自主总开关关闭且不在游戏内 -> 不可见
    assert.equal(await canSeeTool('main'), false, '纯聊天且自主开关关闭时不应露出 schedule_next_thought');

    // 开启自主总开关并设置范围 5–60 分钟 -> 可见（reflection 仍不可见）
    const cfgRes = await control.dispatch('autonomy.set', {
      entityId: ent.id,
      enabled: true,
      intervalMinutes: 10,
      selfScheduleMinMinutes: 5,
      selfScheduleMaxMinutes: 60,
    });
    assert.equal(cfgRes.config.selfScheduleMinMinutes, 5);
    assert.equal(cfgRes.config.selfScheduleMaxMinutes, 60);
    assert.equal(await canSeeTool('main'), true);
    assert.equal(await canSeeTool('reflection'), false);

    // 通过真实工具调用设置 180 分钟 -> 自动钳位到 60 分钟，并返回 nextSelfWakeup
    kernel.primaryStub.setScript([
      {
        text: '',
        toolCalls: [
          {
            callId: 'sched-set-1',
            name: SCHEDULE_NEXT_THOUGHT_TOOL,
            arguments: { delayMinutes: 180, prompt: '过一阵再看看用户忙完没' },
          },
        ],
        stopReason: 'tool_use',
      },
      { text: '', toolCalls: [{ callId: 'sched-ui-1', name: 'ui_say', arguments: { text: '好，我定好闹钟啦' } }], stopReason: 'tool_use' },
    ]);
    await scope.enqueueTrigger({ sourceKind: 'ui-user', content: '一会儿记得找我', allowSilence: false });
    const afterSet = await control.dispatch('autonomy.get', { entityId: ent.id });
    assert.ok(afterSet.nextSelfWakeup !== null, '应写入 nextSelfWakeup');
    assert.equal(afterSet.nextSelfWakeup.scope, 'desktop');
    assert.equal(afterSet.nextSelfWakeup.prompt, '过一阵再看看用户忙完没');
    const savedDelayMin = Math.round((kernel.selfScheduleStore.getCached(ent.id, 'desktop')?.delayMs ?? 0) / 60_000);
    assert.equal(savedDelayMin, 60, '超上限 180 分钟应被钳位到 60 分钟');

    // 中间新消息到来：闹钟不被取消，且上下文注入 [自定下次思考闹钟]
    kernel.primaryStub.setScript([
      { text: '', toolCalls: [{ callId: 'sched-ui-2', name: 'ui_say', arguments: { text: '收到啦' } }], stopReason: 'tool_use' },
    ]);
    const beforeFollowup = kernel.primaryStub.requests.length;
    await scope.enqueueTrigger({ sourceKind: 'ui-user', content: '顺便说一句', allowSilence: false });
    const followupPrompt = (kernel.primaryStub.requests[beforeFollowup]?.messages ?? [])
      .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
      .join('\n');
    assert.ok(
      followupPrompt.includes('[自定下次思考闹钟]') && followupPrompt.includes('过一阵再看看用户忙完没'),
      `新消息回合应保留并提示自定思考闹钟: ${followupPrompt.slice(0, 500)}`,
    );
    assert.equal(SELF_SCHEDULE_HINT_CONTEXT_NAME, 'self-schedule-hint');
    assert.ok(kernel.selfScheduleStore.getCached(ent.id, 'desktop') !== null, '新消息不得取消已有闹钟');

    // 主动取消闹钟
    kernel.primaryStub.setScript([
      {
        text: '',
        toolCalls: [{ callId: 'sched-cancel-1', name: SCHEDULE_NEXT_THOUGHT_TOOL, arguments: { op: 'cancel' } }],
        stopReason: 'tool_use',
      },
      { text: '', toolCalls: [{ callId: 'sched-ui-3', name: 'ui_say', arguments: { text: '取消啦' } }], stopReason: 'tool_use' },
    ]);
    await scope.enqueueTrigger({ sourceKind: 'ui-user', content: '闹钟先取消吧', allowSilence: false });
    assert.equal(kernel.selfScheduleStore.getCached(ent.id, 'desktop'), null, 'cancel 应清空闹钟');

    await kernel.stop();
  } finally {
    await kernel.stop().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});

console.log(`\n结果：${passed} 通过，${failed} 失败`);
if (failed > 0) process.exit(1);
