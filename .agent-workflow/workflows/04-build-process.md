<!-- MODULE: build-process -->
<!-- STATUS: DONE -->
<!-- LAST_ANALYZED: 2026-11-24 19:05 -->
<!-- ANALYZER_VERSION: 1.0 -->

# 编译流程

> 构建命令、产物路径、编译产物与资源拷贝。

---

## 构建命令

<!-- CONTENT_START: build_commands -->

| 命令 | 作用 | 产物 |
|---|---|---|
| `npm run build` | 全量构建 | `dist/` |
| `npm run build:watch` | 监听模式 | `dist/`（增量） |
| `npm run typecheck` | 只类型检查 | 无 |
| `npm run clean` | 删除产物 | — |

### build 实际执行什么

```json
"build": "tsc && node scripts/copy-assets.mjs"
```

两步：

1. `tsc` 按 `tsconfig.json` 编译 `src/**/*.ts` → `dist/`
2. `copy-assets.mjs` 拷贝非 TS 资源（如 UI 静态文件）

### typecheck 与 build 的区别

| | 编译 | 产出 |
|---|---|---|
| `npm run build` | ✅ | ✅ `dist/` |
| `npm run typecheck` | ✅ | ❌ |

`typecheck` 用 `tsc --noEmit`，适合快速验证不产生产物。

<!-- CONTENT_END: build_commands -->

---

## 产物路径

<!-- CONTENT_START: artifacts -->

```
wisp/wisp/
├── dist/                    构建产物（不入库，在 .gitignore）
│   ├── main.js              CLI 入口
│   ├── kernel-entry.js      内核子进程入口
│   ├── <module>/*.js        各模块编译结果
│   ├── <module>/*.d.ts      类型声明
│   ├── <module>/*.js.map    sourcemap
│   └── <静态资源>           copy-assets.mjs 拷贝的
└── src/                     源码
```

### tsconfig 关键配置

```json
{
  "rootDir": "src",
  "outDir": "dist",
  "declaration": true,
  "declarationMap": true,
  "sourceMap": true
}
```

即：产出 `.js` + `.d.ts` + `.js.map` + `.d.ts.map` 四类文件。

### 为什么不入库

`dist/` 在 `.gitignore` 中。理由：

- 构建可重现，不需要版本控制产物
- 避免多分支切换时的产物混淆

<!-- CONTENT_END: artifacts -->

---

## 依赖安装

<!-- CONTENT_START: dependencies_install -->

### 安装命令

```powershell
$env:NODE_ENV = "development"
npm install
```

### 可选镜像说明

如本地网络访问 `registry.npmjs.org` 较慢，可临时传入 `--registry=https://registry.npmmirror.com`；不要把个人 `.npmrc` 提交到仓库。

### node_modules 结构

正常安装后应包含：

```
node_modules/
├── @types/node       devDependency
├── @types/ws
├── typescript        devDependency
├── electron          devDependency
└── ws                dependency
```

**验证**：

```bash
npm ls --depth=0
```

如果只有 `ws` 和 `@types/ws`，说明 devDependencies 被 `NODE_ENV=production` 剥掉了。

<!-- CONTENT_END: dependencies_install -->

---

## 常见构建问题

<!-- CONTENT_START: build_issues -->

| 现象 | 原因 | 处理 |
|---|---|---|
| `tsc: command not found` | devDependencies 未安装 | 覆盖 `NODE_ENV` 重装 |
| `Cannot find module 'node:sqlite'` | Node 版本 < 24 | 升级 Node |
| 编译报 `exactOptionalPropertyTypes` 相关错 | 可选字段显式赋了 `undefined` | 要么不写该字段，要么类型加 `\| undefined` |
| 编译报 `noPropertyAccessFromIndexSignature` | 用 `obj.key` 访问 Record | 改成 `obj['key']` |
| 编译报 `verbatimModuleSyntax` | 仅类型的 import 没用 `import type` | 加 `import type` |
| `dist/main.js` 不存在 | 没 build | `npm run build` |
| 资源文件缺失 | `copy-assets.mjs` 没跑 | 用 `npm run build` 而非 `tsc` 单跑 |

<!-- CONTENT_END: build_issues -->

---

<!-- DETECTION_HINTS:
  探测规则：
  - 检查文件: package.json 的 scripts.build / scripts.typecheck
  - 检查文件: tsconfig.json 的 outDir / declaration / sourceMap
  - 检查文件: scripts/copy-assets.mjs（如有）
  - 检查文件: .gitignore 是否含 dist/
  - 检查文件: .npmrc（本仓无，靠命令行参数）
-->
