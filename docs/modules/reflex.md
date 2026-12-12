# reflex：反射层（已退役归档）

> 状态：**已退役（Wave 4 / T4.1）** · 原目录 `src/reflex/` 及旧 `wisp-plugin/2` / `wisp-hsm/2` 反射契约已移除。

## 退役说明

旧架构在内核侧维护了一套耦合于 `wisp-plugin/2` 与 `wisp-hsm/2` DSL 的反射政策存储与来源分类校验（`src/reflex/`、`src/plugin/contract/reflex.ts`、`src/plugin/override/reflex-policy.ts`）。随着内核全面迁移至 `@deepseek-ai/cordis` L0/L1 微内核架构：

1. **职责下沉至游戏插件内部**：毫秒级物理自保 / 本地高频条件响应属于具体游戏的执行侧细节（例如在游戏插件的独立 Worker 进程内部直接执行），内核不再为特定游戏的反射通道、来源枚举或 DSL 候选维护协议契约。
2. **急停优先级保留**：内核全局急停（`Kernel.halt()`）通过 `CordisHost.dispatchHalt()` 广播 `kernel/halt`，各游戏插件在收到急停事件后立即切断执行侧输出并强杀/停稳本地 Worker。
3. **非阻塞异步决策由多循环承担**：需要异步后台规划或复盘时，插件通过 L0/L1 `ctx.entities` 独立后台循环（如 `reflection` 循环，见 `MK12`）与 `EntityLoopRunner` 原生 Tool Calling 协作，不阻断前台对话。

参见最新微内核插件参考：[plugin.md](plugin.md) 与 [kernel.md](kernel.md)。
