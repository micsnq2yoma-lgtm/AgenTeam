## 阶段 A 回报

- **本地 HEAD / 分支**：`8ad21b295`（在 `d05455b57` 基础上仅新增 1 个测试修复提交，本文档与截图单独提交） / `fix/composer-plus-menu-project`
- **做了什么**：
  1. 拉取 `origin/claude/compassionate-planck-48pty4`（`d05455b57`）并新建工作分支 `fix/composer-plus-menu-project`，审读 `3a1205efc` 的改动及 `specs/handoff/composer_plus_menu/HANDOFF.md`。
  2. **修复前必败核验**：临时将 `SimpleChatInput.tsx` 检出至基线 `35ee035c6` 运行新增用例 `offers 创建项目 in the plus menu only on the Launcher`，确认 `launcher mode` 通过、`chat mode` 失败，随后立即恢复 `SimpleChatInput.tsx` 至 `HEAD`。
  3. **运行自动化套件发现 1 条既有用例需适配新语义**：`src/renderer/components/SimpleChatInput.send.test.tsx:597` 原有 `opens the 新建项目 panel from the + menu` 用例调用 `renderInput()` 未指定 `mode`（默认 `chat` 模式），在 `3a1205efc` 有意隐藏对话页“创建项目”后失败。按第 6 节规则未修改 `SimpleChatInput.tsx`，仅将该测试改为 `renderInput({ mode: 'launcher' })` 并单独提交（`8ad21b295`）。
  4. 重跑第 5.1 节全部 6 个测试文件、`npm.cmd run typecheck`、`npm.cmd run lint`，全部通过。
  5. 在真实 Tauri 桌面端（`npm.cmd run tauri:dev`，连接真实 Sidecar）逐条实测 **P1–P5**，截取 P1、P2 展开“+”菜单的两张独立截图至 `specs/handoff/composer_plus_menu/stage-a/` 并核对 MD5，未新建任何真实项目，测完已关闭开发模式桌面端。

- **结论**：
  - `3a1205efc` 功能实现完全正确，未发现功能缺陷；仅需同步适配 1 条既有单测的渲染模式（已完成并独立提交 `8ad21b295`）。
  - 全部自动化测试（6 文件 119 条）、`typecheck`、`lint`（含 `depcruise` 17 条基线警告无新增）以及桌面端实测 **P1–P5 全部通过**。

- **改动文件列表（如有修测试）**：
  - 测试修复提交 `8ad21b295`（`test(chat-input): render launcher mode when testing create-project plus-menu action`）：
    - `src/renderer/components/SimpleChatInput.send.test.tsx`（第 597 行：`renderInput()` → `renderInput({ mode: 'launcher' })`）
  - 协作文档与截图（单独提交，不混入代码提交）：
    - `specs/handoff/composer_plus_menu/stage-a.md`
    - `specs/handoff/composer_plus_menu/stage-a/p1-chat-plus-menu.png`
    - `specs/handoff/composer_plus_menu/stage-a/p2-launcher-plus-menu.png`

- **diff 或已推送的分支名**：
  - 已推送分支：`origin/fix/composer-plus-menu-project`
  - 测试小修提交：`8ad21b295`

- **测试 / lint / typecheck 命令与结果（贴原文）**：

  1. **修复前必败核验（`35ee035c6` 源码 + `3a1205efc` 测试）**：
     命令：`npx.cmd vitest run --project dom src/renderer/components/SimpleChatInput.send.test.tsx -t "offers 创建项目"`
     ```text
      FAIL   dom  src/renderer/components/SimpleChatInput.send.test.tsx > SimpleChatInput send paths > offers 创建项目 in the plus menu only on the Launcher (chat mode)
     Error: expect(element).not.toBeInTheDocument()

     expected document not to contain element, found <button
       class="flex w-full items-center gap-2 px-3 py-2 text-sm text-[var(--ink-muted)] hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
       data-composer-create-project="true"
       type="button"
     >
       ...
       创建项目
     </button> instead
      ❯ src/renderer/components/SimpleChatInput.send.test.tsx:572:66
         570|       expect(screen.getByRole('button', { name: '创建项目' })).toBeInTheDo…
         571|     } else {
         572|       expect(screen.queryByRole('button', { name: '创建项目' })).not.toBeI…
            |                                                                  ^

      Test Files  1 failed (1)
           Tests  1 failed | 1 passed | 78 skipped (80)
     PRE_FIX_EXIT_CODE=1
     ```

  2. **修复后 6 个测试文件（在 `8ad21b295` 上实跑）**：
     命令：
     ```text
     npx.cmd vitest run --project dom src/renderer/components/SimpleChatInput.send.test.tsx src/renderer/components/SimpleChatInput.draft.test.tsx src/renderer/App.composerDraft.test.tsx src/renderer/App.projectNewTask.test.tsx src/renderer/pages/Launcher.runtimeSelection.dom.test.tsx src/renderer/components/launcher/BrandSection.test.tsx
     ```
     输出摘要原文：
     ```text
      ✓  dom  src/renderer/components/launcher/BrandSection.test.tsx (12 tests) 505ms
      ✓  dom  src/renderer/components/SimpleChatInput.draft.test.tsx (9 tests) 564ms
      ✓  dom  src/renderer/components/SimpleChatInput.send.test.tsx (80 tests) 8080ms

      Test Files  6 passed (6)
           Tests  119 passed (119)
        Start at  13:55:03
        Duration  13.04s
     ```

  3. **`npm.cmd run typecheck`**：
     ```text
     > agenteam@0.7.3 pretypecheck
     > node scripts/verify-agent-network-protocol.mjs && node scripts/patch-codemirror-view.mjs --check && node scripts/patch-react-virtuoso.mjs --check && node scripts/patch-tauri-events.mjs --check

     Verified AgentNet protocol 1.2.0: 240dc3b654ab221db2904ba41dcf68d61d04492d6b3a10c370c59609c926720a

     > agenteam@0.7.3 typecheck
     > tsc --noEmit
     (exit code 0, 0 errors)
     ```

  4. **`npm.cmd run lint`**：
     ```text
     > agenteam@0.7.3 lint
     > eslint . --cache --cache-location .eslintcache --max-warnings=0 && npm run lint:deps && npm run verify:agent-docs

     > agenteam@0.7.3 lint:deps
     > depcruise --config .dependency-cruiser.cjs src

     x 17 dependency violations (0 errors, 17 warnings). 2418 modules, 9716 dependencies cruised.

     > agenteam@0.7.3 verify:agent-docs
     > node --test scripts/doc-links.test.mjs && node scripts/verify-agent-docs.mjs

     ℹ tests 4
     ℹ pass 4
     ℹ fail 0
     Agent docs verified: CLAUDE.md 131 lines / 13728 bytes; 39 routed docs exist; local file links checked in 58 documents.
     ```

- **手动验收结果（真实 Tauri 桌面端，P1–P5）**：

| # | 操作 | 期望 | 结果 | 截图 & MD5 |
|---|---|---|---|---|
| P1 | 打开 `Mino` 项目的历史会话对话页（只读），折叠侧边栏后点输入框左下角“+” | 菜单项仅包含：`上传文件`、`选文件夹`、`使用技能`、`定时任务`；**没有“创建项目”** | **通过** | [P1 对话页“+”菜单](./stage-a/p1-chat-plus-menu.png) (`c39948e9fdac3226d38cdd9b86fced67`) |
| P2 | 点侧边栏“创建新任务”回到首页，点输入框“+”；点击“创建项目”后按 Esc 取消 | 菜单项为：`创建项目`、`上传文件`、`选文件夹`、`使用技能`、`定时任务`（第一项为“创建项目”）；点击后“新建项目”面板正常打开并已取消（未新建真实项目） | **通过** | [P2 首页“+”菜单](./stage-a/p2-launcher-plus-menu.png) (`49d99d64d8532c2f6f4b3f8128312c34`) |
| P3 | 在项目对话页里依次点击“+”菜单中的“使用技能”、“上传文件”、“选文件夹” | “使用技能”正常插入 `/` 并唤起技能菜单（测完已清空）；“上传文件”与“选文件夹”均正常关闭菜单并触发对应选择流程（原生文件选择器已 Esc 取消） | **通过** | — |
| P4 | 点击侧边栏“项目管理”旁的“+”按钮 | “新建项目”面板正常打开，随后 Esc 取消（回归） | **通过** | — |
| P5 | 首页切到“知识库”模式再切回“对话”模式，点输入框“+” | 菜单第一项仍为“创建项目”（回归） | **通过** | — |

  - **截图 MD5 核验**：`p1-chat-plus-menu.png` (`c39948e9fdac3226d38cdd9b86fced67`) 与 `p2-launcher-plus-menu.png` (`49d99d64d8532c2f6f4b3f8128312c34`) 独立截取、MD5 互异；两张截图均已折叠侧边栏项目树，未暴露历史会话列表、API Key 或令牌。

- **偏离方案之处或不确定点**：
  - 无偏离；已按第 6 节规则仅修复 1 条既有用例（`SimpleChatInput.send.test.tsx:597`）并单独提交 `8ad21b295`，未修改 `SimpleChatInput.tsx`。
- **需要 Claude 裁决的问题**：
  - 无；全部自动化验证与 P1–P5 桌面端验收均已通过并推送至 `fix/composer-plus-menu-project`，现停下等待 Claude 审查（未合并，未开 PR）。
