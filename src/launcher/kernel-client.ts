/**
 * KernelClient —— 无 UI 副作用的启动 / WS 传输库（design.md §10.2）。
 *
 * 这个模块 **import 时不做任何事**：
 *   - 不 fork 进程、不建连接
 *   - 不读 stdin、不写 stdout
 *   - 不注册信号处理器
 *   - 不调用 process.exit
 *
 * 它只负责：
 *   1. 用本次随机 token + 本次 dataDir fork 一个 kernel-entry 子进程
 *   2. 校验它是**自己这个 child** 的 ready（pid / dataDir / address 形状）
 *   3. 用它自己的 token 连 WS，按 id 关联请求
 *   4. 生命周期状态与失败分类
 *
 * CLI 与 Electron 主进程共用本模块；readline / stdout 原样转发 / SIGINT / 退出码
 * 仍属于各自的调用方。
 *
 * token 只活在本对象的私有字段与本次子进程环境里：没有 getter，不进日志、
 * 不进事件、不进 ready 消息。
 */

import { fork, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';

import WebSocket from 'ws';

/** 启动总 deadline（design §10.4：20 秒，含 runtime 预检、child ready 与 WS open）。 */
export const START_DEADLINE_MS = 20_000;
/** WS 握手单独上限（不能超总 deadline）。 */
export const WS_HANDSHAKE_MS = 5_000;
/** 单次 RPC 默认超时。 */
export const DEFAULT_RPC_TIMEOUT_MS = 30_000;

export type KernelLifecycle =
  | 'starting'
  | 'ready'
  | 'failed'
  | 'crashed'
  | 'stopping'
  | 'stopped';

export interface KernelStartFailure {
  readonly code: string;
  readonly message: string;
  /** KERNEL_LOCKED 时给出，仅作信息展示，永不用于 kill。 */
  readonly lockPath: string | null;
  readonly holderPid: number | null;
}

export interface KernelClientOptions {
  readonly dataDir: string;
  /** 内核 entry 的绝对路径（调用方从 import.meta.url 派生）。 */
  readonly entryPath: string;
  /** 外部 Node 可执行文件（Electron 下必须是自己预检过的 runtime）。 */
  readonly nodeExecPath?: string;
  readonly limitsFile?: string | null;
  readonly stubMode?: 'respond' | 'ignore' | 'malformed';
  readonly testMode?: boolean;
  /** 子进程 stdout/stderr 去向：CLI 用 inherit，UI 用捕获。 */
  readonly stdio?: 'inherit' | 'capture';
  /** 额外传给子进程的环境变量（UI 会清掉注入类变量）。 */
  readonly extraEnv?: Record<string, string>;
  /** 需要先从父环境清掉的变量名（UI 用）。 */
  readonly stripEnv?: readonly string[];
  readonly startDeadlineMs?: number;
  readonly wsHandshakeMs?: number;
  readonly onLifecycle?: (state: KernelLifecycle, detail: KernelClientStatus) => void;
}

export interface KernelClientStatus {
  readonly lifecycle: KernelLifecycle;
  readonly dataDir: string;
  readonly pid: number | null;
  readonly bootId: string | null;
  /** 启动时内核报告的 halted（不代表当前实时值，实时值走 kernel.status）。 */
  readonly halted: boolean;
  readonly error: KernelStartFailure | null;
  /** 已捕获的子进程日志（仅 capture 模式且只给主进程用，绝不进 renderer）。 */
  readonly stderrTail: string | null;
}

interface ReadyMessage {
  readonly type: 'ready';
  readonly address: string;
  readonly port: number;
  readonly pid: number;
  readonly bootId: string;
  readonly dataDir: string;
  readonly halted: boolean;
  readonly testMode: boolean;
}

interface FailedMessage {
  readonly type: 'failed';
  readonly code: string;
  readonly message: string;
  readonly lockPath: string | null;
  readonly pid: number | null;
}

interface PendingRequest {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: unknown) => void;
  readonly timer: NodeJS.Timeout;
}

/** 稳定错误码（供主进程投影，不转发 raw Error）。 */
export class KernelClientError extends Error {
  readonly code: string;
  readonly detail: Record<string, unknown>;

  constructor(code: string, message: string, detail: Record<string, unknown> = {}) {
    super(message);
    this.name = 'KernelClientError';
    this.code = code;
    this.detail = detail;
  }
}

export class KernelClient {
  readonly #options: KernelClientOptions;
  readonly #token: string;
  #child: ChildProcess | null = null;
  #ws: WebSocket | null = null;
  #lifecycle: KernelLifecycle = 'stopped';
  #error: KernelStartFailure | null = null;
  #ready: ReadyMessage | null = null;
  #pending = new Map<string, PendingRequest>();
  #nextId = 1;
  #stderrTail = '';
  #stopPromise: Promise<void> | null = null;
  #closing = false;
  /** CLI 专用的原始消息订阅；**绝不注册为 IPC 通道**（design §10.2）。 */
  readonly #rawListeners = new Set<(text: string) => void>();
  /** 结构化服务端通知订阅（主进程按白名单方法过滤并投影后再转发给渲染层）。 */
  readonly #notificationListeners = new Set<(method: string, params: unknown) => void>();
  readonly #lifecycleListeners = new Set<(state: KernelLifecycle, status: KernelClientStatus) => void>();

  constructor(options: KernelClientOptions) {
    this.#options = options;
    // token 每次启动重新生成，且只作为私有字段；没有 getter
    this.#token = randomBytes(32).toString('hex');
  }

  get status(): KernelClientStatus {
    return {
      lifecycle: this.#lifecycle,
      dataDir: this.#ready?.dataDir ?? resolve(this.#options.dataDir),
      pid: this.#ready?.pid ?? null,
      bootId: this.#ready?.bootId ?? null,
      halted: this.#ready?.halted ?? false,
      error: this.#error,
      stderrTail: this.#options.stdio === 'capture' ? this.#stderrTail : null,
    };
  }

  get lifecycle(): KernelLifecycle {
    return this.#lifecycle;
  }

  get pid(): number | null {
    return this.#ready?.pid ?? null;
  }

  get bootId(): string | null {
    return this.#ready?.bootId ?? null;
  }

  isConnected(): boolean {
    return this.#ws !== null && this.#ws.readyState === this.#ws.OPEN;
  }

  /**
   * 订阅**原始**内核消息文本。这是 Node 内部 CLI 适配能力：
   * CLI 的用户界面就是"一行一个 JSON"。不要把它注册成 renderer 通道。
   */
  onRawMessage(listener: (text: string) => void): () => void {
    this.#rawListeners.add(listener);
    return () => this.#rawListeners.delete(listener);
  }

  /**
   * 订阅内核主动发出的 JSON-RPC 通知（无 id，含 method/params）。
   * 仅限主进程按白名单 method 投影后使用，绝不把原始通知直接透传给渲染层。
   */
  onNotification(listener: (method: string, params: unknown) => void): () => void {
    this.#notificationListeners.add(listener);
    return () => this.#notificationListeners.delete(listener);
  }

  /** 订阅生命周期变化（主进程用；CLI 只是拿它判崩溃退出）。 */
  onLifecycle(listener: (state: KernelLifecycle, status: KernelClientStatus) => void): () => void {
    this.#lifecycleListeners.add(listener);
    return () => this.#lifecycleListeners.delete(listener);
  }

  /** CLI 专用：把一行原始 JSON 直接发给内核（不经 id 关联）。 */
  async rawSend(text: string): Promise<void> {
    const ws = this.#ws;
    if (ws === null || ws.readyState !== ws.OPEN) {
      throw new KernelClientError('DESKTOP_NOT_READY', '内核尚未就绪', {
        lifecycle: this.#lifecycle,
      });
    }
    await new Promise<void>((resolveSend, rejectSend) => {
      try {
        ws.send(text, (err?: Error) => {
          if (err === undefined || err === null) resolveSend();
          else rejectSend(err);
        });
      } catch {
        rejectSend(new KernelClientError('DESKTOP_CONNECTION_LOST', '控制连接已断开', {}));
      }
    });
  }

  /** 子进程对象本身不外传：调用方只能通过 stop() 收尾自己的 child。 */
  async start(): Promise<KernelClientStatus> {
    if (this.#lifecycle === 'ready' || this.#lifecycle === 'starting') {
      return this.status;
    }
    this.#setLifecycle('starting');
    this.#error = null;
    this.#stderrTail = '';

    const deadlineMs = this.#options.startDeadlineMs ?? START_DEADLINE_MS;
    const deadlineAt = Date.now() + deadlineMs;

    let child: ChildProcess;
    try {
      child = this.#spawnChild();
    } catch (err: unknown) {
      this.#fail(
        new KernelClientError('DESKTOP_KERNEL_SPAWN_FAILED', '无法启动内核子进程', {
          reason: err instanceof Error ? err.name : 'UNKNOWN',
        }),
      );
      return this.status;
    }
    this.#child = child;

    let ready: ReadyMessage;
    try {
      ready = await this.#awaitReady(child, deadlineAt);
    } catch (err: unknown) {
      this.#fail(
        err instanceof KernelClientError
          ? err
          : new KernelClientError('DESKTOP_KERNEL_EXITED', '内核启动失败', {}),
      );
      return this.status;
    }

    // ready 必须来自本次 child，且形状/身份可信（design §10.3）
    const verified = this.#verifyReady(child, ready);
    if (verified !== null) {
      this.#fail(verified);
      return this.status;
    }
    this.#ready = ready;

    const handshakeMs = Math.min(
      this.#options.wsHandshakeMs ?? WS_HANDSHAKE_MS,
      Math.max(1_000, deadlineAt - Date.now()),
    );
    try {
      await this.#connect(ready.address, handshakeMs);
    } catch (err: unknown) {
      this.#fail(
        err instanceof KernelClientError
          ? err
          : new KernelClientError('DESKTOP_PROTOCOL_ERROR', '内核控制连接失败', {}),
      );
      return this.status;
    }

    this.#attachLifecycleWatchers(child);
    this.#setLifecycle('ready');
    return this.status;
  }

  /**
   * 发一条 RPC。请求 id 由本对象生成；**不保存原始 params**（只留 id → resolver），
   * 因此密钥类字段不会在主进程里多留一份。
   */
  async request(
    method: string,
    params: unknown = {},
    timeoutMs = DEFAULT_RPC_TIMEOUT_MS,
  ): Promise<unknown> {
    const ws = this.#ws;
    if (ws === null || ws.readyState !== ws.OPEN || this.#lifecycle !== 'ready') {
      throw new KernelClientError('DESKTOP_NOT_READY', '内核尚未就绪', {
        lifecycle: this.#lifecycle,
      });
    }
    const id = String(this.#nextId);
    this.#nextId += 1;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params });
    const response = await new Promise<Record<string, unknown>>((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        rejectPromise(
          new KernelClientError('DESKTOP_RPC_TIMEOUT', `内核请求超时：${method}`, { method }),
        );
      }, timeoutMs);
      this.#pending.set(id, {
        resolve: (value) => resolvePromise(value as Record<string, unknown>),
        reject: rejectPromise,
        timer,
      });
      try {
        ws.send(payload);
      } catch {
        clearTimeout(timer);
        this.#pending.delete(id);
        rejectPromise(
          new KernelClientError('DESKTOP_CONNECTION_LOST', '控制连接已断开', { method }),
        );
      }
    });

    if (response['error'] !== undefined) {
      throw new KernelClientError('DESKTOP_KERNEL_REJECTED', '内核拒绝该请求', {
        rpcError: response['error'],
      });
    }
    return response['result'];
  }

  /**
   * 停止**自己这个** child（design §10.5）：
   *   1. 若有连接，先发 kernel.stop
   *   2. 最多等 5 秒真实 exit（不是 WS close、不是 child.killed）
   *   3. 仍存活才对自己保存的 ChildProcess kill
   *
   * 不按进程名批量清理，不对已退出对象的 pid 操作，不删除非自己持有的锁。
   */
  async stop(options: { readonly graceMs?: number } = {}): Promise<void> {
    if (this.#stopPromise !== null) return this.#stopPromise;
    this.#stopPromise = this.#doStop(options.graceMs ?? 5_000);
    return this.#stopPromise;
  }

  async #doStop(graceMs: number): Promise<void> {
    this.#closing = true;
    this.#setLifecycle('stopping');

    const child = this.#child;
    const ws = this.#ws;

    // 2. 有限等待真实 exit（这是唯一可靠的完成信号）
    if (child !== null && child.exitCode === null && child.signalCode === null) {
      // 先挂监听再发请求，避免"请求发出后、监听挂上之前"的窗口内 exit 被丢掉。
      // （内核从收到 stop 到退出可能只有几毫秒，这个窗口是真实存在的。）
      const exitPromise = waitForExit(child, Math.max(graceMs, 8_000));
      // **不能用 this.request()**：它开头要求 lifecycle === 'ready'，
      // 而本方法第一行已经把 lifecycle 设成 'stopping' → 请求根本发不出去
      // → 内核收不到 stop → 只能等超时后 child.kill() 强杀 → 锁残留
      // （实测：stop() 恒卡满超时，锁文件永远不被删除）。
      // 这里直接走已打开的 WebSocket 发一帧，不等响应。
      if (ws !== null && ws.readyState === ws.OPEN) {
        try {
          ws.send(JSON.stringify({ jsonrpc: '2.0', id: 'stop', method: 'kernel.stop', params: {} }));
        } catch {
          /* 连接可能已断 */
        }
      }
      const exited = await exitPromise;
      if (!exited) {
        // 3. 只 kill 自己保存的 child
        try {
          child.kill();
        } catch {
          /* 已退出 */
        }
        await waitForExit(child, 3_000);
      }
    } else if (ws !== null && ws.readyState === ws.OPEN) {
      // 子进程已经退出，但连接可能还在：发个 stop 让内核收尾，不等响应
      try {
        ws.send(JSON.stringify({ jsonrpc: '2.0', id: 'stop', method: 'kernel.stop', params: {} }));
      } catch {
        /* 连接可能已断 */
      }
    }

    this.#teardown();
    this.#setLifecycle('stopped');
  }

  // -------------------------------------------------------------------------
  // 内部
  // -------------------------------------------------------------------------

  #spawnChild(): ChildProcess {
    const entryPath = this.#options.entryPath;
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value === undefined) continue;
      if (this.#options.stripEnv?.some((name) => name.toLowerCase() === key.toLowerCase())) {
        continue;
      }
      env[key] = value;
    }
    // 子进程只允许看到本次凭据与本次数据目录
    delete env['ELECTRON_RUN_AS_NODE'];
    delete env['NODE_OPTIONS'];
    env['WISP_CONTROL_TOKEN'] = this.#token;
    env['WISP_DATA_DIR'] = resolve(this.#options.dataDir);
    env['WISP_STUB_MODE'] = this.#options.stubMode ?? 'respond';
    env['WISP_TEST_MODE'] = this.#options.testMode === true ? '1' : '0';
    if (this.#options.limitsFile !== null && this.#options.limitsFile !== undefined) {
      env['WISP_LIMITS_FILE'] = resolve(this.#options.limitsFile);
    }
    Object.assign(env, this.#options.extraEnv ?? {});

    return fork(entryPath, [], {
      ...(this.#options.nodeExecPath === undefined
        ? {}
        : { execPath: this.#options.nodeExecPath }),
      execArgv: [],
      env,
      stdio:
        this.#options.stdio === 'capture'
          ? ['ignore', 'pipe', 'pipe', 'ipc']
          : ['ignore', 'inherit', 'inherit', 'ipc'],
      windowsHide: true,
    });
  }

  #awaitReady(child: ChildProcess, deadlineAt: number): Promise<ReadyMessage> {
    return new Promise<ReadyMessage>((resolveReady, rejectReady) => {
      let settled = false;
      const settle = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.off('message', onMessage);
        child.off('exit', onExit);
        child.off('error', onError);
        fn();
      };

      const timer = setTimeout(() => {
        settle(() =>
          rejectReady(
            new KernelClientError('DESKTOP_START_TIMEOUT', '内核启动超时', {
              deadlineMs: deadlineAt - Date.now(),
            }),
          ),
        );
      }, Math.max(1, deadlineAt - Date.now()));

      const onMessage = (msg: unknown): void => {
        if (typeof msg !== 'object' || msg === null) return;
        const type = (msg as { type?: unknown }).type;
        if (type === 'ready') {
          settle(() => resolveReady(msg as ReadyMessage));
          return;
        }
        if (type === 'failed') {
          const failed = msg as FailedMessage;
          settle(() =>
            rejectReady(
              new KernelClientError('DESKTOP_KERNEL_START_FAILED', failed.message, {
                code: failed.code,
                lockPath: failed.lockPath,
                holderPid: failed.pid,
              }),
            ),
          );
        }
        // 其他消息不吞掉 ready：继续等
      };
      const onExit = (code: number | null): void => {
        settle(() =>
          rejectReady(
            new KernelClientError('DESKTOP_KERNEL_EXITED', '内核在就绪前退出', {
              exitCode: code,
            }),
          ),
        );
      };
      const onError = (err: Error): void => {
        settle(() =>
          rejectReady(
            new KernelClientError('DESKTOP_KERNEL_SPAWN_FAILED', '内核子进程错误', {
              reason: err.name,
            }),
          ),
        );
      };

      child.on('message', onMessage);
      child.on('exit', onExit);
      child.on('error', onError);

      if (this.#options.stdio === 'capture') {
        child.stderr?.on('data', (chunk: Buffer | string) => {
          this.#stderrTail = `${this.#stderrTail}${String(chunk)}`.slice(-8192);
        });
        child.stdout?.on('data', () => undefined);
      }
    });
  }

  /** ready 自证：必须来自本次 child（design §10.3）。 */
  #verifyReady(child: ChildProcess, ready: ReadyMessage): KernelClientError | null {
    if (ready.pid !== child.pid) {
      return new KernelClientError('DESKTOP_PROTOCOL_ERROR', 'ready 的 pid 与本次子进程不一致', {
        expected: child.pid ?? null,
        actual: typeof ready.pid === 'number' ? ready.pid : null,
      });
    }
    if (typeof ready.address !== 'string' || !/^ws:\/\/127\.0\.0\.1:\d{1,5}$/.test(ready.address)) {
      return new KernelClientError('DESKTOP_PROTOCOL_ERROR', 'ready 的地址不是本机回环 WS', {});
    }
    if (!Number.isInteger(ready.port) || ready.port < 1 || ready.port > 65535) {
      return new KernelClientError('DESKTOP_PROTOCOL_ERROR', 'ready 的端口非法', {});
    }
    if (ready.address !== `ws://127.0.0.1:${ready.port}`) {
      return new KernelClientError('DESKTOP_PROTOCOL_ERROR', 'ready 地址与端口不一致', {});
    }
    const expectedDir = resolve(this.#options.dataDir);
    if (typeof ready.dataDir !== 'string' || resolve(ready.dataDir) !== expectedDir) {
      return new KernelClientError('DESKTOP_PROTOCOL_ERROR', 'ready 的 dataDir 与本次请求不一致', {});
    }
    if (typeof ready.bootId !== 'string' || ready.bootId === '') {
      return new KernelClientError('DESKTOP_PROTOCOL_ERROR', 'ready 缺少 bootId', {});
    }
    return null;
  }

  #connect(address: string, handshakeMs: number): Promise<void> {
    return new Promise<void>((resolveOpen, rejectOpen) => {
      const ws = new WebSocket(address, {
        headers: { authorization: `Bearer ${this.#token}` },
        handshakeTimeout: handshakeMs,
      });
      this.#ws = ws;
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          ws.terminate();
        } catch {
          /* 已关闭 */
        }
        rejectOpen(new KernelClientError('DESKTOP_START_TIMEOUT', '内核控制连接握手超时', {}));
      }, handshakeMs);

      ws.once('open', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        ws.on('message', (data: unknown) => this.#onMessage(data));
        resolveOpen();
      });
      ws.once('error', (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        rejectOpen(
          new KernelClientError('DESKTOP_CONNECTION_LOST', '内核控制连接失败', {
            reason: err.name,
          }),
        );
      });
      ws.once('unexpected-response', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        rejectOpen(
          new KernelClientError('DESKTOP_PROTOCOL_ERROR', '内核控制连接被拒绝', {}),
        );
      });
    });
  }

  #onMessage(data: unknown): void {
    const text = typeof data === 'string' ? data : String(data);
    // CLI 用户界面：原样一行（订阅者只可能是 CLI 内部，不是 IPC）
    for (const listener of this.#rawListeners) {
      try {
        listener(text);
      } catch {
        /* 单个订阅者异常不影响传输 */
      }
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }
    if (typeof parsed !== 'object' || parsed === null) return;
    const record = parsed as Record<string, unknown>;
    const id = record['id'];
    if (typeof id === 'string' && this.#pending.has(id)) {
      const pending = this.#pending.get(id);
      if (pending !== undefined) {
        this.#pending.delete(id);
        clearTimeout(pending.timer);
        pending.resolve(record);
      }
      return;
    }
    if (id === undefined && typeof record['method'] === 'string') {
      const method = record['method'];
      const params = record['params'];
      for (const listener of this.#notificationListeners) {
        try {
          listener(method, params);
        } catch {
          /* 单个通知订阅者异常不影响传输 */
        }
      }
    }
  }

  #attachLifecycleWatchers(child: ChildProcess): void {
    child.on('exit', (code, signal) => {
      if (this.#closing) return;
      this.#error = {
        code: 'DESKTOP_KERNEL_EXITED',
        message: `内核进程意外退出（code=${String(code)} signal=${String(signal)}）`,
        lockPath: null,
        holderPid: null,
      };
      this.#failPending();
      this.#setLifecycle('crashed');
    });
    const ws = this.#ws;
    if (ws !== null) {
      ws.on('close', () => {
        if (this.#closing) return;
        if (this.#lifecycle !== 'ready') return;
        this.#error = {
          code: 'DESKTOP_CONNECTION_LOST',
          message: '内核控制连接已断开',
          lockPath: null,
          holderPid: null,
        };
        this.#failPending();
        this.#setLifecycle('crashed');
      });
    }
  }

  #failPending(): void {
    const pending = [...this.#pending.entries()];
    this.#pending.clear();
    for (const [, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(
        new KernelClientError('DESKTOP_CONNECTION_LOST', '控制连接已断开，结果未知', {}),
      );
    }
  }

  #teardown(): void {
    this.#failPending();
    const ws = this.#ws;
    this.#ws = null;
    if (ws !== null) {
      try {
        ws.close();
      } catch {
        /* 已关闭 */
      }
    }
    this.#child = null;
  }

  #fail(err: KernelClientError): void {
    const rpcError = err.detail['rpcError'];
    const kernelCode =
      typeof err.detail['code'] === 'string'
        ? (err.detail['code'] as string)
        : typeof rpcError === 'object' && rpcError !== null
          ? String((rpcError as { data?: { code?: unknown } }).data?.code ?? err.code)
          : err.code;
    this.#error = {
      code: kernelCode,
      message: err.message,
      lockPath: typeof err.detail['lockPath'] === 'string' ? (err.detail['lockPath'] as string) : null,
      holderPid:
        typeof err.detail['holderPid'] === 'number' ? (err.detail['holderPid'] as number) : null,
    };
    this.#teardown();
    this.#setLifecycle('failed');
  }

  #setLifecycle(state: KernelLifecycle): void {
    this.#lifecycle = state;
    const status = this.status;
    const configured = this.#options.onLifecycle;
    if (configured !== undefined) {
      try {
        configured(state, status);
      } catch {
        /* 观察者异常不影响生命周期 */
      }
    }
    for (const listener of this.#lifecycleListeners) {
      try {
        listener(state, status);
      } catch {
        /* 同上 */
      }
    }
  }
}

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise<boolean>((resolveExit) => {
    const timer = setTimeout(() => {
      child.off('exit', onExit);
      resolveExit(false);
    }, timeoutMs);
    const onExit = (): void => {
      clearTimeout(timer);
      resolveExit(true);
    };
    child.once('exit', onExit);
  });
}

/** 生成一次性请求 id 前缀，供主进程追踪（不含敏感信息）。 */
export function newRequestTag(): string {
  return randomUUID();
}
