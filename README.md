# wisp

多实体 AI 陪伴运行时内核与桌面客户端。每个伙伴拥有独立人格、独立 SQLite 长期记忆与多循环思考引擎，支持多模型原生多模态 Tool Calling、实体间受控互聊，以及通过 Cordis 插件接入外部世界（如 Minecraft）。

## 核心特性

- **独立 Headless 内核 + 受控 Electron 桌面壳**：内核作为独立 Node 进程运行（经本机随机端口 WebSocket + Bearer Token 与桌面端通信），支持单实例进程锁、全局急停（`halt` / `resume`）与持久化配额账本。
- **多实体人格与物理隔离长期记忆**：
  - 实体数量不设上限；每个伙伴由四份运行期只读人格文件定义（`IDENTITY.md` / `CONDUCT.md` / `SPEECH_STYLE.md` / `RELATIONSHIPS.md`），内容变更触发 SHA-256 指纹更新。
  - 每个实体独占一个 SQLite 数据库与所有权绑定句柄（`MemoryHandle`），零跨实体读路径；事实强制带来源与信任等级，同伴陈述绝不升格为可信事实。
- **原生多模态与插件化 LLM 网关**：
  - 内置 `openai-compatible` 与 `anthropic-messages` 双流式 SSE 协议（原生 Tool Calling + 推理强度控制），并支持插件注册自定义协议（Track A）与自管理 Provider 适配器（Track B）。
  - 工具可通过 `exec.attachImages(...)` 附带临时图像帧直达多模态模型（如 `deepseek-flash` 等视觉模型），旧帧在后续工具步自动释放，绝不写入长期记忆或遥测；纯文本模型自动安全降级。
- **Cordis 微内核与多循环引擎**：
  - 基于 `@deepseek-ai/cordis` 提供三层作用域隔离（`root -> entity -> loop`）、共享 6 阶段工具流水线与 KV-Cache 友好的提示词装配器。
  - 内置 8 个核心插件：`memory`（双轨记忆）、`ui-channel`（桌面发言）、`silence`（自主沉默）、`peer-chat`（结构性终止的实体互聊）、`play`（统一游戏/世界接入层）、`reflection`（后台异步反思与实验演化）、`vfs`（虚拟文件系统挂载）与 `compute`（隔离 JS 计算）。

## 系统架构

```text
Electron 渲染进程            桌面 UI（伙伴管理 / 对话 / 游玩 / 模型商 / 插件 / 运行态）
      │ 受控 IPC
Electron 主进程              窗口管理、拉起/托管内核、转发控制请求
      │ 本地 127.0.0.1 WebSocket + JSON-RPC (Bearer Token)
内核（独立 headless Node）    EntityLoopRunner / 调度器与配额账本 / SQLite 记忆 / LLM 网关 / 密钥库
      │ Cordis 同进程插件（@wisp/plugin-api + @wisp/play-api）
内置插件 & 外部世界插件       如 @wisp/plugin-minecraft
```

| 设计不变量 | 说明 |
|---|---|
| 内核边界 | `src/` 与 `packages/` 严禁引入任何游戏库或游戏专有概念，世界能力全部经 `@wisp/play-api` 接入 |
| 记忆隔离 | 每实体独立 SQLite 与句柄，禁止跨实体读写 |
| 动作线性化 | `ActionArbiter` 最终裁决与执行之间禁止 `await`，配合 `WorkStamp` 杜绝过期动作误提交 |
| 安全与持久化 | 密钥托管于独立密钥库，绝不写入日志、转录或配置文件；关键状态统一走原子落盘 |
| 实体互聊 | 采用单次组合判断 + 终结回复实现结构性终止，不依赖模型自觉停聊 |

## 快速开始

### 环境要求

- **Node.js `>= 24.0.0`**（依赖内置 `node:sqlite`）

### 安装与构建

> 若环境变量设置了 `NODE_ENV=production`，安装依赖前请临时覆盖为 `development`；且必须先执行 `npm run build` 编译 workspace 契约包，再运行类型检查。

```bash
NODE_ENV=development npm install
npm run build
npm run typecheck
npm run verify
```

### 启动桌面客户端

```bash
npm run ui
```

桌面端默认使用用户目录下的 `.wisp/`（如 Windows 上 `C:\Users\<用户名>\.wisp`）作为数据目录，自动托管本地内核进程。

### 安装与管理外部插件

内核内置插件 CLI（以本地 `@wisp/plugin-minecraft` 为例）：

```bash
node dist/main.js plugin install ../wisp-plugin-minecraft --data-dir ~/.wisp
node dist/main.js plugin list --data-dir ~/.wisp
node dist/main.js plugin enable @wisp/plugin-minecraft --data-dir ~/.wisp
```

## 目录结构

```text
wisp/
├── packages/
│   ├── plugin-api/          # @wisp/plugin-api：微内核公开插件契约（LLM / Tool / Prompt / VFS / Memory）
│   └── play-api/            # @wisp/play-api：通用游戏/世界适配器与游玩层公开契约
├── src/
│   ├── kernel/              # 进程锁、急停门控、配额账本、原子文件工具与内核启动引导
│   ├── core-plugin/         # Cordis 宿主、三层作用域与外部插件加载器
│   ├── loop/                # 多步 Tool Calling 循环引擎、6 阶段工具流水线与 KV-Cache 提示词装配
│   ├── entity/              # 实体生命周期、档案 Schema 与 ActionArbiter
│   ├── persona/             # 四文件人格加载、归一化与 SHA-256 指纹
│   ├── memory/              # 每实体独立 SQLite 记忆库、FTS5 检索与所有权句柄
│   ├── provider/            # OpenAI / Anthropic 流式协议、多模态序列化与插件 Provider 注册表
│   ├── provider-config/     # 提供商配置持久化、远端模型探测与上下文窗口解析
│   ├── scheduler/           # 全局/提供商/实体/任务四维并发与额度调度器
│   ├── secrets/             # 托管密钥存储（含 Windows ACL 权限加固）
│   ├── builtin-plugins/     # 内置插件（compute / memory / peer-chat / play / reflection / silence / ui-channel / vfs）
│   ├── control/             # 本地 WebSocket JSON-RPC 控制面
│   ├── desktop/             # Electron 主进程、受控 Preload 与渲染端 UI
│   ├── launcher/            # 内核子进程托管与客户端（CLI 与桌面端共用）
│   └── cli/                 # 命令行子命令（plugin install / list / enable / disable）
├── examples/personas/       # 示例人格模板
├── docs/                    # 架构、开发环境与各模块技术文档
└── tests/                   # 分层自动化验收套件（fast / core / desktop / live / mutation）
```

## 测试与验证

```bash
npm run build                # 编译 packages/* 与主内核并复制资源
npm run typecheck            # 严格 TypeScript 检查
npm run typecheck:negative   # 编译期边界负例检查
npm run verify               # 内核骨架与进程锁冒烟验证
npm run test:fast            # 秒级快速单测与微内核契约测试
npm run test:core            # 核心并发回归（fast + core，合入前必跑）
npm run test:desktop         # Electron 桌面端 UI 端到端测试
```

## 相关工程与文档

- **官方世界插件**：[`@wisp/plugin-minecraft`](https://github.com/IriskaDev/wisp-plugin-minecraft)（Minecraft Java 版同进程 Cordis 插件，推荐并排克隆至同级目录 `../wisp-plugin-minecraft/`）
- **核心文档**：
  - 需求与验收目标：[`REQUIREMENTS.md`](REQUIREMENTS.md)
  - 系统架构真相源：[`docs/arch-final.md`](docs/arch-final.md)
  - 开发环境与构建说明：[`docs/DEVELOPMENT.md`](docs/DEVELOPMENT.md)
  - 模块技术参考：[`docs/modules/README.md`](docs/modules/README.md)
  - 研发规范与工作流：[`AGENTS.md`](AGENTS.md)

## License

[MIT](LICENSE)
