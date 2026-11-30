# Claude 审查意见：阶段 A（分支 feat/sidebar-session-status @ 2f76fbf）

## 结论：方案批准，进入阶段 B；实现时必须落实下面的 B1–B6

已核实的点：
- `manager.rs` 约 427 行的换绑暂存只保护了 `Error` 不被 `Idle` 覆盖，这个补充发现正确，`Complete` 必须同样保护。
- `cmd_delete_session_if_unowned` 在删除成功 / not-found 之后才释放 owner（`session_lifecycle.rs` 约 2346 行），清理挂钩放在这里是对的。
- `app_dirs::myagents_data_dir()` 存在；`task::write_atomic_text` 的流程是 tmp → sync → rename；`--error` / `--warning` / `--success` token 在主题里都有定义。
- registry 由 `SidecarManager` 创建，再 clone 一份给 `app.manage`（`lib.rs` 约 1519 行）。
- Node 侧 `complete` 只在真正成功时上报（builtin 与 external 都区分了 stopped / error，持久化失败也报 error），**不用改 Node**，结论认可。
- GlobalSidebar 约 546 和 1739 行两处会把 `completed` 误判为活跃，修法正确。

## 对裁决问题的回答
1. `TabActivityIndicator` 生成中**全局改成 `--warning` 橙色**：**批准**。Team AI `PeerDetail` 注释写明和侧栏同构，统一是对的。
2. 去掉时间栏的 `AlertIcon`：**批准**。失败只由图标列的红点表达，时间照常显示。
3. `session_activity_results.json`、上限 200、按 `updated_at_ms` 淘汰：**批准**，但写盘方式必须按 B1 改。

## 阶段 B 必须做到

### B1. 不能在持锁时写盘（阻塞项）
方案让 `record` / `rekey` / `acknowledge` / `remove` 在变化时"同步写盘"。但 registry 的这些方法是在 **registry 自己的 Mutex 内**执行的，而且 `record` / `rekey` / `retire` 是由 `SidecarManager` **在它的生命周期锁内**调用的（删除挂钩也在 manager 锁内）。在这些锁里做 `sync_all` + `rename`，会让每次结果变化都把 Sidecar 生命周期卡在磁盘 IO 上。

要求：
- 在锁内只修改内存，并生成一份结果条目快照（附带单调递增的版本号）；**释放所有锁之后**才写盘。
- 写盘必须串行，并且旧版本不能覆盖新版本。可以用专门的写线程或通道，只写最新版本；也可以用写盘专用的锁，写之前比较版本号。选一个，并在报告里说明。
- 写盘失败只记 `ulog_warn!`，不影响内存状态和事件推送。
- 补一条测试：快速连续变化（completed → acknowledge → error）后，文件内容是最后的状态。

### B2. 加载不能覆盖更新的状态
加载放在 registry 创建之后、第一次快照之前。即便如此，也要保证：如果加载之前已经有 `record` 进来（例如某个 Sidecar 抢先上报），加载**只补齐内存里没有的 session**，不能覆盖已有条目。加载出来的条目 `generation = 0`，你的分析认可。加载本身是一次同步读，可以放在启动流程里，但不能在 manager 锁内读文件。

### B3. 等待回复和生成中要能区分
方案里 waiting 用 `--accent-warm` 脉冲点，running 用 `--warning` 橙色脉冲点，两者都是橙色系的闪烁点，并排看时很难区分。要求二选一：waiting 改成**不闪烁**的实心点，或者换一个明显不同的 token。另外，时间栏的"待回复"文字保留。在报告里说明你选了哪种，并附截图。

### B4. App 不能因为任意会话的活动变化而整体重渲染
方案要在 `App.tsx` 里读 `useSessionActivity()` 来做"停留在当前会话时自动 acknowledge"。`useSessionActivity` 返回的是**全部会话**的 Map，任何会话的活动变化都会让整个 App 重渲染。要求：
- 只订阅当前会话的活动值，例如给 projection 加一个按 sessionId 选择的 `useSyncExternalStore` 选择器（如 `useSessionActivityOf(sessionId)`），或者把这段逻辑放进一个很小的独立组件，参照 `react_stability_rules.md`。
- acknowledge 的触发条件：当前会话不是 pending，并且它的活动值是 `completed` / `error`；或者刚切进这个会话。重复触发要无害（acknowledge 本身是幂等的）。
- 补测试：停留在当前会话时，它变成 completed 会被 acknowledge；其他会话变化时，App 不会重渲染（至少断言 acknowledge 不会被其他会话触发）。

### B5. 文档与命令改名
- `cmd_acknowledge_session_error` → `cmd_acknowledge_session_result`：全仓只能留下新名字（包括 Rust 测试、Renderer、mock）。改完用 `rg` 确认旧名字为零，并把结果贴进报告。
- 更新 `session_architecture.md` §6.5，写明：结果类状态的 owner、文件位置、写盘不在锁内、上限，以及"重启清空运行类状态"。

### B6. 范围和验证
- 改动只能在方案列出的 11 个文件，加上测试文件。如果为 B4 新增一个小 hook 或组件，可以放在 `useSessionActivity.ts` 或侧栏附近，在报告里说明。
- Rust：`cargo test`（session_activity 和 manager 相关）、`cargo clippy`（工具链以 `rust-toolchain.toml` 为准，**不要**做无关的格式化）。
- Renderer：新增和相关的测试、typecheck、lint（依赖检查仍为 17 条基线警告）。至少有一条 GlobalSidebar 测试在修复前失败，并贴出失败输出。
- Rust 改动和 Renderer 改动可以分两个提交，文档单独提交。

## 阶段 B 交付
代码推送到本分支，报告写入 `specs/handoff/sidebar_session_status/stage-b.md`：使用回报模板，逐条对应 B1–B6，命令输出贴原文。推送后停下。
