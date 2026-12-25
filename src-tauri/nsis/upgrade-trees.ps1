# Extracted from the installer into its private plugin directory.
[CmdletBinding()]
param(
    [Parameter(Mandatory, Position=0)][ValidateSet('Validate','Prepare','Rollback','Commit','Uninstall')][string]$Action,
    [Parameter(Mandatory, Position=1)][string]$InstallDir,
    [Parameter(Mandatory, Position=2)][string]$Journal
)
$ErrorActionPreference = 'Stop'
$root = [IO.Path]::GetFullPath($InstallDir).TrimEnd('\')
$targets = @(
    'integrated-runtimes\dsh', 'speech-inference', 'myagents-document-worker.exe', 'tsx-runtime',
    'node_modules\@playwright\mcp', 'node_modules\playwright', 'node_modules\playwright-core',
    'shared', 'cli', 'document-processing', 'nodejs', 'bundled-skills', 'bundled-agents', 'bundled-workspaces',
    'cliproxy'
)

function Assert-PlainPath([string]$Path) {
    $attributes = [IO.File]::GetAttributes($Path)
    if ($attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Unsafe reparse point: $Path" }
}
function Assert-Tree([string]$Path) {
    Assert-PlainPath $Path
    foreach ($entry in [IO.Directory]::EnumerateFileSystemEntries($Path)) {
        Assert-PlainPath $entry
        if ([IO.Directory]::Exists($entry)) { Assert-Tree $entry }
    }
}
function Move-TreeItem([string]$From, [string]$To) {
    if ([IO.Directory]::Exists($From)) { [IO.Directory]::Move($From, $To) }
    else { [IO.File]::Move($From, $To) }
}
function Remove-TreeItem([string]$Path) {
    if ([IO.Directory]::Exists($Path)) {
        Assert-Tree $Path
        [IO.Directory]::Delete($Path, $true)
    } elseif ([IO.File]::Exists($Path)) {
        Assert-PlainPath $Path
        [IO.File]::Delete($Path)
    }
}

if ($Action -eq 'Rollback' -and ![IO.File]::Exists($Journal)) { return }
if ($root -notmatch '^[A-Za-z]:\\[^\\]' -or $root.Substring(2) -match '[:*?"<>|]|[. ](\\|$)|(?:^|\\)\.agenteam(\\|$)' -or
    $root -ne $InstallDir.TrimEnd('\') -or $root -in @($env:USERPROFILE, $env:ProgramData, $env:APPDATA, $env:LOCALAPPDATA,
    $env:ProgramFiles, ${env:ProgramFiles(x86)}, $env:ProgramW6432, [IO.Path]::GetDirectoryName($env:USERPROFILE)) -or
    ($root + '\').StartsWith($env:WINDIR + '\', [StringComparison]::OrdinalIgnoreCase)) {
    throw 'Unsafe installation directory'
}
for ($dir = [IO.DirectoryInfo]::new($root); $dir; $dir = $dir.Parent) {
    if ($dir.Exists) { Assert-PlainPath $dir.FullName }
    elseif ($Action -ne 'Validate') { throw 'Missing installation directory' }
}
if ($Action -eq 'Validate' -and ![IO.Directory]::Exists($root)) { return }
# Check parents, leaf targets and nested junctions before any recursive operation.
Assert-Tree $root
if ($Action -in 'Validate','Prepare','Uninstall') {
    $empty = ![IO.Directory]::GetFileSystemEntries($root).Length
    if ((!$empty -or $Action -eq 'Uninstall') -and
        !([IO.File]::Exists("$root\AgenTeam.exe") -and [IO.File]::Exists("$root\uninstall.exe") -and
          [Diagnostics.FileVersionInfo]::GetVersionInfo("$root\AgenTeam.exe").ProductName -eq 'AgenTeam')) {
        throw 'Not an AgenTeam installation'
    }
    foreach ($name in $targets) {
        $path = Join-Path $root $name
        if (Test-Path -LiteralPath ($root + '\.agenteam_bak_' + $name.Replace('\','_'))) {
            throw "Previous backup needs recovery: $name"
        }
        if ($name.EndsWith('.exe') -and [IO.Directory]::Exists($path) -or
            !$name.EndsWith('.exe') -and [IO.File]::Exists($path)) { throw "Unexpected type: $name" }
    }
    if ($Action -eq 'Validate') { return }
}
if ($Action -eq 'Prepare') {
    if (Test-Path -LiteralPath $Journal) { throw 'Transaction already active' }
    [IO.File]::WriteAllLines("$Journal.tmp", [string[]]@($targets | Where-Object { Test-Path -LiteralPath (Join-Path $root $_) }))
    [IO.File]::Move("$Journal.tmp", $Journal)
}
if ($Action -in 'Rollback','Commit') {
    $original = [IO.File]::ReadAllLines($Journal)
    # Once deletion begins a rollback would restore incomplete backups.
    if ($Action -eq 'Commit') { [IO.File]::Delete($Journal) }
}
foreach ($name in $targets) {
    $path = Join-Path $root $name
    $backup = $root + '\.agenteam_bak_' + $name.Replace('\','_')
    switch ($Action) {
        'Prepare' {
            if (Test-Path -LiteralPath $path) { Move-TreeItem $path $backup }
        }
        'Rollback' {
            if (Test-Path -LiteralPath $backup) {
                Remove-TreeItem $path
                Move-TreeItem $backup $path
            } elseif ($name -notin $original) { Remove-TreeItem $path }
        }
        'Commit' { if ($name -in $original) { Remove-TreeItem $backup } }
        'Uninstall' { Remove-TreeItem $path }
    }
}
if ($Action -eq 'Rollback') { [IO.File]::Delete($Journal) }
