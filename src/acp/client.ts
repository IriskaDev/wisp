/**
 * ACP JSON-RPC 2.0 stdio client for probing and executing delegated tasks
 * against external CLI agents (AGY, Claude Code, Codex, Gemini, OpenCode, etc.).
 *
 * Key invariants:
 *   - Windows `.cmd`/`.bat` shims and bare CLI names spawn via `cmd.exe /d /c`
 *     with `windowsHide: true` so shim env vars (like proxy settings) work and
 *     Node DEP0190 warnings are avoided.
 *   - Loopback entries (`127.0.0.1,localhost,::1`) are defensively merged into
 *     `NO_PROXY` / `no_proxy` so local HTTP MCP never traverses a user proxy.
 *   - Strict permission allowlist: ONLY MCP tool calls targeting the ephemeral
 *     server and its allowed tool set are approved; all host tools are denied.
 *   - Process-tree cleanup on abort, timeout, or finish prevents leaked children.
 */

import { execFile, spawn, type ChildProcessByStdio } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';

import type {
  AcpTaskProgressEvent,
  AcpTaskResult,
  AcpTaskTool,
  AcpTaskUsage,
} from '@wisp/plugin-api';

import { startEphemeralMcpServer, type EphemeralMcpServerHandle } from './ephemeral-mcp-server.js';
import {
  DEFAULT_ACP_IDLE_TIMEOUT_MS,
  type AcpConfigOptionChoice,
  type AcpModelOption,
  type AcpProbedCapabilities,
  type AcpProfileRecord,
} from './types.js';

const HOST_TOOL_DENY_LIST = new Set([
  'run_command',
  'write_file',
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
  'view_file',
  'read_file',
  'bash',
  'write',
  'edit',
  'multiedit',
  'notebookedit',
  'webfetch',
  'websearch',
  'shell',
  'execute',
  'terminal',
]);

const LOOPBACK_NO_PROXY = ['127.0.0.1', 'localhost', '::1'];

type StdioChild = ChildProcessByStdio<Writable, Readable, Readable>;

function mergeNoProxy(existing: string | undefined): string {
  const parts = (existing ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '');
  const lower = new Set(parts.map((s) => s.toLowerCase()));
  for (const item of LOOPBACK_NO_PROXY) {
    if (!lower.has(item)) parts.push(item);
  }
  return parts.join(',');
}

function buildChildEnv(extra?: Readonly<Record<string, string>>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...(extra ?? {}) };
  env['NO_PROXY'] = mergeNoProxy(env['NO_PROXY']);
  env['no_proxy'] = mergeNoProxy(env['no_proxy']);
  return env;
}

export function spawnAcpProcess(
  command: string,
  args: readonly string[],
  cwd: string,
  envExtra?: Readonly<Record<string, string>>,
): StdioChild {
  const env = buildChildEnv(envExtra);
  if (process.platform === 'win32') {
    const isDirectExe =
      (command.toLowerCase().endsWith('.exe') && existsSync(command)) ||
      command === process.execPath;
    if (isDirectExe) {
      return spawn(command, [...args], {
        cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    }
    const comspec = process.env['ComSpec'] || 'cmd.exe';
    return spawn(comspec, ['/d', '/c', command, ...args], {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
  }
  return spawn(command, [...args], {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

export function terminateProcessTree(child: StdioChild): Promise<void> {
  const pid = child.pid;
  if (pid === undefined || child.exitCode !== null || child.killed) {
    return Promise.resolve();
  }
  if (process.platform === 'win32') {
    return new Promise((resolve) => {
      execFile(
        'taskkill',
        ['/PID', String(pid), '/T', '/F'],
        { timeout: 5_000, windowsHide: true },
        () => {
          try {
            if (child.exitCode === null) child.kill();
          } catch {
            /* ignore */
          }
          resolve();
        },
      );
    });
  }
  return new Promise((resolve) => {
    let settled = false;
    const done = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      resolve();
    };
    child.once('exit', done);
    const killTimer = setTimeout(() => {
      try {
        if (child.exitCode === null) child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
      done();
    }, 1_500);
    try {
      child.kill('SIGTERM');
    } catch {
      done();
    }
  });
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

/**
 * Strict permission allowlist for `session/request_permission`.
 * Returns `true` ONLY when the tool call targets our ephemeral MCP server
 * and one of its explicitly registered tool names.
 */
export function isPermissionAllowed(
  toolCall: unknown,
  mcpServerName: string,
  allowedToolNames: ReadonlySet<string>,
): boolean {
  if (allowedToolNames.size === 0 || mcpServerName === '') return false;
  const tc = asRecord(toolCall);
  if (!tc) return false;

  const toolNameField = typeof tc['name'] === 'string' ? tc['name'].trim() : '';
  const lowerName = toolNameField.toLowerCase();
  if (HOST_TOOL_DENY_LIST.has(lowerName)) return false;

  const rawInput = asRecord(tc['rawInput']) ?? asRecord(tc['args']);

  // AGY ACP format: name === 'call_mcp_tool', rawInput: { ServerName, ToolName }
  if (rawInput) {
    const srv =
      typeof rawInput['ServerName'] === 'string'
        ? rawInput['ServerName']
        : typeof rawInput['server_name'] === 'string'
          ? rawInput['server_name']
          : null;
    const tName =
      typeof rawInput['ToolName'] === 'string'
        ? rawInput['ToolName']
        : typeof rawInput['tool_name'] === 'string'
          ? rawInput['tool_name']
          : null;
    if (srv !== null && tName !== null) {
      return srv === mcpServerName && allowedToolNames.has(tName);
    }
  }

  // Namespaced formats: mcp__<server>__<tool>, <server>/<tool>, <server>:<tool>
  const prefixes = [
    `mcp__${mcpServerName}__`,
    `${mcpServerName}/`,
    `${mcpServerName}:`,
  ];
  for (const prefix of prefixes) {
    if (toolNameField.startsWith(prefix)) {
      const bare = toolNameField.slice(prefix.length);
      return allowedToolNames.has(bare);
    }
  }

  // AGY title fallback when rawInput is omitted
  if (toolNameField === 'call_mcp_tool' && typeof tc['title'] === 'string') {
    const match = /^MCP Tool (\S+)$/.exec(tc['title'].trim());
    if (match && match[1]) {
      return allowedToolNames.has(match[1]);
    }
  }

  return false;
}

function pickPermissionOptionId(options: unknown, allowed: boolean): string | null {
  if (!Array.isArray(options)) return null;
  const preferredKinds = allowed
    ? ['allow_once', 'allow_always']
    : ['reject_once', 'reject_always'];
  for (const kind of preferredKinds) {
    for (const item of options) {
      const rec = asRecord(item);
      if (rec && rec['kind'] === kind && typeof rec['optionId'] === 'string') {
        return rec['optionId'];
      }
    }
  }
  return null;
}

interface PendingRpc {
  readonly resolve: (result: unknown) => void;
  readonly reject: (err: Error) => void;
  readonly timer: NodeJS.Timeout | null;
}

class AcpJsonRpcConnection {
  readonly #child: StdioChild;
  readonly #pending = new Map<number, PendingRpc>();
  #nextId = 1;
  #buffer = '';
  #closed = false;
  #stderrTail = '';
  readonly #onRequest: (method: string, id: string | number, params: unknown) => Promise<unknown> | unknown;
  readonly #onNotification: (method: string, params: unknown) => void;

  constructor(
    child: StdioChild,
    handlers: {
      readonly onRequest: (method: string, id: string | number, params: unknown) => Promise<unknown> | unknown;
      readonly onNotification: (method: string, params: unknown) => void;
    },
  ) {
    this.#child = child;
    this.#onRequest = handlers.onRequest;
    this.#onNotification = handlers.onNotification;

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => this.#onData(chunk));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      this.#stderrTail = (this.#stderrTail + chunk).slice(-2000);
    });
    child.on('error', (err) => {
      this.#failAll(new Error(`ACP process error: ${err.message}`));
    });
    child.on('exit', (code, signal) => {
      const tail = this.#stderrTail.trim();
      const suffix = tail ? ` | stderr: ${tail.slice(-300)}` : '';
      this.#failAll(
        new Error(`ACP process exited (code=${String(code)}, signal=${String(signal)})${suffix}`),
      );
    });
  }

  get stderrTail(): string {
    return this.#stderrTail;
  }

  request(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
    if (this.#closed) {
      return Promise.reject(new Error(`ACP connection closed before ${method}`));
    }
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              if (!this.#pending.has(id)) return;
              this.#pending.delete(id);
              reject(new Error(`ACP request ${method} timed out after ${timeoutMs}ms`));
            }, timeoutMs)
          : null;
      this.#pending.set(id, { resolve, reject, timer });
      try {
        this.#send({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        if (timer) clearTimeout(timer);
        this.#pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  notify(method: string, params: unknown): void {
    if (this.#closed) return;
    try {
      this.#send({ jsonrpc: '2.0', method, params });
    } catch {
      /* ignore write error during teardown */
    }
  }

  close(): void {
    this.#closed = true;
    this.#failAll(new Error('ACP connection closed'));
  }

  #send(obj: unknown): void {
    if (!this.#child.stdin.writable) {
      throw new Error('ACP stdin is not writable');
    }
    this.#child.stdin.write(`${JSON.stringify(obj)}\n`);
  }

  #onData(chunk: string): void {
    this.#buffer += chunk;
    let idx: number;
    while ((idx = this.#buffer.indexOf('\n')) >= 0) {
      const line = this.#buffer.slice(0, idx).trim();
      this.#buffer = this.#buffer.slice(idx + 1);
      if (line === '') continue;
      let msg: Record<string, unknown>;
      try {
        const parsed = JSON.parse(line) as unknown;
        const rec = asRecord(parsed);
        if (!rec) continue;
        msg = rec;
      } catch {
        continue;
      }

      const method = typeof msg['method'] === 'string' ? msg['method'] : null;
      const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg['id'] !== undefined;

      if (method !== null && hasId) {
        const reqId = msg['id'] as string | number;
        void Promise.resolve(this.#onRequest(method, reqId, msg['params']))
          .then((result) => {
            if (!this.#closed) this.#send({ jsonrpc: '2.0', id: reqId, result });
          })
          .catch((err) => {
            if (!this.#closed) {
              this.#send({
                jsonrpc: '2.0',
                id: reqId,
                error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
              });
            }
          });
      } else if (method !== null) {
        try {
          this.#onNotification(method, msg['params']);
        } catch {
          /* isolate notification listener faults */
        }
      } else if (hasId && typeof msg['id'] === 'number') {
        const pending = this.#pending.get(msg['id']);
        if (!pending) continue;
        this.#pending.delete(msg['id']);
        if (pending.timer) clearTimeout(pending.timer);
        const errObj = asRecord(msg['error']);
        if (errObj) {
          const errMsg =
            typeof errObj['message'] === 'string' ? errObj['message'] : JSON.stringify(errObj);
          pending.reject(new Error(`ACP error: ${errMsg}`));
        } else {
          pending.resolve(msg['result']);
        }
      }
    }
  }

  #failAll(err: Error): void {
    this.#closed = true;
    for (const [, p] of this.#pending) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(err);
    }
    this.#pending.clear();
  }
}

interface ParsedSessionOptions {
  readonly modelConfigId: string | null;
  readonly modelChoices: readonly AcpConfigOptionChoice[];
  readonly thoughtConfigId: string | null;
  readonly thoughtChoices: readonly AcpConfigOptionChoice[];
  readonly availableModels: readonly AcpModelOption[];
}

function parseSessionOptions(sessionNewResult: unknown): ParsedSessionOptions {
  const res = asRecord(sessionNewResult);
  const availableModels: AcpModelOption[] = [];
  const modelsRec = asRecord(res?.['models']);
  if (Array.isArray(modelsRec?.['availableModels'])) {
    for (const item of modelsRec['availableModels']) {
      const m = asRecord(item);
      if (!m) continue;
      const id = typeof m['modelId'] === 'string' ? m['modelId'] : typeof m['id'] === 'string' ? m['id'] : '';
      const name = typeof m['name'] === 'string' ? m['name'] : id;
      if (id !== '') availableModels.push({ id, name });
    }
  }

  let modelConfigId: string | null = null;
  const modelChoices: AcpConfigOptionChoice[] = [];
  let thoughtConfigId: string | null = null;
  const thoughtChoices: AcpConfigOptionChoice[] = [];

  if (Array.isArray(res?.['configOptions'])) {
    for (const item of res['configOptions']) {
      const opt = asRecord(item);
      if (!opt) continue;
      const id = typeof opt['id'] === 'string' ? opt['id'] : '';
      const category = typeof opt['category'] === 'string' ? opt['category'] : '';
      const rawOptions = Array.isArray(opt['options']) ? opt['options'] : [];
      const choices: AcpConfigOptionChoice[] = [];
      for (const ch of rawOptions) {
        const c = asRecord(ch);
        if (!c || typeof c['value'] !== 'string') continue;
        const name = typeof c['name'] === 'string' ? c['name'] : c['value'];
        const description = typeof c['description'] === 'string' ? c['description'] : undefined;
        choices.push({ value: c['value'], name, ...(description ? { description } : {}) });
      }
      if (category === 'model' || id === 'model') {
        modelConfigId = id || 'model';
        modelChoices.push(...choices);
      } else if (category === 'thought_level' || id === 'thought_level') {
        thoughtConfigId = id || 'thought_level';
        thoughtChoices.push(...choices);
      }
    }
  }

  // Fallback: if configOptions did not expose model choices, populate from availableModels
  if (availableModels.length === 0 && modelChoices.length > 0) {
    for (const ch of modelChoices) {
      availableModels.push({ id: ch.value, name: ch.name });
    }
  }

  return { modelConfigId, modelChoices, thoughtConfigId, thoughtChoices, availableModels };
}

function parseCapabilities(
  initResult: unknown,
  sessionNewResult: unknown,
  probedAtMs: number,
): AcpProbedCapabilities {
  const init = asRecord(initResult);
  const caps = asRecord(init?.['agentCapabilities']);
  const mcpCaps = asRecord(caps?.['mcpCapabilities']) ?? asRecord(caps?.['mcp_capabilities']);
  const promptCaps = asRecord(caps?.['promptCapabilities']) ?? asRecord(caps?.['prompt_capabilities']);
  const meta = asRecord(caps?.['_meta']);
  const agyMeta = asRecord(meta?.['antigravity']);
  const sysMeta = asRecord(agyMeta?.['systemPrompt']);
  const agentInfo = asRecord(init?.['agentInfo']);
  const parsedOpts = parseSessionOptions(sessionNewResult);

  return {
    agentName: typeof agentInfo?.['name'] === 'string' ? agentInfo['name'] : null,
    agentVersion: typeof agentInfo?.['version'] === 'string' ? agentInfo['version'] : null,
    supportsHttpMcp: mcpCaps?.['http'] === true,
    supportsImagePrompt: promptCaps?.['image'] === true,
    supportsSystemPromptAppend: sysMeta?.['append'] === true,
    availableModels: parsedOpts.availableModels,
    thoughtLevelOptions: parsedOpts.thoughtChoices,
    probedAtMs,
  };
}

function parseUsage(raw: unknown): AcpTaskUsage | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const inputTokens = typeof rec['inputTokens'] === 'number' ? rec['inputTokens'] : undefined;
  const outputTokens = typeof rec['outputTokens'] === 'number' ? rec['outputTokens'] : undefined;
  const totalTokens = typeof rec['totalTokens'] === 'number' ? rec['totalTokens'] : undefined;
  if (inputTokens === undefined && outputTokens === undefined && totalTokens === undefined) {
    return null;
  }
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
  };
}

export interface RunAcpProbeOptions {
  readonly command: string;
  readonly args: readonly string[];
  readonly tempRootDir: string;
  readonly timeoutMs?: number;
}

export async function runAcpProbe(options: RunAcpProbeOptions): Promise<AcpProbedCapabilities> {
  const timeoutMs = options.timeoutMs ?? 25_000;
  const tmpDir = await mkdtemp(join(options.tempRootDir, 'probe-'));
  const child = spawnAcpProcess(options.command, options.args, tmpDir);
  const rpc = new AcpJsonRpcConnection(child, {
    onRequest: (_method, _id, params) => {
      const p = asRecord(params);
      const optId = pickPermissionOptionId(p?.['options'], false);
      return { outcome: optId ? { outcome: 'selected', optionId: optId } : { outcome: 'cancelled' } };
    },
    onNotification: () => {},
  });

  let sessionId: string | null = null;
  try {
    const initRes = await rpc.request(
      'initialize',
      {
        protocolVersion: 1,
        clientInfo: { name: 'wisp', version: '0.2.0' },
        clientCapabilities: {},
      },
      timeoutMs,
    );
    const sessionRes = await rpc.request(
      'session/new',
      { cwd: tmpDir, mcpServers: [] },
      timeoutMs,
    );
    const sRec = asRecord(sessionRes);
    sessionId = typeof sRec?.['sessionId'] === 'string' ? sRec['sessionId'] : null;
    return parseCapabilities(initRes, sessionRes, Date.now());
  } finally {
    if (sessionId) {
      await rpc.request('session/close', { sessionId }, 3_000).catch(() => {});
    }
    rpc.close();
    await terminateProcessTree(child);
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

export interface RunAcpTaskOptions {
  readonly profile: AcpProfileRecord;
  readonly prompt: string;
  readonly systemPromptAppend?: string;
  readonly tools?: readonly AcpTaskTool[];
  readonly mcpServerName?: string;
  readonly timeoutMs?: number | null;
  readonly idleTimeoutMs?: number | null;
  readonly signal?: AbortSignal;
  readonly tempRootDir: string;
  readonly bridgeScriptPath: string;
  readonly onProgress?: (event: AcpTaskProgressEvent) => void;
}

function resolveModelConfigValue(
  desired: string,
  parsed: ParsedSessionOptions,
): { mode: 'config'; configId: string; value: string } | { mode: 'set_model'; modelId: string } | null {
  const trimmed = desired.trim();
  if (trimmed === '') return null;
  if (parsed.modelConfigId && parsed.modelChoices.length > 0) {
    const exact = parsed.modelChoices.find((c) => c.value === trimmed);
    if (exact) return { mode: 'config', configId: parsed.modelConfigId, value: exact.value };
    // Match full modelId prefix like "gemini-4-neon-high" -> "gemini-4-neon"
    const prefixMatch = parsed.modelChoices
      .filter((c) => trimmed.startsWith(`${c.value}-`))
      .sort((a, b) => b.value.length - a.value.length)[0];
    if (prefixMatch) {
      return { mode: 'config', configId: parsed.modelConfigId, value: prefixMatch.value };
    }
    return { mode: 'config', configId: parsed.modelConfigId, value: trimmed };
  }
  if (parsed.availableModels.length > 0) {
    return { mode: 'set_model', modelId: trimmed };
  }
  return null;
}

export async function runAcpTask(options: RunAcpTaskOptions): Promise<AcpTaskResult> {
  const startedAtMs = Date.now();
  const profile = options.profile;
  const totalTimeoutMs =
    options.timeoutMs === null || options.timeoutMs === 0
      ? 0
      : typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
        ? Math.round(options.timeoutMs)
        : profile.timeoutMs > 0
          ? profile.timeoutMs
          : 0;
  const idleTimeoutMs =
    options.idleTimeoutMs === null || options.idleTimeoutMs === 0
      ? 0
      : typeof options.idleTimeoutMs === 'number' && Number.isFinite(options.idleTimeoutMs) && options.idleTimeoutMs > 0
        ? Math.round(options.idleTimeoutMs)
        : DEFAULT_ACP_IDLE_TIMEOUT_MS;
  const serverName = (options.mcpServerName ?? `wisp_${randomBytes(4).toString('hex')}`).replace(
    /[^a-zA-Z0-9_-]/g,
    '_',
  );
  const tools = options.tools ?? [];

  if (options.signal?.aborted) {
    return {
      ok: false,
      profileId: profile.id,
      stopReason: null,
      text: '',
      toolCallsCount: 0,
      durationMs: 0,
      errorCode: 'aborted',
      errorMessage: '任务在启动前已取消',
    };
  }

  const tmpDir = await mkdtemp(join(options.tempRootDir, 'task-'));
  let mcpServer: EphemeralMcpServerHandle | null = null;
  let child: StdioChild | null = null;
  let rpc: AcpJsonRpcConnection | null = null;
  let sessionId: string | null = null;
  let assistantText = '';
  let abortedBySignal = false;
  let timedOut = false;
  let timedOutKind: 'total' | 'idle' | null = null;
  let idleTimer: NodeJS.Timeout | null = null;

  const abortController = new AbortController();
  const clearIdleTimer = (): void => {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };
  const armIdleTimer = (): void => {
    if (idleTimeoutMs <= 0 || abortController.signal.aborted) return;
    clearIdleTimer();
    idleTimer = setTimeout(() => {
      idleTimer = null;
      timedOut = true;
      timedOutKind = 'idle';
      abortController.abort('idle_timeout');
      if (sessionId && rpc) {
        rpc.notify('session/cancel', { sessionId });
      }
      rpc?.close();
      if (child) {
        void terminateProcessTree(child);
      }
    }, idleTimeoutMs);
  };
  const onExternalAbort = (): void => {
    abortedBySignal = true;
    clearIdleTimer();
    abortController.abort('caller_aborted');
    if (sessionId && rpc) {
      rpc.notify('session/cancel', { sessionId });
    }
    if (child) {
      void terminateProcessTree(child);
    }
  };
  options.signal?.addEventListener('abort', onExternalAbort, { once: true });

  const timeoutTimer =
    totalTimeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          timedOutKind = 'total';
          clearIdleTimer();
          abortController.abort('timeout');
          if (sessionId && rpc) {
            rpc.notify('session/cancel', { sessionId });
          }
          rpc?.close();
          if (child) {
            void terminateProcessTree(child);
          }
        }, totalTimeoutMs)
      : null;

  try {
    options.onProgress?.({ kind: 'status', detail: `starting:${profile.id}` });

    if (tools.length > 0) {
      mcpServer = await startEphemeralMcpServer({
        serverName,
        tools,
        signal: abortController.signal,
        onToolEvent: (ev) => {
          armIdleTimer();
          options.onProgress?.({
            kind: ev.kind === 'call' ? 'tool_call' : 'tool_result',
            toolName: ev.toolName,
            ...(ev.isError ? { detail: 'error' } : {}),
          });
        },
      });
    }

    child = spawnAcpProcess(profile.command, profile.args, tmpDir);
    const allowedTools = mcpServer?.allowedToolNames ?? new Set<string>();

    rpc = new AcpJsonRpcConnection(child, {
      onRequest: (method, _id, params) => {
        armIdleTimer();
        if (method === 'session/request_permission') {
          const p = asRecord(params);
          const allowed = isPermissionAllowed(p?.['toolCall'], serverName, allowedTools);
          const optionId = pickPermissionOptionId(p?.['options'], allowed);
          return {
            outcome: optionId
              ? { outcome: 'selected', optionId }
              : { outcome: 'cancelled' },
          };
        }
        throw new Error(`Unsupported ACP client request: ${method}`);
      },
      onNotification: (method, params) => {
        if (method !== 'session/update') return;
        armIdleTimer();
        const p = asRecord(params);
        const u = asRecord(p?.['update']);
        if (!u) return;
        const kind = u['sessionUpdate'];
        if (kind === 'agent_message_chunk') {
          const content = asRecord(u['content']);
          if (typeof content?.['text'] === 'string' && content['text'] !== '') {
            assistantText += content['text'];
            options.onProgress?.({ kind: 'text', detail: content['text'] });
          }
        } else if (kind === 'agent_thought_chunk') {
          const content = asRecord(u['content']);
          if (typeof content?.['text'] === 'string' && content['text'] !== '') {
            options.onProgress?.({ kind: 'thought', detail: content['text'] });
          }
        } else if (kind === 'tool_call' || kind === 'tool_call_update') {
          const toolName =
            typeof u['name'] === 'string'
              ? u['name']
              : typeof u['title'] === 'string'
                ? u['title']
                : undefined;
          options.onProgress?.({
            kind: u['status'] === 'completed' ? 'tool_result' : 'tool_call',
            ...(toolName ? { toolName } : {}),
          });
        }
      },
    });

    const handshakeTimeout = totalTimeoutMs > 0 ? Math.min(30_000, Math.max(10_000, totalTimeoutMs)) : 30_000;
    const initRes = await rpc.request(
      'initialize',
      {
        protocolVersion: 1,
        clientInfo: { name: 'wisp', version: '0.2.0' },
        clientCapabilities: {},
      },
      handshakeTimeout,
    );

    const initCaps = asRecord(asRecord(initRes)?.['agentCapabilities']);
    const mcpCaps = asRecord(initCaps?.['mcpCapabilities']) ?? asRecord(initCaps?.['mcp_capabilities']);
    const supportsHttpMcp = mcpCaps?.['http'] === true;
    const sysCaps = asRecord(asRecord(asRecord(initCaps?.['_meta'])?.['antigravity'])?.['systemPrompt']);
    const supportsSystemPromptAppend = sysCaps?.['append'] === true;

    const mcpServers: unknown[] = [];
    if (mcpServer) {
      if (supportsHttpMcp) {
        mcpServers.push({
          type: 'http',
          name: serverName,
          url: mcpServer.url,
          headers: [{ name: 'Authorization', value: `Bearer ${mcpServer.token}` }],
        });
      } else {
        mcpServers.push({
          name: serverName,
          command: process.execPath,
          args: [options.bridgeScriptPath],
          env: [
            { name: 'WISP_MCP_URL', value: mcpServer.url },
            { name: 'WISP_MCP_TOKEN', value: mcpServer.token },
          ],
        });
      }
    }

    const sessionNewParams: Record<string, unknown> = {
      cwd: tmpDir,
      mcpServers,
    };
    if (supportsSystemPromptAppend && options.systemPromptAppend?.trim()) {
      sessionNewParams['_meta'] = {
        antigravity: {
          systemPrompt: { append: options.systemPromptAppend },
        },
      };
    }

    const sessionRes = await rpc.request('session/new', sessionNewParams, handshakeTimeout);
    const sRec = asRecord(sessionRes);
    sessionId = typeof sRec?.['sessionId'] === 'string' ? sRec['sessionId'] : null;
    if (!sessionId) {
      throw new Error('ACP session/new did not return a sessionId');
    }

    const parsedOpts = parseSessionOptions(sessionRes);
    if (profile.model) {
      const target = resolveModelConfigValue(profile.model, parsedOpts);
      if (target?.mode === 'config') {
        await rpc
          .request(
            'session/set_config_option',
            { sessionId, configId: target.configId, value: target.value },
            15_000,
          )
          .catch(() => {});
      } else if (target?.mode === 'set_model') {
        await rpc
          .request(
            'session/set_model',
            { sessionId, modelId: target.modelId },
            15_000,
          )
          .catch(() => {});
      }
    }
    if (profile.thoughtLevel && parsedOpts.thoughtConfigId) {
      await rpc
        .request(
          'session/set_config_option',
          { sessionId, configId: parsedOpts.thoughtConfigId, value: profile.thoughtLevel },
          15_000,
        )
        .catch(() => {});
    }

    const effectivePrompt =
      !supportsSystemPromptAppend && options.systemPromptAppend?.trim()
        ? `[System Instructions]\n${options.systemPromptAppend}\n\n${options.prompt}`
        : options.prompt;

    armIdleTimer();
    const promptRes = await rpc.request(
      'session/prompt',
      {
        sessionId,
        prompt: [{ type: 'text', text: effectivePrompt }],
      },
      totalTimeoutMs,
    );
    clearIdleTimer();
    const pRec = asRecord(promptRes);
    const stopReason = typeof pRec?.['stopReason'] === 'string' ? pRec['stopReason'] : null;

    return {
      ok: true,
      profileId: profile.id,
      stopReason,
      text: assistantText,
      toolCallsCount: mcpServer?.getToolCallsCount() ?? 0,
      durationMs: Date.now() - startedAtMs,
      usage: parseUsage(pRec?.['usage']),
    };
  } catch (err) {
    const errorCode = abortedBySignal
      ? 'aborted'
      : timedOut
        ? 'timeout'
        : 'acp_error';
    const errorMessage =
      timedOut && timedOutKind === 'idle'
        ? `ACP 代理空闲超时：连续 ${Math.round(idleTimeoutMs / 1000)}s 无任何思考/文本/工具活动`
        : timedOut && timedOutKind === 'total'
          ? `ACP 代理达到总时长上限（${Math.round(totalTimeoutMs / 1000)}s）`
          : err instanceof Error
            ? err.message
            : String(err);
    return {
      ok: false,
      profileId: profile.id,
      stopReason: null,
      text: assistantText,
      toolCallsCount: mcpServer?.getToolCallsCount() ?? 0,
      durationMs: Date.now() - startedAtMs,
      errorCode,
      errorMessage,
    };
  } finally {
    if (timeoutTimer) clearTimeout(timeoutTimer);
    clearIdleTimer();
    options.signal?.removeEventListener('abort', onExternalAbort);
    if (sessionId && rpc && !abortedBySignal && !timedOut) {
      await rpc.request('session/close', { sessionId }, 3_000).catch(() => {});
    }
    rpc?.close();
    if (child) {
      await terminateProcessTree(child);
    }
    if (mcpServer) {
      await mcpServer.close().catch(() => {});
    }
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}
