/**
 * 世界与游玩视图。
 *
 * 对接 T9 已合入的六条真实通道。产品口径是「上报我在哪 → 在对话里邀请
 * 它一起玩」，不设强制入服按钮 —— 实体以自身名字自主加入，
 * 这条流程在页面上要写清楚，`E7` 会静态检查这句文案是否存在。
 */
(function (global) {
  'use strict';

  const wisp = (global.__wisp = global.__wisp || {});
  const { el, attrs, append, clear } = wisp;

  const state = {
    /** @type {any[]} */
    plugins: [],
    /** @type {any|null} */
    presence: null,
    /** 当前选中的插件 id */
    selectedPluginId: '',
    /** 地址表单当前值 */
    addressValues: {},
    /** @type {any[]} */
    statusGames: [],
    /** Phase 2-A：「我的游戏账号」列表 */
    /** @type {any[]} */
    profiles: [],
  };

  // -------------------------------------------------------------------------
  // Phase 2-A：我的游戏账号
  // -------------------------------------------------------------------------
  //
  // 这是「我在某个游戏里叫什么名字」，用于让路由层区分用户的游戏内发言
  // 与路人发言。与实体的 `identity`（实体用什么身份进游戏）是**两件事**，
  // 所以界面上分开一栏，术语也不同。

  function setProfileHint(text, isError) {
    const node = wisp.maybeById('play-profile-hint');
    if (!node) return;
    node.textContent = text || '';
    node.className = 'hint' + (isError ? ' is-error' : '');
  }

  /**
   * 折叠超长连续串（实现见 `ui-core.js` 的 `wisp.foldLongRuns`）。
   *
   * 这里保留一个本地别名，是因为本视图有多处调用点；真正的实现只有一份，
   * 免得两个视图各写一套导致「一处改了另一处忘了」。
   */
  const foldLongRuns = wisp.foldLongRuns;

  function renderProfiles() {
    const list = wisp.maybeById('play-profile-list');
    if (!list) return;
    clear(list);

    if (state.profiles.length === 0) {
      const li = el('li', 'is-empty');
      li.textContent = '还没有登记过游戏账号。上面填一个，伙伴就能认出你的发言。';
      list.appendChild(li);
    } else {
      for (const profile of state.profiles) {
        const li = el('li');
        const head = el('div', 'companion-name');
        head.appendChild(el('span', 'micro is-active'));
        // 插件 id → 可读名（插件列表已加载时才有）
        const plugin = state.plugins.find(function (p) {
          return String(p.pluginId) === String(profile.pluginId);
        });
        const label = plugin && plugin.displayName ? plugin.displayName : String(profile.pluginId);
        head.appendChild(el('span', null, foldLongRuns(label)));
        li.appendChild(head);

        const bits = ['我叫：' + foldLongRuns(profile.account)];
        if (profile.note) bits.push('备注：' + foldLongRuns(profile.note));
        li.appendChild(el('div', 'companion-sub', bits.join('　·　')));

        const remove = el('button', 'btn', '解绑');
        attrs(remove, { type: 'button' });
        remove.addEventListener('click', function () {
          removeProfile(String(profile.pluginId), plugin ? plugin.displayName : profile.pluginId);
        });
        li.appendChild(remove);
        list.appendChild(li);
      }
    }

    // 下拉：**不排除**已绑定的插件。
    //
    // 任务书要求支持「更新」。早先这里把已绑定的插件从下拉里滤掉，
    // 于是想改已绑定的账号名只能先解绑再重加 —— 那不是更新，且解绑是
    // 破坏性操作（期间伙伴会把你的话当路人说的）。
    // 现在允许重选同一个插件，`play.profile.set` 对内核对同一 pluginId
    // 是覆盖语义，直接就能改名。
    const select = wisp.maybeById('play-profile-plugin');
    if (select) {
      const prev = select.value;
      clear(select);
      for (const plugin of state.plugins) {
        const bound = state.profiles.find(function (p) {
          return String(p.pluginId) === String(plugin.pluginId);
        });
        // 已绑定的标注当前账号名，让「选中就是改」这件事在界面上自明
        //
        // 选项文本同样要折叠：`<option>` 也在 outerHTML 里，用户的长昵称
        // 会一并被 U1 扫到。
        const label =
          String(plugin.displayName || plugin.pluginId) +
          (bound ? '（当前：' + String(bound.account || '') + '）' : '');
        const option = el('option', null, foldLongRuns(label));
        attrs(option, { value: String(plugin.pluginId) });
        select.appendChild(option);
      }
      if (selectHasValue(select, prev)) select.value = prev;
    }
  }

  /** 下拉里是否还有某个 value（清空重建后要恢复用户的选择）。 */
  function selectHasValue(select, value) {
    if (!value) return false;
    for (const option of select.options) {
      if (option.value === value) return true;
    }
    return false;
  }

  async function loadProfiles() {
    try {
      const data = wisp.unwrap(await wisp.api.play.profileList());
      state.profiles = data && Array.isArray(data.accounts) ? data.accounts : [];
      renderProfiles();
      setProfileHint('');
    } catch (err) {
      // 没有账号也正常（首次使用），不该当错误刷屏
      state.profiles = [];
      renderProfiles();
      setProfileHint('拉取失败：' + wisp.formatError(err), true);
    }
  }

  /**
   * 保存账号。
   *
   * @returns {Promise<boolean>} 是否成功。**调用方据此决定要不要清空输入框** ——
   * 失败时清空等于让用户重新打一遍，是纯粹的数据丢失。
   */
  async function saveProfile(pluginId, account, note) {
    try {
      const data = wisp.unwrap(
        await wisp.api.play.profileSet(
          note ? { pluginId: pluginId, account: account, note: note } : { pluginId: pluginId, account: account },
        ),
      );
      state.profiles = data && Array.isArray(data.accounts) ? data.accounts : [];
      renderProfiles();
      setProfileHint('已保存。内核已热刷新你的游戏账号匹配器。');
      wisp.toast('已保存游戏账号', { kind: 'ok' });
      return true;
    } catch (err) {
      setProfileHint(wisp.formatError(err), true);
      return false;
    }
  }

  async function removeProfile(pluginId, displayName) {
    const ok = await wisp.confirm({
      title: '解绑游戏账号？',
      body:
        '解绑后，伙伴将无法再据此认定「' +
        String(displayName || pluginId) +
        ' 里哪句话是你说的」。可以随时重新登记。',
      confirmText: '解绑',
      danger: true,
    });
    if (!ok) return;
    try {
      const data = wisp.unwrap(await wisp.api.play.profileRemove(pluginId));
      state.profiles = data && Array.isArray(data.accounts) ? data.accounts : [];
      renderProfiles();
      setProfileHint('已解绑。');
    } catch (err) {
      setProfileHint(wisp.formatError(err), true);
    }
  }

  function bindProfileEvents() {
    // 选中已绑定的插件时，把当前账号名与备注填进输入框 ——
    // 让「更新」看起来就是「改一下再保存」，而不是必须先解绑。
    const select = wisp.maybeById('play-profile-plugin');
    if (select) {
      select.addEventListener('change', function () {
        const bound = state.profiles.find(function (p) {
          return String(p.pluginId) === String(select.value);
        });
        const accountInput = wisp.maybeById('play-profile-account');
        const noteInput = wisp.maybeById('play-profile-note');
        if (!bound) {
          // 切到未绑定的插件：清空，避免把上一个账号名误存过去
          if (accountInput && accountInput.value === (select.__lastBoundAccount || '')) {
            accountInput.value = '';
            if (noteInput) noteInput.value = '';
          }
          select.__lastBoundAccount = '';
          return;
        }
        if (accountInput) accountInput.value = String(bound.account || '');
        if (noteInput) noteInput.value = String(bound.note || '');
        select.__lastBoundAccount = String(bound.account || '');
      });
    }

    const form = wisp.maybeById('play-profile-form');
    if (form) {
      form.addEventListener('submit', function (event) {
        event.preventDefault();
        const selectEl = wisp.maybeById('play-profile-plugin');
        const accountInput = wisp.maybeById('play-profile-account');
        const noteInput = wisp.maybeById('play-profile-note');
        const pluginId = selectEl ? selectEl.value : '';
        const account = accountInput ? accountInput.value.trim() : '';
        if (!pluginId) {
          setProfileHint('先选一个游戏插件', true);
          return;
        }
        if (!account) {
          setProfileHint('「我在这个游戏里叫」不能为空', true);
          return;
        }
        saveProfile(pluginId, account, noteInput ? noteInput.value.trim() : '').then(function (saved) {
          // 只有真的存成功了才清空。失败时保留用户输入，让他能直接改一下重试。
          if (!saved) return;
          if (accountInput) accountInput.value = '';
          if (noteInput) noteInput.value = '';
          if (selectEl) selectEl.__lastBoundAccount = '';
        });
      });
    }
  }


  // -------------------------------------------------------------------------
  // 插件列表
  // -------------------------------------------------------------------------

  function renderPlugins() {
    const list = wisp.byId('play-plugins');
    clear(list);

    if (state.plugins.length === 0) {
      const li = el('li', 'is-empty');
      li.textContent = '还没有可加入的游戏插件。安装插件并在设置里启用后，这里会出现。';
      list.appendChild(li);
      return;
    }

    for (const plugin of state.plugins) {
      const li = el('li');
      const head = el('div', 'companion-name');
      head.appendChild(el('span', 'micro ' + (plugin.ready ? 'is-active' : 'is-idle')));
      head.appendChild(el('span', null, String(plugin.displayName || plugin.pluginId)));
      li.appendChild(head);

      const parts = [];
      if (plugin.gameId) parts.push('游戏：' + plugin.gameId);
      parts.push(plugin.ready ? '已激活' : '未激活');
      if (plugin.identityUsernameOnly) parts.push('身份仅需用户名');
      li.appendChild(el('div', 'companion-sub', parts.join('　·　')));
      list.appendChild(li);
    }
  }

  // -------------------------------------------------------------------------
  // 位置表单
  // -------------------------------------------------------------------------

  /** 填插件下拉。 */
  function renderPluginSelect() {
    const select = wisp.byId('play-presence-plugin');
    const current = state.selectedPluginId || select.value;
    clear(select);

    const ready = state.plugins.filter(function (plugin) {
      return plugin.ready === true;
    });

    // 没有可加入的插件时不塞占位 option。
    // 放一个假的「（没有已激活的插件）」会让「下拉有几项」失去意义 ——
    // 那个数字本该等于「可加入的插件数」。空下拉 + 旁边的说明已经足够。
    if (ready.length === 0) {
      state.selectedPluginId = '';
      return;
    }

    for (const plugin of ready) {
      const option = el('option', null, String(plugin.displayName || plugin.pluginId));
      attrs(option, { value: plugin.pluginId });
      select.appendChild(option);
    }

    const stillThere = ready.some(function (p) { return p.pluginId === current; });
    if (stillThere) select.value = current;
    state.selectedPluginId = select.value;
  }

  function currentPlugin() {
    return state.plugins.find(function (plugin) {
      return plugin.pluginId === state.selectedPluginId;
    }) || null;
  }

  /** 按 `addressFields` 动态渲染地址表单。 */
  function renderAddressFields() {
    const host = wisp.byId('play-presence-fields');
    clear(host);

    const plugin = currentPlugin();
    if (!plugin) {
      // 没有可加入的插件时不要说「选一个插件」—— 没有可选的。
      const ready = state.plugins.filter(function (p) { return p.ready === true; });
      host.appendChild(
        el(
          'p',
          'hint',
          ready.length === 0
            ? '还没有已激活的游戏插件。装好插件并启用后，这里会自动出现地址表单。'
            : '选一个已激活的插件后填写地址。',
        ),
      );
      return;
    }

    const fields = Array.isArray(plugin.addressFields) ? plugin.addressFields : [];
    if (fields.length === 0) {
      host.appendChild(el('p', 'hint', '这个插件不需要地址字段。'));
      return;
    }

    // 上报过的值回填，方便修改
    const existing = state.presence && state.presence.present &&
      state.presence.pluginId === plugin.pluginId && state.presence.address
      ? state.presence.address
      : {};

    for (const field of fields) {
      const wrap = el('div', 'field');
      // `data-field-name` 是探针与「按 schema 渲染」这件事的共同锚点：
      // 有了它才能验证「界面上出现的字段 == 插件声明的字段」。
      attrs(wrap, { 'data-field-name': field.name });
      const id = 'presence-' + field.name;
      const label = el('label', null, field.name + (field.required ? ' *' : ''));
      attrs(label, { for: id });

      /** @type {HTMLElement} */
      let input;
      if (field.type === 'boolean') {
        input = el('select');
        attrs(input, { id: id });
        append(input, [
          (function () { const o = el('option', null, '是'); attrs(o, { value: 'true' }); return o; })(),
          (function () { const o = el('option', null, '否'); attrs(o, { value: 'false' }); return o; })(),
        ]);
      } else if (field.type === 'integer' || field.type === 'number') {
        input = el('input');
        attrs(input, { id: id, type: 'number', step: field.type === 'integer' ? '1' : 'any' });
      } else {
        input = el('input');
        attrs(input, { id: id, type: 'text' });
      }

      const saved = existing[field.name];
      if (saved !== undefined && saved !== null) {
        input.value = String(saved);
      }
      input.addEventListener('input', function () {
        state.addressValues[field.name] = input.value;
      });
      input.addEventListener('change', function () {
        state.addressValues[field.name] = input.value;
      });
      state.addressValues[field.name] = input.value;

      append(wrap, [label, input]);
      host.appendChild(wrap);
    }
  }

  /** 读取地址表单为对象。 */
  function collectAddress() {
    const plugin = currentPlugin();
    if (!plugin) return null;
    const fields = Array.isArray(plugin.addressFields) ? plugin.addressFields : [];
    /** @type {Record<string, string|number|boolean>} */
    const address = {};

    for (const field of fields) {
      const input = wisp.maybeById('presence-' + field.name);
      if (!input) continue;
      const raw = String(input.value || '').trim();
      if (raw === '') {
        if (field.required) {
          throw new Error('字段「' + field.name + '」必填');
        }
        continue;
      }
      if (field.type === 'boolean') {
        address[field.name] = raw === 'true';
      } else if (field.type === 'integer') {
        const num = Number.parseInt(raw, 10);
        if (!Number.isFinite(num)) throw new Error('字段「' + field.name + '」需要整数');
        address[field.name] = num;
      } else if (field.type === 'number') {
        const num = Number(raw);
        if (!Number.isFinite(num)) throw new Error('字段「' + field.name + '」需要数字');
        address[field.name] = num;
      } else {
        address[field.name] = raw;
      }
    }
    return address;
  }

  /** 渲染「我当前所在的世界」提示。 */
  function renderPresenceHint() {
    const node = wisp.byId('play-presence-hint');
    const presence = state.presence;
    if (!presence || presence.present !== true) {
      node.textContent = '还没告诉实体你在哪。填好地址后点上面的按钮。';
      return;
    }
    const when = presence.reportedAt ? '（' + wisp.relativeTime(presence.reportedAt) + '）' : '';
    node.textContent =
      '已上报：' + (presence.label || presence.pluginId || '') + when +
      '　·　之后在对话里邀请它一起玩即可';
  }

  // -------------------------------------------------------------------------
  // 伙伴状态
  // -------------------------------------------------------------------------

  let playJoinBusy = false;

  function renderStatus() {
    const list = wisp.byId('play-status');
    clear(list);

    const entityId = selectedEntityId();
    const hasActivePlay = state.statusGames.some(function (g) {
      return g.state === 'in-world' || g.state === 'joining' || g.state === 'leaving';
    });
    const joinBtn = wisp.maybeById('play-join');
    if (joinBtn) {
      joinBtn.disabled = !entityId || hasActivePlay || playJoinBusy;
      joinBtn.textContent = playJoinBusy ? '正在进入…' : '让它进入世界';
    }
    const leaveBtn = wisp.maybeById('play-leave');
    if (leaveBtn) {
      leaveBtn.disabled = !entityId || !hasActivePlay;
    }

    if (state.statusGames.length === 0) {
      const li = el('li', 'is-empty');
      li.textContent = '这位伙伴还没有在任何世界里';
      list.appendChild(li);
      return;
    }

    for (const game of state.statusGames) {
      const li = el('li');
      const head = el('div', 'companion-name');
      // `joining` / `leaving` 都算「正在玩」：伙伴要么正在进世界、要么正在出来，
      // 都不是「不在世界里」。与 `view-companions.js` 的圆点/微标同口径 ——
      // 同一份 entityPlayMap 在两个视图给出矛盾信号会让用户以为状态在跳。
      const playing =
        game.state === 'in-world' || game.state === 'joining' || game.state === 'leaving';
      head.appendChild(el('span', 'micro ' + (playing ? 'is-playing' : 'is-idle')));
      head.appendChild(el('span', null, String(game.gameId || game.pluginId || '游戏')));
      li.appendChild(head);

      const bits = [];
      if (game.state === 'in-world') {
        bits.push('正在 ' + (game.worldLabel || '某个世界'));
        bits.push('身份：' + describeIdentity(game));
      } else if (game.state === 'joining') {
        bits.push('正在进入…');
      } else if (game.state === 'leaving') {
        // 已发起离开、引擎尚未落地。与 `view-companions.js` 的 describeState 同口径。
        bits.push(
          game.worldLabel ? '正在退出（' + game.worldLabel + '）…' : '正在退出…',
        );
      } else if (game.state === 'idle') {
        bits.push('不在任何世界');
      } else {
        bits.push('状态未知');
      }
      if (game.joinCount > 0) bits.push('累计进入 ' + game.joinCount + ' 次');
      li.appendChild(el('div', 'companion-sub', bits.join('　·　')));
      list.appendChild(li);
    }
  }

  function describeIdentity(game) {
    if (game.identityMode === 'default-name') return '沿用它自己的名字';
    if (game.identityMode === 'configured') {
      const names = Array.isArray(game.identityFieldNames) ? game.identityFieldNames : [];
      return names.length > 0 ? '已配置（' + names.join(', ') + '）' : '已配置';
    }
    return '未知';
  }

  function selectedEntityId() {
    const select = wisp.maybeById('play-entity');
    return select && select.value ? select.value : null;
  }

  function setStatusHint(text, isError) {
    const node = wisp.maybeById('play-status-hint');
    if (!node) return;
    node.textContent = text || '';
    node.className = 'hint' + (isError ? ' is-error' : '');
  }

  // -------------------------------------------------------------------------
  // 数据加载
  // -------------------------------------------------------------------------

  async function loadPlugins() {
    try {
      const data = wisp.unwrap(await wisp.api.play.plugins());
      const plugins = data && Array.isArray(data.plugins) ? data.plugins : [];
      state.plugins = plugins;
      wisp.store.set('playPlugins', plugins);
      renderPlugins();
      renderPluginSelect();
      renderAddressFields();
    } catch (err) {
      const list = wisp.byId('play-plugins');
      clear(list);
      const li = el('li', 'is-empty');
      li.textContent = '加载插件失败：' + wisp.formatError(err);
      list.appendChild(li);
    }
  }

  async function loadPresence() {
    try {
      state.presence = wisp.unwrap(await wisp.api.play.presence());
      wisp.store.set('presence', state.presence);
      renderAddressFields();
      renderPresenceHint();
    } catch (err) {
      console.warn('[play] 拉取位置失败', err);
    }
  }

  async function loadStatus(entityId) {
    if (!entityId) {
      state.statusGames = [];
      renderStatus();
      return;
    }
    try {
      const data = wisp.unwrap(await wisp.api.play.status(entityId));
      state.statusGames = data && Array.isArray(data.games) ? data.games : [];

      // 同步到共享状态，让陪伴空间的微标跟着更新
      const map = Object.assign({}, wisp.store.get('entityPlayMap'));
      map[entityId] = data;
      wisp.store.set('entityPlayMap', map);

      renderStatus();
      setStatusHint('');
    } catch (err) {
      state.statusGames = [];
      renderStatus();
      setStatusHint('拉取状态失败：' + wisp.formatError(err), true);
    }
  }

  /** 把伙伴列表填进下拉。 */
  function fillEntitySelect() {
    const select = wisp.maybeById('play-entity');
    if (!select) return;
    const stored = wisp.store.get('entities') || [];
    // 防御性过滤：`store.entities` 现在由陪伴视图按「非 deleting」写入
    // （见 `loadEntities` 的拆分），这里再滤一遍是给未来的写入方兜底 ——
    // 已归档的伙伴不能出现在「加入世界」的候选里，内核会拒，
    // 但让用户先选再报错是很差的体验。
    const entities = stored.filter(function (entity) {
      return String(entity.status || 'active') !== 'deleting';
    });
    const current = select.value;
    clear(select);

    for (const entity of entities) {
      // 摘要视图的键是 `entityId`。用 `entity.id` 会得到 undefined，
      // 提交时被主进程判为「entityId 非法」。
      const entityId = String(entity.entityId || entity.id || '');
      if (!entityId) continue;
      const option = el('option', null, entity.displayName || entityId);
      attrs(option, { value: entityId });
      select.appendChild(option);
    }

    const ids = entities.map(function (e) { return String(e.entityId || e.id || ''); });
    if (current && ids.includes(current)) {
      select.value = current;
    } else {
      const selected = wisp.store.get('selectedEntityId');
      if (selected && ids.includes(String(selected))) select.value = String(selected);
    }
  }

  // -------------------------------------------------------------------------
  // 事件
  // -------------------------------------------------------------------------

  function bindEvents() {
    const refresh = wisp.maybeById('play-refresh');
    if (refresh) {
      refresh.addEventListener('click', function () {
        refresh.disabled = true;
        Promise.all([loadPlugins(), loadPresence()])
          .then(function () { return loadStatus(selectedEntityId()); })
          .finally(function () { refresh.disabled = false; });
      });
    }

    const pluginSelect = wisp.maybeById('play-presence-plugin');
    if (pluginSelect) {
      pluginSelect.addEventListener('change', function () {
        state.selectedPluginId = pluginSelect.value;
        state.addressValues = {};
        renderAddressFields();
      });
    }

    const report = wisp.maybeById('play-presence-report');
    if (report) {
      report.addEventListener('click', async function () {
        const plugin = currentPlugin();
        if (!plugin) {
          renderPresenceHint();
          wisp.toast('先选一个已激活的插件', { kind: 'warn' });
          return;
        }
        let address;
        try {
          address = collectAddress();
        } catch (err) {
          wisp.toast(wisp.formatError(err), { kind: 'danger' });
          return;
        }
        if (!address) return;

        report.disabled = true;
        try {
          state.presence = wisp.unwrap(
            await wisp.api.play.reportPresence({ pluginId: plugin.pluginId, address: address }),
          );
          wisp.store.set('presence', state.presence);
          renderPresenceHint();
          wisp.toast('已告诉实体你在这里', { kind: 'ok' });
        } catch (err) {
          wisp.toast(wisp.formatError(err), { kind: 'danger' });
        } finally {
          report.disabled = false;
        }
      });
    }

    const clearBtn = wisp.maybeById('play-presence-clear');
    if (clearBtn) {
      clearBtn.addEventListener('click', async function () {
        clearBtn.disabled = true;
        try {
          state.presence = wisp.unwrap(await wisp.api.play.clearPresence());
          wisp.store.set('presence', state.presence);
          renderAddressFields();
          renderPresenceHint();
          wisp.toast('已清除位置', { kind: 'ok' });
        } catch (err) {
          wisp.toast(wisp.formatError(err), { kind: 'danger' });
        } finally {
          clearBtn.disabled = false;
        }
      });
    }

    const entitySelect = wisp.maybeById('play-entity');
    if (entitySelect) {
      entitySelect.addEventListener('change', function () {
        loadStatus(entitySelect.value);
      });
    }

    const joinBtn = wisp.maybeById('play-join');
    if (joinBtn) {
      joinBtn.addEventListener('click', async function () {
        const entityId = selectedEntityId();
        if (!entityId) {
          setStatusHint('先选一个伙伴', true);
          return;
        }
        if (playJoinBusy) return;
        playJoinBusy = true;
        renderStatus();
        try {
          const res = wisp.unwrap(await wisp.api.play.join(entityId));
          const where = res && res.worldLabel ? '（' + res.worldLabel + '）' : '';
          wisp.toast('已让它进入世界' + where, { kind: 'ok' });
          await loadStatus(entityId);
        } catch (err) {
          const msg = wisp.formatError(err);
          setStatusHint(msg, true);
          wisp.toast(msg, { kind: 'danger' });
        } finally {
          playJoinBusy = false;
          renderStatus();
        }
      });
    }

    const leave = wisp.maybeById('play-leave');
    if (leave) {
      leave.addEventListener('click', async function () {
        const entityId = selectedEntityId();
        if (!entityId) {
          setStatusHint('先选一个伙伴', true);
          return;
        }
        const ok = await wisp.confirm({
          title: '让它退出世界？',
          body: '它当前所在的世界会断开，存档保留。下次可以再邀请它进去。',
          confirmText: '退出世界',
        });
        if (!ok) return;

        leave.disabled = true;
        try {
          wisp.unwrap(await wisp.api.play.leave(entityId, '界面操作'));
          wisp.toast('已让它退出世界', { kind: 'ok' });
          await loadStatus(entityId);
        } catch (err) {
          setStatusHint(wisp.formatError(err), true);
        } finally {
          leave.disabled = false;
        }
      });
    }
  }

  // -------------------------------------------------------------------------
  // 注册
  // -------------------------------------------------------------------------

  wisp.registerView('play', {
    mount() {
      bindEvents();
      bindProfileEvents();
      renderPlugins();
      renderStatus();
      renderProfiles();
    },
    onEnter() {
      fillEntitySelect();
      loadPlugins().then(function () {
        return loadPresence();
      }).then(function () {
        return loadStatus(selectedEntityId());
      }).then(function () {
        // 账号列表依赖插件列表（要把 pluginId 映射成可读名），所以放最后
        return loadProfiles();
      });
    },
    /** 供别处（如陪伴空间选中变化）刷新下拉 */
    refreshEntitySelect: fillEntitySelect,
  });
})(window);
