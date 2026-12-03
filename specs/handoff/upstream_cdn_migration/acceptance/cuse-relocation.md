# L4 独立验收：Cuse v0.4.8 清单离线准备

> 以下保留独立验收当时的状态与候选指纹。后续正式提交和 CI 以[交付报告](../delivery.md)为准；发布副本只将本机用户目录替换为占位路径。

## 结论与范围

**通过本次离线准备子阶段的独立验收，未发现需要退回修改的实现缺陷。** 结论只覆盖清单重定位工具、四份来源/候选 JSON、对应测试接线与文档；不等于 L1 下载迁移整线完成，也不是合并、DNS、部署或发布授权。

审查对象为 `dev/cuse-manifest-relocation` 基于 `13f65266f6e619a0a934ffa08ddda075f2b0c7d4` 的 14 个显式暂存文件。审查期间没有修改原仓库的 tracked 文件、索引、分支、依赖或生产配置。实际执行环境为 Windows、Node v24.16.0。审查者只在独立 scratch 目录写报告、探针、日志和隔离检出。

用户已确定目标 feed 为 `https://download.agenteamhub.com/components/cuse/bundles`。四个 `mcp/skill × macos-universal/windows-x64` URL 重定位，未改变清单中其他字段的语义；客户端仍只消费 Skill。ZIP 本身未读取、下载、写入、重新压缩或验证。当前 active lock、prepare FEED、组件签名公钥、签名校验实现与 Tauri 配置相对固定基线没有改动。

正式 CI 尚未运行，由主 Agent 推送后补充准确提交及运行链接。完整本地 build-scripts 未全部通过，不能用本次相关测试通过替代。交付报告中的“动态基线进行中 / L4 未运行”等状态需要主 Agent 根据已完成证据更新后再推送；此为交付元数据收尾，不是本阶段代码缺陷。

## 逐项验收

| 项目 | 结果 | 独立证据及限制 |
|---|---|---|
| 旧锁授权来源字节 | 通过 | index 原 manifest 为 1191 字节、SHA256 `4ad1a28c33f31b5d7522b42f3593e582868733d3de49bd9f2a07d16fb17fd955`，与原锁吻合；改 source commit、ZIP size/hash/URL 或只增加换行均被旧锁拒绝 |
| 只有四个 URL 变化 | 通过 | 递归比较完整 JSON，差异路径恰好为四个 package descriptor 的 `url`；版本、source commit、其余字段、ZIP 文件名/size/SHA256 完全保持 |
| 确切输出摘要 | 通过 | index 候选为 1251 字节、SHA256 `3f288ef2aaae4a914b80cebbf0d548c5b95627ddd1184f4421fe5627d9ee522a`；直接调用与 CLI 输出均逐字节等于入库候选，候选锁按同一字节计算 |
| Git / Windows 字节保真 | 通过 | 四份 JSON 的工作树、index、`git -c core.autocrlf=true checkout-index` 独立导出完全一致；cached `text` 属性为 unset；两份 manifest 与各自锁同时匹配 |
| 严格来源结构及描述符 | 通过 | 新增/缺失 package 或字段、非 v0.4.8、错误平台/文件名、编码穿越、fragment、非整数 size、非字符串 SHA256，即使配给与改后字节匹配的锁也被拒绝 |
| 目标地址拒绝规则 | 通过 | HTTP、userinfo、显式端口、query/fragment、尾斜杠、空白/控制符、点段、编码/双重编码、反斜杠、重复斜杠、尾点主机及大小写规范化歧义均拒绝；工具参数不进入运行时配置 |
| 原有输出不覆盖 | 通过 | 已有目录、已有文件再次运行失败且原内容保留；输出父目录不存在时不创建父目录；输入失败无 staging |
| 普通错误清理 | 通过 | 注入第二文件写入失败、读回字节损坏，均删除本次新 staging，保留输入与旁边 sentinel；不声称能对进程强杀提供事务保证 |
| 无联网、无 ZIP 操作 | 通过（此次代码路径） | 静态导入仅 Node 内置模块；直接 staging 动态拦截读写，仅两份输入及两份新输出；fetch 调用设为失败，路径仍完成。不是服务器资源验收 |
| 不切换 active 配置 | 通过 | 探针核验 active lock、prepare 脚本和组件公钥与固定基线、HEAD、执行前后均一致；额外 `git diff` 核验签名校验实现和 Tauri 配置为空 |
| CI 接线 | 通过（静态） | `test:build-scripts` 显式包含 relocation 测试，Test workflow 调用该命令，`dev/**` 分支触发；不等于已完成 CI |
| 文档及链接 | 通过 | 阅读全部暂存 diff；来源 authority、候选与生效配置区别、先服务器后客户端、L3 先合 L1 后合、未部署边界明确；本次文档相对链接均存在，既有 doc checker 通过 |
| 类型与 lint | 通过 | typecheck、无缓存 ESLint、depcruise、文档检查均独立复跑成功，未修改规则或共享依赖 |
| 正式 CI、Linux/macOS 原生、真实构建下载 | 未验证 | 后续对应阶段执行；本次准备脚本相关测试含一项 Windows 平台条件跳过 |
| DNS / 下载站点 / ZIP 公网字节 / 签名根迁移 / 桌面流程 | 未验证 | 没有执行、没有权限扩大，也未把站点可用性写为通过 |

## 实际命令与结果

以下除特别说明外，均由本 L4 在候选工作树独立执行，退出码为 0；日志存放在本机 `workspace/cuse-relocation-l4/`。

```text
node --version
v24.16.0

node --test scripts/relocate-cuse-manifest.test.mjs scripts/prepare-cuse-bundle.test.mjs
tests 79 / pass 78 / fail 0 / skipped 1
```

跳过项为既有 `Mac executable permissions are repaired`，Windows 无法证明 macOS 执行权限修复。未添加跳过、禁用或修改该测试。

```text
npm run typecheck
pretypecheck 的协议与三份 patch --check 成功；tsc --noEmit 成功

node node_modules/eslint/bin/eslint.js . --no-cache --max-warnings=0
exit 0；baseline-browser-mapping 输出数据旧提示，未改依赖

npm run lint:deps
0 errors / 17 no-orphans warnings；2403 modules / 9531 dependencies

npm run verify:agent-docs
4 tests passed；42 routed docs 存在；61 documents 的 local links checked

git diff --cached --check
无输出

git diff --name-only
无输出

git diff 13f65266f6e619a0a934ffa08ddda075f2b0c7d4 -- scripts/prepare-cuse-bundle.mjs scripts/cuse-release-lock.json src-tauri/upstream-resources.pub src-tauri/src/resource_signature_core.rs src-tauri/tauri.conf.json
无输出
```

### 独立对抗探针

`probe.mjs` 不依赖本机固定路径，明确审查上述 14 个文件，适用于已暂存候选和干净的提交后检出；不会依赖非空 `git diff --cached`。输出目录必须使用独立 scratch。检出需包含固定基线提交（浅克隆缺该对象时应先获取该基线），并且 tracked 工作树应与 index 相同。

```sh
node probe.mjs --repo <candidate-checkout> --output <scratch-directory>
```

最终版本在原暂存候选运行：**11 tests / 11 pass / 0 fail / 0 skip**。另通过 `clean-replay.mjs` 将真实基线本地共享克隆到 scratch，再把这 14 份 index 字节复制、显式暂存并提交为一次性本地 fixture；没有连接远程、没有改原仓库、没有推送。隔离提交 `a4bbc0c7d33de175bcd9b56624c99fedaf2532f1` 的 cached diff 为空，最终版本再运行：**11 tests / 11 pass / 0 fail / 0 skip**，运行后检出仍干净。这是验证探针提交后可重放的测试 fixture，不是产品交付提交。

探针本身审查时曾发现依赖暂存差异列表的问题，已修复为固定文件清单，并完成上述干净检出验证。此问题没有出现在产品重定位工具中。

原候选执行命令的 repo 为 `E:/ArmBuild/cuse-manifest-relocation`；报告/源码/日志根为 `<agent-workspace>/workspace/cuse-relocation-l4/`。隔离重放根为其下 `clean-replay-L7CNBn/`。这些路径仅作本机证据，不是源码默认路径。

## 固定候选指纹

下表均对 Git index blob 的原始字节计算，记录本次冻结 14 文件候选，不是磁盘 CRLF 文本的摘要。主 Agent 后续收录本报告、更新交付状态时，文档摘要会变化；重定位脚本与四份 JSON 的结论须保持绑定或重新验收。

| 文件 | 字节 | SHA256 |
|---|---:|---|
| `.gitattributes` | 844 | `240d7363fd3d482f4ac101df980b466af756509e32de126335ee64afa2b62ae6` |
| `package.json` | 12135 | `cc4c1e3d00178b342714d01866131a4cd145758f0a531b9eacc7feaf293dc814` |
| `scripts/fixtures/cuse-v0.4.8/cuse-release-lock.original.json` | 254 | `29a0ed4332df1ebbaba12764cc9e3ee2eb4767f83be4cee21b6aa65cb5eeb1d7` |
| `scripts/fixtures/cuse-v0.4.8/manifest.original.json` | 1191 | `4ad1a28c33f31b5d7522b42f3593e582868733d3de49bd9f2a07d16fb17fd955` |
| `scripts/relocate-cuse-manifest.mjs` | 7872 | `4ebfaac5935b8dbfa1f6c4c8d67dbb3b0ee458ee5a538527d881356eec8d8c06` |
| `scripts/relocate-cuse-manifest.test.mjs` | 15269 | `12438e2257ff1eb6b1afff33358fa56e3a43ca43523215f7602ba8fb8634cfdd` |
| `specs/handoff/PARALLEL_KICKOFF.md` | 5615 | `3dbecf1553ddfd4ba5f73a3fff5dced51205dee2c031daa05767516a65c2358b` |
| `specs/handoff/README.md` | 4862 | `8ebda886ff9ce453edee68909e3814d50b516d206a0658fa0ed98f65d1dbf24e` |
| `specs/handoff/upstream_cdn_migration.md` | 18488 | `b3893d4a165512c79183614b83e34c2e4ef01e9fbec9da51e900b4f6068ef788` |
| `specs/handoff/upstream_cdn_migration/cuse/v0.4.8/cuse-release-lock.candidate.json` | 269 | `17647cb0fd6da5d004d8eb6a7de0b751f81d3f9189e194061851255928e32e11` |
| `specs/handoff/upstream_cdn_migration/cuse/v0.4.8/manifest.json` | 1251 | `3f288ef2aaae4a914b80cebbf0d548c5b95627ddd1184f4421fe5627d9ee522a` |
| `specs/handoff/upstream_cdn_migration/delivery.md` | 7615 | `1ef7c8f3bf6f4190d52bdfc7d40a5a5def4b3c2ce1331bd1d85be16725c6ffe8` |
| `specs/tech_docs/build_resource_preparation.md` | 24209 | `813d01cf923d7356361337dee602355992f7dd5cb5505e7eeb0c00c7fd6bf623` |
| `specs/tech_docs/cuse_bundle.md` | 9556 | `cbf33e33e3186ff666c2511d0d2cf9f9d16a63cf7ba4977d142aa459fd8f01ed` |

## 其余失败与未覆盖项

以下是主 Agent / 开发者提供、由本 L4 读取日志的证据，不冒充本 L4 重新运行：完整 `test:build-scripts` 为 362 项，308 通过、7 失败、47 条件跳过。独立导出的 HEAD 基线对目标失败复跑，复现 browser-runtime Windows `E:\E:\...` 路径错误、macOS restore 两项及父项 Bash EOF、document-processing-resource-cache 两项；候选及基线的 build-assets 成功路径单独运行均通过（约 10.77 / 10.88 秒），但完整套件中曾 30 秒超时，原因仍未确定。不能据“文件未改”或单跑成功宣称完整套件通过。没有为通过而放宽断言、改超时、禁用测试或 suppress lint。

未运行全量 unit/dom/integration、Rust / Clippy、原生 Cuse CLI smoke、桌面流程、目标网站或新签名根迁移；本阶段没有相应产品代码变化。本 L4 没有使用或生成任何签名私钥、服务器/R2/阿里云凭据、用户音频或 token；未修改网络配置、生产机或当前运行的客户端。整体顺序仍是 L3 先合、L1 后合，每次合并和部署单独授权。
