# MEM-7 受控记忆命令

内部会话使用 `agenteam memory`。一个大版本内完整别名为 `agenteam kb memory`，无冲突命令可直接接在 kb 后。原 kb search 与 kb read 仍读取绑定资料库。

- search、timeline 和 read 在目录授权后读取内容，按发生时间和 ID 排序。认证游标绑定调用者、会话代次、读策略版本、查询和目录代次。read 接受条目 ID 或 kb:// 来源引用，每页最多 64 KiB。
- note 与 remember 经网关写入可信项目。宿主缺少项目时拒绝。旧库空范围保留原授权。access off 或 on 仅切换当前智能体的用户级读取。
- 桌面 inbox 只显示普通待审项。approve 明确授予用户级范围，同来源更新保留批准。dismiss 和 forget 复用目录墓碑及证据级联，连接器文件缺失时保留历史别名。
- 群聊、未知来源及收件箱委托禁止访问。自动化仅允许单库绑定且运行租约有效的指定整理者读和提议。所有 Management API 返回经过 OutboundMemoryGate。
- propose 按章节校验 baseRev、operationId、sources 和 text。操作号在章节内幂等，初始版本为 0。仅接受仍能读取的用户级普通证据。脱敏后写入独立提议队列，不写 03-USER.md，不读取 MatterStore。章节与参数见内置 agenteam-memory 技能。

当前搜索在授权范围内按文本匹配，未引入向量排序。画像提议版本属于提议队列，正式画像切权留给 MEM-6。
