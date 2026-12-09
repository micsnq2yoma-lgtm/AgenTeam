# 交接：统一侧栏与"智能体总览"的会话显示规则

> **Gemini 每次开工前：先 `git pull` 你的工作分支，再读本文件第一节"当前状态与下一步"，照着做。** Claude 每次审查后都会更新这一节，并在 `reviews/` 下写审查意见。用户给你的指令可能只有一句"继续"。

## 当前状态与下一步

| 项目 | 内容 |
|---|---|
| 当前阶段 | **跳过阶段 C，改为"接到最新 main + 重跑自动化验证"**（用户 2026-12-09 决定：不做桌面端验收，按自动化测试结果合并） |
| 你要做的 | 1. 从**最新的** `origin/main` 新建分支 `fix/session-visibility-policy-rebased`。<br>2. 依次 cherry-pick 两个功能提交：`ad0086e`（统一规则）、`0dbe2db`（R1–R3 修复）。`ad0086e` 会和 main 的 `src/renderer/pages/Chat.tsx` 冲突（员工加载那一段）：解决时以 main 的最新逻辑为准，再按本分支的意图接入共享员工 store（`useEmployees()` + 会话变化时 `refreshEmployees()`），不能丢掉 main 新增的行为。<br>3. 检查 main 新增的代码里有没有新的会话列表、员工加载或"显示自动化"读写，需要时按统一规则接入，并在报告里列出。<br>4. 跑 typecheck、完整 `npm run lint`（依赖检查警告数与当时 main 基线一致）、阶段 B 报告里的同一组 vitest，再加上 `Chat.tsx` 相关的既有测试，贴原文。<br>5. 不要提交任何 `specs/handoff/` 文件到这个新分支（它要直接合并到 main）；报告写在本分支的 `specs/handoff/session_visibility/stage-rebase.md`。 |
| 停止点 | 推送 `fix/session-visibility-policy-rebased` 和本分支的 `stage-rebase.md` 后停下，等待 Claude 审查；不要合并、不要开 PR |
| 用户已定 | 侧栏和智能体总览的会话显示规则要统一；**侧栏保持现状**（默认隐藏所有自动化会话，包括运行中的），总览跟随侧栏；**不做桌面端验收，按自动化测试结果合并** |

阶段报告放本目录（`stage-<x>.md`），Claude 的审查意见放 `reviews/stage-<x>.md`。本目录只用于协作，不进入 main。

---

## 0. 协作分工
| 角色 | 负责 | 不负责 |
|---|---|---|
| Claude（规划 / 检查） | 定方案与验收标准、审查报告和 diff、裁决、最终合并 | Claude 的环境跑不了测试（Node 22，项目要求 ≥ 24.14），也不能运行 App |
| Gemini（执行 / 本地验收） | 核实、实现、测试、桌面端验收、按模板回报 | 不自行扩大范围；遇到第 7 节的情况先停下回报 |

流程：**A 核实 + 方案 → B 实现 + 自动化验证 → C 桌面端验收**。每阶段推送报告后停下。

## 1. 背景
用户在侧栏删除了一些项目和会话后，打开"智能体总览"仍然看到很多会话，以为删除没生效。排查结论（Claude 已确认）：
- **删除本身没问题**：两边读的是同一个 task-center store（`src/renderer/hooks/taskCenterStore.ts`），删除成功后会话立刻从 store 移除并记入墓碑；列表由 Rust `cmd_list_session_metadata` 直接读 `sessions.json`，没有缓存。
- 当时是侧栏里的 Mino **处于收起状态**；展开后会话都在，和总览一一对应。
- **真正的问题**：两边**过滤规则不一样**，同一个会话可能在侧栏看不到、在总览里却有，看起来就像"删了还在"。例如默认项目在侧栏只有 1 个会话，总览有 2 个（多出来的是自动化任务的运行记录）。

## 2. 基线与必读
- 基线：main `223df93`
- 必读：`CLAUDE.md`（注意"UI 极简文案红线"：不要为这次改动在界面上加说明文字）；`specs/tech_docs/task_center.md` 中会话列表 / 自动化会话相关章节；`specs/tech_docs/session_architecture.md` 中会话来源（origin）相关章节；`specs/tech_docs/react_stability_rules.md`；`specs/tech_docs/pit_of_success.md` 中共享 pure policy 的约定。

## 3. Claude 已确认的代码事实（需要你核实）

### 3.1 侧栏（`src/renderer/components/global-sidebar/GlobalSidebar.tsx`，`WorkspaceTree` 的 `sessionsByWorkspace`，约 1777 行）
在 `taskCenterData.sessions` 上依次过滤：
1. `showAutomationSessions` 为 false 时（默认 false，见 `src/renderer/utils/globalSidebarPreference.ts`），**隐藏所有自动化会话**（`isAutomationHistoryOrigin(session.origin, { cronTaskId, source })`），**包括正在运行的**。
2. **隐藏员工的归档会话**：`employees[].archivedSessionIds`（员工"开始新一轮"后，旧会话进入归档；员工数据由 `listEmployees()` 在 `GlobalSidebar` 内自行加载，约 520 行）。
3. `sessionView === 'favorites'` 时只显示收藏。
4. **没有**过滤 `systemMaintenanceKind`（需要核实 store 是否已经排除这类会话）。

### 3.2 智能体总览（`src/renderer/features/team-office/teamOfficeModel.ts` 的 `buildTeamOffice` / `staffersFor`）
数据来自同一个 store（`usePassiveWorkspaceSessions`），规则是：
1. 隐藏 `systemMaintenanceKind` 会话。
2. 自动化会话**只在运行中**（`working` / `scheduled`）才显示，并且同一个 `cronTaskId` 只坐一个人（取最活跃的状态）；运行结束的自动化会话隐藏。
3. **不隐藏**员工的归档会话。
4. 不受侧栏的"显示自动化""只看收藏"影响。
5. 每个团队最多 16 张桌子（`STAFF_PER_PROJECT`），多出来的显示为"+N"；最多 20 个团队（`MAX_DEPARTMENTS`）。

### 3.3 第三个界面
`src/renderer/components/SessionHistoryDropdown.tsx` 有**自己的**"显示自动化"开关（约 87、156 行）和自己的过滤逻辑。请全仓搜索其他展示会话列表的地方（例如 `HistorySearchOverlayContent.tsx`、Task Center、团队 AI 页面），列出每处的过滤规则。

## 4. 方案方向

### 4.1 目标
"哪些会话属于这个团队、应该出现在会话列表里"只有**一份规则**，侧栏、总览、`SessionHistoryDropdown` 都调用它，以后不会再各写各的。

### 4.2 统一规则（用户已确认：侧栏行为保持现状，总览向侧栏看齐）
把规则分成两层：

**第一层：成员资格（所有界面都必须一致）**
1. 已删除的会话：由 store 的墓碑处理，保持不变。
2. `systemMaintenanceKind` 会话：一律不显示。
3. **员工的归档会话：一律不显示**（总览现在显示，要改）。
4. 自动化会话（以侧栏现状为准）：
   - **"显示自动化"关闭时（默认）：所有自动化会话都不显示，包括正在运行的。** 侧栏不变；总览现在会显示运行中的自动化（"定时值守"桌子），**要改成默认也不显示**。
   - **打开后：自动化会话成为成员**，侧栏照现在的方式全部显示；总览按 `cronTaskId` 合并成一张桌子（这是总览的展示方式，属于第二层），保留现有的状态优先级（运行中优先）。
   - **"显示自动化"变成一个全局偏好**，侧栏、总览、`SessionHistoryDropdown` 共用同一个值，不再各存一份。

**第二层：视图筛选（只影响当前界面的展示，不改变成员资格）**
- 侧栏的"只看收藏"只影响侧栏，总览不跟随。
- 总览的 16 张桌子 / 20 个团队上限是总览自己的展示上限，不属于规则。

### 4.3 实现约束
- 规则写成**纯函数**（无 React、无 IO），放在 renderer 的共享位置（例如 `src/renderer/utils/sessionVisibility.ts`）；如果 Node 或 CLI 也有同类判断需要一致，就放 `src/shared/` 并说明理由。输入是会话、员工归档集合、活动 / 标签状态、偏好值，输出是"是否显示 + 自动化合并的结果"。
- `isAutomationHistoryOrigin` 继续作为"是否自动化会话"的唯一判断，不要另写一套。
- **员工数据只能有一个加载来源**：现在 `GlobalSidebar` 自己调 `listEmployees()`。总览也需要归档集合时，不能再复制一份加载逻辑；请找出员工数据的 owner，抽成共享的 hook / store（或复用已有的），并说明员工变化（例如开始新一轮）后两边怎么同时更新。
- "显示自动化"偏好的存放位置和读写方式要统一（现在侧栏在 `globalSidebarPreference`，`SessionHistoryDropdown` 自己存了一份）。迁移时保留用户已有的设置。
- 不改 store、不改删除流程、不改 Rust / Node。
- 不在界面上增加任何说明文字。

### 4.4 方案里必须回答的问题
1. 3.1–3.3 是否和代码一致？全仓还有哪些展示会话列表的界面，各自的规则是什么？
2. `systemMaintenanceKind` 会话是否已经在 store 层被排除？如果没有，侧栏现在是否会显示它们？
3. 4.2 的规则逐条是否可行；有没有你认为不合理的地方。特别说明：总览默认不再显示自动化后，图例里的"定时值守"状态、顶部"N 个智能体 / M 个工作中"计数会怎样变化，以及打开"显示自动化"后已结束的自动化运行在总览里如何呈现（按任务合并后显示什么状态）。
4. 员工数据的 owner 在哪里、你打算怎么共享，以及员工变化时如何刷新。
5. "显示自动化"偏好统一存放在哪里、如何迁移旧值。
6. 纯函数的签名和放置位置；侧栏、总览、`SessionHistoryDropdown` 分别怎么接入。
7. 改动文件清单与测试计划（见第 5 节）。

## 5. 验收标准
### 自动化（阶段 B）
- 纯函数单元测试：已删除、系统维护、员工归档、自动化会话在偏好关闭时一律不显示（含运行中）、偏好打开时全部成为成员、总览按 `cronTaskId` 合并为一条、普通会话、曾挂过定时任务的普通会话（不能被误判为自动化）。
- **一致性测试（必须有）**：同一组输入数据下，侧栏某个团队显示的会话集合，和总览同一团队的会话集合**相同**（总览的 16 人上限与侧栏"只看收藏"除外）。这条测试要在修复前失败，贴失败输出。
- 偏好统一：在一个界面切换"显示自动化"，另外两个界面同步生效；旧的偏好值被正确迁移。
- 员工开始新一轮后，旧会话在侧栏和总览**同时**消失。
- 既有测试（`GlobalSidebar.test.tsx`、`teamOfficeModel.test.ts`、`TeamOffice.test.tsx`、`SessionHistoryDropdown` 相关测试）只能改成新语义，不能删断言；typecheck、lint（含依赖检查）通过，贴原文。

### 手动（阶段 C，桌面端）
| # | 操作 | 期望 |
|---|---|---|
| V1 | 展开侧栏每个团队，对照总览 | 每个团队的会话一致（总览超过 16 人显示"+N"） |
| V2 | "显示自动化"关闭（默认）时，看默认项目 | 侧栏和总览都不显示自动化会话（之前总览多出的那一个消失） |
| V3 | 打开"显示自动化" | 侧栏、总览、历史下拉都显示自动化会话；关掉后三处都隐藏 |
| V4 | "显示自动化"关闭时，让一个自动化任务运行 | 侧栏和总览都不显示它；打开开关后，总览只显示一张桌子（不重复），状态为运行中 |
| V5 | 员工"开始新一轮" | 旧会话在侧栏和总览同时消失 |
| V6 | 侧栏切到"只看收藏" | 总览不受影响 |
| V7 | 在侧栏删除一个会话 | 总览同步消失（回归） |

截图放 `stage-c/`，列出 MD5；尽量不截进真实会话标题。

## 6. 回报模板
```
## 阶段 X 回报
- 本地 HEAD / 分支：
- 做了什么：
- 结论 / 方案（阶段 A：逐条回答第 4.4 节）：
- 改动文件列表（阶段 B 起）：
- diff 或已推送的分支名：
- 测试 / lint / typecheck 命令与结果（贴原文，失败也照实贴）：
- 手动验收结果（阶段 C：V1–V7 逐条写 通过 / 失败 / 未测，附截图路径和 MD5）：
- 偏离方案之处或不确定点：
- 需要 Claude 裁决的问题：
```

## 7. 必须停下来回报的情况
- 第 3 节的事实与代码不符，或发现展示会话列表的界面比预期多且规则差异大
- 需要修改 task-center store、删除流程、Rust / Node 或 `sessions.json` 的结构
- 需要新增状态 owner、新的持久化位置或新的通信方式（偏好统一如果只能新建存储，先回报）
- 4.2 的规则在实现中发现会让侧栏的现有行为发生任何变化（用户要求侧栏保持现状）；总览的变化以 4.2 为限

## 8. Git 约定
- 在 `fix/session-visibility-policy` 上工作，不在 main 上提交，不开 PR，不合并。
- 提交时逐个列出文件，禁止 `git add -A` / `git add .`；Commit 使用 Conventional Commits，并附非空 body。
- 功能提交与 `specs/handoff/` 文档分开提交。
