/**
 * L1 PromptRegistryService (Cordis Service providing `ctx.prompts`).
 *
 * Manages static prompt sections (assembled into the KV-cache-stable `system`
 * prefix) and dynamic per-turn context providers (rendered after recent turns
 * and before the final trigger message).
 *
 * Scoping & lifecycle guarantees:
 *   - Every registration is bound to the caller's Cordis `Context` and attached
 *     to its `Fiber` via `ctx.effect()`, so unloading a plugin or disposing an
 *     entity/loop scope automatically removes all its registrations.
 *   - Visibility follows the three-level Cordis context tree:
 *       rootCtx -> entityScope.ctx -> loopCtx
 *     Global registrations are visible everywhere; entity-scoped registrations
 *     stay isolated to that entity and its loops; loop-scoped registrations
 *     stay isolated to that loop.
 *   - `loops` defaults to `['main']` so foreground/domain prompts never leak
 *     into background loops unless explicitly declared (`'all'` or loop list).
 *   - Listings are deterministically ordered by `(order ASC, registrationSeq ASC)`.
 */

import { Context, Service, symbols } from '@deepseek-ai/cordis';
import type {
  LoopKind,
  PromptContextProvider,
  PromptSection,
  PromptService,
} from '@wisp/plugin-api';

import { WispError } from '../kernel/errors.js';

const DEFAULT_LOOPS: readonly LoopKind[] = Object.freeze(['main']);

type ContextFilterFn = (this: Context, target: Context) => boolean;

interface SectionRecord {
  readonly seq: number;
  readonly ctx: Context;
  readonly spec: PromptSection;
}

interface ContextProviderRecord {
  readonly seq: number;
  readonly ctx: Context;
  readonly provider: PromptContextProvider;
}

/**
 * Unwrap Cordis traceable shadow wrappers (`symbols.shadow`) to recover the
 * caller's actual use-site `Context`.
 */
function unwrapContext(ctx: Context): Context {
  let current: Context = ctx;
  while (Object.hasOwn(current, symbols.shadow)) {
    const proto = Object.getPrototypeOf(current) as Context | null;
    if (proto === null) break;
    current = proto;
  }
  return current;
}

function getContextFilter(ctx: Context): ContextFilterFn | undefined {
  const fn = (ctx as unknown as Record<symbol, unknown>)[Context.filter];
  return typeof fn === 'function' ? (fn as ContextFilterFn) : undefined;
}

/**
 * Find the prototype object that defines `ctx`'s effective `[Context.filter]`.
 */
function findFilterOwner(ctx: Context): object | null {
  let current: object | null = ctx;
  while (current !== null) {
    if (Object.hasOwn(current, Context.filter)) {
      return current;
    }
    current = Object.getPrototypeOf(current) as object | null;
  }
  return null;
}

/**
 * Check whether `ancestor` lies strictly above `descendant` in its prototype chain.
 */
function isStrictAncestorContext(ancestor: object, descendant: object): boolean {
  let proto = Object.getPrototypeOf(descendant) as object | null;
  while (proto !== null) {
    if (proto === ancestor) return true;
    proto = Object.getPrototypeOf(proto) as object | null;
  }
  return false;
}

/**
 * Evaluate whether an entry registered in `entryCtx` is visible when querying
 * from `queryCtx`.
 *
 * Rules:
 *   1. Service isolation labels for `'prompts'` must match.
 *   2. Global entries (no `[Context.filter]` on `entryCtx`) are visible unless
 *      `queryCtx`'s filter explicitly rejects them.
 *   3. Scoped entries (with `[Context.filter]` on `entryCtx`) are never visible
 *      to unscoped global queries (`queryCtx` without `[Context.filter]`).
 *   4. When both have filters, `queryCtx[Context.filter](entryCtx)` must allow
 *      the entry, and an entry from a strictly narrower descendant scope
 *      (different filter below `queryCtx`'s filter owner) does not leak upward.
 */
export function isContextVisibleInScope(entryCtx: Context, queryCtx: Context): boolean {
  const rawEntry = unwrapContext(entryCtx);
  const rawQuery = unwrapContext(queryCtx);

  if (rawEntry[Context.isolate]['prompts'] !== rawQuery[Context.isolate]['prompts']) {
    return false;
  }

  const entryFilter = getContextFilter(rawEntry);
  const queryFilter = getContextFilter(rawQuery);

  if (entryFilter === undefined) {
    if (queryFilter === undefined) return true;
    return Boolean(queryFilter.call(rawQuery, rawEntry));
  }

  if (queryFilter === undefined) {
    return false;
  }

  if (!queryFilter.call(rawQuery, rawEntry)) {
    return false;
  }

  if (entryFilter !== queryFilter) {
    const queryFilterOwner = findFilterOwner(rawQuery);
    if (queryFilterOwner !== null && isStrictAncestorContext(queryFilterOwner, rawEntry)) {
      return false;
    }
  }

  return true;
}

/**
 * Check whether a `loops` declaration matches `loopKind` (defaults to `'main'`).
 */
export function matchesLoopKind(
  loops: readonly LoopKind[] | 'all' | undefined,
  loopKind: LoopKind = 'main',
): boolean {
  if (loops === 'all') return true;
  const allowed = loops ?? DEFAULT_LOOPS;
  return allowed.includes(loopKind);
}

function normalizeLoops(
  loops: readonly LoopKind[] | 'all' | undefined,
  label: string,
): readonly LoopKind[] | 'all' | undefined {
  if (loops === undefined || loops === 'all') return loops;
  if (!Array.isArray(loops)) {
    throw new WispError('INVALID_PARAMS', `${label}.loops 必须是字符串数组或 'all'`);
  }
  const copied: LoopKind[] = [];
  for (const item of loops) {
    if (typeof item !== 'string' || item.trim() === '') {
      throw new WispError('INVALID_PARAMS', `${label}.loops 含非法循环类型`);
    }
    copied.push(item);
  }
  return Object.freeze(copied);
}

function validateCommonSpec(
  name: unknown,
  order: unknown,
  label: string,
): asserts name is string {
  if (typeof name !== 'string' || name.trim() === '') {
    throw new WispError('INVALID_PARAMS', `${label}.name 必须是非空字符串`);
  }
  if (typeof order !== 'number' || !Number.isFinite(order)) {
    throw new WispError('INVALID_PARAMS', `${label}.order 必须是有限数值`);
  }
}

function snapshotSection(spec: PromptSection): PromptSection {
  validateCommonSpec(spec.name, spec.order, 'PromptSection');
  if (typeof spec.text !== 'string') {
    throw new WispError('INVALID_PARAMS', 'PromptSection.text 必须是字符串');
  }
  const loops = normalizeLoops(spec.loops, 'PromptSection');
  return Object.freeze(
    loops === undefined
      ? { name: spec.name, order: spec.order, text: spec.text }
      : { name: spec.name, order: spec.order, text: spec.text, loops },
  );
}

function snapshotProvider(provider: PromptContextProvider): PromptContextProvider {
  validateCommonSpec(provider.name, provider.order, 'PromptContextProvider');
  if (typeof provider.render !== 'function') {
    throw new WispError('INVALID_PARAMS', 'PromptContextProvider.render 必须是函数');
  }
  if (
    provider.stepRefresh !== undefined &&
    provider.stepRefresh !== 'always' &&
    provider.stepRefresh !== 'turn-start-only'
  ) {
    throw new WispError(
      'INVALID_PARAMS',
      `PromptContextProvider.stepRefresh 仅支持 'always' 或 'turn-start-only'（收到: ${String(provider.stepRefresh)}）`,
    );
  }
  const loops = normalizeLoops(provider.loops, 'PromptContextProvider');
  const render = provider.render.bind(provider);
  return Object.freeze({
    name: provider.name,
    order: provider.order,
    ...(loops === undefined ? {} : { loops }),
    ...(provider.stepRefresh === undefined ? {} : { stepRefresh: provider.stepRefresh }),
    render,
  });
}

function compareByOrderThenSeq(
  aOrder: number,
  aSeq: number,
  bOrder: number,
  bSeq: number,
): number {
  if (aOrder !== bOrder) return aOrder - bOrder;
  return aSeq - bSeq;
}

/**
 * Cordis Service backing `ctx.prompts`.
 */
export class PromptRegistryService extends Service implements PromptService {
  static readonly provide = 'prompts';

  private readonly sections = new Set<SectionRecord>();
  private readonly contextProviders = new Set<ContextProviderRecord>();
  private nextSeq = 0;

  constructor(ctx: Context) {
    super(ctx, 'prompts');
    ctx.effect(() => () => {
      this.sections.clear();
      this.contextProviders.clear();
    }, 'PromptRegistryService.dispose');
  }

  /**
   * Register a static prompt section merged into the KV-cache-stable `system`
   * message prefix. Automatically cleaned up when the caller's fiber unloads.
   */
  section(spec: PromptSection): () => void {
    const snapshot = snapshotSection(spec);
    const callerCtx = unwrapContext(this.ctx);
    const record: SectionRecord = {
      seq: ++this.nextSeq,
      ctx: callerCtx,
      spec: snapshot,
    };

    const disposeEffect = this.ctx.effect(() => {
      this.sections.add(record);
      return () => {
        this.sections.delete(record);
      };
    }, `ctx.prompts.section(${JSON.stringify(snapshot.name)})`);

    return () => {
      void disposeEffect();
    };
  }

  /**
   * Register a dynamic per-turn context provider rendered after recent turns
   * and before the trigger message. Automatically cleaned up when the caller's
   * fiber unloads.
   */
  context(provider: PromptContextProvider): () => void {
    const snapshot = snapshotProvider(provider);
    const callerCtx = unwrapContext(this.ctx);
    const record: ContextProviderRecord = {
      seq: ++this.nextSeq,
      ctx: callerCtx,
      provider: snapshot,
    };

    const disposeEffect = this.ctx.effect(() => {
      this.contextProviders.add(record);
      return () => {
        this.contextProviders.delete(record);
      };
    }, `ctx.prompts.context(${JSON.stringify(snapshot.name)})`);

    return () => {
      void disposeEffect();
    };
  }

  /**
   * List visible static prompt sections for `loopKind` (defaults to `'main'`)
   * within `scopeCtx` (defaults to the caller's `Context`), sorted by
   * `(order ASC, registrationSeq ASC)`.
   */
  listSections(loopKind: LoopKind = 'main', scopeCtx?: Context): readonly PromptSection[] {
    const targetCtx = unwrapContext(scopeCtx ?? this.ctx);
    const matched: SectionRecord[] = [];
    for (const record of this.sections) {
      if (!matchesLoopKind(record.spec.loops, loopKind)) continue;
      if (!isContextVisibleInScope(record.ctx, targetCtx)) continue;
      matched.push(record);
    }
    matched.sort((a, b) =>
      compareByOrderThenSeq(a.spec.order, a.seq, b.spec.order, b.seq),
    );
    return matched.map((r) => r.spec);
  }

  /**
   * List visible dynamic context providers for `loopKind` (defaults to `'main'`)
   * within `scopeCtx` (defaults to the caller's `Context`), sorted by
   * `(order ASC, registrationSeq ASC)`.
   */
  listContextProviders(
    loopKind: LoopKind = 'main',
    scopeCtx?: Context,
  ): readonly PromptContextProvider[] {
    const targetCtx = unwrapContext(scopeCtx ?? this.ctx);
    const matched: ContextProviderRecord[] = [];
    for (const record of this.contextProviders) {
      if (!matchesLoopKind(record.provider.loops, loopKind)) continue;
      if (!isContextVisibleInScope(record.ctx, targetCtx)) continue;
      matched.push(record);
    }
    matched.sort((a, b) =>
      compareByOrderThenSeq(a.provider.order, a.seq, b.provider.order, b.seq),
    );
    return matched.map((r) => r.provider);
  }
}
