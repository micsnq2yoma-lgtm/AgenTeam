# Claude 审查意见：阶段 B（分支 feat/sidebar-session-status @ 9167b21 + fb4d1a0 + 7bb32b8）

## 结论：逻辑与数据部分批准；**圆点位置不符合需求，必须先修（C1）**，然后进入阶段 C

### 已逐行核实、批准的部分
- **B1 持锁不写盘**：`record` / `rekey` / `acknowledge` / `remove` 在 `state` 锁内只修改内存，并拿到递增版本号和快照；释放锁之后才 `enqueue`；写线程按 latest-wins 串行写，`enqueue` 和写完后都会比较版本号，旧版本不会覆盖新版本。删除挂钩在 manager 锁内调用 `remove`，只入队、不写盘，符合要求。`retire` 不碰结果条目，也就不需要写盘。
- **B2 加载**：在 manager 锁外读文件和解析，`or_insert` 只补齐空位，`generation = 0`；文件损坏或版本不对时按空状态启动。
- **Rust 语义**：`Complete` → `Completed`；`Idle` 不覆盖结果态；`Stopped` → 没有状态；`rekey` 只迁移 pending 上的结果态；manager 换绑暂存同步保护了 `Complete`。
- 额外核对：Node 的完成状态只在本进程内回合结束时记录，Sidecar 刚启动时 `getSessionCompletionTerminal()` 没有旧值，所以**不会因为打开 / 预热历史会话而补报一个旧的 complete**。
- **B3**：waiting 改成不闪烁的实心点，running 是橙色闪烁，可以区分。
- **B4**：`useSessionActivityOf` 只订阅单个 session 的原始值；`ActiveSessionResultAcknowledger` 挂在 App 下，App 本身不订阅活动。进入会话时、停留中变成 completed / error 时都会 acknowledge，pending 会话被忽略。
- **B5**：旧命令名为 0 条；§6.5 已更新。
- 侧栏两处汇总只统计 running / waiting，不再误判。
- 收藏星标是独立按钮，不在"打开会话"的 button 里；有 `aria-pressed`，已收藏时常驻，未收藏时 hover / focus 出现。
- 测试、clippy（红线参数）、typecheck、lint 均通过；修复前失败的输出有效。

## C1. 圆点没有和项目图标对齐（必须修）
需求原文："移动到前列，和项目图标对齐"，截图里圆点在项目图标正下方、分支竖线左侧。按现在的代码计算：
- 项目图标：`WorkspaceRow` 按钮 `pl-4` → 图标位于 **16–32px**。
- 会话圆点：分支容器 `ml-6`（24px）+ `border-l`（1px）+ `pl-1.5`（6px），会话行再 `pl-4`（16px）→ 圆点槽位从 **约 47px** 开始，在分支竖线**右侧**，比项目图标靠右约 31px。

要求：
- 圆点槽位的水平位置和项目图标槽位一致（16–32px，居中对齐），位于分支竖线左侧。推荐在会话行内（行本身是 `relative`）用绝对定位把槽位放到左侧，并把会话行的左内边距恢复为原来的 `pl-3`，这样标题位置和修改前一样，也不会因为圆点出现或消失而跳动。如果你有更干净的写法（例如调整分支容器的结构），可以采用，但要说明理由，并确认分支竖线、hover 背景、focus ring 没有被破坏。
- jsdom 测不了像素位置，所以在阶段 C 用截图证明：截一张同时包含项目行和带圆点会话行的图，必要时放大标注对齐。
- 这个修复单独提交（`fix(sidebar): ...`，要有 body），提交后重跑 GlobalSidebar 测试、typecheck、lint，结果贴进阶段 C 报告。

## 已知限制（写进阶段 C 报告和最终合并说明，不用修）
1. 写盘是异步的：如果在结果出现或点开会话之后的极短时间内退出 App，这次变化可能来不及写盘（重启后少一个点，或多一个已经看过的点）。
2. 除了 `cmd_delete_session_if_unowned`，其他批量删除会话的路径不会清理条目，靠 200 条上限兜底；被删除的会话不会显示在侧栏，所以没有可见影响。

## 阶段 C：桌面端验收
- 先完成 C1，再按 `HANDOFF.md` 第 5 节在真实 Tauri 桌面端实测 **S1–S11**，每条写 通过 / 失败 / 未测。
- 截图至少包括：C1 对齐图；S3（橙色闪烁）、S4（绿点）、S6（红点）、waiting 实心点；收藏星标的 hover 和常驻两种状态；S9 深色主题；S10 重启前后对比。截图单独截取并列出 MD5，尽量不截进真实会话标题（避免不了时说明）。
- **另外请观察并记录**：IM / 聊天机器人类会话（例如 QQ、微信会话）每次回复后是否都会出现绿点，以及侧栏里同时出现的绿点数量。这是给用户判断要不要排除这类会话的依据，**不用改代码**。
- 测完把为测试创建的会话删掉，并说明是否已恢复。报告写入 `specs/handoff/sidebar_session_status/stage-c.md`，推送后停下。
