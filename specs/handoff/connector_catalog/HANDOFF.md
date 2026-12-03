# 交接：插件市场连接器验收与后续阶段

> 2026-12-03。方案见 [`PROPOSAL.md`](./PROPOSAL.md)（§6 决策、§7 实现）。代码在 `dev/plugin-marketplace` 分支。

## 0. 先读这些

- 插件市场：`src/renderer/plugin-marketplace/`（Codex 格式数据 + `catalog.ts`），界面 `src/renderer/components/PluginMarketplaceSection.tsx`。
- OAuth 客户端：`src/server/mcp-oauth/`。说明见 `specs/tech_docs/plugin_loading.md` 的"内置插件市场"一节。
- 验收脚本：`scripts/connector-smoke.mjs`。只读：只调用 `tools/list`，不调用任何工具，也不输出 token。C2 之后正式版的 token 在系统钥匙串里，脚本读不到；脚本只适用于 `npm run dev:server` 的开发环境（读 `mcp_oauth_secrets.json`）。正式版请在对话里让 Agent 调用连接器的只读工具完成验收。

## 1. 已经在开发环境里验证过的

开发环境能访问外网，但没有任何第三方账号。下面的检查都是用**产品里的同一份代码**（`discoverOAuth`、`dynamicRegister`，授权地址按 `startAuthorizationFlow` 的方式拼接）跑真实服务完成的：

| 连接器 | 发现元数据 | 动态注册 | 授权地址打开到 | 撤销端点 |
|---|---|---|---|---|
| Notion | ✓ | ✓ 公共客户端 | 登录 / 安装页 `app.notion.com/install-integration` | ✓（就是 `/token`） |
| Linear | ✓ | ✓ 公共 | 授权页 | ✓（`/token`） |
| Sentry | ✓ | ✓ 公共 | 授权页 | ✓（`/oauth/token`） |
| Cloudflare | ✓ | ✓ 公共 | 授权页 | ✓（`/token`） |
| Jira & Confluence | ✓（修复后） | ✓ 返回 client secret | `id.atlassian.com/login` | ✓ `/oauth/revoke` |
| Supabase | ✓（修复后） | ✓ 返回 client secret | `supabase.com/dashboard/authorize` | 无（只清本地） |
| Airtable | ✓ | ✓ 公共 | `airtable.com/login` | 无 |
| Todoist | ✓ | ✓ 公共 | `app.todoist.com/auth/login` | ✓ `/api/v1/revoke` |
| Miro | ✓ | ✓ 公共 | 授权同意页 | 无 |
| Tavily | ✓ | ✓ 公共 | `auth.tavily.com` 登录页 | ✓ `/revoke` |

验证中发现并修好的客户端问题（对所有远程 MCP 都生效，不只插件市场），都有回归测试：

1. **元数据发现不全**。Supabase 的受保护资源元数据只在带路径的地址上，或只能通过 401 响应的 `WWW-Authenticate: resource_metadata` 找到；Atlassian 的授权服务器 issuer 带路径，要按 RFC 8414 把路径插到 `/.well-known/...` 后面。原代码两种都不支持，这两家完全连不上。
2. **缺少 RFC 8707 `resource` 参数**。MCP 授权规范要求在授权、换 token、刷新时都带上；现在会带上元数据里的 `resource`。
3. **撤销打到错误地址**。原来把 token 地址里的 `/token` 换成 `/revoke` 来猜撤销地址：Notion 的撤销地址就是 `/token`，Todoist 的 token 路径是 `/access_token`，结果都打错。现在只用服务端公布的撤销端点，并带上 `client_id` / `client_secret`，先撤销 refresh token 再撤销 access token。没有公布端点的服务只清除本地凭据。
4. 动态注册时的客户端名称还是 `MyAgents Desktop`，会显示在对方的授权页上，已改为 `AgenTeam Desktop`。

另外，验证过程中在这 10 家服务上各注册了几个名为 `MyAgents Desktop` / `AgenTeam Desktop` 的公共测试客户端（回调地址 `http://127.0.0.1:53682/callback`），没有任何用户授权过它们。

## 2. 需要协作者完成的验收（需要真实账号）

每家准备一个测试账号或测试工作区，不要用生产数据。Supabase、Cloudflare 风险最高（Paperclip 评级 S4 / S3），用空项目测试。

在用这个分支构建的 App 里，对每个连接器依次做：

1. **安装**：设置 → 技能与工具 → 插件 → 插件市场，点"安装"，浏览器应自动打开授权页。
2. **授权**：登录并同意，回到 App，卡片应在几秒内变成"已连接"。
3. **列工具**：在终端运行下面的命令，应显示 ✓ 和工具列表；把输出保存下来。

   ```bash
   node scripts/connector-smoke.mjs <name>
   ```

4. **在对话里使用**：
   - 在一个测试工作区的 MCP 菜单里开启它（内置 Runtime）；
   - 用详情页里"可以这样问"的示例提问；
   - 确认 Agent 调用了工具，写操作会弹出权限确认；
   - 回到详情页，"工具与权限"里应列出工具和读 / 写 / 删除类分级；
   - 在完全代理模式下让 Agent 调用一个删除类工具（只对测试数据），应仍然弹出确认，默认选项是"拒绝"，且没有"始终允许"。
5. **刷新**：access token 过期后（一般 1 小时），再问一次，应能自动刷新后继续可用，不需要重新授权。
6. **断开**：
   - 详情页点"断开并移除"；
   - 再跑一次脚本，应显示 `not-installed`；
   - 对有撤销端点的服务，到对方的"已授权应用"页面确认 AgenTeam 已不在列表里。没有撤销端点的（Supabase、Airtable、Miro）只记录现象。
7. **重新安装**：再装一次应能重新授权，不残留旧状态。

记录格式：在本文件 §5 的表格里逐行填结果，附上脚本输出（不要贴 token）。

**判定**：

- 1–6 全部通过的，保持 `installation: AVAILABLE`。
- 有失败的，先看日志（`specs/tech_docs/unified_logging.md`；OAuth 相关日志前缀是 `[mcp-oauth]`）。客户端问题就修代码并补回归测试；对方的服务问题就把该条目在 `.agents/plugins/marketplace.json` 里改成 `"installation": "NOT_AVAILABLE"`，并在 `PROPOSAL.md` §7.3 写明原因。界面会把它显示为"即将支持"，不提供安装按钮；已经装上的仍可连接和移除。

## 3. 已知问题与后续工作

### 3.1 小改动（建议随验收一起做）

- **授权范围太大**：没有指定 scope 时，客户端会申请元数据里列出的全部 scope。例如 Atlassian 申请 22 个，Supabase 申请 13 个（包括 `secrets:read`、`database:write`）。建议：
  - 在 `plugin.json` 的 `x-agenteam` 里加一个可选的 `scopes` 字段；
  - `toMcpServerDefinition` 带上它，`/api/mcp/oauth/start` 支持按服务器覆盖 scope；
  - 首批建议先收窄 Supabase 和 Atlassian。改之前先在测试账号上确认收窄后工具仍可用。
- **重复注册**：每次点"连接"都会重新做一次动态注册，会在对方那里留下多个客户端。可以在 `registration` 仍然有效、回调端口不变时复用，但我们的回调端口是随机的，复用需要改成固定端口或支持多个回调地址，需要评估。

### 3.2 方案里的后续阶段（PROPOSAL §5）

| 阶段 | 内容 | 注意 |
|---|---|---|
| C2 | 凭据迁入系统钥匙串，由 Rust 持有 | **C2a 已实现**（PROPOSAL §9）：OAuth token 与 client secret 只在钥匙串里，状态文件只留元数据，升级时自动迁移。C2b（`mcpServerEnv` 里的 API Key）待做 |
| C3 | 工具读 / 写 / 删除类分级、删除类逐次确认、工具变化隔离 | **已实现**（PROPOSAL §8）。验收时留意分级是否有误判：脚本的 `unknown` 在 App 里按"写"处理；名称含删除类动词的一律按删除类。误判多的话在 `x-agenteam` 里加覆盖表 |
| C4 | Google Workspace、Microsoft 365、Slack 的"自带 OAuth 应用"向导 | **Slack、Gmail、Drive、Calendar 已实现**（PROPOSAL §10）；Microsoft 365 找不到可用的用户数据 MCP 端点，暂缺。需要真实账号验收回调地址（Slack http 回环、Google Web 客户端） |
| — | GitHub、Figma | 官方远程 MCP 不支持动态注册（Figma 只允许白名单客户端），继续用 MCP 页里的现有预设 |
| — | 外部 Runtime（Claude Code / Codex） | 第一阶段不支持；需要单独讨论本地 MCP 代理 |

## 4. 红线

- 不要把任何 token、client secret 写进仓库、日志、截图或交付报告。验收记录只贴 `connector-smoke.mjs` 的输出（它不含 token）。
- 不要用生产账号做写操作验收。
- 新的跨进程路径或新的状态 owner（例如 C2）先和用户讨论。
- 提交遵守 `CLAUDE.md`：显式列文件、Conventional Commits，并写清楚原因。

## 5. 验收记录

| 连接器 | 安装 / 授权 | 列工具（数量） | 对话调用 | 刷新 | 断开 / 远端撤销 | 重装 | 结论 / 备注 |
|---|---|---|---|---|---|---|---|
| Notion | | | | | | | |
| Linear | | | | | | | |
| Sentry | | | | | | | |
| Cloudflare | | | | | | | |
| Jira & Confluence | | | | | | | |
| Supabase | | | | | | | |
| Airtable | | | | | | | |
| Todoist | | | | | | | |
| Miro | | | | | | | |
| Tavily | | | | | | | |
