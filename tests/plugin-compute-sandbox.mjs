/**
 * Unit & security verification for `@wisp/plugin-compute` (`run_js`).
 *
 * Covers:
 *   1. All supported JS authoring styles (expression, object literal, arrow function,
 *      named function, multi-statement with return / main(), console.log-only).
 *   2. Realistic MC 3D coordinate & building/crafting material math with `input`.
 *   3. Zero-escape sandbox security (blocks `process`, `require`, `fetch`, `eval`,
 *      `Function`, prototype-chain constructor escapes, and `import()`).
 *   4. Async / Promise rejection, infinite loop hard timeout termination (< 1500ms),
 *      oversized result rejection, and console log truncation.
 *   5. Cordis plugin lifecycle: tool registration (`mode: 'read'`, `loops: ['main']`),
 *      JSON schema validation, prompt section registration, and clean fiber disposal.
 */

import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { Context } from '@deepseek-ai/cordis';
import { compileSchema, validateValue } from '@wisp/plugin-api';

import { check, eq, exitCodeForFailures, summary } from './lib/harness.mjs';

const testsDir = dirname(fileURLToPath(import.meta.url));
const distBase = process.env.WISP_DIST
  ? process.env.WISP_DIST.startsWith('file://')
    ? fileURLToPath(process.env.WISP_DIST)
    : resolve(process.env.WISP_DIST)
  : resolve(testsDir, '../dist');

const computePluginUrl = pathToFileURL(
  resolve(distBase, 'builtin-plugins/compute/index.js'),
).href;
const computeMod = await import(computePluginUrl);
const { runSandboxedJs, COMPUTE_TOOL_NAME, COMPUTE_SECTION_NAME } = computeMod;
const computePlugin = computeMod.default;

async function assertOkAsync(label, fn) {
  try {
    await fn();
    check(label, true, 'ok');
  } catch (err) {
    check(label, false, err instanceof Error ? err.message : String(err));
  }
}

await assertOkAsync('1a. bare expression & Math', async () => {
  const res = await runSandboxedJs({ code: 'Math.hypot(3, 4)' });
  eq('ok', res.ok, true);
  eq('hasReturnValue', res.hasReturnValue, true);
  eq('result', res.result, 5);
});

await assertOkAsync('1b. object literal expression', async () => {
  const res = await runSandboxedJs({
    code: '{ sum: input.a + input.b, dist: Math.round(Math.hypot(input.dx, input.dz)) }',
    input: { a: 12, b: 30, dx: 9, dz: 12 },
  });
  eq('ok', res.ok, true);
  assert.deepEqual(res.result, { sum: 42, dist: 15 });
});

await assertOkAsync('1c. arrow function with input', async () => {
  const res = await runSandboxedJs({
    code: '(input) => input.width * input.height',
    input: { width: 5, height: 4 },
  });
  eq('ok', res.ok, true);
  eq('result', res.result, 20);
});

await assertOkAsync('1d. named function declaration', async () => {
  const res = await runSandboxedJs({
    code: 'function calc(input) { return input.logs * 4; }',
    input: { logs: 14 },
  });
  eq('ok', res.ok, true);
  eq('result', res.result, 56);
});

await assertOkAsync('1e. multi-statement body with return & main()', async () => {
  const res1 = await runSandboxedJs({
    code: `
      const base = input.w * input.d;
      const wall = (2 * (input.w + input.d) - 4) * (input.h - 1);
      return { floor: base, roof: base, wall, total: base * 2 + wall };
    `,
    input: { w: 5, h: 4, d: 5 },
  });
  eq('stmt ok', res1.ok, true);
  assert.deepEqual(res1.result, { floor: 25, roof: 25, wall: 48, total: 98 });

  const res2 = await runSandboxedJs({
    code: `
      function planksPerLog(n) { return n * 4; }
      function main(inp) { return planksPerLog(inp.logs) - inp.needed; }
    `,
    input: { logs: 10, needed: 28 },
  });
  eq('main ok', res2.ok, true);
  eq('main result', res2.result, 12);
});

await assertOkAsync('1f. console.log-only script without return value', async () => {
  const res = await runSandboxedJs({
    code: 'const x = 7 * 6; console.log("answer =", x);',
  });
  eq('ok', res.ok, true);
  eq('hasReturnValue', res.hasReturnValue, false);
  eq('result', res.result, null);
  assert.deepEqual(res.logs, ['answer = 42']);
});

await assertOkAsync('2. realistic MC building & coordinate calculation', async () => {
  const res = await runSandboxedJs({
    code: `
      const { x, y, z, w, h, d, doorFace } = input;
      const walls = 2 * (w + d) * (h - 2) - 2; // subtract 2 blocks for door opening
      const floorRoof = 2 * w * d;
      const totalBlocks = walls + floorRoof;
      const logsNeeded = Math.ceil(totalBlocks / 4);
      const portalNether = { x: Math.floor(x / 8), y, z: Math.floor(z / 8) };
      return { totalBlocks, logsNeeded, portalNether, doorFace };
    `,
    input: { x: 104, y: 64, z: -24, w: 5, h: 4, d: 5, doorFace: 'south' },
  });
  eq('ok', res.ok, true);
  assert.deepEqual(res.result, {
    totalBlocks: 88,
    logsNeeded: 22,
    portalNether: { x: 13, y: 64, z: -3 },
    doorFace: 'south',
  });
});

await assertOkAsync('3. security isolation blocks host globals, eval, Function, import, async', async () => {
  const probeGlobals = await runSandboxedJs({
    code: `({
      proc: typeof process,
      req: typeof require,
      buf: typeof Buffer,
      fet: typeof fetch,
      imp: typeof importScripts
    })`,
  });
  eq('globals ok', probeGlobals.ok, true);
  assert.deepEqual(probeGlobals.result, {
    proc: 'undefined',
    req: 'undefined',
    buf: 'undefined',
    fet: 'undefined',
    imp: 'undefined',
  });

  const escapeThis = await runSandboxedJs({
    code: 'return this.constructor.constructor("return process")()',
  });
  eq('this escape blocked', escapeThis.ok, false);

  const escapeProto = await runSandboxedJs({
    code: 'return ({}).constructor.constructor("return process")()',
  });
  eq('proto Function escape blocked', escapeProto.ok, false);

  const evalBlocked = await runSandboxedJs({ code: 'return eval("1 + 1")' });
  eq('eval blocked', evalBlocked.ok, false);

  const newFnBlocked = await runSandboxedJs({ code: 'return new Function("return 2")()' });
  eq('new Function blocked', newFnBlocked.ok, false);

  const dynImportBlocked = await runSandboxedJs({ code: 'return import("node:fs")' });
  eq('dynamic import blocked', dynImportBlocked.ok, false);

  const promiseRejected = await runSandboxedJs({ code: 'Promise.resolve(123)' });
  eq('promise rejected', promiseRejected.ok, false);
  assert.ok(promiseRejected.error?.includes('同步纯计算'), `unexpected error: ${promiseRejected.error}`);
});

await assertOkAsync('4. DoS timeout termination, result size cap & log cap', async () => {
  const t0 = Date.now();
  const loopRes = await runSandboxedJs({
    code: 'while (true) {}',
    timeoutMs: 200,
  });
  const elapsed = Date.now() - t0;
  eq('infinite loop ok=false', loopRes.ok, false);
  assert.ok(elapsed < 1500, `infinite loop took too long: ${elapsed}ms`);

  const bigRes = await runSandboxedJs({ code: '"x".repeat(20000)' });
  eq('oversized result rejected', bigRes.ok, false);
  assert.ok(bigRes.error?.includes('8192'), `unexpected bigRes error: ${bigRes.error}`);

  const spamLogs = await runSandboxedJs({
    code: 'for (let i = 0; i < 60; i++) console.log("line", i); return "done";',
  });
  eq('spamLogs ok', spamLogs.ok, true);
  eq('spamLogs result', spamLogs.result, 'done');
  eq('spamLogs truncated', spamLogs.logsTruncated, true);
  assert.ok(spamLogs.logs.length <= 32, 'logs should be capped at 32 entries');
});

await assertOkAsync('5. Cordis plugin mounts run_js tool, schema & prompt section cleanly', async () => {
  const root = new Context();
  const tools = new Map();
  const sections = new Map();

  root.provide('tools', {
    register(tool) {
      tools.set(tool.name, tool);
      return () => {
        if (tools.get(tool.name) === tool) tools.delete(tool.name);
      };
    },
    restrict() {
      return () => {};
    },
    addGuard() {
      return () => {};
    },
  });
  root.provide('prompts', {
    section(sec) {
      sections.set(sec.name, sec);
      return () => {
        if (sections.get(sec.name) === sec) sections.delete(sec.name);
      };
    },
    dynamic() {
      return () => {};
    },
  });

  const fork = root.plugin(computePlugin);
  await fork;

  const tool = tools.get(COMPUTE_TOOL_NAME);
  assert.ok(tool, 'run_js tool should be registered');
  eq('tool mode', tool.mode, 'read');
  assert.deepEqual(tool.loops, ['main']);

  const compiled = compileSchema(tool.parameters);
  eq('schema compiled ok', compiled.ok, true);
  assert.deepEqual(validateValue(compiled.compiled, { code: '1+1', input: { a: 1 }, timeoutMs: 200 }), []);
  assert.ok(validateValue(compiled.compiled, {}).length > 0, 'missing code rejected');
  assert.ok(validateValue(compiled.compiled, { code: '1', extra: 2 }).length > 0, 'unknown field rejected');

  const sec = sections.get(COMPUTE_SECTION_NAME);
  assert.ok(sec, 'compute-sandbox prompt section should be registered');
  assert.ok(sec.text.includes('run_js'), 'prompt section should mention run_js');

  const execOut = await tool.execute({ code: 'input.a * 2', input: { a: 21 } }, {});
  eq('tool execute ok', execOut.ok, true);
  eq('tool execute result', execOut.result, 42);

  await fork.dispose();
  eq('tool unregistered after dispose', tools.has(COMPUTE_TOOL_NAME), false);
  eq('section unregistered after dispose', sections.has(COMPUTE_SECTION_NAME), false);
});

summary();
process.exit(exitCodeForFailures());
