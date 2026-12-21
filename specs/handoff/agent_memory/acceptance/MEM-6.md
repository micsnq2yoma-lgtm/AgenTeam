# MEM-6 验收

基线 b73a232a9。全部使用隔离临时目录及合成数据。

- 红灯：禁读时宿主仍输出 private-global。Rust 的 profile_access_withdraws_only_the_managed_projection 实测 team private 未撤回，预期空串。
- Windows 原生 cargo test --lib --locked --offline --no-run 后按仓库 Windows 流程嵌入应用清单，执行 profile、knowledge::store::memory::、system_skills、workspace_files::path_safety::tests::managed_skill。43 通过，0 失败，1 个既有 Cuse 原生验收忽略。核对 clippy.toml，含测试无新增禁用方法。
- 覆盖整文件外改、旧回执、私有备份、CRLF 中文逐字节回退、空全局冲突、团队不晋升、外部挂载不写、禁读撤回与恢复、共享标记、版本冲突、提议确认与遗忘撤回。
- Vitest 9 文件 63 通过，含 workspace-instructions、team-workspace-paths、systemSkills、userProfile、atmer-profile-flow、CLI 和路径边界。Node section-edit、memory-skills 与 proactive-skill 39 通过，3 跳过。TypeScript noEmit 与 ESLint max-warnings=0 通过。无新增旧品牌引用。
- 交付范围为 Rust 受控接口和宿主投影，未进行用户真实目录迁移或外部 CLI 联网实测。复核与合入由非作者执行。
- 首轮 GitHub CI 发现示例 JSON 引号被帮助检查当作子命令，同时旧脚本测试仍要求沿用直写。改用帮助约定的占位符，并验证三个 Skill 的提议字段和禁用脚本契约，以上数字为扩展复跑结果。
