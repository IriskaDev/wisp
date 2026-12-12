/**
 * `@wisp/plugin-api` — Domain-neutral virtual file system (VFS) contracts.
 *
 * Strict boundary:
 *   - 100% domain-neutral: no domain-specific concepts, identifiers, or vocabulary.
 *   - A mount is a logical tree owned by the plugin that registered it. Paths are always
 *     relative to a mount root, so no host disk location is ever reachable through the
 *     kernel tools; a plugin cannot widen the tree it was granted.
 *   - Access policy stays with the mount owner via `hasAccess`; the kernel only routes
 *     lookups and enforces the `readonly` / `edit` capability boundary.
 *   - Mount lifecycle is bound to the registering plugin's Cordis fiber, so unloading a
 *     plugin removes its mount automatically.
 */

import '@deepseek-ai/cordis';
import type { Json } from './json-schema.js';
import type { LoopKind } from './loop.js';

/**
 * Legal mount path: lowercase ASCII/digit head, then up to 47 of `[a-z0-9_-]`.
 * Kept deliberately narrow so a mount path can never look like a host path segment.
 */
export const VFS_MOUNT_PATH_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;

/** Per-call access identity handed to `hasAccess` and to every mount callback. */
export interface VfsAccessContext {
  readonly entityId: string;
  readonly loopKind: LoopKind;
}

/** One listing entry returned by `VfsMountSpec.list`, path relative to the mount root. */
export interface VfsEntry {
  readonly path: string;
  readonly kind: 'dir' | 'file';
  readonly bytes?: number;
  readonly lines?: number;
  readonly readonly?: boolean;
  readonly meta?: Readonly<Record<string, Json>>;
}

/** File payload returned by `VfsMountSpec.read`. */
export interface VfsFileContent {
  readonly content: string;
  readonly readonly: boolean;
  readonly meta?: Readonly<Record<string, Json>>;
}

/** Listing knobs for `VfsMountSpec.list`. */
export interface VfsListOptions {
  readonly includeHidden?: boolean;
}

/** One literal search/replace pair supplied by `fs_edit`. */
export interface VfsEditPatch {
  readonly oldText: string;
  readonly newText: string;
}

/**
 * Edit request handed to `VfsMountSpec.edit`.
 *
 * The kernel resolves the text edits first and passes both the pre-edit `currentContent`
 * and the post-edit `nextContent`, so the mount owner can validate domain rules (and
 * adjust or reject) without re-implementing patch application.
 */
export interface VfsEditInput {
  readonly edits: readonly VfsEditPatch[];
  readonly currentContent: string;
  readonly nextContent: string;
  readonly note?: string;
}

/**
 * Outcome of `VfsMountSpec.edit`.
 *
 * Discriminated on `ok` so a mount owner cannot return a bare failure: a rejection
 * always carries a machine-readable `reason`, which `fs_edit` surfaces as the error
 * `code`. The `result` payload is only meaningful on success.
 */
export type VfsEditResult =
  | {
      readonly ok: true;
      readonly result?: Readonly<Record<string, Json>>;
    }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly diagnostics?: readonly Readonly<Record<string, Json>>[];
    };

/** Searchable file projection used by the bounded `grep` sweep. */
export interface VfsSearchableFile {
  readonly path: string;
  readonly content: string;
}

/**
 * Declarative description of one mount point.
 *
 * When registered via an entity-scoped or loop-scoped `Context` (such as `scope.ctx`),
 * omitting `entityId` binds the mount to that entity automatically, and specifying a
 * different `entityId` throws. Omitting `entityId` on a global/root `Context` creates
 * a plugin-wide mount whose visibility is decided per call by `hasAccess`.
 * Omitting `edit` makes the whole subtree read-only.
 */
export interface VfsMountSpec {
  readonly mountPath: string;
  readonly entityId?: string;
  readonly description?: string;
  readonly loops?: readonly LoopKind[] | 'all';
  readonly hasAccess?: (ctx: VfsAccessContext) => boolean | Promise<boolean>;
  readonly list: (
    ctx: VfsAccessContext,
    relPath: string,
    options?: VfsListOptions,
  ) => Promise<readonly VfsEntry[]> | readonly VfsEntry[];
  readonly read: (
    ctx: VfsAccessContext,
    relPath: string,
  ) => Promise<VfsFileContent | null> | VfsFileContent | null;
  readonly listSearchableFiles?: (
    ctx: VfsAccessContext,
    relPrefix?: string,
  ) => Promise<readonly VfsSearchableFile[]> | readonly VfsSearchableFile[];
  readonly edit?: (
    ctx: VfsAccessContext,
    relPath: string,
    input: VfsEditInput,
  ) => Promise<VfsEditResult> | VfsEditResult;
}

/** Public projection of a mount, used for listings and prompt context. */
export interface VfsMountSummary {
  readonly mountPath: string;
  readonly description?: string;
  readonly writable: boolean;
  readonly entityScoped: boolean;
}

/** Filter knobs for `VfsService.listMounts` / `hasVisibleMounts`. */
export interface VfsListMountsOptions {
  readonly requireWritable?: boolean;
}

/** Domain-neutral VFS mount registry mounted on `ctx.vfs`. */
export interface VfsService {
  mount(spec: VfsMountSpec): () => void;
  /**
   * Lists visible mount points. When called on an entity/loop-scoped `Context`
   * (e.g. `scope.ctx`), omitting `ctx` or specifying another entity's `entityId`
   * throws a cross-entity access error.
   */
  listMounts(
    ctx?: VfsAccessContext,
    options?: VfsListMountsOptions,
  ): Promise<readonly VfsMountSummary[]>;
  /**
   * Checks whether at least one mount is visible for `ctx`. When called on an
   * entity/loop-scoped `Context`, `ctx.entityId` must match that scope's entity.
   */
  hasVisibleMounts(ctx: VfsAccessContext, options?: VfsListMountsOptions): Promise<boolean>;
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    vfs: VfsService;
  }
}

/** Successful normalization result. */
export interface VfsPathOk {
  readonly ok: true;
  readonly path: string;
}

/** Rejected normalization result. */
export interface VfsPathError {
  readonly ok: false;
  readonly reason: string;
}

export type VfsPathResult = VfsPathOk | VfsPathError;

const ASCII_CONTROL_RE = /[\u0001-\u001f\u007f]/;

/**
 * Normalize a user/plugin supplied logical path into the kernel's canonical form.
 *
 * Rejects anything that could escape a mount or smuggle in a host path:
 * NUL, other ASCII control characters, backslash, and colon (Windows drive prefix).
 * `""`, `"."`, and all-slash strings collapse to the mount root (`""`); leading and
 * trailing slashes are stripped; empty, `.`, and `..` segments are rejected.
 */
export function normalizeVfsPath(rawPath: string): VfsPathResult {
  if (typeof rawPath !== 'string') {
    return { ok: false, reason: 'path-not-a-string' };
  }
  if (rawPath.includes('\u0000')) {
    return { ok: false, reason: 'nul-byte' };
  }
  if (ASCII_CONTROL_RE.test(rawPath)) {
    return { ok: false, reason: 'control-character' };
  }
  const trimmed = rawPath.trim();
  if (trimmed.includes('\\')) {
    return { ok: false, reason: 'backslash' };
  }
  if (trimmed.includes(':')) {
    return { ok: false, reason: 'colon' };
  }
  if (trimmed === '' || trimmed === '.' || /^\/+$/.test(trimmed)) {
    return { ok: true, path: '' };
  }

  const withoutEdges = trimmed.replace(/^\/+/, '').replace(/\/+$/, '');

  const segments: string[] = [];
  for (const segment of withoutEdges.split('/')) {
    if (segment === '') {
      return { ok: false, reason: 'empty-segment' };
    }
    if (segment === '.' || segment === '..') {
      return { ok: false, reason: 'dot-segment' };
    }
    segments.push(segment);
  }
  return { ok: true, path: segments.join('/') };
}

/** Machine-readable failure code for `applyVfsEdits`. */
export type VfsEditFailureCode =
  | 'PATCH_EDITS_EMPTY'
  | 'PATCH_SEARCH_EMPTY'
  | 'PATCH_REPLACE_INVALID'
  | 'PATCH_SEARCH_NOT_FOUND'
  | 'PATCH_SEARCH_AMBIGUOUS';

/** Successful patch application. */
export interface VfsApplyEditsOk {
  readonly ok: true;
  readonly content: string;
}

/** Rejected patch application. */
export interface VfsApplyEditsError {
  readonly ok: false;
  readonly code: VfsEditFailureCode;
  readonly message: string;
  readonly editIndex?: number;
}

export type VfsApplyEditsResult = VfsApplyEditsOk | VfsApplyEditsError;

/**
 * Count **overlapping** occurrences of `needle` inside `haystack`.
 *
 * Overlapping matters: with non-overlapping counting, `'aaa'` would report a single
 * occurrence of `'aa'` and a patch would be silently applied to one of two valid
 * positions. The public contract says "must match uniquely", so the count has to agree
 * with what a human means by "how many times does this text appear".
 *
 * Pure `indexOf` scanning — caller-supplied text is never compiled as a pattern.
 */
function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let cursor = 0;
  for (;;) {
    const found = haystack.indexOf(needle, cursor);
    if (found < 0) return count;
    count += 1;
    if (count >= 3) return count;
    cursor = found + 1;
  }
}

/**
 * Apply ordered literal patches to `source`.
 *
 * Each `oldText` must occur exactly once in the running text. Splicing is done with
 * `slice` rather than `String.prototype.replace`, because replacement strings treat
 * `$&` / `$1` as substitution directives and would silently corrupt the result.
 */
export function applyVfsEdits(
  source: string,
  edits: readonly VfsEditPatch[],
): VfsApplyEditsResult {
  if (!Array.isArray(edits) || edits.length === 0) {
    return {
      ok: false,
      code: 'PATCH_EDITS_EMPTY',
      message: 'edits 不能为空：请至少提供一条 oldText/newText 补丁',
    };
  }

  let current = source;
  for (let index = 0; index < edits.length; index += 1) {
    const edit = edits[index];
    if (
      edit === null ||
      typeof edit !== 'object' ||
      typeof edit.oldText !== 'string'
    ) {
      return {
        ok: false,
        code: 'PATCH_SEARCH_EMPTY',
        message: `第 ${String(index)} 条补丁缺少 oldText`,
        editIndex: index,
      };
    }
    if (edit.oldText === '') {
      return {
        ok: false,
        code: 'PATCH_SEARCH_EMPTY',
        message: `第 ${String(index)} 条补丁的 oldText 不能为空`,
        editIndex: index,
      };
    }
    if (typeof edit.newText !== 'string') {
      return {
        ok: false,
        code: 'PATCH_REPLACE_INVALID',
        message: `第 ${String(index)} 条补丁缺少有效的 newText 字符串`,
        editIndex: index,
      };
    }
    const nextText = edit.newText;
    const hits = countOccurrences(current, edit.oldText);
    if (hits === 0) {
      return {
        ok: false,
        code: 'PATCH_SEARCH_NOT_FOUND',
        message: `第 ${String(index)} 条补丁的 oldText 在目标文本中未找到`,
        editIndex: index,
      };
    }
    if (hits > 1) {
      return {
        ok: false,
        code: 'PATCH_SEARCH_AMBIGUOUS',
        message:
          hits >= 3
            ? `第 ${String(index)} 条补丁的 oldText 命中 3 处及以上，必须唯一匹配`
            : `第 ${String(index)} 条补丁的 oldText 命中 ${String(hits)} 处，必须唯一匹配`,
        editIndex: index,
      };
    }
    const at = current.indexOf(edit.oldText);
    current = `${current.slice(0, at)}${nextText}${current.slice(at + edit.oldText.length)}`;
  }

  return { ok: true, content: current };
}

export {};
