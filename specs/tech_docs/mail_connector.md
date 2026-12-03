# 邮箱连接器

> 状态：M1 进行中。本文只描述**已经落地**的部分和已定的边界；还没做的明确标为"未实现"。计划与决策见 `specs/handoff/mail_assistant/PLAN.md`，M0 验证结果见 `specs/handoff/mail_assistant/delivery/M0.md`（这两份在 `docs/mail-assistant-plan` / `dev/mail-m0` 分支，合入 main 后可点开）。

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

## 未实现（后续切片）

1. IMAP 传输：带准入闸门的流、`ID` 命令、XOAUTH2、超时与大小上限（M0 探针已验证的写法，待迁移为产品模块并迁移依赖防改名守卫）。
2. 四个动作的服务层，以及"不存在发送 / 删除 / 移动 / 标已读"的结构性测试（线上命令白名单、源码禁用词、公开接口只有四个动作）。
3. 草稿只能写回原信所在账号、必带 `In-Reply-To` / `References`、收件人取 `Reply-To` 优先。
4. 限制模式接入：读凭据、解析域名、建立连接之前先过 `proxy_config::ensure_model_egress_admitted()`；出口失效即中止进行中的会话，不自动重试写入。已知限制：出口校验走 HTTP 路径，IMAP 走系统 TCP 路由，仅配 HTTP 代理时邮件连接可能不经同一出口，需严格保证者应使用全局代理或 TUN。
5. Gmail OAuth（测试模式，持有人 2026-12-03 裁决）：本机回环授权、PKCE、令牌只进钥匙串、刷新与过期处理。
6. Management API `/api/mail/*`（只登记四个动作）、设置页账号管理、`agenteam mail` 命令组、系统技能 `agenteam-mail`。这些属于新的通信面，进入前先和用户确认方案。

## 测试

- `cargo test --lib mail_service`：错误码名称固定、预设与 M0 发现一致、凭据不进 `config.json` 与 `Debug`、重名与失败回滚、删除顺序、其它配置键不被覆盖。
