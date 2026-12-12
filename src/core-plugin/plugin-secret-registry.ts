/**
 * Authoritative, immutable kernel-owned plugin secret namespace registry (R2-F1).
 *
 * Persists `secretRef -> canonicalOwnerNamespace` in `<dataDir>/kernel/plugin-secret-owners.json`
 * via atomic writes (`atomicWriteFile`).
 *
 * Security invariants:
 *   1. Ownership is assigned ONLY when `registerOwner(ref, namespace)` is called by
 *      `persistSecret(namespace, plaintext)`, or during first-boot legacy seeding for
 *      pre-existing `plugins.json` `{ $secretRef }` entries that have no owner yet.
 *   2. Once a `secretRef` is owned by Plugin A, `refreshFromPluginsConfig()` can NEVER
 *      transfer or extend ownership of that `secretRef` to any other Plugin B.
 *   3. Raw `'secret:...'` strings inside plugin configs are NEVER scanned or granted
 *      ownership; ONLY explicit `{ $secretRef: string }` objects are inspected.
 *   4. A `secretRef` is kept in `activeRefs` (protecting it from SecretStore GC) and
 *      retained in `plugin-secret-owners.json` ONLY while referenced by its OWN owner
 *      in `plugins.json`, and pruned once its own owner stops referencing it.
 *   5. Provider secret refs are ALWAYS rejected by `authorize()` and never seeded.
 */

import { mkdir, readFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Json } from '@wisp/plugin-api';

import { WispError } from '../kernel/errors.js';
import { atomicWriteFile, isPlainObject } from '../kernel/fsutil.js';
import { loadPluginsConfigV2 } from './plugins-config-v2.js';

export interface PluginSecretOwnersDocument {
  readonly schemaVersion: 1;
  readonly owners: Readonly<Record<string, string>>;
}

export interface LoadedPluginIdentitySummary {
  readonly pluginId: string;
  readonly package: string;
}

export interface PluginSecretOwnerRegistryOptions {
  readonly dataDir: string;
  readonly isProviderSecretRef?: (ref: string) => boolean;
  readonly getLoadedPlugin?: (pkgOrId: string) => LoadedPluginIdentitySummary | undefined;
}

interface ResolvedPluginIdentity {
  readonly canonicalOwner: string;
  readonly namespaces: ReadonlySet<string>;
  readonly manifestResolved: boolean;
}

export function pluginSecretOwnersPath(dataDir: string): string {
  return join(resolve(dataDir), 'kernel', 'plugin-secret-owners.json');
}

/**
 * Recursively collect ONLY explicit `{ $secretRef: '<non-empty>' }` objects from a
 * JSON value. Raw `'secret:...'` strings are intentionally ignored (R2-F1).
 */
export function collectExplicitSecretRefsFromJson(value: Json, out: Set<string>): void {
  if (value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) collectExplicitSecretRefsFromJson(item, out);
    return;
  }
  const obj = value as Record<string, Json>;
  const keys = Object.keys(obj);
  if (
    keys.length === 1 &&
    keys[0] === '$secretRef' &&
    typeof obj['$secretRef'] === 'string' &&
    obj['$secretRef'].trim() !== ''
  ) {
    out.add(obj['$secretRef']);
    return;
  }
  for (const child of Object.values(obj)) {
    collectExplicitSecretRefsFromJson(child, out);
  }
}

async function resolvePluginIdentity(
  dataDir: string,
  pkgSpec: string,
  loadedSummary?: LoadedPluginIdentitySummary,
): Promise<ResolvedPluginIdentity> {
  const namespaces = new Set<string>();
  let packageName: string | null = null;
  let pluginId: string | null = null;
  let manifestResolved = false;

  if (loadedSummary !== undefined) {
    manifestResolved = true;
    if (loadedSummary.pluginId.trim() !== '') {
      pluginId = loadedSummary.pluginId.trim();
      namespaces.add(pluginId);
    }
    if (loadedSummary.package.trim() !== '' && !loadedSummary.package.startsWith('local:')) {
      packageName = loadedSummary.package.trim();
      namespaces.add(packageName);
    }
  }

  try {
    const pluginsDir = join(resolve(dataDir), 'plugins');
    let pkgRoot: string;
    if (pkgSpec.startsWith('file://')) {
      pkgRoot = resolve(fileURLToPath(pkgSpec));
    } else if (pkgSpec.startsWith('file:')) {
      const rawPath = pkgSpec.slice('file:'.length);
      pkgRoot = isAbsolute(rawPath) ? resolve(rawPath) : resolve(pluginsDir, rawPath);
    } else {
      pkgRoot = resolve(pluginsDir, 'node_modules', ...pkgSpec.split('/'));
    }
    const raw = await readFile(join(pkgRoot, 'package.json'), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (isPlainObject(parsed)) {
      manifestResolved = true;
      if (typeof parsed['name'] === 'string' && parsed['name'].trim() !== '') {
        packageName = packageName ?? parsed['name'].trim();
        namespaces.add(parsed['name'].trim());
      }
      const wispMeta = parsed['wisp'];
      if (isPlainObject(wispMeta)) {
        const idRaw = wispMeta['pluginId'] ?? wispMeta['id'];
        if (typeof idRaw === 'string' && idRaw.trim() !== '') {
          pluginId = pluginId ?? idRaw.trim();
          namespaces.add(idRaw.trim());
        }
      }
    }
  } catch {
    /* package.json unreadable -> rely on loadedSummary or pkgSpec fallback */
  }

  if (namespaces.size === 0 && pkgSpec.trim() !== '') {
    namespaces.add(pkgSpec.trim());
  }

  const canonicalOwner = pluginId ?? packageName ?? pkgSpec.trim();
  if (canonicalOwner !== '') {
    namespaces.add(canonicalOwner);
  }

  return { canonicalOwner, namespaces, manifestResolved };
}

function parseOwnersDocument(rawText: string, filePath: string): Map<string, string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err: unknown) {
    throw new WispError(
      'STATE_CORRUPT',
      `plugin-secret-owners.json JSON 解析失败（${filePath}）：${err instanceof Error ? err.message : String(err)}`,
      { path: filePath },
    );
  }

  if (!isPlainObject(parsed)) {
    throw new WispError('STATE_CORRUPT', 'plugin-secret-owners.json 顶层必须是对象', {
      path: filePath,
    });
  }
  if (parsed['schemaVersion'] !== 1) {
    throw new WispError('STATE_CORRUPT', 'plugin-secret-owners.json 的 schemaVersion 必须为 1', {
      path: filePath,
    });
  }
  const rawOwners = parsed['owners'];
  if (!isPlainObject(rawOwners)) {
    throw new WispError('STATE_CORRUPT', 'plugin-secret-owners.json 的 owners 必须是对象', {
      path: filePath,
    });
  }

  const out = new Map<string, string>();
  for (const [ref, owner] of Object.entries(rawOwners)) {
    if (ref.trim() === '' || typeof owner !== 'string' || owner.trim() === '') {
      throw new WispError(
        'STATE_CORRUPT',
        `plugin-secret-owners.json 含非法归属项：${JSON.stringify(ref)}`,
        { path: filePath },
      );
    }
    out.set(ref, owner.trim());
  }
  return out;
}

export class PluginSecretOwnerRegistry {
  readonly #dataDir: string;
  readonly #filePath: string;
  readonly #isProviderSecretRef: ((ref: string) => boolean) | undefined;
  readonly #getLoadedPlugin:
    | ((pkgOrId: string) => LoadedPluginIdentitySummary | undefined)
    | undefined;

  readonly #owners = new Map<string, string>();
  readonly #ownerAliases = new Map<string, Set<string>>();
  readonly #activeRefs = new Set<string>();
  #opQueue: Promise<void> = Promise.resolve();

  constructor(options: PluginSecretOwnerRegistryOptions) {
    this.#dataDir = resolve(options.dataDir);
    this.#filePath = pluginSecretOwnersPath(this.#dataDir);
    this.#isProviderSecretRef = options.isProviderSecretRef;
    this.#getLoadedPlugin = options.getLoadedPlugin;
  }

  /** Active plugin `$secretRef` set (owned and still referenced by their own owners) for GC protection. */
  activeSecretRefs(): ReadonlySet<string> {
    return this.#activeRefs;
  }

  /** Read-only snapshot of immutable `ref -> canonicalOwner` mappings. */
  ownersSnapshot(): ReadonlyMap<string, string> {
    return new Map(this.#owners);
  }

  /**
   * Load persisted `<dataDir>/kernel/plugin-secret-owners.json` if present, then sync
   * against `plugins.json` with first-boot legacy seeding enabled for unowned `{ $secretRef }`
   * entries.
   */
  async load(): Promise<void> {
    return this.#enqueue(async () => {
      let persistedFileExists = false;
      try {
        const text = await readFile(this.#filePath, 'utf8');
        const loaded = parseOwnersDocument(text, this.#filePath);
        persistedFileExists = true;
        this.#owners.clear();
        this.#ownerAliases.clear();
        for (const [ref, owner] of loaded) {
          this.#owners.set(ref, owner);
          this.#ownerAliases.set(ref, new Set([owner]));
        }
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
          throw err;
        }
        this.#owners.clear();
        this.#ownerAliases.clear();
      }
      await this.#syncFromPluginsConfigLocked(!persistedFileExists);
      if (!persistedFileExists) {
        // Initialize authoritative owners file on first boot even when empty so
        // subsequent restarts never re-enable legacy seeding for rotated/pruned refs.
        await this.#persistLocked();
      }
    });
  }

  /**
   * Atomically bind a newly allocated `secretRef` to `ownerNamespace` (called ONLY by
   * `persistSecret(namespace, plaintext)`). Once bound, ownership is immutable.
   */
  async registerOwner(ref: string, ownerNamespace: string): Promise<void> {
    const trimmedRef = ref.trim();
    const trimmedOwner = ownerNamespace.trim();
    if (trimmedRef === '' || trimmedOwner === '') {
      throw new WispError('INVALID_PARAMS', '插件密钥引用与命名空间均不得为空');
    }
    if (this.#isProviderSecretRef?.(trimmedRef) === true) {
      throw new WispError('FORBIDDEN', '禁止将提供商密钥引用登记为插件密钥', {
        ref: trimmedRef,
      });
    }

    return this.#enqueue(async () => {
      const existing = this.#owners.get(trimmedRef);
      if (existing !== undefined && existing !== trimmedOwner) {
        throw new WispError('FORBIDDEN', '密钥引用归属不可变，禁止转移给其他插件命名空间', {
          ref: trimmedRef,
          existingOwner: existing,
          requestedOwner: trimmedOwner,
        });
      }

      const aliases = new Set<string>([trimmedOwner]);
      const loaded = this.#getLoadedPlugin?.(trimmedOwner);
      if (loaded !== undefined) {
        if (loaded.pluginId.trim() !== '') aliases.add(loaded.pluginId.trim());
        if (loaded.package.trim() !== '' && !loaded.package.startsWith('local:')) {
          aliases.add(loaded.package.trim());
        }
      }

      const changed = existing === undefined;
      this.#owners.set(trimmedRef, trimmedOwner);
      this.#ownerAliases.set(trimmedRef, aliases);
      this.#activeRefs.add(trimmedRef);

      if (changed) {
        await this.#persistLocked();
      }
    });
  }

  /**
   * Refresh `activeRefs`, single-owner namespace aliases, and prune refs that are no
   * longer referenced by their OWN owner in `plugins.json`.
   *
   * NEVER grants ownership of an existing or unowned `ref` to another plugin!
   */
  async refreshFromPluginsConfig(options?: { readonly allowSeed?: boolean }): Promise<void> {
    return this.#enqueue(async () => {
      await this.#syncFromPluginsConfigLocked(options?.allowSeed === true);
    });
  }

  /**
   * Authoritative secret access check wired into `kernel.setPluginSecretAuthorize(...)`:
   *   1. Provider secret refs are ALWAYS denied.
   *   2. Only the single owning plugin's canonical `pluginId` / `packageName` set is allowed.
   */
  authorize(namespace: string, ref: string): boolean {
    const ns = namespace.trim();
    const r = ref.trim();
    if (ns === '' || r === '') return false;
    if (this.#isProviderSecretRef?.(r) === true) return false;

    const owner = this.#owners.get(r);
    if (owner === undefined) return false;
    if (ns === owner) return true;
    const aliases = this.#ownerAliases.get(r);
    return aliases !== undefined && aliases.has(ns);
  }

  async #syncFromPluginsConfigLocked(allowSeed: boolean): Promise<void> {
    let cfg;
    try {
      cfg = await loadPluginsConfigV2(this.#dataDir);
    } catch {
      /* If plugins.json is temporarily unreadable/corrupt, preserve current in-memory snapshot. */
      return;
    }

    const nextActiveRefs = new Set<string>();
    const nextOwnerAliases = new Map<string, Set<string>>();
    const ownerReferencedRefs = new Set<string>();
    const unresolvedOwnedRefs = new Set<string>();
    let dirty = false;

    for (const entry of cfg.plugins) {
      const entryRefs = new Set<string>();
      collectExplicitSecretRefsFromJson(entry.config as Json, entryRefs);
      if (entryRefs.size === 0) continue;

      const loadedSummary = this.#getLoadedPlugin?.(entry.package);
      const identity = await resolvePluginIdentity(this.#dataDir, entry.package, loadedSummary);

      for (const ref of entryRefs) {
        if (this.#isProviderSecretRef?.(ref) === true) {
          continue;
        }

        const existingOwner = this.#owners.get(ref);
        if (existingOwner !== undefined) {
          if (identity.namespaces.has(existingOwner)) {
            ownerReferencedRefs.add(ref);
            nextActiveRefs.add(ref);
            let aliases = nextOwnerAliases.get(ref);
            if (aliases === undefined) {
              aliases = new Set<string>([existingOwner]);
              nextOwnerAliases.set(ref, aliases);
            }
            for (const ns of identity.namespaces) {
              aliases.add(ns);
            }
          } else if (!identity.manifestResolved) {
            // Manifest temporarily unavailable: do not transfer ownership AND do not
            // falsely prune the immutable owner record until manifest is readable.
            unresolvedOwnedRefs.add(ref);
            nextActiveRefs.add(ref);
            const prevAliases = this.#ownerAliases.get(ref);
            nextOwnerAliases.set(ref, new Set(prevAliases ?? [existingOwner]));
          }
          continue;
        }

        // First-boot legacy backward-compatibility seeding ONLY:
        // assign ownership to the first plugin entry referencing this unowned `{ $secretRef }`.
        // Once set in `this.#owners`, NO subsequent plugin entry can ever claim it.
        if (allowSeed && identity.canonicalOwner !== '') {
          this.#owners.set(ref, identity.canonicalOwner);
          dirty = true;
          ownerReferencedRefs.add(ref);
          nextActiveRefs.add(ref);
          nextOwnerAliases.set(ref, new Set([identity.canonicalOwner, ...identity.namespaces]));
        }
      }
    }

    // Prune refs no longer referenced by their OWN owner in plugins.json.
    for (const ref of [...this.#owners.keys()]) {
      if (!ownerReferencedRefs.has(ref) && !unresolvedOwnedRefs.has(ref)) {
        this.#owners.delete(ref);
        dirty = true;
      }
    }

    this.#activeRefs.clear();
    for (const ref of nextActiveRefs) {
      this.#activeRefs.add(ref);
    }
    this.#ownerAliases.clear();
    for (const [ref, owner] of this.#owners) {
      const resolvedAliases = nextOwnerAliases.get(ref);
      this.#ownerAliases.set(ref, resolvedAliases ?? new Set([owner]));
    }

    if (dirty) {
      await this.#persistLocked();
    }
  }

  async #persistLocked(): Promise<void> {
    await mkdir(dirname(this.#filePath), { recursive: true });
    const sortedOwners: Record<string, string> = {};
    for (const key of [...this.#owners.keys()].sort()) {
      sortedOwners[key] = this.#owners.get(key)!;
    }
    const doc: PluginSecretOwnersDocument = {
      schemaVersion: 1,
      owners: sortedOwners,
    };
    await atomicWriteFile(this.#filePath, `${JSON.stringify(doc, null, 2)}\n`);
  }

  #enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#opQueue.then(fn, fn);
    this.#opQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}
