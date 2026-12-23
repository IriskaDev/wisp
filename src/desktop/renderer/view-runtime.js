/**
 * 运行控制台视图：内核状态 + 安全闸门 + 伙伴运行总览。
 *
 * 两处历史缺陷在这里修掉：
 *   1. 旧版把急停做成两张重复的红框卡片，用户不知道点哪个；
 *   2. `V10` 锁冲突只停在 `#status-message`，默认首屏已经不在这里，
 *      用户打开界面看不到失败原因 —— 现在全局横幅也写一份（在 app.js）。
 *
 * 保留的探针锚点：`#status-message` / `#status-kv` / `#status-halt` /
 * `#status-resume` / `#status-restart` / `#status-refresh` /
 * `#status-halt-hint` / `#status-entities` / `#status-groups`。
 */
(function (global) {
  'use strict';

  const wisp = (global.__wisp = global.__wisp || {});
  const { el, attrs, append, clear } = wisp;

  const state = {
    /** @type {any|null} */
    snapshot: null,
    /** @type {any|null} 最近一次成功读到的诊断视图（失败时保留旧值，不伪造关闭） */
    diagnostics: null,
    /**
     * 切换 IPC 是否在途。
     *
     * `render()` 由 pollStatus 周期驱动，会在 set 的 IPC 尚未返回时重渲染，
     * 把复选框刷回旧值并重新启用 —— 用户看起来是"点了又跳回去"，还可能重复提交。
     * 在途期间跳过复选框的状态同步（其它文案仍然更新）。
     */
    diagnosticsInFlight: false,
  };
  let diagnosticsSeq = 0;

  /**
   * 内核实体状态的中文标签。
   *
   * 只翻译，不改变语义：`deleting` 在界面上统一叫「已归档」，
   * 与陪伴视图的生命周期按钮、已归档弹窗用同一套说法。未知值原样回落到
   * 英文枚举 —— 那是两侧版本不一致的信号，藏起来反而更难排查。
   */
  const ENTITY_STATUS_LABELS = {
    active: '运行中',
    paused: '已暂停',
    deleting: '已归档',
  };

  // -------------------------------------------------------------------------
  // 渲染
  // -------------------------------------------------------------------------

  function setMessage(text, isError) {
    const node = wisp.maybeById('status-message');
    if (!node) return;
    node.textContent = text || '';
    node.className = 'message' + (isError ? ' is-error' : '');
  }

  /**
   * 写 `#status-kv`。
   *
   * `V9` 探针读这里的文本：急停前要含「运行中」，急停后要含「已急停」。
   * 只保留对用户真正有价值的运行状态、PID 与数据目录（带复制），
   * 不再重复展示 bootId / revision / haltGeneration 等内部调试字段。
   */
  function renderKv(snapshot) {
    const kv = wisp.maybeById('status-kv');
    if (!kv) return;
    clear(kv);
    kv.classList.remove('is-hidden');

    const kernel = snapshot && snapshot.kernel ? snapshot.kernel : null;
    if (!kernel) {
      kv.appendChild(el('dt', null, '状态'));
      kv.appendChild(el('dd', null, '内核未就绪'));
      return;
    }

    const rows = [
      ['状态', kernel.halted ? '已急停' : '运行中'],
      ['进程 PID', String(kernel.pid || '未知')],
      ['数据目录', String(snapshot.dataDir || '')],
    ];

    for (const [key, value] of rows) {
      if (key === '数据目录' && !value) continue;
      kv.appendChild(el('dt', null, key));
      const dd = el('dd');
      if (key === '数据目录') {
        dd.appendChild(el('span', 'mono', value));
        const copy = el('button', 'icon-btn', null);
        attrs(copy, { type: 'button', title: '复制数据目录' });
        copy.appendChild(wisp.svgIcon('copy'));
        copy.addEventListener('click', async function () {
          const ok = await wisp.copyText(value);
          wisp.toast(ok ? '已复制' : '复制失败', { kind: ok ? 'ok' : 'danger' });
        });
        dd.appendChild(copy);
      } else {
        dd.textContent = value;
      }
      kv.appendChild(dd);
    }
  }

  /** 急停按钮与提示的状态联动。 */
  function renderHaltControls(snapshot) {
    const kernel = snapshot && snapshot.kernel ? snapshot.kernel : null;
    const halted = !!(kernel && kernel.halted);

    const halt = wisp.maybeById('status-halt');
    const resume = wisp.maybeById('status-resume');
    if (halt) halt.disabled = halted;
    if (resume) resume.disabled = !halted;

    // E2 会匹配「重启」二字
    const hint = wisp.maybeById('status-halt-hint');
    if (hint) {
      hint.textContent = halted
        ? '已急停。重启内核后仍会保持急停状态，需要手动恢复。'
        : '急停会立即停止所有模型调用与身体动作，重启内核后仍保持。';
    }

    // 导航轨的快捷急停跟着变红
    const quick = wisp.maybeById('quick-halt');
    if (quick) quick.classList.toggle('is-armed', halted);
  }

  /** 内核详情已合并进 `#status-kv`，这里清空锚点容器，不再渲染重复卡片。 */
  function renderGroups() {
    const host = wisp.maybeById('status-groups');
    if (host) clear(host);
  }

  /** 伙伴运行总览，点击直达陪伴空间。 */
  function renderEntities(snapshot) {
    const list = wisp.maybeById('status-entities');
    if (!list) return;
    clear(list);

    const kernel = snapshot && snapshot.kernel ? snapshot.kernel : null;
    const entities = kernel && Array.isArray(kernel.entities) ? kernel.entities : [];

    if (entities.length === 0) {
      const li = el('li', 'is-empty');
      li.textContent = '还没有伙伴';
      list.appendChild(li);
      return;
    }

    for (const entity of entities) {
      const li = el('li');
      const button = el('button', 'companion');
      attrs(button, { type: 'button' });

      button.appendChild(wisp.avatar(entity.entityId, entity.displayName, 'sm'));
      const main = el('div', 'companion-main');
      const nameRow = el('div', 'companion-name');
      nameRow.appendChild(
        el('span', 'micro ' + (entity.status === 'active' ? 'is-active' : 'is-idle')),
      );
      nameRow.appendChild(el('span', null, String(entity.displayName || entity.entityId)));
      main.appendChild(nameRow);
      // 状态用可读中文。`deleting` 如实标成「已归档」而不是直接甩
      // 一个英文枚举给用户看 —— 这个面板是排障用的，但也该和产品口径一致。
      const statusText =
        ENTITY_STATUS_LABELS[String(entity.status || '')] || String(entity.status || '未知');
      main.appendChild(el('div', 'companion-sub', '状态：' + statusText));
      button.appendChild(main);

      button.addEventListener('click', function () {
        wisp.showView('companions');
        const controller = wisp.views && wisp.views['companions'];
        if (controller && typeof controller.select === 'function') {
          controller.select(entity.entityId);
        }
      });

      li.appendChild(button);
      list.appendChild(li);
    }
  }

  /** 渲染整页。 */
  function render(snapshot) {
    state.snapshot = snapshot || state.snapshot;
    const current = state.snapshot;
    renderKv(current);
    renderHaltControls(current);
    renderGroups(current);
    renderEntities(current);

    // 诊断卡片优先用 `kernel.status.diagnostics` 的快照值（与刷新同源），
    // 拿不到时保留上次成功读取的结果；set 在途期间不覆盖开关态与提示。
    if (!state.diagnosticsInFlight) {
      const kernelForDiag = current && current.kernel ? current.kernel : null;
      if (kernelForDiag && kernelForDiag.diagnostics) {
        state.diagnostics = kernelForDiag.diagnostics;
        renderDiagnostics(kernelForDiag.diagnostics, null, false);
      } else {
        renderDiagnostics(state.diagnostics, null, false);
      }
    }

    // 锁冲突要写进 #status-message（E3 匹配这条）
    const error = current && current.error ? current.error : null;
    if (current && current.lifecycle === 'failed' && error && error.lockPath) {
      const pidText =
        typeof error.holderPid === 'number' ? 'pid ' + error.holderPid : 'pid 未知';
      setMessage(
        '数据目录已被占用。锁文件：' + error.lockPath + '　占用进程 ' + pidText +
          '　·　不会附着到该进程，也不会自动清锁。',
        true,
      );
      return;
    }

    // 急停态在消息区也要有一句，否则人切到控制台只看到一堆指标、
    // 不知道「现在模型根本不会回话」这件事。
    const kernel = current && current.kernel ? current.kernel : null;
    if (kernel && kernel.halted === true) {
      setMessage('已急停。所有模型调用与身体动作均已停止，需要手动恢复。', false);
    } else {
      setMessage('', false);
    }
  }

  // -------------------------------------------------------------------------
  // 诊断开关：模型思考过程采集
  // -------------------------------------------------------------------------
  /**
   * 三条硬约束（任务书 §2.4 第 3 条）：
   *   1. 勾选变化 → 调 `window.wisp.kernel.setDiagnostics`；失败必须**回滚勾选态**并写明原因
   *      （典型失败是环境变量锁定，此时界面上的勾选没有意义）。
   *   2. `hint` 要讲清安全边界：记录写到哪里、不会进对话/记忆/公屏。
   *   3. `source === 'env'` 时禁用复选框并明说「由环境变量控制」，
   *      而不是让用户点了才发现被拒。
   */

  /** 开关当前是否处于「用户可操作」状态（未加载或 env 锁定时为否）。 */
  function diagEditable(view) {
    return Boolean(view && view.source !== 'env');
  }

  function renderDiagnostics(view, hintOverride, hintIsError) {
    const card = wisp.maybeById('diag-reasoning-card');
    const checkbox = wisp.maybeById('diag-capture-reasoning');
    const hint = wisp.maybeById('diag-reasoning-hint');

    if (!card || !checkbox || !hint) return;

    if (!view) {
      // 未拿到数据时不要伪造「关闭」：只说还没读到，勾选保持不动并禁用。
      checkbox.disabled = true;
      if (hintOverride) {
        hint.textContent = hintOverride;
        hint.className = 'hint' + (hintIsError ? ' is-error' : '');
      } else {
        hint.textContent = '诊断状态尚未读取。';
        hint.className = 'hint';
      }
      return;
    }

    const locked = view.source === 'env';
    if (!state.diagnosticsInFlight) {
      checkbox.checked = view.captureReasoning === true;
      checkbox.disabled = locked;
    }

    if (hintIsError && hintOverride) {
      hint.textContent = hintOverride;
      hint.className = 'hint is-error';
      return;
    }

    const parts = [];
    if (locked) {
      parts.push('当前由环境变量 WISP_CAPTURE_REASONING 控制，界面暂不可覆盖。');
    } else {
      parts.push(
        view.captureReasoning
          ? '已开启：每步原生思考过程与工具调用会追加写入对应伙伴目录 entities/<id>/transcripts/。'
          : '已关闭：不收集、不写入任何思考过程。',
      );
    }
    parts.push('记录只进该伙伴的转录文件，不会注入对话、记忆或公屏发言；空响应仍按失败处理。');
    hint.textContent = parts.join('');
    hint.className = 'hint' + (locked ? ' is-warn' : '');
  }

  /** 拉一次诊断状态（失败写 hint，但不清空已有勾选态）。 */
  async function loadDiagnostics() {
    const seq = ++diagnosticsSeq;
    try {
      const view = wisp.unwrap(await wisp.api.kernel.diagnostics());
      if (seq !== diagnosticsSeq || state.diagnosticsInFlight) return;
      state.diagnostics = view;
      renderDiagnostics(view, null, false);
    } catch (err) {
      if (seq !== diagnosticsSeq || state.diagnosticsInFlight) return;
      renderDiagnostics(state.diagnostics, '诊断状态拉取失败：' + wisp.formatError(err), true);
    }
  }

  // -------------------------------------------------------------------------
  // 事件绑定
  // -------------------------------------------------------------------------

  function bindEvents() {
    const refresh = wisp.maybeById('status-refresh');
    if (refresh) {
      refresh.addEventListener('click', async function () {
        refresh.disabled = true;
        try {
          const snapshot = await wisp.refreshDesktopState();
          render(snapshot);
          await loadDiagnostics();
        } finally {
          refresh.disabled = false;
        }
      });
    }

    // 急停在应用壳里也有一个入口；这里走确认弹窗
    const halt = wisp.maybeById('status-halt');
    if (halt) {
      halt.addEventListener('click', async function () {
        const ok = await wisp.confirm({
          title: '确认急停？',
          body: '急停会立即停止所有模型调用与身体动作。重启内核后仍保持急停状态。',
          confirmText: '急停',
          danger: true,
        });
        if (!ok) return;
        halt.disabled = true;
        try {
          wisp.unwrap(await wisp.api.kernel.halt('界面手动急停'));
          wisp.toast('已急停', { kind: 'warn' });
          // 状态由快照驱动：render() 会按 `kernel.halted` 把本按钮置灰。
          // 不要在这里 `finally { halt.disabled = false }` —— 那会把刚设好的
          // 「已急停 → 按钮禁用」又翻回去，界面上按钮能重复点，人看不出已急停。
          const snapshot = await wisp.refreshDesktopState();
          render(snapshot);
        } catch (err) {
          setMessage(wisp.formatError(err), true);
          halt.disabled = false;
        }
      });
    }

    const resume = wisp.maybeById('status-resume');
    if (resume) {
      resume.addEventListener('click', async function () {
        resume.disabled = true;
        try {
          wisp.unwrap(await wisp.api.kernel.resume());
          wisp.toast('已恢复', { kind: 'ok' });
          // 同上：按钮可用性交给 render() 按 `kernel.halted` 决定
          const snapshot = await wisp.refreshDesktopState();
          render(snapshot);
        } catch (err) {
          setMessage(wisp.formatError(err), true);
          resume.disabled = false;
        }
      });
    }

    const restart = wisp.maybeById('status-restart');
    if (restart) {
      restart.addEventListener('click', async function () {
        const ok = await wisp.confirm({
          title: '重启内核？',
          body: '进行中的模型调用会被中断。急停状态在重启后仍然保持。',
          confirmText: '重启',
        });
        if (!ok) return;
        restart.disabled = true;
        try {
          const snapshot = wisp.unwrap(await wisp.api.desktop.restart());
          render(snapshot);
          wisp.toast('内核已重启', { kind: 'ok' });
        } catch (err) {
          setMessage(wisp.formatError(err), true);
        } finally {
          restart.disabled = false;
        }
      });
    }

    bindDiagnosticsEvents();
  }

  /** 诊断开关的事件绑定（与其它绑定分开：它的失败处理是「回滚勾选态」）。 */
  function bindDiagnosticsEvents() {
    const checkbox = wisp.maybeById('diag-capture-reasoning');
    if (!checkbox) return;

    checkbox.addEventListener('change', async function () {
      const desired = checkbox.checked === true;
      // env 锁定时复选框本来就 disabled；这里再挡一次，避免合成事件绕过。
      if (!diagEditable(state.diagnostics)) {
        checkbox.checked = !desired;
        renderDiagnostics(state.diagnostics, null, false);
        return;
      }

      checkbox.disabled = true;
      state.diagnosticsInFlight = true;
      diagnosticsSeq += 1;
      try {
        const view = wisp.unwrap(
          await wisp.api.kernel.setDiagnostics({ captureReasoning: desired }),
        );
        state.diagnostics = view;
        state.diagnosticsInFlight = false;
        renderDiagnostics(view, null, false);
        wisp.toast(desired ? '已开启思考过程采集' : '已关闭思考过程采集', {
          kind: 'ok',
        });
        // 状态由快照驱动：刷新一次让 `#status-*` 与开关保持一致。
        const snapshot = await wisp.refreshDesktopState();
        render(snapshot);
      } catch (err) {
        // 关键：失败必须把勾选态翻回去。否则界面显示"已开"，
        // 而内核其实没开（最常见原因：环境变量锁定）。
        state.diagnosticsInFlight = false;
        checkbox.checked = !desired;
        state.diagnostics = state.diagnostics || null;
        renderDiagnostics(
          state.diagnostics,
          '切换失败：' + wisp.formatError(err),
          true,
        );
      } finally {
        state.diagnosticsInFlight = false;
        checkbox.disabled = !diagEditable(state.diagnostics);
      }
    });
  }

  // -------------------------------------------------------------------------
  // 注册
  // -------------------------------------------------------------------------

  wisp.registerView('runtime', {
    mount() {
      bindEvents();
      if (wisp.store && typeof wisp.store.on === 'function') {
        wisp.store.on('avatarRevision', function () {
          if (state.snapshot) renderEntities(state.snapshot);
        });
      }
      render(null);
    },
    onEnter() {
      wisp.refreshDesktopState().then(function (snapshot) {
        render(snapshot);
      });
      // 诊断状态独立拉取：`kernel.status.diagnostics` 与两条专用 RPC 双保险，
      // 老内核不带该字段时仍能从专用通道读到。
      loadDiagnostics();
      return Promise.resolve();
    },
    render,
    loadDiagnostics,
  });
})(window);
