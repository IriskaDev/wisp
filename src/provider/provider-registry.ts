/**
 * LLM provider adapter registry (Track B) + the single retry executor.
 *
 * Two responsibilities live here on purpose:
 *
 *   1. **Ownership & lifecycle** — which plugin registered which `providerId`,
 *      so a plugin disable/unload reclaims exactly its own entries and a plugin
 *      can never shadow another plugin's or a stored provider's id.
 *   2. **Retry authority** — adapters *declare* a policy; this file is the only
 *      place that executes it. Keeping retries here (rather than trusting each
 *      adapter) is what makes backoff, deadline and abort semantics uniform.
 *
 * The executor also re-checks the empty-response invariant after the adapter
 * returns: an adapter that hands back `{ text: '', toolCalls: [] }` must surface
 * as a failure, never as a successful silent turn — regardless of whether the
 * adapter also returned reasoning text.
 */

import { boundTraceText } from '../telemetry/index.js';
import { WispError } from '../kernel/errors.js';
import { validateProviderId } from '../entity/schema.js';
import {
  computeRetryDelayMs,
  isNeverRetryable,
  isRetryableLlmFailure,
  LLM_FAILURE_CODES,
  LlmProviderError,
  resolveRetryPolicy,
  type GatewayResult as AdapterGatewayResult,
  type LlmFailureCode,
  type LlmProviderAdapter,
  type LlmProviderDescriptor,
  type LlmProviderModelInfo,
  type LlmRetryPolicy,
  type ResolvedLlmRetryPolicy,
} from '@wisp/plugin-api';

import {
  AbortError,
  downgradeImagesForTextOnlyModel,
  GatewayTemporaryError,
  isExplicitlyTextOnlyModel,
} from './index.js';
import type { Gateway, GatewayRequest, GatewayResult } from './index.js';

/**
 * Bound on the reasoning snippet attached to a failure. Same reasoning as the
 * HTTP gateway's bound: this is diagnostics on an exception, not a transcript.
 */
const FAILURE_REASONING_MAX_CHARS = 8_192;

function boundFailureReasoning(reasoning: string | null | undefined): string | null {
  if (reasoning === null || reasoning === undefined || reasoning === '') return null;
  return boundTraceText(reasoning, FAILURE_REASONING_MAX_CHARS).text;
}

/** Sleep that wakes immediately (via `AbortError`) when the signal fires. */
function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new AbortError());
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new AbortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Cached model snapshot for one registered provider. */
interface ProviderModelsCache {
  readonly models: readonly LlmProviderModelInfo[];
  readonly fetchedAtMs: number;
}

interface RegisteredProviderEntry {
  readonly providerId: string;
  readonly pluginId: string | null;
  readonly adapter: LlmProviderAdapter;
  readonly retryPolicy: ResolvedLlmRetryPolicy;
  readonly ownerToken: object;
  modelsCache: ProviderModelsCache | null;
}

export interface LlmProviderRegistryDeps {
  /** Stored `providers.json` ids; plugin ids may not shadow them. */
  readonly configuredProviderIds: () => readonly string[];
  /** Notified after any provider set / model snapshot change. */
  readonly onProvidersChanged?: ((providerId?: string) => void) | undefined;
  /** Injectable sleep so retry tests do not wait wall-clock. */
  readonly sleepImpl?: ((ms: number, signal: AbortSignal) => Promise<void>) | undefined;
  readonly random?: (() => number) | undefined;
}

/**
 * Validate and normalize an adapter's declared retry policy.
 *
 * Exposed so the control plane can report the *effective* policy of a plugin
 * provider without duplicating the validation rules.
 */
export function resolveAdapterRetryPolicy(
  adapter: Pick<LlmProviderAdapter, 'retryPolicy' | 'id'>,
): ResolvedLlmRetryPolicy {
  return resolveRetryPolicy(adapter.retryPolicy, `llm-provider(${adapter.id})`);
}

function normalizeModelInfo(raw: unknown): LlmProviderModelInfo | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const id = obj['id'];
  if (typeof id !== 'string' || id.trim() === '') return null;
  const displayName = obj['displayName'];
  const description = obj['description'];
  const contextWindowTokens = obj['contextWindowTokens'];
  const maxOutputTokens = obj['maxOutputTokens'];
  const credits = obj['credits'];
  const inputModalities = obj['inputModalities'];
  return {
    id,
    ...(typeof displayName === 'string' && displayName !== '' ? { displayName } : {}),
    ...(typeof description === 'string' && description !== '' ? { description } : {}),
    ...(typeof contextWindowTokens === 'number' &&
    Number.isSafeInteger(contextWindowTokens) &&
    contextWindowTokens > 0
      ? { contextWindowTokens }
      : {}),
    ...(typeof maxOutputTokens === 'number' &&
    Number.isSafeInteger(maxOutputTokens) &&
    maxOutputTokens > 0
      ? { maxOutputTokens }
      : {}),
    ...(typeof credits === 'number' && Number.isFinite(credits) ? { credits } : {}),
    ...(Array.isArray(inputModalities)
      ? {
          inputModalities: (inputModalities as unknown[]).filter(
            (m): m is 'text' | 'image' => m === 'text' || m === 'image',
          ),
        }
      : {}),
  };
}

/** Guard against an adapter returning a structurally invalid model list. */
function normalizeModelList(raw: unknown): readonly LlmProviderModelInfo[] {
  if (!Array.isArray(raw)) return [];
  const out: LlmProviderModelInfo[] = [];
  const seen = new Set<string>();
  for (const entry of raw as unknown[]) {
    const model = normalizeModelInfo(entry);
    if (model === null || seen.has(model.id)) continue;
    seen.add(model.id);
    out.push(model);
  }
  return out;
}

export class LlmProviderRegistry {
  readonly #deps: LlmProviderRegistryDeps;
  readonly #entries = new Map<string, RegisteredProviderEntry>();
  /**
   * Ids any plugin has registered during this process, including ones whose
   * plugin has since been disabled or removed. Used only to tell
   * "plugin not enabled" apart from "never existed"; see `everRegistered()`.
   */
  readonly #everRegistered = new Set<string>();
  readonly #sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly #random: () => number;

  constructor(deps: LlmProviderRegistryDeps) {
    this.#deps = deps;
    this.#sleep = deps.sleepImpl ?? sleepAbortable;
    this.#random = deps.random ?? Math.random;
  }

  /**
   * Register `providerIds` for one adapter and return a disposal handle.
   *
   * Every id is validated and conflict-checked before anything is committed, so
   * a partially invalid request leaves the previous mapping untouched.
   */
  register(
    ownerToken: object,
    pluginId: string | null,
    providerIds: readonly string[],
    adapter: LlmProviderAdapter,
  ): { dispose(): void; replace(nextProviderIds: readonly string[]): void } {
    if (!Array.isArray(providerIds) || providerIds.length === 0) {
      throw new WispError('INVALID_PARAMS', 'registerProvider 至少需要一个 providerId');
    }
    const validated = this.#validateIds(providerIds);
    this.#assertNoConflicts(validated, ownerToken);

    const retryPolicy = resolveAdapterRetryPolicy(adapter);
    const previous = new Map<string, RegisteredProviderEntry>();
    for (const id of validated) {
      const existing = this.#entries.get(id);
      if (existing !== undefined) previous.set(id, existing);
    }

    const entries: RegisteredProviderEntry[] = validated.map((providerId) => ({
      providerId,
      pluginId,
      adapter,
      retryPolicy,
      ownerToken,
      modelsCache: null,
    }));
    this.#commit(entries);
    for (const id of validated) this.#everRegistered.add(id);
    this.#deps.onProvidersChanged?.();

    let committed = [...validated];
    let disposed = false;
    return {
      dispose: (): void => {
        if (disposed) return;
        disposed = true;
        let changed = false;
        for (const id of committed) {
          const current = this.#entries.get(id);
          if (current === undefined || current.ownerToken !== ownerToken) continue;
          this.#entries.delete(id);
          changed = true;
        }
        committed = [];
        if (changed) this.#deps.onProvidersChanged?.();
      },
      replace: (nextProviderIds: readonly string[]): void => {
        if (disposed) return;
        const nextValidated = this.#validateIds(nextProviderIds);
        this.#assertNoConflicts(nextValidated, ownerToken);
        const nextSet = new Set(nextValidated);
        const nextEntries: RegisteredProviderEntry[] = nextValidated.map((providerId) => {
          const existing = this.#entries.get(providerId);
          const carried =
            existing !== undefined && existing.ownerToken === ownerToken
              ? existing.modelsCache
              : null;
          return {
            providerId,
            pluginId,
            adapter,
            retryPolicy,
            ownerToken,
            modelsCache: carried,
          };
        });
        // Commit only after the whole batch validated (atomic swap): ids this
        // handle owned but the new set drops are removed, and only ids that this
        // owner actually holds are touched.
        const previous = committed;
        for (const id of previous) {
          if (nextSet.has(id)) continue;
          const current = this.#entries.get(id);
          if (current !== undefined && current.ownerToken === ownerToken) {
            this.#entries.delete(id);
          }
        }
        this.#commit(nextEntries);
        for (const id of nextValidated) this.#everRegistered.add(id);
        committed = [...nextValidated];
        this.#deps.onProvidersChanged?.();
      },
    };
  }

  has(providerId: string): boolean {
    return this.#entries.has(providerId);
  }

  /**
   * Whether this id has **ever** been registered by a plugin in this process.
   *
   * Kept separate from `has()` because the two answer different questions:
   * `has()` is "can it be used right now", this is "is it a plugin provider at
   * all". `assertProviderExists` needs the latter — when a plugin is disabled
   * the live map is already empty, and answering with `has()` would make a
   * perfectly valid, merely-disabled provider look like it never existed.
   *
   * Deliberately a record of registrations, not an inference from the id's
   * shape: shape-based guessing (`looks like a slug, so it must be a plugin`)
   * would report `PROVIDER_PLUGIN_INACTIVE` for arbitrary unknown ids and send
   * users to the plugin manager for a provider that simply does not exist.
   */
  everRegistered(providerId: string): boolean {
    return this.#everRegistered.has(providerId);
  }

  get(providerId: string): LlmProviderAdapter | undefined {
    return this.#entries.get(providerId)?.adapter;
  }

  /** Owning plugin of a registered provider (`null` for host-registered ones). */
  pluginIdOf(providerId: string): string | null | undefined {
    const entry = this.#entries.get(providerId);
    return entry === undefined ? undefined : entry.pluginId;
  }

  retryPolicyOf(providerId: string): ResolvedLlmRetryPolicy | undefined {
    return this.#entries.get(providerId)?.retryPolicy;
  }

  /** Cached model catalog for context-window resolution; `null` when never fetched. */
  modelsOf(providerId: string): readonly LlmProviderModelInfo[] | null {
    return this.#entries.get(providerId)?.modelsCache?.models ?? null;
  }

  modelsFetchedAtOf(providerId: string): number | null {
    return this.#entries.get(providerId)?.modelsCache?.fetchedAtMs ?? null;
  }

  setModels(providerId: string, models: readonly LlmProviderModelInfo[]): void {
    const entry = this.#entries.get(providerId);
    if (entry === undefined) return;
    entry.modelsCache = { models: normalizeModelList(models), fetchedAtMs: Date.now() };
    this.#deps.onProvidersChanged?.(providerId);
  }

  clearModels(providerId: string): void {
    const entry = this.#entries.get(providerId);
    if (entry === undefined) return;
    entry.modelsCache = null;
    this.#deps.onProvidersChanged?.(providerId);
  }

  list(): readonly LlmProviderDescriptor[] {
    return [...this.#entries.values()].map((entry) => ({
      providerId: entry.providerId,
      pluginId: entry.pluginId,
      displayName: entry.adapter.displayName ?? entry.adapter.id,
      ...(entry.adapter.description === undefined
        ? {}
        : { description: entry.adapter.description }),
      supportsAuth: entry.adapter.auth !== undefined,
    }));
  }

  ids(): readonly string[] {
    return [...this.#entries.keys()];
  }

  /**
   * Wrap an adapter as a `Gateway` with the kernel's retry semantics.
   *
   * Each call resolves the *current* entry so a `replace()` mid-flight still
   * routes to the right adapter and policy.
   */
  gatewayFor(providerId: string): Gateway | undefined {
    if (!this.#entries.has(providerId)) return undefined;
    return new LlmProviderGateway(this, providerId);
  }

  /** Execute one adapter call with retries per the resolved policy. */
  async complete(providerId: string, request: GatewayRequest): Promise<AdapterResult> {
    const entry = this.#entries.get(providerId);
    if (entry === undefined) {
      throw new GatewayTemporaryError(`插件提供商未注册或已停用：${providerId}`);
    }
    return await this.#executeWithRetry(entry, request);
  }

  /** List models through the adapter, with a bounded deadline maintained by caller. */
  async listModels(
    providerId: string,
    signal?: AbortSignal,
  ): Promise<readonly LlmProviderModelInfo[]> {
    const entry = this.#entries.get(providerId);
    if (entry === undefined || entry.adapter.listModels === undefined) {
      throw new WispError(
        'PROVIDER_UNSUPPORTED',
        `插件提供商不支持模型列表：${providerId}`,
        { providerId },
      );
    }
    const models = normalizeModelList(
      await entry.adapter.listModels(signal as AbortSignal | undefined),
    );
    entry.modelsCache = { models, fetchedAtMs: Date.now() };
    this.#deps.onProvidersChanged?.(providerId);
    return models;
  }

  #validateIds(providerIds: readonly string[]): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const raw of providerIds) {
      const id = validateProviderId(raw);
      if (seen.has(id)) {
        throw new WispError('INVALID_PARAMS', `registerProvider 含重复 providerId：${id}`, {
          providerId: id,
        });
      }
      seen.add(id);
      out.push(id);
    }
    return out;
  }

  #assertNoConflicts(providerIds: readonly string[], ownerToken: object): void {
    const configured = new Set(this.#deps.configuredProviderIds());
    for (const providerId of providerIds) {
      const existing = this.#entries.get(providerId);
      if (existing !== undefined && existing.ownerToken !== ownerToken) {
        throw new WispError(
          'PROVIDER_ID_CONFLICT',
          `providerId 已被其它插件注册：${providerId}`,
          { providerId },
        );
      }
      if (configured.has(providerId)) {
        throw new WispError(
          'PROVIDER_ID_CONFLICT',
          `providerId 与已配置的提供商冲突：${providerId}`,
          { providerId },
        );
      }
    }
  }

  #commit(entries: readonly RegisteredProviderEntry[]): void {
    for (const entry of entries) {
      const existing = this.#entries.get(entry.providerId);
      // Keep a previously fetched snapshot when re-registering the same adapter
      // object (plugin re-apply), so the model catalog survives a re-mount.
      const cache =
        entry.modelsCache ??
        (existing !== undefined && existing.adapter === entry.adapter ? existing.modelsCache : null);
      this.#entries.set(entry.providerId, { ...entry, modelsCache: cache });
    }
  }

  async #executeWithRetry(
    entry: RegisteredProviderEntry,
    request: GatewayRequest,
  ): Promise<AdapterResult> {
    const policy = entry.retryPolicy;
    const maxAttempts = policy.mode === 'none' ? 1 : policy.maxRetries + 1;
    let attempt = 0;
    let lastReasoning: string | null = null;

    const cachedModel = entry.modelsCache?.models.find((m) => m.id === request.modelId);
    const effectiveRequest = isExplicitlyTextOnlyModel(cachedModel?.inputModalities)
      ? { ...request, messages: downgradeImagesForTextOnlyModel(request.messages) }
      : request;

    for (;;) {
      attempt += 1;
      this.#assertCallable(effectiveRequest);

      let result: AdapterResult;
      try {
        result = await entry.adapter.complete(effectiveRequest);
      } catch (err: unknown) {
        if (err instanceof AbortError || request.signal.aborted) throw new AbortError();
        const normalized = this.#normalizeAdapterError(err, request);
        lastReasoning = normalized.reasoning ?? lastReasoning;
        if (attempt >= maxAttempts || !this.#shouldRetry(policy, normalized)) {
          throw this.#toGatewayError(normalized, lastReasoning, request);
        }
        const delay = this.#retryDelay(policy, attempt, normalized.retryAfterMs);
        if (!this.#canWait(request, delay)) {
          throw this.#toGatewayError(normalized, lastReasoning, request);
        }
        await this.#sleep(delay, request.signal);
        continue;
      }

      // Success path: validate the shape first, then enforce the empty-response
      // invariant *through the same error pipeline* as adapter failures.
      //
      // Why the shape check: an adapter is third-party code, and accessing
      // `result.text` on a malformed object throws a `TypeError` that would
      // surface as a kernel crash instead of a diagnosable provider fault. The
      // check runs before any property read for exactly that reason.
      if (!isWellFormedAdapterResult(result)) {
        const malformed = new LlmProviderError(
          'UNKNOWN',
          '模型适配器返回的结果结构不合法（缺少 text 或 toolCalls）',
          { retryable: false },
        );
        throw this.#toGatewayError(malformed, lastReasoning, request);
      }

      if (result.text.trim() === '' && result.toolCalls.length === 0) {
        const emptyError = new LlmProviderError(
          'EMPTY_RESPONSE',
          '模型服务返回空内容（text 与 toolCalls 均为空）',
          {
            retryable: false,
            ...(typeof result.reasoning === 'string' && result.reasoning !== ''
              ? { reasoning: result.reasoning }
              : {}),
          },
        );
        lastReasoning = emptyError.reasoning ?? lastReasoning;
        throw this.#toGatewayError(emptyError, lastReasoning, request);
      }
      return result;
    }
  }

  #assertCallable(request: GatewayRequest): void {
    if (request.signal.aborted) throw new AbortError();
    if (Number.isFinite(request.deadlineAt) && request.deadlineAt - Date.now() <= 0) {
      throw new GatewayTemporaryError('已超过本次调用的截止时间');
    }
  }

  #normalizeAdapterError(err: unknown, request: GatewayRequest): LlmProviderError {
    if (err instanceof LlmProviderError) return err;
    if (err instanceof AbortError || request.signal.aborted) {
      return new LlmProviderError('ABORTED', '调用被取消', { retryable: false });
    }
    // Unknown program bugs are not transient: retrying them hides the defect.
    return new LlmProviderError(
      'UNKNOWN',
      err instanceof Error ? err.message : String(err),
    );
  }

  #shouldRetry(policy: ResolvedLlmRetryPolicy, err: LlmProviderError): boolean {
    if (err.retryable === false) return false;
    if (err.retryable === true) {
      // An explicit opt-in can widen the declared set only inside the transient
      // family. It must never reopen a category that cannot succeed on replay
      // (auth, quota, context overflow, empty response), otherwise one mistaken
      // `retryable: true` in a plugin would burn every configured attempt.
      if (isNeverRetryable(err.code)) return false;
      return isRetryableLlmFailure(policy, err.code) || policy.maxRetries > 0;
    }
    return isRetryableLlmFailure(policy, err.code);
  }

  #retryDelay(
    policy: ResolvedLlmRetryPolicy,
    attempt: number,
    retryAfterMs: number | undefined,
  ): number {
    const backoff = computeRetryDelayMs(policy, attempt, this.#random);
    if (retryAfterMs === undefined || !Number.isFinite(retryAfterMs) || retryAfterMs <= 0) {
      return backoff;
    }
    return Math.min(Math.max(backoff, retryAfterMs), policy.maxDelayMs);
  }

  #canWait(request: GatewayRequest, delayMs: number): boolean {
    if (!Number.isFinite(request.deadlineAt)) return true;
    return request.deadlineAt - Date.now() > delayMs;
  }

  #toGatewayError(
    err: LlmProviderError,
    reasoning: string | null,
    request: GatewayRequest,
  ): Error {
    if (request.signal.aborted || err.code === 'ABORTED') return new AbortError();
    const detail = err.httpStatus === undefined ? '' : `（HTTP ${String(err.httpStatus)}）`;
    return new GatewayTemporaryError(
      `插件提供商故障[${err.code}]${detail}：${err.message}`,
      boundFailureReasoning(reasoning ?? err.reasoning),
    );
  }
}

/** `Gateway` facade so the scheduler can route plugin providers by id. */
class LlmProviderGateway implements Gateway {
  readonly providerId: string;
  readonly #registry: LlmProviderRegistry;

  constructor(registry: LlmProviderRegistry, providerId: string) {
    this.#registry = registry;
    this.providerId = providerId;
  }

  async invoke(request: GatewayRequest): Promise<GatewayResult> {
    const result = await this.#registry.complete(this.providerId, request);
    // 内核 `GatewayResult` 多一个历史别名 `rawText`；插件契约只有 `text`，
    // 在这里补上以保持既有调度/账本/转录写入路径零改动。
    return {
      rawText: result.text,
      text: result.text,
      toolCalls: result.toolCalls,
      stopReason: result.stopReason,
      usage: result.usage,
      ...(result.reasoning === undefined ? {} : { reasoning: result.reasoning }),
      ...(result.reasoningSignature === undefined
        ? {}
        : { reasoningSignature: result.reasoningSignature }),
    };
  }
}

/** Adapter-facing result shape (the plugin contract, without the `rawText` alias). */
type AdapterResult = Awaited<ReturnType<LlmProviderAdapter['complete']>>;

/**
 * Structural validation of a third-party adapter's success value.
 *
 * Adapters are external code; a missing `text` or a non-array `toolCalls` must
 * become a diagnosable provider fault, not a kernel `TypeError`. This narrows
 * only the two fields the kernel reads unconditionally — `reasoning`, `usage`
 * and `stopReason` are consumed through guarded reads elsewhere.
 */
function isWellFormedAdapterResult(value: unknown): value is AdapterResult {
  if (value === null || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return typeof record['text'] === 'string' && Array.isArray(record['toolCalls']);
}

/** All failure codes an adapter may legitimately report. */
export const SUPPORTED_LLM_FAILURE_CODES: readonly LlmFailureCode[] = LLM_FAILURE_CODES;

export type { LlmRetryPolicy };
