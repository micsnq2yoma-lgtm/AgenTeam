# SES-2 员工状态胶囊

基于 #408。Rust IPC cmd_employee_capsules 只在 MatterStore 锁内复制有效的 Confirmed 在办事项。锁外复用 SES-1 的负责人主会话映射及 waitingOn，再读取活动快照。按主会话合并，多事项相同目标与请求只计一次。无新持久化或 SSE。

会话阻塞及未延后决策优先，其次为未读错误、工作中、等待子任务、外部或定时等待。运行中的派单保持工作中。延后不屏蔽独立会话阻塞。完成未读沿用原指示点。

侧栏订阅 session:activity-changed 与 matter:changed 后再读取，加载期间有变化即丢弃旧结果并重读。仅绑定员工行展示。会话目标复用行导航，事项目标由项目管理页激活时一次消费。
