# 对话界面三处细节优化（2026-12-02）

> 分工：Claude 负责规划和检查（写本文、审查 diff 和交付报告）；Gemini 负责执行和本地验收（写代码、跑测试、在桌面 App 里实际看效果）。
> 合并到 `main`、推 tag、发布须用户明确授权；验收通过只表示可以申请合并。
> 开工前读根目录 `CLAUDE.md`、`specs/DESIGN.md` §4–§7、`specs/tech_docs/react_stability_rules.md`。
> 用户的参考截图在项目线程里：图一（报错条）、图二（Claude 网页左侧刻度条 + 底部圆形向下箭头）、图三（现在的问题目录）。

## 0. 范围与红线

三项都是纯 Renderer 改动，不新增状态 owner、通信模式或 Sidecar 接口。

- 分支：`feat/chat-ui-polish`，基于最新 `main`。三项可以分三个提交。
- 只动列出的文件和它们的测试；如果确实要改其他文件，在交付报告里说明原因。
- 滚动只有一个 owner：所有"跳转"都走 `useChatScrollController` 已有的 `scrollToBottom` / `handleNavigateToQuery`，**不要**直接写 `scroller.scrollTop`，也不要新建第二个滚动容器（DESIGN §6）。
- 颜色、阴影只用现有 CSS 变量（`--paper-elevated`、`--line`、`--ink-*`、`--accent` 等），深浅两套主题都要看。动效时长用 `--duration-fast` / `--duration-normal`（DESIGN §7）。
- 新文案进 `src/renderer/i18n/locales/{zh-CN,en-US}/chat.json`，中英文都加。
- 不 suppress lint；不跳过或删除已有测试。

## 1. Q1 报错条："AI 调用失败"与"重新发送"同行对齐

**位置**：`src/renderer/pages/Chat.tsx`，`{agentError && (() => { ... })()}` 这段（约 6588–6680 行）。

**现状问题**：

- 外层 `flex items-start`，左侧警告图标靠 `mt-0.5` 硬对齐；正文是 `text-xs`，而右侧"重新发送"按钮是 `text-sm` + `py-0.5`，图标按钮又是 `h-3.5`。三种行高混在一起，`items-start` 下各自贴顶，视觉上左右不在一条线上（图一）。

**要求**：

1. 单行报错时，警告图标、标题 + 正文、右侧按钮组（助理诊断、重新发送、关闭）**垂直居中在同一条线上**。
2. 正文换成多行时（长报错或出现"图片过大"提示），图标和右侧按钮组**对齐第一行**，不跟着整个块垂直居中跑到中间。
3. 右侧按钮组和正文之间保持固定间距，按钮不能被长文本挤换行、挤变形。

**建议做法**（可调整，结果满足上面三条即可）：

- 统一一个行高：整条用 `text-xs leading-5`，"重新发送"按钮也改成 `text-xs leading-5`（或保持 `text-sm` 但把按钮高度固定为 `h-5` 并 `items-center`）。
- 图标容器和按钮组都用 `h-5 flex items-center`，外层保留 `items-start`，这样单行时自然对齐，多行时对齐首行；去掉 `mt-0.5` 这类魔法偏移。
- 正文 `min-w-0 flex-1 break-words`。

**测试**：如果 `Chat` 已有报错条相关的 dom 测试就补断言（按钮组和标题在同一行容器内、存在 `h-5`/`items-center` 等结构）；没有的话本项以截图验收为主，不强求新测试。

## 2. Q2 回到底部的悬浮按钮

**位置**：`src/renderer/pages/Chat.tsx`（`MessageList` 与输入框之间的容器）、`src/renderer/hooks/useChatScrollController.ts`、`src/renderer/hooks/useVirtuosoScroll.ts`；按钮本身建议新建 `src/renderer/components/chat/ScrollToBottomButton.tsx`。

**行为**：

1. 用户向上滚动、离开底部超过一定距离后，在消息区底部、输入框上方**水平居中**出现一个圆形按钮，里面是向下箭头（参考图二红框）。回到底部后按钮消失。
2. 点击后平滑滚到最新一条，并恢复自动跟随（即调用已有的 `scrollToBottom('smooth')`，它会把 `followEnabledRef` 置为 `'force'`）。
3. 正在生成回复（`isLoading`）且用户在上面看历史时，按钮照样显示；可选：生成中给按钮加一个不打扰的小圆点或细环提示"下面有新内容"，不要做无限闪烁动画。
4. 出现 / 消失用 opacity + 小幅 translateY，时长 `--duration-normal`。
5. 有 `aria-label`（中文"回到底部"/英文"Scroll to bottom"），可键盘聚焦。

**状态来源**：

- `MessageList` 已经把 Virtuoso 的 `atBottomStateChange` 接到 `handleAtBottomChange`（`atBottomThreshold={50}`）。在 `useChatScrollController` 里增加一个 React state，比如 `isAwayFromBottom`，在 `handleViewportAtBottomChange` 里更新并随返回值暴露给 `Chat.tsx`。
- 注意 `useVirtuosoScroll.handleAtBottomChange` 的注释：这个回调描述的是几何状态，不代表用户意图。**只用它决定按钮显隐，不要用它改 `followEnabledRef`。**
- 50px 阈值对按钮来说太敏感（流式输出时底部会抖）。要么在显隐上加一层判断（例如距底部超过约一屏的 1/3 或 200px 才显示），要么加一个短延迟去抖；两者选一，写在交付报告里。
- state 只在布尔值变化时 set，避免流式输出时每帧重渲染（`react_stability_rules.md`）。

**测试**：

- `ScrollToBottomButton` 的 dom 测试：`visible=false` 时不可点击 / 不在可访问树中，`visible=true` 时点击调用回调。
- `useChatScrollController` 或其现有测试里补一条：at-bottom 从 true → false → true 时暴露的状态正确，且不改变 `followEnabledRef`。

## 3. Q3 问题目录改成刻度条导航

**位置**：`src/renderer/components/chat/QueryNavigator.tsx` 与 `QueryNavigator.test.tsx`；挂载点在 `Chat.tsx` 约 6693 行。

**现状**：右侧一列短横线，鼠标移上去后整列展开成 `w-72` 的大卡片，每行都是单行截断的完整列表（图三）。用户觉得不够美观。

**目标效果**（参考图二左侧）：

1. **常态**：消息区左侧边缘一列细刻度线（每个提问一根）。当前视口所在的提问刻度更长、颜色更深；其余是浅色短刻度。刻度列很窄，不遮挡正文。
2. **悬停刻度列**：在刻度旁弹出一列文字预览。
   - **未被鼠标指向的提问：简略显示**，单行、较短（约 12–16 个汉字后省略），浅色、小字号。
   - **鼠标正指向的那一条：展开显示更多字数**，最多 3–4 行（约 80–120 字），深色、常规字号，可带一层浅底色卡片突出（参考图二那张悬浮卡片：首行加粗作为标题，后面是更多内容）。
   - 鼠标在刻度列 / 预览列上**上下滑动**时，"展开的那一条"跟着鼠标移动，像在刻度上拖动一样；从一条移到下一条要平滑，不能整列跳动。
3. **滚轮**：问题很多、超出刻度列高度时，在刻度列上滚动滚轮可以滚动这列（沿用现在 `listRef` 的虚拟化思路：只渲染可见范围附近的行）。
4. **点击**：点击任意一条（刻度或文字）跳到对应提问，走已有的 `onNavigateToQuery`。
5. 鼠标离开后收起，回到常态的细刻度。
6. 少于 `MIN_QUERIES`（3）条时不显示，和现在一样。

**位置选择**：按用户参考放在**消息区左侧**（贴着对话列左边缘，而不是窗口左侧，避免和全局侧栏重叠）。窄窗口（< `md`）继续隐藏。如果左侧和工作区面板、文件树等有冲突，先停下来截图问用户，不要自行改回右侧。

**实现要点**：

- 保留现有可复用的部分：`createQuerySelector`（提取用户提问、过滤 system-reminder 和本地命令输出）、IntersectionObserver + MutationObserver 计算当前提问、按行虚拟化、Tab 键导航。这些已有测试覆盖，不要重写。
- 展开态的行高会因为"指向项多行"而变化，不能再用固定的 `i * viewport.row` 绝对定位整个列表。建议：
  - 刻度列保持固定行高（虚拟化、滚动都按它算）；
  - 文字预览列与刻度行一一对齐，未指向项单行；指向项的完整内容用一个**独立的浮层卡片**画在该行旁边（绝对定位，`top` 对齐指向行，必要时上下夹紧不出框），而不是撑高这一行。这样列表不会因为指向项变化而整体位移，也就满足"平滑、不跳动"。
- 简略文字的截断用 CSS（`truncate` + 固定 `max-width`），不要按字数切字符串；指向项多行用 `line-clamp-4`。
- 预览文字用纯文本，不渲染 Markdown；去掉首尾空白和多余换行。
- 键盘：Tab / Shift+Tab 在条目间移动时，聚焦项等同于"指向项"，同样显示展开卡片。
- `aria-hidden` / `tabIndex` 的处理沿用现有逻辑：收起时不可聚焦。

**测试**（更新 `QueryNavigator.test.tsx`）：

- 现有用例（提问提取、system-reminder 过滤、少于 3 条不显示、虚拟化挂载范围、Tab 导航）继续通过；需要改断言的写明原因。
- 新增：悬停展开后，指向项显示完整预览（或其前 N 字），非指向项只渲染简略文本；移到另一项后，展开内容随之切换；点击调用 `onNavigateToQuery`。

## 4. 验证与交付

- 本机：`npm run typecheck`、`npm run lint`、相关 vitest（`QueryNavigator.test.tsx`、新增按钮测试、滚动控制器测试、受影响的 `Chat.*.test.tsx`）。命令以 `package.json` 为准。
- 真机（桌面 App，深色 + 浅色主题，宽窗 + 接近 `md` 断点的窄窗）各截一张图：
  1. 单行报错条、多行报错条（可以用断网或无效 key 触发）；
  2. 上滑后出现的回到底部按钮，点击后回到底部且继续跟随流式输出；
  3. 刻度条常态、悬停时的简略列表 + 展开项、滚轮滚动长列表、点击跳转。
- 交付报告写在 `specs/handoff/chat_ui_polish/delivery.md`：改了哪些文件、做了哪些取舍（尤其是 Q2 的阈值 / 去抖选择、Q3 的浮层方案）、命令尾部输出、截图。未能验证的项写"未验证"。
- 交付后由 Claude 检查：审查 diff、复跑相关测试、对照截图逐条核对本文的要求，结论写在 `specs/handoff/chat_ui_polish/acceptance.md`。检查发现的问题退回 Gemini 修改。
- 推送分支或开 PR 之前先问用户。
- 遇到以下情况先停下来问用户，不要自行取舍：本文要求与代码现状冲突；刻度条放在左侧和其他面板冲突；需要改动 `MessageList` 滚动状态机（`followEnabledRef`、force/grace 逻辑）本身。
