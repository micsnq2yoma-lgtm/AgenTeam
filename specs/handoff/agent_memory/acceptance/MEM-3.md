# MEM-3 验收

- Windows 路径和引用 DOM 修前 3 项失败，修后含换版撤权共 14 项通过。
- ESLint 零警告、tsc、depcruise（18 条孤立模块警告）、verify-no-myagents、git diff --check 通过。
- Rust 测试位于 privacy_tests.rs、knowledge/store/memory_tests.rs、knowledge/ingest/tests.rs、knowledge/online_embedding/tests.rs。本机无 Cargo，Rust 测试结果以 PR 的对应提交 CI 为准。
- 真实凭据管理器、Windows DACL、压缩文件转换链和跨 Runtime 工具拦截尚未真机验收。
