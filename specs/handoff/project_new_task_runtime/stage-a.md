## 阶段 A 回报

- **本地 HEAD / 分支**：`0d42f4c20`（基于 `origin/claude/compassionate-planck-48pty4` 新建） / `fix/project-new-task-runtime`
- **做了什么**：
  1. 拉取 `origin/claude/compassionate-planck-48pty4` 并新建工作分支 `fix/project-new-task-runtime`。
  2. 阅读 `CLAUDE.md`、`specs/handoff/project_new_task_runtime/HANDOFF.md`、`specs/tech_docs/session_architecture.md` §2.2、`specs/tech_docs/multi_agent_runtime.md`、`specs/tech_docs/react_stability_rules.md`。
  3. 逐条核实 `HANDOFF.md` 第 3 节的代码事实（含行号与所有调用方）。
  4. 在本机通过 `npm.cmd run dev:web` + 无头 Edge（Playwright）复现了问题：
     - 首页（Launcher）存在运行环境切换按钮（`Claude Agent SDK` / `title="Runtime: AgenTeam (Claude Agent SDK)"`）及“对话 / 知识库”模式切换；
     - 悬停项目行 `AgenTeam` 并点击右侧“创建新任务”图标（`aria-label="在此项目创建新任务"`）后，页面直接切入对话页（出现对话页顶栏 `新任务` 按钮、离开首页模式切换），输入框工具栏**没有运行环境切换按钮**（`runtimeBtn: null`）。
     - 复现脚本实跑输出原文：
       ```text
       1) Launcher state: {"hasTextarea":1,"hasLauncherModeSwitch":true,"runtimeBtn":{"text":"Claude Agent SDK","aria":"","title":"Runtime: AgenTeam (Claude Agent SDK)"}}
       2) Clicked project: AgenTeam aria-label: 在此项目创建新任务
       3) After clicking project new-task icon: {"hasTextarea":1,"hasLauncherModeSwitch":false,"hasChatHeaderNewTask":true,"runtimeBtn":null}
       ```
     - （注：本机正式版 `AgenTeam.exe` 当时处于运行状态，阶段 A 复现使用 `dev:web` 隔离验证，阶段 C 手动验收将在真实 Tauri 桌面端连接真实 Sidecar 完成。）
  5. 按第 4 节约束制定实现方案，并逐条回答第 4.3 节的全部 6 个问题。未修改任何功能代码。

- **结论 / 方案**：

### 一、第 3 节代码事实核实结果

| # | 文档陈述 | 核实结果 | 代码依据 |
|---|---|---|---|
| 1 | 项目行按钮链路：`GlobalSidebar` `WorkspaceRow` → `onOpenWorkspace` → `handleOpenWorkspace`（`touchProject` + 关闭浮层）→ `App` `handleOpenWorkspaceFromSidebar`（`createNewTab` + `openLaunchTabNow` + `handleLaunchProject` 直接进 pending Chat） | **属实**（文件路径为 `src/renderer/components/global-sidebar/GlobalSidebar.tsx`） | `GlobalSidebar.tsx:894-911, 1887, 2123-2132`；`App.tsx:3154-3186` |
| 2 | 运行环境在启动那一刻确定；runtime-backed 会在切换前调用 `createSession` 预创建会话并启动 Sidecar | **属实** | `App.tsx:1964-2035` |
| 3 | 首页通过 `handleLauncherRuntimeChange` → `patchAgentConfig(agentId, { runtime })` 写入 Agent 偏好，控件为 `BrandSection` 的 `LauncherRuntimeToolbarControl`；Chat 页无该控件 | **属实** | `Launcher.tsx:238, 751-780, 1180` |
| 4 | 首页选中项目由 `LauncherTab.launcherWorkspacePath` 决定，App 写入入口为 `handleLauncherWorkspaceSelectionChange` | **属实** | `features/launcher/tabContract.ts:3-6`；`features/launcher/tabModule.tsx:60`；`App.tsx:466-475` |
| 5 | 侧边栏“创建新任务” `handleSidebarNewChat` 聚焦最左首页标签页或调 `handleNewTab`；单页壳切换时关闭非当前标签页 | **属实** | `App.tsx:902-907, 3130-3152` |
| 6 | `handleOpenWorkspaceFromSidebar` 的其他调用方：`/init`（`GlobalSidebar.tsx:1507`）、团队办公室 `onHireEmployee`（`App.tsx:4657`）、`ArchivedWorkspaceRow` 的 `onOpenWorkspace`（约 2014 行） | **部分不符**：前两处属实；**`ArchivedWorkspaceRow` 并不存在 `onOpenWorkspace`**。第 2014 行实际是 `WorkspaceRowProps.onOpenWorkspace`，而 `ArchivedWorkspaceRow` 位于第 2339–2389 行，仅提供取消归档 / Agent 设置 / 打开文件夹 / 移除 4 个菜单项，没有“创建新任务”入口 | `GlobalSidebar.tsx:1507, 1984-1992, 2014, 2339-2389`；`App.tsx:4657` |

### 二、逐条回答第 4.3 节问题

1. **当前已经在首页、且首页选中的是另一个项目时，点项目行图标**：
   - **行为**：复用当前已挂载的首页标签页，将 `launcherWorkspacePath` 更新为被点项目的 `project.path`。
   - **草稿处理**：`Launcher` 派生的 `selectedWorkspace` 随之变化，触发 `BrandSection.tsx:338-366` 既有的 `useEffect([selectedProject?.path])`：调用 `inputRef.current?.clearWorkspaceBoundDraft()` 清理旧项目的 `@myagents_files/...` 引用与拖拽图片，若存在 `stagedCron` 一并清理；只要实际清理了任意一项，即弹出 `toasts.workspaceAttachmentsCleared` toast，**草稿正文原样保留**。
   - **副作用核查**：无异常副作用。
     - 若点击的正是当前首页已选中的同一项目，`workspacePathsEqual(previous, next)` 为 `true`，effect 直接 return，不清理草稿也不误弹 toast；
     - 在 rail 浮层模式下，同 Tab 更新时 `activeTabIdRef.current === sourceActiveTabId`，`GlobalSidebar` 会在 handler 返回 `true` 后继续执行 `touchProject(project.id)` 与 `closeFlyout()`，浮层可正常收起。

2. **首页当前处于“知识库”模式（`launcherMode === 'knowledge'`）时，点项目行图标**：
   - **不把 `launcherMode` 状态挪到 App**，`launcherMode` 继续作为 `Launcher.tsx` 内部 `useState<LauncherMode>('chat')`，不新增跨组件状态 owner。
   - **做法**：复用本仓库 `SettingsTab` / `CapabilitiesTab` 已有的 **one-shot `navigationIntent` 模式**（见 `src/renderer/features/settings/tabModule.tsx:31-66` 与 `App.tsx:3205-3210, 4248-4257`）：
     1. 在 `LauncherTab`（`tabContract.ts`）和 `LauncherOpenIntent`（`tabModule.tsx`）新增可选字段 `navigationIntent?: { generation: number; mode: 'chat' }`；
     2. `App.tsx` 中新的 `handleNewTaskInWorkspace(project)` 调用 `tabWorkspaceController.open('launcher', { reuseExisting: true, workspacePath: project.path, navigationIntent: { generation: tabWorkspaceController.nextIntentGeneration(), mode: 'chat' } })`；
     3. `LauncherTabRenderer` 将 `tab.navigationIntent?.generation` 作为 `chatModeNonce` 及消费回调 `onNavigationConsumed` 传给 `Launcher`；
     4. `Launcher.tsx` 中用 `useEffect` 监听 `chatModeNonce`：当存在未消费的 `chatModeNonce` 时调用 `setLauncherMode('chat')` 并回调 `onNavigationConsumed()` 清除该一次性 intent（用户之后再次手动切到知识库完全不受影响）。
   - 若用户原本在其他页面（非 Launcher），`open('launcher', ...)` 新建的首页标签页默认即为 `launcherMode = 'chat'`，且因 `workspacePath` 在 `open.create` 时原子写入 `launcherWorkspacePath`，不会出现先闪旧默认项目再切换的闪烁。

3. **项目没有绑定 Agent 时（Launcher 会提示 `toasts.runtimeNeedsAgent`）**：
   - **可以接受**。`Launcher.tsx:753-756` 在 `!selectedWorkspace?.agentId` 时点击运行环境切换会弹出 `toasts.runtimeNeedsAgent` 警告并返回，行为安全且与“点侧边栏‘创建新任务’进入首页再选该无 Agent 项目”完全一致；用户仍可直接在该项目下发送消息（走默认 builtin runtime），或通过项目设置绑定 Agent 后再切换运行环境。

4. **侧边栏项目行的“选中 / 高亮”状态在首页下是否正确**：
   - **正确，无需修改**。已核实完整链路：
     - `App.tsx:4501`：`activeWorkspacePath = resolveGlobalSidebarWorkspace(activeTab)`；
     - `src/renderer/utils/globalSidebarProjection.ts:12`：`activeTab.view === 'launcher'` 时返回 `activeTab.launcherWorkspacePath ?? null`；
     - `GlobalSidebar.tsx:1869, 1881`：`WorkspaceRow` 接收 `active={isActiveWorkspaceContext && !activeSessionId}`，首页下 `activeSessionId` 为 `undefined`，故当首页选中项目 AgenTeam 时，AgenTeam 行会正确带上 `aria-current="page"` 高亮。

5. **`ArchivedWorkspaceRow` 和团队办公室“雇佣员工”是否也该改（交 Claude 裁决）**：
   - **`ArchivedWorkspaceRow`**：如上核实，代码中根本没有 `onOpenWorkspace` 或“新建任务”按钮，无需改动。
   - **团队办公室“雇佣员工”（`TeamOffice.tsx:146, 280` → `App.tsx:4657` `onHireEmployee: (project) => handleOpenWorkspaceFromSidebar(project)`）**：
     - 现状：点击项目区 `+ 雇佣` 或空工位后直接调用 `handleOpenWorkspaceFromSidebar(project)`（无 `initialMessage`），进入该项目的 pending Chat。
     - 建议：默认按 `HANDOFF.md` 第 3.6 节**暂不改动**，保持本次改动聚焦于侧边栏项目行入口；若 Claude 认为“雇佣员工”也应统一走首页选运行环境，请在审查意见中确认，阶段 B 可一行切到 `handleNewTaskInWorkspace(project)`。

6. **改动文件清单与测试计划（阶段 B）**：
   - **功能代码预计改动文件（5 个，全部在 renderer 侧边栏入口 / App 路由 / Launcher 选中逻辑内）**：
     1. `src/renderer/features/launcher/tabContract.ts`：`LauncherTab` 增加可选 `navigationIntent?: { generation: number; mode: 'chat' }`。
     2. `src/renderer/features/launcher/tabModule.tsx`：`LauncherOpenIntent` 增加 `workspacePath?: string | null`、`navigationIntent?: { generation: number; mode: 'chat' }`；`open.create` / `open.reopen` 同步更新 `launcherWorkspacePath` 与 `navigationIntent`；`LauncherRenderBinding` 增加 `onNavigationConsumed`；`LauncherTabRenderer` 传 `chatModeNonce` 与 `onNavigationConsumed` 给 `Launcher`。
     3. `src/renderer/pages/Launcher.tsx`：新增可选 prop `chatModeNonce?: number` 与 `onNavigationConsumed?: () => void`，通过 `useEffect` 在收到新 `chatModeNonce` 时切回 `setLauncherMode('chat')` 并消费 intent。
     4. `src/renderer/App.tsx`：新增 `handleNewTaskInWorkspace(project: Project): Promise<boolean>`（走 `tabWorkspaceController.open('launcher', { reuseExisting: true, workspacePath: project.path, navigationIntent: ... })`，打开/复用成功返回 `true`，被拒绝返回 `false`），作为 `onNewTaskInWorkspace` 传给 `GlobalSidebar`；新增 `handleLauncherNavigationConsumed` 传入 `launcherBinding`；`handleOpenWorkspaceFromSidebar` 保持原样留给 `/init` 等需要直接进对话页的调用方。
     5. `src/renderer/components/global-sidebar/GlobalSidebar.tsx`：`GlobalSidebarProps` 新增 `onNewTaskInWorkspace?: (project: Project) => Promise<boolean> | boolean`；内部新增 `handleNewTaskInWorkspace`（保留 `touchProject(project.id)` 与 `closeFlyout()` 竞态保护逻辑）传给 `WorkspaceTree` → `WorkspaceRow`；第 1507 行 `WorkspaceConfigPanel.onRequestInit` 继续调用 `handleOpenWorkspace(project, { text: '/init' }, 'workspace_init')`。
   - **准备新增与调整的测试（阶段 B）**：
     1. 新增 App 级测试（`src/renderer/App.projectNewTask.test.tsx` 或合入对应 App 测试文件）：
        - 从非首页（如 Capabilities / Chat）点击项目行 `onNewTaskInWorkspace(project)` → 激活 Tab 为 `launcher`、`launcherWorkspacePath === project.path`，且**不调用** `ensureSessionSidecar` / 不创建 pending Chat（修复前失败，修复后通过）；
        - `onOpenWorkspace(project, { text: '/init' }, 'workspace_init')` 仍直接进入对话页并启动 Sidecar；
        - 已在首页选中项目 A 并留有含 `@myagents_files/...` 的草稿时，点击项目 B 的 `onNewTaskInWorkspace(projectB)` → 选中项目切换为 B，草稿正文保留、工作区引用被清理；
        - 首页处于 `knowledge` 模式时，点击项目行 `onNewTaskInWorkspace(project)` → 切回 `chat` 模式显示输入框并选中该项目。
     2. 调整 `src/renderer/components/global-sidebar/GlobalSidebar.test.tsx`：将项目行“在此项目创建新任务”按钮的既有断言适配到 `onNewTaskInWorkspace`，保留并强化 `touchProject` 调用与浮层关闭（含防竞态）断言，不删减任何断言。
     3. 回归确认 `src/renderer/App.composerDraft.test.tsx`、`src/renderer/App.helperLaunch.test.tsx`、`src/renderer/pages/Launcher.runtimeSelection.dom.test.tsx` 及 `npm.cmd run typecheck` / `npm.cmd run lint`。

- **改动文件列表（阶段 B 起）**：阶段 A 无功能代码改动，仅新增本文档 `specs/handoff/project_new_task_runtime/stage-a.md`。
- **diff 或已推送的分支名**：`origin/fix/project-new-task-runtime`
- **测试 / lint / typecheck 命令与结果**：未测（阶段 A 未改代码）。
- **手动验收结果（阶段 C）**：未测（待阶段 B 完成后在真实 Tauri 桌面端执行 T1–T7）。
- **偏离方案之处或不确定点**：
  - 发现 `HANDOFF.md` 第 3.6 节对 `ArchivedWorkspaceRow` 的描述与当前代码不符（`ArchivedWorkspaceRow` 并无 `onOpenWorkspace`），已在上方照实说明。
  - 关于首页 `launcherMode === 'knowledge'` 切回 `'chat'`，采用复用 `SettingsTab` 同款一次性 `navigationIntent`（`generation` nonce）方案，不抬升 `launcherMode` 到 App，需 Claude 确认是否认可该方式。
- **需要 Claude 裁决的问题**：
  1. 是否认可使用 `LauncherTab.navigationIntent`（复用 `SettingsTab` / `CapabilitiesTab` 的一次性 generation intent 模式）解决知识库模式切回对话模式？
  2. 团队办公室 `TeamOffice` 的 `onHireEmployee`（`App.tsx:4657`）是否确认本次保持现状不改？
  3. 确认上述方案与改动清单后，即可进入阶段 B（实现 + 自动化验证）。
