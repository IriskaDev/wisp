/**
 * 回归测试（E9）：桌面端对话消息流排序 + 同页气泡元信息。
 *
 * 覆盖一次已实机踩过的时序倒置，以及同页三处静默失效：
 *
 *   1. **消息流倒序**：内核 `worker.ts` 的 `readRecent` 是
 *      `ORDER BY created_at_ms DESC, rowid DESC`（DESC 是内核契约，
 *      `scheduler/prompt.ts` 依赖它从新往旧裁剪预算（该裁剪由套件 `E6`/`v25-context-recent.mjs` 覆盖；`MK5` 测的是另一个模块，不可替代）），
 *      但桌面投影层 `projectChatTurns()` 曾原样透传 DESC，渲染层再按
 *      `flex-direction: column` 与 `scrollTop = scrollHeight` 假设正序 ——
 *      结果是**最新消息在最上面、视口停在最旧消息**。
 *   2. **同毫秒先答后问**：同一毫秒写入的 user/assistant 在 SQLite 里按
 *      `rowid DESC` 排，assistant 在前。因此翻正序**只能用 `reverse()`**，
 *      不能用 `sort((a,b) => a.createdAtMs - b.createdAtMs)` —— JS 稳定排序
 *      不会交换相等时间戳的元素，回复会继续排在提问前面。本套件专门锁这条。
 *   3. **同页三处字段漂移**：气泡时间的 `createdAt` vs `createdAtMs`、
 *      顶栏模型名的 `entity.model.modelId` vs `entity.modelId`、
 *      `loadEntities()` 成功不清启动期错误、`formatError()` 重复拼错误码。
 *
 * 断言结构刻意分两层，失败时能直接定位是哪一层错了：
 *   - 投影层：`projectChatTurns()` 的输入/输出顺序
 *   - 渲染层：真实 `view-companions.js` 在隔离 vm DOM 中跑出来的 DOM 顺序与文案
 * 渲染层那一段喂的是**投影层真实输出**，所以它同时覆盖两层串起来的效果。
 */

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import vm from 'node:vm';

import { projectChatTurns } from '../dist/desktop/projection.js';
import { repoRoot } from './lib/harness.mjs';

const dtoSrc = await readFile(join(repoRoot, 'src/desktop/dto.ts'), 'utf8');
const projectionSrc = await readFile(join(repoRoot, 'src/desktop/projection.ts'), 'utf8');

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

// ---------------------------------------------------------------------------
// 假 DOM
// ---------------------------------------------------------------------------

/**
 * 自增长假 DOM：`getElementById()` 对任何 id 都建一个节点。
 *
 * 为什么不用固定 id 清单：`view-companions.js` 的 `mount()` 会碰几十个 id，
 * 列清单既冗长又会在界面加一个 id 时假失败。这里让「缺节点」这件事本身
 * 不再是测试的关注点 —— 本套件关注的是**顺序与文案**。
 */
function makeFakeDom() {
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
      this.parentNode = null;
      this._text = '';
      this._scrollTop = 0;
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
    /** 每个直接子节点算 100px，够用来验「是否滚到底」。 */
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

  const documentElement = new FakeNode('html');
  const body = new FakeNode('body');
  const document = {
    readyState: 'complete',
    documentElement,
    body,
    getElementById: (id) => {
      if (!byId.has(id)) {
        const node = new FakeNode(id === 'chat-turns' || id === 'entity-list' ? 'ul' : 'div');
        node.id = id;
        byId.set(id, node);
      }
      return byId.get(id);
    },
    createElement: (tag) => new FakeNode(tag),
    createElementNS: (_ns, tag) => new FakeNode(tag),
    createTextNode: (text) => {
      const n = new FakeNode('#text');
      n._text = String(text);
      return n;
    },
    querySelectorAll: () => [],
    addEventListener: () => {},
    removeEventListener: () => {},
    execCommand: () => false,
  };

  return { document, byId, FakeNode };
}

function flushMicrotasks() {
  return new Promise((resolve) => setTimeout(resolve, 30));
}

/** 可手动 resolve 的 promise，用来把「发送中」这个状态定住。 */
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

console.log('=== E9 · 桌面端对话消息流排序与气泡元信息回归 ===');

// ============ 1. 投影层：DESC → 时间正序 ============

/**
 * 构造内核 `memory.read-recent` 的原始返回（DESC：最新在前）。
 *
 * `createdAtMs` 严格按 SQLite `ORDER BY created_at_ms DESC, rowid DESC` 给出：
 * 时间倒序；同一毫秒内 rowid 大的（后写入的 assistant）排在前面。
 */
function kernelDescPayload() {
  return {
    entityId: 'entity-a',
    turns: [
      // 第 3 轮：assistant 先（同毫秒但 rowid 更大）
      { turnId: 't6', role: 'assistant', content: '第三轮回复', createdAtMs: 3000 },
      { turnId: 't5', role: 'user', content: '第三轮提问', createdAtMs: 3000 },
      // 第 2 轮
      { turnId: 't4', role: 'assistant', content: '第二轮回复', createdAtMs: 2000 },
      { turnId: 't3', role: 'user', content: '第二轮提问', createdAtMs: 2000 },
      // 第 1 轮
      { turnId: 't2', role: 'assistant', content: '第一轮回复', createdAtMs: 1000 },
      { turnId: 't1', role: 'user', content: '第一轮提问', createdAtMs: 1000 },
    ],
  };
}

await check('projectChatTurns 把上游 DESC 转成时间正序（旧消息在前、新消息在后）', async () => {
  const view = projectChatTurns(kernelDescPayload(), 'memory.read-recent');
  assert.strictEqual(view.turns.length, 6, '六条对话一条都不该丢');
  assert.deepStrictEqual(
    view.turns.map((t) => t.turnId),
    ['t1', 't2', 't3', 't4', 't5', 't6'],
    '输出必须严格按时间正序：t1（最早）→ t6（最新）',
  );
  const times = view.turns.map((t) => t.createdAtMs);
  assert.deepStrictEqual(times, [1000, 1000, 2000, 2000, 3000, 3000], '时间戳必须单调不减');
});

await check('同毫秒 user/assistant 保持「先问后答」（reverse 而非时间 sort）', async () => {
  // 单独再造一份最小输入，避免上一条的断言把这条掩盖掉。
  // 上游：同一毫秒里 assistant（rowid 大）在 user 之前。
  const view = projectChatTurns(
    {
      entityId: 'entity-b',
      turns: [
        { turnId: 'a1', role: 'assistant', content: '好呀', createdAtMs: 5000 },
        { turnId: 'q1', role: 'user', content: '在吗', createdAtMs: 5000 },
      ],
    },
    'memory.read-recent',
  );
  assert.deepStrictEqual(
    view.turns.map((t) => t.role),
    ['user', 'assistant'],
    '同一毫秒内必须先提问后回复；若出现 assistant 在前，说明用了时间 sort 而不是 reverse',
  );
  assert.deepStrictEqual(view.turns.map((t) => t.turnId), ['q1', 'a1']);
});

await check('projectChatTurns 仍丢弃非 user/assistant 条目且不因脏项整条失败', async () => {
  const view = projectChatTurns(
    {
      entityId: 'entity-c',
      turns: [
        { turnId: 'x3', role: 'assistant', content: '回复', createdAtMs: 30 },
        { turnId: 'x2', role: 'system', content: '系统事件', createdAtMs: 20 },
        { turnId: 'x1', role: 'user', content: '提问', createdAtMs: 10 },
      ],
    },
    'memory.read-recent',
  );
  assert.deepStrictEqual(
    view.turns.map((t) => t.turnId),
    ['x1', 'x3'],
    'system 应被跳过，其余按正序保留',
  );
});

await check('dto.ts 明确声明 ChatTurnsView.turns 为时间正序契约', async () => {
  const idx = dtoSrc.indexOf('export interface ChatTurnsView');
  assert.ok(idx >= 0, '找不到 ChatTurnsView 声明');
  // 契约注释写在接口之前（正常注释风格），所以取前一段窗口一起看
  const window = dtoSrc.slice(Math.max(0, idx - 700), idx + 400);
  assert.ok(
    /正序/.test(window),
    'ChatTurnsView 附近必须写明「时间正序（旧在前、新在后）」契约，否则后人会把 DESC 又透传回来',
  );
  assert.ok(
    /旧在前|旧消息在前|最早在前/.test(window),
    '契约注释需明确「旧在前」，只说「正序」容易被理解成 DESC',
  );
});

await check('projection.ts 用 reverse() 而不用时间 sort（同毫秒靠 rowid 相对序）', async () => {
  const idx = projectionSrc.indexOf('export function projectChatTurns');
  assert.ok(idx >= 0, '找不到 projectChatTurns');
  const end = projectionSrc.indexOf('export { asRecord', idx);
  const body = projectionSrc.slice(idx, end > idx ? end : idx + 3000);
  assert.ok(
    /turns\.reverse\(\)/.test(body),
    'projectChatTurns 返回前必须执行 turns.reverse()',
  );
  assert.ok(
    !/\.sort\(/.test(body),
    '禁止在 projectChatTurns 内用 sort 重排：JS 稳定排序不交换相等时间戳，会留下「先答后问」',
  );
});

// ============ 2. 渲染层：真实 renderer 脚本在隔离 vm DOM 中执行 ============

/**
 * 起一个装好 `ui-core.js` + `view-companions.js` + `app.js` 的沙箱。
 *
 * `scenario` 控制假 IPC 的返回，用来分别验证正常渲染与「先失败后成功」。
 */
async function bootRenderer(scenario) {
  const { document, byId } = makeFakeDom();

  const storage = new Map();
  const sandbox = {
    document,
    console,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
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
    },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  let entitiesCallCount = 0;
  /** bootRenderer 期间 app.js 通过 `desktop.onState` 注册的回调会收进这里。 */
  const stateListeners = [];
  // 可运行时切换的失败开关：用来精确构造「先失败、后成功」，
  // 不靠调用次数猜 —— mount() 与 showView() 都会触发一次 onEnter，
  // 按次数控制会让断言依赖启动流程的细节。
  const control = { entityListFails: Boolean(scenario.entityListFailsFirst) };
  sandbox.wisp = {
    providers: {
      presets: async () => ok({ families: [] }),
      list: async () => ok({ providers: [{ id: 'prov-1', displayName: '深度求索 DeepSeek' }] }),
    },
    entities: {
      list: async () => {
        entitiesCallCount += 1;
        if (control.entityListFails) {
          return fail('DESKTOP_NOT_READY', '内核尚未就绪');
        }
        return ok({
          entities: [
            {
              entityId: 'entity-a',
              displayName: '阿罗娜',
              status: 'active',
              configVersion: 1,
              fingerprint: 'sha256:abcdef0123456789',
              providerId: 'prov-1',
              modelId: 'deepseek-flash',
            },
          ],
          orphanIds: [],
        });
      },
      inspect: async (entityId) =>
        ok({
          entity: {
            entityId,
            displayName: '阿罗娜',
            status: 'active',
            configVersion: 1,
            fingerprint: 'sha256:abcdef0123456789',
            model: { providerId: 'prov-1', modelId: 'deepseek-flash' },
            persona: { identity: '我是阿罗娜', conduct: '先确认', speechStyle: '嗯' },
          },
        }),
      create: async () => ok({ entityId: 'entity-new' }),
    },
    chat: {
      say: async () => scenario.sayResult(),
      recent: async (entityId) => {
        // 支持按实体返回不同对话：切换伙伴的用例需要「A 有对话、B 慢且为空」。
        if (typeof scenario.recentViewFor === 'function') {
          const view = scenario.recentViewFor(entityId);
          // 若返回 Promise（用例用来卡住某个实体的往返），就等它
          return ok(await view);
        }
        return ok(scenario.recentView);
      },
    },
    desktop: {
      status: async () =>
        ok({
          // 启动期快照默认就绪；需要模拟「内核启动慢」的用例传 initialLifecycle: 'starting'。
          // 只有先 starting 再推 ready 才是真实的首启时序 —— 一上来就 ready 的话
          // 「变成 ready 的那次转换」根本不会发生。
          lifecycle: scenario.initialLifecycle || 'ready',
          canControl: true,
          dataDir: 'D:/tmp',
          kernel: { halted: false, phase: 'running', pid: 1, bootId: 'b1', revision: 1 },
          error: null,
        }),
      restart: async () => ok(null),
      // 收集 `onState` 回调，供测试推送状态快照。
      //
      // 这样测试走的是**真实订阅路径**：app.js 自己在 bootstrap 里注册回调，
      // 测试只是替 preload 把快照递进去。生产代码不需要为测试开任何出口 ——
      // 早先版本在 app.js 挂过 `wisp.onStateForTest = applyState`，那等于给
      // 页面内任意脚本一个伪造「内核已就绪」的入口，已移除。
      onState: (cb) => {
        stateListeners.push(cb);
        return () => {};
      },
    },
    kernel: { halt: async () => ok({}), resume: async () => ok({}) },
    play: {
      plugins: async () => ok({ plugins: [] }),
      presence: async () =>
        ok({ present: false, pluginId: null, label: null, address: null, reportedAt: null }),
      reportPresence: async () => ok({}),
      clearPresence: async () => ok({}),
      status: async (entityId) => ok({ entityId, games: [] }),
      leave: async () => ok({ ok: true }),
    },
  };

  vm.createContext(sandbox);
  vm.runInContext(uiCoreSrc, sandbox, { filename: 'ui-core.js' });
  vm.runInContext(viewCompanionsSrc, sandbox, { filename: 'view-companions.js' });
  vm.runInContext(appSrc, sandbox, { filename: 'app.js' });
  await flushMicrotasks();

  return {
    sandbox,
    byId,
    document,
    entitiesCalls: () => entitiesCallCount,
    control,
    /** 推送一次状态快照（等价于真实 preload 的 desktop:state 通知）。 */
    pushState: (snapshot) => {
      for (const cb of stateListeners) cb(snapshot);
    },
    stateListenerCount: () => stateListeners.length,
  };
}

/** 取 `#chat-turns` 的直接子节点，按 DOM 顺序。 */
function chatTurnNodes(byId) {
  const host = byId.get('chat-turns');
  assert.ok(host, '#chat-turns 节点不存在');
  return host.children;
}

/**
 * 深度查找第一个带某 class 的后代。
 *
 * 气泡是 `wrap > body > bubble` 的孙子节点，不是直接子节点 ——
 * 只扫一层会取到空文本，让「顺序」断言看起来失败但其实是测试写错了。
 */
function findDeep(node, token) {
  for (const child of node.children) {
    if (String(child.className || '').split(/\s+/).includes(token)) return child;
    const hit = findDeep(child, token);
    if (hit) return hit;
  }
  return null;
}

/** 取气泡正文：把 `.chat-turn-bubble` 里的文本节点拼起来。 */
function bubbleText(node) {
  const bubble = findDeep(node, 'chat-turn-bubble');
  if (!bubble) return '';
  // 思考中的气泡只有三个 thinking-dot 空 span，文本应视为空 ——
  // 所有子节点都是 dot 时返回 ''，否则原样取文本。
  const dots = bubble.children.filter((c) =>
    String(c.className || '').includes('thinking-dot'),
  );
  if (dots.length > 0 && dots.length === bubble.children.length) return '';
  return bubble.textContent;
}

/** 每个气泡的角色与文本，供顺序断言使用。 */
function describeTurnNode(node) {
  const classes = String(node.className || '').split(/\s+/).filter(Boolean);
  return {
    isUser: classes.includes('is-user'),
    isAssistant: classes.includes('is-assistant'),
    isPending: classes.includes('is-pending'),
    text: bubbleText(node),
  };
}

await check('渲染层：投影后的正序数据在 DOM 里旧消息在上、新消息在下', async () => {
  // 关键：喂给渲染层的是**投影层真实输出**，不是手搓的正序数组。
  // 这样这条断言同时覆盖「投影层翻序」与「渲染层不二次乱序」两件事。
  const recentView = projectChatTurns(kernelDescPayload(), 'memory.read-recent');
  const { sandbox, byId } = await bootRenderer({
    recentView,
    sayResult: () => ok({ state: 'started', started: true, queued: false }),
    entityListFailsFirst: false,
  });

  await sandbox.__wisp.views.companions.select('entity-a');
  await flushMicrotasks();

  const nodes = chatTurnNodes(byId);
  assert.strictEqual(nodes.length, 6, `应渲染 6 条对话，实际 ${nodes.length}`);

  const described = nodes.map(describeTurnNode);
  assert.deepStrictEqual(
    described.map((d) => d.text),
    ['第一轮提问', '第一轮回复', '第二轮提问', '第二轮回复', '第三轮提问', '第三轮回复'],
    'DOM 顺序必须是最旧在上、最新在下',
  );
  assert.strictEqual(described[0].isUser, true, '首节点应为第一轮的 user');
  assert.strictEqual(described[described.length - 1].isAssistant, true, '末节点应为最新一轮的 assistant');

  // 每个气泡内部 meta 与 bubble 的先后也不该反
  const firstNode = nodes[0];
  assert.ok(findDeep(firstNode, 'chat-turn-meta'), '气泡内应存在 chat-turn-meta');
  assert.ok(findDeep(firstNode, 'chat-turn-bubble'), '气泡内应存在 chat-turn-bubble');
});

await check('渲染层：发送中气泡追加在最末，视口滚到底部最新消息', async () => {
  const recentView = projectChatTurns(kernelDescPayload(), 'memory.read-recent');
  const gate = deferred();
  const { sandbox, byId } = await bootRenderer({
    recentView,
    sayResult: () => gate.promise,
    entityListFailsFirst: false,
  });

  await sandbox.__wisp.views.companions.select('entity-a');
  await flushMicrotasks();

  const form = byId.get('chat-form');
  const input = byId.get('chat-input');
  input.value = '再问一句';

  const event = new sandbox.Event('submit', { cancelable: true });
  form.dispatchEvent(event);
  // sendMessage 在 await 之前就同步把 pending=true 渲染下去了
  await flushMicrotasks();

  const nodes = chatTurnNodes(byId);
  const described = nodes.map(describeTurnNode);
  assert.strictEqual(
    described.length,
    8,
    `6 条历史 + 1 条刚发出的乐观用户气泡 + 1 条思考中气泡 = 8 条，实际 ${described.length}`,
  );
  assert.strictEqual(
    described[described.length - 2].isUser,
    true,
    '思考中气泡之前应立刻出现刚发出的用户气泡',
  );
  assert.strictEqual(
    described[described.length - 2].text,
    '再问一句',
    '刚发出的用户消息必须立刻渲染，不能等到回复回来才出现',
  );
  assert.strictEqual(
    described[described.length - 1].isPending,
    true,
    '「思考中」气泡必须紧跟在最新消息之后（DOM 末位）',
  );

  const host = byId.get('chat-turns');
  assert.strictEqual(
    host.scrollTop,
    host.scrollHeight,
    `视口应滚到底部（scrollTop=${host.scrollTop} / scrollHeight=${host.scrollHeight}），` +
      '否则用户看到的是最旧的消息',
  );

  // 收尾，避免悬挂 promise 影响后续用例
  gate.resolve(ok({ state: 'started', started: true, queued: false }));
  await flushMicrotasks();
});

await check('渲染层：乐观用户消息在回复落盘后无缝去重替换，失败时回滚，切人与连发均不串台', async () => {
  const baseTurns = [
    { turnId: 't1', role: 'user', content: '早安', createdAtMs: 1000 },
    { turnId: 't2', role: 'assistant', content: '早安主人', createdAtMs: 2000 },
  ];
  let currentTurnsA = [...baseTurns];
  const gate1 = deferred();
  let sayCount = 0;

  const { sandbox, byId } = await bootRenderer({
    recentView: { entityId: 'entity-a', turns: currentTurnsA },
    recentViewFor: (entityId) => {
      if (entityId === 'entity-a') return { entityId, turns: currentTurnsA };
      return { entityId, turns: [] };
    },
    sayResult: () => {
      sayCount += 1;
      if (sayCount === 1) return gate1.promise;
      if (sayCount === 2) return ok({ state: 'queued', started: false, queued: true });
      return fail('LLM_TIMEOUT', '上游超时');
    },
    entityListFailsFirst: false,
  });

  await sandbox.__wisp.views.companions.select('entity-a');
  await flushMicrotasks();

  const form = byId.get('chat-form');
  const input = byId.get('chat-input');

  // 1) 发第一条：立刻看到用户气泡 + 思考中
  input.value = '第一句追问';
  form.dispatchEvent(new sandbox.Event('submit', { cancelable: true }));
  await flushMicrotasks();

  let described = chatTurnNodes(byId).map(describeTurnNode);
  assert.deepStrictEqual(
    described.map((d) => (d.isPending ? '<pending>' : d.text)),
    ['早安', '早安主人', '第一句追问', '<pending>'],
    '发第一条后应立刻渲染用户消息并跟上思考中',
  );

  // 2) 回复还没回来时，追发第二条（内核返回 queued: true）：两条乐观气泡按序保留且保持 pending
  input.value = '第二句补充';
  form.dispatchEvent(new sandbox.Event('submit', { cancelable: true }));
  await flushMicrotasks();

  described = chatTurnNodes(byId).map(describeTurnNode);
  assert.deepStrictEqual(
    described.map((d) => (d.isPending ? '<pending>' : d.text)),
    ['早安', '早安主人', '第一句追问', '第二句补充', '<pending>'],
    '连发入队时应按序显示两条乐观用户气泡并保持思考中',
  );

  // 3) 等待期间手动点刷新：内核尚未落盘，乐观气泡不得被刷没
  byId.get('chat-refresh').dispatchEvent(new sandbox.Event('click', {}));
  await flushMicrotasks();
  described = chatTurnNodes(byId).map(describeTurnNode);
  assert.deepStrictEqual(
    described.map((d) => (d.isPending ? '<pending>' : d.text)),
    ['早安', '早安主人', '第一句追问', '第二句补充', '<pending>'],
    '在途期间手动刷新不得清空乐观用户气泡',
  );

  // 4) 切到实体 B 不应串入 A 的乐观气泡；切回实体 A 仍能看到 A 的在途消息与思考中
  await sandbox.__wisp.views.companions.select('entity-b');
  await flushMicrotasks();
  const bText = chatTurnNodes(byId).map((n) => n.textContent).join('|');
  assert.ok(!bText.includes('第一句追问'), '切到实体 B 不得显示 A 的乐观气泡');
  assert.strictEqual(sandbox.__wisp.companionsState.pending, false, '实体 B 没有在途发送时 pending 应为 false');

  await sandbox.__wisp.views.companions.select('entity-a');
  await flushMicrotasks();
  described = chatTurnNodes(byId).map(describeTurnNode);
  assert.deepStrictEqual(
    described.map((d) => (d.isPending ? '<pending>' : d.text)),
    ['早安', '早安主人', '第一句追问', '第二句补充', '<pending>'],
    '切回实体 A 后应继续展示仍在途的乐观消息与思考中',
  );

  // 5) 第一轮完成并落盘：无缝替换为权威记录，不出现重复气泡
  currentTurnsA = [
    ...baseTurns,
    { turnId: 't3', role: 'user', content: '第一句追问', createdAtMs: 3000 },
    { turnId: 't4', role: 'user', content: '第二句补充', createdAtMs: 3100 },
    { turnId: 't5', role: 'assistant', content: '收到啦主人~', createdAtMs: 4000 },
  ];
  gate1.resolve(ok({ state: 'started', started: true, queued: false }));
  await flushMicrotasks();
  await flushMicrotasks();

  described = chatTurnNodes(byId).map(describeTurnNode);
  assert.deepStrictEqual(
    described.map((d) => (d.isPending ? '<pending>' : d.text)),
    ['早安', '早安主人', '第一句追问', '第二句补充', '收到啦主人~'],
    '落盘拉回后乐观气泡应无缝去重替换，思考中应消失',
  );
  assert.strictEqual(sandbox.__wisp.companionsState.pending, false, '完成后 pending 应复位为 false');

  // 6) 发送失败（第 3 次 sayResult 返回失败）：乐观气泡应回滚，并展示错误提示
  input.value = '会失败的消息';
  form.dispatchEvent(new sandbox.Event('submit', { cancelable: true }));
  await flushMicrotasks();
  await flushMicrotasks();

  described = chatTurnNodes(byId).map(describeTurnNode);
  assert.deepStrictEqual(
    described.map((d) => (d.isPending ? '<pending>' : d.text)),
    ['早安', '早安主人', '第一句追问', '第二句补充', '收到啦主人~'],
    '发送失败后乐观气泡应回滚移除',
  );
  assert.ok(
    byId.get('chat-message').textContent.includes('上游超时'),
    `失败时应在 #chat-message 提示错误，实际 ${JSON.stringify(byId.get('chat-message').textContent)}`,
  );
});

await check('渲染层：气泡 meta 的相对时间取自该条消息而非当前时刻', async () => {
  // 三种跨度各挑一条，断言文案与时间戳一一对应。
  // 只断言"有『刚刚/分钟前』字样"是不够的 —— 把所有消息都渲染成当前时刻
  // （wisp.relativeTime(Date.now())）也能通过那种弱断言。实测该变异能骗过旧版断言。
  const now = Date.now();
  const recentView = projectChatTurns(
    {
      entityId: 'entity-a',
      turns: [
        { turnId: 't4', role: 'assistant', content: '明天见', createdAtMs: now - 2 * 86_400_000 },
        { turnId: 't3', role: 'assistant', content: '吃了吗', createdAtMs: now - 3 * 3_600_000 },
        { turnId: 't2', role: 'assistant', content: '在的', createdAtMs: now - 2 * 60_000 },
        { turnId: 't1', role: 'user', content: '在吗', createdAtMs: now - 5_000 },
      ],
    },
    'memory.read-recent',
  );
  const { sandbox, byId } = await bootRenderer({
    recentView,
    sayResult: () => ok({ state: 'started', started: true, queued: false }),
    entityListFailsFirst: false,
  });

  await sandbox.__wisp.views.companions.select('entity-a');
  await flushMicrotasks();

  const nodes = chatTurnNodes(byId);
  assert.strictEqual(nodes.length, 4, '应渲染 4 条对话');

  const metas = nodes.map((node) => {
    const meta = findDeep(node, 'chat-turn-meta');
    assert.ok(meta, '缺少 chat-turn-meta');
    return meta.textContent;
  });

  // 正序：5 秒前 → 2 分钟前 → 3 小时前 → 2 天前
  assert.ok(metas[0].includes('你'), `用户气泡 meta 应含「你」，实际 ${JSON.stringify(metas[0])}`);
  assert.ok(metas[0].includes('刚刚'), `5 秒前应显示「刚刚」，实际 ${JSON.stringify(metas[0])}`);
  assert.ok(
    metas[1].includes('2 分钟前'),
    `2 分钟前应精确显示「2 分钟前」，实际 ${JSON.stringify(metas[1])}`,
  );
  assert.ok(
    metas[2].includes('3 小时前'),
    `3 小时前应精确显示「3 小时前」，实际 ${JSON.stringify(metas[2])}`,
  );
  assert.ok(
    metas[3].includes('2 天前'),
    `2 天前应精确显示「2 天前」，实际 ${JSON.stringify(metas[3])}`,
  );

  // 反向保护：四条文案必须互不相同，否则「全部渲染成当前时刻」也能过
  assert.strictEqual(
    new Set(metas.map((m) => m.replace(/^[^　]*　·　/, ''))).size,
    4,
    `四条气泡的相对时间文案必须各不相同，实际 ${JSON.stringify(metas)}`,
  );
});

await check('渲染层：对话顶栏 #chat-peer-sub 显示当前伙伴绑定的模型', async () => {
  const recentView = projectChatTurns(kernelDescPayload(), 'memory.read-recent');
  const { sandbox, byId } = await bootRenderer({
    recentView,
    sayResult: () => ok({ state: 'started', started: true, queued: false }),
    entityListFailsFirst: false,
  });

  await sandbox.__wisp.views.companions.select('entity-a');
  await flushMicrotasks();

  const sub = byId.get('chat-peer-sub');
  assert.strictEqual(
    sub.textContent,
    'deepseek-flash',
    `顶栏副标题应为模型 ID；摘要视图把模型名放在顶层 entity.modelId，读 entity.model.modelId 会得到空串。实际 ${JSON.stringify(sub.textContent)}`,
  );

  // 左栏同一份数据也要显示，防止只修了顶栏
  const list = byId.get('entity-list');
  assert.ok(
    list.textContent.includes('deepseek-flash'),
    '左栏本该已显示模型名，若这条也挂说明实体列表数据没喂进去',
  );

  // 搜索框同样读的是模型名：列表里显示着 deepseek-flash，搜它却搜不到，
  // 就是同一处字段漂移的第四个出口（`renderList` 的 filter 分支）。
  const filterInput = byId.get('companion-filter');
  filterInput.value = 'deepseek-flash';
  filterInput.dispatchEvent(new sandbox.Event('input', {}));
  // renderList 的 debounce 是 140ms
  await new Promise((r) => setTimeout(r, 220));
  assert.ok(
    byId.get('entity-list').textContent.includes('阿罗娜'),
    `按模型名搜索应仍能命中伙伴，实际 ${JSON.stringify(byId.get('entity-list').textContent.slice(0, 120))}`,
  );

  filterInput.value = '绝对不存在的名字';
  filterInput.dispatchEvent(new sandbox.Event('input', {}));
  await new Promise((r) => setTimeout(r, 220));
  assert.ok(
    byId.get('entity-list').textContent.includes('没有匹配的伙伴'),
    '搜不到时应显示无匹配空态，证明上一条不是因为过滤失效而恒真',
  );
});

await check('渲染层：伙伴列表先失败后成功时清空启动期错误', async () => {
  const recentView = projectChatTurns(kernelDescPayload(), 'memory.read-recent');
  const { sandbox, byId, entitiesCalls, control } = await bootRenderer({
    recentView,
    sayResult: () => ok({ state: 'started', started: true, queued: false }),
    entityListFailsFirst: true,
  });

  // 启动期（内核尚未 ready）那次调用肯定失败过，左栏应给出原因
  assert.ok(entitiesCalls() >= 1, '启动期应至少调用过一次实体列表');
  const message = byId.get('entity-message');
  assert.ok(
    message.textContent.includes('DESKTOP_NOT_READY'),
    `首次失败应把原因写给用户，实际 ${JSON.stringify(message.textContent)}`,
  );
  assert.ok(
    String(message.className || '').includes('is-error'),
    '错误提示应带 is-error 样式',
  );

  // 内核就绪，再拉一次（这次成功）
  control.entityListFails = false;
  await sandbox.__wisp.views.companions.loadEntities();
  await flushMicrotasks();

  assert.strictEqual(
    message.textContent,
    '',
    `内核就绪并成功加载伙伴后必须清掉启动期错误，否则界面上永远挂着一行假报错。实际 ${JSON.stringify(message.textContent)}`,
  );
  assert.ok(
    !String(message.className || '').includes('is-error'),
    '清空后不应残留 is-error 样式',
  );

  // 反向保护：成功后若再失败（例如内核崩了），错误仍要能显示出来 ——
  // 别为了「清错」把这个通道堵死。
  control.entityListFails = true;
  await sandbox.__wisp.views.companions.loadEntities();
  await flushMicrotasks();
  assert.ok(
    message.textContent.includes('DESKTOP_NOT_READY'),
    '后续真实失败仍必须显示，不能因为清过一次错误就再也不报',
  );
});

await check('渲染层：内核 ready 的状态推送会补拉列表并清掉启动期错误', async () => {
  // 这条走**真实生命周期路径**：不是手动调 loadEntities()，而是通过
  // desktop.onState 推送 starting → ready，验证 app.js 会触发补拉。
  // 若只在 loadEntities() 成功时清错，内核启动稍慢的用户仍会永远看到旧报错。
  const recentView = projectChatTurns(kernelDescPayload(), 'memory.read-recent');
  const { byId, control, pushState, stateListenerCount } = await bootRenderer({
    recentView,
    // 真实首启时序：先 starting（此时拉列表会失败），再推 ready
    initialLifecycle: 'starting',
    sayResult: () => ok({ state: 'started', started: true, queued: false }),
    entityListFailsFirst: true,
  });

  const message = byId.get('entity-message');
  assert.ok(
    message.textContent.includes('DESKTOP_NOT_READY'),
    `启动期内核未就绪，左栏应先显示错误，实际 ${JSON.stringify(message.textContent)}`,
  );

  // 内核就绪了：解除失败并把 ready 快照推下去（走 app.js 真实注册的回调）
  control.entityListFails = false;
  assert.ok(
    stateListenerCount() > 0,
    'app.js 应在 bootstrap 里订阅 desktop.onState，否则内核就绪后无法自动恢复',
  );
  pushState({
    lifecycle: 'ready',
    canControl: true,
    dataDir: 'D:/tmp',
    kernel: { halted: false, phase: 'running', pid: 1, bootId: 'b1', revision: 1 },
    error: null,
  });
  await flushMicrotasks();
  await flushMicrotasks();

  assert.strictEqual(
    message.textContent,
    '',
    `收到 ready 推送后应自动补拉并清掉启动期错误，无需用户手动刷新。实际 ${JSON.stringify(message.textContent)}`,
  );
  assert.ok(
    byId.get('entity-list').textContent.includes('阿罗娜'),
    '补拉后左栏应真的出现伙伴',
  );

  // 重复推 ready 不该反复重取（只在状态转换那一次补拉）
  const before = message.textContent;
  pushState({
    lifecycle: 'ready',
    canControl: true,
    dataDir: 'D:/tmp',
    kernel: { halted: false, phase: 'running', pid: 1, bootId: 'b1', revision: 1 },
    error: null,
  });
  await flushMicrotasks();
  assert.strictEqual(message.textContent, before, '持续 ready 的重复快照不应反复触发补拉');
});

await check('渲染层：切换伙伴时不把上一位的对话渲染进新窗口', async () => {
  // 关键：必须观察**加载进行中**的那段窗口。
  // `selectEntity()` 里 `renderTurns()` 在 `loadTurns()` 之前执行，
  // 若不清空 turns，A 的气泡会带着 B 的名字显示出来。
  // 直接 await 整个 select 会跳过这段窗口（那时 B 的数据已就位，看不出问题），
  // 所以这里把 B 的对话请求**卡住**，模拟慢往返。
  const recentView = projectChatTurns(kernelDescPayload(), 'memory.read-recent');
  const gateB = deferred();
  const { sandbox, byId } = await bootRenderer({
    recentView,
    recentViewFor: (entityId) => {
      // A 立即返回有内容；B 挂起，由测试决定何时完成 —— 用来暴露
      // 「切人的瞬间 state.turns 还装着上一位数据」这段窗口。
      if (entityId === 'entity-b') return gateB.promise.then(() => ({ entityId, turns: [] }));
      return projectChatTurns(kernelDescPayload(), 'memory.read-recent');
    },
    sayResult: () => ok({ state: 'started', started: true, queued: false }),
    entityListFailsFirst: false,
  });

  await sandbox.__wisp.views.companions.select('entity-a');
  await flushMicrotasks();
  assert.ok(chatTurnNodes(byId).length > 0, '先选中 entity-a 并渲染出对话');

  const pendingSelect = sandbox.__wisp.views.companions.select('entity-b');
  // 此刻 selectEntity 已同步执行到 renderTurns()，但 B 的 loadTurns 尚未返回
  const duringNodes = chatTurnNodes(byId);
  const duringText = duringNodes.map((n) => n.textContent).join('|');
  assert.ok(
    !duringText.includes('第一轮提问'),
    `切换瞬间（B 的数据还没回来）不得残留上一位伙伴的对话，实际渲染了 ${JSON.stringify(duringText.slice(0, 160))}`,
  );

  gateB.resolve();
  await pendingSelect;
  await flushMicrotasks();

  const afterText = chatTurnNodes(byId).map((n) => n.textContent).join('|');
  assert.ok(
    !afterText.includes('第一轮提问'),
    `切换完成后同样不得出现上一位的对话，实际 ${JSON.stringify(afterText.slice(0, 160))}`,
  );
  assert.ok(
    afterText.includes('还没有对话') || afterText.includes('说第一句话'),
    `无对话的伙伴应显示空态，实际 ${JSON.stringify(afterText.slice(0, 160))}`,
  );
});

// ============ 3. ui-core：错误码去重 ============

await check('formatError 不对同一错误码重复拼接括号后缀', async () => {
  const { sandbox } = await bootRenderer({
    recentView: { entityId: 'entity-a', turns: [] },
    sayResult: () => ok({}),
    entityListFailsFirst: false,
  });
  const wisp = sandbox.__wisp;

  // 路径一：unwrap 抛出的 Error 已被 formatError 加过（CODE），上层再 formatError 一次。
  // 这是实机 screenshot 里 `内核尚未就绪（DESKTOP_NOT_READY）（DESKTOP_NOT_READY）` 的来源。
  let caught = null;
  try {
    wisp.unwrap(fail('DESKTOP_NOT_READY', '内核尚未就绪'));
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, 'unwrap 失败时应该抛错');
  assert.strictEqual(caught.code, 'DESKTOP_NOT_READY', 'unwrap 应把 code 带上');

  const once = wisp.formatError(caught);
  assert.strictEqual(
    once,
    '内核尚未就绪（DESKTOP_NOT_READY）',
    `二次格式化不应重复追加错误码，实际 ${JSON.stringify(once)}`,
  );
  assert.strictEqual(
    (once.match(/DESKTOP_NOT_READY/g) || []).length,
    1,
    `错误码只应出现一次，实际 ${JSON.stringify(once)}`,
  );

  // 再次套一层也不能继续叠加
  const twice = wisp.formatError(new Error(once));
  assert.strictEqual(
    (twice.match(/DESKTOP_NOT_READY/g) || []).length,
    1,
    `反复格式化也必须收敛到一次，实际 ${JSON.stringify(twice)}`,
  );

  // 错误码只在**结尾**才算「已加过」。若正文中间恰好出现同样的字串，
  // 那不算已加——用 includes 会把真正的错误码吞掉（席B 实测该变异能骗过旧断言）。
  const midMessage = wisp.formatError({
    code: 'E_MID',
    message: '规则（E_MID）并未命中本条错误',
  });
  assert.strictEqual(
    midMessage,
    '规则（E_MID）并未命中本条错误（E_MID）',
    `中间出现的同字串不算已加后缀，错误码仍须补在结尾，实际 ${JSON.stringify(midMessage)}`,
  );

  // 正常错误仍要带码，别为了去重把码吞了
  assert.strictEqual(
    wisp.formatError({ code: 'SOME_CODE', message: '出错了' }),
    '出错了（SOME_CODE）',
    '去重逻辑不得影响首次追加',
  );
  assert.strictEqual(wisp.formatError('纯文本错误'), '纯文本错误', '字符串原样返回');
  assert.strictEqual(wisp.formatError(null), '未知错误', '空值给出兜底文案');

  // ---- 边界：code / message 的类型不是字符串 ----
  // 内核错误码理论上可能被上游污染，不能让 formatError 抛 TypeError
  // （它本身是错误处理路径，抛在这里等于把原始错误也吞了）。
  assert.strictEqual(
    wisp.formatError({ code: '', message: '没有错误码' }),
    '没有错误码',
    'code 为空串时不应拼出空括号',
  );
  assert.strictEqual(
    wisp.formatError({ code: 123, message: '数字错误码' }),
    '数字错误码（123）',
    'code 为数字时应正常转成字符串拼接',
  );
  assert.strictEqual(
    wisp.formatError({ code: 'E_X', message: 456 }),
    '456（E_X）',
    'message 为数字时应正常转成字符串',
  );
  assert.strictEqual(
    wisp.formatError({}),
    '操作失败',
    '既无 message 又无 code 时给出兜底文案',
  );
  assert.strictEqual(
    wisp.formatError(undefined),
    '未知错误',
    'undefined 走兜底',
  );
});

// ============ 汇总 ============

console.log('');
if (failures > 0) {
  console.log(failures + ' / ' + checks + ' 项失败');
  process.exit(1);
}
console.log(checks + ' 项通过');
