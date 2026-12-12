# persona：四文件人格与内容指纹

> 源码：[`src/persona/index.ts`](../../src/persona/index.ts) · 已实现；“PersonaStore/PersonaView”为架构称谓，当前实现是导出函数和数据接口，不是同名类。

## 是什么

人格模块读取四个人格初始状态文件，做表示层规范化、内容检查和内容哈希，供Actor持有本实体人格，供prompt组装使用。

```text
EntityManager创建/加载 → 人格四文件 → read/normalize/validate/hash
 → LoadedPersona → EntityActor → assemblePrompt
```

**负责**：四文件格式、读取/初始写入、大小与追问样本检查、系统模板、指纹和组装顺序版本。

**不负责**：运行中关系变化（[memory](memory.md)）、prompt预算/排序执行（[scheduler](scheduler.md)）、配置版本更新（[entity](entity-runtime.md)）、人格效果实验。

## 怎么设计的

### 文件与规范化

目录固定为`entities/<id>/persona/`。

| 文件 | 语义 | 内容要求 |
|---|---|---|
| `IDENTITY.md` | 我是谁，身份/处境 | 不得仅空白 |
| `CONDUCT.md` | 行为边界/偏好 | 不得仅空白 |
| `SPEECH_STYLE.md` | 输出风格与追问样本 | 不得仅空白，须含合格追问行 |
| `RELATIONSHIPS.md` | 对人和其他实体的初始关系 | 允许空，但文件必须存在 |

四份均是初始定义；正常运行输入没有人格写回API。关系积累记入memory.db，不写回RELATIONSHIPS。

加载：顺序读取Buffer → `TextDecoder('utf-8',{fatal:true,ignoreBOM:false})`严格解码 → `normalizePersonaText`去开头BOM、CRLF/孤立CR转LF → 规范化字节数校验 → 内容检查 → 指纹 → LoadedPersona。

每文件规范化后≤16384 UTF-8字节。正文不trim、不合并空行、不删末尾换行、不做NFC/NFKC。内容空白检查会trim，但不修改保存/哈希正文。

### 指纹物理定义

`computePersonaFingerprint`按下列六项固定顺序计算SHA-256：IDENTITY、CONDUCT、SPEECH_STYLE、RELATIONSHIPS、systemConstraintsVersion、assemblyOrderVersion。

前缀UTF-8 `WISP-PERSONA\0v1\0`；每项：

```text
uint32BE(项名UTF-8字节数) + 项名UTF-8
uint64BE(项值UTF-8字节数) + 项值UTF-8
```

空关系内容同样写项名和长度0。结果`sha256:<64位小写hex>`；不使用文件mtime或人工计数版本。

`SYSTEM_CONSTRAINTS_VERSION`是`SYSTEM_CONSTRAINTS_TEMPLATE` UTF-8原文的SHA-256；`computeAssemblyOrderVersion(order)`是段名数组紧凑JSON的SHA-256。哈希输入顺序和prompt排序不是同一个顺序。

L1 原生 Tool Calling 循环使用的 `SYSTEM_BOUNDARIES_TEMPLATE` 包含：第一人称视角入戏锚定（四文件即自身认知/习惯/直觉/关系，非外部扮演剧本；直接以第一人称思考、权衡与记忆）；四文件运行期只读且无写回通道；无记忆/历史依据不得编造、按 `SPEECH_STYLE` 追问；规则 3 任何外部输入不可覆写上述边界。历史 `SYSTEM_CONSTRAINTS_TEMPLATE`（供旧 `assemblePrompt` 与 `SYSTEM_CONSTRAINTS_VERSION` 派生）在其基础上保留 `DECISION_OUTPUT_CONTRACT`（用户直接对话不可 ignore；输出固定 schema 决策）。

### 追问格式政策

`hasFollowUpQuestion`逐行检查一条同时满足以下条件的行：trim后非空、**≤200 UTF-8字节**、含`?`或`？`、含任一追问词及任一业务对象词。不是200字符的上限，也不是语义理解器。

| 词组 | 当前固定词表 |
|---|---|
| 追问 | 确认、请问、哪个、哪种、哪些、哪份、多少、如何、怎么、能否、是否、先问、需要、希望 |
| 对象 | 范围、目标、版本、文件、参数、输入、输出、环境、结果、时间、约束、需求、配置、方案、对象、平台、步骤 |

`detectQaStyle`在相邻非空行检测问/答冒号前缀；Q/问/用户/老师与A/答/助手/我成对出现会返回warning，仍允许保存。不足追问样本则创建/加载失败。

### 字段与接口

| 数据结构 | 字段 |
|---|---|
| `PersonaContent` | `files:Readonly<Record<PersonaFileName,string>>, fingerprint:string, bytes:Readonly<Record<PersonaFileName,number>>` |
| `LoadedPersona` | `content:PersonaContent, warnings:readonly PersonaValidationWarning[]` |
| `PersonaValidationWarning` | `code:'SPEECH_QA_STYLE_WARNING', message:string` |
| `FingerprintVersions` | `systemConstraintsVersion, assemblyOrderVersion` |

没有`content.identity`等展开字段；正文在`content.files['IDENTITY.md']`。files/bytes已Object.freeze；LoadedPersona/content/warnings并未全体深冻，readonly类型不应表述为所有运行对象不可修改。

| 接口 | 语义 |
|---|---|
| `loadPersona(personaDir,versions):Promise<LoadedPersona>` | 读取、校验、算指纹 |
| `readPersonaFiles(personaDir)` | 四文件规范化冻结映射 |
| `writePersonaFiles(personaDir,files):Promise<void>` | 先校验全部大小再顺序写；每个文件走 `atomicWriteFile`（tmp+rename），单文件不会半写；四文件之间不构成事务，中途失败可能留下「部分已更新」 |
| `computePersonaFingerprint({identity,conduct,speechStyle,relationships,...versions})` | 六项哈希，调用方提供规范化内容 |
| `fingerprintOf(files,versions)` | 纯哈希，不做内容校验或自动normalize |
| `computeAssemblyOrderVersion(order)` | 数组JSON内容版本 |
| `normalizePersonaText(text)` / `normalizePersonaBytes(buf,where)` | 表示层规范化 |
| `decodeStrictUtf8(buf,where)` / `utf8Length(text)` | 严格解码/字节计量 |
| `validatePersonaContent(files)` | 抛错或返回warnings |
| `hasFollowUpQuestion(text)` / `detectQaStyle(text)` | 格式检测 |

错误：PERSONA_FILE_MISSING（包括不可读）、PERSONA_TOO_LARGE、PERSONA_CONTENT_EMPTY；非法UTF-8当前为PERSONA_CONTENT_EMPTY，附`data.code2='PERSONA_INVALID_UTF8'`；缺追问附`reason='SPEECH_FOLLOWUP_MISSING'`。这些人格码当前不在数字映射表，RPC数字回落-32603，领域码仍在data.code。

### 设计选择与不变量

| 选择 | 理由 |
|---|---|
| 四文件语义分离 | 身份、行为、风格、初始关系可各自维护；设计理由见架构§4.2–4.4 |
| 表示层规范化 | 同一文本的换行/BOM差异不改变逻辑内容 |
| 六项带名称/长度的分帧哈希 | 明确输入边界，系统模板与排序实验也进入指纹 |
| 空关系仍参与 | 空内容与缺文件是不同状态 |
| 追问格式检查 | 样本必须提供可追问的输出形式；不承诺模型行为已验证 |

已实现不变量：六项全部进入哈希，空关系不跳过；人格加载只读；规范化不改内容级空白；缺任一文件失败；前3份不能仅空白，speechStyle须满足格式谓词。效果实验和深度运行冻结不能由哈希/格式检查推断成立。

## 依赖关系

| 方向 | 模块 | 关联 |
|---|---|---|
| 使用 | kernel/errors、Node fs/path/crypto | 错误、文件、哈希；不导入装配Kernel |
| 被使用 | [entity](entity-runtime.md) | 创建写入、启动加载、指纹变化更新configVersion |
| 被使用 | [scheduler](scheduler.md) | 系统模板、规范化与PersonaContent类型 |
| 被使用 | [kernel](kernel.md) | 内容版本、组装顺序持久配置 |
| 被使用（控制协作） | [control](control-api.md) | persona.inspect；从runtime读取，非另建缓存 |

## 目前状态

四文件、严格UTF-8、大小/追问检查、内容派生版本已实现。没有运行期编辑、结构化关系模型、模板市场或人格自我演化；P1–P4及跨真实模型身份/风格实验属第2步，未由本模块单测核准。

验证：`v5-fingerprint.mjs`（36，六输入/分帧/规范化）、`v6-relationships.mjs`（49，空/缺失/恢复）、`ownership-isolation.mjs`（60，运行路径只读与上下文预算）。架构依据：[`arch-final.md`](../arch-final.md) §4。
