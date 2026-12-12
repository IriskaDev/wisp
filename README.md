# wisp

AI 实体陪伴运行时。多实体、各有独立人格与记忆、可经插件接入世界、实体之间可互相交流。

## 文档

### 需求与架构

| 文档 | 内容 |
|---|---|
| [`REQUIREMENTS.md`](REQUIREMENTS.md) | **需求与验证目标**的唯一真相源：R1–R5 需求、V1–V6 验证点 |
| [`docs/arch-final.md`](docs/arch-final.md) | **架构**的唯一真相源：进程拓扑、插件契约、记忆系统、人格系统、调度、互聊机制、执行顺序 |
| [`docs/DEVELOPMENT.md`](docs/DEVELOPMENT.md) | 开发环境、构建命令、已知注意事项 |

### 实现文档

| 文档 | 内容 |
|---|---|
| [`docs/modules/`](docs/modules/README.md) | **模块技术参考**：职责与调用链、结构/流程、接口/字段、不变量、双向依赖、实现状态与验证边界 |

Agent 按需加载入口见 [`.agent-workflow/modules/index.md`](.agent-workflow/modules/index.md)。

## 架构要点

```text
Electron 渲染进程     UI
      │ 受控 IPC
Electron 主进程       窗口、拉起/连接内核、转发控制请求
      │ 本地 WebSocket + JSON-RPC
内核（独立 headless Node 进程）   实体运行时、记忆、LLM、调度
      │ Cordis 同进程插件（@wisp/play-api + @wisp/plugin-api）
游戏 / 世界插件（如 @wisp/plugin-minecraft）
```

| 要点 | 结论 |
|---|---|
| 内核位置 | 独立 headless Node 进程，**不在 Electron 主进程内** |
| 实体数量 | **不设上限**，由全局调度器 + 持久化配额账本兜底 |
| 人格 | 四个初始状态文件，运行期只读：`IDENTITY`（身份）/ `CONDUCT`（行为规范）/ `SPEECH_STYLE`（说话风格）/ `RELATIONSHIPS`（初始关系） |
| 记忆 | 每实体一个 SQLite + owner 绑定句柄；事实带出处，同伴陈述不得升格为事实 |
| 插件体系 | 基于 `@deepseek-ai/cordis` 的微内核平台，统一原生 Tool Calling 多循环引擎 |
| 实体互聊 | 单次组合判断 + 终结回复，**结构性终止**，不依赖模型判断 |
| 循环分层 | 反射（插件侧本地决策）+ 对话 + 受限 idle / 自主游玩节律 |

详见 [`docs/arch-final.md`](docs/arch-final.md)。

## 快速开始

需要 **Node.js `>= 24.0.0`**（依赖内置 `node:sqlite`）：

```bash
NODE_ENV=development npm install
npm run build
npm run typecheck
npm run typecheck:negative
npm run verify
npm run test:core
```

> **构建顺序提示**：必须先运行 `npm run build`（编译 `packages/play-api` 与 `packages/plugin-api`），再运行 `npm run typecheck`。

启动桌面客户端与内核：

```bash
npm run ui
```

## 相关工程

| 工程 | 仓库 | 说明 |
|---|---|---|
| `@wisp/plugin-minecraft` | [IriskaDev/wisp-plugin-minecraft](https://github.com/IriskaDev/wisp-plugin-minecraft) | Minecraft 同进程 Cordis 插件（同级目录 `../wisp-plugin-minecraft/`） |

## 研发与协作

工程研发流程与 GitHub 工作流规范见 [`AGENTS.md`](AGENTS.md) 与 [`.agent-workflow/`](.agent-workflow/)。

## License

[MIT](LICENSE)
