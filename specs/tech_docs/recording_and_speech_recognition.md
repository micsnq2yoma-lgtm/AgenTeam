# 录音与云转写

录音来源、权限、播放与人工纠错的用户操作见[录音设计](../design/records_and_recording.md)。

## 采集与归档

RecordingManager 持有应用唯一录音槽、媒体时钟、来源权限、暂停、恢复与停止。RecordStore 持久化音频、笔记、重点、文稿版本与人工纠错。录音和回放可离线进行。采集期间显示音轨及控制状态，现场笔记始终随 Record 保存。

- Launcher 的 Chat/Record mode 共用输入主区域；text/audio Record 进入同一个任务中心列表。文字创建仍写 `RecordStore`，开始录音必须先取得 `RecordingManager` 唯一采集槽。
- audio Record detail 是单实例顶部 Tab。同一 `recordId` 只聚焦，不重复打开；持久 Tab snapshot 只保存 `id/view/recordId/title`，恢复前用 `RecordStore.get` 验证。Record 不存在时同一 Tab 退回 Record 列表；Tab 不拥有 Session/Sidecar，也不持久化录音 snapshot、播放 seek 或电平。
- active recording 的 pause/resume/stop、笔记与 Mark 都在详情页完成。待提交笔记在关闭 Tab、退出 App、安装更新重启前必须先 flush；失败则阻止该关闭动作，不能把输入框当持久 authority。
- 录音接纳后由 `RecordingManager` 独立持有 wake lock；获取失败不阻止录音，但 snapshot 与 lifecycle 保留 `RECORDING_WAKE_LOCK_UNAVAILABLE`，Record Detail 显示非阻塞警告。它只防止 idle sleep，不承诺合盖、用户主动睡眠、OS 强制休眠或断电期间继续采集。
- audio Record 结束保存后，`RecordStore` 在 Record 根目录生成唯一的 `content.md` 当前态文稿，包含元数据、当前 speaker projection、转写、现场笔记与重点 Mark。它是可重建的派生 artifact：最终转写、diarization、speaker override、metadata 或 timeline 变化后原子覆盖刷新；录音中不生成，损坏或缺失时由 AI 讨论接纳入口按当前 Record revision 重建。Renderer、Session 与 TaskStore 都不维护第二份副本。AI 讨论仍以该文稿为主；`RecordStore` 同时返回经 artifact inventory 验证的实际音轨绝对路径，仅供 Agent 需要时核对原始声音。
- 托盘只消费 `RecordingManager` projection：录音中 icon 增加状态圆点，菜单出现“正在录音...”，点击打开 exact Record Tab。托盘不拥有录音状态或导航 history。
- SearchEngine 复用现有 Tantivy + jieba 建立 Record index；`RecordStore` change broadcast 驱动 upsert/delete，搜索按 `record_id` 合并 title/content/tag/transcript/speaker 命中，每个 Record 最多返回一项。

## 外部录音来源

Plaud 录音连接器把 Plaud 账号里录音的摘要与转写导入为 **text Record**（`RecordStore::import_text`，`created_at` 取录音时间），不导入音频，也不走 RecordingManager 或云转写。导入后与手写的 text Record 完全一样；用户编辑过的不会被同步覆盖，删除后不会再导入。见 [Plaud 录音连接器](./plaud_connector.md)。

## 进入知识库

所有 Record（本机录音、文字记录、Plaud 导入）都由知识库的 `RecordProjector` 只读投影进资料池：文字记录取正文，录音记录取转写与笔记，没有转写的录音暂不投影。Record 的修改和删除自动跟随；投影从不回写 Record。Agent 只有在其知识库范围包含“录音与记录”或单条加入时才能检索到。见 [知识库](./knowledge_base.md) 的 K22 章节。

## 云转写任务

归档完成后，已同意上传并已登录的用户可以通过团队 Hub 转写。首次使用时，详情页说明上传范围；取消同意不影响已保存的录音。Record 的多轨音频使用共享时间线混成单个声道上传。附件转写接受受支持的单个 Workspace 音频文件。客户端复用现有 Hub 账号和刷新流程，Renderer 只读状态，厂商配置和密钥由 Hub 持有。

客户端先保存本次请求的幂等键再上传。拿到 Hub 任务 ID 后保存并继续轮询。断网、额度用尽、厂商失败时保留原音频和历史文稿；进入终态后可通过详情检查状态、重新转写或取消。Hub 成功结算后才计入成员已用分钟数。任务完成后，服务端释放临时音频，未主动删除的结果保留 24 小时。

## 历史版本与说话人

每次成功转写生成新的版本。当前任务的匿名说话人只在该版本内有效。人工改名、合并和调整段落归属由 RecordStore 保存；可映射的时间线锚点继续生效，无法映射的显示“需要重新确认”。历史实时片段、旧版来源与模型版本属于已发布文稿的来源信息，仍可读取和导出。升级时中断的本地任务显示“本地识别已移除，请重新转写”。

## 附件与 OCR

Workspace 附件使用 `agenteam speech`，任务与创建它的 Session 和 Workspace 绑定。支持的格式、选项与恢复方法见 `agenteam speech transcribe --help`。文档转换和 OCR 继续使用原有 Document Worker 与文档资源。

## Record CLI 读取与删除

`agenteam record get <id>` 经 Management API 与 RecordStore 读取完整 Record；`agenteam record delete <id>` 先取消对应 speech job，再由 RecordStore 删除，发布既有变更事件并记录 CliAgent 埋点。list/create/get/delete 与桌面共用 Store，CLI 不直接读写 Record 目录。

Speech 取消结算所有匹配 job，但只更新 Audio Record 的转录/人物投影。Text Record 没有音频处理状态，桌面与 CLI 的共享删除 preflight 不修改它。
