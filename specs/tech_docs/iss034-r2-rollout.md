# ISS-034 Wave 2 · 下载分发验收与回滚

## 待发布对象

以下均为拟用的 R2 对象键，未上传。发布域名为 `download.agenteamhub.com`。本次没有切换任何资源地址。

| 对象键 | 字节 | SHA-256 |
| --- | ---: | --- |
| `components/browser/159.0.8154.6/mac-arm64/chrome-mac-arm64.zip` | 201252789 | `43609676a41e29d1c7667935eb914a422eca98b2e49dcbfd6f3e9794202de12a` |
| `components/browser/159.0.8154.6/mac-x64/chrome-mac-x64.zip` | 212536310 | `6864109aa423785d5d5d52fd06bc1138e02b002fcd400955a2011358c5a8321f` |
| `components/browser/159.0.8154.6/win64/chrome-win64.zip` | 217364368 | `3e2514fddb71f6727e2079369e03a6a4e105adcb28f05a6bfd875b782bddc431` |
| `components/browser/159.0.8154.6/linux64/chrome-linux64.zip` | 208987836 | `370601106c1b5619aae5f06f7a3fdc60836486135934779461e2a208d777f596` |
| `components/browser/159.0.8154.6/linux-arm64/chrome-linux-arm64.zip` | 207644679 | `4a9ea5f9422e268fff9df19908365b6d1e92da154607d0f90c7138cf6c42ce38` |
| `components/webview2/8d44f412d5e751fa5b8c894c4454897f575a9be2872d6a50a50df41bf9639309/MicrosoftEdgeWebview2Setup.exe` | 2001120 | `8d44f412d5e751fa5b8c894c4454897f575a9be2872d6a50a50df41bf9639309` |

1. 浏览器逐项读取 `src/shared/managed-browser-runtime.json` 的 `officialArtifacts.*.url`，按表核对版本、字节数、SHA-256。不得解压重打包。Windows 首批只发布 win64。
2. WebView2 来自 `https://go.microsoft.com/fwlink/p/?LinkId=2124703`，本次实际落点为 `https://msedge.sf.dl.delivery.mp.microsoft.com/filestreamingservice/files/4bc20d94-f9f6-4fe1-bc75-0d3a6987e74e/MicrosoftEdgeWebview2Setup.exe`。已核对 Authenticode 为 Valid，签名者 Microsoft Corporation。短链会变，若内容不同须重新审核并按新摘要另建键。此文件仅为引导器，后续仍需微软网络。离线交付须单独取得对应架构的 Evergreen Standalone Installer 并核验签名、发布许可和摘要。
3. 有分发授权后，运维使用 R2 管理端按键上传，禁止覆盖已有对象。禁用内容转换或压缩。为文件设置准确 Content-Length、强 ETag，保留 Range 和 If-Range 请求头。不要经业务 API 转发。
4. 在大陆直连和企业代理路径分别执行以下检查。将 `$url` 指向已上传对象的完整 HTTPS 地址，`$tag` 保留响应头的双引号，`$size` 取表中字节数。先在隔离空目录运行。

```powershell
curl.exe -fsS -D headers.txt -o artifact.bin "$url"
Get-FileHash artifact.bin -Algorithm SHA256
curl.exe -sS -D - -o NUL -H "Range: bytes=1024-" -H "If-Range: $tag" "$url"
curl.exe -sS -D - -o NUL -H "Range: bytes=1024-" -H 'If-Range: "obsolete"' "$url"
curl.exe -sS -D - -o NUL -H "Range: bytes=$size-" "$url"
```

5. 必须依次得到 200 且摘要一致、206 且起点 1024 和总长正确、200 整包、416 且 `Content-Range: bytes */总长`。WebView2 另验 `Get-AuthenticodeSignature artifact.bin`（先将文件命名为对应的 .exe）。再做中断、退出、重开与篡改复验。
6. 全通过后另提 PR 同步修改浏览器清单、build.rs 与 browser_resource.rs 的精确域名及路径白名单。WebView2 单独改 NSIS 下载、摘要和 WinVerifyTrust 验证，任一失败禁止执行。回滚时还原官方源及对应白名单，保留已发布键供旧客户端使用。

## 续传与 CLIProxy 验收

- 资源按预期摘要隔离，更新器按现有 scope/target 隔离。元数据只存完整 URL 的 SHA-256，避免将签名查询串落盘。更换地址或验证器失效时重下。稳定版缺预置摘要时，以完整包 SHA-256 生成缓存身份，并强制 Minisign 校验。
- 无活动账号时在构造 Manager 前结束。核对新装无解压、无旧进程、无更新轮询、退出不等待。使用合成候选账号和凭据验证只读，确认活动账号可沿原路径恢复。官方 agy CLI 的 system-cli 投影由 runtimeProviderProjection.test.ts 锁定。
- 安装资源与签名审批仍由 prepare-cliproxy.mjs 和 build_cliproxy.rs 负责。回滚只需撤回启动门控，保留组件包、原账号目录和凭据。发版前另在无历史状态的 Windows 虚拟机抓取启动和退出事件并观察超过 15 分钟，核对无组件请求。勿在运行中的客户端上覆盖安装。
