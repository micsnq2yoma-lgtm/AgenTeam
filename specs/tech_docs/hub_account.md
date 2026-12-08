# AgenTeam 账号（客户端）

> AgenTeam 账号是整个 App 的官方账号，由官方 AgenTeam Hub（`https://api.agenteamhub.com`）提供。本文描述桌面端如何登录、展示和编辑它。Hub 接口以 AgenTeam-Protocol 的 `hub-api/auth.openapi.yaml` 为准；Hub 服务端在私有仓库 AgenTeam-Hub。团队 Skill 的安装与自动更新见第 5 节。

## 1. Owner 与边界

| 事实 | Owner | 存放 |
|---|---|---|
| Hub 地址 | 构建决定（Rust `hub_account::resolve_hub_url`） | 默认官方 Hub；不进界面，用户不能修改 |
| 签发 token 的 Hub、登录状态、用户 / 设备 id、登录方式、昵称、头像哈希 | Rust `hub_account` | `~/.agenteam/hub/account.json`（原子写，不含任何 token） |
| 头像图片缓存 | Rust `hub_account::avatar` | `~/.agenteam/hub/avatar/<sha256>`，只保留当前哈希 |
| access / refresh token | Rust `hub_account` | 系统钥匙串，服务名 `AgenTeam.Hub.v1`，账户名为 Hub 地址 |
| 账号状态在 Renderer 的投影 | `features/account/accountStore.ts`（唯一投影） | 侧栏账号入口、设置页「AgenTeam 账号」等都从这里读；从不接触 token |

- 所有 Hub 请求由 Rust 发出（`reqwest`），走用户的通用代理设置（`proxy_config::build_client_with_proxy`）。账号请求不承载模型内容；组织模型流量由本地环回代理转发（第 6 节）。
- Renderer 通过 `cmd_hub_account_status`、`cmd_hub_send_code`、`cmd_hub_verify_code`、`cmd_hub_logout`、`cmd_hub_refresh_profile`、`cmd_hub_update_profile`、`cmd_hub_set_avatar`、`cmd_hub_clear_avatar`、`cmd_hub_avatar` 操作，并订阅 `hub-account:changed` 事件获取状态。事件和命令返回值都不含 token。
- 请求带 `User-Agent: AgenTeam/<版本> (<平台>)`。
- **开发者覆盖**：编译时设置 `AGENTEAM_HUB_BASE_URL`，或 debug 构建运行时设置同名环境变量，可指向其他 Hub（同样经过第 2 节第 7 条的地址校验，无效值回落到官方 Hub）。release 构建不读运行时环境变量。
- `accountStore` 先注册事件再读一次状态；读到的结果只在期间没有收到新事件时才生效。头像按 `generation + avatarSha256` 取一次，账号或哈希变化时立即清掉旧图。
- 钥匙串读写可能阻塞或弹窗，一律放在 `spawn_blocking` 中执行；模块在首次使用时才创建，不拖慢启动。

## 2. 状态与不变量

状态只有三种：`signedOut`（未登录）、`signedIn`（已登录）、`needsRelogin`（需重新登录）。

1. **只有 401 让登录失效。** 网络失败、`403`、`429`、`5xx` 只返回错误，不改变状态、不删除 token。Hub 的错误码（如 `invalid_code`、`not_invited`、`rate_limited`）原样传给界面。
2. **刷新是单飞的。** 刷新期间持有状态锁：并发请求等待并复用轮换后的新 token；退出登录不会被晚到的刷新结果覆盖。
3. **一次透明重试。** 带 token 的请求遇到 401 时，若 token 尚未被其他请求轮换则刷新一次再重试；刷新本身返回 401（含 `refresh_token_reused`）或重试仍 401，则进入 `needsRelogin`：删除 token，保留地址和账号摘要，界面提示重新获取验证码。
4. **存不下就不登录。** 钥匙串写入失败时不进入 `signedIn`，并在 Hub 上注销刚创建的设备，避免留下无法使用的会话。
5. **地址绑定 token。** 启动时若 `account.json` 记录的签发 Hub 与本构建的 Hub 不同（老版本用户手填的地址、或另一个开发覆盖），删除旧 token，回到 `signedOut`，并写回文件。原来就是官方 Hub 的登录保持不变。
6. **重启恢复。** 文件显示已登录但钥匙串里没有 token（换机、钥匙串被清空）时，按 `needsRelogin` 处理；损坏的状态文件按未登录处理。
8. **代数号。** `HubAccountStatus.generation` 在进程内单调递增，只在账号边界变化时 +1：登录成功、退出、进入 `needsRelogin`。资料修改不改变它。资料请求的结果若返回时代数号已变（期间退出或换了账号），直接丢弃。
7. **地址校验。** 只接受 `https://域名[:端口]`；`http://` 仅允许本机回环地址（本地调试）。不允许路径、查询参数和用户名密码。

## 3. 设备

登录时上报设备名（本机主机名，截断到 64 字符、去掉控制字符）、平台（`macos` / `windows` / `linux` / `other`）和 `client_id`（本机固定的安装 id，即 `~/.agenteam/device_id`）。每次登录 Hub 都创建一个新设备，同时吊销该用户名下带同一 `client_id` 的旧设备及其会话，所以一台机器在设备列表里只有一台有效设备。设备 id 不复用。退出登录先在 Hub 上注销该设备（尽力而为），再删除本地 token。

## 3.1 个人资料

- 昵称：去掉首尾空白后 1–32 个字符，不含控制字符；留空即清除。Rust 先按同样规则校验，再 `PATCH /v1/me`。
- 头像：用户选图后把路径交给 Rust（`cmd_hub_set_avatar`），Rust 居中裁成正方形、缩放到 256×256，编码为无损 WebP（超过 256 KiB 时改用 JPEG），上传到 `PUT /v1/me/avatar`，并把上传的字节按哈希写入本地缓存。Renderer 通过 `cmd_hub_avatar` 拿 `data:` URL，从不读写图片文件。
- 读取：缓存命中直接返回；未命中时下载并校验 SHA-256，不一致说明别的设备刚换过头像，先刷新资料再取。
- 侧栏账号入口打开菜单时会调一次 `cmd_hub_refresh_profile`，拿到其他设备上改过的资料。
- 侧栏未登录时显示"登录"，点击打开设置 →「AgenTeam 账号」；`needsRelogin` 时显示"重新登录"；没有昵称时显示脱敏后的手机号或邮箱。

## 4. 测试

`src-tauri/src/hub_account/tests.rs` 在回环端口启动模拟 Hub，用内存钥匙串覆盖：登录只把 token 写入钥匙串；Hub 错误原样透传且不改状态；过期后并发请求只刷新一次；401 后刷新重试；只有刷新返回 401 才需重新登录（503 不会）；持续 401 进入需重新登录；退出登录注销远端并清除 token；其他 Hub 签发的登录在启动时被丢弃；登录带 `client_id`；代数号只在账号边界变化；资料持久化与本地校验；头像裁剪、缓存与清除；过期账号的资料结果被丢弃；钥匙串失败不留会话；重启后无 token 进入需重新登录。头像处理见 `avatar.rs` 内的测试。界面测试见 `HubAccountSection.test.tsx`、`features/account/account.test.tsx`。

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

界面：设置 →「AgenTeam 账号」，登录后显示"团队技能"列表（`HubSkillsPanel`），通过 `cmd_hub_skills_state`、`cmd_hub_skills_sync`、`cmd_hub_skill_install` 操作，订阅 `hub-skills:changed` 事件。

## 6. 组织模型网关（ISS-008）

契约见 `1208-iss008-mvp-contract.md`：Hub 提供 `GET /v1/me/llm-catalog` 与本机侧 `POST /v1/orgs/{slug}/llm/anthropic/v1/messages`。客户端不把 Hub `at_...` 交给任何子进程。

| 事实 | Owner | 存放 |
|---|---|---|
| 组织模型目录缓存与 `org:<slug>` Provider 投影 | Rust `hub_account::llm` | `~/.agenteam/providers/org-llm__<slug>.json`（仅 `managedBy = "hub-org-llm"` 的文件由本模块增删） |
| Hub token 与 Device PoP 私钥 | 现有 `hub_account` | 系统钥匙串（`AgenTeam.Hub.v1`、`AgenTeam.Hub.DeviceKey.v1`） |
| 本地环回代理 | Rust `hub_llm_proxy`（`management_api` 路由 `/api/hub/llm/{org_slug}/*`） | 仅 `127.0.0.1`，需 Sidecar 身份 + 管理 API 内部令牌 |

1. **同步时机。** 登录、加入 / 退出组织、刷新资料后触发（60 秒节流），运行期每 5 分钟一次，会话打开与设置页可调 `cmd_hub_llm_catalog_sync` 立即刷新；退出登录即时删除全部投影。目录文件写入后广播 `app:config-changed`，Renderer 重新读取 Provider 列表。
2. **零配置默认模型。** 本机没有任何个人 API Key 与已激活订阅时，Renderer 在目录就绪后把 `defaultModelSelection` 设为组织的 `is_default` 模型；已有个人配置的用户不被覆盖。
3. **每次请求由 Rust 注入凭据。** Sidecar 只把管理 API 令牌、Sidecar id 与 generation 放进 SDK 的 `ANTHROPIC_CUSTOM_HEADERS`；环回代理按请求从钥匙串取最新 `at_...`（临期自动刷新、首包 401 单飞刷新后重放一次），计算 Body SHA-256 并用设备密钥签署 `X-Hub-Timestamp` / `Nonce` / `Body-Sha256` / `Device-Sig`，再流式转发到 Hub。SSE 逐块回传，不设总超时。
4. **只读与共存。** `org:<slug>` 与内置 `deepseek` 等个人 Provider 并存；设置页只显示组织名、组织配额胶囊、模型列表与单行今日额度，不提供 API Key 输入。`429 org_quota_exceeded` 在会话错误中显示为「组织今日额度已用完」。
