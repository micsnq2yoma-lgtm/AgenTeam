<div align="center">

<img src="src/renderer/assets/brand/agenteam-mark.svg" width="72" alt="AgenTeam">

# AgenTeam

**把注意力放在真正有价值的事情上 · Focus Your Attention on Valuable Things.**

一个文件夹就是一支团队。你定方向、做决定，团队里的 Agent 在本机工作区把事情做完。

**中文** · [English](README.en.md)

[快速开始](#快速开始) · [它怎么工作](#它怎么工作) · [功能](#功能) · [v0.8.0 变化](#v080-主要变化) · [记忆](#记忆团队怎么记住你) · [开发指引](DEVELOPMENT.md)

[![stars](https://img.shields.io/github/stars/micsnq2yoma-lgtm/AgenTeam?style=flat&logo=github)](https://github.com/micsnq2yoma-lgtm/AgenTeam/stargazers) [![Tests](https://img.shields.io/github/actions/workflow/status/micsnq2yoma-lgtm/AgenTeam/test.yml?branch=main&label=tests)](https://github.com/micsnq2yoma-lgtm/AgenTeam/actions/workflows/test.yml) [![license](https://img.shields.io/badge/license-AGPL--3.0-blue)](LICENSE) ![platform](https://img.shields.io/badge/platform-Windows%2010%2B%20%7C%20macOS%2013%2B-informational) ![node](https://img.shields.io/badge/node-%E2%89%A524.14-339933) ![built on](https://img.shields.io/badge/built%20on-MyAgents-orange)

<img src="specs/assets/readme/agenteam-team-skins.png" width="860" alt="AgenTeam 智能体团队：现代办公室、朝堂、星舰三套皮肤">

</div>

## 它怎么工作

| ① 新建团队 | ② 配好智能体 | ③ Agent 去做 | ④ 你来拍板 |
| --- | --- | --- | --- |
| 选一个文件夹，从空白团队或内置模板（项目执行团队、顾问团队）开始 | 团队灵魂定下共同的身份与记忆；智能体名册里每个 Agent 可单独指定岗位、Runtime 与模型 | Claude Agent SDK、Codex、Claude Code 或 Antigravity CLI 在本机读写文件、跑命令 | 你随时调整方向；持续性的事交给自动化任务 |

侧栏按 **团队 → Agent** 排列。打开 **智能体总览**，每支团队挂着自己的部门牌，Agent 的动作就是此刻的真实状态（工作中、定时值守、值守聊天、待命、休息），墙上的黑板显示团队记忆。

> 结构是 **团队 → 团队灵魂 → Agent**。一个 Agent 就是一条带着团队上下文的会话，可以随时重置这一轮重新开始。

## 适合谁

- ✅ 想按团队管理一批 Agent，而不是在一条长对话里来回翻
- ✅ 已经有 Claude / Codex 订阅或模型 API，想让它们在自己的电脑上干活
- ✅ 想把每天的检查、整理、汇报交给定时任务，只在需要时被叫醒
- ❌ 不是多人协作的 SaaS：每台电脑一套，工作区和会话保存在本机

## 功能

| | |
| --- | --- |
| 🗂️ **团队** 团队 = 文件夹；团队灵魂、智能体名册、团队头像（6 种风格 × 12 个角色）；内置 2 套团队模板 | 👥 **智能体总览** 像素办公室看全部团队的 Agent 状态，现代办公室 / 朝堂 / 星舰皮肤可换 |
| 🤖 **多种 Runtime** 内置 Claude Agent SDK、托管 Codex，也可接本机的 Claude Code / Codex / Antigravity CLI；四档权限（规划、请求批准、智能批准、完全自主）在各 Runtime 一致 | 🔑 **订阅与 API** 订阅登录或任意模型 API，按 Agent 单独指定模型；模型列表显示官方厂商图标，输入框旁显示 Claude / Codex 订阅剩余额度 |
| ⏰ **自动化任务** 定时、间隔、Cron；先跑脚本，满足条件再唤醒 Agent | 🧰 **技能与工具** Skill 沉淀方法，MCP 接工具与数据源；插件中心分团队插件与组织插件，一键 OAuth 连接 Slack、Google 等服务 |
| 💬 **聊天机器人** 内置飞书、钉钉、Telegram，插件扩展微信、企业微信、QQ；消息有送达回执与安全重试，会话标签直接显示平台 LOGO | 🛰️ **设备组网** 自建 AgentNet，跨设备交接任务，端到端加密 |
| 🧠 **团队记忆** 工作区文件做记忆：用户画像、长期会话感知更新、跨团队共享、可选的主动提醒 | 📚 **知识库** 本地转换与全文索引，带 `kb://` 引用，可由整理 Agent 维护 |
| 📮 **邮箱** 官方插件：Agent 只能搜索、读信、取附件、保存回复草稿；不能发信、删信，凭据只存系统钥匙串 | 🎙️ **录音与转写** 桌面录音归档在本机，登录 AgenTeam 账号并同意上传后用云端转写 |
| 🔍 **全文搜索** 侧栏搜索检索全部会话；对话里用 @ 引用另一个对话并接着做 | 🧑‍💻 **CLI** Agent 通过 `agenteam` CLI 建任务、管理团队与智能体、调其他 Agent；外部 Agent 授权后也能用 |
| 👤 **AgenTeam 账号** 登录后订阅团队技能并自动更新，使用云转写 | 🌐 **断网续跑** 对话因断网或限制模式重启中断，恢复后自动接着做 |

## v0.8.0 主要变化

**新增**

- 团队与智能体：侧栏改为「团队 → Agent」；新建团队时配置团队灵魂和智能体名册，每个 Agent 可单独选 Runtime 与模型；内置「项目执行团队」「顾问团队」两套模板，聊天机器人默认绑定负责人。
- 插件中心：分为团队插件和组织插件（输入组织码获取）；聊天机器人也归入插件中心；内置 OAuth 连接器（Slack、Google 等），危险操作先确认，工具变动会被隔离待审。
- 邮箱成为官方插件：Gmail（OAuth）与 IMAP 邮箱在插件里配置，Agent 只有搜索、读信、取附件、存回复草稿四个能力。
- AgenTeam 账号：短信 / 邮箱验证码登录，订阅并自动更新团队技能；录音改用云端转写。
- Antigravity CLI Runtime，以及输入框旁的 Claude / Codex 订阅额度。
- 用 @ 引用另一个对话或任务产出，在新对话里接着做。
- 团队头像：每支团队单独选风格和角色，默认像素风「领队」；会话标签改为连接器风格的 LOGO 方块。
- 跨 Runtime 切换模型：桌面和 IM 的 `/model` 可在对话中直接换到另一个引擎。
- 能力目录：按需推荐并安装可选的外部工具（`agenteam capability`）。

**移除**

- DeepSeek Harness Runtime：已下线，旧会话仍可只读查看历史。
- 本机语音识别模型：改为云端转写，文档 OCR 保留。
- TokenDance、OpenCode Go 与 Antigravity 订阅三个模型供应商：前两个的密钥和选择在启动时清除，原来用它们的 Agent 需改选模型。
- 旧版团队 AI：由团队灵魂与智能体名册取代。
- 旧项目图标库：已有团队的旧图标统一显示为默认头像，配置文件不改写。

**改名**

- 剩余的 MyAgents 内部标识（环境变量、协议、存储键等）改为 AgenTeam，旧值仍能读取；工作区里的 `myagents_files` 会自动改名为 `agenteam_files`。

**已合入 main、尚未发版**

- 四档权限模式（规划、请求批准、智能批准、完全自主）在各 Runtime 上统一。
- 聊天机器人投递回执与安全重试；入站消息有已收到、输入中和表情反馈。
- 智能体总览改版：部门挂牌、记忆黑板，已结束的自动化不再占工位。
- 界面用语统一为 Agent；模型厂商图标改用官方 @lobehub 图标；后台会话显示进度环与完成勾。

完整记录见 [CHANGELOG](CHANGELOG.md)。

## 记忆：团队怎么记住你

开启团队灵魂后，团队的"记忆"就是工作区里的几份 Markdown 文件，没有隐藏的数据库：你能读、能改，换一个 Runtime 也不丢。

```text
对话 / IM / 定时任务
   │  日常学习：会话空闲 30 分钟后，后台 memory-update 把新认识追加到"近期观察"
   ▼
.claude/rules/            ← 每个会话自动加载
  01-IDENTITY  02-SOUL    身份与性格
  03-USER                 你是谁：八个固定章节（基本信息 / 背景 / 沟通风格 / 工作方式 /
                          偏好 / 写作风格 / 近期观察 / 来源概况）
  04-MEMORY               长期经验与规则
memory/topics/ · 日志      ← 按需读取，不占每轮上下文
   ▲
   │  Gardener（约每 3 天）：合并"近期观察"、修剪自动加载层，降级而不是删除
   │  Molt（约每 2 周）：反思并修订判断和原则
```

| 能力 | 做什么 |
| --- | --- |
| **用资料生成画像** | 给团队简历、个人网站或几份文档，后台 Task 读完写进 `03-USER`：只保留理解，不保留原文 |
| **章节归属 + 受检写入** | 每个章节只有固定的流程可以写；写入经 `section_edit.py`：只改点名的章节、文件被别处改过就拒绝、限定可写章节和大小、原子落盘 |
| **长期会话也能"知道"** | 记忆被更新后，Desktop / IM / Inbox 的长期会话在下一轮收到一条很小的隐藏提醒（只说哪些文件、哪些章节变了，不含正文），需要时再重读 |
| **跨团队共享画像** | 最早创建的团队为准；它的背景、沟通风格、工作方式、偏好、写作风格会单向同步给其他团队（保留各自的基本信息和近期观察，改动前留备份；`config.json` 的 `shareUserProfile` 可关闭） |
| **主动提醒（默认关闭）** | 在 `memory/PROACTIVE_RULES.md` 写 `enabled: true`，或对 Agent 说「开启主动提醒」。心跳时它判断：立即告诉 / 先准备 / 之后跟进 / 沉默；安静时段、每日上限、同一件事一天只判一次由脚本保证；邮箱和日历只通过你配置的 MCP 工具或本机命令行读取，AgenTeam 不保存任何凭证 |

设计原则：记忆的唯一权威是工作区文件；后台整理复用任务系统；隐藏上下文复用 `system-reminder`。详见[画像与记忆](specs/tech_docs/assistant_profile.md)。

## 知识库

把文档、PDF 和图片整理成可检索的资料库：来源在本机转换为规范化 Markdown，建立全文索引，用 `kb://库/来源#片段` 精确引用。给团队绑定知识库后，它会用 `agenteam kb` 检索并带引用回答；每个库可指定一个整理 Agent，定期补全元数据、维护 wiki 页面和分类建议，物理整理需要你审批。详见[知识库契约](specs/tech_docs/knowledge_base.md)。

## 快速开始

需要 Node.js 24.14+ 和 npm 11.15+（版本见 [package.json](package.json)）。原生构建还需要 Visual Studio C++ 桌面开发工具与 Windows SDK、Rustup 和 CMake，详见 [Windows 构建指南](specs/guides/windows_build_guide.md)。

```powershell
git clone https://github.com/micsnq2yoma-lgtm/AgenTeam.git
cd AgenTeam
.\setup_windows.ps1     # 准备 Node、依赖和构建资源（首次较慢，之后复用缓存）
npm run tauri:dev       # 启动桌面开发版
```

| 想做什么 | 命令 |
| --- | --- |
| 只调界面 | `preview_windows.cmd`：浏览器预览，热更新；搜索、文件等桌面能力不可用 |
| 调试桌面能力 | `.\setup_windows.ps1`，然后 `npm run tauri:dev` |
| 打安装包 | `.\build_windows.ps1 -Candidate -SkipPortable`，产物在 `src-tauri/target/x86_64-pc-windows-msvc/release/bundle/nsis/` |

macOS 用 `./setup.sh`，再 `./start_dev.sh`；Ubuntu 24.04 用 `./setup.sh` 和 `./build_dev_linux.sh`。完整说明见[开发指引](DEVELOPMENT.md)。

装好以后：

1. **接入模型**：设置 → 模型供应商，登录订阅或填写 API，再选 Runtime 与模型。详见[模型与 Runtime 指南](bundled-skills/agenteam-docs/references/models-providers-runtimes.md)。
2. **新建团队**：侧栏点 **新建团队**，选空白团队或模板、文件夹位置，配置团队灵魂和智能体。
3. **交给 Agent**：在团队里新建 Agent，带上资料说明目标；需要持续处理的事，让 Agent 帮你建自动化任务。

应用数据位于 `~/.agenteam`。

## 在哪里调

- **设置 → 模型设置**：订阅登录、API Key、Runtime 与默认模型。
- **设置 → 外部调用**：授权其他 Agent 通过 CLI 使用 AgenTeam，见[外部 Agent 接入指南](bundled-guides/external-agenteam-cli/SKILL.md)。设置里还有通用、使用统计、网络代理、设备组网、快捷按键。
- **团队设置**：概览与工作目录、团队灵魂、智能体名册、团队插件；点名称左边的头像选风格和角色。
- **插件中心**：团队插件与组织插件；聊天机器人（飞书 / 钉钉 / Telegram 及插件平台）、邮箱（Gmail 或 IMAP，凭据存系统钥匙串）和 OAuth 连接器都在这里配置。
- **智能体总览**：右上角切换皮肤。
- **侧栏底部账号**：登录 AgenTeam 账号，管理资料、组织、团队技能和云转写。
- **团队记忆**：随时直接修改 `.claude/rules/03-USER.md` 更正画像；关闭跨团队共享用 `config.json` 的 `shareUserProfile: false`；主动提醒在 `memory/PROACTIVE_RULES.md` 开关。

## 架构

| 目录 | 内容 |
| --- | --- |
| `src/renderer/` | React 19 + Vite 桌面界面；`features/team-office/` 是智能体总览与皮肤 |
| `src/server/` | Node.js Sidecar：SessionEngine 与各 Runtime 适配，每个会话独立进程 |
| `src-tauri/` | Tauri v2 Rust 壳：进程、持久化、HTTP/SSE 代理、自动化任务存储 |
| `src/cli/` | `agenteam` CLI |
| `src/shared/` | 前后端共用的类型与纯逻辑 |
| `src-tauri/src/profile_sync.rs` `memory_*.rs` | 画像同步，以及记忆更新与 Gardener / Molt 的调度 |
| `src-tauri/src/mail_service/` `hub_account/` `recording/` | 邮箱四个能力、AgenTeam 账号、录音与云转写 |
| `bundled-workspaces/` `bundled-skills/` | 内置团队模板与系统技能（记忆、画像、知识库、主动提醒等） |
| `specs/` | 架构、设计规范、模块技术文档与构建指南 |

## 文档

- [开发指引](DEVELOPMENT.md)：环境、构建、检查与测试
- [架构文档](specs/ARCHITECTURE.md) · [界面设计规范](specs/DESIGN.md)
- [画像与记忆](specs/tech_docs/assistant_profile.md) · [知识库](specs/tech_docs/knowledge_base.md) · [system-reminder 协议](specs/tech_docs/system_reminder_protocol.md)
- [邮箱连接器](specs/tech_docs/mail_connector.md) · [AgenTeam 账号](specs/tech_docs/hub_account.md) · [录音与云转写](specs/tech_docs/recording_and_speech_recognition.md) · [订阅额度](specs/tech_docs/subscription_quota.md) · [能力目录](specs/tech_docs/capability_catalog.md)
- [任务与自动化](bundled-skills/agenteam-docs/references/automation.md) · [技能、工具与插件](bundled-skills/agenteam-docs/references/tools-skills-plugins.md) · [Agent 与聊天机器人](bundled-skills/agenteam-docs/references/agents-channels.md) · [设备组网](bundled-skills/agenteam-docs/references/agent-network.md)
- [更新日志](CHANGELOG.md) · [贡献指南](CONTRIBUTING.md)

## Star History

[![Star History Chart](https://api.star-history.com/svg?repos=micsnq2yoma-lgtm/AgenTeam&type=Date)](https://star-history.com/#micsnq2yoma-lgtm/AgenTeam&Date)

## 致谢

AgenTeam 站在这些项目的肩膀上，完整的第三方许可见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

- [MyAgents](https://github.com/hAcKlyc/MyAgents)（AGPL-3.0-only）：桌面应用、Runtime、任务系统的上游
- [AgenTeam pixel-office](https://github.com/micsnq2yoma-lgtm/Agent)（MIT）：像素员工与办公室
- [claude-code-pixel-pet](https://github.com/zhizunbao-studio/claude-code-pixel-pet)：DeepSeek 鲸鱼的轮廓
- Cormorant Garamond（SIL OFL 1.1）：字标字体

## 许可

本仓库沿用上游的 [GNU AGPL v3.0](LICENSE)（`AGPL-3.0-only`）。分发修改版或通过网络向用户提供修改版时，需要按 AGPL 提供对应源码。授权细节见 [LICENSING.md](LICENSING.md) 与 [COMMERCIAL-LICENSING.md](COMMERCIAL-LICENSING.md)，第三方组件见上方[致谢](#致谢)。
