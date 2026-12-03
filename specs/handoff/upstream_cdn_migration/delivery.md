# L1 阶段性交付：校正文档与核对迁移前置条件

**状态：仅文档修正，下载迁移整线未完成。** 未切换下载主机、签名信任根或构建脚本，未发布制品、未部署服务器、未合并 main、未更新安装实例。

## 范围与分支

- 分支：`dev/self-hosted-downloads`；工作树：`E:/ArmBuild/self-hosted-downloads`；基线：`ad5352002`。
- 用户已授权修正旧技术文档，并决定 **L3 合并后再合并 L1**；开发与验收可并行。L3 合并后，L1 须合入最新 main、解决交叉文件冲突、重跑 CI，再单独申请合并。
- 本次只修改 `specs/tech_docs/managed_cliproxy.md`、`specs/tech_docs/cuse_bundle.md` 和本报告。语音代码、updater、法律署名均未修改。
- 本报告记录中间交付，不能代替规格 §5 的迁移验收。

## 实际修正及依据

| 修正 | 核实的实现与历史 |
|---|---|
| CLIProxy 使用独立组件签名密钥，不能复用 updater 密钥 | `src-tauri/src/resource_signature_core.rs:8` 读取 `upstream-resources.pub`；同文件 `component_and_desktop_updates_use_separate_publishers` 明确断言两把公钥不同。历史提交 `73d9239a4` 分离发行身份与密钥。 |
| 签名环境变量的当前接口和目标分开说明 | `scripts/package-cliproxy-component.mjs:129–136` 当前读取 `TAURI_SIGNING_PRIVATE_KEY` / `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`，这些名称在组件发布时必须装载组件密钥；`AGENTEAM_COMPONENT_SIGNING_PRIVATE_KEY` / `AGENTEAM_COMPONENT_SIGNING_PRIVATE_KEY_PASSWORD` 仍是迁移目标，尚未实现。 |
| Cuse 已存在锁文件，但并非所有入口都使用它 | `scripts/prepare-cuse-bundle.mjs:112` 使用 `releaseLock ?? latest`，`:167` 在 `--locked` 时读取锁文件。`scripts/cuse-release-lock.json` 锁定 v0.4.8，manifest 长度 1191、SHA256 见下文。锁文件由 `73d9239a4` 引入。 |
| Cuse 调用边界 | `build_windows.ps1:375` 传 `--locked`；`build_macos.sh:487`、`build_dev.sh:163`、`build_dev_win.ps1:221` 未传，仍查询 latest。`package.json` 的 `prepare:cuse` 允许调用者追加 `--locked`。此次未改入口。 |
| Cuse 下载时限和重试 | `scripts/build-resource-download.mjs:2–3` 为 30 分钟、5 次尝试；`:42` 限定临时 HTTP 状态，`:59` 按尝试编号等待 1、2、3、4 秒。历史提交 `44610f524` 延长时限并保留完整性边界；技术文档现在与该 helper 和 `build_resource_preparation.md` 一致。 |

保留两种模式均每次获取版本 manifest、逐项校验、失败不替换旧 staging 的语义。锁定模式不查询 latest，也不意味着整个构建可离线。Cuse 目前没有组件 minisign 签名，仅有锁定 manifest 和 ZIP 的 size/SHA256 验证。

## 尚未满足的前置条件

| 必须交付的信息或制品 | 当前结果 |
|---|---|
| 新下载主机与 Managed Codex / CLIProxy / Cuse 三类根路径 | 未确定。资料会话确认目前没有自有下载服务器；现有 Hub 生产机不是已配置的下载服务。本次未连接或修改服务器。 |
| 新组件公钥的 minisign key id | 无；未生成或读取新生产密钥。不得复用 updater 或其他产品签名私钥。 |
| 服务器上的重签清单、制品及可达性 / 验签证据 | 未验证；规格 §4.2 的“先服务器后客户端”前置未满足。 |
| fixture 方案 | 尚未实施。后续拟按 §4.3(a) 使用仅测试公钥与签名 fixture；`.github/cliproxy/manifest-v1.json` 是真实随包清单，仍必须由新生产组件密钥签发。 |
| L3 删除共享签名根的语音消费者 | 尚未在本分支发生；合并次序已由用户确认，但不代表 L3 已完成。 |

规格 §0 / §8 中“服务器已经配置好、协作者知道路径”的前提与资料会话回报不符。服务器方案、域名、路径及实际部署仍等待明确决定和授权；不能用占位域名或未经发布的公钥切换客户端。

### Cuse 清单字节与新根路径的冲突

规格 §3 D 要求原样镜像 v0.4.8 的 manifest 与 ZIP、字节不变；但当前版本 manifest 内的 ZIP URL 是旧主机绝对地址，而 prepare 校验要求它们与 `FEED` 精确匹配。新主机不能同时满足“原样 manifest”与该校验。

直接读取[锁定的上游版本清单](https://download.myagents.io/cuse/bundles/releases/v0.4.8/manifest.json)，按原始响应字节核对：

```text
size: 1191
sha256: 4ad1a28c33f31b5d7522b42f3593e582868733d3de49bd9f2a07d16fb17fd955
lockMatched: true
packages.skill.macos-universal.url:
  https://download.myagents.io/cuse/bundles/releases/v0.4.8/cuse-skill-v0.4.8-macos-universal.zip
packages.skill.windows-x64.url:
  https://download.myagents.io/cuse/bundles/releases/v0.4.8/cuse-skill-v0.4.8-windows-x64.zip
```

无网络探针从当前 `prepare-cuse-bundle.mjs:26–29` 提取并执行原 `checkDescriptor` 函数及其常量；先确认同一锁定 manifest 的旧 URL 被接受，再只将期望 URL 的主机换成测试专用 `migration-probe.invalid`，其余字段和清单字节保持不变。两个平台均被拒绝。生产调用 `:115–123` 正是按 `FEED` 拼接 manifest / ZIP 期望 URL 后调用此函数。

```text
macos-universal: locked manifest verified; old URL accepted; synthetic new host rejected
windows-x64: locked manifest verified; old URL accepted; synthetic new host rejected
```

本地证据和探针保存在 ignored 的 `src-tauri/resources/cuse-cache/migration-probe/{manifest.json,check.mjs}`；可在本工作树运行 `node src-tauri/resources/cuse-cache/migration-probe/check.mjs` 重现。它没有安装依赖、下载 ZIP 或修改生产实现，不计作新主机下载成功。若新 checkout 无这些临时证据，可重新获取上述公开清单，先核对锁，再对两条 descriptor 执行同样的比较。

**此处未自行取舍：** 是否允许仅重写 manifest 中的分发 URL 并更新锁定 size/SHA256、保持 ZIP 字节不变，需要用户决定；未重写清单，也未放宽 URL 校验或引入重映射。

## 后续执行顺序与验证准备

1. 决定下载服务器方案、准确主机 / 根路径及 Cuse manifest 处理规则。若清单结构也变化，继续按规格 §6 停下说明。
2. 在获部署授权后，沿现有发布 owner 生成独立组件签名密钥，通过本机环境或发布 secret 引用；按平台准备 A/B 重签清单与制品、Cuse 镜像。私钥和服务器凭据不得进入日志或仓库。
3. 对所有最终 URL 执行可达性检查，下载原始清单及签名，在本地验签并核对制品摘要，保存非秘密证据。此步骤完成后才切换客户端主机、根路径及信任根。
4. 修改对应 Rust / TS 常量、发布脚本、source lock、真实随包快照和测试 fixture；Cuse 构建入口统一消费明确锁定的镜像版本。保留严格主机、路径和完整性校验，复用既有下载 helper，不新增运行时下载配置或状态 owner。
5. 执行下表全部 §5 验收，准备旧签名、篡改字节、其他主机 URL 的反向探针；安排独立 L4 复核。L3 合入后再同步 main 和 CI，申请 L1 合并。

## 验证结果

### 本次文档与取证

- Node：`v24.16.0`，满足 ≥ 24.14。
- 原始上游 Cuse manifest：长度和 SHA256 与锁一致，两个平台绝对 URL 已读回。
- 无网络 descriptor 探针：两平台均证明旧清单字节无法通过新主机的严格 URL 校验；这是阻塞证据，不是迁移验收通过。
- `npm run verify:agent-docs`：通过（4/4 doc-links 测试；41 个路由文档存在；60 份文档的本地链接已检查）。
- 三份改动文档另用现有 `checkLocalDocLinks` 检查：通过，覆盖默认 verifier 不扫描的本报告。
- `git diff --check`：通过，无空白错误。
- 首次文档检查因新工作树未安装依赖而报 `ERR_MODULE_NOT_FOUND: unified`。核对本树与现有 `main-merge` 的 `package-lock.json` SHA256 均为 `13cfeef24b295e11729e7b306bf68b5ebcdd49e9b6b7c02a058a725c93b9a067` 后，在本树建立 `node_modules` junction，只读复用现成依赖并重跑成功；未运行安装、补丁或写入共享依赖的命令。
- 正式 CI：文档提交 `211278b6cd1f5f3be23c3c95eb9ea6518b9e1ec4` 已推送并启动 [Test 47052762273](https://github.com/micsnq2yoma-lgtm/AgenTeam/actions/runs/47052762273)。此处记录启动证据，不宣称正式 CI 通过；后续报告提交的运行见[本分支 Test 列表](https://github.com/micsnq2yoma-lgtm/AgenTeam/actions/workflows/test.yml?query=branch%3Adev%2Fself-hosted-downloads)。整线迁移验收仍未完成。
- 独立 L4 已复核固定提交 `211278b6cd1f5f3be23c3c95eb9ea6518b9e1ec4`，结论为文档阶段通过、无须退回。复跑文档与三文件链接检查、原离线探针，并对两平台执行不同主机/根路径/零 size/无效摘要共 8 个反向用例，全部符合当前严格拒绝语义；不代表新服务器或新信任根验收通过。
- L4 使用 Node 24.16.0 与显式 npm 11.19.0 验证；L1 原 `npm.cmd` 经 prefix 选择全局 npm，事后回读为 12.2.3。直接调用系统目录 npm CLI 11.13.0 会被 devEngines 拒绝，两次成功检查均未绕过版本要求。

检查尾部输出：

```text
tests 4
pass 4
fail 0
Agent docs verified: CLAUDE.md 133 lines / 13534 bytes; 41 routed docs exist; local file links checked in 60 documents.
Changed document links verified: 3 files
```

### 规格 §5 逐项状态

| 验收项 | 结果 |
|---|---|
| 1. `npm run typecheck` | 未验证；本次仅文档，未执行整线检查。 |
| 1. `npm run lint`（含 depcruise 与 agent-docs） | 未验证完整 lint；文档检查单独执行，见上。 |
| 2. `npm run test:unit` | 未验证。 |
| 2. `npm run test:dom` | 未验证。 |
| 2. `npm run test:build-scripts` | 未验证。 |
| 2. 改动脚本的定向 `node --test` | 未验证；本次未改脚本，未新增镜像实现的测试。 |
| 3. Rust `cliproxy` / `managed_codex` / `resource_signature` 测试 | 未验证。 |
| 3. `cargo clippy` | 未验证。 |
| 4. `prepare-cliproxy.mjs <triple>` 从新服务器下载 / 校验 | 未验证；新服务器不存在。 |
| 4. `prepare-cuse-bundle.mjs <triple> --locked` 从新服务器下载 / 校验 | 未验证；新服务器及清单处理未定。 |
| 5. 全新数据目录安装 / 修复并启动 Managed Codex | 未验证。 |
| 5. CLIProxy 首次启用与更新 | 未验证。 |
| 5. 旧私钥签名或篡改清单必须拒绝 | 未验证新信任根；尚未切换。 |
| 5. 其他主机制品 URL 必须拒绝 | 未验证迁移后的实际客户端；上述 Cuse 函数探针只证明当前冲突。 |

提交前仅显式暂存三份文档并审查完整 `git diff --cached`；不会暂存临时证据、密钥、凭据或构建缓存。
