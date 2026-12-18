$ErrorActionPreference = "Stop"
$RepoDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$ShareDir = Join-Path $env:LOCALAPPDATA "mcp-box-runtime"
$BinDir = Join-Path $env:USERPROFILE ".local\bin"

if (-not (Test-Path (Join-Path $RepoDir "dist\cli.js"))) {
  Push-Location $RepoDir
  try { npm install --no-audit --no-fund; npm run build } finally { Pop-Location }
}

New-Item -ItemType Directory -Force -Path (Join-Path $ShareDir "dist") | Out-Null
New-Item -ItemType Directory -Force -Path $BinDir | Out-Null
Copy-Item -Recurse -Force (Join-Path $RepoDir "dist\*") (Join-Path $ShareDir "dist")
Copy-Item -Force (Join-Path $RepoDir "package.json") (Join-Path $ShareDir "package.json")

$Launcher = Join-Path $BinDir "mcp-box.cmd"
Set-Content -Path $Launcher -Encoding Ascii -Value "@echo off`r`nnode ""%LOCALAPPDATA%\mcp-box-runtime\dist\cli.js"" %*`r`n"
Write-Host "Installed mcp-box to $ShareDir and launcher $Launcher"
