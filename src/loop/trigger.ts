/**
 * Unified inbound trigger normalization for L1 EntityLoop (§7.1).
 *
 * Maps caller-supplied `TriggerInput` into a frozen, validated `TriggerEnvelope`
 * carrying deterministic `taskType`, `allowSilence`, and `maxStepsPerTurn`
 * defaults for all five source categories.
 */

import { randomUUID } from 'node:crypto';
import type {
  Json,
  TriggerEnvelope,
  TriggerInput,
  TriggerSourceKind,
  TriggerTaskType,
} from '@wisp/plugin-api';

import { WispError } from '../kernel/errors.js';

/** Default per-turn LLM step cap by trigger source category (§7.1). */
export const DEFAULT_MAX_STEPS_BY_SOURCE: Readonly<Record<TriggerSourceKind, number>> =
  Object.freeze({
    'ui-user': 6,
    external: 4,
    observation: 4,
    peer: 2,
    schedule: 3,
  });

const DEFAULT_TASK_TYPE_BY_SOURCE: Readonly<Record<TriggerSourceKind, TriggerTaskType>> =
  Object.freeze({
    'ui-user': 'user',
    external: 'external',
    observation: 'external',
    peer: 'peer',
    schedule: 'idle',
  });

const VALID_SOURCE_KINDS: ReadonlySet<string> = new Set<TriggerSourceKind>([
  'ui-user',
  'external',
  'observation',
  'peer',
  'schedule',
]);

const VALID_TASK_TYPES: ReadonlySet<string> = new Set<TriggerTaskType>([
  'user',
  'external',
  'peer',
  'idle',
]);

export interface NormalizeTriggerOptions {
  /** Override default scheduler taskType (e.g. background loop spec default). */
  readonly defaultTaskType?: TriggerTaskType | undefined;
  /** Override default maxStepsPerTurn when caller did not supply one on `input`. */
  readonly defaultMaxSteps?: number | undefined;
  /** Wall-clock timestamp fallback when `input.createdAtMs` is omitted. */
  readonly nowMs?: number | undefined;
}

/** Map a `TriggerSourceKind` to its default scheduler `TriggerTaskType`. */
export function defaultTaskTypeForSource(sourceKind: TriggerSourceKind): TriggerTaskType {
  return DEFAULT_TASK_TYPE_BY_SOURCE[sourceKind];
}

/** Map a `TriggerSourceKind` to its default D6 `allowSilence` flag. */
export function defaultAllowSilenceForSource(sourceKind: TriggerSourceKind): boolean {
  return sourceKind !== 'ui-user';
}

function assertPositiveInt(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new WispError('INVALID_PARAMS', `${label} 必须是正整数（收到 ${String(value)}）`);
  }
  return value;
}

/**
 * Normalize a caller-supplied `TriggerInput` into a frozen `TriggerEnvelope`.
 */
export function normalizeTriggerInput(
  input: TriggerInput,
  options?: NormalizeTriggerOptions,
): TriggerEnvelope {
  if (input === null || typeof input !== 'object') {
    throw new WispError('INVALID_PARAMS', 'TriggerInput 必须是对象');
  }
  if (typeof input.sourceKind !== 'string' || !VALID_SOURCE_KINDS.has(input.sourceKind)) {
    throw new WispError(
      'INVALID_PARAMS',
      `非法 TriggerInput.sourceKind：${String(input.sourceKind)}`,
    );
  }
  if (typeof input.content !== 'string') {
    throw new WispError('INVALID_PARAMS', 'TriggerInput.content 必须是字符串');
  }

  const sourceKind = input.sourceKind;

  let eventId: string;
  if (input.eventId !== undefined) {
    if (typeof input.eventId !== 'string' || input.eventId.trim() === '') {
      throw new WispError('INVALID_PARAMS', 'TriggerInput.eventId 必须是非空字符串');
    }
    eventId = input.eventId.trim();
  } else {
    eventId = randomUUID();
  }

  let taskType: TriggerTaskType;
  if (options?.defaultTaskType !== undefined) {
    if (!VALID_TASK_TYPES.has(options.defaultTaskType)) {
      throw new WispError(
        'INVALID_PARAMS',
        `非法 defaultTaskType：${String(options.defaultTaskType)}`,
      );
    }
    taskType = options.defaultTaskType;
  } else {
    taskType = DEFAULT_TASK_TYPE_BY_SOURCE[sourceKind];
  }

  let allowSilence: boolean;
  if (input.allowSilence !== undefined) {
    if (typeof input.allowSilence !== 'boolean') {
      throw new WispError('INVALID_PARAMS', 'TriggerInput.allowSilence 必须是布尔值');
    }
    allowSilence = input.allowSilence;
  } else {
    allowSilence = defaultAllowSilenceForSource(sourceKind);
  }

  let maxStepsPerTurn: number;
  if (input.maxStepsPerTurn !== undefined) {
    maxStepsPerTurn = assertPositiveInt(input.maxStepsPerTurn, 'TriggerInput.maxStepsPerTurn');
  } else if (options?.defaultMaxSteps !== undefined) {
    maxStepsPerTurn = assertPositiveInt(options.defaultMaxSteps, 'options.defaultMaxSteps');
  } else {
    maxStepsPerTurn = DEFAULT_MAX_STEPS_BY_SOURCE[sourceKind];
  }

  const sourceActorId =
    input.sourceActorId === undefined || input.sourceActorId === null
      ? null
      : typeof input.sourceActorId === 'string'
        ? input.sourceActorId
        : (() => {
            throw new WispError('INVALID_PARAMS', 'TriggerInput.sourceActorId 必须是字符串或 null');
          })();

  const rootId =
    input.rootId === undefined || input.rootId === null
      ? null
      : typeof input.rootId === 'string'
        ? input.rootId
        : (() => {
            throw new WispError('INVALID_PARAMS', 'TriggerInput.rootId 必须是字符串或 null');
          })();

  let createdAtMs: number;
  if (input.createdAtMs !== undefined) {
    if (
      typeof input.createdAtMs !== 'number' ||
      !Number.isSafeInteger(input.createdAtMs) ||
      input.createdAtMs < 0
    ) {
      throw new WispError('INVALID_PARAMS', 'TriggerInput.createdAtMs 必须是非负安全整数');
    }
    createdAtMs = input.createdAtMs;
  } else if (options?.nowMs !== undefined) {
    createdAtMs = Math.max(0, Math.trunc(options.nowMs));
  } else {
    createdAtMs = Date.now();
  }

  let meta: Readonly<Record<string, Json>>;
  if (input.meta === undefined) {
    meta = Object.freeze({});
  } else if (
    input.meta !== null &&
    typeof input.meta === 'object' &&
    !Array.isArray(input.meta)
  ) {
    meta = Object.freeze({ ...input.meta });
  } else {
    throw new WispError('INVALID_PARAMS', 'TriggerInput.meta 必须是纯对象');
  }

  return Object.freeze({
    eventId,
    sourceKind,
    taskType,
    sourceActorId,
    content: input.content,
    allowSilence,
    maxStepsPerTurn,
    rootId,
    createdAtMs,
    meta,
  });
}
