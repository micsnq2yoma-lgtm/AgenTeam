# SES-5 共享唤醒策略

TS 的 wakePolicy.ts 和 Rust 的 wake_policy.rs 使用同一份 src/shared/wake-policy.v1.json。priority 返回排序权重，evaluate 只给出决策。宿主传入非负安全整数、UTC 毫秒时间戳、单调时钟测得的窗口年龄和已核实的阻塞状态。缺失的额度或时限表示无限制。

- human 直接交给现有交互路径。IM 帧重组保留在信号产生前。
- reply 仅同父会话、同授权域的 passive 可合批。宿主须标明 hasInboxMeta，send.request 和 task.result 单独分类。pendingCount 不含本条。direct 按 flushPendingBefore 先清旧批，flush 包含本条，batch 从本条起等 waitMs。remainingMs 取批内最短剩余期限，reserveMs 留给注入和返回。环境覆盖由宿主解析后传入。
- trigger 的 remainingWaits 仅在宿主成功解除一笔绑定等待后传入，表示解除后的余数。归零时只发一次 continue，重放由宿主拦截。continue 忙或受阻则停靠。
- current 和 previous 使用相同作用域、目标、来源类型和 occurrence。eventKey 是事件本地键，foldKey 是独立的显式等价键。仅低价值巡检映射为 poll，fold 只增计数，保留原载荷与首达时间。duplicate 沿用原记录。手动、恢复、简报和结果不得标为可丢。
- defer 到点重新求值，park 等状态变化，reject 须展示失败，drop 按原因计数。FixedSession 和 FollowActiveEmployee 仅预留寻址类型，跟随目标由宿主领取前验权并冻结。

本次没有接入生产入口、持久化或调度服务。SES-6 至 SES-8 分别负责后续接入。
