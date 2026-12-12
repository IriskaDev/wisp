/**
 * 内核子进程入口（`kernel-entry`）。
 *
 * 由 CLI / Desktop 启动器 fork；从环境变量取 dataDir / limits / stub-mode / test-mode，
 * 以及本次 control token 与父子 ready 通道。父进程只透过 IPC 收 ready 信息，
 * never 收到 token。
 *
 * 装配结构（微内核 Cordis 架构）：
 *   1. `Kernel.start()` 装配 L0/L1 `CordisHost`、`ToolRegistryService`、`PromptRegistryService`、
 *      `EntityLoopRunner` 与核心内置插件（`@wisp/plugin-memory` / `@wisp/plugin-silence` /
 *      `@wisp/plugin-peer-chat`）并绑定 `ControlApi`。
 *   2. 当 `WISP_PLUGINS !== '0'` 时，在此挂载共享游戏领域内置插件 `@wisp/play`（含 `WorldNotesStore`、
 *      `SessionMemoryBuffer`、`SessionDistiller`）、启动 `PluginLoaderV2` 加载 `<dataDir>/kernel/plugins.json` v2
 *      声明的外部 Cordis 插件，并注册 `plugins.{list,enable,disable,configure}` 控制面 RPC。
 */

import { readFile } from 'node:fs/promises';
import type { TurnCommittedRecord } from '@wisp/plugin-api';

import { Kernel, WISP_KERNEL_VERSION } from './kernel/kernel.js';
import { startControlServer } from './control/server.js';
import { WispError, errorMessage } from './kernel/errors.js';
import {
  PluginLoaderV2,
  PluginSecretOwnerRegistry,
  registerPluginControlV2,
} from './core-plugin/index.js';
import playPlugin, { type PlayAutonomyScheduler } from './builtin-plugins/play/index.js';
import type { PlayBroker } from './play/broker.js';
import { WorldNotesStore } from './play/world-notes.js';
import {
  SessionMemoryBuffer,
  captureCommittedTurnForSessionBuffer,
} from './memory/session-buffer.js';
import { SessionDistiller } from './memory/distiller.js';

interface ReadyMessage {
  readonly type: 'ready';
  readonly address: string;
  readonly port: number;
  readonly pid: number;
  readonly bootId: string;
  readonly dataDir: string;
  readonly halted: boolean;
  readonly testMode: boolean;
  /** 插件系统状态：禁用 / 就绪 / 装配失败。 */
  readonly pluginStatus: 'disabled' | 'ready' | 'failed';
  readonly pluginError: string | null;
}

interface FailedMessage {
  readonly type: 'failed';
  readonly code: string;
  readonly message: string;
  readonly lockPath: string | null;
  /** 锁里记录的占用者 pid（KERNEL_LOCKED 时给出，便于人工核对） */
  readonly pid: number | null;
}

async function main(): Promise<void> {
  const dataDir = process.env['WISP_DATA_DIR'] ?? '';
  const token = process.env['WISP_CONTROL_TOKEN'] ?? '';
  const stubMode = process.env['WISP_STUB_MODE'] ?? 'respond';
  const testMode = process.env['WISP_TEST_MODE'] === '1';
  const limitsPath = process.env['WISP_LIMITS_FILE'] ?? '';
  const useHttpGateway = process.env['WISP_HTTP_GATEWAY'] === '1';

  if (dataDir === '' || token === '') {
    throw new WispError('INVALID_PARAMS', 'kernel-entry 缺 WISP_DATA_DIR 或 WISP_CONTROL_TOKEN');
  }

  let limitsOverride: unknown = undefined;
  if (limitsPath !== '') {
    const text = await readFile(limitsPath, 'utf8');
    limitsOverride = JSON.parse(text);
  }

  const kernel = new Kernel({
    dataDir,
    ...(stubMode === 'respond' || stubMode === 'ignore' || stubMode === 'malformed'
      ? { stubMode }
      : { stubMode: 'respond' }),
    ...(useHttpGateway ? { useHttpGateway: true } : {}),
    testMode,
    ...(limitsOverride === undefined ? {} : { limitsOverride }),
  });

  let onShutdown: (() => void) | null = null;

  const shutdown = (): void => {
    void (async () => {
      try {
        onShutdown?.();
        await kernel.stop();
        process.exit(0);
      } catch {
        process.exit(1);
      }
    })();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  try {
    await kernel.start();
  } catch (err: unknown) {
    const code = err instanceof WispError ? err.code : 'INTERNAL';
    const data = err instanceof WispError ? err.data : {};
    const lockPath = typeof data['lockPath'] === 'string' ? data['lockPath'] : null;
    const holderPid = typeof data['pid'] === 'number' ? data['pid'] : null;
    const failed: FailedMessage = {
      type: 'failed',
      code,
      message: errorMessage(err),
      lockPath,
      pid: holderPid,
    };
    process.send?.(failed);
    process.stderr.write(`[kernel] 启动失败 ${code}: ${errorMessage(err)}\n`);
    process.exit(1);
    return;
  }

  const control = kernel.control;
  let pluginStatus: 'disabled' | 'ready' | 'failed' = 'disabled';
  let pluginError: string | null = null;

  if (process.env['WISP_PLUGINS'] !== '0') {
    try {
      const host = kernel.cordisHost;
      const worldNotes = new WorldNotesStore({ dataDir: kernel.dataDir });
      const sessionBuffer = new SessionMemoryBuffer();
      const distiller = new SessionDistiller({
        scheduler: kernel.scheduler,
        fence: kernel.fence(),
        gate: kernel.gate(),
        maxInputTokens: kernel.requirePolicy().request.maxInputTokens,
        // 与主循环同一条解析口径：提炼的输入预算也必须按**这台端点上的这个模型**
        // 的真实窗口算，否则 1M 模型会被旧 64K 默认值截断、小窗口模型会被放行超限。
        resolveContextWindow: (input) => kernel.resolveEntityContextWindow(input),
        worldNotes,
        // 后台提炼的思考过程同样按开关落到该实体专属 transcripts。
        recorder: kernel.recorder(),
        shouldCaptureReasoning: () => kernel.isCaptureReasoningEnabled(),
        bootId: kernel.bootId,
        systemConstraintsVersion: kernel.requirePersonaConfig().systemConstraintsVersion,
        assemblyOrderVersion: kernel.requirePersonaConfig().assemblyOrderVersion,
        getEntityRuntime: (entityId) => {
          const rt = kernel.entityManager().get(entityId);
          const stateEntry = kernel.state.entities[entityId];
          if (rt === undefined || stateEntry === undefined) return null;
          // 回收站里的实体没有记忆句柄（`markDeleting` 已关库），也没有任何
          // 可提炼的在途会话 —— 返回 null 让提炼器安静跳过，而不是拿着 null
          // 句柄往下走（那会在第一次 `handle.recall` 时炸）。
          if (rt.handle === null || stateEntry.status === 'deleting') return null;
          const policy = kernel.requirePolicy();
          return {
            config: rt.config,
            persona: rt.persona,
            handle: rt.handle,
            status: stateEntry.status,
            stamp: {
              bootId: kernel.bootId,
              entityId,
              runEpoch: stateEntry.runEpoch,
              controlEpoch: stateEntry.controlEpoch,
              configVersion: rt.config.configVersion,
              personaFingerprint: rt.config.persona.fingerprint,
              session: null,
            },
            entityPolicy: policy.entities[entityId] ?? policy.entityDefaults,
          };
        },
        onLog: (msg) => process.stderr.write(`${msg}\n`),
      });

      let playBroker: PlayBroker | null = null;
      let playAutonomyScheduler: PlayAutonomyScheduler | null = null;
      let restoreCancelled = false;

      // 挂载共享游戏领域插件 `@wisp/play`（提供 `ctx.play` + `play.*` RPC + 游玩工具与自主节律调度）
      host.rootCtx.plugin(playPlugin, {
        dataDir: kernel.dataDir,
        worldNotesStore: worldNotes,
        entityDeleting: (entityId) => {
          const rt = kernel.entityManager().get(entityId);
          return rt !== undefined && rt.status === 'deleting';
        },
        entityInactive: (entityId) => {
          const rt = kernel.entityManager().get(entityId);
          return rt === undefined || rt.status !== 'active';
        },
        isMainLoopBusy: (entityId) => kernel.loopRunner.isLoopBusy(entityId, 'main'),
        onSessionStart: async (ev) => {
          sessionBuffer.startSession({
            entityId: ev.entityId,
            pluginId: ev.pluginId,
            gameId: ev.gameId,
            saveKey: ev.saveKey,
            worldKey: ev.worldKey,
            worldLabel: ev.worldLabel,
            startedAtMs: ev.atMs,
          });
        },
        onSessionAbort: (entityId) => {
          sessionBuffer.clearEntity(entityId);
        },
        onSessionEnd: (ev) => {
          const batch = sessionBuffer.endSession(ev.entityId, ev.atMs, ev.trigger);
          if (batch !== null) {
            void distiller
              .enqueue(batch)
              .then((outcome) => {
                if (
                  !outcome.ok &&
                  outcome.status !== 'cancelled' &&
                  outcome.status !== 'dropped-stale' &&
                  outcome.status !== 'dropped-inactive'
                ) {
                  process.stderr.write(
                    `[kernel] 离场记忆提炼未落库（${ev.entityId}，${outcome.status}）：${outcome.reason ?? ''}\n`,
                  );
                }
              })
              .catch((err: unknown) => {
                process.stderr.write(
                  `[kernel] 离场记忆提炼异常（${ev.entityId}）：${errorMessage(err)}\n`,
                );
              });
          }
        },
        onBrokerReady: (broker) => {
          playBroker = broker;
        },
        onAutonomySchedulerReady: (scheduler) => {
          playAutonomyScheduler = scheduler;
        },
      });

      // 通过 `turn/post-commit` 钩子喂入游玩高光缓冲并在达到长局阈值时触发分段提炼
      host.rootCtx.on('turn/post-commit', (record: TurnCommittedRecord) => {
        if (record.loopKind !== 'main') return;
        if (sessionBuffer.activeSession(record.entityId) === null) return;

        captureCommittedTurnForSessionBuffer(sessionBuffer, record);

        const checkpointBatch = sessionBuffer.drainCheckpoint(record.entityId, Date.now());
        if (checkpointBatch !== null) {
          void distiller.enqueue(checkpointBatch).catch((err: unknown) => {
            process.stderr.write(
              `[kernel] 分段记忆提炼异常（${record.entityId}）：${errorMessage(err)}\n`,
            );
          });
        }
      });

      kernel.onEntityStatusChange((entityId, status) => {
        playAutonomyScheduler?.onEntityStatusChange(entityId, status);
        if (status === 'deleting') {
          distiller.cancelEntity(entityId, 'entity-deleting');
          sessionBuffer.clearEntity(entityId);
          worldNotes.clearCacheForEntity(entityId);
        } else if (status === 'paused') {
          distiller.cancelEntity(entityId, 'entity-paused');
        }
      });

      // 内核权威不可变插件密钥归属表（`<dataDir>/kernel/plugin-secret-owners.json`），
      // 严禁跨插件串读、禁止通过非 writeOnly/字符串字段窃取引用，并保护仍被所属插件引用的密钥不被提供商 GC 误删
      let pluginLoaderRef: PluginLoaderV2 | null = null;
      const secretOwnerRegistry = new PluginSecretOwnerRegistry({
        dataDir: kernel.dataDir,
        isProviderSecretRef: (ref) =>
          kernel.providers.store.list().some((rec) => rec.secretRef === ref),
        getLoadedPlugin: (pkgOrId) => {
          const summary = pluginLoaderRef?.get(pkgOrId);
          return summary === undefined
            ? undefined
            : { pluginId: summary.pluginId, package: summary.package };
        },
      });
      await secretOwnerRegistry.load();
      kernel.setPluginSecretRefsProvider(() => secretOwnerRegistry.activeSecretRefs());
      kernel.setPluginSecretAuthorize((namespace, ref) =>
        secretOwnerRegistry.authorize(namespace, ref),
      );

      // 启动轻量化外部 Cordis 插件加载器（PluginLoaderV2）
      const pluginLoader = new PluginLoaderV2({
        dataDir: kernel.dataDir,
        rootCtx: host.rootCtx,
        kernelVersion: WISP_KERNEL_VERSION,
        secrets: host.secrets,
        persistSecret: async (namespace, plaintext) => {
          const ref = await kernel.providers.persistPluginSecret(plaintext);
          await secretOwnerRegistry.registerOwner(ref, namespace);
          return ref;
        },
        onConfigPersisted: async () => {
          await secretOwnerRegistry.refreshFromPluginsConfig({ allowSeed: false });
        },
        onPluginError: (pkg, code, message) => {
          process.stderr.write(`[kernel] 外部插件 ${pkg} 加载异常（${code}）：${message}\n`);
        },
      });
      pluginLoaderRef = pluginLoader;

      registerPluginControlV2(host.rootCtx, pluginLoader);

      onShutdown = () => {
        restoreCancelled = true;
        distiller.cancelAll();
        sessionBuffer.clearAll();
      };
      kernel.onBeforeStop(async () => {
        restoreCancelled = true;
        distiller.cancelAll();
        sessionBuffer.clearAll();
        await pluginLoader.disposeAll();
      });

      const loaded = await pluginLoader.loadAll();
      await secretOwnerRegistry.refreshFromPluginsConfig({ allowSeed: false });

      const activeCount = loaded.filter((p) => p.state === 'active').length;
      pluginStatus = 'ready';
      process.stderr.write(
        `[kernel] Cordis 插件系统已就绪，已加载外部插件 ${activeCount}/${loaded.length} 个\n`,
      );

      // 外部插件就绪后异步恢复重启前在世界里的实体存档（可取消；halted 时延后至 kernel/resume，且跳过 paused/deleting 实体）
      if (playBroker !== null) {
        const brokerRef: PlayBroker = playBroker;
        let restoreStarted = false;
        const runStartupRestore = (): void => {
          if (restoreStarted || restoreCancelled) return;
          if (kernel.status().halted) return;
          restoreStarted = true;
          void (async () => {
            try {
              let restoredTotal = 0;
              let skippedTotal = 0;
              for (const rt of kernel.entityManager().list()) {
                if (restoreCancelled || kernel.status().halted) break;
                const liveStatus = kernel.state.entities[rt.config.id]?.status ?? rt.status;
                if (liveStatus !== 'active') continue;
                try {
                  const r = await brokerRef.restore(rt.config.id);
                  restoredTotal += r.restored;
                  skippedTotal += r.skipped;
                } catch (err: unknown) {
                  process.stderr.write(
                    `[kernel] 恢复 ${rt.config.id} 的存档失败：${errorMessage(err)}\n`,
                  );
                }
              }
              if (restoredTotal > 0 || skippedTotal > 0) {
                process.stderr.write(
                  `[kernel] 重启恢复：已接回 ${restoredTotal} 个，跳过 ${skippedTotal} 个\n`,
                );
              }
            } catch (err: unknown) {
              process.stderr.write(`[kernel] 重启恢复流程失败：${errorMessage(err)}\n`);
            }
          })();
        };

        if (kernel.status().halted) {
          const disposeResumeRestore = host.rootCtx.on('kernel/resume', () => {
            disposeResumeRestore();
            setImmediate(() => {
              runStartupRestore();
            });
          });
        } else {
          runStartupRestore();
        }
      }
    } catch (err: unknown) {
      pluginStatus = 'failed';
      pluginError = errorMessage(err);
      process.stderr.write(`[kernel] 插件系统装配失败：${pluginError}\n`);
    }
  }

  const server = await startControlServer({ control, token });

  const ready: ReadyMessage = {
    type: 'ready',
    address: server.address,
    port: server.port,
    pid: process.pid,
    bootId: kernel.bootId,
    dataDir: kernel.dataDir,
    halted: kernel.status().halted,
    testMode,
    pluginStatus,
    pluginError,
  };
  process.send?.(ready);

  await kernel.wait();
  onShutdown?.();
  await kernel.stop().catch(() => undefined);
  await server.close();
}

main().catch((err: unknown) => {
  process.stderr.write(`[kernel-entry] 失败: ${errorMessage(err)}\n`);
  process.exit(1);
});
