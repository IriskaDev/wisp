/**
 * @wisp/plugin-reflection — Standalone non-game multi-loop Cordis plugin sample.
 * Demonstrates zero-kernel-edit insertion using only L0/L1 public plugin APIs.
 */

import type { Context } from '@deepseek-ai/cordis';
import { defineTool, type JsonSchema, type LoopSpec, type TurnCommittedRecord } from '@wisp/plugin-api';

export const name = 'wisp-plugin-reflection';
export const inject = ['entities', 'prompts', 'tools'] as const;

export interface ReflectionNote {
  readonly noteId: string;
  readonly summary: string;
  readonly tag: string | null;
  readonly sourceTurnId: string;
  readonly createdAtMs: number;
}

export interface ReflectionController {
  awaitIdle(): Promise<void>;
}

export interface ReflectionPluginConfig {
  readonly maxNotesPerEntity?: number;
  readonly onReady?: (controller: ReflectionController) => void;
  readonly onReflectionScheduled?: (entityId: string, task: Promise<void>) => void;
  readonly onReflectionError?: (entityId: string, error: unknown) => void;
}

const DEFAULT_MAX_NOTES = 50;
const globalPending = new Set<Promise<void>>();

const REFLECTION_LOOP_SPEC: LoopSpec = {
  loopKind: 'reflection',
  commitMode: 'side-effect-only',
  lane: 'background',
  defaultTaskType: 'external',
  maxStepsPerTurn: 2,
  includePersona: false,
  includeRecentChat: false,
  allowedTools: ['save_reflection_note'],
};

const INSPECT_NOTES_PARAMS: JsonSchema = {
  type: 'object',
  properties: {
    limit: { type: 'integer', minimum: 1, maximum: 50 },
    tag: { type: 'string', minLength: 1, maxLength: 64 },
  },
  additionalProperties: false,
};

const SAVE_NOTE_PARAMS: JsonSchema = {
  type: 'object',
  properties: {
    summary: { type: 'string', minLength: 1, maxLength: 500 },
    tag: { type: 'string', minLength: 1, maxLength: 64 },
  },
  required: ['summary'],
  additionalProperties: false,
};

/** Deterministically await all in-flight background reflection turns. */
export async function awaitIdle(): Promise<void> {
  while (globalPending.size > 0) await Promise.allSettled([...globalPending]);
}

function buildReflectionInput(record: TurnCommittedRecord): string {
  const reply = record.outcome.text ?? record.outcome.externalSpeeches.map((s) => s.text).join('\n');
  return `复盘主循环回合（turnId=${record.turnId}）并提炼一条反思笔记：\n触发：${record.trigger.content}\n回复：${reply}`;
}

export function apply(ctx: Context, config: ReflectionPluginConfig = {}): void {
  const maxNotes = Math.max(1, Math.trunc(config.maxNotesPerEntity ?? DEFAULT_MAX_NOTES));
  const notesByEntity = new Map<string, ReflectionNote[]>();
  const pending = new Set<Promise<void>>();
  let noteSeq = 0;
  let unloaded = false;

  ctx.effect(() => () => { unloaded = true; notesByEntity.clear(); }, `${name}:state`);

  // Foreground 'main' loop: static prompt guide + read-only per-entity inspector.
  ctx.prompts.section({
    name: 'reflection-guide',
    order: 40,
    loops: ['main'],
    text: '后台反思循环会在每轮有效回复后自动沉淀要点；需要回顾近期反思时可调用 `inspect_reflection_notes`。',
  });

  ctx.tools.register(defineTool<{ readonly limit?: number; readonly tag?: string }, { readonly entityId: string; readonly count: number; readonly notes: readonly ReflectionNote[] }>({
    name: 'inspect_reflection_notes',
    description: '读取当前伙伴自己的后台反思笔记（按实体严格隔离）。',
    mode: 'read',
    loops: ['main'],
    parameters: INSPECT_NOTES_PARAMS,
    async execute(args, exec) {
      const all = notesByEntity.get(exec.entityId) ?? [];
      const tagFilter = typeof args.tag === 'string' ? args.tag.trim() : '';
      const filtered = tagFilter !== '' ? all.filter((n) => n.tag === tagFilter) : all;
      const notes = filtered.slice(-(args.limit ?? 20));
      return { entityId: exec.entityId, count: notes.length, notes };
    },
  }));

  // Background 'reflection' loop: dedicated system section + write tool.
  ctx.prompts.section({
    name: 'reflection-system',
    order: 10,
    loops: ['reflection'],
    text: '你是后台反思循环。仅根据给定回合摘要调用 `save_reflection_note` 记录一条精炼笔记，不要对用户发言。',
  });

  ctx.tools.register(defineTool<{ readonly summary: string; readonly tag?: string }, { readonly ok: true; readonly note: ReflectionNote }>({
    name: 'save_reflection_note',
    description: '在后台反思循环中保存一条归属于当前伙伴的反思笔记。',
    mode: 'write',
    loops: ['reflection'],
    parameters: SAVE_NOTE_PARAMS,
    async execute(args, exec) {
      const summary = args.summary.trim();
      if (summary === '') throw new Error('summary 不能为空白');
      const rawTag = typeof args.tag === 'string' ? args.tag.trim() : '';
      const metaTurn = exec.trigger.meta['sourceTurnId'];
      const note: ReflectionNote = {
        noteId: `refl-${++noteSeq}`,
        summary,
        tag: rawTag !== '' ? rawTag : null,
        sourceTurnId: typeof metaTurn === 'string' ? metaTurn : exec.turnId,
        createdAtMs: Date.now(),
      };
      const list = notesByEntity.get(exec.entityId) ?? [];
      list.push(note);
      if (list.length > maxNotes) list.splice(0, list.length - maxNotes);
      notesByEntity.set(exec.entityId, list);
      return { ok: true, note };
    },
  }));

  // Per-entity hook: schedule isolated background reflection after main responded turns.
  ctx.entities.onAttach((scope) => {
    let detached = false;
    scope.ctx.on('turn/post-commit', (record: TurnCommittedRecord): void => {
      if (unloaded || detached || record.entityId !== scope.entityId) return;
      if (record.loopKind !== 'main' || record.outcome.status !== 'responded') return;
      const task = Promise.resolve()
        .then(() => scope.loops.runOnce(REFLECTION_LOOP_SPEC, {
          sourceKind: 'schedule',
          sourceActorId: scope.entityId,
          content: buildReflectionInput(record),
          allowSilence: true,
          meta: { sourceTurnId: record.turnId, sourceEventId: record.eventId },
        }))
        .then(() => undefined, (err: unknown) => { config.onReflectionError?.(scope.entityId, err); });
      pending.add(task);
      globalPending.add(task);
      void task.finally(() => { pending.delete(task); globalPending.delete(task); });
      config.onReflectionScheduled?.(scope.entityId, task);
    });
    return () => { detached = true; notesByEntity.delete(scope.entityId); };
  });

  config.onReady?.({
    async awaitIdle(): Promise<void> {
      while (pending.size > 0) await Promise.allSettled([...pending]);
    },
  });
}

export default { name, inject, apply };
