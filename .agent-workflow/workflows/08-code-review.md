<!-- MODULE: code-review -->
<!-- STATUS: DONE -->
<!-- LAST_ANALYZED: 2026-11-24 19:10 -->
<!-- ANALYZER_VERSION: 1.0 -->

# 代码 Review

> 评审规则、评审人、自查清单。

---

## 本仓的评审规则

<!-- CONTENT_START: review_policy -->

**当前为个人开源维护模式，不强制指定 PR 评审人；待 CI 通过并完成自查后合入。**

来源：`AGENTS.md` 的「本工程的交付约定（GitHub 工作流）」一节。

### 具体规则

- 使用 `gh pr create --base main` 创建 PR，不强制指定审阅者
- 使用 `gh pr merge --merge --delete-branch` 合入 `main`
- 合入前仍须自行完成：本地 `npm run test:core` 全绿、`build` 与 `typecheck` 通过

### 何时恢复评审

当本工程引入多维护者协同时，在 `.github/CODEOWNERS` 与 `AGENTS.md` 的「交付约定」中补充审阅规则即可。

### 与多视角自审的关系

代码深度检查可由 AI 多视角盲审或专项自查覆盖，**与 GitHub PR 强制阻塞审阅者配置不是同一件事**：

| | PR 评审人 | 多视角自审 |
|---|---|---|
| 范围 | 每个 PR | 重要功能开发与安全边界改动 |
| 触发 | 提 PR 时 | 实现完成后、合入前 |
| 目的 | 仓库权限与合入把关 | 覆盖设计、实现、隔离与可测性 |

<!-- CONTENT_END: review_policy -->

---

## 自查清单

<!-- CONTENT_START: self_check -->

不设评审人**不等于不评审**。提交前必须自查：

### 功能性

| # | 检查 |
|---|---|
| 1 | 改动是否解决了目标问题，而不是绕过它 |
| 2 | 边界情况是否覆盖（异常输入、空值、并发） |
| 3 | 是否引入了新的失败模式 |

### 架构一致性

| # | 检查 |
|---|---|
| 1 | 是否遵守了 `docs/arch-final.md` 的边界 |
| 2 | 内核是否引入了游戏库（`grep -r mineflayer src/` 应为空） |
| 3 | 是否有跨实体读记忆的路径 |
| 4 | `ActionArbiter` 的线性化边界是否保持（判定与 execute 之间无 await） |
| 5 | 类型是否用了 `any` 绕过 |

### 测试

| # | 检查 |
|---|---|
| 1 | 新增行为是否有测试 |
| 2 | 新增测试是否登记到 `SUITES` |
| 3 | `npm test` 是否全绿 |
| 4 | 是否有测试只测了 happy path |

### 文档

| # | 检查 |
|---|---|
| 1 | 接口变化是否同步了 `docs/modules/` |
| 2 | 架构决策变化是否同步了 `docs/arch-final.md` |
| 3 | 新增推迟项是否记入 GitHub Issue |

### 清理

| # | 检查 |
|---|---|
| 1 | 是否有调试用 `console.log` 残留 |
| 2 | 是否有 `TODO` / `FIXME` 未处理（如有，是否已建 GitHub Issue 追踪） |
| 3 | 是否有注释掉的代码 |
| 4 | 是否把临时文件带进了提交 |

<!-- CONTENT_END: self_check -->

---

## 关注点清单

<!-- CONTENT_START: focus_points -->

本仓的特殊之处，评审（自查）时要特别注意：

### 时序与并发

| 点 | 为什么重要 |
|---|---|
| `ActionArbiter` 的线性化 | 最终 gate 判定与 sink 调用之间不能有 await，否则竞态 |
| `controlEpoch` / `runEpoch` 递增时机 | 错了会导致旧结果被接受 |
| 急停时的清理顺序 | 顺序错了会留下未释放的资源 |
| 心跳失联判定 | 太敏感会误杀，太钝会卡住 |

### 隔离

| 点 | 为什么重要 |
|---|---|
| MemoryHandle 是否可能跨实体 | V1 验证点，破了整个验证失效 |
| 插件角色能否调 control 方法 | 角色隔离，破了会有越权 |
| 事实的可信类别由谁定 | 模型自己定会导致信息升格 |

### 持久化

| 点 | 为什么重要 |
|---|---|
| 是否用了 `atomicWriteFile` | 直接 write 会在崩溃时留半个文件 |
| 额度账本是否先落盘再发请求 | 顺序反了会被「崩溃重启」绕过 |
| 急停状态是否先落盘 | 否则崩溃重启会恢复运行 |

<!-- CONTENT_END: focus_points -->

---

## PR 描述要求

<!-- CONTENT_START: mr_description -->

即使是直接合入，PR 描述也要写清：

```markdown
## 改了什么

- 具体改动 1
- 具体改动 2

## 为什么这么改

（有取舍时说明选了什么、为什么）

## 怎么验证的

- [ ] `npm run build` 通过
- [ ] `npm run typecheck` 通过
- [ ] `npm test` 通过
- [ ] 特定场景手工验证（写明步骤）

## 影响面

（是否影响现有调用方、是否需要迁移）
```

**不要只写标题不写正文。** 合入后再回看时，正文是唯一的上下文来源。

<!-- CONTENT_END: mr_description -->

---

<!-- DETECTION_HINTS:
  探测规则：
  - 检查文件: AGENTS.md 的「交付约定（GitHub 工作流）」一节
  - 检查文件: .github/CODEOWNERS（如启用）
  - 检查文件: .github/PULL_REQUEST_TEMPLATE.md
  - 提取: 评审规则、PR 模板、自查与 CI 门禁
-->
