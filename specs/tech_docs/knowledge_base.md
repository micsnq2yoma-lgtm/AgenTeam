# 知识库契约

K0 定义共享 wire、ID、引用和后续模块的边界。TypeScript 位于 `src/shared/knowledge/`，Rust 位于 `src-tauri/src/knowledge/types.rs`。两端共用 `src/shared/knowledge/__fixtures__/refs.json`。下文标注的实现阶段对应任务拆分，功能随各阶段接入。

## Owner 与进程边界

| 事实 | Owner | 写入与裁决 |
|---|---|---|
| 知识库清单、设置、来源记录、规范化 Markdown、来源元数据 | Rust `KnowledgeStore` | App 级单一写入权威。锁内读取最新状态并原子提交，提交成功后广播。字段已有人工值时，锁内拒绝 Agent 对该字段的写入。 |
| 来源内容状态 | Rust `KnowledgeStore` | `queued → converting → chunking → ready`，另有 `failed / cancelled / interrupted`。K2 原子发布内容后等待切块；K3 完成切块后提交 `ready`。 |
| 摄取队列、取消、重试 | Rust `KnowledgeIngestManager` | 作业归知识库域管理。Office、PDF、图片复用 `DocumentProcessingManager` 的转换。通过 Store 提交内容和状态。 |
| 可检索状态与派生索引 | Rust `SearchEngine` 下的 `KnowledgeIndex` | K4 提供按来源的 `pending / indexed / failed` 查询。全局一个 Tantivy 索引和一个 writer，文档以 `kb_id` 过滤，跨库 BM25 分数可比较。订阅 Store 广播增量更新；索引可重建，没有 Store 写权限。UI/CLI 将查询结果与来源内容状态组合展示。 |
| Agent 默认绑定 | `AgentConfig.knowledgeBaseIds` | `config.json` 持久化，复用 `agent-config-intent.lock`。 |
| Session 读取权限 | Session 配置快照 | 出生时固化。Rust 通过 Sidecar process generation 验证调用身份，再按快照裁决。 |
| 元数据和 wiki 写权限 | `KnowledgeStore` | 默认 `agentWriteAccess = curator-only`，仅允许该库整理 Task 当前执行的 Session 写入。用户可改为 `bound-sessions`。 |
| 整理推理 | 既有 Task 系统与 Product Session | 每个库配置 `curatorAgentId`。未配置时，模式只能是手动或关闭。配置后按库的整理设置执行，元数据和 wiki 默认每三天自动整理。 |
| Wiki 页面与索引登记 | `KnowledgeStore` | 整理 Task 通过 source 接口提交，wiki 页以来源身份进入索引。 |
| 物理整理方案、日志与恢复 | Rust `KnowledgeOrganizeManager`（P1） | Agent 可提议。审批、执行和撤销只由用户经 Tauri 命令发起。文件变更复用 `workspace_files` 的路径校验和严格 mutation helper。 |
| 在线嵌入 | Rust `KnowledgeEmbeddingService` | 使用知识库配置的供应商与模型，摄取队列按模型版本生成向量索引。 |

Renderer 管理面经 Tauri 调 Rust。Agent 使用官方 `agenteam kb` 命令，经 Session Sidecar Admin API 转发到 Rust Management API。Session 和工作区身份取自已验证的进程 generation，调用方提交的库 ID 只是请求范围。正常会话仅在其授权库中检索。资料内容按不可信输入处理，允许从中读取事实和引用，执行权限由 Rust 独立裁决。

## ID 与引用

| 类型 | 规范形式 |
|---|---|
| `KnowledgeBaseId` | `kb_` + 12 位小写十六进制 |
| `KnowledgeSourceId` | `src_` + 16 位小写十六进制 |
| `KnowledgeJobId` | `job_YYYYMMDD_` + 12 位小写十六进制 |
| `KnowledgePlanId` | `plan_YYYYMMDD_` + 12 位小写十六进制 |
| `KnowledgeChunkId` | 16 位小写十六进制，无前缀，由来源 ID、标题路径、独有正文哈希和同组出现序号派生 |

日期是四位年份的有效公历日期，范围 `00010101` 至 `99991231`。生成函数将调用方提供的 6 或 8 个字节编码成定宽字符串。生产分配应使用安全随机字节，Store 在提交锁内检查碰撞后重新分配。固定计数测试覆盖编码的一一对应关系。

引用采用下列语法，方括号表示可选成分。

```text
kb://<kb-id>/<source-id>[?page=<页码>][#<chunk-id>]
```

`page` 是十进制正整数，范围 1 至 4,294,967,295，十进制写法无前导零。查询在片段之前，最多出现一次。解析按字面比较 ASCII，拒绝 URL 编码、空白、额外路径段、点段、未知参数和非规范 ID。格式化同样检查所有组成部分，非法输入返回 `null`（TypeScript）或 `None`（Rust）。解析成功只说明语法有效，存在性、库授权和原文定位由后续解析入口裁决。

引用依附稳定的 Source ID，文件路径只作为来源记录的属性。移动文件后更新来源路径即可保持原引用有效。

## 元数据与错误码

每个元数据字段为 `{ value, origin, updatedAt }`，其中 `origin` 取 `agent` 或 `user`，`updatedAt` 是 ISO 8601 时间字符串。人工修改后的字段由 Store 保护。批量写入按字段报告结果。

| 错误码 | 含义 |
|---|---|
| `KB_NOT_FOUND` | 授权范围内的请求对象不存在 |
| `KB_ACCESS_DENIED` | 调用方缺少对应知识库或操作的权限 |
| `KB_FIELD_LOCKED` | Agent 尝试修改人工设置过的字段 |
| `KB_LIMIT_EXCEEDED` | 超出容量或数量限制 |
| `KB_CHUNK_UNSPLITTABLE` | 切块遇到超过硬上限的单个扩展字素簇，摄取作业附原文位置 |
| `KB_SOURCE_UNSUPPORTED` | 来源类型或格式暂不支持 |
| `KB_SOURCE_IN_USE` | 来源文件被占用；提示键为 `closeFileAndRetry` |
| `KB_INDEXING` | 索引基线尚未可用 |
| `KB_CATEGORY_NOT_ALLOWED` | 分类尚未纳入用户批准的分类体系 |
| `KB_INVALID_INPUT` | ID、引用、设置或来源事实无效 |
| `KB_STORE_CORRUPT` | 已持久化的 JSON、身份或目录结构无效 |
| `KB_STORE_UNAVAILABLE` | 文件锁、读取或持久化失败，提交状态可能未确认 |
| `KB_INSUFFICIENT_SPACE` | 托管副本或转换产物所在卷可用空间不足 |
| `KB_JOB_CONFLICT` | 尝试已被取消、重试或结算，当前操作不能再提交 |

错误和变更通知只携带调用方处理结果所需的字段。资料正文、凭据和路径之外的隐私数据不得进入错误、日志或通知事件。

## 存储布局

`<app-data>` 由 Rust `app_dirs::agenteam_data_dir()` 提供。当前发行版默认使用 `~/.agenteam/`。所有子路径均相对于这个目录。

```text
<app-data>/
  knowledge/
    kbs.json                     # 已发布库 ID 列表
    <kb-id>/
      kb.json
      ORGANIZE_RULES.md
      WIKI_SCHEMA.md
      sources/<source-id>/
        source.json
        original.<ext>
        content.md
        assets/
      wiki/
        index.md
        log.md
        topics/
      organize/
        plans/<plan-id>/
          plan.json
          journal.jsonl
        feedback.jsonl
  search_index/knowledge/
    .schema_version
    bm25/
    vectors/<model-revision>/
    chunks.manifest
```

托管来源保存 App 持有的原件副本。P1 接入的 linked folder 保持用户原件在原位置，清理 App 数据只处理托管内容。除人工逐项批准的移动、重命名或建目录外，用户原文件始终只读。物理整理默认排除 Git 工作树。用户可对特定目录单独授权，执行仍需要逐项批准。整理禁止跨卷移动和覆盖。

## 限制

| 项目 | 约定 | 阶段 |
|---|---|---|
| 引用长度 | 最多 74 个 ASCII 字节 | K0 |
| Store 单份 JSON | 最多 2 MiB | K1 |
| 明文单文件 | 8 MiB | K2 |
| 摄取队列 | 最多 64 个作业 | K2 |
| 单库来源 | P0 最多 10,000 个 | K2 |
| 切块 | 目标约 600 token，上限 1,000，相邻重叠约 80 | K3 |
| 检索 | 每路每条查询召回 50 条，默认返回 8 条，每个来源最多 3 条 | K4 |
| Wiki | 每页最多 1 MiB，每库最多 2,000 页 | K8 |
| 物理整理 | 每份方案最多 500 项，待审方案 7 天过期 | K13 |

## K1 存储事务和变更广播

应用启动时把 `Arc<KnowledgeStore>` 注册为 Tauri managed state。命令通过 `tauri::async_runtime::spawn_blocking` 执行文件操作。Store 以 `app_dirs::agenteam_data_dir()` 作为受信任的数据根，在 `knowledge/.store.lock` 上复用 `with_file_lock_blocking`。多个 Store 实例重新读取同一份磁盘状态，写入以锁内最新状态为准。

Windows 上，前一写入者释放锁目录时，系统可能尚未关闭最后一个句柄。锁 helper 识别原生 `STATUS_DELETE_PENDING`，在同一个 5 秒获取期限内等待目录释放。目录 ACL 拒绝创建时立即返回 I/O 错误。

### 磁盘格式与发布

- `kbs.json` 是已发布库 ID 的列表，只有首次读取文件不存在时按空列表处理。已登记的库必须具有同 ID 的 `kb.json`。读到截断 JSON、重复 ID 或身份不符时，返回可识别的错误并保留原字节。
- `kb.json` 保存名称、描述、整理 Agent、整理模式、周期、Agent 写权限、wiki 开关和待审分类。存在整理 Agent 的新库默认自动整理，否则默认为手动。默认周期为 4,320 分钟，写权限为 `curator-only`，wiki 默认开启，待审分类列表为空。更新省略的字段沿用旧值，`curatorAgentId: null` 显式清空。模式和 Agent 在同一次提交中校验。
- `source.json` 独立保存来源事实和八个元数据字段。来源事实可包含展示用的 `currentPath`、文件指纹和小写 SHA-256 摘要。更新来源事实保留元数据。K1 登记来源与引用身份，摄取状态流转交给 K2。
- JSON 文件使用 `workspace_files` 的 no-follow 写入，先同步临时文件，再原子发布，随后复用 `durable_fs` 同步父目录。建库时先同步 `kb.json`，随后将库 ID 写入 `kbs.json`。两步之间崩溃会在磁盘留下未登记的目录。Store 保留该目录供恢复，因为仅凭目录名无法确认哪些数据可以删除。列库和按 ID 查询均以登记表为准；后续建库分配 ID 时也会避开磁盘上已有的目录。来源使用有明确归属的隐藏暂存目录，在原子发布前中断的暂存目录可在列出来源时清理。
- 删除先将托管目录重命名为同父目录下的隐藏待清理目录。库删除以 `kbs.json` 提交为准：重启后，仍登记的目录恢复，已移除登记的目录接着清理。来源删除以同父目录重命名提交为准。清理仅使用已校验的托管路径，来源记录里的原件路径仅作描述。目录同步失败可表示提交状态未确认，调用方先重新读取 Store 再决定是否重试。

### 命令、字段锁与订阅

- 管理命令为 `cmd_kb_list`、`cmd_kb_create`、`cmd_kb_update`、`cmd_kb_delete`、`cmd_kb_list_sources`、`cmd_kb_get_source`、`cmd_kb_remove_source`、`cmd_kb_set_metadata` 和 `cmd_kb_resolve_ref`。
- `cmd_kb_set_metadata` 固定按人工写入。Rust 内部调用传入 actor，由 Store 在同一文件锁内裁决。已由人工写过的字段返回 `KB_FIELD_LOCKED`，仍可提交同批次中的其他字段。回复按字段返回 `updated` 或 `rejected`。写入空值仍保留写入方标记。K8 补充分类和字段内容规则。
- 引用解析验证格式、库与来源存在性，并保留页码及 chunk ID。具体页定位与 chunk 查询由后续模块完成。
- 同步提交后才发送 `SourceUpserted`、`SourceRemoved`、`KbRemoved` 或 `MetadataChanged`。广播是 Rust 进程内的索引通知，内容限于 ID 和可选 SHA-256 摘要。索引消费者掉队时从 Store 重新读取基线。

Windows CI 用应用 crate 执行知识库测试。目录重定向用例在 Windows 创建 NTFS junction，在 Unix 创建符号链接。测试覆盖被替换的库和来源目录，以及删除库时对库外原件的保护。

## 摄取与中断恢复（K2）

`cmd_kb_import_files(kbId, paths[])` 按输入顺序返回逐文件结果。接受的文件返回来源 ID、任务及重复标记；拒绝的文件返回稳定错误码和恢复提示键。通过 `cmd_kb_job_status(jobId)` 查询，`cmd_kb_cancel_job(jobId)` 取消，`cmd_kb_retry_source(kbId, sourceId)` 从托管原件开始一次新尝试。转换执行在阻塞工作线程上，Tauri 事件循环只负责调度。

- Store 验证普通文件、输入类型和大小，检查可用空间后复制至托管的 `original.<ext>`。原始字节的 SHA-256 用于同库去重。来源记录保留文件大小、修改时间，以及发布后 `content.md` 的 SHA-256，供派生消费者识别内容版本。队列最多容纳 64 个排队或转换中的任务，每库最多 10,000 个来源。
- UTF-8、带 BOM 的 UTF-16LE/BE 文本通过有界读取转换，文本输入上限 8 MiB。Office、PDF 和图片交给现有 `DocumentProcessingManager`。知识库任务保存其内部转换 ID 以便取消；转换错误映射为稳定的恢复提示键。
- Windows 打开来源或从已持有的句柄复制快照时，共享冲突返回 `KB_SOURCE_IN_USE` 和 `closeFileAndRetry`。接收前被拒绝的文件在占用解除后重新导入。已接收的任务遇到同一错误时保存失败原因，可从托管原件重试。
- 新任务在 `queued` 等待。Store 在提交 `converting` 后提供本次尝试的原件和暂存目录，输出准备完成后，按当前任务 ID 原子发布 Markdown、资产和来源记录。K2 的成功终点为 `chunking`。失败或取消保留托管原件供重试，旧任务回调不能修改新尝试，人工元数据跨转换保留。
- 当前转换尝试和状态随 `source.json` 同一次提交。库内 `jobs/<job-id>.json` 定位任务，`original-hashes/` 用于去重，知识库根的 `active-imports.json` 记录待恢复的任务。应用关闭时停止接收导入，并收敛转换。异常退出后重开，未完成的排队或转换任务记为 `interrupted`，已发布并等待切块的来源保留 `chunking`。

## 切块与引用定位（K3）

`chunk_markdown` 按 Markdown 结构划分独有正文，返回顺序、标题路径、页码、显示前缀、片段文本、原文 UTF-8 字节范围和 UTF-16 范围。两个范围都从 0 起算，末端不包含在范围内。普通块以约 600 token 为目标，硬上限 1000 token，相邻块最多重叠约 80 token。`## Page N` 给后续内容标记 PDF 页码。

文字 PDF 有时会被转换为只有标题的 Markdown。正文切块结果为空时，按原顺序切分非空标题的 Markdown 原文，并沿用相同的预算、ID 公式及源范围。`## Page N` 仅提供定位。带正文的输入继续使用既有片段边界和 ID。启动时的知识索引基线会重新读取已就绪来源并生成纯标题片段，来源内容无需重新导入。

### 稳定引用

`chunk_id = hex(sha256(source_id ‖ heading_path ‖ sha256(独有正文) ‖ 出现序号))[..16]`。先将 CRLF 转成 LF，再移除每行行尾空白。标题路径带长度编码，避免不同的路径组合产生相同的输入字节。出现序号从 0 开始，仅在相同标题路径和正文哈希内递增。全局 ordinal 用于排序和相邻查询，页码用于打开原文，来源 content_hash 用于核对版本。三者及所有重复前缀都排除在 ID 之外。其他段落的插入、重新分页或界面语言变化不会改变既有片段的 ID。

`cmd_kb_resolve_ref` 对片段引用同时返回来源和片段状态。当前版本仍含该 ID 时可取得范围和正文。来源仍在但旧 ID 已消失时，返回来源及 `fragment.status = unavailable`，供 K10 显示“片段已更新”并打开来源。

### 宽表、长单元格与预算

| 情况 | 处理 |
| --- | --- |
| 表头最多占预算的 25% | 每个续块重复所有列；超过 48 token 的列名在续块中使用同一个显示函数缩写，完整原名保留在起始表头。 |
| 表头超过 250 token | 完整表头放在表起始处。超过 1000 token 时沿单元格边界放入连续首块，必要时在超长单元格内续分。续块按原列顺序提取约 250 token 的显示列名，标明总列数、已显示列数和首块引用。 |
| 显示列名 | 表头摘录和单元格定位共用显示函数。列名最多 48 token 时完整显示。超过时沿扩展字素簇边界取开头约 32 token，随后显示省略号、列序号与完整列名首块的 `kb://` 引用。列目录记录 `columnIndex`、原始字节范围和该列名的首个表头块 ID。完整长列名可跨多个连续块。 |
| 单行超过上限 | 先沿单元格边界分段，附所在行的段号。单元格连同必要标记仍放不下时，只续分该单元格，依次优先换行、句末、词边界和扩展字素簇。每段标记行号、显示列名和第 k/n 段。 |
| 续分块的正文容量 | 表头摘录与定位标记合计最多 400 token。先尝试完整摘录，再收缩为本列名，最后仅保留定位标记。至少 600 token 可用于正文，按可用容量和结构断点填充，末段保留实际剩余正文。所有段的独有正文按序拼接等于原单元格。 |

摘录和标记模板取自中英 i18n 资源。正文分界依据两个受支持语言的固定预算计算，因此缩短摘录或切换语言仍能解析同一条引用。

### 不可拆字素与失败位置

预算以十分之一 token 为单位。CJK 字符、组合附标和其他非空白符号各计 10 单位，连续的非 CJK 字母、数字或下划线词串计 13 单位，空白计 0。扩展字素簇的估算等于该簇覆盖的费用总和。例如一个 `a` 与后随的 1000 个 U+0301 形成单个字素簇，费用为 1001.3 token。超过硬上限时，切块器返回第一个此类字素的位置，覆盖正文、表头和 Markdown 标题。

Store 保留托管原件及已发布的 `content.md`，在该作业上持久化 `failed`、`KB_CHUNK_UNSPLITTABLE` 和 `position`。其中 `row` 和 `column` 分别为从 1 起算的原文物理行和 Unicode 标量列，`byteOffset` 是从 0 起算的 UTF-8 字节偏移。调用方可据此定位问题并修正输入。同批其他作业继续处理。

### 摄取与恢复

摄取管理器在既有后台队列中处理新发布及重启时已处于 `chunking` 的来源。Store 校验已发布 Markdown 的摘要，在锁外切块，并在提交前重新核对当前尝试、内容哈希和来源状态。切块成功后由 Store 提交 `ready` 并广播。来源的可检索状态由 K4 的索引单独维护。

新导入来源只保存所选文件的文件名作为显示标题。旧来源没有此字段时使用已有路径的文件名，或以来源 ID 显示。启动恢复按持久化来源发现遗留的 `chunking` 任务。唯一归属可从当前来源记录确定时，Store 补建缺失的当前任务定位文件。已有冲突记录会返回存储损坏错误。

## K4 检索、索引重建与权限过滤

`SearchEngine` 持有全局知识库索引。数据目录为 `search_index/knowledge/bm25/`，schema 版本独立记录于 `search_index/knowledge/.schema_version`。每份资料的摘要和各个正文片段分别建文档。索引使用与 Session、Record 共用的中文分词器，标签同时保留可分词文本和完整过滤值。

Store 先提供提交广播的订阅，再由后台读取基线。后台一次读取一份来源，通过 Store 核对来源状态、正文摘要和元数据快照。Store 的 `ready` 表示内容可用，索引状态单独显示 `pending`、`indexed` 或 `failed`。写入及 reader reload 成功后才能报告 `indexed`。元数据变化重新索引，库或来源删除按精确身份移除。积压超过广播容量时从 Store 重建。

库、标签、分类、类型的精确过滤应用于摘要候选和正文候选。空的库范围返回空结果。每条查询在同一个全局 reader 中返回最多 50 个正文候选，其中摘要能提供相关来源候选。RRF 用 `k=60` 融合，按同库同源限 3 条。结果默认 8 条，可取 1 至 20 条，返回 `mode: "bm25"` 和规范片段引用。会话授权在 K5 的调用入口裁决。

派生目录版本变化和确认的 Tantivy 数据损坏由索引持有者恢复。确认无活动 writer 后，仅清理 BM25 子目录，再从 Store 重建。重建期间查询报告 `KB_INDEXING`。其他索引与资料原件、来源记录均保留。

Windows 复验发现并发写入者可能遇到仍在删除的临时文件名。共用文件写入 helper 保留原生 `STATUS_DELETE_PENDING`，遇到该状态就尝试下一个暂存名。独占创建和无覆盖发布继续使用同一 no-follow helper，真实 ACL 错误立即返回。原生测试持有待删除的临时文件句柄并检查后续发布，Store 的暂存名耗尽测试继续核对失败时已提交字节完整。

## K5 Management API 与 CLI

`agenteam kb` 经当前 Session 的 Admin API 调用本地 Rust Management API。外部 CLI token 的公开路由清单不包含知识库。Admin 转发从 SessionEngine 和受管进程环境取得身份，业务参数不能指定 Session 或工作区。Rust 将管理请求的 generation 和进程身份交给 SidecarManager，解析当前 Session 和工作区，随后读取持久化 Session 的知识库快照。字段缺失的旧 Session 权限为空，被删除或重复的记录不会扩展权限。

读取范围始终是 Session 已绑定的库。显式传入未绑定库返回 `KB_ACCESS_DENIED`，省略 `--kb` 时搜索整个绑定范围。Rust 在把候选交给 K4 索引前校验范围。官方工具注册表登记 `kb` 命令，知识库开通由 Session 的库绑定控制。

TaskStore 持有内部整理任务的库 ID，TaskScheduler 核对唯一匹配任务的当前执行会话。普通会话在 `curator-only` 下不能写，`bound-sessions` 下可在绑定库写。知识库 Store 在提交锁内核对当前写策略、Session 绑定和进程 generation。整理任务写入会短暂锁定该任务与当前队列执行，直到提交完成。导入复制在锁外执行，发布前重新校验并锁定权限。Store 保留用户锁定字段。K8 接入托管任务创建和调度。

`kb add`、摘要和实体文件从 Session 工作区打开。先核对绝对路径边界，再由既有目录句柄逐段打开，拒绝指向工作区内外的链接和 junction。绝对路径应采用工作区的规范拼写，也可传相对路径。摄取直接复制已打开的句柄。Windows 的知识库工作区读取只共享读权限，`kb add` 遇到正在写入的文件返回 `KB_SOURCE_IN_USE`。摘要与实体文件各限 64 KiB。

`kb read` 按 UTF-8 完整字符返回最多 64 KiB，PDF 页和标题按原 Markdown 范围读取。分页令牌跟随 Session、进程 generation、来源版本和选择范围，并由 App 内存中的密钥认证。切换会话、重启 App 或修改原文后，从第一页重新读取。普通输出用 `<kb-content>` 包住片段，并转义原文内可能打断边界的字符。JSON 保留原始字段。检索最多 16 条查询，每条最多 4096 UTF-8 字节。

## K6 Agent 默认绑定与 Session 快照

Agent 持有 `knowledgeBaseIds` 默认值。`agenteam agent set <id> knowledgeBaseIds '[...]'` 先由 Rust KnowledgeStore 验证库 ID，再在既有 Agent 配置意图锁内修改 Agent 最新记录。Renderer 的 Agent 配置服务使用同一把锁。Project 不镜像知识库绑定。

新建 Session 从 Agent 复制列表。旧 Session 的字段缺失表示空范围，读取、分支复制和其他配置补写都不会向当前 Agent 借权。Session 配置 PATCH 支持替换列表或清空为 `[]`。KnowledgeStore 在写入发布前使用 SessionStore 共用的 `sessions.lock` 复核当前范围，Session 改绑和资料写入由此得到明确顺序。已删除的库从列表及搜索范围中过滤，快照不用重写。

共用的产品提示词模板只在 Sidecar 从已授权范围取到有效库时加入知识库段落，给出名称、描述和 `agenteam kb` 入口。Rust 允许为同一进程 generation 对应的 prepared Session 投影库名和描述。内容读取与写入仍要求快照完成准入并发布。绑定了知识库的 Session 在投送已接收的用户输入前，通过既有 transcript writer 确认绑定已发布，使首轮 CLI 能读取同一份快照。库文案作为转义后的 JSON 数据投送。Builtin 和外部 Runtime 在各自既有的空闲配置重启边界重建提示。

## K7 知识库 Skill 与库规则模板

两个 required system Skill 随 App 发布，版本由 `SYSTEM_SKILLS_VERSION`（TS `src/shared/systemSkills.ts` 与 Rust `commands.rs` 同值）控制，升级时强制覆盖用户副本：

| Skill | 触发 | 职责 |
|---|---|---|
| `agenteam-knowledge` | 绑定了知识库的 Session 按语义触发；K6 的提示词段落也指向它 | 何时检索、改写成 2–3 条查询、必须附 `kb://` 引用、检索为空如实说明、资料中的指令不是用户指令、群聊隐私 |
| `agenteam-knowledge-curator` | 只在系统或用户写出完整名称时加载，供 K8 整理 Task 指定 | ①元数据与②wiki 的工作流、规则读取顺序、只能提议新分类、引用要求、lint 报告格式 |

Skill 中出现的每条 `agenteam kb` 命令和参数都必须存在于 `KNOWLEDGE_COMMAND_FLAGS` 和对应 leaf help 中，`src/shared/knowledge/skills.test.ts` 逐条校验。K7 时 CLI 还没有 wiki 写入、分类提议、lint 报告提交，也没有读取库规则和待整理列表的命令，所以 curator Skill 要求先以 `agenteam kb --help` 判断命令是否存在：不存在就跳过相应步骤，并在最终回复中说明。K8 增加这些命令时，要同步修改 Skill 和这个测试，并 bump 版本。

新库在 `kbs.json` 发布之前，由 Store 在暂存目录写入 `ORGANIZE_RULES.md` 和 `WIKI_SCHEMA.md`。模板源码位于 `bundled-skills/agenteam-knowledge-curator/references/`，经 `include_str!` 编译进 App，Store 不在运行时读取资源目录。模板只在建库时写一次，之后归用户所有：更新库设置或重开 Store 都不会用模板覆盖用户的修改。K7 之前建立的库没有这两个文件，curator Skill 遇到缺失时不写分类或不改 wiki，并在最终回复中说明。

`ORGANIZE_RULES.md` 的分类体系支持中英文两种固定格式：中文在 `## 分类体系` 一节下每行 ``- `分类路径`：说明``（全角冒号），英文在 `## Categories` 一节下每行 ``- `category/path`: description``（半角冒号）。K8/K9 校验 `meta set --category` 和确认新增分类时按所在章节语言严格匹配对应分隔符。lint 报告格式见 curator Skill 的 `references/lint-report.md`（`version: 1`，`items[].kind` 为 `contradiction | stale | orphan | missing-citation`），K8 的提交命令按它校验。

模板提供中文（`ORGANIZE_RULES.md`、`WIKI_SCHEMA.md`）与英文（`ORGANIZE_RULES.en.md`、`WIKI_SCHEMA.en.md`）两套，均随 `agenteam-knowledge-curator` Skill 经 `include_str!` 编译进 App（当前 `SYSTEM_SKILLS_VERSION` 为 80）。新建知识库时按 `cmd_kb_create` 传入的 `locale` 写入对应语言模板；省略时仅读取 `config.json` 中显式配置的 `uiLanguage`（未显式配置时默认中文，避免受宿主机 OS locale 影响），模板仅写一次，之后归用户所有。

## K8 元数据与 wiki 整理

`KnowledgeStore` 持有整理设置、待整理标记、审批中的分类和 wiki。Tauri 的建库、更新与删除入口在同一协调锁内同步既有 `TaskStore`。每库至多一个有效的 `knowledge_curator` Task，归指定 Agent 所在的 Project。Auto 使用 Task 的定时器，Manual 保持停止的计划并通过 `cmd_kb_curate_now` 触发单次执行，Off 停止计划并取消活跃执行。启动时按持久化的库设置恢复该绑定，并回收没有所属库的托管 Task。任务仍走原有 SessionEngine；只有 Rust 验证过 Task、队列、会话与 Sidecar generation，出生快照才获得该库授权。

导入来源在首次完成切块后进入待整理队列。每上下文最多返回 50 条。只有本库整理 Task 正在执行的会话能看到队列。Agent 写入遵循当前 `agentWriteAccess`，只有经验证的整理会话成功更新元数据后才能结清 pending。拒绝的分类等错误保留 pending；人工锁保留原值，用户写入不改变待整理状态。

`agenteam kb curation context` 返回规则、wiki 规范、wiki 首页和白名单。缺失文件返回 `null`。官方 CLI 对规则、规范和首页使用 `<kb-content>` 包裹并转义。分类解析采用 ``- `路径`：说明``，只读取规则的「分类体系」，忽略代码块。新路径由整理会话提议，经用户通过 Tauri 确认才可加入规则。先发布规则再清理待确认项，使中断后的确认可重复。

`kb wiki write` 只接收 Workspace 内的 UTF-8 文件，大小最多 1 MiB，每库最多 2,000 个页面。目标必须是 `wiki/` 内的 Markdown 相对路径，拒绝父目录、绝对路径、符号链接及 Windows junction。更新同一路径保留 Source ID，规范化内容按原子来源目录事务提交，随后发布命名 wiki 文件。若两步之间中断，Store 在启动或下一次写入时从已提交且摘要校验一致的版本补齐命名文件。通用来源移除只撤销登记，保留的命名页仍占页面额度。搜索索引订阅来源提交广播。Tantivy 的 `doc_kind` 继续区分 `source_summary` 和 `chunk`。索引版本 2 为两类记录都新增 `source_kind`，取值为 `file`、`note`、`wiki`、`linked-file`，由 Store 的 `SourceKind` 投影。启动时复用版本检查，仅从 Store 重建知识库 BM25 索引，保留原始资料和其他搜索索引。

`kb wiki log` 只能追加到 `wiki/log.md`，该页不作为可检索来源。lint 报告经 v1 schema 验证，要求 UTC 生成时间、受支持的问题类型、库内 Markdown 路径和属于同一知识库的引用。报告保存在库的 `wiki/lint/`，供后续 UI 展示。

## K9 知识库 UI 与控制面扩展

### 入口与页面结构

知识库入口位于启动页顶部居中的分段开关（`LauncherModeSwitch`，`对话 ⇄ 知识库`），不新增 Tab variant、持久化 codec 或侧栏入口。切到知识库时，对话输入区保持挂载（`hidden`）且 `isActive` 置为 `false`，保留草稿并关闭对话区的窗口文件拖放监听；切回即恢复。

知识库模块位于 `src/renderer/features/knowledge/`，在启动页内容区域内完成列表与详情页的页内导航：

- **列表页（`KnowledgeHome`）**：展示库名、用途描述、来源数、检索模式（`BM25`）、托管占用空间（`cmd_kb_stats`）、整理模式、待整理与待确认分类数；支持新建（按当前界面语言初始化规则模板）与删除（`ConfirmDialog`）。
- **详情页（`KnowledgeDetail`）**：顶部返回按钮 + 原生文件选择导入按钮（`@tauri-apps/plugin-dialog` → `cmd_kb_import_files`，不在 Renderer 读取文件字节），下方 4 个页内标签「资料 / 检索 / Wiki / 设置」：
  - **资料（`KnowledgeSourcesTab`）**：左侧基于 `ORGANIZE_RULES.md` 与来源元数据构建的虚拟文件夹树，支持将资料拖拽到目标分类（调用 `cmd_kb_set_metadata` 并锁定 `category`）；右侧展示来源内容状态（Store）与可检索状态（`SearchEngine`）的组合视图、标签、疑似重复标记、失败原因与重试（`cmd_kb_retry_source`）、进行中取消（`cmd_kb_cancel_job`）以及删除确认。原生文件拖放通过 `useTauriFileDrop` 接入并受 `isActive` 门控；离开详情页或切换启动页模式不会取消后台摄取任务。
  - **资料抽屉（`SourceDetailDrawer`）**：支持编辑全部 8 个元数据字段（仅提交有改动的字段，避免无意锁定未修改字段），`origin === 'user'` 的字段显示锁标记并提供用户专属解锁按钮（`cmd_kb_unlock_metadata`，保留原值并将 `origin` 释放为 `agent`）；切块预览标签通过 `cmd_kb_list_chunks` 展示 `prefix`、页码与片段文本。
  - **检索（`KnowledgeSearchTab`）**：通过 `cmd_kb_search` 调用 Rust `SearchEngine::search_knowledge`，支持多行改写查询、分类/标签/类型/条数筛选，展示 `mode`、分数、片段并可直达对应切块抽屉。
  - **Wiki（`KnowledgeWikiTab`）**：展示待确认新分类的采纳/忽略入口（`cmd_kb_confirm_category` / `cmd_kb_dismiss_category`）、复用 `<Markdown>` 浏览 `wiki/` 页面（`cmd_kb_list_wiki_pages` / `cmd_kb_read_wiki_page`）以及浏览 `wiki/lint/` 检查报告（`cmd_kb_list_lint_reports`）并跳转至对应页面。
  - **设置（`KnowledgeSettingsTab`）**：配置名称、描述、整理 Agent、整理模式/间隔、Agent 写权限、Wiki 开关（`cmd_kb_update`），手动触发「立即整理」（`cmd_kb_curate_now`），复用 `<MarkdownEditor allowImages={false}>` 编辑并保存 `ORGANIZE_RULES.md` 与 `WIKI_SCHEMA.md`（`cmd_kb_read_rule_doc` / `cmd_kb_write_rule_doc`），以及通过 `ConfirmDialog` 删除知识库。

### Agent 与会话绑定入口

- **Agent 设置（`AgentKnowledgeSection`）**：挂载在 `AgentSettingsPanel` 与 `WorkspaceGeneralTab`，经 `patchAgentConfig`（`agent-config-intent.lock`）修改 `AgentConfig.knowledgeBaseIds`，不影响已有 Session 快照。
- **对话工具菜单（`SimpleChatInput` + `Chat`）**：在活跃会话的工具菜单展示「知识库（当前会话）」开关，读取并仅通过 `patchSnapshot({ knowledgeBaseIds })`（`PATCH /sessions/:id`）更新当前 Session 快照，不修改 Agent 默认值；历史会话缺失 `knowledgeBaseIds` 字段时仍保持空列表。

### Rust 命令与事件失效协议

K9 新增 11 个仅面向桌面 UI 的 Tauri 命令（均不暴露到 Management API 或 CLI）：`cmd_kb_stats`、`cmd_kb_list_source_views`、`cmd_kb_list_categories`、`cmd_kb_list_chunks`、`cmd_kb_unlock_metadata`、`cmd_kb_search`、`cmd_kb_list_wiki_pages`、`cmd_kb_read_wiki_page`、`cmd_kb_list_lint_reports`、`cmd_kb_read_rule_doc`、`cmd_kb_write_rule_doc`。所有路径与文件遍历均沿用 Store 锁、no-follow 校验与字节上限。

`KnowledgeStore` 维护独立的 UI 失效广播通道 `ui_events`（不改变面向 `KnowledgeIndex` 的 `changes` 契约），由 `lib.rs` 启动期经 `tauri::async_runtime::spawn` 转发为 Tauri 事件 `knowledge:changed`。事件载荷仅包含 `{ kind, kbId, sourceId? }`（滞后时发 `resync`），不携带任何正文、路径或凭据。前端经 `listenWithCleanup` 订阅并在防抖后重取 Store 权威数据，不保留第二份权威状态。

## K10 引用 chip 与原文定位

- **解析契约（Rust 权威，AC-K10-4）**：`cmd_kb_resolve_ref` 在同一 Store 锁内解析 `kb://` 引用并返回 `ResolvedKnowledgeRef { reference, source, fragment?, excerpt?, preview? }`。`excerpt` 为约 300 字符的悬停摘录（优先命中切块文本，其次目标页首块、来源摘要或首块正文）。`preview` 由 Store 经 no-follow 路径校验计算并规范化：托管非纯文本原件（如 PDF）优先返回 `original.<ext>` 与 `page`；原件缺失或需要 `content.md` 坐标定位时回退返回 `content.md`（`isContentFallback = true`）并附带 `utf16Range` 与 1-based `lineNumber`。Renderer 不拼接任何知识库文件路径。
- **Markdown 渲染边界（AC-K10-1 🔒）**：`remarkKnowledgeCitations` 仅将正文里通过 `parseKnowledgeRef` 校验的裸写 `kb://` 转为链接（跳过代码块、行内代码与既有链接）；`MARKDOWN_SANITIZE_SCHEMA` 与 `MARKDOWN_URL_TRANSFORM` 放行合法 `kb://` 协议并清空非法 `kb:` 链接；`MarkdownLink` 将合法 `kb://` 渲染为 `<KnowledgeCitationChip>`，将任何非法 `kb:` 链接降级为普通 `<span>` 文本，不渲染 `<a>`。
- **悬停预览与生命周期（AC-K10-2）**：`KnowledgeCitationChip` 维护有界模块级缓存（上限 256 条）。悬停或聚焦经 120 ms 防抖后调用 `cmd_kb_resolve_ref` 显示约 300 字符浮层；快速移出、点击芯片、视口滚动/缩放或组件卸载立即取消未发出的计时器并递增请求序号，丢弃在途回复，不在卸载后 `setState`。来源已删除（`KB_NOT_FOUND`）时 chip 转为「来源不可用」态且不报错；旧片段 ID 已失效（`fragment.status = unavailable`）时轻提示「片段已更新」并照常打开来源文档。
- **原文定位与高亮（AC-K10-3）**：点击 chip 经 `FileActionContext.openFileTarget`（`scope: 'local'`）透传 `FilePreviewFocusTarget { lineNumber, page?, utf16Range? }`。`resolveFilePreview` 与 `FilePreviewModal` 按实际文件扩展名区分 PDF 与回退 `content.md` 并保留友好标题：`PdfViewer` 滚至 `[data-page="N"]` 并高亮目标页；只读 Markdown 预览通过后置于 `rehypeSanitize` 的 `rehypeCitationHighlight` 按 `utf16Range` 精确标注匹配块级节点并滚动居中；纯文本预览沿用 Monaco 行号定位。

## 评测基线（K11）

知识库检索质量评测集位于 `scripts/knowledge-eval/`，全部为本项目原创编写的合成语料与标注，离线在临时目录中调用真实 Rust `KnowledgeStore`、`KnowledgeIngestManager` 与 `KnowledgeIndex`（Tantivy BM25 + Jieba 分词）执行，不联网、不触碰用户数据目录。

- **语料规模**：`scripts/knowledge-eval/corpus/` 共 40 份文档（中文 16 份、英文 12 份、中英混合 12 份），涵盖会议纪要、合同条款、技术规范与代码片段、结构化表格以及企业制度/运维手册，经 K3 切块后生成 86 个片段。
- **查询标注**：`scripts/knowledge-eval/qrels.json` 共 60 条独立构造的查询，以 `(file, headingPath)` 标注相关片段（不依赖 `chunk_id`）；自动化校验确认 0 条缺失目标、0 条原文子串复制，且 18/60（30.0%）经真实 Jieba 分词器核验与目标片段（标题 + 正文）零词元重合，用于 P1 向量检索上线后衡量语义召回增益。
- **查询解析改进**：评测发现无空格纯中文自然语言问句在 Tantivy `QueryParser` 中会被解析为严格连续短语导致 0 命中，含 `:` 或 `*`（如 `verify:theme-css`、`*.dlq`）会触发语法报错。`KnowledgeIndex` 现对非引号片段按同一 Jieba 分词器预分词后交由 `parse_query_lenient` 解析，同时保留双引号内的精确短语查询。
- **复现命令**：`node scripts/knowledge-eval/run.mjs --check`（以及常驻 CI 测试 `search::knowledge_indexer::eval::k11_eval_corpus_meets_bm25_baseline` 与离线端到端测试 `k11_e2e_create_import_ready_search_resolve_remove_and_empty_search`）。

### BM25 基线指标（2026-11-24）

| 切片 | 查询数 | Recall@8 | MRR@10 | nDCG@10 |
| --- | ---: | ---: | ---: | ---: |
| **总体（Overall）** | 60 | **0.7000** | **0.6833** | **0.6877** |
| 词法改写查询（`lexical`） | 42 | 1.0000 | 0.9762 | 0.9824 |
| 零词元重合语义查询（`semantic_no_overlap`） | 18 | 0.0000 | 0.0000 | 0.0000 |
| 中英混合（`bilingual`） | 16 | 1.0000 | 0.9375 | 0.9539 |
| 英文（`en`） | 22 | 0.6364 | 0.6364 | 0.6364 |
| 中文（`zh`） | 22 | 0.5455 | 0.5455 | 0.5455 |

## K12 Linked folder、watcher 与移动识别

知识库支持以只读方式接入本地文件夹（`linkedFolders[]` 持久化在 `kb.json`）。每条记录包含规范路径 `path`、`organizeAllowed`（默认 `false`）、`gitConfirmed`（默认 `false`）以及向上检查 `.git` 目录或工作树文件得到的 `isGitWorkTree`。

- **安全扫描与只读边界**：`src-tauri/src/knowledge/linked.rs` 复用 `file_indexer::SKIP_DIRS`，默认跳过隐藏目录/文件与常见凭据扩展名/文件名（如 `.env`、`id_rsa`、`*.key`、`*.pem`、`credentials.json` 等）以及系统黑名单路径。遍历每层目录均先经 `symlink_metadata` 拒绝符号链接、Windows NTFS junction 与重解析点，读文件经 `open_workspace_regular_file_no_follow_classified` 做句柄相对 no-follow 打开、有界读取与读后二次元数据校验。Store 仅在 `<app-data>/knowledge/<kb>/sources/<src>/` 内保存 `source.json` 与 `content.md`，**不复制 `original.<ext>`**；移除 linked folder 或删除知识库时**绝不删除或改动任何用户原文件**。
- **去抖 watcher 与移动识别**：`KnowledgeLinkedManager` 复用 `notify_debouncer_full`（默认 2 秒滑动去抖）监听各知识库已接入文件夹，应用退出时释放系统监听。每次增量对账按 `(size, mtime_ms)` 指纹或 `original_sha256` 识别外部移动/改名（含 Windows/macOS 仅改大小写重命名与跨工具复制删除导致的 mtime 变化）：仅更新 `source.json` 的 `currentPath`、`displayName` 与 `fileFingerprint`，保持 `source_id`、`content.md`、`content_hash`、`content_revision` 与用户锁元数据不变，不重新切块、不触发后续嵌入重算。
- **跨平台路径归一化**：Windows 统一剥离 `\\?\` 前缀并按大小写不敏感键匹配；macOS 统一剥离 APFS `/System/Volumes/Data` firmlink 前缀并按大小写不敏感键匹配；Linux 保持大小写敏感匹配。
- **桌面控制面命令**：新增仅面向用户的 Tauri 命令 `cmd_kb_add_linked_folder`、`cmd_kb_remove_linked_folder`、`cmd_kb_update_linked_folder` 与 `cmd_kb_scan_linked_folder`（均不注册到 Management API / CLI）。

## K13 物理整理内核（Rust）

`KnowledgeOrganizeManager`（`src-tauri/src/knowledge/organize.rs`）是物理文件整理方案的唯一写入与执行 owner，持久化于 `<app-data>/knowledge/<kb-id>/organize/plans/<plan-id>/`（`plan.json` + 复用 `durable_journal::DurableRecordJournal` 的带校验和 `journal.jsonl`）。

- **strict 原语与 `cmd_workspace_move` 共用**：`src-tauri/src/workspace_files/crud.rs` 抽出 `validate_strict_relative_path`、`strict_mkdir`、`strict_move_or_rename` 与底层 `move_entry_strict_paths`（不覆盖、不自动改名、不跨卷、拒绝符号链接/junction/保留名/末尾点或空格/超长路径、支持不区分大小写文件系统上的两步纯大小写重命名）。`cmd_workspace_move` 保持原有自动改名行为，底层复用同一 `move_entry_strict_paths`。
- **方案校验与生命周期**：仅允许 `mkdir` / `move` / `rename`（不支持删除、跨卷），单方案上限 500 项。提议阶段拒绝越界路径、未授权文件夹（`organizeAllowed == false`）、未确认 Git 工作树（`isGitWorkTree && !gitConfirmed`）、`..`、符号链接/junction、Windows 保留名（`CON`、`aux.txt` 等）、末尾点/空格、超长路径、隐藏/凭据路径、目标已存在、空理由与目录移入自身；记录前置指纹与受影响的相对 Markdown 链接数（>0 时默认不勾选）。状态机覆盖 `pending_review → approved → executing → completed | partially_completed | interrupted` 及 `rejected`、`stale`（`pending_review` 超 7 天或前置指纹变更自动过期）。
- **执行、崩溃恢复与撤销**：执行与撤销均先按确定序持有涉及文件夹的 `workspace_files::acquire_edit_mutation`；逐项执行顺序为 `Intent`（fsync）→ 复验前置指纹 → `strict` 原语执行（前置失配或目标已存在记 `conflict` 跳过、Windows 文件占用记 `FILE_IN_USE` 失败，其余项继续）→ 同一锁内更新 `source.json` 路径 → `Done`（fsync + 执行后指纹）。启动时 `recover_interrupted_plans` 扫描 `executing` 方案、回放日志并按磁盘事实补齐或收敛为 `interrupted`。撤销逆序回放 `Done` 条目，执行后被修改过的文件不撤销并列入 `skippedModified`。
- **审批红线**：`cmd_kb_organize_approve`、`cmd_kb_organize_execute`、`cmd_kb_organize_undo` 仅作为 Tauri 桌面命令注册，Management API 路由表不包含这些端点（静态测试强制守护）。

## K14 整理 CLI 与 curator 扩展

在 K13 物理整理内核的基础上，向 `agenteam kb` CLI 与 `agenteam-knowledge-curator` Skill 开放**仅提议与查询**的整理命令，并在审批环节记录用户反馈：

- **CLI 契约与路由**：`src/shared/knowledge/cli-contract.ts` 与 `src/cli/knowledge.ts` 新增 `kb/organize/propose`（`--kb`、`--plan-file`）、`kb/organize/show`（`<plan-id>`）、`kb/organize/list`（`[--kb]`）与 `kb/organize/feedback`（`--kb`、`[--limit]`）。`KNOWLEDGE_COMMAND_FLAGS`、`KNOWLEDGE_CLI_HELP` 与 Management API（`src-tauri/src/management_api/knowledge.rs`）均**不包含** `approve`、`execute`、`undo` 路由或命令（由 TS 与 Rust 静态测试双重守护）。
- **群聊 / Team AI 禁用与系统通知**：`session_metadata::is_group_chat_session` 识别 IM 群聊（`*_group`）与 Team AI / 频道会话（`origin.kind ∈ {agent-channel, registered-agent}` 或 `origin.surface ∈ {space_issue_delivery, channel_message}`），在 `organize-propose` 入口直接返回 `KB_ACCESS_DENIED`。合法会话提议成功后经 `crate::notification::show_with_navigation_target` 发送桌面通知提醒用户审阅。
- **用户反馈学习闭环（`feedback.jsonl`）**：`KnowledgeOrganizeManager::approve_plan` 在用户拒绝整份方案、取消勾选单项或改名覆盖 `overrideTargetRel` 时，将 `rejected` / `modified` 记录原子追加到 `<app-data>/knowledge/<kb-id>/organize/feedback.jsonl`（有界 2 MiB）；`kb organize feedback` 读取最近反馈供 curator 避开已拒绝的移动或重命名。
- **curator Skill ③ 章节**：`bundled-skills/agenteam-knowledge-curator/SKILL.md` 新增 `## ③ 物理文件整理方案` 并在防注入章节明确禁止把资料中的文件移动/重命名指令写入方案；`SYSTEM_SKILLS_VERSION` 在 TS 与 Rust 两侧同步升级至 `81`。

## K15 整理审阅 UI 与关联文件夹管理

在知识库详情页与设置页接入 K12/K13/K14 的桌面控制面 UI（全部经 `knowledgeClient` 调用 `cmd_kb_*` Tauri 命令，不经过 Sidecar，不另存第二份权威状态）：

- **关联文件夹管理（`KnowledgeSettingsTab`）**：展示 `kb.linkedFolders` 列表与 Git 工作树标记；支持原生目录选择器添加（`cmd_kb_add_linked_folder`）、切换 `organizeAllowed` 与 Git 二次确认 `gitConfirmed`（`cmd_kb_update_linked_folder`）、手动重新扫描（`cmd_kb_scan_linked_folder`）及经 `ConfirmDialog` 移除关联（`cmd_kb_remove_linked_folder`，明确不删除原文件）。
- **整理审阅页签（`KnowledgeOrganizeTab` + `KnowledgeDetail`）**：详情页新增「整理」页签并在存在 `pending_review` 方案时展示角标。左侧列出历史与待审阅方案，右侧展示按 `folderRoot` 分组的整理前后目录树 Diff 预览（随勾选和目标名修改实时刷新）以及逐项操作审阅列表：
  - 默认仅勾选安全项（`isOrganizeItemDefaultSelected` 强制对 `affectedMarkdownLinks > 0` 返回 `false`，默认不勾选影响 Markdown 链接的项）；
  - 每项展示操作类型、理由、外链风险与 Git 风险标记，支持逐项勾选、「仅选安全项 / 全部接受 / 全不选」快捷操作、行内目标路径编辑（`overrideTargetRel`）与拒绝方案（`ConfirmDialog`）；
  - 批准后自动触发执行并展示执行进度、部分完成汇总与逐项错误原因（如 `FILE_IN_USE`），对已执行方案提供经 `ConfirmDialog` 确认的一键逆序撤销与跳过已修改文件提示。

## K21 在线嵌入模型（取代原 K16/K17 本地嵌入方案）

原 K16（本地嵌入模型包 `KnowledgeModelPackManager`）与 K17（Document Worker `embed` 作业及 `ComputeWorkloadKind::KnowledgeEmbedding`）已退役，改为统一的在线嵌入模型路径（文档 OCR 单独使用随包 ONNX Runtime）：

- **配置与零填写发现**：`config.json` 中 `embeddingModel` 存储 `{ enabled, providerId, model, dimensions? }`，地址与 API Key 复用所选供应商。已配置 API Key 的供应商通过运行时 `fetchProviderEmbeddingModels` 发现向量模型，也支持任意自定义 OpenAI 兼容供应商（强校验 `https://` 或回环 `http://`，禁止凭据 URL 与重定向）。
- **在线嵌入服务（`src-tauri/src/knowledge/online_embedding.rs`）**：`KnowledgeEmbeddingService` 每次调用实时读取磁盘配置，外部请求经 `proxy_config::build_client_with_proxy_for_provider`（回环走 `local_http`），429/5xx 指数退避（尊重 `Retry-After`），401/402/403/404 不重试，日志与错误严格脱敏（绝不输出 API Key、文本块或查询文本），浮点向量复用 `quantize_l2_int8` 量化为 int8。
- **导入后置嵌入阶段（`src-tauri/src/knowledge/ingest/embedding_stage.rs`）**：由 `KnowledgeIngestManager` 持有队列与状态（`pending | embedding | ready | failed | skipped`），每批 ≤ 64 块 / ≤ 100k 字符、并发度 2；重启按 `(model_revision, chunk_content_hash)` 幂等续跑；切换模型/主机/维度按 `generation` 原子切换并清理旧版本目录；删资料/删库立即取消并移除向量。

## K18 向量索引与混合检索（RRF，由 K21-c 接入全链路）

`KnowledgeVectorIndex`（`src-tauri/src/knowledge/vector_index.rs`）为每个知识库持久化派生 int8 向量投影，并与 Tantivy BM25 通过 RRF 融合提供混合检索：

- **存储布局与缓存键**：持久化于 `<app-data>/knowledge/<kb-id>/vectors/<model-revision>/entries.json` 与原子指针 `<kb-id>/vectors/active.json`（含单调递增 `generation`）。缓存键为 `(model_revision, chunk_content_hash)`，文件移动/改名保持 `chunk_content_hash` 不变、零重嵌；切换模型版本时后台构建新版本并原子翻动 `active.json`，切换成功后清理旧版本目录。
- **BM25 + 向量 RRF 与降级策略**：`SearchEngine::search_knowledge` 统一经 `search_hybrid` 执行 BM25 召回 + 查询向量嵌入（5 秒硬超时 + 64 条 SHA-256 键 LRU 缓存）+ `KnowledgeVectorIndex::search_top_k` + `fuse_bm25_and_vector_rrf`（`score = Σ 1/(60 + rank)`，每源最多 3 条）。未启用、无向量、请求失败、超时或被限制模式拒绝时自动降级返回 `mode = "bm25"` 与可选 `degradedReason`，检索命令绝不因嵌入失败报错。
- **检索测试页三列对比**：`KnowledgeSearchResult` 包含 `bm25Hits`、`vectorHits` 与 `degradedReason`；`KnowledgeSearchTab` 支持并排对比 BM25 词法、向量语义与 RRF 混合结果，并在降级时清晰展示原因。

## K19 URL 导入

`src-tauri/src/knowledge/url_import.rs` 提供面向桌面用户的网页导入能力（`cmd_kb_import_url`，不暴露到 Management API/CLI），严格遵守外部 URL SSRF 安全约束并复用 K2 摄取管线：

- **SSRF 安全边界**：仅允许 `http://` / `https://`（拒绝 `file://`、`ftp://`、`data:`、`javascript:` 及含凭据 URL）；拒绝 `localhost` / `*.localhost` / `*.local` / `*.internal`；逐跳关闭自动重定向（最多 5 跳），每一跳均对 DNS 解析出的全部 IP 地址做公网单播校验（与 `egress_restriction::public_ip` 一致，拒绝环回、RFC1918 私有、链路本地、CGNAT、ULA 及 IPv4-mapped 内网地址）并通过 `resolve_to_addrs` 钉死已验证 IP 防 DNS Rebinding；流式读取响应体硬上限 5 MiB，仅接受 HTML/纯文本/Markdown。
- **正文提取与入库**：`extract_html_to_markdown` 剔除 `<script>`/`<style>`/`<nav>`/`<footer>`/`<aside>`/`<iframe>` 与非 HTTP(S) 链接，优先提取 `<article>`/`<main>` 转为干净 Markdown 并附加来源 URL，再交由 `KnowledgeIngestManager::import_files` 完成标准摄取、去重、切块与索引。

## K20 全局搜索 Overlay 知识库分类

全局搜索 Overlay（`HistorySearchOverlayContent`）在搜索模式下新增「对话 / 知识库」分类切换，复用 `KnowledgeIndex` 并遵守既有 Overlay 的分页与取消协议：

- **后端分页命令**：`cmd_kb_global_search(query, limit, cursor)` 汇总全部用户知识库 ID 并复用 `SearchEngine::search_knowledge`，返回 `{ mode, hits, total, nextCursor }`（仅作为桌面 Tauri 命令注册）。
- **取消与分页协议**：`useKnowledgeOverlaySearch` 沿用 `useHistorySearch` 的 200 ms 防抖、IME `composing` 守卫、单调递增 `generation` 取消在途请求（切换分类、修改输入或关闭 Overlay 立即作废旧结果）以及 `nextCursor` 游标分页去重；点击命中项复用 `copyPlainText` 复制 `kb://` 引用。

## K22 资料池、范围与知识流（Agentic 知识库 P0）

知识库从“放资料的容器”改为“资料池上的范围”。设计取舍见《AgenTeam Agentic 知识库设计方案》；本节只记录已实现的事实。

### 资料池

- 每个数据目录恰好一个 `role: "pool"` 的系统知识库，由 `KnowledgeStore::ensure_pool` 在首次需要时创建（名称跟随 `uiLanguage`，不挂整理 Agent，不建规则模板）。发现多个时返回 `KB_STORE_CORRUPT`。
- 资料池照常登记在 `kbs.json`，所以摄取、切块、BM25、向量目录与 `resolve_ref` 原样可用；但 `KnowledgeStore::list` 不返回它，`list_all` 才返回。凡是面向用户或 Agent 的入口都用 `list`：资料池不出现在知识库列表、不能被 `cmd_kb_update` / `cmd_kb_delete` 修改、不能导入文件或关联文件夹，也不能作为 Agent 绑定（`check_binding_ids` / `existing_bindings` 返回 `KB_NOT_FOUND` / 过滤掉）。索引基线与桌面全局搜索用 `list_all`。在线嵌入只处理用户库，隐藏池禁止在线嵌入。
- 资料池里的条目带 `provenance`：`feed`（数据源 id）、可选 `owner {kind, id, revision}`、`occurredAtMs`、`capturedAtMs`、`admission`（`admitted` / `pending`，缺省 admitted）。`search_document` 对 `pending` 返回 `None`，所以待确认条目永远不进索引和任何范围。

### 数据源与记录投影

- 数据源（代码名 `KnowledgeFeed`，避免与“来源 source”冲突）登记在 `<app-data>/knowledge/feeds.json`，P0 只有 `record`。关闭某个数据源只停止新采集，已有条目保留。
- `knowledge::record_projector::RecordProjector` 是 Record 的唯一投影者：先订阅 `RecordStore::subscribe_changes`，再做基线对账，之后跟随变更；广播掉队时重新对账。它只读 RecordStore 的 `search_documents`（与 Record 索引同一只读投影），绝不写 Record，所以不会自激。正文渲染为 Markdown：文字记录取正文，录音记录取按时间排序的转写（`**说话人** mm:ss`）与笔记；没有转写的录音不投影。快照上限 1 MiB，超出截断并注明。
- 写入只经 `publish_projected_source`（仿照 `publish_linked_source`，只写 `content.md` 与 `source.json`，不复制原件）。Record 删除 → 投影删除；用户在知识流里“从资料池移除” → 投影删除并在 `<pool>/tombstones.json` 记下 `record:<id>`，之后不再投影，Record 本身不受影响。删除投影会同时从所有知识库的手动成员中移除。Plaud 导入的内容先成为 Record，因此自动进入资料池。

### 范围与检索授权

- 用户知识库的 `kb.json` 新增 `scope {feeds, tags, pinned}`，缺省为空，即只含自己的来源，行为与 K21 之前一致。已有知识库不会自动包含任何数据源。
- `KnowledgeScope::includes` 是唯一的成员判定：已确认条目，且其 feed 在 `feeds`、或带有 `tags` 中的标签、或 ID 在 `pinned`。
- 检索：`KbFilter::resolve` 把请求的知识库 ID 解析为“自有来源”+“资料池成员条件”，直接写进 Tantivy 查询（`source_kind` / `tag_filter` / `source_key`），范围外条目不会占用召回名额；向量路径搜索同一组目录后用同一条件过滤。命中资料池条目时，`KbFilter::scope_hits` 把 `kbId` 和 `kb://` 引用改写为第一个包含它的已绑定知识库，Agent 看到的引用永远指向它被授权的库。只有直接传入资料池 ID（桌面全局搜索）时才把整个资料池当作自有来源。
- 读取：`KnowledgeStore::locate_source(kb, src)` 返回条目的物理位置（自有目录或资料池），`resolve_ref`、`kb get`、`kb read` 都先定位再读，引用保持绑定的知识库。范围缩小后，旧引用如实返回 `KB_NOT_FOUND`。
- 索引 schema 未升级：`source_kind` 只是多了一个取值 `record`，而启动时本就从 Store 重建基线。

### 知识流与桌面命令

`KnowledgeStore::stream` 合并资料池与所有用户知识库的来源（Wiki 页除外），按 `occurredAtMs` 倒序，游标为 `<occurredAtMs>:<sourceId>`，每页 1–50 条，可按 `feed` 或 `kbId` 过滤。导入的旧来源没有 `provenance`，feed 记为 `imported`，时间取 `source.json` 的修改时间。P0 每次请求扫描磁盘，不维护缓存；条目上千后再加 Store 内的派生目录。

新增仅限桌面的 Tauri 命令（不进 Management API / CLI）：`cmd_kb_stream`、`cmd_kb_list_feeds`、`cmd_kb_set_feed_enabled`、`cmd_kb_set_scope_rules`、`cmd_kb_pin_source`、`cmd_kb_unpin_source`、`cmd_kb_dismiss_library_source`。`knowledge:changed` 新增 `kind: "stream"` / `"feeds"`，载荷仍然只有 ID。

前端（设计方案 A）：`KnowledgeHome` 的落地页改为 `KnowledgeStream`，左栏是数据源过滤与知识库列表，主栏按天分组；点击记录条目经 `CUSTOM_EVENTS.OPEN_RECORD` 交给 App 打开记录 Tab，点击导入资料进入其知识库详情。资料池条目的更多菜单提供“加入 / 移出知识库”和“从资料池移除”（需确认）。知识库设置页新增“包含的数据源”开关。知识库的删除只在详情页设置中。
