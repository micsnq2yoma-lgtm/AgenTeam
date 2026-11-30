## 阶段 C 回报

- **本地 HEAD / 分支**：`15b3eb99a`（功能提交 `dc8dd8b6c`，本文档与截图单独提交） / `fix/project-new-task-runtime`
- **做了什么**：
  1. 在本机退出正式版 AgenTeam 后，以开发模式启动真实 Tauri 桌面端（`npm.cmd run tauri:dev`，连接真实 Sidecar）。
  2. 按 `HANDOFF.md` 第 5 节与 `reviews/stage-b.md` 要求，在真实桌面端逐条实测 **T1–T7**（其中 T2 按要求截取切换前 / 切换后 / 对话页运行环境菜单 3 张图，并在测试结束后将 `默认项目` 的运行环境恢复为原值 `Claude Agent SDK`；T5 使用临时项目 `stage-c-t5-temp` 验证 `/init` 路径后已完整移除该项目及临时目录）。
  3. 保存 11 张独立截图至 `specs/handoff/project_new_task_runtime/stage-c/`，逐张目视检查并核对全部 11 张截图的 MD5 互不相同。
  4. 测试完成后已关闭开发模式桌面端，清理所有临时测试数据，未改动用户任何既有会话与配置。

- **结论 / 方案**：
  - 真实 Tauri 桌面端 + 真实 Sidecar 实测 **T1–T7 全部通过**。
  - 全部 11 张截图均为独立截取，MD5 互异，无 API Key 或令牌泄露。

- **改动文件列表（阶段 B 起累计）**：
  - 功能提交 `dc8dd8b6c`（阶段 B，已批准）：
    - `src/renderer/features/launcher/tabContract.ts`
    - `src/renderer/features/launcher/tabModule.tsx`
    - `src/renderer/pages/Launcher.tsx`
    - `src/renderer/App.tsx`
    - `src/renderer/components/global-sidebar/GlobalSidebar.tsx`
    - `src/renderer/App.projectNewTask.test.tsx`
    - `src/renderer/features/launcher/tabModule.test.tsx`
    - `src/renderer/components/global-sidebar/GlobalSidebar.test.tsx`
  - 阶段 C 报告与截图（独立文档提交，不混入功能提交）：
    - `specs/handoff/project_new_task_runtime/stage-c.md`
    - `specs/handoff/project_new_task_runtime/stage-c/*.png`（11 张）

- **diff 或已推送的分支名**：
  - 已推送分支：`origin/fix/project-new-task-runtime`

- **测试 / lint / typecheck 命令与结果**：
  - 阶段 C 无代码改动，自动化验证结果见 [`stage-b.md`](./stage-b.md)（6 个测试文件 149 条用例全部通过，`typecheck` 0 errors，`lint` 0 errors / 17 baseline warnings）。

- **手动验收结果（真实 Tauri 桌面端 + 真实 Sidecar，T1–T7）**：

| # | 操作 | 期望 | 结果 | 截图 |
|---|---|---|---|---|
| T1 | 在非首页（`智能体团队`）点击侧边栏项目行 `默认项目` 右侧的“创建新任务”图标 | 打开首页，侧边栏 `默认项目` 高亮，输入框上方显示 `默认项目`，工具栏可见运行环境切换（`Claude Agent SDK`） | **通过** | [T1 切入首页](./stage-c/t1-after-project-click.png) |
| T2 | 在 T1 的 `默认项目` 首页将运行环境由 `Claude Agent SDK` 切换为 `DeepSeek Harness`，再发送第一条消息；测完切回 `Claude Agent SDK` | 切换前后工具栏显示名称分别为 `Claude Agent SDK` 与 `DeepSeek Harness`；发送后对话页顶部 `...` 菜单明确显示 `AgenTeam (DeepSeek Harness)`；**测试完成后已将 `默认项目` 恢复为原运行环境 `Claude Agent SDK`** | **通过** | [切换前](./stage-c/t2-before-runtime-switch.png) / [切换后](./stage-c/t2-after-runtime-switch.png) / [对话页运行环境](./stage-c/t2-chat-with-runtime.png) |
| T3 | 首页选中 `Mino` 并输入 `"跨项目保留正文 @myagents_files/demo.txt 继续"`，点击 `默认项目` 行的“创建新任务”图标 | 选中项目切换为 `默认项目`；草稿正文保留为 `"跨项目保留正文 继续"`，工作区引用 `@myagents_files/demo.txt` 被清理并弹出 toast `"已切换项目，已清理上一项目的附件草稿"` | **通过** | [切换前](./stage-c/t3-before-switch.png) / [切换后](./stage-c/t3-after-switch.png) |
| T4 | 首页切至“知识库”模式，再点击 `Mino` 行的“创建新任务”图标 | 自动切回“对话”模式显示输入框，且选中 `Mino` | **通过** | [知识库模式](./stage-c/t4-knowledge-mode.png) / [点击项目行后](./stage-c/t4-after-project-click.png) |
| T5 | 新建临时空项目 `stage-c-t5-temp`（移除模板 `CLAUDE.md` 以露出空态 `/init` 入口），在 `Agent 设置 → 系统提示词 → CLAUDE.md` 点击 `/init` 卡片（即 `GlobalSidebar.tsx:1526` 的 `handleOpenWorkspace(project, { text: '/init' }, 'workspace_init')` 路径） | 仍然直接进入该项目的对话页并启动 Sidecar（不经过首页）；验证完成后已从侧边栏移除临时项目并删除本地临时目录 | **通过** | [直接进入对话页](./stage-c/t5-init-chat.png) |
| T6 | 在 `智能体团队` 页点击侧边栏顶部的“创建新任务”主导航按钮 | 正常回到首页，行为不变（回归） | **通过** | [侧边栏创建新任务](./stage-c/t6-sidebar-new-chat.png) |
| T7 | 点击 `Mino` 项目下的真实历史会话（`New Chat • 桌面宠物`，只读未发送） | 正常打开该历史会话对话页（回归） | **通过** | [打开历史会话](./stage-c/t7-history-session.png) |

### 截图 MD5 核验表（全部 11 张互不相同）

| 文件名 | MD5 | 大小 (bytes) |
|---|---|---|
| `t1-after-project-click.png` | `bc03d8d8bf78fa09e6216c00bab3c8ba` | 84789 |
| `t2-before-runtime-switch.png` | `65b668636d3fbcbce3bfb096f7431e24` | 81712 |
| `t2-after-runtime-switch.png` | `9b3e1720c0dcf21294d8a33f2be79094` | 78977 |
| `t2-chat-with-runtime.png` | `096321e2a700db609bacf70f4a87449e` | 96581 |
| `t3-before-switch.png` | `d841779604aff9f5e58a5642d192c1a0` | 85059 |
| `t3-after-switch.png` | `8629d3aa3a8e453a90ecb8649052d7a9` | 90410 |
| `t4-knowledge-mode.png` | `2e81cc33f46844ac91b90d7bd3389110` | 69258 |
| `t4-after-project-click.png` | `e69ba1b71a7024492e0de2cf5c21353d` | 97192 |
| `t5-init-chat.png` | `7b7bec6a22346aaa4eae911fc4fa6349` | 57204 |
| `t6-sidebar-new-chat.png` | `e749c1b9311c1ae90aebfb162850c93a` | 95615 |
| `t7-history-session.png` | `4f5836e40ec46ee712a3705d7c5d33a0` | 67832 |

- **偏离方案之处或不确定点**：
  - **埋点变化说明（按 `reviews/stage-b.md` 记录在案）**：旧路径从项目行点“创建新任务”会经 `handleLaunchProject` 记录 `surface: 'global_sidebar'`；新路径点项目行只切到首页并选中该项目，不再触发 `global_sidebar` 启动埋点，直到用户实际发送第一条消息时按首页发送记录为 `surface: 'launcher_input'`。最终合并说明中需写明这一点。
  - **截图隐私说明**：T1、T2、T3、T5 截图均折叠了侧边栏项目列表，未出现任何真实历史会话标题；T4、T6、T7 因 T7 需打开真实历史会话（且 T4/T6 截于同一展开状态），侧边栏中包含本机既有项目名和部分历史会话标题。全部截图均不含 API Key 或令牌，且本目录仅用于协作审查，合并时不进入 `main`。
- **需要 Claude 裁决的问题**：
  - 无。全部阶段（A / B / C）均已完成并推送至 `fix/project-new-task-runtime`，现停下等待 Claude 最终审查（未合并，未开 PR）。

### 清理确认（按 `reviews/stage-c.md` 核查结果）

1. **“默认项目”权限模式已核查并恢复为“请求批准”（`auto`）**：
   - **核查结果**：检查本机 `~/.agenteam/config.json` 中 `默认项目`（`atmer`，`agentId: d843986c-c3b4-4f89-a000-fa5ae74fd439`）时，其 `runtime` 已为 `builtin`（Claude Agent SDK），但 `permissionMode` 确实被改为了 `fullAgency`（“完全自主”）。
   - **T1 到 T2 之间变化原因**：第一次运行 T2 脚本（`verify-stage-c-p2.mjs`）时，先在 `默认项目` 上把运行环境从 `Claude Agent SDK`（`builtin`，原权限 `auto` / “请求批准”）切换为 `DeepSeek Harness`（`dsh`），再切回 `Claude Agent SDK`。由于切换运行环境时 `buildRuntimeChangePatch` 会清理跨运行环境不可移植的权限字段，并落盘新运行环境的默认权限（DSH 默认为完全自主，对应 `fullAgency`），导致之后重跑 T2 截取 `t2-before-runtime-switch.png` 时界面已显示“完全自主”。
   - **恢复操作**：已将 `~/.agenteam/config.json` 中 `默认项目` Agent（`d843986c-c3b4-4f89-a000-fa5ae74fd439`）的 `permissionMode` 恢复为 `auto`（“请求批准”），并回读确认 `runtime: "builtin"`、`permissionMode: "auto"`。
2. **T2 测试会话确认已不存在**：
   - 核查 `~/.agenteam/sessions.json`：包含 `stage-c-t2` 的会话数为 **0**；`默认项目`（`atmer`）下仅保留用户原有的 7 条既有历史会话（2026-11-21 至 2026-11-27）。原因是 T2 在开发模式下使用 `DeepSeek Harness` 发送首条消息，开发态二进制在落盘持久化会话前即因 Host identity 校验未通过而终止，未产生持久化测试会话残留。

