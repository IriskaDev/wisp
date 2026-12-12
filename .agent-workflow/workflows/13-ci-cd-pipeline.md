<!-- MODULE: ci-cd-pipeline -->
<!-- STATUS: DONE -->
<!-- LAST_ANALYZED: 2026-12-12 17:00 -->
<!-- ANALYZER_VERSION: 1.0 -->

# CI/CD 流程（GitHub Actions）

> 流水线配置、本地检查清单与环境变量说明。

---

## 概述

<!-- CONTENT_START: overview -->

本仓库使用 **GitHub Actions**（[`.github/workflows/ci.yml`](../../.github/workflows/ci.yml)）在 `push main` 与 `pull_request -> main` 时自动执行全套构建与验证。

| 环节 | 现状 |
|---|---|
| 自动构建 | ✅ GitHub Actions（`npm run build`） |
| 类型与负例检查 | ✅ GitHub Actions（`typecheck` + `typecheck:negative`） |
| 骨架与核心测试 | ✅ GitHub Actions（`verify` + `test:core`） |
| 内核无游戏库边界检查 | ✅ GitHub Actions（`grep mineflayer\|minecraft`） |
| 自动发布 | 手动 `npm publish` / GitHub Releases |

<!-- CONTENT_END: overview -->

---

## 流水线配置

### 触发规则

<!-- CONTENT_START: trigger_rules -->

| 事件 | 分支 | 执行任务 |
|---|---|---|
| `push` | `main` | `check` |
| `pull_request` | 目标分支 `main` | `check` |

<!-- CONTENT_END: trigger_rules -->

### 流水线阶段（`.github/workflows/ci.yml`）

<!-- CONTENT_START: pipeline_stages -->

运行环境：`ubuntu-latest` · Node.js `24` · `NODE_ENV=development`

```text
1. actions/checkout@v4
2. actions/setup-node@v4 (node-version: '24', cache: npm)
3. npm ci
4. npm run build               # 编译 packages/{play-api,plugin-api} + src/ + 资源
5. npm run typecheck           # tsc --noEmit
6. npm run typecheck:negative  # 负例类型检查
7. npm run verify              # 内核骨架验收
8. npm run test:core           # fast + core 测试套件
9. 游戏边界校验                  # 确认 src/ 与 packages/ 不含 mineflayer|minecraft
```

> **注意 `NODE_ENV`**：部分宿主机全局设置了 `NODE_ENV=production`，会导致 `npm install`/`npm ci` 跳过或删除 `devDependencies`。本地与 CI 均需显式设置 `NODE_ENV=development`。

<!-- CONTENT_END: pipeline_stages -->

---

## 本地预检命令

<!-- CONTENT_START: automated_checks -->

提交与创建 PR 前，建议在本地运行与 CI 一致的命令：

```bash
NODE_ENV=development npm install
npm run build
npm run typecheck
npm run typecheck:negative
npm run verify
npm run test:core
```

常用诊断与查看 CI 状态命令：

```bash
gh pr checks --watch
gh run list --limit 5
gh run view --log-failed
```

<!-- CONTENT_END: automated_checks -->

---

## 密钥与环境变量

<!-- CONTENT_START: secrets -->

| 变量 | 作用 | 默认值 |
|---|---|---|
| `WISP_DATA_DIR` | 运行时数据目录 | `~/.wisp` |
| `NODE_ENV` | 控制 npm devDependencies 安装 | 需设 `development` |

运行时密钥（LLM API Key）仅存于用户本机 `<dataDir>/kernel/secrets.json`（限制仅当前用户可读），绝不进入 Git 仓库或 CI 日志。

<!-- CONTENT_END: secrets -->

---

<!-- DETECTION_HINTS:
  探测规则：
  - 检查文件: .github/workflows/ci.yml
  - 检查文件: package.json 的 scripts
  - 提取: 触发条件、Node 版本、门禁命令、环境变量
-->
