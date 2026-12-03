# 评估：彻底移除上游服务器依赖（第三类）与内部标识（第四类）

> 2026-12-03，基于 `main` 6c15f24f。**用户决策见 §5**，与 §0 推荐不同的地方以 §5 为准。第一、二类（用户可见文案、`agenteam_files/`、主题 id）已在 `aa92a5b` 合并；法律文件署名按用户决定不改。本文只评估，不含代码改动。

## 0. 结论速览

| 项 | 现状 | 能否彻底移除 | 推荐 | 需要决定 |
|---|---|---|---|---|
| 托管 Codex 运行时 | 运行时从 `download.myagents.io` 下载上游重打包、上游私钥签名的制品 | 能 | 改为直接下载 OpenAI 官方 npm 平台包，用写死在仓库里的 sha512 校验 | 是 |
| CLIProxy | 随包基线已来自官方 GitHub Release；`download.myagents.io` 只用于线上组件更新 | 能 | 删除线上更新通道，随 App 发版升级 | 否 |
| Cuse | 打包时从 `download.myagents.io` 下载最新版，构建失败即中断 | 能（Apache-2.0，可再分发） | 固定版本放到协作者自建的下载服务器（2026-12-03 改判，见 §5），锁文件写死 sha256 | 是 |
| 语音模型包 | 运行时从 `download.myagents.io` 下载 | 已在计划中 | 随 `cloud_speech` S4 删除，无需单独处理 | 否 |
| **TokenDance 归因（新发现）** | 每个请求带 `X-App-URL: https://myagents.io`，授权时 `app_url=https://myagents.io`、`key_name=MyAgents` | 能 | 已决定删除整个 Provider（见 §5），归因随之消失 | 否 |
| 零散引用 | 日志过滤 `analytics.myagents.io`、atmer 模板 README 链接 `myagents.ai`、测试数据里的 myagents 域名 | 能 | 直接清理 | 否 |
| 内部标识（第四类） | 约 3,400 处、730 个文件 | 能，但不能到"零" | 按类分批机械改名 + 兼容读取 + CI 守卫；前提是先定好上游移植策略 | 是 |

如果第三类全部按推荐执行，**不再需要自建下载服务器，也不再需要组件签名密钥**。[`upstream_cdn_migration.md`](../upstream_cdn_migration.md) 交给协作者的自建方案随之作废（协作者已经配好的服务器可以不用）。这是本评估最大的影响，需要用户先确认。

## 1. 第三类：上游服务器

### 1.1 已确认不依赖上游的

- **自动更新**：`tauri.conf.json` 指向 `github.com/micsnq2yoma-lgtm/AgenTeam` 的 Release，更新签名公钥是我们自己的。
- **埋点**：上报地址只来自构建环境变量 `VITE_ANALYTICS_ENDPOINT`，发布流程没有设置，等于关闭。
- **Agent 网络**：没有写死中转地址，由用户配置；中转由我们的 Hub 替代。协议包 `vendor/agent-network-protocol` 是固定版本的离线 tarball，运行时不访问上游。它的来源仓库仍是上游，可按 Hub 计划迁到 `AgenTeam-Protocol`，不影响运行。
- **深链协议**：已是 `agenteam://`。

### 1.2 托管 Codex 运行时

**现状**：`src/shared/managed-codex-runtime.json` 锁定版本（当前 0.171.0）。客户端到 `https://download.myagents.io/runtimes/codex/sets/codex-<版本>/` 读取上游签名清单（公钥 id `myagents-runtime-manifest-ed25519-2026-06`），再下载制品。代码在 `src-tauri/src/managed_codex.rs`（主机名与路径前缀白名单）、`src/shared/config-types.ts`（`MANAGED_CODEX_REQUIRED_RUNTIME`）、CSP、发布脚本 `publish_managed_codex_runtime.*` 与 `scripts/package-managed-codex-runtime.mjs`。

**关键事实**：上游的制品就是 OpenAI 官方 npm 平台包的重打包（`multi_agent_runtime.md`："原生文件清单以实际 npm 平台包为准"）。已核实 `@openai/codex@0.171.0` 在 npm 上为 Apache-2.0，按平台发布 `0.171.0-darwin-arm64` / `darwin-x64` / `win32-x64` / `win32-arm64` / `linux-*`，每个包带 sha512 integrity。

| 方案 | 做法 | 成本 | 风险 |
|---|---|---|---|
| A. 自建（现有交接文档） | 协作者服务器 + 我们自己的签名私钥 | 一台服务器、私钥保管、每次升级发布 | 服务器和私钥成为新的单点 |
| **B. 官方 npm + 写死哈希（推荐）** | 升级脚本读取 npm 元数据，把每个平台包的 URL、大小、sha512 写进 `managed-codex-runtime.json`，随 PR 审核；客户端只按锁文件下载并校验 | 改写 `managed_codex.rs` 的清单获取与校验（从"下载并验签清单"变成"读本地锁"），解包按 npm 包布局；删掉发布脚本和上游公钥 | 信任锚变成 App 自身的发布签名，等价于现在；npm 在国内慢时可以额外允许 `registry.npmmirror.com`（同一 tarball，哈希相同，不放宽信任） |
| C. 只支持用户自装的 Codex | 删除托管 Codex，只保留现有的系统 CLI 模式 | 删除量最大 | 失去"开箱即用"，用户要自己装 Node/Codex |

推荐 B：零服务器、零密钥，升级只需改一个锁文件。

### 1.3 CLIProxy（Antigravity 订阅）

**现状**：随包基线 `src/shared/managed-cliproxy-source.json` 已经直接来自 `github.com/router-for-me/CLIProxyAPI` 的官方 Release，固定 sha256。`download.myagents.io/runtimes/cliproxy/manifest-v1.json` 只用于**不发版的线上组件更新**，相关文件：`src-tauri/src/cliproxy/manifest.rs`、`.github/cliproxy/manifest-v1.json`、`scripts/package-cliproxy-component.mjs`、`scripts/publish-cliproxy-component.mjs`。按 `managed_cliproxy.md`，组件更新本来就没有用户界面入口。

**推荐**：删除线上更新通道和上游公钥，CLIProxy 只随 App 发版升级（改 `managed-cliproxy-source.json`）。代价是 CLIProxy 出紧急修复时要发一个 App 版本。

### 1.4 Cuse（桌面操作 Skill）

**现状**：`scripts/prepare-cuse-bundle.mjs` 每次打包都读 `download.myagents.io/cuse/bundles/latest.json` 取**最新版**；`scripts/cuse-release-lock.json` 记录了 0.4.8 的清单哈希，但脚本本身没有版本固定。上游下线时打包直接失败。

**已核实**：0.4.8 Skill 包内 `LICENSE` 为 Apache-2.0，带 `THIRD_PARTY_NOTICES.md`，允许再分发。

| 方案 | 做法 | 成本 |
|---|---|---|
| **A. 镜像到自己的 GitHub Release（推荐）** | 把固定版本的两个平台 ZIP 原样上传到本仓库一个专用 Release（如 `cuse-v0.4.8`），锁文件写死 URL + sha256 + 大小；打包脚本只认锁文件，不再取 latest | 改脚本和锁文件；升级时手动搬一次 |
| B. 删除 Cuse | 去掉 Skill 与打包步骤 | 失去桌面操作能力 |
| C. 维持上游 | 不改 | 继续依赖上游 |

注意：Apache-2.0 要求保留 `LICENSE` 和 NOTICE，ZIP 原样转存即满足；`THIRD_PARTY_NOTICES.md` 需补一行。

### 1.5 语音模型包

随 [`cloud_speech/tasks.md`](../cloud_speech/tasks.md) S4 整体删除（含 `media-worker`、模型包管理器、`publish_speech_model_set.sh`、`prepare-speech-model-mirror.mjs`）。这部分约占 `MYAGENTS_SPEECH_*` 等 150 处内部标识，也会一并消失。**第四类改名应排在 S4 合并之后**，避免和删除代码互相冲突。

### 1.6 TokenDance 归因（新发现）

> 已决定：采用 B，删除 TokenDance Provider（见 §5）。以下为决策前的评估，保留作背景。

TokenDance 是上游的合作模型服务商。我们发出的每个请求都声明自己是 MyAgents：

- `src/shared/tokendance.ts`：`TOKENDANCE_APP_URL = 'https://myagents.io'`，在 `agent-session.ts`、`openai-bridge/handler.ts`、`provider-probe.ts` 作为 `X-App-URL` 发送；
- `src-tauri/src/tokendance.rs`：请求头 `x-app-url`，授权链接参数 `app_url=https://myagents.io`、`key_name=MyAgents`（用户在 TokenDance 后台看到的 Key 名就是 MyAgents）。

后果：AgenTeam 用户在 TokenDance 的用量可能被计到上游名下（如果对方按应用做分成或统计）。

| 方案 | 做法 | 风险 |
|---|---|---|
| **A. 换成自己的标识（推荐）** | `app_url` 改成 `https://github.com/micsnq2yoma-lgtm/AgenTeam`，`key_name` 改成 `AgenTeam` | 如果 TokenDance 只接受登记过的 `app_url`，授权会失败。必须先用测试账号走一遍授权、对话、余额查询 |
| B. 删除 TokenDance Provider | 去掉预设与授权流程 | 已在用的用户需要换 Provider |
| C. 不改 | — | 继续为上游带量 |

如果 A 验证失败，可以联系 TokenDance 登记 AgenTeam，或者退到 B。

### 1.7 零散引用（直接清理）

- `src/renderer/components/UnifiedLogsPanel.tsx`：过滤 `analytics.myagents.io` 的日志，已无意义，删除。
- `bundled-workspaces/atmer/README.md`：表格里的 `[MyAgents](https://myagents.ai)`，改成 AgenTeam。
- 测试数据：`agent_network/identity.rs`（`space-dev.myagents.io`）、`browser.rs`（`space.myagents.io` 回调）、各类 `*.myagents.invalid` / `.test`，换成 `example.invalid`。
- `tauri.conf.json` CSP 里的 `https://download.myagents.io`，在 1.2–1.5 完成后删除。

## 2. 第四类：内部标识

### 2.1 盘点（`main` 6c15f24f，不含 `CHANGELOG.md` 和锁文件）

| 类别 | 规模 | 例子 | 改名的兼容问题 |
|---|---|---|---|
| Rust crate / 包名 | 约 10 个 | `myagents_media_worker*`、`myagents_managed_http`、`myagents_agent_network_protocol` | 纯构建期，无持久化；media worker 随 S4 删除；协议包名与 vendored tarball 绑定，迁到 `AgenTeam-Protocol` 时一起改 |
| 环境变量 `MYAGENTS_*` | 689 处 / 160 文件（其中语音约 150 处随 S4 消失） | `MYAGENTS_PATCH`、`MYAGENTS_KILL_PROCESSES`、`MYAGENTS_MINISIGN_PUBKEY` | 进程间传递的同版本内原子改；CI / 构建用的要同步改 secrets 和脚本；用户可能手动设置的调试开关要新旧都读一个版本 |
| 请求头 `X-MyAgents-*` | 54 处 / 26 文件 | Rust 代理 ↔ Sidecar ↔ CLI | 同版本原子改；Sidecar 新旧都接受一个版本，覆盖升级瞬间仍在运行的旧 CLI 进程 |
| URL 协议与本地主机名 | `myagents-resource` 71 处、`myagents://` / `myagents.localhost` 25 处、`myagents.proxy` 17 处 | `lib.rs` 注册 `myagents-resource` 与 `myagents` 两个 scheme；CSP | 若旧会话记录里存有这类 URL，删掉旧 scheme 会让历史图片/附件失效。**旧 scheme 需长期保留为别名**，新生成的才用新名 |
| 提示词标签 `<myagents-*>` | 112 处 / 30 文件 | `<myagents-identity>` 等 | AI 可见。旧会话记录里有旧标签；所有解析、隐藏、剥离这些标签的代码必须新旧都认 |
| localStorage 键 `myagents:*` | 57 处 / 23 文件 | `myagents:theme-bootstrap` | 读旧写新再删旧的一次性迁移；不迁移会丢失界面偏好 |
| 临时文件前缀 | 若干 | `.myagents-export-*.tmp`、`.myagents-speech-*` | 清理逻辑要继续扫旧前缀 |
| 函数 / 变量 / CSS 类 / 文件名 | 其余大部分 | `myagentsDataDir`、`src/cli/myagents.ts`、`bundled-agents/myagents_helper/`、品牌图片 | 无持久化。`myagents_helper` 目录被打包进资源，需确认安装后的目标路径不依赖目录名 |
| 文档 `specs/` | 约 40 处 | 产品名、路径 | 无兼容问题 |

### 2.2 必须保留的（"零"做不到）

以下字符串是兼容或法律需要，改名后仍会存在，应列入守卫脚本的白名单：

- 旧数据读取：`myagents_files/`、旧主题 id 迁移、旧 `~/.myagents` 迁移、旧 localStorage 键迁移、旧 URL scheme 别名、旧提示词标签解析、旧临时文件清理；
- `CHANGELOG.md`（上游历史）和 `LICENSING.md` 等法律文件；
- 第三方原文（vendored 依赖的补丁说明等）。

### 2.3 最大的成本：上游移植

`main` 上有持续移植上游版本的记录（如 `dev/integrate-post-v077`）。全量改名后，上游的每个补丁都会在改过名的行上冲突。两种走法：

- **不再移植上游**：成本消失，可以一次改完。
- **继续移植**：改名必须做成可重复执行的机械映射：
  1. `scripts/upstream-rename-map.json`：一张固定的旧名 → 新名对照表（env、header、scheme、标签、crate、函数前缀、文件路径）；
  2. `scripts/upstream-port.mjs`：先对上游补丁执行同一映射，再 `git apply -3`。这样冲突只剩真正的逻辑差异；
  3. 每次改名提交只做映射，不夹带逻辑修改，便于审查和回退。

### 2.4 防止回潮

新增 `scripts/verify-no-myagents.mjs` 并接入 CI：扫描全仓库，出现白名单（§2.2）以外的 `myagents` 即失败。否则移植上游或新代码会不断带回旧名。

## 3. 推荐分期

| 期 | 内容 | 依赖 |
|---|---|---|
| P0 | 删除 CLIProxy 线上更新通道；§1.7 零散清理；~~TokenDance 改标识~~（已改为删除 Provider，见 §5） | 无，可马上做 |
| P1 | Codex 改为官方 npm + 锁文件哈希；Cuse 随自建服务器发布；删除 CSP 中的上游域名；作废 `upstream_cdn_migration.md` | 用户确认 §4-1、§4-2 |
| P2 | 第四类按类改名：crate → env / header（原子 + 双读）→ URL scheme（旧名保留为别名）→ 提示词标签（双认）→ localStorage（迁移）→ 函数 / 文件名 → 文档；每步一个提交；最后接入 §2.4 守卫 | S4 合并；用户确认 §4-4 |

P2 规模估计：约 700 个文件、每步都要跑全量测试（含 Rust）。按类分 6–8 个提交，在一个分支里完成后整体合并。

## 4. 需要用户决定

1. **托管 Codex**：B（官方 npm + 锁文件哈希，推荐）／A（继续自建）／C（只支持自装 Codex）？
2. **Cuse**：A（镜像到自己的 GitHub Release，推荐）／B（删除）？
3. **TokenDance**：A（换成 AgenTeam 标识，先验证，推荐）／B（删除 Provider）？
4. **今后还移植上游吗？** 不移植：P2 一次改完；继续移植：P2 按 §2.3 做映射脚本。
5. 如果 1 选 B、CLIProxy 按推荐删除更新通道，**协作者配置的下载服务器就不再需要**；是否通知协作者停止 `upstream_cdn_migration.md` 的工作？

## 5. 用户决策（2026-12-03）

| 问题 | 决定 | 落地 |
|---|---|---|
| 托管 Codex | **继续自建服务器**（不采用 npm 方案） | 保留在 [`upstream_cdn_migration.md`](../upstream_cdn_migration.md) 协作者范围内 |
| CLIProxy | 既然自建服务器和组件签名密钥都会有，**一并留在协作者范围**，线上更新通道改指向自建服务器；不再单独删除 | 同上；§1.3 的"删除线上更新通道"作废 |
| Cuse | ~~镜像到 GitHub Release~~ → **改判：放自建下载服务器**（`https://download.agenteamhub.com/components/cuse/bundles`，2026-12-03 用户再次决定） | 回到协作者范围，沿用 PR #10 的离线重定位方案（只改清单四个 URL，ZIP 字节不变）；清理任务不再做 Cuse 镜像 |
| 上游移植 | **不再移植上游，内部标识一次改完** | §2.3 的映射脚本不做；P2 在 S4 合并后执行，接入 §2.4 守卫 |
| C2 | Rust 持有钥匙串 + 仅 Sidecar 可用的独立凭据通道 | 见 `specs/handoff/connector_catalog/PROPOSAL.md` §9 |
| TokenDance | **B：删除 Provider** | 预设、授权、余额 / 充值与归因头整体删除；启动时清除旧用户 `config.json` 中的残留（含 API Key），见 `third_party_providers.md`「已下线的 Provider」。§2 改名不再需要为归因标识设例外 |

P0 中的零散清理（§1.7）不依赖决策，可随时做。

