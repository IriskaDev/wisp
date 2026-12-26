// wisp preload —— sandbox 下的自包含 CommonJS。
//
// 只 require Electron 的 contextBridge / ipcRenderer；不 require 任何本地业务模块、
// 不访问 fs/child_process。暴露的是**固定方法集**：没有 invoke(channel)、
// 没有 request(method)、没有 ipcRenderer 对象、没有 token/文件 API。

const { contextBridge, ipcRenderer } = require('electron');

const CH = {
  providerPresets: 'wisp:provider:presets',
  providerList: 'wisp:provider:list',
  providerGet: 'wisp:provider:get',
  providerCreate: 'wisp:provider:create',
  providerUpdate: 'wisp:provider:update',
  providerDelete: 'wisp:provider:delete',
  secretSet: 'wisp:secret:set',
  providerModels: 'wisp:provider:models',
  providerTest: 'wisp:provider:test',
  // 自动窗口解析预览（只读）。通道名与 `dto.ts` 的 `IPC.providerResolveModelContext` 一致。
  providerResolveModelContext: 'wisp:provider:resolve-model-context',
  // 插件化 Provider 的窄通道（与内核 provider.protocols.list / provider.auth.* 一一对应）。
  providerProtocols: 'wisp:provider:protocols',
  providerAuthLogin: 'wisp:provider:auth-login',
  providerAuthCancel: 'wisp:provider:auth-cancel',
  providerAuthLogout: 'wisp:provider:auth-logout',
  acpList: 'wisp:provider:acp-list',
  acpDetect: 'wisp:provider:acp-detect',
  acpProbe: 'wisp:provider:acp-probe',
  acpSave: 'wisp:provider:acp-save',
  acpRemove: 'wisp:provider:acp-remove',
  entityList: 'wisp:entity:list',
  entityCreate: 'wisp:entity:create',
  entityInspect: 'wisp:entity:inspect',
  // ---- 档案热编辑：名称 / 模型绑定 / 模型参数 / 四份人格 ----
  entityUpdate: 'wisp:entity:update',
  // ---- Phase 2-A：伙伴生命周期 ----
  entitySetStatus: 'wisp:entity:set-status',
  entityMarkDeleting: 'wisp:entity:mark-deleting',
  // 回收站：恢复 / 彻底删除。两条独立通道，语义与 mark-deleting 各不相同。
  entityRestore: 'wisp:entity:restore',
  entityPurge: 'wisp:entity:purge',
  entityAvatarList: 'wisp:entity:avatar-list',
  entityAvatarPick: 'wisp:entity:avatar-pick',
  entityAvatarSet: 'wisp:entity:avatar-set',
  userSend: 'wisp:user:send',
  memoryReadRecent: 'wisp:memory:read-recent',
  chatTracesRecent: 'wisp:chat:traces-recent',
  chatTraceEvent: 'wisp:chat:trace-event',
  chatTraceImage: 'wisp:chat:trace-image',
  desktopStatus: 'wisp:desktop:status',
  desktopRestart: 'wisp:desktop:restart',
  // 一体化顶栏主题联动：只传 'light' | 'dark'，配色表在主进程
  desktopSetTitlebarTheme: 'wisp:desktop:set-titlebar-theme',
  desktopOpenMindWindow: 'wisp:desktop:open-mind-window',
  desktopSetWindowPin: 'wisp:desktop:set-window-pin',
  kernelHalt: 'wisp:kernel:halt',
  kernelResume: 'wisp:kernel:resume',
  // ---- Phase 2-A：运行监控 ----
  kernelMetrics: 'wisp:kernel:metrics',
  kernelQuota: 'wisp:kernel:quota',
  // ---- 诊断开关（推理过程采集）----
  kernelDiagnosticsGet: 'wisp:kernel:diagnostics-get',
  kernelDiagnosticsSet: 'wisp:kernel:diagnostics-set',
  desktopStateEvent: 'wisp:desktop:state',

  // ---- 玩法控制（T9）----
  playPlugins: 'wisp:play:plugins',
  playPresenceGet: 'wisp:play:presence-get',
  playPresenceReport: 'wisp:play:presence-report',
  playPresenceClear: 'wisp:play:presence-clear',
  playStatus: 'wisp:play:status',
  playJoin: 'wisp:play:join',
  playLeave: 'wisp:play:leave',

  // ---- 插件管理（Wave 4 T4.2）----
  pluginsList: 'wisp:plugins:list',
  pluginsEnable: 'wisp:plugins:enable',
  pluginsDisable: 'wisp:plugins:disable',
  pluginsConfigure: 'wisp:plugins:configure',

  // ---- Phase 2-A：我的游戏账号 ----
  playProfileList: 'wisp:play:profile-list',
  playProfileSet: 'wisp:play:profile-set',
  playProfileRemove: 'wisp:play:profile-remove',
  // ---- Phase 2-B-1：世界功能笔记（只读） ----
  playNotesList: 'wisp:play:notes-list',
  // ---- Phase 2-B-2：实时状态槽（只读） ----
  playStateGet: 'wisp:play:state-get',
  // ---- 实体级游玩配置 ----
  playEntityConfigList: 'wisp:play:entity-config-list',
  playEntityConfigSet: 'wisp:play:entity-config-set',
  // ---- Phase 2-B-1：记忆 v2 检视与撤回 ----
  memoryOverview: 'wisp:memory:overview',
  memoryRetract: 'wisp:memory:retract',
  memoryFilter: 'wisp:memory:filter',
  groupList: 'wisp:chat:group-list',
  groupCreate: 'wisp:chat:group-create',
  groupUpdate: 'wisp:chat:group-update',
  groupDelete: 'wisp:chat:group-delete',
  groupMessages: 'wisp:chat:group-messages',
  groupSay: 'wisp:chat:group-say',
  groupNudge: 'wisp:chat:group-nudge',
  groupEvent: 'wisp:chat:group-event',
  autonomyGet: 'wisp:chat:autonomy-get',
  autonomySet: 'wisp:chat:autonomy-set',
  autonomyTrigger: 'wisp:chat:autonomy-trigger',
};

/** 只允许一层的回调；不把 Electron event/sender 传给页面。 */
function subscribeChannel(channel, callback) {
  if (typeof callback !== 'function') {
    return () => undefined;
  }
  const listener = (_event, payload) => {
    try {
      callback(payload);
    } catch {
      /* 页面回调异常不影响主进程 */
    }
  };
  ipcRenderer.on(channel, listener);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    ipcRenderer.removeListener(channel, listener);
  };
}

function subscribe(callback) {
  return subscribeChannel(CH.desktopStateEvent, callback);
}

const wisp = {
  providers: {
    presets: () => ipcRenderer.invoke(CH.providerPresets, {}),
    list: (query) => ipcRenderer.invoke(CH.providerList, query === undefined ? {} : { query }),
    get: (providerId) => ipcRenderer.invoke(CH.providerGet, { providerId }),
    create: (input) => ipcRenderer.invoke(CH.providerCreate, input),
    update: (input) => ipcRenderer.invoke(CH.providerUpdate, input),
    delete: (input) => ipcRenderer.invoke(CH.providerDelete, input),
    setSecret: (input) => ipcRenderer.invoke(CH.secretSet, input),
    fetchModels: (providerId) => ipcRenderer.invoke(CH.providerModels, { providerId }),
    test: (providerId) => ipcRenderer.invoke(CH.providerTest, { providerId }),
    // 「自动」窗口的解析预览：只读、纯内核计算。
    // 挂在 providers 下而不是新开顶层键 —— `U1` / `E7` 锁死了 `window.wisp`
    // 的顶层键集合，新增一个顶层命名空间会直接打穿那条不变量。
    resolveModelContext: (input) =>
      ipcRenderer.invoke(CH.providerResolveModelContext, input),
    // ---- 插件化 Provider（4 个具体动作，无通用转发口）----
    //
    // 方法名都避开 U1 的 /^(invoke|send|request|call|rpc|exec|emit)$/ 启发式正则；
    // 入参都是固定形状（providerId 或空对象），主进程逐字段校验后再调内核。
    protocols: () => ipcRenderer.invoke(CH.providerProtocols, {}),
    authLogin: (providerId) => ipcRenderer.invoke(CH.providerAuthLogin, { providerId }),
    authCancel: (providerId) => ipcRenderer.invoke(CH.providerAuthCancel, { providerId }),
    authLogout: (providerId) => ipcRenderer.invoke(CH.providerAuthLogout, { providerId }),
    acpList: () => ipcRenderer.invoke(CH.acpList, {}),
    acpDetect: () => ipcRenderer.invoke(CH.acpDetect, {}),
    acpProbe: (id) => ipcRenderer.invoke(CH.acpProbe, { id }),
    acpSave: (input) => ipcRenderer.invoke(CH.acpSave, input),
    acpRemove: (id) => ipcRenderer.invoke(CH.acpRemove, { id }),
  },
  entities: {
    list: () => ipcRenderer.invoke(CH.entityList, {}),
    create: (input) => ipcRenderer.invoke(CH.entityCreate, input),
    inspect: (entityId) => ipcRenderer.invoke(CH.entityInspect, { entityId }),
    // 档案热编辑。`update` 不在 U1 的 /^(invoke|send|request|call|rpc|exec|emit)$/
    // 启发式名单里，语义也是具体动作，不是通用转发口。
    update: (input) => ipcRenderer.invoke(CH.entityUpdate, input),
    setStatus: (entityId, status) => ipcRenderer.invoke(CH.entitySetStatus, { entityId, status }),
    markDeleting: (entityId) => ipcRenderer.invoke(CH.entityMarkDeleting, { entityId }),
    // 回收站的两个动作。`restore` / `purge` 都不在 U1 的
    // /^(invoke|send|request|call|rpc|exec|emit)$/ 启发式名单里，语义也都是
    // 具体动作而非通用转发口。挂在 entities 下 —— `U1` / `E7` / `E11` 要求
    // `window.wisp` 顶层恰好 7 个键，开第 8 个命名空间会直接打穿那条不变量。
    restore: (entityId) => ipcRenderer.invoke(CH.entityRestore, { entityId }),
    purge: (entityId) => ipcRenderer.invoke(CH.entityPurge, { entityId }),
    listAvatars: () => ipcRenderer.invoke(CH.entityAvatarList, {}),
    pickAvatar: (entityId) =>
      ipcRenderer.invoke(CH.entityAvatarPick, entityId === undefined ? {} : { entityId }),
    setAvatar: (entityId, bytes) => ipcRenderer.invoke(CH.entityAvatarSet, { entityId, bytes }),
  },
  // 对话：发消息 + 读该实体的对话记录。两个都只收固定形状的参数，
  // 没有「传任意方法名」的口子。
  //
  // 方法名用 say 而不是 send：U1 的 V4 断言会用
  // /^(invoke|send|request|call|rpc|exec|emit)$/ 这个正则按**名字**扫
  // 通用转发通道，`send` 会命中。这里不是绕检测 —— 那个正则本身就是
  // 基于名字的启发式（真正的通用通道可以叫任何名字），所以另外在
  // V4 探针里补了「bridge 上没有 ipcRenderer / invoke 可达」的实断言。
  chat: {
    say: (entityId, text) => ipcRenderer.invoke(CH.userSend, { entityId, text }),
    recent: (entityId, limit) =>
      ipcRenderer.invoke(CH.memoryReadRecent, limit === undefined ? { entityId } : { entityId, limit }),
    /**
     * 记忆 v2（Phase 2-B-1）挂在 `chat` 下，**不新开顶层命名空间**。
     *
     * 记忆本来就属于对话的产物（`memory.read-recent` 也一直在这里），
     * 而且 `E7` / `U1` 对 `window.wisp` 顶层键数有上限 —— 当前基线是 7 个
     *（providers / entities / chat / desktop / kernel / play / plugins），
     * 开第 8 个会把那条不变量打破。
     *
     * `overview` 是**一条**通道而不是三条：界面打开「记忆」页签时要同时看到
     * 三张表，分三次往返会让面板闪三次。主进程内部并发拉三个内核 RPC 再合并。
     */
    memoryList: (entityId, limit) =>
      ipcRenderer.invoke(
        CH.memoryOverview,
        limit === undefined ? { entityId } : { entityId, limit },
      ),
    memoryRetract: (entityId, input) =>
      ipcRenderer.invoke(CH.memoryRetract, {
        entityId,
        kind: input.kind,
        id: input.id,
      }),
    /**
     * 关键词过滤（走内核 FTS5/分词）。
     *
     * 渲染层不能自己 `includes` —— 中文没有分词，`喜欢咖啡` 匹配不到
     * `偏好 咖啡`。这条通道返回的是命中 id 集合，界面拿它做显示过滤。
     */
    memoryFilter: (entityId, query) =>
      ipcRenderer.invoke(CH.memoryFilter, { entityId, query }),
    recentTraces: (entityId, limit) =>
      ipcRenderer.invoke(
        CH.chatTracesRecent,
        limit === undefined ? { entityId } : { entityId, limit },
      ),
    traceImage: (entityId, imageId) =>
      ipcRenderer.invoke(CH.chatTraceImage, { entityId, imageId }),
    onTrace: (callback) => subscribeChannel(CH.chatTraceEvent, callback),
    groupList: () => ipcRenderer.invoke(CH.groupList, {}),
    groupCreate: (input) => ipcRenderer.invoke(CH.groupCreate, input),
    groupUpdate: (input) => ipcRenderer.invoke(CH.groupUpdate, input),
    groupDelete: (groupId) => ipcRenderer.invoke(CH.groupDelete, { groupId }),
    groupMessages: (groupId, limit) =>
      ipcRenderer.invoke(
        CH.groupMessages,
        limit === undefined ? { groupId } : { groupId, limit },
      ),
    groupSay: (groupId, text) => ipcRenderer.invoke(CH.groupSay, { groupId, text }),
    groupNudge: (groupId, hint) =>
      ipcRenderer.invoke(
        CH.groupNudge,
        hint === undefined ? { groupId } : { groupId, hint },
      ),
    onGroupEvent: (callback) => subscribeChannel(CH.groupEvent, callback),
    autonomyGet: (entityId) => ipcRenderer.invoke(CH.autonomyGet, { entityId }),
    autonomySet: (input) => ipcRenderer.invoke(CH.autonomySet, input),
    autonomyTrigger: (entityId) => ipcRenderer.invoke(CH.autonomyTrigger, { entityId }),
  },
  desktop: {
    status: () => ipcRenderer.invoke(CH.desktopStatus, {}),
    restart: () => ipcRenderer.invoke(CH.desktopRestart, {}),
    onState: (callback) => subscribe(callback),
    /**
     * 把界面主题同步给原生窗口（titleBarOverlay 配色）。
     *
     * 只接受 'light' | 'dark' 这种语义值 —— 配色映射表在主进程，
     * 渲染层既拿不到也传不进任意 hex。挂在 desktop 下而不是新开顶层键：
     * `U1` / `E7` / `E11` 都要求 `window.wisp` 顶层恰好 7 个键。
     */
    setTitlebarTheme: (theme) => ipcRenderer.invoke(CH.desktopSetTitlebarTheme, { theme }),
    openMindWindow: (entityId) =>
      ipcRenderer.invoke(
        CH.desktopOpenMindWindow,
        entityId === undefined ? {} : { entityId },
      ),
    setWindowPin: (pinned) => ipcRenderer.invoke(CH.desktopSetWindowPin, { pinned }),
  },
  kernel: {
    halt: (reason) => ipcRenderer.invoke(CH.kernelHalt, reason === undefined ? {} : { reason }),
    resume: () => ipcRenderer.invoke(CH.kernelResume, {}),
    metrics: () => ipcRenderer.invoke(CH.kernelMetrics, {}),
    quota: (entityId) =>
      ipcRenderer.invoke(CH.kernelQuota, entityId === undefined ? {} : { entityId }),
    // 诊断开关：两个具体动作，不是通用转发口；方法名避开
    // U1 的 /^(invoke|send|request|call|rpc|exec|emit)$/ 启发式正则。
    //
    // `setDiagnostics` 只转交 `captureReasoning` 一个字段，**不做类型强转**：
    // 传了个非布尔就该由主进程按 `DESKTOP_PROTOCOL_ERROR` 拒掉，
    // 在这里悄悄转成 false 会把调用方的类型错误掩盖成"关掉了"。
    diagnostics: () => ipcRenderer.invoke(CH.kernelDiagnosticsGet, {}),
    setDiagnostics: (input) =>
      ipcRenderer.invoke(CH.kernelDiagnosticsSet, {
        captureReasoning: input === undefined || input === null ? undefined : input.captureReasoning,
      }),
  },
  // 玩法：一个命名空间、固定方法。
  //
  // 没有 `rpc(method, params)` 这种通用转发口——
  // 方法名都是具体动作，且都避开了 U1 的
  // /^(invoke|send|request|call|rpc|exec|emit)$/ 启发式正则。
  play: {
    plugins: () => ipcRenderer.invoke(CH.playPlugins, {}),
    presence: () => ipcRenderer.invoke(CH.playPresenceGet, {}),
    reportPresence: (input) => ipcRenderer.invoke(CH.playPresenceReport, input),
    clearPresence: () => ipcRenderer.invoke(CH.playPresenceClear, {}),
    status: (entityId) => ipcRenderer.invoke(CH.playStatus, { entityId }),
    join: (entityId, pluginId) =>
      ipcRenderer.invoke(
        CH.playJoin,
        pluginId === undefined ? { entityId } : { entityId, pluginId },
      ),
    leave: (entityId, reason) =>
      ipcRenderer.invoke(
        CH.playLeave,
        reason === undefined ? { entityId } : { entityId, reason },
      ),
    profileList: () => ipcRenderer.invoke(CH.playProfileList, {}),
    profileSet: (input) => ipcRenderer.invoke(CH.playProfileSet, input),
    profileRemove: (pluginId) => ipcRenderer.invoke(CH.playProfileRemove, { pluginId }),
    notes: (entityId) => ipcRenderer.invoke(CH.playNotesList, { entityId }),
    state: (entityId) => ipcRenderer.invoke(CH.playStateGet, { entityId }),
    // 实体级游玩配置：读 / 写各一条。刻意不合并成「带 action 参数」的单条——
    // 那等于把通用转发口开回来。方法名同样避开 U1 的启发式正则。
    entityConfigList: (entityId) =>
      ipcRenderer.invoke(CH.playEntityConfigList, { entityId }),
    entityConfigSet: (input) => ipcRenderer.invoke(CH.playEntityConfigSet, input),
  },
  // 插件管理：四条固定方法，无通用转发口，方法名避开 U1 启发式正则。
  plugins: {
    list: () => ipcRenderer.invoke(CH.pluginsList, {}),
    enable: (pkg) => ipcRenderer.invoke(CH.pluginsEnable, { package: pkg }),
    disable: (pkg) => ipcRenderer.invoke(CH.pluginsDisable, { package: pkg }),
    configure: (pkg, config) => ipcRenderer.invoke(CH.pluginsConfigure, { package: pkg, config }),
  },
};

contextBridge.exposeInMainWorld('wisp', wisp);
