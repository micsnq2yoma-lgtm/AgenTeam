# SES-8 Goal 事件驱动续跑

基线为 526ecfee8。每个 Goal 由原 SessionGoalManager 保留一份检查执行权。休眠和控制通知通过 select 分离，claim 只撤销待执行时间。检查前注册会话监听并记录 wake_epoch，挂起前复核，退出前消费检查期间的重挂请求。原有期限、失败退避、轮次、控制版本、进程代次、queueId 和 outbox 裁决保留。

活动令牌解析代次，Node 在同一绑定内递增版本，报告 runtime、background 和 queue。Query 替换、非 ambient 后台任务、外部发送、媒体恢复和 drain 结束均重新采样。未确认报告退避后重读最新状态。Goal 准入返回 goal_work_pending 时强制发新快照，覆盖短暂忙碌已消失的情况。

核实当前轮次与进程代次后绑定具体 requestEventId、watchId。Matter 持有外部等待与期限，按声明会话和轮次复读。仅查显式依赖，排除自身 GoalRun、无关 Task、巡检和其他事项。解除只触发 Continue 重新求值。回推临时拒绝保留绑定，网络回传不可用则暂停，禁止自动重做。

沿用 Matter、Task、Goal 启动顺序。先订阅进程退出，再扫描依赖、活动目标、结束期限和 outbox。目标进程退出结束该进程内的本地观察，独立业务回执继续等待。重启后原远端路由不可恢复，关联 Goal 暂停。出口暂停由 Goal 记录一次性恢复版本，用户再次暂停、控制变更都会撤销资格。