param([switch]$Package)
$ErrorActionPreference = 'Stop'
$Here = $PSScriptRoot
$Root = (Resolve-Path (Join-Path $Here '../..')).Path
$Profile = 'debug'
$CargoProfile = 'dev'
if ($Package -and $env:KODE_ELECTRON_PACKAGE_PROFILE -ne 'dev') {
  $Profile = 'release'
  $CargoProfile = 'release'
}
function Invoke-Checked([string]$File, [string[]]$Arguments) {
  & $File @Arguments
  if ($LASTEXITCODE -ne 0) { throw "$File failed (exit $LASTEXITCODE)" }
}
Push-Location $Root
try {
  Push-Location $Here
  try {
    if (-not (Test-Path 'node_modules')) { Invoke-Checked 'npm.cmd' @('ci','--no-audit','--no-fund') }
    if (-not (Test-Path 'node_modules/electron/dist/electron.exe')) {
      Invoke-Checked 'npm.cmd' @('exec','--','install-electron')
    }
  } finally { Pop-Location }
  Invoke-Checked 'pnpm.cmd' @('--dir','apps/gui','install','--frozen-lockfile')
  Invoke-Checked 'pnpm.cmd' @('--dir','apps/gui','build')
  Invoke-Checked 'cargo.exe' @('build','--locked','--profile',$CargoProfile,'-p','kode-cli','--features','desktop-engine','-p','kode-memory','--bin','kode','--bin','kode-memory','--bin','kode-memory-mcp')
  $Sidecars = Join-Path $Root 'target/electron-sidecars'
  New-Item -ItemType Directory -Force $Sidecars | Out-Null
  Invoke-Checked 'pnpm.cmd' @('--dir','apps/specops','install','--frozen-lockfile')
  Invoke-Checked 'pnpm.cmd' @('--dir','apps/specops','build:frontend')
  # Bun adds .exe on Windows.
  Invoke-Checked 'pnpm.cmd' @('--dir','apps/specops','exec','bun','build','src/cli/main.ts','--compile','--minify','--outfile',(Join-Path $Sidecars 'specops'))
  Push-Location 'integrations/dsh'
  try {
    if (-not (Test-Path 'node_modules')) { Invoke-Checked 'npm.cmd' @('ci','--no-audit','--no-fund') }
    Invoke-Checked 'npm.cmd' @('run','build:browser')
    Invoke-Checked 'npm.cmd' @('run','build:kode-extension')
  } finally { Pop-Location }
  $Bundled = Join-Path $Root 'apps/gui/src-tauri/resources/extensions'
  New-Item -ItemType Directory -Force $Bundled | Out-Null
  $Dsh = Join-Path $Bundled 'kode-new-ui'
  # Only replace the generated bundled extension; never change user state.
  if (Test-Path -LiteralPath $Dsh) { Remove-Item -LiteralPath $Dsh -Recurse -Force }
  Copy-Item -LiteralPath (Join-Path $Root 'integrations/dsh/dist/kode-extension') -Destination $Dsh -Recurse
  if ($Package) { Invoke-Checked 'node.exe' @((Join-Path $Here 'package.mjs'),$Profile) }
} finally { Pop-Location }
