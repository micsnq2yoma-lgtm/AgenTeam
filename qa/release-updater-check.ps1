# Windows PowerShell 5.1 and pwsh. Only the child process may report success.
function Invoke-ReleaseUpdaterCheck(
    [string]$Executable, [string]$Package, [string]$Signature, [string]$Version,
    [int]$TimeoutMs = 90000
) {
    $info = New-Object System.Diagnostics.ProcessStartInfo
    $info.FileName = $Executable
    $info.Arguments = '--release-updater-selfcheck "{0}" "{1}" "{2}"' -f $Package, $Signature, $Version
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    $child = [System.Diagnostics.Process]::Start($info)
    try {
        $stdout = $child.StandardOutput.ReadToEndAsync()
        $stderr = $child.StandardError.ReadToEndAsync()
        if (!$child.WaitForExit($TimeoutMs)) {
            $child.Kill()
            $child.WaitForExit(5000) | Out-Null
            throw 'Release updater selfcheck timed out'
        }
        if (!$stdout.Wait(5000) -or !$stderr.Wait(5000)) {
            throw 'Release updater selfcheck output did not close'
        }
        if ($child.ExitCode -ne 0 -or $stdout.Result.Trim() -cne 'AGENTEAM_RELEASE_UPDATER_OK') {
            throw "Release updater selfcheck failed (exit $($child.ExitCode)): $($stderr.Result)"
        }
        Write-Host "AGENTEAM_RELEASE_UPDATER_OK signed baseline $Version verified by $Executable"
    } finally {
        $child.Dispose()
    }
}
