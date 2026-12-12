# 开发环境

## 环境要求

| 项 | 要求 | 说明 |
|---|---|---|
| Node.js | **≥ 24.0.0** | 需要内置 `node:sqlite`（`DatabaseSync` / `StatementSync`），避免为 Electron ABI 重编译原生模块 |
| npm | 随 Node 附带 | — |

## 首次安装

```bash
npm install
```

### ⚠️ 已知陷阱：`NODE_ENV=production` 会删掉 devDependencies

**本机（及部分 CI 环境）全局设置了 `NODE_ENV=production`**，此时 `npm install` 会：

1. 跳过 devDependencies 的安装
2. 若已安装，会将其**移除**（实测 `removed 3 packages`）

表现为 `npm install` 显示 "up to date" 但 `node_modules/` 不存在或不含 typescript。

**解决**：安装前覆盖该变量。

```powershell
# PowerShell
$env:NODE_ENV = "development"
npm install
```

```bash
# bash
NODE_ENV=development npm install
```

**验证安装成功**：

```bash
npm ls --depth=0
# 应看到 @types/node 与 typescript
```

## 可选 npm 镜像

若访问默认 `registry.npmjs.org` 较慢，可临时指定镜像安装：

```bash
npm install --registry=https://registry.npmmirror.com
```

不建议将个人 `.npmrc` 写入版本库，以命令行参数覆盖更稳妥。

## 常用命令

| 命令 | 作用 |
|---|---|
| `npm run build` | 编译到 `dist/` |
| `npm run build:watch` | 监听编译 |
| `npm run typecheck` | 只做类型检查，不产出 |
| `npm start` | 运行编译后的内核 |
| `npm run dev` | 直接运行 TS 源码（`--experimental-strip-types`） |
| `npm run verify` | 骨架验收脚本（需先 build） |
| `npm run clean` | 删除 `dist/` |

## 数据目录

内核启动时创建并使用数据目录，默认 `~/.wisp`，可用环境变量覆盖：

```bash
WISP_DATA_DIR=/path/to/data npm start
```

目录结构见 `docs/arch-final.md` §3.3：

```
<dataDir>/
  kernel/        调用账、提供商配置、实例锁
  entities/      各实体目录（由 EntityManager 按实体创建）
  telemetry/     调用账与指标
```

## 单实例锁

同一数据目录**只允许一个内核实例**（`docs/arch-final.md` §1.2 第 5 条）。
第二个实例会被拒绝并提示锁文件路径与记录的 pid。

若上一个实例被强杀导致锁残留：

1. 确认该 pid 已不存在
2. 删除 `<dataDir>/kernel/kernel.lock`
3. 重新启动

> 后续阶段会加入进程存活探测，自动区分「真实占用」与「崩溃残留」，届时不再需要手动清理。

## 验收

```bash
npm run build
npm run verify
```

覆盖四项：目录骨架创建、锁文件写入、第二实例被拒绝、`stop()` 后可重新启动。

## 关于信号退出的说明

**Windows 上不要用跨进程信号测试优雅退出**：`process.kill(pid, 'SIGINT')` 在 Windows 上是直接终止进程，
不会触达 JS 的 signal 事件，`stop()` 的清理逻辑不会执行。

生产环境的退出由控制面触发（`docs/arch-final.md` §5.7 全局急停与恢复），
验证脚本 `scripts/verify-skeleton.mjs` 直接调用同一 API 路径。
