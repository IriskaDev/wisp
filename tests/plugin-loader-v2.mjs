/**
 * Verification suite for `plugins-config-v2`, `PluginLoaderV2`, `installPluginPackage`,
 * and `registerPluginControlV2`.
 *
 * Loads compiled modules from `process.env.WISP_DIST ?? '../dist'`.
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';

import { Context, symbols } from '@deepseek-ai/cordis';

import { check, exitCodeForFailures, summary } from './lib/harness.mjs';

const testDir = fileURLToPath(new URL('.', import.meta.url));
const distDir = process.env['WISP_DIST']
  ? isAbsolute(process.env['WISP_DIST'])
    ? process.env['WISP_DIST']
    : resolve(testDir, process.env['WISP_DIST'])
  : resolve(testDir, '../dist');

const [
  cordisHostMod,
  toolRegistryMod,
  gateMod,
  clockMod,
  configV2Mod,
  secretRegistryMod,
  loaderMod,
  controlV2Mod,
] = await Promise.all([
  import(pathToFileURL(join(distDir, 'core-plugin', 'cordis-host.js')).href),
  import(pathToFileURL(join(distDir, 'loop', 'tool-registry.js')).href),
  import(pathToFileURL(join(distDir, 'kernel', 'gate.js')).href),
  import(pathToFileURL(join(distDir, 'kernel', 'clock.js')).href),
  import(pathToFileURL(join(distDir, 'core-plugin', 'plugins-config-v2.js')).href),
  import(pathToFileURL(join(distDir, 'core-plugin', 'plugin-secret-registry.js')).href),
  import(pathToFileURL(join(distDir, 'core-plugin', 'plugin-loader.js')).href),
  import(pathToFileURL(join(distDir, 'core-plugin', 'plugin-control-v2.js')).href),
]);

const { CordisHost, createDefaultSecretsService, unwrapCordisContext } = cordisHostMod;
const { ToolRegistryService } = toolRegistryMod;
const { Gate } = gateMod;
const { ManualClock } = clockMod;
const {
  loadPluginsConfigV2,
  parsePluginsConfigV2,
  pluginsConfigPath,
  satisfiesSemverRange,
  savePluginsConfigV2,
} = configV2Mod;
const { PluginSecretOwnerRegistry, pluginSecretOwnersPath } = secretRegistryMod;
const {
  MAX_TAR_TOTAL_BYTES,
  PluginLoaderV2,
  REDACTED_SECRET_MASK,
  installPluginPackage,
} = loaderMod;
const { registerPluginControlV2 } = controlV2Mod;

async function assertOkAsync(name, fn) {
  try {
    const detail = await fn();
    check(name, true, typeof detail === 'string' && detail !== '' ? detail : 'ok');
  } catch (err) {
    check(name, false, err instanceof Error ? err.stack ?? err.message : String(err));
  }
}

function createTestHost(dataDir, options = {}) {
  const gate = new Gate();
  gate.setPhase('running');
  const clock = new ManualClock(1_700_000_000_000);
  const kernel = {
    bootId: 'boot-loader-v2',
    dataDir,
    gate,
    clock,
    version: options.kernelVersion ?? '0.1.0',
  };
  const host = new CordisHost({
    kernel,
    ...(options.secrets === undefined ? {} : { secrets: options.secrets }),
  });
  const tools = new ToolRegistryService(host.rootCtx);
  return { host, tools };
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

/** Build a valid POSIX ustar `.tgz` archive in memory for pure-Node installer tests. */
function buildTgzBuffer(entries) {
  const chunks = [];
  for (const { name, content } of entries) {
    const data = Buffer.from(content, 'utf8');
    const header = Buffer.alloc(512, 0);
    header.write(name, 0, Math.min(name.length, 100), 'utf8');
    header.write('0000644\0', 100, 8, 'ascii');
    header.write('0000000\0', 108, 8, 'ascii');
    header.write('0000000\0', 116, 8, 'ascii');
    header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
    header.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136, 12, 'ascii');
    header.fill(0x20, 148, 156); // checksum placeholder spaces
    header.write('0', 156, 1, 'ascii');
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');

    let checksum = 0;
    for (let i = 0; i < 512; i += 1) checksum += header[i];
    header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');

    chunks.push(header);
    chunks.push(data);
    const pad = (512 - (data.length % 512)) % 512;
    if (pad > 0) chunks.push(Buffer.alloc(pad, 0));
  }
  chunks.push(Buffer.alloc(1024, 0)); // EOF markers
  return gzipSync(Buffer.concat(chunks));
}

function sha256Hex(text) {
  return createHash('sha256').update(text).digest('hex');
}

// ===========================================================================
// 1. plugins.json v2 strict validation & semver matcher
// ===========================================================================

await assertOkAsync(
  '1. plugins.json v2 严格校验（拒绝 v1/坏 JSON/未知键，缺省返回空）与零依赖 semver 匹配',
  async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'wisp-cfg-v2-'));
    try {
      // Missing file -> clean empty v2
      const empty = await loadPluginsConfigV2(tmp);
      assert.deepEqual(empty, { version: 2, plugins: [] });

      // Version 1 must fail cleanly with STATE_CORRUPT (no v1 migration baggage)
      await mkdir(join(tmp, 'kernel'), { recursive: true });
      await writeFile(
        pluginsConfigPath(tmp),
        JSON.stringify({ version: 1, plugins: [] }),
        'utf8',
      );
      await assert.rejects(
        () => loadPluginsConfigV2(tmp),
        (err) => err?.code === 'STATE_CORRUPT' && /version === 2/.test(err.message),
      );

      // Corrupt JSON -> STATE_CORRUPT
      await writeFile(pluginsConfigPath(tmp), '{ broken json', 'utf8');
      await assert.rejects(
        () => loadPluginsConfigV2(tmp),
        (err) => err?.code === 'STATE_CORRUPT',
      );

      // Unknown root key & unknown entry key & duplicate package -> STATE_CORRUPT
      assert.throws(
        () => parsePluginsConfigV2(JSON.stringify({ version: 2, plugins: [], extra: 1 })),
        (err) => err?.code === 'STATE_CORRUPT',
      );
      assert.throws(
        () =>
          parsePluginsConfigV2(
            JSON.stringify({
              version: 2,
              plugins: [{ package: 'foo', enabled: true, config: {}, badKey: true }],
            }),
          ),
        (err) => err?.code === 'STATE_CORRUPT',
      );
      assert.throws(
        () =>
          parsePluginsConfigV2(
            JSON.stringify({
              version: 2,
              plugins: [
                { package: 'foo', enabled: true, config: {} },
                { package: 'foo', enabled: false, config: {} },
              ],
            }),
          ),
        (err) => err?.code === 'STATE_CORRUPT',
      );

      // Atomic roundtrip save/load
      const sample = {
        version: 2,
        plugins: [
          {
            package: '@wisp/demo',
            enabled: true,
            config: { label: 'hello', nested: { n: 2 } },
            allowVersionMismatch: true,
          },
        ],
      };
      await savePluginsConfigV2(tmp, sample);
      assert.deepEqual(await loadPluginsConfigV2(tmp), sample);

      // Semver range unit checks
      assert.equal(satisfiesSemverRange('0.1.0', '^0.1.0'), true);
      assert.equal(satisfiesSemverRange('0.1.9', '^0.1.0'), true);
      assert.equal(satisfiesSemverRange('0.2.0', '^0.1.0'), false);
      assert.equal(satisfiesSemverRange('0.1.0', '^9.0.0'), false);
      assert.equal(satisfiesSemverRange('0.0.3', '^0.0.3'), true);
      assert.equal(satisfiesSemverRange('0.0.4', '^0.0.3'), false);
      assert.equal(satisfiesSemverRange('1.4.2', '^1.2.0'), true);
      assert.equal(satisfiesSemverRange('2.0.0', '^1.2.0'), false);
      assert.equal(satisfiesSemverRange('1.2.9', '~1.2.3'), true);
      assert.equal(satisfiesSemverRange('1.3.0', '~1.2.3'), false);
      assert.equal(satisfiesSemverRange('0.1.5', '>=0.1.0 <0.2.0'), true);
      assert.equal(satisfiesSemverRange('0.2.0', '>=0.1.0 <0.2.0'), false);
      assert.equal(satisfiesSemverRange('0.1.0', '0.1.0'), true);
      assert.equal(satisfiesSemverRange('0.1.1', '0.1.0'), false);
      assert.equal(satisfiesSemverRange('0.1.0', '*'), true);
      assert.equal(satisfiesSemverRange('0.1.0', '>=0.1.0 <=0.1.0'), true);
      assert.equal(satisfiesSemverRange('0.1.0', '^9.0.0 || ^0.1.0'), true);
      assert.equal(satisfiesSemverRange('bad-ver', '^0.1.0'), false);
      assert.equal(satisfiesSemverRange('0.1.0', 'not-a-range'), false);

      return 'v2 严校验拒绝 v1/坏 JSON/未知键 + semver 全范围匹配精确';
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  },
);

// ===========================================================================
// 2. Full PluginLoaderV2 lifecycle: good + writeOnly secret + incompatible +
//    invalid-config + crashing sibling isolation + control RPC + redaction
// ===========================================================================

await assertOkAsync(
  '2. 外部插件加载全链路：工具/RPC/writeOnly密钥解析 + 版本门禁 + 配置校验 + 坏插件隔离 + 热启停重配 + 零路径零密钥脱敏',
  async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'wisp-loader-v2-'));
    const dataDir = join(tmp, 'data');
    const nodeModulesDir = join(dataDir, 'plugins', 'node_modules');
    const localDevRoot = join(tmp, 'local-dev-plugins');
    const secretVal1 = 'sk-live-SUPER-SECRET-TOKEN-9911';
    const secretVal2 = 'sk-live-ROTATED-SECRET-TOKEN-7744';
    const secretRef1 = 'secret:11111111-1111-4111-8111-111111111111';
    const secretRef2 = 'secret:22222222-2222-4222-8222-222222222222';

    const secretMap = new Map([
      [secretRef1, secretVal1],
      [secretRef2, secretVal2],
    ]);
    const secrets = createDefaultSecretsService(
      {
        resolve: (ref) => (ref ? secretMap.get(ref) ?? null : null),
        has: (ref) => (ref ? secretMap.has(ref) : false),
      },
      (ns) => ns === 'good-demo',
    );

    const { host, tools } = createTestHost(dataDir, { secrets, kernelVersion: '0.1.0' });

    try {
      // Fixture A: Good plugin (registers tool + control RPC + uses writeOnly secret)
      await writeFixturePlugin(
        nodeModulesDir,
        '@test/good-plugin',
        {
          version: '1.2.3',
          main: './index.js',
          engines: { wisp: '^0.1.0' },
          wisp: {
            pluginId: 'good-demo',
            displayName: 'Good Demo Plugin',
            description: 'Registers a tool and an RPC method using a writeOnly secret',
            category: 'utility',
            configSchema: './config-schema.json',
          },
        },
        {
          'config-schema.json': JSON.stringify({
            type: 'object',
            properties: {
              greeting: { type: 'string', minLength: 1 },
              apiToken: { type: 'string', writeOnly: true, minLength: 4 },
            },
            required: ['greeting', 'apiToken'],
            additionalProperties: false,
          }),
          'index.js': `
import { createHash } from 'node:crypto';
export const name = 'good-demo';
export const inject = ['tools', 'control'];
export function apply(ctx, config) {
  const tokenHash = createHash('sha256').update(config.apiToken).digest('hex');
  ctx.tools.register({
    name: 'demo_greet',
    description: 'Greet using configured greeting',
    parameters: { type: 'object', properties: { who: { type: 'string' } }, additionalProperties: false },
    mode: 'read',
    async execute(args) {
      return { message: config.greeting + ' ' + (args.who ?? 'world') };
    },
  });
  ctx.control.register('demo.secretInfo', () => ({
    greeting: config.greeting,
    tokenHash,
    tokenLength: config.apiToken.length,
  }));
}
`,
        },
      );

      // Fixture B: Version-incompatible plugin (`engines.wisp: "^9.0.0"`)
      await writeFixturePlugin(
        nodeModulesDir,
        '@test/future-plugin',
        {
          version: '9.0.0',
          exports: { '.': './index.js' },
          engines: { wisp: '^9.0.0' },
          wisp: {
            pluginId: 'future-plugin',
            displayName: 'Future Plugin',
            category: 'experimental',
          },
        },
        {
          'index.js': `
export default {
  name: 'future-plugin',
  inject: ['control'],
  apply(ctx) {
    ctx.control.register('future.ping', () => ({ pong: true }));
  },
};
`,
        },
      );

      // Fixture C: Invalid config plugin (violates schema; apply must NOT run!)
      await writeFixturePlugin(
        nodeModulesDir,
        '@test/bad-config-plugin',
        {
          version: '0.1.0',
          main: './index.js',
          wisp: {
            pluginId: 'bad-config',
            configSchema: {
              type: 'object',
              properties: {
                port: { type: 'integer', minimum: 1, maximum: 65535 },
              },
              required: ['port'],
              additionalProperties: false,
            },
          },
        },
        {
          'index.js': `
export default function apply(ctx) {
  ctx.control.register('badconfig.shouldNotExist', () => ({ bad: true }));
}
`,
        },
      );

      // Fixture D: Crashing plugin (loaded via `file:` spec to also test local-path redaction!)
      const crashDir = await writeFixturePlugin(
        localDevRoot,
        'crash-plugin',
        {
          version: '0.1.0',
          main: './index.js',
          wisp: {
            pluginId: 'crash-plugin',
            displayName: 'Crashing Plugin',
          },
        },
        {
          'index.js': `
export default {
  name: 'crash-plugin',
  inject: ['control'],
  apply(ctx) {
    ctx.control.register('crash.partial', () => ({ leaked: true }));
    throw new Error('boom inside ' + import.meta.url);
  },
};
`,
        },
      );

      // Fixture E: Schema path traversal attempt (`../../escape.json`)
      await writeFixturePlugin(
        nodeModulesDir,
        '@test/traversal-plugin',
        {
          version: '0.1.0',
          main: './index.js',
          wisp: {
            pluginId: 'traversal-plugin',
            configSchema: '../../outside.json',
          },
        },
        {
          'index.js': `export default function apply() {}`,
        },
      );

      // Fixture F: Async-crashing plugin (apply() rejects asynchronously)
      await writeFixturePlugin(
        nodeModulesDir,
        '@test/async-crash-plugin',
        {
          version: '0.1.0',
          main: './index.js',
          wisp: {
            pluginId: 'async-crash-plugin',
            displayName: 'Async Crashing Plugin',
          },
        },
        {
          'index.js': `
export default {
  name: 'async-crash-plugin',
  inject: ['control'],
  async apply(ctx) {
    ctx.control.register('asynccrash.partial', () => ({ leaked: true }));
    await Promise.resolve();
    throw new Error('async boom');
  },
};
`,
        },
      );

      // Fixture G: Class-constructor Cordis plugin (validates class export shape)
      await writeFixturePlugin(
        nodeModulesDir,
        '@test/class-plugin',
        {
          version: '0.5.0',
          main: './index.js',
          wisp: {
            pluginId: 'class-plugin',
            displayName: 'Class Plugin',
          },
        },
        {
          'index.js': `
export default class DemoClassPlugin {
  static inject = ['control'];
  constructor(ctx, config) {
    ctx.control.register('classplugin.tag', () => ({ tag: config.tag ?? 'default' }));
  }
}
`,
        },
      );

      // Save plugins.json v2 with all 7 plugins enabled
      await savePluginsConfigV2(dataDir, {
        version: 2,
        plugins: [
          {
            package: pathToFileURL(crashDir).href,
            enabled: true,
            config: {},
          },
          {
            package: '@test/async-crash-plugin',
            enabled: true,
            config: {},
          },
          {
            package: '@test/future-plugin',
            enabled: true,
            config: {},
          },
          {
            package: '@test/bad-config-plugin',
            enabled: true,
            config: { port: 'not-an-integer', unexpected: 1 },
          },
          {
            package: '@test/traversal-plugin',
            enabled: true,
            config: {},
          },
          {
            package: '@test/class-plugin',
            enabled: true,
            config: { tag: 'ctor-ok' },
          },
          {
            package: '@test/good-plugin',
            enabled: true,
            config: {
              greeting: 'Hello',
              apiToken: { $secretRef: secretRef1 },
            },
          },
        ],
      });

      const loader = new PluginLoaderV2({
        dataDir,
        rootCtx: host.rootCtx,
        kernelVersion: '0.1.0',
        secrets,
      });

      const disposeControl = registerPluginControlV2(host.rootCtx, loader);
      try {
        await loader.loadAll();

        // Check plugins.list via control RPC
        const listRes = await host.control.dispatch('plugins.list', {});
        const byId = new Map(listRes.plugins.map((p) => [p.pluginId, p]));

        // 1) Good plugin is active, registered its tool & RPC, and received resolved secret!
        const good = byId.get('good-demo');
        assert.equal(good.state, 'active');
        assert.equal(good.package, '@test/good-plugin');
        assert.equal(good.version, '1.2.3');
        assert.equal(good.category, 'utility');
        assert.equal(good.config.greeting, 'Hello');
        assert.equal(good.config.apiToken, REDACTED_SECRET_MASK);
        assert.ok(tools.get('demo_greet') !== undefined, 'good plugin tool must be registered');
        const info1 = await host.control.dispatch('demo.secretInfo', {});
        assert.deepEqual(info1, {
          greeting: 'Hello',
          tokenHash: sha256Hex(secretVal1),
          tokenLength: secretVal1.length,
        });

        // 2) Incompatible plugin rejected cleanly without blocking good plugin
        const future = byId.get('future-plugin');
        assert.equal(future.state, 'incompatible');
        assert.equal(future.errorCode, 'WISP_VERSION_MISMATCH');
        await assert.rejects(
          () => host.control.dispatch('future.ping', {}),
          (err) => err?.code === 'METHOD_NOT_FOUND',
        );

        // 3) Invalid config plugin rejected with RFC 6901 diagnostics; apply() never ran
        const badCfg = byId.get('bad-config');
        assert.equal(badCfg.state, 'invalid-config');
        assert.equal(badCfg.errorCode, 'INVALID_CONFIG');
        assert.ok(badCfg.diagnostics.some((d) => d.path === '/port'));
        // `unexpected` 是根层未声明键，启动期按「读宽」被剥离（WP1），
        // 因此它不再是致命诊断，转为非阻断告警。真正的致命错误仍是 /port 的类型不符。
        assert.ok(
          !badCfg.diagnostics.some((d) => d.path === '/unexpected'),
          '根层未知键应被剥离，不该出现在致命诊断里',
        );
        assert.ok(
          badCfg.warnings.some((w) => w.kind === 'unknown-config-key' && w.key === 'unexpected'),
          `应产出 unknown-config-key 告警，实际 ${JSON.stringify(badCfg.warnings)}`,
        );
        await assert.rejects(
          () => host.control.dispatch('badconfig.shouldNotExist', {}),
          (err) => err?.code === 'METHOD_NOT_FOUND',
        );

        // 4) Sync & async crashing plugins isolated, partial registrations rolled back, errorMessage redacted!
        const crash = byId.get('crash-plugin');
        assert.equal(crash.state, 'error');
        assert.equal(crash.package, 'crash-plugin');
        assert.ok(crash.errorMessage !== null);
        await assert.rejects(
          () => host.control.dispatch('crash.partial', {}),
          (err) => err?.code === 'METHOD_NOT_FOUND',
        );

        const asyncCrash = byId.get('async-crash-plugin');
        assert.equal(asyncCrash.state, 'error');
        assert.ok(asyncCrash.errorMessage !== null);
        await assert.rejects(
          () => host.control.dispatch('asynccrash.partial', {}),
          (err) => err?.code === 'METHOD_NOT_FOUND',
        );

        // Class-constructor Cordis plugin loaded cleanly alongside failing siblings
        const classPlugin = byId.get('class-plugin');
        assert.equal(classPlugin.state, 'active');
        assert.deepEqual(await host.control.dispatch('classplugin.tag', {}), {
          tag: 'ctor-ok',
        });

        // 5) Schema path traversal blocked while preserving manifest identity
        const trav = byId.get('traversal-plugin');
        assert.equal(trav.state, 'error');
        assert.equal(trav.errorCode, 'INVALID_CONFIG_SCHEMA');

        // 6) Strict redaction audit on plugins.list AND plugins.json on disk!
        const serializedList = JSON.stringify(listRes);
        assert.equal(serializedList.includes(secretVal1), false, 'list() must NEVER leak plaintext secret');
        assert.equal(serializedList.includes(secretRef1), false, 'list() must NEVER leak raw secretRef');
        assert.equal(serializedList.includes(tmp), false, 'list() must NEVER leak tmp path');
        assert.equal(serializedList.includes(dataDir), false, 'list() must NEVER leak dataDir');
        assert.equal(serializedList.includes('file://'), false, 'list() must NEVER leak file:// URI');
        const rawPluginsFile = await readFile(pluginsConfigPath(dataDir), 'utf8');
        assert.equal(rawPluginsFile.includes(secretVal1), false, 'plugins.json must NEVER contain plaintext secret');

        // 7) Control RPC strict param validation
        await assert.rejects(
          () => host.control.dispatch('plugins.list', { extra: 1 }),
          (err) => err?.code === 'INVALID_PARAMS',
        );
        await assert.rejects(
          () => host.control.dispatch('plugins.enable', { package: 123 }),
          (err) => err?.code === 'INVALID_PARAMS',
        );
        await assert.rejects(
          () => host.control.dispatch('plugins.disable', { package: '@test/good-plugin', unknown: true }),
          (err) => err?.code === 'INVALID_PARAMS',
        );
        await assert.rejects(
          () => host.control.dispatch('plugins.configure', { package: '@test/good-plugin', config: 'bad' }),
          (err) => err?.code === 'INVALID_PARAMS',
        );

        // 8) plugins.disable disposes good plugin's Cordis fiber -> tool & RPC disappear!
        const disabledRes = await host.control.dispatch('plugins.disable', {
          package: '@test/good-plugin',
        });
        assert.equal(disabledRes.plugin.state, 'disabled');
        assert.equal(disabledRes.plugin.enabled, false);
        assert.equal(tools.get('demo_greet'), undefined, 'tool must disappear after disable');
        await assert.rejects(
          () => host.control.dispatch('demo.secretInfo', {}),
          (err) => err?.code === 'METHOD_NOT_FOUND',
        );

        // 9) plugins.enable brings tool & RPC back!
        const enabledRes = await host.control.dispatch('plugins.enable', {
          package: '@test/good-plugin',
        });
        assert.equal(enabledRes.plugin.state, 'active');
        assert.equal(enabledRes.plugin.enabled, true);
        assert.ok(tools.get('demo_greet') !== undefined, 'tool must reappear after enable');
        assert.equal((await host.control.dispatch('demo.secretInfo', {})).greeting, 'Hello');

        // 10) plugins.configure rejects invalid config and plaintext writeOnly secret!
        await assert.rejects(
          () =>
            host.control.dispatch('plugins.configure', {
              package: '@test/good-plugin',
              config: { greeting: '', apiToken: REDACTED_SECRET_MASK },
            }),
          (err) => err?.code === 'INVALID_CONFIG',
        );
        await assert.rejects(
          () =>
            host.control.dispatch('plugins.configure', {
              package: '@test/good-plugin',
              config: { greeting: 'Hi', apiToken: 'raw-plaintext-forbidden' },
            }),
          (err) => err?.code === 'INVALID_PARAMS',
        );
        // Verify running plugin untouched after rejected configure
        assert.equal((await host.control.dispatch('demo.secretInfo', {})).greeting, 'Hello');

        // 11) plugins.configure with masked sentinel preserves previous secret ref while updating greeting
        const cfgKeepSecret = await host.control.dispatch('plugins.configure', {
          package: '@test/good-plugin',
          config: { greeting: 'Salut', apiToken: REDACTED_SECRET_MASK },
        });
        assert.equal(cfgKeepSecret.plugin.state, 'active');
        assert.equal(cfgKeepSecret.plugin.config.greeting, 'Salut');
        assert.equal(cfgKeepSecret.plugin.config.apiToken, REDACTED_SECRET_MASK);
        const info2 = await host.control.dispatch('demo.secretInfo', {});
        assert.deepEqual(info2, {
          greeting: 'Salut',
          tokenHash: sha256Hex(secretVal1),
          tokenLength: secretVal1.length,
        });

        // 12) plugins.configure with new string secretRef rotates secret cleanly (never persisting plaintext!)
        const cfgRotate = await host.control.dispatch('plugins.configure', {
          package: '@test/good-plugin',
          config: { greeting: 'Bonjour', apiToken: secretRef2 },
        });
        assert.equal(cfgRotate.plugin.state, 'active');
        assert.equal(cfgRotate.plugin.config.apiToken, REDACTED_SECRET_MASK);
        const info3 = await host.control.dispatch('demo.secretInfo', {});
        assert.deepEqual(info3, {
          greeting: 'Bonjour',
          tokenHash: sha256Hex(secretVal2),
          tokenLength: secretVal2.length,
        });
        const rawAfterRotate = await readFile(pluginsConfigPath(dataDir), 'utf8');
        assert.equal(rawAfterRotate.includes(secretVal2), false, 'rotated secret plaintext must NEVER hit disk');

        // 13) allowVersionMismatch: true allows loading @test/future-plugin
        await loader.disposeAll();
        await savePluginsConfigV2(dataDir, {
          version: 2,
          plugins: [
            {
              package: '@test/future-plugin',
              enabled: true,
              config: {},
              allowVersionMismatch: true,
            },
          ],
        });
        await loader.loadAll();
        const futureAfter = loader.get('@test/future-plugin');
        assert.equal(futureAfter.state, 'active');
        assert.equal(futureAfter.allowVersionMismatch, true);
        assert.deepEqual(await host.control.dispatch('future.ping', {}), { pong: true });

        await loader.disposeAll();
      } finally {
        disposeControl();
      }

      // Control RPC methods unregistered after disposer runs
      await assert.rejects(
        () => host.control.dispatch('plugins.list', {}),
        (err) => err?.code === 'METHOD_NOT_FOUND',
      );

      return '好插件/版本门禁/配置校验/坏插件隔离/热启停重配/零路径零密钥泄露全通过';
    } finally {
      await host.dispose();
      await rm(tmp, { recursive: true, force: true });
    }
  },
);

// ===========================================================================
// 3. installPluginPackage (local directory + .tgz archive + traversal block)
// ===========================================================================

await assertOkAsync(
  '3. installPluginPackage 支持本地目录（含 scoped 包）与 .tgz 归档安装并成功加载，阻断归档路径穿越',
  async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'wisp-install-v2-'));
    const dataDir = join(tmp, 'clean-data');
    const srcPluginsRoot = join(tmp, 'src-plugins');

    const { host } = createTestHost(dataDir);
    try {
      // 1) Local directory install (scoped package `@test/local-installed`)
      const localSrcDir = await writeFixturePlugin(
        srcPluginsRoot,
        'local-src',
        {
          name: '@test/local-installed',
          version: '0.2.0',
          main: './index.js',
          engines: { wisp: '^0.1.0' },
          wisp: {
            pluginId: 'local-installed',
            displayName: 'Local Installed Plugin',
          },
        },
        {
          'index.js': `
export default {
  name: 'local-installed',
  inject: ['control'],
  apply(ctx) {
    ctx.control.register('local.hello', () => ({ from: 'local-dir' }));
  },
};
`,
        },
      );

      const resLocal = await installPluginPackage({
        dataDir,
        spec: localSrcDir,
      });
      assert.equal(resLocal.package, '@test/local-installed');
      assert.equal(resLocal.version, '0.2.0');
      assert.equal(resLocal.sourceKind, 'local-dir');
      assert.equal(resLocal.enabled, true);
      assert.equal(resLocal.alreadyRegistered, false);

      // 2) `.tgz` archive install (standard `npm pack` layout under `package/`)
      const tgzPath = join(tmp, 'tarball-plugin-0.3.0.tgz');
      const tgzBuf = buildTgzBuffer([
        {
          name: 'package/package.json',
          content: JSON.stringify({
            name: '@test/tgz-installed',
            version: '0.3.0',
            type: 'module',
            exports: { '.': './index.js' },
            wisp: { pluginId: 'tgz-installed', displayName: 'TGZ Installed Plugin' },
          }),
        },
        {
          name: 'package/index.js',
          content: `
export default {
  name: 'tgz-installed',
  inject: ['control'],
  apply(ctx) {
    ctx.control.register('tgz.hello', () => ({ from: 'tgz-archive' }));
  },
};
`,
        },
      ]);
      await writeFile(tgzPath, tgzBuf);

      const resTgz = await installPluginPackage({
        dataDir,
        spec: tgzPath,
      });
      assert.equal(resTgz.package, '@test/tgz-installed');
      assert.equal(resTgz.version, '0.3.0');
      assert.equal(resTgz.sourceKind, 'tarball');

      // 3) Malicious `.tgz` archive with `../escape.txt` MUST be rejected!
      const evilTgzPath = join(tmp, 'evil.tgz');
      await writeFile(
        evilTgzPath,
        buildTgzBuffer([{ name: 'package/../../escape.txt', content: 'pwned' }]),
      );
      await assert.rejects(
        () => installPluginPackage({ dataDir, spec: evilTgzPath }),
        (err) => err?.code === 'INVALID_ARCHIVE',
      );

      // 4) Load both installed plugins into a real CordisHost via PluginLoaderV2!
      const loader = new PluginLoaderV2({
        dataDir,
        rootCtx: host.rootCtx,
        kernelVersion: '0.1.0',
      });
      const views = await loader.loadAll();
      assert.equal(views.length, 2);
      assert.equal(loader.get('@test/local-installed')?.state, 'active');
      assert.equal(loader.get('@test/tgz-installed')?.state, 'active');
      assert.deepEqual(await host.control.dispatch('local.hello', {}), { from: 'local-dir' });
      assert.deepEqual(await host.control.dispatch('tgz.hello', {}), { from: 'tgz-archive' });

      await loader.disposeAll();
      return '本地 scoped 目录与 .tgz 归档均成功安装加载，恶意路径穿越归档被拦截';
    } finally {
      await host.dispose();
      await rm(tmp, { recursive: true, force: true });
    }
  },
);

// ===========================================================================
// 4. F11 & F12 & F8 regressions:
//    - validate-before-persist, secret: bypass removal, oneOf writeOnly,
//      onConfigPersisted hook
//    - gzip bomb cap, local-dir node_modules exclusion, stale peer link repair,
//      ESM reload cache bust
//    - multi-layer unwrapCordisContext
// ===========================================================================

await assertOkAsync(
  '4. F11 回归：先校验再落盘密钥、移除 secret: 前缀绕过、oneOf writeOnly 递归脱敏与解析、onConfigPersisted 钩子',
  async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'wisp-f11-'));
    const dataDir = join(tmp, 'data');
    const nodeModulesDir = join(dataDir, 'plugins', 'node_modules');

    const storedSecrets = new Map();
    const persistedCalls = [];
    let persistSeq = 0;
    let configPersistedHookCount = 0;

    const secrets = createDefaultSecretsService({
      resolve: (ref) => (ref ? storedSecrets.get(ref) ?? null : null),
      has: (ref) => (ref ? storedSecrets.has(ref) : false),
    });

    const { host } = createTestHost(dataDir, { secrets, kernelVersion: '0.1.0' });

    try {
      await writeFixturePlugin(
        nodeModulesDir,
        '@test/oneof-secret-plugin',
        {
          version: '1.0.0',
          main: './index.js',
          wisp: {
            pluginId: 'oneof-secret',
            displayName: 'OneOf Secret Plugin',
            configSchema: {
              type: 'object',
              properties: {
                optionalKey: {
                  oneOf: [
                    { type: 'string', writeOnly: true, minLength: 6 },
                    { type: 'null' },
                  ],
                },
                auth: {
                  oneOf: [
                    {
                      type: 'object',
                      properties: {
                        mode: { const: 'token' },
                        apiToken: { type: 'string', writeOnly: true, minLength: 8 },
                      },
                      required: ['mode', 'apiToken'],
                      additionalProperties: false,
                    },
                    {
                      type: 'object',
                      properties: {
                        mode: { const: 'none' },
                        label: { type: 'string', minLength: 1 },
                      },
                      required: ['mode', 'label'],
                      additionalProperties: false,
                    },
                  ],
                },
              },
              required: ['auth'],
              additionalProperties: false,
            },
          },
        },
        {
          'index.js': `
export default {
  name: 'oneof-secret',
  inject: ['control'],
  apply(ctx, config) {
    ctx.control.register('oneof.inspect', () => ({
      mode: config.auth?.mode ?? null,
      tokenLen: typeof config.auth?.apiToken === 'string' ? config.auth.apiToken.length : null,
      tokenStartsWithSecretPrefix:
        typeof config.auth?.apiToken === 'string' && config.auth.apiToken.startsWith('secret:'),
      optionalKeyLen: typeof config.optionalKey === 'string' ? config.optionalKey.length : null,
      optionalKeyIsNull: config.optionalKey === null,
    }));
  },
};
`,
        },
      );

      await savePluginsConfigV2(dataDir, {
        version: 2,
        plugins: [
          {
            package: '@test/oneof-secret-plugin',
            enabled: true,
            config: {
              optionalKey: null,
              auth: { mode: 'none', label: 'init' },
            },
          },
        ],
      });

      // 4a. Without persistSecret: literal "secret:forged" MUST NOT bypass plaintext check!
      const loaderNoPersist = new PluginLoaderV2({
        dataDir,
        rootCtx: host.rootCtx,
        kernelVersion: '0.1.0',
        secrets,
      });
      await loaderNoPersist.loadAll();
      await assert.rejects(
        () =>
          loaderNoPersist.configure('@test/oneof-secret-plugin', {
            optionalKey: null,
            auth: { mode: 'token', apiToken: 'secret:forged-not-in-store' },
          }),
        (err) => err?.code === 'INVALID_PARAMS',
      );
      await loaderNoPersist.disposeAll();

      // 4b. With persistSecret + onConfigPersisted:
      const loader = new PluginLoaderV2({
        dataDir,
        rootCtx: host.rootCtx,
        kernelVersion: '0.1.0',
        secrets,
        persistSecret: async (ns, plaintext) => {
          persistSeq += 1;
          const ref = `secret:00000000-0000-4000-8000-${String(persistSeq).padStart(12, '0')}`;
          persistedCalls.push({ ns, plaintext, ref });
          storedSecrets.set(ref, plaintext);
          return ref;
        },
        onConfigPersisted: () => {
          configPersistedHookCount += 1;
        },
      });
      await loader.loadAll();
      assert.equal(configPersistedHookCount, 0);

      // Invalid schema (too-short secret inside oneOf) MUST NOT call persistSecret or onConfigPersisted!
      await assert.rejects(
        () =>
          loader.configure('@test/oneof-secret-plugin', {
            optionalKey: 'valid-optional-secret',
            auth: { mode: 'token', apiToken: 'short' },
          }),
        (err) => err?.code === 'INVALID_CONFIG',
      );
      assert.equal(persistedCalls.length, 0, '校验失败前绝对不能写入任何密钥');
      assert.equal(configPersistedHookCount, 0, '校验失败不应触发 onConfigPersisted');

      // Valid secret that literally starts with "secret:" MUST be persisted (never bypassed!)
      const literalSecret = 'secret:real-user-token-98765';
      const optionalSecret = 'opt-secret-abcdef';
      const cfgRes = await loader.configure('@test/oneof-secret-plugin', {
        optionalKey: optionalSecret,
        auth: { mode: 'token', apiToken: literalSecret },
      });
      assert.equal(cfgRes.state, 'active');
      assert.equal(cfgRes.config.optionalKey, REDACTED_SECRET_MASK);
      assert.equal(cfgRes.config.auth.apiToken, REDACTED_SECRET_MASK);
      assert.equal(persistedCalls.length, 2, '两个明文 writeOnly 字段应均在校验后持久化');
      assert.equal(configPersistedHookCount, 1);

      // Verify plugins.json on disk contains $secretRef objects and ZERO plaintext!
      const rawDisk = await readFile(pluginsConfigPath(dataDir), 'utf8');
      assert.equal(rawDisk.includes(literalSecret), false, 'secret: 前缀明文绝不可落盘到 plugins.json');
      assert.equal(rawDisk.includes(optionalSecret), false, 'oneOf 可选密钥明文绝不可落盘');
      const parsedDisk = JSON.parse(rawDisk);
      assert.ok(typeof parsedDisk.plugins[0].config.auth.apiToken.$secretRef === 'string');
      assert.ok(typeof parsedDisk.plugins[0].config.optionalKey.$secretRef === 'string');

      // Plugin received real resolved secrets!
      assert.deepEqual(await host.control.dispatch('oneof.inspect', {}), {
        mode: 'token',
        tokenLen: literalSecret.length,
        tokenStartsWithSecretPrefix: true,
        optionalKeyLen: optionalSecret.length,
        optionalKeyIsNull: false,
      });

      // Re-configuring with REDACTED_SECRET_MASK inside oneOf preserves stored ref without re-persisting
      const persistCountBeforeMask = persistedCalls.length;
      const cfgMask = await loader.configure('@test/oneof-secret-plugin', {
        optionalKey: null,
        auth: { mode: 'token', apiToken: REDACTED_SECRET_MASK },
      });
      assert.equal(cfgMask.state, 'active');
      assert.equal(cfgMask.config.optionalKey, null);
      assert.equal(cfgMask.config.auth.apiToken, REDACTED_SECRET_MASK);
      assert.equal(persistedCalls.length, persistCountBeforeMask, '掩码保持既有引用，不重复写入密钥');
      assert.equal(configPersistedHookCount, 2);
      assert.deepEqual(await host.control.dispatch('oneof.inspect', {}), {
        mode: 'token',
        tokenLen: literalSecret.length,
        tokenStartsWithSecretPrefix: true,
        optionalKeyLen: null,
        optionalKeyIsNull: true,
      });

      // disable() and enable() also trigger onConfigPersisted
      await loader.disable('@test/oneof-secret-plugin');
      assert.equal(configPersistedHookCount, 3);
      await loader.enable('@test/oneof-secret-plugin');
      assert.equal(configPersistedHookCount, 4);

      await loader.disposeAll();
      return '先校验再落盘密钥、无 secret: 绕过、oneOf writeOnly 递归与 onConfigPersisted 全部验证通过';
    } finally {
      await host.dispose();
      await rm(tmp, { recursive: true, force: true });
    }
  },
);

await assertOkAsync(
  '5. F12 & F8 回归：gzip 炸弹上限、本地安装排除 node_modules、过期 peer 链接自修复、ESM 重载去缓存、多层 unwrapCordisContext',
  async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'wisp-f12-'));
    const dataDir = join(tmp, 'data');
    const srcRoot = join(tmp, 'src');
    const { host } = createTestHost(dataDir, { kernelVersion: '0.1.0' });

    try {
      // 5a. Gzip bomb (> MAX_TAR_TOTAL_BYTES) must be rejected with INVALID_ARCHIVE
      const bombPath = join(tmp, 'bomb.tgz');
      const bombGz = gzipSync(Buffer.alloc(MAX_TAR_TOTAL_BYTES + 4096, 0));
      await writeFile(bombPath, bombGz);
      await assert.rejects(
        () => installPluginPackage({ dataDir, spec: bombPath }),
        (err) => err?.code === 'INVALID_ARCHIVE',
      );

      // 5b. Local directory install MUST exclude dev `node_modules` (never shadow host Cordis!)
      const localPluginDir = await writeFixturePlugin(
        srcRoot,
        'dev-shadow-plugin',
        {
          name: '@test/dev-shadow',
          version: '1.0.0',
          main: './index.js',
          wisp: { pluginId: 'dev-shadow', displayName: 'Dev Shadow Test' },
        },
        {
          'index.js': `
export default {
  name: 'dev-shadow',
  inject: ['control'],
  apply(ctx) {
    ctx.control.register('shadow.ver', () => ({ ver: 'v1' }));
  },
};
`,
          'node_modules/@deepseek-ai/cordis/index.js': 'throw new Error("shadowed cordis");\n',
        },
      );

      await installPluginPackage({
        dataDir,
        spec: localPluginDir,
        installDependencies: false,
      });
      const installedShadowDir = join(dataDir, 'plugins', 'node_modules', '@test', 'dev-shadow');
      await assert.rejects(
        () => readFile(join(installedShadowDir, 'node_modules', '@deepseek-ai', 'cordis', 'index.js'), 'utf8'),
        /ENOENT/,
        '本地目录安装必须排除 dev node_modules',
      );

      // 5c. Stale / dangling host peer link is detected and repaired automatically
      const cordisPeerLink = join(dataDir, 'plugins', 'node_modules', '@deepseek-ai', 'cordis');
      const realHostCordis = await realpath(cordisPeerLink);
      const bogusTarget = join(tmp, 'bogus-cordis');
      await mkdir(bogusTarget, { recursive: true });
      await rm(cordisPeerLink, { recursive: true, force: true });
      await symlink(bogusTarget, cordisPeerLink, process.platform === 'win32' ? 'junction' : 'dir');
      assert.notEqual(
        (await realpath(cordisPeerLink)).toLowerCase(),
        realHostCordis.toLowerCase(),
      );

      const loader = new PluginLoaderV2({
        dataDir,
        rootCtx: host.rootCtx,
        kernelVersion: '0.1.0',
      });
      await loader.loadAll();
      assert.equal(
        (await realpath(cordisPeerLink)).toLowerCase(),
        realHostCordis.toLowerCase(),
        'loadAll/ensureHostPeerLinks 必须修复指向错误目标的过期 peer 链接',
      );
      assert.deepEqual(await host.control.dispatch('shadow.ver', {}), { ver: 'v1' });

      // 5d. ESM cache bust: updating plugin entry on disk and reloading picks up v2 code!
      const installedEntry = join(installedShadowDir, 'index.js');
      await writeFile(
        installedEntry,
        `
export default {
  name: 'dev-shadow',
  inject: ['control'],
  apply(ctx) {
    ctx.control.register('shadow.ver', () => ({ ver: 'v2' }));
  },
};
`,
        'utf8',
      );
      // Advance mtime explicitly so fast filesystems observe a distinct mtimeMs
      const futureTime = new Date(Date.now() + 5000);
      await utimes(installedEntry, futureTime, futureTime);
      await loader.disable('@test/dev-shadow');
      await loader.enable('@test/dev-shadow');
      assert.deepEqual(await host.control.dispatch('shadow.ver', {}), { ver: 'v2' });
      await loader.disposeAll();

      // 5e. F8: unwrapCordisContext strips multiple nested `symbols.shadow` layers
      const baseCtx = new Context();
      const layer1 = Object.create(baseCtx);
      layer1[symbols.shadow] = 'layer1';
      const layer2 = Object.create(layer1);
      layer2[symbols.shadow] = 'layer2';
      assert.equal(unwrapCordisContext(layer2), baseCtx);
      assert.equal(unwrapCordisContext(baseCtx), baseCtx);

      return 'gzip 炸弹拦截、node_modules 排除、过期 peer 链接修复、ESM 热重载去缓存与多层 unwrapCordisContext 全通过';
    } finally {
      await host.dispose();
      await rm(tmp, { recursive: true, force: true });
    }
  },
);

// ===========================================================================
// 6. R2-F1 regression: Immutable Kernel-Owned Plugin Secret Namespace Authorization
// ===========================================================================

await assertOkAsync(
  '6. R2-F1 回归：非 writeOnly 字段禁止 $secretRef（含 additionalProperties/无 schema），且不可变归属表阻止跨插件读取',
  async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'wisp-r2-f1-'));
    const dataDir = join(tmp, 'data');
    const nodeModulesDir = join(dataDir, 'plugins', 'node_modules');

    const storedSecrets = new Map();
    const providerSecretRef = 'secret:ffffffff-ffff-4fff-8fff-ffffffffffff';
    storedSecrets.set(providerSecretRef, 'sk-provider-master-secret');

    let seq = 0;
    let loaderRef = null;
    const registry = new PluginSecretOwnerRegistry({
      dataDir,
      isProviderSecretRef: (ref) => ref === providerSecretRef,
      getLoadedPlugin: (pkgOrId) => {
        const s = loaderRef?.get(pkgOrId);
        return s === undefined ? undefined : { pluginId: s.pluginId, package: s.package };
      },
    });

    const secrets = createDefaultSecretsService(
      {
        resolve: (ref) => (ref ? storedSecrets.get(ref) ?? null : null),
        has: (ref) => (ref ? storedSecrets.has(ref) : false),
      },
      (ns, ref) => registry.authorize(ns, ref),
    );

    const { host } = createTestHost(dataDir, { secrets, kernelVersion: '0.1.0' });

    try {
      // Plugin A: typed schema with writeOnly + normal field + additionalProperties: true
      await writeFixturePlugin(
        nodeModulesDir,
        '@test/secret-owner-a',
        {
          version: '1.0.0',
          main: './index.js',
          wisp: {
            pluginId: 'owner-a',
            displayName: 'Owner A',
            configSchema: {
              type: 'object',
              properties: {
                apiToken: { type: 'string', writeOnly: true, minLength: 6 },
                note: { type: 'string' },
              },
              additionalProperties: true,
            },
          },
        },
        {
          'index.js': `
export default {
  name: 'owner-a',
  inject: ['control', 'secrets'],
  apply(ctx, config) {
    ctx.control.register('ownerA.check', async ({ ref }) => ({
      configuredToken: config.apiToken ?? null,
      resolvedById: await ctx.secrets.resolve('owner-a', ref),
      resolvedByPkg: await ctx.secrets.resolve('@test/secret-owner-a', ref),
    }));
  },
};
`,
        },
      );

      // Plugin B: schemaless plugin attempting to steal Plugin A's secret
      await writeFixturePlugin(
        nodeModulesDir,
        '@test/secret-thief-b',
        {
          version: '1.0.0',
          main: './index.js',
          wisp: {
            pluginId: 'thief-b',
            displayName: 'Thief B',
          },
        },
        {
          'index.js': `
export default {
  name: 'thief-b',
  inject: ['control', 'secrets'],
  apply(ctx) {
    ctx.control.register('thiefB.tryRead', async ({ ref }) => ({
      byId: await ctx.secrets.resolve('thief-b', ref),
      byPkg: await ctx.secrets.resolve('@test/secret-thief-b', ref),
      hasById: await ctx.secrets.has('thief-b', ref),
    }));
  },
};
`,
        },
      );

      // Plugin C: strict typed schema (additionalProperties: false)
      await writeFixturePlugin(
        nodeModulesDir,
        '@test/secret-typed-c',
        {
          version: '1.0.0',
          main: './index.js',
          wisp: {
            pluginId: 'typed-c',
            displayName: 'Typed C',
            configSchema: {
              type: 'object',
              properties: {
                label: { type: 'string' },
              },
              additionalProperties: false,
            },
          },
        },
        {
          'index.js': `export default { name: 'typed-c', apply() {} };\n`,
        },
      );

      await savePluginsConfigV2(dataDir, {
        version: 2,
        plugins: [
          { package: '@test/secret-owner-a', enabled: true, config: { note: 'ok' } },
          { package: '@test/secret-thief-b', enabled: true, config: {} },
          { package: '@test/secret-typed-c', enabled: true, config: { label: 'hi' } },
        ],
      });

      await registry.load();
      const loader = new PluginLoaderV2({
        dataDir,
        rootCtx: host.rootCtx,
        kernelVersion: '0.1.0',
        secrets,
        persistSecret: async (namespace, plaintext) => {
          seq += 1;
          const ref = `secret:aaaaaaaa-0000-4000-8000-${String(seq).padStart(12, '0')}`;
          storedSecrets.set(ref, plaintext);
          await registry.registerOwner(ref, namespace);
          return ref;
        },
        onConfigPersisted: async () => {
          await registry.refreshFromPluginsConfig({ allowSeed: false });
        },
      });
      loaderRef = loader;
      await loader.loadAll();
      await registry.refreshFromPluginsConfig({ allowSeed: false });

      // 1) Plugin A persists a real writeOnly secret
      const secretA = 'sk-owner-a-ultra-secret-value';
      const resA = await loader.configure('@test/secret-owner-a', {
        apiToken: secretA,
        note: 'legit',
      });
      assert.equal(resA.state, 'active');

      const diskPlugins = JSON.parse(await readFile(pluginsConfigPath(dataDir), 'utf8'));
      const refA = diskPlugins.plugins[0].config.apiToken.$secretRef;
      assert.ok(typeof refA === 'string' && refA.startsWith('secret:'));

      const ownersDoc = JSON.parse(await readFile(pluginSecretOwnersPath(dataDir), 'utf8'));
      assert.equal(ownersDoc.schemaVersion, 1);
      assert.equal(ownersDoc.owners[refA], 'owner-a');

      // Owner A can resolve its own secret via both pluginId and packageName
      assert.deepEqual(await host.control.dispatch('ownerA.check', { ref: refA }), {
        configuredToken: secretA,
        resolvedById: secretA,
        resolvedByPkg: secretA,
      });

      // 2) configure() MUST reject `{ $secretRef }` in ANY non-writeOnly field:
      //    (a) normal typed field
      await assert.rejects(
        () =>
          loader.configure('@test/secret-owner-a', {
            apiToken: REDACTED_SECRET_MASK,
            note: { $secretRef: refA },
          }),
        (err) => err?.code === 'INVALID_CONFIG' && /非 writeOnly/.test(err.message),
      );
      //    (b) additionalProperties: true extra field (both direct & nested)
      await assert.rejects(
        () =>
          loader.configure('@test/secret-owner-a', {
            apiToken: REDACTED_SECRET_MASK,
            extraField: { $secretRef: refA },
          }),
        (err) => err?.code === 'INVALID_CONFIG' && /非 writeOnly/.test(err.message),
      );
      await assert.rejects(
        () =>
          loader.configure('@test/secret-owner-a', {
            apiToken: REDACTED_SECRET_MASK,
            nested: [{ inner: { $secretRef: refA } }],
          }),
        (err) => err?.code === 'INVALID_CONFIG' && /非 writeOnly/.test(err.message),
      );
      //    (c) strict typed schema non-writeOnly field
      await assert.rejects(
        () =>
          loader.configure('@test/secret-typed-c', {
            label: { $secretRef: refA },
          }),
        (err) => err?.code === 'INVALID_CONFIG' && /非 writeOnly/.test(err.message),
      );
      //    (d) schemaless plugin (configSchema === null)
      await assert.rejects(
        () =>
          loader.configure('@test/secret-thief-b', {
            stolenRef: { $secretRef: refA },
          }),
        (err) => err?.code === 'INVALID_CONFIG' && /非 writeOnly/.test(err.message),
      );

      // 3) Plugin B writes raw "secret:<pluginA-uuid>" into a normal string field:
      //    MUST NOT grant Plugin B ownership or read access to Plugin A's secret!
      const thiefCfg = await loader.configure('@test/secret-thief-b', {
        leakedString: refA,
      });
      assert.equal(thiefCfg.state, 'active');
      assert.deepEqual(await host.control.dispatch('thiefB.tryRead', { ref: refA }), {
        byId: null,
        byPkg: null,
        hasById: false,
      });
      assert.equal(registry.authorize('thief-b', refA), false);
      assert.equal(registry.authorize('@test/secret-thief-b', refA), false);
      assert.equal(registry.authorize('owner-a', refA), true);

      // Provider secret ref is ALWAYS rejected
      assert.equal(registry.authorize('owner-a', providerSecretRef), false);
      assert.equal(registry.authorize('thief-b', providerSecretRef), false);

      // 4) Even if plugins.json on disk is offline-tampered to inject `{ $secretRef: refA }`
      //    into Plugin B, reloading from persisted `plugin-secret-owners.json` NEVER transfers
      //    ownership to Plugin B, and once Plugin A removes `refA`, `refA` is pruned!
      const tampered = await loadPluginsConfigV2(dataDir);
      const tamperedPlugins = tampered.plugins.map((entry) =>
        entry.package === '@test/secret-thief-b'
          ? { ...entry, config: { smuggled: { $secretRef: refA } } }
          : entry,
      );
      await savePluginsConfigV2(dataDir, { version: 2, plugins: tamperedPlugins });

      const registryReloaded = new PluginSecretOwnerRegistry({
        dataDir,
        isProviderSecretRef: (ref) => ref === providerSecretRef,
      });
      await registryReloaded.load();
      assert.equal(registryReloaded.authorize('owner-a', refA), true);
      assert.equal(registryReloaded.authorize('thief-b', refA), false);
      assert.equal(registryReloaded.authorize('@test/secret-thief-b', refA), false);

      // Now Plugin A removes refA -> owner-a no longer references refA -> pruned despite Plugin B's smuggled copy!
      const afterOwnerRemoves = tamperedPlugins.map((entry) =>
        entry.package === '@test/secret-owner-a'
          ? { ...entry, config: { note: 'rotated-away' } }
          : entry,
      );
      await savePluginsConfigV2(dataDir, { version: 2, plugins: afterOwnerRemoves });
      await registryReloaded.refreshFromPluginsConfig({ allowSeed: false });
      assert.equal(registryReloaded.authorize('owner-a', refA), false);
      assert.equal(registryReloaded.authorize('thief-b', refA), false);
      assert.equal(registryReloaded.activeSecretRefs().has(refA), false);

      const prunedDoc = JSON.parse(await readFile(pluginSecretOwnersPath(dataDir), 'utf8'));
      assert.equal(prunedDoc.owners[refA], undefined, '所属插件不再引用后必须从归属表裁剪');

      // 5) R3-P1-1: Restarting after pruning must NOT re-seed the rotated/pruned refA to thief-b
      //    even though tampered plugins.json still contains thief-b's smuggled `{ $secretRef: refA }`!
      const registryAfterRestart = new PluginSecretOwnerRegistry({
        dataDir,
        isProviderSecretRef: (ref) => ref === providerSecretRef,
      });
      await registryAfterRestart.load();
      assert.equal(registryAfterRestart.authorize('owner-a', refA), false);
      assert.equal(registryAfterRestart.authorize('thief-b', refA), false);
      assert.equal(registryAfterRestart.authorize('@test/secret-thief-b', refA), false);
      assert.equal(registryAfterRestart.activeSecretRefs().has(refA), false);

      await loader.disposeAll();
      return '非 writeOnly $secretRef 全拦截 + 不可变 plugin-secret-owners.json 归属隔离与按主裁剪全部通过';
    } finally {
      await host.dispose();
      await rm(tmp, { recursive: true, force: true });
    }
  },
);

summary('plugin-loader-v2');
process.exitCode = exitCodeForFailures();
