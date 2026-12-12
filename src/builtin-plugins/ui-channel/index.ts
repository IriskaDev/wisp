/**
 * Built-in Cordis plugin `@wisp/plugin-ui-channel`.
 *
 * Registers the explicit Desktop 1v1 UI speech tool (`ui_say`) so that raw model
 * text remains strictly internal thinking across every trigger kind and only
 * explicit tool calls emit outward speech.
 */

import type { Context } from '@deepseek-ai/cordis';
import {
  defineTool,
  type JsonSchema,
  type ToolExecContext,
} from '@wisp/plugin-api';

import {
  UI_SAY_TOOL_NAME,
  UI_SPEECH_CHANNEL,
} from '../../loop/channels.js';

export { UI_SAY_TOOL_NAME, UI_SPEECH_CHANNEL };

export const name = 'wisp-plugin-ui-channel';
export const inject = ['tools'] as const;

export interface UiSayArgs {
  readonly text: string;
  readonly continueTurn?: boolean;
}

export interface UiSayResult {
  readonly sent: true;
  readonly channel: typeof UI_SPEECH_CHANNEL;
  readonly continuing?: true;
}

const UI_SAY_PARAMETERS: JsonSchema = {
  type: 'object',
  properties: {
    text: {
      type: 'string',
      minLength: 1,
      maxLength: 4096,
      description: '发送到桌面一对一私聊窗口的文本内容',
    },
    continueTurn: {
      type: 'boolean',
      description:
        '默认为 false（当前工具批次完成后结束本回合）；仅当发言后还需继续多步工具操作时设为 true',
    },
  },
  required: ['text'],
  additionalProperties: false,
};

const uiSayTool = defineTool<UiSayArgs, UiSayResult>({
  name: UI_SAY_TOOL_NAME,
  description:
    '向桌面一对一私聊窗口发送消息。仅用于回复用户在桌面 UI 发来的消息，或在非游戏场景主动通过桌面联系用户；回复游戏内聊天或游戏内遭遇时请使用对应游戏的发言工具，勿调用本工具。默认在当前工具批次完成后结束本回合；若发言后还需继续多步操作，设 continueTurn: true。',
  mode: 'write',
  loops: ['main'],
  parameters: UI_SAY_PARAMETERS,
  async execute(args: UiSayArgs, exec: ToolExecContext): Promise<UiSayResult> {
    const rawText = args !== null && typeof args === 'object' ? args.text : undefined;
    if (typeof rawText !== 'string') {
      throw new Error('发言内容不能为空');
    }
    const sanitized = rawText.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u0080-\u009f]/g, '');
    if (sanitized.trim().length === 0) {
      throw new Error('发言内容不能为空');
    }
    if ([...sanitized].length > 4096) {
      throw new Error('发言内容超过 4096 字符上限');
    }

    exec.recordExternalSpeech({
      channel: UI_SPEECH_CHANNEL,
      text: sanitized,
    });

    const continuing = args.continueTurn === true;
    if (!continuing) {
      exec.concludeTurn();
    }

    return continuing
      ? { sent: true, channel: UI_SPEECH_CHANNEL, continuing: true }
      : { sent: true, channel: UI_SPEECH_CHANNEL };
  },
});

export function apply(ctx: Context): void {
  ctx.effect(() => ctx.tools.register(uiSayTool), `${name}:tool:${UI_SAY_TOOL_NAME}`);
}

const uiChannelPlugin = {
  name,
  inject,
  apply,
};

export default uiChannelPlugin;
