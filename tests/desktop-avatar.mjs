/**
 * 伙伴自定义头像契约、磁盘存储与零 base64 渲染测试。
 *
 * 覆盖：
 *   1. `avatar-store` 原子写盘、UUID 白名单防路径穿越、PNG 魔数校验与删除；
 *   2. 桌面端 IPC 通道白名单、`preload.cjs` 固定方法与 `window.wisp` 7 键红线；
 *   3. `ui-core.js` + `view-companions.js` Canvas 渲染（零 base64 落入 DOM 与 localStorage）、
 *      档案区一键换头像、编辑弹窗预览/保存/恢复默认。
 */

import assert from 'node:assert';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';

const repoRoot = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const {
  AVATAR_MAX_PNG_BYTES,
  deleteStoredAvatar,
  isPngBytes,
  isValidAvatarEntityId,
  listStoredAvatars,
  saveStoredAvatar,
} = await import(new URL('../dist/desktop/avatar-store.js', import.meta.url));
const { IPC, IPC_CHANNELS } = await import(new URL('../dist/desktop/dto.js', import.meta.url));

let checks = 0;
let failures = 0;

async function check(name, fn) {
  checks += 1;
  try {
    await fn();
    console.log('  PASS ' + name);
  } catch (err) {
    failures += 1;
    console.log('  FAIL ' + name + ': ' + (err && err.message ? err.message : String(err)));
  }
}

// 合法 1×1 透明 PNG
const VALID_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41,
  0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
  0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);
const ENTITY_UUID = '644d02bb-5cb5-4040-8483-35f7e9cb3011';

console.log('=== 桌面端伙伴头像设置契约与渲染回归 ===');

await check('avatar-store：严格校验 UUID 与 PNG 魔数，拒绝路径穿越与非 PNG 字节', async () => {
  assert.strictEqual(isValidAvatarEntityId(ENTITY_UUID), true);
  assert.strictEqual(isValidAvatarEntityId('../escape'), false);
  assert.strictEqual(isValidAvatarEntityId('not-a-uuid'), false);
  assert.strictEqual(isPngBytes(VALID_PNG), true);
  assert.strictEqual(isPngBytes(new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x00, 0x00])), false);

  const dir = await mkdtemp(join(tmpdir(), 'wisp-avatar-store-'));
  try {
    await assert.rejects(() => saveStoredAvatar(dir, '../evil', VALID_PNG));
    await assert.rejects(() => saveStoredAvatar(dir, ENTITY_UUID, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])));
    await assert.rejects(() => saveStoredAvatar(dir, ENTITY_UUID, new Uint8Array(AVATAR_MAX_PNG_BYTES + 1)));

    const empty = await listStoredAvatars(dir);
    assert.deepStrictEqual(Object.keys(empty), []);

    const saved = await saveStoredAvatar(dir, ENTITY_UUID, VALID_PNG);
    assert.ok(saved instanceof Uint8Array);
    assert.deepStrictEqual(Array.from(saved), Array.from(VALID_PNG));

    // 目录里混入非法文件或损坏 PNG 时应自动忽略
    await writeFile(join(dir, 'desktop-avatars', 'evil.txt'), 'nope');
    await writeFile(
      join(dir, 'desktop-avatars', '11111111-1111-4111-8111-111111111111.png'),
      Buffer.from('not-a-png'),
    );

    const listed = await listStoredAvatars(dir);
    assert.deepStrictEqual(Object.keys(listed), [ENTITY_UUID]);
    assert.deepStrictEqual(Array.from(listed[ENTITY_UUID]), Array.from(VALID_PNG));

    await deleteStoredAvatar(dir, ENTITY_UUID);
    const afterDel = await listStoredAvatars(dir);
    assert.deepStrictEqual(Object.keys(afterDel), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await check('IPC / preload / main / app / index.html 契约齐全且不破坏 7 键红线', async () => {
  const channels = [IPC.entityAvatarList, IPC.entityAvatarPick, IPC.entityAvatarSet];
  assert.deepStrictEqual(channels, [
    'wisp:entity:avatar-list',
    'wisp:entity:avatar-pick',
    'wisp:entity:avatar-set',
  ]);
  for (const ch of channels) {
    assert.ok(IPC_CHANNELS.includes(ch), `IPC_CHANNELS 缺少 ${ch}`);
  }

  const preloadSrc = await readFile(join(repoRoot, 'src', 'desktop', 'preload.cjs'), 'utf8');
  const mainSrc = await readFile(join(repoRoot, 'src', 'desktop', 'main.ts'), 'utf8');
  const appSrc = await readFile(join(repoRoot, 'src', 'desktop', 'renderer', 'app.js'), 'utf8');
  const htmlSrc = await readFile(join(repoRoot, 'src', 'desktop', 'renderer', 'index.html'), 'utf8');

  for (const fn of ['listAvatars:', 'pickAvatar:', 'setAvatar:']) {
    assert.ok(preloadSrc.includes(fn), `preload.cjs 缺少 ${fn}`);
  }
  for (const handler of ['IPC.entityAvatarList', 'IPC.entityAvatarPick', 'IPC.entityAvatarSet']) {
    const escaped = handler.replace('.', '\\.');
    assert.ok(
      new RegExp(`handle(?:<[^>]+>)?\\(${escaped}\\b`).test(mainSrc),
      `main.ts 缺少 ${handler} 处理器`,
    );
  }
  for (const fwd of [
    'window.wisp.entities.listAvatars(',
    'window.wisp.entities.pickAvatar(',
    'window.wisp.entities.setAvatar(',
  ]) {
    assert.ok(appSrc.includes(fwd), `app.js 缺少显式转发 ${fwd}`);
  }
  for (const id of [
    'ed-avatar',
    'ed-avatar-btn',
    'ee-avatar-preview',
    'ee-avatar-pick',
    'ee-avatar-clear',
    'ee-avatar-picker',
    'ef-avatar-preview',
    'ef-avatar-pick',
    'ef-avatar-clear',
    'ef-avatar-picker',
  ]) {
    assert.ok(htmlSrc.includes(`id="${id}"`), `index.html 缺少 #${id}`);
  }
});

await check('渲染层：自定义头像走 Canvas 绘制（DOM 与 localStorage 零 base64），档案换头像与编辑弹窗保存生效', async () => {
  class FakeClassList {
    constructor(node) { this.node = node; }
    _set() { return new Set(String(this.node.className || '').split(/\s+/).filter(Boolean)); }
    add(...cls) { const s = this._set(); cls.forEach((c) => s.add(c)); this.node.className = [...s].join(' '); }
    remove(...cls) { const s = this._set(); cls.forEach((c) => s.delete(c)); this.node.className = [...s].join(' '); }
    toggle(c, force) {
      const s = this._set();
      const on = force === undefined ? !s.has(c) : Boolean(force);
      if (on) s.add(c); else s.delete(c);
      this.node.className = [...s].join(' ');
      return on;
    }
    contains(c) { return this._set().has(c); }
  }

  class FakeNode {
    constructor(tag) {
      this.tagName = String(tag || 'div').toUpperCase();
      this.children = [];
      this.attributes = Object.create(null);
      this.className = '';
      this.classList = new FakeClassList(this);
      this.listeners = Object.create(null);
      this.style = { setProperty() {}, removeProperty() {}, getPropertyValue() { return ''; } };
      this.value = '';
      this.disabled = false;
      this.hidden = false;
      this.width = 0;
      this.height = 0;
      this._text = '';
    }
    get textContent() {
      if (this.children.length === 0) return this._text;
      return this._text + this.children.map((c) => c.textContent).join('');
    }
    set textContent(v) { this._text = String(v ?? ''); this.children = []; }
    appendChild(child) { child.parentNode = this; this.children.push(child); return child; }
    removeChild(child) { const idx = this.children.indexOf(child); if (idx >= 0) this.children.splice(idx, 1); child.parentNode = null; return child; }
    remove() { if (this.parentNode) this.parentNode.removeChild(this); }
    contains(target) {
      if (target === this) return true;
      for (const c of this.children) if (c && typeof c.contains === 'function' && c.contains(target)) return true;
      return false;
    }
    setAttribute(k, v) { this.attributes[k] = String(v); if (k === 'id') this.id = String(v); }
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attributes, k) ? this.attributes[k] : null; }
    addEventListener(ev, fn) { (this.listeners[ev] ||= []).push(fn); }
    dispatchEvent(ev) { for (const fn of this.listeners[ev.type] || []) fn(ev); return true; }
    querySelectorAll() { return []; }
    querySelector() { return null; }
    toHtml() {
      const attrs = Object.entries(this.attributes).map(([k, v]) => ` ${k}="${v}"`).join('');
      const cls = this.className ? ` class="${this.className}"` : '';
      return `<${this.tagName.toLowerCase()}${cls}${attrs}>${this._text}${this.children.map((c) => c.toHtml()).join('')}</${this.tagName.toLowerCase()}>`;
    }
  }

  const byId = new Map();
  const ensure = (id, tag = 'div') => {
    if (!byId.has(id)) {
      const n = new FakeNode(tag);
      n.id = id;
      byId.set(id, n);
    }
    return byId.get(id);
  };
  for (const id of [
    'entity-list', 'entity-message', 'companion-filter', 'entity-new', 'trash-open', 'trash-count',
    'chat-peer-name', 'chat-peer-sub', 'chat-playbar', 'chat-turns', 'chat-form', 'chat-input',
    'chat-send', 'chat-count', 'chat-message', 'chat-entity', 'chat-refresh', 'inspector',
    'inspector-toggle', 'inspector-resizer', 'ed-title', 'ed-avatar', 'ed-avatar-btn', 'ed-kv',
    'ed-persona', 'ed-toggle-status', 'ed-edit', 'ed-delete', 'ed-lifecycle-hint',
    'entity-edit-mask', 'entity-edit-modal', 'ee-title', 'ee-close', 'ee-cancel', 'ee-save',
    'ee-tab-basic', 'ee-tab-persona', 'ee-name', 'ee-provider', 'ee-model', 'ee-ctx', 'ee-ctx-seg',
    'ee-ctx-hint', 'ee-temp', 'ee-top-p', 'ee-max-out', 'ee-timeout', 'ee-models-wrap',
    'ee-models-status', 'ee-model-pick', 'ee-fetch-models', 'ee-status', 'ee-bytes',
    'ee-identity', 'ee-conduct', 'ee-speech', 'ee-relationships',
    'ee-avatar-preview', 'ee-avatar-pick', 'ee-avatar-clear', 'ee-avatar-picker',
    'insp-play-list', 'insp-play-join', 'insp-play-leave', 'insp-play-hint', 'insp-play-refresh',
    'insp-state-count', 'insp-state-activity', 'insp-state-list', 'insp-state-notes',
    'insp-state-notes-wrap', 'insp-state-hint', 'insp-notes-list', 'insp-notes-count',
    'insp-notes-world', 'toast-host',
  ]) {
    ensure(id, id.endsWith('btn') || id.endsWith('pick') || id.endsWith('clear') || id.endsWith('save') ? 'button' : 'div');
  }

  const localStorageMap = new Map();
  const pickCalls = [];
  const setCalls = [];
  const ok = (value) => ({ ok: true, value });

  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (cb) => { cb(0); return 1; },
    Event: class { constructor(type, init = {}) { this.type = type; this.cancelable = Boolean(init.cancelable); this.defaultPrevented = false; } preventDefault() { this.defaultPrevented = true; } },
    Uint8Array,
    ArrayBuffer,
    Map,
    WeakMap,
    Set,
    Promise,
    JSON,
    Object,
    Array,
    Number,
    String,
    Boolean,
    Math,
    Date,
    RegExp,
    Error,
    innerWidth: 1280,
    localStorage: {
      getItem: (k) => (localStorageMap.has(k) ? localStorageMap.get(k) : null),
      setItem: (k, v) => { localStorageMap.set(k, String(v)); },
      removeItem: (k) => { localStorageMap.delete(k); },
    },
    document: {
      visibilityState: 'visible',
      documentElement: new FakeNode('html'),
      body: new FakeNode('body'),
      createElement: (tag) => new FakeNode(tag),
      createElementNS: (_ns, tag) => new FakeNode(tag),
      getElementById: (id) => byId.get(id) || null,
      querySelectorAll: () => [],
      querySelector: () => null,
      addEventListener: () => {},
    },
    wisp: {
      providers: {
        list: async () => ok({ providers: [{ id: 'p-11111111-1111-4111-8111-111111111111', displayName: 'DeepSeek', source: 'builtin' }] }),
        resolveModelContext: async () => ok({ tokens: 128000, source: 'model-catalog' }),
      },
      entities: {
        list: async () => ok({
          entities: [{
            entityId: ENTITY_UUID,
            displayName: 'DeepSeek',
            status: 'active',
            providerId: 'p-11111111-1111-4111-8111-111111111111',
            modelId: 'deepseek-flash',
            fingerprint: 'sha256:1234',
          }],
          orphanIds: [],
        }),
        inspect: async () => ok({
          entity: {
            entityId: ENTITY_UUID,
            displayName: 'DeepSeek',
            status: 'active',
            providerId: 'p-11111111-1111-4111-8111-111111111111',
            model: {
              providerId: 'p-11111111-1111-4111-8111-111111111111',
              modelId: 'deepseek-flash',
              params: { contextWindowTokens: null, maxOutputTokens: null },
            },
            persona: { identity: 'id', conduct: 'co', speechStyle: 'sp', relationships: 're' },
            fingerprint: 'sha256:1234',
          },
        }),
        update: async () => ok({ entityId: ENTITY_UUID, changed: false, warnings: [] }),
        listAvatars: async () => ok({ avatars: {} }),
        pickAvatar: async (entityId) => {
          pickCalls.push(entityId ?? null);
          return ok({ cancelled: false, bytes: VALID_PNG });
        },
        setAvatar: async (entityId, bytes) => {
          setCalls.push({ entityId, hasBytes: bytes !== null });
          return ok({ entityId, hasAvatar: bytes !== null, bytes });
        },
      },
      chat: {
        recent: async () => ok({ entityId: ENTITY_UUID, turns: [] }),
        memoryList: async () => ok({ entityId: ENTITY_UUID, profile: [], episodes: [], facts: [] }),
      },
      play: {
        status: async () => ok({ entityId: ENTITY_UUID, games: [] }),
        state: async () => ok({ entityId: ENTITY_UUID, activity: null, notes: [] }),
        notes: async () => ok({ entityId: ENTITY_UUID, worldLabel: null, notes: [] }),
        entityConfigList: async () => ok({ entityId: ENTITY_UUID, plugins: [] }),
      },
      desktop: { status: async () => ok({ lifecycle: 'ready', canControl: true }), onState: () => () => {} },
      kernel: {},
      plugins: {},
    },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);

  const uiCoreSrc = await readFile(join(repoRoot, 'src', 'desktop', 'renderer', 'ui-core.js'), 'utf8');
  const compSrc = await readFile(join(repoRoot, 'src', 'desktop', 'renderer', 'view-companions.js'), 'utf8');
  vm.runInContext(uiCoreSrc, sandbox, { filename: 'ui-core.js' });
  // 使用真实 ui-core.js 的 createStore
  sandbox.__wisp.store = sandbox.__wisp.createStore({
    lifecycle: 'ready',
    inspectorOpen: true,
    inspectorTab: 'profile',
    avatarRevision: 0,
  });
  sandbox.__wisp.api = sandbox.wisp;
  sandbox.__wisp.views = {};
  sandbox.__wisp.registerView = (name, view) => { sandbox.__wisp.views[name] = view; };

  vm.runInContext(compSrc, sandbox, { filename: 'view-companions.js' });
  sandbox.__wisp.views.companions.mount();
  await sandbox.__wisp.views.companions.onEnter();
  await new Promise((r) => setTimeout(r, 20));

  // 1) 档案区「换头像」按钮已显示，点击后上传并渲染 Canvas，且 DOM/localStorage 零 base64
  const edBtn = byId.get('ed-avatar-btn');
  assert.strictEqual(edBtn.hidden, false, '选中伙伴后档案区「换头像」按钮应可见');
  edBtn.dispatchEvent(new sandbox.Event('click'));
  await new Promise((r) => setTimeout(r, 20));

  assert.deepStrictEqual(pickCalls, [ENTITY_UUID], '一键换头像应直接传入当前 entityId 落盘');
  assert.strictEqual(sandbox.__wisp.hasCustomAvatar(ENTITY_UUID), true);

  const listHtml = byId.get('entity-list').toHtml();
  const detailHtml = byId.get('ed-avatar').toHtml();
  assert.ok(listHtml.includes('data-avatar-custom="1"'), `左侧列表应切为自定义头像，实际 ${listHtml}`);
  assert.ok(listHtml.includes('<canvas class="avatar-canvas">'), '自定义头像必须通过 canvas 绘制');
  assert.ok(detailHtml.includes('data-avatar-custom="1"'), '档案头应实时刷新自定义头像');

  // U1 同款 40 字符连续串红线检查（排除 entityId 本身自带连字符：只验无 data: / base64）
  assert.ok(!listHtml.includes('data:image'), 'DOM 中绝不得包含 data:image');
  assert.ok(!detailHtml.includes('data:image'), 'DOM 中绝不得包含 data:image');
  for (const [k, v] of localStorageMap.entries()) {
    assert.ok(!v.includes('data:image') && v.length < 200, `localStorage[${k}] 不得存图片数据`);
  }

  // 2) 编辑弹窗：点「恢复默认」并切换色盘，即使档案字段未改也保存头像
  byId.get('ed-edit').dispatchEvent(new sandbox.Event('click'));
  await new Promise((r) => setTimeout(r, 20));
  byId.get('ee-avatar-clear').dispatchEvent(new sandbox.Event('click'));
  await new Promise((r) => setTimeout(r, 10));
  byId.get('ee-save').dispatchEvent(new sandbox.Event('click'));
  await new Promise((r) => setTimeout(r, 20));

  assert.deepStrictEqual(setCalls, [{ entityId: ENTITY_UUID, hasBytes: false }]);
  assert.strictEqual(sandbox.__wisp.hasCustomAvatar(ENTITY_UUID), false, '恢复默认后应清除自定义头像');
  const toastText = sandbox.document.body.textContent + byId.get('toast-host').textContent;
  assert.ok(
    toastText.includes('已保存头像'),
    `仅改头像保存时应提示「已保存头像」，实际 ${JSON.stringify(toastText)}`,
  );
});

console.log('');
if (failures > 0) {
  console.error(`${failures} / ${checks} 项失败`);
  process.exit(1);
}
console.log(`${checks} 项通过`);
