# 跨 Runtime 切换模型时在原对话框接续

> 状态：已实施（第 6 节四项均按建议确认）。现行规范见 `specs/tech_docs/session_architecture.md` §2.5。
> 与提案的差异：搜索命中前段时打开链尾，不额外滚动定位到该段；删除链尾时直接连带删除前段，不再单独询问（前段已从列表折叠，单独保留只会成为孤儿）；确认框未加「旧会话有进行中的 Goal / Task」提示，旧会话仍按 Rust owner 裁决继续运行。

## 1. 现象与根因

在 Chat 里把模型从一个 Runtime 切到另一个 Runtime（内置 Claude Agent SDK ↔ Claude Code CLI ↔ Codex ↔ Antigravity，或 Codex 托管 ↔ 系统 CLI），即使选择「保留上下文」，也会**新开一个标签页**、出现一个看起来全新的智能体对话；原对话留在旧标签页。

同一 Runtime 内换模型 / 换服务商已经是原地切换（ISS-002 Phase 3A，`Chat.tsx` `handleProviderChange`），不受影响。

跨 Runtime 必须换 Session 的原因是既有不变量，不是 bug：

| 约束 | 出处 |
|---|---|
| 已有 Session 的 `runtimeBinding` 是执行权威，出生后不改写 | `session_architecture.md` §2 |
| 一个 Session Sidecar 只跑一个 Runtime adapter | `ARCHITECTURE.md` |
| 外部 Runtime 的上下文在各自原生 thread / session（Codex thread、Claude Code JSONL），不可互相 resume | `session_architecture.md` §6.2 |

当前「保留上下文」的实现（`confirmProviderSwitch(keepContext)`）：新建目标 Runtime 的 Session → `onForkSession` 打开**新标签页** → 自动发送一条「请继续」消息，附带 `provider-handoff` system-reminder，让新模型用 `agenteam session get <旧 id>` 去读旧对话。

问题在体验层：
1. 换了标签页，用户眼前的对话"消失"了；
2. 新标签页是空的，只有一条用户没打过的"继续"消息；
3. 侧栏多出一条会话，看起来是两个智能体；
4. 新模型要先调用工具读历史才能回答，第一轮慢且费 token。

## 2. 目标

- 切换后**留在同一个标签页**，原来的对话内容仍然可见，下方接着聊；
- 新模型拿到之前的上下文，不需要用户做任何额外操作；
- 侧栏里仍然是**一条**对话；
- 不改写已有 Session 的 Runtime 身份，不新增进程类型。

## 3. 方案对比

| | A. 同标签页 + 会话接续链（推荐） | B. 单个 Session 内切换 Runtime |
|---|---|---|
| 执行层 | 仍新建目标 Runtime 的 Session（不变量不动） | 同一 Session id 下替换 Runtime，`runtimeBinding` 变为按分段记录 |
| 用户看到的 | 同一标签页、旧历史在上方、一条侧栏记录 | 同左 |
| 改动面 | 出生参数 + 一个只读 metadata 字段 + Renderer 展示 + 侧栏派生 | SidecarManager 跨 Runtime replacement、transcript 分段、Rewind/Fork/Retry 跨段语义、Task/Goal/IM 对 Runtime 身份的假设全部要改 |
| 风险 | 低；旧 Session 原样保留 | 高；推翻 §2 的执行权威模型 |

B 的用户体验与 A 几乎相同，却要重写 Session 核心语义，**不建议**。下文只展开 A。

## 4. 方案 A 设计

### 4.1 接续关系（唯一新增事实）

新 Session 出生时写入只读字段：

```ts
continuationOf?: {
  sessionId: string;      // 前一个 Session
  runtime: RuntimeType;   // 前一段的 Runtime / 模型，供分隔条展示
  model?: string;
  at: string;             // ISO 时间
}
```

| 事实 | Owner | 规则 |
|---|---|---|
| `continuationOf` | 新 Session 的 `SessionStore`，经现有出生 snapshot（`createSession` → prepare/commit）写入 | 出生时一次写入，之后不可修改；Fork 不继承 |
| 旧 Session 的一切 | 旧 Session 自己 | **不写任何回指字段**；"被接续"由新 Session 的 `continuationOf` 派生 |
| 链的展示与侧栏折叠 | Renderer 投影 | 只读派生，不回写 |

不新增 owner、进程或通信模式；和已有的 `forkOrigin` 同类（来源关联），语义不同（Fork 是分叉，接续是同一对话换引擎往下走）。

### 4.2 同一标签页切换

`confirmProviderSwitch(keepContext = true)` 改为：

1. 照旧创建目标 Runtime 的 Session（带 `continuationOf`）；
2. **不再调用 `onForkSession` 开新标签页**，而是经 App 现有的 canonical 打开路径（`onOpenSession` 的 jump 语义）让**当前标签页**改为显示新 Session；Tab owner 的转移与释放沿用"同一 Tab 切换到独立新建 Session"的既有流程（`session_architecture.md` §4.4），旧 Sidecar 在新投影提交后释放；
3. IM 渠道绑定沿用 `transferBindingToForkedSession` 迁到新 Session。

不选「保留上下文」时行为不变（仍可新开干净会话）。

### 4.3 展示：旧历史在上方，只读

Tab 打开带 `continuationOf` 的 Session 时：

- 先渲染前序 Session 的历史（经 Global Sidecar 只读读取，与已下线 DSH 会话的只读查看同一路径，不启动旧 Session 的 Sidecar），再渲染当前 Session；
- 两段之间一条分隔线：`已切换到 Codex · gpt-5`（只有这一行，无说明文字）；
- 链可以多级（A→B→C），向上滚动时按需逐段加载，最多 10 段；
- 前序段的消息**只读**：不显示 Retry / Rewind / 编辑；Fork 按钮如保留，作用于前序 Session 本身（打开新标签页），不影响当前链。

### 4.4 上下文交接

1. **不再自动发送"请继续"**。切换后输入框保持用户原来的草稿；用户发出的**下一条真实消息**携带 `provider-handoff` reminder（与现在相同的 typed primary context，Retry 可重组）；
2. reminder 内**直接附带前序对话的有界摘录**：最近若干轮用户 / 助手正文（工具结果只留标题），上限约 24k 字符，从尾部向前截取；更早的内容仍提示用 `agenteam session get <id> --before …` 翻页。第一轮通常不必再调工具；
3. 摘录由 Node 侧在 admission 时从前序 Session 的产品 transcript 生成（只读），不写入任何一方的历史；用户可见的仍只是他自己打的那句话。

待发送的交接意图（"下一条消息要带 handoff"）是**新 Session 的出生参数**，在首个被接纳的 turn 消费后失效，不另存状态。

### 4.5 侧栏、搜索与再切换

- 侧栏只显示链尾；被某个 Session 的 `continuationOf` 指向的会话折叠不显示（派生）。链尾标题沿用前一段标题；链尾出生必须重绑既有 `EmployeeRecord`（`activeSessionId` ← 链尾，前段 → `archivedSessionIds`），employee 层不得把 continuation 提升为新员工；
- 搜索仍能命中前序 Session 的内容，点开时打开**链尾**并滚动定位到对应段；
- 再切换（包括切回原来的 Runtime）一律在链尾追加新的一段，不复活旧 Session：旧 Session 的原生上下文缺少中间几段，复活它反而会丢上下文；
- 删除链尾时提示是否一并删除整条链；单独删除前序段时，链尾分隔线显示"前一段已删除"。

### 4.6 不变的部分

- 每个 Session 的 `runtimeBinding`、原生 thread、Rewind / Fork / Retry 语义都不变，只作用于自己那一段；
- Task、Goal 绑定在原 Session 上的保持不动（切换时若原 Session 有活跃 Goal / single-session Task，确认框里用一行提示"定时任务仍在原会话"）；
- 同一 Runtime 内换模型仍是原地切换，不产生新段。

## 5. 分期与验证

| 阶段 | 内容 | 验证 |
|---|---|---|
| P1 | `continuationOf` 出生字段与 schema；同标签页切换；分隔线 + 前序只读渲染；侧栏折叠 | SessionStore 出生 / Fork 不继承单测；Tab 切换不新增 Tab 的 dom 测试；侧栏派生单测 |
| P2 | handoff 随下一条消息发送 + 有界摘录 | reminder 组装单测（截断、转义、Retry 重组）；外部 Runtime 首轮不调工具的集成测试（fixture） |
| P3 | 搜索定位到链尾、整链删除 | 搜索结果跳转与删除确认测试 |

文档：`session_architecture.md` 增加"接续"一节（与 Fork 并列），`system_reminder_protocol.md` 更新 `provider-handoff` 内容。

## 6. 需要确认

1. 采用方案 A（执行层仍是新 Session，体验上同一对话框接续），不做方案 B？
2. 交接改为**随用户下一条消息**发送，而不是切换时自动发一条"继续"？
3. 侧栏只显示链尾，前序段折叠进同一条对话？
4. 切回原来的 Runtime 时也在链尾追加新段，而不是回到旧 Session？
