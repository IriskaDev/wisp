<!-- MODULE: rules-constraints -->
<!-- STATUS: DONE -->
<!-- LAST_ANALYZED: 2026-11-24 18:58 -->
<!-- ANALYZER_VERSION: 1.0 -->

# 规则限制

> 代码规范、Lint 规则、命名约定和禁止事项。

---

## 代码规范

<!-- CONTENT_START: code_style -->

### 格式约定

| 项 | 约定 | 依据 |
|---|---|---|
| 缩进 | 2 空格 | 现有全部源码 |
| 引号 | 单引号 | 现有全部源码 |
| 分号 | 有 | 现有全部源码 |
| 行宽 | 无硬性限制，但保持可读 | — |
| 文件编码 | UTF-8，**LF 换行** | `.gitattributes` 未设，但 git 会警告 CRLF |

> 注意：Windows 下 git 会把 LF 转成 CRLF，导致反证脚本静默失效（历史提交 `99c5a75` 修过这个问题）。脚本中若比对文本，需处理行尾差异。

### 命名约定

| 类型 | 约定 | 例 |
|---|---|---|
| 文件 | kebab-case | `quota-ledger.ts`、`body-epoch.ts` |
| 类 | PascalCase | `ActionArbiter`、`GlobalScheduler` |
| 接口 | PascalCase，不加 `I` 前缀 | `ActionRequest`、`BodyRef` |
| 函数 | camelCase | `tryExecute`、`allocateBodyEpoch` |
| 常量 | UPPER_SNAKE | `PLUGIN_METHOD_NAMES`、`MAX_PAYLOAD` |
| 私有字段 | `#` 前缀（真私有） | `#deps`、`#executed` |
| 类型参数 | `T` / `TKey` / `TValue` | — |

### 注释约定

- **文件头**：模块用 `/** ... */` 说明职责与纪律，含所依据的架构章节
- **不写废话注释**：不解释代码在做什么，只解释为什么这么做
- **记录不变量**：关键的时序/并发要求写在类或方法上方

现有代码的文件头风格示例：

```typescript
/**
 * ActionArbiter + TestActionSink（design.md §1.1、§4.3 动作下发行、V11）。
 *
 * 纪律：
 *   - ActionArbiter 是**唯一 execute 出口**；任何动作都要经过它。
 *   - 最后一次 gate / 工作戳比较与 TestActionSink.execute 之间**不放 await**，
 *     保持线性化边界。
 */
```

<!-- CONTENT_END: code_style -->

---

## Lint 规则

<!-- CONTENT_START: lint_rules -->

**没有配置独立的 linter**（无 ESLint、无 Prettier）。代码质量由 TypeScript 严格模式保证。

`tsconfig.json` 的关键选项及其对写法的强制影响：

| 选项 | 强制什么 |
|---|---|
| `strict` | 全套严格检查 |
| `noUncheckedIndexedAccess` | 数组/Record 下标访问返回 `T \| undefined`，必须处理 |
| `noImplicitOverride` | 重写父类方法必须加 `override` |
| `noFallthroughCasesInSwitch` | switch 分支不得贯穿 |
| `exactOptionalPropertyTypes` | 可选属性不能显式赋 `undefined`（除非类型含 `\| undefined`） |
| `noPropertyAccessFromIndexSignature` | Record 只能用 `obj['key']` 不能用 `obj.key` |
| `verbatimModuleSyntax` | 仅类型的 import 必须写 `import type` |

**这三条最容易踩**：`exactOptionalPropertyTypes`、`noPropertyAccessFromIndexSignature`、`verbatimModuleSyntax`。

### 类型检查命令

```bash
npm run typecheck           # 只检查，不产出
npm run typecheck:negative  # 负例检查（tests/type-negative/）
```

`typecheck:negative` 用 `@ts-expect-error` 断言「这些写法必须报错」，防止类型约束被无意放松。

<!-- CONTENT_END: lint_rules -->

---

## 命名与路径约定

<!-- CONTENT_START: naming_conventions -->

### 目录职责

| 目录 | 放什么 | 禁止 |
|---|---|---|
| `src/<module>/index.ts` | 模块公开出口 | — |
| `src/<module>/<detail>.ts` | 模块内部实现 | 不被其他模块直接 import |
| `tests/*.mjs` | 测试脚本 | 不得依赖 test-mode 之外的内部状态 |
| `scripts/*.mjs` | 辅助脚本 | 不得被 `src/` import |
| `docs/modules/*.md` | 模块文档 | 文件名与 `src/` 模块同名 |

### 测试文件命名

| 前缀 | 含义 | 例 |
|---|---|---|
| `v<N>-` | 对应验证点 V{N} | `v11-halted-block.mjs` |
| `p<N>-regression` | 优先级回归 | `p0-regression.mjs` |
| `provider-` | 提供商相关 | `provider-http-gateway.mjs` |
| `desktop-` | UI 相关 | `desktop-smoke.mjs` |
| 其他 | 按功能命名 | `halt-late-result.mjs` |

### 数据目录

默认 `~/.wisp`，可用 `WISP_DATA_DIR` 覆盖：

```
<dataDir>/
  kernel/        调用账、提供商配置、实例锁
  entities/      各实体目录
  telemetry/     指标
```

<!-- CONTENT_END: naming_conventions -->

---

## 禁止事项

<!-- CONTENT_START: forbidden -->

### 架构级禁止

| # | 禁止 | 原因 |
|---|---|---|
| 1 | 内核 `import` 任何游戏库 | 会破坏「内核不懂游戏」的边界，插件机制失去意义 |
| 2 | 内核代码出现游戏专有概念（方块、怪物、坐标语义） | 同上 |
| 3 | 跨实体读记忆 | 记忆隔离是 V1 验证点，破坏了整个验证就失效 |
| 4 | 在 `ActionArbiter` 最终判定与 `sink.execute` 之间加 `await` | 会破坏线性化边界，导致竞态 |
| 5 | 让模型自己决定事实的可信类别 | 模型可以把「同伴陈述」标成「用户陈述」，完成信息升格 |

### 代码级禁止

| # | 禁止 | 替代 |
|---|---|---|
| 1 | 用 `any` 绕过类型检查 | 用 `unknown` + 类型收窄 |
| 2 | 在 `src/` 里用 `require` | ESM，用 `import` |
| 3 | 直接写 `fs.writeFileSync` 到状态文件 | 用 `kernel/fsutil.ts` 的 `atomicWriteFile` |
| 4 | 在插件契约里用 `eval` / `new Function` | 覆盖必须是数据，不是代码 |
| 5 | 硬编码端口 | 随机端口 + token |

### 流程级禁止

| # | 禁止 |
|---|---|
| 1 | 未读 `AGENTS.md` 就改代码 |
| 2 | 新增测试不登记到 `SUITES`（导致永不执行） |
| 3 | 在 PR 未合入时把任务标 `DONE` |

<!-- CONTENT_END: forbidden -->

---

## 安全与密钥

<!-- CONTENT_START: security -->

| 项 | 规则 |
|---|---|
| API Key 存放 | `data/kernel/secrets.json`，限制为当前用户访问（POSIX 0600 / Windows 受限 DACL） |
| 密钥不进 | 日志、转录、导出材料、版本控制 |
| 权限建立失败 | **拒绝持久化**，不静默降为普通明文文件 |
| 承诺边界 | 一期接受「受限但未加密」，不描述成跨平台加密存储 |
| 不防 | 同一用户的恶意进程（需 OS 级沙箱，一期不做） |

**控制面鉴权**：

- 每角色一次性 token（control / plugin 各一套），不跨内核实例复用
- 端点校验 `Origin`，拒绝浏览器来源
- 角色隔离：plugin 连接不能调 control 方法，反之亦然

<!-- CONTENT_END: security -->

---

<!-- DETECTION_HINTS:
  探测规则：
  - 检查文件: tsconfig.json（严格选项）、.eslintrc*、.prettierrc*（本仓无）
  - 检查文件: .gitattributes（本仓无，但 git 有 CRLF 警告）
  - 提取: 缩进风格、引号风格、命名约定（从现有源码归纳）
  - 检查: src/ 中是否有游戏库 import（应为 0）
-->
