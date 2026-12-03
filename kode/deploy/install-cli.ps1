# Install kode headless CLI binaries (kode.exe, kode-memory.exe, kode-memory-mcp.exe)
# from GitHub Releases on Windows without requiring GitHub Pages.
#
# Usage:
#   irm https://github.com/TencentYoutuResearch/Palm-Tools/releases/latest/download/install.ps1 | iex

$ErrorActionPreference = 'Stop'

$Repo = if ($env:KODE_GITHUB_REPO) { $env:KODE_GITHUB_REPO } else { 'TencentYoutuResearch/Palm-Tools' }
$Version = if ($env:KODE_VERSION) { $env:KODE_VERSION } else { 'latest' }
$InstallDir = if ($env:KODE_INSTALL_DIR) { $env:KODE_INSTALL_DIR } else { Join-Path $HOME '.local\bin' }
$BaseUrl = $env:KODE_RELEASE_BASE_URL
$VerifyChecksum = $env:KODE_NO_VERIFY_CHECKSUM -ne '1'

$Arch = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString()
if ($Arch -ne 'X64' -and $Arch -ne 'Arm64') {
  throw "[kode-install] Unsupported Windows architecture: $Arch"
}
$Target = 'x86_64-pc-windows-msvc'

if (-not $BaseUrl) {
  if ($Version -eq 'latest') {
    $BaseUrl = "https://github.com/$Repo/releases/latest/download"
  } else {
    $Tag = if ($Version.StartsWith('v')) { $Version } else { "v$Version" }
    $BaseUrl = "https://github.com/$Repo/releases/download/$Tag"
  }
} else {
  $BaseUrl = $BaseUrl.TrimEnd('/')
}

$ArchiveName = "kode-cli-$Target.zip"
$ChecksumsName = 'kode-cli-sha256sums.txt'
$TempDir = Join-Path ([System.IO.Path]::GetTempPath()) ("kode-install-" + [System.Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $TempDir | Out-Null

function Copy-OrDownload($Url, $Dest) {
  if ($Url.StartsWith('file://')) {
    $LocalPath = ([System.Uri]$Url).LocalPath
    Copy-Item -Force -LiteralPath $LocalPath -Destination $Dest
  } else {
    curl.exe --fail --location --silent --show-error --retry 3 --retry-delay 2 -o $Dest $Url
    if ($LASTEXITCODE -ne 0) {
      throw "[kode-install] Failed to download $Url (exit $LASTEXITCODE)"
    }
  }
}

try {
  $ArchivePath = Join-Path $TempDir $ArchiveName
  Write-Host "[kode-install] Downloading $ArchiveName from $BaseUrl ..."
  Copy-OrDownload "$BaseUrl/$ArchiveName" $ArchivePath

  if ($VerifyChecksum) {
    $ChecksumsPath = Join-Path $TempDir $ChecksumsName
    Write-Host '[kode-install] Verifying SHA-256 checksum ...'
    Copy-OrDownload "$BaseUrl/$ChecksumsName" $ChecksumsPath
    $ExpectedHash = $null
    foreach ($Line in Get-Content -LiteralPath $ChecksumsPath) {
      if ($Line -match '^\s*([0-9a-fA-F]{64})\s+\*?(\.\/)?(\S+)\s*$') {
        if ($Matches[3] -eq $ArchiveName) {
          $ExpectedHash = $Matches[1].ToLowerInvariant()
          break
        }
      }
    }
    if (-not $ExpectedHash) {
      throw "[kode-install] Checksum entry for $ArchiveName not found in $ChecksumsName"
    }
    $ActualHash = (Get-FileHash -Algorithm SHA256 -LiteralPath $ArchivePath).Hash.ToLowerInvariant()
    if ($ActualHash -ne $ExpectedHash) {
      throw "[kode-install] SHA-256 mismatch for $ArchiveName (expected $ExpectedHash, got $ActualHash)"
    }
  }

  $ExtractDir = Join-Path $TempDir 'extract'
  Expand-Archive -LiteralPath $ArchivePath -DestinationPath $ExtractDir -Force
  New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null

  foreach ($BinName in @('kode.exe', 'kode-memory.exe', 'kode-memory-mcp.exe')) {
    $SrcBin = Join-Path $ExtractDir $BinName
    if (-not (Test-Path -LiteralPath $SrcBin)) {
      throw "[kode-install] Expected binary $BinName missing from $ArchiveName"
    }
    Copy-Item -Force -LiteralPath $SrcBin -Destination (Join-Path $InstallDir $BinName)
  }

  $KodeExe = Join-Path $InstallDir 'kode.exe'
  $InstalledVer = & $KodeExe --version
  Write-Host "[kode-install] Installed $InstalledVer (kode.exe, kode-memory.exe, kode-memory-mcp.exe) to $InstallDir"

  if ($env:KODE_NO_MODIFY_PATH -ne '1') {
    $UserPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    $Segments = if ($UserPath) { $UserPath -split ';' | Where-Object { $_ -ne '' } } else { @() }
    if (-not ($Segments | Where-Object { $_.TrimEnd('\') -ieq $InstallDir.TrimEnd('\') })) {
      $NextPath = if ($UserPath) { "$InstallDir;$UserPath" } else { $InstallDir }
      [Environment]::SetEnvironmentVariable('Path', $NextPath, 'User')
      $env:Path = "$InstallDir;$env:Path"
      Write-Host "[kode-install] Added $InstallDir to User PATH (restart open terminals to pick it up)."
    }
  }
} finally {
  if (Test-Path -LiteralPath $TempDir) {
    Remove-Item -Recurse -Force -LiteralPath $TempDir -ErrorAction SilentlyContinue
  }
}
