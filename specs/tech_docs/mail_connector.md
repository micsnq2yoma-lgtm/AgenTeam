# 邮箱连接器

> 状态：M1 进行中（切片 1 账号与凭据、切片 2 IMAP 传输已完成）。本文只描述**已经落地**的部分和已定的边界；还没做的明确标为"未实现"。计划与决策见 `specs/handoff/mail_assistant/PLAN.md`，M0 验证结果见 `specs/handoff/mail_assistant/delivery/M0.md`（这两份在 `docs/mail-assistant-plan` / `dev/mail-m0` 分支，合入 main 后可点开）。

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

## 未实现（后续切片）

1. XOAUTH2 认证与令牌刷新（随 Gmail OAuth 一起做）。传输层已有 `ID` 命令、超时和大小上限，但 TLS 握手与真实服务商仍只有 M0 探针验证过，尚未在产品里跑过真机。
2. 四个动作的服务层（搜索、读信、取附件、保存回复草稿）：账号解析、取凭据、构造 `ImapTransport`、MIME 解析与附件落盘、不可信内容标记。
3. 草稿只能写回原信所在账号、必带 `In-Reply-To` / `References`、收件人取 `Reply-To` 优先。
4. 限制模式接入：读凭据、解析域名、建立连接之前先过 `proxy_config::ensure_model_egress_admitted()`；出口失效即中止进行中的会话，不自动重试写入。已知限制：出口校验走 HTTP 路径，IMAP 走系统 TCP 路由，仅配 HTTP 代理时邮件连接可能不经同一出口，需严格保证者应使用全局代理或 TUN。
5. Gmail OAuth（测试模式，持有人 2026-12-03 裁决）：本机回环授权、PKCE、令牌只进钥匙串、刷新与过期处理。
6. Management API `/api/mail/*`（只登记四个动作）、设置页账号管理、`agenteam mail` 命令组、系统技能 `agenteam-mail`。这些属于新的通信面，进入前先和用户确认方案。

## 测试

- `cargo test --lib mail_service`：28 项。错误码名称固定、预设与 M0 发现一致、凭据不进 `config.json` 与 `Debug`、重名与失败回滚、删除顺序、其它配置键不被覆盖，加上上面的结构性测试与回环测试。
