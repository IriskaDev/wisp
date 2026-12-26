/**
 * LLM tool definitions and dynamic visibility filter for `@wisp/play`.
 *
 * Contributes:
 *   - `play_join_world` (write): joins a candidate world by redacted `offerId`
 *   - `play_leave_world` (write): leaves the entity's current world
 *   - `play_consult_playbook` (read): consults detailed playbook guidance when in a world providing `playbook`
 *   - `play_world_notes_query` / `play_world_notes_get` (read): queries and fetches Tiered World Notes v2 when `WorldNotesStore` is wired
 *   - `play_world_notes_upsert` / `play_world_notes_delete` (write): records, updates, pins, or deletes world notes (guarding plugin-managed prefixes)
 *   - `play_read_action_log` (read): inspects bounded in-session semantic action logs when in a world
 *   - `play_set_goal` (write): establishes or replaces the session goal (enforces player > self priority)
 *   - `play_update_goal` (write): updates goal step statuses, blocker, or clears a goal
 *
 * Security & cleanliness guarantees:
 *   - Tool arguments and tool results NEVER contain raw server addresses or identity credentials.
 *   - Dynamic `ctx.tools.restrict(...)` hides `play_join_world` when no offers are joinable,
 *     hides `play_leave_world`, `play_read_action_log`, `play_set_goal`, `play_update_goal`,
 *     `play_world_notes_query`, `play_world_notes_get`, `play_world_notes_upsert`, & `play_world_notes_delete` when not actively in-world/bound, and hides
 *     `play_consult_playbook` when not in a world with a `GamePlaybookProvider`.
 *     Pure chat entities with no joinable worlds see ZERO `play_*` tools.
 */

import type { Context } from '@deepseek-ai/cordis';
import {
  defineTool,
  type JsonSchema,
  type ToolExecContext,
  type ToolMetadata,
  type ToolRestrictContext,
  type TriggerEnvelope,
} from '@wisp/plugin-api';
import {
  PLAY_ACTION_LOG_READ_DEFAULT_LIMIT,
  PLAY_ACTION_LOG_READ_MAX_LIMIT,
  PLAY_GOAL_BLOCKER_MAX_CHARS,
  PLAY_GOAL_ID_MAX_CHARS,
  PLAY_GOAL_MAX_STEPS,
  PLAY_GOAL_STEP_ID_MAX_CHARS,
  PLAY_GOAL_STEP_LABEL_MAX_CHARS,
  PLAY_GOAL_TITLE_MAX_CHARS,
  PLAY_PLAYBOOK_QUERY_MAX_CHARS,
  PLAY_PLAYBOOK_SECTION_MAX_CHARS,
  PLAY_WORLD_NOTE_KEY_MAX_CHARS,
  PLAY_WORLD_NOTE_MAX_TAGS,
  PLAY_WORLD_NOTE_TAG_MAX_CHARS,
  PLAY_WORLD_NOTE_VALUE_MAX_CHARS,
  PlayGoalError,
  type PlayActionKind,
  type PlayActionLogEntry,
  type PlayArchivedStaleGoal,
  type PlayGoalSource,
  type PlayGoalState,
  type PlayGoalStepInput,
  type PlayGoalStepPatch,
  type PlayGoalStepStatus,
  type PlaySituation,
  type PlayWorldNoteEntry,
  type PlayWorldNoteQueryFilter,
} from '@wisp/play-api';
import type { ActionLogStore } from '../../play/action-log-store.js';
import { DEFAULT_USERNAME_RULE_HINT, type PlayBroker } from '../../play/broker.js';
import {
  isActivePlayerGoal,
  type PlayGoalStore,
} from '../../play/goal-store.js';
import {
  WORLD_BOARD_MILESTONE_MAX_CHARS,
  WORLD_BOARD_NOTE_MAX_CHARS,
  WORLD_BOARD_TITLE_MAX_CHARS,
  type WorldBoardItem,
  type WorldBoardItemKind,
  type WorldBoardItemSource,
  type WorldBoardStore,
} from '../../play/world-board.js';
import { WorldNotesError, type WorldNotesStore } from '../../play/world-notes.js';
import type { GameAdapterRegistry } from './adapter-registry.js';
import {
  clipCodePoints,
  consultPlaybookSection,
  resolveActivePlaybook,
  searchPlaybookWiki,
  type PlayConsultPlaybookResult,
  type PlaySearchPlaybookResult,
} from './playbook.js';

export const PLAY_JOIN_WORLD_TOOL = 'play_join_world';
export const PLAY_LEAVE_WORLD_TOOL = 'play_leave_world';
export const PLAY_CONSULT_PLAYBOOK_TOOL = 'play_consult_playbook';
export const PLAY_READ_ACTION_LOG_TOOL = 'play_read_action_log';
export const PLAY_SET_GOAL_TOOL = 'play_set_goal';
export const PLAY_UPDATE_GOAL_TOOL = 'play_update_goal';
export const PLAY_WORLD_NOTES_QUERY_TOOL = 'play_world_notes_query';
export const PLAY_WORLD_NOTES_GET_TOOL = 'play_world_notes_get';
export const PLAY_WORLD_NOTES_UPSERT_TOOL = 'play_world_notes_upsert';
export const PLAY_WORLD_NOTES_DELETE_TOOL = 'play_world_notes_delete';
export const PLAY_WORLD_BOARD_TOOL = 'play_world_board';

export interface PlayJoinWorldArgs {
  readonly offerId: string;
  readonly replaceCurrent?: boolean;
  /** 首次加入仅需用户名的游戏时，实体自己为自己起的角色名。 */
  readonly username?: string;
}

export type PlayJoinWorldResult =
  | {
      readonly ok: true;
      readonly offerId: string;
      readonly state: 'in-world';
      readonly worldLabel?: string;
    }
  | {
      readonly ok: false;
      readonly offerId: string;
      readonly reason: string;
      /** 仅名字相关失败时附带：静态规则引导（不含地址与已有身份值）。 */
      readonly hint?: string;
    };

export interface PlayLeaveWorldArgs {
  readonly reason?: string;
}

export type PlayLeaveWorldResult =
  | { readonly ok: true; readonly state: 'idle' }
  | { readonly ok: false; readonly reason: string };

const PLAY_JOIN_WORLD_PARAMETERS: JsonSchema = {
  type: 'object',
  properties: {
    offerId: {
      type: 'string',
      minLength: 1,
      maxLength: 64,
      description: '候选世界标识（来自游玩情境 offerId）。',
    },
    replaceCurrent: {
      type: 'boolean',
      description: '已在其它世界时是否先离开再加入（默认 false）。',
    },
    username: {
      type: 'string',
      maxLength: 128,
      description: '首次加入需用户名的游戏时传；重连省略。',
    },
  },
  required: ['offerId'],
  additionalProperties: false,
};

const PLAY_LEAVE_WORLD_PARAMETERS: JsonSchema = {
  type: 'object',
  properties: {
    reason: {
      type: 'string',
      maxLength: 256,
      description: '离场简短原因（可选）。',
    },
  },
  additionalProperties: false,
};

export interface PlayConsultPlaybookArgs {
  readonly sectionId?: string;
  readonly query?: string;
}

export type PlayConsultPlaybookToolResult = PlayConsultPlaybookResult | PlaySearchPlaybookResult;

export interface PlayReadActionLogArgs {
  readonly sinceSeq?: number;
  readonly limit?: number;
  readonly kind?: PlayActionKind;
}

export type PlayReadActionLogResult =
  | {
      readonly ok: true;
      readonly latestSeq: number;
      readonly entries: readonly PlayActionLogEntry[];
    }
  | {
      readonly ok: false;
      readonly reason: 'not-in-world' | 'bad-args';
    };

export interface PlayWorldNotesQueryArgs {
  readonly prefix?: string;
  readonly tag?: string;
  readonly query?: string;
  readonly pinnedOnly?: boolean;
  readonly limit?: number;
}

export type PlayWorldNotesQueryResult =
  | {
      readonly ok: true;
      readonly count: number;
      readonly notes: readonly PlayWorldNoteEntry[];
    }
  | {
      readonly ok: false;
      readonly reason: 'not-in-world' | 'bad-args';
      readonly detail?: string;
    };

export interface PlayWorldNotesGetArgs {
  readonly key: string;
}

export type PlayWorldNotesGetResult =
  | {
      readonly ok: true;
      readonly found: true;
      readonly note: PlayWorldNoteEntry;
    }
  | {
      readonly ok: true;
      readonly found: false;
      readonly key: string;
    }
  | {
      readonly ok: false;
      readonly reason: 'not-in-world' | 'bad-args';
      readonly detail?: string;
    };

export interface PlayWorldNotesUpsertArgs {
  readonly key: string;
  readonly value: string;
  readonly pinned?: boolean;
  readonly tags?: readonly string[];
}

export type PlayWorldNotesUpsertResult =
  | {
      readonly ok: true;
      readonly note: PlayWorldNoteEntry;
    }
  | {
      readonly ok: false;
      readonly reason: 'not-in-world' | 'bad-args' | 'reserved-namespace';
      readonly detail?: string;
    };

export interface PlayWorldNotesDeleteArgs {
  readonly key: string;
}

export type PlayWorldNotesDeleteResult =
  | {
      readonly ok: true;
      readonly deleted: boolean;
      readonly key: string;
    }
  | {
      readonly ok: false;
      readonly reason: 'not-in-world' | 'bad-args' | 'reserved-namespace';
      readonly detail?: string;
    };

export interface PlaySetGoalArgs {
  readonly goalId?: string;
  readonly title: string;
  readonly source?: PlayGoalSource;
  readonly steps?: readonly PlayGoalStepInput[];
  readonly blocker?: string | null;
  readonly pushAsSubgoal?: boolean;
  readonly resumeReason?: string | null;
  readonly reason?: string;
  readonly deepThink?: boolean;
}

export type PlaySetGoalResult =
  | {
      readonly ok: true;
      readonly goal: PlayGoalState;
      readonly archivedStaleGoal?: PlayArchivedStaleGoal;
    }
  | {
      readonly ok: false;
      readonly reason:
        | 'not-in-world'
        | 'bad-args'
        | 'player-goal-active'
        | 'player-source-not-allowed'
        | 'no-parent-goal'
        | 'goal-stack-full';
      readonly detail?: string;
      readonly currentGoal?: PlayGoalState | null;
    };

export interface PlayUpdateGoalArgs {
  readonly goalId?: string;
  readonly stepId?: string;
  readonly status?: PlayGoalStepStatus;
  readonly stepUpdates?: readonly PlayGoalStepPatch[];
  readonly blocker?: string | null;
  readonly clear?: boolean;
  readonly popSubgoal?: boolean;
  readonly source?: PlayGoalSource;
  readonly reason?: string;
  readonly deepThink?: boolean;
}

export type PlayUpdateGoalResult =
  | {
      readonly ok: true;
      readonly cleared?: boolean;
      readonly goal: PlayGoalState | null;
      readonly poppedSubgoal?: { readonly goalId: string; readonly title: string };
      readonly archivedStaleGoal?: PlayArchivedStaleGoal;
    }
  | {
      readonly ok: false;
      readonly reason:
        | 'not-in-world'
        | 'bad-args'
        | 'no-goal'
        | 'goal-id-mismatch'
        | 'step-not-found'
        | 'player-goal-active'
        | 'player-source-not-allowed'
        | 'no-parent-goal';
      readonly detail?: string;
      readonly currentGoal?: PlayGoalState | null;
    };

export interface PlayWorldBoardArgs {
  readonly op:
    | 'list'
    | 'add'
    | 'claim'
    | 'unclaim'
    | 'complete'
    | 'remove'
    | 'milestone_add'
    | 'milestone_done'
    | 'milestone_remove';
  readonly id?: string;
  readonly title?: string;
  readonly note?: string;
  readonly kind?: WorldBoardItemKind;
  readonly milestones?: readonly string[];
  readonly milestoneId?: string;
  readonly milestoneLabel?: string;
  readonly source?: WorldBoardItemSource;
  readonly claim?: boolean;
}

export type PlayWorldBoardResult =
  | {
      readonly ok: true;
      readonly op: PlayWorldBoardArgs['op'];
      readonly items?: readonly WorldBoardItem[];
      readonly item?: WorldBoardItem;
      readonly deduplicated?: boolean;
      readonly allMilestonesDone?: boolean;
      readonly renderedSummary: string;
    }
  | {
      readonly ok: false;
      readonly reason:
        | 'not-in-world'
        | 'bad-args'
        | 'not-found'
        | 'already-done'
        | 'board-full'
        | 'milestone-not-found';
      readonly detail?: string;
    };

export interface RegisterPlayToolsExtra {
  readonly registry?: GameAdapterRegistry;
  readonly actionLogs?: ActionLogStore;
  readonly goals?: PlayGoalStore;
  readonly worldNotesStore?: WorldNotesStore | null;
  readonly worldBoardStore?: WorldBoardStore | null;
  readonly entityDisplayName?: (entityId: string) => string | null;
  readonly now?: () => number;
  readonly isPlayerTrigger?: (pluginId: string, trigger: TriggerEnvelope) => boolean;
  readonly onDeepThinkRequested?: (entityId: string, turnId: string) => void;
}

const PLAY_CONSULT_PLAYBOOK_PARAMETERS: JsonSchema = {
  type: 'object',
  properties: {
    sectionId: {
      type: 'string',
      minLength: 1,
      maxLength: 64,
      description: '指引章节 ID；与 query 二选一。',
    },
    query: {
      type: 'string',
      minLength: 1,
      maxLength: PLAY_PLAYBOOK_QUERY_MAX_CHARS,
      description: '按关键词检索百科（中英文/配方/来源/机制）；与 sectionId 二选一。',
    },
  },
  additionalProperties: false,
};

const PLAY_WORLD_NOTES_QUERY_DEFAULT_LIMIT = 20;
const PLAY_WORLD_NOTES_QUERY_MAX_LIMIT = 200;

const PLAY_WORLD_NOTES_QUERY_PARAMETERS: JsonSchema = {
  type: 'object',
  properties: {
    prefix: {
      type: 'string',
      maxLength: PLAY_WORLD_NOTE_KEY_MAX_CHARS,
      description: '可选前缀过滤（如 "base/"）。',
    },
    tag: {
      type: 'string',
      minLength: 1,
      maxLength: PLAY_WORLD_NOTE_TAG_MAX_CHARS,
      description: '可选精确标签。',
    },
    query: {
      type: 'string',
      maxLength: PLAY_PLAYBOOK_QUERY_MAX_CHARS,
      description: '可选关键词（空格分隔 AND 匹配）。',
    },
    pinnedOnly: {
      type: 'boolean',
      description: '仅返回置顶笔记。',
    },
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: PLAY_WORLD_NOTES_QUERY_MAX_LIMIT,
      description: `返回条数上限（默认 ${String(PLAY_WORLD_NOTES_QUERY_DEFAULT_LIMIT)}，最大 ${String(PLAY_WORLD_NOTES_QUERY_MAX_LIMIT)}）。`,
    },
  },
  additionalProperties: false,
};

const PLAY_WORLD_NOTES_GET_PARAMETERS: JsonSchema = {
  type: 'object',
  properties: {
    key: {
      type: 'string',
      minLength: 1,
      maxLength: PLAY_WORLD_NOTE_KEY_MAX_CHARS,
      description: '笔记完整键名。',
    },
  },
  required: ['key'],
  additionalProperties: false,
};

const RESERVED_WORLD_NOTE_PREFIXES = ['regions/', 'containers/'] as const;

const WORLD_NOTE_STALENESS_FOOTER =
  '\n[注：以上为历史记录，可能已过时或与实景不符；请以当前实景观察为准，发现过时或错误请及时用 play_world_notes_upsert 更新或 play_world_notes_delete 清理。]';

function hasReservedWorldNotePrefixForUpsert(key: string): boolean {
  const normalized = key.trim().toLowerCase();
  if (RESERVED_WORLD_NOTE_PREFIXES.some((prefix) => normalized.startsWith(prefix))) {
    return true;
  }
  return normalized.startsWith('shelters/') && normalized.includes('/temp_shelter_');
}

function hasReservedWorldNotePrefixForDelete(key: string): boolean {
  const normalized = key.trim().toLowerCase();
  return RESERVED_WORLD_NOTE_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

const PLAY_WORLD_NOTES_UPSERT_PARAMETERS: JsonSchema = {
  type: 'object',
  properties: {
    key: {
      type: 'string',
      minLength: 2,
      maxLength: PLAY_WORLD_NOTE_KEY_MAX_CHARS,
      description: '笔记键名（小写 a-z0-9_.- 与 / 分层，禁写 regions/ 与 containers/）。',
    },
    value: {
      type: 'string',
      minLength: 1,
      maxLength: PLAY_WORLD_NOTE_VALUE_MAX_CHARS,
      description: `功能摘要（1–${String(PLAY_WORLD_NOTE_VALUE_MAX_CHARS)} 字，建议含坐标与用途）。`,
    },
    pinned: {
      type: 'boolean',
      description: '是否置顶（默认 false；仅有效核心据点设 true 且同时 <= 3 条，拆后删/取消）。',
    },
    tags: {
      type: 'array',
      maxItems: PLAY_WORLD_NOTE_MAX_TAGS,
      items: {
        type: 'string',
        minLength: 1,
        maxLength: PLAY_WORLD_NOTE_TAG_MAX_CHARS,
      },
      description: `可选标签（<= ${String(PLAY_WORLD_NOTE_MAX_TAGS)} 项）。`,
    },
  },
  required: ['key', 'value'],
  additionalProperties: false,
};

const PLAY_WORLD_NOTES_DELETE_PARAMETERS: JsonSchema = {
  type: 'object',
  properties: {
    key: {
      type: 'string',
      minLength: 2,
      maxLength: PLAY_WORLD_NOTE_KEY_MAX_CHARS,
      description: '要删除的笔记键名（禁删 regions/ 与 containers/）。',
    },
  },
  required: ['key'],
  additionalProperties: false,
};

const PLAY_READ_ACTION_LOG_PARAMETERS: JsonSchema = {
  type: 'object',
  properties: {
    sinceSeq: {
      type: 'integer',
      minimum: 0,
      description: '可选增量游标：仅返回 > sinceSeq 的记录。',
    },
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: PLAY_ACTION_LOG_READ_MAX_LIMIT,
      description: `返回条数上限（默认 ${String(PLAY_ACTION_LOG_READ_DEFAULT_LIMIT)}，最大 ${String(PLAY_ACTION_LOG_READ_MAX_LIMIT)}）。`,
    },
    kind: {
      enum: ['mode', 'task', 'acquire', 'craft', 'explore', 'safety', 'help', 'notice'],
      description: '可选分类过滤。',
    },
  },
  additionalProperties: false,
};

const PLAY_SET_GOAL_PARAMETERS: JsonSchema = {
  type: 'object',
  properties: {
    goalId: {
      type: 'string',
      minLength: 1,
      maxLength: PLAY_GOAL_ID_MAX_CHARS,
      description: '可选目标 ID。',
    },
    title: {
      type: 'string',
      minLength: 1,
      maxLength: PLAY_GOAL_TITLE_MAX_CHARS,
      description: '目标标题。',
    },
    source: {
      enum: ['player', 'self'],
      description: '来源：玩家指令传 player（不可被自主覆盖），自主传 self（默认）。',
    },
    steps: {
      type: 'array',
      minItems: 0,
      maxItems: PLAY_GOAL_MAX_STEPS,
      description: `子步骤（最多 ${String(PLAY_GOAL_MAX_STEPS)} 步）。`,
      items: {
        type: 'object',
        properties: {
          id: {
            type: 'string',
            minLength: 1,
            maxLength: PLAY_GOAL_STEP_ID_MAX_CHARS,
            description: '可选步骤 ID。',
          },
          label: {
            type: 'string',
            minLength: 1,
            maxLength: PLAY_GOAL_STEP_LABEL_MAX_CHARS,
            description: '步骤描述。',
          },
          status: {
            enum: ['pending', 'in_progress', 'done', 'blocked'],
            description: '初始状态（默认 pending）。',
          },
        },
        required: ['label'],
        additionalProperties: false,
      },
    },
    blocker: {
      type: ['string', 'null'],
      maxLength: PLAY_GOAL_BLOCKER_MAX_CHARS,
      description: '可选阻塞说明。',
    },
    pushAsSubgoal: {
      type: 'boolean',
      description: '设为 true 时暂存当前目标并压入前置子目标（最多 4 层，完成后自动弹栈）。',
    },
    resumeReason: {
      type: ['string', 'null'],
      maxLength: PLAY_GOAL_BLOCKER_MAX_CHARS,
      description: '配合 pushAsSubgoal=true 说明挂起原因。',
    },
    reason: {
      type: 'string',
      maxLength: PLAY_GOAL_BLOCKER_MAX_CHARS,
      description: '替换陈旧目标时的归档原因。',
    },
    deepThink: {
      type: 'boolean',
      description: '设为 true 为本回合下一步启用高强度深度思考。',
    },
  },
  required: ['title'],
  additionalProperties: false,
};

const PLAY_UPDATE_GOAL_PARAMETERS: JsonSchema = {
  type: 'object',
  properties: {
    goalId: {
      type: 'string',
      minLength: 1,
      maxLength: PLAY_GOAL_ID_MAX_CHARS,
      description: '可选目标 ID。',
    },
    stepId: {
      type: 'string',
      minLength: 1,
      maxLength: PLAY_GOAL_STEP_ID_MAX_CHARS,
      description: '要更新的单个步骤 ID（配 status）。',
    },
    status: {
      enum: ['pending', 'in_progress', 'done', 'blocked'],
      description: '新步骤状态。',
    },
    stepUpdates: {
      type: 'array',
      minItems: 1,
      maxItems: PLAY_GOAL_MAX_STEPS,
      description: '批量步骤更新。',
      items: {
        type: 'object',
        properties: {
          id: {
            type: 'string',
            minLength: 1,
            maxLength: PLAY_GOAL_STEP_ID_MAX_CHARS,
            description: '步骤 ID。',
          },
          status: {
            enum: ['pending', 'in_progress', 'done', 'blocked'],
            description: '新状态。',
          },
        },
        required: ['id', 'status'],
        additionalProperties: false,
      },
    },
    blocker: {
      type: ['string', 'null'],
      maxLength: PLAY_GOAL_BLOCKER_MAX_CHARS,
      description: '更新或传 null 清除阻塞原因。',
    },
    clear: {
      type: 'boolean',
      description: 'clear=true 清目标（未完成 player 目标仅玩家回合可清；配 popSubgoal 退栈）。',
    },
    popSubgoal: {
      type: 'boolean',
      description: '配合 clear=true 仅关闭当前子目标并弹栈恢复上层目标。',
    },
    source: {
      enum: ['player', 'self'],
      description: '调用来源（清非陈旧玩家目标须传 player；陈旧可传 self+reason）。',
    },
    reason: {
      type: 'string',
      maxLength: PLAY_GOAL_BLOCKER_MAX_CHARS,
      description: 'clear=true 归档清理陈旧目标的原因。',
    },
    deepThink: {
      type: 'boolean',
      description: '设为 true 为本回合下一步启用高强度深度思考。',
    },
  },
  additionalProperties: false,
};

function canClaimPlayerGoalSource(
  exec: ToolExecContext,
  pluginId: string,
  isPlayerTrigger?: (pluginId: string, trigger: TriggerEnvelope) => boolean,
): boolean {
  const allTriggers = [exec.trigger, ...(exec.absorbedTriggers ?? [])];
  return allTriggers.some(
    (t) => t.sourceKind === 'ui-user' || isPlayerTrigger?.(pluginId, t) === true,
  );
}

function formatGoalRenderSummary(goal: PlayGoalState): string {
  const sourceLabel = goal.source === 'player' ? 'player' : 'self';
  const stepText =
    goal.steps.length > 0
      ? goal.steps.map((s) => `${s.id}:${s.status}(${s.label})`).join(' | ')
      : '无子步骤';
  const blockerText = goal.blocker !== null ? `；阻塞=${goal.blocker}` : '';
  return `目标「${goal.title}」（id=${goal.goalId}，source=${sourceLabel}）：${stepText}${blockerText}`;
}

/**
 * Register `@wisp/play` main-loop tools (`play_join_world`, `play_leave_world`,
 * `play_consult_playbook`, `play_read_action_log`, `play_set_goal`, `play_update_goal`)
 * and their dynamic visibility filter on `ctx.tools`. Returns an idempotent disposer.
 */
export function registerPlayTools(
  ctx: Context,
  broker: PlayBroker,
  extra: RegisterPlayToolsExtra = {},
): () => void {
  const now = extra.now ?? (() => Date.now());
  const resolveVerifiedGoalBinding = (
    entityId: string,
  ): { readonly pluginId: string; readonly bodyId: string; readonly saveKey: string; readonly worldKey: string } | null => {
    const active = broker.activeWorldOf(entityId);
    if (active === null || active.bodyId === null) return null;
    if (
      extra.registry !== undefined &&
      !extra.registry.verifyStateBinding(entityId, active.pluginId, active.bodyId).ok
    ) {
      return null;
    }
    return {
      pluginId: active.pluginId,
      bodyId: active.bodyId,
      saveKey: active.saveKey,
      worldKey: active.worldKey,
    };
  };
  const isPeerTrigger = (
    trigger: ToolExecContext['trigger'],
    absorbed?: ToolExecContext['absorbedTriggers'],
  ): boolean =>
    trigger.sourceKind === 'peer' ||
    (absorbed ?? []).some((t) => t.sourceKind === 'peer');
  const joinWorldTool = defineTool<PlayJoinWorldArgs, PlayJoinWorldResult>({
    name: PLAY_JOIN_WORLD_TOOL,
    description: '按游玩情境 offerId 加入游戏世界（系统自动用已保存或默认身份，免地址凭据）。',
    parameters: PLAY_JOIN_WORLD_PARAMETERS,
    mode: 'write',
    loops: ['main'],
    async execute(args: PlayJoinWorldArgs, exec: ToolExecContext): Promise<PlayJoinWorldResult> {
      const offerId = typeof args.offerId === 'string' ? args.offerId.trim() : '';
      if (offerId === '') {
        return { ok: false, offerId: '', reason: 'invalid-offer-id' };
      }

      const target = await broker.resolveOfferTarget(exec.entityId, offerId);
      if (target === null) {
        return { ok: false, offerId, reason: 'unknown-offer' };
      }

      // 空字符串代表「实体确实想起一个空名字」，不能当成「没传」静默忽略。
      const chosenUsername = typeof args.username === 'string' ? args.username : undefined;

      const res = await broker.performJoin(exec.entityId, {
        offerId,
        pluginId: target.pluginId,
        saveKey: target.saveKey,
        worldKey: target.worldKey,
        replaceCurrent: args.replaceCurrent === true,
        ...(chosenUsername === undefined ? {} : { chosenUsername }),
      });

      if (!res.ok) {
        // 名字相关的拒绝需要把**规则**告诉实体，否则它只能盲猜；
        // 但规则是静态文本，仍不得回显地址、已有身份值或下游原始 detail。
        if (res.reason === 'username-required' || res.reason === 'username-invalid') {
          const hint =
            typeof res.detail === 'string' && res.detail.trim() !== ''
              ? res.detail.trim()
              : DEFAULT_USERNAME_RULE_HINT;
          const guide =
            res.reason === 'username-required'
              ? `你在这个游戏里还没有角色名，请按规则（${hint}）自己取一个，并通过 username 参数重新调用 play_join_world。`
              : `这个角色名不合规（${hint}），请换一个合法的名字重试。`;
          return { ok: false, offerId, reason: res.reason, hint: guide };
        }
        if (res.reason === 'join-superseded') {
          // 身份在连接建立期间被别人改写了；不是你的错，也不是连接失败。
          return {
            ok: false,
            offerId,
            reason: res.reason,
            hint: '你的角色身份刚刚被改写，本次加入已撤回。若你本来在另一个世界，那边已经离场，需要时重新加入。',
          };
        }
        if (res.reason === 'identity-managed-externally') {
          // 凭据型游戏的身份要人去配，模型自己取不了名——说清楚，省得它反复试。
          return {
            ok: false,
            offerId,
            reason: res.reason,
            hint: '这个游戏的身份需要在控制面配置，不是你取个名字就能进的。',
          };
        }
        if (res.reason === 'already-in-world') {
          const active = broker.activeWorldOf(exec.entityId);
          const sameWorld =
            res.detail === 'same-world' ||
            args.replaceCurrent === true ||
            (active !== null &&
              active.saveKey === target.saveKey &&
              active.worldKey === target.worldKey);
          return {
            ok: false,
            offerId,
            reason: res.reason,
            hint: sameWorld
              ? '你已经在这个世界里了。如需改名或重新加入，请先调用 play_leave_world，再重新调用 play_join_world。'
              : '你已经在另一个世界里了。想换过去，请带上 replaceCurrent: true 重新调用；否则先调用 play_leave_world。',
          };
        }
        // Deliberately omit raw downstream detail to prevent address/credential leakage.
        return { ok: false, offerId, reason: res.reason };
      }

      const active = broker.activeWorldOf(exec.entityId);
      const worldLabel = active?.worldLabel;
      return worldLabel !== undefined
        ? { ok: true, offerId, state: 'in-world', worldLabel }
        : { ok: true, offerId, state: 'in-world' };
    },
    render(_args, value) {
      if (value.ok) {
        return value.worldLabel !== undefined
          ? `已加入世界「${value.worldLabel}」（offerId=${value.offerId}）。`
          : `已加入目标世界（offerId=${value.offerId}）。`;
      }
      const hint = value.hint !== undefined && value.hint !== '' ? ` ${value.hint}` : '';
      return `未能加入世界（offerId=${value.offerId}，原因：${value.reason}）。${hint}`;
    },
  });

  const leaveWorldTool = defineTool<PlayLeaveWorldArgs, PlayLeaveWorldResult>({
    name: PLAY_LEAVE_WORLD_TOOL,
    description: '离开当前游戏世界并断开连接（保留存档）。',
    parameters: PLAY_LEAVE_WORLD_PARAMETERS,
    mode: 'write',
    loops: ['main'],
    async execute(args: PlayLeaveWorldArgs, exec: ToolExecContext): Promise<PlayLeaveWorldResult> {
      const rawReason =
        args !== null && typeof args === 'object' && typeof args.reason === 'string'
          ? args.reason.trim()
          : '';
      const reason = rawReason === '' ? null : rawReason;

      const res = await broker.performLeave(exec.entityId, { reason });
      if (!res.ok) {
        return { ok: false, reason: res.reason };
      }
      return { ok: true, state: 'idle' };
    },
    render(_args, value) {
      if (value.ok) {
        return '已离开当前游戏世界。';
      }
      return `未能离开世界（原因：${value.reason}）。`;
    },
  });

  const extraDisposers: Array<() => void> = [];

  if (extra.registry !== undefined) {
    const registry = extra.registry;
    const consultPlaybookTool = defineTool<PlayConsultPlaybookArgs, PlayConsultPlaybookToolResult>({
      name: PLAY_CONSULT_PLAYBOOK_TOOL,
      description: '按 sectionId 查指引章节，或按 query 搜游戏只读百科（配方/条件/规则）。',
      parameters: PLAY_CONSULT_PLAYBOOK_PARAMETERS,
      mode: 'read',
      loops: ['main'],
      async execute(
        args: PlayConsultPlaybookArgs,
        exec: ToolExecContext,
      ): Promise<PlayConsultPlaybookToolResult> {
        const rawArgs =
          args !== null && typeof args === 'object' && !Array.isArray(args)
            ? args
            : ({} as PlayConsultPlaybookArgs);
        const rawSection = rawArgs.sectionId;
        const rawQuery = rawArgs.query;
        if (rawSection !== undefined && rawQuery !== undefined) {
          return { ok: false, mode: 'search', query: '', reason: 'bad-args' };
        }
        const hasSection = typeof rawSection === 'string' && rawSection.trim() !== '';
        const hasQuery = typeof rawQuery === 'string' && rawQuery.trim() !== '';
        const active = resolveVerifiedGoalBinding(exec.entityId);
        if (active === null) {
          if (hasSection) {
            return { ok: false, sectionId: rawSection.trim(), reason: 'not-in-world' };
          }
          if (hasQuery) {
            return { ok: false, mode: 'search', query: rawQuery.trim(), reason: 'not-in-world' };
          }
          return { ok: false, mode: 'search', query: '', reason: 'not-in-world' };
        }
        const includeWorldNotes = !isPeerTrigger(exec.trigger, exec.absorbedTriggers);
        if (hasSection) {
          return await consultPlaybookSection({
            broker,
            registry,
            entityId: exec.entityId,
            sectionId: rawSection,
            includeWorldNotes,
            ...(extra.worldNotesStore === undefined ? {} : { worldNotesStore: extra.worldNotesStore }),
          });
        }
        if (hasQuery) {
          return await searchPlaybookWiki({
            broker,
            registry,
            entityId: exec.entityId,
            query: rawQuery,
            includeWorldNotes,
            ...(extra.worldNotesStore === undefined ? {} : { worldNotesStore: extra.worldNotesStore }),
          });
        }
        return { ok: false, mode: 'search', query: '', reason: 'bad-args' };
      },
      render(_args, value) {
        if ('mode' in value) {
          if (!value.ok) {
            const hint =
              value.availableSections !== undefined && value.availableSections.length > 0
                ? `；可改用 sectionId 查阅：${value.availableSections.join(', ')}`
                : '';
            return `未能检索游戏资料（query=${value.query}，原因：${value.reason}${hint}）。`;
          }
          const lines: string[] = [`[游戏百科检索：${value.query}]`];
          if (value.entries.length === 0) {
            lines.push('未找到直接匹配的条目。');
          } else {
            for (const entry of value.entries) {
              const summaryPart = entry.summary !== '' ? `：${entry.summary}` : '';
              lines.push(`- ${entry.title} (${entry.id})${summaryPart}`);
              if (entry.content !== undefined && entry.content !== '') {
                lines.push(entry.content);
              }
              if (entry.relatedSections !== undefined && entry.relatedSections.length > 0) {
                lines.push(`  相关章节：${entry.relatedSections.join('、')}`);
              }
            }
          }
          if (value.note !== undefined && value.note !== '') {
            lines.push(`补充说明：${value.note}`);
          }
          if (value.availableSections !== undefined && value.availableSections.length > 0) {
            lines.push(`可用指引章节：${value.availableSections.join('、')}`);
          }
          if (value.worldNotes !== undefined && value.worldNotes !== '') {
            lines.push(`\n个人世界经验：\n${value.worldNotes}`);
          }
          return clipCodePoints(lines.join('\n'), PLAY_PLAYBOOK_SECTION_MAX_CHARS + 1150);
        }
        if (!value.ok) {
          const hint =
            value.availableSections !== undefined && value.availableSections.length > 0
              ? `；可用章节：${value.availableSections.join(', ')}`
              : '';
          return `未取到指引章节（sectionId=${value.sectionId}，原因：${value.reason}${hint}）。`;
        }
        const parts = [`[${value.title} (${value.sectionId})]\n${value.content}`];
        if (value.relatedSections !== undefined && value.relatedSections.length > 0) {
          parts.push(`相关章节：${value.relatedSections.join('、')}`);
        }
        if (value.worldNotes !== undefined && value.worldNotes !== '') {
          parts.push(`个人世界经验：\n${value.worldNotes}`);
        }
        return parts.join('\n\n');
      },
    });
    extraDisposers.push(ctx.tools.register(consultPlaybookTool));
  }

  if (extra.actionLogs !== undefined) {
    const actionLogs = extra.actionLogs;
    const readActionLogTool = defineTool<PlayReadActionLogArgs, PlayReadActionLogResult>({
      name: PLAY_READ_ACTION_LOG_TOOL,
      description: '回看本场游戏近期语义行动日志，保持言行一致。',
      parameters: PLAY_READ_ACTION_LOG_PARAMETERS,
      mode: 'read',
      loops: ['main'],
      async execute(
        args: PlayReadActionLogArgs,
        exec: ToolExecContext,
      ): Promise<PlayReadActionLogResult> {
        const active = resolveVerifiedGoalBinding(exec.entityId);
        if (active === null) {
          return { ok: false, reason: 'not-in-world' };
        }
        try {
          const res = actionLogs.readByEntity({
            entityId: exec.entityId,
            pluginId: active.pluginId,
            ...(args?.sinceSeq === undefined ? {} : { sinceSeq: args.sinceSeq }),
            ...(args?.limit === undefined ? {} : { limit: args.limit }),
            ...(args?.kind === undefined ? {} : { kind: args.kind }),
          });
          return {
            ok: true,
            latestSeq: res.latestSeq,
            entries: res.entries,
          };
        } catch {
          return { ok: false, reason: 'bad-args' };
        }
      },
      render(_args, value) {
        if (!value.ok) {
          return `未能读取行动日志（原因：${value.reason}）。`;
        }
        if (value.entries.length === 0) {
          return `暂无更多符合条件的行动记录（latestSeq=${String(value.latestSeq)}）。`;
        }
        const lines = value.entries.map((e) => {
          const countText = e.count > 1 ? ` ×${String(e.count)}` : '';
          return `#${String(e.seq)} [${e.kind}/${e.activityName}] ${e.summary}${countText}（${e.outcome}）`;
        });
        lines.push(`latestSeq=${String(value.latestSeq)}`);
        return lines.join('\n');
      },
    });
    extraDisposers.push(ctx.tools.register(readActionLogTool));
  }

  if (extra.worldNotesStore !== undefined && extra.worldNotesStore !== null) {
    const worldNotesStore = extra.worldNotesStore;
    const queryWorldNotesTool = defineTool<PlayWorldNotesQueryArgs, PlayWorldNotesQueryResult>({
      name: PLAY_WORLD_NOTES_QUERY_TOOL,
      description: '按前缀/标签/关键词/置顶检索当前世界个人笔记（Level 1）。',
      parameters: PLAY_WORLD_NOTES_QUERY_PARAMETERS,
      mode: 'read',
      loops: ['main'],
      async execute(
        args: PlayWorldNotesQueryArgs,
        exec: ToolExecContext,
      ): Promise<PlayWorldNotesQueryResult> {
        const active = resolveVerifiedGoalBinding(exec.entityId);
        if (active === null || isPeerTrigger(exec.trigger, exec.absorbedTriggers)) {
          return { ok: false, reason: 'not-in-world' };
        }
        if (args !== undefined && (args === null || typeof args !== 'object' || Array.isArray(args))) {
          return { ok: false, reason: 'bad-args', detail: '参数必须是对象' };
        }
        const safeArgs = args ?? {};
        const filter: PlayWorldNoteQueryFilter = {
          ...(safeArgs.prefix !== undefined ? { prefix: safeArgs.prefix } : {}),
          ...(safeArgs.tag !== undefined ? { tag: safeArgs.tag } : {}),
          ...(safeArgs.query !== undefined ? { query: safeArgs.query } : {}),
          ...(safeArgs.pinnedOnly !== undefined ? { pinnedOnly: safeArgs.pinnedOnly } : {}),
          limit: safeArgs.limit ?? PLAY_WORLD_NOTES_QUERY_DEFAULT_LIMIT,
        };
        try {
          const notes = await worldNotesStore.query(
            exec.entityId,
            active.saveKey,
            active.worldKey,
            filter,
          );
          return { ok: true, count: notes.length, notes };
        } catch (err: unknown) {
          if (err instanceof WorldNotesError) {
            return { ok: false, reason: 'bad-args', detail: err.message };
          }
          return { ok: false, reason: 'bad-args', detail: '世界笔记检索失败' };
        }
      },
      render(_args, value) {
        if (!value.ok) {
          return `未能检索世界笔记（原因：${value.reason}${value.detail !== undefined ? `：${value.detail}` : ''}）。`;
        }
        if (value.notes.length === 0) {
          return '未找到符合条件的当前世界功能笔记。';
        }
        const lines = value.notes.map((note) => {
          const pinBadge = note.pinned === true ? '[置顶] ' : '';
          const tagsBadge =
            note.tags !== undefined && note.tags.length > 0
              ? ` [tags: ${note.tags.join(', ')}]`
              : '';
          return `- ${pinBadge}${note.key}: ${note.value}${tagsBadge} (${note.updatedAt})`;
        });
        const body = clipCodePoints(
          `[世界功能笔记检索结果（共 ${String(value.count)} 条）]\n${lines.join('\n')}`,
          4000 - [...WORLD_NOTE_STALENESS_FOOTER].length,
        );
        return `${body}${WORLD_NOTE_STALENESS_FOOTER}`;
      },
    });

    const getWorldNoteTool = defineTool<PlayWorldNotesGetArgs, PlayWorldNotesGetResult>({
      name: PLAY_WORLD_NOTES_GET_TOOL,
      description: '按精确键名读取当前世界单条笔记详情（Level 2）。',
      parameters: PLAY_WORLD_NOTES_GET_PARAMETERS,
      mode: 'read',
      loops: ['main'],
      async execute(
        args: PlayWorldNotesGetArgs,
        exec: ToolExecContext,
      ): Promise<PlayWorldNotesGetResult> {
        const active = resolveVerifiedGoalBinding(exec.entityId);
        if (active === null || isPeerTrigger(exec.trigger, exec.absorbedTriggers)) {
          return { ok: false, reason: 'not-in-world' };
        }
        if (args === null || typeof args !== 'object' || Array.isArray(args) || typeof args.key !== 'string') {
          return { ok: false, reason: 'bad-args', detail: 'key 必须是非空字符串' };
        }
        try {
          const note = await worldNotesStore.get(
            exec.entityId,
            active.saveKey,
            active.worldKey,
            args.key,
          );
          if (note === null) {
            return { ok: true, found: false, key: args.key };
          }
          return { ok: true, found: true, note };
        } catch (err: unknown) {
          if (err instanceof WorldNotesError) {
            return { ok: false, reason: 'bad-args', detail: err.message };
          }
          return { ok: false, reason: 'bad-args', detail: '世界笔记读取失败' };
        }
      },
      render(_args, value) {
        if (!value.ok) {
          return `未能读取世界笔记（原因：${value.reason}${value.detail !== undefined ? `：${value.detail}` : ''}）。`;
        }
        if (!value.found) {
          return `未找到键为「${value.key}」的当前世界功能笔记。`;
        }
        const note = value.note;
        const pinBadge = note.pinned === true ? '[置顶] ' : '';
        const tagsBadge =
          note.tags !== undefined && note.tags.length > 0
            ? `\ntags: ${note.tags.join(', ')}`
            : '';
        return `${pinBadge}${note.key}: ${note.value}${tagsBadge}\nupdatedAt: ${note.updatedAt}${WORLD_NOTE_STALENESS_FOOTER}`;
      },
    });

    const upsertWorldNoteTool = defineTool<PlayWorldNotesUpsertArgs, PlayWorldNotesUpsertResult>({
      name: PLAY_WORLD_NOTES_UPSERT_TOOL,
      description: '记录或更新当前世界功能笔记（核心据点可设 pinned=true）；失效务必删除或覆写。',
      parameters: PLAY_WORLD_NOTES_UPSERT_PARAMETERS,
      mode: 'write',
      loops: ['main'],
      async execute(
        args: PlayWorldNotesUpsertArgs,
        exec: ToolExecContext,
      ): Promise<PlayWorldNotesUpsertResult> {
        const active = resolveVerifiedGoalBinding(exec.entityId);
        if (active === null || isPeerTrigger(exec.trigger, exec.absorbedTriggers)) {
          return { ok: false, reason: 'not-in-world' };
        }
        if (
          args === null ||
          typeof args !== 'object' ||
          Array.isArray(args) ||
          typeof args.key !== 'string' ||
          typeof args.value !== 'string'
        ) {
          return { ok: false, reason: 'bad-args', detail: 'key 与 value 必须是非空字符串' };
        }
        if (hasReservedWorldNotePrefixForUpsert(args.key)) {
          return {
            ok: false,
            reason: 'reserved-namespace',
            detail: '前缀 regions/、containers/ 与 shelters/*/temp_shelter_* 由环境感知自动维护，禁止手动写入或覆盖',
          };
        }
        try {
          const note = await worldNotesStore.upsert(
            exec.entityId,
            active.saveKey,
            active.worldKey,
            args.key,
            args.value,
            {
              ...(args.pinned === undefined ? {} : { pinned: args.pinned }),
              ...(args.tags === undefined ? {} : { tags: args.tags }),
            },
          );
          return { ok: true, note };
        } catch (err: unknown) {
          if (err instanceof WorldNotesError) {
            return { ok: false, reason: 'bad-args', detail: err.message };
          }
          return { ok: false, reason: 'bad-args', detail: '世界笔记写入失败' };
        }
      },
      render(_args, value) {
        if (!value.ok) {
          return `未能写入世界笔记（原因：${value.reason}${value.detail !== undefined ? `：${value.detail}` : ''}）。`;
        }
        const pinBadge = value.note.pinned === true ? '[置顶] ' : '';
        return `已记录当前世界功能笔记 ${pinBadge}${value.note.key}: ${value.note.value}`;
      },
    });

    const deleteWorldNoteTool = defineTool<PlayWorldNotesDeleteArgs, PlayWorldNotesDeleteResult>({
      name: PLAY_WORLD_NOTES_DELETE_TOOL,
      description: '按完整键名删除过时世界笔记，防后续决策误导。',
      parameters: PLAY_WORLD_NOTES_DELETE_PARAMETERS,
      mode: 'write',
      loops: ['main'],
      async execute(
        args: PlayWorldNotesDeleteArgs,
        exec: ToolExecContext,
      ): Promise<PlayWorldNotesDeleteResult> {
        const active = resolveVerifiedGoalBinding(exec.entityId);
        if (active === null || isPeerTrigger(exec.trigger, exec.absorbedTriggers)) {
          return { ok: false, reason: 'not-in-world' };
        }
        if (args === null || typeof args !== 'object' || Array.isArray(args) || typeof args.key !== 'string') {
          return { ok: false, reason: 'bad-args', detail: 'key 必须是非空字符串' };
        }
        if (hasReservedWorldNotePrefixForDelete(args.key)) {
          return {
            ok: false,
            reason: 'reserved-namespace',
            detail: '前缀 regions/ 与 containers/ 由环境感知自动维护，禁止手动删除',
          };
        }
        try {
          const deleted = await worldNotesStore.remove(
            exec.entityId,
            active.saveKey,
            active.worldKey,
            args.key,
          );
          return { ok: true, deleted, key: args.key };
        } catch (err: unknown) {
          if (err instanceof WorldNotesError) {
            return { ok: false, reason: 'bad-args', detail: err.message };
          }
          return { ok: false, reason: 'bad-args', detail: '世界笔记删除失败' };
        }
      },
      render(_args, value) {
        if (!value.ok) {
          return `未能删除世界笔记（原因：${value.reason}${value.detail !== undefined ? `：${value.detail}` : ''}）。`;
        }
        return value.deleted
          ? `已遗忘并删除当前世界功能笔记「${value.key}」。`
          : `当前世界功能笔记中本就无「${value.key}」（无需重复删除）。`;
      },
    });

    extraDisposers.push(ctx.tools.register(queryWorldNotesTool));
    extraDisposers.push(ctx.tools.register(getWorldNoteTool));
    extraDisposers.push(ctx.tools.register(upsertWorldNoteTool));
    extraDisposers.push(ctx.tools.register(deleteWorldNoteTool));
  }

  if (extra.goals !== undefined) {
    const goals = extra.goals;
    const setGoalTool = defineTool<PlaySetGoalArgs, PlaySetGoalResult>({
      name: PLAY_SET_GOAL_TOOL,
      description:
        '设/换目标（<=4步）或 pushAsSubgoal=true 压前置子目标（不覆未完成 player 目标；缺料先查 play_consult_playbook）。',
      parameters: PLAY_SET_GOAL_PARAMETERS,
      mode: 'write',
      loops: ['main'],
      async execute(args: PlaySetGoalArgs, exec: ToolExecContext): Promise<PlaySetGoalResult> {
        const active = resolveVerifiedGoalBinding(exec.entityId);
        if (active === null) {
          return { ok: false, reason: 'not-in-world' };
        }
        if (args === null || typeof args !== 'object' || Array.isArray(args)) {
          return { ok: false, reason: 'bad-args', detail: '参数必须是对象' };
        }
        const source: PlayGoalSource = args.source ?? 'self';
        if (
          source === 'player' &&
          !canClaimPlayerGoalSource(exec, active.pluginId, extra.isPlayerTrigger)
        ) {
          return {
            ok: false,
            reason: 'player-source-not-allowed',
            detail: '非玩家触发回合不允许伪造 source=player 目标',
            currentGoal: goals.read(exec.entityId, active.pluginId),
          };
        }
        try {
          const outcome = goals.setGoal({
            entityId: exec.entityId,
            pluginId: active.pluginId,
            bodyId: active.bodyId,
            title: args.title,
            source,
            ...(args.goalId === undefined ? {} : { goalId: args.goalId }),
            ...(args.steps === undefined ? {} : { steps: args.steps }),
            ...(args.blocker === undefined ? {} : { blocker: args.blocker }),
            ...(args.pushAsSubgoal === undefined ? {} : { pushAsSubgoal: args.pushAsSubgoal }),
            ...(args.resumeReason === undefined ? {} : { resumeReason: args.resumeReason }),
            ...(args.reason === undefined ? {} : { reason: args.reason }),
          });
          if (!outcome.ok) {
            return {
              ok: false,
              reason: outcome.reason,
              currentGoal: outcome.currentGoal,
            };
          }
          if (args.deepThink === true) {
            extra.onDeepThinkRequested?.(exec.entityId, exec.turnId);
          }
          return {
            ok: true,
            goal: outcome.goal,
            ...(outcome.archivedStaleGoal !== undefined
              ? { archivedStaleGoal: outcome.archivedStaleGoal }
              : {}),
          };
        } catch (err: unknown) {
          if (err instanceof PlayGoalError) {
            return { ok: false, reason: 'bad-args', detail: err.message };
          }
          return { ok: false, reason: 'bad-args', detail: '目标参数非法' };
        }
      },
      render(_args, value) {
        if (value.ok) {
          const archiveNote =
            value.archivedStaleGoal !== undefined
              ? `（已归档陈旧目标「${value.archivedStaleGoal.title}」，原因：${value.archivedStaleGoal.reason}）`
              : '';
          const stackCount = value.goal.parentStack?.length ?? 0;
          if (stackCount > 0) {
            const topParent = value.goal.parentStack![stackCount - 1]!;
            return `已压入子目标（暂存上层目标「${topParent.title}」）并激活${formatGoalRenderSummary(value.goal)}${archiveNote}`;
          }
          return `已设定${formatGoalRenderSummary(value.goal)}${archiveNote}`;
        }
        if (value.reason === 'player-goal-active') {
          const curTitle = value.currentGoal?.title ?? '玩家当前目标';
          return `未能设定目标（player-goal-active）：当前玩家指令目标「${curTitle}」尚未完成或取消，自主目标不可将其覆盖（如需补前置条件请传 pushAsSubgoal=true）。`;
        }
        if (value.reason === 'no-parent-goal') {
          return '未能压入子目标（no-parent-goal）：当前没有未完成的上层目标可供挂起，请直接省略 pushAsSubgoal 设立新目标。';
        }
        if (value.reason === 'goal-stack-full') {
          return '未能压入子目标（goal-stack-full）：当前目标栈已达深度上限，请先推进并完成当前子目标。';
        }
        if (value.reason === 'player-source-not-allowed') {
          return `未能设定目标（player-source-not-allowed）：${value.detail ?? '当前回合不可声明 player 来源'}`;
        }
        return `未能设定目标（${value.reason}${value.detail !== undefined ? `：${value.detail}` : ''}）。`;
      },
    });

    const updateGoalTool = defineTool<PlayUpdateGoalArgs, PlayUpdateGoalResult>({
      name: PLAY_UPDATE_GOAL_TOOL,
      description: '更新目标步骤/阻塞或清理弹栈（子目标全 done 自动退栈；仅外部硬障碍标 blocked）。',
      parameters: PLAY_UPDATE_GOAL_PARAMETERS,
      mode: 'write',
      loops: ['main'],
      async execute(args: PlayUpdateGoalArgs, exec: ToolExecContext): Promise<PlayUpdateGoalResult> {
        const active = resolveVerifiedGoalBinding(exec.entityId);
        if (active === null) {
          return { ok: false, reason: 'not-in-world' };
        }
        if (args === null || typeof args !== 'object' || Array.isArray(args)) {
          return { ok: false, reason: 'bad-args', detail: '参数必须是对象' };
        }
        const source: PlayGoalSource = args.source ?? 'self';
        const wantsStepOrBlocker =
          args.stepId !== undefined ||
          args.status !== undefined ||
          args.stepUpdates !== undefined ||
          args.blocker !== undefined;
        const wantsClear = args.clear === true;
        const popSubgoal = args.popSubgoal === true;

        if (!wantsStepOrBlocker && !wantsClear) {
          return { ok: false, reason: 'bad-args', detail: '至少需要提供步骤更新、blocker 或 clear: true' };
        }
        if (popSubgoal && !wantsClear) {
          return { ok: false, reason: 'bad-args', detail: 'popSubgoal 必须与 clear: true 配合使用' };
        }

        if (
          wantsClear &&
          source === 'player' &&
          !canClaimPlayerGoalSource(exec, active.pluginId, extra.isPlayerTrigger)
        ) {
          return {
            ok: false,
            reason: 'player-source-not-allowed',
            detail: '非玩家触发回合不允许以 source=player 清理目标',
            currentGoal: goals.read(exec.entityId, active.pluginId),
          };
        }

        try {
          let skipStepUpdateForStaleClear = false;
          if (wantsClear) {
            const current = goals.read(exec.entityId, active.pluginId);
            if (current === null) {
              return { ok: false, reason: 'no-goal', currentGoal: null };
            }
            if (args.goalId !== undefined && current.goalId !== args.goalId) {
              return { ok: false, reason: 'goal-id-mismatch', currentGoal: current };
            }
            if (popSubgoal && (current.parentStack === undefined || current.parentStack.length === 0)) {
              return { ok: false, reason: 'no-parent-goal', currentGoal: current };
            }
            const nowMs = now();
            const currentStale = goals.isStale(current, nowMs);
            if (wantsStepOrBlocker && source === 'self') {
              const patchedStatuses = new Map<string, PlayGoalStepStatus>();
              let validPatchShape = true;
              if (args.stepId !== undefined && args.status !== undefined) {
                patchedStatuses.set(args.stepId, args.status);
              } else if (args.stepId !== undefined || args.status !== undefined) {
                validPatchShape = false;
              }
              if (Array.isArray(args.stepUpdates)) {
                for (const patch of args.stepUpdates) {
                  if (
                    patch === null ||
                    typeof patch !== 'object' ||
                    typeof patch.id !== 'string' ||
                    typeof patch.status !== 'string' ||
                    patchedStatuses.has(patch.id)
                  ) {
                    validPatchShape = false;
                    break;
                  }
                  patchedStatuses.set(patch.id, patch.status);
                }
              }
              const stepIds = new Set(current.steps.map((s) => s.id));
              const allStepsExist = [...patchedStatuses.keys()].every((id) => stepIds.has(id));
              const wouldAllBeDone =
                current.steps.length > 0 &&
                current.steps.every((s) => (patchedStatuses.get(s.id) ?? s.status) === 'done');

              const hasFreshPlayerParent = goals.hasFreshPlayerGoalInStack(
                { ...current, source: 'self' },
                nowMs,
              );
              const canMutateAndClearSelf = popSubgoal
                ? !isActivePlayerGoal(current) || currentStale
                : current.source === 'player'
                  ? currentStale && !hasFreshPlayerParent
                  : !goals.hasFreshPlayerGoalInStack(current, nowMs);
              if (!canMutateAndClearSelf) {
                if (validPatchShape && allStepsExist && !wouldAllBeDone) {
                  return {
                    ok: false,
                    reason: 'player-goal-active',
                    currentGoal: current,
                  };
                }
              } else if (currentStale && validPatchShape && allStepsExist && !wouldAllBeDone) {
                // 陈旧目标即将被 clearGoal 归档清理时，防止前置 updateGoalStep 清 blocker 或设 in_progress
                // 意外刷新 lastProgressAtMs 导致后续 clearGoal 误拒并留下半截脏状态。
                const stepMadeProgress = [...patchedStatuses.entries()].some(([id, nextStatus]) => {
                  const prevStatus = current.steps.find((s) => s.id === id)?.status;
                  return (
                    prevStatus !== undefined &&
                    nextStatus !== prevStatus &&
                    nextStatus !== 'blocked' &&
                    (nextStatus === 'in_progress' || nextStatus === 'done' || prevStatus === 'blocked')
                  );
                });
                const hasBlockedPatch = [...patchedStatuses.values()].some((s) => s === 'blocked');
                const clearingBlockerWithoutBlocking =
                  args.blocker !== undefined &&
                  current.blocker !== null &&
                  (args.blocker === null || args.blocker.trim() === '') &&
                  !hasBlockedPatch;
                if (stepMadeProgress || clearingBlockerWithoutBlocking) {
                  skipStepUpdateForStaleClear = true;
                }
              }
            }
          }

          if (wantsStepOrBlocker && !skipStepUpdateForStaleClear) {
            const stepOutcome = goals.updateGoalStep({
              entityId: exec.entityId,
              pluginId: active.pluginId,
              bodyId: active.bodyId,
              ...(args.goalId === undefined ? {} : { goalId: args.goalId }),
              ...(args.stepId === undefined ? {} : { stepId: args.stepId }),
              ...(args.status === undefined ? {} : { status: args.status }),
              ...(args.stepUpdates === undefined ? {} : { stepUpdates: args.stepUpdates }),
              ...(args.blocker === undefined ? {} : { blocker: args.blocker }),
            });
            if (!stepOutcome.ok) {
              return {
                ok: false,
                reason: stepOutcome.reason,
                currentGoal: stepOutcome.currentGoal,
              };
            }
            if (!wantsClear || stepOutcome.poppedSubgoal !== undefined) {
              if (args.deepThink === true) {
                extra.onDeepThinkRequested?.(exec.entityId, exec.turnId);
              }
              return {
                ok: true,
                ...(wantsClear ? { cleared: true } : {}),
                goal: stepOutcome.goal,
                ...(stepOutcome.poppedSubgoal !== undefined
                  ? { poppedSubgoal: stepOutcome.poppedSubgoal }
                  : {}),
              };
            }
          }

          const clearOutcome = goals.clearGoal({
            entityId: exec.entityId,
            pluginId: active.pluginId,
            bodyId: active.bodyId,
            source,
            ...(args.goalId === undefined ? {} : { goalId: args.goalId }),
            ...(args.popSubgoal === undefined ? {} : { popSubgoal: args.popSubgoal }),
            ...(args.reason === undefined ? {} : { reason: args.reason }),
          });
          if (!clearOutcome.ok) {
            return {
              ok: false,
              reason: clearOutcome.reason,
              currentGoal: clearOutcome.currentGoal,
            };
          }
          if (args.deepThink === true) {
            extra.onDeepThinkRequested?.(exec.entityId, exec.turnId);
          }
          return {
            ok: true,
            cleared: true,
            goal: clearOutcome.restoredGoal ?? null,
            ...(clearOutcome.archivedStaleGoal !== undefined
              ? { archivedStaleGoal: clearOutcome.archivedStaleGoal }
              : {}),
          };
        } catch (err: unknown) {
          if (err instanceof PlayGoalError) {
            return { ok: false, reason: 'bad-args', detail: err.message };
          }
          return { ok: false, reason: 'bad-args', detail: '目标更新参数非法' };
        }
      },
      render(_args, value) {
        if (value.ok) {
          const archiveNote =
            value.archivedStaleGoal !== undefined
              ? `（已归档陈旧目标「${value.archivedStaleGoal.title}」，原因：${value.archivedStaleGoal.reason}）`
              : '';
          if (value.poppedSubgoal !== undefined && value.goal !== null) {
            return `子目标「${value.poppedSubgoal.title}」已全部完成，已自动弹栈回到上层${formatGoalRenderSummary(value.goal)}`;
          }
          if (value.cleared) {
            if (value.goal !== null) {
              return `已关闭当前子目标并弹栈恢复上层${formatGoalRenderSummary(value.goal)}${archiveNote}`;
            }
            return value.archivedStaleGoal !== undefined
              ? `已归档并清理陈旧游玩目标「${value.archivedStaleGoal.title}」（原因：${value.archivedStaleGoal.reason}）。`
              : '已清理当前游玩目标。';
          }
          if (value.goal === null) {
            return '已清理当前游玩目标。';
          }
          return `已更新${formatGoalRenderSummary(value.goal)}`;
        }
        if (value.reason === 'player-goal-active') {
          const curTitle = value.currentGoal?.title ?? '玩家当前目标';
          return `未能清理目标（player-goal-active）：当前玩家指令目标「${curTitle}」尚未完成，不可由自主流程清除。`;
        }
        if (value.reason === 'no-parent-goal') {
          return '未能弹出子目标（no-parent-goal）：当前已在顶层目标，无上层目标可退回；如需彻底清除请省略 popSubgoal。';
        }
        if (value.reason === 'player-source-not-allowed') {
          return `未能更新目标（player-source-not-allowed）：${value.detail ?? '当前回合不可声明 player 来源'}`;
        }
        return `未能更新目标（${value.reason}${value.detail !== undefined ? `：${value.detail}` : ''}）。`;
      },
    });

    extraDisposers.push(ctx.tools.register(setGoalTool));
    extraDisposers.push(ctx.tools.register(updateGoalTool));
  }

  if (extra.worldBoardStore !== undefined && extra.worldBoardStore !== null) {
    const boardStore = extra.worldBoardStore;
    const PLAY_WORLD_BOARD_PARAMETERS: JsonSchema = {
      type: 'object',
      properties: {
        op: {
          type: 'string',
          enum: [
            'list',
            'add',
            'claim',
            'unclaim',
            'complete',
            'remove',
            'milestone_add',
            'milestone_done',
            'milestone_remove',
          ],
          description:
            '操作：list 查看完整清单 | add 新增 | claim 认领 | unclaim 释放 | complete 完成 | remove 删除 | milestone_add 添加里程碑 | milestone_done 完成里程碑 | milestone_remove 删除里程碑。',
        },
        id: {
          type: 'string',
          minLength: 1,
          maxLength: 24,
          description: '条目 ID（claim/unclaim/complete/remove 及 milestone_* 必填）。',
        },
        title: {
          type: 'string',
          minLength: 1,
          maxLength: WORLD_BOARD_TITLE_MAX_CHARS,
          description: '标题（add 必填，1–80 字）。',
        },
        note: {
          type: 'string',
          maxLength: WORLD_BOARD_NOTE_MAX_CHARS,
          description: '可选备注/坐标（<= 200 字）。',
        },
        kind: {
          type: 'string',
          enum: ['wish', 'project'],
          description: '条目类型：wish 普通心愿（默认）| project 远期企划（静默留底，闲时按里程碑轻声提示）。',
        },
        milestones: {
          type: 'array',
          items: {
            type: 'string',
            minLength: 1,
            maxLength: WORLD_BOARD_MILESTONE_MAX_CHARS,
          },
          description: `add 远期企划时的初始前置里程碑列表（数量不限，每条 <= ${String(WORLD_BOARD_MILESTONE_MAX_CHARS)} 字）。`,
        },
        milestoneId: {
          type: 'string',
          minLength: 1,
          maxLength: 16,
          description: '里程碑 ID，如 m1（milestone_done/milestone_remove 必填）。',
        },
        milestoneLabel: {
          type: 'string',
          minLength: 1,
          maxLength: WORLD_BOARD_MILESTONE_MAX_CHARS,
          description: `新里程碑描述（milestone_add 必填，<= ${String(WORLD_BOARD_MILESTONE_MAX_CHARS)} 字）。`,
        },
        source: {
          type: 'string',
          enum: ['player', 'companion'],
          description: '来源标记（player / companion，默认自动判定）。',
        },
        claim: {
          type: 'boolean',
          description: 'add 时顺手认领（默认 false）。',
        },
      },
      required: ['op'],
      additionalProperties: false,
    };

    const worldBoardTool = defineTool<PlayWorldBoardArgs, PlayWorldBoardResult>({
      name: PLAY_WORLD_BOARD_TOOL,
      description:
        '读写同世界共享心愿板与远期企划（list/add/claim/unclaim/complete/remove 及 milestone_add/milestone_done/milestone_remove）。',
      parameters: PLAY_WORLD_BOARD_PARAMETERS,
      mode: 'write',
      loops: ['main'],
      async execute(args: PlayWorldBoardArgs, exec: ToolExecContext): Promise<PlayWorldBoardResult> {
        const active = resolveVerifiedGoalBinding(exec.entityId);
        if (active === null) {
          return { ok: false, reason: 'not-in-world' };
        }
        if (args === null || typeof args !== 'object' || Array.isArray(args)) {
          return { ok: false, reason: 'bad-args', detail: '参数必须是对象' };
        }
        const op = args.op;
        const scopeDisplay =
          (exec as { readonly scope?: { readonly config?: { readonly displayName?: unknown } } })
            .scope?.config?.displayName;
        const displayRaw =
          (typeof scopeDisplay === 'string' && scopeDisplay.trim() !== ''
            ? scopeDisplay.trim()
            : extra.entityDisplayName?.(exec.entityId)?.trim()) || exec.entityId;

        if (op === 'list') {
          const items = await boardStore.list(active.pluginId, active.worldKey);
          return {
            ok: true,
            op: 'list',
            items,
            renderedSummary:
              boardStore.renderFullListSummary(active.pluginId, active.worldKey) ??
              '当前世界心愿板为空，可用 op="add" 记下日常心愿或 kind="project" 的远期企划。',
          };
        }

        if (op === 'add') {
          const title = typeof args.title === 'string' ? args.title : '';
          const inferredSource: WorldBoardItemSource =
            args.source === 'player' || args.source === 'companion'
              ? args.source
              : canClaimPlayerGoalSource(exec, active.pluginId, extra.isPlayerTrigger)
                ? 'player'
                : 'companion';
          const kind: WorldBoardItemKind | undefined =
            args.kind === 'wish' || args.kind === 'project' ? args.kind : undefined;
          const milestones = Array.isArray(args.milestones)
            ? args.milestones.filter((m): m is string => typeof m === 'string')
            : undefined;
          const res = await boardStore.add(active.pluginId, active.worldKey, {
            title,
            ...(typeof args.note === 'string' ? { note: args.note } : {}),
            ...(kind !== undefined ? { kind } : {}),
            ...(milestones !== undefined ? { milestones } : {}),
            source: inferredSource,
            entityId: exec.entityId,
            entityName: displayRaw,
            ...(args.claim === true ? { claim: true } : {}),
          });
          if (!res.ok) return { ok: false, reason: res.reason, detail: res.detail };
          return {
            ok: true,
            op: 'add',
            item: res.item,
            ...(res.deduplicated ? { deduplicated: true } : {}),
            renderedSummary:
              boardStore.renderFullListSummary(active.pluginId, active.worldKey) ??
              `已登记 #${res.item.id} ${res.item.title}`,
          };
        }

        if (op === 'claim') {
          const res = await boardStore.claim(active.pluginId, active.worldKey, {
            id: typeof args.id === 'string' ? args.id : '',
            entityId: exec.entityId,
            entityName: displayRaw,
            ...(typeof args.note === 'string' ? { note: args.note } : {}),
          });
          if (!res.ok) return { ok: false, reason: res.reason, detail: res.detail };
          return {
            ok: true,
            op: 'claim',
            item: res.item,
            renderedSummary:
              boardStore.renderFullListSummary(active.pluginId, active.worldKey) ??
              `已认领 #${res.item.id} ${res.item.title}`,
          };
        }

        if (op === 'unclaim') {
          const res = await boardStore.unclaim(active.pluginId, active.worldKey, {
            id: typeof args.id === 'string' ? args.id : '',
            ...(typeof args.note === 'string' ? { note: args.note } : {}),
          });
          if (!res.ok) return { ok: false, reason: res.reason, detail: res.detail };
          return {
            ok: true,
            op: 'unclaim',
            item: res.item,
            renderedSummary:
              boardStore.renderFullListSummary(active.pluginId, active.worldKey) ??
              `已释放 #${res.item.id} ${res.item.title}`,
          };
        }

        if (op === 'complete') {
          const res = await boardStore.complete(active.pluginId, active.worldKey, {
            id: typeof args.id === 'string' ? args.id : '',
            entityId: exec.entityId,
            entityName: displayRaw,
            ...(typeof args.note === 'string' ? { note: args.note } : {}),
          });
          if (!res.ok) return { ok: false, reason: res.reason, detail: res.detail };
          return {
            ok: true,
            op: 'complete',
            item: res.item,
            renderedSummary:
              boardStore.renderFullListSummary(active.pluginId, active.worldKey) ??
              `已完成 #${res.item.id} ${res.item.title}`,
          };
        }

        if (op === 'remove') {
          const res = await boardStore.remove(active.pluginId, active.worldKey, {
            id: typeof args.id === 'string' ? args.id : '',
          });
          if (!res.ok) return { ok: false, reason: res.reason, detail: res.detail };
          return {
            ok: true,
            op: 'remove',
            item: res.item,
            renderedSummary:
              boardStore.renderFullListSummary(active.pluginId, active.worldKey) ??
              `已移除 #${res.item.id} ${res.item.title}`,
          };
        }

        if (op === 'milestone_add') {
          const res = await boardStore.addMilestone(active.pluginId, active.worldKey, {
            id: typeof args.id === 'string' ? args.id : '',
            label: typeof args.milestoneLabel === 'string' ? args.milestoneLabel : '',
          });
          if (!res.ok) return { ok: false, reason: res.reason, detail: res.detail };
          return {
            ok: true,
            op: 'milestone_add',
            item: res.item,
            renderedSummary:
              boardStore.renderFullListSummary(active.pluginId, active.worldKey) ??
              `已为 #${res.item.id} 添加里程碑`,
          };
        }

        if (op === 'milestone_done') {
          const res = await boardStore.completeMilestone(active.pluginId, active.worldKey, {
            id: typeof args.id === 'string' ? args.id : '',
            milestoneId: typeof args.milestoneId === 'string' ? args.milestoneId : '',
            entityName: displayRaw,
          });
          if (!res.ok) return { ok: false, reason: res.reason, detail: res.detail };
          return {
            ok: true,
            op: 'milestone_done',
            item: res.item,
            ...(res.allMilestonesDone !== undefined
              ? { allMilestonesDone: res.allMilestonesDone }
              : {}),
            renderedSummary:
              boardStore.renderFullListSummary(active.pluginId, active.worldKey) ??
              `已完成 #${res.item.id} 的里程碑`,
          };
        }

        if (op === 'milestone_remove') {
          const res = await boardStore.removeMilestone(active.pluginId, active.worldKey, {
            id: typeof args.id === 'string' ? args.id : '',
            milestoneId: typeof args.milestoneId === 'string' ? args.milestoneId : '',
          });
          if (!res.ok) return { ok: false, reason: res.reason, detail: res.detail };
          return {
            ok: true,
            op: 'milestone_remove',
            item: res.item,
            renderedSummary:
              boardStore.renderFullListSummary(active.pluginId, active.worldKey) ??
              `已移除 #${res.item.id} 的里程碑`,
          };
        }

        return { ok: false, reason: 'bad-args', detail: `未知 op: ${String(op)}` };
      },
    });
    extraDisposers.push(ctx.tools.register(worldBoardTool));
  }

  const disposeJoin = ctx.tools.register(joinWorldTool);
  const disposeLeave = ctx.tools.register(leaveWorldTool);
  const disposeRestrict = ctx.tools.restrict(
    async (tool: ToolMetadata, restrictCtx: ToolRestrictContext): Promise<boolean> => {
      if (
        tool.name !== PLAY_JOIN_WORLD_TOOL &&
        tool.name !== PLAY_LEAVE_WORLD_TOOL &&
        tool.name !== PLAY_CONSULT_PLAYBOOK_TOOL &&
        tool.name !== PLAY_READ_ACTION_LOG_TOOL &&
        tool.name !== PLAY_SET_GOAL_TOOL &&
        tool.name !== PLAY_UPDATE_GOAL_TOOL &&
        tool.name !== PLAY_WORLD_NOTES_QUERY_TOOL &&
        tool.name !== PLAY_WORLD_NOTES_GET_TOOL &&
        tool.name !== PLAY_WORLD_NOTES_UPSERT_TOOL &&
        tool.name !== PLAY_WORLD_NOTES_DELETE_TOOL &&
        tool.name !== PLAY_WORLD_BOARD_TOOL
      ) {
        return true;
      }

      if (
        restrictCtx.trigger.meta['channel'] === 'group' &&
        tool.name !== PLAY_LEAVE_WORLD_TOOL
      ) {
        return false;
      }

      const entityId = restrictCtx.scope.entityId;

      if (tool.name === PLAY_READ_ACTION_LOG_TOOL) {
        return resolveVerifiedGoalBinding(entityId) !== null;
      }

      if (tool.name === PLAY_SET_GOAL_TOOL || tool.name === PLAY_UPDATE_GOAL_TOOL) {
        return resolveVerifiedGoalBinding(entityId) !== null;
      }

      if (
        tool.name === PLAY_WORLD_NOTES_QUERY_TOOL ||
        tool.name === PLAY_WORLD_NOTES_GET_TOOL ||
        tool.name === PLAY_WORLD_NOTES_UPSERT_TOOL ||
        tool.name === PLAY_WORLD_NOTES_DELETE_TOOL ||
        tool.name === PLAY_WORLD_BOARD_TOOL
      ) {
        return (
          resolveVerifiedGoalBinding(entityId) !== null &&
          !isPeerTrigger(restrictCtx.trigger)
        );
      }

      if (tool.name === PLAY_CONSULT_PLAYBOOK_TOOL) {
        return (
          resolveVerifiedGoalBinding(entityId) !== null &&
          extra.registry !== undefined &&
          resolveActivePlaybook(broker, extra.registry, entityId) !== null
        );
      }

      let situation: PlaySituation;
      try {
        situation = await broker.situationOf(entityId);
      } catch {
        return false;
      }

      if (tool.name === PLAY_JOIN_WORLD_TOOL) {
        return situation.offers.some((offer) => offer.joinable);
      }

      return situation.current !== null;
    },
  );

  let disposed = false;
  return (): void => {
    if (disposed) return;
    disposed = true;
    disposeRestrict();
    for (const dispose of extraDisposers.reverse()) {
      dispose();
    }
    disposeLeave();
    disposeJoin();
  };
}
