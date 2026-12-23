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
import type {
  PreTurnState,
  PromptContextProvider,
  ToolMetadata,
  ToolRestrictContext,
  TriggerEnvelope,
  TurnCommittedRecord,
} from '@wisp/plugin-api';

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

const HOUR_MS = 3_600_000;
const MAX_AUTONOMY_WAKEUPS_PER_HOUR = 12;
const MAX_BACKOFF_MINUTES = 120;

export interface CompanionAutonomyPluginConfig {
  readonly dataDir: string;
  readonly isEntityInPlay?: (entityId: string) => boolean;
  readonly isEntityActive?: (entityId: string) => boolean;
  readonly isMainLoopBusy?: (entityId: string) => boolean;
  readonly getGroupChatService?: () => GroupChatService | null;
  readonly now?: () => number;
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
  const isEntityActive = config?.isEntityActive ?? ((id: string) => ctx.entities.get(id) !== undefined);
  const isMainLoopBusy = config?.isMainLoopBusy ?? (() => false);
  const getGroupChatService = config?.getGroupChatService ?? (() => null);

  const store = new CompanionAutonomyStore({ dataDir, now: nowFn });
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
    const factor = rt.unansweredCount >= 4 ? 4 : rt.unansweredCount >= 2 ? 2 : 1;
    const delayMin = Math.min(MAX_BACKOFF_MINUTES, cfg.intervalMinutes * factor);
    const delayMs = delayMin * 60_000;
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

    const eventId = `companion-autonomy:${randomUUID()}`;
    authorizedEvents.set(eventId, { entityId, createdAtMs: nowMs });
    rt.wakeupTimestampsMs.push(nowMs);

    try {
      const outcome = await ctx.entities.enqueueTrigger(entityId, {
        eventId,
        sourceKind: 'schedule',
        sourceActorId: null,
        content:
          '（空闲了一会儿，脑子闲下来突然天马行空地转了个念头：现在是自己的自由时间，结合眼下的心情、时间点或突然想到的趣事，是去群里丢个好玩的话题拌拌嘴、找用户聊点稀奇古怪的想法、进游戏折腾点新鲜事，还是继续安安静静摸鱼 stay_silent？）',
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

  // 2. Enforce granular autonomy permissions on autonomy turns
  ctx.effect(
    () =>
      ctx.tools.restrict((tool: ToolMetadata, restrictCtx: ToolRestrictContext): boolean => {
        if (restrictCtx.trigger.meta['companionAutonomy'] !== true) return true;
        const cfg = store.getCached(restrictCtx.scope.entityId);
        if (tool.name === GROUP_SAY_TOOL_NAME && !cfg.allowGroupChat) return false;
        if (tool.name === UI_SAY_TOOL_NAME && !cfg.allowDirectMessage) return false;
        if (tool.name === 'play_join_world' && !cfg.allowJoinGame) return false;
        return true;
      }),
    `${name}:restrict`,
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
        scheduleNext(scope.entityId);
        return () => {
          clearTimer(scope.entityId);
          runtimes.delete(scope.entityId);
          store.clearEntity(scope.entityId);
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
        return { entityId, config: cfg };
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
