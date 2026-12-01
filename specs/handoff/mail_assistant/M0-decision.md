# M0 架构决策（已裁决）

## 调研结论

Himalaya v3.0.0 的 Cargo.toml 选择 io-imap 0.12.0。已在 Windows 下载并检查发布 crate 的 Cargo.toml 和 README。库要求 Rust 1.89，仓库固定 1.92.0；许可证 MIT OR Apache-2.0。库提供 RFC 2971 ID、搜索、FETCH、APPEND 和 TLS。它同时提供 STORE、MOVE、EXPUNGE 与文件夹操作。client/std/TLS features 按客户端层级分组，没有按 IMAP 动词裁剪的 feature。关闭默认 features 再启用 std 仍会带入 client。

来源：[上游固定版本清单](https://github.com/pimalaya/himalaya/blob/v3.0.0/Cargo.toml)；[发布 crate 的 features](https://docs.rs/crate/io-imap/0.12.0/features)；[协议覆盖](https://docs.rs/crate/io-imap/0.12.0)。

## 裁决

采用 Rust 进程内方案，允许 io-imap 私有依赖编译完整的 IMAP 客户端能力。MailService 通过一个私有模块接入，禁止为依赖改名。回环测试检查实际发出的命令以及读取正文、附件和写入草稿时的参数。产品入口不接受任意协议命令。

## 后续验收

M0 选型和回环探针有条件通过。Windows 与各服务商的已验证结果、真机待办见[交付报告](delivery/M0.md)。M1 引入产品依赖时，同时迁移清单和源文件的唯一允许路径。在 THIRD_PARTY_NOTICES.md 登记 imap-codec 2.0.0-alpha.10 和 imap-types 2.0.0-alpha.8，核对许可证与归属。提交产品 Cargo.lock，CI 使用 --locked；升级预发布版本须审查锁文件变化，复跑回环及 Windows 验收。
