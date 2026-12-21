# SES-1 本地验收

基线 b47fefd08。新增内部 CLI 路由测试在实现前 2 项失败、9 项通过，完成后 11 项通过。Rust 首轮受本机 CMake 环境阻塞，未取得修前 Rust 行为失败记录。

| 检查 | 结果 |
| --- | --- |
| TypeScript、改动文件 ESLint --max-warnings=0、git diff --check | 通过 |
| depcruise | 0 错误，18 条警告 |
| Vitest unit、DOM、integration | Matter、项目管理、Sidecar 路由、delivery-guard 共 249 项通过，另有 Matter CLI 11 项通过 |
| Windows Rust | cargo test --locked --lib --no-run 后按 Test 工作流嵌入 Tauri manifest，按 matter:: 过滤运行 21 项通过 |

覆盖同键重建、迟到期限、回调版本与失败、重复解除、归档、验收文件失效及交付物换版、旧行解码、桌面提交事件条件、稍后提醒、群聊绑定和受托范围、同目标两笔请求逐项归零、独立观察与精确重合。授权按来源策略和存储行为分层测试，未启动真实 Goal、Watcher 或 IM 会话。未创建后台任务。

扩跑整个 CLI 测试文件时，Goal 文件读取用例创建符号链接遇到 Windows EPERM。定向 Matter CLI 套件不依赖该权限。Clippy 禁用项已静态检查，完整仓库门禁以 PR 的 Test 工作流为准。

## P0 复核返工

无根委派的 SessionInbox 仅接受宿主核验过的同团队内部 Reply 和 watch Event。投递端比对活动凭证、进程代次、真实会话、群聊归属和事件身份，目标按会话、代次、回合 ID 取证。没有证明时返回 403。证明不授予创建或转委派权限。回执按授权范围分批，独立排队，合批后撤销没有独立回合的证明。

修前 Rust 无证明用例实际得到 Ok，预期 Err(403)。Vitest 复现混批及未独立排队。修后 Windows Rust 38 项、定向 Vitest 109 项通过。TypeScript、改动文件 ESLint、depcruise 和 diff 检查通过。扩跑 Inbox 的 channel-handoff.integration 与 reply-body.unit 两项创建符号链接受到本地 Windows EPERM 限制。
