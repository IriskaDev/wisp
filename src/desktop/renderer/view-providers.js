/**
 * 模型服务商视图：2 列卡片网格 + 右侧配置抽屉。
 *
 * 几条测不动但很硬的约束（`E4` / `E16` 会逐条验）：
 *   - `#pf-preset` 下拉必须保留，且与顶部芯片墙双向联动；
 *   - 卡片上要有精确文本为「拉取模型」的独立按钮，不能只藏在抽屉里；
 *   - 已配置密钥的卡片文案要含「密钥已配置」；
 *   - 保存成功写「已创建」或「已保存」，切换预设写含「基址」的提示；
 *   - 提交/取消后密钥输入框与明文确认勾选必须清空；
 *   - 全文件零 `innerHTML`：插件提供的名字与登录链接同样只走 `textContent`。
 */
(function (global) {
  'use strict';

  const wisp = (global.__wisp = global.__wisp || {});
  const { el, attrs, append, clear } = wisp;

  /**
   * 两阶段登录的轮询间隔与全局上限。
   *
   * 条件式串行 `setTimeout`（不是 `setInterval`）：上一轮的 `get` 没回来就
   * 不会再排下一轮，避免请求堆积。上限兜住「插件后台轮询已经死了但状态
   * 永远停在 pending」的情况，超时后停表并提示用户手动重试。
   */
  const AUTH_POLL_INTERVAL_MS = 1500;
  const AUTH_POLL_MAX_ATTEMPTS = 200;

  const state = {
    /** @type {any[]} */
    providers: [],
    /** @type {any[]} */
    presets: [],
    /** 已注册协议（内置 + 插件） */
    /** @type {any[]} */
    protocols: [],
    /** 抽屉是否打开 */
    open: false,
    /** 编辑中的 providerId；null 表示新建 */
    editingId: null,
    /** 编辑中的版本号（乐观锁） */
    editingVersion: null,
    /** 抽屉里当前选中的预设 id */
    selectedPresetId: '',
    /** 最近一次拉到的模型 */
    /** @type {any[]} */
    fetchedModels: [],
    /** 每张卡片的临时提示：providerId -> { text, kind } */
    /** @type {Record<string, {text: string, kind: string}>} */
    cardNotes: {},
    /** 登录轮询句柄：providerId -> { timer, seq, attempts } */
    /** @type {Map<string, any>} */
    authPolls: new Map(),
    /** 外部 CLI / ACP 代理列表 */
    /** @type {any[]} */
    acpProfiles: [],
    /** @type {Record<string, {text: string, kind: string}>} */
    acpNotes: {},
    /** 当前编辑中的 ACP 配置（null 表示新增自定义） */
    /** @type {any|null} */
    editingAcp: null,
  };

  // -------------------------------------------------------------------------
  // 卡片网格
  // -------------------------------------------------------------------------

  function renderGrid() {
    const list = wisp.byId('provider-list');
    clear(list);

    const query = String((wisp.maybeById('provider-search') || {}).value || '').trim().toLowerCase();
    const items = state.providers.filter(function (provider) {
      if (!query) return true;
      return (
        String(provider.displayName || '').toLowerCase().includes(query) ||
        String(provider.baseUrl || '').toLowerCase().includes(query) ||
        String(provider.id || '').toLowerCase().includes(query)
      );
    });

    if (items.length === 0) {
      const li = el('li', 'list-empty');
      li.appendChild(
        el('p', 'empty-hint', state.providers.length === 0
          ? '还没有接模型服务商。点右上角「新增」接入第一个。'
          : '没有匹配的服务商'),
      );
      list.appendChild(li);
      return;
    }

    for (const provider of items) {
      list.appendChild(renderCard(provider));
    }
  }

  function renderCard(provider) {
    const isPlugin = provider.source === 'plugin';
    const li = el('li', 'provider-card' + (isPlugin ? ' is-plugin' : ''));

    const head = el('div', 'provider-head');
    head.appendChild(el('span', 'provider-name', String(provider.displayName || provider.id)));
    head.appendChild(
      el('span', 'provider-proto', String(isPlugin ? '插件' : provider.protocol || '')),
    );
    if (isPlugin && provider.pluginId) {
      head.appendChild(el('span', 'provider-badge', '插件提供 · ' + String(provider.pluginId)));
    }
    li.appendChild(head);

    if (isPlugin) {
      li.appendChild(renderPluginBody(provider));
    } else {
      li.appendChild(renderConfiguredBody(provider));
    }

    const note = state.cardNotes[provider.id];
    const noteNode = el(
      'div',
      'provider-note' + (note ? ' ' + note.kind : ''),
      note ? note.text : '',
    );
    li.appendChild(noteNode);

    return li;
  }

  /** 配置型服务商：原有信息与操作全部保持不变。 */
  function renderConfiguredBody(provider) {
    const body = el('div', 'provider-card-body');

    body.appendChild(el('div', 'provider-url', String(provider.baseUrl || '')));

    const meta = el('div', 'provider-meta');
    // 已配置密钥的文案必须含「密钥已配置」—— E4 会匹配这条；
    // 掩码取 `secret.mask`，投影层已把它做成不可逆的短串。
    const secret = provider.secret && typeof provider.secret === 'object' ? provider.secret : null;
    if (secret && secret.configured === true) {
      const mask = typeof secret.mask === 'string' && secret.mask !== '' ? secret.mask : '••••';
      meta.appendChild(el('span', null, '密钥已配置 ' + mask));
    } else {
      meta.appendChild(el('span', null, '未配置密钥'));
    }
    const refs = Array.isArray(provider.referencedBy) ? provider.referencedBy : [];
    if (refs.length > 0) {
      meta.appendChild(el('span', null, '被 ' + refs.length + ' 个实体引用'));
    }
    const freshness = provider.modelsFetchedAtMs
      ? '模型 ' + wisp.relativeTime(new Date(provider.modelsFetchedAtMs).toISOString()) + '拉取'
      : '';
    if (freshness) meta.appendChild(el('span', null, freshness));
    body.appendChild(meta);

    if (provider.protocolAvailable === false) {
      body.appendChild(
        el(
          'div',
          'provider-warn',
          '协议插件未启用，请前往插件管理启用或更换协议（' + String(provider.protocol) + '）',
        ),
      );
    }

    const actions = el('div', 'provider-actions');

    const edit = el('button', 'btn', '编辑');
    attrs(edit, { type: 'button' });
    edit.addEventListener('click', function () {
      openDrawer(provider);
    });
    actions.appendChild(edit);

    // 卡片上独立的「拉取模型」按钮 —— E4 要求这段文本精确存在
    const fetchBtn = el('button', 'btn', '拉取模型');
    attrs(fetchBtn, { type: 'button' });
    fetchBtn.addEventListener('click', function () {
      fetchForCard(provider, fetchBtn);
    });
    actions.appendChild(fetchBtn);

    const testBtn = el('button', 'btn', '测试连通');
    attrs(testBtn, { type: 'button' });
    testBtn.addEventListener('click', function () {
      testForCard(provider, testBtn);
    });
    actions.appendChild(testBtn);

    const remove = el('button', 'btn ghost', '删除');
    attrs(remove, { type: 'button' });
    remove.addEventListener('click', async function () {
      const confirmed = await wisp.confirm({
        title: '删除这个服务商？',
        body: '引用它的实体将失去模型，需要重新配置。',
        confirmText: '删除',
        danger: true,
      });
      if (!confirmed) return;
      try {
        wisp.unwrap(
          await wisp.api.providers.delete({
            providerId: provider.id,
            expectedVersion: provider.version,
          }),
        );
        wisp.toast('已删除', { kind: 'ok' });
        await loadProviders();
      } catch (err) {
        setCardNote(provider.id, wisp.formatError(err), 'is-error');
        renderGrid();
      }
    });
    actions.appendChild(remove);

    body.appendChild(actions);
    return body;
  }

  const AUTH_LABELS = {
    'not-applicable': '无需鉴权',
    unauthenticated: '未登录',
    pending: '登录中…',
    authenticated: '已登录',
    expired: '已过期',
    error: '认证异常',
  };

  const AUTH_CLASSES = {
    'not-applicable': '',
    unauthenticated: 'is-warn',
    pending: 'is-warn',
    authenticated: 'is-ok',
    expired: 'is-warn',
    error: 'is-error',
  };

  /** 插件 Provider：认证态、动态操作按钮，无编辑/删除。 */
  function renderPluginBody(provider) {
    const body = el('div', 'provider-card-body');
    const auth = provider.auth && typeof provider.auth === 'object' ? provider.auth : null;
    const authState = auth && typeof auth.state === 'string' ? auth.state : 'not-applicable';

    const meta = el('div', 'provider-meta');
    meta.appendChild(
      el(
        'span',
        'provider-auth ' + (AUTH_CLASSES[authState] || ''),
        AUTH_LABELS[authState] || String(authState),
      ),
    );
    if (auth && typeof auth.accountLabel === 'string' && auth.accountLabel !== '') {
      meta.appendChild(el('span', 'provider-account', String(auth.accountLabel)));
    }
    if (auth && typeof auth.message === 'string' && auth.message !== '') {
      meta.appendChild(el('span', null, String(auth.message)));
    }
    const models = provider.modelsCache && Array.isArray(provider.modelsCache.models)
      ? provider.modelsCache.models
      : [];
    meta.appendChild(el('span', null, '模型 ' + models.length + ' 个'));
    body.appendChild(meta);

    const actions = el('div', 'provider-actions');

    // 未登录 / 已过期 / 认证异常 → 登录
    if (authState === 'unauthenticated' || authState === 'expired' || authState === 'error') {
      const login = el('button', 'btn primary', '登录');
      attrs(login, { type: 'button' });
      login.addEventListener('click', function () {
        startLogin(provider, login);
      });
      actions.appendChild(login);
    }

    // 登录中 → 取消登录 + 可复制链接
    if (authState === 'pending') {
      const cancel = el('button', 'btn', '取消登录');
      attrs(cancel, { type: 'button' });
      cancel.addEventListener('click', function () {
        cancelLogin(provider);
      });
      actions.appendChild(cancel);
    }

    // 已登录 → 退出登录 + 刷新模型 + 测试连接
    if (authState === 'authenticated') {
      const logout = el('button', 'btn ghost', '退出登录');
      attrs(logout, { type: 'button' });
      logout.addEventListener('click', async function () {
        const confirmed = await wisp.confirm({
          title: '退出登录？',
          body: '退出后该服务商需要重新登录才能继续使用。',
          confirmText: '退出登录',
          danger: true,
        });
        if (!confirmed) return;
        try {
          wisp.unwrap(await wisp.api.providers.authLogout(provider.id));
          setCardNote(provider.id, '已退出登录', '');
          wisp.toast('已退出登录', { kind: 'ok' });
          await loadProviders();
        } catch (err) {
          setCardNote(provider.id, wisp.formatError(err), 'is-error');
          renderGrid();
        }
      });
      actions.appendChild(logout);

      const fetchBtn = el('button', 'btn', '刷新模型');
      attrs(fetchBtn, { type: 'button' });
      fetchBtn.addEventListener('click', function () {
        fetchForCard(provider, fetchBtn);
      });
      actions.appendChild(fetchBtn);

      const testBtn = el('button', 'btn', '测试连接');
      attrs(testBtn, { type: 'button' });
      testBtn.addEventListener('click', function () {
        testForCard(provider, testBtn);
      });
      actions.appendChild(testBtn);
    }

    // 始终提供前往插件设置
    const goto = el('button', 'btn ghost', '前往插件设置');
    attrs(goto, { type: 'button' });
    goto.addEventListener('click', function () {
      // `wisp.showView` 是 app.js 暴露的唯一视图切换入口（没有通用动作通道）。
      if (typeof wisp.showView === 'function') wisp.showView('plugins');
    });
    actions.appendChild(goto);

    body.appendChild(actions);

    // 登录中的可复制链接：只渲染成纯文本，不做外链元素
    if (authState === 'pending' && auth && typeof auth.authUrl === 'string' && auth.authUrl !== '') {
      const linkText = truncateMiddle(String(auth.authUrl), 72);
      const row = el('div', 'provider-actions');
      row.appendChild(el('span', 'provider-auth-link', linkText));
      const copy = el('button', 'btn ghost', '复制链接');
      attrs(copy, { type: 'button' });
      copy.addEventListener('click', async function () {
        const ok = await wisp.copyText(String(auth.authUrl));
        wisp.toast(ok ? '已复制登录链接' : '复制失败', { kind: ok ? 'ok' : 'danger' });
      });
      row.appendChild(copy);
      body.appendChild(row);
    }

    return body;
  }

  function truncateMiddle(text, max) {
    if (text.length <= max) return text;
    const half = Math.floor((max - 3) / 2);
    return text.slice(0, half) + '…' + text.slice(text.length - half);
  }

  // -------------------------------------------------------------------------
  // 登录状态轮询（条件式串行 setTimeout）
  // -------------------------------------------------------------------------

  function stopAuthPoll(providerId) {
    const poll = state.authPolls.get(providerId);
    if (!poll) return;
    if (poll.timer !== null) clearTimeout(poll.timer);
    poll.timer = null;
    // seq 递增让已经发出的那一轮回包被丢弃
    poll.seq += 1;
    state.authPolls.delete(providerId);
  }

  function stopAllAuthPolls() {
    for (const providerId of Array.from(state.authPolls.keys())) {
      stopAuthPoll(providerId);
    }
  }

  async function startLogin(provider, button) {
    button.disabled = true;
    setCardNote(provider.id, '正在准备登录…', '');
    renderGrid();
    try {
      const result = wisp.unwrap(await wisp.api.providers.authLogin(provider.id));
      const status = result && typeof result.status === 'string' ? result.status : 'pending';
      if (status === 'authenticated') {
        setCardNote(provider.id, '已登录', 'is-ok');
        await loadProviders();
        return;
      }
      const opened = result && result.opened === true;
      setCardNote(
        provider.id,
        opened
          ? '已在浏览器中打开登录页，完成后会自动刷新'
          : '请复制下方登录链接在浏览器中打开，完成后会自动刷新',
        '',
      );
      // 无论打开成功与否都开始轮询：认证态由插件后台决定，与浏览器是谁打开的无关
      scheduleAuthPoll(provider.id, 0);
      await loadProviders();
    } catch (err) {
      setCardNote(provider.id, wisp.formatError(err), 'is-error');
      renderGrid();
    } finally {
      button.disabled = false;
    }
  }

  function scheduleAuthPoll(providerId, seq) {
    stopAuthPoll(providerId);
    const poll = { timer: null, seq: seq + 1, attempts: 0 };
    state.authPolls.set(providerId, poll);
    tickAuthPoll(providerId, poll);
  }

  function tickAuthPoll(providerId, poll) {
    if (state.authPolls.get(providerId) !== poll) return;
    if (poll.attempts >= AUTH_POLL_MAX_ATTEMPTS) {
      stopAuthPoll(providerId);
      setCardNote(providerId, '登录等待超时，可重新点击登录', 'is-error');
      renderGrid();
      return;
    }
    poll.timer = setTimeout(async function () {
      poll.timer = null;
      if (state.authPolls.get(providerId) !== poll) return;
      poll.attempts += 1;
      const mySeq = poll.seq;
      let next = null;
      try {
        const data = wisp.unwrap(await wisp.api.providers.get(providerId));
        next = data && data.provider ? data.provider : null;
      } catch (err) {
        // 单次失败不终止轮询：后台登录可能只是状态还没写进去
        if (state.authPolls.get(providerId) !== poll) return;
        setCardNote(providerId, '轮询登录状态失败：' + wisp.formatError(err), 'is-error');
      }
      // 回包过期（用户已取消 / 已离开页签）就丢弃
      if (state.authPolls.get(providerId) !== poll || poll.seq !== mySeq) return;

      if (next !== null) {
        const authState = next.auth && typeof next.auth.state === 'string' ? next.auth.state : '';
        replaceProviderInState(next);
        renderGrid();
        if (authState === 'authenticated') {
          stopAuthPoll(providerId);
          setCardNote(providerId, '登录成功，正在刷新模型…', 'is-ok');
          await refreshModelsAfterLogin(providerId);
          return;
        }
        if (authState === 'error' || authState === 'unauthenticated' || authState === 'expired') {
          stopAuthPoll(providerId);
          setCardNote(
            providerId,
            authState === 'error' ? '认证失败，请重试' : '登录未完成，可重新点击登录',
            authState === 'error' ? 'is-error' : '',
          );
          renderGrid();
          return;
        }
      }
      tickAuthPoll(providerId, poll);
    }, AUTH_POLL_INTERVAL_MS);
  }

  function replaceProviderInState(next) {
    state.providers = state.providers.map(function (item) {
      return item.id === next.id ? next : item;
    });
    wisp.store.set('providers', state.providers);
  }

  async function refreshModelsAfterLogin(providerId) {
    try {
      const data = wisp.unwrap(await wisp.api.providers.fetchModels(providerId));
      const models = data && Array.isArray(data.models) ? data.models : [];
      setCardNote(providerId, '登录成功，已拉到 ' + models.length + ' 个模型', 'is-ok');
    } catch (err) {
      setCardNote(providerId, '登录成功，但拉取模型失败：' + wisp.formatError(err), 'is-error');
    }
    await loadProviders();
  }

  async function cancelLogin(provider) {
    stopAuthPoll(provider.id);
    try {
      wisp.unwrap(await wisp.api.providers.authCancel(provider.id));
      setCardNote(provider.id, '已取消登录', '');
      wisp.toast('已取消登录', { kind: 'ok' });
    } catch (err) {
      setCardNote(provider.id, wisp.formatError(err), 'is-error');
    }
    await loadProviders();
  }

  function setCardNote(providerId, text, kind) {
    state.cardNotes[providerId] = { text: text, kind: kind || '' };
  }

  async function fetchForCard(provider, button) {
    button.disabled = true;
    // 拉取的中间态与终态都要写列表区那一条：
    // 卡片内的提示随重绘会闪掉，也没有「正在拉取」这个可观测的中间态。
    setListMessage('正在拉取模型…', '');
    setCardNote(provider.id, '正在拉取…', '');
    renderGrid();
    try {
      const data = wisp.unwrap(await wisp.api.providers.fetchModels(provider.id));
      const models = data && Array.isArray(data.models) ? data.models : [];
      setListMessage('拉到 ' + models.length + ' 个模型', 'is-ok');
      setCardNote(provider.id, '拉到 ' + models.length + ' 个模型', 'is-ok');
      wisp.toast('拉到 ' + models.length + ' 个模型', { kind: 'ok' });
      await loadProviders();
    } catch (err) {
      // 错地址时要给出「手填 / 手动 / 自行填写」的降级指引
      const text =
        '拉取失败：' + wisp.formatError(err) + '。地址有误时可改为手动填写模型名。';
      setListMessage(text, 'is-error');
      setCardNote(provider.id, text, 'is-error');
      // 抽屉里的模型提示也写一份：那是用户改地址时会看的地方
      const hint = wisp.maybeById('pf-models-hint');
      if (hint) hint.textContent = '拉取失败，可改为手动填写模型名';
      renderGrid();
    } finally {
      button.disabled = false;
    }
  }

  async function testForCard(provider, button) {
    button.disabled = true;
    setCardNote(provider.id, '正在测试…', '');
    renderGrid();
    try {
      const data = wisp.unwrap(await wisp.api.providers.test(provider.id));
      const latency = data && typeof data.latencyMs === 'number' ? data.latencyMs + ' ms' : '通';
      setCardNote(provider.id, '连通正常　' + latency, 'is-ok');
    } catch (err) {
      setCardNote(provider.id, '连通失败：' + wisp.formatError(err), 'is-error');
    } finally {
      button.disabled = false;
      renderGrid();
    }
  }

  // -------------------------------------------------------------------------
  // 抽屉
  // -------------------------------------------------------------------------

  /**
   * 写列表区顶部那条消息。
   *
   * 抽屉里的 `#pf-status` 只贴在手边，但「保存成功 / 失败」这类结果也要
   * 让列表可见 —— 抽屉关掉之后就看不到了。
   */
  function setListMessage(text, kind) {
    const node = wisp.maybeById('provider-message');
    if (!node) return;
    node.textContent = text || '';
    node.className = 'message' + (kind ? ' ' + kind : '');
  }

  function setDrawerStatus(text, kind) {
    const node = wisp.maybeById('pf-status');
    if (!node) return;
    node.textContent = text || '';
    node.className = 'hint' + (kind ? ' ' + kind : '');
  }

  function openDrawer(provider) {
    state.open = true;
    state.editingId = provider ? provider.id : null;
    state.editingVersion = provider ? provider.version : null;
    state.fetchedModels = [];

    const title = wisp.maybeById('provider-form-title');
    if (title) title.textContent = provider ? '编辑服务商' : '新增服务商';

    const form = wisp.maybeById('provider-form');
    // `reset()` 做能力探测而不是直接调用：隔离测试环境的 `<form>` 垫片没有
    // 这个方法，硬调用会让整个抽屉打开流程抛错 —— 而重置本身只是清空可编辑
    // 字段，`clearSecretInputs()` 与后面的逐字段赋值已经把状态写全了。
    if (form && typeof form.reset === 'function') form.reset();
    clearSecretInputs();
    setDrawerStatus('');
    clearModelWall();

    if (provider) {
      setValue('pf-name', provider.displayName || '');
      setValue('pf-base-url', provider.baseUrl || '');
      setValue('pf-models-path', provider.modelsPath || '');
      setValue('pf-protocol', provider.protocol || 'openai-compatible');
      const presetId = provider.preset
        ? String(provider.preset.familyId || '') + '/' + String(provider.preset.variantId || '')
        : '';
      state.selectedPresetId = presetId;
      setValue('pf-preset', presetId);
      setDrawerStatus('密钥不会回显。留空表示保持不变。');
    } else {
      state.selectedPresetId = '';
      setValue('pf-protocol', 'openai-compatible');
    }

    renderPresetChips();
    syncChipsToPreset();
    renderProtocolOptions();

    const mask = wisp.maybeById('provider-drawer-mask');
    const drawer = wisp.maybeById('provider-drawer');
    if (mask) mask.classList.add('is-in');
    if (drawer) {
      drawer.classList.add('is-in');
      drawer.setAttribute('aria-hidden', 'false');
    }
    const nameInput = wisp.maybeById('pf-name');
    // 同 `reset()`：聚焦是纯体验增强，垫片缺 `focus()` 时不该让抽屉打不开。
    if (nameInput && typeof nameInput.focus === 'function') nameInput.focus();
  }

  function closeDrawer() {
    state.open = false;
    // 关闭必须清掉密钥与确认勾选，避免残留到下一次
    clearSecretInputs();
    const mask = wisp.maybeById('provider-drawer-mask');
    const drawer = wisp.maybeById('provider-drawer');
    if (mask) mask.classList.remove('is-in');
    if (drawer) {
      drawer.classList.remove('is-in');
      drawer.setAttribute('aria-hidden', 'true');
    }
  }

  /** 清空密钥输入与明文确认勾选。 */
  function clearSecretInputs() {
    const secret = wisp.maybeById('pf-secret');
    if (secret) secret.value = '';
    const ack = wisp.maybeById('pf-ack');
    if (ack) ack.checked = false;
  }

  function clearModelWall() {
    const wrap = wisp.maybeById('pf-models-wrap');
    const list = wisp.maybeById('pf-models');
    const hint = wisp.maybeById('pf-models-hint');
    if (wrap) wrap.classList.add('is-hidden');
    if (list) clear(list);
    if (hint) hint.textContent = '';
  }

  function setValue(id, value) {
    const node = wisp.maybeById(id);
    if (node) node.value = value;
  }

  function getValue(id) {
    const node = wisp.maybeById(id);
    return node ? String(node.value || '') : '';
  }

  // ---- 协议 ----

  /**
   * 用 `wisp.api.providers.protocols()` 的返回填充 `#pf-protocol`。
   *
   * 内置协议在最前（顺序由内核给），插件协议紧随其后并带来源后缀 ——
   * 用户需要一眼看出「这个协议是谁提供的」，否则禁用一个插件后
   * 配置被标记为不可用时会完全看不懂原因。
   */
  function renderProtocolOptions() {
    const select = wisp.maybeById('pf-protocol');
    if (!select) return;
    const current = String(select.value || '');
    clear(select);
    const protocols = state.protocols.length > 0
      ? state.protocols
      : [
          { id: 'openai-compatible', displayName: 'openai-compatible', authMode: 'api-key', builtin: true },
          { id: 'anthropic-messages', displayName: 'anthropic-messages', authMode: 'api-key', builtin: true },
        ];
    for (const protocol of protocols) {
      const id = String(protocol.id || '');
      if (!id) continue;
      const label = protocol.builtin === true
        ? id + (protocol.authMode === 'none' ? '（无需密钥）' : '')
        : id + (protocol.pluginId ? '（插件 · ' + String(protocol.pluginId) + '）' : '（插件）');
      const option = el('option', null, label);
      attrs(option, { value: id });
      select.appendChild(option);
    }
    // 保持原选中项（编辑既有配置时协议可能已不在列表里，此时补一个占位项，
    // 否则 `<select>` 会默默跳到第一项，用户以为协议被改了）
    if (current && !protocols.some(function (item) { return String(item.id) === current; })) {
      const option = el('option', null, current + '（插件未启用）');
      attrs(option, { value: current });
      select.appendChild(option);
    }
    if (current) select.value = current;
    syncProtocolHint();
  }

  /** 当前协议的鉴权/可用性提示（`authMode: 'none'` 时不需要密钥）。 */
  function syncProtocolHint() {
    const select = wisp.maybeById('pf-protocol');
    const hint = wisp.maybeById('pf-protocol-hint');
    if (!select) return;
    const id = String(select.value || '');
    const protocol = state.protocols.find(function (item) {
      return String(item.id) === id;
    });
    const secretInput = wisp.maybeById('pf-secret');
    if (protocol && protocol.authMode === 'none') {
      if (hint) hint.textContent = '当前协议无需 API 密钥';
      if (secretInput) secretInput.setAttribute('placeholder', '当前协议无需密钥');
    } else {
      if (hint) hint.textContent = '';
      if (secretInput) secretInput.setAttribute('placeholder', '粘贴后仅单向写入内核');
    }
  }

  /** 当前协议是否声明无需密钥（提交校验用）。 */
  function protocolNeedsNoKey() {
    const select = wisp.maybeById('pf-protocol');
    if (!select) return false;
    const id = String(select.value || '');
    const protocol = state.protocols.find(function (item) {
      return String(item.id) === id;
    });
    return Boolean(protocol && protocol.authMode === 'none');
  }

  // ---- 预设 ----

  /**
   * 摊平预设family/variant。
   *
   * 投影层返回的是 `{ families: [{ familyId, displayName, variants: [...] }] }`，
   * variant 上带 `baseUrl` / `suggestedName` / `protocol` / `modelsPath`。
   * 界面既需要「全量可达」的下拉，也需要高频项的芯片墙，所以统一摊平后用。
   */
  function flattenPresets() {
    const out = [];
    for (const family of state.presets) {
      const variants = Array.isArray(family.variants) ? family.variants : [];
      if (variants.length === 0) {
        out.push({
          value: String(family.familyId || ''),
          label: String(family.displayName || family.familyId || ''),
          familyLabel: String(family.displayName || family.familyId || ''),
          variant: null,
        });
        continue;
      }
      for (const variant of variants) {
        out.push({
          value: String(family.familyId || '') + '|' + String(variant.variantId || ''),
          label: String(variant.displayName || variant.variantId || ''),
          familyLabel: String(family.displayName || family.familyId || ''),
          variant: variant,
        });
      }
    }
    return out;
  }

  /** 填 `#pf-preset` 下拉（保留该 ID，E4 要用）。 */
  function renderPresetOptions() {
    const select = wisp.maybeById('pf-preset');
    if (!select) return;
    clear(select);

    const blank = el('option', null, '（不使用预设，自行填写）');
    attrs(blank, { value: '' });
    select.appendChild(blank);

    const flat = flattenPresets();
    // 协议变体可能很多，按 family 分组用 optgroup，既全量可达又不至于糊成一片
    /** @type {Map<string, any[]>} */
    const byFamily = new Map();
    for (const item of flat) {
      if (!byFamily.has(item.familyLabel)) byFamily.set(item.familyLabel, []);
      byFamily.get(item.familyLabel).push(item);
    }

    for (const [familyLabel, items] of byFamily) {
      const group = el('optgroup');
      attrs(group, { label: familyLabel });
      for (const item of items) {
        // 标签要带上 family 名：选项文本是探针与用户的共同锚点，
        // 只写 variant（如「OpenAI 协议」）会让人不知道是哪家的协议。
        const label = items.length === 1 ? familyLabel : familyLabel + ' · ' + item.label;
        const option = el('option', null, label);
        attrs(option, { value: item.value });
        group.appendChild(option);
      }
      select.appendChild(group);
    }
  }

  /** 高频预设芯片墙。 */
  function renderPresetChips() {
    const host = wisp.maybeById('pf-preset-chips');
    if (!host) return;
    clear(host);

    const flat = flattenPresets();
    // 芯片墙只放前 8 个高频项，全量靠下拉可达（E4 检查下拉 ≥12 项）
    for (const item of flat.slice(0, 8)) {
      const label = item.variant ? item.familyLabel + ' · ' + item.label : item.label;
      const button = el('button', 'chip', label);
      attrs(button, { type: 'button', 'data-preset': item.value });
      button.addEventListener('click', function () {
        applyPreset(item.value);
      });
      host.appendChild(button);
    }
  }

  /** 芯片与下拉双向同步。 */
  function syncChipsToPreset() {
    const host = wisp.maybeById('pf-preset-chips');
    if (!host) return;
    const chips = host.querySelectorAll('.chip');
    for (const chip of chips) {
      chip.classList.toggle('is-active', chip.getAttribute('data-preset') === state.selectedPresetId);
    }
  }

  /** 应用某个预设：填名称、协议、基址，并往下拉同步。 */
  function applyPreset(value) {
    state.selectedPresetId = value;
    setValue('pf-preset', value);
    syncChipsToPreset();

    if (!value) {
      setDrawerStatus('');
      return;
    }

    const item = flattenPresets().find(function (entry) {
      return entry.value === value;
    });
    if (!item) return;

    const variant = item.variant;
    if (!variant) {
      setDrawerStatus('已套用预设，基址与协议已自动填入，请核对后保存。');
      return;
    }

    // 协议：Anthropic 变体要真的切过去，否则请求头对不上
    if (variant.protocol) setValue('pf-protocol', variant.protocol);

    // 基址：预设的意义就是不用手抄
    if (variant.baseUrl) setValue('pf-base-url', variant.baseUrl);

    // 名称：只在用户还没填的时候补，避免覆盖手动命名的
    if (variant.suggestedName && !getValue('pf-name').trim()) {
      setValue('pf-name', variant.suggestedName);
    }

    if (variant.modelsPath !== undefined && variant.modelsPath !== null) {
      setValue('pf-models-path', variant.modelsPath);
    }

    // E4 匹配「基址」二字
    setDrawerStatus('已套用预设，基址与协议已自动填入，请核对后保存。');
  }

  // ---- 提交 ----

  async function submitForm(event) {
    if (event) event.preventDefault();

    const displayName = getValue('pf-name').trim();
    const baseUrl = getValue('pf-base-url').trim();
    const protocol = getValue('pf-protocol');
    const modelsPath = getValue('pf-models-path').trim();
    const presetValue = getValue('pf-preset');
    const secretValue = getValue('pf-secret');
    const ack = wisp.maybeById('pf-ack');
    const ackChecked = ack ? ack.checked === true : false;

    if (!displayName) {
      setDrawerStatus('名称不能为空', 'is-error');
      return;
    }
    if (!baseUrl) {
      setDrawerStatus('基址不能为空', 'is-error');
      return;
    }
    if (secretValue && !ackChecked) {
      setDrawerStatus('填写密钥时必须勾选「确认会未加密落盘」', 'is-error');
      return;
    }

    /** @type {any} */
    const preset = presetValue
      ? (function () {
          const slash = presetValue.indexOf('|');
          return {
            familyId: slash >= 0 ? presetValue.slice(0, slash) : presetValue,
            variantId: slash >= 0 ? presetValue.slice(slash + 1) : '',
          };
        })()
      : null;

    const submit = wisp.maybeById('pf-submit');
    if (submit) submit.disabled = true;
    setDrawerStatus('正在保存…');

    try {
      if (state.editingId) {
        wisp.unwrap(
          await wisp.api.providers.update({
            providerId: state.editingId,
            expectedVersion: state.editingVersion,
            patch: {
              displayName: displayName,
              baseUrl: baseUrl,
              // protocol 必须跟着提交：抽屉里这个下拉是可改的，前端不带就等于
              // 静默丢弃 —— 用户改了协议，界面提示「已保存」，实际请求仍走旧协议。
              protocol: protocol,
              modelsPath: modelsPath || null,
              preset: preset,
            },
          }),
        );
        if (secretValue) {
          const current = state.providers.find(function (p) { return p.id === state.editingId; });
          wisp.unwrap(
            await wisp.api.providers.setSecret({
              providerId: state.editingId,
              expectedVersion: current ? current.version : state.editingVersion,
              secret: { value: secretValue, acknowledgePlaintext: true },
            }),
          );
        }
        setDrawerStatus('已保存');
        setListMessage('已保存', 'is-ok');
        wisp.toast('已保存', { kind: 'ok' });
      } else {
        /** @type {any} */
        const input = {
          displayName: displayName,
          baseUrl: baseUrl,
          protocol: protocol,
        };
        if (modelsPath) input.modelsPath = modelsPath;
        if (preset) input.preset = preset;
        if (secretValue) input.secret = { value: secretValue, acknowledgePlaintext: true };
        wisp.unwrap(await wisp.api.providers.create(input));
        setDrawerStatus('已创建');
        setListMessage('已创建', 'is-ok');
        wisp.toast('已创建', { kind: 'ok' });
      }

      // 提交后立刻清密钥与勾选
      clearSecretInputs();
      await loadProviders();
      closeDrawer();
    } catch (err) {
      setDrawerStatus(wisp.formatError(err), 'is-error');
    } finally {
      if (submit) submit.disabled = false;
    }
  }

  // ---- 抽屉里的拉取 / 测试 ----

  async function drawerFetchModels() {
    const button = wisp.maybeById('pf-fetch-models');
    if (state.editingId) {
      if (button) button.disabled = true;
      setDrawerStatus('正在拉取…');
      try {
        const data = wisp.unwrap(await wisp.api.providers.fetchModels(state.editingId));
        showModelWall(data && Array.isArray(data.models) ? data.models : []);
        setDrawerStatus('拉取完成');
      } catch (err) {
        setDrawerStatus('拉取失败：' + wisp.formatError(err) + '，可手动填写模型名', 'is-error');
      } finally {
        if (button) button.disabled = false;
      }
      return;
    }

    // 新建时还没 id，先用当前填的地址试一次
    setDrawerStatus('请先保存服务商，再拉取模型');
  }

  function showModelWall(models) {
    const wrap = wisp.maybeById('pf-models-wrap');
    const list = wisp.maybeById('pf-models');
    const hint = wisp.maybeById('pf-models-hint');
    if (!wrap || !list) return;

    clear(list);
    state.fetchedModels = models;

    for (const model of models.slice(0, 60)) {
      const id = typeof model === 'string' ? model : model.id || model.name || '';
      const tag = el('li', 'tag', String(id));
      attrs(tag, { title: '点击复制' });
      tag.addEventListener('click', async function () {
        const ok = await wisp.copyText(String(id));
        wisp.toast(ok ? '已复制 ' + id : '复制失败', { kind: ok ? 'ok' : 'danger' });
      });
      list.appendChild(tag);
    }

    wrap.classList.toggle('is-hidden', models.length === 0);
    if (hint) {
      hint.textContent =
        models.length > 60 ? '共 ' + models.length + ' 个，只显示前 60 个' : '共 ' + models.length + ' 个，点击复制';
    }
  }

  async function drawerTest() {
    if (!state.editingId) {
      setDrawerStatus('请先保存服务商，再测试连通');
      return;
    }
    const button = wisp.maybeById('pf-test');
    if (button) button.disabled = true;
    setDrawerStatus('正在测试…');
    try {
      const data = wisp.unwrap(await wisp.api.providers.test(state.editingId));
      const latency = data && typeof data.latencyMs === 'number' ? data.latencyMs + ' ms' : '';
      setDrawerStatus('连通正常 ' + latency, 'is-ok');
    } catch (err) {
      setDrawerStatus('连通失败：' + wisp.formatError(err), 'is-error');
    } finally {
      if (button) button.disabled = false;
    }
  }

  // -------------------------------------------------------------------------
  // 数据
  // -------------------------------------------------------------------------

  async function loadPresets() {
    try {
      const data = wisp.unwrap(await wisp.api.providers.presets());
      // 投影层给的是 `families`，不是 `presets`
      const families = data && Array.isArray(data.families) ? data.families : [];
      state.presets = families;
      wisp.store.set('presets', families);
      renderPresetOptions();
      renderPresetChips();
    } catch (err) {
      console.error('[providers] 拉取预设失败', err);
    }
  }

  async function loadProviders() {
    try {
      const query = String((wisp.maybeById('provider-search') || {}).value || '').trim();
      const data = wisp.unwrap(await wisp.api.providers.list(query || undefined));
      const providers = data && Array.isArray(data.providers) ? data.providers : [];
      state.providers = providers;
      wisp.store.set('providers', providers);
      renderGrid();
    } catch (err) {
      const message = wisp.maybeById('provider-message');
      if (message) {
        message.textContent = '加载失败：' + wisp.formatError(err);
        message.className = 'message is-error';
      }
    }
  }

  // -------------------------------------------------------------------------
  // 外部 CLI / ACP 代理（可选）
  // -------------------------------------------------------------------------

  function hasAcpApi() {
    return Boolean(wisp.api && wisp.api.providers && typeof wisp.api.providers.acpList === 'function');
  }

  function setAcpMessage(text, kind) {
    const node = wisp.maybeById('acp-message');
    if (!node) return;
    node.textContent = text || '';
    node.className = 'message' + (kind ? ' ' + kind : '');
  }

  function setAcpStatus(text, kind) {
    const node = wisp.maybeById('acp-status');
    if (!node) return;
    node.textContent = text || '';
    node.className = 'hint' + (kind ? ' ' + kind : '');
  }

  function setAcpCardNote(id, text, kind) {
    state.acpNotes[id] = { text: text || '', kind: kind || '' };
  }

  function renderAcpGrid() {
    const list = wisp.maybeById('acp-list');
    if (!list) return;
    clear(list);
    if (!hasAcpApi()) return;

    if (state.acpProfiles.length === 0) {
      const li = el('li', 'list-empty');
      li.appendChild(el('p', 'empty-hint', '未检测到本机外部 CLI；可点「重新检测本机 CLI」或「新增自定义 CLI」。'));
      list.appendChild(li);
      return;
    }

    for (const profile of state.acpProfiles) {
      list.appendChild(renderAcpCard(profile));
    }
  }

  function renderAcpCard(profile) {
    const li = el('li', 'provider-card is-acp');
    attrs(li, { 'data-acp-id': String(profile.id || '') });

    const head = el('div', 'provider-head');
    head.appendChild(el('span', 'provider-name', String(profile.displayName || profile.id)));
    if (profile.detected) {
      const badge = el(
        'span',
        'provider-badge is-ok',
        profile.launchMode === 'npx-adapter' ? '本机已检测 · 需桥接' : '本机已检测',
      );
      head.appendChild(badge);
    } else {
      head.appendChild(el('span', 'provider-badge is-warn', '未安装'));
    }
    head.appendChild(
      el(
        'span',
        'provider-proto',
        profile.enabled ? '已启用' : '未启用',
      ),
    );
    li.appendChild(head);

    if (profile.description) {
      li.appendChild(el('div', 'provider-url', String(profile.description)));
    }

    const meta = el('div', 'provider-meta');
    if (profile.detectionNote) meta.appendChild(el('span', null, String(profile.detectionNote)));
    if (profile.model) meta.appendChild(el('span', null, '模型: ' + String(profile.model)));
    if (profile.thoughtLevel) meta.appendChild(el('span', null, '思考: ' + String(profile.thoughtLevel)));
    if (profile.timeoutMs === 0) {
      meta.appendChild(el('span', null, '总时长: 不限'));
    } else if (typeof profile.timeoutMs === 'number' && profile.timeoutMs > 0) {
      meta.appendChild(el('span', null, '上限: ' + String(Math.round(profile.timeoutMs / 1000)) + 's'));
    }
    if (profile.lastProbe) {
      const caps = [];
      if (profile.lastProbe.supportsHttpMcp) caps.push('HTTP MCP');
      if (profile.lastProbe.supportsImagePrompt) caps.push('图片输入');
      const count = Array.isArray(profile.lastProbe.availableModels)
        ? profile.lastProbe.availableModels.length
        : 0;
      if (count > 0) caps.push(count + ' 个模型');
      if (caps.length > 0) meta.appendChild(el('span', null, '能力: ' + caps.join(' / ')));
    }
    li.appendChild(meta);

    const actions = el('div', 'provider-actions');

    const toggleBtn = el('button', profile.enabled ? 'btn' : 'btn primary', profile.enabled ? '停用' : '启用');
    attrs(toggleBtn, { type: 'button' });
    toggleBtn.disabled = !profile.enabled && !profile.detected && profile.presetId !== 'custom';
    toggleBtn.addEventListener('click', function () {
      toggleAcpProfile(profile, toggleBtn);
    });
    actions.appendChild(toggleBtn);

    const probeBtn = el('button', 'btn', '探测模型');
    attrs(probeBtn, { type: 'button' });
    probeBtn.disabled = !profile.detected && profile.presetId !== 'custom';
    probeBtn.addEventListener('click', function () {
      probeAcpProfile(profile, probeBtn);
    });
    actions.appendChild(probeBtn);

    const cfgBtn = el('button', 'btn', '配置');
    attrs(cfgBtn, { type: 'button' });
    cfgBtn.addEventListener('click', function () {
      openAcpDrawer(profile);
    });
    actions.appendChild(cfgBtn);

    if (profile.configured) {
      const rmBtn = el('button', 'btn ghost', profile.presetId === 'custom' ? '删除' : '重置');
      attrs(rmBtn, { type: 'button' });
      rmBtn.addEventListener('click', function () {
        removeAcpProfile(profile, rmBtn);
      });
      actions.appendChild(rmBtn);
    }

    li.appendChild(actions);

    const note = state.acpNotes[profile.id];
    li.appendChild(el('div', 'provider-note' + (note ? ' ' + note.kind : ''), note ? note.text : ''));
    return li;
  }

  async function loadAcpProfiles() {
    if (!hasAcpApi()) return;
    try {
      const data = wisp.unwrap(await wisp.api.providers.acpList());
      state.acpProfiles = data && Array.isArray(data.profiles) ? data.profiles : [];
      wisp.store.set('acpProfiles', state.acpProfiles);
    } catch (err) {
      setAcpMessage('加载外部 CLI 列表失败：' + wisp.formatError(err), 'is-error');
    }
    renderAcpGrid();
  }

  async function detectAcpProfiles(btn) {
    if (!hasAcpApi() || typeof wisp.api.providers.acpDetect !== 'function') return;
    if (btn) btn.disabled = true;
    setAcpMessage('正在检测本机 CLI…', '');
    try {
      const data = wisp.unwrap(await wisp.api.providers.acpDetect());
      state.acpProfiles = data && Array.isArray(data.profiles) ? data.profiles : [];
      wisp.store.set('acpProfiles', state.acpProfiles);
      const count = state.acpProfiles.filter(function (p) { return p.detected; }).length;
      setAcpMessage('检测完成，共发现 ' + count + ' 个可用 CLI。', 'is-ok');
    } catch (err) {
      setAcpMessage('检测失败：' + wisp.formatError(err), 'is-error');
    } finally {
      if (btn) btn.disabled = false;
      renderAcpGrid();
    }
  }

  async function toggleAcpProfile(profile, btn) {
    if (!hasAcpApi() || typeof wisp.api.providers.acpSave !== 'function') return;
    btn.disabled = true;
    const nextEnabled = !profile.enabled;
    setAcpCardNote(profile.id, nextEnabled ? '正在启用…' : '正在停用…', '');
    renderAcpGrid();
    try {
      const res = wisp.unwrap(
        await wisp.api.providers.acpSave({
          id: profile.id,
          presetId: profile.presetId,
          displayName: profile.displayName,
          enabled: nextEnabled,
          command: profile.command,
          args: Array.isArray(profile.args) ? profile.args : [],
          model: profile.model ?? null,
          thoughtLevel: profile.thoughtLevel ?? null,
          timeoutMs: profile.timeoutMs,
        }),
      );
      setAcpCardNote(profile.id, nextEnabled ? '已启用' : '已停用', 'is-ok');
      if (res && res.profile) {
        await loadAcpProfiles();
      }
    } catch (err) {
      setAcpCardNote(profile.id, '操作失败：' + wisp.formatError(err), 'is-error');
      renderAcpGrid();
    }
  }

  async function probeAcpProfile(profile, btn) {
    if (!hasAcpApi() || typeof wisp.api.providers.acpProbe !== 'function') return;
    btn.disabled = true;
    setAcpCardNote(profile.id, '正在握手探测模型与能力…', '');
    renderAcpGrid();
    try {
      const res = wisp.unwrap(await wisp.api.providers.acpProbe(profile.id));
      const updated = res && res.profile ? res.profile : null;
      const modelCount = updated && updated.lastProbe && Array.isArray(updated.lastProbe.availableModels)
        ? updated.lastProbe.availableModels.length
        : 0;
      setAcpCardNote(profile.id, '探测完成（' + modelCount + ' 个模型）', 'is-ok');
      await loadAcpProfiles();
      if (state.editingAcp && updated && state.editingAcp.id === updated.id) {
        populateAcpDrawerOptions(updated);
      }
    } catch (err) {
      setAcpCardNote(profile.id, '探测失败：' + wisp.formatError(err), 'is-error');
      renderAcpGrid();
    }
  }

  async function removeAcpProfile(profile, btn) {
    if (!hasAcpApi() || typeof wisp.api.providers.acpRemove !== 'function') return;
    btn.disabled = true;
    try {
      wisp.unwrap(await wisp.api.providers.acpRemove(profile.id));
      setAcpCardNote(profile.id, profile.presetId === 'custom' ? '已删除' : '已重置', 'is-ok');
      await loadAcpProfiles();
    } catch (err) {
      setAcpCardNote(profile.id, '操作失败：' + wisp.formatError(err), 'is-error');
      renderAcpGrid();
    }
  }

  function populateAcpDrawerOptions(profile) {
    const modelSel = wisp.maybeById('acp-model-select');
    const thoughtSel = wisp.maybeById('acp-thought-select');
    const probe = profile && profile.lastProbe ? profile.lastProbe : null;

    if (modelSel) {
      clear(modelSel);
      const blank = el('option', null, '跟随 CLI 默认 / 手动输入');
      attrs(blank, { value: '' });
      modelSel.appendChild(blank);
      const models = probe && Array.isArray(probe.availableModels) ? probe.availableModels : [];
      for (const m of models) {
        const opt = el('option', null, String(m.name || m.id) + ' (' + String(m.id) + ')');
        attrs(opt, { value: String(m.id) });
        modelSel.appendChild(opt);
      }
      modelSel.value = profile && profile.model ? String(profile.model) : '';
    }

    if (thoughtSel) {
      clear(thoughtSel);
      const blank = el('option', null, '跟随 CLI 默认');
      attrs(blank, { value: '' });
      thoughtSel.appendChild(blank);
      const levels = probe && Array.isArray(probe.thoughtLevelOptions) ? probe.thoughtLevelOptions : [];
      const currentLevel = profile && profile.thoughtLevel ? String(profile.thoughtLevel) : '';
      let hasCurrentLevel = false;
      for (const lv of levels) {
        const val = String(lv.value);
        if (val === currentLevel) hasCurrentLevel = true;
        const opt = el('option', null, String(lv.name || lv.value));
        attrs(opt, { value: val });
        thoughtSel.appendChild(opt);
      }
      if (currentLevel !== '' && !hasCurrentLevel) {
        const fallbackOpt = el('option', null, currentLevel + '（当前配置）');
        attrs(fallbackOpt, { value: currentLevel });
        thoughtSel.appendChild(fallbackOpt);
      }
      thoughtSel.value = currentLevel;
    }
  }

  function openAcpDrawer(profile) {
    state.editingAcp = profile || null;
    const isNew = !profile;
    const title = wisp.maybeById('acp-form-title');
    if (title) title.textContent = isNew ? '新增自定义 CLI 代理' : '配置 · ' + String(profile.displayName || profile.id);

    const idInput = wisp.maybeById('acp-id');
    if (idInput) {
      idInput.value = isNew ? '' : String(profile.id || '');
      idInput.disabled = !isNew;
    }
    const nameInput = wisp.maybeById('acp-name');
    if (nameInput) nameInput.value = isNew ? '' : String(profile.displayName || '');
    const enabledInput = wisp.maybeById('acp-enabled');
    if (enabledInput) enabledInput.checked = isNew ? false : profile.enabled === true;
    const cmdInput = wisp.maybeById('acp-command');
    if (cmdInput) cmdInput.value = isNew ? '' : String(profile.command || '');
    const argsInput = wisp.maybeById('acp-args');
    if (argsInput) argsInput.value = isNew ? '' : (Array.isArray(profile.args) ? profile.args.join(' ') : '');
    const modelInput = wisp.maybeById('acp-model');
    if (modelInput) modelInput.value = isNew || !profile.model ? '' : String(profile.model);
    const timeoutInput = wisp.maybeById('acp-timeout');
    if (timeoutInput) {
      const sec = !isNew && typeof profile.timeoutMs === 'number' ? Math.round(profile.timeoutMs / 1000) : 0;
      timeoutInput.value = String(sec);
    }

    populateAcpDrawerOptions(profile);
    setAcpStatus('');

    const mask = wisp.maybeById('acp-drawer-mask');
    const drawer = wisp.maybeById('acp-drawer');
    if (mask) mask.classList.add('is-in');
    if (drawer) {
      drawer.classList.add('is-in');
      drawer.setAttribute('aria-hidden', 'false');
    }
  }

  function closeAcpDrawer() {
    state.editingAcp = null;
    setAcpStatus('');
    const mask = wisp.maybeById('acp-drawer-mask');
    const drawer = wisp.maybeById('acp-drawer');
    if (mask) mask.classList.remove('is-in');
    if (drawer) {
      drawer.classList.remove('is-in');
      drawer.setAttribute('aria-hidden', 'true');
    }
  }

  async function submitAcpForm(event) {
    if (event && typeof event.preventDefault === 'function') event.preventDefault();
    if (!hasAcpApi() || typeof wisp.api.providers.acpSave !== 'function') return;

    const id = String((wisp.maybeById('acp-id') || {}).value || '').trim();
    const displayName = String((wisp.maybeById('acp-name') || {}).value || '').trim();
    const enabled = Boolean((wisp.maybeById('acp-enabled') || {}).checked);
    const command = String((wisp.maybeById('acp-command') || {}).value || '').trim();
    const rawArgs = String((wisp.maybeById('acp-args') || {}).value || '').trim();
    const args = rawArgs === '' ? [] : rawArgs.split(/\s+/).filter(Boolean);
    const modelText = String((wisp.maybeById('acp-model') || {}).value || '').trim();
    const thoughtVal = String((wisp.maybeById('acp-thought-select') || {}).value || '').trim();
    const rawTimeout = String((wisp.maybeById('acp-timeout') || {}).value ?? '').trim();
    const timeoutSec = rawTimeout === '' ? 0 : Number(rawTimeout);

    const submit = wisp.maybeById('acp-submit');
    if (submit) submit.disabled = true;
    setAcpStatus('正在保存…', '');
    try {
      wisp.unwrap(
        await wisp.api.providers.acpSave({
          id,
          presetId: state.editingAcp ? state.editingAcp.presetId : 'custom',
          displayName: displayName || id,
          enabled,
          command,
          args,
          model: modelText === '' ? null : modelText,
          thoughtLevel: thoughtVal === '' ? null : thoughtVal,
          timeoutMs: Number.isFinite(timeoutSec) && timeoutSec >= 0 ? Math.round(timeoutSec * 1000) : 0,
        }),
      );
      setAcpMessage('外部 CLI 配置已保存。', 'is-ok');
      await loadAcpProfiles();
      closeAcpDrawer();
    } catch (err) {
      setAcpStatus('保存失败：' + wisp.formatError(err), 'is-error');
    } finally {
      if (submit) submit.disabled = false;
    }
  }

  // -------------------------------------------------------------------------
  // 事件
  // -------------------------------------------------------------------------

  function bindEvents() {
    const acpDetectBtn = wisp.maybeById('acp-detect');
    if (acpDetectBtn) {
      acpDetectBtn.addEventListener('click', function () {
        detectAcpProfiles(acpDetectBtn);
      });
    }
    const acpNewBtn = wisp.maybeById('acp-new');
    if (acpNewBtn) {
      acpNewBtn.addEventListener('click', function () {
        openAcpDrawer(null);
      });
    }
    const acpForm = wisp.maybeById('acp-form');
    if (acpForm) acpForm.addEventListener('submit', submitAcpForm);
    const acpCancel = wisp.maybeById('acp-cancel');
    if (acpCancel) acpCancel.addEventListener('click', closeAcpDrawer);
    const acpMask = wisp.maybeById('acp-drawer-mask');
    if (acpMask) acpMask.addEventListener('click', closeAcpDrawer);
    const acpModelSel = wisp.maybeById('acp-model-select');
    if (acpModelSel) {
      acpModelSel.addEventListener('change', function () {
        const modelInput = wisp.maybeById('acp-model');
        if (modelInput && acpModelSel.value !== '') modelInput.value = acpModelSel.value;
      });
    }
    const acpProbeBtn = wisp.maybeById('acp-probe-btn');
    if (acpProbeBtn) {
      acpProbeBtn.addEventListener('click', function () {
        const id = String((wisp.maybeById('acp-id') || {}).value || '').trim();
        if (!id) {
          setAcpStatus('请先填写并保存配置 ID 后再探测。', 'is-error');
          return;
        }
        setAcpStatus('正在探测模型与能力…', '');
        acpProbeBtn.disabled = true;
        wisp.api.providers
          .acpProbe(id)
          .then(function (res) {
            const data = wisp.unwrap(res);
            if (data && data.profile) {
              populateAcpDrawerOptions(data.profile);
              setAcpStatus('探测完成，已更新可选模型与思考强度。', 'is-ok');
            }
            return loadAcpProfiles();
          })
          .catch(function (err) {
            setAcpStatus('探测失败：' + wisp.formatError(err), 'is-error');
          })
          .finally(function () {
            acpProbeBtn.disabled = false;
          });
      });
    }
    const refresh = wisp.maybeById('provider-refresh');
    if (refresh) {
      refresh.addEventListener('click', function () {
        refresh.disabled = true;
        loadProviders().finally(function () { refresh.disabled = false; });
      });
    }

    const create = wisp.maybeById('provider-new');
    if (create) create.addEventListener('click', function () { openDrawer(null); });

    const search = wisp.maybeById('provider-search');
    if (search) {
      search.addEventListener(
        'input',
        wisp.debounce(function () { loadProviders(); }, 200),
      );
    }

    const form = wisp.maybeById('provider-form');
    if (form) form.addEventListener('submit', submitForm);

    const cancel = wisp.maybeById('pf-cancel');
    if (cancel) cancel.addEventListener('click', closeDrawer);

    const mask = wisp.maybeById('provider-drawer-mask');
    if (mask) mask.addEventListener('click', closeDrawer);

    const presetSelect = wisp.maybeById('pf-preset');
    if (presetSelect) {
      presetSelect.addEventListener('change', function () {
        applyPreset(presetSelect.value);
      });
    }

    const fetchBtn = wisp.maybeById('pf-fetch-models');
    if (fetchBtn) fetchBtn.addEventListener('click', drawerFetchModels);

    const testBtn = wisp.maybeById('pf-test');
    if (testBtn) testBtn.addEventListener('click', drawerTest);

    // 协议变更时清掉预设选中，避免两处不一致
    const protocol = wisp.maybeById('pf-protocol');
    if (protocol) {
      protocol.addEventListener('change', function () {
        state.selectedPresetId = '';
        setValue('pf-preset', '');
        syncChipsToPreset();
        syncProtocolHint();
      });
    }

    // 离开服务商页签 / 关闭窗口时停掉所有登录轮询，避免后台空转。
    // `addEventListener` 做能力探测：隔离测试环境里 window 是精简垫片，
    // 没有事件系统也不该因此让整个视图挂载失败。
    if (typeof global.addEventListener === 'function') {
      global.addEventListener('beforeunload', stopAllAuthPolls);
      global.addEventListener('wisp:view-leave', function (event) {
        const view = event && event.detail ? event.detail.view : '';
        if (view && view !== 'providers') return;
        stopAllAuthPolls();
      });
    }
  }

  async function loadProtocols() {
    try {
      const data = wisp.unwrap(await wisp.api.providers.protocols());
      state.protocols = data && Array.isArray(data.protocols) ? data.protocols : [];
    } catch (err) {
      // 协议列表拉不到不该让整页打不开：退回内置两项并记录
      console.error('[providers] 拉取协议列表失败', err);
      state.protocols = [];
    }
    renderProtocolOptions();
  }

  // -------------------------------------------------------------------------
  // 注册
  // -------------------------------------------------------------------------

  wisp.registerView('providers', {
    mount() {
      bindEvents();
      renderGrid();
      renderAcpGrid();
    },
    onEnter() {
      loadPresets();
      loadProtocols();
      loadProviders();
      loadAcpProfiles();
    },
    onLeave() {
      stopAllAuthPolls();
    },
    loadPresets,
    loadProtocols,
    loadProviders,
  });
})(window);
