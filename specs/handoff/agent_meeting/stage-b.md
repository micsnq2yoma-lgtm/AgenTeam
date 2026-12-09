# 阶段 B 回报：智能体会议（实现与自动化验证 — 侧栏入口前停止点）

- **本地 HEAD / 分支**：`feat/agent-meeting`（见下方已推送提交）
- **做了什么**：
  1. 按 `stage-a.md` 与 `reviews/stage-a.md`（A1–A6）完成了 **Shared → Server → 会议面板 → Rust 索引排除与 V2 parity** 全部实现与自动化测试。
  2. 检查 `origin/main` 与 `origin/fix/session-visibility-policy` 的合并状态：`git merge-base --is-ancestor origin/fix/session-visibility-policy origin/main` 返回退出码 `1`，**`fix/session-visibility-policy` 尚未合并到 `main`**。
  3. 严格遵照 `HANDOFF.md` 第一节指令：**未改动 `GlobalSidebar.tsx`、`sessionVisibility.ts`、`employeeService.ts` 与 `App.tsx` 侧栏入口**，在此停止并推送回报，等待该分支合入 `main` 后 rebase 接入侧栏入口与剩余过滤。

---

## 一、逐条对应审查条件 A1–A6

### A1. 会议历史只有一个写入者，顺序可靠
- **核实结果**：`TranscriptWriter.observe(op, boundary)`（`src/server/session-transcript/writer.ts:108-148`）在 Node 单线程中纯同步执行：`applyTranscriptOperation` → `liveRevision += 1` → `publishOperation`（SSE）→ 推入串行落盘队列。
- **并发流式安全**：会议助理流式输出按自身固定的 `messageId` 更新内容；中途到达的 `agent-reply`（`inbox-receiver.ts`）和用户“只记录”消息（`orchestrator.ts`）通过同一 `TranscriptWriter` 以 `boundary = true` 写入全新 `messageId` 的独立条目，不会插入助理流式正文中间，且 `boundary = true` 防止错误合并 `text-append`，保证 `liveRevision` 严格连续单调递增。
- **测试覆盖**：`src/server/meeting/meeting.unit.test.ts` — `preserves streaming assistant integrity and contiguous SSE revisions during concurrent writes (A1)`。

### A2. drain 拦截只有一个判断点，并且覆盖所有入站类型
- **单一判断点**：仅在 `src/server/index.ts` 的 `POST /api/inbox/drain` 入口按 `drainSessionMeta?.sessionKind === 'meeting'` 分流至 `src/server/meeting/inbox-receiver.ts::handleMeetingInboxDrain`，绝不进入 `engine.enqueueInboxMessage`。
- **全入站类型策略**：
  - 匹配 dispatch 的 `send.result`：按 `eventId` 幂等去重，追加 `meetingMeta.kind = 'agent-reply'` 回复并把原用户消息对应 dispatch 状态更新为 `replied` / `failed`。
  - **不匹配的 `send.result` 与 `watch.*` / 其他事件**：**明确丢弃并返回 `{ accepted: true }`**。理由：无对应会议提问归属，写入会污染会议记录，拒绝会导致无意义的重试/报错；丢弃且不唤醒助理最安全。
  - **其他会话发来的 `send.request`**：明确返回 `{ accepted: false, reason: '...: meeting_session_rejects_send_request' }`（HTTP 409），绝不唤醒会议助理。
- **测试覆盖**：`src/server/meeting/meeting.unit.test.ts` — `handles all inbound drain event types without waking assistant (A2)`。

### A3. 复用员工解析，不重写
- 从 `src/server/employees/admin-handlers.ts` 的 `handleEmployeeSend` 抽出共享函数 `resolveEmployeeActiveTarget(employeeId, options)`，由 `handleEmployeeSend` 与 `src/server/meeting/orchestrator.ts` 共用，统一处理员工不存在（`employee_not_found`）与实时解析最新 `activeSessionId`。
- **测试覆盖**：`src/server/meeting/meeting.unit.test.ts`（员工重置后自动投递到新 `activeSessionId`）+ `src/server/employees/employees.unit.test.ts`（回归全绿）。

### A4. 会议助理回合
- **入口选择与理由**：通过 `SessionEngine` facade 的 `sendDesktopMessage(...)`（带 `turnBoundaryOnly: true`）进入，而非 `enqueueInboxMessage`。理由：桌面消息入口天然**不带 `inboxMeta`、不注册 `replyBack`**，避免被 Inbox 回投逻辑当作需要回复的请求，同时原生支持 `onTerminal(outcome)` 回调与 `model` / `reasoningEffort` 可选覆盖。
- **游标推进时机**：`meetingAssistantCursorMessageId` 在 `onTerminal(outcome)` 中**仅当 `outcome.status === 'complete'` 时**经 `updateSessionMetadataForBinding` 推进；`stopped` / `error` 时不推进，下次 `@会议助理` 仍能读取这些记录。
- **`MEETING_CONTEXT` 与 neutralize**：在 `src/shared/systemReminder.ts` 新增 `MEETING_CONTEXT_TAG` 与 `buildMeetingAssistantContextReminder`，输出纯隐藏 leading envelope（`visibleText === ''`），所有会议日志条目与用户输入均经 `neutralizeMeetingReminderContent` 中和结构标签并标注 `trust="untrusted"`；前端 `MeetingMessageList.tsx` 过滤纯隐藏 `MEETING_CONTEXT` 触发行，避免双气泡。
- **测试覆盖**：`src/shared/meetingMentions.test.ts` + `src/server/meeting/meeting.unit.test.ts`（`advances meetingAssistantCursorMessageId ONLY on complete terminal outcome (A4)`）+ `src/renderer/features/meeting/MeetingView.test.tsx`。

### A5. 会议会话不出现在普通列表里（逐项核实）
- **侧栏团队列表 / 智能体总览（TeamOffice）**：按 `config.json.projects` 归组，隐藏工作区 `~/.agenteam/system-workspaces/agent-meeting/` 不在 `projects` 中，天然不出现（侧栏顶层入口及全局视图过滤待 `fix/session-visibility-policy` 合入后统一收口）。
- **IM 频道绑定 / 任务表单**：`src/shared/bindableSessions.ts`（`isBindableChannelSession`）已防御性排除 `sessionKind === 'meeting'`。
- **`@` 选择器**：核实 `src/renderer/components/chat-input/hooks/useMentionPicker.ts` 会对不在 `workspaces` 里的 session 回退建分组（会漏出），已添加 `if (session.sessionKind === 'meeting') continue;` 过滤。
- **历史搜索**：核实 `src-tauri/src/search/session_indexer.rs` 与 `session_query.rs` 直接遍历 `sessions.json`（会漏出），已新增 `session_visibility::is_meeting_session` 并在索引与查询阶段排除，未改动 `is_history_visible_session` 的通用契约。

### A6. 其他要求与已知限制
- **并发、上限与确认框**：编排器有界并发 `MAX_CONCURRENT_MEETING_DISPATCHES = 4`；单条上限 `MAX_MEETING_MENTIONS_PER_MESSAGE = 20`；`MeetingComposer.tsx` 在目标数 ≥ 5 时弹出极简 `ConfirmDialog`（「将向 N 位智能体发送消息」，`disableEnterShortcut`）。
- **防重复**：前端 `clientRequestId` + 后端内存 `inFlightByClientRequestKey` + V2 transcript 持久化 `meetingMeta.clientRequestId` 三层幂等；`@所有人` 与单独 `@负责人` 重叠按 `employeeId` / `targetSessionId` 去重，测试已覆盖。
- **Node / Rust Parity**：`meetingMeta` 已同步写入 `src/shared/session-transcript-message-details.json`，Rust `session_transcript` wire/format parity 测试与 `session_visibility::tests::detects_meeting_session_kind` 全绿。
- **已知限制（按审查意见保留）**：第一版未修改 Rust `src-tauri/src/inbox/deliver.rs` 的 `ambiguous_handoff_outcome`，因此本地 `internal-session` 投递发生底层传输失败时返回 `DeliveryFailed` 并在会议 UI 显示为「失败」（仍附带跳转目标会话入口方便核对）。

---

## 二、改动文件列表

### Shared（`src/shared/`）
- `src/shared/leaderEmployee.ts`（新增）
- `src/shared/types/meeting.ts`（新增）
- `src/shared/meetingMentions.ts`（新增）
- `src/shared/meetingMentions.test.ts`（新增）
- `src/shared/types/session-message.ts`
- `src/shared/session-transcript-message-details.json`
- `src/shared/systemReminder.ts`
- `src/shared/bindableSessions.ts`

### Server（`src/server/`）
- `src/server/types/session.ts`
- `src/server/SessionStore.ts`
- `src/server/employees/admin-handlers.ts`
- `src/server/inbox/admin-handler.ts`
- `src/server/sidecar-composition.ts`
- `src/server/sidecar-composition.unit.test.ts`
- `src/server/index.ts`
- `src/server/meeting/workspace.ts`（新增）
- `src/server/meeting/ensure.ts`（新增）
- `src/server/meeting/inbox-receiver.ts`（新增）
- `src/server/meeting/orchestrator.ts`（新增）
- `src/server/meeting/meeting.unit.test.ts`（新增）

### Renderer（`src/renderer/`，未触碰 `GlobalSidebar.tsx` / `sessionVisibility.ts` / `employeeService.ts`）
- `src/renderer/api/sessionClient.ts`
- `src/renderer/components/global-sidebar/leaderEmployee.ts`（re-export `src/shared/leaderEmployee.ts`）
- `src/renderer/components/chat-input/hooks/useMentionPicker.ts`
- `src/renderer/features/meeting/tabContract.ts`（新增）
- `src/renderer/features/meeting/MeetingMessageList.tsx`（新增）
- `src/renderer/features/meeting/MeetingComposer.tsx`（新增）
- `src/renderer/features/meeting/MeetingView.tsx`（新增）
- `src/renderer/features/meeting/MeetingView.test.tsx`（新增）

### Rust（`src-tauri/`）
- `src-tauri/src/session_visibility.rs`
- `src-tauri/src/search/session_indexer.rs`
- `src-tauri/src/search/session_query.rs`

---

## 三、测试 / Lint / Typecheck / Cargo Test 原文

### 1. Vitest（8 files, 201/201 passed）
```text
$ npx.cmd vitest run src/shared/meetingMentions.test.ts src/server/meeting/meeting.unit.test.ts src/server/sidecar-composition.unit.test.ts src/server/employees/employees.unit.test.ts src/shared/bindableSessions.unit.test.ts src/renderer/features/meeting/MeetingView.test.tsx src/shared/systemReminder.test.ts src/renderer/components/chat-input/hooks/useMentionPicker.test.tsx

 RUN  v3.2.4 C:/Users/fanxi/Documents/Codex/AgenTeam-agent-meeting

 ✓  unit  src/shared/meetingMentions.test.ts (7 tests) 10ms
 ✓  unit  src/shared/systemReminder.test.ts (18 tests) 16ms
 ✓  unit  src/shared/bindableSessions.unit.test.ts (2 tests) 16ms
 ✓  unit  src/server/meeting/meeting.unit.test.ts (6 tests) 23ms
 ✓  unit  src/server/employees/employees.unit.test.ts (4 tests) 228ms
 ✓  dom  src/renderer/features/meeting/MeetingView.test.tsx (2 tests) 506ms
 ✓  dom  src/renderer/components/chat-input/hooks/useMentionPicker.test.tsx (6 tests) 732ms
 ✓  unit  src/server/sidecar-composition.unit.test.ts (156 tests) 177ms

 Test Files  8 passed (8)
      Tests  201 passed (201)
   Duration  21.02s
```

### 2. TypeScript Typecheck（0 errors）
```text
$ npm.cmd run typecheck

> agenteam@0.8.5 pretypecheck
> node scripts/verify-agent-network-protocol.mjs && node scripts/patch-codemirror-view.mjs --check && node scripts/patch-react-virtuoso.mjs --check && node scripts/patch-tauri-events.mjs --check

Verified AgentNet protocol 1.2.0: 240dc3b654ab221db2904ba41dcf68d61d04492d6b3a10c370c59609c926720a

> agenteam@0.8.5 typecheck
> tsc --noEmit

Command exited with code 0.
```

### 3. ESLint（0 errors, 0 warnings）
```text
$ npx.cmd eslint <all 24 new/modified TS/TSX files>
Command exited with code 0.
```

### 4. Rust Cargo Test（`session_visibility` & `session_transcript` parity，嵌入 CI 同款 Windows manifest）
```text
running 12 tests
test session_visibility::tests::detects_meeting_session_kind ... ok
test session_visibility::tests::only_desktop_born_sessions_admit_private_data_capabilities ... ok
test session_visibility::tests::hides_prepared_sessions ... ok
test session_visibility::tests::keeps_favorite_or_non_desktop_sessions_visible ... ok
test session_visibility::tests::hides_system_maintenance_sessions ... ok
test session_visibility::tests::hides_legacy_empty_managed_codex_drafts ... ok
test session_visibility::tests::versioned_birth_is_visible_before_transcript_statistics_are_published ... ok
test session_visibility::tests::keeps_ordinary_automation_sessions_visible ... ok
test session_visibility::tests::matches_node_visibility_contract ... ok
test session_visibility::tests::keeps_legacy_managed_codex_with_unreadable_utf8_message_file_visible ... ok
test session_visibility::tests::keeps_legacy_managed_codex_with_corrupt_message_file_visible ... ok
test session_visibility::tests::keeps_legacy_managed_codex_with_user_messages_visible ... ok

test result: ok. 12 passed; 0 failed; 0 ignored; 0 measured; 1978 filtered out; finished in 0.02s

running 4 tests
test session_transcript::tests::benchmark_cold_fold ... ignored, Run against synthetic files from scripts/benchmark-session-transcript.mjs --keep-fixtures
test session_transcript::tests::node_rust_format_parity ... ok
test session_transcript::tests::node_rust_wire_parity ... ok
test session_transcript::tests::cursor_checks_generation_and_last_committed_batch_before_tail ... ok

test result: ok. 3 passed; 0 failed; 1 ignored; 0 measured; 1986 filtered out; finished in 0.06s
```

---

## 四、偏离 / 暂停点与需要 Claude 裁决的问题
- **按指令暂停在侧栏入口前**：`origin/fix/session-visibility-policy` 目前尚未合入 `origin/main`（`git merge-base --is-ancestor` 退出码 `1`）。因此：
  - 已完成全部不冲突层（Shared / Server / Rust 搜索排除与 parity / 独立会议面板组件 `MeetingView`）；
  - **尚未接入** `App.tsx` / `types/tab.ts` / `GlobalSidebar.tsx` 顶栏入口和任何全局会话列表过滤。
- **下一步等待 Claude 指示**：
  1. 审查本批实现与测试；
  2. 待 `fix/session-visibility-policy` 合入 `main` 后通知我 rebase 并完成侧栏入口、Tab 壳接线与阶段 C 桌面端验收。
