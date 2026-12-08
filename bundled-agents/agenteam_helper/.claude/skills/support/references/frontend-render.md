# 前端 Render、桌宠与悬浮窗诊断

使用场景：白屏、整页渲染错误、某面板打开就崩，或桌面宠物/悬浮窗打不开、卡在“正在连接 Mino”、无法对话。

小助理与悬浮入口的正常定位先读 `/agenteam-docs/references/agents-channels.md`。

## 主窗口 Render

- `AppErrorBoundary` 位于 React 根附近，任意组件 render 抛错都可能切成整页错误。
- 发布包组件栈通常压缩；`at t` / `at Dn` 只能作关联证据，不能当根因定位。
- 白屏/稳定 render crash 通常是产品 Bug，不要用重置 Provider/MCP 掩盖。
- 长文本流式卡顿与 render exception 分开：当前 Markdown 稳定前缀按块缓存，布局估算只重算变化行；巨大单个代码块/首次挂载仍有成本。记录消息形态、长度、是否 streaming、是否能滚动及首个错误，不把所有卡顿都归给网络或历史保存。

```bash
agenteam status --json
agenteam version
rg -n "\\[AppErrorBoundary\\]|\\[REACT\\] \\[ERROR\\]|Cannot read properties|Minified React error|render" ./logs/unified-*.log | node .claude/skills/support/scripts/redact-log-output.mjs | tail -100
rg '\[boot\]' ./logs/unified-*.log | node .claude/skills/support/scripts/redact-log-output.mjs | tail -5
```

补齐：崩溃前最后动作、是否稳定复现、一个 Workspace/Session/消息还是全局、最近是否切换 Runtime/安装插件/打开媒体或历史。

## 报告要点

- version、OS、boot 与窗口 label
- 原始 error、最后动作、最小复现
- 主窗口是否正常；ball/companion 哪一层可见
- `[fb-session]` 首个失败 stage 或 AppErrorBoundary 首个异常
- 是否关联特定 Workspace/Session/message/attachment

不要把压缩组件名、一次 timeout 或后续连锁错误写成已确认根因。
