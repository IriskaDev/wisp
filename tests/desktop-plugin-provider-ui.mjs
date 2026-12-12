/**
 * E16 · 桌面端插件化 LLM Provider 界面与鉴权交互。
 *
 * ## 这个套件在防什么
 *
 * Task 1 把「插件可以自己托管一个 Provider」变成内核能力；本套件守的是
 * **桌面端那一半**，风险集中在五个面：
 *
 * 1. **权限面**：为登录流程新增了 4 条 IPC。任何一条被做成通用转发口，
 *    或渲染层能把任意字符串交给 `shell.openExternal`，就等于把「让主进程
 *    打开任意 URL」交出去 —— 所以 `authUrl` 必须只允许 `https:`。
 * 2. **契约面**：`window.wisp` 顶层必须**恰好 7 个键**（U1 / E7 / E11 共同
 *    锁死）。4 个新方法只能挂在 `wisp.providers` 下。
 * 3. **渲染面**：零 `innerHTML`。插件给的名字与登录链接都是外部数据。
 * 4. **交互面**：两阶段登录的轮询必须是**条件式串行**，并且在离开页签、
 *    取消、认证终态时立刻停表 —— 否则后台空转，且旧回包会覆写新状态。
 * 5. **存量面**：`E4` 的服务商表单不变量（`#pf-preset`、`拉取模型`、
 *    `密钥已配置`、`已创建`/`已保存`）不能被插件化改造打破。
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
  projectProviderList,
  projectProviderView,
  projectProviderProtocols,
  projectProviderAuthLogin,
  projectProviderAuthCancel,
  projectProviderAuthLogout,
  projectProviderMutation,
  projectPresets,
  ProjectionError,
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
const htmlSrc = await readSrc('src/desktop/renderer/index.html');
const viewProvidersSrc = await readDistRenderer('view-providers.js');
const viewCompanionsSrc = await readDistRenderer('view-companions.js');
const uiCoreSrc = await readDistRenderer('ui-core.js');
const appSrc = await readDistRenderer('app.js');
const viewProvidersRaw = await readSrc('src/desktop/renderer/view-providers.js');
const viewCompanionsRaw = await readSrc('src/desktop/renderer/view-companions.js');

const { makeFakeDom, makeSandbox, flushMicrotasks } = await import(
  pathToFileURL(join(repoRoot, 'tests', 'lib', 'fake-dom.mjs')).href
);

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

console.log('=== E16 · 桌面端插件化 LLM Provider 界面与鉴权交互 ===');

// ---------------------------------------------------------------------------
// A. 窄通道与顶层键契约
// ---------------------------------------------------------------------------

const NEW_CHANNELS = [
  ['providerProtocols', 'wisp:provider:protocols'],
  ['providerAuthLogin', 'wisp:provider:auth-login'],
  ['providerAuthCancel', 'wisp:provider:auth-cancel'],
  ['providerAuthLogout', 'wisp:provider:auth-logout'],
];

await check('dto.ts 定义 4 条固定通道并全部登记进 IPC_CHANNELS', async () => {
  for (const [key, channel] of NEW_CHANNELS) {
    assert.ok(
      dtoSrc.includes(`${key}: '${channel}'`),
      `dto.ts 应定义 ${key}: '${channel}'`,
    );
  }
  const idx = dtoSrc.indexOf('export const IPC_CHANNELS');
  assert.ok(idx >= 0, '应有 IPC_CHANNELS 白名单');
  const block = dtoSrc.slice(idx, idx + 6000);
  for (const [key] of NEW_CHANNELS) {
    assert.ok(block.includes(`IPC.${key}`), `IPC_CHANNELS 缺 ${key}`);
  }
});

await check('preload 只在 wisp.providers 下追加方法，顶层仍是 7 个键', async () => {
  for (const [key, channel] of NEW_CHANNELS) {
    assert.ok(preloadSrc.includes(`'${channel}'`), `preload 应使用通道 ${channel}`);
  }
  // 顶层键集合：从 `const wisp = {` 之后按 2 空格缩进抓 `xxx: {`
  const start = preloadSrc.indexOf('const wisp = {');
  assert.ok(start >= 0, 'preload 应有 `const wisp = {`');
  const tail = preloadSrc.slice(start);
  const topKeys = [...tail.matchAll(/^ {2}([A-Za-z][A-Za-z0-9]*): \{/gm)].map((m) => m[1]);
  assert.deepEqual(
    topKeys.sort(),
    ['chat', 'desktop', 'entities', 'kernel', 'play', 'plugins', 'providers'].sort(),
    `window.wisp 顶层必须恰好 7 个键，实际：${topKeys.join(', ')}`,
  );
  // 4 个方法真的挂在 providers 上
  const providersBlock = tail.slice(
    tail.indexOf('providers: {'),
    tail.indexOf('entities: {'),
  );
  for (const method of ['protocols', 'authLogin', 'authCancel', 'authLogout']) {
    assert.ok(
      new RegExp(`\\b${method}:`).test(providersBlock),
      `providers 下缺方法 ${method}`,
    );
  }
  // 不能出现通用转发口
  assert.ok(
    !/providers:\s*\{[\s\S]*?\b(ipcRenderer|invoke)\s*\(\s*channel\b/.test(providersBlock),
    'providers 不得存在任意 channel 转发',
  );
});

await check('主进程 4 条 handler 全部存在且锚定在 trusted event 上', async () => {
  for (const [key] of NEW_CHANNELS) {
    assert.ok(
      mainSrc.includes(`handle(IPC.${key}`),
      `主进程缺 handle(IPC.${key})`,
    );
  }
  // handle() 内部统一校验 event 来源
  const handleStart = mainSrc.indexOf('function handle<');
  assert.ok(handleStart >= 0, '应有统一的 handle() 包装');
  const handleBody = mainSrc.slice(handleStart, handleStart + 1200);
  assert.ok(
    handleBody.includes('assertTrustedSender'),
    'handle() 必须统一校验 event 来源',
  );
});

await check('No 8th namespace：dto/preload/renderer 均未新增 window.wisp 顶层键', async () => {
  for (const [name, src] of [
    ['view-providers.js', viewProvidersRaw],
    ['view-companions.js', viewCompanionsRaw],
  ]) {
    // 渲染层不得直接触碰 window.wisp（一律走 ui-core 暴露的 wisp）
    const direct = src.match(/window\.wisp\b|\bglobal\.wisp\b/g) ?? [];
    assert.equal(
      direct.length,
      0,
      `${name} 不得直接访问 window.wisp（发现 ${direct.length} 处）`,
    );
  }
});

// ---------------------------------------------------------------------------
// B. 零 innerHTML
// ---------------------------------------------------------------------------

await check('渲染层零 innerHTML / outerHTML / insertAdjacentHTML（只查真实赋值）', async () => {
  for (const [name, src] of [
    ['view-providers.js', viewProvidersRaw],
    ['view-companions.js', viewCompanionsRaw],
  ]) {
    const hits = [...src.matchAll(/\.(?:inner|outer)HTML\s*=|insertAdjacentHTML\s*\(/g)];
    assert.equal(hits.length, 0, `${name} 出现 ${hits.length} 处 HTML 注入点`);
  }
});

// ---------------------------------------------------------------------------
// C. authUrl 严格 https（投影负例）
// ---------------------------------------------------------------------------

function makeProviderPayload(overrides = {}) {
  return {
    id: 'acme',
    version: 0,
    displayName: 'Acme',
    protocol: 'plugin',
    baseUrl: '',
    modelsPath: null,
    preset: null,
    secret: { configured: false, mask: null, storage: 'plain-restricted', issue: null },
    cachedModelCount: 0,
    modelsFetchedAtMs: null,
    modelsFreshness: 'empty',
    lastModelsError: null,
    referencedByCount: 0,
    source: 'plugin',
    pluginId: 'wisp-plugin-acme',
    editable: false,
    deletable: false,
    protocolAvailable: true,
    auth: {
      state: 'unauthenticated',
      accountLabel: null,
      message: null,
      expiresAtMs: null,
      authUrl: null,
    },
    createdAtMs: 0,
    updatedAtMs: 0,
    modelsCache: null,
    referencedBy: [],
    cleanupPending: false,
    ...overrides,
  };
}

await check('投影拒绝非 https 的 authUrl（javascript / file / http / data）', async () => {
  const badUrls = [
    'javascript:alert(1)',
    'file:///C:/Windows/System32/calc.exe',
    'http://example.com/login',
    'data:text/html;base64,PHNjcmlwdD4=',
    'ftp://example.com/x',
    'not-a-url',
  ];
  for (const url of badUrls) {
    const payload = makeProviderPayload();
    payload.auth = { ...payload.auth, state: 'pending', authUrl: url };
    assert.throws(
      () => projectProviderView(payload),
      (err) => err instanceof ProjectionError || err.name === 'ProjectionError',
      `authUrl=${url} 必须被投影层拒绝`,
    );
  }
  // https 必须通过
  const okPayload = makeProviderPayload();
  okPayload.auth = {
    ...okPayload.auth,
    state: 'pending',
    authUrl: 'https://login.example.com/device?code=abc',
  };
  const projected = projectProviderView(okPayload);
  assert.equal(projected.auth.authUrl, 'https://login.example.com/device?code=abc');
});

await check('projectProviderAuthLogin 同样只放行 https，且 status 白名单生效', async () => {
  assert.throws(
    () =>
      projectProviderAuthLogin({
        providerId: 'acme',
        status: 'pending',
        authUrl: 'http://evil.example.com',
        opened: false,
        message: null,
      }),
    (err) => err instanceof ProjectionError || err.name === 'ProjectionError',
  );
  const good = projectProviderAuthLogin({
    providerId: 'acme',
    status: 'pending',
    authUrl: 'https://login.example.com/x',
    opened: true,
    message: null,
  });
  assert.equal(good.authUrl, 'https://login.example.com/x');
  assert.equal(good.opened, true);
  assert.throws(
    () =>
      projectProviderAuthLogin({
        providerId: 'acme',
        status: 'weird',
        authUrl: null,
        opened: false,
        message: null,
      }),
    (err) => err instanceof ProjectionError || err.name === 'ProjectionError',
  );
});

await check('cancel / logout 投影逐字段重建（不透传未知字段）', async () => {
  const cancel = projectProviderAuthCancel({
    providerId: 'acme',
    cancelled: true,
    extra: 'must-be-dropped',
  });
  assert.deepEqual(Object.keys(cancel).sort(), ['cancelled', 'providerId']);
  const logout = projectProviderAuthLogout({
    providerId: 'acme',
    loggedOut: true,
    token: 'must-be-dropped',
  });
  assert.deepEqual(Object.keys(logout).sort(), ['loggedOut', 'providerId']);
});

// ---------------------------------------------------------------------------
// D. 投影：两类 Provider 与动态协议
// ---------------------------------------------------------------------------

await check('provider.list 同时容纳配置型与插件型，且字段语义正确', async () => {
  const configured = {
    id: 'p-11111111-1111-4111-8111-111111111111',
    version: 3,
    displayName: '常规服务商',
    protocol: 'openai-compatible',
    baseUrl: 'https://api.example.com',
    modelsPath: null,
    preset: null,
    secret: { configured: true, mask: '********abcd', storage: 'plain-restricted', issue: null },
    cachedModelCount: 2,
    modelsFetchedAtMs: 1,
    modelsFreshness: 'fresh',
    lastModelsError: null,
    referencedByCount: 1,
    source: 'configured',
    pluginId: null,
    editable: true,
    deletable: true,
    protocolAvailable: true,
    auth: null,
  };
  const list = projectProviderList({
    revision: 5,
    providers: [configured, makeProviderPayload()],
  });
  assert.equal(list.providers.length, 2);
  const [a, b] = list.providers;
  assert.equal(a.source, 'configured');
  assert.equal(a.editable, true);
  assert.equal(a.auth, null);
  assert.equal(b.source, 'plugin');
  assert.equal(b.pluginId, 'wisp-plugin-acme');
  assert.equal(b.editable, false);
  assert.equal(b.deletable, false);
  assert.equal(b.protocol, 'plugin');
  assert.equal(b.auth.state, 'unauthenticated');

  // 插件协议 id 也是合法的 protocol 值
  const withPluginProtocol = projectProviderList({
    revision: 6,
    providers: [
      {
        ...configured,
        protocol: 'acme-native',
        protocolAvailable: false,
      },
    ],
  });
  assert.equal(withPluginProtocol.providers[0].protocol, 'acme-native');
  assert.equal(withPluginProtocol.providers[0].protocolAvailable, false);

  // 非法协议 id 仍然被拒
  assert.throws(
    () => projectProviderList({ revision: 1, providers: [{ ...configured, protocol: 'has space' }] }),
    (err) => err instanceof ProjectionError || err.name === 'ProjectionError',
  );
});

await check('projectProviderProtocols 逐字段重建（含 presets 与 authMode）', async () => {
  const view = projectProviderProtocols({
    protocols: [
      {
        id: 'openai-compatible',
        displayName: 'openai-compatible',
        authMode: 'api-key',
        builtin: true,
        pluginId: null,
        defaultModelsPath: null,
        presets: [],
      },
      {
        id: 'acme-native',
        displayName: 'Acme 原生协议',
        authMode: 'none',
        builtin: false,
        pluginId: 'wisp-plugin-acme',
        defaultModelsPath: '/v3/config',
        presets: [
          {
            id: 'acme',
            displayName: 'Acme',
            protocol: 'acme-native',
            variants: [
              { id: 'cn', displayName: '中国区', baseUrl: 'https://copilot.example.com', modelsPath: '/v3/config' },
            ],
          },
        ],
        extra: 'must-be-dropped',
      },
    ],
  });
  assert.equal(view.protocols.length, 2);
  assert.equal(view.protocols[0].builtin, true);
  const plugin = view.protocols[1];
  assert.equal(plugin.authMode, 'none');
  assert.equal(plugin.pluginId, 'wisp-plugin-acme');
  assert.equal(plugin.defaultModelsPath, '/v3/config');
  assert.equal(plugin.presets.length, 1);
  assert.equal(plugin.presets[0].variants[0].baseUrl, 'https://copilot.example.com');
  assert.equal('extra' in plugin, false);

  // 非法 authMode 被拒
  assert.throws(
    () =>
      projectProviderProtocols({
        protocols: [
          { id: 'x', displayName: 'x', authMode: 'oauth', builtin: false, pluginId: null, defaultModelsPath: null, presets: [] },
        ],
      }),
    (err) => err instanceof ProjectionError || err.name === 'ProjectionError',
  );
});

await check('presets 投影允许插件协议 id（不再塌成 openai-compatible）', async () => {
  const view = projectPresets({
    families: [
      {
        familyId: 'acme',
        displayName: 'Acme',
        aliases: [],
        variants: [
          {
            variantId: 'cn',
            displayName: '中国区',
            baseUrl: 'https://copilot.example.com',
            modelsPath: null,
            suggestedName: 'Acme',
            protocol: 'acme-native',
          },
        ],
      },
    ],
  });
  assert.equal(view.families[0].variants[0].protocol, 'acme-native');
});

// ---------------------------------------------------------------------------
// E. 真实渲染层：view-providers.js（隔离 vm）
// ---------------------------------------------------------------------------

function makeRendererDocument() {
  return makeFakeDom({
    lifecycle: 'span',
    'banner-host': 'div',
    'provider-list': 'ul',
    'provider-search': 'input',
    'provider-refresh': 'button',
    'provider-new': 'button',
    'provider-message': 'div',
    'provider-drawer-mask': 'div',
    'provider-drawer': 'aside',
    'provider-form-title': 'h2',
    'provider-form': 'form',
    'pf-preset-chips': 'div',
    'pf-preset': 'select',
    'pf-name': 'input',
    'pf-protocol': 'select',
    'pf-protocol-hint': 'p',
    'pf-base-url': 'input',
    'pf-models-path': 'input',
    'pf-secret': 'input',
    'pf-ack': 'input',
    'pf-submit': 'button',
    'pf-cancel': 'button',
    'pf-fetch-models': 'button',
    'pf-test': 'button',
    'pf-status': 'div',
    'pf-models-wrap': 'fieldset',
    'pf-models': 'ul',
    'pf-models-hint': 'p',
  });
}

function flattenText(node) {
  const parts = [];
  const visit = (n) => {
    if (n === null || n === undefined) return;
    if (typeof n === 'string') {
      parts.push(n);
      return;
    }
    if (n.nodeType === 3 || typeof n.textContent === 'string') {
      if (n.textContent) parts.push(String(n.textContent));
    }
    const kids = n.children ?? n.childNodes ?? [];
    for (const kid of kids) visit(kid);
  };
  visit(node);
  return parts.join(' ');
}

function findButtons(node, label) {
  const out = [];
  const visit = (n) => {
    if (n === null || n === undefined) return;
    if (n.tagName === 'BUTTON' && String(n.textContent ?? '').trim() === label) out.push(n);
    for (const kid of (n.children ?? n.childNodes ?? [])) visit(kid);
  };
  visit(node);
  return out;
}

function findCards(document) {
  const list = document.getElementById
    ? document.getElementById('provider-list')
    : null;
  return list ? [...(list.children ?? list.childNodes ?? [])] : [];
}

await check('view-providers 渲染插件卡片：登录按钮、认证态胶囊、无编辑/删除', async () => {
  const { document } = makeRendererDocument();
  let loginCalls = 0;
  let listCalls = 0;
  let authState = 'unauthenticated';
  const providers = [
    {
      ...makeProviderPayload(),
      auth: { state: 'unauthenticated', accountLabel: null, message: null, expiresAtMs: null, authUrl: null },
    },
  ];

  const wispBridge = {
    providers: {
      presets: async () => ({ ok: true, value: { families: [] } }),
      protocols: async () => ({
        ok: true,
        value: projectProviderProtocols({
          protocols: [
            { id: 'openai-compatible', displayName: 'openai', authMode: 'api-key', builtin: true, pluginId: null, defaultModelsPath: null, presets: [] },
            { id: 'acme-native', displayName: 'CB', authMode: 'none', builtin: false, pluginId: 'wisp-plugin-acme', defaultModelsPath: '/v3/config', presets: [] },
          ],
        }),
      }),
      list: async () => {
        listCalls += 1;
        return {
          ok: true,
          value: projectProviderList({
            revision: 1,
            providers: providers.map((p) => ({
              ...p,
              auth: stateWith(p, authState),
            })),
          }),
        };
      },
      get: async (providerId) => {
        const provider = providers.find((p) => p.id === providerId);
        return {
          ok: true,
          value: { provider: projectProviderView({ ...provider, auth: stateWith(provider, authState) }) },
        };
      },
      authLogin: async () => {
        loginCalls += 1;
        authState = 'pending';
        return {
          ok: true,
          value: projectProviderAuthLogin({
            providerId: 'acme',
            status: 'pending',
            authUrl: 'https://login.example.com/device',
            opened: true,
            message: null,
          }),
        };
      },
      authCancel: async () => {
        authState = 'unauthenticated';
        return {
          ok: true,
          value: projectProviderAuthCancel({ providerId: 'acme', cancelled: true }),
        };
      },
      authLogout: async () => ({ ok: true, value: projectProviderAuthLogout({ providerId: 'acme', loggedOut: true }) }),
      fetchModels: async () => ({ ok: true, value: { providerId: 'acme', source: 'remote', models: [], fetchedAtMs: 1, cachePersisted: true } }),
      test: async () => ({ ok: true, value: { providerId: 'acme', ok: true, latencyMs: 12 } }),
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
    kernel: {
      halt: async () => ({ ok: true, value: {} }),
      resume: async () => ({ ok: true, value: {} }),
      metrics: async () => ({ ok: true, value: {} }),
      quota: async () => ({ ok: true, value: {} }),
    },
    play: { plugins: async () => ({ ok: true, value: { plugins: [] } }) },
    plugins: { list: async () => ({ ok: true, value: { plugins: [] } }) },
  };

  const sandbox = makeSandbox(document, wispBridge);
  vm.createContext(sandbox);
  vm.runInContext(uiCoreSrc, sandbox, { filename: 'ui-core.js' });
  vm.runInContext(viewProvidersSrc, sandbox, { filename: 'view-providers.js' });
  vm.runInContext(appSrc, sandbox, { filename: 'app.js' });
  await flushMicrotasks();

  const wisp = sandbox.window.__wisp;
  wisp.showView('providers');
  await flushMicrotasks();
  await new Promise((r) => setTimeout(r, 40));

  const list = document.getElementById('provider-list');
  const text = flattenText(list);
  assert.ok(text.includes('Acme'), `卡片应显示名称，实际：${text}`);
  assert.ok(text.includes('插件提供'), `卡片应标注插件来源，实际：${text}`);

  const loginButtons = findButtons(list, '登录');
  assert.equal(loginButtons.length, 1, `未登录时应有一个「登录」按钮，实际 ${loginButtons.length}`);
  assert.equal(findButtons(list, '编辑').length, 0, '插件卡片不得出现「编辑」');
  assert.equal(findButtons(list, '删除').length, 0, '插件卡片不得出现「删除」');
  assert.equal(findButtons(list, '前往插件设置').length, 1, '始终应有「前往插件设置」');

  // 点击登录 → 进入 pending，出现取消登录 + 复制链接
  loginButtons[0].dispatchEvent({ type: 'click' });
  await flushMicrotasks();
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(loginCalls, 1, '点击「登录」应调用 providers.authLogin 一次');

  const afterLogin = flattenText(document.getElementById('provider-list'));
  assert.ok(afterLogin.includes('登录中'), `应显示登录中状态，实际：${afterLogin}`);
  assert.ok(
    afterLogin.includes('login.example.com'),
    `应展示可复制的登录链接文本，实际：${afterLogin}`,
  );
  const cancelButtons = findButtons(document.getElementById('provider-list'), '取消登录');
  assert.equal(cancelButtons.length, 1, '登录中应出现「取消登录」');

  // 取消 → 回退未登录并停表
  cancelButtons[0].dispatchEvent({ type: 'click' });
  await flushMicrotasks();
  await new Promise((r) => setTimeout(r, 60));
  const afterCancel = flattenText(document.getElementById('provider-list'));
  assert.ok(afterCancel.includes('未登录'), `取消后应回退未登录，实际：${afterCancel}`);
  assert.equal(
    findButtons(document.getElementById('provider-list'), '取消登录').length,
    0,
    '取消后不得残留「取消登录」',
  );

  await wisp.showView('companions');
  await flushMicrotasks();
});

function stateWith(provider, authState) {
  return {
    state: authState,
    accountLabel: authState === 'authenticated' ? 'tester' : null,
    message: null,
    expiresAtMs: null,
    authUrl: authState === 'pending' ? 'https://login.example.com/device' : null,
  };
}

await check('登录后自动刷新模型并切到已登录态（轮询收敛）', async () => {
  const { document } = makeRendererDocument();
  let authState = 'unauthenticated';
  let fetchModelsCalls = 0;
  const providers = [makeProviderPayload()];

  const wispBridge = {
    providers: {
      presets: async () => ({ ok: true, value: { families: [] } }),
      protocols: async () => ({ ok: true, value: { protocols: [] } }),
      list: async () => ({
        ok: true,
        value: projectProviderList({
          revision: 1,
          providers: providers.map((p) => ({ ...p, auth: stateWith(p, authState) })),
        }),
      }),
      get: async (providerId) => {
        const provider = providers.find((p) => p.id === providerId);
        return { ok: true, value: { provider: projectProviderView({ ...provider, auth: stateWith(provider, authState) }) } };
      },
      authLogin: async () => {
        authState = 'pending';
        // 模拟后台很快认证成功：下一次轮询就会看到 authenticated
        setTimeout(() => {
          authState = 'authenticated';
        }, 20);
        return {
          ok: true,
          value: projectProviderAuthLogin({
            providerId: 'acme',
            status: 'pending',
            authUrl: 'https://login.example.com/device',
            opened: false,
            message: null,
          }),
        };
      },
      fetchModels: async () => {
        fetchModelsCalls += 1;
        return {
          ok: true,
          value: {
            providerId: 'acme',
            source: 'remote',
            models: [{ id: 'm1', displayName: 'M1' }],
            fetchedAtMs: 1,
            cachePersisted: true,
          },
        };
      },
      authCancel: async () => ({ ok: true, value: projectProviderAuthCancel({ providerId: 'acme', cancelled: true }) }),
      authLogout: async () => ({ ok: true, value: projectProviderAuthLogout({ providerId: 'acme', loggedOut: true }) }),
      test: async () => ({ ok: true, value: { providerId: 'acme', ok: true, latencyMs: 1 } }),
    },
    entities: { list: async () => ({ ok: true, value: { entities: [] } }) },
    chat: {},
    desktop: {
      status: async () => ({ ok: true, value: { lifecycle: 'ready', canControl: true, dataDir: 'D:/tmp', kernel: { halted: false }, error: null } }),
      restart: async () => ({ ok: true, value: null }),
      onState: () => () => {},
    },
    kernel: { halt: async () => ({ ok: true, value: {} }), resume: async () => ({ ok: true, value: {} }) },
    play: { plugins: async () => ({ ok: true, value: { plugins: [] } }) },
    plugins: { list: async () => ({ ok: true, value: { plugins: [] } }) },
  };

  const sandbox = makeSandbox(document, wispBridge);
  vm.createContext(sandbox);
  vm.runInContext(uiCoreSrc, sandbox, { filename: 'ui-core.js' });
  vm.runInContext(viewProvidersSrc, sandbox, { filename: 'view-providers.js' });
  vm.runInContext(appSrc, sandbox, { filename: 'app.js' });
  await flushMicrotasks();

  const wisp = sandbox.window.__wisp;
  wisp.showView('providers');
  await flushMicrotasks();
  await new Promise((r) => setTimeout(r, 40));

  const login = findButtons(document.getElementById('provider-list'), '登录');
  assert.equal(login.length, 1);
  login[0].dispatchEvent({ type: 'click' });
  await flushMicrotasks();

  // 轮询间隔 1500ms；这里等到它真正收敛（用真实定时器，上限 6s）
  const startedAt = Date.now();
  let text = '';
  while (Date.now() - startedAt < 6000) {
    await new Promise((r) => setTimeout(r, 120));
    text = flattenText(document.getElementById('provider-list'));
    if (text.includes('已登录')) break;
  }
  assert.ok(text.includes('已登录'), `应最终收敛到已登录，实际：${text}`);
  assert.ok(fetchModelsCalls >= 1, '认证成功后应自动触发一次模型刷新');

  await wisp.showView('companions');
  await flushMicrotasks();
});

await check('protocolAvailable=false 时配置型卡片显示显著告警', async () => {
  const { document } = makeRendererDocument();
  const configured = {
    id: 'p-22222222-2222-4222-8222-222222222222',
    version: 1,
    displayName: '历史插件协议服务',
    protocol: 'acme-native',
    baseUrl: 'https://api.example.com',
    modelsPath: null,
    preset: null,
    secret: { configured: false, mask: null, storage: 'plain-restricted', issue: null },
    cachedModelCount: 0,
    modelsFetchedAtMs: null,
    modelsFreshness: 'empty',
    lastModelsError: null,
    referencedByCount: 0,
    source: 'configured',
    pluginId: null,
    editable: true,
    deletable: true,
    protocolAvailable: false,
    auth: null,
  };
  const wispBridge = {
    providers: {
      presets: async () => ({ ok: true, value: { families: [] } }),
      protocols: async () => ({ ok: true, value: { protocols: [] } }),
      list: async () => ({
        ok: true,
        value: projectProviderList({ revision: 1, providers: [configured] }),
      }),
      get: async () => ({ ok: true, value: { provider: projectProviderView(configured) } }),
      fetchModels: async () => ({ ok: true, value: { providerId: configured.id, source: 'remote', models: [], fetchedAtMs: 1, cachePersisted: true } }),
      test: async () => ({ ok: true, value: { providerId: configured.id, ok: true, latencyMs: 3 } }),
      delete: async () => ({ ok: true, value: {} }),
    },
    entities: { list: async () => ({ ok: true, value: { entities: [] } }) },
    chat: {},
    desktop: {
      status: async () => ({ ok: true, value: { lifecycle: 'ready', canControl: true, dataDir: 'D:/tmp', kernel: { halted: false }, error: null } }),
      restart: async () => ({ ok: true, value: null }),
      onState: () => () => {},
    },
    kernel: { halt: async () => ({ ok: true, value: {} }), resume: async () => ({ ok: true, value: {} }) },
    play: { plugins: async () => ({ ok: true, value: { plugins: [] } }) },
    plugins: { list: async () => ({ ok: true, value: { plugins: [] } }) },
  };
  const sandbox = makeSandbox(document, wispBridge);
  vm.createContext(sandbox);
  vm.runInContext(uiCoreSrc, sandbox, { filename: 'ui-core.js' });
  vm.runInContext(viewProvidersSrc, sandbox, { filename: 'view-providers.js' });
  vm.runInContext(appSrc, sandbox, { filename: 'app.js' });
  await flushMicrotasks();
  const wisp = sandbox.window.__wisp;
  wisp.showView('providers');
  await flushMicrotasks();
  await new Promise((r) => setTimeout(r, 40));

  const text = flattenText(document.getElementById('provider-list'));
  assert.ok(text.includes('协议插件未启用'), `应显示协议未启用告警，实际：${text}`);
  // 配置型仍然可编辑 / 删除
  assert.ok(findButtons(document.getElementById('provider-list'), '编辑').length >= 1);
  assert.ok(findButtons(document.getElementById('provider-list'), '删除').length >= 1);
  await wisp.showView('companions');
});

await check('协议下拉动态填充：内置在前、插件随后、authMode:none 有提示', async () => {
  const { document } = makeRendererDocument();
  const wispBridge = {
    providers: {
      presets: async () => ({ ok: true, value: { families: [] } }),
      protocols: async () => ({
        ok: true,
        value: projectProviderProtocols({
          protocols: [
            { id: 'openai-compatible', displayName: 'openai', authMode: 'api-key', builtin: true, pluginId: null, defaultModelsPath: null, presets: [] },
            { id: 'anthropic-messages', displayName: 'anthropic', authMode: 'api-key', builtin: true, pluginId: null, defaultModelsPath: null, presets: [] },
            { id: 'acme-native', displayName: 'CB', authMode: 'none', builtin: false, pluginId: 'wisp-plugin-acme', defaultModelsPath: '/v3/config', presets: [] },
          ],
        }),
      }),
      list: async () => ({ ok: true, value: { revision: 1, providers: [] } }),
    },
    entities: { list: async () => ({ ok: true, value: { entities: [] } }) },
    chat: {},
    desktop: {
      status: async () => ({ ok: true, value: { lifecycle: 'ready', canControl: true, dataDir: 'D:/tmp', kernel: { halted: false }, error: null } }),
      restart: async () => ({ ok: true, value: null }),
      onState: () => () => {},
    },
    kernel: { halt: async () => ({ ok: true, value: {} }), resume: async () => ({ ok: true, value: {} }) },
    play: { plugins: async () => ({ ok: true, value: { plugins: [] } }) },
    plugins: { list: async () => ({ ok: true, value: { plugins: [] } }) },
  };
  const sandbox = makeSandbox(document, wispBridge);
  vm.createContext(sandbox);
  vm.runInContext(uiCoreSrc, sandbox, { filename: 'ui-core.js' });
  vm.runInContext(viewProvidersSrc, sandbox, { filename: 'view-providers.js' });
  vm.runInContext(appSrc, sandbox, { filename: 'app.js' });
  await flushMicrotasks();
  const wisp = sandbox.window.__wisp;
  wisp.showView('providers');
  await flushMicrotasks();
  await new Promise((r) => setTimeout(r, 40));

  const select = document.getElementById('pf-protocol');
  const values = [...(select.children ?? select.childNodes ?? [])].map((n) => n.getAttribute?.('value'));
  assert.ok(values.includes('openai-compatible'), `缺内置协议，实际：${values.join(',')}`);
  assert.ok(values.includes('anthropic-messages'), `缺内置协议，实际：${values.join(',')}`);
  assert.ok(values.includes('acme-native'), `缺插件协议，实际：${values.join(',')}`);
  // 内置在前
  assert.ok(
    values.indexOf('openai-compatible') < values.indexOf('acme-native'),
    '内置协议必须排在插件协议之前',
  );

  await wisp.showView('companions');
});

await check('选中 authMode:none 的插件协议时可在不填密钥的情况下提交 create', async () => {
  const { document } = makeRendererDocument();
  const created = [];
  const wispBridge = {
    providers: {
      presets: async () => ({
        ok: true,
        value: projectPresets({
          families: [
            {
              familyId: 'acme',
              displayName: 'Acme 预设',
              aliases: [],
              variants: [
                {
                  variantId: 'cn',
                  displayName: '中国区',
                  baseUrl: 'https://copilot.example.com',
                  modelsPath: '/v3/config',
                  suggestedName: 'Acme',
                  protocol: 'acme-native',
                },
              ],
            },
          ],
        }),
      }),
      protocols: async () => ({
        ok: true,
        value: projectProviderProtocols({
          protocols: [
            { id: 'openai-compatible', displayName: 'openai', authMode: 'api-key', builtin: true, pluginId: null, defaultModelsPath: null, presets: [] },
            { id: 'acme-native', displayName: 'CB 原生', authMode: 'none', builtin: false, pluginId: 'wisp-plugin-acme', defaultModelsPath: '/v3/config', presets: [] },
          ],
        }),
      }),
      list: async () => ({ ok: true, value: { revision: 1, providers: [] } }),
      create: async (input) => {
        created.push(input);
        return {
          ok: true,
          value: projectProviderMutation({
            revision: 2,
            provider: {
              id: 'p-33333333-3333-4333-8333-333333333333',
              version: 1,
              displayName: input.displayName,
              protocol: input.protocol,
              baseUrl: input.baseUrl,
              modelsPath: input.modelsPath ?? null,
              preset: input.preset ?? null,
              secret: { configured: false, mask: null, storage: 'plain-restricted', issue: null },
              cachedModelCount: 0,
              modelsFetchedAtMs: null,
              modelsFreshness: 'empty',
              lastModelsError: null,
              referencedByCount: 0,
              source: 'configured',
              pluginId: null,
              editable: true,
              deletable: true,
              protocolAvailable: true,
              auth: null,
              createdAtMs: 1,
              updatedAtMs: 1,
              modelsCache: null,
              referencedBy: [],
              cleanupPending: false,
            },
          }),
        };
      },
    },
    entities: { list: async () => ({ ok: true, value: { entities: [] } }) },
    chat: {},
    desktop: {
      status: async () => ({ ok: true, value: { lifecycle: 'ready', canControl: true, dataDir: 'D:/tmp', kernel: { halted: false }, error: null } }),
      restart: async () => ({ ok: true, value: null }),
      onState: () => () => {},
    },
    kernel: { halt: async () => ({ ok: true, value: {} }), resume: async () => ({ ok: true, value: {} }) },
    play: { plugins: async () => ({ ok: true, value: { plugins: [] } }) },
    plugins: { list: async () => ({ ok: true, value: { plugins: [] } }) },
  };
  const sandbox = makeSandbox(document, wispBridge);
  vm.createContext(sandbox);
  vm.runInContext(uiCoreSrc, sandbox, { filename: 'ui-core.js' });
  vm.runInContext(viewProvidersSrc, sandbox, { filename: 'view-providers.js' });
  vm.runInContext(appSrc, sandbox, { filename: 'app.js' });
  await flushMicrotasks();
  const wisp = sandbox.window.__wisp;
  wisp.showView('providers');
  await flushMicrotasks();
  await new Promise((r) => setTimeout(r, 40));

  // 插件预设必须出现在协议预设下拉里（合并通道打通）。
  // 选项按 family 分组渲染在 `<optgroup>` 内，所以要递归收集而不是只看直接子节点。
  const presetSelect = document.getElementById('pf-preset');
  const presetValues = [];
  const collectOptions = (node) => {
    if (node === null || node === undefined) return;
    if (node.tagName === 'OPTION') presetValues.push(node.getAttribute?.('value'));
    for (const kid of node.children ?? []) collectOptions(kid);
  };
  collectOptions(presetSelect);
  assert.ok(
    presetValues.some((v) => String(v) === 'acme|cn'),
    `插件预设必须出现在 #pf-preset，实际：${presetValues.join(',')}`,
  );

  // 打开抽屉并选择无密钥协议
  const newBtn = document.getElementById('provider-new');
  newBtn.dispatchEvent({ type: 'click' });
  await flushMicrotasks();

  document.getElementById('pf-name').value = 'CB 服务';
  document.getElementById('pf-base-url').value = 'https://copilot.example.com';
  const protocolSelect = document.getElementById('pf-protocol');
  protocolSelect.value = 'acme-native';
  protocolSelect.dispatchEvent({ type: 'change' });
  await flushMicrotasks();

  // 提示必须说明无需密钥（这是用户判断「能不能不填」的唯一依据）
  const hint = String(document.getElementById('pf-protocol-hint').textContent ?? '');
  assert.ok(hint.includes('无需'), `authMode:none 应提示无需密钥，实际：${hint}`);

  // 不填密钥、不勾确认框，直接提交。
  // 假 DOM 的 `<form>` 没有 `reset()`：抽屉关闭路径会调用它。补在节点原型上
  // （而不是某个实例），这样 `maybeById()` 每次取到的节点都带这个方法。
  const form = document.getElementById('provider-form');
  const formProto = Object.getPrototypeOf(form);
  if (typeof formProto.reset !== 'function') {
    formProto.reset = function reset() {
      for (const child of this.children ?? []) {
        if (child.tagName === 'INPUT') {
          child.value = '';
          child.checked = false;
        }
      }
    };
  }
  form.dispatchEvent({
    type: 'submit',
    target: form,
    preventDefault() {},
    stopPropagation() {},
  });
  await flushMicrotasks();
  await new Promise((r) => setTimeout(r, 60));

  assert.equal(created.length, 1, '应提交一次 create');
  assert.equal(created[0].protocol, 'acme-native', '选中的插件协议必须原样提交');
  assert.equal(
    created[0].secret,
    undefined,
    'authMode:none 且未填密钥时不得携带 secret 字段',
  );
  await wisp.showView('companions');
});

await check('主进程 optionalProtocol 的 slug 语法门禁（行为级负例）', async () => {
  // 类型层用 `(string & {})` 放宽后会接受任意字符串，空串/对象/含空格只能靠
  // 运行期拦。这里直接在隔离 VM 里跑主进程那段真实源码，而不是 grep 字符串：
  // 只断言「源码里出现了某个正则」在实现退化成恒放行时也照样通过。
  const signature = 'function optionalProtocol(value: unknown): string | undefined {';
  const start = mainSrc.indexOf(signature);
  assert.ok(start >= 0, 'main.ts 应有 optionalProtocol');
  const braceStart = mainSrc.indexOf('{', start);
  let depth = 0;
  let end = braceStart;
  for (let i = braceStart; i < mainSrc.length; i += 1) {
    const ch = mainSrc[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  const source = mainSrc.slice(start, end + 1);
  // 抽出来的是 TS 源码，`vm` 只能跑 JS：去掉参数与返回值的类型标注即可。
  // 这段函数体的语法本就被 `tsc` 覆盖，这里只验证**行为**。
  const jsSource = source
    .replace(
      'function optionalProtocol(value: unknown): string | undefined {',
      'function optionalProtocol(value) {',
    )
    .replace(/\bconst PROTOCOL_ID_RE\b/g, 'PROTOCOL_ID_RE');
  assert.ok(
    !/: unknown|: string \| undefined/.test(jsSource),
    '类型标注必须已被剥离',
  );
  // 主进程的 `KernelClientError` 与 `PROTOCOL_ID_RE` 都要在沙箱里就位。
  // 正则必须取**真实编译产物**，不能在测试里再写一份：硬编码副本会让
  // 「生产正则被改坏」时这条负例仍然全绿，正好漏掉它该守的东西。
  const { PROTOCOL_ID_RE: realProtocolIdRe } = await import(
    pathToFileURL(join(distRoot, 'provider-config', 'schema.js')).href
  );
  assert.ok(realProtocolIdRe instanceof RegExp, 'dist 里应能拿到真实的 PROTOCOL_ID_RE');
  const sandbox = {
    KernelClientError: class KernelClientError extends Error {
      constructor(code, message) {
        super(message);
        this.code = code;
      }
    },
    PROTOCOL_ID_RE: realProtocolIdRe,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(`${jsSource}\n;globalThis.__optionalProtocol = optionalProtocol;`, sandbox, {
    filename: 'main.ts#optionalProtocol',
  });
  const optionalProtocol = sandbox.__optionalProtocol;

  // 未传 / null / 空串 → undefined（create 路径据此推导默认值）
  for (const absent of [undefined, null, '']) {
    assert.equal(optionalProtocol(absent), undefined, `${String(absent)} 应视为未传`);
  }
  // 合法 slug（含插件协议）全部放行
  for (const ok of ['openai-compatible', 'anthropic-messages', 'acme-native', 'vendor.v2_beta-1']) {
    assert.equal(optionalProtocol(ok), ok, `${ok} 应放行`);
  }
  // 非法形态一律拒绝
  const rejected = [
    'has space',
    'a/b',
    'a\\b',
    '-leading-dash',
    '.leading-dot',
    'x'.repeat(65),
    'a\nb',
    'a\u0000b',
    42,
    { id: 'openai-compatible' },
    ['openai-compatible'],
    true,
  ];
  for (const badValue of rejected) {
    assert.throws(
      () => optionalProtocol(badValue),
      (err) => err && err.code === 'DESKTOP_PROTOCOL_ERROR',
      `${JSON.stringify(String(badValue)).slice(0, 40)} 必须被拒`,
    );
  }
});

// ---------------------------------------------------------------------------
// F. 存量 UI 契约（E4 不变量）
// ---------------------------------------------------------------------------

await check('E4 不变量仍在：#pf-preset / 拉取模型 / 密钥已配置 / 已创建 / 已保存 / 基址提示', async () => {
  for (const needle of ['pf-preset', 'pf-secret', 'pf-ack', 'pf-protocol', 'pf-protocol-hint']) {
    assert.ok(htmlSrc.includes(`id="${needle}"`), `index.html 缺 #${needle}`);
  }
  assert.ok(viewProvidersRaw.includes("'拉取模型'"), '卡片上必须有「拉取模型」按钮');
  assert.ok(viewProvidersRaw.includes('密钥已配置'), '卡片文案必须含「密钥已配置」');
  assert.ok(viewProvidersRaw.includes("'已保存'"), '保存成功文案必须含「已保存」');
  assert.ok(viewProvidersRaw.includes("'已创建'"), '创建成功文案必须含「已创建」');
  assert.ok(viewProvidersRaw.includes('基址'), '预设应用提示必须含「基址」');
  // 提交 / 取消后清空密钥与勾选
  assert.ok(
    /function clearSecretInputs\(\)[\s\S]*?pf-secret[\s\S]*?pf-ack/.test(viewProvidersRaw),
    'clearSecretInputs 必须同时清空密钥与明文确认勾选',
  );
});

await check('登录轮询是条件式串行 setTimeout，且离开页签会停表', async () => {
  assert.ok(
    /setTimeout\(/.test(viewProvidersRaw),
    '轮询必须用 setTimeout',
  );
  assert.ok(
    !/setInterval\(/.test(viewProvidersRaw),
    '轮询不得用 setInterval（会堆积）',
  );
  assert.ok(
    /stopAllAuthPolls/.test(viewProvidersRaw),
    '必须有统一的停表入口',
  );
  assert.ok(
    /onLeave\(\)[\s\S]*?stopAllAuthPolls/.test(viewProvidersRaw),
    '视图 onLeave 必须停表',
  );
  assert.ok(
    /AUTH_POLL_MAX_ATTEMPTS/.test(viewProvidersRaw),
    '轮询必须有上限（防无限空转）',
  );
});

// ---------------------------------------------------------------------------
// G. 伙伴向导 / 编辑弹窗
// ---------------------------------------------------------------------------

await check('伙伴向导与编辑弹窗标注插件 Provider 并允许选择', async () => {
  assert.ok(
    /\[插件\]/.test(viewCompanionsRaw),
    '伙伴下拉必须标注插件 Provider',
  );
  assert.ok(
    /未登录/.test(viewCompanionsRaw),
    '未登录的插件 Provider 必须提示登录态',
  );
  assert.ok(
    /关联插件未启用/.test(viewCompanionsRaw),
    '绑定已失效插件时必须友好提示，不得静默清空',
  );
});

// ---------------------------------------------------------------------------
// H. resolveModelContext 对插件 Provider 生效
// ---------------------------------------------------------------------------

await check('resolveModelContext 请求体只带白名单字段（插件 Provider 亦然）', async () => {
  const block = viewCompanionsRaw.slice(
    viewCompanionsRaw.indexOf('resolveModelContext('),
    viewCompanionsRaw.indexOf('resolveModelContext(') + 600,
  );
  assert.ok(block.includes('providerId'), '请求应带 providerId');
  assert.ok(block.includes('modelId'), '请求应带 modelId');
  assert.ok(block.includes('contextWindowTokens'), '请求应带 contextWindowTokens');
});

// ---------------------------------------------------------------------------

console.log('');
if (failures === 0) {
  console.log(`[E16] 全部通过（PASS ${checks} / FAIL 0，共 ${checks} 项断言）`);
} else {
  console.log(`[E16] 失败 ${failures} 项（PASS ${checks - failures} / FAIL ${failures}，共 ${checks} 项断言）`);
}
process.exit(failures === 0 ? 0 : 1);
