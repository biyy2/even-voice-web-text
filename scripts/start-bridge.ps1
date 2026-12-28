$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Push-Location $root
try {
  if (-not (Test-Path (Join-Path $root 'bridge\dist\src\index.js'))) {
    Write-Host 'Building bridge...'
    npm --prefix bridge run build
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  }
  npm --prefix bridge start
} finally {
  Pop-Location
}
