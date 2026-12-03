# Cuse v0.4.8 本地发布制品

目标 feed 为 `https://download.agenteamhub.com/components/cuse/bundles`。四个原始 ZIP 已从锁定的上游 URL 下载，实际 size/SHA256 均与原清单一致；此处提交的是公开制品 inventory 和复核源码，ZIP 仅保存在本机取证目录，没有提交到 Git 或上传服务器。

这是离线清单重定位之后的本地制品预检。重定位工具仍不联网、不处理 ZIP；本次单独取得实际 ZIP 字节，不改变构建下载脚本或客户端生效配置。

## 六文件布局

```text
publication-root/
  components/cuse/bundles/
    latest.json
    releases/v0.4.8/
      manifest.json
      cuse-mcp-v0.4.8-macos-universal.zip
      cuse-mcp-v0.4.8-windows-x64.zip
      cuse-skill-v0.4.8-macos-universal.zip
      cuse-skill-v0.4.8-windows-x64.zip
```

四个 ZIP 共 21,116,113 字节；加上 1251 字节的候选清单与 269 字节的候选锁，共 **21,117,633 字节**。完整相对路径、size/SHA256、源与目标 URL 见 [publication-inventory.json](publication-inventory.json)。

- `manifest.json` 是本目录[候选清单](manifest.json)的精确字节，只有四个下载 URL 相对原清单改变。
- `latest.json` 是 [cuse-release-lock.candidate.json](cuse-release-lock.candidate.json) 的精确字节；不是上游浮动 latest 的副本。
- ZIP 的版本、文件名、内容、size/SHA256 均保持不变。未解包或执行其中的程序，因此本次不证明 MCP/Skill 功能或平台运行兼容性。
- inventory、报告、源码及原始取证副本不属于公开下载目录。

## 只读重放

从仓库根目录运行，第一项替换为六文件布局的本地根目录：

```text
node specs/handoff/upstream_cdn_migration/acceptance/cuse-publication/verify-local.mjs "<local-publication-root>" specs/handoff/upstream_cdn_migration/cuse/v0.4.8/publication-inventory.json
```

省略第二项时使用本仓库的公开 inventory。未提供发布根目录时，工具会打印用法和本地六文件目录的来源并退出。

核验器只读本地文件，不联网、不修复、不解包、不执行。它以源码固定的路径和摘要核对精确六文件集合，不能靠修改 inventory 让篡改文件通过。失败退出码非零；只有完整检查通过才表示读取当时符合锁定内容。

核验器拒绝符号链接/junction，接受内容一致的普通硬链接。本次独立检查时六文件 `nlink` 均为 1。检查不是原子快照，不保证检查后或并发期间文件不被替换，也不是服务器安全沙箱；实际部署仍须使用上传者不可改写的 staging、单一推广步骤及部署前后验真。Windows 文件符号链接反向场景因创建返回 EPERM，记为未验证；目录 junction 反向场景已验证。

本次下载的 120 秒总时限、20 秒空闲时限和最多两个并发请求，仅用于一次性上游取证；没有修改仓库构建下载的 30 分钟 / 5 次尝试合同。失败尝试可能留下 partial 或不完整目录，文件存在不等于预检成功。

## 发布顺序与未验证项

按[迁移方案 §4.2](../../../upstream_cdn_migration.md#42-顺序先服务器后客户端)，未来取得部署授权后，先把四个原 ZIP 和重定位清单放入隔离 staging 并逐字节核验，资源齐备后再发布 latest 指针。新站点必须实际 GET 下载六文件并核对 size/SHA256；HEAD 成功不等于字节验证。通过后才进入单独的静态 FEED/生效锁切换与构建验收。

当前 DNS、HTTPS、站点缓存、公开 GET/HEAD、服务器权限/原子推广/回滚、从新站点实跑 prepare、客户端构建安装均 **未验证**。没有 DNS/服务器变更、上传、部署、密钥生成、签名根更换或 main 合并。本地制品就绪不代表 L1 整线完成；L3 先合、L1 后合的顺序保持不变。

独立验收与具体探针见 [L4 报告](../../acceptance/cuse-publication.md)；整体检查及 CI 见 [交付报告](../../delivery.md)。
