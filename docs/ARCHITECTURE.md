# CC98 帖子搜索架构

[返回用户说明](../README.md) · [开发者文档](DEVELOPMENT.md) · [本机 Agent 调用说明](agent.md)

**当前版本采用 [B+ 独立扫描与共享请求](#b-独立扫描与共享请求)。** 同一服务可同时运行 5 个搜索，超过容量后按入队顺序启动。B 描述基础调度，C 为后续备选。

## 设计目标

系统需要在不收集账号密码、不把论坛令牌交给本地服务的前提下，扫描指定版面的主题标题和全部可读回复。长时间任务必须保存进度，并能处理令牌续期、扩展断线和服务重启。

核心设计选择：

- Chrome 扩展复用用户已经登录的 CC98 标签页。
- 本地 Node.js 服务负责扫描、匹配、状态管理和结果查询。
- SQLite 持久化任务、轮次、目录游标和主题结论。
- 每轮扫描、摘要回读和全文采集各自建池，统一经过 `SharedForum` 限流。模型请求由 `ModelSlots` 单独调度。
- 搜索结果明确区分“处理完成”和“目录完整性已验证”。

## 总体架构

```mermaid
flowchart LR
    User[用户] --> Web[本地搜索页]
    Agent[本机 Agent] --> CLI[JSON CLI]
    Operator[长跑测试] --> Soak[Soak Runner]

    subgraph Local[本机 Node.js 服务]
        HTTP[HTTP API]
        Scanner[Scanner]
        Pool[搜索请求池]
        Answer[就业问答与证据审核]
        Summary[全量摘要]
        Archive[全文采集]
        SummaryPool[摘要回读池]
        ArchivePool[采集请求池]
        Store[(SQLite)]
        Bridge[WebSocket Bridge]
    end

    subgraph Browser[Chrome]
        Extension[MV3 扩展]
        Tab[已登录的 CC98 标签页]
    end

    Web -->|HTTP + 本地凭据| HTTP
    CLI -->|HTTP + 本地凭据| HTTP
    Soak -->|HTTP + 本地凭据| HTTP
    HTTP --> Scanner
    HTTP --> Answer
    HTTP --> Summary
    HTTP --> Archive
    Scanner -->|问答规划与自动回答| Answer
    Answer --> Store
    Summary --> Store
    Archive --> Store
    Summary --> SummaryPool --> SharedForum[共享读取与全局限流]
    Archive --> ArchivePool --> SharedForum
    Answer --> Slots[ModelSlots] --> AI[DeepSeek]
    Summary --> Slots
    Scanner -.->|可选公开别称查询| Public[Brave Search]
    HTTP --> Store
    Scanner --> Store
    Scanner --> Pool
    Pool --> SharedForum --> Bridge
    Bridge <-->|受限资源消息| Extension
    Extension -->|executeScript| Tab
    Tab -->|HTTPS 只读请求| CC98[CC98 API / WebVPN]
```

三个本地运行边界如下。图中的请求池表示不同实例。启动时的版面读取也会临时建池。

| 边界 | 主要职责 | 不负责 |
| --- | --- | --- |
| 本地页面、CLI、Soak Runner | 接收操作、查询状态、展示或导出结果 | 不直接访问论坛 |
| Node.js 服务 | 调度扫描、控制请求、匹配正文、持久化任务 | 不持有论坛访问令牌 |
| Chrome 扩展与 CC98 标签页 | 复用登录态、执行白名单只读请求、处理令牌续期 | 不保存扫描结果 |

### 当前任务边界

| 流程 | 调度与数据来源 | 停止与恢复 |
| --- | --- | --- |
| 普通搜索、AI 问就业 | `Scanner` 按任务 ID 管理运行和排队，同一任务不能重复运行 | 运行或排队时均可暂停和取消。手动恢复开启新轮次，自动恢复沿用原轮次 |
| 就业问答 | 先生成计划，再用站内主题检索和目录补扫找帖。回答阶段读取本轮保存的片段，按任务和轮次管理 | 暂停审核后复用已完成判断。生成回答期间不能续搜同一任务 |
| 普通搜索全量摘要 | `SummaryRunner` 同时执行一份报告，按命中主题回读论坛，再分批提取和归并 | 可单独暂停，已完成步骤保存在 SQLite |
| 全文采集 | `ArchiveRunner` 同时执行一次采集，与搜索互斥。为命中主题回读全文，独立导出 JSON 或 JSONL | 按采集 ID 恢复或重试，后续轮次可复用基线一致的已完成主题 |

## 多任务搜索架构规划

以下三个方案都以**同一服务、同一已核实论坛账号下的多个独立搜索**为目标。示例中 A 搜苹果面试，B 搜字节薪资。两者可能读取同一页，但必须各自决定是否命中、何时结束、如何保存证据。普通搜索可以在同帖不同楼层累计条件，问答不能把无关楼层拼接为一条证据。

| 维度 | B 独立扫描 | B+ 共享请求 | C 统一扫描 |
| --- | --- | --- | --- |
| 谁决定读下一页 | 各任务 | 各任务 | 统一调度器汇总各任务需求 |
| 谁拥有目录游标 | 各任务 | 各任务 | 共享扫描计划记录物理进度，各任务记录自身覆盖 |
| 同页同时读取 | 各发一次 | 合并符合条件的在途请求 | 计划内读取一次，分发给多个匹配器 |
| 后加入的任务 | 从自身起点扫描 | 从自身起点扫描，只复用尚未结束的读取 | 订阅未读范围，补扫或回放已读范围 |
| 主要新增成本 | 公平调度与多任务恢复 | 请求等价性、取消隔离、数据新鲜度 | 动态订阅、进度拆分、版本及覆盖核对 |

### B 独立扫描与共享限流

```mermaid
flowchart TD
    Manager[任务管理器与等待队列] --> A[扫描任务 A]
    Manager --> B[扫描任务 B]
    A -->|各自提交读取| Scheduler[公平调度与全局限流]
    B -->|各自提交读取| Scheduler
    Scheduler --> Bridge[扩展桥接与论坛读取]
    A --> RA[匹配器 A 与独立结果]
    B --> RB[匹配器 B 与独立结果]
    RA --> DB[(SQLite)]
    RB --> DB
```

`Scanner.active` 保存各任务的取消控制器和完成通知，`waiting` 保存有序队列，`recovery` 按任务合并连接恢复等待。每个任务独立保存查询快照、目录游标、主题队列和版本核对器。

服务允许 5 个活跃搜索，等待连接或登录的搜索也占用位置。每个请求池先限制自身并发和提交频率。全局调度器按池轮转，最多同时读取 20 个论坛资源，默认每秒启动 10 次。版面预读、重试、摘要回读和采集都消耗这个预算。收到 429 后所有池共同冷却。模型调用最多同时 6 个。

### B+ 独立扫描与共享请求

```mermaid
flowchart TD
    A[任务 A 的独立扫描器] --> P[共享论坛读取层]
    B[任务 B 的独立扫描器] --> P
    P --> Key{可复用同一读取吗}
    Key -->|已有在途请求| Join[登记订阅者]
    Reply[向有效订阅者返回数据副本]
    Key -->|需要新请求| Queue[全局调度器]
    Queue --> Read[经扩展读取一次]
    Read --> Reply
    Join -.->|等待同一响应| Reply
    Reply --> MA[任务 A 匹配和保存]
    Reply --> MB[任务 B 匹配和保存]
```

`src/shared-forum.ts` 在请求进入调度队列时登记资源，允许后来的任务加入等待中或已发出的同一读取。请求完成后立即移除映射，错峰读取会重新访问论坛。当前没有跨请求正文缓存。

- **请求等价性**。键包含账号、论坛身份、会话代次、资源种类和完整参数，包括版面或主题 ID、检索词、偏移、页大小等。切换账号、权限或连接时隔离旧响应。每个订阅者独立处理数据，避免共享可变主题对象。
- **核对新鲜度**。核对目录、正文后的详情确认、变化重读、重试和全文采集使用 `fresh`，每次单独发出请求，仍遵守全局预算。
- **独立取消**。每个调用方单独订阅，暂停 A 只移除 A。最后一个订阅者退出才取消底层请求。成功、失败和取消都要释放映射，重试统一计入预算。
- **计数**。任务的 `requests` 按本任务请求池的逻辑尝试计数。服务的 `schedule.forum.requests` 统计实际提交给扩展的读取，`joined` 统计加入既有请求的次数，`cooldownMs` 为剩余冷却时间。服务重启后全局计数清零。

### C 统一扫描与多任务分发（规划中）

```mermaid
flowchart TD
    A[任务 A 的版面和查询条件] --> Plan[构建共享扫描计划]
    B[任务 B 的版面和查询条件] --> Plan
    Plan --> Queue[共享目录和主题分页队列]
    Queue --> Fetch[全局限流与论坛读取]
    Fetch --> Page[按主题版本分发楼层页]
    Page --> MA[匹配器 A]
    Page --> MB[匹配器 B]
    MA --> State[各任务的结论与覆盖记录]
    MB --> State
    State --> More{仍有任务需要下一页吗}
    More -->|需要| Queue
    More -->|无需继续| Check[核对主题版本并提交各任务结论]
```

统一扫描器按账号、范围和版本组织共享读取计划，仅分发给符合版面和时间条件的任务。不同站内检索词仍分别发现候选，重合的主题可以共享正文读取。一个任务命中只结束它自己的匹配。若 A 在第 3 楼命中，B 仍需第 50 楼，就继续读取 B 所需的页。版本变化时撤回受影响的暂存证据，按新基线重读。

共享游标不能代替任务自己的覆盖记录。若 B 在 A 已读 5000 个主题后加入，B 必须补查此前属于自己范围的主题，或从有足够楼层、版本和权限依据的数据回放。仅有 A 的命中片段无法证明 B 已扫描该主题。暂停和重启后按各任务未覆盖范围恢复，不能直接跳到共享游标。

### 演进顺序与验收

当前已实现 B+ 的在途合并，网页展示服务容量、队列位置和各任务状态。以下场景可用于回归验收。

| 验收场景 | 应观察到的结果 |
| --- | --- |
| 相同固定数据先串行，再并行运行普通和问答搜索 | 对比各任务的命中、候选、楼层证据和错误。问答使用固定计划和模拟模型 |
| 两任务同时读取相同页，其中一个暂停 | B+ 只发一个符合复用条件的请求，另一任务仍得到结果，暂停任务不再写入新结论 |
| 核对与目录发现重叠、切换账号或主题变化 | 旧响应不满足新核对，跨账号不复用，版本冲突触发重读 |
| 多任务触发 429、排队、断线或重启 | 全局请求不超预算，排队任务不饿死，手动停止的任务不自动重启 |
| 任务错峰启动、版面部分重叠 | 分别记录实际请求数、重复读取比例、首条结果时间和完成时间。C 还需证明后加入任务没有遗漏已扫范围 |

只有在代表性负载中确认 B+ 仍频繁重复发现和读取相同内容，且缓存无法满足要求时，再评估 C。C 可以复用 B+ 的限流、会话隔离与读取层，主要重构目录所有权、分页终止判断和覆盖记录。全文索引可单独评估。

## 文件树与职责

```text
.
|-- README.md                    # 面向用户的安装和使用说明
|-- AGENTS.md                    # 仓库协作、文档同步和提交规则
|-- package.json                 # 项目信息、依赖和 npm 命令
|-- package-lock.json            # 锁定 Node.js 依赖版本
|-- tsconfig.json                # TypeScript 编译与类型检查配置
|-- .gitignore                   # 排除本地数据、依赖和内部文档
|-- start-cc98-search.sh         # macOS 和 Linux 启动入口
|-- start-cc98-search.cmd        # Windows 启动入口
|-- stop-cc98-search.sh          # macOS 和 Linux 停止入口
|-- stop-cc98-search.cmd         # Windows 停止入口
|
|-- docs/
|   |-- ARCHITECTURE.md          # 系统结构、运行流程和设计边界
|   |-- DEVELOPMENT.md           # 开发环境、命令、API 和验证方法
|   |-- SUMMARY-DESIGN.md        # 全量摘要与就业问答审核
|   |-- FUZZY-SEARCH-DESIGN.md   # 别称匹配和后续容错设计
|   |-- windows.md               # Windows 免安装版
|   `-- agent.md                 # 本机 Agent 的调用说明
|
|-- scripts/
|   |-- build-release.mjs        # Windows 发布包构建
|   |-- verify-release.mjs       # 发布包验证
|   |-- launch.mjs               # 安装依赖、启动或复用服务并打开页面
|   `-- stop.mjs                 # 校验服务身份并停止后台进程
|
|-- src/
|   |-- cli.ts                   # JSON CLI 与前台服务入口
|   |-- server.ts                # HTTP API、静态资源、鉴权和组件装配
|   |-- scanner.ts               # 目录发现、主题扫描和任务恢复
|   |-- community-aliases.ts     # 社区别称候选与本地证据
|   |-- employment.ts            # 站内主题检索、分组匹配与候选分级
|   |-- research-constraints.ts  # 时间、届次、分类和语义约束
|   |-- evidence-reviewer.ts     # 分类选材、审核策略与判断缓存
|   |-- employment-answers.ts    # 问答轮次、审核控制与引用归并
|   |-- summarizer.ts            # 模型请求、解析与摘要材料回读
|   |-- summary-runner.ts        # 普通搜索的全量报告与步骤恢复
|   |-- archive-runner.ts        # 全文采集与任务控制
|   |-- archive-store.ts         # 采集快照、分页进度与跨轮复用
|   |-- archive-export.ts        # 全文 JSON 和 JSONL 流式导出
|   |-- topic-verifier.ts        # 短帖批量目录核对和逐帖回退
|   |-- pool.ts                  # 并发限制、请求频率、重试和退避
|   |-- shared-forum.ts          # 全局轮转、限流、合并读取和独立取消
|   |-- site.ts                  # CC98 资源读取语义与响应校验
|   |-- matcher.ts               # UBB、Markdown 和纯文本匹配
|   |-- query.ts                 # 分组条件校验、规范化和可读表达式
|   |-- dictionary.ts            # 公司、地点与技能词典及分组建议
|   |-- store.ts                 # SQLite 任务、轮次、游标和结果
|   |-- bridge.ts                # 扩展 WebSocket、心跳和连接诊断
|   |-- types.ts                 # 跨模块数据类型与输入校验
|   |-- soak.ts                  # 长跑参数、采样、分类和诊断产物
|   `-- soak-cli.ts              # Soak Runner 命令行入口
|
|-- extension/
|   |-- manifest.json            # Chrome MV3 权限、入口和版本
|   |-- background.js            # 自动连接、账号确认和令牌恢复
|   |-- protocol.js              # 白名单资源到论坛 API 的转换
|   |-- local.js                 # 本地页面识别与 bootstrap 校验
|   |-- popup.html               # 扩展弹窗结构
|   `-- popup.js                 # 扩展状态展示和用户操作
|
|-- web/
|   |-- index.html               # 本地搜索页面结构
|   |-- style.css                # 页面样式与响应式布局
|   |-- query-editor.js          # 分面、别名、布尔关系编辑与条件预览
|   |-- employment.js            # 模型设置、审核进度与回答展示
|   |-- archive.js               # 全文采集与导出控制
|   `-- app.js                   # 搜索交互、状态轮询和结果导出
|
`-- test/
    |-- fixture.ts               # 固定论坛数据与模拟传输
    |-- community-aliases.test.ts # 社区别称证据和检索
    |-- employment.test.ts       # 就业问答和证据审核
    |-- summary-runner.test.ts   # 全量摘要与报告恢复
    |-- archive.test.ts          # 采集、复用与导出
    |-- shared-forum.test.ts     # 合并、限流、取消、排队和重启恢复
    |-- scanner.test.ts          # 扫描、分页、恢复和限频测试
    |-- query.test.ts            # 条件校验、词典建议和布尔真值表
    |-- faceted.test.ts          # 多词证据、HTTP/CLI 和带延迟的扫描对照
    |-- short-topic.test.ts      # 短帖详情核对、变化回退和边界测试
    |-- batch-topic.test.ts      # 批量请求数、核对时序和中断恢复测试
    |-- extension.test.ts        # 页面协议与登录状态测试
    |-- auto-connect.test.ts     # 扩展自动绑定和令牌恢复测试
    |-- integration.test.ts      # WebSocket、HTTP、CLI 和持久化集成测试
    |-- launcher.test.ts         # 后台启动和跨平台命令测试
    `-- soak.test.ts             # 长跑参数、分类和生命周期测试
```

以下目录只在本机运行或开发时产生，不属于公开源码：

| 路径 | 内容 |
| --- | --- |
| `.cc98/` | SQLite、服务发现文件、日志和 soak 诊断产物 |
| `.internal/` | 设计草稿、实现计划、推进记录和调查材料 |
| `node_modules/` | 安装后的依赖 |
| `test-artifacts/` | 自动化测试临时文件 |

`server.ts` 装配扫描器、存储、模型服务和采集器。`Scanner` 通过 `Transport` 访问论坛，通过 `Store` 管理轮次，使用注入的问答入口规划和生成回答。测试可用 Fixture 替换浏览器传输。

## 启动与连接

启动脚本会启动或复用本地服务，再打开搜索页。扩展从本地页面的隔离世界读取连接信息，检查 CC98 标签页、登录态和 API 地址，通过 `/me` 确认账号，最后向 Bridge 发送 `hello` 建立连接。

网页和扩展弹窗的「新开搜索」都在新标签页打开 `/#new`，片段标识只在浏览器内使用。页面保留全局调度信息，轮询时不自动选中历史任务。选中或创建任务后，地址切换到该任务的 `?job=…`。自动重连不会创建标签页。

首次绑定需要本地搜索页。绑定信息保存后，扩展可以直接重连本地服务。论坛访问令牌只存在于浏览器会话和页面执行上下文，本地服务只接收账号 ID、论坛站点和请求结果。

## 搜索主链路

下图描述当前普通搜索。就业问答共用目录发现和任务生命周期，匹配和取材另走问答分支。

```mermaid
sequenceDiagram
    actor User as 用户
    participant Client as 页面 / CLI
    participant Server as HTTP API
    participant Scanner
    participant Verifier as TopicVerifier
    participant Store as SQLite
    participant Pool as RequestPool
    participant Shared as SharedForum
    participant Bridge
    participant Extension as Chrome 扩展
    participant CC98

    User->>Client: 输入关键词和版面
    Client->>Server: POST /api/jobs
    Server->>Scanner: start(options)
    Scanner->>Pool: 准备阶段读取版面目录
    Pool->>Shared: 提交版面读取
    Shared->>Bridge: 核对会话后按全局预算转发
    Bridge->>Extension: read(resource)
    Extension->>CC98: 只读 API 请求
    CC98-->>Extension: JSON 响应
    Extension-->>Bridge: reply
    Scanner->>Store: 创建任务和目录游标
    opt 运行位置已满
        Scanner->>Store: 保存 queued 和入队顺序
        Scanner->>Scanner: 有空位后按顺序启动
    end

    par 目录发现
        Scanner->>Pool: 读取普通主题与置顶主题
        Pool->>Shared: 按池限制提交频率
        Shared->>Bridge: 仅发送未合并的请求
        Scanner->>Store: 去重并写入 pending
    and 主题处理
        Scanner->>Store: claim pending
        Scanner->>Pool: 读取所需详情和楼层
        Pool->>Shared: 可合并同一会话的相同读取
        Scanner->>Scanner: 提取可见文本并匹配
        opt 可批量核对的短帖
            Scanner->>Verifier: 暂存基线与结论，保持 working
            Verifier->>Pool: 正文结束后按来源页读取新目录
            Pool->>Shared: 强制新读取，仍受全局限流
            Verifier->>Scanner: 确认结论，或逐帖读取详情并按需重扫
        end
        Scanner->>Store: 保存命中、候选、未命中、范围外或错误状态
    end

    loop 页面轮询
        Client->>Server: GET job / results
        Server->>Store: 读取状态与结果
        Server-->>Client: 进度、问题项和命中
    end
```

目录发现和主题处理共享同一个请求池。目录可以继续加入候选主题，工作协程同时消费 `pending` 队列。满足完整搜索条件后停止读取后续楼层；使用目录基线的短帖还需经过批量或详情核对再保存。未满足条件时读取到预期楼层范围或实际空页，并复查元数据。

查询支持组间和组内两层 AND/OR，逻辑词内部的别名按 OR 匹配。词典生成可编辑的建议，未知词原样保留。每轮扫描只编译一次查询，各主题独立累计证据，每段可见文本只解析一次。交集按整帖判断，多条件正文命中在提交前核对基线，变化重扫时清空旧证据。建议接口只查本地词典，不调用论坛或大模型。

### 就业问答与后续处理

```mermaid
flowchart LR
    Question[问题和模型设置] --> Plan[生成检索计划与约束]
    Plan --> Native[站内主题检索]
    Plan --> Directory[版面目录补扫]
    Native --> Topic[主题去重与优先读取]
    Directory --> Topic
    Topic --> Filter[日期过滤与楼层片段匹配]
    Filter --> Main[高相关结果]
    Filter --> Extra[补充候选]
    Main --> Review[按策略分批审核]
    Extra -->|按策略补充| Review
    Review -->|通过| Merge[分批汇总并映射原始引用]
    Review -->|无有效证据| Gap[提示材料不足]
    Main -->|用户另行发起| Archive[全文采集]
```

站内短查询只决定优先读取哪些主题。标题可为单个楼层提供语境，主体和事项关联不跨无关楼层。高相关结果仍需审核才可引用。普通搜索另走全量摘要流程。两种取材范围及停止条件见[摘要与问答设计](SUMMARY-DESIGN.md)。

## 目录与匹配

目录扫描按版面执行两遍，并合并置顶主题：

1. 读取版面详情，取得当前主题数上界。
2. 按偏移读取目录，相邻页保留两个主题的重叠。
3. 遇到非空短页时读取下一偏移，确认真实尾部。
4. 按主题 ID 去重并持续写入 SQLite。
5. 第二遍重新检查目录，降低扫描期间内容移动造成的遗漏。

普通搜索通常先读取详情，以实际 `boardId` 判断是否仍在搜索范围。标题未命中时，再分页读取主楼和回复。UBB 与 Markdown 会转换为可见文本。媒体地址、附件内容和已删除楼层不参与匹配。下述短帖批量核对只适用于普通搜索。

目录字段齐全且有效、版面在范围内、标题未命中且最多 10 楼的短帖，可以省去首次详情请求。普通目录发现时记录来源版面、偏移和页大小，正文读完后交给 `TopicVerifier` 按来源页分组。一次新目录请求可核对同组多个主题；只有标题、版面、回复数和最后回复时间均与基线一致时，才保存结论。候选消失、字段变化或目录响应异常时，逐帖读取详情，必要时重扫正文。单条分组、置顶和缺少来源的旧记录沿用详情核对。

待核对集合达到 40 条时暂停领取并启动核对，允许已经在读正文的协程收尾。有空位后立即恢复领取，同组的详情回退并发执行，所有实际请求仍受共享请求池限制。即使并发为 1，也能在正文读完后继续领取主题、积累一批。每次核对只处理请求发起前已读完正文的候选，不复用发现阶段的目录响应；期间新完成的正文进入下一批。目录与正文扫描结束后排空剩余批次，主动停止也会等待后台核对退出。

固定数据回归中，同页 20 个稳定短帖使用 20 次正文请求和 1 次目录核对，原有两次目录发现另计。分页、异常回退会增加请求，真实论坛吞吐收益仍待验证。

CC98 目录使用偏移分页，没有稳定快照。即使两遍扫描都结束，也不能证明扫描期间没有主题移动，因此正常结束状态是 `finished_unverified`。

## 自恢复链路

```mermaid
sequenceDiagram
    participant Scanner
    participant Bridge
    participant Extension as Chrome 扩展
    participant Tab as CC98 标签页

    Scanner->>Bridge: 读取资源
    Bridge->>Extension: read
    Extension->>Tab: 发起论坛请求

    alt 返回 401
        Extension->>Extension: 合并并发恢复请求
        Extension->>Tab: 刷新绑定标签页一次
        Tab-->>Extension: 捕获新 Bearer 令牌
        Extension->>Tab: /me 核对账号
        Extension->>Tab: 重试原请求一次
        Extension-->>Bridge: 返回结果
    else 扩展连接中断
        Bridge-->>Scanner: DISCONNECTED
        Scanner->>Scanner: 进入 waiting_connection
        Scanner->>Scanner: 保留 desiredRunning
        Extension->>Bridge: 同账号重新连接
        Bridge-->>Scanner: 会话恢复事件
        Scanner->>Scanner: 继续当前轮次和原请求
    else 登录未恢复
        Bridge-->>Scanner: AUTH_REQUIRED
        Scanner->>Scanner: 进入 waiting_login
        Extension->>Bridge: 登录恢复后重新连接
        Scanner->>Scanner: 同账号继续当前轮次
    end
```

自动恢复要求同一账号。`sameForumAccount` 接受原入口或已识别为同一 CC98 的官网与浙大 WebVPN 映射路径。其他 WebVPN 目标不因域名相同而等价。历史主题链接可按当前入口展示，原始任务和归档站点保留。切换账号、手动暂停或取消会清除 `desiredRunning`。

服务重启时，SQLite 把运行和排队任务标记为 `paused`，保留 `desiredRunning`、排队时间 `queuedAt` 和指定主题范围 `selectedTopics`。同账号重连后先恢复原活动任务，再按排队顺序补位。遗留的 `working` 主题回到 `pending`，继续原轮次。

## 任务状态

容量已满时任务进入 `queued`，有空位后进入 `running`。任务从 `running` 进入 `waiting_connection` 或 `waiting_login` 后，同账号恢复会回到当前轮次。手动暂停、取消或账号变化会结束自动续跑意图。用户从 `paused` 或 `cancelled` 手动恢复时会创建新轮次，旧轮次继续保留。正常结束使用 `finished_unverified`，仍有读取问题时使用 `partial`。

## Soak 长跑

```mermaid
flowchart TD
    Start[启动 soak] --> Preflight[检查服务、扩展和任务占用]
    Preflight --> Reporter[创建脱敏运行目录]
    Reporter --> Mode{运行模式}
    Mode -->|新任务| Create[创建并拥有搜索任务]
    Mode -->|attach| Attach[附加已有任务]
    Create --> Poll[轮询 doctor 与任务状态]
    Attach --> Poll
    Poll --> Classify{分类结果}
    Classify -->|继续运行| Poll
    Classify -->|短暂异常已恢复| Poll
    Classify -->|达到时限| Finish[写入 summary]
    Classify -->|未恢复中断| Incident[写入 incident 与修复入口]
    Classify -->|监控被终止| Stop[记录 user_stopped]
    Finish --> Ownership{是否拥有任务}
    Incident --> Ownership
    Stop --> Ownership
    Ownership -->|拥有且仍活动| Pause[暂停任务]
    Ownership -->|attach| Leave[不改变任务状态]
```

Soak Runner 只通过本地 HTTP API 工作，不直接访问 SQLite 或 CC98。它采集任务进度和脱敏连接状态，记录到 `.cc98/soak/`。

默认模式由 soak 创建任务，因此达到时限、发生未恢复中断或收到终止信号时，会暂停自己创建且仍在运行的任务。`--attach JOB_ID` 只观察已有任务，退出时不暂停该任务。

## 持久化模型

SQLite 按职责保存以下数据。

| 表 | 内容 | 作用 |
| --- | --- | --- |
| `jobs` | 每个任务的最新状态 | 页面和 CLI 查询当前状态 |
| `runs` | 每轮任务的状态快照 | 保留恢复历史 |
| `topics` | 每轮主题状态、结果和错误 | 去重、断点恢复和导出 |
| `board_lists`、`community_alias_evidence` | 版面目录与别称依据 | 按账号、站点等范围隔离 |
| `employment_answers`、`employment_reviews` | 每轮回答及任务内证据判断 | 审核续跑、引用和历史查询 |
| `summary_reports`、`summary_steps` | 普通搜索报告与批次结果 | 从已保存的步骤继续 |
| `archive_tasks`、`archive_topics`、`archive_posts` | 采集任务、主题进度和楼层正文 | 续采、跨轮复用和全文导出 |

`topics` 以任务 ID、轮次和主题 ID 作为联合主键。普通扫描只保存元数据、处理状态、错误和命中片段。分面条件放在 `options.query`，社区别称快照在 `options.communityAliases`，问答计划在 `research.plan`。主动采集的正文单独存入归档表，不充当跨任务扫描缓存。

任务创建后条件固定，恢复直接使用快照，不重新展开词典。提前停止读取的结果仅用于当前条件，不能用来推算扫描后的任意新条件；修改词或关系需新建任务。

来源页存入主题 JSON，无需新增表或列。批量核对前的主题保持 `working`，基线和暂存命中留在有界内存集合中。正常停止时未确认项退回 `pending`；进程崩溃则由既有恢复流程处理遗留 `working`，重读正文后再确认。

目录游标记录复查轮次、版面序号和下一偏移。暂停或进程退出后，已经完成的 `matched`、`no_match` 和 `out_of_scope` 不需要重新扫描。

## 安全边界

AI 问答和摘要会将问题、条件与所选论坛材料发送给 DeepSeek。配置公开别称查询后，Brave Search 接收公司相关查询。API 密钥保留在服务端。全文归档可包含原帖中的个人信息，不应公开数据目录或原始导出文件。

- 本地服务只监听 `127.0.0.1`。
- HTTP API 要求本地 Bearer 凭据，并校验 Host、Origin 和 Fetch Metadata。
- WebSocket 只接受 Chrome 扩展来源、固定路径和有效配对信息。
- 扩展只接受预定义资源类型，不能代理任意 URL。
- 论坛令牌保留在 Chrome 会话中，不写入 SQLite、服务日志或 soak 诊断包。
- 论坛请求均为读取操作，不包含发帖、编辑或删除接口。
- 论坛响应使用结构化解析，页面输出使用 `textContent`，结果链接只接受 HTTPS。

## 关键限制

- 电脑休眠、关机或 Chrome 退出时，论坛读取无法继续。
- WebVPN 登录和 CC98 登录相互独立，任一层失效都可能阻断请求。
- 权限受限、隐藏或历史异常楼层可能返回空内容，只能记录为读取问题。
- 偏移分页无法提供一致性快照，`finished_unverified` 不能解释为绝对完整。
- 基线核对无法识别不改变标题、版面、回复数和最后回复时间的旧楼层编辑。
- 自动化测试使用固定数据，真实权限、吞吐量和分页行为仍需长跑验证。
