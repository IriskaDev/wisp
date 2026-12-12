/**
 * Contract & boundary verification for @wisp/plugin-api and @wisp/play-api.
 *
 * Verifies:
 *   1. Strict dependency & terminology boundaries for plugin-api and play-api.
 *   2. Restricted JSON Schema compiler/validator behavior (unknown keywords,
 *      NaN/Infinity rejection, RFC 6901 JSON Pointer paths, writeOnly support).
 *   3. defineTool() helper and real @deepseek-ai/cordis Context runtime behavior.
 *   4. Cordis declaration merging and strict structural assignability against
 *      existing kernel types (MemoryHandle, EntityConfig, Gate, Clock, WorkStamp,
 *      PersonaContent, Usage, PlaySituation).
 */

import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Context } from '@deepseek-ai/cordis';
import {
  applyVfsEdits,
  compileSchema,
  defineTool,
  jsonByteSize,
  normalizeVfsPath,
  stableStringify,
  VFS_MOUNT_PATH_RE,
  validateValue,
} from '@wisp/plugin-api';
import * as playApi from '@wisp/play-api';

import { check, exitCodeForFailures, repoRoot, summary } from './lib/harness.mjs';

const PLUGIN_API_SRC = join(repoRoot, 'packages', 'plugin-api', 'src');
const PLAY_API_SRC = join(repoRoot, 'packages', 'play-api', 'src');

/** Split identifiers on camelCase, snake_case, kebab-case, and punctuation into lowercase tokens. */
function tokenizeWords(text) {
  return text
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9\u4e00-\u9fff]+/)
    .filter(Boolean);
}

/** Extract all module specifiers from import/export statements. */
function extractModuleSpecifiers(source) {
  const specs = [];
  const patterns = [
    /\b(?:import|export)\s+(?:type\s+)?[\s\S]*?\bfrom\s+['"]([^'"]+)['"]/g,
    /\bimport\s+['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  for (const re of patterns) {
    let m;
    while ((m = re.exec(source)) !== null) {
      specs.push(m[1]);
    }
  }
  return specs;
}

function assertOk(name, fn) {
  try {
    fn();
    check(name, true, '');
  } catch (err) {
    check(name, false, err instanceof Error ? err.message : String(err));
  }
}

async function assertOkAsync(name, fn) {
  try {
    await fn();
    check(name, true, '');
  } catch (err) {
    check(name, false, err instanceof Error ? err.message : String(err));
  }
}

async function listTsFiles(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const results = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await listTsFiles(full)));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      results.push(full);
    }
  }
  return results.sort();
}

// ===========================================================================
// 1. Boundary scans
// ===========================================================================

const PLUGIN_API_FORBIDDEN_TOKENS = new Set([
  'minecraft',
  'mineflayer',
  'prismarine',
  'body',
  'play',
  'reflex',
  'game',
  '方块',
  '挖掘',
  '红石',
  '钻石',
  '岩浆',
  '僵尸',
  '怪物',
  '寻路',
  '背包',
  '合成',
]);

const PLUGIN_API_FORBIDDEN_SUBSTRINGS = [
  'minecraft',
  'mineflayer',
  'prismarine',
  'body',
  'reflex',
];

const PLAY_API_FORBIDDEN_SUBSTRINGS = [
  'minecraft',
  'mineflayer',
  'prismarine',
  '方块',
  '挖掘',
  '红石',
  '钻石',
  '岩浆',
  '僵尸',
  '寻路',
  '背包',
  '合成',
];

const pluginApiFiles = await listTsFiles(PLUGIN_API_SRC);
const playApiFiles = await listTsFiles(PLAY_API_SRC);

assertOk('plugin-api/src 包含全部 10 个必需模块文件', () => {
  const names = pluginApiFiles.map((p) => p.slice(PLUGIN_API_SRC.length + 1).replace(/\\/g, '/'));
  for (const expected of [
    'index.ts',
    'types.ts',
    'json-schema.ts',
    'tool.ts',
    'prompt.ts',
    'llm.ts',
    'loop.ts',
    'events.ts',
    'reflection.ts',
    'vfs.ts',
  ]) {
    assert.ok(names.includes(expected), `缺少文件：${expected}`);
  }
});

for (const filePath of pluginApiFiles) {
  const rel = filePath.slice(PLUGIN_API_SRC.length + 1).replace(/\\/g, '/');
  const src = await readFile(filePath, 'utf8');

  assertOk(`plugin-api/${rel} 仅 import node:* / @deepseek-ai/cordis / ./ 相对路径`, () => {
    const specs = extractModuleSpecifiers(src);
    for (const spec of specs) {
      const allowed =
        spec.startsWith('node:') ||
        spec === '@deepseek-ai/cordis' ||
        spec.startsWith('./');
      assert.ok(allowed, `非法 import specifier：${spec}`);
    }
  });

  assertOk(`plugin-api/${rel} 不含任何游戏专有词`, () => {
    const lower = src.toLowerCase();
    for (const sub of PLUGIN_API_FORBIDDEN_SUBSTRINGS) {
      assert.ok(!lower.includes(sub), `发现禁用子串「${sub}」`);
    }
    const tokens = tokenizeWords(src);
    for (const tok of tokens) {
      assert.ok(!PLUGIN_API_FORBIDDEN_TOKENS.has(tok), `发现禁用词元「${tok}」`);
    }
  });
}

assertOk('play-api/src 包含 index.ts 且导出 goal 与 world-notes 运行时契约符号', () => {
  assert.ok(playApiFiles.some((p) => p.endsWith('index.ts')));
  assert.equal(typeof playApi, 'object');
  assert.equal(playApi.PLAY_GOAL_MAX_STEPS, 4);
  assert.equal(playApi.PLAY_GOAL_DEFAULT_STALE_MS, 15 * 60_000);
  assert.equal(playApi.PLAY_WORLD_NOTE_KEY_MAX_CHARS, 64);
  assert.equal(playApi.PLAY_WORLD_NOTE_VALUE_MAX_CHARS, 240);
  assert.equal(playApi.PLAY_WORLD_NOTE_MAX_TAGS, 8);
  assert.equal(playApi.PLAY_WORLD_NOTE_TAG_MAX_CHARS, 32);
  assert.equal(playApi.PLAY_ACTION_LOG_ERROR_SIGNATURE_MAX_CHARS, 128);
  assert.equal(typeof playApi.PlayGoalError, 'function');
  const err = new playApi.PlayGoalError('GOAL_BAD_ARG', 'invalid');
  assert.equal(err instanceof Error, true);
  assert.equal(err.code, 'GOAL_BAD_ARG');
});

for (const filePath of playApiFiles) {
  const rel = filePath.slice(PLAY_API_SRC.length + 1).replace(/\\/g, '/');
  const src = await readFile(filePath, 'utf8');

  assertOk(`play-api/${rel} 仅 import node:* / @deepseek-ai/cordis / @wisp/plugin-api / ./`, () => {
    const specs = extractModuleSpecifiers(src);
    for (const spec of specs) {
      const allowed =
        spec.startsWith('node:') ||
        spec === '@deepseek-ai/cordis' ||
        spec === '@wisp/plugin-api' ||
        spec.startsWith('./');
      assert.ok(allowed, `非法 import specifier：${spec}`);
    }
  });

  assertOk(`play-api/${rel} 不含任何 Minecraft 专有词`, () => {
    const lower = src.toLowerCase();
    for (const sub of PLAY_API_FORBIDDEN_SUBSTRINGS) {
      assert.ok(!lower.includes(sub), `发现禁用词「${sub}」`);
    }
  });
}

// ===========================================================================
// 2. compileSchema / validateValue tests
// ===========================================================================

function mustValidate(schema, value) {
  const compiled = compileSchema(schema);
  assert.equal(compiled.ok, true, compiled.ok ? '' : compiled.message);
  return validateValue(compiled.compiled, value);
}

assertOk('Schema 合法结构通过编译与校验（含 writeOnly）', () => {
  const schema = {
    type: 'object',
    required: ['token', 'count'],
    additionalProperties: false,
    properties: {
      token: { type: 'string', minLength: 1, maxLength: 64, writeOnly: true },
      count: { type: 'integer', minimum: 0, maximum: 10 },
      tags: { type: 'array', items: { type: 'string' }, minItems: 0, maxItems: 3 },
      mode: { enum: ['fast', 'accurate'] },
      version: { const: 2 },
    },
  };
  const compiled = compileSchema(schema);
  assert.equal(compiled.ok, true);
  assert.deepEqual(
    validateValue(compiled.compiled, {
      token: 'secret-value',
      count: 3,
      tags: ['a', 'b'],
      mode: 'fast',
      version: 2,
    }),
    [],
  );
});

assertOk('Schema 未知关键字在编译期即失败', () => {
  const r1 = compileSchema({ type: 'string', $ref: '#/defs/x' });
  assert.equal(r1.ok, false);
  assert.match(r1.message, /不支持的 Schema 关键字：\$ref/);

  const r2 = compileSchema({ type: 'object', patternProperties: { '^x': { type: 'string' } } });
  assert.equal(r2.ok, false);
  assert.match(r2.message, /patternProperties/);
});

assertOk('Schema writeOnly 非布尔值在编译期失败', () => {
  const r = compileSchema({ type: 'string', writeOnly: 'yes' });
  assert.equal(r.ok, false);
  assert.match(r.message, /writeOnly/);
});

assertOk('Schema 数值约束拒绝 NaN / Infinity / 非安全整数', () => {
  assert.equal(compileSchema({ type: 'number', minimum: Number.NaN }).ok, false);
  assert.equal(compileSchema({ type: 'number', maximum: Number.POSITIVE_INFINITY }).ok, false);
  assert.equal(compileSchema({ type: 'number', minimum: 1.5 }).ok, false);
});

assertOk('validateValue 拒绝 NaN / Infinity / 超安全整数范围', () => {
  assert.equal(mustValidate({ type: 'number' }, Number.NaN).length, 1);
  assert.equal(mustValidate({ type: 'number' }, Number.POSITIVE_INFINITY).length, 1);
  assert.equal(mustValidate({ type: 'number' }, Number.NEGATIVE_INFINITY).length, 1);
  assert.equal(mustValidate({}, Number.NaN).length, 1);
  assert.equal(mustValidate({}, Number.POSITIVE_INFINITY).length, 1);
  assert.equal(mustValidate({ type: 'integer' }, Number.MAX_SAFE_INTEGER + 1).length, 1);
});

assertOk('validateValue 返回 RFC 6901 JSON Pointer 错误路径', () => {
  const schema = {
    type: 'object',
    properties: {
      'a/b': {
        type: 'object',
        properties: {
          'c~d': { type: 'integer' },
        },
      },
      items: {
        type: 'array',
        items: { type: 'string' },
      },
    },
  };
  const diags = mustValidate(schema, { 'a/b': { 'c~d': 'bad' }, items: ['ok', 123] });
  assert.equal(diags.length, 2);
  assert.equal(diags[0].path, '/a~1b/c~0d');
  assert.equal(diags[1].path, '/items/1');
});

assertOk('additionalProperties: false 在无 properties 时仍拒绝额外字段', () => {
  const schema = { type: 'object', additionalProperties: false };
  assert.deepEqual(mustValidate(schema, {}), []);
  const diags = mustValidate(schema, { unexpected: 1 });
  assert.equal(diags.length, 1);
  assert.equal(diags[0].path, '/unexpected');
});

assertOk('jsonByteSize 与 stableStringify 行为确定', () => {
  assert.equal(jsonByteSize('中'), 5);
  assert.equal(stableStringify({ z: 1, a: [{ d: 4, b: 2 }] }), '{"a":[{"b":2,"d":4}],"z":1}');
});

// ===========================================================================
// 2b. VFS contract: mount path regex, normalizeVfsPath, applyVfsEdits
// ===========================================================================

assertOk('VFS_MOUNT_PATH_RE 仅接受小写字母数字与 _-，且长度受限', () => {
  assert.equal(VFS_MOUNT_PATH_RE.test('minecraft'), true);
  assert.equal(VFS_MOUNT_PATH_RE.test('a'), true);
  assert.equal(VFS_MOUNT_PATH_RE.test('notes_v2-x'), true);
  assert.equal(VFS_MOUNT_PATH_RE.test(''), false);
  assert.equal(VFS_MOUNT_PATH_RE.test('-lead'), false);
  assert.equal(VFS_MOUNT_PATH_RE.test('_lead'), false);
  assert.equal(VFS_MOUNT_PATH_RE.test('Upper'), false);
  assert.equal(VFS_MOUNT_PATH_RE.test('a/b'), false);
  assert.equal(VFS_MOUNT_PATH_RE.test('a'.repeat(49)), false);
  assert.equal(VFS_MOUNT_PATH_RE.test('a'.repeat(48)), true);
  assert.equal(VFS_MOUNT_PATH_RE.test('has space'), false);
});

assertOk('normalizeVfsPath 归一化合法路径', () => {
  assert.deepEqual(normalizeVfsPath(''), { ok: true, path: '' });
  assert.deepEqual(normalizeVfsPath('   '), { ok: true, path: '' });
  assert.deepEqual(normalizeVfsPath('.'), { ok: true, path: '' });
  assert.deepEqual(normalizeVfsPath('/'), { ok: true, path: '' });
  assert.deepEqual(normalizeVfsPath('///'), { ok: true, path: '' });
  assert.deepEqual(normalizeVfsPath('  docs/api.md  '), { ok: true, path: 'docs/api.md' });
  assert.deepEqual(normalizeVfsPath('/docs/api.md'), { ok: true, path: 'docs/api.md' });
  assert.deepEqual(normalizeVfsPath('docs/api.md/'), { ok: true, path: 'docs/api.md' });
  assert.deepEqual(normalizeVfsPath('/a/b/c/'), { ok: true, path: 'a/b/c' });
});

assertOk('normalizeVfsPath 拒绝穿越、NUL、反斜杠、盘符与控制字符', () => {
  for (const bad of ['..', '../etc', 'a/../b', 'a/./b', './a', 'a//b', './']) {
    const res = normalizeVfsPath(bad);
    assert.equal(res.ok, false, `应拒绝：${bad}`);
  }
  // 首尾斜杠是合法装饰（整体剥离），只有中间的空段才算非法。
  assert.deepEqual(normalizeVfsPath('a/b//'), { ok: true, path: 'a/b' });
  assert.equal(normalizeVfsPath('a\u0000b').ok, false);
  assert.equal(normalizeVfsPath('a\u0000b').reason, 'nul-byte');
  assert.equal(normalizeVfsPath('a\\b').ok, false);
  assert.equal(normalizeVfsPath('a\\b').reason, 'backslash');
  assert.equal(normalizeVfsPath('C:/win').ok, false);
  assert.equal(normalizeVfsPath('C:/win').reason, 'colon');
  assert.equal(normalizeVfsPath('a\u0007b').ok, false);
  assert.equal(normalizeVfsPath('a\u0007b').reason, 'control-character');
  assert.equal(normalizeVfsPath('\n').reason, 'control-character');
  assert.equal(normalizeVfsPath('\tnotes/a.md').reason, 'control-character');
  assert.equal(normalizeVfsPath('notes/a.md\n').reason, 'control-character');
  assert.equal(normalizeVfsPath('a\u001fb').ok, false);
  assert.equal(normalizeVfsPath('a\u007fb').ok, false);
  assert.equal(normalizeVfsPath('a/../b').reason, 'dot-segment');
  assert.equal(normalizeVfsPath('a//b').reason, 'empty-segment');
});

assertOk('applyVfsEdits 按序应用唯一命中补丁', () => {
  const res = applyVfsEdits('const a = 1;\nconst b = 2;\n', [
    { oldText: 'const a = 1;', newText: 'const a = 10;' },
    { oldText: 'const b = 2;', newText: 'const b = 20;' },
  ]);
  assert.equal(res.ok, true);
  assert.equal(res.content, 'const a = 10;\nconst b = 20;\n');
  assert.equal(applyVfsEdits('x', [{ oldText: 'x', newText: '' }]).content, '');
});

assertOk('applyVfsEdits 不使用 replace 替换符语义（$& / $1 原样保留）', () => {
  const res = applyVfsEdits('value = 1', [
    { oldText: 'value = 1', newText: 'value = $& and $1 and $`' },
  ]);
  assert.equal(res.ok, true);
  assert.equal(res.content, 'value = $& and $1 and $`');
});

assertOk('applyVfsEdits 拒绝空补丁集 / 空 oldText / 未命中 / 多处命中', () => {
  const empty = applyVfsEdits('abc', []);
  assert.equal(empty.ok, false);
  assert.equal(empty.code, 'PATCH_EDITS_EMPTY');

  const emptySearch = applyVfsEdits('abc', [{ oldText: '', newText: 'x' }]);
  assert.equal(emptySearch.ok, false);
  assert.equal(emptySearch.code, 'PATCH_SEARCH_EMPTY');
  assert.equal(emptySearch.editIndex, 0);

  const notFound = applyVfsEdits('abc', [{ oldText: 'zz', newText: 'x' }]);
  assert.equal(notFound.ok, false);
  assert.equal(notFound.code, 'PATCH_SEARCH_NOT_FOUND');

  const ambiguous = applyVfsEdits('aa', [{ oldText: 'a', newText: 'b' }]);
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.code, 'PATCH_SEARCH_AMBIGUOUS');
  assert.match(ambiguous.message, /命中 2 处/);

  const ambiguousMany = applyVfsEdits('a'.repeat(50_000), [{ oldText: 'a', newText: 'b' }]);
  assert.equal(ambiguousMany.ok, false);
  assert.equal(ambiguousMany.code, 'PATCH_SEARCH_AMBIGUOUS');
  assert.match(ambiguousMany.message, /命中 3 处及以上/);

  const nullPatch = applyVfsEdits('abc', [null]);
  assert.equal(nullPatch.ok, false);
  assert.equal(nullPatch.code, 'PATCH_SEARCH_EMPTY');
  assert.equal(nullPatch.editIndex, 0);

  const invalidReplace = applyVfsEdits('abc', [{ oldText: 'a', newText: undefined }]);
  assert.equal(invalidReplace.ok, false);
  assert.equal(invalidReplace.code, 'PATCH_REPLACE_INVALID');
  assert.equal(invalidReplace.editIndex, 0);

  // 重叠出现也算多处：'aaa' 里 'aa' 有两个起始位置，若按非重叠计数会被误判为唯一命中。
  const overlapping = applyVfsEdits('aaa', [{ oldText: 'aa', newText: 'X' }]);
  assert.equal(overlapping.ok, false, '重叠匹配必须判为多处命中');
  assert.equal(overlapping.code, 'PATCH_SEARCH_AMBIGUOUS');
  // 反之，'abab' 里的 'aba' 起始位置只有 1 处（第二处会越界），必须放行。
  const nonOverlapping = applyVfsEdits('abab', [{ oldText: 'aba', newText: 'X' }]);
  assert.equal(nonOverlapping.ok, true, '不重叠的单一匹配必须放行');
  assert.equal(nonOverlapping.content, 'Xb');

  const secondFails = applyVfsEdits('xy', [
    { oldText: 'x', newText: 'X' },
    { oldText: 'nope', newText: 'N' },
  ]);
  assert.equal(secondFails.ok, false);
  assert.equal(secondFails.editIndex, 1);
  assert.equal(secondFails.code, 'PATCH_SEARCH_NOT_FOUND');
});

// ===========================================================================
// 3. defineTool & real @deepseek-ai/cordis Context runtime behavior
// ===========================================================================

assertOk('defineTool 保留工具定义对象与元数据', () => {
  const tool = defineTool({
    name: 'inspect_notes',
    description: 'Read local notes',
    parameters: {
      type: 'object',
      properties: { limit: { type: 'integer', minimum: 1, maximum: 20 } },
      additionalProperties: false,
    },
    mode: 'read',
    loops: ['main', 'reflection'],
    timeoutMs: 5000,
    async execute(args) {
      return { echoed: args };
    },
    render(_args, value) {
      return JSON.stringify(value);
    },
  });

  assert.equal(tool.name, 'inspect_notes');
  assert.equal(tool.mode, 'read');
  assert.deepEqual(tool.loops, ['main', 'reflection']);
  assert.equal(tool.timeoutMs, 5000);
  assert.equal(typeof tool.execute, 'function');
  assert.equal(typeof tool.render, 'function');
});

await assertOkAsync('真实 @deepseek-ai/cordis Context 实例化、过滤隔离与 fiber 回收正常', async () => {
  const root = new Context();
  assert.equal(Context.is(root), true);

  const scopeKey = Symbol('entityId');
  const scopeA = root.extend({
    [scopeKey]: 'entity-a',
    [Context.filter](target) {
      const targetId = target[scopeKey];
      return targetId === undefined || targetId === 'entity-a';
    },
  });
  const scopeB = root.extend({
    [scopeKey]: 'entity-b',
    [Context.filter](target) {
      const targetId = target[scopeKey];
      return targetId === undefined || targetId === 'entity-b';
    },
  });

  const seen = [];
  const disposeGlobal = root.on('tools/result', (ev) => seen.push(`global:${ev.toolName}`));
  const disposeA = scopeA.on('tools/result', (ev) => seen.push(`a:${ev.toolName}`));
  const disposeB = scopeB.on('tools/result', (ev) => seen.push(`b:${ev.toolName}`));

  root.emit(scopeA, 'tools/result', {
    entityId: 'entity-a',
    loopId: 'main',
    loopKind: 'main',
    turnId: 't1',
    callId: 'c1',
    toolName: 'recall_memory',
    mode: 'read',
    isError: false,
    durationMs: 2,
    content: 'ok',
  });

  assert.deepEqual(seen, ['global:recall_memory', 'a:recall_memory']);

  let cleaned = false;
  const fiber = root.plugin((ctx) => {
    ctx.effect(() => () => {
      cleaned = true;
    });
  });
  await fiber;
  await fiber.dispose();
  assert.equal(cleaned, true);

  disposeGlobal();
  disposeA();
  disposeB();
});

// ===========================================================================
// 4. Strict TS Cordis declaration merging & kernel structural compatibility
// ===========================================================================

await assertOkAsync('Cordis declaration merging 与内核既有类型严格 TS 赋值全绿', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wisp-plugin-api-tc-'));
  try {
    const repoSlash = repoRoot.replace(/\\/g, '/');
    const probeTs = [
      "import { Context } from '@deepseek-ai/cordis';",
      "import '@wisp/plugin-api';",
      "import '@wisp/play-api';",
      'import type {',
      '  ClockView,',
      '  ControlService,',
      '  EntityConfigView,',
      '  EntityService,',
      '  ExternalSpeechRecord,',
      '  GateView,',
      '  KernelService,',
      '  LlmService,',
      '  MemoryHandleView,',
      '  MemoryTurnReadKind,',
      '  PersonaSnapshot,',
      '  PreTurnState,',
      '  PromptAssemblyState,',
      '  PromptContextProvider,',
      '  PromptRecentTurn,',
      '  PromptService,',
      '  SecretsService,',
      '  StepPostLlmState,',
      '  StepPreLlmState,',
      '  ToolExecContext,',
      '  ToolService,',
      '  TriggerEnvelope,',
      '  TurnCommitState,',
      '  TurnCommittedRecord,',
      '  TurnOutcome,',
      '  Usage,',
      '  VfsAccessContext,',
      '  VfsEditInput,',
      '  VfsEditPatch,',
      '  VfsEditResult,',
      '  VfsEntry,',
      '  VfsFileContent,',
      '  VfsMountSpec,',
      '  VfsMountSummary,',
      '  VfsSearchableFile,',
      '  VfsService,',
      '  WorkStamp,',
      "} from '@wisp/plugin-api';",
      "import { applyVfsEdits, normalizeVfsPath, VFS_MOUNT_PATH_RE } from '@wisp/plugin-api';",
      "import type { GameAdapter, GamePlaybookProvider, GameSpeechChannelSpec, PlayActionFailureStreak, PlayArchivedStaleGoal, PlayClearGoalInput, PlayClearGoalOutcome, PlayGoalFailureReason, PlayGoalMutationResult, PlayGoalParentFrame, PlayGoalSource, PlayGoalState, PlayGoalStep, PlayGoalStepStatus, PlayService, PlaySetGoalInput, PlaySetGoalOutcome, PlaySituation, PlayUpdateGoalStepInput, PlayUpdateGoalStepOutcome, PlayWorldNoteEntry, PlayWorldNoteGetInput, PlayWorldNoteQueryFilter, PlayWorldNoteQueryInput, PlayWorldNoteRemoveInput, PlayWorldNoteUpsertInput, PlaybookSearchEntry, PlaybookSearchResult } from '@wisp/play-api';",
      `import type { MemoryHandle } from '${repoSlash}/src/memory/index.ts';`,
      `import type { EntityConfig } from '${repoSlash}/src/entity/schema.ts';`,
      `import type { Gate } from '${repoSlash}/src/kernel/gate.ts';`,
      `import type { Clock } from '${repoSlash}/src/kernel/clock.ts';`,
      `import type { WorkStamp as KernelWorkStamp } from '${repoSlash}/src/scheduler/index.ts';`,
      `import type { PersonaContent } from '${repoSlash}/src/persona/index.ts';`,
      `import type { Usage as KernelUsage } from '${repoSlash}/src/kernel/quota-ledger.ts';`,
      `import type { PlaySituation as KernelPlaySituation } from '${repoSlash}/src/play/types.ts';`,
      '',
      'type AssertExact<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;',
      'declare const ctx: Context;',
      'const eq1: AssertExact<Context["kernel"], KernelService> = true;',
      'const eq2: AssertExact<Context["entities"], EntityService> = true;',
      'const eq3: AssertExact<Context["llm"], LlmService> = true;',
      'const eq4: AssertExact<Context["prompts"], PromptService> = true;',
      'const eq5: AssertExact<Context["tools"], ToolService> = true;',
      'const eq6: AssertExact<Context["control"], ControlService> = true;',
      'const eq7: AssertExact<Context["secrets"], SecretsService> = true;',
      'const eq8: AssertExact<Context["play"], PlayService> = true;',
      'const eq9: AssertExact<Context["vfs"], VfsService> = true;',
      'const s1: KernelService = ctx.kernel;',
      'const s2: EntityService = ctx.entities;',
      'const s3: LlmService = ctx.llm;',
      'const s4: PromptService = ctx.prompts;',
      'const s5: ToolService = ctx.tools;',
      'const s6: ControlService = ctx.control;',
      'const s7: SecretsService = ctx.secrets;',
      'const s8: PlayService = ctx.play;',
      'const s9: VfsService = ctx.vfs;',
      '',
      'const vfsEntryCheck: VfsEntry = { path: "a.js", kind: "file", bytes: 12, lines: 2, readonly: true };',
      'const vfsFileContentCheck: VfsFileContent = { content: "x", readonly: false };',
      'const vfsPatchCheck: VfsEditPatch = { oldText: "a", newText: "b" };',
      'const vfsEditInputCheck: VfsEditInput = { edits: [vfsPatchCheck], currentContent: "a", nextContent: "b", note: "n" };',
      'const vfsEditResultCheck: VfsEditResult = { ok: false, reason: "readonly-path" };',
      'const vfsSearchableCheck: VfsSearchableFile = { path: "a.js", content: "x" };',
      'const vfsAccessCheck: VfsAccessContext = { entityId: "e1", loopKind: "main" };',
      'const vfsMountSpecCheck: VfsMountSpec = {',
      '  mountPath: "notes",',
      '  description: "notes tree",',
      '  loops: ["main", "reflection"],',
      '  hasAccess: (access) => access.entityId !== "",',
      '  list: (_access, _rel, _options) => [vfsEntryCheck],',
      '  read: (_access, _rel) => vfsFileContentCheck,',
      '  listSearchableFiles: (_access, _prefix) => [vfsSearchableCheck],',
      '  edit: (_access, _rel, input) => ({ ok: true, result: { newLength: input.nextContent.length } }),',
      '};',
      'const vfsMountSummaryCheck: VfsMountSummary = { mountPath: "notes", writable: true, entityScoped: false };',
      'const mountPathReCheck: RegExp = VFS_MOUNT_PATH_RE;',
      'const normalizeRes = normalizeVfsPath("a/b");',
      'if (normalizeRes.ok) { const _p: string = normalizeRes.path; void _p; }',
      'const applyRes = applyVfsEdits("a", [vfsPatchCheck]);',
      'if (applyRes.ok) { const _c: string = applyRes.content; void _c; }',
      'void [vfsEntryCheck, vfsFileContentCheck, vfsPatchCheck, vfsEditInputCheck, vfsEditResultCheck, vfsSearchableCheck, vfsAccessCheck, vfsMountSpecCheck, vfsMountSummaryCheck, mountPathReCheck];',
      '',
      "ctx.on('kernel/halt', (reason) => { const _r: string | null = reason; void _r; });",
      "ctx.on('kernel/resume', () => undefined);",
      "ctx.on('agent/pre-turn', (state) => { const _abs: readonly TriggerEnvelope[] | undefined = state.absorbedTriggers; void _abs; state.skip = true; return state; });",
      "ctx.on('prompt/assemble', (state) => { const _abs: readonly TriggerEnvelope[] | undefined = state.absorbedTriggers; void _abs; state.memorySnippets.push('fact'); state.includeRecentChat = false; });",
      "ctx.on('step/pre-llm', (state) => { const _abs: readonly TriggerEnvelope[] | undefined = state.absorbedTriggers; void _abs; state.abort = false; return state; });",
      "ctx.on('step/post-llm', (state) => { const _abs: readonly TriggerEnvelope[] | undefined = state.absorbedTriggers; void _abs; return state; });",
      "ctx.on('turn/commit', (state) => { const _abs: readonly TriggerEnvelope[] | undefined = state.absorbedTriggers; void _abs; return state; });",
      "ctx.on('turn/post-commit', (rec) => { const _id: string = rec.turnId; const _abs: readonly TriggerEnvelope[] | undefined = rec.absorbedTriggers; const _sp: readonly ExternalSpeechRecord[] = rec.outcome.externalSpeeches; void [_id, _abs, _sp]; });",
      "ctx.on('tools/pre-execute', (state) => state);",
      "ctx.on('tools/execute', (state) => state);",
      "ctx.on('tools/post-execute', (state) => state);",
      "ctx.on('tools/result', (ev) => { const _n: string = ev.toolName; void _n; });",
      'type ConcludeFn = ToolExecContext["concludeTurn"];',
      'type RecordSpeechFn = ToolExecContext["recordExternalSpeech"];',
      'type ToolAbsorbedOpt = ToolExecContext["absorbedTriggers"];',
      'type PreTurnAbsorbedOpt = PreTurnState["absorbedTriggers"];',
      'type StepPreAbsorbedOpt = StepPreLlmState["absorbedTriggers"];',
      'type StepPostAbsorbedOpt = StepPostLlmState["absorbedTriggers"];',
      'type TurnCommitAbsorbedOpt = TurnCommitState["absorbedTriggers"];',
      'type TurnCommittedAbsorbedOpt = TurnCommittedRecord["absorbedTriggers"];',
      'type IncludeRecentOpt = PromptAssemblyState["includeRecentChat"];',
      'type OutcomeSpeeches = TurnOutcome["externalSpeeches"];',
      'type AdapterSpeech = GameAdapter["speechChannel"];',
      'const providerWithAbsorbed: PromptContextProvider = {',
      '  name: "contract-probe",',
      '  order: 99,',
      '  render(_scope, _trigger, renderCtx) {',
      '    const _abs: readonly TriggerEnvelope[] | undefined = renderCtx?.absorbedTriggers;',
      '    void _abs;',
      '    return null;',
      '  },',
      '};',
      'const speechSpecCheck: GameSpeechChannelSpec = { channel: "game", toolName: "game_say" };',
      'const goalSourceCheck: PlayGoalSource = "player";',
      'const goalStatusCheck: PlayGoalStepStatus = "in_progress";',
      'const goalStepCheck: PlayGoalStep = { id: "s1", label: "step one", status: goalStatusCheck };',
      'const goalStateCheck: PlayGoalState = { goalId: "g1", title: "goal", source: goalSourceCheck, steps: [goalStepCheck], blocker: null, updatedAtMs: 1 };',
      'const setGoalInputCheck: PlaySetGoalInput = { entityId: "e1", pluginId: "p1", title: "goal", source: "self", steps: [{ label: "a" }] };',
      'const updateGoalInputCheck: PlayUpdateGoalStepInput = { entityId: "e1", pluginId: "p1", stepId: "s1", status: "done" };',
      'const clearGoalInputCheck: PlayClearGoalInput = { entityId: "e1", pluginId: "p1", source: "self" };',
      'const setGoalOutcomeCheck: PlaySetGoalOutcome = { ok: true, goal: goalStateCheck };',
      'const updateGoalOutcomeCheck: PlayUpdateGoalStepOutcome = { ok: false, reason: "no-goal", currentGoal: null };',
      'const clearGoalOutcomeCheck: PlayClearGoalOutcome = { ok: true, goal: null };',
      'const goalFailReasonCheck: PlayGoalFailureReason = "goal-stack-full";',
      'const goalParentFrameCheck: PlayGoalParentFrame = { goalId: "g0", title: "root", source: "player", steps: [], blocker: null, resumeReason: "need tool" };',
      'const stackedGoalStateCheck: PlayGoalState = { ...goalStateCheck, parentStack: [goalParentFrameCheck] };',
      'const setSubgoalInputCheck: PlaySetGoalInput = { entityId: "e1", pluginId: "p1", title: "sub", source: "self", pushAsSubgoal: true, resumeReason: "prep" };',
      'const popClearInputCheck: PlayClearGoalInput = { entityId: "e1", pluginId: "p1", source: "self", popSubgoal: true };',
      'const clearPoppedOutcomeCheck: PlayClearGoalOutcome = { ok: true, goal: null, restoredGoal: goalStateCheck };',
      'const wikiEntryCheck: PlaybookSearchEntry = { id: "wiki:test", title: "Test", summary: "Summary", content: "Details", relatedSections: ["sec"] };',
      'const wikiSearchResCheck: PlaybookSearchResult = { query: "test", entries: [wikiEntryCheck], note: "ref" };',
      'const wikiSearchFnCheck: GamePlaybookProvider["search"] = (_eid, _q) => wikiSearchResCheck;',
      'const goalMutationCheck: PlayGoalMutationResult = setGoalOutcomeCheck;',
      'const readKindCheck: MemoryTurnReadKind = "play_event";',
      'const extTurnCheck: PromptRecentTurn = { role: "user", content: "hi", createdAtMs: 1, speaker: "Alex" };',
      'const worldNoteCheck: PlayWorldNoteEntry = { key: "bases/camp", value: "v", updatedAt: "2026-12-05T00:00:00.000Z", updatedAtMs: 1, pinned: true, tags: ["anchor"] };',
      'const worldNoteUpsertCheck: PlayWorldNoteUpsertInput = { entityId: "e1", pluginId: "p1", key: "bases/camp", value: "v", pinned: false, tags: [] };',
      'const worldNoteRemoveCheck: PlayWorldNoteRemoveInput = { entityId: "e1", pluginId: "p1", key: "bases/camp" };',
      'const worldNoteGetCheck: PlayWorldNoteGetInput = { entityId: "e1", pluginId: "p1", key: "bases/camp" };',
      'const worldNoteFilterCheck: PlayWorldNoteQueryFilter = { prefix: "bases/", tag: "anchor", query: "v", pinnedOnly: true, limit: 10 };',
      'const worldNoteQueryCheck: PlayWorldNoteQueryInput = { entityId: "e1", pluginId: "p1", filter: worldNoteFilterCheck };',
      'const archivedGoalCheck: PlayArchivedStaleGoal = { goalId: "g1", title: "goal", source: "player", reason: "stale-timeout" };',
      'const failureStreakCheck: PlayActionFailureStreak = { activityName: "craft", signature: "missing_item", count: 3, lastOutcome: "failed", lastSummary: "err", firstAtMs: 1, lastAtMs: 2 };',
      'const upsertNoteOpt: PlayService["upsertWorldNote"] = undefined;',
      'const removeNoteOpt: PlayService["removeWorldNote"] = undefined;',
      'const getNoteOpt: PlayService["getWorldNote"] = undefined;',
      'const queryNotesOpt: PlayService["queryWorldNotes"] = undefined;',
      'const recentExtOpt: PromptAssemblyState["recentExternalTurns"] = [extTurnCheck];',
      'const incExtOpt: PromptAssemblyState["includeRecentExternalDialogue"] = true;',
      'void [goalStateCheck, setGoalInputCheck, updateGoalInputCheck, clearGoalInputCheck, setGoalOutcomeCheck, updateGoalOutcomeCheck, clearGoalOutcomeCheck, goalFailReasonCheck, goalParentFrameCheck, stackedGoalStateCheck, setSubgoalInputCheck, popClearInputCheck, clearPoppedOutcomeCheck, wikiSearchFnCheck, goalMutationCheck, readKindCheck, extTurnCheck, worldNoteCheck, worldNoteUpsertCheck, worldNoteRemoveCheck, worldNoteGetCheck, worldNoteFilterCheck, worldNoteQueryCheck, archivedGoalCheck, failureStreakCheck, upsertNoteOpt, removeNoteOpt, getNoteOpt, queryNotesOpt, recentExtOpt, incExtOpt];',
      'const incCheck: IncludeRecentOpt = false;',
      'declare const concludeFn: ConcludeFn;',
      'declare const recordSpeechFn: RecordSpeechFn;',
      'declare const toolAbsCheck: ToolAbsorbedOpt;',
      'declare const preTurnAbsCheck: PreTurnAbsorbedOpt;',
      'declare const stepPreAbsCheck: StepPreAbsorbedOpt;',
      'declare const stepPostAbsCheck: StepPostAbsorbedOpt;',
      'declare const turnCommitAbsCheck: TurnCommitAbsorbedOpt;',
      'declare const turnCommittedAbsCheck: TurnCommittedAbsorbedOpt;',
      'declare const outSpeechesCheck: OutcomeSpeeches;',
      'declare const adapterSpeechCheck: AdapterSpeech;',
      'void [speechSpecCheck, incCheck, concludeFn, recordSpeechFn, toolAbsCheck, preTurnAbsCheck, stepPreAbsCheck, stepPostAbsCheck, turnCommitAbsCheck, turnCommittedAbsCheck, outSpeechesCheck, adapterSpeechCheck, providerWithAbsorbed];',
      '',
      'declare const mh: MemoryHandle;',
      'const v1: MemoryHandleView = mh;',
      'const readExtCheck: Promise<readonly unknown[]> = v1.readRecent(8, { kinds: ["play_event"] });',
      'void readExtCheck;',
      'declare const ec: EntityConfig;',
      'const v2: EntityConfigView = ec;',
      'declare const gate: Gate;',
      'const v3: GateView = gate;',
      'declare const clock: Clock;',
      'const v4: ClockView = clock;',
      'declare const ws: KernelWorkStamp;',
      'const v5: WorkStamp = ws;',
      'declare const pc: PersonaContent;',
      'const v6: PersonaSnapshot = pc;',
      'declare const u: KernelUsage;',
      'const v7: Usage = u;',
      'declare const ps: KernelPlaySituation;',
      'const v8: PlaySituation = ps;',
      'void [eq1, eq2, eq3, eq4, eq5, eq6, eq7, eq8, eq9, s1, s2, s3, s4, s5, s6, s7, s8, s9, v1, v2, v3, v4, v5, v6, v7, v8];',
    ].join('\n');

    await writeFile(join(dir, 'package.json'), JSON.stringify({ type: 'module' }), 'utf8');
    await writeFile(join(dir, 'probe.ts'), probeTs, 'utf8');
    await writeFile(
      join(dir, 'tsconfig.json'),
      JSON.stringify(
        {
          compilerOptions: {
            target: 'ES2023',
            lib: ['ES2023'],
            module: 'NodeNext',
            moduleResolution: 'NodeNext',
            strict: true,
            noUncheckedIndexedAccess: true,
            noImplicitOverride: true,
            noFallthroughCasesInSwitch: true,
            exactOptionalPropertyTypes: true,
            noPropertyAccessFromIndexSignature: true,
            verbatimModuleSyntax: true,
            skipLibCheck: true,
            noEmit: true,
            allowImportingTsExtensions: true,
            typeRoots: [join(repoRoot, 'node_modules', '@types')],
            paths: {
              '@deepseek-ai/cordis': [
                join(repoRoot, 'node_modules', '@deepseek-ai', 'cordis', 'lib', 'types', 'index.d.ts'),
              ],
              '@wisp/plugin-api': [join(repoRoot, 'packages', 'plugin-api', 'dist', 'index.d.ts')],
              '@wisp/play-api': [join(repoRoot, 'packages', 'play-api', 'dist', 'index.d.ts')],
            },
          },
          include: ['probe.ts'],
        },
        null,
        2,
      ),
      'utf8',
    );

    const res = spawnSync(
      process.execPath,
      [join(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', join(dir, 'tsconfig.json')],
      { cwd: repoRoot, encoding: 'utf8' },
    );
    assert.equal(
      res.status,
      0,
      `tsc exited ${String(res.status)}:\n${res.stdout ?? ''}${res.stderr ?? ''}`,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

summary('plugin-api / play-api 契约与边界');
process.exit(exitCodeForFailures());
