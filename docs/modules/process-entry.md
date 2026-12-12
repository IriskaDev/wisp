# 进程入口：CLI 与 kernel-entry

> 源码：[`src/main.ts`](../../src/main.ts)、[`src/kernel-entry.ts`](../../src/kernel-entry.ts) · 第0步CLI启动链路已实现。

## 是什么

main是用户交互启动器，kernel-entry是独立headless内核子进程入口。父进程只负责启动凭据、WebSocket连接与标准输入输出转发，不运行实体业务。

```text
stdin(JSON行) → main ──fork(env+IPC)──→ kernel-entry → Kernel.start
                  │                       └→ startControlServer
                  └← IPC ready(address) ←─┘
                  └──Bearer WebSocket──→ ControlApi → Kernel
stdout ← RPC响应/通知；日志 → stderr
```

**负责**：子进程启动、一次性control凭据交付、ready/failed握手、CLI消息转发与退出。

**不负责**：实体/记忆/模型业务（Kernel及各模块）、插件进程管理（[plugin](plugin.md)）、已有实例附着或凭据发现、Electron界面。

## 怎么设计的

### 启动参数与环境

| CLI参数 | 环境交付 | 当前语义 |
|---|---|---|
| `--data-dir <path>` | WISP_DATA_DIR | 父进程resolve绝对路径；不传则继承已有环境 |
| `--limits <file>` | WISP_LIMITS_FILE | 父进程resolve；子进程读JSON作为limitsOverride |
| `--stub-mode <value>` | WISP_STUB_MODE | 默认respond；子入口仅接受respond/ignore/malformed，否则回落respond |
| `--test-mode` | WISP_TEST_MODE='1' | 不传为'0' |
| 无CLI选项 | WISP_CONTROL_TOKEN | main每次randomBytes(32).toString('hex')，覆盖继承值 |

当前parseArgs忽略未知参数，并未提供完整缺参报错；kernel-entry要求WISP_DATA_DIR与WISP_CONTROL_TOKEN均非空。`kernel/config.ts`提供homedir/.wisp默认目录，但此链路不调用loadKernelConfig，不能据它承诺无参数启动会自动用默认目录。

limits文件用普通JSON.parse，持久策略再由Kernel严格展开/校验；文件原文不在IPC传递。源码入口fork定位相对import.meta.url的`kernel-entry.js`，编译产物需要存在。

### 父子协议与控制连接

main使用`fork(entryPath,[],{env,stdio:['ignore','inherit','inherit','ipc']})`，子进程日志继承标准流，stdin不用作业务协议。

| IPC消息 | 字段 |
|---|---|
| ready | `type:'ready',address,port,pid,bootId,dataDir,halted,testMode` |
| failed（Kernel.start失败） | `type:'failed',code,message,lockPath:string\|null,pid:number\|null` |

内核装配成功后监听控制server，监听成功才send ready。父进程使用自己内存中的token连接ready.address，IPC消息不携token；不存在锁文件读凭据或发现文件。

ready之前子进程退出使父握手失败。缺必填环境/limits解析失败发生在Kernel.start的try之前，当前只由最外层stderr/exit报告，未必产生结构化failed IPC。

### CLI 输入输出与停止

- stdin每个非空行是一个请求；main做JSON语法检查后直接发WebSocket，不全局串行await。
- 非法JSON在stdout返回JSON-RPC错误，id:null，数字-32600、data.code=INVALID_PARAMS。
- WebSocket响应/通知原文逐行写stdout；按id关联由调用者处理，不承诺与输入顺序相同。
- stdin结束不立即停止；SIGINT优先通过WS发送kernel.stop。
- WS关闭或子进程退出会触发main.finish，关闭WS并终止自己fork的子进程。
- kernel-entry的SIGINT/SIGTERM调用Kernel.stop后exit；正常wait结束后关闭server。

main包含收到kernel.stopping通知时退出的分支，但当前ControlApi没有发该通知；实际结束依赖server/child关闭。父进程finish的child.kill不是持久halt，不清除state.halted。

### 设计选择与不变量

| 选择 | 理由 |
|---|---|
| 独立headless子进程 | CLI可以不依赖UI验证内核；业务不放启动器 |
| 随机token经env交付 | 本次父子专属能力，不跨实例复用、不存发现文件 |
| IPC只握手，业务走WebSocket | 标准流日志与内核协议分离，CLI stdout仅作为用户界面 |
| 不序列化全部请求 | 挂起输入不挡同连接上的halt |

已实现不变量：token不出现在ready/failed里；控制server只监听loopback；main只连接自己fork的内核，不附着其他实例；日志走stderr、CLI响应走stdout；普通stop不等同急停。

## 依赖关系

| 方向 | 模块 | 内容 |
|---|---|---|
| main使用 | Node child_process/crypto/readline/path/url、ws | 启动、凭据、交互与连接 |
| main动态进程关系 | kernel-entry.js | fork不是TypeScript运行时import边 |
| kernel-entry使用 | [kernel](kernel.md)、[control](control-api.md)、kernel/errors | 装配内核、server、错误诊断 |
| 被使用 | package.json bin/main/start与demo/CLI测试 | 运行dist/main.js启动链路 |

## 目前状态

CLI/fork/本次token/ready/server/SIGINT已实现。无旧实例附着、UI凭据转交、自动发现；Electron壳属第5步。环境默认目录helper未接入、部分启动错误不发failed IPC、kernel.stopping未发送如上记录。

验证：`cli-e2e.mjs`（30）、`v9-kernel-lock.mjs`（27）、`lifecycle-layout.mjs`（92）；测试证明独立进程/控制边界，不证明Electron链路已实现。设计依据：[`arch-final.md`](../arch-final.md) §1.1–1.2、§2.8。
