/**
 * 插件管理视图（Wave 4 T4.2）：已安装外部插件列表 + 启停开关 + Schema 驱动配置表单。
 *
 * 硬安全约束：
 *   - 零 `innerHTML`：所有文案、错误与诊断一律走 `textContent` / `wisp.el`
 *   - 零直接接触 `window.wisp`：所有调用经 `wisp.api.plugins.*`
 *   - `writeOnly: true` 密钥字段：渲染 `<input type="password">`，永不预填密钥或掩码到
 *     `input.value`；留空提交时回传 `'********'` 让内核保留既有 `$secretRef`；提交或关闭抽屉后立即清空输入
 */
(function (global) {
  'use strict';

  const wisp = (global.__wisp = global.__wisp || {});
  const { el, attrs, append, clear } = wisp;

  const STATE_META = {
    active: { label: '运行中', cls: 'is-active' },
    disabled: { label: '已停用', cls: 'is-disabled' },
    error: { label: '异常', cls: 'is-error' },
    incompatible: { label: '版本不兼容', cls: 'is-warn' },
    'invalid-config': { label: '配置无效', cls: 'is-warn' },
  };

  const state = {
    /** @type {any[]} */
    plugins: [],
    /** @type {Record<string, { text: string, kind: string }>} */
    cardNotes: {},
    /** 当前正在配置的插件对象 */
    /** @type {any|null} */
    configuringPlugin: null,
    /** 当前打开的 Schema 表单句柄 */
    /** @type {{ element: HTMLElement, collect: () => Record<string, any>, clearSecrets: () => void }|null} */
    activeForm: null,
    /** 是否正在刷新列表 */
    loading: false,
  };

  // -------------------------------------------------------------------------
  // 提示工具
  // -------------------------------------------------------------------------

  function safeToast(message, options) {
    try {
      if (typeof global.requestAnimationFrame === 'function' && typeof wisp.toast === 'function') {
        wisp.toast(message, options);
      }
    } catch {
      /* 测试环境可能缺少完整浏览器定时原语，忽略 toast 动画错误 */
    }
  }

  function setListMessage(text, kind) {
    const node = wisp.maybeById('plugins-message');
    if (!node) return;
    node.textContent = text || '';
    node.className = 'message' + (kind ? ' ' + kind : '');
  }

  function setFormStatus(text, kind) {
    const node = wisp.maybeById('plugin-form-status');
    if (!node) return;
    node.textContent = text || '';
    node.className = 'hint' + (kind ? ' ' + kind : '');
  }

  function setCardNote(pkg, text, kind) {
    state.cardNotes[pkg] = { text: text || '', kind: kind || '' };
  }

  // Schema 驱动表单生成器已抽提到 ui-core.js（wisp.renderSchemaForm），
  // 插件配置抽屉与「游玩」Tab 的实体配置区共用同一套渲染与收集逻辑。
  const renderSchemaForm = wisp.renderSchemaForm;

  // -------------------------------------------------------------------------
  // 列表渲染
  // -------------------------------------------------------------------------

  function stateBadgeInfo(pluginState) {
    return STATE_META[pluginState] || { label: String(pluginState || '未知'), cls: 'is-disabled' };
  }

  function hasConfigUi(plugin) {
    return (
      plugin &&
      plugin.configSchema !== null &&
      typeof plugin.configSchema === 'object'
    );
  }

  function renderPlugins() {
    const list = wisp.maybeById('plugins-list');
    if (!list) return;
    clear(list);

    if (state.plugins.length === 0) {
      const li = el('li', 'is-empty');
      li.textContent = '还没有已安装的外部插件。可通过 CLI 安装插件包后回到这里启用与配置。';
      list.appendChild(li);
      return;
    }

    for (const plugin of state.plugins) {
      list.appendChild(renderPluginCard(plugin));
    }
  }

  function renderPluginCard(plugin) {
    const pkg = String(plugin.package || '');
    const li = el('li', 'plugin-card');
    attrs(li, {
      'data-plugin-package': pkg,
      'data-plugin-state': String(plugin.state || ''),
    });

    const head = el('div', 'plugin-head');
    const titleWrap = el('div', 'plugin-title-wrap');
    titleWrap.appendChild(el('span', 'plugin-name', String(plugin.displayName || pkg)));
    if (plugin.version) {
      titleWrap.appendChild(el('span', 'plugin-version', 'v' + String(plugin.version)));
    }

    const badges = el('div', 'plugin-badges');
    if (plugin.category) {
      const catBadge = el('span', 'plugin-badge is-category', String(plugin.category));
      attrs(catBadge, { 'data-role': 'plugin-category' });
      badges.appendChild(catBadge);
    }
    const badgeInfo = stateBadgeInfo(plugin.state);
    const stateBadge = el('span', 'plugin-badge ' + badgeInfo.cls, badgeInfo.label);
    attrs(stateBadge, {
      'data-role': 'plugin-state',
      'data-state': String(plugin.state || ''),
    });
    badges.appendChild(stateBadge);

    append(head, [titleWrap, badges]);
    li.appendChild(head);

    const pkgLine =
      plugin.pluginId && plugin.pluginId !== pkg
        ? pkg + '　·　ID: ' + String(plugin.pluginId)
        : pkg;
    li.appendChild(el('div', 'plugin-pkg', pkgLine));

    if (plugin.description) {
      li.appendChild(el('p', 'plugin-desc', String(plugin.description)));
    }

    const diagnostics = Array.isArray(plugin.diagnostics) ? plugin.diagnostics : [];
    if (plugin.errorCode || plugin.errorMessage || diagnostics.length > 0) {
      const errBox = el('div', 'plugin-error');
      attrs(errBox, { 'data-role': 'plugin-error' });
      const errHeadline = [
        plugin.errorCode ? '[' + String(plugin.errorCode) + ']' : '',
        plugin.errorMessage ? String(plugin.errorMessage) : '',
      ]
        .filter(Boolean)
        .join(' ');
      if (errHeadline) {
        errBox.appendChild(el('div', null, errHeadline));
      }
      if (diagnostics.length > 0) {
        const diagList = el('ul', 'plugin-diagnostics');
        for (const diag of diagnostics) {
          const pathText = diag && diag.path ? String(diag.path) : '/';
          const msgText = diag && diag.message ? String(diag.message) : '';
          diagList.appendChild(el('li', null, pathText + ': ' + msgText));
        }
        errBox.appendChild(diagList);
      }
      li.appendChild(errBox);
    }

    // 非阻断告警：插件照常运行，但有配置项在启动期被内核忽略了。
    // 刻意与上面的 plugin-error 分开渲染、用不同 class —— 混在一起会让人
    // 以为插件坏了，实际只是「旧键被忽略，重新保存即可清理」。
    const warnings = Array.isArray(plugin.warnings) ? plugin.warnings : [];
    if (warnings.length > 0) {
      const warnBox = el('div', 'plugin-warnings');
      attrs(warnBox, { 'data-role': 'plugin-warnings' });
      const keys = warnings
        .map(function (w) {
          return w && w.key ? String(w.key) : '';
        })
        .filter(Boolean);
      if (keys.length > 0) {
        warnBox.appendChild(
          el(
            'div',
            null,
            '已忽略未识别/废弃配置项：' + keys.join('、') + '；重新保存配置后将自动清理',
          ),
        );
      }
      li.appendChild(warnBox);
    }

    const actions = el('div', 'plugin-actions');

    const isEnabled = plugin.enabled === true;
    const toggleBtn = el('button', isEnabled ? 'btn' : 'btn primary', isEnabled ? '停用' : '启用');
    attrs(toggleBtn, {
      type: 'button',
      'data-action': isEnabled ? 'disable' : 'enable',
      'data-package': pkg,
    });
    toggleBtn.addEventListener('click', function () {
      togglePlugin(plugin, toggleBtn);
    });
    actions.appendChild(toggleBtn);

    if (hasConfigUi(plugin)) {
      const cfgBtn = el('button', 'btn', '配置');
      attrs(cfgBtn, {
        type: 'button',
        'data-action': 'configure',
        'data-package': pkg,
      });
      cfgBtn.addEventListener('click', function () {
        openConfigDrawer(plugin);
      });
      actions.appendChild(cfgBtn);
    }

    li.appendChild(actions);

    const note = state.cardNotes[pkg];
    const noteNode = el('div', 'plugin-note' + (note && note.kind ? ' ' + note.kind : ''), note ? note.text : '');
    li.appendChild(noteNode);

    return li;
  }

  // -------------------------------------------------------------------------
  // 操作：启停与配置抽屉
  // -------------------------------------------------------------------------

  async function togglePlugin(plugin, button) {
    const pkg = String(plugin.package || '');
    const turningOn = plugin.enabled !== true;
    button.disabled = true;
    setListMessage((turningOn ? '正在启用 ' : '正在停用 ') + (plugin.displayName || pkg) + '…', '');
    setCardNote(pkg, turningOn ? '正在启用…' : '正在停用…', '');

    try {
      const res = turningOn
        ? await wisp.api.plugins.enable(pkg)
        : await wisp.api.plugins.disable(pkg);
      const data = wisp.unwrap(res);
      const updated = data && data.plugin ? data.plugin : null;
      const doneText = turningOn ? '已启用' : '已停用';
      if (updated && updated.state !== 'active' && turningOn) {
        const warnText = '已启用但当前状态：' + stateBadgeInfo(updated.state).label;
        setCardNote(pkg, warnText, 'is-error');
        setListMessage(warnText, 'is-error');
        safeToast(warnText, { kind: 'warn' });
      } else {
        setCardNote(pkg, doneText, 'is-ok');
        setListMessage((plugin.displayName || pkg) + ' ' + doneText, 'is-ok');
        safeToast((plugin.displayName || pkg) + ' ' + doneText, { kind: 'ok' });
      }
      await refreshPlugins();
    } catch (err) {
      const errText = (turningOn ? '启用失败：' : '停用失败：') + wisp.formatError(err);
      setCardNote(pkg, errText, 'is-error');
      setListMessage(errText, 'is-error');
      safeToast(errText, { kind: 'danger' });
      renderPlugins();
    } finally {
      button.disabled = false;
    }
  }

  async function openConfigDrawer(plugin) {
    state.configuringPlugin = plugin;
    const title = wisp.maybeById('plugin-form-title');
    if (title) {
      title.textContent = '配置插件 · ' + String(plugin.displayName || plugin.package || '');
    }
    const meta = wisp.maybeById('plugin-form-meta');
    if (meta) {
      meta.textContent =
        String(plugin.package || '') +
        (plugin.version ? ' · v' + String(plugin.version) : '');
    }

    let acpProfiles = Array.isArray(wisp.store.get('acpProfiles'))
      ? wisp.store.get('acpProfiles')
      : [];
    if (
      wisp.api &&
      wisp.api.providers &&
      typeof wisp.api.providers.acpList === 'function'
    ) {
      try {
        const acpData = wisp.unwrap(await wisp.api.providers.acpList());
        if (acpData && Array.isArray(acpData.profiles)) {
          acpProfiles = acpData.profiles;
          wisp.store.set('acpProfiles', acpProfiles);
        }
      } catch {
        /* 拉取失败不阻断插件配置抽屉打开 */
      }
    }

    if (state.configuringPlugin !== plugin) return;

    const host = wisp.maybeById('plugin-form-fields');
    if (host) {
      clear(host);
      state.activeForm = renderSchemaForm(plugin.configSchema, plugin.config, { acpProfiles });
      host.appendChild(state.activeForm.element);
    }

    setFormStatus('');

    const mask = wisp.maybeById('plugin-drawer-mask');
    const drawer = wisp.maybeById('plugin-drawer');
    if (mask) mask.classList.add('is-in');
    if (drawer) {
      drawer.classList.add('is-in');
      drawer.setAttribute('aria-hidden', 'false');
    }
  }

  function closeConfigDrawer() {
    if (state.activeForm && typeof state.activeForm.clearSecrets === 'function') {
      state.activeForm.clearSecrets();
    }
    state.configuringPlugin = null;
    state.activeForm = null;

    const host = wisp.maybeById('plugin-form-fields');
    if (host) clear(host);
    setFormStatus('');

    const mask = wisp.maybeById('plugin-drawer-mask');
    const drawer = wisp.maybeById('plugin-drawer');
    if (mask) mask.classList.remove('is-in');
    if (drawer) {
      drawer.classList.remove('is-in');
      drawer.setAttribute('aria-hidden', 'true');
    }
  }

  async function submitConfigForm(event) {
    if (event && typeof event.preventDefault === 'function') {
      event.preventDefault();
    }
    const plugin = state.configuringPlugin;
    const formHandle = state.activeForm;
    if (!plugin || !formHandle) return;

    let nextConfig;
    try {
      nextConfig = formHandle.collect();
    } catch (err) {
      setFormStatus(wisp.formatError(err), 'is-error');
      return;
    }

    const submit = wisp.maybeById('plg-submit');
    if (submit) submit.disabled = true;
    setFormStatus('正在保存配置…', '');

    try {
      const res = await wisp.api.plugins.configure(String(plugin.package || ''), nextConfig);
      wisp.unwrap(res);
      formHandle.clearSecrets();
      const pkg = String(plugin.package || '');
      setCardNote(pkg, '配置已保存', 'is-ok');
      setListMessage((plugin.displayName || pkg) + ' 配置已保存', 'is-ok');
      safeToast('插件配置已保存', { kind: 'ok' });
      await refreshPlugins();
      closeConfigDrawer();
    } catch (err) {
      setFormStatus('保存失败：' + wisp.formatError(err), 'is-error');
    } finally {
      if (submit) submit.disabled = false;
    }
  }

  // -------------------------------------------------------------------------
  // 数据加载
  // -------------------------------------------------------------------------

  async function refreshPlugins() {
    if (state.loading) return state.plugins;
    state.loading = true;
    try {
      const data = wisp.unwrap(await wisp.api.plugins.list());
      const plugins = data && Array.isArray(data.plugins) ? data.plugins : [];
      state.plugins = plugins;
      wisp.store.set('plugins', plugins);
      renderPlugins();
      return plugins;
    } catch (err) {
      setListMessage('加载插件列表失败：' + wisp.formatError(err), 'is-error');
      renderPlugins();
      return state.plugins;
    } finally {
      state.loading = false;
    }
  }

  // -------------------------------------------------------------------------
  // 事件绑定
  // -------------------------------------------------------------------------

  function bindEvents() {
    const refreshBtn = wisp.maybeById('plugins-refresh');
    if (refreshBtn) {
      refreshBtn.addEventListener('click', function () {
        refreshBtn.disabled = true;
        refreshPlugins().finally(function () {
          refreshBtn.disabled = false;
        });
      });
    }

    const form = wisp.maybeById('plugin-config-form');
    if (form) {
      form.addEventListener('submit', submitConfigForm);
    }

    const cancelBtn = wisp.maybeById('plg-cancel');
    if (cancelBtn) {
      cancelBtn.addEventListener('click', closeConfigDrawer);
    }

    const closeBtn = wisp.maybeById('plg-close');
    if (closeBtn) {
      closeBtn.addEventListener('click', closeConfigDrawer);
    }

    const mask = wisp.maybeById('plugin-drawer-mask');
    if (mask) {
      mask.addEventListener('click', closeConfigDrawer);
    }
  }

  // -------------------------------------------------------------------------
  // 注册视图
  // -------------------------------------------------------------------------

  wisp.registerView('plugins', {
    mount() {
      bindEvents();
      renderPlugins();
    },
    onEnter() {
      return refreshPlugins();
    },
    refreshPlugins,
    renderSchemaForm,
    openConfigDrawer,
    closeConfigDrawer,
  });
})(window);
