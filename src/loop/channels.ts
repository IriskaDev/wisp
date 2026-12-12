/**
 * L1-owned constants for the built-in Desktop 1v1 UI speech channel.
 *
 * Kept inside `src/loop/` so `EntityLoopRunner` never imports from L2
 * `src/builtin-plugins/*`, while `@wisp/plugin-ui-channel` re-exports them.
 */

export const UI_SPEECH_CHANNEL = 'ui';
export const UI_SAY_TOOL_NAME = 'ui_say';
