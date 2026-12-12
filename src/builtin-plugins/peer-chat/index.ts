/**
 * Built-in Cordis plugin: `@wisp/plugin-peer-chat`.
 *
 * Preserves the V2 peer-chat anti-loop invariant:
 *   - Inbound `peer` triggers with `meta.phase === 'terminal-reply'` are recorded
 *     into the entity's isolated memory (when not already recorded) and
 *     short-circuited in `agent/pre-turn` (`state.skip = true`) so zero LLM calls
 *     are made and zero quota is consumed.
 *   - Outbound `message_peer` calls enforce no self-messaging, bounded Unicode
 *     code-point length (`MAX_PEER_TEXT_CODE_POINTS = 1024`), valid target entity,
 *     defense-in-depth refusal during `terminal-reply` turns, and automatic
 *     downgrade from `peer/initial` turns to `terminal-reply`.
 */

import { randomUUID } from 'node:crypto';
import type { Context } from '@deepseek-ai/cordis';
import {
  defineTool,
  type JsonSchema,
  type PreTurnState,
  type PromptSection,
  type ToolExecContext,
  type TurnOutcomeStatus,
} from '@wisp/plugin-api';
import { WispError } from '../../kernel/errors.js';

export const name = 'wisp-plugin-peer-chat';

export const inject = ['entities', 'tools', 'prompts'] as const;

export const MAX_PEER_TEXT_CODE_POINTS = 1024;

export type PeerMessagePhase = 'initial' | 'terminal-reply';

export interface MessagePeerArgs {
  readonly targetEntityId: string;
  readonly text: string;
}

export interface MessagePeerResult {
  readonly ok: boolean;
  readonly messageId: string;
  readonly targetEntityId: string;
  readonly phase: PeerMessagePhase;
  readonly targetStatus: TurnOutcomeStatus;
}

const MESSAGE_PEER_PARAMETERS: JsonSchema = {
  type: 'object',
  properties: {
    targetEntityId: { type: 'string', minLength: 1 },
    text: { type: 'string', minLength: 1 },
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
    `- 需要向其他伙伴发话时可调用 \`message_peer\`，禁止向自己发消息，单条消息不超过 ${MAX_PEER_TEXT_CODE_POINTS} 个 Unicode 字符（code points）。`,
    '- 收到同伴发来的初始消息（`peer/initial`）时，最多进行一次简短回复：你在该回合调用 `message_peer` 发出的消息会自动标记为终结回复（`terminal-reply`），对方仅记入记忆、不再自动触发新一轮模型回复，以防无限互聊；若无需回应请保持沉默。',
  ].join('\n'),
};

function isTerminalReplyTrigger(trigger: PreTurnState['trigger']): boolean {
  return (
    trigger.sourceKind === 'peer' &&
    trigger.meta['phase'] === 'terminal-reply'
  );
}

export function apply(ctx: Context): void {
  // 1. V2 anti-loop guard: short-circuit peer terminal-reply before any LLM call or quota spend.
  ctx.on('agent/pre-turn', async (state: PreTurnState) => {
    if (!isTerminalReplyTrigger(state.trigger)) {
      return;
    }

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
  });

  // 2. Register `message_peer` write tool scoped to main interactive loop.
  const messagePeerTool = defineTool<MessagePeerArgs, MessagePeerResult>({
    name: 'message_peer',
    description:
      '向另一个活跃伙伴实体发送一条互聊消息；若当前回合本身是同伴消息触发，发出消息将自动标记为 terminal-reply（终结回复）以防止无限循环。',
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

      if (typeof args.targetEntityId !== 'string' || args.targetEntityId.length === 0) {
        throw new WispError('INVALID_PARAMS', 'targetEntityId 必须是非空字符串');
      }

      if (typeof args.text !== 'string') {
        throw new WispError('INVALID_PARAMS', '互聊 text 必须是非空字符串');
      }

      const sanitizedText = args.text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u0080-\u009f]/g, '');
      if (sanitizedText.trim().length === 0) {
        throw new WispError('INVALID_PARAMS', '互聊 text 必须包含非空白字符');
      }

      if (args.targetEntityId === exec.entityId) {
        throw new WispError('INVALID_PARAMS', '互聊禁止向自身发送消息（targetEntityId 不能等于当前实体）');
      }

      const codePointLength = [...sanitizedText].length;
      if (codePointLength > MAX_PEER_TEXT_CODE_POINTS) {
        throw new WispError(
          'INVALID_PARAMS',
          `互聊 text 超过 ${MAX_PEER_TEXT_CODE_POINTS} code points（实际 ${codePointLength}）`,
        );
      }

      const target = ctx.entities.get(args.targetEntityId);
      if (target === undefined) {
        throw new WispError(
          'ENTITY_NOT_FOUND',
          `目标实体不存在或不可用：${args.targetEntityId}`,
        );
      }

      const phase: PeerMessagePhase =
        exec.trigger.sourceKind === 'peer' ? 'terminal-reply' : 'initial';
      const messageId = `peer-${randomUUID()}`;

      const outcome = await ctx.entities.enqueueTrigger(args.targetEntityId, {
        eventId: messageId,
        sourceKind: 'peer',
        sourceActorId: exec.entityId,
        content: sanitizedText,
        allowSilence: true,
        meta: {
          phase,
          messageId,
        },
      });

      if (outcome.status === 'halted' || outcome.status === 'failed') {
        return {
          ok: false,
          messageId,
          targetEntityId: args.targetEntityId,
          phase,
          targetStatus: outcome.status,
        };
      }

      exec.recordExternalSpeech({
        channel: `peer:${args.targetEntityId}`,
        text: sanitizedText,
      });

      return {
        ok: true,
        messageId,
        targetEntityId: args.targetEntityId,
        phase,
        targetStatus: outcome.status,
      };
    },
  });

  ctx.effect(
    () => ctx.tools.register(messagePeerTool),
    `${name}:tool:message_peer`,
  );

  // 3. Register static peer-chat etiquette prompt section (KV-cache friendly).
  ctx.effect(
    () => ctx.prompts.section(PEER_CHAT_PROMPT_SECTION),
    `${name}:prompt:peer-chat`,
  );
}

const peerChatPlugin = {
  name,
  inject,
  apply,
};

export default peerChatPlugin;
