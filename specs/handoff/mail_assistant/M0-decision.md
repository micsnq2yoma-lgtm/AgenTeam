# M0 架构决策（已裁决）

## 调研结论

Himalaya v3.0.0 的 Cargo.toml 选择 io-imap 0.12.0。已在 Windows 下载并检查发布 crate 的 Cargo.toml 和 README。库要求 Rust 1.89，仓库固定 1.92.0；许可证 MIT OR Apache-2.0。库提供 RFC 2971 ID、搜索、FETCH、APPEND 和 TLS。它同时提供 STORE、MOVE、EXPUNGE 与文件夹操作。client/std/TLS features 按客户端层级分组，没有按 IMAP 动词裁剪的 feature。关闭默认 features 再启用 std 仍会带入 client。

来源：[上游固定版本清单](https://github.com/pimalaya/himalaya/blob/v3.0.0/Cargo.toml)；[发布 crate 的 features](https://docs.rs/crate/io-imap/0.12.0/features)；[协议覆盖](https://docs.rs/crate/io-imap/0.12.0)。

## 裁决

采用 Rust 进程内方案，允许 io-imap 私有依赖编译完整的 IMAP 客户端能力。MailService 通过一个私有模块接入，禁止为依赖改名。回环测试检查实际发出的命令以及读取正文、附件和写入草稿时的参数。产品入口不接受任意协议命令。

## 后续验收

M0 选型和回环探针有条件通过。Windows 与各服务商的已验证结果、真机待办见[交付报告](delivery/M0.md)。M1 引入产品依赖时，同时迁移清单和源文件的唯一允许路径。在 THIRD_PARTY_NOTICES.md 登记 imap-codec 2.0.0-alpha.10 和 imap-types 2.0.0-alpha.8，核对许可证与归属。提交产品 Cargo.lock，CI 使用 --locked；升级预发布版本须审查锁文件变化，复跑回环及 Windows 验收。

## 复审决定与 M1 设计约束

复审已接受防改名守卫、Windows CI、带名称及版本的 ID。163 同账号实测省略 ID 时 EXAMINE 失败，发送 ID 后能打开收件箱。Gmail、163 待各准备唯一未读样本再测；三家网页观察及 QQ 设备验证结果仍待回传。

dev/mail-m0 不合入 main。M0 关闭并获准启动 M1 后，M1 分支先同步最新 main，按新基线使用 agenteam CLI 和 AGENTEAM_* 环境变量。迁移私有依赖守卫与回环测试时移除或排除 mail_qa.rs、mail_qa_window.rs、main.rs 验收分支、mail-m0-qa 特性以及相应的页面、构建引用和 CI 步骤。新增程序入口或窗口须先反馈。

### 限制模式受管出口（设计提案，待验收）

由 Rust MailService 从同一个受管出口取得核验和 IMAP 传输。候选方案是固定出口的受管网关：网关必须保证核验请求和邮箱 TCP 隧道使用同一固定公网出口，包括地址族、路由和 NAT。普通系统代理配置、相同的代理地址或一次独立 HTTPS 探测均不足以提供此保证。M1 先核实部署是否具备这一能力；无可靠保证时，在邮箱 DNS、凭据读取和连接前返回出口受阻。

Rust 将准入绑定到网关身份、路由版本、允许的公网地址与有效期，仅通过该网关连接允许的邮箱主机和端口；邮箱 TLS 由客户端端到端验证。撤销、过期、网关切换或隧道断开即关闭连接，重连需重新核验，禁止回退直连。离线验收使用回环网关、核验端及模拟邮箱，断言路由不一致时邮箱收到零连接，许可失效后不再写入，隧道失败时无直连。真实部署还需验证网关的固定出口保证。