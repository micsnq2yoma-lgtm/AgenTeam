# 网络中断后的续跑

断网或限制模式锁定会打断正在进行的工作。本文件规定网络恢复后哪些工作自动续跑、由谁续跑、续跑几次。

## 决策（用户确认）

| 工作 | 网络恢复后 |
|---|---|
| 桌面对话 | 自动续跑一次 |
| Goal | 因锁定而暂停的恢复；用户自己暂停的不动 |
| 定时任务 | 被打断的那次触发再跑一次 |
| IM 渠道、Agent 网络对话 | 不续跑，只发一条系统通知 |

限制模式的锁定条件不放宽：查到的 IP 不对或查不到，仍立即锁定。

## 唯一的分类规则

`network_resume::classify(owners, born_on_desktop)` 是所有网络中断的唯一判定，Rust 持有：

1. Sidecar owner 里有 Task 或 Goal：`Automation`，由 TaskScheduler / SessionGoalManager 自己处理，不按对话续跑。
2. 有 Agent owner（IM、Agent 网络），或 Session 不是在桌面诞生的（`session_visibility::session_born_on_desktop`）：`Channel`，只通知。远端有人在等，不能替他们决定继续。
3. 其余（Tab、Companion、BackgroundCompletion 驱动的桌面会话）：`Desktop`，续跑。

## A：限制模式锁定后重启

**记录**：`egress_shell::retire_business_work` 在停止任何 Sidecar 之前读取 `SessionActivityRegistry`（退役进程会清掉运行状态），取运行中或等待用户的会话按上表分类，再合并 Goal 与 Task 的结果，原子写入 App 数据目录的 `network_resume.json`。

- Goal：`pause_active_for_egress_shutdown` 返回本次暂停的 Goal id。
- Task：`settle_interrupted_firing` 决定如何补跑：
  - Scheduled 保持 Running、派发时间不变，重启后调度器发现已到期，自己再触发；
  - Once 标为 Blocked（TaskStore 重启时本来也会把运行中的一次性任务标为 Blocked），记为 `Rerun`；
  - Recurring 记下这次检查，记为 `RunNow`，后续计划不受影响；
  - 命令 Detector 的激活事件照旧消耗，不补跑，由下一次检测重新判断；手动“立即运行”被打断不补跑。

恢复窗口里再次锁定、或上一份记录还没消费又锁定，记录合并；同一会话只会被续跑或通知其中一种。

**消费**：完整模式启动时，Task 与 Goal 的启动恢复完成后，`network_resume::resume_after_restart` 读取并**先删除**记录（删不掉就不执行，避免下次启动重复），超过 24 小时的记录丢弃，然后：

- Goal：`resume_goal`；
- Task：`RunNow` 用 `trigger_now`，`Rerun` 用 `TaskApplication::rerun_ordinary`；
- 桌面对话：经 `deliver_existing_session_with_resume` 投递 Inbox 事件 `network.resume`（会话已删除则不会重建）；
- `Channel` 会话：合并成一条系统通知，点开跳到第一个会话。

**续跑内容**：Node 的 Inbox drain 把 `network.resume` 渲染为 `buildNetworkResumeReminder()`：隐藏的 `NETWORK_RESUME` 提醒要求模型先核对已完成的步骤（已写文件、已执行命令、工具结果）再继续，避免有副作用的步骤执行两次；可见部分是一行固定文字，让用户知道这一轮是自动发起的。事件只接受 `kind=event`、无回推、目标即投递会话。

## B：没开限制模式，轮次以网络错误结束

SDK 自己的重试用完后，这一轮以 `chat:message-error` 结束。两个适配器的 `broadcast` 经 `notifySessionActivityTransition(event, data)` 把它交给 `session-engine/network-resume.ts`：

1. 错误文本匹配网络故障（ECONNRESET、fetch failed、Connection error 等）才处理；带 HTTP 状态码的（429、401、5xx）是服务商已经应答，不算网络故障。
2. 向 Rust `POST /api/session/network-interrupted`（凭据识别会话）询问：Rust 用同一个 `classify` 判定。`desktop` 才继续；`channel`（IM、Agent 网络）由 Rust 立即发通知、返回不续跑；Task/Goal 沿用自己的失败处理。
3. 每 15 秒经用户代理设置探测一次可达性（任何 HTTP 应答都算恢复），最长等 30 分钟。
4. 恢复后发一次 `network.resume`（与 A 相同的提示）。等待期间只要会话忙了、又产生了新的终态或换了会话（例如用户自己发了消息），这次续跑作废。
5. 每段中断只续跑一次：只有一轮以非网络故障结束（完成或其它错误）才重置，网络一直不通不会反复发送。

取消方式：在等待期间发送任何消息即可；目前没有单独的"等待网络"状态展示或取消按钮。

## 已知限制

- 续跑是"请模型从中断处继续"，不是重放原请求；模型可能需要重新执行未完成的工具调用。
- 可见文字目前只有中文。
