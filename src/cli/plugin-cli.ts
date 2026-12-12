/**
 * CLI subcommands for managing external Cordis plugins (`wisp plugin ...`):
 *   - `wisp plugin install <spec> [--data-dir <dir>] [--disable] [--allow-version-mismatch]`
 *   - `wisp plugin list [--data-dir <dir>]`
 *   - `wisp plugin enable <pkg> [--data-dir <dir>]`
 *   - `wisp plugin disable <pkg> [--data-dir <dir>]`
 */

import {
  installPluginPackage,
  loadPluginsConfigV2,
  savePluginsConfigV2,
  type PluginEntryV2,
} from '../core-plugin/index.js';
import { errorMessage, WispError } from '../kernel/errors.js';

interface ParsedPluginArgs {
  readonly subcommand: string | null;
  readonly positionals: readonly string[];
  readonly dataDir: string | null;
  readonly disableOnInstall: boolean;
  readonly allowVersionMismatch: boolean;
}

function parsePluginArgs(argv: readonly string[], presetDataDir: string | null): ParsedPluginArgs {
  let dataDir = presetDataDir;
  let disableOnInstall = false;
  let allowVersionMismatch = false;
  const positionals: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--data-dir') {
      dataDir = argv[i + 1] ?? null;
      i += 1;
      continue;
    }
    if (arg === '--disable') {
      disableOnInstall = true;
      continue;
    }
    if (arg === '--allow-version-mismatch') {
      allowVersionMismatch = true;
      continue;
    }
    positionals.push(arg);
  }

  return {
    subcommand: positionals[0] ?? null,
    positionals: positionals.slice(1),
    dataDir,
    disableOnInstall,
    allowVersionMismatch,
  };
}

function requireDataDir(dataDir: string | null): string {
  if (dataDir === null || dataDir.trim() === '') {
    throw new WispError('INVALID_PARAMS', '缺少 --data-dir 参数');
  }
  return dataDir;
}

function printUsage(): void {
  process.stderr.write(
    [
      '用法：',
      '  wisp plugin install <spec> --data-dir <dir> [--disable] [--allow-version-mismatch]',
      '  wisp plugin list --data-dir <dir>',
      '  wisp plugin enable <package> --data-dir <dir>',
      '  wisp plugin disable <package> --data-dir <dir>',
      '',
    ].join('\n'),
  );
}

async function setPluginEnabled(
  dataDir: string,
  pkg: string,
  enabled: boolean,
): Promise<PluginEntryV2> {
  const current = await loadPluginsConfigV2(dataDir);
  const idx = current.plugins.findIndex((entry) => entry.package === pkg);
  if (idx < 0) {
    throw new WispError('PLUGIN_NOT_FOUND', `插件未注册：${pkg}`, { package: pkg });
  }
  const updated: PluginEntryV2 = {
    ...current.plugins[idx]!,
    enabled,
  };
  const nextPlugins = current.plugins.map((entry, i) => (i === idx ? updated : entry));
  await savePluginsConfigV2(dataDir, {
    version: 2,
    plugins: nextPlugins,
  });
  return updated;
}

export async function runPluginCli(
  argv: readonly string[],
  presetDataDir: string | null = null,
): Promise<number> {
  try {
    const parsed = parsePluginArgs(argv, presetDataDir);
    if (parsed.subcommand === null || parsed.subcommand === '--help' || parsed.subcommand === '-h') {
      printUsage();
      return parsed.subcommand === null ? 1 : 0;
    }

    const dataDir = requireDataDir(parsed.dataDir);

    switch (parsed.subcommand) {
      case 'install': {
        const spec = parsed.positionals[0];
        if (spec === undefined || spec.trim() === '') {
          throw new WispError('INVALID_PARAMS', 'plugin install 缺少 <spec> 参数');
        }
        const result = await installPluginPackage({
          dataDir,
          spec,
          enable: !parsed.disableOnInstall,
          ...(parsed.allowVersionMismatch ? { allowVersionMismatch: true } : {}),
        });
        process.stdout.write(`${JSON.stringify(result)}\n`);
        return 0;
      }

      case 'list': {
        const cfg = await loadPluginsConfigV2(dataDir);
        process.stdout.write(`${JSON.stringify({ version: cfg.version, plugins: cfg.plugins })}\n`);
        return 0;
      }

      case 'enable': {
        const pkg = parsed.positionals[0];
        if (pkg === undefined || pkg.trim() === '') {
          throw new WispError('INVALID_PARAMS', 'plugin enable 缺少 <package> 参数');
        }
        const plugin = await setPluginEnabled(dataDir, pkg, true);
        process.stdout.write(`${JSON.stringify({ plugin })}\n`);
        return 0;
      }

      case 'disable': {
        const pkg = parsed.positionals[0];
        if (pkg === undefined || pkg.trim() === '') {
          throw new WispError('INVALID_PARAMS', 'plugin disable 缺少 <package> 参数');
        }
        const plugin = await setPluginEnabled(dataDir, pkg, false);
        process.stdout.write(`${JSON.stringify({ plugin })}\n`);
        return 0;
      }

      default: {
        process.stderr.write(`[cli] 未知 plugin 子命令：${parsed.subcommand}\n`);
        printUsage();
        return 1;
      }
    }
  } catch (err: unknown) {
    process.stderr.write(`[cli] plugin 失败: ${errorMessage(err)}\n`);
    return 1;
  }
}
