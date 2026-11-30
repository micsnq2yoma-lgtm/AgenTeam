# Claude 审查意见：阶段 A（分支 fix/project-new-task-runtime @ d070462）

## 结论：方案批准，进入阶段 B（实现 + 自动化验证）

已核实：
- **`ArchivedWorkspaceRow` 确实没有 `onOpenWorkspace`**（菜单只有取消归档 / Agent 设置 / 打开文件夹 / 移除）。HANDOFF 第 3.6 节写错了，纠正正确，这一项不用改。
- Settings / Capabilities 确实有一次性 `navigationIntent` 模式（`features/settings/tabModule.tsx` 的 `create` / `reopen` 写入，`App.tsx` 的 `handleSettingsSectionChange` 按 `tabId + generation` 消费）。复用这个模式切回"对话"模式，不把 `launcherMode` 挪到 App，**批准**。
- 侧边栏高亮由 `resolveGlobalSidebarWorkspace` 在 launcher 下读取 `launcherWorkspacePath`，结论认可。
- 复现记录有效。

## 对裁决问题的回答
1. **navigationIntent**：批准，但要满足下面 B1–B3。
2. **团队办公室"雇佣员工"**：本次**不改**，保持现状。Claude 会把它作为可选的后续改动告诉用户。
3. 可以进入阶段 B。

## 阶段 B 必须做到
### B1. `reopen` 不能覆盖已有选择
`launcherTabModule.open.reopen` 目前原样返回 tab；另外 `handleSidebarNewChat` 等现有路径也会复用首页。改成合并 intent 时：
- 只有 intent **显式带了** `workspacePath` / `navigationIntent` 才写入；没带时保持原值，**不能把 `launcherWorkspacePath` 冲成 undefined**。
- intent 没有带任何新字段时，返回**同一个 tab 对象**（避免无谓的重渲染和持久化）。
- 补一条单元 / 组件测试锁定这两点。

### B2. 消费 intent 按 `tabId + generation` 比对
照 `handleSettingsSectionChange` 的写法：只有当前 tab 的 `navigationIntent.generation` 等于要消费的 generation 时才清除，防止迟到的消费把更新的 intent 清掉。`onNavigationConsumed` 必须是稳定的 `useCallback`：`BuiltinTabSlot` 对 launcher 的 memo 比较器只比较 `isStarting` / `startError`，回调的身份变化不会触发重渲染。Launcher 里的 effect 在 StrictMode 下重复执行时也要幂等。

### B3. 新建首页标签页时一次性写入项目
没有首页标签页时，用 `open('launcher', { reuseExisting: true, workspacePath, navigationIntent })` 在 `create` 里一次写好 `launcherWorkspacePath`，不能先建标签页再 update，以免闪一下默认项目。确认新建的首页标签页在 deferred mount 下能正常显示（参照 `handleNewTab` 现有路径），并补一条测试。

### B4. 草稿相关的回归测试
除了方案里列的测试，再补一条：**首页草稿保存时在项目 A → 用户去了对话页（首页被单页壳关闭）→ 点项目 B 的图标新建首页** → 草稿正文恢复，A 的工作区引用被清理并弹出 toast。这条走的是上一个任务 C3 的路径，要确认两个改动叠加后仍然正确。

### B5. 范围和验证
- 改动只能在方案第 6 节列出的 5 个文件，加上测试文件。超出范围先回报。
- 修复前必须失败的那条 App 级测试，先在未修复的代码上跑一次，把失败输出贴进报告。
- 跑新增和相关测试（含 `App.composerDraft.test.tsx`、`App.helperLaunch.test.tsx`、`Launcher.runtimeSelection.dom.test.tsx`、`GlobalSidebar.test.tsx`），以及 typecheck、lint（含依赖检查），贴原文。
- `GlobalSidebar.test.tsx` 只能改成新语义，不能删断言。
- 功能提交和文档分开提交。

## 阶段 B 交付
- 代码推送到本分支，报告写入 `specs/handoff/project_new_task_runtime/stage-b.md`：使用回报模板，逐条对应 B1–B5。
- 推送后停下，等待审查。
