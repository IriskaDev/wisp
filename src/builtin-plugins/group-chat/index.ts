/**
 * Built-in Cordis plugin: `@wisp/plugin-group-chat`.
 *
 * Provides multi-companion group chat rooms outside game sessions:
 *   - Persistent rooms & messages via `GroupChatStore` (`<dataDir>/groups/`);
 *   - Explicit `group_say` speech tool (channel `group:<groupId>`), hidden when
 *     an entity belongs to 0 groups;
 *   - Serial reactive banter orchestrator with `@mention` routing, configurable
 *     `maxConsecutiveTurns`, natural `stay_silent` wind-down, and DND-when-playing
 *     unless explicitly `@mentioned`;
 *   - Strict channel isolation: `ui_say` and `message_peer` are hidden on pure
 *     group turns, and `group-chat-room` dynamic context only renders on group turns;
 *   - Control RPCs `group.*` + realtime `group.event` push notifications.
 */

import type { Context } from '@deepseek-ai/cordis';
import {
  defineTool,
  type JsonSchema,
  type PromptContextProvider,
  type ToolExecContext,
  type ToolMetadata,
  type ToolRestrictContext,
  type TriggerEnvelope,
} from '@wisp/plugin-api';

import {
  GroupChatStore,
  type GroupMessage,
  type GroupRoom,
} from '../../group-chat/store.js';
import { WispError } from '../../kernel/errors.js';
import { isUuid } from '../../kernel/state.js';
import { UI_SAY_TOOL_NAME } from '../../loop/channels.js';
import { formatPromptTurnTime } from '../../loop/prompt-assembler.js';

export const name = 'wisp-plugin-group-chat';
export const inject = ['entities', 'tools', 'prompts', 'control', 'kernel'] as const;

export const GROUP_SAY_TOOL_NAME = 'group_say';
export const DEFAULT_INTER_TURN_DELAY_MS = 5000;

export interface GroupChatService {
  listRoomsForEntity(entityId: string): readonly GroupRoom[];
  readRecentMessages(groupId: string, limit?: number): Promise<readonly GroupMessage[]>;
  onUserMessage(listener: (groupId: string, memberIds: readonly string[]) => void): () => void;
  removeMember(entityId: string): Promise<void>;
  cancelAll(): void;
}

export interface GroupChatPluginConfig {
  readonly dataDir: string;
  readonly isEntityInPlay?: (entityId: string) => boolean;
  readonly isEntityActive?: (entityId: string) => boolean;
  readonly getEntityDisplayName?: (entityId: string) => string | null;
  readonly interTurnDelayMs?: number;
  readonly now?: () => number;
  readonly onReady?: (service: GroupChatService) => void;
}

export interface GroupSayArgs {
  readonly groupId?: string;
  readonly text: string;
  readonly continueTurn?: boolean;
}

export interface GroupSayResult {
  readonly ok: true;
  readonly groupId: string;
  readonly messageId: string;
  readonly continuing?: true;
}

const GROUP_SAY_PARAMETERS: JsonSchema = {
  type: 'object',
  properties: {
    groupId: {
      type: 'string',
      minLength: 1,
      maxLength: 64,
      description: '目标群聊 ID；在群聊回合内可省略（默认发往当前群）。',
    },
    text: {
      type: 'string',
      minLength: 1,
      description: '发送到群聊公屏的文本内容，可用 @伙伴名 点名。',
    },
    continueTurn: {
      type: 'boolean',
      description: '默认为 false（发言后结束本回合）；如需继续工具操作设为 true。',
    },
  },
  required: ['text'],
  additionalProperties: false,
};

function sanitizeSpeechText(raw: string): string {
  return raw.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u0080-\u009f]/g, '');
}

export function extractMentionedMemberIds(
  text: string,
  members: readonly { readonly id: string; readonly displayName: string }[],
): readonly string[] {
  const lower = text.toLowerCase();
  const out: string[] = [];
  for (const m of members) {
    const trimmed = m.displayName.trim();
    if (trimmed === '') continue;
    const fullNeedle = `@${trimmed.toLowerCase()}`;
    if (lower.includes(fullNeedle)) {
      if (!out.includes(m.id)) out.push(m.id);
      continue;
    }
    const firstToken = trimmed.split(/\s+/)[0] ?? '';
    if (firstToken !== '' && firstToken !== trimmed) {
      const shortNeedle = `@${firstToken.toLowerCase()}`;
      if (lower.includes(shortNeedle) && !out.includes(m.id)) {
        out.push(m.id);
      }
    }
  }
  return Object.freeze(out);
}

interface RoomBanterState {
  gen: number;
  consecutiveBotTurns: number;
  lastSpokeAt: Map<string, number>;
  timer: NodeJS.Timeout | null;
  cancelTimer: (() => void) | null;
  running: boolean;
}

export function apply(ctx: Context, config?: GroupChatPluginConfig): void {
  const dataDir = config?.dataDir ?? ctx.kernel.dataDir;
  const nowFn = config?.now ?? (() => Date.now());
  const isEntityInPlay = config?.isEntityInPlay ?? (() => false);
  const isEntityActive = config?.isEntityActive ?? ((id: string) => ctx.entities.get(id) !== undefined);
  const getDisplayName = (entityId: string): string => {
    const fromCfg = config?.getEntityDisplayName?.(entityId);
    if (typeof fromCfg === 'string' && fromCfg.trim() !== '') return fromCfg.trim();
    const scope = ctx.entities.get(entityId);
    if (scope !== undefined && scope.config.displayName.trim() !== '') {
      return scope.config.displayName.trim();
    }
    return entityId.slice(0, 8);
  };
  const explicitInterTurnDelayMs =
    typeof config?.interTurnDelayMs === 'number' &&
    Number.isFinite(config.interTurnDelayMs) &&
    config.interTurnDelayMs >= 0
      ? Math.trunc(config.interTurnDelayMs)
      : null;
  const nextInterTurnDelayMs = (): number => {
    if (explicitInterTurnDelayMs !== null) return explicitInterTurnDelayMs;
    return Math.round(DEFAULT_INTER_TURN_DELAY_MS * (0.75 + Math.random() * 0.5));
  };

  const store = new GroupChatStore({ dataDir, now: nowFn });
  const loadPromise = store.load().catch(() => undefined);

  const roomStates = new Map<string, RoomBanterState>();
  const userMessageListeners = new Set<(groupId: string, memberIds: readonly string[]) => void>();
  let disposed = false;

  const getRoomState = (groupId: string): RoomBanterState => {
    let st = roomStates.get(groupId);
    if (st === undefined) {
      st = {
        gen: 0,
        consecutiveBotTurns: 0,
        lastSpokeAt: new Map(),
        timer: null,
        cancelTimer: null,
        running: false,
      };
      roomStates.set(groupId, st);
    }
    return st;
  };

  const cancelRoomTimer = (st: RoomBanterState): void => {
    if (st.timer !== null) {
      clearTimeout(st.timer);
      st.timer = null;
    }
    if (st.cancelTimer !== null) {
      const fn = st.cancelTimer;
      st.cancelTimer = null;
      fn();
    }
  };

  const cancelRoom = (groupId: string): void => {
    const st = roomStates.get(groupId);
    if (st === undefined) return;
    st.gen += 1;
    cancelRoomTimer(st);
  };

  const cancelAllRooms = (): void => {
    for (const st of roomStates.values()) {
      st.gen += 1;
      cancelRoomTimer(st);
    }
  };

  const sleepCancellable = (st: RoomBanterState, expectedGen: number, ms: number): Promise<boolean> => {
    if (disposed || st.gen !== expectedGen || !ctx.kernel.gate.running) {
      return Promise.resolve(false);
    }
    if (ms <= 0) {
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (ok: boolean): void => {
        if (settled) return;
        settled = true;
        st.timer = null;
        st.cancelTimer = null;
        resolve(ok);
      };
      st.cancelTimer = () => done(false);
      st.timer = setTimeout(() => done(true), ms);
      st.timer.unref?.();
    });
  };

  const emitGroupEvent = (payload: Record<string, unknown>): void => {
    if (disposed) return;
    try {
      ctx.control.notify('group.event', payload);
    } catch {
      // 通知失败不影响主链路
    }
  };

  const resolveRoomView = async (room: GroupRoom): Promise<Record<string, unknown>> => {
    const lastMessage = await store.lastMessageOf(room.id).catch(() => null);
    return {
      id: room.id,
      name: room.name,
      memberIds: [...room.memberIds],
      maxConsecutiveTurns: room.maxConsecutiveTurns,
      muteWhenPlaying: room.muteWhenPlaying,
      createdAtMs: room.createdAtMs,
      updatedAtMs: room.updatedAtMs,
      lastMessage,
    };
  };

  const pickMentionsForRoom = (room: GroupRoom, text: string): readonly string[] => {
    const members = room.memberIds.map((id) => ({ id, displayName: getDisplayName(id) }));
    return extractMentionedMemberIds(text, members);
  };

  const buildTurnContent = (
    room: GroupRoom,
    latestMsg: GroupMessage | null,
    options: { readonly isNudge: boolean; readonly hint?: string; readonly turnIndex: number },
  ): string => {
    if (options.isNudge) {
      const hintLine =
        typeof options.hint === 'string' && options.hint.trim() !== ''
          ? `提示方向：${options.hint.trim()}`
          : '你可以结合近期聊天、共同回忆或当下的心情，自然抛出一个轻松有趣的新话头或吐槽。';
      return `[群聊「${room.name}」] 现在群里有点安静。${hintLine}\n若想发言请调用 ${GROUP_SAY_TOOL_NAME}；不想接话请调用 stay_silent。`;
    }
    const senderLabel =
      latestMsg === null
        ? '群友'
        : latestMsg.senderKind === 'user'
          ? '用户'
          : latestMsg.senderName;
    const body = latestMsg?.content ?? '';
    const windDown =
      room.maxConsecutiveTurns > 0 && Math.max(0, room.maxConsecutiveTurns - options.turnIndex) <= 1
        ? '（本轮已接近连续互动上限，若无必要请自然收尾或 stay_silent。）'
        : '';
    const paceNote =
      windDown === '' && options.turnIndex >= 4
        ? `（已经连聊了 ${String(options.turnIndex - 1)} 轮，如果只是顺口附和或话题差不多了，完全可以调用 stay_silent 不用回应。）`
        : '';
    return `[群聊「${room.name}」] ${senderLabel}：${body}\n${windDown || paceNote}（想接话就调 ${GROUP_SAY_TOOL_NAME}；觉得不用回应或话题可以告一段落就直接调 stay_silent。）`;
  };

  const runBanter = async (
    groupId: string,
    gen: number,
    init: {
      readonly triggerMsg: GroupMessage | null;
      readonly mentionedIds: readonly string[];
      readonly excludeEntityId: string | null;
      readonly isNudge: boolean;
      readonly hint?: string;
    },
  ): Promise<void> => {
    const st = getRoomState(groupId);
    st.running = true;
    let latestMsg: GroupMessage | null = init.triggerMsg;
    let currentMentionedIds: readonly string[] = init.mentionedIds;
    let currentExcludeId: string | null = init.excludeEntityId;
    let currentIsNudge = init.isNudge;
    let firstTurn = true;

    try {
      while (!disposed && st.gen === gen && ctx.kernel.gate.running) {
        const room = store.getRoom(groupId);
        if (room === null) break;
        if (room.maxConsecutiveTurns > 0 && st.consecutiveBotTurns >= room.maxConsecutiveTurns) break;

        const eligible = room.memberIds.filter((id) => {
          if (id === currentExcludeId) return false;
          if (!isEntityActive(id)) return false;
          if (ctx.entities.get(id) === undefined) return false;
          const isMentioned = currentMentionedIds.includes(id);
          if (room.muteWhenPlaying && isEntityInPlay(id) && !isMentioned) {
            return false;
          }
          return true;
        });

        if (eligible.length === 0) break;

        const ordered = [...eligible].sort((a, b) => {
          const aMention = currentMentionedIds.includes(a) ? 0 : 1;
          const bMention = currentMentionedIds.includes(b) ? 0 : 1;
          if (aMention !== bMention) return aMention - bMention;
          const aLast = st.lastSpokeAt.get(a) ?? 0;
          const bLast = st.lastSpokeAt.get(b) ?? 0;
          return aLast - bLast || (a < b ? -1 : 1);
        });

        let spokeInPass = false;
        for (const memberId of ordered) {
          if (disposed || st.gen !== gen || !ctx.kernel.gate.running) break;
          const liveRoom = store.getRoom(groupId);
          if (liveRoom === null) break;
          if (liveRoom.maxConsecutiveTurns > 0 && st.consecutiveBotTurns >= liveRoom.maxConsecutiveTurns) break;

          if (!(firstTurn && init.excludeEntityId === null)) {
            const okDelay = await sleepCancellable(st, gen, nextInterTurnDelayMs());
            if (!okDelay) break;
          }
          firstTurn = false;

          if (disposed || st.gen !== gen || !ctx.kernel.gate.running) break;
          if (!isEntityActive(memberId) || ctx.entities.get(memberId) === undefined) continue;
          const isMentioned = currentMentionedIds.includes(memberId);
          if (liveRoom.muteWhenPlaying && isEntityInPlay(memberId) && !isMentioned) continue;

          emitGroupEvent({ kind: 'typing', groupId, entityId: memberId, active: true });
          const nextTurnIndex = st.consecutiveBotTurns + 1;
          let outcomeSpeeches: readonly { readonly channel: string; readonly text: string }[] = [];
          try {
            const content = buildTurnContent(liveRoom, latestMsg, {
              isNudge: currentIsNudge,
              ...(init.hint !== undefined ? { hint: init.hint } : {}),
              turnIndex: nextTurnIndex,
            });
            const outcome = await ctx.entities.enqueueTrigger(memberId, {
              sourceKind: 'external',
              sourceActorId: latestMsg?.senderId ?? null,
              content,
              allowSilence: true,
              maxStepsPerTurn: 3,
              meta: {
                channel: 'group',
                groupId,
                inWorldSession: false,
                includeRecentChat: false,
                activeSpeechToolName: GROUP_SAY_TOOL_NAME,
                groupTurnIndex: nextTurnIndex,
                groupMaxTurns: liveRoom.maxConsecutiveTurns,
              },
            });
            outcomeSpeeches = outcome.externalSpeeches;
          } catch {
            outcomeSpeeches = [];
          } finally {
            emitGroupEvent({ kind: 'typing', groupId, entityId: memberId, active: false });
          }

          if (disposed || st.gen !== gen) break;

          const groupChannel = `group:${groupId}`;
          const spokeHere = outcomeSpeeches.some((s) => s.channel === groupChannel);
          if (spokeHere) {
            spokeInPass = true;
            st.consecutiveBotTurns += 1;
            st.lastSpokeAt.set(memberId, nowFn());
            const recent = await store.readRecentMessages(groupId, 5).catch(() => []);
            const foundLatest = [...recent].reverse().find((m) => m.senderId === memberId) ?? null;
            if (foundLatest !== null) {
              latestMsg = foundLatest;
              currentMentionedIds = foundLatest.mentions;
            } else {
              currentMentionedIds = [];
            }
            currentExcludeId = memberId;
            currentIsNudge = false;
            break;
          }
        }

        if (!spokeInPass) break;
      }
    } finally {
      if (st.gen === gen) {
        st.running = false;
      }
    }
  };

  const scheduleBanterFromBot = (
    groupId: string,
    senderEntityId: string,
    msg: GroupMessage,
  ): void => {
    if (disposed || !ctx.kernel.gate.running) return;
    const st = getRoomState(groupId);
    if (st.running) return;
    st.gen += 1;
    cancelRoomTimer(st);
    st.consecutiveBotTurns = 1;
    st.lastSpokeAt.set(senderEntityId, nowFn());
    const gen = st.gen;
    void runBanter(groupId, gen, {
      triggerMsg: msg,
      mentionedIds: msg.mentions,
      excludeEntityId: senderEntityId,
      isNudge: false,
    });
  };

  const postUserMessage = async (
    groupId: string,
    rawText: string,
  ): Promise<{ readonly room: GroupRoom; readonly message: GroupMessage }> => {
    await loadPromise;
    const room = store.getRoom(groupId);
    if (room === null) {
      throw new WispError('INVALID_PARAMS', `群聊不存在：${groupId}`);
    }
    const sanitized = sanitizeSpeechText(rawText);
    if (sanitized.trim() === '') {
      throw new WispError('INVALID_PARAMS', '群消息不能为空');
    }
    const mentions = pickMentionsForRoom(room, sanitized);
    const message = await store.appendMessage(groupId, {
      senderKind: 'user',
      senderId: null,
      senderName: '用户',
      content: sanitized,
      mentions,
    });
    emitGroupEvent({ kind: 'message', groupId, message });

    for (const listener of userMessageListeners) {
      try {
        listener(groupId, room.memberIds);
      } catch {
        // 监听器异常不阻断群聊
      }
    }

    const st = getRoomState(groupId);
    st.gen += 1;
    cancelRoomTimer(st);
    st.consecutiveBotTurns = 0;
    const gen = st.gen;
    void runBanter(groupId, gen, {
      triggerMsg: message,
      mentionedIds: message.mentions,
      excludeEntityId: null,
      isNudge: false,
    });

    return { room: store.getRoom(groupId) ?? room, message };
  };

  const nudgeGroup = async (
    groupId: string,
    hint?: string,
  ): Promise<{ readonly groupId: string; readonly started: boolean }> => {
    await loadPromise;
    const room = store.getRoom(groupId);
    if (room === null) {
      throw new WispError('INVALID_PARAMS', `群聊不存在：${groupId}`);
    }
    const hasEligible = room.memberIds.some(
      (id) => isEntityActive(id) && ctx.entities.get(id) !== undefined && !(room.muteWhenPlaying && isEntityInPlay(id)),
    );
    if (!hasEligible || !ctx.kernel.gate.running) {
      return { groupId, started: false };
    }
    const st = getRoomState(groupId);
    st.gen += 1;
    cancelRoomTimer(st);
    st.consecutiveBotTurns = 0;
    const gen = st.gen;
    void runBanter(groupId, gen, {
      triggerMsg: null,
      mentionedIds: [],
      excludeEntityId: null,
      isNudge: true,
      ...(hint !== undefined ? { hint } : {}),
    });
    return { groupId, started: true };
  };

  // 1. Register `group_say` tool
  const groupSayTool = defineTool<GroupSayArgs, GroupSayResult>({
    name: GROUP_SAY_TOOL_NAME,
    description:
      '向指定群聊（或在群聊回合中默认向当前群聊）发送一条公屏消息。可通过 @伙伴名 点名群成员；若需结束本回合则保持 continueTurn 默认 false。',
    mode: 'write',
    loops: ['main'],
    parameters: GROUP_SAY_PARAMETERS,
    async execute(args: GroupSayArgs, exec: ToolExecContext): Promise<GroupSayResult> {
      await loadPromise;
      const argGroupId = typeof args.groupId === 'string' ? args.groupId.trim() : '';
      const metaGroupId =
        typeof exec.trigger.meta['groupId'] === 'string' ? exec.trigger.meta['groupId'] : '';
      const groupId = argGroupId !== '' ? argGroupId : metaGroupId;
      if (groupId === '') {
        throw new WispError('INVALID_PARAMS', '请指定要发言的群聊 groupId');
      }
      const room = store.getRoom(groupId);
      if (room === null) {
        throw new WispError('INVALID_PARAMS', `群聊不存在：${groupId}`);
      }
      if (!room.memberIds.includes(exec.entityId)) {
        throw new WispError('INVALID_PARAMS', '你不是该群聊成员，无法发言');
      }
      if (typeof args.text !== 'string') {
        throw new WispError('INVALID_PARAMS', '发言内容必须是字符串');
      }
      const sanitized = sanitizeSpeechText(args.text);
      if (sanitized.trim() === '') {
        throw new WispError('INVALID_PARAMS', '发言内容不能为空');
      }

      const mentions = pickMentionsForRoom(room, sanitized).filter((id) => id !== exec.entityId);
      const message = await store.appendMessage(groupId, {
        senderKind: 'entity',
        senderId: exec.entityId,
        senderName: getDisplayName(exec.entityId),
        content: sanitized,
        mentions,
      });

      emitGroupEvent({ kind: 'message', groupId, message });

      exec.recordExternalSpeech({
        channel: `group:${groupId}`,
        text: sanitized,
      });

      if (exec.trigger.meta['channel'] !== 'group') {
        scheduleBanterFromBot(groupId, exec.entityId, message);
      }

      const continuing = args.continueTurn === true;
      if (!continuing) {
        exec.concludeTurn();
      }
      return continuing
        ? { ok: true, groupId, messageId: message.id, continuing: true }
        : { ok: true, groupId, messageId: message.id };
    },
  });

  ctx.effect(() => ctx.tools.register(groupSayTool), `${name}:tool:${GROUP_SAY_TOOL_NAME}`);

  // 2. Dynamic tool restriction: hide group_say if entity is in 0 groups; hide ui_say/message_peer on pure group turns.
  ctx.effect(
    () =>
      ctx.tools.restrict((tool: ToolMetadata, restrictCtx: ToolRestrictContext): boolean => {
        if (tool.name === GROUP_SAY_TOOL_NAME) {
          return store.roomsForEntity(restrictCtx.scope.entityId).length > 0;
        }
        const isPureGroupTurn =
          restrictCtx.trigger.meta['channel'] === 'group' &&
          restrictCtx.trigger.allowSilence === true;
        if (isPureGroupTurn && (tool.name === UI_SAY_TOOL_NAME || tool.name === 'message_peer')) {
          return false;
        }
        return true;
      }),
    `${name}:restrict`,
  );

  // 3. Dynamic context provider: only renders on group chat turns.
  const groupRoomContext: PromptContextProvider = {
    name: 'group-chat-room',
    order: 34,
    loops: ['main'],
    stepRefresh: 'turn-start-only',
    async render(scope, trigger: TriggerEnvelope): Promise<string | null> {
      if (trigger.meta['channel'] !== 'group') return null;
      const groupId = trigger.meta['groupId'];
      if (typeof groupId !== 'string' || groupId === '') return null;
      await loadPromise;
      const room = store.getRoom(groupId);
      if (room === null) return null;

      const recent = await store.readRecentMessages(groupId, 24);
      const refYear = new Date(nowFn()).getFullYear();
      const selfInPlay = isEntityInPlay(scope.entityId);
      const situationLine = selfInPlay
        ? '当前情景：这是桌面文字群聊（你此刻同时挂在游戏世界里，但这里是桌面文字公屏，用户发来的是桌面群消息，**不代表用户已进入游戏**；除非用户自己明确说上线了，否则别把用户当成正在游戏里跟你面对面）。如果你决定退出当前游戏下线（或响应用户让你先下线歇歇），请调用 play_leave_world 真正断开游戏连接，不要只嘴上答应；若需同时在群里回复，可先调 play_leave_world 再调 group_say（或在 group_say 中设 continueTurn: true）。'
        : '当前情景：这是桌面文字群聊，你此刻并未进入任何游戏世界（没有实体动作，也不是在游戏里和大家面对面）。可以聊日常、吐槽、聊游戏回忆或约好一起去玩，但不要把未进游戏的事演成此刻正在现场动手操作。';
      const memberLines = room.memberIds.map((id) => {
        const display = getDisplayName(id);
        const status = !isEntityActive(id)
          ? '已暂停'
          : isEntityInPlay(id)
            ? '游玩中'
            : '在线';
        return `- ${display}（${status}）`;
      });

      const turnIndex =
        typeof trigger.meta['groupTurnIndex'] === 'number' ? trigger.meta['groupTurnIndex'] : 1;
      const maxTurns = room.maxConsecutiveTurns;
      const turnHint =
        maxTurns === 0
          ? `当前为本段连续互动第 ${String(turnIndex)} 轮（不设轮数上限；不想接话或话题聊完时随时调 stay_silent 自然收尾）。`
          : `当前为本段连续互动第 ${String(turnIndex)}/${String(maxTurns)} 轮。`;

      const lines: string[] = [
        `[群聊「${room.name}」（groupId: ${room.id}）]`,
        situationLine,
        '群成员：',
        ...memberLines,
        `互动礼仪：这是多人桌面文字群聊，请用 ${GROUP_SAY_TOOL_NAME} 发言（不要调 ui_say 或 message_peer）；普通输出仅作内部思考。`,
        '聊天节奏：像真人在群里聊天一样，伙伴之间连聊时如果只是附和、道谢、收尾或话题已经聊透，直接调用 stay_silent 不用回应即可（伙伴顺口 @ 你也可以视情况不回）；但如果是用户主动在群里发新话或明确 @ 你，自然简短应一声就好，不必硬忍着沉默。只在真要特意唤人时才用 @伙伴名，正在聊着天不用每句都 @。',
        turnHint,
      ];

      if (recent.length > 0) {
        lines.push('', '近期群消息（按时间正序）：');
        for (const msg of recent) {
          const ts = formatPromptTurnTime(msg.createdAtMs, refYear);
          const prefix = ts !== '' ? `[${ts}] ` : '';
          const who = msg.senderKind === 'user' ? '用户' : msg.senderName;
          lines.push(`${prefix}${who}：${msg.content}`);
        }
      }
      return lines.join('\n');
    },
  };
  ctx.effect(() => ctx.prompts.context(groupRoomContext), `${name}:context:group-chat-room`);

  // 4. Lifecycle cleanup
  ctx.effect(
    () =>
      ctx.kernel.gate.onPhaseChange((phase) => {
        if (phase !== 'running') {
          cancelAllRooms();
        }
      }),
    `${name}:gate`,
  );

  const onStatus = ctx.on as unknown as (
    event: string,
    listener: (ev: { readonly entityId: string; readonly status: string }) => void,
  ) => () => void;
  ctx.effect(
    () =>
      onStatus('entity/status-changed', (ev) => {
        if (ev.status !== 'paused' && ev.status !== 'deleting') return;
        for (const room of store.roomsForEntity(ev.entityId)) {
          cancelRoom(room.id);
        }
      }),
    `${name}:entity-status`,
  );

  ctx.effect(
    () => () => {
      disposed = true;
      cancelAllRooms();
    },
    `${name}:dispose`,
  );

  // 5. Control RPCs
  ctx.effect(
    () =>
      ctx.control.register('group.list', async () => {
        await loadPromise;
        const rooms = store.listRooms();
        const views = await Promise.all(rooms.map((r) => resolveRoomView(r)));
        return { rooms: views };
      }),
    `${name}:rpc:group.list`,
  );

  ctx.effect(
    () =>
      ctx.control.register('group.create', async (params) => {
        await loadPromise;
        const memberIdsRaw = params['memberIds'];
        if (!Array.isArray(memberIdsRaw)) {
          throw new WispError('INVALID_PARAMS', 'memberIds 必须是数组');
        }
        for (const id of memberIdsRaw) {
          if (!isUuid(id) || ctx.entities.get(id) === undefined) {
            throw new WispError('INVALID_PARAMS', `成员不存在或不可用：${String(id)}`);
          }
        }
        const room = await store.createRoom({
          name: params['name'] as string,
          memberIds: memberIdsRaw as string[],
          ...(params['maxConsecutiveTurns'] !== undefined
            ? { maxConsecutiveTurns: params['maxConsecutiveTurns'] as number }
            : {}),
          ...(params['muteWhenPlaying'] !== undefined
            ? { muteWhenPlaying: params['muteWhenPlaying'] as boolean }
            : {}),
        });
        const view = await resolveRoomView(room);
        emitGroupEvent({ kind: 'room-updated', groupId: room.id, room: view });
        return { room: view };
      }),
    `${name}:rpc:group.create`,
  );

  ctx.effect(
    () =>
      ctx.control.register('group.update', async (params) => {
        await loadPromise;
        const groupId = params['groupId'];
        if (!isUuid(groupId)) {
          throw new WispError('INVALID_PARAMS', 'groupId 必须是小写 UUID v4');
        }
        if (params['memberIds'] !== undefined) {
          if (!Array.isArray(params['memberIds'])) {
            throw new WispError('INVALID_PARAMS', 'memberIds 必须是数组');
          }
          for (const id of params['memberIds']) {
            if (!isUuid(id) || ctx.entities.get(id) === undefined) {
              throw new WispError('INVALID_PARAMS', `成员不存在或不可用：${String(id)}`);
            }
          }
        }
        const room = await store.updateRoom(groupId, {
          ...(params['name'] !== undefined ? { name: params['name'] as string } : {}),
          ...(params['memberIds'] !== undefined
            ? { memberIds: params['memberIds'] as string[] }
            : {}),
          ...(params['maxConsecutiveTurns'] !== undefined
            ? { maxConsecutiveTurns: params['maxConsecutiveTurns'] as number }
            : {}),
          ...(params['muteWhenPlaying'] !== undefined
            ? { muteWhenPlaying: params['muteWhenPlaying'] as boolean }
            : {}),
        });
        const view = await resolveRoomView(room);
        emitGroupEvent({ kind: 'room-updated', groupId: room.id, room: view });
        return { room: view };
      }),
    `${name}:rpc:group.update`,
  );

  ctx.effect(
    () =>
      ctx.control.register('group.delete', async (params) => {
        await loadPromise;
        const groupId = params['groupId'];
        if (!isUuid(groupId)) {
          throw new WispError('INVALID_PARAMS', 'groupId 必须是小写 UUID v4');
        }
        cancelRoom(groupId);
        const deleted = await store.deleteRoom(groupId);
        emitGroupEvent({ kind: 'room-deleted', groupId });
        return { groupId, deleted };
      }),
    `${name}:rpc:group.delete`,
  );

  ctx.effect(
    () =>
      ctx.control.register('group.messages', async (params) => {
        await loadPromise;
        const groupId = params['groupId'];
        if (!isUuid(groupId)) {
          throw new WispError('INVALID_PARAMS', 'groupId 必须是小写 UUID v4');
        }
        if (store.getRoom(groupId) === null) {
          throw new WispError('INVALID_PARAMS', `群聊不存在：${groupId}`);
        }
        const limit = typeof params['limit'] === 'number' ? params['limit'] : 80;
        const messages = await store.readRecentMessages(groupId, limit);
        return { groupId, messages };
      }),
    `${name}:rpc:group.messages`,
  );

  ctx.effect(
    () =>
      ctx.control.register('group.post', async (params) => {
        const groupId = params['groupId'];
        if (!isUuid(groupId)) {
          throw new WispError('INVALID_PARAMS', 'groupId 必须是小写 UUID v4');
        }
        if (typeof params['text'] !== 'string') {
          throw new WispError('INVALID_PARAMS', 'text 必须是字符串');
        }
        const { message } = await postUserMessage(groupId, params['text']);
        return { groupId, message };
      }),
    `${name}:rpc:group.post`,
  );

  ctx.effect(
    () =>
      ctx.control.register('group.nudge', async (params) => {
        const groupId = params['groupId'];
        if (!isUuid(groupId)) {
          throw new WispError('INVALID_PARAMS', 'groupId 必须是小写 UUID v4');
        }
        const hint = typeof params['hint'] === 'string' ? params['hint'] : undefined;
        return nudgeGroup(groupId, hint);
      }),
    `${name}:rpc:group.nudge`,
  );

  const service: GroupChatService = {
    listRoomsForEntity: (entityId: string) => store.roomsForEntity(entityId),
    readRecentMessages: (groupId: string, limit?: number) => store.readRecentMessages(groupId, limit),
    onUserMessage(listener) {
      userMessageListeners.add(listener);
      return () => {
        userMessageListeners.delete(listener);
      };
    },
    async removeMember(entityId: string): Promise<void> {
      await loadPromise;
      const updatedRooms = await store.removeMemberFromAllRooms(entityId);
      for (const room of updatedRooms) {
        cancelRoom(room.id);
        const view = await resolveRoomView(room);
        emitGroupEvent({ kind: 'room-updated', groupId: room.id, room: view });
      }
    },
    cancelAll: cancelAllRooms,
  };

  config?.onReady?.(service);
}

const groupChatPlugin = {
  name,
  inject,
  apply,
};

export default groupChatPlugin;
