# SES-8 验证

- 修前最后一次 idle 丢失，Vitest 1 失败、9 通过。版本与忙因断言、Query 和 drain 清零测试均先失败。首轮 CI 暴露底层模块逆向依赖，改由 session-core 发布活动变更。修后 11 个文件 172 项通过，包含活动上报、Goal、scheduled-turns、两类队列、内置轮次、watch 和 Runtime 边界。
- Rust 修前复现断网后手动暂停未递增控制版本、取消休眠时丢失检查所有权。修后 110 项通过。过滤器为 session_goal、session_activity、network_resume、wake_policy、wait_replay_and_aba、inbox::watch、agent_network::returns。覆盖精确依赖重启复读、重复结清、旧代次、回执临时拒绝、回传丢失、挂起双检和结束条件。
- Windows 使用 cargo test --lib --no-run 生成测试程序，副本用 Windows SDK mt.exe 加载 Common Controls v6 清单后执行。产品构建配置未改动。
- npm run typecheck、变更 TS 的 ESLint --max-warnings=0、git diff --check 通过。已核对 clippy.toml 禁用调用及修改范围。
- 本地未跑真实跨设备断网与杀进程桌面端到端演练。复核时建议同时发两笔请求、加入独立 watch 和有期限的外部等待，逐个结清，验证最后一次解除后只续跑一轮。另验出口暂停期间手动再暂停，恢复联网后仍暂停。