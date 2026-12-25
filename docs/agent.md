# 本机 Agent 调用说明

本项目提供本机 CLI 和 JSON 接口。以下命令适用于能在源码项目目录中执行命令的 Agent。

## 文档同步规则

负责开发的 Agent 在修改代码、配置或运行流程时主动执行以下步骤，无需等待用户另行要求更新文档。仅调用工具查询帖子时跳过本节。

1. 开始前阅读本次改动涉及的文档，确认当前实现、既有约定和待实现方案。用户明确限定修改范围时遵守该范围。
2. 实现后根据下表逐项判断影响。同一次任务中直接修改受影响的章节、示例和图示。纯格式修改、等价重构或补充测试若没有改变文档描述的事实，可跳过修改。
3. 交付前对照代码、测试和最终差异检查文档。简要报告更新了哪些文档、验证了什么，以及尚未验证的事项。发现与本次任务无关的历史偏差时单独指出。

### 按改动选择文档

| 变化 | 同步位置 | 核对内容 |
| --- | --- | --- |
| 用户可见功能、操作、默认值或限制 | [README](../README.md) | 操作步骤、页面文案、适用范围、费用和限制 |
| 模块职责、依赖、数据流、并发、持久化或故障恢复 | [架构设计](ARCHITECTURE.md) | 组件关系、文件职责、Mermaid 图、任务状态和资源共享边界 |
| 开发环境、配置、CLI、HTTP、扩展协议或测试 | [开发者文档](DEVELOPMENT.md) | 命令、参数、响应字段、错误处理和验证步骤 |
| Agent 调用方式或结果语义 | 本文的调用说明 | 调用示例、分页、状态判断、重试和覆盖限制 |
| 检索、别称、问答审核或摘要归并 | [模糊搜索设计](FUZZY-SEARCH-DESIGN.md)、[摘要与问答设计](SUMMARY-DESIGN.md) | 按实际影响更新匹配规则、证据范围、模型调用和引用 |
| Windows 发布、安装或启动 | [Windows 说明](windows.md)、[开发者文档](DEVELOPMENT.md) | 构建命令、产物、启动方式和排障步骤 |

### 同步验收

- 以实际执行路径、参数校验和测试为依据。区分默认值与上限、单任务与全局限制、已实现行为与设计目标。未落地方案单列为“规划中”，不能写进当前架构图或操作步骤。
- 同一事实在多处出现时，保留一处详细定义，其他位置简述并链接。接口变更要同时核对调用方和示例。修改状态流转时一并检查暂停、取消、恢复及失败路径。
- 检查改动中的相对链接、章节锚点和图示，确保仓库内链接指向随仓库交付的文件。示例使用虚构数据，不写入凭据、真实帖子或本机私有路径。
- 用 `git status --short` 核对新增文件，用 `git diff HEAD` 检查已跟踪文件的暂存和未暂存改动。只同步本次任务涉及的内容，保留用户已有改动。执行适用的测试或示例验证，未执行的检查明确说明。

## 可交给 Agent 的指令

```text
使用 CC98 本地搜索工具，工作目录为本项目根目录。
前置条件：用户已双击启动文件或运行 npm run open，并在 Chrome 中打开已登录的 CC98。
首次使用需加载本项目的 Chrome 扩展；扩展会自动连接，无需手填配对码。

执行 npm run --silent cli -- doctor，确认 connected 为 true，collecting 为 false。
busy 为 true 时先查已有任务，避免重复提交。搜索已满会排队，记录返回的任务 ID，按 ID 轮询。不要自动暂停其他任务。
默认就业范围为求职广场 235、实习兼职 459，并发 20。
执行 npm run --silent cli -- search "用户关键词" --preset employment --concurrency 20。
从 JSON 读取任务 id，定期用 status 查询，再用 results 分页取结果。
默认关键词区分不同任务，不复用旧任务结果。

出现 paused 时检查 message、desiredRunning 和连接状态，尊重用户手动暂停的决定。
同一账号从官网切换到浙大 WebVPN 后可以继续。自动恢复保留原轮次，手动 resume 创建新轮次。
出现 partial 时同时报告 failures 和 issues，不能把失败项视为无匹配。
finished_unverified 只表示已处理已发现的主题，不能声称找齐范围内全部匹配。
需要完整结果时执行 export；results 单页结果不能冒充完整结果。
向用户报告关键词、实际版面范围、命中主题、原帖链接和覆盖限制。
```

用户关键词应作为独立进程参数传入，不要拼接到未经转义的 shell 命令中。

当前使用 [B+ 共享读取](ARCHITECTURE.md#多任务搜索架构规划)，每个服务最多同时执行 5 个搜索。`--concurrency` 控制单任务的论坛读取并发，`--preset employment` 只指定版面。`doctor.schedule.queue` 按先后列出排队 ID，`queued` 表示已受理，等空位后自动开始。全文采集与搜索互斥。

多词需求可先调用 `suggest "词列表"` 取得查询 JSON，检查组内和组间的 AND/OR 及别名，再保存为文件并执行 `search --query-file query.json --preset employment`。建议完全在本地运行；未知词不会丢弃，词典只扩展等价叫法。用户给出的组合关系优先于词典默认建议。

交集以整帖为范围，词可以分布在标题或不同楼层。任务创建后条件固定，更改条件应新建任务。OR 会提前停止读取，不能据已有结果推算任意新交集。

## 调用示例

```bash
npm run --silent cli -- search "字节" --boards 235,459 --concurrency 20
npm run --silent cli -- status JOB_ID
npm run --silent cli -- results JOB_ID --from 0 --limit 100
npm run --silent cli -- export JOB_ID
```

搜索立即返回任务对象。状态查询包含 `counts` 和 `failures`。结果接口返回：

```json
{
  "job": {
    "id": "任务ID",
    "status": "finished_unverified",
    "boards": [{"id": 235, "name": "求职广场"}],
    "coverage": {
      "directoryVerified": false,
      "snapshotConsistent": false,
      "note": "目录完整性未验证"
    }
  },
  "results": [
    {
      "topicId": 123,
      "boardId": 235,
      "boardName": "求职广场",
      "title": "示例主题",
      "kind": "post",
      "floor": 100,
      "postId": 456,
      "snippet": "包含关键词的片段",
      "url": "https://www.cc98.org/topic/123/10#0"
    }
  ],
  "total": 1,
  "from": 0
}
```

以上是字段示例，不是真实搜索结果。停止条件应结合 `job.status`，不要根据当前结果数量判断任务是否结束。

## 本地 HTTP API

CLI 从 `.cc98/server.json` 读取服务地址和本地连接凭据。调用 HTTP 时使用 `Authorization: Bearer <本地凭据>`，不要把凭据写进 Agent 回复或日志。页面和扩展的自动绑定不改变 CLI 调用方式。

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/api/doctor` | 连接与运行状态 |
| GET | `/api/boards` | 论坛版面目录 |
| POST | `/api/query/suggest` | 本地词典建议，返回 query、description、unknownTerms |
| POST | `/api/jobs` | 创建任务 |
| GET | `/api/jobs` | 任务列表 |
| GET | `/api/jobs/{id}` | 当前任务与问题项 |
| GET | `/api/jobs/{id}/results?from=0&limit=100` | 分页命中结果 |
| GET | `/api/jobs/{id}/export` | 当前轮全部命中及候选片段，不含采集全文 |
| POST | `/api/jobs/{id}/pause` | 暂停 |
| POST | `/api/jobs/{id}/cancel` | 取消 |
| POST | `/api/jobs/{id}/resume` | 同账号从目录游标恢复，可指定主题 |
| GET | `/api/jobs/{id}/history` | 轮次状态 |
| GET / POST | `/api/jobs/{id}/answer` | 查询就业回答或控制当前轮审核 |
| GET / POST | `/api/jobs/{id}/summarize` | 查询或控制普通搜索全量摘要 |
| POST | `/api/jobs/{id}/archive` | 创建或查找本轮采集任务 |
| GET | `/api/archives/{archiveId}` | 查询采集状态 |
| POST | `/api/archives/{archiveId}/{action}` | 暂停、取消、继续或重试失败项 |
| GET | `/api/archives/{archiveId}/export?format=jsonl` | 每行一个楼层，按主题导出时改用 `json` |

创建任务的请求体：

```json
{
  "keyword": "字节",
  "boardIds": [235, 459],
  "concurrency": 20,
  "requestsPerSecond": 10,
  "caseSensitive": false
}
```

普通恢复、取消和暂停使用空 JSON 对象 `{}`。普通恢复保留已有结论，只重试未完成项，并从保存的目录游标继续。仅重试指定主题时使用：

```json
{
  "topicIds": [5557650]
}
```

搜索期间允许刷新版面目录，建议优先请求 `/api/boards?cached=1`。全文采集期间只能使用已有缓存。

组合查询用 `query` 替代 `keyword`，完整格式见[普通搜索与结果分页](DEVELOPMENT.md#普通搜索与结果分页)。响应中的 `options.query` 保存固定条件，`options.keyword` 是可读说明。`evidence` 中的 `groupIndex` 和 `termIndex` 从 0 开始。报告时区分各楼层证据，不能把 OR 短路结果描述成全帖所有词的命中清单。

### 按任务类型选择操作

- **就业问答**。使用[问答创建示例](DEVELOPMENT.md#就业问答)，先检查 `summaryEnabled`。AI 调用会把选定材料发给 DeepSeek，可能计费。暂停搜索后可向 `/api/jobs/{id}/answer` 提交当前 `run`。暂停审核使用 `action: pause`，继续审核使用 `resume`，提前回答使用 `finish`。查询回答数组时按轮次定位，区分检索命中数、审核通过数和回答引用数。
- **普通搜索摘要**。使用 `/summarize`，按轮次查询状态。看到 `needsRetry` 时提醒用户上次请求可能已经计费。完成后读取 `result=1`，报告实际纳入主题数和读取失败数。
- **全文采集**。先读取搜索任务的 `id` 和当前 `run`，向该任务的 `/archive` 提交轮次。将返回的 `id` 作为 `archiveId` 查询和导出。若采集未完成，应说明导出只覆盖已保存楼层。详见[摘要和采集接口](DEVELOPMENT.md#普通搜索摘要和全文采集)。
- **分页与候选**。分别用 `from` 和 `candidateFrom` 翻页，核对 `total` 与 `candidateTotal`。社区别称候选和问答补充候选都应单列，不计入高相关或已确认结果。
