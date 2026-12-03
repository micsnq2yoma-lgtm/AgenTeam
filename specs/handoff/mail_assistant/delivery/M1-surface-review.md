# M1 接入面方案审查意见（2026-12-03）

审查对象：`dev/mail-m1` 上的 `M1-surface-design.md`（`14b4cd12`），以及其后的 `d3f13e69`（真实邮箱修复）、`e7219ca9`（Gmail OAuth 测试模式）。

结论：**方案总体通过，可以按 §8 的顺序开始实现**，但下面标为“必须”的条件要一并落实。每条处理结果和验证证据写进 M1 交付报告。

## Q1–Q6 回答

### Q1 哪些 Session 可以调用：同意“只允许桌面 Session”，但判定条件要收紧，子 Agent 的限制要如实写明

- **判定条件（必须）**：
  - 现有 `SessionProcessSource.interactive` 的含义是 owner 里**存在** Tab 或 Companion，不能直接拿来用。IM Session 在桌面上被打开后，或者定时任务的 Session 同时被 Tab 持有时，这个字段同样为真。
  - 邮件路由改用新的判定：调用时这个 Sidecar 的 owner **全部**属于 `Tab`、`Companion` 或 `BackgroundCompletion`，并且至少有一个 `Tab` 或 `Companion`。
  - 只要还有 `Agent`（IM）、`Task`、`Goal` 任一 owner，就拒绝。
  - 同时检查 Session 本身的来源：IM 渠道创建的 Session，即使当前只由 Tab 持有，也拒绝。
  - 判定在每次请求时、在 `SidecarManager` 锁内完成，不缓存。
- **子 Agent（如实写明，不要写成已限制）**：子 Agent 与父 Agent 在同一个 Sidecar 进程里执行命令，Management API 看到的身份完全相同，Rust 侧无法区分。不要在文档或测试名里声称“子 Agent 被拒绝”。这条靠技能硬规则约束，并列入已知限制。
- **测试（必须）**：
  - Tab 单独持有时放行。
  - Tab + Task、Tab + Agent、Tab + Goal、只有 Agent、只有 Task 时拒绝。
  - IM 来源 Session 被 Tab 打开时拒绝。
  - 拒绝时统一返回 `MAIL_SESSION_REQUIRED`。

### Q2 官方工具 `mail` 默认开还是关：同意默认关，按工作区开启；开关必须在服务端生效

- 同意默认关闭。
- **开关必须在服务端生效（必须）**：Agent 有 shell，可以绕过 CLI，直接带 `sidecarId` 调用 Admin API。所以“工具关闭”不能只靠隐藏 CLI 命令组。Rust 的邮件路由要按调用者的工作区读取该工具的启用状态，关闭时返回固定错误码（例如 `MAIL_TOOL_DISABLED`）。
- 测试覆盖“工具关闭时直接调用路由被拒绝”。

### Q3 附件落盘位置：同意 `<工作区>/agenteam_files/mail-attachments/<账号>/<yyyymmdd>/`

补充要求：

- 目录用现有的 `workspace_files::path_safety::ensure_workspace_directory_no_follow` 创建，跟语音输出走同一条防符号链接的路径。不要另写一套路径拼接。
- 账号名进入路径前做文件名清理，与附件文件名用同一个函数。日期取**保存时的本地日期**，并在文档里写明。
- 同名文件不覆盖，追加 `-2`、`-3` 等后缀。返回实际路径和 SHA-256。
- 可执行类文件只保存：不设置执行位，不打开，返回结果里标注 `executable: true`。

### Q4 搜索的文件夹是否限定白名单：同意不设白名单；但草稿箱不能写死，读写都要防止 UID 张冠李戴

- 同意读取一律 `EXAMINE`，名称严格校验（长度上限、无控制字符、无 `*` / `%` 通配符）。默认只搜 `INBOX`。
- **草稿箱靠服务器标记发现，不能写死（必须）**：
  - `provider.rs` 把 Gmail 草稿箱写死为 `[Gmail]/Drafts`。部分地区的 Gmail 系统文件夹前缀是 `[Google Mail]`，文件夹名也可能随账号语言变化，写死会把草稿写进不存在的文件夹，或者直接失败。
  - 改为先用 `LIST` 的 SPECIAL-USE `\Drafts` 标记（RFC 6154）找到草稿箱。服务器没有这个标记时，再退回服务商常量，并确认该文件夹确实存在。两者都找不到就返回 `drafts_mailbox_not_found`。
  - **永远不创建文件夹**（`CREATE` 不进入客户端动词白名单）。
  - 163 和 QQ 也走同一逻辑，真机验收时记录三家实际发现的草稿箱名称。
- **UIDVALIDITY（建议，草稿相关的部分视为必须）**：搜索结果带上文件夹的 `UIDVALIDITY`。`read`、`attachment`、`draft-reply` 请求要求回传这个值，不一致就返回 `message_not_found`。否则服务器重建索引后，同一个 UID 可能指向另一封信，草稿就会回复错人。

### Q5 Gmail OAuth 客户端由谁提供：同意用户自己注册，产品不内置任何 Google 客户端

- 同意。客户端 ID 存 `config.json`，密钥和令牌存钥匙串，这个做法正确。
- **流程问题**：方案写着“审查通过后才动手”，但 `e7219ca9` 已经在审查前实现了 OAuth；PLAN 的 M0 也写明 Gmail 首版用应用专用密码，OAuth“先不做”。这次追认保留该实现，条件如下：
  - Gmail 的**默认、主推路径仍是应用专用密码**。OAuth 作为可选的高级方式，放在设置页的“高级”入口。
  - 文档写明 `https://mail.google.com/` 属于 Google 的受限范围；用户必须把自己加为测试用户；授权页会显示“未验证的应用”。
  - 把 `M1-surface-design.md` 的状态行改成实际情况（“Gmail OAuth 已实现，未经真实 Google 验证”）。
- 之后新增通信面仍然先审后做。

### Q6 测试模式每 7 天需要重新授权：接受，并且这正是 OAuth 不该作为默认路径的原因

- Google 的规则是：用户类型为“外部”、发布状态为“测试”的项目，签发的刷新令牌 7 天后失效。个人 Gmail 无法避开这条限制。
- 接受每周重新授权，前提是 OAuth 只是可选路径（见 Q5）。应用专用密码没有这个问题。
- 设置页要求：
  - 显示上次授权时间和预计失效日期（授权时间 + 7 天）。
  - 刷新失败（`invalid_grant`）时，在账号上显示“需要重新授权”。
  - **不在后台自动弹出浏览器**，只在用户点击“重新授权”后发起。
  - Agent 调用时返回 `credential_invalid`，技能应提示用户去设置页重新授权。
- Google Workspace 组织账号可以把项目设为“内部”用户类型，不受 7 天限制。文档里提一句即可，不需要专门实现。

## 其他意见

| # | 级别 | 内容 |
|---|---|---|
| R1 | 必须 | 系统技能版本号：`main` 当前是 `"87"`（能力目录与云转写已合并）。`agenteam-mail` 合并前 rebase 到最新 `main`，在 87 之上加一（TS 与 Rust 同步）。不要按 `dev/mail-m1` 分出时的旧值计算。 |
| R2 | 小修 | 方案 §3.1 已使用 `agenteam mail`；PLAN.md 仍写 `myagents mail`、`myagents anydoc`，一并改为现行的 `agenteam`。 |
| R3 | 建议 | §2.3 的 64 KiB 请求体上限不够装下 10 万字符的中文草稿：UTF-8 约 300 KB，再经 JSON 转义可能更大。二者取一致：请求体上限按正文上限计算（例如 512 KiB），或者把正文上限改为字节数。 |
| R4 | 建议 | `--body-file` 由 Node CLI 读取后放进请求体发送，不把路径传给 Rust。文件大小在 CLI 端先检查一次，Rust 端仍做权威检查。 |
| R5 | 记录 | 子 Agent 无法在服务端区分（见 Q1），与“同一系统用户理论上可读钥匙串”一起列入已知限制。 |

## 交付时的检查

- Q1–Q6 的条件和 R1–R4 逐条写出处理结果和证据（提交、CI 链接）。
- `dev/mail-m1` CI 全绿，不跳过、不放宽测试。
- 合并到 `main` 由用户授权。
