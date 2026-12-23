/**
 * `npm run verify:step0` —— V1–V12 编排与证据留存（design.md §5.1）。
 *
 * 纪律：
 *   - 每条验收**真实执行**独立脚本（子进程），不是在本进程里假称通过
 *   - 输出原样落到 `verify-evidence/<时间戳>/`，包含命令、退出码、完整 stdout/stderr
 *   - 汇总表只在**实际退出码为 0** 时标 PASS
 *   - 一个用例失败不掩盖其它用例的结果
 */

import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { repoRoot } from './lib/harness.mjs';

const SUITES = [
  {
    id: 'V1',
    tier: 'core',
    pool: 'parallel',
    script: 'tests/v1-quota-crash.mjs',
    title: '崩溃重启后小时额度不清零（settle 完成 / after-reserve / mid-reserve 三个崩溃点，真强杀）',
  },
  {
    id: 'V2',
    tier: 'core',
    pool: 'parallel',
    script: 'tests/v2-halt-epoch.mjs',
    title: '急停后两种 epoch 逐实体各 +1（sum = N，不是混加 2N）',
  },
  {
    id: 'V3',
    tier: 'core',
    pool: 'parallel',
    script: 'tests/v3-halt-restart.mjs',
    title: '急停期间强杀重启仍 halted，epoch 不重置',
  },
  {
    id: 'V4',
    tier: 'fast',
    pool: 'parallel',
    script: 'tests/v4-handle-isolation.mjs',
    title: 'MemoryHandle 无跨实体读路径（编译负例 + as any 运行负例 + 正例）',
  },
  {
    id: 'V5',
    tier: 'fast',
    pool: 'parallel',
    script: 'tests/v5-fingerprint.mjs',
    title: '只改 IDENTITY 一字指纹必变（六输入 / 分帧 / 归一化边界）',
  },
  {
    id: 'V6',
    tier: 'fast',
    pool: 'parallel',
    script: 'tests/v6-relationships.mjs',
    title: 'RELATIONSHIPS 空文件参与指纹（空→非空→空恢复；缺失≠空）',
  },
  {
    id: 'V7+V8',
    tier: 'core',
    pool: 'parallel',
    script: 'tests/v7v8-build-typecheck.mjs',
    title: 'tsconfig 严格项不降低 + 单次 tsc --noEmit 实跑 + dist 产物新鲜度',
  },
  {
    id: 'V9',
    tier: 'core',
    pool: 'parallel',
    script: 'tests/v9-kernel-lock.mjs',
    title: '两个真实进程同时争锁至多 1 个 ready；旧对象不删新锁',
  },
  {
    id: 'V10',
    tier: 'fast',
    pool: 'parallel',
    script: 'tests/v10-sqlite-worker.mjs',
    title: 'node:sqlite 在真实 dist worker 内 open/write/read/close',
  },
  {
    id: 'V11',
    tier: 'core',
    pool: 'parallel',
    script: 'tests/v11-halted-block.mjs',
    title: 'halted 三类输入 + 动作探针零增量（先正例证明计数器接通）',
  },
  {
    id: 'V12',
    tier: 'core',
    pool: 'parallel',
    script: 'tests/v12-resume.mjs',
    title: '仅显式恢复后才重新运行，旧收件不回放',
  },
  {
    id: 'S1',
    tier: 'core',
    pool: 'parallel',
    script: 'tests/stub-modes.mjs',
    title: '三种替身模式同一 Scheduler 连续切换、invoke 起始冻结 mode',
  },
  {
    id: 'S2',
    tier: 'core',
    pool: 'parallel',
    script: 'tests/scheduler-dims.mjs',
    title: '全局 / 实体 / 任务维度独立耗尽、peer 子额度不偷 user 额度',
  },
  {
    id: 'S3',
    tier: 'core',
    pool: 'parallel',
    script: 'tests/clock-concurrency.mjs',
    title: '分钟边界 t-1/t/t+1、时钟回拨、并发槽、数据目录错误、POLICY_MISMATCH',
  },
  {
    id: 'S4',
    tier: 'core',
    pool: 'parallel',
    script: 'tests/halt-late-result.mjs',
    title: '急停清槽（in-gateway + queued）→ resume → 迟到结果零提交、旧 reserve 不退款',
  },
  {
    id: 'S5',
    tier: 'core',
    pool: 'parallel',
    script: 'tests/ownership-isolation.mjs',
    title: '正文只在 owner 目录；window-only 不注入长期事实；人格只读；预算失败不 reserve',
  },
  {
    id: 'S6',
    tier: 'core',
    pool: 'parallel',
    script: 'tests/cli-e2e.mjs',
    title: 'CLI 端到端：token 不外泄、挂起请求不挡 halt、Origin / 鉴权 / 角色负例',
  },
  {
    id: 'S7',
    tier: 'core',
    pool: 'parallel',
    script: 'tests/lifecycle-layout.mjs',
    title: '数据目录完整树、启动失败反序清理、残 tmp 非权威、stop 不是 halt、故障点全覆盖',
  },
  {
    id: 'R0',
    tier: 'core',
    pool: 'parallel',
    script: 'tests/p0-regression.mjs',
    title: 'P0 回归：账本写偏移 / journal 缺失 / 动作探针 stamp（修复前 15 项 FAIL）',
  },
  {
    id: 'R1',
    tier: 'core',
    pool: 'parallel',
    script: 'tests/p1-regression.mjs',
    title: 'P1 回归：external 不递归 / pause 等 fence / 短写关 gate / resume 不绕过 faulted',
  },
  // ---- wisp-ui-provider 新增：提供商配置 / 密钥 / 模型列表（纯追加） ----
  //
  // `P1` 原先是一个 1433 行、跑 40s 的单体套件，是全仓最慢的单套件，
  // 直接钉死了 test:core 的墙钟下限。2026-12-04 拆成 crud / probe / lifecycle 三套
  // （断言 271 条零遗漏），另加 `P1x` 专门守「跨进程控制面」这一层 —— 拆分时为了让
  // probeDeadlineMs 只在构造期注入（不接环境变量），内核改成了进程内装配，
  // 跨进程这条线必须单独补回，不能静默丢覆盖。
  {
    id: 'P1',
    tier: 'core',
    pool: 'parallel',
    script: 'tests/provider-config-crud.mjs',
    title: '提供商配置 CRUD：预设表 / DTO 投影 / 名称版本冲突 / 地址与路径校验 / list 过滤（104 项）',
  },
  {
    id: 'P1p',
    tier: 'core',
    pool: 'parallel',
    script: 'tests/provider-config-probe.mjs',
    title: '提供商密钥与有界模型探测：失败矩阵 12 模式 / 短超时截断 / 急停取消 / lastModelsError（101 项）',
  },
  {
    id: 'P1l',
    tier: 'core',
    pool: 'parallel',
    script: 'tests/provider-config-lifecycle.mjs',
    title: '提供商生命周期：update 语义 / protocol 可改 / 密钥轮换 / 删除校验与引用（67 项）',
  },
  {
    id: 'P1x',
    tier: 'core',
    pool: 'parallel',
    script: 'tests/provider-config-cross-process.mjs',
    title: '跨进程控制面契约：真实 fork 子进程 + 独立端口 WebSocket，方法语义与去密一致、密钥不入 stderr',
  },
  {
    id: 'P1b',
    tier: 'fast',
    pool: 'parallel',
    script: 'tests/provider-http-gateway.mjs',
    title: '真实 HTTP 网关：读配置拼 URL 带密钥发 SSE、usage/meter、400 不重试/500 重试、空响应失败、内核接线',
  },
  {
    id: 'P1c',
    tier: 'fast',
    pool: 'parallel',
    script: 'tests/provider-anthropic-protocol.mjs',
    title: 'Anthropic Messages 协议：/v1/messages、x-api-key、anthropic-version、system 提顶层、流式事件与用量位置、协议分派对照',
  },
  {
    id: 'P2',
    tier: 'core',
    pool: 'parallel',
    script: 'tests/provider-secret-acl.mjs',
    title: '密钥文件受限权限实测：protected DACL / fail-closed / 写阶段失败无泄漏',
  },
  {
    id: 'P3',
    tier: 'core',
    pool: 'parallel',
    script: 'tests/provider-secret-identity.mjs',
    title: '身份绑定：目录/文件替换被检出、出生即私有、含密钥目录禁止改 ACL',
  },
  {
    id: 'P4',
    tier: 'mutation',
    pool: 'src-mutate',
    script: 'tests/provider-secret-identity-mutation.mjs',
    title: '反证：禁用 sameIdentity 后 P3 必须变红（证明该测试有判别力）',
  },
  {
    id: 'P5',
    tier: 'mutation',
    pool: 'src-mutate',
    script: 'tests/provider-mutation-safety.mjs',
    title: '反证机制自检：恢复失败被检出 / SIGINT 恢复源码 / 残留标记拒绝 / 并发锁',
  },
  {
    id: 'P6',
    tier: 'core',
    pool: 'parallel',
    script: 'tests/provider-acl-helper-equivalence.mjs',
    title: 'Win32 ACL helper 等价性：预编译 exe 与 .ps1 逐模式逐负例输出一致（12 项全保留，前 10 项并发度 4）',
  },
  {
    id: 'U1',
    tier: 'desktop',
    pool: 'desktop',
    script: 'tests/desktop-smoke.mjs',
    title: 'T5 运行时：真实 Electron 窗口截图 + renderer 安全探测 + 提供商链路',
    basis: '界面与提供商配置',
  },
  {
    id: 'E1',
    tier: 'fast',
    pool: 'parallel',
    script: 'tests/entity-lifecycle.mjs',
    title: 'T6 实体闭环：createEntity 门面 / inspect 重启可查 / list 带 model / 缺追问被拒',
    basis: '界面与提供商配置',
  },
  {
    id: 'E1b',
    tier: 'core',
    pool: 'parallel',
    script: 'tests/entity-update.mjs',
    title:
      'T6b 档案热编辑：字段生效 / 作用域原地刷新不掉线 / 旧 WorkStamp 失效 / 幂等零取消 / 各负例磁盘零写入 / 预算预检 / 重启持久化',
    basis: '界面与提供商配置',
  },
  {
    id: 'E2',
    tier: 'desktop',
    pool: 'desktop',
    script: 'tests/desktop-ui-e2e.mjs',
    title: 'T6-UI 端到端：实体详情页（V8）+ 急停开关与重启回显（V9）+ 检视器折叠按钮箭头旋转与 reduced-motion 降级（V11/V11b）',
    basis: '界面与提供商配置',
  },
  {
    id: 'E3',
    tier: 'desktop',
    pool: 'desktop',
    script: 'tests/desktop-v10-lock.mjs',
    title: 'T6-UI-锁占用（V10）：CLI 占锁后启动 UI，提示须可读且不假装附着',
    basis: '界面与提供商配置',
  },
  {
    id: 'E4',
    tier: 'desktop',
    pool: 'desktop',
    script: 'tests/desktop-v23-provider.mjs',
    title: 'T6-UI-提供商表单（V2/V3）：真实填表保存 + 密钥掩码 + 错地址降级指引',
    basis: '界面与提供商配置',
  },
  // ---- 受限 Schema、共享游玩存储与伙伴记忆 v2 ----
  {
    id: 'C1',
    tier: 'fast',
    pool: 'parallel',
    script: 'tests/plugin-json-schema.mjs',
    title: '受限 JSON Schema（@wisp/plugin-api）：未知关键字编译失败、拒绝 NaN/Infinity、RFC 6901 路径、开放 kind',
  },
  {
    id: 'C33',
    tier: 'fast',
    pool: 'parallel',
    script: 'tests/play-save-store.mjs',
    title: '实体私有游玩存档：隔离、并发、fail-closed、路径安全',
  },
  {
    id: 'C34',
    tier: 'fast',
    pool: 'parallel',
    script: 'tests/play-presence.mjs',
    title: '用户位置与 play.* 管理面：过期即未知、不回显身份值',
  },
  {
    id: 'C35',
    tier: 'fast',
    pool: 'parallel',
    script: 'tests/play-broker.mjs',
    title: 'PlayBroker 核心：两层边界、候选排序、受理与执行分离',
  },
  {
    id: 'C38',
    tier: 'live',
    pool: 'mc-live',
    script: 'tests/play-mc-e2e.mjs',
    title: '玩法端到端：通过第二层加入真实 MC 服务器（无服务器时跳过）',
  },
  {
    id: 'C40',
    tier: 'fast',
    pool: 'parallel',
    script: 'tests/play-user-profile.mjs',
    title: '用户档案与游戏内目击：只存账号名、不认错人',
  },
  {
    id: 'C49',
    tier: 'fast',
    pool: 'parallel',
    script: 'tests/companion-turn-isolation.mjs',
    title: 'turns 通道隔离（30 条观察不挤出 20 条桌面聊天）、remember_fact self_observation 与 readRecent 隔离',
  },
  {
    id: 'C51',
    tier: 'fast',
    pool: 'parallel',
    script: 'tests/memory-v2-migration.mjs',
    title: 'memory.db Schema v2 原地迁移、500/500/64 FIFO 淘汰、FTS5 同步与无 FTS5 降级',
  },
  {
    id: 'C52',
    tier: 'fast',
    pool: 'parallel',
    script: 'tests/memory-v2-recall.mjs',
    title: 'MemoryHandle 三路召回、句柄隔离负例、固定 8 段预算裁剪与 window-only 三路零注入',
  },
  {
    id: 'C53',
    tier: 'core',
    pool: 'parallel',
    script: 'tests/memory-session-distill.mjs',
    title: '游玩高光缓冲、离场/断线/分段异步提炼、强溯源、幂等、迟到丢弃与最低优先级调度',
  },
  {
    id: 'C54',
    tier: 'fast',
    pool: 'parallel',
    script: 'tests/companion-cross-scene-e2e.mjs',
    title: 'WorldNotesStore 物理隔离与跨场景全链路（@wisp/play Cordis：桌面 ↔ 游戏 A ↔ 游戏 B）端到端验证',
  },
  {
    id: 'E5',
    tier: 'desktop',
    pool: 'desktop',
    script: 'tests/desktop-v24-chat.mjs',
    title: 'T6-UI-对话面板（V24）：选实体发消息 → 气泡区分角色 → 等回复 → 刷新后仍在',
    basis: '对话面板与上下文管理',
  },
  {
    // 测的是 `src/scheduler/prompt.ts` 的 assemblePrompt（recent 段 skip-not-break +
    // 时间正序 + 预算充裕全保留），与 MK5 的 `assemblePromptState`（src/loop/prompt-assembler.ts）
    // 是**两个不同模块**，不能互替。C52 虽然也调 assemblePrompt，但 recentTurns 恒为 []，
    // 覆盖不到 recent 非空时的裁剪分支，所以本套件保留。
    id: 'E6',
    tier: 'fast',
    pool: 'parallel',
    script: 'tests/v25-context-recent.mjs',
    title: '上下文组装（V25）：recent 段按新到旧裁剪、单条装不下只跳过该条、输出时间正序',
    basis: '对话面板与上下文管理',
  },
  {
    id: 'E7',
    tier: 'fast',
    pool: 'parallel',
    script: 'tests/desktop-play-controls.mjs',
    title: '桌面端玩法控制：固定通道、逐字段脱敏、凭据不出境',
  },
  {
    id: 'E8',
    tier: 'fast',
    pool: 'parallel',
    script: 'tests/desktop-play-plugins-regression.mjs',
    title: '桌面端游玩插件信封、activation 透传与状态灯生命周期映射回归',
  },
  {
    id: 'E9',
    tier: 'fast',
    pool: 'parallel',
    script: 'tests/desktop-chat-turns-regression.mjs',
    title: '对话消息流时间正序（含同毫秒先问后答）与气泡时间/顶栏模型名/启动期错误清理/错误码去重',
    basis: '对话面板与上下文管理',
  },
  {
    id: 'E10',
    tier: 'core',
    pool: 'parallel',
    script: 'tests/desktop-play-status-sync-regression.mjs',
    title: '陪伴空间游玩状态同步（消息后/切页/刷新/跨视图/轮询启停）与存档汇总字段（joinCount/lastJoinResult/worldLabel）',
    basis: '陪伴空间与游玩状态',
  },
  {
    id: 'E11',
    tier: 'core',
    pool: 'parallel',
    script: 'tests/desktop-phase2a-contract.mjs',
    title: 'Phase 2-A：伙伴生命周期（暂停/恢复/删除二次确认）、运行监控（配额/延迟、内部字段剥离）、我的游戏账号',
    basis: '桌面端 UI Phase 2-A',
  },
  {
    id: 'E12',
    tier: 'core',
    pool: 'parallel',
    script: 'tests/desktop-memory-v2-contract.mjs',
    title: 'Phase 2-B-1：记忆 v2 三分区检视与撤回（二次确认、软删除、有效行）、关键词本地筛选、世界功能笔记只读',
    basis: '桌面端 UI Phase 2-B-1',
  },
  {
    id: 'E13',
    tier: 'fast',
    pool: 'parallel',
    script: 'tests/state-slot-kernel.mjs',
    title: 'Phase 2-B-2：微内核实时状态槽（@wisp/play-api + StateSlotStore + Cordis 清理 + play.state.get + 桌面端投影/渲染）',
    basis: '桌面端 UI Phase 2-B-2',
  },
  {
    id: 'E14',
    tier: 'fast',
    pool: 'parallel',
    script: 'tests/desktop-companions-resilience-regression.mjs',
    title: '陪伴空间对话加载失败显式错误与重试、同实体并发乱序防护、冷启动单次拉取去重与无桥零抢跑、检视器折叠按钮状态同步与静态初值',
    basis: '对话面板与启动健壮性',
  },
  {
    id: 'E15',
    tier: 'fast',
    pool: 'parallel',
    script: 'tests/desktop-titlebar-contract.mjs',
    title:
      '一体化 Studio 顶栏（36px）：去菜单/ titleBarOverlay 选项、主题窄 IPC 白名单与 7 顶层键、Shell 几何迁移、面包屑与双胶囊行为、零 innerHTML',
    basis: '桌面端一体化顶栏',
  },
  // ---- 微内核插件架构与统一 LLM 工具循环（Wave 0+）----
  {
    id: 'MK0',
    tier: 'fast',
    pool: 'parallel',
    script: 'tests/plugin-api-contract.mjs',
    title: '微内核契约边界：@wisp/plugin-api / @wisp/play-api 类型合并、零游戏泄漏、JSON Schema 校验',
  },
  {
    id: 'MK1',
    tier: 'fast',
    pool: 'parallel',
    script: 'tests/provider-tool-calling-openai.mjs',
    title: '原生 Tool Calling（OpenAI SSE）：分片拼接、多工具并出、纯 tool_calls、畸形 JSON 容错、协议注册表',
  },
  {
    id: 'MK2',
    tier: 'fast',
    pool: 'parallel',
    script: 'tests/provider-tool-calling-anthropic.mjs',
    title: '原生 Tool Calling（Anthropic SSE）：input_schema、tool_use/input_json_delta、连续 tool_result 合并',
  },
  {
    id: 'MK3',
    tier: 'fast',
    pool: 'parallel',
    script: 'tests/core-cordis-scope.mjs',
    title: 'L0 Cordis 宿主、三层作用域（root/entity/loop）、runPipeline 与 Fiber 自动清理',
  },
  {
    id: 'MK4',
    tier: 'fast',
    pool: 'parallel',
    script: 'tests/loop-tool-pipeline.mjs',
    title: 'L1 ToolRegistry、6 阶段流水线、不可绕过单调 guard、loops 隔离与读写批调度',
  },
  {
    id: 'MK5',
    tier: 'fast',
    pool: 'parallel',
    script: 'tests/loop-prompt-assembler.mjs',
    title: 'L1 PromptRegistry 与 KV-Cache 安全组装器（system 字节稳定 / V25 裁剪 / loops 隔离）',
  },
  {
    id: 'MK6',
    tier: 'fast',
    pool: 'parallel',
    script: 'tests/plugin-memory-dual-track.mjs',
    title: '内置插件 @wisp/plugin-memory：双轨注入/工具、window-only 零泄露与权威溯源',
  },
  {
    id: 'MK7',
    tier: 'fast',
    pool: 'parallel',
    script: 'tests/plugin-silence-channel.mjs',
    title: '内置插件 @wisp/plugin-silence：ui-user 隐藏 stay_silent、外部触发合法沉默与防御拒收',
  },
  {
    id: 'MK8',
    tier: 'fast',
    pool: 'parallel',
    script: 'tests/plugin-peer-chat-v2.mjs',
    title: '内置插件 @wisp/plugin-peer-chat：V2 防互聊循环、terminal-reply 短路与 1024 码点校验',
  },
  {
    id: 'MK9',
    tier: 'core',
    pool: 'parallel',
    script: 'tests/loop-entity-loop.mjs',
    title: 'L1 统一多步多循环 EntityLoop：7 钩子、每步计费、D6 静默/发言、同伙伴双循环并发与急停 S4',
  },
  {
    id: 'MK10',
    tier: 'fast',
    pool: 'parallel',
    script: 'tests/play-cordis-plugin.mjs',
    title: '共享游玩层 @wisp/play Cordis 插件化：GameAdapter、脱敏情境、play_* 工具动态显隐与 play.* RPC',
  },
  {
    id: 'MK11',
    tier: 'fast',
    pool: 'parallel',
    script: 'tests/plugin-loader-v2.mjs',
    title: 'PluginLoader v2：plugins.json v2、engines.wisp 门禁、Schema/密钥注入、坏插件隔离与安装器',
  },
  {
    id: 'MK11b',
    tier: 'fast',
    pool: 'parallel',
    script: 'tests/plugin-read-lenient.mjs',
    title: '插件启动「写严读宽」：剥离根层未声明配置键并放行、写严拒绝未声明键、致命错误仍拒载',
  },
  {
    id: 'MK11c',
    tier: 'fast',
    pool: 'parallel',
    script: 'tests/play-entity-config.mjs',
    title: '实体级游玩配置：Schema 解析隔离（超时/异常/writeOnly）、存档 entityConfig、play.entity-config.* 控制面',
  },
  {
    id: 'MK27',
    tier: 'fast',
    pool: 'parallel',
    script: 'tests/desktop-play-entity-config-ui.mjs',
    title: '实体级游玩配置 UI 与检查栏调宽：oneOf 下拉 / 多选勾选、折叠配置区保存提示、拖拽 clamp 与记忆',
  },
  {
    id: 'MK12',
    tier: 'fast',
    pool: 'parallel',
    script: 'tests/plugin-non-game-loop.mjs',
    title: '非游戏双循环插件样板（@wisp/plugin-reflection）：内核零改动挂载 + main/reflection 隔离',
  },
  {
    id: 'MK13',
    tier: 'fast',
    pool: 'parallel',
    script: 'tests/desktop-plugins-view.mjs',
    title: '桌面端 Schema 驱动插件管理视图：白名单 IPC、严格投影、writeOnly 掩码与 view-play 兼容',
  },
  {
    id: 'MK14',
    tier: 'core',
    pool: 'parallel',
    script: 'tests/plugin-pack-install-e2e.mjs',
    title: '真包 npm pack + wisp plugin install + 真实 wisp-kernel 进程端到端',
  },
  {
    id: 'MK15',
    tier: 'core',
    pool: 'parallel',
    script: 'tests/play-autonomy-m1a.mjs',
    title: 'M1-A 通用游玩自主节律、Playbook 分层供给与有界行动日志',
  },
  {
    id: 'MK16',
    tier: 'fast',
    pool: 'parallel',
    script: 'tests/play-username.mjs',
    title: '实体自主取名：username-required/invalid 无惩罚、成功后才落盘、零身份回显与旧契约兼容',
  },
  {
    id: 'MK17',
    tier: 'core',
    pool: 'parallel',
    script: 'tests/loop-mid-turn-inbox.mjs',
    title: '主循环步间消息队列（Mid-Turn Inbox）：步间注入、宽限收束、提交后合并、静默升级与 S4 急停',
  },
  {
    id: 'MK18',
    tier: 'fast',
    pool: 'parallel',
    script: 'tests/play-goals-memory-guard.mjs',
    title: '会话级游玩目标层、目标驱动自主巡检与记忆提炼护栏',
  },
  {
    id: 'MK19',
    tier: 'core',
    pool: 'parallel',
    script: 'tests/in-character-thinking.mjs',
    title: '第一人称视角思考与决策（选项 A）：心智锚定、启动自愈、自主选择权与记忆去工单化',
  },
  {
    id: 'W1',
    tier: 'core',
    pool: 'parallel',
    script: 'tests/reasoning-trace-capture.mjs',
    title: '思考过程采集开关：OpenAI/Anthropic 原生 reasoning、空响应硬判据不放水、热切换、环境变量锁定、重启持久化、归属隔离与有界截断',
    basis: '诊断开关 captureReasoning',
  },
  {
    // 编号接在 main 已占用的 MK19 之后（rebase 时避让 !58 的 in-character-thinking）
    id: 'MK20',
    tier: 'core',
    pool: 'parallel',
    script: 'tests/model-context-window.mjs',
    title:
      '模型感知的动态上下文窗口（集成）：spawnKernel 往返、1M+ 端到端预算、四个内核生命周期并发与 policy 钳制',
  },
  {
    // 从 MK20 拆出的纯逻辑部分：不依赖 Kernel，毫秒级。
    // 拆分的理由是让这部分回到 fast 层、并让集成部分只跑真正需要内核的断言。
    id: 'MK20U',
    tier: 'fast',
    pool: 'parallel',
    script: 'tests/model-context-window-unit.mjs',
    title:
      '模型感知的动态上下文窗口（纯逻辑）：单一上限常量源、/models 元数据安全提取、四级确定性解析与预算裁剪',
  },
  {
    id: 'MK21',
    tier: 'fast',
    pool: 'parallel',
    script: 'tests/mk21-play-dialogue-isolation.mjs',
    title: 'A2.1 游戏内双向对话通道（play_event + midTurnInbox + [recent_play_dialogue]）与桌面 chat 严格隔离',
  },
  {
    id: 'MK22',
    tier: 'fast',
    pool: 'parallel',
    script: 'tests/mk22-world-notes-v2.mjs',
    title: 'A2.2 世界功能笔记 v2（v1 迁移、80 条无截断、Level 0 <= 200 tokens、query/get 与 ctx.play 服务隔离）',
  },
  {
    id: 'MK23',
    tier: 'fast',
    pool: 'parallel',
    script: 'tests/mk23-goal-stale-circuit-autonomy.mjs',
    title: 'A2.3/A2.4 目标软过期与同错熔断、观测 coalesceKey 合并/TTL/陈旧 runId 过滤、4s 短衔接与步内 delta 节流',
  },
  {
    id: 'MK24',
    tier: 'fast',
    pool: 'parallel',
    script: 'tests/plugin-compute-sandbox.mjs',
    title: '内置插件 @wisp/plugin-compute：隔离 VM 计算沙箱 run_js、4 种代码风格、防逃逸与超时强杀',
  },
  {
    // 实体回收站：软删除 / 恢复 / 彻底物理删除 + `.purging-*` 崩溃自愈。
    // 编号接在 main 已占用的 MK25 之后。
    id: 'MK26',
    tier: 'core',
    pool: 'parallel',
    script: 'tests/entity-recycle-bin.mjs',
    title:
      '实体回收站：移入回收站与列表分离、恢复（记忆保留 / 双 epoch 递增 / 旧工作戳失效）、彻底删除（磁盘 / 列表 / 孤儿 / 服务商解绑 / 跨重启不复活）与 .purging 崩溃自愈',
  },
  {
    id: 'MK25',
    tier: 'fast',
    pool: 'parallel',
    script: 'tests/plugin-reflection.mjs',
    title: '内置插件 @wisp/plugin-reflection：后台反思双循环隔离、异步派单合并、经验库原子持久化与仅退让重试',
  },
  {
    id: 'MK28',
    tier: 'fast',
    pool: 'parallel',
    script: 'tests/subagent-async-timeout.mjs',
    title: '后台子Agent异步无墙钟超时、流式心跳防卡死、取消推理落盘、8/4并发三级唤醒与存量策略迁移',
  },
  {
    id: 'MK29',
    tier: 'fast',
    pool: 'parallel',
    script: 'tests/plugin-vfs.mjs',
    title:
      '内置插件 @wisp/plugin-vfs：ctx.vfs 挂载契约、fs_* 动态门控（零挂载隐藏/只读隐藏 fs_edit）、实体与循环隔离、路径穿越拒载与读写检索语义',
  },
  {
    id: 'MK30',
    tier: 'core',
    pool: 'parallel',
    script: 'tests/plugin-llm-provider.mjs',
    title:
      '插件化 LLM Provider：resolveRetryPolicy 矩阵、内核统一重试与空响应硬判据、每插件持久目录与 secrets 隔离、Track A 协议元数据、窄控制面 provider.auth.*',
    basis: '插件化 LLM Provider（Task 1 内核与控制面）',
  },
  {
    id: 'E16',
    tier: 'desktop',
    pool: 'parallel',
    script: 'tests/desktop-plugin-provider-ui.mjs',
    title:
      '桌面端插件化 Provider 界面与鉴权：4 条窄 IPC 与 7 顶层键、authUrl 严格 https、动态协议下拉、两阶段非阻塞登录轮询与停表、零 innerHTML、E4 不变量',
    basis: '插件化 LLM Provider（Task 2 桌面端 UI）',
  },
  {
    id: 'MK31',
    tier: 'fast',
    pool: 'parallel',
    script: 'tests/multimodal-tool-images.mjs',
    title:
      '多模态视觉通道：OpenAI(deepseek-flash)/Anthropic 图像序列化、纯文本模型自动降级、工具 attachImages 临时视觉帧传递与旧帧自动释放、零长期记忆/遥测泄漏',
  },
  {
    id: 'MK32',
    tier: 'fast',
    pool: 'parallel',
    script: 'tests/live-trace-streaming.mjs',
    title:
      '实时思绪流与流式思考/工具调用：OpenAI/Anthropic 增量 SSE、ui_say 部分字段提取、LiveTraceHub 三轨分流与脱敏、白名单投影、主聊天折叠块与思绪面板渲染',
  },
  {
    id: 'MK33',
    tier: 'fast',
    pool: 'parallel',
    script: 'tests/memory-multilevel-hybrid.mjs',
    title:
      '个人记忆多级索引（L0 目录/L1 混合检索/L2 精确展开与来源溯源）、超限自动滚动归档摘要、WordPiece 分词与本地 ONNX 向量 RRF 融合召回',
  },
];

const startedAt = new Date();
const stamp = startedAt.toISOString().replace(/[:.]/g, '-');
// ---------------------------------------------------------------
// CLI 参数：分层 / 过滤 / 并发 / 列表
// ---------------------------------------------------------------
//
// 为什么需要这些：
//   改造前 95 个套件 100% 串行，一次全量约 17 分钟。改一行代码也要等 17 分钟，
//   结果就是没人愿意跑测试。分层后日常改动只跑 fast（秒级），
//   涉及内核/密钥时才跑 core，MR 前跑 fast,core,desktop,live。
//
// 即使参数一个都不传，行为也与改造前一致（全量串行跑完 95 个），
// 只是默认并发度变了 —— 想完全还原旧行为用 `--concurrency=1 --tier=all`。

function parseArgs(argv) {
  const opts = {
    tiers: null,        // null = 全部
    filter: null,       // 子串匹配 id 或 script
    concurrency: null,  // null = 见 defaultConcurrency()
    desktopConcurrency: null, // null = 见 defaultDesktopConcurrency()
    list: false,
  };
  for (const raw of argv) {
    const arg = String(raw);
    if (arg === '--list') { opts.list = true; continue; }
    const m = /^--([a-z-]+)=(.*)$/.exec(arg);
    if (m === null) continue;
    const [, key, val] = m;
    if (key === 'tier' || key === 'tiers') {
      opts.tiers = val.split(',').map((x) => x.trim()).filter((x) => x !== '');
    } else if (key === 'filter') {
      opts.filter = val;
    } else if (key === 'concurrency') {
      const n = Number(val);
      if (Number.isFinite(n) && n > 0) opts.concurrency = Math.floor(n);
    } else if (key === 'desktop-concurrency') {
      const n = Number(val);
      if (Number.isFinite(n) && n > 0) opts.desktopConcurrency = Math.floor(n);
    }
  }
  return opts;
}

const CLI = parseArgs(process.argv.slice(2));

/** 全部合法 tier 名。 */
const ALL_TIERS = ['fast', 'core', 'desktop', 'live', 'mutation'];

/** 按 --tier / --filter 选出本次要跑的套件（保持原始登记顺序）。 */
function selectSuites(all) {
  let picked = all;
  if (CLI.tiers !== null && !CLI.tiers.includes('all')) {
    picked = picked.filter((s) => CLI.tiers.includes(s.tier));
  }
  if (CLI.filter !== null) {
    const needle = CLI.filter.toLowerCase();
    picked = picked.filter(
      (s) => s.id.toLowerCase().includes(needle) || s.script.toLowerCase().includes(needle),
    );
  }
  return picked;
}

if (CLI.list) {
  console.log('ID      TIER       POOL         SCRIPT');
  for (const s of SUITES) {
    console.log(
      String(s.id).padEnd(8) + String(s.tier).padEnd(11) +
      String(s.pool).padEnd(13) + s.script,
    );
  }
  const counts = {};
  for (const s of SUITES) counts[s.tier] = (counts[s.tier] ?? 0) + 1;
  console.log('');
  console.log('按 tier 统计：' + ALL_TIERS.map((t) => `${t}=${counts[t] ?? 0}`).join('  '));
  process.exit(0);
}

const SELECTED = selectSuites(SUITES);
if (SELECTED.length === 0) {
  console.error('没有匹配的套件（--tier=' + String(CLI.tiers) + ' --filter=' + String(CLI.filter) + '）');
  process.exit(1);
}

const CPU_COUNT = Math.max(1, (await import('node:os')).cpus().length);

/**
 * 默认并发上限：`min(10, max(6, floor(CPU*0.4)))`（20 核 → 8）。
 *
 * **这个值在 Phase B 前后实测规律不同，别凭印象拍脑袋改**：
 *
 * Phase A 时它是 `CPU*0.3`（20 核 → 6），因为当时 `P1` 是一个跑 40s 的单体套件，
 * 提高并发只会让它自己被拖慢，关键路径由它决定，并发越高越亏：
 *   | 并发 | 墙钟 |
 *   |---:|---:|
 *   |  6 | 49.4s |
 *   |  8 | 54.7s |
 *   | 12 | 59.8s |
 *
 * Phase B 把 `P1` 拆成 crud/probe/lifecycle 三套后，空载实测曾测到 12–14 略快：
 *   | 并发 | 墙钟 |
 *   |---:|---:|
 *   |  6 | 46.2s |
 *   |  8 | 40.4s |
 *   | 10 | 37.6s |
 *   | 12 | 36.7s |
 *   | 14 | 34.9s |
 *   | 16 | 37.9s |
 *   | 20 | 39.7s（且出现 1 个失败套件）|
 *
 * 但常规白天工作负载下再次实测发现，`12` 与 `8` 墙钟持平（约 48s），而 `12` 会明显
 * 放大单套件抖动（曾连续两轮压爆 `MK15`/`MK18` 的短异步清理窗口），`P2`/`P6` 等
 * 反复调 ACL helper 的套件也更易互抢 CPU。因此默认收敛为 `CPU*0.4`（20 核 → 8，
 * 上限 10，与 MC 插件仓口径一致）；空载若想压极限仍可用 `--concurrency=N` 覆盖
 * （含 `=1` 完全串行）。
 */
function defaultConcurrency() {
  return Math.min(10, Math.max(6, Math.floor(CPU_COUNT * 0.4)));
}

/**
 * 默认 desktop 并发：4。
 *
 * `desktop` 池每个套件都要拉一个真实 Electron 进程（渲染进程 + GPU 进程），
 * 内存与 GPU 上下文开销远大于普通套件。2026-12-04 本机（20 逻辑核）空载实测
 * `--tier=desktop` 的墙钟（Phase A 时 `E2` 还是 35s 的单体）：
 *
 *   | 并发 | 墙钟 |
 *   |---:|---:|
 *   | 2 | 48.7s |
 *   | 3 | 37.3s |
 *   | 4 | 35.9s |
 *   | 5 | 36.0s |
 *
 * 4 之后进入平台期。Phase B 把 `E2` 从 35.4s 降到 9.9s 后，本层关键路径变成
 * `E4`(22.1s)，5 个套件在并发 4 下基本一轮跑完，该值仍然适用。
 */
function defaultDesktopConcurrency() {
  return 4;
}

const PARALLEL_LIMIT = CLI.concurrency ?? defaultConcurrency();
/**
 * desktop 池并发：`--concurrency=N` 会同时覆盖它，但与 `defaultDesktopConcurrency()` 取**较小者**。
 *
 * 理由：排障时常要 `--concurrency=1` 或 `--concurrency=8`，那是为了压 `parallel` 池的竞态；
 * 若它顺带把 Electron 池也拉到 8，GPU/内存争抢会让渲染超时变成假红 ——
 * 恰好污染了正在定位的那个竞态。想显式放大 desktop 池请用 `--desktop-concurrency=N`。
 */
const DESKTOP_LIMIT = Math.min(
  CLI.concurrency ?? Number.POSITIVE_INFINITY,
  CLI.desktopConcurrency ?? defaultDesktopConcurrency(),
);

/**
 * 跑一个套件。返回与旧版 spawnSync 等价的结果对象。
 *
 * 超时保护：旧版只有一个全局 20 分钟。现在按池给单套件上限，
 * 超时强杀并标 timeout —— 旧版遇到挂起要白等 20 分钟。
 */
function runSuite(suite, extraArgs = [], extraEnv = {}) {
  const timeoutMs = suite.pool === 'mc-live' ? 180_000 : 120_000;
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const child = spawn(process.execPath, [suite.script, ...extraArgs], {
      cwd: repoRoot,
      env: { ...process.env, NODE_ENV: 'development', ...extraEnv },
      windowsHide: true,
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;

    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });

    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch { /* 已退 */ }
    }, timeoutMs);

    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        status: timedOut ? 1 : code,
        signal: null,
        stdout,
        stderr: timedOut ? stderr + `\n[suite-timeout] 超过 ${timeoutMs}ms 被强杀` : stderr,
        elapsedMs: Date.now() - startedAt,
        timedOut,
      });
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({
        status: 1,
        signal: null,
        stdout,
        stderr: stderr + '\n[spawn-error] ' + String(err.message),
        elapsedMs: Date.now() - startedAt,
        timedOut: false,
      });
    });
  });
}

/**
 * 有界并发池 —— 按预估耗时**降序派活**（LPT, Longest Processing Time first）。
 *
 * 为什么要分池而不是一把梭全并发：
 *   - `mc-live` 池共享同一个 MC 服务器端口，必须串行
 *   - `src-mutate` 池原地改源码 + 全量 tsc，必须独占，否则会污染别的套件
 *   - `desktop` 池每个都要拉 Electron，并发受限（见 defaultDesktopConcurrency）
 *
 * 为什么要 LPT 而不是 FIFO：
 *   同一批套件，FIFO 会让 `P1`(48s) / `MK14`(35s) 这种重套件落到队尾，
 *   最后一个长套件独自拖尾，墙钟被它钉死。按耗时降序派活能让重套件第一时间入队。
 *
 * 结果按**原登记顺序**回填，保证 SUMMARY 可读性不受调度顺序影响。
 */
async function runPool(suites, limit) {
  const out = new Array(suites.length);
  // 按预估耗时降序，同权重保持原登记顺序（Array#sort 在 V8 是稳定的）
  const dispatch = suites
    .map((suite, index) => ({ suite, index }))
    .sort((a, b) => estimateMs(b.suite) - estimateMs(a.suite));

  let cursor = 0;
  // `Math.max(1, …)`：`--concurrency=0` 之类的退化输入会把 worker 数算成 0，
  // 那样 `out` 全是 undefined，后面读 `result.stdout` 直接 TypeError。
  // 宽度至少 1，与 MC 仓 runPool 的口径保持一致。
  const width = Math.max(1, Math.min(limit, dispatch.length));
  const workers = Array.from({ length: width }, async () => {
    while (true) {
      const slot = cursor;
      cursor += 1;
      if (slot >= dispatch.length) return;
      const { suite, index } = dispatch[slot];
      out[index] = await runSuite(suite, suite.__extraArgs ?? [], suite.__extraEnv ?? {});
    }
  });
  await Promise.all(workers);
  return out;
}


// ---------------------------------------------------------------
// LPT 调度权重：上一轮实测 → 内置实测表 → 保守默认
// ---------------------------------------------------------------
//
// 为什么需要权重表：FIFO 派活会让最长的套件落到队尾独自拖尾。
// 2026-12-03 基线（20 核）`fast,core` 串行等价 309.2s、墙钟 71s，
// 其中 `P1` 48s / `MK14` 35s / `S6` 27s 只要还没入队，池子就吃不饱。
//
// **权重只影响派发顺序**，不参与 PASS/FAIL 判定，也不影响任何超时上限。
// 权重不准最多让墙钟变长一点，绝不能让本轮测试失败或变绿。

/**
 * 内置实测表（`fast`/`core` 取 2026-12-03 20 逻辑核首轮实测，
 * `desktop` 取 2026-12-04 单套件实跑）。
 *
 * 只在没有上一轮证据时使用。新增套件忘了登记也能跑 —— 走保守默认值。
 *
 * **`desktop` 必须登记**：不登记就到不了队首，LPT 对整层失效
 * （Phase B 前 `E2` 单跑 35s、之后 `E4` 22s，无论谁是长尾，排在队尾时整层墙钟都被钉死）。
 */
const KNOWN_DURATIONS_MS = {
  // --- 重套件（>10s），必须第一时间入队 ---
  P1: 11_200,
  P1p: 11_500,
  P1l: 10_400,
  P1x: 1_570,
  MK14: 15_951,
  // 实测 7.2s（含 3 次真实子进程 spawn + 多轮关库/改名/rm）。
  // 不登记的后果不是「排错队」而是 LPT 把它当 5s 塞进队尾，墙钟尾长被它决定。
  MK26: 7_200,
  S6: 2_800,
  P2: 20_500,
  MK20: 1_959,
  MK20U: 124,
  'V7+V8': 1_980,
  S7: 13_682,
  E11: 2_758,
  P6: 2_686,
  P3: 11_088,
  // --- desktop 池（Phase B 后单套件实跑）---
  // `E2` 经 Phase B 去盲睡后从 35.4s 降到 9.9s，现在的关键路径是 `E4`(22.1s)。
  // 权重必须跟着实测走，否则 LPT 会把真正的长套件排到队尾 —— 文档里
  // 「test:desktop 的墙钟由 E4 决定」这句话才有代码依据。
  E4: 22_080,
  E5: 7_857,
  U1: 6_318,
  E3: 3_529,
  E2: 9_891,
  // --- 中量（3–10s）---
  V1: 7_335,
  E12: 6_497,
  E10: 6_228,
  R1: 5_966,
  S3: 5_735,
  MK15: 4_553,
  S5: 4_297,
  E1b: 3_995,
  V9: 3_798,
  R0: 3_741,
  V12: 3_465,
  MK17: 3_213,
  W1: 2_918,
  C53: 2_741,
  E1: 2_493,
  S2: 2_430,
  MK19: 2_092,
  MK9: 2_000,
  V3: 1_939,
  E14: 1_815,
  V4: 1_594,
  C51: 1_541,
  E9: 1_422,
  E15: 1_386,
  V2: 1_339,
  V11: 1_270,
  MK18: 1_256,
  C54: 1_207,
  P1b: 1_179,
  MK0: 1_005,
  C52: 1_005,
  S4: 997,
  S1: 995,
  C49: 876,
  V10: 838,
  E13: 793,
  MK12: 765,
  MK11: 695,
  MK16: 634,
  MK13: 464,
  MK4: 437,
  C35: 433,
  C33: 431,
  V6: 333,
  MK10: 326,
  MK1: 311,
  MK2: 292,
  P1c: 277,
  MK5: 245,
  E8: 241,
  MK6: 228,
  C40: 224,
  E7: 213,
  MK3: 199,
  C34: 181,
  V5: 178,
  E6: 148,
  MK8: 147,
  MK7: 147,
  C1: 144,
};

/** 完全没有权重的套件用的保守默认值。宁可高估，别让它落到队尾。 */
const DEFAULT_ESTIMATE_MS = 5_000;

/** 上一轮实测耗时的落盘位置（`verify-evidence/` 已 gitignore）。 */
const DURATIONS_CACHE = join(repoRoot, 'verify-evidence', '.last-suite-durations.json');

/** 运行时权重表：`id → 预估毫秒`。由 `loadDurationTable()` 在开跑前填好。 */
let durationTable = new Map();
/** 权重来源描述，打印在日志里便于核对 LPT 是否真的生效。 */
let durationSource = '内置表';

function estimateMs(suite) {
  return durationTable.get(suite.id) ?? DEFAULT_ESTIMATE_MS;
}

function isValidDuration(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/**
 * 载入排序权重。
 *
 * 优先级（逐个套件）：上一轮实测 → 内置实测表 → 保守默认。
 *
 * 容错：文件缺失 / JSON 损坏 / 顶层不是对象 → 整份忽略，全部回退内置表。
 * 任何异常都不抛出，只打印一行说明 —— 调度权重不准不该让本轮测试失败。
 *
 * 缓存里出现 SUITES 已经不存在的 id 时**只告警不忽略**：那些是已删除套件的陈旧权重
 * （比如 `--filter` 跑过之后退役的 id），留着不影响判定，但会让排查时误以为它们还在。
 * 与 MC 仓 `run-tests.mjs` 的「整份忽略」有意不同 —— 那边套件清单会整体换代，
 * 这边只是偶发增删，逐条回退更稳。
 */
async function loadDurationTable(suites) {
  const table = new Map();
  let measured = {};
  let cacheNote = '无上一轮证据';

  try {
    const raw = await readFile(DURATIONS_CACHE, 'utf8');
    const parsed = JSON.parse(raw);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      measured = parsed;
      cacheNote = '读上一轮实测';
    } else {
      cacheNote = '上一轮证据格式不对，忽略';
    }
  } catch (err) {
    cacheNote = isCode(err, 'ENOENT') ? '无上一轮证据' : '上一轮证据读取失败，忽略';
  }

  const knownIds = new Set(SUITES.map((s) => s.id));
  const staleIds = Object.keys(measured).filter((id) => !knownIds.has(id));
  if (staleIds.length > 0) {
    console.log(`  · 耗时缓存含已退役套件 id（忽略）：${staleIds.join(', ')}`);
  }

  let hits = 0;
  for (const suite of suites) {
    const prev = measured[suite.id];
    if (isValidDuration(prev)) {
      table.set(suite.id, prev);
      hits += 1;
    } else if (isValidDuration(KNOWN_DURATIONS_MS[suite.id])) {
      table.set(suite.id, KNOWN_DURATIONS_MS[suite.id]);
    } else {
      table.set(suite.id, DEFAULT_ESTIMATE_MS);
    }
  }

  durationTable = table;
  durationSource =
    hits === 0
      ? `内置表（${cacheNote}）`
      : `上一轮实测 ${hits}/${String(suites.length)} + 内置表回退`;
}

/**
 * 把本轮实测耗时写回缓存，供下一轮 LPT 使用。
 *
 * 只写**本次实际跑过**的套件 —— 用 `--filter` 跑单套件时不会把其余套件的权重冲掉：
 * 先读旧缓存合并，再覆盖本轮跑过的那些。
 *
 * **按池区分可信度**：`parallel` 池任意并发下的实测都能当下一轮参考；
 * 但 `desktop` 池的耗时是「并发 N 下的墙钟」，N 一变就不具可比性，
 * 所以只在 `desktop` 并发 ≥2 且该套件本轮单独占用（并发 1）时才写，
 * 否则**保留**旧值 / 回退内置表 —— 宁可用静态权重，也不要拿失真的数当依据。
 *
 * 写失败只告警，不让测试失败。
 */
async function persistDurations(results) {
  if (results.length === 0) return;
  let merged = {};
  try {
    const parsed = JSON.parse(await readFile(DURATIONS_CACHE, 'utf8'));
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) merged = parsed;
  } catch {
    /* 没有旧缓存，从空开始 */
  }
  for (const r of results) {
    if (!isValidDuration(r.elapsedMs)) continue;
    // desktop 池在并发 >1 时的实测含 GPU/内存争抢，不具跨轮可比性 —— 丢弃，回退内置表
    if (r.pool === 'desktop' && (r.concurrency ?? 1) > 1) continue;
    merged[r.id] = r.elapsedMs;
  }
  try {
    await writeFile(DURATIONS_CACHE, `${JSON.stringify(merged, null, 2)}\n`, 'utf8');
  } catch (err) {
    console.warn(`[lpt] 耗时缓存写入失败（不影响本轮结论）：${String(err)}`);
  }
}

function isCode(err, code) {
  return (
    typeof err === 'object' &&
    err !== null &&
    err.code === code
  );
}

const evidenceDir = join(repoRoot, 'verify-evidence', stamp);
await mkdir(evidenceDir, { recursive: true });

console.log(`V1–V12 编排开始 ${startedAt.toISOString()}`);
console.log(`Node ${process.version}`);
console.log(`仓库 ${repoRoot}`);
console.log(`证据目录 ${evidenceDir}\n`);


// ---------------------------------------------------------------
// 按池调度
// ---------------------------------------------------------------
//
// 分组顺序（也是串行依赖顺序）：
//   1. parallel 池（fast + core 里无共享状态的）—— 有界并发
//   2. desktop 池 —— 独立并发（见 defaultDesktopConcurrency）
//   3. mc-live 池 —— 串行（共享同一 MC 服务器）
//   4. src-mutate 池 —— **最后独占**（原地改源码 + 全量 tsc）
//
// src-mutate 放最后是硬要求：它会改写 src/secrets/store.ts 并重编译 dist/，
// 与任何其他套件并发都会互相污染。
//
// 每个池内部按 LPT（预估耗时降序）派活，见 runPool。
const POOL_ORDER = ['parallel', 'desktop', 'mc-live', 'src-mutate'];

/** 收集本次要跑的套件，按原始登记顺序分组。 */
function groupByPool(suites) {
  const groups = new Map();
  for (const pool of POOL_ORDER) groups.set(pool, []);
  for (const s of suites) {
    if (!groups.has(s.pool)) groups.set(s.pool, []);
    groups.get(s.pool).push(s);
  }
  return groups;
}

const results = [];
const resultById = new Map();

const groups = groupByPool(SELECTED);
const wallStartedAt = Date.now();

/** 本窗口内实测耗时（只用于写回 LPT 缓存，不参与判定）。 */
const measuredDurations = [];

console.log(`并发：parallel=${String(PARALLEL_LIMIT)}  desktop=${String(DESKTOP_LIMIT)}  ` +
  `（CPU ${String(CPU_COUNT)} 核；--concurrency=N 可覆盖）`);

for (const pool of POOL_ORDER) {
  const group = groups.get(pool) ?? [];
  if (group.length === 0) continue;

  const limit =
    pool === 'parallel' ? PARALLEL_LIMIT :
    pool === 'desktop' ? DESKTOP_LIMIT :
    1; // mc-live / src-mutate 强制串行

  // 先载入权重表，把「权重来源」和「实际派发顺序」打出来，
  // 便于事后核对 LPT 是否真的按降序派活（而不是只在注释里声称）。
  await loadDurationTable(group);
  const dispatchOrder = group
    .slice()
    .sort((a, b) => estimateMs(b) - estimateMs(a))
    .map((s) => `${s.id}(${(estimateMs(s) / 1000).toFixed(1)}s)`);

  console.log(`=== 池 ${pool}：${String(group.length)} 个套件，并发 ${String(limit)} ===`);
  console.log(`  调度：LPT 降序，权重来源 ${durationSource}`);
  if (pool === 'parallel') {
    console.log(`  派发顺序：${dispatchOrder.slice(0, 12).join(' → ')}${dispatchOrder.length > 12 ? ' → …' : ''}`);
  }
  console.log('');

  // P4 会先跑一遍完整 P3 作为 baseline。若 P3 刚刚在同一轮里通过，
  // 那遍 baseline 是纯重复（约 6s）。这里给 P4 送上证据，让它跳过。
  //
  // **只在 P3 本次真的通过时才送**。P3 没跑、被 SKIP 或失败时，
  // P4 会自己老老实实跑 baseline——判别力不打折。
  const p3Entry = resultById.get('P3');
  const p3Green =
    p3Entry !== undefined && p3Entry.exitCode === 0 && p3Entry.failedCount === 0;
  if (pool === 'src-mutate') {
    for (const suite of group) {
      if (suite.id === 'P4' && p3Green) {
        suite.__extraArgs = ['--skip-baseline'];
        suite.__extraEnv = { WISP_P3_JUST_PASSED: '1' };
        console.log('  · P3 本轮已全绿，P4 跳过重复 baseline');
      }
    }
  }

  const raw = await runPool(group, limit);

  for (let k = 0; k < group.length; k += 1) {
    const suite = group[k];
    const result = raw[k];
    const label = String(suite.id).padEnd(6);
    const stdout = result.stdout;
    const stderr = result.stderr;

    // **修正计数正则。**
    //
    // 旧版是 /^PASS {2}/gm —— 只认行首恰好两个空格。
    // 但本仓有 40+ 个套件打印的是 `  PASS `（两空格缩进），于是那些套件
    // 在 SUMMARY.md 里的 PASS 计数全部显示为 0，看起来像「零断言通过」。
    // 改成允许行首任意空白。
    const passedCount = (stdout.match(/^\s*PASS\s+/gm) ?? []).length;
    const failedCount = (stdout.match(/^\s*FAIL\s+/gm) ?? []).length;
    const skippedCount = (stdout.match(/^\s*SKIP\s+/gm) ?? []).length;
    const suiteSkipped = result.status === 2;
    const summaryLine =
      (stdout.split('\n').find((l) => l.startsWith('[') && l.includes(']')) ?? '').trim();

    await writeFile(
      join(evidenceDir, `${String(suite.id).replace('+', '-')}.log`),
      [
        `# ${suite.id} · ${suite.title}`,
        `# script: ${suite.script}`,
        `# tier: ${suite.tier}  pool: ${suite.pool}`,
        `# node: ${process.version}`,
        `# elapsedMs: ${result.elapsedMs}`,
        `# exitCode: ${String(result.status)}`,
        result.timedOut ? '# TIMED OUT' : '',
        '',
        '## stdout',
        stdout,
        '## stderr',
        stderr,
      ].join('\n'),
      'utf8',
    );

    const entry = {
      id: suite.id,
      script: suite.script,
      title: suite.title,
      tier: suite.tier,
      pool: suite.pool,
      exitCode: result.status,
      passed: result.status === 0,
      suiteSkipped,
      skippedCount,
      elapsedMs: result.elapsedMs,
      passedCount,
      failedCount,
      summary: summaryLine,
      timedOut: result.timedOut === true,
      basis: suite.basis,
    };
    results.push(entry);
    resultById.set(suite.id, entry);
    // 池内并发下实测耗时会互相干扰，只作下一轮 LPT 排序参考，不参与判定。
    // 记下 pool：`desktop` 池是「并发 3 下的墙钟」，与 `parallel` 池单套件口径不同，
    // 混进同一张表会让下一轮 LPT 拿到失真的权重（见 persistDurations 的按池回退）。
    measuredDurations.push({
      id: suite.id,
      elapsedMs: result.elapsedMs,
      pool: suite.pool,
      concurrency: limit,
    });

    console.log(
      `  ${label} exit=${String(result.status)}  PASS=${passedCount} FAIL=${failedCount}  ` +
      `${result.elapsedMs}ms${result.timedOut ? '  [超时]' : ''}  ${summaryLine}`,
    );
    if (result.status !== 0 && result.status !== 2) {
      const tail = stdout.split('\n').filter((l) => /^\s*FAIL/.test(l)).join('\n');
      if (tail !== '') console.log(`    ${tail.replace(/\n/g, '\n    ')}`);
      if (stderr.trim() !== '') {
        console.log(`    stderr: ${stderr.trim().slice(0, 800)}`);
      }
    }
  }
  console.log('');
}

const wallMs = Date.now() - wallStartedAt;

// 把本轮实测耗时写回，供下一轮 LPT 排序。只影响派发顺序，不参与判定。
await persistDurations(measuredDurations);

// 按**原始登记顺序**重排，保证 SUMMARY 可读性与改造前一致
results.sort((a, b) => {
  const ia = SUITES.findIndex((s) => s.id === a.id);
  const ib = SUITES.findIndex((s) => s.id === b.id);
  return ia - ib;
});

// ---- 汇总 ----
/**
 * **变异层套件（P4）的 FAIL 行不计入全局失败数。**
 *
 * 理由：P4 的做法就是「故意把 sameIdentity 改坏，然后跑 P3，看它会不会变红」。
 * 那些 FAIL 行是**期望产物**——P3 不红才说明反证失效、P4 才该报错。
 *
 * 改造前这不影响结论，因为 P4 自身 exit 0，而退出码只看 exit code。
 * 但本次把 PASS/FAIL 计数修准之后（旧正则漏掉缩进两格的套件），
 * P4 里那 8 条预期 FAIL 会显示成「全局失败 8 项断言」，
 * 与「结论：全部通过」并列出现，看起来像自相矛盾。
 *
 * 只对 mutation 层剔除。其他层若出现 FAIL 行，一律照实计入。
 */
const countFor = (r, field) => (r.tier === 'mutation' ? 0 : r[field]);

const totalPassed = results.reduce((s, r) => s + r.passedCount, 0);
const totalFailed = results.reduce((s, r) => s + countFor(r, 'failedCount'), 0);
const mutationExpectedFails = results.reduce(
  (s, r) => s + (r.tier === 'mutation' ? r.failedCount : 0),
  0,
);
// SKIP 统计（B3-P1-2：三态判定必须只有一个真源）
const totalSkipped = results.reduce((s, r) => s + r.skippedCount, 0);
const skippedSuites = results.filter((r) => r.suiteSkipped).map((r) => r.id);

/**
 * 三态判定（唯一真源）。FAIL 行、结论文案、退出码**全部**由它派生，
 * 不允许各写各的（第 3 轮复审 B3-P1-2：同一份报告里出现
 * 「FAIL 行 / 失败 0 项 / 退出码 0」三者互相矛盾）。
 *
 *   PASS  — 所有 suite exit 0
 *   SKIP  — 有整包跳过（exit 2），但没有任何 suite 失败
 *   FAIL  — 任一 suite exit 1 或崩溃
 */
const failedSuites = results.filter((r) => !r.passed && !r.suiteSkipped);
const verdict = failedSuites.length > 0 ? 'FAIL' : skippedSuites.length > 0 ? 'SKIP' : 'PASS';
const allGreen = verdict !== 'FAIL';
/** 退出码：PASS=0，SKIP=2（三态可区分），FAIL=1。 */
const exitCode = verdict === 'PASS' ? 0 : verdict === 'SKIP' ? 2 : 1;
const conclusionText =
  verdict === 'PASS'
    ? '**全部通过**'
    : verdict === 'SKIP'
      ? `**通过但存在整包跳过**（${skippedSuites.join('、')}）`
      : `**失败 ${failedSuites.length} 个 suite / ${totalFailed} 项断言**`;

const summaryLines = [
  '# 验证证据汇总',
  '',
  `- 运行时间：${startedAt.toISOString()}`,
  `- Node：${process.version}`,
  `- 仓库：${repoRoot}`,
  `- 结论：${conclusionText}`,
  `- 断言计数：PASS ${totalPassed} / SKIP ${totalSkipped} / FAIL ${totalFailed}`,
  '',
  '> **编号说明（务必先看）**：本表混有两套互不相干的编号体系，`V1`–`V12` 在两边含义不同：',
  '>',
  '> | 体系 | 出处 | V2 含义 | V3 含义 |',
  '> |---|---|---|---|',
  '> | **第 0 步内核骨架** | `REQUIREMENTS.md` 的 V1–V6 验收 | 急停后两种 epoch 逐实体 +1 | 急停期间强杀重启仍 halted |',
  '> | **界面与提供商配置** | `tmp/team/20261120-wisp-ui-provider/task-contract.md` | 经界面配置提供商并保存 | 拉取模型列表 / 填错地址报错 |',
  '>',
  '> 因此**不要**把本表里 `V2` / `V3` 行的 PASS 读成「界面配提供商已通过」。',
  '> 界面侧对应的是 `E2`（实体详情 / 急停开关）、`E3`（锁占用提示）、`E4`（提供商表单）。',
  '> 为免混淆，`V2` / `V3` 两行在下方「每条验收的说明」里都标注了各自属于哪套体系。',
  '',
  '| 验收 | 脚本 | 所属体系 | 退出码 | PASS | SKIP | FAIL | 耗时(ms) | 结果 |',
  '|---|---|---|---|---|---|---|---|---|',
  ...results.map(
    (r) =>
      `| ${r.id} | \`${r.script}\` | ${r.basis ?? '第 0 步内核骨架'} | ${String(r.exitCode)} | ${r.passedCount} | ${r.skippedCount} | ${r.failedCount} | ${r.elapsedMs} | ${
        r.suiteSkipped ? 'SKIP' : r.passed ? 'PASS' : '**FAIL**'
      } |`,
  ),
  '',
  '## 每条验收的说明',
  '',
  ...results.map((r) => `- **${r.id}** · [${r.basis ?? '第 0 步内核骨架'}] ${r.title}`),
  '',
  '## 界面侧验收与契约 V 编号的对应',
  '',
  '| 契约验收项 | 由哪个 suite 证明 |',
  '|---|---|',
  '| V1 Electron 窗口能打开 | `E2`（截图 + 断言）|',
  '| V2 经界面配置提供商并保存 | **`E4`**（不是 V2 行）|',
  '| V3 拉取模型 / 填错地址报错 | **`E4`**（不是 V3 行）|',
  '| V4 渲染进程拿不到密钥全文 | `U1` |',
  '| V5 渲染进程拿不到内核 token | `U1` |',
  '| V6 经界面创建实体 | `E2` |',
  '| V7 人格校验生效 | `E1` |',
  '| V8 实体详情可查看 | `E2` |',
  '| V9 急停开关 / 跨重启保持 | `E2` |',
  '| V10 数据目录被占用时提示明确 | `E3` |',
  '| V11 npm test 不回归 | 本文件 |',
  '| V12 build 与 typecheck 通过 | `V7+V8` suite |',
  '',
  '## 证据文件',
  '',
  '每条验收的完整 stdout/stderr 原文保存在同目录 `<id>.log`。',
  '',
];

await writeFile(join(evidenceDir, 'SUMMARY.md'), summaryLines.join('\n'), 'utf8');
// 只留最近一次，便于 review 直接读
await writeFile(join(repoRoot, 'verify-evidence', 'LATEST'), stamp, 'utf8');

console.log('='.repeat(70));
console.log(`汇总：PASS 断言 ${totalPassed}，SKIP 用例 ${totalSkipped}，FAIL 断言 ${totalFailed}`);
if (mutationExpectedFails > 0) {
  console.log(
    `  （变异层另有 ${mutationExpectedFails} 条 FAIL 是 P4 的预期产物：它正在验证「变异后必须变红」）`,
  );
}
if (skippedSuites.length > 0) {
  console.log(`整包跳过（0 项执行，不计入通过）：${skippedSuites.join('、')}`);
}
for (const r of results) {
  // 三态渲染：与 SUMMARY 表格、结论文案、退出码同源（B3-P1-2）
  const rowVerdict = r.suiteSkipped ? 'SKIP' : r.passed ? 'PASS' : 'FAIL';
  console.log(
    `  ${r.id.padEnd(7)} exit=${String(r.exitCode).padEnd(3)} ${rowVerdict.padEnd(4)}  ${r.summary}`,
  );
}
console.log(`证据：${relative(repoRoot, evidenceDir)}`);
console.log(`结论：${conclusionText.replace(/\*\*/g, '')}（退出码 ${String(exitCode)}）`);
console.log('='.repeat(70));

// 退出码由三态判定派生：PASS=0 / SKIP=2 / FAIL=1。
// 这样 CI 无法把"有整包跳过"误判为"全部通过"，也不会把 SKIP 当失败。
process.exit(exitCode);
