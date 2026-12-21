# SES-4 验收

基线 225070e3a。修前 Rust 42 通过、3 失败（停止与协作准入、后台默认、来源往返），Vitest 并发 5 个请求只有 1 个送达，无 Tab 路由缺少请求标识。

- Windows Rust 1.92 本地离线构建，使用 Windows SDK mt 为测试可执行文件嵌入 Common Controls v6 清单。113 项通过，定向覆盖 notification、ses4、session_goal、前后台认领、audience、inbox、后台等待及系统任务创建。
- Vitest 11 文件 255 项通过，含通知服务、TabProvider、托盘、session-read、watch-deliver、result-mode、drain-handler 和会议回执。扩展运行 483/485，reply-body 与 channel-handoff 两项因 Windows 创建符号链接 EPERM 未通过，交 Linux CI 验证。
- tsc --noEmit、改动文件 ESLint --max-warnings=0、测试分类通过。depcruise 0 错误、18 警告。未实机触发系统弹窗。
