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

        # Optional Authenticode signing. With no certificate Secrets the build
        # degrades to an explicitly marked unsigned installer (SmartScreen).
        $certificate = $env:WINDOWS_CERTIFICATE_P12_BASE64
        $certificatePassword = $env:WINDOWS_CERTIFICATE_PASSWORD
        $pfx = $null
        $signTool = $null
        Remove-Item Env:CSC_LINK -ErrorAction SilentlyContinue
        Remove-Item Env:CSC_KEY_PASSWORD -ErrorAction SilentlyContinue
        if (-not [string]::IsNullOrWhiteSpace($certificate)) {
          $pfx = Join-Path $env:TEMP 'kode-authenticode.pfx'
          [System.IO.File]::WriteAllBytes($pfx, [Convert]::FromBase64String($certificate))
          $signTool = Get-ChildItem -Path 'C:\Program Files (x86)\Windows Kits\10\bin\*\x64\signtool.exe' -ErrorAction SilentlyContinue |
            Sort-Object FullName -Descending | Select-Object -First 1
          if ($null -eq $signTool) { throw 'signtool.exe was not found; cannot sign Windows binaries' }
          $signArgs = @('sign','/fd','SHA256','/td','SHA256','/tr','http://timestamp.digicert.com','/f',$pfx)
          if (-not [string]::IsNullOrWhiteSpace($certificatePassword)) { $signArgs += @('/p',$certificatePassword) }
          foreach ($file in @('Kode.exe','resources/bin/kode.exe','resources/bin/kode-memory.exe','resources/bin/kode-memory-mcp.exe','resources/bin/specops.exe')) {
            $binary = Join-Path $bundle $file
            $signedArgs = $signArgs + @($binary)
            & $signTool.FullName @signedArgs
            if ($LASTEXITCODE -ne 0) { throw "signtool failed for $binary" }
            $verifyToolArgs = @('verify','/pa','/v',$binary)
            & $signTool.FullName @verifyToolArgs
            if ($LASTEXITCODE -ne 0) { throw "Signature verification failed for $binary" }
          }
          # electron-builder signs the installer before computing the feed sha512.
          $env:CSC_LINK = $pfx
          $env:CSC_KEY_PASSWORD = $certificatePassword
        } else {
          Write-Warning 'No WINDOWS_CERTIFICATE_P12_BASE64 Secret: unsigned installer; SmartScreen/Defender may warn. Internal/developer use only.'
        }

        # Portable ZIP stays available; the NSIS installer is built from the
        # very same packaged tree afterwards.
        $archive = Join-Path $ElectronAssetsDir "kode_${version}_x64-windows.zip"
        Compress-Archive -Force -LiteralPath $bundle -DestinationPath $archive
        Invoke-Checked 'node.exe' @((Join-Path $workspaceRoot 'deploy/build-electron-windows-installer.mjs'),$bundle,$ElectronAssetsDir,$version)
        $verifyArgs = @((Join-Path $workspaceRoot 'deploy/verify-electron-windows-assets.mjs'),$ElectronAssetsDir,$version)
        if ($pfx) { $verifyArgs += '--signed' }
        Invoke-Checked 'node.exe' $verifyArgs
        if ($pfx) {
          $installer = Join-Path $ElectronAssetsDir "kode_${version}_x64-setup.exe"
          $verifyToolArgs = @('verify','/pa','/v',$installer)
          & $signTool.FullName @verifyToolArgs
          if ($LASTEXITCODE -ne 0) { throw "Signature verification failed for $installer" }
          Remove-Item -LiteralPath $pfx -Force -ErrorAction SilentlyContinue
        } else {
          Write-Host "Unsigned Windows release assets: see kode_${version}_x64-windows-unsigned.txt" -ForegroundColor Yellow
        }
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
