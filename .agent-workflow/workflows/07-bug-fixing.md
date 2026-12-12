<!-- MODULE: bug-fixing -->
<!-- STATUS: DONE -->
<!-- LAST_ANALYZED: 2026-11-24 19:58 -->
<!-- ANALYZER_VERSION: 1.0 -->

# Bug 排查修复

> 日志、调试工具、错误定位、修复 SOP。

---

## 概述

<!-- CONTENT_START: overview -->

本仓的"Bug"分两类，排查方式不同：

| 类型 | 特征 | 排查重点 |
|---|---|---|
| **功能不工作** | 抛异常、返回错、界面不对 | 看错误栈、跑单测 |
| **机制不成立** | 不报错，但验证点没通过（记忆串了、急停没停住、额度被绕过） | 看测试、看时序、看持久化 |

**第二类是本仓的主要风险**——沉默的错误比崩溃更危险。

### 排查顺序

```
1. 类型层面  →  npm run typecheck
2. 单测层面  →  node tests/<相关>.mjs
3. 集成层面  →  npm run ui 或 npm start
4. 时序层面  →  加日志，看 interleaving
```

<!-- CONTENT_END: overview -->

---

## 日志系统

<!-- CONTENT_START: logging -->

### 现状

**没有日志框架。** 日志走 `console`，内核把内容写到 stdout/stderr。

| 进程 | 输出去哪 |
|---|---|
| 内核（headless） | 终端 stdout/stderr |
| Electron 主进程 | 终端 |
| 渲染进程 | DevTools Console |

### 临时调试

```javascript
console.error('[DEBUG] 当前状态', JSON.stringify(state, null, 2));
```

**注意**：调试完必须删掉，提交前搜 `[DEBUG]`。

### 已有的观测点

| 来源 | 内容 |
|---|---|
| `kernel.metrics` | 指标快照（调用数、额度、实体状态） |
| `telemetry` | 遥测事件 |
| `verify-evidence/` | 测试的完整输出留档 |
| 控制 API | `control.getState` 之类可拉运行时状态 |

### 需要更多日志时

改代码加日志，不要试图用外部工具抓（本地进程，没有 APM）。

**临时改动不影响提交**：加 `console.error` → 复现 → 定位 → 删除 → 正式修复。

<!-- CONTENT_END: logging -->

---

## 调试工具配置

<!-- CONTENT_START: debug_config -->

### Node 调试器

```bash
node --inspect-brk dist/main.js
```

然后 Chrome 打开 `chrome://inspect`。

### Electron 主进程调试

```bash
npm run build
electron --inspect=5858 dist/desktop/main.js
```

### VS Code 配置（无，可自建）

`.vscode/launch.json` 未被提交（在 `.gitignore` 中）。需要时自建：

```json
{
  "type": "node",
  "request": "launch",
  "name": "wisp kernel",
  "program": "${workspaceFolder}/dist/main.js",
  "env": { "WISP_DATA_DIR": "${workspaceFolder}/.tmp-data" }
}
```

### 测试脚本调试

测试是普通 Node 脚本，可以直接加断点：

```bash
node --inspect-brk tests/v11-halted-block.mjs
```

<!-- CONTENT_END: debug_config -->

---

## 错误追踪平台

<!-- CONTENT_START: error_tracking -->

**无。** 本地进程，没有 Sentry / 类似的接入。

错误信息靠：

1. 终端输出
2. `verify-evidence/` 留档
3. 用户手动复制错误信息

一期不需要错误上报——使用者就是开发者本人。

<!-- CONTENT_END: error_tracking -->

---

## Bug 修复 SOP

<!-- CONTENT_START: fix_workflow -->

### Step 1 · 复现

**不能复现就不修。** 尤其是第二类"机制不成立"的问题。

| 问题类型 | 怎么复现 |
|---|---|
| 崩溃 | 用相同输入重跑 |
| 行为错误 | 写一个最小的测试脚本 |
| 时序问题 | 用测试里已有的并发场景 |
| 持久化问题 | 构造数据目录 → 强杀 → 重启 |

**推荐**：先在 `tests/` 下写一个失败的测试，再修。这样修完能证明修对了，且以后不会回归。

### Step 2 · 定位根因

按 `skills/systematic-debugging` 的方法：

```
根因调查 → 模式分析 → 假设验证 → 实施修复
```

**不要"试着改改看"**——改对了不知道为什么对，下次还会错。

### Step 3 · 判断影响面

| 问 | 为什么要问 |
|---|---|
| 只影响这一个场景，还是所有调用方？ | 决定修的范围 |
| 是否有数据已经被写坏？ | 决定要不要迁移 |
| 是否有别的路径有同样问题？ | 决定要不要一起修 |

### Step 4 · 修复

- 改最小范围
- 如果是"机制不成立"，改完要能说清"原来为什么破，现在为什么不会破"
- 加测试防回归

### Step 5 · 验证

```bash
npm run build
npm run typecheck
npm test
```

**必须有失败的测试变成通过**，否则不能证明修好了。

### Step 6 · 记录

commit message 写清：

```
fix: <现象>

根因：<为什么会这样>
修法：<改了什么，为什么这样改能解决>
影响：<是否影响其他路径>
```

<!-- CONTENT_END: fix_workflow -->

<!-- CONTENT_START: branch_for_fix -->

```bash
git checkout main
git pull
git checkout -b fix/<slug>
```

`slug` 描述问题，不是描述修法：

| ✅ | ❌ |
|---|---|
| `fix/halt-epoch-not-bumped` | `fix/add-if-statement` |
| `fix/memory-cross-entity-read` | `fix/change-handle` |

<!-- CONTENT_END: branch_for_fix -->

<!-- CONTENT_START: build_cmd_for_fix -->

```bash
npm run build
```

<!-- CONTENT_END: build_cmd_for_fix -->

<!-- CONTENT_START: unit_test_cmd -->

```bash
node tests/<相关的>.mjs
```

<!-- CONTENT_END: unit_test_cmd -->

<!-- CONTENT_START: full_test_cmd -->

```bash
npm test
```

<!-- CONTENT_END: full_test_cmd -->

<!-- CONTENT_START: full_platform_build_cmd -->

**不适用。** 单平台（Node + Electron），无多平台构建矩阵。

<!-- CONTENT_END: full_platform_build_cmd -->

<!-- CONTENT_START: git_commit_cmd -->

```bash
git add <改动文件>
git commit -m "fix: <现象描述>"
git push -u origin fix/<slug>
```

<!-- CONTENT_END: git_commit_cmd -->

---

## Hotfix 流程

<!-- CONTENT_START: hotfix_workflow -->

**不适用。** 无发布版本，所有修复走正常流程。

<!-- CONTENT_END: hotfix_workflow -->

---

## 本仓常见问题速查

<!-- CONTENT_START: common_bugs -->

| 现象 | 可能原因 | 先查什么 |
|---|---|---|
| 额度被绕过 | 落盘与发请求的顺序反了 | `kernel/quota-ledger.ts` 的提交点 |
| 急停没停住 | 状态未先落盘，或旧结果被接受 | `kernel/` 的 halt 逻辑、epoch 比较 |
| 记忆串了 | 有路径能在无 handle 时读 | `memory/` 的 owner 校验 |
| 重启后状态回滚 | 用了 `writeFileSync` 而非原子写 | `kernel/fsutil.ts` |
| 信号退出不生效（Windows） | `process.kill` 是强杀 | 改用 API 调用而非信号 |
| 反证脚本静默通过 | CRLF 检出导致文本比对失效 | 检查行尾 |
| 第二个实例起不来 | 锁未释放 | `<dataDir>/kernel/kernel.lock` |

<!-- CONTENT_END: common_bugs -->

---

## 相关文件

<!-- CONTENT_START: related_files -->

| 文件 | 作用 |
|---|---|
| `docs/modules/` | 各模块的不变量与已知陷阱 |
| `docs/DEVELOPMENT.md` | 环境陷阱 |
| `tests/verify-step0.mjs` | 全量测试编排 |
| `verify-evidence/` | 历史测试证据 |

<!-- CONTENT_END: related_files -->

---

## 备注

<!-- CONTENT_START: notes -->

### 最难查的三类问题

**① 时序问题**

`ActionArbiter` 的线性化边界：最终 gate 判定与 `sink.execute` 之间不能有 `await`。如果被人加了，会出现"通过了判定但执行时状态已变"。

查法：看那个区间内有没有 `await`。

**② 持久化顺序**

额度账本、急停状态必须**先落盘再生效**。顺序反了会在崩溃重启时丢状态。

查法：看写入点在逻辑之前还是之后。

**③ 隔离泄漏**

记忆跨实体、插件角色越权。这类问题不会报错，只会表现成"莫名读到了别人的数据"。

查法：搜所有读路径，确认没有绕过 owner 校验的。

<!-- CONTENT_END: notes -->

---

<!-- DETECTION_HINTS:
  探测规则：
  - 检查文件: package.json 的 scripts（build / test / typecheck）
  - 检查文件: docs/DEVELOPMENT.md
  - 检查: 是否有日志框架（本仓无，用 console）
  - 检查: 是否有错误上报平台（本仓无）
  - 提取: 调试命令、常见故障、排查顺序
-->
