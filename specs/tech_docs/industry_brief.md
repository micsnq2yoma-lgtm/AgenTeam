# 行业简报（Industry Brief）

用户给一个主题或几个关键词，AgenTeam 按计划时间（默认每天 08:30）把相关新闻整理成简报，推送到创建它的对话（桌面或 IM）。它是一个默认关闭的官方插件，**不新增任何进程、通信模式或状态 owner**：调度、Detector、通知全部复用 Task Center。

## 组成与 owner

| 部分 | 位置 | owner / 职责 |
|---|---|---|
| 官方插件条目 | `src/shared/unifiedPlugin.ts` → `OFFICIAL_PLUGIN_SPECS`（`industry-brief`） | 插件中心展示与全局开关；只携带一个 Skill |
| 系统技能 | `bundled-skills/agenteam-industry-brief/SKILL.md` | 创建、执行一期、反馈、删除流程；Rust `cmd_sync_system_skills` 按 `SYSTEM_SKILLS_VERSION` 强制同步 |
| Detector | `scripts/collect.mjs`（command Detector 协议 v1） | 抓取 → 规范化 → 去重 → 过滤 → 打分 → handoff |
| 主题 CLI | `scripts/brief.mjs` | 主题配置与反馈的唯一写入口；生成生产 Trigger |
| 核心逻辑 | `scripts/lib.mjs` | 纯函数 + 主题状态文件读写；零依赖 |
| 主题数据 | `$AGENTEAM_SKILL_DATA_ROOT/agenteam-industry-brief/topics/<id>/` | 由 `brief.mjs` / `collect.mjs` 独占写入；Skill 更新不触碰 |
| 调度与投递 | 每个主题一条 recurring Task，带 `--tags industry-brief` | TaskStore 唯一权威：时间、启停、删除、通知 |
| 抽屉主题列表 | `src/renderer/features/plugins/IndustryBriefTopicsSection.tsx` | 只读 `taskList({tag})`，启停 / 删除走既有 Task 命令；不读 skill-data。新建主题只在对话中进行（需要绑定投递会话、由 `brief.mjs` 写配置），抽屉只附一条可复制的示例提示词 |

主题配置与 Task 是两份事实：配置（关键词、信源、反馈）归 `topic.json`，调度与生命周期归 TaskStore。`topic.json.taskId` 只是回链，不是权威。抽屉删除 Task 不清理 skill-data 目录（孤儿配置无害，`brief.mjs list` 中 `taskId` 指向已删除 Task）；Skill 的删除流程两者都删。

## 主题目录

```text
topics/<id>/
  topic.json           主题配置（schemaVersion 1）
  trigger.json         生产 Trigger（绝对路径的 node + collect.mjs，无 fixture）
  seen.json            { key: lastSeenMs }，30 天滚动；key 为 URL 指纹或标题指纹
  pending.json         最近一次 Detector 交付的候选与 acknowledgedAt
  last-delivered.json  最近一期实际入选条目（按简报顺序），供“第 N 条”反馈解析
  digests/<date>.md    每期简报原文
```

所有 JSON 写入为临时文件 + rename，崩溃不会留下半个文件。

## 一次运行

1. Task schedule 到点 → harness 运行 `node collect.mjs --topic <id> --data-root <dir>`（bare `node` 解析为内置 Node 24）。
2. 若存在代理环境变量而 `NODE_USE_ENV_PROXY` 未设置，脚本以该变量重新执行自身一次：Node 的 `fetch` 只在启动时读取该开关，否则会绕过 AgenTeam 注入的代理。
3. 按主题信源并发请求（每请求 15 s 超时，并发 6）。GDELT 合并为单个 OR 查询（其限流约 5 s 一次）；HN / Reddit / GitHub / arXiv 跳过含 CJK 的查询词。
4. 规范化：解开聚合器跳转（Bing `url` 参数）、去跟踪参数、排序 query；过滤超出 `lookbackHours` 的旧闻、屏蔽域名、不满足关键词规则或命中 `mutedTerms` 的条目；`seen` 中已出现过的丢弃。
5. 聚类：URL 指纹相同或标题 bigram Jaccard ≥ 0.6 归为同一事件，合并来源数。
6. 打分：信源权重 × (0.35 + 新鲜度) × 跨源加成 × 标题命中加成 × 热度加成 × 反馈加成；取前 40 条。
7. 总是 `activate`。无候选时 `handoff.data.empty = true`，AI 固定回复「【行业简报】<主题>：今天没有新消息」。
8. 所有信源都失败才视为 harness failure（exit 1）：recurring Task 有界退避，连续 3 次进入 Blocked。部分信源失败只记录在 `stats.sourceErrors`。

### 不丢条目的确认机制

Detector 交付时把候选的指纹写入 `seen`，并写 `pending.json`（`acknowledgedAt: null`）。AI 写完简报后调用 `mark-delivered` 才确认本批次。若 AI 回合失败、未确认，下一次运行把上批仍在时间窗内的候选重新置顶交付（carry-over），不会因 Detector 已写 `seen` 而丢失。已确认批次中未入选的候选不再出现。

`invocation.cause = "test"`（`agenteam task trigger test`）与 `--dry-run` / `brief.mjs preview` 不写任何状态；`check-now` 与定时运行写状态。

## 投递

话题 Task 默认 `single-session` 绑定创建时的会话。IM 中创建时，执行会话就是通知目标会话，Rust `ChannelOwner::deliver_notification` 直接 `send_text` 原文发送；桌面中简报直接出现在该会话。用户可在同一对话就地反馈（“第 3 条不相关”）。若绑定会话已更换，结果走 Inbox 由目标会话转述；Skill 规定以 `【行业简报】` 开头的结果原文转发。

## 默认关闭

纯 Skill 型官方插件没有独立的配置开关，其全局状态就是 `skills-config.json` 的禁用列表，`defaultEnabled: false` 本身不生效。`seedSkillsDisabled: true` 让 `seedBundledSkillsAt` 在**首次**见到该 Skill 时把它加入 `disabled`，并在 `seeded` 中记下已应用默认值；之后用户打开插件不会被下次启动改回。

## 信源

| id | 默认 | 说明 |
|---|---|---|
| `bing` | ✓ | Bing 新闻 RSS；中文只用 `setlang=zh-hans`（带 `mkt=zh-CN` 会被重定向到首页） |
| `gdelt` | ✓ | GDELT DOC API，单个 OR 查询 |
| `hn` | ✓ | HN Algolia，近 `lookbackHours` 的 story |
| `reddit` | | 搜索 RSS；无 OAuth 时频繁 429/404 |
| `github` | | 仓库搜索（近期 push），权重低于新闻 |
| `arxiv` | | arXiv API |
| `googleNews` | | 非正式接口，仅用户明确要求时加入 |
| `rss` | | 用户提供的 RSS/Atom，权重最高 |

## 验证

- `src/server/industry-brief-skill.unit.test.ts`：关键词规则、URL 规范化、Feed 解析、聚类与过滤、carry-over、handoff 体积上限、空日激活。
- `src/server/industry-brief-scripts.integration.test.ts`：以真实子进程运行 `brief.mjs` / `collect.mjs`（始终 `--fixture`，无网络）：生产 Trigger 不含 fixture、确认前重复交付、确认后空日、test 运行不提交、全部信源失败退出 1、反馈生效。
- `src/server/industry-brief-skill-contract.unit.test.ts`：SKILL.md 中每条 `agenteam task …` 与 `brief.mjs …` 命令及其参数真实存在；插件默认关闭；Task 标签与抽屉一致。
- `src/renderer/features/plugins/IndustryBriefTopicsSection.test.tsx`：按标签列出、启停走 Task 命令、删除需确认、示例提示词可复制。
