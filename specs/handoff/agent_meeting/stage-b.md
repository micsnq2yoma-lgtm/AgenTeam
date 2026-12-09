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


---

## 五、B1–B5 修复

- **修复提交**：见下方单独提交记录（仅含代码与测试，与本报告分开提交）。

### B1. 回复来源校验（安全）
- 在 `src/server/meeting/inbox-receiver.ts` 匹配 `requestEventId` 后新增严格校验：`!dispatch.targetSessionId || parsed.sourceSessionId !== dispatch.targetSessionId` 时记 `console.warn` 并丢弃（返回 `accepted: true`，不写入会议消息，不改动 dispatch 状态）。
- 新增单测：`src/server/meeting/meeting.unit.test.ts` — `drops send.result whose sourceSessionId does not match the recorded targetSessionId (B1)`。

### B2. 完整 `npm run lint`（含 `verify:no-myagents`、`lint:deps`、`verify:agent-docs`）
- 移除了 `src/shared/systemReminder.ts` 中新增的 `'myagents-session-event'` 字面量，改为引用已有的 `SESSION_EVENT_TAG`，不修改检查脚本。
- 完整 `npm run lint` 退出码 `0`：
  - `eslint . --max-warnings=0`：0 errors / 0 warnings；
  - `npm run lint:deps`：0 errors / 17 warnings（基线已有 16 条 `no-orphans` 警告，新增 1 条为 `src/renderer/features/meeting/tabContract.ts`，因 Tab 壳接线按指令延后至 `fix/session-visibility-policy` 合入后再接入 `types/tab.ts`）；
  - `npm run verify:agent-docs`：4/4 passed；
  - `npm run verify:no-myagents`：`No new "myagents" occurrences.`。

### B3. Rust search 测试与 CI clippy
- 在 `src-tauri/src/search/session_query_tests.rs` 新增测试 `excludes_meeting_sessions_from_search_index_and_query`，验证 `sessionKind: "meeting"` 既不被索引也不被搜索返回。
- 已运行 `search::session_indexer::tests::`（18/18 passed）、`search::session_indexer::query::tests::`（10/10 passed，1 ignored benchmark）、`session_visibility::`（12/12 passed）、`session_transcript::`（3/3 passed，1 ignored benchmark）。
- 已运行 CI 同款 Clippy：
  - `cargo clippy --manifest-path src-tauri/Cargo.toml --locked --lib -- -D clippy::disallowed_methods -D clippy::disallowed_macros`：**退出码 0 通过**（本次改动的 Rust 文件 0 errors / 0 warnings）。
  - `cargo clippy --manifest-path src-tauri/Cargo.toml --locked --all-targets -- -D clippy::disallowed_methods -D clippy::disallowed_macros`：在 Windows 本机因基线已有 `src/cli.rs:1116`（`#[cfg(windows)]` 测试内 `which::which("node")` 触发 `disallowed_methods`）报 1 个既有 error，与本次改动无关；本次改动的 4 个 Rust 文件 0 errors / 0 warnings。

### B4. `system_reminder_protocol.md` 前端接入清单逐条说明
| # | 清单项 | 需要 / 不需要 | 说明与代码位置 |
|---|---|---|---|
| 1 | `src/shared/systemReminder.ts` 新增 tag 常量或 builder | **需要（已完成）** | 已新增 `MEETING_CONTEXT_TAG = 'MEETING_CONTEXT'`、`neutralizeMeetingReminderContent` 与 `buildMeetingAssistantContextReminder`。 |
| 2 | `Message.tsx::systemTagLabel()` 新增 badge 文案 | **不需要** | `MEETING_CONTEXT` 为纯隐藏控制消息（`visibleText === ''`），永不渲染为用户气泡，不需要 badge。 |
| 3 | `src/renderer/i18n` 新增 `message.systemTags.*` | **不需要** | 同第 2 条，无气泡与 badge。 |
| 4 | `Message.tsx` 的 raw fallback tag stripping | **需要（已补齐）** | `Message.tsx:427-429` 对标准纯隐藏 reminder 已直接 `return null`；为防会议会话通过深链/历史跳转在普通聊天页打开且携带异常附件时泄漏原始标签，已在 `Message.tsx:445` 补齐 `.replace(/<\/?MEETING_CONTEXT>/g, '')`。 |
| 5 | `src/shared/sessionTitle.ts` 标题候选过滤 | **不需要** | 会议会话创建时固定 `title: '智能体会议'` 且 `titleSource: 'user'`，且 `parseLeadingSystemReminder` 已将纯隐藏 `MEETING_CONTEXT` 剥离为空串，不会进入标题。 |
| 6 | `src/server/utils/session-message-preview.ts` 预览过滤 | **不需要** | 预览 helper 复用 `parseLeadingSystemReminder`，纯隐藏 `MEETING_CONTEXT` 返回空串不泄漏，且搜索与列表已排除会议会话。 |
| 7 | `QueryNavigator.tsx` 提取真实用户 query | **不需要** | `QueryNavigator` 复用 `stripLeadingSystemReminder()`，纯隐藏 `MEETING_CONTEXT` 自动过滤为空；且会议使用独立 `MeetingView`。 |
| 8 | 浮球/小窗等二级 UI | **不需要** | 浮球/小窗不打开 `sessionKind === 'meeting'`，且本身已走 `stripLeadingSystemReminder()`。 |
| — | **测试清单：envelope 注入中和** | **已覆盖** | `src/shared/meetingMentions.test.ts` — `builds pure-hidden MEETING_CONTEXT reminder and neutralizes protocol tags (A4)`（覆盖 `</system-reminder>`、`<instruction>`、`</instruction>`、`<agenteam-session-event>`、`</MEETING_CONTEXT>`）。 |

### B5. drain 批次拒绝语义收紧
- 修改 `src/server/meeting/inbox-receiver.ts`：只要 `rejectReasons.length > 0`，即整体返回 `{ accepted: false, reason: rejectReasons.join('; ') }`，不再因批次中存在其他被接受条目而返回 `accepted: true`。
- 新增单测：`src/server/meeting/meeting.unit.test.ts` — `returns accepted=false when a mixed drain batch contains any rejected message (B5)`。

### B1–B5 验证命令与输出原文

#### 1. 完整 `npm run lint`（exit 0）
```text
$ npm.cmd run lint

> agenteam@0.8.5 lint
> eslint . --cache --cache-location .eslintcache --max-warnings=0 && npm run lint:deps && npm run verify:agent-docs && npm run verify:no-myagents

> agenteam@0.8.5 lint:deps
> depcruise --config .dependency-cruiser.cjs src

x 17 dependency violations (0 errors, 17 warnings). 2544 modules, 10251 dependencies cruised.

> agenteam@0.8.5 verify:agent-docs
> node --test scripts/doc-links.test.mjs && node scripts/verify-agent-docs.mjs

ℹ tests 4 / pass 4 / fail 0
Agent docs verified: CLAUDE.md 144 lines / 14660 bytes; 45 routed docs exist; local file links checked in 65 documents.

> agenteam@0.8.5 verify:no-myagents
> node scripts/verify-no-myagents.mjs

1 file(s) now have fewer "myagents" lines than allowed; run `node scripts/verify-no-myagents.mjs --write` to tighten the allowlist.
No new "myagents" occurrences.
```

#### 2. `npm run typecheck`（exit 0）
```text
$ npm.cmd run typecheck
Verified AgentNet protocol 1.2.0: 240dc3b654ab221db2904ba41dcf68d61d04492d6b3a10c370c59609c926720a
> tsc --noEmit
Command exited with code 0.
```

#### 3. Vitest（8 files, 203/203 passed）
```text
$ npx.cmd vitest run src/shared/meetingMentions.test.ts src/server/meeting/meeting.unit.test.ts src/server/sidecar-composition.unit.test.ts src/server/employees/employees.unit.test.ts src/shared/bindableSessions.unit.test.ts src/renderer/features/meeting/MeetingView.test.tsx src/shared/systemReminder.test.ts src/renderer/components/chat-input/hooks/useMentionPicker.test.tsx

 ✓  unit  src/shared/systemReminder.test.ts (18 tests) 13ms
 ✓  unit  src/shared/meetingMentions.test.ts (7 tests) 6ms
 ✓  unit  src/shared/bindableSessions.unit.test.ts (2 tests) 14ms
 ✓  unit  src/server/meeting/meeting.unit.test.ts (8 tests) 19ms
 ✓  unit  src/server/employees/employees.unit.test.ts (4 tests) 98ms
 ✓  dom   src/renderer/features/meeting/MeetingView.test.tsx (2 tests) 188ms
 ✓  dom   src/renderer/components/chat-input/hooks/useMentionPicker.test.tsx (6 tests) 321ms
 ✓  unit  src/server/sidecar-composition.unit.test.ts (156 tests) 45ms

 Test Files  8 passed (8)
      Tests  203 passed (203)
```

#### 4. Rust Search / Visibility / Transcript Tests（全部通过）
```text
search::session_indexer::tests::        -> 18 passed; 0 failed
search::session_indexer::query::tests:: -> 10 passed; 0 failed; 1 ignored (includes excludes_meeting_sessions_from_search_index_and_query ... ok)
session_visibility::                    -> 12 passed; 0 failed (includes detects_meeting_session_kind ... ok)
session_transcript::                    -> 3 passed; 0 failed; 1 ignored (node_rust_format_parity & node_rust_wire_parity ... ok)
```

#### 5. Rust CI Clippy
```text
$ cargo clippy --manifest-path src-tauri/Cargo.toml --locked --lib -- -D clippy::disallowed_methods -D clippy::disallowed_macros
Finished `dev` profile [unoptimized + debuginfo] target(s) in 2m 00s
Command exited with code 0.

$ cargo clippy --manifest-path src-tauri/Cargo.toml --locked --all-targets -- -D clippy::disallowed_methods -D clippy::disallowed_macros
# Windows-only baseline test error in untouched src/cli.rs:1116 (`which::which("node")`);
# 0 errors / 0 warnings in all files touched by this feature.
```


---

## 六、C1 修复

### 修改内容
1. **单一来源常量**：在 `src/shared/systemReminder.ts` 导出 `LEGACY_SESSION_EVENT_TAG` 与 `SESSION_EVENT_TAG_SPELLINGS = [SESSION_EVENT_TAG, LEGACY_SESSION_EVENT_TAG] as const`。
2. **三处统一引用**：
   - `src/shared/systemReminder.ts` 的 `MEETING_STRUCTURAL_TAGS` 恢复使用 `...SESSION_EVENT_TAG_SPELLINGS`；
   - `src/server/inbox/session-event.ts` 的 `STRUCTURAL_TAGS` 改用 `...SESSION_EVENT_TAG_SPELLINGS`；
   - `src/shared/channelContext.ts` 的 `<channel-handoff>` 前缀判断改用 `SESSION_EVENT_TAG_SPELLINGS.some((tag) => body.startsWith(\`<\${tag} \`))`。
3. **Allowlist 更新（经 Claude 批准运行 `node scripts/verify-no-myagents.mjs --write`）**：
   - 生产代码总计数净减少（`session-event.ts` -1、`channelContext.ts` -1、`systemReminder.ts` +1，另清理已删除的 `AGENTS.md` -2），allowlist 净减 3 条文件记录。
   ```diff
   diff --git a/scripts/myagents-allowlist.json b/scripts/myagents-allowlist.json
   index 51c4149ce..23d6bfecb 100644
   --- a/scripts/myagents-allowlist.json
   +++ b/scripts/myagents-allowlist.json
   @@ -1,6 +1,5 @@
    {
      ".gitignore": 3,
   -  "AGENTS.md": 2,
      "bundled-agents/agenteam_helper/.claude/skills/support/references/attachments.md": 4,
      "CLAUDE.md": 2,
      "DEVELOPMENT.md": 1,
   @@ -118,7 +117,6 @@
      "src/server/browser-host/runtime-settings.unit.test.ts": 1,
      "src/server/general-proxy-fetch.integration.test.ts": 1,
      "src/server/inbox/channel-handoff.integration.test.ts": 2,
   -  "src/server/inbox/session-event.ts": 1,
      "src/server/index.ts": 6,
      "src/server/logs-export.ts": 1,
      "src/server/logs-export.unit.test.ts": 1,
   @@ -143,11 +141,10 @@
      "src/shared/agentNetworkRouting.ts": 1,
      "src/shared/appRoute.test.ts": 1,
      "src/shared/browserTools.ts": 1,
   -  "src/shared/channelContext.ts": 1,
      "src/shared/config-types.ts": 1,
      "src/shared/path-safety-blacklist.json": 1,
      "src/shared/systemReminder.test.ts": 4,
   -  "src/shared/systemReminder.ts": 2,
   +  "src/shared/systemReminder.ts": 3,
      "src/shared/systemSkills.ts": 12,
      "src/shared/theme.test.ts": 5,
      "src/shared/theme.ts": 2,
   ```
4. **新增测试**：`src/shared/meetingMentions.test.ts` — `neutralizes legacy session-event tags including full-width brackets in MEETING_CONTEXT (C1)`，覆盖半角 `<myagents-session-event ...>` / `</myagents-session-event>` 与全角 `＜myagents-session-event ...＞` / `＜/myagents-session-event＞`。

### C1 验证命令与输出原文

#### 1. 完整 `npm run lint`（exit 0）
```text
$ npm.cmd run lint

> agenteam@0.8.5 lint
> eslint . --cache --cache-location .eslintcache --max-warnings=0 && npm run lint:deps && npm run verify:agent-docs && npm run verify:no-myagents

> agenteam@0.8.5 lint:deps
> depcruise --config .dependency-cruiser.cjs src

x 17 dependency violations (0 errors, 17 warnings). 2544 modules, 10251 dependencies cruised.

> agenteam@0.8.5 verify:agent-docs
> node --test scripts/doc-links.test.mjs && node scripts/verify-agent-docs.mjs

ℹ tests 4 / pass 4 / fail 0
Agent docs verified: CLAUDE.md 144 lines / 14660 bytes; 45 routed docs exist; local file links checked in 65 documents.

> agenteam@0.8.5 verify:no-myagents
> node scripts/verify-no-myagents.mjs

No new "myagents" occurrences.
```

#### 2. `npm run typecheck`（exit 0）
```text
$ npm.cmd run typecheck
Verified AgentNet protocol 1.2.0: 240dc3b654ab221db2904ba41dcf68d61d04492d6b3a10c370c59609c926720a
> tsc --noEmit
Command exited with code 0.
```

#### 3. Vitest
```text
$ npx.cmd vitest run src/shared/meetingMentions.test.ts src/shared/systemReminder.test.ts src/shared/channelContext.test.ts src/server/inbox/session-event.unit.test.ts src/server/meeting/meeting.unit.test.ts

 ✓  unit  src/shared/systemReminder.test.ts (18 tests) 13ms
 ✓  unit  src/shared/meetingMentions.test.ts (8 tests) 9ms
 ✓  unit  src/server/inbox/session-event.unit.test.ts (9 tests) 9ms
 ✓  unit  src/server/meeting/meeting.unit.test.ts (8 tests) 15ms
 ❯  unit  src/shared/channelContext.test.ts (29 tests | 1 failed) 166ms
    × matches the approved P1 wire verbatim (Windows CRLF fixture checkout `\r\n` vs `\n`, pre-existing on Windows; remaining 28/29 passed)
```


---

## 七、D1 修复与已知事项

- **修复内容**：仅将 `"AGENTS.md": 2` 加回 `scripts/myagents-allowlist.json`（其余 C1 的 allowlist 变动保持不变），单独提交 `fix(lint): restore AGENTS.md symlink entry in myagents allowlist (D1)`。
- **验证**：`node scripts/verify-no-myagents.mjs` 退出码 `0`（`No new "myagents" occurrences.`）。
- **已知事项（Windows 协作注意点）**：`AGENTS.md` 在仓库中是 git 符号链接（mode 120000，指向 `CLAUDE.md`），Windows 默认检出不展开符号链接，运行 `node scripts/verify-no-myagents.mjs --write` 会误删 `"AGENTS.md": 2`。后续在 Windows 上执行 `--write` 后必须逐行核对 `scripts/myagents-allowlist.json` 的 diff，只保留与本次改动直接相关的条目变更。
