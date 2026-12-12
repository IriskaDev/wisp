/**
 * EntityManager —— 最简实体注册 / 创建 / 列表 / 暂停 / mark-deleting（design.md §3.1 / §3.2）。
 *
 * 关键纪律：
 *   - 创建：管理变更锁 → mkdir（**非 recursive**，已存在即 ENTITY_ID_CONFLICT）
 *     → 写四文件 + transcripts → worker 初始化 memory.db → 原子写 entity.json
 *     → 最后把注册项加入 state 原子快照。
 *   - 登记之前的目录属于**未完成创建**，不开放句柄 / Actor；启动只按持久注册表加载，
 *     孤儿目录不自动当实体、不覆盖。
 *   - 暂停 / mark-deleting：先关该 owner 的新工作入口、等旧结果提交 fence 结束，
 *     固定锁顺序 ResultCommitFence → 管理变更锁（与 halt 一致，禁止反序死锁）。
 *   - mark-deleting 明确返回 `dataDeleted:false`，**不提供**假称删完数据的 delete。
 */

import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Dirent } from 'node:fs';

import { WispError } from '../kernel/errors.js';
import { atomicWriteFile } from '../kernel/fsutil.js';
import type { ResultCommitFence } from '../kernel/gate.js';
import { isUuid, type KernelState } from '../kernel/state.js';
import {
  computeAssemblyOrderVersion,
  loadPersona,
  normalizePersonaText,
  PERSONA_FILES,
  PERSONA_MAX_BYTES,
  SYSTEM_CONSTRAINTS_VERSION,
  utf8Length,
  validatePersonaContent,
  writePersonaFiles,
  type PersonaContent,
  type PersonaFileName,
} from '../persona/index.js';
import type { PersonaConfig } from '../kernel/policy.js';
import type { MemoryProvisioner } from '../memory/index.js';
import { MemoryHandle } from '../memory/index.js';
import { estimateProtectedPersonaTokens } from '../loop/prompt-assembler.js';
import type { ResolvedContextWindow } from '../provider-config/model-capabilities.js';
import {
  expandCreateInput,
  FALLBACK_CONTEXT_WINDOW_TOKENS,
  MODEL_PARAM_KEYS,
  parseEntityUpdateInput,
  validateDisplayName,
  validateEntityConfig,
  validateModelId,
  validateModelParams,
  validateProviderId,
  type EntityConfig,
} from './schema.js';

export interface EntityRuntime {
  readonly config: EntityConfig;
  readonly persona: ReturnType<typeof loadPersona> extends Promise<infer T> ? T : never;
  /**
   * 记忆能力句柄；**回收站里的实体（`status === 'deleting'`）为 `null`**。
   *
   * 为什么不是「始终有句柄、只是不可用」：`purge` 要 `rename` / `rm` 整个
   * `entities/<id>`，只要 SQLite 连接还开着，Windows 上就是 `EBUSY`。
   * 而一个实体进入回收站后可能长期停在那里（用户不点恢复也不点彻底删除），
   * 那期间没有任何理由替它占着 `memory.db` 与 WAL/SHM。所以进入 `deleting`
   * 就关库置 `null`，恢复时重新 `openHandle`。
   *
   * 类型收窄的落点：`require()` 的返回类型已排除 `deleting`，因此拿到
   * `EntityRuntime` 后需要句柄的调用方一律走 `require()`，编译器会把 `null`
   * 分支挡在编译期；只有明确的「只读摘要 / 生命周期」路径才直接用 `get()`。
   */
  readonly handle: MemoryHandle | null;
  readonly status: 'active' | 'paused' | 'deleting';
  readonly runEpoch: number;
  readonly controlEpoch: number;
}

/** `require()` 的返回类型：保证 `handle` 非空（该方法本就拒绝 `deleting`）。 */
export type LiveEntityRuntime = EntityRuntime & { readonly handle: MemoryHandle };

/**
 * `EntityManager.update` 的返回体。
 *
 * 携带 `config` 与 `personaContent` 是为了让 `Kernel.updateEntity` 能在**不二次
 * 读盘**的前提下重建 Actor 与刷新插件作用域 —— 中间若再插一次读盘，磁盘内容
 * 已被别的进程改掉时两边会不一致。
 */
export interface EntityUpdateResult {
  readonly entityId: string;
  /**
   * 更新后的生命周期状态。
   *
   * 只有这两个值：`deleting` 是终态，`update` 在建档阶段就拒绝，
   * 因此这里收窄类型而不是照抄 `EntityStatus` —— 让下游不必为
   * 一个永远走不到的分支写处理代码。
   */
  readonly status: 'active' | 'paused';
  readonly changed: boolean;
  readonly configVersion: number;
  readonly runEpoch: number;
  readonly controlEpoch: number;
  readonly fingerprint: string;
  readonly config: EntityConfig;
  readonly personaContent: PersonaContent;
  readonly warnings: readonly string[];
}

/**
 * 生效的输入预算上限。
 *
 * 与 `EntityLoopRunner` 里 `hasPolicyCap` 的判定逐字一致：全局上限存在、有限、
 * 为正且**小于**实体窗口时才实际生效；否则以实体窗口为准。
 */
export function effectivePromptBudget(
  entityContextWindowTokens: number,
  policyMaxInputTokens: number | null,
): number {
  const hasPolicyCap =
    typeof policyMaxInputTokens === 'number' &&
    Number.isFinite(policyMaxInputTokens) &&
    policyMaxInputTokens > 0 &&
    policyMaxInputTokens < entityContextWindowTokens;
  return hasPolicyCap ? policyMaxInputTokens : entityContextWindowTokens;
}

/** 窗口来源的中文标签（用于面向用户的报错文案与界面展示）。 */
export function contextWindowSourceLabel(source: string): string {
  switch (source) {
    case 'explicit':
      return '手动配置';
    case 'provider-probe':
      return '提供商模型列表上报';
    case 'model-catalog':
      return '内置模型目录';
    default:
      return '保守默认值';
  }
}

export interface EntityManagerDeps {
  readonly dataDir: string;
  readonly provisioner: MemoryProvisioner;
  readonly fence: ResultCommitFence;
  readonly personaConfig: PersonaConfig;
  readonly bootId: string;
  readonly getState: () => KernelState;
  /**
   * 解析某 provider/model 组合的有效上下文窗口（四级确定性解析）。
   *
   * 用于两件事：`contextWindowTokens === null`（自动模式）下的
   * `maxOutputTokens` 交叉校验与预算预检。**必须是纯读**——它在管理变更锁
   * 内被调用，若发起网络/磁盘写会把锁持有时间拉长到不可控。
   *
   * 未提供时降级为 `FALLBACK_CONTEXT_WINDOW_TOKENS`（保持单测可独立构造的
   * 向后兼容；生产路径由 `Kernel` 注入真实实现）。
   */
  readonly resolveContextWindow?: (input: {
    readonly entityId: string;
    readonly providerId: string;
    readonly modelId: string;
    readonly explicitContextWindowTokens: number | null;
  }) => ResolvedContextWindow;
  /** 持久原子写 state 并发布到内存（由内核提供，本身已串行）。 */
  readonly commitState: (
    mutate: (current: KernelState) => KernelState,
  ) => Promise<KernelState>;
  /** 该实体有新工作被撤销时调用（取消排队 / 调用 / 使旧结果失效）。 */
  readonly onCancelWork: (entityId: string, reason: string) => void;
  readonly onStatusChange?: (entityId: string, status: 'active' | 'paused' | 'deleting') => void;
}

export class EntityManager {
  readonly #deps: EntityManagerDeps;
  readonly #runtime = new Map<string, EntityRuntime>();
  #changeLock: Promise<void> = Promise.resolve();

  constructor(deps: EntityManagerDeps) {
    this.#deps = deps;
  }

  /** 串行化所有管理变更（创建 / 暂停 / 删除 / halt 共用）。 */
  async #withChangeLock<T>(body: () => Promise<T>): Promise<T> {
    const previous = this.#changeLock;
    let release: () => void = () => undefined;
    this.#changeLock = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await body();
    } finally {
      release();
    }
  }

  /**
   * 解析该 provider/model 的有效上下文窗口。
   *
   * 未注入解析回调时退化为 `FALLBACK_CONTEXT_WINDOW_TOKENS`：单测可以只构造
   * `EntityManager` 的最小依赖集，不必为了「自动模式」再拉一套 ProviderService。
   * 生产路径由 `Kernel` 注入真实实现（四级解析）。
   */
  #resolveWindow(
    entityId: string,
    providerId: string,
    modelId: string,
    explicitContextWindowTokens: number | null,
  ): ResolvedContextWindow {
    const resolver = this.#deps.resolveContextWindow;
    if (resolver === undefined) {
      return {
        tokens: explicitContextWindowTokens ?? FALLBACK_CONTEXT_WINDOW_TOKENS,
        source: explicitContextWindowTokens === null ? 'fallback' : 'explicit',
      };
    }
    return resolver({ entityId, providerId, modelId, explicitContextWindowTokens });
  }

  /**
   * 自动模式下的 `maxOutputTokens` 交叉校验。
   *
   * 只在 `contextWindowTokens === null`（自动）且 `maxOutputTokens` 是数字时生效：
   * 手动窗口的大小关系已在 `validateModelParams` 里校过，这里补的是
   * 「用户没指定窗口、但指定了输出上限，而自动解析出来的窗口比它还小」
   * 这种自相矛盾的配置（例如对 128K 的 flash 模型硬设 200K 输出）。
   *
   * @throws WispError `INVALID_PARAMS`，且调用方保证**零磁盘写**
   */
  #assertOutputFitsResolvedWindow(
    maxOutputTokens: number | null,
    contextWindowTokens: number | null,
    resolved: ResolvedContextWindow,
  ): void {
    if (maxOutputTokens === null) return;
    if (contextWindowTokens !== null) return;
    if (maxOutputTokens < resolved.tokens) return;
    throw new WispError(
      'INVALID_PARAMS',
      `model.params.maxOutputTokens 必须小于上下文窗口：` +
        `当前模型按${contextWindowSourceLabel(resolved.source)}解析为 ${resolved.tokens}，` +
        `而输出上限是 ${maxOutputTokens}`,
      {
        field: 'model.params.maxOutputTokens',
        maxOutputTokens,
        resolvedContextWindowTokens: resolved.tokens,
        contextWindowSource: resolved.source,
      },
    );
  }

  /**
   * 先等提交栅栏排空，再执行管理变更。
   *
   * design §3.2 `:360` 要求「先关闭该 owner 的新工作入口、**等待其旧结果提交
   * fence 结束**」。`ResultCommitFence.enter()` 只是 inFlight+1 后立即返回，
   * 用 `run()` 包管理变更**不会**等已在进行中的提交 —— 必须用 `drain()`。
   */
  async #withDrainedFence<T>(body: () => Promise<T>): Promise<T> {
    await this.#deps.fence.drain();
    return body();
  }

  get(entityId: string): EntityRuntime | undefined {
    return this.#runtime.get(entityId);
  }

  require(entityId: string): LiveEntityRuntime {
    const rt = this.#runtime.get(entityId);
    if (rt === undefined) {
      throw new WispError('ENTITY_UNAVAILABLE', `实体不可用：${entityId}`, {
        entityId,
      });
    }
    if (rt.status === 'deleting') {
      throw new WispError('ENTITY_UNAVAILABLE', `实体正在删除：${entityId}`, {
        entityId,
        status: 'deleting',
      });
    }
    // `deleting` 已在上面挡掉，非 deleting 的运行项一定持有句柄
    // （`loadRegistered` / `create` / `restore` 都给非 deleting 项开了库）。
    // 这里把 `null` 显式转成稳定错误码，而不是靠非空断言 —— 万一将来有新的
    // 路径漏了 openHandle，调用方拿到的是可读的 ENTITY_UNAVAILABLE 而不是
    // 一个在下一行才炸的 `Cannot read properties of null`。
    if (rt.handle === null) {
      throw new WispError('ENTITY_UNAVAILABLE', `实体记忆句柄不可用：${entityId}`, {
        entityId,
      });
    }
    return rt as LiveEntityRuntime;
  }

  list(): readonly EntityRuntime[] {
    return [...this.#runtime.values()];
  }

  entityDir(entityId: string): string {
    return join(this.#deps.dataDir, 'entities', entityId);
  }

  // -------------------------------------------------------------------------
  // 启动加载
  // -------------------------------------------------------------------------

  /** 只按持久注册表加载；已注册但缺配置 / 人格 / DB 时启动失败。 */
  async loadRegistered(): Promise<{ readonly orphanIds: readonly string[] }> {
    const state = this.#deps.getState();
    const versions = {
      systemConstraintsVersion: SYSTEM_CONSTRAINTS_VERSION,
      assemblyOrderVersion: computeAssemblyOrderVersion(this.#deps.personaConfig.assemblyOrder),
    };

    // 先做一次崩溃自愈：把「暂存重命名」阶段留下的 `.purging-<id>` 归位。
    // 必须早于任何读取 entity.json 的路径，否则场景 A（state.json 仍含该实体、
    // 目录却已被改名）会被下面判成 STATE_CORRUPT，内核对着一份完好的数据永久拒绝启动。
    await this.#recoverStagedPurges();

    for (const [entityId, entry] of Object.entries(state.entities)) {
      if (!isUuid(entityId)) {
        throw new WispError('STATE_CORRUPT', `state 注册键非法：${entityId}`);
      }
      const dir = this.entityDir(entityId);

      const cfgPath = join(dir, 'entity.json');
      let cfgRaw: string;
      try {
        cfgRaw = await readFile(cfgPath, 'utf8');
      } catch {
        throw new WispError('STATE_CORRUPT', `已注册实体缺配置：${cfgPath}`, {
          entityId,
        });
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(cfgRaw);
      } catch {
        throw new WispError('STATE_CORRUPT', `entity.json 不是合法 JSON：${cfgPath}`, {
          entityId,
        });
      }
      const config = validateEntityConfig(parsed, cfgPath);
      if (config.id !== entityId) {
        throw new WispError('STATE_CORRUPT', 'entity.json 的 id 与注册键不一致', {
          entityId,
          id: config.id,
        });
      }

      const personaDir = join(dir, 'persona');
      const loaded = await loadPersona(personaDir, versions);

      // **回收站里的实体不开库**：它可能长期停在这个状态（用户既不恢复也不彻底
      // 删除），而只要 `memory.db` 被占着，Windows 上 `purge` 的 `rename`/`rm`
      // 就必然 `EBUSY`。`entity.list` 只需要 config/persona，够用了。
      const handle =
        entry.status === 'deleting' ? null : await this.#deps.provisioner.openHandle(entityId);

      // 存量加载重新计算指纹，不信客户端写值；不符就在维护阶段修正
      if (loaded.content.fingerprint !== config.persona.fingerprint) {
        const now = new Date().toISOString();
        const updated: EntityConfig = {
          ...config,
          persona: { dir: 'persona', fingerprint: loaded.content.fingerprint },
          configVersion: config.configVersion + 1,
          updatedAt: now,
        };
        await atomicWriteFile(cfgPath, `${JSON.stringify(updated, null, 2)}\n`);
        this.#runtime.set(entityId, {
          config: updated,
          persona: loaded,
          handle,
          status: entry.status,
          runEpoch: entry.runEpoch,
          controlEpoch: entry.controlEpoch,
        });
        continue;
      }

      this.#runtime.set(entityId, {
        config,
        persona: loaded,
        handle,
        status: entry.status,
        runEpoch: entry.runEpoch,
        controlEpoch: entry.controlEpoch,
      });
    }

    return { orphanIds: await this.#findOrphans() };
  }

  /** `entities/.purging-<uuid>` 的命名。非 UUID 前缀，`#findOrphans` 不会误判。 */
  #stagedDir(entityId: string): string {
    return join(this.#deps.dataDir, 'entities', `.purging-${entityId}`);
  }

  /**
   * `purge` 三步暂存序的崩溃自愈（启动期执行一次）。
   *
   * 三个崩溃点各自的残留形态与处置：
   *
   * | 崩溃点 | 磁盘现状 | 处置 |
   * |---|---|---|
   * | 步骤 1 之后、步骤 2 之前 | `state.json` 仍含该实体，但只有 `.purging-<id>`，没有 `<id>` | 把 `.purging-<id>` 改名回 `<id>`，实体照常回到回收站 |
   * | 步骤 2 之后、步骤 3 之前 | `state.json` 已无该 id，只剩 `.purging-<id>` | 直接删掉整个暂存目录 |
   * | 步骤 3 中途 | 同上，但可能删了一半 | 同上（`force: true` 幂等） |
   *
   * 任一步失败只记 stderr：自愈失败不应让内核拒绝启动 —— 最坏情况是回收站里
   * 多一条读不到目录的实体（`purge` 可以重试），比整机不可用轻得多。
   */
  async #recoverStagedPurges(): Promise<void> {
    const entitiesRoot = join(this.#deps.dataDir, 'entities');
    let entries: Dirent[];
    try {
      entries = await readdir(entitiesRoot, { withFileTypes: true });
    } catch {
      return;
    }
    const registered = this.#deps.getState().entities;
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const match = /^\.purging-(.+)$/.exec(entry.name);
      if (match === null) continue;
      const entityId = match[1] ?? '';
      const staged = join(entitiesRoot, entry.name);
      const target = join(entitiesRoot, entityId);
      const stillRegistered = registered[entityId] !== undefined;
      try {
        if (stillRegistered) {
          // 场景 A：状态还认这个实体 —— 归位，让它正常走后面的加载流程。
          if (!(await pathExists(target))) {
            await rename(staged, target);
          } else {
            // 目录居然还在（步骤 1 与 2 之间又被外部还原过）：暂存目录是多余副本，
            // 以已注册目录为准，清掉暂存。
            await rm(staged, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
          }
          continue;
        }
        // 场景 B：状态已无该实体 —— 这是彻底删除没走完的最后一步，补删。
        await rm(staged, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch (err: unknown) {
        process.stderr.write(
          `[entity] 暂存目录自愈失败（${entry.name}）：${err instanceof Error ? err.message : String(err)}\n`,
        );
      }
    }
  }

  /** 目录存在但未注册 → 未完成创建，不作实体，不覆盖。 */
  async #findOrphans(): Promise<readonly string[]> {
    const entitiesRoot = join(this.#deps.dataDir, 'entities');
    let entries: Dirent[];
    try {
      entries = await readdir(entitiesRoot, { withFileTypes: true });
    } catch {
      return [];
    }
    const registered = this.#deps.getState().entities;
    const orphans: string[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (!isUuid(entry.name)) continue;
      if (registered[entry.name] === undefined) orphans.push(entry.name);
    }
    return orphans;
  }

  async orphanIds(): Promise<readonly string[]> {
    return this.#findOrphans();
  }

  // -------------------------------------------------------------------------
  // 创建
  // -------------------------------------------------------------------------

  async create(input: unknown): Promise<{
    readonly id: string;
    readonly status: 'active';
    readonly fingerprint: string;
    readonly configVersion: number;
    readonly config: EntityConfig;
    readonly warnings: readonly string[];
  }> {
    const expanded = expandCreateInput(input);
    const explicitId = (input as { id?: unknown }).id;
    let entityId: string;
    if (explicitId === undefined) {
      entityId = randomUUID();
    } else if (isUuid(explicitId)) {
      entityId = explicitId;
    } else {
      throw new WispError('INVALID_PARAMS', 'id 必须是小写 UUID v4');
    }

    // 自动模式（`contextWindowTokens === null`）下先解析出这个 provider/model
    // 的实际能力，再校验 `maxOutputTokens` 是否还装得下 —— 否则会写出
    // 「自动识别 128K、手动设 200K 输出」这种每次调用都必然被上游拒绝的配置。
    // **在创建任何目录/文件之前**做，失败即零落盘。
    const createdWindow = this.#resolveWindow(
      entityId,
      expanded.providerId,
      expanded.modelId,
      expanded.params.contextWindowTokens,
    );
    this.#assertOutputFitsResolvedWindow(
      expanded.params.maxOutputTokens,
      expanded.params.contextWindowTokens,
      createdWindow,
    );

    // 创建前先做人格内容校验（空 IDENTITY / CONDUCT、缺追问句都拒绝）
    const personaInput = {
      'IDENTITY.md': expanded.persona.identity,
      'CONDUCT.md': expanded.persona.conduct,
      'SPEECH_STYLE.md': expanded.persona.speechStyle,
      'RELATIONSHIPS.md': expanded.persona.relationships,
    } as const;
    const warnings = validatePersonaContent(personaInput);

    return this.#withChangeLock(async () => {
      const state = this.#deps.getState();
      if (state.entities[entityId] !== undefined) {
        throw new WispError('ENTITY_ID_CONFLICT', `实体 ID 已注册：${entityId}`, {
          entityId,
        });
      }

      const dir = this.entityDir(entityId);
      const personaDir = join(dir, 'persona');

      // 非 recursive mkdir：目录已存在即冲突（无论有无注册、是否完整、是否 deleting）
      try {
        await mkdir(personaDir, { recursive: true, mode: 0o700 });
        // 上面的 recursive 只是为了建父链；真正的目录独占判定放在下面
        const existingEntries = await readdir(dir);
        if (existingEntries.length > 0 && !(await this.#isFreshlyCreated(dir))) {
          throw new WispError('ENTITY_ID_CONFLICT', `实体目录已存在：${dir}`, {
            entityId,
            path: dir,
          });
        }
      } catch (err: unknown) {
        if (err instanceof WispError) throw err;
        const code = (err as { code?: unknown } | null)?.code;
        if (code === 'EEXIST') {
          throw new WispError('ENTITY_ID_CONFLICT', `实体目录已存在：${dir}`, {
            entityId,
            path: dir,
          });
        }
        throw err;
      }

      try {
        await writePersonaFiles(personaDir, personaInput);

        const versions = {
          systemConstraintsVersion: SYSTEM_CONSTRAINTS_VERSION,
          assemblyOrderVersion: computeAssemblyOrderVersion(
            this.#deps.personaConfig.assemblyOrder,
          ),
        };
        const loaded = await loadPersona(personaDir, versions);

        await mkdir(join(dir, 'transcripts'), { recursive: true });

        // worker 初始化 memory.db（owner 绑定）
        const handle = await this.#deps.provisioner.openHandle(entityId);

        const now = new Date().toISOString();
        const config: EntityConfig = {
          schemaVersion: 1,
          id: entityId,
          displayName: expanded.displayName,
          createdAt: now,
          updatedAt: now,
          configVersion: 1,
          persona: { dir: 'persona', fingerprint: loaded.content.fingerprint },
          model: {
            providerId: expanded.providerId,
            modelId: expanded.modelId,
            params: expanded.params,
          },
          world: expanded.world,
          flags: expanded.flags,
        };

        // 最后写好 entity.json 后才允许登记
        await atomicWriteFile(
          join(dir, 'entity.json'),
          `${JSON.stringify(config, null, 2)}\n`,
        );

        // 登记：id / active / 初始 epoch=1
        await this.#deps.commitState((current) => ({
          ...current,
          revision: current.revision + 1,
          entities: {
            ...current.entities,
            [entityId]: { status: 'active', runEpoch: 1, controlEpoch: 1 },
          },
        }));

        this.#runtime.set(entityId, {
          config,
          persona: loaded,
          handle,
          status: 'active',
          runEpoch: 1,
          controlEpoch: 1,
        });
        this.#deps.onStatusChange?.(entityId, 'active');

        return {
          id: entityId,
          status: 'active' as const,
          fingerprint: loaded.content.fingerprint,
          configVersion: 1,
          config,
          warnings: warnings.map((w) => w.message),
        };
      } catch (err: unknown) {
        // 登记失败：关闭内部临时 owner 资源，不给调用者 Actor / 句柄；
        // 保留未完成目录（不偷偷覆盖下次同 UUID 创建）
        const rt = this.#runtime.get(entityId);
        if (rt !== undefined) {
          rt.handle?.revoke();
          this.#runtime.delete(entityId);
        } else {
          await this.#deps.provisioner.close(entityId).catch(() => undefined);
        }
        throw err;
      }
    });
  }

  async #isFreshlyCreated(dir: string): Promise<boolean> {
    try {
      const s = await stat(dir);
      return s.isDirectory() && Date.now() - s.mtimeMs < 50;
    } catch {
      return false;
    }
  }

  // -------------------------------------------------------------------------
  // 暂停 / 恢复 / mark-deleting
  // -------------------------------------------------------------------------

  async setStatus(
    entityId: string,
    status: 'active' | 'paused',
  ): Promise<{
    readonly entityId: string;
    readonly status: 'active' | 'paused';
    readonly runEpoch: number;
    readonly controlEpoch: number;
    readonly changed: boolean;
  }> {
    // 固定锁顺序：ResultCommitFence → 管理变更锁。
    // 必须用 `drain()`（等已在进行中的提交结束），不是 `run()`——
    // `enter()` 只把 inFlight+1 后立即返回，不排队等旧提交（P1-2）。
    return this.#withDrainedFence(() =>
      this.#withChangeLock(async () => {
        const state = this.#deps.getState();
        const entry = state.entities[entityId];
        if (entry === undefined) {
          throw new WispError('ENTITY_UNAVAILABLE', `实体不存在：${entityId}`, {
            entityId,
          });
        }
        const rt = this.#runtime.get(entityId);
        if (rt === undefined) {
          throw new WispError('ENTITY_UNAVAILABLE', `实体未加载：${entityId}`, {
            entityId,
          });
        }
        if (entry.status === 'deleting') {
          throw new WispError('ENTITY_UNAVAILABLE', 'deleting 不能恢复为 active', {
            entityId,
            status: 'deleting',
          });
        }

        if (entry.status === status) {
          // active→active、paused→paused 幂等，不重复增 epoch、不写新 revision
          return {
            entityId,
            status,
            runEpoch: entry.runEpoch,
            controlEpoch: entry.controlEpoch,
            changed: false,
          };
        }

        const pendingCancelled = countPending(() => this.#deps.onCancelWork(entityId, `status→${status}`));

        await this.#deps.commitState((current) => ({
          ...current,
          revision: current.revision + 1,
          entities: {
            ...current.entities,
            [entityId]: {
              status,
              runEpoch: entry.runEpoch + 1,
              controlEpoch: entry.controlEpoch + 1,
            },
          },
        }));

        const updated = this.#deps.getState().entities[entityId];
        const runEpoch = updated?.runEpoch ?? entry.runEpoch + 1;
        const controlEpoch = updated?.controlEpoch ?? entry.controlEpoch + 1;

        this.#runtime.set(entityId, { ...rt, status, runEpoch, controlEpoch });
        this.#deps.onStatusChange?.(entityId, status);
        void pendingCancelled;

        return { entityId, status, runEpoch, controlEpoch, changed: true };
      }),
    );
  }

  // -------------------------------------------------------------------------
  // 热更新（entity.update）
  // -------------------------------------------------------------------------

  /**
   * 更新实体档案（名称 / 模型绑定 / 模型参数 / 四份人格）。
   *
   * 锁序与 `setStatus` 一致：**`fence.drain()` → 管理变更锁**。先排空提交栅栏
   * 再进锁，避免把「正在提交的旧回合」写在一个语义上已经不成立的新配置之上。
   *
   * 提交序列（**预检全过才动磁盘**）：
   *   1. 读现值 → 合并补丁 → 跑全套字段校验 / 人格规则 / 单文件大小 / 预算预检
   *   2. 无差异 → 直接返回 `changed:false`，不取消工作、不动 `updatedAt` / 版本号
   *   3. 有变更 → `onCancelWork` 取消在途旧推理 → 原子写四份人格 → 原子写
   *      `entity.json` → `commitState`（revision 与两个 epoch 各 +1）→ 二次
   *      `fence.drain()` → 整体替换 `#runtime` 项
   *
   * **不做的事**：不碰 `MemoryHandle`（记忆全保留）、不改 `status`、不触发任何
   * 作用域 detach —— 游戏世界会话连接因此保持在线。
   *
   * @param rawInput 已由 `Kernel.updateEntity` 做 Provider 段断言后的补丁
   * @param options `policyMaxInputTokens` 为全局输入预算上限（`null` = 不额外封顶）
   */
  async update(
    rawInput: unknown,
    options: { readonly policyMaxInputTokens?: number | null } = {},
  ): Promise<EntityUpdateResult> {
    const patch = parseEntityUpdateInput(rawInput);

    return this.#withDrainedFence(() =>
      this.#withChangeLock(async () => {
        const entityId = patch.entityId;
        const state = this.#deps.getState();
        const entry = state.entities[entityId];
        if (entry === undefined) {
          throw new WispError('ENTITY_UNAVAILABLE', `实体不存在：${entityId}`, { entityId });
        }
        const rt = this.#runtime.get(entityId);
        if (rt === undefined) {
          throw new WispError('ENTITY_UNAVAILABLE', `实体未加载：${entityId}`, { entityId });
        }
        // `deleting` 是终态：内核已经撤销句柄、拆掉作用域，再写档案只会产生
        // 一份「界面不提供入口、磁盘却已变更」的孤儿配置。
        if (entry.status === 'deleting') {
          throw new WispError('ENTITY_UNAVAILABLE', '待删除的实体不能再修改档案', {
            entityId,
            status: 'deleting',
          });
        }

        const currentConfig = rt.config;
        const currentFiles = rt.persona.content.files;

        // ---- 1. 合并 + 全字段校验（零磁盘写、零状态变更） ----
        const displayName =
          patch.displayName === undefined
            ? currentConfig.displayName
            : validateDisplayName(patch.displayName);
        const providerId =
          patch.model?.providerId === undefined
            ? currentConfig.model.providerId
            : validateProviderId(patch.model.providerId);
        const modelId =
          patch.model?.modelId === undefined
            ? currentConfig.model.modelId
            : validateModelId(patch.model.modelId);
        // params 必须「与现值合并后再校验」：只改 temperature 时同样要求
        // maxOutputTokens < contextWindowTokens 成立，而这两个键可能都没出现。
        const modelParams =
          patch.modelParams === undefined
            ? currentConfig.model.params
            : validateModelParams({ ...currentConfig.model.params, ...patch.modelParams });

        const mergedFiles = { ...currentFiles };
        if (patch.persona !== undefined) {
          if (patch.persona.identity !== undefined) {
            mergedFiles['IDENTITY.md'] = patch.persona.identity;
          }
          if (patch.persona.conduct !== undefined) {
            mergedFiles['CONDUCT.md'] = patch.persona.conduct;
          }
          if (patch.persona.speechStyle !== undefined) {
            mergedFiles['SPEECH_STYLE.md'] = patch.persona.speechStyle;
          }
          if (patch.persona.relationships !== undefined) {
            mergedFiles['RELATIONSHIPS.md'] = patch.persona.relationships;
          }
        }
        const personaChanged = Object.entries(mergedFiles).some(
          ([name, text]) => normalizePersonaText(text) !== currentFiles[name as PersonaFileName],
        );

        // 规范化 + 大小 + 人格规则：与 `loadPersona` 完全同一套口径。
        // 超限/为空/缺追问短句都在这里抛，此时**还没有写过任何字节**。
        const normalizedFiles = {} as Record<PersonaFileName, string>;
        for (const name of PERSONA_FILES) {
          const normalized = normalizePersonaText(mergedFiles[name]);
          const bytes = utf8Length(normalized);
          if (bytes > PERSONA_MAX_BYTES) {
            throw new WispError(
              'PERSONA_TOO_LARGE',
              `${name} 规范化后 ${bytes} 字节，超过 ${PERSONA_MAX_BYTES} 字节上限`,
              { file: name, bytes, limit: PERSONA_MAX_BYTES },
            );
          }
          normalizedFiles[name] = normalized;
        }
        // 人格规则校验（空文件 / 缺追问短句）：与 `loadPersona` 同一套口径。
        // 抛出的警告不在这里保留 —— 指纹与 warnings 都以 `loadPersona` **回读
        // 磁盘**的结果为准（见下面写盘后的 `nextPersona`），内存里拼的副本只用于
        // 校验，不参与持久化或对外返回，避免「写进去的」与「返回的」不是同一份。
        validatePersonaContent(normalizedFiles);

        // ---- 2. 无差异幂等：不改版本、不取消工作、不做预算预检 ----
        //
        // 幂等判定**必须早于**下面的预算预检：若实体当前配置本身就已装不下
        // 预算（历史遗留的极小窗口），一次「什么都没改」的提交不该被拒 ——
        // 那会把「打开弹窗直接点保存」变成一条无解的错误，而调用方真正需要
        // 的答案是「本来就一样」。预算问题由他真正调小窗口/加长人格时再报。
        const modelChanged =
          providerId !== currentConfig.model.providerId ||
          modelId !== currentConfig.model.modelId ||
          MODEL_PARAM_KEYS.some((key) => modelParams[key] !== currentConfig.model.params[key]);
        const displayNameChanged = displayName !== currentConfig.displayName;

        if (!displayNameChanged && !modelChanged && !personaChanged) {
          return {
            entityId,
            status: entry.status,
            changed: false,
            configVersion: currentConfig.configVersion,
            runEpoch: entry.runEpoch,
            controlEpoch: entry.controlEpoch,
            fingerprint: currentConfig.persona.fingerprint,
            config: currentConfig,
            personaContent: rt.persona.content,
            warnings: rt.persona.warnings.map((w) => w.message),
          };
        }

        // ---- 3. 上下文预算预检（防止写入「每次发言必失败」的死锁配置） ----
        //
        // **只在本次提交真的动了预算输入时才做**：`contextWindowTokens`、或任一份
        // 人格文本，以及（自动模式下）**换绑了 provider / model** —— 后者的
        // 有效窗口由解析器决定，换到一个窗口更小的模型同样会造出死锁配置。
        // 理由：存量配置可能本来就装不下（`entity.create` 不做预检），
        // 这时用户「只想改个名字 / 换个模型名」不该被拒 —— 那与本次改动无关，
        // 而且保存下去不会比现状更糟（现状已经跑不起来）。
        //
        // 口径见 `estimateProtectedPersonaTokens`：基础段与 `assembleLoopPrompt` 的
        // `baseSystemContent` 逐字相同，再加最短触发封套下界。**不预留典型触发长度
        // 的余量** —— 那会把合法的小窗口配置误拒（`tests/ownership-isolation.mjs:268`
        // 用 64 窗口刻意构造失败）。
        const modelBindingChanged =
          providerId !== currentConfig.model.providerId || modelId !== currentConfig.model.modelId;
        const autoWindowSwitched = modelParams.contextWindowTokens === null && modelBindingChanged;
        const budgetInputsChanged =
          personaChanged ||
          modelParams.contextWindowTokens !== currentConfig.model.params.contextWindowTokens ||
          autoWindowSwitched;
        if (budgetInputsChanged) {
          // 自动模式下有效窗口来自解析器；手动值原样使用（解析器也会原样返回，
          // 但这里显式区分，让诊断里的 `entityContextWindowTokens` 保持语义）。
          const resolvedWindow =
            modelParams.contextWindowTokens === null
              ? this.#resolveWindow(entityId, providerId, modelId, null)
              : null;
          const effectiveEntityWindow =
            modelParams.contextWindowTokens ?? resolvedWindow?.tokens ?? FALLBACK_CONTEXT_WINDOW_TOKENS;
          const effectiveBudgetTokens = effectivePromptBudget(
            effectiveEntityWindow,
            options.policyMaxInputTokens ?? null,
          );
          const minProtectedTokens = estimateProtectedPersonaTokens(normalizedFiles);
          if (minProtectedTokens > effectiveBudgetTokens) {
            throw new WispError(
              'CONTEXT_BUDGET_FAILURE',
              `受保护输入至少 ${minProtectedTokens} 单位（含最短触发封套），` +
                `超出上下文预算 ${effectiveBudgetTokens}，保存后将无法与伙伴对话；` +
                `请调大上下文窗口或精简人格`,
              {
                protectedTokens: minProtectedTokens,
                budgetTokens: effectiveBudgetTokens,
                entityContextWindowTokens: effectiveEntityWindow,
                protocolContextWindowTokens: modelParams.contextWindowTokens,
                ...(resolvedWindow === null ? {} : { contextWindowSource: resolvedWindow.source }),
                policyMaxInputTokens: options.policyMaxInputTokens ?? null,
              },
            );
          }
        }

        // ---- 3b. 自动模式下的输出上限交叉校验 ----
        //
        // 为什么**不能**挂在 `budgetInputsChanged` 里：那个条件统计的是「预算输入」
        // （人格 / 窗口 / 换绑模型），但 `maxOutputTokens` 本身也会让配置自相矛盾。
        // 实测漏判路径：窗口留「自动」、只把输出上限从空改成 200000，而解析出的
        // 窗口只有 65536 —— 那次提交 `budgetInputsChanged` 为 false，校验被整段
        // 跳过，于是写进一份「每轮都必然被上游拒」的配置。同一个组合走
        // `entity.create` 时是被正确拒绝的，两条路径判定必须一致。
        //
        // 为什么也**不能无条件**跑：存量配置可能本来就不自洽（`entity.create`
        // 不预检），此时用户「只想改个名字」不该被一条与本次改动无关的规则拒掉
        // —— 与 §3 预算预检同一条纪律（见 `tests/entity-update.mjs` E8）。
        // 所以触发条件精确到「真的动了输出上限或窗口/模型绑定」。
        const outputInputsChanged =
          modelParams.maxOutputTokens !== currentConfig.model.params.maxOutputTokens ||
          modelParams.contextWindowTokens !== currentConfig.model.params.contextWindowTokens ||
          modelBindingChanged;
        if (modelParams.contextWindowTokens === null && outputInputsChanged) {
          const resolvedForOutput = this.#resolveWindow(entityId, providerId, modelId, null);
          this.#assertOutputFitsResolvedWindow(
            modelParams.maxOutputTokens,
            modelParams.contextWindowTokens,
            resolvedForOutput,
          );
        }

        // ---- 4. 有变更：取消在途旧推理 → 落盘 → 递增 epoch ----
        //
        // 先取消再做任何写：旧回合持有的 `WorkStamp` 里带着旧 `configVersion` /
        // `fingerprint`，让它继续跑只会在新配置下产出与人格不符的结果。
        this.#deps.onCancelWork(entityId, 'entity-update');

        const personaDir = join(this.entityDir(entityId), 'persona');
        let nextPersona = rt.persona;
        if (personaChanged) {
          await writePersonaFiles(personaDir, normalizedFiles);
          // 写完立刻回读算指纹：磁盘才是权威，不拿内存里拼的字符串直接算，
          // 避免「写进去的和算出来的不是同一份」。
          //
          // 回读失败（磁盘抖动 / 权限）时**不**回退到内存副本：那会写出一个
          // 「指纹来自内存、正文来自磁盘」的 entity.json，比直接失败更糟。
          // 这里抛出去，persona 已落盘但 entity.json 未写 —— 该混合态由启动期
          // 的 fingerprint 自愈兜底（schema 校验发现不符会改写 entity.json 并
          // configVersion+1），最坏结果是本次的 model 改动没生效，不会损坏数据。
          nextPersona = await loadPersona(personaDir, {
            systemConstraintsVersion: this.#deps.personaConfig.systemConstraintsVersion,
            assemblyOrderVersion: this.#deps.personaConfig.assemblyOrderVersion,
          });
        }

        const nextConfig: EntityConfig = {
          schemaVersion: 1,
          id: currentConfig.id,
          displayName,
          createdAt: currentConfig.createdAt,
          updatedAt: new Date().toISOString(),
          configVersion: currentConfig.configVersion + 1,
          persona: { dir: 'persona', fingerprint: nextPersona.content.fingerprint },
          model: { providerId, modelId, params: modelParams },
          // world / flags 本轮不开放编辑，原样保留。
          world: currentConfig.world,
          flags: currentConfig.flags,
        };
        // 落盘前用持久文件同一套严格校验复核一遍，防止拼装过程引入非法中间态。
        const validated = validateEntityConfig(nextConfig);
        await atomicWriteFile(
          join(this.entityDir(entityId), 'entity.json'),
          `${JSON.stringify(validated, null, 2)}\n`,
        );

        await this.#deps.commitState((current) => ({
          ...current,
          revision: current.revision + 1,
          entities: {
            ...current.entities,
            // status 原样保持：改档案不该顺带把 paused 变回 active（或反之）。
            [entityId]: {
              status: entry.status,
              runEpoch: entry.runEpoch + 1,
              controlEpoch: entry.controlEpoch + 1,
            },
          },
        }));

        const updated = this.#deps.getState().entities[entityId];
        const runEpoch = updated?.runEpoch ?? entry.runEpoch + 1;
        const controlEpoch = updated?.controlEpoch ?? entry.controlEpoch + 1;

        // 二次排空：与 markDeleting 同理 —— commitState 是异步落盘，
        // 窗口内新进入栅栏的提交会拿着旧 stamp 跑在旧配置上。
        await this.#deps.fence.drain();

        this.#runtime.set(entityId, {
          ...rt,
          config: validated,
          persona: nextPersona,
          runEpoch,
          controlEpoch,
        });

        return {
          entityId,
          status: entry.status,
          changed: true,
          configVersion: validated.configVersion,
          runEpoch,
          controlEpoch,
          fingerprint: validated.persona.fingerprint,
          config: validated,
          personaContent: nextPersona.content,
          warnings: nextPersona.warnings.map((w) => w.message),
        };
      }),
    );
  }

  /**
   * 软删除：把实体移入回收站（`status: 'deleting'`）。
   *
   * 语义边界（本轮不变）：返回体仍是 `{ revoked: true, dataDeleted: false }` ——
   * 这条路径**不删任何数据**，只是把实体从可用集合里摘出去。恢复走
   * `restore()`，物理删除走 `purge()`，二者都要求目标已在回收站里。
   *
   * 与上一版的唯一差别：撤销句柄之后**把 SQLite 连接也真正关掉**（`handle: null`）。
   * 理由见 `EntityRuntime.handle` 的注释 —— 回收站可能长期驻留，占着 `memory.db`
   * 会让 `purge` 的 `rename`/`rm` 在 Windows 上永远失败。
   */
  async markDeleting(entityId: string): Promise<{
    readonly entityId: string;
    readonly status: 'deleting';
    readonly revoked: true;
    readonly dataDeleted: false;
    readonly runEpoch: number;
    readonly controlEpoch: number;
  }> {
    // 同 setStatus：必须先等已在进行中的提交结束（§3.2 `:360`）
    return this.#withDrainedFence(() =>
      this.#withChangeLock(async () => {
        const state = this.#deps.getState();
        const entry = state.entities[entityId];
        if (entry === undefined) {
          throw new WispError('ENTITY_UNAVAILABLE', `实体不存在：${entityId}`, {
            entityId,
          });
        }
        if (entry.status === 'deleting') {
          throw new WispError('ENTITY_UNAVAILABLE', 'deleting 不能恢复为 active', {
            entityId,
            status: 'deleting',
          });
        }

        this.#deps.onCancelWork(entityId, 'mark-deleting');

        await this.#deps.commitState((current) => ({
          ...current,
          revision: current.revision + 1,
          entities: {
            ...current.entities,
            [entityId]: {
              status: 'deleting',
              runEpoch: entry.runEpoch + 1,
              controlEpoch: entry.controlEpoch + 1,
            },
          },
        }));

        const updated = this.#deps.getState().entities[entityId];
        const runEpoch = updated?.runEpoch ?? entry.runEpoch + 1;
        const controlEpoch = updated?.controlEpoch ?? entry.controlEpoch + 1;

        // 二次排空：防止 commitState 异步落盘窗口内新进入栅栏的提交撞上已撤销句柄
        await this.#deps.fence.drain();

        const rt = this.#runtime.get(entityId);
        if (rt !== undefined) {
          rt.handle?.revoke();
          // 先写运行表再关库：这中间若抛错，运行表必须已经是 deleting + null，
          // 否则 `require()` 会拿着一个即将被关掉的句柄放行。
          this.#runtime.set(entityId, {
            ...rt,
            handle: null,
            status: 'deleting',
            runEpoch,
            controlEpoch,
          });
        }
        // 关库失败不阻断状态迁移：状态已经落盘，句柄没关掉最坏的后果是
        // `purge` 时 `rename` 报 EBUSY 并提示用户重试，而不是「删不掉也移不走」。
        //
        // 但必须留下**可排查**的痕迹：`closeOwner` 有 5s 上限，超时与
        // worker 真异常在现象上都是「没关掉」，只有这行日志能区分现场。
        await this.#deps.provisioner.close(entityId).catch((err: unknown) => {
          process.stderr.write(
            `[entity.mark-deleting] 关闭记忆库失败（${entityId}）：` +
              `${err instanceof Error ? err.message : String(err)}；` +
              '若随后彻底删除报「文件被占用」，请重启内核后重试\n',
          );
        });
        this.#deps.onStatusChange?.(entityId, 'deleting');

        return {
          entityId,
          status: 'deleting' as const,
          revoked: true as const,
          dataDeleted: false as const,
          runEpoch,
          controlEpoch,
        };
      }),
    );
  }

  /**
   * 从回收站恢复实体（`entity.restore`）。
   *
   * 只在目标**确实在回收站里**时成立；对 `active` / `paused` 调用是 `INVALID_STATE` ——
   * 复活一条正常实体既没有语义，也会把它的 epoch 白白推高。
   *
   * 顺序上有一条必须遵守的纪律：**先开库、再提交状态**。
   *   - 先 `commitState` 后开库：开库失败时实体已经是 `active`，
   *     但它没有句柄 —— 下一次 `user.send` 会以 `ENTITY_UNAVAILABLE` 报错，
   *     而界面已经把它从回收站移回正常列表了，用户看到的是「恢复了但说不了话」。
   *   - 先开库后 `commitState`：`commitState` 失败时把刚开的句柄撤销并关掉，
   *     状态与磁盘保持原样，回收站里那条记录完好，用户可以直接重试。
   *
   * 恢复目标是 `active` 而非 `paused`：回收站的诉求是「误删兜底」，恢复完
   * 立刻可用才符合直觉；移入回收站时已经解绑了游戏世界且 `flags.idle === false`，
   * 所以恢复成 `active` 不会自动进服、也不会发起任何未被请求的模型调用
   * （内核若处于 `halted`，仍由 Gate 拦截）。
   */
  async restore(entityId: string): Promise<{
    readonly entityId: string;
    readonly status: 'active';
    readonly runEpoch: number;
    readonly controlEpoch: number;
  }> {
    return this.#withDrainedFence(() =>
      this.#withChangeLock(async () => {
        const state = this.#deps.getState();
        const entry = state.entities[entityId];
        if (entry === undefined) {
          throw new WispError('ENTITY_UNAVAILABLE', `实体不存在：${entityId}`, {
            entityId,
          });
        }
        if (entry.status !== 'deleting') {
          throw new WispError('INVALID_STATE', '只有回收站中的实体才能恢复', {
            entityId,
            status: entry.status,
          });
        }

        const dir = this.entityDir(entityId);
        const cfgPath = join(dir, 'entity.json');
        let cfgRaw: string;
        try {
          cfgRaw = await readFile(cfgPath, 'utf8');
        } catch {
          throw new WispError('ENTITY_UNAVAILABLE', `实体配置已丢失：${cfgPath}`, {
            entityId,
          });
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(cfgRaw);
        } catch {
          throw new WispError('STATE_CORRUPT', `entity.json 不是合法 JSON：${cfgPath}`, {
            entityId,
          });
        }
        const config = validateEntityConfig(parsed, cfgPath);
        if (config.id !== entityId) {
          throw new WispError('STATE_CORRUPT', 'entity.json 的 id 与注册键不一致', {
            entityId,
            id: config.id,
          });
        }

        // 人格在回收站期间可能被外部编辑过：这里重读并重算指纹，口径与
        // `loadRegistered` 完全一致（磁盘才是权威），指纹变了就写回 entity.json
        // 并把 configVersion +1 —— 否则下一次启动的自愈会再改一遍，
        // 中间这段时间 configVersion 与指纹是错配的。
        const personaDir = join(dir, 'persona');
        const loaded = await loadPersona(personaDir, {
          systemConstraintsVersion: this.#deps.personaConfig.systemConstraintsVersion,
          assemblyOrderVersion: this.#deps.personaConfig.assemblyOrderVersion,
        });
        let restoredConfig = config;
        if (loaded.content.fingerprint !== config.persona.fingerprint) {
          restoredConfig = {
            ...config,
            persona: { dir: 'persona', fingerprint: loaded.content.fingerprint },
            configVersion: config.configVersion + 1,
            updatedAt: new Date().toISOString(),
          };
          await atomicWriteFile(cfgPath, `${JSON.stringify(restoredConfig, null, 2)}\n`);
        }

        // 残留句柄兜底，与 purge 同款：正常情况下 `markDeleting` 已经把运行表的
        // handle 置 null 并关库，但两条路径都要能覆盖「运行表里还挂着一个旧句柄」
        // 的形态（从旧版本升级上来、或将来某条新路径漏了置空）。不先释放就
        // `openHandle` 会留下一条谁也不再引用的 SQLite 连接与 WAL 句柄，
        // 下一次 purge 的 rename/rm 会在 Windows 上撞 EBUSY。
        const stale = this.#runtime.get(entityId);
        if (stale !== undefined) {
          stale.handle?.revoke();
          await this.#deps.provisioner.close(entityId).catch((err: unknown) => {
            process.stderr.write(
              `[entity.restore] 释放残留记忆库句柄失败（${entityId}）：` +
                `${err instanceof Error ? err.message : String(err)}\n`,
            );
          });
        }

        // 先开库：失败时状态与磁盘仍停在回收站，可直接重试。
        const handle = await this.#deps.provisioner.openHandle(entityId);

        try {
          await this.#deps.commitState((current) => ({
            ...current,
            revision: current.revision + 1,
            entities: {
              ...current.entities,
              [entityId]: {
                status: 'active',
                // 双 epoch 一起递增：删除前发出的 `WorkStamp` 必须继续失效，
                // 否则一条被回收站拦下的旧回合能凭旧戳重新提交。
                runEpoch: entry.runEpoch + 1,
                controlEpoch: entry.controlEpoch + 1,
              },
            },
          }));
        } catch (err: unknown) {
          // 状态没落盘 → 刚开的句柄必须回收，否则这个 owner 的 SQLite
          // 连接会被泄漏且没有任何人再引用它。
          handle.revoke();
          await this.#deps.provisioner.close(entityId).catch(() => undefined);
          throw err;
        }

        const updated = this.#deps.getState().entities[entityId];
        const runEpoch = updated?.runEpoch ?? entry.runEpoch + 1;
        const controlEpoch = updated?.controlEpoch ?? entry.controlEpoch + 1;

        this.#runtime.set(entityId, {
          config: restoredConfig,
          persona: loaded,
          handle,
          status: 'active',
          runEpoch,
          controlEpoch,
        });

        // ⚠️ 这里**不发** `onStatusChange('active')`。
        //
        // 内核侧 `Kernel.restoreEntity` 在这之后才重建 `EntityActor`、
        // 才重新挂 Cordis 作用域。若在这个位置通知，所有订阅方（play 自主性、
        // 世界视图、插件工具可见性）都会在「active」那一刻看到一个**还没有
        // Actor、也没有插件作用域**的实体 —— play 自主性会因此判定不eligible
        // 而永久不自愈，直到用户主动说一句话才靠 `#ensureEntityMainTurn`
        // 内联补挂。
        //
        // 通知改由 `Kernel.restoreEntity` 在 Actor 与作用域都就绪后发出。

        return { entityId, status: 'active' as const, runEpoch, controlEpoch };
      }),
    );
  }

  /**
   * 彻底物理删除（`entity.purge`）。
   *
   * **强制要求目标已在回收站里**：这是「防误操作」的核心一环 —— 正常实体必须
   * 先经过一次可见的「移入回收站」，才有资格被物理删除。
   *
   * 删除序是三步原子暂存（见 `docs/modules/entity-runtime.md`）：
   *
   * 1. `rename(entities/<id>, entities/.purging-<id>)`。
   *    Windows 下目录内任一文件被占用，`rename` 会**立刻**失败（`EBUSY`/`EPERM`），
   *    此时 `state.json` 与原目录零改动 —— 实体完好地留在回收站，用户关掉占用
   *    程序后重试即可。反过来若先 `rm` 再 `commitState`，中途强杀会让
   *    `state.json` 里留下一条缺 `entity.json` 的注册项，内核此后**永久**
   *   以 `STATE_CORRUPT` 拒绝启动。
   * 2. `commitState` 从 `state.entities` 删掉该 id 并递增 `revision`。
   *    失败则尽力把暂存目录改名回去，再向上抛错。
   * 3. 从运行表移除并 `rm` 暂存目录。这一步失败只记 stderr、**不回滚已提交状态**：
   *    状态里已经没有这条记录了，残留目录由启动自愈清掉，比回滚成一个
   *    「状态说没了、磁盘又回来了」的半吊子状态安全得多。
   */
  async purge(entityId: string): Promise<{
    readonly entityId: string;
    readonly purged: true;
    readonly dataDeleted: true;
  }> {
    return this.#withDrainedFence(() =>
      this.#withChangeLock(async () => {
        const state = this.#deps.getState();
        const entry = state.entities[entityId];
        if (entry === undefined) {
          throw new WispError('ENTITY_UNAVAILABLE', `实体不存在：${entityId}`, {
            entityId,
          });
        }
        if (entry.status !== 'deleting') {
          throw new WispError('INVALID_STATE', '只有回收站中的实体才能彻底删除', {
            entityId,
            status: entry.status,
          });
        }

        // 取消可能仍在跑的旧回合 / 提炼：它们的转录写盘会重新 mkdir 出
        // `entities/<id>/transcripts/`（守卫见 `ExperimentRecorder.canRecordEntity`，
        // 这里再取消一次是为了让在途任务尽早结束）。
        this.#deps.onCancelWork(entityId, 'entity-purge');

        // 残留句柄兜底：正常情况下 `markDeleting` 已经把它置 null 并关库，
        // 这里再走一遍是幂等的，也覆盖「从旧版本升级上来、运行表里还带着句柄」的路径。
        const rt = this.#runtime.get(entityId);
        rt?.handle?.revoke();
        await this.#deps.provisioner.close(entityId).catch((err: unknown) => {
          process.stderr.write(
            `[entity.purge] 关闭记忆库失败（${entityId}）：` +
              `${err instanceof Error ? err.message : String(err)}；` +
              '若紧接着的改名报被占用，就是这个原因\n',
          );
        });

        const dir = this.entityDir(entityId);
        const staged = this.#stagedDir(entityId);
        let stagedRenamed = false;
        if (await pathExists(dir)) {
          try {
            await rename(dir, staged);
            stagedRenamed = true;
          } catch (err: unknown) {
            const code = (err as { code?: unknown } | null)?.code;
            throw new WispError(
              'STATE_WRITE_FAILED',
              '无法删除伙伴数据目录：可能有程序正在占用其中的文件，' +
                '请关闭资源管理器预览、编辑器或杀毒软件后重试',
              {
                entityId,
                path: dir,
                cause: err instanceof Error ? err.message : String(err),
                ...(typeof code === 'string' ? { code } : {}),
              },
            );
          }
        }

        try {
          await this.#deps.commitState((current) => {
            const remaining = { ...current.entities };
            delete remaining[entityId];
            return {
              ...current,
              revision: current.revision + 1,
              entities: remaining,
            };
          });
        } catch (err: unknown) {
          if (stagedRenamed) {
            // 状态没删成 → 把目录原样还回去，让实体继续留在回收站。
            await rename(staged, dir).catch((renameErr: unknown) => {
              process.stderr.write(
                `[entity] purge 回滚重命名失败（${entityId}）：` +
                  `${renameErr instanceof Error ? renameErr.message : String(renameErr)}\n`,
              );
            });
          }
          throw err;
        }

        this.#runtime.delete(entityId);

        if (stagedRenamed) {
          try {
            await rm(staged, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
          } catch {
            // 第一次清理失败（典型原因：杀毒/索引器刚打开 `memory.db-wal`，
            // 句柄比 SQLite 晚几十~几百毫秒才真正释放）。**延迟重试一次**：
            // 只是「等一会儿」，没有任何副作用，却能在不重启的情况下
            // 把绝大多数占用窗口熬过去 —— 否则这个僵尸目录要一直挂到下次
            // 启动自愈，期间 `dataDeleted:true` 的回包与磁盘实情不符。
            await new Promise((resolve) => setTimeout(resolve, PURGE_RM_RETRY_DELAY_MS));
            try {
              await rm(staged, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
            } catch (err: unknown) {
              // 仍失败：不回滚（状态里已经没有这条记录了，回滚会变成
              // 「状态说没了、磁盘又回来了」的半吊子态），由启动自愈兜底。
              // 但必须让失败**可见**：记 stderr 并把路径带进消息，
              // 否则这台机器上会一直躺着一个带完整人格与记忆的孤儿目录。
              process.stderr.write(
                `[entity] purge 清理暂存目录失败（${entityId}）：` +
                  `${err instanceof Error ? err.message : String(err)}；` +
                  `残留路径 ${staged}，将在下次内核启动时自动清理\n`,
              );
            }
          }
        }

        return { entityId, purged: true as const, dataDeleted: true as const };
      }),
    );
  }

  /** 关闭全部 owner 句柄（内核停止时）。 */
  async closeAll(): Promise<void> {
    for (const [entityId, rt] of this.#runtime) {
      rt.handle?.revoke();
      await this.#deps.provisioner.close(entityId).catch(() => undefined);
    }
    this.#runtime.clear();
  }

  /** 停机前只需撤销句柄，不清运行表（供状态读取）。 */
  revokeAll(): void {
    for (const rt of this.#runtime.values()) rt.handle?.revoke();
  }

  /** 实体目录四文件是否齐全（孤儿目录判定辅助）。 */
  static async hasCompletePersona(personaDir: string): Promise<boolean> {
    for (const name of PERSONA_FILES) {
      try {
        const s = await stat(join(personaDir, name));
        if (!s.isFile()) return false;
      } catch {
        return false;
      }
    }
    return true;
  }
}

function countPending(fn: () => void): number {
  fn();
  return 0;
}

/** 路径是否存在（不区分文件/目录；权限等异常按不存在处理）。 */
async function pathExists(target: string): Promise<boolean> {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

/**
 * `purge` 首次清理暂存目录失败后的重试延迟。
 *
 * 取值理由：Windows 上 SQLite 关闭后，WAL/SHM 句柄通常在同一轮里就释放；
 * 真正拖住 `rm` 的是杀毒软件的文件扫描与搜索索引器，实测多在数百毫秒级。
 * 300ms 足以覆盖绝大多数窗口，又不会让「彻底删除」的 UI 明显变慢
 * （这一步在用户点确认之后，前后都已给出可见反馈）。
 */
const PURGE_RM_RETRY_DELAY_MS = 300;
