/**
 * Built-in Cordis plugin: `@wisp/plugin-peer-chat`.
 *
 * Supports both V2 single-reply anti-loop mode (default `maxConsecutiveReplies = 1`)
 * and deadlock-free multi-turn 1-on-1 companion chat with turn-aware wind-down
 * reminders, displayName/entityId resolution, and a dynamic `[活跃伙伴通讯录]`
 * context provider showing which companions are currently inside a world vs outside.
 */

import { randomUUID } from 'node:crypto';
import type { Context } from '@deepseek-ai/cordis';
import {
  defineTool,
  type JsonSchema,
  type PreTurnState,
  type PromptContextProvider,
  type PromptSection,
  type ToolExecContext,
  type TriggerEnvelope,
  type TurnOutcomeStatus,
} from '@wisp/plugin-api';
import { WispError } from '../../kernel/errors.js';

export const name = 'wisp-plugin-peer-chat';

export const inject = ['entities', 'tools', 'prompts'] as const;

export const MAX_PEER_TEXT_CODE_POINTS = 1024;
export const PEER_ROSTER_CONTEXT_NAME = 'peer-roster';
export const PEER_ROSTER_CONTEXT_ORDER = 35;

export type PeerMessagePhase = 'initial' | 'terminal-reply';

export interface PeerChatPluginConfig {
  /** Maximum consecutive peer replies allowed before auto-downgrading to `terminal-reply` (default `1`). */
  readonly maxConsecutiveReplies?: number;
  /** Maximum multi-turn outbound peer messages per sender per hour (default `60`). */
  readonly maxMessagesPerHour?: number;
  /** Turn index at which to start gently reminding companions to wrap up or `stay_silent` (default `3`). */
  readonly windDownRemindTurn?: number;
  /** Delay before delivering asynchronous multi-turn peer messages (ms; defaults to jitter around 1500ms). */
  readonly replyDelayMs?: number;
  /** Optional sync resolver returning the display label of the world an entity is currently in. */
  readonly getEntityWorldLabel?: (entityId: string) => string | null;
  /** Optional sync predicate filtering active entities for roster & displayName lookup. */
  readonly isEntityActive?: (entityId: string) => boolean;
}

export interface MessagePeerArgs {
  readonly targetEntityId: string;
  readonly text: string;
}

export interface MessagePeerResult {
  readonly ok: boolean;
  readonly messageId: string;
  readonly targetEntityId: string;
  readonly targetDisplayName?: string;
  readonly phase: PeerMessagePhase;
  readonly turnIndex?: number;
  readonly targetStatus: TurnOutcomeStatus | 'queued';
}

const MESSAGE_PEER_PARAMETERS: JsonSchema = {
  type: 'object',
  properties: {
    targetEntityId: {
      type: 'string',
      minLength: 1,
      description: '目标伙伴的 entityId 或展示名（参考 [活跃伙伴通讯录]）。',
    },
    text: {
      type: 'string',
      minLength: 1,
      description: '发送给目标伙伴的单对单私聊内容。',
    },
  },
  required: ['targetEntityId', 'text'],
  additionalProperties: false,
};

const PEER_CHAT_PROMPT_SECTION: PromptSection = {
  name: 'peer-chat',
  order: 60,
  loops: ['main'],
  text: [
    '## 同伴互聊（peer-chat）',
    `- 需要向其他伙伴单对单发私信时可调用 \`message_peer\`，禁止向自己发消息；\`targetEntityId\` 可填伙伴的 entityId 或展示名（详见 \`[活跃伙伴通讯录]\`），单条消息不超过 ${MAX_PEER_TEXT_CODE_POINTS} 个 Unicode 字符（code points）。`,
    '- 当你进了某个世界发现伙伴不在里面、想招呼她一起来玩，或者有话想单独跟她说时，可以直接用 `message_peer` 找她；收到伙伴的邀请时，也可按自己的心情回复，想一起玩就直接调用 `play_join_world` 加入，不想去就婉拒或保持沉默。',
    '- 若对方已经和你同在一个世界里，日常沟通请直接用当前世界的发言工具，不要把日常对话发进 `message_peer`（`message_peer` 主要用于招呼还在外面的伙伴一起玩，或私下说悄悄话）。',
    '- 连续互聊多轮后系统会温和提醒你是否要结束这段对话；聊得差不多或无需回应时直接调用 `stay_silent` 自然收尾。达到轮次上限后发出的消息会自动标记为终结回复（`terminal-reply`），对方仅记入记忆、不再自动触发新一轮模型回复，以防无限互聊。',
  ].join('\n'),
};

function isTerminalReplyTrigger(trigger: PreTurnState['trigger']): boolean {
  return (
    trigger.sourceKind === 'peer' &&
    trigger.meta['phase'] === 'terminal-reply'
  );
}

export function apply(ctx: Context, config?: PeerChatPluginConfig): void {
  const maxReplies =
    typeof config?.maxConsecutiveReplies === 'number' && Number.isFinite(config.maxConsecutiveReplies)
      ? Math.max(1, Math.trunc(config.maxConsecutiveReplies))
      : 1;
  const maxMessagesPerHour =
    typeof config?.maxMessagesPerHour === 'number' && Number.isFinite(config.maxMessagesPerHour)
      ? Math.max(1, Math.trunc(config.maxMessagesPerHour))
      : 60;
  const windDownTurn =
    typeof config?.windDownRemindTurn === 'number' && Number.isFinite(config.windDownRemindTurn)
      ? Math.max(2, Math.trunc(config.windDownRemindTurn))
      : 3;
  const isEntityActive = config?.isEntityActive ?? (() => true);
  const getEntityWorldLabel = config?.getEntityWorldLabel ?? (() => null);

  const nextReplyDelayMs = (): number => {
    if (typeof config?.replyDelayMs === 'number' && Number.isFinite(config.replyDelayMs)) {
      return Math.max(0, Math.trunc(config.replyDelayMs));
    }
    return Math.round(1500 * (0.75 + Math.random() * 0.5));
  };

  const pendingTimers = new Set<ReturnType<typeof setTimeout>>();
  const authorizedEvents = new Map<string, { readonly targetEntityId: string; readonly createdAtMs: number }>();
  const senderHourlyBuckets = new Map<string, number[]>();
  const HOUR_MS = 3_600_000;
  const AUTH_TTL_MS = 5 * 60_000;
  let disposed = false;

  const pruneAuthorizedEvents = (nowMs: number): void => {
    const cutoff = nowMs - AUTH_TTL_MS;
    for (const [id, rec] of authorizedEvents.entries()) {
      if (rec.createdAtMs <= cutoff) authorizedEvents.delete(id);
    }
  };

  const listActiveEntities = () => {
    if (typeof ctx.entities.list !== 'function') return [];
    return ctx.entities.list().filter((e) => isEntityActive(e.entityId));
  };

  const resolveDisplayName = (entityId: string): string => {
    const scope = ctx.entities.get(entityId);
    const trimmed = scope?.config?.displayName?.trim() ?? '';
    return trimmed !== '' ? trimmed : entityId.slice(0, 8);
  };

  // 1. V2 anti-loop guard + Decision 1B single-use taskType upgrade for multi-turn mode.
  ctx.on('agent/pre-turn', async (state: PreTurnState) => {
    if (isTerminalReplyTrigger(state.trigger)) {
      if (state.trigger.meta['eventRecorded'] !== true) {
        await state.scope.memory.append({
          kind: 'event',
          eventId: state.trigger.eventId,
          sourceKind: 'peer',
          sourceActorId: state.trigger.sourceActorId,
          sourceRef: { phase: 'terminal-reply' },
          payload: { text: state.trigger.content },
          createdAtMs: state.trigger.createdAtMs,
          disposition: 'accepted-terminal',
        });
      }

      state.skip = true;
      state.skipReason = 'peer-terminal-reply';
      return state;
    }

    if (maxReplies > 1 && state.trigger.sourceKind === 'peer') {
      pruneAuthorizedEvents(Date.now());
      const auth = authorizedEvents.get(state.trigger.eventId);
      if (auth !== undefined && auth.targetEntityId === state.scope.entityId) {
        authorizedEvents.delete(state.trigger.eventId);
        state.trigger = Object.freeze({
          ...state.trigger,
          taskType: 'external',
        });
        return state;
      }
    }
    return undefined;
  });

  // 2. Register `message_peer` write tool scoped to main interactive loop.
  const messagePeerTool = defineTool<MessagePeerArgs, MessagePeerResult>({
    name: 'message_peer',
    description:
      '向另一个活跃伙伴实体发送一条单对单私聊消息（targetEntityId 可填伙伴 ID 或展示名）；适合招呼伙伴一起进世界玩或单独聊几句。多轮后会有收尾提醒，达到上限会自动标记为 terminal-reply（终结回复）以防止无限循环。',
    parameters: MESSAGE_PEER_PARAMETERS,
    mode: 'write',
    loops: ['main'],
    async execute(args: MessagePeerArgs, exec: ToolExecContext): Promise<MessagePeerResult> {
      if (isTerminalReplyTrigger(exec.trigger)) {
        throw new WispError(
          'INVALID_PARAMS',
          'terminal-reply 回合禁止继续发送互聊消息（V2 防循环保护）',
        );
      }

      if (typeof args.targetEntityId !== 'string' || args.targetEntityId.trim().length === 0) {
        throw new WispError('INVALID_PARAMS', 'targetEntityId 必须是非空字符串');
      }

      if (typeof args.text !== 'string') {
        throw new WispError('INVALID_PARAMS', '互聊 text 必须是非空字符串');
      }

      const sanitizedText = args.text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u0080-\u009f]/g, '');
      if (sanitizedText.trim().length === 0) {
        throw new WispError('INVALID_PARAMS', '互聊 text 必须包含非空白字符');
      }

      const rawTarget = args.targetEntityId.trim();
      let target = ctx.entities.get(rawTarget);
      if (target === undefined) {
        const lowerTarget = rawTarget.toLowerCase();
        const matches = listActiveEntities().filter(
          (e) => (e.config?.displayName?.trim().toLowerCase() ?? '') === lowerTarget,
        );
        if (matches.length > 1) {
          throw new WispError('INVALID_PARAMS', `有多个同名伙伴「${rawTarget}」，请改用具体 entityId`);
        }
        if (matches.length === 1) {
          target = matches[0];
        }
      }

      const resolvedId = target !== undefined ? target.entityId : rawTarget;
      if (resolvedId === exec.entityId) {
        throw new WispError('INVALID_PARAMS', '互聊禁止向自身发送消息（targetEntityId 不能等于当前实体）');
      }

      const codePointLength = [...sanitizedText].length;
      if (codePointLength > MAX_PEER_TEXT_CODE_POINTS) {
        throw new WispError(
          'INVALID_PARAMS',
          `互聊 text 超过 ${MAX_PEER_TEXT_CODE_POINTS} code points（实际 ${codePointLength}）`,
        );
      }

      if (target === undefined) {
        throw new WispError(
          'ENTITY_NOT_FOUND',
          `目标实体不存在或不可用：${args.targetEntityId}`,
        );
      }

      const targetDisplayName = target.config?.displayName?.trim() || undefined;
      const prevTurn =
        exec.trigger.sourceKind === 'peer'
          ? typeof exec.trigger.meta['peerTurnIndex'] === 'number' &&
            Number.isFinite(exec.trigger.meta['peerTurnIndex'])
            ? Math.max(1, Math.trunc(exec.trigger.meta['peerTurnIndex']))
            : 1
          : 0;
      const nextTurn = prevTurn + 1;
      const phase: PeerMessagePhase =
        exec.trigger.sourceKind === 'peer' && nextTurn > maxReplies ? 'terminal-reply' : 'initial';
      const messageId = `peer-${randomUUID()}`;

      let deliveredContent = sanitizedText;
      if (maxReplies > 1 && phase === 'initial') {
        const senderName = resolveDisplayName(exec.entityId);
        const senderWorld = getEntityWorldLabel(exec.entityId)?.trim() ?? '';
        const targetWorld = getEntityWorldLabel(resolvedId)?.trim() ?? '';
        const sameWorld = senderWorld !== '' && senderWorld === targetWorld;
        let hint: string;
        if (nextTurn < windDownTurn) {
          hint = sameWorld
            ? `（这是 ${senderName} 发来的单对单悄悄话：你们目前同在「${senderWorld}」里，日常互动可直接用世界公屏，想私下回一句再调 message_peer，不需要回就 stay_silent。）`
            : `（这是 ${senderName} 发来的单对单私信：想回复可调 message_peer；若对方约你一起进某个世界玩、你也想去可直接调 play_join_world；不需要回应就 stay_silent。）`;
        } else if (nextTurn < maxReplies) {
          hint = `（你们已经单对单连聊了 ${String(nextTurn)} 轮了，如果聊得差不多或只是顺口附和，可以考虑自然收尾或直接 stay_silent 结束这段对话；想继续回一句再调 message_peer。）`;
        } else {
          hint = `（你们已经单对单连聊了 ${String(nextTurn)} 轮，本次若再调 message_peer 回复将作为最后一句收尾送达对方记忆、不再触发新一轮回复；也可直接 stay_silent 结束对话。）`;
        }
        deliveredContent = `[伙伴私聊 · 来自 ${senderName}] ${sanitizedText}\n${hint}`;
      }

      // Async decoupled delivery for multi-turn initial messages prevents A <-> B mutual turn deadlock.
      if (maxReplies > 1 && phase === 'initial') {
        const nowMs = Date.now();
        pruneAuthorizedEvents(nowMs);
        let bucket = senderHourlyBuckets.get(exec.entityId);
        if (bucket === undefined) {
          bucket = [];
          senderHourlyBuckets.set(exec.entityId, bucket);
        }
        const cutoff = nowMs - HOUR_MS;
        while (bucket.length > 0 && bucket[0]! <= cutoff) {
          bucket.shift();
        }
        if (bucket.length >= maxMessagesPerHour) {
          return {
            ok: false,
            messageId,
            targetEntityId: resolvedId,
            ...(targetDisplayName !== undefined ? { targetDisplayName } : {}),
            phase: 'initial',
            turnIndex: nextTurn,
            targetStatus: 'skipped',
          };
        }
        bucket.push(nowMs);
        authorizedEvents.set(messageId, { targetEntityId: resolvedId, createdAtMs: nowMs });

        exec.recordExternalSpeech({
          channel: `peer:${resolvedId}`,
          text: sanitizedText,
        });

        const delayMs = nextReplyDelayMs();
        const timer = setTimeout(() => {
          pendingTimers.delete(timer);
          if (disposed) return;
          if (!isEntityActive(resolvedId) || ctx.entities.get(resolvedId) === undefined) return;
          void ctx.entities
            .enqueueTrigger(resolvedId, {
              eventId: messageId,
              sourceKind: 'peer',
              sourceActorId: exec.entityId,
              content: deliveredContent,
              allowSilence: true,
              meta: {
                phase: 'initial',
                messageId,
                peerTurnIndex: nextTurn,
              },
            })
            .catch(() => undefined);
        }, delayMs);
        timer.unref?.();
        pendingTimers.add(timer);

        return {
          ok: true,
          messageId,
          targetEntityId: resolvedId,
          ...(targetDisplayName !== undefined ? { targetDisplayName } : {}),
          phase: 'initial',
          turnIndex: nextTurn,
          targetStatus: 'queued',
        };
      }

      const outcome = await ctx.entities.enqueueTrigger(resolvedId, {
        eventId: messageId,
        sourceKind: 'peer',
        sourceActorId: exec.entityId,
        content: deliveredContent,
        allowSilence: true,
        meta: {
          phase,
          messageId,
          peerTurnIndex: nextTurn,
        },
      });

      if (outcome.status === 'halted' || outcome.status === 'failed') {
        return {
          ok: false,
          messageId,
          targetEntityId: resolvedId,
          ...(targetDisplayName !== undefined ? { targetDisplayName } : {}),
          phase,
          turnIndex: nextTurn,
          targetStatus: outcome.status,
        };
      }

      exec.recordExternalSpeech({
        channel: `peer:${resolvedId}`,
        text: sanitizedText,
      });

      return {
        ok: true,
        messageId,
        targetEntityId: resolvedId,
        ...(targetDisplayName !== undefined ? { targetDisplayName } : {}),
        phase,
        turnIndex: nextTurn,
        targetStatus: outcome.status,
      };
    },
  });

  ctx.effect(
    () => ctx.tools.register(messagePeerTool),
    `${name}:tool:message_peer`,
  );

  // 3. Dynamic companion roster context showing active peers and whether they are currently in a world.
  const peerRosterContext: PromptContextProvider = {
    name: PEER_ROSTER_CONTEXT_NAME,
    order: PEER_ROSTER_CONTEXT_ORDER,
    loops: ['main'],
    render(scope, trigger: TriggerEnvelope): string | null {
      if (trigger.meta['channel'] === 'group') return null;
      if (typeof ctx.entities.list !== 'function') return null;
      const peers = listActiveEntities().filter((e) => e.entityId !== scope.entityId);
      if (peers.length === 0) return null;
      const selfWorld = getEntityWorldLabel(scope.entityId)?.trim() ?? '';
      const lines = ['[活跃伙伴通讯录]（可用 message_peer 单对单私聊，targetEntityId 可填伙伴名或 ID）'];
      for (const peer of peers) {
        const displayName = peer.config?.displayName?.trim() || peer.entityId.slice(0, 8);
        const peerWorld = getEntityWorldLabel(peer.entityId)?.trim() ?? '';
        const where =
          peerWorld !== '' && selfWorld !== '' && peerWorld === selfWorld
            ? `当前和你同在「${peerWorld}」里，日常对话直接用当前世界公屏即可，私聊仅用于悄悄话`
            : peerWorld !== ''
              ? `当前在「${peerWorld}」里`
              : '当前不在世界里，想约她一起玩可直接 message_peer 招呼';
        lines.push(`- ${displayName}（id: ${peer.entityId}；${where}）`);
      }
      return lines.join('\n');
    },
  };

  ctx.effect(
    () => ctx.prompts.context(peerRosterContext),
    `${name}:context:${PEER_ROSTER_CONTEXT_NAME}`,
  );

  // 4. Register static peer-chat etiquette prompt section (KV-cache friendly).
  ctx.effect(
    () => ctx.prompts.section(PEER_CHAT_PROMPT_SECTION),
    `${name}:prompt:peer-chat`,
  );

  // 5. Clear pending async multi-turn delivery timers & tokens on disposal.
  ctx.effect(
    () => () => {
      disposed = true;
      for (const t of pendingTimers) {
        clearTimeout(t);
      }
      pendingTimers.clear();
      authorizedEvents.clear();
      senderHourlyBuckets.clear();
    },
    `${name}:dispose`,
  );
}

const peerChatPlugin = {
  name,
  inject,
  apply,
};

export default peerChatPlugin;
