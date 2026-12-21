# SES-6 Node Inbox 合批

drain-handler 将每条已校验消息交给 InboxEventCoalescer。宿主只把同目标的 send.result（含旧版 reply）、三类 watch 通知和 network.return_unavailable 标为 passive。请求、回执元数据、回传、附件、逐条 guard、交接和独立展示项走直通。matterReceipt 不同先拆批，只有成功合批后的后续授权项返回 mergedReceipt。

共享 evaluate 决定直通、等待或含当前项冲刷。环境变量沿用旧名称，最大等待受共享策略 15 秒限制，批量覆盖只能提前冲刷。首次到达冻结忙闲档，单调时钟计算批龄。宿主以 30 秒 drain 超时为估算上限，扣除已有消息年龄，取批内最早截止点，并预留 5 秒给注入与返回。没有发送端精确截止时间，旧消息可能提前直通，长时间在途注入仍可能超时。结果不明需先对账。

按目标会话同步登记注入顺序，已摘出的批次与直通共用一条 Promise 链。每个请求等待对应注入结果，失败不阻塞后续项。不同会话互相独立。未修改执行层、投递协议、账本或授权。
