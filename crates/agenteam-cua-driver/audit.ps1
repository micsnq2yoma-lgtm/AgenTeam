$ErrorActionPreference = 'Stop'
Push-Location $PSScriptRoot
try {
    cargo tree --locked --edges normal,build,dev --format '{p} {l}'
    if ($LASTEXITCODE) { throw 'cargo tree failed' }
    cargo test --quiet --locked --test graph
    if ($LASTEXITCODE) { throw 'unreviewed package or license' }
    cargo build --quiet --locked --release
    if ($LASTEXITCODE) { throw 'build failed' }
    Get-Item target/release/agenteam-cua-driver.exe | Select-Object Name,Length
} finally {
    Pop-Location
}
