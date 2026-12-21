# SES-4 桌面通知

- SSE 与无 Tab 后台结束继续复用 Sidecar 的进程代及回合认领。桌面直聊保留失焦与偏好判断，内部协作成功、停止和 Task/Goal 中间轮次静默。Goal 完成由终态出口按 Goal ID 汇总，保留关闭通知选项。
- 权限、提问、计划按类型、会话、可用的代和回合、请求 ID 去重。前端和宿主各保留最近 512 个键。无 Tab 等待快照只追加标识，投影失败不改变忙碌与投递状态。
- Task 通过既有受众分类冻结后台默认值。旧数据缺少 desktopExplicit 时沿用 desktop 字段是否存在，桌面静音不清空 IM 目标。最终失败依据失败结算转 Blocked 或 Crash/Watchdog，单独 Blocked 不升级。Agent 提交验收默认仅升级桌面，显式事件过滤继续生效。
- 保留单次结算的事件合并、持久化和投递链。未更改 send.result、watch、task.result、恢复逻辑、会话活动或侧栏。
