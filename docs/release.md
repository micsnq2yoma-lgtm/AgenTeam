# AgenTeam 桌面端内测发布、加速治理与 Promote 运维手册（ISS-023 / ISS-024）

正式版与内测版共用同一套升级公钥与 Tauri 清单格式，但凭据、存储桶与审批权限完全隔离。任何公开仓工作流都不得通过 `push.tags: ['v*']` 直发生产，也不得把候选安装包上传为 GitHub Actions Artifact。

## 零、`PR-0` 运维安全基线操作清单（合并 PR `#293` 前后由管理员按序手动执行）

> 以下操作均涉及 GitHub 分支保护、Environments、Cloudflare R2/Secrets 或生产 Hub 服务，严禁由 CI 或自动化脚本擅自改动；请按序逐项核对勾选。

### 0.1 GitHub 仓库分支保护与 Tag Ruleset
- [ ] 为 `main` 开启 Branch Protection / Ruleset：禁止直接推送与强制推送（`Block force pushes`）、要求通过 PR 合入，并绑定必需状态检查（Require status checks：`ci-verdict` / `Test` 核心门禁）。
- [ ] 为 `v*` 创建受保护 Tag Ruleset：仅允许发布工作流 / Owner 创建，禁止更新与删除，作为 `promote-release.yml` 末步创建正式 Tag 的外部护栏。

### 0.2 GitHub Environments 与 Cloudflare R2 最小权限 Token
- [ ] 在 Cloudflare R2 新建私有候选桶 `agenteam-releases-private`（关闭 Public Access 与 `r2.dev` 域名，配置 30 天生命周期回收规则）。
- [ ] 在 Cloudflare 生成 **4 枚最小权限隔离 Token**（严禁复用旧全局写密钥）：
  - [ ] 私有桶读写 Token（仅 `agenteam-releases-private` Object Read & Write）→ 配置到 `agenteam-beta-publish` 的 `BETA_R2_*`；
  - [ ] 私有桶只读 Token（仅 `agenteam-releases-private` Object Read）→ 配置到 `production-release` 的 `BETA_R2_*` 与生产 Hub `.env`；
  - [ ] 公开桶条件写 Token（仅 `agenteam-downloads` `releases/*` Object Read & Write）→ 配置到 `production-release` 的 `R2_*`；
  - [ ] 组件专用 Token（仅 `agenteam-downloads` `components/codex/*` Object Read & Write）→ 配置到 `agenteam-components-publish` 的 `R2_COMPONENTS_*`。
- [ ] 在 GitHub **Settings → Environments** 创建并锁定以下 3 个环境（均限定 Deployment branches = `main` only）：
  - [ ] `agenteam-beta-publish`（配置 `BETA_R2_*` 读写、`DESKTOP_RELEASE_ADMIN_TOKEN` 非 `pt_`、`HUB_API_BASE_URL`、`TAURI_SIGNING_PRIVATE_KEY*` 及可选 Apple 签名公证密钥）；
  - [ ] `production-release`（开启 `Required reviewers`、关闭管理员绕过，仅配 `BETA_R2_*` 只读 + `R2_*` 公开条件写 + `DESKTOP_RELEASE_ADMIN_TOKEN` + `HUB_API_BASE_URL`，**严禁**存入任何签名私钥或 Apple 证书）；
  - [ ] `agenteam-components-publish`（配置 `R2_COMPONENTS_*` 与组件签名密钥）。

### 0.3 审批清退 `~3.8 GiB` 历史 Tag 孤儿缓存（只读核查 → 审批后逐项清退）
- [ ] 先只读盘点当前仓库 Actions 缓存占用（尤其旧 `refs/tags/v*` 产生的孤儿 Rust/docproc 缓存）：
  ```bash
  gh actions-cache list -R micsnq2yoma-lgtm/AgenTeam --limit 100 --sort size-in-bytes --order desc
  ```
- [ ] 人工确认仅筛选 `ref` 为 `refs/tags/*` 或已淘汰旧键的孤儿条目（**勿删当前 `refs/heads/main` 有效热缓存**），经审批后按 ID 逐项清理：
  ```bash
  # 示例：仅替换 <cache-id> 为上述只读列表确认的孤儿缓存 ID
  gh actions-cache delete <cache-id> -R micsnq2yoma-lgtm/AgenTeam --confirm
  ```
- [ ] 清理后再次运行 `gh actions-cache list` 核实总占用回落至安全水位（远低于 10 GiB 淘汰红线）。

### 0.4 生产 Hub `.env` 补齐与 `AgenTeam-Hub main` 平滑部署
- [ ] 在生产 Hub 服务器 `.env`（或 systemd `EnvironmentFile`）补齐 `BETA_R2_ACCOUNT_ID`、`BETA_R2_BUCKET=agenteam-releases-private`、`BETA_R2_ACCESS_KEY_ID`、`BETA_R2_SECRET_ACCESS_KEY`、`DESKTOP_RELEASE_ADMIN_TOKEN`、`DESKTOP_BETA_ORG_SLUG=agenteam-dev`（详情见第二节第 3 项）。
- [ ] 平滑部署 `AgenTeam-Hub main` 并重启服务，验证管理控制面鉴权与内测 `latest` / `authorize-install` 接口健康。

### 0.5 `D-07A` A/B 验收达标标准与旧全局 `agenteam-signing` 轮换撤销
- [ ] 合并 PR `#293` 后，执行 **≥5 对交错运行**（A/B 对比，记录每次 `release.yml` 写入 `$GITHUB_STEP_SUMMARY` 的 `cache_key`、`cache_hit_status`（`Exact / Partial / Miss`）、`npm ci` / `docproc` / `rust_build` / `bundle` / `gate` 阶段秒数与 `cargo --timings` 摘要），以中位数确认：
  - [ ] 正常业务改动的 `release.yml` 热构建 `cache_hit_status` 稳定命中 `Exact` 或 `Partial`（无因 `1.100.1` 工具链漂移或 Tag 孤儿缓存导致的整库冷编译）；
  - [ ] 同 `source_sha` 未通过 `Test` 时 `prepare` 秒级 Fail-Closed 阻断，零白跑构建；
  - [ ] Windows 双基线（`Stable → Candidate` 与真实 `ActiveBeta → Candidate`）与 macOS `macos_gate` 均全绿。
- [ ] 全链路内测发布 → `agenteam-dev` 真机验收 → Owner 审批 Promote → Yank 演练全部通过后，按第二节第 4 项时序轮换并撤销 Cloudflare 中旧全局 `agenteam-signing` 的生产 R2 写密钥，记录撤销时间与操作人。

## 一、总体流程

```text
受保护 main 手动触发 release.yml（指定 source_sha）
  → Job 1 构建 / 签名 / 私有 R2 封存 / Hub 注册 STAGED
  → Job 2 一次性 Windows Runner 双基线升级烟测（Stable → Candidate、Active Beta → Candidate）
           + 安装后 --qa-sandbox 硬门禁 + evidence-pack 独立摘要复核
  → Job 3 门禁全绿且 activate_beta=true 时激活对应平台内测头（Hub ACTIVE）
  → agenteam-dev 组织真机安装/升级/回滚验收
  → 普通 Owners 在 production-release 环境审批 promote-release.yml
  → scripts/promote-release.mjs 私有包校验 → 公桶条件写 → 公网流式回读 → latest 清单条件更新 → Hub Promote
  → 可选：同一工作流末步在 source_sha 创建受保护 v<version> Tag 与仅含元数据的 GitHub Release
```

### 1. 构建内测候选（`.github/workflows/release.yml`）

- 仅支持受保护 `main` 上手动 `workflow_dispatch`；所有任务带 `github.repository == 'micsnq2yoma-lgtm/AgenTeam'` 与 `github.ref == 'refs/heads/main'` 双护栏，顶层权限仅 `contents: read`。
- 输入：
  - `source_sha`（必填）：已在 `main` 历史中的完整 40 位提交 SHA；`prepare`（拥有 `actions: read`）除校验其等于 checkout HEAD 且是 `origin/main` 祖先外，还会查询同仓 `.github/workflows/test.yml` 在该 `source_sha` 上的最新 Run 最新 `run_attempt`，强制要求 `status == "completed"` 且 `conclusion == "success"`（存在 `ci-verdict` Job 时亦须 `success`），否则立即 Fail-Closed 阻断。
  - `release_id`（可选）：留空时每个 target 自动生成 `rel_<32 位小写十六进制>`。Hub 的 `beta_releases.release_id` 是主键，同一 release_id 只能对应一个 target；当 `targets=all` 且显式传入 `release_id` 时，工作流自动派生 `<release_id>w`（Windows）与 `<release_id>m`（macOS），因此显式值需足够短以通过 `^rel_[a-z0-9]{16,48}$` 校验。
  - `targets`：`windows-x86_64` / `darwin-aarch64` / `all`，各 target 独立推进。
  - `activate_beta`：布尔，默认 `true`。只有门禁全绿才会调用 Hub activate；设为 `false` 时只封存并注册 `STAGED`。
  - `mode`：`candidate`（默认）或 `warm-cache-only`。`warm-cache-only` 仅按需预热 `refs/heads/main` 缓存（对齐 `--features tauri/custom-protocol --bins`），不绑定签名环境、零签名密钥参与。
- **构建与签名隔离及缓存治理（ISS-024）**：
  - 5 个发布/打包工作流全部第三方 Action 均固定官方 40 位 commit SHA；`Swatinem/rust-cache` 前置显式固定 Rust `1.92.0`，保持多行 `workspaces`，统一关闭 `cache-on-failure` / `cache-workspace-crates` / `cache-bin`，且仅允许 `refs/heads/main` 写入缓存；`macos-unsigned-dmg.yml` 彻底隔离为只读 `ephemeral` 键，严禁读写正式发布缓存。
  - Windows 与 macOS 编译步骤均在零签名密钥环境下执行；Tauri updater 私钥与 Apple 证书/公证密钥仅在编译后的独立签名步骤注入。
  - 各构建、门禁与预热 Job 末尾均以 `if: always()` 向 `$GITHUB_STEP_SUMMARY` 输出结构化 A/B 指标（`cache_key`、`cache_hit_status`、各阶段秒数与 `cargo --timings` 摘要）。
- **自动门禁 Job**（`windows_gate` 矩阵 `Stable` / `ActiveBeta` + `macos_gate`）：
  - `windows_gate` 从私有桶 `beta-heads/windows-x86_64.json` 指针解析真实上一活跃 Beta 基线（存在则下载并验签后执行 `ActiveBeta → Candidate` 真实升级烟测；仅首轮无指针或已 Yank 清空时才显式走 `N/A`），且 `qa/verify-windows-candidate-upgrade.ps1` 强制校验候选 `.sig`（已移除过渡期 `SkipLegacy` 旁路）。
  - `macos_gate` 在 `macos_arm64` 封存后独立从私有桶下载候选，复算 SHA-256 与 Minisign 签名，校验 `stapler validate`、`spctl`、`codesign --verify --deep --strict`、全量 Mach-O 审计（零 `get-task-allow`）并生成/复核证据包；`activate_beta_macos` 仅在 `macos_gate` 通过后执行。
- **Windows Job**（`windows_candidate`，`agenteam-beta-publish` 环境）：
  - 使用既有 `build_windows.ps1 -Candidate -SkipPortable` 构建并做 NSIS 安装/启动烟测。
  - 使用 Tauri updater 私钥为候选 `.exe` 签名。
  - 调用 `node scripts/publish-r2-release.mjs candidate --private-candidate ...` 将候选与 `.sig` 原样封存到私有桶 `agenteam-releases-private` 的 `candidates/<release_id>/<target>/<sha256>/<artifact_filename>` 前缀；只读 `BETA_R2_*` 凭据，不持有公开生产桶 `R2_*` 写权限。
  - 调用 Hub `POST /v1/desktop-updates/admin/candidates` 注册 `STAGED` 候选（Bearer `DESKTOP_RELEASE_ADMIN_TOKEN`，严禁 `pt_` 令牌）。
  - 全程不执行 `actions/upload-artifact`，候选安装包与 `.sig` 不进入公开仓 Artifact。
- **macOS Job**（`macos_arm64`，`agenteam-beta-publish` 环境）：若 Apple 签名/公证或 Tauri 签名密钥未配置，显式输出 `target_status=TARGET_DISABLED` 并打 `::warning title=TARGET_DISABLED::`，不构建 macOS、不阻断 Windows；配置齐全时执行签名公证构建并通过同一私有封存/Hub `STAGED` 注册流程。`macos-unsigned-dmg.yml` 仅允许在公开仓做临时编译/元数据校验，并在步骤摘要写明不保留候选安装包。
- **自动门禁 Job**（`windows_gate`，矩阵 `Stable` 与 `ActiveBeta`，`fail-fast: false`）：
  - 每个基线使用全新一次性 `windows-2022` Runner（升级脚本自带一次性运行守卫），从私有桶下载候选并流式核对 SHA-256/字节数。
  - 运行 `qa/verify-windows-candidate-upgrade.ps1`：`Stable → Candidate`；`ActiveBeta → Candidate` 在首个内测轮次无历史内测包时显式传 `-ActiveBetaInstallerPath 'N/A'`。
  - 在 `RUNNER_TEMP` 下的隔离绝对路径启动候选 `--qa-sandbox --qa-cdp-port --qa-no-focus --qa-mock-hub-url http://127.0.0.1:47821`，确认候选以自身 PID 获取 sandbox `app.lock` 并稳定存活 3 秒；绝不触碰真实 `~/.agenteam`。
  - 通过 `qa/harness/evidence-pack.mjs` 写入 `PASS` 证据包，再调用 `verifyEvidencePack` 独立重算校验，并再次流式哈希候选确认与封存摘要一致。摘要写入 `$GITHUB_STEP_SUMMARY`（已做去换行/反引号/HTML 清洗）。
- **内测头激活 Job**（`activate_beta_windows` / `activate_beta_macos`）：
  - Windows 仅在 `windows_gate.result == 'success'` 且 `inputs.activate_beta == true` 时调用 `POST /v1/desktop-updates/admin/candidates/{release_id}/activate`，核对 `HTTP 200`、`status == "ACTIVE"` 且 `active_release_id == release_id`。
  - macOS 仅在 `target_status == "AVAILABLE"`、Job 成功且 `inputs.activate_beta == true` 时激活。

### 2. `agenteam-dev` 真机验收

1. 从 Hub 确认目标 `release_id` 为 `ACTIVE` 内测头且 `generation` 已递增。
2. 在 `agenteam-dev` 组织的真实 Windows/macOS 设备上通过客户端内测通道完成下载、Minisign 验签、安装/升级与重启；确认用户数据、Skills、插件与许可证文件完整。
3. 若首轮无历史内测包，`Active Beta → Candidate` 的 `N/A` 基线结果应与 `Stable → Candidate` 结果一并记录。
4. 发现阻塞问题：先执行下方 Yank 流程，禁止直接 Promote。

### 3. Owner 审批并 Promote（`.github/workflows/promote-release.yml`）

- 仅受保护 `main` 手动触发，输入：`release_id`、`target`、`version`（严格 `X.Y.Z`）、`sha256`（64 位小写十六进制）、`artifact_filename`（Windows 必须为 `AgenTeam_<version>_x64-setup.exe`，macOS 必须为 `AgenTeam_<version>_aarch64.app.tar.gz`）、`source_sha`（40 位小写提交 SHA）、`create_github_release`（布尔，默认 `false`）。
- 工作流绑定 `environment: production-release`：仅允许受保护 `main`、开启 `Required reviewers`、关闭管理员绕过；该环境不持有 Tauri 签名私钥、Apple 证书或私有桶写凭据。
- 并发固定 `group: promote-release-${{ inputs.target }}` 且 `cancel-in-progress: false`，防止同目标并发覆盖清单。
- `scripts/promote-release.mjs` 执行零重编零重签：
  1. 从私有桶下载候选并重新计算 SHA-256、执行 Minisign 验签；读取当前公开 `latest*.json` 与 `ETag`，要求版本严格单调递增（同 `release_id`/同 SHA-256 幂等补齐除外，同号异包硬阻断）。
  2. 使用公开桶 `R2_*` 条件写 `releases/vX.Y.Z/<artifact>`、`.sig` 与版本清单（`If-None-Match: *`，禁止覆盖既有字节）。
  3. 从公网 URL 流式回读完整产物，核对字节数、实时 SHA-256、Minisign 签名、Content-Type/Cache-Control；再以 `If-Match: <prev_etag>`（首次为 `If-None-Match: *`）更新对应平台 `latest.json` / `latest-macos.json` 并回读校验。
  4. 使用独立 `DESKTOP_RELEASE_ADMIN_TOKEN` 调用 Hub `POST /v1/desktop-updates/admin/candidates/{release_id}/promote`，核对 `status == "PROMOTED"`。
- 仅当 `create_github_release == true` 且 Promote 全部成功时，独立 Job `create_github_release`（唯一拥有 `contents: write`）才在 `source_sha` 上创建受保护 `v<version>` Tag，并创建仅含 `latest*.json`、`.sig`、`SHA256SUMS` 的正式 GitHub Release；该 Job 核对 `source_sha` 位于 `main` 历史且拒绝覆盖已存在 Tag/Release，全程禁止 `--clobber`。安装包字节始终只从公开桶提供下载。

### 4. 撤回与暂停

- **Yank 内测候选（`.github/workflows/yank-beta.yml`）**：
  - 受保护 `main` 手动触发，输入 `release_id` 与可选 `reason`（≤512 字符）；权限仅 `contents: read`；使用 `agenteam-beta-publish` 环境中的 `DESKTOP_RELEASE_ADMIN_TOKEN` 与 `HUB_API_BASE_URL`。
  - 调用 Hub `POST /v1/desktop-updates/admin/candidates/{release_id}/revoke`，确认 `HTTP 200`、`status == "REVOKED"`；若撤回对象是当前内测头，确认 `active_release_id == null` 且 `generation` 递增；若为非头候选，确认 `active_release_id` 不是被撤回的 `release_id`。
  - 客户端在线复核安装时收到 `410 RELEASE_REVOKED` 并物理清理毒包、保持内测订阅。墓碑 `release_id` 与版本号永不复用；修复必须用更高版本重新走「私有构建 → 门禁 → 真机验收 → 激活内测 → Promote」。
  - 清理：`REVOKED` 候选不再签发预签名 URL，私有桶对象按 30 天生命周期回收或运维立即物理清理。
- **暂停/回滚稳定版指针**：使用既有手动工作流 `flip-r2-latest.yml`（仅 Owner 审批触发）将公开 `releases/latest*.json` 指针切回上一个已验证版本；该动作只改变稳定版指针，不会复活被 `REVOKED` 的候选，也不能替代 Yank。执行前先在 `production-release` 演练/授权，禁止在未审批环境直接运行。

## 二、外部配置清单（由用户/管理员手动配置，不触碰现有生产 Secrets）

### 1. Cloudflare R2

1. **新建私有候选桶 `agenteam-releases-private`**
   - 关闭 Public Access / 公共开发域名（不挂自定义公网域名，禁用 `r2.dev` 托管）。
   - 配置 30 天生命周期规则回收未被引用/已撤回候选对象（同时保留运维手动立即清理路径）。
   - 键空间只允许 `candidates/<release_id>/<target>/<sha256>/<artifact_filename>` 与同名 `.sig`。
2. **创建专用 R2 API Token（禁止复用公开桶现有写密钥）**
   - **私有桶读写 Token（构建/封存）**：仅限 `agenteam-releases-private` 的 Object Read & Write；配置到 GitHub `agenteam-beta-publish` 的 `BETA_R2_ACCESS_KEY_ID` / `BETA_R2_SECRET_ACCESS_KEY`。
   - **私有桶只读 Token（Promote 读取与 Hub 服务端）**：仅限 `agenteam-releases-private` 的 Object Read；分别配置到 GitHub `production-release` 的 `BETA_R2_*` 与生产 Hub 服务端 `.env` 的 `BETA_R2_*`（两者可各自独立生成，均不得具备公开桶权限）。
   - **公开桶条件写 Token（仅 Promote）**：仅限 `agenteam-downloads` 的 `releases/*` 前缀 Object Read & Write（用于条件 PUT、读取旧清单/ETag 与公网回读校验），配置到 GitHub `production-release` 的 `R2_ACCOUNT_ID` / `R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY`（`R2_BUCKET=agenteam-downloads`）。
   - **组件专用 Token**：仅限 `agenteam-downloads` 的 `components/codex/*` 前缀 Object Read & Write，配置到 GitHub `agenteam-components-publish` 的 `R2_COMPONENTS_ACCOUNT_ID` / `R2_COMPONENTS_BUCKET` / `R2_COMPONENTS_ACCESS_KEY_ID` / `R2_COMPONENTS_SECRET_ACCESS_KEY`（另按既有说明配置组件签名密钥）。
3. **公开桶 `agenteam-downloads`**
   - 保持 `https://download.agenteamhub.com` 公开读；仅 `production-release` 环境持有其写入 Token。`release.yml` 与 `agenteam-beta-publish` 环境不得配置 `R2_*` 公开生产写凭据。

### 2. GitHub Environments

进入仓库 **Settings → Environments** 创建/核对以下三个环境（均只允许 `main` 分支部署；真实值只在 GitHub UI 配置，不提交到仓库）：

| Environment | 保护规则 | Secrets / Variables |
|---|---|---|
| `agenteam-beta-publish` | Deployment branches: `main` only | `BETA_R2_ACCOUNT_ID`、`BETA_R2_BUCKET=agenteam-releases-private`、`BETA_R2_ACCESS_KEY_ID`、`BETA_R2_SECRET_ACCESS_KEY`（私有桶读写 Token）；`DESKTOP_RELEASE_ADMIN_TOKEN`（独立管理控制面令牌，严禁 `pt_` 前缀）；`HUB_API_BASE_URL=https://api.agenteamhub.com`；`TAURI_SIGNING_PRIVATE_KEY`（及可选 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`）。启用 macOS 时另配 `APPLE_SIGNING_IDENTITY`、`APPLE_CERTIFICATE_BASE64`、`APPLE_CERTIFICATE_PASSWORD`、`APPLE_API_ISSUER`、`APPLE_API_KEY`、`APPLE_API_KEY_BASE64`、`APPLE_TEAM_ID`（缺任一 Apple/Tauri 密钥时 macOS 显式 `TARGET_DISABLED`，Windows 照常推进） |
| `production-release` | Deployment branches: `main` only；开启 `Required reviewers`（至少 1 名 Owner/发布审批人）；关闭管理员绕过（禁用 Administrator bypass / Prevent self-review 按仓库策略启用）；不得保存编译或签名私钥 | `BETA_R2_ACCOUNT_ID`、`BETA_R2_BUCKET=agenteam-releases-private`、`BETA_R2_ACCESS_KEY_ID`、`BETA_R2_SECRET_ACCESS_KEY`（私有桶只读 Token）；`R2_ACCOUNT_ID`、`R2_ACCESS_KEY_ID`、`R2_SECRET_ACCESS_KEY`（公开桶 `releases/*` 条件写 Token，`R2_BUCKET=agenteam-downloads`）；`DESKTOP_RELEASE_ADMIN_TOKEN`；`HUB_API_BASE_URL=https://api.agenteamhub.com`。**严禁**放入 `TAURI_SIGNING_PRIVATE_KEY`、`TAURI_SIGNING_PRIVATE_KEY_PASSWORD`、Apple 证书/API 密钥或私有桶写 Token |
| `agenteam-components-publish` | Deployment branches: `main` only | `R2_COMPONENTS_ACCOUNT_ID`、`R2_COMPONENTS_BUCKET=agenteam-downloads`、`R2_COMPONENTS_ACCESS_KEY_ID`、`R2_COMPONENTS_SECRET_ACCESS_KEY`（仅 `components/codex/*`）；组件签名密钥按 `publish-managed-codex.yml` 既有清单配置 |

补充保护：
- 为 `main` 开启分支保护（Require PR、Require status checks、限制直接推送/强制推送）。
- 为 `v*` Tag 配置受保护 Tag ruleset（限制仅发布工作流/Owner 可创建，禁止更新与删除），作为 `promote-release.yml` 末步创建正式 Tag 的外部护栏。
- `yank-beta.yml` 默认复用 `agenteam-beta-publish` 的 `DESKTOP_RELEASE_ADMIN_TOKEN` 与 `HUB_API_BASE_URL`；若需把撤回权限拆分为独立审批，可额外创建 `beta-ops` Environment（仅存上述两项）并把工作流 `environment:` 改为 `beta-ops`（当前代码已兼容两者之一）。

### 3. 生产 Hub `.env`

在 Hub 服务器现有环境配置（如 systemd `EnvironmentFile` / `.env`，按现有部署路径）补充并重启服务：

```dotenv
BETA_R2_ACCOUNT_ID=<Cloudflare Account ID>
BETA_R2_BUCKET=agenteam-releases-private
BETA_R2_ACCESS_KEY_ID=<私有桶只读 Token Access Key ID>
BETA_R2_SECRET_ACCESS_KEY=<私有桶只读 Token Secret Access Key>
# 可选测试/兼容覆盖：BETA_R2_ENDPOINT=https://<account_id>.r2.cloudflarestorage.com
DESKTOP_RELEASE_ADMIN_TOKEN=<与 GitHub Environments 相同、独立于 pt_ 的高熵令牌>
DESKTOP_BETA_ORG_SLUG=agenteam-dev
```

注意：
- `DESKTOP_RELEASE_ADMIN_TOKEN` 必须与 Skills `PublisherToken`（`pt_` 前缀）完全分离；Hub 与工作流都会拒绝以 `pt_` 开头的令牌。
- Hub 私有桶凭据只注入服务端，绝不复用公开桶凭据；重启后核对管理控制面鉴权与内测 `latest`/`authorize-install` 正常。
- 不要在日志、工单或提交中输出真实 `.env` 值。

### 4. 旧全局 `agenteam-signing` 密钥轮换/撤销时序

1. 先完成上述三个 Environment、公开/私有桶 Token 与 Hub `.env` 配置。
2. 完整演练通过：`release.yml` 私有构建与封存 → `STAGED` 注册 → 双基线升级/`--qa-sandbox`/evidence-pack 门禁全绿 → `activate_beta` 激活内测头 → `agenteam-dev` 真机验收 → Owner 审批 `promote-release.yml`（可先 `create_github_release=false` 验证公桶与 Hub Promote，再按需创建 GitHub Release）→ `yank-beta.yml` 演练撤回（使用可丢弃测试候选或确认演练窗口）。
3. 组件凭据拆分验收通过后，在 Cloudflare 轮换并撤销旧全局 `agenteam-signing` 中曾用于生产桶写入的 `R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY`（以及历史全局 R2 写 Token），确保旧 Tag 工作流与历史运行无法再写生产。
4. 清理 `agenteam-signing` 中不再需要的公开桶写密钥；在迁移 `flip-r2-latest.yml` 至 `production-release` 或专用受控环境前，仅为该受控回滚操作保留最小化的既有审批凭据，并记录撤销时间与操作人。确认所有旧 `push.tags` 流水线已不可用、`release.yml` 不再持有任何 `R2_*` 生产写凭据。

## 三、本地校验命令

```bash
node --test scripts/agenteam-release.test.mjs scripts/publish-r2-release.test.mjs scripts/promote-release.test.mjs scripts/flip-r2-latest.test.mjs scripts/publish-r2-managed-codex.test.mjs
git diff --check
```

所有 workflow 必须能通过 `js-yaml` 解析；任何 `${{ inputs.* }}` 只允许经 `env:` 透传，进入 `run:` 前完成白名单校验，写入 `$GITHUB_STEP_SUMMARY` 的值必须清洗换行与 Markdown/HTML 元字符。
