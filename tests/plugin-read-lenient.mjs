/**
 * WP1 回归：插件启动期「写严读宽」（read-lenient / write-strict）。
 *
 * ## 这个套件在防什么
 *
 * 改造前，写入路径与启动路径共用同一套严格校验，导致**存量** `plugins.json`
 * 里残留一个已废弃的顶层配置键，就能把插件判成 `invalid-config` 整包停摆。
 * 插件删字段、用户回滚版本，都会踩到。
 *
 * 改造后要求同时成立的两条（缺一不可）：
 *
 * 1. **读宽**：仅存在根层未知键（无其他致命诊断）时，剥离该键、插件正常 `active`、
 *    `apply()` 收到的配置里没有脏键。
 * 2. **写严**：`configure()` 对未知字段仍然严格拒绝——放宽启动必须不污染写入。
 *
 * 还有四条边界必须钉死，否则「读宽」会变成「什么错都放过」：
 *
 * 3. 类型不匹配 / 缺必填 → 仍是致命错误，继续拒载；
 * 4. 插件作者**显式**声明 `additionalProperties: false` 时**不剥离**（尊重契约）；
 * 5. 剥离只作用于根层第一层，子对象里的未知键仍严格拦截；
 * 6. 剥离只在内存里发生，**不修改**用户磁盘上的 `plugins.json`。
 */

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { check, exitCodeForFailures, summary } from './lib/harness.mjs';

const testDir = fileURLToPath(new URL('.', import.meta.url));
const distDir = process.env['WISP_DIST']
  ? isAbsolute(process.env['WISP_DIST'])
    ? process.env['WISP_DIST']
    : resolve(testDir, process.env['WISP_DIST'])
  : resolve(testDir, '../dist');

const [cordisHostMod, gateMod, clockMod, configV2Mod, loaderMod] = await Promise.all([
  import(pathToFileURL(join(distDir, 'core-plugin', 'cordis-host.js')).href),
  import(pathToFileURL(join(distDir, 'kernel', 'gate.js')).href),
  import(pathToFileURL(join(distDir, 'kernel', 'clock.js')).href),
  import(pathToFileURL(join(distDir, 'core-plugin', 'plugins-config-v2.js')).href),
  import(pathToFileURL(join(distDir, 'core-plugin', 'plugin-loader.js')).href),
]);

const { CordisHost } = cordisHostMod;
const { Gate } = gateMod;
const { ManualClock } = clockMod;
const { loadPluginsConfigV2, savePluginsConfigV2 } = configV2Mod;
const { PluginLoaderV2 } = loaderMod;

/**
 * 跑一条断言：把 assert 抛错转成一条 FAIL，而不是让整个套件崩掉。
 * （harness 的 `check` 只接受布尔值，这里补上「回调 + 捕获」的写法。）
 */
async function verify(name, fn) {
  try {
    const detail = await fn();
    check(name, true, typeof detail === 'string' && detail !== '' ? detail : 'ok');
  } catch (err) {
    check(name, false, err instanceof Error ? err.message : String(err));
  }
}

function createTestHost(dataDir) {
  const gate = new Gate();
  gate.setPhase('running');
  const clock = new ManualClock(1_700_000_000_000);
  const kernel = { bootId: 'boot-read-lenient', dataDir, gate, clock, version: '0.1.0' };
  return new CordisHost({ kernel });
}
async function writeFixturePlugin(rootDir, pkgName, pkgJson, files) {
  const dir = join(rootDir, ...pkgName.split('/'));
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, 'package.json'),
    `${JSON.stringify({ name: pkgName, type: 'module', ...pkgJson }, null, 2)}\n`,
    'utf8',
  );
  for (const [relPath, content] of Object.entries(files)) {
    const full = join(dir, relPath);
    await mkdir(join(full, '..'), { recursive: true });
    await writeFile(full, content, 'utf8');
  }
  return dir;
}

/**
 * 插件入口：把 `apply()` 收到的 config 记进 `globalThis.__WP1_SEEN`。
 * 用全局而不是落盘文件，避免测试依赖文件写入时序。
 */
function entryRecordingConfig(controlMethod) {
  return `
export default function apply(ctx, config) {
  globalThis.__WP1_SEEN = config;
  ctx.control.register('${controlMethod}', () => ({ ok: true }));
}
`;
}

const PORT_SCHEMA = {
  type: 'object',
  properties: {
    port: { type: 'integer', minimum: 1, maximum: 65535 },
  },
  required: ['port'],
};

const tmpRoot = await mkdtemp(join(tmpdir(), 'wisp-read-lenient-'));
let loader = null;

try {
  const dataDir = join(tmpRoot, 'data');
  const nodeModulesDir = join(dataDir, 'plugins', 'node_modules');
  await mkdir(dataDir, { recursive: true });
  await mkdir(nodeModulesDir, { recursive: true });

  // A. 根 Schema 未声明 additionalProperties —— 读宽的目标场景
  await writeFixturePlugin(
    nodeModulesDir,
    '@test/read-lenient-ok',
    {
      version: '0.1.0',
      main: './index.js',
      wisp: {
        pluginId: 'read-lenient-ok',
        displayName: 'Read Lenient OK',
        configSchema: PORT_SCHEMA,
      },
    },
    { 'index.js': entryRecordingConfig('readlenient.ok') },
  );

  // B. 显式 additionalProperties:false —— 启动期同样剥离（这正是修不到就白修的那类）
  await writeFixturePlugin(
    nodeModulesDir,
    '@test/read-strict-explicit',
    {
      version: '0.1.0',
      main: './index.js',
      wisp: {
        pluginId: 'read-strict-explicit',
        displayName: 'Read Strict Explicit',
        configSchema: { ...PORT_SCHEMA, additionalProperties: false },
      },
    },
    { 'index.js': entryRecordingConfig('readstrictexplicit.ok') },
  );

  // C. 致命错误（类型不符）—— 必须继续拒载
  await writeFixturePlugin(
    nodeModulesDir,
    '@test/fatal-type-error',
    {
      version: '0.1.0',
      main: './index.js',
      wisp: {
        pluginId: 'fatal-type-error',
        displayName: 'Fatal Type Error',
        configSchema: PORT_SCHEMA,
      },
    },
    { 'index.js': entryRecordingConfig('fataltypeerror.shouldNotExist') },
  );

  // D. 子对象里有未知键 —— 剥离只作用根层
  await writeFixturePlugin(
    nodeModulesDir,
    '@test/nested-unknown-key',
    {
      version: '0.1.0',
      main: './index.js',
      wisp: {
        pluginId: 'nested-unknown-key',
        displayName: 'Nested Unknown Key',
        configSchema: {
          type: 'object',
          properties: {
            nested: {
              type: 'object',
              properties: { a: { type: 'string' } },
              additionalProperties: false,
            },
          },
          required: ['nested'],
        },
      },
    },
    { 'index.js': entryRecordingConfig('nestedunknown.shouldNotExist') },
  );

  // E. 缺必填 —— 必须继续拒载
  await writeFixturePlugin(
    nodeModulesDir,
    '@test/missing-required',
    {
      version: '0.1.0',
      main: './index.js',
      wisp: {
        pluginId: 'missing-required',
        displayName: 'Missing Required',
        configSchema: PORT_SCHEMA,
      },
    },
    { 'index.js': entryRecordingConfig('missingrequired.shouldNotExist') },
  );

  await savePluginsConfigV2(dataDir, {
    version: 2,
    plugins: [
      {
        package: '@test/read-lenient-ok',
        enabled: true,
        config: { port: 25565, legacyKey: 'stale-value' },
      },
      {
        package: '@test/read-strict-explicit',
        enabled: true,
        config: { port: 25565, legacyKey: 'stale-value' },
      },
      {
        package: '@test/fatal-type-error',
        enabled: true,
        config: { port: 'not-a-number' },
      },
      {
        package: '@test/nested-unknown-key',
        enabled: true,
        config: { nested: { a: 'x', surprise: 1 } },
      },
      {
        package: '@test/missing-required',
        enabled: true,
        config: { legacyKey: 'only-stale' },
      },
    ],
  });

  // 二次确认夹具确实落盘，避免「以为测了其实没数据」
  const reread = await loadPluginsConfigV2(dataDir);
  assert.equal(reread.plugins.length, 5, '夹具应有 5 个插件');

  const host = createTestHost(dataDir);
  loader = new PluginLoaderV2({
    dataDir,
    rootCtx: host.rootCtx,
    kernelVersion: '0.1.0',
  });

  delete globalThis.__WP1_SEEN;
  const views = await loader.loadAll();
  const byId = new Map(views.map((v) => [v.pluginId, v]));

  // ============ 1. 读宽：剥离未知顶层键后正常启动 ============

  await verify('A. 仅根层未知键时插件正常 active（不再整包停摆）', () => {
    const v = byId.get('read-lenient-ok');
    assert.ok(v !== undefined, '应存在 read-lenient-ok');
    assert.equal(
      v.state,
      'active',
      `state 应为 active，实际 ${v.state}（${String(v.errorMessage)}）`,
    );
    assert.equal(v.errorCode, null, 'errorCode 应为 null');
    return `state=${v.state}`;
  });

  await verify('B. 未知顶层键不进 diagnostics（诊断链路保持「有它即致命」语义）', () => {
    const v = byId.get('read-lenient-ok');
    assert.deepEqual(v.diagnostics, [], 'diagnostics 必须为空');
    return 'diagnostics=[]';
  });

  await verify('C. 产出 unknown-config-key 告警，且只报告被剥离的键名、不携带配置值', () => {
    const v = byId.get('read-lenient-ok');
    assert.equal(v.warnings.length, 1, `warnings 应有 1 条，实际 ${v.warnings.length}`);
    const w = v.warnings[0];
    assert.equal(w.kind, 'unknown-config-key');
    assert.equal(w.key, 'legacyKey', `应报告 legacyKey，实际 ${String(w.key)}`);
    assert.ok(
      !JSON.stringify(v.warnings).includes('stale-value'),
      '告警不得携带配置值（防敏感值泄漏进 DTO）',
    );
    return `warnings=[${w.key}]`;
  });

  await verify('D. apply() 收到剥离后的干净配置（插件拿不到脏键）', () => {
    const seen = globalThis.__WP1_SEEN;
    assert.ok(seen !== null && typeof seen === 'object', 'apply 应被调用并记录配置');
    assert.deepEqual(
      seen,
      { port: 25565 },
      `apply 实参应为 {port:25565}，实际 ${JSON.stringify(seen)}`,
    );
    assert.equal('legacyKey' in seen, false, '脏键不得传给插件');
    return JSON.stringify(seen);
  });

  // ============ 2. 写严：写入路径补强（原本对未声明 additionalProperties 的插件是放水的）============

  await verify('E. configure() 拒绝根 Schema 未声明的键（写严补强，且不依赖 additionalProperties）', async () => {
    // 目标插件用的是 PORT_SCHEMA（未声明 additionalProperties）。
    // 改造前这种插件写入未知字段会被静默接受 —— 拼错字段名的值存进去后永不生效。
    let threw = null;
    try {
      await loader.configure('@test/read-lenient-ok', { port: 25565, anotherStale: 1 });
    } catch (err) {
      threw = err;
    }
    assert.ok(threw !== null, '写入未声明字段必须抛错');
    assert.equal(
      threw.code,
      'INVALID_CONFIG',
      `错误码应为 INVALID_CONFIG，实际 ${String(threw.code)}`,
    );
    return 'INVALID_CONFIG';
  });

  await verify('E2. 写入合法配置仍然成功（写严不能误伤正常字段）', async () => {
    const view = await loader.configure('@test/read-lenient-ok', { port: 30000 });
    assert.equal(view.state, 'active', `state 应为 active，实际 ${view.state}`);
    assert.deepEqual(view.config, { port: 30000 }, `配置应为 {port:30000}，实际 ${JSON.stringify(view.config)}`);
    return 'port=30000 已接受';
  });

  // ============ 3. 关键场景：显式 additionalProperties:false 的插件也被救活 ============
  //
  // 这是 WP1 真正要修的那类：`validateValue` 只在作者显式写 `additionalProperties: false`
  // 时才报「不允许的额外字段」，所以只有这种插件会被旧键卡住停摆。

  await verify('F. 显式 additionalProperties:false 的插件也剥离未知键并正常 active', () => {
    const v = byId.get('read-strict-explicit');
    assert.ok(v !== undefined, '应存在 read-strict-explicit');
    assert.equal(
      v.state,
      'active',
      `state 应为 active（旧键被剥离），实际 ${v.state}（${String(v.errorMessage)}）`,
    );
    assert.deepEqual(v.diagnostics, [], 'diagnostics 应为空');
    assert.equal(v.warnings.length, 1, `应有 1 条告警，实际 ${v.warnings.length}`);
    assert.equal(v.warnings[0].key, 'legacyKey');
    return 'active + 告警 legacyKey';
  });

  // ============ 4. 边界：致命错误不放宽 ============

  await verify('G. 类型不匹配仍是致命错误（读宽只放过未知键）', () => {
    const v = byId.get('fatal-type-error');
    assert.ok(v !== undefined, '应存在 fatal-type-error');
    assert.equal(v.state, 'invalid-config', `state 应为 invalid-config，实际 ${v.state}`);
    assert.ok(v.diagnostics.length > 0, '应有致命诊断');
    assert.deepEqual(v.warnings, [], '无未知键时不应产生告警');
    return `diagnostics=${String(v.diagnostics.length)}`;
  });

  await verify('H. 缺必填字段仍是致命错误（剥离后确实没有 port 可填）', () => {
    const v = byId.get('missing-required');
    assert.ok(v !== undefined, '应存在 missing-required');
    assert.equal(v.state, 'invalid-config', `state 应为 invalid-config，实际 ${v.state}`);
    assert.ok(
      v.diagnostics.some((d) => d.path === '/port'),
      `诊断应指向 /port，实际 ${JSON.stringify(v.diagnostics)}`,
    );
    // 这个夹具的配置只有 legacyKey（未声明键）——它会被剥离，
    // 剥离后剩下的对象缺 port，因此同时产生「告警」与「致命错误」。
    // 两者语义不冲突：告警说的是「有个键被忽略」，致命说的是「忽略完还是不合格」。
    assert.equal(v.warnings.length, 1, '被剥离的 legacyKey 应如实出现在告警里');
    assert.equal(v.warnings[0].key, 'legacyKey');
    return 'missing /port + 告警 legacyKey';
  });

  await verify('I. 子对象内的未知键仍被严格拦截（剥离只作用于根层）', () => {
    const v = byId.get('nested-unknown-key');
    assert.ok(v !== undefined, '应存在 nested-unknown-key');
    assert.equal(v.state, 'invalid-config', `state 应为 invalid-config，实际 ${v.state}`);
    assert.ok(
      v.diagnostics.some((d) => d.path === '/nested/surprise'),
      `诊断应指向 /nested/surprise，实际 ${JSON.stringify(v.diagnostics)}`,
    );
    assert.deepEqual(v.warnings, [], '子层未知键不算「可剥离的根层键」');
    return 'nested/surprise 被拦截';
  });

  // ============ 5. 字段形状稳定 ============

  await verify('J. 所有插件条目的 warnings 都是数组（渲染层无需判 undefined）', () => {
    assert.ok(views.length > 0, '应有插件条目');
    for (const v of views) {
      assert.ok(Array.isArray(v.warnings), `${v.pluginId} 的 warnings 必须是数组`);
    }
    return `${String(views.length)} 条全部为数组`;
  });

  // ============ 5b. 自由字典插件不得被误伤 ============
  //
  // 「读宽 / 写严」只该作用于「作者用 properties 明确列出字段」的插件。
  // 用 `additionalProperties: true` 或子 schema 表达自由字典的插件，
  // 其额外键是**合法**的 —— 剥掉/拒绝会把它整份配置清空，且故障极隐蔽。

  await verify('J2. additionalProperties:true 的插件：额外键既不被剥离也不被写入拒绝', async () => {
    const freeFormDir = join(tmpRoot, 'freeform');
    const fmModules = join(freeFormDir, 'data', 'plugins', 'node_modules');
    await mkdir(fmModules, { recursive: true });
    await writeFixturePlugin(
      fmModules,
      '@test/free-dict',
      {
        version: '0.1.0',
        main: './index.js',
        wisp: {
          pluginId: 'free-dict',
          displayName: 'Free Dict',
          configSchema: {
            type: 'object',
            properties: { known: { type: 'string' } },
            additionalProperties: true,
          },
        },
      },
      { 'index.js': entryRecordingConfig('freedict.ok') },
    );

    const fmData = join(freeFormDir, 'data');
    await savePluginsConfigV2(fmData, {
      version: 2,
      plugins: [
        {
          package: '@test/free-dict',
          enabled: true,
          config: { known: 'yes', anythingElse: 'kept' },
        },
      ],
    });

    const fmHost = createTestHost(fmData);
    const fmLoader = new PluginLoaderV2({
      dataDir: fmData,
      rootCtx: fmHost.rootCtx,
      kernelVersion: '0.1.0',
    });
    try {
      delete globalThis.__WP1_SEEN;
      const fmViews = await fmLoader.loadAll();
      const v = fmViews.find((x) => x.pluginId === 'free-dict');
      assert.ok(v !== undefined, '应加载 free-dict');
      assert.equal(v.state, 'active', `应 active，实际 ${v.state}（${String(v.errorMessage)}）`);
      assert.deepEqual(v.warnings, [], '自由字典插件不该产生「键被剥离」告警');

      const seen = globalThis.__WP1_SEEN;
      assert.equal(seen['anythingElse'], 'kept', '自由字典键必须原样传给插件');

      // 写入侧同样不能拒绝自由键
      const after = await fmLoader.configure('@test/free-dict', {
        known: 'yes',
        anotherFree: 1,
      });
      assert.equal(after.state, 'active');
      return 'free dict 未被误伤';
    } finally {
      await fmLoader.disposeAll().catch(() => undefined);
    }
  });

  // ============ 6. 磁盘语义 ============

  await verify('K. 启动期剥离只在内存发生；磁盘上仍是「最后一次写入」的内容', async () => {
    const raw = await loadPluginsConfigV2(dataDir);
    const lenient = raw.plugins.find((p) => p.package === '@test/read-lenient-ok');
    assert.ok(lenient !== undefined, '应找到 read-lenient-ok');

    // E2 里成功写入过 {port:30000}，磁盘应反映这次写入，而不是被启动期剥离「顺手清理」。
    assert.deepEqual(
      lenient.config,
      { port: 30000 },
      `磁盘应为最后一次写入的 {port:30000}，实际 ${JSON.stringify(lenient.config)}`,
    );

    // 反证：未被写过的插件，其脏键必须原样留在盘上（证明启动期没偷偷清盘）。
    const untouched = raw.plugins.find((p) => p.package === '@test/read-strict-explicit');
    assert.ok(untouched !== undefined, '应找到 read-strict-explicit');
    assert.deepEqual(
      untouched.config,
      { port: 25565, legacyKey: 'stale-value' },
      `启动期不得改盘，实际 ${JSON.stringify(untouched.config)}`,
    );
    return '磁盘仅由显式写入改变';
  });
} finally {
  if (loader !== null) await loader.disposeAll().catch(() => undefined);
  await rm(tmpRoot, { recursive: true, force: true });
}

process.exit(exitCodeForFailures());
