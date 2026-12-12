/**
 * Pure primitives behind the `fs_*` kernel tools (100% domain-neutral).
 *
 * Everything here is deliberately bounded: `grep` runs regex patterns inside a zero-global
 * `node:vm` context with V8 execution timeouts so catastrophic backtracking is preempted
 * deterministically rather than stalling the host event loop, and listing/read helpers
 * clamp line counts and rendered UTF-8 bytes instead of trusting callers.
 */

import { performance } from 'node:perf_hooks';
import vm from 'node:vm';

/** Clamp a numeric knob into `[min, max]`, falling back when it is not a finite number. */
export function clampInt(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(value)));
}

/**
 * Match a glob against one string, supporting only `*` (any run) and `?` (one char).
 *
 * Deliberately linear two-pointer wildcard matching (`***…x` stays O(n·m)) rather than
 * compiling `*` into backtracking `.*` regular expressions.
 */
export function globMatches(glob: string, value: string): boolean {
  let gi = 0;
  let vi = 0;
  let starAt = -1;
  let markAt = 0;

  while (vi < value.length) {
    const gc = glob[gi];
    if (gc === '?' || (gc !== undefined && gc !== '*' && gc === value[vi])) {
      gi += 1;
      vi += 1;
      continue;
    }
    if (gc === '*') {
      starAt = gi;
      markAt = vi;
      gi += 1;
      continue;
    }
    if (starAt >= 0) {
      gi = starAt + 1;
      markAt += 1;
      vi = markAt;
      continue;
    }
    return false;
  }

  while (glob[gi] === '*') gi += 1;
  return gi === glob.length;
}

/** One numbered slice of a text file. */
export interface VfsSliceResult {
  readonly content: string;
  readonly totalLines: number;
  readonly totalBytes: number;
  readonly startLine: number;
  readonly endLine: number;
  readonly truncated: boolean;
  readonly nextOffset: number | null;
}

/** Knobs accepted by `readVfsSlice`. */
export interface VfsSliceOptions {
  readonly offset?: number;
  readonly limit?: number;
  readonly lineNumbers?: boolean;
}

const DEFAULT_READ_LIMIT = 200;
const MAX_READ_LIMIT = 2000;
/** Hard UTF-8 byte cap for a single `fs_read` rendered slice to prevent event/IPC bloat. */
export const MAX_READ_SLICE_BYTES = 256 * 1024;
const OVERSIZED_LINE_SUFFIX = '… (line truncated)';

/** Split text into lines, treating a trailing newline as "no extra empty line". */
export function splitVfsLines(content: string): string[] {
  if (content === '') return [];
  const normalized = content.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
}

/** UTF-8 byte length helper. */
export function vfsByteLength(content: string): number {
  return Buffer.byteLength(content, 'utf8');
}

function truncateUtf8ToMaxBytes(text: string, maxBytes: number): string {
  const suffixBytes = vfsByteLength(OVERSIZED_LINE_SUFFIX);
  const budget = Math.max(0, maxBytes - suffixBytes);
  if (budget === 0) return OVERSIZED_LINE_SUFFIX;

  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (vfsByteLength(text.slice(0, mid)) <= budget) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  // Avoid splitting a UTF-16 surrogate pair at the boundary.
  if (lo > 0) {
    const code = text.charCodeAt(lo - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      lo -= 1;
    }
  }
  return `${text.slice(0, lo)}${OVERSIZED_LINE_SUFFIX}`;
}

/**
 * Read a 1-based line/offset window out of `content`.
 *
 * Out-of-range `offset` is not an error: it returns empty content plus the real totals,
 * so a caller paging past the end learns the file size instead of getting a throw.
 * `lineNumbers` renders `cat -n` style `  12 | text` prefixes, and rendered output is
 * bounded by both `limit` (1..2000 lines) and `MAX_READ_SLICE_BYTES` (256 KiB).
 */
export function readVfsSlice(content: string, options?: VfsSliceOptions): VfsSliceResult {
  const totalBytes = vfsByteLength(content);
  const lines = splitVfsLines(content);
  const totalLines = lines.length;

  const offset = clampInt(options?.offset, 1, 1, Number.MAX_SAFE_INTEGER);
  const limit = clampInt(options?.limit, DEFAULT_READ_LIMIT, 1, MAX_READ_LIMIT);
  const withLineNumbers = options?.lineNumbers !== false;

  if (totalLines === 0 || offset > totalLines) {
    return {
      content: '',
      totalLines,
      totalBytes,
      startLine: offset,
      endLine: offset - 1,
      truncated: false,
      nextOffset: null,
    };
  }

  const endExclusive = Math.min(totalLines, offset - 1 + limit);
  const rendered: string[] = [];
  let sliceBytes = 0;
  let singleLineTruncated = false;

  for (let i = offset - 1; i < endExclusive; i += 1) {
    const rawLine = lines[i] ?? '';
    const formatted = withLineNumbers
      ? `${String(i + 1).padStart(4, ' ')} | ${rawLine}`
      : rawLine;
    const sepBytes = rendered.length > 0 ? 1 : 0;
    const lineBytes = vfsByteLength(formatted);

    if (rendered.length > 0 && sliceBytes + sepBytes + lineBytes > MAX_READ_SLICE_BYTES) {
      break;
    }
    if (rendered.length === 0 && lineBytes > MAX_READ_SLICE_BYTES) {
      const clipped = truncateUtf8ToMaxBytes(formatted, MAX_READ_SLICE_BYTES);
      rendered.push(clipped);
      sliceBytes = vfsByteLength(clipped);
      singleLineTruncated = true;
      break;
    }
    rendered.push(formatted);
    sliceBytes += sepBytes + lineBytes;
  }

  const endLine = offset - 1 + rendered.length;
  const truncated = endLine < totalLines || singleLineTruncated;

  return {
    content: rendered.join('\n'),
    totalLines,
    totalBytes,
    startLine: offset,
    endLine,
    truncated,
    nextOffset: endLine < totalLines ? endLine + 1 : null,
  };
}

/** Bounds that keep one `grep` sweep from walking an unbounded mount. */
export const GREP_MAX_FILES = 500;
export const GREP_MAX_TOTAL_BYTES = 16 * 1024 * 1024;
export const GREP_MAX_LINE_CHARS = 500;
const GREP_MAX_PATTERN_CHARS = 256;
/** Longest line the regex path will pass into V8 `RegExp.prototype.test`. */
const GREP_MAX_REGEX_LINE_CHARS = 4096;
const GREP_MAX_OUTPUT_BYTES = 256 * 1024;
const DEFAULT_MAX_MATCHES = 30;
const GREP_REGEX_COMPILE_TIMEOUT_MS = 25;
const GREP_REGEX_PER_FILE_TIMEOUT_MS = 50;
const GREP_REGEX_TOTAL_BUDGET_MS = 200;

const COMPILE_REGEX_SCRIPT = new vm.Script('__re = new RegExp(__pattern, __flags);', {
  filename: 'vfs-grep-compile.js',
});

const SCAN_LINES_SCRIPT = new vm.Script(
  [
    '(() => {',
    '  const hits = [];',
    '  let hitLimit = false;',
    '  for (let i = 0; i < __lines.length; i += 1) {',
    '    const line = __lines[i];',
    '    if (line.length > __maxLineChars) continue;',
    '    if (__re.test(line)) {',
    '      if (hits.length >= __remaining) {',
    '        hitLimit = true;',
    '        break;',
    '      }',
    '      hits.push(i);',
    '    }',
    '  }',
    '  return { hits, hitLimit };',
    '})()',
  ].join('\n'),
  { filename: 'vfs-grep-scan.js' },
);

function isVmTimeoutError(err: unknown): boolean {
  if (err === null || typeof err !== 'object') return false;
  const code = (err as { readonly code?: unknown }).code;
  if (code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') return true;
  const msg = (err as { readonly message?: unknown }).message;
  return typeof msg === 'string' && /timed out/i.test(msg);
}

function extractVmErrorMessage(err: unknown): string {
  if (err !== null && typeof err === 'object') {
    const msg = (err as { readonly message?: unknown }).message;
    if (typeof msg === 'string' && msg !== '') return msg;
  }
  return err instanceof Error ? err.message : String(err);
}

/** A single file the grep sweep is allowed to look at. */
export interface VfsGrepSource {
  readonly path: string;
  readonly content: string;
}

/** Knobs accepted by `grepVfsFiles`. */
export interface VfsGrepOptions {
  readonly pattern: string;
  readonly fixedStrings?: boolean;
  readonly ignoreCase?: boolean;
  readonly context?: number;
  readonly beforeContext?: number;
  readonly afterContext?: number;
  readonly maxMatches?: number;
}

/** One matched line with optional surrounding context. */
export interface VfsGrepMatch {
  readonly path: string;
  readonly line: number;
  readonly text: string;
  readonly before: readonly string[];
  readonly after: readonly string[];
}

/** Result of a grep sweep; `truncated` reports any bound that was hit. */
export type VfsGrepResult =
  | {
      readonly ok: true;
      readonly matches: readonly VfsGrepMatch[];
      readonly filesScanned: number;
      readonly filesSkipped: number;
      readonly bytesScanned: number;
      readonly truncated: boolean;
      readonly note?: string;
    }
  | { readonly ok: false; readonly reason: 'invalid-pattern'; readonly message: string };

function truncateLine(line: string): string {
  if (line.length <= GREP_MAX_LINE_CHARS) return line;
  let cut = GREP_MAX_LINE_CHARS;
  const lastCode = line.charCodeAt(cut - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    cut -= 1;
  }
  return `${line.slice(0, cut)}…`;
}

function buildMatch(
  filePath: string,
  lines: readonly string[],
  lineIndex: number,
  beforeContext: number,
  afterContext: number,
): VfsGrepMatch {
  const before: string[] = [];
  for (let k = Math.max(0, lineIndex - beforeContext); k < lineIndex; k += 1) {
    before.push(truncateLine(lines[k] ?? ''));
  }
  const after: string[] = [];
  for (let k = lineIndex + 1; k <= Math.min(lines.length - 1, lineIndex + afterContext); k += 1) {
    after.push(truncateLine(lines[k] ?? ''));
  }
  return {
    path: filePath,
    line: lineIndex + 1,
    text: truncateLine(lines[lineIndex] ?? ''),
    before,
    after,
  };
}

/**
 * Literal-or-regex line scan over a bounded set of files.
 *
 * Non-fixed patterns are compiled without `g`/`y` and executed inside a zero-global
 * `node:vm` isolate with per-file and sweep-wide timeouts, guaranteeing deterministic
 * preemption on catastrophic backtracking without false-positive static heuristics.
 */
export function grepVfsFiles(
  files: readonly VfsGrepSource[],
  options: VfsGrepOptions,
): VfsGrepResult {
  const rawPattern = typeof options.pattern === 'string' ? options.pattern : '';
  if (rawPattern === '') {
    return { ok: false, reason: 'invalid-pattern', message: 'pattern 不能为空' };
  }
  if (rawPattern.length > GREP_MAX_PATTERN_CHARS) {
    return {
      ok: false,
      reason: 'invalid-pattern',
      message: `pattern 长度 ${String(rawPattern.length)} 超过 ${String(GREP_MAX_PATTERN_CHARS)} 上限`,
    };
  }

  const fixed = options.fixedStrings === true;
  const ignoreCase = options.ignoreCase === true;
  const fixedNeedle = fixed ? (ignoreCase ? rawPattern.toLowerCase() : rawPattern) : '';

  let vmBox: vm.Context | null = null;
  if (!fixed) {
    // Compile inside the isolated VM sandbox (validates syntax even when `files` is empty
    // and enforces `GREP_REGEX_COMPILE_TIMEOUT_MS` against pathological pattern compilation).
    vmBox = vm.createContext(Object.create(null) as Record<string, unknown>, {
      codeGeneration: { strings: false, wasm: false },
    });
    vmBox['__pattern'] = rawPattern;
    vmBox['__flags'] = ignoreCase ? 'i' : '';
    vmBox['__maxLineChars'] = GREP_MAX_REGEX_LINE_CHARS;
    try {
      COMPILE_REGEX_SCRIPT.runInContext(vmBox, { timeout: GREP_REGEX_COMPILE_TIMEOUT_MS });
    } catch (err) {
      return {
        ok: false,
        reason: 'invalid-pattern',
        message: isVmTimeoutError(err)
          ? '正则编译超时（疑似异常复杂度），请简化表达式或改用 fixedStrings 纯文本匹配'
          : extractVmErrorMessage(err),
      };
    }
  }

  const sharedContext = clampInt(options.context, 0, 0, 10);
  const beforeContext = clampInt(options.beforeContext, sharedContext, 0, 10);
  const afterContext = clampInt(options.afterContext, sharedContext, 0, 10);
  const maxMatches = clampInt(options.maxMatches, DEFAULT_MAX_MATCHES, 1, 200);

  const matches: VfsGrepMatch[] = [];
  let filesScanned = 0;
  let bytesScanned = 0;
  let outputBytes = 0;
  let vmElapsedMs = 0;
  let truncated = false;
  let note: string | undefined;

  const tryPushMatch = (filePath: string, lines: readonly string[], lineIndex: number): boolean => {
    const match = buildMatch(filePath, lines, lineIndex, beforeContext, afterContext);
    const matchBytes = vfsByteLength(JSON.stringify(match));
    if (matches.length > 0 && outputBytes + matchBytes > GREP_MAX_OUTPUT_BYTES) {
      truncated = true;
      note = `命中结果输出体积达到上限 ${String(GREP_MAX_OUTPUT_BYTES)} 字节`;
      return false;
    }
    matches.push(match);
    outputBytes += matchBytes;
    return true;
  };

  try {
    for (const file of files) {
      if (filesScanned >= GREP_MAX_FILES) {
        truncated = true;
        note = `已扫描文件数达到上限 ${String(GREP_MAX_FILES)}`;
        break;
      }
      const fileBytes = vfsByteLength(file.content);
      if (bytesScanned + fileBytes > GREP_MAX_TOTAL_BYTES) {
        truncated = true;
        note = `已扫描字节数达到上限 ${String(GREP_MAX_TOTAL_BYTES)}`;
        break;
      }
      if (!fixed && vmElapsedMs >= GREP_REGEX_TOTAL_BUDGET_MS) {
        truncated = true;
        note = '正则匹配总耗时达到安全预算，仅返回已扫描文件结果';
        break;
      }

      const lines = splitVfsLines(file.content);
      filesScanned += 1;
      bytesScanned += fileBytes;

      if (fixed) {
        for (let i = 0; i < lines.length; i += 1) {
          const line = lines[i] ?? '';
          const haystack = ignoreCase ? line.toLowerCase() : line;
          if (!haystack.includes(fixedNeedle)) continue;
          if (matches.length >= maxMatches) {
            truncated = true;
            note = `命中数达到上限 ${String(maxMatches)}`;
            break;
          }
          if (!tryPushMatch(file.path, lines, i)) {
            break;
          }
        }
      } else if (vmBox !== null) {
        vmBox['__lines'] = lines;
        vmBox['__remaining'] = Math.max(0, maxMatches - matches.length);
        let vmOutcome: { readonly hits: readonly number[]; readonly hitLimit: boolean };
        const startedAt = performance.now();
        try {
          vmOutcome = SCAN_LINES_SCRIPT.runInContext(vmBox, {
            timeout: GREP_REGEX_PER_FILE_TIMEOUT_MS,
          }) as {
            readonly hits: readonly number[];
            readonly hitLimit: boolean;
          };
        } catch (err) {
          if (isVmTimeoutError(err)) {
            return {
              ok: false,
              reason: 'invalid-pattern',
              message: '正则匹配触发超时保护（疑似灾难性回溯），请简化表达式或改用 fixedStrings 纯文本匹配',
            };
          }
          return {
            ok: false,
            reason: 'invalid-pattern',
            message: extractVmErrorMessage(err),
          };
        } finally {
          vmElapsedMs += performance.now() - startedAt;
          vmBox['__lines'] = undefined;
        }

        const hitIndices = vmOutcome.hits;
        for (let h = 0; h < hitIndices.length; h += 1) {
          const idx = Number(hitIndices[h]);
          if (Number.isInteger(idx) && idx >= 0 && idx < lines.length) {
            if (!tryPushMatch(file.path, lines, idx)) {
              break;
            }
          }
        }
        if (vmOutcome.hitLimit === true && !truncated) {
          truncated = true;
          note = `命中数达到上限 ${String(maxMatches)}`;
        }
      }

      if (truncated) break;
    }
  } finally {
    if (vmBox !== null) {
      vmBox['__lines'] = undefined;
      vmBox['__re'] = undefined;
    }
  }

  const filesSkipped = Math.max(0, files.length - filesScanned);

  return {
    ok: true,
    matches,
    filesScanned,
    filesSkipped,
    bytesScanned,
    truncated,
    ...(note !== undefined ? { note } : {}),
  };
}
