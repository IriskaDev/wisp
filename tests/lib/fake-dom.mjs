/**
 * 供渲染层测试复用的隔离 DOM 与 vm 沙箱。
 *
 * 为什么抽成公共模块：desktop-plugins-view.mjs 与 desktop-play-entity-config-ui.mjs
 * 都要在 Node 里跑真实的 dist/desktop/renderer/*。复制两份 DOM 垫片，
 * 迟早会一边改了另一边忘 —— 那时两个套件对同一段渲染代码给出不同结论。
 */

/** 构造隔离 DOM 供真实 renderer 脚本在 Node vm 中执行。 */
export function makeFakeDom(ids) {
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

  /**
   * 匹配一个**单段**选择器。
   *
   * 支持三种形态组合：`tag`、`.class`、`[attr]` / `[attr=value]`，
   * 例如 `input[type="checkbox"]`、`.checkbox-group input` 的后半段。
   *
   * 为什么不实现完整选择器引擎：这是个测试垫片，够用即可；
   * 但「够用」的边界必须写清 —— 之前只支持纯 tag / 纯 class / 纯属性，
   * 于是 `querySelectorAll('input[type="checkbox"]')` 静默返回空数组，
   * 断言就变成「测不到但看起来通过了」。
   */
  function matchesSimple(node, selector) {
    let rest = selector.trim();
    if (rest === '') return false;

    // tag 部分（可能不存在，如以 . 或 [ 开头）
    const tagMatch = /^[a-zA-Z][a-zA-Z0-9]*/.exec(rest);
    if (tagMatch !== null) {
      if (node.tagName !== tagMatch[0].toUpperCase()) return false;
      rest = rest.slice(tagMatch[0].length);
    }

    // 逐段消费 .class 与 [attr...]
    while (rest.length > 0) {
      if (rest.startsWith('.')) {
        const m = /^\.([A-Za-z0-9_-]+)/.exec(rest);
        if (m === null) return false;
        if (!node.classList.contains(m[1])) return false;
        rest = rest.slice(m[0].length);
        continue;
      }
      if (rest.startsWith('[')) {
        const end = rest.indexOf(']');
        if (end < 0) return false;
        const inner = rest.slice(1, end);
        const eqIdx = inner.indexOf('=');
        if (eqIdx < 0) {
          if (!node.attributes.has(inner.trim())) return false;
        } else {
          const attr = inner.slice(0, eqIdx).trim();
          const expected = inner
            .slice(eqIdx + 1)
            .trim()
            .replace(/^["']|["']$/g, '');
          if (node.getAttribute(attr) !== expected) return false;
        }
        rest = rest.slice(end + 1);
        continue;
      }
      // 遇到不认识的部分（伪类、组合符等）：判不匹配，而不是「宽松放过」。
      // 静默放过会让断言假绿。
      return false;
    }
    return true;
  }

  class FakeNode {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this.id = '';
      this.className = '';
      this.title = '';
      this.value = '';
      this.checked = false;
      this.disabled = false;
      this.type = '';
      this.placeholder = '';
      this.parentNode = null;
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
      const val = String(v);
      this.attributes.set(k, val);
      if (k === 'id') {
        this.id = val;
        byId.set(this.id, this);
      } else if (k === 'value') {
        this.value = val;
      } else if (k === 'type') {
        this.type = val;
      } else if (k === 'placeholder') {
        this.placeholder = val;
      }
    }
    getAttribute(k) {
      return this.attributes.has(k) ? this.attributes.get(k) : null;
    }
    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      if (this.tagName === 'SELECT' && child.tagName === 'OPTION' && this.value === '') {
        this.value = child.value;
      }
      return child;
    }
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) {
        this.children.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    }
    contains(target) {
      if (target === this) return true;
      for (const c of this.children) {
        if (c.contains(target)) return true;
      }
      return false;
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    dispatchEvent(event) {
      const list = this.listeners.get(event.type) ?? [];
      for (const fn of [...list]) {
        fn.call(this, event);
      }
    }
    click() {
      if (this.disabled) return;
      this.dispatchEvent({ type: 'click', target: this, preventDefault() {}, stopPropagation() {} });
    }
    querySelectorAll(selector) {
      const out = [];
      const walk = (node) => {
        for (const child of node.children) {
          if (matchesSimple(child, selector)) out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out;
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] ?? null;
    }
    serializeTree() {
      const attrs = [...this.attributes.entries()]
        .map(([k, v]) => `${k}="${v}"`)
        .join(' ');
      const inner = this.children.length > 0
        ? this.children.map((c) => c.serializeTree()).join('')
        : this._text;
      return `<${this.tagName.toLowerCase()}${attrs ? ' ' + attrs : ''} value="${this.value}">${inner}</${this.tagName.toLowerCase()}>`;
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

export function flushMicrotasks() {
  return new Promise((resolve) => setTimeout(resolve, 25));
}

export function makeSandbox(document, wispBridge) {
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
  sandbox.wisp = wispBridge;
  return sandbox;
}
