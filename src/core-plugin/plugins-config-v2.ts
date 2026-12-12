/**
 * `<dataDir>/kernel/plugins.json` v2 strict configuration reader/writer and
 * zero-dependency semver range matcher.
 *
 * Clean prototype cutover: strictly requires `version === 2` with zero v1
 * compatibility or migration baggage. Corrupt JSON, unknown keys, or any
 * version other than `2` throws `WispError('STATE_CORRUPT', ...)`.
 */

import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import type { Json } from '@wisp/plugin-api';

import { WispError } from '../kernel/errors.js';
import { atomicWriteFile, isPlainObject } from '../kernel/fsutil.js';

export const PLUGINS_CONFIG_VERSION = 2 as const;

export interface PluginEntryV2 {
  readonly package: string;
  readonly enabled: boolean;
  readonly config: Readonly<Record<string, Json>>;
  readonly allowVersionMismatch?: boolean;
}

export interface PluginsConfigV2 {
  readonly version: 2;
  readonly plugins: readonly PluginEntryV2[];
}

const ALLOWED_ROOT_KEYS = new Set(['version', 'plugins']);
const ALLOWED_ENTRY_KEYS = new Set([
  'package',
  'enabled',
  'config',
  'allowVersionMismatch',
]);

/** Canonical path to `<dataDir>/kernel/plugins.json`. */
export function pluginsConfigPath(dataDir: string): string {
  return join(resolve(dataDir), 'kernel', 'plugins.json');
}

/** Return a clean empty v2 configuration. */
export function emptyPluginsConfigV2(): PluginsConfigV2 {
  return { version: PLUGINS_CONFIG_VERSION, plugins: [] };
}

function assertValidJsonValue(value: unknown, pointer: string, where: string): Json {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new WispError('STATE_CORRUPT', `${where} 在 ${pointer} 处包含非法非有限数值`, {
        path: pointer,
      });
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item, idx) => assertValidJsonValue(item, `${pointer}/${idx}`, where));
  }
  if (isPlainObject(value)) {
    const out: Record<string, Json> = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) {
        throw new WispError('STATE_CORRUPT', `${where} 在 ${pointer}/${k} 处包含非法 undefined 值`, {
          path: `${pointer}/${k}`,
        });
      }
      out[k] = assertValidJsonValue(v, `${pointer}/${k}`, where);
    }
    return out;
  }
  throw new WispError('STATE_CORRUPT', `${where} 在 ${pointer} 处包含非 JSON 值`, {
    path: pointer,
  });
}

function validateJsonObject(
  value: unknown,
  pointer: string,
  where: string,
): Record<string, Json> {
  if (!isPlainObject(value)) {
    throw new WispError('STATE_CORRUPT', `${where} 的 ${pointer} 必须是 JSON 对象`, {
      path: pointer,
    });
  }
  const out: Record<string, Json> = {};
  for (const [k, v] of Object.entries(value)) {
    if (v === undefined) {
      throw new WispError('STATE_CORRUPT', `${where} 在 ${pointer}/${k} 处包含非法 undefined 值`, {
        path: `${pointer}/${k}`,
      });
    }
    out[k] = assertValidJsonValue(v, `${pointer}/${k}`, where);
  }
  return out;
}

/** Validate an already-parsed object as a strict `PluginsConfigV2`. */
export function validatePluginsConfigV2(
  raw: unknown,
  where = 'plugins.json',
): PluginsConfigV2 {
  if (!isPlainObject(raw)) {
    throw new WispError('STATE_CORRUPT', `${where} 顶层必须是 JSON 对象`);
  }

  for (const key of Object.keys(raw)) {
    if (!ALLOWED_ROOT_KEYS.has(key)) {
      throw new WispError('STATE_CORRUPT', `${where} 含未知顶层字段：${key}`, {
        field: key,
      });
    }
  }

  const version = raw['version'];
  if (version !== PLUGINS_CONFIG_VERSION) {
    throw new WispError(
      'STATE_CORRUPT',
      `${where} 仅支持 version === 2，实际为 ${JSON.stringify(version)}（不兼容旧版 v1 配置）`,
      { expectedVersion: PLUGINS_CONFIG_VERSION, actualVersion: version ?? null },
    );
  }

  const rawPlugins = raw['plugins'];
  if (!Array.isArray(rawPlugins)) {
    throw new WispError('STATE_CORRUPT', `${where} 的 plugins 字段必须是数组`);
  }

  const seenPackages = new Set<string>();
  const plugins: PluginEntryV2[] = [];

  for (let i = 0; i < rawPlugins.length; i += 1) {
    const item = rawPlugins[i];
    const ptr = `/plugins/${i}`;
    if (!isPlainObject(item)) {
      throw new WispError('STATE_CORRUPT', `${where} 的 ${ptr} 必须是对象`, { path: ptr });
    }

    for (const key of Object.keys(item)) {
      if (!ALLOWED_ENTRY_KEYS.has(key)) {
        throw new WispError('STATE_CORRUPT', `${where} 的 ${ptr} 含未知字段：${key}`, {
          path: `${ptr}/${key}`,
        });
      }
    }

    const pkg = item['package'];
    if (
      typeof pkg !== 'string' ||
      pkg.trim() === '' ||
      pkg !== pkg.trim() ||
      /[\0\r\n]/.test(pkg)
    ) {
      throw new WispError(
        'STATE_CORRUPT',
        `${where} 的 ${ptr}/package 必须是非空且无首尾空白与控制字符的字符串`,
        { path: `${ptr}/package` },
      );
    }

    if (seenPackages.has(pkg)) {
      throw new WispError('STATE_CORRUPT', `${where} 包含重复插件条目：${pkg}`, {
        path: `${ptr}/package`,
        package: pkg,
      });
    }
    seenPackages.add(pkg);

    const enabled = item['enabled'];
    if (typeof enabled !== 'boolean') {
      throw new WispError('STATE_CORRUPT', `${where} 的 ${ptr}/enabled 必须是布尔值`, {
        path: `${ptr}/enabled`,
      });
    }

    const config = validateJsonObject(item['config'], `${ptr}/config`, where);

    const allowMismatch = item['allowVersionMismatch'];
    if (allowMismatch !== undefined && typeof allowMismatch !== 'boolean') {
      throw new WispError(
        'STATE_CORRUPT',
        `${where} 的 ${ptr}/allowVersionMismatch 必须是布尔值`,
        { path: `${ptr}/allowVersionMismatch` },
      );
    }

    plugins.push({
      package: pkg,
      enabled,
      config,
      ...(allowMismatch === undefined ? {} : { allowVersionMismatch: allowMismatch }),
    });
  }

  return {
    version: PLUGINS_CONFIG_VERSION,
    plugins,
  };
}

/** Parse raw JSON text into a strict `PluginsConfigV2`. */
export function parsePluginsConfigV2(
  rawText: string,
  where = 'plugins.json',
): PluginsConfigV2 {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err: unknown) {
    throw new WispError(
      'STATE_CORRUPT',
      `${where} 不是合法 JSON：${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return validatePluginsConfigV2(parsed, where);
}

/**
 * Load `<dataDir>/kernel/plugins.json`.
 * Returns clean `{ version: 2, plugins: [] }` when the file does not exist.
 * Throws `WispError('STATE_CORRUPT', ...)` on corrupt JSON, invalid shape, or `version !== 2`.
 */
export async function loadPluginsConfigV2(dataDir: string): Promise<PluginsConfigV2> {
  const filePath = pluginsConfigPath(dataDir);
  let rawText: string;
  try {
    rawText = await readFile(filePath, 'utf8');
  } catch (err: unknown) {
    const code = (err as { code?: string }).code;
    if (code === 'ENOENT') {
      return emptyPluginsConfigV2();
    }
    throw new WispError(
      'STATE_CORRUPT',
      `无法读取 plugins.json：${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return parsePluginsConfigV2(rawText, 'kernel/plugins.json');
}

/** Atomically persist a validated `PluginsConfigV2` to `<dataDir>/kernel/plugins.json`. */
export async function savePluginsConfigV2(
  dataDir: string,
  config: PluginsConfigV2,
): Promise<void> {
  const validated = validatePluginsConfigV2(config, 'kernel/plugins.json');
  const filePath = pluginsConfigPath(dataDir);
  await mkdir(dirname(filePath), { recursive: true });
  await atomicWriteFile(filePath, `${JSON.stringify(validated, null, 2)}\n`);
}

// ---------------------------------------------------------------------------
// Zero-dependency SemVer Range Matcher
// ---------------------------------------------------------------------------

interface SemverVersion {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly (number | string)[];
}

interface Comparator {
  readonly op: '=' | '>' | '>=' | '<' | '<=';
  readonly version: SemverVersion;
}

const SEMVER_RE =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

const PARTIAL_VER_RE =
  /^v?(\d+|x|X|\*)(?:\.(\d+|x|X|\*)(?:\.(\d+|x|X|\*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)?)?$/;

function parsePrerelease(raw: string | undefined): readonly (number | string)[] | null {
  if (raw === undefined || raw === '') return [];
  const parts = raw.split('.');
  const out: (number | string)[] = [];
  for (const part of parts) {
    if (part === '') return null;
    if (/^\d+$/.test(part)) {
      if (part.length > 1 && part.startsWith('0')) return null;
      const n = Number(part);
      if (!Number.isSafeInteger(n)) return null;
      out.push(n);
    } else {
      out.push(part);
    }
  }
  return out;
}

function parseSemver(input: string): SemverVersion | null {
  const match = SEMVER_RE.exec(input.trim());
  if (match === null) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch)
  ) {
    return null;
  }
  const prerelease = parsePrerelease(match[4]);
  if (prerelease === null) return null;
  return { major, minor, patch, prerelease };
}

function compareSemver(a: SemverVersion, b: SemverVersion): number {
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;

  const ap = a.prerelease;
  const bp = b.prerelease;
  if (ap.length === 0 && bp.length === 0) return 0;
  if (ap.length === 0) return 1;
  if (bp.length === 0) return -1;

  const len = Math.min(ap.length, bp.length);
  for (let i = 0; i < len; i += 1) {
    const ai = ap[i]!;
    const bi = bp[i]!;
    if (ai === bi) continue;
    const aNum = typeof ai === 'number';
    const bNum = typeof bi === 'number';
    if (aNum && !bNum) return -1;
    if (!aNum && bNum) return 1;
    return ai < bi ? -1 : 1;
  }
  if (ap.length !== bp.length) return ap.length < bp.length ? -1 : 1;
  return 0;
}

function isWildcardToken(token: string | undefined): boolean {
  return token === undefined || token === '*' || token === 'x' || token === 'X';
}

function parseNonNegInt(token: string): number | null {
  if (!/^(?:0|[1-9]\d*)$/.test(token)) return null;
  const n = Number(token);
  return Number.isSafeInteger(n) ? n : null;
}

interface ParsedPartial {
  readonly major: number | null;
  readonly minor: number | null;
  readonly patch: number | null;
  readonly prerelease: readonly (number | string)[];
}

function parsePartialVersion(raw: string): ParsedPartial | null {
  const m = PARTIAL_VER_RE.exec(raw);
  if (m === null) return null;

  const rawMajor = m[1];
  const rawMinor = m[2];
  const rawPatch = m[3];
  const rawPre = m[4];

  const major = isWildcardToken(rawMajor) ? null : parseNonNegInt(rawMajor!);
  if (!isWildcardToken(rawMajor) && major === null) return null;

  const minor = isWildcardToken(rawMinor) ? null : parseNonNegInt(rawMinor!);
  if (!isWildcardToken(rawMinor) && minor === null) return null;

  const patch = isWildcardToken(rawPatch) ? null : parseNonNegInt(rawPatch!);
  if (!isWildcardToken(rawPatch) && patch === null) return null;

  if (major === null && (minor !== null || patch !== null)) return null;
  if (minor === null && patch !== null) return null;

  const prerelease = parsePrerelease(rawPre);
  if (prerelease === null) return null;
  if (prerelease.length > 0 && patch === null) return null;

  return { major, minor, patch, prerelease };
}

function makeVersion(
  major: number,
  minor: number,
  patch: number,
  prerelease: readonly (number | string)[] = [],
): SemverVersion {
  return { major, minor, patch, prerelease };
}

/** Expand a single npm range token into 0..2 primitive comparators, or `null` if invalid. */
function expandToken(token: string): readonly Comparator[] | null {
  if (token === '*' || token === 'x' || token === 'X') {
    return [];
  }

  // Caret range: ^x.y.z
  if (token.startsWith('^')) {
    const p = parsePartialVersion(token.slice(1));
    if (p === null) return null;
    if (p.major === null) return [];
    const low = makeVersion(p.major, p.minor ?? 0, p.patch ?? 0, p.prerelease);
    let high: SemverVersion;
    if (p.major > 0) {
      high = makeVersion(p.major + 1, 0, 0);
    } else if (p.minor === null) {
      high = makeVersion(1, 0, 0);
    } else if (p.minor > 0) {
      high = makeVersion(0, p.minor + 1, 0);
    } else if (p.patch === null) {
      high = makeVersion(0, 1, 0);
    } else {
      high = makeVersion(0, 0, p.patch + 1);
    }
    return [
      { op: '>=', version: low },
      { op: '<', version: high },
    ];
  }

  // Tilde range: ~x.y.z
  if (token.startsWith('~')) {
    const p = parsePartialVersion(token.slice(1));
    if (p === null) return null;
    if (p.major === null) return [];
    const low = makeVersion(p.major, p.minor ?? 0, p.patch ?? 0, p.prerelease);
    const high =
      p.minor === null
        ? makeVersion(p.major + 1, 0, 0)
        : makeVersion(p.major, p.minor + 1, 0);
    return [
      { op: '>=', version: low },
      { op: '<', version: high },
    ];
  }

  // Primitive operators: >=, <=, >, <, =
  const opMatch = /^(>=|<=|>|<|=)(.+)$/.exec(token);
  if (opMatch !== null) {
    const op = opMatch[1] as Comparator['op'];
    const p = parsePartialVersion(opMatch[2]!);
    if (p === null) return null;
    if (p.major === null) {
      return op === '>' || op === '<'
        ? [{ op: '<', version: makeVersion(0, 0, 0) }]
        : [];
    }
    if (op === '>=' || op === '<') {
      return [{ op, version: makeVersion(p.major, p.minor ?? 0, p.patch ?? 0, p.prerelease) }];
    }
    if (op === '>') {
      if (p.minor === null) return [{ op: '>=', version: makeVersion(p.major + 1, 0, 0) }];
      if (p.patch === null) return [{ op: '>=', version: makeVersion(p.major, p.minor + 1, 0) }];
      return [{ op: '>', version: makeVersion(p.major, p.minor, p.patch, p.prerelease) }];
    }
    if (op === '<=') {
      if (p.minor === null) return [{ op: '<', version: makeVersion(p.major + 1, 0, 0) }];
      if (p.patch === null) return [{ op: '<', version: makeVersion(p.major, p.minor + 1, 0) }];
      return [{ op: '<=', version: makeVersion(p.major, p.minor, p.patch, p.prerelease) }];
    }
    // op === '='
    if (p.minor === null) {
      return [
        { op: '>=', version: makeVersion(p.major, 0, 0) },
        { op: '<', version: makeVersion(p.major + 1, 0, 0) },
      ];
    }
    if (p.patch === null) {
      return [
        { op: '>=', version: makeVersion(p.major, p.minor, 0) },
        { op: '<', version: makeVersion(p.major, p.minor + 1, 0) },
      ];
    }
    return [{ op: '=', version: makeVersion(p.major, p.minor, p.patch, p.prerelease) }];
  }

  // Bare version or X-range (e.g. `1.2.3`, `1.2.x`, `1.x`, `1.2`)
  const p = parsePartialVersion(token);
  if (p === null) return null;
  if (p.major === null) return [];
  if (p.minor === null) {
    return [
      { op: '>=', version: makeVersion(p.major, 0, 0) },
      { op: '<', version: makeVersion(p.major + 1, 0, 0) },
    ];
  }
  if (p.patch === null) {
    return [
      { op: '>=', version: makeVersion(p.major, p.minor, 0) },
      { op: '<', version: makeVersion(p.major, p.minor + 1, 0) },
    ];
  }
  return [{ op: '=', version: makeVersion(p.major, p.minor, p.patch, p.prerelease) }];
}

function testComparator(current: SemverVersion, comp: Comparator): boolean {
  const cmp = compareSemver(current, comp.version);
  switch (comp.op) {
    case '=':
      return cmp === 0;
    case '>':
      return cmp > 0;
    case '>=':
      return cmp >= 0;
    case '<':
      return cmp < 0;
    case '<=':
      return cmp <= 0;
  }
}

function evaluateAndSet(current: SemverVersion, clause: string): boolean | null {
  const trimmed = clause.trim();
  if (trimmed === '') return true;

  // Normalize spaces right after operators (`>= 1.0.0` -> `>=1.0.0`)
  const normalized = trimmed.replace(/([<>]=?|=|\^|~)\s+/g, '$1');
  const tokens = normalized.split(/\s+/);

  const comparators: Comparator[] = [];
  let hasWildcardOnly = true;

  for (const token of tokens) {
    const expanded = expandToken(token);
    if (expanded === null) return null;
    if (expanded.length > 0) hasWildcardOnly = false;
    for (const c of expanded) {
      comparators.push(c);
    }
  }

  if (hasWildcardOnly) return true;

  for (const comp of comparators) {
    if (!testComparator(current, comp)) return false;
  }

  // Standard npm prerelease gate: a prerelease version only satisfies a comparator set
  // if at least one comparator in the set has a prerelease tag on the same [major,minor,patch].
  if (current.prerelease.length > 0) {
    const allowedPrerelease = comparators.some(
      (c) =>
        c.version.prerelease.length > 0 &&
        c.version.major === current.major &&
        c.version.minor === current.minor &&
        c.version.patch === current.patch,
    );
    if (!allowedPrerelease) return false;
  }

  return true;
}

/**
 * Evaluate whether `currentVersion` satisfies an npm semver `range`.
 *
 * Supports: exact (`x.y.z`), caret (`^x.y.z`), tilde (`~x.y.z`),
 * comparators (`>=`, `<=`, `>`, `<`, `=`), wildcards (`*`, `1.x`, `1.2.x`),
 * whitespace-separated AND ranges (`>=0.1.0 <0.2.0`), and `||` OR groups.
 * Fails closed (`false`) on malformed versions or ranges.
 */
export function satisfiesSemverRange(currentVersion: string, range: string): boolean {
  if (typeof currentVersion !== 'string' || typeof range !== 'string') return false;
  const current = parseSemver(currentVersion);
  if (current === null) return false;

  const trimmedRange = range.trim();
  if (trimmedRange === '' || trimmedRange === '*') return true;

  const orClauses = trimmedRange.split('||');
  let matched = false;
  for (const clause of orClauses) {
    const result = evaluateAndSet(current, clause);
    if (result === null) return false;
    if (result) matched = true;
  }
  return matched;
}
