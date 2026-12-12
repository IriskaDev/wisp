/**
 * Built-in Cordis plugin `wisp-builtin-vfs` (100% domain-neutral).
 *
 * Exposes `ctx.vfs` (`VfsService`) plus four globally named POSIX-style tools —
 * `fs_ls` / `fs_read` / `fs_grep` / `fs_edit` — so any plugin can publish a logical
 * file tree to the model without inventing its own prefix or duplicating file tooling.
 *
 * Design rules enforced here:
 *   - Mounts are logical only. Every callback receives a path relative to the mount root,
 *     so no host disk location is expressible through the tools.
 *   - Entity isolation is enforced at both mount time (entity-scoped contexts cannot
 *     override or omit into global mounts) and access time (scoped denials fail closed).
 *   - Visibility is dynamic: with zero visible mounts the four tools are filtered out by
 *     `ctx.tools.restrict` and the `vfs-tools` prompt context renders `null`.
 *   - `fs_edit` is additionally hidden unless some visible mount is writable, and each
 *     edit path is serialized to prevent lost updates across concurrent loops.
 *   - `VfsServiceProvider` holds only TypeScript `private` fields (never ES `#private`)
 *     for Cordis shadow proxy compatibility.
 */

import { Context, Service, symbols } from '@deepseek-ai/cordis';
import {
  applyVfsEdits,
  defineTool,
  normalizeVfsPath,
  VFS_MOUNT_PATH_RE,
  type Json,
  type JsonSchema,
  type LoopKind,
  type PromptContextProvider,
  type ToolMetadata,
  type ToolRestrictContext,
  type VfsAccessContext,
  type VfsEditPatch,
  type VfsEditResult,
  type VfsEntry,
  type VfsFileContent,
  type VfsListMountsOptions,
  type VfsMountSpec,
  type VfsMountSummary,
  type VfsSearchableFile,
  type VfsService,
} from '@wisp/plugin-api';

import {
  globMatches,
  GREP_MAX_FILES,
  GREP_MAX_TOTAL_BYTES,
  grepVfsFiles,
  readVfsSlice,
  splitVfsLines,
  vfsByteLength,
} from './ops.js';

export const name = 'wisp-builtin-vfs';
export const inject = ['tools', 'prompts'] as const;

export const FS_LS_TOOL_NAME = 'fs_ls';
export const FS_READ_TOOL_NAME = 'fs_read';
export const FS_GREP_TOOL_NAME = 'fs_grep';
export const FS_EDIT_TOOL_NAME = 'fs_edit';

export const VFS_TOOL_NAMES = Object.freeze([
  FS_LS_TOOL_NAME,
  FS_READ_TOOL_NAME,
  FS_GREP_TOOL_NAME,
  FS_EDIT_TOOL_NAME,
] as const);

export const VFS_CONTEXT_NAME = 'vfs-tools';

const VFS_TOOL_NAME_SET: ReadonlySet<string> = new Set(VFS_TOOL_NAMES);

const VFS_CONTEXT_ORDER = 30;
const MAX_PATH_ARG_CHARS = 200;
const MAX_GLOB_CHARS = 120;
const MAX_PATTERN_CHARS = 256;
const MAX_NOTE_CHARS = 200;
const MAX_EDIT_PATCHES = 50;
const MAX_FALLBACK_GREP_DEPTH = 6;
const DEFAULT_MOUNT_LOOPS: readonly LoopKind[] = Object.freeze(['main', 'reflection']);
const SCOPE_ENTITY_ID: unique symbol = Symbol.for('wisp.scope.entityId') as never;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

/** Peel Cordis Service shadow wrapper(s) to recover the actual caller Context. */
function unwrapCallerContext(ctx: Context): Context {
  let current: Context = ctx;
  while (Object.hasOwn(current, symbols.shadow)) {
    const proto = Object.getPrototypeOf(current) as Context | null;
    if (proto === null || !Context.is(proto)) break;
    current = proto;
  }
  return current;
}

function readCallerEntityId(ctx: Context): string | undefined {
  const raw = (ctx as unknown as Record<symbol, unknown>)[SCOPE_ENTITY_ID];
  return typeof raw === 'string' && raw.trim() !== '' ? raw : undefined;
}

function toJson(value: unknown): Json {
  return value as Json;
}

function leafName(rawPath: string): string {
  const noTrail = rawPath.replace(/\/+$/, '');
  const slash = noTrail.lastIndexOf('/');
  return slash < 0 ? noTrail : noTrail.slice(slash + 1);
}

function hasHiddenSegment(rawPath: string): boolean {
  const clean = rawPath.replace(/^\/+/, '').replace(/\/+$/, '');
  if (clean === '') return false;
  return clean.split('/').some((seg) => seg.startsWith('.'));
}

function isValidAccessEntity(accessCtx: VfsAccessContext): boolean {
  const eid = accessCtx?.entityId;
  return typeof eid === 'string' && eid.trim() !== '' && eid.trim() === eid && !CONTROL_CHAR_RE.test(eid);
}

function enforceCallerScope(
  callerCtx: Context,
  accessCtx: VfsAccessContext | undefined,
  action: 'listMounts' | 'hasVisibleMounts',
): void {
  const callerEntityId = readCallerEntityId(unwrapCallerContext(callerCtx));
  if (callerEntityId === undefined) return;
  if (accessCtx === undefined || accessCtx === null || typeof accessCtx !== 'object') {
    throw new Error(`跨实体访问越权：实体「${callerEntityId}」不得在全局视角调用 ${action}`);
  }
  if (accessCtx.entityId !== callerEntityId) {
    throw new Error(
      `跨实体访问越权：实体「${callerEntityId}」不得查询「${String(accessCtx.entityId)}」的挂载`,
    );
  }
}

/** One resolved mount target: which mount owns the path and what the relative path is. */
interface ResolvedMountTarget {
  readonly mount: RegisteredMount;
  readonly relPath: string;
}

interface RegisteredMount {
  readonly spec: VfsMountSpec;
  readonly accessKey: string;
  readonly loops: readonly LoopKind[] | 'all';
  readonly entityId: string | undefined;
  readonly writable: boolean;
  readonly description: string | undefined;
}

function loopsAllows(loops: readonly LoopKind[] | 'all', loopKind: LoopKind): boolean {
  if (loops === 'all') return true;
  return loops.includes(loopKind);
}

function normalizeDescription(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (trimmed === '') return undefined;
  return trimmed.length > 500 ? `${trimmed.slice(0, 500)}…` : trimmed;
}

function normalizeMountLoops(raw: VfsMountSpec['loops']): readonly LoopKind[] | 'all' {
  if (raw === undefined) return DEFAULT_MOUNT_LOOPS;
  if (raw === 'all') return 'all';
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error('VfsMountSpec.loops 必须是 "all" 或非空字符串数组');
  }
  const copied: LoopKind[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || item.trim() === '' || item.trim() !== item) {
      throw new Error('VfsMountSpec.loops 中的每一项必须是非空且无首尾空白的字符串');
    }
    copied.push(item);
  }
  return Object.freeze(copied);
}

/** Collision-proof storage key separating global mounts from entity-scoped mounts. */
function accessKeyOf(entityId: string | undefined, mountPath: string): string {
  return entityId === undefined ? `g:${mountPath}` : `e:${entityId}\u0000${mountPath}`;
}

/**
 * Private kernel mount registry owned by `apply()`.
 *
 * Kept separate from `VfsServiceProvider` so callers consuming `ctx.vfs` cannot invoke
 * internal lifecycle/routing methods (`clearMounts`, `resolveTarget`, edit locks).
 */
class VfsRegistry {
  private readonly _mounts = new Map<string, RegisteredMount>();
  private readonly _editChains = new Map<string, Promise<void>>();

  mount(callerCtx: Context, spec: VfsMountSpec): () => void {
    if (spec === null || typeof spec !== 'object') {
      throw new Error('VfsMountSpec 必须是对象');
    }
    if (typeof spec.mountPath !== 'string' || !VFS_MOUNT_PATH_RE.test(spec.mountPath)) {
      throw new Error(
        `非法挂载路径「${String(spec.mountPath)}」：必须匹配 ${VFS_MOUNT_PATH_RE.source}`,
      );
    }
    if (typeof spec.list !== 'function' || typeof spec.read !== 'function') {
      throw new Error(`挂载「${spec.mountPath}」必须实现 list 与 read`);
    }
    if (spec.hasAccess !== undefined && typeof spec.hasAccess !== 'function') {
      throw new Error(`挂载「${spec.mountPath}」的 hasAccess 必须是函数`);
    }
    if (spec.listSearchableFiles !== undefined && typeof spec.listSearchableFiles !== 'function') {
      throw new Error(`挂载「${spec.mountPath}」的 listSearchableFiles 必须是函数`);
    }
    if (spec.edit !== undefined && typeof spec.edit !== 'function') {
      throw new Error(`挂载「${spec.mountPath}」的 edit 必须是函数`);
    }

    const callerEntityId = readCallerEntityId(callerCtx);
    let explicitEntityId: string | undefined;
    if (spec.entityId !== undefined) {
      if (
        typeof spec.entityId !== 'string' ||
        spec.entityId.trim() === '' ||
        spec.entityId.trim() !== spec.entityId ||
        CONTROL_CHAR_RE.test(spec.entityId)
      ) {
        throw new Error(`挂载「${spec.mountPath}」的 entityId 非法`);
      }
      explicitEntityId = spec.entityId;
    }

    if (
      callerEntityId !== undefined &&
      explicitEntityId !== undefined &&
      explicitEntityId !== callerEntityId
    ) {
      throw new Error(
        `跨实体挂载越权：实体「${callerEntityId}」不得为「${explicitEntityId}」注册挂载`,
      );
    }
    const entityId = callerEntityId ?? explicitEntityId;
    const loops = normalizeMountLoops(spec.loops);
    const accessKey = accessKeyOf(entityId, spec.mountPath);
    if (this._mounts.has(accessKey)) {
      throw new Error(
        `挂载路径冲突：「${spec.mountPath}」已被${entityId === undefined ? '全局' : `实体 ${entityId}`}注册`,
      );
    }

    const registered: RegisteredMount = {
      spec,
      accessKey,
      loops,
      entityId,
      writable: typeof spec.edit === 'function',
      description: normalizeDescription(spec.description),
    };

    let disposed = false;
    const unregister = (): void => {
      if (disposed) return;
      disposed = true;
      const current = this._mounts.get(accessKey);
      if (current === registered) {
        this._mounts.delete(accessKey);
      }
    };

    const disposeEffect = callerCtx.effect(() => {
      this._mounts.set(accessKey, registered);
      return () => {
        unregister();
      };
    }, `ctx.vfs.mount(${entityId ?? '*'}:${spec.mountPath})`);

    return (): void => {
      unregister();
      void disposeEffect();
    };
  }

  async listMounts(
    accessCtx?: VfsAccessContext,
    options?: VfsListMountsOptions,
  ): Promise<readonly VfsMountSummary[]> {
    const visible = await this.visibleMounts(accessCtx, options);
    return visible.map((mount) => ({
      mountPath: mount.spec.mountPath,
      ...(mount.description === undefined ? {} : { description: mount.description }),
      writable: mount.writable,
      entityScoped: mount.entityId !== undefined,
    }));
  }

  async hasVisibleMounts(
    accessCtx: VfsAccessContext,
    options?: VfsListMountsOptions,
  ): Promise<boolean> {
    return (await this.visibleMounts(accessCtx, options)).length > 0;
  }

  async visibleMounts(
    accessCtx: VfsAccessContext | undefined,
    options?: VfsListMountsOptions,
  ): Promise<readonly RegisteredMount[]> {
    const requireWritable = options?.requireWritable === true;

    if (accessCtx === undefined) {
      // Unscoped administrative view: filter writability BEFORE deduping by mount path so a
      // read-only global mount cannot shadow a writable entity mount when `requireWritable`
      // is requested, while still showing one entry per distinct mountPath.
      const byPath = new Map<string, RegisteredMount>();
      for (const mount of this._mounts.values()) {
        if (requireWritable && !mount.writable) continue;
        const prev = byPath.get(mount.spec.mountPath);
        if (prev === undefined || (prev.entityId !== undefined && mount.entityId === undefined)) {
          byPath.set(mount.spec.mountPath, mount);
        }
      }
      const out = [...byPath.values()];
      out.sort((a, b) =>
        a.spec.mountPath < b.spec.mountPath ? -1 : a.spec.mountPath > b.spec.mountPath ? 1 : 0,
      );
      return out;
    }

    if (!isValidAccessEntity(accessCtx)) {
      return [];
    }

    const paths = new Set<string>();
    for (const mount of this._mounts.values()) {
      paths.add(mount.spec.mountPath);
    }

    const out: RegisteredMount[] = [];
    for (const mountPath of paths) {
      const mount = await this._findMount(accessCtx, mountPath);
      if (mount === null) continue;
      if (requireWritable && !mount.writable) continue;
      out.push(mount);
    }
    out.sort((a, b) =>
      a.spec.mountPath < b.spec.mountPath ? -1 : a.spec.mountPath > b.spec.mountPath ? 1 : 0,
    );
    return out;
  }

  async resolveTarget(
    accessCtx: VfsAccessContext,
    logicalPath: string,
  ): Promise<ResolvedMountTarget | null> {
    const normalized = normalizeVfsPath(logicalPath);
    if (!normalized.ok) return null;
    const segments = normalized.path === '' ? [] : normalized.path.split('/');
    const head = segments[0];
    if (head === undefined) return null;
    const relPath = segments.slice(1).join('/');

    const mount = await this._findMount(accessCtx, head);
    if (mount === null) return null;
    return { mount, relPath };
  }

  isMountActive(mount: RegisteredMount): boolean {
    return this._mounts.get(mount.accessKey) === mount;
  }

  isShadowedFor(mount: RegisteredMount, entityId: string): boolean {
    if (mount.entityId !== undefined) return false;
    return this._mounts.has(accessKeyOf(entityId, mount.spec.mountPath));
  }

  async withEditLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this._editChains.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => gate, () => gate);
    this._editChains.set(key, tail);
    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
      if (this._editChains.get(key) === tail) {
        this._editChains.delete(key);
      }
    }
  }

  clearAll(): void {
    this._mounts.clear();
    this._editChains.clear();
  }

  /**
   * Authoritative fail-closed mount resolution: when an entity-scoped mount exists for
   * `(entityId, mountPath)`, it completely shadows any plugin-wide mount at the same path
   * — if `loops` or `hasAccess` rejects/throws, resolution returns `null` (never falls open
   * to the global mount).
   */
  private async _findMount(
    accessCtx: VfsAccessContext,
    mountPath: string,
  ): Promise<RegisteredMount | null> {
    if (!isValidAccessEntity(accessCtx)) return null;
    const scoped = this._mounts.get(accessKeyOf(accessCtx.entityId, mountPath));
    if (scoped !== undefined) {
      if (!this._matchesAccess(scoped, accessCtx)) return null;
      return (await this._hasAccess(scoped, accessCtx)) ? scoped : null;
    }
    const global = this._mounts.get(accessKeyOf(undefined, mountPath));
    if (global !== undefined) {
      if (!this._matchesAccess(global, accessCtx)) return null;
      return (await this._hasAccess(global, accessCtx)) ? global : null;
    }
    return null;
  }

  private _matchesAccess(mount: RegisteredMount, accessCtx: VfsAccessContext): boolean {
    if (!loopsAllows(mount.loops, accessCtx.loopKind)) return false;
    if (mount.entityId !== undefined && mount.entityId !== accessCtx.entityId) return false;
    return true;
  }

  private async _hasAccess(
    mount: RegisteredMount,
    accessCtx: VfsAccessContext,
  ): Promise<boolean> {
    const fn = mount.spec.hasAccess;
    if (typeof fn !== 'function') return true;
    try {
      return (await fn.call(mount.spec, accessCtx)) === true;
    } catch {
      return false;
    }
  }
}

/**
 * Cordis `Service` mounted on `ctx.vfs` implementing ONLY `@wisp/plugin-api` `VfsService`.
 *
 * Uses TypeScript `private` fields (never ES `#private`) for Cordis shadow proxy
 * compatibility.
 */
export class VfsServiceProvider extends Service implements VfsService {
  static readonly provide = 'vfs';

  private readonly _registry: VfsRegistry;

  constructor(ctx: Context, registry: VfsRegistry) {
    super(ctx, 'vfs');
    this._registry = registry;
  }

  mount(spec: VfsMountSpec): () => void {
    return this._registry.mount(unwrapCallerContext(this.ctx), spec);
  }

  async listMounts(
    accessCtx?: VfsAccessContext,
    options?: VfsListMountsOptions,
  ): Promise<readonly VfsMountSummary[]> {
    enforceCallerScope(this.ctx, accessCtx, 'listMounts');
    return await this._registry.listMounts(accessCtx, options);
  }

  async hasVisibleMounts(
    accessCtx: VfsAccessContext,
    options?: VfsListMountsOptions,
  ): Promise<boolean> {
    enforceCallerScope(this.ctx, accessCtx, 'hasVisibleMounts');
    return await this._registry.hasVisibleMounts(accessCtx, options);
  }
}

// ---------------------------------------------------------------------------
// Tool schemas
// ---------------------------------------------------------------------------

const FS_LS_PARAMETERS: JsonSchema = {
  type: 'object',
  properties: {
    path: {
      type: 'string',
      maxLength: MAX_PATH_ARG_CHARS,
      description: '挂载路径或其中的目录，例如 ""（根，列出全部挂载点）或 "<mount>/sub/dir"。',
    },
    glob: {
      type: 'string',
      maxLength: MAX_GLOB_CHARS,
      description: '可选文件名通配（仅支持 * 与 ?），例如 "*.js"。',
    },
    includeHidden: {
      type: 'boolean',
      description: '是否包含隐藏条目（默认 false）。',
    },
  },
  additionalProperties: false,
};

const FS_READ_PARAMETERS: JsonSchema = {
  type: 'object',
  properties: {
    path: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_PATH_ARG_CHARS,
      description: '文件路径，形如 "<mount>/dir/file.ext"。',
    },
    offset: {
      type: 'integer',
      minimum: 1,
      description: '起始行号（1-based，默认 1）。',
    },
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: 2000,
      description: '最多返回行数（默认 200，上限 2000）。',
    },
    lineNumbers: {
      type: 'boolean',
      description: '是否输出行号前缀（默认 true）。',
    },
  },
  required: ['path'],
  additionalProperties: false,
};

const FS_GREP_PARAMETERS: JsonSchema = {
  type: 'object',
  properties: {
    pattern: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_PATTERN_CHARS,
      description: '搜索表达式（默认按正则解释，逐行匹配）。',
    },
    path: {
      type: 'string',
      maxLength: MAX_PATH_ARG_CHARS,
      description: '限定检索范围：省略则扫描全部可见挂载；可给挂载根或目录/单文件路径。',
    },
    fixedStrings: {
      type: 'boolean',
      description: 'true 时按纯文本字面量匹配（默认 false）。',
    },
    ignoreCase: {
      type: 'boolean',
      description: '是否忽略大小写（默认 false）。',
    },
    context: {
      type: 'integer',
      minimum: 0,
      maximum: 10,
      description: '命中行前后各附带的上下文行数（0–10，默认 0）。',
    },
    beforeContext: {
      type: 'integer',
      minimum: 0,
      maximum: 10,
      description: '命中行之前附带的上下文行数（0–10），优先于 context。',
    },
    afterContext: {
      type: 'integer',
      minimum: 0,
      maximum: 10,
      description: '命中行之后附带的上下文行数（0–10），优先于 context。',
    },
    maxMatches: {
      type: 'integer',
      minimum: 1,
      maximum: 200,
      description: '最多返回命中数（默认 30，上限 200）。',
    },
  },
  required: ['pattern'],
  additionalProperties: false,
};

const FS_EDIT_PARAMETERS: JsonSchema = {
  type: 'object',
  properties: {
    path: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_PATH_ARG_CHARS,
      description: '待修改文件路径，形如 "<mount>/dir/file.ext"。',
    },
    oldText: {
      type: 'string',
      minLength: 1,
      description: '单条补丁中被替换的原文（必须在文件内唯一命中）。',
    },
    newText: {
      type: 'string',
      description: '单条补丁替换后的新文本。',
    },
    edits: {
      type: 'array',
      minItems: 1,
      maxItems: MAX_EDIT_PATCHES,
      items: {
        type: 'object',
        properties: {
          oldText: { type: 'string', minLength: 1 },
          newText: { type: 'string' },
        },
        required: ['oldText', 'newText'],
        additionalProperties: false,
      },
      description: `多条补丁按序应用（1–${String(MAX_EDIT_PATCHES)} 条）。与 oldText/newText 二选一。`,
    },
    note: {
      type: 'string',
      maxLength: MAX_NOTE_CHARS,
      description: '可选说明，写入挂载方审计/候选版本记录。',
    },
  },
  required: ['path'],
  additionalProperties: false,
};

interface FsEditPatchArgs {
  readonly oldText: string;
  readonly newText: string;
}

interface FsEditArgs {
  readonly path: string;
  readonly oldText?: string;
  readonly newText?: string;
  readonly edits?: readonly FsEditPatchArgs[];
  readonly note?: string;
}

interface FsListArgs {
  readonly path?: string;
  readonly glob?: string;
  readonly includeHidden?: boolean;
}

interface FsReadArgs {
  readonly path: string;
  readonly offset?: number;
  readonly limit?: number;
  readonly lineNumbers?: boolean;
}

interface FsGrepArgs {
  readonly pattern: string;
  readonly path?: string;
  readonly fixedStrings?: boolean;
  readonly ignoreCase?: boolean;
  readonly context?: number;
  readonly beforeContext?: number;
  readonly afterContext?: number;
  readonly maxMatches?: number;
}

function entryToJson(path: string, entry: VfsEntry): Json {
  return toJson({
    path,
    kind: entry.kind,
    ...(entry.bytes === undefined ? {} : { bytes: entry.bytes }),
    ...(entry.lines === undefined ? {} : { lines: entry.lines }),
    ...(entry.readonly === undefined ? {} : { readonly: entry.readonly }),
    ...(entry.meta === undefined ? {} : { meta: entry.meta }),
  });
}

function joinLogical(mountPath: string, relPath: string): string {
  const cleanRel = relPath.replace(/^\/+/, '');
  return cleanRel === '' ? mountPath : `${mountPath}/${cleanRel}`;
}

function errorResult(code: string, message: string, extra?: Readonly<Record<string, Json>>): Json {
  return toJson({ ok: false, code, message, ...(extra ?? {}) });
}

export function apply(ctx: Context, _config: Record<string, unknown> = {}): void {
  const registry = new VfsRegistry();
  new VfsServiceProvider(ctx, registry);
  const logger = (ctx as { readonly logger?: { warn?(msg: string): void } }).logger;

  const renderMountContext = async (
    accessCtx: VfsAccessContext,
  ): Promise<string | null> => {
    const mounts = await registry.listMounts(accessCtx);
    if (mounts.length === 0) return null;

    const lines: string[] = ['[virtual_filesystem] 当前可访问的挂载点：'];
    for (const mount of mounts) {
      const suffix = mount.writable ? '' : '（只读）';
      lines.push(
        mount.description === undefined
          ? `- ${mount.mountPath}/${suffix}`
          : `- ${mount.mountPath}/ ${suffix}— ${mount.description}`,
      );
    }
    lines.push(
      '用法：先 `fs_ls` 看目录结构，再用 `fs_grep` 定位、`fs_read` 按 offset/limit 分段精读；不要一次拉取整篇长文件。',
    );
    if (mounts.some((mount) => mount.writable)) {
      lines.push(
        '需要改动时用 `fs_edit` 做局部补丁（oldText/newText 必须在文件内唯一命中），不要试图整体重写。',
      );
    } else {
      lines.push('当前挂载均为只读，不提供修改能力。');
    }
    return lines.join('\n');
  };

  const makeContextProvider = (loopKind: LoopKind): PromptContextProvider => ({
    name: VFS_CONTEXT_NAME,
    order: VFS_CONTEXT_ORDER,
    loops: [loopKind],
    stepRefresh: 'turn-start-only',
    async render(scope) {
      return await renderMountContext({ entityId: scope.entityId, loopKind });
    },
  });

  // -------------------------------------------------------------------------
  // fs_ls
  // -------------------------------------------------------------------------
  const lsTool = defineTool<FsListArgs, Json>({
    name: FS_LS_TOOL_NAME,
    description:
      '列出虚拟文件系统的挂载点或目录内容。省略 path 时列出全部当前可见挂载点；给定 path 时返回该目录下的条目（含子目录）。',
    mode: 'read',
    loops: 'all',
    parameters: FS_LS_PARAMETERS,
    async execute(args, exec): Promise<Json> {
      const accessCtx: VfsAccessContext = {
        entityId: exec.entityId,
        loopKind: exec.loopKind,
      };
      const rawPath = typeof args?.path === 'string' ? args.path : '';
      const normalized = normalizeVfsPath(rawPath);
      if (!normalized.ok) {
        return errorResult('invalid-path', `非法路径：${normalized.reason}`);
      }

      const glob = typeof args?.glob === 'string' && args.glob !== '' ? args.glob : undefined;
      if (normalized.path === '') {
        const mounts = await registry.listMounts(accessCtx);
        const filteredMounts =
          glob === undefined ? mounts : mounts.filter((mount) => globMatches(glob, mount.mountPath));
        return toJson({
          ok: true,
          path: '',
          entries: filteredMounts.map((mount) =>
            toJson({
              path: `${mount.mountPath}/`,
              kind: 'dir',
              ...(mount.writable ? {} : { readonly: true }),
              ...(mount.description === undefined ? {} : { description: mount.description }),
            }),
          ),
        });
      }

      const target = await registry.resolveTarget(accessCtx, normalized.path);
      if (target === null) {
        return errorResult('not-found', `路径不在任何可见挂载内：${normalized.path}`);
      }

      const includeHidden = args?.includeHidden === true;
      let rawEntries: unknown;
      try {
        rawEntries = await Promise.resolve(
          target.mount.spec.list(accessCtx, target.relPath, { includeHidden }),
        );
      } catch (err) {
        return errorResult(
          'mount-error',
          err instanceof Error ? err.message : String(err),
        );
      }
      if (!Array.isArray(rawEntries)) {
        return errorResult('mount-error', '挂载 list 返回了非数组结果');
      }

      const entries: VfsEntry[] = [];
      for (const candidate of rawEntries) {
        if (
          candidate !== null &&
          typeof candidate === 'object' &&
          typeof (candidate as Partial<VfsEntry>).path === 'string'
        ) {
          entries.push(candidate as VfsEntry);
        }
      }

      const filtered = entries.filter((entry) => {
        if (!includeHidden && hasHiddenSegment(entry.path)) return false;
        const leaf = leafName(entry.path);
        if (glob === undefined) return true;
        if (glob.includes('/')) {
          return globMatches(glob, entry.path.replace(/\/+$/, ''));
        }
        return globMatches(glob, leaf);
      });

      return toJson({
        ok: true,
        path: normalized.path,
        entries: filtered.map((entry) =>
          entryToJson(joinLogical(target.mount.spec.mountPath, entry.path), entry),
        ),
      });
    },
  });

  // -------------------------------------------------------------------------
  // fs_read
  // -------------------------------------------------------------------------
  const readTool = defineTool<FsReadArgs, Json>({
    name: FS_READ_TOOL_NAME,
    description:
      '按行窗口读取虚拟文件系统中的单个文件。先用 fs_grep / fs_ls 定位，再用 offset/limit 分段精读目标片段；日常常规回复期间勿无故拉取长源码。',
    mode: 'read',
    loops: 'all',
    parameters: FS_READ_PARAMETERS,
    async execute(args, exec): Promise<Json> {
      const accessCtx: VfsAccessContext = {
        entityId: exec.entityId,
        loopKind: exec.loopKind,
      };
      const normalized = normalizeVfsPath(typeof args?.path === 'string' ? args.path : '');
      if (!normalized.ok) {
        return errorResult('invalid-path', `非法路径：${normalized.reason}`);
      }
      const target = await registry.resolveTarget(accessCtx, normalized.path);
      if (target === null) {
        return errorResult('not-found', `路径不在任何可见挂载内：${normalized.path}`);
      }

      let rawFile: unknown;
      try {
        rawFile = await Promise.resolve(target.mount.spec.read(accessCtx, target.relPath));
      } catch (err) {
        return errorResult('mount-error', err instanceof Error ? err.message : String(err));
      }
      if (rawFile == null) {
        return errorResult('not-found', `文件不存在：${normalized.path}`);
      }
      if (typeof rawFile !== 'object' || typeof (rawFile as Partial<VfsFileContent>).content !== 'string') {
        return errorResult('mount-error', '挂载 read 返回了无效的文件结构');
      }
      const file = rawFile as VfsFileContent;

      const slice = readVfsSlice(file.content, {
        ...(typeof args?.offset === 'number' ? { offset: args.offset } : {}),
        ...(typeof args?.limit === 'number' ? { limit: args.limit } : {}),
        lineNumbers: args?.lineNumbers !== false,
      });

      return toJson({
        ok: true,
        path: normalized.path,
        readonly: file.readonly !== false,
        startLine: slice.startLine,
        endLine: slice.endLine,
        totalLines: slice.totalLines,
        totalBytes: slice.totalBytes,
        truncated: slice.truncated,
        nextOffset: slice.nextOffset,
        ...(file.meta === undefined ? {} : { meta: file.meta }),
        content: slice.content,
      });
    },
  });

  // -------------------------------------------------------------------------
  // fs_grep
  // -------------------------------------------------------------------------
  const grepTool = defineTool<FsGrepArgs, Json>({
    name: FS_GREP_TOOL_NAME,
    description:
      '在虚拟文件系统中逐行检索文本（支持正则或纯文本），返回命中行与可选上下文。用于在大文件中快速定位片段，避免整篇读取。',
    mode: 'read',
    loops: 'all',
    parameters: FS_GREP_PARAMETERS,
    async execute(args, exec): Promise<Json> {
      const accessCtx: VfsAccessContext = {
        entityId: exec.entityId,
        loopKind: exec.loopKind,
      };
      const rawPath = typeof args?.path === 'string' ? args.path : '';
      const normalized = normalizeVfsPath(rawPath);
      if (!normalized.ok) {
        return errorResult('invalid-path', `非法路径：${normalized.reason}`);
      }

      const sources = await collectSearchableFiles(
        registry,
        accessCtx,
        normalized.path,
        exec.signal,
        logger,
      );
      if (!sources.ok) {
        return errorResult(sources.code, sources.message);
      }

      const result = grepVfsFiles(sources.files, {
        pattern: typeof args?.pattern === 'string' ? args.pattern : '',
        ...(args?.fixedStrings === true ? { fixedStrings: true } : {}),
        ...(args?.ignoreCase === true ? { ignoreCase: true } : {}),
        ...(typeof args?.context === 'number' ? { context: args.context } : {}),
        ...(typeof args?.beforeContext === 'number' ? { beforeContext: args.beforeContext } : {}),
        ...(typeof args?.afterContext === 'number' ? { afterContext: args.afterContext } : {}),
        ...(typeof args?.maxMatches === 'number' ? { maxMatches: args.maxMatches } : {}),
      });

      if (!result.ok) {
        return errorResult(result.reason, result.message);
      }

      const totalSkipped = result.filesSkipped + sources.skippedDuringCollect;
      const truncated = result.truncated || sources.truncated || sources.notes.length > 0;
      const notes: string[] = [];
      if (result.note !== undefined) notes.push(result.note);
      for (const extra of sources.notes) notes.push(extra);
      const combinedNote = notes.length > 0 ? notes.join('；') : undefined;

      return toJson({
        ok: true,
        path: normalized.path,
        matches: result.matches,
        filesScanned: result.filesScanned,
        filesSkipped: totalSkipped,
        bytesScanned: result.bytesScanned,
        truncated,
        ...(combinedNote === undefined ? {} : { note: combinedNote }),
      });
    },
  });

  // -------------------------------------------------------------------------
  // fs_edit
  // -------------------------------------------------------------------------
  const editTool = defineTool<FsEditArgs, Json>({
    name: FS_EDIT_TOOL_NAME,
    description:
      '对虚拟文件系统中的文件做局部文本补丁：给出在文件内唯一命中的 oldText 与替换后的 newText（可分多条按序应用）。不可整体重写，只读路径会被拒绝。',
    mode: 'write',
    loops: 'all',
    parameters: FS_EDIT_PARAMETERS,
    async execute(args, exec): Promise<Json> {
      if (exec.signal?.aborted) {
        return errorResult('aborted', '编辑请求已中止');
      }

      const accessCtx: VfsAccessContext = {
        entityId: exec.entityId,
        loopKind: exec.loopKind,
      };

      const edits = resolveEditPatches(args);
      if (!edits.ok) {
        return errorResult(edits.code, edits.message);
      }

      const normalized = normalizeVfsPath(typeof args?.path === 'string' ? args.path : '');
      if (!normalized.ok) {
        return errorResult('invalid-path', `非法路径：${normalized.reason}`);
      }
      const maxLockAttempts = 3;
      for (let attempt = 0; attempt < maxLockAttempts; attempt += 1) {
        if (exec.signal?.aborted) {
          return errorResult('aborted', '编辑请求已中止');
        }
        const initialTarget = await registry.resolveTarget(accessCtx, normalized.path);
        if (exec.signal?.aborted) {
          return errorResult('aborted', '编辑请求已中止');
        }
        if (initialTarget === null) {
          return errorResult('not-found', `路径不在任何可见挂载内：${normalized.path}`);
        }

        const lockedAccessKey = initialTarget.mount.accessKey;
        const lockKey = `${lockedAccessKey}\u0000${initialTarget.relPath}`;
        const lockedOutcome = await registry.withEditLock(
          lockKey,
          async (): Promise<
            | { readonly retry: true }
            | { readonly retry: false; readonly response: Json }
          > => {
            if (exec.signal?.aborted) {
              return { retry: false, response: errorResult('aborted', '编辑请求已中止') };
            }

            // Re-resolve inside the edit lock so a concurrent mount/unmount, entity shadowing,
            // or hasAccess change cannot be bypassed via stale pre-lock lookup.
            const target = await registry.resolveTarget(accessCtx, normalized.path);
            if (exec.signal?.aborted) {
              return { retry: false, response: errorResult('aborted', '编辑请求已中止') };
            }
            if (target === null) {
              return {
                retry: false,
                response: errorResult('not-found', `路径不在任何可见挂载内：${normalized.path}`),
              };
            }
            if (target.mount.accessKey !== lockedAccessKey) {
              return { retry: true };
            }
            if (!registry.isMountActive(target.mount)) {
              return {
                retry: false,
                response: errorResult('not-found', `挂载已卸载：${target.mount.spec.mountPath}`),
              };
            }
            if (typeof target.mount.spec.edit !== 'function') {
              return {
                retry: false,
                response: errorResult(
                  'readonly-path',
                  `该挂载整体只读：${target.mount.spec.mountPath}`,
                ),
              };
            }

            let rawFile: unknown;
            try {
              rawFile = await Promise.resolve(target.mount.spec.read(accessCtx, target.relPath));
            } catch (err) {
              return {
                retry: false,
                response: errorResult('mount-error', err instanceof Error ? err.message : String(err)),
              };
            }
            if (exec.signal?.aborted) {
              return { retry: false, response: errorResult('aborted', '编辑前操作已中止') };
            }
            if (
              !registry.isMountActive(target.mount) ||
              registry.isShadowedFor(target.mount, accessCtx.entityId)
            ) {
              return {
                retry: false,
                response: errorResult('not-found', `挂载状态已变更：${target.mount.spec.mountPath}`),
              };
            }
            if (rawFile == null) {
              return {
                retry: false,
                response: errorResult('not-found', `文件不存在：${normalized.path}`),
              };
            }
            if (typeof rawFile !== 'object' || typeof (rawFile as Partial<VfsFileContent>).content !== 'string') {
              return {
                retry: false,
                response: errorResult('mount-error', '挂载 read 返回了无效的文件结构'),
              };
            }
            const file = rawFile as VfsFileContent;
            // Fail-closed: only an explicit `readonly: false` permits writes.
            if (file.readonly !== false) {
              return {
                retry: false,
                response: errorResult('readonly-path', `该文件只读：${normalized.path}`),
              };
            }

            const applied = applyVfsEdits(file.content, edits.patches);
            if (!applied.ok) {
              return {
                retry: false,
                response: errorResult(applied.code, applied.message, {
                  ...(applied.editIndex === undefined ? {} : { editIndex: applied.editIndex }),
                }),
              };
            }

            const note =
              typeof args?.note === 'string' && args.note !== '' ? args.note : undefined;
            const editFn = target.mount.spec.edit;
            let rawOutcome: unknown;
            try {
              rawOutcome = await Promise.resolve(
                editFn.call(target.mount.spec, accessCtx, target.relPath, {
                  edits: edits.patches,
                  currentContent: file.content,
                  nextContent: applied.content,
                  ...(note === undefined ? {} : { note }),
                }),
              );
            } catch (err) {
              return {
                retry: false,
                response: errorResult('mount-error', err instanceof Error ? err.message : String(err)),
              };
            }
            if (rawOutcome === null || typeof rawOutcome !== 'object') {
              return {
                retry: false,
                response: errorResult('mount-error', '挂载 edit 返回了无效结果'),
              };
            }
            const outcome = rawOutcome as VfsEditResult;

            if (outcome.ok !== true) {
              const reason =
                typeof outcome.reason === 'string' && outcome.reason !== ''
                  ? outcome.reason
                  : 'edit-rejected';
              const diagnosticsList = Array.isArray(outcome.diagnostics)
                ? outcome.diagnostics.filter((d): d is Readonly<Record<string, Json>> => d !== null && typeof d === 'object')
                : undefined;
              const detailMessage = diagnosticsList?.[0]?.['message'];
              const message =
                typeof detailMessage === 'string' && detailMessage !== ''
                  ? detailMessage
                  : `挂载方拒绝了这次修改：${reason}`;
              return {
                retry: false,
                response: errorResult(reason, message, {
                  path: normalized.path,
                  appliedEdits: 0,
                  ...(diagnosticsList === undefined
                    ? {}
                    : { diagnostics: diagnosticsList.map((diag) => ({ ...diag })) }),
                }),
              };
            }

            return {
              retry: false,
              response: toJson({
                ok: true,
                path: normalized.path,
                result: outcome.result ?? {},
                appliedEdits: edits.patches.length,
                totalLines: splitVfsLines(applied.content).length,
              }),
            };
          },
        );
        if (!lockedOutcome.retry) {
          return lockedOutcome.response;
        }
      }
      return errorResult('mount-changed', `编辑期间挂载状态持续变化，请重试：${normalized.path}`);
    },
  });

  // -------------------------------------------------------------------------
  // Registration + dynamic gating
  // -------------------------------------------------------------------------
  ctx.effect(() => ctx.tools.register(lsTool), `${name}:tool:${FS_LS_TOOL_NAME}`);
  ctx.effect(() => ctx.tools.register(readTool), `${name}:tool:${FS_READ_TOOL_NAME}`);
  ctx.effect(() => ctx.tools.register(grepTool), `${name}:tool:${FS_GREP_TOOL_NAME}`);
  ctx.effect(() => ctx.tools.register(editTool), `${name}:tool:${FS_EDIT_TOOL_NAME}`);

  ctx.effect(
    () =>
      ctx.tools.restrict(
        async (tool: ToolMetadata, restrictCtx: ToolRestrictContext): Promise<boolean> => {
          if (!VFS_TOOL_NAME_SET.has(tool.name)) return true;
          const accessCtx: VfsAccessContext = {
            entityId: restrictCtx.scope.entityId,
            loopKind: restrictCtx.loopKind,
          };
          if (tool.name === FS_EDIT_TOOL_NAME) {
            return await registry.hasVisibleMounts(accessCtx, { requireWritable: true });
          }
          return await registry.hasVisibleMounts(accessCtx);
        },
      ),
    `${name}:restrict`,
  );

  ctx.effect(
    () => ctx.prompts.context(makeContextProvider('main')),
    `${name}:context:main`,
  );
  ctx.effect(
    () => ctx.prompts.context(makeContextProvider('reflection')),
    `${name}:context:reflection`,
  );

  ctx.effect(
    () => () => {
      registry.clearAll();
    },
    `${name}:state`,
  );
}

type CollectResult =
  | {
      readonly ok: true;
      readonly files: readonly VfsSearchableFile[];
      readonly skippedDuringCollect: number;
      readonly truncated: boolean;
      readonly notes: readonly string[];
    }
  | { readonly ok: false; readonly code: string; readonly message: string };

/**
 * Gather searchable files for `fs_grep`.
 *
 * Uses `registry.visibleMounts` directly to avoid calling async `hasAccess` twice per
 * mount, enforces abort signals and file/byte bounds during collection, and logs any
 * mount failure instead of dropping it silently on a global sweep.
 */
async function collectSearchableFiles(
  registry: VfsRegistry,
  accessCtx: VfsAccessContext,
  logicalPath: string,
  signal: AbortSignal | undefined,
  logger: { warn?(msg: string): void } | undefined,
): Promise<CollectResult> {
  if (signal?.aborted) {
    return { ok: false, code: 'aborted', message: '检索已中止' };
  }

  const files: VfsSearchableFile[] = [];
  let bytesCollected = 0;
  let skippedDuringCollect = 0;
  let truncated = false;
  const notes: string[] = [];

  const pushFile = (mountPath: string, relPath: string, content: string): boolean => {
    const fileBytes = vfsByteLength(content);
    if (files.length >= GREP_MAX_FILES || bytesCollected + fileBytes > GREP_MAX_TOTAL_BYTES) {
      skippedDuringCollect += 1;
      truncated = true;
      return false;
    }
    bytesCollected += fileBytes;
    files.push({ path: joinLogical(mountPath, relPath), content });
    return true;
  };
  const budgetNote = `已触及单次搜索预算上限（${String(GREP_MAX_FILES)} 文件 / ${String(GREP_MAX_TOTAL_BYTES)} 字节）`;
  const depthNote = `目录层级超过 ${String(MAX_FALLBACK_GREP_DEPTH)} 层上限，部分深层目录未扫描`;
  let hitBudgetAny = false;
  let hitDepthAny = false;

  if (logicalPath === '') {
    const mounts = await registry.visibleMounts(accessCtx);
    for (const mount of mounts) {
      if (signal?.aborted) {
        return { ok: false, code: 'aborted', message: '检索已中止' };
      }
      if (!registry.isMountActive(mount) || registry.isShadowedFor(mount, accessCtx.entityId)) {
        continue;
      }
      if (files.length >= GREP_MAX_FILES || bytesCollected >= GREP_MAX_TOTAL_BYTES) {
        truncated = true;
        hitBudgetAny = true;
        break;
      }
      const collected = await collectFromMount(mount.spec, accessCtx, '', signal, {
        maxFiles: GREP_MAX_FILES - files.length,
        maxBytes: GREP_MAX_TOTAL_BYTES - bytesCollected,
      });
      if (signal?.aborted) {
        return { ok: false, code: 'aborted', message: '检索已中止' };
      }
      if (!collected.ok) {
        logger?.warn?.(`fs_grep collect failed for mount "${mount.spec.mountPath}": ${collected.message}`);
        truncated = true;
        notes.push(`挂载「${mount.spec.mountPath}」检索失败（${collected.message}），结果可能不完整`);
        continue;
      }
      if (collected.aborted) {
        return { ok: false, code: 'aborted', message: '检索已中止' };
      }
      if (collected.hitBudget) {
        truncated = true;
        hitBudgetAny = true;
      }
      if (collected.hitDepthLimit) {
        truncated = true;
        hitDepthAny = true;
      }
      skippedDuringCollect += collected.skipped;
      for (const file of collected.files) {
        if (!pushFile(mount.spec.mountPath, file.path, file.content)) {
          hitBudgetAny = true;
        }
      }
    }
    if (hitBudgetAny) {
      notes.push(budgetNote);
    }
    if (hitDepthAny) {
      notes.push(depthNote);
    }
    return { ok: true, files, skippedDuringCollect, truncated, notes };
  }

  const target = await registry.resolveTarget(accessCtx, logicalPath);
  if (signal?.aborted) {
    return { ok: false, code: 'aborted', message: '检索已中止' };
  }
  if (target === null) {
    return {
      ok: false,
      code: 'not-found',
      message: `路径不在任何可见挂载内：${logicalPath}`,
    };
  }
  const collected = await collectFromMount(target.mount.spec, accessCtx, target.relPath, signal, {
    maxFiles: GREP_MAX_FILES,
    maxBytes: GREP_MAX_TOTAL_BYTES,
  });
  if (signal?.aborted) {
    return { ok: false, code: 'aborted', message: '检索已中止' };
  }
  if (!collected.ok) {
    return { ok: false, code: collected.code, message: collected.message };
  }
  if (collected.aborted) {
    return { ok: false, code: 'aborted', message: '检索已中止' };
  }
  if (collected.hitBudget) {
    truncated = true;
    notes.push(budgetNote);
  }
  if (collected.hitDepthLimit) {
    truncated = true;
    notes.push(depthNote);
  }
  skippedDuringCollect += collected.skipped;
  for (const file of collected.files) {
    pushFile(target.mount.spec.mountPath, file.path, file.content);
  }
  return { ok: true, files, skippedDuringCollect, truncated, notes };
}

type MountCollectResult =
  | {
      readonly ok: true;
      readonly files: readonly VfsSearchableFile[];
      readonly aborted: boolean;
      readonly skipped: number;
      readonly hitBudget: boolean;
      readonly hitDepthLimit?: boolean;
    }
  | { readonly ok: false; readonly code: string; readonly message: string };

async function collectFromMount(
  spec: VfsMountSpec,
  accessCtx: VfsAccessContext,
  relPrefix: string,
  signal: AbortSignal | undefined,
  budget: { readonly maxFiles: number; readonly maxBytes: number },
): Promise<MountCollectResult> {
  const fn = spec.listSearchableFiles;
  if (typeof fn === 'function') {
    try {
      const rawListed = await Promise.resolve(fn.call(spec, accessCtx, relPrefix));
      if (signal?.aborted) {
        return { ok: true, files: [], aborted: true, skipped: 0, hitBudget: false };
      }
      if (!Array.isArray(rawListed)) {
        return { ok: false, code: 'mount-error', message: 'listSearchableFiles 返回了非数组结果' };
      }
      const files: VfsSearchableFile[] = [];
      let bytes = 0;
      let skipped = 0;
      let hitBudget = false;
      for (const item of rawListed) {
        if (
          item === null ||
          typeof item !== 'object' ||
          typeof (item as Partial<VfsSearchableFile>).path !== 'string' ||
          typeof (item as Partial<VfsSearchableFile>).content !== 'string'
        ) {
          continue;
        }
        const file = item as VfsSearchableFile;
        const size = vfsByteLength(file.content);
        if (files.length >= budget.maxFiles || bytes + size > budget.maxBytes) {
          hitBudget = true;
          skipped += 1;
          continue;
        }
        bytes += size;
        files.push(file);
      }
      return { ok: true, files, aborted: false, skipped, hitBudget };
    } catch (err) {
      return {
        ok: false,
        code: 'mount-error',
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  // Fallback for mounts implementing only the required `list` + `read` pair.
  return await fallbackWalkMount(spec, accessCtx, relPrefix, signal, budget);
}

async function fallbackWalkMount(
  spec: VfsMountSpec,
  accessCtx: VfsAccessContext,
  relPrefix: string,
  signal: AbortSignal | undefined,
  budget: { readonly maxFiles: number; readonly maxBytes: number },
): Promise<MountCollectResult> {
  try {
    if (signal?.aborted) {
      return { ok: true, files: [], aborted: true, skipped: 0, hitBudget: false };
    }

    if (relPrefix !== '') {
      const directFile = await Promise.resolve(spec.read(accessCtx, relPrefix));
      if (signal?.aborted) {
        return { ok: true, files: [], aborted: true, skipped: 0, hitBudget: false };
      }
      if (directFile != null && typeof directFile.content === 'string') {
        const size = vfsByteLength(directFile.content);
        if (budget.maxFiles <= 0 || size > budget.maxBytes) {
          return { ok: true, files: [], aborted: false, skipped: 1, hitBudget: true };
        }
        return {
          ok: true,
          files: [{ path: relPrefix, content: directFile.content }],
          aborted: false,
          skipped: 0,
          hitBudget: false,
        };
      }
    }

    const files: VfsSearchableFile[] = [];
    const seenDirs = new Set<string>();
    const seenFiles = new Set<string>();
    let bytes = 0;
    let skipped = 0;
    let readAttempts = 0;
    let hitBudget = false;
    let hitDepthLimit = false;

    const isBudgetExhausted = (): boolean =>
      files.length >= budget.maxFiles ||
      bytes >= budget.maxBytes ||
      readAttempts >= budget.maxFiles;

    const walkDir = async (dirRel: string, depth: number): Promise<boolean> => {
      if (signal?.aborted) return true;
      if (isBudgetExhausted() || seenDirs.size >= GREP_MAX_FILES) {
        hitBudget = true;
        return false;
      }
      if (depth > MAX_FALLBACK_GREP_DEPTH) {
        hitDepthLimit = true;
        return false;
      }
      if (seenDirs.has(dirRel)) return false;
      seenDirs.add(dirRel);

      const rawEntries = await Promise.resolve(spec.list(accessCtx, dirRel, { includeHidden: false }));
      if (signal?.aborted) return true;
      if (!Array.isArray(rawEntries)) return false;

      for (const candidate of rawEntries) {
        if (signal?.aborted) return true;
        if (candidate === null || typeof candidate !== 'object') continue;
        const entry = candidate as VfsEntry;
        if (typeof entry.path !== 'string') continue;
        const cleanRel = entry.path.replace(/^\/+/, '').replace(/\/+$/, '');
        if (cleanRel === '' || hasHiddenSegment(cleanRel)) continue;

        if (isBudgetExhausted()) {
          hitBudget = true;
          if (entry.kind !== 'dir') skipped += 1;
          continue;
        }

        if (entry.kind === 'dir') {
          if (seenDirs.size >= GREP_MAX_FILES) {
            hitBudget = true;
            continue;
          }
          const aborted = await walkDir(cleanRel, depth + 1);
          if (aborted) return true;
          continue;
        }
        if (seenFiles.has(cleanRel)) continue;
        seenFiles.add(cleanRel);

        readAttempts += 1;
        const loaded = await Promise.resolve(spec.read(accessCtx, cleanRel));
        if (signal?.aborted) return true;
        if (loaded == null || typeof loaded.content !== 'string') continue;
        const size = vfsByteLength(loaded.content);
        if (bytes + size > budget.maxBytes) {
          hitBudget = true;
          skipped += 1;
          continue;
        }
        bytes += size;
        files.push({ path: cleanRel, content: loaded.content });
      }
      return false;
    };

    const aborted = await walkDir(relPrefix, 0);
    return { ok: true, files, aborted, skipped, hitBudget, ...(hitDepthLimit ? { hitDepthLimit } : {}) };
  } catch (err) {
    return {
      ok: false,
      code: 'mount-error',
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

type PatchResolution =
  | { readonly ok: true; readonly patches: readonly VfsEditPatch[] }
  | { readonly ok: false; readonly code: string; readonly message: string };

/** Enforce "either `oldText`/`newText` or `edits`, never both and never half". */
function resolveEditPatches(args: FsEditArgs | undefined): PatchResolution {
  const hasSingle = typeof args?.oldText === 'string' || typeof args?.newText === 'string';
  const hasList = Array.isArray(args?.edits);

  if (hasSingle && hasList) {
    return {
      ok: false,
      code: 'invalid-args',
      message: 'oldText/newText 与 edits 只能二选一，不可混传',
    };
  }
  if (!hasSingle && !hasList) {
    return {
      ok: false,
      code: 'invalid-args',
      message: '必须提供 oldText/newText 或 edits 之一',
    };
  }

  if (hasSingle) {
    const oldText = typeof args?.oldText === 'string' ? args.oldText : '';
    if (typeof args?.newText !== 'string') {
      return {
        ok: false,
        code: 'invalid-args',
        message: 'oldText/newText 必须成对出现（缺少 newText）',
      };
    }
    if (oldText === '') {
      return { ok: false, code: 'invalid-args', message: 'oldText 不能为空' };
    }
    return { ok: true, patches: [{ oldText, newText: args.newText }] };
  }

  const list = args?.edits ?? [];
  if (list.length === 0) {
    return { ok: false, code: 'invalid-args', message: 'edits 不能为空数组' };
  }
  if (list.length > MAX_EDIT_PATCHES) {
    return {
      ok: false,
      code: 'invalid-args',
      message: `edits 条数 ${String(list.length)} 超过上限 ${String(MAX_EDIT_PATCHES)}`,
    };
  }
  const patches: VfsEditPatch[] = [];
  for (let index = 0; index < list.length; index += 1) {
    const item = list[index];
    if (item === undefined || typeof item.oldText !== 'string' || item.oldText === '') {
      return {
        ok: false,
        code: 'invalid-args',
        message: `edits[${String(index)}].oldText 必须是非空字符串`,
      };
    }
    if (typeof item.newText !== 'string') {
      return {
        ok: false,
        code: 'invalid-args',
        message: `edits[${String(index)}].newText 必须是字符串`,
      };
    }
    patches.push({
      oldText: item.oldText,
      newText: item.newText,
    });
  }
  return { ok: true, patches };
}

const vfsPlugin = {
  name,
  inject,
  apply,
};

export default vfsPlugin;
