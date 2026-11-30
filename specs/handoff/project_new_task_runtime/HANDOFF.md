# 交接：在已有项目里新建任务时可以切换运行环境

> **Gemini 每次开工前：先 `git pull` 你的工作分支，再读本文件第一节"当前状态与下一步"，照着做。** Claude 每次审查后都会更新这一节，并在 `reviews/` 下写审查意见。用户给你的指令可能只有一句"继续"。

## 当前状态与下一步

| 项目 | 内容 |
|---|---|
| 当前阶段 | **阶段 A：核实 + 方案**（还不能写功能代码） |
| 你要做的 | 1. 从分支 `claude/compassionate-planck-48pty4`（= main `b8f789e` + 本文档）新建工作分支 `fix/project-new-task-runtime`。<br>2. 核实第 3 节的代码事实，并在本机复现问题。<br>3. 按第 4 节的方向写方案，覆盖第 4.3 节列出的所有问题，写入 `specs/handoff/project_new_task_runtime/stage-a.md`。 |
| 停止点 | 推送 stage-a.md 后停下，等待 Claude 审查 |
| 用户已定 | **点项目旁的"创建新任务"改为打开首页（Launcher），并自动选中该项目**，复用首页已有的运行环境切换。**不在**对话页里加运行环境切换器。 |

阶段报告都放在本目录，文件名为 `stage-<x>.md`；Claude 的审查意见放在 `reviews/stage-<x>.md`。本目录只用于协作，合并时不进入 main（Claude 收尾时只挑功能提交）。

---

## 0. 协作分工
| 角色 | 负责 | 不负责 |
|---|---|---|
| Claude（规划 / 检查） | 定方案和验收标准、审查报告和 diff、裁决取舍、最终合并 | 不在用户本机运行 App，看不到未推送的改动 |
| Gemini（执行 / 本地验收） | 复现问题、写代码和测试、跑测试 / lint / typecheck、在桌面端手动验收、按模板回报 | 不自行扩大范围；遇到第 7 节的情况先停下回报 |

流程：**A 核实 + 方案 → B 实现 + 自动化验证 → C 桌面端验收**。每个阶段结束后推送报告并停下，等 Claude 审查通过再进入下一阶段。Claude 只能审查已推送的内容。

## 1. 问题
- 现象：点侧边栏"创建新任务"打开首页，输入框工具栏上可以切换运行环境（例如 Claude Agent SDK / DeepSeek Harness 等）。但点**项目行右侧的"创建新任务"图标**（铅笔图标，tooltip 是"创建新任务"）时，会直接打开这个项目的对话页，对话页里**不能切换运行环境**。
- 期望：从项目行新建任务时，也能在发送第一条消息之前切换运行环境。

## 2. 基线与必读
- 基线：main `b8f789e`
- 必读：`CLAUDE.md`、`specs/tech_docs/session_architecture.md` §2.2（pending materialization）、`specs/tech_docs/multi_agent_runtime.md` 中运行环境选择相关章节、`specs/tech_docs/react_stability_rules.md`；改 UI 时读 `specs/DESIGN.md` 相关章节。

## 3. Claude 已确认的代码事实（只读代码得出，需要你核实）
1. **项目行按钮的链路**：`GlobalSidebar.tsx` 的 `WorkspaceRow` → `onOpenWorkspace(project)`（约 1887 行）→ `handleOpenWorkspace`（约 894 行，成功后会 `touchProject` 并关闭浮层）→ App 的 `handleOpenWorkspaceFromSidebar`（`App.tsx` 约 3154 行）。后者 `createNewTab()` + `openLaunchTabNow()`，再调用 `handleLaunchProject(project, initialMessage)`，**直接把标签页切成 pending Chat**。
2. **运行环境在启动那一刻就定了**：`handleLaunchProject` 里，如果是 runtime-backed 的运行环境，会在切换前就预先创建真实会话（约 1964–2035 行，`effectiveSessionId = prepared.id`）；Sidecar 也按这个运行环境启动。所以在对话页里"切换运行环境"等于要丢弃已准备好的会话和进程，这是用户否决的方案。
3. **首页能切换的原因**：Launcher 的 `handleLauncherRuntimeChange`（`Launcher.tsx` 约 751 行）通过 `patchAgentConfig(agentId, { runtime })` 写入 **Agent 的运行环境偏好**，会话要等发送第一条消息时才创建。工具栏控件是 `BrandSection` 里的 `LauncherRuntimeToolbarControl`，由 `runtimeSelectorAvailable` 控制。对话页的 `SimpleChatInput` 没有传 `toolbarSuffix`，所以没有这个控件。
4. **首页选中哪个项目**：由 Launcher 标签页的 `launcherWorkspacePath` 决定（`features/launcher/tabContract.ts`，`tabModule.tsx` 传给 `selectedWorkspacePath`）；App 里写它的入口是 `handleLauncherWorkspaceSelectionChange`（约 466 行）。
5. **侧边栏"创建新任务"**：`handleSidebarNewChat`（约 3130 行）聚焦最左边的首页标签页；没有首页标签页时调用 `handleNewTab()`。单页壳下切换页面会关闭非当前标签页（`App.tsx` 约 893–903 行）。
6. **`handleOpenWorkspaceFromSidebar` 的其他调用方**（这些**不在本次范围内**，行为保持不变）：
   - `GlobalSidebar.tsx` 约 1507 行：新建项目后 `handleOpenWorkspace(project, { text: '/init' }, 'workspace_init')`，带初始消息，必须仍然直接进入对话页。
   - `App.tsx` 约 4657 行：团队办公室 `onHireEmployee`。
   - 归档项目行 `ArchivedWorkspaceRow` 的 `onOpenWorkspace`（约 2014 行起）：先查清楚它的语义，在方案里说明是否也要改，交给 Claude 裁决。

## 4. 方案方向（阶段 A 的方案必须符合以下约束）

### 4.1 目标行为
点项目行的"创建新任务" → 回到首页（单页壳下，有首页标签页就复用，没有就新建）→ 首页选中的项目就是被点的那个 → 输入框工具栏里的运行环境切换和侧边栏"创建新任务"打开的首页完全一致 → 发送第一条消息时才按所选运行环境创建会话（复用现有首页发送流程）。

### 4.2 约束
- **只改入口的路由，不新增会话 / 运行环境机制**：不改 `handleLaunchProject`、Sidecar、Session 出生流程；不在对话页加运行环境控件。
- 新的入口要明确区分"打开项目的新任务（去首页）"和"带初始消息直接启动（如 `/init`）"。不能让 `/init` 等带 `initialMessage` 的调用方也改去首页。推荐做法：在 App 层新增一个语义明确的 handler（例如 `handleNewTaskInWorkspace(project)`），由项目行调用；`handleOpenWorkspaceFromSidebar` 留给需要直接启动的调用方。名称和拆分方式可以自定，但要在方案里说明。
- 选中项目通过 `launcherWorkspacePath` 设置，走既有写入路径，不另起状态。
- 保留 `handleOpenWorkspace` 中成功后 `touchProject`（最近使用排序）和关闭浮层的行为。
- 运行环境切换的语义保持不变：切换写入的是该项目 Agent 的运行环境偏好（`patchAgentConfig`），不是只对这一次任务生效。不要改这个语义；如果你认为这和用户预期冲突，在方案里提出来。

### 4.3 方案里必须回答的问题
1. 当前已经在首页、且首页选中的是另一个项目时，点项目行图标：是直接切换选中项目吗？首页草稿怎么处理？草稿的工作区引用会按"切换工作区"的现有逻辑（`clearWorkspaceBoundDraft` + toast）清理，正文保留。确认是这样，并说明有没有副作用。
2. 首页当前处于"知识库"模式（`Launcher.tsx` 的 `launcherMode` 是组件内部状态）时，点项目行图标：用户应该看到对话输入框。说明你打算怎么让它切回"对话"模式，并且不把这个状态挪到 App。如果做不到，说明原因。
3. 项目没有绑定 Agent 时（Launcher 会提示 `toasts.runtimeNeedsAgent`），行为是否可以接受？
4. 侧边栏项目行的"选中 / 高亮"状态在首页下是否正确（例如首页选中 AgenTeam 时，AgenTeam 行高亮）？
5. `ArchivedWorkspaceRow` 和团队办公室"雇佣员工"是否也该改？先说明现状，交给 Claude 裁决，不要自己改。
6. 改动文件清单、每个文件改什么、准备新增的测试（见第 5 节）。

## 5. 验收标准
### 自动化（阶段 B）
- App 级测试：
  - 点项目行图标 → 当前标签页是 launcher，`launcherWorkspacePath` 等于该项目，并且**没有**调用 `handleLaunchProject` / 没有创建 pending Chat。这一条必须在修复前失败。
  - `/init`（`workspace_init` + initialMessage）仍然直接进入对话页。
  - 已在首页且选中别的项目时，点图标会切换选中项目，草稿正文保留。
- 组件测试：项目行点击后仍然调用 `touchProject` 并关闭浮层（`GlobalSidebar.test.tsx` 现有用例按新语义调整，不能直接删掉断言）。
- 相关既有测试、lint（含依赖检查）、typecheck 全部通过；命令以 `package.json` 为准，结果贴原文。

### 手动（阶段 C，桌面端）
| # | 操作 | 期望 |
|---|---|---|
| T1 | 在对话页 / 其他页面，点项目 AgenTeam 行的"创建新任务"图标 | 打开首页，输入框上方显示 AgenTeam，工具栏有运行环境切换 |
| T2 | 在 T1 的首页切换运行环境，再发送第一条消息 | 新会话按所选运行环境启动（对话页里看到对应的运行环境名称） |
| T3 | 首页选中 Mino 并留下草稿，点 AgenTeam 行图标 | 选中项目变为 AgenTeam；草稿正文保留，工作区引用被清理 |
| T4 | 首页在"知识库"模式下，点项目行图标 | 显示对话输入框，选中该项目 |
| T5 | 新建一个项目（会自动发送 `/init`） | 仍然直接进入对话页并执行 `/init`（回归） |
| T6 | 侧边栏"创建新任务"按钮 | 行为不变（回归） |
| T7 | 点项目下的历史会话 | 仍然打开该会话（回归） |

## 6. 回报模板
```
## 阶段 X 回报
- 本地 HEAD / 分支：
- 做了什么：
- 结论 / 方案（阶段 A：逐条回答第 4.3 节）：
- 改动文件列表（阶段 B 起）：
- diff 或已推送的分支名：
- 测试 / lint / typecheck 命令与结果（贴原文，失败也照实贴）：
- 手动验收结果（阶段 C：T1–T7 逐条写 通过 / 失败 / 未测，附截图路径）：
- 偏离方案之处或不确定点：
- 需要 Claude 裁决的问题：
```

## 7. 必须停下来回报的情况
- 第 3 节的事实和代码不符
- 需要修改 `handleLaunchProject`、Sidecar、Session 出生流程、Rust 或 config.json 的写入方式
- 需要把 Launcher 内部状态（如 `launcherMode`）挪到 App，或者新增跨组件状态 owner
- 改动超出侧边栏入口 / App 路由 / Launcher 选中逻辑

## 8. Git 约定
- 在 `fix/project-new-task-runtime` 上工作，不在 main 上提交，不开 PR，不合并。
- 提交时逐个列出文件，禁止 `git add -A` / `git add .`；Commit 使用 Conventional Commits，并附上说明"为什么 / 关键取舍"的非空 body。
- 功能提交和 `specs/handoff/` 文档分开提交。
- 截图放在本目录 `stage-c/` 下；截图里尽量不要出现真实会话标题等个人信息（无法避免时在报告里说明）。合并时截图不会进入 main。
