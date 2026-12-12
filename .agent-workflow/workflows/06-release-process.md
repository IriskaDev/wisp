<!-- MODULE: release-process -->
<!-- STATUS: DONE -->
<!-- LAST_ANALYZED: 2026-11-24 19:55 -->
<!-- ANALYZER_VERSION: 1.0 -->

# 发布流程

> 版本管理、发布方式、制品说明。

---

## 概述

<!-- CONTENT_START: overview -->

**一期没有"发布"环节。**

wisp 是**本地运行的桌面应用**，不是服务端。所谓"发布"指：

| 场景 | 一期状态 |
|---|---|
| 本地构建产物自用 | ✅ 有（`npm run build`） |
| 分发给他人 | ❌ 无打包、无安装器 |
| 服务端部署 | ❌ 不适用（是本地进程） |
| npm 包发布 | ❌ `private: true` |

**一期性质是功能验证，不是产品交付**（见 `REQUIREMENTS.md`）。因此没有版本号策略、没有 CHANGELOG 强制、没有发布分支。

<!-- CONTENT_END: overview -->

---

## 版本管理

<!-- CONTENT_START: versioning -->

| 项 | 现状 |
|---|---|
| `package.json` 的 `version` | `0.1.0`，一期未随提交递增 |
| git tag | 无 |
| 语义化版本 | 未启用 |
| 分支策略 | 单一 `main`，无 release 分支 |

**为什么不做**：一期只有一个人本地使用，没有"给谁交付哪个版本"的需求。加了版本管理反而增加无谓成本。

**什么时候要加**：出现以下任一情况时再引入：

- 需要给别人安装使用
- 需要与 wisp-plugin-minecraft 做版本兼容约束
- 需要回溯"某个行为是哪个版本引入的"

<!-- CONTENT_END: versioning -->

---

## 环境配置

<!-- CONTENT_START: environments -->

| 环境 | 用途 | 数据目录 |
|---|---|---|
| 本地开发 | 跑起来看行为 | `~/.wisp` 或 `WISP_DATA_DIR` |
| 测试 | 自动化验证 | 临时目录（测试脚本自建） |

**没有 staging / production**——本地进程，不存在多地部署。

### 数据目录

```
<dataDir>/                     默认 ~/.wisp
  kernel/                      调用账、提供商配置、实例锁
  entities/                    各实体（人格、记忆、转录）
  telemetry/                   指标
```

用 `WISP_DATA_DIR` 隔离，避免污染：

```powershell
$env:WISP_DATA_DIR = "D:\temp\wisp-test"
```

<!-- CONTENT_END: environments -->

---

## 变更日志

<!-- CONTENT_START: changelog -->

**没有静态 `CHANGELOG.md`。** 变更记录主要依托：

| 来源 | 内容 |
|---|---|
| git log | 每个 commit 的 message（规范见 `11-branch-commit.md`） |
| GitHub Releases / PR | PR 描述中的变更摘要、原因与验证结果 |

<!-- CONTENT_END: changelog -->

---

## 发布 SOP

<!-- CONTENT_START: release_branch -->

**不适用。** 无发布分支，改动合入 `main` 即为"当前版本"。

<!-- CONTENT_END: release_branch -->

<!-- CONTENT_START: version_bump_cmd -->

**不适用。** 一期不递增版本号。

<!-- CONTENT_END: version_bump_cmd -->

<!-- CONTENT_START: changelog_cmd -->

**不适用。** 见上「变更日志」。

<!-- CONTENT_END: changelog_cmd -->

<!-- CONTENT_START: release_build_cmd -->

产出可运行的构建：

```bash
npm run build
```

产物在 `dist/`，用 `npm start` 或 `npm run ui` 运行。

<!-- CONTENT_END: release_build_cmd -->

<!-- CONTENT_START: release_test_cmd -->

```bash
npm test
```

必须全绿才认为"这个构建可用"。

<!-- CONTENT_END: release_test_cmd -->

<!-- CONTENT_START: package_cmd -->

**不适用。** 无打包环节（不产出 exe / dmg / AppImage）。

`npm run ui` 直接用 Electron 跑 `dist/desktop/main.js`。

<!-- CONTENT_END: package_cmd -->

<!-- CONTENT_START: tag_cmd -->

**不适用。** 不打 tag。

<!-- CONTENT_END: tag_cmd -->

<!-- CONTENT_START: deploy_cmd -->

**不适用。** 本地进程，无部署。

<!-- CONTENT_END: deploy_cmd -->

---

## Hotfix 发布流程

<!-- CONTENT_START: hotfix_release -->

**不适用。** 无发布版本，因此无 hotfix 概念。

修一个问题就是一次正常的分支 → PR → 合入，见 `11-branch-commit.md` 与 `12-pull-request.md`。

<!-- CONTENT_END: hotfix_release -->

---

## 相关文件

<!-- CONTENT_START: related_files -->

| 文件 | 作用 |
|---|---|
| `package.json` | 版本号（当前 0.2.0）、scripts |
| `REQUIREMENTS.md` | 一期范围定义 |

<!-- CONTENT_END: related_files -->

---

## 备注

<!-- CONTENT_START: notes -->

### 如果要开始发布，需要补什么

| 步骤 | 说明 |
|---|---|
| 1 | 版本策略：何时 bump、bump 哪一位 |
| 2 | 打包：Electron builder / forge 之类，产出安装器 |
| 3 | 分发渠道：npm package / GitHub Releases |
| 4 | 与插件的版本兼容约束（`engines.wisp` 与 `@wisp/plugin-api` semver） |
| 5 | 数据目录迁移（用户升级后旧数据怎么办） |

**第 4 项尤其重要**：`wisp-plugin-minecraft` 是独立仓库独立版本，协议不兼容时需要能检测并拒绝。

<!-- CONTENT_END: notes -->

---

<!-- DETECTION_HINTS:
  探测规则：
  - 检查文件: package.json 的 version / private 字段
  - 检查文件: CHANGELOG.md（本仓无）
  - 检查: 是否有 electron-builder / forge 配置（本仓无）
  - 执行: git tag（本仓无）
-->
