# 交接：下线 Integrated DSH（2026-12-01）

> 依据：用户决定（`docs/agenteam-platform` 的 `specs/handoff/agenteam_platform/VISION.md` §4，提交 `89a36ad`）。基线：AgenTeam main `91e366c`。
> 协作方式：协作者开发，Claude 审查验收。合并到 `main` 须用户明确授权。

## 1. 目标

移除 AgenTeam 对上游 `hAcKlyc/MyAgents-dsh` 的全部依赖：不再下载、打包、启动 DSH，也不再在界面里提供 DSH 运行时。用户改用内置 SDK（Claude Agent SDK）或外部 Runtime（Claude Code / Codex / Antigravity）。

**用户可见的结果：**
- 新建 Agent、Session、Task、IM 机器人时不再出现 DSH 选项。
- 升级后，原来选了 DSH 的配置自动改成内置 SDK，并提示一次。
- 已有的 DSH 会话仍能**只读浏览和搜索**历史；继续对话时提示"DSH 已下线"，提供"用内置 SDK 基于此历史开新会话"的按钮。
- 安装包体积变小，构建不再需要 DSH handoff 或上游 Release。

## 2. 必读

- `CLAUDE.md`、`specs/ARCHITECTURE.md`（全景架构图、Runtime 章节）
- `specs/tech_docs/myagents_dsh_integrated_runtime.md`（要删除的系统长什么样）
- `specs/tech_docs/multi_agent_runtime.md`（Runtime 选择、冻结身份 `runtimeBinding`）
- `specs/tech_docs/session_architecture.md`（Session 恢复、配置归置）
- `specs/tech_docs/build_resource_preparation.md`（Integrated DSH 构建来源）
- `specs/tech_docs/pit_of_success.md`

## 3. 影响面（main `91e366c` 上约 290 个文件提到 DSH，先自己盘点一遍）

| 区域 | 主要位置 | 处理 |
|---|---|---|
| Runtime 类型 | `src/shared/types/runtime.ts`（`RuntimeType` 含 `'dsh'`、权限模式、默认模式等）、`src/shared/config-types.ts:1073` `defaultIntegratedRuntime` | 从可选集合中移除；**保留读取旧值的能力**用于迁移和只读历史（见 §4） |
| 运行时实现 | `src/server/integrated-runtimes/`（52 个文件）、`src/shared/integrated-runtimes/` | 删除 DSH adapter、进程宿主、协议客户端、扩展编译器等 |
| SessionEngine | `src/server/session-engine/`、`src/server/runtimes/` | 移除 DSH 分支；selector 遇到 `dsh` 绑定的 Session 走只读路径 |
| 界面 | `src/renderer/components/`、`pages/`、`utils/`、`i18n/` | 去掉 DSH 选项、图标、诊断面板；新增只读会话提示与"开新会话"按钮 |
| Rust | `src-tauri/src/sidecar/`、`src-tauri/src/im/`、资源打包配置 | 去掉 DSH 资源路径、进程相关代码、IM 路由中的 DSH 分支 |
| 构建脚本 | `package.json` 的 `tauri:dev`、`tauri:build`（`build-dsh-tauri.mjs`）、`ingest:dsh-runtime`、`prepare:dsh-runtime`、`verify:dsh-runtime*`；`scripts/integrated-runtimes/`；`dsh-release.json` | `tauri:build` 改回普通构建；删除 DSH 相关脚本、release 选择和测试 |
| 测试 | `vitest.dsh-native.config.ts`、各 `*dsh*` 测试、`test:build-scripts` 中的 DSH 项 | 删除；新增迁移与只读路径测试 |
| CI / 发布 | `.github/workflows/*.yml`、`build_*.sh` / `.ps1`、`publish_*` | 去掉 DSH 准备、校验和打包步骤 |
| 契约 | `contracts/myagents-dsh/` | 删除 |
| 文档 | `specs/tech_docs/myagents_dsh_integrated_runtime.md`、`multi_agent_runtime.md`、`build_resource_preparation.md`、`ARCHITECTURE.md`、`CLAUDE.md` 路由表中的 DSH 行、内置小助理与系统技能中提到 DSH 的地方 | 删除或改写；`CLAUDE.md` 删掉"更新 MyAgents-dsh"那一行 |
| 第三方声明 | `THIRD_PARTY_NOTICES.md` | 移除 DSH 条目 |

## 4. 迁移与兼容（重点）

产品状态里可能有 `dsh` 的地方都要处理，并按 CLAUDE.md 由各自的 owner 迁移，不要在 Renderer 里临时改写：

| 持久化状态 | owner | 迁移 |
|---|---|---|
| `config.json` 的 `defaultIntegratedRuntime: 'dsh'` | 配置写入权威（锁内重读合并） | 改为 `'claude-agent-sdk'` |
| Agent / 工作区的运行时选择为 DSH | Agent 配置 owner | 改为内置 SDK，保留模型与权限偏好中能对应的部分 |
| Task / Cron 的运行时覆盖为 DSH | Rust `TaskStore` | 改为内置 SDK；在 Task 上记一条迁移说明 |
| IM 机器人绑定的运行时为 DSH | IM 配置 owner | 改为内置 SDK |
| Session 冻结的 `runtimeBinding` 为 DSH | SessionStore | **不改写**。这是历史事实；Session 变为只读 |

- 迁移只执行一次，幂等；迁移后通过一次性通知告诉用户"N 个配置已从 DSH 改为内置 SDK"。
- DSH 的原生持久化（native JSONL、checkpoint）不再读取；只读浏览使用产品自己的 transcript（`sessions-v2`）。迁移**不删除**用户磁盘上的 DSH 数据目录，在文档里说明位置，由用户自行清理。
- "用内置 SDK 基于此历史开新会话"：复用现有"分叉 / 基于历史开新会话"能力（若无现成能力，先停下来和 Claude 讨论，不要新建一套）。
- 只读 Session 收到 IM、Task、Inbox、`agenteam session send` 的投递时，返回明确错误（如 `RUNTIME_RETIRED`），并提示改用新会话，不能静默丢弃或挂起。

## 5. 验收标准

1. **依赖清零：** `git grep -i -E "MyAgents-dsh|dsh-release|integrated-runtimes/dsh"` 只剩 CHANGELOG 与历史交接文档；构建与 CI 不再访问 `hAcKlyc/MyAgents-dsh`。
2. **构建：** `npm run tauri:build`（或替代命令）在没有任何 DSH 资源的干净环境下成功；Windows CI 全绿。
3. **迁移测试**（确定性，回环 / 临时目录）：上表四类配置各有一条从 `dsh` 迁移到内置 SDK 的测试；重复运行不再改动；迁移在配置写入锁内完成。
4. **只读 Session 测试：** 旧 DSH Session 能列出、打开、搜索；发送消息返回 `RUNTIME_RETIRED`；IM / Task / Inbox / CLI 投递同样被明确拒绝。
5. **界面：** 新建 Agent、Session、Task、IM 机器人的运行时选择中没有 DSH；只读提示和"开新会话"按钮有中英文文案和 DOM 测试。
6. **测试套件：** `npm run typecheck`、`npm run lint`、`npm run test:unit`、`npm run test:build-scripts`、Rust 测试全部通过；已知环境问题见 `specs/handoff/README.md`。
7. **文档：** 第 3 节文档行全部处理；`CLAUDE.md` 的 `verify:agent-docs` 通过。

## 6. 交付

- 分支：`dev/dsh-retirement`（基于最新 `main`；CI 只在 `main`、`dev/**`、`feat/kb-*` 上运行）。
- 建议拆成可审查的多个提交：①迁移与只读路径 + 测试；②删除运行时实现；③删除构建、CI、契约；④文档。
- 交付报告写到 `specs/handoff/dsh_retirement/delivery.md`：改动清单、迁移规则、测试结果与 CI 链接、手动验证（Windows 上装旧版创建 DSH 会话 → 升级 → 检查迁移与只读）。
- 遇到以下情况先停下来问：需要新增状态 owner 或新的跨进程通信；"基于历史开新会话"没有现成能力；某类持久化状态找不到明确 owner。
