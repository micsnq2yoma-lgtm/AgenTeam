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
