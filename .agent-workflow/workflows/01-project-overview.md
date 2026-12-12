<!-- MODULE: project-overview -->
<!-- STATUS: DONE -->
<!-- LAST_ANALYZED: 2026-11-24 18:55 -->
<!-- ANALYZER_VERSION: 1.0 -->

# 项目说明

> 项目基本信息、技术栈、架构概览和核心依赖说明。

---

## 概述

<!-- CONTENT_START: overview -->

**项目名称**：`wisp-kernel`（wisp AI 实体陪伴运行时内核）

**一句话简介**：多实体、各有独立人格与记忆、可经插件接入世界、实体之间可互相交流的 AI 陪伴运行时。

**项目用途与目标**：

一期性质是**功能验证，不是产品交付**。目标是验证四项机制能否成立：

| 验证点 | 内容 |
|---|---|
| 记忆隔离 | 多实体共进程时，A 能否读到 B 的记忆 |
| 互聊终止 | 实体互聊是否有界 |
| 模型差异 | 不同模型下实体的行为差异是否可感知 |
| 插件边界 | 游戏适配能否完全不侵入内核 |

**核心功能**：

1. 多实体管理（人格、记忆、关系各自独立）
2. 插件契约（外部适配器进程接入，内核不依赖游戏库）
3. 实体互聊（有界，最多两跳）
4. 全局调度与额度账本
5. 全局急停（持久化状态，崩溃重启后仍停）

<!-- CONTENT_END: overview -->

---

## 技术栈

<!-- CONTENT_START: tech_stack -->

| 项 | 值 | 说明 |
|---|---|---|
| 语言 | TypeScript 5.9.3 | 严格模式全开 |
| 运行时 | Node.js ≥ 24.0.0 | 需要内置 `node:sqlite`（`DatabaseSync`） |
| 模块格式 | ESM（`"type": "module"`） | `module: NodeNext` |
| 包管理 | npm 11.16.0 | 无 monorepo 工具 |
| 构建 | tsc → `dist/` | `npm run build` |
| 测试 | 自定义脚本（`tests/*.mjs`） | 不是 jest/vitest，纯 Node 脚本 |
| 桌面 UI | Electron 45.4.1 | 仅 UI 壳，无业务模块 |

**TypeScript 编译选项**（`tsconfig.json`，全部开启）：

```json
{
  "strict": true,
  "noUncheckedIndexedAccess": true,
  "noImplicitOverride": true,
  "noFallthroughCasesInSwitch": true,
  "exactOptionalPropertyTypes": true,
  "noPropertyAccessFromIndexSignature": true,
  "verbatimModuleSyntax": true
}
```

这几项对写法的硬性影响：

- 可选字段要么不出现，要么显式 `| undefined`
- Record 读取必须用方括号
- 仅类型的 import 必须用 `import type`

<!-- CONTENT_END: tech_stack -->

---

## 架构概览

<!-- CONTENT_START: architecture -->

**架构模式**：多进程，业务集中在独立 headless 内核进程。

```
[Electron 渲染进程]   UI，不持有 API Key 与内核 token
        │ IPC
[Electron 主进程]     窗口、拉起内核、转发控制请求（无业务模块）
        │ 本地 WebSocket + JSON-RPC 2.0（control token）
[wisp-kernel]          独立 headless Node 进程（本文档描述的对象）
        │ 本地 WebSocket + JSON-RPC 2.0（plugin token）
[插件进程]             外部适配器（如 MC），独立仓库，不侵入内核
```

**核心模块划分**：

| 模块 | 职责 |
|---|---|
| `kernel` | 装配、急停、额度账本、基础设施（锁、原子文件、错误、时钟） |
| `entity` | 实体注册、Actor 认知循环、动作仲裁 |
| `scheduler` | LLM 许可、多维额度、等待槽、prompt 预算 |
| `memory` | owner 句柄、SQLite worker、记忆读写 |
| `persona` | 四个初始文件、规范化、内容指纹 |
| `peer` | 实体互聊入口 |
| `plugin` | 插件宿主（当前占位） |
| `reflex` | 反射政策（当前占位） |
| `provider` | LLM 提供商网关 |
| `control` | 控制 API |
| `desktop` | Electron UI |
| `secrets` | 密钥存储与权限 |

**数据流向**：

```
user / peer / world → EntityActor → GlobalScheduler → QuotaLedger → Gateway
                          ↑                              │
                          └──── parseDecision / Fence ←──┘
                                     ├→ memory / owner 转录
                                     └→ ActionArbiter → 插件（或 test sink）
```

<!-- CONTENT_END: architecture -->

---

## 目录结构说明

<!-- CONTENT_START: directory_structure -->

```
wisp/wisp/
├── src/                     源码（12 个模块）
│   ├── main.ts              CLI 入口
│   ├── kernel-entry.ts      内核子进程入口
│   ├── kernel/              装配、急停、账本、基础设施
│   ├── entity/              实体与 Actor
│   ├── scheduler/           调度与 prompt 预算
│   ├── memory/              SQLite 记忆（worker 线程）
│   ├── persona/             人格四文件
│   ├── peer/                互聊
│   ├── plugin/              插件宿主（占位）
│   ├── reflex/              反射政策（占位）
│   ├── world/               世界事件入口
│   ├── provider/            LLM 网关
│   ├── provider-config/     提供商配置与探测
│   ├── secrets/             密钥存储
│   ├── control/             控制 API
│   ├── telemetry/           遥测
│   ├── launcher/            内核客户端
│   └── desktop/             Electron UI
├── tests/                   测试（37 个 .mjs 脚本）
├── docs/                    文档
│   ├── arch-final.md        架构唯一真相源
│   ├── DEVELOPMENT.md       开发环境与构建说明
│   └── modules/             模块技术参考
├── scripts/                 辅助脚本（verify、demo、copy-assets）
└── REQUIREMENTS.md          需求与验证目标唯一真相源
```

<!-- CONTENT_END: directory_structure -->

---

## 核心依赖

<!-- CONTENT_START: dependencies -->

| 依赖名称 | 版本 | 用途 |
|---------|------|------|
| `ws` | ^8.23.0 | WebSocket 服务端与客户端（控制面与插件面） |
| `@types/ws` | ^8.18.2 | ws 的类型定义 |
| `typescript` | ^5.9.3 | 编译器（devDependency） |
| `@types/node` | ^24.19.2 | Node 类型（devDependency） |
| `electron` | ^45.4.1 | 桌面 UI（devDependency） |

**刻意不引入的**：

- 无 Web 框架（HTTP 网关手写）
- 无测试框架（测试是纯 Node 脚本）
- 无 ORM（用内置 `node:sqlite`）
- 无游戏库（内核不得依赖任何游戏库）

<!-- CONTENT_END: dependencies -->

---

## 主要开发者

<!-- CONTENT_START: main_developers -->

| 姓名/工号 | 负责模块 | 说明 |
|---------|---------|------|
| IriskaDev | 整体 | 仓库 owner |

> 依据：`git remote` 指向 `github.com/IriskaDev/wisp.git`，历史提交均来自该账号。

<!-- CONTENT_END: main_developers -->

---

## 相关文件

<!-- CONTENT_START: related_files -->

| 文件 | 作用 |
|---|---|
| `REQUIREMENTS.md` | 需求与验证目标（R1–R5、V1–V6）唯一真相源 |
| `docs/arch-final.md` | 架构唯一真相源（87.5 KB，1050 行） |
| `docs/DEVELOPMENT.md` | 开发环境、构建命令、环境陷阱 |
| `docs/modules/` | 各模块的技术参考 |
| `.agent-workflow/` | 本工作流本身 |
| `AGENTS.md` | Agent 入口索引 |

<!-- CONTENT_END: related_files -->

---

## 备注

<!-- CONTENT_START: notes -->

### 已知环境陷阱

**① `NODE_ENV=production` 会删掉 devDependencies**

本机全局设置了该变量，`npm install` 会跳过并移除 devDependencies。安装前必须：

```powershell
$env:NODE_ENV = "development"
npm install
```

**② 可选 npm 镜像**

若访问默认 `registry.npmjs.org` 较慢，可按需添加 `--registry=https://registry.npmmirror.com`。

**③ Windows 上跨进程信号不生效**

`process.kill(pid, 'SIGINT')` 在 Windows 上是直接终止，不触达 JS signal 事件。测试优雅退出不能靠信号。

**④ 单实例锁**

同一数据目录只允许一个内核实例。强杀后锁残留需手动删除 `<dataDir>/kernel/kernel.lock`。

### 测试组织方式

`npm test` 执行 `npm run build && node tests/verify-step0.mjs`。后者按 `SUITES` 数组依次跑各测试脚本。

**新增测试必须登记到 `tests/verify-step0.mjs` 的 `SUITES` 数组**，否则不会被 `npm test` 执行。

<!-- CONTENT_END: notes -->

---

<!-- DETECTION_HINTS:
  探测规则（Agent 分析时使用）：
  - 检查文件: README.md, REQUIREMENTS.md, package.json, tsconfig.json
  - 检查目录: src/, tests/, docs/, scripts/
  - 提取信息: 项目名称(name字段)、描述、版本、依赖列表、engines.node
  - 主要开发者分析: git remote 指向 IriskaDev/wisp.git；git log 全部提交来自该账号
-->
