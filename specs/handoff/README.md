# 交接与进行中的工作

> 更新：2026-11-30。已结束的交接、验收记录与旧 QA 产物已于本次清理中删除（侧栏状态、后台超时、Launcher 运行时验收、助理画像 A1–A5 的计划与验收、Antigravity 验收报告、0.6.x 一次性 QA 工作流与脚本）；需要时从 git 历史查看（清理前的最后提交为 `3ff5943`）。合并到 `main`、推 tag、发布须用户明确授权。

## 当前目录

| 目录 / 文件 | 状态 |
|---|---|
| [`session_scheduling/`](./session_scheduling/) | 会话模式调度升级：方案见 [`PROPOSAL.md`](./session_scheduling/PROPOSAL.md)，唤醒策略留在 Node（已定）；交执行团队审核与施工，任务见 [`HANDOFF.md`](./session_scheduling/HANDOFF.md)；未开工 |
| [`agent_memory/`](./agent_memory/) | 智能体记忆（知识库升级）：方案见 [`PROPOSAL.md`](./agent_memory/PROPOSAL.md)，8 项决策待用户拍板；M1 任务与开工前提见 [`HANDOFF.md`](./agent_memory/HANDOFF.md)，依赖 P0（PR #384）先合入；未开工 |
| [`knowledge_base/`](./knowledge_base/) | 知识库：K0–K21 已合并；开发与验收由知识库协作者负责，见 [`HANDOFF.md`](./knowledge_base/HANDOFF.md)。M3–M5 阶段验收待执行 |
| [`dsh_retirement/HANDOFF.md`](./dsh_retirement/HANDOFF.md) | 下线 Integrated DSH：已交接给协作者，分支 `dev/dsh-retirement` |
| [`skill_data_dir/HANDOFF.md`](./skill_data_dir/HANDOFF.md) | Skill 个人数据目录（更新不覆盖用户数据）：已交接给协作者，分支 `dev/skill-data-dir` |
| [`im_project_switch/DISCUSSION.md`](./im_project_switch/DISCUSSION.md) | IM 切换项目与多项目通知：评估已存档，待用户决策，未开发 |
| [`launcher-runtime-selection-design.md`](./launcher-runtime-selection-design.md) | 启动页运行时选择的设计说明；`Launcher.tsx` 与其测试引用 |
| [`upstream_cdn_migration.md`](./upstream_cdn_migration.md) | 下载组件（Codex 运行时、CLIProxy、Cuse）从 `download.myagents.io` 迁到自有服务器并换用自有签名密钥；Cuse 离线准备子阶段独立验收及实现提交正式 CI 通过，本地完整脚本测试的失败与基线对照见 [交付报告](./upstream_cdn_migration/delivery.md)；服务器未建立、未发布或切换，整线未完成 |
| [`myagents_removal/ASSESSMENT.md`](./myagents_removal/ASSESSMENT.md) | 彻底移除上游服务器依赖与内部标识的评估与用户决策（§5）：Codex / CLIProxy 继续自建，Cuse 随自建下载服务器发布（见 ASSESSMENT §5 改判），内部标识在 S4 后一次改完；TokenDance Provider 已删除 |
| [`connector_catalog/PROPOSAL.md`](./connector_catalog/PROPOSAL.md) | 连接器目录（一键连接第三方服务），并入 Paperclip 代码级通读结论：§6 决策已定，§7 第一批内置插件市场已实现 |
| [`connector_catalog/HANDOFF.md`](./connector_catalog/HANDOFF.md) | 插件市场 10 个连接器的真实账号验收步骤、验证记录与后续阶段（C2–C4）交接 |
| [`cloud_speech/L2_media_decision.md`](./cloud_speech/L2_media_decision.md) | Hub 转写媒体阶段的用户决策：一次解码到临时 WAV 再按样本位置切块，替代持续解码方案；含两个新上限与追加验收 |
| [`capability_catalog/PROPOSAL.md`](./capability_catalog/PROPOSAL.md) | 能力目录（可选外部工具统一入口，首条 AutoClip）：第一期已合并；第二期 Hub 下发、第三期确认卡片未开工 |
| [`cloud_speech/S2_review.md`](./cloud_speech/S2_review.md) | Protocol / Hub S2 / Cuse 迁移的审查意见、用户决策（调大分块、接受未读取结果不计费）与给协作者的修改清单 |
| [`cloud_speech/L0_decisions.md`](./cloud_speech/L0_decisions.md) | Hub 转写契约的用户决策：放宽说话人声学继承验收（不做自动继承，人工 override 保留）；额度 used 只计已确认用量 |
| [`PARALLEL_KICKOFF.md`](./PARALLEL_KICKOFF.md) | 同一协作者用多 Agent 并行推进下载迁移与 Hub 云端转写的合并提示词 |
| [`cloud_speech/`](./cloud_speech/) | 移除本地语音引擎、改由 Hub 统一云端转写（取消实时转写）：方案已定（`PROPOSAL.md`），任务 S1–S5 见 `tasks.md`，协作者提示词见 `PROMPTS.md`；S1–S4 已合并（Protocol、Hub、客户端，交付见 `delivery/`）；macOS 安装包体积对比（AC-S4-3）、真实厂商调用（AC-S2-5）、Hub 部署与 S5 联调未完成 |
| [`assistant_profile/`](./assistant_profile/) | 仅保留被规范引用的三份：`proposal.md`、`desktop-task-result-design.md`（`specs/tech_docs/assistant_profile.md`、`task_center.md` 引用）、`acceptance/A5.md`（未验证项记录） |

邮件助手：[`mail_assistant/PLAN.md`](./mail_assistant/PLAN.md)（Issue #5）；M1 接入面方案、审查与交付见 [`mail_assistant/delivery/`](./mail_assistant/delivery/)（`M1-surface-design.md`、`M1-surface-review.md`、`M1.md`），在 `dev/mail-m1` 上，待授权合入。

## 开发流程

以下流程原为交接给协作者写的，现在由 Claude 自己遵守；"交付报告"同时作为自检记录。

1. **开工前**：读根目录 `CLAUDE.md`、`specs/ARCHITECTURE.md` 相关章节，以及任务规格"必读"列出的文档和代码。新增 helper 前先用 `rg` 找现成实现。
2. **分支**：知识库任务用 `feat/kb-k<n>-<短名>`，助理任务用 `dev/assistant-a<n>-<短名>`，都基于最新 `main`。**Test 工作流只在 `main`、`dev/**`、`feat/kb-*` 上自动运行。**
3. **提交**：显式列文件，禁止 `git add -A` / `git add .` / `git add -f`；Conventional Commits，subject 加上说明为什么和关键取舍的非空 body。不提交 `specs/prd/`。
4. **完成定义与红线**：`knowledge_base/tasks.md` §0.3（D1–D9）和 §0.4（八条红线），助理任务另见 `assistant_profile/tasks.md` §0。
5. **交付**：按 `knowledge_base/tasks.md` §0.5 的模板写交付报告，放在 `<方向>/delivery/<任务>.md`，随分支提交。附上正式 CI 运行链接，以及本机 D1–D4 命令的尾部输出。
6. **自检验收**：按 `knowledge_base/tasks.md` §0.6 执行：静态审查 → 复跑 D1–D4 → 对标了 🔒 的项写对抗探针 → 手动项在能运行的环境里验证，不能验证的明确写"未验证"，不写成通过 → 结论写入 `<方向>/acceptance/<任务>.md`。
7. **何时停下来问用户**：规格与代码现状冲突、需要新的状态 owner、进程或通信模式、需要修改红线涉及的边界，或无法满足某条验收项时，停下来说明，不要自行取舍。

## 已知环境问题（不属于回归）

- 以 root 身份运行时，`project-user-config-sync` 的只读目录测试失效；没有 IPv6 的环境中 `DshSafeHttpClient ::1` 测试失败。
- Windows runner 偶发 `scripts/node-runtime.test.mjs` 临时目录 `EPERM`，以及慢速 runner 上知识库测试的 5 秒文件锁超时；重跑通过即可，在报告中注明。
