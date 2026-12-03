# 交接：下载组件从上游 CDN 迁到自有服务器

> 2026-12-03 写。执行人：负责下载服务器配置的协作者。合并到 `main`、推 tag、发布须用户明确授权。

## 0. 目标与已定决策

AgenTeam 目前有几类组件仍从上游 MyAgents 的 `https://download.myagents.io` 下载，并用上游发布者的 minisign 公钥校验。用户已决定：

1. **全部改为自己托管**：当前下载服务器尚未建立，不能按“已配置好”跳过发布与验证。Cuse 目标 feed 已确认为 `https://download.agenteamhub.com/components/cuse/bundles`，路径结构**与上游不同**；其余组件的服务器路径与实际发布状态须在对应阶段核实。
2. **用我们自己的密钥重签**：客户端内置的组件信任根从上游公钥换成我们自己的新公钥。上游公钥从客户端移除，不保留双信任根。
3. **法律文档里的署名不改**（`LICENSE`、`NOTICE`、商业授权说明等里面出现的 MyAgents 一律保留）。
4. **Cuse 仍在你的范围**（2026-12-03 用户最终决定：放自建下载服务器，撤销此前“镜像到 GitHub Release”的判断）。目标 feed 为 `https://download.agenteamhub.com/components/cuse/bundles`，沿用你的离线重定位 PR（只改清单四个 URL，ZIP 字节不变）。该 PR 与 main 有文档冲突：请 rebase 到最新 main，冲突处以你的版本为准，并保持“先合 L3、后合 L1”的顺序。
5. **语音模型包和反馈二维码不迁移**：二维码路由已删除（`dev/remove-speech-qr` 分支）；本地语音引擎将整体移除、改由 Hub 转写，见 [`cloud_speech/PROPOSAL.md`](./cloud_speech/PROPOSAL.md)。下表和后文涉及语音的条目由那个任务一并删除，你**不要**迁移或重签它们；如果你先开工，跳过这些文件即可。

**不在本次范围**：
- 应用自动更新：它已经走 GitHub Releases（`tauri.conf.json` 的 `plugins.updater`），用的是另一把 updater 密钥，不动。
- `myagents://`、`myagents-resource://`、`http://myagents.localhost` 等内部 scheme 和协议名，不动。
- `~/.myagents` 的首次启动导入逻辑，不动。

## 1. 先读

- 根目录 `CLAUDE.md`，以及 `specs/handoff/README.md` 的"开发流程"一节。
- `specs/tech_docs/managed_cliproxy.md`：CLIProxy 的清单、签名、发布与回滚模型。
- `specs/tech_docs/cuse_bundle.md`：Cuse 构建期打包。
- `specs/tech_docs/build_resource_preparation.md`：构建期资源准备脚本的约束。
- `src-tauri/src/resource_signature_core.rs`：组件签名校验与信任根。

## 2. 签名模型与密钥（最关键，先弄清楚）

### 2.1 现状

- **校验端**：所有组件清单都用 `resource_signature_core.rs` 中 `include_str!("../upstream-resources.pub")` 的公钥校验，即 `src-tauri/upstream-resources.pub`。
  - 文件内容是 tauri signer 格式：base64 包裹的 minisign 公钥文本（`untrusted comment: ...` 加 `RW...`）。
  - `.sig` 也是 tauri signer 格式：base64 包裹的 minisign 签名。
- **签名端**：打包脚本统一从环境变量 `TAURI_SIGNING_PRIVATE_KEY`（可选 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`）读私钥，用 `npx tauri signer sign` 签名：
  - `scripts/package-managed-codex-runtime.mjs`（约 335 行）
  - `scripts/package-cliproxy-component.mjs`（`signManifest`，约 128 行）
  - `scripts/package-speech-model-set.mjs`（约 84 行）
- **两把密钥必须不同**。有两条测试守着这一点：
  - `resource_signature_core.rs` 的 `component_and_desktop_updates_use_separate_publishers` 断言组件公钥 ≠ `tauri.conf.json` 的 updater 公钥；
  - `scripts/agenteam-release.test.mjs` 断言安装包签名不能用组件公钥通过。

### 2.2 陷阱

环境变量名叫 `TAURI_SIGNING_PRIVATE_KEY`，和 `release.yml` 里给**应用更新**签名用的 secret 同名，但组件签名需要的是**组件私钥**，不是 updater 私钥。如果拿 CI 里的 updater 私钥签了组件清单，客户端会以 `signature mismatch` 拒绝。

### 2.3 要做的

1. 你在本地用 `npx tauri signer generate -w <路径>` 生成一把**新的组件签名密钥**（不要复用 updater 密钥）。
   - 私钥只留在你本地或发布环境的 secret 里，**绝不提交、不贴到任何对话或 issue**。
   - 公钥可以公开。
2. 用新公钥文件替换信任根。建议同时改个中性的名字：
   - 文件 `src-tauri/upstream-resources.pub` → `src-tauri/component-resources.pub`；
   - 常量 `MYAGENTS_MINISIGN_PUBKEY` → `COMPONENT_MINISIGN_PUBKEY`；
   - 同步改引用它的地方：`scripts/publish-cliproxy-component.mjs` 的 `verifyManifestSignature`、`publish_speech_model_set.sh` 的 `RESOURCE_KEY`、`scripts/agenteam-release.test.mjs`、`scripts/package-speech-model-set.test.mjs`。
3. 建议把三个打包脚本读取的环境变量改名为 `AGENTEAM_COMPONENT_SIGNING_PRIVATE_KEY` / `..._PASSWORD`，从根上避免 2.2 的混淆。
   - 脚本内部把它转交给 `tauri signer` 时，仍按现有写法写到临时文件或临时环境变量，用完删除。
   - 继续保证脚本不打印私钥。
4. `src-tauri/media-worker/model-pack-source-lock.json` 的 `signaturePolicy.trustRoot` 现在是 `"app-updater"`（名不副实），`package-speech-model-set.mjs` 第 55 行校验这个字面值。建议一起改成 `"component-resources"`，两边同步。

## 3. 需要迁移的组件清单

| # | 组件 | 运行期 / 构建期 | 客户端位置 | 签名 / 完整性 | 服务器上需要有 |
|---|---|---|---|---|---|
| A | Managed Codex 运行时 | 运行期下载 | `src-tauri/src/managed_codex.rs`：`RUNTIME_SETS_BASE_URL`、`DOWNLOAD_HOST`（26、28 行），清单 URL 拼法见 `manifest_url_for_platform`（约 212 行）；`src/shared/config-types.ts` 约 896 行的 `manifestBaseUrl` | 每平台 `manifest-v1.json` + `.sig`，制品自身另有 `.sig` | 用**新私钥重签**的每平台清单、签名和制品 |
| B | CLIProxy | 运行期下载；构建期预置 | `src-tauri/src/cliproxy/manifest.rs`：远端清单 URL（12 行），制品 URL 的主机校验（约 150 行）；`scripts/prepare-cliproxy.mjs` 第 23 行要求制品 URL 精确匹配 | `manifest-v1.json` + `.sig`；**制品 URL 写在签名清单里** | 用新私钥重签的清单（里面的制品 URL 要指向新服务器）、制品 |
| ~~C~~ | ~~语音模型包~~（不迁移，随本地引擎删除） | 运行期下载 | `src-tauri/src/speech_model_pack_manager.rs`：`MODEL_SETS_BASE_URL`、`MODEL_DOWNLOAD_HOST`（33–34 行）；`src-tauri/media-worker/src/model_pack_source.rs`：`valid_first_party_source_url`（约 703 行）硬编码 `models/speech/assets/sha256/{sha}/` 前缀 | 模型集 `manifest.json` + `.sig`；资产按 SHA256 内容寻址 | 重签的模型集清单；所有资产（文件名和 SHA256 不变） |
| D | Cuse Skill+CLI | 仅构建期 | `scripts/prepare-cuse-bundle.mjs`（`FEED`，第 10 行）；`scripts/cuse-release-lock.json` | 无签名，靠锁文件里的 size + SHA256 | 清单中 `mcp` / `skill` 各两平台共四个下载 URL 重定位到新 feed；按新清单字节更新清单 size/SHA256 锁。四个 ZIP 原样镜像，版本、source commit、ZIP 名称/大小/SHA256 全部不变 |
| ~~E~~ | ~~反馈二维码图片~~（已删除） | 运行期 | `src/server/routes/qr-code-asset.ts` 第 22 行；上传脚本 `upload_qr_code.sh` | 无 | 一张图片；或者下线这个功能（见 §6） |

### 3.1 需要随之修改的位置（非组件代码）

- **CSP**：`src-tauri/tauri.conf.json` 第 22 行 `connect-src` 和 `img-src` 中的 `https://download.myagents.io`；`build_windows.ps1` 约 248 行有一份 CSP 校验列表要同步。
  - 改完确认 Renderer 实际还需不需要直连这个主机；只有 Rust 下载的组件不需要进 CSP。
- **发布脚本**：
  - `publish_managed_codex_runtime.sh` / `.ps1`：`R2_BUCKET="myagents-releases"`、`DOWNLOAD_BASE_URL`。
  - `publish_speech_model_set.sh`、`scripts/publish-cliproxy-component.mjs`。
  - 这些脚本现在按 Cloudflare R2 + rclone 写。你的服务器若不是 R2，按实际的上传方式改。凭据只从环境变量或 `.env` 读，不进仓库。
- **来源锁 / 兼容包里写死的 URL**：
  - `src-tauri/media-worker/model-pack-source-lock.json`（7 处）
  - `src-tauri/media-worker/compatible-model-packs/local-standard-speech-v2.json`（7 处）
- **仓库内置的已签名清单**：`.github/cliproxy/manifest-v1.json` + `.sig`。
  - `manifest.rs` 约 365 行在测试中 `include_str!` 校验它；`package-cliproxy-component.mjs` 的 stage 也用它。
  - 换 URL 和信任根后，**必须用新私钥重新生成并签名**。
- **测试与 fixture**：
  - `src-tauri/src/cliproxy/fixtures/internal-manifest.json` + `.sig`（`manager.rs` 约 2503 行、`component.rs` 约 697 行使用）；
  - `scripts/*.test.mjs`、`config-types.test.ts`、`managed_codex.rs` / `speech_model_pack_manager.rs` / `manifest.rs` / `model_pack_source.rs` 的单元测试中的 URL 字面值。
- **文档**：
  - `specs/tech_docs/managed_cliproxy.md`、`recording_and_speech_recognition.md`、`cuse_bundle.md`、`specs/guides/build_troubleshooting.md`；
  - `specs/handoff/knowledge_base/delivery/K16.md` 是历史交付报告，不改。

用 `rg -n "download\.myagents\.io|upstream-resources" --glob '!node_modules' .` 复核。完成后，除历史交付报告和必要的"上游 ID / 旧地址"说明外，应当没有残留。

## 4. 推荐做法

### 4.1 收敛成一个入口

语音模块删除后，主机名在 Rust 里还散落在 `managed_codex.rs`、`cliproxy/manifest.rs` 两个文件，TS 里还有 `config-types.ts`。建议：

- **Rust**：新增一个小模块（例如 `src-tauri/src/first_party_downloads.rs`），只放：
  - 下载主机常量 `DOWNLOAD_HOST`；
  - 三类组件各自的根 URL 常量。

  各组件引用它，**保留各自现有的严格校验**（https、主机精确匹配、无用户信息和端口、路径前缀、拒绝 `%2F..` 之类的编码穿越）。
- **TS**：`config-types.ts` 的 `manifestBaseUrl` 只是展示 / 配置默认值，跟 Rust 常量保持一致。现有 `config-types.test.ts` 已经断言这个 URL，改成新值即可。
- **不要做成运行时可配置**（配置项或环境变量），那等于开放信任边界。主机和信任根都编译进二进制。

### 4.2 顺序：先服务器后客户端

发布前可先使用 `scripts/relocate-cuse-manifest.mjs` 离线准备 D；命令与输入/输出契约见 [Cuse 技术文档](../tech_docs/cuse_bundle.md#v048-清单离线重定位)。当前 [v0.4.8 候选](upstream_cdn_migration/cuse/v0.4.8/)使用已确认的 `https://download.agenteamhub.com/components/cuse/bundles`，仅供审阅，未发布；生效 `FEED` 和 `scripts/cuse-release-lock.json` 仍指向上游。工具不接管服务器发布、构建下载或 ZIP 处理。

1. 在服务器上用新私钥发布 A/B 的清单和签名，上传制品。D 发布重定位清单与四个原样 ZIP，在资源齐备后将候选锁作为新 feed 的 `latest.json` 指针发布；保持 `releases/v0.4.8/` 与 ZIP 文件名。
2. 用 `curl -fsSI` 逐个确认 URL 可达；用 `minisign -Vm <清单> -P <新公钥 RW...>` 在本地验签 A/B。D 需实际下载清单与四个 ZIP，核对清单的新 size/SHA256 及 ZIP 的原 size/SHA256；HEAD 成功不等于字节验证。
3. 公开资源验证通过后，改客户端代码、fixture、测试和文档（§3）；D 同步切换静态 `FEED` 与生效清单锁，保留现有精确 URL 校验。
4. 本地验证（§5），推 `dev/self-hosted-downloads` 分支跑完整 CI。
5. 给用户报告，等授权再合并。

已经发出去的旧版本客户端会继续从 `download.myagents.io` 拉，这是预期行为，不需要兼容处理。

### 4.3 签名 fixture 的处理

`cliproxy/fixtures/internal-manifest.json.sig` 和 `.github/cliproxy/manifest-v1.json.sig` 现在由上游私钥签发，换信任根后会全部验签失败。两种做法任选一种，在交付报告里写明：

- **(a) 推荐**：测试改用一把**仅测试用**的密钥。仓库只提交测试公钥和由它签的 fixture；测试通过已有的 `verify_with_key` 注入测试公钥，生产路径仍只认编译进去的组件公钥。
  - 测试私钥可以在测试里临时生成（参考 `scripts/agenteam-release.test.mjs` 用 `tauri signer generate --ci` 的写法），或者把 fixture 生成脚本提交进来。
  - 不要提交任何生产私钥。
- **(b)**：用新的生产私钥重签 fixture 后提交 `.sig`。改动小，但以后每次改 fixture 都要拿生产私钥。

`.github/cliproxy/manifest-v1.json` 是 stage 时打进安装包的**真实**清单，只能用 (b)，即生产私钥重签。

## 5. 验证

**Cuse 离线准备子阶段**：运行 `node --test scripts/relocate-cuse-manifest.test.mjs`，覆盖来源锁与 shape、四个 URL 之外字段不变、非法地址/描述符、失败无半成品及真实候选重放。候选 JSON 和来源 fixture 禁止 Git 换行转换，并从 Git index/export 复算确切字节的 size/SHA256。此阶段不运行公网下载、ZIP 解包、签名迁移或客户端切换；下列整线验证仍须在相应阶段执行，不能以离线测试通过代替。

本地（Node 必须是 ≥ 24.14，见 `package.json` 的 `devEngines`）：

1. `npm run typecheck` 和 `npm run lint`（含 depcruise 与 `verify:agent-docs`）。
2. `npm run test:unit`、`npm run test:dom`、`npm run test:build-scripts`，以及 `node --test` 跑改到的 `scripts/*.test.mjs`。
3. `cargo test`：
   - app crate 的 `cliproxy`、`managed_codex`、`resource_signature` 相关测试；
   - `cargo clippy` 无新增告警。
4. 构建期脚本实跑一次，确认能从新服务器下载并通过 SHA256 / 签名校验：
   - `node scripts/prepare-cliproxy.mjs <triple>`
   - `node scripts/prepare-cuse-bundle.mjs <triple> --locked`
5. **手动**（在真实桌面环境做；做不到的写"未验证"，不要写成通过）：
   - 全新数据目录下安装或修复 Managed Codex，确认从新主机下载、校验通过、能启动。
   - CLIProxy 首次启用和更新。
   - **反向探针**：把清单换成用上游旧私钥签的版本（或任意改一个字节），客户端必须拒绝；把制品 URL 改成别的主机，必须拒绝。

## 6. 需要你和用户确认的点

- **Cuse（D），已确认**：v0.4.8 仅重写清单四个下载 URL，并更新清单 size/SHA256；ZIP 字节、版本、source commit、ZIP 名称/大小/SHA256 不变。目标 feed 已确认为 `https://download.agenteamhub.com/components/cuse/bundles`。该批准只覆盖地址与离线准备，不授权 DNS、服务器部署或提前切换生效锁；未来升级版本仍需另行发布与更新锁。
- **路径布局**：如果新服务器的清单结构和上游不一样（不只是 URL 前缀不同，字段或文件名也变了），清单解析代码也要改。那就超出了"换主机"的范围，先停下来和用户讨论。

## 7. 交付

- 分支 `dev/self-hosted-downloads`，基于最新 `main`。
- Cuse 离线准备为独立子阶段 `dev/cuse-manifest-relocation`；旧 L1 分支/PR 不在此阶段恢复。整体合并顺序保持 **L3（客户端转写并删除本地引擎）先合、L1（下载迁移）后合**，避免共享签名根提前改变。离线候选交付不等于 L1 整线完成，也不自动申请合并。
- 显式列文件提交，Conventional Commits，subject 加上说明原因的 body。
- 交付报告放在 `specs/handoff/upstream_cdn_migration/delivery.md`，写清：
  - 新主机与三类根路径；
  - 新公钥指纹（minisign key id，**不是私钥**）；
  - fixture 采用了 §4.3 的哪种方案；
  - CI 链接和 §5 每一项的结果。
- 私钥、R2 / 服务器凭据、`.env` 一律不进仓库，提交前用 `git diff --cached` 检查一遍。

## 8. 协作者提示词

把下面整段复制给负责下载服务器的协作者：

```text
你负责把 AgenTeam 的可下载组件从上游 download.myagents.io 迁到我们自己的下载服务器，并把客户端的组件签名信任根换成我们自己的新密钥。用户已确认：全部自己托管、用自己的密钥重签、法律文档署名不改；语音模型包和反馈二维码不迁移（二维码已删除，本地语音引擎由另一位协作者整体删除）。Cuse 的目标 feed 已确认为 https://download.agenteamhub.com/components/cuse/bundles；地址确认和离线候选生成不代表服务器已发布，也不授权 DNS、部署或提前切换生效锁。

先读（AgenTeam 仓库 main 分支）：
1. 根目录 CLAUDE.md
2. specs/handoff/upstream_cdn_migration.md 全文（范围、签名陷阱 §2、组件清单 §3、推荐做法 §4、验证 §5、交付 §7）
3. specs/tech_docs/managed_cliproxy.md、specs/tech_docs/cuse_bundle.md、src-tauri/src/resource_signature_core.rs

要点：
- 范围是 Managed Codex 运行时、CLIProxy、Cuse 三项；语音模型包由另一个分支删除，其文件都跳过。
- 新组件密钥必须与应用更新（updater）密钥不同，有测试守着；打包脚本读的 TAURI_SIGNING_PRIVATE_KEY 名字容易与 CI 的 updater secret 混淆，按文档建议改名。
- 私钥只留在你本地或发布环境 secret 里，绝不提交、不贴到任何对话或 issue；公钥可以提交。
- 先在服务器发布重签后的清单和制品并本地验签，再改客户端；主机和信任根编译进二进制，不做成运行时可配置。
- Cuse v0.4.8 只重写已知清单的四个 mcp/skill × platform 下载 URL，按实际输出字节更新清单 size/SHA256；ZIP 字节、版本、source commit、ZIP 名称/大小/SHA256 不变。使用离线 relocate-cuse-manifest 工具输出新 staging，严格校验来源锁和 schema，不重新压缩、不接触 ZIP、不覆盖 active lock/FEED。客户端继续只消费 Skill。候选与来源 fixture 必须保留精确字节；服务器发布验证后才能单独切换静态 FEED 与生效锁。
- Cuse 离线准备子阶段使用 dev/cuse-manifest-relocation，不恢复旧 L1 分支、不混入 L3 或签名迁移；整体先合 L3（删除本地引擎）、后合 L1（下载迁移），每次合并仍需明确授权。
- 从最新 main 开分支 dev/self-hosted-downloads；显式列文件提交，禁止 git add -A / git add . / git add -f；Conventional Commits，subject 加上非空的 why body；不跳过或禁用测试；合并需要用户明确授权。
- 交付报告写到 specs/handoff/upstream_cdn_migration/delivery.md：新主机与根路径、新公钥 key id（不是私钥）、fixture 方案、CI 链接、§5 每项结果，未验证的写"未验证"。
```
