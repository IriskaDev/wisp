/**
 * 内置提供商预设（design.md §2.3）。
 *
 * 纪律：
 *   - 这是**静态填写建议**，不是 live 兼容性声明；所有预设都保留可编辑
 *     基址 / 模型路径与手填 modelId。
 *   - 同一家族的地区/套餐放在 variant 里，不复制供应商行。
 *   - 不引入在线预设库或大型前端依赖。
 *
 * ## 收录标准
 *
 * 只收**有原生 OpenAI 兼容端点**的供应商。理由：`HttpGateway` 发的是
 * OpenAI 协议的 `/chat/completions`，配一个不兼容的端点进去只会在
 * 第一次对话时失败，而且失败原因（协议不符）对用户不可读。
 *
 * Anthropic 原生协议是 `/v1/messages`，与 OpenAI 不同，故**不收录**。
 * 若要通过它用 Claude，走 OpenRouter 这类聚合网关（已收录）。
 */

export interface PresetVariant {
  readonly variantId: string;
  readonly displayName: string;
  readonly baseUrl: string;
  readonly modelsPath: string | null;
  /**
   * 选中这个变体时给「名称」输入框填的默认值。
   * 不填则用家族 displayName。
   */
  readonly suggestedName?: string;
  /**
   * 这个变体用哪套协议。不填为 `openai-compatible`。
   *
   * 选中 Anthropic 预设时必须连带把界面的协议选择切过去，
   * 否则用户会拿一个地址去发 OpenAI 格式的请求，必然失败。
   */
  readonly protocol?: 'anthropic-messages';
}

export interface PresetFamily {
  readonly familyId: string;
  readonly displayName: string;
  readonly aliases: readonly string[];
  readonly variants: readonly PresetVariant[];
}

/**
 * 供应商顺序即下拉框顺序。
 *
 * 排序依据：先国内常用（用户多半配这几个），再国际，最后本地。
 * 不按字母序 —— 用户翻下拉时第一眼看到常用项比"整齐"有用。
 */
export const PRESET_FAMILIES: readonly PresetFamily[] = Object.freeze([
  // ---------------- 国内 ----------------
  Object.freeze({
    familyId: 'deepseek',
    displayName: '深度求索 DeepSeek',
    aliases: Object.freeze(['deepseek', '深度求索', 'api.deepseek.com']),
    variants: Object.freeze([
      Object.freeze({
        variantId: 'openai',
        displayName: 'OpenAI 协议',
        // 官方文档：base_url (OpenAI) = https://api.deepseek.com
        // **不带 /v1** —— OpenAI SDK 会自己拼 /chat/completions，
        // DeepSeek 的服务端同时接受带与不带 /v1 两种写法，但官方示例不带。
        baseUrl: 'https://api.deepseek.com',
        modelsPath: null,
        suggestedName: 'DeepSeek',
      }),
      Object.freeze({
        variantId: 'anthropic',
        displayName: 'Anthropic 协议',
        // 官方文档：base_url (Anthropic) = https://api.deepseek.com/anthropic
        baseUrl: 'https://api.deepseek.com/anthropic',
        modelsPath: null,
        suggestedName: 'DeepSeek (Anthropic)',
        protocol: 'anthropic-messages' as const,
      }),
    ]),
  }),
  Object.freeze({
    familyId: 'moonshot',
    displayName: '月之暗面 Kimi',
    aliases: Object.freeze(['moonshot', 'kimi', '月之暗面', 'api.moonshot.cn']),
    variants: Object.freeze([
      Object.freeze({
        variantId: 'cn-openai',
        displayName: '中国站 · OpenAI',
        baseUrl: 'https://api.moonshot.cn/v1',
        modelsPath: null,
        suggestedName: 'Kimi',
      }),
      Object.freeze({
        variantId: 'cn-anthropic',
        displayName: '中国站 · Anthropic',
        baseUrl: 'https://api.moonshot.cn/anthropic',
        modelsPath: null,
        suggestedName: 'Kimi (Anthropic)',
        protocol: 'anthropic-messages' as const,
      }),
      Object.freeze({
        variantId: 'intl-openai',
        displayName: '国际站 · OpenAI',
        baseUrl: 'https://api.moonshot.ai/v1',
        modelsPath: null,
        suggestedName: 'Kimi 国际',
      }),
      Object.freeze({
        variantId: 'intl-anthropic',
        displayName: '国际站 · Anthropic',
        baseUrl: 'https://api.moonshot.ai/anthropic',
        modelsPath: null,
        suggestedName: 'Kimi 国际 (Anthropic)',
        protocol: 'anthropic-messages' as const,
      }),
    ]),
  }),
  Object.freeze({
    familyId: 'zhipu',
    displayName: '智谱 GLM',
    aliases: Object.freeze(['zhipu', 'glm', '智谱', 'bigmodel', 'open.bigmodel.cn']),
    variants: Object.freeze([
      Object.freeze({
        variantId: 'openai',
        displayName: 'OpenAI 协议',
        baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
        modelsPath: null,
        suggestedName: '智谱 GLM',
      }),
      Object.freeze({
        variantId: 'anthropic',
        displayName: 'Anthropic 协议',
        baseUrl: 'https://open.bigmodel.cn/api/anthropic',
        modelsPath: null,
        suggestedName: '智谱 GLM (Anthropic)',
        protocol: 'anthropic-messages' as const,
      }),
    ]),
  }),
  Object.freeze({
    familyId: 'dashscope',
    displayName: '阿里云百炼 DashScope',
    aliases: Object.freeze(['dashscope', '阿里云百炼', '百炼', '通义', 'qwen', 'dashscope.aliyuncs.com']),
    variants: Object.freeze([
      Object.freeze({
        variantId: 'cn',
        displayName: '中国内地',
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        modelsPath: null,
        suggestedName: '阿里云百炼',
      }),
      Object.freeze({
        variantId: 'cn-anthropic',
        displayName: '中国内地 · Anthropic',
        // 百炼把 Claude 兼容挂在 /apps/anthropic 下
        baseUrl: 'https://dashscope.aliyuncs.com/apps/anthropic',
        modelsPath: null,
        suggestedName: '阿里云百炼 (Anthropic)',
        protocol: 'anthropic-messages' as const,
      }),
      Object.freeze({
        variantId: 'intl',
        displayName: '国际站',
        baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
        modelsPath: null,
        suggestedName: '百炼 国际',
      }),
    ]),
  }),
  Object.freeze({
    familyId: 'siliconflow',
    displayName: '硅基流动 SiliconFlow',
    aliases: Object.freeze(['siliconflow', '硅基流动', 'siliconflow.cn', 'api.siliconflow.cn']),
    variants: Object.freeze([
      Object.freeze({
        variantId: 'cn',
        displayName: '中国站',
        baseUrl: 'https://api.siliconflow.cn/v1',
        modelsPath: null,
        suggestedName: '硅基流动',
      }),
      Object.freeze({
        variantId: 'intl',
        displayName: '国际站',
        baseUrl: 'https://api.siliconflow.com/v1',
        modelsPath: null,
        suggestedName: '硅基流动 国际',
      }),
    ]),
  }),
  Object.freeze({
    familyId: 'ark',
    displayName: '火山方舟 Ark',
    aliases: Object.freeze(['ark', 'volcengine', '火山', '方舟', '豆包', 'doubao', 'volces.com']),
    variants: Object.freeze([
      Object.freeze({
        variantId: 'cn-beijing',
        displayName: '华北（北京）',
        baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
        modelsPath: null,
        suggestedName: '火山方舟',
      }),
      Object.freeze({
        variantId: 'cn-shanghai',
        displayName: '华东（上海）',
        baseUrl: 'https://ark.cn-shanghai.volces.com/api/v3',
        modelsPath: null,
        suggestedName: '火山方舟 上海',
      }),
    ]),
  }),
  Object.freeze({
    familyId: 'hunyuan',
    displayName: '腾讯混元',
    aliases: Object.freeze(['hunyuan', '混元', '腾讯', 'tencent', 'api.hunyuan.cloud.tencent.com']),
    variants: Object.freeze([
      Object.freeze({
        variantId: 'openai',
        displayName: 'OpenAI 协议',
        baseUrl: 'https://api.hunyuan.cloud.tencent.com/v1',
        modelsPath: null,
        suggestedName: '腾讯混元',
      }),
      Object.freeze({
        variantId: 'anthropic',
        displayName: 'Anthropic 协议',
        // 官方路径为 {base_url}/anthropic/v1/messages
        baseUrl: 'https://api.hunyuan.cloud.tencent.com/anthropic',
        modelsPath: null,
        suggestedName: '腾讯混元 (Anthropic)',
        protocol: 'anthropic-messages' as const,
      }),
    ]),
  }),
  Object.freeze({
    familyId: 'minimax',
    displayName: 'MiniMax',
    aliases: Object.freeze(['minimax', 'api.minimax.cn', 'api.minimax.io']),
    variants: Object.freeze([
      Object.freeze({
        variantId: 'cn-openai',
        displayName: '中国站 · OpenAI',
        // 官方文档：base_url（OpenAI 兼容）= https://api.minimax.cn/v1
        baseUrl: 'https://api.minimax.cn/v1',
        modelsPath: null,
        suggestedName: 'MiniMax',
      }),
      Object.freeze({
        variantId: 'cn-anthropic',
        displayName: '中国站 · Anthropic',
        // 官方文档：base_url（Anthropic 兼容，推荐）= https://api.minimax.cn/anthropic
        baseUrl: 'https://api.minimax.cn/anthropic',
        modelsPath: null,
        suggestedName: 'MiniMax (Anthropic)',
        protocol: 'anthropic-messages' as const,
      }),
      Object.freeze({
        variantId: 'intl-openai',
        displayName: '国际站 · OpenAI',
        baseUrl: 'https://api.minimax.io/v1',
        modelsPath: null,
        suggestedName: 'MiniMax 国际',
      }),
    ]),
  }),
  Object.freeze({
    familyId: 'baichuan',
    displayName: '百川 Baichuan',
    aliases: Object.freeze(['baichuan', '百川', 'api.baichuan-ai.com']),
    variants: Object.freeze([
      Object.freeze({
        variantId: 'default',
        displayName: '默认',
        baseUrl: 'https://api.baichuan-ai.com/v1',
        modelsPath: null,
        suggestedName: '百川',
      }),
    ]),
  }),

  // ---------------- 国际 ----------------
  Object.freeze({
    familyId: 'openai',
    displayName: 'OpenAI',
    aliases: Object.freeze(['openai', 'api.openai.com', 'gpt']),
    variants: Object.freeze([
      Object.freeze({
        variantId: 'default',
        displayName: '默认',
        baseUrl: 'https://api.openai.com/v1',
        modelsPath: null,
        suggestedName: 'OpenAI',
      }),
    ]),
  }),
  Object.freeze({
    familyId: 'anthropic',
    displayName: 'Anthropic Claude',
    aliases: Object.freeze(['anthropic', 'claude', 'api.anthropic.com']),
    variants: Object.freeze([
      Object.freeze({
        variantId: 'messages',
        displayName: 'Anthropic 协议',
        // 官方 Messages 端点是 {base_url}/v1/messages，所以 base_url 只到域名
        baseUrl: 'https://api.anthropic.com',
        modelsPath: null,
        suggestedName: 'Claude',
        protocol: 'anthropic-messages' as const,
      }),
    ]),
  }),
  Object.freeze({
    familyId: 'openrouter',
    displayName: 'OpenRouter（聚合网关）',
    aliases: Object.freeze(['openrouter', 'openrouter.ai']),
    variants: Object.freeze([
      Object.freeze({
        variantId: 'default',
        displayName: '默认',
        baseUrl: 'https://openrouter.ai/api/v1',
        modelsPath: null,
        suggestedName: 'OpenRouter',
      }),
    ]),
  }),
  Object.freeze({
    familyId: 'gemini',
    displayName: 'Google Gemini（OpenAI 兼容端点）',
    aliases: Object.freeze(['gemini', 'google', 'generativelanguage.googleapis.com']),
    variants: Object.freeze([
      Object.freeze({
        variantId: 'default',
        displayName: '默认',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
        modelsPath: null,
        suggestedName: 'Gemini',
      }),
    ]),
  }),

  // ---------------- 本地 ----------------
  Object.freeze({
    familyId: 'ollama',
    displayName: '本地 Ollama',
    aliases: Object.freeze(['ollama', 'localhost:11434', '本地']),
    variants: Object.freeze([
      Object.freeze({
        variantId: 'default',
        displayName: '默认端口 11434',
        baseUrl: 'http://127.0.0.1:11434/v1',
        modelsPath: null,
        suggestedName: 'Ollama 本地',
      }),
    ]),
  }),
  Object.freeze({
    familyId: 'lmstudio',
    displayName: '本地 LM Studio',
    aliases: Object.freeze(['lmstudio', 'lm-studio', 'localhost:1234']),
    variants: Object.freeze([
      Object.freeze({
        variantId: 'default',
        displayName: '默认端口 1234',
        baseUrl: 'http://127.0.0.1:1234/v1',
        modelsPath: null,
        suggestedName: 'LM Studio 本地',
      }),
    ]),
  }),
]);

export interface PresetFamilyView {
  readonly familyId: string;
  readonly displayName: string;
  readonly aliases: readonly string[];
  readonly variants: readonly {
    readonly variantId: string;
    readonly displayName: string;
    readonly baseUrl: string;
    readonly modelsPath: string | null;
    readonly suggestedName: string;
    /**
     * 协议 id。
     *
     * 静态预设表里只有内置两值，但 `provider.presets.list` 还会合并插件协议
     * 声明的预设，因此这里必须是任意 slug —— 收窄成两值会让插件预设要么
     * 无法进入这条通道，要么在投影层被静默改写。
     */
    readonly protocol: string;
  }[];
}

/** `provider.presets.list` 的对外投影（不含任何内部映射结构）。 */
export function listPresetFamilies(): { families: PresetFamilyView[] } {
  return {
    families: PRESET_FAMILIES.map((family) => ({
      familyId: family.familyId,
      displayName: family.displayName,
      aliases: [...family.aliases],
      variants: family.variants.map((variant) => ({
        variantId: variant.variantId,
        displayName: variant.displayName,
        baseUrl: variant.baseUrl,
        modelsPath: variant.modelsPath,
        suggestedName: variant.suggestedName ?? family.displayName,
        protocol: variant.protocol ?? 'openai-compatible',
      })),
    })),
  };
}

/**
 * 旧变体 ID → 新变体 ID 的迁移表。
 *
 * `variantId` 是**持久化数据的一部分**：用户配过的提供商在 providers.json 里
 * 存着 `{familyId, variantId}`。改预设表里的 variantId 会让旧记录指向不存在的
 * 变体，读取时 `findPresetVariant` 返回 null，上层就判定数据不合契约
 * （实测表现为点「编辑」报 DESKTOP_PROTOCOL_ERROR）。
 *
 * 所以**改名必须配一张迁移表**，读取时先过这张表。
 * 新表里的 variantId 之后不要再改；确实要改就继续在这里加一行。
 */
const LEGACY_VARIANT_IDS: ReadonlyMap<string, string> = new Map([
  // 早期 DeepSeek 只有一个变体叫 default，后来按协议拆成 openai / anthropic
  ['deepseek|default', 'deepseek|openai'],
  // 早期智谱、混元同理
  ['zhipu|default', 'zhipu|openai'],
  ['hunyuan|default', 'hunyuan|openai'],
  // 早期 Kimi / MiniMax 按站点分 cn / intl，后来加上协议维度
  ['moonshot|cn', 'moonshot|cn-openai'],
  ['moonshot|intl', 'moonshot|intl-openai'],
  ['minimax|cn', 'minimax|cn-openai'],
  ['minimax|intl', 'minimax|intl-openai'],
]);

/** 把可能过期的绑定映射到当前表里的合法 ID；无映射则原样返回。 */
export function migratePresetBinding(
  familyId: string,
  variantId: string,
): { familyId: string; variantId: string } {
  const mapped = LEGACY_VARIANT_IDS.get(`${familyId}|${variantId}`);
  if (mapped === undefined) return { familyId, variantId };
  const [nextFamily, nextVariant] = mapped.split('|');
  return { familyId: nextFamily ?? familyId, variantId: nextVariant ?? variantId };
}

/** 预设绑定必须指向真实存在的家族/变体组合（§2.1）。 */
export function findPresetVariant(
  familyId: string,
  variantId: string,
): { family: PresetFamily; variant: PresetVariant } | null {
  const family = PRESET_FAMILIES.find((item) => item.familyId === familyId);
  if (family === undefined) return null;
  const direct = family.variants.find((item) => item.variantId === variantId);
  if (direct !== undefined) return { family, variant: direct };
  // 找不到时再试一次迁移表：兼容改造前保存的旧记录
  const migrated = migratePresetBinding(familyId, variantId);
  if (migrated.variantId === variantId) return null;
  const fallback = family.variants.find((item) => item.variantId === migrated.variantId);
  if (fallback === undefined) return null;
  return { family, variant: fallback };
}

export function isValidPresetBinding(familyId: string, variantId: string): boolean {
  return findPresetVariant(familyId, variantId) !== null;
}
