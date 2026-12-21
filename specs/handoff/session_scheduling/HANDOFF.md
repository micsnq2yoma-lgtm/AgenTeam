# 会话模式调度升级交接（2026-12-21）

> 交接方：Claude。接收方：执行团队，负责审核方案并施工。
> 设计见同目录 [`PROPOSAL.md`](./PROPOSAL.md)。本文只说明怎么接手：开工前提、任务拆分、验收、红线，以及什么时候停下来问用户。
> 合并到 `main`、推送 tag、发布仍需用户明确授权。验收通过只表示可以申请合并。

## 1. 一句话现状

方案已写完，第 1 项决策已定：唤醒策略留在 Node，做成共享纯策略表，不新增 Rust 状态 owner。代码一行未动。S1 的前置条件 ISS-031 Wave 1（事项存储，#393）已合入 `main`。会议模式不在本交接范围内。

## 2. 先审核，再施工

1. 审核 PROPOSAL，核对其中的源码事实；`main` 变化后先更新事实表。对方案的异议直接在本 PR 中提出。
2. 与 ISS-031 的事项 owner 对齐 `waitingOn` 字段的形状和写入入口。这一项是 S1 的前提，因为事项的存储与权限模型归对方所有。
3. PROPOSAL §需要讨论拍板的问题：
   - 第 2 项（事项作为唯一工作单元）未定。定之前，S1 不改项目看板。
   - 第 3、4 项按推荐执行。

## 3. 必读

- 根目录 `CLAUDE.md`；`specs/ARCHITECTURE.md` 的核心抽象与「Task、Goal 与 Agent Channel」。
- `specs/tech_docs/session_architecture.md` §1、§5（Goal、Session Inbox 与事件）、§6.4（完成通知）、§6.5（App 级会话活动）。
- `specs/tech_docs/multi_agent_runtime.md` §6.2（realtime 与 turn-boundary queue）。
- `specs/tech_docs/task_center.md`、`specs/tech_docs/task_provider_routing.md`。
- `specs/tech_docs/im_integration_architecture.md` 的入站合并与群聊唤醒部分。
- `specs/tech_docs/network_interruption_resume.md`（WorkLedger 恢复）。
- `specs/tech_docs/pit_of_success.md` 的跨语言 parity 部分。
- 代码：
  - `src-tauri/src/matter/`、`src/shared/types/matter.ts`
  - `src-tauri/src/session_activity.rs`
  - `src/server/inbox/coalesce.ts`
  - `src-tauri/src/im/inbound_coalesce.rs`、`src-tauri/src/im/buffer.rs`
  - `src-tauri/src/session_goal/scheduler.rs`（`goal_work_pending`）
  - `src-tauri/src/notification.rs`

## 4. 任务拆分

每项独立分支、独立 PR，按表中顺序推进。

### S1 等待可见

| 任务 | 内容 | 关键验收 |
|---|---|---|
| SES-1 事项 `waitingOn` | 在事项上增加等待对象列表 `{kind: user \| agent \| external \| time, ref, since, reason}`。<br>• `user`：从待拍板的 decisions 推导。<br>• `agent`：从事项负责会话发出的 `send.request` 及在途 watch 推导。<br>• `time`：从 `notBefore` 推导。<br>• `external`：由 Agent 用 `agenteam matter` 新增的子命令声明。<br>回执、拍板、到期时自动解除。 | 推导出的等待项与真实在途请求一一对应，不能由模型凭空写入 `agent`/`user`。<br>解除幂等。<br>迟到或重复的回执不重复解除。 |
| SES-2 状态胶囊 | 在 Rust 中把会话活动与事项的 `waitingOn` 合成每个员工的单一状态：工作中 / 等你 / 等 N 个子任务 / 等外部 / 出错。经现有事件推给 Renderer，在侧栏员工名旁显示，点击直达对应会话或事项。 | 状态是投影，不持久化第二份。<br>新增 SSE 或 Tauri 事件要登记白名单。<br>DOM 测试覆盖 5 种状态与点击跳转。 |
| SES-3 “等你”收件箱 | 全局入口，汇总所有员工的待拍板、审批、提问（会话 WaitingForUser）和待验收交付。“等别的”单独一组，写明原因。支持稍后提醒。 | 每条都能直达来源。<br>处理后从收件箱消失，且原会话状态同步。<br>“稍后提醒”的时间存放位置须与事项 owner 商定，不另起 Store。 |
| SES-4 通知规则收敛 | 规则只有一条：后台成功不推送，只有失败、拍板、审批、提问才推送。改为共享规则，Task 通知、会话完成通知等现有出口都读这条规则。 | 每个现有通知出口都有用例。<br>用户可见的前台回合行为不变。 |

### S3 共享唤醒策略

| 任务 | 内容 | 关键验收 |
|---|---|---|
| SES-5 信号与策略表 | 在 `src/shared/` 放信号类别（human / reply / trigger / continue）与策略表数据，TypeScript 与 Rust 各实现一个只读求值函数，parity fixture 两端共用。 | 同一组用例两端结果逐条一致。<br>策略函数无 IO、无状态。 |
| SES-6 Node Inbox 接入 | `src/server/inbox/coalesce.ts` 的静默窗口、批量上限改为读策略表。 | 现有 `coalesce` 单测全部改写为策略表用例并通过。<br>`send.request`、Task 结果、`inboxMeta` 仍 1:1，不合并。 |
| SES-7 Rust 侧接入 | IM 入站合并读策略表；TaskScheduler 在触发前判断冷却与预算；被停靠或丢弃的信号记录原因并进入活动投影。 | 停靠状态仍在 IM buffer 与 TaskStore 的 pending activation 中，不新增存储。<br>丢弃有计数和日志。 |
| SES-8 Goal 去轮询 | 用 `waitingOn` 的解除事件替代 `goal_work_pending` 的 5 秒检查，产生 `continue` 信号。 | 不再有周期轮询。<br>保留 Goal 状态机、turn fence 与结束条件裁决。<br>进程重启后仍能续跑。 |

### S4 新信号源

邮件、日历、Webhook、记忆感知插件以 `trigger` 信号接入；Task 增加负责员工，作为员工级例程。依赖 S3，以及智能体记忆方案（`specs/handoff/agent_memory/`）的插件进度。开工前另写任务规格。

## 5. 红线

- 执行层不改：SessionEngine 单会话串行、安全插入点、Inbox 投递语义与回执、WorkLedger 恢复、Rust 签发的委派来源与跳数。
- 人的消息永远最高优先级，不合并、不延后、不丢弃。
- 不新增状态 owner：策略是纯函数；停靠状态留在各来源现有 owner；事项字段经 ISS-031 owner 的入口写入。
- 不引入轮询。“等别的”必须由事件解除。
- 跨语言规则必须有 parity 测试，不能两端各写一份手工规则。
- 遵守 UI 极简文案规范（`specs/DESIGN.md`）；中英文 i18n 齐全。

## 6. 何时停下来问用户

- 第 2 项决策需要落地（改项目看板）时。
- 方案与代码现状冲突，或 ISS-031 owner 不同意 `waitingOn` 的形状。
- 发现需要新的状态 owner、进程或通信模式。
- 某条验收无法满足，或在当前环境无法验证。这种情况如实写“未验证”，不写成通过。

## 7. 交付

按 `specs/handoff/README.md` 的开发流程：
- 交付报告写在 `delivery/SES-<n>.md`，自检结论写在 `acceptance/SES-<n>.md`。
- 实现合入后，把现行规范写进 `specs/tech_docs/session_architecture.md`（或新建调度文档并在 `CLAUDE.md` 路由表登记）。
- 更新 `specs/handoff/README.md` 中本目录的状态。
