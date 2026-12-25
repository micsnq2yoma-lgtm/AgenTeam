[CmdletBinding()]
param(
    [ValidateSet('Stable', 'ActiveBeta')][string]$BaselineMode = 'Stable',
    [string]$ActiveBetaInstallerPath = 'N/A',
    [string]$ActiveBetaSignaturePath = '',
    [string]$ActiveBetaVersion = '',
    [string]$CandidateInstallerPath = '',
    [string]$CandidateSignaturePath = '',
    [switch]$RequireSignature,
    [string]$FeedUrl = '',
    [string]$Pubkey = '',
    [string]$ExpectedSdkSha256 = ''
)

# Exercise NSIS and its registry writes only inside the disposable release runner.
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows' -or $env:GITHUB_REPOSITORY -ne 'micsnq2yoma-lgtm/AgenTeam') {
    throw 'This install test requires the disposable AgenTeam release runner.'
}
if ([string]::IsNullOrWhiteSpace($env:RUNNER_TEMP)) {
    throw 'This install test requires a disposable RUNNER_TEMP directory.'
}
$existingAgenTeam = Get-Process -Name 'AgenTeam' -ErrorAction SilentlyContinue
if ($existingAgenTeam) {
    throw 'Refusing to run upgrade QA while AgenTeam.exe is already running (host process protection).'
}
$runnerGuardPath = Join-Path $env:RUNNER_TEMP 'agenteam-upgrade-runner-guard.json'
if (Test-Path -LiteralPath $runnerGuardPath) {
    throw "One-time runner guard already consumed: $runnerGuardPath. Use a fresh disposable runner."
}
$runnerGuard = @{
    guard = 'one-time-disposable-windows-runner'
    runId = $env:GITHUB_RUN_ID
    runAttempt = $env:GITHUB_RUN_ATTEMPT
    runnerName = $env:RUNNER_NAME
    repository = $env:GITHUB_REPOSITORY
    startedAt = [DateTime]::UtcNow.ToString('o')
} | ConvertTo-Json -Compress
[System.IO.File]::WriteAllText($runnerGuardPath, $runnerGuard, [System.Text.UTF8Encoding]::new($false))

$strictSemverPattern = '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'
$version = (Get-Content -Raw package.json | ConvertFrom-Json).version
if ($version -notmatch $strictSemverPattern) {
    throw "Invalid package.json version '$version': expected strict 3-part SemVer"
}

$feedUrl = if ($FeedUrl) {
    $FeedUrl
} elseif ($env:AGENTEAM_RELEASE_FEED_URL) {
    $env:AGENTEAM_RELEASE_FEED_URL
} else {
    'https://download.agenteamhub.com/releases/latest.json'
}
$tauriConfig = Get-Content -Raw -LiteralPath 'src-tauri/tauri.conf.json' | ConvertFrom-Json
$updaterPubkey = if ($Pubkey) { $Pubkey } else { $tauriConfig.plugins.updater.pubkey }
if ([string]::IsNullOrWhiteSpace($updaterPubkey)) {
    throw 'Missing updater public key in src-tauri/tauri.conf.json'
}
if ([string]::IsNullOrWhiteSpace($ExpectedSdkSha256)) {
    $ExpectedSdkSha256 = $env:EXPECTED_SDK_SHA256
}
if ([string]::IsNullOrWhiteSpace($ExpectedSdkSha256)) {
    throw 'EXPECTED_SDK_SHA256 is required for SDK integrity verification'
}

$target = Join-Path $env:RUNNER_TEMP 'AgenTeam-Upgrade'
$signatureDir = Join-Path $env:RUNNER_TEMP 'AgenTeam-Signatures'
New-Item -ItemType Directory -Path $signatureDir -Force | Out-Null

function Assert-Signature($packagePath, $signatureText, $label) {
    if ([string]::IsNullOrWhiteSpace($signatureText)) {
        throw "$label signature is missing; refusing unsigned install"
    }
    $sigPath = Join-Path $signatureDir ("{0}.sig" -f $label)
    [System.IO.File]::WriteAllText($sigPath, $signatureText, [System.Text.UTF8Encoding]::new($false))
    $verifyScript = @"
import { readFile } from 'node:fs/promises';
import { verifyInstaller } from './scripts/agenteam-release.mjs';
const sig = await readFile(process.argv[1], 'utf8');
await verifyInstaller(process.argv[2], sig, process.argv[3]);
"@
    & node --input-type=module -e $verifyScript $sigPath $packagePath $updaterPubkey
    if ($LASTEXITCODE -ne 0) {
        throw "$label installer signature verification failed"
    }
}

function Resolve-CandidateSignatureAction(
    [string]$CandidatePath,
    [string]$ExplicitSignaturePath,
    [bool]$RequireSignatureFlag,
    [string]$RequireSignatureEnv
) {
    $hasExplicitSig = -not [string]::IsNullOrWhiteSpace($ExplicitSignaturePath)
    $mustVerify = $RequireSignatureFlag -or ($RequireSignatureEnv -eq '1') -or $hasExplicitSig
    $sigPath = if ($hasExplicitSig) { $ExplicitSignaturePath } else { "$CandidatePath.sig" }
    if (Test-Path -LiteralPath $sigPath) {
        return @{ Action = 'Verify'; Path = $sigPath }
    }
    if ($mustVerify) {
        throw "Candidate signature file not found: $sigPath"
    }
    return @{ Action = 'SkipLegacy'; Path = $sigPath }
}

$candidatePath = if ($CandidateInstallerPath) { $CandidateInstallerPath } else { "candidate/AgenTeam_${version}_x64-setup.exe" }
if (!(Test-Path -LiteralPath $candidatePath)) {
    throw "Candidate installer not found: $candidatePath"
}
$candidate = Get-Item -LiteralPath $candidatePath
if ($candidate.VersionInfo.ProductName -ne 'AgenTeam' -or $candidate.VersionInfo.ProductVersion -notin @($version, "$version.0")) {
    throw 'Unexpected candidate installer identity'
}
$candidateSigDecision = Resolve-CandidateSignatureAction `
    -CandidatePath $candidatePath `
    -ExplicitSignaturePath $CandidateSignaturePath `
    -RequireSignatureFlag $RequireSignature.IsPresent `
    -RequireSignatureEnv $env:AGENTEAM_REQUIRE_CANDIDATE_SIGNATURE
if ($candidateSigDecision.Action -eq 'Verify') {
    $candidateSignature = Get-Content -Raw -LiteralPath $candidateSigDecision.Path
    Assert-Signature $candidate.FullName $candidateSignature 'candidate'
} else {
    Write-Warning "Candidate signature file not found ($($candidateSigDecision.Path)); skipping candidate .sig verification in legacy release.yml transition mode (pass -RequireSignature or set AGENTEAM_REQUIRE_CANDIDATE_SIGNATURE=1 to enforce)."
}

$activeBetaBaseline = 'N/A'
$stableBaseline = 'N/A'
$baselinePackage = $null
$baseline = $null

if ($BaselineMode -eq 'ActiveBeta' -and $ActiveBetaInstallerPath -ne 'N/A') {
    if ([string]::IsNullOrWhiteSpace($ActiveBetaInstallerPath)) {
        throw 'ActiveBeta baseline mode requires -ActiveBetaInstallerPath <path> or N/A'
    }
    if (!(Test-Path -LiteralPath $ActiveBetaInstallerPath)) {
        throw "Active beta installer not found: $ActiveBetaInstallerPath"
    }
    $betaItem = Get-Item -LiteralPath $ActiveBetaInstallerPath
    $betaVersion = if ($ActiveBetaVersion) { $ActiveBetaVersion } else { $betaItem.VersionInfo.ProductVersion }
    if ($betaVersion -notmatch $strictSemverPattern) {
        throw "Invalid ActiveBeta baseline version '$betaVersion': expected strict 3-part SemVer"
    }
    if ($betaItem.VersionInfo.ProductName -ne 'AgenTeam' -or ($betaItem.VersionInfo.ProductVersion -ne $betaVersion -and $betaItem.VersionInfo.ProductVersion -ne "$betaVersion.0")) {
        throw 'Unexpected ActiveBeta baseline installer identity'
    }
    $betaSigPath = if ($ActiveBetaSignaturePath) { $ActiveBetaSignaturePath } else { "$ActiveBetaInstallerPath.sig" }
    if (!(Test-Path -LiteralPath $betaSigPath)) {
        throw "Active beta signature file not found: $betaSigPath"
    }
    $betaSignature = Get-Content -Raw -LiteralPath $betaSigPath
    Assert-Signature $betaItem.FullName $betaSignature 'active-beta-baseline'
    $baselineSigPath = Join-Path $signatureDir 'active-beta-baseline.sig'
    if ([version]$betaVersion -ge [version]$version) {
        throw "ActiveBeta baseline $betaVersion must be strictly lower than candidate $version"
    }
    $baseline = $betaVersion
    $activeBetaBaseline = $betaVersion
    $baselinePackage = $betaItem.FullName
    Write-Host "Active Beta baseline: $betaVersion ($ActiveBetaInstallerPath)"
} else {
    if ($BaselineMode -eq 'ActiveBeta') {
        Write-Host 'Active Beta baseline: N/A (first beta round; no historical beta installer provided)'
    }
    $feed = Invoke-RestMethod -Uri $feedUrl
    if ($feed.version -notmatch $strictSemverPattern) {
        throw "Invalid public version in release feed: $($feed.version)"
    }
    $stableBaseline = [string]$feed.version
    if ([version]$stableBaseline -eq [version]$version) {
        throw "Baseline version $stableBaseline equals candidate $version; refusing false-green upgrade shortcut"
    }
    if ([version]$stableBaseline -gt [version]$version) {
        throw "Cannot upgrade $stableBaseline to $version"
    }
    $baselineName = "AgenTeam_${stableBaseline}_x64-setup.exe"
    $winPlatform = $feed.platforms.'windows-x86_64'
    if (!$winPlatform -or !$winPlatform.url -or $winPlatform.url -notmatch '^https://' -or !$winPlatform.url.EndsWith("/$baselineName")) {
        throw 'Missing official Windows release URL in latest.json'
    }
    $baselineSignature = [string]$winPlatform.signature
    if ([string]::IsNullOrWhiteSpace($baselineSignature)) {
        throw 'Baseline manifest is missing its updater signature; refusing unverified baseline'
    }
    $oldPackage = Join-Path $env:RUNNER_TEMP $baselineName
    Invoke-WebRequest -Uri $winPlatform.url -OutFile $oldPackage
    Assert-Signature $oldPackage $baselineSignature 'stable-baseline'
    $baselineSigPath = Join-Path $signatureDir 'stable-baseline.sig'
    $baseline = $stableBaseline
    $baselinePackage = $oldPackage
}

$baselineRecordPath = Join-Path $env:RUNNER_TEMP 'agenteam-upgrade-baseline.json'
@{
    baselineMode = $BaselineMode
    stableBaseline = $stableBaseline
    activeBetaBaseline = $activeBetaBaseline
    baselineVersion = $baseline
    candidateVersion = $version
    feedUrl = $feedUrl
} | ConvertTo-Json | Set-Content -LiteralPath $baselineRecordPath -Encoding UTF8
Write-Host "Upgrade baseline record: stable=$stableBaseline activeBeta=$activeBetaBaseline candidate=$version"

function Assert-InstalledVersion($expected) {
    $exe = Get-Item -LiteralPath (Join-Path $target 'AgenTeam.exe')
    if ($exe.VersionInfo.ProductVersion -notin @($expected, "$expected.0")) {
        throw "Expected $expected, found $($exe.VersionInfo.ProductVersion)"
    }
    Write-Host "Installed $($exe.VersionInfo.ProductVersion)"
}

function Install-AndCheckVersion($package, $expected, $installArguments, $label) {
    $process = Start-Process -FilePath $package -ArgumentList $installArguments -PassThru -Wait -WindowStyle Hidden
    if ($process.ExitCode -ne 0) {
        throw "NSIS $label $expected exited with $($process.ExitCode)"
    }
    Assert-InstalledVersion $expected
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

# Fresh silent install of the lower-version baseline.
Install-AndCheckVersion $baselinePackage $baseline @('/S', "/D=$target") 'baseline-install'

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

# Check real /UPDATE overlays, including retired paths outside the candidate file table.
$obsolete = @('integrated-runtimes/dsh', 'speech-inference', 'myagents-document-worker.exe', 'tsx-runtime', 'node_modules/playwright', 'cliproxy/artifact.zip')
foreach ($tree in 'shared','cli','document-processing','node_modules/@playwright/mcp','node_modules/playwright-core','cliproxy') {
    $folder = Join-Path $target $tree
    New-Item -ItemType Directory -Path $folder -Force | Out-Null
    Set-Content -LiteralPath (Join-Path $folder 'obsolete-upgrade-probe.txt') -Value 'obsolete'
    $obsolete += "$tree/obsolete-upgrade-probe.txt"
}
foreach ($retired in 'tsx-runtime','node_modules/playwright') {
    $retiredFolder = Join-Path $target $retired
    New-Item -ItemType Directory -Path $retiredFolder -Force | Out-Null
    Set-Content -LiteralPath (Join-Path $retiredFolder 'obsolete-upgrade-probe.txt') -Value 'obsolete'
}

# Simulate the in-app updater silent /UPDATE branch (no uninstall, preserves user data).
Install-AndCheckVersion $candidate.FullName $version @('/S', '/UPDATE', "/D=$target") 'in-app-update'
Assert-UserDataIntact 'post-upgrade' $fixture $fixtureHash $configFile $configMarker

foreach ($relative in $obsolete) {
    if (Test-Path -LiteralPath (Join-Path $target $relative)) { throw "Stale resource: $relative" }
}
if (Get-ChildItem -LiteralPath $target -Force -Filter '.agenteam_bak_*') { throw 'Uncommitted installation backup' }

foreach ($resource in 'cliproxy/manifest-v1.json','cliproxy/manifest-v1.json.sig','server-dist.js','nodejs/node.exe','cli/agenteam.cjs','document-processing','claude-agent-sdk/claude.exe','legal') {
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
if ((Get-FileHash -LiteralPath $claude).Hash -ne $ExpectedSdkSha256) { throw 'Installed SDK differs from build staging' }
& $claude --version
if ($LASTEXITCODE -ne 0) { throw 'Installed SDK failed to start' }
& $nodeExe (Join-Path $target 'cli/agenteam.cjs') --help
if ($LASTEXITCODE -ne 0) { throw 'Installed AgenTeam CLI failed to start' }

$exe = Get-Item -LiteralPath (Join-Path $target 'AgenTeam.exe')
. (Join-Path $PSScriptRoot 'release-updater-check.ps1')
Invoke-ReleaseUpdaterCheck $exe.FullName $baselinePackage $baselineSigPath $baseline
Assert-UserDataIntact 'post-updater-check' $fixture $fixtureHash $configFile $configMarker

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
Write-Host "Verified $BaselineMode baseline ($baseline; activeBeta=$activeBetaBaseline) to $version via /UPDATE, saved user data, packaged executables, and upgraded launch smoke."
