# 交接：智能体会议（在一个群聊里直接 @ 各团队的智能体）

> **Gemini 每次开工前：先 `git pull` 你的工作分支，再读本文件第一节"当前状态与下一步"，照着做。** Claude 每次审查后都会更新这一节，并在 `reviews/` 下写审查意见。用户给你的指令可能只有一句"继续"。

## 当前状态与下一步

| 项目 | 内容 |
|---|---|
| 当前阶段 | **阶段 B2：接到最新 main + 侧栏入口与 Tab 接线**（"会话显示规则"已合并到 main `d2e62b40`） |
| 你要做的 | 1. 从**最新的** `origin/main` 新建分支 `feat/agent-meeting-rebased`，按顺序 cherry-pick 本分支的 4 个功能提交：`1cf0ea2d`（主体）、`c15948b2`（B1–B5）、`3e7a0c15`（C1）、`13f06449`（D1）。解决冲突时以 main 的最新逻辑为准；`scripts/myagents-allowlist.json` 如有冲突，按 main 的版本再叠加本功能的变化（`systemReminder.ts` 3 行、移除 `session-event.ts` / `channelContext.ts` 两项），**不要在 Windows 上重新 `--write` 整个文件**。<br>2. 在新分支上完成剩余部分：<br>  - 侧栏顶部导航新增"智能体会议"入口（Lucide / `AppIcons.tsx` 标准图标，无说明文字），点击后通过 `/api/meeting/ensure` 拿到会议会话，打开会议 Tab；<br>  - 在 `types/tab.ts` / `App.tsx` / tab 模块注册会议 Tab，会议 Tab 复用现有的会话 Sidecar ensure 流程（Session 由 Rust SidecarManager 裁决，不要自己探测端口）；接上后 `features/meeting/tabContract.ts` 不再是孤儿文件，`lint:deps` 应回到 main 基线；<br>  - 核实会议会话不出现在侧栏会话列表、智能体总览和历史下拉里（共享规则 `sessionVisibility.ts` 已在 main 上）。如果确实会漏出，在共享规则里加 `sessionKind === 'meeting'` 的排除，**不要在各界面分别过滤**，并补测试。<br>3. 跑 typecheck、完整 `npm run lint`、会议相关的全部 vitest、侧栏 / 总览 / 历史下拉 / Chat 的既有测试、受影响的 cargo test，贴原文（不要贴摘要）。<br>4. 新分支**不放任何 `specs/handoff/` 文件**；报告写在本分支的 `specs/handoff/agent_meeting/stage-b2.md`。 |
| 停止点 | 推送 `feat/agent-meeting-rebased` 和本分支的 `stage-b2.md` 后停下，等待 Claude 审查。阶段 C（桌面端验收）是否进行，审查后由用户决定 |
| 用户已定 | 见第 1 节；另外用户已确认（2026-12-09）：会议 = `sessionKind: 'meeting'` 的特殊会话，新增 `SessionMetadata.sessionKind` / `meetingAssistantCursorMessageId`、消息 `meetingMeta`、`POST /api/meeting/ensure`（Global）与 `POST /api/meeting/send`（会议会话）、隐藏工作区 `~/.agenteam/system-workspaces/agent-meeting/`，以及平台按 @ 直接投递 |

阶段报告放本目录（`stage-<x>.md`），Claude 的审查意见放 `reviews/stage-<x>.md`。本目录只用于协作，不进入 main。

---

## 0. 协作分工
| 角色 | 负责 | 不负责 |
|---|---|---|
| Claude（规划 / 检查） | 定方案与验收标准、审查报告和 diff、与用户确认架构、最终合并 | Claude 的环境跑不了测试，也不能运行 App |
| Gemini（执行 / 本地验收） | 核实、实现、测试、桌面端验收、按模板回报 | 不自行扩大范围；遇到第 7 节的情况先停下回报 |

流程：**A 核实 + 方案 → B 实现 + 自动化验证 → C 桌面端验收**（C 必须在能运行桌面 App 的机器上做）。

## 1. 需求与用户决定
用户现在需要逐个打开各团队的"项目负责人"聊天，还要在微信、飞书、企微之间切换。希望有一个群聊，把各团队的智能体放进去，直接 @ 谁就发给谁。

| 项目 | 用户决定 |
|---|---|
| 名称 | **"智能体会议"** |
| 入口 | 侧栏顶部导航区，与"创建智能体 / 智能体总览 / 自动化任务"并列 |
| 谁能被 @ | **各团队的项目负责人，以及团队里的普通智能体**（例如"智能体一号"） |
| `@所有人` | 发给所有团队的负责人（Claude 建议，阶段 A 确认可行性） |
| 不带 @ 的消息 | **只记录在会议里，不发给任何智能体** |
| 被 @ 的智能体之间 | **看不到彼此的回复** |
| 会议助理 | **第一版就带**：只在被 @ 时参与，能看到整场会议记录，用来总结、回答问题 |

## 2. 基线与必读
- 基线：main `6818638c`
- 必读：`CLAUDE.md`（注意"UI 极简文案红线"和"官方图标硬规范"：入口图标用 Lucide / `AppIcons.tsx` 标准图标）；`specs/ARCHITECTURE.md`（项目定位、全景图、核心抽象、Session 与 Inbox 相关章节）；`specs/tech_docs/session_architecture.md` **§5.2 Session Inbox 与事件**；`specs/tech_docs/session_transcript_v2.md`；`specs/tech_docs/cli_architecture.md` 中 `session start/send/watch` 与 employee 相关部分；`specs/tech_docs/system_reminder_protocol.md`；`specs/DESIGN.md` 中侧栏与聊天界面章节；`specs/tech_docs/react_stability_rules.md`。

## 3. Claude 已确认的代码事实（需要你核实）
1. **会话间投递已经成熟**（⚠ 阶段 A 发现本条有误：回投的 `send.result` **会**触发来源会话的 AI 回合，见 `reviews/stage-a.md`）：`agenteam session start/send/watch` 使用结构化 session event，经 Admin / Management API 投递到目标会话的 Inbox（`src/server/inbox/`）。`sourceKind: internal-session` 要求真实的 `fromSessionId`，目标回合结束后用 `send.result` 自动回投到来源会话；目标忙时排队；**回投的结果和 watch 通知不会触发来源会话的自动回复**；`admission_unconfirmed` 与明确拒绝要区分，不自动重试。
2. **现在的 @ 不是平台转发**：输入框的 @（`src/renderer/components/chat-input/hooks/useMentionPicker.ts`，团队 → 智能体两级选择）只把"提到了谁"作为结构化提示附进当前回合（`src/server/session-engine/query-reminder.ts`），由当前会话的 AI 自己决定是否调用 `session send`。
3. **负责人和普通智能体都是员工**：`EmployeeRecord`（`src/shared/types/employee.ts`）有 `teamAgentId`、`roleTitle`、`activeSessionId`；员工"开启新轮次"后 `activeSessionId` 会变。员工数据由 `src/renderer/config/services/employeeService.ts` 读写（`fix/session-visibility-policy` 分支里正在把它做成共享 store，尚未合并）。
4. **"谁是负责人"目前是猜的**：`src/renderer/components/global-sidebar/leaderEmployee.ts` 的 `isLeaderEmployee` 用 `roleTitle` / `name` 的正则匹配（"负责人""总控"等），`EmployeeRecord` 没有明确的负责人标记。

## 4. 方案方向（Claude 建议；阶段 A 核实可行性并补全）

### 4.1 核心思路：平台按 @ 直接投递，不经 AI 转述
- 用户在会议里发"@A 做 X @B 做 Y"，**平台**把这条消息分别投递给 A、B 的**当前会话**（员工按 `activeSessionId` 解析，每次投递时重新解析），复用第 3 节第 1 点的 Inbox，`fromSessionId` 是会议自己的会话 ID。
- 被 @ 的智能体在**自己的会话**里处理，保留各自的上下文、记忆和工作区；回合结束后结果通过 `send.result` 回到会议，按发言人显示，可以点击跳转到对方会话。
- **发给每个目标的内容**：建议发送整条原话，并标明"这条消息 @ 了你"，不做按 @ 切段（切段容易切错）。如果你认为应该只发与该目标相关的部分，在方案里说明理由。
- **`@所有人`**：展开为所有团队的负责人。
- **不带 @**：只写入会议记录，不投递，也不触发会议助理。
- **被 @ 的智能体看不到彼此的回复**：投递内容只包含用户的这条消息，不附带其他智能体的回复。
- **会议助理**：只有被 @ 时才运行一个回合；它能看到整场会议记录（用户消息 + 所有回复），用来总结和回答。第一版助理**不替用户派活**（不调用 `session send`），除非你在方案里论证需要。
- 每个被 @ 的目标在会议里显示状态：排队中 / 处理中 / 已回复 / 失败 / 未确认送达。

### 4.2 会议由谁持有（新的状态 owner，阶段 A 的重点）
Claude 倾向：**会议本身是一种特殊的会话**（例如带 `sessionKind: 'meeting'` 一类的标记），复用现有的 SessionStore、V2 历史、侧栏入口和 Inbox 回投，而不是另建一套存储。会议助理就是这个会话的 AI。

需要你核实并给出方案的难点：
1. **"只记录、不触发回合"的消息**：现有会话是否支持往历史里追加一条用户消息而不启动 AI 回合？如果不支持，最小改动是什么？
2. **"由平台发起"的投递**：现在 `session send` 只由 AI 通过 CLI 调用。会议需要在用户发送时由平台以会议会话的身份发起投递。应该放在哪一层（例如 SessionEngine facade 新增入口，或 Global Sidecar 的 Admin API），谁来裁决、怎样保证"同一条消息不会重复投递"？
3. **回投怎么上屏**：`send.result` 进入会议会话的 Inbox 后，怎样在会议历史里显示成"某智能体的回复"，而不是用户气泡或隐藏提醒？
4. **助理的上下文**：会议历史里的"已回复"内容要能进入助理回合的上下文，并且要防止回复里的协议标签被当作指令（参考 `system_reminder_protocol.md` 的 neutralize 规则）。
5. **运行时选择**：会议助理用哪个运行时 / 模型（建议沿用现有的默认智能体配置），会议会话归属哪个工作区（建议一个专用的内置工作区，不属于任何团队）。

如果你认为"会议是一种会话"不可行，给出替代方案（例如独立的会议 store），并说明 owner、持久化位置和生命周期。**无论哪种方案，都要先停下等 Claude 审查**，不能直接实现。

### 4.3 界面
- 侧栏顶部新增"智能体会议"入口（标准图标）。第一版只有**一个**常驻会议室，数据结构要能支持以后多个会议。
- 会议面板：消息时间线（发言人头像 / 名称）+ 输入框。@ 选择复用现有的团队 → 智能体选择器，增加 `@所有人` 和 `@会议助理`。
- 不加任何说明性文字（UI 极简文案红线）。

### 4.4 不做的事（第一版）
- 不同步到 IM 群、不跨设备 @ 远端智能体、不做多个会议室、助理不派活。

### 4.5 方案里必须回答的问题
1. 第 3 节是否与代码一致？`session send` 的完整调用链（CLI → Admin API → Inbox → 目标 SessionEngine → `send.result` 回投）在代码里分别在哪？
2. 4.2 的五个难点逐条怎么解决，涉及哪些文件和进程边界？
3. 防重复：用户点一次发送，怎样保证每个目标只收到一次（包括网络重试、页面重渲染）？`admission_unconfirmed` 时界面显示什么？
4. 目标解析：@ 的是员工就按 `activeSessionId` 解析；@ 的是没有员工身份的普通会话怎么处理？目标会话不存在 / 被删除 / 被归档时怎么提示？
5. `@所有人` 的负责人识别：沿用 `isLeaderEmployee`，还是建议给员工增加明确的负责人标记？各自的影响。
6. 会议助理的运行时、工作区和上下文组装方式。
7. 成本与并发：`@所有人` 时同时投递 N 个，目标各自排队；是否需要限制并发或提示？
8. 改动文件清单（按 Rust / Node / Renderer 分组）、新增的持久化或通信方式（列清楚，需要 Claude 与用户确认）、测试计划。

## 5. 验收标准（阶段 B / C 细化，这里先列方向）
- 自动化：@ 解析与目标展开（含 `@所有人`）的纯函数测试；"不带 @ 只记录"；每个目标只投递一次；回投上屏为对应智能体的回复；被 @ 的智能体收到的内容不包含其他智能体的回复；助理只在被 @ 时运行，且能读到会议记录；员工开启新轮次后投递到新的 `activeSessionId`。
- 桌面端：在会议里 @ 两个负责人 + 一个普通智能体，三方各自在自己的会话里回复并回到会议；`@所有人`；不带 @ 的消息不触发任何回合；@会议助理 总结；点击回复跳转到对应会话；某个目标正在忙时排队并最终回复。

## 6. 回报模板
```
## 阶段 X 回报
- 本地 HEAD / 分支：
- 做了什么：
- 结论 / 方案（阶段 A：逐条回答第 4.5 节）：
- 改动文件列表（阶段 B 起）：
- diff 或已推送的分支名：
- 测试 / lint / typecheck 命令与结果（贴原文，失败也照实贴）：
- 手动验收结果（阶段 C）：
- 偏离方案之处或不确定点：
- 需要 Claude 裁决的问题：
```

## 7. 必须停下来回报的情况
- 第 3 节的事实与代码不符
- 任何新的状态 owner、持久化位置、通信方式或进程类型（阶段 A 只出方案，不实现）
- 需要修改 Inbox 的投递语义、`session send` 的协议，或 Rust SidecarManager 的生命周期规则
- 需要改动 `fix/session-visibility-policy` 分支正在改的文件（员工 store、侧栏会话列表），先回报，避免冲突

## 8. Git 约定
- 在 `feat/agent-meeting` 上工作，不在 main 上提交，不开 PR，不合并。
- 提交时逐个列出文件，禁止 `git add -A` / `git add .`；Commit 使用 Conventional Commits，并附非空 body。
- 功能提交与 `specs/handoff/` 文档分开提交。
