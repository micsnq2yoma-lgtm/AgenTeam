# 行业简报（Industry Brief）

用户给一个主题或几个关键词，AgenTeam 按计划时间（默认每天 08:30）把相关新闻整理成简报，推送到创建它的对话（桌面或 IM）。它是一个默认关闭的官方插件，不新增进程：调度、Detector、通知全部复用 Task Center。唯一新增的机制是付费信源的**凭据代理**（Rust `brief_sources`，见「付费信源」）：API Key 只在 Rust 侧，Detector 拿一次性授权经 Management API 代发请求。

## 组成与 owner

| 部分 | 位置 | owner / 职责 |
|---|---|---|
| 官方插件条目 | `src/shared/unifiedPlugin.ts` → `OFFICIAL_PLUGIN_SPECS`（`industry-brief`） | 插件中心展示与全局开关；只携带一个 Skill |
| 系统技能 | `bundled-skills/agenteam-industry-brief/SKILL.md` | 创建、执行一期、反馈、删除流程；Rust `cmd_sync_system_skills` 按 `SYSTEM_SKILLS_VERSION` 强制同步 |
| Detector | `scripts/collect.mjs`（command Detector 协议 v1） | 抓取 → 规范化 → 去重 → 过滤 → 打分 → handoff |
| 主题 CLI | `scripts/brief.mjs` | 主题配置与反馈的唯一写入口；生成生产 Trigger |
| 核心逻辑 | `scripts/lib.mjs` | 抓取编排、聚类打分、主题状态文件读写；零依赖 |
| 信源目录与解析 | `scripts/sources.mjs`、`scripts/text.mjs` | `SOURCE_CATALOG`、关注账号格式、请求构造与各信源响应解析；纯函数 |
| 服务商目录 | `src-tauri/src/brief_sources/providers.json`（编译进二进制） | 付费服务商、鉴权方式、端点白名单与参数白名单；脚本侧 `provider` 名必须与之一致（parity test） |
| 凭据与用量 | `src-tauri/src/brief_sources/mod.rs` | Key 存系统钥匙串（`AgenTeam.BriefSources.v1`，不可用时 0600 文件），连接状态 / 余额 / 每日用量与上限写 `~/.agenteam/plugins/industry-brief/sources.json`；两者都只由 Rust 写 |
| 抽屉「信源账号」 | `src/renderer/features/plugins/IndustryBriefSourcesSection.tsx` | 连接（先校验再保存）、测试、每日上限、断开；只走 `cmd_brief_sources_*`，Key 不回显 |
| 主题数据 | `$AGENTEAM_SKILL_DATA_ROOT/agenteam-industry-brief/topics/<id>/` | 由 `brief.mjs` / `collect.mjs` 独占写入；Skill 更新不触碰 |
| 调度与投递 | 每个主题一条 recurring Task，带 `--tags industry-brief` | TaskStore 唯一权威：时间、启停、删除、通知 |
| 抽屉主题列表 | `src/renderer/features/plugins/IndustryBriefTopicsSection.tsx` | 只读 `taskList({tag})`，启停 / 删除走既有 Task 命令；不读 skill-data。新建主题只在对话中进行（需要绑定投递会话、由 `brief.mjs` 写配置），抽屉只附一条可复制的示例提示词 |

主题配置与 Task 是两份事实：配置（关键词、信源、反馈）归 `topic.json`，调度与生命周期归 TaskStore。`topic.json.taskId` 只是回链，不是权威。抽屉删除 Task 不清理 skill-data 目录（孤儿配置无害，`brief.mjs list` 中 `taskId` 指向已删除 Task）；Skill 的删除流程两者都删。

## 主题目录

```text
topics/<id>/
  topic.json           主题配置（schemaVersion 2：sources / follow / feeds / pages / apis …）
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
3. 按主题信源构造请求并发执行（普通请求 15 s、付费代理请求 45 s 超时，并发 6）。GDELT 合并为单个 OR 查询（其限流约 5 s 一次）；不支持中文的信源跳过含 CJK 的查询词；每个关键词型付费信源最多 2 个查询，关注账号最多 20 个。热榜请求与正文请求并行，但只产出热度信号（见「热榜」）。
4. 规范化：解开聚合器跳转（Bing `url` 参数）、去跟踪参数、排序 query；过滤超出 `lookbackHours` 的旧闻、屏蔽域名、不满足关键词规则或命中 `mutedTerms` 的条目；`seen` 中已出现过的丢弃。
5. 聚类：URL 指纹相同或标题 bigram Jaccard ≥ 0.6 归为同一事件，合并来源数。
6. 打分：信源权重 × (0.35 + 新鲜度) × 跨源加成 × 标题命中加成 × 热度加成 × 反馈加成；取前 40 条。
7. 总是 `activate`。无候选时 `handoff.data.empty = true`，AI 固定回复「【行业简报】<主题>：今天没有新消息」。
8. 所有**正文**信源都失败才视为 harness failure（exit 1；热榜失败不计）：recurring Task 有界退避，连续 3 次进入 Blocked。部分信源失败只记录在 `stats.sourceErrors`；没有授权而跳过的付费信源记录在 `stats.skippedSources`。

### 不丢条目的确认机制

Detector 交付时把候选的指纹写入 `seen`，并写 `pending.json`（`acknowledgedAt: null`）。AI 写完简报后调用 `mark-delivered` 才确认本批次。若 AI 回合失败、未确认，下一次运行把上批仍在时间窗内的候选重新置顶交付（carry-over），不会因 Detector 已写 `seen` 而丢失。已确认批次中未入选的候选不再出现。

`invocation.cause = "test"`（`agenteam task trigger test`）与 `--dry-run` / `brief.mjs preview` 不写任何状态；`check-now` 与定时运行写状态。

## 投递

话题 Task 默认 `single-session` 绑定创建时的会话。IM 中创建时，执行会话就是通知目标会话，Rust `ChannelOwner::deliver_notification` 直接 `send_text` 原文发送；桌面中简报直接出现在该会话。用户可在同一对话就地反馈（“第 3 条不相关”）。若绑定会话已更换，结果走 Inbox 由目标会话转述；Skill 规定以 `【行业简报】` 开头的结果原文转发。

## 默认关闭

纯 Skill 型官方插件没有独立的配置开关，其全局状态就是 `skills-config.json` 的禁用列表，`defaultEnabled: false` 本身不生效。`seedSkillsDisabled: true` 让 `seedBundledSkillsAt` 在**首次**见到该 Skill 时把它加入 `disabled`，并在 `seeded` 中记下已应用默认值；之后用户打开插件不会被下次启动改回。

## 信源

主题的 `sources` 引用 `SOURCE_CATALOG` 中的 id；另有四类用户自填条目：`feeds`（RSS/Atom，含自建 RSSHub / WeRSS）、`pages`（网页列表，`linkPattern` 正则提取链接，只读静态 HTML）、`apis`（JSON 接口，点路径取 `items/title/url/time`）、`follow`（`平台:账号` 订阅）。`brief.mjs sources` 列出可用信源及其付费服务商是否已连接，Skill 只能使用其中列出的平台。

信源按**适配器**（search / feed / page / api / provider）接入，平台差异放在目录数据里，不为每个平台写一种类型。每个条目带分级（T1 一手 / T1.5 准官方与社区 / T2 媒体与聚合，对应权重）与参与方式（`editorial` 正文候选 / `hot_signal` 只加热度）。

| 类别 | 信源 | 接入 |
|---|---|---|
| 默认开启 | Bing 新闻、GDELT、Hacker News | 免费 |
| 免费可选 | Google 新闻（非正式）、Reddit（无 OAuth 时常 429）、GitHub（连接 Token 后走代理，否则匿名）、arXiv、HF Papers、V2EX、Bluesky / Mastodon / Telegram 公开频道（关注账号）、少数派、IT 之家、爱范儿、Solidot、The Verge、TechCrunch | 免费 |
| 热榜（只加热度） | 知乎、百度、B 站、抖音 | 免费 |
| 付费新闻搜索 | Brave（独立索引）、Serper（Google 新闻结果，中文覆盖好） | 各自 Key |
| 付费平台 | YouTube（Google Key）、Product Hunt（Token）、X（twitterapi.io）；微信公众号（极致了：关键词搜文章 `kw_search`、按微信号或公众号名称取历史发文 `post_history`，不支持 `gh_` 原始 ID）；小红书、抖音、快手、微博、B 站、知乎、TikTok、Instagram、Threads、LinkedIn（仅关注账号）均经 TikHub 一个 Key | 填 Key |

**每个平台只保留一家服务商**（`industry-brief-sources.unit.test.ts` 断言）：同一平台多家服务商只会让用户困惑该连哪家，结果也重复。已移除 SocialData（与 twitterapi.io 重复）、TikHub 的公众号端点（与极致了重复），以及 Tavily、Exa、NewsAPI、GNews（与 Brave / Serper 及免费的 Bing、GDELT、Google 新闻重复；NewsAPI 免费档仅限开发且延迟 24 小时）。已有主题里的这些信源 id（`RETIRED_SOURCES`）与 `wechat:gh_…` 关注会被静默跳过，不会让整期失败；钥匙串里遗留的 Key 不再被读取。

**不支持**：没有可用第三方接口的平台（今日头条无搜索端点）；Reddit OAuth；百度新闻搜索（无稳定接口）。不支持用托管浏览器登录态抓取：定时任务会以用户个人账号运行，易被风控。

### 热榜

热榜条目不进入候选，只在两种情况下起作用：候选事件与某条热榜标题 bigram 相似度 ≥ 0.3 或共享一个 include 关键词时，打分 ×1.3；命中的热榜标题进入 handoff `trending`，简报末尾可附「热榜相关」。只选热榜的主题会被拒绝。

### 关注账号

`follow` 条目不受 include 关键词约束（订阅的账号本身就是相关性判断），但仍受 `+` 必含词、`!` 排除词与反馈屏蔽词约束。各平台账号格式由 `FOLLOW_PLATFORMS` 校验（如 `x:openai`、`wechat:<ghid>`、`linkedin:company/openai`）。

### 付费信源（凭据代理）

| 事实 | owner |
|---|---|
| API Key | 系统钥匙串，Rust `brief_sources` 唯一读写；脚本、Agent、前端都拿不到 |
| 连接状态、余额、每日用量 / 上限 | `sources.json`，只由 Rust 写；`brief.mjs sources` 只读 |
| 哪些端点可调、哪些参数可传 | `providers.json` 白名单 |
| 能否为一次运行发授权 | `detector_eligible(task.tags)`：只给带 `industry-brief` 标签的 Task |

一次运行：

1. Task Detector harness 清空环境变量后启动 `collect.mjs`，Key 不可能经环境变量传递。
2. 对 `industry-brief` Task，`run_command_detector` 调 `issue_grant(timeout)`，把 `{endpoint, token, providers, expiresAt}` 作为 `sourceGrant` 写进 Detector stdin；`GrantGuard` 在运行结束时撤销授权，过期也失效。
3. 脚本对已连接服务商发 `POST /api/brief-sources/fetch`（头 `x-agenteam-source-grant`，体 `{provider, endpoint, params}`）。
4. Rust 校验授权 → 端点与参数白名单（仅标量、≤16 个、每个 ≤1000 字符）→ 计入每日上限 → 注入 Key（`auth.in`：请求头带前缀、query，或 POST JSON 体字段——极致了把 `key` 放在 JSON 体里，与固定 `verifycode` 一起）→ 只发往该服务商的固定地址 → 返回 `{ok, status, data}` 或错误码。

错误码：`credential_missing` / `credential_invalid`（401/403）/ `quota_exhausted`（402）/ `rate_limited` / `budget_exhausted` / `provider_unavailable` / `invalid_params` / `unknown_endpoint` / `response_too_large` / `vault_unavailable`；授权无效返回 HTTP 403 `forbidden`。服务商的错误原文从不回传（可能含账号信息）。连接时先用服务商的只读端点校验 Key（同时读余额），失败不保存；HTTP 200 但响应信封 `code` 非 0/200 也视为失败。

`brief.mjs preview` 与 `test` 运行没有授权，付费信源被跳过；要验证付费信源用 `agenteam task check-now`。

**残余风险**：Agent 可以自建带 `industry-brief` 标签的 Task 来消耗额度。约束是：每日上限（各服务商有默认值，用户可在抽屉调整，最高 10000 次）、端点只读、参数白名单、不能指定目标地址。

## 验证

- `src/server/industry-brief-skill.unit.test.ts`：关键词规则、URL 规范化、Feed 解析、聚类与过滤、carry-over、handoff 体积上限、空日激活。
- `src/server/industry-brief-scripts.integration.test.ts`：以真实子进程运行 `brief.mjs` / `collect.mjs`（始终 `--fixture`，无网络）：生产 Trigger 不含 fixture、确认前重复交付、确认后空日、test 运行不提交、全部信源失败退出 1、反馈生效。
- `src/server/industry-brief-skill-contract.unit.test.ts`：SKILL.md 中每条 `agenteam task …` 与 `brief.mjs …` 命令及其参数真实存在；插件默认关闭；Task 标签与抽屉一致。
- `src/renderer/features/plugins/IndustryBriefTopicsSection.test.tsx`：按标签列出、启停走 Task 命令、删除需确认、示例提示词可复制。
- `src/server/industry-brief-sources.unit.test.ts`：信源目录结构、关注账号格式、请求构造、各信源与 TikHub 响应解析、热榜加成、无授权跳过，以及脚本侧服务商 / 端点与 `providers.json` 的 parity。
- `src-tauri/src/brief_sources/tests.rs`：目录与白名单（body 鉴权的端点必须是 POST）、X 只有两家服务商、授权生命周期与过期、请求头 / query / body 鉴权与 POST JSON / GraphQL 体（loopback mock）、错误映射不回传原文、每日上限、连接先校验再保存并读余额、信封失败、Key 长度边界。
- `src/renderer/features/plugins/IndustryBriefSourcesSection.test.tsx`：连接 / 测试 / 上限 / 断开只走 Tauri 命令，错误码显示为本地化文案。
