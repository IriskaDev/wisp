/**
 * 纯 TS 确定性中英文检索分词器（零第三方依赖、零具体游戏术语）。
 *
 * 设计依据：docs/prototype/companion-context-memory-design.md §4.1。
 *
 * SQLite FTS5 默认 unicode61 tokenizer 不会对连续中文切词，且将下划线视为分隔符；
 * 写入与查询两侧经过同一确定性函数按原文从左到右单趟切分：
 *   - ASCII 字母数字串（[a-z0-9]+）转为小写词元，与 SQLite unicode61 边界一致；
 *   - 连续 CJK 字符按重叠 2-gram 切分（单字保留单字），以空格拼接；
 *   - 混排文本交错保留中英文词元，避免单一语种占满词元上限饿死另一语种。
 */

const TOKEN_SEGMENT_RE = /[a-z0-9]+|[\u3400-\u9fff\uf900-\ufaff]+/g;

/** 单条文本索引词元上限，防极端超长文本拖慢 FTS5 写入或查询。 */
const MAX_INDEX_TOKENS = 512;
const MAX_QUERY_TOKENS = 32;
const HALF_QUERY_TOKENS = MAX_QUERY_TOKENS / 2;

function isAsciiChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (code >= 0x30 && code <= 0x39) || (code >= 0x61 && code <= 0x7a);
}

/** 把文本转换为供 FTS5 索引的空格分隔词元串（按原文顺序交错保留，含频次供 bm25 计算）。 */
export function tokenizeForIndex(text: string): string {
  if (typeof text !== 'string' || text.trim() === '') return '';
  const lower = text.toLowerCase();
  const tokens: string[] = [];

  for (const m of lower.matchAll(TOKEN_SEGMENT_RE)) {
    const seg = m[0];
    if (seg === '') continue;
    if (isAsciiChar(seg[0]!)) {
      tokens.push(seg);
      if (tokens.length >= MAX_INDEX_TOKENS) return tokens.join(' ');
      continue;
    }
    const chars = [...seg];
    if (chars.length === 1) {
      tokens.push(chars[0]!);
      if (tokens.length >= MAX_INDEX_TOKENS) return tokens.join(' ');
      continue;
    }
    for (let i = 0; i < chars.length - 1; i += 1) {
      tokens.push(`${chars[i]!}${chars[i + 1]!}`);
      if (tokens.length >= MAX_INDEX_TOKENS) return tokens.join(' ');
    }
  }

  return tokens.join(' ');
}

/**
 * 从查询文本提取去重后的检索词元（供 FTS5 OR 查询与无 FTS5 降级扫描共用）。
 * 中英文混排且词元总量超出上限时均衡分配双方配额，避免长英文前缀饿死中文关键词。
 */
export function extractSearchTokens(query: string): readonly string[] {
  if (typeof query !== 'string' || query.trim() === '') return [];
  const lower = query.toLowerCase();
  const asciiTokens: string[] = [];
  const asciiSeen = new Set<string>();
  const cjkTokens: string[] = [];
  const cjkSeen = new Set<string>();

  for (const m of lower.matchAll(TOKEN_SEGMENT_RE)) {
    const seg = m[0];
    if (seg === '') continue;
    if (isAsciiChar(seg[0]!)) {
      if (asciiTokens.length < MAX_QUERY_TOKENS && !asciiSeen.has(seg)) {
        asciiSeen.add(seg);
        asciiTokens.push(seg);
      }
      continue;
    }
    const chars = [...seg];
    if (chars.length === 1) {
      const tok = chars[0]!;
      if (cjkTokens.length < MAX_QUERY_TOKENS && !cjkSeen.has(tok)) {
        cjkSeen.add(tok);
        cjkTokens.push(tok);
      }
      continue;
    }
    for (let i = 0; i < chars.length - 1; i += 1) {
      if (cjkTokens.length >= MAX_QUERY_TOKENS) break;
      const tok = `${chars[i]!}${chars[i + 1]!}`;
      if (!cjkSeen.has(tok)) {
        cjkSeen.add(tok);
        cjkTokens.push(tok);
      }
    }
  }

  if (asciiTokens.length + cjkTokens.length <= MAX_QUERY_TOKENS) {
    return [...asciiTokens, ...cjkTokens];
  }
  const cjkQuota = Math.min(cjkTokens.length, Math.max(HALF_QUERY_TOKENS, MAX_QUERY_TOKENS - asciiTokens.length));
  const asciiQuota = Math.min(asciiTokens.length, MAX_QUERY_TOKENS - cjkQuota);
  return [...asciiTokens.slice(0, asciiQuota), ...cjkTokens.slice(0, cjkQuota)];
}

/** 将词元数组安全拼装为 FTS5 OR 查询表达式（逐词加双引号转义，拒绝语法注入）。 */
export function buildFts5OrQuery(tokens: readonly string[]): string {
  if (tokens.length === 0) return '';
  return tokens
    .slice(0, MAX_QUERY_TOKENS)
    .map((t) => `"${t.replace(/"/g, '""')}"`)
    .join(' OR ');
}

/** 无 FTS5 时的降级命中计数：计算目标文本命中的去重查询词元个数。 */
export function countTokenHits(
  queryTokens: readonly string[],
  targetText: string,
): number {
  if (queryTokens.length === 0 || targetText === '') return 0;
  const targetTokens = new Set(tokenizeForIndex(targetText).split(' '));
  let hits = 0;
  for (const q of queryTokens) {
    if (targetTokens.has(q)) hits += 1;
  }
  return hits;
}
