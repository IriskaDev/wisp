/**
 * Restricted JSON Schema compiler and validator.
 *
 * Disciplines:
 *   - Unknown keywords fail at compile time (never silently ignored).
 *   - Supports only the explicitly listed keyword subset.
 *   - Numeric constraints must be finite safe integers; rejects NaN / Infinity.
 *   - Validation diagnostics use RFC 6901 JSON Pointer paths.
 */

import { Buffer } from 'node:buffer';

/** Arbitrary JSON value. Domain schemas narrow this further. */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** JSON Schema document (restricted subset enforced by compileSchema). */
export type JsonSchema = { [key: string]: Json };

/** Compiled schema handle. */
export interface CompiledSchema {
  readonly raw: JsonSchema;
}

/** Schema compilation failure. */
export interface SchemaCompileError {
  readonly ok: false;
  readonly path: string;
  readonly message: string;
}

/** Schema compilation success. */
export interface SchemaCompileOk {
  readonly ok: true;
  readonly compiled: CompiledSchema;
}

export type SchemaCompileResult = SchemaCompileOk | SchemaCompileError;

/** Single validation diagnostic with RFC 6901 JSON Pointer path. */
export interface SchemaDiagnostic {
  readonly path: string;
  readonly message: string;
}

/**
 * Supported keyword subset.
 * Intentionally minimal so every keyword has unambiguous runtime semantics.
 */
const SUPPORTED_KEYWORDS = new Set([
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

/** Supported `format` hints for string schema fields. */
const SUPPORTED_SCHEMA_FORMATS = new Set(['acp-profile']);

/** Supported JSON Schema type names. */
const SUPPORTED_TYPES = new Set([
  'null',
  'boolean',
  'number',
  'integer',
  'string',
  'array',
  'object',
]);

const compileCache = new WeakMap<object, SchemaCompileResult>();

/** Compile and cache a restricted JSON Schema. */
export function compileSchema(schema: JsonSchema): SchemaCompileResult {
  const cached = compileCache.get(schema);
  if (cached) return cached;

  const errors: SchemaDiagnostic[] = [];
  validateSchemaShape(schema, '#', errors);

  const result: SchemaCompileResult =
    errors.length > 0
      ? {
          ok: false,
          path: errors[0]?.path ?? '#',
          message: errors.map((e) => `${e.path}: ${e.message}`).join('; '),
        }
      : { ok: true, compiled: { raw: schema } };

  compileCache.set(schema, result);
  return result;
}

function validateSchemaShape(node: Json, path: string, errors: SchemaDiagnostic[]): void {
  if (node === null || typeof node !== 'object' || Array.isArray(node)) {
    errors.push({ path, message: 'Schema 必须是对象' });
    return;
  }

  const obj = node as Record<string, Json>;

  for (const key of Object.keys(obj)) {
    if (!SUPPORTED_KEYWORDS.has(key)) {
      errors.push({ path: `${path}/${escapePointer(key)}`, message: `不支持的 Schema 关键字：${key}` });
    }
  }

  // type
  if ('type' in obj) {
    const t = obj['type'];
    const types = Array.isArray(t) ? t : [t];
    if (types.length === 0) {
      errors.push({ path: `${path}/type`, message: 'type 不能为空数组' });
    }
    for (const item of types) {
      if (typeof item !== 'string' || !SUPPORTED_TYPES.has(item)) {
        errors.push({ path: `${path}/type`, message: `不支持的 type：${String(item)}` });
      }
    }
  }

  // properties
  if ('properties' in obj) {
    const props = obj['properties'];
    if (props === null || typeof props !== 'object' || Array.isArray(props)) {
      errors.push({ path: `${path}/properties`, message: 'properties 必须是对象' });
    } else {
      for (const [name, sub] of Object.entries(props as Record<string, Json>)) {
        validateSchemaShape(sub, `${path}/properties/${escapePointer(name)}`, errors);
      }
    }
  }

  // required
  if ('required' in obj) {
    const req = obj['required'];
    if (!Array.isArray(req) || req.some((x) => typeof x !== 'string')) {
      errors.push({ path: `${path}/required`, message: 'required 必须是字符串数组' });
    }
  }

  // additionalProperties
  if ('additionalProperties' in obj) {
    const ap = obj['additionalProperties'];
    if (typeof ap !== 'boolean') {
      validateSchemaShape(ap as Json, `${path}/additionalProperties`, errors);
    }
  }

  // items
  if ('items' in obj) {
    validateSchemaShape(obj['items'] as Json, `${path}/items`, errors);
  }

  // oneOf
  if ('oneOf' in obj) {
    const branches = obj['oneOf'];
    if (!Array.isArray(branches) || branches.length === 0) {
      errors.push({ path: `${path}/oneOf`, message: 'oneOf 必须是非空数组' });
    } else {
      branches.forEach((b, i) => validateSchemaShape(b, `${path}/oneOf/${i}`, errors));
    }
  }

  // writeOnly
  if ('writeOnly' in obj && typeof obj['writeOnly'] !== 'boolean') {
    errors.push({ path: `${path}/writeOnly`, message: 'writeOnly 必须是布尔值' });
  }

  // format
  if ('format' in obj) {
    const fmt = obj['format'];
    if (typeof fmt !== 'string' || !SUPPORTED_SCHEMA_FORMATS.has(fmt)) {
      errors.push({ path: `${path}/format`, message: `不支持的 format：${String(fmt)}` });
    }
  }

  // Numeric constraints must be finite safe integers.
  for (const key of ['minLength', 'maxLength', 'minimum', 'maximum', 'minItems', 'maxItems']) {
    if (key in obj) {
      const v = obj[key];
      if (typeof v !== 'number' || !Number.isSafeInteger(v)) {
        errors.push({ path: `${path}/${key}`, message: `${key} 必须是有限安全整数` });
      }
    }
  }
}

/** RFC 6901 JSON Pointer escaping. */
function escapePointer(s: string): string {
  return s.replace(/~/g, '~0').replace(/\//g, '~1');
}

/** Validate a JSON value against a compiled schema. Empty array means valid. */
export function validateValue(compiled: CompiledSchema, value: Json): SchemaDiagnostic[] {
  const diagnostics: SchemaDiagnostic[] = [];
  validateAgainst(compiled.raw, value, '', diagnostics);
  return diagnostics;
}

function validateAgainst(schema: Json, value: Json, path: string, out: SchemaDiagnostic[]): void {
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) return;
  const s = schema as Record<string, Json>;

  // const
  if ('const' in s) {
    if (!jsonEqual(value, s['const'] as Json)) {
      out.push({ path: path || '/', message: `期望常量 ${JSON.stringify(s['const'])}` });
      return;
    }
  }

  // enum
  if ('enum' in s) {
    const allowed = s['enum'];
    if (!Array.isArray(allowed) || !allowed.some((a) => jsonEqual(value, a))) {
      out.push({ path: path || '/', message: '不在枚举范围内' });
      return;
    }
  }

  // oneOf: must match exactly one branch
  if ('oneOf' in s) {
    const branches = s['oneOf'];
    if (Array.isArray(branches)) {
      let matches = 0;
      for (const b of branches) {
        const sub: SchemaDiagnostic[] = [];
        validateAgainst(b, value, path, sub);
        if (sub.length === 0) matches += 1;
      }
      if (matches !== 1) {
        out.push({ path: path || '/', message: `oneOf 期望恰好匹配 1 个分支，实际 ${matches}` });
        return;
      }
    }
  }

  // type
  if ('type' in s) {
    const types = Array.isArray(s['type']) ? s['type'] : [s['type']];
    const matched = types.some((t) => typeMatches(t as string, value));
    if (!matched) {
      out.push({ path: path || '/', message: `类型不匹配，期望 ${types.join('|')}` });
      return;
    }
  }

  // string length (Unicode scalar values)
  if (typeof value === 'string') {
    const len = [...value].length;
    const min = s['minLength'];
    const max = s['maxLength'];
    if (typeof min === 'number' && len < min) {
      out.push({ path: path || '/', message: `字符串长度 ${len} < ${min}` });
    }
    if (typeof max === 'number' && len > max) {
      out.push({ path: path || '/', message: `字符串长度 ${len} > ${max}` });
    }
  }

  // number range (also reject non-finite numbers even when type wasn't explicitly constrained)
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      out.push({ path: path || '/', message: '数值必须是有限数' });
      return;
    }
    const min = s['minimum'];
    const max = s['maximum'];
    if (typeof min === 'number' && value < min) {
      out.push({ path: path || '/', message: `数值 ${value} < ${min}` });
    }
    if (typeof max === 'number' && value > max) {
      out.push({ path: path || '/', message: `数值 ${value} > ${max}` });
    }
  }

  // array
  if (Array.isArray(value)) {
    const minItems = s['minItems'];
    const maxItems = s['maxItems'];
    if (typeof minItems === 'number' && value.length < minItems) {
      out.push({ path: path || '/', message: `数组长度 ${value.length} < ${minItems}` });
    }
    if (typeof maxItems === 'number' && value.length > maxItems) {
      out.push({ path: path || '/', message: `数组长度 ${value.length} > ${maxItems}` });
    }
    if ('items' in s) {
      value.forEach((item, i) => validateAgainst(s['items'] as Json, item, `${path}/${i}`, out));
    }
  }

  // object
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, Json>;
    const props = s['properties'];
    const propMap: Record<string, Json> =
      props !== null && typeof props === 'object' && !Array.isArray(props)
        ? (props as Record<string, Json>)
        : {};

    if ('required' in s && Array.isArray(s['required'])) {
      for (const key of s['required']) {
        if (typeof key === 'string' && !(key in obj)) {
          out.push({ path: `${path}/${escapePointer(key)}`, message: '缺少必填字段' });
        }
      }
    }

    for (const [key, subSchema] of Object.entries(propMap)) {
      if (key in obj) {
        validateAgainst(subSchema, obj[key] as Json, `${path}/${escapePointer(key)}`, out);
      }
    }

    if ('additionalProperties' in s) {
      const ap = s['additionalProperties'];
      for (const key of Object.keys(obj)) {
        if (key in propMap) continue;
        if (ap === false) {
          out.push({ path: `${path}/${escapePointer(key)}`, message: '不允许的额外字段' });
        } else if (ap !== true) {
          validateAgainst(ap as Json, obj[key] as Json, `${path}/${escapePointer(key)}`, out);
        }
      }
    }
  }
}

function typeMatches(t: string, value: Json): boolean {
  switch (t) {
    case 'null':
      return value === null;
    case 'boolean':
      return typeof value === 'boolean';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return typeof value === 'number' && Number.isSafeInteger(value);
    case 'string':
      return typeof value === 'string';
    case 'array':
      return Array.isArray(value);
    case 'object':
      return value !== null && typeof value === 'object' && !Array.isArray(value);
    default:
      return false;
  }
}

function jsonEqual(a: Json, b: Json): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  if (typeof a !== typeof b) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    return a.every((x, i) => jsonEqual(x, b[i] as Json));
  }
  if (typeof a === 'object' && typeof b === 'object') {
    const ak = Object.keys(a as object);
    const bk = Object.keys(b as object);
    if (ak.length !== bk.length) return false;
    return ak.every(
      (k) =>
        k in (b as Record<string, Json>) &&
        jsonEqual((a as Record<string, Json>)[k] as Json, (b as Record<string, Json>)[k] as Json),
    );
  }
  return false;
}

/** UTF-8 byte length of the JSON-serialized value. */
export function jsonByteSize(value: Json): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

/**
 * 判断一份根 Schema 是否用 `properties` **封闭**了对象形状，并给出声明键集合。
 *
 * 用途：调用方要判断「某个键算不算未声明」时（例如启动期剥离陈旧配置键、
 * 写入期拒绝拼错字段名、实体配置清洗），必须先问这里，而不是自己拿
 * `properties` 去比。
 *
 * 为什么放在本文件：插件配置与游玩配置两条链路都要这份判定。放在其中一侧会让
 * 另一侧反向依赖；复制两份必然漂移（评审已抓到过一次「修了这边漏了那边」）。
 * 与 `SUPPORTED_KEYWORDS` 同文件维护，将来给 Schema 增删关键字时不会漏改。
 *
 * 三种情形判为**不封闭**（调用方应原样放行）：
 *   - `properties` 不存在 —— 没有可参照的字段清单；
 *   - `properties` 为空对象 —— 作者没声明任何字段，剥与不剥都无依据；
 *   - 根声明 `additionalProperties: true` 或子 schema —— 作者**显式**允许额外键
 *     （常见写法 `{type:'object', additionalProperties:{type:'string'}}` 表达自由字典）。
 *     对这种 Schema 做剥离/拒绝会把它整份配置清空，故障表现极隐蔽。
 */
export function closedRootProperties(
  schema: JsonSchema | null | undefined,
): { readonly closed: true; readonly declared: ReadonlySet<string> } | { readonly closed: false } {
  if (schema === null || schema === undefined || typeof schema !== 'object') {
    return { closed: false };
  }

  const rawProps = schema['properties'];
  if (rawProps === null || typeof rawProps !== 'object' || Array.isArray(rawProps)) {
    return { closed: false };
  }
  const declared = new Set(Object.keys(rawProps as Record<string, Json>));
  if (declared.size === 0) return { closed: false };

  const ap = schema['additionalProperties'];
  if (ap === true) return { closed: false };
  if (ap !== null && ap !== undefined && typeof ap === 'object' && !Array.isArray(ap)) {
    // 子 schema 形式的 additionalProperties：作者要的是自由字典，放行
    return { closed: false };
  }
  return { closed: true, declared };
}

/** Deterministic JSON serialization with sorted object keys. */
export function stableStringify(value: Json): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: Json): Json {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, Json> = {};
    for (const k of Object.keys(value).sort()) {
      out[k] = sortKeys((value as Record<string, Json>)[k] as Json);
    }
    return out;
  }
  return value;
}
