/**
 * `@wisp/play` Playbook 分层规约辅助（100% 游戏无关）。
 *
 * 将当前活跃世界对应游戏插件提供的 `GamePlaybookProvider` 裁剪为：
 *   1. 常驻紧凑目录 `play-playbook-index`（硬裁剪 `<= 2400` 码点，减少固定上下文膨胀）；
 *   2. 按需查阅正文 `play_consult_playbook(sectionId)`（硬裁剪 `<= 8000` 码点，并附带当前世界个人笔记）。
 */

import {
  PLAY_PLAYBOOK_INDEX_MAX_CHARS,
  PLAY_PLAYBOOK_MAX_GUARDRAILS,
  PLAY_PLAYBOOK_MAX_TOPICS,
  PLAY_PLAYBOOK_QUERY_MAX_CHARS,
  PLAY_PLAYBOOK_SEARCH_MAX_ENTRIES,
  PLAY_PLAYBOOK_SECTION_ID_RE,
  PLAY_PLAYBOOK_SECTION_MAX_CHARS,
  type GamePlaybookProvider,
  type PlaybookIndex,
  type PlaybookSearchEntry,
  type PlaybookSearchResult,
  type PlaybookSection,
} from '@wisp/play-api';
import type { ActiveWorldRef, PlayBroker } from '../../play/broker.js';
import type { WorldNotesStore } from '../../play/world-notes.js';
import type { GameAdapterRegistry } from './adapter-registry.js';

export interface ActivePlaybookResolution {
  readonly active: ActiveWorldRef;
  readonly provider: GamePlaybookProvider;
}

export type PlayConsultPlaybookResult =
  | {
      readonly ok: true;
      readonly sectionId: string;
      readonly title: string;
      readonly content: string;
      readonly relatedSections?: readonly string[];
      readonly worldNotes?: string;
    }
  | {
      readonly ok: false;
      readonly sectionId: string;
      readonly reason:
        | 'not-in-world'
        | 'playbook-unavailable'
        | 'invalid-section-id'
        | 'section-not-found'
        | 'provider-error';
      readonly availableSections?: readonly string[];
    };

export type PlaySearchPlaybookResult =
  | {
      readonly ok: true;
      readonly mode: 'search';
      readonly query: string;
      readonly entries: readonly PlaybookSearchEntry[];
      readonly note?: string;
      readonly availableSections?: readonly string[];
      readonly worldNotes?: string;
    }
  | {
      readonly ok: false;
      readonly mode: 'search';
      readonly query: string;
      readonly reason:
        | 'not-in-world'
        | 'playbook-unavailable'
        | 'bad-args'
        | 'search-unavailable'
        | 'provider-error';
      readonly availableSections?: readonly string[];
    };

const CONTROL_AND_BIDI_SINGLE_RE = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;
const CONTROL_AND_BIDI_MULTI_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;

export function clipCodePoints(text: string, max: number): string {
  const points = [...text];
  if (points.length <= max) return text;
  if (max <= 1) return points.slice(0, max).join('');
  return `${points.slice(0, max - 1).join('')}…`;
}

function cleanShortLine(value: unknown, maxChars: number): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.replace(CONTROL_AND_BIDI_SINGLE_RE, ' ').replace(/\s+/g, ' ').trim();
  if (trimmed === '') return '';
  return clipCodePoints(trimmed, maxChars);
}

function cleanMultiLine(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.replace(CONTROL_AND_BIDI_MULTI_RE, '').trim();
}

export const PLAY_PLAYBOOK_INDEX_TIMEOUT_MS = 1_500;

async function callProviderWithTimeout<T>(
  fn: () => Promise<T> | T,
  timeoutMs = PLAY_PLAYBOOK_INDEX_TIMEOUT_MS,
): Promise<{ readonly timedOut: boolean; readonly failed: boolean; readonly value: T | null }> {
  const safeTimeout =
    typeof timeoutMs === 'number' && Number.isFinite(timeoutMs)
      ? timeoutMs
      : PLAY_PLAYBOOK_INDEX_TIMEOUT_MS;
  const boundedMs = Math.max(10, Math.trunc(safeTimeout));
  let timer: ReturnType<typeof setTimeout> | null = null;
  let timedOut = false;
  let failed = false;
  try {
    const value = await Promise.race([
      Promise.resolve()
        .then(() => fn())
        .catch(() => {
          failed = true;
          return null;
        }),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve(null);
        }, boundedMs);
        timer.unref?.();
      }),
    ]);
    return { timedOut, failed, value };
  } catch {
    return { timedOut, failed: true, value: null };
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }
}

/** 带短超时保护地向游戏插件获取 Playbook 目录，防止插件悬挂阻塞主循环。 */
export async function fetchPlaybookIndexSafe(
  provider: GamePlaybookProvider,
  entityId: string,
  timeoutMs = PLAY_PLAYBOOK_INDEX_TIMEOUT_MS,
): Promise<PlaybookIndex | null> {
  const res = await callProviderWithTimeout(() => provider.getIndex(entityId), timeoutMs);
  return res.failed || res.timedOut ? null : res.value;
}

/** 解析实体当前活跃游戏绑定及其可选 `GamePlaybookProvider`。 */
export function resolveActivePlaybook(
  broker: PlayBroker,
  registry: GameAdapterRegistry,
  entityId: string,
): ActivePlaybookResolution | null {
  const active = broker.activeWorldOf(entityId);
  if (
    active === null ||
    active.bodyId === null ||
    !registry.verifyStateBinding(entityId, active.pluginId, active.bodyId).ok
  ) {
    return null;
  }
  const adapter = registry.getAdapter(active.pluginId);
  if (adapter?.playbook === undefined) return null;
  return { active, provider: adapter.playbook };
}

/** 将插件返回的 `PlaybookIndex` 归一化并裁剪渲染为常驻目录文本（上限 2400 码点）。 */
export function renderPlaybookIndexText(
  rawIndex: PlaybookIndex | null | undefined,
  worldLabel?: string,
  supportsSearch = false,
): string | null {
  if (rawIndex === null || rawIndex === undefined || typeof rawIndex !== 'object') {
    return null;
  }

  const guardrails = Array.isArray(rawIndex.guardrails)
    ? rawIndex.guardrails
        .map((g) => cleanShortLine(g, 200))
        .filter((g) => g !== '')
        .slice(0, PLAY_PLAYBOOK_MAX_GUARDRAILS)
    : [];

  const topics = Array.isArray(rawIndex.topics)
    ? rawIndex.topics
        .filter(
          (t) =>
            t !== null &&
            typeof t === 'object' &&
            typeof t.sectionId === 'string' &&
            PLAY_PLAYBOOK_SECTION_ID_RE.test(t.sectionId),
        )
        .slice(0, PLAY_PLAYBOOK_MAX_TOPICS)
        .map((t) => ({
          sectionId: t.sectionId,
          title: cleanShortLine(t.title, 64) || t.sectionId,
          summary: cleanShortLine(t.summary, 160),
        }))
    : [];

  const suggested = Array.isArray(rawIndex.suggestedSections)
    ? rawIndex.suggestedSections
        .filter((s): s is string => typeof s === 'string' && PLAY_PLAYBOOK_SECTION_ID_RE.test(s))
        .slice(0, 12)
    : [];

  if (guardrails.length === 0 && topics.length === 0) {
    return null;
  }

  const cleanedWorldLabel = worldLabel !== undefined ? cleanShortLine(worldLabel, 48) : '';
  const lines: string[] = [
    cleanedWorldLabel !== ''
      ? `[游玩指引目录 · ${cleanedWorldLabel}]`
      : '[游玩指引目录]',
  ];

  if (guardrails.length > 0) {
    lines.push('不可覆盖红线：');
    for (const rule of guardrails) {
      lines.push(`- ${rule}`);
    }
  }

  if (suggested.length > 0) {
    lines.push(`当前建议先读：${suggested.join('、')}`);
  }

  if (supportsSearch) {
    lines.push(
      '支持自由检索游戏百科/资料：调用 `play_consult_playbook` 传入 `query`（可查机制、物品、前置条件与获取方式）。',
    );
  }

  if (topics.length > 0) {
    lines.push('可用章节（需细则时调用 `play_consult_playbook` 传入 `sectionId`）：');
    for (const topic of topics) {
      const desc = topic.summary !== '' ? ` — ${topic.summary}` : '';
      lines.push(`- ${topic.sectionId}：${topic.title}${desc}`);
    }
  }

  return clipCodePoints(lines.join('\n'), PLAY_PLAYBOOK_INDEX_MAX_CHARS);
}

async function collectAvailableSections(
  provider: GamePlaybookProvider,
  entityId: string,
  timeoutMs = PLAY_PLAYBOOK_INDEX_TIMEOUT_MS,
): Promise<string[]> {
  const idx = await fetchPlaybookIndexSafe(provider, entityId, timeoutMs);
  if (idx === null || !Array.isArray(idx.topics)) {
    return [];
  }
  return idx.topics
    .filter((t): t is { readonly sectionId: unknown } => t !== null && typeof t === 'object')
    .map((t) => t.sectionId)
    .filter((id): id is string => typeof id === 'string' && PLAY_PLAYBOOK_SECTION_ID_RE.test(id))
    .slice(0, PLAY_PLAYBOOK_MAX_TOPICS);
}

function isSameActiveWorld(
  broker: PlayBroker,
  registry: GameAdapterRegistry,
  entityId: string,
  expected: ActiveWorldRef,
): boolean {
  if (expected.bodyId === null) return false;
  const current = broker.activeWorldOf(entityId);
  return (
    current !== null &&
    current.pluginId === expected.pluginId &&
    current.bodyId === expected.bodyId &&
    current.saveKey === expected.saveKey &&
    current.worldKey === expected.worldKey &&
    registry.verifyStateBinding(entityId, expected.pluginId, expected.bodyId).ok
  );
}

async function readWorldNotesSafe(
  worldNotesStore: WorldNotesStore | null | undefined,
  entityId: string,
  active: ActiveWorldRef,
): Promise<string> {
  if (worldNotesStore === undefined || worldNotesStore === null) {
    return '';
  }
  let text = worldNotesStore.renderCachedForEnvironment(
    entityId,
    active.saveKey,
    active.worldKey,
  );
  if (text === '') {
    try {
      await worldNotesStore.list(entityId, active.saveKey, active.worldKey);
      text = worldNotesStore.renderCachedForEnvironment(
        entityId,
        active.saveKey,
        active.worldKey,
      );
    } catch {
      /* personal notes must not break playbook consultation */
    }
  }
  return cleanMultiLine(text);
}

/** 查询当前活跃世界的指定 Playbook 章节详情（带当前世界个人经验提示）。 */
export async function consultPlaybookSection(input: {
  readonly broker: PlayBroker;
  readonly registry: GameAdapterRegistry;
  readonly entityId: string;
  readonly sectionId: string;
  readonly worldNotesStore?: WorldNotesStore | null;
  readonly includeWorldNotes?: boolean;
  readonly timeoutMs?: number;
}): Promise<PlayConsultPlaybookResult> {
  const { broker, registry, entityId, worldNotesStore, includeWorldNotes = true } = input;
  const safeSectionId = typeof input.sectionId === 'string' ? cleanShortLine(input.sectionId, 64) : '';
  const active = broker.activeWorldOf(entityId);
  if (
    active === null ||
    active.bodyId === null ||
    !registry.verifyStateBinding(entityId, active.pluginId, active.bodyId).ok
  ) {
    return { ok: false, sectionId: safeSectionId, reason: 'not-in-world' };
  }

  const adapter = registry.getAdapter(active.pluginId);
  const provider = adapter?.playbook;
  if (provider === undefined) {
    return {
      ok: false,
      sectionId: safeSectionId,
      reason: 'playbook-unavailable',
    };
  }

  const sectionId = safeSectionId;
  if (!PLAY_PLAYBOOK_SECTION_ID_RE.test(sectionId)) {
    return { ok: false, sectionId, reason: 'invalid-section-id' };
  }

  const secCall = await callProviderWithTimeout(
    () => provider.getSection(entityId, sectionId),
    input.timeoutMs,
  );
  if (!isSameActiveWorld(broker, registry, entityId, active)) {
    return { ok: false, sectionId, reason: 'not-in-world' };
  }
  if (secCall.failed || secCall.timedOut) {
    return { ok: false, sectionId, reason: 'provider-error' };
  }
  const section = secCall.value;

  if (section === null || section === undefined || typeof section !== 'object' || Array.isArray(section)) {
    const availableSections = await collectAvailableSections(provider, entityId, input.timeoutMs);
    if (!isSameActiveWorld(broker, registry, entityId, active)) {
      return { ok: false, sectionId, reason: 'not-in-world' };
    }
    return {
      ok: false,
      sectionId,
      reason: 'section-not-found',
      ...(availableSections.length > 0 ? { availableSections } : {}),
    };
  }

  const title = cleanShortLine(section.title, 64) || sectionId;
  const rawSecContent = cleanMultiLine(section.content);
  const content =
    rawSecContent !== ''
      ? clipCodePoints(rawSecContent, PLAY_PLAYBOOK_SECTION_MAX_CHARS)
      : '';
  const related = Array.isArray(section.relatedSections)
    ? section.relatedSections
        .filter((s): s is string => typeof s === 'string' && PLAY_PLAYBOOK_SECTION_ID_RE.test(s))
        .slice(0, 8)
    : [];

  const canReadNotes = includeWorldNotes && isSameActiveWorld(broker, registry, entityId, active);
  if (!isSameActiveWorld(broker, registry, entityId, active)) {
    return { ok: false, sectionId, reason: 'not-in-world' };
  }
  const trimmedNotes = canReadNotes
    ? await readWorldNotesSafe(worldNotesStore, entityId, active)
    : '';
  if (!isSameActiveWorld(broker, registry, entityId, active)) {
    return { ok: false, sectionId, reason: 'not-in-world' };
  }

  return {
    ok: true,
    sectionId,
    title,
    content,
    ...(related.length > 0 ? { relatedSections: related } : {}),
    ...(trimmedNotes !== ''
      ? { worldNotes: clipCodePoints(trimmedNotes, 1000) }
      : {}),
  };
}

/** 自由关键词检索当前活跃游戏提供的只读游戏百科/资料（100% 游戏无关，带超时与字数护栏）。 */
export async function searchPlaybookWiki(input: {
  readonly broker: PlayBroker;
  readonly registry: GameAdapterRegistry;
  readonly entityId: string;
  readonly query: string;
  readonly worldNotesStore?: WorldNotesStore | null;
  readonly includeWorldNotes?: boolean;
  readonly timeoutMs?: number;
}): Promise<PlaySearchPlaybookResult> {
  const { broker, registry, entityId, worldNotesStore, includeWorldNotes = true } = input;
  const cleanedQuery = cleanShortLine(input.query, PLAY_PLAYBOOK_QUERY_MAX_CHARS);

  const active = broker.activeWorldOf(entityId);
  if (
    active === null ||
    active.bodyId === null ||
    !registry.verifyStateBinding(entityId, active.pluginId, active.bodyId).ok
  ) {
    return { ok: false, mode: 'search', query: cleanedQuery, reason: 'not-in-world' };
  }

  const adapter = registry.getAdapter(active.pluginId);
  const provider = adapter?.playbook;
  if (provider === undefined) {
    return { ok: false, mode: 'search', query: cleanedQuery, reason: 'playbook-unavailable' };
  }

  if (cleanedQuery === '') {
    return { ok: false, mode: 'search', query: '', reason: 'bad-args' };
  }

  if (typeof provider.search !== 'function') {
    const availableSections = await collectAvailableSections(provider, entityId, input.timeoutMs);
    if (!isSameActiveWorld(broker, registry, entityId, active)) {
      return { ok: false, mode: 'search', query: cleanedQuery, reason: 'not-in-world' };
    }
    return {
      ok: false,
      mode: 'search',
      query: cleanedQuery,
      reason: 'search-unavailable',
      ...(availableSections.length > 0 ? { availableSections } : {}),
    };
  }

  const searchCall = await callProviderWithTimeout(
    () => provider.search!(entityId, cleanedQuery),
    input.timeoutMs,
  );
  if (!isSameActiveWorld(broker, registry, entityId, active)) {
    return { ok: false, mode: 'search', query: cleanedQuery, reason: 'not-in-world' };
  }
  if (searchCall.failed || searchCall.timedOut) {
    return { ok: false, mode: 'search', query: cleanedQuery, reason: 'provider-error' };
  }
  const rawResult = searchCall.value;

  const rawEntries =
    rawResult !== null && typeof rawResult === 'object' && Array.isArray(rawResult.entries)
      ? rawResult.entries
      : [];

  const rawNote =
    rawResult !== null && typeof rawResult === 'object' && typeof rawResult.note === 'string'
      ? cleanShortLine(rawResult.note, 200)
      : '';
  const noteCost = rawNote !== '' ? [...rawNote].length + 12 : 0;
  let remainingChars = Math.max(200, PLAY_PLAYBOOK_SECTION_MAX_CHARS - 240 - noteCost);
  const entries: PlaybookSearchEntry[] = [];

  for (const raw of rawEntries) {
    if (entries.length >= PLAY_PLAYBOOK_SEARCH_MAX_ENTRIES) break;
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const obj = raw as unknown as Record<string, unknown>;
    const sanitizedId = cleanShortLine(obj['id'], 64).replace(/[^A-Za-z0-9_.:-]/g, '');
    const id = sanitizedId !== '' ? sanitizedId : `hit-${String(entries.length + 1)}`;
    const title = cleanShortLine(obj['title'], 80) || id;
    const summary = cleanShortLine(obj['summary'], 220);
    const related = Array.isArray(obj['relatedSections'])
      ? obj['relatedSections']
          .filter((s): s is string => typeof s === 'string' && PLAY_PLAYBOOK_SECTION_ID_RE.test(s))
          .slice(0, 6)
      : [];
    const relatedCost =
      related.length > 0 ? related.reduce((sum, secId) => sum + [...secId].length + 1, 12) : 0;
    const headerCost = [...title].length + [...id].length + [...summary].length + 20;
    if (entries.length > 0 && remainingChars - headerCost - relatedCost < 40) break;

    remainingChars = Math.max(0, remainingChars - headerCost - relatedCost);
    const rawContent = cleanMultiLine(obj['content']);
    const contentBudget = Math.min(1200, Math.max(0, remainingChars - 16));
    const content =
      rawContent !== '' && contentBudget > 24
        ? clipCodePoints(rawContent, contentBudget)
        : '';
    if (content !== '') {
      remainingChars = Math.max(0, remainingChars - [...content].length - 8);
    }

    entries.push({
      id,
      title,
      summary,
      ...(content !== '' ? { content } : {}),
      ...(related.length > 0 ? { relatedSections: related } : {}),
    });
  }

  if (!isSameActiveWorld(broker, registry, entityId, active)) {
    return { ok: false, mode: 'search', query: cleanedQuery, reason: 'not-in-world' };
  }
  const availableSections =
    entries.length === 0
      ? await collectAvailableSections(provider, entityId, input.timeoutMs)
      : [];
  if (!isSameActiveWorld(broker, registry, entityId, active)) {
    return { ok: false, mode: 'search', query: cleanedQuery, reason: 'not-in-world' };
  }
  const canReadNotes = includeWorldNotes && isSameActiveWorld(broker, registry, entityId, active);
  const trimmedNotes = canReadNotes
    ? await readWorldNotesSafe(worldNotesStore, entityId, active)
    : '';
  if (!isSameActiveWorld(broker, registry, entityId, active)) {
    return { ok: false, mode: 'search', query: cleanedQuery, reason: 'not-in-world' };
  }

  return {
    ok: true,
    mode: 'search',
    query: cleanedQuery,
    entries,
    ...(rawNote !== '' ? { note: rawNote } : {}),
    ...(availableSections.length > 0 ? { availableSections } : {}),
    ...(trimmedNotes !== ''
      ? { worldNotes: clipCodePoints(trimmedNotes, 1000) }
      : {}),
  };
}
