# Hub 云端转写：任务与验收

> 2026-12-03。方案与决策见 [`PROPOSAL.md`](./PROPOSAL.md)，本文只写怎么拆、做到什么程度算完。合并到 `main`、推 tag、发布须用户明确授权。

## 0. 通用约定

### 0.1 分工与依赖

| 任务 | 仓库 | 依赖 | 建议执行人 |
|---|---|---|---|
| S1 契约 | AgenTeam-Protocol | 无 | Hub 协作者 |
| S2 Hub 转写服务 | AgenTeam-Hub | S1 合并 | Hub 协作者 |
| S3 客户端：Hub 转写引擎 | AgenTeam | S1 合并（开发期用回环模拟 Hub，不等 S2） | 客户端协作者 |
| S4 客户端：删除本地引擎与迁移 | AgenTeam | S3（同一分支） | 客户端协作者 |
| S5 联调与合并 | 三个仓库 | S2–S4 | 两人一起，用户授权合并 |

S3 和 S4 在同一个分支 `dev/hub-speech` 上完成、一起合并。main 上不能出现"本地引擎已删、Hub 转写还没接"的中间状态。

### 0.2 完成定义（每个任务都要满足）

- **D1**：与影响面匹配的格式化、lint、类型检查全部通过。
  - Rust：`cargo fmt --check`、`cargo clippy --all-targets -- -D warnings`；
  - 客户端：`npm run typecheck`、`npm run lint`。
- **D2**：新增和受影响的测试通过；bug 修复附带能复现的回归测试。
- **D3**：默认测试不依赖外网、真实密钥或真实用户目录。真实阿里云调用只能放进显式运行的 credentialed 测试。
- **D4**：正式 CI 通过，交付报告附上运行链接。
- **D5**：文档与实现一致：契约、Hub README、客户端 `specs/tech_docs/`、`CLAUDE.md` 路由。

### 0.3 红线

1. 音频、转写文本、blob token、厂商密钥、Hub token **不进任何日志、错误信息、埋点或仓库**。
2. 厂商密钥只在 Hub 的配置或环境变量里；客户端永远拿不到它。
3. 只有 `401` 让 Hub 登录失效（沿用 `hub_account` 规则），转写失败不能把用户登出。
4. `SpeechRecognitionManager` 仍是唯一的 speech job owner，`RecordStore` 仍是唯一的转写持久权威；不新建第二套队列或第二份转写存储。
5. Hub 请求一律由 Rust 发出；Renderer 不直连 Hub，也不接触 token。
6. 已有 Record 的音频、转写、说话人改名 / 合并 / 改归属在升级后完整保留。
7. 不 suppress lint、不跳过或禁用测试来换 CI 通过。

### 0.4 交付报告

每个任务在所在仓库写交付报告。AgenTeam 放在 `specs/handoff/cloud_speech/delivery/S<n>.md`；Hub 和 Protocol 放在 PR 描述里，或者仓库的 `docs/delivery/` 下。报告包含：

- 做了什么、关键取舍；
- 偏离方案的地方和原因；
- D1–D4 的命令尾部输出和 CI 链接；
- 每条验收项的结果。手动项做不到的写"未验证"，不写成通过。

### 0.5 何时停下来问用户

遇到以下情况，停下来说明情况，不要自行取舍：

- 方案与代码现状冲突；
- 需要新的状态 owner、进程或通信模式；
- 阿里云接口的能力与方案假设不符（格式、时长上限、分离能力、URL 拉取方式）；
- 某条验收项无法满足。

## S1 契约（AgenTeam-Protocol）

新增 `hub-api/speech.openapi.yaml`，按 PROPOSAL §4.1 定义接口，风格与 `auth.openapi.yaml`、`skills.openapi.yaml` 一致：

- 接口：`POST /v1/speech/jobs`、`GET /v1/speech/jobs/{id}`、`DELETE /v1/speech/jobs/{id}`、`GET /v1/speech/usage`。
- 写清：
  - 允许的 `Content-Type` 白名单：至少 `audio/ogg`（Opus）、`audio/mpeg`、`audio/mp4`、`audio/wav`、`audio/webm`、`audio/flac`；
  - 单文件大小上限，以及时长上限（如有）；
  - 任务状态机 `queued → running → succeeded | failed | cancelled`；
  - `segments` 结构，`speaker` 可缺省；
  - 结果保留时间、音频删除承诺；
  - 每个错误码的含义，至少包括 `unsupported_media_type`、`payload_too_large`、`quota_exceeded`、`job_not_found`、`upstream_unavailable`、`transcription_failed`。
- 在 description 里写明信任与隐私模型：
  - Hub 只为转写短暂保存音频，任务结束立即删除；
  - 厂商通过一次性链接拉取音频；
  - 只有任务创建者能读结果。
- `README.md` 的接口索引加上这份契约。

**验收**

- **AC-S1-1**：OpenAPI 3.1 能通过校验（仓库现有的校验方式；如果没有，用 `npx @redocly/cli lint`）。
- **AC-S1-2**：Hub 协作者和客户端协作者都确认契约够用，在 PR 里留言即可。

## S2 Hub 转写服务（AgenTeam-Hub）

按 PROPOSAL §4.2 实现，沿用现有结构：`api.rs` 路由、`service.rs` 业务、`store/` 的内存与 PostgreSQL 两套实现加一致性测试、`config.rs` 配置。

1. **README**：
   - 原则改为"除转写音频外不经手模型流量；只持有团队自有的识别密钥；音频转写完即删"；
   - 接口表、安全要点、配置说明同步更新。
2. **上传**：
   - 只有 `POST /v1/speech/jobs` 放宽请求体上限，上限可配置，默认 200 MiB；
   - 流式写入临时目录，校验类型和文件头；
   - 磁盘总占用设上限，超出返回 `503 upstream_unavailable` 并带 `retry_after_seconds`。
3. **厂商适配**：定义一个 trait，先实现阿里云百炼录音文件识别（Paraformer-v2 / Fun-ASR，具体型号在交付报告里写明理由）。
   - 开启说话人分离；
   - 结果规范化为 `segments`。
4. **一次性下载链接**：`GET /v1/speech/blobs/{token}`：
   - 256 位随机 token，库里只存哈希；
   - 10 分钟有效，用后立即失效；
   - 不需要登录（给厂商用），但路径不可枚举，响应不带缓存头；
   - 需要一个公网可达的 Hub 地址作为配置项。
5. **执行与恢复**：
   - 后台任务提交并轮询厂商，状态写数据库；
   - Hub 重启后继续未完成的任务；
   - 厂商失败按错误类别区分可重试 / 不可重试。
6. **删除**：
   - 任务结束立即删除音频；结果保留 24 小时；
   - 定时清扫兜底（包括进程崩溃遗留的临时文件）。
7. **额度与限流**：
   - 每人每日、每月转写分钟数上限，全站并发上限，均可配置；
   - `GET /v1/speech/usage` 返回本人用量；
   - 管理员可通过现有 admin CLI / 接口查看用量。
8. **日志**：沿用 `masked_logging` 测试，新增断言：日志里不出现音频内容、转写文本、blob token、厂商密钥。

**验收**

- **AC-S2-1**：用回环假厂商覆盖：成功（含说话人）、厂商失败、超时、取消（音频立即删除）、额度用尽、非创建者读取返回 404、blob token 过期 / 重放 / 猜测均失败、Hub 重启后继续轮询并完成。
- **AC-S2-2**：PostgreSQL 一致性测试覆盖新增的 store 方法。
- **AC-S2-3**：上传超限、类型不符、文件头不符分别返回契约规定的错误码；超限请求不会把整个文件写盘。
- **AC-S2-4**：日志脱敏测试通过。
- **AC-S2-5（credentialed，手动跑）**：用一段 1 分钟以上的双人中文录音调用真实阿里云，返回带两个说话人的 `segments`，且音频文件随后已被删除。
- **AC-S2-6**：`docker compose` 部署说明更新，包括临时目录卷、公网地址、厂商密钥环境变量。

## S3 客户端：Hub 转写引擎（AgenTeam）

按 PROPOSAL §3.2 实现。先读：

- `specs/tech_docs/recording_and_speech_recognition.md`（现状）
- `specs/tech_docs/hub_account.md`（Hub 请求规则）
- `src-tauri/src/speech_recognition.rs`（job owner）

1. **Hub 请求**：在 `hub_account` 里增加转写接口的客户端方法，复用带 token 请求（单飞刷新、401 处理）。上传用流式 body，不整块读进内存。
2. **执行替换**：`SpeechRecognitionManager` 的 job 执行改为"准备音频 → 创建 Hub 任务 → 轮询 → 发布"。
   - Hub 任务 id 写进 job 的 durable 状态，重启后继续轮询；
   - 取消时调用 `DELETE`；
   - 轮询间隔指数退避，上限 30 秒；
   - 网络错误、`429`、`503` 按 `retry_after_seconds` 退避重试，不算失败。
3. **混音**：多轨 Record 用归档时用的同一份 libopus，解码后混成单声道 16 kHz（或厂商推荐的采样率），再编码为 Ogg Opus 上传；单轨直接上传原文件。
   - 解码沿用现有 Record Ogg 的有界解析约束（页数、包大小上限）。
4. **发布**：`segments` 映射为新的 transcript revision 和说话人投影。
   - 厂商说话人编号映射为 Record 内稳定的匿名人物；
   - 没有 `speaker` 时整段归为未知；
   - 人工 override 层、`content.md` 重建、搜索索引走现有入口。
5. **停止后自动转写**：录音停止、归档完成后自动提交 job；没有转写的历史录音保留"开始转录"按钮。
6. **附件转写**：`agenteam speech` 和 Agent 附件 job 改为上传原文件。
   - 格式不在白名单或超限时直接报错，错误信息说明原因；
   - 同步更新 CLI 帮助、`bundled-skills/agenteam-speech-recognition` 的 SKILL.md，以及 `SYSTEM_SKILLS_VERSION`（Rust 和 TS 两处）。
7. **未登录与首次确认**：
   - 未登录 Hub 时，转写入口显示"登录团队账号后可转写"，并跳到设置 → 团队账号；job 不入队。
   - 第一次转写前弹窗说明音频会上传到团队 Hub、由 Hub 调用云端识别、完成后删除。确认结果写入 `config.json`（按配置写入规则：锁内重读合并），设置里可以撤回。
8. **界面状态**：排队中、上传中、识别中、等待网络 / Hub 暂不可用、额度已用完（显示恢复时间）、失败（可重试）。可选：在设置里显示 `usage`。

**验收**

- **AC-S3-1**：回环模拟 Hub 覆盖：成功发布、厂商失败、取消、`429` 退避、Hub 返回 `401` 后刷新重试成功、持续 `401` 进入 `needsRelogin` 且 job 停在"需要登录"、App 重启后继续轮询不重新上传。
- **AC-S3-2**：混音输出可被解码，时长与原轨一致（误差在一帧内）；超出解析上限的文件被拒绝。
- **AC-S3-3**（2026-12-03 按 [`L0_decisions.md`](./L0_decisions.md) 放宽）：旧 revision 与其 override 仍可读且不被覆盖；新 revision 不做声学自动继承，也不向 Hub 增加分轨 / 声学字段；锚点可映射的人工 override 在新 revision 上生效，不可映射的显示“需要重新确认”且不丢数据。
- **AC-S3-4**：未登录、未确认时不会发出任何上传请求。
- **AC-S3-5**：日志和错误信息里没有 token、转写文本、文件内容。

## S4 客户端：删除本地引擎与迁移（AgenTeam，同一分支）

按 PROPOSAL §3.3、§3.4 执行。

1. 删除清单里的本地语音推理 Rust 模块、`media-worker` 两个 crate、资源、脚本、前端组件、i18n 文案。保留宽搜索 `rg -n -i "media.?worker|model.?pack|sherpa|speech-inference|RecordLiveAsr|diariz"`，按下方 AC-S4-1 逐项判定命中用途，不以字面零命中为目标。
2. `scripts/prepare-native-inference.mjs` 只删 speech 部分，**保留文档处理用的 ONNX Runtime**。改完构建一次文档处理资源，确认 OCR 仍然可用。
3. 迁移：
   - 升级时未完成的本地 job 标记失败，原因写"本地识别已移除，请重新转写"；
   - 首次启动时删除一次已下载的模型包目录（只删该模块记录过的路径）；
   - 已发布的旧 revision 原样保留。
4. 文档：
   - 重写 `specs/tech_docs/recording_and_speech_recognition.md`；
   - 更新 `CLAUDE.md` 的项目地图（删 media-worker 两行）和文档路由；
   - 更新 `document_processing.md`、`knowledge_base.md`、`build_resource_preparation.md` 的交叉引用；
   - 更新 `specs/handoff/upstream_cdn_migration.md` 里关于语音的说明。
5. CI 与打包：
   - 删除相关 job 和步骤；
   - `release.yml` 的资源检查列表去掉 `speech-inference`；
   - 测试分类、`test:build-scripts` 同步。

**验收**

用户已确认 S4 的“零残留”指**无本地语音推理残留**。以下保留项不属于本地推理残留：历史兼容字段及其必要读取/校验、RecordStore 说话人投影与人工 override、Hub `diarization` 契约及云端请求/结果映射。它们仍由既有 owner 管理；本次范围修订不改变 §0.3 的历史数据保留红线，也不改变 AC-S3-3 的跨 revision 人工纠错继承要求。

- **AC-S4-1**：宽搜索与依赖/构建/打包入口核对确认，没有本地语音模型下载/安装/加载、sherpa 推理、本地说话人分离、实时 ASR、media-worker 执行或本地推理降级路径。允许保留上述三类非推理用途，以及必要迁移代码、历史交付报告和 CHANGELOG。交付报告须按文件与符号列出剩余命中的用途、保留依据和对应验证；不能整文件豁免或缩窄搜索来隐藏执行残留。历史字段不能重新触发本地执行，纯兼容类型需要从待删 crate 归置到既有 owner，不能因此保留 worker crate/推理资源依赖。数据可读性仍按 AC-S4-2 验证。
- **AC-S4-2**：迁移测试覆盖：旧 job 变失败、模型包目录被删除且不误删其他目录、旧转写和 override 可读。
- **AC-S4-3**：Windows、macOS 的 cargo check 与打包 CI 通过；安装包体积变化写进交付报告（对比 main 的同平台产物）。
- **AC-S4-4**：文档处理（OCR）回归测试通过。

## S5 联调与合并

- **AC-S5-1（手动，真实环境）**：桌面 App 登录真实 Hub 后：
  - 录一段 2 分钟以上的双人对话（同时开麦克风和系统声音），停止后自动转写完成，出现两个说话人，没有重复句；
  - 改一个说话人名字后重新打开，仍然生效；
  - Hub 上对应的音频文件已删除。
- **AC-S5-2**：未登录状态录音正常，转写入口提示登录。
- **AC-S5-3**：`agenteam speech` 转写一个 mp3 附件成功；上传一个不支持的格式时报错清楚。
- **AC-S5-4**：三个仓库的 CI 全部通过。合并顺序：Protocol → Hub（先部署）→ AgenTeam。每一步都要用户授权。
