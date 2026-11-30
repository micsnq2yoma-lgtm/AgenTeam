# 交接：侧栏会话行的"收藏"按钮与结果状态圆点

> **Gemini 每次开工前：先 `git pull` 你的工作分支，再读本文件第一节"当前状态与下一步"，照着做。** Claude 每次审查后都会更新这一节，并在 `reviews/` 下写审查意见。用户给你的指令可能只有一句"继续"。

## 当前状态与下一步

| 项目 | 内容 |
|---|---|
| 当前阶段 | **阶段 C：修复圆点对齐（C1）+ 桌面端验收**（阶段 B 逻辑已批准） |
| 最新审查意见 | [`reviews/stage-b.md`](./reviews/stage-b.md)（**必读**，C1 必须先修）；历史意见见 [`reviews/stage-a.md`](./reviews/stage-a.md) |
| 你要做的 | 1. 修复 C1：会话圆点与项目图标对齐，放在分支竖线左侧，单独提交并重跑测试。<br>2. 在真实 Tauri 桌面端实测 S1–S11，按审查意见截图并列出 MD5，同时观察 IM 会话的绿点情况。<br>3. 报告写入 `specs/handoff/sidebar_session_status/stage-c.md`。 |
| 停止点 | 推送后停下；不要合并、不要开 PR |
| 用户已定 | 见第 1 节的两项需求；结果圆点重启后仍保留，直到点开；生成中全局改为橙色；失败只用图标列红点表达 |

阶段报告放在本目录（`stage-<x>.md`），Claude 的审查意见放在 `reviews/stage-<x>.md`。本目录只用于协作，不进入 main（Claude 收尾时只挑功能提交）。

---

## 0. 协作分工
| 角色 | 负责 | 不负责 |
|---|---|---|
| Claude（规划 / 检查） | 定方案和验收标准、审查报告和 diff、裁决取舍、最终合并 | Claude 的环境只有 Node 22（项目要求 ≥ 24.14），**跑不了测试**；也不能在用户本机运行 App |
| Gemini（执行 / 本地验收） | 核实、写代码和测试、跑 TS 与 Rust 验证、桌面端验收、按模板回报 | 不自行扩大范围；遇到第 7 节的情况先停下回报 |

流程：**A 核实 + 方案 → B 实现 + 自动化验证 → C 桌面端验收**。每个阶段推送报告后停下，等 Claude 审查。

## 1. 用户需求（以截图标注为准）
1. **收藏按钮**：侧栏会话行上增加一个"收藏"星标，用户点亮星标即收藏该会话，再点一次取消收藏。
2. **状态圆点**：
   - 圆点**移到图标列**，即会话行最左侧、与项目图标左对齐（现在它在标题前面）。
   - **生成中**：圆点为**橙色并闪烁**（现在是绿色闪烁）。
   - **结果输出后**：**红点 = 失败**，**绿点 = 完成**。
   - **用户点开这个会话后，圆点消失**。
   - **重启 App 后，没点开过的红 / 绿圆点仍然保留**（用户补充决定）。生成中的橙色圆点不需要跨重启保留，因为重启后不会再有运行中的回合。

## 2. 基线与必读
- 基线：main `3ff5943`
- 必读：`CLAUDE.md`；`specs/ARCHITECTURE.md`（项目定位、全景图，以及会话活动相关章节）；`specs/tech_docs/session_architecture.md` **§6.4 完成通知、§6.5 App 级会话活动**；`specs/DESIGN.md` 中侧栏、颜色 token、动效的相关章节（以及 `specs/tech_docs/theme_system.md` 中颜色 token 的定义）；`specs/tech_docs/react_stability_rules.md`；`specs/tech_docs/pit_of_success.md` 中跨语言边界的章节。

## 3. Claude 已确认的代码事实（只读代码得出，需要你核实）

### 3.1 会话行
- `src/renderer/components/global-sidebar/GlobalSidebar.tsx` 的 `SessionRow`（约 2206 行）：整行内容放在一个"打开会话"的 `<button>` 里；里面依次是 `WaitingActivityDot`（等待回复）、`TabActivityIndicator isGenerating`（运行中）、标题、已收藏时显示的实心星标（`StarIcon`，只用来展示，不能点）、置顶图标、标签、`UnreadNotificationIndicator`（未读通知），最后是时间（`error` 时显示 `AlertIcon`，等待回复时显示"待回复"）。hover 时右侧浮出一个 `w-9` 的层，里面只有"…"按钮。
- 行容器上有 `data-session-activity`，取值是 activity，没有 activity 时按未读算 `unread` / `idle`。
- 项目行 `WorkspaceRow`（约 2023 行）也有 `TabActivityIndicator isGenerating={isGenerating}`（约 2119 行），表示项目下有会话正在运行。

### 3.2 收藏（已有，只是缺少直接的按钮）
- 数据字段是 `session.favorite`；切换收藏走 `GlobalSidebar` 的 `handleToggleFavorite`（约 976 行）→ `taskCenterData.actions.setSessionFavorite(id, !favorite)`，失败时弹 toast（`rightRail.favoriteFailedRetry`）。会话右键菜单 `SessionContextMenu` 里已经有收藏 / 取消收藏（i18n：`launcher.json` 的 `favorite` / `unfavorite`）。
- 侧栏已经有"只看收藏"视图（`sessionView === 'favorites'`）。
- → 需求 1 **只是新增一个入口**，必须复用 `handleToggleFavorite`，不能新增收藏的存储或写入路径。

### 3.3 会话活动（状态圆点的数据来源）
- **Owner 是 Rust 的 `SessionActivityRegistry`**（`src-tauri/src/session_activity.rs`），只存在内存里，App 重启后清空。
  - Node 侧经 `POST /api/session/activity` 上报 `ActivityReport`：`Running | WaitingForUser | Complete | Stopped | Error | Idle`（Node 侧见 `src/server/session-core/session-activity-policy.ts`、`src/server/session-engine/activity-reporter.ts`）。
  - 对外投影的 `SessionActivity` 只有 `Running | WaitingForUser | Error`；**`Complete` / `Stopped` / `Idle` 的投影都是"没有状态"**。
  - `Error` 有特殊的保留规则：`Idle` 上报不能覆盖它，`retire`（Sidecar 退役）不清除它，`rekey` 只在 pending→正式 ID 时迁移它，`acknowledge` 才清除它。
- Renderer 的投影：`src/renderer/hooks/useSessionActivity.ts`（类型 `'running' | 'waiting_for_user' | 'error'`）先监听 `session:activity-changed`，再读 `cmd_session_activity_snapshot`。
- **"点开会话后消失"已经有现成机制，但只针对 error**：`App.tsx` 约 3121–3132 行，`activeChatSessionId` 变化时调用 `cmd_acknowledge_session_error`。注意它只在"切到这个会话"时触发：**如果用户正在看这个会话时它出错了，error 会一直挂着**。
- `session_architecture.md` §6.5 原文："完成或主动停止会清除运行类状态。Error 保留在内存中，直到打开该会话或开始新一轮。App 重启清空所有活动。完成未读继续由 `notification.rs` 的计数裁决。"
- **其他读取 activity 的地方**（加新状态时必须逐一检查）：`GlobalSidebar.tsx` 约 546 行（`status !== 'error'` 被当作"有活动、需要刷新列表"）、约 1737–1747 行（按项目汇总运行中 / 等待数，只排除了 `error`）。另外请全仓搜索 `useSessionActivity`、`cmd_session_activity_snapshot`、`session:activity-changed`、`SessionActivityRegistry` 的所有使用方，包括 Rust 侧。
- `src/renderer/features/team-ai/model.ts` 里有一个**同名但无关**的 `SessionActivity` 类型，不要混淆。

### 3.4 颜色与组件
- `src/renderer/components/TabActivityIndicator.tsx` 是**共享组件**，注释说它是"live Tab 及其所有 Session 投影共用的注意力信号"。生成中是 `var(--success)` 绿色加 `tab-dot-pulse` 动画，未读是 `var(--accent-warm)` 实心点。使用方至少有侧栏项目行、侧栏会话行、`features/team-ai/PeerDetail.tsx`。
- `UnreadNotificationIndicator` 的未读点也是 `var(--accent-warm)`。它的数据 `sessionNotificationBadgeCounts`（`App.tsx` 约 679 行）来自系统通知 badge，只在用户开启系统通知和 badge 时才有。

## 4. 方案方向

### 4.1 收藏按钮
- 在会话行加一个**可点击的星标按钮**：未收藏时 hover 才出现空心星，已收藏时常驻实心星（取代现在只做展示的那个星标）。点击调用现有的 `onToggleFavorite`。
- 星标按钮**不能嵌套在"打开会话"的 `<button>` 里**（嵌套按钮是非法 HTML，也会误触打开会话），要放在行内的独立区域，例如和"…"一起放在右侧操作区。
- 无障碍：`aria-pressed`，`aria-label` 复用 `favorite` / `unfavorite` 文案；能用键盘聚焦和触发。
- 右键菜单里的收藏项保留。

### 4.2 状态圆点：数据（跨 Rust / Node / Renderer）
- **"完成未查看"必须由现有 owner `SessionActivityRegistry` 持有**：新增一个状态（例如 `Completed`），`ActivityReport::Complete` 投影为它，保留规则和 `Error` 一致（`Idle` 不能覆盖、`retire` 不清除、新一轮 `Running` 覆盖、`acknowledge` 清除）。**不要**在 Renderer 里根据"running → 没状态"的变化去推断完成，那样会产生第二个 owner，Sidecar 退役、迁移这些场景也会判断错。
- `Stopped`（用户主动停止）：**不显示圆点**，维持"没有状态"。如果你认为应该显示，在方案里提出来。
- **持久化（用户要求重启后保留）**：推荐由 `SessionActivityRegistry` 自己负责：只把"结果类"条目（`Completed`、`Error`）落盘到 App 数据目录下的一个小 JSON 文件；`Running` / `WaitingForUser` 不落盘。启动时加载这些结果条目，作为 registry 的初始状态（重启后旧的 generation 已经没有意义，加载进来的条目要能被任何 generation 的新 `Running` 覆盖）。`acknowledge`、新一轮 `Running`、会话删除时都要同步删除对应条目并写盘。
  - 理由：这个"未查看结果"属于 App 级的提示状态，owner 本来就是这个 registry；放进会话元数据（sessions.json）需要在没有 Sidecar 时跨进程写元数据，路径更长，竞态也更多。如果你核实后认为放在会话元数据里更合适，在方案里给出理由，由 Claude 裁决。
  - 写盘必须用仓库已有的原子写入 helper（见 `pit_of_success.md` 的原子写入 / 文件锁章节，Rust 侧已有 `crate::task::write_atomic_text` 等实现，选择符合规范的那个），不要自己写 `fs::write`。写盘失败要记日志，但不能影响内存里的状态和事件推送。
  - 文件损坏或格式不对时：记日志，按空状态启动，不能导致 App 启动失败。
  - **不能无限增长**：会话删除时要清理对应条目（在 Rust 删除会话的生命周期里挂钩，先查清楚删除路径在哪，例如 `sidecar/session_lifecycle.rs` 或删除协调代码），另外加一个合理的条目数上限或其他兜底。
  - 启动时要先加载文件，再让 `cmd_session_activity_snapshot` 返回结果，Renderer 现有的"先监听再读快照"流程不用改。
- `acknowledge` 扩展为同时清除 `Error` 和 `Completed`。命令可以改名（例如 `cmd_acknowledge_session_result`），但要同步修改所有调用方和测试，不能留下两个命令。
- **正在看的会话**：用户正停留在某个会话时，它完成或出错不应该留下圆点。在方案里说明怎么做：例如当前会话的 activity 变成 `completed` / `error` 时也调用 acknowledge，或者其他更好的办法。顺带修掉 3.3 里提到的 error 一直挂着的问题。
- 同步更新 `session_architecture.md` §6.5 的描述：原文"App 重启清空所有活动"要改为"重启清空运行类状态，结果类状态（completed / error）持久化，直到被查看"，并写明落盘文件的位置和 owner。

### 4.3 状态圆点：展示
- 会话行最左侧固定预留一个圆点槽位，**与项目行图标的左边缘对齐**。圆点出现或消失时，标题不能左右跳动。
- running：橙色闪烁；completed：绿色实心；error：红色实心；waiting_for_user：在方案里说明放在哪里、用什么颜色（建议也放进这个槽位，并保留现有的"待回复"文字）。
- 颜色必须用主题 token（按 `DESIGN.md` / `theme_system.md` 选），不能写死颜色值，并且要在深色主题下验证。
- 动效要遵守 `motion-reduce`（`TabActivityIndicator` 已经有这个处理）。
- 屏幕阅读器：每种状态都要有文字（复用或新增 `globalSidebar.activity.*` 的 i18n，中英文都要补）。

### 4.4 方案里必须回答的问题
1. `TabActivityIndicator` 是共享组件：把"生成中"改成橙色，是全局都改（侧栏项目行、会话行、Team AI 的 `PeerDetail`），还是只改侧栏？请给出建议，并列出每个使用方受到的影响。
2. **颜色冲突**：现在的未读点（`--accent-warm`）就是橙色系，和新的"生成中橙色"会混淆；新增的绿点和未读点在语义上也有重叠。你打算怎么处理 `UnreadNotificationIndicator` 和 `TabActivityIndicator` 的 `hasUnread`？例如有结果圆点时就不显示未读点，或者改变未读点的样式。
3. `error` 现在在时间栏显示 `AlertIcon`：改成图标列的红点之后，时间栏的 `AlertIcon` 是去掉还是保留？
4. 项目行的"有会话在运行"圆点：是否也同步改成橙色？是否也要显示完成 / 失败？（建议：只表示运行中，不汇总结果；理由写进方案。）
5. 3.3 中列出的所有 activity 读取方（包括 Rust 侧）加上 `completed` 之后是否会被误判为"忙碌 / 活跃"？逐个列出，并说明怎么改。
6. `Complete` 上报在 Node 侧是否只在**真正成功**的 terminal 时发出？请对照 `session-activity-policy.ts` 和各 runtime adapter 核实；如果有"失败却报 Complete"的路径，列出来。
7. 收藏按钮放在哪里、hover 和常驻时各是什么样子、和时间 / "…"按钮怎么排布？请描述清楚，可以附 ASCII 草图。
8. **持久化**：文件放在哪里（路径、命名）、用哪个原子写入 helper、启动时在哪里加载（确保在第一次快照之前）、删除会话时在哪里清理、条目数上限是多少；如果你主张放进会话元数据，说明理由。
9. 改动文件清单、准备新增的测试（见第 5 节）。

## 5. 验收标准
### 自动化（阶段 B）
- **Rust**（`session_activity.rs` 已有单元测试，在同一文件扩展）：`Complete` → completed；`Idle` 不覆盖 completed；`retire` 不清除 completed；新一轮 `Running` 覆盖 completed；`acknowledge` 清除 completed 和 error；`Stopped` → 没有状态。持久化：结果条目写盘后能在新的 registry 实例中加载回来；running / waiting 不会被加载；加载的条目会被新 generation 的 `Running` 覆盖；acknowledge / 删除会话后文件里也没有了；文件损坏时按空状态启动；超过上限时按规则淘汰。测试用临时目录，不能碰真实用户目录。跑 `cargo test`（相关 crate）和 `cargo clippy`，工具链以 `rust-toolchain.toml` 为准。
- **Renderer**：
  - 会话行在 running / completed / error / waiting / 无状态五种情况下的圆点（`data-*` 属性、颜色 token 的 class、无障碍文字）。
  - 圆点槽位常驻，标题位置不变。
  - 星标按钮：未收藏点击 → 调用 toggle；已收藏常驻实心；点击星标不会打开会话；键盘可操作。
  - 侧栏的活动汇总不把 completed 算作运行中。
  - 打开会话会 acknowledge；停留在当前会话时它完成，不留下圆点。
  - 至少有一条测试在修复前失败。
- 既有相关测试（`GlobalSidebar.test.tsx`、`useSessionActivity` 相关测试、`App.*.test.tsx` 中相关的）、typecheck、lint（依赖检查应仍为 17 条基线警告）全部通过，结果贴原文。

### 手动（阶段 C，桌面端）
| # | 操作 | 期望 |
|---|---|---|
| S1 | hover 一个未收藏的会话，点星标 | 星标变成实心并常驻；会话出现在"只看收藏"视图里；**没有**打开会话 |
| S2 | 再点一次星标 | 取消收藏，星标恢复为 hover 才出现 |
| S3 | 在会话 A 发消息，然后切到其他会话 / 页面 | A 的行最左侧出现橙色闪烁圆点，与项目图标左对齐 |
| S4 | A 正常完成 | 圆点变成绿色 |
| S5 | 点开 A | 绿点消失 |
| S6 | 让一个会话失败（例如断网或使用无效模型），并且不停留在这个会话 | 显示红点；点开后消失 |
| S7 | 停留在会话 B 中等它完成 | 不留下圆点 |
| S8 | 生成中点"停止" | 不显示结果圆点 |
| S9 | 深色主题下重复 S3–S6 | 颜色清晰可辨 |
| S10 | 让会话 C 完成、会话 D 失败，都不点开，然后完全退出并重启 App | C 仍是绿点、D 仍是红点；点开后各自消失，再重启也不会回来 |
| S11 | 一个有结果圆点的会话，删除它后重启 App | 不报错，被删除的会话不会残留 |

## 6. 回报模板
```
## 阶段 X 回报
- 本地 HEAD / 分支：
- 做了什么：
- 结论 / 方案（阶段 A：逐条回答第 4.4 节）：
- 改动文件列表（阶段 B 起）：
- diff 或已推送的分支名：
- 测试 / lint / typecheck / cargo 命令与结果（贴原文，失败也照实贴）：
- 手动验收结果（阶段 C：S1–S11 逐条写 通过 / 失败 / 未测，附截图路径和 MD5）：
- 偏离方案之处或不确定点：
- 需要 Claude 裁决的问题：
```

## 7. 必须停下来回报的情况
- 第 3 节的事实和代码不符，尤其是 activity 读取方比 3.3 列出的多，并且有 Rust 侧的读取方
- 需要新增状态 owner、新的事件或通信方式，或者修改 Sidecar / Session 生命周期（4.2 中由 registry 自己落盘结果条目是用户已经批准的，不在此列；但如果你要改成其他持久化位置，先回报）
- Node 侧需要修改 `Complete` 的上报语义
- 需要修改收藏的存储或写入路径
- 改动超出侧栏会话行 / 项目行、`TabActivityIndicator` / `UnreadNotificationIndicator`、`useSessionActivity`、`session_activity.rs`（含其持久化与启动加载）和 acknowledge 调用方、删除会话时的清理挂钩、相关文档与 i18n

## 8. Git 约定
- 在 `feat/sidebar-session-status` 上工作，不在 main 上提交，不开 PR，不合并。
- 提交时逐个列出文件，禁止 `git add -A` / `git add .`；Commit 使用 Conventional Commits，并附上说明"为什么 / 关键取舍"的非空 body。
- 功能提交和 `specs/handoff/` 文档分开提交。Rust 改动和 Renderer 改动可以分成两个提交。
- 截图放在本目录 `stage-c/` 下，列出 MD5；尽量不要截进真实会话标题，避免不了时在报告里说明。
