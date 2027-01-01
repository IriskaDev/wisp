/**
 * `AcpManager`, Cordis `AcpServiceProvider`, and control-plane RPC registrations
 * (`acp.list`, `acp.detect`, `acp.probe`, `acp.save`, `acp.remove`).
 */

import { mkdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Context, Service } from '@deepseek-ai/cordis';
import type {
  AcpProfileSummary,
  AcpService,
  AcpTaskRequest,
  AcpTaskResult,
  ControlService,
} from '@wisp/plugin-api';

import { WispError } from '../kernel/errors.js';
import { isPlainObject, requireExactKeys } from '../kernel/fsutil.js';
import { detectInstalledClis, findAcpPreset, type CommandProbeFn } from './catalog.js';
import { runAcpProbe, runAcpTask } from './client.js';
import {
  AcpProfileStore,
  normalizeAcpTimeoutMs,
  validateAcpArgs,
  validateAcpCommand,
  validateAcpProfileId,
} from './store.js';
import type {
  AcpDetectedPreset,
  AcpPresetId,
  AcpProfileRecord,
  AcpProfileView,
  AcpSaveInput,
} from './types.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_BRIDGE_SCRIPT_PATH = join(HERE, 'mcp-stdio-bridge.mjs');

const VALID_PRESET_IDS = new Set<AcpPresetId>([
  'agy',
  'claude',
  'codex',
  'gemini',
  'opencode',
  'custom',
]);

export interface AcpManagerOptions {
  readonly dataDir: string;
  readonly isGateRunning?: () => boolean;
  readonly commandProbe?: CommandProbeFn;
  readonly bridgeScriptPath?: string;
}

export class AcpManager implements AcpService {
  readonly #store: AcpProfileStore;
  readonly #tempRootDir: string;
  readonly #isGateRunning: () => boolean;
  readonly #commandProbe: CommandProbeFn | undefined;
  readonly #bridgeScriptPath: string;
  #detected: readonly AcpDetectedPreset[] = [];
  readonly #activeControllers = new Set<AbortController>();
  #disposed = false;

  constructor(options: AcpManagerOptions) {
    this.#store = new AcpProfileStore(options.dataDir);
    this.#tempRootDir = join(resolve(options.dataDir), 'kernel', 'acp-tmp');
    this.#isGateRunning = options.isGateRunning ?? (() => true);
    this.#commandProbe = options.commandProbe;
    this.#bridgeScriptPath = options.bridgeScriptPath ?? DEFAULT_BRIDGE_SCRIPT_PATH;
  }

  get store(): AcpProfileStore {
    return this.#store;
  }

  async init(opts?: { readonly skipDetect?: boolean }): Promise<void> {
    await this.#store.load();
    await mkdir(this.#tempRootDir, { recursive: true });
    if (!opts?.skipDetect) {
      await this.refreshDetection().catch(() => {});
    }
  }

  async refreshDetection(): Promise<readonly AcpDetectedPreset[]> {
    this.#detected = await detectInstalledClis(this.#commandProbe);
    return this.#detected;
  }

  listView(): readonly AcpProfileView[] {
    const detectedMap = new Map<string, AcpDetectedPreset>();
    for (const d of this.#detected) detectedMap.set(d.presetId, d);

    const out: AcpProfileView[] = [];
    const seenIds = new Set<string>();

    // First emit all detected/mainstream presets (merged with saved record if any)
    for (const d of this.#detected) {
      const saved = this.#store.get(d.presetId);
      seenIds.add(d.presetId);
      if (saved) {
        out.push({
          id: saved.id,
          presetId: saved.presetId,
          displayName: saved.displayName,
          description: d.description,
          configured: true,
          enabled: saved.enabled,
          detected: d.detected,
          launchMode: d.launchMode,
          detectionNote: d.detectionNote,
          command: saved.command,
          args: [...saved.args],
          model: saved.model,
          thoughtLevel: saved.thoughtLevel,
          timeoutMs: saved.timeoutMs,
          lastProbe: saved.lastProbe,
          updatedAt: saved.updatedAt,
        });
      } else {
        out.push({
          id: d.presetId,
          presetId: d.presetId,
          displayName: d.displayName,
          description: d.description,
          configured: false,
          enabled: false,
          detected: d.detected,
          launchMode: d.launchMode,
          detectionNote: d.detectionNote,
          command: d.defaultCommand,
          args: [...d.defaultArgs],
          model: null,
          thoughtLevel: null,
          timeoutMs: normalizeAcpTimeoutMs(undefined),
          lastProbe: null,
          updatedAt: null,
        });
      }
    }

    // Then emit any saved custom profiles or overrides not covered by detected list
    for (const saved of this.#store.list()) {
      if (seenIds.has(saved.id)) continue;
      const preset = findAcpPreset(saved.presetId);
      const det = detectedMap.get(saved.presetId);
      out.push({
        id: saved.id,
        presetId: saved.presetId,
        displayName: saved.displayName,
        description: preset?.description ?? '自定义 ACP CLI 代理配置',
        configured: true,
        enabled: saved.enabled,
        detected: det?.detected ?? true,
        launchMode: saved.presetId === 'custom' ? 'custom' : (det?.launchMode ?? 'custom'),
        detectionNote: saved.presetId === 'custom' ? '自定义命令' : (det?.detectionNote ?? '已配置'),
        command: saved.command,
        args: [...saved.args],
        model: saved.model,
        thoughtLevel: saved.thoughtLevel,
        timeoutMs: saved.timeoutMs,
        lastProbe: saved.lastProbe,
        updatedAt: saved.updatedAt,
      });
    }

    return out;
  }

  #toSummary(view: AcpProfileView): AcpProfileSummary {
    return {
      id: view.id,
      presetId: view.presetId,
      displayName: view.displayName,
      enabled: view.enabled,
      detected: view.detected,
      model: view.model,
      thoughtLevel: view.thoughtLevel,
      timeoutMs: view.timeoutMs,
    };
  }

  listProfiles(): readonly AcpProfileSummary[] {
    return this.listView().map((v) => this.#toSummary(v));
  }

  getProfile(profileId: string): AcpProfileSummary | undefined {
    const view = this.listView().find((v) => v.id === profileId);
    return view ? this.#toSummary(view) : undefined;
  }

  isProfileReady(profileId: string): boolean {
    if (this.#disposed || !this.#isGateRunning()) return false;
    const saved = this.#store.get(profileId);
    if (!saved || !saved.enabled) return false;
    const det = this.#detected.find((d) => d.presetId === saved.presetId);
    if (saved.presetId !== 'custom' && det && !det.detected) return false;
    return true;
  }

  async saveProfile(input: AcpSaveInput): Promise<AcpProfileView> {
    const id = validateAcpProfileId(input.id);
    const existing = this.#store.get(id);
    const presetId: AcpPresetId =
      input.presetId && VALID_PRESET_IDS.has(input.presetId)
        ? input.presetId
        : (existing?.presetId ?? (findAcpPreset(id as AcpPresetId)?.presetId ?? 'custom'));

    const record: AcpProfileRecord = {
      id,
      presetId,
      displayName: input.displayName.trim().slice(0, 80) || id,
      enabled: input.enabled === true,
      command: validateAcpCommand(input.command),
      args: validateAcpArgs(input.args),
      model:
        input.model === undefined
          ? (existing?.model ?? null)
          : input.model === null || input.model.trim() === ''
            ? null
            : input.model.trim().slice(0, 128),
      thoughtLevel:
        input.thoughtLevel === undefined
          ? (existing?.thoughtLevel ?? null)
          : input.thoughtLevel === null || input.thoughtLevel.trim() === ''
            ? null
            : input.thoughtLevel.trim().slice(0, 64),
      timeoutMs: normalizeAcpTimeoutMs(input.timeoutMs ?? existing?.timeoutMs),
      lastProbe: existing?.lastProbe ?? null,
      updatedAt: new Date().toISOString(),
    };
    await this.#store.upsert(record);
    const view = this.listView().find((v) => v.id === id);
    if (!view) {
      throw new WispError('ACP_PROFILE_NOT_FOUND', `保存后未找到 ACP 配置：${id}`);
    }
    return view;
  }

  async removeProfile(profileId: string): Promise<{ readonly removed: boolean; readonly id: string }> {
    const id = validateAcpProfileId(profileId);
    const removed = await this.#store.remove(id);
    return { removed, id };
  }

  async probeProfile(profileId: string): Promise<AcpProfileView> {
    const id = validateAcpProfileId(profileId);
    const existing = this.#store.get(id);
    const detectedPreset = this.#detected.find((d) => d.presetId === id);

    let command: string;
    let args: readonly string[];
    let presetId: AcpPresetId;
    let displayName: string;
    let enabled: boolean;
    let model: string | null;
    let thoughtLevel: string | null;
    let timeoutMs: number;

    if (existing) {
      command = existing.command;
      args = existing.args;
      presetId = existing.presetId;
      displayName = existing.displayName;
      enabled = existing.enabled;
      model = existing.model;
      thoughtLevel = existing.thoughtLevel;
      timeoutMs = existing.timeoutMs;
    } else if (detectedPreset) {
      command = detectedPreset.defaultCommand;
      args = detectedPreset.defaultArgs;
      presetId = detectedPreset.presetId;
      displayName = detectedPreset.displayName;
      enabled = false;
      model = null;
      thoughtLevel = null;
      timeoutMs = normalizeAcpTimeoutMs(undefined);
    } else {
      throw new WispError('ACP_PROFILE_NOT_FOUND', `未找到 ACP 配置：${id}`);
    }

    await mkdir(this.#tempRootDir, { recursive: true });
    const capabilities = await runAcpProbe({
      command,
      args,
      tempRootDir: this.#tempRootDir,
      timeoutMs: 30_000,
    });

    await this.#store.upsert({
      id,
      presetId,
      displayName,
      enabled,
      command,
      args,
      model,
      thoughtLevel,
      timeoutMs,
      lastProbe: capabilities,
      updatedAt: new Date().toISOString(),
    });

    const view = this.listView().find((v) => v.id === id);
    if (!view) {
      throw new WispError('ACP_PROFILE_NOT_FOUND', `探测后未找到 ACP 配置：${id}`);
    }
    return view;
  }

  async runTask(request: AcpTaskRequest): Promise<AcpTaskResult> {
    if (this.#disposed || !this.#isGateRunning()) {
      return {
        ok: false,
        profileId: request.profileId,
        stopReason: null,
        text: '',
        toolCallsCount: 0,
        durationMs: 0,
        errorCode: 'halted',
        errorMessage: '内核未处于运行状态，已拒绝外部 ACP 调用',
      };
    }

    const profile = this.#store.get(request.profileId);
    if (!profile || !profile.enabled) {
      return {
        ok: false,
        profileId: request.profileId,
        stopReason: null,
        text: '',
        toolCallsCount: 0,
        durationMs: 0,
        errorCode: 'profile_unavailable',
        errorMessage: `ACP 配置 "${request.profileId}" 不存在或未启用`,
      };
    }

    await mkdir(this.#tempRootDir, { recursive: true });

    const localController = new AbortController();
    const forwardAbort = (): void => {
      localController.abort(request.signal?.reason ?? 'caller_aborted');
    };
    if (request.signal) {
      if (request.signal.aborted) {
        forwardAbort();
      } else {
        request.signal.addEventListener('abort', forwardAbort, { once: true });
      }
    }
    this.#activeControllers.add(localController);

    try {
      return await runAcpTask({
        profile,
        prompt: request.prompt,
        ...(request.systemPromptAppend !== undefined
          ? { systemPromptAppend: request.systemPromptAppend }
          : {}),
        ...(request.tools !== undefined ? { tools: request.tools } : {}),
        ...(request.mcpServerName !== undefined ? { mcpServerName: request.mcpServerName } : {}),
        timeoutMs: request.timeoutMs !== undefined ? request.timeoutMs : profile.timeoutMs,
        ...(request.idleTimeoutMs !== undefined ? { idleTimeoutMs: request.idleTimeoutMs } : {}),
        signal: localController.signal,
        tempRootDir: this.#tempRootDir,
        bridgeScriptPath: this.#bridgeScriptPath,
        ...(request.onProgress !== undefined ? { onProgress: request.onProgress } : {}),
      });
    } finally {
      this.#activeControllers.delete(localController);
      request.signal?.removeEventListener('abort', onExternalAbortNoop(forwardAbort));
    }
  }

  haltAll(reason = 'kernel_halt'): void {
    for (const ac of this.#activeControllers) {
      try {
        ac.abort(reason);
      } catch {
        /* ignore */
      }
    }
  }

  dispose(): void {
    this.#disposed = true;
    this.haltAll('acp_manager_disposed');
  }
}

function onExternalAbortNoop(fn: () => void): () => void {
  return fn;
}

/**
 * Cordis `Service` adapter mounted as `ctx.acp`.
 * Uses plain properties (no ES `#private` fields) for Cordis shadow proxy compatibility.
 */
export class AcpServiceProvider extends Service implements AcpService {
  private readonly _manager: AcpService;

  constructor(ctx: Context, manager: AcpService) {
    super(ctx, 'acp');
    this._manager = manager;
  }

  listProfiles(): readonly AcpProfileSummary[] {
    return this._manager.listProfiles();
  }

  getProfile(profileId: string): AcpProfileSummary | undefined {
    return this._manager.getProfile(profileId);
  }

  isProfileReady(profileId: string): boolean {
    return this._manager.isProfileReady(profileId);
  }

  runTask(request: AcpTaskRequest): Promise<AcpTaskResult> {
    return this._manager.runTask(request);
  }
}

function assertParams(
  params: unknown,
  allowedKeys: readonly string[],
  method: string,
): Record<string, unknown> {
  if (!isPlainObject(params)) {
    throw new WispError('INVALID_PARAMS', `${method} 的参数必须是对象`, { method });
  }
  try {
    requireExactKeys(params, allowedKeys, method);
  } catch (err) {
    throw new WispError('INVALID_PARAMS', err instanceof Error ? err.message : String(err), {
      method,
    });
  }
  return params;
}

/**
 * Register the 5 `acp.*` control-plane RPC methods on `ctx.control`.
 */
export function registerAcpControl(
  ctx: { readonly control: ControlService },
  manager: AcpManager,
): () => void {
  const disposers: Array<() => void> = [];
  const cleanup = (): void => {
    while (disposers.length > 0) {
      try {
        disposers.pop()?.();
      } catch {
        /* ignore */
      }
    }
  };

  try {
    disposers.push(
      ctx.control.register('acp.list', (params) => {
        assertParams(params, [], 'acp.list');
        return { profiles: manager.listView() };
      }),
    );

    disposers.push(
      ctx.control.register('acp.detect', async (params) => {
        assertParams(params, [], 'acp.detect');
        await manager.refreshDetection();
        return { profiles: manager.listView() };
      }),
    );

    disposers.push(
      ctx.control.register('acp.probe', async (params) => {
        const p = assertParams(params, ['id'], 'acp.probe');
        if (typeof p['id'] !== 'string') {
          throw new WispError('INVALID_PARAMS', 'acp.probe 的 id 必须是字符串');
        }
        const profile = await manager.probeProfile(p['id']);
        return { profile };
      }),
    );

    disposers.push(
      ctx.control.register('acp.save', async (params) => {
        const p = assertParams(
          params,
          ['id', 'presetId', 'displayName', 'enabled', 'command', 'args', 'model', 'thoughtLevel', 'timeoutMs'],
          'acp.save',
        );
        if (typeof p['id'] !== 'string') {
          throw new WispError('INVALID_PARAMS', 'acp.save 的 id 必须是字符串');
        }
        if (typeof p['displayName'] !== 'string') {
          throw new WispError('INVALID_PARAMS', 'acp.save 的 displayName 必须是字符串');
        }
        if (typeof p['enabled'] !== 'boolean') {
          throw new WispError('INVALID_PARAMS', 'acp.save 的 enabled 必须是布尔值');
        }
        if (typeof p['command'] !== 'string') {
          throw new WispError('INVALID_PARAMS', 'acp.save 的 command 必须是字符串');
        }
        const args = validateAcpArgs(p['args']);
        const presetId =
          typeof p['presetId'] === 'string' && VALID_PRESET_IDS.has(p['presetId'] as AcpPresetId)
            ? (p['presetId'] as AcpPresetId)
            : undefined;
        const model =
          p['model'] === undefined
            ? undefined
            : p['model'] === null
              ? null
              : typeof p['model'] === 'string'
                ? p['model']
                : (() => {
                    throw new WispError('INVALID_PARAMS', 'acp.save 的 model 必须是字符串或 null');
                  })();
        const thoughtLevel =
          p['thoughtLevel'] === undefined
            ? undefined
            : p['thoughtLevel'] === null
              ? null
              : typeof p['thoughtLevel'] === 'string'
                ? p['thoughtLevel']
                : (() => {
                    throw new WispError(
                      'INVALID_PARAMS',
                      'acp.save 的 thoughtLevel 必须是字符串或 null',
                    );
                  })();
        const timeoutMs =
          p['timeoutMs'] === undefined
            ? undefined
            : p['timeoutMs'] === null
              ? 0
              : typeof p['timeoutMs'] === 'number'
                ? p['timeoutMs']
                : (() => {
                    throw new WispError('INVALID_PARAMS', 'acp.save 的 timeoutMs 必须是数字或 null');
                  })();

        const profile = await manager.saveProfile({
          id: p['id'],
          ...(presetId !== undefined ? { presetId } : {}),
          displayName: p['displayName'],
          enabled: p['enabled'],
          command: p['command'],
          args,
          ...(model !== undefined ? { model } : {}),
          ...(thoughtLevel !== undefined ? { thoughtLevel } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        });
        return { profile };
      }),
    );

    disposers.push(
      ctx.control.register('acp.remove', async (params) => {
        const p = assertParams(params, ['id'], 'acp.remove');
        if (typeof p['id'] !== 'string') {
          throw new WispError('INVALID_PARAMS', 'acp.remove 的 id 必须是字符串');
        }
        return await manager.removeProfile(p['id']);
      }),
    );
  } catch (err) {
    cleanup();
    throw err;
  }

  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    cleanup();
  };
}
