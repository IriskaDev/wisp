/**
 * 回归测试（E8）：桌面端游玩插件列表信封契约 + activation 透传 + 内核状态灯枚举映射。
 *
 * 覆盖两类已实机踩过的静默失效：
 *   1. `dto.ts:451` 声明 `play.plugins()` 返回 `{ plugins: PlayPluginView[] }`，
 *      但 `main.ts` 曾直接返回裸数组且漏传 `plugin.list` 的 `activation`，
 *      导致 `view-play.js` 读取 `data.plugins` 恒为空数组、已激活插件永远不显示。
 *   2. `KernelLifecycle` 就绪枚举为 `'ready'`（不含 `'running'`），
 *      但 `app.js:paintLamp` 曾只判断 `'running'`，导致状态灯在内核就绪后仍卡在「启动中」。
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
  extractPlayPluginEntries,
  projectPlayPluginsResponse,
} = await import(pathToFileURL(join(distRoot, 'desktop', 'projection.js')).href);

const mainSrc = await readFile(join(repoRoot, 'src/desktop/main.ts'), 'utf8');
const dtoSrc = await readFile(join(repoRoot, 'src/desktop/dto.ts'), 'utf8');

async function readDistRenderer(name) {
  const fullPath = join(distRoot, 'desktop/renderer', name);
  try {
    return await readFile(fullPath, 'utf8');
  } catch (err) {
    throw new Error(`缺少构建产物 ${fullPath}，请先运行 npm run build（${String(err)}）`);
  }
}

const uiCoreSrc = await readDistRenderer('ui-core.js');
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
    // 输出到 stdout，使 verify-step0.mjs 能准确统计 FAIL 计数并提取摘要行
    console.log('  FAIL ' + name + ': ' + (err instanceof Error ? err.message : String(err)));
  }
}

/** 构造最小 DOM 节点，供真实 renderer 脚本在隔离 vm 中执行。 */
function makeFakeDom(ids) {
  const byId = new Map();

  class FakeClassList {
    constructor(node) {
      this._node = node;
    }
    _tokens() {
      return this._node.className ? this._node.className.split(/\s+/).filter(Boolean) : [];
    }
    add(...names) {
      const set = new Set(this._tokens());
      for (const n of names) if (n) set.add(n);
      this._node.className = [...set].join(' ');
    }
    remove(...names) {
      const set = new Set(this._tokens());
      for (const n of names) set.delete(n);
      this._node.className = [...set].join(' ');
    }
    toggle(name, force) {
      const set = new Set(this._tokens());
      const has = set.has(name);
      const next = force === undefined ? !has : Boolean(force);
      if (next) set.add(name);
      else set.delete(name);
      this._node.className = [...set].join(' ');
      return next;
    }
    contains(name) {
      return this._tokens().includes(name);
    }
  }

  class FakeNode {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this.id = '';
      this.className = '';
      this.title = '';
      this.value = '';
      this.disabled = false;
      this.children = [];
      this.attributes = new Map();
      this.listeners = new Map();
      this._text = '';
      this.classList = new FakeClassList(this);
    }
    get firstChild() {
      return this.children[0] ?? null;
    }
    get childElementCount() {
      return this.children.length;
    }
    get options() {
      return this.children.filter((c) => c.tagName === 'OPTION');
    }
    get textContent() {
      if (this.children.length === 0) return this._text;
      return this._text + this.children.map((c) => c.textContent).join('');
    }
    set textContent(v) {
      this._text = String(v ?? '');
      this.children = [];
    }
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
      if (k === 'id') {
        this.id = String(v);
        byId.set(this.id, this);
      } else if (k === 'value') {
        this.value = String(v);
      }
    }
    getAttribute(k) {
      return this.attributes.has(k) ? this.attributes.get(k) : null;
    }
    appendChild(child) {
      this.children.push(child);
      if (this.tagName === 'SELECT' && child.tagName === 'OPTION' && this.value === '') {
        this.value = child.value;
      }
      return child;
    }
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) this.children.splice(idx, 1);
      return child;
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    querySelectorAll(selector) {
      const out = [];
      const walk = (node) => {
        for (const child of node.children) {
          if (selector === '[data-field-name]' && child.attributes.has('data-field-name')) {
            out.push(child);
          }
          walk(child);
        }
      };
      walk(this);
      return out;
    }
  }

  for (const [id, tag] of Object.entries(ids)) {
    const node = new FakeNode(tag);
    node.id = id;
    byId.set(id, node);
  }

  const documentElement = new FakeNode('html');
  const body = new FakeNode('body');
  const document = {
    readyState: 'complete',
    documentElement,
    body,
    getElementById: (id) => byId.get(id) ?? null,
    createElement: (tag) => new FakeNode(tag),
    createElementNS: (_ns, tag) => new FakeNode(tag),
    createTextNode: (text) => {
      const n = new FakeNode('#text');
      n._text = String(text);
      return n;
    },
    querySelectorAll: () => [],
    addEventListener: () => {},
  };

  return { document, byId };
}

function flushMicrotasks() {
  return new Promise((resolve) => setTimeout(resolve, 20));
}

console.log('=== E8 · 桌面端游玩插件列表与状态灯回归 ===');

// ============ 1. 运行时实测 plugin.list 提取 + 信封投影 + fail-closed ============

await check('extractPlayPluginEntries 准确提取 pluginId 与 activation 并跳过脏项', async () => {
  const entries = extractPlayPluginEntries({
    plugins: [
      { pluginId: 'p-active', activation: 'active' },
      { pluginId: 'p-crashed', activation: 'crashed' },
      { pluginId: 'p-missing-act' },
      { pluginId: '' },
      null,
    ],
  });
  assert.deepStrictEqual(entries, [
    { pluginId: 'p-active', activation: 'active' },
    { pluginId: 'p-crashed', activation: 'crashed' },
    { pluginId: 'p-missing-act', activation: undefined },
  ]);
});

await check('projectPlayPluginsResponse 返回 { plugins } 信封，按 activation fail-closed 判 ready 且过滤无 join 项', async () => {
  const sampleJoin = {
    addressSchema: {
      type: 'object',
      properties: {
        host: { type: 'string' },
        port: { type: 'integer' },
      },
      required: ['host', 'port'],
    },
    identitySchema: {
      type: 'object',
      properties: { username: { type: 'string' } },
      required: ['username'],
    },
  };

  const response = projectPlayPluginsResponse([
    {
      pluginId: 'p-active',
      activation: 'active',
      manifest: {
        displayName: '示例世界 A',
        game: { id: 'sample-a' },
        join: sampleJoin,
        command: ['node', '/secret/path/main.js'],
        token: 'super-secret-token',
      },
    },
    {
      pluginId: 'p-crashed',
      activation: 'crashed',
      manifest: { game: { id: 'sample-b' }, join: sampleJoin },
    },
    {
      pluginId: 'p-starting',
      activation: 'starting',
      manifest: { game: { id: 'sample-c' }, join: sampleJoin },
    },
    {
      pluginId: 'p-rejected',
      activation: 'rejected',
      manifest: { game: { id: 'sample-d' }, join: sampleJoin },
    },
    {
      pluginId: 'p-no-activation',
      manifest: { game: { id: 'sample-e' }, join: sampleJoin },
    },
    {
      pluginId: 'p-no-join',
      activation: 'active',
      manifest: { game: { id: 'sample-f' } },
    },
    {
      pluginId: 'p-no-manifest',
      activation: 'active',
      manifest: null,
    },
  ]);

  assert.ok(Array.isArray(response.plugins), '应返回 { plugins: [...] } 对象信封');
  assert.strictEqual(response.plugins.length, 5, '应过滤无 join / 无 manifest 项，保留 5 项');

  const byId = new Map(response.plugins.map((p) => [p.pluginId, p]));
  assert.strictEqual(byId.get('p-active').ready, true, 'active 应为 ready=true');
  assert.strictEqual(byId.get('p-active').displayName, '示例世界 A');
  assert.strictEqual(byId.get('p-active').identityUsernameOnly, true);
  assert.strictEqual(byId.get('p-crashed').ready, false, 'crashed 必须为 ready=false');
  assert.strictEqual(byId.get('p-starting').ready, false, 'starting 必须为 ready=false');
  assert.strictEqual(byId.get('p-rejected').ready, false, 'rejected 必须为 ready=false');
  assert.strictEqual(byId.get('p-no-activation').ready, false, '缺失 activation 必须 fail-closed 为 ready=false');

  const json = JSON.stringify(response);
  assert.ok(!json.includes('/secret/path'), '不得泄露插件本地路径');
  assert.ok(!json.includes('super-secret-token'), '不得泄露内部 token');
});

await check('projectPlayPluginsResponse 支持 @wisp/play 的 play.plugins 信封并逐字段脱敏', async () => {
  const response = projectPlayPluginsResponse({
    plugins: [
      {
        pluginId: 'play-mc',
        displayName: 'Minecraft',
        gameId: 'minecraft',
        ready: true,
        addressFields: [
          { name: 'host', type: 'string', required: true },
          { name: 'port', type: 'integer', required: true },
        ],
        identityFieldNames: ['username'],
        identityUsernameOnly: true,
        command: ['node', '/secret/path/mc.js'],
        token: 'super-secret-token',
      },
      {
        pluginId: 'play-offline',
        displayName: 'Offline Game',
        gameId: 'offline',
        ready: false,
        addressFields: [],
        identityFieldNames: ['username', 'ticket'],
        identityUsernameOnly: false,
      },
    ],
  });

  assert.ok(Array.isArray(response.plugins), '应返回 { plugins: [...] } 对象信封');
  assert.strictEqual(response.plugins.length, 2);
  assert.strictEqual(response.plugins[0].ready, true);
  assert.strictEqual(response.plugins[0].identityUsernameOnly, true);
  assert.strictEqual(response.plugins[1].ready, false);
  assert.strictEqual(response.plugins[1].identityUsernameOnly, false);

  const json = JSON.stringify(response);
  assert.ok(!json.includes('/secret/path'), '不得泄露插件本地路径');
  assert.ok(!json.includes('super-secret-token'), '不得泄露内部 token');
  assert.ok(!json.includes('"command"'), '不得泄露内部命令字段');
});

await check('dto.ts 与 main.ts 对 play.plugins 接线一致（走 play.plugins RPC + projectPlayPluginsResponse 返回信封）', async () => {
  assert.ok(
    dtoSrc.includes('plugins(): Promise<UiResult<{ readonly plugins: readonly PlayPluginView[] }>>'),
    'dto.ts 应声明 play.plugins 返回 { plugins } 信封',
  );
  const idx = mainSrc.indexOf('handle(IPC.playPlugins');
  assert.ok(idx > 0, '找不到 handle(IPC.playPlugins)');
  const next = mainSrc.indexOf('handle(IPC.playPresenceGet', idx);
  const block = mainSrc.slice(idx, next > idx ? next : idx + 1500);
  assert.ok(block.includes("rpc('play.plugins'"), 'main.ts 应调用 @wisp/play 的 play.plugins RPC');
  assert.ok(!block.includes("rpc('plugin.list'"), 'main.ts 不应再调用已退役的 plugin.list RPC');
  assert.ok(!block.includes("rpc('plugin.manifest'"), 'main.ts 不应再调用已退役的 plugin.manifest RPC');
  assert.ok(block.includes('projectPlayPluginsResponse('), 'main.ts 应调用 projectPlayPluginsResponse 返回 { plugins } 信封');
});

// ============ 2. 真实渲染层（app.js + view-play.js）端到端执行 ============

await check('app.js 状态灯对全部 6 种 KernelLifecycle、未知态与 halted 恢复准确映射', async () => {
  const { document, byId } = makeFakeDom({
    lifecycle: 'span',
    'banner-host': 'div',
    'play-plugins': 'ul',
    'play-presence-plugin': 'select',
    'play-presence-fields': 'div',
    'play-presence-hint': 'p',
    'play-entity': 'select',
    'play-status': 'ul',
    'play-status-hint': 'p',
  });

  let onStateCb = null;
  const storage = new Map();
  const sandbox = {
    document,
    console,
    setTimeout,
    clearTimeout,
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
    },
    matchMedia: () => ({ matches: false, addEventListener: () => {} }),
    navigator: {},
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.wisp = {
    providers: { presets: async () => ({ ok: true, value: { families: [] } }), list: async () => ({ ok: true, value: { providers: [] } }) },
    entities: { list: async () => ({ ok: true, value: { entities: [] } }) },
    chat: {},
    desktop: {
      status: async () => ({
        ok: true,
        value: {
          lifecycle: 'ready',
          canControl: true,
          dataDir: 'D:/tmp',
          kernel: { halted: false, phase: 'running', pid: 100, bootId: 'b1', revision: 1, haltGeneration: 0, entities: [], initialized: true, faultedReason: null },
          error: null,
        },
      }),
      restart: async () => ({ ok: true, value: null }),
      onState: (cb) => {
        onStateCb = cb;
        return () => {};
      },
    },
    kernel: { halt: async () => ({ ok: true, value: {} }), resume: async () => ({ ok: true, value: {} }) },
    play: {
      plugins: async () => ({ ok: true, value: { plugins: [] } }),
      presence: async () => ({ ok: true, value: { present: false, pluginId: null, label: null, address: null, reportedAt: null } }),
      reportPresence: async () => ({ ok: true, value: {} }),
      clearPresence: async () => ({ ok: true, value: {} }),
      status: async () => ({ ok: true, value: { entityId: 'e1', games: [] } }),
      leave: async () => ({ ok: true, value: { ok: true } }),
    },
  };

  vm.createContext(sandbox);
  vm.runInContext(uiCoreSrc, sandbox, { filename: 'ui-core.js' });
  vm.runInContext(viewPlaySrc, sandbox, { filename: 'view-play.js' });
  vm.runInContext(appSrc, sandbox, { filename: 'app.js' });
  await flushMicrotasks();

  const lamp = byId.get('lifecycle');
  assert.strictEqual(lamp.textContent, '运行中', 'lifecycle=ready 时状态灯应显示「运行中」');
  assert.ok(lamp.classList.contains('is-ok'), 'lifecycle=ready 时状态灯应带 is-ok');
  assert.strictEqual(lamp.title, '内核状态：ready');

  assert.strictEqual(typeof onStateCb, 'function', 'app.js 应订阅 desktop.onState');

  const cases = [
    { lifecycle: 'starting', text: '启动中', cls: 'is-warn' },
    { lifecycle: 'stopping', text: '停止中', cls: 'is-warn' },
    { lifecycle: 'stopped', text: '已停止', cls: 'is-warn' },
    { lifecycle: 'failed', text: '启动失败', cls: 'is-bad' },
    { lifecycle: 'crashed', text: '已崩溃', cls: 'is-bad' },
    { lifecycle: 'mystery-state', text: '未知', cls: 'is-warn' },
  ];
  for (const c of cases) {
    onStateCb({ lifecycle: c.lifecycle, canControl: false, dataDir: 'D:/tmp', kernel: null, error: null });
    assert.strictEqual(lamp.textContent, c.text, `lifecycle=${c.lifecycle} 文案不符`);
    assert.ok(lamp.classList.contains(c.cls), `lifecycle=${c.lifecycle} 应带 ${c.cls}`);
    assert.ok(!lamp.classList.contains('is-ok'), `lifecycle=${c.lifecycle} 不应残留 is-ok`);
    assert.strictEqual(lamp.title, '内核状态：' + c.lifecycle);
  }

  onStateCb({
    lifecycle: 'ready',
    canControl: true,
    dataDir: 'D:/tmp',
    kernel: { halted: true, faultedReason: '手动急停' },
    error: null,
  });
  assert.strictEqual(lamp.textContent, '已急停', 'halted=true 优先级高于 ready');
  assert.ok(lamp.classList.contains('is-bad'), 'halted=true 应带 is-bad');
  assert.strictEqual(lamp.title, '内核状态：ready（已急停）');

  onStateCb({
    lifecycle: 'ready',
    canControl: true,
    dataDir: 'D:/tmp',
    kernel: { halted: false, faultedReason: null },
    error: null,
  });
  assert.strictEqual(lamp.textContent, '运行中', '解除急停后应恢复为「运行中」');
  assert.ok(lamp.classList.contains('is-ok'), '解除急停后应恢复 is-ok');
  assert.ok(!lamp.classList.contains('is-bad'), '解除急停后不应残留 is-bad');
});

await check('view-play.js 消费 projectPlayPluginsResponse 返回的 { plugins } 信封并正确渲染 DOM', async () => {
  const { document, byId } = makeFakeDom({
    lifecycle: 'span',
    'banner-host': 'div',
    'play-plugins': 'ul',
    'play-presence-plugin': 'select',
    'play-presence-fields': 'div',
    'play-presence-hint': 'p',
    'play-entity': 'select',
    'play-status': 'ul',
    'play-status-hint': 'p',
  });

  const envelope = projectPlayPluginsResponse([
    {
      pluginId: 'sample-plugin-active',
      activation: 'active',
      manifest: {
        displayName: '示例世界插件',
        game: { id: 'sample-game' },
        join: {
          addressSchema: {
            type: 'object',
            properties: {
              host: { type: 'string' },
              port: { type: 'integer' },
            },
            required: ['host', 'port'],
          },
          identitySchema: {
            type: 'object',
            properties: { username: { type: 'string' } },
            required: ['username'],
          },
        },
      },
    },
    {
      pluginId: 'sample-plugin-crashed',
      activation: 'crashed',
      manifest: {
        displayName: '未激活插件',
        game: { id: 'other-game' },
        join: {
          addressSchema: { type: 'object', properties: { host: { type: 'string' } }, required: ['host'] },
          identitySchema: { type: 'object', properties: { username: { type: 'string' } }, required: ['username'] },
        },
      },
    },
  ]);

  const storage = new Map();
  const sandbox = {
    document,
    console,
    setTimeout,
    clearTimeout,
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
    },
    matchMedia: () => ({ matches: false, addEventListener: () => {} }),
    navigator: {},
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.wisp = {
    providers: { presets: async () => ({ ok: true, value: { families: [] } }), list: async () => ({ ok: true, value: { providers: [] } }) },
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
      plugins: async () => ({ ok: true, value: envelope }),
      presence: async () => ({ ok: true, value: { present: false, pluginId: null, label: null, address: null, reportedAt: null } }),
      reportPresence: async () => ({ ok: true, value: {} }),
      clearPresence: async () => ({ ok: true, value: {} }),
      status: async () => ({ ok: true, value: { entityId: 'e1', games: [] } }),
      leave: async () => ({ ok: true, value: { ok: true } }),
    },
  };

  vm.createContext(sandbox);
  vm.runInContext(uiCoreSrc, sandbox, { filename: 'ui-core.js' });
  vm.runInContext(viewPlaySrc, sandbox, { filename: 'view-play.js' });
  vm.runInContext(appSrc, sandbox, { filename: 'app.js' });
  await flushMicrotasks();

  sandbox.__wisp.showView('play');
  await flushMicrotasks();

  const pluginList = byId.get('play-plugins');
  assert.strictEqual(pluginList.children.length, 2, '可加入的游戏插件列表应渲染 2 项');
  assert.ok(pluginList.children[0].textContent.includes('已激活'), 'active 插件应标已激活');
  assert.ok(pluginList.children[1].textContent.includes('未激活'), 'non-active 插件应标未激活');

  const select = byId.get('play-presence-plugin');
  assert.strictEqual(select.options.length, 1, '位置下拉只应含已激活的 1 个插件');
  assert.strictEqual(select.options[0].value, 'sample-plugin-active');

  const fields = byId.get('play-presence-fields').querySelectorAll('[data-field-name]');
  assert.deepStrictEqual(
    fields.map((n) => n.getAttribute('data-field-name')),
    ['host', 'port'],
    '应按 schema 渲染 host 与 port 地址字段',
  );
});

console.log('');
if (failures > 0) {
  console.log(failures + ' / ' + checks + ' 项失败');
  process.exit(1);
}
console.log(checks + ' 项通过');
