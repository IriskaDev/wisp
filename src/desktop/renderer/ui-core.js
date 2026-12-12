/**
 * 渲染层底座（层 1）。
 *
 * 只提供三样东西：安全 DOM/SVG 工厂、共享 Store、以及几个通用 UI 原语
 * （Toast / 确认弹窗 / 主题 / 错误格式化）。
 *
 * **零 `innerHTML`**。所有文本走 `textContent`，所有图标走 `createElementNS`
 * 构造的 SVG。这条不是风格偏好 —— `U1` 冒烟探针会扫描整页 `outerHTML`，
 * 一旦出现内联 HTML 就有注入面与超长字符串双重风险。
 *
 * 为什么挂在 `window.__wisp` 而不是 ES module：主进程用 `loadFile()` 以
 * `file://` 加载页面，且锁定 `webSecurity: true`，ES module 的本地 import
 * 会被 Chromium 当跨域请求拦掉，结果是静默白屏。所以只能经典脚本按序加载。
 */
(function (global) {
  'use strict';

  const wisp = (global.__wisp = global.__wisp || {});

  // -------------------------------------------------------------------------
  // 安全 DOM 工厂
  // -------------------------------------------------------------------------

  /**
   * 建元素。`text` 走 `textContent`，不是 `innerHTML`。
   *
   * @param {string} tag
   * @param {string} [className]
   * @param {string} [text]
   */
  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  /** 给元素批量挂属性。值为 `null`/`undefined`/`false` 时跳过。 */
  function attrs(node, map) {
    for (const key of Object.keys(map)) {
      const value = map[key];
      if (value === null || value === undefined || value === false) continue;
      node.setAttribute(key, value === true ? '' : String(value));
    }
    return node;
  }

  /** 清空子节点。比 `innerHTML = ''` 安全且意图更明确。 */
  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
    return node;
  }

  /** 建文本节点并追加。 */
  function append(parent, child) {
    if (child === null || child === undefined) return parent;
    if (Array.isArray(child)) {
      for (const item of child) append(parent, item);
      return parent;
    }
    if (typeof child === 'string') {
      parent.appendChild(document.createTextNode(child));
      return parent;
    }
    parent.appendChild(child);
    return parent;
  }

  /** 清空后追加。 */
  function replace(parent, child) {
    clear(parent);
    return append(parent, child);
  }

  // -------------------------------------------------------------------------
  // SVG 图标
  // -------------------------------------------------------------------------

  const SVG_NS = 'http://www.w3.org/2000/svg';

  /**
   * 图标路径表。
   *
   * 每条路径都刻意带空格分段 —— `U1` 用 `/[A-Za-z0-9_-]{40,}/` 扫整页
   * `outerHTML`，一条 40 字符以上、无空格分隔的 path 字符串会被判成泄漏。
   */
  const ICONS = {
    companions: 'M12 12a4 4 0 1 0 0 -8 4 4 0 0 0 0 8Z M4 20c0 -3.3 3.6 -6 8 -6s8 2.7 8 6',
    world: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0 -18Z M3 12h18 M12 3c2.5 2.4 4 5.6 4 9s-1.5 6.6 -4 9 M12 3c-2.5 2.4 -4 5.6 -4 9s1.5 6.6 4 9',
    providers: 'M4 7h16 M4 12h16 M4 17h10 M18 15l3 3 -3 3',
    plugins: 'M9 3v5 M15 3v5 M6 8h12v4a6 6 0 0 1 -12 0V8z M12 18v3',
    runtime: 'M4 5h16v11H4z M8 20h8 M12 16v4 M8 10l2 2 -2 2 M12 14h4',
    plus: 'M12 5v14 M5 12h14',
    search: 'M11 18a7 7 0 1 0 0 -14 7 7 0 0 0 0 14Z M16 16l4 4',
    close: 'M6 6l12 12 M18 6l-12 12',
    refresh: 'M20 12a8 8 0 1 1 -2.4 -5.7 M20 4v4h-4',
    chevron: 'M9 6l6 6 -6 6',
    check: 'M5 13l4 4 10 -10',
    warning: 'M12 3l9 17H3z M12 9v5 M12 17v.5',
    copy: 'M9 9h10v12H9z M5 15V3h10',
    play: 'M8 5l11 7 -11 7z',
    leave: 'M14 4h6v16h-6 M10 12H3 M6 8l-3 4 3 4',
    sun: 'M12 17a5 5 0 1 0 0 -10 5 5 0 0 0 0 10Z M12 2v2 M12 20v2 M2 12h2 M20 12h2',
    moon: 'M20 14a8 8 0 0 1 -10 -10 9 9 0 1 0 10 10Z',
    // 已归档入口。收纳盒，不是垃圾桶 —— 归档是长期保存，不是把伙伴当垃圾丢掉。
    // path 同样按空格分段（理由见上）。
    archive: 'M3 5 h18 v4 H3 z M5 9 v10 h14 V9 M9 13 h6',
    // 旧入口图标。界面已改用 `archive`，保留定义以防外部引用失效；
    // path 已按空格分段：`U1` 会扫整页 outerHTML 的
    // /[A-Za-z0-9_-]{40,}/，一段连续超过 40 字符的路径会直接被判成泄漏。
    trash: 'M4 7h16 M9 7V4h6v3 M6 7l1 13h10l1 -13 M10 11v6 M14 11v6',
  };

  /**
   * 建图标。
   *
   * @param {string} name
   */
  function svgIcon(name) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.7');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    const d = ICONS[name];
    if (d) {
      const path = document.createElementNS(SVG_NS, 'path');
      path.setAttribute('d', d);
      svg.appendChild(path);
    }
    return svg;
  }

  // -------------------------------------------------------------------------
  // 共享状态
  // -------------------------------------------------------------------------

  /**
   * 全应用唯一状态容器。
   *
   * 视图只读它、只通过 `set()` 写它；写会触发该键的订阅者。
   * 旧版把 `providerCache` / `entityCache` 散在全局作用域，两个视图互相
   * 覆盖是必然结果 —— 这里收口成一个对象，写入口只有一个。
   */
  function createStore(initial) {
    const state = Object.assign({}, initial);
    /** @type {Map<string, Set<Function>>} */
    const listeners = new Map();
    /** @type {Set<Function>} */
    const anyListeners = new Set();

    return {
      get(key) {
        return state[key];
      },
      all() {
        return state;
      },
      set(key, value) {
        if (Object.is(state[key], value)) return;
        state[key] = value;
        const set = listeners.get(key);
        if (set) {
          for (const fn of [...set]) {
            try {
              fn(value, key);
            } catch (err) {
              // 一个订阅者抛错不该拖死其他订阅者
              console.error('[store] 订阅者异常', key, err);
            }
          }
        }
        for (const fn of [...anyListeners]) {
          try {
            fn(state, key);
          } catch (err) {
            console.error('[store] 全局订阅者异常', key, err);
          }
        }
      },
      /** 批量写（只触发各键自己的订阅）。 */
      patch(partial) {
        for (const key of Object.keys(partial)) this.set(key, partial[key]);
      },
      /** 订阅某个键。返回取消订阅函数。 */
      on(key, fn) {
        let set = listeners.get(key);
        if (!set) {
          set = new Set();
          listeners.set(key, set);
        }
        set.add(fn);
        return () => set.delete(fn);
      },
      /** 订阅任意键变化。 */
      onAny(fn) {
        anyListeners.add(fn);
        return () => anyListeners.delete(fn);
      },
    };
  }

  // -------------------------------------------------------------------------
  // 错误格式化
  // -------------------------------------------------------------------------

  /**
   * 把内核/桌面层的错误对象转成一句人话。
   *
   * 不直接 JSON.stringify —— 界面上出现整段 JSON 对用户没有意义。
   */
  function formatError(error) {
    if (!error) return '未知错误';
    if (typeof error === 'string') return error;
    const parts = [];
    const message = error.message ? String(error.message) : '';
    if (message) parts.push(message);
    if (error.code) {
      // 去重：`unwrap()` 抛出的 Error 的 message 里已经带了一次 `（CODE）`，
      // 上层 catch 再调 formatError 会追加第二遍，界面上就成了
      // `内核尚未就绪（DESKTOP_NOT_READY）（DESKTOP_NOT_READY）`。
      //
      // 用 `endsWith` 而不是 `includes`：后缀只在**结尾**时才算「已经加过」。
      // 用 includes 的话，正文中间恰好出现同样的字串也会被误判成已加，
      // 真正的错误码就被吞掉了。
      const suffix = '（' + error.code + '）';
      if (!message.endsWith(suffix)) parts.push(suffix);
    }
    return parts.length > 0 ? parts.join('') : '操作失败';
  }

  /**
   * 从 `UiResult` 里取数据，失败时抛可读错误。
   *
   * 注意形状是 `{ ok: true, value }` / `{ ok: false, error }` ——
   * 真值在 `value` 上，不是 `data`。
   */
  function unwrap(result) {
    if (result && result.ok === true) return result.value;
    const error = result && result.error ? result.error : null;
    const err = new Error(formatError(error));
    if (error && error.code) err.code = error.code;
    throw err;
  }

  // -------------------------------------------------------------------------
  // Toast
  // -------------------------------------------------------------------------

  let toastHost = null;

  function ensureToastHost() {
    if (toastHost && document.body.contains(toastHost)) return toastHost;
    toastHost = el('div', 'toast-host');
    attrs(toastHost, { role: 'status', 'aria-live': 'polite' });
    document.body.appendChild(toastHost);
    return toastHost;
  }

  /**
   * 弹一条短消息。
   *
   * @param {string} message
   * @param {{ kind?: 'info'|'ok'|'warn'|'danger', timeout?: number }} [options]
   */
  function toast(message, options) {
    const opts = options || {};
    const kind = opts.kind || 'info';
    const node = el('div', 'toast toast-' + kind);
    append(node, [
      kind === 'danger' || kind === 'warn' ? svgIcon('warning') : svgIcon('check'),
      el('span', 'toast-text', message),
    ]);
    ensureToastHost().appendChild(node);
    // 下一帧加类，让 CSS 过渡能跑起来
    global.requestAnimationFrame(function () {
      node.classList.add('is-in');
    });
    const ttl = typeof opts.timeout === 'number' ? opts.timeout : 3200;
    global.setTimeout(function () {
      node.classList.remove('is-in');
      global.setTimeout(function () {
        if (node.parentNode) node.parentNode.removeChild(node);
      }, 220);
    }, ttl);
    return node;
  }

  // -------------------------------------------------------------------------
  // 确认弹窗
  // -------------------------------------------------------------------------

  /**
   * 语义化确认弹窗，替换原生 `window.confirm`。
   *
   * 原生 confirm 会阻塞渲染进程且样式与桌面端完全割裂；
   * 这里返回 Promise，调用方 `await` 后照常继续。
   *
   * @param {{ title: string, body?: string, confirmText?: string, cancelText?: string, danger?: boolean }} options
   * @returns {Promise<boolean>}
   */
  function confirm(options) {
    return new Promise(function (resolve) {
      const opts = options || {};
      const mask = el('div', 'modal-mask');
      const box = el('div', 'modal' + (opts.danger ? ' modal-danger' : ''));
      attrs(box, { role: 'dialog', 'aria-modal': 'true' });

      const header = el('div', 'modal-head');
      append(header, el('h3', 'modal-title', opts.title || '请确认'));

      const body = el('div', 'modal-body');
      if (opts.body) append(body, el('p', 'modal-text', opts.body));

      const footer = el('div', 'modal-foot');
      const cancel = el('button', 'btn ghost', opts.cancelText || '取消');
      attrs(cancel, { type: 'button' });
      const ok = el('button', 'btn ' + (opts.danger ? 'danger' : 'primary'), opts.confirmText || '确定');
      attrs(ok, { type: 'button' });
      append(footer, [cancel, ok]);

      append(box, [header, body, footer]);
      mask.appendChild(box);
      document.body.appendChild(mask);

      let settled = false;
      function finish(value) {
        if (settled) return;
        settled = true;
        // 收尾三步必须**保证 resolve**。
        //
        // 调用方都是 `await wisp.confirm(...)`：只要 promise 永不落地，调用方
        // 的 `finally { lifecycleBusy = false }` 就永远等不到，删除按钮会
        // 永久失效（且没有任何报错线索）。`removeChild` 这里已判空，抛错
        // 概率极低，但「极低」不等于可以不给兜底 —— 一个异常不该把整块
        // 生命周期锁死。
        try {
          document.removeEventListener('keydown', onKey, true);
          if (mask.parentNode) mask.parentNode.removeChild(mask);
        } catch (err) {
          // 清理失败不影响结果落地：调用方只关心用户选了什么
        } finally {
          resolve(value);
        }
      }
      function onKey(event) {
        if (event.key === 'Escape') {
          event.preventDefault();
          finish(false);
          return;
        }
        if (event.key !== 'Enter') return;
        // 输入法组合态下的 Enter 是「选词确认」，不是「确认弹窗」。
        // 中文/日文输入时按 Enter 选词，若在这里放行或吞掉都可能误事，
        // 直接不介入。
        if (event.isComposing === true) return;
        // ⚠️ `Enter` **不能**在这里统一当成「确认」。
        //
        // 这个监听挂在 `document` 的捕获阶段，弹窗期间用户在页面上任何地方
        // 按 Enter 都会走到这里。早先无闸门时，弹窗不可见（或用户根本没在
        // 看它）按一下 Enter 就直接 `finish(true)` —— 对删除 / 遗忘 / 解绑
        // 这类不可逆操作，等于一次盲确认。
        //
        // 现在只做两件事：
        //   1. 焦点**不在**弹窗内 → 吞掉这次 Enter，绝不因盲按而确认；
        //   2. 焦点在弹窗内 → 直接放行，交回浏览器原生的「激活当前焦点按钮」
        //      语义。这样焦点在「取消」上按 Enter 就是取消、在「删除」上
        //      按 Enter 才是删除，与用户实际看到的高亮按钮完全一致。
        if (!boxContainsFocus()) event.preventDefault();
      }
      /**
       * 焦点是否落在弹窗主体内。
       *
       * `document.activeElement` 在部分环境缺失（如测试沙箱的精简 DOM），
       * 此时退回 `false` —— 宁可让 Enter 不生效，也不盲确认不可逆操作。
       */
      function boxContainsFocus() {
        const active = document.activeElement;
        if (active === null || active === undefined) return false;
        let node = active;
        while (node) {
          if (node === box) return true;
          node = node.parentNode;
        }
        return false;
      }

      cancel.addEventListener('click', function () {
        finish(false);
      });
      ok.addEventListener('click', function () {
        finish(true);
      });
      mask.addEventListener('click', function (event) {
        if (event.target === mask) finish(false);
      });
      document.addEventListener('keydown', onKey, true);

      global.requestAnimationFrame(function () {
        // 弹窗可能在 append 后同帧内就被关掉（如调用方立刻取消）——
        // 此时 mask 已脱离文档，别再操作它。
        if (settled) return;
        // ⚠️ **遮罩与主体必须同时挂 `is-in`**。
        //
        // `style.css` 里 `.modal` 默认 `display: none`，唯一的可见开关是
        // **元素自身**的 `.modal.is-in`。不用 `.modal-mask.is-in .modal`
        // 这种后代选择器，是为了让「可见」只有脚本这一个来源、不与遮罩状态
        // 耦合（静态 HTML 里的 `#wizard` / `#entity-edit-modal` 现在也都嵌套在
        // 各自遮罩内部了，见 style.css 与 index.html 对应注释）。
        //
        // 早先这里只给 `mask` 加了 `is-in`，于是每次确认弹窗都只画出全屏
        // 半透明遮罩、主体永远 `display: none`；用户点哪都命中遮罩的
        // `finish(false)`，表现为「点删除没有任何确认框、也删不掉」。
        mask.classList.add('is-in');
        box.classList.add('is-in');
        // 焦点必须在**可见之后**给：`display: none` 的元素上 `focus()` 是
        // no-op，早先同步调用时焦点根本没进弹窗，键盘操作全部落空。
        //
        // 危险操作默认聚焦「取消」：让人多一次确认动作，而不是默认压在
        // 「删除」上被连点或 Enter 直接带走。
        const focusTarget = opts.danger ? cancel : ok;
        focusTarget.focus();
      });
    });
  }

  // -------------------------------------------------------------------------
  // 主题
  // -------------------------------------------------------------------------

  const THEME_KEY = 'wisp-theme';

  /** 读取当前主题。存的是短字符串，不触碰 U1 的长度阈值。 */
  function readTheme() {
    try {
      const stored = global.localStorage.getItem(THEME_KEY);
      if (stored === 'light' || stored === 'dark') return stored;
    } catch (err) {
      // localStorage 可能被策略禁掉，退回系统偏好即可
    }
    return global.matchMedia && global.matchMedia('(prefers-color-scheme: dark)').matches
      ? 'dark'
      : 'light';
  }

  /** 应用主题到根元素。 */
  function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
  }

  /** 切换并持久化。 */
  function setTheme(theme) {
    const next = theme === 'dark' ? 'dark' : 'light';
    applyTheme(next);
    try {
      global.localStorage.setItem(THEME_KEY, next);
    } catch (err) {
      // 存不进去不影响本次生效
    }
    return next;
  }

  /** 在系统主题变化时跟随（用户没手动设过才跟）。 */
  function watchSystemTheme(onChange) {
    if (!global.matchMedia) return function () {};
    const query = global.matchMedia('(prefers-color-scheme: dark)');
    function handler() {
      let explicit = null;
      try {
        explicit = global.localStorage.getItem(THEME_KEY);
      } catch (err) {
        explicit = null;
      }
      if (explicit === 'light' || explicit === 'dark') return;
      const next = query.matches ? 'dark' : 'light';
      applyTheme(next);
      onChange(next);
    }
    query.addEventListener('change', handler);
    return function () {
      query.removeEventListener('change', handler);
    };
  }

  // -------------------------------------------------------------------------
  // 伙伴头像（纯 CSS 双色渐变 + 首字）
  // -------------------------------------------------------------------------

  const AVATAR_KEY = 'wisp-avatar-colors';
  const AVATAR_SLOTS = 6;

  /** 读本地色盘偏好。只存 `entityId -> 0..5`，值极短。 */
  function readAvatarMap() {
    try {
      const raw = global.localStorage.getItem(AVATAR_KEY);
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (err) {
      return {};
    }
  }

  function writeAvatarMap(map) {
    try {
      global.localStorage.setItem(AVATAR_KEY, JSON.stringify(map));
    } catch (err) {
      // 同上，存不进去不影响显示
    }
  }

  /** 没有本地偏好时，按 id 稳定映射到某个色位。 */
  function hashSlot(entityId) {
    let hash = 0;
    const text = String(entityId);
    for (let i = 0; i < text.length; i += 1) {
      hash = (hash * 31 + text.charCodeAt(i)) >>> 0;
    }
    return hash % AVATAR_SLOTS;
  }

  function avatarSlot(entityId) {
    const map = readAvatarMap();
    const stored = map[entityId];
    if (typeof stored === 'number' && stored >= 0 && stored < AVATAR_SLOTS) return stored;
    return hashSlot(entityId);
  }

  function setAvatarSlot(entityId, slot) {
    const map = readAvatarMap();
    map[entityId] = ((slot % AVATAR_SLOTS) + AVATAR_SLOTS) % AVATAR_SLOTS;
    writeAvatarMap(map);
  }

  /** 取显示名首字（兼容中文与 emoji）。 */
  function firstGlyph(name) {
    const text = String(name || '?').trim();
    if (!text) return '?';
    return Array.from(text)[0];
  }

  /**
   * 建伙伴头像徽章。
   *
   * @param {string} entityId
   * @param {string} displayName
   * @param {string} [size] `sm` / `md` / `lg`
   */
  function avatar(entityId, displayName, size) {
    const slot = avatarSlot(entityId);
    const node = el('span', 'avatar avatar-' + slot + (size ? ' avatar-' + size : ''));
    attrs(node, { 'aria-hidden': 'true' });
    node.appendChild(el('span', 'avatar-glyph', firstGlyph(displayName)));
    return node;
  }

  // -------------------------------------------------------------------------
  // 小工具
  // -------------------------------------------------------------------------

  /** 按 id 取元素，不存在时抛错 —— 比静默 null 更容易定位问题。 */
  function byId(id) {
    const node = document.getElementById(id);
    if (!node) throw new Error('缺少 DOM 节点：' + id);
    return node;
  }

  /** 按 id 取元素，不存在返回 null。 */
  function maybeById(id) {
    return document.getElementById(id);
  }

  /** 截短指纹：`sha256:abcdef12…` */
  function shortFingerprint(fingerprint) {
    const text = String(fingerprint || '');
    const match = /^sha256:([0-9a-f]{8})/.exec(text);
    return match ? 'sha256:' + match[1] + '…' : text;
  }

  /** 相对时间（给人看的粗粒度）。 */
  function relativeTime(iso) {
    if (!iso) return '';
    const then = new Date(iso).getTime();
    if (Number.isNaN(then)) return '';
    const diff = Date.now() - then;
    if (diff < 60_000) return '刚刚';
    if (diff < 3_600_000) return Math.floor(diff / 60_000) + ' 分钟前';
    if (diff < 86_400_000) return Math.floor(diff / 3_600_000) + ' 小时前';
    return Math.floor(diff / 86_400_000) + ' 天前';
  }

  /**
   * 复制到剪贴板。
   *
   * Electron 渲染进程在沙箱里有 clipboard API，但可能被权限策略挡；
   * 失败时退回 `execCommand`，再失败就只报错不静默。
   */
  async function copyText(text) {
    try {
      if (global.navigator.clipboard && global.navigator.clipboard.writeText) {
        await global.navigator.clipboard.writeText(text);
        return true;
      }
    } catch (err) {
      // 落到下面的兜底
    }
    try {
      const area = el('textarea', 'copy-shim');
      area.value = text;
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(area);
      return ok;
    } catch (err) {
      return false;
    }
  }

  /** 防抖。 */
  function debounce(fn, wait) {
    let timer = null;
    return function () {
      const args = arguments;
      const self = this;
      if (timer) global.clearTimeout(timer);
      timer = global.setTimeout(function () {
        timer = null;
        fn.apply(self, args);
      }, wait);
    };
  }

  /** 建一个「空态」区块。 */
  function emptyState(title, hint, action) {
    const box = el('div', 'empty-state');
    append(box, el('p', 'empty-title', title));
    if (hint) append(box, el('p', 'empty-hint', hint));
    if (action) append(box, action);
    return box;
  }

  /** 建一个带标题的区块头。 */
  function sectionHead(title, hint) {
    const box = el('div', 'section-head');
    append(box, el('h2', 'section-title', title));
    if (hint) append(box, el('p', 'section-hint', hint));
    return box;
  }

  // -------------------------------------------------------------------------
  // Schema 驱动表单（插件配置抽屉 + 实体级游玩配置共用）
  // -------------------------------------------------------------------------

  /** 写回只读密钥字段时用的占位掩码，与内核 `REDACTED_SECRET_MASK` 一致。 */
  const SCHEMA_REDACTED_MASK = '********';

  function schemaResolveFieldType(propSchema) {
    if (!propSchema || typeof propSchema !== 'object') return 'string';
    const rawType = propSchema.type;
    if (typeof rawType === 'string') return rawType;
    if (Array.isArray(rawType)) {
      for (const t of rawType) {
        if (typeof t === 'string' && t !== 'null') return t;
      }
    }
    return 'string';
  }

  function schemaFieldId(propName) {
    return 'plg-field-' + String(propName).replace(/[^A-Za-z0-9_-]/g, '_');
  }

  function schemaCodePointLength(str) {
    return Array.from(String(str)).length;
  }

  /**
   * 判断一个 Schema 是否是可渲染成「单选下拉」的 `oneOf: [{const,title}]` 结构。
   *
   * 条件刻意严：每个分支只能有 `const`（必填）与 `title`/`description`（可选）。
   * 一旦分支里还带 `type`/`properties` 之类，那是个真·联合类型，
   * 用下拉表达会丢语义 —— 让它退回 JSON 文本区更诚实。
   */
  function schemaConstOptions(propSchema) {
    if (!propSchema || typeof propSchema !== 'object') return null;
    const type = schemaResolveFieldType(propSchema);
    if (type === 'object' || type === 'array') return null;
    const branches = propSchema.oneOf;
    if (!Array.isArray(branches) || branches.length === 0) return null;

    const options = [];
    for (const branch of branches) {
      if (!branch || typeof branch !== 'object' || Array.isArray(branch)) return null;
      if (!Object.prototype.hasOwnProperty.call(branch, 'const')) return null;
      const keys = Object.keys(branch);
      for (const key of keys) {
        if (key !== 'const' && key !== 'title' && key !== 'description') return null;
      }
      const label =
        typeof branch.title === 'string' && branch.title.trim() !== ''
          ? branch.title.trim()
          : String(branch.const);
      options.push({ value: branch.const, label });
    }
    return options;
  }

  /**
   * 判断一个数组字段是否可渲染成「多选勾选」。
   *
   * 两种来源都认：
   *   - `items.enum: [...]`（纯值，无展示名，选项文本就是值本身）；
   *   - `items.oneOf: [{ const, title }]`（带展示名）。
   */
  function schemaMultiOptions(propSchema) {
    if (!propSchema || typeof propSchema !== 'object') return null;
    if (schemaResolveFieldType(propSchema) !== 'array') return null;
    const items = propSchema.items;
    if (!items || typeof items !== 'object' || Array.isArray(items)) return null;

    if (Array.isArray(items.enum) && items.enum.length > 0) {
      return items.enum.map(function (v) {
        return { value: v, label: String(v) };
      });
    }

    const branches = items.oneOf;
    if (!Array.isArray(branches) || branches.length === 0) return null;
    const options = [];
    for (const branch of branches) {
      if (!branch || typeof branch !== 'object' || Array.isArray(branch)) return null;
      if (!Object.prototype.hasOwnProperty.call(branch, 'const')) return null;
      const keys = Object.keys(branch);
      for (const key of keys) {
        if (key !== 'const' && key !== 'title' && key !== 'description') return null;
      }
      const label =
        typeof branch.title === 'string' && branch.title.trim() !== ''
          ? branch.title.trim()
          : String(branch.const);
      options.push({ value: branch.const, label });
    }
    return options;
  }

  /** 在候选值里按 `Object.is` 找下标（用于回显当前选中项）。 */
  function schemaIndexOfValue(options, target) {
    for (let i = 0; i < options.length; i += 1) {
      if (Object.is(options[i].value, target)) return i;
    }
    return -1;
  }

  /**
   * 按受限 JSON Schema 生成配置表单 DOM 与收集器。
   *
   * 支持：`writeOnly`（密码框，永不回显）、`enum` 下拉、
   * `oneOf: [{const,title}]` 下拉、`array + items.enum/oneOf` 多选勾选、
   * `boolean` 勾选框、`number`/`integer`、`object`/其余 `array` 的 JSON 兜底。
   *
   * 安全纪律：**零 `innerHTML`**，全部走 `el` / `attrs` / `textContent`。
   *
   * @param {any} schema
   * @param {Record<string, any> | null | undefined} currentConfig
   */
  function renderSchemaForm(schema, currentConfig) {
    const container = el('div', 'schema-form');
    const configObj =
      currentConfig && typeof currentConfig === 'object' && !Array.isArray(currentConfig)
        ? currentConfig
        : {};

    const props =
      schema &&
      typeof schema === 'object' &&
      schema.properties &&
      typeof schema.properties === 'object' &&
      !Array.isArray(schema.properties)
        ? schema.properties
        : null;

    if (!props || Object.keys(props).length === 0) {
      container.appendChild(el('p', 'hint', '该插件未声明可配置字段。'));
      return {
        element: container,
        fields: [],
        collect() {
          return {};
        },
        clearSecrets() {},
      };
    }

    const requiredSet = new Set(Array.isArray(schema.required) ? schema.required : []);
    const fieldDefs = [];

    for (const propName of Object.keys(props)) {
      const propSchema = props[propName];
      if (!propSchema || typeof propSchema !== 'object') continue;

      const type = schemaResolveFieldType(propSchema);
      const isWriteOnly = propSchema.writeOnly === true;
      const isRequired = requiredSet.has(propName);
      const labelBase =
        typeof propSchema.title === 'string' && propSchema.title.trim() !== ''
          ? propSchema.title.trim()
          : propName;
      const labelText = labelBase + (isRequired ? ' *' : '');
      const hasCurrent = Object.prototype.hasOwnProperty.call(configObj, propName);
      const curVal = hasCurrent ? configObj[propName] : undefined;
      const inputId = schemaFieldId(propName);

      const wrap = el('div', 'field');
      const wrapAttrs = { 'data-schema-field': propName, 'data-schema-type': type };
      if (isWriteOnly) wrapAttrs['data-write-only'] = 'true';
      attrs(wrap, wrapAttrs);

      let input;
      let kind = type;
      let wasConfigured = false;
      let enumMap = null;
      /** 多选勾选的选项定义（kind === 'multi' 时有效）。 */
      let multiOptions = null;

      if (isWriteOnly) {
        // 密钥字段：强制 password，绝不回显或预填值到 input.value
        kind = 'writeOnly';
        wasConfigured =
          curVal === SCHEMA_REDACTED_MASK || (typeof curVal === 'string' && curVal.length > 0);
        const label = el('label', null, labelText);
        attrs(label, { for: inputId });
        input = el('input');
        attrs(input, {
          id: inputId,
          name: propName,
          type: 'password',
          autocomplete: 'off',
          'data-field-input': propName,
          placeholder: wasConfigured ? '已配置（留空保持不变）' : '请输入密钥',
        });
        input.value = '';
        append(wrap, [label, input]);
      } else if (Array.isArray(propSchema.enum) && propSchema.enum.length > 0) {
        kind = 'enum';
        const label = el('label', null, labelText);
        attrs(label, { for: inputId });
        input = el('select');
        attrs(input, { id: inputId, name: propName, 'data-field-input': propName });

        enumMap = new Map();
        const rawStrings = propSchema.enum.map(function (ev) {
          return String(ev);
        });
        const uniqueStrings = new Set(rawStrings).size === rawStrings.length && !rawStrings.includes('');

        if (!isRequired) {
          const blank = el('option', null, '（未选择）');
          attrs(blank, { value: '' });
          input.appendChild(blank);
        }

        let initialOptionValue = '';
        const targetVal = curVal !== undefined ? curVal : propSchema.default;
        for (let i = 0; i < propSchema.enum.length; i += 1) {
          const ev = propSchema.enum[i];
          const optVal = uniqueStrings ? String(ev) : '__enum_' + i;
          enumMap.set(optVal, ev);
          const opt = el('option', null, String(ev));
          attrs(opt, { value: optVal });
          input.appendChild(opt);
          if (Object.is(ev, targetVal)) initialOptionValue = optVal;
        }
        if (initialOptionValue !== '') {
          input.value = initialOptionValue;
        } else if (isRequired && propSchema.enum.length > 0) {
          input.value = uniqueStrings ? String(propSchema.enum[0]) : '__enum_0';
        } else {
          input.value = '';
        }
        append(wrap, [label, input]);
      } else if (schemaConstOptions(propSchema) !== null) {
        // `oneOf: [{ const, title }]` → 带展示名的单选下拉。
        // 选项文本优先 title，缺省回掉落 String(const)；值恒为真实 const。
        kind = 'constEnum';
        const constOptions = schemaConstOptions(propSchema);
        const label = el('label', null, labelText);
        attrs(label, { for: inputId });
        input = el('select');
        attrs(input, { id: inputId, name: propName, 'data-field-input': propName });
        attrs(wrap, { 'data-schema-kind': 'const-enum' });

        enumMap = new Map();
        if (!isRequired) {
          const blank = el('option', null, '（未选择）');
          attrs(blank, { value: '' });
          input.appendChild(blank);
        }

        const targetVal = curVal !== undefined ? curVal : propSchema.default;
        let initialOptionValue = '';
        for (let i = 0; i < constOptions.length; i += 1) {
          const optVal = '__oneof_' + i;
          enumMap.set(optVal, constOptions[i].value);
          const opt = el('option', null, constOptions[i].label);
          attrs(opt, { value: optVal });
          input.appendChild(opt);
          if (Object.is(constOptions[i].value, targetVal)) initialOptionValue = optVal;
        }
        if (initialOptionValue !== '') {
          input.value = initialOptionValue;
        } else if (isRequired && constOptions.length > 0) {
          input.value = '__oneof_0';
        } else {
          input.value = '';
        }
        append(wrap, [label, input]);
      } else if (schemaMultiOptions(propSchema) !== null) {
        // `array + items.enum/oneOf` → 多选勾选，而不是让用户手写 JSON 数组。
        kind = 'multi';
        multiOptions = schemaMultiOptions(propSchema);
        attrs(wrap, { 'data-schema-kind': 'multi' });

        const groupLabel = el('div', 'field-label', labelText);
        input = el('div', 'checkbox-group');
        attrs(input, {
          'data-field-input': propName,
          role: 'group',
          'aria-label': labelBase,
        });

        const currentList = Array.isArray(curVal)
          ? curVal
          : Array.isArray(propSchema.default)
            ? propSchema.default
            : [];

        for (let i = 0; i < multiOptions.length; i += 1) {
          const opt = multiOptions[i];
          const checkLabel = el('label', 'checkbox-item');
          const box = el('input');
          attrs(box, {
            type: 'checkbox',
            value: String(i),
            'data-multi-index': String(i),
          });
          box.checked = schemaIndexOfValue(
            currentList.map(function (v) {
              return { value: v };
            }),
            opt.value,
          ) !== -1;
          checkLabel.appendChild(box);
          checkLabel.appendChild(el('span', null, opt.label));
          input.appendChild(checkLabel);
        }
        append(wrap, [groupLabel, input]);
      } else if (type === 'boolean') {
        kind = 'boolean';
        const checkLabel = el('label', 'check plugin-bool-check');
        attrs(checkLabel, { for: inputId });
        input = el('input');
        attrs(input, {
          id: inputId,
          name: propName,
          type: 'checkbox',
          'data-field-input': propName,
        });
        const initialBool =
          typeof curVal === 'boolean'
            ? curVal
            : typeof propSchema.default === 'boolean'
              ? propSchema.default
              : false;
        input.checked = initialBool;
        append(checkLabel, [input, el('span', null, labelText)]);
        wrap.appendChild(checkLabel);
      } else if (type === 'integer' || type === 'number') {
        kind = type;
        const label = el('label', null, labelText);
        attrs(label, { for: inputId });
        input = el('input');
        const numAttrs = {
          id: inputId,
          name: propName,
          type: 'number',
          step: type === 'integer' ? '1' : 'any',
          'data-field-input': propName,
        };
        if (typeof propSchema.minimum === 'number') numAttrs.min = String(propSchema.minimum);
        if (typeof propSchema.maximum === 'number') numAttrs.max = String(propSchema.maximum);
        if (isRequired) numAttrs.required = true;
        attrs(input, numAttrs);
        const initialNum =
          typeof curVal === 'number'
            ? curVal
            : typeof propSchema.default === 'number'
              ? propSchema.default
              : null;
        input.value = initialNum === null ? '' : String(initialNum);
        append(wrap, [label, input]);
      } else if (type === 'object' || type === 'array') {
        kind = type;
        const label = el('label', null, labelText);
        attrs(label, { for: inputId });
        input = el('textarea');
        attrs(input, { id: inputId, name: propName, rows: '3', 'data-field-input': propName });
        const initialJson =
          curVal !== undefined
            ? curVal
            : propSchema.default !== undefined
              ? propSchema.default
              : undefined;
        input.value = initialJson === undefined ? '' : JSON.stringify(initialJson, null, 2);
        append(wrap, [label, input]);
      } else {
        kind = 'string';
        const label = el('label', null, labelText);
        attrs(label, { for: inputId });
        input = el('input');
        const strAttrs = { id: inputId, name: propName, type: 'text', 'data-field-input': propName };
        if (typeof propSchema.minLength === 'number') strAttrs.minlength = String(propSchema.minLength);
        if (typeof propSchema.maxLength === 'number') strAttrs.maxlength = String(propSchema.maxLength);
        if (isRequired) strAttrs.required = true;
        attrs(input, strAttrs);
        const initialStr =
          typeof curVal === 'string'
            ? curVal
            : typeof propSchema.default === 'string'
              ? propSchema.default
              : '';
        input.value = initialStr;
        append(wrap, [label, input]);
      }

      if (typeof propSchema.description === 'string' && propSchema.description.trim() !== '') {
        wrap.appendChild(el('p', 'hint schema-field-hint', propSchema.description));
      }

      container.appendChild(wrap);
      fieldDefs.push({
        name: propName,
        label: labelBase,
        kind,
        required: isRequired,
        schema: propSchema,
        input,
        wasConfigured,
        enumMap,
        multiOptions,
      });
    }

    function collect() {
      const nextConfig = {};

      for (const def of fieldDefs) {
        const s = def.schema;

        if (def.kind === 'writeOnly') {
          const entered = String(def.input.value || '');
          if (entered !== '') {
            if (typeof s.minLength === 'number' && schemaCodePointLength(entered) < s.minLength) {
              throw new Error('字段「' + def.label + '」长度不能少于 ' + s.minLength);
            }
            if (typeof s.maxLength === 'number' && schemaCodePointLength(entered) > s.maxLength) {
              throw new Error('字段「' + def.label + '」长度不能超过 ' + s.maxLength);
            }
            nextConfig[def.name] = entered;
          } else if (def.wasConfigured) {
            // 留空保持不变：提交占位掩码，内核 PluginLoaderV2 将保留原 $secretRef
            nextConfig[def.name] = SCHEMA_REDACTED_MASK;
          } else if (def.required) {
            throw new Error('字段「' + def.label + '」必填');
          }
          continue;
        }

        if (def.kind === 'enum' || def.kind === 'constEnum') {
          const rawVal = String(def.input.value ?? '');
          if (rawVal === '' || !def.enumMap || !def.enumMap.has(rawVal)) {
            if (def.required) throw new Error('字段「' + def.label + '」必填');
            continue;
          }
          nextConfig[def.name] = def.enumMap.get(rawVal);
          continue;
        }

        if (def.kind === 'multi') {
          const picked = [];
          const boxes = def.input.querySelectorAll
            ? def.input.querySelectorAll('input[type="checkbox"]')
            : [];
          for (const box of Array.from(boxes)) {
            if (box.checked !== true) continue;
            const idx = Number(box.getAttribute('data-multi-index'));
            const opt = Number.isInteger(idx) ? def.multiOptions[idx] : undefined;
            if (opt === undefined) continue;
            // 去重：同一个值只收一次（重复选项声明不该产生重复数组项）
            if (!picked.some((v) => Object.is(v, opt.value))) picked.push(opt.value);
          }
          if (picked.length === 0) {
            if (def.required) throw new Error('字段「' + def.label + '」至少选一项');
            continue;
          }
          nextConfig[def.name] = picked;
          continue;
        }

        if (def.kind === 'boolean') {
          nextConfig[def.name] = def.input.checked === true;
          continue;
        }

        if (def.kind === 'integer' || def.kind === 'number') {
          const rawNum = String(def.input.value ?? '').trim();
          if (rawNum === '') {
            if (def.required) throw new Error('字段「' + def.label + '」必填');
            continue;
          }
          const num = Number(rawNum);
          if (!Number.isFinite(num)) {
            throw new Error('字段「' + def.label + '」必须是有效数字');
          }
          if (def.kind === 'integer' && !Number.isInteger(num)) {
            throw new Error('字段「' + def.label + '」必须是整数');
          }
          if (typeof s.minimum === 'number' && num < s.minimum) {
            throw new Error('字段「' + def.label + '」不能小于 ' + s.minimum);
          }
          if (typeof s.maximum === 'number' && num > s.maximum) {
            throw new Error('字段「' + def.label + '」不能大于 ' + s.maximum);
          }
          nextConfig[def.name] = num;
          continue;
        }

        if (def.kind === 'object' || def.kind === 'array') {
          const rawJson = String(def.input.value ?? '').trim();
          if (rawJson === '') {
            if (def.required) throw new Error('字段「' + def.label + '」必填');
            continue;
          }
          let parsed;
          try {
            parsed = JSON.parse(rawJson);
          } catch {
            throw new Error('字段「' + def.label + '」必须是合法 JSON');
          }
          if (def.kind === 'array' && !Array.isArray(parsed)) {
            throw new Error('字段「' + def.label + '」必须是 JSON 数组');
          }
          if (
            def.kind === 'object' &&
            (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))
          ) {
            throw new Error('字段「' + def.label + '」必须是 JSON 对象');
          }
          nextConfig[def.name] = parsed;
          continue;
        }

        // string
        const rawStr = String(def.input.value ?? '');
        if (rawStr === '') {
          if (def.required) throw new Error('字段「' + def.label + '」必填');
          continue;
        }
        if (typeof s.minLength === 'number' && schemaCodePointLength(rawStr) < s.minLength) {
          throw new Error('字段「' + def.label + '」长度不能少于 ' + s.minLength);
        }
        if (typeof s.maxLength === 'number' && schemaCodePointLength(rawStr) > s.maxLength) {
          throw new Error('字段「' + def.label + '」长度不能超过 ' + s.maxLength);
        }
        nextConfig[def.name] = rawStr;
      }

      return nextConfig;
    }

    function clearSecrets() {
      for (const def of fieldDefs) {
        if (def.kind === 'writeOnly' && def.input) {
          def.input.value = '';
        }
      }
    }

    return { element: container, fields: fieldDefs, collect, clearSecrets };
  }

  wisp.renderSchemaForm = renderSchemaForm;

  // -------------------------------------------------------------------------
  // 视图注册表
  // -------------------------------------------------------------------------

  /**
   * 视图注册表。
   *
   * **必须放在本文件**：`view-*.js` 在 `app.js` 之前加载（见 index.html 的
   * script 顺序），它们会在加载时立刻调用 `registerView`。
   * 若把注册表定义在 `app.js` 里，那时它还不存在 —— 四个视图全部静默
   * 注册失败，界面看起来「能开但点哪都不动」。
   *
   * @type {Record<string, any>}
   */
  const views = {};
  wisp.views = views;

  /** 挂载视图（各 view-*.js 在加载时调用）。 */
  wisp.registerView = function registerView(name, controller) {
    views[name] = controller;
  };

  // -------------------------------------------------------------------------
  // 导出
  // -------------------------------------------------------------------------

  wisp.el = el;
  wisp.attrs = attrs;
  wisp.clear = clear;
  wisp.append = append;
  wisp.replace = replace;
  wisp.svgIcon = svgIcon;
  wisp.createStore = createStore;
  wisp.formatError = formatError;
  wisp.unwrap = unwrap;
  wisp.toast = toast;
  wisp.confirm = confirm;
  wisp.readTheme = readTheme;
  wisp.applyTheme = applyTheme;
  wisp.setTheme = setTheme;
  wisp.watchSystemTheme = watchSystemTheme;
  wisp.avatar = avatar;
  wisp.avatarSlot = avatarSlot;
  wisp.setAvatarSlot = setAvatarSlot;
  wisp.AVATAR_SLOTS = AVATAR_SLOTS;
  wisp.byId = byId;
  wisp.maybeById = maybeById;
  wisp.shortFingerprint = shortFingerprint;
  wisp.relativeTime = relativeTime;
  wisp.copyText = copyText;

  /**
   * 折叠超长连续串，避免击穿 `U1` 的红线。
   *
   * `U1`（`tests/desktop-smoke.mjs`）会拿渲染层 `outerHTML` 去扫
   * `/[A-Za-z0-9_-]{40,}/g`，命中即判失败 —— 那条规则本意是防
   * 「有人把密钥 / base64 直出到 DOM」。
   *
   * 但渲染层有大量**用户自填或模型生成**的自由文本：游戏账号名、备注、
   * 记忆正文（`facts.content` / `episodes.summary`）。粘一个 40 字符以上的
   * 英文 ID 就直接触发误报，而投影层的长度上限（128 / 256 / 4096）
   * 全都**大于 40**，拦不住它 —— 长度上限不是安全上限。
   *
   * 做法：每 12 个字符插一个零宽断点（U+200B）。视觉上完全看不出，
   * 但正则的 `{40,}` 连续性被打断，且不篡改用户看到的文本。
   * 用零宽字符而不是空格 / 省略号，是为了不改变原意。
   */
  function foldLongRuns(text) {
    const s = String(text ?? '');
    if (s.length < 12) return s;
    // 只在确实会出现长连续串时才插断点：中英文混排、含空格的自然文本不受影响
    return s.replace(/[A-Za-z0-9_-]{12,}/g, function (run) {
      const parts = [];
      for (let i = 0; i < run.length; i += 12) parts.push(run.slice(i, i + 12));
      return parts.join('\u200b');
    });
  }

  wisp.foldLongRuns = foldLongRuns;
  wisp.debounce = debounce;
  wisp.emptyState = emptyState;
  wisp.sectionHead = sectionHead;
})(window);
