# S4 验收范围文档：独立只读审查

审查日期：2026-12-03。结论：**通过本轮文档范围审查，未发现需要修改的阻断问题。此结论不是 S4 实现验收，也不是 UI 验收。**

审查对象：`E:/ArmBuild/speech-s4-acceptance`，分支 `dev/speech-s4-acceptance`，HEAD/base 为 `e942fbc8fb7c49fbce5e8e5a7acdd971a54b555b`。工作树仅有 `specs/handoff/cloud_speech/tasks.md`、`PROPOSAL.md` 两份已跟踪文件改动，以及新增 `delivery/S4.md`；index 无暂存改动。

已先读根 `AGENTS.md`（指向 `CLAUDE.md`）、`CLAUDE.md` 和 `specs/handoff/README.md`，并核对架构的 owner/持久权威，以及现状语音文档的 RecordStore 与人工锚点边界。随后只读检查基线 diff、新增交付文件及相关原文。

## 核对结果

| 检查项 | 证据与结论 |
|---|---|
| 与批准范围一致 | `tasks.md:180` 和 `PROPOSAL.md:68` 把零残留限定为本地语音推理，明确三类非推理保留项：历史兼容字段及必要读取/校验、RecordStore 说话人投影与人工 override、Hub diarization 契约与云端映射。没有扩大为保留本地执行的授权。 |
| 宽搜索未被削弱 | `tasks.md:162` 原搜索表达式逐字保留；`:182` 额外要求核对依赖、构建和打包入口，按文件与符号记录剩余命中用途、依据和对应验证，禁止整文件豁免或缩窄搜索。由“字面零命中”调整为“逐项判定本地推理残留”，符合用户本次决定。 |
| 兼容不能藏执行依赖 | `tasks.md:182` 禁止模型下载/安装/加载、sherpa、本地分离、实时 ASR、media-worker 执行和本地降级。历史字段不能触发本地执行；`PROPOSAL.md:73` 要求纯类型归置后删除两个 crate 及依赖接线，不允许以兼容为由留住 worker 或推理资源。 |
| 历史与云端功能保护 | `tasks.md:36` 历史音频、转写及人工改名/合并/改归属完整保留红线未改；`:167` 已发布 revision 原样保留，`:183` 仍要求旧转写/override 可读及目录删除不误伤；`PROPOSAL.md:94` 旧 live 片段保留未改。新增例外避免把 RecordStore 投影或 Hub diarization 误判为应删推理。 |
| OCR 等非语音依赖保护 | `tasks.md:163`、`PROPOSAL.md:77` 保留文档处理 ONNX Runtime 的要求未改，AC-S4-4 也未改。 |
| 未放宽 AC-S3-3 | `tasks.md:154` 跨 revision 人工 override 仍生效的原验收未改；三个修订文件均说明此次不能解决或豁免该要求。 |
| 未冒充 S4 完成 | `delivery/S4.md:1` 标题和开头明确本地引擎删除尚未实施；验收表逐项写明未实施/未验证，文档检查和待回读 CI 没有冒充产品验收。 |
| 表述与链接 | 新增 `PROPOSAL.md:68` 的相对目标 `tasks.md` 存在；所写片段与 `tasks.md:158` 的 S4 标题对应，AC-S4-1 位于该节。§0.3、AC-S3-3、AC-S4-2 交叉引用存在且语义一致。未发现断链或相互矛盾的新增表述。 |

## 验证范围与证据

本审查独立执行 `git diff --check e942fbc8`，退出码 0；读取 tracked diff、对新增文件执行只读 no-index diff，并检查状态/index。Git 只提示后续写入时 LF 会转为 CRLF，无 whitespace error。

主 Agent 已报告文档链接测试 4/4、`verify-agent-docs` 的 42 routes/61 docs 及三份文件额外链接检查通过；本审查核对了交付报告如实记录这些结果，未重复运行上述 Node 检查。`checkLocalDocLinks` 源码明确不检查 fragment 语义，本审查额外人工核对新增片段与目标标题；未做浏览器跳转或 UI 测试。

审查快照 SHA-256：

- `tasks.md`：`10DB026F6FFF956CB3D9F7F040F5C53D786BA98F66F9329A6EC930D8CDDC853B`
- `PROPOSAL.md`：`C258DA492D3BF98FDC4FB0BD4F35B94AC51FE3B1308B3EBD486D17E155AD9AA7`
- `delivery/S4.md`：`3F86694688E78D8C47942844ED835E4B6CC602A1E48CD27BF346A74D1E9197CD`

本审查没有修改该 worktree、index 或产品源文件，没有构建、安装、网络变更或提交。仅写本报告。没有读取密钥或用户音频/转写数据。

正式 CI 尚未由本审查核验；S4 删除、迁移、逐项剩余命中清单、跨平台构建/打包/体积、OCR 回归以及 AC-S3-3 人物跨 revision 继承均不在本轮完成结论内。
