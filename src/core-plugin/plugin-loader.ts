/**
 * External Cordis plugin loader v2 (`PluginLoaderV2`) and CLI package installer
 * (`installPluginPackage`).
 *
 * Responsibilities:
 *   - Load external Cordis plugins listed in `<dataDir>/kernel/plugins.json` v2
 *     from `<dataDir>/plugins/node_modules/<pkg>/` or local `file:` specs.
 *   - Enforce `engines.wisp` semver compatibility (bypassable per entry via
 *     `allowVersionMismatch: true`), compile and validate `wisp.configSchema`,
 *     resolve `writeOnly` secret references via `SecretsService` (never persisting
 *     or returning plaintext secrets), and isolate per-plugin load/apply faults.
 *   - Provide runtime `enable()`, `disable()`, `configure()`, `list()`, and
 *     `disposeAll()` with immediate Cordis `Fiber` lifecycle transitions and
 *     redacted views containing ZERO local filesystem paths and ZERO secrets.
 *   - Provide `installPluginPackage()` supporting local directories, `.tgz`/`.tar.gz`
 *     archives (pure-Node safe tar extractor with traversal checks), and npm registry specs.
 */

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import {
  cp,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';

import type { Context, Fiber, Plugin as CordisPlugin } from '@deepseek-ai/cordis';
import {
  closedRootProperties,
  compileSchema,
  validateValue,
  type CompiledSchema,
  type Json,
  type JsonSchema,
  type SchemaDiagnostic,
  type SecretsService,
} from '@wisp/plugin-api';

import { WispError, errorCode, errorMessage } from '../kernel/errors.js';
import { isPlainObject } from '../kernel/fsutil.js';
import { createDefaultSecretsService } from './cordis-host.js';
import {
  loadPluginsConfigV2,
  satisfiesSemverRange,
  savePluginsConfigV2,
  type PluginEntryV2,
  type PluginsConfigV2,
} from './plugins-config-v2.js';

const execFileAsync = promisify(execFile);

/** Sentinel mask emitted in redacted views for configured `writeOnly` fields. */
export const REDACTED_SECRET_MASK = '********';

/** Maximum allowed decompressed `.tgz` tar stream size (64 MiB) to mitigate gzip bombs. */
export const MAX_TAR_TOTAL_BYTES = 64 * 1024 * 1024;

export type PluginLoadState =
  | 'active'
  | 'disabled'
  | 'error'
  | 'incompatible'
  | 'invalid-config';

export interface PluginSummaryView {
  readonly package: string;
  readonly pluginId: string;
  readonly displayName: string;
  readonly description: string;
  readonly version: string | null;
  readonly category: string | null;
  readonly enabled: boolean;
  readonly state: PluginLoadState;
  readonly allowVersionMismatch: boolean;
  readonly configSchema: JsonSchema | null;
  readonly config: Readonly<Record<string, Json>>;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
  readonly diagnostics: readonly SchemaDiagnostic[];
  /**
   * 非致命告警。与 `diagnostics` 语义不同：`diagnostics` 永远是「致命、已拒载」的原因，
   * `warnings` 是「已放行，但你该知道」的提示。当前唯一来源是启动期剥离的未知顶层配置键。
   */
  readonly warnings: readonly PluginConfigWarning[];
}

/**
 * 启动期修复型告警。
 *
 * 为什么单列而不是塞进 `diagnostics`：`diagnostics` 的既有契约是「有它就没起来」
 * （桌面端把 `errorCode/diagnostics` 渲染成阻断性错误）。把「已忽略某键但插件照常运行」
 * 混进去，看的人会误以为插件坏了。
 */
export type PluginConfigWarning =
  | {
      readonly kind: 'unknown-config-key';
      /** 被剥离的根层配置键名（绝不会是密钥值）。 */
      readonly key: string;
    };

export interface PluginLoaderV2Options {
  readonly dataDir: string;
  readonly rootCtx: Context;
  readonly kernelVersion: string;
  readonly secrets?: SecretsService;
  /**
   * Optional secret persistence hook: when provided, raw plaintext strings
   * submitted for `writeOnly` fields in `configure()` are persisted to
   * `SecretStore` and replaced with `{ $secretRef }` before saving `plugins.json`.
   */
  readonly persistSecret?: (namespace: string, plaintext: string) => Promise<string>;
  /**
   * Optional hook invoked right after `plugins.json` v2 is persisted by
   * `configure()`, `enable()`, or `disable()`.
   */
  readonly onConfigPersisted?: () => Promise<void> | void;
  readonly onPluginError?: (pkg: string, code: string, message: string) => void;
}

interface ParsedPackageManifest {
  readonly pkgRoot: string;
  readonly realPkgRoot: string;
  readonly packageName: string;
  readonly version: string;
  readonly pluginId: string;
  readonly displayName: string;
  readonly description: string;
  readonly category: string | null;
  readonly enginesWisp: string | null;
  readonly rawExports: unknown;
  readonly rawMain: unknown;
  readonly rawConfigSchema: unknown;
}

interface ParsedPackageMetadata {
  readonly pkgRoot: string;
  readonly realPkgRoot: string;
  readonly packageName: string;
  readonly version: string;
  readonly pluginId: string;
  readonly displayName: string;
  readonly description: string;
  readonly category: string | null;
  readonly enginesWisp: string | null;
  readonly entryPath: string | null;
  readonly configSchema: JsonSchema | null;
  readonly compiledSchema: CompiledSchema | null;
}

interface PluginRecord {
  entry: PluginEntryV2;
  meta: ParsedPackageMetadata | null;
  fiber: Fiber | null;
  state: PluginLoadState;
  errorCode: string | null;
  errorMessage: string | null;
  diagnostics: readonly SchemaDiagnostic[];
  /** 非致命告警（当前只有「启动期忽略的未知顶层配置键」）。 */
  warnings: readonly PluginConfigWarning[];
}

// ---------------------------------------------------------------------------
// Path, Package-Name, Schema & Redaction Utilities
// ---------------------------------------------------------------------------

const NPM_PACKAGE_NAME_RE =
  /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i;

const REGISTRY_SPEC_RE =
  /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(?:@[a-zA-Z0-9._^~>=<*+-]+)?$/i;

const HOST_PEER_PACKAGES = [
  '@deepseek-ai/cordis',
  '@wisp/plugin-api',
  '@wisp/play-api',
] as const;

const HOST_PEER_PACKAGE_SET = new Set<string>(HOST_PEER_PACKAGES);

const DEPENDENCY_RANGE_RE = /^[A-Za-z0-9._^~>=<*+\-\s|]+$/;

const hostRequire = createRequire(import.meta.url);

async function pathExistsLstat(targetPath: string): Promise<boolean> {
  try {
    await lstat(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function resolveHostPeerPackageRoot(pkgName: string): Promise<string | null> {
  // 1. Direct `<pkg>/package.json` resolution when package exports allow it.
  try {
    const pkgJsonPath = hostRequire.resolve(`${pkgName}/package.json`);
    return await realpath(dirname(pkgJsonPath));
  } catch {
    // Fall through to ESM resolution for strict `exports` packages without `./package.json`.
  }

  // 2. Resolve ESM entry via `import.meta.resolve` and walk upward to matching `package.json`.
  try {
    const entryUrl = import.meta.resolve(pkgName);
    let currentDir = dirname(fileURLToPath(entryUrl));
    for (let depth = 0; depth < 8; depth += 1) {
      const candidatePkgJson = join(currentDir, 'package.json');
      try {
        const parsed: unknown = JSON.parse(await readFile(candidatePkgJson, 'utf8'));
        if (isPlainObject(parsed) && parsed['name'] === pkgName) {
          return await realpath(currentDir);
        }
      } catch {
        /* keep walking up */
      }
      const parent = dirname(currentDir);
      if (parent === currentDir) break;
      currentDir = parent;
    }
  } catch {
    /* package unavailable in host */
  }

  return null;
}

function canonicalPathsEqual(a: string, b: string): boolean {
  if (process.platform === 'win32') {
    return a.toLowerCase() === b.toLowerCase();
  }
  return a === b;
}

/**
 * Ensure host-shared peer packages (`@deepseek-ai/cordis`, `@wisp/plugin-api`, `@wisp/play-api`)
 * are linked into `<pluginsDir>/node_modules/` so external plugins installed outside the kernel
 * repository resolve the exact same canonical host module instances.
 */
async function ensureHostPeerLinks(pluginsDir: string): Promise<void> {
  const nodeModulesDir = join(resolve(pluginsDir), 'node_modules');
  await mkdir(nodeModulesDir, { recursive: true });

  const linkType: 'junction' | 'dir' = process.platform === 'win32' ? 'junction' : 'dir';

  for (const pkgName of HOST_PEER_PACKAGES) {
    const linkPath = resolve(nodeModulesDir, ...pkgName.split('/'));
    if (!isPathInside(nodeModulesDir, linkPath)) continue;

    const realTarget = await resolveHostPeerPackageRoot(pkgName);
    if (realTarget === null) continue;

    if (await pathExistsLstat(linkPath)) {
      let currentReal: string | null = null;
      try {
        currentReal = await realpath(linkPath);
      } catch {
        currentReal = null;
      }
      if (currentReal !== null && canonicalPathsEqual(currentReal, realTarget)) {
        continue;
      }
      // Dangling, stale, or shadowed peer link -> replace with canonical host peer target.
      await rm(linkPath, { recursive: true, force: true });
    }

    await mkdir(dirname(linkPath), { recursive: true });
    try {
      await symlink(realTarget, linkPath, linkType);
    } catch (err: unknown) {
      if (errorCode(err) !== 'EEXIST') {
        throw err;
      }
    }
  }
}

const SCHEMA_ALLOWED_KEYWORDS = new Set([
  'type',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'enum',
  'const',
  'oneOf',
  'minLength',
  'maxLength',
  'minimum',
  'maximum',
  'minItems',
  'maxItems',
  'title',
  'description',
  'default',
  'writeOnly',
  'format',
]);

function isPathInside(rootDir: string, targetPath: string): boolean {
  const rel = relative(resolve(rootDir), resolve(targetPath));
  if (rel === '') return true;
  if (rel === '..' || rel.startsWith('..') && (rel[2] === '/' || rel[2] === '\\')) {
    return false;
  }
  return !isAbsolute(rel);
}

/**
 * Per-plugin persistent data directory name.
 *
 * Deliberately narrower than the package-name grammar: it is a single path
 * segment, so no separators, no `..`, no dot-only names.
 */
const PLUGIN_DATA_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

/**
 * Fold an arbitrary plugin id into a safe single path segment.
 *
 * Ids outside the safe grammar are escaped rather than rejected: a plugin that
 * loads fine must still get a storage root, otherwise its credentials would
 * have nowhere to live. The escaped form is deterministic so a reload maps back
 * to the same directory.
 *
 * Two collision sources are handled:
 *
 *   1. **Truncation.** Two long ids sharing their first 64 escaped characters
 *      would otherwise land in one directory and share one `ctx.pluginData`,
 *      quietly breaking the per-plugin isolation this mechanism exists for.
 *      A hash of the *original* id is appended whenever we had to truncate.
 *   2. **Case folding.** The default Windows and macOS filesystems are
 *      case-insensitive, so `Foo` and `foo` are distinct plugin ids but the same
 *      directory. Any id whose lowercase form differs from itself gets the same
 *      hash suffix, keeping the mapping single-valued on every platform.
 */
function safePluginDataDirName(pluginId: string): string {
  const hash = (): string => createHash('sha256').update(pluginId, 'utf8').digest('hex').slice(0, 8);

  if (PLUGIN_DATA_ID_RE.test(pluginId) && !pluginId.includes('..')) {
    // Still return the readable id for the overwhelmingly common case, but pin
    // it with a hash when case folding would collide.
    return pluginId.toLowerCase() === pluginId ? pluginId : `${pluginId}-${hash()}`;
  }
  const escaped = pluginId.replace(/[^a-zA-Z0-9._-]/g, (ch) => {
    const code = ch.codePointAt(0) ?? 0;
    return `_${code.toString(16)}_`;
  });
  const normalized = escaped.replace(/[.]+/g, '_');
  const trimmed = normalized.slice(0, 64);
  if (trimmed === '') return 'plugin';
  // Only pay for the suffix when it is actually needed: either the truncation
  // dropped characters, or case folding would merge two distinct ids.
  const needsHash = trimmed !== normalized || normalized.toLowerCase() !== normalized;
  return needsHash ? `x${trimmed}-${hash()}` : `x${trimmed}`;
}

/**
 * The pre-hardening directory name, kept **only** so an upgrade does not orphan
 * existing plugin data.
 *
 * Reproduces the exact old rule (escape → collapse dots → truncate → `x` prefix)
 * with no hash suffix. New plugins never use it; see `#ensurePluginDataDir` for
 * the one-way reuse rule.
 */
function legacyPluginDataDirName(pluginId: string): string {
  if (PLUGIN_DATA_ID_RE.test(pluginId) && !pluginId.includes('..')) {
    return pluginId;
  }
  const escaped = pluginId.replace(/[^a-zA-Z0-9._-]/g, (ch) => {
    const code = ch.codePointAt(0) ?? 0;
    return `_${code.toString(16)}_`;
  });
  const trimmed = escaped.replace(/[.]+/g, '_').slice(0, 64);
  return trimmed === '' ? 'plugin' : `x${trimmed}`;
}

function isFileSpec(spec: string): boolean {
  return spec.startsWith('file:');
}

function isSafePackageName(name: string): boolean {
  if (!NPM_PACKAGE_NAME_RE.test(name)) return false;
  const parts = name.split('/');
  for (const part of parts) {
    if (part === '' || part === '.' || part === '..') return false;
  }
  return true;
}

function resolveFileSpecPath(spec: string, baseDir: string): string {
  if (spec.startsWith('file://')) {
    try {
      return resolve(fileURLToPath(spec));
    } catch {
      throw new WispError('INVALID_PACKAGE_SPEC', '非法 file: URI 规格');
    }
  }
  const rawPath = spec.slice('file:'.length);
  if (rawPath.trim() === '' || /[\0\r\n]/.test(rawPath)) {
    throw new WispError('INVALID_PACKAGE_SPEC', '非法 file: 路径规格');
  }
  return isAbsolute(rawPath) ? resolve(rawPath) : resolve(baseDir, rawPath);
}

function displayPackageId(entry: PluginEntryV2, meta: ParsedPackageMetadata | null): string {
  if (meta !== null) return meta.packageName;
  if (!isFileSpec(entry.package) && isSafePackageName(entry.package)) {
    return entry.package;
  }
  // Never expose local filesystem directories in redacted views.
  const stripped = entry.package.replace(/^file:(\/\/)?/, '').replace(/[\\/]+$/, '');
  const base = basename(stripped);
  return base !== '' && base !== '.' && base !== '..' ? `local:${base}` : 'local:plugin';
}

/**
 * Strip local filesystem paths from an arbitrary message.
 *
 * Split out of {@link sanitizeErrorMessage} because the control plane also
 * surfaces third-party plugin messages (`provider.auth.*`, `provider.test`,
 * `provider.models.fetch`) and has no access to the loader's `knownPaths` /
 * `knownSecrets` sets. Those paths still must not reach the UI: a plugin error
 * carrying `C:\Users\alice\...` or `/home/alice/...` leaks the local layout.
 *
 * This is the path-free half of the sanitizer — it needs no per-plugin context,
 * so it can be called from anywhere a plugin-supplied string is about to be
 * returned to the desktop.
 */
/** 本文件内的脱敏占位符。刻意不含 `:`、`/` 与 `\`，后续正则不会二次匹配它。 */
const REDACTED = '<redacted-path>';
const REDACTED_URL_SUFFIX = '/<redacted-path>';
/**
 * 全角斜线：只用于把 `scheme://host` 里的 `//` 打散。
 *
 * 半角 `//` 会让同一段输出被后面的盘符臂当成 `x:` + `//...` 再吃一遍。
 * 换成全角后整段不再含 `://`，也不会被任何一条路径正则命中，人读起来仍然
 * 是「协议 + 主机」。
 */
const SCHEME_SLASHES = '：／／';

export function redactLocalPaths(rawMessage: string): string {
  // First line only: a stack trace's subsequent frames are all local paths.
  let msg = rawMessage.split(/\r?\n/)[0] ?? rawMessage;
  // URLs must be handled **before** the drive-letter arm: `https://x` looks
  // exactly like `s:` + `//x` to that regex, and eating the scheme leaves
  // `http<redacted-path>` — the endpoint is the single most useful thing in a
  // provider error, so losing it makes every failure undiagnosable.
  //
  // The replacement deliberately contains no `:` and no path separator, so the
  // later arms cannot match inside it. Keeping the origin (host) is safe:
  // `URL.origin` excludes userinfo, so `https://user:pass@h/p` yields
  // `https://h`. Path/query are masked because they can carry tenant ids or
  // tokens. `file:` URLs have origin `"null"`, so they are masked wholesale.
  msg = msg.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s'"`()\]\[{}<>,;]+/gi, (match) => {
    try {
      const url = new URL(match);
      if (url.protocol === 'file:') return REDACTED;
      if (url.username !== '' || url.password !== '') return REDACTED;
      // A bare origin (`https://api.example.com`) carries no secret and is
      // exactly what makes an error diagnosable, so it is returned as-is — but
      // it must still be shielded from the drive-letter arm. When the regex
      // stops before a trailing `/`, `pathname` is `/` and there is nothing to
      // mask yet the string still contains `://`; rewriting it with full-width
      // slashes keeps it intact through the remaining arms.
      const hasPath = url.pathname !== '/' && url.pathname !== '';
      if (!hasPath && url.search === '') {
        return `${url.protocol.slice(0, -1)}${SCHEME_SLASHES}${url.host}`;
      }
      // Keep the host (it identifies the endpoint) but break the scheme's `//`:
      // leaving `https://h/…` in place makes the drive-letter arm match `s:` +
      // `//h/` and rewrite everything to `http<redacted-path>`. Full-width
      // slashes keep the result readable (`https：／／api.example.com`) and
      // unspliceable by any of the path arms below.
      return `${url.protocol.slice(0, -1)}${SCHEME_SLASHES}${url.host}${REDACTED_URL_SUFFIX}`;
    } catch {
      return REDACTED;
    }
  });
  // Every terminator set below includes `[`, `]` and the backtick so a path
  // wrapped in `` `...` `` or `[...]` loses only its own bytes, not the bracket.
  // UNC shares (`\\server\share\x`) start with two backslashes, so the drive
  // pattern never matches them — this arm has to come first.
  msg = msg.replace(/\\\\[^\s'"`()\]\[{}<>,;]+/g, REDACTED);
  msg = msg.replace(/[A-Za-z]:[\\/][^\s'"`()\]\[{}<>,;]+/g, REDACTED);
  msg = msg.replace(
    /(^|[\s'":(\[])\/(?:tmp|var|private|home|Users|root|opt|etc|mnt|Volumes)\/[^\s'"`()\]\[{}<>,;]+/g,
    `$1${REDACTED}`,
  );
  if (msg.length > 500) {
    msg = `${msg.slice(0, 497)}...`;
  }
  return msg;
}

function sanitizeErrorMessage(
  rawMessage: string,
  knownPaths: readonly string[],
  knownSecrets: readonly string[] = [],
): string {
  // Take first line to avoid leaking full stack traces with local paths.
  let msg = rawMessage.split(/\r?\n/)[0] ?? rawMessage;

  for (const secret of knownSecrets) {
    if (secret !== '') {
      msg = msg.split(secret).join('***');
    }
  }

  for (const p of knownPaths) {
    if (p === '') continue;
    const norm = resolve(p);
    const variants = new Set<string>([
      p,
      norm,
      norm.replace(/\\/g, '/'),
      norm.replace(/\//g, '\\'),
    ]);
    try {
      variants.add(pathToFileURL(norm).href);
    } catch {
      /* ignore */
    }
    for (const v of variants) {
      if (v !== '') {
        msg = msg.split(v).join('<redacted-path>');
      }
    }
  }

  // Strip any remaining file:// URIs, Windows drive paths, or Unix absolute system/tmp paths.
  msg = msg.replace(/file:\/\/[^\s'")\]}>,]+/gi, '<redacted-path>');
  msg = msg.replace(/[A-Za-z]:[\\/][^\s'")\]}>,;]+/g, '<redacted-path>');
  msg = msg.replace(
    /(^|[\s'":(\[])\/(?:tmp|var|private|home|Users|root|opt|etc|mnt|Volumes)\/[^\s'")\]}>,;]+/g,
    '$1<redacted-path>',
  );

  if (msg.length > 500) {
    msg = `${msg.slice(0, 497)}...`;
  }
  return msg;
}

function cloneJson(value: Json): Json {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(cloneJson);
  const out: Record<string, Json> = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = cloneJson(v);
  }
  return out;
}

/** Deep-sanitize a compiled JSON Schema into a plain, path-free, secret-free view. */
function sanitizeSchemaNode(node: Json): Json {
  if (node === null || typeof node !== 'object' || Array.isArray(node)) {
    return cloneJson(node);
  }
  const src = node as Record<string, Json>;
  const out: Record<string, Json> = {};
  const isWriteOnly = src['writeOnly'] === true;

  for (const [key, val] of Object.entries(src)) {
    if (!SCHEMA_ALLOWED_KEYWORDS.has(key)) continue;
    if (isWriteOnly && key === 'default') continue;
    if (key === 'format' && val !== 'acp-profile') continue;

    if (key === 'properties' && val !== null && typeof val === 'object' && !Array.isArray(val)) {
      const propsOut: Record<string, Json> = {};
      for (const [pk, pv] of Object.entries(val as Record<string, Json>)) {
        propsOut[pk] = sanitizeSchemaNode(pv);
      }
      out[key] = propsOut;
    } else if (key === 'items') {
      out[key] = sanitizeSchemaNode(val);
    } else if (key === 'additionalProperties' && typeof val !== 'boolean') {
      out[key] = sanitizeSchemaNode(val);
    } else if (key === 'oneOf' && Array.isArray(val)) {
      out[key] = val.map((branch) => sanitizeSchemaNode(branch));
    } else {
      out[key] = cloneJson(val);
    }
  }
  return out;
}

function sanitizeConfigSchema(schema: JsonSchema | null): JsonSchema | null {
  if (schema === null) return null;
  return sanitizeSchemaNode(schema) as JsonSchema;
}

function extractSecretRefObject(value: Json): string | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  const keys = Object.keys(value);
  if (keys.length !== 1 || keys[0] !== '$secretRef') return null;
  const ref = (value as Record<string, Json>)['$secretRef'];
  if (typeof ref !== 'string' || ref.trim() === '') return null;
  return ref;
}

function asSchemaObj(node: Json | null | undefined): Record<string, Json> | null {
  if (node !== null && node !== undefined && typeof node === 'object' && !Array.isArray(node)) {
    return node as Record<string, Json>;
  }
  return null;
}

function jsonEqual(a: Json, b: Json): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  if (typeof a !== typeof b) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    return a.every((item, i) => jsonEqual(item, b[i]!));
  }
  if (typeof a === 'object' && typeof b === 'object') {
    const ao = a as Record<string, Json>;
    const bo = b as Record<string, Json>;
    const ak = Object.keys(ao);
    const bk = Object.keys(bo);
    if (ak.length !== bk.length) return false;
    return ak.every(
      (k) =>
        Object.prototype.hasOwnProperty.call(bo, k) &&
        jsonEqual(ao[k]!, bo[k]!),
    );
  }
  return false;
}

function schemaTypeMatches(typeSpec: Json, value: Json): boolean {
  const types = Array.isArray(typeSpec) ? typeSpec : [typeSpec];
  for (const t of types) {
    switch (t) {
      case 'null':
        if (value === null) return true;
        break;
      case 'boolean':
        if (typeof value === 'boolean') return true;
        break;
      case 'number':
        if (typeof value === 'number' && Number.isFinite(value)) return true;
        break;
      case 'integer':
        if (typeof value === 'number' && Number.isSafeInteger(value)) return true;
        break;
      case 'string':
        if (typeof value === 'string') return true;
        break;
      case 'array':
        if (Array.isArray(value)) return true;
        break;
      case 'object':
        if (value !== null && typeof value === 'object' && !Array.isArray(value)) return true;
        break;
      default:
        break;
    }
  }
  return false;
}

interface OneOfBranchMatch {
  readonly compatible: boolean;
  readonly missingRequired: number;
  readonly extraKeys: number;
}

function evaluateOneOfBranch(branch: Record<string, Json>, value: Json): OneOfBranchMatch {
  const isRef = extractSecretRefObject(value) !== null;
  const isMaskedOrRef = isRef || value === REDACTED_SECRET_MASK;

  if (!(branch['writeOnly'] === true && isRef)) {
    const typeSpec = branch['type'];
    if (typeSpec !== undefined && !schemaTypeMatches(typeSpec, value)) {
      return { compatible: false, missingRequired: 0, extraKeys: 0 };
    }
  }

  if (!(branch['writeOnly'] === true && isMaskedOrRef)) {
    if ('const' in branch && !jsonEqual(value, branch['const']!)) {
      return { compatible: false, missingRequired: 0, extraKeys: 0 };
    }
    const enumArr = branch['enum'];
    if (Array.isArray(enumArr) && !enumArr.some((item) => jsonEqual(value, item))) {
      return { compatible: false, missingRequired: 0, extraKeys: 0 };
    }
  }

  let missingRequired = 0;
  let extraKeys = 0;

  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const rec = value as Record<string, Json>;
    const props = asSchemaObj(branch['properties']);
    if (props !== null) {
      for (const [pk, rawPropSchema] of Object.entries(props)) {
        if (!Object.prototype.hasOwnProperty.call(rec, pk)) continue;
        const propSchema = asSchemaObj(rawPropSchema);
        if (propSchema === null) continue;
        const pv = rec[pk]!;
        const propIsRef = extractSecretRefObject(pv) !== null;
        const propMaskedOrRef = propIsRef || pv === REDACTED_SECRET_MASK;
        if (propSchema['writeOnly'] === true && propMaskedOrRef) continue;
        if ('const' in propSchema && !jsonEqual(pv, propSchema['const']!)) {
          return { compatible: false, missingRequired: 0, extraKeys: 0 };
        }
        const propEnum = propSchema['enum'];
        if (Array.isArray(propEnum) && !propEnum.some((item) => jsonEqual(pv, item))) {
          return { compatible: false, missingRequired: 0, extraKeys: 0 };
        }
        if (propSchema['type'] !== undefined && !schemaTypeMatches(propSchema['type'], pv)) {
          return { compatible: false, missingRequired: 0, extraKeys: 0 };
        }
      }
    }

    const req = branch['required'];
    if (Array.isArray(req)) {
      for (const rk of req) {
        if (typeof rk === 'string' && !Object.prototype.hasOwnProperty.call(rec, rk)) {
          missingRequired += 1;
        }
      }
    }

    if (branch['additionalProperties'] === false) {
      for (const k of Object.keys(rec)) {
        if (props === null || !Object.prototype.hasOwnProperty.call(props, k)) {
          extraKeys += 1;
        }
      }
    }
  }

  return { compatible: true, missingRequired, extraKeys };
}

/**
 * Recursively expand `oneOf` branches applicable to `value`.
 *
 * - `conservativeRedaction = true`: keeps ALL compatible branches (and falls back
 *   to type-compatible or all branches when none match) so redaction fails closed
 *   even on incomplete or malformed configs.
 * - `conservativeRedaction = false`: prefers branches with fewest missing `required`
 *   keys and fewest unexpected keys so shape-differentiated `oneOf` variants resolve
 *   and persist secrets accurately.
 */
function expandOneOfSchemas(
  initial: readonly Record<string, Json>[],
  value: Json,
  conservativeRedaction: boolean,
): Record<string, Json>[] {
  const out: Record<string, Json>[] = [];
  const seen = new Set<Record<string, Json>>();
  const queue: Record<string, Json>[] = [...initial];

  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (seen.has(cur)) continue;
    seen.add(cur);
    out.push(cur);

    const rawBranches = cur['oneOf'];
    if (!Array.isArray(rawBranches) || rawBranches.length === 0) continue;

    const branches: Record<string, Json>[] = [];
    for (const rawBranch of rawBranches) {
      const b = asSchemaObj(rawBranch);
      if (b !== null) branches.push(b);
    }
    if (branches.length === 0) continue;

    const evaluated = branches.map((branch) => ({
      branch,
      match: evaluateOneOfBranch(branch, value),
    }));
    const compatible = evaluated.filter((e) => e.match.compatible);

    let picked: Record<string, Json>[];
    if (compatible.length > 0) {
      if (
        !conservativeRedaction &&
        compatible.length > 1 &&
        value !== null &&
        typeof value === 'object' &&
        !Array.isArray(value)
      ) {
        let bestMissing = Number.POSITIVE_INFINITY;
        let bestExtra = Number.POSITIVE_INFINITY;
        for (const item of compatible) {
          if (
            item.match.missingRequired < bestMissing ||
            (item.match.missingRequired === bestMissing && item.match.extraKeys < bestExtra)
          ) {
            bestMissing = item.match.missingRequired;
            bestExtra = item.match.extraKeys;
          }
        }
        picked = compatible
          .filter(
            (item) =>
              item.match.missingRequired === bestMissing && item.match.extraKeys === bestExtra,
          )
          .map((item) => item.branch);
      } else {
        picked = compatible.map((item) => item.branch);
      }
    } else if (conservativeRedaction) {
      const isRef = extractSecretRefObject(value) !== null;
      const typeCompat = branches.filter(
        (b) =>
          b['type'] === undefined ||
          schemaTypeMatches(b['type'], value) ||
          (b['writeOnly'] === true && isRef),
      );
      picked = typeCompat.length > 0 ? typeCompat : branches;
    } else {
      picked = [];
    }

    for (const b of picked) {
      if (!seen.has(b)) queue.push(b);
    }
  }

  return out;
}

function collectItemSubSchemas(candidates: readonly Record<string, Json>[]): Record<string, Json>[] {
  const out: Record<string, Json>[] = [];
  for (const cand of candidates) {
    const itemSchema = asSchemaObj(cand['items']);
    if (itemSchema !== null) out.push(itemSchema);
  }
  return out;
}

function collectPropertySubSchemas(
  candidates: readonly Record<string, Json>[],
  key: string,
): Record<string, Json>[] {
  const out: Record<string, Json>[] = [];
  for (const cand of candidates) {
    const props = asSchemaObj(cand['properties']);
    if (props !== null && Object.prototype.hasOwnProperty.call(props, key)) {
      const propSchema = asSchemaObj(props[key]);
      if (propSchema !== null) out.push(propSchema);
      continue;
    }
    const ap = cand['additionalProperties'];
    if (ap !== undefined && typeof ap !== 'boolean') {
      const apSchema = asSchemaObj(ap);
      if (apSchema !== null) out.push(apSchema);
    }
  }
  return out;
}

function redactConfigValueWithSchemas(
  value: Json,
  schemas: readonly Record<string, Json>[],
): Json {
  const candidates = expandOneOfSchemas(schemas, value, true);

  if (candidates.some((s) => s['writeOnly'] === true)) {
    return value === null ? null : REDACTED_SECRET_MASK;
  }

  // Always mask `{ $secretRef: ... }` even when schema is unavailable.
  if (extractSecretRefObject(value) !== null) {
    return REDACTED_SECRET_MASK;
  }

  if (Array.isArray(value)) {
    const itemSchemas = collectItemSubSchemas(candidates);
    return value.map((item) => redactConfigValueWithSchemas(item, itemSchemas));
  }

  if (value !== null && typeof value === 'object') {
    const out: Record<string, Json> = {};
    for (const [k, v] of Object.entries(value as Record<string, Json>)) {
      const subSchemas = collectPropertySubSchemas(candidates, k);
      out[k] = redactConfigValueWithSchemas(v, subSchemas);
    }
    return out;
  }

  return value;
}

function redactConfigValue(value: Json, schemaNode: Json | null): Json {
  const rootSchema = asSchemaObj(schemaNode);
  return redactConfigValueWithSchemas(value, rootSchema === null ? [] : [rootSchema]);
}

function escapePointer(segment: string): string {
  return segment.replace(/~/g, '~0').replace(/\//g, '~1');
}

interface SecretResolutionResult {
  readonly resolvedConfig: Record<string, Json>;
  readonly resolvedSecrets: readonly string[];
  readonly diagnostics: readonly SchemaDiagnostic[];
}

/**
 * Walk `config` alongside `schema` (including recursive `oneOf` branches),
 * resolving all `writeOnly: true` fields through `secrets.resolve(pluginId, ref)`
 * without mutating the stored config.
 */
async function resolveConfigSecrets(
  config: Readonly<Record<string, Json>>,
  schema: JsonSchema | null,
  pluginId: string,
  secrets: SecretsService,
): Promise<SecretResolutionResult> {
  const diagnostics: SchemaDiagnostic[] = [];
  const resolvedSecrets: string[] = [];

  async function walk(
    value: Json,
    schemas: readonly Record<string, Json>[],
    pointer: string,
  ): Promise<Json> {
    const candidates = expandOneOfSchemas(schemas, value, false);

    if (candidates.some((s) => s['writeOnly'] === true)) {
      const objRef = extractSecretRefObject(value);
      if (objRef !== null) {
        const resolved = await secrets.resolve(pluginId, objRef);
        if (resolved === null) {
          diagnostics.push({
            path: pointer || '/',
            message: '无法解析 writeOnly 字段的密钥引用',
          });
          return value;
        }
        resolvedSecrets.push(resolved);
        return resolved;
      }

      if (typeof value === 'string') {
        const resolved = await secrets.resolve(pluginId, value);
        if (resolved !== null) {
          resolvedSecrets.push(resolved);
          return resolved;
        }
        diagnostics.push({
          path: pointer || '/',
          message: 'writeOnly 字段必须是已配置且可解析的密钥引用',
        });
        return value;
      }

      // Let subsequent schema validation report type mismatch (or allow null if nullable).
      return value;
    }

    if (Array.isArray(value)) {
      const itemSchemas = collectItemSubSchemas(candidates);
      const out: Json[] = [];
      for (let i = 0; i < value.length; i += 1) {
        out.push(await walk(value[i]!, itemSchemas, `${pointer}/${i}`));
      }
      return out;
    }

    if (value !== null && typeof value === 'object') {
      const out: Record<string, Json> = {};
      for (const [k, v] of Object.entries(value as Record<string, Json>)) {
        const subSchemas = collectPropertySubSchemas(candidates, k);
        out[k] = await walk(v, subSchemas, `${pointer}/${escapePointer(k)}`);
      }
      return out;
    }

    return value;
  }

  const rootSchema = asSchemaObj(schema);
  const resolved = (await walk(
    config as Record<string, Json>,
    rootSchema === null ? [] : [rootSchema],
    '',
  )) as Record<string, Json>;
  return { resolvedConfig: resolved, resolvedSecrets, diagnostics };
}

/** Marker for a new plaintext secret deferred until schema validation succeeds. */
class PendingSecretWrite {
  readonly plaintext: string;
  constructor(plaintext: string) {
    this.plaintext = plaintext;
  }
}

/**
 * 根 Schema 是否用 `properties` **封闭**了配置形状。
 *
 * 实现已收敛到 `@wisp/plugin-api` 的 `closedRootProperties` —— 插件配置与
 * 实体级配置必须用**同一份**判定，否则两条链路迟早漂移（上一轮评审已经抓到过
 * 「修了插件这条、漏了实体配置那条」）。这里只做一层薄包装，保持本文件内的
 * 命名与调用点不变。
 */
function rootSchemaIsClosed(
  root: Record<string, Json>,
): { readonly ok: true; readonly declared: Set<string> } | { readonly ok: false } {
  const shape = closedRootProperties(root);
  if (!shape.closed) return { ok: false };
  return { ok: true, declared: new Set(shape.declared) };
}

/**
 * 启动加载期「读宽」：剥离根层未声明的配置键（write-strict / read-lenient）。
 *
 * ## 为什么需要它
 *
 * 启动路径复用写入路径的严格 `validateValue`，会让**存量**配置里一个已废弃的
 * 顶层键把整个插件判成 `invalid-config` 停摆。插件删字段、用户回滚版本，都会踩到。
 * 用户原话：「内核启动是否检查过于严格了？」
 *
 * ## 为什么是「剥离后校验」而不是「过滤诊断」
 *
 * `SchemaDiagnostic` 只有 `{ path, message }`，没有 `code`。靠
 * `message === '不允许的额外字段'` 做字符串比对，任何一次文案调整都会让它静默失效。
 * 剥离之后仍走原来的 `validateValue`，留下的诊断天然只剩真实致命错误。
 *
 * ## 剥离范围（有意收窄）
 *
 * **只剥根层第一层**，且只剥 `rootSchemaIsClosed` 判定为封闭的那些插件的
 * 未声明键。`properties` 内部的对象仍由 `validateValue` 严格校验——
 * 子层未知键照旧拒载，宽容不会顺着嵌套一路传染。
 */
function stripUnknownRootKeys(
  config: Readonly<Record<string, Json>>,
  schema: JsonSchema | null,
): { readonly config: Record<string, Json>; readonly strippedKeys: readonly string[] } {
  const root = asSchemaObj(schema);
  if (root === null) return { config: { ...config }, strippedKeys: [] };

  const closed = rootSchemaIsClosed(root);
  if (!closed.ok) return { config: { ...config }, strippedKeys: [] };

  const next: Record<string, Json> = {};
  const strippedKeys: string[] = [];
  for (const [key, value] of Object.entries(config)) {
    if (closed.declared.has(key)) next[key] = value;
    else strippedKeys.push(key);
  }
  return { config: next, strippedKeys };
}

/**
 * 写入期「写严」的补强：拒绝根 Schema 未声明的配置键。
 *
 * 为什么单独写：`validateValue` 只在 `additionalProperties: false` 时拦未知字段，
 * 而绝大多数插件没声明它。于是「写入未知字段」在那些插件上会被**静默接受**，
 * 拼错字段名的值就这么存进 `plugins.json`，再也不生效——用户看到的是
 * 「我明明配了却没用」。
 *
 * 与启动侧共用 `rootSchemaIsClosed`：只有「作者用 properties 明确列出字段、
 * 且没开放自由字典」时才收紧。显式 `additionalProperties: true` / 子 schema
 * 的插件（自由字典）本来就不该被这个规则约束。
 */
function findUndeclaredRootKeys(
  config: Readonly<Record<string, Json>>,
  schema: JsonSchema | null,
): readonly string[] {
  const root = asSchemaObj(schema);
  if (root === null) return [];

  const closed = rootSchemaIsClosed(root);
  if (!closed.ok) return [];

  return Object.keys(config).filter((key) => !closed.declared.has(key));
}

type StorableDraft =
  | Json
  | PendingSecretWrite
  | StorableDraft[]
  | { [key: string]: StorableDraft };

interface ConfigPersistencePlan {
  readonly validationConfig: Record<string, Json>;
  readonly storableDraft: Record<string, StorableDraft>;
  readonly diagnostics: readonly SchemaDiagnostic[];
}

/**
 * Phase A of `configure()`: build an in-memory `validationConfig` and a deferred
 * `storableDraft` WITHOUT performing any writes to `SecretStore`.
 *
 *   - Supports recursive `oneOf` schema branches.
 *   - Removes any `value.startsWith('secret:')` bypass: raw strings for `writeOnly`
 *     fields are ALWAYS scheduled for `persistSecret` when wired; otherwise accepted
 *     ONLY if `secrets.has(pluginId, value)` is true.
 *   - Resolves `REDACTED_SECRET_MASK` (via `previousConfig`) and `{ $secretRef }`
 *     into `validationConfig` so schema validation runs against real values BEFORE
 *     any secret is persisted.
 */
async function planConfigPersistence(
  nextConfig: Readonly<Record<string, Json>>,
  previousConfig: Readonly<Record<string, Json>>,
  schema: JsonSchema | null,
  pluginId: string,
  secrets: SecretsService,
  hasPersistSecret: boolean,
): Promise<ConfigPersistencePlan> {
  const diagnostics: SchemaDiagnostic[] = [];

  async function walk(
    value: Json,
    prevValue: Json | undefined,
    schemas: readonly Record<string, Json>[],
    pointer: string,
  ): Promise<{ readonly validation: Json; readonly draft: StorableDraft }> {
    const candidates = expandOneOfSchemas(schemas, value, false);

    if (candidates.some((s) => s['writeOnly'] === true)) {
      if (value === REDACTED_SECRET_MASK && prevValue !== undefined) {
        const preserved = cloneJson(prevValue);
        if (prevValue === null) {
          return { validation: null, draft: null };
        }
        const prevObjRef = extractSecretRefObject(prevValue);
        const prevRef = prevObjRef ?? (typeof prevValue === 'string' ? prevValue : null);
        if (prevRef !== null) {
          const resolved = await secrets.resolve(pluginId, prevRef);
          if (resolved === null) {
            diagnostics.push({
              path: pointer || '/',
              message: '无法解析 writeOnly 字段的既有密钥引用',
            });
            return { validation: preserved, draft: preserved };
          }
          return { validation: resolved, draft: preserved };
        }
        return { validation: preserved, draft: preserved };
      }

      const objRef = extractSecretRefObject(value);
      if (objRef !== null) {
        const refObj: Json = { $secretRef: objRef };
        const resolved = await secrets.resolve(pluginId, objRef);
        if (resolved === null) {
          diagnostics.push({
            path: pointer || '/',
            message: '无法解析 writeOnly 字段的密钥引用',
          });
          return { validation: refObj, draft: refObj };
        }
        return { validation: resolved, draft: refObj };
      }

      if (typeof value === 'string') {
        if (hasPersistSecret) {
          // Keep plaintext in memory for schema validation; persist ONLY after validation passes.
          return {
            validation: value,
            draft: new PendingSecretWrite(value),
          };
        }
        if (await secrets.has(pluginId, value)) {
          const resolved = await secrets.resolve(pluginId, value);
          if (resolved === null) {
            diagnostics.push({
              path: pointer || '/',
              message: '无法解析 writeOnly 字段的密钥引用',
            });
            return { validation: value, draft: value };
          }
          return { validation: resolved, draft: value };
        }
        throw new WispError(
          'INVALID_PARAMS',
          `${pointer || '/'} 为 writeOnly 密钥字段，禁止直接传入明文，请使用 { "$secretRef": "..." }`,
          { path: pointer || '/' },
        );
      }

      const cloned = cloneJson(value);
      return { validation: cloned, draft: cloned };
    }

    // R2-F1: Non-writeOnly fields (including additionalProperties & schemaless plugins)
    // MUST NEVER accept `{ $secretRef }` references.
    if (extractSecretRefObject(value) !== null) {
      diagnostics.push({
        path: pointer || '/',
        message: '非 writeOnly 字段禁止包含 $secretRef 引用',
      });
      const cloned = cloneJson(value);
      return { validation: cloned, draft: cloned };
    }

    if (Array.isArray(value)) {
      const itemSchemas = collectItemSubSchemas(candidates);
      const prevArr = Array.isArray(prevValue) ? prevValue : undefined;
      const valOut: Json[] = [];
      const draftOut: StorableDraft[] = [];
      for (let i = 0; i < value.length; i += 1) {
        const res = await walk(value[i]!, prevArr?.[i], itemSchemas, `${pointer}/${i}`);
        valOut.push(res.validation);
        draftOut.push(res.draft);
      }
      return { validation: valOut, draft: draftOut };
    }

    if (value !== null && typeof value === 'object') {
      const prevObj =
        prevValue !== null && typeof prevValue === 'object' && !Array.isArray(prevValue)
          ? (prevValue as Record<string, Json>)
          : undefined;

      const valOut: Record<string, Json> = {};
      const draftOut: Record<string, StorableDraft> = {};
      for (const [k, v] of Object.entries(value as Record<string, Json>)) {
        const subSchemas = collectPropertySubSchemas(candidates, k);
        const res = await walk(v, prevObj?.[k], subSchemas, `${pointer}/${escapePointer(k)}`);
        valOut[k] = res.validation;
        draftOut[k] = res.draft;
      }
      return { validation: valOut, draft: draftOut };
    }

    return { validation: value, draft: value };
  }

  const rootSchema = asSchemaObj(schema);
  const res = await walk(
    nextConfig as Record<string, Json>,
    previousConfig as Record<string, Json>,
    rootSchema === null ? [] : [rootSchema],
    '',
  );

  return {
    validationConfig: res.validation as Record<string, Json>,
    storableDraft: res.draft as Record<string, StorableDraft>,
    diagnostics,
  };
}

/**
 * Phase B of `configure()`: commit deferred plaintext secrets via `persistSecret`
 * after schema validation has succeeded, returning the pure JSON config to save.
 */
async function materializeStorableConfig(
  draft: StorableDraft,
  pluginId: string,
  persistSecret: ((namespace: string, plaintext: string) => Promise<string>) | undefined,
): Promise<Json> {
  if (draft instanceof PendingSecretWrite) {
    if (persistSecret === undefined) {
      throw new WispError('INVALID_PARAMS', '未配置密钥持久化钩子，禁止保存明文 writeOnly 字段');
    }
    const newRef = await persistSecret(pluginId, draft.plaintext);
    return { $secretRef: newRef };
  }
  if (draft === null || typeof draft !== 'object') {
    return draft;
  }
  if (Array.isArray(draft)) {
    const out: Json[] = [];
    for (const item of draft) {
      out.push(await materializeStorableConfig(item, pluginId, persistSecret));
    }
    return out;
  }
  const out: Record<string, Json> = {};
  for (const [k, v] of Object.entries(draft)) {
    out[k] = await materializeStorableConfig(v, pluginId, persistSecret);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Package.json & Cordis Plugin Shape Resolution
// ---------------------------------------------------------------------------

function resolveExportsTarget(exportsField: unknown): string | null {
  if (typeof exportsField === 'string') return exportsField;
  if (!isPlainObject(exportsField)) return null;

  if ('.' in exportsField) {
    return resolveExportsTarget(exportsField['.']);
  }
  for (const cond of ['import', 'node', 'default']) {
    if (cond in exportsField) {
      const target = resolveExportsTarget(exportsField[cond]);
      if (target !== null) return target;
    }
  }
  return null;
}

function isValidCordisPlugin(candidate: unknown): candidate is CordisPlugin {
  if (typeof candidate === 'function') return true;
  if (
    typeof candidate === 'object' &&
    candidate !== null &&
    typeof (candidate as Record<string, unknown>)['apply'] === 'function'
  ) {
    return true;
  }
  return false;
}

function extractCordisPlugin(mod: Record<string, unknown>): CordisPlugin | null {
  if ('default' in mod && mod['default'] !== undefined) {
    return isValidCordisPlugin(mod['default']) ? mod['default'] : null;
  }
  if (isValidCordisPlugin(mod)) {
    return mod;
  }
  return null;
}

async function resolvePackageRoot(dataDir: string, pkgSpec: string): Promise<string> {
  const pluginsDir = join(resolve(dataDir), 'plugins');
  if (isFileSpec(pkgSpec)) {
    return resolveFileSpecPath(pkgSpec, pluginsDir);
  }
  if (!isSafePackageName(pkgSpec)) {
    throw new WispError('INVALID_PACKAGE_SPEC', `非法插件包名：${pkgSpec}`);
  }
  const nodeModulesDir = join(pluginsDir, 'node_modules');
  const pkgRoot = resolve(nodeModulesDir, ...pkgSpec.split('/'));
  if (!isPathInside(nodeModulesDir, pkgRoot)) {
    throw new WispError('INVALID_PACKAGE_SPEC', `插件包名路径越界：${pkgSpec}`);
  }
  return pkgRoot;
}

async function readPackageManifest(
  dataDir: string,
  pkgSpec: string,
): Promise<ParsedPackageManifest> {
  const pkgRoot = await resolvePackageRoot(dataDir, pkgSpec);
  let realPkgRoot: string;
  try {
    const info = await stat(pkgRoot);
    if (!info.isDirectory()) {
      throw new WispError('PLUGIN_NOT_INSTALLED', '插件包目录不存在');
    }
    realPkgRoot = await realpath(pkgRoot);
  } catch (err: unknown) {
    if (err instanceof WispError) throw err;
    throw new WispError('PLUGIN_NOT_INSTALLED', '插件包未安装或目录不可访问');
  }

  const pkgJsonPath = join(realPkgRoot, 'package.json');
  let rawPkgJson: unknown;
  try {
    const text = await readFile(pkgJsonPath, 'utf8');
    rawPkgJson = JSON.parse(text);
  } catch {
    throw new WispError('INVALID_PACKAGE_JSON', '无法读取或解析插件 package.json');
  }

  if (!isPlainObject(rawPkgJson)) {
    throw new WispError('INVALID_PACKAGE_JSON', '插件 package.json 顶层必须是对象');
  }

  const packageName = rawPkgJson['name'];
  if (typeof packageName !== 'string' || !isSafePackageName(packageName)) {
    throw new WispError('INVALID_PACKAGE_JSON', '插件 package.json 缺少合法 name 字段');
  }

  const rawVersion = rawPkgJson['version'];
  const version =
    rawVersion === undefined
      ? '0.0.0'
      : typeof rawVersion === 'string' && rawVersion.trim() !== ''
        ? rawVersion.trim()
        : null;
  if (version === null) {
    throw new WispError('INVALID_PACKAGE_JSON', '插件 package.json 的 version 字段非法');
  }

  const rawEngines = rawPkgJson['engines'];
  let enginesWisp: string | null = null;
  if (rawEngines !== undefined) {
    if (!isPlainObject(rawEngines)) {
      throw new WispError('INVALID_PACKAGE_JSON', '插件 package.json 的 engines 必须是对象');
    }
    if (rawEngines['wisp'] !== undefined) {
      if (typeof rawEngines['wisp'] !== 'string' || rawEngines['wisp'].trim() === '') {
        throw new WispError('INVALID_PACKAGE_JSON', '插件 engines.wisp 必须是非空字符串');
      }
      enginesWisp = rawEngines['wisp'].trim();
    }
  }

  const rawWisp = rawPkgJson['wisp'];
  if (rawWisp !== undefined && !isPlainObject(rawWisp)) {
    throw new WispError('INVALID_PACKAGE_JSON', '插件 package.json 的 wisp 字段必须是对象');
  }
  const wispMeta = isPlainObject(rawWisp) ? rawWisp : {};

  const pluginIdRaw = wispMeta['pluginId'] ?? wispMeta['id'];
  const pluginId =
    typeof pluginIdRaw === 'string' && pluginIdRaw.trim() !== ''
      ? pluginIdRaw.trim()
      : packageName;

  const displayNameRaw = wispMeta['displayName'];
  const displayName =
    typeof displayNameRaw === 'string' && displayNameRaw.trim() !== ''
      ? displayNameRaw.trim()
      : packageName;

  const descRaw = wispMeta['description'] ?? rawPkgJson['description'];
  const description = typeof descRaw === 'string' ? descRaw : '';

  const categoryRaw = wispMeta['category'];
  const category =
    typeof categoryRaw === 'string' && categoryRaw.trim() !== ''
      ? categoryRaw.trim()
      : null;

  return {
    pkgRoot,
    realPkgRoot,
    packageName,
    version,
    pluginId,
    displayName,
    description,
    category,
    enginesWisp,
    rawExports: rawPkgJson['exports'],
    rawMain: rawPkgJson['main'],
    rawConfigSchema: wispMeta['configSchema'],
  };
}

function manifestToBaseMetadata(manifest: ParsedPackageManifest): ParsedPackageMetadata {
  return {
    pkgRoot: manifest.pkgRoot,
    realPkgRoot: manifest.realPkgRoot,
    packageName: manifest.packageName,
    version: manifest.version,
    pluginId: manifest.pluginId,
    displayName: manifest.displayName,
    description: manifest.description,
    category: manifest.category,
    enginesWisp: manifest.enginesWisp,
    entryPath: null,
    configSchema: null,
    compiledSchema: null,
  };
}

async function resolvePackageEntry(manifest: ParsedPackageManifest): Promise<string> {
  const exportsTarget = resolveExportsTarget(manifest.rawExports);
  const mainField = manifest.rawMain;
  const entryRel =
    exportsTarget ??
    (typeof mainField === 'string' && mainField.trim() !== '' ? mainField.trim() : 'index.js');

  if (isAbsolute(entryRel) || /[\0\r\n]/.test(entryRel)) {
    throw new WispError('INVALID_PLUGIN_ENTRY', '插件入口路径必须为包内相对路径');
  }

  const candidateEntry = resolve(manifest.realPkgRoot, entryRel);
  if (!isPathInside(manifest.realPkgRoot, candidateEntry)) {
    throw new WispError('INVALID_PLUGIN_ENTRY', '插件入口路径越出包根目录');
  }

  let realEntryPath: string;
  try {
    const entryStat = await stat(candidateEntry);
    if (!entryStat.isFile()) {
      throw new WispError('INVALID_PLUGIN_ENTRY', '插件入口文件不存在');
    }
    realEntryPath = await realpath(candidateEntry);
  } catch (err: unknown) {
    if (err instanceof WispError) throw err;
    throw new WispError('INVALID_PLUGIN_ENTRY', '插件入口文件不存在或不可读');
  }

  if (!isPathInside(manifest.realPkgRoot, realEntryPath)) {
    throw new WispError('INVALID_PLUGIN_ENTRY', '插件入口符号链接越出包根目录');
  }

  return realEntryPath;
}

async function loadPackageConfigSchema(
  manifest: ParsedPackageManifest,
): Promise<{ readonly configSchema: JsonSchema | null; readonly compiledSchema: CompiledSchema | null }> {
  const rawSchemaSpec = manifest.rawConfigSchema;
  if (rawSchemaSpec === undefined) {
    return { configSchema: null, compiledSchema: null };
  }

  let configSchema: JsonSchema;
  if (typeof rawSchemaSpec === 'string') {
    if (
      rawSchemaSpec.trim() === '' ||
      isAbsolute(rawSchemaSpec) ||
      /[\0\r\n]/.test(rawSchemaSpec)
    ) {
      throw new WispError('INVALID_CONFIG_SCHEMA', 'wisp.configSchema 路径非法');
    }
    const schemaCandidate = resolve(manifest.realPkgRoot, rawSchemaSpec);
    if (!isPathInside(manifest.realPkgRoot, schemaCandidate)) {
      throw new WispError('INVALID_CONFIG_SCHEMA', 'wisp.configSchema 路径越出包根目录');
    }
    let realSchemaPath: string;
    try {
      realSchemaPath = await realpath(schemaCandidate);
    } catch {
      throw new WispError('INVALID_CONFIG_SCHEMA', 'wisp.configSchema 文件不存在');
    }
    if (!isPathInside(manifest.realPkgRoot, realSchemaPath)) {
      throw new WispError('INVALID_CONFIG_SCHEMA', 'wisp.configSchema 符号链接越出包根目录');
    }
    let parsedSchema: unknown;
    try {
      parsedSchema = JSON.parse(await readFile(realSchemaPath, 'utf8'));
    } catch {
      throw new WispError('INVALID_CONFIG_SCHEMA', '无法解析 wisp.configSchema JSON');
    }
    if (!isPlainObject(parsedSchema)) {
      throw new WispError('INVALID_CONFIG_SCHEMA', 'wisp.configSchema 必须是对象');
    }
    configSchema = parsedSchema as JsonSchema;
  } else if (isPlainObject(rawSchemaSpec)) {
    configSchema = rawSchemaSpec as JsonSchema;
  } else {
    throw new WispError('INVALID_CONFIG_SCHEMA', 'wisp.configSchema 必须是相对路径或 Schema 对象');
  }

  const compiled = compileSchema(configSchema);
  if (!compiled.ok) {
    throw new WispError(
      'INVALID_CONFIG_SCHEMA',
      `wisp.configSchema 编译失败（${compiled.path}）：${compiled.message}`,
    );
  }

  return { configSchema, compiledSchema: compiled.compiled };
}

// ---------------------------------------------------------------------------
// PluginLoaderV2
// ---------------------------------------------------------------------------

export class PluginLoaderV2 {
  readonly #dataDir: string;
  readonly #rootCtx: Context;
  readonly #kernelVersion: string;
  readonly #secrets: SecretsService;
  readonly #persistSecret:
    | ((namespace: string, plaintext: string) => Promise<string>)
    | undefined;
  readonly #onConfigPersisted: (() => Promise<void> | void) | undefined;
  readonly #onPluginError:
    | ((pkg: string, code: string, message: string) => void)
    | undefined;

  readonly #records: PluginRecord[] = [];
  #opQueue: Promise<void> = Promise.resolve();

  constructor(options: PluginLoaderV2Options) {
    this.#dataDir = resolve(options.dataDir);
    this.#rootCtx = options.rootCtx;
    this.#kernelVersion = options.kernelVersion;
    const ctxSecrets = options.rootCtx.reflect.get('secrets', false) as
      | SecretsService
      | undefined;
    this.#secrets =
      options.secrets ?? ctxSecrets ?? createDefaultSecretsService();
    this.#persistSecret = options.persistSecret;
    this.#onConfigPersisted = options.onConfigPersisted;
    this.#onPluginError = options.onPluginError;
  }

  /**
   * Read `<dataDir>/kernel/plugins.json` v2 and load all enabled external plugins.
   * Corrupt or non-v2 `plugins.json` throws `WispError('STATE_CORRUPT', ...)`.
   * Individual plugin failures are fault-isolated and never abort kernel startup.
   */
  async loadAll(): Promise<readonly PluginSummaryView[]> {
    return this.#enqueue(async () => {
      const config = await loadPluginsConfigV2(this.#dataDir);
      await this.#disposeAllLocked();
      this.#records.length = 0;

      if (config.plugins.length > 0) {
        await ensureHostPeerLinks(join(this.#dataDir, 'plugins'));
      }

      // 两阶段：先把**所有**记录的 meta 都读出来，再逐条加载。
      //
      // 单阶段（push 一条 → 立刻 `#loadRecord`）会让 `#ensurePluginDataDir`
      // 做目录名单射校验时看不到后面那些插件的 id（它们 `meta` 还是 null），
      // 于是在大小写不敏感的文件系统上 `Foo` 会回退到 legacy 名 `Foo`，
      // 与 `foo` 的新目录物理合流 —— 跨插件共享 `ctx.pluginData`。
      for (const entry of config.plugins) {
        const record: PluginRecord = {
          entry,
          meta: null,
          fiber: null,
          state: entry.enabled ? 'error' : 'disabled',
          errorCode: null,
          errorMessage: null,
          diagnostics: [],
          warnings: [],
        };
        this.#records.push(record);
        // 读 manifest 只为拿到 pluginId（目录名单射要用）；真正的加载在下一轮。
        try {
          const manifest = await readPackageManifest(this.#dataDir, entry.package);
          let base = manifestToBaseMetadata(manifest);
          if (!entry.enabled) {
            try {
              const schemaRes = await loadPackageConfigSchema(manifest);
              base = { ...base, ...schemaRes };
            } catch {
              /* keep base metadata without schema */
            }
          }
          record.meta = base;
        } catch {
          /* 包尚未安装：保持 meta 为 null，后面加载会报错并记录诊断 */
        }
      }

      for (const record of this.#records) {
        if (!record.entry.enabled) {
          record.state = 'disabled';
          continue;
        }
        await this.#loadRecord(record);
      }

      return this.list();
    });
  }

  /** Return strictly redacted summary views of all configured external plugins. */
  list(): readonly PluginSummaryView[] {
    return this.#records.map((record) => this.#toSummaryView(record));
  }

  /** Look up a single plugin summary view by package name or pluginId. */
  get(pkgOrId: string): PluginSummaryView | undefined {
    const rec = this.#findRecord(pkgOrId);
    return rec === undefined ? undefined : this.#toSummaryView(rec);
  }

  /** Enable a configured plugin, persist `plugins.json` v2, and mount its fiber immediately. */
  async enable(pkgOrId: string): Promise<PluginSummaryView> {
    return this.#enqueue(async () => {
      const record = this.#requireRecord(pkgOrId);
      if (record.entry.enabled && record.fiber !== null && record.state === 'active') {
        return this.#toSummaryView(record);
      }

      record.entry = { ...record.entry, enabled: true };
      await this.#persistCurrentConfig();
      await this.#onConfigPersisted?.();

      await ensureHostPeerLinks(join(this.#dataDir, 'plugins'));
      await this.#disposeFiber(record);
      await this.#loadRecord(record);
      return this.#toSummaryView(record);
    });
  }

  /** Disable a configured plugin, persist `plugins.json` v2, and dispose its fiber immediately. */
  async disable(pkgOrId: string): Promise<PluginSummaryView> {
    return this.#enqueue(async () => {
      const record = this.#requireRecord(pkgOrId);
      record.entry = { ...record.entry, enabled: false };
      await this.#persistCurrentConfig();
      await this.#onConfigPersisted?.();

      await this.#disposeFiber(record);
      record.state = 'disabled';
      record.errorCode = null;
      record.errorMessage = null;
      record.diagnostics = [];
      record.warnings = [];
      return this.#toSummaryView(record);
    });
  }

  /**
   * Validate `nextConfig` against the plugin's `configSchema`, persist `plugins.json` v2
   * atomically (never writing plaintext for `writeOnly` fields or writing secrets before
   * validation succeeds), and restart the plugin fiber with resolved config if enabled.
   */
  async configure(
    pkgOrId: string,
    nextConfig: Readonly<Record<string, Json>>,
  ): Promise<PluginSummaryView> {
    return this.#enqueue(async () => {
      if (!isPlainObject(nextConfig)) {
        throw new WispError('INVALID_PARAMS', 'config 必须是 JSON 对象');
      }

      const record = this.#requireRecord(pkgOrId);

      // Always ensure manifest & configSchema are freshly validated before accepting config.
      const manifest = await readPackageManifest(this.#dataDir, record.entry.package);
      const { configSchema, compiledSchema } = await loadPackageConfigSchema(manifest);
      const meta: ParsedPackageMetadata = {
        ...manifestToBaseMetadata(manifest),
        entryPath: record.meta?.entryPath ?? null,
        configSchema,
        compiledSchema,
      };
      record.meta = meta;

      // Phase A: build in-memory validation config & deferred persistence plan (ZERO writes to SecretStore).
      const plan = await planConfigPersistence(
        nextConfig,
        record.entry.config,
        meta.configSchema,
        meta.pluginId,
        this.#secrets,
        this.#persistSecret !== undefined,
      );

      // Validate resolved/candidate config against compiled schema BEFORE persisting any secret or plugins.json.
      const diagnostics: SchemaDiagnostic[] = [...plan.diagnostics];
      // 写入期「写严」：根 Schema 未声明的键一律拒绝。
      // `validateValue` 只在 additionalProperties:false 时拦未知字段，
      // 大多数插件没声明它，于是拼错的字段名会被静默接受、存进 plugins.json 后永不生效。
      // 启动侧的剥离是「救存量」，这里是「不让新的脏键写进来」。
      if (meta.compiledSchema !== null && diagnostics.length === 0) {
        for (const key of findUndeclaredRootKeys(plan.validationConfig, meta.configSchema)) {
          diagnostics.push({
            path: `/${escapePointer(key)}`,
            message: '不允许的额外字段',
          });
        }
      }
      if (meta.compiledSchema !== null && diagnostics.length === 0) {
        diagnostics.push(
          ...validateValue(meta.compiledSchema, plan.validationConfig),
        );
      }
      if (diagnostics.length > 0) {
        throw new WispError(
          'INVALID_CONFIG',
          `插件配置校验失败：${diagnostics.map((d) => `${d.path}: ${d.message}`).join('; ')}`,
          { package: meta.packageName, diagnostics },
        );
      }

      // Phase B: persist new plaintext writeOnly values into SecretStore ONLY after schema validation passed.
      const storableConfig = (await materializeStorableConfig(
        plan.storableDraft,
        meta.pluginId,
        this.#persistSecret,
      )) as Record<string, Json>;

      // Persist updated storable config atomically and notify hook.
      record.entry = { ...record.entry, config: storableConfig };
      await this.#persistCurrentConfig();
      await this.#onConfigPersisted?.();

      // If currently enabled, restart fiber immediately with the new resolved config.
      if (record.entry.enabled) {
        await this.#disposeFiber(record);
        await this.#loadRecord(record);
      }

      return this.#toSummaryView(record);
    });
  }

  /** Dispose all loaded external plugin fibers in reverse order. */
  async disposeAll(): Promise<void> {
    return this.#enqueue(async () => {
      await this.#disposeAllLocked();
    });
  }

  async #disposeAllLocked(): Promise<void> {
    const active = [...this.#records].reverse();
    for (const record of active) {
      await this.#disposeFiber(record);
    }
  }

  async #disposeFiber(record: PluginRecord): Promise<void> {
    const fiber = record.fiber;
    record.fiber = null;
    if (fiber === null) return;
    try {
      await fiber.dispose();
    } catch {
      /* isolate faulty plugin teardown */
    }
  }

  async #loadRecord(record: PluginRecord): Promise<void> {
    const knownPaths: string[] = [this.#dataDir];
    const knownSecrets: string[] = [];

    record.errorCode = null;
    record.errorMessage = null;
    record.diagnostics = [];
    record.warnings = [];

    try {
      // 1. Resolve package root & read package.json manifest (populates identity even if schema/entry fails)
      const manifest = await readPackageManifest(this.#dataDir, record.entry.package);
      record.meta = manifestToBaseMetadata(manifest);
      knownPaths.push(manifest.pkgRoot, manifest.realPkgRoot);

      // 2. Engine version gate (`engines.wisp`)
      if (
        manifest.enginesWisp !== null &&
        !satisfiesSemverRange(this.#kernelVersion, manifest.enginesWisp) &&
        record.entry.allowVersionMismatch !== true
      ) {
        // Still try best-effort configSchema load for UI inspection if valid
        try {
          const schemaRes = await loadPackageConfigSchema(manifest);
          record.meta = { ...record.meta, ...schemaRes };
        } catch {
          /* keep base metadata */
        }
        record.state = 'incompatible';
        record.errorCode = 'WISP_VERSION_MISMATCH';
        record.errorMessage = `插件要求 wisp 版本 ${manifest.enginesWisp}，当前内核版本 ${this.#kernelVersion}`;
        this.#onPluginError?.(manifest.packageName, record.errorCode, record.errorMessage);
        return;
      }

      // 3. Load & compile optional `wisp.configSchema` and validate config + resolve `writeOnly` secrets
      const { configSchema, compiledSchema } = await loadPackageConfigSchema(manifest);
      record.meta = {
        ...record.meta,
        configSchema,
        compiledSchema,
      };

      const secretRes = await resolveConfigSecrets(
        record.entry.config,
        configSchema,
        manifest.pluginId,
        this.#secrets,
      );
      knownSecrets.push(...secretRes.resolvedSecrets);

      const diagnostics: SchemaDiagnostic[] = [...secretRes.diagnostics];
      // 启动期「读宽」：先剥离根层未知键，再对剩余对象严格校验。
      // 密钥引用阶段有错时不动配置——那时的错误本来就会拒载，剥离没有意义。
      let effectiveConfig = secretRes.resolvedConfig;
      let configWarnings: readonly PluginConfigWarning[] = [];
      if (compiledSchema !== null && diagnostics.length === 0) {
        const stripped = stripUnknownRootKeys(secretRes.resolvedConfig, configSchema);
        effectiveConfig = stripped.config;
        configWarnings = stripped.strippedKeys.map((key) => ({
          kind: 'unknown-config-key' as const,
          key,
        }));
        diagnostics.push(...validateValue(compiledSchema, effectiveConfig));
      }

      if (diagnostics.length > 0) {
        record.state = 'invalid-config';
        record.errorCode = 'INVALID_CONFIG';
        record.diagnostics = diagnostics;
        // 即使最终拒载，也要如实报告「哪些键被剥离了」——
        // 用户看到 /port 类型错误的同时，还需要知道 legacyKey 已被忽略，
        // 否则他会去怀疑那个早就不生效的旧键才是元凶。
        record.warnings = configWarnings;
        record.errorMessage = sanitizeErrorMessage(
          `插件配置无效：${diagnostics.map((d) => `${d.path}: ${d.message}`).join('; ')}`,
          knownPaths,
          knownSecrets,
        );
        this.#onPluginError?.(manifest.packageName, record.errorCode, record.errorMessage);
        return;
      }

      // 4. Resolve safe entry path, dynamic ESM import (with version+mtime cache bust) & Cordis plugin shape check
      const entryPath = await resolvePackageEntry(manifest);
      record.meta = { ...record.meta, entryPath };
      knownPaths.push(entryPath);

      const entryStat = await stat(entryPath);
      const moduleUrl = `${pathToFileURL(entryPath).href}?v=${encodeURIComponent(manifest.version)}-${entryStat.mtimeMs}`;
      const imported = (await import(moduleUrl)) as Record<string, unknown>;
      const pluginDef = extractCordisPlugin(imported);
      if (pluginDef === null) {
        record.state = 'error';
        record.errorCode = 'INVALID_PLUGIN_EXPORT';
        record.errorMessage = '插件入口未导出有效的 Cordis 插件（需为函数、类构造器或含 apply 方法的对象）';
        this.#onPluginError?.(manifest.packageName, record.errorCode, record.errorMessage);
        return;
      }

      // 5. Mount onto rootCtx & await settlement with full fault isolation
      // 传 `effectiveConfig`（已剥离未知顶层键）而非原始 resolvedConfig：
      // 插件不该收到自己 schema 都没声明过的脏键。
      //
      // 挂载点是**子上下文**而不是 rootCtx：只有子上下文才带 `pluginData`，
      // 于是插件只能看到自己的数据目录，拿不到别人的、也拿不到宿主路径。
      const pluginDir = await this.#ensurePluginDataDir(manifest.pluginId, knownPaths);
      const pluginCtx = this.#rootCtx.extend({
        pluginData: Object.freeze({
          pluginId: manifest.pluginId,
          dataDir: pluginDir,
        }),
      });
      const fiber = pluginCtx.plugin(pluginDef, effectiveConfig);
      try {
        await fiber;
      } catch (applyErr: unknown) {
        await fiber.dispose().catch(() => undefined);
        throw applyErr;
      }

      record.fiber = fiber;
      record.state = 'active';
      record.errorCode = null;
      record.errorMessage = null;
      record.diagnostics = [];
      record.warnings = configWarnings;
    } catch (err: unknown) {
      const code =
        err instanceof WispError ? err.code : 'PLUGIN_LOAD_FAILED';
      const rawMsg = errorMessage(err);
      const safeMsg = sanitizeErrorMessage(rawMsg, knownPaths, knownSecrets);
      record.state = 'error';
      record.errorCode = code;
      record.errorMessage = safeMsg;
      record.diagnostics = [];
      record.warnings = [];
      this.#onPluginError?.(displayPackageId(record.entry, record.meta), code, safeMsg);
    }
  }

  /**
   * Create (or reuse) `<dataDir>/plugins-data/<safePluginId>/` and register it
   * with `knownPaths` so any error text that leaks the path gets redacted.
   *
   * Kept out of `<dataDir>/plugins/` on purpose: that directory holds installed
   * code and is rewritten on install/update, so credentials stored there would
   * be lost on every upgrade.
   */
  async #ensurePluginDataDir(pluginId: string, knownPaths: string[]): Promise<string> {
    const root = join(this.#dataDir, 'plugins-data');
    const pluginDir = join(root, safePluginDataDirName(pluginId));
    if (!isPathInside(root, pluginDir)) {
      throw new WispError('INVALID_PLUGIN_ID', `插件数据目录越界：${pluginId}`, { pluginId });
    }

    // 目录名规则曾从「只做转义」收紧为「必要时加哈希后缀」。收紧会让**已存在**
    // 的插件目录失联，而那个目录的唯一用途就是保存插件自己的凭据 —— 静默换到
    // 新目录等于让用户重新登录一次且不知道为什么。
    //
    // 因此：新目录不存在、但旧规则算出的目录存在时，沿用旧目录。旧名字只用于
    // 「救回历史数据」，新装的插件永远落新名字，不会再产生新的旧格式目录。
    //
    // 回退**必须**校验单射：在大小写不敏感的文件系统上，`foo` 的新名是 `foo`
    // （无哈希），而 `Foo` 的新名 `Foo-<hash>` 不存在 → 会回退到 legacy 名
    // `Foo`，物理上正是 `foo`。那等于把上一轮刚修掉的大小写折叠碰撞从回退口
    // 重新放进来。
    //
    // 判据读 `#records`，而这**依赖 `loadAll()` 的两阶段加载**：第一遍先把
    // 所有记录的 `meta` 填满，第二遍才逐条 `#loadRecord`。若有人把它改回
    // 「push 一条就加载一条」，本判据就会漏看后面那些插件（`meta` 仍是 null），
    // 回退照样合流 —— 那条路已被两阶段实现堵死，改动前请一并看 `loadAll()`。
    let target = pluginDir;
    if (!existsSync(target)) {
      const legacyName = legacyPluginDataDirName(pluginId);
      const legacyDir = join(root, legacyName);
      const loweredLegacy = legacyName.toLowerCase();
      // 两边都要比：只比「别人的**新**名」会漏掉「两个 id 的 **legacy** 名相同
      // 而新名不同」这一类。反例：`'a'.repeat(64)+'XYZ'` 与 `'a'.repeat(64)+'UVW'`
      // 都超 64 字符，新名因截断各带不同哈希（互不相同），但 legacy 名都被截成
      // 同一个 `x` + `'a'×64` —— 若那个历史目录已存在，两者会先后回退到同一
      // 目录，跨插件共享 `ctx.pluginData`。
      const claimedByAnotherId = this.#configuredIdsForDataDir().some((otherId) => {
        if (otherId === pluginId) return false;
        return (
          safePluginDataDirName(otherId).toLowerCase() === loweredLegacy ||
          legacyPluginDataDirName(otherId).toLowerCase() === loweredLegacy
        );
      });
      if (
        legacyDir !== pluginDir &&
        isPathInside(root, legacyDir) &&
        existsSync(legacyDir) &&
        !claimedByAnotherId
      ) {
        target = legacyDir;
      }
    }

    knownPaths.push(target, root);
    await mkdir(target, { recursive: true, mode: 0o700 });
    return target;
  }

  /**
   * 所有**已配置**插件的 id，用于目录名单射校验。
   *
   * `loadAll()` 现在是两阶段（先填全部 meta，再逐条加载），所以这里读
   * `#records` 是完整的。若将来有人把加载改回「push 一条就 load 一条」，
   * 这个判据会重新失效 —— 那正是它要防的目录合流。
   *
   * `pluginId` 缺省取包名（与 `#loadRecord` 同规则），所以 manifest 读不到时
   * 用包名兜底也算得对。
   */
  #configuredIdsForDataDir(): readonly string[] {
    return this.#records.map((rec) => rec.meta?.pluginId ?? rec.entry.package);
  }

  #findRecord(pkgOrId: string): PluginRecord | undefined {
    for (const rec of this.#records) {
      if (rec.entry.package === pkgOrId) return rec;
      if (rec.meta !== null) {
        if (rec.meta.packageName === pkgOrId || rec.meta.pluginId === pkgOrId) {
          return rec;
        }
      }
      if (displayPackageId(rec.entry, rec.meta) === pkgOrId) return rec;
    }
    return undefined;
  }

  #requireRecord(pkgOrId: string): PluginRecord {
    const rec = this.#findRecord(pkgOrId);
    if (rec === undefined) {
      throw new WispError('PLUGIN_NOT_FOUND', `未找到已配置的插件：${pkgOrId}`, {
        package: pkgOrId,
      });
    }
    return rec;
  }

  async #persistCurrentConfig(): Promise<void> {
    const doc: PluginsConfigV2 = {
      version: 2,
      plugins: this.#records.map((r) => r.entry),
    };
    await savePluginsConfigV2(this.#dataDir, doc);
  }

  #toSummaryView(record: PluginRecord): PluginSummaryView {
    const pkgLabel = displayPackageId(record.entry, record.meta);
    const schema = record.meta?.configSchema ?? null;
    const redactedConfig = redactConfigValue(
      record.entry.config as Record<string, Json>,
      schema,
    ) as Record<string, Json>;

    return {
      package: pkgLabel,
      pluginId: record.meta?.pluginId ?? pkgLabel,
      displayName: record.meta?.displayName ?? pkgLabel,
      description: record.meta?.description ?? '',
      version: record.meta?.version ?? null,
      category: record.meta?.category ?? null,
      enabled: record.entry.enabled,
      state: record.state,
      allowVersionMismatch: record.entry.allowVersionMismatch === true,
      configSchema: sanitizeConfigSchema(schema),
      config: redactedConfig,
      errorCode: record.errorCode,
      errorMessage: record.errorMessage,
      diagnostics: record.diagnostics,
      warnings: record.warnings,
    };
  }

  #enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.#opQueue.then(fn, fn);
    this.#opQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
}

// ---------------------------------------------------------------------------
// Safe Pure-Node Tarball Extractor (for `.tgz` / `.tar.gz` archives)
// ---------------------------------------------------------------------------

function readTarString(buf: Buffer, offset: number, length: number): string {
  let end = offset + length;
  for (let i = offset; i < end; i += 1) {
    if (buf[i] === 0) {
      end = i;
      break;
    }
  }
  return buf.subarray(offset, end).toString('utf8');
}

function readTarOctal(buf: Buffer, offset: number, length: number): number {
  const raw = readTarString(buf, offset, length).trim();
  if (raw === '') return 0;
  const val = Number.parseInt(raw, 8);
  if (!Number.isSafeInteger(val) || val < 0) {
    throw new WispError('INVALID_ARCHIVE', 'tar 归档头数值字段非法');
  }
  return val;
}

function parsePaxPath(data: Buffer): string | null {
  let offset = 0;
  while (offset < data.length) {
    const spaceIdx = data.indexOf(0x20, offset);
    if (spaceIdx === -1) break;
    const len = Number.parseInt(data.subarray(offset, spaceIdx).toString('ascii'), 10);
    if (!Number.isSafeInteger(len) || len <= 0 || offset + len > data.length) break;
    const record = data.subarray(spaceIdx + 1, offset + len).toString('utf8');
    const trimmed = record.endsWith('\n') ? record.slice(0, -1) : record;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx > 0 && trimmed.slice(0, eqIdx) === 'path') {
      return trimmed.slice(eqIdx + 1);
    }
    offset += len;
  }
  return null;
}

function validateArchiveEntryPath(rawPath: string): string {
  const cleaned = rawPath.replace(/^\.\//, '');
  if (
    cleaned === '' ||
    cleaned.startsWith('/') ||
    cleaned.includes('\\') ||
    cleaned.includes('\0') ||
    /^[A-Za-z]:/.test(cleaned)
  ) {
    throw new WispError('INVALID_ARCHIVE', `tar 归档包含非法路径：${rawPath}`);
  }
  const parts = cleaned.split('/');
  for (const part of parts) {
    if (part === '..') {
      throw new WispError('INVALID_ARCHIVE', `tar 归档包含路径穿越条目：${rawPath}`);
    }
  }
  return cleaned;
}

async function extractTgzSafely(archivePath: string, destDir: string): Promise<void> {
  let compressed: Buffer;
  try {
    compressed = await readFile(archivePath);
  } catch {
    throw new WispError('INSTALL_FAILED', '无法读取插件归档文件');
  }

  let tar: Buffer;
  try {
    tar = gunzipSync(compressed, { maxOutputLength: MAX_TAR_TOTAL_BYTES });
  } catch (err: unknown) {
    const code = (err as { code?: unknown } | null)?.code;
    if (code === 'ERR_BUFFER_TOO_LARGE' || code === 'Z_BUF_ERROR') {
      throw new WispError('INVALID_ARCHIVE', '插件归档解压体积超过安全上限', {
        maxOutputLength: MAX_TAR_TOTAL_BYTES,
      });
    }
    throw new WispError('INVALID_ARCHIVE', '无法解压 gzip 归档文件');
  }

  await mkdir(destDir, { recursive: true });

  let offset = 0;
  let nextLongName: string | null = null;

  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    offset += 512;

    // Two consecutive zero blocks mark end of archive.
    let allZero = true;
    for (let i = 0; i < 512; i += 1) {
      if (header[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;

    const nameField = readTarString(header, 0, 100);
    const prefixField = readTarString(header, 345, 155);
    const size = readTarOctal(header, 124, 12);
    const typeFlagByte = header[156] ?? 0;
    const typeFlag = typeFlagByte === 0 ? '0' : String.fromCharCode(typeFlagByte);

    if (offset + size > tar.length) {
      throw new WispError('INVALID_ARCHIVE', 'tar 归档数据截断');
    }
    const content = tar.subarray(offset, offset + size);
    const paddedSize = Math.ceil(size / 512) * 512;
    offset += paddedSize;

    // PAX extended header ('x') or GNU LongName ('L')
    if (typeFlag === 'x') {
      const paxPath = parsePaxPath(content);
      if (paxPath !== null) nextLongName = paxPath;
      continue;
    }
    if (typeFlag === 'g') {
      continue;
    }
    if (typeFlag === 'L') {
      nextLongName = content.toString('utf8').replace(/\0+$/, '');
      continue;
    }

    const combinedName =
      nextLongName ??
      (prefixField !== '' ? `${prefixField}/${nameField}` : nameField);
    nextLongName = null;

    // Reject symlinks & hardlinks inside untrusted plugin archives.
    if (typeFlag === '1' || typeFlag === '2') {
      throw new WispError('INVALID_ARCHIVE', 'tar 归档不允许包含符号链接或硬链接');
    }

    if (typeFlag === '5') {
      const safeRel = validateArchiveEntryPath(combinedName.replace(/\/+$/, ''));
      if (safeRel === '' || safeRel === '.') continue;
      const outDir = resolve(destDir, safeRel);
      if (!isPathInside(destDir, outDir)) {
        throw new WispError('INVALID_ARCHIVE', 'tar 目录条目路径越界');
      }
      await mkdir(outDir, { recursive: true });
      continue;
    }

    if (typeFlag === '0') {
      const safeRel = validateArchiveEntryPath(combinedName);
      const outPath = resolve(destDir, safeRel);
      if (!isPathInside(destDir, outPath)) {
        throw new WispError('INVALID_ARCHIVE', 'tar 文件条目路径越界');
      }
      await mkdir(dirname(outPath), { recursive: true });
      await writeFile(outPath, content);
    }
  }
}

// ---------------------------------------------------------------------------
// CLI Package Installer (`installPluginPackage`)
// ---------------------------------------------------------------------------

export interface InstallPluginOptions {
  readonly dataDir: string;
  readonly spec: string;
  readonly enable?: boolean;
  readonly config?: Readonly<Record<string, Json>>;
  readonly allowVersionMismatch?: boolean;
  readonly installDependencies?: boolean;
}

export interface InstallPluginResult {
  readonly package: string;
  readonly version: string;
  readonly pluginId: string;
  readonly enabled: boolean;
  readonly sourceKind: 'local-dir' | 'tarball' | 'registry';
  readonly alreadyRegistered: boolean;
}

async function ensurePluginsWorkspace(dataDir: string): Promise<{
  readonly pluginsDir: string;
  readonly nodeModulesDir: string;
}> {
  const pluginsDir = join(resolve(dataDir), 'plugins');
  const nodeModulesDir = join(pluginsDir, 'node_modules');
  await mkdir(nodeModulesDir, { recursive: true });

  const pkgPath = join(pluginsDir, 'package.json');
  try {
    await stat(pkgPath);
  } catch {
    await writeFile(
      pkgPath,
      `${JSON.stringify({ name: 'wisp-user-plugins', private: true, type: 'module' }, null, 2)}\n`,
      'utf8',
    );
  }
  await ensureHostPeerLinks(pluginsDir);
  return { pluginsDir, nodeModulesDir };
}

async function readInstalledPackageIdentity(pkgDir: string): Promise<{
  readonly packageName: string;
  readonly version: string;
  readonly pluginId: string;
  readonly rawDependencies: unknown;
}> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(join(pkgDir, 'package.json'), 'utf8'));
  } catch {
    throw new WispError('INVALID_PACKAGE_JSON', '插件目录缺少合法 package.json');
  }
  if (!isPlainObject(raw)) {
    throw new WispError('INVALID_PACKAGE_JSON', '插件 package.json 必须是对象');
  }
  const packageName = raw['name'];
  if (typeof packageName !== 'string' || !isSafePackageName(packageName)) {
    throw new WispError('INVALID_PACKAGE_JSON', '插件 package.json 的 name 非法');
  }
  const version =
    typeof raw['version'] === 'string' && raw['version'].trim() !== ''
      ? raw['version'].trim()
      : '0.0.0';
  const wispObj = isPlainObject(raw['wisp']) ? raw['wisp'] : {};
  const idCandidate = wispObj['pluginId'] ?? wispObj['id'];
  const pluginId =
    typeof idCandidate === 'string' && idCandidate.trim() !== ''
      ? idCandidate.trim()
      : packageName;

  return { packageName, version, pluginId, rawDependencies: raw['dependencies'] };
}

function parsePackageNameFromRegistrySpec(spec: string): string {
  if (spec.startsWith('@')) {
    const slashIdx = spec.indexOf('/');
    if (slashIdx === -1) return spec;
    const versionIdx = spec.indexOf('@', slashIdx + 1);
    return versionIdx === -1 ? spec : spec.slice(0, versionIdx);
  }
  const versionIdx = spec.indexOf('@');
  return versionIdx === -1 ? spec : spec.slice(0, versionIdx);
}

async function isExistingFile(filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath);
    return info.isFile();
  } catch {
    return false;
  }
}

/**
 * Locate npm's JavaScript entrypoint (`npm-cli.js`) so npm can always be invoked
 * directly via `process.execPath` with `shell: false` (eliminating Windows cmd.exe
 * shell escaping issues with SemVer `^` / `>=` / `<` characters).
 */
async function resolveNpmCliScript(): Promise<string | null> {
  const execDir = dirname(process.execPath);
  const directCandidates = [
    join(execDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    join(execDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ];
  for (const candidate of directCandidates) {
    if (await isExistingFile(candidate)) return candidate;
  }

  // Search PATH for `npm.cmd` (Windows: NVM/Volta/fnm/standard) or `npm` (POSIX).
  const rawPath = process.env['PATH'] ?? process.env['Path'] ?? '';
  for (const rawDir of rawPath.split(delimiter)) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, '$1');
    if (dir === '') continue;

    if (process.platform === 'win32') {
      const npmCmd = join(dir, 'npm.cmd');
      if (!(await isExistingFile(npmCmd))) continue;

      const pathCandidates = [join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js')];
      try {
        const realNpmCmd = await realpath(npmCmd);
        const realDir = dirname(realNpmCmd);
        pathCandidates.push(
          join(realDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
          join(realDir, '..', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
        );
      } catch {
        /* keep dir-based candidate */
      }
      for (const candidate of pathCandidates) {
        if (await isExistingFile(candidate)) return candidate;
      }
    } else {
      const npmBin = join(dir, 'npm');
      if (!(await isExistingFile(npmBin))) continue;
      try {
        const realNpm = await realpath(npmBin);
        if (realNpm.endsWith('npm-cli.js') && (await isExistingFile(realNpm))) {
          return realNpm;
        }
        const siblingCli = join(dirname(realNpm), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
        if (await isExistingFile(siblingCli)) return siblingCli;
      } catch {
        /* continue searching PATH */
      }
    }
  }

  const envExecPath = process.env['npm_execpath'];
  if (
    typeof envExecPath === 'string' &&
    envExecPath.endsWith('npm-cli.js') &&
    (await isExistingFile(envExecPath))
  ) {
    return envExecPath;
  }

  return null;
}

async function invokeNpmCli(
  cwd: string,
  args: readonly string[],
  failureLabel: string,
): Promise<void> {
  const npmCliPath = await resolveNpmCliScript();

  try {
    if (npmCliPath !== null) {
      await execFileAsync(process.execPath, [npmCliPath, ...args], {
        cwd,
        env: { ...process.env },
        shell: false,
        maxBuffer: 10 * 1024 * 1024,
        windowsHide: true,
      });
    } else if (process.platform === 'win32') {
      throw new WispError(
        'INSTALL_FAILED',
        '未能定位 npm-cli.js，无法在 Windows 上以无 shell 模式安全执行 npm',
        { spec: failureLabel },
      );
    } else {
      await execFileAsync('npm', [...args], {
        cwd,
        env: { ...process.env },
        shell: false,
        maxBuffer: 10 * 1024 * 1024,
        windowsHide: true,
      });
    }
  } catch (err: unknown) {
    if (err instanceof WispError) throw err;
    const stderr =
      typeof (err as { stderr?: unknown }).stderr === 'string'
        ? (err as { stderr: string }).stderr.trim()
        : '';
    throw new WispError(
      'INSTALL_FAILED',
      `npm install 失败（${failureLabel}）：${stderr || errorMessage(err)}`,
      { spec: failureLabel, code: errorCode(err) },
    );
  }
}

/** Remove any host-shared peer package copies from a plugin's local `node_modules` to prevent shadowing. */
async function stripHostPeerPackages(localNodeModules: string): Promise<void> {
  if (!(await pathExistsLstat(localNodeModules))) return;
  for (const peerPkg of HOST_PEER_PACKAGES) {
    const peerPath = resolve(localNodeModules, ...peerPkg.split('/'));
    if (!isPathInside(localNodeModules, peerPath)) continue;
    if (await pathExistsLstat(peerPath)) {
      await rm(peerPath, { recursive: true, force: true });
    }
  }
}

/**
 * Copy hoisted transitive non-peer dependencies from a registry staging `node_modules`
 * into `<targetDir>/node_modules`, skipping the installed plugin itself, dot-entries,
 * and host-shared peer packages (`HOST_PEER_PACKAGES`).
 */
async function copyTransitiveNonPeerDeps(
  stagedNodeModules: string,
  targetDir: string,
  installedPkgName: string,
): Promise<void> {
  let topEntries;
  try {
    topEntries = await readdir(stagedNodeModules, { withFileTypes: true });
  } catch {
    return;
  }

  const targetNodeModules = join(resolve(targetDir), 'node_modules');

  for (const entry of topEntries) {
    if (entry.name.startsWith('.')) continue;

    if (entry.name.startsWith('@')) {
      const scopeDir = join(stagedNodeModules, entry.name);
      let scopedEntries;
      try {
        scopedEntries = await readdir(scopeDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const sub of scopedEntries) {
        if (sub.name.startsWith('.')) continue;
        const depName = `${entry.name}/${sub.name}`;
        if (depName === installedPkgName || HOST_PEER_PACKAGE_SET.has(depName)) {
          continue;
        }
        const src = join(scopeDir, sub.name);
        const dst = resolve(targetNodeModules, entry.name, sub.name);
        if (!isPathInside(targetNodeModules, dst)) continue;
        if (await pathExistsLstat(dst)) continue;
        await mkdir(dirname(dst), { recursive: true });
        await cp(src, dst, { recursive: true });
      }
      continue;
    }

    const depName = entry.name;
    if (depName === installedPkgName || HOST_PEER_PACKAGE_SET.has(depName)) {
      continue;
    }
    const src = join(stagedNodeModules, depName);
    const dst = resolve(targetNodeModules, depName);
    if (!isPathInside(targetNodeModules, dst)) continue;
    if (await pathExistsLstat(dst)) continue;
    await mkdir(dirname(dst), { recursive: true });
    await cp(src, dst, { recursive: true });
  }
}

interface ValidatedDependencyEntry {
  readonly name: string;
  readonly range: string;
}

function validateDeclaredDependencies(rawDependencies: unknown): readonly ValidatedDependencyEntry[] {
  if (rawDependencies === undefined) return [];
  if (!isPlainObject(rawDependencies)) {
    throw new WispError('INVALID_PACKAGE_JSON', '插件 package.json 的 dependencies 必须是对象');
  }
  const entries: ValidatedDependencyEntry[] = [];
  for (const [depName, rawRange] of Object.entries(rawDependencies)) {
    if (!isSafePackageName(depName)) {
      throw new WispError('INVALID_PACKAGE_SPEC', `插件依赖包名非法：${depName}`);
    }
    if (typeof rawRange !== 'string') {
      throw new WispError('INVALID_PACKAGE_SPEC', `插件依赖版本范围必须为字符串：${depName}`);
    }
    const trimmedRange = rawRange.trim();
    if (
      trimmedRange === '' ||
      /[\0\r\n]/.test(rawRange) ||
      !DEPENDENCY_RANGE_RE.test(trimmedRange)
    ) {
      throw new WispError('INVALID_PACKAGE_SPEC', `插件依赖版本范围非法：${depName}@${rawRange}`);
    }
    entries.push({ name: depName, range: trimmedRange });
  }
  return entries;
}

async function installMissingPackageDependencies(
  pluginsDir: string,
  targetDir: string,
  declaredDeps: readonly ValidatedDependencyEntry[],
): Promise<void> {
  if (declaredDeps.length === 0) return;

  const sharedNodeModules = join(resolve(pluginsDir), 'node_modules');
  const localNodeModules = join(resolve(targetDir), 'node_modules');
  const missingSpecs: string[] = [];

  for (const dep of declaredDeps) {
    if (HOST_PEER_PACKAGE_SET.has(dep.name)) continue;

    const localDepPath = resolve(localNodeModules, ...dep.name.split('/'));
    if (isPathInside(localNodeModules, localDepPath) && (await pathExistsLstat(localDepPath))) {
      continue;
    }

    const sharedDepPath = resolve(sharedNodeModules, ...dep.name.split('/'));
    if (isPathInside(sharedNodeModules, sharedDepPath) && (await pathExistsLstat(sharedDepPath))) {
      continue;
    }

    missingSpecs.push(`${dep.name}@${dep.range}`);
  }

  if (missingSpecs.length === 0) return;

  // Install runtime deps in an isolated staging prefix and move into `<targetDir>/node_modules`
  // so npm Arborist never prunes sibling installed plugins or host peer links in `<pluginsDir>/node_modules`.
  const depsStageDir = join(pluginsDir, `.deps-${randomBytes(8).toString('hex')}`);
  try {
    await mkdir(depsStageDir, { recursive: true });
    await writeFile(
      join(depsStageDir, 'package.json'),
      `${JSON.stringify({ name: 'wisp-plugin-deps', private: true }, null, 2)}\n`,
      'utf8',
    );
    await invokeNpmCli(
      depsStageDir,
      [
        'install',
        '--prefix',
        depsStageDir,
        '--omit=dev',
        '--omit=peer',
        '--ignore-scripts',
        '--no-audit',
        '--no-fund',
        '--no-save',
        ...missingSpecs,
      ],
      missingSpecs.join(' '),
    );

    const stagedNodeModules = join(depsStageDir, 'node_modules');
    if (await pathExistsLstat(stagedNodeModules)) {
      if (!(await pathExistsLstat(localNodeModules))) {
        try {
          await rename(stagedNodeModules, localNodeModules);
        } catch {
          await cp(stagedNodeModules, localNodeModules, { recursive: true });
        }
      } else {
        await cp(stagedNodeModules, localNodeModules, { recursive: true, force: true });
      }
      await stripHostPeerPackages(localNodeModules);
    }
  } finally {
    await rm(depsStageDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function upsertPluginRegistryEntry(
  dataDir: string,
  pkgName: string,
  options: InstallPluginOptions,
): Promise<{ readonly enabled: boolean; readonly alreadyRegistered: boolean }> {
  const current = await loadPluginsConfigV2(dataDir);
  const existingIdx = current.plugins.findIndex((p) => p.package === pkgName);
  const enabled = options.enable ?? true;

  const nextPlugins: PluginEntryV2[] = [...current.plugins];
  let alreadyRegistered = false;

  if (existingIdx >= 0) {
    alreadyRegistered = true;
    const prev = nextPlugins[existingIdx]!;
    const allowMismatch =
      options.allowVersionMismatch ?? prev.allowVersionMismatch;
    nextPlugins[existingIdx] = {
      package: pkgName,
      enabled: options.enable ?? prev.enabled,
      config: options.config ?? prev.config,
      ...(allowMismatch === undefined ? {} : { allowVersionMismatch: allowMismatch }),
    };
  } else {
    nextPlugins.push({
      package: pkgName,
      enabled,
      config: options.config ?? {},
      ...(options.allowVersionMismatch === undefined
        ? {}
        : { allowVersionMismatch: options.allowVersionMismatch }),
    });
  }

  await savePluginsConfigV2(dataDir, {
    version: 2,
    plugins: nextPlugins,
  });

  return {
    enabled: nextPlugins[existingIdx >= 0 ? existingIdx : nextPlugins.length - 1]!.enabled,
    alreadyRegistered,
  };
}

/**
 * Install an external Cordis plugin package into `<dataDir>/plugins/node_modules/<pkg>`
 * and register it in `<dataDir>/kernel/plugins.json` v2.
 *
 * Supports:
 *   1. Local directory (`file:<path>` or existing dir containing `package.json`)
 *   2. `.tgz` / `.tar.gz` archive (e.g. `npm pack` output, extracted safely in pure Node)
 *   3. Registry package spec (`@wisp/plugin-minecraft`, etc.) via isolated staging npm install
 */
export async function installPluginPackage(
  options: InstallPluginOptions,
): Promise<InstallPluginResult> {
  const rawSpec = options.spec.trim();
  if (rawSpec === '' || /[\0\r\n]/.test(rawSpec)) {
    throw new WispError('INVALID_PACKAGE_SPEC', '安装规格不能为空');
  }

  const { pluginsDir, nodeModulesDir } = await ensurePluginsWorkspace(options.dataDir);
  const shouldInstallDeps = options.installDependencies !== false;

  // Detect archive vs local directory vs registry spec.
  let localPath: string | null = null;
  if (isFileSpec(rawSpec)) {
    localPath = resolveFileSpecPath(rawSpec, process.cwd());
  } else {
    const candidate = resolve(rawSpec);
    try {
      await lstat(candidate);
      localPath = candidate;
    } catch {
      localPath = null;
    }
  }

  // Case 1: `.tgz` / `.tar.gz` archive
  if (
    localPath !== null &&
    (localPath.endsWith('.tgz') || localPath.endsWith('.tar.gz'))
  ) {
    const stagingDir = join(
      pluginsDir,
      `.staging-${randomBytes(8).toString('hex')}`,
    );
    try {
      await extractTgzSafely(localPath, stagingDir);

      // Standard `npm pack` puts package files under `package/`; support root fallback too.
      let extractedRoot = join(stagingDir, 'package');
      try {
        const pkgStat = await stat(join(extractedRoot, 'package.json'));
        if (!pkgStat.isFile()) extractedRoot = stagingDir;
      } catch {
        extractedRoot = stagingDir;
      }

      const identity = await readInstalledPackageIdentity(extractedRoot);
      const declaredDeps = shouldInstallDeps
        ? validateDeclaredDependencies(identity.rawDependencies)
        : [];
      const targetDir = resolve(nodeModulesDir, ...identity.packageName.split('/'));
      if (!isPathInside(nodeModulesDir, targetDir)) {
        throw new WispError('INVALID_PACKAGE_SPEC', '目标安装路径越界');
      }
      await mkdir(dirname(targetDir), { recursive: true });
      await rm(targetDir, { recursive: true, force: true });
      await cp(extractedRoot, targetDir, { recursive: true });
      await stripHostPeerPackages(join(targetDir, 'node_modules'));

      if (shouldInstallDeps) {
        await installMissingPackageDependencies(pluginsDir, targetDir, declaredDeps);
      }

      const reg = await upsertPluginRegistryEntry(
        options.dataDir,
        identity.packageName,
        options,
      );
      return {
        package: identity.packageName,
        version: identity.version,
        pluginId: identity.pluginId,
        enabled: reg.enabled,
        sourceKind: 'tarball',
        alreadyRegistered: reg.alreadyRegistered,
      };
    } finally {
      await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  // Case 2: Local directory containing `package.json`
  if (localPath !== null) {
    let info;
    try {
      info = await stat(localPath);
    } catch {
      throw new WispError('INSTALL_FAILED', '本地插件路径不存在');
    }
    if (!info.isDirectory()) {
      throw new WispError('INSTALL_FAILED', '本地插件规格必须是目录或 .tgz/.tar.gz 归档');
    }

    const identity = await readInstalledPackageIdentity(localPath);
    const declaredDeps = shouldInstallDeps
      ? validateDeclaredDependencies(identity.rawDependencies)
      : [];
    const targetDir = resolve(nodeModulesDir, ...identity.packageName.split('/'));
    if (!isPathInside(nodeModulesDir, targetDir)) {
      throw new WispError('INVALID_PACKAGE_SPEC', '目标安装路径越界');
    }

    const realSrc = await realpath(localPath);
    if (!canonicalPathsEqual(realSrc, targetDir)) {
      await mkdir(dirname(targetDir), { recursive: true });
      await rm(targetDir, { recursive: true, force: true });
      // Exclude `.git` and `node_modules` so local dev `node_modules/@deepseek-ai/cordis`
      // never shadows the host's canonical Cordis singleton.
      await cp(realSrc, targetDir, {
        recursive: true,
        filter: (src) => {
          if (src === realSrc) return true;
          const name = basename(src);
          return name !== '.git' && name !== 'node_modules';
        },
      });
    }

    if (shouldInstallDeps) {
      await installMissingPackageDependencies(pluginsDir, targetDir, declaredDeps);
    }

    const reg = await upsertPluginRegistryEntry(
      options.dataDir,
      identity.packageName,
      options,
    );
    return {
      package: identity.packageName,
      version: identity.version,
      pluginId: identity.pluginId,
      enabled: reg.enabled,
      sourceKind: 'local-dir',
      alreadyRegistered: reg.alreadyRegistered,
    };
  }

  // Case 3: Registry package spec installed inside an isolated staging dir so npm
  // Arborist never prunes sibling installed plugins or host peer junctions.
  if (!REGISTRY_SPEC_RE.test(rawSpec)) {
    throw new WispError('INVALID_PACKAGE_SPEC', `非法 npm 包规格：${rawSpec}`);
  }
  const pkgName = parsePackageNameFromRegistrySpec(rawSpec);
  if (!isSafePackageName(pkgName)) {
    throw new WispError('INVALID_PACKAGE_SPEC', `非法包名：${pkgName}`);
  }

  const regStageDir = join(pluginsDir, `.reg-${randomBytes(8).toString('hex')}`);
  try {
    await mkdir(regStageDir, { recursive: true });
    await writeFile(
      join(regStageDir, 'package.json'),
      `${JSON.stringify({ name: 'wisp-plugin-reg-stage', private: true }, null, 2)}\n`,
      'utf8',
    );
    await invokeNpmCli(
      regStageDir,
      [
        'install',
        '--prefix',
        regStageDir,
        '--omit=dev',
        '--omit=peer',
        '--ignore-scripts',
        '--no-audit',
        '--no-fund',
        rawSpec,
      ],
      rawSpec,
    );

    const stagedNodeModules = join(regStageDir, 'node_modules');
    const stagedPkgDir = resolve(stagedNodeModules, ...pkgName.split('/'));
    if (!isPathInside(stagedNodeModules, stagedPkgDir)) {
      throw new WispError('INVALID_PACKAGE_SPEC', '暂存安装路径越界');
    }

    const identity = await readInstalledPackageIdentity(stagedPkgDir);
    const targetDir = resolve(nodeModulesDir, ...identity.packageName.split('/'));
    if (!isPathInside(nodeModulesDir, targetDir)) {
      throw new WispError('INVALID_PACKAGE_SPEC', '目标安装路径越界');
    }

    await mkdir(dirname(targetDir), { recursive: true });
    await rm(targetDir, { recursive: true, force: true });
    try {
      await rename(stagedPkgDir, targetDir);
    } catch {
      await cp(stagedPkgDir, targetDir, { recursive: true });
    }

    await copyTransitiveNonPeerDeps(stagedNodeModules, targetDir, identity.packageName);
    await stripHostPeerPackages(join(targetDir, 'node_modules'));
    await ensureHostPeerLinks(pluginsDir);

    const reg = await upsertPluginRegistryEntry(
      options.dataDir,
      identity.packageName,
      options,
    );
    return {
      package: identity.packageName,
      version: identity.version,
      pluginId: identity.pluginId,
      enabled: reg.enabled,
      sourceKind: 'registry',
      alreadyRegistered: reg.alreadyRegistered,
    };
  } finally {
    await rm(regStageDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
