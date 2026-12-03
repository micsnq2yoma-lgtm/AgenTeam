# 方案：连接器目录（一键连接第三方服务）

> 2026-12-03：用户已按推荐确认 §6 的 1–4 项；第 5 项（Hub 团队策略）暂不做。第一批内置插件市场已按 §7 实现。本文合并了对 Paperclip 开源仓库的代码级通读结论（`paperclipai/paperclip`，读取时的提交为 `4363be6`，MIT 许可）。

## 1. 目标

在设置里提供一个"连接"目录：搜索或浏览，点"连接"，完成授权，选择给哪些 Agent 用，就结束了。Agent 在对话里直接用对应的工具。

非目标：
- 不引入新的插件运行时；
- 不替用户托管第三方 token；
- 不做第二套 MCP 体系。

## 2. Paperclip 通读结论

### 2.1 可以直接复用（MIT，保留版权声明）

| 资产 | 位置 | 价值 |
|---|---|---|
| **113 份连接器定义** | `packages/shared/src/app-definitions/*.json` | 每份写明：远程 MCP 地址、授权方式（OAuth / API key / 无）、OAuth 端点与建议 scope、风险等级 S1–S4、必须的资源过滤、设置说明、官方控制台链接。其中 **57 个**支持 MCP 标准 OAuth 加动态客户端注册（DCR），用户点一下就能授权，无需任何人事先申请，例如 Notion、Linear、Sentry、Cloudflare、Jira、Supabase、Stripe、Airtable、Miro、Monday、Todoist、Neon、Vercel 系的 Netlify 等；另有 33 个支持 API key |
| **定义字段规范** | `doc/connections/tracks/app-definition-reference.md`、`packages/shared/src/app-definitions.ts` | 字段含义和校验规则（slug 不可改名、URL 匹配防仿冒、scope 只列经过审核的、风险等级等） |
| **品牌图标** | `ui/public/brands/apps/`（156 个） | 来自 LobeHub icons，MIT 许可。商标仍属各厂商，只能用于标识对应服务 |
| **安全威胁模型与连接器上线矩阵** | `doc/connections/SECURITY-THREAT-MODEL.md`、`FIRST-30-MATRIX.md` | 可以直接作为我们的验收清单：连接、配置、授权、执行、撤销、审计、越权测试 |

### 2.2 借鉴设计、自己实现

- **凭据只有一个权威来源，Agent 不持有长期凭据。** token 和 key 只存在保险库里，配置、日志、Agent 可见的内容里只出现引用；运行时按次注入。
- **默认拒绝。** 新连接在明确授权给某个 Agent 之前，任何 Agent 都看不到它的工具。
- **工具按读 / 写 / 破坏性分级。** 新出现或发生变化的写工具先隔离，经人确认后才能用。
- **撤销立即生效、失败即关闭。** 凭据失效、连接停用、健康检查失败时，新的调用一律拦截。
- **外部内容不可信。** 第三方返回的内容可能带提示注入，不能借此扩大权限或绕过确认。
- **网络安全。** 永远拒绝链路本地地址（`169.254.0.0/16`、`fe80::/10`）；主机名解析一次并固定。
- **登录与连接分开。** 登录用的 token 不能拿来当资源 token。

### 2.3 不复用

- **网关与策略引擎、PostgreSQL 数据模型、公司 / 项目 / 任务等概念**：都依赖它自己的服务端，和 AgenTeam 的桌面端架构不匹配。
- **插件运行时**：原因见上一轮的讨论。
- **Paperclip Cloud 的授权代理（connect broker）**：
  - 这是它们自己托管的服务，不在开源范围内。
  - 它们自己的文档写明，**Google 一键授权只在 Paperclip Cloud 上提供**，自托管实例要用自己的 Google OAuth 应用。原因是 Google 的受限权限审核只覆盖它们自己的基础设施。
  - 结论和我们之前的判断一致：Gmail、Google Drive 这类服务的一键连接，需要以产品身份通过审核，这一步没法靠复用代码解决。

### 2.4 一个新事实

Google 已经提供官方托管的 Gmail MCP 服务（`gmailmcp.googleapis.com`，目前是 Developer Preview）。但读信和写草稿仍属于受限 scope，公开使用仍需通过 Google 审核。

## 3. AgenTeam 现状

- **MCP 预设**：`src/shared/config-types.ts` 的 `PRESET_MCP_SERVERS`，约 10 个，包括 GitHub（PAT）、Figma（本地）、高德、飞书、Tavily 等。
- **MCP OAuth 已具备**：`src/server/mcp-oauth/`，支持发现、动态客户端注册、PKCE、手动填 Client ID、后台刷新。
  - token 存在 `~/.agenteam/mcp_oauth_state.json`，文件权限 0600，**明文**。
- **API key / PAT**：存在 `config.json` 的 `mcpServerEnv`，**明文**。
- **按 Agent 启用**：Agent 配置里的 `mcpEnabledServers`，粒度是整个服务，不能细到单个工具。
- **授权头注入**：会话启动时由 `agent-session.ts`、`runtimes/antigravity.ts`、`admin-api.ts` 调用 `resolveAuthHeaders()` 注入。
- **权限确认**：内置 SDK 有 `canUseTool` 钩子，可以对写操作弹确认。
- **团队分发**：Hub 已经能下发团队技能，可以复用同样的思路下发团队连接器列表。

结论：一键连接的底层能力（DCR OAuth）**已经有了**，缺的是：目录数据、目录界面、凭据安全存储、工具分级。

## 4. 设计

### 4.1 目录数据

- **导入**：新增 `src/shared/connector-catalog/`，用一个导入脚本（`scripts/import-connector-catalog.mjs`，固定上游提交号）从 Paperclip 定义转换。
  - 只保留：`mcp_remote` + `oauth`（DCR 或用户自带 client）/ `api_key` / `none`；
  - 去掉 Paperclip 专有字段（`vercelConnect`、`paperclip_*` 授权策略、实验开关）；
  - 每个条目记录来源和上游提交号，文件头保留 MIT 声明，`THIRD_PARTY_NOTICES.md` 登记 Paperclip 和 LobeHub icons。
- **本地条目**：中国市场常用的服务由我们自己维护，字段格式相同。现有预设迁入同一目录，`PRESET_MCP_SERVERS` 只留作兼容读取。
  - 候选：飞书、高德、钉钉、语雀、Gitee 等，以有官方远程 MCP 的为准。
- **分批上线**：第一批只上线已经验证过授权流程的条目。每个条目在我们这边实测一次连接、列工具、调用、撤销后，才标为可用；没测过的显示"即将支持"，不提供无效按钮。

### 4.2 界面（设置 → 连接）

- 目录：搜索、分类、精选；卡片显示状态（未连接 / 已连接 / 需要重新授权 / 不可用及原因）。
- 连接流程：
  1. 点"连接"；
  2. DCR OAuth（复用 `mcp-oauth`），或填 API key；
  3. 健康检查，拉取工具列表；
  4. 选择授权给哪些 Agent（默认不授权任何 Agent）。
- 连接详情：工具列表及读 / 写分级、授权的 Agent、最近一次健康检查结果、断开连接（同时撤销远端授权并删除本地凭据）。
- 对话里：Agent 调用写工具时，沿用现有的权限确认交互。

### 4.3 凭据

- OAuth token、API key 改存**系统钥匙串**，与 Hub 账号的做法一致。配置文件里只留引用和非敏感元数据。
- 现有明文 token 和 key 在首次启动时迁入钥匙串，迁移成功后删除明文。
- 日志、错误信息、导出内容里不能出现凭据，需要有测试守护。
- 需要决定的是**由谁持有**（见 §6）。

### 4.4 工具分级与确认

- 目录条目带风险等级。连接后的工具按名称和描述规则，加上目录里的覆盖表，分为读 / 写 / 破坏性三级。
- 默认策略：读工具直接可用；写工具首次使用需确认（可以选"本会话内不再询问"）；破坏性工具每次都确认。
- 工具列表变化时（新增或签名改变的写工具），先隔离，在连接详情里提示用户确认。

### 4.5 Hub 团队策略（可选）

Hub 下发团队连接器策略，复用团队技能的同步和签名思路：
- 允许 / 禁止的条目；
- 推荐预装的条目；
- 团队自建的远程 MCP 条目。

Hub **不持有任何人的 token**，符合 Hub 的原则。

### 4.6 Google / Microsoft / Slack

| 方案 | 体验 | 成本 |
|---|---|---|
| A. 用户自带 OAuth 应用（填 Client ID / Secret） | 不是一键，需要按向导去对方控制台建应用 | 低，Paperclip 自托管版也是这么做的 |
| B. 以 AgenTeam 身份注册并通过审核，Hub 做授权中转 | 真正一键 | 高：Google 受限 scope 审核与安全评估每年复审，Microsoft 发布者验证，Slack 应用审核；Hub 要承担中转（token 只中转、不存储） |

建议先做 A，B 等用户量证明值得再做。邮箱继续走正在开发的邮件助手（IMAP），不依赖 Google 审核。

### 4.7 外部 Runtime（Claude Code / Codex）

把凭据写进外部 Runtime 的配置文件，等于让长期凭据离开钥匙串。Paperclip 的做法是让 Agent 连本地网关，由网关注入短期 token，但这是新的通信方式。

建议第一阶段：连接器只对内置 Runtime 生效，外部 Runtime 显示"暂不支持"；之后再单独讨论本地 MCP 代理。

## 5. 分阶段

| 阶段 | 内容 | 依赖 |
|---|---|---|
| C1 | 目录导入脚本与数据（第一批实测通过的 DCR / API key 条目）、设置 → 连接界面、按 Agent 授权（复用 `mcpEnabledServers`），只对内置 Runtime 生效 | 无 |
| C2 | 凭据迁入钥匙串，明文迁移 | C1 可并行；需要先定 §6-1 |
| C3 | 工具读 / 写分级、写操作确认、工具变化隔离 | C1 |
| C4 | 用户自带 OAuth 应用的向导：Google Workspace、Microsoft 365、Slack | C2 |
| C5（待定） | Hub 团队连接器策略；外部 Runtime 本地代理；Hub 授权中转（方案 B） | 各自单独讨论 |

每个阶段的验收沿用 Paperclip 的模板：连接、配置、授权、执行、撤销、审计，再加越权测试。具体用例在拆任务时写进 `tasks.md`。

## 6. 已定决策

1. **凭据由 Rust 持有**（系统钥匙串，与 Hub 账号一致）。属于 C2，需要新的跨进程读取路径，实现前单独评审接口；在此之前沿用 `mcp-oauth` 的本地 0600 文件。
2. **第一批上线范围**：Notion、Linear、Sentry、Cloudflare、Jira/Confluence、Supabase、Airtable、Todoist、Miro、Tavily，另保留现有预设（GitHub、飞书、高德、Figma）。
3. **Google / Microsoft / Slack 先走方案 A**（用户自带 OAuth 应用），暂不申请审核。
4. **第一阶段只支持内置 Runtime**。
5. **Hub 团队连接器策略（C5）暂不做。**

## 7. 第一批实现：内置插件市场（C1 的第一刀）

用户要求把连接器放进"设置 → 技能与工具 → 插件"，格式参考 Codex。

### 7.1 数据（Codex 插件格式）

位于 `src/renderer/plugin-marketplace/`：

- `.agents/plugins/marketplace.json`：市场索引，字段与 Codex 一致（`source.local`、`policy.installation`、`policy.authentication: ON_INSTALL`、`category`）。
- `plugins/<name>/.codex-plugin/plugin.json`：清单与 `interface` 展示信息（名称、简介、开发者、分类、官网 / 隐私 / 条款链接、示例提问、品牌色、logo）。
  - 本地化放在 `interface.localizations["zh-CN"]`，文档链接放在 `x-agenteam.docsURL`，这两项是我们的扩展。
- `plugins/<name>/.mcp.json`：一个 `type: http` 的远程 MCP 地址，不允许 headers / env / 凭据。
- `plugins/<name>/assets/logo.*`：来自 Lobe Icons（MIT，经 Paperclip 取得），许可随包放在 `legal/LOBE-ICONS-LICENSE.txt`。

文案由我们自己撰写，没有复制 Codex 或 Paperclip 的描述。`catalog.ts` 显式导入这些文件并逐条校验：只允许 https、URL 不带凭据 / 查询参数、清单名与索引一致。测试会检查磁盘目录、索引和导入列表三者一致。

### 7.2 安装为什么不写插件目录

内置 SDK 会自己连接插件 `.mcp.json` 里的服务，但**不会替插件里的远程 MCP 走 OAuth 授权**（`sdk.d.ts` 只暴露 `needs-auth` 状态），而 AgenTeam 的 `mcp-oauth` 只给 AgenTeam 自己配置的 MCP 注入授权头。所以第一批纯连接器插件安装时：

1. 把远程 MCP 写成一个普通的自定义 http MCP（id `plugin-<name>`，带 `marketplacePlugin` 标记），并在同一次加锁写盘里设为全局可用；手工配置过的同 id 服务不会被覆盖。
2. 立即调用现有的 `/api/mcp/oauth/start`（DCR + PKCE），在浏览器里授权。
3. 各工作区 / Agent 仍需在现有 MCP 菜单里单独开启（默认拒绝）。
4. 移除时先撤销 OAuth token，成功后再走现有的 MCP 删除级联；撤销失败则保留条目，方便重试。

没有新的进程、通信方式或状态 owner：配置仍由 config.json 的写入路径负责，授权仍由 `mcp-oauth` 负责。以后带 skills 的插件，再把 skills 部分交给现有的 Plugin Store 安装。

### 7.3 尚未完成

- **十个连接器还没有用真实账号走完授权**。元数据发现、动态注册和授权跳转已经在开发环境里用产品代码逐个验证通过，并修复了发现、`resource` 参数和撤销的客户端问题（见 [`HANDOFF.md`](./HANDOFF.md) §1）。登录后的列工具、调用、刷新、撤销交给协作者按 `HANDOFF.md` §2 验收；失败的条目改成 `installation: NOT_AVAILABLE`（界面显示"即将支持"）。
- 凭据仍在 `~/.agenteam/mcp_oauth_state.json`（0600，明文），等 C2 迁入钥匙串。
- 外部 Runtime 支持还没有做（C3 已完成，见 §8）。
- GitHub（官方远程 MCP 不支持动态注册）和 Figma（只允许白名单客户端）的 OAuth 不能直接一键授权，继续用现有预设（PAT / 本地）。

## 8. C3：工具分级、确认与隔离（已实现）

用户决策（2026-12-03）：

1. **完全代理模式下删除类工具仍每次确认。**
2. **IM 渠道放行读和写，只拒绝删除类。** 同样适用于 Agent 渠道、定时任务和后台子代理——它们都没有确认界面。
3. **基线在首次连接时自动建立（TOFU）**；之后新增或定义变化的写 / 删除类工具先隔离，在连接详情里确认。

与 §4.4 的差别：

- 写工具不再单独引入"首次确认"，沿用当前权限模式（自动模式和自定义模式下照常询问，可选"本会话始终允许"）；读工具只在自动模式直接放行。
- 没有做目录覆盖表：分级用服务端 annotations 加名称规则，名称里的删除类动词优先于 `readOnlyHint`。实测后若有误判，再在 `plugin.json` 的 `x-agenteam` 里加覆盖表。

实现位置与不变量见 `specs/tech_docs/sdk_canUseTool_guide.md`「插件市场连接器」。不新增进程、通信方式或状态 owner：基线存放在 config.json 中该连接器的条目上，由 Node 在 config 锁内写入；批准走 `POST /api/mcp/connector-tools/approve`。

已知限制：

- 指纹不含 input schema（SDK 的 MCP 状态里没有）。只改参数不改描述的工具不会被隔离。
- 会话内的工具快照在首次调用该连接器时建立；会话进行中服务端再改工具，要到下个 Query 才会重新比对。
- 只对内置 Runtime 生效，与 §6-4 一致。


## 9. C2：连接器凭据由 Rust 持有（C2a 已实现）

用户决定（2026-12-03）：凭据只放在系统钥匙串，由 Rust 持有；Node 通过一个只有 Sidecar 拿得到的独立凭据通道读写，复用管理 API。

**Owner 与存储**

- Rust `src-tauri/src/mcp_credentials.rs` 是 MCP 密钥的唯一持有者：钥匙串服务名 `AgenTeam.McpCredentials.v1`；钥匙串不可用时（例如无桌面会话的 Linux），回落到 Rust 独占的 0600 文件 `~/.agenteam/credentials/mcp_vault.json`。后端每个进程只探测一次。
- 键为 `mcp-oauth:<serverId>`（以及预留的 `mcp-env:<id>`），值是不超过 64KB 的扁平字符串表；写入空表即删除。
- Node `src/server/mcp-oauth/state-store.ts` 仍是 OAuth 状态的 owner，但 `mcp_oauth_state.json` 只保留元数据（过期时间、`hasRefreshToken`、revision、发现与注册信息）。`accessToken`、`refreshToken`、注册与手动配置的 `clientSecret` 都只在保险库里。
- 写入顺序：在状态锁内先写保险库、再写文件 revision；吊销时先清文件（凭据立刻视为缺失）、再删保险库。保险库不可用时写入失败，绝不回落到明文。

**凭据通道**

- Rust 每次启动 Sidecar 时生成 64 位十六进制能力令牌，只保留其 sha256；令牌经 stdin 写给 Sidecar（环境变量 `AGENTEAM_CREDENTIAL_CAPABILITY_STDIN=1` 只作为“去读 stdin”的信号），写完即关闭管道。
- Sidecar 在 `main()` 最开始读取并删除该信号，令牌只存在于内存，请求时放在 `X-AgenTeam-Credential-Capability` 头里，调用管理 API `/api/credentials/mcp/{get,put,delete}`。
- 不接受内部 CLI 令牌：Agent 的子进程（Bash、CLI、MCP）会继承它，而能力令牌既不在环境变量里，也不会被子进程继承。
- 没有管理端口的环境（单元 / 集成测试、无 Rust 壳的 `dev:server`）改用独立的 0600 文件 `mcp_oauth_secrets.json`；正式版永远走 Rust。

**迁移**

- 读取时迁移：`hydrateServerState()` 发现文件里还有明文就在写锁内移入保险库并清除明文。文件中残留的明文优先于保险库：当前写入方总会清除明文，所以明文只可能来自不认识保险库的旧版本，因此是最新值。
- Global Sidecar 的刷新调度器每轮扫描时顺带迁移尚未被访问过的条目，所以升级后无需用户操作。

**待做（C2b）**：把 `config.json` 里 `mcpServerEnv` 的 API Key 移到 `mcp-env:<id>`，并在构建 MCP 配置时注入。

## 10. C4：自带 OAuth 应用的连接器（已实现）

方案 A：Google 和 Slack 不提供动态客户端注册，一键授权又要求产品本身通过它们的应用审核，所以由用户在对方控制台创建 OAuth 应用，把 Client ID / Secret 填进 AgenTeam。复用现有的手动 OAuth 配置（`manualConfig`），Client Secret 经 C2 进入系统钥匙串。

**已核实的服务端事实**（2026-12-03 直接请求各端点的 OAuth 元数据得到）

| 连接器 | MCP 地址 | 授权服务器 | 备注 |
|---|---|---|---|
| Slack | `https://mcp.slack.com/mcp` | `slack.com/oauth/v2_user/authorize`、`slack.com/api/oauth.v2.user.access` | 机密客户端（`client_secret_post`），PKCE `S256`，无 `registration_endpoint` |
| Gmail | `https://gmailmcp.googleapis.com/mcp/v1` | `accounts.google.com` | 受保护资源元数据在 `/.well-known/oauth-protected-resource/mcp/v1` |
| Google Drive | `https://drivemcp.googleapis.com/mcp/v1` | 同上 | scope：`drive`、`drive.readonly`、`drive.file` |
| Google Calendar | `https://calendarmcp.googleapis.com/mcp/v1` | 同上 | |

端点由现有 `discoverOAuth` 从这些元数据里自动发现，所以目录里不写授权 / token 地址，只写 MCP 地址、默认 scope 和回调端口。

**目录与界面**

- `plugin.json` 的 `x-agenteam.ownOAuthApp = { consoleURL, callbackPort, clientSecretRequired, scopes }`，由 `catalog.ts` 校验（https 控制台地址、1024–65535 端口、scope 非空）。
- 回调地址固定为 `http://127.0.0.1:<callbackPort>/callback`（Slack、Google 都要求提前登记完全一致的地址）。Slack 用 53682，Google 三个共用 53683。
- 首次连接弹出向导（`OwnOAuthAppDialog`）：分步说明、显示可复制的回调地址、填 Client ID / Secret、可编辑 scope。默认只读 scope，写入需要用户自己追加。
- 凭据保存后，`/api/mcp/oauth/status` 返回 `hasManualConfig`，再次连接不再询问；`authorizeServer` 在没有传入凭据时用 `hydrateServerState` 取回已存的 Client ID 与钥匙串里的 secret。C3 的工具分级、删除类逐次确认对这些连接器同样生效。

**未做 / 待核实**

- **Microsoft 365 暂不提供**：实测 `mcp.svc.cloud.microsoft/admin` 是 Entra 管理员工具（登录授权指向 Microsoft Graph 的管理权限），不是 Outlook / Teams / OneDrive 的用户数据服务；没有找到可供第三方客户端使用的官方用户数据 MCP 端点。找到后按本节同样方式加一个条目即可。
- Slack 是否接受 `http://127.0.0.1` 形式的 Redirect URL、以及 Google「Web 应用」客户端对回环地址的处理，没有真实账号无法验证；验收时请用测试工作区 / 测试项目走一遍（HANDOFF §5 表格里记录）。若 Slack 拒绝 http 回调，需要改成自签 https 或应用内回调页，那是新的通信模式，先和用户讨论。
- Google 在「测试」状态下 refresh token 7 天过期，个人使用需要把同意屏幕发布为「生产」（自用无需审核，会显示未验证警告）。
