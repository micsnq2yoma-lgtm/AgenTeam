# 阶段 B2 审查（feat/agent-meeting-rebased @ d9f2bdee，报告 stage-b2.md @ 626e0bbf）

结论：**接到最新 main 的部分通过；Tab 接线有 2 处必须修（E1、E2），2 处小改（E3、E4）。** 修完后停下等待复审。

## 通过的部分
- 新分支基于 main `d2e62b40`，5 个提交，不含 `specs/handoff/` 文件，可以直接合并。
- 4 个功能提交 cherry-pick 后无语义漂移；allowlist 冲突按要求手工叠加，`AGENTS.md: 2` 保留。
- 共享规则 `isSessionVisible` 开头排除 `sessionKind === 'meeting'`，侧栏 / 总览 / 历史下拉统一生效，有测试。
- 侧栏入口用 Lucide `MessageCircleIcon`，无说明文字。
- `ensureMeetingSession` 服务端有 in-flight 去重，连点不会建出两个会议室。
- typecheck、完整 lint 通过；`lint:deps` 17 条警告与 main 基线一致（main 上每个 `features/*/tabContract.ts` 本来就是纯类型孤儿，不是本次引入）。
- vitest unit 228 / DOM 163、cargo search / visibility / transcript 全部通过。

## 必须修

### E1 会议 Tab 关闭时漏掉 SSE 代理释放，且运行中的助理回合会被直接掐断
`App.tsx` 里会议的 `afterDetach` 只调用 `releaseTabSession`。对比 Chat 的 `createChatTabLifecycle`（`features/chat/tabLifecycle.ts`）：
- 没有 `stopSseProxy(tab.id)`：会议 Tab 由 `TabProvider` 建立 SSE 代理，关闭后代理不释放，每开关一次泄漏一条。
- 没有 `startBackgroundCompletion`：会议助理正在回答时关掉 Tab，`releaseTabSession` 可能让 Sidecar 停掉，回合中断。

要求：**直接复用 Chat 的会话 Tab 生命周期**（`createChatTabLifecycle` 或抽出的同一 helper），不要手写第二份。`prepareClose` 里和文件编辑相关的部分如不适用可以省略，但 SSE 释放、后台完成、owner 释放三步的顺序必须与 Chat 一致。补测试：关闭会议 Tab 会调用 `stopSseProxy` 和 `releaseTabSession`；助理运行中关闭会走后台完成。

### E2 智能体回复在助理流式输出期间到达，会打断助理的流
`TabProvider.tsx` 的 `message-create` 分支：只要存在 `streamingMessageRef.current`，**任何**新消息都会先把正在流式输出的消息移入历史并 `setStreamingMessage(null)`，然后才判断 `meetingMeta`。而且当 `previous.transcriptState === undefined` 时，这条流式消息不会写入历史，直接丢掉。

会议里这种情况是常态：@ 助理的同时 @ 了其他智能体，或者助理回答期间有之前派出去的回复回来（A4 明确允许这种交错）。结果是助理后续的 `text-append` 不再走流式快路径，界面上回答可能卡住、丢字或状态错乱。

要求：
- `meetingMeta.kind === 'agent-reply'` 的消息，以及会议里只记录不触发回合的用户消息，**直接写入历史，不结束、不替换当前的流式消息**。
- 普通 Chat 的现有行为一字不改。
- 补 DOM 测试：助理流式输出中，到达一条 agent-reply → 助理的流式消息仍在、后续 text-append 继续累加、agent-reply 出现在历史里；以及普通 Chat 下新消息仍会结束上一条流（回归保护）。

## 小改

### E3 打开会议失败没有任何提示
`handleOpenMeeting` 失败只 `console.error`，用户点了没反应。按 UI 文案红线，失败属于"必要报错"，用现有 toast 给一句极简提示即可。

### E4 跳转目标会话的来源标记
`handleOpenMeetingTargetSession` 打开目标会话时来源写的是 `'global_sidebar'`，埋点会被误算成侧栏点击。如果来源枚举里有更合适的值就用它；没有的话说明理由保留现状，不要为此新增埋点类型。

## 验证要求
- typecheck、完整 `npm run lint`、`lint:deps`（与 main 基线对比）、会议相关全部 vitest、Chat / TabProvider 既有测试，贴原文。
- E1、E2 各至少一条修复前失败的测试，贴修复前失败输出。
- 修复单独提交到 `feat/agent-meeting-rebased`，报告追加到 `stage-b2.md`，推送后停下。

---

## 复审（feat/agent-meeting-rebased @ 67541e62）

结论：**E1–E4 全部通过，阶段 B2 完成。** 是否做阶段 C（桌面端验收）由用户决定。

- **E1**：新增 `createMeetingTabLifecycle`，内部直接调用 Chat 的 `detachChatTabResources`，关闭顺序与 Chat 一致（后台完成 → 断开 SSE → 释放 owner，失败回落 legacy stop），没有另写一份。测试覆盖顺序和回落。读 App.tsx 源码断言接线的那条测试偏脆弱，可以接受。
- **E2**：`agent-reply` 和 `user-message` 两类会议消息在清空流式消息之前就直接写入历史并返回，不再打断助理输出。普通 Chat 的路径没变（原先多加的 `meetingMeta` 条件也撤掉了）。DOM 测试覆盖：流式中先后到达 agent-reply 和 user-message，助理流式消息仍在、`text-append` 继续累加成 "Part 1 + Part 2"；普通 Chat 新消息仍会结束上一条流。
- **E3**：打开失败时显示 `appChrome.meetingOpenFailed` toast，中英文案都有。
- **E4**：来源枚举里没有更合适的值，保留 `global_sidebar`，不新增埋点类型。接受。
- 修复前失败输出已贴（生命周期 3 条、DOM 1 条）；修复后 typecheck、完整 lint 通过，`lint:deps` 17 条与 main 基线一致，相关 vitest 全部通过。
- main 之后新增的 `4b2e0478`（popout 先挂 sidecar 再挂 TabProvider）只改 popout 两个文件，与本分支无重叠。

已知限制（写进合并说明）：
1. 本机投递出错时只显示"失败"，不区分"可能已送达"。
2. 每次 @ 会议助理都会在会议记录里追加一条隐藏上下文，记录文件会逐渐变大。
3. 会议内的用户消息走专用分支，不支持图片附件预览（会议输入框本来就不支持图片）。
