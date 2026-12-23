/**
 * Built-in Cordis plugin `@wisp/plugin-silence` (architecture D6).
 *
 * Enforces channel-aware silence semantics:
 *   - Direct UI user turns (`trigger.allowSilence === false`) never expose `stay_silent`
 *     and defensively reject direct execution.
 *   - External / game / observation / peer / schedule turns (`trigger.allowSilence === true`)
 *     expose `stay_silent` so the entity can explicitly conclude a turn silently instead of
 *     emitting channel speech.
 */

import type { Context } from '@deepseek-ai/cordis';
import {
  defineTool,
  type JsonSchema,
  type PromptSection,
  type ToolExecContext,
  type ToolMetadata,
  type ToolRestrictContext,
} from '@wisp/plugin-api';

export const name = 'wisp-plugin-silence';
export const inject = ['tools', 'prompts'] as const;

const STAY_SILENT_TOOL_NAME = 'stay_silent';

export type StaySilentArgs = {
  readonly reason?: string;
};

export type StaySilentResult =
  | { readonly ok: true; readonly silent: true }
  | { readonly ok: true; readonly silent: true; readonly reason: string };

const STAY_SILENT_PARAMETERS: JsonSchema = {
  type: 'object',
  properties: {
    reason: {
      type: 'string',
      maxLength: 256,
    },
  },
  additionalProperties: false,
};

const CHANNEL_SILENCE_POLICY_SECTION: PromptSection = {
  name: 'channel-silence-policy',
  order: 15,
  loops: ['main'],
  text: [
    '发言与沉默渠道规则：',
    '- 普通输出文本仅作内部思考，绝不发往任何外部频道；内部思考保持第一人称视角，需对外发言时再调显式渠道工具（无需每次额外输出独白）。',
    '- 渠道分工：桌面私聊（`ui-user`，一对一，不可沉默）调 `ui_say`；游戏公屏调游玩情境提示的发言工具，绝不用 `ui_say` 刷屏；同伴互聊调 `message_peer`。',
    '- 多人公屏（`external`）允许不做任何回应：收到任意对话先判断是不是对你说的（看称呼/上下文/朝向）；若不是，再判断是否要插嘴，不插嘴直接调 `stay_silent`（勿抢接别人的活）。',
    '- 外部观察、自主巡检或无需发声时，默认调用 `stay_silent` 保持沉默。',
  ].join('\n'),
};

const staySilentTool = defineTool<StaySilentArgs, StaySilentResult>({
  name: STAY_SILENT_TOOL_NAME,
  description:
    'End the current turn silently without sending any external speech. Available on turns where silence is allowed (external/public game chat addressed to someone else when you choose not to chime in, observation, peer, or schedule triggers).',
  mode: 'write',
  loops: ['main'],
  parameters: STAY_SILENT_PARAMETERS,
  async execute(args: StaySilentArgs, exec: ToolExecContext): Promise<StaySilentResult> {
    if (exec.trigger.allowSilence !== true) {
      throw new Error(
        `Tool "${STAY_SILENT_TOOL_NAME}" is not allowed when trigger.allowSilence is false (sourceKind=${exec.trigger.sourceKind}).`,
      );
    }

    const rawReason =
      args !== null && typeof args === 'object' && typeof args.reason === 'string'
        ? args.reason
        : undefined;
    const reason =
      rawReason !== undefined && rawReason.trim().length > 0 ? rawReason : undefined;

    exec.concludeTurn({ silent: true });

    return reason !== undefined
      ? { ok: true, silent: true, reason }
      : { ok: true, silent: true };
  },
});

function restrictStaySilent(tool: ToolMetadata, restrictCtx: ToolRestrictContext): boolean {
  if (tool.name === STAY_SILENT_TOOL_NAME) {
    return restrictCtx.trigger.allowSilence === true;
  }
  return true;
}

export function apply(ctx: Context): void {
  ctx.effect(() => ctx.tools.register(staySilentTool), `${name}:tool:${STAY_SILENT_TOOL_NAME}`);
  ctx.effect(() => ctx.tools.restrict(restrictStaySilent), `${name}:restrict:${STAY_SILENT_TOOL_NAME}`);
  ctx.effect(
    () => ctx.prompts.section(CHANNEL_SILENCE_POLICY_SECTION),
    `${name}:section:${CHANNEL_SILENCE_POLICY_SECTION.name}`,
  );
}

const silencePlugin = {
  name,
  inject,
  apply,
};

export default silencePlugin;
