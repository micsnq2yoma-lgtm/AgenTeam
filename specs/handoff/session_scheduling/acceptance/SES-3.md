# SES-3 验收

- 红灯。ProjectManagement.test.tsx 在第二项审批断言失败。Rust require_all_real_artifacts_and_acceptance_then_preserve_history 在 awaitingAcceptance 返回 Null 处失败，另 23 项通过。
- 绿灯。Vitest unit 和 DOM 共 27 文件 191 项通过，含四类跳转、同会话独立审批、全部决策、延后恢复与按票计数。Rust matter:: 和 session_activity:: 共 34 项通过，覆盖验收预检、交付换版、代次隔离、处置结果与在途回答保护。
- Windows 用 cargo test --locked --lib --no-run 编译，本机测试副本用 mt.exe 补入 Common Controls 清单后运行。未改产品打包。TypeScript、ESLint --max-warnings=0 及 git diff --check 通过。depcruise 0 错误，18 条警告。已核对 clippy.toml 禁用项。
- 桌面联调建议在同一会话保留业务决策并再触发权限请求，核对两票、原会话拒绝后只剩业务决策、延后到期恢复和待验收文件失效后的拒绝。未执行真实桌面跨进程联调。
