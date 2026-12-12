/**
 * @wisp/plugin-memory — Built-in dual-track memory Cordis plugin (D8).
 *
 * Track 1 (automatic pre-turn injection via `prompt/assemble`):
 *   - Reads recent chat turns (`kinds: ['chat']`) into `state.recentTurns` unless
 *     already populated or opted out by a background loop.
 *   - When `scope.config.flags.memory === 'full'` (strictly skipped under `'window-only'`
 *     to preserve the S5 / V4 invariant), recalls profile / recent episodes / matched
 *     memories (with graceful fallback to `search`) and appends formatted snippets into
 *     `state.memorySnippets`.
 *   - Registers a concise static `memory-tools` prompt section (`order: 20`, `loops: 'all'`).
 *
 * Track 2 (active memory tools via `ctx.tools.register`):
 *   - `remember_fact` (`mode: 'write'`, `loops: 'all'`): writes a fact with authoritative
 *     provenance derived exclusively from `exec.trigger` and `exec.entityId`.
 *   - `recall_memory` (`mode: 'read'`, `loops: 'all'`): actively queries `exec.memory.recall`
 *     (falling back cleanly to `exec.memory.search`) and returns structured memory results.
 *
 * Standard Cordis plugin export (`name`, `inject`, `apply`, and default export) with
 * zero internal kernel dependencies so it runs identically as built-in or external.
 */

import { randomUUID } from 'node:crypto';

import type { Context } from '@deepseek-ai/cordis';
import {
  defineTool,
  type JsonSchema,
  type MatchedMemoryItemView,
  type MemoryEpisodeView,
  type MemoryFactView,
  type MemoryHandleView,
  type MemoryProfileItemView,
  type MemoryRecallResultView,
  type MemoryTrustKind,
  type MemoryTurnView,
  type PromptAssemblyState,
  type ToolExecContext,
  type TriggerEnvelope,
  type TriggerSourceKind,
} from '@wisp/plugin-api';

export const name = 'wisp-plugin-memory';
export const inject = ['prompts', 'tools'] as const;

export interface MemoryPluginConfig {
  /** Recent chat turn window size injected on `prompt/assemble` (default 20, range 1–100). */
  readonly recentLimit?: number;
  /** Max matched facts requested from `recall` on `prompt/assemble` (default 8, range 0–50). */
  readonly maxFacts?: number;
  /** Max matched episodes requested from `recall` on `prompt/assemble` (default 4, range 0–20). */
  readonly maxEpisodes?: number;
  /** Max profile items requested from `recall` on `prompt/assemble` (default 8, range 0–64). */
  readonly maxProfileItems?: number;
  /** Fallback fact limit for `search` when `recall` returns empty (default 8, range 1–100). */
  readonly searchFallbackLimit?: number;
  /** Static prompt section order for `memory-tools` (default 20). */
  readonly promptSectionOrder?: number;
}

export interface RememberFactArgs {
  readonly content: string;
}

export interface RememberFactResult {
  readonly ok: true;
  readonly factId: string;
  readonly content: string;
  readonly sourceEventId: string;
  readonly sourceActorId: string;
  readonly trustKind: MemoryTrustKind;
  readonly createdAtMs: number;
}

export interface RecallMemoryArgs {
  readonly query: string;
  readonly limit?: number;
}

export type RecallMemoryResult = MemoryRecallResultView;

const DEFAULT_RECENT_LIMIT = 20;
const DEFAULT_RECENT_EXTERNAL_LIMIT = 16;
const DEFAULT_MAX_FACTS = 8;
const DEFAULT_MAX_EPISODES = 4;
const DEFAULT_MAX_PROFILE_ITEMS = 8;
const DEFAULT_SEARCH_FALLBACK_LIMIT = 8;
const DEFAULT_PROMPT_SECTION_ORDER = 20;
const DEFAULT_RECALL_TOOL_LIMIT = 8;
const MAX_RECALL_TOOL_EPISODES = 5;
const MAX_RECALL_QUERY_CODE_POINTS = 1024;
const MAX_SEARCH_QUERY_CODE_POINTS = 512;
const MAX_FACT_CONTENT_CODE_POINTS = 1024;

const MEMORY_TOOLS_PROMPT_SECTION = [
  '## 记忆工具使用说明',
  '- `remember_fact`：当本轮对话或观察中出现值得长期记住的明确事实（如偏好、约定、重要经历或关键信息）时调用，传入用自然语言写成的简洁事实（写给日后的自己看，严禁写入内部工具名、行为/脚本名、错误码或工程调试术语）；不要记录无依据的猜测、重复内容，也不要将临时能力/工具受限、交互范围约束或被动原地等待等瞬时变通规则固化为长期事实。',
  '- `recall_memory`：当需要主动检索与当前话题相关的长期事实、动态画像或历史回忆（且上文尚未提供）时调用，传入简短关键词查询。',
].join('\n');

const REMEMBER_FACT_PARAMETERS: JsonSchema = {
  type: 'object',
  properties: {
    content: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_FACT_CONTENT_CODE_POINTS,
      description: '要长期记住的一条简洁自然语言事实（不可为空白；禁止写入内部工具/脚本名、错误码或工程调试术语，且不得记录临时能力受限或被动等待变通规则）。',
    },
  },
  required: ['content'],
  additionalProperties: false,
};

const RECALL_MEMORY_PARAMETERS: JsonSchema = {
  type: 'object',
  properties: {
    query: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_SEARCH_QUERY_CODE_POINTS,
      description: '用于检索长期记忆的关键词或简短查询语句。',
    },
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: 20,
      description: '最多返回的匹配记忆条数（默认 8，范围 1–20）。',
    },
  },
  required: ['query'],
  additionalProperties: false,
};

/**
 * Authoritatively derive memory trust kind from the kernel-produced TriggerSourceKind.
 * Never trust model-supplied provenance fields.
 * Only direct authenticated UI user input (`ui-user`) maps to `user_statement`;
 * untrusted external/multiplayer inputs stay at `self_observation` to prevent trust escalation.
 */
export function deriveTrustKind(sourceKind: TriggerSourceKind): MemoryTrustKind {
  switch (sourceKind) {
    case 'ui-user':
      return 'user_statement';
    case 'peer':
      return 'peer_statement';
    case 'external':
    case 'observation':
    case 'schedule':
      return 'self_observation';
  }
}

/**
 * Derive authoritative memory trust kind across primary and any absorbed triggers.
 * Mixed-trust turns (e.g. direct UI chat combined with untrusted multiplayer external chat)
 * fail closed to `'self_observation'` to prevent privilege elevation.
 */
export function deriveTurnTrustKind(triggers: readonly TriggerEnvelope[]): MemoryTrustKind {
  if (triggers.length === 0) return 'self_observation';
  const firstKind = deriveTrustKind(triggers[0]!.sourceKind);
  for (let i = 1; i < triggers.length; i += 1) {
    if (deriveTrustKind(triggers[i]!.sourceKind) !== firstKind) {
      return 'self_observation';
    }
  }
  return firstKind;
}

function clampInt(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const rounded = Math.trunc(value);
  if (rounded < min) return min;
  if (rounded > max) return max;
  return rounded;
}

function clipCodePoints(text: string, maxCodePoints: number): string {
  const chars = [...text];
  return chars.length <= maxCodePoints ? text : chars.slice(0, maxCodePoints).join('');
}

function shouldPopulateRecentChat(state: PromptAssemblyState): boolean {
  if (state.recentTurns.length > 0) return false;
  if (state.trigger.meta['includeRecentChat'] === false) return false;
  if (state.includeRecentChat === false) return false;
  return true;
}

function hasUiOrPeerTrigger(state: PromptAssemblyState): boolean {
  if (state.trigger.sourceKind === 'ui-user' || state.trigger.sourceKind === 'peer') {
    return true;
  }
  return (state.absorbedTriggers ?? []).some(
    (t) => t.sourceKind === 'ui-user' || t.sourceKind === 'peer',
  );
}

function shouldPopulateRecentExternalDialogue(state: PromptAssemblyState): boolean {
  if ((state.recentExternalTurns?.length ?? 0) > 0) return false;
  if (hasUiOrPeerTrigger(state)) return false;
  if (state.includeRecentExternalDialogue === false) return false;
  return (
    state.includeRecentExternalDialogue === true ||
    state.trigger.meta['includeRecentPlayDialogue'] === true
  );
}

function profileCategoryLabel(category: string): string {
  switch (category) {
    case 'preference':
      return '偏好';
    case 'play_style':
      return '游玩风格';
    case 'schedule':
      return '作息';
    case 'taboo':
      return '雷点';
    case 'relationship':
      return '关系';
    default:
      return category;
  }
}

function trustKindLabel(trustKind: string): string {
  switch (trustKind) {
    case 'user_statement':
      return '用户说过';
    case 'self_observation':
      return '自身观察';
    case 'peer_statement':
      return '同伴说过';
    default:
      return '记录';
  }
}

function formatRelativeTime(createdAtMs: number, nowMs: number): string {
  const diffMs = Math.max(0, nowMs - createdAtMs);
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 60) return `${Math.max(1, mins)}分钟前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}小时前`;
  const days = Math.floor(hours / 24);
  return `${days}天前`;
}

function formatProfileSnippet(item: MemoryProfileItemView): string {
  return `[画像/${profileCategoryLabel(item.category)}] ${item.valueText}`;
}

function formatEpisodeSnippet(
  episode: MemoryEpisodeView,
  nowMs: number,
  isMatched: boolean,
): string {
  const rel = formatRelativeTime(episode.createdAtMs, nowMs);
  const tag = isMatched ? `相关回忆 · ${rel}` : `近期经历 · ${rel}`;
  const emotion =
    episode.emotionTag !== null && episode.emotionTag.trim() !== ''
      ? `（${episode.emotionTag.trim()}）`
      : '';
  return `[${tag}] ${episode.summary}${emotion}`;
}

function formatFactSnippet(fact: MemoryFactView): string {
  return `[记忆/${trustKindLabel(fact.trustKind)}] ${fact.content}`;
}

function formatRecallSnippets(result: MemoryRecallResultView, nowMs: number): string[] {
  const snippets: string[] = [];
  // Priority order: profile > recentEpisodes > matchedMemories so tail truncation preserves core context.
  for (const item of result.profile) {
    snippets.push(formatProfileSnippet(item));
  }
  for (const episode of result.recentEpisodes) {
    snippets.push(formatEpisodeSnippet(episode, nowMs, false));
  }
  for (const matched of result.matchedMemories) {
    if (matched.kind === 'fact') {
      snippets.push(formatFactSnippet(matched.fact));
    } else {
      snippets.push(formatEpisodeSnippet(matched.episode, nowMs, true));
    }
  }
  return snippets;
}

async function queryMemoryWithFallback(
  memory: MemoryHandleView,
  options: {
    readonly query: string;
    readonly maxFacts: number;
    readonly maxEpisodes: number;
    readonly maxProfileItems?: number;
    readonly searchFallbackLimit: number;
    readonly rethrowOnTotalFailure: boolean;
  },
): Promise<MemoryRecallResultView> {
  const recallQuery = clipCodePoints(options.query, MAX_RECALL_QUERY_CODE_POINTS);
  const searchQuery = clipCodePoints(options.query.trim(), MAX_SEARCH_QUERY_CODE_POINTS);

  let recallResult: MemoryRecallResultView | null = null;
  let recallError: unknown = null;

  if (typeof memory.recall === 'function') {
    try {
      recallResult = await memory.recall({
        query: recallQuery,
        maxFacts: options.maxFacts,
        maxEpisodes: options.maxEpisodes,
        ...(options.maxProfileItems === undefined
          ? {}
          : { maxProfileItems: options.maxProfileItems }),
      });
    } catch (err: unknown) {
      recallError = err;
    }
  }

  const recallHasMatched =
    recallResult !== null && recallResult.matchedMemories.length > 0;
  const recallHasAny =
    recallResult !== null &&
    (recallResult.profile.length > 0 ||
      recallResult.recentEpisodes.length > 0 ||
      recallResult.matchedMemories.length > 0);

  if (recallResult !== null && recallHasMatched) {
    return recallResult;
  }

  // Fallback to search when recall failed, returned empty, or returned no matched memories for a non-empty query.
  if (searchQuery !== '' && typeof memory.search === 'function') {
    try {
      const facts = await memory.search({
        query: searchQuery,
        limit: options.searchFallbackLimit,
      });
      if (facts.length > 0) {
        const matchedFacts: MatchedMemoryItemView[] = facts.map((fact) => ({
          kind: 'fact',
          fact,
        }));
        return {
          profile: recallResult?.profile ?? [],
          recentEpisodes: recallResult?.recentEpisodes ?? [],
          matchedMemories: matchedFacts,
        };
      }
      if (recallResult !== null) {
        return recallResult;
      }
      return { profile: [], recentEpisodes: [], matchedMemories: [] };
    } catch (searchErr: unknown) {
      if (recallResult !== null && recallHasAny) {
        return recallResult;
      }
      if (options.rethrowOnTotalFailure) {
        throw recallError ?? searchErr;
      }
      return { profile: [], recentEpisodes: [], matchedMemories: [] };
    }
  }

  if (recallResult !== null) {
    return recallResult;
  }
  if (recallError !== null && options.rethrowOnTotalFailure) {
    throw recallError;
  }
  return { profile: [], recentEpisodes: [], matchedMemories: [] };
}

function createRememberFactTool() {
  return defineTool<RememberFactArgs, RememberFactResult>({
    name: 'remember_fact',
    description: '将本轮对话或观察中值得长期记住的一条明确事实写入当前伙伴的隔离记忆库。',
    parameters: REMEMBER_FACT_PARAMETERS,
    mode: 'write',
    loops: 'all',
    async execute(args: RememberFactArgs, exec: ToolExecContext): Promise<RememberFactResult> {
      if (typeof args.content !== 'string') {
        throw new Error('remember_fact.content 必须是字符串');
      }
      const trimmed = args.content.trim();
      if (trimmed === '') {
        throw new Error('remember_fact.content 不能为空或纯空白');
      }
      if ([...trimmed].length > MAX_FACT_CONTENT_CODE_POINTS) {
        throw new Error(`remember_fact.content 超过 ${MAX_FACT_CONTENT_CODE_POINTS} 字符上限`);
      }

      // Authoritative provenance derived strictly from kernel triggers & entity identity.
      const factId = randomUUID();
      const sourceEventId = exec.trigger.eventId;
      const sourceActorId = exec.trigger.sourceActorId ?? exec.entityId;
      const allTriggers = [exec.trigger, ...(exec.absorbedTriggers ?? [])];
      const trustKind = deriveTurnTrustKind(allTriggers);
      const createdAtMs = Date.now();

      await exec.memory.append({
        kind: 'fact',
        factId,
        content: trimmed,
        sourceEventId,
        sourceActorId,
        createdAtMs,
        trustKind,
      });

      return {
        ok: true,
        factId,
        content: trimmed,
        sourceEventId,
        sourceActorId,
        trustKind,
        createdAtMs,
      };
    },
    render(_args, value) {
      return `已记住事实（factId=${value.factId}，来源=${trustKindLabel(value.trustKind)}）：${value.content}`;
    },
  });
}

function createRecallMemoryTool(defaultLimit: number) {
  return defineTool<RecallMemoryArgs, RecallMemoryResult>({
    name: 'recall_memory',
    description: '按关键词主动检索当前伙伴记忆库中的动态画像、近期经历与相关长期事实。',
    parameters: RECALL_MEMORY_PARAMETERS,
    mode: 'read',
    loops: 'all',
    async execute(args: RecallMemoryArgs, exec: ToolExecContext): Promise<RecallMemoryResult> {
      if (typeof args.query !== 'string') {
        throw new Error('recall_memory.query 必须是字符串');
      }
      const trimmedQuery = args.query.trim();
      if (trimmedQuery === '') {
        throw new Error('recall_memory.query 不能为空或纯空白');
      }
      if ([...trimmedQuery].length > MAX_SEARCH_QUERY_CODE_POINTS) {
        throw new Error(`recall_memory.query 超过 ${MAX_SEARCH_QUERY_CODE_POINTS} 字符上限`);
      }

      let limit = defaultLimit;
      if (args.limit !== undefined) {
        if (
          typeof args.limit !== 'number' ||
          !Number.isInteger(args.limit) ||
          args.limit < 1 ||
          args.limit > 20
        ) {
          throw new Error('recall_memory.limit 必须是 1–20 的整数');
        }
        limit = args.limit;
      }

      const maxEpisodes = Math.min(limit, MAX_RECALL_TOOL_EPISODES);
      return queryMemoryWithFallback(exec.memory, {
        query: trimmedQuery,
        maxFacts: limit,
        maxEpisodes,
        searchFallbackLimit: limit,
        rethrowOnTotalFailure: true,
      });
    },
    render(args, value) {
      const snippets = formatRecallSnippets(value, Date.now());
      if (snippets.length === 0) {
        return `未找到与「${args.query.trim()}」相关的长期记忆。`;
      }
      return snippets.join('\n');
    },
  });
}

export function apply(ctx: Context, config: MemoryPluginConfig = {}): void {
  const recentLimit = clampInt(config.recentLimit, DEFAULT_RECENT_LIMIT, 1, 100);
  const maxFacts = clampInt(config.maxFacts, DEFAULT_MAX_FACTS, 0, 50);
  const maxEpisodes = clampInt(config.maxEpisodes, DEFAULT_MAX_EPISODES, 0, 20);
  const maxProfileItems = clampInt(config.maxProfileItems, DEFAULT_MAX_PROFILE_ITEMS, 0, 64);
  const searchFallbackLimit = clampInt(
    config.searchFallbackLimit,
    DEFAULT_SEARCH_FALLBACK_LIMIT,
    1,
    100,
  );
  const promptSectionOrder =
    typeof config.promptSectionOrder === 'number' && Number.isFinite(config.promptSectionOrder)
      ? config.promptSectionOrder
      : DEFAULT_PROMPT_SECTION_ORDER;

  // Track 1a: Static prompt section explaining active memory tools.
  ctx.effect(
    () =>
      ctx.prompts.section({
        name: 'memory-tools',
        order: promptSectionOrder,
        loops: 'all',
        text: MEMORY_TOOLS_PROMPT_SECTION,
      }),
    'wisp-plugin-memory:section',
  );

  // Track 1b: Automatic pre-turn injection via `prompt/assemble`.
  ctx.on('prompt/assemble', async (state: PromptAssemblyState): Promise<void> => {
    const { scope, trigger } = state;

    if (shouldPopulateRecentChat(state)) {
      try {
        const recent = await scope.memory.readRecent(recentLimit, { kinds: ['chat'] });
        for (const turn of recent) {
          state.recentTurns.push({
            role: turn.role,
            content: turn.content,
            createdAtMs: turn.createdAtMs,
          });
        }
      } catch {
        // Best-effort pre-turn read: do not fail prompt assembly on transient read error.
      }
    }

    if (shouldPopulateRecentExternalDialogue(state)) {
      try {
        // Use the worker's max page size (100) so bursts of `:peer` turns (kept in `play_event`
        // per MK9 / MemoryHandle strict options) do not starve real in-world dialogue.
        const recentPlay = await scope.memory.readRecent(100, { kinds: ['play_event'] });
        const target = (state.recentExternalTurns ??= []);
        for (const turn of recentPlay) {
          if (turn.turnId.endsWith(':peer') || turn.turnId.includes(':peer:')) {
            continue;
          }
          target.push({
            role: turn.role,
            content: turn.content,
            createdAtMs: turn.createdAtMs,
          });
          if (target.length >= DEFAULT_RECENT_EXTERNAL_LIMIT) break;
        }
      } catch {
        // Best-effort pre-turn read: do not fail prompt assembly on transient read error.
      }
    }

    // S5 / V4 hard invariant: strictly skip long-term recall/search under window-only mode.
    if (scope.config.flags.memory !== 'full') {
      return;
    }

    const recallQueryParts = [
      trigger.content,
      ...(state.absorbedTriggers ?? []).map((t) => t.content),
    ]
      .map((s) => s.trim())
      .filter((s) => s !== '');
    const recalled = await queryMemoryWithFallback(scope.memory, {
      query: recallQueryParts.length > 0 ? recallQueryParts.join('\n') : trigger.content,
      maxFacts,
      maxEpisodes,
      maxProfileItems,
      searchFallbackLimit,
      rethrowOnTotalFailure: false,
    });
    const snippets = formatRecallSnippets(recalled, Date.now());
    for (const snippet of snippets) {
      state.memorySnippets.push(snippet);
    }
  });

  // Track 2: Active memory tools (`remember_fact` + `recall_memory`).
  const rememberFactTool = createRememberFactTool();
  const recallMemoryTool = createRecallMemoryTool(
    clampInt(config.maxFacts, DEFAULT_RECALL_TOOL_LIMIT, 1, 20),
  );

  ctx.effect(
    () => ctx.tools.register(rememberFactTool),
    'wisp-plugin-memory:tool:remember_fact',
  );
  ctx.effect(
    () => ctx.tools.register(recallMemoryTool),
    'wisp-plugin-memory:tool:recall_memory',
  );
}

const memoryPlugin = {
  name,
  inject,
  apply,
};

export default memoryPlugin;
