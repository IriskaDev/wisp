/**
 * ProviderService —— 提供商/密钥的管理门面（design.md §4 / §7）。
 *
 * 纪律：
 *   - 所有配置与密钥变更共享**一个管理互斥锁**；网络请求只在快照上做，不持锁。
 *   - 公开 DTO 一律逐字段重建：没有 secretRef / value / apiKey / token。
 *   - 密钥掩码只走 `maskSecret`，不返长度、不返完整前缀。
 *   - 带新 Key 的提交：先写受限 secrets（新引用）→ 再写 providers 切引用
 *     （逻辑提交点）→ 发布内存 → 安全 GC 旧引用。
 *   - 删除：被实体引用则 PROVIDER_IN_USE 拒绝；引用清空才删密钥。
 */

import { randomUUID } from 'node:crypto';

import { WispError } from '../kernel/errors.js';
import type { EntityStatus } from '../kernel/state.js';
import {
  EMPTY_PROVIDERS_DOCUMENT,
  PROVIDER_PROTOCOLS,
  PROTOCOL_ID_RE,
  isBuiltinProviderProtocol,
  type CachedModel,
  type PresetBinding,
  type ProviderProtocol,
  type ProviderRecord,
  type ProvidersDocument,
  maskSecret,
  normalizeNameForCompare,
  validateBaseUrl,
  validateDisplayName,
  parsePresetBinding,
  validateModelsPath,
  validateSecretValue,
} from './schema.js';
import { findPresetVariant, migratePresetBinding } from './presets.js';
import { ProviderStore } from './store.js';
import {
  deriveModelsUrl,
  fetchModels as probeModels,
  type FetchLike,
  type ProbeTarget,
} from './probe.js';
import { SecretStore, newSecretRef, type SecretsDocument } from '../secrets/store.js';
import type { SecretPermissionAdapter } from '../secrets/permissions.js';

export const MODELS_FRESH_MS = 24 * 60 * 60 * 1000;
export const REFERENCED_BY_LIMIT = 50;
const MAX_CONCURRENT_PROBES = 4;

// ---------------------------------------------------------------------------
// 对外 DTO（§4.1）
// ---------------------------------------------------------------------------

export interface SecretView {
  readonly configured: boolean;
  readonly mask: string | null;
  readonly storage: 'plain-restricted';
  readonly issue: null | 'missing-reference';
}

export interface ModelView {
  readonly id: string;
  readonly displayName?: string;
  readonly contextWindowTokens?: number;
  readonly maxOutputTokens?: number;
}

function toModelView(model: CachedModel): ModelView {
  return {
    id: model.id,
    ...(model.displayName === undefined ? {} : { displayName: model.displayName }),
    ...(model.contextWindowTokens === undefined
      ? {}
      : { contextWindowTokens: model.contextWindowTokens }),
    ...(model.maxOutputTokens === undefined ? {} : { maxOutputTokens: model.maxOutputTokens }),
  };
}

export interface ProviderSummary {
  readonly id: string;
  readonly version: number;
  readonly displayName: string;
  readonly protocol: ProviderProtocol;
  readonly baseUrl: string;
  readonly modelsPath: string | null;
  readonly preset: PresetBinding | null;
  readonly secret: SecretView;
  readonly cachedModelCount: number;
  readonly modelsFetchedAtMs: number | null;
  readonly modelsFreshness: 'empty' | 'fresh' | 'stale';
  readonly lastModelsError: null | { code: string; atMs: number; httpStatus?: number };
  readonly referencedByCount: number;
  /**
   * `configured` = 存在 `providers.json` 里的记录；`plugin` = 由插件自托管
   * Provider 追加的只读视图。桌面端据此决定是否显示编辑/删除。
   */
  readonly source: 'configured' | 'plugin';
  /** 该服务商归属的插件 id（配置型为 `null`）。 */
  readonly pluginId: string | null;
  readonly editable: boolean;
  readonly deletable: boolean;
  /** 协议此刻是否可用（插件被禁用/卸载后为 `false`，用于界面告警）。 */
  readonly protocolAvailable: boolean;
  /** 插件 Provider 的登录态（配置型为 `null`）。 */
  readonly auth: ProviderAuthView | null;
}

/** 插件自管理 Provider 的登录态投影（配置型恒为 `null`）。 */
export interface ProviderAuthView {
  readonly state:
    | 'not-applicable'
    | 'unauthenticated'
    | 'pending'
    | 'authenticated'
    | 'expired'
    | 'error';
  readonly accountLabel: string | null;
  readonly message: string | null;
  readonly expiresAtMs: number | null;
  readonly authUrl: string | null;
}

export interface ProviderView extends ProviderSummary {
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly modelsCache: null | { readonly fetchedAtMs: number; readonly models: ModelView[] };
  readonly referencedBy: Array<{ entityId: string; displayName: string; status: string }>;
  readonly cleanupPending: boolean;
}

export interface ProviderMutation {
  readonly provider: ProviderView;
  readonly changed: boolean;
  readonly cleanupPending: boolean;
}

export interface SecretWrite {
  readonly value: string;
  readonly acknowledgePlaintext: true;
}

export interface EntityReference {
  readonly entityId: string;
  readonly displayName: string;
  readonly status: EntityStatus;
}

export interface ProviderServiceDeps {
  readonly dataDir: string;
  readonly adapter: SecretPermissionAdapter;
  readonly now?: () => number;
  readonly fetchImpl?: FetchLike;
  readonly probeDeadlineMs?: number;
  readonly probeMaxBytes?: number;
  /** 内核内部：已注册实体（删除校验与详情展示）。 */
  readonly listEntityReferences: () => readonly EntityReference[];
  /** 内核内部：某个实体的 providerId。 */
  readonly entityProviderId: (entityId: string) => string | undefined;
  /** 内核内部：是否允许发起网络探测（halted/stopping 时拒绝）。 */
  readonly assertNetworkAllowed: () => void;
  /** 内核内部：额外被引用的插件密钥引用（避免提供商 GC 误删插件密钥）。 */
  readonly extraReferencedSecrets?: () => Iterable<string>;
  /**
   * 内核内部：协议此刻是否可用（内置 + 已注册的插件协议）。
   *
   * 只用于**写严**（create/update 时拒绝未实现的协议）与投影标记
   * `protocolAvailable`；读取持久文件时**绝不**调用它 —— 插件被禁用时
   * 历史配置必须照常加载，否则整个内核会因 `STATE_CORRUPT` 起不来。
   */
  readonly isProtocolAvailable?: (protocol: string) => boolean;
  /** 内核内部：协议元数据（`authMode: 'none'` 时不再强制密钥）。 */
  readonly protocolAuthMode?: (protocol: string) => 'api-key' | 'none';
  /**
   * 内核内部：某个 id 是否由插件注册（因此不在 `providers.json` 里）。
   *
   * 实体绑定走的是 `assertProviderExists`，而插件 Provider 从不写进
   * `providers.json` —— 没有这个钩子，一个完全合法的插件 providerId 会被判
   * `PROVIDER_NOT_FOUND`，「配置一次全局可用」就不成立。
   */
  readonly hasPluginProvider?: (providerId: string) => boolean;
  /**
   * 内核内部：该 id 是否**曾**由插件提供（含当前已停用的插件）。
   *
   * 与 `hasPluginProvider` 的区别就是这个：一个回答「现在能用吗」，
   * 一个回答「它是插件提供的服务商吗」。`assertProviderExists` 需要后者才能
   * 把「插件没启用」与「服务商不存在」分成两个错误码。
   */
  readonly wasPluginProvider?: (providerId: string) => boolean;
  /**
   * 内核内部：`(familyId, variantId)` 是否是某个**活跃**插件协议声明的预设。
   *
   * 必须与 `provider.presets.list` 的合并来源同源：读通道放行了、写通道不认，
   * 就会复现「能选不能存」。只读通道（`#view` 的名字拼装）不用它，那里宁可
   * 少显示一个别名也不要为插件元数据付出失败风险。
   */
  readonly lookupPluginPreset?: (familyId: string, variantId: string) => boolean;
}

class Mutex {
  #tail: Promise<void> = Promise.resolve();

  async run<T>(body: () => Promise<T>): Promise<T> {
    const previous = this.#tail;
    let release: () => void = () => undefined;
    this.#tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await body();
    } finally {
      release();
    }
  }
}

export class ProviderService {
  readonly #deps: ProviderServiceDeps;
  readonly #store: ProviderStore;
  readonly #secrets: SecretStore;
  readonly #lock = new Mutex();
  readonly #now: () => number;
  /** 在途 probe 的取消器（halt / stop 时立即 abort，不等 10s 网络锁）。 */
  /** 在途 probe 的取消器，按 providerId 索引（便于连接配置变化时定向 abort）。 */
  readonly #inFlightProbes = new Map<string, AbortController>();
  #activeProbes = 0;
  #cleanupPending = false;
  #disposed = false;

  constructor(deps: ProviderServiceDeps) {
    this.#deps = deps;
    this.#now = deps.now ?? (() => Date.now());
    this.#store = new ProviderStore({ dataDir: deps.dataDir, adapter: deps.adapter });
    this.#secrets = new SecretStore({
      dataDir: deps.dataDir,
      adapter: deps.adapter,
      now: this.#now,
    });
  }

  get store(): ProviderStore {
    return this.#store;
  }

  get secrets(): SecretStore {
    return this.#secrets;
  }

  /** 锁后配置阶段调用（§2.4 第 1 条）。 */
  async load(): Promise<void> {
    await this.#store.load();
    // initialize = load + 立即固定 kernel 目录身份基线：必须在任何写之前完成，
    // 否则攻击者可以先换目录、让首次写把攻击者目录当作基线。
    await this.#secrets.initialize();
  }

  async close(): Promise<void> {
    this.#disposed = true;
    this.cancelInFlightProbes();
    this.#secrets.close();
  }

  /** 立即中止所有在途探测（halt / stop 都调用；不持 ProviderLock 等待网络）。 */
  cancelInFlightProbes(): void {
    for (const controller of this.#inFlightProbes.values()) {
      try {
        controller.abort();
      } catch {
        /* 已中止 */
      }
    }
    this.#inFlightProbes.clear();
  }

  /**
   * 中止某个提供商在途的探测（§5.2 第 358 行：连接配置变化时终止请求）。
   *
   * 定时/急停/停止三条路径已经走 abort；这一条补的是「用户正在改基址或密钥，
   * 而旧端点的请求还没回来」——不能等它返回再用 connectionRevision 丢弃，
   * 那会把 Key 继续发给旧端点。
   */
  cancelProbeFor(providerId: string, reason: string): void {
    const controller = this.#inFlightProbes.get(providerId);
    if (controller === undefined) return;
    this.#inFlightProbes.delete(providerId);
    this.#activeProbes = Math.max(0, this.#activeProbes - 1);
    try {
      controller.abort(reason);
    } catch {
      /* 已中止 */
    }
  }

  /**
   * 占用一个 probe 名额并返回一个"释放"回调。
   *
   * 每提供商最多一个、全局最多四个（§5.3）：超过就给明确的 busy 错误，
   * 不无界排队，也不让保存 Key 这类管理写等待网络。
   */
  #acquireProbeSlot(providerId: string): {
    controller: AbortController;
    release: () => void;
  } {
    if (this.#inFlightProbes.has(providerId)) {
      throw new WispError('PROVIDER_PROBE_BUSY', '该提供商已有正在进行的模型探测', {
        providerId,
        retryable: true,
        canManuallySpecifyModel: true,
      });
    }
    if (this.#activeProbes >= MAX_CONCURRENT_PROBES) {
      throw new WispError('PROVIDER_PROBE_BUSY', '已有太多模型探测在进行，请稍后重试', {
        providerId,
        retryable: true,
        canManuallySpecifyModel: true,
      });
    }
    this.#activeProbes += 1;
    const controller = new AbortController();
    this.#inFlightProbes.set(providerId, controller);
    let released = false;
    return {
      controller,
      release: () => {
        if (released) return;
        released = true;
        this.#activeProbes -= 1;
        // 只删自己那一个：期间可能已被 cancelProbeFor 移除
        if (this.#inFlightProbes.get(providerId) === controller) {
          this.#inFlightProbes.delete(providerId);
        }
      },
    };
  }

  // -------------------------------------------------------------------------
  // 投影
  // -------------------------------------------------------------------------

  #referencesFor(providerId: string): readonly EntityReference[] {
    return this.#deps
      .listEntityReferences()
      .filter((ref) => this.#deps.entityProviderId(ref.entityId) === providerId);
  }

  #secretView(record: ProviderRecord): SecretView {
    if (record.secretRef === null) {
      return { configured: false, mask: null, storage: 'plain-restricted', issue: null };
    }
    const value = this.#secrets.resolve(record.secretRef);
    if (value === null) {
      // 配置引用不存在的 secret：保留配置，说明为什么不能发认证请求
      return { configured: false, mask: null, storage: 'plain-restricted', issue: 'missing-reference' };
    }
    return { configured: true, mask: maskSecret(value), storage: 'plain-restricted', issue: null };
  }

  #freshness(record: ProviderRecord): 'empty' | 'fresh' | 'stale' {
    const cache = record.modelsCache;
    if (cache === null) return 'empty';
    if (cache.forConnectionRevision !== record.connectionRevision) return 'stale';
    if (this.#now() - cache.fetchedAtMs > MODELS_FRESH_MS) return 'stale';
    return 'fresh';
  }

  #summary(record: ProviderRecord): ProviderSummary {
    const references = this.#referencesFor(record.id);
    const cache = record.modelsCache;
    return {
      id: record.id,
      version: record.version,
      displayName: record.displayName,
      protocol: record.protocol,
      baseUrl: record.baseUrl,
      modelsPath: record.modelsPath,
      preset: record.preset === null ? null : migratePresetBinding(record.preset.familyId, record.preset.variantId),
      secret: this.#secretView(record),
      cachedModelCount: cache === null ? 0 : cache.models.length,
      modelsFetchedAtMs: cache === null ? null : cache.fetchedAtMs,
      modelsFreshness: this.#freshness(record),
      lastModelsError:
        record.lastModelsError === null
          ? null
          : record.lastModelsError.httpStatus === undefined
            ? { code: record.lastModelsError.code, atMs: record.lastModelsError.atMs }
            : {
                code: record.lastModelsError.code,
                atMs: record.lastModelsError.atMs,
                httpStatus: record.lastModelsError.httpStatus,
              },
      referencedByCount: references.length,
      // 附加字段：既有字段形状保持不变，旧调用方按名读不受影响。
      source: 'configured',
      pluginId: null,
      editable: true,
      deletable: true,
      protocolAvailable: this.#deps.isProtocolAvailable?.(record.protocol) ?? true,
      auth: null,
    };
  }

  /** 协议是否可用（未注入判定钩子时沿用「内置且已注册」的保守默认）。 */
  isProtocolAvailable(protocol: string): boolean {
    return this.#deps.isProtocolAvailable?.(protocol) ?? isBuiltinProviderProtocol(protocol);
  }

  /** 协议是否声明了 `authMode: 'none'`（此时不强制配置密钥）。 */
  protocolNeedsApiKey(protocol: string): boolean {
    return (this.#deps.protocolAuthMode?.(protocol) ?? 'api-key') !== 'none';
  }

  #view(record: ProviderRecord): ProviderView {
    const references = this.#referencesFor(record.id);
    const cache = record.modelsCache;
    return {
      ...this.#summary(record),
      createdAtMs: record.createdAtMs,
      updatedAtMs: record.updatedAtMs,
      modelsCache:
        cache === null
          ? null
          : {
              fetchedAtMs: cache.fetchedAtMs,
              models: cache.models.map(toModelView),
            },
      referencedBy: references.slice(0, REFERENCED_BY_LIMIT).map((ref) => ({
        entityId: ref.entityId,
        displayName: ref.displayName,
        status: ref.status,
      })),
      cleanupPending: this.#cleanupPending,
    };
  }

  #mutation(record: ProviderRecord, changed: boolean): ProviderMutation {
    return {
      provider: this.#view(record),
      changed,
      cleanupPending: this.#cleanupPending,
    };
  }

  // -------------------------------------------------------------------------
  // 读
  // -------------------------------------------------------------------------

  list(query?: string): { revision: number; providers: ProviderSummary[] } {
    const all = this.#store.list();
    const filtered =
      query === undefined || query === ''
        ? all
        : all.filter((record) => this.#matchesQuery(record, query));
    return {
      revision: this.#store.document.revision,
      providers: filtered.map((record) => this.#summary(record)),
    };
  }

  #matchesQuery(record: ProviderRecord, rawQuery: string): boolean {
    const needle = rawQuery.trim().toLowerCase();
    if (needle === '') return true;
    const haystack: string[] = [record.displayName.toLowerCase(), record.baseUrl.toLowerCase()];
    try {
      haystack.push(new URL(record.baseUrl).hostname.toLowerCase());
    } catch {
      /* baseUrl 已校验过，理论不会失败 */
    }
    if (record.preset !== null) {
      const found = findPresetVariant(record.preset.familyId, record.preset.variantId);
      if (found !== null) {
        haystack.push(found.family.displayName.toLowerCase(), found.family.familyId.toLowerCase());
        haystack.push(found.variant.displayName.toLowerCase());
        for (const alias of found.family.aliases) haystack.push(alias.toLowerCase());
      }
    }
    return haystack.some((item) => item.includes(needle));
  }

  get(providerId: string): { provider: ProviderView } {
    const record = this.#requireRecord(providerId);
    return { provider: this.#view(record) };
  }

  /**
   * 断言提供商存在（design §8.1：创建实体前必须校验 providerId）。
   *
   * 走**同一把管理锁**：读目录与写目录不能交错，否则可能校验通过之后、
   * 实体落库之前，提供商正好被删掉（TOCTOU）。
   *
   * 不存在 → `PROVIDER_NOT_FOUND`（与 `provider.get` 一致，前端可按同一码分支）。
   * 已安装但当前未启用 → `PROVIDER_PLUGIN_INACTIVE`，让界面能说「去插件管理
   * 启用它」而不是笼统的「服务商不存在」。
   */
  async assertProviderExists(providerId: string): Promise<void> {
    // 插件 Provider 不落 `providers.json`，必须先问插件注册表；否则实体绑定
    // 一个合法插件 id 会得到 `PROVIDER_NOT_FOUND`。
    if (this.#deps.hasPluginProvider?.(providerId) === true) return;
    // 注册表只含**当前活跃**的插件 Provider。因此「不在注册表」有两种可能：
    // 从未存在，或插件被停用/卸载。后者必须给出可区分的诊断码 —— 契约里
    // 明确要求 `PROVIDER_PLUGIN_INACTIVE`，而用户能据此做的动作（去插件管理
    // 启用）与「服务商真的不存在」（去新建）完全不同。
    if (this.#deps.wasPluginProvider?.(providerId) === true) {
      throw new WispError(
        'PROVIDER_PLUGIN_INACTIVE',
        '该服务商由插件提供，但对应插件当前未启用',
        { providerId },
      );
    }
    await this.#lock.run(async () => {
      this.#requireRecord(providerId);
    });
  }

  /**
   * 只读查询：该 id 是否由插件提供。
   *
   * 供 `HttpGateway` 在**调度期**使用：实体已绑定、插件却被停用时，
   * `providers.json` 里查不到记录，网关需要这个判据把「插件未启用」与
   * 「服务商不存在」分成两个错误码。
   *
   * 单一来源：只读 `wasPluginProvider` 这一个钩子。**不要**再引入第二个可注入
   * 判据 —— 预检（`assertProviderExists`）与运行期（本方法）若各有来源，两者
   * 就可能给出不同的码，而用户看到的动作指引恰好来自那个码。
   */
  wasPluginProvided(providerId: string): boolean {
    return this.#deps.wasPluginProvider?.(providerId) === true;
  }

  #requireRecord(providerId: string): ProviderRecord {
    const record = this.#store.find(providerId);
    if (record === undefined) {
      throw new WispError('PROVIDER_NOT_FOUND', `提供商不存在：${providerId}`, { providerId });
    }
    return record;
  }

  // -------------------------------------------------------------------------
  // 写
  // -------------------------------------------------------------------------

  async create(input: {
    readonly displayName: unknown;
    readonly baseUrl: unknown;
    readonly protocol?: unknown;
    readonly modelsPath?: unknown;
    readonly preset?: unknown;
    readonly secret?: unknown;
  }): Promise<ProviderMutation> {
    return await this.#lock.run(async () => {
      const displayName = validateDisplayName(input.displayName);
      const baseUrl = validateBaseUrl(input.baseUrl);
      const protocol = this.#validateProtocol(input.protocol);
      const modelsPath = validateModelsPath(input.modelsPath ?? null);
      const preset = this.#validatePreset(input.preset ?? null);
      const secret = this.#parseSecretWrite(input.secret ?? null);

      this.#assertNameAvailable(displayName, null);

      const id = this.#newProviderId();
      const timestamp = this.#now();
      let secretRef: string | null = null;
      let cleanupPending = false;

      if (secret !== null) {
        // 1. 先受限写 secrets（新引用 + 仍被引用的旧项）
        const ref = newSecretRef();
        secretRef = ref;
        const nextSecrets = this.#buildSecretsWithNewEntry(ref, secret.value);
        await this.#secrets.writeDocument(nextSecrets);
      }

      const record: ProviderRecord = {
        id,
        version: 1,
        connectionRevision: 1,
        displayName,
        protocol,
        baseUrl,
        modelsPath,
        preset,
        secretRef,
        createdAtMs: timestamp,
        updatedAtMs: timestamp,
        modelsCache: null,
        lastModelsError: null,
      };

      const nextDoc: ProvidersDocument = {
        schemaVersion: 1,
        revision: this.#store.document.revision + 1,
        providers: [...this.#store.list(), record],
      };

      try {
        // 2. 原子写 providers（逻辑提交点）
        await this.#store.commit(nextDoc);
      } catch (err: unknown) {
        if (secretRef !== null) {
          // 提交点之前失败：新 Key 不激活，孤儿仅受限；尝试回收
          cleanupPending = !(await this.#gcAfterCommit());
          this.#cleanupPending = cleanupPending;
        }
        throw err;
      }

      if (cleanupPending) this.#cleanupPending = true;
      return this.#mutation(record, true);
    });
  }

  async update(input: {
    readonly providerId: unknown;
    readonly expectedVersion: unknown;
    readonly patch: unknown;
    readonly secret?: unknown;
  }): Promise<ProviderMutation> {
    return await this.#lock.run(async () => {
      const providerId = this.#requireProviderId(input.providerId);
      const current = this.#requireRecord(providerId);
      const expectedVersion = this.#requireVersion(input.expectedVersion);
      if (current.version !== expectedVersion) {
        throw versionConflict(providerId, current.version);
      }

      const patch = this.#parsePatch(input.patch);
      const secret = this.#parseSecretWrite(input.secret ?? null);

      const displayName =
        patch.displayName === undefined ? current.displayName : validateDisplayName(patch.displayName);
      const baseUrl = patch.baseUrl === undefined ? current.baseUrl : validateBaseUrl(patch.baseUrl);
      const modelsPath =
        patch.modelsPath === undefined ? current.modelsPath : validateModelsPath(patch.modelsPath);
      const preset = patch.preset === undefined ? current.preset : this.#validatePreset(patch.preset);
      // protocol 的「省略」与「显式传 null」必须区分开：
      // `#validateProtocol` 为兼容 create 路径把 null/undefined 都当默认值，
      // 但 update 里静默把 null 兜成 `openai-compatible` 会让用户以为协议改成功了，
      // 实际却悄悄换成了另一族。这里只放行两个已知值，其余（含 null）显式拒绝。
      const protocol =
        patch.protocol === undefined ? current.protocol : this.#requireProtocolPatch(patch.protocol);

      if (displayName !== current.displayName) {
        this.#assertNameAvailable(displayName, current.id);
      }

      const connectionChanged =
        baseUrl !== current.baseUrl ||
        modelsPath !== current.modelsPath ||
        protocol !== current.protocol ||
        secret !== null;

      if (connectionChanged) {
        // §5.2 第 358 行：连接配置变化时必须终止在途请求。
        // 否则旧端点可能继续收到这一轮的 Authorization，而我们只是在结果回来
        // 之后用 connectionRevision 把它丢掉 —— 那已经晚了。
        this.cancelProbeFor(current.id, 'connection-changed');
      }

      const contentChanged =
        displayName !== current.displayName ||
        connectionChanged ||
        JSON.stringify(preset) !== JSON.stringify(current.preset);

      if (!contentChanged) {
        return this.#mutation(current, false);
      }

      let secretRef = current.secretRef;
      let cleanupPending = this.#cleanupPending;

      if (secret !== null) {
        const ref = newSecretRef();
        const nextSecrets = this.#buildSecretsWithNewEntry(ref, secret.value);
        await this.#secrets.writeDocument(nextSecrets);
        secretRef = ref;
      }

      const nextRecord: ProviderRecord = {
        ...current,
        version: current.version + 1,
        connectionRevision: connectionChanged
          ? current.connectionRevision + 1
          : current.connectionRevision,
        displayName,
        baseUrl,
        modelsPath,
        protocol,
        preset,
        secretRef,
        updatedAtMs: this.#now(),
        // 连接变化让旧缓存失效；仅改名称不动缓存
        modelsCache: connectionChanged ? null : current.modelsCache,
      };

      const nextDoc: ProvidersDocument = {
        schemaVersion: 1,
        revision: this.#store.document.revision + 1,
        providers: this.#store.list().map((record) =>
          record.id === current.id ? nextRecord : record,
        ),
      };

      try {
        await this.#store.commit(nextDoc);
      } catch (err: unknown) {
        if (secret !== null) {
          cleanupPending = !(await this.#gcAfterCommit());
          this.#cleanupPending = cleanupPending;
        }
        throw err;
      }

      // 引用提交成功后才做安全 GC
      const gcOk = await this.#gcAfterCommit();
      this.#cleanupPending = !gcOk;
      return this.#mutation(nextRecord, true);
    });
  }

  async setSecret(input: {
    readonly providerId: unknown;
    readonly expectedVersion: unknown;
    readonly secret: unknown;
  }): Promise<ProviderMutation> {
    return await this.update({
      providerId: input.providerId,
      expectedVersion: input.expectedVersion,
      patch: {},
      secret: input.secret,
    });
  }

  async delete(input: {
    readonly providerId: unknown;
    readonly expectedVersion: unknown;
  }): Promise<{ providerId: string; deleted: true; revision: number; cleanupPending: boolean }> {
    return await this.#lock.run(async () => {
      const providerId = this.#requireProviderId(input.providerId);
      const current = this.#requireRecord(providerId);
      const expectedVersion = this.#requireVersion(input.expectedVersion);
      if (current.version !== expectedVersion) {
        throw versionConflict(providerId, current.version);
      }

      const references = this.#referencesFor(providerId);
      if (references.length > 0) {
        throw new WispError('PROVIDER_IN_USE', `提供商仍被 ${references.length} 个实体引用，不能删除`, {
          providerId,
          referencedByCount: references.length,
          referencedEntityIds: references.slice(0, REFERENCED_BY_LIMIT).map((ref) => ref.entityId),
        });
      }

      const nextDoc: ProvidersDocument = {
        schemaVersion: 1,
        revision: this.#store.document.revision + 1,
        providers: this.#store.list().filter((record) => record.id !== providerId),
      };
      await this.#store.commit(nextDoc);

      const gcOk = await this.#gcAfterCommit();
      this.#cleanupPending = !gcOk;
      return {
        providerId,
        deleted: true,
        revision: nextDoc.revision,
        cleanupPending: this.#cleanupPending,
      };
    });
  }

  // -------------------------------------------------------------------------
  // 网络（锁外执行）
  // -------------------------------------------------------------------------

  async fetchModels(providerId: string): Promise<{
    providerId: string;
    source: 'remote';
    models: ModelView[];
    fetchedAtMs: number;
    cachePersisted: boolean;
  }> {
    const snapshot = this.#snapshotForProbe(providerId);
    const slot = this.#acquireProbeSlot(providerId);
    let result;
    try {
      result = await probeModels(snapshot.target, snapshot.apiKey, {
        ...(this.#deps.fetchImpl === undefined ? {} : { fetchImpl: this.#deps.fetchImpl }),
        ...(this.#deps.probeDeadlineMs === undefined
          ? {}
          : { deadlineMs: this.#deps.probeDeadlineMs }),
        ...(this.#deps.probeMaxBytes === undefined ? {} : { maxBytes: this.#deps.probeMaxBytes }),
        knownSecrets: () => this.#secrets.snapshotValues(),
        now: this.#now,
        signal: slot.controller.signal,
      });
    } catch (err: unknown) {
      // 失败也要记账（§5.3 第 372 行）：只存本地错误码/时间/状态码，不存远端正文。
      // 记账失败本身不能覆盖原始错误。
      await this.#recordModelsError(providerId, err).catch(() => undefined);
      throw err;
    } finally {
      slot.release();
    }

    // 短锁复核并保存（连接版本必须仍然相同）
    const cachePersisted = await this.#lock.run(async () => {
      const current = this.#store.find(providerId);
      if (current === undefined) {
        throw new WispError('PROVIDER_CONFIG_CHANGED', '提供商已被删除，本次拉取结果未保存', {
          providerId,
          retryable: true,
          canManuallySpecifyModel: true,
        });
      }
      if (current.connectionRevision !== snapshot.connectionRevision) {
        throw new WispError('PROVIDER_CONFIG_CHANGED', '连接配置已变更，本次拉取结果未保存', {
          providerId,
          retryable: true,
          canManuallySpecifyModel: true,
        });
      }      const nextRecord: ProviderRecord = {
        ...current,
        modelsCache: {
          forConnectionRevision: current.connectionRevision,
          fetchedAtMs: result.fetchedAtMs,
          models: result.models,
        },
        lastModelsError: null,
      };
      const nextDoc: ProvidersDocument = {
        schemaVersion: 1,
        revision: this.#store.document.revision + 1,
        providers: this.#store.list().map((record) =>
          record.id === providerId ? nextRecord : record,
        ),
      };
      try {
        await this.#store.commit(nextDoc);
        return true;
      } catch {
        // GET 成功但缓存写入失败：不改写成"连接错误"
        return false;
      }
    });

    return {
      providerId,
      source: 'remote',
      models: result.models.map(toModelView),
      fetchedAtMs: result.fetchedAtMs,
      cachePersisted,
    };
  }

  async test(providerId: string): Promise<{
    providerId: string;
    ok: true;
    method: 'GET';
    httpStatus: 200;
    latencyMs: number;
    modelCount: number;
    scope: 'models-endpoint';
    credentials: 'sent-and-accepted-not-generation-verified';
  }> {
    const snapshot = this.#snapshotForProbe(providerId);
    const slot = this.#acquireProbeSlot(providerId);
    let result;
    try {
      result = await probeModels(snapshot.target, snapshot.apiKey, {
        ...(this.#deps.fetchImpl === undefined ? {} : { fetchImpl: this.#deps.fetchImpl }),
        ...(this.#deps.probeDeadlineMs === undefined
          ? {}
          : { deadlineMs: this.#deps.probeDeadlineMs }),
        ...(this.#deps.probeMaxBytes === undefined ? {} : { maxBytes: this.#deps.probeMaxBytes }),
        knownSecrets: () => this.#secrets.snapshotValues(),
        now: this.#now,
        signal: slot.controller.signal,
      });
    } finally {
      slot.release();
    }
    // 只返回状态/延迟/模型数，不更新缓存，不返回模型正文
    return {
      providerId,
      ok: true,
      method: 'GET',
      httpStatus: 200,
      latencyMs: result.latencyMs,
      modelCount: result.models.length,
      scope: 'models-endpoint',
      credentials: 'sent-and-accepted-not-generation-verified',
    };
  }

  #snapshotForProbe(providerId: string): {
    target: ProbeTarget;
    apiKey: string;
    connectionRevision: number;
  } {
    if (this.#disposed) {
      throw new WispError('KERNEL_STOPPING', '内核正在停止，拒绝新的模型探测', {
        providerId,
      });
    }
    this.#deps.assertNetworkAllowed();
    const record = this.#requireRecord(providerId);
    // `authMode: 'none'` 的协议（无密钥本地服务）不再要求 secretRef 非空；
    // 其余协议仍 fail-closed，绝不静默降级成无认证请求。
    const needsApiKey = this.protocolNeedsApiKey(record.protocol);
    if (needsApiKey && record.secretRef === null) {
      throw new WispError('SECRET_NOT_CONFIGURED', '该提供商还没有配置密钥', { providerId });
    }
    // `authMode: 'none'` 的协议即使残留 secretRef（用户先按别的协议存过密钥
    // 再改协议）也不解析、不外发：`deriveProbeHeaders` 见到空串就只发
    // `accept` + `user-agent`。否则探测请求会把用户的密钥送到一个声称
    // 「不认鉴权」的服务上 —— 那是凭据外泄，不是兼容。
    let apiKey = '';
    if (needsApiKey && record.secretRef !== null) {
      const resolved = this.#secrets.resolve(record.secretRef);
      if (resolved === null) {
        // 缺失引用绝不降级成无认证请求
        throw new WispError('SECRET_NOT_CONFIGURED', '密钥引用缺失，请重新设置密钥', {
          providerId,
          issue: 'missing-reference',
        });
      }
      apiKey = resolved;
    }
    // 派生 URL 先校验一次，配置错误在发请求前就报。
    // 必须带上 protocol：anthropic-messages 的模型端点在 `/v1/models`，
    // 按 openai 形态预校验等于校验了一个真实请求不会去的地址 —— 同 origin 内
    // 不会报错，但「预校验的 URL」与「真正发出的 URL」不是同一个。
    // 与 `#snapshotForProbe()` 保持同一份参数来源，避免两处构造漂移。
    deriveModelsUrl({
      providerId,
      baseUrl: record.baseUrl,
      modelsPath: record.modelsPath,
      protocol: record.protocol,
    });
    return {
      // 带上 protocol：探测请求的鉴权头按协议族选择，否则 anthropic-messages
      // 服务商必然被 401，用户会以为是密钥填错。
      target: {
        providerId,
        baseUrl: record.baseUrl,
        modelsPath: record.modelsPath,
        protocol: record.protocol,
      },
      apiKey,
      connectionRevision: record.connectionRevision,
    };
  }

  // -------------------------------------------------------------------------
  // 内部
  // -------------------------------------------------------------------------

  #newProviderId(): string {
    for (;;) {
      const id = `p-${randomUUID()}`;
      if (this.#store.find(id) === undefined) return id;
    }
  }

  #requireProviderId(raw: unknown): string {
    if (typeof raw !== 'string' || !/^p-[0-9a-f-]{36}$/.test(raw)) {
      throw new WispError('INVALID_PARAMS', 'providerId 非法', {
        field: 'providerId',
        reason: 'SHAPE',
      });
    }
    return raw;
  }

  #requireVersion(raw: unknown): number {
    if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 1) {
      throw new WispError('INVALID_PARAMS', 'expectedVersion 必须是正整数', {
        field: 'expectedVersion',
        reason: 'SHAPE',
      });
    }
    return raw;
  }

  #assertNameAvailable(displayName: string, selfId: string | null): void {
    const key = normalizeNameForCompare(displayName);
    for (const record of this.#store.list()) {
      if (record.id === selfId) continue;
      if (normalizeNameForCompare(record.displayName) === key) {
        throw new WispError('PROVIDER_NAME_CONFLICT', '已存在同名提供商', {
          conflictingProviderId: record.id,
        });
      }
    }
  }

  /**
   * 协议校验（写严）。缺省为 `openai-compatible` —— 这样已有的调用点（CLI、
   * 旧测试）不必改就能继续工作，新协议靠显式传参启用。
   *
   * 与「读宽」相反：这里要求协议**此刻已注册**（内置或活跃插件注册的）。
   * 未注册时用 `PROVIDER_PROTOCOL_UNSUPPORTED`（新增诊断码，供桌面端提示
   * 「协议插件未启用」），语法非法的输入仍是 `INVALID_PARAMS`。
   */
  #validateProtocol(raw: unknown): ProviderProtocol {
    if (raw === null || raw === undefined) return 'openai-compatible';
    return this.#requireRegisteredProtocol(raw, 'create');
  }

  /**
   * update 路径的协议校验：**只**接受已注册的协议。
   *
   * 与 `#validateProtocol`（create 路径，null/undefined 视作默认
   * `openai-compatible`）不同，修改已有服务商时把 null 兜成默认值会
   * 静默换掉用户正在用的协议族 —— 请求格式、鉴权头、SSE 事件名全不一样。
   * 所以这里任何非白名单值（含 null / undefined / 空串）都显式拒绝。
   *
   * 错误码沿用既有 `INVALID_PARAMS` + `reason: 'UNKNOWN_PROTOCOL'`：
   * 这是已发布控制面契约（`P1l` 断言据此分支），不因协议集合变宽而改动。
   */
  #requireProtocolPatch(raw: unknown): ProviderProtocol {
    return this.#requireRegisteredProtocol(raw, 'update');
  }

  #requireRegisteredProtocol(raw: unknown, path: 'create' | 'update'): ProviderProtocol {
    if (typeof raw !== 'string' || raw === '' || !PROTOCOL_ID_RE.test(raw)) {
      if (path === 'update') {
        throw new WispError('INVALID_PARAMS', 'protocol 只能是已注册的协议', {
          field: 'protocol',
          reason: 'UNKNOWN_PROTOCOL',
        });
      }
      throw new WispError('INVALID_PARAMS', 'protocol 必须是 1–64 位 ASCII slug', {
        field: 'protocol',
        reason: 'SHAPE',
      });
    }
    if (!this.isProtocolAvailable(raw)) {
      if (path === 'update') {
        throw new WispError('INVALID_PARAMS', `protocol 未注册或对应插件未启用：${raw}`, {
          field: 'protocol',
          reason: 'UNKNOWN_PROTOCOL',
        });
      }
      throw new WispError(
        'PROVIDER_PROTOCOL_UNSUPPORTED',
        `协议未注册或对应插件未启用：${raw}`,
        { field: 'protocol', reason: 'UNKNOWN_PROTOCOL' },
      );
    }
    return raw;
  }

  #validatePreset(raw: unknown): PresetBinding | null {
    if (raw === null || raw === undefined) return null;
    if (typeof raw !== 'object' || Array.isArray(raw)) {
      throw new WispError('INVALID_PARAMS', 'preset 必须是对象或 null', {
        field: 'preset',
        reason: 'SHAPE',
      });
    }
    const obj = raw as Record<string, unknown>;
    for (const key of Object.keys(obj)) {
      if (key !== 'familyId' && key !== 'variantId') {
        throw new WispError('INVALID_PARAMS', `preset 含未知字段：${key}`, {
          field: 'preset',
          reason: 'UNKNOWN_FIELD',
        });
      }
    }
    const familyId = obj['familyId'];
    const variantId = obj['variantId'];
    // 形状与长度交给落库解析的同一份实现：写入口若接受一个自己的读入口会
    // 拒绝的形状（`familyId` 长 65 字符），下一次启动 `ProviderStore.load`
    // 就会抛错、内核起不来，用户只能手改 `providers.json`。
    const binding = parsePresetBinding(raw);
    if (binding === null) {
      throw new WispError('INVALID_PARAMS', 'preset 必须给出 familyId 与 variantId', {
        field: 'preset',
        reason: 'SHAPE',
      });
    }
    if (findPresetVariant(binding.familyId, binding.variantId) === null) {
      // 插件协议声明的预设同样可以保存。这是「能选就得能存」的一致性要求：
      // `provider.presets.list` 已经把插件预设合并进下拉，若写严路径仍只认
      // 静态表，用户选中后保存必然被拒 —— 与协议 id 早先的两值闭集是同一种
      // 缺陷。这里问的是同一份合并快照，不是另一套白名单。
      if (this.#deps.lookupPluginPreset?.(binding.familyId, binding.variantId) === true) {
        return binding;
      }
      throw new WispError('INVALID_PARAMS', 'preset 指向不存在的家族/变体', {
        field: 'preset',
        reason: 'UNKNOWN_PRESET',
      });
    }
    return binding;
  }

  #parseSecretWrite(raw: unknown): { value: string } | null {
    if (raw === null || raw === undefined) return null;
    if (typeof raw !== 'object' || Array.isArray(raw)) {
      throw new WispError('SECRET_INVALID', 'secret 必须是对象', {
        field: 'secret',
        reason: 'SHAPE',
      });
    }
    const obj = raw as Record<string, unknown>;
    for (const key of Object.keys(obj)) {
      if (key !== 'value' && key !== 'acknowledgePlaintext') {
        throw new WispError('SECRET_INVALID', `secret 含未知字段：${key}`, {
          field: 'secret',
          reason: 'UNKNOWN_FIELD',
        });
      }
    }
    if (obj['acknowledgePlaintext'] !== true) {
      throw new WispError('SECRET_ACK_REQUIRED', '必须确认密钥以未加密方式存于本机', {
        field: 'secret.acknowledgePlaintext',
        reason: 'ACK_REQUIRED',
      });
    }
    const value = validateSecretValue(obj['value']);
    return { value };
  }

  #parsePatch(raw: unknown): {
    displayName?: unknown;
    baseUrl?: unknown;
    modelsPath?: unknown;
    protocol?: unknown;
    preset?: unknown;
  } {
    if (raw === undefined || raw === null) return {};
    if (typeof raw !== 'object' || Array.isArray(raw)) {
      throw new WispError('INVALID_PARAMS', 'patch 必须是对象', {
        field: 'patch',
        reason: 'SHAPE',
      });
    }
    const obj = raw as Record<string, unknown>;
    const allowed = ['displayName', 'baseUrl', 'modelsPath', 'protocol', 'preset'];
    for (const key of Object.keys(obj)) {
      if (!allowed.includes(key)) {
        throw new WispError('INVALID_PARAMS', `patch 含不可写字段：${key}`, {
          field: 'patch',
          reason: 'UNKNOWN_FIELD',
        });
      }
    }
    return {
      ...(obj['displayName'] === undefined ? {} : { displayName: obj['displayName'] }),
      ...(obj['baseUrl'] === undefined ? {} : { baseUrl: obj['baseUrl'] }),
      ...(obj['modelsPath'] === undefined ? {} : { modelsPath: obj['modelsPath'] }),
      ...(obj['protocol'] === undefined ? {} : { protocol: obj['protocol'] }),
      ...(obj['preset'] === undefined ? {} : { preset: obj['preset'] }),
    };
  }

  /**
   * 为外部插件的 `writeOnly` 配置字段持久化一个受限密钥并返回其 `$secretRef`。
   *
   * 共享同一把 `ProviderService` 互斥锁与受限 `SecretStore`（Win32 protected DACL +
   * 身份绑定；由 `SecretStore.writeDocument` fail-closed 校验目录与文件权限），
   * 绝不在明文配置文件中落盘密钥本体。
   *
   * 兼容说明：若调用方显式传入 `{ acknowledgePlaintext: false }`，拒绝写入并抛出
   * `SECRET_ACK_REQUIRED`；省略 `options` 时保持与 `plugins.configure` 调用链兼容。
   */
  async persistPluginSecret(
    plaintext: string,
    options?: { readonly acknowledgePlaintext?: boolean },
  ): Promise<string> {
    if (options?.acknowledgePlaintext === false) {
      throw new WispError('SECRET_ACK_REQUIRED', '必须确认密钥以未加密方式存于本机', {
        field: 'secret.acknowledgePlaintext',
        reason: 'ACK_REQUIRED',
      });
    }
    const value = validateSecretValue(plaintext);
    return await this.#lock.run(async () => {
      const ref = newSecretRef();
      const nextSecrets = this.#buildSecretsWithNewEntry(ref, value);
      await this.#secrets.writeDocument(nextSecrets);
      return ref;
    });
  }

  #buildSecretsWithNewEntry(ref: string, value: string): SecretsDocument {
    const current = this.#secrets.documentSnapshot();
    const keep: Record<string, { value: string; acknowledgedPlaintextAtMs: number }> = {};
    // 仍被提供商或插件配置引用的旧项一律保留（提交点之前不能丢旧 Key）
    const referenced = new Set<string>();
    for (const record of this.#store.list()) {
      if (record.secretRef !== null) referenced.add(record.secretRef);
    }
    if (this.#deps.extraReferencedSecrets !== undefined) {
      for (const extraRef of this.#deps.extraReferencedSecrets()) {
        referenced.add(extraRef);
      }
    }
    for (const [existingRef, entry] of Object.entries(current.secrets)) {
      if (referenced.has(existingRef)) keep[existingRef] = entry;
    }
    keep[ref] = { value, acknowledgedPlaintextAtMs: this.#now() };
    return { schemaVersion: 1, secrets: keep };
  }

  /** 记录"上次拉取失败"（§5.3 第 372 行）：只存本地码/时间/状态码。 */
  async #recordModelsError(providerId: string, err: unknown): Promise<void> {
    const code = err instanceof WispError ? err.code : 'PROVIDER_NETWORK_FAILED';
    const httpStatusRaw = err instanceof WispError ? err.data['httpStatus'] : undefined;
    const httpStatus =
      typeof httpStatusRaw === 'number' && Number.isSafeInteger(httpStatusRaw)
        ? httpStatusRaw
        : undefined;
    await this.#lock.run(async () => {
      const current = this.#store.find(providerId);
      if (current === undefined) return;
      const nextRecord: ProviderRecord = {
        ...current,
        lastModelsError: {
          code,
          atMs: this.#now(),
          ...(httpStatus === undefined ? {} : { httpStatus }),
        },
      };
      const nextDoc: ProvidersDocument = {
        schemaVersion: 1,
        revision: this.#store.document.revision + 1,
        providers: this.#store.list().map((record) =>
          record.id === providerId ? nextRecord : record,
        ),
      };
      await this.#store.commit(nextDoc);
    });
  }

  async #gcAfterCommit(): Promise<boolean> {
    const referenced = new Set<string>();
    for (const record of this.#store.list()) {
      if (record.secretRef !== null) referenced.add(record.secretRef);
    }
    if (this.#deps.extraReferencedSecrets !== undefined) {
      for (const extraRef of this.#deps.extraReferencedSecrets()) {
        referenced.add(extraRef);
      }
    }
    return await this.#secrets.collectGarbage(referenced, false);
  }
}

function versionConflict(providerId: string, currentVersion: number): WispError {
  return new WispError('PROVIDER_VERSION_CONFLICT', '提供商已被修改，请重新读取后再试', {
    providerId,
    currentVersion,
  });
}

export type { ProviderRecord };
