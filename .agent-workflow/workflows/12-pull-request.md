<!-- MODULE: pull-request -->
<!-- STATUS: DONE -->
<!-- LAST_ANALYZED: 2026-12-12 17:00 -->
<!-- ANALYZER_VERSION: 1.0 -->

# PR 提交（GitHub Pull Request）

> Pull Request 创建流程、描述模板、CI 检查与合入规则。

---

## 本仓的 PR 规则

<!-- CONTENT_START: mr_policy -->

**托管平台**：GitHub（`https://github.com/IriskaDev/wisp`），默认主干分支为 `main`，使用 `gh` CLI 操作。

**当前为个人开源维护模式：创建 PR 后待 GitHub Actions CI 通过即可合入，不强制指定审阅者。**

依据 `AGENTS.md`：

> - 使用 `gh pr create --base main` 创建 PR，不强制指定审阅者
> - 使用 `gh pr merge --merge --delete-branch` 合入 `main`（保留分支历史）
> - 合入前本地必须通过：`npm run build && npm run typecheck && npm run typecheck:negative && npm run verify && npm run test:core`

### 分支与合入规范

- 默认使用 Merge Commit（`--merge`），保留特性分支历史，便于按 commit 追溯设计与回滚：
  `Merge pull request #<num> from IriskaDev/<branch>`

<!-- CONTENT_END: mr_policy -->

---

## 创建 PR 前

<!-- CONTENT_START: before_mr -->

### 必跑清单

```bash
npm run build
npm run typecheck
npm run typecheck:negative
npm run verify
npm run test:core
```

### 检查清单

| # | 检查 |
|---|---|
| 1 | 分支已推送（`git push -u origin <branch>`） |
| 2 | 分支基于最新 `main`（必要时 `git rebase origin/main`） |
| 3 | 工作区无未提交或意外带入的临时文件 |
| 4 | Commit message 符合 [`11-branch-commit.md`](11-branch-commit.md) 规范 |
| 5 | 新增测试已登记到 `tests/verify-step0.mjs` 的 `SUITES` |
| 6 | 对应模块文档与索引已同步 |

### 基于最新 main

```bash
git fetch origin
git rebase origin/main
# 如有冲突，解决后
git push --force-with-lease
```

<!-- CONTENT_END: before_mr -->

---

## PR 描述模板（与 `.github/PULL_REQUEST_TEMPLATE.md` 一致）

<!-- CONTENT_START: mr_template -->

```markdown
## 改了什么

- 具体改动 1（文件 / 模块 / 函数级）
- 具体改动 2

## 为什么这么改

背景与动机。有 A/B 取舍时说明选了哪个、为什么。

## 怎么验证的

- [ ] `npm run build` 通过
- [ ] `npm run typecheck` 通过
- [ ] `npm run typecheck:negative` 通过
- [ ] `npm run verify` 通过
- [ ] `npm run test:core` 通过（或全量 `npm test`）
- [ ] 特定场景手工验证：<步骤>

## 影响面

- 是否影响现有调用方 / 插件 API：
- 是否需要数据迁移：
- 是否存在破坏性变更：

## 关联

- Issue：Closes #
- 任务单：`.agent-workflow/tasks/_active/<id>.md`
- 相关文档：
```

<!-- CONTENT_END: mr_template -->

---

## 创建、等待 CI 与合入

<!-- CONTENT_START: create_merge -->

### 创建 PR

```bash
git push -u origin feat/my-change
gh pr create --base main --title "feat: 简短标题" --body-file /path/to/pr-body.md
```

### 观察 CI 与合入

```bash
# 查看 GitHub Actions 检查状态
gh pr checks --watch

# 本地复核与 CI 通过后合入并删除远端特性分支
gh pr merge --merge --delete-branch
```

### 合入后本地清理

```bash
git checkout main
git pull
git branch -d feat/my-change
```

---

## 任务单收尾

如果本次 PR 对应任务单（`.agent-workflow/tasks/_active/<id>.md`）：

1. 把 `STATUS` 改为 `DONE`
2. 更新 `LAST_UPDATED`
3. 勾选验收清单里的「PR 已合入目标分支」
4. 把任务文件移到 `.agent-workflow/tasks/_archive/<YYYY-MM>/`

**未合入不能标 DONE。**

<!-- CONTENT_END: create_merge -->

---

## 常见问题

<!-- CONTENT_START: common_issues -->

| 现象 | 原因 | 处理 |
|---|---|---|
| PR 显示有冲突 | 分支基于旧 `main` | `git fetch origin && git rebase origin/main && git push --force-with-lease` |
| GitHub Actions CI 失败 | 本地漏跑检查或环境差异 | `gh run view --log-failed` 查看失败日志 |
| 忘记同步文档 | — | 合入前对照 `docs/modules/` 与 `.agent-workflow/modules/index.md` |

### 自检补偿

不设强制评审人时，建议通过以下手段保持质量：

1. 按 [`08-code-review.md`](08-code-review.md) 自查清单逐项核对
2. 涉及记忆隔离、人格指纹、配额账本、急停门控等关键不变量时，在本地跑全量 `npm test` 并可借助 AI 多视角辅助复核

<!-- CONTENT_END: common_issues -->

---

<!-- DETECTION_HINTS:
  探测规则：
  - 检查文件: AGENTS.md 的「GitHub 工作流」约定
  - 检查文件: .github/PULL_REQUEST_TEMPLATE.md 与 .github/workflows/ci.yml
  - 提取: PR 规则、gh CLI 命令、CI 门禁、合入方式
-->
