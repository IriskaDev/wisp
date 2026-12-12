<!-- MODULE: branch-commit -->
<!-- STATUS: DONE -->
<!-- LAST_ANALYZED: 2026-11-24 19:02 -->
<!-- ANALYZER_VERSION: 1.0 -->

# 分支提交

> 分支命名规范、Commit message 规范、提交前检查。

> 📌 **本文件是分支命名与 Commit 规范的唯一权威来源**，其余流程（03 开发、07 Bug 修复）均引用本文件。

---

## 分支命名

<!-- CONTENT_START: branch_naming -->

### 格式

```
<type>/<slug>
```

其中 `<type>` 取值：

| type | 用途 | 例 |
|---|---|---|
| `feat/` | 新功能 | `feat/anthropic-protocol`、`feat/http-gateway` |
| `fix/` | 缺陷修复 | `fix/preset-urls`、`fix/mutation-crlf` |
| `docs/` | 纯文档 | `docs/module-implementation`、`docs/architecture-update` |
| `refactor/` | 重构 | `refactor/scheduler-split` |
| `chore/` | 构建/依赖/杂项 | `chore/bump-ws` |

**slug 规则**：

- 小写英文 kebab-case
- 简短描述做什么，不写人名、不写日期
- 全分支名不超过 50 字符

### 从哪切

从最新的 `main` 切：

```bash
git checkout main
git pull
git checkout -b feat/plugin-host
```

### 本仓分支实况

已合并分支（历史）：

```
feat/anthropic-protocol
feat/http-gateway
feat/ui-polish-presets
fix/preset-urls
fix/mutation-crlf
docs/module-implementation
docs/readme-index
```

遵循上述格式。

<!-- CONTENT_END: branch_naming -->

---

## Commit Message

<!-- CONTENT_START: commit_message -->

### 格式

```
<type>: <简短描述>

<可选：详细说明，解释为什么这么改>
```

### type 取值

与分支 type 对应：

| type | 用途 |
|---|---|
| `feat` | 新功能 |
| `fix` | 缺陷修复 |
| `docs` | 文档 |
| `refactor` | 重构 |
| `chore` | 构建/依赖/杂项 |
| `test` | 测试 |

### 实际样例（本仓历史）

```
docs: 归档插件架构 v2-v5 与实施计划，建开发任务单
docs: 新增原型设计区，归档游戏控制插件架构设计
按官方文档修正各供应商 base_url，并补 Anthropic 兼容端点
支持 Anthropic Messages 协议，补齐 Claude 直连
界面重构：视觉基线、三态、预设补齐主流供应商
接入真实 HTTP 网关：实体可调用用户在界面上配置的提供商
修复反证脚本在 CRLF 检出下静默失效
```

**观察**：早期提交不带 type 前缀（中文描述直达），近期开始用 `docs:` / `feat:` 前缀。**新提交统一带 type 前缀。**

### 写作要求

| 项 | 要求 |
|---|---|
| 语言 | 中文为主，技术名词保留英文 |
| 标题长度 | ≤ 50 字 |
| 标点 | 标题末尾不加句号 |
| 信息量 | 说清「改了什么」，不写「优化」「调整」这类空话 |
| 正文 | 有 A/B 取舍或影响面大的改动要写正文 |

### 多行 commit 示例

```bash
git commit -m "$(cat <<'EOF'
feat: 实现插件宿主与身体绑定

按 docs/arch-final.md 插件体系设计实现 M1 范围：
- 契约层：协议类型、JSON Schema 校验、DSL 结构校验
- 宿主：独立端口、双向 RPC、心跳与失联重启
- 身体：bodyEpoch 独立持久化（不借 runEpoch/controlEpoch）

未实现 M2/M3 部分，见任务单 Step List 分期。
EOF
)"
```

<!-- CONTENT_END: commit_message -->

---

## 提交前检查

<!-- CONTENT_START: pre_commit -->

### 必跑清单

```powershell
npm run build
npm run typecheck
npm run typecheck:negative
npm test
```

四条全过才能提交。

### 检查项

| # | 检查 | 怎么查 |
|---|---|---|
| 1 | 能否编译 | `npm run build` |
| 2 | 类型是否严格通过 | `npm run typecheck` |
| 3 | 负例是否仍按预期报错 | `npm run typecheck:negative` |
| 4 | 全量测试是否通过 | `npm test` |
| 5 | 新增测试是否已登记 SUITES | 看 `tests/verify-step0.mjs` |
| 6 | 是否有调试残留 | 搜 `console.log`、`TODO`、`FIXME` |
| 7 | 内核是否引入游戏库 | `grep -r mineflayer src/` 应为空 |
| 8 | 文档是否同步 | 接口变了要看 `docs/modules/` |

### 关于新增测试

**这是最容易漏的一条**：`npm test` 只跑 `tests/verify-step0.mjs` 里 `SUITES` 数组列出的脚本。新增 `tests/*.mjs` 如果不登记，**永远不会被执行**。

登记方式：在 `SUITES` 数组里加一行，含测试 ID 与文件名。

<!-- CONTENT_END: pre_commit -->

---

## 提交与推送

<!-- CONTENT_START: commit_push -->

### 基本流程

```bash
# 1. 看改了什么
git status
git diff

# 2. 精确暂存（不要 git add -A 无脑全加）
git add src/plugin/contract/types.ts
git add tests/plugin-transport.mjs

# 3. 提交
git commit -m "feat: 实现契约层类型定义"

# 4. 推送
git push -u origin feat/plugin-host
```

### 关于 `git add -A`

本仓允许 `git add -A`，但要注意：

- 确认没有把 `dist/`、`node_modules/`、临时文件带进去
- 确认没有把本地调试代码带进去

### 分支保护

`main` 分支通过 GitHub Pull Request 合入，保证每笔合入经过本地检查与 GitHub Actions CI。

<!-- CONTENT_END: commit_push -->

---

## 常见错误

<!-- CONTENT_START: common_mistakes -->

| 错误 | 后果 | 正确做法 |
|---|---|---|
| 直接从 `main` 改代码 | 无法提 PR，或误 push 被拒 | 先切分支 |
| 分支名不带 type | 难以分类，与本仓约定不符 | 用 `feat/` `fix/` 等前缀 |
| commit 只写「优化」「调整」 | 无法追溯改了什么 | 写清具体改动 |
| 新增测试不登记 SUITES | 测试永不执行，形同没写 | 在 `verify-step0.mjs` 登记 |
| 提交前不跑 `npm test` | 把红的分支推上去 | 必跑四条检查 |
| 忘记覆盖 `NODE_ENV` | 装不上 devDependencies | 见 03 开发流程 |

<!-- CONTENT_END: common_mistakes -->

---

<!-- DETECTION_HINTS:
  探测规则：
  - 执行: git log --oneline -30（观察 commit message 风格）
  - 执行: git branch -a（观察分支命名格式）
  - 检查: 是否有 .github/workflows/ 与分支保护配置
  - 检查: package.json 的 scripts 中提交前检查命令
-->
