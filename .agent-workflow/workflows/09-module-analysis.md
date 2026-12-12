<!-- MODULE: module-analysis -->
<!-- STATUS: DONE -->
<!-- LAST_ANALYZED: 2026-11-24 20:02 -->
<!-- ANALYZER_VERSION: 1.0 -->

# 模块分析

> 模块文档的生成规范、现有模块清单、分析 SOP。

---

## 概述

<!-- CONTENT_START: overview -->

本仓的模块文档有两套，职责不同：

| 位置 | 面向 | 内容 |
|---|---|---|
| `docs/modules/*.md` | 人 + Agent 按需读 | 完整技术参考：职责、调用链、接口、不变量、已知陷阱 |
| `.agent-workflow/modules/*.md` | Agent 快速索引 | 摘要级：职责概述、关键词、关键文件 |

**`docs/modules/` 是唯一真相源**，`.agent-workflow/modules/` 是它的索引层。

### 现有模块清单（12 个）

| 模块 | 行数 | 状态 |
|---|---:|---|
| `kernel` | 3452 | 已实现（分四篇：装配/急停/账本/基础设施） |
| `entity` | 1585 | 已实现 |
| `scheduler` | 1224 | 已实现 |
| `memory` | 1189 | 已实现 |
| `provider` | 901 | 部分实现 |
| `control` | 875 | 已实现 |
| `launcher` | 662 | 已实现 |
| `persona` | 337 | 已实现 |
| `peer` | 137 | 入口已实现 |
| `world` | 77 | 入口已实现 |
| `plugin` | 9 | **占位** |
| `reflex` | 9 | **占位** |

另有 `desktop`（2396）、`provider-config`（2330）、`secrets`（1134）、`telemetry`（106）四个模块。

<!-- CONTENT_END: overview -->

---

## 触发指令

| 指令 | 行为 |
|---|---|
| `分析所有业务模块` | 扫描 `src/` 全部模块，逐个生成/更新 |
| `分析 <模块> 模块` | 只分析指定模块 |
| `完善 <模块> 模块` | 在现有文档上补充，不重写 |
| `重新分析 <模块> 模块` | 覆盖重写 |

**注意**：本仓的模块文档已存在且质量较高（含不变量、双向依赖、验证边界）。默认应"完善"而非"重新分析"，避免冲掉已有内容。

---

## 模块分析 SOP

<!-- CONTENT_START: project_structure_type -->

**项目结构类型**：单包（非 monorepo）。

```
src/
  <module>/
    index.ts          公开出口
    <detail>.ts       内部实现
```

模块之间通过 `index.ts` 交互，不直接 import 对方内部文件。

### 模块边界

| 判据 | 说明 |
|---|---|
| 有独立生命周期（需要 start/stop） | 是模块 |
| 有独立状态（需要持久化） | 是模块 |
| 只提供纯函数 | 是模块，但可能不需要文档 |
| 是另一个模块的子组件 | 不是独立模块 |

<!-- CONTENT_END: project_structure_type -->

<!-- CONTENT_START: doc_path_rule -->

| 文档类型 | 路径 |
|---|---|
| 完整技术参考 | `docs/modules/<module>.md` |
| 模块索引 | `docs/modules/README.md`（模块状态总表） |
| Agent 快速索引 | `.agent-workflow/modules/index.md` |
| Agent 模块摘要 | `.agent-workflow/modules/<module>.md` |

**复杂模块可以分篇**，如 `kernel`：

```
docs/modules/kernel.md              总览
docs/modules/kernel-assembly.md     装配
docs/modules/kernel-halt.md         急停
docs/modules/kernel-ledger.md       账本
docs/modules/kernel-infra.md        基础设施
```

<!-- CONTENT_END: doc_path_rule -->

---

## 模块文档必须包含的六节

### 1. 功能概述

一句话说清这个模块负责什么。**不写"该模块提供了一系列..."这种废话。**

### 2. 数据流向

调用链：谁调它、它调谁。用箭头图。

```
调用方 A → 本模块 → 依赖 B
              ↓
           持久化 C
```

### 3. 核心接口

| 接口 | 签名 | 说明 |
|---|---|---|
| — | — | — |

**必须标出不变量**，例如：

```
tryExecute(action, claim)  不变量：最终 gate 判定与 sink.execute 之间无 await
```

### 4. 依赖关系（含上游依赖 + 下游使用方）

**本仓要求双向都写**：

| 方向 | 内容 |
|---|---|
| 上游依赖 | 本模块 import 谁 |
| 下游使用方 | 谁 import 本模块 |

理由：只看上游不知道该模块的影响面；改它时不知道谁会坏。

### 5. 关键数据结构

持久化的结构要说清：

- 文件路径
- 字段含义
- 是否需要迁移

### 6. 注意事项

**这一节最有价值**，写：

- 已知陷阱
- 反直觉的行为
- 为什么这么设计（如果有更自然的写法但没采用）
- 占位与已实现的区分

---

## 功能概述

<!-- CONTENT_CONTENT_MARKER -->

每个模块文档必须有独立的一句话概述。例：

| 模块 | 概述 |
|---|---|
| `memory` | 按 owner 隔离的持久记忆，SQLite 存储，worker 线程读写 |
| `scheduler` | LLM 许可发放、多维额度、等待槽、prompt 预算 |
| `persona` | 四个初始文件、规范化、内容指纹 |

---

## 数据流向

见上「模块文档必须包含的六节」第 2 项。

---

## 核心接口

见上第 3 项。

---

## 依赖关系（含上游依赖 + 下游使用方）

见上第 4 项。**双向必须都写。**

---

## 关键数据结构

见上第 5 项。

---

## 注意事项

见上第 6 项。

---

## 相关文件

<!-- CONTENT_START: related_files -->

| 文件 | 作用 |
|---|---|
| `docs/modules/README.md` | 模块状态总表 |
| `docs/modules/*.md` | 各模块技术参考 |
| `.agent-workflow/modules/index.md` | Agent 快速索引 |
| `docs/arch-final.md` | 架构唯一真相源（模块间的边界依据） |

<!-- CONTENT_END: related_files -->

---

## 备注

<!-- CONTENT_START: notes -->

### 本仓模块文档的特殊要求

**① 必须区分"设计预留"与"当前行为"**

`plugin` 和 `reflex` 是 9 行占位，但架构里对它们有完整设计。文档必须明确写：

```
状态：占位，设计见 `docs/arch-final.md`，尚未完全接入。
```

**不能让读者以为这些已经能用。**

**② 必须写验证边界**

每个模块文档要说清「哪些验证点覆盖了它、哪些没有」。例：

```
验证覆盖：V1（额度崩溃）、V11（急停拦截）
未覆盖：多实体并发时的调度公平性
```

**③ 已知陷阱要具体**

❌ 不好：「注意并发问题」
✅ 好：「最终 gate 判定与 sink.execute 之间不能有 await，否则线性化边界破坏，V11 会失败」

### 分析新模块时的检查清单

- [ ] 读了 `src/<module>/index.ts` 全部代码
- [ ] 读了模块内部的关键文件
- [ ] 确认了上游依赖（import 了什么）
- [ ] 确认了下游使用方（搜 `from '.*<module>'`）
- [ ] 找到了持久化文件（如果有）
- [ ] 确认了它的验证点覆盖
- [ ] 更新了 `docs/modules/README.md` 的状态表
- [ ] 更新了 `.agent-workflow/modules/index.md`

<!-- CONTENT_END: notes -->

---

<!-- DETECTION_HINTS:
  探测规则：
  - 检查目录: src/（列出所有子目录 = 候选模块）
  - 检查目录: docs/modules/（已有文档）
  - 检查文件: docs/modules/README.md（模块状态表）
  - 检查文件: .agent-workflow/modules/index.md（Agent 索引）
  - 提取: 模块清单、行数、实现状态
-->
