/**
 * Mainstream ACP-compatible CLI presets and PATH detection.
 *
 * Security note: exposes only boolean detection status, launch mode, and safe
 * command/args strings — NEVER returns raw host absolute paths.
 */

import { execFile } from 'node:child_process';
import type { AcpDetectedPreset, AcpPresetId } from './types.js';

export interface AcpPresetDefinition {
  readonly presetId: Exclude<AcpPresetId, 'custom'>;
  readonly displayName: string;
  readonly description: string;
  readonly nativeCommand: string;
  readonly nativeArgs: readonly string[];
  readonly adapterBin?: readonly string[];
  readonly adapterNpxPackage?: string;
  readonly baseCliCommand?: string;
  readonly baseCliLabel?: string;
}

export const ACP_CLI_PRESETS: readonly AcpPresetDefinition[] = [
  {
    presetId: 'agy',
    displayName: 'Antigravity CLI (AGY)',
    description: 'Google Antigravity 命令行代理，原生支持 ACP、HTTP MCP、图片输入与思考强度调节。',
    nativeCommand: 'agy',
    nativeArgs: ['acp', '--include-default-customizations=false', '--sandbox'],
  },
  {
    presetId: 'claude',
    displayName: 'Claude Code (ACP)',
    description: 'Anthropic Claude Code 代理，通过原生 ACP 适配器或 npx 适配器接入。',
    nativeCommand: 'claude-agent-acp',
    nativeArgs: [],
    adapterBin: ['claude-agent-acp', 'claude-code-acp'],
    adapterNpxPackage: '@agentclientprotocol/claude-agent-acp',
    baseCliCommand: 'claude',
    baseCliLabel: 'claude',
  },
  {
    presetId: 'codex',
    displayName: 'OpenAI Codex CLI (ACP)',
    description: 'OpenAI Codex 命令行代理，通过 codex-acp 适配器或 npx 适配器接入。',
    nativeCommand: 'codex-acp',
    nativeArgs: [],
    adapterBin: ['codex-acp'],
    adapterNpxPackage: '@agentclientprotocol/codex-acp',
    baseCliCommand: 'codex',
    baseCliLabel: 'codex',
  },
  {
    presetId: 'gemini',
    displayName: 'Gemini CLI',
    description: 'Google Gemini 命令行代理，通过 --acp 原生模式接入。',
    nativeCommand: 'gemini',
    nativeArgs: ['--acp'],
  },
  {
    presetId: 'opencode',
    displayName: 'OpenCode',
    description: 'OpenCode 开源编程代理，通过 acp 子命令原生接入。',
    nativeCommand: 'opencode',
    nativeArgs: ['acp'],
  },
];

export type CommandProbeFn = (bin: string) => Promise<boolean>;

/**
 * Check whether a binary name is resolvable on PATH using `where.exe` (win32)
 * or `which` (POSIX), with a short timeout and zero stdout path leakage.
 */
export function defaultCommandProbe(bin: string): Promise<boolean> {
  if (!/^[a-zA-Z0-9._-]+$/.test(bin)) {
    return Promise.resolve(false);
  }
  const locator = process.platform === 'win32' ? 'where.exe' : 'which';
  return new Promise((resolve) => {
    execFile(
      locator,
      [bin],
      { timeout: 3_000, windowsHide: true },
      (err, stdout) => {
        if (err) {
          resolve(false);
          return;
        }
        resolve(typeof stdout === 'string' && stdout.trim().length > 0);
      },
    );
  });
}

export function findAcpPreset(presetId: AcpPresetId): AcpPresetDefinition | undefined {
  return ACP_CLI_PRESETS.find((p) => p.presetId === presetId);
}

/**
 * Probe all mainstream ACP-compatible CLIs in parallel.
 */
export async function detectInstalledClis(
  commandProbe: CommandProbeFn = defaultCommandProbe,
): Promise<readonly AcpDetectedPreset[]> {
  const uniqueBins = new Set<string>();
  let needsNpx = false;
  for (const preset of ACP_CLI_PRESETS) {
    uniqueBins.add(preset.nativeCommand);
    if (preset.adapterBin) {
      for (const b of preset.adapterBin) uniqueBins.add(b);
    }
    if (preset.baseCliCommand) {
      uniqueBins.add(preset.baseCliCommand);
    }
    if (preset.adapterNpxPackage) {
      needsNpx = true;
    }
  }
  if (needsNpx) uniqueBins.add('npx');

  const binResults = new Map<string, boolean>();
  await Promise.all(
    [...uniqueBins].map(async (bin) => {
      try {
        binResults.set(bin, await commandProbe(bin));
      } catch {
        binResults.set(bin, false);
      }
    }),
  );

  const hasNpx = binResults.get('npx') === true;

  return ACP_CLI_PRESETS.map((preset): AcpDetectedPreset => {
    if (preset.adapterBin && preset.adapterNpxPackage && preset.baseCliCommand) {
      const foundAdapter = preset.adapterBin.find((b) => binResults.get(b) === true);
      if (foundAdapter) {
        return {
          presetId: preset.presetId,
          displayName: preset.displayName,
          description: preset.description,
          detected: true,
          launchMode: 'native',
          defaultCommand: foundAdapter,
          defaultArgs: [...preset.nativeArgs],
          detectionNote: `已检测到原生 ACP 适配器（${foundAdapter}）`,
        };
      }
      if (binResults.get(preset.baseCliCommand) === true && hasNpx) {
        return {
          presetId: preset.presetId,
          displayName: preset.displayName,
          description: preset.description,
          detected: true,
          launchMode: 'npx-adapter',
          defaultCommand: 'npx',
          defaultArgs: ['-y', preset.adapterNpxPackage],
          detectionNote: `已检测到 ${preset.baseCliLabel ?? preset.baseCliCommand}，将通过 npx 启动 ${preset.adapterNpxPackage}`,
        };
      }
      if (binResults.get(preset.baseCliCommand) === true) {
        return {
          presetId: preset.presetId,
          displayName: preset.displayName,
          description: preset.description,
          detected: false,
          launchMode: 'npx-adapter',
          defaultCommand: 'npx',
          defaultArgs: ['-y', preset.adapterNpxPackage],
          detectionNote: `已检测到 ${preset.baseCliLabel ?? preset.baseCliCommand}，但未检测到 npx 或 ${preset.adapterBin[0]}`,
        };
      }
      return {
        presetId: preset.presetId,
        displayName: preset.displayName,
        description: preset.description,
        detected: false,
        launchMode: 'npx-adapter',
        defaultCommand: 'npx',
        defaultArgs: ['-y', preset.adapterNpxPackage],
        detectionNote: `未检测到本机 ${preset.baseCliLabel ?? preset.baseCliCommand} 或 ${preset.adapterBin[0]}`,
      };
    }

    const foundNative = binResults.get(preset.nativeCommand) === true;
    return {
      presetId: preset.presetId,
      displayName: preset.displayName,
      description: preset.description,
      detected: foundNative,
      launchMode: 'native',
      defaultCommand: preset.nativeCommand,
      defaultArgs: [...preset.nativeArgs],
      detectionNote: foundNative
        ? `已检测到本机 CLI（${preset.nativeCommand}）`
        : `未在 PATH 中检测到 ${preset.nativeCommand}`,
    };
  });
}
