/**
 * Wave 4 T4.2 · 桌面端 Schema 驱动插件管理视图验收测试。
 *
 * 覆盖四条硬边界：
 *   1. 逐字段投影（`projectPluginList` / `projectPluginMutation` / `projectPluginConfigSchema`）：
 *      剥离未知字段、明文密钥、`$secretRef` 与本地文件路径；拒绝畸形结构与危险键名。
 *   2. IPC 与静态安全审计：
 *      固定白名单通道 `wisp:plugins:{list,enable,disable,configure}`，零通用转发口，
 *      避开 U1 `/^(invoke|send|request|call|rpc|exec|emit)$/i` 启发式正则，
 *      `app.js` 零动态索引访问，`view-plugins.js` 零 `innerHTML` 与零 `window.wisp` 直触，
 *      `copy-assets.mjs` 与 `index.html` 正确登记且符合 CSP / U1 token 长度约束。
 *   3. 真实渲染层（`ui-core.js` + `view-plugins.js` + `app.js`）隔离 `vm` 实测：
 *      - 渲染 active / disabled / error / incompatible / invalid-config 插件与状态徽章、诊断信息
 *      - 启用 / 停用按钮真实触发 `window.wisp.plugins.enable` / `disable`
 *      - Schema 表单生成器按 `string` / `number` / `integer` / `boolean` / `enum` / `writeOnly` 生成控件
 *      - `writeOnly` 密钥字段永不回显明文或 `'********'` 到 DOM/`input.value`，留空提交保留 `'********'`，
 *        填写新值提交发送新值并立即清空输入框
 *      - 客户端必填与类型校验拦截非法提交
 *   4. `view-play.js` 零回归：同容器加载 `view-play.js` 与 `view-plugins.js`，确认 `play.plugins` 仍正常渲染。
 */

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';

import { repoRoot } from './lib/harness.mjs';

const distDirName = process.env['WISP_TEST_DIST'] ?? 'dist';
const distRoot = join(repoRoot, distDirName);

const {
  projectPluginList,
  projectPluginMutation,
  projectPluginConfigSchema,
  projectPlayPluginsResponse,
} = await import(pathToFileURL(join(distRoot, 'desktop', 'projection.js')).href);

const readSrc = (rel) => readFile(join(repoRoot, rel), 'utf8');
const readDistRenderer = async (name) => {
  const fullPath = join(distRoot, 'desktop', 'renderer', name);
  try {
    return await readFile(fullPath, 'utf8');
  } catch (err) {
    throw new Error(`缺少构建产物 ${fullPath}，请先构建（${String(err)}）`);
  }
};

const dtoSrc = await readSrc('src/desktop/dto.ts');
const preloadSrc = await readSrc('src/desktop/preload.cjs');
const projectionSrc = await readSrc('src/desktop/projection.ts');
const mainSrc = await readSrc('src/desktop/main.ts');
const copyAssetsSrc = await readSrc('scripts/copy-assets.mjs');
const htmlSrc = await readSrc('src/desktop/renderer/index.html');
const uiCoreRawSrc = await readSrc('src/desktop/renderer/ui-core.js');
const appRawSrc = await readSrc('src/desktop/renderer/app.js');
const viewPluginsRawSrc = await readSrc('src/desktop/renderer/view-plugins.js');

const uiCoreSrc = await readDistRenderer('ui-core.js');
const viewPluginsSrc = await readDistRenderer('view-plugins.js');
const viewPlaySrc = await readDistRenderer('view-play.js');
const appSrc = await readDistRenderer('app.js');

let checks = 0;
let failures = 0;

async function check(name, fn) {
  checks += 1;
  try {
    await fn();
    console.log('  PASS ' + name);
  } catch (err) {
    failures += 1;
    console.log('  FAIL ' + name + ': ' + (err instanceof Error ? err.message : String(err)));
  }
}

import { makeFakeDom, makeSandbox, flushMicrotasks } from './lib/fake-dom.mjs';


console.log('=== Wave 4 T4.2 · 桌面端插件管理视图与 Schema 表单验收 ===');

// ============ 1. 严格逐字段投影 ============

await check('projectPluginList 逐字段投影并剥离未知字段、明文密钥、$secretRef 与本地路径', async () => {
  const projected = projectPluginList({
    plugins: [
      {
        package: '@wisp/plugin-demo',
        pluginId: 'demo-plugin',
        displayName: 'Demo Plugin',
        description: '位于 C:\\Users\\alice\\secret\\demo 的测试插件',
        version: '1.2.3',
        category: 'game',
        enabled: true,
        state: 'active',
        allowVersionMismatch: false,
        configSchema: {
          type: 'object',
          properties: {
            host: { type: 'string', title: '主机', default: '127.0.0.1' },
            apiKey: {
              type: 'string',
              title: 'API Key',
              writeOnly: true,
              default: 'sk-leaked-schema-default',
              enum: ['sk-enum-leak'],
              const: 'sk-const-leak',
              'x-internal-path': '/Users/alice/secret',
            },
          },
          required: ['host'],
          'x-unknown-keyword': 'drop-me',
        },
        config: {
          host: '127.0.0.1',
          // 模拟上游误传明文密钥或 $secretRef：投影层必须无条件脱敏为 '********'
          apiKey: 'sk-raw-plaintext-secret-must-not-escape',
          nestedSecret: { $secretRef: 'secret:demo:token-123' },
        },
        errorCode: null,
        errorMessage: '加载失败：file:///tmp/secret/plugin/index.js',
        diagnostics: [{ path: '/apiKey', message: '来自 /Users/alice/priv/cfg.json 的错误' }],
        // 非白名单内部字段必须全部剥离
        pkgRoot: 'D:\\workbench\\secret-dir',
        realPkgRoot: '/Users/alice/secret-dir',
        entryPath: 'D:\\workbench\\secret-dir\\index.js',
        command: ['node', '/secret/cmd.js'],
        token: 'super-secret-control-token',
      },
    ],
    extraRootField: 'must-be-dropped',
  });

  assert.strictEqual(projected.plugins.length, 1);
  const p = projected.plugins[0];
  assert.strictEqual(p.package, '@wisp/plugin-demo');
  assert.strictEqual(p.state, 'active');
  assert.strictEqual(p.config.host, '127.0.0.1');
  assert.strictEqual(p.config.apiKey, '********', 'writeOnly 明文必须被投影层强制掩码');
  assert.strictEqual(p.config.nestedSecret, '********', '$secretRef 对象必须被投影层强制掩码');
  assert.strictEqual(p.configSchema.properties.apiKey.writeOnly, true);
  assert.strictEqual('default' in p.configSchema.properties.apiKey, false, 'writeOnly schema 不得透出 default');
  assert.strictEqual('enum' in p.configSchema.properties.apiKey, false, 'writeOnly schema 不得透出 enum');
  assert.strictEqual('const' in p.configSchema.properties.apiKey, false, 'writeOnly schema 不得透出 const');
  assert.strictEqual('x-unknown-keyword' in p.configSchema, false, '未知 schema 关键字应被剥离');
  assert.strictEqual('pkgRoot' in p, false);
  assert.strictEqual('entryPath' in p, false);
  assert.strictEqual('token' in p, false);

  const json = JSON.stringify(projected);
  assert.ok(!json.includes('sk-raw-plaintext-secret'), '不得泄露明文密钥');
  assert.ok(!json.includes('sk-leaked-schema-default'), '不得泄露 schema 默认密钥');
  assert.ok(!json.includes('secret:demo:token-123'), '不得泄露 $secretRef 标识');
  assert.ok(!json.includes('C:\\\\Users\\\\alice'), 'description 路径必须脱敏');
  assert.ok(!json.includes('/tmp/secret/plugin'), 'errorMessage 路径必须脱敏');
  assert.ok(!json.includes('/Users/alice/priv'), 'diagnostics 路径必须脱敏');
  assert.ok(!json.includes('super-secret-control-token'), '不得泄露内部 token');
});

await check('F11 回归：projectPluginList 递归脱敏 oneOf 分支内的 writeOnly 字段（含缺判别键与可空 oneOf）', async () => {
  const oneOfSchema = {
    type: 'object',
    properties: {
      nullableToken: {
        oneOf: [
          { type: 'string', writeOnly: true, default: 'sk-oneof-default-leak' },
          { type: 'null' },
        ],
      },
      auth: {
        oneOf: [
          {
            type: 'object',
            properties: {
              mode: { const: 'token' },
              apiSecret: { type: 'string', writeOnly: true },
            },
            required: ['mode', 'apiSecret'],
          },
          {
            type: 'object',
            properties: {
              mode: { const: 'none' },
              label: { type: 'string' },
            },
            required: ['mode', 'label'],
          },
        ],
      },
    },
  };

  const projected = projectPluginList({
    plugins: [
      {
        package: '@wisp/plugin-oneof-a',
        pluginId: 'oneof-a',
        displayName: 'OneOf Token Mode',
        description: '',
        version: '1.0.0',
        category: null,
        enabled: true,
        state: 'active',
        allowVersionMismatch: false,
        configSchema: oneOfSchema,
        config: {
          nullableToken: 'sk-nullable-secret-plain',
          auth: { mode: 'token', apiSecret: 'sk-variant-secret-plain' },
        },
        errorCode: null,
        errorMessage: null,
        diagnostics: [],
      },
      {
        package: '@wisp/plugin-oneof-b',
        pluginId: 'oneof-b',
        displayName: 'OneOf None Mode',
        description: '',
        version: '1.0.0',
        category: null,
        enabled: true,
        state: 'active',
        allowVersionMismatch: false,
        configSchema: oneOfSchema,
        config: {
          nullableToken: null,
          auth: { mode: 'none', label: 'public-label' },
        },
        errorCode: null,
        errorMessage: null,
        diagnostics: [],
      },
      {
        package: '@wisp/plugin-oneof-c',
        pluginId: 'oneof-c',
        displayName: 'OneOf Malformed Missing Discriminator',
        description: '',
        version: '1.0.0',
        category: null,
        enabled: true,
        state: 'invalid-config',
        allowVersionMismatch: false,
        configSchema: oneOfSchema,
        config: {
          auth: { apiSecret: 'sk-malformed-no-mode-secret' },
        },
        errorCode: 'INVALID_CONFIG',
        errorMessage: 'missing mode',
        diagnostics: [],
      },
    ],
  });

  assert.strictEqual(projected.plugins[0].config.nullableToken, '********');
  assert.strictEqual(projected.plugins[0].config.auth.apiSecret, '********');
  assert.strictEqual(
    'default' in projected.plugins[0].configSchema.properties.nullableToken.oneOf[0],
    false,
    'oneOf 内 writeOnly 分支也不得透出 default',
  );
  assert.strictEqual(projected.plugins[1].config.nullableToken, null);
  assert.strictEqual(projected.plugins[1].config.auth.label, 'public-label');
  assert.strictEqual(
    projected.plugins[2].config.auth.apiSecret,
    '********',
    '缺判别键的畸形 oneOf 配置仍须 fail-closed 脱敏 writeOnly 字段',
  );

  const serialized = JSON.stringify(projected);
  assert.ok(!serialized.includes('sk-nullable-secret-plain'));
  assert.ok(!serialized.includes('sk-variant-secret-plain'));
  assert.ok(!serialized.includes('sk-malformed-no-mode-secret'));
  assert.ok(!serialized.includes('sk-oneof-default-leak'));
});

await check('projectPluginMutation 投影变更结果并拒绝畸形结构与本地路径 package', async () => {
  const mutated = projectPluginMutation({
    plugin: {
      package: 'local:my-plugin',
      pluginId: 'my-plugin',
      displayName: 'My Plugin',
      description: '',
      version: '0.1.0',
      category: null,
      enabled: false,
      state: 'disabled',
      allowVersionMismatch: false,
      configSchema: null,
      config: {},
      errorCode: null,
      errorMessage: null,
      diagnostics: [],
      leaked: 'should-drop',
    },
  });
  assert.strictEqual(mutated.plugin.package, 'local:my-plugin');
  assert.strictEqual(mutated.plugin.state, 'disabled');
  assert.strictEqual('leaked' in mutated.plugin, false);

  // 畸形结构必须抛 ProjectionError
  assert.throws(() => projectPluginList(null));
  assert.throws(() => projectPluginList({ plugins: 'not-array' }));
  assert.throws(() => projectPluginMutation({ plugin: null }));
  assert.throws(() =>
    projectPluginMutation({
      plugin: {
        package: 'file:/Users/alice/secret',
        pluginId: 'x',
        displayName: 'X',
        enabled: true,
        state: 'active',
        config: {},
      },
    }),
  );
  assert.throws(() =>
    projectPluginMutation({
      plugin: {
        package: 'C:\\secret\\plugin',
        pluginId: 'x',
        displayName: 'X',
        enabled: true,
        state: 'active',
        config: {},
      },
    }),
  );
  assert.throws(() =>
    projectPluginMutation({
      plugin: {
        package: 'valid-pkg',
        pluginId: 'valid-pkg',
        displayName: 'Valid',
        enabled: true,
        state: 'bogus-state',
        config: {},
      },
    }),
  );
  assert.throws(() =>
    projectPluginMutation({
      plugin: {
        package: 'valid-pkg',
        pluginId: 'valid-pkg',
        displayName: 'Valid',
        enabled: true,
        state: 'active',
        config: { badNum: Number.NaN },
      },
    }),
  );
  assert.throws(() => projectPluginConfigSchema({ type: 'invalid-type' }));
});

await check('projection.ts 插件投影函数禁用 {...} 展开透传', async () => {
  for (const fn of [
    'projectPluginConfigSchema',
    'projectInstalledPlugin',
    'projectPluginList',
    'projectPluginMutation',
  ]) {
    const idx = projectionSrc.indexOf(`export function ${fn}(`);
    assert.ok(idx > 0, `找不到 ${fn}`);
    const block = projectionSrc.slice(idx, idx + 4500);
    assert.ok(!block.includes('...raw'), `${fn} 不应展开 raw`);
    assert.ok(!block.includes('...value'), `${fn} 不应展开 value`);
  }
});

// ============ 2. IPC 安全与静态审计 ============

await check('四条 wisp:plugins:* 通道在 dto.ts 白名单注册且无通用转发通道', async () => {
  const expected = [
    'wisp:plugins:list',
    'wisp:plugins:enable',
    'wisp:plugins:disable',
    'wisp:plugins:configure',
  ];
  for (const ch of expected) {
    assert.ok(dtoSrc.includes(`'${ch}'`), `dto.ts 缺通道 ${ch}`);
  }
  const defined = [...dtoSrc.matchAll(/'wisp:plugins:([a-z-]+)'/g)].map((m) => m[1]);
  assert.deepStrictEqual(
    defined.sort(),
    ['configure', 'disable', 'enable', 'list'],
    'wisp:plugins:* 应恰好只有四条固定通道',
  );
  const idx = dtoSrc.indexOf('export const IPC_CHANNELS');
  const block = dtoSrc.slice(idx, idx + 2500);
  for (const key of ['IPC.pluginsList', 'IPC.pluginsEnable', 'IPC.pluginsDisable', 'IPC.pluginsConfigure']) {
    assert.ok(block.includes(key), `IPC_CHANNELS 缺 ${key}`);
  }
});

await check('preload.cjs 暴露 window.wisp.plugins 四固定方法且完全避开 U1 通用通道正则', async () => {
  const banned = /^(invoke|send|request|call|rpc|exec|emit)$/i;
  const blockMatch = /plugins: \{([\s\S]*?)\n  \},/.exec(preloadSrc);
  assert.ok(blockMatch !== null, 'preload.cjs 应定义 plugins 命名空间');
  const methodNames = [...blockMatch[1].matchAll(/^\s{4}([a-zA-Z0-9_]+):/gm)].map((m) => m[1]);
  assert.deepStrictEqual(
    methodNames.sort(),
    ['configure', 'disable', 'enable', 'list'],
    'window.wisp.plugins 应恰好暴露 list / enable / disable / configure',
  );
  for (const name of ['plugins', ...methodNames]) {
    assert.ok(!banned.test(name), `${name} 命中 U1 通用通道正则`);
  }
  const wispMatch = /const wisp = \{([\s\S]*?)\n\};/.exec(preloadSrc);
  assert.ok(wispMatch !== null);
  const topKeys = (wispMatch[1].match(/^ {2}[a-zA-Z]+: \{/gm) ?? []).length;
  assert.ok(topKeys <= 24, `window.wisp 顶层键数 ${topKeys} 超过 U1 上限 24`);
  assert.ok(!preloadSrc.includes("require('fs')"));
  assert.ok(!preloadSrc.includes("require('child_process')"));
});

await check('main.ts 注册四条 wisp:plugins:* 处理器并迁移 play:plugins 到 play.plugins RPC', async () => {
  for (const key of ['IPC.pluginsList', 'IPC.pluginsEnable', 'IPC.pluginsDisable', 'IPC.pluginsConfigure']) {
    assert.ok(mainSrc.includes(`handle(${key}`), `main.ts 缺 ${key} 处理器`);
  }
  assert.ok(mainSrc.includes("rpc('plugins.list'"), '应调用 plugins.list RPC');
  assert.ok(mainSrc.includes("rpc('plugins.enable'"), '应调用 plugins.enable RPC');
  assert.ok(mainSrc.includes("rpc('plugins.disable'"), '应调用 plugins.disable RPC');
  assert.ok(mainSrc.includes("rpc('plugins.configure'"), '应调用 plugins.configure RPC');
  assert.ok(mainSrc.includes('requirePluginPackage('), '应严格校验 package 入参');
  assert.ok(mainSrc.includes('requirePluginConfig('), '应严格校验 config 入参');

  const playIdx = mainSrc.indexOf('handle(IPC.playPlugins');
  const playEnd = mainSrc.indexOf('handle(IPC.playPresenceGet', playIdx);
  const playBlock = mainSrc.slice(playIdx, playEnd);
  assert.ok(playBlock.includes("rpc('play.plugins'"), 'playPlugins 应走 @wisp/play 的 play.plugins RPC');
  assert.ok(!playBlock.includes("rpc('plugin.list'"), 'playPlugins 不应再调用退役 plugin.list');
  assert.ok(!playBlock.includes("rpc('plugin.manifest'"), 'playPlugins 不应再调用退役 plugin.manifest');
});

await check('app.js 显式逐方法转发 window.wisp.plugins，零动态索引；copy-assets / index.html / CSP / U1 全部合规', async () => {
  assert.ok(appRawSrc.includes('window.wisp.plugins.list()'));
  assert.ok(appRawSrc.includes('window.wisp.plugins.enable(pkg)'));
  assert.ok(appRawSrc.includes('window.wisp.plugins.disable(pkg)'));
  assert.ok(appRawSrc.includes('window.wisp.plugins.configure(pkg, config)'));
  assert.ok(!/window\.wisp\.plugins\[/.test(appRawSrc), 'app.js 不得动态索引 window.wisp.plugins');
  assert.ok(!/window\.wisp\[/.test(appRawSrc), 'app.js 不得动态索引 window.wisp');

  assert.ok(
    copyAssetsSrc.includes("['src/desktop/renderer/view-plugins.js', 'dist/desktop/renderer/view-plugins.js']"),
    'scripts/copy-assets.mjs 必须登记 view-plugins.js',
  );

  assert.ok(htmlSrc.includes('data-tab="plugins"'), 'index.html 应含插件页签');
  assert.ok(htmlSrc.includes('id="panel-plugins"'), 'index.html 应含插件视图面板');
  assert.ok(htmlSrc.includes("default-src 'none'"), 'index.html 应保持严格 CSP');
  const viewPluginsScriptPos = htmlSrc.indexOf('<script defer src="view-plugins.js"></script>');
  const appScriptPos = htmlSrc.indexOf('<script defer src="app.js"></script>');
  assert.ok(viewPluginsScriptPos > 0, 'index.html 应引入 view-plugins.js');
  assert.ok(viewPluginsScriptPos < appScriptPos, 'view-plugins.js 必须在 app.js 之前加载');

  const stripJsComments = (code) =>
    code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  const viewPluginsCodeOnly = stripJsComments(viewPluginsRawSrc);
  assert.ok(!/\binnerHTML\b/.test(viewPluginsCodeOnly), 'view-plugins.js 禁止使用 innerHTML');
  assert.ok(!/\bwindow\.wisp\b/.test(viewPluginsCodeOnly), 'view-plugins.js 不得直接接触 window.wisp');

  // U1 长度扫描：新增的 HTML 与 SVG path 不得包含 >=40 连续字母数字下划线连字符 token
  const tokenRe = /[A-Za-z0-9_-]{40,}/g;
  assert.strictEqual((htmlSrc.match(tokenRe) ?? []).length, 0, 'index.html 命中 U1 >=40 连续 token 扫描');
  const iconLine = uiCoreRawSrc.split('\n').find((l) => l.includes('plugins:')) ?? '';
  assert.ok(iconLine !== '', 'ui-core.js 应注册 plugins 图标');
  assert.strictEqual((iconLine.match(tokenRe) ?? []).length, 0, 'plugins 图标 path 命中 U1 >=40 连续 token 扫描');
});

// ============ 3. 隔离 vm 真实渲染层交互测试 ============

await check('view-plugins.js 渲染多状态插件列表、启停切换、Schema 表单生成与 writeOnly 零泄漏', async () => {
  const { document, byId } = makeFakeDom({
    lifecycle: 'span',
    'banner-host': 'div',
    'plugins-list': 'ul',
    'plugins-message': 'div',
    'plugins-refresh': 'button',
    'plugin-drawer-mask': 'div',
    'plugin-drawer': 'aside',
    'plugin-form-title': 'h2',
    'plugin-form-meta': 'p',
    'plugin-form-fields': 'div',
    'plugin-config-form': 'form',
    'plugin-form-status': 'div',
    'plg-submit': 'button',
    'plg-cancel': 'button',
    'plg-close': 'button',
    'play-plugins': 'ul',
    'play-presence-plugin': 'select',
    'play-presence-fields': 'div',
    'play-presence-hint': 'p',
    'play-entity': 'select',
    'play-status': 'ul',
    'play-status-hint': 'p',
  });

  const sampleSchema = {
    type: 'object',
    properties: {
      endpoint: { type: 'string', title: '服务地址', description: '目标连接地址' },
      port: { type: 'integer', title: '端口', minimum: 1, maximum: 65535, default: 25565 },
      rate: { type: 'number', title: '采样率', minimum: 0, maximum: 1, default: 0.5 },
      autoReconnect: { type: 'boolean', title: '自动重连', default: true },
      logLevel: { type: 'string', title: '日志级别', enum: ['info', 'warn', 'debug'], default: 'info' },
      apiToken: { type: 'string', title: '访问密钥', writeOnly: true, description: '仅单向写入密钥库' },
    },
    required: ['endpoint', 'port', 'apiToken'],
  };

  let pluginsDb = [
    {
      package: '@wisp/plugin-alpha',
      pluginId: 'alpha',
      displayName: 'Alpha <b>Safe</b>',
      description: '已启用的可配置插件',
      version: '1.0.0',
      category: 'game',
      enabled: true,
      state: 'active',
      allowVersionMismatch: false,
      configSchema: sampleSchema,
      config: {
        endpoint: '127.0.0.1',
        port: 25565,
        rate: 0.75,
        autoReconnect: true,
        logLevel: 'warn',
        apiToken: '********',
      },
      errorCode: null,
      errorMessage: null,
      diagnostics: [],
    },
    {
      package: '@wisp/plugin-beta',
      pluginId: 'beta',
      displayName: 'Beta Disabled',
      description: '已停用插件',
      version: '0.2.0',
      category: 'tool',
      enabled: false,
      state: 'disabled',
      allowVersionMismatch: false,
      configSchema: null,
      config: {},
      errorCode: null,
      errorMessage: null,
      diagnostics: [],
    },
    {
      package: '@wisp/plugin-gamma',
      pluginId: 'gamma',
      displayName: 'Gamma Broken',
      description: '配置错误插件',
      version: '0.3.0',
      category: null,
      enabled: true,
      state: 'invalid-config',
      allowVersionMismatch: false,
      configSchema: null,
      config: {},
      errorCode: 'INVALID_CONFIG',
      errorMessage: '配置校验失败',
      diagnostics: [{ path: '/port', message: '必须是整数' }],
    },
  ];

  const calls = { list: 0, enable: [], disable: [], configure: [] };

  const wispBridge = {
    providers: {
      presets: async () => ({ ok: true, value: { families: [] } }),
      list: async () => ({ ok: true, value: { providers: [] } }),
    },
    entities: { list: async () => ({ ok: true, value: { entities: [] } }) },
    chat: {},
    desktop: {
      status: async () => ({
        ok: true,
        value: { lifecycle: 'ready', canControl: true, dataDir: 'D:/tmp', kernel: { halted: false }, error: null },
      }),
      restart: async () => ({ ok: true, value: null }),
      onState: () => () => {},
    },
    kernel: { halt: async () => ({ ok: true, value: {} }), resume: async () => ({ ok: true, value: {} }) },
    play: {
      plugins: async () => ({
        ok: true,
        value: projectPlayPluginsResponse({
          plugins: [
            {
              pluginId: 'play-demo',
              displayName: 'Play Demo',
              gameId: 'demo-game',
              ready: true,
              addressFields: [{ name: 'host', type: 'string', required: true }],
              identityFieldNames: ['username'],
              identityUsernameOnly: true,
            },
          ],
        }),
      }),
      presence: async () => ({ ok: true, value: { present: false, pluginId: null, label: null, address: null, reportedAt: null } }),
      reportPresence: async () => ({ ok: true, value: {} }),
      clearPresence: async () => ({ ok: true, value: {} }),
      status: async () => ({ ok: true, value: { entityId: 'e1', games: [] } }),
      leave: async () => ({ ok: true, value: { ok: true } }),
    },
    plugins: {
      list: async () => {
        calls.list += 1;
        return { ok: true, value: projectPluginList({ plugins: pluginsDb }) };
      },
      enable: async (pkg) => {
        calls.enable.push(pkg);
        pluginsDb = pluginsDb.map((p) =>
          p.package === pkg ? { ...p, enabled: true, state: 'active' } : p,
        );
        const found = pluginsDb.find((p) => p.package === pkg);
        return { ok: true, value: projectPluginMutation({ plugin: found }) };
      },
      disable: async (pkg) => {
        calls.disable.push(pkg);
        pluginsDb = pluginsDb.map((p) =>
          p.package === pkg ? { ...p, enabled: false, state: 'disabled' } : p,
        );
        const found = pluginsDb.find((p) => p.package === pkg);
        return { ok: true, value: projectPluginMutation({ plugin: found }) };
      },
      configure: async (pkg, config) => {
        calls.configure.push({ pkg, config });
        pluginsDb = pluginsDb.map((p) =>
          p.package === pkg
            ? {
                ...p,
                config: {
                  ...config,
                  // 模拟后端脱敏回显
                  apiToken: config.apiToken ? '********' : undefined,
                },
              }
            : p,
        );
        const found = pluginsDb.find((p) => p.package === pkg);
        return { ok: true, value: projectPluginMutation({ plugin: found }) };
      },
    },
  };

  const sandbox = makeSandbox(document, wispBridge);
  vm.createContext(sandbox);
  vm.runInContext(uiCoreSrc, sandbox, { filename: 'ui-core.js' });
  vm.runInContext(viewPlaySrc, sandbox, { filename: 'view-play.js' });
  vm.runInContext(viewPluginsSrc, sandbox, { filename: 'view-plugins.js' });
  vm.runInContext(appSrc, sandbox, { filename: 'app.js' });
  await flushMicrotasks();

  // 进入 plugins 视图，触发 refreshPlugins()
  sandbox.__wisp.showView('plugins');
  await flushMicrotasks();

  assert.ok(calls.list >= 1, '进入 plugins 视图应调用 plugins.list()');
  const listNode = byId.get('plugins-list');
  assert.strictEqual(listNode.children.length, 3, '应渲染 3 张插件卡片');

  // 校验状态徽章与诊断信息
  const cards = listNode.children;
  assert.strictEqual(cards[0].getAttribute('data-plugin-state'), 'active');
  assert.strictEqual(cards[0].querySelector('[data-role="plugin-state"]').textContent, '运行中');
  assert.strictEqual(cards[0].querySelector('[data-role="plugin-category"]').textContent, 'game');
  assert.ok(cards[0].textContent.includes('Alpha <b>Safe</b>'), '文本应按纯文本安全展示');
  assert.strictEqual(cards[1].getAttribute('data-plugin-state'), 'disabled');
  assert.strictEqual(cards[1].querySelector('[data-role="plugin-state"]').textContent, '已停用');
  assert.strictEqual(cards[2].getAttribute('data-plugin-state'), 'invalid-config');
  assert.strictEqual(cards[2].querySelector('[data-role="plugin-state"]').textContent, '配置无效');
  assert.ok(cards[2].querySelector('[data-role="plugin-error"]').textContent.includes('INVALID_CONFIG'));
  assert.ok(cards[2].querySelector('[data-role="plugin-error"]').textContent.includes('/port: 必须是整数'));

  // 点击停用 Alpha
  const disableBtn = cards[0].querySelector('[data-action="disable"]');
  assert.ok(disableBtn !== null, '已启用插件应有停用按钮');
  disableBtn.click();
  await flushMicrotasks();
  assert.deepStrictEqual(calls.disable, ['@wisp/plugin-alpha']);
  assert.strictEqual(byId.get('plugins-list').children[0].getAttribute('data-plugin-state'), 'disabled');

  // 点击启用 Beta
  const enableBetaBtn = byId.get('plugins-list').children[1].querySelector('[data-action="enable"]');
  assert.ok(enableBetaBtn !== null, '已停用插件应有启用按钮');
  enableBetaBtn.click();
  await flushMicrotasks();
  assert.deepStrictEqual(calls.enable, ['@wisp/plugin-beta']);
  assert.strictEqual(byId.get('plugins-list').children[1].getAttribute('data-plugin-state'), 'active');

  // 点击配置 Alpha -> 检查 Schema 驱动表单控件
  const cfgBtn = byId.get('plugins-list').children[0].querySelector('[data-action="configure"]');
  assert.ok(cfgBtn !== null, '带 configSchema 的插件应有配置按钮');
  assert.strictEqual(
    byId.get('plugins-list').children[1].querySelector('[data-action="configure"]'),
    null,
    '无 configSchema 的插件不应显示配置按钮',
  );
  cfgBtn.click();
  await flushMicrotasks();

  assert.ok(byId.get('plugin-drawer').classList.contains('is-in'), '点击配置后抽屉应打开');
  const fieldsHost = byId.get('plugin-form-fields');

  const endpointInput = fieldsHost.querySelector('[data-field-input="endpoint"]');
  const portInput = fieldsHost.querySelector('[data-field-input="port"]');
  const rateInput = fieldsHost.querySelector('[data-field-input="rate"]');
  const reconnectInput = fieldsHost.querySelector('[data-field-input="autoReconnect"]');
  const logLevelSelect = fieldsHost.querySelector('[data-field-input="logLevel"]');
  const apiTokenInput = fieldsHost.querySelector('[data-field-input="apiToken"]');

  assert.strictEqual(endpointInput.type, 'text');
  assert.strictEqual(endpointInput.value, '127.0.0.1');
  assert.strictEqual(portInput.type, 'number');
  assert.strictEqual(portInput.value, '25565');
  assert.strictEqual(rateInput.type, 'number');
  assert.strictEqual(rateInput.value, '0.75');
  assert.strictEqual(reconnectInput.type, 'checkbox');
  assert.strictEqual(reconnectInput.checked, true);
  assert.strictEqual(logLevelSelect.tagName, 'SELECT');
  assert.strictEqual(logLevelSelect.value, 'warn');

  // writeOnly 严格检查：必须是 password、placeholder 提示留空保持不变、input.value 必须为空且 DOM 不含掩码/明文
  assert.strictEqual(apiTokenInput.type, 'password', 'writeOnly 字段必须是 password 输入框');
  assert.strictEqual(apiTokenInput.placeholder, '已配置（留空保持不变）');
  assert.strictEqual(apiTokenInput.value, '', 'writeOnly 输入框不得预填任何值或掩码');
  const drawerSnapshot = fieldsHost.serializeTree();
  assert.ok(!drawerSnapshot.includes('********'), 'writeOnly 掩码不得预填进 DOM');

  // 客户端校验拦截：非法整数端口不应调用 configure
  portInput.value = '12.5';
  byId.get('plugin-config-form').dispatchEvent({ type: 'submit', preventDefault() {} });
  await flushMicrotasks();
  assert.strictEqual(calls.configure.length, 0, '非法整数应被客户端校验拦截');
  assert.ok(byId.get('plugin-form-status').textContent.includes('整数'));

  // 留空 writeOnly 提交：必须回传 '********' 以保留既有 $secretRef
  endpointInput.value = '10.0.0.2';
  portInput.value = '25566';
  rateInput.value = '0.25';
  reconnectInput.checked = false;
  logLevelSelect.value = 'debug';
  byId.get('plugin-config-form').dispatchEvent({ type: 'submit', preventDefault() {} });
  await flushMicrotasks();

  assert.strictEqual(calls.configure.length, 1);
  // vm realm 内创建的对象原型与宿主 Object.prototype 不同，序列化回宿主比较精确值与类型
  assert.deepStrictEqual(JSON.parse(JSON.stringify(calls.configure[0])), {
    pkg: '@wisp/plugin-alpha',
    config: {
      endpoint: '10.0.0.2',
      port: 25566,
      rate: 0.25,
      autoReconnect: false,
      logLevel: 'debug',
      apiToken: '********',
    },
  });
  assert.ok(!byId.get('plugin-drawer').classList.contains('is-in'), '保存成功后抽屉应关闭');

  // 再次打开配置抽屉，填入新密钥提交 -> 发送新值且提交后清空输入框
  byId.get('plugins-list').children[0].querySelector('[data-action="configure"]').click();
  await flushMicrotasks();
  const tokenInput2 = byId.get('plugin-form-fields').querySelector('[data-field-input="apiToken"]');
  assert.strictEqual(tokenInput2.value, '');
  tokenInput2.value = 'new-rotated-secret-value';
  byId.get('plugin-config-form').dispatchEvent({ type: 'submit', preventDefault() {} });
  await flushMicrotasks();

  assert.strictEqual(calls.configure.length, 2);
  assert.strictEqual(calls.configure[1].config.apiToken, 'new-rotated-secret-value');
  assert.strictEqual(tokenInput2.value, '', '提交后必须立即清空 password 输入框');
  assert.ok(
    !byId.get('plugin-form-fields').serializeTree().includes('new-rotated-secret-value'),
    '提交并关闭后 DOM 不得残留明文密钥',
  );

  // 同容器零回归验证：切到 play 视图仍正常消费 play.plugins
  sandbox.__wisp.showView('play');
  await flushMicrotasks();
  assert.strictEqual(byId.get('play-plugins').children.length, 1);
  assert.ok(byId.get('play-plugins').children[0].textContent.includes('Play Demo'));
});

console.log('');
if (failures > 0) {
  console.log(failures + ' / ' + checks + ' 项失败');
  process.exit(1);
}
console.log(checks + ' 项通过');
