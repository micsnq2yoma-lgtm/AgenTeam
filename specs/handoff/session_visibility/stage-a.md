## 阶段 A 回报

- 本地 HEAD / 分支：`3259950` / `fix/session-visibility-policy`（基于 `origin/claude/compassionate-planck-48pty4` 创建）
- 做了什么：
  1. 拉取 `claude/compassionate-planck-48pty4` 并切出工作分支 `fix/session-visibility-policy`。
  2. 阅读 `CLAUDE.md`、`specs/handoff/session_visibility/HANDOFF.md`、`specs/tech_docs/react_stability_rules.md`，核实 `GlobalSidebar.tsx`、`globalSidebarPreference.ts`、`teamOfficeModel.ts`、`TeamOffice.tsx`、`SessionHistoryDropdown.tsx`、`taskCenterStore.ts`、`useTaskCenterData.ts`、`sessionClient.ts`、`session-origin.ts`、`managedScheduledJob.ts`、`employeeService.ts`、`src-tauri/src/session_metadata.rs`、`src-tauri/src/session_visibility.rs`、`src-tauri/src/employee_store.rs`。
  3. 全仓排查所有展示/选择会话列表的 Renderer 界面并核对各自过滤规则。
  4. 按第 4 节要求形成阶段 A 方案，逐条回答第 4.4 节问题；未修改任何功能代码。

---

## 结论 / 方案（逐条回答第 4.4 节）

### 4.4.1 第 3.1–3.3 节代码事实核实 & 全仓会话列表界面盘点

#### (1) 第 3.1–3.3 节核实结论
总体与代码一致，补充以下核实细节与细微差异：

- **3.1 侧栏（`src/renderer/components/global-sidebar/GlobalSidebar.tsx`）**：**一致**，补充两点：
  - `sessionsByWorkspace`（1777–1795 行）依次做：
    1. `!showAutomationSessions && isAutomationHistoryOrigin(session.origin, { cronTaskId: session.cronTaskId, source: session.source })` → 隐藏（默认 `showAutomationSessions = false`，见 `src/renderer/utils/globalSidebarPreference.ts:32`）；
    2. `archivedEmployeeSessionIds.has(session.id)` → 隐藏（`employees` 在 518–530 行由 `listEmployees()` 加载）；
    3. `sessionView === 'favorites' && !session.favorite` → 隐藏；
    4. 组件内未显式过滤 `systemMaintenanceKind`（见 4.4.2 说明）。
  - **额外发现（现有刷新缺口）**：`GlobalSidebar.tsx:530` 加载员工的 `useEffect` 依赖是 `[projects.length, activeTab?.id]`。当用户在当前 Chat Tab 内点击员工"开始新一轮"（`Chat.tsx:6383-6400` 调用 `resetEmployeeTurn`）时，`activeTab?.id` 并未变化，`GlobalSidebar` 不会立即重新拉取员工列表，旧归档会话可能延迟到切 Tab 后才消失。共享员工 store 后将一并修复。

- **3.2 智能体总览（`src/renderer/features/team-office/TeamOffice.tsx` & `teamOfficeModel.ts`）**：**一致**，补充一点：
  - `TeamOffice.tsx:89` 通过 `usePassiveWorkspaceSessions(projectPaths)` 读取同一个 `taskCenterStore`。
  - `buildTeamOffice`（`teamOfficeModel.ts:147-218`）与 `staffersFor`（114–145 行）：
    1. 第 163 行写的是 `if (session.systemMaintenanceKind) continue;`（任何 truthy 字符串均排除），而统一谓词 `isSystemMaintenanceSession`（`src/shared/managedScheduledJob.ts:61-63`）只匹配白名单 `['memory_gardener', 'memory_molt']`。且 `teamOfficeModel.test.ts:216` 使用了非法强转值 `'memory-update' as SessionMetadata['systemMaintenanceKind']`；
    2. 自动化会话通过 `isAutomationHistoryOrigin` 识别，按 `cronTaskId?.trim()` 去重（取按 `lastActiveAt` 降序的第一条，状态按 `STATUS_PRIORITY` 升级），第 144 行仅保留 `status === 'working' || status === 'scheduled'`；
    3. 不隐藏 `employees[].archivedSessionIds`；
    4. 不读取 `showAutomationSessions` / `sessionView`；
    5. `STAFF_PER_PROJECT = 16`、`MAX_DEPARTMENTS = 20`，超出人数记入 `hiddenStaff`。

- **3.3 `SessionHistoryDropdown.tsx`**：**一致**，补充两点：
  - 使用独立 `localStorage` key：`SHOW_AUTOMATION_HISTORY_STORAGE_KEY = 'agenteam.chat.showAutomationHistorySessions'`（68、87–90、168–173 行）。
  - 过滤逻辑（152–166 行）：显式过滤 `isSystemMaintenanceSession(session)`，并根据局部 `showAutomationSessions` 过滤 `isAutomationHistoryOrigin(...)`；**未过滤 `employees[].archivedSessionIds`**。
  - 数据源是直接调用 `getSessions(agentDir)`（197、255、303 行），而非订阅 `taskCenterStore`（因此也未过滤 store 的墓碑 `isSessionDeleted`）。

#### (2) 全仓其他展示 / 选择会话列表的界面盘点

| 界面 / 文件 | 用途 | 数据来源 | 当前过滤规则 | 是否建议纳入本次统一规则 |
|---|---|---|---|---|
| `HistorySearchOverlayContent.tsx`（Cmd+K 历史会话与搜索弹层） | 全局浏览、按标签/团队筛选、全文搜索、粘贴 SessionID 跳转 | `taskCenterData.sessions` + `useHistorySearch`（带 `isSessionDeleted` 墓碑过滤） | 只保留能匹配当前 `projects` 的会话；按用户选择的 `browseFilter`（all/favorite）、`selectedUserTag`、`workspaceFilter` 过滤；**不过滤自动化会话**（无开关）、**不过滤员工归档会话**；依赖底层排除 `systemMaintenanceKind`。 | **待 Claude 裁决**（默认不在本次 4.1 范围内，保持现状；定位偏全局历史检索与直达） |
| `useMentionPicker.ts`（聊天输入框 `@` 提及选择器） | `@` 提及团队内/跨团队可对话智能体 | 父组件传入 `sessions` | 排除当前会话与无标题会话；`isAutomationMentionSession` **始终排除** `isSystemMaintenanceSession`、`isAutomationHistoryOrigin`、所有 `origin.kind === 'automation'` 和 `surface === 'channel_heartbeat'`（不受偏好控制）；排除归档/隐藏外部团队；**未过滤 `archivedEmployeeSessionIds`**；上限 200。 | 不纳入（专用协作选择器，始终排除自动化；是否顺带排除归档员工可由 Claude 决定） |
| `ChannelSessionBindings.tsx` & `ChannelWizard.tsx`（IM 频道绑定会话选择） | 选择要绑定到 IM 渠道的普通对话 | `usePassiveWorkspaceSessions` → `src/shared/bindableSessions.ts` (`filterBindableChannelSessions`) | 排除空 id、`prepared`、`systemMaintenanceKind`；**始终排除**所有 `origin.kind === 'automation'`、`AUTOMATION_SURFACES` 及遗留自动化 source/`cronTaskId`；按 `workspacePath` 匹配；**未过滤 `archivedEmployeeSessionIds`**。 | 不纳入（IM 渠道绑定专用约束，不允许绑定自动化会话） |
| `TaskSessionsList.tsx`（任务详情页"任务执行"列表） | 查看某个任务实际执行过的会话记录 | `getSessions(task.workspacePath)` | 仅按 `task.sessionIds` 精确交集过滤，按 `lastActiveAt` 降序，默认折叠显示 5 条。 | 不纳入（任务执行历史天然是自动化会话，不应受隐藏开关影响） |
| `DispatchTaskDialog.tsx` & `TaskEditPanel.tsx`（创建/编辑定时任务目标会话下拉框） | `single-session` 模式选择任务绑定的会话 | `useTaskCenterData` 的 `sessions` | 仅按 `workspacePathsEqual(session.agentDir, workspace.path)` 过滤，未过滤自动化或员工归档会话（依赖底层排除 `systemMaintenanceKind`）。 | 不纳入（任务配置表单，不在本次 4.1 范围内） |
| `EmployeeTurnControls.tsx`（员工顶栏"历史轮次"弹出菜单） | 查看并打开员工已归档的旧轮次 | `employee.archivedSessionIds` | 专门展示归档会话 ID 列表。 | 不纳入（故意展示归档会话的入口） |
| `TeamEmployeesTab.tsx`（团队设置 → 员工管理） | 管理团队员工实体 | `listEmployees(teamAgentId)` | 展示 `EmployeeRecord` 列表而非会话列表。 | 不适用 |

---

### 4.4.2 `systemMaintenanceKind` 会话是否已在 store 层排除？侧栏现在是否会显示它们？

- **已在底层 API 与 Rust/Node 层排除，正常路径下不会进入 `taskCenterStore`，侧栏现在不会显示它们**：
  1. **Rust 层**：`cmd_list_session_metadata` → `read_session_metadata`（`src-tauri/src/session_metadata.rs:179`）调用 `session_visibility::is_history_visible_session`（`src-tauri/src/session_visibility.rs:20-32`），过滤掉 `systemMaintenanceKind` 为 `memory_gardener` / `memory_molt` 的会话。
  2. **Node 回退层**：`/sessions` 路由在 `src/server/SessionStore.ts:857` 同样调用 `!isSystemMaintenanceSession(session)` 排除。
  3. **Renderer API 层**：`src/renderer/api/sessionClient.ts:184-188` 的 `sortSessionsByLastActive`（被 `getSessions()` 调用）再次执行 `.filter((session) => !isSystemMaintenanceSession(session))`。
  4. **Store 层**：`taskCenterStore.ts` 所有列表拉取均经 `getSessions()`，因此正常刷新不会包含它们。
- **两处防御性缺口**：
  1. `taskCenterStore.applySessionMetadata`（单条写入路径）本身不做 `isSystemMaintenanceSession` 校验；
  2. `teamOfficeModel.ts:163` 判断 `if (session.systemMaintenanceKind) continue;`（任何非空字符串均过滤），口径略宽于 `isSystemMaintenanceSession`（仅白名单 `memory_gardener` / `memory_molt`，例如 `memory_auto_update_batch` 为 `false`，见 `src/shared/managedScheduledJob.test.ts:27`）。
- **方案处理**：在统一纯函数 `isSessionVisible` 中**显式调用 `isSystemMaintenanceSession(session)`** 作为第一层成员资格规则（不依赖调用方已预过滤），保证纯函数自洽且与 Rust / `sessionClient` / `SessionHistoryDropdown` 口径完全一致。`teamOfficeModel.test.ts:216` 的测试夹具由非法值 `'memory-update'` 修正为合法值 `'memory_gardener'`。

---

### 4.4.3 第 4.2 节规则可行性评估与总览细节说明

第 4.2 节的两层规则**逐条可行，没有不合理之处**，且可确保侧栏现有行为 100% 不变。对总览（`TeamOffice`）的三个具体变化说明如下：

1. **图例里的"定时值守"（`scheduled`）状态**：
   - `TeamOffice.tsx:39` 的图例 `STATUS_ORDER = ['working', 'scheduled', 'on-call', 'idle', 'resting']` **应当保留**，不删除也不加解释文案：
     - 即使 `showAutomationSessions === false`，**普通会话**（`origin.kind === 'desktop'` 等）只要挂着运行中的定时任务（`taskCenterStore.ts:164-167` 打 `{ type: 'cron' }` tag），其 `employeeStatus` 依然是 `'scheduled'`；
     - 当用户打开 `showAutomationSessions` 后，运行中的自动化任务也会呈现为 `'scheduled'`。
2. **顶部"N 个智能体 / M 个工作中"计数（`office.counts`）**：
   - `counts.employees` 统计当前所有部门已入座（受每团队 16 座上限截断）的智能体总数，`counts.working` 统计其中 `status === 'working'` 的数量（`teamOfficeModel.ts:186-187`）。
   - `showAutomationSessions === false`（默认）时：运行中的自动化会话不再入座，`employees` 与（若其处于 `working`）`working` 同步减少，与画布上的实际工位数保持一致。
   - `showAutomationSessions === true` 时：每个自动化任务（按 `cronTaskId` 合并后）占 1 座，计入 `employees`；若该任务有任一运行处于 `working`，则计入 `working`。
3. **打开"显示自动化"后，已结束的自动化运行在总览里如何呈现**：
   - 移除原 `staffersFor` 第 144 行的 `isRunningAutomationStatus(staffer.status)` 过滤；
   - 同一 `cronTaskId` 的多次运行仍按 `cronTaskId` 合并为 **1 张桌子**（无 `cronTaskId` 的遗留自动化会话各自独立占座，与现状一致）：
     - **代表会话**（点击打开的对话）：按 `lastActiveAt` 降序排在最前的**最近一次运行**；
     - **合并后状态**：按 `STATUS_PRIORITY`（`working > scheduled > on-call > idle > resting`）取该任务所有运行中的最活跃状态：
       - 若有任一运行进行中 → `working`（工作中）或 `scheduled`（定时值守）；
       - 若全部已结束且最近一次活跃在 7 天内（`now - lastActive <= RESTING_AFTER_MS`）→ **`idle`（待命）**；
       - 若全部已结束且超过 7 天未活跃 → **`resting`（休息中）**。
   - **一致性测试口径说明**：
     - 偏好关闭时：侧栏某团队显示的会话集合与总览同一团队的会话集合**严格相等**（排除侧栏"只看收藏"与总览 16 人上限）；
     - 偏好打开时：同一 `cronTaskId` 存在多条历史运行时，侧栏逐条展示 N 条，总览按第 4.2 节第二层规则合并为 1 条代表会话（最新一条）；因此一致性测试将验证：偏好关闭时两集合 1:1 相等，偏好打开时总览集合 === 侧栏集合经 `cronTaskId` 合并后的代表会话集合（且普通会话、归档会话、系统维护会话两边完全一致）。

---

### 4.4.4 员工数据的 owner、共享方式与刷新机制

- **现状与 owner**：
  - **持久化 owner**：Rust `src-tauri/src/employee_store.rs`（读写 `employees.json`），提供 5 个 command：`cmd_list_employees`、`cmd_create_employee`、`cmd_update_employee`、`cmd_delete_employee`、`cmd_reset_employee_turn`；Rust 侧不发送 Tauri event。
  - **Renderer 唯一写入网关**：`src/renderer/config/services/employeeService.ts`（所有员工 CRUD 与 `resetEmployeeTurn` 均经此模块：`Chat.tsx`、`TeamEmployeesTab.tsx`、`templateProvisioner.ts`、`NewAgentPanel.tsx`）。
  - **重复加载现状**：`GlobalSidebar.tsx:518`、`Chat.tsx:6369`、`TeamEmployeesTab.tsx:174` 各自独立调 `listEmployees()` 存局部 state；`TeamOffice` 未加载。
- **共享方案（不改 Rust、不改 `taskCenterStore`）**：
  - 新建轻量 Renderer 订阅 store + hook：`src/renderer/hooks/useEmployees.ts`（遵循与 `taskCenterStore.ts` / `useTaskCenterData.ts` 相同的 `useSyncExternalStore` 模式）：
    - 模块级保存单一 `employees: EmployeeRecord[]` 快照与 `listeners: Set<() => void>`；
    - 首个订阅者挂载时触发一次 `listEmployees()`（in-flight 去重 + generation fence 防止乱序覆盖，符合 `react_stability_rules.md`）；
    - 提供 `useEmployees()`（返回 `readonly EmployeeRecord[]`）和 `refreshEmployees()`（按需重新拉取）；
    - 提供测试重置辅助 `__resetEmployeeStoreForTest()`（与 `__resetTaskCenterStoreForTest` 同风格）。
  - **员工变化时的同步刷新**：
    - 在 `employeeService.ts` 的 4 个写操作（`createEmployee`、`updateEmployee`、`deleteEmployee`、`resetEmployeeTurn`）成功后，调用注册在 `employeeService` 的变更通知回调（或由 `employeeService.ts` 自身维护轻量 listener / 发布变更事件）：
      - `resetEmployeeTurn` 返回最新 `EmployeeRecord`（已把旧 `activeSessionId` 写入 `archivedSessionIds`）→ store 立即原地 upsert 该记录并同步通知所有订阅者；
      - `createEmployee` / `updateEmployee` 立即 upsert；`deleteEmployee` 立即移除；
    - 这样用户在 `Chat.tsx` 点击"开始新一轮"时，`GlobalSidebar`、`TeamOffice`、`SessionHistoryDropdown`（如打开）订阅同一个 `useEmployees()`，旧会话在**同一帧内同时消失**，无需等待切 Tab 或重新拉取。
    - 同时在 `GlobalSidebar` 监听 `projects.length` 变化时可触发一次 `refreshEmployees()`，兜底通过模板或外部途径新增的团队员工。
  - **已知边界说明**：若用户通过外部 CLI / Admin API（`src/server/employees/admin-handlers.ts`）直接修改 `employees.json`（未经过 Renderer `employeeService`），因 Rust 侧未发 event 且本次不改 Rust，需下次 `refreshEmployees()` 才同步。

---

### 4.4.5 "显示自动化"偏好的统一存储与旧值迁移

- **统一存储位置**：**复用现有 `GLOBAL_SIDEBAR_PREFERENCE_KEY = 'agenteam.globalSidebar.v1'` 中的 `showAutomationSessions` 字段**（不新建持久化 key，不触发第 7 节红线）。
- **跨界面实时同步机制**：
  - 在 `src/renderer/utils/globalSidebarPreference.ts` 中（或配套极薄的 `src/renderer/hooks/useShowAutomationSessions.ts`）提供模块级发布-订阅（`useSyncExternalStore`）：
    - `getShowAutomationSessions()` / `setShowAutomationSessions(next: boolean)` / `toggleShowAutomationSessions()`；
    - `saveGlobalSidebarPreference` 写入 `localStorage` 后同步更新模块快照并通知所有订阅者（同时监听 `window` 的 `storage` 事件以兼容跨窗口）；
    - `GlobalSidebar` 仍通过 `updatePreference` 管理其全部侧栏偏好字段，并在外部调用 `setShowAutomationSessions` 时同步更新自己的 `preference.showAutomationSessions`；
    - `SessionHistoryDropdown` 移除本地 `SHOW_AUTOMATION_HISTORY_STORAGE_KEY` 状态与 `localStorage` 读写，改用 `useShowAutomationSessions()`；
    - `TeamOffice` 只读订阅 `useShowAutomationSessions()`（不新增 UI 控件或说明文字）。
- **旧值迁移规则（保留用户已有设置，一次性幂等）**：
  - 已知两个旧 key：
    - `LEGACY_AUTOMATION_HISTORY_KEY = 'myagents.launcher.showAutomationHistorySessions'`（原 Launcher 使用，已有迁移逻辑）；
    - `LEGACY_CHAT_AUTOMATION_HISTORY_KEY = 'agenteam.chat.showAutomationHistorySessions'`（原 `SessionHistoryDropdown` 使用）。
  - 在 `readGlobalSidebarPreference` 中：
    1. 若 `agenteam.globalSidebar.v1` **不存在**：读取两个旧 key，只要任一为 `'true'` 则 `showAutomationSessions = true`，否则 `false`；写入 `agenteam.globalSidebar.v1` 并删除存在的旧 key。
    2. 若 `agenteam.globalSidebar.v1` **已存在**，但 `agenteam.chat.showAutomationHistorySessions` 仍残留：
       - 推荐策略：**一次性 OR 合并** `showAutomationSessions = parsed.showAutomationSessions || legacyChat === 'true'`，写回 `agenteam.globalSidebar.v1` 并删除 `agenteam.chat.showAutomationHistorySessions`。（理由：默认情况下下拉不会写入 `'true'`，只有用户主动在聊天历史下拉中打开过才为 `'true'`；一次性迁移后旧 key 被删除，之后任何界面关闭都会永久保持 `false`。）
       - （如 Claude 更倾向以侧栏 `agenteam.globalSidebar.v1` 为准直接覆盖并删除旧 key，请在审查意见中指定。）

---

### 4.4.6 纯函数签名、放置位置与三处接入方式

#### 放置位置
- `src/renderer/utils/sessionVisibility.ts`（纯 TypeScript，无 React / DOM / IO 依赖；复用 `src/shared/session-origin.ts` 的 `isAutomationHistoryOrigin` 与 `isSystemMaintenanceSession`）。
- **不放 `src/shared/` 的理由**：已全仓检索 `src/server/` 与 `src/cli/`，服务端和 CLI 不存在 `showAutomationSessions` 偏好过滤或总览 `cronTaskId` 合并逻辑；底层持久化可见性（`prepared` / `systemMaintenanceKind` / legacy draft）仍由 Rust `session_visibility.rs` 与 Node `SessionStore.ts` 持有。

#### 核心签名设计
```ts
import {
  isAutomationHistoryOrigin,
  isSystemMaintenanceSession,
  type SessionOrigin,
} from '../../shared/session-origin';

export interface SessionVisibilityCandidate {
  id: string;
  origin?: SessionOrigin;
  cronTaskId?: string;
  source?: string;
  systemMaintenanceKind?: string;
}

export interface SessionVisibilityPolicy {
  showAutomationSessions: boolean;
  archivedEmployeeSessionIds: ReadonlySet<string>;
  /** 可选：用于未订阅 taskCenterStore 的调用方（如 SessionHistoryDropdown）兜底过滤墓碑。 */
  deletedSessionIds?: ReadonlySet<string>;
}

/** 从员工列表提取全部归档会话 ID 集合。 */
export function collectArchivedEmployeeSessionIds(
  employees: readonly { archivedSessionIds?: readonly string[] }[],
): Set<string>;

/** 唯一自动化会话判断（委托 isAutomationHistoryOrigin）。 */
export function isAutomationSession(session: SessionVisibilityCandidate): boolean;

/** 第一层：成员资格判断（所有会话列表界面统一调用）。 */
export function isSessionVisible(
  session: SessionVisibilityCandidate,
  policy: SessionVisibilityPolicy,
): boolean;

/** 第一层：批量过滤可见成员会话。 */
export function filterVisibleSessions<T extends SessionVisibilityCandidate>(
  sessions: readonly T[],
  policy: SessionVisibilityPolicy,
): T[];

export interface CollapsedAutomationEntry<T extends SessionVisibilityCandidate, TStatus> {
  /** 代表会话：同 cronTaskId 下输入序列中的第一条（即最近活跃的一条）。 */
  session: T;
  status: TStatus;
  isAutomation: boolean;
}

/**
 * 第二层（总览专用）：在已按最近活跃排序的可见会话上，将同一 cronTaskId 的
 * 自动化会话合并为 1 条，保留最新代表会话并按 compareStatusPriority 取最活跃状态。
 */
export function collapseAutomationSessionsByTask<
  T extends SessionVisibilityCandidate,
  TStatus,
>(
  visibleSessions: readonly T[],
  resolveStatus: (session: T) => TStatus,
  compareStatusPriority: (a: TStatus, b: TStatus) => number,
): CollapsedAutomationEntry<T, TStatus>[];
```

#### 三处界面接入方式
1. **`GlobalSidebar.tsx`**：
   - 员工数据：删掉局部 `useState<EmployeeRecord[]>` + `useEffect(listEmployees)`，改用 `useEmployees()`；
   - 偏好：`showAutomationSessions` 与全局偏好 store 双向同步；
   - `WorkspaceTree` 的 `sessionsByWorkspace`：先调 `isSessionVisible(session, { showAutomationSessions, archivedEmployeeSessionIds })`（第一层），再按 `sessionView === 'favorites'` 筛选（第二层）。
2. **`TeamOffice.tsx` + `teamOfficeModel.ts`**：
   - `TeamOffice.tsx` 订阅 `useEmployees()` 与 `useShowAutomationSessions()`，计算 `archivedEmployeeSessionIds = collectArchivedEmployeeSessionIds(employees)` 后传入 `buildTeamOffice({ projects, sessions: data.sessions, sessionTags: data.sessionTagsMap, now, showAutomationSessions, archivedEmployeeSessionIds })`；
   - `buildTeamOffice`：
     - 用 `filterVisibleSessions(sessions, { showAutomationSessions, archivedEmployeeSessionIds })` 替代原有的 `if (session.systemMaintenanceKind) continue;`；
     - 每个团队内按 `byRecentActivity` 排序后，调 `collapseAutomationSessionsByTask(sorted, (s) => employeeStatus(s, sessionTags.get(s.id), now), compareEmployeeStatusPriority)` 替代原有的 `staffersFor`（移除 `isRunningAutomationStatus` 隐藏逻辑），再 `.slice(0, STAFF_PER_PROJECT)`。
3. **`SessionHistoryDropdown.tsx`**：
   - 员工数据：订阅 `useEmployees()`，派生 `archivedEmployeeSessionIds`；
   - 偏好：删掉 `SHOW_AUTOMATION_HISTORY_STORAGE_KEY` 本地读写，改用 `useShowAutomationSessions()`；
   - `sortedSessions`：改用 `filterVisibleSessions(sessions, { showAutomationSessions, archivedEmployeeSessionIds })`（叠加 `!isSessionDeleted(session.id)` 兜底），随后保持原有的"有 tag 优先，再按 `lastActiveAt` 降序"排序。

---

### 4.4.7 改动文件清单与测试计划（阶段 B）

#### 预计新增文件
1. `src/renderer/utils/sessionVisibility.ts` — 统一会话可见性纯函数（Layer 1 + Layer 2 合并辅助）。
2. `src/renderer/utils/sessionVisibility.test.ts` — 纯函数单元测试 + **侧栏与总览一致性测试**（阶段 B 先写并在修复前运行验证失败，贴失败原文）。
3. `src/renderer/hooks/useEmployees.ts` — 共享员工订阅 store/hook（`useSyncExternalStore`）。
4. `src/renderer/hooks/useEmployees.test.tsx` — 员工共享 store 单元测试（单次加载、`resetEmployeeTurn` 后多订阅者同步更新）。

#### 预计修改文件
1. `src/renderer/utils/globalSidebarPreference.ts` — 统一 `showAutomationSessions` 读写、旧 key（含 `agenteam.chat.showAutomationHistorySessions`）一次性迁移、以及订阅通知机制（或同步新增 `src/renderer/hooks/useShowAutomationSessions.ts`）。
2. `src/renderer/utils/globalSidebarPreference.test.ts` — 补充旧 chat key 迁移与订阅同步单测。
3. `src/renderer/config/services/employeeService.ts` — 在写操作（`createEmployee` / `updateEmployee` / `deleteEmployee` / `resetEmployeeTurn`）成功后发出轻量模块内变更通知，保持现有导出 API 不变。
4. `src/renderer/components/global-sidebar/GlobalSidebar.tsx` — 接入 `useEmployees()`、`isSessionVisible`、统一 `showAutomationSessions` 订阅。
5. `src/renderer/features/team-office/teamOfficeModel.ts` — 接入 `filterVisibleSessions` 与 `collapseAutomationSessionsByTask`，接收 `showAutomationSessions` 与 `archivedEmployeeSessionIds`。
6. `src/renderer/features/team-office/TeamOffice.tsx` — 接入 `useEmployees()` 与 `useShowAutomationSessions()`。
7. `src/renderer/components/SessionHistoryDropdown.tsx` — 接入 `useEmployees()`、`useShowAutomationSessions()`、`filterVisibleSessions`。
8. 既有测试更新（按新语义更新，不删断言）：
   - `src/renderer/features/team-office/teamOfficeModel.test.ts`
   - `src/renderer/features/team-office/TeamOffice.test.tsx`
   - `src/renderer/components/global-sidebar/GlobalSidebar.test.tsx`
   - `src/renderer/components/SessionHistoryDropdown.test.tsx`

#### 验证计划（阶段 B）
1. 先编写一致性测试，在修复前运行并贴出失败原文；
2. 跑通所有新增及受影响的 Vitest 单元测试与组件测试（含偏好三处同步、员工 `resetEmployeeTurn` 后侧栏与总览同步消失）；
3. 运行项目 `typecheck`、ESLint、dependency-cruiser 依赖检查，贴完整命令原文与输出。

---

- 改动文件列表（阶段 B 起）：阶段 A 仅新增 `specs/handoff/session_visibility/stage-a.md`，未改功能代码。
- diff 或已推送的分支名：`fix/session-visibility-policy`
- 测试 / lint / typecheck 命令与结果：未测（阶段 A 仅做代码核实与方案设计，未修改代码）。
- 手动验收结果：未测（阶段 C）。
- 偏离方案之处或不确定点：
  1. **本机运行环境风险提示**：当前执行环境是无头 Linux VM（Ubuntu 24.04），`node -v` 为 `v22.23.5`（`/opt/nvm/versions/node` 仅预装 v18/v20/v22），而 `package.json` 的 `devEngines.runtime` 要求 `node >=24.14.0`（`onFail: "error"`）。阶段 B 前需确认是否允许在 VM 内安装 Node 24（或如何运行测试）；此外本 VM 无桌面图形界面，阶段 C 的桌面端手工验收与截图无法在此无头 Linux VM 中直接运行 App 完成，届时需用户本地或带桌面环境的机器配合。
  2. `SessionHistoryDropdown.tsx` 目前未过滤 `archivedEmployeeSessionIds`；按 4.2 第一层规则统一后，该下拉也会隐藏员工归档会话（员工归档会话仍可通过 `EmployeeTurnControls` 的"历史轮次"入口查看）。
- 需要 Claude 裁决的问题：
  1. **其他会话列表界面范围**：4.4.1 盘点出的 `HistorySearchOverlayContent.tsx`（全局历史弹层）、`useMentionPicker.ts`（`@` 提及）、`ChannelSessionBindings.tsx` / `ChannelWizard.tsx`、`DispatchTaskDialog.tsx` / `TaskEditPanel.tsx` 是否全部维持现状，仅改造 4.1 指定的三处（侧栏、总览、`SessionHistoryDropdown`）？
  2. **旧偏好迁移冲突策略**：当 `agenteam.globalSidebar.v1` 已存在（`showAutomationSessions: false`）且旧 key `agenteam.chat.showAutomationHistorySessions === 'true'` 仍残留时，是采用推荐的**一次性 OR 合并为 `true` 并删旧 key**，还是以侧栏现有值为准直接丢弃旧 key？
  3. **员工共享 store 边界确认**：新建 `src/renderer/hooks/useEmployees.ts` 收口原本散落在 `GlobalSidebar` / `Chat` 中的 `listEmployees()` 调用，并由 `employeeService.ts` 写操作同步触发通知（不改 Rust、不改 `taskCenterStore`），是否符合第 4.3 节预期且不触碰第 7 节限制？
  4. **环境说明**：如同意阶段 B 方案，是否允许在当前 Linux VM 中安装 Node 24 以运行 vitest / lint / typecheck（以及阶段 C 是否由用户在本地桌面端执行或另行安排）？
