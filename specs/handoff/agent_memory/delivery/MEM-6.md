# MEM-6 画像切权与恢复

以 b73a232a9 为基线。KnowledgeStore 在存储锁内接管画像。主窗口通过 Tauri 的 memory_profiles 读取与处理提议和冲突，CLI 只能提议。旧的 profile_sync 模块和启动入口已移除。三个旧脚本仅保留失败出口，阻止旧提示沿用旧参数。系统技能版本为 101。

## 存储与受众

- L0 只来自 profile/USER.md。projects.json 的 teamHomePath 优先于 path，仅纳入应用 projects 或 teams 下登记的一级托管目录中原有的 .claude/rules/03-USER.md。忽略业务挂载目录和未登记目录。团队原稿与 L0 是不同受众，绝不以登记顺序选全局源。
- 私有区域为 knowledge/memory 下的 profiles、profile-backups、profile-receipts。均不登记为库来源，不进规则发现、全文检索或同步。备份按身份和内容 SHA-256 定位。隐私处理优先，合规原字节保留，命中硬过滤或联系方式的部分只保留占位符，不能回滚出敏感明文。
- L0 由宿主注入一次，团队文件投影去除与全局相同的行。原生 Claude 发现同目录规则，双目录下由宿主补入。禁读时剥离 L0，独占目录保留空文件以便恢复。sharedTeamRules 为真表示规则由团队共享，无法辨明主体时宿主按权限交集注入。
- 仅逻辑只读。Rust 写前重新校验完整文件哈希并持久化预期哈希，重启核对已完成替换。宿主发现回执不符时拒绝注入，下一次 Rust 盘点记录冲突。原生 CLI 在宿主之外直接发现工作区文件，不受宿主文本过滤控制。
- 仅主窗口调用 memory_profiles，参数为 {request:{}}。profiles 返回 identity、version、expected、conflict、body、external、global、sharedTeamRules、rolledBack。proposals 返回待确认章节。每次操作使用最新 identity、version、expected。approve 另传 section、operationId，重新核验来源和队列版本。keep 保留 App 稿，accept 接受外改，merge 另传合并后的 text。外改先备份，若再次变化必须重读。本次提供 IPC，设置界面由 MEM-8 接入。

## 逐文件回滚演练

1. 停止编辑和旧版本进程，保留当前二进制，不降级到带旧同步的版本。在桌面主窗口调用 memory_profiles({request:{}}) 盘点。先处理 conflict 并复读，每个目标以最新响应为准。
2. 先选 global，再逐一选择团队，调用 memory_profiles({request:{action:"rollback",identity,version,expected}})。每次只恢复一个已有原件的文件。没有原件、权限禁读或快照损坏时停止，不从别的团队复制。确认 rolledBack 为真，并将文件 SHA-256 与 profiles 中 original 指向的私有快照内容摘要比对。
3. 重开应用后复读检查。恢复期间不重新启用 profile_sync。需要重新投影时按最新回执调用 action 为 resume 的同一接口。任何失败均先复读，禁止盲重试覆盖。
4. Windows 临时目录演练用例 profile_preserves_free_text_detects_forged_headers_and_restores_each_file。先比对含 CRLF 和中文的原稿，再伪造头与正文，拒绝旧回执，保留 App 并验证备份不在 rules。接受含邮箱的外改后验证已脱敏，逐一恢复 L0 与团队，再次盘点并逐字节比较两份原件。
