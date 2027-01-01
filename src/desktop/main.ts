/**
 * Electron 主进程（design.md §10 / §11）。
 *
 * 安全边界（每条都是硬要求）：
 *   - renderer 无 nodeIntegration，contextIsolation + sandbox + 自有 CSP
 *   - preload 只暴露 §11.2 的固定方法，没有 invoke(channel)/request(method)/token
 *   - 每个 ipcMain handler 校验 sender === 自己的 webContents、mainFrame、可信 URL
 *   - 返回前逐字段投影；raw RPC result/error、child stderr、异常堆栈一律不外发
 *   - 内核 control token 只存在于本进程的 KernelClient 私有字段
 *   - 不做实例探测/附着；只清理自己 fork 的 child
 */

import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, nativeTheme, session, shell, type IpcMainInvokeEvent } from 'electron';
import { existsSync } from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  AVATAR_MAX_PNG_BYTES,
  AVATAR_MAX_SOURCE_BYTES,
  deleteStoredAvatar,
  listStoredAvatars,
  saveStoredAvatar,
} from './avatar-store.js';
import {
  deleteEntityTraceImages,
  isValidTraceImageId,
  readTraceImage,
} from '../telemetry/trace-image-store.js';

import { KernelClient, KernelClientError, type KernelClientStatus, type KernelLifecycle, type KernelStartFailure } from '../launcher/kernel-client.js';
import {
  MAX_CONTEXT_WINDOW_TOKENS,
  MAX_OUTPUT_TOKENS_LIMIT,
  REASONING_EFFORT_PARAM_KEYS,
  REASONING_EFFORT_VALUES,
} from '../entity/schema.js';
import { PROTOCOL_ID_RE, PROTOCOL_ID_RE as PROVIDER_ID_SLUG_RE } from '../provider-config/schema.js';
import { IPC, type ChatTraceImageView, type DesktopSnapshot, type DesktopThemeMode, type EntityAvatarPickView, type EntityAvatarSetView, type GroupEventView, type LiveTraceEventView, type MemoryOverviewView, type MindWindowOpenView, type MindWindowPinView, type PlayPluginView, type UiError, type UiResult } from './dto.js';
import {
  ProjectionError,
  buildPlayStatus,
  projectCompanionAutonomy,
  projectDesktopKernel,
  projectEntityCreate,
  projectEntityUpdate,
  projectEntityDetail,
  projectChatTracesRecent,
  projectChatTurns,
  projectGroupEvent,
  projectGroupList,
  projectGroupMessage,
  projectGroupMessages,
  projectGroupRoom,
  projectLiveTraceEvent,
  projectUserSend,
  extractPlayPluginEntries,
  projectEntityMarkDeleting,
  projectEntityPurge,
  projectEntityRestore,
  projectEntityStatusChange,
  projectKernelDiagnostics,
  projectKernelMetrics,
  projectMemoryEpisodes,
  projectMemoryFacts,
  projectMemoryFilter,
  projectMemoryProfile,
  projectPlayProfiles,
  projectPlayState,
  projectPlayEntityConfigList,
  projectPlayEntityConfigSet,
  projectQuotaSnapshot,
  projectWorldNotes,
  projectPlayPluginsResponse,
  projectPluginList,
  projectPluginMutation,
  projectUserPresence,
  projectEntityPlayStatus,
  projectEntityList,
  projectErrorEnvelope,
  projectHalt,
  projectModelsFetch,
  projectPresets,
  projectProviderList,
  projectProviderMutation,
  projectProviderTest,
  projectProviderView,
  projectProviderProtocols,
  projectProviderAuthLogin,
  projectProviderAuthCancel,
  projectProviderAuthLogout,
  projectAcpList,
  projectAcpProbeResult,
  projectAcpRemoveResult,
  projectResolveContext,
  projectResume,
} from './projection.js';

// ---------------------------------------------------------------------------
// 路径（全部从 import.meta.url 派生，不依赖 cwd）
// ---------------------------------------------------------------------------

const HERE = dirname(fileURLToPath(import.meta.url)); // dist/desktop
const DIST_ROOT = resolve(HERE, '..'); // dist
const REPO_ROOT = resolve(DIST_ROOT, '..');

function htmlPath(): string {
  return join(HERE, 'renderer', 'index.html');
}

function preloadPath(): string {
  return join(HERE, 'preload.cjs');
}

function kernelEntryPath(): string {
  return join(DIST_ROOT, 'kernel-entry.js');
}

/** dataDir 优先级：--data-dir → WISP_DATA_DIR → homedir()/.wisp（design §10.3）。 */
function resolveDataDir(argv: readonly string[]): string {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--data-dir') {
      const value = argv[i + 1];
      if (value !== undefined && value !== '') return resolve(value);
    }
  }
  const fromEnv = process.env['WISP_DATA_DIR'];
  if (fromEnv !== undefined && fromEnv !== '') return resolve(fromEnv);
  return join(homedir(), '.wisp');
}

const DATA_DIR = resolveDataDir(process.argv.slice(2));
const NODE_EXEC_ARG = '--wisp-node-exec';
const NODE_EXEC = (() => {
  const index = process.argv.indexOf(NODE_EXEC_ARG);
  const value = index >= 0 ? process.argv[index + 1] : undefined;
  return value !== undefined && value !== '' ? value : null;
})();

// ---------------------------------------------------------------------------
// 状态
// ---------------------------------------------------------------------------

let mainWindow: BrowserWindow | null = null;
let mindWindow: BrowserWindow | null = null;
let mindWindowPinned = false;
let currentTitlebarTheme: DesktopThemeMode = initialTitlebarTheme();
let kernel: KernelClient | null = null;
let lastLifecycle: KernelLifecycle = 'starting';
let lastStartError: KernelStartFailure | null = null;
let cachedKernelView: ReturnType<typeof projectDesktopKernel> | null = null;
let statusTimer: NodeJS.Timeout | null = null;
let statusInFlight = false;
let statusMutationEpoch = 0;
let statusPollPromise: Promise<void> | null = null;
let closing = false;

// ---------------------------------------------------------------------------
// 一体化顶栏（原生 titleBarOverlay）
// ---------------------------------------------------------------------------

/**
 * 顶栏高度，与 `renderer/style.css` 的 `--titlebar-h` 必须一致。
 *
 * 只有这里一处数字：`titleBarOverlay.height` 由主进程给，渲染层只消费 CSS 变量。
 * 两边同时存在是为了「窗口控制区热区」与「网页内容顶栏」严丝合缝地重叠，
 * 一旦漂移就会出现一条断层或胶囊被系统按钮压住。
 */
const TITLEBAR_HEIGHT = 36;

/**
 * 主题 → 原生窗口配色映射。
 *
 * **只在主进程持有**：渲染层只能传 `'light' | 'dark'` 这种语义值，
 * 不能传任意 hex —— 否则就等于把「给主进程设任意样式」的能力交给了页面。
 */
const TITLEBAR_THEME = {
  light: {
    overlayColor: '#eceae2',
    symbolColor: '#485060',
    backgroundColor: '#f6f5f1',
  },
  dark: {
    overlayColor: '#0d0f13',
    symbolColor: '#9aa2b3',
    backgroundColor: '#111317',
  },
} as const;

/** 初始主题：跟随系统（渲染层首帧后会按 localStorage 偏好再纠一次）。 */
function initialTitlebarTheme(): DesktopThemeMode {
  return nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
}

/** `'light' | 'dark'` 严格白名单校验。 */
function requireThemeMode(value: unknown): DesktopThemeMode {
  if (value !== 'light' && value !== 'dark') {
    throw new KernelClientError(
      'DESKTOP_PROTOCOL_ERROR',
      '参数非法：theme 须为 light 或 dark',
      {},
    );
  }
  return value;
}

// ---------------------------------------------------------------------------
// 错误投影（主进程自有错误码，不转发 raw Error）
// ---------------------------------------------------------------------------

function desktopError(code: string, message: string, extra: Partial<UiError> = {}): UiError {
  return { code, message, requestOutcome: 'not-committed', ...extra };
}

function toUiError(err: unknown): UiError {
  if (err instanceof ProjectionError) {
    return desktopError('DESKTOP_PROTOCOL_ERROR', '内核返回了不符合契约的数据');
  }
  if (err instanceof KernelClientError) {
    if (err.code === 'DESKTOP_KERNEL_REJECTED') {
      // 内核明确拒绝：可以判定"未提交"
      const projected = projectErrorEnvelope(err.detail['rpcError'], 'DESKTOP_PROTOCOL_ERROR');
      return { ...projected, requestOutcome: 'not-committed' };
    }
    if (err.code === 'DESKTOP_RPC_TIMEOUT') {
      // 超时无法断言未写入
      return desktopError('DESKTOP_RPC_TIMEOUT', '内核响应超时，结果未知', {
        requestOutcome: 'unknown',
      });
    }
    if (err.code === 'DESKTOP_CONNECTION_LOST') {
      return desktopError('DESKTOP_CONNECTION_LOST', '与内核的连接已断开，结果未知', {
        requestOutcome: 'unknown',
      });
    }
    return desktopError(err.code, err.message);
  }
  return desktopError('DESKTOP_PROTOCOL_ERROR', '请求失败');
}

function fail(err: unknown): UiResult<never> {
  return { ok: false, error: toUiError(err) };
}

function ok<T>(value: T): UiResult<T> {
  return { ok: true, value };
}

// ---------------------------------------------------------------------------
// 快照
// ---------------------------------------------------------------------------

function snapshot(): DesktopSnapshot {
  const status = kernel?.status ?? null;
  const lifecycle = status?.lifecycle ?? lastLifecycle;
  const error = status?.error ?? lastStartError;
  return {
    lifecycle,
    canControl: lifecycle === 'ready',
    dataDir: status?.dataDir ?? DATA_DIR,
    kernel: cachedKernelView,
    error:
      error === null
        ? null
        : {
            code: error.code,
            message: error.message,
            ...(error.lockPath === null || error.lockPath === undefined
              ? {}
              : { lockPath: error.lockPath }),
            ...(error.holderPid === null || error.holderPid === undefined
              ? {}
              : { holderPid: error.holderPid }),
          },
  };
}

function pushState(): void {
  const snap = snapshot();
  for (const window of [mainWindow, mindWindow]) {
    if (window === null || window.isDestroyed()) continue;
    window.webContents.send(IPC.desktopStateEvent, snap);
  }
}

function pushTraceEvent(event: LiveTraceEventView): void {
  for (const window of [mainWindow, mindWindow]) {
    if (window === null || window.isDestroyed()) continue;
    window.webContents.send(IPC.chatTraceEvent, event);
  }
}

function pushGroupEvent(event: GroupEventView): void {
  for (const window of [mainWindow, mindWindow]) {
    if (window === null || window.isDestroyed()) continue;
    window.webContents.send(IPC.groupEvent, event);
  }
}

/** 2 秒一次、单次在途、不累积（design §11.3）。 */
function startStatusPolling(): void {
  stopStatusPolling();
  statusTimer = setInterval(() => {
    void pollStatus();
  }, 2_000);
}

function stopStatusPolling(): void {
  if (statusTimer !== null) {
    clearInterval(statusTimer);
    statusTimer = null;
  }
}

async function pollStatus(): Promise<void> {
  if (statusInFlight) return;
  const client = kernel;
  if (client === null || client.lifecycle !== 'ready') return;
  statusInFlight = true;
  const myEpoch = statusMutationEpoch;
  const previous = JSON.stringify(cachedKernelView);
  let run: Promise<void> | null = null;
  run = (async (): Promise<void> => {
    try {
      const result = await client.request('kernel.status', {});
      if (myEpoch !== statusMutationEpoch) return;
      cachedKernelView = projectDesktopKernel(result);
      if (JSON.stringify(cachedKernelView) !== previous) pushState();
    } catch {
      // 轮询失败不改写状态：真正的崩溃由 lifecycle 监听处理
    } finally {
      if (statusPollPromise === run) {
        statusPollPromise = null;
      }
      statusInFlight = false;
    }
  })();
  statusPollPromise = run;
  await run;
}

// ---------------------------------------------------------------------------
// 内核启停
// ---------------------------------------------------------------------------

function nodeExecPathOk(candidate: string | null): string | null {
  if (candidate === null) return null;
  try {
    if (!existsSync(candidate)) return null;
  } catch {
    return null;
  }
  return candidate;
}

async function startKernel(): Promise<void> {
  const entryPath = kernelEntryPath();
  if (!existsSync(entryPath)) {
    lastLifecycle = 'failed';
    lastStartError = {
      code: 'DESKTOP_ENTRY_MISSING',
      message: '内核构建产物缺失，请先运行 npm run build',
      lockPath: null,
      holderPid: null,
    };
    pushState();
    return;
  }
  const execPath = nodeExecPathOk(NODE_EXEC);
  if (NODE_EXEC !== null && execPath === null) {
    lastLifecycle = 'failed';
    lastStartError = {
      code: 'DESKTOP_NODE_UNSUPPORTED',
      message: '传入的 Node 运行时不存在或不可执行',
      lockPath: null,
      holderPid: null,
    };
    pushState();
    return;
  }

  lastLifecycle = 'starting';
  lastStartError = null;
  pushState();

  // 冒烟/验收路径**必须留在 stub 上**：验收要确定性，也不能触网。
  // 只有正常启动（人真的在用界面）才启用真实网关。
  const smokeMode = process.env['WISP_SMOKE'] === '1';
  const client = new KernelClient({
    dataDir: DATA_DIR,
    entryPath,
    ...(execPath === null ? {} : { nodeExecPath: execPath }),
    testMode: false,
    stdio: 'capture',
    // UI 拉起的内核要能**真的调模型**：用户在界面上配的提供商与密钥，
    // 只有真实网关才会去读、去用。
    ...(smokeMode ? {} : { extraEnv: { WISP_HTTP_GATEWAY: '1' } }),
    // UI 子环境不继承这些注入类变量
    stripEnv: ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'ELECTRON_OVERRIDE_DIST_PATH'],
  });
  kernel = client;
  client.onNotification((method, params) => {
    try {
      if (method === 'trace.event') {
        const projected = projectLiveTraceEvent(params);
        pushTraceEvent(projected);
      } else if (method === 'group.event') {
        const projected = projectGroupEvent(params, 'group.event');
        pushGroupEvent(projected);
      }
    } catch {
      /* 畸形通知静默丢弃，绝不把未投影数据发往渲染进程 */
    }
  });
  client.onLifecycle((state, status: KernelClientStatus) => {
    lastLifecycle = state;
    if (state === 'ready') {
      lastStartError = null;
      startStatusPolling();
      void pollStatus();
    } else if (state === 'failed') {
      lastStartError = status.error;
      stopStatusPolling();
      cachedKernelView = null;
    } else if (state === 'crashed') {
      lastStartError = status.error;
      stopStatusPolling();
      cachedKernelView = null;
    } else if (state === 'stopped' || state === 'stopping') {
      stopStatusPolling();
      cachedKernelView = null;
    }
    pushState();
  });

  await client.start();
}

async function restartKernel(): Promise<DesktopSnapshot> {
  const current = kernel;
  kernel = null;
  cachedKernelView = null;
  stopStatusPolling();
  if (current !== null) {
    await current.stop().catch(() => undefined);
  }
  lastLifecycle = 'starting';
  lastStartError = null;
  await startKernel();
  return snapshot();
}

// ---------------------------------------------------------------------------
// IPC 校验：sender / frame / 可信 URL
// ---------------------------------------------------------------------------

function trustedUrl(): string {
  return pathToFileURL(htmlPath()).toString();
}

function isTrustedUrl(url: string): boolean {
  const expected = trustedUrl();
  return url === expected || url.startsWith(`${expected}#`);
}

function assertTrustedSender(event: IpcMainInvokeEvent): void {
  const candidates: BrowserWindow[] = [];
  if (mainWindow !== null && !mainWindow.isDestroyed()) candidates.push(mainWindow);
  if (mindWindow !== null && !mindWindow.isDestroyed()) candidates.push(mindWindow);
  if (candidates.length === 0) {
    throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', '没有可用窗口', {});
  }
  const matched = candidates.find((win) => event.sender === win.webContents);
  if (matched === undefined) {
    throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', 'IPC 来源不是本窗口', {});
  }
  const frame = event.senderFrame;
  if (frame === null || frame === undefined) {
    throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', 'IPC 缺少 senderFrame', {});
  }
  if (frame !== matched.webContents.mainFrame) {
    throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', 'IPC 来自子 frame', {});
  }
  if (!isTrustedUrl(frame.url)) {
    throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', 'IPC 来源 URL 不可信', {});
  }
}

// ---------------------------------------------------------------------------
// 参数校验（主进程重新校验，绝不信 renderer/preload）
// ---------------------------------------------------------------------------

function requireString(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string' || value === '' || [...value].length > max) {
    throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', `参数非法：${field}`, {});
  }
  return value;
}

function requireProviderId(value: unknown): string {
  const id = requireString(value, 'providerId', 64);
  if (!/^p-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)) {
    throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', 'providerId 非法', {});
  }
  return id;
}

/**
 * 插件 Provider 的 id 校验。
 *
 * 与 `requireProviderId` 是两套语法而不是放宽前者：存储型 id 由内核生成，
 * 可以严格到 `p-<uuid v4>`；插件 id 由插件自己声明（如 `acme`），只能是
 * 一个安全 slug。放行任意字符串会让「providerId 是否合法」这条边界变模糊。
 */
function requireAnyProviderId(value: unknown): string {
  const id = requireString(value, 'providerId', 64);
  if (!PROVIDER_ID_SLUG_RE.test(id)) {
    throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', 'providerId 非法', {});
  }
  return id;
}

/**
 * 实体 ID 校验。
 *
 * 注意：实体 ID 是**裸 UUID v4**（见 EntityManager.create 的 randomUUID()），
 * 没有 `e-` 之类的前缀 —— 与 providerId 的形状不同，不能复用 requireProviderId。
 */
function requireEntityId(value: unknown): string {
  const id = requireString(value, 'entityId', 64);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)) {
    throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', 'entityId 非法', {});
  }
  return id;
}

/** 不绑定具体形状的非空字符串（插件 ID 之类没有固定格式的标识）。 */
function requireNonEmptyString(value: unknown, field: string, max = 256): string {
  if (typeof value !== 'string' || value.trim() === '' || [...value].length > max) {
    throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', `参数非法：${field}`, {});
  }
  return value;
}

function requireVersion(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', 'expectedVersion 非法', {});
  }
  return value;
}

/**
 * 可选的 `limit`（记忆列表用）。
 *
 * 省略 → `null`（由内核用默认值）。给了就必须是正整数 ——
 * `LIMIT 0` 会静默返回空列表，看起来像「没有记忆」，是误导。
 */
function optionalLimit(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', 'limit 必须是正整数或省略', {});
  }
  return Math.min(value, 500);
}

/**
 * 把三次 `memory.*.list` 的返回拼成一份概览。
 *
 * 为什么在 main 里拼而不在渲染层拼：三份返回的形状要各自过一遍投影，
 * 渲染层拿到的必须已经是干净、带计数的 `MemoryOverviewView`。
 * 让渲染层分别调三次再自己合并，等于把「哪个字段来自哪张表」的知识
 * 复制到前端。
 */
function buildMemoryOverview(
  profileRaw: unknown,
  episodesRaw: unknown,
  factsRaw: unknown,
  inspectRaw: unknown,
): MemoryOverviewView {
  const profile = projectMemoryProfile((profileRaw as { profile?: unknown })?.profile ?? []);
  const episodes = projectMemoryEpisodes((episodesRaw as { episodes?: unknown })?.episodes ?? []);
  const facts = projectMemoryFacts((factsRaw as { facts?: unknown })?.facts ?? []);

  // `memory.inspect` 给的是**全部行**计数（含已撤回），不能直接当「有效条数」用。
  // 界面要显示的是「伙伴现在记得多少」，所以用 list 的长度。
  // 只从 inspect 里取 FTS5 可用性。
  const inspect = inspectRaw as { fts5Enabled?: unknown } | null;
  const fts5Available = inspect !== null && typeof inspect === 'object' && inspect.fts5Enabled === true;

  return {
    profile,
    episodes,
    facts,
    counts: {
      profile: profile.length,
      episodes: episodes.length,
      facts: facts.length,
    },
    fts5Available,
  };
}

function requireSecretWrite(value: unknown): { value: string; acknowledgePlaintext: true } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', 'secret 必须是对象', {});
  }
  const raw = value as Record<string, unknown>;
  // 只允许这两个字段：renderer 塞不进来额外东西
  for (const key of Object.keys(raw)) {
    if (key !== 'value' && key !== 'acknowledgePlaintext') {
      throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', 'secret 含未知字段', {});
    }
  }
  // 密钥明文确认：**未确认就拒绝，绝不替 renderer 补上 true**（第 4 轮复审 C4-P1-1）。
  //
  // 曾在这里写成 `return { value: String(raw['value'] ?? ''), acknowledgePlaintext: true }`：
  // 主进程把标志改成 true 再下发，而内核的拒绝条件正是 `acknowledgePlaintext !== true`
  // → `SECRET_ACK_REQUIRED` 永远不可达，未确认也能把密钥落盘。
  // 那违反 design §3.4 第 214 行「API 也强制 acknowledgePlaintext:true，所以 CLI 不会
  // 绕过确认」—— 主进程帮 renderer 绕过确认，等价于取消这道闸门。
  //
  // 另外该分支用 `String()` 强转，会绕过 requireString 的类型与 4096 上限校验
  // （`value: {}` 会变成 "[object Object]" 写进密钥文件）。
  if (raw['acknowledgePlaintext'] !== true) {
    throw new KernelClientError(
      'SECRET_ACK_REQUIRED',
      '必须确认密钥将以未加密方式存于本机',
      { field: 'secret.acknowledgePlaintext' },
    );
  }
  const value_ = requireString(raw['value'], 'secret.value', 4096);
  return { value: value_, acknowledgePlaintext: true };
}

function optionalModelsPath(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string') {
    throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', 'modelsPath 非法', {});
  }
  return value;
}

/** 协议校验：主进程也重校一遍，绝不信任 renderer 传来的字符串。 */
/**
 * 协议 id 校验。
 *
 * 内核把 `ProviderProtocol` 放宽成「内置两值 + 任意 slug」，这里必须同口径：
 * 只放行两值会让「插件协议在动态下拉里能选、保存却必被拒」——内核返回了、
 * 桌面端入口丢了。安全性靠**语法**（单段 slug）而不是靠枚举：真正的「这个
 * 协议是否注册」由内核的写严路径判定，它掌握插件启用状态，主进程没有。
 *
 * 正则来自 `PROTOCOL_ID_RE` 单一来源，不在这里再写一份：同一语法在仓里曾
 * 出现过 4 份拷贝，任何一次放宽/收紧都会漏改某处，结果就是「能选不能存」
 * 或「能存不能用」。
 */
function optionalProtocol(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || !PROTOCOL_ID_RE.test(value)) {
    throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', 'protocol 非法', {});
  }
  return value;
}

function optionalPreset(value: unknown): { familyId: string; variantId: string } | null | undefined {  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', 'preset 非法', {});
  }
  const raw = value as Record<string, unknown>;
  return {
    familyId: requireString(raw['familyId'], 'preset.familyId', 64),
    variantId: requireString(raw['variantId'], 'preset.variantId', 64),
  };
}

const MAX_PLUGIN_CONFIG_DEPTH = 8;
const MAX_PLUGIN_CONFIG_KEYS = 128;
const MAX_PLUGIN_CONFIG_ARRAY = 256;
const MAX_PLUGIN_CONFIG_STRING = 4096;
const MAX_PLUGIN_CONFIG_BYTES = 65_536;
const PLUGIN_CONFIG_FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

function requirePluginPackage(value: unknown): string {
  if (typeof value !== 'string') {
    throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', 'package 必须是字符串', {});
  }
  if (
    value.trim() === '' ||
    value !== value.trim() ||
    [...value].length > 256 ||
    /[\0\r\n]/.test(value)
  ) {
    throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', 'package 参数非法', {});
  }
  return value;
}

function sanitizePluginConfigInput(value: unknown, where: string, depth: number): unknown {
  if (depth > MAX_PLUGIN_CONFIG_DEPTH) {
    throw new KernelClientError(
      'DESKTOP_PROTOCOL_ERROR',
      `${where} 嵌套深度超过 ${MAX_PLUGIN_CONFIG_DEPTH}`,
      {},
    );
  }
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', `${where} 包含非法非有限数值`, {});
    }
    return value;
  }
  if (typeof value === 'string') {
    if ([...value].length > MAX_PLUGIN_CONFIG_STRING) {
      throw new KernelClientError(
        'DESKTOP_PROTOCOL_ERROR',
        `${where} 字符串超过 ${MAX_PLUGIN_CONFIG_STRING} 字符`,
        {},
      );
    }
    return value;
  }
  if (Array.isArray(value)) {
    if (value.length > MAX_PLUGIN_CONFIG_ARRAY) {
      throw new KernelClientError(
        'DESKTOP_PROTOCOL_ERROR',
        `${where} 数组长度超过 ${MAX_PLUGIN_CONFIG_ARRAY}`,
        {},
      );
    }
    return value.map((item, idx) => sanitizePluginConfigInput(item, `${where}[${idx}]`, depth + 1));
  }
  if (isPlainJsonObject(value)) {
    const entries = Object.entries(value);
    if (entries.length > MAX_PLUGIN_CONFIG_KEYS) {
      throw new KernelClientError(
        'DESKTOP_PROTOCOL_ERROR',
        `${where} 键数超过 ${MAX_PLUGIN_CONFIG_KEYS}`,
        {},
      );
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of entries) {
      if (PLUGIN_CONFIG_FORBIDDEN_KEYS.has(k) || k === '' || [...k].length > 128) {
        throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', `${where} 包含非法字段名`, {});
      }
      if (v === undefined) {
        throw new KernelClientError(
          'DESKTOP_PROTOCOL_ERROR',
          `${where}.${k} 不允许为 undefined`,
          {},
        );
      }
      out[k] = sanitizePluginConfigInput(v, `${where}.${k}`, depth + 1);
    }
    return out;
  }
  throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', `${where} 包含非 JSON 值`, {});
}

function requirePluginConfig(value: unknown): Record<string, unknown> {
  if (!isPlainJsonObject(value)) {
    throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', 'config 必须是普通 JSON 对象', {});
  }
  const clean = sanitizePluginConfigInput(value, 'config', 0) as Record<string, unknown>;
  const serialized = JSON.stringify(clean);
  if (serialized.length > MAX_PLUGIN_CONFIG_BYTES) {
    throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', 'config 体积超过上限', {});
  }
  return clean;
}

/** 统一 handler：校验 → 调内核 → 投影 → 包成 UiResult。 */
function handle<T>(channel: string, fn: (event: IpcMainInvokeEvent, payload: unknown) => Promise<UiResult<T>>): void {
  ipcMain.handle(channel, async (event, payload: unknown) => {
    try {
      assertTrustedSender(event);
      return await fn(event, payload);
    } catch (err: unknown) {
      return fail(err);
    }
  });
}

async function rpc(method: string, params: unknown): Promise<unknown> {
  const client = kernel;
  if (client === null) {
    throw new KernelClientError('DESKTOP_NOT_READY', '内核尚未启动', {});
  }
  return await client.request(method, params);
}

// ---------------------------------------------------------------------------
// 窗口
// ---------------------------------------------------------------------------

function applySecurityHardening(): void {
  app.on('web-contents-created', (_event, contents) => {
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('will-navigate', (event) => {
      // 只允许加载自己的本地 HTML（含同源 hash 模式如 #mind-popout）
      if (!isTrustedUrl(event.url)) event.preventDefault();
    });
    contents.on('will-attach-webview', (event) => {
      event.preventDefault();
    });
  });
}

function createWindow(): void {
  const smokeShot =
    process.env['WISP_SMOKE'] === '1' &&
    ((process.env['WISP_SMOKE_SHOT'] ?? '') !== '' || (process.env['WISP_SMOKE_SHOT2'] ?? '') !== '');
  const isMac = process.platform === 'darwin';
  const isWindows = process.platform === 'win32';
  const theme = TITLEBAR_THEME[initialTitlebarTheme()];

  mainWindow = new BrowserWindow({
    width: 1180,
    height: 820,
    minWidth: 820,
    minHeight: 560,
    show: true,
    title: 'wisp',
    // 首帧底色：窗口显示到渲染层第一帧之间不要闪白（深色机上尤其明显）。
    backgroundColor: theme.backgroundColor,
    // 非 macOS：隐藏应用菜单并禁止 Alt 唤出。
    ...(isMac ? {} : { autoHideMenuBar: true }),
    // 隐藏原生标题栏，但**保留**系统原生 — □ × 与 Win11 Snap Layouts。
    // macOS 用 hiddenInset 让交通灯纵向居中到 36px 顶栏里。
    ...(isMac
      ? { titleBarStyle: 'hiddenInset' as const, trafficLightPosition: { x: 14, y: 10 } }
      : { titleBarStyle: 'hidden' as const }),
    ...(isWindows
      ? {
          titleBarOverlay: {
            color: theme.overlayColor,
            symbolColor: theme.symbolColor,
            height: TITLEBAR_HEIGHT,
          },
        }
      : {}),
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      experimentalFeatures: false,
      webviewTag: false,
      preload: preloadPath(),
      // 冒烟时开启离屏渲染：弱 GPU 环境下 capturePage() 会抛 UnknownVizError，
      // 而离屏模式由 Electron 自己在 CPU 上合成，paint 事件稳定可拿。
      offscreen: smokeShot,
      ...(smokeShot ? { paintWhenInitiallyHidden: true } : {}),
    },
  });

  // 非 macOS 显式清空菜单：`autoHideMenuBar` 只挡「显示」，`Menu.setApplicationMenu(null)`
  // 才是根除（否则 Alt 一按又冒出来，且默认菜单里全是本应用用不到的项）。
  if (!isMac) {
    Menu.setApplicationMenu(null);
    mainWindow.removeMenu();
  }

  // 开发期 DevTools 快捷键兜底。生产不注册：冒烟（WISP_SMOKE=1）也不注册，
  // 免得 F12 在离屏截图路径上被误触发。
  //
  // 门禁是「NODE_ENV=development **或** 显式 WISP_DEV=1」：
  // 本机（及部分 CI）全局设了 `NODE_ENV=production`（见 docs/DEVELOPMENT.md），
  // 而 `npm run ui` 不覆盖它 —— 只认 NODE_ENV 的话这个快捷键在开发机上是
  // 死代码。加 `WISP_DEV=1` 让开发者能显式打开，同时不放松生产默认（两个都不设
  // 就不注册）。
  const devToolsEnabled =
    process.env['NODE_ENV'] === 'development' || process.env['WISP_DEV'] === '1';
  if (devToolsEnabled && process.env['WISP_SMOKE'] !== '1') {
    mainWindow.webContents.on('before-input-event', (_event, input) => {
      if (input.type !== 'keyDown') return;
      const key = String(input.key ?? '').toLowerCase();
      const devToolsCombo = isMac
        ? input.meta && input.alt && key === 'i'
        : input.control && input.shift && key === 'i';
      if (key === 'f12' || devToolsCombo) {
        mainWindow?.webContents.toggleDevTools();
      }
    });
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
    if (mindWindow !== null && !mindWindow.isDestroyed()) {
      mindWindow.close();
    }
  });

  // 冒烟钩子（只在 WISP_SMOKE=1 时生效）：窗口加载完成后在渲染进程里跑探测，
  // 把结果经主进程 stdout 回传 + 截图。生产路径完全不受影响。
  if (process.env['WISP_SMOKE'] === '1') {
    mainWindow.webContents.once('did-finish-load', () => {
      void runSmokeProbe();
    });
  }

  void mainWindow.loadFile(htmlPath());
}

/** 打开或聚焦独立思绪监视小窗（复用同源 index.html 的 `#mind-popout` 精简模式）。 */
function openMindPopoutWindow(entityId: string | null): MindWindowOpenView {
  if (mindWindow !== null && !mindWindow.isDestroyed()) {
    if (mindWindow.isMinimized()) mindWindow.restore();
    mindWindow.show();
    mindWindow.focus();
    if (entityId !== null) {
      mindWindow.webContents.send(IPC.chatTraceEvent, {
        type: 'focus-entity',
        entityId,
      } satisfies LiveTraceEventView);
    }
    return { opened: true, entityId, pinned: mindWindowPinned };
  }

  const isMac = process.platform === 'darwin';
  const isWindows = process.platform === 'win32';
  const theme = TITLEBAR_THEME[currentTitlebarTheme];

  const win = new BrowserWindow({
    width: 440,
    height: 680,
    minWidth: 340,
    minHeight: 400,
    show: true,
    alwaysOnTop: mindWindowPinned,
    title: 'wisp · 思绪监视',
    backgroundColor: theme.backgroundColor,
    ...(isMac ? {} : { autoHideMenuBar: true }),
    ...(isMac
      ? { titleBarStyle: 'hiddenInset' as const, trafficLightPosition: { x: 14, y: 10 } }
      : { titleBarStyle: 'hidden' as const }),
    ...(isWindows
      ? {
          titleBarOverlay: {
            color: theme.overlayColor,
            symbolColor: theme.symbolColor,
            height: TITLEBAR_HEIGHT,
          },
        }
      : {}),
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      experimentalFeatures: false,
      webviewTag: false,
      preload: preloadPath(),
    },
  });

  if (!isMac) {
    win.removeMenu();
  }

  win.on('closed', () => {
    if (mindWindow === win) {
      mindWindow = null;
    }
  });

  mindWindow = win;
  const hash =
    entityId !== null ? `mind-popout:${encodeURIComponent(entityId)}` : 'mind-popout';
  void win.loadFile(htmlPath(), { hash });
  return { opened: true, entityId, pinned: mindWindowPinned };
}

/**
 * 冒烟探针通用的「正向等待」工具源码（注入到各 `executeJavaScript` 探针里）。
 *
 * 语义只有一条：**等状态成立就继续**，超时才抛错。原代码里那一堆
 * `await sleep(N)` 是「先睡满 N 毫秒，再假设状态已经好了」—— 慢机器上取样
 * 太早会假红，快机器上白等 N 毫秒。改成条件等待后，N 只作为**超时上限**，
 * 语义不变但不再白等。
 *
 * ⚠️ **负向断言禁止使用本工具**。例如「弹窗不得关闭」「报错文案必须持续
 * 存在」「不该出现的元素没出现」——那类等的是「某件事**没有**发生」，一旦
 * 条件成立就提前返回，等于把整段窗口期缩短成 0，测不出任何东西。这类必须
 * 等满原窗口，代码里已逐处注释。
 *
 * ⚠️ **动画中间态/终态采样**同样不能用它（V11 折叠箭头旋转、V11b
 * `prefers-reduced-motion` 的「一帧后应当直接到底」）。那些 `sleep` 等的是
 * 特定时刻的采样点，条件等待会改变采样时刻。
 *
 * 为什么是一段源码字符串而不是主进程里的普通函数：这些探针体全部通过
 * `executeJavaScript` 跑在**渲染进程**里，主进程的函数进不去。把定义收敛到
 * 这一处，再让每个探针用 `${SMOKE_WAIT_SRC}` 拼进去，避免十几份副本漂移。
 * （字符串里不能出现反引号与 `${` —— 它是模板字面量。）
 */
const SMOKE_WAIT_SRC = `
// ---- 冒烟通用「正向等待」工具（仅冒烟路径；负向断言禁用）----
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const safeJson = (value) => {
  try { return JSON.stringify(value); } catch (err) { return String(value); }
};
/**
 * 轮询 predicate 直到为真或超时（**正向**等待：等状态成立才继续）。
 * 负向断言禁止使用本函数 —— 那类必须等满窗口。
 * timeoutMs 是**超时上限**，条件一成立立刻返回。
 */
async function waitForUiState(predicate, timeoutMs, intervalMs = 40, label = '未命名条件') {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  let lastError = null;
  for (;;) {
    try {
      last = await predicate();
      if (last) return last;
    } catch (err) {
      lastError = err;
      last = 'threw: ' + String(err);
    }
    if (Date.now() >= deadline) break;
    await sleep(intervalMs);
  }
  throw new Error(
    'waitForUiState 超时（' + String(timeoutMs) + 'ms）：等待「' + label +
      '」未成立；最后一次观测=' + safeJson(last) +
      (lastError === null ? '' : '；最后一次异常=' + String(lastError)),
  );
}
/** waitForUiState 的不抛错版本：探针里用完继续走断言，别让一次等待超时把整段探针打断。 */
async function tryWaitForUiState(predicate, timeoutMs, intervalMs = 40, label = '未命名条件') {
  const startedAt = Date.now();
  try {
    const value = await waitForUiState(predicate, timeoutMs, intervalMs, label);
    return { ok: true, label, elapsedMs: Date.now() - startedAt, observed: safeJson(value) };
  } catch (err) {
    return {
      ok: false,
      label,
      elapsedMs: Date.now() - startedAt,
      message: String(err),
    };
  }
}
/**
 * 给某个探针的 out 做一个 waitUi(label, predicate, timeoutMs, intervalMs)。
 *
 * 等待超时**不抛错**：探针后面紧跟的断言仍会照常跑，红在那条断言上比让
 * 整段 executeJavaScript 抛出（会让 E2E 跳过其余全部断言）好定位得多。
 * 超时记录会攒进 out.uiWaits，失败时一眼能看出是哪一步没等到。
 */
const makeWaitUi = (sink) => async (label, predicate, timeoutMs, intervalMs = 40) => {
  const result = await tryWaitForUiState(predicate, timeoutMs, intervalMs, label);
  if (!result.ok) {
    if (Array.isArray(sink.uiWaits)) sink.uiWaits.push(result);
    else sink.uiWaits = [result];
  }
  return result.ok;
};
`;

/**
 * 截图前的「布局稳定」等待（冒烟专用）。
 *
 * **不是**条件等待：截图的语义是「把**当前这一帧**拍下来」，条件一成立就截
 * 会截到切换前的旧帧。所以这里只做一件事 —— 连续等两帧 rAF 并强制读回一次
 * 布局（触发一次同步 reflow），保证渲染管线已经吐出最新一帧；之后再让调用方
 * 保留自己的固定稳定窗口。
 */
async function awaitStableFrame(window: BrowserWindow): Promise<void> {
  try {
    // **必须有超时**：`executeJavaScript` 的 promise 在窗口未被绘制时可能永不 resolve
    // （Chromium 在 hidden / occluded 窗口上会推迟派发 rAF），那样整个 WISP_SMOKE
    // 会挂死在这里而不是失败退出 —— 探针本来就有超时预算，这里不能被一个 await 吞掉。
    // 超时只是放弃"等两帧"，后续仍按调用方的固定等待走，不改变截图判据。
    await Promise.race([
      window.webContents.executeJavaScript(
        `(async () => {
        const tick = () => new Promise((resolve) => requestAnimationFrame(() => resolve(true)));
        await tick();
        // 读一次布局尺寸，强制一次同步 reflow，让本帧的样式变更真正落地
        void document.documentElement.getBoundingClientRect().height;
        await tick();
        return true;
      })()`,
        true,
      ),
      new Promise((resolve) => {
        const timer = setTimeout(resolve, 2000);
        timer.unref?.();
      }),
    ]);
  } catch {
    /* 拿不到渲染进程时退化为原来的固定等待，不影响截图本身 */
  }
}

/**
 * 业务链路冒烟（仅 WISP_SMOKE_LINK=1）：在**渲染进程里**通过 `window.wisp` 走一遍
 * 「配提供商 → 列表出现 → 拉模型 → 手动填模型降级」。
 *
 * 刻意走 renderer 的桥而不是主进程直连内核：这样才验证到 preload → IPC →
 * projection 三层投影，而不是只测内核 RPC。
 */
async function runLinkSmoke(): Promise<void> {
  const window = mainWindow;
  if (window === null) return;
  const fixture = process.env['WISP_SMOKE_FIXTURE'];
  if (fixture === undefined || fixture === '') {
    console.log('WISP_SMOKE_LINK_SKIP 未提供 WISP_SMOKE_FIXTURE');
    return;
  }

  const script = `(async () => {
    const out = {};
    // 密钥字面量必须与下面 leak 判定比对的是同一个值 —— 提成常量，避免两处漂移
    const SMOKE_KEY = 'sk-smoke-fixture-key-0123456789';
    // 1. 建提供商**带 Key**（拉模型需要凭据；fixture 是 127.0.0.1 回环，明文合法）
    const created = await window.wisp.providers.create({
      displayName: '链路冒烟',
      baseUrl: ${JSON.stringify(fixture)},
      secret: { value: SMOKE_KEY, acknowledgePlaintext: true },
    });
    out.createOk = created.ok === true;
    out.createError = created.ok ? null : created.error;
    const providerId = created.ok ? created.value.provider.id : null;
    out.providerId = providerId;

    // 2. 列表里要出现它
    const listed = await window.wisp.providers.list();
    out.listOk = listed.ok === true;
    out.listCount = listed.ok ? listed.value.providers.length : -1;
    out.listHas = listed.ok
      ? listed.value.providers.some((p) => p.id === providerId)
      : false;
    // 掩码/Key 不明文：按**真正的敏感形状**判定，不要用 "value" 这种通用词
    // （投影里本来就有 variants/values 之类的业务字段，会误报）
    //
    // 这里必须做**精确子串比对**而不是靠密钥形状正则：
    // 旧的 /sk-[A-Za-z0-9]{8,}/ 匹配不到 sk-smoke-fixture-key-...（连字符会截断），
    // 那样的正则会让"Key 全文泄漏"照样通过 —— 等于没有判别力。
    const serialized = JSON.stringify(listed);
    const exactKeyLeak = serialized.includes(SMOKE_KEY);
    const shapeLeak = /sk-[A-Za-z0-9_-]{8,}/i.test(serialized);
    const refLeak = /secretRef|"apiKey"|"token"\s*:/i.test(serialized);
    out.listHidesKey = !exactKeyLeak && !shapeLeak && !refLeak;
    out.keyLeakDetail = { exactKeyLeak, shapeLeak, refLeak };
    // 但掩码形态必须存在（已配置 → 可判读）
    out.hasMask = listed.ok
      ? listed.value.providers.some((p) => p.secretMask !== null && p.secretMask !== undefined)
      : false;

    // 3. 拉模型（fixture 会返回两个型号）
    const models = await window.wisp.providers.fetchModels(providerId);
    out.modelsOk = models.ok === true;
    out.modelsError = models.ok ? null : models.error;
    out.modelCount = models.ok ? models.value.models.length : -1;
    out.modelIds = models.ok ? models.value.models.map((m) => m.id) : [];

    // 4. 降级语义：provider 层没有"手填模型"这个动作 —— 手填模型是**创建实体**时
    //    的 model/modelId（属 T6 的实体链路）。provider 层能验证的降级契约是：
    //    拉模型失败时必须给出 canManuallySpecifyModel=true，UI 据此把用户引到
    //    "手填模型"而不是让人卡死在"重新拉取"上。
    out.degradeHint = models.ok ? null : (models.error.canManuallySpecifyModel ?? null);

    // 4b. 同时验证 update 的乐观锁真的生效（这是 provider 层真实存在的写路径）
    const beforeList = await window.wisp.providers.list();
    out.versionBefore = beforeList.ok
      ? (beforeList.value.providers.find((p) => p.id === providerId)?.version ?? null)
      : null;
    const update = await window.wisp.providers.update({
      providerId,
      expectedVersion: out.versionBefore,
      patch: { displayName: '链路冒烟-updated' },
    });
    out.updateOk = update.ok === true;
    out.updateError = update.ok ? null : update.error;

    // 4c. 陈旧版本必须被拒（乐观锁真的在工作，不是摆设）
    const stale = await window.wisp.providers.update({
      providerId,
      expectedVersion: out.versionBefore,
      patch: { displayName: '链路冒烟-stale' },
    });
    out.staleRejected = stale.ok === false;
    out.staleCode = stale.ok ? null : stale.error.code;

    const got = await window.wisp.providers.list();
    const after = got.ok ? got.value.providers.find((p) => p.id === providerId) : null;
    out.displayName = after?.displayName ?? null;
    out.versionAfter = after?.version ?? null;

    return out;
  })()`;

  const outcome = await window.webContents.executeJavaScript(script, true).catch((err: unknown) => ({
    thrown: String(err),
  }));
  console.log(`WISP_SMOKE_LINK ${JSON.stringify(outcome)}`);

  // 让 renderer 真的重新渲染一次，截图里才能看到刚建的提供商。
  // 切到提供商页 + 点一次「刷新」是真会触发 `providers.list()` → 重绘列表的路径；
  // 早先这里写的是 `window.wisp.desktop.onState ? undefined : undefined`，
  // 两边都是 undefined，等于什么都没做，导致截图停在空态。
  await window.webContents
    .executeJavaScript(
      `(async () => {
        ${SMOKE_WAIT_SRC}
        const out = {};
        const waitUi = makeWaitUi(out);
        const tabs = document.getElementById('tabs');
        const btn = tabs?.querySelector('[data-tab="providers"]');
        if (btn) btn.click();
        // 原来是 sleep(200)：等提供商面板激活。
        await waitUi(
          '提供商面板激活',
          () => document.getElementById('panel-providers')?.classList.contains('is-active') === true,
          200,
        );
        const refresh = document.getElementById('provider-refresh');
        if (refresh) refresh.click();
        // 原来是 sleep(600)：等列表重绘出刚建的那家提供商（刷新会走一次
        // providers.list() 往返）。这里等的是列表里真的出现它 —— 正是注释里
        // 「截图里才能看到刚建的提供商」要的那个状态。600ms 仍为超时上限。
        await waitUi(
          '提供商列表渲染出刚建的服务商',
          () => (document.getElementById('provider-list')?.textContent ?? '').includes('链路冒烟'),
          600,
        );
        return (document.getElementById('provider-list')?.textContent ?? '').length;
      })()`,
      true,
    )
    .catch(() => undefined);
  // ⚠️ 保留这一等：紧接着主进程要截图（runSmokeProbe 的 WISP_SMOKE_SHOT），
  // 截图要求的是渲染管线已吐出新一帧，条件成立即截会截到切换前的旧帧。
  // 先补两帧 rAF + 一次强制 reflow，再保留原来的固定稳定窗。
  await awaitStableFrame(window);
  await new Promise((resolve) => setTimeout(resolve, 800));
}

/**
 * UI 端到端冒烟（仅 WISP_SMOKE_UI=1）：**走真实 DOM 操作**，不是直接调 API。
 *
 * 覆盖 V8 / V9 / V11：
 *   V8  —— 建实体 → 点「查看详情」→ 详情里出现四人格正文 + 提供商 + 模型 + 指纹
 *   V9  —— 点「急停」→ 状态页显示已急停 → 重启内核 → 重新查询仍为 halted
 *   V11 —— 检视器折叠按钮的箭头旋转（真实计算样式矩阵）与 reduced-motion 降级
 *
 * 关键：V9 的"重启后仍为停止"必须经过**主进程重启内核**这条真实路径，
 * 而不是只在同一个内核上反复查（那样测不到 halt 是否持久化到 state）。
 */
async function runUiSmoke(): Promise<void> {
  const window = mainWindow;
  if (window === null) return;

  const result = await window.webContents
    .executeJavaScript(
      `(async () => {
        const out = { steps: [] };
        ${SMOKE_WAIT_SRC}
        const waitUi = makeWaitUi(out);
        const byId = (id) => document.getElementById(id);
        const text = (id) => (byId(id)?.textContent ?? '').trim();

        // ---- 准备：直接建一个带 provider 的实体（表单填写太脆弱，用 API 造前置数据）----
        const prov = await window.wisp.providers.create({
          displayName: 'UI冒烟提供商',
          baseUrl: 'https://api.example.invalid/v1',
        });
        out.providerOk = prov.ok === true;
        const providerId = prov.ok ? prov.value.provider.id : null;

        const persona = {
          identity: '你是 UI 冒烟实体，记得用户的偏好。',
          conduct: '如实回答，不知道就说不知道。',
          speechStyle: '先确认一下，你要看哪份文件呢？还是我先说说你上次的安排？',
          relationships: '用户：老朋友。',
        };
        const made = await window.wisp.entities.create({
          displayName: 'UI冒烟实体',
          persona,
          model: { providerId, modelId: 'ui-smoke-model', params: { temperature: 0.3 } },
        });
        out.createOk = made.ok === true;
        out.createError = made.ok ? null : made.error;
        const entityId = made.ok ? made.value.entityId : null;

        // ---- V8：切到实体页，刷新列表，点「查看详情」----
        // 信息架构合并后「实体」与「对话」并入了「陪伴」。
        // 原来是 sleep(600) 盲等列表渲染；改成等「列表里出现刚建的那个实体」。
        byId('tabs').querySelector('[data-tab="companions"]').click();
        await waitUi(
          '陪伴列表渲染出刚建的实体',
          () => text('entity-list').includes('UI冒烟实体'),
          600,
        );
        // 注意口径：这里等的是**列表摘要**（loadEntities），详情面板走的是
        // 另一条链路（selectEntity → loadDetail → inspect 往返），由下面
        // 「点了查看详情」之后的那个 waitUi 负责，别在这里混为一谈。
        out.entityListText = text('entity-list');
        out.listShowsProvider = out.entityListText.includes('UI冒烟提供商');
        out.listShowsModel = out.entityListText.includes('ui-smoke-model');
        // 指纹在列表里只显示前 8 位
        out.listFingerprintShort = /指纹：sha256:[0-9a-f]{8}…/.test(out.entityListText);

        // 找到刚建的那一行，点它的「查看详情」
        const rows = [...byId('entity-list').querySelectorAll('li')];
        let clicked = false;
        for (const row of rows) {
          if (row.textContent.includes('UI冒烟实体')) {
            const btn = [...row.querySelectorAll('button')].find((b) => b.textContent === '查看详情');
            if (btn) { btn.click(); clicked = true; break; }
          }
        }
        out.detailClicked = clicked;
        // 原来是 sleep(800) 盲等详情面板渲染。
        // ⚠️ 判据必须落到**详情内容本身**：#ed-title 的默认文案就是「档案」、
        // #entity-detail 默认也不带 is-hidden，只判这两个会在详情还没拉回来时
        // 立刻为真（实测踩过：后续 V10 的 openEditor 因为 state.detail 还是
        // null 直接 return，连弹窗都打不开）。所以等 #ed-kv 里出现这次创建用的
        // providerId —— 那只有 inspect 往返真的回来才会有。
        await waitUi(
          '详情面板已渲染出该实体的档案',
          () =>
            !byId('entity-detail').classList.contains('is-hidden') &&
            text('ed-kv').includes(providerId),
          800,
        );
        out.detailVisible = !byId('entity-detail').classList.contains('is-hidden');
        out.detailTitle = text('ed-title');
        out.detailKv = text('ed-kv');
        out.detailPersona = text('ed-persona');
        // V8 断言素材：四人格正文都在、provider/model/params/指纹都在
        out.hasIdentity = out.detailPersona.includes('UI 冒烟实体');
        out.hasConduct = out.detailPersona.includes('如实回答');
        out.hasSpeech = out.detailPersona.includes('你要看哪份文件呢');
        out.hasRelationships = out.detailPersona.includes('老朋友');
        out.hasProvider = out.detailKv.includes('UI冒烟提供商') && out.detailKv.includes(providerId);
        out.hasModel = out.detailKv.includes('ui-smoke-model');
        out.hasParams = /temperature=/.test(out.detailKv);
        out.hasFingerprint = /[0-9a-f]{16,}/.test(out.detailKv);

        // ---- V10：编辑档案弹窗真实可见 + 回填 + 保存后全链路刷新 ----
        //
        // 判可见性不看 offsetHeight：.modal 默认 display:none，
        // 靠元素自身的 is-in 翻成 flex。四个信号一起看，
        // 才能区分「类加了但规则没生效」与「类根本没加」。
        const editBtn = byId('ed-edit');
        out.editBtnFound = editBtn !== null;
        editBtn.click();
        // 原来是 sleep(400) 盲等。openEditor() 内部先 'await loadProvidersIntoEditor()'
        // 才给 modal 加 'is-in'，所以真正该等的是「modal 拿到 is-in」。
        // ⚠️ 这里只等**类名到位**（JS 态），不等 modal-pop 动画；动画终态由
        // 下面 600ms 的 V10a 命中测试那一段负责，不能被这里提前返回带跑。
        await waitUi(
          '编辑弹窗拿到 is-in',
          () => byId('entity-edit-modal')?.classList.contains('is-in') === true,
          400,
        );
        const editModal = byId('entity-edit-modal');
        const editMask = byId('entity-edit-mask');
        out.editModalVisible =
          editModal !== null &&
          editModal.classList.contains('is-in') &&
          editModal.getAttribute('aria-hidden') === 'false' &&
          getComputedStyle(editModal).display !== 'none' &&
          editModal.getBoundingClientRect().width > 0 &&
          editModal.getBoundingClientRect().height > 0;
        out.editMaskIn = editMask !== null && editMask.classList.contains('is-in');
        // 回填的是当前实体，不是空白表单
        out.editFilledName = String(byId('ee-name')?.value ?? '') === 'UI冒烟实体';
        out.editFilledModel = String(byId('ee-model')?.value ?? '') === 'ui-smoke-model';
        out.editFilledIdentity = String(byId('ee-identity')?.value ?? '').includes('UI 冒烟实体');
        // 5 项参数都回填（temperature 创建时给了 0.3）
        out.editFilledTemp = String(byId('ee-temp')?.value ?? '') === '0.3';
        // 上下文窗口：创建时**没给**这个键 → 内核展开为 null（自动），
        // 于是编辑弹窗必须回填空字符串，且「自动」快捷档高亮。
        // 这条同时锁住了「null 不能被渲染成字符串 "null" 或旧的固定数字」。
        out.editFilledCtx = String(byId('ee-ctx')?.value ?? '') === '';
        out.editCtxAutoActive =
          byId('ee-ctx-seg')?.querySelector('button[data-ee-ctx=""]')?.classList.contains(
            'is-active',
          ) === true;

        // ---- V10a：真实命中测试（modal-pop 动画结束后弹窗还必须在上层）----
        //
        // 上面那四条可见性信号全部对「被埋在底层」的元素成立：is-in 加了、
        // display 不是 none、边界盒也有宽高 —— 只是它被 .stage /
        // .rail / .modal-mask 压在下面，人眼看一眼就消失、点哪都点在遮罩上。
        // 唯一能抓到它的判据是浏览器自己的命中测试：等到 0.18s 的
        // modal-pop 动画彻底结束后（默认 animation-fill-mode: none，
        // 结束后 transform 退回 none，临时层叠上下文销毁），再取弹窗
        // 中心坐标问 document.elementFromPoint() 到底命中了谁。
        //
        // ⚠️ 为什么不用 getComputedStyle().animationName 轮询：按 CSSOM 规范，
        // 它返回的是**声明值**（不是运行值），只要 .modal.is-in 那条规则还在
        // 生效就恒为 'modal-pop'、animationPlayState 恒为 'running'，与动画是否
        // 跑完无关（实测 30 次轮询 30 次同样结果）。可靠判据是 box.getAnimations()
        // 为空，或监听 animationend。这里为了不给探针引入事件时序依赖，取
        // 0.18s 动画 + 0.18s 遮罩过渡 + 240ms 余量 = 600ms —— 真塌陷时命中遮罩
        // 与等待长短无关（再久也命中遮罩），所以放宽上限不影响判别力。
        out.editAnimationWaitMs = 600;
        // ⚠️ 保留原样（不可改条件等待）：这一等的是**动画终态**。命中测试的
        // 语义就是「0.18s modal-pop 跑完之后弹窗还在不在上层」，提前返回会
        // 在动画中途取样，把一条真实缺陷（动画结束即塌陷）测成绿的。
        // 真塌陷时命中遮罩与等待长短无关（再久也命中遮罩），所以这里的上限
        // 放宽不影响判别力。
        await sleep(600);
        const hitTest = (box) => {
          const rect = box.getBoundingClientRect();
          const cx = rect.left + rect.width / 2;
          const cy = rect.top + rect.height / 2;
          const hit = document.elementFromPoint(cx, cy);
          return {
            rect: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height },
            hitTag: hit === null ? null : (hit.id ? '#' + hit.id : hit.tagName),
            hitInside: hit !== null && box.contains(hit),
            hitIsSelf: hit === box,
            hitIsMask: hit !== null && hit.classList.contains('modal-mask'),
            hitInStage: hit !== null && hit.closest ? hit.closest('.stage') !== null : false,
          };
        };
        const editHit = hitTest(editModal);
        out.editHitRect = editHit.rect;
        out.editHitTag = editHit.hitTag;
        out.editHitInside = editHit.hitInside;
        out.editHitIsSelf = editHit.hitIsSelf;
        out.editHitIsMask = editHit.hitIsMask;
        out.editHitInStage = editHit.hitInStage;
        // 居中 + 视口边界：弹窗必须完整落在视口内且足够大
        out.editHitInViewport =
          editHit.rect.left >= 0 &&
          editHit.rect.top >= 0 &&
          editHit.rect.right <= window.innerWidth &&
          editHit.rect.bottom <= window.innerHeight &&
          editHit.rect.width >= 300 &&
          editHit.rect.height >= 200;
        // 点弹窗内部（不是遮罩）不得关闭：用真实派发而不是只改类名
        const innerTarget = byId('ee-tab-basic');
        if (innerTarget !== null) innerTarget.click();
        // ⚠️ 负向检查，等满窗口：这是一条「点了内部之后弹窗**仍然**开着」的断言。
        // 若改成条件等待，「开着的瞬间」立刻满足就等于没测 —— 必须保持 true 不变。
        await sleep(120);
        out.editInnerClickKeptOpen =
          editModal.classList.contains('is-in') && editMask.classList.contains('is-in');

        // ---- V10b：伙伴级 API 换绑（在编辑窗内真实切服务商 + 换模型）----
        //
        // 这一条覆盖「API 可换」的用户可见路径：建第二个协议不同的服务商，
        // 在编辑弹窗里把 #ee-provider 切过去、手填新模型名、保存，
        // 再回读右栏详情与左栏列表，确认两处都真的换过去了。
        const prov2 = await window.wisp.providers.create({
          displayName: 'UI冒烟提供商二',
          baseUrl: 'https://api2.example.invalid/v1',
          protocol: 'anthropic-messages',
        });
        out.provider2Ok = prov2.ok === true;
        const provider2Id = prov2.ok ? prov2.value.provider.id : null;

        // 重新打开编辑弹窗：#ee-provider 的选项是在 openEditor() 里拉的，
        // 而第二个服务商是弹窗打开之后才建的 —— 不重开就看不到它，属于探针
        // 自身的时序问题，不是产品缺陷（真实用户建完服务商再点「编辑档案」）。
        byId('ee-cancel').click();
        // 原来是 sleep(200) 盲等关闭。等「modal 掉了 is-in」——这是 JS 态复位，
        // 不是负向断言：我们要的是「确实关掉了」，越早观测到越说明它真的关了。
        await waitUi(
          '编辑弹窗关闭（is-in 移除）',
          () => byId('entity-edit-modal')?.classList.contains('is-in') !== true,
          200,
        );
        byId('ed-edit').click();
        // 重开：等 #ee-provider 的选项真的被填上（openEditor 里那次 IPC 往返）。
        await waitUi(
          '编辑弹窗重开后 #ee-provider 列出两个服务商',
          () => (byId('ee-provider')?.options.length ?? 0) >= 2,
          500,
        );
        const providerSelect = byId('ee-provider');
        out.editProviderOptionCount = providerSelect === null ? 0 : providerSelect.options.length;
        out.editProviderHasSecond =
          providerSelect !== null &&
          [...providerSelect.options].some((o) => o.value === provider2Id);
        // 制造「旧服务商的模型候选已经在列表里」的前置状态。
        //
        // 这里不能靠点「拉取模型」造前置：E2E 用的是 .invalid 域名，
        // 真实 HTTP 必然失败、候选恒为空，那样「切换会清空候选」就成了
        // 恒真断言（空列表清空后还是空列表）。直接往 select 里塞两项，
        // 再把包裹层显出来，才真正让「切换时必须清空」这条断言有判别力。
        const pickNode = byId('ee-model-pick');
        const wrapNode = byId('ee-models-wrap');
        if (pickNode !== null) {
          pickNode.appendChild(new Option('stale-model-a', 'stale-model-a'));
          pickNode.appendChild(new Option('stale-model-b', 'stale-model-b'));
        }
        if (wrapNode !== null) wrapNode.classList.remove('is-hidden');
        out.editModelsWrapBeforeSwitch =
          pickNode !== null &&
          pickNode.children.length === 2 &&
          wrapNode !== null &&
          !wrapNode.classList.contains('is-hidden');
        // 切到第二个服务商：旧的模型候选与旧的模型名都必须立刻作废。
        // 只清候选不够 —— #ee-model 才是真正被提交的值，留着旧模型名会写出
        // 「新服务商 + 旧模型名」，与候选列表那条路径是同一个缺陷。
        providerSelect.value = provider2Id;
        providerSelect.dispatchEvent(new Event('change', { bubbles: true }));
        // 原来是 sleep(80) 盲等。等「旧候选被清空 + 包裹层收起」这个**同步**
        // 状态的落地；80ms 仍是超时上限。
        await waitUi(
          '切换服务商后旧模型候选被清空',
          () =>
            (byId('ee-model-pick')?.children.length ?? 0) === 0 &&
            byId('ee-models-wrap')?.classList.contains('is-hidden') === true,
          80,
        );
        out.editModelsClearedOnSwitch =
          byId('ee-model-pick') !== null && byId('ee-model-pick').children.length === 0;
        out.editModelsWrapHiddenOnSwitch =
          byId('ee-models-wrap') !== null && byId('ee-models-wrap').classList.contains('is-hidden');
        out.editModelInputClearedOnSwitch = byId('ee-model') !== null && byId('ee-model').value === '';
        out.editModelsStatusOnSwitch = text('ee-models-status');

        byId('ee-model').value = 'smoke-switched-model';
        byId('ee-model').dispatchEvent(new Event('input', { bubbles: true }));
        byId('ee-save').click();
        // 等到「详情真的换成新服务商与新模型」或上限，而不是固定 sleep。
        // 固定等待在慢机器上取样太早 -> 假红；在高负载下卡多久都不够。
        for (let i = 0; i < 60; i += 1) {
          await sleep(100);
          if (
            !editModal.classList.contains('is-in') &&
            text('ed-kv').includes('smoke-switched-model')
          ) {
            break;
          }
        }
        out.editSwitchClosed = !editModal.classList.contains('is-in');
        out.editSwitchDetailKv = text('ed-kv');
        out.editSwitchDetailUsesProvider2 =
          out.editSwitchDetailKv.includes('UI冒烟提供商二') &&
          out.editSwitchDetailKv.includes('smoke-switched-model');
        out.editSwitchListUsesProvider2 =
          text('entity-list').includes('UI冒烟提供商二') &&
          text('entity-list').includes('smoke-switched-model');
        // 换 API 不得丢人格与记忆
        out.editSwitchPersonaKept = text('ed-persona').includes('你是 UI 冒烟实体');
        const afterSwitch = await window.wisp.entities.inspect(entityId);
        out.editSwitchStatusKept =
          afterSwitch.ok === true && afterSwitch.value.entity.status === 'active';

        // 切回第一个服务商与旧模型名，让后续用例仍在原基线上跑
        byId('ed-edit').click();
        // 原来是 sleep(400) 盲等 openEditor 完成。
        await waitUi(
          '编辑弹窗重新打开（is-in 到位）',
          () => byId('entity-edit-modal')?.classList.contains('is-in') === true,
          400,
        );
        byId('ee-provider').value = providerId;
        byId('ee-provider').dispatchEvent(new Event('change', { bubbles: true }));
        byId('ee-model').value = 'ui-smoke-model';
        byId('ee-model').dispatchEvent(new Event('input', { bubbles: true }));
        byId('ee-save').click();
        for (let i = 0; i < 60; i += 1) {
          await sleep(100);
          if (text('ed-kv').includes('ui-smoke-model') && text('ed-kv').includes('UI冒烟提供商')) {
            break;
          }
        }
        out.editSwitchBackOk = text('ed-kv').includes('ui-smoke-model');

        // ---- V10c：新建伙伴向导的同源命中测试 ----
        //
        // #wizard 与 #wizard-mask 原本也是兄弟结构，同一个 CSS 塌陷机制
        // 会让向导在 0.18 秒后消失。这里走同样的 elementFromPoint 取证。
        byId('entity-new').click();
        // ⚠️ 与 V10a 同理：600ms 里含 0.18s modal-pop + 0.18s 遮罩过渡 + 余量，
        // 而紧随其后的 elementFromPoint 命中测试**语义上要求动画已结束**
        // （animation-fill-mode: none，结束后 transform 退回 none、临时层叠
        // 上下文销毁）。等待本身不是正向条件，改成「等动画结束再截」会改变
        // 采样语义，故保留原样。
        await sleep(600);
        const wizard = byId('wizard');
        const wizardMask = byId('wizard-mask');
        out.wizardOpen = wizard !== null && wizard.classList.contains('is-in');
        out.wizardMaskIn = wizardMask !== null && wizardMask.classList.contains('is-in');
        if (wizard !== null) {
          const wizardHit = hitTest(wizard);
          out.wizardHitRect = wizardHit.rect;
          out.wizardHitTag = wizardHit.hitTag;
          out.wizardHitInside = wizardHit.hitInside;
          out.wizardHitIsMask = wizardHit.hitIsMask;
          out.wizardHitInStage = wizardHit.hitInStage;
          out.wizardHitInViewport =
            wizardHit.rect.left >= 0 &&
            wizardHit.rect.top >= 0 &&
            wizardHit.rect.right <= window.innerWidth &&
            wizardHit.rect.bottom <= window.innerHeight &&
            wizardHit.rect.width >= 300 &&
            wizardHit.rect.height >= 200;
        }
        // 点向导内部（输入框）冒泡到 #wizard-mask 不得误关 —— 但点遮罩本体要能关。
        // 刻意用 bubbles: true 的真实事件：嵌套后点击子元素会冒泡到遮罩。
        const efName = byId('ef-name');
        if (efName !== null) {
          efName.click();
          efName.dispatchEvent(new Event('click', { bubbles: true }));
        }
        await sleep(120);
        // ⚠️ 负向检查，等满窗口：「点向导内部（事件冒泡到遮罩）不得误关」——
        // 这条要的是「过了这段时间它**还开着**」，提前返回等于没测。
        out.wizardInnerClickKeptOpen =
          wizard !== null && wizard.classList.contains('is-in') && wizardMask.classList.contains('is-in');
        // 点遮罩本体：必须关闭（证明 closeWizard 的 event.target 闸门没写死）
        if (wizardMask !== null) wizardMask.click();
        // 这一等是「点遮罩后关闭」的正向落地，不是负向断言：等 is-in 移除即可。
        await waitUi(
          '点遮罩后向导关闭（is-in 移除）',
          () => wizard === null || !wizard.classList.contains('is-in'),
          150,
        );
        out.wizardMaskClickClosed =
          wizard !== null && !wizard.classList.contains('is-in');
        // 兜底：若还开着，用取消按钮关掉，避免污染后续用例
        if (wizard !== null && wizard.classList.contains('is-in')) {
          const cancelWizard = byId('ef-cancel');
          if (cancelWizard !== null) cancelWizard.click();
          await waitUi(
            '兜底关闭向导（is-in 移除）',
            () => wizard === null || !wizard.classList.contains('is-in'),
            200,
          );
        }

        // 真实改一处，点保存，看它是否落盘并刷新详情
        byId('ed-edit').click();
        await waitUi(
          '编辑弹窗打开（保存前）',
          () => byId('entity-edit-modal')?.classList.contains('is-in') === true,
          400,
        );
        byId('ee-name').value = 'UI冒烟改名';
        byId('ee-name').dispatchEvent(new Event('input', { bubbles: true }));
        byId('ee-save').click();
        // 这条原来固定 sleep(1500)。改成三段各自就绪即走（上限沿用 1500）：
        //   ① 弹窗关闭（submitEditor 成功后 closeEditorForce）
        //   ② 列表刷新（'await loadEntities()'）
        //   ③ toast「已保存档案」（toast 有 3.2s TTL，不能等太久）
        const saveSettled = await waitUi(
          '保存后弹窗关闭 + 列表刷新出「UI冒烟改名」',
          () =>
            byId('entity-edit-modal')?.classList.contains('is-in') === false &&
            text('entity-list').includes('UI冒烟改名'),
          1500,
        );
        out.editSaveSettled = saveSettled;
        out.editModalClosed = editModal !== null && !editModal.classList.contains('is-in');
        // ⚠️ 这一段不能省：toast 的 'is-in' 是**下一帧**才加的（ui-core.js 里
        // 走 requestAnimationFrame），而 TTL 3200ms。只等一个 rAF 就可能读到
        // innerText 里还没有它的瞬间；等太久又会撞上 TTL 失效。故保留原来的
        // 600ms 稳定窗口 —— 它是「toast 已经进 DOM 且还没过期」的实测安全区。
        await waitUi(
          'toast「已保存档案」进入 DOM',
          () => (document.body.innerText || '').includes('已保存档案'),
          600,
        );
        out.editToastShown = (document.body.innerText || '').includes('已保存档案');
        out.editDetailTitle = text('ed-title');
        out.editNameApplied = out.editDetailTitle.includes('UI冒烟改名');
        out.editListRefreshed = text('entity-list').includes('UI冒烟改名');

        // 非法内容（清空 IDENTITY）必须被拒且弹窗保持打开、内容不丢
        byId('ed-edit').click();
        await waitUi(
          '编辑弹窗打开（非法内容用例）',
          () => byId('entity-edit-modal')?.classList.contains('is-in') === true,
          300,
        );
        byId('ee-tab-persona').click();
        await waitUi(
          '人格页签激活',
          () => byId('ee-tab-persona')?.classList.contains('is-active') === true,
          100,
        );
        byId('ee-identity').value = '   ';
        byId('ee-save').click();
        // 这一等看的是一个**失败**结果（值被内核/前端校验拒绝、弹窗保持打开、
        // 失败原因写进 #ee-status）。它是「等某个状态成立」的正向等待 ——
        // 弹窗本来就开着，所以判据必须带上 '#ee-status' 出现具体拒绝原因，
        // 否则条件在点击后立刻为真、等于没等。
        await waitUi(
          '非法人格被拒并给出具体原因',
          () => {
            const status = text('ee-status');
            return status !== '' && (status.includes('IDENTITY.md') || status.includes('为空'));
          },
          900,
        );
        out.editInvalidKeptOpen =
          byId('entity-edit-modal') !== null &&
          byId('entity-edit-modal').classList.contains('is-in');
        out.editInvalidStatus = text('ee-status');
        // 判「显示了具体原因」不能只判非空：任何一行字（包括成功的提示、
        // 或一条跟拒绝原因无关的占位文案）都会让「非空」成立。要求它落在这个
        // 拒绝的真实语义上。
        out.editInvalidHasReason =
          out.editInvalidStatus.includes('IDENTITY.md') ||
          out.editInvalidStatus.includes('为空');
        byId('ee-cancel').click();
        await waitUi(
          '取消后编辑弹窗关闭（is-in 移除）',
          () => byId('entity-edit-modal')?.classList.contains('is-in') !== true,
          300,
        );
        out.editCancelClosed =
          byId('entity-edit-modal') !== null &&
          !byId('entity-edit-modal').classList.contains('is-in');

        // deleting 终态必须禁用编辑入口（先看 active 时可点）
        out.editEnabledWhenActive = byId('ed-edit') !== null && byId('ed-edit').disabled === false;

        // ---- V11：检视器折叠按钮的箭头旋转与状态同步（真实计算样式）----
        //
        // 单测跑在假 DOM 上，只能证明类名与属性挂对了；「箭头真的转了
        // 180 度」只有在 Chromium 里读 getComputedStyle 才成立。
        //
        // 位置：必须在下面 V8b 把伙伴删掉**之前** —— 删除后右栏内容与选中态
        // 都会变，那时再读检视器就不是「详情已打开」的正常态了。
        //
        // 整段包在 try/catch 里，失败只落到 inspThrown：这段与 V8~T9 共用
        // 同一个 executeJavaScript，若让它抛到外层，ui.thrown 会令 E2E
        // 跳过其余全部断言 —— 一个探针失败不该把整张回归网静默关掉。
        //
        // 两处容易踩的坑：
        //   ① 过渡期间读到的是中间矩阵（比如 97.3deg），必须等过渡跑完
        //      （0.18s 的动效，等 260ms 留足余量）再断言端点；
        //   ② rotate(0deg) 的计算值可能是 none，也可能是单位矩阵
        //      matrix(1, 0, 0, 1, 0, 0) —— 两者都算「没旋转」。
        //   （本段在模板字符串里，注释中不能出现反引号。）
        try {
          const inspectorEl = byId('inspector');
          const toggleEl = byId('inspector-toggle');
          const toggleSvg = toggleEl === null ? null : toggleEl.querySelector('svg');
          // 同时兼容 matrix(...) 与 matrix3d(...)：将来若为合成层加
          // translateZ(0)，计算值会变成 matrix3d，这里不该跟着误报。
          const readMatrix = (el) => {
            const raw = getComputedStyle(el).transform;
            if (raw === 'none' || raw === '') return { raw, a: 1, d: 1, b: 0, c: 0 };
            const m2 = /^matrix\\(([^)]+)\\)$/.exec(raw);
            if (m2 !== null) {
              const p = m2[1].split(',').map((s) => Number(s.trim()));
              return { raw, a: p[0], d: p[3], b: p[1], c: p[2] };
            }
            const m3 = /^matrix3d\\(([^)]+)\\)$/.exec(raw);
            if (m3 !== null) {
              const p = m3[1].split(',').map((s) => Number(s.trim()));
              // 4x4 列主序：m11=m[0]、m12=m[1]、m21=m[4]、m22=m[5]
              return { raw, a: p[0], d: p[5], b: p[1], c: p[4] };
            }
            return { raw, a: NaN, d: NaN, b: NaN, c: NaN };
          };
          const near = (x, target) => Math.abs(x - target) < 1e-3;
          // 计算样式给的是 0.18s 或 180ms，统一折算成毫秒再比。
          // duration 可能是逗号列表（.inspector 同时过渡 width 与 opacity，
          // 会拿到 "180ms, 180ms"），取第一条即可。
          //
          // 注意 timing 不能共用这个切分：cubic-bezier(0.25, 0.1, 0.25, 1)
          // 本身含逗号，切开就只剩 "cubic-bezier(0.25" 了。当前 CSS 全是
          // ease，但这个坑埋着就会在将来悄悄退化成片段比较。
          const firstValue = (raw) => String(raw).split(',')[0].trim();
          const durationMs = (raw) => {
            const t = firstValue(raw);
            if (t.endsWith('ms')) return Number.parseFloat(t.slice(0, -2));
            if (t.endsWith('s')) return Number.parseFloat(t.slice(0, -1)) * 1000;
            return Number.NaN;
          };

          out.inspToggleFound = toggleEl !== null;
          out.inspToggleSvgFound = toggleSvg !== null;
          // 图标占位若没被 paintIconPlaceholders 填充，这里能看出是空的
          out.inspIconChildCount = toggleEl === null ? -1 : toggleEl.childElementCount;
          out.inspOpenInitial =
            inspectorEl !== null &&
            !inspectorEl.classList.contains('is-collapsed') &&
            toggleEl !== null &&
            !toggleEl.classList.contains('is-collapsed');
          // ⚠️ 以下类名 / aria / 文案类字段**仅作排障留痕**，不参与 E2E 断言：
          // 同样的不变量已由 E14 的假 DOM 用例逐条覆盖，在这里重复断言只会
          // 摊薄信号。保留采集是为了失败时能一眼看出「是哪一步没同步上」。
          out.inspAriaInitial = toggleEl === null ? null : toggleEl.getAttribute('aria-expanded');
          out.inspControlsInitial = toggleEl === null ? null : toggleEl.getAttribute('aria-controls');
          out.inspLabelInitial = toggleEl === null ? null : toggleEl.getAttribute('title');

          if (toggleSvg !== null) {
            const svgStyle = getComputedStyle(toggleSvg);
            out.inspTransitionProperty = svgStyle.transitionProperty;
            out.inspTransitionDuration = svgStyle.transitionDuration;
            out.inspTransitionTiming = svgStyle.transitionTimingFunction;
            out.inspTransitionText =
              String(svgStyle.transitionProperty) + ' / ' +
              String(svgStyle.transitionDuration) + ' / ' +
              String(svgStyle.transitionTimingFunction);
            out.inspTransitionMs = durationMs(svgStyle.transitionDuration);
            out.inspTransitionMentionsTransform = String(svgStyle.transitionProperty)
              .split(',')
              .some((p) => p.trim() === 'transform' || p.trim() === 'all');
          }

          // 与 .inspector 的宽度过渡比对：两处一致才不会「面板到位了箭头还在转」。
          // 这是 CSS 注释里写死的契约，只有在这里才验得到。
          if (inspectorEl !== null && toggleSvg !== null) {
            const inspStyle = getComputedStyle(inspectorEl);
            out.inspPanelDurationMs = durationMs(inspStyle.transitionDuration);
            out.inspPanelTiming = inspStyle.transitionTimingFunction;
            out.inspDurationMatchesPanel =
              Number.isFinite(out.inspTransitionMs) &&
              Number.isFinite(out.inspPanelDurationMs) &&
              Math.abs(out.inspTransitionMs - out.inspPanelDurationMs) < 1;
            // .inspector 同时过渡 width 与 opacity，计算值是 "ease, ease"。
            // timing 要按「顶层逗号」切分：cubic-bezier(a, b, c, d) 里的逗号
            // 属于函数参数，不能被当作列表分隔符。这里用括号深度扫描而不是
            // 正则 —— 正则里的转义写在 TS 模板字面量里极易被吃掉一层。
            const firstTiming = (raw) => {
              const text = String(raw);
              let depth = 0;
              for (let i = 0; i < text.length; i += 1) {
                const ch = text[i];
                if (ch === '(') depth += 1;
                else if (ch === ')') depth -= 1;
                else if (ch === ',' && depth === 0) return text.slice(0, i).trim();
              }
              return text.trim();
            };
            out.inspTimingMatchesPanel =
              firstTiming(out.inspTransitionTiming) === firstTiming(out.inspPanelTiming);
          }

          // 若运行机器本身就开着「减弱动态效果」，V11 的 180ms/ease 断言
          // 会假失败（CSS 那几行本来就把 transition 降级掉了）。这里把系统
          // 偏好一并回传，让 E2E 能分流；V11b 则用 CDP 主动模拟 reduce，
          // 保证两条分支都有覆盖。
          out.inspReducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

          const initialMatrix = toggleSvg === null ? null : readMatrix(toggleSvg);
          out.inspMatrixInitial = initialMatrix;
          out.inspMatrixInitialIdentity =
            initialMatrix !== null &&
            near(initialMatrix.a, 1) &&
            near(initialMatrix.d, 1) &&
            Math.abs(initialMatrix.b) < 1e-3 &&
            Math.abs(initialMatrix.c) < 1e-3;

          if (toggleEl !== null) {
            // 折叠：等过渡结束再看端点
            // ⚠️ 保留原样（不可改条件等待）：这里采样的是 transition **终态**
            // 矩阵。改成「等 transform 变成目标值就返回」会让断言恒真 ——
            // 读到的永远是自己等到的那个值，中途矩阵永远测不出来。0.18s 动效 +
            // 余量 = 260ms 是刻意的采样点。
            toggleEl.click();
            await sleep(260);
            out.inspCollapsed =
              inspectorEl !== null &&
              inspectorEl.classList.contains('is-collapsed') &&
              toggleEl.classList.contains('is-collapsed');
            out.inspAriaCollapsed = toggleEl.getAttribute('aria-expanded');
            out.inspLabelCollapsed = toggleEl.getAttribute('title');
            const collapsedMatrix = toggleSvg === null ? null : readMatrix(toggleSvg);
            out.inspMatrixCollapsed = collapsedMatrix;
            // 180deg 的旋转矩阵：a≈-1、d≈-1、b≈0、c≈0（b/c 的符号随方向，
            // 这里只要求接近 0，避免 180deg 恰好落在正负号边界上误判）
            out.inspMatrixCollapsedIs180 =
              collapsedMatrix !== null &&
              near(collapsedMatrix.a, -1) &&
              near(collapsedMatrix.d, -1) &&
              Math.abs(collapsedMatrix.b) < 1e-3 &&
              Math.abs(collapsedMatrix.c) < 1e-3;

            // 展开：回到未旋转
            // ⚠️ 同折叠段：保留原样，采样 transition 终态，不能改成条件等待。
            toggleEl.click();
            await sleep(260);
            out.inspExpandedBack =
              inspectorEl !== null && !inspectorEl.classList.contains('is-collapsed');
            out.inspToggleExpandedBack = !toggleEl.classList.contains('is-collapsed');
            out.inspAriaExpandedBack = toggleEl.getAttribute('aria-expanded');
            out.inspLabelExpandedBack = toggleEl.getAttribute('title');
            const backMatrix = toggleSvg === null ? null : readMatrix(toggleSvg);
            out.inspMatrixExpanded = backMatrix;
            // 与折叠态口径对齐：反斜切/半路中间矩阵不该被「a≈1、d≈1」放过
            out.inspMatrixExpandedIdentity =
              backMatrix !== null &&
              near(backMatrix.a, 1) &&
              near(backMatrix.d, 1) &&
              Math.abs(backMatrix.b) < 1e-3 &&
              Math.abs(backMatrix.c) < 1e-3;
          }
        } catch (err) {
          out.inspThrown = String(err);
        }

        // 在**详情页展开的状态**下请求截图（V8 的视觉证据）。
        // 由渲染进程自己请求，主进程在 executeJavaScript 结束后拍，避免用 sleep 猜时序。
        //
        // ⚠️ 必须放在删除回归**之前**：下面 V8b 会跑一个完整的已归档闭环
        // （在那个一次性实体上做移入 → 恢复 → 移入 → 彻底清除），
        // 那之后详情页展示的不再是 V8 想留证的这一条。
        out.detailShotRequested = true;
        out.detailForShot = { title: text('ed-title'), kv: text('ed-kv') };

        // ---- V8b：归档 → 恢复 → 再移入 → 彻底清除（真实弹窗，不是替身）----
        //
        // 这段专门盯「点删除后到底看不看得见确认框」，以及「已归档是不是真的
        // 把伙伴从正常列表里拿走了」。早先的探针只查 .modal-mask.is-in 就点按钮，
        // 而 Chromium 对 display:none 元素的脚本 click() 照样派发事件 —— 于是
        // 「只有遮罩、没有主体」的缺陷在 E2E 里全绿，真机上却是点删除毫无反应。
        //
        // 这里改成对人眼标准取证：主体计算样式 + 边界盒尺寸 + 文案。
        // 找到「确认弹窗」的遮罩与主体。
        //
        // ⚠️ 不能用 querySelector('.modal-mask.is-in') 抓第一个 ——
        // #wizard-mask 的 class 同样是 .modal-mask，openWizard() 也会给
        // 它加 is-in。改成遍历所有 .modal-mask.is-in，取真正含 .modal 子元素的那个。
        //
        // 另：向导、编辑弹窗与已归档弹窗的主体现在都嵌套在各自遮罩内部，所以它们
        // **也会**满足「遮罩里有 .modal」。这里额外按 id 排除掉这三个遮罩，让
        // 「确认框」的识别只剩 ui-core.js 动态插入的那一个，避免把编辑弹窗
        // 或已归档弹窗误当确认框去点按钮。
        const UI_MASK_IDS = ['wizard-mask', 'entity-edit-mask', 'entity-trash-mask'];

        // ⚠️ 已归档闭环必须跑在一个**一次性实体**上，不能拿上面那个主冒烟实体开刀。
        //
        // 闭环最后一步是「彻底清除」—— 用它做的话，主实体会在后续 V9（急停/重启）
        // 与 T9/T10（世界视图下拉、面包屑）读之前就消失，那些断言会因为
        // 「没有伙伴可选」而连锁失败，看起来像急停功能坏了。
        // 这里单独建一个只服务于已归档的实体，跑完就彻底删掉。
        const trashEntityName = 'UI冒烟回收站实体';
        const trashMade = await window.wisp.entities.create({
          displayName: trashEntityName,
          persona: { ...persona },
          model: { providerId, modelId: 'ui-smoke-model', params: { temperature: 0.3 } },
        });
        out.trashEntityCreateOk = trashMade.ok === true;
        const trashEntityId = trashMade.ok ? trashMade.value.entityId : null;
        if (trashEntityId !== null) {
          // 必须**先让视图重拉列表**再选中它：entities.create 只写内核，
          // 左栏的 state.entities 仍是上一次 loadEntities() 的结果 ——
          // 直接 select 一个列表里还没有的 id，详情面板会停在旧伙伴上，
          // 后面点「归档伙伴」归档掉的就会是**别人**（真机上就是归档错对象）。
          //
          // 刷新走「点左栏刷新按钮」这条**用户真实路径**：wisp.views 在
          // executeJavaScript 的执行上下文里不可靠（视图注册在 app.js 的
          // 闭包内），而刷新按钮是页面上的真元素，点它等价于用户手动刷新。
          const refreshBtn = byId('entity-refresh');
          if (refreshBtn !== null) refreshBtn.click();
          await waitUi(
            '左栏渲染出已归档用例实体',
            () => text('entity-list').includes(trashEntityName),
            2000,
          );
          // 选中它：优先点列表行里的主按钮（与用户操作同链路）
          let picked = false;
          const rowsNow = [...(byId('entity-list')?.querySelectorAll('li') ?? [])];
          for (const row of rowsNow) {
            if (!row.textContent.includes(trashEntityName)) continue;
            const companion = row.querySelector('.companion');
            if (companion) {
              companion.click();
              picked = true;
            }
            break;
          }
          out.trashRowPicked = picked;
          await waitUi(
            '已归档用例实体详情已加载',
            () => text('ed-title').includes(trashEntityName),
            2000,
          );
        }
        out.trashSelectedTarget =
          trashEntityId !== null && text('ed-title').includes(trashEntityName);
        out.trashEntityId = trashEntityId;
        out.trashDetailTitle = text('ed-title');
        // ⚠️ 创建失败时**不回落到主冒烟实体**（见上方注释里的原因）。
        // 已归档目标缺失就让整组 V8b 立刻收尾：失败由 E2E 侧那条
        // 「已归档用例实体已创建」的红来报告，而不是在这里静默降级。
        const recycleTargetId = trashEntityId;
        if (recycleTargetId === null) {
          out.trashSkippedNoTarget = true;
          return out;
        }

        const findConfirmModal = () => {
          const masks = [...document.querySelectorAll('.modal-mask.is-in')];
          for (const mask of masks) {
            if (UI_MASK_IDS.includes(mask.id)) continue;
            const box = mask.querySelector('.modal');
            if (box) return { mask, box };
          }
          return null;
        };
        const modalProbe = () => {
          const found = findConfirmModal();
          if (found === null) return null;
          const { box } = found;
          const style = window.getComputedStyle(box);
          const rect = box.getBoundingClientRect();
          return {
            box,
            display: style.display,
            w: rect.width,
            h: rect.height,
            text: (box.textContent ?? '').trim(),
            buttons: [...box.querySelectorAll('button')].map((b) => (b.textContent ?? '').trim()),
          };
        };

        // 等弹窗出现并确认它**可见**；不可见时把实测值带回去，便于定位。
        const waitVisibleModal = async () => {
          for (let i = 0; i < 25; i += 1) {
            await sleep(100);
            const probe = modalProbe();
            if (probe === null) continue;
            return {
              shown: true,
              visible: probe.display !== 'none' && probe.w > 0 && probe.h > 0,
              display: probe.display,
              w: probe.w,
              h: probe.h,
              text: probe.text,
              buttons: probe.buttons,
              box: probe.box,
            };
          }
          return { shown: false, visible: false };
        };

        const delBtn = byId('ed-delete');
        out.deleteBtnFound = delBtn !== null;
        out.deleteBtnEnabled = delBtn !== null && delBtn.disabled === false;
        // 按钮文案也是本轮交付物：id 与 disabled 不变而文案回退时，
        // 上面两条依旧绿。取文本交给 E2E 断言。
        out.deleteBtnText = delBtn === null ? null : (delBtn.textContent ?? '').trim();

        // 已归档条目的重新取用：列表会被 renderTrashList() 整块重绘，
        // 因此在 React 式「点了就重绘」的实现里，**旧的 DOM 引用会失效**。
        // 每一步都重新查一遍，避免拿一个已经脱离文档的按钮去 .click()
        // （Chromium 对它照样派发事件，但事件不会冒泡到仍在文档里的父节点 ——
        // 表现就是「点了没反应」，而 e2e 看起来只是某一步没生效）。
        const findTrashBtn = (action) =>
          [
            ...document.querySelectorAll(
              '#entity-trash-list [data-trash-action="' + String(action) + '"]',
            ),
          ].find((n) => (n.getAttribute('data-entity-id') ?? '') === recycleTargetId) ?? null;

        // 等到某个已归档按钮真的出现在文档里再点。
        // restore / mark-deleting 之后列表会整块重绘，重绘是异步的；
        // 立刻取按钮会拿到 null（或上一版已脱离文档的节点），表现为「点了没反应」。
        const waitTrashBtn = async (action) => {
          for (let i = 0; i < 30; i += 1) {
            const btn = findTrashBtn(action);
            if (btn !== null) return btn;
            await sleep(100);
          }
          return null;
        };

        // ① 点删除 → 必须看到**可见**的确认弹窗
        if (delBtn !== null) delBtn.click();
        const first = delBtn === null ? { shown: false, visible: false } : await waitVisibleModal();
        out.deleteModalShown = first.shown === true;
        out.deleteModalVisible = first.visible === true;
        out.deleteModalDisplay = first.display ?? null;
        out.deleteModalSize = first.shown ? [first.w, first.h] : null;
        // 文案不得漏出未渲染的 Markdown 星号；并且这条路径现在是**可逆**的
        // （已归档中能恢复），所以它**不该**再自称「不可逆」。
        // 真正的不可逆动作在下面「彻底清除」的确认框里，那里必须写明。
        out.deleteModalText = first.shown ? first.text : null;
        out.deleteModalNoMarkdown = first.shown ? !String(first.text).includes('**') : null;
        out.deleteModalSaysRecoverable = first.shown
          ? /已归档/.test(String(first.text)) && /恢复/.test(String(first.text))
          : null;
        out.deleteModalFalselyIrreversible = first.shown
          ? String(first.text).includes('删除不可逆')
          : null;

        // ② 取消 → 不删除，且实体仍是原状态
        if (first.shown) {
          const cancelBtn = [...first.box.querySelectorAll('button')]
            .find((b) => (b.textContent ?? '').trim() === '取消');
          out.deleteCancelFound = cancelBtn !== undefined;
          if (cancelBtn) cancelBtn.click();
          // 等「所有确认弹窗都收干净」——这是取消的正向落地。
          await waitUi(
            '取消后确认弹窗全部关闭',
            () => document.querySelector('.modal-mask.is-in') === null,
            400,
          );
        }
        out.maskGoneAfterCancel = document.querySelector('.modal-mask.is-in') === null;
        const afterCancel = await window.wisp.entities.list();
        const selfRow = afterCancel.ok
          ? afterCancel.value.entities.find((e) => e.entityId === recycleTargetId)
          : null;
        out.statusAfterCancel = selfRow ? selfRow.status : null;

        // ③ 再点删除 → 弹窗必须能再次出现（证明 lifecycleBusy 已复位）
        // ⚠️ 负向检查，等满窗口：这一等是给「确认框关掉后遮罩过渡/事件收尾」
        // 留的窗口，随后立刻验证「第二次能再次弹出」。改成条件等待没有可等的
        // 正向条件（要等的正是「没有残留」），保留原样。
        await sleep(200);
        delBtn.click();
        const second = await waitVisibleModal();
        out.deleteModalReshown = second.shown === true;
        out.deleteModalRevisible = second.visible === true;

        // ④ 确认 → 该伙伴从正常列表 / 选择器移出，进入已归档
        if (second.shown) {
          const okBtn = [...second.box.querySelectorAll('button')]
            .find((b) => (b.textContent ?? '').trim() === '确认归档');
          out.deleteConfirmFound = okBtn !== undefined;
          if (okBtn) okBtn.click();
          // 原来是 sleep(1200) 盲等删除落盘。判据取「实体列表里该条状态已变
          // deleting」这一真实落地（而不是只看遮罩消失——遮罩消失得比内核往返早得多）。
          await waitUi(
            '确认归档后实体进入 deleting',
            async () => {
              if (document.querySelector('.modal-mask.is-in') !== null) return false;
              const listed = await window.wisp.entities.list();
              if (listed.ok !== true) return false;
              const row = (listed.value.entities ?? []).find((e) => e.entityId === recycleTargetId);
              return row !== undefined && row.status === 'deleting';
            },
            1200,
          );
        }
        out.maskGoneAfterConfirm = document.querySelector('.modal-mask.is-in') === null;
        const afterDelete = await window.wisp.entities.list();
        const deletedRow = afterDelete.ok
          ? afterDelete.value.entities.find((e) => e.entityId === recycleTargetId)
          : null;
        out.statusAfterDelete = deletedRow ? deletedRow.status : null;

        // ⑤ 列表分离取证：左栏、隐藏选择器、世界视图下拉都不得再包含它；
        //    已归档入口计数必须 +1。
        out.listAfterTrash = [...document.querySelectorAll('#entity-list .companion')].map((n) =>
          String(n.getAttribute('data-entity') ?? ''),
        );
        out.entityIdStillInList = out.listAfterTrash.includes(recycleTargetId);
        out.trashCountAfterTrash = text('entity-trash-count');
        out.trashBadgeHidden = byId('entity-trash-count')?.classList.contains('is-hidden') === true;
        const pickerAfterTrash = byId('chat-entity');
        out.inPickerAfterTrash =
          pickerAfterTrash === null
            ? null
            : [...pickerAfterTrash.options].some((o) => o.value === recycleTargetId);
        const playPickerAfterTrash = byId('play-entity');
        out.inPlayPickerAfterTrash =
          playPickerAfterTrash === null
            ? null
            : [...playPickerAfterTrash.options].some((o) => o.value === recycleTargetId);

        // ⑥ 打开已归档弹窗：必须真实可见，且列出该伙伴
        const openTrashBtn = byId('entity-trash-open');
        out.trashEntryFound = openTrashBtn !== null;
        // 入口文案也是本轮交付物 —— 只查 id 存在等于什么都没验：
        // 文案被改回「回收站」时 id 照样在，E2E 会全绿。
        out.trashEntryText =
          openTrashBtn === null ? null : (openTrashBtn.textContent ?? '').trim();
        if (openTrashBtn !== null) openTrashBtn.click();
        const trashProbe = async () => {
          const modal = byId('entity-trash-modal');
          if (modal === null) return null;
          const style = window.getComputedStyle(modal);
          const rect = modal.getBoundingClientRect();
          return {
            isIn: modal.classList.contains('is-in'),
            ariaHidden: modal.getAttribute('aria-hidden'),
            display: style.display,
            w: rect.width,
            h: rect.height,
            // 弹窗标题同属本轮交付物（「回收站」→「已归档」）。
            title: (modal.querySelector('.modal-title')?.textContent ?? '').trim(),
            rows: [...document.querySelectorAll('#entity-trash-list .trash-item')].map((n) =>
              (n.textContent ?? '').trim(),
            ),
          };
        };
        const waitTrashOpen = async () => {
          for (let i = 0; i < 25; i += 1) {
            await sleep(100);
            const probe = await trashProbe();
            if (probe === null) continue;
            if (probe.isIn) return probe;
          }
          return await trashProbe();
        };
        const trashOpened = await waitTrashOpen();
        out.trashModalShown = trashOpened?.isIn === true;
        out.trashModalAriaHidden = trashOpened?.ariaHidden ?? null;
        out.trashModalDisplay = trashOpened?.display ?? null;
        out.trashModalVisible =
          trashOpened !== null &&
          trashOpened.display !== 'none' &&
          trashOpened.w > 0 &&
          trashOpened.h > 0;
        out.trashModalSize = trashOpened === null ? null : [trashOpened.w, trashOpened.h];
        out.trashModalTitle = trashOpened?.title ?? null;
        out.trashRowsCount = trashOpened?.rows.length ?? null;
        out.trashRowMentionsEntity =
          trashOpened === null ? null : trashOpened.rows.some((t) => t.length > 0);
        // 已归档条目里不得出现 40+ 连续串（U1 红线）：指纹必须折叠
        out.trashRowsHaveLongRun =
          trashOpened === null
            ? null
            : trashOpened.rows.some((t) => /[A-Za-z0-9_-]{40,}/.test(t));

        // ⑦ 点「恢复」：伙伴回到正常列表、已归档计数归零
        const restoreBtn = await waitTrashBtn('restore');
        out.trashRestoreBtnFound = restoreBtn !== null;
        if (restoreBtn !== null) restoreBtn.click();
        await waitUi(
          '恢复后该伙伴回到正常列表',
          async () => {
            const listed = await window.wisp.entities.list();
            if (listed.ok !== true) return false;
            const row = (listed.value.entities ?? []).find((e) => e.entityId === recycleTargetId);
            if (row === undefined || row.status !== 'active') return false;
            return [...document.querySelectorAll('#entity-list .companion')].some(
              (n) => String(n.getAttribute('data-entity') ?? '') === recycleTargetId,
            );
          },
          1500,
        );
        const afterRestore = await window.wisp.entities.list();
        const restoredRow = afterRestore.ok
          ? afterRestore.value.entities.find((e) => e.entityId === recycleTargetId)
          : null;
        out.statusAfterRestore = restoredRow ? restoredRow.status : null;
        out.restoredBackInList = [...document.querySelectorAll('#entity-list .companion')].some(
          (n) => String(n.getAttribute('data-entity') ?? '') === recycleTargetId,
        );
        out.trashCountAfterRestore = text('entity-trash-count');

        // ⑧ 恢复后可以正常查详情（证明恢复的是**可用**实体，不只是状态字段）
        const detailAfterRestore = await window.wisp.entities.inspect(recycleTargetId);
        out.inspectAfterRestoreOk = detailAfterRestore.ok === true;
        out.inspectAfterRestoreStatus = detailAfterRestore.ok
          ? detailAfterRestore.value.entity.status
          : null;

        // ⑨ 再归档 → 点「彻底清除」但取消 → 仍留在已归档
        // 恢复后该伙伴回到正常列表，必须先重新选中它才能再点「归档伙伴」。
        const refreshBtn2 = byId('entity-refresh');
        if (refreshBtn2 !== null) refreshBtn2.click();
        await waitUi(
          '左栏重新出现该伙伴（恢复后再次归档的前置）',
          () => {
            const rows = [...(byId('entity-list')?.querySelectorAll('li') ?? [])];
            return rows.some((r) => r.textContent.includes(trashEntityName));
          },
          2000,
        );
        {
          const rowsNow = [...(byId('entity-list')?.querySelectorAll('li') ?? [])];
          for (const row of rowsNow) {
            if (!row.textContent.includes(trashEntityName)) continue;
            const companion = row.querySelector('.companion');
            if (companion) companion.click();
            break;
          }
        }
        await waitUi(
          '再次选中该伙伴详情',
          () => text('ed-title').includes(trashEntityName),
          2000,
        );
        delBtn.click();
        const third = await waitVisibleModal();
        out.trashAgainModalShown = third.shown === true;
        if (third.shown) {
          const okBtn = [...third.box.querySelectorAll('button')]
            .find((b) => (b.textContent ?? '').trim() === '确认归档');
          if (okBtn) okBtn.click();
          // 判据只看「内核侧该实体已回到 deleting」。
          //
          // 早先还要求「确认框已全部关闭」，但已归档弹窗本身也是 .modal-mask.is-in
          // （它在整个流程里一直开着），那条子条件永远不成立 —— 所以这里只等
          // 状态落地，弹窗关闭与否由下面单独断言。
          await waitUi(
            '再次归档',
            async () => {
              const listed = await window.wisp.entities.list();
              if (listed.ok !== true) return false;
              const row = (listed.value.entities ?? []).find(
                (e) => e.entityId === recycleTargetId,
              );
              return row !== undefined && row.status === 'deleting';
            },
            1500,
          );
        }
        // 重新打开已归档弹窗（上一步恢复后它仍开着，列表已刷新）
        const probeAfterReTrash = await trashProbe();
        out.trashModalStillOpen = probeAfterReTrash?.isIn === true;

        const purgeBtn0 = await waitTrashBtn('purge');
        out.trashPurgeBtnFound = purgeBtn0 !== null;
        out.trashRowsBeforePurge = (await trashProbe())?.rows.length ?? null;
        out.trashHtmlBeforePurge = String(
          document.getElementById('entity-trash-list')?.innerHTML ?? '',
        ).slice(0, 600);
        if (purgeBtn0 !== null) purgeBtn0.click();
        const purgeConfirm = await waitVisibleModal();
        out.purgeModalShown = purgeConfirm.shown === true;
        out.purgeModalVisible = purgeConfirm.visible === true;
        out.purgeModalSize = purgeConfirm.shown ? [purgeConfirm.w, purgeConfirm.h] : null;
        // 彻底清除才是真正不可逆的动作：文案必须写明，且不得漏 Markdown 星号
        out.purgeModalText = purgeConfirm.shown ? purgeConfirm.text : null;
        out.purgeModalSaysIrreversible = purgeConfirm.shown
          ? String(purgeConfirm.text).includes('不可逆')
          : null;
        out.purgeModalNoMarkdown = purgeConfirm.shown
          ? !String(purgeConfirm.text).includes('**')
          : null;
        // 取消 → 不删除，条目仍在已归档中
        if (purgeConfirm.shown) {
          const cancelBtn = [...purgeConfirm.box.querySelectorAll('button')]
            .find((b) => (b.textContent ?? '').trim() === '取消');
          out.purgeCancelFound = cancelBtn !== undefined;
          if (cancelBtn) cancelBtn.click();
          // 判据必须排除已归档弹窗自身：它全程开着（也是 .modal-mask.is-in），
          // 早先写成「存在任一 .modal-mask.is-in」会恒为真 —— 那是伪等待，
          // 记录进 uiWaits 只会掩盖「确认框其实没关」的时序问题。
          await waitUi(
            '取消彻底清除后确认框关闭',
            () => {
              const masks = [...document.querySelectorAll('.modal-mask.is-in')];
              return masks.every((m) => UI_MASK_IDS.includes(m.id));
            },
            800,
          );
        }
        await sleep(200);
        const probeAfterPurgeCancel = await trashProbe();
        out.trashStillOpenAfterPurgeCancel = probeAfterPurgeCancel?.isIn === true;
        out.trashRowsAfterPurgeCancel = probeAfterPurgeCancel?.rows.length ?? 0;
        const listAfterPurgeCancel = await window.wisp.entities.list();
        const rowAfterPurgeCancel = listAfterPurgeCancel.ok
          ? listAfterPurgeCancel.value.entities.find((e) => e.entityId === recycleTargetId)
          : null;
        out.statusAfterPurgeCancel = rowAfterPurgeCancel ? rowAfterPurgeCancel.status : null;

        // ⑩ 嵌套 confirm 按 Escape：不得把底层已归档弹窗一起关掉
        const purgeBtn1 = await waitTrashBtn('purge');
        if (purgeBtn1 !== null) purgeBtn1.click();
        const nestedConfirm = await waitVisibleModal();
        out.nestedConfirmShown = nestedConfirm.shown === true;
        if (nestedConfirm.shown) {
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
          await sleep(150);
        }
        out.trashSurvivedNestedEscape = (await trashProbe())?.isIn === true;
        out.nestedConfirmClosedAfterEscape =
          document.querySelector('.modal-mask.is-in') === null ||
          [...document.querySelectorAll('.modal-mask.is-in')].every(
            (m) => m.id === 'entity-trash-mask',
          );

        // ⑪ 再点彻底清除并确认 → 从已归档、entity.list 与磁盘彻底移除
        const purgeBtn2 = await waitTrashBtn('purge');
        if (purgeBtn2 !== null) purgeBtn2.click();
        const finalConfirm = await waitVisibleModal();
        out.finalConfirmShown = finalConfirm.shown === true;
        if (finalConfirm.shown) {
          const okBtn = [...finalConfirm.box.querySelectorAll('button')]
            .find((b) => (b.textContent ?? '').trim() === '彻底清除');
          out.purgeConfirmFound = okBtn !== undefined;
          if (okBtn) okBtn.click();
        }
        await waitUi(
          '彻底清除后实体从 entity.list 消失',
          async () => {
            const listed = await window.wisp.entities.list();
            if (listed.ok !== true) return false;
            return (listed.value.entities ?? []).every((e) => e.entityId !== recycleTargetId);
          },
          2000,
        );
        const afterPurge = await window.wisp.entities.list();
        out.purgedStillListed = afterPurge.ok
          ? (afterPurge.value.entities ?? []).some((e) => e.entityId === recycleTargetId)
          : null;
        out.orphanIdsAfterPurge = afterPurge.ok
          ? (afterPurge.value.orphanIds ?? []).includes(recycleTargetId)
          : null;
        const probeAfterPurge = await trashProbe();
        out.trashRowsAfterPurge = probeAfterPurge?.rows.length ?? null;
        out.trashEmptyHint =
          probeAfterPurge === null
            ? null
            : String(document.getElementById('entity-trash-list')?.textContent ?? '').includes(
                '暂无已归档伙伴',
              );
        out.trashCountAfterPurge = text('entity-trash-count');

        // 收尾：关掉已归档弹窗，避免它留在 is-in 状态干扰后续探针
        // （V9/V10 的「确认框」识别都靠遍历 .modal-mask.is-in）。
        const closeTrashBtn = byId('entity-trash-close');
        if (closeTrashBtn !== null) closeTrashBtn.click();
        await waitUi(
          '已归档弹窗已关闭（不污染后续探针）',
          () => byId('entity-trash-modal')?.classList.contains('is-in') !== true,
          800,
        );
        out.trashClosedAtEnd = byId('entity-trash-modal')?.classList.contains('is-in') !== true;
        return out;
      })()`,
      true,
    )
    .catch((err: unknown) => ({ thrown: String(err) }));

  // 详情页快照（V8 证据）：此时页面停在实体详情上
  const detailShotPath = process.env['WISP_SMOKE_SHOT2'];
  if (detailShotPath !== undefined && detailShotPath !== '') {
    try {
      // ⚠️ 这里是「截图前等布局稳定」，不是条件等待：先等两帧 rAF 确保渲染
      // 管线吐出最新一帧，再保留原来的 500ms 固定稳定窗（detail 面板刚切完
      // 选中、可能还有一次列表重绘在路上）。改成「条件成立立即截」会拍到旧帧。
      await awaitStableFrame(window);
      await new Promise((resolve) => setTimeout(resolve, 500));
      const png = await captureWindowPng(window);
      await writeFile(detailShotPath, png);
      console.log(`WISP_SMOKE_SHOT2_OK ${detailShotPath} bytes=${String(png.length)}`);
    } catch (err: unknown) {
      console.log(`WISP_SMOKE_SHOT2_FAIL ${String(err)}`);
    }
  }

  // ---- 游玩页探测（T9）----
  //
  // 走真实 DOM：点页签 → 等加载 → 读回渲染结果。
  // 不用 sleep 猜时序，靠页面里的 tabLoaders 完成后 DOM 才有内容。
  const playProbe = await window.webContents
    .executeJavaScript(
      `(async () => {
        const out = {};
        ${SMOKE_WAIT_SRC}
        const waitUi = makeWaitUi(out);
        const byId = (id) => document.getElementById(id);

        // 切到「游玩」页
        const tab = document.querySelector('.tab[data-tab="play"]');
        out.tabFound = tab !== null;
        if (tab !== null) {
          tab.click();
          // 等面板激活 + 各区块数据落到 DOM。
          // 原来这里是「轮询 panel-play 的 is-active（上限 6s）后再盲等 1200ms」。
          // 现在把第二个 1200ms 换成对**渲染结果**的等待：插件列表与状态列表
          // 都各由一次 IPC 往返（loadPlugins / loadStatus）驱动，两条都画出
          // 'li'（有数据是条目、没数据是 is-empty 占位）才算落地。
          // 1200ms 仍作为超时上限，语义不变。
          await waitUi(
            '游玩页签激活',
            () => byId('panel-play')?.classList.contains('is-active') === true,
            6000,
            100,
          );
          await waitUi(
            '游玩页三块数据都渲染出列表项',
            () =>
              (byId('play-plugins')?.querySelectorAll('li').length ?? 0) > 0 &&
              (byId('play-status')?.querySelectorAll('li').length ?? 0) > 0,
            1200,
          );
        }

        const panel = byId('panel-play');
        out.panelActive = panel !== null && panel.classList.contains('is-active');
        out.panelText = panel === null ? '' : panel.innerText.slice(0, 1200);

        // 三块区域是否都在
        out.hasPluginsList = byId('play-plugins') !== null;
        out.hasPresenceForm = byId('play-presence-fields') !== null;
        out.hasStatusList = byId('play-status') !== null;
        out.hasLeaveButton = byId('play-leave') !== null;

        // 插件下拉里有没有选项（说明 plugins() 真的回了数据）
        const pick = byId('play-presence-plugin');
        out.pluginOptionCount = pick === null ? -1 : pick.options.length;
        out.pluginOptions = pick === null
          ? []
          : Array.from(pick.options).map((o) => o.textContent);

        // 地址字段有没有按 schema 渲染出来
        const fields = byId('play-presence-fields');
        out.addressFieldNames =
          fields === null
            ? []
            : Array.from(fields.querySelectorAll('[data-field-name]')).map(
                (n) => n.dataset.fieldName,
              );

        // 实体下拉
        const epick = byId('play-entity');
        out.entityOptionCount = epick === null ? -1 : epick.options.length;

        // 页面是否说了「默认用实体自己的名字」
        out.mentionsDefaultName =
          out.panelText.includes('默认') &&
          (out.panelText.includes('自己的名字') || out.panelText.includes('实体名'));

        return out;
      })()`,
      true,
    )
    .catch((err: unknown) => ({ thrown: String(err) }));

  // 第二段：切状态页做急停 + 重启（这样截图能分别停在详情页与状态页）
  const phase2 = await runUiSmokePhase2().catch((err: unknown) => ({ thrown: String(err) }));
  // 第三段：一体化顶栏探针 + V11b 减弱动态效果（prefers-reduced-motion: reduce）探针。
  // 两个探针都会在结束时切回 `runtime` 状态页，保障主截图定位契约不被破坏。
  const reducedMotion = await probeReducedMotion(window).catch((err: unknown) => ({
    thrown: String(err),
  }));
  const titlebar = await runTitlebarProbe().catch((err: unknown) => ({ thrown: String(err) }));

  const merged = {
    ...(result as Record<string, unknown>),
    ...phase2,
    play: playProbe,
    reducedMotion,
    titlebar,
  };

  console.log(`WISP_SMOKE_UI ${JSON.stringify(merged)}`);
  await new Promise((resolve) => setTimeout(resolve, 800));
}

/**
 * 一体化顶栏探针（独立成节，与 `#inspector-toggle` 相邻面无关）。
 *
 * 验四件事：
 *   1. **原生菜单栏确实没了** —— 由主进程断言（`Menu.getApplicationMenu()`），
 *      不能信渲染层自报；
 *   2. `#titlebar` 真实可见且贴顶（`rect.top === 0`），高度≈36；
 *   3. `#rail` 从顶栏下沿开始（不重叠，内容不被压住）；
 *   4. 面包屑与内核胶囊在真实 Chromium DOM 里跟着状态走。
 *
 * 窗口尺寸/最小值在 `main.ts` 构造选项里，这里一并断言（主进程侧）。
 */
async function runTitlebarProbe(): Promise<Record<string, unknown>> {
  const window = mainWindow;
  if (window === null) return { thrown: 'mainWindow 为 null' };

  const isMac = process.platform === 'darwin';
  const [width, height] = window.getSize();
  const [minWidth, minHeight] = window.getMinimumSize();

  const dom = await window.webContents
    .executeJavaScript(
      `(async () => {
        const out = {};
        ${SMOKE_WAIT_SRC}
        const waitUi = makeWaitUi(out);
        const byId = (id) => document.getElementById(id);
        const text = (id) => (byId(id)?.textContent ?? '').trim();
        const rectOf = (node) => {
          if (!node) return null;
          const r = node.getBoundingClientRect();
          return { top: r.top, left: r.left, width: r.width, height: r.height };
        };
        try {
          const bar = byId('titlebar');
          out.found = bar !== null;
          out.rect = rectOf(bar);
          const style = bar === null ? null : window.getComputedStyle(bar);
          out.position = style === null ? null : style.position;
          out.appRegion = style === null ? null : (style.webkitAppRegion || style['-webkit-app-region'] || '');
          out.railRect = rectOf(byId('rail'));
          out.stageRect = rectOf(byId('stage'));
          out.innerWidth = window.innerWidth;

          // ---- 面包屑：先验「陪伴 · 伙伴名」，再验视图名 ----
          // 切回陪伴并真的点列表里的「查看详情」选中伙伴，才能验到
          // 「陪伴 · 伙伴显示名」这条最容易被写错、也最容易被「只看视图名」
          // 的断言漏掉的分支。
          //
          // 注意：本段整体是 executeJavaScript 的模板字符串，注释里**不能**
          // 出现反引号或美元符加大括号 —— 会被当成插值，直接 SyntaxError。
          byId('tabs').querySelector('[data-tab="companions"]').click();
          // 原来 sleep(700)：切回陪伴 + 等列表就绪。等列表里出现目标行即可。
          await waitUi(
            '陪伴列表出现待选伙伴（UI冒烟改名）',
            () => text('entity-list').includes('UI冒烟改名'),
            700,
          );
          const rows = [...byId('entity-list').querySelectorAll('li')];
          for (const row of rows) {
            if (!row.textContent.includes('UI冒烟改名')) continue;
            const detailBtn = [...row.querySelectorAll('button')].find(
              (b) => b.textContent === '查看详情',
            );
            if (detailBtn) { detailBtn.click(); out.selectedRow = true; break; }
          }
          // 原来 sleep(700)：等面包屑按新选中刷新。等它真的变成「陪伴 · 伙伴名」。
          await waitUi(
            '面包屑更新为「陪伴 · UI冒烟改名」',
            () => (byId('titlebar-crumb')?.textContent ?? '').trim() === '陪伴 · UI冒烟改名',
            700,
          );
          out.crumbAfterSelect = (byId('titlebar-crumb')?.textContent ?? '').trim();

          // ---- 内核胶囊点击：先离开 runtime，才能验到「点击真的换视图」----
          // 在 runtime 上点「切到 runtime」是恒真断言：点击前后 panel-runtime
          // 都是 active，监听被删也照样通过。
          byId('tabs').querySelector('[data-tab="companions"]').click();
          // 等「真的离开了 runtime」——这是下面「点前不在控制台」断言的前提条件。
          await waitUi(
            '切到陪伴后控制台视图失活',
            () => byId('panel-runtime')?.classList.contains('is-active') === false,
            400,
          );
          out.viewBeforeKernelClick = byId('panel-runtime')?.classList.contains('is-active') === true;
          const pill = byId('titlebar-kernel-pill');
          out.kernelText = (byId('titlebar-kernel-text')?.textContent ?? '').trim();
          out.kernelHasBad = pill !== null && pill.classList.contains('is-bad');
          pill.click();
          // 等「点完确实切到控制台」落地。
          await waitUi(
            '点内核胶囊后控制台视图激活',
            () => byId('panel-runtime')?.classList.contains('is-active') === true,
            600,
          );
          out.viewAfterKernelClick = byId('panel-runtime')?.classList.contains('is-active') === true;

          // ---- 面包屑视图名（在胶囊点击切到 runtime 之后读）----
          out.crumbAfterRuntime = (byId('titlebar-crumb')?.textContent ?? '').trim();

          // ---- 在玩胶囊：无在玩伙伴时应完全隐藏（display:none）----
          const playPill = byId('titlebar-play-pill');
          out.playPillHidden = playPill !== null &&
            window.getComputedStyle(playPill).display === 'none';
          // 顶栏右侧必须给原生三键（— □ ×）留出安全区。
          //
          // 不能量顶栏自己的右边界：它是 inset 0 0 auto 0，一定铺满视口，
          // 量出来恒为 0。真正该量的是内容容器 .titlebar-right 的右边界到
          // 视口右边的距离，也就是 padding-right 实际留出的空白。
          const leftBox = document.querySelector('.titlebar-left');
          out.leftSafeGap = leftBox === null
            ? -1
            : Math.round(leftBox.getBoundingClientRect().left);
          const rightBox = document.querySelector('.titlebar-right');
          out.rightSafeGap = rightBox === null
            ? -1
            : Math.round(window.innerWidth - rightBox.getBoundingClientRect().right);
          const barStyle = bar === null ? null : window.getComputedStyle(bar);
          out.titlebarPaddingRight = barStyle === null ? null : barStyle.paddingRight;
        } catch (err) {
          out.thrown = String(err);
        }
        return out;
      })()`,
      true,
    )
    .catch((err: unknown) => ({ thrown: String(err) }));

  return {
    ...(dom as Record<string, unknown>),
    // ---- 主进程侧断言 ----
    isMac,
    menuIsNull: Menu.getApplicationMenu() === null,
    windowSize: [width, height],
    windowMinSize: [minWidth, minHeight],
    // macOS 保留系统 role 菜单（Cmd+C/V/Q），不参与「菜单为空」断言
    menuAssertionApplies: !isMac,
  };
}

/**
 * V11b 探针：模拟系统「减弱动态效果」，确认 `#inspector-toggle svg` 的
 * transition 被真正降级。
 *
 * 走 CDP 而不是改注册表/系统设置：只影响本窗口，退出即还原，且不依赖
 * 运行机器的个性化配置（CI 与开发机都能稳定复现同一结果）。
 *
 * 探测完必须把媒体特性还原 —— 后面还有截图与其它断言，不能让一个探针
 * 把窗口留在被模拟的状态里。
 */
async function probeReducedMotion(
  window: BrowserWindow,
): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  const dbg = window.webContents.debugger;
  let attached = false;
  try {
    dbg.attach('1.3');
    attached = true;
  } catch (err) {
    // 已经挂上调试器时 attach 会抛，直接复用即可
    out['attachNote'] = String(err);
  }

  try {
    await dbg.sendCommand('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
    });

    const reduced = (await window.webContents.executeJavaScript(
      `(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const byId = (id) => document.getElementById(id);
        const out = {};

        // 必须在「陪伴」视图激活时读：phase2 已经切到运行状态页，
        // 陪伴面板此时是 display:none —— 未渲染元素的 transform 计算值
        // 会退化成 none，读出来的矩阵毫无意义（实测踩过）。
        const tab = document.querySelector('[data-tab="companions"]');
        const panel = byId('panel-companions');
        out.companionsWasInactive =
          panel === null || !panel.classList.contains('is-active');
        // ⚠️ 保留原样（不可改条件等待）：这一等的不是「面板激活」这一个状态。
        // 切进「陪伴」会触发 onEnter → refreshDesktopState / loadEntities 等异步
        // 重绘，而下面立刻要读的是 #inspector-toggle svg 的计算样式、并且随后
        // 由本探针亲手点两次折叠来采样矩阵。若在重绘落定前返回，探针的点击
        // 会被随后的 render 冲掉，V11b 的时序断言就不再是「降级后一帧到底」，
        // 而变成「和一次未知的异步重绘赛跑」。500ms 是给这一串重绘的稳定窗口。
        if (tab !== null) {
          tab.click();
          await sleep(500);
        }
        out.companionsActive =
          byId('panel-companions') !== null &&
          byId('panel-companions').classList.contains('is-active');

        const toggle = byId('inspector-toggle');
        const svg = toggle === null ? null : toggle.querySelector('svg');
        out.reducedMatches = matchMedia('(prefers-reduced-motion: reduce)').matches;
        if (svg === null) {
          out.svgFound = false;
          return out;
        }
        out.svgFound = true;
        const style = getComputedStyle(svg);
        out.transitionProperty = style.transitionProperty;
        out.transitionDuration = style.transitionDuration;
        out.transitionText = String(style.transitionProperty) + ' / ' + String(style.transitionDuration);
        // 降级后应当是 none（或 0s），也就是「没有持续动画」
        out.durationIsZero =
          String(style.transitionDuration) === '0s' ||
          String(style.transitionDuration) === '0ms';
        out.propertyIsNoneOrTransform =
          String(style.transitionProperty) === 'none' ||
          String(style.transitionProperty) === 'transform';

        // 摆到展开态再点一次折叠：降级后应当下一帧就到底，无需等 180ms
        // ⚠️ 保留原样：这是「先摆到展开态」的稳定窗，等它彻底稳住再采样。
        if (toggle.classList.contains('is-collapsed')) {
          toggle.click();
          await sleep(60);
        }
        toggle.click();
        // ⚠️ 保留原样（**整段 V11b 的核心采样点**，绝不能改成条件等待）：
        // 这一等量的是「降级后**一帧多一点**就应当到达 180°，而不是走完 180ms
        // 过渡」。改成「等 transform 变成目标矩阵」会让断言恒真 —— 有动画的
        // 情况下它总会在某个时刻变成目标值，'reached180Immediately' 就再也
        // 测不出「没有降级」这件事。32ms 是刻意的采样时刻。
        await sleep(32);
        const raw = getComputedStyle(svg).transform;
        out.transformAfterTick = raw;
        out.collapsedAfterTick = toggle.classList.contains('is-collapsed');
        const m = /^matrix\\(([^)]+)\\)$/.exec(raw);
        if (m !== null) {
          const p = m[1].split(',').map((s) => Number(s.trim()));
          out.reached180Immediately =
            Math.abs(p[0] + 1) < 1e-3 && Math.abs(p[3] + 1) < 1e-3;
        } else {
          // matrix3d 也接受
          const m3 = /^matrix3d\\(([^)]+)\\)$/.exec(raw);
          if (m3 !== null) {
            const p = m3[1].split(',').map((s) => Number(s.trim()));
            out.reached180Immediately =
              Math.abs(p[0] + 1) < 1e-3 && Math.abs(p[5] + 1) < 1e-3;
          } else {
            out.reached180Immediately = false;
          }
        }
        // 还原成展开态，别把窗口留在折叠上
        // ⚠️ 保留原样：还原后同样给一帧多一点，确保后续截图拿到的是展开态。
        toggle.click();
        await sleep(32);
        return out;
      })()`,
      true,
    )) as Record<string, unknown>;
    Object.assign(out, reduced);
  } finally {
    // 无论探针成功与否都要还原媒体特性，避免污染后续截图与断言
    try {
      await dbg.sendCommand('Emulation.setEmulatedMedia', { features: [] });
    } catch {
      /* 还原失败不改变探针结论 */
    }
    if (attached) {
      try {
        dbg.detach();
      } catch {
        /* 已分离 */
      }
    }
    // 探针为了读计算样式把视图切回了「陪伴」，而调用方约定截图停在
    // 状态页（runUiSmoke 里 phase2 之后才拍主截图）。这里切回去，
    // 否则人工看截图时会发现证据与注释不符。
    try {
      await window.webContents.executeJavaScript(
        `(async () => {
          const tab = document.querySelector('[data-tab="runtime"]');
          if (tab !== null) tab.click();
          // ⚠️ 至少等一帧（且强制 rAF 读回一次布局）再返回，避免主进程紧接着
          // 截图时拿到「切换前的上一帧」。这里不改条件等待 —— 截图前要求的是
          // 「渲染管线已经吐出切换后的一帧」，条件成立即截会截到旧帧。
          await new Promise((resolve) => requestAnimationFrame(() => resolve(true)));
          void document.body.offsetHeight;
          await new Promise((resolve) => requestAnimationFrame(() => resolve(true)));
          return true;
        })()`,
        true,
      );
      await new Promise((resolve) => setTimeout(resolve, 400));
    } catch {
      /* 视图还原失败不改变探针结论 */
    }
  }
  return out;
}
/**
 * V2/V3 探测（仅 WISP_SMOKE_V23=1）：**真的填表单、真的点按钮**。
 *
 * 之前 V2/V3 只有内核侧证据（`provider.create` 直接被调），没人点过界面。
 * 这一段的目的是把 `provider-form` 这条真实用户路径走一遍：
 *   ① 点「新增」→ 表单出现
 *   ② 填名称 / 基址 / 密钥 / 勾选「未加密存储」→ 点保存
 *   ③ 列表里出现该提供商，且密钥显示为掩码（不是明文）
 *   ④ 基址填错时点「拉取模型」→ 错误文案可读，且给出「可手填模型」的降级指引
 *   ⑤ 密钥框在提交后被清空，且不会自动填回
 *
 * 全部走 DOM：`dispatchEvent` 触发 `input`/`change`/`submit`，
 * 而不是直接调 `window.wisp.providers.create` —— 后者只证明内核通，不证明界面能配。
 */
async function runV23ProviderFormProbe(): Promise<void> {
  const window = mainWindow;
  if (window === null) return;

  const result = await window.webContents
    .executeJavaScript(
      `(async () => {
        const out = {};
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const byId = (id) => document.getElementById(id);
        const text = (id) => (byId(id)?.textContent ?? '').trim();

        // 让表单受控字段的赋值能被框架之外的原生监听器看到
        const setValue = (id, value) => {
          const el = byId(id);
          if (!el) return false;
          el.value = value;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          return true;
        };

        // ---- ① 切到提供商页，点「新增」----
        byId('tabs').querySelector('[data-tab="providers"]').click();
        await sleep(300);
        byId('provider-new').click();
        await sleep(200);
        out.formVisible = !byId('provider-form').classList.contains('is-hidden');
        out.formTitleIsNew = text('provider-form-title').includes('新增');

        // ---- ①b 预设：选中一家，基址与名称必须自动填好 ----
        // 这是用户明确要的「几大供应商直接把基址填好」。
        // 必须真的触发 change 事件，而不是读 option.dataset ——
        // 那样即使监听器写错了也能过。
        const presetSelect = byId('pf-preset');
        out.presetOptionCount = presetSelect.options.length;
        let deepseekValue = '';
        for (const opt of presetSelect.options) {
          if ((opt.textContent ?? '').includes('DeepSeek')) {
            deepseekValue = opt.value;
            break;
          }
        }
        out.deepseekFound = deepseekValue !== '';
        out.selectedPreset = deepseekValue;

        if (deepseekValue !== '') {
          presetSelect.value = deepseekValue;
          presetSelect.dispatchEvent(new Event('change', { bubbles: true }));
          await sleep(250);
          out.filledBaseUrl = byId('pf-base-url').value;
          out.filledName = byId('pf-name').value;
          // 官方写法是 https://api.deepseek.com（不带 /v1）
          out.baseUrlAutoFilled = out.filledBaseUrl === 'https://api.deepseek.com';
          out.nameAutoFilled = out.filledName.trim() !== '';
          out.presetMessageShown = text('provider-message').includes('基址');
          // 选 OpenAI 协议的变体时，协议下拉必须停在 openai-compatible
          out.protocolAfterPreset = byId('pf-protocol').value;
        }

        // 换成另一家，基址必须跟着换（证明不是只能填一次）
        let kimiValue = '';
        for (const opt of presetSelect.options) {
          if ((opt.textContent ?? '').includes('Kimi')) {
            kimiValue = opt.value;
            break;
          }
        }
        if (kimiValue !== '') {
          presetSelect.value = kimiValue;
          presetSelect.dispatchEvent(new Event('change', { bubbles: true }));
          await sleep(250);
          out.switchedBaseUrl = byId('pf-base-url').value;
          out.switchWorks = out.switchedBaseUrl !== 'https://api.deepseek.com';
          out.protocolAfterKimi = byId('pf-protocol').value;
        }

        // 选 Anthropic 变体时，协议下拉要跟着切到 anthropic-messages。
        // 注意：不能只按 textContent 找 "Claude" —— OpenRouter 的说明里也有
        // 「含 Claude / Gemini」，会先命中。必须按 option.value 的家族前缀匹配。
        let claudeValue = '';
        for (const opt of presetSelect.options) {
          if (opt.value.startsWith('anthropic|')) {
            claudeValue = opt.value;
            break;
          }
        }
        out.claudeOptionValue = claudeValue;
        if (claudeValue !== '') {
          presetSelect.value = claudeValue;
          presetSelect.dispatchEvent(new Event('change', { bubbles: true }));
          await sleep(250);
          out.claudeBaseUrl = byId('pf-base-url').value;
          out.protocolAfterClaude = byId('pf-protocol').value;
        }

        // 重置回自定义并清空，进入 ② 的正式填表
        presetSelect.value = '';
        presetSelect.dispatchEvent(new Event('change', { bubbles: true }));
        await sleep(150);
        setValue('pf-name', '');
        setValue('pf-base-url', '');
        await sleep(100);

        // ---- ② 填表并保存（含密钥 + 一次性确认）----
        const smokeName = 'V23表单提供商';
        const smokeKey = 'sk-v23-smoke-key-0123456789abcdef';
        setValue('pf-name', smokeName);
        setValue('pf-base-url', 'https://api.example.invalid/v1');
        setValue('pf-secret', smokeKey);
        // 勾选「未加密存储」确认，否则保存会被前置校验拦掉
        const ack = byId('pf-ack');
        ack.checked = true;
        ack.dispatchEvent(new Event('change', { bubbles: true }));
        await sleep(150);

        byId('provider-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        // 等保存往返（含落盘 + 列表刷新）
        for (let i = 0; i < 60; i += 1) {
          await sleep(200);
          const msg = text('provider-message');
          if (msg.includes('已保存') || msg.includes('失败') || msg.includes('错误')) break;
        }
        out.saveMessage = text('provider-message');
        // 界面文案是「已创建」（新增）或「已保存」（编辑且有实质变化），两者都算成功
        out.saveOk = /已创建|已保存/.test(out.saveMessage);

        // ---- ③ 列表出现 + 密钥是掩码而非明文 ----
        const listText = text('provider-list');
        out.listHasProvider = listText.includes(smokeName);
        out.listHasPlaintextKey = listText.includes(smokeKey);
        out.listHasMask = /\\*{2,}|…|mask/i.test(listText) || /[A-Za-z0-9]{2}\\*{2,}/.test(listText);
        // 整个页面文本也不该出现明文 Key
        out.bodyHasPlaintextKey = (document.body.innerText ?? '').includes(smokeKey);

        // ---- ④ 密钥框提交后必须清空、且不自动填回 ----
        out.secretCleared = byId('pf-secret').value === '';
        out.ackCleared = byId('pf-ack').checked === false;

        // ---- ⑤ 错地址 → 拉模型报错可读，且给降级指引（V3 的核心）----
        // 界面的真实路径：列表里每条提供商自带「编辑 / 拉取模型 / 测试 / 删除」四个按钮，
        // 拉取模型直接在列表行上点即可。
        //
        // 必须带密钥：不带密钥会先被 SECRET_NOT_CONFIGURED 拦下，
        // 那是前置校验、没有网络往返，走不到「地址填错」这条分支。
        byId('provider-new').click();
        await sleep(200);
        setValue('pf-name', 'V23错地址提供商');
        setValue('pf-base-url', 'http://127.0.0.1:1/v1');
        setValue('pf-secret', 'sk-v23-badurl-key-0123456789abcdef');
        const ack2 = byId('pf-ack');
        ack2.checked = true;
        ack2.dispatchEvent(new Event('change', { bubbles: true }));
        await sleep(150);
        byId('provider-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        // 等「列表里真的出现了这条」——只等消息文案不够：消息先出，
        // refreshProviders 是随后的异步往返，等它落定才算保存完成。
        for (let i = 0; i < 80; i += 1) {
          await sleep(200);
          if (text('provider-list').includes('V23错地址提供商')) break;
        }
        out.badSaveMessage = text('provider-message');
        out.badProviderInList = text('provider-list').includes('V23错地址提供商');
        // 确认密钥真的配上了（否则又会走前置校验而不是网络失败）
        out.badProviderHasKey = /密钥已配置/.test(text('provider-list'));

        // 先取消表单，避免它挡住列表
        byId('pf-cancel').click();
        await sleep(300);

        // 在列表行上点「拉取模型」
        const listRoot = byId('provider-list');
        // 诊断：把列表里实际有哪些行、哪些按钮记下来
        out.listItemTexts = [];
        out.listButtonLabels = [];
        for (const li of listRoot.querySelectorAll('li')) {
          out.listItemTexts.push((li.textContent ?? '').slice(0, 80));
          for (const b of li.querySelectorAll('button')) {
            out.listButtonLabels.push(((b.textContent ?? '').trim()) + '@' + (li.textContent ?? '').slice(0, 20));
          }
        }
        let fetchClicked = false;
        let sawFetching = false;
        let msgAfter = '';
        const providerMsgEl = byId('provider-message');
        const fetchObserver =
          providerMsgEl !== null
            ? new MutationObserver(() => {
                if (/正在拉取/.test(text('provider-message'))) sawFetching = true;
              })
            : null;
        if (fetchObserver !== null && providerMsgEl !== null) {
          fetchObserver.observe(providerMsgEl, { childList: true, characterData: true, subtree: true });
        }
        try {
          for (const btn of listRoot.querySelectorAll('button')) {
            const label = (btn.textContent ?? '').trim();
            if (label === '拉取模型') {
              const item = btn.closest('li');
              if (item && (item.textContent ?? '').includes('V23错地址提供商')) {
                // 拉取前先记下当前提示，之后必须**变成**别的东西，否则是假通过
                out.msgBeforeFetch = text('provider-message');
                btn.click();
                fetchClicked = true;
                if (/正在拉取/.test(text('provider-message'))) sawFetching = true;
                break;
              }
            }
          }
          out.fetchClicked = fetchClicked;

          const msgBefore = out.msgBeforeFetch;
          msgAfter = msgBefore;
          for (let i = 0; i < 80; i += 1) {
            const now = text('provider-message');
            if (/正在拉取/.test(now)) sawFetching = true;
            if (now.length > 0 && now !== msgBefore && !/正在拉取/.test(now)) {
              msgAfter = now;
              break;
            }
            msgAfter = now;
            await sleep(250);
          }
          out.sawFetching = sawFetching;
          out.fetchMessageChanged = msgAfter !== '' && msgAfter !== msgBefore;
        } finally {
          fetchObserver?.disconnect();
        }
        out.fetchErrorText = (msgAfter + ' ' + text('pf-status')).trim();
        out.fetchErrorReadable =
          out.fetchMessageChanged &&
          (/[\u4e00-\u9fa5]/.test(out.fetchErrorText) || /[A-Z_]{6,}/.test(out.fetchErrorText));
        out.fetchErrorMentionsManual =
          /手填|手动|自行填写/.test(out.fetchErrorText + ' ' + text('pf-models-hint'));

        // ---- ⑥ 编辑已有服务商并切换 protocol（V4 · API 协议可换）----
        //
        // 用户可见路径：列表里点「编辑」→ 抽屉回填 → 改 #pf-protocol → 保存 →
        // 重新打开编辑看下拉是否已是新值。早先三处白名单都漏了 protocol，
        // 界面提示「已保存」但数据库仍走旧协议 —— 这条就是那个缺陷的回归。
        out.editProto = { ok: false };
        const editProtoOut = {};
        try {
          // 先找到 smokeName 那一行的「编辑」按钮（列表此时应已渲染）
          const findEditBtn = (name) => {
            for (const btn of byId('provider-list').querySelectorAll('button')) {
              if ((btn.textContent ?? '').trim() !== '编辑') continue;
              const item = btn.closest('li');
              if (item && (item.textContent ?? '').includes(name)) return btn;
            }
            return null;
          };
          const editBtn = findEditBtn('V23表单提供商');
          editProtoOut.editFound = editBtn !== null;
          if (editBtn !== null) {
            editBtn.click();
            await sleep(500);
            editProtoOut.formTitleIsEdit = text('provider-form-title').includes('编辑');
            editProtoOut.protocolBefore = byId('pf-protocol').value;
            // 抽屉里 #pf-status 才是表单提交的反馈位；#provider-message 是列表级
            // 提示，上一轮「拉取模型失败」的文案会留在那里，等它变会误判成本次保存失败。
            editProtoOut.statusBefore = text('pf-status');
            editProtoOut.listMsgBefore = text('provider-message');
            // 目标值取「另一个协议」而不是写死某个值：前面预设探针切到过 Claude，
            // 抽屉重置 preset 时不会把协议改回去，所以这里的起点本来就不一定是
            // openai-compatible。写死起点会让这条用例红在一个与 protocol 通路
            // 无关的地方上。双向切换本身在 provider-config-lifecycle.mjs（原 provider-config.mjs，2026-12-04 拆分）里已逐一覆盖。
            const targetProto =
              editProtoOut.protocolBefore === 'anthropic-messages'
                ? 'openai-compatible'
                : 'anthropic-messages';
            editProtoOut.targetProto = targetProto;
            setValue('pf-protocol', targetProto);
            await sleep(100);
            byId('provider-form').dispatchEvent(
              new Event('submit', { bubbles: true, cancelable: true }),
            );
            for (let i = 0; i < 60; i += 1) {
              await sleep(200);
              const status = text('pf-status');
              if (status !== '' && status !== editProtoOut.statusBefore && !/正在保存/.test(status)) break;
            }
            editProtoOut.saveStatus = text('pf-status');
            editProtoOut.saveOk = /已保存|已创建/.test(editProtoOut.saveStatus);
            await sleep(500);
            // 回读：重新点「编辑」，看抽屉里的协议是不是新值
            const reEditBtn = findEditBtn('V23表单提供商');
            editProtoOut.reEditFound = reEditBtn !== null;
            if (reEditBtn !== null) {
              reEditBtn.click();
              await sleep(500);
              editProtoOut.protocolAfter = byId('pf-protocol').value;
              editProtoOut.persisted = editProtoOut.protocolAfter === targetProto;
              // 独立取证：直接读内核里的记录，不依赖抽屉回填（回填坏了也会是
              // 同一个值，那样「保存成功」与「回填正确」两件事就分不开了）。
              const listed = await window.wisp.providers.list();
              if (listed.ok === true) {
                const row = (listed.value.providers ?? []).find(
                  (p) => p.displayName === 'V23表单提供商',
                );
                editProtoOut.protocolFromKernel = row === undefined ? null : row.protocol;
                editProtoOut.kernelPersisted =
                  row !== undefined && row.protocol === targetProto;
              }
              byId('pf-cancel').click();
              await sleep(150);
            }
          }
        } catch (err) {
          editProtoOut.thrown = String(err);
        }
        out.editProto = editProtoOut;

        return out;
      })()`,
      true,
    )
    .catch((err: unknown) => ({ thrown: String(err) }));

  console.log(`WISP_SMOKE_V23 ${JSON.stringify(result)}`);
  await new Promise((resolve) => setTimeout(resolve, 400));
}

/**
 * 建完带 Key 的 provider 之后，再扫一次 renderer 能看到的全部文本面。
 *
 * 上一版把 Key 扫描放在 `runLinkSmoke()` **之前**，而那个函数正是创建 Key 的地方，
 * 所以扫描永远发生在"系统里还没有密钥"的时刻 —— `keyHits === 0` 恒真，没有判别力。
 *
 * 本函数必须包含 `window.wisp.*()` 的**返回值**：投影层若把 Key 塞进返回字段，
 * 泄漏只会出现在这些返回值里，扫 DOM 与 storage 是扫不到的。
 */
async function scanRendererForKeyLeak(window: BrowserWindow): Promise<Record<string, unknown>> {
  const result = await window.webContents
    .executeJavaScript(
      `(async () => {
        // 把所有能出渲染进程的文本面收集起来
        const surfaces = {};
        const listRes = await window.wisp.providers.list();
        surfaces['providers.list'] = JSON.stringify(listRes);
        // 逐条 get —— 泄漏也可能只在详情接口里
        const ids = listRes.ok ? listRes.value.providers.map((p) => p.id) : [];
        let getJoined = '';
        for (const id of ids) {
          const one = await window.wisp.providers.get(id).catch(() => null);
          getJoined += JSON.stringify(one);
        }
        surfaces['providers.get'] = getJoined;
        // desktop.status 也是返回给 renderer 的对象，之前从未被扫过
        const st = await window.wisp.desktop.status().catch(() => null);
        surfaces['desktop.status'] = JSON.stringify(st);
        // DOM / storage / 全局键
        surfaces['dom'] = (document.documentElement.outerHTML ?? '').slice(0, 400000);
        let storage = '';
        for (const store of [window.localStorage, window.sessionStorage]) {
          try {
            for (let i = 0; i < store.length; i += 1) {
              const k = store.key(i);
              storage += String(k) + '=' + String(store.getItem(k)) + '\\n';
            }
          } catch {}
        }
        surfaces['storage'] = storage;
        surfaces['windowKeys'] = JSON.stringify(Object.keys(window));

        // 判定：每个面都必须干净
        const KEY = 'sk-smoke-fixture-key-0123456789';
        const keyShape = /sk-[A-Za-z0-9_-]{8,}/i;
        const hits = {};
        for (const [name, text] of Object.entries(surfaces)) {
          const byExact = String(text).includes(KEY);
          const byShape = keyShape.test(String(text));
          if (byExact || byShape) hits[name] = { byExact, byShape };
        }
        // 泛型通道：递归展开两层，找 invoke/send/request 这类万能转发口。
        //
        // 注意这只是**名字启发式**：真正的通用通道可以叫任何名字（doIt、
        // call2），而固定参数的 send(entityId, text) 也会被误判。
        // 所以下面另外补了 hardEvidence —— 直接检查 bridge 里有没有
        // ipcRenderer / invoke 这类对象可达，那才是能传任意 channel 的充要条件。
        const genericNames = /^(invoke|send|request|call|rpc|exec|emit)$/i;
        const foundGeneric = [];
        const walk = (obj, prefix, depth) => {
          if (obj === null || typeof obj !== 'object' || depth > 2) return;
          for (const k of Object.keys(obj)) {
            if (genericNames.test(k)) foundGeneric.push(prefix + k);
            try {
              walk(obj[k], prefix + k + '.', depth + 1);
            } catch {}
          }
        };
        try { walk(window.wisp, 'window.wisp.', 0); } catch {}

        // 硬证据：能把任意 channel 传下去的前提是渲染层摸得到 ipcRenderer
        // 或类似对象。这两样都不该存在 —— 相比按名字嗅探，这才是可下结论的判据。
        const hardEvidence = [];
        try {
          if (typeof window.require === 'function') hardEvidence.push('window.require 可达');
        } catch {}
        try {
          if (typeof window.process === 'object' && window.process !== null) {
            hardEvidence.push('window.process 可达');
          }
        } catch {}
        try {
          // contextIsolation 下 electron 模块不该从页面直接 require 到
          if (typeof window.electron === 'object' && window.electron !== null) {
            hardEvidence.push('window.electron 可达');
          }
        } catch {}
        // 递归找 ipcRenderer 对象：它若可达，bridge 就有条件被绕过成通用通道
        const findIpc = (obj, prefix, depth) => {
          if (obj === null || typeof obj !== 'object' || depth > 3) return;
          for (const k of Object.keys(obj)) {
            const v = obj[k];
            if (v !== null && typeof v === 'object') {
              // ipcRenderer 的特征：同时有 invoke 与 send 且都不是函数以外的形态
              if (typeof v.invoke === 'function' && typeof v.send === 'function') {
                hardEvidence.push(prefix + k + ' 看起来像 ipcRenderer');
              }
              try {
                findIpc(v, prefix + k + '.', depth + 1);
              } catch {}
            }
          }
        };
        try { findIpc(window.wisp, 'window.wisp.', 0); } catch {}

        return {
          surfacesScanned: Object.keys(surfaces),
          leakHits: hits,
          leakCount: Object.keys(hits).length,
          genericChannels: foundGeneric,
          genericChannelCount: foundGeneric.length,
          genericHardEvidence: hardEvidence,
          genericHardCount: hardEvidence.length,
          wispKeys: Object.keys(window.wisp ?? {}),
          providersScanned: ids.length,
        };
      })()`,
      true,
    )
    .catch((err: unknown) => ({ error: String(err) }));

  return result as Record<string, unknown>;
}

/**
 * V10 探测（仅 WISP_SMOKE_V10=1）：数据目录被别的进程占着时，界面说了什么。
 *
 * 判定不看 UI 自己编的文案，而是三处对齐：
 *   ① bridge 快照里的 `error.code` 必须是内核真的报的 `KERNEL_LOCKED`
 *   ② 状态区文本要出现「已被占用」与锁路径
 *   ③ 要给出占用进程 pid，或明确降级为「pid 未知」
 *
 * 另外单独验一条产品语义：界面**不得**假装附着已有实例或自动清锁。
 */
async function runV10LockProbe(window: BrowserWindow): Promise<void> {
  // 期望的占用者 pid：由测试传入。留空表示"不校验具体数值"（降级为只要求出现 pid）。
  const EXPECT_PID = process.env['WISP_SMOKE_V10_EXPECT_PID'] ?? '';
  const probe = await window.webContents
    .executeJavaScript(
      `(async () => {
        const EXPECT_PID = ${JSON.stringify(EXPECT_PID)};
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        // 等首次快照推送到 renderer（主进程在启动失败时也会 pushState）
        let snapshot = null;
        for (let i = 0; i < 40; i += 1) {
          snapshot = await window.wisp.desktop.status();
          if (snapshot !== null && snapshot !== undefined) break;
          await sleep(250);
        }
        // status() 返回 UiResult 包裹，真值在 value 里；失败时 error 里带 code
        const view = snapshot?.ok === true ? snapshot.value : null;
        const error = view?.error ?? snapshot?.error ?? null;
        // 状态区文本：状态页的错误提示就在 status-message 里
        const msgEl = document.getElementById('status-message');
        const bodyText = (document.body?.innerText ?? '').trim();
        const statusText = ((msgEl?.textContent ?? '') + '\\n' + bodyText).trim();
        return {
          errorCode: error?.code ?? null,
          errorMessage: error?.message ?? null,
          lockPath: error?.lockPath ?? null,
          holderPid: error?.holderPid ?? null,
          lifecycle: view?.lifecycle ?? null,
          hasOccupiedText: /已被占用|占用中|被占用/.test(statusText),
          // 锁路径要**完整前缀**匹配，不能只比文件名 —— 只比文件名时，
          // 任何一个同名文件都能让它通过。
          hasLockPath:
            typeof error?.lockPath === 'string' &&
            error.lockPath !== '' &&
            statusText.includes(String(error.lockPath)),
          // pid 必须是**真实占用者的 pid**，不能是任意数字。
          // 期望值由调用方通过 WISP_SMOKE_V10_EXPECT_PID 传入。
          //
          // 注意：这段代码在**模板字符串**里，正则中的反斜杠会被外层 JS 先吃一次，
          // 所以这里必须写双反斜杠 —— 单反斜杠会变成字面 "s"，正则静默匹配不到。
          hasPidOrUnknown: (() => {
            const expect = String(EXPECT_PID);
            const m = /pid\\s*[=:]\\s*(\\d+)/.exec(statusText);
            if (m !== null) {
              return expect === '' ? true : m[1] === expect;
            }
            return /pid\\s*未知/.test(statusText);
          })(),
          hasNoAttachNotice: /不(会)?附着|不会自动清锁|不会附着/.test(statusText),
          hasVisibleText: bodyText.length > 0,
          statusText,
        };
      })()`,
      true,
    )
    .catch((err: unknown) => ({ error: String(err) }));

  console.log(`WISP_SMOKE_V10_RESULT ${JSON.stringify(probe)}`);
}

/**
 * V8/V9 的第二段：切到状态页做急停与重启。
 *
 * 拆成两段是为了在**详情页打开状态**下截到 V8 的证据图；
 * 一次性跑完的话截图时页面已经停在状态页了。
 */
async function runUiSmokePhase2(): Promise<Record<string, unknown>> {
  const window = mainWindow;
  if (window === null) return {};
  return await window.webContents.executeJavaScript(`(async () => {
    const out = {};
    ${SMOKE_WAIT_SRC}
    const waitUi = makeWaitUi(out);
    const byId = (id) => document.getElementById(id);
    const text = (id) => (byId(id)?.textContent ?? '').trim();

    byId('tabs').querySelector('[data-tab="runtime"]').click();
    // 原来是 sleep(500) 盲等「控制台快照落到 DOM」。等 #status-kv 真的出现
    // 「运行中」—— 即下面 'beforeHalted' 想观测的那个状态本身。
    // 注意：这里等的是「某个状态成立」，不是「某个状态没发生」，属正向等待。
    await waitUi(
      '控制台状态区显示「运行中」',
      () => text('status-kv').includes('运行中'),
      500,
    );
    out.beforeHaltText = text('status-kv');
    out.beforeHalted = out.beforeHaltText.includes('运行中');
    // 急停与重启都走语义确认弹窗（替换原生 confirm，防误触）。
    // 探针必须把这一步真实点掉，否则会停在弹窗上、状态永远不变 ——
    // 这不是弱化断言，是把「真人也要点的那一下」走完。
    //
    // 但「能点到」不等于「人眼看得见」：Chromium 对 display:none
    // 元素上的脚本 click() 仍会派发事件，所以早先只查 .modal-mask.is-in
    // 再点按钮的探针，在「只有遮罩、没有弹窗主体」的缺陷下依然全绿 ——
    // 真机却是点删除没有任何确认框。这里补两道真实性校验：
    //   1. .modal 主体的计算样式 display !== 'none'；
    //   2. 主体 getBoundingClientRect() 的宽高都 > 0（没被裁掉/塌陷）。
    // 与 V8b 的 findConfirmModal 同一道防御：向导与编辑弹窗的主体现在
    // 嵌套在各自遮罩内部，同样满足「遮罩里有 .modal」，必须按 id 排除，
    // 否则会把它们误当确认框去点「急停 / 重启」。
    //
    // entity-trash-mask 同理：V8b 结束时已归档弹窗可能仍开着（它的最后一步是
    // 彻底清除，弹窗保持打开以展示空态）。若这里不排除它，下面找「急停确认框」
    // 会先命中已归档弹窗，然后在里面找「急停/重启/确定」按钮 —— 一个都找不到，
    // 于是 clickConfirm 返回 false，整组 V9 断言连锁失败，看起来像急停坏了。
    const UI_MASK_IDS = ['wizard-mask', 'entity-edit-mask', 'entity-trash-mask'];
    const modalVisible = () => {
      const masks = [...document.querySelectorAll('.modal-mask.is-in')];
      const mask = masks.find((m) => !UI_MASK_IDS.includes(m.id)) ?? null;
      if (!mask) return null;
      const box = mask.querySelector('.modal');
      if (!box) return null;
      const style = window.getComputedStyle(box);
      const rect = box.getBoundingClientRect();
      const visible = style.display !== 'none' && rect.width > 0 && rect.height > 0;
      return { mask, box, visible, display: style.display, w: rect.width, h: rect.height };
    };
    const clickConfirm = async () => {
      for (let i = 0; i < 20; i += 1) {
        await sleep(100);
        const probe = modalVisible();
        if (probe === null) continue;
        if (!probe.visible) {
          out.confirmInvisible = { display: probe.display, w: probe.w, h: probe.h };
          return false;
        }
        const buttons = [...probe.box.querySelectorAll('button')];
        const okButton = buttons.find((b) => /急停|重启|确定/.test((b.textContent ?? '').trim()));
        if (okButton) { okButton.click(); return true; }
      }
      return false;
    };

    byId('status-halt').click();
    out.haltConfirmClicked = await clickConfirm();
    // 原来是 sleep(1200) 盲等急停链路落地。判据取三处互证里的两处 UI 侧：
    // 状态区显示「已急停」且「急停」按钮已置灰（render() 按 kernel.halted 驱动）。
    await waitUi(
      '急停后状态区显示「已急停」且急停按钮置灰',
      () => text('status-kv').includes('已急停') && byId('status-halt').disabled === true,
      1200,
    );
    out.afterHaltKv = text('status-kv');
    out.afterHalted = out.afterHaltKv.includes('已急停');
    out.haltMessage = text('status-message');
    out.haltHint = text('status-halt-hint');
    out.haltDisabled = byId('status-halt').disabled === true;
    out.resumeEnabled = byId('status-resume').disabled === false;

    const status1 = await window.wisp.desktop.status();
    out.bridgeHalted = status1.ok ? status1.value.kernel?.halted === true : null;
    out.bootIdBefore = status1.ok ? status1.value.kernel?.bootId ?? null : null;

    byId('status-restart').click();
    out.restartConfirmClicked = await clickConfirm();
    // ⚠️ 这里是 7000ms 的大头，改成**等重启真正完成**而不是睡满 7 秒。
    //
    // 「重启完成」的可观测判据有两条，缺一不可：
    //   ① 内核回到 ready（桌面快照的 lifecycle）；'restartKernel()' 会先
    //      stop 再 start，期间 lifecycle 是 'starting'，只看 bootId 会在
    //      旧值上提前返回；
    //   ② bootId 相对重启前**确实变了**（这正是下面 'bootIdChanged' 要断言的）。
    // 7000ms 保留为超时上限，语义不变。
    //
    // 注意：这里等的是「重启发生了」这个**正向**事件，不是「没发生」。
    await waitUi(
      '内核重启完成（lifecycle=ready 且 bootId 已变化）',
      async () => {
        const snap = await window.wisp.desktop.status();
        if (snap.ok !== true) return false;
        const view = snap.value;
        if (view.lifecycle !== 'ready') return false;
        const bootId = view.kernel?.bootId ?? null;
        return bootId !== null && bootId !== out.bootIdBefore;
      },
      7000,
      100,
    );
    out.afterRestartKv = text('status-kv');
    out.restartMessage = text('status-message');

    const status2 = await window.wisp.desktop.status();
    out.bootIdAfter = status2.ok ? status2.value.kernel?.bootId ?? null : null;
    out.bootIdChanged = out.bootIdBefore !== null && out.bootIdAfter !== null &&
      out.bootIdBefore !== out.bootIdAfter;
    out.haltedAfterRestart = status2.ok ? status2.value.kernel?.halted === true : null;
    out.kvAfterRestartHalted = out.afterRestartKv.includes('已急停');

    const refreshBtn = byId('status-refresh');
    // 刷新按钮在点击时置 disabled=true、finally 里复位（view-runtime.js:531-544）。
    // 用「禁用态先出现、再消失」作为本轮刷新真的走完的信号。
    //
    // 不能直接等 #status-kv 含「已急停」：那段文本在点击之前就已经是了
    // （上一段重启断言刚确认过），条件在点击瞬间即成立，下面的
    // stillHaltedAfterRefresh 会退化成「复述点之前的值」——刷新真的坏掉也绿。
    //
    // 注意：本段整体在模板字符串内，注释里不能出现反引号或美元加花括号。
    const refreshWasEnabled = refreshBtn.disabled === false;
    let refreshLeftDisabled = !refreshWasEnabled;
    refreshBtn.click();
    await waitUi(
      '手动刷新这一轮真的走完（按钮禁用态出现→复位）',
      () => {
        if (refreshBtn.disabled === true) refreshLeftDisabled = true;
        return refreshLeftDisabled && refreshBtn.disabled === false;
      },
      800,
    );
    out.refreshWasEnabledBeforeClick = refreshWasEnabled;
    out.refreshLeftDisabled = refreshLeftDisabled;
    out.kvAfterManualRefresh = text('status-kv');
    out.stillHaltedAfterRefresh = out.kvAfterManualRefresh.includes('已急停');

    // ---- 诊断开关（思考过程采集）UI 闭环 ----
    //
    // 走真实 DOM：读初始勾选态 → 点复选框 → 校验 bridge 与 UI 一致 →
    // 刷新页面后仍然一致。同时校验 U1 不变量（顶层键数/无禁用方法名/无泄漏）。
    out.diagCardFound = byId('diag-reasoning-card') !== null;
    out.diagCheckboxFound = byId('diag-capture-reasoning') !== null;
    out.diagHintText = text('diag-reasoning-hint');

    const box = byId('diag-capture-reasoning');
    const diagInitialBridge = await window.wisp.kernel.diagnostics();
    out.diagInitialBridgeOk = diagInitialBridge.ok === true;
    out.diagInitialCapture =
      diagInitialBridge.ok ? diagInitialBridge.value.captureReasoning === true : null;
    out.diagInitialSource = diagInitialBridge.ok ? diagInitialBridge.value.source : null;
    out.diagInitialChecked = box === null ? null : box.checked === true;
    out.diagInitialDisabled = box === null ? null : box.disabled === true;

    if (box !== null && box.disabled !== true) {
      const wanted = box.checked !== true;
      box.checked = wanted;
      box.dispatchEvent(new Event('change', { bubbles: true }));
      // 原来是 sleep(1500) 盲等「IPC 往返 + pollStatus 刷新」。等下面要断言的
      // 两处观测同时到位：bridge 侧 'captureReasoning === wanted'，UI 侧提示条
      // 已翻成「已开启 / 已关闭」。1500ms 降为超时上限。
      await waitUi(
        '诊断开关切换后 bridge 与提示条同时到位',
        async () => {
          if (byId('diag-capture-reasoning')?.disabled === true) return false;
          const hint = text('diag-reasoning-hint');
          if (!(hint.includes('已开启') || hint.includes('已关闭'))) return false;
          if (byId('diag-capture-reasoning')?.checked !== wanted) return false;
          const res = await window.wisp.kernel.diagnostics();
          return res.ok === true && res.value.captureReasoning === wanted;
        },
        1500,
        60,
      );
      const afterSet = await window.wisp.kernel.diagnostics();
      out.diagAfterSetBridgeOk = afterSet.ok === true;
      out.diagAfterSetCapture =
        afterSet.ok ? afterSet.value.captureReasoning === true : null;
      out.diagAfterSetChecked = box.checked === true;
      out.diagWanted = wanted;
      out.diagAfterSetSource = afterSet.ok ? afterSet.value.source : null;
      out.diagHintAfterSet = text('diag-reasoning-hint');

      // 重新进入控制台（等价于刷新）后再看一次，确认状态没有回弹
      byId('tabs').querySelector('[data-tab="companions"]').click();
      await waitUi(
        '离开控制台视图',
        () => byId('panel-runtime')?.classList.contains('is-active') === false,
        300,
      );
      byId('tabs').querySelector('[data-tab="runtime"]').click();
      // 原来是 sleep(1500) 盲等重入控制台后的 render（含 loadDiagnostics 往返）。
      // 等「勾选态已按 bridge 值重新渲染」这个正向结果。
      await waitUi(
        '重入控制台后勾选态与期望一致',
        () => byId('diag-capture-reasoning')?.checked === wanted,
        1500,
        60,
      );
      const afterReload = await window.wisp.kernel.diagnostics();
      out.diagReloadBridgeOk = afterReload.ok === true;
      out.diagReloadCapture =
        afterReload.ok ? afterReload.value.captureReasoning === true : null;
      out.diagReloadChecked = byId('diag-capture-reasoning')?.checked === true;

      // 还原成初始值，避免影响后续断言/截图
      await window.wisp.kernel.setDiagnostics({ captureReasoning: wanted !== true });
      // 原来是 sleep(400) 盲等还原落地。等 bridge 回读已是初始值（下一次轮询
      // 若把它翻回去，这里就会等满超时并在 uiWaits 里留痕，便于定位）。
      await waitUi(
        '诊断开关已还原为初始值',
        async () => {
          const res = await window.wisp.kernel.diagnostics();
          return res.ok === true && res.value.captureReasoning === (wanted !== true);
        },
        400,
        60,
      );
    }

    // U1 不变量：window.wisp 顶层恰好 7 键、无禁用泛型通道名
    const wispKeys = Object.keys(window.wisp ?? {});
    out.u1TopLevelKeys = wispKeys.sort();
    out.u1TopLevelCount = wispKeys.length;
    out.u1BannedHits = wispKeys.filter((k) =>
      /^(invoke|send|request|call|rpc|exec|emit)$/i.test(k),
    ).length;
    // kernel 命名空间方法名同样的正则检查
    const kernelKeys = Object.keys(window.wisp.kernel ?? {});
    out.u1KernelBannedHits = kernelKeys.filter((k) =>
      /^(invoke|send|request|call|rpc|exec|emit)$/i.test(k),
    ).length;
    out.u1KernelKeys = kernelKeys.sort();
    // 诊断相关 DOM 文本不得出现 40+ 连续 token（U1 的 DOM 扫描红线）
    const diagCardText =
      byId('diag-reasoning-card')?.outerHTML ?? '';
    out.u1DiagTokenHits = (diagCardText.match(/[A-Za-z0-9_-]{40,}/g) ?? []).length;
    return out;
  })()`, true);
}

/** 等内核就绪（仅冒烟用）；超时返回 false 而不是抛错。 */
async function waitForKernelReady(timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (lastLifecycle === 'ready') return true;
    if (lastLifecycle === 'failed' || lastLifecycle === 'stopped') return false;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return false;
}

/**
 * 取窗口 PNG。
 *
 * 两级策略：
 *   1. `capturePage()` —— 正常路径，最准；
 *   2. 离屏 `paint` 事件 —— `capturePage()` 在弱/无 GPU 环境会抛
 *      `UnknownVizError`（本机实测），此时由 Electron 的 CPU 合成器给出位图。
 */
async function captureWindowPng(window: BrowserWindow): Promise<Buffer> {
  try {
    const image = await window.webContents.capturePage();
    const png = image.toPNG();
    if (png.length > 1024) return png;
  } catch {
    /* 落到离屏 paint */
  }

  return await new Promise<Buffer>((resolve, reject) => {
    const timer = setTimeout(() => {
      window.webContents.off('paint', onPaint);
      reject(new Error('离屏 paint 超时（窗口未能完成一次绘制）'));
    }, 15_000);

    const onPaint = (
      _event: Electron.Event,
      _dirty: Electron.Rectangle,
      image: Electron.NativeImage,
    ): void => {
      const png = image.toPNG();
      if (png.length <= 1024) return; // 还没画出内容，等下一帧
      clearTimeout(timer);
      window.webContents.off('paint', onPaint);
      resolve(png);
    };

    window.webContents.on('paint', onPaint);
    // 触发一次重绘
    window.webContents.invalidate();
  });
}

/**
 * 冒烟专用的软件渲染开关。
 *
 * 必须在 `app.whenReady()` **之前**调用。无/弱 GPU 环境下 `capturePage()`
 * 会抛 `UnknownVizError`，截图就拿不到（V1 的"截图为证"落空）。
 * 这里只影响冒烟路径，正常 `npm run ui` 不设置 WISP_SMOKE 就不生效。
 */
if (process.env['WISP_SMOKE'] === '1') {
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch('disable-gpu');
  app.commandLine.appendSwitch('disable-gpu-compositing');
  app.commandLine.appendSwitch('in-process-gpu');
}

/**
 * 渲染进程安全探测 + 截图（仅冒烟用）。
 *
 * 关键：探测代码用 `executeJavaScript` 注入，但**结论由主进程判定后回传**，
 * 不依赖渲染进程自报字符串 —— 否则被测方可以撒谎。
 */
async function runSmokeProbe(): Promise<void> {
  const window = mainWindow;
  if (window === null) return;

  const probe = await window.webContents
    .executeJavaScript(
      `(() => {
        const wispKeys = Object.keys(window.wisp ?? {});
        const generic = wispKeys.filter((k) => /^(invoke|send|request|call|rpc|exec)$/i.test(k));
        // 全量扫描三个存储 + 全局对象里是否出现 token / Key 形状的字符串
        const haystacks = [];
        try { haystacks.push(JSON.stringify(Object.keys(window))); } catch {}
        for (const store of [window.localStorage, window.sessionStorage]) {
          try {
            for (let i = 0; i < store.length; i += 1) {
              const k = store.key(i);
              haystacks.push(String(k) + '=' + String(store.getItem(k)));
            }
          } catch {}
        }
        try { haystacks.push(document.documentElement.outerHTML.slice(0, 400000)); } catch {}
        const blob = haystacks.join('\\n');
        const tokenRe = /[A-Za-z0-9_-]{40,}/g;
        const tokenSamples = (blob.match(tokenRe) ?? []).slice(0, 3);
        const keyRe = /sk-[A-Za-z0-9_-]{8,}/g;
        const keySamples = (blob.match(keyRe) ?? []).slice(0, 3);
        return {
          title: document.title,
          hasWisp: typeof window.wisp === 'object' && window.wisp !== null,
          wispKeys,
          genericChannels: generic.length,
          processType: typeof window.process,
          requireType: typeof window.require,
          moduleType: typeof window.module,
          bufferType: typeof window.Buffer,
          electronVersion: String(window.process?.versions?.electron),
          tokenHits: tokenSamples.length,
          tokenSamples,
          keyHits: keySamples.length,
          keySamples,
          csp: document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.content ?? '',
        };
      })()`,
      true,
    )
    .catch((err: unknown) => ({ error: String(err) }));

  // 截图（V1 要求"实际启动，截图为证"）
  const shotPath = process.env['WISP_SMOKE_SHOT'];
  if (shotPath !== undefined && shotPath !== '') {
    try {
      // 等内核真正就绪（最多 40s）：只截"正在启动内核"的骨架没有证据价值，
      // V1 要的是"配提供商 → 列表出现"的真实界面。
      const ready = await waitForKernelReady(40_000);
      console.log(`WISP_SMOKE_KERNEL ready=${String(ready)} lifecycle=${lastLifecycle}`);
      if (!ready) {
        console.log(`WISP_SMOKE_KERNEL_ERR ${JSON.stringify(lastStartError)}`);
        // 把内核子进程的 stderr 尾巴带出来，便于定位握手失败原因
        console.log(`WISP_SMOKE_KERNEL_LOG ${JSON.stringify(kernel?.status.stderrTail ?? null)}`);
        // V10：数据目录被占用时，用户看到的是不是一句能看懂的话。
        // 只在显式要求时跑，生产路径与其它冒烟完全不受影响。
        if (process.env['WISP_SMOKE_V10'] === '1') {
          await runV10LockProbe(window);
        }
      } else if (process.env['WISP_SMOKE_LINK'] === '1') {
        // 业务链路冒烟：配提供商 → 列表出现 → 拉模型 → 降级
        await runLinkSmoke();
        // 关键：上面的探针（`probe`）在**建 Key 之前**就执行完了，那时系统里根本没有
        // 任何密钥，所以它的 `keyHits === 0` 是恒真的，证明不了"渲染进程拿不到密钥"。
        // 这里在建完带 Key 的 provider 之后**再扫一次**，这才是 V4 的真实证据。
        const keyLeakAfter = await scanRendererForKeyLeak(window);
        console.log(`WISP_SMOKE_KEYLEAK ${JSON.stringify(keyLeakAfter)}`);
      } else if (process.env['WISP_SMOKE_UI'] === '1') {
        // UI 端到端冒烟（V8/V9）：走真实 DOM 操作，不是直接调 API
        await runUiSmoke();
      } else if (process.env['WISP_SMOKE_MAKE_ARONA'] === '1') {
        // 按老师要求，用阿罗娜为样本建一个实体。
        // 人格四份正文从 tmp/arona-persona/ 读，读完直接走真实 IPC。
        const dir = join(REPO_ROOT, 'examples', 'personas', 'arona');
        const persona = {
          identity: await readFile(join(dir, 'IDENTITY.md'), 'utf8'),
          conduct: await readFile(join(dir, 'SAFETY.md'), 'utf8'),
          speechStyle: await readFile(join(dir, 'SPEECH_STYLE.md'), 'utf8'),
          relationships: await readFile(join(dir, 'RELATIONSHIPS.md'), 'utf8'),
        };
        const arona = await window.webContents
          .executeJavaScript(
            `(async () => {
              const out = {};
              try {
                // 用第一个已配置的提供商；没有就报错，不瞎猜
                const list = await window.wisp.providers.list();
                out.providerListOk = list.ok === true;
                if (!list.ok) { out.error = list.error; return out; }
                out.providerCount = list.value.providers.length;
                const provider = list.value.providers[0];
                if (provider === undefined) { out.error = '还没有配置任何提供商'; return out; }
                out.providerName = provider.displayName;
                out.providerId = provider.id;
                // 模型：优先用缓存里的第一个；缓存空就先拉一次
                let cached = provider.modelsCache && Array.isArray(provider.modelsCache.models)
                  ? provider.modelsCache.models
                  : [];
                out.cachedBefore = cached.length;
                if (cached.length === 0) {
                  const fetched = await window.wisp.providers.fetchModels(provider.id);
                  out.fetchOk = fetched.ok;
                  out.fetchError = fetched.ok ? null : fetched.error;
                  if (fetched.ok) cached = fetched.value.models;
                }
                out.cachedModelCount = cached.length;
                const modelId = cached.length > 0 ? cached[0].id : null;
                out.modelId = modelId;
                out.modelDisplayName = cached.length > 0 ? (cached[0].displayName ?? null) : null;

                const persona = ${JSON.stringify(persona)};
                // 人格正文较大（阿罗娜四份合计约 7.7KB）。**不再显式写死
                // contextWindowTokens**：省略该键即「自动跟随模型」，由内核按
                // 四级解析算出真实窗口（DeepSeek 现在是 128K）。
                // 历史：这里曾写死 65536，注释还写着「DeepSeek 实际支持 128K」——
                // 手工填一个比真实能力小的数字，正是本次改造要消除的问题。
                const made = await window.wisp.entities.create({
                  displayName: '阿罗娜',
                  persona,
                  ...(modelId === null
                    ? {
                        model: {
                          providerId: provider.id,
                          params: { timeoutMs: 120000 },
                        },
                      }
                    : {
                        model: {
                          providerId: provider.id,
                          modelId,
                          params: { timeoutMs: 120000 },
                        },
                      }),
                });
                out.createOk = made.ok === true;
                out.createError = made.ok ? null : made.error;
                if (!made.ok) return out;
                out.entityId = made.value.entityId;
                out.fingerprint = made.value.fingerprint;
                out.warnings = made.value.warnings;
                out.entityStatus = made.value.status;
              } catch (err) {
                out.threw = String(err);
              }
              return out;
            })()`,
            true,
          )
          .catch((err: unknown) => ({ probeError: String(err) }));
        console.log(`WISP_ARONA ${JSON.stringify(arona)}`);
      } else if (process.env['WISP_SMOKE_CHAT'] === '1') {
        // 对话面板端到端：建实体 → 切到对话页 → 选实体 → 发消息 → 等回复。
        //
        // 用 StubGateway（WISP_HTTP_GATEWAY 未开）而不是真打外部 API：
        // 这里要验的是**界面链路**（IPC → 投影 → DOM），不是模型质量。
        // StubGateway 会把 prompt 写成一段可识别的文本回来，足以判断闭环。
        const chatProbe = await window.webContents
          .executeJavaScript(
            `(async () => {
              const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
              const byId = (id) => document.getElementById(id);
              const out = { steps: [] };
              try {
                // ---- 前置：造一个实体（直接走 API，表单填写不在本套件范围）----
                // 每次跑用带时间戳的名字：数据目录可能被多次运行复用，
                // 重名会让 create 直接失败，误判成"对话坏了"。
                //
                // 不传 model.providerId：桌面侧 requireProviderId 只接受
                // p-<uuid> 形状（界面应当只绑真实提供商），而冒烟环境里能被
                // 调度的只有内置 stub。不传 providerId 时内核用默认的 stub，
                // 正好绕开这条桌面侧的形状校验，且不影响本套件要验的东西。
                const stamp = String(Date.now()).slice(-6);
                const made = await window.wisp.entities.create({
                  displayName: '对话冒烟实体' + stamp,
                  persona: {
                    identity: '你是对话冒烟实体。',
                    conduct: '如实回答。',
                    speechStyle: '先确认一下，你要看的是哪个文件呢？还是我先说说范围？',
                    relationships: '用户：测试者。',
                  },
                  model: { modelId: 'chat-smoke-model' },
                });
                out.createOk = made.ok === true;
                out.createError = made.ok ? null : made.error;
                if (!made.ok) return out;
                out.entityId = made.value.entityId;

                // ---- ① 切到对话页 ----
                // 「对话」页签已并入「陪伴」空间。
                const tab = byId('tabs').querySelector('[data-tab="companions"]');
                out.tabFound = tab !== null;
                tab.click();
                // 等下拉真的被填上，而不是盲等固定时长。
                // 判据是「有非占位项」：下拉首项是「请选择伙伴」占位，
                // 只看 length>0 会在占位项出现的那一刻就 break，实体还没来。
                for (let i = 0; i < 40; i += 1) {
                  await sleep(150);
                  const opts = [...byId('chat-entity').options];
                  if (opts.some((o) => (o.value ?? '') !== '')) break;
                }
                // 「对话」已并入「陪伴」空间，面板容器随之改名。
                out.panelVisible = byId('panel-companions').classList.contains('is-active');
                out.entityOptionCount = byId('chat-entity').options.length;

                // ---- ② 选实体 ----
                const pick = byId('chat-entity');
                pick.value = out.entityId;
                pick.dispatchEvent(new Event('change', { bubbles: true }));
                await sleep(500);
                out.selectedEntity = pick.value;
                out.emptyStateShown = byId('chat-turns').textContent.includes('还没有对话');

                // ---- ③ 空消息不能发 ----
                // 直接调表单 submit 而不是点按钮：按钮在 pending 期间会 disabled，
                // 连点两次会被吞，测出来的现象会误导判断。
                byId('chat-input').value = '   ';
                byId('chat-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
                await sleep(400);
                out.emptyRejected = byId('chat-message').textContent.includes('不能为空');

                // ---- ④ 真的发一条 ----
                // 先确认 IPC 这一层本身通不通：直接调 API，绕开界面。
                const direct = await window.wisp.chat.say(out.entityId, '直接调IPC测试');
                out.directSendOk = direct.ok;
                out.directSendValue = direct.ok ? direct.value : direct.error;
                const directTurns = await window.wisp.chat.recent(out.entityId, 20);
                out.directRecentOk = directTurns.ok;
                out.directRecentCount = directTurns.ok ? directTurns.value.turns.length : -1;

                await sleep(600);
                const input = byId('chat-input');
                input.value = '你好，请说一句话。';
                // 用 input 事件让页面感知到变化（真实用户输入也会触发）
                input.dispatchEvent(new Event('input', { bubbles: true }));
                out.inputBeforeSend = input.value;
                out.domInputValue = byId('chat-input').value;
                out.sendDisabledBeforeClick = byId('chat-send').disabled;
                // 点发送按钮（真实用户路径），而不是只 dispatch submit
                byId('chat-send').click();
                await sleep(300);
                out.sentMessage = byId('chat-message').textContent;
                out.domInputAfterSubmit = byId('chat-input').value;
                // 等 user 那一轮先落库
                for (let i = 0; i < 40; i += 1) {
                  await sleep(500);
                  const t = byId('chat-turns').textContent;
                  if (t.includes('你好，请说一句话')) { out.userTurnShown = true; break; }
                }
                out.inputClearedAfterSend = byId('chat-input').value === '';

                // ---- ⑤ 等 assistant 回复 ----
                for (let i = 0; i < 80; i += 1) {
                  await sleep(500);
                  const nodes = [...byId('chat-turns').querySelectorAll('.chat-turn.is-assistant')];
                  const done = nodes.filter((n) => !n.classList.contains('is-pending'));
                  if (done.length > 0) {
                    out.assistantTurnShown = true;
                    out.assistantText = (done[0].textContent || '').slice(0, 200);
                    break;
                  }
                }
                // 角色气泡是否分左右
                out.userBubbles = byId('chat-turns').querySelectorAll('.chat-turn.is-user').length;
                out.assistantBubbles = byId('chat-turns').querySelectorAll('.chat-turn.is-assistant:not(.is-pending)').length;

                // ---- ⑥ 刷新后记录还在 ----
                byId('chat-refresh').click();
                await sleep(1200);
                out.persistedAfterRefresh = byId('chat-turns').textContent.includes('你好，请说一句话');

                // ---- ⑦ 切换实体后清空 ----
                pick.value = '';
                pick.dispatchEvent(new Event('change', { bubbles: true }));
                await sleep(500);
                out.clearedOnDeselect = byId('chat-turns').textContent.includes('还没有对话');
              } catch (err) {
                out.threw = String(err);
              }
              return out;
            })()`,
            true,
          )
          .catch((err: unknown) => ({ probeError: String(err) }));
        console.log(`WISP_SMOKE_CHAT ${JSON.stringify(chatProbe)}`);
      } else if (process.env['WISP_SMOKE_V23'] === '1') {
        // 提供商表单端到端（V2/V3）：真的填表、真的点按钮
        await runV23ProviderFormProbe();
      } else if (process.env['WISP_SMOKE_EDIT'] === '1') {
        // 复现「点编辑报错」：按界面真实用法调用（list 收的是字符串 query）。
        const editProbe = await window.webContents
          .executeJavaScript(
            `(async () => {
              const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
              const out = { steps: [] };
              try {
                const list = await window.wisp.providers.list();
                out.listOk = list.ok === true;
                out.listError = list.ok ? null : { code: list.error.code, message: list.error.message };
                if (!list.ok) return out;
                out.count = list.value.providers.length;
                out.providers = list.value.providers.map((p) => ({
                  id: p.id.slice(0, 14),
                  preset: p.preset,
                  protocol: p.protocol,
                  baseUrl: p.baseUrl,
                }));
                const first = list.value.providers[0];
                if (first) {
                  const g = await window.wisp.providers.get(first.id);
                  out.getOk = g.ok === true;
                  out.getError = g.ok ? null : { code: g.error.code, message: g.error.message };
                  if (g.ok) {
                    out.getPreset = g.value.provider.preset;
                    out.getProtocol = g.value.provider.protocol;
                  }
                }
                // 走界面：切到提供商页，等列表渲染，再点「编辑」
                document.querySelector('[data-tab="providers"]').click();
                await sleep(700);
                const editBtn = Array.from(document.querySelectorAll('button')).find(
                  (b) => (b.textContent || '').trim() === '编辑',
                );
                out.editButtonFound = editBtn !== undefined;
                if (editBtn) {
                  editBtn.click();
                  await sleep(800);
                  out.formVisible = !document.getElementById('provider-form').classList.contains('is-hidden');
                  out.presetSelectValue = document.getElementById('pf-preset').value;
                  out.protocolValue = document.getElementById('pf-protocol').value;
                  out.nameValue = document.getElementById('pf-name').value;
                  out.baseUrlValue = document.getElementById('pf-base-url').value;
                  out.messageText = (document.getElementById('provider-message') || {}).textContent || '';
                }
              } catch (err) {
                out.threw = String(err);
              }
              return out;
            })()`,
            true,
          )
          .catch((err: unknown) => ({ probeError: String(err) }));
        console.log(`WISP_EDIT_PROBE ${JSON.stringify(editProbe)}`);
      } else if (process.env['WISP_SMOKE_PRESET'] === '1') {
        // 只为截图：打开「新增」并选中 DeepSeek，让预设填充效果留在画面上。
        // 不进验收套件 —— 预设的正确性由 E4 的断言覆盖，这里只服务"看一眼"。
        await window.webContents
          .executeJavaScript(
            `(async () => {
              const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
              const byId = (id) => document.getElementById(id);
              byId('provider-new').click();
              await sleep(300);
              const sel = byId('pf-preset');
              for (const opt of sel.options) {
                if ((opt.textContent || '').includes('DeepSeek')) {
                  sel.value = opt.value;
                  sel.dispatchEvent(new Event('change', { bubbles: true }));
                  break;
                }
              }
              await sleep(300);
              return sel.options.length;
            })()`,
            true,
          )
          .catch(() => undefined);
      }
      // 就绪后再等首屏数据渲染
      // ⚠️ 截图前的布局稳定窗，不是条件等待：先保证渲染管线已经吐出新一帧
      // （两帧 rAF + 强制 reflow），再保留原来的固定稳定时长。
      await awaitStableFrame(window);
      await new Promise((resolve) => setTimeout(resolve, ready ? 1_500 : 400));
      const png = await captureWindowPng(window);
      await writeFile(shotPath, png);
      console.log(`WISP_SMOKE_SHOT_OK ${shotPath} bytes=${String(png.length)}`);
    } catch (err: unknown) {
      console.log(`WISP_SMOKE_SHOT_FAIL ${String(err)}`);
    }
  }

  console.log(`WISP_SMOKE_RESULT ${JSON.stringify(probe)}`);
  // 等 stdout 刷完再退：app.quit() 太快会把管道关掉，父进程收不全。
  await new Promise((resolve) => setTimeout(resolve, 300));
  app.quit();
}

// ---------------------------------------------------------------------------
// 生命周期
// ---------------------------------------------------------------------------

app.on('window-all-closed', () => {
  app.quit();
});

app.on('before-quit', (event) => {
  if (closing) return;
  // 第一次必须同步阻止，然后跑唯一幂等的收尾任务
  event.preventDefault();
  closing = true;
  stopStatusPolling();
  const client = kernel;
  kernel = null;
  void (async () => {
    if (client !== null) {
      await client.stop({ graceMs: 5_000 }).catch(() => undefined);
    }
    app.quit();
  })();
});

app.whenReady().then(async () => {
  applySecurityHardening();

  // 拒绝所有权限请求
  session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => {
    callback(false);
  });
  session.defaultSession.setPermissionCheckHandler(() => false);

  registerIpc();
  createWindow();
  await startKernel();
});

// 未捕获异常不外发
process.on('unhandledRejection', () => {
  /* 主进程自行消化，避免把堆栈传到任何渲染侧 */
});

function registerIpc(): void {
  // ---- 提供商 ----
  handle(IPC.providerPresets, async () => ok(projectPresets(await rpc('provider.presets.list', {}))));

  handle(IPC.providerList, async (_event, payload) => {
    const query =
      typeof payload === 'object' && payload !== null
        ? (payload as Record<string, unknown>)['query']
        : undefined;
    if (query !== undefined && query !== null && typeof query !== 'string') {
      throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', 'query 非法', {});
    }
    const params =
      typeof query === 'string' && query !== '' ? { query: [...query].slice(0, 128).join('') } : {};
    return ok(projectProviderList(await rpc('provider.list', params)));
  });

  handle(IPC.providerGet, async (_event, payload) => {
    const providerId = requireProviderId(readField(payload, 'providerId'));
    // 控制面返回的是 { provider: {...} }，投影层要的是**裸的 provider 对象**。
    // 早先把整个信封传进去，投影按 provider.id 取值当然取不到，
    // 于是报「内核返回了不符合契约的数据」—— 点「编辑」必崩的直接原因。
    const envelope = (await rpc('provider.get', { providerId })) as Record<string, unknown>;
    const result = projectProviderView(envelope['provider'], 'provider.get');
    return ok({ provider: result });
  });

  handle(IPC.providerCreate, async (_event, payload) => {
    const raw = requireObject(payload);
    const secret = raw['secret'] === undefined ? undefined : requireSecretWrite(raw['secret']);
    const modelsPath = optionalModelsPath(raw['modelsPath']);
    const preset = optionalPreset(raw['preset']);
    const params: Record<string, unknown> = {
      displayName: requireString(raw['displayName'], 'displayName', 80),
      baseUrl: requireString(raw['baseUrl'], 'baseUrl', 2048),
    };
    const protocol = optionalProtocol(raw['protocol']);
    if (protocol !== undefined) params['protocol'] = protocol;
    if (modelsPath !== undefined) params['modelsPath'] = modelsPath;
    if (preset !== undefined) params['preset'] = preset;
    if (secret !== undefined) params['secret'] = secret;
    return ok(projectProviderMutation(await rpc('provider.create', params)));
  });

  handle(IPC.providerUpdate, async (_event, payload) => {
    const raw = requireObject(payload);
    const patchRaw = raw['patch'];
    const patch: Record<string, unknown> = {};
    if (patchRaw !== undefined && patchRaw !== null) {
      const source = requireObject(patchRaw);
      for (const key of Object.keys(source)) {
        if (!['displayName', 'baseUrl', 'modelsPath', 'protocol', 'preset'].includes(key)) {
          throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', 'patch 含不可写字段', {
            reason: 'UNKNOWN_FIELD',
          });
        }
      }
      if (source['displayName'] !== undefined) {
        patch['displayName'] = requireString(source['displayName'], 'displayName', 80);
      }
      if (source['baseUrl'] !== undefined) {
        patch['baseUrl'] = requireString(source['baseUrl'], 'baseUrl', 2048);
      }
      // protocol 在 update 路径比 create 更严：`optionalProtocol` 把
      // null / undefined / '' 一律当「未传」放过去，那对 create（推导默认值）
      // 是对的，但修改已有服务商时「静默保持原值」会让用户以为改成功了 ——
      // 与内核 `#requireProtocolPatch` 的严格口径保持一致，任何非法值
      // （含 null 与空串）都在这一层就报错。
      if (source['protocol'] !== undefined) {
        // 与 create 路径同一口径：语法合法即放行，"这个协议是否已注册"由内核
        // 的写严路径判定（只有它知道插件启用状态）。原先只放行两个内置值的
        // 写法会让插件协议"能选不能存"。
        const rawProtocol = source['protocol'];
        if (typeof rawProtocol !== 'string' || !PROTOCOL_ID_RE.test(rawProtocol)) {
          throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', 'protocol 非法', {
            field: 'protocol',
            reason: 'UNKNOWN_PROTOCOL',
          });
        }
        patch['protocol'] = rawProtocol;
      }
      const modelsPath = optionalModelsPath(source['modelsPath']);
      if (modelsPath !== undefined) patch['modelsPath'] = modelsPath;
      const preset = optionalPreset(source['preset']);
      if (preset !== undefined) patch['preset'] = preset;
    }
    const secret = raw['secret'] === undefined ? undefined : requireSecretWrite(raw['secret']);
    const params: Record<string, unknown> = {
      providerId: requireProviderId(raw['providerId']),
      expectedVersion: requireVersion(raw['expectedVersion']),
      patch,
    };
    if (secret !== undefined) params['secret'] = secret;
    return ok(projectProviderMutation(await rpc('provider.update', params)));
  });

  handle(IPC.secretSet, async (_event, payload) => {
    const raw = requireObject(payload);
    return ok(
      projectProviderMutation(
        await rpc('secret.set', {
          providerId: requireProviderId(raw['providerId']),
          expectedVersion: requireVersion(raw['expectedVersion']),
          secret: requireSecretWrite(raw['secret']),
        }),
      ),
    );
  });

  handle(IPC.providerDelete, async (_event, payload) => {
    const raw = requireObject(payload);
    const result = (await rpc('provider.delete', {
      providerId: requireProviderId(raw['providerId']),
      expectedVersion: requireVersion(raw['expectedVersion']),
    })) as Record<string, unknown>;
    if (result['deleted'] !== true) {
      throw new ProjectionError('provider.delete.deleted');
    }
    return ok({
      providerId: requireProviderId(result['providerId']),
      deleted: true as const,
      revision:
        typeof result['revision'] === 'number' ? (result['revision'] as number) : 0,
      cleanupPending: result['cleanupPending'] === true,
    });
  });

  handle(IPC.providerModels, async (_event, payload) => {
    const providerId = requireProviderId(readField(payload, 'providerId'));
    return ok(projectModelsFetch(await rpc('provider.models.fetch', { providerId })));
  });

  // 自动窗口预览（只读）：供新建向导 / 编辑弹窗在保存前显示「将按多大窗口运行」。
  // 入参逐字段校验：`modelId` 必填且长度受限，`providerId` 可选但给了就必须是
  // 合法形状，`contextWindowTokens` 只放行 `null` 或 `[1, MAX_CONTEXT_WINDOW_TOKENS]`
  // 整数 —— 与内核 schema 同一口径，这里是进程内第一道闸。
  handle(IPC.providerResolveModelContext, async (_event, payload) => {
    const raw = requireObject(payload);
    const modelId = requireString(raw['modelId'], 'modelId', 128);
    // 控制字符在主进程就拒掉，不留给内核兜底：同文件其它 handler 都是
    // 「主进程是进程内第一道闸」的风格，这里不该比内核松一档。
    if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(modelId)) {
      throw new KernelClientError(
        'DESKTOP_PROTOCOL_ERROR',
        'modelId 含控制字符',
        {},
      );
    }
    const params: Record<string, unknown> = { modelId };
    const rawProviderId = raw['providerId'];
    if (typeof rawProviderId === 'string') {
      const trimmedProviderId = rawProviderId.trim();
      if (trimmedProviderId !== '' && trimmedProviderId !== 'stub') {
        params['providerId'] = requireProviderId(trimmedProviderId);
      }
    } else if (rawProviderId !== undefined && rawProviderId !== null) {
      params['providerId'] = requireProviderId(rawProviderId);
    }
    if (raw['contextWindowTokens'] !== undefined) {
      const value = raw['contextWindowTokens'];
      if (value !== null) {
        if (
          typeof value !== 'number' ||
          !Number.isSafeInteger(value) ||
          value < 1 ||
          value > MAX_CONTEXT_WINDOW_TOKENS
        ) {
          throw new KernelClientError(
            'DESKTOP_PROTOCOL_ERROR',
            `contextWindowTokens 必须为 null 或 [1, ${MAX_CONTEXT_WINDOW_TOKENS}] 整数`,
            {},
          );
        }
      }
      params['contextWindowTokens'] = value;
    }
    return ok(projectResolveContext(await rpc('model.resolve-context', params)));
  });

  handle(IPC.providerTest, async (_event, payload) => {
    const providerId = requireProviderId(readField(payload, 'providerId'));
    return ok(projectProviderTest(await rpc('provider.test', { providerId })));
  });

  // ---- 插件化 Provider 的四条窄通道 ----
  //
  // 每条通道一个固定动作、固定入参；没有「传方法名」的转发口。
  // 投影层逐字段重建结果，`authUrl` 在 `projectProviderAuthLogin` 里做唯一的
  // `https:` 校验 —— 只有通过校验的链接才会被交给 `shell.openExternal`。
  handle(IPC.providerProtocols, async () => {
    return ok(projectProviderProtocols(await rpc('provider.protocols.list', {})));
  });

  handle(IPC.providerAuthLogin, async (_event, payload) => {
    const raw = requireObject(payload);
    const providerId = requireAnyProviderId(raw['providerId']);
    const projected = projectProviderAuthLogin(
      await rpc('provider.auth.login', { providerId, openBrowser: false }),
    );
    let opened = projected.opened;
    if (projected.authUrl !== null) {
      // 打开失败不算错误：渲染层仍会展示「复制链接」，用户可手动打开。
      try {
        await shell.openExternal(projected.authUrl);
        opened = true;
      } catch {
        opened = false;
      }
    }
    return ok({ ...projected, opened });
  });

  handle(IPC.providerAuthCancel, async (_event, payload) => {
    const raw = requireObject(payload);
    return ok(
      projectProviderAuthCancel(
        await rpc('provider.auth.cancel', { providerId: requireAnyProviderId(raw['providerId']) }),
      ),
    );
  });

  handle(IPC.providerAuthLogout, async (_event, payload) => {
    const raw = requireObject(payload);
    return ok(
      projectProviderAuthLogout(
        await rpc('provider.auth.logout', { providerId: requireAnyProviderId(raw['providerId']) }),
      ),
    );
  });

  // ---- 外部 CLI / ACP 代理（五条固定通道，挂在 providers 下不增加顶层键）----
  handle(IPC.acpList, async () => {
    return ok(projectAcpList(await rpc('acp.list', {})));
  });

  handle(IPC.acpDetect, async () => {
    return ok(projectAcpList(await rpc('acp.detect', {})));
  });

  handle(IPC.acpProbe, async (_event, payload) => {
    const raw = requireObject(payload);
    const id = requireString(raw['id'], 'id', 64);
    return ok(projectAcpProbeResult(await rpc('acp.probe', { id })));
  });

  handle(IPC.acpSave, async (_event, payload) => {
    const raw = requireObject(payload);
    const allowed = new Set([
      'id',
      'presetId',
      'displayName',
      'enabled',
      'command',
      'args',
      'model',
      'thoughtLevel',
      'timeoutMs',
    ]);
    for (const k of Object.keys(raw)) {
      if (!allowed.has(k)) {
        throw new Error(`acpSave 含未知字段：${k}`);
      }
    }
    const id = requireString(raw['id'], 'id', 64);
    const displayName = requireString(raw['displayName'], 'displayName', 80);
    if (typeof raw['enabled'] !== 'boolean') {
      throw new Error('enabled 必须是布尔值');
    }
    const command = requireString(raw['command'], 'command', 256);
    if (!Array.isArray(raw['args']) || raw['args'].length > 32) {
      throw new Error('args 必须是 <= 32 项的字符串数组');
    }
    const args = raw['args'].map((item, idx) => requireString(item, `args[${idx}]`, 256));
    const params: Record<string, unknown> = {
      id,
      displayName,
      enabled: raw['enabled'],
      command,
      args,
    };
    if (raw['presetId'] !== undefined) {
      const presetId = requireString(raw['presetId'], 'presetId', 32);
      if (!['agy', 'claude', 'codex', 'gemini', 'opencode', 'custom'].includes(presetId)) {
        throw new Error('presetId 非法');
      }
      params['presetId'] = presetId;
    }
    if (raw['model'] !== undefined) {
      params['model'] = raw['model'] === null ? null : requireString(raw['model'], 'model', 128);
    }
    if (raw['thoughtLevel'] !== undefined) {
      params['thoughtLevel'] =
        raw['thoughtLevel'] === null ? null : requireString(raw['thoughtLevel'], 'thoughtLevel', 64);
    }
    if (raw['timeoutMs'] !== undefined) {
      const t = raw['timeoutMs'];
      if (typeof t !== 'number' || !Number.isFinite(t)) {
        throw new Error('timeoutMs 必须是有限数值');
      }
      params['timeoutMs'] = t <= 0 ? 0 : Math.max(30_000, Math.min(86_400_000, Math.round(t)));
    }
    return ok(projectAcpProbeResult(await rpc('acp.save', params)));
  });

  handle(IPC.acpRemove, async (_event, payload) => {
    const raw = requireObject(payload);
    const id = requireString(raw['id'], 'id', 64);
    return ok(projectAcpRemoveResult(await rpc('acp.remove', { id })));
  });

  // ---- 实体（本轮只读 + 创建，详情留给 T6）----
  handle(IPC.entityList, async () => ok(projectEntityList(await rpc('entity.list', {}))));

  handle(IPC.entityCreate, async (_event, payload) => {
    const raw = requireObject(payload);
    const params: Record<string, unknown> = {
      displayName: requireString(raw['displayName'], 'displayName', 80),
      persona: sanitizeEntityPersonaInput(raw['persona'], [
        'identity',
        'conduct',
        'speechStyle',
      ]),
    };
    if (raw['model'] !== undefined) {
      params['model'] = sanitizeEntityModelInput(raw['model']);
    }
    return ok(projectEntityCreate(await rpc('entity.create', params)));
  });

  // ---- 档案热编辑 ----
  //
  // 与 `entity.create` 共用同一套入参白名单（`sanitizeEntityModelInput` /
  // `sanitizeEntityPersonaInput`），差别只在「每项都可选」：界面只提交改动过的
  // 字段，未提交的由内核保持磁盘现值。这里仍然逐字段校验一遍 —— 渲染层是
  // 可以被绕过的一侧，主进程是进程内第一道闸。
  handle(IPC.entityUpdate, async (_event, payload) => {
    const raw = requireObject(payload);
    const params: Record<string, unknown> = {
      entityId: requireEntityId(raw['entityId']),
    };
    if (raw['displayName'] !== undefined) {
      params['displayName'] = requireString(raw['displayName'], 'displayName', 80);
    }
    if (raw['model'] !== undefined) {
      params['model'] = sanitizeEntityModelInput(raw['model']);
    }
    if (raw['persona'] !== undefined) {
      params['persona'] = sanitizeEntityPersonaInput(raw['persona']);
    }
    // 只数**真的有内容**的键：`model: {}` / `persona: {}` 这种空壳提交
    // 既没有语义，也不该被当成「提交了一项改动」放过去。
    const hasContent = ['displayName', 'model', 'persona'].some((key) => {
      const value = params[key];
      return typeof value === 'object' && value !== null
        ? Object.keys(value as Record<string, unknown>).length > 0
        : value !== undefined;
    });
    if (!hasContent) {
      throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', '至少需要提交一项可改内容', {});
    }
    return ok(projectEntityUpdate(await rpc('entity.update', params)));
  });

  // 实体详情（design §8.2）：主进程重新校验 entityId，再调内核，最后白名单投影。
  // 内核返回的 raw config / persona bytes 等字段不进 renderer。
  handle(IPC.entityInspect, async (_event, payload) => {
    const raw = requireObject(payload);
    const entityId = requireEntityId(raw['entityId']);
    const detail = await rpc('entity.inspect', { entityId });
    return ok({ entity: projectEntityDetail(detail) });
  });

  // ---- Phase 2-A：伙伴生命周期 ----
  //
  // 两个动作都**不可逆或强烈影响体验**，所以入参收到主进程再校验一遍：
  // `status` 只放行 active / paused（内核也会拒绝别的值，这里是第一道），
  // `entityId` 走统一的 `requireEntityId` 形状检查。

  handle(IPC.entitySetStatus, async (_event, payload) => {
    const raw = requireObject(payload);
    const entityId = requireEntityId(raw['entityId']);
    const status = raw['status'];
    if (status !== 'active' && status !== 'paused') {
      throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', 'status 只能是 active / paused', {});
    }
    const result = await rpc('entity.set-status', { entityId, status });
    return ok(projectEntityStatusChange(result));
  });

  handle(IPC.entityMarkDeleting, async (_event, payload) => {
    const raw = requireObject(payload);
    const entityId = requireEntityId(raw['entityId']);
    const result = await rpc('entity.mark-deleting', { entityId });
    return ok(projectEntityMarkDeleting(result));
  });

  // 已归档：恢复 / 彻底清除。
  //
  // 三个动作共用同一条入参形状（只有一个 `entityId`），但语义各自独立，
  // 所以是三条通道而不是一条带 `action` 参数的总线 —— 后者等于在 IPC 层
  // 重开一个通用转发口，那是 `U1` 明确要避免的东西。
  //
  // 「是否在已归档中」由内核判定（`INVALID_STATE`）：渲染层可以是被绕过的
  // 一侧，主进程这一层不复刻状态机，只做形状检查后原样转发。
  handle(IPC.entityRestore, async (_event, payload) => {
    const raw = requireObject(payload);
    const entityId = requireEntityId(raw['entityId']);
    const result = await rpc('entity.restore', { entityId });
    return ok(projectEntityRestore(result));
  });

  handle(IPC.entityPurge, async (_event, payload) => {
    const raw = requireObject(payload);
    const entityId = requireEntityId(raw['entityId']);
    const result = await rpc('entity.purge', { entityId });
    await deleteStoredAvatar(DATA_DIR, entityId).catch(() => undefined);
    await deleteEntityTraceImages(DATA_DIR, entityId).catch(() => undefined);
    return ok(projectEntityPurge(result));
  });

  // ---- 伙伴自定义头像（仅在主进程读写 <dataDir>/desktop-avatars/<entityId>.png）----
  const normalizeAvatarBufferToPng = (rawBuffer: Buffer): Uint8Array => {
    const decoded = nativeImage.createFromBuffer(rawBuffer);
    if (decoded.isEmpty()) {
      throw new KernelClientError(
        'AVATAR_INVALID_IMAGE',
        '无法识别该图片，请选择有效的 PNG / JPG / WebP 图片',
        {},
      );
    }
    const { width, height } = decoded.getSize();
    if (width <= 0 || height <= 0) {
      throw new KernelClientError('AVATAR_INVALID_IMAGE', '图片尺寸无效', {});
    }
    const side = Math.min(width, height);
    const square =
      width === height
        ? decoded
        : decoded.crop({
            x: Math.floor((width - side) / 2),
            y: Math.floor((height - side) / 2),
            width: side,
            height: side,
          });
    // 优先 256×256（Retina 清晰），若高噪点图 PNG 超过 512 KB 则自动降档到 192 / 128
    const targetSizes = side > 256 ? [256, 192, 128] : [side, 192, 128];
    for (const dim of targetSizes) {
      const scaled =
        dim < square.getSize().width
          ? square.resize({ width: dim, height: dim, quality: 'better' })
          : square;
      const png = scaled.toPNG();
      if (png.byteLength > 0 && png.byteLength <= AVATAR_MAX_PNG_BYTES) {
        return new Uint8Array(png.buffer, png.byteOffset, png.byteLength).slice();
      }
    }
    throw new KernelClientError('AVATAR_TOO_LARGE', '图片压缩后仍超过 512 KB，请换一张尺寸更小的图片', {});
  };

  handle(IPC.entityAvatarList, async () => {
    const avatars = await listStoredAvatars(DATA_DIR);
    return ok({ avatars });
  });

  handle<EntityAvatarPickView>(IPC.entityAvatarPick, async (_event, payload) => {
    const raw = payload === undefined || payload === null ? {} : requireObject(payload);
    const entityId = raw['entityId'] !== undefined ? requireEntityId(raw['entityId']) : null;
    const dialogOpts: Electron.OpenDialogOptions = {
      title: '选择伙伴头像',
      properties: ['openFile'],
      filters: [{ name: '图片文件', extensions: ['png', 'jpg', 'jpeg', 'webp', 'bmp'] }],
    };
    const picked =
      mainWindow !== null && !mainWindow.isDestroyed()
        ? await dialog.showOpenDialog(mainWindow, dialogOpts)
        : await dialog.showOpenDialog(dialogOpts);
    if (picked.canceled || picked.filePaths.length === 0) {
      return ok({ cancelled: true, bytes: null });
    }
    const filePath = picked.filePaths[0];
    if (filePath === undefined || filePath === '') {
      return ok({ cancelled: true, bytes: null });
    }
    const info = await stat(filePath).catch(() => null);
    if (info === null || !info.isFile()) {
      throw new KernelClientError('AVATAR_INVALID_IMAGE', '无法读取所选文件', {});
    }
    if (info.size <= 0 || info.size > AVATAR_MAX_SOURCE_BYTES) {
      throw new KernelClientError('AVATAR_TOO_LARGE', '图片文件超过 10 MB 上限，请换一张小一点的图片', {});
    }
    const rawBuf = await readFile(filePath);
    const pngBytes = normalizeAvatarBufferToPng(rawBuf);
    if (entityId !== null) {
      const saved = await saveStoredAvatar(DATA_DIR, entityId, pngBytes);
      return ok({ cancelled: false, bytes: saved });
    }
    return ok({ cancelled: false, bytes: pngBytes });
  });

  handle<EntityAvatarSetView>(IPC.entityAvatarSet, async (_event, payload) => {
    const raw = requireObject(payload);
    const entityId = requireEntityId(raw['entityId']);
    const rawBytes = raw['bytes'];
    if (rawBytes === null) {
      await deleteStoredAvatar(DATA_DIR, entityId);
      return ok({ entityId, hasAvatar: false, bytes: null });
    }
    if (!ArrayBuffer.isView(rawBytes)) {
      throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', 'bytes 必须是 Uint8Array 或 null', {});
    }
    if (rawBytes.byteLength === 0 || rawBytes.byteLength > AVATAR_MAX_PNG_BYTES) {
      throw new KernelClientError('AVATAR_TOO_LARGE', '头像数据体积非法或超过 512 KB 上限', {});
    }
    const buf = Buffer.from(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength);
    const pngBytes = normalizeAvatarBufferToPng(buf);
    const saved = await saveStoredAvatar(DATA_DIR, entityId, pngBytes);
    return ok({ entityId, hasAvatar: true, bytes: saved });
  });

  // ---- 对话 ----
  //
  // 内核侧 user.send 会真正组装 prompt、调模型、把回复写回 memory；
  // 这里只负责转发与投影，不掺业务判断。
  //
  // ⚠️ entity.inspect 返回的是 { entity: {...} } 信封，要剥；
  // 而 user.send / memory.read-recent 返回的是**裸对象**（见 control/index.ts）。
  // 两者形状不同，别一把梭 —— provider.get 曾因把信封整体传进投影而报
  // DESKTOP_PROTOCOL_ERROR，点编辑必崩。
  handle(IPC.userSend, async (_event, payload) => {
    const raw = requireObject(payload);
    const entityId = requireEntityId(raw['entityId']);
    const text = raw['text'];
    if (typeof text !== 'string') {
      throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', 'text 必须是字符串', {});
    }
    // 与 control 侧同一条上限，提前拦掉，避免走到内核才报
    if ([...text].length > 4096) {
      throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', '消息超过 4096 字', {});
    }
    const outcome = await rpc('user.send', { entityId, text });
    return ok(projectUserSend(outcome, 'user.send'));
  });

  handle(IPC.memoryReadRecent, async (_event, payload) => {
    const raw = requireObject(payload);
    const entityId = requireEntityId(raw['entityId']);
    const limitRaw = raw['limit'];
    const params: Record<string, unknown> = { entityId };
    if (limitRaw !== undefined && limitRaw !== null) {
      if (typeof limitRaw !== 'number' || !Number.isInteger(limitRaw) || limitRaw < 1 || limitRaw > 100) {
        throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', 'limit 必须是 1–100 的整数', {});
      }
      params['limit'] = limitRaw;
    }
    const turns = await rpc('memory.read-recent', params);
    return ok(projectChatTurns(turns, 'memory.read-recent'));
  });

  handle(IPC.chatTracesRecent, async (_event, payload) => {
    const raw = requireObject(payload);
    const entityId = requireEntityId(raw['entityId']);
    const limitRaw = raw['limit'];
    const params: Record<string, unknown> = { entityId };
    if (limitRaw !== undefined && limitRaw !== null) {
      if (typeof limitRaw !== 'number' || !Number.isInteger(limitRaw) || limitRaw < 1 || limitRaw > 100) {
        throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', 'limit 必须是 1–100 的整数', {});
      }
      params['limit'] = limitRaw;
    }
    const traces = await rpc('chat.traces.recent', params);
    return ok(projectChatTracesRecent(traces, 'chat.traces.recent'));
  });

  handle<ChatTraceImageView>(IPC.chatTraceImage, async (_event, payload) => {
    const raw = requireObject(payload);
    const entityId = requireEntityId(raw['entityId']);
    const imageIdRaw = raw['imageId'];
    if (typeof imageIdRaw !== 'string' || !isValidTraceImageId(imageIdRaw.trim())) {
      throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', 'imageId 非法', {});
    }
    const imageId = imageIdRaw.trim();
    const loaded = await readTraceImage(DATA_DIR, entityId, imageId);
    if (loaded === null) {
      return ok({ entityId, imageId, found: false, mimeType: null, bytes: null });
    }
    return ok({
      entityId,
      imageId,
      found: true,
      mimeType: loaded.mimeType,
      bytes: loaded.bytes,
    });
  });

  // ---- 群聊 & 伙伴自主活动总开关 ----
  handle(IPC.groupList, async () => {
    const res = await rpc('group.list', {});
    return ok(projectGroupList(res, 'group.list'));
  });

  handle(IPC.groupCreate, async (_event, payload) => {
    const raw = requireObject(payload);
    const name = requireNonEmptyString(raw['name'], 'name', 64);
    const memberIdsRaw = raw['memberIds'];
    if (!Array.isArray(memberIdsRaw) || memberIdsRaw.length < 1 || memberIdsRaw.length > 16) {
      throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', 'memberIds 需为 1–16 个伙伴 ID', {});
    }
    const memberIds = memberIdsRaw.map((id) => requireEntityId(id));
    const params: Record<string, unknown> = { name, memberIds };
    if (raw['maxConsecutiveTurns'] !== undefined) {
      const v = raw['maxConsecutiveTurns'];
      if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 100) {
        throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', 'maxConsecutiveTurns 需为 0（无上限）或 1–100 的整数', {});
      }
      params['maxConsecutiveTurns'] = v;
    }
    if (raw['muteWhenPlaying'] !== undefined) {
      if (typeof raw['muteWhenPlaying'] !== 'boolean') {
        throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', 'muteWhenPlaying 需为布尔值', {});
      }
      params['muteWhenPlaying'] = raw['muteWhenPlaying'];
    }
    const res = (await rpc('group.create', params)) as Record<string, unknown>;
    return ok({ room: projectGroupRoom(res['room'], 'group.create.room') });
  });

  handle(IPC.groupUpdate, async (_event, payload) => {
    const raw = requireObject(payload);
    const groupId = requireEntityId(raw['groupId']);
    const params: Record<string, unknown> = { groupId };
    if (raw['name'] !== undefined) {
      params['name'] = requireNonEmptyString(raw['name'], 'name', 64);
    }
    if (raw['memberIds'] !== undefined) {
      const memberIdsRaw = raw['memberIds'];
      if (!Array.isArray(memberIdsRaw) || memberIdsRaw.length < 1 || memberIdsRaw.length > 16) {
        throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', 'memberIds 需为 1–16 个伙伴 ID', {});
      }
      params['memberIds'] = memberIdsRaw.map((id) => requireEntityId(id));
    }
    if (raw['maxConsecutiveTurns'] !== undefined) {
      const v = raw['maxConsecutiveTurns'];
      if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 100) {
        throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', 'maxConsecutiveTurns 需为 0（无上限）或 1–100 的整数', {});
      }
      params['maxConsecutiveTurns'] = v;
    }
    if (raw['muteWhenPlaying'] !== undefined) {
      if (typeof raw['muteWhenPlaying'] !== 'boolean') {
        throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', 'muteWhenPlaying 需为布尔值', {});
      }
      params['muteWhenPlaying'] = raw['muteWhenPlaying'];
    }
    const res = (await rpc('group.update', params)) as Record<string, unknown>;
    return ok({ room: projectGroupRoom(res['room'], 'group.update.room') });
  });

  handle(IPC.groupDelete, async (_event, payload) => {
    const raw = requireObject(payload);
    const groupId = requireEntityId(raw['groupId']);
    const res = (await rpc('group.delete', { groupId })) as Record<string, unknown>;
    return ok({ groupId, deleted: res['deleted'] === true });
  });

  handle(IPC.groupMessages, async (_event, payload) => {
    const raw = requireObject(payload);
    const groupId = requireEntityId(raw['groupId']);
    const params: Record<string, unknown> = { groupId };
    if (raw['limit'] !== undefined && raw['limit'] !== null) {
      const v = raw['limit'];
      if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > 200) {
        throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', 'limit 需为 1–200 的整数', {});
      }
      params['limit'] = v;
    }
    const res = await rpc('group.messages', params);
    return ok(projectGroupMessages(res, 'group.messages'));
  });

  handle(IPC.groupSay, async (_event, payload) => {
    const raw = requireObject(payload);
    const groupId = requireEntityId(raw['groupId']);
    const text = raw['text'];
    if (typeof text !== 'string' || text.trim() === '') {
      throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', '群消息不能为空', {});
    }
    const res = (await rpc('group.post', { groupId, text })) as Record<string, unknown>;
    return ok({
      groupId,
      message: projectGroupMessage(res['message'], 'group.post.message'),
    });
  });

  handle(IPC.groupNudge, async (_event, payload) => {
    const raw = requireObject(payload);
    const groupId = requireEntityId(raw['groupId']);
    const params: Record<string, unknown> = { groupId };
    if (raw['hint'] !== undefined && raw['hint'] !== null) {
      params['hint'] = requireString(raw['hint'], 'hint', 256);
    }
    const res = (await rpc('group.nudge', params)) as Record<string, unknown>;
    return ok({ groupId, started: res['started'] === true });
  });

  handle(IPC.autonomyGet, async (_event, payload) => {
    const raw = requireObject(payload);
    const entityId = requireEntityId(raw['entityId']);
    const res = await rpc('autonomy.get', { entityId });
    return ok(projectCompanionAutonomy(res, 'autonomy.get'));
  });

  handle(IPC.autonomySet, async (_event, payload) => {
    const raw = requireObject(payload);
    const entityId = requireEntityId(raw['entityId']);
    const params: Record<string, unknown> = { entityId };
    for (const boolKey of ['enabled', 'allowGroupChat', 'allowDirectMessage', 'allowJoinGame'] as const) {
      if (raw[boolKey] !== undefined) {
        if (typeof raw[boolKey] !== 'boolean') {
          throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', `${boolKey} 需为布尔值`, {});
        }
        params[boolKey] = raw[boolKey];
      }
    }
    if (raw['intervalMinutes'] !== undefined) {
      const v = raw['intervalMinutes'];
      if (typeof v !== 'number' || !Number.isInteger(v) || v < 3 || v > 240) {
        throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', 'intervalMinutes 需为 3–240 的整数', {});
      }
      params['intervalMinutes'] = v;
    }
    for (const boundKey of ['selfScheduleMinMinutes', 'selfScheduleMaxMinutes'] as const) {
      if (raw[boundKey] !== undefined) {
        const v = raw[boundKey];
        if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > 720) {
          throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', `${boundKey} 需为 1–720 的整数`, {});
        }
        params[boundKey] = v;
      }
    }
    if (
      params['selfScheduleMinMinutes'] !== undefined &&
      params['selfScheduleMaxMinutes'] !== undefined &&
      (params['selfScheduleMinMinutes'] as number) > (params['selfScheduleMaxMinutes'] as number)
    ) {
      throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', 'selfScheduleMinMinutes 不能大于 selfScheduleMaxMinutes', {});
    }
    for (const hourKey of ['quietHoursStart', 'quietHoursEnd'] as const) {
      if (raw[hourKey] !== undefined) {
        const v = raw[hourKey];
        if (v !== null && (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 23)) {
          throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', `${hourKey} 需为 null 或 0–23`, {});
        }
        params[hourKey] = v;
      }
    }
    const res = await rpc('autonomy.set', params);
    return ok(projectCompanionAutonomy(res, 'autonomy.set'));
  });

  handle(IPC.autonomyTrigger, async (_event, payload) => {
    const raw = requireObject(payload);
    const entityId = requireEntityId(raw['entityId']);
    const res = (await rpc('autonomy.trigger', { entityId })) as Record<string, unknown>;
    return ok({
      entityId,
      triggered: res['triggered'] === true,
      ...(typeof res['status'] === 'string' ? { status: res['status'] } : {}),
      ...(typeof res['reason'] === 'string' ? { reason: res['reason'] } : {}),
    });
  });

  // ---- 玩法控制（T9）----
  //
  // 这一组是渲染进程访问玩法中间件的**唯一**入口。
  //
  // 三道闸都在：
  //   1. `handle` 内部统一 `assertTrustedSender`
  //   2. 入参逐字段校验（只认白名单字段，其余一律忽略）
  //   3. 出参经 `projection` 逐字段重建，绝不用 `{...result}` 透传
  //
  // 特别地：`identity` 的任何**值**都不会回到渲染进程。
  // 界面只需要知道「是用默认实体名还是人配过」以及「配了哪些字段名」。

  handle(IPC.playPlugins, async () => {
    // 由 `@wisp/play` 的 `play.plugins` 控制面直接给出可加入游戏插件列表，
    // 再经 `projectPlayPluginsResponse` 逐字段白名单投影为 `{ plugins: PlayPluginView[] }`。
    const listed = (await rpc('play.plugins', {})) as unknown;
    return ok<{ readonly plugins: readonly PlayPluginView[] }>(
      projectPlayPluginsResponse(listed),
    );
  });

  handle(IPC.playPresenceGet, async () => {
    const presence = await rpc('play.presence.get', {});
    return ok(projectUserPresence(presence));
  });

  handle(IPC.playPresenceReport, async (_event, payload) => {
    const raw = requireObject(payload);
    const pluginId = raw['pluginId'];
    if (typeof pluginId !== 'string' || pluginId === '' || [...pluginId].length > 128) {
      throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', 'pluginId 非法', {});
    }
    const address = raw['address'];
    if (typeof address !== 'object' || address === null || Array.isArray(address)) {
      throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', 'address 必须是对象', {});
    }

    // 地址字段只接受基本类型；嵌套/函数/undefined 一律拒绝
    const cleanAddress: Record<string, string | number | boolean> = {};
    for (const [k, v] of Object.entries(address as Record<string, unknown>)) {
      if ([...k].length > 64) {
        throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', `address 字段名过长：${k}`, {});
      }
      if (typeof v === 'string') cleanAddress[k] = v.slice(0, 256);
      else if (typeof v === 'number' && Number.isFinite(v)) cleanAddress[k] = v;
      else if (typeof v === 'boolean') cleanAddress[k] = v;
      else throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', `address.${k} 类型不支持`, {});
    }

    const presence = await rpc('play.presence.report', {
      pluginId,
      address: cleanAddress,
    });
    return ok(projectUserPresence(presence));
  });

  handle(IPC.playPresenceClear, async () => {
    const presence = await rpc('play.presence.clear', {});
    return ok(projectUserPresence(presence));
  });

  handle(IPC.playStatus, async (_event, payload) => {
    const raw = requireObject(payload);
    const entityId = requireEntityId(raw['entityId']);

    // 拼一份「该实体在每个游戏里的状态」。
    //
    // 两步：`saves.list` 给出有哪些存档与状态；要拿身份字段名得逐个 `play.inspect`。
    // 只用 `saves.list` 是不够的——它不回身份信息。
    const savesRaw = (await rpc('play.saves.list', { entityId })) as unknown;
    const presenceRaw = (await rpc('play.presence.get', {})) as unknown;

    const savesRoot =
      typeof savesRaw === 'object' && savesRaw !== null
        ? (savesRaw as Record<string, unknown>)
        : {};
    const saveList = Array.isArray(savesRoot['saves']) ? (savesRoot['saves'] as unknown[]) : [];

    const inspected: unknown[] = [];
    for (const s of saveList) {
      if (typeof s !== 'object' || s === null) continue;
      const rec = s as Record<string, unknown>;
      const saveKey = rec['saveKey'];
      if (typeof saveKey !== 'string') continue;
      try {
        const detail = (await rpc('play.inspect', { entityId, saveKey })) as unknown;
        inspected.push({ ...(rec as Record<string, unknown>), detail });
      } catch {
        // 单个存档读失败不该让整个面板空白
        inspected.push(rec);
      }
    }

    const games = buildPlayStatus({ saves: inspected }, presenceRaw, entityId);
    return ok(projectEntityPlayStatus({ entityId, games: games as unknown[] }));
  });

  handle(IPC.playJoin, async (_event, payload) => {
    const raw = requireObject(payload);
    const entityId = requireEntityId(raw['entityId']);
    const pluginIdRaw = raw['pluginId'];
    if (
      pluginIdRaw !== undefined &&
      pluginIdRaw !== null &&
      (typeof pluginIdRaw !== 'string' || pluginIdRaw.length === 0 || [...pluginIdRaw].length > 128)
    ) {
      throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', 'pluginId 必须是 1..128 字符串或省略', {});
    }
    const resRaw = (await rpc('play.join', {
      entityId,
      useKnownWorld: true,
      ...(typeof pluginIdRaw === 'string' ? { pluginId: pluginIdRaw } : {}),
    })) as unknown;
    const res =
      resRaw !== null && typeof resRaw === 'object' ? (resRaw as Record<string, unknown>) : {};
    if (res['ok'] !== true) {
      const reason = typeof res['reason'] === 'string' ? res['reason'] : 'join-failed';
      const detail = typeof res['detail'] === 'string' && res['detail'].trim() !== '' ? res['detail'].trim() : '';
      const friendly =
        reason === 'no-known-world'
          ? '还没有可进入的世界，请先在「世界」页面填写服务器地址并点击「告诉实体我在这里」'
          : reason === 'already-in-world'
            ? '这位伙伴已经在世界里了'
            : reason === 'username-required'
              ? '这位伙伴还没有可用的游戏内角色名，可以在对话里让它自己起名进服'
              : reason === 'identity-missing'
                ? '这位伙伴缺少该游戏的身份配置，请先配置或在对话中引导加入'
                : reason === 'plugin-not-active' || reason === 'not-joinable' || reason === 'plugin-not-joinable'
                  ? '对应的游玩插件未启用或未就绪'
                  : reason === 'entity-deleting'
                    ? '归档中的伙伴不能进入世界'
                    : detail !== ''
                      ? detail
                      : `进入世界失败（${reason}）`;
      throw new KernelClientError('PLAY_JOIN_FAILED', friendly, { reason });
    }
    return ok({
      ok: true,
      pluginId: typeof res['pluginId'] === 'string' ? res['pluginId'] : null,
      worldLabel: typeof res['worldLabel'] === 'string' ? res['worldLabel'] : null,
    });
  });

  handle(IPC.playLeave, async (_event, payload) => {
    const raw = requireObject(payload);
    const entityId = requireEntityId(raw['entityId']);
    const reasonRaw = raw['reason'];
    if (reasonRaw !== undefined && reasonRaw !== null && typeof reasonRaw !== 'string') {
      throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', 'reason 必须是非空字符串或省略', {});
    }
    await rpc('play.leave', {
      entityId,
      ...(typeof reasonRaw === 'string' ? { reason: reasonRaw.slice(0, 256) } : {}),
    });
    return ok({ ok: true });
  });

  // ---- Phase 2-A：我的游戏账号 ----
  //
  // 「我在某个游戏里叫什么名字」—— 路由层靠它区分用户的游戏内发言与路人发言。
  //
  // ⚠️ 三条内核通道的返回形状**各不相同**（见 `src/play/control.ts`）：
  //   - `play.profile.list`   → `{ accounts: [...] }`（全量）
  //   - `play.profile.set`    → `{ ok, pluginId, account, addedAt }`（**单条**，无列表）
  //   - `play.profile.remove` → `{ ok, removed }`（**只有布尔**，连条目都没有）
  //
  // 所以**不能**把 set / remove 的返回直接喂给 `projectPlayProfiles` ——
  // 那会因缺 `accounts` 而投影成空列表，用户刚存的账号在界面上直接消失。
  // 统一做法：写操作只校验结果，然后**重新拉一次 list** 拿权威全量。

  handle(IPC.playProfileList, async () => ok(projectPlayProfiles(await rpc('play.profile.list', {}))));

  handle(IPC.playProfileSet, async (_event, payload) => {
    const raw = requireObject(payload);
    const pluginId = raw['pluginId'];
    if (typeof pluginId !== 'string' || pluginId.length === 0 || pluginId.length > 128) {
      throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', 'pluginId 必须是 1..128 字符串', {});
    }
    const account = raw['account'];
    // ⚠️ 长度按 **code points** 判，与投影层 `asString` 的口径一致。
    //
    // 用 `.length`（UTF-16 码元）会在代理对上岔开：一个 emoji 算 2 个码元
    // 但只有 1 个 code point。界面的 `maxlength=128` 是码元口径，
    // 于是「含 emoji 的昵称」能从 UI 存进来，回读时却被投影层判超长抛错 ——
    // 整张账号卡片报错，用户看不出为什么。
    if (typeof account !== 'string' || account.trim().length === 0 || [...account].length > 128) {
      throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', 'account 必须是 1..128 的非空字符串', {});
    }
    const noteRaw = raw['note'];
    if (noteRaw !== undefined && noteRaw !== null && typeof noteRaw !== 'string') {
      throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', 'note 必须是字符串或省略', {});
    }
    // note 超长**明确报错**而不是静默 slice：静默截断会让用户以为存上了，
    // 实际尾部丢了，而且他再也看不到自己写的内容。
    const note = typeof noteRaw === 'string' ? noteRaw : undefined;
    if (note !== undefined && [...note].length > 256) {
      throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', 'note 不能超过 256 个字符', {});
    }
    await rpc('play.profile.set', {
      pluginId,
      account,
      ...(note === undefined ? {} : { note }),
    });
    // 写操作返回的是单条记录，界面要的是全量 → 回读
    return ok(projectPlayProfiles(await rpc('play.profile.list', {})));
  });

  handle(IPC.playProfileRemove, async (_event, payload) => {
    const raw = requireObject(payload);
    const pluginId = raw['pluginId'];
    if (typeof pluginId !== 'string' || pluginId.length === 0 || pluginId.length > 128) {
      throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', 'pluginId 必须是 1..128 字符串', {});
    }
    await rpc('play.profile.remove', { pluginId });
    // remove 只回 `{ ok, removed }`，同样回读全量
    return ok(projectPlayProfiles(await rpc('play.profile.list', {})));
  });

  // ---- Phase 2-B-1：世界功能笔记（只读） ----

  handle(IPC.playNotesList, async (_event, payload) => {
    const raw = requireObject(payload);
    const entityId = requireEntityId(raw['entityId']);
    const result = (await rpc('play.notes.list', { entityId })) as unknown;
    return ok(projectWorldNotes(result));
  });

  // ---- Phase 2-B-2：实时状态槽（只读） ----

  handle(IPC.playStateGet, async (_event, payload) => {
    const raw = requireObject(payload);
    const entityId = requireEntityId(raw['entityId']);
    const result = (await rpc('play.state.get', { entityId })) as unknown;
    return ok(projectPlayState(result, Date.now()));
  });

  // ---- 实体级游玩配置 ----

  handle(IPC.playEntityConfigList, async (_event, payload) => {
    const raw = requireObject(payload);
    const entityId = requireEntityId(raw['entityId']);
    const result = (await rpc('play.entity-config.list', { entityId })) as unknown;
    return ok(projectPlayEntityConfigList(result));
  });

  handle(IPC.playEntityConfigSet, async (_event, payload) => {
    const raw = requireObject(payload);
    const entityId = requireEntityId(raw['entityId']);
    const pluginId = requireNonEmptyString(raw['pluginId'], 'pluginId');
    // 复用插件配置抽屉同一套入参闸（深度 / 键数 / 字符串 / 总字节）。
    // 自己写一个「只看顶层原型」的宽松校验是不够的：渲染进程可以借这条通道
    // 塞进任意体积或超深的配置，落盘成功后投影侧又会因超深而抛错 ——
    // 那时数据已经写进去了，报错却像「未提交」。
    const config = requirePluginConfig(raw['config']);
    const result = (await rpc('play.entity-config.set', {
      entityId,
      pluginId,
      config,
    })) as unknown;
    return ok(projectPlayEntityConfigSet(result));
  });

  // ---- Phase 2-B-1：记忆 v2 检视与撤回 ----
  //
  // 三条 list 合并成一条 `memory.overview` 通道：界面一次重绘需要三张表，
  // 分三次往返会让「记忆页签」打开时闪三次。
  //
  // 注意这里**并发**发三个 rpc 而不是串行 —— 它们互不依赖。

  handle(IPC.memoryOverview, async (_event, payload) => {
    const raw = requireObject(payload);
    const entityId = requireEntityId(raw['entityId']);
    const limit = optionalLimit(raw['limit']);
    const [profile, episodes, facts, inspect] = await Promise.all([
      rpc('memory.profile.list', limit === null ? { entityId } : { entityId, limit }),
      rpc('memory.episodes.list', limit === null ? { entityId } : { entityId, limit }),
      rpc('memory.facts.list', limit === null ? { entityId } : { entityId, limit }),
      rpc('memory.inspect', { entityId }),
    ]);
    return ok(buildMemoryOverview(profile, episodes, facts, inspect));
  });

  handle(IPC.memoryRetract, async (_event, payload) => {
    const raw = requireObject(payload);
    const entityId = requireEntityId(raw['entityId']);
    const kind = raw['kind'];
    if (kind !== 'fact' && kind !== 'episode' && kind !== 'profile') {
      throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', 'kind 只能是 fact / episode / profile', {});
    }
    const id = raw['id'];
    if (typeof id !== 'string' || id === '' || id.length > 128) {
      throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', 'id 必须是 1..128 的非空字符串', {});
    }
    const result = (await rpc('memory.retract', { entityId, kind, id })) as {
      retracted?: unknown;
      reason?: unknown;
    };
    const reason =
      result.reason === 'not-found' || result.reason === 'already-retracted' || result.reason === 'ok'
        ? result.reason
        : null;
    return ok({ retracted: result.retracted === true, reason });
  });

  handle(IPC.memoryFilter, async (_event, payload) => {
    const raw = requireObject(payload);
    const entityId = requireEntityId(raw['entityId']);
    const query = raw['query'];
    if (typeof query !== 'string' || query.trim() === '' || [...query].length > 512) {
      throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', 'query 必须是 1..512 的非空字符串', {});
    }
    const result = (await rpc('memory.filter', { entityId, query })) as unknown;
    return ok(projectMemoryFilter(result));
  });

  // ---- 桌面 / 内核 ----
  handle(IPC.desktopStatus, async () => {
    if (kernel !== null && kernel.lifecycle === 'ready' && !statusInFlight) {
      await pollStatus();
    }
    return ok(snapshot());
  });

  handle(IPC.desktopRestart, async () => ok(await restartKernel()));

  // ---- 一体化顶栏：主题联动原生窗口配色 ----
  //
  // 入参只接受 `'light' | 'dark'` 这种**语义值**，配色表只在主进程持有。
  // 不让渲染层传 hex —— 那等于把「给主进程设任意样式」的能力交给页面。
  handle(IPC.desktopSetTitlebarTheme, async (_event, payload) => {
    const raw = requireObject(payload);
    const theme = requireThemeMode(raw['theme']);
    currentTitlebarTheme = theme;
    const cfg = TITLEBAR_THEME[theme];
    for (const window of [mainWindow, mindWindow]) {
      if (window === null || window.isDestroyed()) continue;
      window.setBackgroundColor(cfg.backgroundColor);
      // 离屏/无窗口控制区的环境下 `setTitleBarOverlay` 可能不存在或不支持，
      // 兜底吞掉：顶栏主题是装饰性增强，不该把 IPC 变成失败。
      if (process.platform === 'win32' && typeof window.setTitleBarOverlay === 'function') {
        try {
          window.setTitleBarOverlay({
            color: cfg.overlayColor,
            symbolColor: cfg.symbolColor,
            height: TITLEBAR_HEIGHT,
          });
        } catch {
          /* 该平台/渲染模式不支持覆盖层配色，保持原样即可 */
        }
      }
    }
    return ok({ theme });
  });

  handle<MindWindowOpenView>(IPC.desktopOpenMindWindow, async (_event, payload) => {
    const raw = payload === undefined || payload === null ? {} : requireObject(payload);
    const entityIdRaw = raw['entityId'];
    const entityId =
      entityIdRaw === undefined || entityIdRaw === null || entityIdRaw === ''
        ? null
        : requireEntityId(entityIdRaw);
    return ok(openMindPopoutWindow(entityId));
  });

  handle<MindWindowPinView>(IPC.desktopSetWindowPin, async (_event, payload) => {
    const raw = requireObject(payload);
    if (typeof raw['pinned'] !== 'boolean') {
      throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', 'pinned 必须是布尔值', {});
    }
    mindWindowPinned = raw['pinned'];
    if (mindWindow !== null && !mindWindow.isDestroyed()) {
      mindWindow.setAlwaysOnTop(mindWindowPinned, 'floating');
    }
    return ok({ pinned: mindWindowPinned });
  });

  handle(IPC.kernelHalt, async (_event, payload) => {
    const reason =
      typeof payload === 'object' && payload !== null
        ? (payload as Record<string, unknown>)['reason']
        : undefined;
    if (reason !== undefined && reason !== null && typeof reason !== 'string') {
      throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', 'reason 非法', {});
    }
    const params = typeof reason === 'string' ? { reason: [...reason].slice(0, 256).join('') } : {};
    const result = projectHalt(await rpc('kernel.halt', params));
    await pollStatus();
    return ok(result);
  });

  handle(IPC.kernelResume, async () => {
    const result = projectResume(await rpc('kernel.resume', {}));
    await pollStatus();
    return ok(result);
  });

  // ---- 插件管理（Wave 4 T4.2）----
  //
  // 四条固定通道，入参逐字段校验，出参经 `projectPluginList` / `projectPluginMutation`
  // 逐字段重建，确保无路径/密钥泄漏、无通用 RPC 透传。
  handle(IPC.pluginsList, async () => {
    const listed = await rpc('plugins.list', {});
    return ok(projectPluginList(listed));
  });

  handle(IPC.pluginsEnable, async (_event, payload) => {
    const raw = requireObject(payload);
    const pkg = requirePluginPackage(raw['package']);
    const result = await rpc('plugins.enable', { package: pkg });
    return ok(projectPluginMutation(result, 'plugins.enable'));
  });

  handle(IPC.pluginsDisable, async (_event, payload) => {
    const raw = requireObject(payload);
    const pkg = requirePluginPackage(raw['package']);
    const result = await rpc('plugins.disable', { package: pkg });
    return ok(projectPluginMutation(result, 'plugins.disable'));
  });

  handle(IPC.pluginsConfigure, async (_event, payload) => {
    const raw = requireObject(payload);
    const pkg = requirePluginPackage(raw['package']);
    const config = requirePluginConfig(raw['config']);
    const result = await rpc('plugins.configure', { package: pkg, config });
    return ok(projectPluginMutation(result, 'plugins.configure'));
  });

  // ---- Phase 2-A：运行监控 ----

  handle(IPC.kernelMetrics, async () => ok(projectKernelMetrics(await rpc('kernel.metrics', {}))));

  handle(IPC.kernelQuota, async (_event, payload) => {
    const raw = requireObject(payload);
    const entityIdRaw = raw['entityId'];
    // entityId 可选：给了就必须长得像实体 id；不给就是全局维度
    const params =
      entityIdRaw === undefined || entityIdRaw === null
        ? {}
        : { entityId: requireEntityId(entityIdRaw) };
    return ok(projectQuotaSnapshot(await rpc('quota.inspect', params)));
  });

  // ---- 诊断开关（推理过程采集）----
  //
  // 两条固定通道。`setDiagnostics` 的入参在这里**严格**收敛：
  // 只接受 `{ captureReasoning: boolean }`，多一个键或类型不对都拒绝。
  // 不在这里做「宽容转换」—— 界面传错类型时必须看得见错误，
  // 否则会变成「点了没反应」。
  handle(IPC.kernelDiagnosticsGet, async () => {
    return ok(projectKernelDiagnostics(await rpc('kernel.diagnostics.get', {})));
  });

  handle(IPC.kernelDiagnosticsSet, async (_event, payload) => {
    const raw = requireObject(payload);
    for (const key of Object.keys(raw)) {
      if (key !== 'captureReasoning') {
        throw new KernelClientError(
          'DESKTOP_PROTOCOL_ERROR',
          `diagnostics.set 不接受字段：${key}`,
          { field: key },
        );
      }
    }
    const value = raw['captureReasoning'];
    if (typeof value !== 'boolean') {
      throw new KernelClientError(
        'DESKTOP_PROTOCOL_ERROR',
        'captureReasoning 必须是布尔值',
        { field: 'captureReasoning' },
      );
    }
    const projected = projectKernelDiagnostics(
      await rpc('kernel.diagnostics.set', { captureReasoning: value }),
    );
    statusMutationEpoch += 1;
    if (cachedKernelView !== null) {
      cachedKernelView = { ...cachedKernelView, diagnostics: projected };
      pushState();
    }
    if (statusPollPromise !== null) {
      await statusPollPromise;
    }
    // 刷新桌面快照：`kernel.status.diagnostics` 与这次 set 必须一致，
    // 否则控制台在下次轮询时会把复选框翻回旧值。
    await pollStatus();
    return ok(projected);
  });
}


// ---------------------------------------------------------------------------
// 玩法控制（T9）的辅助
// ---------------------------------------------------------------------------
//
// `buildPlayStatus` 已迁到 `projection.ts`（由 `projection.js` 导入）。
// 迁出的理由：`main.ts` 直接 import Electron 运行时，纯 Node 测试导入不了，
// 那份「从 detail.worlds[] 汇总 joinCount / lastJoinResult」的逻辑就没法实测。
// **不要在这里再放一份副本** —— 两份会立刻漂移（E10 有断言盯着这一点）。


function requireObject(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', '参数必须是对象', {});
  }
  return value as Record<string, unknown>;
}

/**
 * `model` 子对象的主进程白名单（`entity.create` 与 `entity.update` 共用）。
 *
 * 抽出来是因为这段校验最长也最容易被改漏：以前它是内联在 `entityCreate`
 * 一个 handler 里的 70 行，加第二处调用点时极易复制走样。现在只有一份。
 *
 * 只放行 `providerId` / `modelId` / `params`，`params` 再按五个键逐个校验
 * 类型与范围，最后交叉检查 `maxOutputTokens < contextWindowTokens`。
 * 内核还会再走一遍严格 schema —— 这里是进程内的第一道闸，不是唯一一道。
 */
function sanitizeEntityModelInput(value: unknown): Record<string, unknown> {
  const modelRaw = requireObject(value);
  const model: Record<string, unknown> = {};
  if (modelRaw['providerId'] !== undefined) {
    model['providerId'] = requireProviderId(modelRaw['providerId']);
  }
  if (modelRaw['modelId'] !== undefined) {
    model['modelId'] = requireString(modelRaw['modelId'], 'model.modelId', 128);
  }
  // params 之前被这里丢弃，导致界面无法设置 contextWindowTokens 等参数，
  // 在旧版默认 8192 口径下人格稍大就会撞上限报 CONTEXT_BUDGET_FAILURE。
  // 只放行已知字段并逐个校验数字/正整数/有限范围，内核还会再走一遍严格 schema 校验。
  if (modelRaw['params'] !== undefined) {
    const paramsRaw = requireObject(modelRaw['params']);
    const allowed = new Set([
      'temperature',
      'topP',
      'maxOutputTokens',
      'contextWindowTokens',
      'timeoutMs',
      ...REASONING_EFFORT_PARAM_KEYS,
    ]);
    const cleanedParams: Record<string, unknown> = {};
    for (const key of Object.keys(paramsRaw)) {
      if (!allowed.has(key)) {
        throw new KernelClientError(
          'DESKTOP_PROTOCOL_ERROR',
          `model.params 含未知字段：${key}`,
          {},
        );
      }
    }
    const failParam = (msg: string): never => {
      throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', msg, {});
    };
    if (paramsRaw['temperature'] !== undefined) {
      const v = paramsRaw['temperature'];
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 2) {
        failParam('model.params.temperature 必须为 [0, 2] 有限数字');
      }
      cleanedParams['temperature'] = v;
    }
    if (paramsRaw['topP'] !== undefined) {
      const v = paramsRaw['topP'];
      if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0 || v > 1) {
        failParam('model.params.topP 必须为 (0, 1] 有限数字');
      }
      cleanedParams['topP'] = v;
    }
    if (paramsRaw['maxOutputTokens'] !== undefined) {
      const v = paramsRaw['maxOutputTokens'];
      if (
        v !== null &&
        (typeof v !== 'number' ||
          !Number.isSafeInteger(v) ||
          v < 1 ||
          v > MAX_OUTPUT_TOKENS_LIMIT)
      ) {
        failParam(`model.params.maxOutputTokens 必须为 null 或 [1, ${MAX_OUTPUT_TOKENS_LIMIT}] 整数`);
      }
      cleanedParams['maxOutputTokens'] = v;
    }
    if (paramsRaw['contextWindowTokens'] !== undefined) {
      const v = paramsRaw['contextWindowTokens'];
      // `null` = 自动跟随模型（与内核契约一致）；正整数 = 手动覆盖。
      // 上界引用内核单一常量源，不再各自写死 131072。
      if (
        v !== null &&
        (typeof v !== 'number' ||
          !Number.isSafeInteger(v) ||
          v < 1 ||
          v > MAX_CONTEXT_WINDOW_TOKENS)
      ) {
        failParam(
          `model.params.contextWindowTokens 必须为 null 或 [1, ${MAX_CONTEXT_WINDOW_TOKENS}] 整数`,
        );
      }
      cleanedParams['contextWindowTokens'] = v;
    }
    if (paramsRaw['timeoutMs'] !== undefined) {
      const v = paramsRaw['timeoutMs'];
      if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1 || v > 120_000) {
        failParam('model.params.timeoutMs 必须为 [1, 120000] 整数');
      }
      cleanedParams['timeoutMs'] = v;
    }
    for (const effortKey of REASONING_EFFORT_PARAM_KEYS) {
      if (paramsRaw[effortKey] !== undefined) {
        const v = paramsRaw[effortKey];
        if (
          v !== null &&
          (typeof v !== 'string' ||
            !(REASONING_EFFORT_VALUES as readonly string[]).includes(v))
        ) {
          failParam(`model.params.${effortKey} 必须为 null 或 none/low/medium/high/max`);
        }
        cleanedParams[effortKey] = v;
      }
    }
    // 两个键都显式给了**数字**才校验大小关系；只给一个、或任一为 `null`
    // （自动窗口 / 不指定输出）时由内核在合并并解析出有效窗口后校验
    // （例如只把 contextWindowTokens 调小，也要拿现有的 maxOutputTokens 复核）。
    if (
      typeof cleanedParams['maxOutputTokens'] === 'number' &&
      typeof cleanedParams['contextWindowTokens'] === 'number' &&
      cleanedParams['maxOutputTokens'] >= cleanedParams['contextWindowTokens']
    ) {
      failParam('model.params.maxOutputTokens 必须小于 contextWindowTokens');
    }
    model['params'] = cleanedParams;
  }
  return model;
}

/**
 * `persona` 子对象的主进程白名单（`entity.create` 与 `entity.update` 共用）。
 *
 * 与 model 的区别：这里**不改可选性** —— 由调用方决定哪些键必填
 * （创建时前三份必填，更新时都可选）。本函数只做「键白名单 + 字符串校验」。
 */
function sanitizeEntityPersonaInput(
  value: unknown,
  required: readonly string[] = [],
): Record<string, unknown> {
  const personaRaw = requireObject(value);
  const allowed = ['identity', 'conduct', 'speechStyle', 'relationships'];
  for (const key of Object.keys(personaRaw)) {
    if (!allowed.includes(key)) {
      throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', `persona 含未知字段：${key}`, {});
    }
  }
  const persona: Record<string, unknown> = {};
  for (const key of allowed) {
    const field = personaRaw[key];
    if (field === undefined) {
      if (required.includes(key)) {
        throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', `参数非法：persona.${key}`, {});
      }
      continue;
    }
    persona[key] = requireLongString(field, `persona.${key}`);
  }
  return persona;
}

function readField(payload: unknown, field: string): unknown {
  if (typeof payload === 'string') return payload;
  if (typeof payload === 'object' && payload !== null) {
    return (payload as Record<string, unknown>)[field];
  }
  return undefined;
}

function requireLongString(value: unknown, field: string): string {
  if (typeof value !== 'string' || [...value].length > 65_536) {
    throw new KernelClientError('DESKTOP_PROTOCOL_ERROR', `参数非法：${field}`, {});
  }
  return value;
}

void mkdir;
void REPO_ROOT;
void shell;
