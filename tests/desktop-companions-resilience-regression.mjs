/**
 * 回归测试（E14）：陪伴空间对话加载失败显式错误态与启动期单次拉取去重。
 *
 * 覆盖两项历史盲审遗留与三处附加缺陷：
 *   1. `loadTurns()` 拉取对话失败时不能清空已有气泡或伪装成「还没有对话」，必须区分
 *      无气泡错误态（#chat-turns-retry）与有气泡非破坏性错误提示条（.chat-turns-error），
 *      并在切人 / clearSelection / 重试成功时清晰回收错误态，同时防同实体并发乱序覆盖；
 *   2. 冷启动 `entities.list` 去重：`mount()` 零 IPC（防无 preload 桥抢跑）、
 *      `bootstrap()` 非阻塞预载 presets 且首屏完成后才启用 `onKernelReady()`、
 *      `onKernelReady()` 同步补拉 `ensureProvidersLoaded()` 使左栏显示服务商中文名。
 */

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import vm from 'node:vm';

import { repoRoot } from './lib/harness.mjs';

const realHtmlSrc = await readFile(join(repoRoot, 'src/desktop/renderer/index.html'), 'utf8');

async function readDistRenderer(name) {
  const fullPath = join(repoRoot, 'dist/desktop/renderer', name);
  try {
    return await readFile(fullPath, 'utf8');
  } catch (err) {
    throw new Error(`缺少构建产物 ${fullPath}，请先运行 npm run build（${String(err)}）`);
  }
}

const uiCoreSrc = await readDistRenderer('ui-core.js');
const viewCompanionsSrc = await readDistRenderer('view-companions.js');
const appSrc = await readDistRenderer('app.js');

let checks = 0;
let failures = 0;
const openTimerCleanups = new Set();

async function check(name, fn) {
  checks += 1;
  try {
    await fn();
    console.log('  PASS ' + name);
  } catch (err) {
    failures += 1;
    console.log('  FAIL ' + name + ': ' + (err instanceof Error ? err.message : String(err)));
  } finally {
    for (const cleanup of openTimerCleanups) {
      cleanup();
    }
    openTimerCleanups.clear();
  }
}

function flushMicrotasks(ms = 30) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const ok = (value) => ({ ok: true, value });
const fail = (code, message) => ({ ok: false, error: { code, message } });

function makeFakeDom() {
  const byId = new Map();
  const registry = [];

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
      this.parentNode = null;
      this._text = '';
      this._scrollTop = 0;
      this.classList = new FakeClassList(this);
      registry.push(this);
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
    get scrollHeight() {
      return this.children.length * 100;
    }
    get scrollTop() {
      return this._scrollTop;
    }
    set scrollTop(v) {
      this._scrollTop = Number(v) || 0;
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
      if (child && typeof child === 'object') child.parentNode = this;
      if (this.tagName === 'SELECT' && child.tagName === 'OPTION' && this.value === '') {
        this.value = child.value;
      }
      return child;
    }
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) this.children.splice(idx, 1);
      if (child && typeof child === 'object') child.parentNode = null;
      return child;
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    removeEventListener(type, fn) {
      const list = this.listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    }
    dispatchEvent(event) {
      const list = this.listeners.get(event.type) || [];
      for (const fn of [...list]) fn.call(this, event);
      return true;
    }
    focus() {}
    select() {}
    querySelectorAll() {
      return [];
    }
    closest() {
      return null;
    }
  }

  function matches(node, selector) {
    const sel = selector.trim();
    if (sel.startsWith('.')) {
      return String(node.className || '').split(/\s+/).includes(sel.slice(1));
    }
    if (sel.startsWith('#')) return node.id === sel.slice(1);
    const attrMatch = /^\[([a-zA-Z-]+)="([^"]*)"\]$/.exec(sel);
    if (attrMatch) return node.getAttribute(attrMatch[1]) === attrMatch[2];
    const hasAttrMatch = /^\[([a-zA-Z-]+)\]$/.exec(sel);
    if (hasAttrMatch) return node.getAttribute(hasAttrMatch[1]) !== null;
    return node.tagName === sel.toUpperCase();
  }

  const documentElement = new FakeNode('html');
  const body = new FakeNode('body');
  const docListeners = new Map();

  const document = {
    readyState: 'complete',
    documentElement,
    body,
    visibilityState: 'visible',
    getElementById: (id) => byId.get(id) ?? null,
    createElement: (tag) => new FakeNode(tag),
    createElementNS: (_ns, tag) => new FakeNode(tag),
    createTextNode: (text) => {
      const n = new FakeNode('#text');
      n._text = String(text);
      return n;
    },
    querySelectorAll: (selector) => registry.filter((n) => matches(n, selector)),
    addEventListener: (type, fn) => {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener: () => {},
    execCommand: () => false,
  };

  for (const m of realHtmlSrc.matchAll(/\sid="([^"]+)"/g)) {
    const id = m[1];
    const node = new FakeNode(
      id === 'chat-turns' || id === 'entity-list' || id === 'insp-play-list'
        ? 'ul'
        : id === 'chat-entity'
          ? 'select'
          : 'div',
    );
    node.id = id;
    byId.set(id, node);
  }
  for (const m of realHtmlSrc.matchAll(/<button[^>]*class="insp-tab[^"]*"[^>]*data-insp="([^"]+)"[^>]*>/g)) {
    const tab = new FakeNode('button');
    tab.className = 'insp-tab' + (m[1] === 'profile' ? ' is-active' : '');
    tab.setAttribute('data-insp', m[1]);
  }
  for (const m of realHtmlSrc.matchAll(/<div[^>]*class="insp-panel[^"]*"[^>]*data-insp-panel="([^"]+)"[^>]*>/g)) {
    const panel = new FakeNode('div');
    panel.className = 'insp-panel' + (m[1] === 'profile' ? ' is-active' : '');
    panel.setAttribute('data-insp-panel', m[1]);
  }

  return { document, byId, FakeNode };
}

function findDeepByClass(root, cls) {
  for (const child of root.children) {
    if (String(child.className || '').split(/\s+/).includes(cls)) return child;
    const hit = findDeepByClass(child, cls);
    if (hit) return hit;
  }
  return null;
}

function findDeepById(root, id) {
  for (const child of root.children) {
    if (child.id === id) return child;
    const hit = findDeepById(child, id);
    if (hit) return hit;
  }
  return null;
}

const DEFAULT_ENTITIES = [
  {
    entityId: 'entity-a',
    displayName: '阿罗娜',
    status: 'active',
    configVersion: 1,
    fingerprint: 'sha256:abcdef0123456789',
    providerId: 'prov-1',
    modelId: 'deepseek-flash',
  },
  {
    entityId: 'entity-b',
    displayName: '普拉娜',
    status: 'active',
    configVersion: 1,
    fingerprint: 'sha256:fedcba9876543210',
    providerId: 'prov-1',
    modelId: 'deepseek-flash',
  },
];

async function bootRenderer(scenario = {}) {
  const { document, byId } = makeFakeDom();
  const storage = new Map();
  const consoleErrors = [];
  const consoleWarns = [];
  let entitiesCallCount = 0;
  let providersCallCount = 0;
  const stateListeners = [];
  const timers = [];

  const control = {
    lifecycle: scenario.initialLifecycle || 'ready',
    entityListFails: Boolean(scenario.entityListFailsFirst),
    providersListFails: Boolean(scenario.providersListFailsFirst),
  };

  function trackedSetTimeout(fn, ms) {
    const h = setTimeout(() => {
      const idx = timers.indexOf(h);
      if (idx >= 0) timers.splice(idx, 1);
      fn();
    }, Number(ms) || 0);
    timers.push(h);
    return h;
  }
  function trackedClearTimeout(h) {
    const idx = timers.indexOf(h);
    if (idx >= 0) timers.splice(idx, 1);
    clearTimeout(h);
  }

  const sandbox = {
    document,
    console: {
      log: () => {},
      info: () => {},
      warn: (...args) => consoleWarns.push(args.map(String).join(' ')),
      error: (...args) => consoleErrors.push(args.map(String).join(' ')),
    },
    setTimeout: trackedSetTimeout,
    clearTimeout: trackedClearTimeout,
    requestAnimationFrame: (fn) => trackedSetTimeout(fn, 0),
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
    },
    matchMedia: () => ({ matches: false, addEventListener: () => {} }),
    navigator: {},
    TextEncoder,
    Event: class Event {
      constructor(type, opts) {
        this.type = type;
        this.cancelable = Boolean(opts && opts.cancelable);
        this.defaultPrevented = false;
        this.target = null;
      }
      preventDefault() {
        this.defaultPrevented = true;
      }
      stopPropagation() {}
    },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  if (!scenario.omitBridge) {
    sandbox.wisp = {
      providers: {
        presets: async () => ok({ families: [] }),
        list: async () => {
          providersCallCount += 1;
          if (control.providersListFails) {
            return fail('DESKTOP_NOT_READY', '内核尚未就绪');
          }
          return ok({ providers: [{ id: 'prov-1', displayName: '深度求索 DeepSeek' }] });
        },
        get: async () => fail('NOT_FOUND', 'none'),
        create: async () => fail('NOT_IMPLEMENTED', 'none'),
        update: async () => fail('NOT_IMPLEMENTED', 'none'),
        delete: async () => fail('NOT_IMPLEMENTED', 'none'),
        setSecret: async () => fail('NOT_IMPLEMENTED', 'none'),
        fetchModels: async () => ok({ models: [] }),
        test: async () => ok({ ok: true }),
      },
      entities: {
        list: async () => {
          entitiesCallCount += 1;
          if (control.entityListFails) {
            return fail('DESKTOP_NOT_READY', '内核尚未就绪');
          }
          const entities =
            scenario.entities !== undefined ? scenario.entities : DEFAULT_ENTITIES;
          return ok({ entities, orphanIds: [] });
        },
        inspect: async (entityId) =>
          ok({
            entity: {
              entityId,
              displayName: entityId === 'entity-b' ? '普拉娜' : '阿罗娜',
              status: 'active',
              configVersion: 1,
              fingerprint: 'sha256:abcdef0123456789',
              model: { providerId: 'prov-1', modelId: 'deepseek-flash' },
              persona: { identity: 'id', conduct: 'cd', speechStyle: 'sp' },
            },
          }),
        create: async () => ok({ entityId: 'entity-new' }),
        setStatus: async () => ok({ status: 'active' }),
        markDeleting: async () => ok({ status: 'deleting' }),
      },
      chat: {
        say: async (entityId, content) => {
          if (typeof scenario.sayFor === 'function') {
            return await scenario.sayFor(entityId, content);
          }
          return ok({ state: 'started', started: true, queued: false });
        },
        recent: async (entityId) => {
          if (typeof scenario.recentFor === 'function') {
            return await scenario.recentFor(entityId);
          }
          return ok({ entityId, turns: [] });
        },
        memoryList: async (entityId) =>
          ok({
            entityId,
            fts5Enabled: true,
            counts: { profile: 0, episodes: 0, facts: 0 },
            profile: [],
            episodes: [],
            facts: [],
          }),
        memoryRetract: async () => ok({ retracted: false }),
        memoryFilter: async (entityId) =>
          ok({ entityId, mode: 'fts', matchedProfileKeys: [], matchedEpisodeIds: [], matchedFactIds: [] }),
      },
      desktop: {
        status: async () =>
          ok({
            lifecycle: control.lifecycle,
            canControl: true,
            dataDir: 'D:/tmp',
            kernel: { halted: false, phase: 'running', pid: 1, bootId: 'b1', revision: 1 },
            error: null,
          }),
        restart: async () => ok(null),
        onState: (cb) => {
          stateListeners.push(cb);
          return () => {};
        },
      },
      kernel: {
        halt: async () => ok({}),
        resume: async () => ok({}),
        metrics: async () => ok({}),
        quota: async () => ok({}),
      },
      play: {
        plugins: async () => ok({ plugins: [] }),
        presence: async () =>
          ok({ present: false, pluginId: null, label: null, address: null, reportedAt: null }),
        reportPresence: async () => ok({}),
        clearPresence: async () => ok({}),
        status: async (entityId) => ok({ entityId, games: [] }),
        leave: async () => ok({ ok: true }),
        profileList: async () => ok({ accounts: [] }),
        profileSet: async () => ok({}),
        profileRemove: async () => ok({}),
        notes: async (entityId) => ok({ entityId, active: false, pluginId: null, worldLabel: null, notes: [] }),
        state: async (entityId) =>
          ok({
            entityId,
            active: false,
            pluginId: null,
            reportedAt: null,
            stale: false,
            activity: null,
            slots: [],
            workingNotes: [],
          }),
      },
      plugins: {
        list: async () => ok({ plugins: [] }),
        enable: async () => ok({}),
        disable: async () => ok({}),
        configure: async () => ok({}),
      },
    };
  }

  vm.createContext(sandbox);
  vm.runInContext(uiCoreSrc, sandbox, { filename: 'ui-core.js' });
  vm.runInContext(viewCompanionsSrc, sandbox, { filename: 'view-companions.js' });
  if (typeof scenario.beforeApp === 'function') {
    scenario.beforeApp(sandbox);
  }
  vm.runInContext(appSrc, sandbox, { filename: 'app.js' });
  await flushMicrotasks();

  const clearSandboxTimers = () => {
    for (const h of [...timers]) {
      clearTimeout(h);
    }
    timers.length = 0;
  };
  openTimerCleanups.add(clearSandboxTimers);
  clearSandboxTimers();

  return {
    sandbox,
    byId,
    document,
    control,
    consoleErrors,
    consoleWarns,
    entitiesCalls: () => entitiesCallCount,
    providersCalls: () => providersCallCount,
    pushState: (snapshot) => {
      for (const cb of stateListeners) cb(snapshot);
    },
  };
}

console.log('=== E14 · 陪伴空间对话失败错误态与启动期单次拉取回归 ===');

await check('1. 空态加载对话失败时显示错误态与重试按钮，绝不显示「还没有对话」', async () => {
  const { sandbox, byId } = await bootRenderer({
    recentFor: async () => fail('KERNEL_DISCONNECTED', '连接已断开'),
  });

  await sandbox.__wisp.views.companions.select('entity-a');
  await flushMicrotasks();

  const turnsHost = byId.get('chat-turns');
  const text = turnsHost.textContent;
  assert.ok(!text.includes('还没有对话'), `失败时绝不能显示「还没有对话」，实际 ${JSON.stringify(text)}`);
  assert.ok(!text.includes('说第一句话'), `失败时绝不能显示诱导空态，实际 ${JSON.stringify(text)}`);
  assert.ok(text.includes('加载对话记录失败'), `应显示「加载对话记录失败」，实际 ${JSON.stringify(text)}`);
  assert.ok(text.includes('KERNEL_DISCONNECTED'), `应包含错误码，实际 ${JSON.stringify(text)}`);
  const retryBtn = findDeepById(turnsHost, 'chat-turns-retry');
  assert.ok(retryBtn !== null, '应渲染 #chat-turns-retry 重试按钮');
});

await check('2. 空态失败后恢复接口并点击 #chat-turns-retry，错误态消失并正序渲染气泡', async () => {
  let recentFails = true;
  const { sandbox, byId } = await bootRenderer({
    recentFor: async (entityId) => {
      if (recentFails) return fail('KERNEL_DISCONNECTED', '连接已断开');
      return ok({
        entityId,
        turns: [
          { turnId: 't1', role: 'user', content: '你好', createdAtMs: 1000 },
          { turnId: 't2', role: 'assistant', content: '老师好', createdAtMs: 2000 },
        ],
      });
    },
  });

  await sandbox.__wisp.views.companions.select('entity-a');
  await flushMicrotasks();

  const retryBtn = findDeepById(byId.get('chat-turns'), 'chat-turns-retry');
  assert.ok(retryBtn !== null, '前置：应存在重试按钮');

  recentFails = false;
  retryBtn.dispatchEvent(new sandbox.Event('click', { cancelable: true }));
  await flushMicrotasks();

  const text = byId.get('chat-turns').textContent;
  assert.ok(!text.includes('加载对话记录失败'), `重试成功后应清除错误标题，实际 ${JSON.stringify(text)}`);
  assert.ok(text.includes('你好') && text.includes('老师好'), '重试成功后应渲染对话内容');
  assert.strictEqual(findDeepById(byId.get('chat-turns'), 'chat-turns-retry'), null, '重试按钮应移除');
});

await check('3. 已有气泡时刷新失败不清空原有气泡，并在底部显示非破坏性错误提示条', async () => {
  let recentFails = false;
  const { sandbox, byId } = await bootRenderer({
    recentFor: async (entityId) => {
      if (recentFails) return fail('RPC_TIMEOUT', '拉取超时');
      return ok({
        entityId,
        turns: [
          { turnId: 't1', role: 'user', content: '第一句保留内容', createdAtMs: 1000 },
          { turnId: 't2', role: 'assistant', content: '第二句保留回复', createdAtMs: 2000 },
        ],
      });
    },
  });

  await sandbox.__wisp.views.companions.select('entity-a');
  await flushMicrotasks();
  assert.ok(byId.get('chat-turns').textContent.includes('第一句保留内容'), '前置：应渲染历史气泡');

  recentFails = true;
  byId.get('chat-refresh').dispatchEvent(new sandbox.Event('click', { cancelable: true }));
  await flushMicrotasks();

  const turnsHost = byId.get('chat-turns');
  const textAfterFail = turnsHost.textContent;
  assert.ok(textAfterFail.includes('第一句保留内容'), '刷新失败不得清空原有用户气泡');
  assert.ok(textAfterFail.includes('第二句保留回复'), '刷新失败不得清空原有回复气泡');
  const bar = findDeepByClass(turnsHost, 'chat-turns-error');
  assert.ok(bar !== null, '应在气泡末尾渲染 .chat-turns-error 提示条');
  assert.ok(bar.textContent.includes('RPC_TIMEOUT'), `提示条应带错误原因，实际 ${JSON.stringify(bar.textContent)}`);
  const retryBtn = findDeepById(bar, 'chat-turns-retry');
  assert.ok(retryBtn !== null, '提示条内应包含 #chat-turns-retry 按钮');

  recentFails = false;
  retryBtn.dispatchEvent(new sandbox.Event('click', { cancelable: true }));
  await flushMicrotasks();
  assert.strictEqual(findDeepByClass(turnsHost, 'chat-turns-error'), null, '重试成功后错误条应消失');
});

await check('4. 切换伙伴与 clearSelection 会立刻清除上一个实体的对话错误态', async () => {
  let bGate = null;
  const { sandbox, byId } = await bootRenderer({
    recentFor: async (entityId) => {
      if (entityId === 'entity-a') return fail('IO_ERROR', '读取失败');
      if (bGate) await bGate.promise;
      return ok({ entityId, turns: [] });
    },
  });

  await sandbox.__wisp.views.companions.select('entity-a');
  await flushMicrotasks();
  assert.ok(byId.get('chat-turns').textContent.includes('加载对话记录失败'), '前置：实体 A 应显示错误态');

  // 挂起实体 B 的 recentFor，证明 selectEntity() 本身（而非回包后）即同步清除了 turnsError
  bGate = deferred();
  const selectingB = sandbox.__wisp.views.companions.select('entity-b');
  await flushMicrotasks();
  assert.strictEqual(
    sandbox.__wisp.companionsState.turnsError,
    null,
    'selectEntity() 在 B 回包前必须已同步清除上一实体的 turnsError',
  );
  const bLoadingText = byId.get('chat-turns').textContent;
  assert.ok(!bLoadingText.includes('加载对话记录失败') && !bLoadingText.includes('IO_ERROR'), '切到实体 B 加载窗口内不得残留 A 的错误态');

  bGate.resolve();
  bGate = null;
  await selectingB;
  await flushMicrotasks();
  const bText = byId.get('chat-turns').textContent;
  assert.ok(!bText.includes('加载对话记录失败') && !bText.includes('IO_ERROR'), '切到实体 B 后不得残留 A 的错误态');
  assert.ok(bText.includes('还没有对话'), `实体 B 无历史记录时应正常显示空态，实际 ${JSON.stringify(bText)}`);

  // 再使实体 A 失败后通过下拉切回未选占位，验证 clearSelection 同步清除 turnsError
  await sandbox.__wisp.views.companions.select('entity-a');
  await flushMicrotasks();
  assert.ok(byId.get('chat-turns').textContent.includes('IO_ERROR'), '前置：实体 A 再次报错');
  const sel = byId.get('chat-entity');
  sel.value = '';
  sel.dispatchEvent(new sandbox.Event('change', { cancelable: true }));
  await flushMicrotasks();
  assert.strictEqual(sandbox.__wisp.companionsState.turnsError, null, 'clearSelection() 必须同步清空 turnsError');
  const clearedText = byId.get('chat-turns').textContent;
  assert.ok(!clearedText.includes('IO_ERROR'), 'clearSelection 后不得残留对话错误');
  assert.ok(clearedText.includes('从左侧选一个伙伴开始'), `clearSelection 后应回到未选空态，实际 ${JSON.stringify(clearedText)}`);
});

await check('5. 同实体并发乱序与连点防护：双向乱序互不覆盖且重试连点只发 1 次', async () => {
  let phase = 'boot';
  let gateSlowFail = deferred();
  let gateSlowOk = deferred();
  let gateHoldRetry = deferred();
  let failSlowCount = 0;
  let okSlowCount = 0;
  let retryCount = 0;

  const { byId, sandbox } = await bootRenderer({
    recentFor: async (entityId) => {
      if (phase === 'boot') {
        return ok({
          entityId,
          turns: [{ turnId: 'init-1', role: 'user', content: '初始保留消息', createdAtMs: 1000 }],
        });
      }
      if (phase === 'failSlowThenOkFast') {
        failSlowCount += 1;
        if (failSlowCount === 1) {
          await gateSlowFail.promise;
          return fail('STALE_FAIL', '旧失败回包');
        }
        return ok({
          entityId,
          turns: [{ turnId: 'fresh-1', role: 'assistant', content: '最新成功消息', createdAtMs: 5000 }],
        });
      }
      if (phase === 'okSlowThenFailFast') {
        okSlowCount += 1;
        if (okSlowCount === 1) {
          await gateSlowOk.promise;
          return ok({
            entityId,
            turns: [{ turnId: 'stale-ok', role: 'assistant', content: '过期成功消息', createdAtMs: 6000 }],
          });
        }
        return fail('NEWER_FAIL', '较新刷新失败');
      }
      if (phase === 'holdRetry') {
        retryCount += 1;
        await gateHoldRetry.promise;
        return ok({
          entityId,
          turns: [{ turnId: 'retried-1', role: 'assistant', content: '重试恢复消息', createdAtMs: 7000 }],
        });
      }
      return ok({ entityId, turns: [] });
    },
  });

  // 5a. 不经过 selectEntity()，直接连点两次 #chat-refresh：第 1 次慢失败，第 2 次快成功
  phase = 'failSlowThenOkFast';
  byId.get('chat-refresh').dispatchEvent(new sandbox.Event('click', { cancelable: true }));
  await flushMicrotasks();
  byId.get('chat-refresh').dispatchEvent(new sandbox.Event('click', { cancelable: true }));
  await flushMicrotasks();

  assert.ok(byId.get('chat-turns').textContent.includes('最新成功消息'), '5a 快成功返回后应显示最新消息');
  gateSlowFail.resolve();
  await flushMicrotasks();
  const after5a = byId.get('chat-turns').textContent;
  assert.ok(after5a.includes('最新成功消息'), '5a 旧失败不得破坏最新成功消息');
  assert.ok(!after5a.includes('STALE_FAIL'), '5a 旧失败回包必须被序号守卫丢弃');
  assert.strictEqual(findDeepByClass(byId.get('chat-turns'), 'chat-turns-error'), null, '5a 不得弹出旧失败提示条');

  // 5b. 对称反向乱序：第 1 次慢成功，第 2 次快失败，释放第 1 次后不得覆盖较新的失败态
  phase = 'okSlowThenFailFast';
  byId.get('chat-refresh').dispatchEvent(new sandbox.Event('click', { cancelable: true }));
  await flushMicrotasks();
  byId.get('chat-refresh').dispatchEvent(new sandbox.Event('click', { cancelable: true }));
  await flushMicrotasks();

  assert.ok(byId.get('chat-turns').textContent.includes('NEWER_FAIL'), '5b 快失败返回后应展示较新刷新失败条');
  gateSlowOk.resolve();
  await flushMicrotasks();
  const after5b = byId.get('chat-turns').textContent;
  assert.ok(!after5b.includes('过期成功消息'), '5b 过期成功包不得覆盖较新失败提示');
  assert.ok(after5b.includes('NEWER_FAIL'), '5b 较新刷新失败提示条必须保留');

  // 5c. 重试按钮合成连点：在途期间双击仅发 1 次 IPC，成功后清错
  phase = 'holdRetry';
  const retryBtn = findDeepById(byId.get('chat-turns'), 'chat-turns-retry');
  assert.ok(retryBtn !== null, '5c 前置：应存在 #chat-turns-retry 按钮');
  retryBtn.dispatchEvent(new sandbox.Event('click', { cancelable: true }));
  retryBtn.dispatchEvent(new sandbox.Event('click', { cancelable: true }));
  await flushMicrotasks();
  assert.strictEqual(retryCount, 1, `5c #chat-turns-retry 合成连点期间应只发 1 次请求，实际 ${retryCount}`);
  assert.strictEqual(retryBtn.disabled, true, '5c 重试进行中按钮应保持禁用');
  gateHoldRetry.resolve();
  await flushMicrotasks();
  assert.ok(byId.get('chat-turns').textContent.includes('重试恢复消息'), '5c 重试成功后应显示新消息');
  assert.strictEqual(findDeepByClass(byId.get('chat-turns'), 'chat-turns-error'), null, '5c 重试成功后应清除错误条');
});

await check('6. 冷启动内核已 ready 时 entities.list 严格仅调用 1 次，且不被 loadPresets 阻塞首屏', async () => {
  // 6a. 常规启动（loadPresets 快速完成）：基线会跑 mount + onKernelReady + showView 共 3 次，修复后严格 1 次
  const regular = await bootRenderer({ initialLifecycle: 'ready' });
  assert.strictEqual(
    regular.entitiesCalls(),
    1,
    `ready 常规冷启动期间 entities.list 必须严格等于 1 次（修复前为 3 次），实际 ${regular.entitiesCalls()}`,
  );

  // 6b. 慢 presets 场景：loadPresets 挂起时也不阻塞首屏进入 companions，且完成后仍严格 1 次
  const presetsGate = deferred();
  let presetsStarted = false;
  const { byId, entitiesCalls } = await bootRenderer({
    initialLifecycle: 'ready',
    beforeApp: (sb) => {
      sb.__wisp.views.providers = {
        mount() {},
        loadPresets() {
          presetsStarted = true;
          return presetsGate.promise;
        },
      };
    },
  });

  assert.strictEqual(presetsStarted, true, '后台仍应触发 loadPresets 预载');
  assert.ok(byId.get('entity-list').textContent.includes('阿罗娜'), 'loadPresets 挂起时首屏应已完成伙伴列表渲染');
  assert.strictEqual(
    entitiesCalls(),
    1,
    `presets 未完成前首屏已就位且仅 1 次 entities.list，实际 ${entitiesCalls()}`,
  );

  presetsGate.resolve();
  await flushMicrotasks();
  assert.strictEqual(entitiesCalls(), 1, 'loadPresets 完成后不得触发额外 entities.list');
});

await check('7. starting → ready 路径严格失败 1 次 + 恢复 1 次，且 onKernelReady 同步补拉服务商中文名', async () => {
  const { byId, control, entitiesCalls, providersCalls, pushState } = await bootRenderer({
    initialLifecycle: 'starting',
    entityListFailsFirst: true,
    providersListFailsFirst: true,
  });

  assert.strictEqual(
    entitiesCalls(),
    1,
    `starting 期 entities.list 只应发起 1 次（修复前 mount+showView 连打 2 次），实际 ${entitiesCalls()}`,
  );
  assert.ok(
    byId.get('entity-message').textContent.includes('DESKTOP_NOT_READY'),
    `starting 期失败应展示 DESKTOP_NOT_READY，实际 ${JSON.stringify(byId.get('entity-message').textContent)}`,
  );

  control.entityListFails = false;
  control.providersListFails = false;
  control.lifecycle = 'ready';
  const providersBeforeReady = providersCalls();
  pushState({
    lifecycle: 'ready',
    canControl: true,
    dataDir: 'D:/tmp',
    kernel: { halted: false, phase: 'running', pid: 1, bootId: 'b1', revision: 2 },
    error: null,
  });
  await flushMicrotasks();

  assert.strictEqual(entitiesCalls(), 2, `ready 推送后应仅补拉 1 次（总计 2 次），实际 ${entitiesCalls()}`);
  assert.ok(providersCalls() > providersBeforeReady, 'onKernelReady 应在缓存为空时补拉 providers.list');
  assert.strictEqual(byId.get('entity-message').textContent, '', '恢复后应清空启动期报错');
  const listText = byId.get('entity-list').textContent;
  assert.ok(
    listText.includes('深度求索 DeepSeek'),
    `恢复后左栏应显示服务商中文名而非仅裸 UUID，实际 ${JSON.stringify(listText)}`,
  );
});

await check('8. 无 preload 桥（window.wisp 缺失）时 0 次 IPC 抢跑且无未捕获报错', async () => {
  const { byId, consoleErrors, consoleWarns, entitiesCalls } = await bootRenderer({
    omitBridge: true,
  });

  assert.strictEqual(entitiesCalls(), 0, '无桥时不得发起任何 entities.list');
  assert.strictEqual(
    consoleErrors.length,
    0,
    `mount() 不得在无桥检查前抢跑抛错，实际 console.error=${JSON.stringify(consoleErrors)}`,
  );
  assert.strictEqual(
    consoleWarns.length,
    0,
    `mount() 不得在无桥检查前抢跑调 providers.list 记 warn，实际 console.warn=${JSON.stringify(consoleWarns)}`,
  );
  assert.strictEqual(
    byId.get('entity-message').textContent,
    '',
    `无桥时左栏不得误写 TypeError 报错，实际 ${JSON.stringify(byId.get('entity-message').textContent)}`,
  );
  assert.ok(
    byId.get('banner-host').textContent.includes('预加载桥未注入'),
    `应渲染「预加载桥未注入」横幅，实际 ${JSON.stringify(byId.get('banner-host').textContent)}`,
  );
  assert.strictEqual(byId.get('lifecycle').textContent, '桥未注入', '状态灯应显示「桥未注入」');
});

await check('9. 跨伙伴 sendMessage 返回不作废新伙伴加载，且内核恢复时可自动重拉失效对话', async () => {
  // 9a. 向实体 A 发送消息等待回复期间切换到实体 B，B 的 loadTurns 尚在途时 A 的 chat.say 完成，
  // 不得推进全局 loadTurnsSeq 作废 B 的在途回包，也不得覆写 #chat-message。
  const sayGate = deferred();
  const bTurnsGate = deferred();
  let bSwitched = false;
  let bRecentStarted = false;
  let aRecentAfterSwitch = 0;

  const { byId, sandbox } = await bootRenderer({
    sayFor: async (entityId) => {
      if (entityId === 'entity-a') {
        await sayGate.promise;
      }
      return ok({ state: 'started', started: true, queued: false });
    },
    recentFor: async (entityId) => {
      if (entityId === 'entity-b' && bSwitched) {
        bRecentStarted = true;
        await bTurnsGate.promise;
        return ok({
          entityId,
          turns: [{ turnId: 'b-1', role: 'assistant', content: '普拉娜的历史气泡', createdAtMs: 8000 }],
        });
      }
      if (entityId === 'entity-a' && bSwitched) {
        aRecentAfterSwitch += 1;
      }
      return ok({ entityId, turns: [] });
    },
  });

  byId.get('chat-input').value = '在 A 发出一条消息';
  byId.get('chat-form').dispatchEvent(new sandbox.Event('submit', { cancelable: true }));
  await flushMicrotasks();
  assert.strictEqual(sandbox.__wisp.companionsState.pending, true, '9a 发送后应处于 pending 等待中');

  bSwitched = true;
  const selectingB = sandbox.__wisp.views.companions.select('entity-b');
  await flushMicrotasks();
  assert.strictEqual(bRecentStarted, true, '9a 切到实体 B 后应已发起 B 的 chat.recent 请求');

  // 关键交错点：在 B 的 chat.recent 返回之前，让 A 的 chat.say 完成
  sayGate.resolve();
  await flushMicrotasks();
  assert.strictEqual(aRecentAfterSwitch, 0, '9a A 的迟到 chat.say 完成时不得再对 A 发 chat.recent 推进序号');
  assert.strictEqual(byId.get('chat-message').textContent, '', '9a A 的迟到完成不得在当前视图覆写「已发送」提示');

  bTurnsGate.resolve();
  await selectingB;
  await flushMicrotasks();
  assert.ok(
    byId.get('chat-turns').textContent.includes('普拉娜的历史气泡'),
    `9a 实体 B 的在途对话回包不得被 A 的 chat.say 丢弃，实际 ${JSON.stringify(byId.get('chat-turns').textContent)}`,
  );

  // 9b. 已选中伙伴因断连处于 turnsError 时，内核从 stopping 恢复到 ready 应自动重拉并清错
  let recentFails = true;
  const rec = await bootRenderer({
    initialLifecycle: 'ready',
    recentFor: async (entityId) => {
      if (recentFails) return fail('KERNEL_DISCONNECTED', '连接已断开');
      return ok({
        entityId,
        turns: [{ turnId: 'rec-1', role: 'assistant', content: '恢复后的历史对话', createdAtMs: 9000 }],
      });
    },
  });

  assert.ok(rec.byId.get('chat-turns').textContent.includes('KERNEL_DISCONNECTED'), '9b 前置：初始断连应显示错误态');
  recentFails = false;
  rec.control.lifecycle = 'stopping';
  rec.pushState({
    lifecycle: 'stopping',
    canControl: true,
    dataDir: 'D:/tmp',
    kernel: { halted: false, phase: 'stopping', pid: 1, bootId: 'b1', revision: 2 },
    error: null,
  });
  await flushMicrotasks();
  rec.control.lifecycle = 'ready';
  rec.pushState({
    lifecycle: 'ready',
    canControl: true,
    dataDir: 'D:/tmp',
    kernel: { halted: false, phase: 'running', pid: 1, bootId: 'b1', revision: 3 },
    error: null,
  });
  await flushMicrotasks();

  assert.strictEqual(rec.sandbox.__wisp.companionsState.turnsError, null, '9b ready 恢复后应自动重试并清空 turnsError');
  assert.ok(
    rec.byId.get('chat-turns').textContent.includes('恢复后的历史对话'),
    `9b 内核恢复后应自动恢复展示对话记录，实际 ${JSON.stringify(rec.byId.get('chat-turns').textContent)}`,
  );
});

/**
 * 静态 HTML 初值断言（check 9）。
 *
 * 这一条**不能**在假 DOM 里验：`mount()` 会先调 `setInspectorOpen(...)`
 * 把四个属性整体重写一遍，之后再读到的都是 JS 写进去的值 —— 静态 HTML
 * 那几行写错、写反、甚至整行删掉，界面测试依旧全绿（只有无 JS 的
 * FOUC 窗口会露出来）。所以直接对源文件做属性解析。
 */
function assertInitialToggleAttrs(html) {
  const buttonMatch = /<button[^>]*id="inspector-toggle"[^>]*>/i.exec(html);
  assert.ok(buttonMatch !== null, 'index.html 中应存在 #inspector-toggle 按钮标签');
  const tag = buttonMatch[0];
  const expect = (name, value) => {
    // 统计出现次数并拒绝 0 次或 ≥2 次：同名属性重复属解析错误
    // （HTML 规范取首个、丢弃后续），这种文件本身就该修，不该让测试
    // 替它猜「以哪个为准」。
    const hits = [...tag.matchAll(new RegExp(`\\s${name}="([^"]*)"`, 'g'))];
    assert.strictEqual(hits.length, 1, `#inspector-toggle 的属性 ${name} 应恰好出现 1 次，实际 ${hits.length} 次`);
    assert.strictEqual(hits[0][1], value, `#inspector-toggle 静态初值 ${name} 应为「${value}」`);
  };
  expect('aria-expanded', 'true');
  expect('aria-controls', 'inspector');
  expect('title', '收起检视器');
  expect('aria-label', '收起检视器');
  // aria-controls 必须真的指向一个存在的 id，否则读屏会指向空气
  assert.ok(
    /\sid="inspector"/.test(html),
    'aria-controls 指向的 #inspector 必须真实存在',
  );
}

await check('9b. #inspector-toggle 的静态 HTML 初值属性齐全且语义正确（不依赖 JS 重写）', async () => {
  assertInitialToggleAttrs(realHtmlSrc);
});

/**
 * 10～13. 检视器折叠按钮（#inspector-toggle）的状态同步。
 *
 * 这四条盯的是「一个状态住在四个地方」这类缺陷：`#inspector` 的类、
 * `#inspector-toggle` 的类（箭头朝向）、按钮的无障碍/悬停文案、以及
 * `wisp.store('inspectorOpen')`。以前「查看详情」只摘掉 `#inspector` 的类，
 * 另外三处全部停在折叠态，箭头朝左、轮询也不恢复 —— 只断言面板打开了
 * 是抓不到的。
 */
async function bootInspector() {
  const booted = await bootRenderer();
  const { sandbox, byId } = booted;
  const toggle = byId.get('inspector-toggle');
  const inspector = byId.get('inspector');
  const store = sandbox.__wisp.store;

  assert.ok(toggle !== undefined, '前置：index.html 必须有 #inspector-toggle');
  assert.ok(inspector !== undefined, '前置：index.html 必须有 #inspector');

  return { ...booted, toggle, inspector, store };
}

/** 点击并等待事件链跑完（含 store 订阅者）。 */
async function clickAndFlush(node, sandbox) {
  node.dispatchEvent(new sandbox.Event('click', { cancelable: true }));
  await flushMicrotasks();
}

/** 折叠态应成立的完整不变量（面板、按钮、aria、文案、store）。 */
function assertCollapsed(toggle, inspector, store, label) {
  assert.ok(inspector.classList.contains('is-collapsed'), `${label}：#inspector 应折叠`);
  assert.ok(toggle.classList.contains('is-collapsed'), `${label}：#inspector-toggle 应折叠`);
  assert.strictEqual(toggle.getAttribute('aria-expanded'), 'false', `${label}：aria-expanded 应为 false`);
  assert.strictEqual(toggle.getAttribute('title'), '展开检视器', `${label}：title 应为「展开检视器」`);
  assert.strictEqual(toggle.getAttribute('aria-label'), '展开检视器', `${label}：aria-label 应为「展开检视器」`);
  assert.strictEqual(store.get('inspectorOpen'), false, `${label}：store.inspectorOpen 应为 false`);
}

/** 展开态应成立的完整不变量。 */
function assertExpanded(toggle, inspector, store, label) {
  assert.ok(!inspector.classList.contains('is-collapsed'), `${label}：#inspector 应展开`);
  assert.ok(!toggle.classList.contains('is-collapsed'), `${label}：#inspector-toggle 应展开`);
  assert.strictEqual(toggle.getAttribute('aria-expanded'), 'true', `${label}：aria-expanded 应为 true`);
  assert.strictEqual(toggle.getAttribute('title'), '收起检视器', `${label}：title 应为「收起检视器」`);
  assert.strictEqual(toggle.getAttribute('aria-label'), '收起检视器', `${label}：aria-label 应为「收起检视器」`);
  assert.strictEqual(store.get('inspectorOpen'), true, `${label}：store.inspectorOpen 应为 true`);
}

await check('10. 挂载后 #inspector-toggle 为展开态：无 is-collapsed、aria-expanded=true、文案「收起检视器」', async () => {
  const { toggle, inspector, store } = await bootInspector();
  assertExpanded(toggle, inspector, store, '初始');
});

await check('11. 点击 #inspector-toggle 折叠：面板与按钮同时折叠，aria/文案/store 全部跟随', async () => {
  const { toggle, inspector, store, sandbox } = await bootInspector();
  await clickAndFlush(toggle, sandbox);
  assertCollapsed(toggle, inspector, store, '第一次点击后');
});

await check('12. 再次点击 #inspector-toggle 展开：类移除、aria 恢复、store 回 true（往返不留残态）', async () => {
  const { toggle, inspector, store, sandbox } = await bootInspector();
  await clickAndFlush(toggle, sandbox);
  await clickAndFlush(toggle, sandbox);
  assertExpanded(toggle, inspector, store, '往返后');
});

await check('13. 折叠态下点左栏「查看详情」：右栏自动展开，按钮箭头与 store 同步回到展开态', async () => {
  const { toggle, inspector, store, sandbox, byId } = await bootInspector();

  await clickAndFlush(toggle, sandbox);
  assertCollapsed(toggle, inspector, store, '前置折叠');

  const detailBtn = findDeepByClass(byId.get('entity-list'), 'companion-detail-btn');
  assert.ok(detailBtn !== null, '前置：左栏应渲染出「查看详情」按钮');
  await clickAndFlush(detailBtn, sandbox);

  assertExpanded(toggle, inspector, store, '查看详情后');
});

console.log('');
if (failures > 0) {
  console.log(failures + ' / ' + checks + ' 项失败');
  process.exit(1);
}
console.log(checks + ' 项通过');
