# 交接：项目对话页的"+"菜单移除"创建项目"

> **Gemini 每次开工前：先 `git pull` 你的工作分支，再读本文件第一节"当前状态与下一步"，照着做。** Claude 每次审查后都会更新这一节，并在 `reviews/` 下写审查意见。用户给你的指令可能只有一句"继续"。

## 当前状态与下一步

| 项目 | 内容 |
|---|---|
| 当前阶段 | **阶段 A：自动化验证 + 桌面端验收**（代码已由 Claude 写好，**还没有运行过任何测试**） |
| 你要做的 | 1. 从分支 `claude/compassionate-planck-48pty4` 新建工作分支 `fix/composer-plus-menu-project`。<br>2. 审读第 3 节的改动，跑第 5.1 节的命令。<br>3. 在真实 Tauri 桌面端实测第 5.2 节的 P1–P5，截图放到 `stage-a/` 并列出 MD5。<br>4. 报告写入 `specs/handoff/composer_plus_menu/stage-a.md`。 |
| 停止点 | 推送后停下，等待 Claude 审查；不要合并、不要开 PR |
| 用户已定 | 首页的"+"菜单保留"创建项目"；只在项目对话页里移除 |

阶段报告都放在本目录（`stage-<x>.md`），Claude 的审查意见放在 `reviews/stage-<x>.md`。本目录只用于协作，合并时不进入 main（Claude 收尾时只挑功能提交）。

---

## 0. 协作分工
| 角色 | 负责 | 不负责 |
|---|---|---|
| Claude（规划 / 检查） | 写了这次的代码；定验收标准、审查报告、裁决、最终合并 | Claude 的环境只有 Node 22（项目要求 ≥ 24.14），下载 Node 24 被安全策略拦下，**所以没能跑测试**；也不能在用户本机运行 App |
| Gemini（执行 / 本地验收） | 跑自动化验证、桌面端实测、按模板回报；测试失败时按第 6 节处理 | 不自行扩大范围 |

流程：**A 验证 + 验收 →（如有问题）B 修复 → Claude 合并**。

## 1. 问题
用户截图：在项目"日常项目"的对话页里点输入框左下角的"+"，菜单第一项是"创建项目"。对话页本来就在某个项目里，这一项不该出现。首页（还没选定项目）的"+"菜单应保留它。

## 2. 基线
- main `35ee035`
- 功能提交 `3a1205e`（`fix(chat-input): hide create-project from the plus menu inside a project chat`），在分支 `claude/compassionate-planck-48pty4` 上，接在 main 之后

## 3. 改动内容（`git show 3a1205e`）
1. `src/renderer/components/chat-input/SimpleChatInput.tsx`：用已有的 `isLauncherMode`（`mode === 'launcher'`）包住"+"菜单里的"创建项目"按钮（`data-composer-create-project`，点击后派发 `CUSTOM_EVENTS.OPEN_NEW_PROJECT`），并更新了注释。其他菜单项（上传文件、选文件夹、使用技能、定时任务）不变。
2. `src/renderer/components/SimpleChatInput.send.test.tsx`：新增参数化用例 `offers 创建项目 in the plus menu only on the Launcher (%s mode)`。打开"+"菜单后，launcher 模式能找到"创建项目"按钮，chat 模式找不到；两种模式都断言"上传文件"存在，证明菜单确实打开了。写法照抄同文件里 `keeps the scheduled-task action inside the animated plus menu` 用例。

**Claude 确认过的范围**：`SimpleChatInput` 只在 `components/launcher/BrandSection.tsx`（`mode="launcher"`）和 `pages/Chat.tsx`（默认 chat 模式）两处使用；Chat 页都属于某个项目，所以不会有其他入口误删这一项。`OPEN_NEW_PROJECT` 事件的监听方（`App.tsx` 约 3564 行）没有改，侧边栏"项目管理"旁的"+"等其他创建项目入口不受影响。

## 4. 必读
`CLAUDE.md`；改 UI 时读 `specs/DESIGN.md` 中输入框相关章节（只需确认这次没有破坏菜单的排序和样式约定）。

## 5. 验收标准
### 5.1 自动化（命令以 `package.json` 为准，Windows 下用 `npx.cmd` / `npm.cmd`）
1. **修复前失败**：在 main `35ee035` 上单独加上这条新用例（或者 checkout 出 `3a1205e` 的测试文件、配合 main 的源码）跑一次，确认 chat 模式那条失败；把失败输出贴进报告。做完恢复，不要提交这个临时状态。
2. 修复后：`npx vitest run --project dom src/renderer/components/SimpleChatInput.send.test.tsx`，同时跑 `src/renderer/components/SimpleChatInput.draft.test.tsx`、`src/renderer/App.composerDraft.test.tsx`、`src/renderer/App.projectNewTask.test.tsx`、`src/renderer/pages/Launcher.runtimeSelection.dom.test.tsx`、`src/renderer/components/launcher/BrandSection.test.tsx`。
3. `npm run typecheck`、`npm run lint`（含依赖检查，应仍为 17 条基线警告）。

### 5.2 手动（真实 Tauri 桌面端）
| # | 操作 | 期望 |
|---|---|---|
| P1 | 打开任意项目的对话页（新任务或历史会话），点输入框"+" | 菜单只有：上传文件、选文件夹、使用技能、定时任务（定时任务按现有条件显示）；**没有"创建项目"** |
| P2 | 回到首页（侧边栏"创建新任务"），点输入框"+" | 第一项仍是"创建项目"，点击后打开新建项目面板 |
| P3 | 项目对话页里，"+"中的上传文件、选文件夹、使用技能各点一次 | 功能正常（回归） |
| P4 | 侧边栏"项目管理"旁的"+" | 仍能新建项目（回归） |
| P5 | 首页停在"知识库"模式再切回"对话"，点"+" | 仍有"创建项目"（回归） |

截图要求：P1、P2 各截一张"+"菜单展开的图。每张截图单独截取，列出 MD5，确认互不相同；尽量不要截进真实会话标题，避免不了时在报告里说明。测试中不要新建真实项目，P2 只需确认面板能打开然后取消；如果确实建了，测完删掉并说明。

## 6. 测试失败时
- 新增用例失败：先判断是测试写法问题（例如按钮的可访问名称和断言不一致）还是功能问题。**只修测试写法时**可以直接修，单独提交（`test(chat-input): ...`，要有 body），在报告里说明原因。功能本身有问题时停下回报，不要改 `SimpleChatInput.tsx`。
- 既有用例失败：先在 main `35ee035` 上跑同一条用例，确认是不是基线就失败，把结论写进报告；不要为了让它通过去修改无关代码。

## 7. 回报模板
```
## 阶段 X 回报
- 本地 HEAD / 分支：
- 做了什么：
- 结论：
- 改动文件列表（如有修测试）：
- diff 或已推送的分支名：
- 测试 / lint / typecheck 命令与结果（贴原文，失败也照实贴）：
- 手动验收结果（P1–P5 逐条写 通过 / 失败 / 未测，附截图路径和 MD5）：
- 偏离方案之处或不确定点：
- 需要 Claude 裁决的问题：
```

## 8. Git 约定
- 在 `fix/composer-plus-menu-project` 上工作，不在 main 上提交，不开 PR，不合并。
- 提交时逐个列出文件，禁止 `git add -A` / `git add .`；Commit 使用 Conventional Commits，并附上非空 body。
- 文档、截图和代码修改分开提交。
