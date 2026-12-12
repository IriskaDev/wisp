/**
 * 实体级游玩配置的 Schema 解析与清洗。
 *
 * ## 这个模块解决什么
 *
 * 游玩插件想给「每个伙伴不同配置」（不同模型、不同外观、不同可选功能），
 * 只能退化成在全局插件配置里手写 `Record<伙伴名, 配置>` JSON —— 用户要手敲 JSON，
 * 伙伴改名即失效。这里把能力下沉成「插件声明 Schema，内核按实体渲染表单」。
 *
 * ## 三条纪律
 *
 * 1. **游戏无关**：本模块只认 `entityId` 与 `JsonSchema`，不认识任何具体游戏。
 * 2. **故障隔离**：单个插件回调抛错 / 超时 / 返回非法 Schema，只让那一条带
 *    `schemaError`，绝不让整张列表渲染挂掉。
 * 3. **敏感凭据不许进来**：实体配置是要在界面上明文回显、给人编辑的，
 *    任何深度出现 `writeOnly: true` 的 Schema 一律拒绝——凭据属于 `identitySchema`。
 */

import type { Json, JsonSchema } from '@wisp/plugin-api';
import { closedRootProperties, compileSchema, type SchemaCompileResult } from '@wisp/plugin-api';

import type { GameAdapter } from '@wisp/play-api';

/**
 * 动态 Schema 回调的超时上限。
 *
 * 正常场景是毫秒级（插件只是读一份已就绪的清单）。取 5s 是给「插件顺手列了下
 * 目录」留余量，而不是给慢查询开绿灯：超时后该插件降级成 `schemaError`，
 * 不影响其他插件。
 */
export const ENTITY_CONFIG_SCHEMA_TIMEOUT_MS = 5_000;

/** 一个适配器的实体配置 Schema 解析结果。 */
export interface EntityConfigSchemaResult {
  /** 编译通过的 Schema；`null` 表示该实体当前无需配置（或解析失败，见 `error`）。 */
  readonly schema: JsonSchema | null;
  /** 解析失败的结构化说明；成功时为 `null`。 */
  readonly error: string | null;
}

/**
 * 拒绝实体配置 Schema 里出现 `writeOnly`。
 *
 * 与 `GameAdapterRegistry` 对 `addressSchema` 的处理同源：地址与配置都是
 * 可以明文回显的共享信息，`writeOnly` 只属于 `identitySchema`。
 */
function findWriteOnlyPath(node: Json, path = '#'): string | null {
  if (node === null || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const [i, item] of node.entries()) {
      const hit = findWriteOnlyPath(item, `${path}/${String(i)}`);
      if (hit !== null) return hit;
    }
    return null;
  }
  const obj = node as Record<string, Json>;
  if (obj['writeOnly'] === true) return `${path}/writeOnly`;

  const props = obj['properties'];
  if (props !== null && typeof props === 'object' && !Array.isArray(props)) {
    for (const [key, sub] of Object.entries(props as Record<string, Json>)) {
      const hit = findWriteOnlyPath(sub, `${path}/properties/${escapePointer(key)}`);
      if (hit !== null) return hit;
    }
  }
  const ap = obj['additionalProperties'];
  if (ap !== null && ap !== undefined && typeof ap === 'object') {
    const hit = findWriteOnlyPath(ap, `${path}/additionalProperties`);
    if (hit !== null) return hit;
  }
  const items = obj['items'];
  if (items !== null && items !== undefined && typeof items === 'object') {
    const hit = findWriteOnlyPath(items, `${path}/items`);
    if (hit !== null) return hit;
  }
  const oneOf = obj['oneOf'];
  if (Array.isArray(oneOf)) {
    for (const [i, branch] of oneOf.entries()) {
      const hit = findWriteOnlyPath(branch, `${path}/oneOf/${String(i)}`);
      if (hit !== null) return hit;
    }
  }
  return null;
}

function escapePointer(segment: string): string {
  return segment.replace(/~/g, '~0').replace(/\//g, '~1');
}

/** 编译并校验一份候选 Schema；失败时返回可展示的错误说明。 */
function compileEntityConfigSchema(
  candidate: JsonSchema,
): { readonly ok: true; readonly schema: JsonSchema } | { readonly ok: false; readonly error: string } {
  const writeOnlyPath = findWriteOnlyPath(candidate);
  if (writeOnlyPath !== null) {
    // 只报路径，不回显 Schema 内容——错误说明会进 DTO 给渲染进程看。
    return {
      ok: false,
      error: `实体配置 Schema 不允许包含 writeOnly: true（${writeOnlyPath}）；凭据必须走 identitySchema`,
    };
  }

  const compiled: SchemaCompileResult = compileSchema(candidate);
  if (!compiled.ok) {
    return { ok: false, error: `实体配置 Schema 无效（${compiled.path}）：${compiled.message}` };
  }
  return { ok: true, schema: candidate };
}

/**
 * 解析某个适配器对某个实体的实体配置 Schema。
 *
 * 优先 `getEntityConfigSchema`（动态），其次 `entityConfigSchema`（静态）。
 * 任何异常都被吞成 `error`，绝不向上抛——调用方是列表渲染。
 */
export async function resolveEntityConfigSchema(
  adapter: GameAdapter,
  entityId: string,
  options: { readonly timeoutMs?: number; readonly now?: () => number } = {},
): Promise<EntityConfigSchemaResult> {
  const dynamic = adapter.getEntityConfigSchema;
  if (typeof dynamic === 'function') {
    const timeoutMs = options.timeoutMs ?? ENTITY_CONFIG_SCHEMA_TIMEOUT_MS;
    let raw: JsonSchema | null;
    try {
      raw = await withTimeout(
        Promise.resolve().then(() => dynamic.call(adapter, entityId)),
        timeoutMs,
        `实体配置 Schema 回调超时（>${String(timeoutMs)}ms）`,
      );
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      return { schema: null, error: `实体配置 Schema 获取失败：${detail}` };
    }
    if (raw === null || raw === undefined) return { schema: null, error: null };
    if (typeof raw !== 'object' || Array.isArray(raw)) {
      return { schema: null, error: '实体配置 Schema 必须是对象或 null' };
    }
    const compiled = compileEntityConfigSchema(raw);
    return compiled.ok
      ? { schema: compiled.schema, error: null }
      : { schema: null, error: compiled.error };
  }

  const staticSchema = adapter.entityConfigSchema;
  if (staticSchema === undefined) return { schema: null, error: null };

  // 静态 Schema 在注册期已经编译校验过；这里再校验一次是为了防御
  // 「适配器对象被后改」以及 Registry 与直接构造 adapter 的测试路径。
  const compiled = compileEntityConfigSchema(staticSchema);
  return compiled.ok
    ? { schema: compiled.schema, error: null }
    : { schema: null, error: compiled.error };
}

/**
 * 给 Promise 加超时；超时抛错，由调用方转成 `schemaError`。
 *
 * ⚠️ 计时器**绝不能** `unref()`。unref 过的 timer 不计入事件循环存活判定，
 * 进程在没有别的事可做时会直接退出，于是这个 race 永远等不到 reject ——
 * 表现为整个测试/进程挂死（实测复现过）。超时计时器就该让循环活着。
 */
async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  if (timeoutMs <= 0 || !Number.isFinite(timeoutMs)) return promise;

  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(message));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

/** 读取并存档配置时的清洗结果。 */
export interface EntityConfigSanitizeResult {
  /** 清洗后（只保留 Schema 声明过的根层键）的配置。 */
  readonly config: Record<string, Json>;
  /** 因不在当前 Schema 里而被丢弃的过期键（升序，便于稳定展示）。 */
  readonly droppedKeys: readonly string[];
}

/**
 * 按当前 Schema 清洗存量实体配置（「读宽」）。
 *
 * 插件删字段、改了选项名，旧配置里就会留下不再认识的键。这里只丢**根层**未知键，
 * 已声明字段的值原样保留——值本身合不合法由 `validateValue` 决定，不在这里猜。
 *
 * Schema 为 `null`（该实体当前无需配置）时，整份配置都算过期。
 */
export function sanitizeEntityConfig(
  config: Readonly<Record<string, Json>> | undefined,
  schema: JsonSchema | null,
): EntityConfigSanitizeResult {
  const source = config ?? {};

  if (schema === null) {
    // 插件当前没有可用 Schema（未声明 / 解析失败）→ 配置本来也不会被它读到。
    const droppedAll = Object.keys(source).sort();
    return { config: {}, droppedKeys: droppedAll };
  }

  const shape = closedRootProperties(schema);
  if (!shape.closed) {
    // 自由字典 / 无 properties / 空 properties：无从判断哪些键还有意义。
    // **原样保留**而不是清空——「不知道该删什么」不等于「全都该删」，
    // 真清掉了用户会看到配置凭空消失；而且自由字典的额外键本来就是合法的。
    return { config: { ...source }, droppedKeys: [] };
  }

  const next: Record<string, Json> = {};
  const droppedKeys: string[] = [];
  for (const [key, value] of Object.entries(source)) {
    if (shape.declared.has(key)) next[key] = value;
    else droppedKeys.push(key);
  }
  droppedKeys.sort();
  return { config: next, droppedKeys };
}
