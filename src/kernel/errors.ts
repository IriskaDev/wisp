/**
 * 稳定错误码（design.md §4.5 末尾「稳定错误映射」）。
 *
 * JSON-RPC 数值码只是传输层投影；`data.code` 才是可断言的精确字符串。
 * 任何验收都按 `data.code` 断言，不靠「捕到任意异常就算通过」。
 */

export const RPC_CODE = {
  INVALID_REQUEST: -32600,
  INVALID_PARAMS: -32602,
  METHOD_NOT_FOUND: -32601,
  INTERNAL: -32603,
  KERNEL_HALTED: -32001,
  QUOTA_EXHAUSTED: -32002,
  WAIT_SLOT: -32003,
  ENTITY: -32004,
  CONTEXT_BUDGET: -32005,
  FORMAT: -32006,
  STATE: -32007,
  /** 提供商配置类（design.md §4.4；未占用既有数值常量）。 */
  PROVIDER: -32008,
  /** 密钥类。 */
  SECRET: -32009,
  /** 提供商网络探测类。 */
  PROVIDER_NETWORK: -32010,
} as const;

/** 错误码 → JSON-RPC 数值码。未列出的走 INTERNAL。 */
const RPC_BY_CODE: Readonly<Record<string, number>> = {
  INVALID_PARAMS: RPC_CODE.INVALID_PARAMS,
  INVALID_REQUEST: RPC_CODE.INVALID_REQUEST,
  /** JSON 文本本身不可解析（P1-6：不再借用未注册的键名）。 */
  INVALID_JSON: RPC_CODE.INVALID_REQUEST,
  METHOD_NOT_FOUND: RPC_CODE.METHOD_NOT_FOUND,
  /**
   * 内核配置项取值非法（如环境变量 `WISP_CAPTURE_REASONING` 写了个拼不对的值）。
   *
   * 单独给一个码而不是复用 `INVALID_PARAMS`：前者是**启动期**的静态配置错误，
   * 后者是**请求期**的入参错误，排障时两者该被区分开。
   */
  INVALID_CONFIG: RPC_CODE.INVALID_PARAMS,
  /** 当前状态不允许该操作（如环境变量已锁定诊断开关后仍试图热改）。 */
  INVALID_STATE: RPC_CODE.STATE,

  KERNEL_HALTED: RPC_CODE.KERNEL_HALTED,
  KERNEL_NOT_READY: RPC_CODE.KERNEL_HALTED,
  KERNEL_STOPPING: RPC_CODE.KERNEL_HALTED,
  KERNEL_FAULTED: RPC_CODE.KERNEL_HALTED,

  QUOTA_EXHAUSTED: RPC_CODE.QUOTA_EXHAUSTED,

  WAIT_SLOT_OCCUPIED: RPC_CODE.WAIT_SLOT,
  MID_TURN_QUEUE_FULL: RPC_CODE.WAIT_SLOT,
  REQUEST_TIMEOUT: RPC_CODE.WAIT_SLOT,

  ENTITY_UNAVAILABLE: RPC_CODE.ENTITY,
  ENTITY_ID_CONFLICT: RPC_CODE.ENTITY,
  ENTITY_NOT_FOUND: RPC_CODE.ENTITY,
  TASK_DISABLED: RPC_CODE.ENTITY,

  CONTEXT_BUDGET_FAILURE: RPC_CODE.CONTEXT_BUDGET,

  FORMAT_FAILURE: RPC_CODE.FORMAT,
  USER_RESPONSE_REQUIRED: RPC_CODE.FORMAT,

  STATE_WRITE_FAILED: RPC_CODE.STATE,
  STATE_CORRUPT: RPC_CODE.STATE,
  LEDGER_CORRUPT: RPC_CODE.STATE,
  MEMORY_WORKER_UNAVAILABLE: RPC_CODE.STATE,
  TRANSCRIPT_WRITE_FAILED: RPC_CODE.STATE,

  KERNEL_LOCKED: RPC_CODE.INTERNAL,
  POLICY_MISMATCH: RPC_CODE.INVALID_PARAMS,
  UNAUTHORIZED: RPC_CODE.INVALID_REQUEST,

  // ---- 提供商配置（-32008） ----
  PROVIDER_NOT_FOUND: RPC_CODE.PROVIDER,
  PROVIDER_NAME_CONFLICT: RPC_CODE.PROVIDER,
  PROVIDER_VERSION_CONFLICT: RPC_CODE.PROVIDER,
  PROVIDER_IN_USE: RPC_CODE.PROVIDER,
  PROVIDER_STORE_CORRUPT: RPC_CODE.PROVIDER,
  PROVIDER_STORE_WRITE_FAILED: RPC_CODE.PROVIDER,
  // 插件化 Provider：让桌面端/CLI 能按数值码区分「插件没启用」与「配置有问题」，
  // 否则这些新诊断全落到 INTERNAL，与既有 PROVIDER_* 家族口径不一致。
  PROVIDER_PLUGIN_MANAGED: RPC_CODE.PROVIDER,
  PROVIDER_PLUGIN_INACTIVE: RPC_CODE.PROVIDER,
  PROVIDER_PROTOCOL_UNSUPPORTED: RPC_CODE.PROVIDER,
  PROVIDER_UNSUPPORTED: RPC_CODE.PROVIDER,
  PROVIDER_ID_CONFLICT: RPC_CODE.PROVIDER,
  PROVIDER_AUTH_URL_INVALID: RPC_CODE.PROVIDER,
  PROVIDER_MODELS_FAILED: RPC_CODE.PROVIDER_NETWORK,
  PROVIDER_PROBE_TIMEOUT: RPC_CODE.PROVIDER_NETWORK,

  // ---- 密钥（-32009） ----
  SECRET_NOT_CONFIGURED: RPC_CODE.SECRET,
  SECRET_PERMISSIONS_UNSAFE: RPC_CODE.SECRET,
  SECRET_PERMISSION_SETUP_FAILED: RPC_CODE.SECRET,
  SECRET_STORE_CORRUPT: RPC_CODE.SECRET,
  SECRET_STORE_WRITE_FAILED: RPC_CODE.SECRET,

  // ---- 密钥输入（-32602：字段校验类） ----
  SECRET_INVALID: RPC_CODE.INVALID_PARAMS,
  SECRET_ACK_REQUIRED: RPC_CODE.INVALID_PARAMS,

  // ---- 提供商配置输入（-32602） ----
  PROVIDER_URL_INVALID: RPC_CODE.INVALID_PARAMS,
  PROVIDER_MODELS_PATH_INVALID: RPC_CODE.INVALID_PARAMS,

  // ---- 网络探测（-32010） ----
  PROVIDER_AUTH_FAILED: RPC_CODE.PROVIDER_NETWORK,
  PROVIDER_MODELS_NOT_FOUND: RPC_CODE.PROVIDER_NETWORK,
  PROVIDER_RATE_LIMITED: RPC_CODE.PROVIDER_NETWORK,
  PROVIDER_HTTP_FAILED: RPC_CODE.PROVIDER_NETWORK,
  PROVIDER_MODELS_NON_JSON: RPC_CODE.PROVIDER_NETWORK,
  PROVIDER_MODELS_INVALID_SCHEMA: RPC_CODE.PROVIDER_NETWORK,
  PROVIDER_RESPONSE_TOO_LARGE: RPC_CODE.PROVIDER_NETWORK,
  PROVIDER_TIMEOUT: RPC_CODE.PROVIDER_NETWORK,
  PROVIDER_NETWORK_FAILED: RPC_CODE.PROVIDER_NETWORK,
  PROVIDER_REDIRECT_REJECTED: RPC_CODE.PROVIDER_NETWORK,
  PROVIDER_PROBE_BUSY: RPC_CODE.PROVIDER_NETWORK,
  PROVIDER_CONFIG_CHANGED: RPC_CODE.PROVIDER_NETWORK,
};

export class WispError extends Error {
  readonly code: string;
  readonly rpcCode: number;
  readonly data: Record<string, unknown>;

  constructor(
    code: string,
    message: string,
    data: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'WispError';
    this.code = code;
    this.rpcCode = RPC_BY_CODE[code] ?? RPC_CODE.INTERNAL;
    this.data = { ...data, code };
  }
}

const internalCapturedReasoning = new WeakMap<WispError, string>();

/**
 * 将网关失败态采集的推理片段挂在内部 WeakMap 上，绝不放进可 JSON 序列化的 `data`。
 *
 * `WispError.data` 会通过 Control JSON-RPC 直接外发；原始思考片段只允许写入
 * 实体本地转录，禁止经由控制面或 RPC 错误包回流到 UI / 外部客户端。
 */
export function attachInternalCapturedReasoning(
  err: WispError,
  reasoning: string | null | undefined,
): WispError {
  if (typeof reasoning === 'string' && reasoning !== '') {
    internalCapturedReasoning.set(err, reasoning);
  }
  return err;
}

export function readInternalCapturedReasoning(err: unknown): string | null {
  if (!(err instanceof WispError)) return null;
  return internalCapturedReasoning.get(err) ?? null;
}

export function isWispError(err: unknown): err is WispError {
  return err instanceof WispError;
}

export function errorCode(err: unknown): string {
  if (isWispError(err)) return err.code;
  return 'INTERNAL';
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

/** 断言式抛错，减少样板。 */
export function fail(
  code: string,
  message: string,
  data?: Record<string, unknown>,
): never {
  throw new WispError(code, message, data);
}
