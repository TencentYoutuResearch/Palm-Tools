param(
  [switch]$SkipSidecars,
  [ValidateSet('tauri-package','tauri-dev','tauri-build','electron','electron-build','electron-dev','electron-package')]
  [string]$Command = 'electron-package',
  [string]$ElectronAssetsDir
)

$ErrorActionPreference = 'Stop'
$workspaceRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$guiDir = Join-Path $workspaceRoot 'apps\gui'
$cargoBin = Join-Path $env:USERPROFILE '.cargo\bin'
$gitBin = 'C:\Program Files\Git\bin'

$env:Path = "$cargoBin;$gitBin;$env:Path"
$env:CI = 'true'

function Invoke-Checked([string]$File, [string[]]$Arguments) {
  Write-Host "> $File $($Arguments -join ' ')" -ForegroundColor Cyan
  & $File @Arguments
  if ($LASTEXITCODE -ne 0) {
    throw "$File failed with exit code $LASTEXITCODE"
  }
}

if (-not (Get-Command cargo.exe -ErrorAction SilentlyContinue)) {
  throw 'cargo.exe was not found. Install Rust or add ~/.cargo/bin to PATH.'
}
if (-not (Get-Command pnpm.cmd -ErrorAction SilentlyContinue)) {
  throw 'pnpm.cmd was not found. Install Node.js and pnpm first.'
}

if ($Command.StartsWith('electron')) {
  $shellDir = Join-Path $workspaceRoot 'apps/shell-electron'
  if ($Command -in @('electron-build','electron-dev','electron-package')) {
    if ($Command -eq 'electron-package') {
      & (Join-Path $shellDir 'build.ps1') -Package
      if ($ElectronAssetsDir) {
        $bundle = Join-Path $workspaceRoot 'target/electron-app/Kode-win32-x64'
        $version = (Get-Content -Raw (Join-Path $shellDir 'package.json') | ConvertFrom-Json).version
        New-Item -ItemType Directory -Force $ElectronAssetsDir | Out-Null
        $archive = Join-Path $ElectronAssetsDir "kode_${version}_x64-windows.zip"
        Compress-Archive -Force -LiteralPath $bundle -DestinationPath $archive
      }
    } else { & (Join-Path $shellDir 'build.ps1') }
  }
  if ($Command -in @('electron','electron-dev')) {
    if (-not $env:KODE_CWD) { $env:KODE_CWD = (Get-Location).Path }
    Push-Location $shellDir
    try { Invoke-Checked 'npm.cmd' @('start') } finally { Pop-Location }
  }
  return
}

if ($Command -eq 'tauri-dev') {
  Invoke-Checked 'pnpm.cmd' @('--dir',$guiDir,'install','--frozen-lockfile')
  Invoke-Checked 'pnpm.cmd' @('--dir',$guiDir,'tauri','dev')
  return
}

if (-not $SkipSidecars) {
  $bash = Join-Path $gitBin 'bash.exe'
  if (-not (Test-Path -LiteralPath $bash)) {
    throw 'Git Bash was not found. Install Git for Windows or use -SkipSidecars.'
  }
  $rootForBash = $workspaceRoot.Replace('\', '/')
  Invoke-Checked $bash @('-lc', "cd '$rootForBash' && bash apps/gui/build-sidecar.sh")
}

Invoke-Checked 'pnpm.cmd' @('--dir', $guiDir, 'install', '--frozen-lockfile')
Invoke-Checked 'pnpm.cmd' @('--dir', $guiDir, 'build')
Invoke-Checked 'cargo.exe' @('build', '--release', '-p', 'kode-gui', '--manifest-path', (Join-Path $workspaceRoot 'Cargo.toml'))
if ($Command -eq 'tauri-build') { return }
$bundleArgs = @('--dir', $guiDir, 'tauri', 'bundle', '--bundles', 'nsis')
$localBundleConfig = $null
if ([string]::IsNullOrWhiteSpace($env:TAURI_SIGNING_PRIVATE_KEY)) {
  Write-Warning 'TAURI_SIGNING_PRIVATE_KEY is not set; building an unsigned local installer without updater artifacts.'
  $localBundleConfig = Join-Path ([System.IO.Path]::GetTempPath()) 'kode-local-bundle-config.json'
  Set-Content -LiteralPath $localBundleConfig -Value '{"bundle":{"createUpdaterArtifacts":false}}' -Encoding utf8
  $bundleArgs += @('--config', $localBundleConfig)
}
Invoke-Checked 'pnpm.cmd' $bundleArgs
if ($null -ne $localBundleConfig) {
  Remove-Item -LiteralPath $localBundleConfig -Force -ErrorAction SilentlyContinue
}

$installerDir = Join-Path $workspaceRoot 'target\release\bundle\nsis'
$installer = Get-ChildItem -LiteralPath $installerDir -Filter '*_x64-setup.exe' -File | Select-Object -First 1
if ($null -ne $installer) {
  Write-Host "`nInstaller generated: $($installer.FullName)" -ForegroundColor Green
} else {
  throw "Installer not found in $installerDir"
}
