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
  type MemoryDigestView,
  type MemoryDirectoryEntryView,
  type MemoryEpisodeView,
  type MemoryFactView,
  type MemoryHandleView,
  type MemoryProfileItemView,
  type MemoryReadDetailsResultView,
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
  readonly topic?: string;
  readonly title?: string;
  readonly tags?: readonly string[];
}

export interface RememberFactResult {
  readonly ok: true;
  readonly factId: string;
  readonly content: string;
  readonly sourceEventId: string;
  readonly sourceActorId: string;
  readonly trustKind: MemoryTrustKind;
  readonly createdAtMs: number;
  readonly topic?: string;
  readonly title?: string;
  readonly tags?: readonly string[];
}

export interface RecallMemoryArgs {
  readonly query?: string;
  readonly topicPrefix?: string;
  readonly limit?: number;
  readonly detail?: 'index' | 'full';
}

export type RecallMemoryResult = MemoryRecallResultView;

export interface ReadMemoryDetailArgs {
  readonly ids: readonly string[];
  readonly includeSourceEvents?: boolean;
}

export type ReadMemoryDetailResult = MemoryReadDetailsResultView;

const DEFAULT_RECENT_LIMIT = 20;
const PLAY_DIALOGUE_MIN_KEEP = 16;
const PLAY_DIALOGUE_MAX_KEEP = 24;
const PLAY_DIALOGUE_DROP_CHUNK = 8;
const MIN_WALL_CLOCK_EPOCH_MS = 946_684_800_000;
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
const MAX_COMPACT_PREVIEW_CHARS = 84;

const MEMORY_TOOLS_PROMPT_SECTION = [
  '## 记忆工具使用说明（三级渐进索引：L0 目录 → L1 混合检索 → L2 精确展开）',
  '- `remember_fact`：当本轮对话或观察中出现值得长期记住的明确事实（如偏好、约定、重要经历或关键信息）时调用，传入用自然语言写成的简洁事实（写给日后的自己看，严禁写入内部工具名、行为/脚本名、错误码或工程调试术语）；可选补充 `topic`（层级主题，如 `preference/food`、`promise`、`story`）、`title`（≤28字短标题）与 `tags`（同义关键词）方便日后多级检索；不要记录无依据的猜测、重复内容，也不要将临时能力/工具受限、交互范围约束或被动原地等待等瞬时变通规则固化为长期事实。',
  '- `recall_memory`（L1 语义+关键词混合检索 / 目录筛选）：当上文 [记忆目录] 提示有相关主题、或需要主动检索长期事实、动态画像、历史回忆与归档摘要时调用；支持传 `query`（自然语言或关键词，走本地向量+全文混合召回）和/或 `topicPrefix`（按主题前缀浏览目录）。',
  '- `read_memory_detail`（L2 精确展开）：从 L1 检索结果或摘要中挑选 1–8 条真正需要的记忆 ID，按需展开完整原文及原始对话/事件上下文，避免一次性把无关长记忆塞满上下文。',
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
    topic: {
      type: 'string',
      minLength: 1,
      maxLength: 64,
      description: '可选：层级主题路径（如 preference/food、promise、story/home、general），便于 L0 目录归类。',
    },
    title: {
      type: 'string',
      minLength: 1,
      maxLength: 28,
      description: '可选：一句话紧凑短标题（≤28字），用于 L1 索引列表快速预览。',
    },
    tags: {
      type: 'array',
      items: { type: 'string', minLength: 1, maxLength: 24 },
      maxItems: 8,
      description: '可选：1–8 个相关关键词或同义词标签，增强混合检索命中率。',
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
      maxLength: MAX_SEARCH_QUERY_CODE_POINTS,
      description: '用于语义+关键词混合检索的查询语句（与 topicPrefix 至少提供其一）。',
    },
    topicPrefix: {
      type: 'string',
      minLength: 1,
      maxLength: 64,
      description: '可选：按 L0 记忆目录主题前缀筛选（如 preference、story/home）；仅传 topicPrefix 时浏览该主题最新索引。',
    },
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: 20,
      description: '最多返回的匹配记忆条数（默认 8，范围 1–20）。',
    },
    detail: {
      type: 'string',
      enum: ['index', 'full'],
      description: '可选：返回渲染粒度；index（默认）对长记忆仅输出紧凑标题+预览节省上下文，full 输出完整正文。',
    },
  },
  additionalProperties: false,
};

const READ_MEMORY_DETAIL_PARAMETERS: JsonSchema = {
  type: 'object',
  properties: {
    ids: {
      type: 'array',
      items: { type: 'string', minLength: 1, maxLength: 128 },
      minItems: 1,
      maxItems: 8,
      description: '需要展开完整正文的记忆 ID 列表（来自 recall_memory 返回的 factId / episodeId / digestId，1–8 条）。',
    },
    includeSourceEvents: {
      type: 'boolean',
      description: '是否附带原始对话/事件上下文摘录（默认 true）。',
    },
  },
  required: ['ids'],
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

function formatAbsoluteMemoryTime(createdAtMs: number | undefined, nowMs: number): string {
  if (
    typeof createdAtMs !== 'number' ||
    !Number.isFinite(createdAtMs) ||
    createdAtMs < MIN_WALL_CLOCK_EPOCH_MS
  ) {
    return '';
  }
  const d = new Date(createdAtMs);
  if (Number.isNaN(d.getTime())) return '';
  const year = d.getFullYear();
  const refYear =
    Number.isFinite(nowMs) && nowMs >= MIN_WALL_CLOCK_EPOCH_MS
      ? new Date(nowMs).getFullYear()
      : undefined;
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  if (refYear !== undefined && year === refYear) {
    return `${mm}-${dd} ${hh}:${min}`;
  }
  return `${String(year)}-${mm}-${dd} ${hh}:${min}`;
}

function formatProfileSnippet(item: MemoryProfileItemView): string {
  return `[画像/${profileCategoryLabel(item.category)}] ${item.valueText}`;
}

function formatDirectorySnippet(directory: readonly MemoryDirectoryEntryView[]): string | null {
  if (directory.length === 0) return null;
  const parts = directory.slice(0, 8).map((d) => `${d.topic}(${String(d.count)})`);
  return `[记忆目录 L0] ${parts.join(' · ')}（可调 recall_memory 按主题/语义检索，再调 read_memory_detail 按 ID 展开）`;
}

function formatDigestSnippet(digest: MemoryDigestView, compact: boolean): string {
  const body = compact && [...digest.summary].length > MAX_COMPACT_PREVIEW_CHARS
    ? `${clipCodePoints(digest.summary, MAX_COMPACT_PREVIEW_CHARS - 1)}…`
    : digest.summary;
  return `[长期摘要/${digest.topic} · id=${digest.digestId} · 含${String(digest.itemCount)}条] ${digest.title}：${body}`;
}

function formatEpisodeSnippet(
  episode: MemoryEpisodeView,
  nowMs: number,
  isMatched: boolean,
  compact: boolean,
): string {
  const timeText = formatAbsoluteMemoryTime(episode.createdAtMs, nowMs);
  const timePart = timeText !== '' ? ` · ${timeText}` : '';
  const topicPart =
    typeof episode.topic === 'string' && episode.topic !== '' && episode.topic !== 'story'
      ? `/${episode.topic}`
      : '';
  const idPart = isMatched ? ` · id=${episode.episodeId}` : '';
  const tag = isMatched ? `相关回忆${topicPart}${timePart}${idPart}` : `近期经历${timePart}`;
  const emotion =
    episode.emotionTag !== null && episode.emotionTag.trim() !== ''
      ? `（${episode.emotionTag.trim()}）`
      : '';
  if (compact && isMatched && [...episode.summary].length > MAX_COMPACT_PREVIEW_CHARS) {
    const title = episode.title && episode.title.trim() !== '' ? `${episode.title} — ` : '';
    const preview = `${clipCodePoints(episode.summary, MAX_COMPACT_PREVIEW_CHARS - 1)}…`;
    return `[${tag}] ${title}${preview}${emotion}（完整内容可调 read_memory_detail）`;
  }
  return `[${tag}] ${episode.summary}${emotion}`;
}

function formatFactSnippet(fact: MemoryFactView, compact: boolean): string {
  const topicPart =
    typeof fact.topic === 'string' && fact.topic !== '' && fact.topic !== 'general'
      ? `/${fact.topic}`
      : '';
  const idPart = fact.factId ? ` · id=${fact.factId}` : '';
  if (compact && [...fact.content].length > MAX_COMPACT_PREVIEW_CHARS) {
    const title = fact.title && fact.title.trim() !== '' ? `${fact.title} — ` : '';
    const preview = `${clipCodePoints(fact.content, MAX_COMPACT_PREVIEW_CHARS - 1)}…`;
    return `[记忆/${trustKindLabel(fact.trustKind)}${topicPart}${idPart}] ${title}${preview}（完整内容可调 read_memory_detail）`;
  }
  return `[记忆/${trustKindLabel(fact.trustKind)}${topicPart}${idPart}] ${fact.content}`;
}

function formatRecallSnippets(
  result: MemoryRecallResultView,
  nowMs: number,
  options: { readonly compact?: boolean; readonly includeDirectory?: boolean } = {},
): string[] {
  const compact = options.compact !== false;
  const includeDirectory = options.includeDirectory !== false;
  const snippets: string[] = [];
  // Priority order: profile > recentEpisodes > L0 directory > digests > matchedMemories
  for (const item of result.profile) {
    snippets.push(formatProfileSnippet(item));
  }
  for (const episode of result.recentEpisodes) {
    snippets.push(formatEpisodeSnippet(episode, nowMs, false, false));
  }
  if (includeDirectory && Array.isArray(result.directory) && result.directory.length > 0) {
    const dirLine = formatDirectorySnippet(result.directory);
    if (dirLine !== null) snippets.push(dirLine);
  }
  if (Array.isArray(result.digests)) {
    for (const digest of result.digests) {
      snippets.push(formatDigestSnippet(digest, compact));
    }
  }
  for (const matched of result.matchedMemories) {
    if (matched.kind === 'fact') {
      snippets.push(formatFactSnippet(matched.fact, compact));
    } else {
      snippets.push(formatEpisodeSnippet(matched.episode, nowMs, true, compact));
    }
  }
  return snippets;
}

async function queryMemoryWithFallback(
  memory: MemoryHandleView,
  options: {
    readonly query: string;
    readonly topicPrefix?: string;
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
        ...(options.topicPrefix === undefined ? {} : { topicPrefix: options.topicPrefix }),
      });
    } catch (err: unknown) {
      recallError = err;
    }
  }

  const recallHasMatched =
    recallResult !== null &&
    (recallResult.matchedMemories.length > 0 || (recallResult.digests?.length ?? 0) > 0);
  const recallHasAny =
    recallResult !== null &&
    (recallResult.profile.length > 0 ||
      recallResult.recentEpisodes.length > 0 ||
      recallResult.matchedMemories.length > 0 ||
      (recallResult.digests?.length ?? 0) > 0 ||
      (recallResult.directory?.length ?? 0) > 0);

  if (recallResult !== null && recallHasMatched) {
    return recallResult;
  }

  // Fallback to search when recall failed, returned empty, or returned no matched memories for a non-empty query.
  if (searchQuery !== '' && options.topicPrefix === undefined && typeof memory.search === 'function') {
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
          ...(recallResult?.directory !== undefined ? { directory: recallResult.directory } : {}),
          ...(recallResult?.digests !== undefined ? { digests: recallResult.digests } : {}),
          ...(recallResult?.retrievalMode !== undefined
            ? { retrievalMode: recallResult.retrievalMode }
            : {}),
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
    description: '将本轮对话或观察中值得长期记住的一条明确事实写入当前伙伴的隔离记忆库（支持可选主题、短标题与标签）。',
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

      const topic =
        typeof args.topic === 'string' && args.topic.trim() !== '' ? args.topic.trim() : undefined;
      const title =
        typeof args.title === 'string' && args.title.trim() !== '' ? args.title.trim() : undefined;
      const tags =
        Array.isArray(args.tags) && args.tags.length > 0
          ? args.tags
              .filter((t): t is string => typeof t === 'string' && t.trim() !== '')
              .map((t) => t.trim())
              .slice(0, 8)
          : undefined;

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
        ...(topic !== undefined ? { topic } : {}),
        ...(title !== undefined ? { title } : {}),
        ...(tags !== undefined && tags.length > 0 ? { tags } : {}),
      });

      return {
        ok: true,
        factId,
        content: trimmed,
        sourceEventId,
        sourceActorId,
        trustKind,
        createdAtMs,
        ...(topic !== undefined ? { topic } : {}),
        ...(title !== undefined ? { title } : {}),
        ...(tags !== undefined && tags.length > 0 ? { tags } : {}),
      };
    },
    render(_args, value) {
      const topicPart = value.topic ? `，主题=${value.topic}` : '';
      return `已记住事实（factId=${value.factId}，来源=${trustKindLabel(value.trustKind)}${topicPart}）：${value.content}`;
    },
  });
}

function createRecallMemoryTool(defaultLimit: number) {
  return defineTool<RecallMemoryArgs, RecallMemoryResult>({
    name: 'recall_memory',
    description:
      'L1 记忆索引检索：按语义/关键词或主题目录前缀检索当前伙伴记忆库中的动态画像、近期经历、归档摘要与相关长期事实。',
    parameters: RECALL_MEMORY_PARAMETERS,
    mode: 'read',
    loops: 'all',
    async execute(args: RecallMemoryArgs, exec: ToolExecContext): Promise<RecallMemoryResult> {
      const rawQuery = args.query === undefined ? '' : args.query;
      if (typeof rawQuery !== 'string') {
        throw new Error('recall_memory.query 必须是字符串');
      }
      const trimmedQuery = rawQuery.trim();
      const topicPrefix =
        typeof args.topicPrefix === 'string' && args.topicPrefix.trim() !== ''
          ? args.topicPrefix.trim()
          : undefined;
      if (trimmedQuery === '' && topicPrefix === undefined) {
        throw new Error('recall_memory.query 不能为空或纯空白（除非提供 topicPrefix 按目录浏览）');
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
        ...(topicPrefix !== undefined ? { topicPrefix } : {}),
        maxFacts: limit,
        maxEpisodes,
        searchFallbackLimit: limit,
        rethrowOnTotalFailure: true,
      });
    },
    render(args, value) {
      const compact = args.detail !== 'full';
      const snippets = formatRecallSnippets(value, Date.now(), { compact });
      if (snippets.length === 0) {
        const label = (args.query ?? '').trim() || args.topicPrefix || '该条件';
        return `未找到与「${label}」相关的长期记忆。`;
      }
      const modeHint =
        value.retrievalMode === 'hybrid'
          ? '（检索模式：本地向量+全文混合）\n'
          : value.retrievalMode === 'vector'
            ? '（检索模式：本地向量）\n'
            : '';
      return `${modeHint}${snippets.join('\n')}`;
    },
  });
}

function createReadMemoryDetailTool() {
  return defineTool<ReadMemoryDetailArgs, ReadMemoryDetailResult>({
    name: 'read_memory_detail',
    description:
      'L2 精确展开：按 ID 批量读取记忆的完整正文、主题标签及可选原始对话/事件上下文摘录。',
    parameters: READ_MEMORY_DETAIL_PARAMETERS,
    mode: 'read',
    loops: 'all',
    async execute(
      args: ReadMemoryDetailArgs,
      exec: ToolExecContext,
    ): Promise<ReadMemoryDetailResult> {
      if (!Array.isArray(args.ids) || args.ids.length === 0 || args.ids.length > 8) {
        throw new Error('read_memory_detail.ids 必须是 1–8 条非空 ID 数组');
      }
      const ids = args.ids
        .filter((x): x is string => typeof x === 'string' && x.trim() !== '')
        .map((x) => x.trim());
      if (ids.length === 0) {
        throw new Error('read_memory_detail.ids 不能为空');
      }
      if (typeof exec.memory.readDetails !== 'function') {
        return { items: [], missingIds: ids };
      }
      return await exec.memory.readDetails({
        ids,
        ...(args.includeSourceEvents !== undefined
          ? { includeSourceEvents: args.includeSourceEvents }
          : {}),
      });
    },
    render(_args, value) {
      const lines: string[] = [];
      for (const item of value.items) {
        if (item.kind === 'fact') {
          const tags =
            item.fact.tags && item.fact.tags.length > 0 ? ` · 标签:${item.fact.tags.join(',')}` : '';
          lines.push(
            `[事实完整正文 id=${item.id} · 主题=${item.fact.topic ?? 'general'}${tags}] ${item.fact.content}`,
          );
          if (item.sourceEvents && item.sourceEvents.length > 0) {
            for (const ev of item.sourceEvents) {
              lines.push(`  └ 来源(${ev.sourceKind}): ${ev.excerpt}`);
            }
          }
        } else if (item.kind === 'episode') {
          const emo = item.episode.emotionTag ? `（${item.episode.emotionTag}）` : '';
          const tags =
            item.episode.tags && item.episode.tags.length > 0
              ? ` · 标签:${item.episode.tags.join(',')}`
              : '';
          lines.push(
            `[经历完整正文 id=${item.id} · 主题=${item.episode.topic ?? 'story'}${tags}] ${item.episode.summary}${emo}`,
          );
          if (item.sourceEvents && item.sourceEvents.length > 0) {
            for (const ev of item.sourceEvents) {
              lines.push(`  └ 来源(${ev.sourceKind}): ${ev.excerpt}`);
            }
          }
        } else {
          lines.push(
            `[长期摘要全文 id=${item.id} · 主题=${item.digest.topic} · 含${String(item.digest.itemCount)}条] ${item.digest.title}：${item.digest.summary}`,
          );
        }
      }
      if (value.missingIds.length > 0) {
        lines.push(`未找到或已撤回的 ID：${value.missingIds.join(', ')}`);
      }
      return lines.length > 0 ? lines.join('\n') : '未查到对应记忆详情。';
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

  const playDialogueWindowStartByEntity = new Map<string, number>();
  ctx.effect(
    () => () => {
      playDialogueWindowStartByEntity.clear();
    },
    'wisp-plugin-memory:play-window-cleanup',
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
        const nonPeerNewestFirst: MemoryTurnView[] = [];
        for (const turn of recentPlay) {
          if (turn.turnId.endsWith(':peer') || turn.turnId.includes(':peer:')) {
            continue;
          }
          nonPeerNewestFirst.push(turn);
        }
        const chronological = nonPeerNewestFirst.reverse();
        const savedStartMs = playDialogueWindowStartByEntity.get(scope.entityId);
        let retained = chronological;
        if (savedStartMs !== undefined) {
          const windowed = chronological.filter(
            (turn) =>
              typeof turn.createdAtMs === 'number' &&
              Number.isFinite(turn.createdAtMs) &&
              turn.createdAtMs >= savedStartMs,
          );
          if (windowed.length > 0) {
            retained = windowed;
          } else {
            playDialogueWindowStartByEntity.delete(scope.entityId);
          }
        }
        if (retained.length > PLAY_DIALOGUE_MAX_KEEP) {
          const excess = retained.length - PLAY_DIALOGUE_MIN_KEEP;
          const chunksToDrop = Math.floor(excess / PLAY_DIALOGUE_DROP_CHUNK);
          const dropCount =
            chunksToDrop > 0
              ? chunksToDrop * PLAY_DIALOGUE_DROP_CHUNK
              : retained.length - PLAY_DIALOGUE_MIN_KEEP;
          retained = retained.slice(dropCount);
          const nextStartMs = retained[0]?.createdAtMs;
          if (typeof nextStartMs === 'number' && Number.isFinite(nextStartMs)) {
            playDialogueWindowStartByEntity.set(scope.entityId, nextStartMs);
          }
        }
        const target = (state.recentExternalTurns ??= []);
        for (let i = retained.length - 1; i >= 0; i -= 1) {
          const turn = retained[i]!;
          target.push({
            role: turn.role,
            content: turn.content,
            createdAtMs: turn.createdAtMs,
          });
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

  // Track 2: Active memory tools (`remember_fact` + `recall_memory` + `read_memory_detail`).
  const rememberFactTool = createRememberFactTool();
  const recallMemoryTool = createRecallMemoryTool(
    clampInt(config.maxFacts, DEFAULT_RECALL_TOOL_LIMIT, 1, 20),
  );
  const readMemoryDetailTool = createReadMemoryDetailTool();

  ctx.effect(
    () => ctx.tools.register(rememberFactTool),
    'wisp-plugin-memory:tool:remember_fact',
  );
  ctx.effect(
    () => ctx.tools.register(recallMemoryTool),
    'wisp-plugin-memory:tool:recall_memory',
  );
  ctx.effect(
    () => ctx.tools.register(readMemoryDetailTool),
    'wisp-plugin-memory:tool:read_memory_detail',
  );
}

const memoryPlugin = {
  name,
  inject,
  apply,
};

export default memoryPlugin;
