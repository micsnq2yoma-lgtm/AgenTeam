# 行业简报 v2：全信源接入方案

> 状态：已实施（决策：凭据代理仅供行业简报；X 由用户在 twitterapi.io / SocialData 中自选；无第三方接口的平台不支持；Bluesky 与热榜不默认开启）。当前实现以 `specs/tech_docs/industry_brief.md` 为准。
> 前置：v1 已上线（`specs/tech_docs/industry_brief.md`）。本文只描述信源层的重新设计，调度、投递、反馈闭环沿用 v1。
> 参考：AIHOT（KKKKhazix/AIHOT）的信源架构。下文"AIHOT"指该项目公开文档中的设计，未逐行核对其源码。

## 1. 目标

- 覆盖用户关心的全部信息源：新闻、搜索、社区、海外社交、国内内容平台（含小红书、微信公众号）、订阅源、任意网页。
- 付费信源由用户在插件面板里自己登录或填写 Key，插件不内置任何账号，不代付费用。
- 不新增进程，不改变 v1 的 Task / Detector / 投递链路。
- 密钥不出 Rust：采集脚本、Agent、日志、工作区都拿不到明文 Key。

## 2. 从 AIHOT 借鉴什么、不借鉴什么

| AIHOT 的做法 | 本插件 | 理由 |
|---|---|---|
| 6 种信源类型：`rss` / `web_list` / `json_list` / `x_search` / `mp_account` / `external` | 收敛为 5 种**适配器**（3.1）：`search`、`feed`、`page`、`api`、`provider` | 平台差异放进"服务商目录"，不为每个平台写一种类型 |
| X、公众号走付费第三方（SocialData、极致了） | 同样走第三方，扩展到 TikHub 等多平台服务商，Key 由用户提供 | 平台无公开接口，第三方承担登录与风控 |
| 信源分级 `T1 / T1_5 / T2` + 参与方式 `editorial / hot_signal / isolated` | 保留分级与参与方式；热榜类只作 `hot_signal`（只加热度、不单独入选） | 解决"热榜噪音大但能说明热度"的问题 |
| 常驻 worker + Postgres 队列，按信源自动调频 | **不做**。每个主题每天跑一次 Detector | 桌面端插件，不常驻后台服务 |
| LLM 两次打分、LLM 聚类事件 | Detector 只做确定性筛选；最终判断在 Task 的 AI 回合里一次完成 | v1 已是两段式，AI 回合本来就要写简报，不额外烧 Token |
| `external` 推送入口（Bearer token） | **不做**。用 `feed`（自建 RSSHub / RSS）替代 | 不开放新的入站端口 |
| `.env` 里放各家 Key | 插件面板"信源账号"区登录，Key 进系统钥匙串 | 桌面产品不让用户编辑配置文件；密钥不落盘明文 |

## 3. 架构

### 3.1 适配器（Detector 内的抓取方式）

| 适配器 | 输入 | 例子 | 需要凭据 |
|---|---|---|---|
| `search` | 关键词 | Bing 新闻、GDELT、HN、Brave、Serper | 免费的不需要；付费搜索 API 需要 |
| `feed` | RSS / Atom 地址 | 官方博客、RSSHub 路由、WeRSS 公众号订阅 | 否 |
| `page` | 列表页 URL + CSS 选择器（只解析静态 HTML，不执行 JS） | 没有 RSS 的官网新闻页、更新日志 | 否 |
| `api` | 公开 JSON 接口 + 字段路径 | GitHub Releases、Bluesky、Mastodon、V2EX | 部分可选 Token |
| `provider` | 服务商 + 平台 + 查询（关键词 / 账号） | TikHub（小红书、抖音、微博…）、极致了（公众号）、twitterapi.io（X） | **必需**，经 Rust 凭据代理（3.3） |

前四种在 Node 脚本里直接请求；`provider` 和需要凭据的 `search` / `api` 一律经 Rust 代理，脚本只发"要查什么"，不接触 Key。

### 3.2 信源目录（单一权威表）

所有信源在一张目录表里登记，字段：

```text
id            稳定 id，如 xhs、wechat-mp、x、bing
platform      平台名（展示用）
adapter       search | feed | page | api | provider
providers     可用服务商列表（provider 适配器），如 xhs → [tikhub]
query         keyword | account | url（支持按关键词搜，还是只能订阅账号）
tier          T1 官方一手 | T1.5 官方账号/准官方 | T2 媒体与个人
participation editorial | hot_signal
default       是否默认开启（仅免费、稳定的信源可默认开）
cjk           是否支持中文检索
```

- **展示与选择**用这张表（Skill 与插件面板共用，放在 `src/shared/`，脚本侧读同构的 JSON）。
- **安全边界**另由 Rust 持有：每个服务商允许访问的主机、凭据注入位置（Header 名 / Query 参数）、单次响应上限。脚本侧目录可被用户改写，不能作为安全依据；两边用 parity 测试保持一致。

### 3.3 Rust 凭据代理（本方案唯一的新机制）

```text
Task 定时触发
  └─ Rust task_trigger 启动 Detector
       stdin 输入里附带本次运行的 sourceGrant：
         { token(一次性随机), providers: [主题实际用到且已连接的服务商], expiresAt: 本次超时上限 }
  └─ collect.mjs 需要付费信源时：
       POST 127.0.0.1:<management_api>/api/brief-sources/fetch
         Header: x-agenteam-source-grant: <token>
         Body:   { provider: "tikhub", endpoint: "xhs.search_notes", params: {...} }
  └─ Rust：校验 token 未过期、provider 在 grant 内、endpoint 在白名单内
           → 从钥匙串取 Key，按服务商规则注入 → 请求固定主机
           → 记一次用量（4.3 预算）→ 返回截断后的响应体
  └─ Detector 结束 → token 立即作废
```

- **复用已有模式**：`mcp_credentials.rs` 已经用"每次启动下发一次性能力、只经 stdin 传递、绝不进环境变量或文件"的方式保护 MCP 凭据；Detector 已经从 stdin 收 JSON 输入，且启动时 `env_clear`（`task_trigger.rs:871`，有防泄漏测试）。本方案沿用这两点。
- **为什么不把 Key 注入 Detector 环境变量**：Detector 是用户可改写的脚本，任何拿到环境变量的子进程都能把 Key 发往任意主机；代理模式下 Key 只会被发往该服务商的固定主机。
- **为什么做成 endpoint 白名单而不是任意转发**：防止 grant 被用来以用户的付费额度访问服务商的非只读或高价接口。

### 3.4 状态 owner

| 事实 | Owner | 存放 |
|---|---|---|
| 服务商 Key / Cookie | Rust `brief_sources::vault` | 系统钥匙串 `AgenTeam.BriefSources.v1`，键 `provider:<id>`；钥匙串不可用时沿用 `mcp_credentials` 的 0600 文件回退 |
| 服务商连接状态、最近测试结果、用量计数、预算 | Rust `brief_sources::store` | `~/.agenteam/plugins/industry-brief/sources.json`（不含密钥） |
| 服务商白名单（主机、注入方式、endpoint） | Rust 代码内常量 | 编译期固定 |
| 信源目录（展示、能力） | `src/shared/` + 脚本同构 JSON | 随 App 发布 |
| 主题选用了哪些信源、订阅了哪些账号 | `brief.mjs` | `topics/<id>/topic.json`（不含密钥） |
| 本次运行的 sourceGrant | Rust `task_trigger` | 内存，Detector 结束即失效 |

Renderer 只经 Tauri 命令读写服务商状态与提交 Key（`cmd_brief_sources_*`），不经 Sidecar，不读钥匙串。

### 3.5 插件面板

在现有"简报主题"区下方新增"信源账号"区，只列需要登录的服务商：

```text
信源账号
  [TikHub 图标]  TikHub      小红书 · 抖音 · 微博 · B站 · 快手     已连接 · 今日 120/500   [⋯]
  [极致了图标]   极致了      微信公众号                           未连接                 [连接]
  [X 图标]       twitterapi  X                                     Key 失效               [重新连接]
  ...
```

- 点"连接"：弹窗输入 Key（或扫码 / 登录，若服务商支持 OAuth），保存前调用一次免费或最便宜的探测接口验证。
- `⋯` 菜单：测试连接、设置每日上限、断开（删除钥匙串条目）。
- 平台、服务商一律用官方图标（`@lobehub/icons-static-svg` 或服务商官方资源，补 `THIRD_PARTY_NOTICES.md`）；没有官方图标的用平台图标 + 文字，不手绘。
- 遵守极简文案：不放介绍段落，状态靠标签和颜色表达；只在失效、额度用尽时显示一行错误。

### 3.6 Skill 侧

- 创建主题时，`brief.mjs sources` 输出"可用信源"清单（免费信源 + 已连接服务商覆盖的平台），AI 只在其中挑选，并对未连接的平台提示"可在插件面板连接 X 后加入"。
- 主题可订阅具体账号：`--follow wechat-mp:<公众号名或 ghid>`、`--follow x:@OpenAI`、`--follow xhs:<用户 id>`。账号型订阅按 AIHOT 的经验比关键词搜索更准、更省钱。
- `topic.json` 记录每个信源的 `tier` 与 `participation`，用户可以说"把 36 氪提到一手"或"微博热搜只当热度参考"。

## 4. 完整信源清单

> 计费为公开资料中的大致口径，供选型参考，上线前须逐家核对官网定价与服务条款。"已有"指 v1 已实现。

### 4.1 新闻与搜索

| 信源 | 适配器 | 凭据 | 计费 | 中文 | 默认 | 说明 |
|---|---|---|---|---|---|---|
| Bing 新闻 | search | 无 | 免费 | ✓ | ✓ | 已有 |
| GDELT | search | 无 | 免费 | 弱 | ✓ | 已有 |
| Google 新闻 | search | 无 | 免费（非官方接口） | ✓ | | 已有，仅用户要求时加入 |
| 百度新闻 | page | 无 | 免费 | ✓ | | 有反爬，标为实验 |
| Brave Search（News） | search | Key | 每月有免费额度，超出按量 | 一般 | | 独立索引 |
| Serper（Google News 结果） | search | Key | 约 $1 / 千次起 | ✓ | | 时效好 |
| Tavily（news 模式） | search | Key | 按 credit 计费 | ✓ | | 面向 Agent |
| Exa | search | Key | 预充值按次 | 一般 | | 语义检索 |
| NewsAPI.org | search | Key | 免费档仅开发；付费档价格高 | 一般 | | 适合企业用户 |
| GNews | search | Key | 免费档非商用；付费档约 €50 / 月起 | ✓ | | 覆盖 50+ 语言 |

### 4.2 技术社区与学术

| 信源 | 适配器 | 凭据 | 默认 | 说明 |
|---|---|---|---|---|
| Hacker News | search | 无 | ✓ | 已有 |
| Reddit | search / api | 可选 OAuth（用户自己的 app） | | 已有；连接后不再频繁 429 |
| GitHub | api | 可选 Token | | 已有；Token 提高配额，可订阅仓库 Release |
| arXiv | search | 无 | | 已有 |
| Hugging Face Daily Papers | api | 无 | | AI 主题常用 |
| Product Hunt | api | Token（免费申请） | | 新产品 |
| V2EX | api | 无 | | 中文技术社区 |
| 掘金 / 少数派 / 36 氪 / 虎嗅等 | feed / page | 无 | | 官方 RSS 或列表页 |

### 4.3 海外社交与视频

| 信源 | 适配器 | 服务商 | 凭据 | 计费 | 查询 |
|---|---|---|---|---|---|
| X / Twitter | provider | twitterapi.io 或 SocialData（二选一，用户自选） | Key | 约 $0.15–0.20 / 千条 | 关键词、账号 |
| Bluesky | api | 官方公开 API | 无 | 免费 | 关键词、账号 |
| Mastodon | api | 实例公开 API | 无 | 免费 | 标签、账号 |
| YouTube | api | YouTube Data API | Key（Google 免费配额） | 免费额度内 | 关键词、频道 |
| Telegram 公开频道 | page | `t.me/s/<频道>` | 无 | 免费 | 账号 |
| TikTok / Instagram | provider | TikHub | Key | 按次 | 关键词、账号 |
| LinkedIn / Threads | — | — | — | — | 暂不支持：官方接口需企业审核，第三方稳定性差 |

### 4.4 国内内容平台

| 信源 | 适配器 | 服务商 | 凭据 | 查询 | 说明 |
|---|---|---|---|---|---|
| 微信公众号 | provider | 极致了（Dajiala） | Key | 账号 | 按公众号订阅；关键词搜文章待核实接口 |
| 微信公众号（自建） | feed | WeRSS / wechat2rss / RSSHub | 无（用户自建） | 账号 | 免费替代 |
| 小红书 | provider | TikHub | Key | 关键词、账号 | |
| 抖音 | provider | TikHub | Key | 关键词、账号 | |
| 快手 | provider | TikHub | Key | 关键词、账号 | |
| 微博 | provider | TikHub | Key | 关键词、账号 | |
| B 站 | provider / api | TikHub；部分公开接口 | Key / 无 | 关键词、UP 主 | |
| 知乎 | provider | 待核实（TikHub 文档中未确认） | Key | 关键词 | 实施前确认服务商 |
| 今日头条 | provider | 待核实 | Key | 关键词 | 同上 |
| 微博热搜 / 知乎热榜 / 百度热搜 / 抖音热榜 / B 站热门 | api / page | 公开榜单 | 无 | — | 只作 `hot_signal`：命中关键词的热榜条目为同事件加热度，不单独入选 |

> TikHub 一个 Key 覆盖多数国内平台，是首选；面板里按服务商连接，连接后其覆盖的平台自动出现在"可用信源"中。若后续接入第二家多平台服务商，同一平台可在 `providers` 中列多家，用户选其一。

### 4.5 订阅与通用

| 信源 | 适配器 | 说明 |
|---|---|---|
| RSS / Atom | feed | 已有 |
| RSSHub | feed | 面板可配置一个 RSSHub 实例地址（默认无，用户自建或填公共实例），之后可直接写路由如 `/36kr/newsflashes` |
| 任意网页列表 | page | 由 AI 在创建主题时帮用户生成选择器并预览验证 |
| 任意 JSON 接口 | api | 同上 |
| 播客 | feed | 播客本身就是 RSS |
| 邮件订阅（Newsletter） | 见 7.3 | 需复用邮箱连接器，Detector 无法直接读 |

## 5. 成本与失败控制

- **每日预算**：每个服务商可设每日请求上限（默认按服务商给一个保守值）。Rust 代理计数，超限后本次运行跳过该服务商并在 `stats.sourceErrors` 记 `budget_exhausted`，简报末尾一行提示。
- **账号订阅优先**：同一平台既能搜关键词又能订阅账号时，Skill 优先建议订阅账号（更准、请求更少）。
- **失败语义沿用 v1**：单信源失败不影响整期；全部信源失败才算 harness failure。新增错误码：`credential_missing`、`credential_invalid`、`quota_exhausted`、`budget_exhausted`、`provider_unavailable`，不转发服务商原文（可能回显账号信息）。
- **Key 失效**：连续 `credential_invalid` 后面板状态变为"Key 失效"，并在下一期简报末尾提示一次。

## 6. 分期

| 阶段 | 内容 | 新机制 |
|---|---|---|
| P1 免费扩展 | `page` / `api` 适配器；信源目录表与 tier / participation；新增 Bluesky、Mastodon、Telegram、V2EX、HF Papers、热榜（hot_signal）、RSSHub 实例配置；面板"可用信源"列表 | 无 |
| P2 凭据代理 + 付费信源 | Rust `brief_sources`（钥匙串、状态、预算）、Detector sourceGrant、`/api/brief-sources/fetch`；面板"信源账号"区；接入 TikHub、极致了、twitterapi.io / SocialData、Brave / Serper / Tavily / Exa / NewsAPI / GNews、YouTube Key、Reddit OAuth、GitHub Token | 有（第 7.1 项） |
| P3 登录态与邮件信源 | 见 7.3 | 视决策而定 |

每个阶段都补：脚本单元测试（fixture，无网络）、Rust 代理测试（回环模拟服务商，断言 Key 只发往白名单主机、grant 过期即拒、预算生效、错误不回显原文）、面板 DOM 测试、SKILL.md 契约测试；`SYSTEM_SKILLS_VERSION` 随 Skill 变更升级。

## 7. 需要产品负责人决定

1. **凭据代理这个新机制是否认可**（3.3）。它给 Detector 增加一种"按次授权访问 Rust 代理"的能力，并新增一个钥匙串命名空间。备选：做成通用的"Detector 凭据代理"（其他技能将来也可用），或只服务行业简报。建议先只服务行业简报，接口按通用形状设计，第二个使用者出现时再泛化。
2. **服务商选择**：多平台默认推荐 TikHub；X 在 twitterapi.io 与 SocialData 之间让用户自选，还是只支持一家；公众号是否同时支持极致了与自建 RSS 两条路。
3. **需要账号登录、没有第三方接口的平台**（例如服务商不覆盖的平台，或用户不想付费）：
   - A. 不支持，只走付费服务商或自建 RSS（建议）。
   - B. 用托管浏览器的已登录会话抓取：Detector 不能驱动浏览器，只能放到 AI 回合里用浏览器工具做，慢、贵、易触发风控，且会让定时任务使用用户的个人账号。
   - 邮件 Newsletter 同理：需要在 AI 回合里用邮箱连接器读取，属于"AI 回合信源"，与 Detector 信源不同路径，建议放到 P3 单独设计。
4. **默认开启范围**：是否把 Bluesky、热榜（hot_signal）加入默认信源，还是保持 v1 的 Bing / GDELT / HN。
