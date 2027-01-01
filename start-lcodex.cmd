@echo off
setlocal
set "LCODEX_ROOT=%~dp0"
powershell.exe -NoLogo -NoProfile -NonInteractive -Command "$ErrorActionPreference='Stop'; $release=Join-Path $env:LCODEX_ROOT '.local\releases'; $app=Join-Path $release 'win-unpacked'; $pkg=Get-Content -LiteralPath (Join-Path $env:LCODEX_ROOT 'package.json') -Raw | ConvertFrom-Json; $e=Get-Content -LiteralPath (Join-Path $release 'package-evidence.json') -Raw | ConvertFrom-Json; if ($pkg.version -ne $e.version -or (Get-FileHash -LiteralPath (Join-Path $app 'resources\app.asar')).Hash -ne $e.archiveSha256 -or (Get-FileHash -LiteralPath (Join-Path $app 'lcodex.exe')).Hash -ne $e.unpackedExecutableSha256) { exit 1 }"
if errorlevel 1 (
  echo Build the local candidate first: npm run package:win
  pause
  exit /b 1
)
if not exist "%~dp0.local\desktop" mkdir "%~dp0.local\desktop"
start "" "%~dp0.local\releases\win-unpacked\lcodex.exe" "--user-data-dir=%~dp0.local\desktop"
