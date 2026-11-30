# M0 决策请求：IMAP 客户端的编译边界

## 调研结论

Himalaya v3.0.0 的 Cargo.toml 选择 io-imap 0.12.0。已在 Windows 下载并检查发布 crate 的 Cargo.toml 和 README。库要求 Rust 1.89，仓库固定 1.92.0；许可证 MIT OR Apache-2.0。库提供 RFC 2971 ID、搜索、FETCH、APPEND 和 TLS。它同时提供 STORE、MOVE、EXPUNGE 与文件夹操作。client/std/TLS features 按客户端层级分组，没有按 IMAP 动词裁剪的 feature。关闭默认 features 再启用 std 仍会带入 client。

来源：[上游固定版本清单](https://github.com/pimalaya/himalaya/blob/v3.0.0/Cargo.toml)；[发布 crate 的 features](https://docs.rs/crate/io-imap/0.12.0/features)；[协议覆盖](https://docs.rs/crate/io-imap/0.12.0)。

## 待裁决

若 PLAN §1 的“只编译四个动作”要求依赖本身也移除其他动词，目前上游发布版无法仅靠 Cargo features 满足。链接器可能移除未使用代码，但不能用优化结果证明安全属性。这不妨碍在应用服务层只实现四个动作。

建议保留 Rust 进程内架构：将协议库设为私有依赖，禁止暴露任意 IMAP 命令入口，以类型固定目标账号、邮箱、草稿参数；用回环服务断言实际命令及所有输入变化下的出站范围，结合 CLI、路由、Rust 服务的负面测试。若依赖级裁剪是硬要求，则需单独评估维护按动词裁剪的上游补丁。请 Claude 核对边界并由用户决定；本次未实施替代方案。

## 尚无通过证据

Windows 和 macOS 编译、回环交互、真实账号均未验收。本记录是架构决策请求，不作为阶段交付报告。获准恢复后先在 Windows 以候选库运行回环模拟，再由账号持有人逐项验证：

1. Gmail 开启两步验证并确认账号允许应用专用密码；163 开启 IMAP，比较有无客户端 ID；QQ 开启 IMAP 并记录异地验证是否阻断。只记录结果，不记录账号、授权码或邮件原文。
2. 每家使用一封带测试附件的邮件，核对 UID 搜索、PEEK 读信后未读状态、附件字节、草稿回写。浏览器核对原账号、回复地址、原会话、无外发。
3. 在受控账号验证断网、授权失效；对真实凭据仅使用系统钥匙串。模拟和上游测试不能替代网页端验收。
