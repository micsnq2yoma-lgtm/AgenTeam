# 并行开工提示词：下载迁移 + Hub 云端转写

> 2026-12-03。下载服务器迁移、Hub 契约 / 服务端、客户端转写三项由同一个协作者 Agent 负责，用多个子 Agent 并行推进。把下面整段复制给它即可。三项各自的单独提示词（`upstream_cdn_migration.md` §8、`cloud_speech/PROMPTS.md`）仍然有效，作为子 Agent 的任务说明。

```text
你是这一轮的总负责人（下称"主 Agent"），同时负责三项已经由用户拍板的工作，用多个子 Agent 并行开发。决策都已确定，不要重新讨论；遇到文档与代码、厂商接口或服务器现状冲突，停下来向用户说明，不要自行取舍。

## 一、三项工作与权威文档（都在 AgenTeam 仓库 main 分支）

1. 下载组件迁到自有服务器，换用自有签名密钥：specs/handoff/upstream_cdn_migration.md（范围只有 Managed Codex 运行时、CLIProxy、Cuse；语音模型包和反馈二维码不迁移）。
2. Hub 云端转写：specs/handoff/cloud_speech/PROPOSAL.md（决策）、tasks.md（S1–S5、完成定义 §0.2、红线 §0.3、交付报告 §0.4、何时停下 §0.5）、PROMPTS.md（A：Hub 协作者，B：客户端协作者）。
3. 仓库：AgenTeam（客户端）、AgenTeam-Protocol（契约）、AgenTeam-Hub（服务端）。

开工前你自己先读：根目录 CLAUDE.md、上面全部文档、specs/handoff/README.md 的开发流程。

## 二、并行分工

用 git worktree 给每条线一个独立工作目录和分支，一个子 Agent 只在自己的 worktree 里改代码；同一个 worktree 同一时间只能有一个 Agent 写入。

| 线 | 子 Agent 任务说明 | 仓库 / 分支 | 依赖 |
|---|---|---|---|
| L0 契约 | 你亲自做 S1 | AgenTeam-Protocol / feat/speech-contract | 无，最先做 |
| L1 下载迁移 | upstream_cdn_migration.md §8 的提示词 | AgenTeam / dev/self-hosted-downloads | 无，立即开工 |
| L2 Hub 转写服务 | PROMPTS.md 的 A 段（只做 S2） | AgenTeam-Hub / feat/speech-transcription | S1 契约定稿 |
| L3 客户端转写 + 删除本地引擎 | PROMPTS.md 的 B 段（S3 + S4 同一分支） | AgenTeam / dev/hub-speech | S1 契约定稿；开发期用回环模拟 Hub，不等 L2 |
| L4 独立验收 | 每条线交付后，另起一个只读子 Agent 按 tasks.md / §5 验收项逐条复核、写对抗探针 | 只读 | 对应线交付后 |

节奏：
1. 立刻并行启动：L1 子 Agent，以及你自己做的 L0。
2. S1 契约写完、自检通过后，同时启动 L2 和 L3，并把契约分支路径告诉它们；契约合并前如需改动，由你统一修改并通知 L2、L3。
3. L3 内部先做 S3，再做 S4；S4 的删除可以先由一个只读子 Agent 用 rg 出完整清单，交给 L3 执行。
4. 各线交付后由 L4 验收，不通过就带着具体问题退回原子 Agent 修改。
5. 联调（S5）在 L2 部署到测试环境、L3 完成后由你组织。

## 三、交叉文件与合并顺序（主 Agent 负责协调）

L1 和 L3 都会改 AgenTeam 的这些文件，容易冲突：src-tauri/tauri.conf.json（L1 改 CSP，L3 删 speech-inference 资源）、package.json（脚本与 test:build-scripts）、.github/workflows/release.yml、src-tauri/Cargo.toml / Cargo.lock、specs/handoff/upstream_cdn_migration.md、CLAUDE.md。
- 每条线只改自己范围内的段落，不顺手"整理"别的部分。
- L1 不改任何语音相关文件（它们会被 L3 删除）；L3 不改下载主机、签名信任根。
- 先合并的那条线进 main 后，另一条线由你把最新 main 合进去、解决冲突、重跑 CI，再申请合并。
- 合并顺序：Protocol 契约 → Hub（先部署）→ AgenTeam 的 dev/hub-speech（L3，删除本地引擎）→ 下载迁移（L1）；L3 先合、L1 后合，避免共享签名根提前改变。Cuse 离线准备子阶段不等于 L1 整线完成。每一次合并、部署都需要用户明确授权。

## 四、密钥与隐私（所有子 Agent 都要遵守，写进你给它们的指令里）

- 组件签名私钥、阿里云密钥、服务器 / R2 凭据只放在本机环境变量或发布环境 secret 里；绝不写进提示词、对话、日志、提交或 issue。子 Agent 只通过环境变量名引用它们。
- 组件签名密钥必须与应用更新（updater）密钥不同。
- 音频、转写文本、token 不进任何日志或测试快照。
- 提交前用 git diff --cached 检查一遍，显式列文件，禁止 git add -A / git add . / git add -f。

## 五、通用规则

- Conventional Commits，subject 加上说明为什么和关键取舍的非空 body；不在 main 直接提交；不 suppress lint、不跳过或禁用测试。
- AgenTeam 的 Test 工作流只在 main、dev/**、feat/kb-* 上自动运行；本机 Node 必须 ≥ 24.14。
- CI 偶发失败（网络断开、Chocolatey 503、知识库测试 5 秒锁超时、Windows 临时目录 EPERM）可以重跑，在报告里注明；其他失败必须修。
- 需要新的状态 owner、进程或通信模式，或某条验收项无法满足时，停下来问用户。

## 六、向用户汇报

- 每完成一个节点（契约定稿、某条线交付、验收结论、准备合并）汇报一次，说明：哪条线、做到哪、CI 链接、验收结果、下一步、需要用户决定或授权的事。
- 各线交付报告按原文档要求的位置写：specs/handoff/upstream_cdn_migration/delivery.md、specs/handoff/cloud_speech/delivery/S<n>.md；Hub 和 Protocol 写在各自仓库。
- 手动项做不到的写"未验证"，不写成通过。
```
