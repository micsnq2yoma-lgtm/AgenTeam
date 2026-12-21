# SES-1 事项等待与受托更新

## 读路径

MatterRecord 仅增加 externalWaits 和 snoozedUntilMs。旧记录默认为空数组和 null。waitingOn 在 IPC 与 Management API 共用的出口合成，不写 WAL、快照、归档或撤销历史。

- 未决和确认中的决策产生 user。external 与 time 保留声明实例。
- agent 按同团队负责人当前主会话查找，找不到时回退原锚点。只计 delivery-guard 中等待派发或等待回推的双向消息，每笔请求按目标和 messageId 独立计数。
- Rust 在锁外读取本地 watch，进程代次有变化则丢弃旧响应。仅当观察者、目标、执行回合、结果模式和真实请求 ID 相符时才折叠观察。跨设备观察不进入本地索引。Sidecar 不可用时该进程的 watch 可能暂缺。
- Inbox 没有事项 ID。同一负责人同时负责多项工作时，agent 反映负责会话的在途工作，无法推断某个请求只属于其中一张卡。

## 写路径

内部 CLI 使用原位置参数和 JSON 输入。业务键允许 1 至 128 个 ASCII 字母、数字、点、下划线或连字符。每项最多 64 条等待。更换声明先结清再重建。

```sh
agenteam matter wait-set <id> --input '{"expectedRevision":7,"waitKey":"ci","kind":"external","ref":"build-42","reason":"等待检查"}'
agenteam matter wait-clear <id> --input '{"expectedRevision":8,"waitKey":"ci","waitId":"<实例 ID>"}'
```

time 需要未来的 notBeforeMs。宿主只等待最近期限，提交时重算，启动时从快照恢复。到点重验范围、版本、实例和时间，不调用模型。外部回调在 wait-clear 附带 callback，字段见 MatterWaitClear。失败、过期和撤权返回错误并保留阻断。不存在的实例回读当前行，调用者按版本和实例判断是否有变更。

桌面 cmd_matter_snooze 接收 id、expectedRevision、snoozedUntilMs，null 取消。改期覆盖，决策、换版、换人、处理或归档使旧提醒失效。交付要求先清等待，验收和交付共用证据预检。归档事务移除全部等待，唤醒宿主重算最近期限。

回执和 Goal 限同团队已确认事项原锚点或负责人、参与者当前主会话。任务须有活跃 internal_watcher 和父事项、工作区、代次一致的租约。保留原有一跳授权。未授权创建、群聊和非主人私聊继续拒绝。提交后在锁外广播 matter:changed。
