[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$HealthyTag,
    [string]$Reason = '',
    [switch]$Yes
)
$ErrorActionPreference = 'Stop'

$version = $HealthyTag.Trim()
if ($version.StartsWith('v')) {
    $version = $version.Substring(1)
}
if ($version -notmatch '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$') {
    throw "Invalid target version '$HealthyTag': expected strict 3-part numeric SemVer X.Y.Z"
}
if ([string]::IsNullOrWhiteSpace($Reason)) {
    $Reason = if ($env:ROLLBACK_REASON) { $env:ROLLBACK_REASON } else { "operator rollback to $version" }
}
if ([string]::IsNullOrWhiteSpace($Reason)) {
    throw 'A non-empty audit reason is required'
}

Write-Host @"
WARNING: This dispatches flip-r2-latest.yml to point releases/latest.json to v$version.
- It only blocks NOT-yet-upgraded clients from receiving the faulty version.
- Clients ALREADY upgraded to a newer version cannot be downgraded (updater allowDowngrades: false);
  recover those users with a forward-fix released as a higher version.
- Requires approval on the agenteam-signing Environment before the change lands.
"@

if (!$Yes -and $env:AGENTEAM_ROLLBACK_CONFIRM -ne '1') {
    $confirmation = Read-Host "Type the target version ($version) to confirm rollback"
    if ($confirmation -ne $version) {
        throw "Rollback cancelled: confirmation did not match $version"
    }
}

& gh -R micsnq2yoma-lgtm/AgenTeam workflow run flip-r2-latest.yml --ref main -f "target_version=$version" -f "reason=$Reason"
if ($LASTEXITCODE -ne 0) {
    throw "Failed to dispatch flip-r2-latest.yml (exit $LASTEXITCODE)"
}
Write-Host "Dispatched flip-r2-latest.yml for v$version. Monitor with: gh -R micsnq2yoma-lgtm/AgenTeam run list --workflow flip-r2-latest.yml"
