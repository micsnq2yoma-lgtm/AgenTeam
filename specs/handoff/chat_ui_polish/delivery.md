# 对话界面三处细节优化 — 交付报告

- **分支**：`feat/chat-ui-polish`（基于 `claude/chat-ui-polish-handoff` / `main` `b9e7ea63e`，已推送到 `origin/feat/chat-ui-polish`）
- **范围**：纯 Renderer 改动（无新增状态 owner、无通信模式/Sidecar 接口改动、无 lint suppress）

---

## 1. 改动文件清单

| 模块 | 文件 | 说明 |
|---|---|---|
| Q1 报错条对齐 | `src/renderer/pages/Chat.tsx` | 统一报错条行高为 `text-xs leading-5`，图标与右侧按钮组使用 `h-5 flex items-center` 并在外层保留 `items-start`；正文加 `min-w-0 flex-1 break-words`，右侧按钮组加 `whitespace-nowrap` 且去掉 `mt-0.5` 偏移 |
| Q2 回到底部按钮 | `src/renderer/hooks/useChatScrollController.ts` | 新增 `isAwayFromBottom` 状态（200px 阈值），仅在布尔值变化时更新，不修改 `followEnabledRef` |
| Q2 回到底部按钮 | `src/renderer/components/chat/ScrollToBottomButton.tsx`（新增） | 圆形回到底部按钮，使用 `ArrowDownIcon`、`--duration-normal` 透明+位移过渡、生成中静态小圆点（无无限闪烁动画）、无障碍属性与键盘聚焦 |
| Q2 回到底部按钮 | `src/renderer/pages/Chat.tsx` | 挂载 `<ScrollToBottomButton />` 于消息区底部、悬浮输入框上方居中（`bottomOffsetPx={inputOverlayHeight + 12}`），点击调用 `scrollToBottom('smooth')` |
| Q2 国际化 | `src/renderer/i18n/locales/zh-CN/chat.json`、`src/renderer/i18n/locales/en-US/chat.json` | 新增 `scrollToBottom`（`"回到底部"` / `"Scroll to bottom"`） |
| Q2 测试 | `src/renderer/components/chat/ScrollToBottomButton.test.tsx`（新增）、`src/renderer/hooks/useChatScrollController.test.tsx` | 覆盖 `visible=false/true` 可访问性与点击、静态流式圆点、`atBottom` `true → false → true` 与 200px 阈值且不改变 `followEnabledRef` |
| Q3 左侧刻度条导航 | `src/renderer/components/chat/QueryNavigator.tsx` | 移至消息区左侧（`left-4`），常态细刻度线（当前项更长更深），悬停展开简略单行列表（CSS `truncate`），指向/聚焦项右侧显示独立绝对定位的 4 行浮层预览卡片（首行加粗），固定行高保持虚拟化与滚轮平滑不跳动 |
| Q3 测试 | `src/renderer/components/chat/QueryNavigator.test.tsx` | 更新位置断言（原 `right-4` 改为 `left-4`，因 Q3 需求改为消息区左侧）；新增悬停展开浮层卡片、切换指向项、点击跳转、键盘聚焦展开用例 |

---

## 2. 关键实现与取舍说明

### Q1：报错条单行居中与多行首行对齐
- 统一采用 `text-xs leading-5`（20px 行高），左侧 `WarningIcon` 与右侧按钮组（助理诊断、`重新发送`、关闭）均包在 `h-5 flex items-center` 中，外层保留 `items-start` 与 `gap-3`。
- 桌面端实测 `getBoundingClientRect()`：单行（高 36.8px）与多行（高 56.8px）下，`iconCenterY = 110.0`、`titleCenterY = 109.6`、`resendCenterY = 110.0`，单行严格同行居中、多行严格对齐首行，按钮不被挤压换行。

### Q2：回到底部按钮的阈值与防抖取舍
- **采用距离阈值（200px）而非纯时间去抖**：
  - 在 `useChatScrollController.ts` 中定义 `AWAY_FROM_BOTTOM_THRESHOLD_PX = 200`。
  - `handleViewportAtBottomChange(atBottom)` 在 `atBottom === true` 时立即隐藏；在 `atBottom === false` 且滚动容器已测量（`scrollHeight > clientHeight`）时，仅当 `scrollHeight - clientHeight - scrollTop >= 200` 才显示；同时在 `onViewportScroll` 中当 `atBottomRef.current === false` 时实时复检 200px 阈值（避免 Virtuoso 在 51px 触发一次 `atBottom=false` 后继续上滑到 250px 不再触发的问题）。
  - 通过 `setAwayState(prev => prev.sessionId === activeSessionId && prev.away === away ? prev : ...)` 保证仅在布尔值或会话切换变化时更新 state，流式输出每帧零重渲染，且无需任何 `eslint-disable` 即可在切换会话时即时复位。
  - `isAwayFromBottom` 完全不触碰 `followEnabledRef`，点击按钮直接调用既有的 `scrollToBottom('smooth')` 恢复 `'force'` 自动跟随。

### Q3：左侧刻度条与独立浮层展开方案
- 保留既有的 `createQuerySelector`（仅追加 `normalizePreviewText` 折叠首尾空白与多余空行）、`IntersectionObserver` + `MutationObserver`、行虚拟化（固定行高 `DEFAULT_ROW_HEIGHT = 34`，与既有 5000 条虚拟化测试一致）和 `Tab` / `Shift+Tab` 键盘导航。
- **独立浮层卡片方案**：
  - 刻度 + 简略单行列表保持固定行高，避免指向项变化导致整列位移；
  - 当前鼠标指向（`hoveredId`）或键盘聚焦（`focusedId`）的条目在列表右侧（`left-full ml-2 w-72`）渲染独立的 `pointer-events-none` 浮层卡片，使用 `line-clamp-4 first-line:font-semibold` 展示纯文本多行预览，并按 `pointedIndex * viewport.row - viewport.top + LIST_PADDING_Y` 计算 `top` 且夹紧在轨道面板高度内。
  - 实测在两条提问间滑动时，列表行 `top` 像素坐标完全不变（`b0TopUnchanged: true, b1TopUnchanged: true`）。
- **窄窗观察**：在 `820px`（接近 `md` 768px 断点）下左侧刻度条可见且与左侧栏无冲突，但在内容区窄于 `max-w-3xl` 时刻度线会贴近正文左边缘（见 `q1-q2-q3-narrow-md.png`）；按文档要求保持 `< md` 隐藏，未擅自调整断点。

---

## 3. 自动化验证输出（原文尾部）

### Vitest（5 个文件 / 91 条测试全部通过）
```text
 ✓  dom  src/renderer/hooks/useVirtuosoScroll.test.tsx (10 tests) 41ms
 ✓  dom  src/renderer/components/chat/ScrollToBottomButton.test.tsx (3 tests) 151ms
 ✓  dom  src/renderer/hooks/useChatScrollController.test.tsx (37 tests) 121ms
 ✓  dom  src/renderer/components/chat/QueryNavigator.test.tsx (8 tests) 162ms
 ✓  dom  src/renderer/pages/Chat.executionSelection.test.tsx (33 tests) 1148ms

 Test Files  5 passed (5)
      Tests  91 passed (91)
```

### Typecheck
```text
> agenteam@0.7.3 pretypecheck
> node scripts/verify-agent-network-protocol.mjs && node scripts/patch-codemirror-view.mjs --check && node scripts/patch-react-virtuoso.mjs --check && node scripts/patch-tauri-events.mjs --check

Verified AgentNet protocol 1.2.0: 240dc3b654ab221db2904ba41dcf68d61d04492d6b3a10c370c59609c926720a

> agenteam@0.7.3 typecheck
> tsc --noEmit
```

### Lint
```text
> agenteam@0.7.3 lint
> eslint . --cache --cache-location .eslintcache --max-warnings=0 && npm run lint:deps && npm run verify:agent-docs

> agenteam@0.7.3 lint:deps
> depcruise --config .dependency-cruiser.cjs src

x 17 dependency violations (0 errors, 17 warnings). 2337 modules, 9345 dependencies cruised.

> agenteam@0.7.3 verify:agent-docs
> node --test scripts/doc-links.test.mjs && node scripts/verify-agent-docs.mjs

ℹ tests 4 / pass 4 / fail 0
Agent docs verified: CLAUDE.md 131 lines / 13728 bytes; 39 routed docs exist; local file links checked in 58 documents.
```

---

## 4. 真机桌面端验收与截图

在真实 Tauri 桌面端（`tauri:dev`）中创建 4–5 轮临时测试会话（位于 `llua` 项目，测试结束后已删除恢复），分别验证浅色/深色主题与宽窗/820px 窄窗：

- **Q1 报错条**：单行浅色、多行浅色、单行深色均验证通过，图标/首行标题/右侧按钮组中心 Y 坐标对齐（`110.0px / 109.6px / 110.0px`）。
- **Q2 回到底部按钮**：上滑超过 200px 后居中出现，点击后平滑回到底部并隐藏，紧接发起第 5 轮流式回复继续自动跟随（`distanceFromBottom: 0`）。
- **Q3 左侧刻度条**：常态细刻度位于消息区左侧无遮挡；悬停显示简略单行 + 右侧 4 行浮层卡片；上下滑动平滑不跳动；点击跳转到对应提问；长列表滚轮虚拟化已由单测（5000 条）覆盖，桌面端长列表超屏滚轮：**未验证**（本次桌面会话共 5 轮提问，未超出 `60vh` 轨道高度）。

### 截图清单与 MD5

| 文件 | MD5 | 大小 | 说明 |
|---|---|---|---|
| `screenshots/q1-error-single-light.png` | `624ef84b2c26b8bb80100e5bc63fb490` | 14861 B | Q1：浅色主题单行报错条同行居中对齐 |
| `screenshots/q1-error-multi-light.png` | `3b8b054a7f35ef61c32540aea809a955` | 23116 B | Q1：浅色主题多行报错条，图标与按钮组对齐首行 |
| `screenshots/q1-error-single-dark.png` | `6824d0795b20e991d57bc1ffb25617fc` | 14769 B | Q1：深色主题单行报错条 |
| `screenshots/q2-scroll-btn-light.png` | `db1b220d0e27e0e1b1b6d05c321ed32f` | 159927 B | Q2：浅色主题上滑后居中出现的回到底部圆形按钮 |
| `screenshots/q3-rail-resting-light.png` | `b3b70741311fc8bdfcd5f9b662bb4ff3` | 161146 B | Q3：浅色主题左侧刻度条常态 |
| `screenshots/q3-rail-hover-card-light.png` | `0ba64aa1f89ef82ccdbbfb1bb4724802` | 203929 B | Q3：浅色主题悬停展开简略列表 + 独立浮层多行预览卡片 |
| `screenshots/q2-q3-dark-theme.png` | `c04dcf1c962f08021a1890b174b42aed` | 188149 B | Q2 + Q3：深色主题下的回到底部按钮与左侧刻度条浮层卡片 |
| `screenshots/q1-q2-q3-narrow-md.png` | `f86331f081fa9ef591388f8b238312e8` | 84377 B | 接近 `md` 断点的 820px 窄窗下三项同时展示效果 |

### 清理状态
- 临时测试会话已删除，`llua` 已恢复为原有单条会话；外观模式已恢复为 `跟随系统`；本地 `tauri:dev` 已退出。

---

## 5. 修改记录（Claude 复查修订）

针对 Claude 验收结论中的必改项与建议项，在同一分支 `feat/chat-ui-polish` 完成了以下修订：

1. **Q3 必改项 — 容器查询控制刻度条显隐（防窄面板压住正文）**：
   - **选型理由**：选用方案一（按对话内容面板宽度显隐），在 `Chat.tsx` 中 `QueryNavigator` 的定位父容器 `chatContentRef` 上增加命名容器 `@container/chat-content`，将 `QueryNavigator` 外层显隐从视口断点 `hidden md:flex` 改为容器查询 `hidden @[54rem]/chat-content:flex`（`54rem = 48rem + 2×3rem = 864px`，保证 `max-w-3xl` 正文两侧各有至少 `3rem` 留白，刻度条 `16–36px` 与正文左边缘保持 ≥28px 间距，不挤压消息阅读宽度，也不受侧栏宽度或右侧面板模式影响）。
   - `QueryNavigator.test.tsx` 补齐断言：`toHaveClass('left-4', 'hidden', '@[54rem]/chat-content:flex')` 且不包含 `md:flex`。
2. **Q2 可选建议 — 不可滚动短内容不触发闪现**：
   - `useChatScrollController.ts` 的 `syncAwayFromBottom` 在 `el.scrollHeight <= el.clientHeight`（或 `el === null`）时保持 `away = false`，并在 `useChatScrollController.test.tsx` 补充短内容断言。
3. **文档更正**：已将本文顶部"尚未推送"更正为"已推送到 `origin/feat/chat-ui-polish`"。

### 修订后自动化验证（原文尾部）
- Vitest DOM：`5 passed (5)` / `91 passed (91)`（`useVirtuosoScroll.test.tsx` 10、`useChatScrollController.test.tsx` 37、`ScrollToBottomButton.test.tsx` 3、`QueryNavigator.test.tsx` 8、`Chat.executionSelection.test.tsx` 33）
- `npm run typecheck`：`tsc --noEmit` 0 错误
- `npm run lint`：ESLint 0 警告/错误，`depcruise` 保持 17 条基线警告，`verify:agent-docs` 4/4 通过

### 修订后真机桌面端截图与 MD5
| 文件 | MD5 | 大小 | 实测结果 |
|---|---|---|---|
| `screenshots/q3-narrow-820px.png` | `e7cc63f98f67b160bffe012e3bb91323` | 39365 B | 820px 窄窗：`chatContentWidth = 756px`（`< 864px`），刻度条自动隐藏（`display: none`），与正文零重叠 |
| `screenshots/q3-wide-with-workspace-panel.png` | `eac78724921a2b039942a775a2e3eacf` | 91049 B | 1200px 宽窗展开右侧工作区面板：工作区以右侧抽屉展开，`chatContentWidth = 944px`（`>= 864px`），刻度条留在左侧宽留白区，与正文零重叠 |

（修订复测期间在 `llua` 创建的临时 3 轮测试会话已删除恢复，本地 `tauri:dev` 已退出。）

### 第二轮复审修订（隔离 `@container` 避免影响 `position: fixed` 后代）
- **原因**：`container-type: inline-size`（`@container/chat-content`）附带 layout containment，挂在 `chatContentRef` 大容器上会让内部按视口坐标 `position: fixed` 定位的 `SelectionCommentMenu` 产生偏移。
- **改法**：从 `chatContentRef` 移除 `@container/chat-content` 并恢复原 className 与注释；在 `Chat.tsx` 的 `<QueryNavigator />` 挂载处改用专属包装器 `<div className="@container/chat-content pointer-events-none absolute inset-0 z-30">`，仅隔离 `QueryNavigator`，不拦截消息区点击/选中/滚动，也不影响任何 `fixed` 弹层。
- **验证**：
  - 自动化：Vitest DOM 5 个文件 91/91 通过、`npm run typecheck` 0 错误、`npm run lint`（ESLint 0 警告、`depcruise` 17 条基线警告、`verify:agent-docs` 4/4 通过）。
  - 桌面端实测：AI 回复中选中 `"火星表面覆盖着大量富含氧"` 后，`SelectionCommentMenu`（`引用 / 深入讲讲`）紧贴选区上方 6px 出现（`rangeRect.left = 372`, `menuRect.left = 372`, `gapY = 6px`，无偏移）；宽窗下刻度条悬停浮层卡片与点击跳转正常；820px 窄窗下 `chatContentWidth = 756px`，刻度条自动隐藏（`display: none`）；测试会话已清理恢复。
- **新增截图**：
  - `screenshots/selection-comment-menu-position.png`（MD5：`2fd37940c64177374ee827d27069812c`，112359 B）：AI 回复选词后评论菜单紧贴选区显示，同时左侧刻度条正常可见。
