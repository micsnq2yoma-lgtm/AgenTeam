# 智能体记忆交接（2026-12-21）

> 交接方：Claude。接收方：执行 M1 的协作者。
> 设计见同目录 [`PROPOSAL.md`](./PROPOSAL.md)。本文只说明怎么接手：前置条件、M1 任务拆分、验收和停下来问用户的时机。
> 合并到 `main`、推送 tag、发布仍需用户明确授权；验收通过只表示可以申请合并。

## 1. 一句话现状

方案已写完，**8 项决策尚未拍板**（PROPOSAL §需要拍板的决策，每项都有推荐）。代码基础是 P0（[PR #384](https://github.com/micsnq2yoma-lgtm/AgenTeam/pull/384)：资料池、知识库范围、记录投影器、知识流），该 PR CI 已全绿，等待用户合并。M1–M4 均未开工。

## 2. 开工前提

| 前提 | 说明 |
|---|---|
| P0 已合入 `main` | M1 全部建立在资料池、`KnowledgeScope`、`SourceProvenance`、`RecordProjector` 之上；P0 未合并时不要开工，也不要基于 P0 分支开发 |
| 决策 1、5、6、7、8 已拍板 | 这五项决定 M1 的数据 owner 和默认值。用户未在 PROPOSAL 中给出决定前，向用户确认，不要直接按推荐执行 |
| 决策 2、3、4 | 属于 M2 / M3（Chrome 本机通道、感知宿主进程、本机 MCP），M1 不涉及；它们是新的通信方式或进程类型，开工前还要过路线图中的门槛 |

## 3. 必读

- 根目录 `CLAUDE.md`；`specs/ARCHITECTURE.md` 的知识库与 Session 章节。
- `specs/tech_docs/knowledge_base.md`，重点是 K13（物理整理与日志）、K14（反馈）与 K22（资料池、范围、记录投影；P0 合入后出现）。
- `specs/tech_docs/assistant_profile.md`（画像与单向同步，决策 1 会改动它）。
- `specs/tech_docs/recording_and_speech_recognition.md`、`specs/tech_docs/plaud_connector.md`（M1 的两个现有数据源）。
- `specs/tech_docs/pit_of_success.md`、`specs/handoff/README.md` 的开发流程。

## 4. M1 任务拆分

M1 不新增任何感知来源，只用录音 / 记录、Plaud 和 P0 资料池，把记忆模型、摄取网关、脱敏和可见的整理跑通。建议按下表顺序推进，每项独立分支、独立 PR。

| 任务 | 内容 | 依赖 | 关键验收 |
|---|---|---|---|
| MEM-1 记忆模型 | 在 Rust `KnowledgeStore` 上增加记忆类型（情节、资料、事实、实体、Agent 笔记）、状态（增加已归档、已遗忘 + 无正文墓碑）、可见范围（用户级 / 团队级 / 项目级 / Agent 私有）、敏感级别；事实带生效时间与取代关系 | P0 | 旧库与旧数据无损升级；墓碑阻止同一 `externalId` 被重新采集；范围过滤进入检索查询，而不是结果后过滤 |
| MEM-2 摄取网关 | `MemoryIngestGateway`：把 `publish_projected_source` 通用化，校验插件身份、按 `externalId + version` 去重更新、决定直接收录或进收件箱；记录投影器与 Plaud 改为经网关提交 | MEM-1 | 网关是写入原始记忆的唯一入口（加静态检查或测试守住）；重复提交幂等 |
| MEM-3 隐私管线 | 硬过滤（不可关，只记计数）、按插件的可选脱敏（规则识别，稳定占位符 `[手机号#1]`）、出站脱敏点（云端模型、在线向量） | MEM-2，决策 5 | 硬过滤命中内容不落盘；选择“占位符”的字段原文不落盘；出站请求不含被标记字段，敏感记忆整条不出站 |
| MEM-4 插件清单 | 解析 `agenteam-plugin.json` 的 `sensor` 面；M1 只接受官方内置插件；feed 由清单声明，不再写死在代码里 | MEM-2 | 录音 / 记录、Plaud 以清单形式注册；未签名或第三方清单被拒绝 |
| MEM-5 整理器 v1 | 规则任务（去重拼接、实体、遗忘与压缩）在 Rust；提炼事实、合并冲突、回顾交给现有整理 Task；整理日志、逐条与整轮撤销、用户改动锁定、每日 token 预算与“仅本地规则”模式 | MEM-1、MEM-3，决策 7、8 | 每条派生记忆带证据引用且可解析回原文；撤销后状态与整理前一致；超出预算顺延而不是失败 |
| MEM-6 画像并入 | 按决策 1 把画像迁入 App 级记忆存储，工作区 `03-USER.md` 改为只读投影，下线 `profile_sync` 单向同步 | MEM-1，决策 1 | 迁移无损（含旧式自由格式文件）；各 Runtime 读到的画像内容不变；回滚路径写进交付报告 |
| MEM-7 CLI | `agenteam memory` 命令组（搜索、时间线、读取、记下、忘掉）；`agenteam kb` 作为别名保留一个大版本；内置 Skill 同步更新 | MEM-1、MEM-2，决策 6 | Agent 只能读到其可见范围内的记忆；记下的内容默认落在当前项目范围 |
| MEM-8 记忆中心 | 启动页“对话 ⇄ 记忆”；左栏六项：记忆流、整理动态、我、人与项目、资料库、插件与隐私；Agent 设置中的记忆范围 | MEM-1 至 MEM-7 | 遵守 `specs/DESIGN.md` 极简文案；中英文 i18n 齐全；DOM 测试覆盖撤销、忘掉、改范围 |

代码不改名：Rust 模块、Tauri 命令、存储目录继续叫 `knowledge`，“记忆”只出现在产品文案和新 CLI 层。

## 5. 红线

- 原始记忆不可改写；整理层只能写派生记忆。
- 脱敏由 AgenTeam 在落盘前和出站前执行，不信任插件自报。
- 硬过滤不提供关闭选项。
- 外部程序（扩展、第三方插件、外部 AI）不直接读写存储；M1 不开放任何新的外部写入入口。
- 默认测试不依赖外网、真实密钥或真实用户目录；不提交任何用户记忆样本。

## 6. 何时停下来问用户

- 任何一项决策未拍板，或执行中发现推荐项行不通。
- 需要新的状态 owner、进程或通信模式（包括提前做 M2 / M3 的任何部分）。
- PROPOSAL 与代码现状冲突。
- 某条验收无法满足或无法在当前环境验证（如实写“未验证”，不写成通过）。

## 7. 交付

按 `specs/handoff/README.md` 的开发流程：每项任务的交付报告放在 `delivery/MEM-<n>.md`，自检结论放在 `acceptance/MEM-<n>.md`；实现合入后把现行规范写进 `specs/tech_docs/knowledge_base.md`（或新建 `agent_memory.md` 并在 `CLAUDE.md` 路由表登记），并更新 `specs/handoff/README.md` 中本目录的状态。
