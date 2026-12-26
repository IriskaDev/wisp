/**
 * ControlApi —— 控制面（design.md §4.5）。
 *
 * 纪律：
 *   - 只有 `control` 能力能调这些方法；测试直接函数调用也不能绕过角色判定
 *     （构造时必须显式传 capability）。
 *   - 方法的 entityId **只存在于受控管理边界**；不改变 Actor 持有 MemoryHandle 的
 *     无 owner 参数契约。
 *   - 用户消息入口在 Actor 之前就判 gate：halted → KERNEL_HALTED，不占等待、
 *     不 reserve、不调用、不合成成功回复。
 *   - idle 业务 API 返回 TASK_DISABLED；halted 下仍先返回 KERNEL_HALTED。
 */

import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

import { WispError } from '../kernel/errors.js';
import type { Kernel } from '../kernel/kernel.js';
import type { TaskType } from '../kernel/quota-ledger.js';
import type { StubMode } from '../provider/index.js';
import type { ActionStamp } from '../entity/arbiter.js';
import { MAX_CONTEXT_WINDOW_TOKENS } from '../entity/schema.js';
import { mergePluginPresets } from '../provider-config/plugin-presets.js';
import { listPresetFamilies, type PresetFamilyView } from '../provider-config/presets.js';
import { PROTOCOL_ID_RE } from '../provider-config/schema.js';
import { loadPersona } from '../persona/index.js';
import { redactLocalPaths } from '../core-plugin/plugin-loader.js';

export type ControlCapability = 'control' | 'plugin' | 'user' | 'none';

export interface ControlApiDeps {
  readonly kernel: Kernel;
  /** 生产由 CLI 令牌校验后传 'control'；测试直接调用也必须显式给角色。 */
  readonly capability?: ControlCapability;
}

export interface ControlNotification {
  readonly jsonrpc: '2.0';
  readonly method: string;
  readonly params: unknown;
}

export type NotificationSink = (notification: ControlNotification) => void;

export interface RpcRequest {
  readonly jsonrpc?: string;
  readonly id?: unknown;
  readonly method: string;
  readonly params?: unknown;
}

export interface RpcResponse {
  readonly jsonrpc: '2.0';
  readonly id: unknown;
  readonly result?: unknown;
  readonly error?: {
    readonly code: number;
    readonly message: string;
    readonly data: Record<string, unknown>;
  };
}

export class ControlApi {
  readonly #kernel: Kernel;
  readonly #capability: ControlCapability;
  readonly #listeners = new Set<NotificationSink>();

  /** 插件控制面方法（方法名 -> 处理器）。 */
  readonly #pluginHandlers = new Map<
    string,
    (params: Record<string, unknown>) => Promise<unknown>
  >();

  constructor(deps: ControlApiDeps) {
    this.#kernel = deps.kernel;
    this.#capability = deps.capability ?? 'control';

    // checkpoint / 完成通知：不要正文，只给定位信息
    this.#kernel.faults.onCheckpoint((checkpoint) => {
      this.notify('test.checkpoint', checkpoint);
    });

    // 实时思绪流：内核内存枢纽主动推给订阅的连接（已脱敏、有界截断、50ms 合帧）
    this.#kernel.liveTrace?.subscribe?.((event) => {
      this.notify('trace.event', event);
    });
  }

  /** 订阅通知（WS 层每条连接注册一个）。 */
  subscribe(sink: NotificationSink): () => void {
    this.#listeners.add(sink);
    return () => this.#listeners.delete(sink);
  }

  notify(method: string, params: unknown): void {
    const notification: ControlNotification = { jsonrpc: '2.0', method, params };
    for (const sink of this.#listeners) {
      try {
        sink(notification);
      } catch {
        /* 单个订阅者异常不影响其它 */
      }
    }
  }

  get capability(): ControlCapability {
    return this.#capability;
  }

  async handle(request: RpcRequest): Promise<RpcResponse> {
    const id = request.id ?? null;
    try {
      if (this.#capability !== 'control') {
        throw new WispError(
          'UNAUTHORIZED',
          `控制面只接受 control 角色，当前为 ${this.#capability}`,
          { capability: this.#capability },
        );
      }
      const result = await this.dispatch(request.method, request.params ?? {});
      return { jsonrpc: '2.0', id, result };
    } catch (err: unknown) {
      // 未知异常不外发原始 message（可能含输入片段、路径或堆栈片段）。
      // 稳定判据仍是 data.code；message 用本地固定文案（design §4.5 第 328 行）。
      if (err instanceof WispError) {
        const safeData = 'capturedReasoning' in err.data
          ? Object.fromEntries(
              Object.entries(err.data).filter(([key]) => key !== 'capturedReasoning'),
            )
          : err.data;
        return {
          jsonrpc: '2.0',
          id,
          error: { code: err.rpcCode, message: err.message, data: safeData },
        };
      }
      // 诊断用：非 WispError 的未知异常默认会被吞成 INTERNAL，
      // 排查时看不到任何线索。带 WISP_TRACE_ERRORS=1 时把原始错误打到 stderr。
      if (process.env['WISP_TRACE_ERRORS'] === '1') {
        const detail = err instanceof Error ? `${err.name}: ${err.message}\n${err.stack ?? ''}` : String(err);
        process.stderr.write(`[control] 未捕获异常 ${request.method}: ${detail}\n`);
      }
      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: -32603,
          message: '内部错误',
          data: { code: 'INTERNAL' },
        },
      };
    }
  }

  async dispatch(method: string, paramsRaw: unknown): Promise<unknown> {
    const params = asObject(paramsRaw, `${method}.params`);

    switch (method) {
      case 'kernel.status':
        return this.#kernel.status();

      /**
       * 诊断开关（推理过程采集）。
       *
       * 只暴露 `captureReasoning` 一个布尔 —— 这个对象**不含**任何密钥、路径或正文，
       * 所以给界面看是安全的。
       */
      case 'kernel.diagnostics.get':
        requireNoUnknownKeys(params, method);
        return this.#kernel.diagnostics();

      case 'kernel.diagnostics.set': {
        // 严格只允许一个键：混进 `source` / `updatedAtMs` 之类会让人误以为可以伪造来源。
        requireNoUnknownKeys(params, method, ['captureReasoning']);
        const value = params['captureReasoning'];
        if (typeof value !== 'boolean') {
          throw new WispError('INVALID_PARAMS', 'captureReasoning 必须是布尔值', {
            field: 'captureReasoning',
            reason: 'TYPE',
          });
        }
        return this.#kernel.setDiagnostics({ captureReasoning: value });
      }

      case 'kernel.metrics': {
        const stubs = this.#kernel.registry().stubs();
        const gatewayCalls = stubs.reduce((sum, s) => sum + s.invokeCount, 0);
        return {
          bootId: this.#kernel.bootId,
          gateway: {
            actualInvokeCount: gatewayCalls,
            requestIds: stubs.flatMap((s) => [...s.invocationRequestIds]),
            modes: stubs.map((s) => ({ providerId: s.providerId, ...s.config })),
            inFlight: stubs.reduce((sum, s) => sum + s.inFlightCount, 0),
          },
          arbiter: {
            actualExecuteCount: this.#kernel.actionSink().executeCount,
            cancelCount: this.#kernel.actionSink().cancelCount,
            releaseCount: this.#kernel.actionSink().releaseCount,
          },
          scheduler: {
            slots: this.#kernel.scheduler.slots,
            rejections: this.#kernel.scheduler.rejectionCounts,
            cancelCount: this.#kernel.scheduler.cancelCount,
            gatewayDispatched: this.#kernel.scheduler.gatewayDispatchedCount,
          },
          recorder: {
            globalCallCount: this.#kernel.recorder().globalCallCount,
            resultCodeCounts: this.#kernel.recorder().resultCodeCounts,
            latency: this.#kernel.recorder().latencyPercentiles(),
          },
          memory: this.#kernel.memoryStore.info,
        };
      }

      case 'kernel.halt':
        return this.#kernel.halt(parseReason(params['reason']));

      case 'kernel.resume':
        return this.#kernel.resume();

      case 'kernel.stop': {
        // 这里**只登记**，不 await：
        //   - 若 await stop()，main() 的收尾也会 await 同一个 promise，
        //     而 stop() 完成前 server 不能关 → 响应写不出去 → 客户端等满 graceMs
        //     → child.kill() → 锁残留（实测卡满 5021ms）。
        //   - 真正的清理与退出由 kernel-entry 的收尾路径负责，它会 await stop()。
        // 所以：登记意图 + 立刻应答，让响应先落地，再让收尾路径去等清理完成。
        const stopHook = this.#kernel;
        setImmediate(() => {
          void stopHook.stop().catch(() => undefined);
        });
        return { stopping: true, accepted: true };
      }

      case 'entity.create': {
        // 必须走 Kernel.createEntity 门面（design §8.1）：
        // 内部固定锁序 Provider → Entity → state，并先断言 providerId 存在。
        // 直接调 entityManager().create() 会让实体绑定到不存在的提供商，
        // 故障点被推到后面的调度阶段（review 第 1 轮 P1-4）。
        const created = await this.#kernel.createEntity(params);
        return {
          id: created.id,
          status: created.status,
          fingerprint: created.fingerprint,
          configVersion: created.configVersion,
          config: created.config,
          warnings: created.warnings,
        };
      }

      case 'entity.list': {
        const manager = this.#kernel.entityManager();
        return {
          entities: manager.list().map((rt) => ({
            entityId: rt.config.id,
            displayName: rt.config.displayName,
            status: this.#kernel.state.entities[rt.config.id]?.status ?? rt.status,
            configVersion: rt.config.configVersion,
            fingerprint: rt.config.persona.fingerprint,
            // design §8.2：列表也要带 model，否则 UI 只能逐个 inspect
            model: {
              providerId: rt.config.model.providerId,
              modelId: rt.config.model.modelId,
            },
          })),
          orphanIds: await manager.orphanIds(),
        };
      }

      /**
       * 实体详情（design §8.2）。
       *
       * 关键约束：**不靠创建响应缓存**。所有字段都从磁盘当前状态重建：
       *   - 四份人格正文 → `loadPersona()` 每次都读文件
       *   - providerId / modelId / params → `EntityConfig`（实体目录里的 config）
       *   - 指纹 → 由正文 + 版本号重算
       * 所以内核重启后照样能查（测试里就是靠重启来验证这一点）。
       */
      case 'entity.inspect': {
        const entityId = parseEntityId(params['entityId']);
        const manager = this.#kernel.entityManager();
        const rt = manager.require(entityId);
        const personaConfig = this.#kernel.requirePersonaConfig();

        // 从磁盘重新加载人格（不用 rt.persona 的缓存副本）。
        // 注意人格文件在 `entities/<id>/persona/` 下（见 EntityManager.create），
        // 不是 `entities/<id>/` 根 —— 传错目录会得到 PERSONA_FILE_MISSING。
        const reloaded = await loadPersona(join(manager.entityDir(entityId), 'persona'), {
          systemConstraintsVersion: personaConfig.systemConstraintsVersion,
          assemblyOrderVersion: personaConfig.assemblyOrderVersion,
        });

        // 运行期解析出的有效窗口（只读计算值，不落盘）。
        // 详情页要能回答「这个伙伴现在实际按多大窗口跑、依据是什么」——
        // 只显示配置值 `contextWindowTokens` 时，自动模式下它永远是 `null`。
        const resolvedWindow = this.#kernel.resolveEntityContextWindow({
          entityId,
          providerId: rt.config.model.providerId,
          modelId: rt.config.model.modelId,
          explicitContextWindowTokens: rt.config.model.params.contextWindowTokens,
        });

        return {
          entityId,
          displayName: rt.config.displayName,
          status: this.#kernel.state.entities[entityId]?.status ?? rt.status,
          configVersion: rt.config.configVersion,
          model: {
            providerId: rt.config.model.providerId,
            modelId: rt.config.model.modelId,
            params: rt.config.model.params,
            effectiveContextWindowTokens: resolvedWindow.tokens,
            contextWindowSource: resolvedWindow.source,
          },
          // 四人格正文（设计要求可重查询）
          persona: {
            identity: reloaded.content.files['IDENTITY.md'],
            conduct: reloaded.content.files['SAFETY.md'],
            speechStyle: reloaded.content.files['SPEECH_STYLE.md'],
            relationships: reloaded.content.files['RELATIONSHIPS.md'],
          },
          fingerprint: reloaded.content.fingerprint,
          personaBytes: reloaded.content.bytes,
          warnings: reloaded.warnings,
        };
      }

      case 'entity.update': {
        // 必须走 Kernel.updateEntity 门面：内部固定锁序 Provider → Entity → state，
        // 换绑 providerId 时先断言存在，成功后重建 Actor 并原地刷新插件作用域
        // （不 detach —— 保住正在进行的游戏会话连接）。
        const updated = await this.#kernel.updateEntity(params);
        return {
          entityId: updated.entityId,
          status: updated.status,
          changed: updated.changed,
          configVersion: updated.configVersion,
          runEpoch: updated.runEpoch,
          controlEpoch: updated.controlEpoch,
          fingerprint: updated.fingerprint,
          warnings: updated.warnings,
        };
      }

      case 'entity.set-status': {
        const entityId = parseEntityId(params['entityId']);
        const status = params['status'];
        if (status !== 'active' && status !== 'paused') {
          throw new WispError('INVALID_PARAMS', 'status 只能是 active / paused');
        }
        return this.#kernel.entityManager().setStatus(entityId, status);
      }

      case 'entity.mark-deleting': {
        const entityId = parseEntityId(params['entityId']);
        // 走 Kernel 门面而不是直接 `entityManager().markDeleting()`：门面负责
        // 清掉持有的旧 Actor 并把异步 detach 记进 `#pendingDetaches`，
        // 供随后的 restore / purge 等待。入参与返回体与之前完全一致。
        return this.#kernel.markEntityDeleting(entityId);
      }

      /**
       * 从回收站恢复（`entity.restore`）。
       *
       * 与 `entity.set-status` 严格分工：启停接口**永远**拒绝 `deleting`
       * （V12 不变量），恢复只有这一条专用出口。
       */
      case 'entity.restore': {
        requireNoUnknownKeys(params, method, ['entityId']);
        const entityId = parseEntityId(params['entityId']);
        return this.#kernel.restoreEntity(entityId);
      }

      /**
       * 在回收站中彻底删除（`entity.purge`）。
       *
       * 目标必须已处于 `deleting`：正常实体没有跳过回收站直接物理删除的路径。
       */
      case 'entity.purge': {
        requireNoUnknownKeys(params, method, ['entityId']);
        const entityId = parseEntityId(params['entityId']);
        return this.#kernel.purgeEntity(entityId);
      }

      case 'persona.inspect': {
        const entityId = parseEntityId(params['entityId']);
        const rt = this.#kernel.entityManager().require(entityId);
        const personaConfig = this.#kernel.requirePersonaConfig();
        return {
          entityId,
          fingerprint: rt.persona.content.fingerprint,
          bytes: rt.persona.content.bytes,
          warnings: rt.persona.warnings,
          systemConstraintsVersion: personaConfig.systemConstraintsVersion,
          assemblyOrderVersion: personaConfig.assemblyOrderVersion,
          assemblyOrder: personaConfig.assemblyOrder,
        };
      }

      case 'memory.read-recent': {
        const entityId = parseEntityId(params['entityId']);
        const limit = parseLimit(params['limit']);
        const rt = this.#kernel.entityManager().require(entityId);
        // 控制面先选资源再调用 owner 句柄，不是给 Actor 加参数
        const turns = await rt.handle.readRecent(limit);
        return { entityId, limit, turns };
      }

      case 'chat.traces.recent': {
        const entityId = parseEntityId(params['entityId']);
        const limit = params['limit'] === undefined ? 80 : parseLimit(params['limit']);
        // 确认实体存在且未彻底清除（归档中可读空列表或已有缓存）
        const rt = this.#kernel.entityManager().get(entityId);
        if (rt === undefined) {
          throw new WispError('ENTITY_NOT_FOUND', `实体不存在：${entityId}`, { entityId });
        }
        const turns = this.#kernel.liveTrace.recentTurns(entityId, limit);
        return { entityId, turns };
      }

      case 'memory.inspect': {
        const entityId = parseEntityId(params['entityId']);
        const info = await this.#kernel.memoryStore.inspectOwner(entityId);
        return { entityId, ...info };
      }

      // ---- 记忆 v2 检视与撤回 ----
      //
      // 三条 list 都是**只读 + 只回有效行**（`status = 'valid'`）。
      // 撤回是软删除，行仍在但后续召回不命中 —— 与 `memory.retract` 同语义。

      case 'memory.profile.list': {
        const entityId = parseEntityId(params['entityId']);
        const rt = this.#kernel.entityManager().require(entityId);
        const limit = params['limit'] === undefined ? undefined : parseMemoryLimit(params['limit']);
        const profile = await rt.handle.listProfile(limit);
        return { entityId, profile };
      }

      case 'memory.episodes.list': {
        const entityId = parseEntityId(params['entityId']);
        const rt = this.#kernel.entityManager().require(entityId);
        const limit = params['limit'] === undefined ? undefined : parseMemoryLimit(params['limit']);
        const episodes = await rt.handle.listEpisodes(limit);
        return { entityId, episodes };
      }

      case 'memory.facts.list': {
        const entityId = parseEntityId(params['entityId']);
        const rt = this.#kernel.entityManager().require(entityId);
        const limit = params['limit'] === undefined ? undefined : parseMemoryLimit(params['limit']);
        const facts = await rt.handle.listFacts(limit);
        return { entityId, facts };
      }

      case 'memory.retract': {
        const entityId = parseEntityId(params['entityId']);
        const kind = params['kind'];
        if (kind !== 'fact' && kind !== 'episode' && kind !== 'profile') {
          throw new WispError('INVALID_PARAMS', 'kind 只能是 fact / episode / profile');
        }
        const id = params['id'];
        if (typeof id !== 'string' || id === '') {
          throw new WispError('INVALID_PARAMS', 'id 必须是非空字符串');
        }
        const rt = this.#kernel.entityManager().require(entityId);
        const retracted = await rt.handle.retractItem({ kind, id });
        return { entityId, kind, id, retracted };
      }

      /**
       * 按关键词过滤记忆（走内核 FTS5/分词）。
       *
       * 返回的是命中 id 集合而不是行内容 —— 界面已有全量行，
       * 再传一遍正文是浪费。
       */
      case 'memory.filter': {
        const entityId = parseEntityId(params['entityId']);
        const query = params['query'];
        if (typeof query !== 'string' || query.trim() === '') {
          throw new WispError('INVALID_PARAMS', 'query 必须是非空字符串');
        }
        const rt = this.#kernel.entityManager().require(entityId);
        const limit = params['limit'] === undefined ? undefined : parseMemoryLimit(params['limit']);
        const result = await rt.handle.filterIds(query, limit);
        return { entityId, ...result };
      }

      /**
       * 给实体投递一条身体观察（测试/运维用）。
       *
       * 生产路径是插件主动上报（`kind:'observation'` → dispatch →
       * `deliverToActor`）。但在没有真实插件时，这条入口让
       * 「身体回合」可以被端到端驱动——否则整条链没有触发源。
       */
      case 'test.body.observe': {
        this.requireTestMode(method);
        const entityId = parseEntityId(params['entityId']);
        const text = params['text'];
        if (typeof text !== 'string' || text === '') {
          throw new WispError('INVALID_PARAMS', 'text 必须是非空字符串');
        }
        const actor = this.#kernel.actor(entityId);
        const outcome = await actor.sendBodyObservation({
          text,
          payload: { source: 'test.body.observe' },
          sourceKind: 'observation',
          sourceActorId: null,
        });
        return { resultCode: outcome.resultCode, text: outcome.text };
      }

      case 'user.send': {
        // halted 在 Actor 之前就拒绝（gate 是先于实体状态的判据）
        this.#kernel.gate().assertAdmitting('control.user.send');
        const entityId = parseEntityId(params['entityId']);
        const text = params['text'];
        if (typeof text !== 'string' || text.trim() === '') {
          throw new WispError('INVALID_PARAMS', 'user.send.text 必须是非空字符串');
        }
        if ([...text].length > 4096) {
          throw new WispError('INVALID_PARAMS', 'user.send.text 超过 4096 code points');
        }
        // 实体级不可用（paused / deleting / 未注册）必须给出 ENTITY_UNAVAILABLE
        const actor = this.#kernel.actor(entityId);
        const outcome = await actor.sendUserMessage(text);
        return {
          entityId,
          state: outcome.state,
          started: outcome.state !== 'queued',
          queued: outcome.state === 'queued',
          requestId: outcome.requestId,
          expiresAtMs: outcome.expiresAtMs,
          resultCode: outcome.resultCode,
          text: outcome.text,
          actionsExecuted: outcome.actionsExecuted,
          factsCommitted: outcome.factsCommitted,
          decisionKind: outcome.decisionKind,
        };
      }

      case 'request.get': {
        const requestId = params['requestId'];
        if (typeof requestId !== 'string' || requestId === '') {
          throw new WispError('INVALID_PARAMS', 'requestId 必须是非空字符串');
        }
        const state = this.#kernel.scheduler.requestState(requestId);
        const settle = this.#kernel.ledger.settleOf(requestId);
        const reserve = this.#kernel.ledger.reserveOf(requestId);
        return {
          requestId,
          state: state?.state ?? (reserve === undefined ? 'unknown' : 'finished'),
          resultCode: state?.resultCode ?? settle?.resultCode ?? null,
          settled: settle !== undefined,
          reserved: reserve !== undefined,
        };
      }

      // ---- 提供商配置与密钥（design.md §4.2；密钥只写不读回） ----
      //
      // 全部只投影 ProviderService 定义的 DTO：没有任何一条返回 secretRef、
      // 密钥本体、文件路径或 secrets 文档。
      case 'provider.presets.list': {
        requireNoUnknownKeys(params, method);
        return this.#listMergedPresets();
      }

      /**
       * 只读：预览「这个 provider/model 组合在自动模式下会按多大窗口运行」。
       *
       * 供桌面端新建向导 / 编辑弹窗在**保存前**显示解析预览。纯计算，不写盘、
       * 不发网络请求、不改任何缓存，因此可以随表单输入频繁调用。
       *
       * 入参：
       *   - `modelId`（必填）
       *   - `providerId`（可选；不传表示「这个模型还没绑定提供商」，直接查离线目录）
       *   - `contextWindowTokens`（可选；`number | null`，省略等价于 `null`）
       */
      case 'model.resolve-context': {
        requireNoUnknownKeys(params, method, ['providerId', 'modelId', 'contextWindowTokens']);
        const modelId = parseModelId(params['modelId']);
        const providerIdRaw = params['providerId'];
        const providerId =
          providerIdRaw === undefined || providerIdRaw === null
            ? null
            : parseProviderId(providerIdRaw);
        const explicitRaw = params['contextWindowTokens'];
        let explicitContextWindowTokens: number | null = null;
        if (explicitRaw !== undefined && explicitRaw !== null) {
          if (typeof explicitRaw !== 'number' || !Number.isSafeInteger(explicitRaw)) {
            throw new WispError('INVALID_PARAMS', 'contextWindowTokens 必须是安全整数或 null', {
              field: 'contextWindowTokens',
              reason: 'TYPE',
            });
          }
          if (explicitRaw < 1 || explicitRaw > MAX_CONTEXT_WINDOW_TOKENS) {
            throw new WispError(
              'INVALID_PARAMS',
              `contextWindowTokens 必须在 [1, ${MAX_CONTEXT_WINDOW_TOKENS}]`,
              { field: 'contextWindowTokens', reason: 'RANGE' },
            );
          }
          explicitContextWindowTokens = explicitRaw;
        }
        return this.#kernel.resolveEntityContextWindow({
          providerId,
          modelId,
          explicitContextWindowTokens,
        });
      }

      case 'provider.list': {
        requireNoUnknownKeys(params, method, ['query']);
        const query = params['query'];
        if (query !== undefined && typeof query !== 'string') {
          throw new WispError('INVALID_PARAMS', 'query 必须是字符串', {
            field: 'query',
            reason: 'TYPE',
          });
        }
        if (typeof query === 'string' && [...query].length > 128) {
          throw new WispError('INVALID_PARAMS', 'query 超过 128 code points', {
            field: 'query',
            reason: 'LENGTH',
          });
        }
        return await this.#listAllProviders(query);
      }

      case 'provider.get': {
        requireNoUnknownKeys(params, method, ['providerId']);
        return await this.#getProvider(params['providerId']);
      }

      case 'provider.create': {
        requireNoUnknownKeys(params, method, [
          'displayName',
          'baseUrl',
          'protocol',
          'modelsPath',
          'preset',
          'secret',
        ]);
        return await this.#kernel.providers.create({
          displayName: params['displayName'],
          baseUrl: params['baseUrl'],
          ...(params['protocol'] === undefined ? {} : { protocol: params['protocol'] }),
          ...(params['modelsPath'] === undefined ? {} : { modelsPath: params['modelsPath'] }),
          ...(params['preset'] === undefined ? {} : { preset: params['preset'] }),
          ...(params['secret'] === undefined ? {} : { secret: params['secret'] }),
        });
      }

      case 'provider.update': {
        requireNoUnknownKeys(params, method, [
          'providerId',
          'expectedVersion',
          'patch',
          'secret',
        ]);
        this.#assertNotPluginManaged(params['providerId'], method);
        return await this.#kernel.providers.update({
          providerId: params['providerId'],
          expectedVersion: params['expectedVersion'],
          patch: params['patch'] ?? {},
          ...(params['secret'] === undefined ? {} : { secret: params['secret'] }),
        });
      }

      case 'provider.delete': {
        requireNoUnknownKeys(params, method, ['providerId', 'expectedVersion']);
        this.#assertNotPluginManaged(params['providerId'], method);
        return await this.#kernel.providers.delete({
          providerId: params['providerId'],
          expectedVersion: params['expectedVersion'],
        });
      }

      case 'secret.set': {
        requireNoUnknownKeys(params, method, ['providerId', 'expectedVersion', 'secret']);
        this.#assertNotPluginManaged(params['providerId'], method);
        return await this.#kernel.providers.setSecret({
          providerId: params['providerId'],
          expectedVersion: params['expectedVersion'],
          secret: params['secret'],
        });
      }

      case 'provider.models.fetch': {
        requireNoUnknownKeys(params, method, ['providerId']);
        const providerId = parseAnyProviderId(params['providerId']);
        if (this.#isPluginProvider(providerId)) {
          return await this.#fetchPluginModels(providerId);
        }
        return await this.#kernel.providers.fetchModels(providerId);
      }

      case 'provider.test': {
        requireNoUnknownKeys(params, method, ['providerId']);
        const providerId = parseAnyProviderId(params['providerId']);
        if (this.#isPluginProvider(providerId)) {
          return await this.#testPluginProvider(providerId);
        }
        return await this.#kernel.providers.test(providerId);
      }

      // ---- 插件化 Provider 的窄控制面（不含任何通用转发口） ----
      //
      // 四条方法名与入参都是**固定**的：桌面端 `projection.ts` 逐字段读取，
      // 不做 `{...result}` 透传，所以这里多返回一个字段就等于新增一个契约。
      case 'provider.protocols.list': {
        requireNoUnknownKeys(params, method);
        return { protocols: this.#describeProtocols() };
      }

      case 'provider.auth.login': {
        requireNoUnknownKeys(params, method, ['providerId', 'openBrowser']);
        const providerId = parseAnyProviderId(params['providerId']);
        const openBrowser = params['openBrowser'];
        if (openBrowser !== undefined && typeof openBrowser !== 'boolean') {
          throw new WispError('INVALID_PARAMS', 'openBrowser 必须是布尔值', {
            field: 'openBrowser',
            reason: 'TYPE',
          });
        }
        return await this.#startProviderLogin(providerId, openBrowser === true);
      }

      case 'provider.auth.cancel': {
        requireNoUnknownKeys(params, method, ['providerId']);
        const providerId = parseAnyProviderId(params['providerId']);
        return await this.#cancelProviderLogin(providerId);
      }

      case 'provider.auth.logout': {
        requireNoUnknownKeys(params, method, ['providerId']);
        const providerId = parseAnyProviderId(params['providerId']);
        return await this.#logoutProvider(providerId);
      }

      case 'quota.inspect': {        const entityId = optionalEntityId(params['entityId']);
        const taskTypeRaw = params['taskType'];
        const taskType =
          taskTypeRaw === undefined
            ? undefined
            : (taskTypeRaw as TaskType);
        const providerId =
          params['providerId'] === undefined
            ? undefined
            : String(params['providerId']);
        return this.#kernel.scheduler.quotaSnapshot({
          entityId,
          taskType,
          providerId,
        });
      }

      // ---- test.* 只在 --test-mode ----
      case 'test.stub.configure': {
        this.requireTestMode(method);
        const mode = params['mode'];
        if (mode !== undefined && mode !== 'respond' && mode !== 'ignore' && mode !== 'malformed') {
          throw new WispError('INVALID_PARAMS', 'mode 只能是 respond / ignore / malformed');
        }
        const usageKnown = params['usageKnown'];
        if (usageKnown !== undefined && typeof usageKnown !== 'boolean') {
          throw new WispError('INVALID_PARAMS', 'usageKnown 必须是布尔值');
        }
        const emitTestAction = params['emitTestAction'];
        if (emitTestAction !== undefined && typeof emitTestAction !== 'boolean') {
          throw new WispError('INVALID_PARAMS', 'emitTestAction 必须是布尔值');
        }
        const stub = this.#kernel.primaryStub;
        // 换模式不重建 Scheduler，不清调用计数和账本
        const cfg = stub.configure({
          ...(mode === undefined ? {} : { mode: mode as StubMode }),
          ...(usageKnown === undefined ? {} : { usageKnown }),
          ...(emitTestAction === undefined ? {} : { emitTestAction }),
        });
        return { configured: cfg, invokeCount: stub.invokeCount };
      }

      /**
       * 注入 scripted 脚本队列（A9 交付物）。
       *
       * 这是唯一能驱动「模型输出 operations[]」的测试入口——
       * 其余 stub 模式只产 respond/ignore，身体回合的链路
       * 无法被端到端验证。
       */
      case 'test.stub.script': {
        this.requireTestMode(method);
        const items = params['items'];
        if (!Array.isArray(items)) {
          throw new WispError('INVALID_PARAMS', 'items 必须是数组');
        }
        const stub = this.#kernel.primaryStub;
        stub.setScript(items as readonly unknown[]);
        return { queued: stub.scriptRemaining() };
      }

      case 'test.task.submit': {
        this.requireTestMode(method);
        this.#kernel.gate().assertAdmitting('control.test.task.submit');
        const entityId = parseEntityId(params['entityId']);
        const taskType = params['taskType'];
        if (
          taskType !== 'connectivity-test' &&
          taskType !== 'retry' &&
          taskType !== 'idle'
        ) {
          throw new WispError('INVALID_PARAMS', 'test.task.submit.taskType 只能是 connectivity-test / retry / idle');
        }
        const payload = params['payload'];
        const actor = this.#kernel.actor(entityId);
        const outcome = await this.#kernel.submitTestTask(actor, taskType, payload);
        return { entityId, taskType, ...outcome };
      }

      case 'test.world.inject': {
        this.requireTestMode(method);
        const entityId = parseEntityId(params['entityId']);
        const eventId = randomUUID();
        const receipt = await this.#kernel
          .worldIngress()
          .receive(entityId, eventId, params['payload']);
        return receipt;
      }

      case 'test.peer.inject': {
        this.requireTestMode(method);
        const senderId = parseEntityId(params['senderId']);
        const recipientId = parseEntityId(params['recipientId']);
        const phase = params['phase'];
        if (phase !== 'initial' && phase !== 'terminal-reply') {
          throw new WispError('INVALID_PARAMS', 'phase 只能是 initial / terminal-reply');
        }
        const text = params['text'];
        if (typeof text !== 'string') {
          throw new WispError('INVALID_PARAMS', 'text 必须是字符串');
        }
        const messageId = randomUUID();
        return this.#kernel.peerIngress().receive({
          senderId,
          recipientId,
          messageId,
          phase,
          text,
        });
      }

      case 'test.action.try': {
        this.requireTestMode(method);
        const entityId = parseEntityId(params['entityId']);
        const status = this.#kernel.status();
        const entry = status.entities.find((e) => e.entityId === entityId);
        if (entry === undefined) {
          throw new WispError('ENTITY_UNAVAILABLE', `实体不可用：${entityId}`, { entityId });
        }
        // test-only：调用方可以显式传入一个 stamp（用于构造"旧 stamp"反例）。
        // 缺省时才回落到当前 status 里的工作戳。
        // 这里**必须**真的读 params.stamp —— 否则传进来的旧戳被丢弃，
        // 「旧 stamp 被拒 / 新 stamp 被拒」两次调用在服务端字节等价，
        // arbiter 的 isCurrentStamp 拒绝分支永远走不到，断言就成了空证明。
        const supplied = params['stamp'];
        // 传了就**必须**是合法 stamp 形状：不合法直接报错，不要静默回退到当前戳
        // （静默回退会让「我传了个错 stamp」变成「用了当前戳」，掩盖调用方错误）
        if (supplied !== undefined && !isActionStamp(supplied)) {
          throw new WispError(
            'INVALID_PARAMS',
            'test.action.try.stamp 形状非法：需要 { bootId, entityId, runEpoch, controlEpoch, configVersion, personaFingerprint }',
            { raw: typeof supplied },
          );
        }
        const stamp = supplied === undefined ? entry.stamp : supplied;
        return this.#kernel.actionArbiter().tryExecute({
          capabilityId: 'test.noop',
          params: {},
          stamp,
        });
      }

      case 'test.memory.append-event': {
        this.requireTestMode(method);
        const entityId = parseEntityId(params['entityId']);
        const rt = this.#kernel.entityManager().require(entityId);
        const eventId = randomUUID();
        await rt.handle.append({
          kind: 'event',
          eventId,
          sourceKind: 'system',
          sourceActorId: null,
          sourceRef: { test: true, via: 'test.memory.append-event' },
          payload: params['payload'],
          createdAtMs: Date.now(),
          disposition: 'recorded',
        });
        return { entityId, eventId };
      }

      case 'test.fault.arm': {
        this.requireTestMode(method);
        const phase = params['phase'];
        const valid = [
          'before-reserve',
          'mid-reserve',
          'after-reserve',
          'in-gateway',
          'mid-settle',
          'receipt-write',
          'commit-write',
          'state-before-rename',
          'state-after-rename',
        ];
        if (typeof phase !== 'string' || !valid.includes(phase)) {
          throw new WispError('INVALID_PARAMS', `未知故障阶段：${String(phase)}`);
        }
        this.#kernel.faults.arm(
          phase as never,
          typeof params['requestId'] === 'string' ? params['requestId'] : null,
        );
        if (phase === 'mid-reserve') {
          const bytes = params['shortWriteBytes'];
          if (typeof bytes === 'number' && Number.isInteger(bytes) && bytes > 0) {
            this.#kernel.armShortWrite(bytes);
          }
        }
        return { armed: phase };
      }

      case 'test.fault.disarm': {
        this.requireTestMode(method);
        const disarmed = this.#kernel.faults.disarm();
        if (disarmed === null) {
          throw new WispError('INVALID_PARAMS', '当前没有挂起的故障');
        }
        this.#kernel.armShortWrite(0);
        return { disarmed };
      }

      case 'test.fault.release': {
        this.requireTestMode(method);
        const checkpointId = params['checkpointId'];
        if (typeof checkpointId !== 'string') {
          throw new WispError('INVALID_PARAMS', 'checkpointId 必须是字符串');
        }
        this.#kernel.faults.release(checkpointId);
        return { released: checkpointId };
      }

      case 'test.await-idle': {
        this.requireTestMode(method);
        const deadlineMs = params['deadlineMs'];
        const limit = typeof deadlineMs === 'number' ? deadlineMs : 10_000;
        return this.#kernel.awaitIdle(limit);
      }

      default: {
        // 插件控制面：`plugin.*` 由插件子系统自己处理。
        //
        // 用扩展点而不是在主 switch 里平铺 10 个 case，
        // 是为了让插件控制面能独立演化——加方法不用改这个文件。
        // 没装插件时扩展点为空，仍然抛 METHOD_NOT_FOUND。
        // 扩展点对**所有已注册的方法**开放，不只是 `plugin.*`。
        //
        // 之前这里写死了 `method.startsWith('plugin.')`，于是 `play.*`
        // 虽然 `register()` 成功、日志也打了「已装配 N 个方法」，
        // 但**永远查不到**——对外表现就是 METHOD_NOT_FOUND。
        const handler = this.#pluginHandlers.get(method);

        if (handler === undefined) {
          throw new WispError('METHOD_NOT_FOUND', `未知方法：${method}`);
        }

        return handler(params);
      }
    }
  }

  /**
   * 注册插件控制面方法。
   *
   * 只在装配了插件系统时才有内容；没装插件时调用 `plugin.*` 仍然是
   * METHOD_NOT_FOUND，与「不存在」语义一致。
   */
  register(method: string, handler: (params: Record<string, unknown>) => Promise<unknown>): void {
    this.#pluginHandlers.set(method, handler);
  }

  /** 注销插件控制面方法（插件卸载或停用时由 ControlBridge 联动移除）。 */
  unregister(method: string): void {
    this.#pluginHandlers.delete(method);
  }

  /** 已注册的插件控制面方法（诊断用）。 */
  registeredPluginMethods(): readonly string[] {
    return [...this.#pluginHandlers.keys()];
  }

  requireTestMode(method: string): void {
    if (!this.#kernel.testMode()) {
      throw new WispError('TASK_DISABLED', `${method} 只在 --test-mode 开放`);
    }
  }

  // -------------------------------------------------------------------------
  // 插件化 Provider 辅助
  // -------------------------------------------------------------------------

  /** 该 id 是否由插件自托管（而非 `providers.json` 里的配置型记录）。 */
  #isPluginProvider(providerId: string): boolean {
    return this.#kernel.pluginProviderRegistry()?.has(providerId) === true;
  }

  /**
   * 拒绝写入插件托管的 Provider。
   *
   * 插件 Provider 的凭据、基址与模型目录全在插件自己的数据目录里，宿主的
   * `providers.json`/`SecretStore` 根本没有它的记录 —— 放行这些写操作只会
   * 让用户以为改成功了，实际下一次调用仍走插件原配置。
   */
  #assertNotPluginManaged(rawProviderId: unknown, method: string): void {
    if (typeof rawProviderId !== 'string' || rawProviderId === '') return;
    if (!this.#isPluginProvider(rawProviderId)) return;
    throw new WispError(
      'PROVIDER_PLUGIN_MANAGED',
      `${method} 不支持插件托管的提供商：${rawProviderId}，请到插件设置中调整`,
      { providerId: rawProviderId, managedBy: 'plugin' },
    );
  }

  /** 插件 Provider 的登录态（无 auth 处理器时按「无需鉴权」处理）。 */
  async #pluginAuthView(providerId: string): Promise<{
    state:
      | 'not-applicable'
      | 'unauthenticated'
      | 'pending'
      | 'authenticated'
      | 'expired'
      | 'error';
    accountLabel: string | null;
    message: string | null;
    expiresAtMs: number | null;
    authUrl: string | null;
  } | null> {
    const adapter = this.#kernel.pluginProviderRegistry()?.get(providerId);
    if (adapter === undefined) return null;
    if (adapter.auth === undefined) {
      return {
        state: 'not-applicable',
        accountLabel: null,
        message: null,
        expiresAtMs: null,
        authUrl: null,
      };
    }
    try {
      const status = await adapter.auth.getStatus();
      // `authUrl` 走与 `provider.auth.login` 同一条 https 白名单：畸形值在这里
      // 就过滤成 null，而不是交给投影层抛 `ProjectionError` —— 否则一个写坏
      // `getStatus()` 的插件会让整个 `provider.list` 打不开面板。
      const rawAuthUrl =
        typeof status.authUrl === 'string' && status.authUrl !== '' ? status.authUrl : null;
      return {
        state: status.state,
        accountLabel: typeof status.accountLabel === 'string' ? status.accountLabel : null,
        // 插件提供的 message 是外部数据：脱敏本地路径并限长后才外发。
        message: typeof status.message === 'string' ? redactLocalPaths(status.message) : null,
        expiresAtMs:
          typeof status.expiresAtMs === 'number' && Number.isFinite(status.expiresAtMs)
            ? status.expiresAtMs
            : null,
        authUrl: rawAuthUrl !== null && isHttpsUrl(rawAuthUrl) ? rawAuthUrl : null,
      };
    } catch (err: unknown) {
      // 插件自己的 getStatus 抛错不该让整个列表 500：把它降级成一个可见的
      // `error` 态，用户还能看到「认证异常」并去插件设置里处理。
      return {
        state: 'error',
        accountLabel: null,
        message: redactLocalPaths(err instanceof Error ? err.message : String(err)),
        expiresAtMs: null,
        authUrl: null,
      };
    }
  }

  /** 由插件托管的 Provider 追加视图（与配置型字段形状对齐）。 */
  async #pluginProviderView(
    providerId: string,
    descriptor: {
      readonly providerId: string;
      readonly pluginId: string | null;
      readonly displayName: string;
      readonly description?: string;
    },
  ): Promise<Record<string, unknown>> {
    const registry = this.#kernel.pluginProviderRegistry();
    const models = registry?.modelsOf(providerId) ?? null;
    const fetchedAtMs = registry?.modelsFetchedAtOf(providerId) ?? null;
    const auth = await this.#pluginAuthView(providerId);
    const references = this.#kernel.providers
      .list()
      .providers.filter((record) => record.id === providerId);
    return {
      id: providerId,
      // 插件 Provider 没有宿主版本号/连接修订；用 0 表示「不可做乐观锁写」。
      version: 0,
      displayName: descriptor.displayName,
      protocol: 'plugin',
      baseUrl: '',
      modelsPath: null,
      preset: null,
      secret: {
        configured: auth?.state === 'authenticated',
        mask: null,
        storage: 'plain-restricted',
        issue: null,
      },
      cachedModelCount: models === null ? 0 : models.length,
      modelsFetchedAtMs: fetchedAtMs,
      modelsFreshness: models === null ? 'empty' : 'fresh',
      lastModelsError: null,
      referencedByCount: references.length,
      source: 'plugin',
      pluginId: descriptor.pluginId,
      editable: false,
      deletable: false,
      protocolAvailable: true,
      auth,
      ...(descriptor.description === undefined ? {} : { description: descriptor.description }),
      createdAtMs: 0,
      updatedAtMs: 0,
      modelsCache:
        models === null
          ? null
          : {
              fetchedAtMs: fetchedAtMs ?? 0,
              models: models.map((model) => ({
                id: model.id,
                ...(model.displayName === undefined ? {} : { displayName: model.displayName }),
                ...(model.contextWindowTokens === undefined
                  ? {}
                  : { contextWindowTokens: model.contextWindowTokens }),
                ...(model.maxOutputTokens === undefined
                  ? {}
                  : { maxOutputTokens: model.maxOutputTokens }),
              })),
            },
      referencedBy: [],
      cleanupPending: false,
    };
  }

  /** `provider.list`：配置型记录 + 活跃插件 Provider（保持既有 revision 字段）。 */
  async #listAllProviders(query: string | undefined): Promise<{
    revision: number;
    providers: unknown[];
  }> {
    const base = this.#kernel.providers.list(query);
    const registry = this.#kernel.pluginProviderRegistry();
    const descriptors = registry?.list() ?? [];
    if (descriptors.length === 0) return base;
    const needle = query === undefined ? '' : query.trim().toLowerCase();
    const pluginViews: unknown[] = [];
    for (const descriptor of descriptors) {
      if (
        needle !== '' &&
        !descriptor.displayName.toLowerCase().includes(needle) &&
        !descriptor.providerId.toLowerCase().includes(needle)
      ) {
        continue;
      }
      pluginViews.push(await this.#pluginProviderView(descriptor.providerId, descriptor));
    }
    return { revision: base.revision, providers: [...base.providers, ...pluginViews] };
  }

  /** `provider.get`：先按配置型查，再按插件 Provider 查。 */
  async #getProvider(rawProviderId: unknown): Promise<{ provider: unknown }> {
    const providerId = parseAnyProviderId(rawProviderId);
    if (this.#isPluginProvider(providerId)) {
      const descriptor = this.#kernel
        .pluginProviderRegistry()
        ?.list()
        .find((item) => item.providerId === providerId);
      if (descriptor === undefined) {
        throw new WispError('PROVIDER_NOT_FOUND', `提供商不存在：${providerId}`, { providerId });
      }
      return { provider: await this.#pluginProviderView(providerId, descriptor) };
    }
    return this.#kernel.providers.get(parseProviderId(providerId));
  }

  /** 插件 Provider 的模型列表：有界 deadline + 内核急停联动取消。 */
  async #fetchPluginModels(providerId: string): Promise<{
    providerId: string;
    models: readonly unknown[];
    fetchedAtMs: number;
  }> {
    const registry = this.#kernel.pluginProviderRegistry();
    const adapter = registry?.get(providerId);
    if (registry === null || adapter === undefined) {
      throw new WispError('PROVIDER_NOT_FOUND', `提供商不存在：${providerId}`, { providerId });
    }
    if (adapter.listModels === undefined) {
      throw new WispError(
        'PROVIDER_UNSUPPORTED',
        '该插件提供商不支持模型列表拉取，请手填模型 ID',
        { providerId },
      );
    }
    const controller = new AbortController();
    try {
      // 只有一层的计时器：`#withPluginDeadline` 内部既有 abort 也有硬 reject，
      // 外面再套一个 setTimeout 只会多一个要清的资源。
      const models = await this.#withPluginDeadline(controller, providerId, (signal) =>
        registry.listModels(providerId, signal),
      );
      return { providerId, models, fetchedAtMs: Date.now() };
    } catch (err: unknown) {
      // 按错误码分支，而不是看 `signal.aborted`：插件可以主动 abort 自己的
      // signal 来表达正常取消，那不该被报成超时。
      if (err instanceof WispError && err.code === 'PROVIDER_PROBE_TIMEOUT') {
        throw new WispError('PROVIDER_PROBE_TIMEOUT', '插件提供商模型列表超时', { providerId });
      }
      throw new WispError(
        'PROVIDER_MODELS_FAILED',
        `插件提供商模型列表失败：${redactLocalPaths(err instanceof Error ? err.message : String(err))}`,
        { providerId },
      );
    }
  }

  /**
   * Run a plugin-supplied async call with a **hard** deadline.
   *
   * Aborting the signal alone is not a deadline: it only asks the plugin to stop.
   * An adapter that ignores the signal — or forgets to forward it to its own
   * `fetch` — leaves the `await` pending forever, and the RPC never returns
   * (the desktop "拉取模型 / 测试连通" buttons would spin indefinitely). Racing
   * against a rejecting timer makes the bound real, independent of plugin
   * cooperation. The orphaned promise is discarded; its eventual rejection is
   * swallowed so it cannot surface as an unhandled rejection.
   */
  #withPluginDeadline<T>(
    controller: AbortController,
    providerId: string,
    run: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    let timer: NodeJS.Timeout | null = null;
    const clearOnce = (): void => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new WispError('PROVIDER_PROBE_TIMEOUT', '插件提供商调用超时', { providerId }));
      }, PLUGIN_PROVIDER_CALL_DEADLINE_MS);
    });

    // The `run` call MUST be wrapped: a plugin adapter can throw synchronously
    // (a `new URL()` that fails validation, a field that is not a function,
    // etc.). Without the try/catch the exception escapes before `Promise.race`
    // is even constructed, so the `finally` below never runs, the timer is
    // never cleared, and its `reject` fires 10s later with no handler attached.
    // Node's default `--unhandled-rejections=throw` then kills the kernel
    // process: the user clicks "test connection" once and the kernel dies.
    let work: Promise<T>;
    try {
      work = Promise.resolve(run(controller.signal));
    } catch (err: unknown) {
      clearOnce();
      return Promise.reject(err instanceof Error ? err : new Error(String(err)));
    }
    // An abandoned work promise must not surface as an unhandled rejection when
    // the deadline wins the race.
    work.catch(() => undefined);
    return Promise.race([work, deadline]).finally(clearOnce);
  }

  /** 插件 Provider 连通性测试。 */
  async #testPluginProvider(providerId: string): Promise<{
    providerId: string;
    ok: boolean;
    latencyMs: number;
    message: string | null;
    statusCode: number | null;
  }> {
    const adapter = this.#kernel.pluginProviderRegistry()?.get(providerId);
    if (adapter === undefined) {
      throw new WispError('PROVIDER_NOT_FOUND', `提供商不存在：${providerId}`, { providerId });
    }
    if (adapter.testConnection === undefined) {
      throw new WispError('PROVIDER_UNSUPPORTED', '该插件提供商不支持连通性测试', { providerId });
    }
    const controller = new AbortController();
    try {
      const result = await this.#withPluginDeadline(controller, providerId, (signal) =>
        adapter.testConnection!(signal),
      );
      return {
        providerId,
        ok: result.ok,
        latencyMs: result.latencyMs,
        // 成功态的 message 同样来自插件，脱敏口径必须与 catch 分支一致 ——
        // 否则「ok:true + 一句含本地路径的提示」就能绕过整条脱敏链。
        message:
          typeof result.message === 'string' ? redactLocalPaths(result.message) : null,
        statusCode: typeof result.statusCode === 'number' ? result.statusCode : null,
      };
    } catch (err: unknown) {
      return {
        providerId,
        ok: false,
        latencyMs: 0,
        message: redactLocalPaths(err instanceof Error ? err.message : String(err)),
        statusCode: null,
      };
    }
  }

  /**
   * `provider.presets.list`：内置预设 + 活跃插件协议声明的预设。
   *
   * 为什么必须合并：服务商表单的「协议预设」下拉与顶部芯片墙走的就是这条
   * 通道。插件协议若只出现在 `provider.protocols.list`、不进这里，用户在
   * 表单里就永远选不到它声明的预设 —— Task 3 的 `presets` 字段会变成只在
   * 诊断视图可见的死字段。
   *
   * 内置 ID **不可被覆盖**：同名 family 一律保留内置那份，插件只能新增。
   * 这是「插件不得改变宿主既有语义」的具体化，也保证用户已保存的
   * `preset.familyId` 不会因为装了插件而指向另一组基址。
   */
  #listMergedPresets(): { families: PresetFamilyView[] } {
    const builtin = listPresetFamilies();
    const llm = this.#kernel.llmService();
    if (llm === null) return builtin;
    // 合并规则与写通道共用 `mergePluginPresets`：读放行了什么，写就认什么。
    const merged = mergePluginPresets(builtin.families, llm.describeProtocols());
    return { families: merged.families as PresetFamilyView[] };
  }

  /** 已注册协议描述符（内置在前，插件随后）。 */
  #describeProtocols(): readonly unknown[] {
    const llm = this.#kernel.llmService();
    if (llm === null) {
      return [
        {
          id: 'openai-compatible',
          displayName: 'openai-compatible',
          authMode: 'api-key',
          builtin: true,
          pluginId: null,
          defaultModelsPath: null,
          presets: [],
        },
        {
          id: 'anthropic-messages',
          displayName: 'anthropic-messages',
          authMode: 'api-key',
          builtin: true,
          pluginId: null,
          defaultModelsPath: null,
          presets: [],
        },
      ];
    }
    const families = listPresetFamilies().families;
    return llm.describeProtocols().map((descriptor) => ({
      ...descriptor,
      // 内置协议的预设来自静态表；插件协议自带 presets。
      presets:
        descriptor.presets.length > 0
          ? descriptor.presets
          : descriptor.builtin
            ? families
                .filter((family) =>
                  family.variants.some((variant) => variant.protocol === descriptor.id),
                )
                .map((family) => ({
                  id: family.familyId,
                  displayName: family.displayName,
                  protocol: descriptor.id,
                  variants: family.variants
                    .filter((variant) => variant.protocol === descriptor.id)
                    .map((variant) => ({
                      id: variant.variantId,
                      displayName: variant.displayName,
                      baseUrl: variant.baseUrl,
                      ...(variant.modelsPath === null
                        ? {}
                        : { modelsPath: variant.modelsPath }),
                    })),
                }))
            : [],
    }));
  }

  /** `provider.auth.login`：两阶段非阻塞登录，`authUrl` 严格限 `https:`。 */
  async #startProviderLogin(
    providerId: string,
    _openBrowser: boolean,
  ): Promise<{
    providerId: string;
    status: 'pending' | 'authenticated' | 'failed';
    authUrl: string | null;
    opened: boolean;
    message: string | null;
  }> {
    const adapter = this.#kernel.pluginProviderRegistry()?.get(providerId);
    if (adapter === undefined) {
      throw new WispError('PROVIDER_NOT_FOUND', `提供商不存在：${providerId}`, { providerId });
    }
    if (adapter.auth?.startLogin === undefined) {
      throw new WispError('PROVIDER_UNSUPPORTED', '该插件提供商不支持登录操作', { providerId });
    }
    // **`openBrowser` is always false, regardless of what the caller sent.**
    //
    // Opening a URL is a host decision: the desktop main process validates the
    // link (https-only) and calls `shell.openExternal` itself. If the control
    // plane forwarded `openBrowser: true`, the *plugin* would open the link and
    // bypass that gate entirely — a caller reaching the RPC surface (CLI, any
    // KernelClient) could then launch an arbitrary scheme. The parameter is kept
    // in the signature only to document that it is deliberately ignored.
    void _openBrowser;
    const result = await adapter.auth.startLogin({ openBrowser: false });
    const authUrl = typeof result.authUrl === 'string' ? result.authUrl : null;
    if (authUrl !== null && !isHttpsUrl(authUrl)) {
      // 插件给出非 https 链接说明它有问题（或被人改过）：不返回、不打开，
      // 否则桌面端会把它交给 `shell.openExternal`。
      throw new WispError('PROVIDER_AUTH_URL_INVALID', '插件返回的登录链接不是合法的 https 地址', {
        providerId,
      });
    }
    return {
      providerId,
      status: result.status,
      authUrl,
      // The plugin's own `opened` claim is discarded: nothing was opened by the
      // plugin, and the host reports the real outcome after its own attempt.
      opened: false,
      message: typeof result.message === 'string' ? redactLocalPaths(result.message) : null,
    };
  }

  async #cancelProviderLogin(providerId: string): Promise<{
    providerId: string;
    cancelled: boolean;
  }> {
    const adapter = this.#kernel.pluginProviderRegistry()?.get(providerId);
    if (adapter === undefined) {
      throw new WispError('PROVIDER_NOT_FOUND', `提供商不存在：${providerId}`, { providerId });
    }
    if (adapter.auth?.cancelLogin === undefined) {
      throw new WispError('PROVIDER_UNSUPPORTED', '该插件提供商不支持取消登录', { providerId });
    }
    await adapter.auth.cancelLogin();
    return { providerId, cancelled: true };
  }

  async #logoutProvider(providerId: string): Promise<{
    providerId: string;
    loggedOut: boolean;
  }> {
    const registry = this.#kernel.pluginProviderRegistry();
    const adapter = registry?.get(providerId);
    if (registry === null || adapter === undefined) {
      throw new WispError('PROVIDER_NOT_FOUND', `提供商不存在：${providerId}`, { providerId });
    }
    if (adapter.auth?.logout === undefined) {
      throw new WispError('PROVIDER_UNSUPPORTED', '该插件提供商不支持退出登录', { providerId });
    }
    await adapter.auth.logout();
    // 退出登录后模型目录仍可能残留上次的账号数据，一并清掉更符合直觉。
    registry.clearModels(providerId);
    return { providerId, loggedOut: true };
  }
}

/** 协议/模型目录探测的有界截止时间：与 `probe.ts` 的 10s 共用同一口径。 */
const PLUGIN_PROVIDER_CALL_DEADLINE_MS = 10_000;

/** 仅接受可解析且协议为 `https:` 的绝对 URL。 */
function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

function asObject(raw: unknown, where: string): Record<string, unknown> {
  if (raw === null || raw === undefined) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new WispError('INVALID_PARAMS', `${where} 必须是对象`);
  }
  return raw as Record<string, unknown>;
}

/**
 * 判定一个外部传入值是否具备 ActionStamp 形状。
 * 只做形状校验，不做新旧判断 —— 新旧由 Arbiter 的 isCurrentStamp 判。
 *
 * 注意 `session`：`kernel.status` 返回的工作戳带 `session: null`（design §4.2 的
 * 工作戳字段之一），调用方自然会把它原样传回来。它不是 ActionStamp 字段，
 * 但既然 status 里就有，就必须接受并忽略，否则「把 status 里的 stamp 直接传回」
 * 这条最自然的用法会被形状校验挡掉。
 */
function isActionStamp(value: unknown): value is ActionStamp {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  const allowed = [
    'bootId',
    'entityId',
    'runEpoch',
    'controlEpoch',
    'configVersion',
    'personaFingerprint',
    'session',
  ];
  for (const key of Object.keys(v)) {
    if (!allowed.includes(key)) {
      throw new WispError('INVALID_PARAMS', `stamp 含未知字段：${key}`);
    }
  }
  return (
    typeof v['bootId'] === 'string' &&
    typeof v['entityId'] === 'string' &&
    typeof v['runEpoch'] === 'number' &&
    typeof v['controlEpoch'] === 'number' &&
    typeof v['configVersion'] === 'number' &&
    typeof v['personaFingerprint'] === 'string'
  );
}

function parseEntityId(raw: unknown): string {
  if (typeof raw !== 'string' || raw === '') {
    throw new WispError('INVALID_PARAMS', 'entityId 必须是非空字符串');
  }
  return raw;
}

function optionalEntityId(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  return parseEntityId(raw);
}

function parseLimit(raw: unknown): number {
  if (raw === undefined) return 20;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > 100) {
    throw new WispError('INVALID_PARAMS', 'limit 必须是 1–100 的整数');
  }
  return raw;
}

/**
 * 记忆列表的 `limit` 解析（与 `parseLimit` 分开）。
 *
 * `parseLimit` 的上限是 100（对话轮次用），但记忆表的
 * `clampLimit` 默认 200、上限 500。三层各写一套的后果是：
 * 界面传 101–500 会在**控制面**被拒，整块记忆面板读取失败 ——
 * 而 DTO 与主进程都以为 500 是合法的。
 *
 * 这里与控制面的 worker 侧对齐到同一个上限。
 */
function parseMemoryLimit(raw: unknown): number {
  if (raw === undefined) return 200;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > 500) {
    throw new WispError('INVALID_PARAMS', 'limit 必须是 1–500 的整数');
  }
  return raw;
}

function parseReason(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') {
    throw new WispError('INVALID_PARAMS', 'reason 必须是字符串');
  }
  return raw;
}

/**
 * 固定对象拒绝未知字段：额外的 `secret` / `apiKey` 不能悄悄混进来。
 * `allowed` 省略表示该方法的 params 必须是空对象。
 */
function requireNoUnknownKeys(
  params: Record<string, unknown>,
  method: string,
  allowed: readonly string[] = [],
): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(params)) {
    if (!allowedSet.has(key)) {
      throw new WispError('INVALID_PARAMS', `${method} 不接受字段：${key}`, {
        field: key,
        reason: 'UNKNOWN_FIELD',
      });
    }
  }
}

function parseProviderId(raw: unknown): string {
  if (typeof raw !== 'string' || !/^p-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(raw)) {
    throw new WispError('INVALID_PARAMS', 'providerId 非法', {
      field: 'providerId',
      reason: 'SHAPE',
    });
  }
  return raw;
}

/**
 * Parse a provider id that may be either a stored `p-<uuid>` record or a
 * plugin-registered slug.
 *
 * Two grammars on purpose: stored ids are generated and can be validated
 * strictly, while plugin ids are declared by the plugin (`acme`, ...) and
 * only need to be a safe slug. The caller decides which shape it will accept by
 * looking the id up.
 */
function parseAnyProviderId(raw: unknown): string {
  if (typeof raw !== 'string' || raw === '') {
    throw new WispError('INVALID_PARAMS', 'providerId 必须是非空字符串', {
      field: 'providerId',
      reason: 'SHAPE',
    });
  }
  // 与协议 id、插件数据目录共用同一份 slug 语法（`PROTOCOL_ID_RE`）：插件
  // Provider 场景下 `providerId` 就是插件声明的 id，两套语法必然漂移。
  if (!PROTOCOL_ID_RE.test(raw)) {
    throw new WispError('INVALID_PARAMS', 'providerId 必须是 1–64 位 ASCII slug', {
      field: 'providerId',
      reason: 'SHAPE',
    });
  }
  return raw;
}

/**
 * `model.resolve-context` 的 modelId 解析。
 *
 * 只做形状检查（与 `entity.schema` 的 `validateModelId` 同一口径），
 * **不要求模型已存在**：这个 RPC 的用途就是在用户还没保存、甚至还没拉到
 * 模型列表时预览「这个词会被解析成多大窗口」。因此空串与超长仍然拒绝，
 * 但任意合法 ID 都放行。
 */
function parseModelId(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new WispError('INVALID_PARAMS', 'modelId 必须是字符串', {
      field: 'modelId',
      reason: 'TYPE',
    });
  }
  const len = [...raw].length;
  if (len < 1 || len > 128) {
    throw new WispError('INVALID_PARAMS', 'modelId 长度必须是 1–128 code points', {
      field: 'modelId',
      reason: 'LENGTH',
    });
  }
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(raw)) {
    throw new WispError('INVALID_PARAMS', 'modelId 含控制字符', {
      field: 'modelId',
      reason: 'CONTROL_CHARS',
    });
  }
  return raw;
}
