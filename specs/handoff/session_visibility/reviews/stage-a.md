# Claude 审查意见：阶段 A（分支 fix/session-visibility-policy @ 1278ace）

## 结论：方案批准，进入阶段 B；实现时必须落实 B1–B6

已核实：
- Rust `session_visibility::is_history_visible_session`、`sessionClient.ts` 的 `sortSessionsByLastActive` 都按白名单过滤系统维护会话；`managedScheduledJob.ts` 的规范化（约 53 行）只保留白名单内的 `systemMaintenanceKind`。所以总览改用共享的 `isSystemMaintenanceSession`，实际行为不变。
- 旧偏好 key：`agenteam.chat.showAutomationHistorySessions`（`SessionHistoryDropdown`）、`myagents.launcher.showAutomationHistorySessions`（`globalSidebarPreference`），`legacyStorageMigration.ts` 还有一层 `myagents.chat.*` → `agenteam.chat.*` 的迁移。
- 员工列表确实在 `GlobalSidebar.tsx:520` 和 `Chat.tsx:6369` 各自加载。侧栏在"开始新一轮"后不会立刻刷新，这个发现正确。
- 全仓会话列表盘点完整，总览计数 / 图例的分析合理。

## 对裁决问题的回答
1. **范围**：只改侧栏、总览、`SessionHistoryDropdown` 三处。`HistorySearchOverlayContent`（全局历史搜索，应该能搜到所有会话）、`@` 提及、IM 频道绑定、任务表单、`EmployeeTurnControls` 都**维持现状**，各有专门约束。
2. **偏好迁移**：**以侧栏现有值为准**，不做 OR 合并。用户要求"侧栏保持现状"，OR 合并可能因为用户曾在历史下拉里开过一次，就让侧栏开始显示自动化。规则是：`agenteam.globalSidebar.v1` 已存在时，直接用它的值，并删除残留的 `agenteam.chat.showAutomationHistorySessions`；不存在时，才读旧 key（任一为 `'true'` 即为 true），写入后删除旧 key。注意要和 `legacyStorageMigration.ts` 的执行顺序配合，不能让它在你删除之后又把 `myagents.chat.*` 迁回 `agenteam.chat.*`。
3. **员工共享 store**：批准，但要按 B3 的边界来做。
4. **环境**：允许在你的 Linux VM 里用 nvm 安装 Node 24（≥ 24.14，只影响这个开发环境）来跑 vitest / lint / typecheck。阶段 C 需要桌面端，Claude 会请用户安排机器，阶段 B 先不用管。

## 阶段 B 必须做到

### B1. 偏好只有一份真相
- "显示自动化"做成一个非 React 的模块级 store（读写 `agenteam.globalSidebar.v1` 里的 `showAutomationSessions`，监听 `storage` 事件），再用一个 hook 包一层。
- **`GlobalSidebar` 也直接读这个 store**，不要再在 `preference` 本地 state 里镜像一份再双向同步，否则就是两份真相。侧栏的其他偏好字段（视图、展开状态等）不变。
- 侧栏、总览、`SessionHistoryDropdown` 三处切换都要立即互相生效。

### B2. 纯函数不携带 store 内部状态
- 从 `SessionVisibilityPolicy` 里**去掉 `deletedSessionIds`**。墓碑属于 task-center store 的实现细节，不属于"成员资格"规则。`SessionHistoryDropdown` 如果需要兜底，在调用处叠加 `!isSessionDeleted(id)` 即可。
- 第一层只看会话本身、员工归档集合和偏好值。`collapseAutomationSessionsByTask` 属于总览的展示方式，放在同一文件可以，但命名和注释要写明这是第二层，侧栏不调用它。

### B3. 员工 store 的依赖方向
- 订阅状态放在**非 React 模块**里（例如 `src/renderer/config/services/employeeStore.ts`，或者 `employeeService.ts` 自己提供 `subscribe` / `getSnapshot`），`useEmployees` hook 只是包装。**service 层不能 import `hooks/` 下的任何东西**，要符合 `.dependency-cruiser.cjs` 的方向规则。
- 写操作成功后，用返回的权威记录直接 upsert / 删除，不要乐观地自己拼数据。并发刷新要用 generation 防止旧结果覆盖新结果。
- **`GlobalSidebar` 和 `Chat.tsx`（6369 行）都改用共享 store**，这样"开始新一轮"之后，Chat 顶栏、侧栏、总览会同时更新。`TeamEmployeesTab` 如果也在加载员工，一起改；如果有不能改的理由，在报告里说明。
- 外部 CLI 直接修改 `employees.json` 不会实时同步，作为已知限制写进报告即可，不用改 Rust。

### B4. 总览行为（按用户决定）
- "显示自动化"关闭时：自动化会话一律不入座（包括运行中的），计数同步减少。
- 打开时：每个 `cronTaskId` 一张桌子，代表会话是最近一次运行，状态按优先级取最活跃的那个。没有 `cronTaskId` 的旧自动化会话各占一座。
- 图例保留，不加任何说明文字。

### B5. 侧栏零行为变化
- 侧栏在默认偏好下显示的会话集合必须和改动前**完全相同**。补一条测试锁定这一点（改动前后用同一组数据，侧栏集合相等）。
- `SessionHistoryDropdown` 会新增"隐藏员工归档会话"，这是统一规则带来的预期变化，在报告里写明。

### B6. 测试与验证
- 一致性测试先写，并在修复前跑一次贴失败输出（偏好关闭时两边严格相等；偏好打开时，总览等于侧栏集合按 `cronTaskId` 合并后的结果）。
- 偏好迁移的单元测试：已有侧栏值时以它为准；只有旧 key 时正确迁移；旧 key 被删除后不会被 `legacyStorageMigration` 复活。
- 员工 store：一次加载、多个订阅者；`resetEmployeeTurn` 后所有订阅者同步更新；并发刷新时旧结果不会覆盖新结果。
- 既有测试只能改成新语义，不能删断言（`teamOfficeModel.test.ts:216` 的非法夹具值改成合法值是允许的）。
- 跑 typecheck、lint（依赖检查应仍为基线警告数，先在基线上确认数量）、相关 vitest，贴原文。
- 功能提交和文档分开提交，提交时逐个列出文件。

## 阶段 B 交付
代码推送到本分支，报告写入 `specs/handoff/session_visibility/stage-b.md`（使用回报模板，逐条对应 B1–B6）。推送后停下。
