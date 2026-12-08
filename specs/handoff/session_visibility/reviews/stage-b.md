# Claude 审查意见：阶段 B（分支 fix/session-visibility-policy @ ad0086e + d29f20f）

## 结论：规则部分批准；两个新 store 有 3 个必须修的问题（R1–R3），修完后再进入阶段 C

### 已逐行核实、批准的部分
- `sessionVisibility.ts`：第一层只看会话、员工归档集合和偏好，没有夹带墓碑；系统维护用共享的 `isSystemMaintenanceSession`；自动化判断委托 `isAutomationHistoryOrigin`；`collapseAutomationSessionsByTask` 注释写明是第二层，侧栏不调用。
- 侧栏：`sessionsByWorkspace` 只是把原来的两条过滤换成 `isSessionVisible`，"只看收藏"仍是视图筛选。侧栏直接读共享偏好，不再镜像。`updatePreference` 写布局字段时合并共享值，不会覆盖别处的切换。
- 迁移以侧栏值为准；旧 key 通过 `LEGACY_STORAGE_KEY_RENAMES` 查表派生，没有重复硬编码，`verify:no-myagents` 也能通过，做法合理。
- `SessionHistoryDropdown` 在调用处叠加 `!isSessionDeleted`；新增"隐藏员工归档会话"是预期变化。
- 员工 store 放在 service 层，hook 只是包装，依赖方向正确。写操作用返回的权威记录 upsert。
- 一致性测试在修复前确实失败；修复后相关测试、typecheck、lint 都通过（依赖检查基线 16 条，修复后仍为 16 条）。

## 必须修改

### R1. 偏好的快照函数不能读写 localStorage（阻塞项）
`useShowAutomationSessions` 把 `getShowAutomationSessions` 当作 `useSyncExternalStore` 的快照函数。而它**每次调用**都会 `loadGlobalSidebarPreference` → 读 localStorage、`JSON.parse`、循环检查旧 key；偏好不存在时还会**写入**（迁移 `setItem` + `removeItem`）。React 在每次渲染和每次 store 变化时都可能多次调用快照函数，所以快照函数必须纯、廉价、无副作用。

要求：
- 模块内缓存一个 `boolean`。首次需要时**只做一次**读取和迁移；之后 `get` 直接返回缓存值，不碰 storage。
- `set` / `toggle` 先更新缓存，再写盘、再通知；`storage` 事件到来时重新读一次 storage，更新缓存后通知。
- `saveGlobalSidebarPreference` 写入时同步更新缓存（如果写入的值来自共享值，结果不变）。
- 测试：连续多次调用 `get` 不会触发 storage 访问（可以用 spy 断言 `getItem` 只调用一次）；跨窗口 `storage` 事件能更新缓存。

### R2. 初始加载期间的写操作会让员工列表永久缺失（阻塞项）
`upsertCachedEmployee` / `removeCachedEmployee` 会 `employeeStoreGeneration += 1`，`upsert` 还会设置 `hasLoadedEmployees = true`。如果写操作发生在首次 `listEmployees()` 还没返回的时候（例如新建项目时 `templateProvisioner` 连续 `createEmployee`），首次加载的结果会因为 generation 不匹配被丢弃，store 里只剩刚写入的那一条。又因为 `hasLoadedEmployees` 已经是 true，**之后再也不会重新加载**，其他员工就从侧栏、总览、Chat 顶栏消失，归档会话也随之重新显示。

要求：
- 只有真正拿到完整列表时，才把 store 标记为已加载。
- 写操作发生在完整列表加载完成之前（或加载失败之后）时：先把写入结果合并进本地快照，再**重新发起一次完整加载**，并让新的加载结果覆盖本地快照（服务端是权威）。
- 测试：首次加载挂起时 `createEmployee` → 首次加载返回 → 最终列表包含全部员工和新员工；首次加载失败后再写入，也能恢复完整列表。

### R3. CLI / Admin 对员工的修改不再刷新（阻塞项，行为回退）
旧代码在侧栏 `activeTab?.id` 变化时、Chat 在 `sessionId` 变化时，都会重新 `listEmployees()`。新 store 只加载一次，之后只在 `projects.length` 变化时刷新。而 `agenteam employee hire / reset`（`src/cli/agenteam.ts`、`src/server/employees/admin-handlers.ts`，AI Agent 也能调用）会在服务端直接修改 `employees.json`，前端只能靠重新拉取才能看到。现在的结果是：通过 CLI 雇佣或重置员工后，侧栏和 Chat 顶栏一直不更新，重置后的旧会话一直显示，直到重启。

要求：
- 至少恢复旧代码的刷新时机：当前标签页变化时、Chat 会话变化时调用 `refreshEmployees()`。同时给 `refreshEmployees` 加上**并发去重**（已有请求在途时复用，不要每次都新发一个 IPC），这样多处触发也不会放大请求。
- 如果你认为 task-center 刷新会话列表的时机也应该顺带刷新员工（CLI 雇佣员工必然伴随新会话出现），可以加上，在报告里说明。
- 外部修改不能实时推送这一点仍然作为已知限制（不改 Rust），但"切换标签页 / 会话后能看到"必须保证。
- 测试：模拟服务端员工列表变化后切换会话 / 标签页，侧栏和 Chat 顶栏能拿到新数据；并发多次触发只发出一次请求。

## 其他
- 修完单独提交（`fix(renderer): ...`，要有 body），重跑报告里的同一组命令并贴原文。
- `tsc` 需要 4 GB 堆内存属于环境问题，照实写在报告里即可。

## 阶段 C（R1–R3 通过后再做）
需要能运行桌面 App 的环境，Claude 会请用户安排机器。等这一轮审查通过后，HANDOFF 会更新阶段 C 的执行方式。

## 交付
修复推送到本分支，在 `specs/handoff/session_visibility/stage-b.md` 末尾追加"R1–R3 修复"一节（逐条说明 + 命令原文）。推送后停下。

---

## 复审（@ 0dbe2db + 498b27a）：R1–R3 通过，进入阶段 C

- **R1 通过**：按 storage 缓存 `showAutomationSessions`，快照函数首次之后不再访问 storage；`set` / `save` / `storage` 事件都会更新缓存。补测断言了 `getItem` 次数不增加、`setItem` 不被调用。
- **R2 通过**：只有完整列表加载成功才置 `hasLoadedFullList`；完整列表到手之前的写入会先合并、再强制重新完整加载，旧的加载结果靠 generation 丢弃，最终以服务端完整列表为准。加载挂起和加载失败两种情况都有测试。
- **R3 通过**：恢复了侧栏（标签页 / 项目数变化）、Chat（会话变化）的刷新时机，并新增总览挂载时刷新；非强制刷新复用在途请求，有"并发只发 1 次 IPC"的测试。
- 已知小边界（不用修）：已完整加载后，如果某次刷新在途时恰好发生写入，这次刷新结果会被丢弃，外部变更要等下一次触发（切换标签页 / 会话）才出现。刷新触发很频繁，可以接受。
- 偏好写盘失败时，缓存仍保留新值（界面显示已切换但没有保存成功），同样可以接受。

阶段 C 的执行方式见 HANDOFF 第一节。
