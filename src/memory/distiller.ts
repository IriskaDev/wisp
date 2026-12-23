/**
 * 游玩会话异步记忆提炼管线（companion-context-memory-design.md §4.3B–C）。
 *
 * 职责与硬边界：
 *   1. 在主动离场 / 被动断线 / 长局分段检查点后，把 `SessionMemoryBuffer` 抽出的批次
 *      以最低优先级 `taskType: 'memory-distill'` 提交 `GlobalScheduler`；
 *   2. 少于 3 条有效事件时直接跳过模型调用（防空跑）；
 *   3. 手写严格解析器校验 `wisp-memory-distill/1` 输出：
 *      - 拒绝任何未发送的 `sourceEventId`；
 *      - 拒绝模型自填 `importance` / `confidence` / `salienceCount` / `trustKind`；
 *      - `salience_count` 由内核根据引用事件中的客观高显著条目计数；
 *      - `trust_kind` 由内核根据引用事件的真实 `sourceKind` 推导；
 *      - `worldNotes` 仅路由到存档侧 `WorldNotesStore`，绝不写入 `memory.db`；
 *   4. 落库前过 `ResultCommitFence` 与实体存活 / gate / epoch 检查（实体删除、暂停或急停时丢弃迟到结果）；
 *   5. `(entityId, sessionId, batchIndex)` 幂等防重（内存去重 + 确定性 `episodeId` + SQLite `INSERT OR IGNORE`）。
 */

import { WispError, readInternalCapturedReasoning } from '../kernel/errors.js';
import { APPROX_TOKEN_METER, estimateApproxTokens } from '../kernel/token-meter.js';
import type { Gate, ResultCommitFence } from '../kernel/gate.js';
import type { EntityConfig } from '../entity/schema.js';
import { FALLBACK_CONTEXT_WINDOW_TOKENS, resolveSceneReasoningEffort } from '../entity/schema.js';
import type { ResolvedContextWindow } from '../provider-config/model-capabilities.js';
import type { LoadedPersona } from '../persona/index.js';
import type { EntityPolicy, GlobalScheduler, WorkStamp } from '../scheduler/index.js';
import type { PromptAssembly } from '../scheduler/prompt.js';
import type { WorldNotePatch, WorldNotesStore } from '../play/world-notes.js';
import { WORLD_NOTE_KEY_RE, MAX_WORLD_NOTE_VALUE_CHARS } from '../play/world-notes.js';
import {
  buildReasoningTraceStep,
  boundTraceText,
  ASSISTANT_TEXT_TRACE_MAX_CHARS,
  type ExperimentRecorder,
} from '../telemetry/index.js';
import type { LiveTraceHub } from '../telemetry/live-trace.js';
import {
  PROFILE_KEY_PATTERN,
  type MemoryHandle,
  type MemoryProfileItem,
  type ProfileCategory,
} from './index.js';
import {
  MIN_DISTILL_ITEMS,
  deriveTrustKindForItem,
  isHighSalienceItem,
  type DistillBatch,
  type SessionBufferItem,
  type SessionMemoryBuffer,
  type SessionMemoryHint,
  type SessionSalience,
} from './session-buffer.js';

export const DISTILL_SCHEMA_VERSION = 'wisp-memory-distill/1';
export const MAX_DISTILL_EPISODES = 3;
export const MAX_DISTILL_PROFILE_UPDATES = 4;
export const MAX_DISTILL_WORLD_NOTES = 5;
export const MAX_EPISODE_SUMMARY_CHARS = 160;
export const MAX_EMOTION_TAG_CHARS = 32;
export const MAX_PROFILE_VALUE_CHARS = 200;

const MAX_COMMITTED_TRACK = 1024;
const MAX_IDENTITY_PROMPT_CHARS = 600;
const MAX_QUEUED_PER_ENTITY = 8;
const DEFAULT_ENQUEUE_MAX_YIELD_RETRIES = 20;
const DEFAULT_ENQUEUE_BASE_RETRY_DELAY_MS = 500;
const DEFAULT_ENQUEUE_MAX_RETRY_DELAY_MS = 10_000;

export interface DistillOptions {
  /** 遇 priority-yield / concurrency 退让时的最大重试次数（默认 0，立即返回 scheduler-rejected）。 */
  readonly maxYieldRetries?: number;
  /** 每次退让重试的固定退避毫秒数；省略时使用指数退避（500ms 起步、封顶 10000ms，总窗约 165s）。 */
  readonly retryDelayMs?: number;
}

const VALID_PROFILE_CATEGORIES: ReadonlySet<string> = new Set<ProfileCategory>([
  'preference',
  'play_style',
  'schedule',
  'taboo',
  'relationship',
]);

const PROFILE_CATEGORY_ALIASES: Readonly<Record<string, ProfileCategory>> = {
  communication: 'preference',
  chat: 'preference',
  style: 'preference',
  habit: 'preference',
  habits: 'preference',
  addressing: 'preference',
  naming: 'preference',
  tone: 'preference',
  personality: 'preference',
  interaction: 'preference',
  preference_style: 'preference',
  speech: 'preference',
  language: 'preference',
  playstyle: 'play_style',
  gameplay: 'play_style',
  combat: 'play_style',
  coop: 'play_style',
  collaboration: 'play_style',
  strategy: 'play_style',
  teamwork: 'play_style',
  game_style: 'play_style',
  gaming: 'play_style',
  time: 'schedule',
  routine: 'schedule',
  sleep: 'schedule',
  active_hours: 'schedule',
  availability: 'schedule',
  timezone: 'schedule',
  boundary: 'taboo',
  boundaries: 'taboo',
  dislike: 'taboo',
  dislikes: 'taboo',
  avoid: 'taboo',
  ban: 'taboo',
  forbid: 'taboo',
  forbidden: 'taboo',
  rule: 'taboo',
  restriction: 'taboo',
  social: 'relationship',
  bond: 'relationship',
  trust: 'relationship',
  nickname: 'relationship',
  affection: 'relationship',
  companionship: 'relationship',
  dynamic: 'relationship',
  intimacy: 'relationship',
  role: 'relationship',
};

function normalizeProfileCategory(raw: unknown): ProfileCategory | null {
  if (typeof raw !== 'string') return null;
  const normalized = raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (normalized === '') return null;
  if (VALID_PROFILE_CATEGORIES.has(normalized)) {
    return normalized as ProfileCategory;
  }
  return PROFILE_CATEGORY_ALIASES[normalized] ?? null;
}

const FORBIDDEN_SELF_SCORE_KEYS: ReadonlySet<string> = new Set([
  'importance',
  'confidence',
  'salienceCount',
  'salience_count',
  'trustKind',
  'trust_kind',
]);

const TOP_KEYS: ReadonlySet<string> = new Set([
  'schemaVersion',
  'episodes',
  'profileUpdates',
  'worldNotes',
]);

const EPISODE_KEYS: ReadonlySet<string> = new Set([
  'summary',
  'emotionTag',
  'sourceEventIds',
  'topic',
  'title',
  'tags',
]);

const PROFILE_UPDATE_KEYS: ReadonlySet<string> = new Set([
  'key',
  'category',
  'value',
  'sourceEventId',
]);

const WORLD_NOTE_KEYS: ReadonlySet<string> = new Set(['key', 'value', 'action']);

export interface DistilledEpisode {
  readonly summary: string;
  readonly emotionTag: string | null;
  readonly sourceEventIds: readonly string[];
  readonly topic?: string;
  readonly title?: string;
  readonly tags?: readonly string[];
}

export interface DistilledProfileUpdate {
  readonly key: string;
  readonly category: ProfileCategory;
  readonly value: string;
  readonly sourceEventId: string;
}

export interface DistilledWorldNote {
  readonly key: string;
  readonly action: 'upsert' | 'remove';
  readonly value: string | null;
}

export interface DistillOutput {
  readonly schemaVersion: typeof DISTILL_SCHEMA_VERSION;
  readonly episodes: readonly DistilledEpisode[];
  readonly profileUpdates: readonly DistilledProfileUpdate[];
  readonly worldNotes: readonly DistilledWorldNote[];
}

export type ParseDistillResult =
  | { readonly ok: true; readonly output: DistillOutput; readonly warnings?: readonly string[] }
  | { readonly ok: false; readonly reason: string; readonly diagnostics: readonly string[] };

export interface DistillEntityRuntime {
  readonly config: EntityConfig;
  readonly persona: LoadedPersona;
  readonly handle: MemoryHandle;
  readonly status: 'active' | 'paused' | 'deleting';
  readonly stamp: WorkStamp;
  readonly entityPolicy: EntityPolicy;
}

export interface SessionDistillerDeps {
  readonly scheduler: GlobalScheduler;
  readonly fence: ResultCommitFence;
  readonly gate: Gate;
  readonly getEntityRuntime: (entityId: string) => DistillEntityRuntime | null;
  /** 可选全局单请求输入上限（`policy.request.maxInputTokens`；`null`/未传时不额外封顶）。 */
  readonly maxInputTokens?: number | null;
  /**
   * 解析该实体 provider/model 的有效上下文窗口（四级确定性解析）。
   *
   * 提炼提交给调度器时 `contextWindowTokens` / `maxInputTokens` 都必须是
   * **有限正整数**，而实体配置可能是 `null`（自动跟随模型）。解析必须在这里
   * 完成一次，不能把 `null` 直接传给调度器。
   *
   * 未注入时退化到 `FALLBACK_CONTEXT_WINDOW_TOKENS`（保持单测可独立构造）。
   */
  readonly resolveContextWindow?: (input: {
    readonly entityId: string;
    readonly providerId: string;
    readonly modelId: string;
    readonly explicitContextWindowTokens: number | null;
  }) => ResolvedContextWindow;
  readonly worldNotes?: WorldNotesStore;
  readonly now?: () => number;
  readonly onLog?: (message: string) => void;
  /**
   * 转录记录器（`captureReasoning` 开关打开时才有意义）。
   *
   * 与 `EntityLoopRunner` 用的是同一个 `ExperimentRecorder`：提炼目前不进任何
   * 主循环转录，若不复用这一份，`memory-distill` 的思考过程就完全没有落点。
   */
  readonly recorder?: ExperimentRecorder;
  /** 是否采集推理过程。**每次提炼调用时读一次**（热切换语义与主循环一致）。 */
  readonly shouldCaptureReasoning?: () => boolean;
  /** 可选实时思绪流枢纽（将记忆提炼作为副脑活动推给桌面端思绪面板）。 */
  readonly liveTrace?: LiveTraceHub;
  /** 转录所需的 bootId（缺省不写提炼转录）。 */
  readonly bootId?: string;
  readonly systemConstraintsVersion?: string;
  readonly assemblyOrderVersion?: string;
}

export type DistillStatus =
  | 'committed'
  | 'skipped-too-few'
  | 'skipped-duplicate'
  | 'dropped-inactive'
  | 'dropped-stale'
  | 'cancelled'
  | 'scheduler-rejected'
  | 'parse-failed'
  | 'rejected-provenance'
  | 'commit-failed';

export interface DistillOutcome {
  readonly ok: boolean;
  readonly status: DistillStatus;
  readonly episodesWritten: number;
  readonly profileUpdated: number;
  readonly worldNotesUpdated: number;
  readonly reason?: string;
  readonly diagnostics?: readonly string[];
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function codePointLen(text: string): number {
  return [...text].length;
}

function clipCodePoints(text: string, maxChars: number): string {
  const chars = [...text];
  return chars.length <= maxChars ? text : chars.slice(0, maxChars).join('');
}

function sanitizeEventIdForLog(rawEventId: string): string {
  const cleaned = rawEventId
    .replace(/[\r\n\u0085\u2028\u2029\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .trim();
  return clipCodePoints(cleaned, 128);
}

function unwrapSingleJsonFence(rawText: string): string {
  const trimmed = rawText.trim();
  const fullMatch = /^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n?```$/i.exec(trimmed);
  if (fullMatch !== null) {
    return fullMatch[1]!.trim();
  }
  if (!trimmed.startsWith('{')) {
    const embeddedMatch = /```(?:json)?\s*\r?\n?([\s\S]*?)```/i.exec(trimmed);
    if (embeddedMatch !== null) {
      return embeddedMatch[1]!.trim();
    }
  }
  return trimmed;
}

function normalizeSourceIdToken(raw: unknown): string {
  if (typeof raw === 'string') return raw.trim();
  if (typeof raw === 'number' && Number.isInteger(raw) && raw > 0) return String(raw);
  return '';
}

function normalizeProfileKeyCandidate(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().toLowerCase().replace(/\s+/g, '_');
}

function normalizeWorldNoteKeyCandidate(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '_')
    .replace(/\/+/g, '/')
    .replace(/^\/+|\/+$/g, '');
}

/**
 * 解析 `wisp-memory-distill/1` 输出：
 *   - 严格拒绝非 JSON、非对象与禁止的自评字段（`importance` / `confidence` / `salienceCount` / `trustKind`）；
 *   - 对无害冗余字段（如 `worldNotes.sourceEventId` / `valueNote`、`episodes.id`）、可归并类别、
 *     轻微超长文本与超出上限数组做条目标级容错/裁剪，不因单条毛刺整批报废。
 */
export function parseDistillOutput(rawText: string): ParseDistillResult {
  const cleaned = unwrapSingleJsonFence(rawText);
  let raw: unknown;
  try {
    raw = JSON.parse(cleaned);
  } catch (err: unknown) {
    return {
      ok: false,
      reason: '提炼输出不是合法 JSON',
      diagnostics: [`/: ${err instanceof Error ? err.message : String(err)}`],
    };
  }

  if (!isPlainObject(raw)) {
    return {
      ok: false,
      reason: '提炼输出顶层必须是 JSON 对象',
      diagnostics: ['/: expected plain object'],
    };
  }

  const diagnostics: string[] = [];
  const warnings: string[] = [];

  for (const key of Object.keys(raw)) {
    if (FORBIDDEN_SELF_SCORE_KEYS.has(key)) {
      diagnostics.push(`/${key}: 禁止模型自填评分或可信度字段`);
    } else if (!TOP_KEYS.has(key)) {
      warnings.push(`/${key}: 忽略未知顶层字段`);
    }
  }

  const rawVer = raw['schemaVersion'];
  if (
    rawVer !== DISTILL_SCHEMA_VERSION &&
    rawVer !== undefined &&
    rawVer !== null &&
    rawVer !== '' &&
    rawVer !== '1' &&
    rawVer !== 1 &&
    rawVer !== 'wisp-memory-distill/v1'
  ) {
    diagnostics.push(`/schemaVersion: 必须为 ${DISTILL_SCHEMA_VERSION}`);
  } else if (rawVer !== DISTILL_SCHEMA_VERSION) {
    warnings.push(`/schemaVersion: 缺省或简写（${String(rawVer)}），已规范化为 ${DISTILL_SCHEMA_VERSION}`);
  }

  const rawEpisodesField = raw['episodes'];
  const rawProfilesField = raw['profileUpdates'];
  const rawWorldNotesField = raw['worldNotes'];

  const rawEpisodes: unknown[] | null =
    rawEpisodesField === undefined || rawEpisodesField === null
      ? []
      : Array.isArray(rawEpisodesField)
        ? rawEpisodesField
        : null;
  if (rawEpisodesField === undefined || rawEpisodesField === null) {
    warnings.push('/episodes: 缺省，按空数组处理');
  } else if (rawEpisodes === null) {
    diagnostics.push('/episodes: 必须是数组');
  }

  const rawProfiles: unknown[] | null =
    rawProfilesField === undefined || rawProfilesField === null
      ? []
      : Array.isArray(rawProfilesField)
        ? rawProfilesField
        : null;
  if (rawProfilesField === undefined || rawProfilesField === null) {
    warnings.push('/profileUpdates: 缺省，按空数组处理');
  } else if (rawProfiles === null) {
    diagnostics.push('/profileUpdates: 必须是数组');
  }

  const rawWorldNotes: unknown[] | null =
    rawWorldNotesField === undefined || rawWorldNotesField === null
      ? []
      : Array.isArray(rawWorldNotesField)
        ? rawWorldNotesField
        : null;
  if (rawWorldNotesField === undefined || rawWorldNotesField === null) {
    warnings.push('/worldNotes: 缺省，按空数组处理');
  } else if (rawWorldNotes === null) {
    diagnostics.push('/worldNotes: 必须是数组');
  }

  const episodes: DistilledEpisode[] = [];
  if (rawEpisodes !== null) {
    if (rawEpisodes.length > MAX_DISTILL_EPISODES) {
      warnings.push(`/episodes: 超过 ${MAX_DISTILL_EPISODES} 条，已截断`);
    }
    const epLimit = Math.min(rawEpisodes.length, MAX_DISTILL_EPISODES);
    for (let i = 0; i < epLimit; i += 1) {
      const item = rawEpisodes[i];
      const base = `/episodes/${i}`;
      if (!isPlainObject(item)) {
        warnings.push(`${base}: 非对象条目，已跳过`);
        continue;
      }
      for (const k of Object.keys(item)) {
        if (FORBIDDEN_SELF_SCORE_KEYS.has(k)) {
          diagnostics.push(`${base}/${k}: 禁止模型自填评分或可信度字段`);
        } else if (!EPISODE_KEYS.has(k)) {
          warnings.push(`${base}/${k}: 忽略冗余字段`);
        }
      }

      const rawSummary = typeof item['summary'] === 'string' ? item['summary'].replace(/\r?\n/g, ' ').trim() : '';
      if (rawSummary === '') {
        warnings.push(`${base}/summary: 为空，已跳过该条`);
        continue;
      }
      let summary = rawSummary;
      if (codePointLen(summary) > MAX_EPISODE_SUMMARY_CHARS) {
        summary = clipCodePoints(summary, MAX_EPISODE_SUMMARY_CHARS);
        warnings.push(`${base}/summary: 超过 ${MAX_EPISODE_SUMMARY_CHARS} 字，已截断`);
      }

      let emotionTag: string | null = null;
      const rawTag = item['emotionTag'];
      if (rawTag !== undefined && rawTag !== null) {
        if (typeof rawTag !== 'string') {
          warnings.push(`${base}/emotionTag: 非字符串，已忽略`);
        } else {
          let t = rawTag.replace(/\r?\n/g, ' ').trim();
          if (codePointLen(t) > MAX_EMOTION_TAG_CHARS) {
            t = clipCodePoints(t, MAX_EMOTION_TAG_CHARS);
            warnings.push(`${base}/emotionTag: 超过 ${MAX_EMOTION_TAG_CHARS} 字，已截断`);
          }
          emotionTag = t === '' ? null : t;
        }
      }

      let rawIds: unknown = item['sourceEventIds'];
      if (rawIds === undefined && item['sourceEventId'] !== undefined) {
        rawIds = [item['sourceEventId']];
      } else if (typeof rawIds === 'string' || typeof rawIds === 'number') {
        rawIds = [rawIds];
      }
      const sourceEventIds: string[] = [];
      if (!Array.isArray(rawIds) || rawIds.length === 0) {
        warnings.push(`${base}/sourceEventIds: 缺失或为空，已跳过该条`);
        continue;
      }
      const seen = new Set<string>();
      for (let j = 0; j < rawIds.length; j += 1) {
        const trimmedId = normalizeSourceIdToken(rawIds[j]);
        if (trimmedId === '') {
          warnings.push(`${base}/sourceEventIds/${j}: 非法来源 ID，已忽略`);
          continue;
        }
        if (!seen.has(trimmedId)) {
          seen.add(trimmedId);
          sourceEventIds.push(trimmedId);
        }
      }
      if (sourceEventIds.length === 0) {
        warnings.push(`${base}/sourceEventIds: 无有效来源 ID，已跳过该条`);
        continue;
      }

      let topic: string | undefined;
      if (item['topic'] !== undefined && item['topic'] !== null) {
        if (typeof item['topic'] !== 'string') {
          warnings.push(`${base}/topic: 非字符串，已忽略`);
        } else {
          const cleanedTopic = item['topic'].replace(/\r?\n/g, ' ').trim();
          if (cleanedTopic !== '' && codePointLen(cleanedTopic) <= 64) {
            topic = cleanedTopic;
          }
        }
      }

      let title: string | undefined;
      if (item['title'] !== undefined && item['title'] !== null) {
        if (typeof item['title'] !== 'string') {
          warnings.push(`${base}/title: 非字符串，已忽略`);
        } else {
          const cleanedTitle = item['title'].replace(/\r?\n/g, ' ').trim();
          if (cleanedTitle !== '') {
            title = clipCodePoints(cleanedTitle, 28);
          }
        }
      }

      let tags: string[] | undefined;
      if (item['tags'] !== undefined && item['tags'] !== null) {
        if (!Array.isArray(item['tags'])) {
          warnings.push(`${base}/tags: 非数组，已忽略`);
        } else {
          const cleanedTags: string[] = [];
          for (const rawT of item['tags']) {
            if (typeof rawT !== 'string') {
              warnings.push(`${base}/tags: 含非字符串项，已忽略`);
              continue;
            }
            const t = clipCodePoints(rawT.replace(/\r?\n/g, ' ').trim(), 24);
            if (t !== '' && !cleanedTags.includes(t)) cleanedTags.push(t);
            if (cleanedTags.length >= 8) break;
          }
          if (cleanedTags.length > 0) tags = cleanedTags;
        }
      }

      episodes.push(
        Object.freeze({
          summary,
          emotionTag,
          sourceEventIds: Object.freeze(sourceEventIds),
          ...(topic !== undefined ? { topic } : {}),
          ...(title !== undefined ? { title } : {}),
          ...(tags !== undefined ? { tags: Object.freeze(tags) } : {}),
        }),
      );
    }
  }

  const profileUpdates: DistilledProfileUpdate[] = [];
  if (rawProfiles !== null) {
    if (rawProfiles.length > MAX_DISTILL_PROFILE_UPDATES) {
      warnings.push(`/profileUpdates: 超过 ${MAX_DISTILL_PROFILE_UPDATES} 条，已截断`);
    }
    const prLimit = Math.min(rawProfiles.length, MAX_DISTILL_PROFILE_UPDATES);
    for (let i = 0; i < prLimit; i += 1) {
      const item = rawProfiles[i];
      const base = `/profileUpdates/${i}`;
      if (!isPlainObject(item)) {
        warnings.push(`${base}: 非对象条目，已跳过`);
        continue;
      }
      for (const k of Object.keys(item)) {
        if (FORBIDDEN_SELF_SCORE_KEYS.has(k)) {
          diagnostics.push(`${base}/${k}: 禁止模型自填评分或可信度字段`);
        } else if (!PROFILE_UPDATE_KEYS.has(k)) {
          warnings.push(`${base}/${k}: 忽略冗余字段`);
        }
      }
      const key = normalizeProfileKeyCandidate(item['key']);
      if (!PROFILE_KEY_PATTERN.test(key)) {
        warnings.push(`${base}/key: 格式非法（${key}），已跳过该条`);
        continue;
      }
      const category = normalizeProfileCategory(item['category']);
      if (category === null) {
        warnings.push(`${base}/category: 不在允许类别内（${String(item['category'])}），已跳过该条`);
        continue;
      }
      if (category !== item['category']) {
        warnings.push(`${base}/category: 已将 "${String(item['category'])}" 归并为 "${category}"`);
      }
      let value = typeof item['value'] === 'string' ? item['value'].replace(/\r?\n/g, ' ').trim() : '';
      if (value === '') {
        warnings.push(`${base}/value: 为空，已跳过该条`);
        continue;
      }
      if (codePointLen(value) > MAX_PROFILE_VALUE_CHARS) {
        value = clipCodePoints(value, MAX_PROFILE_VALUE_CHARS);
        warnings.push(`${base}/value: 超过 ${MAX_PROFILE_VALUE_CHARS} 字，已截断`);
      }
      const sourceEventId = normalizeSourceIdToken(item['sourceEventId']);
      if (sourceEventId === '') {
        warnings.push(`${base}/sourceEventId: 缺失或为空，已跳过该条`);
        continue;
      }
      profileUpdates.push(
        Object.freeze({
          key,
          category,
          value,
          sourceEventId,
        }),
      );
    }
  }

  const worldNotes: DistilledWorldNote[] = [];
  if (rawWorldNotes !== null) {
    if (rawWorldNotes.length > MAX_DISTILL_WORLD_NOTES) {
      warnings.push(`/worldNotes: 超过 ${MAX_DISTILL_WORLD_NOTES} 条，已截断`);
    }
    const wnLimit = Math.min(rawWorldNotes.length, MAX_DISTILL_WORLD_NOTES);
    for (let i = 0; i < wnLimit; i += 1) {
      const item = rawWorldNotes[i];
      const base = `/worldNotes/${i}`;
      if (!isPlainObject(item)) {
        warnings.push(`${base}: 非对象条目，已跳过`);
        continue;
      }
      for (const k of Object.keys(item)) {
        if (FORBIDDEN_SELF_SCORE_KEYS.has(k)) {
          diagnostics.push(`${base}/${k}: 禁止模型自填评分或可信度字段`);
        } else if (!WORLD_NOTE_KEYS.has(k)) {
          warnings.push(`${base}/${k}: 忽略冗余字段`);
        }
      }
      const key = normalizeWorldNoteKeyCandidate(item['key']);
      if (!WORLD_NOTE_KEY_RE.test(key)) {
        warnings.push(`${base}/key: 格式非法（${key}），已跳过该条`);
        continue;
      }
      let action = item['action'];
      if (action === undefined && typeof item['value'] === 'string' && item['value'].trim() !== '') {
        action = 'upsert';
        warnings.push(`${base}/action: 缺省，按 upsert 处理`);
      }
      if (action !== 'upsert' && action !== 'remove') {
        warnings.push(`${base}/action: 必须为 upsert 或 remove，已跳过该条`);
        continue;
      }
      let value: string | null = null;
      if (action === 'upsert') {
        let rawVal =
          typeof item['value'] === 'string'
            ? item['value']
                .replace(/[\r\n\u0085\u2028\u2029\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ')
                .trim()
            : '';
        if (rawVal === '') {
          warnings.push(`${base}/value: upsert 时为空，已跳过该条`);
          continue;
        }
        if (codePointLen(rawVal) > MAX_WORLD_NOTE_VALUE_CHARS) {
          rawVal = clipCodePoints(rawVal, MAX_WORLD_NOTE_VALUE_CHARS);
          warnings.push(`${base}/value: 超过 ${MAX_WORLD_NOTE_VALUE_CHARS} 字，已截断`);
        }
        value = rawVal;
      } else if (item['value'] !== undefined && item['value'] !== null && typeof item['value'] !== 'string') {
        warnings.push(`${base}/value: remove 时值类型异常，已忽略`);
      }

      worldNotes.push(Object.freeze({ key, action, value }));
    }
  }

  if (diagnostics.length > 0) {
    return {
      ok: false,
      reason: `提炼输出未通过 Schema 校验（${diagnostics.length} 项）`,
      diagnostics,
    };
  }

  const rawItemCount =
    (rawEpisodes?.length ?? 0) + (rawProfiles?.length ?? 0) + (rawWorldNotes?.length ?? 0);
  const validItemCount = episodes.length + profileUpdates.length + worldNotes.length;
  if (rawItemCount > 0 && validItemCount === 0) {
    return {
      ok: false,
      reason: '提炼输出中所有条目均未通过校验',
      diagnostics: warnings.length > 0 ? warnings : ['所有条目均无效'],
    };
  }

  return {
    ok: true,
    output: Object.freeze({
      schemaVersion: DISTILL_SCHEMA_VERSION,
      episodes: Object.freeze(episodes),
      profileUpdates: Object.freeze(profileUpdates),
      worldNotes: Object.freeze(worldNotes),
    }),
    ...(warnings.length > 0 ? { warnings: Object.freeze(warnings) } : {}),
  };
}

/**
 * 溯源 ID 规范化查找：
 *   1. 按原文精确匹配已发送事件；
 *   2. 剥离可选外层方括号 `[...]` 与单个前导 `ev:`（大小写不敏感）后精确匹配；
 *   3. 若传入 `shortIdToEventId`，支持批内短编号（`E1`、`e1`、`[E1]`、`ev:E1` 或纯正整数行号 `1`/`#1`）；
 *   4. 若仍未命中且为 >=8 位十六进制 UUID 前缀（允许尾部 `...`/`-`），仅在唯一命中时解析为对应完整 eventId。
 */
export function resolveSentEventSource(
  rawEventId: string,
  sentByEventId: ReadonlyMap<string, readonly SessionBufferItem[]>,
  shortIdToEventId?: ReadonlyMap<string, string>,
): { readonly eventId: string; readonly items: readonly SessionBufferItem[] } | null {
  const resolveDirect = (
    id: string,
  ): { readonly eventId: string; readonly items: readonly SessionBufferItem[] } | null => {
    const items = sentByEventId.get(id);
    return items !== undefined && items.length > 0 ? { eventId: id, items } : null;
  };

  const direct = resolveDirect(rawEventId);
  if (direct !== null) return direct;

  let candidate = rawEventId.trim();
  if (candidate !== '' && candidate !== rawEventId) {
    const trimmedMatch = resolveDirect(candidate);
    if (trimmedMatch !== null) return trimmedMatch;
  }

  if (candidate.startsWith('[') && candidate.endsWith(']')) {
    candidate = candidate.slice(1, -1).trim();
    if (candidate !== '' && candidate !== rawEventId) {
      const bracketMatched = resolveDirect(candidate);
      if (bracketMatched !== null) return bracketMatched;
    }
  }

  let hadEvPrefix = false;
  if (/^ev:/i.test(candidate)) {
    hadEvPrefix = true;
    candidate = candidate.slice(3).trim();
  }
  if (candidate === '') {
    return null;
  }

  if (candidate !== rawEventId) {
    const matched = resolveDirect(candidate);
    if (matched !== null) return matched;
  }

  if (hadEvPrefix && /^ev:/i.test(candidate)) {
    return null;
  }

  if (shortIdToEventId !== undefined) {
    let realId = shortIdToEventId.get(candidate.toUpperCase());
    if (realId === undefined) {
      const lineMatch = /^#?([1-9]\d*)$/.exec(candidate);
      if (lineMatch !== null) {
        realId = shortIdToEventId.get(`E${lineMatch[1]!}`);
      }
    }
    if (realId !== undefined) {
      const shortMatched = resolveDirect(realId);
      if (shortMatched !== null) return shortMatched;
    }
  }

  const hexPrefix = candidate.replace(/(?:\.{2,}|-+)$/, '');
  if (/^[0-9a-f]{8}[0-9a-f-]*$/i.test(hexPrefix)) {
    const lowerPrefix = hexPrefix.toLowerCase();
    let matchedKey: string | null = null;
    for (const key of sentByEventId.keys()) {
      if (key.toLowerCase().startsWith(lowerPrefix)) {
        if (matchedKey !== null) {
          return null;
        }
        matchedKey = key;
      }
    }
    if (matchedKey !== null) {
      return resolveDirect(matchedKey);
    }
  }

  return null;
}

export interface BuildDistillPromptResult {
  readonly assembly: PromptAssembly;
  readonly sentItems: readonly SessionBufferItem[];
  readonly shortIdToEventId: ReadonlyMap<string, string>;
}

/** 构造提炼 Prompt，并在超出预算时从最旧条目裁剪，精确返回实际送入模型的事件集合与短编号映射。 */
export function buildDistillPrompt(input: {
  readonly identityText: string;
  readonly batch: DistillBatch;
  readonly existingProfile: readonly MemoryProfileItem[];
  readonly maxInputTokens: number;
}): BuildDistillPromptResult {
  const identitySnippet = clipCodePoints(input.identityText.trim(), MAX_IDENTITY_PROMPT_CHARS);
  const systemText = [
    '请以你自己的第一人称视角与关注点，回想并整理刚才这场刚结束或阶段性结算的游玩经历，挑出你真正在乎、值得日后提起的事，写进结构化长期记忆：',
    identitySnippet !== '' ? `[你的自我认知与性格摘要]\n${identitySnippet}` : '',
    [
      '[输出协议 — 必须严格输出单个 JSON 对象，不得包含额外说明]',
      '字段仅允许：schemaVersion、episodes、profileUpdates、worldNotes。',
      `1. schemaVersion 固定为 "${DISTILL_SCHEMA_VERSION}"。`,
      '2. episodes（0..3 条）：只记录从你自己的视角看真正值得日后提起的高光/难忘共同经历与用户共同故事；平淡局返回 []。每条含 summary（≤160字）、emotionTag（可选简短情绪词或 null）、sourceEventIds（非空数组，填写下方列表中的短编号，如 [E1] 填 "E1"，也兼容原始事件 ID），并可选附带 topic（简短层级主题如 story/coop、story/build）、title（≤24字短标题）与 tags（1–4个关键词）便于多级检索。summary 与 emotionTag 应体现你在乎的细节与真实感受，使用自然回忆口吻，不要写成干巴巴的流水账或第三人称工单腔，也不要写入内部代码、工具名或错误码。严禁输出 importance / salienceCount / trustKind 等自评字段。',
      '3. profileUpdates（0..4 条）：仅提炼你在意的用户称呼偏好、沟通习惯、相处关系与默契、作息、禁忌或长期游玩与协作偏好等新认知或覆盖更新。每条仅含 key（^[a-z0-9_.-]{2,48}$）、category（preference|play_style|schedule|taboo|relationship）、value（≤200字，用自然陈述，不写调试术语）、sourceEventId（填写下方列表中的短编号，如 "E1"；不要引用标有 episode-only 的条目）。严禁输出 confidence / trustKind。',
      '4. worldNotes（0..5 条）：仅限当前世界的纯功能性备忘（据点/进度/布局/线索等，与伙伴情感无关），每条仅需 key（2-64 字符小写字母/数字/_ . -，支持单 / 层次命名空间前缀，如 bases/...、containers/...、landmarks/...、social/...）、action（upsert|remove）、value（upsert 时≤240字），不需要写 sourceEventId 等额外字段。value 必须使用自然的人类/玩家备忘口吻，严禁写入带下划线的内部行为/脚本名、工具名、模式名、英文错误码或工程排障笔记；只写自然可读的世界备忘，例如「东边山脚小屋放了工作台和备用箱」；不要把功能备忘写进 episodes 或 profileUpdates。',
      '[提炼护栏 — 严禁固化瞬时能力限制与消极等待规矩]',
      '- 严禁将任何临时性接口/工具/交互范围受限导致的单次操作失败（如“某功能暂不可用”“当前超出作用范围”），以及消极停滞或等指令变通规矩（如“遇缺口原地等待”“无指令不主动推进”）写入持久 `profileUpdates`（`profile_kv`）、`episodes` 或 `worldNotes`。',
      '- 严格区分「跨会话长期稳定偏好」与「一次性汇合/赶路/临时禁止动作指令」：严禁把玩家在特定瞬间说的“快过来”“先别动”“先别造某某”等无语境临时约束提炼为永久无适用前提的 `profileUpdates` 条目；仅当玩家跨场景明确表达长期偏好、相处约定或固定禁忌时才可写入 `profileUpdates`。',
      '- 玩法规则、当前可用工具与实时环境边界统一以实时世界视野与游玩指引手册（Playbook）为准；记忆层只保留人与伙伴的关系偏好、沟通习惯、共同经历与纯世界功能事实。',
    ].join('\n'),
  ]
    .filter((s) => s !== '')
    .join('\n\n');

  const durationMin = Math.max(0, Math.round((input.batch.endedAtMs - input.batch.startedAtMs) / 60_000));
  const metaHeader = [
    `[会话元信息]`,
    `- gameId: ${input.batch.gameId}`,
    `- worldLabel: ${input.batch.worldLabel}`,
    `- trigger: ${input.batch.reason} (batch #${input.batch.batchIndex})`,
    `- durationMinutes: ${durationMin}`,
  ].join('\n');

  const profileLines =
    input.existingProfile.length === 0
      ? ''
      : [
          '[当前已有动态画像（仅作对比，无变化不必重复输出）]',
          ...input.existingProfile.map((p) => `- ${p.profileKey} (${p.category}): ${p.valueText}`),
        ].join('\n');

  const buildShortIdMaps = (items: readonly SessionBufferItem[]) => {
    const eventIdToShortId = new Map<string, string>();
    const shortIdToEventId = new Map<string, string>();
    let seq = 0;
    for (const it of items) {
      if (!eventIdToShortId.has(it.eventId)) {
        seq += 1;
        const shortId = `E${seq}`;
        eventIdToShortId.set(it.eventId, shortId);
        shortIdToEventId.set(shortId, it.eventId);
      }
    }
    return { eventIdToShortId, shortIdToEventId };
  };

  const renderItem = (
    item: SessionBufferItem,
    shortId: string,
    episodeOnlyEventIds: ReadonlySet<string>,
  ): string => {
    const tags: string[] = [item.sourceKind, item.salience];
    if (item.isReflex) tags.push('reflex');
    if (item.isNote) tags.push('note');
    if (item.memoryHint && item.memoryHint !== 'none') tags.push(item.memoryHint);
    if (episodeOnlyEventIds.has(item.eventId)) tags.push('episode-only');
    return `[${shortId}] (${tags.join('/')}) ${item.text}`;
  };

  // 从完整条目开始，若超预算则优先舍弃最早的低优先级条目
  const selected = [...input.batch.items];
  const composeUser = (items: readonly SessionBufferItem[]): string => {
    const hasDerivableTrust = new Set<string>();
    for (const it of items) {
      if (deriveTrustKindForItem(it) !== null) {
        hasDerivableTrust.add(it.eventId);
      }
    }
    const episodeOnlyEventIds = new Set<string>();
    for (const it of items) {
      if (!hasDerivableTrust.has(it.eventId)) {
        episodeOnlyEventIds.add(it.eventId);
      }
    }
    const { eventIdToShortId } = buildShortIdMaps(items);
    const parts = [metaHeader];
    if (profileLines !== '') parts.push(profileLines);
    parts.push(
      '[本批次事件列表]',
      ...items.map((it) => renderItem(it, eventIdToShortId.get(it.eventId)!, episodeOnlyEventIds)),
    );
    return parts.join('\n\n');
  };

  const measure = (userText: string): number =>
    estimateApproxTokens(systemText) + estimateApproxTokens(userText);

  if (
    typeof input.maxInputTokens !== 'number' ||
    !Number.isFinite(input.maxInputTokens) ||
    input.maxInputTokens < 0
  ) {
    throw new WispError('CONTEXT_BUDGET_FAILURE', 'memory-distill 预算上限非法', {
      maxInputTokens: input.maxInputTokens,
      meter: APPROX_TOKEN_METER,
    });
  }

  let userText = composeUser(selected);
  while (measure(userText) > input.maxInputTokens && selected.length > MIN_DISTILL_ITEMS) {
    // 找到最旧的非高显著条目移除；全为高显著时移最旧一条
    let dropIdx = selected.findIndex((it) => !isHighSalienceItem(it));
    if (dropIdx < 0) dropIdx = 0;
    selected.splice(dropIdx, 1);
    userText = composeUser(selected);
  }

  const totalUnits = measure(userText);
  if (totalUnits > input.maxInputTokens) {
    throw new WispError('CONTEXT_BUDGET_FAILURE', 'memory-distill 输入超出预算上限', {
      totalUnits,
      maxInputTokens: input.maxInputTokens,
      meter: APPROX_TOKEN_METER,
    });
  }

  const { shortIdToEventId } = buildShortIdMaps(selected);
  const messages = [
    { role: 'system' as const, content: systemText },
    { role: 'user' as const, content: userText },
  ];

  const assembly: PromptAssembly = {
    messages,
    segments: [
      {
        name: 'system',
        beforeUnits: estimateApproxTokens(systemText),
        afterUnits: estimateApproxTokens(systemText),
        truncated: false,
        retainedEnvelopeIds: [],
      },
      {
        name: 'memory',
        beforeUnits: estimateApproxTokens(userText),
        afterUnits: estimateApproxTokens(userText),
        truncated: selected.length < input.batch.items.length,
        retainedEnvelopeIds: [...new Set(selected.map((it) => it.eventId))],
      },
    ],
    totalUnits,
    maxInputTokens: input.maxInputTokens,
  };

  return { assembly, sentItems: Object.freeze(selected), shortIdToEventId };
}

export class SessionDistiller {
  readonly #deps: SessionDistillerDeps;
  readonly #committedBatches = new Set<string>();
  readonly #inFlightBatches = new Set<string>();
  readonly #sessionWatermarks = new Map<string, number>();
  readonly #entityChains = new Map<string, Promise<unknown>>();
  readonly #queuedCountByEntity = new Map<string, number>();
  readonly #activeRequests = new Map<string, Set<string>>();
  readonly #retryTimers = new Map<string, Set<{ readonly timer: NodeJS.Timeout; readonly cancel: () => void }>>();
  readonly #entityCancelGen = new Map<string, number>();
  #cancelled = false;

  constructor(deps: SessionDistillerDeps) {
    this.#deps = deps;
  }

  /** 取消某实体的在飞与退避中的提炼任务（用于暂停/删除实体）。 */
  cancelEntity(entityId: string, reason = 'entity-cancelled'): void {
    this.#entityCancelGen.set(entityId, (this.#entityCancelGen.get(entityId) ?? 0) + 1);
    const timers = this.#retryTimers.get(entityId);
    if (timers !== undefined) {
      this.#retryTimers.delete(entityId);
      for (const entry of timers) {
        clearTimeout(entry.timer);
        entry.cancel();
      }
    }
    const reqs = this.#activeRequests.get(entityId);
    if (reqs !== undefined) {
      for (const reqId of [...reqs]) {
        this.#deps.scheduler.cancel(reqId, reason);
      }
    }
  }

  cancelAll(): void {
    this.#cancelled = true;
    for (const entityId of [...this.#retryTimers.keys()]) {
      this.cancelEntity(entityId, 'distiller-cancelled');
    }
    for (const entityId of [...this.#activeRequests.keys()]) {
      this.cancelEntity(entityId, 'distiller-cancelled');
    }
  }

  isCommitted(entityId: string, sessionId: string, batchIndex: number): boolean {
    return this.#committedBatches.has(`${entityId}:${sessionId}:${batchIndex}`);
  }

  #rememberCommitted(batchKey: string): void {
    this.#committedBatches.add(batchKey);
    if (this.#committedBatches.size > MAX_COMMITTED_TRACK) {
      const oldest = this.#committedBatches.values().next().value;
      if (oldest !== undefined) this.#committedBatches.delete(oldest);
    }
  }

  /**
   * 把一次 `memory-distill` 的思考过程写成该实体专属的一条转录。
   *
   * 硬边界（任务书 §3）：
   *   - 只写 `recorder.record(entityId, ...)` → `entities/<id>/transcripts/<bootId>.jsonl`；
   *   - 绝不写 `memory.db`、全局指标、日志或公屏；
   *   - best-effort：失败只报告，不影响提炼结论。
   *
   * 开关关闭时**完全不执行**（不构建、不写盘、不产生任何额外字段）。
   */
  async #recordDistillReasoningTrace(
    entityId: string,
    runtime: DistillEntityRuntime,
    settled: {
      readonly rawText: string | null;
      readonly reasoning: string | null;
      readonly requestId: string | null;
      readonly usage: unknown;
      /** 调度层没给出 requestId 时的兜底标识（提炼批次本身是可定位的）。 */
      readonly fallbackRequestId: string;
      /** 这条转录的结果码（成功 / 各类失败）。 */
      readonly resultCode: string;
      /** 实际随本次提炼 prompt 送出的去重 eventId 集合。 */
      readonly sentEventIds: readonly string[];
    },
  ): Promise<void> {
    const recorder = this.#deps.recorder;
    if (recorder === undefined) return;
    if (this.#deps.shouldCaptureReasoning?.() !== true) return;
    const bootId = this.#deps.bootId;
    if (bootId === undefined || bootId === '') return;

    const requestId = settled.requestId ?? settled.fallbackRequestId;
    const nowMs = (this.#deps.now ?? (() => Date.now()))();
    const assistantBound = boundTraceText(
      settled.rawText ?? '',
      ASSISTANT_TEXT_TRACE_MAX_CHARS,
    );

    try {
      await recorder.record(entityId, {
        schemaVersion: 1,
        bootId,
        requestId,
        entityId,
        taskType: 'memory-distill',
        providerId: runtime.config.model.providerId,
        modelId: runtime.config.model.modelId,
        paramsSnapshot: { ...runtime.config.model.params },
        configVersion: runtime.config.configVersion,
        runEpoch: runtime.stamp.runEpoch,
        controlEpoch: runtime.stamp.controlEpoch,
        personaFingerprint: runtime.config.persona.fingerprint,
        systemConstraintsVersion: this.#deps.systemConstraintsVersion ?? '',
        assemblyOrderVersion: this.#deps.assemblyOrderVersion ?? '',
        meter: APPROX_TOKEN_METER,
        sentEventIds: settled.sentEventIds,
        resultCode: settled.resultCode,
        usage: settled.usage,
        // 提炼 prompt 本身含整段会话摘要，不在此重复落盘：诊断要的是"模型想了什么"，
        // 不是第二份会话正文。正文归属纪律见任务书 §3 第 1 条。
        prompt: null,
        rawResponse: settled.rawText === null ? null : assistantBound.text,
        segments: [],
        recordedAtMs: nowMs,
        reasoningSteps: [
          buildReasoningTraceStep({
            step: 0,
            requestId,
            phase: 'distill',
            providerId: runtime.config.model.providerId,
            modelId: runtime.config.model.modelId,
            reasoning: settled.reasoning,
            assistantText: settled.rawText ?? '',
            toolCalls: [],
            stopReason: settled.rawText === null ? 'error' : 'end_turn',
            usage: settled.usage,
            recordedAtMs: nowMs,
          }),
        ],
      });
    } catch (err: unknown) {
      // 不静默伪装：诊断写入失败要能在日志里看见，但它不能影响提炼结果。
      this.#deps.onLog?.(
        `[distiller] ${entityId} 思考过程转录写入失败：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  #trackRequest(entityId: string, requestId: string): () => void {
    let set = this.#activeRequests.get(entityId);
    if (set === undefined) {
      set = new Set<string>();
      this.#activeRequests.set(entityId, set);
    }
    set.add(requestId);
    return () => {
      const cur = this.#activeRequests.get(entityId);
      if (cur === undefined) return;
      cur.delete(requestId);
      if (cur.size === 0) this.#activeRequests.delete(entityId);
    };
  }

  #sleepCancellable(entityId: string, delayMs: number, expectedGen: number): Promise<boolean> {
    if (this.#cancelled || (this.#entityCancelGen.get(entityId) ?? 0) !== expectedGen) {
      return Promise.resolve(false);
    }
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (ok: boolean): void => {
        if (settled) return;
        settled = true;
        const set = this.#retryTimers.get(entityId);
        if (set !== undefined) {
          set.delete(entry);
          if (set.size === 0) this.#retryTimers.delete(entityId);
        }
        resolve(ok);
      };
      const timer = setTimeout(() => done(true), Math.max(10, delayMs));
      timer.unref?.();
      const entry = { timer, cancel: () => done(false) };
      let set = this.#retryTimers.get(entityId);
      if (set === undefined) {
        set = new Set();
        this.#retryTimers.set(entityId, set);
      }
      set.add(entry);
    });
  }

  /**
   * 生产异步入队入口：按实体串行排队并启用有界退避重试（遇 priority-yield / concurrency 暂满不丢批）。
   * 单实体最多排队 MAX_QUEUED_PER_ENTITY 个批次，超限时拒绝新批次以防无界堆积。
   */
  enqueue(batch: DistillBatch, options: DistillOptions = {}): Promise<DistillOutcome> {
    const queued = this.#queuedCountByEntity.get(batch.entityId) ?? 0;
    if (queued >= MAX_QUEUED_PER_ENTITY) {
      this.#deps.onLog?.(
        `[distiller] ${batch.entityId} 提炼队列已满（${queued}/${MAX_QUEUED_PER_ENTITY}），放弃新批次`,
      );
      return Promise.resolve({
        ok: false,
        status: 'scheduler-rejected',
        episodesWritten: 0,
        profileUpdated: 0,
        worldNotesUpdated: 0,
        reason: `实体提炼队列已满（上限 ${MAX_QUEUED_PER_ENTITY}）`,
      });
    }
    return this.distillBatch(batch, {
      maxYieldRetries: options.maxYieldRetries ?? DEFAULT_ENQUEUE_MAX_YIELD_RETRIES,
      ...(options.retryDelayMs === undefined ? {} : { retryDelayMs: options.retryDelayMs }),
    });
  }

  /** 对单个游玩批次执行异步提炼（按实体串行、防空跑、幂等、低优调度、强溯源、Fence 落库）。 */
  async distillBatch(batch: DistillBatch, options: DistillOptions = {}): Promise<DistillOutcome> {
    if (this.#cancelled) {
      return {
        ok: false,
        status: 'cancelled',
        episodesWritten: 0,
        profileUpdated: 0,
        worldNotesUpdated: 0,
        reason: 'distiller 已取消',
      };
    }

    if (batch.items.length < MIN_DISTILL_ITEMS) {
      return {
        ok: true,
        status: 'skipped-too-few',
        episodesWritten: 0,
        profileUpdated: 0,
        worldNotesUpdated: 0,
        reason: `批次条目不足（${batch.items.length} < ${MIN_DISTILL_ITEMS}）`,
      };
    }

    const batchKey = `${batch.entityId}:${batch.sessionId}:${batch.batchIndex}`;
    if (this.#committedBatches.has(batchKey) || this.#inFlightBatches.has(batchKey)) {
      return {
        ok: true,
        status: 'skipped-duplicate',
        episodesWritten: 0,
        profileUpdated: 0,
        worldNotesUpdated: 0,
        reason: `批次已提交或进行中：${batchKey}`,
      };
    }

    this.#inFlightBatches.add(batchKey);
    const entityId = batch.entityId;
    this.#queuedCountByEntity.set(entityId, (this.#queuedCountByEntity.get(entityId) ?? 0) + 1);

    const prev = this.#entityChains.get(entityId) ?? Promise.resolve();
    const run = prev
      .catch(() => undefined)
      .then(() => this.#executeBatchSerialized(batch, batchKey, options));
    const tail = run.catch(() => undefined);
    this.#entityChains.set(entityId, tail);

    try {
      return await run;
    } finally {
      this.#inFlightBatches.delete(batchKey);
      const nextCount = (this.#queuedCountByEntity.get(entityId) ?? 1) - 1;
      if (nextCount <= 0) this.#queuedCountByEntity.delete(entityId);
      else this.#queuedCountByEntity.set(entityId, nextCount);
      if (this.#entityChains.get(entityId) === tail) {
        this.#entityChains.delete(entityId);
      }
    }
  }

  async #executeBatchSerialized(
    batch: DistillBatch,
    batchKey: string,
    options: DistillOptions,
  ): Promise<DistillOutcome> {
    const liveTrace = this.#deps.liveTrace;
    const nowFn = this.#deps.now ?? (() => Date.now());
    const distillTurnId = `distill:${batch.sessionId}:${String(batch.batchIndex)}`;
    const traceState = { started: false };
    try {
      const outcome = await this.#executeBatchSerializedInner(
        batch,
        batchKey,
        options,
        distillTurnId,
        traceState,
      );
      if (liveTrace !== undefined && traceState.started) {
        const finalStatus =
          outcome.status === 'committed'
            ? 'completed'
            : outcome.status === 'cancelled' ||
                outcome.status === 'dropped-stale' ||
                outcome.status === 'dropped-inactive'
              ? 'aborted'
              : 'failed';
        const finalText =
          outcome.status === 'committed'
            ? `提炼完成：新增 ${String(outcome.episodesWritten)} 条经历、更新 ${String(outcome.profileUpdated)} 项画像、${String(outcome.worldNotesUpdated)} 条笔记`
            : null;
        liveTrace.endTurn({
          entityId: batch.entityId,
          turnId: distillTurnId,
          status: finalStatus,
          finishedAtMs: nowFn(),
          finalText,
          errorMessage: outcome.ok ? null : (outcome.reason ?? outcome.status),
        });
      }
      return outcome;
    } catch (err: unknown) {
      if (liveTrace !== undefined && traceState.started) {
        liveTrace.endTurn({
          entityId: batch.entityId,
          turnId: distillTurnId,
          status: 'failed',
          finishedAtMs: nowFn(),
          errorMessage: err instanceof Error ? err.message : String(err),
        });
      }
      throw err;
    }
  }

  async #executeBatchSerializedInner(
    batch: DistillBatch,
    batchKey: string,
    options: DistillOptions,
    distillTurnId: string,
    traceState: { started: boolean },
  ): Promise<DistillOutcome> {
    if (this.#cancelled) {
      return {
        ok: false,
        status: 'cancelled',
        episodesWritten: 0,
        profileUpdated: 0,
        worldNotesUpdated: 0,
        reason: 'distiller 已取消',
      };
    }

    if (this.#committedBatches.has(batchKey)) {
      return {
        ok: true,
        status: 'skipped-duplicate',
        episodesWritten: 0,
        profileUpdated: 0,
        worldNotesUpdated: 0,
        reason: `批次已提交：${batchKey}`,
      };
    }

    if (!this.#deps.gate.running) {
      return {
        ok: false,
        status: 'dropped-inactive',
        episodesWritten: 0,
        profileUpdated: 0,
        worldNotesUpdated: 0,
        reason: `内核 gate=${this.#deps.gate.phase}`,
      };
    }

    const initialRuntime = this.#deps.getEntityRuntime(batch.entityId);
    if (initialRuntime === null || initialRuntime.status !== 'active') {
      return {
        ok: false,
        status: 'dropped-inactive',
        episodesWritten: 0,
        profileUpdated: 0,
        worldNotesUpdated: 0,
        reason: `实体不可用（${initialRuntime?.status ?? 'missing'}）`,
      };
    }

    const capturedStamp = initialRuntime.stamp;
    const capturedCancelGen = this.#entityCancelGen.get(batch.entityId) ?? 0;
    const isLivenessCurrent = (): { readonly ok: boolean; readonly reason?: string } => {
      if (this.#cancelled) return { ok: false, reason: 'distiller 已取消' };
      if ((this.#entityCancelGen.get(batch.entityId) ?? 0) !== capturedCancelGen) {
        return { ok: false, reason: '实体提炼已被取消' };
      }
      if (!this.#deps.gate.running) return { ok: false, reason: `gate=${this.#deps.gate.phase}` };
      const live = this.#deps.getEntityRuntime(batch.entityId);
      if (live === null) return { ok: false, reason: '实体已移除' };
      if (live.status !== 'active') return { ok: false, reason: `实体状态为 ${live.status}` };
      if (live.stamp.bootId !== capturedStamp.bootId) return { ok: false, reason: 'bootId 变化' };
      if (live.stamp.runEpoch !== capturedStamp.runEpoch) {
        return { ok: false, reason: `runEpoch ${capturedStamp.runEpoch} → ${live.stamp.runEpoch}` };
      }
      if (live.stamp.controlEpoch !== capturedStamp.controlEpoch) {
        return {
          ok: false,
          reason: `controlEpoch ${capturedStamp.controlEpoch} → ${live.stamp.controlEpoch}`,
        };
      }
      return { ok: true };
    };

    const maxYieldRetries = Math.max(0, options.maxYieldRetries ?? 0);
    const fixedRetryDelayMs =
      options.retryDelayMs === undefined ? null : Math.max(10, options.retryDelayMs);
    const params = initialRuntime.config.model.params;
    let sentItems: readonly SessionBufferItem[] = [];
    let shortIdToEventId: ReadonlyMap<string, string> = new Map();
    let rawText: string | null = null;
    /** 提炼调用的推理片段（开关关闭时恒为 null，不参与任何后续判断）。 */
    let distillReasoning: string | null = null;
    let distillRequestId: string | null = null;
    let distillUsage: unknown = null;
    /** 失败时从异常上带出的推理片段与 requestId（重试会覆盖，保留最后一次）。 */
    let lastFailureReasoning: string | null = null;
    let lastFailureRequestId: string | null = null;

    /**
     * 提炼思考过程落盘（best-effort）。
     *
     * **成功与失败都要调**：解析失败、调度被拒、重试耗尽恰恰是最需要看
     * "模型想了什么"的场景。只在成功路径记录等于"最该排障的那一类丢得最干净"。
     */
    const writeReasoningTrace = async (resultCode: string): Promise<void> => {
      await this.#recordDistillReasoningTrace(batch.entityId, initialRuntime, {
        rawText,
        reasoning: rawText !== null ? distillReasoning : lastFailureReasoning,
        requestId: distillRequestId ?? lastFailureRequestId,
        usage: distillUsage,
        fallbackRequestId: `distill:${batch.sessionId}:${String(batch.batchIndex)}`,
        resultCode,
        sentEventIds: [...new Set(sentItems.map((it) => it.eventId))],
      });
    };

    for (let attempt = 0; ; attempt += 1) {
      sentItems = [];
      shortIdToEventId = new Map();
      rawText = null;
      distillReasoning = null;
      distillRequestId = null;
      distillUsage = null;
      lastFailureReasoning = null;
      lastFailureRequestId = null;

      const checkBefore = isLivenessCurrent();
      if (!checkBefore.ok) {
        return {
          ok: false,
          status: 'dropped-stale',
          episodesWritten: 0,
          profileUpdated: 0,
          worldNotesUpdated: 0,
          reason: `提炼已失效：${checkBefore.reason ?? ''}`,
        };
      }

      // 实体配置里可能是 `null`（自动跟随模型），而调度器的
      // `contextWindowTokens` / `maxInputTokens` 都必须是**有限正整数** ——
      // 在这里解析一次，之后不再出现 `number | null` 传下去。
      const resolvedWindow =
        params.contextWindowTokens === null
          ? (this.#deps.resolveContextWindow?.({
              entityId: batch.entityId,
              providerId: initialRuntime.config.model.providerId,
              modelId: initialRuntime.config.model.modelId,
              explicitContextWindowTokens: null,
            }) ?? { tokens: FALLBACK_CONTEXT_WINDOW_TOKENS, source: 'fallback' as const })
          : { tokens: params.contextWindowTokens, source: 'explicit' as const };
      const entityWindowTokens = resolvedWindow.tokens;
      const policyCap = this.#deps.maxInputTokens ?? null;
      const effectiveMaxInputTokens =
        policyCap !== null && Number.isFinite(policyCap) && policyCap > 0
          ? Math.min(entityWindowTokens, policyCap)
          : entityWindowTokens;

      const liveTrace = this.#deps.liveTrace;
      const nowFn = this.#deps.now ?? (() => Date.now());
      const effectiveReasoningEffort = resolveSceneReasoningEffort(params, 'distill');
      let untrack: (() => void) | null = null;
      try {
        if (liveTrace !== undefined && !traceState.started) {
          const triggerLabel =
            batch.worldLabel && batch.worldLabel.trim() !== ''
              ? `提炼「${batch.worldLabel.trim()}」会话（${String(batch.items.length)} 条）`
              : `提炼会话记录（${String(batch.items.length)} 条）`;
          liveTrace.startTurn({
            turnId: distillTurnId,
            entityId: batch.entityId,
            loopId: distillTurnId,
            loopKind: 'memory-distill',
            displayName: '记忆提炼',
            sourceKind: 'memory-distill',
            triggerSummary: triggerLabel,
            modelId: initialRuntime.config.model.modelId,
            startedAtMs: nowFn(),
          });
          liveTrace.startStep({
            entityId: batch.entityId,
            turnId: distillTurnId,
            stepIndex: 0,
            phase: 'distill',
            modelId: initialRuntime.config.model.modelId,
            reasoningEffort: effectiveReasoningEffort,
            startedAtMs: nowFn(),
          });
          traceState.started = true;
        } else if (liveTrace !== undefined && traceState.started) {
          liveTrace.resetStep(batch.entityId, distillTurnId, 0);
        }
        const submitted = this.#deps.scheduler.submit({
          entityId: batch.entityId,
          taskType: 'memory-distill',
          providerId: initialRuntime.config.model.providerId,
          modelId: initialRuntime.config.model.modelId,
          rootId: null,
          stamp: capturedStamp,
          entityPolicy: initialRuntime.entityPolicy,
          contextWindowTokens: entityWindowTokens,
          maxInputTokens: effectiveMaxInputTokens,
          maxOutputTokens: params.maxOutputTokens,
          ...(effectiveReasoningEffort !== null ? { reasoningEffort: effectiveReasoningEffort } : {}),
          timeoutMs: params.timeoutMs,
          ...(liveTrace !== undefined
            ? {
                onDelta: (delta) => {
                  if (delta.kind === 'reset') {
                    liveTrace.resetStep(batch.entityId, distillTurnId, 0);
                  } else if (delta.kind === 'reasoning') {
                    liveTrace.pushDelta(batch.entityId, distillTurnId, 0, 'reasoning', delta.text);
                  } else if (delta.kind === 'text') {
                    liveTrace.pushDelta(batch.entityId, distillTurnId, 0, 'text', delta.text);
                  }
                },
              }
            : {}),
          assemble: async () => {
            let existingProfile: readonly MemoryProfileItem[] = [];
            try {
              const recalled = await initialRuntime.handle.recall({
                query: '',
                maxFacts: 0,
                maxEpisodes: 0,
                recentEpisodeWindowMs: 0,
                maxProfileItems: 8,
              });
              existingProfile = recalled.profile;
            } catch {
              existingProfile = [];
            }
            const built = buildDistillPrompt({
              identityText: initialRuntime.persona.content.files['IDENTITY.md'],
              batch,
              existingProfile,
              maxInputTokens: effectiveMaxInputTokens,
            });
            sentItems = built.sentItems;
            shortIdToEventId = built.shortIdToEventId;
            return built.assembly;
          },
          validateStamp: () => {
            const check = isLivenessCurrent();
            if (!check.ok) {
              throw new WispError('KERNEL_HALTED', `提炼工作戳失效：${check.reason ?? ''}`, {
                entityId: batch.entityId,
              });
            }
          },
        });
        untrack = this.#trackRequest(batch.entityId, submitted.requestId);
        const settled = await submitted.done;
        rawText = settled.rawText;
        distillRequestId = settled.requestId;
        distillUsage = settled.usage;
        distillReasoning =
          typeof settled.reasoning === 'string' && settled.reasoning !== ''
            ? settled.reasoning
            : null;
        if (liveTrace !== undefined && traceState.started) {
          liveTrace.endStep({
            entityId: batch.entityId,
            turnId: distillTurnId,
            stepIndex: 0,
            status: 'completed',
            finishedAtMs: nowFn(),
            reasoning: distillReasoning,
            text: rawText,
          });
        }
        break;
      } catch (err: unknown) {
        const liveCheck = isLivenessCurrent();
        const cancelledOrHalted = err instanceof WispError && err.code === 'KERNEL_HALTED';
        const reason = err instanceof Error ? err.message : String(err);

        // 失败态同样可能已经拿到推理片段（网关在抛错前挂在内部 WeakMap 上）。
        // 保留最后一次尝试的片段：多次重试只有最后一次最接近"到底卡在哪"。
        const capturedFailureReasoning = readInternalCapturedReasoning(err);
        if (capturedFailureReasoning !== null && capturedFailureReasoning !== '') {
          lastFailureReasoning = capturedFailureReasoning;
        }
        if (err instanceof WispError) {
          const reqId = err.data['requestId'];
          if (typeof reqId === 'string' && reqId !== '') {
            lastFailureRequestId = reqId;
          }
        }

        if (!liveCheck.ok || cancelledOrHalted) {
          return {
            ok: false,
            status: 'dropped-stale',
            episodesWritten: 0,
            profileUpdated: 0,
            worldNotesUpdated: 0,
            reason,
          };
        }

        const scope = err instanceof WispError ? err.data['scope'] : undefined;
        const isYieldable =
          err instanceof WispError &&
          err.code === 'QUOTA_EXHAUSTED' &&
          (scope === 'priority-yield' || scope === 'concurrency');

        if (isYieldable && attempt < maxYieldRetries) {
          let waitMs: number;
          if (fixedRetryDelayMs !== null) {
            waitMs = fixedRetryDelayMs;
          } else {
            const expDelay = Math.min(
              DEFAULT_ENQUEUE_MAX_RETRY_DELAY_MS,
              DEFAULT_ENQUEUE_BASE_RETRY_DELAY_MS * 2 ** attempt,
            );
            const retryAtRaw = err.data['retryAtMs'];
            const nowMs = (this.#deps.now ?? (() => Date.now()))();
            const hintedDelay =
              typeof retryAtRaw === 'number' && Number.isFinite(retryAtRaw)
                ? Math.max(expDelay, retryAtRaw - nowMs)
                : expDelay;
            waitMs = Math.min(DEFAULT_ENQUEUE_MAX_RETRY_DELAY_MS, hintedDelay);
          }
          const resumed = await this.#sleepCancellable(batch.entityId, waitMs, capturedCancelGen);
          if (!resumed) {
            return {
              ok: false,
              status: 'dropped-stale',
              episodesWritten: 0,
              profileUpdated: 0,
              worldNotesUpdated: 0,
              reason: '退避重试期间提炼被取消',
            };
          }
          continue;
        }

        await writeReasoningTrace('scheduler-rejected');
        return {
          ok: false,
          status: 'scheduler-rejected',
          episodesWritten: 0,
          profileUpdated: 0,
          worldNotesUpdated: 0,
          reason,
        };
      } finally {
        untrack?.();
      }
    }

    const afterLlmCheck = isLivenessCurrent();
    if (!afterLlmCheck.ok) {
      return {
        ok: false,
        status: 'dropped-stale',
        episodesWritten: 0,
        profileUpdated: 0,
        worldNotesUpdated: 0,
        reason: `迟到提炼结果已丢弃：${afterLlmCheck.reason ?? ''}`,
      };
    }

    if (rawText === null) {
      await writeReasoningTrace('parse-failed');
      return {
        ok: false,
        status: 'parse-failed',
        episodesWritten: 0,
        profileUpdated: 0,
        worldNotesUpdated: 0,
        reason: '提炼模型返回空响应',
      };
    }

    const parsed = parseDistillOutput(rawText);
    if (!parsed.ok) {
      this.#deps.onLog?.(`[distiller] ${batch.entityId} 解析失败：${parsed.reason}`);
      await writeReasoningTrace('parse-failed');
      return {
        ok: false,
        status: 'parse-failed',
        episodesWritten: 0,
        profileUpdated: 0,
        worldNotesUpdated: 0,
        reason: parsed.reason,
        diagnostics: parsed.diagnostics,
      };
    }

    if (parsed.warnings !== undefined && parsed.warnings.length > 0) {
      this.#deps.onLog?.(
        `[distiller] ${batch.entityId} 解析兼容告警（${parsed.warnings.length} 项）：${parsed.warnings.slice(0, 4).join('；')}`,
      );
    }

    // 条目级强溯源校验 + 客观 salience_count / trust_kind 计算（坏条目降级过滤，不再一票整批作废）
    const sentByEventId = new Map<string, SessionBufferItem[]>();
    for (const item of sentItems) {
      const list = sentByEventId.get(item.eventId);
      if (list === undefined) sentByEventId.set(item.eventId, [item]);
      else list.push(item);
    }

    const provenanceRejectedReasons: string[] = [];
    const verifiedEpisodes: Array<{
      readonly episode: DistilledEpisode;
      readonly salienceCount: number;
    }> = [];
    for (const ep of parsed.output.episodes) {
      const normalizedIds: string[] = [];
      const seenNormalized = new Set<string>();
      let salienceCount = 0;
      for (const rawEvId of ep.sourceEventIds) {
        const resolved = resolveSentEventSource(rawEvId, sentByEventId, shortIdToEventId);
        if (resolved === null) {
          const reason = `episode 引用了未发送的事件来源：${sanitizeEventIdForLog(rawEvId)}`;
          provenanceRejectedReasons.push(reason);
          this.#deps.onLog?.(`[distiller] ${batch.entityId} 溯源告警（忽略无效来源）：${reason}`);
          continue;
        }
        if (!seenNormalized.has(resolved.eventId)) {
          seenNormalized.add(resolved.eventId);
          normalizedIds.push(resolved.eventId);
          if (resolved.items.some(isHighSalienceItem)) salienceCount += 1;
        }
      }
      if (normalizedIds.length > 0) {
        verifiedEpisodes.push({
          episode: Object.freeze({
            ...ep,
            sourceEventIds: Object.freeze(normalizedIds),
          }),
          salienceCount,
        });
      }
    }

    const verifiedProfiles: Array<{
      readonly patch: DistilledProfileUpdate;
      readonly trustKind: 'user_statement' | 'self_observation' | 'peer_statement';
    }> = [];
    for (const p of parsed.output.profileUpdates) {
      const resolved = resolveSentEventSource(p.sourceEventId, sentByEventId, shortIdToEventId);
      if (resolved === null) {
        const reason = `profileUpdate 引用了未发送的事件来源：${sanitizeEventIdForLog(p.sourceEventId)}`;
        provenanceRejectedReasons.push(reason);
        this.#deps.onLog?.(`[distiller] ${batch.entityId} 溯源告警（跳过该条画像）：${reason}`);
        continue;
      }
      let trustKind: 'user_statement' | 'self_observation' | 'peer_statement' | null = null;
      for (const it of resolved.items) {
        const derived = deriveTrustKindForItem(it);
        if (derived !== null) {
          trustKind = derived;
          break;
        }
      }
      if (trustKind === null) {
        const reason = `profileUpdate 引用的事件来源不可作为画像依据：${sanitizeEventIdForLog(p.sourceEventId)}`;
        provenanceRejectedReasons.push(reason);
        this.#deps.onLog?.(`[distiller] ${batch.entityId} 溯源告警（跳过该条画像）：${reason}`);
        continue;
      }
      verifiedProfiles.push({
        patch: Object.freeze({
          ...p,
          sourceEventId: resolved.eventId,
        }),
        trustKind,
      });
    }

    if (
      provenanceRejectedReasons.length > 0 &&
      verifiedEpisodes.length === 0 &&
      verifiedProfiles.length === 0 &&
      parsed.output.worldNotes.length === 0
    ) {
      const reason = provenanceRejectedReasons[0]!;
      this.#deps.onLog?.(`[distiller] ${batch.entityId} 溯源校验拒收：${reason}`);
      await writeReasoningTrace('rejected-provenance');
      return {
        ok: false,
        status: 'rejected-provenance',
        episodesWritten: 0,
        profileUpdated: 0,
        worldNotesUpdated: 0,
        reason,
      };
    }

    // ---- 提交临界区：过 ResultCommitFence 与最新存活检查 ----
    try {
      const commitOutcome = await this.#deps.fence.run(async () => {
        const check = isLivenessCurrent();
        if (!check.ok) {
          return {
            ok: false,
            status: 'dropped-stale' as const,
            episodesWritten: 0,
            profileUpdated: 0,
            worldNotesUpdated: 0,
            reason: `迟到提炼结果已丢弃：${check.reason ?? ''}`,
          };
        }
        if (this.#committedBatches.has(batchKey)) {
          return {
            ok: true,
            status: 'skipped-duplicate' as const,
            episodesWritten: 0,
            profileUpdated: 0,
            worldNotesUpdated: 0,
          };
        }

        const live = this.#deps.getEntityRuntime(batch.entityId);
        if (live === null || live.status !== 'active') {
          return {
            ok: false,
            status: 'dropped-stale' as const,
            episodesWritten: 0,
            profileUpdated: 0,
            worldNotesUpdated: 0,
            reason: '提交前实体已不可用',
          };
        }

        // 锚定到批次真实结束时刻，避免异步完成延迟打乱时间线
        const baseNow =
          Number.isFinite(batch.endedAtMs) && batch.endedAtMs > 0
            ? batch.endedAtMs
            : (this.#deps.now ?? (() => Date.now()))();

        let episodesWritten = 0;
        for (let i = 0; i < verifiedEpisodes.length; i += 1) {
          const { episode, salienceCount } = verifiedEpisodes[i]!;
          await live.handle.append({
            kind: 'episode',
            episodeId: `ep:${batch.sessionId}:b${batch.batchIndex}:${i}`,
            summary: episode.summary,
            gameId: batch.gameId,
            worldLabel: batch.worldLabel,
            sessionId: batch.sessionId,
            sourceEventIds: episode.sourceEventIds,
            salienceCount,
            emotionTag: episode.emotionTag,
            createdAtMs: baseNow + i,
            ...(episode.topic !== undefined ? { topic: episode.topic } : {}),
            ...(episode.title !== undefined ? { title: episode.title } : {}),
            ...(episode.tags !== undefined ? { tags: episode.tags } : {}),
          });
          episodesWritten += 1;
        }

        // 同会话单调水位保护：若已有更高 batchIndex 提交，禁止旧批次反向覆写 profile_kv / worldNotes
        const sessionKey = `${batch.entityId}:${batch.sessionId}`;
        const prevWatermark = this.#sessionWatermarks.get(sessionKey);
        const allowOverwriteState = prevWatermark === undefined || batch.batchIndex >= prevWatermark;

        let profileUpdated = 0;
        let worldNotesUpdated = 0;
        if (allowOverwriteState) {
          for (let i = 0; i < verifiedProfiles.length; i += 1) {
            const { patch, trustKind } = verifiedProfiles[i]!;
            await live.handle.append({
              kind: 'profile_upsert',
              profileKey: patch.key,
              category: patch.category,
              valueText: patch.value,
              sourceEventId: patch.sourceEventId,
              trustKind,
              updatedAtMs: baseNow + i,
            });
            profileUpdated += 1;
          }

          if (
            this.#deps.worldNotes !== undefined &&
            parsed.output.worldNotes.length > 0 &&
            batch.saveKey !== '' &&
            batch.worldKey !== ''
          ) {
            const patches: WorldNotePatch[] = parsed.output.worldNotes.map((w) => ({
              key: w.key,
              action: w.action,
              ...(w.value === null ? {} : { value: w.value }),
            }));
            worldNotesUpdated = await this.#deps.worldNotes.applyBatch(
              batch.entityId,
              batch.saveKey,
              batch.worldKey,
              patches,
            );
          }

          this.#sessionWatermarks.set(sessionKey, batch.batchIndex);
          if (this.#sessionWatermarks.size > MAX_COMMITTED_TRACK) {
            const oldestKey = this.#sessionWatermarks.keys().next().value;
            if (oldestKey !== undefined) this.#sessionWatermarks.delete(oldestKey);
          }
        }

        this.#rememberCommitted(batchKey);
        return {
          ok: true,
          status: 'committed' as const,
          episodesWritten,
          profileUpdated,
          worldNotesUpdated,
        };
      });
      // 仅在终态确定后记录提炼转录（dropped-stale 按 D6 不落盘）。
      if (commitOutcome.status !== 'dropped-stale') {
        await writeReasoningTrace(
          commitOutcome.status === 'committed' ? 'ok' : commitOutcome.status,
        );
      }
      return commitOutcome;
    } catch (err: unknown) {
      const reason = err instanceof Error ? err.message : String(err);
      this.#deps.onLog?.(`[distiller] ${batch.entityId} 提交失败：${reason}`);
      await writeReasoningTrace('commit-failed');
      return {
        ok: false,
        status: 'commit-failed',
        episodesWritten: 0,
        profileUpdated: 0,
        worldNotesUpdated: 0,
        reason,
      };
    }
  }
}

export interface RecordedBodyTurnNotes {
  readonly goal?: string | null;
  readonly relationship?: readonly string[];
  readonly state?: readonly string[];
}

export interface RecordedBodyTurnEvent {
  readonly entityId: string;
  readonly eventId: string;
  readonly sourceKind:
    | 'ui-user'
    | 'external-player'
    | 'observation'
    | 'peer'
    | 'self'
    | 'system'
    | 'unknown';
  readonly sourceActorId: string | null;
  readonly content: string;
  readonly payload: unknown;
  readonly isSpeechTrigger: boolean;
  readonly isPlayTurn: boolean;
  readonly spokenText: string;
  readonly notes?: RecordedBodyTurnNotes | null;
  readonly timestampMs: number;
}

/**
 * 将结构化游玩回合事件喂入 `SessionMemoryBuffer`。
 * 仅收集设计稿 §4.3A 规定的四类来源：高显著观察 / 反射 / 真实对话 / 非空备忘。
 */
export function feedSessionBufferFromBodyTurn(
  buffer: SessionMemoryBuffer,
  event: RecordedBodyTurnEvent,
): number {
  if (buffer.activeSession(event.entityId) === null) return 0;

  let added = 0;
  const payloadRec =
    event.payload !== null && typeof event.payload === 'object' && !Array.isArray(event.payload)
      ? (event.payload as Record<string, unknown>)
      : null;

  const rawSalience = payloadRec?.['salience'];
  const salience: SessionSalience =
    rawSalience === 'low' ||
    rawSalience === 'normal' ||
    rawSalience === 'high' ||
    rawSalience === 'critical'
      ? rawSalience
      : 'normal';

  const rawHint = payloadRec?.['memoryHint'];
  const memoryHint: SessionMemoryHint =
    rawHint === 'highlight' || rawHint === 'milestone' ? rawHint : 'none';

  const obsId = typeof payloadRec?.['observationId'] === 'string' ? payloadRec['observationId'] : '';
  const eventKey = typeof payloadRec?.['eventKey'] === 'string' ? payloadRec['eventKey'] : '';
  const isReflex = obsId.startsWith('reflex-') || eventKey.startsWith('reflex:');

  const highSalience =
    salience === 'high' ||
    salience === 'critical' ||
    memoryHint === 'highlight' ||
    memoryHint === 'milestone' ||
    isReflex;

  if (highSalience || event.isSpeechTrigger || event.spokenText !== '') {
    const combinedText =
      event.spokenText !== ''
        ? `${event.content} | 伙伴回复：${event.spokenText}`
        : event.content;
    if (
      buffer.record(event.entityId, {
        eventId: event.eventId,
        sourceKind: event.sourceKind,
        sourceActorId: event.sourceActorId,
        text: combinedText,
        timestampMs: event.timestampMs,
        salience,
        memoryHint,
        isReflex,
        isSpeech: event.isSpeechTrigger,
      })
    ) {
      added += 1;
    }
  }

  const noteParts: string[] = [];
  if (typeof event.notes?.goal === 'string' && event.notes.goal.trim() !== '') {
    noteParts.push(`目标：${event.notes.goal.trim()}`);
  }
  if (Array.isArray(event.notes?.relationship) && event.notes.relationship.length > 0) {
    const cleaned = event.notes.relationship
      .filter((s): s is string => typeof s === 'string' && s.trim() !== '')
      .map((s) => s.trim());
    if (cleaned.length > 0) noteParts.push(`相处：${cleaned.join('；')}`);
  }
  if (Array.isArray(event.notes?.state) && event.notes.state.length > 0) {
    const cleaned = event.notes.state
      .filter((s): s is string => typeof s === 'string' && s.trim() !== '')
      .map((s) => s.trim());
    if (cleaned.length > 0) noteParts.push(`状态：${cleaned.join('；')}`);
  }

  if (noteParts.length > 0) {
    if (
      buffer.record(event.entityId, {
        eventId: event.eventId,
        sourceKind: event.sourceKind,
        sourceActorId: event.sourceActorId,
        text: `[备忘] ${noteParts.join(' | ')}`,
        timestampMs: event.timestampMs,
        salience: 'normal',
        isNote: true,
        isSpeech: event.isSpeechTrigger,
      })
    ) {
      added += 1;
    }
  }

  return added;
}
