<!-- MODULE: development-workflow -->
<!-- STATUS: DONE -->
<!-- LAST_ANALYZED: 2026-11-24 19:00 -->
<!-- ANALYZER_VERSION: 1.0 -->

# 开发流程

> 本地开发环境搭建、日常开发循环、调试方式。

---

## 环境准备

<!-- CONTENT_START: environment -->

### 前置要求

| 项 | 要求 | 检查命令 |
|---|---|---|
| Node.js | **≥ 24.0.0**（需要 `node:sqlite`） | `node --version` |
| npm | 随 Node 附带 | `npm --version` |

本机实测：Node v24.18.0，npm 11.16.0。

### 首次安装

```powershell
# 若环境设置了 NODE_ENV=production，必须先覆盖
$env:NODE_ENV = "development"
npm install
```

```bash
# bash 环境
NODE_ENV=development npm install
```

**验证安装成功**：

```bash
npm ls --depth=0
# 应看到 @types/node 与 typescript
```

### 为什么必须覆盖 NODE_ENV

本机全局设置有 `NODE_ENV=production`。此时 `npm install` 会：

1. 跳过 devDependencies 安装
2. 若已安装，会**移除**它们（实测 `removed 3 packages`）

表现为 `npm install` 显示 "up to date" 但 `node_modules/` 不存在或不含 typescript。

<!-- CONTENT_END: environment -->

---

## 日常开发循环

<!-- CONTENT_START: dev_cycle -->

### 常用命令

| 命令 | 作用 | 何时用 |
|---|---|---|
| `npm run build` | 编译到 `dist/` | 改完代码后 |
| `npm run build:watch` | 监听编译 | 长时间开发 |
| `npm run typecheck` | 只类型检查 | 快速验证 |
| `npm run dev` | 直接跑 TS 源码（`--experimental-strip-types`） | 不想等编译 |
| `npm start` | 跑编译后的内核 | 验证构建产物 |
| `npm test` | build + 全量测试 | 提交前必跑 |
| `npm run verify` | 骨架验收 | 改内核骨架后 |
| `npm run typecheck:negative` | 负例类型检查 | 改类型定义后 |
| `npm run ui` | 启动 Electron UI | 验证界面 |
| `npm run clean` | 删除 `dist/` | 构建异常时 |

### 典型循环

```
1. 改源码
2. npm run typecheck          # 快速发现类型错
3. npm run build              # 确认能编译
4. node tests/<相关测试>.mjs   # 单个测试快速验证
5. npm test                   # 全量回归
6. 提交
```

### 单测试运行

测试是独立 Node 脚本，可直接执行：

```bash
node tests/verify-step0.mjs           # 全量
node tests/plugin-transport.mjs       # 单个
node tests/provider-config-crud.mjs   # 单个
```

<!-- CONTENT_END: dev_cycle -->

---

## 调试方式

<!-- CONTENT_START: debugging -->

### 定位问题的顺序

1. **类型层面**：`npm run typecheck` → 先排除编译期错误
2. **单元层面**：跑对应测试脚本，看断言在哪一步失败
3. **集成层面**：`npm run ui` 或 `npm start`，用真实数据目录跑
4. **日志**：内核把日志写到 stdout/stderr，UI 模式下看终端

### 数据目录隔离

测试不应污染用户数据。用 `WISP_DATA_DIR` 指向临时目录：

```powershell
$env:WISP_DATA_DIR = "D:\temp\wisp-test"
npm start
```

### 常见故障

| 现象 | 原因 | 处理 |
|---|---|---|
| `npm install` 后没有 typescript | `NODE_ENV=production` | 覆盖变量重装 |
| 启动报锁冲突 | 上一个实例未正常退出 | 确认进程已死，删 `<dataDir>/kernel/kernel.lock` |
| 测试说找不到 `dist/main.js` | 没 build | `npm run build` |
| 反证脚本静默通过 | CRLF 检出导致文本比对失效 | 检查行尾（历史提交 `99c5a75` 修过） |
| Windows 上信号退出不生效 | `process.kill` 在 Windows 是强杀 | 不靠信号测优雅退出，直接调 API |

### 内核单实例锁

同一数据目录**只允许一个内核实例**。第二个会被拒绝并提示锁文件路径与记录的 pid。

强杀后的清理：

```powershell
# 1. 确认 pid 已不存在
Get-Process -Id <pid> -ErrorAction SilentlyContinue
# 2. 删除锁
Remove-Item "$env:USERPROFILE\.wisp\kernel\kernel.lock"
```

<!-- CONTENT_END: debugging -->

---

## 代码组织要求

<!-- CONTENT_START: code_organization -->

### 新增模块的步骤

1. 在 `src/<module>/` 建目录
2. `index.ts` 作为公开出口
3. 在 `kernel/kernel.ts` 装配（如果需要生命周期）
4. 在 `docs/modules/` 建同名文档
5. 在 `docs/modules/README.md` 的模块表登记
6. 新增测试并在 `tests/verify-step0.mjs` 的 `SUITES` 登记

### 修改现有模块前必须读

| 要改什么 | 先读什么 |
|---|---|
| 任何模块 | `docs/modules/<module>.md` |
| 跨越多个模块 | `docs/arch-final.md` 对应章节 |
| 插件/反射相关 | `docs/modules/plugin.md` 与 `docs/arch-final.md` |
| 需求相关 | `REQUIREMENTS.md` |

### 文档同步要求

| 改动 | 必须同步 |
|---|---|
| 模块接口变化 | `docs/modules/<module>.md` |
| 架构决策变化 | `docs/arch-final.md` |
| 需求/验证点变化 | `REQUIREMENTS.md` |
| 业务模块索引变化 | `.agent-workflow/modules/index.md` |

<!-- CONTENT_END: code_organization -->

---

<!-- DETECTION_HINTS:
  探测规则：
  - 检查文件: package.json 的 scripts 段
  - 检查文件: docs/DEVELOPMENT.md
  - 检查文件: .nvmrc / engines 字段（本仓用 engines.node >= 24.0.0）
  - 提取: 构建命令、测试命令、开发命令、环境变量
-->
