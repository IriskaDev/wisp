/**
 * Deterministic retry-policy validation and normalization for LLM provider
 * adapters.
 *
 * Rationale: the kernel owns retries (a single wrapper), adapters only *declare*
 * a policy. Declarative policies are hand-written and frequently partial — a
 * missing delay field previously produced `initialDelayMs * 2 ** n === NaN`,
 * which silently disabled backoff while looking configured. Everything here is
 * therefore validated and defaulted into a fully finite shape, and any typo'd
 * key is rejected instead of ignored.
 */

/** Failure categories shared by every provider adapter. */
export type LlmFailureCode =
  | 'AUTH'
  | 'RATE_LIMIT'
  | 'SERVER'
  | 'TRANSPORT'
  | 'TIMEOUT'
  | 'EMPTY_RESPONSE'
  | 'MALFORMED_TOOL_ARGS'
  | 'CONTEXT_OVERFLOW'
  | 'QUOTA'
  | 'MODEL_NOT_ALLOWED'
  | 'TOOL_SEQUENCE_BROKEN'
  | 'ABORTED'
  | 'UNKNOWN';

export const LLM_FAILURE_CODES: readonly LlmFailureCode[] = Object.freeze([
  'AUTH',
  'RATE_LIMIT',
  'SERVER',
  'TRANSPORT',
  'TIMEOUT',
  'EMPTY_RESPONSE',
  'MALFORMED_TOOL_ARGS',
  'CONTEXT_OVERFLOW',
  'QUOTA',
  'MODEL_NOT_ALLOWED',
  'TOOL_SEQUENCE_BROKEN',
  'ABORTED',
  'UNKNOWN',
]);

const LLM_FAILURE_CODE_SET: ReadonlySet<string> = new Set(LLM_FAILURE_CODES);

export type LlmRetryMode = 'none' | 'normal' | 'backoff';

export interface LlmRetryBackoff {
  readonly initialDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly jitterRatio?: number;
}

/**
 * Adapter-declared retry policy.
 *
 * Delays may be given flat (`initialDelayMs` at the top level) or nested under
 * `backoff`; supplying both forms with different values is rejected so a
 * half-edited policy cannot silently pick the wrong one.
 */
export interface LlmRetryPolicy {
  readonly mode?: LlmRetryMode;
  readonly maxRetries?: number;
  readonly initialDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly jitterRatio?: number;
  readonly backoff?: LlmRetryBackoff;
  readonly retryableCodes?: readonly LlmFailureCode[];
}

/** Fully resolved policy: every field is present and every number is finite. */
export interface ResolvedLlmRetryPolicy {
  readonly mode: LlmRetryMode;
  readonly maxRetries: number;
  readonly initialDelayMs: number;
  readonly maxDelayMs: number;
  readonly jitterRatio: number;
  readonly retryableCodes: readonly LlmFailureCode[];
}

/**
 * Default retryable set.
 *
 * Deliberately excludes `EMPTY_RESPONSE`: an empty reply is a semantic failure
 * (the model produced no text and no tool call), and retrying it just burns
 * quota while hiding the defect. Also excludes every terminal category
 * (`AUTH`, `QUOTA`, `CONTEXT_OVERFLOW`, ...) that cannot succeed on replay.
 */
export const DEFAULT_LLM_RETRYABLE_CODES: readonly LlmFailureCode[] = Object.freeze([
  'RATE_LIMIT',
  'SERVER',
  'TRANSPORT',
  'TIMEOUT',
]);

/**
 * Categories a plugin can never opt into retrying.
 *
 * An adapter may set `retryable: true` on a {@link LlmProviderError} to widen
 * the declared policy for a *transient* code, but it must not be able to reopen
 * a category that cannot succeed on replay. Without this list, one mistaken
 * `retryable: true` would burn the configured attempts on every auth failure,
 * quota exhaustion and context overflow — the kernel's policy is supposed to be
 * the single place that decides this.
 *
 * `EMPTY_RESPONSE` is here as well: it is a semantic failure, not a transport
 * one, and replaying it only hides the defect while spending quota.
 */
export const NEVER_RETRYABLE_LLM_CODES: readonly LlmFailureCode[] = Object.freeze([
  'EMPTY_RESPONSE',
  'ABORTED',
  'AUTH',
  'QUOTA',
  'CONTEXT_OVERFLOW',
  'MODEL_NOT_ALLOWED',
  // A broken tool sequence is a message-history invariant violation: replaying
  // the same bytes fails the same way, so retrying only hides it.
  'TOOL_SEQUENCE_BROKEN',
  // The kernel already treats unknown errors as non-transient ("retrying them
  // hides the defect"); this keeps an adapter from overriding that judgement.
  'UNKNOWN',
]);

/**
 * Whether an adapter's explicit `retryable: true` may apply to `code`.
 *
 * The only legitimate use of the flag is widening within the transient family;
 * everything else is the policy's call.
 */
export function isNeverRetryable(code: LlmFailureCode): boolean {
  return NEVER_RETRYABLE_LLM_CODES.includes(code);
}

export const DEFAULT_LLM_RETRY_MODE: LlmRetryMode = 'normal';
export const DEFAULT_LLM_MAX_RETRIES = 2;
export const DEFAULT_LLM_INITIAL_DELAY_MS = 1000;
export const DEFAULT_LLM_MAX_DELAY_MS = 30_000;
export const DEFAULT_LLM_JITTER_RATIO = 0.2;

/** Upper bounds keeping the resolved policy inside scheduler-safe ranges. */
export const MAX_LLM_RETRIES = 10;
export const MAX_LLM_DELAY_MS = 5 * 60_000;

const POLICY_KEYS: ReadonlySet<string> = new Set([
  'mode',
  'maxRetries',
  'initialDelayMs',
  'maxDelayMs',
  'jitterRatio',
  'backoff',
  'retryableCodes',
]);

const BACKOFF_KEYS: ReadonlySet<string> = new Set([
  'initialDelayMs',
  'maxDelayMs',
  'jitterRatio',
]);

export class LlmRetryPolicyError extends Error {
  readonly label: string;

  constructor(label: string, message: string) {
    super(`${label}: ${message}`);
    this.name = 'LlmRetryPolicyError';
    this.label = label;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function fail(label: string, message: string): never {
  throw new LlmRetryPolicyError(label, message);
}

function readFiniteNumber(
  source: Record<string, unknown>,
  key: string,
  where: string,
  label: string,
): number | undefined {
  const raw = source[key];
  if (raw === undefined) return undefined;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    fail(label, `${where}.${key} 必须是有限数字（收到 ${JSON.stringify(raw)}）`);
  }
  if (raw < 0) {
    fail(label, `${where}.${key} 不能为负（收到 ${raw}）`);
  }
  return raw;
}

function readMode(raw: unknown, label: string): LlmRetryMode | undefined {
  if (raw === undefined) return undefined;
  if (raw !== 'none' && raw !== 'normal' && raw !== 'backoff') {
    fail(label, `mode 只能是 none / normal / backoff（收到 ${JSON.stringify(raw)}）`);
  }
  return raw;
}

function readMaxRetries(raw: unknown, label: string): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    fail(label, `maxRetries 必须是有限数字（收到 ${JSON.stringify(raw)}）`);
  }
  if (!Number.isSafeInteger(raw) || raw < 0 || raw > MAX_LLM_RETRIES) {
    fail(label, `maxRetries 必须是 [0, ${MAX_LLM_RETRIES}] 的整数（收到 ${raw}）`);
  }
  return raw;
}

function readRetryableCodes(
  raw: unknown,
  label: string,
): readonly LlmFailureCode[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    fail(label, 'retryableCodes 必须是数组');
  }
  const out: LlmFailureCode[] = [];
  const seen = new Set<string>();
  for (const entry of raw as unknown[]) {
    if (typeof entry !== 'string' || !LLM_FAILURE_CODE_SET.has(entry)) {
      fail(
        label,
        `retryableCodes 含非法失败码 ${JSON.stringify(entry)}（合法值：${LLM_FAILURE_CODES.join(' / ')}）`,
      );
    }
    if (seen.has(entry)) continue;
    seen.add(entry);
    out.push(entry as LlmFailureCode);
  }
  return out;
}

function resolveBackoffField(
  flat: number | undefined,
  nested: number | undefined,
  name: string,
  label: string,
): number | undefined {
  if (flat !== undefined && nested !== undefined && flat !== nested) {
    fail(label, `backoff.${name}（${nested}）与顶层 ${name}（${flat}）冲突，只能保留一处`);
  }
  return nested ?? flat;
}

/**
 * Validate an adapter-declared retry policy and normalize it into a fully
 * finite shape.
 *
 * Accepts `undefined` (all defaults), rejects non-plain objects, arrays, and
 * unknown keys — including common typos such as `maxRetry` inside `backoff`.
 *
 * @param input Adapter-declared policy, normally straight from adapter source.
 * @param label Shown in error messages so a bad plugin is identifiable.
 */
export function resolveRetryPolicy(
  input?: unknown,
  label = 'llm-retry-policy',
): ResolvedLlmRetryPolicy {
  if (input === undefined) {
    return {
      mode: DEFAULT_LLM_RETRY_MODE,
      maxRetries: DEFAULT_LLM_MAX_RETRIES,
      initialDelayMs: DEFAULT_LLM_INITIAL_DELAY_MS,
      maxDelayMs: DEFAULT_LLM_MAX_DELAY_MS,
      jitterRatio: DEFAULT_LLM_JITTER_RATIO,
      retryableCodes: [...DEFAULT_LLM_RETRYABLE_CODES],
    };
  }
  if (!isPlainObject(input)) {
    fail(label, `重试策略必须是普通对象（收到 ${Array.isArray(input) ? 'array' : typeof input}）`);
  }

  for (const key of Object.keys(input)) {
    if (!POLICY_KEYS.has(key)) {
      fail(label, `重试策略含未知键 ${key}（合法键：${[...POLICY_KEYS].join(' / ')}）`);
    }
  }

  const mode = readMode(input['mode'], label) ?? DEFAULT_LLM_RETRY_MODE;
  const maxRetries = readMaxRetries(input['maxRetries'], label);
  const jitterRatio = readFiniteNumber(input, 'jitterRatio', 'policy', label);

  let backoff: Record<string, unknown> | undefined;
  const rawBackoff = input['backoff'];
  if (rawBackoff !== undefined) {
    if (!isPlainObject(rawBackoff)) {
      fail(label, 'backoff 必须是普通对象');
    }
    backoff = rawBackoff;
    for (const key of Object.keys(backoff)) {
      if (!BACKOFF_KEYS.has(key)) {
        fail(label, `backoff 含未知键 ${key}（合法键：${[...BACKOFF_KEYS].join(' / ')}）`);
      }
    }
  }

  const flatInitial = readFiniteNumber(input, 'initialDelayMs', 'policy', label);
  const flatMax = readFiniteNumber(input, 'maxDelayMs', 'policy', label);
  const nestedInitial =
    backoff === undefined
      ? undefined
      : readFiniteNumber(backoff, 'initialDelayMs', 'policy.backoff', label);
  const nestedMax =
    backoff === undefined
      ? undefined
      : readFiniteNumber(backoff, 'maxDelayMs', 'policy.backoff', label);
  const nestedJitter =
    backoff === undefined
      ? undefined
      : readFiniteNumber(backoff, 'jitterRatio', 'policy.backoff', label);

  const initialDelayMs =
    resolveBackoffField(flatInitial, nestedInitial, 'initialDelayMs', label) ??
    DEFAULT_LLM_INITIAL_DELAY_MS;
  const maxDelayMs =
    resolveBackoffField(flatMax, nestedMax, 'maxDelayMs', label) ?? DEFAULT_LLM_MAX_DELAY_MS;
  const resolvedJitter =
    resolveBackoffField(jitterRatio, nestedJitter, 'jitterRatio', label) ??
    DEFAULT_LLM_JITTER_RATIO;

  if (maxDelayMs > MAX_LLM_DELAY_MS) {
    fail(label, `maxDelayMs 不能超过 ${MAX_LLM_DELAY_MS}（收到 ${maxDelayMs}）`);
  }
  if (maxDelayMs < initialDelayMs) {
    fail(label, `maxDelayMs（${maxDelayMs}）不能小于 initialDelayMs（${initialDelayMs}）`);
  }
  if (resolvedJitter > 1) {
    fail(label, `jitterRatio 必须落在 [0, 1]（收到 ${resolvedJitter}）`);
  }

  const retryableCodes =
    readRetryableCodes(input['retryableCodes'], label) ?? [...DEFAULT_LLM_RETRYABLE_CODES];

  // `mode: 'none'` is a hard switch: a policy that also asks for retries is
  // contradictory, so maxRetries is forced to zero rather than honored.
  const resolvedMaxRetries = mode === 'none' ? 0 : (maxRetries ?? DEFAULT_LLM_MAX_RETRIES);

  return {
    mode,
    maxRetries: resolvedMaxRetries,
    initialDelayMs,
    maxDelayMs,
    jitterRatio: resolvedJitter,
    retryableCodes,
  };
}

/** Whether `code` is retryable under a resolved policy. */
export function isRetryableLlmFailure(
  policy: ResolvedLlmRetryPolicy,
  code: LlmFailureCode,
): boolean {
  if (policy.mode === 'none' || policy.maxRetries === 0) return false;
  return policy.retryableCodes.includes(code);
}

/**
 * Delay before retry attempt `attempt` (1-based), exponential with jitter.
 *
 * Both terms are proven finite because the policy was validated on entry; the
 * `Math.min` guard keeps the exponential from reaching `Infinity` for extreme
 * retry counts.
 */
export function computeRetryDelayMs(
  policy: ResolvedLlmRetryPolicy,
  attempt: number,
  random: () => number = Math.random,
): number {
  const safeAttempt = Number.isFinite(attempt) && attempt > 0 ? Math.floor(attempt) : 1;
  const exponent = Math.min(safeAttempt - 1, 30);
  const base = Math.min(policy.initialDelayMs * 2 ** exponent, policy.maxDelayMs);
  if (policy.jitterRatio <= 0) return Math.max(0, Math.round(base));
  const sample = random();
  const normalized = Number.isFinite(sample) ? Math.min(Math.max(sample, 0), 1) : 0;
  const spread = base * policy.jitterRatio;
  const jittered = base - spread + 2 * spread * normalized;
  return Math.max(0, Math.round(Math.min(Math.max(jittered, 0), policy.maxDelayMs)));
}
