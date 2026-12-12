/**
 * 插件协议声明的预设：**唯一**的清洗、校验与合并入口。
 *
 * 为什么必须只有一个入口：这些结构由插件元数据原样声明，会被两条通道消费 ——
 *   - 读：`provider.presets.list`（`ControlApi#listMergedPresets`），进下拉与芯片墙
 *   - 写：`ProviderService#validatePreset`，决定 `preset` 能否写进 `providers.json`
 *
 * 两条通道各写一份判据时必然漂移。历史上正是这样：读通道丢弃了明文 http 基址、
 * 非法 protocol、`variants` 非数组的家族，写通道却仍放行同一个 `(familyId,
 * variantId)` —— 于是插件可以绕过读通道的判型污染宿主持久态。
 *
 * 因此清洗规则与合并结果都由本文件产出，两侧都消费同一份；任何新增校验只改
 * 本文件。
 *
 * @module provider-config/plugin-presets
 */
import { isValidEntityId, validateBaseUrl } from './schema.js';

/**
 * 上限必须**比桌面端投影层更严**，且必须是**合并后的总量**。
 *
 * `projection.ts#projectPresets` 对条数与各字段长度是硬失败口径
 * （`ProjectionError`），不是丢弃单项。所以清洗阶段若放过超限数据，一条插件
 * 元数据就能让**整张预设面板**报 `DESKTOP_PROTOCOL_ERROR` —— 正是本模块要防
 * 的「一条坏数据打掉整条通道」。
 *
 * 关键：上限按「内置 + 所有插件协议声明」的**总量**算，不能只在单次
 * `sanitizePluginPresetFamilies` 里 break —— 每个注册协议各是一个 descriptor，
 * 2 个各声明 16 家族的插件协议会让总数变成 15+32=47，照样打掉投影层。
 *
 * 这些额度**必须与 `projection.ts#projectPresets` 同源**，不能各自写字面量：
 * 投影层收紧而这里不动 → 复发本模块要防的整面板报错；投影层放宽而这里不动 →
 * 静默少给预设。因此导出一份上限表，投影层与清洗逻辑都从这里取。
 */
export const PRESET_LIMITS = Object.freeze({
  /** 投影层 `asArray(..., 32)`：预设家族总数上限（含内置）。 */
  maxTotalFamilies: 32,
  /** 单个插件协议可新增的家族数（留出内置的位置）。 */
  maxPluginFamilies: 16,
  /** 投影层 `asArray(..., 16)`：单个家族的变体数上限。 */
  maxVariants: 16,
  /** 清洗阶段对插件声明用的更严额度（一半），保证投影层永远够用。 */
  maxPluginVariants: 8,
  /** 投影层 `asString(..., 80)`。 */
  maxDisplayName: 80,
  /** 投影层 `asString(..., 1024)`。 */
  maxModelsPath: 1024,
});

const MAX_PLUGIN_PRESET_FAMILIES = PRESET_LIMITS.maxPluginFamilies;
const MAX_PLUGIN_PRESET_VARIANTS = PRESET_LIMITS.maxPluginVariants;
const MAX_TOTAL_PRESET_FAMILIES = PRESET_LIMITS.maxTotalFamilies;
const MAX_PRESET_DISPLAY_NAME = PRESET_LIMITS.maxDisplayName;
const MAX_PRESET_MODELS_PATH = PRESET_LIMITS.maxModelsPath;

/** 一条通过清洗的插件预设变体。 */
export interface SafePluginPresetVariant {
  readonly id: string;
  readonly displayName: string;
  readonly baseUrl: string;
  readonly modelsPath: string | null;
}

/** 一条通过清洗的插件预设家族。 */
export interface SafePluginPresetFamily {
  readonly id: string;
  readonly displayName: string;
  readonly protocol: string;
  readonly variants: readonly SafePluginPresetVariant[];
}

/** 合并后的一份预设家族（内置与插件同形）。 */
export interface MergedPresetFamily {
  readonly familyId: string;
  readonly displayName: string;
  readonly aliases: readonly string[];
  readonly variants: readonly {
    readonly variantId: string;
    readonly displayName: string;
    readonly baseUrl: string;
    readonly modelsPath: string | null;
    readonly suggestedName: string;
    readonly protocol: string;
  }[];
}

/**
 * 逐条清洗插件声明的 `presets`。
 *
 * 不合法的条目**丢弃而不是抛错**：一个坏插件不该让 `provider.presets.list`
 * 整条通道失败（那会让所有用户的服务商表单同时空掉）。但丢弃必须发生在
 * **两条通道共用**的这里，否则「读丢弃、写放行」的门就开了。
 *
 * 校验项与理由：
 *   - `id` / `protocol` 走 `PROTOCOL_ID_RE`：`id` 会成为用户保存的
 *     `preset.familyId`，也会进下拉的 value，是插件能定义的可持久化标识符。
 *   - 每个 `baseUrl` 走 `validateBaseUrl`：它会被原样填进表单的基址输入框，
 *     等同于用户手工填写的地址，必须同一套 https / 非内网口径。
 *   - `variants` 必须是数组且逐项判型：否则 `provider.presets.list` 会抛
 *     `TypeError`，跨插件影响面。
 */
export function sanitizePluginPresetFamilies(raw: unknown): readonly SafePluginPresetFamily[] {
  if (!Array.isArray(raw)) return [];
  const out: SafePluginPresetFamily[] = [];
  for (const item of raw as unknown[]) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue;
    const family = item as Record<string, unknown>;
    const id = family['id'];
    const displayName = family['displayName'];
    const protocol = family['protocol'];
    const variantsRaw = family['variants'];
    if (!isValidEntityId(id)) continue;
    // 长度与投影层同口径：超长会让 `projectPresets` 抛 `ProjectionError`，
    // 一条元数据就能让整张预设面板打不开。截断而不是丢弃（名字被截仍可用，
    // 整族消失则是功能缺失）。
    if (typeof displayName !== 'string') continue;
    if (!isValidEntityId(protocol)) continue;
    if (!Array.isArray(variantsRaw)) continue;

    const variants: SafePluginPresetVariant[] = [];
    for (const variantRaw of variantsRaw as unknown[]) {
      if (variantRaw === null || typeof variantRaw !== 'object' || Array.isArray(variantRaw)) {
        continue;
      }
      const variant = variantRaw as Record<string, unknown>;
      const variantId = variant['id'];
      const variantName = variant['displayName'];
      const baseUrl = variant['baseUrl'];
      if (!isValidEntityId(variantId)) continue;
      if (typeof variantName !== 'string' || typeof baseUrl !== 'string') continue;
      try {
        validateBaseUrl(baseUrl);
      } catch {
        // 明文 http 非回环 / 非法 URL：整条 variant 丢弃，不静默修补
        // （半残的预设比没有预设更危险）。
        continue;
      }
      const modelsPathRaw = variant['modelsPath'];
      variants.push({
        id: variantId,
        displayName: variantName.slice(0, MAX_PRESET_DISPLAY_NAME),
        baseUrl,
        // `validateBaseUrl` 已限住 baseUrl，`modelsPath` 是原样透传的，
        // 超长同样会打掉投影层。
        modelsPath:
          typeof modelsPathRaw === 'string'
            ? modelsPathRaw.slice(0, MAX_PRESET_MODELS_PATH)
            : null,
      });
    }
    if (variants.length === 0) continue;
    // 截断而非丢弃整个 family：前 N 条通常正是作者最想暴露的那几个。
    out.push({
      id,
      displayName: displayName.slice(0, MAX_PRESET_DISPLAY_NAME),
      protocol,
      variants: variants.slice(0, MAX_PLUGIN_PRESET_VARIANTS),
    });
  }
  return out;
}

/** `accepted` 集合里 `(familyId, variantId)` 的分隔符（NUL 不可能出现在 slug 里）。 */
const PAIR_SEP = '\u0000';

/** 生成 `accepted` 集合的键。 */
export function presetPairKey(familyId: string, variantId: string): string {
  return `${familyId}${PAIR_SEP}${variantId}`;
}

/**
 * 把插件预设合并进内置预设表，产出 **读通道与写通道共用的那一份快照**。
 *
 * 内置 ID 不可被覆盖：同名 family 一律保留内置那份，插件只能新增。这既是
 * 「插件不得改变宿主既有语义」的具体化，也保证用户已保存的 `preset.familyId`
 * 不会因为装了插件而指向另一组基址。
 *
 * 返回的 `accepted` 是**已经被读通道接受**的那些 `(familyId, variantId)`：
 * 写通道只认这个集合，因此「能选」与「能存」在结构上不可能不一致。读通道
 * 丢弃的家族（明文基址、非法 id、结构畸形、与内置同名）在写通道同样被拒。
 */
export function mergePluginPresets(
  builtinFamilies: readonly MergedPresetFamily[],
  pluginDescriptors: readonly { readonly builtin?: boolean; readonly presets?: unknown }[],
): { families: MergedPresetFamily[]; accepted: ReadonlySet<string> } {
  const taken = new Set(builtinFamilies.map((family) => family.familyId));
  const families: MergedPresetFamily[] = [...builtinFamilies];
  const accepted = new Set<string>();

  for (const descriptor of pluginDescriptors) {
    if (descriptor.builtin === true) continue;
    // 单个插件协议的额度按 **descriptor** 独立计，不从 `families.length` 反推：
    // 后者是跨 descriptor 的全局累计，会让「先注册的协议吃满 16 个，后注册的
    // 一个都进不来」。两个额度是正交的 —— 这里限「本协议能加多少」，
    // 外层条件限「总数不能超过投影层」。
    let addedByThisDescriptor = 0;
    for (const family of sanitizePluginPresetFamilies(descriptor.presets)) {
      if (taken.has(family.id)) continue;
      // 总量上限与投影层的 `asArray(..., 32)` 对齐，是硬约束：超了整张面板会
      // 报 `ProjectionError`。这一条必须按「内置 + 已合并」的总数算。
      if (families.length >= MAX_TOTAL_PRESET_FAMILIES) break;
      if (addedByThisDescriptor >= MAX_PLUGIN_PRESET_FAMILIES) break;
      taken.add(family.id);
      addedByThisDescriptor += 1;
      families.push({
        familyId: family.id,
        displayName: family.displayName,
        aliases: [],
        // 预设的作用是「一键填好基址 + 协议」：family 上声明的 protocol 就是
        // 这组 variant 的协议，逐条复制而不是让每条自己声明。
        variants: family.variants.map((variant) => ({
          variantId: variant.id,
          displayName: variant.displayName,
          baseUrl: variant.baseUrl,
          modelsPath: variant.modelsPath,
          suggestedName: variant.displayName,
          protocol: family.protocol,
        })),
      });
      for (const variant of family.variants) {
        accepted.add(presetPairKey(family.id, variant.id));
      }
    }
  }

  return { families, accepted };
}
