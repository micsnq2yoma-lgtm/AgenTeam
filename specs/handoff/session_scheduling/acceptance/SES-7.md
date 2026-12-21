# SES-7 验收

- 基线 4d69dc4cb。先写 Rust 测试，首次 cargo test --lib task_scheduler::wake 因缺少 Gate、decide、snapshot 和 freeze 等接口编译失败。此处为新增接口的编译红灯。
- Windows Rust 1.92，按 CI 准备签名 CLIProxy、资源和 Common Controls 清单。cargo test --lib --no-run 后执行测试二进制，过滤 wake_policy::、task_scheduler::、task_trigger::、session_activity::、im::，439 通过，0 失败。
- 验证逻辑 human、平台帧重组、巡检折叠保留原载荷、已领取与手动及订阅和恢复保护、冷却与免打扰、准入与释放、无变化检测、可丢范围、活动摘要、跟随身份冻结和旧队列恢复。显式巡检、免打扰和跟随使用来源契约测试，未配置真实用户任务。
- ESLint --max-warnings=0、tsc --noEmit、git diff --check 通过。共享依赖缺少 ACP unstable，类型检查临时使用项目锁定的 SDK 2.12.0。核对 clippy.toml、TaskWithDocs 和 TaskProjection 所有字面量。未改 IM 重组、buffer、Task 磁盘字段及共享 JSON。

## #417 复核返工

- 提取原有等待、准入行为后执行 ses7_ 四项测试，修前 0/4。会话忙误拦 detector，重复停靠记了 4 次而非 2 次，唤醒沿用旧任务，拒绝时 started=true、released=false 并返回错误。
- 改为探测后按会话状态等待未绑定的已提交激活，等待期间重读任务并检查关停。同一轮相同 Park 原因仅记录一次。预算拒绝先释放创建锁和预留，再按原 owner 清理策略返回 Continue。全局锁中毒可恢复，非法截止时间记错误。
- Windows 最终五组 Rust 443/443，通过实际预留和重新取得生命周期锁验证拒绝清理。无 AppHandle 的测试未调用真实 sidecar。Clippy --locked --all-targets 禁用方法与宏门禁、ESLint、TypeScript 和 diff 检查通过。
