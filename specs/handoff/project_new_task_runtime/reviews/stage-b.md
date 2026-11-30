# Claude 审查意见：阶段 B（分支 fix/project-new-task-runtime @ dc8dd8b + d76375a）

## 结论：代码批准，进入阶段 C（桌面端验收）

Claude 逐行审查了功能提交 `dc8dd8b` 的 5 个源文件：
- **B1 通过**：`reopen` 只在 intent 显式带了字段、并且值确实变化时才生成新对象，否则返回原 tab；`workspacePath` 未传时不会覆盖已选项目。`handleSidebarNewChat` 等现有复用路径不受影响。
- **B2 通过**：`handleLauncherNavigationConsumed` 是 `useCallback`，按 `generation` 比对后才清除；Launcher 把回调放进 ref，effect 只依赖 `chatModeNonce`，StrictMode 下重复执行是幂等的（重复 `setLauncherMode('chat')`，重复消费会被 generation 比对挡住）。`useCallback` 写在 `isDeferred` 的提前 return 之前，没有违反 hooks 规则。
- **B3 通过**：`create` 一次性写入 `launcherWorkspacePath` 和 `navigationIntent`。
- **B4、B5 通过**：草稿叠加用例、修复前失败的输出、测试 / typecheck / lint 都有原文；依赖检查仍是 17 条基线警告；功能提交和文档分开提交。
- 额外核对：侧边栏可点的项目（`isProjectActiveForUser` 且是可用的 Agent 工作区）都包含在 Launcher 的 `visibleProjects`（`isProjectVisibleToUser && isProjectActiveForUser`）里，不会出现"点了某项目、首页却回退到默认项目"的情况。`WorkspaceTree` 的 `onOpenWorkspace` 只有项目行图标在用，`/init` 仍然走原来的 `handleOpenWorkspace`。

## 记录在案，不要求修改
1. `GlobalSidebar` 的 `onNewTaskInWorkspace` 是可选 prop，缺省时回落到旧路径。App 总会传这个 prop，所以这个回落分支实际不会被用到。可以接受，以后有人整理时再收紧。
2. **埋点变化**：旧路径在打开项目时会经 `handleLaunchProject` 记录 `surface: 'global_sidebar'`；新路径打开首页时不再记录，直到用户发送消息，才按首页发送记录为 `launcher_input`。也就是说，"从项目行新建任务"这个来源在统计里看不到了。阶段 C 报告和最终合并说明里写明这一点即可，不用修。

## 阶段 C：桌面端验收
- 按 `HANDOFF.md` 第 5 节手动验收表，在真实 Tauri 桌面端（连接真实 Sidecar）逐条实测 **T1–T7**，每条写 通过 / 失败 / 未测。
- **T2 要拍清楚**：切换运行环境前后各截一张（工具栏显示的运行环境名称不同），发送后再截一张对话页（能看出新会话用的是所选运行环境）。测试完可以把运行环境切回原来的值，因为切换会改写这个项目 Agent 的默认运行环境；在报告里说明是否已经恢复。
- 每张截图都要单独截，并在报告里列出每张截图的 MD5，确认互不相同。截图放在 `stage-c/` 下，尽量不要截进真实会话标题；避免不了时在报告里说明。
- 报告写入 `specs/handoff/project_new_task_runtime/stage-c.md`，推送后停下。不要合并，不要开 PR。
