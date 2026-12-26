/**
 * 渲染层入口（层 3）：API 门面 + 路由 + 生命周期。
 *
 * 这里有两个身份，刻意放在同一个文件里：
 *
 *   1. **API 门面**（前半段）—— 全应用**唯一**直接触碰 `window.wisp.*`
 *      的地方。每个方法都是显式写出来的转发，不做按名字索引的动态派发。
 *      原因是 `E7`（`tests/desktop-play-controls.mjs`）会对本文件做静态
 *      源码审计：既要看到那几个具体调用，又**明确禁止**动态索引访问。
 *
 *   2. **路由与启动**（后半段）—— 切视图、接 `desktop.onState`、装配各视图。
 *
 * 视图模块只通过 `wisp.api` 与 `wisp.store` 打交道，不直接碰 `window.wisp`。
 */
(function (global) {
  'use strict';

  const wisp = (global.__wisp = global.__wisp || {});

  // =========================================================================
  // 第一部分：API 门面
  // =========================================================================

  /**
   * 桥可用性。
   *
   * `window.wisp` 由 preload 注入。正常启动一定在；但如果 preload 漏复制、
   * CSP 拦掉、或页面被单独打开（开发期直接开 index.html 看样式），
   * 它就是 undefined。
   *
   * 这时**不要**让每个视图自己去撞 `Cannot read properties of undefined` ——
   * 那种错误对用户毫无意义。统一在这里兜一层，给出「预加载桥未注入」。
   */
  function bridgeAvailable() {
    return typeof window.wisp === 'object' && window.wisp !== null;
  }

  /**
   * 门面。方法名与 `preload.cjs` 暴露的完全一致（都是具体动作，
   * 没有一个叫 invoke / send / request 之类的泛化名）。
   */
  const api = {
    // ---- 服务商 ----
    providers: {
      presets() {
        return window.wisp.providers.presets();
      },
      list(query) {
        return window.wisp.providers.list(query);
      },
      get(providerId) {
        return window.wisp.providers.get(providerId);
      },
      create(input) {
        return window.wisp.providers.create(input);
      },
      update(input) {
        return window.wisp.providers.update(input);
      },
      delete(input) {
        return window.wisp.providers.delete(input);
      },
      setSecret(input) {
        return window.wisp.providers.setSecret(input);
      },
      fetchModels(providerId) {
        return window.wisp.providers.fetchModels(providerId);
      },
      test(providerId) {
        return window.wisp.providers.test(providerId);
      },
      /**
       * 「自动」窗口的解析预览（只读）。
       *
       * 表单留空上下文窗口时用它把「将按 128K（内置模型目录）运行」显示出来。
       * 显式转发，不做动态派发 —— `E7` 会静态审计本文件。
       */
      resolveModelContext(input) {
        return window.wisp.providers.resolveModelContext(input);
      },
      /**
       * 已注册协议（内置 + 插件）。
       *
       * 供服务商表单的动态协议下拉与预设联动消费；插件被禁用后由内核
       * 通过 `describeProtocols()` 反映出来，界面据此显示告警。
       */
      protocols() {
        return window.wisp.providers.protocols();
      },
      /** 两阶段非阻塞登录：返回一次性 `authUrl` 并启动插件侧后台轮询。 */
      authLogin(providerId) {
        return window.wisp.providers.authLogin(providerId);
      },
      /** 取消进行中的登录轮询。 */
      authCancel(providerId) {
        return window.wisp.providers.authCancel(providerId);
      },
      /** 注销并删除插件自有凭据（绝不触碰第三方桌面端自己的凭据文件）。 */
      authLogout(providerId) {
        return window.wisp.providers.authLogout(providerId);
      },
      // ---- 外部 CLI / ACP 代理（可选）----
      acpList() {
        if (!window.wisp || !window.wisp.providers || typeof window.wisp.providers.acpList !== 'function') {
          return Promise.resolve({ ok: true, value: { profiles: [] } });
        }
        return window.wisp.providers.acpList();
      },
      acpDetect() {
        if (!window.wisp || !window.wisp.providers || typeof window.wisp.providers.acpDetect !== 'function') {
          return Promise.resolve({ ok: true, value: { profiles: [] } });
        }
        return window.wisp.providers.acpDetect();
      },
      acpProbe(id) {
        return window.wisp.providers.acpProbe(id);
      },
      acpSave(input) {
        return window.wisp.providers.acpSave(input);
      },
      acpRemove(id) {
        return window.wisp.providers.acpRemove(id);
      },
    },

    // ---- 实体 ----
    entities: {
      list() {
        return window.wisp.entities.list();
      },
      create(input) {
        return window.wisp.entities.create(input);
      },
      inspect(entityId) {
        return window.wisp.entities.inspect(entityId);
      },
      update(input) {
        return window.wisp.entities.update(input);
      },
      setStatus(entityId, status) {
        return window.wisp.entities.setStatus(entityId, status);
      },
      markDeleting(entityId) {
        return window.wisp.entities.markDeleting(entityId);
      },
      // 已归档：恢复 / 彻底清除。显式转发，不做动态方法索引
      // （E7 同款约束：`api.entities[method](...)` 会被当成通用转发口）。
      restore(entityId) {
        return window.wisp.entities.restore(entityId);
      },
      purge(entityId) {
        return window.wisp.entities.purge(entityId);
      },
      listAvatars() {
        if (!window.wisp || !window.wisp.entities || typeof window.wisp.entities.listAvatars !== 'function') {
          return Promise.resolve({ ok: true, value: { avatars: {} } });
        }
        return window.wisp.entities.listAvatars();
      },
      pickAvatar(entityId) {
        return window.wisp.entities.pickAvatar(entityId);
      },
      setAvatar(entityId, bytes) {
        return window.wisp.entities.setAvatar(entityId, bytes);
      },
    },

    // ---- 对话 ----
    chat: {
      say(entityId, text) {
        return window.wisp.chat.say(entityId, text);
      },
      recent(entityId, limit) {
        return window.wisp.chat.recent(entityId, limit);
      },
      // 记忆 v2（Phase 2-B-1）：挂在 chat 下，不新开顶层命名空间
      memoryList(entityId, limit) {
        return window.wisp.chat.memoryList(entityId, limit);
      },
      memoryRetract(entityId, input) {
        return window.wisp.chat.memoryRetract(entityId, input);
      },
      memoryFilter(entityId, query) {
        return window.wisp.chat.memoryFilter(entityId, query);
      },
      recentTraces(entityId, limit) {
        if (!window.wisp || !window.wisp.chat || typeof window.wisp.chat.recentTraces !== 'function') {
          return Promise.resolve({ ok: true, value: { entityId: String(entityId || ''), turns: [] } });
        }
        return window.wisp.chat.recentTraces(entityId, limit);
      },
      onTrace(callback) {
        if (!window.wisp || !window.wisp.chat || typeof window.wisp.chat.onTrace !== 'function') {
          return function () {};
        }
        return window.wisp.chat.onTrace(callback);
      },
      groupList() {
        if (!window.wisp || !window.wisp.chat || typeof window.wisp.chat.groupList !== 'function') {
          return Promise.resolve({ ok: true, value: { rooms: [] } });
        }
        return window.wisp.chat.groupList();
      },
      groupCreate(input) {
        if (!window.wisp || !window.wisp.chat || typeof window.wisp.chat.groupCreate !== 'function') {
          return Promise.resolve({ ok: false, error: { code: 'DESKTOP_UNAVAILABLE', message: '群聊暂不可用' } });
        }
        return window.wisp.chat.groupCreate(input);
      },
      groupUpdate(input) {
        if (!window.wisp || !window.wisp.chat || typeof window.wisp.chat.groupUpdate !== 'function') {
          return Promise.resolve({ ok: false, error: { code: 'DESKTOP_UNAVAILABLE', message: '群聊暂不可用' } });
        }
        return window.wisp.chat.groupUpdate(input);
      },
      groupDelete(groupId) {
        if (!window.wisp || !window.wisp.chat || typeof window.wisp.chat.groupDelete !== 'function') {
          return Promise.resolve({ ok: false, error: { code: 'DESKTOP_UNAVAILABLE', message: '群聊暂不可用' } });
        }
        return window.wisp.chat.groupDelete(groupId);
      },
      groupMessages(groupId, limit) {
        if (!window.wisp || !window.wisp.chat || typeof window.wisp.chat.groupMessages !== 'function') {
          return Promise.resolve({ ok: true, value: { groupId: String(groupId || ''), messages: [] } });
        }
        return window.wisp.chat.groupMessages(groupId, limit);
      },
      groupSay(groupId, text) {
        if (!window.wisp || !window.wisp.chat || typeof window.wisp.chat.groupSay !== 'function') {
          return Promise.resolve({ ok: false, error: { code: 'DESKTOP_UNAVAILABLE', message: '群聊暂不可用' } });
        }
        return window.wisp.chat.groupSay(groupId, text);
      },
      groupNudge(groupId, hint) {
        if (!window.wisp || !window.wisp.chat || typeof window.wisp.chat.groupNudge !== 'function') {
          return Promise.resolve({ ok: false, error: { code: 'DESKTOP_UNAVAILABLE', message: '群聊暂不可用' } });
        }
        return window.wisp.chat.groupNudge(groupId, hint);
      },
      onGroupEvent(callback) {
        if (!window.wisp || !window.wisp.chat || typeof window.wisp.chat.onGroupEvent !== 'function') {
          return function () {};
        }
        return window.wisp.chat.onGroupEvent(callback);
      },
      autonomyGet(entityId) {
        if (!window.wisp || !window.wisp.chat || typeof window.wisp.chat.autonomyGet !== 'function') {
          return Promise.resolve({ ok: false, error: { code: 'DESKTOP_UNAVAILABLE', message: '自主活动配置暂不可用' } });
        }
        return window.wisp.chat.autonomyGet(entityId);
      },
      autonomySet(input) {
        if (!window.wisp || !window.wisp.chat || typeof window.wisp.chat.autonomySet !== 'function') {
          return Promise.resolve({ ok: false, error: { code: 'DESKTOP_UNAVAILABLE', message: '自主活动配置暂不可用' } });
        }
        return window.wisp.chat.autonomySet(input);
      },
      autonomyTrigger(entityId) {
        if (!window.wisp || !window.wisp.chat || typeof window.wisp.chat.autonomyTrigger !== 'function') {
          return Promise.resolve({ ok: false, error: { code: 'DESKTOP_UNAVAILABLE', message: '自主活动暂不可用' } });
        }
        return window.wisp.chat.autonomyTrigger(entityId);
      },
    },
    // ---- 桌面状态 ----
    desktop: {
      status() {
        return window.wisp.desktop.status();
      },
      restart() {
        return window.wisp.desktop.restart();
      },
      onState(callback) {
        return window.wisp.desktop.onState(callback);
      },
      /**
       * 把界面主题同步给原生窗口（titleBarOverlay 配色）。
       *
       * 显式转发，不做动态派发 —— `E7` 会静态审计本文件。
       */
      setTitlebarTheme(theme) {
        return window.wisp.desktop.setTitlebarTheme(theme);
      },
      openMindWindow(entityId) {
        if (!window.wisp || !window.wisp.desktop || typeof window.wisp.desktop.openMindWindow !== 'function') {
          return Promise.resolve({ ok: false, error: { code: 'DESKTOP_UNAVAILABLE', message: '独立小窗不可用' } });
        }
        return window.wisp.desktop.openMindWindow(entityId);
      },
      setWindowPin(pinned) {
        if (!window.wisp || !window.wisp.desktop || typeof window.wisp.desktop.setWindowPin !== 'function') {
          return Promise.resolve({ ok: false, error: { code: 'DESKTOP_UNAVAILABLE', message: '置顶切换不可用' } });
        }
        return window.wisp.desktop.setWindowPin(pinned);
      },
    },

    // ---- 内核 ----
    kernel: {
      halt(reason) {
        return window.wisp.kernel.halt(reason);
      },
      resume() {
        return window.wisp.kernel.resume();
      },
      metrics() {
        return window.wisp.kernel.metrics();
      },
      quota(entityId) {
        return window.wisp.kernel.quota(entityId);
      },
      // 诊断开关（思考过程采集）：两条显式转发，避免动态索引命中 U1 启发式正则。
      diagnostics() {
        return window.wisp.kernel.diagnostics();
      },
      setDiagnostics(input) {
        return window.wisp.kernel.setDiagnostics(input);
      },
    },

    /**
     * 游玩（T9）。
     *
     * 全部方法显式转发。**不要**改成按名字索引的动态调用 ——
     * `E7` 会做正则检查，动态索引会被判为「可能被用来绕过白名单」。
     */
    play: {
      plugins() {
        return window.wisp.play.plugins();
      },
      presence() {
        return window.wisp.play.presence();
      },
      reportPresence(input) {
        return window.wisp.play.reportPresence(input);
      },
      clearPresence() {
        return window.wisp.play.clearPresence();
      },
      status(entityId) {
        return window.wisp.play.status(entityId);
      },
      join(entityId, pluginId) {
        return window.wisp.play.join(entityId, pluginId);
      },
      leave(entityId, reason) {
        return window.wisp.play.leave(entityId, reason);
      },
      profileList() {
        return window.wisp.play.profileList();
      },
      profileSet(input) {
        return window.wisp.play.profileSet(input);
      },
      profileRemove(pluginId) {
        return window.wisp.play.profileRemove(pluginId);
      },
      notes(entityId) {
        return window.wisp.play.notes(entityId);
      },
      state(entityId) {
        return window.wisp.play.state(entityId);
      },
      entityConfigList(entityId) {
        return window.wisp.play.entityConfigList(entityId);
      },
      entityConfigSet(input) {
        return window.wisp.play.entityConfigSet(input);
      },
    },

    /**
     * 插件管理（Wave 4 T4.2）。
     *
     * 四条方法全部显式转发，避免动态索引与 U1 启发式正则命中。
     */
    plugins: {
      list() {
        return window.wisp.plugins.list();
      },
      enable(pkg) {
        return window.wisp.plugins.enable(pkg);
      },
      disable(pkg) {
        return window.wisp.plugins.disable(pkg);
      },
      configure(pkg, config) {
        return window.wisp.plugins.configure(pkg, config);
      },
    },
  };

  wisp.api = api;

  // =========================================================================
  // 第二部分：Store
  // =========================================================================

  const store = wisp.createStore({
    /** @type {any} 最近一次 desktop.status 快照 */
    desktopState: null,
    /** 生命周期字符串（starting / ready / failed / crashed / stopping / stopped） */
    lifecycle: 'starting',
    /** 服务商列表 */
    providers: [],
    /** 外部 CLI / ACP 代理列表 */
    acpProfiles: [],
    /** 协议预设 */
    presets: [],
    /** 实体列表 */
    entities: [],
    /** 当前选中的实体 id */
    selectedEntityId: null,
    /** 群聊列表 */
    groups: [],
    /** 当前选中的群聊 id */
    selectedGroupId: null,
    /** 可加入的游戏插件 */
    playPlugins: [],
    /** 已安装的外部插件列表 */
    plugins: [],
    /** 用户位置 */
    presence: null,
    /** entityId -> EntityPlayStatusList，供左栏微标与对话顶栏使用 */
    entityPlayMap: {},
    /** 当前检视器页签 */
    inspectorTab: 'profile',
    /** 检视器是否折叠 */
    inspectorOpen: true,
    /** 主题 */
    theme: 'light',
    /** 当前视图 */
    view: 'companions',
    /** 自定义头像/色盘变更版本号，供列表、对话与控制台同步重绘 */
    avatarRevision: 0,
  });

  wisp.store = store;

  const groupEventListeners = new Set();
  wisp.groupEvents = {
    subscribe(fn) {
      if (typeof fn !== 'function') return function () {};
      groupEventListeners.add(fn);
      return function () {
        groupEventListeners.delete(fn);
      };
    },
    emit(ev) {
      for (const fn of groupEventListeners) {
        try {
          fn(ev);
        } catch {
          /* 单个监听异常不影响其它订阅方 */
        }
      }
    },
  };

  // =========================================================================
  // 第三部分：视图注册与路由
  // =========================================================================

  /**
   * 视图注册表在 `ui-core.js` 里创建。
   *
   * 不能在本地 `wisp.views || {}` —— `view-*.js` 在 app.js 之前加载并已
   * 往里注册过；这里再造一个空对象会把它们全部丢掉。
   */
  const views = wisp.views;

  // ---- 五个视图与 rail tab 的对应 ----
  const VIEW_TABS = {
    companions: 'companions',
    play: 'play',
    providers: 'providers',
    plugins: 'plugins',
    runtime: 'runtime',
  };

  /** 把导航轨的 `data-icon` 占位填成真实 SVG。 */
  function paintIconPlaceholders() {
    const nodes = document.querySelectorAll('[data-icon]');
    for (const node of nodes) {
      if (node.childElementCount > 0) continue;
      const name = node.getAttribute('data-icon');
      node.appendChild(wisp.svgIcon(name));
    }
  }

  /** 切视图。 */
  function showView(name) {
    const target = VIEW_TABS[name] ? name : 'companions';
    const prev = store.get('view');

    // 离开上一个视图：给它一个统一的收尾钩子。
    //
    // 视图自己起的东西（如陪伴空间的游玩状态轮询）必须在这里停掉，
    // 否则切走之后定时器还在按「我还在前台」的前提继续打 IPC。
    // 放在 `store.set('view')` 之前调用：钩子内部若要读当前视图，读到的
    // 仍是「我还活着」的那个值，语义更自然。
    if (prev !== target) {
      const leaving = views[prev];
      if (leaving && typeof leaving.onLeave === 'function') {
        try {
          const pending = leaving.onLeave();
          if (pending && typeof pending.catch === 'function') {
            pending.catch(function (err) {
              console.error('[router] 视图收尾失败', prev, err);
            });
          }
        } catch (err) {
          // 收尾失败不该挡住进入新视图
          console.error('[router] 视图收尾失败', prev, err);
        }
      }
    }

    store.set('view', target);

    const panels = document.querySelectorAll('.view');
    for (const panel of panels) {
      panel.classList.toggle('is-active', panel.getAttribute('data-view') === target);
    }
    const tabs = document.querySelectorAll('.tab');
    for (const tab of tabs) {
      tab.classList.toggle('is-active', tab.getAttribute('data-tab') === target);
    }

    const controller = views[target];
    if (controller && typeof controller.onEnter === 'function') {
      // 桥都没注入就别去拉数据：只会刷一串 undefined 相关的报错，
      // 真正的病因（preload 缺失）反而被淹掉。
      if (!bridgeAvailable()) return;
      try {
        const pending = controller.onEnter();
        // 视图自己可能返回 Promise（拉数据）。吞掉拒绝但记一笔 ——
        // 一个视图加载失败不该把整个界面拖下水。
        if (pending && typeof pending.catch === 'function') {
          pending.catch(function (err) {
            console.error('[router] 视图数据加载失败', target, err);
          });
        }
      } catch (err) {
        console.error('[router] 进入视图失败', target, err);
        wisp.toast('视图加载失败：' + wisp.formatError(err), { kind: 'danger' });
      }
    }
  }

  wisp.showView = showView;

  // =========================================================================
  // 第四部分：全局横幅（急停 / 锁冲突）
  // =========================================================================

  /** 渲染跨视图常驻的横幅。 */
  function renderBanners(state) {
    const host = wisp.maybeById('banner-host');
    if (!host) return;
    wisp.clear(host);

    const kernel = state && state.kernel ? state.kernel : null;
    const error = state && state.error ? state.error : null;

    // 急停：优先级最高
    if (kernel && kernel.halted === true) {
      const banner = wisp.el('div', 'banner is-halt');
      const icon = wisp.el('span', 'banner-icon');
      icon.appendChild(wisp.svgIcon('warning'));
      const text = wisp.el('div', 'banner-text');
      wisp.append(text, [
        wisp.el('div', 'banner-title', '内核已急停'),
        wisp.el(
          'div',
          'banner-detail',
          '所有模型调用与身体动作均已停止。' +
            (kernel.faultedReason ? '原因：' + kernel.faultedReason : ''),
        ),
      ]);
      const actions = wisp.el('div', 'banner-actions');
      const resume = wisp.el('button', 'btn primary', '恢复');
      wisp.attrs(resume, { type: 'button' });
      resume.addEventListener('click', async function () {
        resume.disabled = true;
        try {
          wisp.unwrap(await api.kernel.resume());
          wisp.toast('已恢复运行', { kind: 'ok' });
          await refreshDesktopState();
        } catch (err) {
          wisp.toast(wisp.formatError(err), { kind: 'danger' });
        } finally {
          resume.disabled = false;
        }
      });
      wisp.append(actions, resume);
      wisp.append(banner, [icon, text, actions]);
      host.appendChild(banner);
    }

    // 锁冲突：只在 failed 且有 lockPath 时显示
    if (state && state.lifecycle === 'failed' && error && error.lockPath) {
      const banner = wisp.el('div', 'banner is-lock');
      const icon = wisp.el('span', 'banner-icon');
      icon.appendChild(wisp.svgIcon('warning'));
      const text = wisp.el('div', 'banner-text');
      // 格式必须是 `pid=<数字>` 或 `pid: <数字>`：
      // E3 的探针用 /pid\s*[=:]\s*(\d+)/ 抽取占用 pid 并与真实值比对，
      // 写成「pid 1234」（中间只有空格）会静默匹配不到。
      const pidText =
        typeof error.holderPid === 'number'
          ? 'pid=' + error.holderPid
          : 'pid 未知';
      wisp.append(text, [
        wisp.el('div', 'banner-title', '数据目录已被占用'),
        wisp.el('div', 'banner-detail', '锁文件：' + error.lockPath + '　占用进程 ' + pidText),
        wisp.el(
          'div',
          'banner-detail',
          '界面不会附着到该进程，也不会自动清锁。请先关闭占用它的 CLI。',
        ),
      ]);
      wisp.append(banner, [icon, text]);
      host.appendChild(banner);
    }
  }

  // =========================================================================
  // 第五部分：生命周期同步
  // =========================================================================

  /** 启动流程是否已完成首屏挂载（用于在首次 showView('companions') 前抑制重复 onKernelReady）。 */
  let bootstrapped = false;

  /**
   * 内核状态的**唯一**文案与配色判定。
   *
   * 左下角 `#lifecycle` 状态灯与顶栏 `#titlebar-kernel-pill` 都读这一份 ——
   * 两处各写一套会在加状态时立刻漂移（一处写「已崩溃」另一处还停在「运行中」）。
   */
  function describeKernelState(state) {
    const lifecycle = state && state.lifecycle ? String(state.lifecycle) : 'starting';
    const halted = state && state.kernel && state.kernel.halted === true;

    let text = '未知';
    let cls = 'is-warn';
    if (halted) {
      text = '已急停';
      cls = 'is-bad';
    } else if (lifecycle === 'ready') {
      text = '运行中';
      cls = 'is-ok';
    } else if (lifecycle === 'stopping') {
      text = '停止中';
      cls = 'is-warn';
    } else if (lifecycle === 'stopped') {
      text = '已停止';
      cls = 'is-warn';
    } else if (lifecycle === 'failed') {
      text = '启动失败';
      cls = 'is-bad';
    } else if (lifecycle === 'crashed') {
      text = '已崩溃';
      cls = 'is-bad';
    } else if (lifecycle === 'starting') {
      text = '启动中';
      cls = 'is-warn';
    }
    return { text, cls, lifecycle, halted };
  }

  /** 把 lifecycle 映射到导航轨状态灯。 */
  function paintLamp(state) {
    const lamp = wisp.maybeById('lifecycle');
    if (!lamp) return;
    const { text, cls, lifecycle, halted } = describeKernelState(state);

    lamp.textContent = text;
    lamp.className = 'rail-lamp ' + cls;
    lamp.title = '内核状态：' + lifecycle + (halted ? '（已急停）' : '');
  }

  // =========================================================================
  // 第五部分之前：一体化顶栏（面包屑 / 内核胶囊 / 在玩胶囊）
  // =========================================================================

  /** 视图名 → 顶栏面包屑所用的中文。 */
  const VIEW_LABELS = {
    companions: '陪伴',
    play: '世界',
    providers: '服务商',
    plugins: '插件',
    runtime: '控制台',
  };

  /** 在玩口径：与 `view-companions.js` 的 `isPlayingBarState` 保持一致。 */
  function isTitlebarPlayingState(state) {
    return state === 'in-world' || state === 'joining';
  }

  /** 按 entityId 从 `entities` 里取显示名（兼容 `entityId` / `id` 两种字段）。 */
  function entityDisplayName(entityId, entities) {
    if (!Array.isArray(entities)) return null;
    for (const item of entities) {
      if (!item || typeof item !== 'object') continue;
      if (item.entityId === entityId || item.id === entityId) {
        const name = item.displayName;
        return typeof name === 'string' && name !== '' ? name : null;
      }
    }
    return null;
  }

  /**
   * 画顶栏面包屑。
   *
   * 陪伴视图且选中了伙伴时显示 `陪伴 · 名字`；其余情况显示视图名。
   * 名字还没拉回来时**退回视图名**而不是显示 UUID —— 顶栏是常驻区域，
   * 让它闪一下生 id 比晚半拍更新更难看。
   */
  function renderTitlebarCrumb() {
    const node = wisp.maybeById('titlebar-crumb');
    if (!node) return;
    const view = store.get('view');
    const base = VIEW_LABELS[view] || VIEW_LABELS.companions;
    let text = base;
    if (view === 'companions') {
      const selectedGroupId = store.get('selectedGroupId');
      if (typeof selectedGroupId === 'string' && selectedGroupId !== '') {
        const groups = store.get('groups');
        if (Array.isArray(groups)) {
          const hit = groups.find(function (g) { return g && g.id === selectedGroupId; });
          if (hit && typeof hit.name === 'string' && hit.name !== '') {
            text = base + ' · ' + hit.name;
          }
        }
      } else {
        const selectedId = store.get('selectedEntityId');
        if (typeof selectedId === 'string' && selectedId !== '') {
          const name = entityDisplayName(selectedId, store.get('entities'));
          if (name !== null) text = base + ' · ' + name;
        }
      }
    }
    node.textContent = text;
  }

  /**
   * 画顶栏内核胶囊。
   *
   * 与左下角状态灯共享 `describeKernelState()`：文案与三态类不另写一套。
   */
  function renderTitlebarKernel(state) {
    const pill = wisp.maybeById('titlebar-kernel-pill');
    if (!pill) return;
    const { text, cls, lifecycle, halted } = describeKernelState(state);
    const label = wisp.maybeById('titlebar-kernel-text');
    if (label) label.textContent = text;
    pill.className = 'tb-pill ' + cls;
    pill.title = '内核状态：' + lifecycle + (halted ? '（已急停）' : '');
  }

  /**
   * `worldLabel` 的展示脱敏。
   *
   * 投影层已把它 `clip` 到长度上限，但**没有**保证它不是地址串：插件可以把
   * 一个主机名当作「世界名」报上来。顶栏是常驻可见区域，把地址摆到 tooltip 上
   * 等于把服务器地址泄漏给任何能看到屏幕的人。
   *
   * 判定覆盖四类真实形态：
   *   1. IPv4 点分四段（`192.168.1.10`）；
   *   2. 带协议头（`http://…`、`minecraft://…`）；
   *   3. 冒号端口（`host:25565`，2–5 位数字）；
   *   4. 裸域名（`mc.example.com`）—— SRV 记录场景下不带端口才是常态，
   *      而它本身已是完整可连地址，不能不拦；
   *   5. IPv6（含压缩形式 `fe80::1` / `2001:db8::1`）。
   *
   * ## 已知取舍
   *
   * 这是启发式，两个方向都会有偏差，且**不对称**：
   *   - **过宽**（误伤）：`v1.2.3.4`、`Lv:45` 这类版本号/关卡名会被判成地址，
   *     结果是退回只显示伙伴名 —— 只损失一个 tooltip 信息。
   *   - **过窄**（漏拦）：地址被写进常驻 UI —— 泄漏服务器地址。
   *
   * 所以宁可偏宽。注释里明确这一点，避免后人「优化」成更精确但更漏的正则。
   */
  const ADDRESS_LIKE = new RegExp(
    [
      // IPv4 点分四段
      '\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}',
      // 带协议头
      '[a-z][a-z0-9+.-]*://',
      // 冒号端口（2–5 位数字）
      ':\\d{2,5}\\b',
      // IPv6：至少两个冒号（含 `::` 压缩形式）
      '[0-9a-f]{0,4}::[0-9a-f:]*',
      // 裸域名：常见 TLD。宁可误伤 `readme.md` 之类，不漏 SRV 主机名
      '\\b[a-z0-9-]+(?:\\.[a-z0-9-]+)*\\.(?:com|net|org|io|gg|cn|me|dev|app|xyz|top)\\b',
    ].join('|'),
    'i',
  );

  function safeWorldLabel(raw) {
    if (typeof raw !== 'string') return null;
    const label = raw.trim();
    if (label === '') return null;
    if (ADDRESS_LIKE.test(label)) return null;
    return label;
  }

  /**
   * 画顶栏在玩胶囊。
   *
   * 口径与 `view-companions.js` 的 `isPlayingBarState` 一致，但**不去调它**：
   * 那个文件属于并发任务（slot-1）的在改面，这里只读 store，不跨文件耦合。
   * 口径一致性由 `tests/desktop-titlebar-contract.mjs` 的静态比对锁住，
   * 任何一侧改了判定值都会立刻失败。
   *
   * 数量为 0 时整体 `.is-hidden` 完全隐藏（零占位），不显示「0 位在玩」。
   *
   * ## 关于 `worldLabel`
   *
   * 任务书 §3.3 要求 `title` 展示「伙伴名称与已脱敏 `worldLabel`」，这里照做。
   * 安全性由上游保证、下游不加戏：
   *   - `worldLabel` 在投影层（`projection.ts` `buildPlayStatus`）已 `clip` 到
   *     `PLAY_LABEL_MAX`，且 idle 时一律置 `null`；它不是原始透传值。
   *   - 这里只用 `title` **属性**赋值（不是 HTML 拼接），不构成注入面。
   *   - 绝不拼 IP / token / 路径：`worldLabel` 只可能来自插件上报的**展示名**，
   *     投影层已不含地址字段。
   *
   * ## 已知口径上限（明示，不掩盖）
   *
   * `entityPlayMap` **不是全集**：内核只提供按 entityId 查询的
   * `play.status(entityId)`，桌面桥没有任何「列出全部实体游玩状态」的通道。
   * 所以这个 map 里只有**被打开过**的伙伴（陪伴空间选中过、或世界页选过），
   * 从未点开的伙伴不在 map 里，也就不会被计入。
   *
   * 任务书 §3.3 指定文案为 `${n} 位在玩`，本次照规格实现；该数字实为
   * 「界面上已知在玩的伙伴数」。要变成真正的全集需新增一条聚合查询通道，
   * 超出本任务范围（§4 禁止新增控制面 RPC）。此项已作为**需求层事实偏差**
   * 记入评审报告，供后续任务修正口径与文案。
   */
  function renderTitlebarPlay(playMap) {
    const pill = wisp.maybeById('titlebar-play-pill');
    if (!pill) return;
    const map = playMap && typeof playMap === 'object' ? playMap : {};
    const entities = store.get('entities');

    const playingIds = [];
    const labels = [];
    for (const entityId of Object.keys(map)) {
      const entry = map[entityId];
      if (!entry || !Array.isArray(entry.games)) continue;
      const activeGames = entry.games.filter(function (g) {
        return g && isTitlebarPlayingState(g.state);
      });
      if (activeGames.length === 0) continue;
      playingIds.push(entityId);
      const name = entityDisplayName(entityId, entities);
      // 名字拿不到就只报数量，绝不把生 entityId 摆到界面上
      if (name === null) continue;
      // worldLabel 已在投影层 clip（PLAY_LABEL_MAX）且 idle 时为 null；
      // 这里再经 safeWorldLabel 过滤掉「长得像地址」的值，然后只作展示补充，
      // 绝不参与计数。
      let world = null;
      for (const g of activeGames) {
        world = safeWorldLabel(g.worldLabel);
        if (world !== null) break;
      }
      labels.push(world === null ? name : name + '（' + world + '）');
    }

    if (playingIds.length === 0) {
      pill.classList.add('is-hidden');
      const label = wisp.maybeById('titlebar-play-text');
      if (label) label.textContent = '';
      pill.title = '查看在玩伙伴';
      return;
    }

    pill.classList.remove('is-hidden');
    const label = wisp.maybeById('titlebar-play-text');
    if (label) label.textContent = playingIds.length + ' 位在玩';
    pill.title = labels.length > 0 ? '在玩：' + labels.join('、') : '查看在玩伙伴';
  }

  /** 同步一次顶栏的全部动态内容。 */
  function paintTitlebar() {
    renderTitlebarCrumb();
    renderTitlebarKernel(store.get('desktopState'));
    renderTitlebarPlay(store.get('entityPlayMap'));
  }

  /** 绑顶栏两个胶囊的点击跳转。 */
  function bindTitlebar() {
    const kernelPill = wisp.maybeById('titlebar-kernel-pill');
    if (kernelPill) {
      kernelPill.addEventListener('click', function () {
        showView('runtime');
      });
    }
    const playPill = wisp.maybeById('titlebar-play-pill');
    if (playPill) {
      playPill.addEventListener('click', function () {
        showView('play');
      });
    }
  }

  /**
   * 把界面主题同步给原生窗口。
   *
   * 无桥 / 老 preload 时静默跳过：顶栏配色是装饰性增强，不该因为桥缺方法
   * 就让启动流程抛错（直接开 index.html 看样式时就是这种情况）。
   *
   * 守卫要看**真正的 `window.wisp`**，不能看本文件的静态门面 `api` ——
   * `api` 是常量对象，`api.desktop` 恒存在，拿它做存在性判断永远为真，
   * 真正兜住无桥的是外层 try/catch。这里显式查桥，让「跳过」这条路径
   * 可被测试证伪（无桥时桥方法调用次数必须为 0）。
   */
  function syncTitlebarTheme(theme) {
    const bridge = window.wisp;
    if (
      typeof bridge !== 'object' ||
      bridge === null ||
      typeof bridge.desktop !== 'object' ||
      bridge.desktop === null ||
      typeof bridge.desktop.setTitlebarTheme !== 'function'
    ) {
      return;
    }
    try {
      const pending = api.desktop.setTitlebarTheme(theme === 'dark' ? 'dark' : 'light');
      if (pending && typeof pending.catch === 'function') {
        pending.catch(function () {});
      }
    } catch (err) {
      // 吞掉：主题同步失败不影响界面本身
    }
  }

  /** 应用一次状态快照。 */
  function applyState(state) {
    const previous = store.get('lifecycle');
    store.set('desktopState', state);
    store.set('lifecycle', state && state.lifecycle ? state.lifecycle : 'starting');
    renderBanners(state);
    paintLamp(state);
    renderTitlebarKernel(state);

    // 状态视图要重画
    const rt = views['runtime'];
    if (rt && typeof rt.render === 'function') {
      rt.render(state);
    }

    // 内核刚刚就绪：补拉一次伙伴列表。
    //
    // 启动时首屏的 `loadEntities()` 可能早于内核 ready 而失败（左栏会留下
    // `DESKTOP_NOT_READY`）。只在"变成 ready 的那一次转换"上补拉，
    // 不是每次状态推送都拉 —— 否则状态灯这类高频快照会带着列表反复重取。
    // 仅在 bootstrap 完成首次 showView('companions') 之后才响应 starting → ready 转换补拉，
    // 防止冷启动期间 refreshDesktopState() 与随后的首屏 onEnter() 叠加触发重复 loadEntities()。
    const current = store.get('lifecycle');
    if (bootstrapped && current === 'ready' && previous !== 'ready') {
      const companions = views['companions'];
      if (companions && typeof companions.onKernelReady === 'function') {
        try {
          const pending = companions.onKernelReady();
          if (pending && typeof pending.catch === 'function') {
            pending.catch(function (err) {
              console.error('[app] 内核就绪后补拉伙伴失败', err);
            });
          }
        } catch (err) {
          console.error('[app] 内核就绪后补拉伙伴异常', err);
        }
      }
    }
  }

  /** 主动拉一次状态。 */
  async function refreshDesktopState() {
    try {
      const state = wisp.unwrap(await api.desktop.status());
      applyState(state);
      return state;
    } catch (err) {
      const lamp = wisp.maybeById('lifecycle');
      if (lamp) {
        lamp.textContent = '连接失败';
        lamp.className = 'rail-lamp is-bad';
      }
      console.error('[app] 拉取状态失败', err);
      return null;
    }
  }

  wisp.refreshDesktopState = refreshDesktopState;

  /** 刷新已安装外部插件列表（供插件页进入与跨视图联动）。 */
  async function refreshPlugins() {
    const controller = views['plugins'];
    if (controller && typeof controller.refreshPlugins === 'function') {
      return await controller.refreshPlugins();
    }
    return [];
  }

  wisp.refreshPlugins = refreshPlugins;

  // =========================================================================
  // 第六部分：主题
  // =========================================================================

  function syncThemeButton(theme) {
    const icon = wisp.maybeById('theme-icon');
    const button = wisp.maybeById('theme-toggle');
    if (icon) {
      wisp.replace(icon, wisp.svgIcon(theme === 'dark' ? 'sun' : 'moon'));
    }
    if (button) {
      button.title = theme === 'dark' ? '切换到浅色' : '切换到深色';
    }
  }

  function initTheme() {
    const theme = wisp.readTheme();
    wisp.applyTheme(theme);
    store.set('theme', theme);
    syncThemeButton(theme);
    syncTitlebarTheme(theme);

    const button = wisp.maybeById('theme-toggle');
    if (button) {
      button.addEventListener('click', function () {
        const next = store.get('theme') === 'dark' ? 'light' : 'dark';
        wisp.setTheme(next);
        store.set('theme', next);
        syncThemeButton(next);
        syncTitlebarTheme(next);
      });
    }

    wisp.watchSystemTheme(function (next) {
      store.set('theme', next);
      syncThemeButton(next);
      syncTitlebarTheme(next);
    });
  }

  // =========================================================================
  // 第七部分：启动
  // =========================================================================

  /** 绑导航轨。 */
  function bindRail() {
    const tabs = wisp.maybeById('tabs');
    if (tabs) {
      tabs.addEventListener('click', function (event) {
        const button = event.target.closest ? event.target.closest('.tab') : null;
        if (!button) return;
        showView(button.getAttribute('data-tab'));
      });
    }

    // 快捷急停
    const halt = wisp.maybeById('quick-halt');
    if (halt) {
      halt.addEventListener('click', async function () {
        const ok = await wisp.confirm({
          title: '确认急停？',
          body: '急停会立即停止所有模型调用与身体动作。内核重启后仍保持急停状态。',
          confirmText: '急停',
          danger: true,
        });
        if (!ok) return;
        try {
          wisp.unwrap(await api.kernel.halt('界面手动急停'));
          wisp.toast('已急停', { kind: 'warn' });
          await refreshDesktopState();
        } catch (err) {
          wisp.toast(wisp.formatError(err), { kind: 'danger' });
        }
      });
    }
  }

  /** 绑全局快捷键。 */
  function bindHotkeys() {
    document.addEventListener('keydown', function (event) {
      // Ctrl/Cmd + 1..5 切视图
      if ((event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey) {
        const index = Number(event.key);
        if (index >= 1 && index <= 5) {
          const names = ['companions', 'play', 'providers', 'plugins', 'runtime'];
          event.preventDefault();
          showView(names[index - 1]);
        }
      }
    });
  }

  /**
   * 按平台补 `<body>` 的类名。
   *
   * 只有 macOS 需要：交通灯在左上角，`.platform-darwin .titlebar` 会加
   * `padding-left: 78px` 让品牌章不被红黄绿三键压住。Windows 的窗口按钮在
   * 右上角，由 `.titlebar` 的右侧 padding 统一避让，不需要额外类名。
   *
   * 用 `navigator.platform` 而不是往 `window.wisp` 加键：顶层必须恰好 7 个键
   * （U1 / E7 / E11 三处锁死），为了一个 CSS 类名破契约不值得。
   */
  function applyPlatformClass() {
    const platform = typeof navigator === 'object' && navigator !== null
      ? String(navigator.platform || '')
      : '';
    if (platform.indexOf('Mac') === 0 && document.body) {
      document.body.classList.add('platform-darwin');
    }
  }

  /** 独立置顶思绪监视小窗（`#mind-popout`）的轻量启动器。 */
  async function bootstrapMindPopout(rawHash) {
    if (document.body) document.body.classList.add('is-mind-popout');
    const shell = wisp.maybeById('mind-popout-shell');
    if (shell) shell.classList.remove('is-hidden');
    const crumb = wisp.maybeById('titlebar-crumb');
    if (crumb) crumb.textContent = '思绪监视';

    const initialEncoded =
      rawHash.indexOf('#mind-popout:') === 0 ? rawHash.slice('#mind-popout:'.length) : '';
    let selectedId = '';
    if (initialEncoded) {
      try {
        selectedId = decodeURIComponent(initialEncoded);
      } catch {
        selectedId = initialEncoded;
      }
    }
    let trackFilter = 'all';
    let pinned = false;
    let renderScheduled = false;
    let tickTimer = null;

    const selectNode = wisp.maybeById('popout-entity-select');
    const feedNode = wisp.maybeById('popout-mind-feed');
    const filtersNode = wisp.maybeById('popout-mind-filters');
    const pinBtn = wisp.maybeById('popout-pin-btn');
    const pinText = wisp.maybeById('popout-pin-text');
    const refreshBtn = wisp.maybeById('popout-mind-refresh');

    function syncPinUi() {
      if (pinBtn) pinBtn.classList.toggle('is-pinned', pinned);
      if (pinText) pinText.textContent = pinned ? '已置顶' : '置顶';
    }

    function renderPopout() {
      if (!wisp.mindTrace || !feedNode) return;
      const prevTop = feedNode.scrollTop;
      const summary = wisp.mindTrace.renderMindFeed(feedNode, selectedId, trackFilter);
      feedNode.scrollTop = prevTop;

      if (filtersNode) {
        const buttons = filtersNode.querySelectorAll('.mind-filter-btn');
        for (const btn of buttons) {
          const track = btn.getAttribute('data-track') || 'all';
          btn.classList.toggle('is-active', track === trackFilter);
          const live =
            track === 'all' ? summary.runningTotal > 0 : (summary.runningByTrack[track] || 0) > 0;
          btn.classList.toggle('has-live', live);
        }
      }

      if (summary.runningTotal > 0) {
        if (tickTimer === null) {
          tickTimer = setInterval(function () {
            renderPopout();
          }, 1000);
        }
      } else if (tickTimer !== null) {
        clearInterval(tickTimer);
        tickTimer = null;
      }
    }

    function schedulePopoutRender() {
      if (renderScheduled) return;
      renderScheduled = true;
      const run = function () {
        renderScheduled = false;
        renderPopout();
      };
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
      else setTimeout(run, 16);
    }

    async function loadPopoutTraces(entityId) {
      if (!entityId || !wisp.mindTrace) return;
      try {
        const res = wisp.unwrap(await api.chat.recentTraces(entityId, 80));
        wisp.mindTrace.hydrate(entityId, res && Array.isArray(res.turns) ? res.turns : []);
      } catch {
        /* 保持已有内容 */
      }
      renderPopout();
    }

    async function loadPopoutEntities() {
      if (!selectNode) return;
      try {
        const data = wisp.unwrap(await api.entities.list());
        const list = (data && Array.isArray(data.entities) ? data.entities : []).filter(function (e) {
          return e && e.status !== 'deleting';
        });
        wisp.clear(selectNode);
        if (list.length === 0) {
          const opt = wisp.el('option', null, '暂无伙伴');
          opt.value = '';
          selectNode.appendChild(opt);
          selectedId = '';
          renderPopout();
          return;
        }
        let found = false;
        for (const entity of list) {
          const id = String(entity.entityId || entity.id || '');
          const opt = wisp.el('option', null, String(entity.displayName || id));
          opt.value = id;
          selectNode.appendChild(opt);
          if (id === selectedId) found = true;
        }
        if (!found) {
          selectedId = String(list[0].entityId || list[0].id || '');
        }
        selectNode.value = selectedId;
        await loadPopoutTraces(selectedId);
      } catch {
        renderPopout();
      }
    }

    if (selectNode) {
      selectNode.addEventListener('change', function () {
        selectedId = String(selectNode.value || '');
        void loadPopoutTraces(selectedId);
      });
    }
    if (filtersNode) {
      const buttons = filtersNode.querySelectorAll('.mind-filter-btn');
      for (const btn of buttons) {
        btn.addEventListener('click', function () {
          trackFilter = btn.getAttribute('data-track') || 'all';
          renderPopout();
        });
      }
    }
    if (pinBtn) {
      pinBtn.addEventListener('click', async function () {
        try {
          const res = wisp.unwrap(await api.desktop.setWindowPin(!pinned));
          pinned = Boolean(res && res.pinned);
          syncPinUi();
        } catch (err) {
          wisp.toast('切换置顶失败：' + wisp.formatError(err), { kind: 'danger' });
        }
      });
    }
    if (refreshBtn) {
      refreshBtn.addEventListener('click', function () {
        void loadPopoutEntities();
      });
    }

    if (wisp.mindTrace) {
      wisp.mindTrace.onChange(function (changedEntityId) {
        if (changedEntityId === selectedId) schedulePopoutRender();
      });
      wisp.mindTrace.onFocusEntity(function (entityId) {
        if (!entityId) return;
        selectedId = entityId;
        if (selectNode) selectNode.value = entityId;
        void loadPopoutTraces(entityId);
      });
    }

    syncPinUi();
    await refreshDesktopState();
    await loadPopoutEntities();
  }

  /** 启动。 */
  async function bootstrap() {
    applyPlatformClass();
    paintIconPlaceholders();
    initTheme();
    bindRail();
    bindTitlebar();
    bindHotkeys();

    // 顶栏订阅：只读 store，不碰任何 view-*.js（并发任务 owner 在那边）
    store.on('view', renderTitlebarCrumb);
    store.on('selectedEntityId', renderTitlebarCrumb);
    store.on('selectedGroupId', renderTitlebarCrumb);
    store.on('groups', renderTitlebarCrumb);
    // `entities` 同时影响面包屑（选中伙伴改名）与在玩胶囊（title 里的伙伴名）
    store.on('entities', function () {
      renderTitlebarCrumb();
      renderTitlebarPlay(store.get('entityPlayMap'));
    });
    store.on('entityPlayMap', renderTitlebarPlay);
    // 首帧先画一次：`showView('companions')` 落到与初始值相同的 view 上时
    // store 不会触发订阅（Object.is 短路），只靠订阅会留下空面包屑。
    paintTitlebar();

    // 各视图先建结构（此时不拉数据）
    for (const name of Object.keys(views)) {
      const controller = views[name];
      if (controller && typeof controller.mount === 'function') {
        try {
          controller.mount();
        } catch (err) {
          console.error('[app] 视图挂载失败', name, err);
        }
      }
    }

    // 桥没注入就到此为止：没有任何 IPC 能通，继续拉数据只会刷一堆
    // `Cannot read properties of undefined`。
    if (!bridgeAvailable()) {
      const lamp = wisp.maybeById('lifecycle');
      if (lamp) {
        lamp.textContent = '桥未注入';
        lamp.className = 'rail-lamp is-bad';
        lamp.title = 'preload 未加载，界面无法与内核通信';
      }
      const host = wisp.maybeById('banner-host');
      if (host) {
        const banner = wisp.el('div', 'banner is-halt');
        const icon = wisp.el('span', 'banner-icon');
        icon.appendChild(wisp.svgIcon('warning'));
        const text = wisp.el('div', 'banner-text');
        wisp.append(text, [
          wisp.el('div', 'banner-title', '预加载桥未注入'),
          wisp.el(
            'div',
            'banner-detail',
            '页面拿不到 window.wisp，无法与内核通信。请确认 dist/desktop/preload.cjs 存在，' +
              '并通过 npm run ui 启动，而不是直接打开 index.html。',
          ),
        ]);
        wisp.append(banner, [icon, text]);
        host.appendChild(banner);
      }
      showView('companions');
      return;
    }

    // 订阅生命周期
    try {
      api.desktop.onState(function (snapshot) {
        applyState(snapshot);
      });
    } catch (err) {
      console.error('[app] 订阅状态失败', err);
    }

    // 全局订阅实时思绪流（主窗口与独立小窗共用同一份客户端内存缓存）
    try {
      api.chat.onTrace(function (traceEvent) {
        if (wisp.mindTrace && typeof wisp.mindTrace.applyEvent === 'function') {
          wisp.mindTrace.applyEvent(traceEvent);
        }
      });
    } catch (err) {
      console.error('[app] 订阅思绪流失败', err);
    }

    // 全局订阅群聊与主动私聊实时事件
    try {
      api.chat.onGroupEvent(function (groupEvent) {
        if (wisp.groupEvents && typeof wisp.groupEvents.emit === 'function') {
          wisp.groupEvents.emit(groupEvent);
        }
      });
    } catch (err) {
      console.error('[app] 订阅群聊事件失败', err);
    }

    // 独立思绪小窗模式（`#mind-popout` 或 `#mind-popout:<entityId>`）：
    // 只挂载轻量思绪监视壳，不抢占主聊天布局与轮询。
    const rawHash =
      typeof global.location === 'object' && global.location && typeof global.location.hash === 'string'
        ? global.location.hash
        : '';
    if (rawHash === '#mind-popout' || rawHash.indexOf('#mind-popout:') === 0) {
      await bootstrapMindPopout(rawHash);
      return;
    }

    await refreshDesktopState();

    // refreshDesktopState 返回后立即同步激活首屏并打开 onKernelReady 门禁（中间不夹 await），
    // 确保不会漏接后续真实的 starting → ready 迁移，也不与首次 onEnter() 撞车。
    bootstrapped = true;
    showView('companions');

    // 服务商预设非阻塞后台预载，不再串行阻塞首屏「陪伴」视图展示与首次拉取。
    try {
      const presetsView = views['providers'];
      if (presetsView && typeof presetsView.loadPresets === 'function') {
        const presetsPending = presetsView.loadPresets();
        if (presetsPending && typeof presetsPending.catch === 'function') {
          presetsPending.catch(function (err) {
            console.error('[app] 预载预设失败', err);
          });
        }
      }
    } catch (err) {
      console.error('[app] 预载预设失败', err);
    }
  }

  // DOM 就绪后启动（脚本是 defer，此时 DOM 已解析完，保险起见再判一次）
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bootstrap);
  } else {
    bootstrap();
  }
})(window);
