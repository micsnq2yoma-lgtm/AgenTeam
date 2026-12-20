# Exercise the process/timeout boundary without launching the installer.
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'release-updater-check.ps1')
$probe = Join-Path $env:TEMP ("updater probe {0}.exe" -f [guid]::NewGuid())
try {
    Add-Type -OutputAssembly $probe -OutputType WindowsApplication -TypeDefinition @'
using System;
public class Probe {
    public static int Main(string[] args) {
        if (args.Length != 4 || args[0] != "--release-updater-selfcheck" ||
            args[1] != "signed installer.exe" || args[2] != "fixture file.sig") return 2;
        if (args[3] == "hung") System.Threading.Thread.Sleep(30000);
        if (args[3] != "silent") Console.WriteLine("AGENTEAM_RELEASE_UPDATER_OK");
        return args[3] == "failed" ? 1 : 0;
    }
}
'@
    Invoke-ReleaseUpdaterCheck $probe 'signed installer.exe' 'fixture file.sig' '0.8.17'
    foreach ($case in 'silent', 'failed', 'hung') {
        $expected = if ($case -eq 'hung') { 'timed out' } else { 'failed' }
        $timeout = if ($case -eq 'hung') { 500 } else { 10000 }
        try {
            Invoke-ReleaseUpdaterCheck $probe 'signed installer.exe' 'fixture file.sig' $case $timeout
        } catch {
            if ($_.Exception.Message -notmatch "Release updater selfcheck $expected") { throw }
            continue
        }
        throw "Unexpected selfcheck success for $case"
    }
} finally {
    if (Test-Path -LiteralPath $probe) { Remove-Item -LiteralPath $probe -Force }
}
