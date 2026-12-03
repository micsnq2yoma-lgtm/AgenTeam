# 方案：移除本地语音引擎，改由 Hub 统一做云端转写

> 2026-12-03 定稿：用户已确认 §1 全部决策和 §2 三点（改 Hub 原则、仅 Hub 成员可转写、厂商用阿里云百炼录音文件识别）。任务拆分与验收见 [`tasks.md`](./tasks.md)，协作者提示词见 [`PROMPTS.md`](./PROMPTS.md)。涉及三个仓库：AgenTeam（客户端）、AgenTeam-Protocol（契约）、AgenTeam-Hub（服务端）。

## 1. 已定决策

1. **整套本地识别移除**，包括：
   - 语音模型包的下载与安装；
   - sherpa-onnx 推理、本地说话人分离、实时转写；
   - `media-worker` 子进程，以及随包的 `speech-inference` 原生库。
2. **转写统一由 Hub 后台完成**：客户端只和 Hub 通信，识别厂商的密钥只在 Hub 上。
3. **取消录音中的实时转写**：录音时只录音、记笔记、打 Mark，点停止后自动提交转写。
4. **同一个分支交付**：删除本地引擎和接入 Hub 转写一起合并，main 上的转写功能不中断。

## 2. 用户已确认的三点

1. **改 Hub 的原则**。Hub README 现在写着"Hub 不经手任何人的模型流量和第三方凭据"。改成 Hub 转写后：
   - Hub 会**短暂经手录音**；
   - Hub 会**持有团队自己的识别厂商密钥**（这把密钥是团队的，不是用户的）。

   需要把这条原则改成"除转写音频外不经手模型流量；只持有团队自有的识别密钥；音频转写完即删"。
2. **只有登录 Hub 的团队成员能转写**。Hub 只允许受邀成员登录，所以未登录的用户：
   - 录音、笔记、Mark、AI 讨论都照常；
   - 转写入口显示"登录团队账号后可转写"。
3. **识别厂商**：推荐**阿里云百炼的录音文件识别**（Paraformer-v2 / Fun-ASR），理由：
   - 中文效果好，自带说话人分离；
   - 直接收 Ogg Opus，客户端不用转码；
   - Hub 已经接入阿里云（短信），账单在一处。

   它的接口是"给一个可下载的 URL、异步取结果"，所以 Hub 要短暂保存音频，并提供一次性的下载链接（见 §4.2）。

   备选：火山引擎豆包语音（同样是异步接口、带分离）；或 OpenAI 兼容的 `/v1/audio/transcriptions`，比如硅基流动 SenseVoice，最简单但不带说话人分离。

## 3. 客户端（AgenTeam）

### 3.1 保留的 owner

- **`RecordStore`**：仍是 Record、transcript revision、说话人投影、人工改名 / 合并 / 改归属、`content.md` 的唯一权威。已有转写一律保留、可读、可导出。
- **`RecordingManager`**：仍负责采集、Ogg Opus 归档、暂停 / 恢复 / 停止 / 恢复录音、wake lock。归档写入在 app crate 里，不依赖 media-worker。
- **`SpeechRecognitionManager`**：仍是 durable speech job 的 owner，负责：
  - 队列、重试、取消、退出收敛；
  - 向 `RecordStore` 发布结果的授权。

  只把"执行"从 worker generation 换成 Hub 请求，不新建第二个 job owner。

### 3.2 新的执行路径

1. **停止录音**：`RecordingManager` 完成归档后，提交一个 `RecordBackfillAsr` job（沿用现有的"停止后自动收尾"入口），不再需要用户点"开始转录"。
   - 对没有转写的历史录音，"开始转录"按钮保留，走同一个 job。
2. **准备音频**：麦克风和系统声音是两条音轨。分别上传，会因为扬声器回声把同一句话转写两遍；本地 AEC 和回声判断也随 worker 一起删掉了。所以：
   - 在 app crate 里用归档时用的同一份 libopus，把多轨**解码并混成单声道**，再编码成一个 Ogg Opus 上传；
   - 说话人交给厂商的分离结果。
   - 单轨录音直接上传原文件。
3. **调用 Hub**：通过 `hub_account` 已有的带 token 请求（单飞刷新、只有 401 才失效）：
   - 先创建任务并上传音频，然后轮询结果；
   - 轮询间隔指数退避，上限 30 秒；
   - 任务 id 写进 job 的 durable 状态，App 重启后接着轮询，不重新上传。
4. **发布结果**：把 Hub 返回的 `{start_ms, end_ms, text, speaker}` 映射成一个新的 transcript revision：
   - 厂商的说话人编号映射成 Record 内稳定的匿名 `Speaker A/B/C`；
   - 人工 override 层不变。
5. **Agent 附件转写**（`agenteam speech` / 附件 job）走同一条路径：
   - 白名单格式（Hub 契约列出）的原文件直接上传，不在本地解码；
   - 格式或大小超限时直接报错，说明原因。
6. **首次使用确认**：第一次转写前弹窗说明"音频会上传到团队 Hub，由 Hub 调用云端识别，完成后删除"，用户确认后记住选择。设置里可以撤回。

### 3.3 删除清单（实现时以 `rg` 为准）

删除与零残留验收限定为**本地语音推理**。用户已确认允许保留历史兼容字段及其必要读取/校验、RecordStore 说话人投影与人工 override、Hub `diarization` 契约及云端映射；它们不是本地推理实现。宽搜索仍保留，逐项说明剩余命中的依据，具体标准见 [`tasks.md` AC-S4-1](./tasks.md#s4-客户端删除本地引擎与迁移agenteam同一分支)。不得借兼容之名保留模型加载、本地推理或降级执行路径；跨 revision 人工纠错继承仍须满足 AC-S3-3。

- **Rust**：
  - `speech_model_pack_manager.rs`、`local_inference.rs` 中 speech 部分；
  - `speech_recognition.rs` 里 worker generation / live ASR / 本地 diarization / model pack 的执行代码与命令（`cmd_speech_model_pack_*`），保留必要历史兼容字段；
  - `src-tauri/media-worker/`、`src-tauri/media-worker-protocol/` 整个 crate 及依赖接线；Record/Recording 所需的非推理纯类型先归置到既有 owner，不能保留对待删 crate 的依赖；
  - `management_api.rs`、`record_analytics.rs` 里仅服务本地推理的字段。
- **资源与脚本**：
  - `tauri.conf.json` 的 `speech-inference` 资源；
  - `scripts/prepare-native-inference.mjs` 的 speech 部分（注意 ONNX Runtime 与文档处理共用，**只删 speech 那一半**）；
  - `prepare-speech-*`、`package-speech-model-set*`、`speech-*benchmark*`、`speech-quality-*`、`sherpa-source-extraction*`、`speech-inference-resource-cache*`、`media-worker-*-client.mjs`；
  - `publish_speech_model_set.sh`；
  - `package.json` 里对应的脚本和 `test:build-scripts` 条目。
- **前端**：
  - 设置里的 `SpeechModelResourceControls`；
  - `RecordDetail` / `TaskCenter` / `RecordingSourceDialog` 里的实时转写和模型状态；
  - i18n 文案。
- **文档**：
  - `recording_and_speech_recognition.md` 重写为"录音 + Hub 转写"；
  - `CLAUDE.md` 的项目地图删掉 media-worker 两行，文档路由里的语音模型包改为 Hub 转写；
  - `document_processing.md`、`knowledge_base.md` 里的交叉引用。

### 3.4 升级迁移

- 升级时还在本地排队或执行的 speech job，标记为失败，原因写"本地识别已移除，请重新转写"，不自动重提交。
- 已下载的模型包目录在首次启动时删除一次，释放磁盘空间；只删本模块记录过的目录。
- 旧的 live transcript 片段视为已发布的 revision，保留。

## 4. 契约与 Hub

### 4.1 契约（先改 AgenTeam-Protocol）

新增 `hub-api/speech.openapi.yaml`：

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/v1/speech/jobs` | 上传音频（`Content-Type` 必须在白名单内），可选 `language`、`diarization`、`speaker_count_hint`；返回 `202 {job_id}`。超限返回 `413`，额度用完返回 `429 quota_exceeded`（带 `retry_after_seconds`） |
| GET | `/v1/speech/jobs/{id}` | `{state: queued\|running\|succeeded\|failed, segments?, error?}`；只有任务创建者能读 |
| DELETE | `/v1/speech/jobs/{id}` | 取消，并立即删除音频与结果 |
| GET | `/v1/speech/usage` | 本人今日 / 本月已用分钟数与上限，客户端可以展示 |

`segments` 是 `[{start_ms, end_ms, text, speaker?}]`，Hub 负责把不同厂商的结果统一成这个形状。错误沿用 `{"error":{"code","message","retry_after_seconds?"}}`。

### 4.2 Hub 实现要点

- **上传**：只有这个接口放宽请求体上限，建议 200 MiB；流式写入临时目录，不整块读进内存；校验 `Content-Type` 和文件头。
- **厂商下载链接**：Hub 生成一次性、10 分钟有效的随机 token，开放 `GET /v1/speech/blobs/{token}` 给厂商拉取音频，用完失效。
- **任务执行**：后台任务向厂商提交并轮询，结果规范化后写进 PostgreSQL。
- **删除**：任务结束（成功 / 失败 / 取消）立即删除音频；结果 24 小时后删除。定时清扫兜底。
- **额度与限流**：每人每日、每月的转写分钟数上限可配置，另有全站并发上限，防止账单失控。管理员接口能查用量。
- **日志**：不记录音频、转写文本、blob token；有测试守护（沿用现有的日志脱敏测试）。
- **配置**：厂商密钥放在 Hub 的配置或环境变量里，不进仓库；`hub.example.toml` 只写占位。
- **测试**：用假厂商（回环 HTTP）覆盖成功、失败、超时、取消、额度用尽、blob token 过期或重放、重启后继续轮询。

## 5. 交付顺序（同一轮合并）

1. AgenTeam-Protocol：`speech.openapi.yaml`。
2. AgenTeam-Hub：转写服务，先接假厂商测试，再接真实厂商（credentialed 测试单独跑）。
3. AgenTeam 客户端：
   - Hub 转写引擎；
   - 停止后自动转写、附件转写、首次确认；
   - 删除本地引擎；
   - 迁移、文档。

   用回环模拟 Hub 测试。
4. 三个仓库的 CI 都通过、在真实环境用一段双人录音走通之后，一起合并。

## 6. 风险

- **断网或 Hub 不可用**：转写排队、自动重试，录音不受影响。界面显示"等待网络 / Hub 暂不可用"。
- **长录音**：厂商单文件的时长和大小有上限，超限时 Hub 负责切分和拼接，客户端只上传一次。
- **混音后说话人分离变差**：近讲加远场混在一起，厂商的分离效果要实测。不理想时可以退回到分轨上传、Hub 端去重，届时再讨论。
