# 订阅额度

> 显示 Claude、Codex 订阅各额度窗口（5 小时、每周、按模型）的使用率和重置时间，并在额度紧张时提醒。读数来自厂商随对话返回的事件，以及通过当前会话已在运行的 Runtime 主动读取（不调用模型、不自行持有厂商凭据）。

## 1. Owner 与数据流

| 事实 | Owner | 存放 |
|---|---|---|
| 每个"订阅 × 窗口"最近一次读数 | Rust `subscription_quota` | `~/.agenteam/usage/subscription-quota.json`（原子写） |
| 厂商事件到读数的转换、严重程度、排序、过期判定 | `src/shared/subscriptionQuota.ts`（纯函数，Node 与 Renderer 共用） | 无 |
| 额度标记、面板、提醒 | Renderer `SubscriptionQuotaIndicator` | 无 |

```text
Builtin SDK rate_limit_event ─┐
Claude Code rate_limit_event ─┼─ Session Sidecar：转换为读数，相同读数不重发
Codex account/rateLimits ─────┘        │  POST /api/subscription-quota/report（内部令牌）
                                       ▼
                       Rust 存储：每个窗口只保留最新读数并落盘
                                       │  subscription-quota:changed 事件 / cmd_subscription_quota_state
                                       ▼
                       Renderer：输入框旁额度标记、悬停面板、紧张提醒
```

Sidecar 每个会话一个、生命周期短，所以读数由常驻的 Rust 进程统一保存和推送；Rust 只做存储和字段校验，展示规则只在共享 TS 模块里定义一份。

## 2. 读数来源

| 来源 | 事件 | 字段换算 |
|---|---|---|
| 内置 SDK（Claude 订阅） | `rate_limit_event.rate_limit_info` | `utilization` 是 0–1 小数（已用生产日志核实），乘 100；`resetsAt` 是秒；状态 `allowed / allowed_warning / rejected` |
| Claude Code Runtime | 同一事件（stream-json） | 同上 |
| Codex（托管或系统 CLI） | `account/rateLimits/updated` 的 `rateLimits` | `primary / secondary` 窗口：`usedPercent` 0–100（可超过 100），`windowDurationMins`，`resetsAt` 是秒；见 codex-rs `app-server-protocol` v2 `RateLimitSnapshot` |

- 内置 SDK 只在本会话没有第三方 Provider env（或为 `anthropic-sub`）时上报；SDK 本身也只对 claude.ai 订阅登录发送该事件。
- Claude Code 的 `rate_limit_event` 每次额度变化都会发送，**不代表请求被拒**。以前它被映射成 warn 日志「Rate limited by API」并显示在聊天日志面板，现在只作为额度读数；只有出现 `rejected` 时才记 warn 日志。
- Codex 没有逐窗口状态，只有使用率达到 100% 才视为 `rejected`。
- 不支持的来源（Antigravity、API key 类 Provider）不显示额度；Antigravity 的 ACP 协议没有额度接口。

## 3. 不变量

1. **只通过活着的会话读取。** 主动读取只走当前会话已有的 Runtime：Claude 的 SDK/CLI `get_usage` 控制请求（`/usage` 同源，实验性接口），Codex 的 `account/rateLimits/read`。AgenTeam 自己不直连厂商接口、不读取登录凭据，也不为查额度启动 CLI；没有活着的会话或接口不存在时静默退回被动读数。
1a. **读取时机与节流。** 额度卡片打开时立即读一次、开着时每 60 秒一次，每轮对话结束读一次；Sidecar 内同一订阅最多 60 秒读一次，并发请求共用一次读取（`subscription-quota-refresh.ts`，`POST /api/subscription-quota/refresh`）。读到的数据仍走同一上报通道，由 Rust 存储保存并推送。Claude 会话首轮对话前 CLI 没有额度数据（`rate_limits: null`），视为暂无可读。
2. **每个窗口只保留最新读数。** 乱序到达的旧读数不覆盖新读数；与当前相同的读数不算变化，不推送、不写盘。
3. **校验后才保存。** 未知 Provider、来源或状态，非法窗口名，非有限或越界的使用率，都整条丢弃。
4. **过期读数不当成满额。** 窗口已过重置时间的读数显示为"已重置，等待新读数"，排序时排在最后。
5. **不自动切换 Provider。** 提醒里的「切换模型」只打开模型菜单，由用户选择；与 Session 固化 Provider、不自动回落的规则一致。
6. **上报不影响对话。** 上报失败只会让面板晚一些更新；下次厂商事件到来时会重试同一读数。

## 4. 展示

- **统一单环指示器**：在输入框底栏模型选择器左侧以唯一一个无底色单环整合展示订阅额度与上下文（`ContextUsageIndicator`）：外环自动抓取当前会话订阅（builtin + `anthropic-sub`、Claude Code Runtime 或 Codex 订阅）最紧张窗口的使用率，达到 80% 或 warning 变黄，达到 95% 或被拒变红；中心点表示当前会话上下文状态；无订阅额度时外环退化为上下文进度。
- **白底悬浮卡**：悬停或点击单环打开 312px 白底卡片。上区展示当前会话上下文占用及「压缩」入口，下区只展示当前会话所用订阅按最紧张排序的各窗口进度条、使用率、重置倒计时与「换模型」入口；不展示其它订阅的额度。
- **零打扰**：输入框上方不再弹出独立的额度提醒胶囊，避免与 Todo / Agents 状态条冲突或重复打扰。

## 5. 测试

- `src-tauri/src/subscription_quota.rs`：保留最新读数、忽略旧读数和重复读数；非法读数被丢弃；重启后读数恢复，损坏文件按空状态处理。
- `src/shared/subscriptionQuota.test.ts`：Claude 与 Codex 事件换算；严重程度、过期判定和排序；会话到订阅的映射。
- `src/server/subscription-quota-reporter.unit.test.ts`：相同读数不重发；发送失败后下次重试。
- `src/server/runtimes/subscription-quota-events.unit.test.ts`：Claude Code 事件不再变成 warn 日志；Codex 快照不再被丢弃。
- `src/renderer/components/SubscriptionQuotaIndicator.test.tsx`：标记只显示本会话订阅；面板排序、重置时间和读取时间；提醒的阈值、切换模型、关闭与升级后重新出现。
