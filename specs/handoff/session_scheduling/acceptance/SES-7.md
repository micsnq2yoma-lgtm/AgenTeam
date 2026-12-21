# SES-7 验收

- 基线 4d69dc4cb。先写 Rust 测试，首次 cargo test --lib task_scheduler::wake 因缺少 Gate、decide、snapshot 和 freeze 等接口编译失败。此处为新增接口的编译红灯。
- Windows Rust 1.92，按 CI 准备签名 CLIProxy、资源和 Common Controls 清单。cargo test --lib --no-run 后执行测试二进制，过滤 wake_policy::、task_scheduler::、task_trigger::、session_activity::、im::，439 通过，0 失败。
- 验证逻辑 human、平台帧重组、巡检折叠保留原载荷、已领取与手动及订阅和恢复保护、冷却与免打扰、准入与释放、无变化检测、可丢范围、活动摘要、跟随身份冻结和旧队列恢复。显式巡检、免打扰和跟随使用来源契约测试，未配置真实用户任务。
- ESLint --max-warnings=0、tsc --noEmit、git diff --check 通过。共享依赖缺少 ACP unstable，类型检查临时使用项目锁定的 SDK 2.12.0。核对 clippy.toml、TaskWithDocs 和 TaskProjection 所有字面量。未改 IM 重组、buffer、Task 磁盘字段及共享 JSON。
