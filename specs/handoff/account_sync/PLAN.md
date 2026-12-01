# 规划：AgenTeam 账号登录与跨设备对话同步

> 状态：**用户已对第 6 节做出决定，见第 10 节**（前置条件和服务器配置也在第 10 节）。第 9 节为竞品调研。决定之后再拆成阶段任务交给 Gemini 执行（沿用前几次的 HANDOFF 流程）。
> 依据：AgenTeam main `2b14314`；上游 [hAcKlyc/MyAgents](https://github.com/hAcKlyc/MyAgents) main `3ec20da`（0.5.18）。

## 1. 先说结论

1. **上游的账号功能不能直接搬过来。**
   - 上游账号的服务端在另一个仓库（`MyAgents_space`，Cloudflare Workers + D1/R2/KV），**没有公开**。AgenTeam 拿到的只是客户端，没有服务器可连。
   - **上游的账号并不同步对话记录。** 它的用途是两个：AgentNet（同一账号下、在线设备之间实时调用 Agent，端到端加密，目标设备必须在线，不支持离线排队）和 Space 协作空间（Issue、目标、共享 Skill / 工具）。
   - AgenTeam 已经移除了 Space（`specs/tech_docs/space_cloud.md` 标为历史文档），AgentNet 也改成了自建的 MyAgents-Agenthub + 设备凭据，不依赖用户账号。
2. 所以"账号 + 对话同步"对 AgenTeam 来说是**新能力**。主要工作量在**服务端**和**同步引擎**，登录界面只占一小部分。
3. 上游客户端里真正值得复用的，是**登录流程和凭据管理的设计**（第 3 节）。这些规则是上游踩过坑后定下来的，应当照搬。

## 2. AgenTeam 现状（与本功能相关）

| 事实 | 现状 | 位置 |
|---|---|---|
| 账号 / 登录 | **没有**（Space 账号代码和 `features/account` 已删除） | — |
| 设备 ID | 有：`~/.agenteam/device_id`，在文件锁内生成 | `src-tauri/src/device_identity.rs` |
| 系统钥匙串 | 有：AgentNet 的设备私钥存在 OS 凭据库（`KeyScope`） | `src-tauri/src/agent_network/crypto.rs` |
| 跨设备通信 | 有：自建 AgentNet，在线设备之间实时调用、回传结果；**不搬运历史** | `specs/tech_docs/agent_network.md` |
| 会话列表 | `sessions.json`（标题、项目、时间、收藏、置顶、标签等） | Node SessionStore 是权威 |
| 产品历史 | V2：`sessions-v2/<id>.jsonl`（后台 writer，带 revision）；旧会话是 V1 `sessions/<id>.jsonl` | `specs/tech_docs/session_transcript_v2.md` |
| 运行时自己的状态 | Claude Agent SDK、DSH、Codex / Claude Code 各有原生存储，和产品历史分开 | `multi_agent_runtime.md` |
| Rust 读取历史 | 已有历史读取器和搜索索引 | `session_transcript.rs`、`search/` |

## 3. 从上游复用什么

上游的桌面登录（`src/renderer/hooks/useMyAgentsLogin.ts`、`src-tauri/src/space_cloud.rs`）：
- **设备授权式登录**：App 调 `POST /api/auth/desktop/start` 拿到一次性 token 和 `authorizationUrl` → 用系统浏览器打开（用户在网页上登录 / 授权）→ App 每 3 秒 `GET /api/auth/desktop/poll?token=` → 拿到 `sessionToken` 后 `POST /api/auth/desktop/ack`。10 分钟超时，窗口回到前台时立即再查一次。好处是 App 内不处理密码，网页侧可以接任意登录方式（邮箱验证码、GitHub、微信等）。
- **凭据三态**：未登录（没有凭据文件）/ 已登录（持有 token）/ 需要重新登录（只保留被失效的 `sessionBindingId`，不残留 token）。
- **只有用户 session 的 401 能把状态打成"需要重新登录"**；403、429、服务端错误不清除登录。
- **防迟到写回**：失效 / 刷新 / 登录的写回都在文件锁内比较发起请求时的 `sessionBindingId`，旧账号的迟到响应不能覆盖新登录。
- **Renderer 不持有 token**，所有云请求都由 Rust `reqwest` 发出，并统一带上客户端版本、设备 ID、平台等请求头；日志只记录脱敏信息。
- 账号变化时，Rust 发一个**不带正文的** `account:changed` 事件，Renderer 重新读取；**切换账号时先清空旧账号的缓存**，再拉新数据。

**要改进的一点**：上游把 token 明文存在数据目录的 `session.json` 里。AgenTeam 已经有 OS 钥匙串的封装，账号 token 应当放进钥匙串，文件里只放非秘密的状态。

## 4. 同步什么：分层，先易后难

| 层 | 内容 | 难度 | 建议 |
|---|---|---|---|
| L1 会话元数据 | 标题、所属项目、时间、收藏、置顶、标签、来源设备 | 低 | **第一批做** |
| L2 历史只读同步 | V2 产品历史 `sessions-v2/<id>.jsonl` | 中 | **第一批做**：在另一台设备上能浏览、搜索、导出，但不能直接继续 |
| L3 在另一台设备上继续对话 | 需要运行时的原生状态 + 工作区路径映射 + 工具产生的本地文件 | **很高** | 不做"原样恢复"，改成"**基于同步历史在本机开一个新会话**"（把历史整理成上下文带过去），或者用已有的 AgentNet 把任务交回原设备执行 |
| L4 配置 / Agent / Skill / MCP 同步 | config.json、工作区模板等 | 高，而且含 API Key 等密钥 | 另外立项，密钥不能明文同步 |

为什么 L3 不做原样恢复：
- 每种运行时的原生状态格式不同，而且里面有本机绝对路径（工作区、附件、工具产物）。
- Codex / Claude Code 这类外部运行时的会话存在它们自己的目录里，AgenTeam 不拥有。
- 两台设备的操作系统和路径布局可能不一样（Windows / macOS）。
- 一旦两台设备同时往同一个会话里写，就要处理冲突和分叉。

V1 旧格式会话：只同步元数据（L1），历史不同步，或者以后再单独做只读转换。

## 5. 架构草案（需要按 CLAUDE.md 先和用户确认）

这是**新的状态 owner + 新的对外通信方式**，按项目规则必须先讨论确定再动手。

### 5.1 职责划分
| 事实 | Owner |
|---|---|
| 账号凭据、登录 / 退出、设备登记 | 新的 Rust 模块 `account`（token 在 OS 钥匙串，文件里只放非秘密状态） |
| 上传 / 下载、游标、重试、退避 | 新的 Rust 模块 `history_sync`，App 进程级，不属于 Tab 或 Session Sidecar |
| 本机会话和历史 | **仍然是现有的 SessionStore / V2 writer**，同步只读取已经提交的内容，**不能反过来写本机权威数据** |
| 其他设备同步来的会话 | 单独的只读副本目录（例如 `~/.agenteam/synced/<accountId>/<deviceId>/`），和本机数据分开存放，切换账号时整体隔离 |
| 界面 | 侧栏账号入口、同步状态、"其他设备"的只读会话分组；Renderer 不持有 token |

### 5.2 同步模型
- **每个会话只有一个写入方**：在哪台设备上运行，就由哪台设备上传；其他设备只读。这样不需要做冲突合并（CRDT）。
- 历史按会话做**追加式上传**：以 `(sessionId, revision)` 为单位，幂等、可断点续传；服务端只存数据块，按游标拉取。
- 元数据里会被多台设备修改的字段（收藏、置顶、标签、标题），用服务端 revision 做比较交换（CAS），冲突时以服务端为准。
- 删除用墓碑传播：删除会话会同步到其他设备，副本也一起删掉。
- 只同步**已经落盘**的内容，不同步正在流式输出的半截内容。

### 5.3 隐私与加密（需要决定）
对话里常有代码、文件内容，甚至密钥。两种做法：
- **端到端加密（推荐）**：服务端只存密文，看不到内容。代价：新设备需要已登录的设备批准，或者使用恢复密钥；所有设备都丢了又没有恢复密钥，历史就找不回来；服务端无法帮你搜索。
- **仅服务端静态加密**：实现简单，服务端能读到内容，可以做网页端查看和服务端搜索。代价：要信任服务器运营者。

### 5.4 服务端选型（需要决定）
| 方案 | 说明 | 优点 | 缺点 |
|---|---|---|---|
| A. 自建云服务 | 例如 Cloudflare Workers + D1 + R2（和上游同类），或任意 VPS + Postgres + 对象存储 | 完全可控，可以做成产品服务 | 要运维；面向国内用户还涉及备案和个人信息合规 |
| B. 扩展已有的自建 Agenthub | Agenthub 已经负责 AgentNet 的身份签发和设备登记 | 复用信任根，用户可以自己部署，和"自建"路线一致 | Agenthub 在另一个仓库，需要确认是否可改，并加入存储服务 |
| C. 托管 BaaS | 例如 Supabase（登录 + 数据库 + 存储） | 上线最快 | 绑定平台；国内访问不稳定 |
| D. 不做账号，只用网盘同步 | iCloud / 坚果云 / WebDAV 同步部分目录 | 最便宜 | 多台设备同时写会损坏文件、锁失效；**不推荐作为主方案** |

登录方式建议走标准 OIDC（GitHub / Google / 邮箱验证码，国内可加微信），**不要自己做密码体系**；客户端统一用第 3 节的设备授权流程。

## 6. 需要用户决定的问题
1. **服务端怎么来**：A 自建云服务 / B 扩展自建 Agenthub / C 托管 BaaS？是只给自己用，还是要做成提供给其他用户的服务？
2. **同步范围**：是否同意先做 L1 + L2（元数据 + 只读历史），L3 用"基于历史开新会话"代替原样恢复？
3. **加密方式**：端到端加密，还是服务端静态加密？
4. **登录方式**：支持哪些（邮箱 / GitHub / Google / 微信）？
5. **AgentNet**：要不要以后把 AgentNet 的身份并到这个账号下（上游就是这样做的），还是继续保持独立的自建网络？

## 7. 分阶段路线（决定后再细化）
| 阶段 | 内容 | 验收要点 |
|---|---|---|
| P0 | 定方案：服务端、加密、登录方式；补 `specs/ARCHITECTURE.md` 和新的 `specs/tech_docs/account_sync.md`；定 API 契约 | 用户确认 |
| P1 | 服务端最小版（登录、设备、元数据接口）+ 桌面账号：登录 / 退出 / 资料 / 设备列表，凭据三态和防迟到写回 | 登录、退出、换账号、token 失效、断网都正确；token 不出现在 Renderer 和日志里 |
| P2 | L1 元数据同步 | 两台设备看到一致的会话列表；收藏 / 标签冲突按服务端为准；删除能传播 |
| P3 | L2 历史只读同步（以及端到端加密，如果选了） | 另一台设备能浏览、搜索同步来的会话；断点续传；大会话不卡界面；切换账号不串数据 |
| P4 | "在本机继续"：基于同步历史开新会话 | 新会话能看到原对话的要点，并在本机运行时正常执行 |
| P5（可选） | AgentNet 身份并入账号；配置同步（不含密钥） | 另行立项 |

每个阶段沿用之前的协作方式：Claude 写 HANDOFF 和审查，Gemini 实现和本机验收。P1 涉及 Rust、Node、Renderer 和一个新的服务端仓库，其中服务端的部署方式取决于第 6 节的决定。

## 8. 主要风险
- **存储成本和体积**：长会话的历史可能有几 MB，工具输出更大；需要设置单会话 / 单账号的上限，并定好附件的处理策略（第一版建议不同步附件）。
- **数据合规**：面向国内用户的服务涉及备案和个人信息保护；如果服务器在境外，还涉及数据出境。
- **外部运行时会话**：要确认 Codex / Claude Code 的会话在产品历史 V2 里是否完整；如果不完整，只读同步看到的内容会缺失。
- **切换账号和多环境**：所有缓存、副本、游标都必须按账号隔离（上游在这方面有现成的规则）。
- **开源许可**：客户端是 AGPL；服务端要不要开源、采用什么许可，需要单独决定。

## 9. 竞品调研（2026-12）

### 9.1 各家做法
| 产品 | 账号 / 同步方式 | 跨设备继续对话 | 加密 | 对我们的启示 |
|---|---|---|---|---|
| **Warp**（终端 + 本地 Agent） | 默认只存本机；在 Settings > Privacy 里**手动开启**"把 AI 对话存到云端"后，每次交互后自动同步；企业管理员可以统一关闭 | 在另一台机器打开同一对话，**两边从同一个快照各自独立继续**，不实时互通；继续别人分享的对话会**分叉**出新对话 | 文档未写端到端 | **和我们的"单写入方 + 基于历史开新会话"思路几乎一致**，可以直接借鉴交互 |
| **Cursor**（IDE Agent） | 本机对话**至今不支持跨设备同步**，官方只说"在关注中"；变通办法是把本地 Agent 转成云端 Agent | 只能转成云端 Agent（在云端环境 + 仓库里运行，不在本机） | — | 本地 Agent 的历史同步确实难，连头部产品都没做 |
| **Claude Code** | 同一 claude.ai 账号下，云端会话可以用 `--teleport` 拉到本地终端继续 | **单向**：只能云端 → 本地，本地会话不能推到云端；要求工作区干净、在同一个仓库、分支已推送 | — | "继续"的前提是**工作区状态可以重建**（这里靠 git 分支），对话本身不够 |
| **Raycast AI** | Pro 订阅的 Cloud Sync，可以**按类别单独开关**（AI 对话、笔记、片段等）；**凭据和密码永远不同步** | AI 对话在多台 Mac 之间同步 | 服务端加密存储（非端到端） | 按类别开关、密钥不同步；更新日志里修过"超长对话同步时丢历史"，说明**分块同步要专门测** |
| **TypingMind** | 默认只存本机；开启 Cloud Sync 后存到官方服务器（也同步 API Key） | — | 传输和静态加密，非端到端；社区插件提供客户端加密后同步到自己的 S3 | 官方服务器方案最省事，但有人愿意为"同步到自己的存储"付出额外成本 |
| **LobeChat** | 早期用 Yjs（CRDT）+ WebRTC 点对点同步，无需服务器；**要求两台设备同时在线**，网络环境苛刻，官方标为实验功能；1.0 起改为服务端数据库的云同步 | — | 点对点 | **点对点 CRDT 路线不适合我们**，他们自己也转向了服务端 |
| **Cherry Studio** | 不做账号；WebDAV（如坚果云）/ S3 **备份与恢复**，可设自动备份周期 | 不支持，换设备要手动恢复 | 取决于存储 | 成本最低的过渡方案 |
| **Chatbox** | 官方 FAQ 写明**不支持自动多设备同步**，对话只存本机，靠导出 / 导入（应用商店页面却宣传跨设备同步，以 FAQ 为准） | 不支持 | — | 同上 |
| **Obsidian Sync** | 账号 + 独立的"仓库密码"；创建远程仓库时选**端到端加密（默认）或托管加密** | — | 端到端：scrypt + HKDF 派生密钥，AES-256-GCM；**忘记仓库密码无法找回**；部分元数据（哪台设备上传、时间）不加密 | **两种加密模式让用户自己选**，正好对应第 5.3 节的两难 |
| **1Password** | 账号密码 + 本机生成的 Secret Key 共同派生密钥；新设备首次登录要输入 Secret Key，或由**已信任设备扫码批准**（端到端加密通道传凭据） | — | 端到端 | 端到端模式下"新设备怎么拿到密钥"的成熟做法：恢复密钥 + 已登录设备批准 |

### 9.2 登录协议
- 能打开浏览器的桌面 App，业界标准是 **RFC 8252（OAuth 2.0 for Native Apps）**：系统浏览器 + 授权码 + PKCE，回调到本机 loopback 地址或自定义协议（AgenTeam 已有 `agenteam://` 深链）。
- 上游用的"App 发起 → 浏览器授权 → App 轮询"更接近 **RFC 8628（设备授权）**，而 RFC 8628 本身说明它是给**没有浏览器或输入受限**的设备用的，不推荐用来替代桌面 App 的浏览器登录。
- ~~建议：桌面端用 RFC 8252（loopback + PKCE）~~。**用户已决定只用微信扫码登录，见第 10.2 节**：二维码由手机扫描，本来就是"在另一台设备上授权"，这种情况下"App 轮询服务端"是合适的做法（与上游一致）。凭据三态、防迟到写回等规则仍照搬上游（第 3 节）。

### 9.3 调研后对本方案的调整
1. **同步默认关闭，由用户手动开启**（Warp、TypingMind 都这样做），并且**按类别开关**（Raycast）：会话列表、对话记录分别开关。
2. **密钥永远不同步**（Raycast）。API Key、MCP 凭据、OAuth token 都排除在外。
3. **加密做成两种模式让用户选**（Obsidian）：端到端（默认推荐，提示密码丢失无法找回）或托管加密。端到端模式下，新设备通过**恢复密钥**或**已登录设备批准**拿到密钥（1Password）。
4. **"在另一台设备继续" = 分叉出新会话**（Warp），原会话保持只读、不被修改。这和第 4 节 L3 的建议一致，现在有了成熟产品先例。
5. **不走点对点 CRDT**（LobeChat 已放弃），也不做多设备同时写同一会话。
6. **可选的快速过渡方案**：在账号体系上线前，先做"导出 / 导入"或"WebDAV / S3 备份与恢复"（Cherry Studio、Chatbox），几乎不涉及服务端，能先解决"换电脑带走记录"的需求。
7. **超长对话的分块同步要专门测试**（Raycast 修过相关问题）。
8. 预期管理：Cursor 至今没有做本地历史同步，说明这项功能本身有难度；按分层路线推进更稳。

### 9.4 资料来源
- Warp：[Cloud-synced conversations](https://docs.warp.dev/agents/local-agents/cloud-conversations/)、[Handoff from local to cloud](https://docs.warp.dev/platform/handoff/local-to-cloud/)、[Warp Drive](https://docs.warp.dev/knowledge-and-collaboration/warp-drive)
- Cursor：[Cloud sync for Agent/Chat history across devices](https://forum.cursor.com/t/cloud-sync-for-agent-chat-history-across-devices-especially-remote-ssh/166367)、[Cloud Sync for Chat History](https://forum.cursor.com/t/cloud-sync-for-chat-history/137456)
- Claude Code：[Claude Code on the web](https://code.claude.com/docs/en/claude-code-on-the-web)、[Remote Control](https://code.claude.com/docs/en/remote-control.md)
- Raycast：[Cloud Sync](https://manual.raycast.com/cloud-sync)、[Raycast AI Privacy & Security](https://manual.raycast.com/raycast-ai-privacy-security)、[v0.69 changelog](https://www.raycast.com/changelog/macos/0-69)
- TypingMind：[Cloud sync and backup overview](https://docs.typingmind.com/cloud-sync-and-backup/cloud-sync-and-backup-overview)、[TypingMind S3 Sync](https://www.producthunt.com/products/typingmind-s3-sync)
- LobeChat：[WebRTC Sync](https://lobehub.com/docs/self-hosting/advanced/webrtc)、[RFC 009 基于 YJS 的跨端同步](https://lobehub.com/blog/rfc-009)、[LobeChat v1 changelog](https://lobehub.com/ar/changelog/2024-06-19-lobe-chat-v1)
- Cherry Studio：[WebDAV 备份](https://docs.cherry-ai.com/pre-basic/data-settings/webdav)、[S3 兼容存储备份](https://docs.cherry-ai.com/en-us/pre-basic/data-settings/s3-compatible)
- Chatbox：[Data Storage FAQ](https://chatboxai.app/en/guide/faq/data-storage)
- Obsidian：[Sync security and privacy](https://obsidian.md/help/sync/security)、[Verify Obsidian Sync encryption](https://obsidian.md/blog/verify-obsidian-sync-encryption/)
- 1Password：[Account password and Secret Key](https://agilebits.github.io/security-design/apsk.html)、[QR code sign-in security](https://support.1password.com/qr-code-security/)
- 协议：[RFC 8628 OAuth 2.0 Device Authorization Grant](https://datatracker.ietf.org/doc/rfc8628)

## 10. 已确定的决定（2026-12-01）

| 问题 | 决定 |
|---|---|
| 1. 服务端 | **自建云服务，用户自己租服务器**（第 5.4 节方案 A）。服务器规格见 10.3 |
| 2. 同步范围 | 按建议：先做 L1 会话列表 + L2 只读历史；在其他设备上"继续"= 基于历史分叉出新会话（同 Warp） |
| 3. 加密 | 按建议：两种模式由用户选（同 Obsidian），**默认端到端**；端到端模式下新设备用恢复密钥或已登录设备批准拿到密钥 |
| 4. 登录方式 | **第一版只支持微信扫码登录**，App 内弹出二维码 |
| 5. AgentNet | **要并入账号**（作为后续阶段，见 10.4） |

### 10.1 前置条件（不满足就无法上线微信登录）
网上资料一致（多为开发者社区帖子，**以微信开放平台当前官方规则为准**）：
1. **营业执照**：微信开放平台的"开发者资质认证"不支持个人，网站应用的微信登录依赖这项认证。
2. **开发者资质认证**：社区资料普遍提到每年 300 元，审批 1–2 个工作日。
3. **网站应用审核**：要提交网站信息登记表（含网站**备案号**、主办单位，需盖公章），审核约 7 个工作日；通过后才拿到 AppID / AppSecret。
4. **域名 + ICP 备案**：登录页和授权回调域要用已备案的域名。ICP 备案要求服务器在**中国大陆**，通常从同一家云厂商购买；备案周期一般需要数周。建议备案主体与开放平台主体保持一致。
5. **隐私政策和用户协议**页面（个人信息保护法要求，也是应用审核的常见要求）。

如果暂时没有营业执照，可选的变通办法是"个人小程序 + 小程序码扫码登录"：个人主体可以注册小程序，用户扫小程序码后在小程序里确认登录。这属于变通方案，存在平台政策变化的风险，只建议作为过渡。

### 10.2 微信扫码登录流程（桌面端）
1. App 调服务端 `POST /auth/wechat/start`，拿到一次性 `loginId`（短期有效）和登录页地址。
2. App 弹出一个小窗口（Tauri webview），加载**我们自己备案域名上的登录页**；登录页用微信官方 `WxLogin` 内嵌二维码，`state` 绑定 `loginId`。
3. 用户用手机微信扫码并确认，微信把 `code` 回调到服务端；**服务端**用 AppSecret 换取 `openid` / `unionid`，创建或找到账号，把 `loginId` 标记为完成。AppSecret 只存在服务端，不进客户端。
4. App 每 2–3 秒轮询 `GET /auth/wechat/poll?loginId=`，完成后拿到账号 session token，存入 OS 钥匙串，并按凭据三态管理（第 3 节）。超时（例如 5 分钟）或用户关闭窗口则取消。
5. 用户标识用 `unionid`（同一开放平台主体下各应用一致，便于以后接入小程序 / 公众号），不要只用 `openid`。

注意：**微信登录只负责"你是谁"，不负责端到端加密的密钥**。端到端模式下，首次开启同步时生成恢复密钥给用户保存；新设备登录后，需要已登录设备批准或输入恢复密钥，才能解密历史。

### 10.3 服务器配置建议
后端组成：API 服务（登录、设备、元数据、同步）+ PostgreSQL + 对象存储（存对话数据块）。对话数据**不要放服务器本地磁盘，放云厂商的对象存储（如阿里云 OSS / 腾讯云 COS）**，按量计费、容量不用预估、自带冗余，服务器只存数据库。

| 阶段 | 用户量 | 服务器 | 磁盘 | 带宽 | 其他 |
|---|---|---|---|---|---|
| **起步（建议先买这个）** | 自用 + 内测，≤ 100 人 | **2 核 4 GB**，单台跑 API + PostgreSQL | 系统盘 50–100 GB SSD | 固定 5 Mbps，或按流量计费 | 对象存储按量；Ubuntu 24.04 LTS |
| 增长 | ≤ 1000 活跃用户 | 应用 4 核 8 GB；数据库改用云数据库 PostgreSQL（2 核 4 GB 起） | 系统盘 100 GB | 10 Mbps 以上或按流量 | 开启数据库自动备份 |
| 更大 | 1000+ | 多台应用 + 负载均衡 | — | 按流量 | 按监控数据扩容 |

估算依据：
- 纯文字会话通常几十 KB，带大量工具输出的会话可达数 MB；重度用户一年大约 100–500 MB（压缩前）。数据要**先压缩再加密**（加密后无法压缩），通常能缩小数倍。
- 日常同步是每轮对话后上传一小段增量，流量很小；**首次开启同步时的历史全量上传是流量高峰**，客户端要限速、可断点续传。
- 国内服务器带宽单价高，起步阶段 5 Mbps 足够；用户多了再考虑按流量计费或加 CDN。
- 地域选离主要用户近的大陆机房；必须是大陆服务器才能做 ICP 备案（见 10.1）。
- 每天备份数据库，对象存储开启版本控制，防止误删。

### 10.4 AgentNet 并入账号（后续阶段）
- 现状：AgentNet 的中转和设备身份签发由 MyAgents-Agenthub 提供，按 `agent_network.md`，中转是 **Cloudflare Worker + SQLite Durable Object**，不是跑在普通服务器上的程序，Agenthub 源码在另一个仓库。
- 方向：账号服务器作为身份来源（例如提供 OIDC / JWKS），Agenthub 的签发服务信任它，按账号签发设备凭据；"同一账号下的设备"成为一个网络。
- 依赖：需要 Agenthub 仓库的访问和修改权限；Cloudflare 在国内访问不稳定，可能需要评估把中转迁到大陆服务器（这取决于 Agenthub 能否脱离 Cloudflare 运行）。
- 排期：放在 P3（只读历史同步）之后，单独规划。

### 10.5 还需要用户确认
1. 是否已有**营业执照**？没有的话，是先用"个人小程序扫码"过渡，还是先办执照再上线？
2. 预计**用户规模**：只给自己 / 少数人用，还是要面向公众？这决定 10.3 选哪一档，也决定隐私政策和合规工作量。
3. 是否有 **Agenthub 仓库**的访问权限？（10.4 需要）
