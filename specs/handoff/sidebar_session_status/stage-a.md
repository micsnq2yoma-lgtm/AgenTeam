## 阶段 A 回报

- **本地 HEAD / 分支**：`e4d667fba`（基于 `origin/claude/compassionate-planck-48pty4` 新建） / `feat/sidebar-session-status`
- **做了什么**：
  1. 拉取 `origin/claude/compassionate-planck-48pty4` 并新建工作分支 `feat/sidebar-session-status`。
  2. 阅读 `CLAUDE.md`、`specs/handoff/sidebar_session_status/HANDOFF.md`、`specs/tech_docs/session_architecture.md` §6.4–§6.5、`src-tauri/src/session_activity.rs`、`src-tauri/src/sidecar/manager.rs`、`src-tauri/src/sidecar/session_lifecycle.rs`、`src-tauri/src/lib.rs`、`src-tauri/src/task.rs`、`src/server/session-engine/activity-reporter.ts`、`src/server/session-core/session-activity-policy.ts`、`src/server/builtin-session/turn-lifecycle.ts`、`src/server/runtimes/external-session.ts`、`src/renderer/hooks/useSessionActivity.ts`、`src/renderer/components/TabActivityIndicator.tsx`、`src/renderer/components/UnreadNotificationIndicator.tsx`、`src/renderer/components/global-sidebar/GlobalSidebar.tsx`、`src/renderer/features/team-ai/PeerDetail.tsx`、`src/renderer/App.tsx` 及主题 token 定义。
  3. 全仓搜索核实了会话活动（`SessionActivityRegistry` / `useSessionActivity` / `cmd_session_activity_snapshot` / `cmd_acknowledge_session_error` / `session:activity-changed`）及 `TabActivityIndicator` / `UnreadNotificationIndicator` 的所有读取与写入方。
  4. 按第 4 节约束撰写完整方案并逐条回答第 4.4 节的全部 9 个问题。阶段 A 未编写任何功能代码。

- **结论 / 方案**：

### 一、第 3 节代码事实核实结果

| 节 | 核实结果 | 说明 / 额外发现 |
|---|---|---|
| 3.1 会话行与项目行 | **属实** | `GlobalSidebar.tsx` 的 `SessionRow`（第 2206–2355 行）整行包在打开会话的 `<button>` 内；`WorkspaceRow`（第 2023–2175 行）第 2119 行使用 `TabActivityIndicator isGenerating={isGenerating}`。 |
| 3.2 收藏 | **属实** | `handleToggleFavorite` → `taskCenterData.actions.setSessionFavorite(id, !favorite)`，右键菜单复用 `launcher.json` 的 `favorite` / `unfavorite`。可直接复用，无需改存储。 |
| 3.3 会话活动 | **基本属实，补充 1 处 Rust 侧写入保护点** | 除文档列出的 `session_activity.rs`、`GlobalSidebar.tsx:546, 1739`、`App.tsx:3129` 外，**`src-tauri/src/sidecar/manager.rs:427-428`** 在会话换绑暂存槽中也特判了 `ActivityReport::Error` 不被 `Idle` 覆盖（`next.report != Some(ActivityReport::Error) \|\| report != ActivityReport::Idle`），加入 `Complete` 投影后此处必须同步保护 `ActivityReport::Complete`。Rust 侧没有其他业务模块读取 `session_activity.snapshot()`（`im/router.rs:819` 的 `touch_session_activity` 仅为 IM 心跳时间戳，无关）。 |
| 3.4 颜色与组件 | **属实** | `TabActivityIndicator` 共有 3 处使用方：`WorkspaceRow`、`SessionRow`、`features/team-ai/PeerDetail.tsx:447`（三处目前均只传 `isGenerating`，无一处传 `hasUnread`）。主题 token `--warning` / `--success` / `--error` / `--accent-warm` 在全部内置主题（浅色与深色）中均有定义。 |

---

### 二、逐条回答第 4.4 节问题（1–9）

#### 1. `TabActivityIndicator`（共享组件）将“生成中”改为橙色：全局改还是只改侧栏？
- **建议：全局修改 `TabActivityIndicator` 的 `isGenerating` 颜色为 `var(--warning)`（橙色脉冲）**。
- **全部使用方影响清单**（全仓仅 3 处）：
  1. `GlobalSidebar.tsx:2119`（侧栏项目行 `WorkspaceRow`）：项目下有会话运行中时显示橙色闪烁，与会话行一致。
  2. `GlobalSidebar.tsx:2273`（侧栏会话行 `SessionRow`）：会话生成中时显示橙色闪烁，符合需求。
  3. `src/renderer/features/team-ai/PeerDetail.tsx:447`（Team AI 成员会话列表）：该文件第 434 行注释明确写明 `Same row anatomy as the sidebar history`，同步变为橙色闪烁可保持全产品“运行中 = 橙色闪烁、完成 = 绿色、失败 = 红色”的统一视觉语言，无负面影响。

#### 2. 颜色冲突：`UnreadNotificationIndicator` 与 `TabActivityIndicator.hasUnread` 怎么处理？
- **颜色 token 方案**（全部使用主题 token，浅/深色均清晰可辨）：
  - `running`（生成中）：`var(--warning)` 橙色 + `tab-dot-pulse` 动画（保留 `motion-reduce:animate-none`）。
  - `waiting_for_user`（等待回复）：沿用 `WaitingActivityDot` 放入最左侧图标列圆点槽位（`var(--accent-warm)` 脉冲点），同时**保留**时间栏现有的“待回复”胶囊文字（`waitingLabel`），与 `running` 语义区分清晰。
  - `completed`（已完成）：`var(--success)` 绿色实心点（`h-1.5 w-1.5 rounded-full bg-[var(--success)]`）。
  - `error`（失败）：`var(--error)` 红色实心点（`h-1.5 w-1.5 rounded-full bg-[var(--error)]`）。
- **与 `UnreadNotificationIndicator` 的重叠处理**：
  - `GlobalSidebar.tsx:2292` 当前已经是 `{!activity && <UnreadNotificationIndicator count={unreadNotificationCount} label={statusLabel} />}`。
  - 一旦 `completed` 成为 `SessionActivity` 的正式值，有红/绿/橙结果或运行圆点时 `activity` 非空，`UnreadNotificationIndicator` **自动隐藏**，不会同时出现两个圆点；只有当用户未走结果圆点（例如极少数仅剩系统通知未读计数时）才回退显示未读计数，完全无视觉冲突。
  - `TabActivityIndicator` 的 `hasUnread` prop 全仓目前无调用方传入，保留向后兼容即可。

#### 3. `error` 时间栏的 `AlertIcon` 是去掉还是保留？
- **建议：去掉时间栏的 `AlertIcon`**（`GlobalSidebar.tsx:2311`），时间栏统一显示 `formatTime(session.lastActiveAt, ...)`（仅 `waiting_for_user` 保留“待回复”胶囊）。
- **理由**：失败状态已由最左侧图标列的红色实心圆点醒目表达；去掉右侧重复的 `AlertIcon` 可避免同一行出现两个红色失败提示，同时让用户仍能看到失败会话的时间，且与“绿色完成圆点 + 正常时间”保持视觉对称。

#### 4. 项目行 `WorkspaceRow` 的“有会话在运行”圆点：是否改橙色？是否汇总完成 / 失败？
- **改橙色**：**是**，随 `TabActivityIndicator` 统一变为橙色闪烁。
- **是否汇总完成 / 失败**：**否，只表示运行中（`running`）与等待回复计数（`waitingCount`），不汇总 `completed` / `error`**。
- **理由**：单个项目下可能有很多历史会话，如果把结果点汇总到项目行，项目行会长期挂着红/绿点且用户无从判断对应哪条会话、与项目自身的运行中信号也会混淆；结果点应精准停留在具体会话行上。

#### 5. 全仓所有 `session activity` 读取与写入方清查及加入 `completed` 后的修改方案

| 层 | 文件与位置 | 当前行为 | 加入 `completed` 后的影响 | 修改方案 |
|---|---|---|---|---|
| **Rust** | `src-tauri/src/session_activity.rs:20-35` | `SessionActivity` 只有 `Running \| WaitingForUser \| Error`；`Complete` 投影为 `None` | 需新增 `Completed` 变体，将 `ActivityReport::Complete` 投影为 `Some(SessionActivity::Completed)` | 新增 `SessionActivity::Completed`；抽辅助方法 `is_result(self) -> bool`（`Completed \| Error`） |
| **Rust** | `src-tauri/src/session_activity.rs:71-130` | `record` / `retire` / `rekey` / `acknowledge` 均特判 `SessionActivity::Error` | `Completed` 须与 `Error` 共享完全相同的保留/清理规则 | 统一用 `is_result()`：`Idle` 不覆盖结果态；`retire` 不清结果态；`rekey` 仅当 `from.starts_with("pending-")` 时迁移结果态；`acknowledge` 清除所有结果态（`Completed` 和 `Error`）并落盘 |
| **Rust** | `src-tauri/src/session_activity.rs:150` & `lib.rs:591` | 命令名为 `cmd_acknowledge_session_error` | 语义已扩展为同时确认 `completed` 和 `error` | 改名为 `cmd_acknowledge_session_result`（同步更新 `lib.rs`、`App.tsx` 及所有测试，不留两个命令） |
| **Rust** | `src-tauri/src/sidecar/manager.rs:427-428` | 会话换绑暂存槽仅防止 `Idle` 覆盖 `ActivityReport::Error` | 若换绑期间上报 `Complete` 后紧跟 `Idle`，`Complete` 会被冲掉 | 改为 `!matches!(next.report, Some(ActivityReport::Error \| ActivityReport::Complete)) \|\| report != ActivityReport::Idle` |
| **Rust** | `src-tauri/src/sidecar/manager.rs:965, 1391, 2093-2098` & `management_api.rs:107-124` | 仅透传 `report` / `retire` / `rekey` | 无误判，自动继承 `SessionActivityRegistry` 规则 | 无需改逻辑（仅补充单测覆盖 `Complete`） |
| **Rust** | `src-tauri/src/sidecar/session_lifecycle.rs:2349-2355` | `cmd_delete_session_if_unowned` 删除会话后释放 Tab owner，未清理 `session_activity` | 已删除会话的持久化结果条目会残留 | 删除成功或 `not-found` 终态时，在 `manager` 锁内调用 `manager.session_activity.remove(&sessionId)` |
| **Renderer** | `src/renderer/hooks/useSessionActivity.ts:6` | `SessionActivity = 'running' \| 'waiting_for_user' \| 'error'` | 缺少 `'completed'` | 扩展联合类型为 `'running' \| 'waiting_for_user' \| 'completed' \| 'error'` |
| **Renderer** | `src/renderer/components/global-sidebar/GlobalSidebar.tsx:546` | `needsActivityWorkspaceMetadata`：`status !== 'error' && !known.has(id)` | **会被误判！**会把 `completed` 当作活跃会话强制拉取所有折叠项目的历史列表 | 改为 `(status === 'running' \|\| status === 'waiting_for_user') && !known.has(id)` |
| **Renderer** | `src/renderer/components/global-sidebar/GlobalSidebar.tsx:1739-1743` | `activityByWorkspace`：跳过 `error`，其余非 `waiting_for_user` 全部设 `current.running = true` | **会被误判！**会把 `completed` 算作项目行“正在运行”闪烁圆点 | 改为仅聚合 `running` 和 `waiting_for_user`，跳过 `error` 和 `completed` |
| **Renderer** | `src/renderer/components/global-sidebar/GlobalSidebar.tsx:2228-2320` | `SessionRow` 渲染圆点、时间栏和 `statusLabel` | 需支持 `completed` 绿点、`error` 红点、固定左侧槽位、去时间栏 `AlertIcon` | 见第 4.3 节与问题 7 排布设计 |
| **Renderer** | `src/renderer/App.tsx:3122-3133` | 仅在 `activeChatSessionId` 变化时调 `cmd_acknowledge_session_error` | 用户停留在当前会话时，新到的 `completed` / `error` 不会自动清除 | 改调 `cmd_acknowledge_session_result`；并在 `App.tsx` 中读取 `useSessionActivity()`（或监听当前 `activeChatSessionId` 对应的 activity），只要 `activeChatSessionId` 为非 pending 且当前 activity 是 `'completed'` 或 `'error'`（以及切换进入该会话时），立即调用 `cmd_acknowledge_session_result` |

> 已确认全仓无关同名符号：`src-tauri/src/im/router.rs:819` (`touch_session_activity`) 与 `src/renderer/features/team-ai/model.ts` (`SessionActivity`) 均与本模块无关，不受影响。

#### 6. Node 侧 `Complete` 上报是否只在真正成功的 terminal 发出？
- **已核实：是，完全准确，无需修改 Node 侧代码**。
  - `src/server/session-engine/activity-reporter.ts:39-48` 仅读取 `engine.getSessionCompletionTerminal()` 的 `terminal.status`（`'complete' | 'stopped' | 'error'`）。
  - **Builtin**（`src/server/builtin-session/turn-lifecycle.ts:406, 438, 840-842`）：异常路径显式记 `'error'`，停止路径显式记 `'stopped'`，正常结束路径为 `isAbortResult ? 'stopped' : terminalError ? 'error' : 'complete'`，不会把失败报成 `'complete'`。
  - **External / Integrated DSH**（`src/server/runtimes/external-session.ts:2978, 3054, 9950-9953`）：错误路径显式记 `'error'`，停止路径显式记 `'stopped'`，正常结束路径为 `turnSucceededAtTerminal && !persistFailed ? 'complete' : 'error'`，即使运行结束但持久化失败也会报 `'error'`。
  - **用户主动停止 (`Stopped`)**：保持投影为 `None`，不显示结果圆点。

#### 7. 收藏按钮与左侧状态圆点的布局与排布
- **核心结构调整**：
  1. `SessionRow` 外层为 `role="treeitem"` 的 flex 行容器（`h-8`），左侧为“打开会话”主 `<button>`（`flex-1 min-w-0`），右侧操作区（收藏星标 `<button>` + “…” `<button>`）**独立于主 `<button>` 之外**，彻底避免非法嵌套 `<button>` 与误触打开会话。
  2. **左侧状态圆点槽位**：项目行 `WorkspaceRow` 的图标位于 `pl-4`（16px）后的 `w-4`（16px）槽位；会话分支容器目前是 `ml-6 border-l pl-1.5`（缩进在项目行之下），为了让会话行圆点与项目行图标左边缘严格对齐，将 `SessionRow` 左侧固定预留一个 `w-4 shrink-0 flex items-center justify-center` 的状态圆点槽位（无论是否有圆点都占固定宽度，标题永不左右跳动），并通过调整 `SessionRow` / 分支容器左内边距使圆点与上方项目图标左边缘对齐。
  3. **收藏星标与时间 / “…”按钮排布**：
     - **未收藏、非 hover**：右侧显示时间（或“待回复”），星标与“…”均隐藏（`opacity-0 pointer-events-none`）。
     - **未收藏、hover / focus-within / 菜单打开**：时间淡出（`opacity-0`），右侧操作浮层显现 `[☆ 收藏] [⋯ 更多]` 两个独立按钮（`w-16` / `flex items-center gap-0.5`）。
     - **已收藏、非 hover**：实心星标 `[★]` 常驻显示（位于右侧时间之前，或常驻于星标槽位且不随时间隐藏，点击可直接取消收藏）；hover 时时间淡出、显现 `[★] [⋯]`，星标位置不动无抖动。
     - 无障碍：星标按钮带 `aria-pressed={Boolean(session.favorite)}`、`aria-label={session.favorite ? tLauncher('rightRail.unfavorite') : tLauncher('rightRail.favorite')}`、`title` 同文案，支持键盘 Tab 聚焦与 Enter/Space 触发；右键菜单中保留原有的“收藏 / 取消收藏”项。

```text
项目行：   [ ▾ / 图标 ] 项目名称
           │
默认态：   [  ●  ] 会话标题（可截断）               12:30
           ↑固定槽位（橙闪/绿/红/空，标题不跳动）

已收藏态： [  ●  ] 会话标题（可截断）          [★]  12:30
                                               ↑可点击取消收藏，常驻

hover 态： [  ●  ] 会话标题（可截断）          [☆/★] [⋯]
                                               ↑独立按钮，不触发打开会话
```

#### 8. 持久化设计（路径、原子写入、启动加载、删除清理、上限淘汰）
- **文件位置与命名**：App 数据目录 `crate::app_dirs::myagents_data_dir()` 下的 `session_activity_results.json`（与 `sessions.json`、`config.json` 同级，由 `SessionActivityRegistry` 独占维护，不写 `sessions.json`）。
- **数据结构**：
  ```json
  {
    "version": 1,
    "entries": {
      "<session_id>": { "activity": "completed", "updated_at_ms": 1796020000000 }
    }
  }
  ```
  仅持久化结果类条目（`completed` / `error`），`running` / `waiting_for_user` 永不落盘。
- **原子写入 helper**：直接复用 `crate::task::write_atomic_text(path, content)`（`src-tauri/src/task.rs:4939`，`tmp` 写入 → `flush` → `sync_all` → `rename` → 失败清理 `tmp`）。写盘失败记 `ulog_warn!`，绝不影响内存状态与事件推送。
- **启动加载时机**：在 `SessionActivityRegistry::with_storage_path(path)`（或在 `src-tauri/src/lib.rs:1519-1525` `app.manage(activity_registry)` 之前调用 `activity_registry.load_from_disk(&data_dir.join("session_activity_results.json"))`）完成同步加载，确保严格早于任何前端 `cmd_session_activity_snapshot` 请求。加载进来的结果条目 `generation = 0`，因此重启后任何新 Sidecar generation（`>= 1`）的 `Running` / `WaitingForUser` 都能覆盖它；文件不存在或损坏/版本不符时记 `ulog_warn!` 并按空状态启动。
- **同步写盘时机**：结果条目集合发生变化时写盘，包括：
  1. `record` 写入新的 `Completed` / `Error`，或新一轮 `Running` / `WaitingForUser` / `Stopped` 覆盖掉原本的结果条目；
  2. `rekey` 把 `pending-*` 上的结果条目迁移到正式 session ID；
  3. `acknowledge` 清除结果条目；
  4. `remove`（删除会话时）清除结果条目。
- **删除会话清理挂钩**：在 `src-tauri/src/sidecar/session_lifecycle.rs:2349-2355`（`cmd_delete_session_if_unowned` 确认删除成功或 `not-found` 终态后）调用 `manager.session_activity.remove(&sessionId)`。
- **上限与淘汰**：结果条目上限 **200 条**；超过上限时按 `updated_at_ms` 升序淘汰最旧条目，防止文件无限增长。

#### 9. 改动文件清单与阶段 B 测试计划
- **Rust 改动（4 个文件）**：
  1. `src-tauri/src/session_activity.rs`：新增 `Completed`、结果态持久化（加载/保存/上限淘汰/`remove`）、命令改名 `cmd_acknowledge_session_result`、补充全套单元测试（使用临时目录）。
  2. `src-tauri/src/sidecar/manager.rs`：第 427 行换绑暂存保护同步覆盖 `ActivityReport::Complete`；补充单测。
  3. `src-tauri/src/sidecar/session_lifecycle.rs`：`cmd_delete_session_if_unowned` 终态调用 `manager.session_activity.remove(&sessionId)`。
  4. `src-tauri/src/lib.rs`：注册 `cmd_acknowledge_session_result` 替换旧命令，并在 `app.manage(activity_registry)` 前初始化持久化路径并加载。
- **Renderer & i18n & 文档改动（7 个文件）**：
  5. `src/renderer/hooks/useSessionActivity.ts`：`SessionActivity` 类型加入 `'completed'`。
  6. `src/renderer/components/TabActivityIndicator.tsx`：`isGenerating` 颜色改为 `var(--warning)`。
  7. `src/renderer/components/global-sidebar/GlobalSidebar.tsx`：修复第 546 / 1739 行汇总过滤；改造 `SessionRow` 左侧固定圆点槽位（橙闪 / 绿 / 红 / 待回复）、去时间栏 `AlertIcon`、新增独立可点击收藏星标按钮。
  8. `src/renderer/App.tsx`：切换至 `cmd_acknowledge_session_result`，并在停留在当前会话且 activity 变为 `completed` / `error` 时即时 acknowledge。
  9. `src/renderer/i18n/locales/zh-CN/app.json` & `src/renderer/i18n/locales/en-US/app.json`：补齐 `globalSidebar.activity.completed`（“已完成” / “Completed”）。
  10. `specs/tech_docs/session_architecture.md`：更新 §6.5 描述（重启清空运行类状态，结果类状态 `completed` / `error` 持久化至 `session_activity_results.json`，由 `SessionActivityRegistry` 拥有）。
- **测试文件（阶段 B 新增/扩展）**：
  - `src-tauri/src/session_activity.rs`（`#[cfg(test)]`）：覆盖 `Complete`、`Idle`、`retire`、`Running` 覆盖、`acknowledge`、`Stopped`、重启重新加载、不加载 `running`/`waiting`、`generation=0` 被新 `Running` 覆盖、删除清理、损坏文件降级、超过 200 条淘汰。
  - `src/renderer/components/global-sidebar/GlobalSidebar.test.tsx`：覆盖 5 种圆点状态（`data-*`、颜色 token class、无障碍文本）、固定圆点槽位、收藏星标点击（未收藏→收藏、已收藏常驻、不触发打开会话、键盘可操作）、`completed` 不计入项目行运行汇总（含修复前必败用例）。
  - `src/renderer/hooks/useSessionActivity.unit.test.ts` & `src/renderer/App.composerDraft.test.tsx` / App 级 acknowledge 测试：覆盖打开会话 acknowledge 及停留在当前会话时收到 `completed` / `error` 自动 acknowledge。

- **改动文件列表（阶段 B 起）**：阶段 A 无功能代码改动，仅新增 `specs/handoff/sidebar_session_status/stage-a.md`。
- **diff 或已推送的分支名**：`origin/feat/sidebar-session-status`
- **测试 / lint / typecheck / cargo 命令与结果**：未测（阶段 A 未改代码）。
- **手动验收结果（阶段 C）**：未测（待阶段 B 审查通过后在真实 Tauri 桌面端实测 S1–S11）。
- **偏离方案之处或不确定点**：
  - 无架构偏离，改动全部在第 7 节允许范围内。
  - 额外发现 `src-tauri/src/sidecar/manager.rs:427` 换绑暂存保护需同步纳入 `ActivityReport::Complete`，已列入方案。
- **需要 Claude 裁决的问题**：
  1. 是否确认 `TabActivityIndicator` 的 `isGenerating` 全局改为 `var(--warning)` 橙色（同步影响侧栏项目行、会话行及 `PeerDetail.tsx`）？
  2. 是否确认去掉 `SessionRow` 时间栏的 `AlertIcon`，统一由左侧图标列红点展示失败、右侧正常显示时间？
  3. 是否确认 `session_activity_results.json`（上限 200 条，复用 `crate::task::write_atomic_text`）的落盘路径、schema 与淘汰策略？
  4. 确认上述方案后即可进入阶段 B（实现 + Rust/Renderer 自动化验证）。
