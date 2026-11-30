## 阶段 C 回报

- **本地 HEAD / 分支**：`33cebbb1b`（C1 对齐修复 `a408e9659` + 桌面端视觉重叠修复 `33cebbb1b`；本报告与截图将单独提交） / `feat/sidebar-session-status`
- **做了什么**：
  1. 修复 C1：将 `SessionRow` 的状态圆点槽位从打开会话的 `<button>` 内移至 `SessionRow` 根容器（`relative`）下绝对定位 `-left-[15px] top-1/2 -translate-y-1/2 h-4 w-4`，与 `WorkspaceRow` 图标列（`16–32px`、中心 `24px`）精确对齐，并恢复 `SessionRow` 左内边距为 `pl-3`（提交 `a408e9659`）。
  2. 桌面端实测中发现 hover 时右侧两按钮浮层（`☆` + `...`）会与 `• 后台` 徽章或标题末尾重叠、且已收藏常驻时星标右侧留白，遂将 `...` 移到星标左侧，并在 hover / focus-within / menuOpen / 已收藏时为时间列预留 `pr-8`，彻底消除重叠与右侧空洞（提交 `33cebbb1b`）。
  3. 在真实 Tauri 桌面端（`tauri:dev`）逐条实测 S1–S11 与 B3 `waiting_for_user`，截取 9 张独立截图并计算 MD5，记录 IM 会话观察结果，测完清理全部测试会话与临时文件。

---

### C1 对齐实测核验
- 在真实 Tauri 桌面端通过 WebView2 CDP 读取 `getBoundingClientRect()`：
  - `WorkspaceRow`（`llua`）项目图标：`left = 24.0px`, `right = 40.0px`, `width = 16.0px`（中心 `32.0px`）
  - `SessionRow` 状态圆点槽位：`left = 23.8px`, `right = 39.8px`, `width = 16.0px`（中心 `31.8px`，0.2px 差异来自 Windows 125% DPI 下的 `1px` 分支线亚像素取整）
- 分支竖线、hover 背景圆角、键盘 focus ring 均保持完整，标题水平位置与改动前一致且不随圆点出现/消失跳动。视觉效果见 `stage-c/s3-c1-running-align.png`、`stage-c/s6-error-red.png`、`stage-c/s9-dark-theme.png`。

---

### 改动文件列表
- **C1 对齐修复提交 `a408e9659`**（`fix(sidebar): align session status dot slot with workspace icon column`）：
  - `src/renderer/components/global-sidebar/GlobalSidebar.tsx`
  - `src/renderer/components/global-sidebar/GlobalSidebar.test.tsx`
- **Hover 重叠视觉修复提交 `33cebbb1b`**（`fix(sidebar): prevent favorite star overlay from overlapping row badges on hover`）：
  - `src/renderer/components/global-sidebar/GlobalSidebar.tsx`
- **阶段 C 报告与截图提交**（单独提交）：
  - `specs/handoff/sidebar_session_status/stage-c.md`
  - `specs/handoff/sidebar_session_status/stage-c/*.png`（共 9 张截图）

- **已推送的分支名**：`feat/sidebar-session-status`

---

### 测试 / lint / typecheck 命令与结果（原文）

在最终代码（`33cebbb1b`）上执行：
```powershell
npx.cmd vitest run --project dom src/renderer/components/global-sidebar/GlobalSidebar.test.tsx
npm.cmd run typecheck
npm.cmd run lint
```
输出：
```text
=== GlobalSidebar.test.tsx ===

 RUN  v3.2.4 C:/Users/fanxi/.gemini/antigravity/scratch/AgenTeam

 ✓  dom  src/renderer/components/global-sidebar/GlobalSidebar.test.tsx (64 tests) 6165ms
   ✓ GlobalSidebar rail flyout > pages 11 sessions as 5 → 10 → 11, exposes every tag, and leaves no icon spacer for a closed session  474ms

 Test Files  1 passed (1)
      Tests  64 passed (64)
   Start at  16:30:13
   Duration  12.70s (transform 1.94s, setup 627ms, collect 3.86s, tests 6.17s, environment 1.47s, prepare 152ms)

=== typecheck ===

> agenteam@0.7.3 pretypecheck
> node scripts/verify-agent-network-protocol.mjs && node scripts/patch-codemirror-view.mjs --check && node scripts/patch-react-virtuoso.mjs --check && node scripts/patch-tauri-events.mjs --check

Verified AgentNet protocol 1.2.0: 240dc3b654ab221db2904ba41dcf68d61d04492d6b3a10c370c59609c926720a

> agenteam@0.7.3 typecheck
> tsc --noEmit

=== lint ===

> agenteam@0.7.3 lint
> eslint . --cache --cache-location .eslintcache --max-warnings=0 && npm run lint:deps && npm run verify:agent-docs

> agenteam@0.7.3 lint:deps
> depcruise --config .dependency-cruiser.cjs src

x 17 dependency violations (0 errors, 17 warnings). 2419 modules, 9722 dependencies cruised.

> agenteam@0.7.3 verify:agent-docs
> node --test scripts/doc-links.test.mjs && node scripts/verify-agent-docs.mjs

✔ finds broken inline, reference and image links with source locations (9.3806ms)
✔ resolves encoded relative paths and ignores code examples and external scopes (5.0482ms)
✔ reports malformed URL escapes instead of crashing the audit (2.3564ms)
✔ uses the first reference definition, matching Markdown rendering (3.0672ms)
ℹ tests 4
ℹ suites 0
ℹ pass 4
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 223.4193
Agent docs verified: CLAUDE.md 131 lines / 13728 bytes; 39 routed docs exist; local file links checked in 58 documents.
```

---

### 手动验收结果（真实 Tauri 桌面端 S1–S11）

| # | 操作 | 结果 | 实测记录与对应截图 |
|---|---|---|---|
| S1 | hover 未收藏会话并点击星标 | **通过** | hover 显现空心星标且与 `...`、标题无重叠（`s1-star-hover.png`）；点击后变实心并贴右常驻（`s1-star-favorited.png`），**未打开会话**（停留在 Launcher），切到"只看收藏"可见该会话 |
| S2 | 再点一次星标 | **通过** | 取消收藏，`aria-pressed="false"`，移开鼠标并失焦后星标 `opacity` 恢复为 `0`（仅 hover 显示） |
| S3 | 在会话 A 发消息后切到首页 | **通过** | 行最左侧出现橙色闪烁圆点，与 `llua` 项目图标左对齐（23.8px vs 24.0px，`s3-c1-running-align.png`） |
| S4 | 会话 A 正常完成 | **通过** | 圆点变为实心绿点（`s4-completed-green.png`） |
| S5 | 点开会话 A | **通过** | 绿点立即消失（`activity: "idle"`） |
| S6 | 让会话 D 触发真实 API 400 失败且不停留 | **通过** | 图标列显示实心红点，时间栏正常显示 `16:25` 无多余 `AlertIcon`（`s6-error-red.png`） |
| S7 | 停留在当前会话等待其完成 | **通过** | 完成后不留绿点（`activity: "idle"`） |
| S8 | 生成中点击"停止" | **通过** | 停止后切离，不显示任何结果圆点（`activity: "idle"`） |
| S9 | 深色主题下检查各状态颜色 | **通过** | 切至"夜间模式"后红点（失败）、橙点（运行中）、绿点（完成）对比清晰可辨（`s9-dark-theme.png`），随后恢复"跟随系统" |
| S10 | 会话 C（绿点）与会话 D（红点）未点开，完全退出并重启 App | **通过** | 重启前（`s10-before-restart.png`）：D 红点、E 橙点、C 绿点；重启后（`s10-after-restart.png`）：D 仍为红点、C 仍为绿点、E 运行中橙点已清空；点开 C 后绿点消失且 `~/.agenteam/session_activity_results.json` 立即移除 C |
| S11 | 对带持久化红点的会话 D 执行侧栏删除 | **通过** | 删除无报错，会话 D 消失且 `session_activity_results.json` 立即移除 D（`03351493-...`） |
| B3 | 触发 `waiting_for_user`（`AskUserQuestion`）并切离 | **通过** | 图标列显示不闪烁的暖色实心点，时间栏保留 `"待确认"` 徽章（`b3-waiting-dot.png`） |

#### 截图清单与 MD5
（均裁剪至 `llua` 测试项目区域，未截入用户真实会话标题；仅含 `llua` 项目名与本次临时创建的测试会话标题。）

| 文件路径 | MD5 | 大小 | 说明 |
|---|---|---|---|
| `stage-c/b3-waiting-dot.png` | `4e8fac4ff58a6fe664f7d0fced5f44d7` | 4714 B | B3：`waiting_for_user` 不闪烁实心点 + `"待确认"` 徽章 |
| `stage-c/s1-star-hover.png` | `9f1808ca8c878c3215cc34ed6a652390` | 4207 B | S1：hover 未收藏会话显示 `...` + 空心星标（无重叠） |
| `stage-c/s1-star-favorited.png` | `5e951102db4950e77144f941dd2c4d86` | 3977 B | S1：收藏后移开鼠标，实心星标贴右常驻且不打开会话 |
| `stage-c/s3-c1-running-align.png` | `03eac414714224a9149343e5faf571d8` | 4606 B | S3 + C1：生成中橙色闪烁点与 `llua` 图标垂直对齐 |
| `stage-c/s4-completed-green.png` | `c5181fcd4315311fec2eeeb9e535e607` | 4158 B | S4：正常完成后变为实心绿点 |
| `stage-c/s6-error-red.png` | `17693c02bbc3caf93e1beb27f030bdf7` | 9192 B | S6 + C1：红点（失败）/ 橙点（运行中）/ 绿点（完成）同框对齐，时间栏无 `AlertIcon` |
| `stage-c/s9-dark-theme.png` | `cae7f8bea358e2327a6ee1e8cbc2c02a` | 8840 B | S9：深色主题下红/橙/绿三色圆点清晰可辨 |
| `stage-c/s10-before-restart.png` | `387ddfbe65c87c29c99f60f74e6197b5` | 9005 B | S10：完全退出前状态（D 红点、E 橙点、C 绿点） |
| `stage-c/s10-after-restart.png` | `0d9a89fc6ec5aa24f956639481e8ae75` | 8191 B | S10：重启后状态（D 红点与 C 绿点保留，E 橙点已清空） |

---

### IM / 聊天机器人会话绿点观察记录
- 检查本机 `~/.agenteam/sessions.json`（共 26 条会话）：全部为 `origin.kind = desktop`（launcher_input / floating_ball / task_center / unknown）与 `origin.kind = automation`（task_run），**本机当前没有已接入的 QQ / 微信等 IM 会话**（`im_bots/` 仅有空目录，未产生实际 IM 会话），因此本次桌面端未能实测真实 IM 会话的并发绿点数量。
- 按现有代码路径推断：IM / 机器人会话若走同一 Sidecar 回合生命周期上报 `ActivityReport::Complete`，每次回复完成后都会在侧栏产生绿点并持久化，若用户长期只在手机端回复而不在桌面端逐个点开，侧栏里可能会累积多个绿点；是否需要按 `origin` 排除 IM 会话留给用户和 Claude 后续评估（本次未改代码）。

---

### 已知限制（供最终合并说明参考）
1. **异步写盘窗口**：结果状态持久化通过后台线程串行原子落盘；如果在结果出现或点开会话后的极短时间内强退 App，最后一次变化可能尚未落盘（重启后可能少一个点，或多一个已看过的点）。
2. **批量删除路径**：除 `cmd_delete_session_if_unowned` 外，其他批量删除会话的路径不主动清理 `session_activity_results.json`，由 200 条上限按 `updated_at_ms` 淘汰兜底；已删除会话不会在侧栏显示，无可见影响。
3. **测试过程中额外观察**：若一个 `pending-tab-*` 在尚未 materialize 成真实 `sessionId` 前就被切走并在后台完成，可能会在 `session_activity_results.json` 中留下一个 `pending-tab-*` 条目（不会在侧栏显示，同样由 200 条上限兜底）。

---

### 测试数据清理与环境恢复
- 已在侧栏删除本次创建的全部 3 个测试会话（`八大行星特点介绍`、`测试错误红点D：回复1`、`测试失败红点E`），`llua` 项目已恢复至仅含原有 1 条会话的状态。
- 已删除测试产生的临时文件 `C:\Users\fanxi\.agenteam\projects\llua\stage_c_tmp.txt`。
- 外观模式已恢复为原配置 `跟随系统`，代理与模型供应商配置均保持原样；本地 `tauri:dev` 进程已全部退出。

### 偏离方案之处或不确定点
- 为修复真实桌面端发现的 hover 按钮浮层与徽章重叠问题，在 `GlobalSidebar.tsx` 中将 `...` 移到收藏星标左侧并为时间列增加 hover `pr-8`（独立提交 `33cebbb1b`）。

### 需要 Claude 裁决的问题
- 无；等待 Claude 审查阶段 C 与最终收尾。
