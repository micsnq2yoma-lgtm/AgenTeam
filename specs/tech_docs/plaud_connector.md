# Plaud 录音连接器

> 状态：已实现。Rust 内核、插件市场 Plaud 卡片抽屉、后台定时与手动同步均已落地。只用回环假服务器测试过，**未对真实 Plaud 账号验证**。

## 定位

Plaud 是**录音来源**，不是 Agent 工具。连接器把用户 Plaud 账号里录音的摘要和转写同步为本地**文本 Record**。之后搜索、AI 讨论、转任务等 Record 能力直接可用；Agent 读到的是 Record，不是 Plaud。

由此确定的边界：

- Agent 没有 Plaud 工具，也没有 Plaud 技能。旧的 `agenteam-plaud` 技能在 `SYSTEM_SKILLS_VERSION` 99 退役，旧的 Plaud MCP 预设、Node 侧 OAuth 分支和回环网关的 Streamable HTTP 代理一并移除。
- 只同步文字。授权只申请 `files-all file-sources file-notes`，从不申请 `file-audio`、`files-write`、`share-write`。
- 只用官方接口：Plaud MCP 授权（OAuth 2.1）和 MCP 只读工具。不抓网页登录态。

## Owner

| 事实 | Owner | 位置 |
|---|---|---|
| 访问令牌、刷新令牌、client_id、token endpoint | `plaud_connector::vault` | 系统钥匙串，服务名 `AgenTeam.Plaud.v1`，键 `plaud:credential`；不可用时返回 `keychain_unavailable` |
| 区域、连接时间、需重新授权标记、上次同步、上次错误、Plaud 录音 → Record 映射 | `plaud_connector::state` | `~/.agenteam/plaud_connector.json`（tmp + rename 写入） |
| 导入后的 Record | Rust `RecordStore` | 只经它的公开入口 `import_text` / `update_text` 写入 |
| 是否显示中国大陆区 | `config.json` 的 `enablePlaudCnPreview`（内测开关） | Renderer 只读 |

Renderer 拿不到令牌，只拿 `PlaudStatus`（无账号标识、无令牌字段）。Node / Sidecar 完全不参与。

## 授权

`oauth.rs`，按 MCP 授权规范：

1. 读 `https://mcp.plaud.{ai,cn}/.well-known/oauth-protected-resource/mcp`，再读授权服务器元数据。`issuer` 必须严格等于该区域的 issuer（防跨区混淆），必须支持 S256，所有端点必须是 https。
2. RFC 7591 动态注册公共客户端。
3. PKCE S256 + state，回调到 `http://127.0.0.1:<随机端口>/`，复用邮箱连接器的 `LoopbackReceiver`。授权和换令牌都带 RFC 8707 `resource`。
4. 令牌在过期前 5 分钟刷新；服务器不返回新刷新令牌时沿用旧的。收到 401 时强制刷新并重试一次，仍失败则标记 `reauthorizationRequired`。

浏览器只在用户点击「连接 / 重新连接」时打开：`cmd_plaud_connect_begin` 返回 URL，Renderer 用 `openExternal` 打开，`cmd_plaud_connect_complete` 等待回调。授权过期从不自动弹窗。

## 同步

`mcp.rs` 是 Streamable HTTP MCP 客户端，响应可以是 JSON 或 SSE。`call` 只允许 `list_recordings`、`get_recording`、`read_content` 三个只读工具，其他名字在发请求前就被拒绝。

`sync.rs::sync_once` 每次同步：

1. `list_recordings` 分页列出全部录音（每页 100，最多 100 页）。
2. 每条录音按 `version_ms` 判断是否变化：
   - 已映射到 Record 的录音，若 Record 已被用户删除，则标记为已忽略，**以后不再导入**；
   - 版本没变则跳过；
   - 还没有文字的录音（Plaud 仍在处理）每 6 小时或版本变化时再查一次。
3. `get_recording` 取内容列表，只用 `availability == "available"` 且不在处理中的内容。摘要取 `SUMMARY`，转写优先 `POLISHED_TRANSCRIPT`，没有则 `TRANSCRIPT`。
4. `read_content` 分页读正文，总长上限 1 MiB；遇到 `CONTENT_CHANGED` / `INVALID_CURSOR` 从头重读一次。
5. 组成 Markdown：标题、`#Plaud` 标签行（含日期和时长）、摘要、转写（`**说话人** hh:mm:ss` + 文本）。标签与标题按当前 App 语言。
6. 新录音用 `import_text` 写入，`created_at` 取录音时间。已存在的录音只有在 **Record 修订号未变（用户没改过）且内容指纹变化**时才用 `update_text` 覆盖；用户编辑过的 Record 永不覆盖。
7. 每处理完一条就持久化映射，中途失败不会重复导入。

触发方式：应用启动 60 秒后首次同步，之后每 30 分钟一次（QA 沙箱不启动）；抽屉里可「立即同步」。同一时间只有一个同步，第二个请求返回 `busy`。

## 接入面

插件市场官方卡片「Plaud 录音连接器」（`OFFICIAL_PLAUD_PLUGIN_ID = 'plaud'`），与其它官方插件一致：

- 没有技能、MCP、CLI，注册表投影为普通官方插件（`protected: false`）。市场卡片、抽屉头部和输入框插件选择器都带启用开关；抽屉显示「按 Agent 覆盖」。
- 全局开关持久化在 `config.json` 的 `disabledOfficialPlugins`（无独立工具开关的官方插件共用该字段）；`mutateLiveUnifiedPlugin` 支持 global 与 project 两种作用域。当前 Rust 后台同步不读取该开关，关闭只影响统一插件投影与 UI。
- 抽屉内嵌 `PlaudConnectorSection`，经 `plaudConnectorService.ts` 调用 Tauri 命令 `cmd_plaud_status / connect_begin / connect_complete / connect_cancel / sync_now / disconnect`，并监听 Tauri 事件 `plaud-connector:changed`（不是 SSE）刷新状态。

断开只删除本地凭据和区域，保留录音映射与已导入的 Record；重新连接后不会重复导入。

## 错误码

`error.rs` 的 `PlaudErrorCode`，序列化为 snake_case：`not_connected`、`auth_required`、`egress_blocked`、`network_unreachable`、`timeout`、`rate_limited`、`protocol_error`、`keychain_unavailable`、`cancelled`、`busy`、`invalid_request`、`internal`。对外只给错误码和固定说明，不转发 Plaud 返回的原文。

## 网络

所有请求走 `proxy_config::build_blocking_client_with_proxy_for_provider(_, "plaud-connector")`，受出站准入约束；不跟随重定向，30 秒超时，响应体上限 2 MiB。

## 测试

`src-tauri/src/plaud_connector/tests.rs` 用回环假 Plaud（发现、注册、令牌、MCP，含 SSE 模式和分页）覆盖：issuer 校验与跨区拒绝、授权 URL 的 scope / PKCE / resource、只读工具白名单、导入 / 无变化 / 更新、用户编辑不被覆盖、删除后不复活、无文字录音延后导入、401 刷新并保存轮换令牌、撤销授权报 `auth_required`、状态文件损坏容错、凭据 Debug 脱敏。前端见 `PlaudConnectorSection.test.tsx`。
