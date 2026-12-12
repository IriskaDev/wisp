/**
 * wisp 内核 CLI 启动器（design.md §4.5、§10.2）。
 *
 * 职责边界：
 *   - 为自己拉起的**独立 kernel-entry 子进程**生成随机 control token，经子进程环境交付；
 *     父子 IPC 只回 ready 地址 / pid / bootId，**不广播 token**。
 *   - CLI 交互输入一行一个 JSON-RPC 请求；stdout 一行一个响应 / 通知，日志走 stderr。
 *   - 请求按 id 关联，不把 stdin 全局 await 排序（挂起请求不能挡住 halt）。
 *   - 不附着其他实例、不写 token 发现文件、不从锁文件领取凭据。
 *
 * 内核控制传输仍是 WebSocket（127.0.0.1 随机端口），stdout 只是 CLI 用户界面。
 *
 * **本文件只保留 CLI 专属的副作用**（readline / 原样 stdout 转发 / SIGINT / 退出码）；
 * fork、ready 握手、WS Bearer、按 id 关联全部在 `launcher/kernel-client.ts` 里，
 * 与 Electron 主进程共用同一份实现。
 */

import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

import { KernelClient, KernelClientError } from './launcher/kernel-client.js';
import { runPluginCli } from './cli/plugin-cli.js';

interface CliOptions {
  readonly dataDir: string | null;
  readonly limitsFile: string | null;
  readonly stubMode: string;
  readonly testMode: boolean;
}

function parseArgs(argv: readonly string[]): CliOptions {
  let dataDir: string | null = null;
  let limitsFile: string | null = null;
  let stubMode = 'respond';
  let testMode = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case '--data-dir': {
        dataDir = argv[i + 1] ?? null;
        i += 1;
        break;
      }
      case '--limits': {
        limitsFile = argv[i + 1] ?? null;
        i += 1;
        break;
      }
      case '--stub-mode': {
        stubMode = argv[i + 1] ?? 'respond';
        i += 1;
        break;
      }
      case '--test-mode': {
        testMode = true;
        break;
      }
      default:
        break;
    }
  }

  return { dataDir, limitsFile, stubMode, testMode };
}

async function main(): Promise<void> {
  const rawArgv = process.argv.slice(2);
  const pluginCmdIdx = rawArgv.indexOf('plugin');
  if (pluginCmdIdx >= 0) {
    let presetDataDir: string | null = null;
    for (let i = 0; i < pluginCmdIdx; i += 1) {
      if (rawArgv[i] === '--data-dir') {
        presetDataDir = rawArgv[i + 1] ?? null;
        i += 1;
      }
    }
    const exitCode = await runPluginCli(rawArgv.slice(pluginCmdIdx + 1), presetDataDir);
    process.exit(exitCode);
  }

  const options = parseArgs(rawArgv);
  const entryPath = resolve(
    fileURLToPath(new URL('.', import.meta.url)),
    'kernel-entry.js',
  );

  if (options.dataDir === null) {
    // 保持原有的明确失败语义（不偷偷换目录）
    process.stderr.write('[cli] 失败: 缺少 --data-dir\n');
    process.exit(1);
  }

  const client = new KernelClient({
    dataDir: options.dataDir,
    entryPath,
    ...(options.limitsFile === null ? {} : { limitsFile: options.limitsFile }),
    stubMode:
      options.stubMode === 'ignore' || options.stubMode === 'malformed'
        ? options.stubMode
        : 'respond',
    testMode: options.testMode,
    // CLI 保持原有的子进程日志 inherit 语义
    stdio: 'inherit',
  });

  let shuttingDown = false;
  const finish = (code: number): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    void client.stop().finally(() => {
      process.exit(code);
    });
  };

  // 未就绪 / 启动失败：保留原有可读的失败文案与退出码
  let readyPid = null;
  try {
    const status = await client.start();
    if (status.lifecycle !== 'ready' || status.pid === null) {
      const detail = status.error;
      const suffix =
        detail === null
          ? ''
          : ` ${detail.code}：${detail.message}${
              detail.lockPath === null ? '' : `（锁：${detail.lockPath}）`
            }`;
      process.stderr.write(`[cli] 失败: 内核启动失败${suffix}\n`);
      process.exit(1);
    }
    readyPid = status.pid;
    process.stderr.write(
      `[cli] 内核就绪 pid=${String(status.pid)} bootId=${String(status.bootId)} dataDir=${
        status.dataDir
      } halted=${String(status.halted)}\n`,
    );
  } catch (err: unknown) {
    const message =
      err instanceof KernelClientError
        ? `${err.code}: ${err.message}`
        : err instanceof Error
          ? err.message
          : String(err);
    process.stderr.write(`[cli] 失败: ${message}\n`);
    process.exit(1);
  }
  void readyPid;

  // 原样转发内核消息到 stdout（CLI 的用户界面就是这一行一个 JSON）
  const unsubscribe = client.onRawMessage((text) => {
    process.stdout.write(`${text}\n`);
    if (isKernelStopping(text)) finish(0);
  });

  // 中途崩溃：保留原有退出行为
  client.onLifecycle((state) => {
    if (state === 'crashed') finish(0);
  });

  // 一行一个 JSON-RPC 请求；按 id 关联，不全局串行
  const rl = createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (trimmed === '') return;
    let id: unknown = null;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === 'object' && parsed !== null) {
        id = (parsed as { id?: unknown }).id ?? null;
      }
    } catch {
      process.stdout.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id,
          error: { code: -32600, message: '请求不是合法 JSON', data: { code: 'INVALID_PARAMS' } },
        })}\n`,
      );
      return;
    }
    void client.rawSend(trimmed).catch(() => {
      // 连接已断：按原有行为收尾
      finish(0);
    });
  });
  rl.on('close', () => {
    // stdin 结束不立即退出：等待内核停止或外部信号
  });

  process.on('SIGINT', () => {
    if (client.isConnected()) {
      void client.request('kernel.stop', {}, 5_000).catch(() => undefined);
    } else {
      finish(0);
    }
  });

  void unsubscribe;
}

function isKernelStopping(text: string): boolean {
  try {
    const parsed: unknown = JSON.parse(text);
    return (
      typeof parsed === 'object' &&
      parsed !== null &&
      (parsed as { method?: unknown }).method === 'kernel.stopping'
    );
  } catch {
    return false;
  }
}

main().catch((err: unknown) => {
  process.stderr.write(
    `[cli] 失败: ${err instanceof Error ? err.message : String(err)}\n`,
  );
  process.exit(1);
});
