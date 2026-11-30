## 阶段 B 回报

- **本地 HEAD / 分支**：`dc8dd8b6c`（功能提交，本文档单独提交） / `fix/project-new-task-runtime`
- **做了什么**：
  1. 先编写 App 级回归测试 `src/renderer/App.projectNewTask.test.tsx`，并在未修改业务代码前实跑确认关键用例失败（见下方修复前失败原文）。
  2. 严格在阶段 A 批准的 5 个源文件范围内完成实现：
     - `src/renderer/features/launcher/tabContract.ts`：定义 `LauncherNavigationIntent`（`{ generation: number; mode: 'chat' }`），扩展 `LauncherTab.navigationIntent`。
     - `src/renderer/features/launcher/tabModule.tsx`：`LauncherOpenIntent` 支持 `workspacePath` 与 `navigationIntent`；`open.create` 一次性写入 `launcherWorkspacePath` 与 `navigationIntent`；`open.reopen` 仅在显式提供且值变化时更新，未传新字段时返回原 `tab` 对象；`LauncherRenderBinding` 增加可选 `onNavigationConsumed` 并通过稳定的 `useCallback` 透传给 `Launcher`。
     - `src/renderer/pages/Launcher.tsx`：新增可选 `chatModeNonce` 与 `onChatModeIntentConsumed`；不抬升 `launcherMode`，在 `useEffect([chatModeNonce])` 内切回 `'chat'` 并按 `generation` 通知消费（`onChatModeIntentConsumed` 置于 ref，StrictMode 双执行幂等）。
     - `src/renderer/App.tsx`：新增 `handleNewTaskInWorkspace(project)`（调用 `tabWorkspaceController.open('launcher', { reuseExisting: true, workspacePath: project.path, navigationIntent: { generation, mode: 'chat' } })`）与稳定 `useCallback` 的 `handleLauncherNavigationConsumed(tabId, generation)`（按 `tab.navigationIntent?.generation === generation` 精准清除），将 `onNewTaskInWorkspace` 传给 `GlobalSidebar`；`handleOpenWorkspaceFromSidebar` 保持原样供 `/init` 与团队办公室调用。
     - `src/renderer/components/global-sidebar/GlobalSidebar.tsx`：新增 `onNewTaskInWorkspace` prop 及 `handleNewTaskInWorkspace`（保留 `touchProject(project.id)` 与按 `activeTabId + interactionGeneration` 保护的 `closeFlyout()`），传给项目行“在此项目创建新任务”按钮；`WorkspaceConfigPanel.onRequestInit`（`/init`）继续走原 `handleOpenWorkspace`。
  3. 新增/更新测试覆盖 B1–B5，全部通过后独立提交功能代码 `dc8dd8b6c`，再单独提交本报告。

- **结论 / 方案（逐条对应 B1–B5）**：
  - **B1（`reopen` 不覆盖已有选择且无变更返回同一对象）**：已实现于 `src/renderer/features/launcher/tabModule.tsx:96-109`，并由 `src/renderer/features/launcher/tabModule.test.tsx` 中 `B1: reopen keeps existing launcherWorkspacePath and returns the same tab reference when intent has no new fields` 锁定。
  - **B2（按 `tabId + generation` 消费、`useCallback` 稳定引用、StrictMode 幂等）**：`App.tsx:477-486` 的 `handleLauncherNavigationConsumed` 使用 `useCallback` 并比对 `tab.navigationIntent?.generation === generation`；`LauncherTabRenderer` 用 `useCallback` 绑定 `tab.id`；`Launcher.tsx:164-172` 将消费回调存 ref 并在 `useEffect([chatModeNonce])` 内幂等执行；已由 `tabModule.test.tsx` 中 `<StrictMode>` 测试用例锁定。
  - **B3（新建首页标签页原子写入项目且 deferred mount 正常显示）**：`launcherTabModule.open.create` 在创建时直接写入 `launcherWorkspacePath` 与 `navigationIntent`，`handleNewTaskInWorkspace` 在 `created` 时复用与 `handleNewTab` 相同的 deferred-content 路径与 `perfMark`；已由 `tabModule.test.tsx`（原子创建）与 `App.projectNewTask.test.tsx` 第一条用例（从 Settings 切入新建 Launcher，验证 `deferred` 后输入框正常显示且未启动 Sidecar）锁定。
  - **B4（草稿跨页恢复叠加回归）**：已补充 `App.projectNewTask.test.tsx` 第 5 条用例：在项目 A 输入含 `@myagents_files/a.txt` 的草稿 → 打开历史会话进入 Chat（单页壳关闭 Launcher）→ 点项目 B 图标新建首页 → 选中项目 B，正文恢复为 `跨页恢复 正文保留`，A 的工作区引用被清理并弹出 toast。
  - **B5（范围、先失败后通过、验证与分提交）**：
    - 源文件仅改动批准的 5 个文件，测试改动 3 个文件（新增 2 个、更新 1 个），未超出范围；
    - `GlobalSidebar.test.tsx` 仅适配新语义（`onNewTaskInWorkspace`），未删除任何断言，且保留并显式断言了 `touchProject` 与防竞态关闭浮层；
    - 功能提交（`dc8dd8b6c`）与文档提交分开。

- **改动文件列表（功能提交 `dc8dd8b6c`）**：
  - 源文件（5 个）：
    - `src/renderer/features/launcher/tabContract.ts`
    - `src/renderer/features/launcher/tabModule.tsx`
    - `src/renderer/pages/Launcher.tsx`
    - `src/renderer/App.tsx`
    - `src/renderer/components/global-sidebar/GlobalSidebar.tsx`
  - 测试文件（3 个）：
    - `src/renderer/App.projectNewTask.test.tsx`（新增）
    - `src/renderer/features/launcher/tabModule.test.tsx`（新增）
    - `src/renderer/components/global-sidebar/GlobalSidebar.test.tsx`（适配新语义）
  - 协作文档（单独提交）：
    - `specs/handoff/project_new_task_runtime/stage-b.md`

- **diff 或已推送的分支名**：
  - 已推送分支：`origin/fix/project-new-task-runtime`
  - 功能提交：`dc8dd8b6c`（`feat(launcher): route project row new-task action to Launcher with workspace selected`）

- **测试 / lint / typecheck 命令与结果（贴原文）**：

  1. **修复前先跑必败用例（B5）**：
     命令：`npx.cmd vitest run --project dom src/renderer/App.projectNewTask.test.tsx -t "opens Launcher|keeps /init"`
     ```text
      FAIL   dom  src/renderer/App.projectNewTask.test.tsx > App project row new-task routing > opens Launcher with the clicked project selected without calling handleLaunchProject or creating a pending Chat
     Expected: "launcher"
     Received: "chat"

      ❯ src/renderer/App.projectNewTask.test.tsx:609:31
         607|     await waitFor(() => {
         608|       const { activeTab, activeWorkspacePath } = latestSidebarProps();
         609|       expect(activeTab?.view).toBe('launcher');
            |                               ^
     ```

  2. **修复后全量相关 Vitest 回归套件**：
     命令：
     ```text
     npx.cmd vitest run --project dom src/renderer/App.projectNewTask.test.tsx src/renderer/features/launcher/tabModule.test.tsx src/renderer/components/global-sidebar/GlobalSidebar.test.tsx src/renderer/App.composerDraft.test.tsx src/renderer/App.helperLaunch.test.tsx src/renderer/pages/Launcher.runtimeSelection.dom.test.tsx
     ```
     输出摘要原文：
     ```text
      ✓  dom  src/renderer/features/launcher/tabModule.test.tsx (3 tests) 515ms
      ✓  dom  src/renderer/pages/Launcher.runtimeSelection.dom.test.tsx (7 tests) 800ms
      ✓  dom  src/renderer/components/global-sidebar/GlobalSidebar.test.tsx (62 tests) 4662ms
      Test Files  6 passed (6)
           Tests  149 passed (149)
        Start at  12:04:41
        Duration  10.66s
     ```

  3. **`npm.cmd run typecheck`**：
     ```text
     > agenteam@0.7.3 pretypecheck
     > node scripts/verify-agent-network-protocol.mjs && node scripts/patch-codemirror-view.mjs --check && node scripts/patch-react-virtuoso.mjs --check && node scripts/patch-tauri-events.mjs --check

     Verified AgentNet protocol 1.2.0: 240dc3b654ab221db2904ba41dcf68d61d04492d6b3a10c370c59609c926720a

     > agenteam@0.7.3 typecheck
     > tsc --noEmit
     (exit code 0, 0 errors)
     ```

  4. **`npm.cmd run lint`**：
     ```text
     > agenteam@0.7.3 lint
     > eslint . --cache --cache-location .eslintcache --max-warnings=0 && npm run lint:deps && npm run verify:agent-docs

     > agenteam@0.7.3 lint:deps
     > depcruise --config .dependency-cruiser.cjs src

     x 17 dependency violations (0 errors, 17 warnings). 2418 modules, 9716 dependencies cruised.

     > agenteam@0.7.3 verify:agent-docs
     > node --test scripts/doc-links.test.mjs && node scripts/verify-agent-docs.mjs

     ℹ tests 4
     ℹ pass 4
     ℹ fail 0
     Agent docs verified: CLAUDE.md 131 lines / 13728 bytes; 39 routed docs exist; local file links checked in 58 documents.
     ```

- **手动验收结果（阶段 C）**：未测（待阶段 B 审查通过后在真实 Tauri 桌面端执行 T1–T7）。
- **偏离方案之处或不确定点**：无偏离。
- **需要 Claude 裁决的问题**：无；代码与报告已推送，停下等待 Claude 审查后进入阶段 C（桌面端验收）。
