/**
 * `provider.update` / `provider.create` patch 契约编译负例（独立严格 tsc 工程）。
 *
 * 钉住 `protocol` 的类型口径：
 *   - 接受内置两值与**任意合法 slug**（插件协议在运行期才可知，类型层不该
 *     假装知道完整集合）；
 *   - **不接受 null**（update 路径不容许「显式置空再兜默认值」，
 *     那会静默换掉用户正在用的协议族）；
 *   - 不接受空串、数字、对象等非 slug 值。
 *
 * 背景：这个字段早先完全没有出现在 patch 白名单里，界面上改协议被静默丢弃；
 * 后来收紧成两值闭集，又挡住了插件协议 —— 界面能选、保存必被拒。现在由
 * **语法**（slug）而不是**枚举**来约束，运行期的「该协议是否已注册」交给
 * 内核的写严路径判定。
 */

import type { ProviderCreateInput, ProviderUpdateInput } from '../../src/desktop/dto.js';

type Patch = ProviderUpdateInput['patch'];

declare const withProtocol: Patch;
declare const withOmittedProtocol: Patch;

// 正例：两个内置协议字面量都必须可赋值。
export const okOpenai: Patch = { protocol: 'openai-compatible' };
export const okAnthropic: Patch = { protocol: 'anthropic-messages' };
// 正例：插件协议 id 与任意合法 slug 必须可赋值（否则界面选了也存不下）。
export const okPluginProtocol: Patch = { protocol: 'acme-native' };
export const okArbitrarySlug: Patch = { protocol: 'vendor.v2_beta-1' };
// 正例：省略 protocol 表示「保持原值」。
export const okOmitted: Patch = { displayName: '只改名称' };
export const okReadBack: Patch = withProtocol;
export const okOmittedReadBack: Patch = withOmittedProtocol;

// 正例：create 路径同样接受插件协议。
export const okCreatePlugin: ProviderCreateInput = {
  displayName: '插件服务',
  baseUrl: 'https://api.example.com',
  protocol: 'acme-native',
};

// @ts-expect-error update 路径不接受 null —— 不允许「置空再兜默认值」的静默改写
export const badNull: Patch = { protocol: null };

// 空串与任意字符串一样，在 `(string & {})` 下是合法类型 —— 拦它的是运行期
// 语法校验。两处都有对应门禁，改动任一处都会让另一处红：
//   - 主进程 `optionalProtocol`（`src/desktop/main.ts`）
//   - E16 `主进程 optionalProtocol 的 slug 语法门禁（行为级负例）`
//     （`tests/desktop-plugin-provider-ui.mjs`，在隔离 VM 里跑这段真实源码，
//     断言空串 / 含空格 / 路径分隔符 / 超长 / 非字符串全部被拒）

// @ts-expect-error 不接受数字
export const badNumber: Patch = { protocol: 42 };

// 注意：对象值仍会被类型层拒绝，但**不再**靠 `@ts-expect-error` 守 ——
// `(string & {})` 与对象交叉后不可赋值，编译器报错位置随字面量形态浮动，
// 钉一个固定行的负例只会变成脆弱的噪声。真正的门禁在主进程
// `optionalProtocol`（`typeof value !== 'string'` 直接拒），E16 有行为级断言。

// @ts-expect-error 只读契约：patch 上的字段不可被赋值（防止实现就地改入参）
withProtocol.protocol = 'anthropic-messages';
