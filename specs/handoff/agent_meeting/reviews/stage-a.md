# Claude 审查意见：阶段 A（分支 feat/agent-meeting @ 58db1c9f）

## 结论：架构方向批准；**新增的持久化与端点需要用户确认后**才能进入阶段 B

### 先纠正 Claude 的一处错误
HANDOFF 第 3 节第 1 点写的"回投的结果和 watch 通知不会触发来源会话的自动回复"**是错的**。Claude 核实了：`drain-handler.ts` 的 `buildTurnMeta` 只是让 reply / event 不再**反向回投**，`/api/inbox/drain` 仍会把所有消息交给 injector 进入 SessionEngine，所以 `send.result` **会让来源会话的 AI 跑一个回合**。你的发现正确，会议必须拦截，否则每条回复都会唤醒会议助理。

### 其他已核实
- `session send` 调用链与代码位置准确；`handleEmployeeSend`（`admin-handlers.ts:483`）已经能按员工实时解析 `activeSessionId` 再走 `handleAdminInbox`。
- `deliver.rs` 的 `ambiguous_handoff_outcome` 只对 network / channel handoff / external-cli 返回 `Unconfirmed`，本地 internal-session 返回 `DeliveryFailed`。

## 对裁决问题的回答
1. **总体架构**：同意"会议 = `sessionKind: 'meeting'` 的特殊会话"，以及 `meetingMeta`、`/api/meeting/ensure`、`/api/meeting/send` 和隐藏工作区的方向。**这些属于新的持久化字段和端点，Claude 会先拿去与用户确认**，确认后才进入阶段 B。
2. **Rust `deliver.rs` 的 `Unconfirmed` 语义**：**第一版不改**。这会改变所有本地 Inbox 投递的语义，属于第 7 节的边界。本地 `DeliveryFailed` 在会议里显示为"失败"，并带上跳转到目标会话的入口，方便用户核对；这一点作为已知限制写进报告。
3. **`@所有人`**：确认方案 A（把 `isLeaderEmployee` 移到 `src/shared/leaderEmployee.ts` 共享）。
4. **与 `fix/session-visibility-policy` 的节奏**：直接在 `feat/agent-meeting` 上推进，**先做不冲突的部分**（shared、server、会议面板）。侧栏入口和任何会话列表过滤**放到最后**，等那个分支合并后 rebase 再做。

## 阶段 B 必须满足的条件（用户确认后执行）

### A1. 会议历史只有一个写入者，顺序可靠
"只记录"的用户消息和 `agent-reply` 都直接写 V2 writer，而会议助理的回合也在写同一个 writer。要求：
- 核实 writer 的串行化方式：两类写入在助理正在流式输出时会怎样排列。不能插进助理正在输出的那条消息中间，也不能打乱 revision。
- 补测试：助理回合进行中到达 `agent-reply`、用户发"只记录"消息，历史顺序正确，SSE revision 连续。

### A2. drain 拦截只有一个判断点，并且覆盖所有入站类型
- 在 drain 的同一处按会话类型分流，不要在多个路由里分散判断。
- 会议会话收到的消息逐类定义：
  - 与某个 dispatch 匹配的 `send.result`：记录为该智能体的回复。
  - 不匹配的 `send.result`、watch 事件：只记录或丢弃，二选一，写清楚理由。
  - **其他会话发来的 `send.request`（有 Agent 对会议会话 ID 执行 `session send`）**：明确返回 `accepted: false` 拒绝，**不能唤醒会议助理**。
- 测试覆盖每一类。

### A3. 复用员工解析，不重写
员工目标的解析（按 `employeeId` 找 `activeSessionId`、员工不存在的报错）复用 `handleEmployeeSend` 和 `employee-store` 的现有逻辑，必要时抽出共享函数，不要在编排器里再写一套。

### A4. 会议助理回合
- 通过 SessionEngine facade 进入。选 `enqueueInboxMessage` 还是桌面消息入口，要说明理由；**不能注册 replyBack**，也不能被 Inbox 的回投逻辑当作需要回复的请求。
- **`meetingAssistantCursorMessageId` 在助理回合成功结束后才推进**，不是"接纳后"。回合失败或被中止时不推进，下次 @ 时仍能拿到这些记录。
- `MEETING_CONTEXT` 按 `system_reminder_protocol.md` 的清单登记；所有正文都要 neutralize。

### A5. 会议会话不出现在普通列表里，优先靠"不属于任何团队"实现
会议工作区不在 `config.json.projects` 里，侧栏、总览、历史搜索这类按团队归组的列表本来就不会显示它。先逐个核实（侧栏、总览、历史搜索、@ 选择器、IM 频道绑定、任务表单）；只有确实会漏出来的地方才加 `sessionKind` 过滤，并且尽量少改 `sessionVisibility.ts`（避免和另一个分支冲突）。

### A6. 其他
- `@所有人` / 多目标的有界并发（4）、单条上限（20）、≥ 5 个目标时的确认框都可以，确认框文字要极简。
- 防重复的三层设计可以。补测试：同一 `clientRequestId` 重放、`@所有人` 与单独 @ 同一负责人重叠时只投递一次。
- `sessionKind` 与 `meetingMeta` 在 Node、Rust（V2 reader / 会话元数据读取 / 搜索索引）两侧的解析要一致，补 parity 测试。

## 下一步
**先停下，不要开始阶段 B。** Claude 会把需要确认的架构要点拿给用户确认，确认结果会写进 HANDOFF 第一节。
