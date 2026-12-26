/**
 * 桌面侧纯数据类型（design.md §11.3）。
 *
 * 这个文件**只有类型与常量**：不 import Electron、不 import 内核实现、
 * 不在运行时碰 fs/child_process。renderer 与 preload 都能安全引用它，
 * 又不会因此获得任何能力。
 */

/** 有限 IPC 通道名（design §11.2 的白名单，一处定义、三处使用）。 */
export const IPC = {
  providerPresets: 'wisp:provider:presets',
  providerList: 'wisp:provider:list',
  providerGet: 'wisp:provider:get',
  providerCreate: 'wisp:provider:create',
  providerUpdate: 'wisp:provider:update',
  providerDelete: 'wisp:provider:delete',
  secretSet: 'wisp:secret:set',
  providerModels: 'wisp:provider:models',
  providerTest: 'wisp:provider:test',
  /**
   * 只读：预览「这个 provider/model 在自动模式下会按多大窗口运行」。
   *
   * 挂在 `providers` 命名空间下（**不新增 `window.wisp` 顶层键**，`U1` 锁死了
   * 顶层键集合）：它描述的正是「这个提供商的这个模型有多大能力」，
   * 与 `fetchModels` 同域。
   */
  providerResolveModelContext: 'wisp:provider:resolve-model-context',
  // ---- 插件化 Provider 的窄通道（4 条，固定入参）----
  //
  // 与内核 `provider.protocols.list` / `provider.auth.*` 一一对应。
  // 不设 `wisp:provider:rpc` 之类的通用转发口：`U1` / `E7` 的白名单断言
  // 正是要防这个，所以一条通道一个动作。
  providerProtocols: 'wisp:provider:protocols',
  providerAuthLogin: 'wisp:provider:auth-login',
  providerAuthCancel: 'wisp:provider:auth-cancel',
  providerAuthLogout: 'wisp:provider:auth-logout',
  // ---- 外部 CLI / ACP 代理（挂在 providers 命名空间下，维持顶层 7 键不变量）----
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
  /**
   * 回收站：从回收站恢复 / 在回收站中彻底删除。
   *
   * 两条独立通道而不是扩展 `mark-deleting` 的入参：三者语义不同（软删 / 恢复 /
   * 物理删除），混成一条会让「彻底删除」变得可以从任意参数组合触达，
   * 而这个动作是不可逆的。挂在 `entities` 命名空间下，**不新增顶层键**。
   */
  entityRestore: 'wisp:entity:restore',
  entityPurge: 'wisp:entity:purge',
  // ---- 伙伴头像（桌面端本地持久化，不改内核目录布局，传输纯 PNG Uint8Array 零 base64） ----
  entityAvatarList: 'wisp:entity:avatar-list',
  entityAvatarPick: 'wisp:entity:avatar-pick',
  entityAvatarSet: 'wisp:entity:avatar-set',
  userSend: 'wisp:user:send',
  memoryReadRecent: 'wisp:memory:read-recent',
  // ---- 实时思绪流（流式思考 / 工具调用 / 副脑活动，只读观测） ----
  chatTracesRecent: 'wisp:chat:traces-recent',
  chatTraceEvent: 'wisp:chat:trace-event',
  chatTraceImage: 'wisp:chat:trace-image',
  desktopStatus: 'wisp:desktop:status',
  desktopRestart: 'wisp:desktop:restart',
  /**
   * 一体化顶栏主题联动（`titleBarOverlay` 的配色跟着界面主题走）。
   *
   * 入参只有 `'light' | 'dark'` 这种语义值，配色表在**主进程**硬编码；
   * 渲染层拿不到、也传不进任意 hex。
   */
  desktopSetTitlebarTheme: 'wisp:desktop:set-titlebar-theme',
  /** 打开/聚焦独立思绪小窗（复用同源本地 HTML 与同套安全隔离策略）。 */
  desktopOpenMindWindow: 'wisp:desktop:open-mind-window',
  /** 切换独立思绪小窗的置顶状态（仅接受 boolean）。 */
  desktopSetWindowPin: 'wisp:desktop:set-window-pin',
  kernelHalt: 'wisp:kernel:halt',
  kernelResume: 'wisp:kernel:resume',
  // ---- Phase 2-A：运行监控 ----
  kernelMetrics: 'wisp:kernel:metrics',
  kernelQuota: 'wisp:kernel:quota',
  // ---- 诊断开关（推理过程采集）----
  //
  // 两条固定通道，与内核 `kernel.diagnostics.*` RPC 一一对应。
  // 挂在 `kernel` 命名空间下而不是新开顶层键：`U1` 对 `window.wisp` 顶层键数有上限，
  // 诊断开关属于内核能力，放进 `kernel` 既不新增命名空间也不改变既有 7 键结构
  //（providers / entities / chat / desktop / kernel / play / plugins）。
  kernelDiagnosticsGet: 'wisp:kernel:diagnostics-get',
  kernelDiagnosticsSet: 'wisp:kernel:diagnostics-set',
  desktopStateEvent: 'wisp:desktop:state',

  // ---- 玩法控制（T9）----
  //
  // 一个命名空间、固定通道。
  // 没有 `wisp:play:rpc` 这种通用转发口：每条通道对应一个具体操作，
  // 入参在主进程逐字段校验，出参在 projection 里逐字段重建。
  playPlugins: 'wisp:play:plugins',
  playPresenceGet: 'wisp:play:presence-get',
  playPresenceReport: 'wisp:play:presence-report',
  playPresenceClear: 'wisp:play:presence-clear',
  playStatus: 'wisp:play:status',
  playJoin: 'wisp:play:join',
  playLeave: 'wisp:play:leave',

  // ---- 插件管理（Wave 4 T4.2）----
  //
  // 四条固定通道，与内核 `plugins.*` 控制面一一对应，无通用转发口。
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
  //
  // 两条固定通道（读 / 写），与内核 play.entity-config.* 一一对应。
  // 刻意不合并成一条「带 action 参数」的通道：那等于把通用转发口开回来，
  // 而 E7 的白名单断言正是要防这个。
  playEntityConfigList: 'wisp:play:entity-config-list',
  playEntityConfigSet: 'wisp:play:entity-config-set',
  // ---- Phase 2-B-1：记忆 v2 检视与撤回 ----
  //
  // `overview` 是**一条**通道：界面打开「记忆」页签要同时看到三张表，
  // 分三次往返会让面板闪三次。主进程内部并发拉三个内核 RPC 再合并投影。
  memoryOverview: 'wisp:memory:overview',
  memoryRetract: 'wisp:memory:retract',
  /**
   * 按关键词过滤（走内核 FTS5/分词）。
   *
   * 为什么单独一条通道而不是在渲染层本地 `includes`：任务书要求
   * 「复用 Worker FTS5/分词能力」。本地匹配在中文上没有分词，
   * `喜欢咖啡` 匹配不到 `偏好 咖啡`。
   */
  memoryFilter: 'wisp:memory:filter',

  // ---- 内置群聊与伙伴自主活动总开关（挂在 chat 下，严守 7 个顶层命名空间契约） ----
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
} as const;

export type IpcChannel = (typeof IPC)[keyof typeof IPC];

export const IPC_CHANNELS: readonly IpcChannel[] = Object.freeze([
  IPC.providerPresets,
  IPC.providerList,
  IPC.providerGet,
  IPC.providerCreate,
  IPC.providerUpdate,
  IPC.providerDelete,
  IPC.secretSet,
  IPC.providerModels,
  IPC.providerTest,
  IPC.providerResolveModelContext,
  IPC.providerProtocols,
  IPC.providerAuthLogin,
  IPC.providerAuthCancel,
  IPC.providerAuthLogout,
  IPC.acpList,
  IPC.acpDetect,
  IPC.acpProbe,
  IPC.acpSave,
  IPC.acpRemove,
  IPC.entityList,
  IPC.entityCreate,
  IPC.entityInspect,
  IPC.entityUpdate,
  IPC.entitySetStatus,
  IPC.entityMarkDeleting,
  IPC.entityRestore,
  IPC.entityPurge,
  IPC.entityAvatarList,
  IPC.entityAvatarPick,
  IPC.entityAvatarSet,
  IPC.userSend,
  IPC.memoryReadRecent,
  IPC.chatTracesRecent,
  IPC.chatTraceEvent,
  IPC.chatTraceImage,
  IPC.desktopStatus,
  IPC.desktopRestart,
  IPC.desktopSetTitlebarTheme,
  IPC.desktopOpenMindWindow,
  IPC.desktopSetWindowPin,
  IPC.kernelHalt,
  IPC.kernelResume,
  IPC.kernelMetrics,
  IPC.kernelQuota,
  IPC.desktopStateEvent,
  IPC.playPlugins,
  IPC.playPresenceGet,
  IPC.playPresenceReport,
  IPC.playPresenceClear,
  IPC.playStatus,
  IPC.playJoin,
  IPC.playLeave,
  IPC.pluginsList,
  IPC.pluginsEnable,
  IPC.pluginsDisable,
  IPC.pluginsConfigure,
  IPC.playProfileList,
  IPC.playProfileSet,
  IPC.playProfileRemove,
  IPC.playNotesList,
  IPC.playStateGet,
  IPC.playEntityConfigList,
  IPC.playEntityConfigSet,
  IPC.memoryOverview,
  IPC.memoryRetract,
  IPC.memoryFilter,
  IPC.kernelDiagnosticsGet,
  IPC.kernelDiagnosticsSet,
  IPC.groupList,
  IPC.groupCreate,
  IPC.groupUpdate,
  IPC.groupDelete,
  IPC.groupMessages,
  IPC.groupSay,
  IPC.groupNudge,
  IPC.groupEvent,
  IPC.autonomyGet,
  IPC.autonomySet,
  IPC.autonomyTrigger,
]);

// ---------------------------------------------------------------------------
// 错误与结果
// ---------------------------------------------------------------------------

export interface UiError {
  readonly code: string;
  readonly message: string;
  readonly field?: string;
  readonly reason?: string;
  readonly httpStatus?: number;
  readonly providerId?: string;
  readonly entityId?: string;
  readonly currentVersion?: number;
  readonly referencedByCount?: number;
  readonly referencedEntityIds?: readonly string[];
  readonly canManuallySpecifyModel?: boolean;
  readonly requestOutcome?: 'not-committed' | 'unknown';
}

export type UiResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: UiError };

// ---------------------------------------------------------------------------
// 提供商（与内核 DTO 同形，但由主进程逐字段重建）
// ---------------------------------------------------------------------------

export interface SecretView {
  readonly configured: boolean;
  readonly mask: string | null;
  readonly storage: 'plain-restricted';
  readonly issue: null | 'missing-reference';
}

export interface ModelView {
  readonly id: string;
  readonly displayName?: string;
  /**
   * 该模型自报的上下文窗口（来自远端 `/models` 的白名单字段）。
   *
   * 只有探测到合法正安全整数时才出现；官方 OpenAI / DeepSeek / Anthropic
   * 的 `/models` 不返回这些字段，因此**大多数情况下它就是缺省的**。
   * 界面据此展示「该模型自报上限」，没有时回退到解析预览。
   */
  readonly contextWindowTokens?: number;
  /** 该模型自报的最大输出 token（同上，可选）。 */
  readonly maxOutputTokens?: number;
}

/**
 * 有效上下文窗口的来源（与内核 `ContextWindowSource` 同形）。
 *
 * - `explicit`：用户在实体配置里手填的数字
 * - `provider-probe`：提供商 `/models` 自报
 * - `model-catalog`：内置离线模型目录命中
 * - `fallback`：一无所知，保守默认值
 */
export type ContextWindowSourceView =
  | 'explicit'
  | 'provider-probe'
  | 'model-catalog'
  | 'fallback';

/** `model.resolve-context` 的结果：自动模式的解析预览。 */
export interface ResolveContextView {
  readonly tokens: number;
  readonly source: ContextWindowSourceView;
}

/**
 * 「自动模式会按多大窗口运行」的预览入参。
 *
 * `providerId` / `contextWindowTokens` 都可省略：
 *   - 省 `providerId` → 该模型还没绑定提供商，跳过探测缓存直接查离线目录
 *   - 省 `contextWindowTokens`（或传 `null`）→ 自动模式，走四级解析
 */
export interface ResolveModelContextInput {
  readonly providerId?: string;
  readonly modelId: string;
  readonly contextWindowTokens?: number | null;
}

export interface PresetBinding {
  readonly familyId: string;
  readonly variantId: string;
}

export interface ProviderSummaryView {
  readonly id: string;
  readonly version: number;
  readonly displayName: string;
  /** 内置两协议之外的插件协议同样是合法值，故不再收窄成联合类型。 */
  readonly protocol: string;
  readonly baseUrl: string;
  readonly modelsPath: string | null;
  readonly preset: PresetBinding | null;
  readonly secret: SecretView;
  readonly cachedModelCount: number;
  readonly modelsFetchedAtMs: number | null;
  readonly modelsFreshness: 'empty' | 'fresh' | 'stale';
  readonly lastModelsError: null | {
    readonly code: string;
    readonly atMs: number;
    readonly httpStatus?: number;
  };
  readonly referencedByCount: number;
  /** `configured` = `providers.json` 记录；`plugin` = 插件自托管 Provider。 */
  readonly source: 'configured' | 'plugin';
  readonly pluginId: string | null;
  readonly editable: boolean;
  readonly deletable: boolean;
  /** 协议此刻是否可用（插件被禁用时为 `false`，界面须显示告警）。 */
  readonly protocolAvailable: boolean;
  /** 插件 Provider 的登录态；配置型恒为 `null`。 */
  readonly auth: ProviderAuthView | null;
}

/** 插件自托管 Provider 的认证态（只读投影）。 */
export interface ProviderAuthView {
  readonly state:
    | 'not-applicable'
    | 'unauthenticated'
    | 'pending'
    | 'authenticated'
    | 'expired'
    | 'error';
  readonly accountLabel: string | null;
  readonly message: string | null;
  readonly expiresAtMs: number | null;
  /** 已由主进程校验为合法 `https:`（否则投影直接失败，不会到渲染层）。 */
  readonly authUrl: string | null;
}

export interface ProviderView extends ProviderSummaryView {
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly modelsCache: null | {
    readonly fetchedAtMs: number;
    readonly models: readonly ModelView[];
  };
  readonly referencedBy: readonly {
    readonly entityId: string;
    readonly displayName: string;
    readonly status: string;
  }[];
  readonly cleanupPending: boolean;
}

export interface ProviderListView {
  readonly revision: number;
  readonly providers: readonly ProviderSummaryView[];
}

export interface ProviderMutationView {
  readonly provider: ProviderView;
  readonly changed: boolean;
  readonly cleanupPending: boolean;
}

export interface PresetVariantView {
  readonly variantId: string;
  readonly displayName: string;
  readonly baseUrl: string;
  readonly modelsPath: string | null;
  /** 选中时给「名称」输入框预填的值。 */
  readonly suggestedName: string;
  /** 选中时该切到哪套协议 —— Anthropic 的地址不能用 OpenAI 格式打。 */
  readonly protocol: string;
}

export interface PresetFamilyView {
  readonly familyId: string;
  readonly displayName: string;
  readonly aliases: readonly string[];
  readonly variants: readonly PresetVariantView[];
}

export interface PresetListView {
  readonly families: readonly PresetFamilyView[];
}

// ---------------------------------------------------------------------------
// 插件协议与鉴权（窄通道，四条固定 IPC）
// ---------------------------------------------------------------------------

/** `provider.protocols.list` 的单条协议描述（内置在前，插件随后）。 */
export interface ProviderProtocolView {
  readonly id: string;
  readonly displayName: string;
  readonly authMode: 'api-key' | 'none';
  readonly builtin: boolean;
  readonly pluginId: string | null;
  readonly defaultModelsPath: string | null;
  readonly presets: readonly ProviderProtocolPresetFamilyView[];
}

export interface ProviderProtocolPresetVariantView {
  readonly id: string;
  readonly displayName: string;
  readonly baseUrl: string;
  readonly modelsPath: string | null;
}

export interface ProviderProtocolPresetFamilyView {
  readonly id: string;
  readonly displayName: string;
  readonly protocol: string;
  readonly variants: readonly ProviderProtocolPresetVariantView[];
}

export interface ProviderProtocolListView {
  readonly protocols: readonly ProviderProtocolView[];
}

/** `provider.auth.login` 的两阶段结果（`authUrl` 已确认是 `https:`）。 */
export interface ProviderAuthLoginView {
  readonly providerId: string;
  readonly status: 'pending' | 'authenticated' | 'failed';
  readonly authUrl: string | null;
  readonly opened: boolean;
  readonly message: string | null;
}

export interface ProviderAuthCancelView {
  readonly providerId: string;
  readonly cancelled: boolean;
}

export interface ProviderAuthLogoutView {
  readonly providerId: string;
  readonly loggedOut: boolean;
}

// ---------------------------------------------------------------------------
// 外部 CLI / ACP 代理（可选）
// ---------------------------------------------------------------------------

export interface AcpModelOptionView {
  readonly id: string;
  readonly name: string;
}

export interface AcpConfigChoiceView {
  readonly value: string;
  readonly name: string;
  readonly description?: string;
}

export interface AcpProbeCapabilitiesView {
  readonly agentName: string | null;
  readonly agentVersion: string | null;
  readonly supportsHttpMcp: boolean;
  readonly supportsImagePrompt: boolean;
  readonly supportsSystemPromptAppend: boolean;
  readonly availableModels: readonly AcpModelOptionView[];
  readonly thoughtLevelOptions: readonly AcpConfigChoiceView[];
  readonly probedAtMs: number;
}

export interface AcpProfileView {
  readonly id: string;
  readonly presetId: 'agy' | 'claude' | 'codex' | 'gemini' | 'opencode' | 'custom';
  readonly displayName: string;
  readonly description: string;
  readonly configured: boolean;
  readonly enabled: boolean;
  readonly detected: boolean;
  readonly launchMode: 'native' | 'npx-adapter' | 'custom';
  readonly detectionNote: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly model: string | null;
  readonly thoughtLevel: string | null;
  readonly timeoutMs: number;
  readonly lastProbe: AcpProbeCapabilitiesView | null;
  readonly updatedAt: string | null;
}

export interface AcpListView {
  readonly profiles: readonly AcpProfileView[];
}

export interface AcpSaveInput {
  readonly id: string;
  readonly presetId?: 'agy' | 'claude' | 'codex' | 'gemini' | 'opencode' | 'custom';
  readonly displayName: string;
  readonly enabled: boolean;
  readonly command: string;
  readonly args: readonly string[];
  readonly model?: string | null;
  readonly thoughtLevel?: string | null;
  readonly timeoutMs?: number;
}

export interface AcpProbeResultView {
  readonly profile: AcpProfileView;
}

export interface AcpRemoveResultView {
  readonly removed: boolean;
  readonly id: string;
}

// ---------------------------------------------------------------------------
// 对话
// ---------------------------------------------------------------------------

/** `user.send` 的结果：只透出"这次消息被怎么接了"，不含模型输出。 */
export interface UserSendView {
  readonly entityId: string;
  /** queued = 排队等上一轮；其余表示已经开始处理。 */
  readonly state: string;
  readonly started: boolean;
  readonly queued: boolean;
  readonly requestId: string | null;
  readonly expiresAtMs: number | null;
}

/** 一轮对话。`role` 只有 user / assistant 两种。 */
export interface ChatTurnView {
  readonly turnId: string;
  readonly role: 'user' | 'assistant';
  readonly content: string;
  readonly createdAtMs: number;
}

/**
 * 一段对话记录。
 *
 * **`turns` 是时间正序：旧消息在前、新消息在后**（也即聊天界面从上到下的
 * 顺序）。同一毫秒写入的 `user` 与 `assistant` 保持先问后答。
 *
 * 注意与内核的差异：`memory.read-recent` 返回的是 DESC（最新在前），那是
 * 上下文裁剪依赖的内核契约；本 DTO 是桌面边界，投影层已翻成正序。
 * 新增消费方请按正序处理，不要在这里再翻一次。
 */
export interface ChatTurnsView {
  readonly entityId: string;
  readonly turns: readonly ChatTurnView[];
}

export interface ModelsFetchView {
  readonly providerId: string;
  readonly source: 'remote';
  readonly models: readonly ModelView[];
  readonly fetchedAtMs: number;
  readonly cachePersisted: boolean;
}

export interface ProviderTestView {
  readonly providerId: string;
  readonly ok: true;
  readonly method: 'GET';
  readonly httpStatus: 200;
  readonly latencyMs: number;
  readonly modelCount: number;
  readonly scope: 'models-endpoint';
  readonly credentials: 'sent-and-accepted-not-generation-verified';
}

// ---------------------------------------------------------------------------
// 请求形状（renderer → 主进程）
// ---------------------------------------------------------------------------

export interface SecretWriteInput {
  readonly value: string;
  readonly acknowledgePlaintext: true;
}

/**
 * 协议 id 的类型口径。
 *
 * 内置两值是**已注册协议的当前集合**，插件可以再注册新的，所以这里必须是
 * 「已知 id 并集 + 任意 slug」而不是闭集；`& {}` 的作用是保住字面量补全
 * （写成裸 `string` 会丢掉 IDE 提示），同时不阻止插件协议通过类型检查。
 * 真正的「这个协议此刻是否可用」由内核在写严路径判定 —— 只有它知道插件
 * 启用状态，桌面端类型层不该假装知道。
 */
export type DesktopProtocolId = 'openai-compatible' | 'anthropic-messages' | (string & {});

export interface ProviderCreateInput {
  readonly displayName: string;
  readonly baseUrl: string;
  /**
   * 协议族。省略时由内核按预设或默认推导。
   *
   * 主进程 `provider.create` 用 `optionalProtocol` 按 slug 语法放行，
   * 这里同口径 —— 否则界面选中的插件协议在类型层就被挡住。
   */
  readonly protocol?: DesktopProtocolId;
  readonly modelsPath?: string | null;
  readonly preset?: PresetBinding | null;
  readonly secret?: SecretWriteInput;
}

export interface ProviderUpdateInput {
  readonly providerId: string;
  readonly expectedVersion: number;
  readonly patch: {
    readonly displayName?: string;
    readonly baseUrl?: string;
    readonly modelsPath?: string | null;
    /**
     * 协议族。省略时保持当前值；**显式传 null 会被拒绝**。
     *
     * 修改已有服务商的协议会切换请求格式与鉴权方式，静默兜底成默认值
     * 等于把用户正在用的配置换掉，所以主进程只放行合法 slug、内核再判
     * 「该协议是否已注册」。
     */
    readonly protocol?: DesktopProtocolId;
    readonly preset?: PresetBinding | null;
  };
  readonly secret?: SecretWriteInput;
}

export interface SecretSetInput {
  readonly providerId: string;
  readonly expectedVersion: number;
  readonly secret: SecretWriteInput;
}

export interface ProviderDeleteInput {
  readonly providerId: string;
  readonly expectedVersion: number;
}

// ---------------------------------------------------------------------------
// 实体
// ---------------------------------------------------------------------------

export interface EntitySummaryView {
  readonly entityId: string;
  readonly displayName: string;
  readonly status: string;
  readonly configVersion: number;
  readonly fingerprint: string;
  /** design §8.2：列表就要能看出实体绑的是哪个提供商/模型。 */
  readonly providerId: string | null;
  readonly modelId: string | null;
}

export interface EntityListView {
  readonly entities: readonly EntitySummaryView[];
  readonly orphanIds: readonly string[];
}

/** 实体详情（design §8.2）：四人格正文 + 模型绑定 + 指纹。 */
export interface EntityDetailView {
  readonly entityId: string;
  readonly displayName: string;
  readonly status: string;
  readonly configVersion: number;
  readonly model: {
    readonly providerId: string;
    readonly modelId: string;
    /** 模型参数（温度等）。投影时只保留可安全外发的标量。 */
    readonly params: Record<string, string | number | boolean | null>;
    /**
     * 运行期解析出的有效上下文窗口（只读计算值，不落盘）。
     *
     * 自动模式下 `params.contextWindowTokens` 是 `null`，光看配置值回答不了
     * 「这个伙伴现在实际按多大窗口跑」。详情页直接展示本字段与下面的来源。
     */
    readonly effectiveContextWindowTokens: number;
    readonly contextWindowSource: ContextWindowSourceView;
  };
  /** 四份人格正文（设计与验收都要求「可重查询」）。 */
  readonly persona: {
    readonly identity: string;
    readonly conduct: string;
    readonly speechStyle: string;
    readonly relationships: string;
  };
  readonly fingerprint: string;
  readonly warnings: readonly string[];
}

export type ReasoningEffort = 'none' | 'low' | 'medium' | 'high' | 'max';

export interface EntityCreateInput {
  readonly displayName: string;
  readonly persona: {
    readonly identity: string;
    readonly conduct: string;
    readonly speechStyle: string;
    readonly relationships?: string;
  };
  readonly model?: {
    readonly providerId?: string;
    readonly modelId?: string;
    /**
     * 模型参数。主进程 `entity.create` 已按白名单放行这五个字段，
     * 但旧声明里没有它 —— 界面想设 `contextWindowTokens` 就绕不过类型检查。
     *
     * 白名单在 `main.ts` 与内核 schema 各校验一次；
     * 这里只声明可外发的类型，不代表放宽了校验。
     */
    readonly params?: {
      readonly temperature?: number;
      readonly topP?: number;
      /** `null` 表示不指定，由服务商决定。 */
      readonly maxOutputTokens?: number | null;
      /**
       * `null`（或省略）= 自动跟随当前模型；正整数 = 手动覆盖。
       *
       * 新建向导留空时**不传**该键，由内核展开成 `null`。
       */
      readonly contextWindowTokens?: number | null;
      readonly timeoutMs?: number;
      readonly reasoningEffort?: ReasoningEffort | null;
      readonly reasoningEffortWorld?: ReasoningEffort | null;
      readonly reasoningEffortQuick?: ReasoningEffort | null;
      readonly reasoningEffortReflection?: ReasoningEffort | null;
      readonly reasoningEffortDistill?: ReasoningEffort | null;
    };
  };
}

export interface EntityCreateView {
  readonly entityId: string;
  readonly status: 'active';
  readonly configVersion: number;
  readonly fingerprint: string;
  readonly warnings: readonly string[];
}

/**
 * 档案热编辑入参。
 *
 * 每项都可选：界面只提交**改动过的字段**，未提交的保持磁盘现值。
 * `model.params` 允许只给其中几项（内核会与现值合并后再校验），
 * `maxOutputTokens: null` 显式清回「不指定」。
 */
export interface EntityUpdateInput {
  readonly entityId: string;
  readonly displayName?: string;
  readonly model?: {
    readonly providerId?: string;
    readonly modelId?: string;
    readonly params?: {
      readonly temperature?: number;
      readonly topP?: number;
      /** `null` 表示不指定，由服务商决定。 */
      readonly maxOutputTokens?: number | null;
      /**
       * `null`（或省略）= 自动跟随当前模型；正整数 = 手动覆盖。
       *
       * 编辑弹窗留空时**显式传 `null`**（与 `maxOutputTokens` 同款语义），
       * 否则用户永远无法从旧的固定数字清回自动模式。
       */
      readonly contextWindowTokens?: number | null;
      readonly timeoutMs?: number;
      readonly reasoningEffort?: ReasoningEffort | null;
      readonly reasoningEffortWorld?: ReasoningEffort | null;
      readonly reasoningEffortQuick?: ReasoningEffort | null;
      readonly reasoningEffortReflection?: ReasoningEffort | null;
      readonly reasoningEffortDistill?: ReasoningEffort | null;
    };
  };
  readonly persona?: {
    readonly identity?: string;
    readonly conduct?: string;
    readonly speechStyle?: string;
    readonly relationships?: string;
  };
}

/**
 * 档案热编辑结果。
 *
 * `changed: false` 表示提交内容与现状完全一致 —— 界面据此提示「档案无改动」
 * 而不是假装保存成功。`status` 原样回显（改档案不改生命周期状态）。
 */
export interface EntityUpdateView {
  readonly entityId: string;
  readonly status: string;
  readonly changed: boolean;
  readonly configVersion: number;
  readonly fingerprint: string;
  readonly warnings: readonly string[];
}

// ---------------------------------------------------------------------------
// 桌面状态（design §11.3 的安全快照）
// ---------------------------------------------------------------------------

export interface DesktopKernelView {
  readonly bootId: string;
  readonly pid: number;
  readonly initialized: boolean;
  readonly halted: boolean;
  readonly phase: string;
  readonly revision: number;
  readonly haltGeneration: number;
  readonly entities: readonly {
    readonly entityId: string;
    readonly displayName: string;
    readonly status: string;
  }[];
  readonly faultedReason: string | null;
  /**
   * 诊断开关视图。
   *
   * 可选：老内核进程（未升级）不会带这个字段，投影层据此回落成「未知」而不是报错 ——
   * 界面在滚动升级期间不该因为一个可选诊断字段而整块失败。
   */
  readonly diagnostics?: KernelDiagnosticsView;
}

/**
 * 诊断开关（推理过程采集）的桌面视图。
 *
 * 逐字段白名单：只有这三个键能过来，思考内容本身**绝不**出现在桌面 DTO 里
 * （它只存在于该实体专属的 transcripts 文件）。
 */
export interface KernelDiagnosticsView {
  readonly captureReasoning: boolean;
  readonly source: 'env' | 'config' | 'default';
  readonly updatedAtMs: number | null;
}

export interface DesktopErrorView {
  readonly code: string;
  readonly message: string;
  readonly lockPath?: string;
  readonly holderPid?: number;
}

export interface DesktopSnapshot {
  readonly lifecycle: 'starting' | 'ready' | 'failed' | 'crashed' | 'stopping' | 'stopped';
  readonly canControl: boolean;
  readonly dataDir: string;
  readonly kernel: DesktopKernelView | null;
  readonly error: DesktopErrorView | null;
}

export interface HaltView {
  readonly halted: boolean;
  readonly alreadyHalted: boolean;
  readonly affectedIds: readonly string[];
  readonly haltGeneration: number;
  readonly revision: number;
}

export interface ResumeView {
  readonly halted: false;
  readonly revision: number;
  readonly alreadyRunning: boolean;
}

/**
 * 顶栏主题模式。
 *
 * 只有两个值：配色映射表在**主进程**硬编码（`TITLEBAR_THEME`），
 * 渲染层只负责告诉主进程「现在是浅色还是深色」。
 */
export type DesktopThemeMode = 'light' | 'dark';

/** `window.wisp` 的形状：**没有** invoke(channel)、request(method)、token、文件 API。 */
export interface WispBridge {
  readonly providers: {
    presets(): Promise<UiResult<PresetListView>>;
    list(query?: string): Promise<UiResult<ProviderListView>>;
    get(providerId: string): Promise<UiResult<{ provider: ProviderView }>>;
    create(input: ProviderCreateInput): Promise<UiResult<ProviderMutationView>>;
    update(input: ProviderUpdateInput): Promise<UiResult<ProviderMutationView>>;
    delete(input: ProviderDeleteInput): Promise<UiResult<{ providerId: string; deleted: true; revision: number; cleanupPending: boolean }>>;
    setSecret(input: SecretSetInput): Promise<UiResult<ProviderMutationView>>;
    fetchModels(providerId: string): Promise<UiResult<ModelsFetchView>>;
    test(providerId: string): Promise<UiResult<ProviderTestView>>;
    /**
     * 预览「自动模式」会用多大窗口（只读，纯内核计算，不触网、不写盘）。
     *
     * 新建向导 / 编辑弹窗在 `#ef-ctx` / `#ee-ctx` 留空且已选服务商+模型时，
     * 用它把「当前模型将按 128K（内置模型目录）运行」这类提示显示出来。
     * 表单未填全时也会调用（`providerId` 可省略），用于在还没绑定提供商时
     * 先按离线目录给出预估。
     */
    resolveModelContext(input: ResolveModelContextInput): Promise<UiResult<ResolveContextView>>;
    acpList(): Promise<UiResult<AcpListView>>;
    acpDetect(): Promise<UiResult<AcpListView>>;
    acpProbe(id: string): Promise<UiResult<AcpProbeResultView>>;
    acpSave(input: AcpSaveInput): Promise<UiResult<AcpProbeResultView>>;
    acpRemove(id: string): Promise<UiResult<AcpRemoveResultView>>;
  };
  readonly entities: {
    list(): Promise<UiResult<EntityListView>>;
    create(input: EntityCreateInput): Promise<UiResult<EntityCreateView>>;
    inspect(entityId: string): Promise<UiResult<{ entity: EntityDetailView }>>;
    /**
     * 档案热编辑：改名称 / 模型绑定 / 模型参数 / 四份人格。
     *
     * 保存后**保留全部记忆与当前游戏世界会话连接**，下一轮对话与行动立即按
     * 新配置生效。`status` 为 `deleting`（回收站）时会被内核拒绝 ——
     * 要继续使用必须先 `restore`。
     */
    update(input: EntityUpdateInput): Promise<UiResult<EntityUpdateView>>;
    /** Phase 2-A：暂停 / 恢复伙伴。`paused` 的伙伴不接受对话。 */
    setStatus(entityId: string, status: 'active' | 'paused'): Promise<UiResult<EntityStatusChangeView>>;
    /**
     * Phase 2-A：把伙伴移入回收站（软删除）。
     *
     * 内核会断开当前世界、取消在飞提炼、解绑身体并关闭该实体的记忆库，
     * 但**不删任何数据**：伙伴会从伙伴列表、对话选择器与世界视图移出，
     * 进入左栏「回收站」，可以随时 `restore` 或 `purge`。界面上仍须二次确认。
     */
    markDeleting(entityId: string): Promise<UiResult<EntityMarkDeletingView>>;
    /**
     * 从回收站恢复伙伴。
     *
     * 重新打开记忆库、重载四份人格与配置、恢复为 `active` 并重建对话能力；
     * 删除前发出的旧工作戳继续失效（双 epoch 递增）。
     * 只对回收站中的伙伴成立，对正常伙伴调用会被内核拒绝（`INVALID_STATE`）。
     */
    restore(entityId: string): Promise<UiResult<EntityRestoreView>>;
    /**
     * 在回收站中彻底删除伙伴（**不可逆**）。
     *
     * 永久删除该伙伴的配置、四份人格、记忆数据库、对话转录与世界存档。
     * 同样只对回收站中的伙伴成立 —— 正常伙伴必须先经过「移入回收站」。
     */
    purge(entityId: string): Promise<UiResult<EntityPurgeView>>;
    /** 列出所有已保存的伙伴自定义头像（PNG 二进制，零 base64 / 零本地路径）。 */
    listAvatars(): Promise<UiResult<EntityAvatarListView>>;
    /** 唤起原生图片选择器并裁剪为正方形 PNG；传 entityId 时直接落盘保存。 */
    pickAvatar(entityId?: string): Promise<UiResult<EntityAvatarPickView>>;
    /** 为指定伙伴写入或清除（传 null）自定义头像。 */
    setAvatar(entityId: string, bytes: Uint8Array | null): Promise<UiResult<EntityAvatarSetView>>;
  };
  /**
   * 对话。内核侧的 `user.send` → 组装 prompt → 调模型 → 写回 memory 早已完整，
   * 这里补的是界面入口。
   */
  readonly chat: {
    say(entityId: string, text: string): Promise<UiResult<UserSendView>>;
    recent(entityId: string, limit?: number): Promise<UiResult<ChatTurnsView>>;
    /**
     * 记忆 v2（Phase 2-B-1）。
     *
     * 挂在 `chat` 下而不是新开 `memory` 顶层命名空间：记忆本来就是对话的产物
     * （`recent` 也一直在这里），且 `E7` / `U1` 要求 `window.wisp` 顶层恰好 6 个键。
     *
     * 三条 `list*` 合并成一条通道 —— 界面打开「记忆」页签时要同时看到三张表，
     * 分三次往返会让面板闪三次。
     */
    memoryList(entityId: string, limit?: number): Promise<UiResult<MemoryOverviewView>>;
    memoryRetract(
      entityId: string,
      input: MemoryRetractInput,
    ): Promise<UiResult<{ readonly retracted: boolean; readonly reason: string | null }>>;
    /** 按关键词过滤（走内核 FTS5/分词，不是本地 includes）。 */
    memoryFilter(entityId: string, query: string): Promise<UiResult<MemoryFilterResultView>>;
    /** 拉取该伙伴近期思绪回合快照（含持久化历史与正在运行中的回合）。 */
    recentTraces(entityId: string, limit?: number): Promise<UiResult<ChatTracesRecentView>>;
    /** 按需读取单张思绪附图（建筑设计多视角/剖面图、视觉抓拍图，绝不暴露路径）。 */
    traceImage(entityId: string, imageId: string): Promise<UiResult<ChatTraceImageView>>;
    /** 订阅实时思绪流增量与生命周期事件（只读，按实体隔离）。 */
    onTrace(callback: (event: LiveTraceEventView) => void): () => void;
    /** 群聊：列表 / 创建 / 更新 / 删除 / 读消息 / 发言 / 抛话头 / 订阅实时事件。 */
    groupList(): Promise<UiResult<GroupListView>>;
    groupCreate(input: {
      readonly name: string;
      readonly memberIds: readonly string[];
      readonly maxConsecutiveTurns?: number;
      readonly muteWhenPlaying?: boolean;
    }): Promise<UiResult<{ readonly room: GroupRoomView }>>;
    groupUpdate(input: {
      readonly groupId: string;
      readonly name?: string;
      readonly memberIds?: readonly string[];
      readonly maxConsecutiveTurns?: number;
      readonly muteWhenPlaying?: boolean;
    }): Promise<UiResult<{ readonly room: GroupRoomView }>>;
    groupDelete(groupId: string): Promise<UiResult<{ readonly groupId: string; readonly deleted: boolean }>>;
    groupMessages(groupId: string, limit?: number): Promise<UiResult<GroupMessagesView>>;
    groupSay(groupId: string, text: string): Promise<UiResult<{ readonly groupId: string; readonly message: GroupMessageView }>>;
    groupNudge(groupId: string, hint?: string): Promise<UiResult<{ readonly groupId: string; readonly started: boolean }>>;
    onGroupEvent(callback: (event: GroupEventView) => void): () => void;
    /** 伙伴档案自主活动总开关。 */
    autonomyGet(entityId: string): Promise<UiResult<CompanionAutonomyView>>;
    autonomySet(input: {
      readonly entityId: string;
      readonly enabled?: boolean;
      readonly intervalMinutes?: number;
      readonly selfScheduleMinMinutes?: number;
      readonly selfScheduleMaxMinutes?: number;
      readonly allowGroupChat?: boolean;
      readonly allowDirectMessage?: boolean;
      readonly allowJoinGame?: boolean;
      readonly quietHoursStart?: number | null;
      readonly quietHoursEnd?: number | null;
    }): Promise<UiResult<CompanionAutonomyView>>;
    autonomyTrigger(entityId: string): Promise<UiResult<{ readonly entityId: string; readonly triggered: boolean; readonly status?: string; readonly reason?: string }>>;
  };
  readonly desktop: {
    status(): Promise<UiResult<DesktopSnapshot>>;
    restart(): Promise<UiResult<DesktopSnapshot>>;
    onState(callback: (snapshot: DesktopSnapshot) => void): () => void;
    /**
     * 把当前界面主题同步给原生窗口（`titleBarOverlay` 配色）。
     *
     * 挂在 `desktop` 而不是新开顶层命名空间：`window.wisp` 顶层必须**恰好 7 个键**，
     * 这是 `U1` / `E7` / `E11` 三处共同锁死的契约。
     *
     * 无桥环境（直接开 index.html 看样式）调用方必须自己兜住 —— 见 `app.js`
     * 的 `syncTitlebarTheme()`。
     */
    setTitlebarTheme(
      theme: DesktopThemeMode,
    ): Promise<UiResult<{ readonly theme: DesktopThemeMode }>>;
    /** 打开或聚焦独立思绪监视小窗（可选指定初始关注的伙伴）。 */
    openMindWindow(entityId?: string): Promise<UiResult<MindWindowOpenView>>;
    /** 切换独立思绪小窗置顶状态。 */
    setWindowPin(pinned: boolean): Promise<UiResult<MindWindowPinView>>;
  };
  readonly kernel: {
    halt(reason?: string | null): Promise<UiResult<HaltView>>;
    resume(): Promise<UiResult<ResumeView>>;
    /** Phase 2-A：调用与延迟指标（已剥离 requestIds / modes / dbPath）。 */
    metrics(): Promise<UiResult<KernelMetricsView>>;
    /** Phase 2-A：配额窗口与账本健康。 */
    quota(entityId?: string): Promise<UiResult<QuotaSnapshotView>>;
    /**
     * 诊断开关的当前状态（推理过程采集）。
     *
     * 方法名刻意避开 `U1` 的 `/^(invoke|send|request|call|rpc|exec|emit)$/i` 启发式正则：
     * 它们是具体动作，不是通用转发口。
     */
    diagnostics(): Promise<UiResult<KernelDiagnosticsView>>;
    /** 运行期切换诊断开关；被环境变量锁定时会以 `INVALID_STATE` 失败。 */
    setDiagnostics(
      input: { readonly captureReasoning: boolean },
    ): Promise<UiResult<KernelDiagnosticsView>>;
  };
  /**
   * 游玩（T9）。
   *
   * 每条通道对应一个具体动作，没有通用转发口。
   * 身份只回**形式**不回值：`identityMode` 说明是默认用实体名还是人显式配过，
   * `identityFieldNames` 只给键名。地址与身份从不混在一起。
   */
  readonly play: {
    /** 已加载且声明了 `join` 的插件。 */
    plugins(): Promise<UiResult<{ readonly plugins: readonly PlayPluginView[] }>>;
    /** 当前用户位置；没上报时 `present === false`。 */
    presence(): Promise<UiResult<UserPresenceView>>;
    /** 上报「我在哪个世界」。 */
    reportPresence(input: PlayPresenceReportInput): Promise<UiResult<UserPresenceView>>;
    /** 清除已上报的位置。 */
    clearPresence(): Promise<UiResult<UserPresenceView>>;
    /** 某实体在各游戏里的玩法状态。 */
    status(entityId: string): Promise<UiResult<EntityPlayStatusList>>;
    /** 让实体进入当前已知的世界（内核内自动解析位置，不暴露地址与身份）。 */
    join(
      entityId: string,
      pluginId?: string,
    ): Promise<UiResult<{ readonly ok: true; readonly pluginId: string | null; readonly worldLabel: string | null }>>;
    /** 让实体退出当前世界。 */
    leave(entityId: string, reason?: string): Promise<UiResult<EntityPlayStatusList>>;
    /** Phase 2-A：我在各游戏里的名字（让路由层区分我是谁）。 */
    profileList(): Promise<UiResult<PlayProfileListView>>;
    profileSet(input: PlayProfileSetInput): Promise<UiResult<PlayProfileListView>>;
    profileRemove(pluginId: string): Promise<UiResult<PlayProfileListView>>;
    /** Phase 2-B-1：伙伴在世界里积累的功能笔记（**只读**）。 */
    notes(entityId: string): Promise<UiResult<WorldNotesView>>;
    /**
     * Phase 2-B-2：实时状态槽（**只读**）。
     *
     * 写入路径是游戏插件通过 `ctx.play.reportState` 上报；渲染层只有只读视图。
     */
    state(entityId: string): Promise<UiResult<PlayStateView>>;
    /**
     * 实体级游玩配置：列出该实体可见的全部游玩插件及其实体配置状态。
     *
     * 单插件 Schema 解析失败只体现在它自己的 `schemaError` 上，不会让整张列表失败。
     */
    entityConfigList(entityId: string): Promise<UiResult<PlayEntityConfigListView>>;
    /** 实体级游玩配置：保存某插件在该实体下的配置（内核严格校验后才落盘）。 */
    entityConfigSet(input: PlayEntityConfigSetInput): Promise<UiResult<PlayEntityConfigSetResult>>;
  };
  /**
   * 插件管理（Wave 4 T4.2）。
   *
   * 四条固定方法，分别对应 `plugins.list` / `enable` / `disable` / `configure`。
   * 无通用转发口；方法名避开 U1 启发式正则。
   */
  readonly plugins: {
    list(): Promise<UiResult<InstalledPluginListView>>;
    enable(pkg: string): Promise<UiResult<PluginMutationView>>;
    disable(pkg: string): Promise<UiResult<PluginMutationView>>;
    configure(
      pkg: string,
      config: Readonly<Record<string, PluginJsonValue>>,
    ): Promise<UiResult<PluginMutationView>>;
  };
}

declare global {
  interface Window {
    readonly wisp: WispBridge;
  }
}

// ---------------------------------------------------------------------------
// 玩法控制（T9）
//
// 设计铁律：**渲染进程只能看到展示需要的东西**。
//   - 不回 `identity` 实值（只回「是否默认名 / 已覆盖的键名」）
//   - 不回插件本地路径、`command`、`cwd`
//   - 不回 `WISP_CONTROL_TOKEN` 与任何密钥
// ---------------------------------------------------------------------------

/** 已加载、且支持 `join` 的插件摘要（脱敏）。 */
export interface PlayPluginView {
  readonly pluginId: string;
  readonly displayName: string;
  /** 游戏标识（如 `minecraft`）。 */
  readonly gameId: string;
  /** 插件是否已激活（`activation === 'active'`）。 */
  readonly ready: boolean;
  /**
   * 地址字段的**可见字段名与类型**，供前端渲染表单。
   *
   * 只回 `字段名` 与 `string|integer|number|boolean`；不回描述、不回默认值，
   * 更不回任何可执行路径。
   */
  readonly addressFields: readonly PlayFieldSchemaView[];
  /** 身份字段名（如 `['username']`）。仅名字，无值。 */
  readonly identityFieldNames: readonly string[];
  /** 身份是否只需用户名（决定能不能默认用实体名）。 */
  readonly identityUsernameOnly: boolean;
}

export interface PlayFieldSchemaView {
  readonly name: string;
  readonly type: 'string' | 'integer' | 'number' | 'boolean';
  /** 是否必填。 */
  readonly required: boolean;
}

/** 当前用户位置（脱敏）。 */
export interface UserPresenceView {
  /** 是否已上报。 false 时余下字段为 null。 */
  readonly present: boolean;
  readonly pluginId: string | null;
  /** 给人看的标签（如 `127.0.0.1:25565`）。 */
  readonly label: string | null;
  /**
   * 地址字段的可见值。
   *
   * 地址不是秘密——它本来就是用户自己填的，
   * 且界面要把它回填进表单供修改。
   * 但**身份不在此处**，它从不属于地址。
   */
  readonly address: Readonly<Record<string, string | number | boolean>> | null;
  readonly reportedAt: string | null;
}

/** 单个实体在某个游戏里的玩法状态（脱敏）。 */
export interface EntityPlayStatusView {
  readonly pluginId: string;
  readonly gameId: string;
  /**
   * 在场状态。
   *
   * - `idle`：不在任何世界
   * - `joining`：正在进入某个世界
   * - `in-world`：已在世界里
   * - `leaving`：正在退出（已经发起离开，但引擎尚未真正落地）
   * - `unknown`：上游给了不认识的值
   */
  readonly state: 'idle' | 'in-world' | 'joining' | 'leaving' | 'unknown';
  /** 当前世界标签；`idle` / `unknown` 时 null。`leaving` 保留（用户想知道从哪退出）。 */
  readonly worldLabel: string | null;
  /**
   * 身份摘要——**只告知形式，不回值**。
   *
   * - `default-name`：没配过，用实体自身名字
   * - `configured`：人显式配过（只回键名）
   */
  readonly identityMode: 'default-name' | 'configured' | 'unknown';
  /** `identityMode === 'configured'` 时的字段名（不含值）。 */
  readonly identityFieldNames: readonly string[];
  readonly lastJoinResult: string | null;
  readonly joinCount: number;
}

/** 一个实体的全部玩法状态。 */
export interface EntityPlayStatusList {
  readonly entityId: string;
  readonly games: readonly EntityPlayStatusView[];
}

/** 用户位置上报入参。 */
export interface PlayPresenceReportInput {
  readonly pluginId: string;
  readonly address: Readonly<Record<string, string | number | boolean>>;
}

// ---------------------------------------------------------------------------
// 插件管理（Wave 4 T4.2）
//
// 与内核 `PluginLoaderV2` 的 `PluginSummaryView` 契约对齐，但由桌面主进程逐字段重建：
//   - `config` 已脱敏：`writeOnly` 字段保持 `'********'`，绝不透出明文密钥或 `$secretRef`
//   - `configSchema` 仅允许受限 JSON Schema 关键字，绝不透出本地路径或内部扩展
//   - 绝不透出本地文件系统路径、`entryPath`、`pkgRoot`、`command`、`cwd`
// ---------------------------------------------------------------------------

export type PluginJsonScalar = string | number | boolean | null;
export type PluginJsonValue =
  | PluginJsonScalar
  | readonly PluginJsonValue[]
  | { readonly [key: string]: PluginJsonValue };

export type InstalledPluginState =
  | 'active'
  | 'disabled'
  | 'error'
  | 'incompatible'
  | 'invalid-config';

export interface PluginSchemaDiagnosticView {
  readonly path: string;
  readonly message: string;
}

/**
 * 非阻断配置告警（与 `PluginSchemaDiagnosticView` 语义相反）。
 *
 * `diagnostics` 非空 = 插件没起来；`warnings` 非空 = 插件照常运行，
 * 但有配置项在启动期被内核忽略了。界面必须把两者渲染成不同强度的提示，
 * 否则用户会以为插件坏了。
 */
export interface PluginConfigWarningView {
  readonly kind: 'unknown-config-key';
  readonly key: string;
}

export interface PluginConfigSchemaView {
  readonly type?: string | readonly string[];
  readonly title?: string;
  readonly description?: string;
  readonly default?: PluginJsonValue;
  readonly enum?: readonly PluginJsonValue[];
  readonly const?: PluginJsonValue;
  readonly writeOnly?: boolean;
  readonly format?: 'acp-profile';
  readonly required?: readonly string[];
  readonly properties?: Readonly<Record<string, PluginConfigSchemaView>>;
  readonly additionalProperties?: boolean | PluginConfigSchemaView;
  readonly items?: PluginConfigSchemaView;
  readonly oneOf?: readonly PluginConfigSchemaView[];
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly minItems?: number;
  readonly maxItems?: number;
}

export interface InstalledPluginView {
  readonly package: string;
  readonly pluginId: string;
  readonly displayName: string;
  readonly description: string;
  readonly version: string | null;
  readonly category: string | null;
  readonly enabled: boolean;
  readonly state: InstalledPluginState;
  readonly allowVersionMismatch: boolean;
  readonly configSchema: PluginConfigSchemaView | null;
  readonly config: Readonly<Record<string, PluginJsonValue>>;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
  readonly diagnostics: readonly PluginSchemaDiagnosticView[];
  readonly warnings: readonly PluginConfigWarningView[];
}

export interface InstalledPluginListView {
  readonly plugins: readonly InstalledPluginView[];
}

export interface PluginMutationView {
  readonly plugin: InstalledPluginView;
}

// ---------------------------------------------------------------------------
// Phase 2-A：伙伴生命周期 / 运行监控 / 我的游戏账号
// ---------------------------------------------------------------------------

/** `entity.set-status` 的结果。 */
export interface EntityStatusChangeView {
  readonly entityId: string;
  /** 变更后的状态。 */
  readonly status: 'active' | 'paused';
  /** 内核控制代次，UI 可用它丢弃过时的本地推断。 */
  readonly controlEpoch: number;
}

/** `entity.mark-deleting` 的结果。 */
export interface EntityMarkDeletingView {
  readonly entityId: string;
  readonly status: 'deleting';
  readonly controlEpoch: number;
}

/** `entity.restore` 的结果：恢复后的伙伴一定是 `active`。 */
export interface EntityRestoreView {
  readonly entityId: string;
  readonly status: 'active';
  readonly controlEpoch: number;
}

/** `entity.purge` 的结果：磁盘数据已删除。 */
export interface EntityPurgeView {
  readonly entityId: string;
  readonly purged: true;
  readonly dataDeleted: true;
}

/** 伙伴自定义头像列表投影（值均为 256×256 以内 PNG 字节）。 */
export interface EntityAvatarListView {
  readonly avatars: Readonly<Record<string, Uint8Array>>;
}

/** 原生文件选择器挑选头像的结果（绝不含本地文件路径）。 */
export interface EntityAvatarPickView {
  readonly cancelled: boolean;
  readonly bytes: Uint8Array | null;
}

/** 写入或清除伙伴自定义头像的结果。 */
export interface EntityAvatarSetView {
  readonly entityId: string;
  readonly hasAvatar: boolean;
  readonly bytes: Uint8Array | null;
}

/** 配额窗口的一个维度。 */
export interface QuotaDimensionView {
  /** 上限；`null` 表示该维度不限额（如 token 未设上限）。 */
  readonly limit: number | null;
  readonly used: number;
  /** 窗口毫秒数；并发维度没有窗口，为 `null`。 */
  readonly windowMs: number | null;
}

/** `quota.inspect` 的投影结果。 */
export interface QuotaSnapshotView {
  readonly ledgerNow: number;
  readonly unsettled: number;
  /** 账本是否健康。`false` 表示落盘链路出过问题，需要人工看一眼。 */
  readonly healthy: boolean;
  readonly globalMinute: QuotaDimensionView;
  readonly globalHour: QuotaDimensionView;
  readonly globalTokensHour: QuotaDimensionView;
  readonly globalConcurrent: QuotaDimensionView;
  /** 按实体维度（请求入参带了 entityId 时才有）。 */
  readonly entity: {
    readonly entityId: string;
    readonly minute: QuotaDimensionView;
    readonly hour: QuotaDimensionView;
    readonly concurrent: QuotaDimensionView;
  } | null;
}

/**
 * 事件循环延迟分位。
 *
 * ⚠️ 这**不是**模型调用往返耗时 —— 上游 `latencyPercentiles()` 量的是
 * 内核事件循环的延迟（histogram 采样），是「内核是否被堵住」的信号。
 * 界面上必须如实标注，否则会被读成「模型响应很快」。
 *
 * `p95` 与 `count` 上游不提供，恒为 `null`（不编造）。
 * `null` 统一表示「无样本」。
 */
export interface LatencyView {
  readonly p50: number | null;
  readonly p95: number | null;
  readonly p99: number | null;
  readonly count: number | null;
}

/** `kernel.metrics` 的投影结果（刻意剥离 requestIds / modes / dbPath 等内部字段）。 */
export interface KernelMetricsView {
  /** 启动标识（UI 可截断显示）。 */
  readonly bootId: string;
  readonly inFlight: number;
  readonly gatewayDispatched: number;
  readonly schedulerSlots: {
    readonly global: number;
    readonly waitingUser: number;
    readonly latestExternal: number;
  };
  /** 调度器拒绝计数，按原因分组。 */
  readonly rejections: Readonly<Record<string, number>>;
  readonly cancelCount: number;
  readonly globalCallCount: number;
  /** 结果码分布。 */
  readonly resultCodeCounts: Readonly<Record<string, number>>;
  readonly latency: LatencyView;
  /**
   * 记忆 Worker 状态。
   *
   * ⚠️ 上游 `memoryStore.info` 是 `WorkerInfo | null`：**null 就是没启动**，
   * 不是「有一个 alive 布尔」。而且它不含 `alive` / `faulted` 字段
   * （只有 `nodeVersion` / `threadId` / `sqliteVersion` / `fts5Available` / `probeRows`）。
   * 早先这里读 `alive` / `faulted`，两值恒为 false，界面永久显示「未启动」。
   *
   * 注意：`kernel.metrics` **只**给 `info`，不给 `memoryStore.faulted`
   * （那是个独立 getter）。本 Phase 不改内核，所以这里拿不到故障原因 ——
   * `started === true` 但有故障时界面无法区分，属已知缺口。
   */
  readonly memoryWorker: {
    readonly started: boolean;
    readonly nodeVersion: string | null;
    readonly sqliteVersion: string | null;
    readonly fts5Available: boolean | null;
    readonly probeRows: number | null;
  };
}

/** 「我的游戏账号」列表项。 */
export interface PlayProfileView {
  readonly pluginId: string;
  /** 我在这个游戏里的名字。 */
  readonly account: string;
  /** 可选备注。 */
  readonly note: string | null;
  readonly addedAt: string | null;
}

/** `play.profile.list` 的投影结果。 */
export interface PlayProfileListView {
  readonly accounts: readonly PlayProfileView[];
}

/** `play.profile.set` 入参。 */
export interface PlayProfileSetInput {
  readonly pluginId: string;
  readonly account: string;
  readonly note?: string;
}

// ---------------------------------------------------------------------------
// Phase 2-B-1：记忆 v2 检视与撤回 / 世界功能笔记
// ---------------------------------------------------------------------------

/** 信任来源。界面要能区分「你自己说的」与「伙伴自己推的」。 */
export type MemoryTrustView = 'user_statement' | 'self_observation' | 'peer_statement' | 'unknown';

/** 长期画像的一行（`profile_kv`）。 */
export interface MemoryProfileView {
  readonly profileKey: string;
  /** `preference` / `play_style` / `schedule` / `taboo` / `relationship`。 */
  readonly category: string;
  readonly valueText: string;
  readonly trustKind: MemoryTrustView;
  readonly updatedAtMs: number | null;
}

/** 共同经历的一行（`episodes`）。 */
export interface MemoryEpisodeView {
  readonly episodeId: string;
  readonly summary: string;
  readonly gameId: string | null;
  readonly worldLabel: string | null;
  readonly salienceCount: number;
  readonly emotionTag: string | null;
  readonly createdAtMs: number;
}

/** 事实记录的一行（`facts`）。 */
export interface MemoryFactView {
  readonly factId: string;
  readonly content: string;
  readonly trustKind: MemoryTrustView;
  readonly gameId: string | null;
  readonly createdAtMs: number;
}

/** `memory.*.list` 的返回。附带各表计数，供概览条用。 */
export interface MemoryOverviewView {
  readonly profile: readonly MemoryProfileView[];
  readonly episodes: readonly MemoryEpisodeView[];
  readonly facts: readonly MemoryFactView[];
  /** 各表**有效行**计数。 */
  readonly counts: {
    readonly profile: number;
    readonly episodes: number;
    readonly facts: number;
  };
  /** FTS5 是否可用（不可用时关键词筛选走 LIKE 兜底）。 */
  readonly fts5Available: boolean;
}

/** `memory.retract` 入参。 */
export interface MemoryRetractInput {
  readonly kind: 'fact' | 'episode' | 'profile';
  readonly id: string;
}

/**
 * 关键词过滤的命中集。
 *
 * `mode` 说明内核用的是 FTS5 还是 LIKE 退化 —— 界面要如实显示，
 * 否则用户会把「索引不可用导致匹配能力差」误解成「确实没有这条记忆」。
 */
export interface MemoryFilterResultView {
  readonly mode: 'fts' | 'like';
  readonly factIds: readonly string[];
  readonly episodeIds: readonly string[];
  readonly profileKeys: readonly string[];
}

/**
 * 世界功能笔记的一行。
 *
 * 与内核 `WorldNoteEntry`（`src/play/world-notes.ts`）schema v2 对齐：
 * `pinned` 与 `tags` 为可选字段 —— 仅当该笔记确实置顶或带非空标签时才输出，
 * 绝不编造 `tags: []` 或伪造未设置的可选字段，确保兼容 v1 与 v2 记录。
 */
export interface WorldNoteView {
  readonly key: string;
  readonly value: string;
  readonly updatedAt: string | null;
  readonly pinned?: boolean;
  readonly tags?: readonly string[];
}

/** `play.notes.list` 的返回。 */
export interface WorldNotesView {
  /** 这些笔记属于哪个世界；没有笔记时为 `null`。 */
  readonly worldLabel: string | null;
  readonly notes: readonly WorldNoteView[];
}

// ---------------------------------------------------------------------------
// Phase 2-B-2：实时状态槽
// ---------------------------------------------------------------------------

/** 当前前台活动。 */
export interface ActivityView {
  /** 插件声明的开放活动名；内核与渲染层均不解释或枚举其语义。 */
  readonly name: string;
  /** 插件声明的开放运行态。 */
  readonly state: string;
  /** 活动开始时刻（ISO）。 */
  readonly startedAt: string | null;
  /** 已持续秒数，由主进程按当前时刻现算；时间戳异常时为 `null`。 */
  readonly durationSec: number | null;
}

/** 一个实时状态槽（已剔除过期项）。 */
export interface SlotView {
  readonly slotId: string;
  readonly title: string;
  readonly text: string;
  /** 该槽最后被内核收到的时刻（ISO）。 */
  readonly updatedAt: string | null;
}

/**
 * `play.state.get` 的投影返回。
 *
 * - `reportedAt === null` 表示从未收到过上报；
 * - `stale === true` 表示曾收到过内容但现已全部过期（界面应显示「状态信息已过期」而非旧数据）。
 */
export interface PlayStateView {
  readonly activity: ActivityView | null;
  readonly slots: readonly SlotView[];
  readonly workingNotes: readonly string[];
  readonly reportedAt: string | null;
  readonly stale: boolean;
}

// ---------------------------------------------------------------------------
// 实体级游玩配置
// ---------------------------------------------------------------------------

/**
 * 一个游玩插件在该实体下的实体配置状态。
 *
 * 三态的判定顺序（界面照此渲染，别自己再猜）：
 *
 * 1. `schemaError !== null` → 插件声明了 Schema 但取/编译失败，展示错误；
 * 2. `schema === null` → 该插件没有实体专属配置（既有插件都走这条）；
 * 3. 否则 `schema` 可用，按它渲染表单。
 */
export interface PlayEntityConfigEntryView {
  readonly pluginId: string;
  readonly gameId: string;
  readonly displayName: string;
  /** 插件是否处于可加入状态（停用的插件仍可配置，但徽章要显示「已停用」）。 */
  readonly active: boolean;
  /** 该插件存档的当前所在状态，供界面判断「是否在世界内」。 */
  readonly currentState: 'idle' | 'joining' | 'in-world' | 'leaving';
  /** 受限 Schema 投影；`null` 表示无实体专属配置。 */
  readonly schema: PluginConfigSchemaView | null;
  /** 当前已保存且在 Schema 声明范围内的配置。 */
  readonly config: Readonly<Record<string, PluginJsonValue>>;
  /** 存档里存在但当前 Schema 已不再声明的顶层键（读宽时被忽略，提示用）。 */
  readonly warnings: readonly string[];
  /** Schema 获取/校验失败的结构化说明；成功为 `null`。 */
  readonly schemaError: string | null;
}

export interface PlayEntityConfigListView {
  readonly entityId: string;
  readonly plugins: readonly PlayEntityConfigEntryView[];
}

export interface PlayEntityConfigSetInput {
  readonly entityId: string;
  readonly pluginId: string;
  readonly config: Readonly<Record<string, PluginJsonValue>>;
}

export interface PlayEntityConfigSetResult {
  readonly entityId: string;
  readonly pluginId: string;
  readonly config: Readonly<Record<string, PluginJsonValue>>;
  readonly revision: number;
  /** `true` 表示该实体当前正在这个插件的世界里，界面应提示「下次进入世界生效」。 */
  readonly inWorld: boolean;
}

// ---------------------------------------------------------------------------
// 实时思绪流（主聊天流式思考 / 思绪页签 / 独立置顶小窗）
// ---------------------------------------------------------------------------

export type TraceTrackView = 'chat' | 'world' | 'subbrain';
export type LiveTracePhaseView = 'step' | 'wrap-up' | 'distill';
export type LiveTraceDeltaKindView = 'reasoning' | 'text' | 'reply';

export interface LiveTraceImageRefView {
  readonly imageId: string;
  readonly mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
  readonly altText?: string;
}

export interface ChatTraceImageView {
  readonly entityId: string;
  readonly imageId: string;
  readonly found: boolean;
  readonly mimeType: 'image/png' | 'image/jpeg' | 'image/webp' | null;
  readonly bytes: Uint8Array | null;
}

export interface LiveTraceToolCallView {
  readonly callId: string;
  readonly name: string;
  readonly status: 'running' | 'ok' | 'error';
  readonly argsSummary: string;
  readonly resultSummary?: string;
  readonly errorMessage?: string;
  readonly images?: readonly LiveTraceImageRefView[];
  readonly startedAtMs: number;
  readonly finishedAtMs?: number;
  readonly durationMs?: number;
}

export interface LiveTraceSpeechView {
  readonly channel: string;
  readonly text: string;
  readonly recordedAtMs: number;
}

export interface LiveTraceStepView {
  readonly stepIndex: number;
  readonly phase: LiveTracePhaseView;
  readonly modelId: string;
  readonly reasoningEffort?: ReasoningEffort | null;
  readonly status: 'running' | 'completed' | 'failed';
  readonly reasoning: string;
  readonly reasoningTruncated?: boolean;
  readonly text: string;
  readonly textTruncated?: boolean;
  readonly replyText: string;
  readonly toolCalls: readonly LiveTraceToolCallView[];
  readonly startedAtMs: number;
  readonly finishedAtMs?: number;
}

export interface LiveTraceTurnView {
  readonly turnId: string;
  readonly entityId: string;
  readonly loopId: string;
  readonly loopKind: string;
  readonly loopLabel: string;
  readonly track: TraceTrackView;
  readonly sourceKind: string;
  readonly triggerSummary: string;
  readonly modelId: string;
  readonly status: 'running' | 'completed' | 'failed' | 'aborted';
  readonly startedAtMs: number;
  readonly finishedAtMs?: number;
  readonly steps: readonly LiveTraceStepView[];
  readonly replyText: string;
  readonly speeches: readonly LiveTraceSpeechView[];
  readonly finalText?: string;
  readonly errorMessage?: string;
}

export type LiveTraceEventView =
  | { readonly type: 'turn-start'; readonly turn: LiveTraceTurnView }
  | {
      readonly type: 'step-start';
      readonly entityId: string;
      readonly turnId: string;
      readonly step: LiveTraceStepView;
    }
  | {
      readonly type: 'delta';
      readonly entityId: string;
      readonly turnId: string;
      readonly stepIndex: number;
      readonly kind: LiveTraceDeltaKindView;
      readonly text: string;
    }
  | {
      readonly type: 'step-reset';
      readonly entityId: string;
      readonly turnId: string;
      readonly stepIndex: number;
    }
  | {
      readonly type: 'tool-start';
      readonly entityId: string;
      readonly turnId: string;
      readonly stepIndex: number;
      readonly toolCall: LiveTraceToolCallView;
    }
  | {
      readonly type: 'tool-end';
      readonly entityId: string;
      readonly turnId: string;
      readonly stepIndex: number;
      readonly toolCall: LiveTraceToolCallView;
    }
  | {
      readonly type: 'speech';
      readonly entityId: string;
      readonly turnId: string;
      readonly speech: LiveTraceSpeechView;
    }
  | {
      readonly type: 'step-end';
      readonly entityId: string;
      readonly turnId: string;
      readonly stepIndex: number;
      readonly status: 'completed' | 'failed';
      readonly finishedAtMs: number;
      readonly reasoning?: string;
      readonly reasoningTruncated?: boolean;
      readonly text?: string;
      readonly textTruncated?: boolean;
    }
  | {
      readonly type: 'turn-end';
      readonly entityId: string;
      readonly turnId: string;
      readonly status: 'completed' | 'failed' | 'aborted';
      readonly finishedAtMs: number;
      readonly finalText?: string;
      readonly errorMessage?: string;
    }
  | {
      readonly type: 'focus-entity';
      readonly entityId: string;
    };

export interface ChatTracesRecentView {
  readonly entityId: string;
  readonly turns: readonly LiveTraceTurnView[];
}

export interface MindWindowOpenView {
  readonly opened: true;
  readonly entityId: string | null;
  readonly pinned: boolean;
}

export interface MindWindowPinView {
  readonly pinned: boolean;
}

// ---------------------------------------------------------------------------
// 群聊 & 伙伴自主活动总开关视图 DTO
// ---------------------------------------------------------------------------

export interface GroupMessageView {
  readonly id: string;
  readonly groupId: string;
  readonly senderKind: 'user' | 'entity' | 'system';
  readonly senderId: string | null;
  readonly senderName: string;
  readonly content: string;
  readonly mentions: readonly string[];
  readonly createdAtMs: number;
}

export interface GroupRoomView {
  readonly id: string;
  readonly name: string;
  readonly memberIds: readonly string[];
  readonly maxConsecutiveTurns: number;
  readonly muteWhenPlaying: boolean;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly lastMessage: GroupMessageView | null;
}

export interface GroupListView {
  readonly rooms: readonly GroupRoomView[];
}

export interface GroupMessagesView {
  readonly groupId: string;
  readonly messages: readonly GroupMessageView[];
}

export type GroupEventView =
  | {
      readonly kind: 'message';
      readonly groupId: string;
      readonly message: GroupMessageView;
    }
  | {
      readonly kind: 'typing';
      readonly groupId: string;
      readonly entityId: string;
      readonly active: boolean;
    }
  | {
      readonly kind: 'room-updated';
      readonly groupId: string;
      readonly room: GroupRoomView;
    }
  | {
      readonly kind: 'room-deleted';
      readonly groupId: string;
    }
  | {
      readonly kind: 'dm-proactive';
      readonly entityId: string;
      readonly text: string;
      readonly createdAtMs: number;
    };

export interface CompanionAutonomyConfigView {
  readonly schemaVersion: 1;
  readonly enabled: boolean;
  readonly intervalMinutes: number;
  readonly selfScheduleMinMinutes: number;
  readonly selfScheduleMaxMinutes: number;
  readonly allowGroupChat: boolean;
  readonly allowDirectMessage: boolean;
  readonly allowJoinGame: boolean;
  readonly quietHoursStart: number | null;
  readonly quietHoursEnd: number | null;
  readonly updatedAtMs: number;
}

export interface CompanionAutonomyNextWakeupView {
  readonly scope: 'desktop' | 'play';
  readonly fireAtMs: number;
  readonly prompt: string;
}

export interface CompanionAutonomyView {
  readonly entityId: string;
  readonly config: CompanionAutonomyConfigView;
  readonly nextSelfWakeup?: CompanionAutonomyNextWakeupView | null;
}
