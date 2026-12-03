# Cuse v0.4.8 本地发布预检独立 L4 报告

> 以下正文保留 L4 取证时的目录和结果。相对路径指独立本机 scratch；发布的[探针源码](cuse-publication/probe.mjs)重放时先复制到独立 scratch，按正文传入三个绝对路径参数。生成的 ZIP、日志和探针副本未入库。

> 主审集成补记：收录后的 CI [47091894641](https://github.com/micsnq2yoma-lgtm/AgenTeam/actions/runs/47091894641) 报告探针有未使用的解构变量。已改为显式投影 `path` / `size` / `sha256`，保持原比较字段；没有放宽断言或 lint 规则。修改后的 15 场景在独立 scratch 重放，仍为 11 项拒绝、3 项接受、1 项 EPERM 未验证，输入未变。最新提交 CI 以 PR #10 为准。

结论：**本地预检通过。** 真实本地制品、目录布局、摘要和负向拒绝行为已独立复核；报告范围措辞的一项 P2 已由原实现者修正，并经 L4 回读关闭。没有未关闭的 P0/P1/P2。本结论不代表下载站点发布、客户端迁移、服务器安全隔离或产品验收通过。

## 依据与只读边界

- 只读输入：相邻 `cuse-publication-preflight/` 的报告、脚本、输入副本、下载、六文件发布树和 inventory。
- 固定仓库对象：`E:/ArmBuild/cuse-manifest-relocation`，commit `d4558a66e8321208856ffb4655dc9a5868326f3f`。开始读取 `git status --short` 为空。
- 已阅读根 `CLAUDE.md`、迁移文档 §4.2，确认此阶段只准备本地制品。该文档要求未来服务器公开资源实际下载验真后才切换客户端。
- 全部写入仅在本 L4 目录。未更改输入、仓库文件、index、分支或依赖；没有请求网络、SSH、DNS、真实服务器或执行/解包 ZIP。
- 独立脚本 `probe.mjs` 未 import 实现者 `contract.mjs`。直接从固定 Git commit 提取四份输入字节，对比工作树和 input 副本，然后自行解析原锁、计算四 ZIP 与六文件摘要及目录集合；负向探针另以子进程执行实现者只读 `verify-local.mjs`。

## 独立验真

原锁固定版本 `0.4.8`，清单为 1191 字节，SHA256 `4ad1a28c33f31b5d7522b42f3593e582868733d3de49bd9f2a07d16fb17fd955`。原锁、原清单、候选清单、候选锁的本地副本均与上述 commit 的 Git blob 逐字节相同。本次未联网重新取得原清单，因此来源链根是已固定仓库对象与本地取证副本，不是新做的上游服务身份验证。

自行读取并哈希 `downloads/` 的四个真实 ZIP，随后再读取 `publication-root/` 的四个 ZIP，均与原锁定清单大小和 SHA256 一致：

| 文件 | 字节数 | SHA256 |
|---|---:|---|
| cuse-mcp-v0.4.8-macos-universal.zip | 7461738 | `6b733d50e40fe5d84a36db3caee9661d6c9131dbe8cecd2f3a29ba394de2c47f` |
| cuse-mcp-v0.4.8-windows-x64.zip | 3054701 | `54c45d149cc5d79f6bef839122ccecf0eeb1baa48abb09097398517863a30208` |
| cuse-skill-v0.4.8-macos-universal.zip | 7503129 | `1bfd3f22a189eac9a85902f9d9c4b835c4a10273a7a89d9a0cc26fd108967af8` |
| cuse-skill-v0.4.8-windows-x64.zip | 3096545 | `a0725b4d0505f3b5495a0ae7226429ae8dee4a3b76ae24ff18e3dc16c056ffd0` |

候选清单为 1251 字节，SHA256 `3f288ef2aaae4a914b80cebbf0d548c5b95627ddd1184f4421fe5627d9ee522a`；候选锁作为 `latest.json` 为 269 字节，SHA256 `17647cb0fd6da5d004d8eb6a7de0b751f81d3f9189e194061851255928e32e11`。替换四个已知 URL 后原 JSON 与候选 JSON 深比较完全一致，版本、source commit、ZIP 字节、文件名、大小和摘要不变。

实际布局只有以下六个普通文件，总计 **21,117,633 字节**，目录与批准 URL 路径完全对应；没有额外目录或文件。六个文件当前 `lstat.nlink` 均为 1。

```text
components/cuse/bundles/latest.json
components/cuse/bundles/releases/v0.4.8/manifest.json
components/cuse/bundles/releases/v0.4.8/cuse-mcp-v0.4.8-macos-universal.zip
components/cuse/bundles/releases/v0.4.8/cuse-mcp-v0.4.8-windows-x64.zip
components/cuse/bundles/releases/v0.4.8/cuse-skill-v0.4.8-macos-universal.zip
components/cuse/bundles/releases/v0.4.8/cuse-skill-v0.4.8-windows-x64.zip
```

实现者只读核验器对原发布树退出 0，复述 6 文件 / 21,117,633 字节；探针结束后原树六文件元数据/摘要与 inventory 字节完全未变。

## 自写对抗探针

Node `v24.16.0` 实跑。15 个场景中，11 项应拒绝场景均非零退出；3 项预期接受场景退出 0；1 项因 OS 权限未验证。完整机器结果为 `run/results.json`。

| 场景 | 结果 |
|---|---|
| 原真实发布树 | 接受 |
| 清单 / ZIP / latest 各篡改单字节（3 项） | 全部拒绝 |
| 缺失 ZIP | 拒绝 |
| 额外文件 / 额外空目录（2 项） | 全部拒绝 |
| 原上游锁替换 latest | 拒绝 |
| 原上游清单并同步伪造 inventory size/hash | 拒绝 |
| inventory 路径改为 `../outside.zip` | 拒绝 |
| 预期 release 目录替换成指向根外的 junction | 拒绝 |
| 发布根本身是 junction | 拒绝 |
| 预期 ZIP 文件替换为符号链接 | **未验证：创建链接返回 EPERM** |
| 相同内容的普通硬链接 ZIP | **接受：明确记录的范围限制** |
| scratch 恢复完整内容 | 接受 |

重放（每次传入本 L4 目录下新的、尚不存在的输出目录）：

```powershell
node probe.mjs <scratch>/cuse-publication-preflight-l4/replay-2 <scratch>/cuse-publication-preflight <repository>
```

上述尖括号是路径占位符，请替换为实际绝对路径。把探针放在独立 scratch 的 L4 目录中后运行；输出必须位于探针所在目录下且尚不存在。脚本只在自己的新输出目录内创建复制品、改动、恢复或移除具体探针文件/空目录，不删除已有输出目录。重放时需要当前检出和原取证目录。脚本校验当前提交的四份 JSON 与已审查字节的 SHA256，支持浅克隆。

## 问题与范围

**P0/P1：无。** 实际本地制品满足当前阶段约定。核验器固定预期摘要，不依赖可篡改 inventory 来自证。

**P2（已关闭）：实现者报告应明确静态检查范围。** 初审时 `report.md` 称“无多余文件、链接”，且未说明检查不能提供 TOCTOU 保障。核验器只拒绝符号链接 / junction，允许内容一致的硬链接作为普通文件；对原树此次 `nlink=1` 的观察不能推导成核验器普遍排除所有别名。此外 `lstat → realpath → readFile` 间无原子快照，不能抵抗并发修改或部署后的变动。修正报告即可，不要求为本次一次性只读工具新增发布框架或服务器安全沙箱。

建议将实现者“本地发布目录”中的“六个文件合计…”一段精确替换为：

> 六个普通文件合计 21,117,633 字节，未见多余文件、未知目录、符号链接或 junction；独立 L4 静态复核时，六文件 `nlink` 均为 1。核验器拒绝符号链接/junction，但接受内容与摘要完全一致的普通硬链接；它不提供抗并发换件/TOCTOU 或服务器沙箱保障。此次结果只证明本地读取时的目录与字节符合锁定合同，发布前后仍须按 §4.2 分别验证实际上传/公开下载制品。

原实现者已在“本地发布目录”说明 `nlink=1` 只代表本次复核快照、硬链接按普通文件处理；在“可重放检查”明确不存在检查中/检查后替换及 TOCTOU 保障，不是服务器发布安全沙箱；补充文件 symbolic-link 的 EPERM 未验证结果。L4 已逐段回读，语义满足以上建议，**P2 关闭**。核验器未因此扩大功能或增加部署安全 owner。

未验证：新站点 DNS/HTTPS/GET/HEAD、服务器制品和权限、并发篡改、动态网络超时/取消行为、真实构建安装、桌面功能、Windows 文件符号链接反向场景。本次只静态审查准备脚本的下载来源/上限/错误策略，不把它当成重新执行下载所得的独立网络取证。

探针已改为显式必填 output/input/repository 三个路径参数，不内置本机盘符；固定 commit 校验和仅允许探针所在目录下的新输出约束保持不变。修正后使用新 `run-final/` 重放，结果与首轮一致。结束后停止写入；本报告和探针均保留在独立 L4 目录。
