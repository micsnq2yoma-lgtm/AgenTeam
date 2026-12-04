# Publish the Managed Codex runtime bundle to the self-hosted download site.
# This is intentionally separate from publish_windows.ps1: App releases do not
# upload runtime resources.

param(
    [string]$Platforms = "",
    [string]$OutDir = "",
    [switch]$ForceRepublish,
    [switch]$Yes,
    [switch]$NoVerify
)

$ErrorActionPreference = "Stop"

$ProjectDir = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $ProjectDir

$EnvFile = Join-Path $ProjectDir ".env"
$RuntimeLockFile = Join-Path $ProjectDir "src\shared\managed-codex-runtime.json"
$DownloadBaseUrl = "https://download.agenteamhub.com"
if (-not $OutDir) {
    $OutDir = Join-Path $ProjectDir "dist\managed-codex"
}
elseif (-not [System.IO.Path]::IsPathRooted($OutDir)) {
    $OutDir = Join-Path $ProjectDir $OutDir
}

function Read-RuntimeLock {
    if (-not (Test-Path -LiteralPath $RuntimeLockFile)) {
        throw "Managed Codex runtime lock not found: $RuntimeLockFile"
    }
    $lock = Get-Content -LiteralPath $RuntimeLockFile -Raw | ConvertFrom-Json
    $versionProperty = $lock.PSObject.Properties['version']
    if (-not $versionProperty -or -not ($versionProperty.Value -is [string])) {
        throw "Managed Codex runtime lock requires a string version: $RuntimeLockFile"
    }
    $version = [string]$versionProperty.Value
    if ($version.Trim() -ne $version -or $version -notmatch '^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$') {
        throw "Managed Codex runtime lock requires a canonical semver version: $RuntimeLockFile"
    }
    return @{ Version = $version; RuntimeSet = "codex-$version" }
}

function Assert-RuntimeSetSlug {
    param([string]$Value)
    if ($Value -notmatch '^codex-[0-9A-Za-z._-]+$') {
        throw "Invalid runtime set '$Value'. Expected codex-[0-9A-Za-z._-]+."
    }
}

function Load-DotEnv {
    if (-not (Test-Path $EnvFile)) {
        throw ".env file not found"
    }
    Get-Content $EnvFile | ForEach-Object {
        if ($_ -match '^([^#=]+)=(.*)$') {
            $name = $Matches[1].Trim()
            $value = $Matches[2].Trim()
            if ($value -match '^"([^"]*)"' -or $value -match "^'([^']*)'") {
                $value = $Matches[1]
            }
            else {
                $value = ($value -replace '\s+#.*$', '').Trim()
            }
            [Environment]::SetEnvironmentVariable($name, $value, "Process")
        }
    }
}

$runtimeLock = Read-RuntimeLock
$RuntimeSet = $runtimeLock.RuntimeSet
$CodexVersion = $runtimeLock.Version
Assert-RuntimeSetSlug $RuntimeSet

$RuntimeDir = Join-Path (Join-Path $OutDir "sets") $RuntimeSet
$RemotePrefix = "components/codex/runtime-sets/$RuntimeSet"
$PublicBaseUrl = "$DownloadBaseUrl/$RemotePrefix"

Write-Host ""
Write-Host "Managed Codex Runtime publish" -ForegroundColor Green
Write-Host "  Runtime set:  $RuntimeSet" -ForegroundColor Cyan
Write-Host "  Codex runtime: $CodexVersion" -ForegroundColor Cyan
Write-Host ""

Write-Host "[1/4] Load config..." -ForegroundColor Blue
Load-DotEnv
# Upload target: see scripts/download-site-publish.mjs (AGENTEAM_DOWNLOAD_SSH[_KEY], AGENTEAM_DOWNLOAD_ROOT).
if (-not $env:AGENTEAM_DOWNLOAD_SSH) {
    throw "Missing AGENTEAM_DOWNLOAD_SSH in .env"
}
Write-Host "[OK] Download site config loaded" -ForegroundColor Green

Write-Host "[2/4] Check dependencies..." -ForegroundColor Blue
$ssh = Get-Command ssh -ErrorAction SilentlyContinue
if (-not $ssh) {
    throw "ssh not found"
}
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
    throw "node not found"
}
Write-Host "[OK] Dependencies ready" -ForegroundColor Green

Write-Host "[3/4] Package runtime..." -ForegroundColor Blue
$packageArgs = @(
    (Join-Path $ProjectDir "scripts\package-managed-codex-runtime.mjs"),
    "--out", $OutDir
)
if ($Platforms) {
    $packageArgs += @("--platforms", $Platforms)
}
& node @packageArgs
if ($LASTEXITCODE -ne 0) {
    throw "Managed Codex runtime packaging failed"
}

if (-not (Test-Path $RuntimeDir)) {
    throw "Runtime directory not found: $RuntimeDir"
}

$manifests = @(Get-ChildItem -Path $RuntimeDir -Filter "manifest-v1.json" -File -Recurse -ErrorAction SilentlyContinue)
$manifestSigs = @(Get-ChildItem -Path $RuntimeDir -Filter "manifest-v1.json.sig" -File -Recurse -ErrorAction SilentlyContinue)
$artifacts = @(Get-ChildItem -Path $RuntimeDir -Filter "*.zip" -File -Recurse -ErrorAction SilentlyContinue | Where-Object { $_.FullName -like "*\artifacts\*" })
if ($manifests.Count -eq 0 -or $manifestSigs.Count -eq 0 -or $artifacts.Count -eq 0) {
    throw "Runtime artifacts are incomplete. manifests=$($manifests.Count), manifestSigs=$($manifestSigs.Count), artifacts=$($artifacts.Count)"
}

foreach ($manifestFile in ($manifests | Sort-Object FullName)) {
    $relative = $manifestFile.FullName.Substring($RuntimeDir.Length).TrimStart([char[]]@('\', '/')) -replace '\\', '/'
    $platform = Split-Path -Leaf (Split-Path -Parent $manifestFile.FullName)
    $manifest = Get-Content $manifestFile.FullName -Raw | ConvertFrom-Json
    if ($manifest.runtimeSet -ne $RuntimeSet) {
        throw "$relative runtimeSet mismatch"
    }
    if ($manifest.codexVersion -ne $CodexVersion) {
        throw "$relative codexVersion mismatch"
    }
    if ($manifest.platform -and $manifest.platform -ne $platform) {
        throw "$relative platform mismatch"
    }
    $sigPath = "$($manifestFile.FullName).sig"
    if (-not (Test-Path $sigPath) -or -not ((Get-Content $sigPath -Raw).Trim())) {
        throw "$relative missing manifest signature"
    }
    $artifactProperty = $manifest.artifacts.PSObject.Properties[$platform]
    $artifact = if ($artifactProperty) { $artifactProperty.Value } else { $null }
    if (-not $artifact) {
        throw "$relative missing artifact for $platform"
    }
    $expectedUrlPrefix = "$PublicBaseUrl/$platform/artifacts/"
    if (-not $artifact.url -or -not $artifact.url.StartsWith($expectedUrlPrefix)) {
        throw "$relative artifact URL must start with $expectedUrlPrefix"
    }
    $artifactName = Split-Path ([Uri]$artifact.url).AbsolutePath -Leaf
    $artifactPath = Join-Path (Join-Path (Split-Path -Parent $manifestFile.FullName) "artifacts") $artifactName
    if (-not (Test-Path $artifactPath)) {
        throw "$relative missing local artifact $artifactName"
    }
    if (-not (Test-Path "$artifactPath.sha256")) {
        throw "$relative missing local artifact sha256"
    }
    if (-not $artifact.signature) {
        throw "$relative missing artifact signature"
    }
}

if (-not $ForceRepublish) {
    $existing = @()
    foreach ($manifest in $manifests) {
        $relative = $manifest.FullName.Substring($RuntimeDir.Length).TrimStart([char[]]@('\', '/')) -replace '\\', '/'
        $url = "$PublicBaseUrl/$relative"
        try {
            $response = Invoke-WebRequest -Uri $url -Method Head -UseBasicParsing -ErrorAction Stop
            if ($response.StatusCode -eq 200) {
                $existing += $url
            }
        }
        catch {
            if (-not $_.Exception.Response) {
                throw "Cannot determine whether remote manifest exists: $url"
            }
            if ([int]$_.Exception.Response.StatusCode -ne 404) {
                throw "Cannot determine whether remote manifest exists: $url (HTTP $([int]$_.Exception.Response.StatusCode))"
            }
        }
    }
    if ($existing.Count -gt 0) {
        Write-Host "[X] Remote runtime set already has these manifests:" -ForegroundColor Red
        $existing | ForEach-Object { Write-Host "  $_" }
        throw "Use -ForceRepublish to overwrite the same runtime set/platform path."
    }
}

Write-Host ""
Write-Host "Files to upload:" -ForegroundColor Cyan
Get-ChildItem -Path $RuntimeDir -File -Recurse | Sort-Object FullName | ForEach-Object {
    $relative = $_.FullName.Substring($RuntimeDir.Length).TrimStart([char[]]@('\', '/')) -replace '\\', '/'
    Write-Host "  $relative"
}
Write-Host "Target: $PublicBaseUrl/" -ForegroundColor Cyan
Write-Host ""

if (-not $Yes) {
    $confirm = Read-Host "Upload? (Y/n)"
    if ($confirm -match '^[Nn]$') {
        throw "Publish cancelled"
    }
}

Write-Host "[4/4] Upload and verify public bytes..." -ForegroundColor Blue
$uploadArgs = @((Join-Path $ProjectDir "scripts\download-site-publish.mjs"), $RuntimeDir, $RemotePrefix)
if ($ForceRepublish) {
    $uploadArgs += "--force"
}
if ($NoVerify) {
    $uploadArgs += "--no-verify"
}
& node @uploadArgs
if ($LASTEXITCODE -ne 0) {
    throw "Download site upload failed"
}
Write-Host "[OK] Runtime uploaded" -ForegroundColor Green

Write-Host ""
Write-Host "Managed Codex runtime publish complete" -ForegroundColor Green
Write-Host "Manifest URLs:" -ForegroundColor Cyan
$manifests | Sort-Object FullName | ForEach-Object {
    $relative = $_.FullName.Substring($RuntimeDir.Length).TrimStart([char[]]@('\', '/')) -replace '\\', '/'
    Write-Host "  $PublicBaseUrl/$relative"
}
