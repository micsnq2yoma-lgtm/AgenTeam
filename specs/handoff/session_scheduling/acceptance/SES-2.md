# SES-2 验收

- DOM 红灯为空实现找不到“等你”按钮。实现后五种标签、空态、会话和事项回调及加载期双事件覆盖通过。Vitest dom + unit 筛选 global-sidebar project-management useSessionActivity employeeCapsules，共 15 文件 171 项通过。
- tsc --noEmit、ESLint --max-warnings=0、git diff --check、verify-no-myagents 通过。depcruise 0 错误，18 警告。
- Rust 先写 dispatch_wait_priority_and_snooze_boundary，覆盖运行期、独立请求计数、优先级、延后到点和清除。本机缺 Cargo，未执行 Rust 红灯，编译与测试依赖 PR CI。
- 桌面复验路径为主会话派单两次后退出运行，检查子任务数。添加待决策后延后并等待到期。分别点击胶囊确认原会话和对应事项详情。未执行真机验收。
