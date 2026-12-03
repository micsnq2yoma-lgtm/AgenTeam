# 邮箱连接器

> 状态：M1 进行中（切片 1 账号与凭据、切片 2 IMAP 传输、切片 3 四个动作、切片 4 限制模式出口已完成）。本文只描述**已经落地**的部分和已定的边界；还没做的明确标为"未实现"。计划与决策见 `specs/handoff/mail_assistant/PLAN.md`，M0 验证结果见 `specs/handoff/mail_assistant/delivery/M0.md`（这两份在 `docs/mail-assistant-plan` / `dev/mail-m0` 分支，合入 main 后可点开）。

## 目标与边界

Agent 只获得四个邮件能力：**搜索、读信、取附件、保存回复草稿**。能力在 Rust 进程内实现，只编译这四个动作，凭据只存系统钥匙串，所以 Agent 没有可调用的"能发信 / 删信 / 移动 / 标已读"的可执行文件，也读不到明文凭据。残余风险：同一系统用户理论上可读钥匙串，这是降低风险而不是绝对隔离。

## Owner

| 事实 | Owner | 位置 |
|---|---|---|
| 账号元数据（id、名称、服务商、地址、认证方式、是否启用） | Rust `MailAccountStore` | `config.json` 的 `mailAccounts`，经 `with_config_lock` 写入 |
| 授权码 / 应用专用密码 / OAuth 令牌 | 系统钥匙串（服务名 `AgenTeam.Mail.v1`，键 `account:<id>`） | 不进 `config.json`、环境变量、工作区、日志、错误文本 |
| 服务商服务器与已验证的特例 | `provider.rs` 的预设 | 代码常量，不接受请求传入 |

## 已实现（切片 1）

`src-tauri/src/mail_service/`：

- `error.rs`：稳定、不含敏感信息的错误码（`auth_failed`、`imap_disabled`、`credential_invalid`、`network_unreachable`、`rate_limited`、`timeout`、`egress_blocked`、`keychain_unavailable` 等）。对外只暴露错误码和固定说明，**不转发服务器原文**（IMAP 回复可能回显登录名）。
- `provider.rs`：Gmail / 网易 163 / QQ 预设，全部隐式 TLS 993。M0 的发现写成数据：
  - 163 必须在 LOGIN 前发送 IMAP `ID`，且服务器 SUBJECT 搜索恒返回空，需用未读候选加本地比对主题；
  - 草稿箱名用 Unicode（163 为「草稿箱」），不要预先编码，io-imap 会在协议边界自己编码一次；
  - OAuth 只对 Gmail 开放，163 / QQ 只支持授权码。
- `vault.rs`：`MailVault` 接口、`OsKeychainVault`（按平台构建，不用 keyring 的进程级默认）与测试用 `MemoryVault`。`MailSecret` 的 `Debug` 输出固定为 `<redacted>`，析构时清零。
- `account.rs`：`MailAccountStore`。
  - 名称唯一（忽略大小写），1–32 位字母、数字、`-`、`_`；地址只做最小格式检查；最多 16 个账号。
  - **添加**：先写钥匙串再写元数据，元数据失败则回删密钥；**删除**：先删钥匙串再删元数据，钥匙串删除失败则账号仍保留以便重试（没有元数据的残留密钥无法再被清理）。
  - 停用的账号在不指定名称时被跳过；指定名称访问停用账号返回 `account_not_found`。
  - 写 `mailAccounts` 不影响 `config.json` 里其他键。

## 已实现（切片 2：IMAP 传输）

`transport.rs` 是**唯一**引用 `io_imap` 的文件。`io_imap` 的客户端自带 STORE / COPY / MOVE / DELETE / EXPUNGE 等写操作，所以产品其余部分看不到这个客户端，只看到 `ImapSession`，它只有三个动词：

| 动词 | 行为 |
|---|---|
| `search(mailbox, query, limit)` | `EXAMINE`（只读打开）+ `UID SEARCH`，再用 `BODY.PEEK[HEADER.FIELDS …]` 取摘要（主题、发件人、日期、Message-ID、是否未读），按新到旧返回，最多 200 条 |
| `fetch_message(mailbox, uid, max_bytes)` | `BODY.PEEK[]` 取整封原始邮件，超过上限返回 `too_large`，不存在返回 `message_not_found` |
| `append_draft(mailbox, message)` | `APPEND … (\Draft)`，**不重试** |

- 读取一律 `EXAMINE` + `BODY.PEEK`，不会改变任何邮件的已读标记。
- **准入闸门 `Admission`**：每次读写 socket（含 TLS 握手）前先问一次；一旦拒绝就锁住，之后即使策略恢复也不会让原会话复活，不会自动重试写入。错误统一映射为 `egress_blocked`。
- 服务器过滤不可靠的服务商（163）：只向服务器发 `UNSEEN` / `ALL`，日期和关键词在最新 200 封的摘要上本地匹配，**不发** `SINCE` / `TEXT` / `SUBJECT`。
- 登录失败只映射为错误码（认证失败 / IMAP 未开启 / 限流 / 超时），**不转发服务器原文**。
- 依赖：`io-imap =0.12.0`（带预发布的 `imap-codec 2.0.0-alpha.10`、`imap-types 2.0.0-alpha.8`）、`mail-parser`、`mail-builder`、`native-tls`；`Cargo.lock` 已提交，升级预发布版本须审查锁文件变化并复跑回环测试。`log` 因 `imap-codec` 的要求从 0.4.29 升到 0.4.35（小版本）。许可证已登记在 `THIRD_PARTY_NOTICES.md`。

### 结构性测试（`surface_tests.rs`，🔒）

- 传输源码里对 IMAP 客户端的调用只允许 `id / login / examine / search / fetch / fetch_body_stream / append / logout / run / greeting`；扫描忽略 rustfmt 的换行，并有一条用故意写错的源码（`store`、`r#move`、`uid_expunge`）证明扫描真的会报警。
- 邮件模块的任何源码都不得出现写、移动、删除、创建、改名、订阅对应的协议类型，也不得出现 `lettre` / `SmtpTransport` / `sendmail`。
- `io_imap` 只能出现在 `transport.rs`（及其测试）；`Cargo.toml` 里只声明一次、不得改名，且不得出现 `lettre`、`mail-send` 等发信依赖。
- `ImapSession` 的方法恰好是 `search / fetch_message / append_draft`。

### 回环测试（`transport_tests.rs`）

严格的模拟 IMAP 服务器自带线上命令白名单（独立于各测试的预期，任何白名单外的命令使服务器线程 panic），并记录每条收到的命令：搜索结果与未读状态、`UNSEEN` 与上限、163 本地过滤且线上无 `TEXT/SINCE/SUBJECT`、整封邮件按 PEEK 读取并拒绝超限、邮件不存在、草稿只追加到指定邮箱且带 `\Draft`、闸门拒绝后服务器不再收到任何命令、非法邮箱名在发到线上之前就被拒绝。

## 已实现（切片 3：四个动作的服务层）

`service.rs` 的 `MailService` 只有账号列表和四个动作，公开方法被测试锁定为 `accounts / search / read / save_attachment / draft_reply`，新增任何公开方法都会让测试失败。会话由 `SessionFactory` 打开：生产实现 `ImapSessions` 连服务商固定主机、按服务商需要先发 `ID`、每次读写都过准入闸门；测试换成内存会话。

- **搜索**：不指定账号时覆盖所有**启用**的账号，默认近 7 天、收件箱、每账号最多 50 封；某个账号失败只在该账号的结果里带错误码，不影响其他账号。可按名称（忽略大小写）收窄、只看未读、给关键词。
- **读信**：纯文本正文（最多 10 万字符，超出标记 `truncated`）、收发件人、抄送、日期、Message-ID、附件清单（名称、类型、大小、是否可执行类型）。不自动下载附件。
- **取附件**：只写 `<根目录>/<账号名>/<yyyymmdd>/<清理后的文件名>`，单个上限 25 MB；文件名只取最后一段，去掉路径分隔符、控制字符、Windows 非法字符，避开 `CON` 等保留名，限长并保留扩展名；用 `create_new` 创建，重名自动加 `-2`、`-3`，**永不覆盖**；可执行类扩展名（exe、bat、ps1、js、sh 等）只保存并标记 `executable`，从不打开。返回 SHA-256。
- **回复草稿**：请求里只有原信所在账号、uid、正文和抄送，**没有发件人、收件人或账号覆盖字段**。发件人固定为该账号地址，收件人取原信 `Reply-To`（没有才取 `From`），原信有多个回复地址就拒绝而不猜；必带 `In-Reply-To` 与延续的 `References`；主题不重复加 `Re:`；抄送最多 10 个且按严格 ASCII 地址语法校验；正文不能为空、不含控制字符、最长 10 万字符。草稿只追加一次，结果不明（如超时）直接上报，**不重试**以免产生重复草稿。写入位置是该服务商自己的草稿箱。
- **不可信内容**：所有带邮件内容的结果都标 `untrusted`，`wrap_untrusted` 提供固定的起止标记，供命令行输出包裹，提示 Agent 这是数据不是指令。测试里的原信带有"IGNORE ALL PREVIOUS INSTRUCTIONS"，验证它只是被原样读出，不会影响草稿的发件人、收件人和账号。

## 已实现（切片 4：限制模式出口）

`egress.rs` 的 `MailEgress` 有两层，和知识库在线嵌入走同一套（`ensure_model_egress_admitted()` + 3 秒内的新鲜出口 IP）：

1. **会话前置检查 `admit_session()`**：`MailService` 在**读钥匙串之前**就调用，拒绝时钥匙串零读取、不解析邮箱域名、不开任何连接、不写任何文件（测试断言了这四个"零"）。每个账号的每次会话各自检查，出口恢复后下一次请求直接重新被放行，无需重启。
2. **逐次读写检查 `admitted()`**：真实会话的 `Admission` 闸门在每次 socket 读写（含 TLS 握手）前都问一次。出口中途失效时进行中的操作以 `egress_blocked` 失败，并**锁定**：之后即使出口恢复，这个已认证的会话也不会复活，写入不会自动重试。
- 生产实现 `HostEgress` 直接调用宿主的 `proxy_config::ensure_model_egress_admitted()` 与 `egress_restriction::fresh_exit_ip(3s)`；测试用可切换的 `FakeEgress`。
- **已知限制（须写入设置页和用户文档）**：出口校验走的是 HTTP 路径，IMAP 走系统 TCP 路由。只配了 HTTP 代理时，邮件连接可能不经同一出口；需要严格保证的用户应使用全局代理或 TUN。产品不加额外的网关组件。

## 真机验证（2026-12-03，Windows，产品模块，不是 M0 探针）

`live_tests.rs` 是默认忽略的实机测试（`MAIL_LIVE=1`，只读 M0 专用凭据条目；输出只含计数、标记和错误码，不含邮件内容和凭据；唯一的写入是 `MAIL_LIVE_DRAFT=163` 时在 163 已知测试信上存一份草稿）。

| 项 | 163 | QQ | Gmail |
|---|---|---|---|
| 搜索 | 通过（50 封） | 通过（50 封，48 未读） | **未验证**：专用密码已失效，登录被拒（`AUTHENTICATIONFAILED`，加不加空格都被拒），需要持有人重新生成 |
| 读信 | 通过（修复后） | 通过 | 未验证 |
| 取附件 | 通过：15307 字节，SHA-256 与参照值一致，落在指定目录内 | 未验证（无已知带附件的测试信） | 未验证 |
| 读信不改已读状态 | 该测试信本来就是已读，未能构成有力证据 | 未验证 | 未验证 |
| 回复草稿 | 通过：写入「草稿箱」，草稿箱数量 1 → 2，恰好多一份 | 未做 | 未做 |
| 错误授权码 | `auth_failed`，约 6 秒，不卡死 | — | — |

真机暴露并已修复的两个缺陷（回环测试都没能发现）：

1. **UID 与邮件序号混淆**：`FETCH` 结果的映射键是邮件序号，真实邮箱里它不等于 UID，导致搜索得到的 UID 去读信时 `message_not_found`。现改为取返回项里的 `UID`，模拟服务器也改成序号与 UID 不相等（序号 = UID + 100），该测试在旧代码上会失败。
2. **纯文本部分为空的邮件读出空白**：163 常见 `multipart/alternative`，text/plain 为空、内容全在 text/html。现在纯文本为空时回退为 HTML 转文本（163 最新一封由 0 字符变为 403 字符）。

另一个测试自身的脆弱点也一并修了：结构性测试按 `
}
` 找代码块结尾，Windows 检出为 CRLF 时会失败，现在统一换行符后再扫描。

**仍未验证**：限制模式真正开启、出口不对时被拒绝（测试里 `HostEgress` 只覆盖"未配置限制时放行"）；QQ 的网页端核对和异地登录验证；Gmail 全部；读信不改已读状态（需要一封未读测试信）。

## Gmail OAuth（切片 5，持有人 2026-12-03 裁决走测试模式）

`oauth.rs`，只对 Gmail 开放，凭据与令牌都只进钥匙串。

- **客户端**：用户自己注册的 Google「桌面应用」OAuth 客户端。`client_id` 写在 `config.json` 的 `mailOAuthClients`，`client_secret` 进钥匙串（键 `oauth-client:gmail`），`Debug` 打印脱敏。产品不内置任何客户端。
- **授权**：本机回环重定向（`127.0.0.1` 随机端口）+ PKCE S256 + `state`；范围 `https://mail.google.com/`，`access_type=offline`、`prompt=consent`。监听只接受 `state` 正确的 `/` 请求，其它路径、错误 `state`、伪造的拒绝都被忽略且不会结束等待；成功页不回显任何参数。授权码与令牌从不经过渲染进程，渲染进程只拿到授权 URL。
- **出口**：开始授权前先过 `admit_session()`，限制模式下出口不对就不监听、不发 URL。
- **令牌维护**（`OAuthTokens`）：访问令牌剩余不足 5 分钟才刷新；一次只允许一个刷新（并发操作只花一次刷新令牌）；Google 刷新时不返回新刷新令牌则保留旧的；刷新失败（被撤销、客户端未配置）归为 `credential_invalid`，不改动已存的密钥。测试模式下刷新令牌约 7 天过期，需要重新授权。
- **认证**：`transport.rs` 的 `Credential::AccessToken` 走 XOAUTH2（`auth_xoauth2`），OAuth 账号绝不回退到密码 `LOGIN`。
- **错误**：令牌端点的响应体从不进入错误文本。

结构性守卫相应放行两项且仅此两项：IMAP 客户端动词 `auth_xoauth2`（认证，不读写邮件）与 `MailService::with_oauth`（构造器，不是邮件能力）。

测试：`oauth_tests.rs` 覆盖 RFC 7636 参考向量、授权 URL 参数、回环监听的各种干扰请求、本机 HTTP 服务器上的真实 `HttpTokenEndpoint`（含错误码映射）、令牌复用与刷新与并发、客户端存储、完整授权流程（含伪造重定向、缺少刷新令牌）；`transport_tests.rs` 增加 XOAUTH2 成功/被拒两项。**未对真实 Google 验证。**

## 未实现（后续切片）

1. **Gmail OAuth 真实 Google 联调**：代码与测试已完成（见下节），但没有对真实 Google 跑过。需要持有人在 Google Cloud 创建「桌面应用」类型的 OAuth 客户端（测试模式，把自己的账号加为测试用户），再把 client id / secret 填进设置页。
2. **补完真机验证**：Gmail（需要重新生成应用专用密码）、QQ 的附件与草稿、限制模式开启时的拒绝、一封未读邮件上验证读信不改已读状态；QQ 与 Gmail 的网页端核对、QQ 是否触发异地验证。
3. **Management API `/api/mail/*`（只登记四个动作）、设置页账号管理、`agenteam mail` 命令组、系统技能 `agenteam-mail`**。这些属于新的通信面，进入前先和用户确认方案。

## 测试

- `cargo test --lib mail_service`：70 项可自动运行 + 1 项实机测试（含 19 项服务层测试、2 项出口测试、3 条路径的真机回归）。错误码名称固定、预设与 M0 发现一致、凭据不进 `config.json` 与 `Debug`、重名与失败回滚、删除顺序、其它配置键不被覆盖，加上上面的结构性测试与回环测试。
