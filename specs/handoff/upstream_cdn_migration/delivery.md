# 交付：L1 下载迁移（自有下载站与组件签名）

## 整线上线：download.agenteamhub.com 与新组件信任根（2026-12-04）

分支 `dev/self-hosted-downloads`，基于 main `af28830d4`。下文“Cuse v0.4.8 清单与本地制品准备”及之后各节是此前离线子阶段的历史记录。合并须用户授权；合并顺序仍为 L3 先、L1 后（L3 已在 main）。

### 部署了什么

| 项目 | 结果 |
|---|---|
| 主机 | `download.agenteamhub.com`，A 记录 → `70.39.200.211`（与 Hub 同一台香港主机），Let's Encrypt 证书由 Hub 自带的 Caddy 签发 |
| 隔离 | 站点根 `/data/download-site`，root 所有、0755；Caddy 只读挂载为 `/srv/download`，Hub 容器不挂载；只允许 GET/HEAD（POST 实测 405），不列目录（实测 404），`*.json`/`*.sig` 返回 `Cache-Control: no-cache`，不写访问日志。部署配置见 AgenTeam-Hub `dev/speech-download-launch` 的 `deploy/sites/` |
| 根路径 | Managed Codex：`/components/codex/runtime-sets/<runtime-set>/<platform>/`；CLIProxy：`/components/cliproxy/`；Cuse：`/components/cuse/bundles/` |
| 组件公钥 | minisign key id **`B96CBCECCBDAC1C3`**（`src-tauri/component-resources.pub`）。updater 为 `C5F204A1014395E9`，原上游为 `F7FD9B23118E82E9`，三者不同。私钥与口令只在受控发布环境（发布者本机 `~/.agenteam/secrets`，ACL 仅限本人），不进仓库、日志或对话 |
| fixture 方案 | §4.3 (a)：`internal-manifest.json` 用一次性测试密钥签名（`F4C84DAA26700C8E`，仅提交公钥），`scripts/sign-cliproxy-test-fixture.mjs` 每次生成新密钥并丢弃私钥。测试构建额外信任该测试公钥，发布构建不编译进去。`.github/cliproxy/manifest-v1.json` 是随包真实清单，按 (b) 用生产私钥重签 |

### 发布内容（共 20 个文件）

- **Cuse v0.4.8**：四个原样 ZIP、重定位清单，最后发布 `latest.json`（候选锁的精确字节）。
- **Managed Codex codex-0.171.0**：三平台制品与上游字节一致（先用上游公钥校验清单与制品签名、复算 SHA256，再镜像）；每平台清单只改 `url` 与制品 `signature`，用新私钥重签清单与制品签名。
- **CLIProxy 8.0.79**：取仓库随包快照（与客户端 source lock 一致；上游线上清单只有 8.0.13），三平台制品字节不变，清单只改三个 URL，controls 保持 `policyRevision 2 / enabled`（与上游线上一致，避免同修订冲突），用新私钥重签。
- 上传：`scripts/download-site-publish.mjs`（SSH，同目录临时名后原子改名；不可变文件已存在且字节不同则拒绝；清单/签名最后）。三个大制品由服务器直接从原上游 URL 拉取并按签名清单中的 SHA256 校验后落位，字节与本地已验真的副本相同。

### §5 验证结果

| 检查 | 结果与证据 |
|---|---|
| 公开 GET 复算 | 20/20 通过：每个文件实际 GET 下载后 size/SHA256 与签名清单或 Cuse inventory 一致（Cuse 六文件合计 21,117,633 字节；Codex 制品 158,083,419 / 168,255,309 / 193,902,469 字节；CLIProxy 24,454,186 / 27,344,566 / 27,119,681 字节） |
| minisign 本地验签 | 公开下载的四份清单 + 三个 Codex 制品签名用 `minisign 0.12`（发行包已用作者公钥验证）以新公钥验签通过 |
| 反向探针：旧私钥 | 新清单用原上游公钥验证全部失败；单元测试 `manifests_signed_by_the_former_upstream_key_are_rejected` 用真实上游签名的旧 fixture 断言被拒 |
| 反向探针：改一个字节 | `installed_selection_remains_fixed_across_app_and_sdk_changes` 对已签名 fixture 追加一个字节后 `verify()` 失败；迁移测试同样断言篡改记录仍导致构造失败 |
| 反向探针：换主机 | Codex `manifest_rejects_urls_off_the_first_party_host`（example.com、原上游主机、`download.agenteamhub.com.evil.test`、http、其他 runtime set、跨组件路径）；CLIProxy `numeric_versions_and_artifact_paths_are_unambiguous`（原上游主机、Codex 路径、`:443`、http、`%2F..`、相似域名）。首轮 CI 发现显式 `:443` 被 URL 解析器规范化后通过，已改为原始前缀精确匹配（`e60c03cc0`） |
| 上传器反向探针 | 对已发布的 `releases/v0.4.8/manifest.json` 以不可变方式上传不同字节：拒绝，服务器文件 SHA256 仍为 `3f288ef2…`，无残留临时文件 |
| Cuse prepare | `node scripts/prepare-cuse-bundle.mjs x86_64-pc-windows-msvc --locked` 从新 feed 下载清单与 Windows Skill ZIP，校验 `a0725b4d…` 后解包，`cuse --version` 输出 `cuse 0.4.8` |
| CLIProxy prepare | `node scripts/prepare-cliproxy.mjs win32-x64` 从新主机下载 8.0.79 制品并通过构建期签名/摘要校验 |
| 本地 JS | 改动涉及的 node 测试 23/23、vitest 70/70；Cuse 相关 80 项 79 通过、1 项 macOS 条件跳过；`test:classification` 通过 |
| 正式 CI | [47249651214](https://github.com/micsnq2yoma-lgtm/AgenTeam/actions/runs/47249651214)（`e60c03cc0`）success：cargo test（含新增信任根、迁移、主机测试）与 clippy 红线、typecheck/lint/tests/build smoke、Windows cargo check 通过；macOS CLIProxy lifecycle 按条件跳过，不记为 macOS 通过。首轮 [47247965123](https://github.com/micsnq2yoma-lgtm/AgenTeam/actions/runs/47247965123) 因上述 `:443` 断言失败 1 项（1806 通过） |
| 桌面手动 | 未验证。`agtest` 账户隔离安装与启动通过（与 0.7.7 共存、独立数据目录，日志 `[cliproxy] component update phase=ready target=8.0.79`）；UI 内启用 Managed Codex / CLIProxy 未完成，因委派会话运行在隐藏窗口站桌面无法操作，详见 cloud_speech/delivery/S5.md |

### 升级迁移（偏离交接的补充）

交接未覆盖已安装客户端：CLIProxy 的 `component-state.json` 持久化由上游密钥签名的 controls/current/previous/pending，`ComponentStore::new` 重新验签失败会使组件永久不可用。现按签名中的 key id 识别**仅限原上游密钥**签发的记录，读取时退役一次，由新签名的随包批准记录接替（同一产物摘要，复用已安装文件，不触碰账号目录）；其他签名失败仍失败关闭。该处理只读取 key id，不赋予任何信任。Managed Codex 的 `installed.json` 只检查签名存在，制品字节不变，不需要迁移。

### 未验证

- 全新数据目录下安装/修复 Managed Codex、CLIProxy 首次启用与更新、旧状态迁移的真实桌面流程：用户将按 `workspace/s5-speech/desktop-verification-checklist.md` 自行验收。
- macOS 任何平台流程（无 Mac 环境；CI macOS 作业条件跳过）。
- 已发布的旧客户端继续从 `download.myagents.io` 下载，属预期，未做兼容处理。


## 历史：Cuse v0.4.8 清单与本地制品准备

### C1、C2 远程审查修订

- C1 已在 main `097d655eb49c63bb1f4496311f8f922991e1c84d` 上重新排列本线六个提交。重排时显式丢弃 `4fdeb6109`，权限发布等待逻辑只来自 main 的 `7b66b401f`。`git diff origin/main...HEAD -- src/server` 无输出，交接索引相对 main 只更新下载迁移一行。远端重排前记录的分支头为 `b4f3401275adb731d4ed3c2d957e1fe29ec00353`。
- C2 要求手动提供本地发布目录，inventory 默认取仓库的公开固定版本。无参返回 2，打印用法并说明六文件发布目录须在本地准备。路径缺失、无效 JSON 和布局或摘要校验失败均返回 1，打印固定原因。异常值、文件名、内容和运行堆栈不会进入诊断。
- `node --test scripts/relocate-cuse-manifest.test.mjs` 输出 `tests 66 / pass 66 / fail 0`。仅传已备妥的发布根目录实际回读 `files: 6, bytes: 21117633, result: PASS`，包括四个原 ZIP。服务器和生效锁切换均未验证。
- 实现 `ef1f41e7782f00924b99e7c76a7ad978e4b8574c` 的[分支 CI](https://github.com/micsnq2yoma-lgtm/AgenTeam/actions/runs/47164420841)及 [PR CI](https://github.com/micsnq2yoma-lgtm/AgenTeam/actions/runs/47164431347) 均成功，三个启用作业通过，已有 macOS 条件作业跳过。另在只含该 HEAD 的深度 1 完整检出实跑重定位探针 11/11，发布树探针 11 项按预期拒绝、3 项按预期接受、1 项 Windows 文件符号链接因 EPERM 未验证。输入前后字节一致。[PR #10 checks](https://github.com/micsnq2yoma-lgtm/AgenTeam/pull/10/checks)展示后续文档补记检查。

## 上一轮 rebase 验收

审查提交为 `4fdeb61096dcdccde9a55a754f4389a7d1b7e181`，基于 main `872ba67ffbda9249326c2cfe0359d75a3fca6456`。main 已含相同的面板 lint 修正，rebase 自动剔除了重复提交。下载脚本和四份锁定 JSON 与上一轮审查一致，README 中新增的路由及 ASSESSMENT §5 保留。

重定位测试 65/65。只含该提交的深度 1 检出重放了 11/11 个重定位探针。真实制品树 15 个场景中，11 项按预期拒绝、3 项按预期接受，Windows 文件符号链接场景因 EPERM 未验证。

上一轮 CI 在集成测试发现 5 个失败，本地在新基线上全部复现。测试立即读取异步权限请求时还能看到空队列。修正只等待相应请求实际出现，保留原有权限决定、重放、撤销和来源检查。修后 3 个用例首次通过，另 2 个在共享的模拟会话启动阶段超时，单独重跑均通过。该提交的两轮正式检查均成功。每轮的 Windows cargo check、typecheck/lint/tests/build smoke、cargo test/clippy 三项通过；macOS CLIProxy 生命周期作业按条件跳过。见[分支 CI](https://github.com/micsnq2yoma-lgtm/AgenTeam/actions/runs/47136560054)及[PR CI](https://github.com/micsnq2yoma-lgtm/AgenTeam/actions/runs/47136570893)。

## 首轮验收记录

- 分支：`dev/cuse-manifest-relocation`；基线：`13f65266f6e619a0a934ffa08ddda075f2b0c7d4`；实现提交：`bae10df61f050b4f87cff9b33eb3ddcbf498c551`。主 Agent 与独立 L4 已完成本地复核，实现提交的[正式 CI](https://github.com/micsnq2yoma-lgtm/AgenTeam/actions/runs/47084344977) 成功；[草稿 PR #10](https://github.com/micsnq2yoma-lgtm/AgenTeam/pull/10) 供远程审查。未合并或部署。
- 离线清单阶段准备 URL 重定位工具、来源 fixture、发布候选及测试/文档；后续本地制品阶段取得四个原 ZIP，核验实际字节并准备六文件目录。旧 L1 工作树/分支与已关闭 PR 未恢复，没有混入 L3 或签名迁移。
- 目标 feed 已获确认：`https://download.agenteamhub.com/components/cuse/bundles`。下载服务器尚未建立，公开站点未验证；DNS、服务器部署及客户端下载切换均未执行。
- `scripts/prepare-cuse-bundle.mjs` 的 `FEED`、`scripts/cuse-release-lock.json` 生效锁和所有生产签名根保持原样。**L1 迁移整线未完成**；整体顺序仍为 **L3 先合（删除本地引擎），L1 后合（下载迁移）**，本子阶段不申请合并。

## 交付内容与边界

| 内容 | 位置 / 约束 |
|---|---|
| 离线发布准备工具 | [`scripts/relocate-cuse-manifest.mjs`](../../../scripts/relocate-cuse-manifest.mjs)：只接受固定 v0.4.8 的已知 schema；源清单先匹配旧锁，再重写四个已知 URL |
| 原始锁定输入 | [`scripts/fixtures/cuse-v0.4.8/`](../../../scripts/fixtures/cuse-v0.4.8/)：主 Agent 只读获取并核验的上游清单与原锁；不含 ZIP、密钥或凭据 |
| 待发布候选 | [`cuse/v0.4.8/manifest.json`](cuse/v0.4.8/manifest.json)、[`cuse-release-lock.candidate.json`](cuse/v0.4.8/cuse-release-lock.candidate.json)：仅 staging，不是当前生效下载配置 |
| 回归测试 | [`scripts/relocate-cuse-manifest.test.mjs`](../../../scripts/relocate-cuse-manifest.test.mjs)，已纳入 `test:build-scripts` |
| 字节保真 | `.gitattributes` 将来源 fixture 与候选 JSON 标为 `-text`；不允许 Windows autocrlf 改写摘要覆盖的字节 |
| 文档 | 迁移交接 §0/§3/§4.2/§5/§6/§7/§8、Cuse 构建文档、公共资源文档中的 Cuse 现状、交接目录状态，以及并行提示词的既定合并顺序 |

清单保留 `schema_version=1`、`version=0.4.8`、`source_commit=bb243f7f1025814137e0056aa305961b846f34cf`。实际源含 `mcp` / `skill` 各两个平台，共四个 URL，均已重定位；客户端仍只消费 Skill。其余字段语义、四个 ZIP 的文件名/size/SHA256 均未改变，工具也不读取、下载、解包或重新压缩 ZIP。

工具不复用 `prepareCuseBundle` 的联网/解包流程，也不新增下载或缓存框架；它使用 Node 内置模块验证本地输入并写入显式的新目录。目标 feed 仅是发布准备参数，不能注入运行时配置。原清单/锁不匹配、未知结构、非法描述符、非 HTTPS、userinfo、端口（含显式 443）、query/hash、编码、路径穿越与规范化歧义均拒绝。既有目录不可覆盖；输入验证失败无输出，普通写入/读回失败清理本次 staging。强杀留下的 staging 不构成发布成功，必须重新验证。

## 清单字节与制品身份

| 对象 | size | SHA256 |
|---|---:|---|
| 原始 manifest | 1191 | `4ad1a28c33f31b5d7522b42f3593e582868733d3de49bd9f2a07d16fb17fd955` |
| 候选 manifest | 1251 | `3f288ef2aaae4a914b80cebbf0d548c5b95627ddd1184f4421fe5627d9ee522a` |
| mcp / macos-universal ZIP | 7461738 | `6b733d50e40fe5d84a36db3caee9661d6c9131dbe8cecd2f3a29ba394de2c47f` |
| mcp / windows-x64 ZIP | 3054701 | `54c45d149cc5d79f6bef839122ccecf0eeb1baa48abb09097398517863a30208` |
| skill / macos-universal ZIP | 7503129 | `1bfd3f22a189eac9a85902f9d9c4b835c4a10273a7a89d9a0cc26fd108967af8` |
| skill / windows-x64 ZIP | 3096545 | `a0725b4d0505f3b5495a0ae7226429ae8dee4a3b76ae24ff18e3dc16c056ffd0` |

离线清单阶段的 ZIP 行只证明清单身份前后不变；后续本地制品预检已取得四个原 ZIP 并独立复算实际字节，结果同上，详见下节。这仍不是新站点公开下载验证。候选清单 URL 为 `https://download.agenteamhub.com/components/cuse/bundles/releases/v0.4.8/manifest.json`；ZIP 路径保持 `releases/v0.4.8/cuse-{mcp|skill}-v0.4.8-{platform}.zip`。

工作树实测：真实来源重放与入库候选逐字节一致；`git -c core.autocrlf=true hash-object --path=...` 与 `git hash-object --no-filters ...` 对四份 JSON 均一致。显式暂存后另用 `git cat-file blob :<path>` 读取 index，并以 `git -c core.autocrlf=true checkout-index --prefix=<隔离目录>/` 导出；四份 JSON 的工作树、index、export 字节完全一致，两份 manifest 均与各自锁中 size/SHA256 匹配。`git diff HEAD -- scripts/prepare-cuse-bundle.mjs scripts/cuse-release-lock.json` 为空。

## 验证记录

环境：Windows，Node `v24.16.0`。只读使用已存在的 `E:/ArmBuild/main-merge/node_modules` junction，未安装、更新或修改共享依赖。默认测试使用合成 fixture / 临时目录，不访问外网或真实用户数据。

| 检查 | 结果 |
|---|---|
| 重定位测试（独立及相关合跑） | 65 项通过；含真实候选重放、四个 URL 之外不变、实际输出摘要、来源锁漂移/结构/地址拒绝、第二文件写入失败和读回损坏清理、CLI 参数校验 |
| Cuse prepare + build-resource-staging + relocation 合跑 | 101 项：96 通过、3 失败、2 Windows 条件跳过。失败为现有 macOS host restore 的 arm64 / x86_64 子用例及其父项：`/bin/bash: -c: line 15: syntax error: unexpected end of file`；相关源脚本和测试未修改，尚不宣称整组通过 |
| `npm run verify:agent-docs` | 4/4 测试通过；42 routed docs、61 文档链接检查通过 |
| `npm run test:classification` | 通过：358 server tests，84 integration，7 credentialed |
| `npm run typecheck` | 通过，exit 0；pretypecheck 的协议与补丁只读检查通过 |
| `npm run lint` | 通过，exit 0；ESLint 通过，depcruise 0 errors / 17 no-orphans warnings；文档检查通过。未修改规则或 suppress |
| `npm run test:build-scripts` | 未通过：362 项，308 通过、7 失败、47 条件跳过。失败范围见下文；没有禁用或修改测试以通过 |
| L4 独立审查 | [子阶段通过](acceptance/cuse-relocation.md)：独立相关测试 78 通过 / 1 既有 macOS 条件跳过，typecheck / 无缓存 ESLint / deps / docs 通过；11 组对抗探针在暂存候选与干净隔离提交都通过 |
| 正式 CI（实现提交 `bae10df61`） | [47084344977](https://github.com/micsnq2yoma-lgtm/AgenTeam/actions/runs/47084344977) completed / success，无重跑。JS typecheck / lint / classification / build-scripts / unit / dom / integration 与四项 build smoke、Linux Rust 全库测试及 Clippy 红线、Windows cargo check 与原生 workspace / knowledge IO 作业均通过；macOS CLIProxy lifecycle 按现有条件跳过，不能记为 macOS 验证通过 |
| 正式 CI（报告提交 `d4558a66e`） | [47086812633](https://github.com/micsnq2yoma-lgtm/AgenTeam/actions/runs/47086812633) completed / success，无重跑；三个启用作业成功，macOS 条件作业跳过。该提交只更新三份 Markdown，不能用它替代后续制品验收证据 |

全量失败逐项记录：`browser-runtime-packaging.test.mjs` 将 Windows URL 路径解析为 `E:\E:\...` 后 ENOENT；`build-assets.test.mjs` 的成功路径 30 秒超时（子进程 status 为 null）；`build-resource-staging.test.mjs` 的 macOS restore arm64 / x86_64 均 Bash EOF，连同父项计三项失败；`document-processing-resource-cache.test.mjs` 两项分别为 prepared bundle 验证 false、runtime projection 为 null。以 `core.autocrlf=true` 独立导出的 HEAD 基线对同一组目标复跑，六项确定性失败同样出现；build-assets 在基线与候选单跑分别约 10.88 / 10.77 秒通过。完整套件超时原因未确认，单跑通过不能把原整套结果改写为通过。原日志位于本工作树 `.cuse-relocation-validation/`，收尾后归档到主 Agent 工作区 `workspace/cuse-relocation-validation/`；不提交原始测试日志。

独立 [probe 源码](acceptance/cuse-relocation.probe.mjs)可在干净检出重放：`node specs/handoff/upstream_cdn_migration/acceptance/cuse-relocation.probe.mjs --repo <checkout> --output <scratch-directory>`。原验收报告记录冻结的 14 文件指纹；随后仅补交付状态、收录验收源码与报告，重定位实现和四份 JSON 未改变。

## 后续本地制品预检

`cuse_artifacts_prepare` 在独立 scratch 取得四个精确上游 URL 的 ZIP，禁止跳转和内容编码变换，限制实际字节并复算完整 SHA256。四个 ZIP 合计 21,116,113 字节；加上原字节候选清单与作为 latest 的候选锁，本地公开目录恰好六文件、21,117,633 字节。ZIP 未解包、执行或重新打包，没有上传新站点。

`cuse_artifacts_l4` 独立从固定 Git 对象读取原锁/原清单/候选，自行计算下载文件和发布副本摘要，核验只有四个 URL 变化，六文件布局与目标 URL 一致。[最终 L4 报告](acceptance/cuse-publication.md)通过；最初“无链接”的宽泛措辞已退回原实现者澄清，L4 回读后关闭 P2，无未关闭 P0/P1/P2。核验器接受等字节普通硬链接，不提供抗并发换件/TOCTOU 或服务器安全沙箱保障。

- 独立 15 场景及主 Agent 收录后的重放：11 项反向拒绝、3 项预期接受；文件符号链接创建因 EPERM，1 项未验证。目录/root junction 反向场景通过，原制品与 inventory 未变。
- 主 Agent 再次用收录的只读核验器检查本地六文件，退出 0；独立复算 SHA256 与原锁定描述符一致。
- [发布布局、重放命令与边界](cuse/v0.4.8/PUBLICATION.md)、[公开 inventory](cuse/v0.4.8/publication-inventory.json)、[只读核验器](acceptance/cuse-publication/verify-local.mjs)、[独立探针](acceptance/cuse-publication/probe.mjs)随本分支供远程审查。二进制、原始下载日志和生成的探针目录不提交。
- 本机交付根为主 Agent 工作区 `workspace/cuse-publication-preflight/`，独立证据在 `workspace/cuse-publication-preflight-l4/`，主审重放在 `workspace/cuse-publication-final-replay/`。发布目录是第一个目录下的 `publication-root/`，其余文件不能混入静态站点。

这补足实际上游 ZIP 与本地目录的证据，不补足新站点 DNS/HTTPS/公开下载或客户端构建安装。核验源码属于一次性验收工具，不引入产品发布框架、网络服务或状态 owner；正式重定位工具和四份锁定 JSON 不变。本阶段提交后 CI 结果直接记录在 [PR #10](https://github.com/micsnq2yoma-lgtm/AgenTeam/pull/10)，不沿用前次成功冒充新提交成功。

## 整线 §5 尚未完成的项目

| 组件或步骤 | 当前交付 | 仍需取得或验证 |
| --- | --- | --- |
| Cuse 0.4.8 | 候选清单、锁和四个原 ZIP 已在本地验真。目标为 `/components/cuse/bundles`。 | 授权部署后按顺序发布四个 ZIP、清单和 latest，实际公开 GET 六文件并复算摘要。随后才可修改 FEED 和生效锁、执行目标平台 prepare 与安装验证。 |
| Managed Codex runtime | 部署草案给出候选 `/components/codex/runtime-sets/`。客户端仍使用原来源。 | 确认发布根和签名材料后，准备平台制品及签名清单，发布并以新组件公钥验真；另行切换运行时 URL／主机约束，验证全新目录安装、修复和启动。 |
| CLIProxy | 部署草案给出候选 `/components/cliproxy/`。仓库内嵌清单、签名和已发布客户端仍使用原信任关系。 | 确认发布根、平台制品及递增的 policyRevision；用新组件密钥签生产清单，更新仓库内嵌清单和独立测试签名，核对公开制品后验证 prepare、安装、启动与回退规则。 |
| 组件签名与下载站点 | Cuse 依赖固定摘要，另外两类组件须校验签名。尚未配置生产组件密钥或下载站点。 | 密钥仅通过受控发布环境提供；组件签名须独立于 updater。另获授权配置 DNS/TLS、隔离静态站点并发布已审制品。完成服务端字节和签名验收后切换客户端单一组件公钥，验证新签名接受、旧签名拒绝。 |

- 上述正式 CI 覆盖通用测试与构建 smoke，不代表真实桌面安装、macOS 生命周期或新站点制品验收；Windows 本地完整 build-scripts 的失败记录仍保留，不能被 Linux CI 成功覆盖。
- 公网资源与真实构建下载、Managed Codex / CLIProxy 桌面流程、旧签名拒绝与新生产信任根：未验证；没有生成密钥、重签 fixture、部署或访问服务器。
- 新组件公钥 key id / A-B 根路径 / fixture 签名方案：本阶段不适用，生产信任根保持原样；Cuse 没有签名，依靠锁定完整性。

下一阶段仍需先在经授权的服务器发布并核对清单及四个原 ZIP，最后发布 latest 指针；公开字节验证通过后，才可单独切换静态 FEED 与 active lock，并完成对应构建/CI/桌面验收。不得把本报告作为迁移整线完成、发布或合并授权。
