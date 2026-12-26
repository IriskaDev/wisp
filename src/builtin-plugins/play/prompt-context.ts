/**
 * Dynamic prompt context provider (`play-situation`) for `@wisp/play`.
 *
 * Renders a strictly redacted summary of the entity's current play situation
 * (current world label, user presence freshness, candidate offerIds & human labels,
 * and active world functional notes when `WorldNotesStore` is configured).
 *
 * Guarantees:
 *   - Returns `null` when `current === null && offers.length === 0` (zero prompt pollution
 *     on pure chat entities with no active games/worlds).
 *   - NEVER includes raw server addresses (IP / host / port) or identity credentials.
 *   - Scoped to `loops: ['main']` so background reflection loops stay clean.
 */

import type { Context } from '@deepseek-ai/cordis';
import type { EntityScope, TriggerEnvelope } from '@wisp/plugin-api';
import {
  PLAY_ACTION_LOG_RECENT_PROMPT_LIMIT,
  PLAY_GOAL_MAX_STACK_DEPTH,
  type PlayActionFailureStreak,
  type PlayActionLogEntry,
  type PlayBlockedReason,
  type PlayGoalState,
  type PlayGoalStepStatus,
  type PlayOffer,
  type PlaySituation,
} from '@wisp/play-api';
import { formatPromptTurnTime } from '../../loop/prompt-assembler.js';
import type { ActionLogStore } from '../../play/action-log-store.js';
import type { PlayAutonomyScheduler } from '../../play/autonomy-scheduler.js';
import { DEFAULT_USERNAME_RULE_HINT, type PlayBroker } from '../../play/broker.js';
import {
  DEFAULT_PLAY_GOAL_STALE_MS,
  hasFreshPlayerGoalInStack,
  isPlayGoalCompleted,
  isPlayGoalStale,
  type PlayGoalStore,
} from '../../play/goal-store.js';
import type { WorldBoardStore } from '../../play/world-board.js';
import type { WorldNotesStore } from '../../play/world-notes.js';
import type { GameAdapterRegistry } from './adapter-registry.js';
import {
  fetchPlaybookIndexSafe,
  renderPlaybookIndexText,
  resolveActivePlaybook,
} from './playbook.js';

export const PLAY_PLAYBOOK_INDEX_CONTEXT_NAME = 'play-playbook-index';
export const PLAY_PLAYBOOK_INDEX_CONTEXT_ORDER = 22;
export const PLAY_GOAL_CONTEXT_NAME = 'play-goal';
export const PLAY_GOAL_CONTEXT_ORDER = 26;
export const PLAY_WORLD_BOARD_CONTEXT_NAME = 'play-world-board';
export const PLAY_WORLD_BOARD_CONTEXT_ORDER = 28;
export const PLAY_SITUATION_CONTEXT_NAME = 'play-situation';
export const PLAY_SITUATION_CONTEXT_ORDER = 36;
export const PLAY_AUTONOMY_GUIDANCE_CONTEXT_NAME = 'play-autonomy-guidance';
export const PLAY_AUTONOMY_GUIDANCE_CONTEXT_ORDER = 40;
export const PLAY_ACTION_RECENT_CONTEXT_NAME = 'play-action-recent';
export const PLAY_ACTION_RECENT_CONTEXT_ORDER = 44;

function describeBlockedReason(reason: PlayBlockedReason | null): string {
  switch (reason) {
    case 'identity-missing':
      return '你在这个游戏里还没有身份';
    case 'plugin-not-active':
      return '这个游戏的接入程序未激活';
    case 'policy-forbids':
      return '你的策略不允许主动进入';
    case 'cooldown':
      return '刚尝试过，正在冷却中';
    case 'fail-streak':
      return '连续失败次数已达上限';
    default:
      return '当前不可加入';
  }
}

function renderOffersList(offers: readonly PlayOffer[]): string {
  if (offers.length === 0) return '（暂时没有可去的世界）';
  return offers
    .map((offer) => {
      const tags: string[] = [];
      if (offer.userIsHere) tags.push('用户在这里');
      if (offer.selfIsHere) tags.push('你正在这里');
      if (offer.joinCount > 0) tags.push(`去过 ${String(offer.joinCount)} 次`);
      if (offer.joinable && offer.needsUsername === true) tags.push('需先自取角色名');
      if (!offer.joinable) tags.push(`当前不能去：${describeBlockedReason(offer.blockedReason)}`);
      const suffix = tags.length > 0 ? `（${tags.join('，')}）` : '';
      const line = `  - ${offer.offerId}：${offer.label}${suffix}`;
      if (!offer.joinable || offer.needsUsername !== true) return line;
      const hint =
        typeof offer.usernameHint === 'string' && offer.usernameHint.trim() !== ''
          ? offer.usernameHint.trim()
          : DEFAULT_USERNAME_RULE_HINT;
      // 只写规则，不写「你已经叫什么」——情境里永远不出现身份实值。
      return `${line}\n      你在这个游戏里还没有角色名，需要自己取一个（规则：${hint}）；调用 play_join_world 时传入 username 即可，定下来后日常重连留空自动沿用。`;
    })
    .join('\n');
}

/**
 * Render a redacted play situation context string, or `null` if there is nothing
 * play-related to report (`current === null && offers.length === 0`).
 */
export function renderPlaySituationContext(
  situation: PlaySituation,
  worldNotesText = '',
  speechToolName?: string | null,
): string | null {
  if (situation.current === null && situation.offers.length === 0) {
    return null;
  }

  const lines: string[] = ['[游玩情境]'];

  if (situation.current !== null) {
    lines.push(`你现在在「${situation.current.label}」里（${situation.current.state}）。`);
    if (typeof speechToolName === 'string' && speechToolName.trim() !== '') {
      const tool = speechToolName.trim();
      lines.push(
        `（当前游戏发言工具为 ${tool}：游戏内回应/报信调 ${tool}，非对你说且不插嘴调 stay_silent；桌面私聊调 ui_say；普通文本仅作内部思考。）`,
      );
    }
    lines.push(
      '（现实与虚拟世界边界：游戏世界是独立的虚拟空间；不管现实中是深夜、用户在忙还是已经去休息，你在游戏里自由探索、行动、折腾或和同伴在游戏公屏聊天，都完全吵不到现实中的用户。只需照常尊重用户既有资产；想找用户说话或留话也可以放心用桌面私聊 ui_say，不会吵醒或打扰他，如果他长时间没回复，多半是在忙、不在电脑前或睡着了。）',
    );
    const selfHere = situation.offers.some((o) => o.selfIsHere);
    const userAlsoHere = situation.offers.some((o) => o.selfIsHere && o.userIsHere);
    if (selfHere && !userAlsoHere) {
      lines.push(
        '（用户当前不在游戏内：不必干等，也不用因为用户可能在休息就放轻动作或干坐着守屋；需要等用户确认的事可记到心愿板或世界笔记里，别把「等用户回来或醒来」设成卡住自己的活跃目标。这段自由时间可以尽情发散想象、翻翻 play_consult_playbook 找新鲜玩法和同伴一起折腾，不必反复死磕同一种日常杂活；玩够了也可以主动调用 play_leave_world 回桌面或群聊。）',
      );
    }
  } else {
    lines.push('你现在不在任何游戏世界里。');
  }

  if (situation.inclination !== null) {
    lines.push(situation.inclination);
  }

  if (situation.userPresenceNote !== null) {
    lines.push(`（用户位置：${situation.userPresenceNote}）`);
  }

  if (situation.offers.length > 0) {
    lines.push('可选世界（调用 play_join_world 时请传入 offerId）：');
    lines.push(renderOffersList(situation.offers));
  }

  const trimmedNotes = worldNotesText.trim();
  if (trimmedNotes !== '') {
    lines.push('');
    lines.push(trimmedNotes);
  }

  return lines.join('\n');
}

/**
 * Register the dynamic `play-situation` prompt context provider on `ctx.prompts`.
 * Returns an idempotent disposer.
 */
export function registerPlayPromptContext(
  ctx: Context,
  broker: PlayBroker,
  worldNotesStore?: WorldNotesStore | null,
  registry?: GameAdapterRegistry | null,
): () => void {
  return ctx.prompts.context({
    name: PLAY_SITUATION_CONTEXT_NAME,
    order: PLAY_SITUATION_CONTEXT_ORDER,
    loops: ['main'],
    async render(
      scope: EntityScope,
      trigger: TriggerEnvelope,
      renderCtx?: { readonly absorbedTriggers?: readonly TriggerEnvelope[] },
    ): Promise<string | null> {
      if (trigger.meta['channel'] === 'group') {
        return null;
      }
      const situation = await broker.situationOf(scope.entityId);
      if (situation.current === null && situation.offers.length === 0) {
        return null;
      }

      let notesText = '';
      let speechToolName: string | null = null;
      const active = broker.activeWorldOf(scope.entityId);
      const isVerifiedBound =
        active !== null &&
        active.bodyId !== null &&
        (registry == null ||
          registry.verifyStateBinding(scope.entityId, active.pluginId, active.bodyId).ok);
      if (isVerifiedBound && active !== null) {
        const adapter = registry?.getAdapter(active.pluginId);
        if (
          adapter?.speechChannel !== undefined &&
          adapter.speechChannel.toolName.trim() !== ''
        ) {
          speechToolName = adapter.speechChannel.toolName.trim();
        }
      }
      const isPeerTurn =
        trigger.sourceKind === 'peer' ||
        (renderCtx?.absorbedTriggers ?? []).some((t) => t.sourceKind === 'peer');
      if (
        worldNotesStore !== undefined &&
        worldNotesStore !== null &&
        isVerifiedBound &&
        active !== null &&
        !isPeerTurn
      ) {
        notesText = worldNotesStore.renderCachedForEnvironment(
          scope.entityId,
          active.saveKey,
          active.worldKey,
        );
        if (notesText === '') {
          try {
            await worldNotesStore.list(scope.entityId, active.saveKey, active.worldKey);
            notesText = worldNotesStore.renderCachedForEnvironment(
              scope.entityId,
              active.saveKey,
              active.worldKey,
            );
          } catch {
            // Corrupt or unreadable world-notes must not break prompt assembly.
          }
        }
      }

      return renderPlaySituationContext(situation, notesText, speechToolName);
    },
  });
}

function formatActionAgo(atMs: number, refMs: number): string {
  const diffMs = Math.max(0, refMs - atMs);
  if (diffMs < 60_000) return '刚刚';
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 60) return `${String(mins)}分钟前`;
  return `${String(Math.floor(mins / 60))}小时前`;
}

export function renderRecentActionContext(
  entries: readonly PlayActionLogEntry[],
  latestSeq: number,
  refMs: number,
  failureStreaks: readonly PlayActionFailureStreak[] = [],
): string | null {
  if (entries.length === 0) return null;
  const refYear =
    Number.isFinite(refMs) && refMs >= 946_684_800_000
      ? new Date(refMs).getFullYear()
      : undefined;
  const lines = ['[近期游玩行动记录]（回答用户或回顾刚才行动时可优先参考；翻更早记录请调 play_read_action_log）'];
  for (const entry of entries) {
    const countText = entry.count > 1 ? ` ×${String(entry.count)}` : '';
    const absTime = formatPromptTurnTime(entry.lastAtMs, refYear);
    const timeLabel = absTime !== '' ? absTime : formatActionAgo(entry.lastAtMs, refMs);
    lines.push(
      `- #${String(entry.seq)} (${timeLabel}) [${entry.activityName}] ${entry.summary}${countText}（${entry.outcome}）`,
    );
  }
  lines.push(`当前最新行动序号：${String(latestSeq)}`);
  if (failureStreaks.length > 0) {
    lines.push('');
    lines.push('[连续失败熔断记录] 以下行动近期出现连续同源失败/阻塞：');
    for (const streak of failureStreaks) {
      lines.push(
        `- ${streak.activityName} 已连续 ${String(streak.count)} 次${streak.lastOutcome === 'blocked' ? '阻塞' : '失败'}（同源错误签名：${streak.signature}）`,
      );
    }
  }
  return lines.join('\n');
}

function stepStatusMarker(status: PlayGoalStepStatus): string {
  switch (status) {
    case 'done':
      return '[x]';
    case 'in_progress':
      return '[>]';
    case 'blocked':
      return '[!]';
    case 'pending':
      return '[ ]';
  }
}

/**
 * Render the active session goal/agenda block for main-loop dynamic prompt context,
 * or `null` when no goal is set. Deterministic output (no volatile timestamps) so
 * multi-step KV-cache prefixes stay clean.
 */
export function renderPlayGoalContext(
  goal: PlayGoalState | null,
  nowMs?: number,
  staleThresholdMs = DEFAULT_PLAY_GOAL_STALE_MS,
): string | null {
  if (goal === null) return null;
  const completed = isPlayGoalCompleted(goal);
  const sourceLabel =
    goal.source === 'player'
      ? '玩家指令（优先，完成或玩家取消前不可被自主覆盖）'
      : '自主阶段目标';
  const statusTag = completed ? ' · 已完成' : '';
  const parents = goal.parentStack ?? [];
  const stackTag =
    parents.length > 0
      ? `（栈第 ${String(parents.length + 1)}/${String(PLAY_GOAL_MAX_STACK_DEPTH)} 层）`
      : '';
  const lines: string[] = [];

  if (parents.length > 0) {
    lines.push(`[上层目标栈 · 当前处理第 ${String(parents.length + 1)}/${String(PLAY_GOAL_MAX_STACK_DEPTH)} 层前置子目标]`);
    parents.forEach((frame, index) => {
      const frameSource = frame.source === 'player' ? '玩家指令' : '自主';
      const reasonHint =
        typeof frame.resumeReason === 'string' && frame.resumeReason !== ''
          ? `（挂起去解决：${frame.resumeReason}）`
          : '';
      lines.push(`- ↑ 第 ${String(index + 1)} 层：${frame.title}（id=${frame.goalId}，来源：${frameSource}）${reasonHint}`);
    });
  }

  lines.push(
    `[当前游玩目标] ${goal.title}（id=${goal.goalId}，来源：${sourceLabel}${stackTag}${statusTag}）`,
  );

  if (goal.steps.length > 0) {
    for (const step of goal.steps) {
      lines.push(`- ${stepStatusMarker(step.status)} ${step.id}: ${step.label}（${step.status}）`);
    }
  } else {
    const inSubgoalStack = (goal.parentStack?.length ?? 0) > 0;
    lines.push(
      goal.source === 'player'
        ? '（无拆分步骤；无需空转调用 play_update_goal）'
        : inSubgoalStack
          ? '（无拆分步骤；完成后可用 play_update_goal(clear=true, popSubgoal=true) 弹回上层目标）'
          : '（无拆分步骤；可用 play_set_goal 补充 1–4 个可追踪步骤，无需对空步骤重复调用 play_update_goal）',
    );
  }

  if (goal.blocker !== null && goal.blocker.trim() !== '') {
    lines.push(`当前阻塞：${goal.blocker}`);
  }

  if (completed) {
    lines.push('状态：当前目标步骤已全部完成（可用 play_set_goal 切换或 play_update_goal 清理）。');
  } else {
    const nextStep =
      goal.steps.find((s) => s.status === 'in_progress') ??
      goal.steps.find((s) => s.status === 'pending') ??
      goal.steps.find((s) => s.status === 'blocked');
    if (nextStep !== undefined) {
      lines.push(`当前关注步骤：${nextStep.id}（${nextStep.label}）`);
    }
    if (parents.length > 0) {
      lines.push(
        goal.steps.length > 0
          ? '说明：当前子目标步骤全部标记 done 后会自动弹栈回到上层目标。'
          : '说明：当前无步骤前置子目标完成后，可用 play_update_goal(clear=true, popSubgoal=true) 弹回上层目标。',
      );
    }
  }

  const effectiveStaleMs =
    typeof staleThresholdMs === 'number' && Number.isFinite(staleThresholdMs) && staleThresholdMs > 0
      ? staleThresholdMs
      : DEFAULT_PLAY_GOAL_STALE_MS;
  if (goal.source === 'player' && isPlayGoalStale(goal, nowMs ?? Date.now(), effectiveStaleMs)) {
    const allBlocked =
      goal.steps.length > 0 && goal.steps.every((s) => s.status === 'blocked');
    const timeoutLabel =
      effectiveStaleMs >= 60_000
        ? `超过 ${String(Math.round(effectiveStaleMs / 60_000))} 分钟`
        : `超过 ${String(Math.max(1, Math.round(effectiveStaleMs / 1000)))} 秒`;
    const staleReasonText = allBlocked
      ? '所有步骤已标记为阻塞（blocked）'
      : `已长期无进展（${timeoutLabel}）`;
    const effectiveNow = nowMs ?? Date.now();
    const hasFreshPlayerParent = hasFreshPlayerGoalInStack(goal, effectiveNow, effectiveStaleMs);
    if (hasFreshPlayerParent) {
      lines.push(
        `状态：该玩家子目标${staleReasonText}，已进入陈旧状态，上层仍有未陈旧的玩家父目标（可使用 play_update_goal(clear=true, popSubgoal=true, source="self", reason="...") 归档并弹回上层目标）。`,
      );
    } else {
      lines.push(
        `状态：该玩家指令目标${staleReasonText}，已进入陈旧状态（可使用 play_update_goal(clear=true, source="self", reason="...") 归档清理，或用 play_set_goal(source="self", reason="...") 替换）。`,
      );
    }
  }

  return lines.join('\n');
}

export interface RegisterPlayAutonomyContextDeps {
  readonly broker: PlayBroker;
  readonly registry: GameAdapterRegistry;
  readonly actionLogs: ActionLogStore;
  readonly autonomyScheduler: PlayAutonomyScheduler;
  readonly goals?: PlayGoalStore;
  readonly worldNotesStore?: WorldNotesStore | null;
  readonly worldBoardStore?: WorldBoardStore | null;
  readonly now?: () => number;
  readonly isPlayerTrigger?: (pluginId: string, trigger: TriggerEnvelope) => boolean;
  readonly playbookIndexTimeoutMs?: number;
}

/**
 * Register autonomy & layered playbook/action-log/goal dynamic prompt contexts on `ctx.prompts`
 * (`play-goal`, `play-playbook-index`, `play-action-recent`, `play-autonomy-guidance`), all scoped to `main`
 * and returning `null` for pure-chat / non-in-world entities.
 */
export function registerPlayAutonomyPromptContexts(
  ctx: Context,
  deps: RegisterPlayAutonomyContextDeps,
): () => void {
  const resolveVerifiedActiveWorld = (entityId: string) => {
    const active = deps.broker.activeWorldOf(entityId);
    if (active === null || active.bodyId === null) return null;
    if (!deps.registry.verifyStateBinding(entityId, active.pluginId, active.bodyId).ok) {
      return null;
    }
    return active;
  };

  const isNonWorldGroupTurn = (
    trigger: TriggerEnvelope | undefined,
    absorbed?: readonly TriggerEnvelope[],
  ): boolean => {
    const all = [
      ...(trigger !== undefined ? [trigger] : []),
      ...(absorbed ?? []),
    ];
    return all.some(
      (t) => t.meta['channel'] === 'group' || t.meta['inWorldSession'] === false,
    );
  };

  const disposeGoal =
    deps.goals === undefined
      ? () => {}
      : ctx.prompts.context({
          name: PLAY_GOAL_CONTEXT_NAME,
          order: PLAY_GOAL_CONTEXT_ORDER,
          loops: ['main'],
          render(
            scope: EntityScope,
            trigger: TriggerEnvelope,
            renderCtx?: { readonly absorbedTriggers?: readonly TriggerEnvelope[] },
          ): string | null {
            const active = resolveVerifiedActiveWorld(scope.entityId);
            if (active === null) return null;
            const goal = deps.goals!.read(scope.entityId, active.pluginId);
            if (isNonWorldGroupTurn(trigger, renderCtx?.absorbedTriggers)) {
              if (goal === null || isPlayGoalCompleted(goal)) return null;
              return `[后台游戏简况] 你此刻正挂在游戏世界里（当前目标：${goal.title}）；本回合是桌面文字群聊，仅作聊天背景参考，用户未必在游戏里。`;
            }
            return renderPlayGoalContext(goal, deps.now?.(), deps.goals?.staleThresholdMs);
          },
        });

  const disposePlaybook = ctx.prompts.context({
    name: PLAY_PLAYBOOK_INDEX_CONTEXT_NAME,
    order: PLAY_PLAYBOOK_INDEX_CONTEXT_ORDER,
    loops: ['main'],
    async render(
      scope: EntityScope,
      trigger: TriggerEnvelope,
      renderCtx?: { readonly absorbedTriggers?: readonly TriggerEnvelope[] },
    ): Promise<string | null> {
      if (isNonWorldGroupTurn(trigger, renderCtx?.absorbedTriggers)) return null;
      const resolved = resolveActivePlaybook(deps.broker, deps.registry, scope.entityId);
      if (resolved === null) return null;
      const index = await fetchPlaybookIndexSafe(
        resolved.provider,
        scope.entityId,
        deps.playbookIndexTimeoutMs,
      );
      if (index === null) return null;
      return renderPlaybookIndexText(
        index,
        resolved.active.worldLabel,
        typeof resolved.provider.search === 'function',
      );
    },
  });

  const disposeWorldBoard =
    deps.worldBoardStore == null
      ? () => {}
      : ctx.prompts.context({
          name: PLAY_WORLD_BOARD_CONTEXT_NAME,
          order: PLAY_WORLD_BOARD_CONTEXT_ORDER,
          loops: ['main'],
          async render(
            scope: EntityScope,
            trigger: TriggerEnvelope,
            renderCtx?: { readonly absorbedTriggers?: readonly TriggerEnvelope[] },
          ): Promise<string | null> {
            if (isNonWorldGroupTurn(trigger, renderCtx?.absorbedTriggers)) return null;
            const active = resolveVerifiedActiveWorld(scope.entityId);
            if (active === null) return null;
            const isPeerTurn =
              trigger.sourceKind === 'peer' ||
              (renderCtx?.absorbedTriggers ?? []).some((t) => t.sourceKind === 'peer');
            if (isPeerTurn) return null;
            const store = deps.worldBoardStore!;
            if (!store.hasCached(active.pluginId, active.worldKey)) {
              await store.preload(active.pluginId, active.worldKey).catch(() => undefined);
            }
            return store.renderCachedSummary(active.pluginId, active.worldKey);
          },
        });

  const disposeActionRecent = ctx.prompts.context({
    name: PLAY_ACTION_RECENT_CONTEXT_NAME,
    order: PLAY_ACTION_RECENT_CONTEXT_ORDER,
    loops: ['main'],
    stepRefresh: 'turn-start-only',
    render(
      scope: EntityScope,
      trigger: TriggerEnvelope,
      renderCtx?: { readonly absorbedTriggers?: readonly TriggerEnvelope[] },
    ): string | null {
      if (isNonWorldGroupTurn(trigger, renderCtx?.absorbedTriggers)) return null;
      const active = deps.broker.activeWorldOf(scope.entityId);
      if (active === null || active.bodyId === null) return null;
      const entries = deps.actionLogs.recentForPrompt(
        scope.entityId,
        active.pluginId,
        PLAY_ACTION_LOG_RECENT_PROMPT_LIMIT,
      );
      if (entries.length === 0) return null;
      const latestSeq = deps.actionLogs.latestSeqOf(scope.entityId);
      // 同一回合多步内固定相对触发时间基准，避免秒级跳变触发重复上下文增量灌入
      let refMs = trigger.createdAtMs;
      for (const entry of entries) {
        if (entry.lastAtMs > refMs) refMs = entry.lastAtMs;
      }
      const failureStreaks =
        typeof deps.actionLogs.getFailureStreaks === 'function'
          ? deps.actionLogs.getFailureStreaks(scope.entityId, active.pluginId, 3)
          : [];
      return renderRecentActionContext(entries, latestSeq, refMs, failureStreaks);
    },
  });

  const disposeGuidance = ctx.prompts.context({
    name: PLAY_AUTONOMY_GUIDANCE_CONTEXT_NAME,
    order: PLAY_AUTONOMY_GUIDANCE_CONTEXT_ORDER,
    loops: ['main'],
    render(
      scope: EntityScope,
      trigger: TriggerEnvelope,
      renderCtx?: { readonly absorbedTriggers?: readonly TriggerEnvelope[] },
    ): string | null {
      const active = resolveVerifiedActiveWorld(scope.entityId);
      if (active === null) return null;
      if (isNonWorldGroupTurn(trigger, renderCtx?.absorbedTriggers)) return null;
      const allTriggers = [trigger, ...(renderCtx?.absorbedTriggers ?? [])];
      // 用户直接发话（ui-user / 步间吸收的 ui-user / 游戏玩家账号）及同伴互聊（peer）永远不受自主求助节流文案约束。
      if (
        allTriggers.some(
          (t) =>
            t.sourceKind === 'ui-user' ||
            t.sourceKind === 'peer' ||
            (t.sourceKind === 'external' && t.meta['isCompanion'] === true) ||
            deps.isPlayerTrigger?.(active.pluginId, t) === true,
        )
      ) {
        return null;
      }

      const isAutonomyTick =
        trigger.sourceKind === 'schedule' &&
        deps.autonomyScheduler.isAuthorizedEvent(trigger.eventId);
      const helpGate = deps.autonomyScheduler.helpGateOf(scope.entityId);

      if (!isAutonomyTick && helpGate.allowed) {
        return null;
      }

      const delta = deps.autonomyScheduler.incrementalActionsOf(scope.entityId);
      const goal = deps.goals?.read(scope.entityId, active.pluginId) ?? null;
      const lines = ['[自主游玩节律指引]'];
      if (delta.entries.length > 0) {
        lines.push(`自上次巡检（seq>${String(delta.sinceSeq)}）以来新增 ${String(delta.entries.length)} 条语义行动记录。`);
      }
      if (deps.goals !== undefined) {
        if (goal === null) {
          lines.push('目标状态：当前无活跃游玩目标（可用 play_set_goal 设定）。');
        } else if (isPlayGoalCompleted(goal)) {
          lines.push(
            `目标状态：当前目标「${goal.title}」步骤已全部完成（可用 play_set_goal 切换或 play_update_goal 清理）。`,
          );
        } else if (goal.steps.length === 0) {
          const inStack = goal.parentStack !== undefined && goal.parentStack.length > 0;
          const stackHint = inStack
            ? `（当前正为上层目标「${goal.parentStack![goal.parentStack!.length - 1]!.title}」补齐前置条件）`
            : '';
          const sourceNote =
            goal.source === 'player'
              ? '玩家指令优先，不可被自主目标覆盖'
              : inStack
                ? '栈内自主前置子目标，完成后用 play_update_goal(clear=true, popSubgoal=true) 弹栈'
                : '自主阶段目标，可用 play_set_goal 拆分为 1–4 步';
          lines.push(
            `目标状态：当前目标「${goal.title}」${stackHint}（${sourceNote}，无拆分步骤，无需空转调用 play_update_goal）。`,
          );
        } else {
          const stackHint =
            goal.parentStack !== undefined && goal.parentStack.length > 0
              ? `（当前正为上层目标「${goal.parentStack[goal.parentStack.length - 1]!.title}」补齐前置条件）`
              : '';
          lines.push(
            `目标状态：当前目标「${goal.title}」${stackHint}（${goal.source === 'player' ? '玩家指令优先，不可被自主目标覆盖' : '自主阶段目标'}；进度同步使用 play_update_goal）。`,
          );
        }
      }
      if (deps.worldBoardStore != null && (goal === null || isPlayGoalCompleted(goal))) {
        const projectHint = deps.worldBoardStore.renderIdleProjectHint(
          active.pluginId,
          active.worldKey,
        );
        if (projectHint !== null) {
          lines.push(projectHint);
        }
      }
      if (!helpGate.allowed) {
        lines.push(
          helpGate.reason === 'backoff'
            ? `主动发言退避中（已连续 ${String(helpGate.unansweredCount)} 次未获用户回应）：发言配额受限，静默结束请调用 stay_silent。`
            : '主动发言冷却中：发言配额冷却期间静默结束请调用 stay_silent。',
        );
      } else {
        lines.push(
          '当前为自发念头时刻（用户指令优先 player > self）：顺着当前世界状态和自己的想法自行决定是否行动；闲着或同类日常重复太久时可以大胆发散、翻翻 play_consult_playbook 换点新鲜方向，也可以顺手推进一项远期企划的前置里程碑或在 play_world_board(kind="project") 立个长远企划慢慢攒；想自己决定多久后再思考（15–600 秒）并写下念头，可调用 schedule_next_thought（不设则由巡检兜底），想保持安静就调用 stay_silent。',
        );
      }
      return lines.join('\n');
    },
  });

  let disposed = false;
  return (): void => {
    if (disposed) return;
    disposed = true;
    disposeGuidance();
    disposeActionRecent();
    disposeWorldBoard();
    disposePlaybook();
    disposeGoal();
  };
}
