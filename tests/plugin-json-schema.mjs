/**
 * 受限 JSON Schema 校验器测试（`@wisp/plugin-api` 契约层）。
 *
 * 重点验证：
 *   - 未知关键字必须编译失败（不能静默忽略）
 *   - 数值拒绝 NaN / Infinity / 非安全整数
 *   - 诊断路径用 RFC 6901
 */

import assert from 'node:assert';

import {
  compileSchema,
  validateValue,
  jsonByteSize,
  stableStringify,
} from '@wisp/plugin-api';
import { check, summary, exitCodeForFailures } from './lib/harness.mjs';

/** 用 harness 的 check 记录断言。 */
function assertOk(name, fn) {
  try {
    fn();
    check(name, true, '');
  } catch (err) {
    check(name, false, err.message);
  }
}

/** 编译 + 校验的便捷封装。 */
function validate(schema, value) {
  const c = compileSchema(schema);
  assert.ok(c.ok, `Schema 编译失败：${c.ok ? '' : c.message}`);
  return validateValue(c.compiled, value);
}

// ---- 编译期：未知关键字 ----

assertOk('未知关键字编译失败', () => {
  const r = compileSchema({ type: 'string', $ref: '#/x' });
  assert.equal(r.ok, false);
  assert.match(r.message, /不支持的 Schema 关键字：\$ref/);
});

assertOk('patternProperties 也不支持', () => {
  const r = compileSchema({ type: 'object', patternProperties: {} });
  assert.equal(r.ok, false);
});

assertOk('已知关键字全部可用', () => {
  const r = compileSchema({
    type: ['object', 'null'],
    properties: {
      a: { type: 'string', minLength: 1, maxLength: 5, title: 't', description: 'd', default: 'x' },
      b: { type: 'integer', minimum: 0, maximum: 10 },
      c: { type: 'array', items: { type: 'number' }, minItems: 0, maxItems: 3 },
      d: { enum: ['x', 'y'] },
      e: { const: 42 },
      p: { type: 'string', writeOnly: true },
    },
    required: ['a'],
    additionalProperties: false,
  });
  assert.equal(r.ok, true);
});

// ---- 类型 ----

assertOk('type 单值匹配', () => {
  assert.deepEqual(validate({ type: 'string' }, 'x'), []);
  assert.equal(validate({ type: 'string' }, 1).length, 1);
});

assertOk('type 多值匹配 nullable', () => {
  const s = { type: ['string', 'null'] };
  assert.deepEqual(validate(s, 'x'), []);
  assert.deepEqual(validate(s, null), []);
  assert.equal(validate(s, 1).length, 1);
});

assertOk('integer 拒绝小数', () => {
  assert.deepEqual(validate({ type: 'integer' }, 5), []);
  assert.equal(validate({ type: 'integer' }, 5.5).length, 1);
});

assertOk('number 拒绝 NaN 与 Infinity', () => {
  assert.equal(validate({ type: 'number' }, NaN).length, 1);
  assert.equal(validate({ type: 'number' }, Infinity).length, 1);
});

assertOk('integer 拒绝超出安全整数范围', () => {
  assert.equal(validate({ type: 'integer' }, Number.MAX_SAFE_INTEGER + 1).length, 1);
});

// ---- const / enum ----

assertOk('const 精确匹配', () => {
  assert.deepEqual(validate({ const: 'schema-v2' }, 'schema-v2'), []);
  assert.equal(validate({ const: 'schema-v2' }, 'schema-v1').length, 1);
});

assertOk('const 对象深比较', () => {
  assert.deepEqual(validate({ const: { a: [1, 2] } }, { a: [1, 2] }), []);
  assert.equal(validate({ const: { a: [1, 2] } }, { a: [1, 3] }).length, 1);
});

assertOk('enum 成员匹配', () => {
  const s = { enum: ['offline', 'microsoft'] };
  assert.deepEqual(validate(s, 'offline'), []);
  assert.equal(validate(s, 'other').length, 1);
});

// ---- oneOf ----

assertOk('oneOf 恰好匹配一个分支', () => {
  const s = { oneOf: [{ type: 'string' }, { type: 'number' }] };
  assert.deepEqual(validate(s, 'x'), []);
  assert.deepEqual(validate(s, 1), []);
  assert.equal(validate(s, true).length, 1);
});

assertOk('oneOf 匹配多个分支时报错', () => {
  const s = { oneOf: [{ type: 'string' }, { type: ['string', 'number'] }] };
  const d = validate(s, 'x');
  assert.equal(d.length, 1);
  assert.match(d[0].message, /恰好匹配 1 个分支/);
});

// ---- 字符串长度（按 code point） ----

assertOk('maxLength 按 Unicode 标量计数', () => {
  const s = { type: 'string', maxLength: 1 };
  assert.deepEqual(validate(s, '😀'), []);
  assert.equal(validate(s, '😀😀').length, 1);
});

// ---- 对象 ----

assertOk('required 报出缺失字段', () => {
  const s = { type: 'object', required: ['host', 'port'] };
  const d = validate(s, { host: 'a' });
  assert.equal(d.length, 1);
  assert.match(d[0].path, /port/);
});

assertOk('additionalProperties: false 拒绝额外字段', () => {
  const s = { type: 'object', properties: { a: { type: 'string' } }, additionalProperties: false };
  assert.deepEqual(validate(s, { a: 'x' }), []);
  const d = validate(s, { a: 'x', b: 1 });
  assert.equal(d.length, 1);
  assert.match(d[0].message, /不允许的额外字段/);
});

assertOk('additionalProperties 作为 Schema 时校验未知字段', () => {
  const s = { type: 'object', properties: {}, additionalProperties: { type: 'number' } };
  assert.deepEqual(validate(s, { a: 1, b: 2 }), []);
  assert.equal(validate(s, { a: 'x' }).length, 1);
});

assertOk('嵌套属性的诊断路径是 RFC 6901', () => {
  const s = {
    type: 'object',
    properties: { 'a/b': { type: 'object', properties: { 'c~d': { type: 'number' } } } },
  };
  const d = validate(s, { 'a/b': { 'c~d': 'x' } });
  assert.equal(d.length, 1);
  assert.equal(d[0].path, '/a~1b/c~0d');
});

// ---- 数组 ----

assertOk('数组 items 逐个校验', () => {
  const s = { type: 'array', items: { type: 'integer' } };
  assert.deepEqual(validate(s, [1, 2, 3]), []);
  const d = validate(s, [1, 'x']);
  assert.equal(d.length, 1);
  assert.equal(d[0].path, '/1');
});

assertOk('minItems / maxItems', () => {
  const s = { type: 'array', minItems: 1, maxItems: 2 };
  assert.equal(validate(s, []).length, 1);
  assert.equal(validate(s, [1, 2, 3]).length, 1);
  assert.deepEqual(validate(s, [1]), []);
});

// ---- 数值范围 ----

assertOk('minimum / maximum', () => {
  const s = { type: 'integer', minimum: 1, maximum: 65535 };
  assert.deepEqual(validate(s, 25565), []);
  assert.equal(validate(s, 0).length, 1);
  assert.equal(validate(s, 70000).length, 1);
});

// ---- 工具函数 ----

assertOk('jsonByteSize 计算 UTF-8 字节数', () => {
  assert.equal(jsonByteSize('abc'), 5); // 引号2 + abc3
  assert.equal(jsonByteSize('中'), 5); // 引号2 + 中文3
  assert.equal(jsonByteSize(null), 4); // "null"
});

assertOk('stableStringify 键排序稳定', () => {
  assert.equal(stableStringify({ b: 1, a: 2 }), '{"a":2,"b":1}');
  assert.equal(stableStringify({ a: 2, b: 1 }), '{"a":2,"b":1}');
});

assertOk('stableStringify 处理嵌套数组', () => {
  assert.equal(stableStringify([{ b: 1, a: 2 }]), '[{"a":2,"b":1}]');
});

// ---- 插件配置形状与开放 kind ----

assertOk('插件配置 Schema 可编译并通过', () => {
  const schema = {
    type: 'object',
    required: ['pluginId', 'kind', 'configSchemaVersion'],
    additionalProperties: false,
    properties: {
      pluginId: { type: 'string', minLength: 1 },
      kind: { type: 'string', minLength: 1 }, // 开放，不是 enum
      configSchemaVersion: { const: 2 },
      connectionProfileSchema: { type: 'object' },
    },
  };
  const c = compileSchema(schema);
  assert.ok(c.ok);
  const d = validateValue(c.compiled, {
    pluginId: 'p',
    kind: 'game-control',
    configSchemaVersion: 2,
    connectionProfileSchema: {},
  });
  assert.deepEqual(d, []);
});

assertOk('kind 不做封闭枚举（任意非空字符串都通过）', () => {
  const schema = { type: 'object', properties: { kind: { type: 'string', minLength: 1 } } };
  assert.deepEqual(validate(schema, { kind: 'voice' }), []);
  assert.deepEqual(validate(schema, { kind: 'game-control' }), []);
  assert.equal(validate(schema, { kind: '' }).length, 1);
});

// ---- 汇总 ----

summary('受限 JSON Schema');
process.exit(exitCodeForFailures());
