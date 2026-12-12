<!-- MODULE: testing-process -->
<!-- STATUS: DONE -->
<!-- LAST_ANALYZED: 2026-12-04 01:40 -->
<!-- ANALYZER_VERSION: 1.1 -->

# 测试流程

> 测试框架、运行方式、新增测试的登记要求、证据留存。

---

## 测试框架

<!-- CONTENT_START: framework -->

**本仓不用测试框架。** 测试是纯 Node.js 脚本（`.mjs`），用 `node:assert` 做断言。

| 项 | 实现 |
|---|---|
| 运行器 | 无，直接 `node tests/<file>.mjs` |
| 断言 | `node:assert`（`assert.ok` / `assert.equal` / `assert.deepEqual`） |
| 编排 | `tests/verify-step0.mjs` 的 `SUITES` 数组 |
| 子进程 | `node:child_process` 的 `spawnSync` |
| 报告 | 自建（`check()` / `skip()` / `summary()` 辅助函数） |

**为什么不用框架**：

- 需要真实启动子进程、真实强杀、真实重启——框架的隔离模型反而碍事
- 需要把完整 stdout/stderr 原样留存为证据
- 零依赖

<!-- CONTENT_END: framework -->

---

## 运行方式

<!-- CONTENT_START: how_to_run -->

### 全量测试

```powershell
npm test
```

实际执行：

```
npm run build && node tests/verify-step0.mjs
```

**先 build 再测**，测试跑的是 `dist/` 而非 `src/`。

### 单个测试

```bash
node tests/plugin-transport.mjs
node tests/provider-config-crud.mjs
node tests/v11-halted-block.mjs
```

### 按优先级回归

```bash
node tests/p0-regression.mjs    # P0 级问题
node tests/p1-regression.mjs    # P1 级问题
```

### verify 与 test 的区别

| 命令 | 内容 |
|---|---|
| `npm run verify` | 骨架验收（`scripts/verify-skeleton.mjs`），四项：目录骨架、锁文件、第二实例被拒、stop 后可重启 |
| `npm test` | build + fast/core/desktop/live 四层（不含 mutation） |
| `npm run test:fast` | 只跑 `fast` 层（纯单元 / 契约 / DSL，秒级） |
| `npm run test:core` | `fast` + `core`（含密钥 ACL、生命周期、真实网关） |
| `npm run test:desktop` | 只跑 Electron 相关套件（并发 4） |
| `npm run test:live` | 只跑真实 MC 服务器套件（需 `127.0.0.1:25565`） |
| `npm run test:mutation` | 只跑 `P4` / `P5` 变异测试 |
| `npm run test:all` | 全量 82 个套件（含 mutation） |

### 分层与并发

每个套件在 `SUITES` 里带两个字段：`tier`（分层）与 `pool`（调度池）。

| tier | 套件数 | 说明 |
|---|---|---|
| `fast` | 39 | 纯内存契约 / DSL / 接口单元测试，互不影响 |
| `core` | 35 | 密钥 ACL、进程锁、真实 HTTP 网关、Electron 外的端到端 |
| `desktop` | 5 | 拉 Electron 进程，并发会抢 GPU / 内存 |
| `live` | 1 | 真实 MC 服务器，必须串行 |
| `mutation` | 2 | 原地改源码 + 全量 `tsc`，必须最后独占 |

调度顺序固定为 `parallel → desktop → mc-live → src-mutate`。
`src-mutate`（`P4`/`P5`）排在最后是硬要求：它会改写
`src/secrets/store.ts` 并重编译 `dist/`，与任何套件并发都会互相污染。

**`fast` 层的准入线**：单套件实测必须 **< 2.5s**，且**不得占用会与并发套件竞争的共享资源**
（固定端口、固定路径、全局单例）。超过这条线就属于 `core`。`fast` 的用途是
「改一行代码后立刻知道有没有砸契约」，一旦有套件跑到 10s+，这条通路就名存实亡了。

> **判据是「会不会抢」，不是「有没有 fork / listen」**。以下几类留在 `fast` 是**有意**的：
>
> - `P1b`（`provider-http-gateway.mjs`）：进程内 `createServer` + `listen(0)` 起本地回环
>   临时端口（约 0.8s）。`listen(0)` 由系统分配空闲端口，不抢固定端口。
> - `E1`（`entity-lifecycle.mjs`）：经 `KernelClient` fork 一个真实内核子进程
>   （约 1.45s）。它用独立 `mkdtemp` 数据目录 + 随机控制端口，不起共享服务、
>   不写固定路径，与 `V1`/`V9` 那类「多进程争同一把锁」的场景性质不同。
> - `E1b`（`entity-update.mjs`）、`V12`、`S5` 等含 `spawnKernel` 的套件同理。
>
> 真正必须进 `core` 的是「会与别人抢」的：`P2`/`P6` 反复调 ACL helper（抢 CPU 与
> 系统 ACL 操作）、`S3`/`S7` 起真实 HTTP/WS 服务、`MK14` 跑 `npm pack`（抢 npm cache）。

**关于变异测试的一个坑**：`P5` 在实验窗口内会**真的**把 `sameIdentity`
改成 `return true`。若在此期间强杀进程，源码会留在变异态，后续所有测试都假红。
判断依据是看 `src/secrets/store.ts` 里有没有 `MUTANT` 字样，不是「感觉卡住了」。

### 调度：LPT（预估耗时降序）

并发池**按预估耗时降序派活**，结果仍按原登记顺序回填（SUMMARY 可读性不受影响）。

为什么要 LPT：FIFO 会让 `P1`(40–48s)、`MK14`(34s) 这类重套件落到队尾，
最后一个长套件独自拖尾，墙钟被它钉死。降序派活让重套件第一时间入队。

权重来源优先级（逐个套件）：

1. `verify-evidence/.last-suite-durations.json` —— 上一轮实测耗时，每轮跑完自动写回；
2. `tests/verify-step0.mjs` 的 `KNOWN_DURATIONS_MS` —— 内置实测表；
3. `5000ms` 保守默认 —— 新套件忘了登记也能跑。

**权重只影响派发顺序**，不参与 PASS/FAIL 判定，也不影响任何超时上限。
权重不准最多让墙钟变长，绝不能让本轮测试失败或变绿。

### 并发度：最优值随「最慢单套件」而变

默认 `min(10, max(6, floor(CPU × 0.4)))`（20 核 → 8），可用 `--concurrency=N` 覆盖。

**这个默认值在 2026-12-04 的改造中按实测反复校准过，别凭印象改回去。**

改造前（`P1` 还是 40s 单体套件时）并发越高越慢：

| 并发 | 墙钟 |
|---:|---:|
| 6 | 49.4s |
| 8 | 54.7s |
| 12 | 59.8s |

原因：关键路径被那个 40s 的 `P1` 钉死，提高并发只会让它自己被拖慢。

`P1` 拆成 crud/probe/lifecycle 三套后，空载实测曲线在 12–14 之间见底：

| 并发 | 墙钟 |
|---:|---:|
| 6 | 46.2s |
| 8 | 40.4s |
| 10 | 37.6s |
| 12 | 36.7s |
| 14 | 34.9s |
| 16 | 37.9s |
| 20 | 39.7s（并出现 1 个失败套件）|

但在常规工作负载下再次验证发现，`12` 与 `8` 墙钟持平（均约 48s），且 `12` 会显著放大
`P2`/`P6` 争抢 ACL helper 与异步回调微定时器的抖动风险（曾连续两轮在 12 路下触发假红，
同环境下 `8` 全绿通过）。因此默认收敛为 `CPU × 0.4`（20 核 → 8，上限 10），兼顾速度与稳定。

**结论**：并发度不是「越大越好」也不是「越小越稳」，它取决于**当前最慢的单套件**。
关键路径由最慢单套件决定 —— 想再压墙钟，正确做法是继续拆单体套件，
不是把并发开到核数。`--concurrency=1` 随时可退化为纯串行，用于定位并发竞态。

### 常用 CLI 参数

```bash
node tests/verify-step0.mjs --tier=fast,core   # 按分层
node tests/verify-step0.mjs --filter=C18       # 按 id / 脚本路径子串
node tests/verify-step0.mjs --concurrency=1    # 完全串行（回溯用）
node tests/verify-step0.mjs --list             # 列出全部套件及其分层
```

实测基线（2026-12-04 Phase B 收口，20 逻辑核，Node v24.18.0；**不含** `npm run build` 耗时）：

| 命令 | 套件数 | 墙钟 | 改造前（2026-12-03） |
|---|---:|---:|---:|
| `test:fast` | 39 | **2.8s** | 48 套件 ~20s |
| `test:core`（fast+core） | 74 | **29.7–31.5s** | ~71s |
| `test:desktop` | 5 | **33.2–33.4s** | ~63s |

`build` 自身另计：约 4.0–4.7s（改造前约 9–10s，省下的部分是 `V7+V8` 不再重跑一次全量 build）。

> **墙钟不会再往下掉多少了**：`test:core` 剩余 ~30s 里，串行等价约 270s 分摊在 74 个套件上，
> 关键路径已不再是某一个巨兽（拆 `P1` 前是 40s 的 `P1`，现在是并发下的 `P2`/`MK14` 争抢）。
> `test:desktop` 的 33s 里 `E4` 单独就要 33s（不在本轮改造范围），
> 下一步要再压只能对 `E4` 做与 `E2` 同款的去盲睡。

### 新增套件时必须标分层

登记新套件时除了 `id` / `script` / `title`，**还必须写 `tier` 与 `pool`**，
否则 `--tier` 过滤会把它漏掉（不报错，只是静默不跑）。
选择依据：

- 需要 MC 服务器 → `live` / `mc-live`
- 会改源码或 `dist/` → `mutation` / `src-mutate`
- 需要 Electron → `desktop` / `desktop`
- 否则：几百毫秒内跑完的进 `fast`，会拉真实子进程 / 端口的进 `core`

<!-- CONTENT_END: how_to_run -->

---

## 新增测试的登记要求

<!-- CONTENT_START: register_new_test -->

### ⚠️ 这是最容易漏的一步

`npm test` **只执行 `tests/verify-step0.mjs` 里 `SUITES` 数组列出的脚本**。

新增一个 `tests/xxx.mjs`，如果不在 `SUITES` 里登记，**永远不会被执行**。

### 登记格式

```javascript
const SUITES = [
  // ...
  {
    id: 'P1',                          // 唯一 ID
    script: 'tests/plugin-transport.mjs',  // 相对仓库根
    title: '插件端点鉴权、角色隔离、帧上限、超时',  // 简述这条测什么
  },
];
```

### ID 命名约定

| ID 前缀 | 含义 | 例 |
|---|---|---|
| `V<N>` | 对应验证点 V{N} | `V1`、`V11` |
| `P<N>` | 优先级回归 | `P0`、`P1` |
| `S<N>` | 步骤编号 | `S0` |
| 其他 | 按功能自拟，保持唯一 | `plugin-transport` |

<!-- CONTENT_END: register_new_test -->

---

## 测试脚本写法

<!-- CONTENT_START: test_script_conventions -->

### 基本骨架

```javascript
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const results = [];

function check(name, fn) {
  try {
    fn();
    results.push({ name, ok: true });
    console.log(`  PASS ${name}`);
  } catch (err) {
    results.push({ name, ok: false, error: err.message });
    console.log(`  FAIL ${name}: ${err.message}`);
  }
}

// ... 测试内容

const failed = results.filter((r) => !r.ok);
if (failed.length > 0) {
  console.error(`\n${failed.length} 项失败`);
  process.exit(1);
}
console.log(`\n${results.length} 项通过`);
```

### 纪律要求

| # | 要求 | 原因 |
|---|---|---|
| 1 | **真实执行**，不在本进程里假称通过 | 子进程才是真实环境 |
| 2 | 失败用例不掩盖其他用例 | 一个红了也要看完其余结果 |
| 3 | 用临时数据目录（`WISP_DATA_DIR`） | 不污染用户数据 |
| 4 | 退出码为 0 才算通过 | 编排器按退出码判断 |
| 5 | 断言失败要给出实际值与期望值 | 便于定位 |

### 需要真实子进程的场景

| 场景 | 为什么必须子进程 |
|---|---|
| 崩溃恢复 | 要真实 `kill` 进程 |
| 单实例锁 | 要两个进程竞争 |
| 急停重启 | 要真实重启 |
| 插件进程管理 | 要真实拉起外部进程 |

<!-- CONTENT_END: test_script_conventions -->

---

## 证据留存

<!-- CONTENT_START: evidence -->

`tests/verify-step0.mjs` 会把每次执行的结果留到磁盘：

```
verify-evidence/<时间戳>/
  ├── summary.md          汇总表
  ├── <测试ID>.stdout     完整标准输出
  ├── <测试ID>.stderr     完整错误输出
  └── <测试ID>.meta.json  命令、退出码、耗时
```

**为什么留证据**：

- 汇总表只在**实际退出码为 0** 时标 PASS
- 一个用例失败不影响其他用例的记录
- 便于事后追溯「当时到底跑没跑过」

<!-- CONTENT_END: evidence -->

---

## 现有测试清单

<!-- CONTENT_START: existing_tests -->

本仓在 `SUITES` 登记 **82 个测试脚本**（`fast` 39 / `core` 35 / `desktop` 5 / `live` 1 / `mutation` 2），涵盖：

| 类别 | 文件 |
|---|---|
| 验证点 V1–V12 | `v1-quota-crash` ~ `v12-resume` |
| 优先级回归 | `p0-regression`、`p1-regression` |
| 急停相关 | `halt-late-result`、`v11-halted-block` |
| 记忆隔离 | `ownership-isolation`、`v10-sqlite-worker` |
| 实体生命周期 | `entity-lifecycle`、`entity-update` |
| 调度 | `scheduler-dims`、`clock-concurrency`、`stub-modes` |
| 提供商 | `provider-*`（13 个：crud/probe/lifecycle 三拆 + 跨进程 P1x + HTTP 网关 + Anthropic 协议 + 2 个密钥 ACL/身份 + 2 个变异反证 + 2 个 Tool Calling MK1/MK2） |
| 桌面端 UI | `desktop-*`（14 个，含契约、回归、冒烟与 e2e） |
| 微内核 / 插件 | `plugin-*`、`loop-*`、`play-*`（约 30 个） |
| 上下文组装 | `v25-context-recent`（`E6`，测 `scheduler/prompt.ts` 的 `assemblePrompt` recent 裁剪） |
| CLI | `cli-e2e` |
| 骨架 | `verify-step0`、`v7v8-build-typecheck` |

> **已退役/删除**（2026-12-04 清理）：`play-join-entry.mjs`（孤儿，未登记 `SUITES` 且无引用，
> 独有分支已并入 `C35`）、`fixtures/plugin-manifests.mjs`（旧 `wisp-plugin/2` / `wisp-hsm/2`
> 协议固件，使用点已改为内联最小 Cordis stub）。
>
> `v25-context-recent.mjs`（`E6`）**曾在本轮清理中一并删除，后经盲审复核恢复**：
> 它测的是 `src/scheduler/prompt.ts` 的 `assemblePrompt`，与 `MK5` 的
> `assembleLoopPrompt`（`src/loop/prompt-assembler.ts`）是**两个不同模块**，不能互替 ——
> `C52` 虽然也调 `assemblePrompt`，但 `recentTurns` 五处全是 `[]`，
> 覆盖不到 recent 非空时的裁剪分支。教训：删测试前要确认被删的断言测的是**同一个模块**，
> 不是「名字相近的功能」。

<!-- CONTENT_END: existing_tests -->

---

<!-- DETECTION_HINTS:
  探测规则：
  - 检查文件: package.json 的 scripts.test / scripts.verify
  - 检查文件: tests/verify-step0.mjs 的 SUITES 数组
  - 检查目录: tests/（列出全部 .mjs）
  - 检查: 是否有 jest.config / vitest.config（本仓无）
  - 提取: 测试命令、断言库、证据输出位置
-->
