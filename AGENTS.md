# wisp — Agent 指南

`wisp-kernel`：AI 实体陪伴运行时内核（独立 headless Node `>= 24`、TypeScript ESM、`@deepseek-ai/cordis` 微内核、Electron 桌面 UI 壳）。仓库：`https://github.com/IriskaDev/wisp`，默认主干 `main`。

## 核心约束

- **环境与构建顺序**：需 Node.js `>= 24.0.0`（内置 `node:sqlite`）。若环境设了 `NODE_ENV=production`，`npm install` 前须覆盖为 `development`。先运行 `npm run build`（编译 `packages/play-api` 与 `packages/plugin-api`），再运行 `npm run typecheck`。
- **TypeScript 严格模式**：开启 `strict`、`noUncheckedIndexedAccess`、`noImplicitOverride`、`exactOptionalPropertyTypes`、`noPropertyAccessFromIndexSignature`、`verbatimModuleSyntax`；禁止 `any`，`src/` 内禁止 `require`（纯 ESM）。
- **架构红线**：
  - `src/` 与 `packages/` **严禁引入任何游戏库或游戏专有概念**（CI 校验零 `mineflayer` / `minecraft` 引用）。
  - **记忆隔离**：禁止跨实体读记忆；禁止让模型自行决定事实的可信类别。
  - **动作线性化**：`ActionArbiter`（`src/entity/arbiter.ts`）最终判定与 `sink.execute` 之间禁止 `await`。
  - **持久化与安全**：状态文件须经 `src/kernel/fsutil.ts` 的 `atomicWriteFile` 落盘，禁止直接 `fs.writeFileSync`；密钥严禁进入日志、转录与版本控制。
- **测试约定**：新增测试须登记到 `tests/verify-step0.mjs` 的 `SUITES` 数组，否则不会被执行。Windows 上跨进程 `SIGINT` 不触达 JS signal 回调，勿用信号测试优雅退出。

## 交付约定（GitHub 工作流）

当前为个人开源维护模式：从最新 `main` 切分支（`<type>/<slug>`），创建 PR 后自行核验并通过 GitHub Actions CI 即合入。

- **合入前本地必跑**：
  ```bash
  npm run build && npm run typecheck && npm run typecheck:negative && npm run verify && npm run test:core
  ```
- **PR 流程**：`gh pr create --base main`（不强制指定审阅者）→ 自查与 CI 通过后 `gh pr merge --merge --delete-branch`（保留分支历史）。
- **自查与规范**：见 [`08-code-review.md`](.agent-workflow/workflows/08-code-review.md)、[`11-branch-commit.md`](.agent-workflow/workflows/11-branch-commit.md)（分支/Commit 唯一权威源）、[`12-pull-request.md`](.agent-workflow/workflows/12-pull-request.md)。

## 文档与工作流索引

- **项目真相源**：需求 [`REQUIREMENTS.md`](REQUIREMENTS.md) ｜ 架构 [`docs/arch-final.md`](docs/arch-final.md) ｜ 开发环境 [`docs/DEVELOPMENT.md`](docs/DEVELOPMENT.md) ｜ 已知问题 [`docs/known-issues.md`](docs/known-issues.md)
- **业务模块（按需加载）**：先查 [`.agent-workflow/modules/index.md`](.agent-workflow/modules/index.md) 按关键词定位，再读 [`docs/modules/`](docs/modules/README.md) 对应正文；更新模块正文后须同步索引表与 `docs/modules/README.md`。
- **工作流程（按需查阅）**：
  - 概览与规范：[01 项目说明](.agent-workflow/workflows/01-project-overview.md) · [02 规则限制](.agent-workflow/workflows/02-rules-constraints.md)
  - 开发与验证：[03 开发](.agent-workflow/workflows/03-development-workflow.md) · [04 编译](.agent-workflow/workflows/04-build-process.md) · [05 测试](.agent-workflow/workflows/05-testing-process.md) · [07 Bug修复](.agent-workflow/workflows/07-bug-fixing.md) · [09 模块分析](.agent-workflow/workflows/09-module-analysis.md) · [10 代码优化](.agent-workflow/workflows/10-code-optimization.md)
  - 评审与发布：[08 代码Review](.agent-workflow/workflows/08-code-review.md) · [11 分支提交](.agent-workflow/workflows/11-branch-commit.md) · [12 PR提交](.agent-workflow/workflows/12-pull-request.md) · [13 CI/CD](.agent-workflow/workflows/13-ci-cd-pipeline.md) · [06 发布](.agent-workflow/workflows/06-release-process.md)

## 任务执行规约

用户发起任务单指令（`创建任务:` / `继续任务` / `查看进行中的任务` / `归档任务` / `废弃任务`）或处理长周期研发任务时，使用 [`.agent-workflow/tasks/`](.agent-workflow/tasks/tasks-guide.md)（模板见 [`.agent-workflow/templates/`](.agent-workflow/templates/)）：

- **存放与扫描**：进行中任务位于 `.agent-workflow/tasks/_active/<YYYYMMDD-slug>.md`（由 Agent 动态扫描，不在本文件维护静态表）；完成或废弃后移入 `_archive/<YYYY-MM>/`。
- **执行流程**：对齐需求与验收标准 → 创建任务单（`STATUS: PLANNING`）并等用户确认计划 → 确认后置为 `IN_PROGRESS`，按 Step List 逐步勾选并追加进度日志 → 恢复中断任务时读元数据、首个未勾选项与近 3 条日志并确认起点。
- **硬性约束**：
  - 用户确认计划前不得改为 `IN_PROGRESS`。
  - 进度日志仅追加，禁止批量补记或改写历史。
  - 遇阻塞置为 `BLOCKED`（风险表状态填 `跟进中`），解除后须先回 `IN_PROGRESS` 并标 `已解除`；禁止从 `BLOCKED` 直接跳到 `DONE`。
  - PR 未合入 `main` 前不得标记 `DONE`；标记 `DONE` 或 `ABANDONED`（须写明根因）后须立即移出 `_active/`。
