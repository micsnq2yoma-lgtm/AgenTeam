# Agent、Channel 与 Plugin Bridge 诊断

使用场景：Telegram / 钉钉 / 飞书 / 微信 / QQ 机器人不在线、不回消息、OpenClaw 渠道驱动装不上、QR 登录后不生效。

正常 Agent / Channel / Plugin 关系先读 `/agenteam-docs/references/agents-channels.md` 与 `tools-skills-plugins.md`。

## Ground truth

- 新架构是 Agent + Channel。用户说 IM Bot、机器人、飞书 bot，通常都指 Agent Channel。
- 内置 Channel 由应用直接驱动，包括 Telegram、钉钉、飞书。
- 第三方渠道通过独立 Node.js Plugin Bridge 进程加载 OpenClaw 渠道插件。
- Plugin Bridge 有安装、启动、health check、QR 登录、OpenClaw SDK shim、per-channel 状态目录等多段链路。
- OpenClaw 渠道插件运行态必须按团队/Channel 隔离，不应共享上游默认 `~/.openclaw` 状态。
- “配置存在”“Channel enabled”“Bridge/内置适配器在线”“消息完成 AI turn”“结果投递成功”是五个不同检查点。

## 取证

```bash
agenteam agent list --json
agenteam agent show <agent-id> --json
agenteam agent channel list <agent-id> --json
agenteam agent runtime-status --json
agenteam plugin list --json
rg -n "\\[telegram\\]|\\[dingtalk\\]|\\[feishu\\]|\\[im\\]|\\[bridge\\]|OpenClaw|qr-login|Gateway|plugin not ready|npm install|session|terminal_reason|tool-attachment" ./logs/unified-*.log | node .claude/skills/support/scripts/redact-log-output.mjs | tail -200
```

## 判断

- `agent list` 合并本机与当前可调用网络 Agent；它不证明某个 IM Channel 在线。先按本地 ID/isLocal 选对象，再用 `agent runtime-status` 查看 Channel 实时连接状态。
- 内置 Channel 凭证错误：通常在对应 `[telegram]` / `[dingtalk]` 日志里有认证或连接失败。
- OpenClaw 渠道驱动安装失败：看 `[bridge] npm install` 的 stderr，通常是网络、proxy、registry、包名或平台 native 依赖。
- Bridge 进程启动失败：查 health check、entry 解析、OpenClaw SDK shim compat、缺失 `plugin-sdk/*` 子路径。
- QR 登录失败：查 `/qr-login-start` / `/qr-login-wait` 相关日志和插件是否声明 supportsQrLogin。
- 登录成功但消息不进 AgenTeam：查 Bridge message route 到 Rust 的日志，再查 Agent Channel 是否 enabled。
- IM 收到消息但 AI 不回：跨到 `session-sidecar.md`、`provider-mcp.md`，因为可能是 AI runtime/provider 失败。
- AI 已完成但消息回错 peer/Channel 或没有媒体：保留 Agent、Channel、peer、Session 与 attachment 证据，查结果投递而不是重跑模型。

## 修复边界

- 可以用 CLI 启禁用 Agent、添加/移除 Channel、安装/删除插件；这些写操作先确认具体对象。
- 安装/更新 Plugin、启动或重置 Channel 登录、删除 Channel、重新 QR 登录前都要取得用户明确确认，因为会改变本地安装或已绑定账号状态。
- 不要直接编辑插件状态目录，除非用户明确要求且没有 CLI/GUI 路径可用。
- 修复后从原平台、原私聊/群聊发一条最小消息，验证接收、Session、AI 完成与回发全链路；`runtime-status` online 本身不算恢复。
