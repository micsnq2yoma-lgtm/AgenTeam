# AgenTeam Hub 账号（客户端）

> 本文描述桌面端如何登录自建的 AgenTeam Hub。Hub 接口以 AgenTeam-Protocol 的 `hub-api/auth.openapi.yaml` 为准；Hub 服务端在私有仓库 AgenTeam-Hub。团队 Skill 的安装与自动更新见第 5 节。

## 1. Owner 与边界

| 事实 | Owner | 存放 |
|---|---|---|
| Hub 地址、登录状态、用户 / 设备 id、登录方式展示 | Rust `hub_account` | `~/.agenteam/hub/account.json`（原子写，不含任何 token） |
| access / refresh token | Rust `hub_account` | 系统钥匙串，服务名 `AgenTeam.Hub.v1`，账户名为 Hub 地址 |
| 登录界面与状态展示 | Renderer 设置页「团队账号」 | 只读 `HubAccountStatus`，从不接触 token |

- 所有 Hub 请求由 Rust 发出（`reqwest`），走用户的通用代理设置（`proxy_config::build_client_with_proxy`）。Hub 不承载模型流量，不经过模型出口准入。
- Renderer 通过 `cmd_hub_account_status`、`cmd_hub_set_base_url`、`cmd_hub_send_code`、`cmd_hub_verify_code`、`cmd_hub_logout` 操作，并订阅 `hub-account:changed` 事件获取状态。事件和命令返回值都不含 token。
- 钥匙串读写可能阻塞或弹窗，一律放在 `spawn_blocking` 中执行；模块在首次使用时才创建，不拖慢启动。

## 2. 状态与不变量

状态只有三种：`signedOut`（未登录）、`signedIn`（已登录）、`needsRelogin`（需重新登录）。

1. **只有 401 让登录失效。** 网络失败、`403`、`429`、`5xx` 只返回错误，不改变状态、不删除 token。Hub 的错误码（如 `invalid_code`、`not_invited`、`rate_limited`）原样传给界面。
2. **刷新是单飞的。** 刷新期间持有状态锁：并发请求等待并复用轮换后的新 token；退出登录或更换地址不会被晚到的刷新结果覆盖。
3. **一次透明重试。** 带 token 的请求遇到 401 时，若 token 尚未被其他请求轮换则刷新一次再重试；刷新本身返回 401（含 `refresh_token_reused`）或重试仍 401，则进入 `needsRelogin`：删除 token，保留地址和账号摘要，界面提示重新获取验证码。
4. **存不下就不登录。** 钥匙串写入失败时不进入 `signedIn`，并在 Hub 上注销刚创建的设备，避免留下无法使用的会话。
5. **地址绑定 token。** 更换 Hub 地址等于退出登录；登录完成时若地址已被改动，丢弃这次登录并在原 Hub 上注销。
6. **重启恢复。** 文件显示已登录但钥匙串里没有 token（换机、钥匙串被清空）时，按 `needsRelogin` 处理；损坏的状态文件按未配置处理。
7. **地址校验。** 只接受 `https://域名[:端口]`；`http://` 仅允许本机回环地址（本地调试）。不允许路径、查询参数和用户名密码。

## 3. 设备

登录时上报设备名（本机主机名，截断到 64 字符、去掉控制字符）和平台（`macos` / `windows` / `linux` / `other`）。每次登录在 Hub 上创建一个新设备；退出登录先在 Hub 上注销该设备（尽力而为），再删除本地 token。

## 4. 测试

`src-tauri/src/hub_account/tests.rs` 在回环端口启动模拟 Hub，用内存钥匙串覆盖：登录只把 token 写入钥匙串；Hub 错误原样透传且不改状态；过期后并发请求只刷新一次；401 后刷新重试；只有刷新返回 401 才需重新登录（503 不会）；持续 401 进入需重新登录；退出登录注销远端并清除 token；更换地址退出登录；钥匙串失败不留会话；重启后无 token 进入需重新登录。界面测试见 `HubAccountSection.test.tsx`。

团队技能另有测试覆盖：必装自动安装、其余按需；新版本更新与下架回退；签名或内容不符的包不会交给安装器；未内置公钥时拒绝安装；用户自有同名技能不被覆盖；安装失败下次重试；安装记录在重启后保留；界面测试见 `HubSkillsPanel.test.tsx`。

## 5. 团队技能

契约见 AgenTeam-Protocol `hub-api/skills.openapi.yaml`；实现在 `src-tauri/src/hub_account/skills.rs`。

| 事实 | Owner | 存放 |
|---|---|---|
| 信任的签名公钥 | 随 App 构建 | `src/shared/hub-skill-keys.json`（公开；为空时拒绝安装任何团队技能） |
| 本机从 Hub 安装过的技能与版本、同名冲突 | Rust `hub_account::skills` | `~/.agenteam/hub/skills.json` |
| Skill 文件夹的写入 | 现有 Node 安装器（Global Sidecar `/api/skill/install-from-url`） | `~/.agenteam/skills/<name>/` |

流程：拉取团队目录 → 下载签名包 → 校验 → 写入 `~/.agenteam/hub/staging/` → 交给现有安装器（同样的 zip 解压上限、暂存与原子发布）→ 删除暂存文件 → 记录版本 → 向 Hub 上报本机已装版本。

1. **只信任 App 内置的公钥。** 包的大小、SHA-256 与目录一致，且 Ed25519 签名（与 Hub 相同的严格校验）能用内置公钥验证，才交给安装器。Hub 本身不能为任何包担保。
2. **必装自动，其余按需。** 登录成功后立即同步一次，此后每 6 小时检查一次（启动 30 秒后首次）。`required` 技能自动安装、更新，并在管理员下架某版本后自动回退到当前版本；`recommended` / `optional` 只显示"可安装 / 可更新"，由用户点按安装。
3. **不覆盖用户自己的技能。** 只有本模块记录过的文件夹才会被覆盖更新。同名文件夹已存在且不是团队安装的，记为冲突，之后的自动同步不再尝试；用户删除或改名后可手动重试。
4. **单个失败不影响其他。** 每个技能的失败原因（签名、校验、冲突、安装失败、网络）分别记录并显示，下次同步会重试。
5. **不自动删除。** 团队目录不再提供的技能显示为"已不再提供"，不会被删除。

界面：设置 → 团队账号，登录后显示"团队技能"列表（`HubSkillsPanel`），通过 `cmd_hub_skills_state`、`cmd_hub_skills_sync`、`cmd_hub_skill_install` 操作，订阅 `hub-skills:changed` 事件。
