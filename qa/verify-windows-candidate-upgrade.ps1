# Exercise NSIS and its registry writes only inside the disposable release runner.
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows' -or $env:GITHUB_REPOSITORY -ne 'micsnq2yoma-lgtm/AgenTeam') {
    throw 'This install test requires the disposable AgenTeam release runner.'
}

$version = (Get-Content -Raw package.json | ConvertFrom-Json).version
$feedUrl = if ($env:AGENTEAM_RELEASE_FEED_URL) { $env:AGENTEAM_RELEASE_FEED_URL } else { 'https://download.agenteamhub.com/releases/latest.json' }
$feed = Invoke-RestMethod -Uri $feedUrl
if ($feed.version -notmatch '^(\d+\.\d+\.\d+)$') { throw "Invalid public version in release feed: $($feed.version)" }
$baseline = $Matches[1]
if ([version]$baseline -eq [version]$version) {
    Write-Host "Latest already points to $version. Clean-install coverage applies."
    return
}
if ([version]$baseline -gt [version]$version) { throw "Cannot upgrade $baseline to $version" }

$baselineName = "AgenTeam_${baseline}_x64-setup.exe"
$winPlatform = $feed.platforms.'windows-x86_64'
if (!$winPlatform -or !$winPlatform.url -or $winPlatform.url -notmatch '^https://' -or !$winPlatform.url.EndsWith("/$baselineName")) {
    throw 'Missing official Windows release URL in latest.json'
}
$oldPackage = Join-Path $env:RUNNER_TEMP $baselineName
Invoke-WebRequest -Uri $winPlatform.url -OutFile $oldPackage
if ($winPlatform.signature) {
    $tauriConfig = Get-Content -Raw -LiteralPath 'src-tauri/tauri.conf.json' | ConvertFrom-Json
    $sigPath = "$oldPackage.sig"
    [System.IO.File]::WriteAllText($sigPath, $winPlatform.signature, [System.Text.UTF8Encoding]::new($false))
    $verifyScript = @"
import { readFile } from 'node:fs/promises';
import { verifyInstaller } from './scripts/agenteam-release.mjs';
const sig = await readFile(process.argv[1], 'utf8');
await verifyInstaller(process.argv[2], sig, process.argv[3]);
"@
    & node --input-type=module -e $verifyScript $sigPath $oldPackage $tauriConfig.plugins.updater.pubkey
    if ($LASTEXITCODE -ne 0) { throw 'Baseline installer signature verification failed' }
}

$target = Join-Path $env:RUNNER_TEMP 'AgenTeam-Upgrade'
function Install-AndCheckVersion($package, $expected) {
    $process = Start-Process -FilePath $package -ArgumentList '/S',"/D=$target" -PassThru -Wait -WindowStyle Hidden
    if ($process.ExitCode -ne 0) { throw "NSIS $expected exited with $($process.ExitCode)" }
    $exe = Get-Item -LiteralPath (Join-Path $target 'AgenTeam.exe')
    if ($exe.VersionInfo.ProductVersion -notin @($expected, "$expected.0")) {
        throw "Expected $expected, found $($exe.VersionInfo.ProductVersion)"
    }
    Write-Host "Installed $($exe.VersionInfo.ProductVersion)"
}

function Assert-UserDataIntact($phase, $fixturePath, $expectedFixtureHash, $configPath, $expectedMarker) {
    if (!(Test-Path -LiteralPath $fixturePath)) { throw "[$phase] Missing saved skill fixture" }
    if ((Get-FileHash -LiteralPath $fixturePath).Hash -ne $expectedFixtureHash) {
        throw "[$phase] Saved skill fixture was modified"
    }
    if (!(Test-Path -LiteralPath $configPath)) { throw "[$phase] Missing user config.json" }
    $parsedConfig = Get-Content -Raw -LiteralPath $configPath | ConvertFrom-Json
    if ($parsedConfig.upgradeQaMarker -ne $expectedMarker) {
        throw "[$phase] User config marker was lost or altered"
    }
}

Install-AndCheckVersion $oldPackage $baseline

$profileDir = Join-Path $env:USERPROFILE '.agenteam'
$skills = Join-Path $profileDir 'skills/upgrade-fixture'
New-Item -ItemType Directory $skills -Force | Out-Null
$fixture = Join-Path $skills 'SKILL.md'
Set-Content -LiteralPath $fixture -Value "AgenTeam upgrade $env:GITHUB_RUN_ID" -Encoding utf8
$fixtureHash = (Get-FileHash -LiteralPath $fixture).Hash

$configMarker = "upgrade-$env:GITHUB_RUN_ID"
$configFile = Join-Path $profileDir 'config.json'
$configJson = @{ upgradeQaMarker = $configMarker } | ConvertTo-Json -Compress
[System.IO.File]::WriteAllText($configFile, $configJson, [System.Text.UTF8Encoding]::new($false))

$candidate = Get-Item -LiteralPath "candidate/AgenTeam_${version}_x64-setup.exe"
if ($candidate.VersionInfo.ProductName -ne 'AgenTeam' -or $candidate.VersionInfo.ProductVersion -ne $version) {
    throw 'Unexpected candidate installer identity'
}
Install-AndCheckVersion $candidate.FullName $version
Assert-UserDataIntact 'post-upgrade' $fixture $fixtureHash $configFile $configMarker

foreach ($resource in 'server-dist.js','nodejs/node.exe','cli/agenteam.cjs','document-processing','claude-agent-sdk/claude.exe','legal') {
    if (!(Test-Path -LiteralPath (Join-Path $target $resource))) { throw "Missing installed resource $resource" }
}

$nodeExe = Join-Path $target 'nodejs/node.exe'
$legalFiles = & $nodeExe scripts/verify-license-contract.mjs --list-legal-files
if ($LASTEXITCODE -ne 0 -or !$legalFiles) { throw 'Cannot enumerate required notices' }
foreach ($file in $legalFiles) {
    $installedNotice = Join-Path $target "legal/$file"
    if (!(Test-Path -LiteralPath $installedNotice)) { throw "Missing installed legal notice: $file" }
    if ((Get-FileHash -LiteralPath $installedNotice).Hash -ne (Get-FileHash -LiteralPath $file).Hash) {
        throw "Installed legal notice differs: $file"
    }
}

$claude = Join-Path $target 'claude-agent-sdk/claude.exe'
if ((Get-FileHash -LiteralPath $claude).Hash -ne $env:EXPECTED_SDK_SHA256) { throw 'Installed SDK differs from build staging' }
& $claude --version
if ($LASTEXITCODE -ne 0) { throw 'Installed SDK failed to start' }
& $nodeExe (Join-Path $target 'cli/agenteam.cjs') --help
if ($LASTEXITCODE -ne 0) { throw 'Installed AgenTeam CLI failed to start' }

$exe = Get-Item -LiteralPath (Join-Path $target 'AgenTeam.exe')
$lock = Join-Path $profileDir 'app.lock'
$app = Start-Process -FilePath $exe.FullName -PassThru -WindowStyle Hidden
try {
    $ready = $false
    for ($i = 0; $i -lt 60 -and !$app.HasExited; $i++) {
        if (Test-Path -LiteralPath $lock) {
            $lockOwner = Get-Content -Raw -LiteralPath $lock -ErrorAction SilentlyContinue
            if ($null -ne $lockOwner -and $lockOwner.Trim() -eq [string]$app.Id) {
                $ready = $true
                break
            }
        }
        Start-Sleep -Seconds 1
    }
    if (!$ready) {
        $detail = if ($app.HasExited) { "exited early with code $($app.ExitCode)" } else { 'timed out waiting for app.lock' }
        throw "Upgraded app did not acquire its own profile lock ($detail)"
    }
    Start-Sleep -Seconds 3
    $app.Refresh()
    if ($app.HasExited) {
        throw "Upgraded app exited prematurely during stability check (code $($app.ExitCode))"
    }
    $lockAfter = Get-Content -Raw -LiteralPath $lock -ErrorAction SilentlyContinue
    if ($null -eq $lockAfter -or $lockAfter.Trim() -ne [string]$app.Id) {
        throw 'Upgraded app lost ownership of its profile lock during stability check'
    }
    Write-Host "Upgraded AgenTeam.exe (PID $($app.Id)) acquired app.lock and stayed alive for >=3s."
} finally {
    & taskkill.exe /PID $app.Id /T /F 2>$null | Out-Null
    $app.Refresh()
    if (!$app.HasExited) {
        Stop-Process -Id $app.Id -Force -ErrorAction SilentlyContinue
        $app.WaitForExit(5000) | Out-Null
    }
    $LASTEXITCODE = 0
}

Assert-UserDataIntact 'post-launch' $fixture $fixtureHash $configFile $configMarker
Write-Host "Verified $baseline to $version, saved user data, packaged executables, and upgraded launch smoke."
