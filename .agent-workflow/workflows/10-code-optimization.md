<!-- MODULE: code-optimization -->
<!-- STATUS: DONE -->
<!-- LAST_ANALYZED: 2026-11-24 20:05 -->
<!-- ANALYZER_VERSION: 1.0 -->

# 代码优化

> 技术债识别、优化时机、优先级判断。

---

## 概述

<!-- CONTENT_START: overview -->

**一期不做主动优化。** 一期性质是功能验证，目标是"机制能不能成立"，不是"代码好不好看"。

优化只有两种情况才做：

| 情况 | 做 |
|---|---|
| 优化是完成某个验证点的前提 | ✅ |
| 当前代码阻碍了正确性 | ✅ |
| 代码"不够优雅"但能工作 | ❌ 暂缓改动或建 GitHub Issue 跟踪 |

### 为什么这么定

`REQUIREMENTS.md` 明确：一期验证 V1–V6，不追求可用性或完成度。过早优化会把时间花在验证不到的地方。

<!-- CONTENT_END: overview -->

---

## 触发指令

| 指令 | 行为 |
|---|---|
| `分析代码质量` | 扫描技术债、复杂度、重复、依赖 |
| `优化 <模块>` | 针对指定模块 |

**注意**：本仓一期不建议主动触发。如确需优化，先确认它是否服务于验证点。

---

## 代码质量配置

<!-- CONTENT_START: quality_tools -->

### 已有的强制手段

| 手段 | 配置 | 作用 |
|---|---|---|
| TypeScript 严格模式 | `tsconfig.json` 7 项严格选项 | 类型错误、空值、可选属性、索引访问 |
| 负例检查 | `tests/type-negative/` | 断言"这些写法必须报错" |
| 全量测试 | `tests/verify-step0.mjs` | 行为回归 |

### 没有的

| 工具 | 状态 | 为什么没有 |
|---|---|---|
| ESLint | ❌ | 严格 TS 已覆盖大部分问题 |
| Prettier | ❌ | 单人仓库，格式统一靠习惯 |
| 覆盖率工具 | ❌ | 测试是行为验证，不是覆盖率驱动 |
| 复杂度分析 | ❌ | 一期不优化 |
| 依赖漏洞扫描 | ❌ | 依赖极少（只有 `ws`） |

### 如果要引入

一期结束后再考虑。优先级：

1. `npm audit`（最便宜）
2. 覆盖率（能发现"写了测试但没测到关键路径"）
3. ESLint（如果多人协作）

<!-- CONTENT_END: quality_tools -->

---

## 代码优化 SOP

### 技术债

<!-- CONTENT_START: tech_debt -->

### 已登记的技术债

通过 **GitHub Issues** 追踪需要延后处理的技术债与改进项。

### 发现新的技术债时的处理

1. 判断是否阻碍当前功能/安全性 → 是则立即修复，否则
2. 创建 GitHub Issue 记录上下文与延后原因（`gh issue create`）

<!-- CONTENT_END: tech_debt -->

### 复杂度

<!-- CONTENT_START: complexity -->

**不做量化分析。** 但人工识别两个信号：

| 信号 | 含义 |
|---|---|
| 一个文件超过 800 行 | 可能该拆（`kernel.ts` 已拆成四篇文档但仍是一个大文件） |
| 一个函数超过 100 行 | 可能该拆 |
| 嵌套超过 4 层 | 可读性下降 |

**注意**：行数不是绝对标准。`kernel/state.ts` 可能很短但逻辑复杂，`desktop/projection.ts` 可能很长但都是平铺的映射代码。

<!-- CONTENT_END: complexity -->

### 重复

<!-- CONTENT_START: duplication -->

**一期不主动消重。**

只在以下情况处理：

- 同一段逻辑出现在 3 处以上，且改一处必须同步改其他
- 重复导致了实际的不一致（一处改了另一处没改）

**不处理**：看起来像但其实语义不同的（"偶然重复"）。强行抽象成共用会让两处耦合，反而更难改。

<!-- CONTENT_END: duplication -->

### 性能

<!-- CONTENT_START: performance -->

**一期以正确性优先。** 但有四个地方不能慢：

| 点 | 要求 | 为什么 |
|---|---|---|
| 急停响应 | 立即停止输出 | 安全 |
| 信号退出 | 正常处理而非强杀 | 状态一致性 |
| 持久化 | 原子写，不半写 | 崩溃恢复 |
| 测试 | 全套 < 2 分钟 | 否则不会经常跑 |

**其他都不做性能优化。** 单实体、本地进程、LLM 调用本身就是秒级，微优化没有意义。

### 如果要测性能

```bash
node --cpu-prof tests/<测试>.mjs
```

产出 `.cpuprofile`，Chrome DevTools 打开分析。

<!-- CONTENT_END: performance -->

### 依赖

<!-- CONTENT_START: dependencies -->

**依赖极少是设计选择，不是巧合。**

| 依赖 | 为什么允许 |
|---|---|
| `ws` | WebSocket 标准库，自己实现不现实 |
| `typescript` | 必须 |
| `@types/node` | 必须 |
| `electron` | UI 壳，一期必须有 |

### 引入新依赖的判断

| 问 | 如果答案是"否" |
|---|---|
| 能用 Node 内置 API 实现吗？ | 用内置，不加依赖 |
| 这个依赖会进入内核吗？ | 内核要尽可能少依赖 |
| 它会带来游戏/框架语义吗？ | 会则拒绝（破坏边界） |

**已用内置 API 替代的例子**：

| 需求 | 用了什么 | 没用 |
|---|---|---|
| SQLite | `node:sqlite`（Node 24 内置） | `better-sqlite3` |
| HTTP | `node:http` | express / fastify |
| 测试 | 自建脚本 | jest / vitest |
| 断言 | `node:assert` | chai |

<!-- CONTENT_END: dependencies -->

### 优化建议

<!-- CONTENT_START: suggestions -->

**一期不给优化建议。** 理由是：现在提出的大多数建议都会基于"二期可能会怎样"的猜测，而二期还没定。

**唯一例外**：某处代码已经导致 bug，且修法本身包含优化。这种情况下优化是修复的一部分，不是独立的优化任务。

<!-- CONTENT_END: suggestions -->

---

## 代码质量指标汇总

<!-- CONTENT_START: quality_metrics -->

### 一期关注的指标（只有两个）

| 指标 | 怎么看 | 目标 |
|---|---|---|
| `npm test` 是否全绿 | 每次提交 | 全绿 |
| `npm run typecheck` 是否通过 | 每次提交 | 通过 |

### 一期刻意不看的

| 指标 | 为什么不看 |
|---|---|
| 测试覆盖率 | 一期测的是行为验证点，不是代码覆盖 |
| 圈复杂度 | 不优化 |
| 代码重复率 | 不消重 |
| 依赖新鲜度 | 依赖极少 |
| 构建时间 | 秒级，不是瓶颈 |

<!-- CONTENT_END: quality_metrics -->

---

## 相关文件

<!-- CONTENT_START: related_files -->

| 文件 | 作用 |
|---|---|
| GitHub Issues | 推迟事项与技术债追踪 |
| `REQUIREMENTS.md` | 一期范围（说明为何不优化） |
| `tsconfig.json` | 严格选项（已提供的质量保证） |
| `tests/type-negative/` | 负例检查 |

<!-- CONTENT_END: related_files -->

---

## 备注

<!-- CONTENT_START: notes -->

### 如果一期结束要开始优化，建议顺序

1. **`plugin` / `reflex` 从占位变成实现** —— 这是一期之后的头等大事，不是优化，是功能
2. **清理 GitHub Issues 中积压的技术债** —— 按影响度排序
3. **拆 `kernel/kernel.ts`** —— 如果它继续变大
4. **引入 `npm audit`** —— 最便宜的自动化检查
5. **其他** —— 按实际痛点

### 一个反直觉的结论

本仓代码量不小（约 1.9 万行），但**依赖只有 4 个**（含 dev）。这不是因为刻意追求极简，而是因为：

- 核心逻辑（调度、额度、记忆隔离、急停）都是本仓特有的，没有现成库
- 通用能力（HTTP、SQLite、WebSocket）都有 Node 内置或极轻替代
- 引入框架会带来框架语义，与"边界清晰"的设计目标冲突

**所以"优化依赖"这件事在本仓基本不存在**——已经很少了。

<!-- CONTENT_END: notes -->

---

<!-- DETECTION_HINTS:
  探测规则：
  - 检查文件: tsconfig.json（质量保证手段）
  - 检查项: 仓库 GitHub Issues 中标记为 tech-debt 的事项
  - 检查: 是否有 ESLint / Prettier 配置（本仓无）
  - 检查文件: package.json 的 dependencies（数量极少）
  - 检查目录: tests/type-negative/
-->
