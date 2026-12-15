#!/usr/bin/env pwsh
# AgenTeam Windows 正式发布构建脚本
# 构建 NSIS 安装包和便携版 ZIP
# 支持 Windows x64

param(
    [switch]$SkipTypeCheck,
    [switch]$SkipPortable,
    [switch]$Candidate,
    [switch]$SkipNpmCi
)

$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false
$BuildSuccess = $false

try {
    $ProjectDir = Split-Path -Parent $MyInvocation.MyCommand.Path
    Set-Location $ProjectDir
    . (Join-Path $ProjectDir 'scripts\windows-build-environment.ps1')

    # 读取版本号
    $TauriConf = Get-Content "src-tauri\tauri.conf.json" -Raw | ConvertFrom-Json
    $Version = $TauriConf.version
    $TauriConfPath = Join-Path $ProjectDir "src-tauri\tauri.conf.json"
    $EnvFile = Join-Path $ProjectDir ".env"

    Write-Host ""
    Write-Host "=========================================" -ForegroundColor Cyan
    Write-Host "  AgenTeam Windows 发布构建" -ForegroundColor Green
    Write-Host "  Version: $Version" -ForegroundColor Blue
    Write-Host "=========================================" -ForegroundColor Cyan
    Write-Host ""

    # ========================================
    # 版本同步检查
    # ========================================
    $PkgJson = Get-Content "package.json" -Raw | ConvertFrom-Json
    $PkgVersion = $PkgJson.version

    $CargoToml = Get-Content "src-tauri\Cargo.toml" -Raw
    $CargoVersionMatch = [regex]::Match($CargoToml, 'version = "([^"]+)"')
    $CargoVersion = if ($CargoVersionMatch.Success) { $CargoVersionMatch.Groups[1].Value } else { "" }

    if ($PkgVersion -ne $Version -or $PkgVersion -ne $CargoVersion) {
        throw "Version mismatch: package=$PkgVersion tauri=$Version cargo=$CargoVersion. Run node scripts/sync-version.js."
    }

    # ========================================
    # 加载环境变量
    # ========================================
    Write-Host "[1/7] 加载环境配置..." -ForegroundColor Blue

    if (-not $Candidate -and (Test-Path $EnvFile)) {
        # 加载 .env (支持行内注释)
        Get-Content $EnvFile | ForEach-Object {
            if ($_ -match '^([^#=]+)=(.*)$') {
                $name = $Matches[1].Trim()
                $value = $Matches[2].Trim()

                # 处理带引号的值（提取引号内的内容，忽略引号外的注释）
                if ($value -match '^"([^"]*)"' -or $value -match "^'([^']*)'") {
                    $value = $Matches[1]
                } else {
                    # 无引号的值，移除行内注释
                    $value = $value -replace '\s+#.*$', ''
                    $value = $value.Trim()
                }

                [Environment]::SetEnvironmentVariable($name, $value, "Process")
            }
        }
        Write-Host "  OK - 已加载 .env" -ForegroundColor Green
    }
    else {
        Write-Host "  警告: .env 文件不存在，将使用默认配置" -ForegroundColor Yellow
    }

    # 检查 Tauri 签名密钥
    $TauriSigningKey = [Environment]::GetEnvironmentVariable("TAURI_SIGNING_PRIVATE_KEY", "Process")
    if (-not $Candidate -and -not $TauriSigningKey) {
        throw 'Provide an AgenTeam updater signing key, or use -Candidate for a separately signed candidate.'
    }
    Write-Host "[2/7] 检查构建依赖..." -ForegroundColor Blue

    function Get-CargoBinPath {
        if ($env:CARGO_HOME) {
            return (Join-Path $env:CARGO_HOME "bin")
        }
        return (Join-Path $env:USERPROFILE ".cargo\bin")
    }

    function Refresh-ProcessPath {
        $cargoBin = Get-CargoBinPath
        $pathValues = @(
            [Environment]::GetEnvironmentVariable("Path", "Process"),
            [Environment]::GetEnvironmentVariable("Path", "Machine"),
            [Environment]::GetEnvironmentVariable("Path", "User"),
            $cargoBin
        )

        $seen = @{}
        $segments = @()
        foreach ($pathValue in $pathValues) {
            if ([string]::IsNullOrWhiteSpace($pathValue)) { continue }
            foreach ($part in ($pathValue -split ';')) {
                $trimmed = $part.Trim()
                if ([string]::IsNullOrWhiteSpace($trimmed)) { continue }
                $key = $trimmed.TrimEnd('\').ToLowerInvariant()
                if (-not $seen.ContainsKey($key)) {
                    $seen[$key] = $true
                    $segments += $trimmed
                }
            }
        }

        $env:Path = ($segments -join ';')
    }

    function Test-Command {
        param([string]$Command, [string]$HelpUrl)
        Refresh-ProcessPath
        & cmd.exe /d /s /c "$Command >NUL 2>NUL"
        if ($LASTEXITCODE -eq 0) {
            return $true
        }
        Write-Host "  X - $Command 未安装" -ForegroundColor Red
        Write-Host "      请安装: $HelpUrl" -ForegroundColor Yellow
        return $false
    }

    Refresh-ProcessPath
    $depOk = $true
    if (-not (Test-Command "rustup --version" "https://rustup.rs")) { $depOk = $false }
    if (-not (Test-Command "npm --version" "https://nodejs.org")) { $depOk = $false }
    if (-not (Test-Command "cmake --version" "https://cmake.org/download/")) { $depOk = $false }

    # Rust toolchain/components/target 必须与 rust-toolchain.toml 和 CI 对齐。
    if ($depOk) {
        try {
            & "$ProjectDir\scripts\ensure_rust_toolchain.ps1" -Targets @("x86_64-pc-windows-msvc")
        } catch {
            Write-Host "  Rust toolchain 准备失败: $_" -ForegroundColor Red
            $depOk = $false
        }
    }

    if ($depOk) {
        if (-not (Test-Command "rustc --version" "https://rustup.rs")) { $depOk = $false }
        if (-not (Test-Command "cargo --version" "https://rustup.rs")) { $depOk = $false }
    }

    if (-not $depOk) {
        throw "请先安装缺失的依赖"
    }

    Initialize-MsvcBuildEnvironment

    # The prepare owner is the only source of target/cache-specific native
    # prerequisites. Check before downloads, npm install, cleanup, or builds.
    Write-Host "  检查原生推理构建依赖..." -ForegroundColor Cyan
    & node "$ProjectDir\scripts\prepare-native-inference.mjs" "x86_64-pc-windows-msvc" --check-prerequisites
    if ($LASTEXITCODE -ne 0) {
        throw "原生推理构建依赖不完整，请按上方提示安装后重试"
    }
    Write-Host "  OK - 原生推理构建依赖检查完成" -ForegroundColor Green
    Write-Host ""

    # Setup and release builds share the same pinned runtime preparation.
    & "$ProjectDir\scripts\download_nodejs.ps1"
    Use-BundledNodeBuildTools -ProjectDir $ProjectDir

    . (Join-Path $ProjectDir 'scripts/git-installer.ps1')
    Get-GitInstaller -ProjectDir $ProjectDir
    $gitInstallerPath = "src-tauri\nsis\Git-Installer.exe"
    Write-Host "  检查 Git installer... " -NoNewline
    if (Test-Path $gitInstallerPath) {
        Write-Host "OK" -ForegroundColor Green
    } else {
        Write-Host "MISSING" -ForegroundColor Red
        Write-Host "    请先运行 .\setup_windows.ps1 下载 Git 安装包" -ForegroundColor Yellow
        $depOk = $false
    }

    # VC++ Runtime DLL (app-local deployment for bundled Node.js + native modules)
    $resDir = "src-tauri\resources"
    $vcDlls = @("vcruntime140.dll", "vcruntime140_1.dll")
    Write-Host "  检查 VC++ Runtime DLL... " -NoNewline
    $allPresent = $true
    foreach ($dll in $vcDlls) {
        if (-not (Test-Path (Join-Path $resDir $dll))) { $allPresent = $false; break }
    }
    if ($allPresent) {
        Write-Host "OK" -ForegroundColor Green
    } else {
        # Auto-extract from system if not present (dev machine always has MSVC)
        $systemDll = "$env:SystemRoot\System32\vcruntime140.dll"
        if (Test-Path $systemDll) {
            if (-not (Test-Path $resDir)) { New-Item -ItemType Directory -Path $resDir -Force | Out-Null }
            foreach ($dll in $vcDlls) {
                $src = "$env:SystemRoot\System32\$dll"
                if (Test-Path $src) {
                    Copy-Item $src (Join-Path $resDir $dll) -Force
                }
            }
            Write-Host "OK (auto-extracted)" -ForegroundColor Green
        } else {
            Write-Host "MISSING" -ForegroundColor Red
            Write-Host "    请先运行 .\setup_windows.ps1 提取 VC++ Runtime DLL" -ForegroundColor Yellow
            $depOk = $false
        }
    }

    if (-not $depOk) {
        throw "缺少构建必需文件，请运行 .\setup_windows.ps1"
    }

    Write-Host "  OK - 依赖检查通过" -ForegroundColor Green
    Write-Host ""

    # package.json/package-lock.json are the dependency authority; node_modules
    # is derived state and may be stale after switching branches. Keep the
    # release build self-contained by letting npm reconcile it before any Node
    # consumer runs unless the caller explicitly already ran a locked `npm ci`
    # and opts in via `-SkipNpmCi` or `AGENTEAM_SKIP_NPM_CI=1`.
    $effectiveSkipNpmCi = $SkipNpmCi -or ($env:AGENTEAM_SKIP_NPM_CI -eq '1')
    if ($effectiveSkipNpmCi) {
        Write-Host "  跳过重复 npm ci（校验已安装的锁定依赖一致性）..." -ForegroundColor Cyan
        $nodeModulesDir = Join-Path $ProjectDir "node_modules"
        $rootLockPath = Join-Path $ProjectDir "package-lock.json"
        $installedLockPath = Join-Path $nodeModulesDir ".package-lock.json"
        if (-not (Test-Path $nodeModulesDir -PathType Container)) {
            throw "SkipNpmCi 请求被拒绝: node_modules 目录不存在，请先执行 npm ci"
        }
        if (-not (Test-Path $rootLockPath -PathType Leaf)) {
            throw "SkipNpmCi 请求被拒绝: package-lock.json 不存在"
        }
        if (-not (Test-Path $installedLockPath -PathType Leaf)) {
            throw "SkipNpmCi 请求被拒绝: node_modules/.package-lock.json 不存在，无法确认依赖已与锁文件同步"
        }
        $lockVerifyScript = @'
const fs = require('node:fs');
const [rootPath, installedPath] = process.argv.slice(1);
const root = JSON.parse(fs.readFileSync(rootPath, 'utf8'));
const installed = JSON.parse(fs.readFileSync(installedPath, 'utf8'));
if (root.lockfileVersion !== installed.lockfileVersion) {
  console.error(`lockfileVersion mismatch: package-lock=${root.lockfileVersion}, node_modules=${installed.lockfileVersion}`);
  process.exit(1);
}
if (root.name !== installed.name || root.version !== installed.version) {
  console.error(`package identity mismatch: package-lock=${root.name}@${root.version}, node_modules=${installed.name}@${installed.version}`);
  process.exit(1);
}
const rootPkgs = root.packages || {};
const installedPkgs = installed.packages || {};
for (const [pkgPath, entry] of Object.entries(rootPkgs)) {
  if (pkgPath === '' || entry.optional) continue;
  const installedEntry = installedPkgs[pkgPath];
  if (!installedEntry) {
    console.error(`missing required package in node_modules/.package-lock.json: ${pkgPath}`);
    process.exit(1);
  }
  if (installedEntry.version !== entry.version) {
    console.error(`version mismatch for ${pkgPath}: expected ${entry.version}, found ${installedEntry.version}`);
    process.exit(1);
  }
  if (entry.integrity && installedEntry.integrity && installedEntry.integrity !== entry.integrity) {
    console.error(`integrity mismatch for ${pkgPath}`);
    process.exit(1);
  }
}
for (const [pkgPath, installedEntry] of Object.entries(installedPkgs)) {
  if (pkgPath === '') continue;
  const rootEntry = rootPkgs[pkgPath];
  if (!rootEntry) {
    console.error(`unexpected extra package in node_modules/.package-lock.json: ${pkgPath}`);
    process.exit(1);
  }
  if (installedEntry.version !== rootEntry.version) {
    console.error(`version mismatch for ${pkgPath}: expected ${rootEntry.version}, found ${installedEntry.version}`);
    process.exit(1);
  }
  if (rootEntry.integrity && installedEntry.integrity && installedEntry.integrity !== rootEntry.integrity) {
    console.error(`integrity mismatch for ${pkgPath}`);
    process.exit(1);
  }
}
'@
        & node -e $lockVerifyScript $rootLockPath $installedLockPath
        if ($LASTEXITCODE -ne 0) {
            throw "SkipNpmCi 请求被拒绝: node_modules/.package-lock.json 与 package-lock.json 不一致，请先重新执行 npm ci"
        }
        Write-Host "  OK - 已验证现有 node_modules 与 package-lock.json 一致（跳过重复 npm ci）" -ForegroundColor Green
        Write-Host ""
    } else {
        Write-Host "  对齐 Node.js 项目依赖..." -ForegroundColor Cyan
        if ($Candidate) {
            & npm ci --no-audit --no-fund
        } else {
            & npm install --no-audit --no-fund
        }
        if ($LASTEXITCODE -ne 0) {
            throw "Node.js 项目依赖安装失败"
        }
        Write-Host "  OK - Node.js 项目依赖已就绪" -ForegroundColor Green
        Write-Host ""
    }

    # ========================================
    # 验证 CSP 配置（不再覆盖）
    # ========================================
    Write-Host "[3/7] 验证 CSP 配置..." -ForegroundColor Blue

    $conf = Get-Content $TauriConfPath -Raw | ConvertFrom-Json
    $currentCsp = $conf.app.security.csp

    # 验证关键 CSP 指令是否存在
    $requiredCspParts = @(
        "http://ipc.localhost",
        "asset:"
    )

    $missingParts = @()
    foreach ($part in $requiredCspParts) {
        if ($currentCsp -notlike "*$part*") {
            $missingParts += $part
        }
    }

    # 特殊验证: connect-src 指令必须包含 http://ipc.localhost (Windows Tauri IPC 关键)
    # connect-src 是管 fetch/XHR/WebSocket 的标准 CSP 指令；Windows Tauri IPC 走
    # Fetch API 打到 http://ipc.localhost，必须由 connect-src 放行。（旧版校验的
    # 是非标准指令 fetch-src——WebKit/WebView2 都忽略它、只在 console 报
    # "Unrecognized"，已从 CSP 移除；真正生效的一直是 connect-src。）
    if ($currentCsp -match "connect-src\s+([^;]+)") {
        $connectSrcDirective = $matches[1]
        if ($connectSrcDirective -notlike "*http://ipc.localhost*") {
            $missingParts += "connect-src 缺少 http://ipc.localhost (Windows 必需)"
        }
    } else {
        $missingParts += "connect-src 指令"
    }

    if ($missingParts.Count -gt 0) {
        Write-Host "  错误: CSP 配置不符合 Windows 要求:" -ForegroundColor Red
        $missingParts | ForEach-Object { Write-Host "    - $_" -ForegroundColor Red }
        Write-Host ""
        Write-Host "  Windows Tauri IPC 需要 connect-src 包含 http://ipc.localhost" -ForegroundColor Yellow
        Write-Host "  请检查 tauri.conf.json 中的 CSP 配置" -ForegroundColor Yellow
        Write-Host ""
        throw "CSP 配置不完整，无法在 Windows 上正常运行"
    } else {
        Write-Host "  OK - CSP 配置完整 (包含 Windows IPC 支持)" -ForegroundColor Green
    }
    Write-Host ""

    # ========================================
    # 清理旧构建（包括缓存的 resources）
    # ========================================
    Write-Host "[准备] 清理旧构建..." -ForegroundColor Blue

    # 清理构建输出目录
    $dirsToClean = @(
        @{ Path = "dist"; Name = "前端构建输出" },
        @{ Path = "src-tauri\target\x86_64-pc-windows-msvc\release\bundle"; Name = "打包输出" },
        @{ Path = "src-tauri\target\x86_64-pc-windows-msvc\release\resources"; Name = "resources 缓存 (CRITICAL)" }
    )

    foreach ($dir in $dirsToClean) {
        if (Test-Path $dir.Path) {
            try {
                Remove-Item -Recurse -Force $dir.Path -ErrorAction Stop
                Write-Host "  已清理: $($dir.Name)" -ForegroundColor Gray
            } catch {
                Write-Host "  警告: 清理 $($dir.Name) 失败: $_" -ForegroundColor Yellow
                Write-Host "  路径: $($dir.Path)" -ForegroundColor Yellow
                # 不抛出异常，继续构建
            }
        }
    }

    Write-Host "  OK - 清理完成（含 resources 缓存）" -ForegroundColor Green
    Write-Host ""

    # ========================================
    # TypeScript 类型检查
    # ========================================
    if (-not $SkipTypeCheck) {
        Write-Host "[4/7] TypeScript 类型检查..." -ForegroundColor Blue
        & npm run typecheck
        if ($LASTEXITCODE -ne 0) {
            throw "TypeScript 检查失败，请修复后重试"
        }
        Write-Host "  OK - TypeScript 检查通过" -ForegroundColor Green
        Write-Host ""
    }
    else {
        Write-Host "[4/7] 跳过 TypeScript 类型检查" -ForegroundColor Yellow
        Write-Host ""
    }

    # ========================================
    # 构建前端和服务端
    # ========================================
    Write-Host "[5/7] 构建前端和服务端..." -ForegroundColor Blue

    # Build assets once; disable only this invocation's Tauri hook.
    $env:NODE_OPTIONS = "--max-old-space-size=4096"
    & npm run build:assets
    if ($LASTEXITCODE -ne 0) { throw "前端和运行时资源构建失败" }
    $buildAssetsConfig = Join-Path ([System.IO.Path]::GetTempPath()) "agenteam-assets-$PID.json"
    $invocationConfig = '{"build":{"beforeBuildCommand":null}}' | ConvertFrom-Json
    if ($Candidate) {
        $invocationConfig | Add-Member -NotePropertyName bundle -NotePropertyValue @{ createUpdaterArtifacts = $false }
    }
    [IO.File]::WriteAllText($buildAssetsConfig, ($invocationConfig | ConvertTo-Json -Depth 4))

    # 填充 tsx-runtime（Plugin Bridge 走绝对路径 --import）—— Windows 当前
    # 仅 x64 构建；将来加 arm64 时把 --cpu 参数化。
    Write-Host "  填充 tsx-runtime (win32-x64)..." -ForegroundColor Cyan
    & npm run build:tsx-runtime -- win32 x64
    if ($LASTEXITCODE -ne 0) { throw "tsx-runtime 填充失败" }
    Write-Host "    OK - tsx-runtime 就绪" -ForegroundColor Green

    # 拷贝 Claude Agent SDK native binary（0.2.113+ 取代 cli.js 分发模式）
    # Windows 默认构建 x64；arm64 需另行处理（本脚本目前仅 x64）
    Write-Host "  拷贝 Claude native binary (win32-x64)..." -ForegroundColor Cyan
    $sdkTriple = "win32-x64"
    node "$ProjectDir\scripts\prepare-cliproxy.mjs" win32-x64
    if ($LASTEXITCODE -ne 0) { throw "CLIProxy 内置资源准备失败" }
    & "$ProjectDir\scripts\ensure_claude_sdk_package.ps1" -Arch x64 -Stage
    Write-Host "    OK - Claude native binary 就绪 ($sdkTriple)" -ForegroundColor Green

    & npm run build:sharp-runtime -- win32 x64
    if ($LASTEXITCODE -ne 0) { throw "sharp Windows 资源准备失败" }

    Write-Host "  OK - 前端和服务端构建完成" -ForegroundColor Green
    Write-Host ""

    # ========================================
    # 构建 Tauri 应用
    # ========================================
    Write-Host "[6/7] 构建 Tauri 应用 (Release)..." -ForegroundColor Blue
    Write-Host "  这可能需要几分钟，请耐心等待..." -ForegroundColor Yellow

    Write-Host "  准备离线文档处理资源..." -ForegroundColor Cyan
    & node "$ProjectDir\scripts\prepare-cuse-bundle.mjs" "x86_64-pc-windows-msvc" --locked
    if ($LASTEXITCODE -ne 0) { throw "Cuse Skill+CLI preparation failed" }
    & node "$ProjectDir\scripts\prepare-native-inference.mjs" "x86_64-pc-windows-msvc"
    if ($LASTEXITCODE -ne 0) { throw "原生推理资源准备失败" }

    & npm run tauri:build:prepared -- --target x86_64-pc-windows-msvc --config src-tauri/tauri.windows.conf.json --config $buildAssetsConfig
    if ($LASTEXITCODE -ne 0) {
        throw "Tauri 构建失败"
    }

    Write-Host "  OK - Tauri 构建完成" -ForegroundColor Green
    Write-Host ""

    # ========================================
    # 创建便携版 ZIP
    # ========================================
    if (-not $SkipPortable) {
        Write-Host "[6.5/7] 创建便携版 ZIP..." -ForegroundColor Blue

        $targetDir = "src-tauri\target\x86_64-pc-windows-msvc\release"
        $nsisDir = "$targetDir\bundle\nsis"
        # Cargo supplies the executable name; Tauri uses AgenTeam for the installer and shortcut.
        $exePath = "$targetDir\AgenTeam.exe"

        if (Test-Path $exePath) {
            $portableDir = Join-Path $targetDir "portable"
            $zipName = "AgenTeam_${Version}_x86_64-portable.zip"
            $zipPath = Join-Path $nsisDir $zipName

            if (Test-Path $portableDir) {
                Remove-Item -Recurse -Force $portableDir
            }
            New-Item -ItemType Directory -Path $portableDir -Force | Out-Null

            Copy-Item $exePath $portableDir -Force

            # Copy VC++ Runtime DLLs for portable version (app-local deployment)
            foreach ($dll in @("vcruntime140.dll", "vcruntime140_1.dll")) {
                $dllSrc = Join-Path "src-tauri\resources" $dll
                if (Test-Path $dllSrc) {
                    Copy-Item $dllSrc $portableDir -Force
                }
            }

            $resourcesSource = Join-Path $targetDir "resources"
            if (Test-Path $resourcesSource) {
                Copy-Item $resourcesSource $portableDir -Recurse -Force
            }

            if (Test-Path $zipPath) {
                Remove-Item -Force $zipPath
            }
            Compress-Archive -Path "$portableDir\*" -DestinationPath $zipPath -Force

            Remove-Item -Recurse -Force $portableDir

            Write-Host "  OK - 便携版 ZIP: $zipName" -ForegroundColor Green
        }
        else {
            Write-Host "  警告: 未找到 agenteam.exe，跳过便携版创建" -ForegroundColor Yellow
        }
        Write-Host ""
    }

    # ========================================
    # 恢复配置
    # ========================================
    Write-Host "[7/7] 恢复开发配置..." -ForegroundColor Blue

    if (Test-Path "$TauriConfPath.bak") {
        Move-Item "$TauriConfPath.bak" $TauriConfPath -Force
        Write-Host "  OK - 配置已恢复" -ForegroundColor Green
    }
    Write-Host ""

    # ========================================
    # 显示构建产物
    # ========================================
    $bundleDir = "src-tauri\target\x86_64-pc-windows-msvc\release\bundle"
    $nsisDir = Join-Path $bundleDir "nsis"

    Write-Host "=========================================" -ForegroundColor Green
    Write-Host "  构建成功!" -ForegroundColor Green
    Write-Host "=========================================" -ForegroundColor Green
    Write-Host ""
    Write-Host "  版本: $Version" -ForegroundColor Cyan
    Write-Host ""
    Write-Host "  构建产物:" -ForegroundColor Blue

    $nsisFiles = Get-ChildItem -Path $nsisDir -Filter "*.exe" -ErrorAction SilentlyContinue
    foreach ($file in $nsisFiles) {
        $size = "{0:N2} MB" -f ($file.Length / 1MB)
        Write-Host "    NSIS: $($file.Name) ($size)" -ForegroundColor Cyan
    }

    $zipFiles = Get-ChildItem -Path $nsisDir -Filter "*portable*.zip" -ErrorAction SilentlyContinue
    foreach ($file in $zipFiles) {
        $size = "{0:N2} MB" -f ($file.Length / 1MB)
        Write-Host "    ZIP:  $($file.Name) ($size)" -ForegroundColor Cyan
    }

    Write-Host ""
    Write-Host "  输出目录:" -ForegroundColor Blue
    Write-Host "    $nsisDir" -ForegroundColor Cyan
    Write-Host ""

    $sigFiles = Get-ChildItem -Path $nsisDir -Filter "*-setup.exe.sig" -ErrorAction SilentlyContinue
    if ($sigFiles) {
        Write-Host "  OK - 自动更新签名已生成" -ForegroundColor Green
    }
    elseif (-not $Candidate) { throw "Missing NSIS updater signature" }

    Write-Host ""
    Write-Host "后续步骤:" -ForegroundColor Blue
    Write-Host "  1. 测试安装包" -ForegroundColor White
    Write-Host "  2. 参阅 specs/guides/build_and_release_guide.md 验签并创建 GitHub Release 草稿" -ForegroundColor White
    Write-Host ""

    $BuildSuccess = $true

} catch {
    Write-Host ""
    Write-Host "=========================================" -ForegroundColor Red
    Write-Host "  构建失败!" -ForegroundColor Red
    Write-Host "=========================================" -ForegroundColor Red
    Write-Host ""
    Write-Host "错误: $_" -ForegroundColor Red
    Write-Host ""
    if ($_.InvocationInfo.PositionMessage) {
        Write-Host "位置: $($_.InvocationInfo.PositionMessage)" -ForegroundColor Yellow
    }
    Write-Host ""

    # 尝试恢复配置
    $TauriConfPath = Join-Path $ProjectDir "src-tauri\tauri.conf.json"
    if (Test-Path "$TauriConfPath.bak") {
        Move-Item "$TauriConfPath.bak" $TauriConfPath -Force
        Write-Host "已恢复 tauri.conf.json" -ForegroundColor Yellow
    }
} finally {
    if ($buildAssetsConfig -and (Test-Path $buildAssetsConfig)) { Remove-Item $buildAssetsConfig -Force }
}

if (-not $BuildSuccess) { exit 1 }
