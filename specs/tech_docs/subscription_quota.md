# 订阅额度

> 显示 Claude、Codex 订阅各额度窗口（5 小时、每周、按模型）的使用率和重置时间，并在额度紧张时提醒。读数只来自厂商随对话返回的事件，AgenTeam 不主动查询任何厂商接口。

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
- 不支持的来源（Antigravity、API key 类 Provider）不显示额度。

## 3. 不变量

1. **只用被动读数。** 不调用 `/usage`、`/wham/usage` 等接口，也不在后台运行 CLI 查询额度。
2. **每个窗口只保留最新读数。** 乱序到达的旧读数不覆盖新读数；与当前相同的读数不算变化，不推送、不写盘。
3. **校验后才保存。** 未知 Provider、来源或状态，非法窗口名，非有限或越界的使用率，都整条丢弃。
4. **过期读数不当成满额。** 窗口已过重置时间的读数显示为"已重置，等待新读数"，排序时排在最后。
5. **不自动切换 Provider。** 提醒里的「切换模型」只打开模型菜单，由用户选择；与 Session 固化 Provider、不自动回落的规则一致。
6. **上报不影响对话。** 上报失败只会让面板晚一些更新；下次厂商事件到来时会重试同一读数。

## 4. 展示

- **额度标记**：只在本会话使用 Claude 订阅（builtin + `anthropic-sub`，或 Claude Code Runtime）或 Codex 订阅时显示，内容是最紧张窗口的简称和使用率，例如「5h 62%」。达到 80% 或状态为 warning 时变黄，达到 95% 或被拒时变红。
- **面板**：悬停或点击标记打开。按最紧张排序列出所有订阅及其各窗口的进度条、使用率、重置倒计时和读取时间。
- **提醒卡片**：本会话订阅的最紧张窗口进入 warning 或 critical 时显示在输入框上方，提供「切换模型」和关闭；关闭后，同一窗口升级（warning → critical）或换成另一个窗口最紧张时会再次出现。

## 5. 测试

- `src-tauri/src/subscription_quota.rs`：保留最新读数、忽略旧读数和重复读数；非法读数被丢弃；重启后读数恢复，损坏文件按空状态处理。
- `src/shared/subscriptionQuota.test.ts`：Claude 与 Codex 事件换算；严重程度、过期判定和排序；会话到订阅的映射。
- `src/server/subscription-quota-reporter.unit.test.ts`：相同读数不重发；发送失败后下次重试。
- `src/server/runtimes/subscription-quota-events.unit.test.ts`：Claude Code 事件不再变成 warn 日志；Codex 快照不再被丢弃。
- `src/renderer/components/SubscriptionQuotaIndicator.test.tsx`：标记只显示本会话订阅；面板排序、重置时间和读取时间；提醒的阈值、切换模型、关闭与升级后重新出现。
