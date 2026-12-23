/**
 * 游玩高光记忆缓冲（companion-context-memory-design.md §4.3A）。
 *
 * 按实体维护当前正在进行的单场游玩缓冲（每实体至多 1 个活跃会话）：
 *   - 零额外模型延迟：游玩中只做有界内存收集；
 *   - 每条记录必须携带已落库 `events.event_id`，供离场/分段提炼强溯源；
 *   - 上限 `MAX_BUFFER_ITEMS = 60`：超限时按优先级保留 milestone / critical / high / 最新条目；
 *   - 长局分段检查点：连续游玩 >= 25 分钟且未结算条数 >= 20 条时抽出独立批次并推进 batchIndex。
 */

import { randomUUID } from 'node:crypto';
import type { TurnCommittedRecord } from '@wisp/plugin-api';

import type { MemoryTrustKind } from './index.js';

export const MAX_BUFFER_ITEMS = 60;
export const LONG_SESSION_CHECKPOINT_MS = 25 * 60_000;
export const LONG_SESSION_MIN_ITEMS = 20;
export const MIN_DISTILL_ITEMS = 3;

export type SessionSalience = 'low' | 'normal' | 'high' | 'critical';
export type SessionMemoryHint = 'none' | 'highlight' | 'milestone';
export type SessionSourceKind =
  | 'ui-user'
  | 'external-player'
  | 'observation'
  | 'peer'
  | 'self'
  | 'system'
  | 'unknown';

export interface SessionBufferItem {
  readonly eventId: string;
  readonly sourceKind: SessionSourceKind;
  readonly sourceActorId: string | null;
  readonly text: string;
  readonly timestampMs: number;
  readonly salience: SessionSalience;
  readonly memoryHint?: SessionMemoryHint;
  readonly isReflex?: boolean;
  readonly isNote?: boolean;
  readonly isSpeech?: boolean;
}

export interface SessionMeta {
  readonly sessionId: string;
  readonly entityId: string;
  readonly pluginId: string;
  readonly gameId: string;
  readonly saveKey: string;
  readonly worldKey: string;
  readonly worldLabel: string;
  readonly startedAtMs: number;
}

export interface DistillBatch {
  readonly entityId: string;
  readonly sessionId: string;
  readonly batchIndex: number;
  readonly pluginId: string;
  readonly gameId: string;
  readonly saveKey: string;
  readonly worldKey: string;
  readonly worldLabel: string;
  readonly startedAtMs: number;
  readonly endedAtMs: number;
  readonly reason: 'leave' | 'disconnect' | 'checkpoint';
  readonly items: readonly SessionBufferItem[];
}

export interface CheckpointPolicy {
  readonly intervalMs?: number;
  readonly minItems?: number;
}

interface ActiveSessionState {
  readonly meta: SessionMeta;
  batchIndex: number;
  lastCheckpointAtMs: number;
  items: SessionBufferItem[];
}

/** 判断某条缓冲记录是否属于客观高显著事件（用于计算 episodes.salience_count）。 */
export function isHighSalienceItem(item: SessionBufferItem): boolean {
  return (
    item.salience === 'high' ||
    item.salience === 'critical' ||
    item.isReflex === true ||
    item.memoryHint === 'highlight' ||
    item.memoryHint === 'milestone'
  );
}

/** 按事件来源客观推导记忆可信度类别；不采信模型填写。 */
export function deriveTrustKindForItem(item: SessionBufferItem): MemoryTrustKind | null {
  switch (item.sourceKind) {
    case 'ui-user':
      return 'user_statement';
    case 'external-player':
    case 'observation':
      return 'self_observation';
    case 'peer':
      return 'peer_statement';
    default:
      return null;
  }
}

/**
 * 将主循环已提交回合（`turn/post-commit`）按客观来源与显著度规则喂入 `SessionMemoryBuffer`。
 *
 * 规则：
 *   - 仅收集 `loopKind === 'main'` 且实体存在活跃游玩会话的回合；
 *   - `ui-user` / `external` / `peer` 发言：外部发言者缺省回退 `'外部角色'`（绝不伪装成 `'用户'`）；
 *   - `observation` 事件：命中 `memoryHint ∈ {'highlight','milestone'}`、`salience ∈ {'high','critical'}`
 *     或 `kind === 'reflex'` 任一条件即采集，并保留 `salience` / `memoryHint` 与 `isReflex` 标记。
 */
export function captureCommittedTurnForSessionBuffer(
  sessionBuffer: SessionMemoryBuffer,
  record: TurnCommittedRecord,
): void {
  if (record.loopKind !== 'main') return;
  if (sessionBuffer.activeSession(record.entityId) === null) return;

  const allTriggers = [record.trigger, ...(record.absorbedTriggers ?? [])].sort(
    (a, b) => a.createdAtMs - b.createdAtMs,
  );
  for (const trig of allTriggers) {
    const itemTimestampMs =
      typeof trig.createdAtMs === 'number' &&
      Number.isFinite(trig.createdAtMs) &&
      trig.createdAtMs > 0
        ? Math.min(trig.createdAtMs, record.committedAtMs)
        : record.committedAtMs;
    const isSpeech =
      trig.sourceKind === 'ui-user' ||
      trig.sourceKind === 'external' ||
      trig.sourceKind === 'peer';

    const rawMemoryHint = trig.meta['memoryHint'];
    const rawSalience = trig.meta['salience'];
    const rawKind = trig.meta['kind'];
    const isHighlightObservation =
      trig.sourceKind === 'observation' &&
      (rawMemoryHint === 'highlight' ||
        rawMemoryHint === 'milestone' ||
        rawSalience === 'high' ||
        rawSalience === 'critical' ||
        rawKind === 'reflex');

    const trimmedTriggerContent = trig.content.trim();
    if (isSpeech && trimmedTriggerContent !== '') {
      const actorTrimmed =
        typeof trig.sourceActorId === 'string'
          ? trig.sourceActorId.trim()
          : '';
      const speakerLabel =
        actorTrimmed !== ''
          ? actorTrimmed
          : trig.sourceKind === 'external'
            ? '外部角色'
            : trig.sourceKind === 'peer'
              ? '伙伴'
              : '用户';
      sessionBuffer.record(record.entityId, {
        eventId: trig.eventId,
        sourceKind:
          trig.sourceKind === 'external'
            ? 'external-player'
            : trig.sourceKind === 'peer'
              ? 'peer'
              : 'ui-user',
        sourceActorId: trig.sourceActorId,
        salience: 'normal',
        memoryHint: 'highlight',
        isSpeech: true,
        text: `${speakerLabel}：${trimmedTriggerContent}`,
        timestampMs: itemTimestampMs,
      });
    } else if (isHighlightObservation && trimmedTriggerContent !== '') {
      const salience: SessionSalience =
        rawSalience === 'low' ||
        rawSalience === 'normal' ||
        rawSalience === 'high' ||
        rawSalience === 'critical'
          ? rawSalience
          : rawMemoryHint === 'milestone' || rawKind === 'reflex'
            ? 'high'
            : 'normal';
      const memoryHint: SessionMemoryHint | undefined =
        rawMemoryHint === 'none' ||
        rawMemoryHint === 'highlight' ||
        rawMemoryHint === 'milestone'
          ? rawMemoryHint
          : undefined;
      sessionBuffer.record(record.entityId, {
        eventId: trig.eventId,
        sourceKind: 'observation',
        sourceActorId: trig.sourceActorId,
        salience,
        ...(memoryHint === undefined ? {} : { memoryHint }),
        isReflex: rawKind === 'reflex',
        isSpeech: false,
        text: trimmedTriggerContent,
        timestampMs: itemTimestampMs,
      });
    }
  }

  const externalTexts = record.outcome.externalSpeeches
    .map((s) => s.text.trim())
    .filter((t) => t !== '');
  const uiSpeeches = record.outcome.externalSpeeches.filter((s) => s.channel === 'ui');
  const uiExternalJoined = uiSpeeches
    .map((s) => s.text.trim())
    .filter((t) => t !== '')
    .join('\n');
  const uiExternalRawJoined = uiSpeeches.map((s) => s.text).join('\n').trim();
  const allExternalJoined = externalTexts.join('\n');
  const fallbackText = (record.outcome.text ?? '').trim();
  const speechParts = [...externalTexts];
  if (
    fallbackText !== '' &&
    !speechParts.includes(fallbackText) &&
    fallbackText !== uiExternalJoined &&
    fallbackText !== uiExternalRawJoined &&
    fallbackText !== allExternalJoined
  ) {
    speechParts.push(fallbackText);
  }
  const spoken = speechParts.join('\n');
  if (spoken !== '') {
    sessionBuffer.record(record.entityId, {
      eventId: record.eventId,
      sourceKind: 'self',
      sourceActorId: null,
      salience: 'normal',
      memoryHint: 'highlight',
      isSpeech: true,
      text: `我回复：${spoken}`,
      timestampMs: record.committedAtMs + 1,
    });
  }
}

function priorityRank(item: SessionBufferItem): number {
  if (item.memoryHint === 'milestone') return 4;
  if (item.salience === 'critical') return 3;
  if (item.salience === 'high' || item.memoryHint === 'highlight' || item.isReflex === true) {
    return 2;
  }
  if (item.isSpeech === true || item.isNote === true) return 1;
  return 0;
}

export class SessionMemoryBuffer {
  readonly #sessions = new Map<string, ActiveSessionState>();

  /** 启动或替换某实体当前的游玩会话缓冲。 */
  startSession(
    input: Omit<SessionMeta, 'sessionId'> & { readonly sessionId?: string },
  ): SessionMeta {
    const meta: SessionMeta = Object.freeze({
      sessionId: input.sessionId && input.sessionId.trim() !== '' ? input.sessionId : randomUUID(),
      entityId: input.entityId,
      pluginId: input.pluginId,
      gameId: input.gameId,
      saveKey: input.saveKey,
      worldKey: input.worldKey,
      worldLabel: input.worldLabel,
      startedAtMs: input.startedAtMs,
    });
    this.#sessions.set(input.entityId, {
      meta,
      batchIndex: 0,
      lastCheckpointAtMs: input.startedAtMs,
      items: [],
    });
    return meta;
  }

  /** 查询某实体当前活跃会话元信息。 */
  activeSession(entityId: string): SessionMeta | null {
    return this.#sessions.get(entityId)?.meta ?? null;
  }

  /** 向当前活跃会话追加一条带溯源 eventId 的缓冲项；超出 60 条按优先级裁剪。 */
  record(entityId: string, item: SessionBufferItem): boolean {
    const state = this.#sessions.get(entityId);
    if (state === undefined) return false;
    const eventId = item.eventId.trim();
    const text = item.text.trim();
    if (eventId === '' || text === '') return false;

    const normalized: SessionBufferItem = Object.freeze({
      eventId,
      sourceKind: item.sourceKind,
      sourceActorId: item.sourceActorId,
      text,
      timestampMs: item.timestampMs,
      salience: item.salience,
      ...(item.memoryHint === undefined ? {} : { memoryHint: item.memoryHint }),
      ...(item.isReflex === undefined ? {} : { isReflex: item.isReflex }),
      ...(item.isNote === undefined ? {} : { isNote: item.isNote }),
      ...(item.isSpeech === undefined ? {} : { isSpeech: item.isSpeech }),
    });

    // 同一 eventId + 同类型（note/非 note）+ 同文本去重，避免重复刷入撑大计数
    const dup = state.items.some(
      (existing) =>
        existing.eventId === normalized.eventId &&
        Boolean(existing.isNote) === Boolean(normalized.isNote) &&
        existing.text === normalized.text,
    );
    if (dup) return false;

    state.items.push(normalized);

    while (state.items.length > MAX_BUFFER_ITEMS) {
      let evictIndex = 0;
      let lowestRank = priorityRank(state.items[0]!);
      let oldestTs = state.items[0]!.timestampMs;
      for (let i = 1; i < state.items.length; i += 1) {
        const candidate = state.items[i]!;
        const rank = priorityRank(candidate);
        if (rank < lowestRank || (rank === lowestRank && candidate.timestampMs < oldestTs)) {
          lowestRank = rank;
          oldestTs = candidate.timestampMs;
          evictIndex = i;
        }
      }
      state.items.splice(evictIndex, 1);
    }

    return true;
  }

  /** 判定是否到达长局分段检查点（默认 >= 25 分钟且未结算条目 >= 20 条）。 */
  shouldCheckpoint(entityId: string, nowMs: number, policy: CheckpointPolicy = {}): boolean {
    const state = this.#sessions.get(entityId);
    if (state === undefined) return false;
    const intervalMs = policy.intervalMs ?? LONG_SESSION_CHECKPOINT_MS;
    const minItems = policy.minItems ?? LONG_SESSION_MIN_ITEMS;
    return nowMs - state.lastCheckpointAtMs >= intervalMs && state.items.length >= minItems;
  }

  /** 若满足长局分段条件，原子抽出一个提炼批次并推进游标。 */
  drainCheckpoint(
    entityId: string,
    nowMs: number,
    policy: CheckpointPolicy = {},
  ): DistillBatch | null {
    if (!this.shouldCheckpoint(entityId, nowMs, policy)) return null;
    const state = this.#sessions.get(entityId);
    if (state === undefined) return null;

    const batchIndex = state.batchIndex;
    state.batchIndex += 1;
    const startedAtMs = state.lastCheckpointAtMs;
    state.lastCheckpointAtMs = nowMs;
    const items = Object.freeze(state.items.slice());
    state.items = [];

    return Object.freeze({
      entityId: state.meta.entityId,
      sessionId: state.meta.sessionId,
      batchIndex,
      pluginId: state.meta.pluginId,
      gameId: state.meta.gameId,
      saveKey: state.meta.saveKey,
      worldKey: state.meta.worldKey,
      worldLabel: state.meta.worldLabel,
      startedAtMs,
      endedAtMs: nowMs,
      reason: 'checkpoint' as const,
      items,
    });
  }

  /** 结束某实体的当前游玩会话，取出剩余未结算批次（无活跃会话返回 null）。 */
  endSession(
    entityId: string,
    nowMs: number,
    reason: 'leave' | 'disconnect',
  ): DistillBatch | null {
    const state = this.#sessions.get(entityId);
    if (state === undefined) return null;
    this.#sessions.delete(entityId);

    const items = Object.freeze(state.items.slice());
    return Object.freeze({
      entityId: state.meta.entityId,
      sessionId: state.meta.sessionId,
      batchIndex: state.batchIndex,
      pluginId: state.meta.pluginId,
      gameId: state.meta.gameId,
      saveKey: state.meta.saveKey,
      worldKey: state.meta.worldKey,
      worldLabel: state.meta.worldLabel,
      startedAtMs: state.lastCheckpointAtMs,
      endedAtMs: nowMs,
      reason,
      items,
    });
  }

  peekItems(entityId: string): readonly SessionBufferItem[] {
    const state = this.#sessions.get(entityId);
    if (state === undefined) return [];
    return Object.freeze(state.items.slice());
  }

  /** 非破坏性拍取全部活跃会话快照（供退出落盘与周期检查点使用，不清空内存）。 */
  snapshotAllActive(nowMs: number): readonly DistillBatch[] {
    const out: DistillBatch[] = [];
    for (const state of this.#sessions.values()) {
      out.push(
        Object.freeze({
          entityId: state.meta.entityId,
          sessionId: state.meta.sessionId,
          batchIndex: state.batchIndex,
          pluginId: state.meta.pluginId,
          gameId: state.meta.gameId,
          saveKey: state.meta.saveKey,
          worldKey: state.meta.worldKey,
          worldLabel: state.meta.worldLabel,
          startedAtMs: state.lastCheckpointAtMs,
          endedAtMs: nowMs,
          reason: 'disconnect' as const,
          items: Object.freeze(state.items.slice()),
        }),
      );
    }
    return Object.freeze(out);
  }

  clearEntity(entityId: string): void {
    this.#sessions.delete(entityId);
  }

  clearAll(): void {
    this.#sessions.clear();
  }
}
