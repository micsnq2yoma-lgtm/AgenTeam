# S1 / S2 / Cuse 迁移审查意见与修改清单（2026-12-03）

审查对象（均 CI 全绿，均未合并）：

| 仓库 | 分支 | 审查时的 head |
|---|---|---|
| AgenTeam-Protocol | `feat/speech-contract` | `5637e4f` |
| AgenTeam-Hub | `feat/speech-transcription`（包含 provider-adapter / blob-grants / restore-accounting 三个分支） | `ca8ae00` |
| AgenTeam | `dev/cuse-manifest-relocation` | `b4f34012` |

合并顺序不变：Protocol → Hub → AgenTeam，每一步由用户授权。改完后在各自交付报告里逐条写出处理结果和验证证据；做不到的写明原因，不要自行改变下面的用户决策。

## 用户决策

- **D1 调大分块（解决长录音被拆成很多说话人）。** 现在每 10 分钟（`chunk_ms` 默认值）切一块分别提交厂商，说话人标签写成 `<块起点>-<id>`。一段 1 小时的两人会议最多出现 12 个说话人，跨块的句子也会被切断，违反契约里“标签在同一任务内稳定”的要求。用户决定：**在部署上限之内的录音只提交一次厂商任务**。只有超过厂商自身限制时才分块，并在文档中写明这是已知限制。
- **D2 接受“成功但从未被读取的结果不计费”。** 结果过期或恢复备份时，`confirmed` 用量会释放。正常客户端读取一次结果就会转为 `collected` 并计费。保持现状，在 `docs/speech-media.md` 或 README 的额度说明里写清楚这条规则及原因。

## Hub（`feat/speech-transcription`）

### H1 调大分块（D1，必须）
- 默认 `chunk_ms` 不小于 `max_decoded_seconds`（当前 4 小时），使部署上限内的录音只占一个厂商任务；`MediaConfig::validate` 拒绝小于该值、又没有理由的配置，或在文档中说明何时允许更小的值。
- 先核实 Paraformer-v2 异步文件识别的单文件限制（大小、时长），在 `docs/speech-media.md` 写明来源和取值。16 kHz 单声道 16 bit WAV 约 115 MB/小时，4 小时约 460 MB。如果超过厂商限制，或者下载太慢，可以改为上传无损压缩块（例如 FLAC），但样本对齐和逐字节一致的验收不能放宽。
- 按大块重新核算解码与传输的资源上限：`cpu_seconds`、`chunk_timeout_seconds`、磁盘预算，以及厂商在 10 分钟授权内领取后的大文件传输时长。不得用放宽固定 CPU 上限来换通过，需要调整时写明依据。
- 只有一个块时，说话人标签直接用厂商 id，不加块前缀；多块路径保留现有前缀，并在契约允许的范围内写进文档。
- 验收：
  - 长于 10 分钟的合成录音只产生一次 `submit`；
  - 说话人标签不带块前缀；
  - 回环假厂商测试覆盖单块和超限多块两条路径；
  - Bookworm 媒体套件全绿。

### H2 接收文件前先预检额度（建议改）
现在额度判断发生在完整上传、探测或解码之后。额度已经用完的成员要先传完最多 200 MiB 才会收到 429。在 `ingest` 之前用 `admission_usage` 做一次便宜的预检：剩余日或月额度为 0 时直接返回 429 和重置时间。已有的事务内判断保留不动，它才是权威判断。
验收：额度为 0 时请求体不落盘，返回 429 和 `Retry-After`。

### H3 厂商短暂故障的重试（建议改）
`process` 里的轮询在连续 3 次 `Unavailable`（约 2+4+8 秒）后就让整个任务失败。长录音会因为十几秒的波动前功尽弃，用户还要重新上传。改为在 6 小时任务期限内指数退避，上限例如 60 秒，并持续保留厂商任务 ID。提交阶段的不确定结果仍按现有规则失败，不重复提交可计费任务。
验收：假厂商连续失败 N 次后恢复，任务最终成功，且没有重复提交。

### H4 任务内额度错误的重试时间（小修）
`Failure::Quota` 的 `retry_after_seconds` 写死为 30。改为与上传路径相同的日或月重置时间，或者省略该字段。

### H5 上传超时（小修）
上传路由超时为 600 秒，200 MiB 需要大约 350 KB/s 以上的上行，慢网络会超时失败。按上传大小上限和合理的最低上行重新取值，或者改为“空闲超时”。在 README 部署说明里写明取值。缺少时长信息的文件（例如浏览器 WebM）会在请求内解码首块，这段时间也要算进去。

### H6 清理过时文档（必须）
- `docs/delivery/S2.md` 后半段的历史记录仍写着“当前未通过验收”，验收映射表写着“HTTP、厂商、额度……未实现”。把历史部分移到单独的历史文件，或明确标注为历史，让 `S2.md` 只描述当前状态。
- `crates/hub/src/speech/mod.rs` 的模块注释仍说 “durable S2 job/Store integration is pending”，需要更新。

### 不在本轮
AC-S2-5（真实阿里云调用）、部署、DNS、公网回调在 S5 联调中做，本轮不要求。

## Protocol（`feat/speech-contract`）

- **P1（必须）**：`.github/workflows/contracts.yml` 的 push 触发分支删掉 `feat/speech-contract`，只保留 `main`；`pull_request` 已经覆盖分支验证。
- **P2（小修）**：`UsageWindow.used_minutes` 的说明改成英文，与全文一致。语义不变：只计已确认（已结算）的分钟数，不含进行中的任务。
- **P3（随 D1）**：如果 H1 改变了多块时说话人标签的说法，同步更新 `Segment.speaker` 的说明。单块的情况不需要改契约。
- 说明：契约引用的 L0 决策文档在 AgenTeam `dev/decisions-l0` 分支上，由用户决定合并，协作者不需要处理。

## AgenTeam（`dev/cuse-manifest-relocation`）

- **C1（必须）rebase 到最新 main。** 分支与 main 在 `src/server/session-transcript/builtin.integration.test.ts` 冲突，因为 main 已经有同样的修复 `7b66b401`（await asynchronous permission request publication）。丢掉分支上的 `4fdeb610`，不要手工合并出第二份等待逻辑。`dev/hub-speech` 上的同一提交 `1b118063` 也要按同样方式处理。
- **C2（小修）**：`verify-local.mjs` 不带参数运行时，因为发布目录没有入库而失败，且只打印错误类型。改为打印用法提示和失败原因（只打印安全的固定信息，不打印路径以外的内容）。
- 已复核：重定位工具测试 65 项通过，入库的候选清单可以逐字节重放，生效锁没有改动。切换 `FEED` 与生效锁仍按“先服务器后客户端”另行提交。

## 交付时的检查

- 三个仓库的 CI 全绿，不跳过、不放宽测试。
- 交付报告逐条列出 H1–H6、P1–P3、C1–C2 的处理结果和证据（提交、CI 链接），并说明 H1 的厂商限制来源和最终取值。
