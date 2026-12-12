/**
 * renderer 侧 `window.wisp` 的类型声明（design.md §11.5：用纯 DTO 声明提供类型）。
 *
 * 这是 .d.ts，只在 typecheck 时被读取；运行时不存在，因此 renderer 拿不到
 * 任何实现或能力。
 */

import type { WispBridge } from '../../desktop/dto.js';

declare global {
  interface Window {
    readonly wisp: WispBridge;
  }
}

export {};
