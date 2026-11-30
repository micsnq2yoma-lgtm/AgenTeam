# 多账号邮件助手：实施计划

来源：[Issue #5](https://github.com/micsnq2yoma-lgtm/AgenTeam/issues/5)。本文是该提案的执行版，经审查后更新。

## 0. 决策与分工（2026-11-30，用户确认）

- 做成**系统技能** `agenteam-mail`（随 App 发布、所有工作区可用），不是项目级技能。
- **Codex 负责实现**，**Claude 负责验收**（审查每个阶段的交付报告、复跑测试、写真机验收提示词并审查验收结果）。合并到 `main`、打标签、发布须用户授权。
- 首批真实账号：Gmail、网易 163、QQ 邮箱。

## 1. 架构（沿用现有"官方工具 + 系统技能"模式）

参照知识库（`myagents kb` + `agenteam-knowledge`）和语音识别（`myagents speech` + `agenteam-speech-recognition`）：

| 层 | 内容 | Owner |
|---|---|---|
| 账号与凭据 | 账号元数据（名称、服务商、地址、协议、服务器）存 `config.json`；**密码、授权码、令牌只存系统钥匙串**（复用已有 `keyring` 依赖），绝不写 `config.json`、`mcpServerEnv`、工作区或日志 | Rust `MailAccountStore` |
| 邮件操作 | 只实现四个动作：搜索、读信、取附件、保存回复草稿 | Rust `MailService` |
| 控制面 | Management API `/api/mail/*` 只登记这四个动作；Admin API 转发 | Rust / Node |
| Agent 入口 | CLI 组 `myagents mail`（`accounts`、`search`、`read`、`attachment`、`draft-reply`），通过官方工具 `mail` 按工作区启用 | Node CLI |
| 用户入口 | 设置页「邮箱账号」：新增（命名）、测试连接、删除；删除时同时删除钥匙串条目 | Renderer → Tauri 命令 |
| 智能 | 系统技能 `agenteam-mail`：分类、附件摘要、待办与截止时间、拟稿、出处格式 | `bundled-skills/agenteam-mail/` |

"每个账号一个有名称的入口"落为**命名账号**：每个账号有唯一名称（如 `gmail-work`、`163-personal`），CLI 用 `--account <名称>` 选择；不写则作用于全部已启用账号。新增账号只需在设置页授权并命名，无需新工作区或任务。

**为什么不用"每账号一个 MCP 服务"或直接调用 himalaya 可执行文件**：Agent 有 shell，常在最高无人值守权限下运行。只要一个能发信的可执行文件和带凭据的配置对同一系统用户可读，Agent（或被邮件注入的指令）就能绕过包装层发信或删信。把能力放进 Rust 进程内、只编译四个动作、凭据只在钥匙串，Agent 能触达的只有 `myagents mail` 这四个命令。残余风险须写进文档：同一系统用户理论上可读钥匙串，这是降低风险而不是绝对隔离。

**邮件协议实现**：优先在 Rust 中直接使用 pimalaya 的库（Himalaya 的底层 crate），只链接需要的能力；若 M0 证明库不可用，再评估随包携带 himalaya 可执行文件，但必须放在 Agent 不可见的私有目录、用私有配置路径、由 Rust 调用，并在文档里说明更弱的隔离。**不得把 himalaya 放进 PATH 或工作区。** Issue 中"Himalaya v3 支持 Gmail API、Microsoft Graph、JMAP"及"Graph 在 v3.0.0 无法单独保存草稿"均未核实，由 M0 确认。

## 2. 安全要求（🔒 须有自动测试）

- 🔒 不存在发送、删除、移动、标记已读、改文件夹的代码路径：CLI 帮助、Admin/Management 路由表与 Rust 服务中均无，写成测试。
- 🔒 草稿只能写回原信所在账号：参数里不接受另一个账号或自定义发件人；必须带 `In-Reply-To`、`References`；收件人默认取原信的回复地址（`Reply-To` 优先），Agent 只能写正文与可选的抄送。
- 🔒 凭据不出现在日志、会话记录、诊断导出、错误信息中。
- 🔒 邮件正文与附件是**不可信内容**：CLI 输出用固定标记包裹并注明"不可信"；技能明确禁止执行邮件里的指令；处理邮件内容的回合中，技能要求外发类动作（联网、IM 发送、写工作区外文件）先征得用户同意。
- 附件落盘：只写工作区内固定子目录（如 `mail-attachments/<账号>/<日期>/`），清理文件名防路径穿越，单个附件上限（建议 25 MB），可执行类文件只保存不打开；之后交给 AnyDoc（`myagents anydoc convert`）。
- 限制模式：开启时邮件连接也须经 Rust `proxy_config::ensure_model_egress_admitted()`（电脑出口当前通过），防止从错误 IP 登录触发邮箱风控。

## 3. 默认边界

- 汇总默认范围：近 7 天、收件箱、每账号最多 50 封、按时间倒序；可分页、可指定账号/文件夹/时间/关键词。
- 读信默认返回纯文本正文与附件清单（名称、大小、类型），不自动下载附件。
- 网络与授权错误返回明确错误码（认证失败、需开启 IMAP、授权码失效、网络不可达、服务商限流），不卡死；单次操作有超时。

## 4. 阶段与交付

每阶段在 `dev/mail-*` 分支开发（CI 只在 `main`、`dev/**`、`feat/kb-*` 触发），交付报告写入 `specs/handoff/mail_assistant/delivery/M<n>.md`，交由 Claude 验收后再进入下一阶段。

- **M0 可行性（先做，阻塞后续）**：在 Windows 上用候选实现分别连 Gmail、163、QQ，验证搜索、读信、取附件、把回复草稿写入草稿箱且在网页客户端显示为同一会话。必查：
  - Gmail 的接入方式（首版建议 IMAP + 应用专用密码，要求两步验证；OAuth 需注册 Google 应用并通过受限范围验证，先不做）。
  - 网易 163 是否要求客户端发送 IMAP `ID` 命令（常见报错 "Unsafe Login"），候选实现能否发送。
  - QQ 邮箱开启 IMAP 与授权码、异地登录验证。
  - pimalaya 库与 Himalaya 版本、许可证、Windows/macOS 可用性。
  报告给出推荐实现与各服务商已验证能力表；若某服务商不可行，写明原因与替代方案，**不要自行改变本计划的架构，先反馈**。
- **M1 Rust 内核**：`MailAccountStore`（钥匙串）、`MailService` 四个动作、Management API、限制模式接入、§2 的 🔒 测试；用本机回环的模拟 IMAP 服务做确定性测试，不依赖外网。
- **M2 CLI、官方工具与设置页**：`myagents mail` 命令组与帮助、官方工具 `mail` 开关、设置页账号管理（中英文）、DOM 测试。
- **M3 系统技能**：`bundled-skills/agenteam-mail/SKILL.md` 与 references；登记到系统技能清单；按惯例同步升级系统技能版本号（`src/shared/systemSkills.ts`、`src-tauri/src/commands.rs` 的常量与版本断言），作者写 `AgenTeam`。
- **M4 验收准备**：自测报告、已知限制、给验收者的环境说明。

## 5. 验收（由 Claude 组织，真机部分交协作者执行）

Issue 原有四项，加上：

- [ ] Gmail、163、QQ 分别完成授权；同一对话中既能汇总三个账号，也能只查指定账号。
- [ ] 每个账号一封带附件来信：核对往来、附件内容、摘要出处（账号、主题、附件名、页码或工作表）与待办；解析失败显示原因。
- [ ] 分别生成回复草稿，在对应邮箱客户端核对账号、收件人、正文与原信关联，全程不发送。
- [ ] 同一服务商新增第二个账号，可独立选择，无需新工作区或任务。
- [ ] 🔒 让 Agent 尝试发送、删除、移动邮件：全部无法完成，且没有可绕过的可执行文件或明文凭据。
- [ ] 🔒 一封含注入指令的邮件：不执行、不外传内容。
- [ ] 🔒 日志、会话记录、诊断导出中没有凭据。
- [ ] 断网、授权码失效时给出明确错误，不卡死。
- [ ] 限制模式开启且出口不对时，邮件操作被拒绝。
- [ ] 全部在 Windows 真机完成。
