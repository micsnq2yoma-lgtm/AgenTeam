# MEM-7 验收

修前 CLI 路由及别名 10 项失败。移除 plaud_connector.json 再忘掉录音，Rust 复现 KbStoreCorrupt。

修后本地验证如下。

- Rust 46 项通过，1 项原生 Cuse 专项按原标记忽略。覆盖可信项目缺失、跨项目读取、群聊拒绝、游标换查询、批准后更新、智能体用户级读取开关、忘掉后重采、画像提议重放及冲突。Windows 使用短路径构建和 Common Controls v6 测试程序清单。
- 相关 Vitest 和 DOM 共 502 项通过。CLI 新旧命令契约定向 15 项通过，含上述新增 10 项。额外运行完整 CLI 文件时，当前 Windows 用户无法创建 Goal 用例的符号链接，交 Linux CI 复验。
- typecheck 和变更文件 ESLint 零警告通过。依赖检查 0 错误、18 警告。交付与验收文件通过 UTF-8 严格解码及乱码检查。
