# Claude 审查意见：阶段 B（分支 feat/agent-meeting @ 1cf0ea2d + a6b3019c）

## 结论：主体实现批准；修完 B1–B5 后，等 `fix/session-visibility-policy` 合并再接侧栏入口

### 已核实、批准的部分
- **A2 拦截**：只在 `/api/inbox/drain` 一处按 `sessionKind === 'meeting'` 分流到 `handleMeetingInboxDrain`，会议会话的消息不会进入 `enqueueInboxMessage`。`send.request` 返回 `accepted: false`（409）。Rust `http_post_drain` 每次只发一条消息（`{"messages":[message]}`），所以不会出现混合批次。
- **A1 写入者**：`orchestrator` 和 `inbox-receiver` 都通过 `getActiveSessionTranscript ?? activateSessionTranscript` 拿到同一个 active writer，`observe(..., boundary=true)` 新建独立消息，revision 连续。
- **A3**：抽出 `resolveEmployeeActiveTarget` 供 `handleEmployeeSend` 和会议共用。
- **A4**：助理回合走 `sendDesktopMessage`，不带 inboxMeta / replyBack；游标只在 `onTerminal` 收到 `complete` 时推进。上下文只取"上次游标之后、到本条用户消息为止"的记录；派发等待期间到达的回复会留在游标之后，下次一并提供，不会丢。
- **A5**：会议工作区不在 projects 里；@ 选择器、IM 绑定、Rust 搜索索引 / 查询都显式排除了会议会话；`is_history_visible_session` 的通用规则没有动。
- **A6**：并发 4、上限 20、≥ 5 个目标时确认、`clientRequestId` 三层幂等、目标去重；`ensureMeetingSession` 在 Global Sidecar 内对并发请求去重。
- 未动侧栏、`sessionVisibility.ts`、`employeeService.ts`，按约定停在侧栏入口前。

## 必须修改

### B1. 回复必须来自当初投递的那个会话（安全）
`handleMeetingInboxDrain` 只按 `requestEventId` 匹配 dispatch，**没有检查** `send.result` 的 `sourceSessionId` 是否等于该 dispatch 记录的 `targetSessionId`。要求：不一致时丢弃（`accepted: true`，不写入，记一条 warn 日志），并补测试（伪造 `sourceSessionId` 的回复不会出现在会议里，也不会改动 dispatch 状态）。员工在投递之后开启了新轮次也没关系：回复来自投递时记录的那个会话，仍然匹配。

### B2. 跑完整的 `npm run lint`（不是只对改动文件跑 eslint）
完整 lint 包含依赖检查、`verify:agent-docs`、`verify:no-myagents`。`systemReminder.ts` 的 `MEETING_STRUCTURAL_TAGS` 里新写了 `'myagents-session-event'` 字面量，很可能触发 `verify:no-myagents`。如果触发，改成引用已有的常量（例如 session-event 模块里定义 legacy tag 的地方），不要新增字面量，也不要修改检查脚本。依赖检查的警告数要和基线一致（先在基线上确认数量）。

### B3. Rust 改动要跑对应的测试和 clippy
改了 `search/session_indexer.rs`、`search/session_query.rs`，但报告只跑了 `session_visibility` 和 `session_transcript` 的测试。要求：再跑 search 模块的相关测试，补"会议会话不会被索引 / 搜到"的测试（如果还没有），并跑 CI 同款的 clippy 参数，贴原文。

### B4. 按 system reminder 的接入清单逐条说明
`system_reminder_protocol.md` 的"前端接入 Checklist"有 8 条，现在只处理了 `MeetingMessageList` 的过滤。要求在报告里逐条写"需要 / 不需要 + 理由"，至少包括：
- `Message.tsx` 的原始兜底剥离：如果会议会话通过其他入口（深链、历史跳转）在普通聊天页打开，纯隐藏的 `MEETING_CONTEXT` 行不能以原文显示。要么补上剥离逻辑，要么证明这条路径打不开会议会话。
- `sessionTitle.ts` / `session-message-preview.ts`：会议标题是固定的（`titleSource: 'user'`），搜索也排除了会议会话；在报告里说明，确认不需要改。
- 测试清单里"envelope 不能被注入破坏"已有测试的，指明测试名称即可。

### B5. drain 结果语义更严格（小改）
现在只要批次里有一条被接受，即使另一条 `send.request` 被拒，也会整体返回 `accepted: true`。虽然 Rust 每次只发一条，仍要求改成"有任何一条被拒就返回 `accepted: false` 并带上原因"，避免以后改成批量发送时把拒绝伪装成接受。补一条测试。

## 已知限制（保留，写进最终说明）
- 本地投递传输失败显示为"失败"，没有区分"未确认"（第一版不改 `deliver.rs`）。
- 每次 @会议助理 都会在会议历史里留下一条隐藏的上下文行（上限约 64 KiB），会让历史文件变大。可以接受，记录在案。

## 下一步
1. 修 B1–B5，单独提交，在 `stage-b.md` 末尾追加"B1–B5 修复"一节，贴命令原文，推送后停下。
2. 侧栏入口、Tab 接线、阶段 C：等 `fix/session-visibility-policy` 合并到 main 之后，Claude 会更新 HANDOFF 通知你 rebase。

---

## 复审（@ c15948b2 + 016312bc）：B1、B3、B4、B5 通过；B2 引入了一个安全回退，必须修（C1）

- **B1 通过**：`sourceSessionId` 与 dispatch 记录的 `targetSessionId` 不一致时丢弃并记 warn 日志，有测试。
- **B3 通过**：search indexer / query、session_visibility、session_transcript 测试都跑了，新增"会议会话不进搜索"的测试；`--lib` clippy 通过。`--all-targets` 报的 `src/cli.rs:1116` 属于基线既有问题，与本次无关。
- **B4 通过**：8 条清单逐条说明，`Message.tsx` 兜底剥离补上了 `MEETING_CONTEXT`。
- **B5 通过**：批次里有任何一条被拒就返回 `accepted: false`，有测试。
- `lint:deps` 从 16 条变成 17 条，新增的是还没接线的 `features/meeting/tabContract.ts`（孤儿文件）。接入 Tab 后应恢复为 16 条，阶段 C 前要确认。

### C1. 旧版 session-event 标签不能从中和列表里删掉（安全回退，必须修）
为了通过 `verify:no-myagents`，`systemReminder.ts` 的 `MEETING_STRUCTURAL_TAGS` 直接**删掉了** `'myagents-session-event'`。但这个旧拼写仍然会被解析（`src/shared/channelContext.ts:503`、`src/server/inbox/session-event.ts` 的注释写明"已存历史仍会解析它，绝不能被夹带进事件内容"）。`neutralizeMeetingReminderContent` 是会议上下文的唯一一层中和，删掉之后，智能体回复里出现的 `<myagents-session-event ...>` 会原样进入会议助理的上下文。

要求：
- **恢复对旧拼写的中和**，并且做成**单一来源**：在 `src/shared/` 导出一个常量（例如 `LEGACY_SESSION_EVENT_TAG`，或 `SESSION_EVENT_TAG_SPELLINGS = [SESSION_EVENT_TAG, LEGACY_SESSION_EVENT_TAG]`），会议的中和列表、`server/inbox/session-event.ts` 的 `STRUCTURAL_TAGS`、`channelContext.ts` 的判断都改为引用它，不再各自写字面量。
- `verify:no-myagents` 的脚本注释明确允许"在审查中有意识地扩展 allowlist"。这是兼容旧数据的必要用法，**Claude 批准**：做完上面的收口后，运行 `node scripts/verify-no-myagents.mjs --write` 重新生成 allowlist，确认总行数没有增加（只是从多个文件集中到一个常量定义处），并在报告里贴出 allowlist 的 diff。不要用拼接字符串、正则拆写之类的办法绕过检查。
- 补测试：回复正文里包含 `<myagents-session-event ...>`、`</myagents-session-event>`（含全角括号写法）时，`MEETING_CONTEXT` 输出中被中和。

## 下一步
1. 修 C1，单独提交，在 `stage-b.md` 末尾追加"C1 修复"一节，贴 lint（含 `verify:no-myagents`）和测试原文，推送后停下。
2. 侧栏入口、Tab 接线、阶段 C：仍然等待 `fix/session-visibility-policy` 合并到 main。

---

## 第三轮复审（@ 3e7a0c15 + 62a7fc40）：C1 通过；allowlist 多删了一行，需修 D1

- **C1 通过**：`src/shared/systemReminder.ts` 导出 `LEGACY_SESSION_EVENT_TAG` 和 `SESSION_EVENT_TAG_SPELLINGS`，会议中和列表、`server/inbox/session-event.ts` 的 `STRUCTURAL_TAGS`、`channelContext.ts` 的判断都改为引用它，实现单一来源；测试覆盖了半角和全角括号。allowlist 里 `session-event.ts`、`channelContext.ts` 两项移除，`systemReminder.ts` 从 2 变成 3，符合预期。

### D1. 恢复 allowlist 中的 `"AGENTS.md": 2`（必须修）
这次 `--write` 还**删掉了 `"AGENTS.md": 2`**，与本次改动无关。原因是：`AGENTS.md` 在仓库里是指向 `CLAUDE.md` 的**符号链接**（git mode 120000）。在你的 Windows 检出里，它被存成一个只含 `CLAUDE.md` 一行文本的普通文件，所以统计结果是 0；而在 Linux / macOS（以及 CI）上脚本会跟随符号链接，读到 `CLAUDE.md` 的内容，统计结果是 2。按现在的 allowlist，**`verify:no-myagents` 会在 Linux / macOS / CI 上失败**。

要求：
- 只把 `"AGENTS.md": 2` 这一项加回 `scripts/myagents-allowlist.json`，其他项保持本次修改后的状态。
- 以后在 Windows 上运行 `--write` 后，要逐行核对 allowlist 的 diff，只保留和本次改动有关的变化（这一点写进报告的"已知事项"）。
- 单独提交（`fix(lint): ...`，要有 body），推送后停下。

## 阶段 B 结论
D1 修完后，阶段 B 视为通过。侧栏入口、Tab 接线（接上后 `lint:deps` 应恢复为基线 16 条）和阶段 C 桌面端验收，仍然等 `fix/session-visibility-policy` 合并到 main。

---

## 第四轮复审（@ 13f06449 + 2bd8968e）：D1 通过，阶段 B 通过

`scripts/myagents-allowlist.json` 只加回了 `"AGENTS.md": 2`，其余保持 C1 后的状态。阶段 B 完成。

用户决定：`fix/session-visibility-policy` **不做桌面端验收**。它的后续处理（rebase 到最新 main 后合并，或放弃）正在与用户确认；确认后 Claude 会更新本文件第一节，告诉你侧栏入口和 Tab 接线基于哪个分支来做。
