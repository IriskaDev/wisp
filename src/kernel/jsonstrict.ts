/**
 * 严格 JSON 解析。
 *
 * 标准 `JSON.parse` 会静默接受重复键（后者覆盖前者），而 design.md §2.5 / §4.1
 * 要求「读取时拒绝重复字段」。这里用一个最小递归下降解析器实现：
 *   - 拒绝重复键
 *   - 拒绝尾随内容
 *   - 拒绝非有限数（JSON 语法本身不允许，防御性保留）
 *   - 与 JSON.parse 的产物等价（普通对象 / 数组 / 字符串 / 数字 / 布尔 / null）
 */

import { WispError } from './errors.js';

export function parseStrictJson(text: string, where = 'JSON'): unknown {
  const parser = new StrictParser(text, where);
  const value = parser.parseValue();
  parser.skipWs();
  if (!parser.atEnd()) {
    throw new WispError('STATE_CORRUPT', `${where} 含尾随内容`);
  }
  return value;
}

class StrictParser {
  readonly #text: string;
  readonly #where: string;
  #pos = 0;

  constructor(text: string, where: string) {
    this.#text = text;
    this.#where = where;
  }

  atEnd(): boolean {
    return this.#pos >= this.#text.length;
  }

  skipWs(): void {
    const text = this.#text;
    while (this.#pos < text.length) {
      const ch = text[this.#pos];
      if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
        this.#pos += 1;
      } else {
        break;
      }
    }
  }

  parseValue(): unknown {
    this.skipWs();
    if (this.atEnd()) this.#bad('意外的 EOF');
    const ch = this.#text[this.#pos];
    if (ch === '{') return this.#parseObject();
    if (ch === '[') return this.#parseArray();
    if (ch === '"') return this.#parseString();
    if (ch === 't') return this.#parseLiteral('true', true);
    if (ch === 'f') return this.#parseLiteral('false', false);
    if (ch === 'n') return this.#parseLiteral('null', null);
    return this.#parseNumber();
  }

  #parseObject(): Record<string, unknown> {
    this.#pos += 1; // {
    const out: Record<string, unknown> = {};
    const seen = new Set<string>();
    this.skipWs();
    if (this.#text[this.#pos] === '}') {
      this.#pos += 1;
      return out;
    }
    for (;;) {
      this.skipWs();
      if (this.#text[this.#pos] !== '"') this.#bad('对象键必须是字符串');
      const key = this.#parseString();
      if (seen.has(key)) {
        throw new WispError('STATE_CORRUPT', `${this.#where} 含重复字段：${key}`);
      }
      seen.add(key);
      this.skipWs();
      if (this.#text[this.#pos] !== ':') this.#bad('缺少冒号');
      this.#pos += 1;
      out[key] = this.parseValue();
      this.skipWs();
      const sep = this.#text[this.#pos];
      if (sep === ',') {
        this.#pos += 1;
        continue;
      }
      if (sep === '}') {
        this.#pos += 1;
        return out;
      }
      this.#bad('对象未正确闭合');
    }
  }

  #parseArray(): unknown[] {
    this.#pos += 1; // [
    const out: unknown[] = [];
    this.skipWs();
    if (this.#text[this.#pos] === ']') {
      this.#pos += 1;
      return out;
    }
    for (;;) {
      out.push(this.parseValue());
      this.skipWs();
      const sep = this.#text[this.#pos];
      if (sep === ',') {
        this.#pos += 1;
        continue;
      }
      if (sep === ']') {
        this.#pos += 1;
        return out;
      }
      this.#bad('数组未正确闭合');
    }
  }

  #parseString(): string {
    this.#pos += 1; // "
    let out = '';
    for (;;) {
      if (this.atEnd()) this.#bad('字符串未闭合');
      const ch = this.#text[this.#pos];
      if (ch === '"') {
        this.#pos += 1;
        return out;
      }
      if (ch === '\\') {
        const esc = this.#text[this.#pos + 1];
        this.#pos += 2;
        switch (esc) {
          case '"':
            out += '"';
            break;
          case '\\':
            out += '\\';
            break;
          case '/':
            out += '/';
            break;
          case 'b':
            out += '\b';
            break;
          case 'f':
            out += '\f';
            break;
          case 'n':
            out += '\n';
            break;
          case 'r':
            out += '\r';
            break;
          case 't':
            out += '\t';
            break;
          case 'u': {
            const hex = this.#text.slice(this.#pos, this.#pos + 4);
            if (!/^[0-9a-fA-F]{4}$/.test(hex)) this.#bad('非法 \\u 转义');
            out += String.fromCharCode(Number.parseInt(hex, 16));
            this.#pos += 4;
            break;
          }
          default:
            this.#bad('非法转义');
        }
        continue;
      }
      // 控制字符必须转义
      if (ch !== undefined && ch.charCodeAt(0) < 0x20) {
        this.#bad('字符串含未转义控制字符');
      }
      out += ch;
      this.#pos += 1;
    }
  }

  #parseLiteral<T>(text: string, value: T): T {
    if (this.#text.slice(this.#pos, this.#pos + text.length) !== text) {
      this.#bad(`非法字面量，期望 ${text}`);
    }
    this.#pos += text.length;
    return value;
  }

  #parseNumber(): number {
    const re = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
    re.lastIndex = this.#pos;
    const m = re.exec(this.#text);
    if (m === null) this.#bad('非法数字');
    this.#pos += m[0].length;
    const value = Number(m[0]);
    if (!Number.isFinite(value)) this.#bad('非有限数');
    return value;
  }

  #bad(message: string): never {
    throw new WispError(
      'STATE_CORRUPT',
      `${this.#where} 解析失败：${message}（偏移 ${this.#pos}）`,
    );
  }
}
