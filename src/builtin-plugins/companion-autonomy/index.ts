/**
 * Built-in Cordis plugin: `@wisp/plugin-companion-autonomy`.
 *
 * Implements the per-companion profile-level autonomous activity master switch:
 *   - Default OFF (`enabled: false`), persisted at `<dataDir>/entities/<id>/autonomy.json`;
 *   - When enabled and the entity is active & NOT inside a game session, wakes up
 *     periodically using a single-use unforgeable Decision 1B token (`taskType: 'external'`);
 *   - Enforces granular permissions (`allowGroupChat`, `allowDirectMessage`, `allowJoinGame`)
 *     via `ctx.tools.restrict`;
 *   - Zero prompt bloat on normal turns: `companion-autonomy-brief` renders only when
 *     `trigger.meta['companionAutonomy'] === true`.
 */

import { randomUUID } from 'node:crypto';
import type { Context } from '@deepseek-ai/cordis';
import {
  defineTool,
  type JsonSchema,
  type PreTurnState,
  type PromptContextProvider,
  type ToolExecContext,
  type ToolMetadata,
  type ToolRestrictContext,
  type TriggerEnvelope,
  type TurnCommittedRecord,
} from '@wisp/plugin-api';

import {
  DEFAULT_PLAY_SELF_SCHEDULE_MAX_SEC,
  DEFAULT_PLAY_SELF_SCHEDULE_MIN_SEC,
  DESKTOP_SELF_SCHEDULE_OVERDUE_GRACE_MS,
  PLAY_SELF_SCHEDULE_OVERDUE_GRACE_MS,
  SELF_SCHEDULE_PROMPT_MAX_CHARS,
  SelfScheduleStore,
  type SelfScheduleScope,
} from '../../autonomy/self-schedule-store.js';
import {
  CompanionAutonomyStore,
  type CompanionAutonomyPatch,
} from '../../autonomy/store.js';
import { WispError } from '../../kernel/errors.js';
import { isUuid } from '../../kernel/state.js';
import { UI_SAY_TOOL_NAME, UI_SPEECH_CHANNEL } from '../../loop/channels.js';
import { formatPromptTurnTime } from '../../loop/prompt-assembler.js';
import { GROUP_SAY_TOOL_NAME, type GroupChatService } from '../group-chat/index.js';

export const name = 'wisp-plugin-companion-autonomy';
export const inject = ['entities', 'tools', 'prompts', 'control', 'kernel'] as const;
export const SCHEDULE_NEXT_THOUGHT_TOOL = 'schedule_next_thought';
export const SELF_SCHEDULE_HINT_CONTEXT_NAME = 'self-schedule-hint';

const HOUR_MS = 3_600_000;
const MAX_AUTONOMY_WAKEUPS_PER_HOUR = 12;
const MAX_BACKOFF_MINUTES = 120;

export interface CompanionAutonomyPluginConfig {
  readonly dataDir: string;
  readonly selfScheduleStore?: SelfScheduleStore;
  readonly isEntityInPlay?: (entityId: string) => boolean;
  readonly getActivePlayWorld?: (entityId: string) => {
    readonly pluginId: string;
    readonly worldKey: string;
    readonly worldLabel?: string;
  } | null;
  readonly onPlaySelfScheduleUpdated?: (entityId: string) => void;
  readonly playSelfScheduleMinSeconds?: number;
  readonly playSelfScheduleMaxSeconds?: number;
  readonly isEntityActive?: (entityId: string) => boolean;
  readonly isMainLoopBusy?: (entityId: string) => boolean;
  readonly getGroupChatService?: () => GroupChatService | null;
  readonly now?: () => number;
}

interface ScheduleNextThoughtArgs {
  readonly op?: 'set' | 'cancel';
  readonly delayMinutes?: number;
  readonly delaySeconds?: number;
  readonly prompt?: string;
}

type ScheduleNextThoughtResult =
  | {
      readonly ok: true;
      readonly op: 'set';
      readonly scope: SelfScheduleScope;
      readonly id: string;
      readonly fireAtMs: number;
      readonly fireAt: string;
      readonly delayMs: number;
      readonly clamped: boolean;
      readonly prompt: string;
      readonly rangeHint: string;
    }
  | {
      readonly ok: true;
      readonly op: 'cancel';
      readonly scope: SelfScheduleScope;
      readonly cleared: boolean;
    }
  | {
      readonly ok: false;
      readonly reason: 'bad-args' | 'not-eligible';
      readonly detail: string;
    };

function formatClockTime(ms: number): string {
  const dt = new Date(ms);
  const hh = String(dt.getHours()).padStart(2, '0');
  const mm = String(dt.getMinutes()).padStart(2, '0');
  const ss = String(dt.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

export function isInQuietHours(
  hour: number,
  startHour: number | null,
  endHour: number | null,
): boolean {
  if (startHour === null || endHour === null) return false;
  if (startHour === endHour) return true;
  if (startHour < endHour) {
    return hour >= startHour && hour < endHour;
  }
  return hour >= startHour || hour < endHour;
}

interface EntityAutonomyRuntime {
  timer: NodeJS.Timeout | null;
  unansweredCount: number;
  unansweredDmCount: number;
  wakeupTimestampsMs: number[];
}

export function apply(ctx: Context, config?: CompanionAutonomyPluginConfig): void {
  const dataDir = config?.dataDir ?? ctx.kernel.dataDir;
  const nowFn = config?.now ?? (() => Date.now());
  const isEntityInPlay = config?.isEntityInPlay ?? (() => false);
  const getActivePlayWorld = config?.getActivePlayWorld ?? (() => null);
  const onPlaySelfScheduleUpdated = config?.onPlaySelfScheduleUpdated ?? (() => {});
  const playMinSec = Math.max(
    1,
    Math.trunc(config?.playSelfScheduleMinSeconds ?? DEFAULT_PLAY_SELF_SCHEDULE_MIN_SEC),
  );
  const playMaxSec = Math.max(
    playMinSec,
    Math.trunc(config?.playSelfScheduleMaxSeconds ?? DEFAULT_PLAY_SELF_SCHEDULE_MAX_SEC),
  );
  const isEntityActive = config?.isEntityActive ?? ((id: string) => ctx.entities.get(id) !== undefined);
  const isMainLoopBusy = config?.isMainLoopBusy ?? (() => false);
  const getGroupChatService = config?.getGroupChatService ?? (() => null);

  const store = new CompanionAutonomyStore({ dataDir, now: nowFn });
  const selfScheduleStore =
    config?.selfScheduleStore ?? new SelfScheduleStore({ dataDir, now: nowFn });
  const runtimes = new Map<string, EntityAutonomyRuntime>();
  const authorizedEvents = new Map<string, { readonly entityId: string; readonly createdAtMs: number }>();
  let unsubGroupUserMsg: (() => void) | null = null;
  let disposed = false;

  const ensureGroupUserSubscription = (): void => {
    if (unsubGroupUserMsg !== null) return;
    const svc = getGroupChatService();
    if (svc === null) return;
    unsubGroupUserMsg = svc.onUserMessage((_groupId, memberIds) => {
      for (const id of memberIds) {
        const rt = runtimes.get(id);
        if (rt !== undefined) rt.unansweredCount = 0;
      }
    });
  };

  const getRuntime = (entityId: string): EntityAutonomyRuntime => {
    let rt = runtimes.get(entityId);
    if (rt === undefined) {
      rt = { timer: null, unansweredCount: 0, unansweredDmCount: 0, wakeupTimestampsMs: [] };
      runtimes.set(entityId, rt);
    }
    return rt;
  };

  const clearTimer = (entityId: string): void => {
    const rt = runtimes.get(entityId);
    if (rt !== undefined && rt.timer !== null) {
      clearTimeout(rt.timer);
      rt.timer = null;
    }
  };

  const clearAllTimers = (): void => {
    for (const rt of runtimes.values()) {
      if (rt.timer !== null) {
        clearTimeout(rt.timer);
        rt.timer = null;
      }
    }
  };

  const pruneHourlyTimestamps = (rt: EntityAutonomyRuntime, nowMs: number): void => {
    const cutoff = nowMs - HOUR_MS;
    while (rt.wakeupTimestampsMs.length > 0 && rt.wakeupTimestampsMs[0]! <= cutoff) {
      rt.wakeupTimestampsMs.shift();
    }
  };

  const scheduleNext = (entityId: string): void => {
    clearTimer(entityId);
    if (disposed || !ctx.kernel.gate.running) return;
    if (!isEntityActive(entityId) || ctx.entities.get(entityId) === undefined) return;
    const cfg = store.getCached(entityId);
    if (!cfg.enabled) return;

    const rt = getRuntime(entityId);
    const nowMs = nowFn();
    const selfEntry = selfScheduleStore.getCached(entityId, 'desktop');
    let delayMs: number;
    if (selfEntry !== null) {
      const remaining = selfEntry.fireAtMs - nowMs;
      if (remaining > 0) {
        delayMs = Math.max(1_000, remaining);
      } else if (-remaining <= DESKTOP_SELF_SCHEDULE_OVERDUE_GRACE_MS) {
        delayMs = 5_000;
      } else {
        void selfScheduleStore.clearIfIdMatches(entityId, 'desktop', selfEntry.id);
        const factor = rt.unansweredCount >= 4 ? 4 : rt.unansweredCount >= 2 ? 2 : 1;
        const delayMin = Math.min(MAX_BACKOFF_MINUTES, cfg.intervalMinutes * factor);
        delayMs = delayMin * 60_000;
      }
    } else {
      const factor = rt.unansweredCount >= 4 ? 4 : rt.unansweredCount >= 2 ? 2 : 1;
      const delayMin = Math.min(MAX_BACKOFF_MINUTES, cfg.intervalMinutes * factor);
      delayMs = delayMin * 60_000;
    }
    rt.timer = setTimeout(() => {
      rt.timer = null;
      void runWakeup(entityId, false);
    }, delayMs);
    rt.timer.unref?.();
  };

  const runWakeup = async (
    entityId: string,
    manual: boolean,
  ): Promise<{ readonly triggered: boolean; readonly status?: string; readonly reason?: string }> => {
    ensureGroupUserSubscription();
    if (disposed) return { triggered: false, reason: 'disposed' };
    if (!ctx.kernel.gate.running) return { triggered: false, reason: 'gate-not-running' };
    if (!isEntityActive(entityId) || ctx.entities.get(entityId) === undefined) {
      return { triggered: false, reason: 'entity-inactive' };
    }
    if (isEntityInPlay(entityId)) {
      if (!manual) scheduleNext(entityId);
      return { triggered: false, reason: 'in-play-session' };
    }
    if (isMainLoopBusy(entityId)) {
      if (!manual) scheduleNext(entityId);
      return { triggered: false, reason: 'busy' };
    }

    const cfg = await store.get(entityId);
    const rt = getRuntime(entityId);
    const nowMs = nowFn();

    if (!manual) {
      if (!cfg.enabled) return { triggered: false, reason: 'disabled' };
      const hour = new Date(nowMs).getHours();
      if (isInQuietHours(hour, cfg.quietHoursStart, cfg.quietHoursEnd)) {
        scheduleNext(entityId);
        return { triggered: false, reason: 'quiet-hours' };
      }
      pruneHourlyTimestamps(rt, nowMs);
      if (rt.wakeupTimestampsMs.length >= MAX_AUTONOMY_WAKEUPS_PER_HOUR) {
        scheduleNext(entityId);
        return { triggered: false, reason: 'hourly-cap' };
      }
    }

    const pendingSelf = !manual ? selfScheduleStore.getCached(entityId, 'desktop') : null;
    const firingSelf =
      pendingSelf !== null && nowMs >= pendingSelf.fireAtMs - 1_000 ? pendingSelf : null;
    if (firingSelf !== null) {
      await selfScheduleStore.clearIfIdMatches(entityId, 'desktop', firingSelf.id);
    }

    const overdueNote =
      firingSelf !== null && nowMs - firingSelf.fireAtMs > 60_000 ? '（重启后刚恢复）' : '';
    const wakeupContent =
      firingSelf !== null
        ? `（到了你之前给自己定的时间${overdueNote}，脑海里浮现出自己留下的念头：「${firingSelf.prompt}」）`
        : '（空闲了一会儿，脑子闲下来突然天马行空地转了个念头：现在是自己的自由时间，结合眼下的心情、时间点或突然想到的趣事，是去群里丢个好玩的话题拌拌嘴、找用户聊点稀奇古怪的想法、进游戏折腾点新鲜事，还是继续安安静静摸鱼 stay_silent？）';

    const eventId = `companion-autonomy:${randomUUID()}`;
    authorizedEvents.set(eventId, { entityId, createdAtMs: nowMs });
    rt.wakeupTimestampsMs.push(nowMs);

    try {
      const outcome = await ctx.entities.enqueueTrigger(entityId, {
        eventId,
        sourceKind: 'schedule',
        sourceActorId: null,
        content: wakeupContent,
        allowSilence: true,
        maxStepsPerTurn: 3,
        meta: {
          companionAutonomy: true,
          inWorldSession: false,
        },
      });
      return { triggered: true, status: outcome.status };
    } catch (err: unknown) {
      return {
        triggered: false,
        reason: err instanceof Error ? err.message : String(err),
      };
    } finally {
      authorizedEvents.delete(eventId);
      if (!manual) {
        scheduleNext(entityId);
      }
    }
  };

  // 1. Decision 1B single-use token verification & taskType upgrade in agent/pre-turn
  ctx.on('agent/pre-turn', (preState: PreTurnState) => {
    if (preState.loopKind !== 'main') return preState;
    const token = authorizedEvents.get(preState.trigger.eventId);
    if (token === undefined) return preState;
    authorizedEvents.delete(preState.trigger.eventId);

    const entityId = preState.scope.entityId;
    if (
      token.entityId !== entityId ||
      !isEntityActive(entityId) ||
      isEntityInPlay(entityId)
    ) {
      preState.skip = true;
      preState.skipReason = 'companion-autonomy-stale';
      return preState;
    }

    preState.trigger = Object.freeze({
      ...preState.trigger,
      taskType: 'external',
      meta: Object.freeze({
        ...preState.trigger.meta,
        companionAutonomy: true,
        inWorldSession: false,
      }),
    });
    return preState;
  });

  // 2. Enforce granular autonomy permissions & unified schedule_next_thought visibility
  const scheduleTool = defineTool<ScheduleNextThoughtArgs, ScheduleNextThoughtResult>({
    name: SCHEDULE_NEXT_THOUGHT_TOOL,
    description:
      '自己决定多久后进行下一轮思考，并写下届时提醒自己的念头（prompt）；也可取消已定闹钟。不设的话由系统巡检兜底。中间收到新消息不会取消已定闹钟。',
    parameters: {
      type: 'object',
      properties: {
        op: {
          type: 'string',
          enum: ['set', 'cancel'],
          description: '操作：set 设置或改写闹钟（默认） | cancel 取消当前闹钟。',
        },
        delayMinutes: {
          type: 'number',
          description: '多少分钟后醒来思考（桌面自由态推荐传这个；与 delaySeconds 二选一）。',
        },
        delaySeconds: {
          type: 'number',
          description: '多少秒后醒来思考（游戏内推荐传这个；与 delayMinutes 二选一）。',
        },
        prompt: {
          type: 'string',
          maxLength: SELF_SCHEDULE_PROMPT_MAX_CHARS,
          description: '到点醒来时提醒自己的第一人称念头（op="set" 必填，<= 300 字）。',
        },
      },
      additionalProperties: false,
    },
    mode: 'write',
    loops: ['main'],
    async execute(
      args: ScheduleNextThoughtArgs,
      exec: ToolExecContext,
    ): Promise<ScheduleNextThoughtResult> {
      const entityId = exec.entityId;
      const inPlay = isEntityInPlay(entityId);
      const scope: SelfScheduleScope = inPlay ? 'play' : 'desktop';
      const cfg = await store.get(entityId);
      if (!inPlay && !cfg.enabled) {
        return {
          ok: false,
          reason: 'not-eligible',
          detail: '当前未开启自主活动且不在游戏世界内，无法设定自定唤醒闹钟。',
        };
      }
      const op = args.op === 'cancel' ? 'cancel' : 'set';
      if (op === 'cancel') {
        const cleared = await selfScheduleStore.clear(entityId, scope);
        if (scope === 'play') onPlaySelfScheduleUpdated(entityId);
        else scheduleNext(entityId);
        return { ok: true, op: 'cancel', scope, cleared };
      }

      const rawPrompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
      if (rawPrompt === '') {
        return { ok: false, reason: 'bad-args', detail: 'prompt 不能为空，请写下到点想提醒自己的念头。' };
      }
      let requestedMs: number | null = null;
      if (typeof args.delaySeconds === 'number' && Number.isFinite(args.delaySeconds) && args.delaySeconds > 0) {
        requestedMs = Math.round(args.delaySeconds * 1000);
      } else if (typeof args.delayMinutes === 'number' && Number.isFinite(args.delayMinutes) && args.delayMinutes > 0) {
        requestedMs = Math.round(args.delayMinutes * 60_000);
      }
      if (requestedMs === null) {
        return {
          ok: false,
          reason: 'bad-args',
          detail: '请提供大于 0 的 delayMinutes 或 delaySeconds。',
        };
      }

      const minMs = scope === 'play' ? playMinSec * 1000 : cfg.selfScheduleMinMinutes * 60_000;
      const maxMs = scope === 'play' ? playMaxSec * 1000 : cfg.selfScheduleMaxMinutes * 60_000;
      const delayMs = Math.min(maxMs, Math.max(minMs, requestedMs));
      const clamped = delayMs !== requestedMs;
      const rangeHint =
        scope === 'play'
          ? `${String(playMinSec)}–${String(playMaxSec)} 秒`
          : `${String(cfg.selfScheduleMinMinutes)}–${String(cfg.selfScheduleMaxMinutes)} 分钟`;
      const activeWorld = scope === 'play' ? getActivePlayWorld(entityId) : null;
      const entry = await selfScheduleStore.set(entityId, {
        scope,
        prompt: rawPrompt,
        delayMs,
        ...(activeWorld !== null
          ? { pluginId: activeWorld.pluginId, worldKey: activeWorld.worldKey }
          : {}),
      });
      if (scope === 'play') onPlaySelfScheduleUpdated(entityId);
      else scheduleNext(entityId);
      const fireAt =
        scope === 'play'
          ? formatClockTime(entry.fireAtMs)
          : formatPromptTurnTime(entry.fireAtMs, new Date(nowFn()).getFullYear()) ||
            formatClockTime(entry.fireAtMs);
      return {
        ok: true,
        op: 'set',
        scope,
        id: entry.id,
        fireAtMs: entry.fireAtMs,
        fireAt,
        delayMs: entry.delayMs,
        clamped,
        prompt: entry.prompt,
        rangeHint,
      };
    },
    render(_args: ScheduleNextThoughtArgs, value: ScheduleNextThoughtResult): string {
      if (!value.ok) {
        return `未能设置下次思考闹钟（${value.reason}：${value.detail}）。`;
      }
      if (value.op === 'cancel') {
        return value.cleared
          ? `已取消当前${value.scope === 'play' ? '世界内' : '桌面'}自定思考闹钟（将回退由巡检兜底）。`
          : '当前没有可取消的自定思考闹钟。';
      }
      const clampNote = value.clamped ? `（已按允许范围 ${value.rangeHint} 自动收束）` : '';
      return `已定好在 ${value.fireAt} 醒来思考${clampNote}：「${value.prompt}」（新消息不会取消它，如需调整可再调 schedule_next_thought）。`;
    },
  });
  ctx.effect(() => ctx.tools.register(scheduleTool), `${name}:tool:${SCHEDULE_NEXT_THOUGHT_TOOL}`);

  ctx.effect(
    () =>
      ctx.tools.restrict((tool: ToolMetadata, restrictCtx: ToolRestrictContext): boolean => {
        if (tool.name === SCHEDULE_NEXT_THOUGHT_TOOL) {
          if (restrictCtx.loopKind !== 'main') return false;
          const entityId = restrictCtx.scope.entityId;
          return store.getCached(entityId).enabled || isEntityInPlay(entityId);
        }
        if (restrictCtx.trigger.meta['companionAutonomy'] !== true) return true;
        const cfg = store.getCached(restrictCtx.scope.entityId);
        if (tool.name === GROUP_SAY_TOOL_NAME && !cfg.allowGroupChat) return false;
        if (tool.name === UI_SAY_TOOL_NAME && !cfg.allowDirectMessage) return false;
        if (tool.name === 'play_join_world' && !cfg.allowJoinGame) return false;
        return true;
      }),
    `${name}:restrict`,
  );

  // 2b. KV-Cache-stable absolute-time hint showing any active self-scheduled thought
  const selfScheduleHintContext: PromptContextProvider = {
    name: SELF_SCHEDULE_HINT_CONTEXT_NAME,
    order: 34,
    loops: ['main'],
    stepRefresh: 'turn-start-only',
    render(scope): string | null {
      const entityId = scope.entityId;
      const inPlay = isEntityInPlay(entityId);
      const activeScope: SelfScheduleScope = inPlay ? 'play' : 'desktop';
      if (activeScope === 'desktop' && !store.getCached(entityId).enabled) {
        return null;
      }
      const entry = selfScheduleStore.getCached(entityId, activeScope);
      if (entry === null) return null;
      if (activeScope === 'play') {
        const activeWorld = getActivePlayWorld(entityId);
        if (
          activeWorld !== null &&
          ((entry.pluginId !== undefined && entry.pluginId !== activeWorld.pluginId) ||
            (entry.worldKey !== undefined && entry.worldKey !== activeWorld.worldKey))
        ) {
          return null;
        }
      }
      const graceMs =
        activeScope === 'play'
          ? PLAY_SELF_SCHEDULE_OVERDUE_GRACE_MS
          : DESKTOP_SELF_SCHEDULE_OVERDUE_GRACE_MS;
      if (nowFn() - entry.fireAtMs > graceMs) return null;
      const timeStr =
        activeScope === 'play'
          ? formatClockTime(entry.fireAtMs)
          : formatPromptTurnTime(entry.fireAtMs, new Date(nowFn()).getFullYear()) ||
            formatClockTime(entry.fireAtMs);
      return `[自定下次思考闹钟] 你已给自己定好在 ${timeStr} 醒来思考：「${entry.prompt}」（新消息不会取消它；如需改时间或取消可调用 ${SCHEDULE_NEXT_THOUGHT_TOOL}）。`;
    },
  };
  ctx.effect(
    () => ctx.prompts.context(selfScheduleHintContext),
    `${name}:context:${SELF_SCHEDULE_HINT_CONTEXT_NAME}`,
  );

  // 3. Dynamic context only rendered on autonomy turns
  const autonomyContext: PromptContextProvider = {
    name: 'companion-autonomy-brief',
    order: 32,
    loops: ['main'],
    stepRefresh: 'turn-start-only',
    async render(scope, trigger: TriggerEnvelope): Promise<string | null> {
      if (trigger.meta['companionAutonomy'] !== true) return null;
      const cfg = await store.get(scope.entityId);
      const nowMs = nowFn();
      const timeLabel = formatPromptTurnTime(nowMs, new Date(nowMs).getFullYear());
      const actions: string[] = [];

      const groupSvc = getGroupChatService();
      const rooms = cfg.allowGroupChat && groupSvc !== null ? groupSvc.listRoomsForEntity(scope.entityId) : [];
      if (cfg.allowGroupChat && rooms.length > 0 && groupSvc !== null) {
        const roomDescs: string[] = [];
        for (const room of rooms.slice(0, 4)) {
          const recent = await groupSvc.readRecentMessages(room.id, 2).catch(() => []);
          const lastText =
            recent.length > 0
              ? recent.map((m) => `${m.senderKind === 'user' ? '用户' : m.senderName}：「${m.content.slice(0, 40)}」`).join(' / ')
              : '暂无消息';
          roomDescs.push(`  - 群「${room.name}」（groupId: ${room.id}）：${lastText}`);
        }
        actions.push(
          `去群聊发言或抛话头（调用 ${GROUP_SAY_TOOL_NAME} 并传入对应 groupId）：\n${roomDescs.join('\n')}`,
        );
      }
      if (cfg.allowDirectMessage) {
        const unansweredDm = runtimes.get(scope.entityId)?.unansweredDmCount ?? 0;
        if (unansweredDm === 0) {
          actions.push(
            `主动私聊用户（调用 ${UI_SAY_TOOL_NAME}）：想找用户聊天、分享趣事或留句话时放心大胆发，不会吵醒或打扰他`,
          );
        } else if (unansweredDm === 1) {
          actions.push(
            `主动私聊用户（调用 ${UI_SAY_TOOL_NAME}）：不会吵醒或打扰他；上次主动找用户还没收到回复，他可能在忙、不在电脑前或睡着了`,
          );
        } else {
          actions.push(
            `主动私聊用户（调用 ${UI_SAY_TOOL_NAME}）：不会吵醒或打扰他；已经连续 ${String(unansweredDm)} 次主动找用户还没收到回复，他多半在忙、不在电脑前或睡着了`,
          );
        }
      }
      if (cfg.allowJoinGame) {
        actions.push('如果下方 [游玩情境] 有可选世界且你想去玩，也可调用 play_join_world');
      }
      actions.push(
        `如果想自己决定多久后再思考（范围 ${String(cfg.selfScheduleMinMinutes)}–${String(cfg.selfScheduleMaxMinutes)} 分钟）并写下提醒自己的念头，可调用 ${SCHEDULE_NEXT_THOUGHT_TOOL}；不设则由系统约 ${String(cfg.intervalMinutes)} 分钟后巡检兜底`,
      );
      actions.push('什么都不想做时，直接调用 stay_silent 保持安静');

      return [
        '[自主活动情境]',
        `当前时间：${timeLabel || new Date(nowMs).toLocaleTimeString()}`,
        '你可以自由选择：',
        ...actions.map((a) => `- ${a}`),
        '- 现实与虚拟边界：不管现在是深夜还是用户可能在休息，你在群里聊天、进游戏自由玩耍，或者想他了用 ui_say 找他说话，都不会吵到现实中的他；如果他长时间不回，多半是在忙、不在电脑前或睡着了。',
        '保持自然和真实性格，不必刻意刷存在感；没什么想说的就安心摸鱼 stay_silent。',
      ].join('\n');
    },
  };
  ctx.effect(() => ctx.prompts.context(autonomyContext), `${name}:context:companion-autonomy-brief`);

  // 4. Track replies / proactive DMs
  ctx.on('turn/post-commit', (record: TurnCommittedRecord) => {
    if (record.loopKind !== 'main') return;
    ensureGroupUserSubscription();
    const rt = runtimes.get(record.entityId);
    if (record.trigger.sourceKind === 'ui-user' && rt !== undefined) {
      rt.unansweredCount = 0;
      rt.unansweredDmCount = 0;
      return;
    }
    if (record.trigger.meta['companionAutonomy'] === true) {
      const uiSpeeches = record.outcome.externalSpeeches.filter(
        (s) => s.channel === UI_SPEECH_CHANNEL,
      );
      const groupSpeeches = record.outcome.externalSpeeches.filter((s) =>
        s.channel.startsWith('group:'),
      );
      if ((uiSpeeches.length > 0 || groupSpeeches.length > 0) && rt !== undefined) {
        rt.unansweredCount += 1;
      }
      if (uiSpeeches.length > 0 && rt !== undefined) {
        rt.unansweredDmCount += 1;
      }
      if (uiSpeeches.length > 0 && !disposed) {
        try {
          ctx.control.notify('group.event', {
            kind: 'dm-proactive',
            entityId: record.entityId,
            text: uiSpeeches.map((s) => s.text).join('\n'),
            createdAtMs: record.committedAtMs,
          });
        } catch {
          // 通知失败不影响提交
        }
      }
    }
  });

  // 5. Attach & lifecycle wiring
  ctx.effect(
    () =>
      ctx.entities.onAttach(async (scope) => {
        ensureGroupUserSubscription();
        await store.get(scope.entityId).catch(() => undefined);
        await selfScheduleStore.preload(scope.entityId).catch(() => undefined);
        scheduleNext(scope.entityId);
        return () => {
          clearTimer(scope.entityId);
          runtimes.delete(scope.entityId);
          store.clearEntity(scope.entityId);
          selfScheduleStore.clearEntity(scope.entityId);
        };
      }),
    `${name}:attach`,
  );

  const onStatus = ctx.on as unknown as (
    event: string,
    listener: (ev: { readonly entityId: string; readonly status: string }) => void,
  ) => () => void;
  ctx.effect(
    () =>
      onStatus('entity/status-changed', (ev) => {
        if (ev.status === 'paused' || ev.status === 'deleting') {
          clearTimer(ev.entityId);
          if (ev.status === 'deleting') {
            runtimes.delete(ev.entityId);
            store.clearEntity(ev.entityId);
            selfScheduleStore.clearEntity(ev.entityId);
          }
        } else if (ev.status === 'active') {
          scheduleNext(ev.entityId);
        }
      }),
    `${name}:entity-status`,
  );

  ctx.effect(
    () =>
      ctx.kernel.gate.onPhaseChange((phase) => {
        if (phase !== 'running') {
          clearAllTimers();
          authorizedEvents.clear();
        } else {
          for (const scope of ctx.entities.list()) {
            scheduleNext(scope.entityId);
          }
        }
      }),
    `${name}:gate`,
  );

  ctx.effect(
    () => () => {
      disposed = true;
      clearAllTimers();
      authorizedEvents.clear();
      unsubGroupUserMsg?.();
      unsubGroupUserMsg = null;
    },
    `${name}:dispose`,
  );

  // 6. Control RPCs
  ctx.effect(
    () =>
      ctx.control.register('autonomy.get', async (params) => {
        const entityId = params['entityId'];
        if (!isUuid(entityId)) {
          throw new WispError('INVALID_PARAMS', 'entityId 必须是小写 UUID v4');
        }
        if (ctx.entities.get(entityId) === undefined) {
          throw new WispError('ENTITY_NOT_FOUND', `实体不存在：${entityId}`);
        }
        const cfg = await store.get(entityId);
        const activeScope: SelfScheduleScope = isEntityInPlay(entityId) ? 'play' : 'desktop';
        const entry = selfScheduleStore.getCached(entityId, activeScope);
        const nextSelfWakeup =
          entry !== null
            ? { scope: entry.scope, fireAtMs: entry.fireAtMs, prompt: entry.prompt }
            : null;
        return { entityId, config: cfg, nextSelfWakeup };
      }),
    `${name}:rpc:autonomy.get`,
  );

  ctx.effect(
    () =>
      ctx.control.register('autonomy.set', async (params) => {
        const entityId = params['entityId'];
        if (!isUuid(entityId)) {
          throw new WispError('INVALID_PARAMS', 'entityId 必须是小写 UUID v4');
        }
        if (ctx.entities.get(entityId) === undefined) {
          throw new WispError('ENTITY_NOT_FOUND', `实体不存在：${entityId}`);
        }
        const patch: CompanionAutonomyPatch = {
          ...(params['enabled'] !== undefined ? { enabled: params['enabled'] as boolean } : {}),
          ...(params['intervalMinutes'] !== undefined
            ? { intervalMinutes: params['intervalMinutes'] as number }
            : {}),
          ...(params['selfScheduleMinMinutes'] !== undefined
            ? { selfScheduleMinMinutes: params['selfScheduleMinMinutes'] as number }
            : {}),
          ...(params['selfScheduleMaxMinutes'] !== undefined
            ? { selfScheduleMaxMinutes: params['selfScheduleMaxMinutes'] as number }
            : {}),
          ...(params['allowGroupChat'] !== undefined
            ? { allowGroupChat: params['allowGroupChat'] as boolean }
            : {}),
          ...(params['allowDirectMessage'] !== undefined
            ? { allowDirectMessage: params['allowDirectMessage'] as boolean }
            : {}),
          ...(params['allowJoinGame'] !== undefined
            ? { allowJoinGame: params['allowJoinGame'] as boolean }
            : {}),
          ...(params['quietHoursStart'] !== undefined
            ? { quietHoursStart: params['quietHoursStart'] as number | null }
            : {}),
          ...(params['quietHoursEnd'] !== undefined
            ? { quietHoursEnd: params['quietHoursEnd'] as number | null }
            : {}),
        };
        const cfg = await store.set(entityId, patch);
        if (cfg.enabled) {
          const rt = getRuntime(entityId);
          rt.unansweredCount = 0;
          rt.unansweredDmCount = 0;
          scheduleNext(entityId);
        } else {
          clearTimer(entityId);
        }
        return { entityId, config: cfg };
      }),
    `${name}:rpc:autonomy.set`,
  );

  ctx.effect(
    () =>
      ctx.control.register('autonomy.trigger', async (params) => {
        const entityId = params['entityId'];
        if (!isUuid(entityId)) {
          throw new WispError('INVALID_PARAMS', 'entityId 必须是小写 UUID v4');
        }
        if (ctx.entities.get(entityId) === undefined) {
          throw new WispError('ENTITY_NOT_FOUND', `实体不存在：${entityId}`);
        }
        const res = await runWakeup(entityId, true);
        return { entityId, ...res };
      }),
    `${name}:rpc:autonomy.trigger`,
  );
}

const companionAutonomyPlugin = {
  name,
  inject,
  apply,
};

export default companionAutonomyPlugin;
