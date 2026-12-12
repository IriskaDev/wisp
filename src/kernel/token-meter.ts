/**
 * Deterministic CJK-aware approximate token estimator (`approx-token-v1`).
 *
 * Design goals:
 *   - Count CJK / wide / fullwidth punctuation / supplementary characters at
 *     `1` unit per code point rather than `3–4` UTF-8 bytes, eliminating ~3x
 *     Chinese budget inflation while staying offline, zero-dependency, and
 *     100% deterministic across platforms.
 *   - Count ASCII / Latin / JSON syntax at `Math.ceil(otherUtf8Bytes / 4)`
 *     so tool schemas and code payloads scale close to real BPE tokenizers.
 *   - Remain sub-additive (`meter(a + b) <= meter(a) + meter(b)`) so summing
 *     per-segment estimates never under-estimates assembled prompt size.
 */

import type { ToolSchema } from '@wisp/plugin-api';

export const APPROX_TOKEN_METER = 'approx-token-v1' as const;

const TOOL_SCHEMA_PER_ITEM_OVERHEAD = 12;

/** Whether a Unicode code point is a CJK, Kana, Hangul, fullwidth, or non-BMP character. */
export function isCjkOrWideCodePoint(cp: number): boolean {
  return (
    (cp >= 0x2e80 && cp <= 0x9fff) ||
    (cp >= 0xac00 && cp <= 0xd7af) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) ||
    (cp >= 0xff00 && cp <= 0xffef) ||
    cp > 0xffff
  );
}

/** Deterministic offline approximation of LLM input tokens (`approx-token-v1`). */
export function estimateApproxTokens(text: string): number {
  if (text.length === 0) return 0;
  let cjkUnits = 0;
  let otherBytes = 0;

  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    if (isCjkOrWideCodePoint(cp)) {
      cjkUnits += 1;
    } else {
      otherBytes += cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : 3;
    }
    i += step;
  }

  return cjkUnits + Math.ceil(otherBytes / 4);
}

/**
 * Truncate `text` safely at code-point boundaries such that
 * `estimateApproxTokens(result) <= maxTokens`.
 */
export function truncateToApproxTokens(text: string, maxTokens: number): string {
  if (
    typeof maxTokens !== 'number' ||
    !Number.isFinite(maxTokens) ||
    maxTokens <= 0 ||
    text.length === 0
  ) {
    return '';
  }
  if (estimateApproxTokens(text) <= maxTokens) return text;

  let out = '';
  let cjkUnits = 0;
  let otherBytes = 0;

  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    const nextCjk = cjkUnits + (isCjkOrWideCodePoint(cp) ? 1 : 0);
    const nextOtherBytes =
      otherBytes +
      (isCjkOrWideCodePoint(cp) ? 0 : cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : 3);
    const nextTotal = nextCjk + Math.ceil(nextOtherBytes / 4);
    if (nextTotal > maxTokens) break;
    cjkUnits = nextCjk;
    otherBytes = nextOtherBytes;
    out += text.slice(i, i + step);
    i += step;
  }

  return out;
}

/** Estimate total prompt tokens occupied by serialized Tool Calling definitions. */
export function estimateToolSchemasTokens(tools: readonly ToolSchema[]): number {
  if (tools.length === 0) return 0;
  let total = 0;
  for (const tool of tools) {
    total += estimateApproxTokens(JSON.stringify(tool)) + TOOL_SCHEMA_PER_ITEM_OVERHEAD;
  }
  return total;
}
