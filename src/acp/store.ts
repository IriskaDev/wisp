/**
 * Atomic JSON store for configured ACP agent profiles (`<dataDir>/kernel/acp-agents.json`).
 */

import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import { WispError } from '../kernel/errors.js';
import { atomicWriteFile, isPlainObject } from '../kernel/fsutil.js';
import {
  ACP_PROFILE_ID_RE,
  DEFAULT_ACP_TIMEOUT_MS,
  MAX_ACP_TIMEOUT_MS,
  type AcpConfigOptionChoice,
  type AcpModelOption,
  type AcpPresetId,
  type AcpProbedCapabilities,
  type AcpProfileRecord,
} from './types.js';

const VALID_PRESETS = new Set<AcpPresetId>([
  'agy',
  'claude',
  'codex',
  'gemini',
  'opencode',
  'custom',
]);

interface AcpAgentsDocument {
  readonly schemaVersion: 1;
  readonly profiles: readonly AcpProfileRecord[];
}

export function normalizeAcpTimeoutMs(value: unknown): number {
  if (value === 0 || value === null) {
    return 0;
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return DEFAULT_ACP_TIMEOUT_MS;
  }
  return Math.max(30_000, Math.min(MAX_ACP_TIMEOUT_MS, Math.round(value)));
}

export function validateAcpProfileId(id: string): string {
  const trimmed = id.trim();
  if (!ACP_PROFILE_ID_RE.test(trimmed)) {
    throw new WispError(
      'INVALID_PARAMS',
      `ACP 配置 ID 非法（需匹配 ${ACP_PROFILE_ID_RE.source}）：${id}`,
      { field: 'id' },
    );
  }
  return trimmed;
}

export function validateAcpCommand(command: string): string {
  if (
    typeof command !== 'string' ||
    command.trim() === '' ||
    command.length > 256 ||
    /[\0\r\n]/.test(command)
  ) {
    throw new WispError('INVALID_PARAMS', 'ACP 启动命令必须是非空单行字符串（<= 256 字符）', {
      field: 'command',
    });
  }
  return command.trim();
}

export function validateAcpArgs(args: unknown): string[] {
  if (!Array.isArray(args)) {
    throw new WispError('INVALID_PARAMS', 'ACP 参数列表必须是字符串数组', { field: 'args' });
  }
  if (args.length > 32) {
    throw new WispError('INVALID_PARAMS', 'ACP 参数列表最多 32 项', { field: 'args' });
  }
  return args.map((item, idx) => {
    if (typeof item !== 'string' || item.length > 256 || /[\0\r\n]/.test(item)) {
      throw new WispError('INVALID_PARAMS', `ACP 参数 [${idx}] 非法`, { field: `args.${idx}` });
    }
    return item;
  });
}

function normalizeProbedCapabilities(raw: unknown): AcpProbedCapabilities | null {
  if (!isPlainObject(raw)) return null;
  const availableModels: AcpModelOption[] = [];
  if (Array.isArray(raw['availableModels'])) {
    for (const item of raw['availableModels'].slice(0, 128)) {
      if (!isPlainObject(item)) continue;
      const id = typeof item['id'] === 'string' ? item['id'].trim() : '';
      const name = typeof item['name'] === 'string' ? item['name'].trim() : id;
      if (id !== '') availableModels.push({ id, name: name || id });
    }
  }
  const thoughtLevelOptions: AcpConfigOptionChoice[] = [];
  if (Array.isArray(raw['thoughtLevelOptions'])) {
    for (const item of raw['thoughtLevelOptions'].slice(0, 32)) {
      if (!isPlainObject(item)) continue;
      const value = typeof item['value'] === 'string' ? item['value'].trim() : '';
      const name = typeof item['name'] === 'string' ? item['name'].trim() : value;
      const description = typeof item['description'] === 'string' ? item['description'].trim() : undefined;
      if (value !== '') {
        thoughtLevelOptions.push({
          value,
          name: name || value,
          ...(description ? { description } : {}),
        });
      }
    }
  }
  return {
    agentName: typeof raw['agentName'] === 'string' ? raw['agentName'] : null,
    agentVersion: typeof raw['agentVersion'] === 'string' ? raw['agentVersion'] : null,
    supportsHttpMcp: raw['supportsHttpMcp'] === true,
    supportsImagePrompt: raw['supportsImagePrompt'] === true,
    supportsSystemPromptAppend: raw['supportsSystemPromptAppend'] === true,
    availableModels,
    thoughtLevelOptions,
    probedAtMs: typeof raw['probedAtMs'] === 'number' && Number.isFinite(raw['probedAtMs'])
      ? Math.max(0, Math.round(raw['probedAtMs']))
      : 0,
  };
}

function normalizeRecord(raw: unknown): AcpProfileRecord | null {
  if (!isPlainObject(raw)) return null;
  const rawId = typeof raw['id'] === 'string' ? raw['id'].trim() : '';
  if (!ACP_PROFILE_ID_RE.test(rawId)) return null;
  const rawPreset = typeof raw['presetId'] === 'string' ? raw['presetId'].trim() : 'custom';
  const presetId: AcpPresetId = VALID_PRESETS.has(rawPreset as AcpPresetId)
    ? (rawPreset as AcpPresetId)
    : 'custom';
  const rawDisplay = typeof raw['displayName'] === 'string' ? raw['displayName'].trim() : rawId;
  const rawCommand = typeof raw['command'] === 'string' ? raw['command'].trim() : '';
  if (rawCommand === '' || /[\0\r\n]/.test(rawCommand)) return null;
  const args = Array.isArray(raw['args'])
    ? raw['args']
        .filter((x): x is string => typeof x === 'string' && x.length <= 256 && !/[\0\r\n]/.test(x))
        .slice(0, 32)
    : [];
  const model =
    typeof raw['model'] === 'string' && raw['model'].trim() !== ''
      ? raw['model'].trim().slice(0, 128)
      : null;
  const thoughtLevel =
    typeof raw['thoughtLevel'] === 'string' && raw['thoughtLevel'].trim() !== ''
      ? raw['thoughtLevel'].trim().slice(0, 64)
      : null;

  return {
    id: rawId,
    presetId,
    displayName: rawDisplay.slice(0, 80) || rawId,
    enabled: raw['enabled'] === true,
    command: rawCommand.slice(0, 256),
    args,
    model,
    thoughtLevel,
    timeoutMs: normalizeAcpTimeoutMs(raw['timeoutMs']),
    lastProbe: normalizeProbedCapabilities(raw['lastProbe']),
    updatedAt: typeof raw['updatedAt'] === 'string' ? raw['updatedAt'] : new Date().toISOString(),
  };
}

export class AcpProfileStore {
  readonly #path: string;
  #profiles = new Map<string, AcpProfileRecord>();
  #loaded = false;
  #writeChain: Promise<void> = Promise.resolve();

  constructor(dataDir: string) {
    this.#path = join(resolve(dataDir), 'kernel', 'acp-agents.json');
  }

  get filePath(): string {
    return this.#path;
  }

  async load(): Promise<void> {
    let text: string;
    try {
      text = await readFile(this.#path, 'utf8');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === 'ENOENT') {
        this.#profiles.clear();
        this.#loaded = true;
        return;
      }
      throw new WispError('ACP_STORE_CORRUPT', '无法读取 acp-agents.json', {
        reason: code ?? 'READ_FAILED',
      });
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new WispError('ACP_STORE_CORRUPT', 'acp-agents.json 不是合法 JSON');
    }

    if (!isPlainObject(parsed) || parsed['schemaVersion'] !== 1 || !Array.isArray(parsed['profiles'])) {
      throw new WispError('ACP_STORE_CORRUPT', 'acp-agents.json 格式或版本无效');
    }

    const next = new Map<string, AcpProfileRecord>();
    for (const item of parsed['profiles']) {
      const rec = normalizeRecord(item);
      if (rec) next.set(rec.id, rec);
    }
    this.#profiles = next;
    this.#loaded = true;
  }

  list(): readonly AcpProfileRecord[] {
    return [...this.#profiles.values()];
  }

  get(id: string): AcpProfileRecord | undefined {
    return this.#profiles.get(id);
  }

  async upsert(record: AcpProfileRecord): Promise<AcpProfileRecord> {
    const id = validateAcpProfileId(record.id);
    const presetId: AcpPresetId = VALID_PRESETS.has(record.presetId) ? record.presetId : 'custom';
    const displayName = record.displayName.trim().slice(0, 80) || id;
    const command = validateAcpCommand(record.command);
    const args = validateAcpArgs(record.args);
    const model =
      typeof record.model === 'string' && record.model.trim() !== ''
        ? record.model.trim().slice(0, 128)
        : null;
    const thoughtLevel =
      typeof record.thoughtLevel === 'string' && record.thoughtLevel.trim() !== ''
        ? record.thoughtLevel.trim().slice(0, 64)
        : null;
    const normalized: AcpProfileRecord = {
      id,
      presetId,
      displayName,
      enabled: record.enabled === true,
      command,
      args,
      model,
      thoughtLevel,
      timeoutMs: normalizeAcpTimeoutMs(record.timeoutMs),
      lastProbe: normalizeProbedCapabilities(record.lastProbe),
      updatedAt: new Date().toISOString(),
    };
    this.#profiles.set(id, normalized);
    await this.#persist();
    return normalized;
  }

  async remove(id: string): Promise<boolean> {
    const existed = this.#profiles.delete(id);
    if (existed) {
      await this.#persist();
    }
    return existed;
  }

  #persist(): Promise<void> {
    const snapshot: AcpAgentsDocument = {
      schemaVersion: 1,
      profiles: [...this.#profiles.values()],
    };
    const serialized = `${JSON.stringify(snapshot, null, 2)}\n`;
    const run = this.#writeChain.then(async () => {
      if (!this.#loaded) {
        this.#loaded = true;
      }
      await mkdir(dirname(this.#path), { recursive: true });
      await atomicWriteFile(this.#path, serialized);
    });
    this.#writeChain = run.catch(() => {});
    return run;
  }
}
