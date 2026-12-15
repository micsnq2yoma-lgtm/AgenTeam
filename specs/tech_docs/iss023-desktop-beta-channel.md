# ISS-023 桌面端开发者内测通道与 Promote 共享契约

本文是 ISS-023 组合一（发版前开发者专属内测通道与灰度转全量发布机制）的**唯一跨端共享契约**。`AgenTeam-Hub`（PR-1）、桌面 Rust 更新器（PR-2）、发布脚本与工作流（PR-3 / PR-5）、渲染层设置页与更新 UI（PR-4）必须逐字段、逐字节对齐本文；若实现与本文冲突，以本文为准并同步修订实现。

关联文档：

- `specs/tech_docs/auto_update.md`（既有自动更新 owner 与事件背景）
- `specs/tech_docs/hub_account.md`（Hub 账号、会话 Bearer 与设备身份）
- `specs/DESIGN.md`（极简文案、语义 Token、图标与动效红线）

## 0. 术语与公共约束

| 术语 | 定义 |
|------|------|
| `target` | Tauri updater 目标三元组，白名单仅 `windows-x86_64`、`darwin-aarch64`。 |
| `release_id` | 候选版本不可变标识，固定匹配 `^rel_[a-z0-9]{16,48}$`，一经创建永不改写。 |
| `generation` | 内测通道头代次，存于 Hub `beta_channel_heads.generation`，初始 `1`；每次激活或撤回清头严格 `+1`。 |
| `scope` | 本地缓存隔离域：稳定版 `stable`；内测版 `beta-<org_slug>-<user_id>`。 |
| `channel` | 有效更新通道：`stable` 或 `beta`。 |
| 开发者资格 | 当前 Hub 会话 Bearer 对应的活跃用户，同时是 `agenteam-dev` 组织的活跃成员，并且请求由归属于该用户的未吊销注册设备私钥签名。 |

公共约束：

1. 所有 JSON 字段为 `snake_case`，布尔/整数不得以字符串替代。
2. 错误响应统一为顶层扁平对象 `{ "error": "<UPPER_SNAKE_CODE>", "message": "<可读说明>" }`，字段名固定为 `error`（不使用 `code`）；仅 `410` 额外携带 `release_id`。
3. 所有时间戳为 UTC RFC 3339 字符串（如 `2026-12-15T05:00:00Z`）；`X-AgenTeam-Timestamp` 为十进制 Unix 秒。
4. 任何日志、错误响应与诊断输出严禁包含完整预签名 URL 查询串、`Authorization` / `Bearer`、`AT-UPD-POP-1` 签名值、`DESKTOP_RELEASE_ADMIN_TOKEN`、`BETA_R2_*` 密钥或 Skills `pt_` 令牌。
5. 零秘密复用：公开桶生产写凭据、私有桶 Hub 服务凭据、管理员控制面令牌分别独立配置，互不复用；旧稳定版客户端（`0.8.14` 及之前）对公开 `latest.json` / `latest-macos.json` 的拉取路径保持 100% 不变。

---

## 1. 决策组合与版本策略

### 1.1 拍板组合（组合一）

| 编号 | 决策 |
|------|------|
| `D-01(A)` | 私有 R2 桶保存内测候选包；Hub 校验资格后签发 **300 秒 S3v4 预签名 GET URL**，客户端由 Rust `update.headers.clear()` 清除同源 Hub 鉴权头后直接下载私有桶对象（Hub 零大包带宽，零跨站 Header 泄露，零 S3 双重鉴权）。 |
| `D-02(A)` | 仅 `agenteam-dev` 组织**活跃成员**可进入内测通道；每次资格查询、内测检查、安装前复核都实时查库，不信任本地缓存资格。 |
| `D-03(A)` | `v0.8.15` 作为桥接首版：内置通道偏好、资格查询、缓存 v2 与极简 UI 开关；旧版稳定用户零感知、零 Hub 依赖。 |
| `D-04(A)` | Hub 使用轻量双表 `beta_releases` + `beta_channel_heads`（加防重放 nonce 表）；Promote 通过 GitHub 受保护生产 Environment 人工审批。 |
| `D-05(A)` | 内测构建只允许受保护 `main` 手动 `workflow_dispatch` 指定 `source_sha`，产物仅入私有桶；Promote 审批并公开复核通过后，才在 `source_sha` 上创建 `vX.Y.Z` Tag 与正式 GitHub Release。 |
| `D-06(A)` | `windows-x86_64` 与 `darwin-aarch64` 按 `target` 独立验收、独立翻内测头、独立 Revoke、独立 Promote；缺证书目标显式 `TARGET_DISABLED / BLOCKED`，不得阻塞另一目标，也不得把 CI 绿当作 macOS 就绪。 |
| `D-07(B)` | Promote 放行门槛：自动化门禁全绿（私有封存验真、双基线升级烟测、`--qa-sandbox` 验收）+ 开发者真机确认后，由仓库 Owner 在受保护 GitHub Environment 点击 Approve 即刻转正（无固定等待期）。 |

### 1.2 严格三段语义化版本

全链路版本字符串（`package.json`、`src-tauri/tauri.conf.json`、`sync-version.js`、`agenteam-release.mjs`、Rust `parse_strict_version`、Hub 候选登记与清单、缓存 v2 `meta.json` / `active.json`、Hub 响应）必须满足：

```regex
^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$
```

- 禁止预发布/构建后缀：`0.8.15-beta.1`、`0.8.15-rc1`、`0.8.15+build` 一律非法。
- 禁止前导零：`0.08.15`、`01.2.3` 非法；`0.8.15` 合法。
- 禁止缺段、超段、空白、非数字字符；比较时按三段 `u64` 元组逐段数值比较。
- 仅 Git Tag 与公开桶路径使用 `v` 前缀（`vX.Y.Z`、`releases/vX.Y.Z/`）；Tag 解析可剥离单个前导 `v` 后再执行上述严格校验。接口字段、文件名与缓存元数据**不携带** `v` 前缀。
- 内测与转正同号同字节：`0.8.15` 内测验证通过后可同号 Promote 为 `0.8.15` 正式版；内测版本作废后状态永久锁定 `REVOKED`，修复必须递增到 `0.8.16`。
- **墓碑永不复用**：`(target, version)` 在 Hub `beta_releases` 唯一；一旦 `REVOKED`，禁止重新创建、重新激活或同号换包。跳号内测允许（如 `0.8.15` 撤回后直接发 `0.8.16`）。
- **严禁降级**：客户端 `allowDowngrades: false`；只有严格大于当前运行版本且未撤回的候选才允许下载与安装。切换通道不得触发向低版本回退。

---

## 2. `AT-UPD-POP-1` 设备私钥防重放规范与确定性测试向量

### 2.1 请求头

用户端三个端点（`/v1/desktop-updates/eligibility`、`/v1/desktop-updates/beta/latest/{target}`、`/v1/desktop-updates/beta/authorize-install`）必须携带全部以下请求头：

| 请求头 | 约束 |
|--------|------|
| `Authorization` | `Bearer <hub_session_token>`，服务端解析为活跃 Hub 会话用户。 |
| `X-AgenTeam-Device-Id` | 归属当前用户且未吊销的注册设备 ID（与既有 Hub 设备身份一致）。 |
| `X-AgenTeam-Pop-Version` | 固定字面量 `AT-UPD-POP-1`。 |
| `X-AgenTeam-Pop-Purpose` | 枚举 `eligibility` \| `beta-check` \| `authorize-install`，必须与当前端点严格匹配（见 §3.1）。 |
| `X-AgenTeam-Timestamp` | 十进制 Unix 秒（无 `+`、无小数、无空白）。 |
| `X-AgenTeam-Nonce` | 匹配 `^[0-9a-f]{16,64}$`（小写十六进制随机串；客户端推荐 16 随机字节 → 32 hex）。每次请求必须全新生成，禁止复用。 |
| `X-AgenTeam-Signature` | Ed25519 签名，**无填充 Base64url**（字母表 `A-Z a-z 0-9 - _`），解码后恰好 64 字节；拒绝含 `=` 填充或标准 Base64 `+`/`/` 的输入。 |

设备私钥复用既有 Hub 设备身份：钥匙串服务 `AgenTeam.Hub.DeviceKey.v1` 中的 Ed25519 密钥对，不新增第二套设备密钥。

### 2.2 规范串

将以下 8 行用单个 `\n`（`0x0A`）连接，**末尾无额外换行**，按 UTF-8 字节签名：

```text
AT-UPD-POP-1
{METHOD}
{PATH_AND_QUERY}
{TIMESTAMP}
{NONCE}
{BODY_SHA256_HEX}
{DEVICE_ID}
{PURPOSE}
```

逐字段定义：

- `{METHOD}`：大写 HTTP 方法（`GET` / `POST`）。
- `{PATH_AND_QUERY}`：请求行中原始路径与查询串，保持发送时的百分号编码与参数顺序，不做排序、不做解码/重编码；无查询串时不得追加 `?`。
- `{TIMESTAMP}`：与 `X-AgenTeam-Timestamp` 完全一致的十进制字符串；服务端整数解析后校验 `|server_now_sec - timestamp| <= 300`（两端都在窗口内才有效）。
- `{NONCE}`：与 `X-AgenTeam-Nonce` 完全一致的字符串。
- `{BODY_SHA256_HEX}`：对请求体**原始字节**计算的 SHA-256，64 位小写 hex；必须在 JSON 反序列化之前对原始 body 求哈希（不可重序列化 JSON）。空 body（含所有 GET）固定为 `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855`。
- `{DEVICE_ID}`：与 `X-AgenTeam-Device-Id` 完全一致。
- `{PURPOSE}`：与 `X-AgenTeam-Pop-Purpose` 完全一致。

### 2.3 服务端验证顺序与防重放

Hub 对每个用户端请求按以下顺序校验，任一失败均返回 `401` 且 `error` 为对应码：

1. 解析 Bearer 会话 → 失败 `401 { "error": "UNAUTHORIZED", "message": "..." }`。
2. 所有 PoP 头齐备且格式合法（版本、Purpose 与端点匹配、时间戳十进制整数、Nonce 正则、Signature 无填充 Base64url 且 64 字节）→ 失败 `401 { "error": "POP_INVALID", ... }`。
3. 时间窗 `|now - timestamp| <= 300` 秒 → 失败 `POP_INVALID`。
4. 查询并确认 `device_id` 属于当前 Bearer 用户且未被吊销 → 失败 `POP_INVALID`。
5. 用该设备登记的公钥对规范串 UTF-8 字节执行 Ed25519 验签 → 失败 `POP_INVALID`。
6. **Postgres 原子防重放**：在验签通过后执行 `INSERT INTO desktop_update_pop_nonces (device_id, nonce, expires_at) VALUES ($1, $2, $3) ON CONFLICT (device_id, nonce) DO NOTHING RETURNING device_id`，其中 `expires_at = now() + interval '10 minutes'`（`600s >= 2 * 300s` 窗口）。返回 0 行表示 `(device_id, nonce)` 已存在（重放或并发复用）→ 失败 `401 POP_INVALID`。过期记录由后台任务或插入路径清理。
7. 资格校验与业务路由（见 §3.1）。资格失败不回滚 nonce：该 nonce 已消耗，客户端重试必须换新 nonce。

任何 PoP 失败统一返回 `POP_INVALID`，不在响应中区分签名错误、过期、设备归属或重放。

### 2.4 确定性测试向量（Rust ↔ Hub 双端对拍）

固定 Ed25519 密钥（RFC 8032 测试向量 1 的 seed，仅用于测试，严禁用于任何真实环境）：

- Seed（32 字节 hex）：`9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60`
- 公钥 raw（32 字节 hex）：`d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a`
- 公钥无填充 Base64url：`11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo`

#### 向量 V1：内测更新检查（`GET`，空 body）

输入：

| 字段 | 值 |
|------|----|
| `METHOD` | `GET` |
| `PATH_AND_QUERY` | `/v1/desktop-updates/beta/latest/windows-x86_64?current_version=0.8.14` |
| `TIMESTAMP` | `1797310800`（`2026-12-15T05:00:00Z`） |
| `NONCE` | `0123456789abcdef0123456789abcdef` |
| 请求体 | 空字节串（0 字节） |
| `BODY_SHA256_HEX` | `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855` |
| `DEVICE_ID` | `11111111-2222-4333-8444-555555555555` |
| `PURPOSE` | `beta-check` |

规范串原文（共 8 行、243 字节 UTF-8，最后一行 `beta-check` 后**没有**换行）：

```text
AT-UPD-POP-1
GET
/v1/desktop-updates/beta/latest/windows-x86_64?current_version=0.8.14
1797310800
0123456789abcdef0123456789abcdef
e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855
11111111-2222-4333-8444-555555555555
beta-check
```

期望签名（Ed25519 over 上述规范串 UTF-8 字节）：

- Base64url（无填充）：`nEJtKBOVMglp2zG7Rs6mL4EK_DuXyB1UPhRF__ky5wcrZjNTIR9iJZsahT1u-LpfCKpVsdrBoyG0gCyiwW9FCQ`
- Hex：`9c426d281395320969db31bb46cea62f810afc3b97c81d543e1445fff932e7072b663353211f62259b1a853d6ef8ba5f08aa55b1dac1a321b4802ca2c16f4509`

对应请求头（`Authorization` 为占位，不参与签名）：

```http
GET /v1/desktop-updates/beta/latest/windows-x86_64?current_version=0.8.14 HTTP/1.1
Authorization: Bearer <session_token>
X-AgenTeam-Device-Id: 11111111-2222-4333-8444-555555555555
X-AgenTeam-Pop-Version: AT-UPD-POP-1
X-AgenTeam-Pop-Purpose: beta-check
X-AgenTeam-Timestamp: 1797310800
X-AgenTeam-Nonce: 0123456789abcdef0123456789abcdef
X-AgenTeam-Signature: nEJtKBOVMglp2zG7Rs6mL4EK_DuXyB1UPhRF__ky5wcrZjNTIR9iJZsahT1u-LpfCKpVsdrBoyG0gCyiwW9FCQ
```

#### 向量 V2：安装前授权（`POST`，非空 JSON body）

输入：

| 字段 | 值 |
|------|----|
| `METHOD` | `POST` |
| `PATH_AND_QUERY` | `/v1/desktop-updates/beta/authorize-install` |
| `TIMESTAMP` | `1797310805`（`2026-12-15T05:00:05Z`） |
| `NONCE` | `fedcba9876543210fedcba9876543210` |
| `BODY_SHA256_HEX` | `ff01053e2353fcf491adf9e6f3a51fca2d5977c7893530d74dc636f7c6815080` |
| `DEVICE_ID` | `11111111-2222-4333-8444-555555555555` |
| `PURPOSE` | `authorize-install` |

请求体原文（单行，无尾随空白或换行；UTF-8 共 168 字节）：

```json
{"release_id":"rel_01j9z3k4m5n6p7q8r9s0t1u2v3","target":"windows-x86_64","version":"0.8.16","sha256":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"}
```

规范串原文（共 8 行、224 字节 UTF-8，最后一行 `authorize-install` 后**没有**换行）：

```text
AT-UPD-POP-1
POST
/v1/desktop-updates/beta/authorize-install
1797310805
fedcba9876543210fedcba9876543210
ff01053e2353fcf491adf9e6f3a51fca2d5977c7893530d74dc636f7c6815080
11111111-2222-4333-8444-555555555555
authorize-install
```

期望签名：

- Base64url（无填充）：`GT2Jf372kTm7jJ8F-_ftE0ABotcU3F1MrIJjHrlZqWvFVL6KbDweM1FAJ8EIAvPsy7AziTyUYgPSrQNSv5EABQ`
- Hex：`193d897f7ef69139bb8c9f05fbf7ed134001a2d714dc5d4cac82631eb959a96bc554be8a6c3c1e33514027c10802f3eccbb033893c946203d2ad0352bf910005`

#### 对拍验证步骤

1. **客户端（Rust）**：用测试 seed 构造 Ed25519 私钥，按 V1/V2 输入拼出规范串，断言字节长度分别为 `243` / `224` 且 Base64url 签名与上表逐字符相等；生成请求时先求原始 body SHA-256，再拼串。
2. **服务端（Hub）**：用测试 seed 对应公钥构造验签器，对 V1/V2 规范串与签名断言验签通过；将 `PATH_AND_QUERY` 改为 `...current_version=0.8.15`、`TIMESTAMP` 改为 `1797310800 - 301`、`NONCE` 改为非法字符、签名去掉末字符或改为带 `=` 填充，均应失败（`401 POP_INVALID`）。
3. **防重放**：同一 `(device_id, nonce)` 第二次提交（即使签名有效）必须失败 `401 POP_INVALID`。
4. 测试公钥仅允许出现在 `#[cfg(test)]` / 测试夹具中；生产代码必须从设备注册记录读取公钥。

---

## 3. HTTP 端点与状态码矩阵

### 3.1 用户端（全部响应带 `Cache-Control: private, no-store`，含错误响应）

端点前缀：`https://api.agenteamhub.com`（客户端仅使用官方同源 Hub 基址）。三个端点均要求 §2 的 Bearer + `AT-UPD-POP-1`，且 `X-AgenTeam-Pop-Purpose` 必须与下表严格一致，否则 `401 POP_INVALID`。

| 端点 | 方法与 Purposes | 状态码 | 响应 / 语义 |
|------|-----------------|--------|-------------|
| `/v1/desktop-updates/eligibility` | `GET` / `eligibility` | `200` | `{ "eligible": true\|false, "org_slug": "agenteam-dev", "default_channel": "stable" }`。`org_slug` 默认 `agenteam-dev`（服务端允许环境变量覆盖用于测试，但生产固定；客户端按响应值展示/比对无硬编码分支）。未登录或 PoP 失败见下行。 |
|  |  | `401` | `UNAUTHORIZED`（Bearer 缺失/失效）或 `POP_INVALID`（PoP 失败/重放/设备归属失败）。 |
| `/v1/desktop-updates/beta/latest/{target}` | `GET` / `beta-check`；可选查询参数 `current_version=X.Y.Z` | `200` | 存在活跃内测头且（`current_version` 缺省，或严格 SemVer 比较 `current_version < active.version`）时返回带扩展字段的 Tauri updater JSON，见 §3.2。 |
|  |  | `204` | **无更新候选**（无内测头 `active_release_id IS NULL`，或合法 `current_version >= active.version`，或版本头低于当前运行版本）；无响应体。客户端**保持内测订阅**，不得退订或清除偏好。 |
|  |  | `400` | 提供了 `current_version` 但不匹配严格三段 SemVer，或 body 非法 → `{ "error": "INVALID_VERSION", ... }` / `{ "error": "INVALID_REQUEST", ... }`。 |
|  |  | `401` | 同资格端点：`UNAUTHORIZED` / `POP_INVALID`。 |
|  |  | `403` | 当前用户不是 `agenteam-dev` 活跃成员：`{ "error": "BETA_NOT_ELIGIBLE", "message": "..." }`。客户端**明确失权**：立即回落 `stable`、清理内测待装缓存并收起内测 UI。 |
|  |  | `404` | `target` 不在 `windows-x86_64 \| darwin-aarch64` 白名单：`{ "error": "INVALID_TARGET", ... }`。 |
| `/v1/desktop-updates/beta/authorize-install` | `POST` / `authorize-install`；JSON body `{ "release_id", "target", "version", "sha256" }` | `200` | `{ "authorized": true, "release_id": "<同请求>", "version": "<同请求>", "generation": <当前 target 头 generation> }`。授权单次有效于本次安装尝试，客户端安装前必须在线调用。 |
|  |  | `400` | body 缺字段/格式非法（release_id、target、严格 SemVer、64 位小写 hex sha256）→ `INVALID_REQUEST`。 |
|  |  | `401` | `UNAUTHORIZED` / `POP_INVALID`。 |
|  |  | `403` | 非 `agenteam-dev` 活跃成员：`{ "error": "BETA_NOT_ELIGIBLE", ... }`；客户端按失权处理并回落 `stable`，不展示版本号或下载链接。 |
|  |  | `404` | `release_id` 不存在 → `{ "error": "RELEASE_NOT_FOUND", ... }`。 |
|  |  | `409` | 候选状态非 `ACTIVE` / `PROMOTED`（如 `STAGED`），或 `target` / `version` / `sha256` 与该 `release_id` 记录不匹配 → `{ "error": "RELEASE_STATE_CONFLICT", ... }`。客户端不进入安装，清理本地不符缓存（按失配处理，不循环重试）。 |
|  |  | `410` | 候选状态为 `REVOKED`：`{ "error": "RELEASE_REVOKED", "message": "此版本已撤回", "release_id": "<请求 release_id>" }`。客户端当场物理销毁本地待装包与 `active.json`、复位待装状态、短态提示 `此版本已撤回`；**保持内测订阅、不循环重下**。 |

检查顺序（`latest`）：Bearer/PoP（401）→ target 白名单（404）→ 活跃成员资格（403）→ `current_version` 校验（400）→ 头查询（204/200）→ 预签名 URL 生成（200）。`authorize-install`：Bearer/PoP（401）→ body 校验（400）→ 成员资格（403）→ release 查询（404）→ `REVOKED`（410）→ 状态/字段一致性（409）→ 200。未授权请求不返回任何候选版本号、包大小、签名或 URL。

### 3.2 `beta/latest` 200 响应体

在标准 Tauri updater 兼容 JSON 基础上增加来源与代次绑定字段（所有字段必填，`notes` 可为空字符串）：

```json
{
  "version": "0.8.16",
  "notes": "",
  "pub_date": "2026-12-15T05:00:00Z",
  "platforms": {
    "windows-x86_64": {
      "url": "https://<account_id>.r2.cloudflarestorage.com/<private_bucket>/candidates/rel_<...>/windows-x86_64/<sha256>/AgenTeam_0.8.16_x64-setup.exe?X-Amz-Algorithm=AWS4-HMAC-SHA256&...",
      "signature": "<dW50cnVzdGVkIGNvbW1lbnQ6... 原始 Minisign .sig 文本>"
    }
  },
  "release_id": "rel_01j9z3k4m5n6p7q8r9s0t1u2v3",
  "channel": "beta",
  "sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  "size_bytes": 418949676,
  "generation": 2,
  "expires_at": "2026-12-15T05:05:00Z"
}
```

约束：

- `platforms` 只含请求的 `target` 一个键；`url` 指向该候选在私有桶中的对象，采用 S3v4 Query Presign：`X-Amz-Algorithm=AWS4-HMAC-SHA256`、`X-Amz-Credential=<access_key>/<date>/auto/s3/aws4_request`、`X-Amz-Date`、`X-Amz-Expires=300`、`X-Amz-SignedHeaders=host`、`X-Amz-Signature=...`，payload 使用 `UNSIGNED-PAYLOAD`；region 固定 `auto`、service 固定 `s3`；主机与路径与 Cloudflare R2 S3 API 兼容（`https://<account_id>.r2.cloudflarestorage.com/<private_bucket>/<percent-encoded-key>?...`，允许 `BETA_R2_ENDPOINT` 测试覆盖）。
- `expires_at` 为预签名 URL 失效时刻（签发时刻 + 300 秒，UTC RFC 3339）；客户端收到 `200` 后必须立即下载，遇到 URL 过期（403/400）应重新发起一次 `beta/latest` 获取新 URL，不得缓存复用旧 URL。
- `signature` 为 Tauri Minisign `.sig` 原文（包含 `untrusted comment:` 首行与多行签名体，按 JSON 字符串转义保留换行），与私有桶同前缀 `.sig` 对象字节一致。
- `sha256` 为安装包原始字节的 64 位小写 hex；`size_bytes` 必须大于 0 且与 `Content-Length` 一致。
- `version` 与活跃候选记录一致且严格大于请求 `current_version`（若请求携带）；`generation` 为当前 `beta_channel_heads.generation`。
- 客户端在 `updater.check().await` 拿到 `Update` 后**立即调用 `update.headers.clear()`**，确保后续下载请求不带 `Authorization` 或任何 `X-AgenTeam-*` 头，避免 Bearer 泄露给 R2 及 S3 双重鉴权 `400`。

### 3.3 管理控制面

前缀 `/v1/desktop-updates/admin`。鉴权：`Authorization: Bearer <DESKTOP_RELEASE_ADMIN_TOKEN>`。

- 独立环境变量 `DESKTOP_RELEASE_ADMIN_TOKEN`，恒定时间比对；**严禁接受或复用 Skills `PublisherToken`（`pt_` 前缀）**。任何以 `pt_` 开头的令牌一律拒绝为未授权。
- 管理员令牌未配置时空控面整体关闭，所有 admin 端点统一 `503 { "error": "ADMIN_NOT_CONFIGURED", ... }`。
- 缺令牌或令牌不匹配：`401 { "error": "ADMIN_UNAUTHORIZED", ... }`。

| 端点 | 请求体 | 成功 | 错误与语义 |
|------|--------|------|------------|
| `POST /v1/desktop-updates/admin/candidates` | `{ "release_id", "version", "target", "artifact_key", "sha256", "size_bytes", "signature", "notes"?, "pub_date"?, "source_sha" }` | `201` 返回候选完整记录 `{ release_id, version, target, artifact_key, sha256, size_bytes, signature, notes, pub_date, source_sha, status: "STAGED" }` | `400 INVALID_REQUEST`：`release_id` 不匹配 `^rel_[a-z0-9]{16,48}$`、`version` 非严格三段 SemVer、`target` 非白名单、`sha256` 非 64 位小写 hex、`size_bytes <= 0`、`signature` 为空、`source_sha` 为空，或 `artifact_key` 不等于 `candidates/<release_id>/<target>/<sha256>/<artifact_filename>`。`409 VERSION_CONFLICT`：同 `(target, version)` 已存在（同号异包、重复登记均拒绝）。`409 TOMBSTONE_CONFLICT`：同 `(target, version)` 已 `REVOKED`（墓碑永不复用）。`pub_date` 缺省为服务端当前时间。 |
| `POST /v1/desktop-updates/admin/candidates/{release_id}/activate` | 空 body（忽略 `{}`） | `200` 返回更新后的候选记录（`status: "ACTIVE"`）及 `{ target, active_release_id: release_id, generation: <新值> }` | `404 RELEASE_NOT_FOUND`；`409 RELEASE_REVOKED`：墓碑禁止激活（含重新激活）。合法状态 `STAGED` / `ACTIVE` / `PROMOTED` 均可被激活；事务内将候选状态置 `ACTIVE`、`beta_channel_heads.active_release_id = release_id`、`generation = generation + 1`（无头行时创建 `generation = 2`，初始行为 `1`），并更新 `updated_at`。每次成功激活均严格递增 `generation`。 |
| `POST /v1/desktop-updates/admin/candidates/{release_id}/revoke` | 可选 `{ "reason": "..." }` | `200` 返回候选记录（`status: "REVOKED"`、`revoked_at`）与 `{ target, active_release_id: <当前头或 null>, generation: <当前代次> }` | `404 RELEASE_NOT_FOUND`。不可逆：置 `status = "REVOKED"`、写入 `revoked_at`/`revoked_reason`，永不回退。若该候选是当前 `active_release_id`，事务内置 `active_release_id = NULL` 并 `generation = generation + 1`；否则头与 `generation` 不变。对已 `REVOKED` 候选重复调用幂等返回 `200`，不重复递增 `generation`。撤回后 `latest` 不再签发该候选预签名 URL，`authorize-install` 返回 `410 RELEASE_REVOKED`；私有桶对象按回收策略尽快/最迟 30 天物理清理。 |
| `POST /v1/desktop-updates/admin/candidates/{release_id}/promote` | 可选 `{ "promoted_by": "..." }` | `200` 返回候选记录（`status: "PROMOTED"`、`promoted_at`、`promoted_by`） | `404 RELEASE_NOT_FOUND`；`409 RELEASE_REVOKED`：墓碑禁止 Promote；`409 VERSION_NOT_MONOTONIC`：该 `target` 下已存在 `PROMOTED` 候选最高版本 `>=` 本候选版本，且不是“同 `release_id` 幂等重试”。规则：本候选版本必须严格大于该 `target` 已 `PROMOTED` 最高版本；若同一 `release_id` 已 `PROMOTED`，重复调用幂等返回 `200`（允许补齐 `promoted_at` 等中断元数据但不改变包摘要）。Promote 不自动改写或清空 `beta_channel_heads`（内测头由单独 `activate`/`revoke` 推进）。 |

发布控制面响应同样禁带敏感信息；`201`/`200` 不含私有桶访问密钥或预签名 URL。

---

## 4. 客户端 `updates/v2` 缓存与多维 Epoch 协调器

### 4.1 目录结构与原子落盘

数据根目录使用 `app_dirs::agenteam_data_dir()`（自然兼容 `--qa-sandbox`）。相对布局：

```text
updates/v2/<scope>/<target>/active.json                       # 原子活动引用（唯一安装依据）
updates/v2/<scope>/<target>/<release_id>/package.bin          # 已验真安装包原始字节
updates/v2/<scope>/<target>/<release_id>/meta.json            # 与 active.json 同 Schema 的绑定元数据
updates/v2/<scope>/<target>/.tmp-<release_id>-<pid>-<rand>/  # 同卷临时目录
updates/quarantine/legacy-v1-<epoch_ms>/                      # 旧版无来源缓存隔离区
```

- `scope` 规则：`channel = stable` 时为 `stable`；`channel = beta` 时为 `beta-<org_slug>-<user_id>`，其中 `org_slug` 匹配 `^[a-z0-9-]{1,64}$`、`user_id` 匹配 `^[A-Za-z0-9_-]{1,64}$`；整体必须匹配 `^(stable|beta-[a-z0-9-]{1,64}-[A-Za-z0-9_-]{1,64})$`。任何来自 Hub 或本地偏好的 scope/target/release_id 必须重新按正则校验，拒绝路径分隔符与 `..`。
- `release_id` 规则：内测候选直接使用 Hub `release_id`；稳定版缓存使用确定性 ID `rel_stable<sha256 前 24 位小写 hex>`（同样匹配 `^rel_[a-z0-9]{16,48}$`，稳定版 `generation` 固定 `0`）。
- 落盘顺序（必须全部满足）：在目标目录同卷创建 `.tmp-*` 目录 → 流式写入 `package.bin`（同步计算字节数与 SHA-256，超 `size_bytes` 立即中止）→ 校验长度 == `size_bytes`、SHA-256 == `sha256`、Minisign 签名用内置公钥验签通过 → 对 `package.bin` 执行 `sync_all()` → 写入 `meta.json` 并 `sync_all()` → 将临时目录原子重命名为 `<release_id>/`（Unix `rename` + 目录 `fsync`；Windows 瞬锁重试）→ 最后把完整 JSON 写入同卷 `active.json.tmp`、`sync_all()`、原子替换 `active.json`（Windows 瞬锁重试）。任一步失败必须删除临时目录与残留半成品，原 `active.json` 保持不变。
- 只有 `active.json` 指向的候选可被安装；`package.bin` 路径由字段推导并再次校验其位于 `updates/v2/<scope>/<target>/<release_id>/` 内。下载前/安装前均需重新核对 `active.json` 与 `meta.json` 均通过 Schema 且字段完全一致。

### 4.2 `active.json` / `meta.json` JSON Schema（Draft 2020-12）

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://agenteam.local/schemas/iss023/updates-v2-active.json",
  "title": "AgenTeam updates/v2 Active Release Reference",
  "type": "object",
  "additionalProperties": false,
  "required": [
    "schema_version",
    "channel",
    "target",
    "scope",
    "release_id",
    "version",
    "sha256",
    "size_bytes",
    "signature",
    "generation",
    "downloaded_at"
  ],
  "properties": {
    "schema_version": {
      "const": 2
    },
    "channel": {
      "enum": ["stable", "beta"]
    },
    "target": {
      "enum": ["windows-x86_64", "darwin-aarch64"]
    },
    "scope": {
      "type": "string",
      "pattern": "^(stable|beta-[a-z0-9-]{1,64}-[A-Za-z0-9_-]{1,64})$"
    },
    "release_id": {
      "type": "string",
      "pattern": "^rel_[a-z0-9]{16,48}$"
    },
    "version": {
      "type": "string",
      "pattern": "^(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)$"
    },
    "sha256": {
      "type": "string",
      "pattern": "^[0-9a-f]{64}$"
    },
    "size_bytes": {
      "type": "integer",
      "minimum": 1
    },
    "signature": {
      "type": "string",
      "minLength": 1
    },
    "generation": {
      "type": "integer",
      "minimum": 0
    },
    "downloaded_at": {
      "type": "string",
      "format": "date-time"
    }
  }
}
```

语义补充：

- `channel = beta` 时：`scope` 必须是 `beta-<org_slug>-<user_id>`，`generation >= 1`；`active.json` 必须与同目录 `<release_id>/meta.json` 全字段相等，并且与 Hub `authorize-install` 返回及本次安装身份 `(release_id, version, sha256)` 一致。
- `channel = stable` 时：`scope` 必须是 `stable`，`generation` 固定 `0`，`release_id = "rel_stable" + sha256[0..24]`；其余校验规则相同。
- 写盘与读盘均执行 `additionalProperties: false`（`#[serde(deny_unknown_fields)]`），遇未知字段按损坏处理并拒绝加载；缺失字段、类型不符、正则不符同样拒绝加载。

### 4.3 旧版无来源缓存一次性隔离清理

升级首启（任何排程/检查/安装动作之前，在更新器互斥锁内执行一次）：

1. 若存在旧路径 `updates/pending_update.bin` 或 `updates/pending_update.json`（旧 `PendingUpdateMeta` 无 `channel`/`scope`/`release_id`/`generation`/`sha256` 绑定），**禁止**以 `serde(default)` 推断为 `stable` 或任何通道，禁止加载、禁止安装。
2. 将整个旧文件（含可能残留的旧包）同卷 `rename` 移入 `updates/quarantine/legacy-v1-<epoch_ms>/`；`rename` 失败时直接删除旧文件（不得继续读取其 JSON）。记录脱敏日志（仅路径与字节数，不含签名/URL）。
3. 清理完成后按当前有效通道重新检查更新；旧缓存永不回填到 `updates/v2/`。

### 4.4 多维 Epoch 与协调器状态机

协调器（Rust 宿主，唯一写者）维护：

| 维度 | 递增触发 | 作用 |
|------|----------|------|
| `operation_id` | 每次检查/下载/授权/安装操作新建 UUID | 仅当前 `operation_id` 的异步续体可提交状态或落盘。 |
| `channel_epoch` | 有效通道切换（用户在设置页切 `stable ↔ beta`、资格失权强制回落 `beta → stable`、账号切换导致有效通道变化） | 作废旧通道在途结果与待装引用。 |
| `account_epoch` | Hub 登录、登出、切换账号（会话用户变化） | 作废跨账号请求与缓存。 |
| `admission_epoch` | 资格结果变化（首次 `eligible` 翻转、明确失权）以及 `egress_restriction` 门禁拒放/锁定导致在途取消 | 作废未获准入或已失准入的下载/授权。 |
| `generation` | 采用 Hub `latest`/`authorize-install` 返回的 `beta_channel_heads.generation` 或缓存元数据中的值 | 拒绝已被新版头/撤回清头淘汰的候选。 |

**提交不变量**：任何网络响应、流式分片、落盘校验完成、授权响应在改动状态或写盘前，必须断言当前 `operation_id`、`channel_epoch`、`account_epoch`、`admission_epoch` 与发起时捕获值完全相等；任一不等立即中止并丢弃结果（已写临时目录清理）。UI 快照带 `sequence` 单调递增，前端只接受更高 `sequence` 的完整快照。

**阶段与状态机**：

```text
Idle ──check──▶ Checking ──200/候选──▶ Downloading ──验真成功──▶ Ready ──用户点安装──▶ Authorizing ──200──▶ Installing
  ▲               │ 204 / 无更新 / current >= candidate                      │ 410/409/401/403/失权/切通道
  │               ├─────────────────────────▶ Idle（保留订阅/偏好）           ▼
  └──失败/取消────┴──错误（errorCode + 短态，可再次 check）◀─────────────────┘
```

转移规则：

1. **检查 `/beta/latest`**：先经过 `egress_restriction` 准入并确认 `channel == beta`、`eligible == true`、登录状态与 `(official_origin, user_id, device_id, scope)` 偏好一致；否则强制走公开 `stable` 流程（普通用户 0 内测请求）。
   - `200`：校验目标 `target`、严格 SemVer、`version > runningVersion`（不满足则视为无更新，不下载）、`sha256`/`size_bytes`/`signature`/`release_id`/`generation` 合法；预签名 URL 必须为 R2 私有桶 300s URL；立即 `update.headers.clear()` 后纯净流式下载到 `updates/v2` 临时目录。下载请求每跳（含重定向，重定向按策略处理且不携带 Hub 头）都必须经过 `egress_restriction` 准入。
   - `204`：保留内测订阅与本地偏好，清除在途 `operation_id`，回到 `Idle`，不报错、不退订、不删除有效缓存。
   - `410`（仅 `authorize-install`）：见下方安装步骤。
   - `401` / `403`（`BETA_NOT_ELIGIBLE`）明确失权：递增 `admission_epoch`（及必要时 `channel_epoch`）、取消在途任务、物理清理当前账号内测 `active.json` 与候选目录、有效通道强制 `stable`、广播新快照收起 UI 内测入口；保持 Hub 账号登录，不降级已安装二进制。
   - 离线 / 超时 / 5xx：保留开发者内测偏好、本地已验签缓存与当前状态，`errorCode` 报 `OFFLINE` / `SERVER_ERROR`（短态 `稍后重试`），不自行退订；允许用户离线手动切回稳定版。
   - 下载或验真失败（字节数不符、SHA-256 不符、Minisign 失败）：删除临时目录与残留包，`errorCode = INTEGRITY_ERROR`（短态 `更新文件无效`），不写 `active.json`，不安装。
2. **安装 Ready 包**（用户点击「重启安装」）：
   - 稳定版：沿用公开 `latest.json` 版本一致性校验后安装。
   - 内测版：先经过 egress 准入，在线调用 `POST /beta/authorize-install`（新 `operation_id`、新 nonce），校验响应 `authorized === true` 且 `release_id`/`version` 与本地 `active.json` 完全一致；再用返回的 `generation`（不得小于本地记录，若小于按失效处理）落盘/广播。
   - `200`：进入 `Installing`，执行平台安装/重启（Windows/macOS 延迟安装，进程退出完成替换）。
   - `410 RELEASE_REVOKED`：再次检查本地 `active.json` 仍匹配该 `release_id`，立即删除 `active.json`、代次递增、物理删除该 `release_id` 目录及临时文件、`errorCode = REVOKED`（短态 `此版本已撤回`）；**保持内测订阅**，清空 `operation_id`，不自动重新检查/下载（无循环）。
   - `409` / `404`：同 410 的缓存清理路径但 `errorCode = INTEGRITY_ERROR`（或 `SERVER_ERROR` 视状态），不循环重下。
   - `401`/`403`：按明确失权处理（清理 + 回落 `stable`，不重试内测安装）。
   - 离线/5xx/超时：保留 `active.json` 与 Ready 状态，`errorCode = OFFLINE` / `SERVER_ERROR`（短态 `稍后重试`），允许用户稍后再点安装。
3. **切换稳定版 / 登出 / 失权**（同步、0ms UI 复位）：
   - 在协调器锁内递增相应 `channel_epoch` / `account_epoch` / `admission_epoch`，标记取消令牌以中止在途 HTTP 流与下载任务；立即清除/重命名内测作用域的 `active.json`（令其不可安装），立即广播带新代次与清空后 `version/releaseId/generation/errorCode` 的完整快照；随后后台物理删除内测 `<release_id>` 目录与临时目录（同一锁内确保下一次安装前销毁完成）。
   - 切回稳定版立即按公开稳定头独立检查；**已安装的内测高版本（如 `0.8.15`）在稳定头仍为 `0.8.14` 时绝不降级、不循环重下**：快照如实返回 `runningVersion = 0.8.15`、`channelHeadVersion = 0.8.14`、永不进入下载/安装；UI 不得伪称“已是最新稳定版”，只显示当前运行版本。
   - 内测高版本后续同号转正（稳定头 `0.8.15`）时 `runningVersion >= channelHeadVersion` 不重装；稳定发布更高版本时正常前向升级。
4. **`egress_restriction` 全链路门禁**：Token 刷新、资格查询、`beta/latest`、`authorize-install`、所有下载跳转、连通性测试在每次发起前必须 `egress_restriction::subscribe_access` + `admit_async` 获准；共享 `proxy_config::read_proxy_settings_for_general_requests()`，代理不可用绝不降级直连。门禁锁定/失准时立即取消在途流、递增 `admission_epoch`、丢弃该次结果并回到 `Idle`（若已有 Ready 缓存是否保留按门禁策略，但绝不安装未准入的包）。
5. **WebView ACL 收口**：从 `src-tauri/capabilities/default.json` 删除所有 `updater:*`（`updater:default`、`updater:allow-check`、`updater:allow-download-and-install`）直接授权，全部更新动作仅经宿主 Rust 受控命令。
6. **`--qa-sandbox`**：`update_disabled_reason` 在 `qa_sandbox::is_qa_sandbox()` 为真时默认禁用真实外网自动检查/下载/安装（除非测试显式允许标志），沙箱中断言 0 生产更新外联。

---

## 5. 前端极简 UI、状态映射与 IPC 契约

遵循 `specs/DESIGN.md`：零冗余副标题/说明段落/确认弹窗；字号只用 `text-xs` / `text-sm` 等语义档位，禁止 `text-[Npx]`；图标复用 `AppIcons.tsx`，禁止手写 inline SVG；中英文 i18n 对称。

### 5.1 可见性门控与极简布局

| 用户状态 | 设置 → 关于 | 内测请求 |
|----------|-------------|----------|
| 普通用户 / 未登录 Hub / `eligible === false` | **0 像素变化、0 新增 DOM**（不渲染分段控件、不显示任何副标题或占位）。 | 默认稳定偏好下后台 0 内测请求；仅登录用户打开「关于」或手动检查更新时按需查询 `eligibility`；`eligible === false` 后不再调用 `beta/latest` 或 `authorize-install`。 |
| 已登录且 `eligible === true` 的开发者 | 仅在现有「设置 → 关于」版本号与「检查更新」同一行嵌入原生可键盘访问单选分段控件 `[ 稳定版 \| 内测版 ]`；置于「检查更新」按钮条件之外，下载中/待装时也随时可切换。切回稳定版无模态确认、即时生效。 | 仅有效通道为 `beta` 时检查/安装才请求内测端点。 |

视觉与文案：

- 分段控件外观：紧凑胶囊、选中态语义 Token 高亮（深浅色模式对比达标）；无副标题、无解释段落、无卡片外框；两个选项标签严格为 `稳定版` / `内测版`（en-US：`Stable` / `Beta`）。
- 内测包就绪（设置页与顶栏同步）：`内测版 v0.8.16` + `[ 重启安装 ]`；稳定版维持既有文案。
- 无障碍：分段控件使用 `role="radiogroup"` + 两个 `role="radio"`（`aria-checked`），支持方向键与 `Enter`/`Space`；禁用态不出现于普通用户 DOM。

### 5.2 状态短词映射（单行极简，禁止长句解释）

| 内部条件 / `errorCode` | 中文短词 | en-US 建议 |
|------------------------|----------|------------|
| HTTP `410` / `REVOKED` | `此版本已撤回` | `This version was revoked` |
| SHA-256 / size / Minisign 校验失败 / `INTEGRITY_ERROR` | `更新文件无效` | `Invalid update file` |
| 离线 / 超时 / 5xx / `OFFLINE` / `SERVER_ERROR` | `稍后重试` | `Try again later` |
| `BETA_NOT_ELIGIBLE` / `UNAUTHORIZED` 明确失权 | 不弹错误文案，静默回落稳定版并隐藏内测入口 | — |
| `EGRESS_BLOCKED` | `稍后重试` | `Try again later` |
| `VERSION_MISMATCH` | `稍后重试` | `Try again later` |
| `204` 无新内测版 | 不显示错误（保持订阅，正常空闲） | — |
| 运行内测版本高于当前稳定头 | 仅如实显示当前运行版本，不显示“已是最新稳定版” | — |

建议 i18n 键（zh-CN / en-US 完全对称，PR-4 可在既有命名空间内复用/新增）：`settings.about.channelStable`、`settings.about.channelBeta`、`updater.revoked`、`updater.integrityError`、`updater.retryLater`、`updater.betaReady`（含 `{{version}}`）、`updater.restartToInstall`。

### 5.3 顶栏与启动弹窗过滤规则

- 顶栏「重启安装」与启动待装弹窗**只能**基于当前有效快照渲染：仅当 `snapshot.phase === 'ready'`、`snapshot.channel === selectedChannel`（当前生效通道一致）、`snapshot.releaseId !== null` 且 `snapshot.generation` 等于本次 Ready 绑定代次、`snapshot.version` 严格大于 `snapshot.runningVersion` 时才显示。
- 切换通道（尤其中途切回 `stable`）时 Rust 同步广播新代次快照（`version = null`、`releaseId = null`、`phase = idle`），顶栏与启动弹窗必须**瞬时收起**，不得残留旧内测版本或旧按钮。
- 启动时读取本地 `active.json` 必须与当前有效 `channel`、`target`、`scope`、`releaseId`、`generation`、`sha256` 及资格/登录身份全部匹配；不匹配（如已登出、失权、切回稳定版、generation 已变化）则隔离/删除该缓存且**不弹窗、不自动重下**。
- 前端事件过滤：仅接受 `sequence` 大于本地已应用快照 `sequence` 的 `updater:state-changed`；任何更旧事件（含旧 `operationId`/旧代次）直接丢弃，杜绝跨通道串台与循环重下。

### 5.4 Tauri Command 与 Event 契约

命令名固定如下（参数与返回值 camelCase，Rust `#[serde(rename_all = "camelCase")]`）：

| Command | 入参 | 返回 |
|---------|------|------|
| `updater_get_state` | 无 | `UpdaterSnapshot`（当前权威快照）。 |
| `updater_check_eligibility` | 无 | `{ "eligible": boolean, "orgSlug": string, "defaultChannel": "stable" }`；未登录/离线时 `eligible: false` 且不抛 UI 错误；Rust 同时更新内部资格与快照并广播 `updater:state-changed`。 |
| `updater_set_channel` | `{ "channel": "stable" \| "beta" }` | `UpdaterSnapshot`。切 `beta` 前 Rust 必须确认当前登录且资格有效（无效则退回 `stable` 并在快照置 `errorCode: "BETA_NOT_ELIGIBLE"`，不抛致命弹窗）；切 `stable` 同步递增代次、清内测待装并广播新快照。 |
| `updater_check_for_update` | 无 | `UpdaterSnapshot`（按当前有效通道执行一次检查；`stable` 走公开清单，`beta` 走 Hub）；进行中重复调用返回当前快照。 |
| `updater_install_ready` | 无 | `{ "started": true }`；失败/需在线复核失败时通过错误码与快照上报（`410` 触发 `REVOKED` 清理），安装进程将退出时前端无需依赖 Promise resolve。 |

向后兼容命令保留（稳定通道既有调用方可用，内部委托协调器与快照）：`check_available_update_version`、`check_and_download_update`、`check_pending_update`、`install_pending_update`、`restart_app`、`test_update_connectivity`（`test_update_connectivity` 按当前有效通道执行且输出脱敏，不再打印响应体片段）。

事件：

- **权威事件** `updater:state-changed`：payload 为完整 `UpdaterSnapshot`：

```ts
type UpdaterChannel = 'stable' | 'beta';
type UpdaterPhase =
  | 'idle'
  | 'checking'
  | 'downloading'
  | 'ready'
  | 'authorizing'
  | 'installing'
  | 'error';
type UpdaterErrorCode =
  | 'REVOKED'
  | 'INTEGRITY_ERROR'
  | 'OFFLINE'
  | 'SERVER_ERROR'
  | 'BETA_NOT_ELIGIBLE'
  | 'UNAUTHORIZED'
  | 'EGRESS_BLOCKED'
  | 'VERSION_MISMATCH';

interface UpdaterSnapshot {
  sequence: number;                 // 单调递增，从 0 起
  operationId: string | null;       // 当前/最近操作 UUID
  channelEpoch: number;             // 有效通道切换代次
  accountEpoch: number;             // 账号变化代次
  admissionEpoch: number;           // 资格/准入变化代次
  selectedChannel: UpdaterChannel;  // 本地偏好（未获资格时有效通道强制 stable）
  channel: UpdaterChannel;          // 当前有效通道
  eligible: boolean | null;         // null=未查询
  phase: UpdaterPhase;
  runningVersion: string;           // 当前运行版本
  version: string | null;           // 候选/就绪版本（无则 null）
  channelHeadVersion: string | null;// 当前通道头版本（稳定版来自 latest，内测来自 latest 200/缓存校验）
  releaseId: string | null;
  generation: number | null;
  errorCode: UpdaterErrorCode | null;
  progress: { downloadedBytes: number; totalBytes: number | null } | null;
  updatedAt: string;                // UTC RFC 3339
}
```

- 兼容事件 `updater:download-started`、`updater:download-failed`、`updater:ready-to-restart`（payload `{ "version": string }`）仅在有效通道为 `stable` 时继续发送以兼容旧调用；PR-4 的顶栏、启动弹窗与设置页必须迁移到 `updater:state-changed` 并按 §5.3 过滤，不得仅凭兼容事件展示内测待装。

---

## 6. 私有/公开 R2 键空间与 Promote 安全红线

### 6.1 键空间

**私有候选桶**（无公开域名、禁 `r2.dev`，Hub 环境变量 `BETA_R2_ACCOUNT_ID` / `BETA_R2_BUCKET` / `BETA_R2_ACCESS_KEY_ID` / `BETA_R2_SECRET_ACCESS_KEY`，可选 `BETA_R2_ENDPOINT`；凭据零复用公开桶）：

```text
candidates/<release_id>/<target>/<sha256>/<artifact_filename>
candidates/<release_id>/<target>/<sha256>/<artifact_filename>.sig
```

- `artifact_filename` 与现有发布脚本命名一致：`windows-x86_64` 为 `AgenTeam_<version>_x64-setup.exe`；`darwin-aarch64` 更新器载荷为 `AgenTeam_<version>_aarch64.app.tar.gz`（可选附带 `AgenTeam_<version>_aarch64.dmg` 于同前缀供真机验收，但 `latest` 预签名仅指向更新器载荷）。`artifact_key` 必须以 `candidates/<release_id>/<target>/<sha256>/` 开头且末段为文件名；候选包与 `.sig` 同前缀、同字节原样保存。
- 只有 `ACTIVE` 内测头可被 Hub 签发 300 秒 S3v4 预签名 GET；`REVOKED`、`PROMOTED` 非头候选与 `STAGED` 候选永不签发。撤回后立即停止签发，对象应在 30 天内回收（或立即物理清除）；无公开读权限。

**公开生产桶** `agenteam-downloads`（域名 `https://download.agenteamhub.com`，仅 Promote 审批流水线可写）：

```text
releases/vX.Y.Z/<artifact_filename>
releases/vX.Y.Z/<artifact_filename>.sig
releases/vX.Y.Z/SHA256SUMS              # 可选元数据
releases/latest.json                    # Windows 平台指针
releases/latest-macos.json              # macOS 平台指针
```

- 产物对象写入使用条件请求 `If-None-Match: *`（仅允许创建新对象，禁止覆盖）。若返回 `412` 且目标对象已存在：仅当现有对象字节的流式回读 SHA-256 与 Minisign 验签与候选完全一致时按幂等补齐处理；同版本异包立即硬阻断。
- 写入后必须**从公开桶/公网流式回读**：核对完整字节数、实时 SHA-256 == 候选 `sha256`、Minisign 签名用内置公钥验签通过，并核对 Content-Type/Cache-Control 符合既有公开产物策略。
- 仅在该 `target` 全部产物与 `.sig` 回读验真通过后，更新对应平台的最新清单：先获取当前对象与 `ETag`，以 `If-Match: <prev_etag>` 条件 PUT 新清单（当前不存在时用 `If-None-Match: *`）；`412` 条件失败必须中止并重新核对，不得强行覆盖。Windows 只更新 `releases/latest.json`，macOS 只更新 `releases/latest-macos.json`（按 `target` 独立，缺 macOS 签名/公证时显式禁用该目标，不阻塞 Windows，也不伪造 `latest-macos.json`）。
- 最新清单保持既有 Tauri 格式与既有 URL 约定：`platforms[target].url = "https://download.agenteamhub.com/releases/v<version>/<artifact_filename>"`、`signature` 为同字节 `.sig` 原文；`version` 必须严格大于清单旧版本，禁止降级写回。更新清单前须流式回读清单自身并解析校验。
- 严禁 `--clobber` 或任何覆盖既有 `releases/vX.Y.Z/*` 的写法。

### 6.2 Promote 与工作流安全红线

1. **稳定发布只经 Promote**：公开桶写入、公开 `latest*.json` 更新、正式 `vX.Y.Z` Tag 与 GitHub Release 只能由受保护 `main` 手动触发的发布流程执行；**物理禁止** `release.yml`（或任何公开仓工作流）通过 `push.tags: ['v*']` 直发正式版，也禁止保留手动直发生产的布尔开关。候选构建工作流改为受保护 `main` 手动 `workflow_dispatch` 指定已通过 CI 的 `source_sha`，仅写私有桶。
2. **物理禁止公开仓 Artifact 载体**：候选构建/发布工作流中删除向 `actions/upload-artifact` 上传候选安装包/`.sig`/裸清单的步骤（安装包字节只进私有桶，Hub/审批流不把这些字节放到公开仓 Artifact）；仅允许不包含安装包的轻量元数据/日志在确有需要时留存并复核。
3. **Promote 独立审批**：Promote 由独立 `promote-release.yml` 在 GitHub 新建生产 Environment（开启 `Required reviewers`、禁止管理员绕过、仅允许受保护 `main`）中执行；按 `target` 固定 `concurrency` 且 `cancel-in-progress: false`；该环境不提供编译与签名私钥，只持有公开桶条件写凭据与生产清单更新权限。
4. **Promote 预检硬条件**：候选必须存在且状态不为 `REVOKED`；候选 `target`/`version`/`sha256`/`sig` 与私有桶对象回读一致；自动化门禁证据（私有封存验真 + 双基线升级烟测 + `--qa-sandbox` 验收）通过；开发者真机确认并获 Owner 人工 Approve；版本号严格大于该 `target` 生产历史最高版本（同 `release_id` / 同 SHA-256 幂等补齐元数据除外，同号异包硬阻断）；Hub Promote 状态校验与版本单调一致。
5. **同字节零重编零重签**：Promote 只搬运私有桶中已验收的候选原始字节与 `.sig` 到公开桶 `releases/vX.Y.Z/*`，不得重新构建、重新签名或改写包体；公开指针更新并复核通过后，最后才在候选 `source_sha` 上创建受保护 `vX.Y.Z` Tag 与仅含元数据的 GitHub Release（`latest.json`、`.sig`、`SHA256SUMS` 等），全程禁止 `--clobber`。
6. **凭据隔离与轮换**：Hub 私有桶凭据仅注入 Hub 服务端；公开生产写凭据仅注入 Promote 审批环境；`DESKTOP_RELEASE_ADMIN_TOKEN` 仅用于管理控制面且与 Skills `PublisherToken` 完全独立；旧全局 R2 写密钥在组件凭据拆分与候选/审批流水线演练验收后轮换/撤销，封死历史旧 Tag 工作流重跑写生产的后门。
7. **撤回时序**：发现严重问题先通过 Hub `revoke`（或 `yank-beta.yml` 调用）将候选置不可逆 `REVOKED` 并清内测头递增 `generation`；客户端在线安装复核即收到 `410 RELEASE_REVOKED` 并物理清毒包、保持内测订阅；修复必须发更高版本号重新走「私有构建 → 验收 → 内测 → Promote」，墓碑号永不复用。
