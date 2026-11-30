# Clone and index the full Chromium repository (~51M lines, ~15-20 GB on disk)
$ErrorActionPreference = "Stop"
$RepoDir = Join-Path $PSScriptRoot "repos\chromium"
$DataDir = Join-Path $PSScriptRoot "data"

Write-Host "Cloning Chromium (shallow --depth 1) into $RepoDir ..." -ForegroundColor Cyan

if (-not (Test-Path $RepoDir)) {
    New-Item -ItemType Directory -Force -Path (Split-Path $RepoDir) | Out-Null
    git clone --depth 1 https://chromium.googlesource.com/chromium/src.git $RepoDir
} else {
    Write-Host "Repository already exists at $RepoDir" -ForegroundColor Green
}

Write-Host "`nIndexing Chromium into GPU binary treemap..." -ForegroundColor Cyan
node (Join-Path $PSScriptRoot "indexer.js") $RepoDir --name chromium --out $DataDir

Write-Host "`nDone. Run start.ps1 and select 'chromium'." -ForegroundColor Green
