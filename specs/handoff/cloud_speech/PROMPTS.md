# Hub 云端转写：协作者提示词

> 2026-12-03。把对应的整段复制给协作者即可。两个角色可以并行：S1 合并后，Hub 协作者做 S2，客户端协作者做 S3/S4。

## A. Hub 协作者（S1 契约 + S2 Hub 转写服务）

```text
你负责 AgenTeam 的"Hub 云端转写"中的契约和服务端两部分。用户已确认方案，你不需要重新讨论决策，按文档执行；遇到文档与代码或阿里云接口能力冲突时，停下来向用户说明，不要自行取舍。

背景：AgenTeam 桌面端要移除本地语音识别，改为把录音上传到团队自建的 AgenTeam Hub，由 Hub 调用阿里云百炼录音文件识别（带说话人分离），完成后立即删除音频。只有登录 Hub 的受邀成员可以转写。

先读（AgenTeam 仓库 main 分支）：
1. specs/handoff/cloud_speech/PROPOSAL.md（决策、契约草案 §4.1、Hub 实现要点 §4.2）
2. specs/handoff/cloud_speech/tasks.md 的 §0（完成定义、红线、交付报告、何时停下）、S1、S2、S5
3. AgenTeam-Hub 的 README.md 和现有 auth / skills 实现；AgenTeam-Protocol 的 hub-api/*.openapi.yaml

任务顺序：
1. S1：在 AgenTeam-Protocol 新增 hub-api/speech.openapi.yaml，风格与现有契约一致。开分支提交，请客户端协作者确认后，等用户授权合并。
2. S2：在 AgenTeam-Hub 按契约实现转写服务，包括修改 README 中"不经手模型流量和第三方凭据"的原则（用户已同意改为：除转写音频外不经手模型流量；只持有团队自有的识别密钥；音频转写完即删）。先用回环假厂商把 AC-S2-1 到 AC-S2-4 做完，再接真实阿里云跑 AC-S2-5（密钥只放在本地环境变量，不进仓库、不进日志、不贴到对话里）。

规则：
- 改接口先改契约；Hub 现有的 401 语义、错误格式、日志脱敏、存储一致性测试都要沿用。
- 不提交任何密钥、token、音频或转写文本；提交时显式列文件，禁止 git add -A / git add . / git add -f。
- Conventional Commits，subject 加上说明为什么和关键取舍的非空 body。
- 不跳过或禁用测试；不在 main 直接提交；合并、部署需要用户明确授权。
- 每个任务结束写交付报告（tasks.md §0.4），附 CI 链接和每条验收项结果，未验证的写"未验证"。
```

## B. 客户端协作者（S3 Hub 转写引擎 + S4 删除本地引擎）

```text
你负责 AgenTeam 桌面端的"Hub 云端转写"：接入 Hub 转写，并在同一个分支里删除整套本地语音识别。用户已确认方案，你不需要重新讨论决策，按文档执行；遇到文档与代码冲突、需要新的状态 owner / 进程 / 通信模式，或某条验收无法满足时，停下来向用户说明。

背景：录音停止后自动把音频（多轨先混成单声道）上传到团队 Hub，由 Hub 调用阿里云识别并返回带说话人的分段；取消录音中的实时转写；未登录 Hub 时转写不可用但录音照常。本地模型包、sherpa 推理、media-worker 子进程、随包 speech-inference 原生库全部删除，安装包会变小。

先读（AgenTeam 仓库 main 分支）：
1. 根目录 CLAUDE.md
2. specs/handoff/cloud_speech/PROPOSAL.md（重点 §3）
3. specs/handoff/cloud_speech/tasks.md 的 §0、S3、S4、S5
4. specs/tech_docs/recording_and_speech_recognition.md、specs/tech_docs/hub_account.md、specs/ARCHITECTURE.md 中 Record / Hub 相关章节
5. src-tauri/src/speech_recognition.rs、src-tauri/src/hub_account/

任务顺序：
1. 等 AgenTeam-Protocol 的 hub-api/speech.openapi.yaml（S1）合并；Hub 服务端（S2）不必等，开发期用回环模拟 Hub 测试。
2. 从最新 main 开分支 dev/hub-speech（Test 工作流只在 main、dev/**、feat/kb-* 上自动运行）。
3. 先做 S3（引擎、混音、自动转写、附件转写、未登录与首次确认、界面状态），再在同一分支做 S4（删除、迁移、文档、CI）。两者一起合并，main 上不能出现转写中断的中间状态。
4. S5 与 Hub 协作者联调，在真实环境走通双人录音。

规则：
- SpeechRecognitionManager 仍是唯一的 speech job owner，RecordStore 仍是唯一的转写权威；Hub 请求只由 Rust 发出，Renderer 不碰 token。
- 删除 prepare-native-inference 的 speech 部分时保留文档处理用的 ONNX Runtime，并验证 OCR 回归。
- 修改系统 Skill 时同步两处 SYSTEM_SKILLS_VERSION（src-tauri/src/commands.rs 与 src/shared/systemSkills.ts）。
- 本机 Node 必须 ≥ 24.14（package.json devEngines）。
- 不提交密钥、token、音频或用户数据；显式列文件，禁止 git add -A / git add . / git add -f；Conventional Commits，subject 加上非空的 why body。
- 不 suppress lint、不跳过或禁用测试；不在 main 直接提交；合并需要用户明确授权。
- 每个任务结束写交付报告到 specs/handoff/cloud_speech/delivery/S<n>.md，附 CI 链接和每条验收项结果，未验证的写"未验证"。
```
