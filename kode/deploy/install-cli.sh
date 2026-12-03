#!/bin/sh
# Install kode headless CLI binaries (kode, kode-memory, kode-memory-mcp)
# from GitHub Releases without requiring GitHub Pages.
#
# Usage:
#   curl -fsSL https://github.com/TencentYoutuResearch/Palm-Tools/releases/latest/download/install.sh | sh
#   curl -fsSL https://github.com/TencentYoutuResearch/Palm-Tools/releases/latest/download/install.sh | sh -s -- --version v0.2.16 --install-dir ~/.local/bin

set -eu

REPO="${KODE_GITHUB_REPO:-TencentYoutuResearch/Palm-Tools}"
VERSION="${KODE_VERSION:-latest}"
INSTALL_DIR="${KODE_INSTALL_DIR:-$HOME/.local/bin}"
BASE_URL="${KODE_RELEASE_BASE_URL:-}"
VERIFY_CHECKSUM=1

usage() {
  cat <<'EOF'
Install kode CLI binaries from GitHub Releases.

Options:
  -v, --version <tag>       Release tag to install (e.g. v0.2.16, default: latest)
  -b, --install-dir <dir>   Target bin directory (default: ~/.local/bin)
  -r, --repo <owner/repo>   GitHub repository (default: TencentYoutuResearch/Palm-Tools)
      --no-verify-checksum  Skip SHA-256 verification against kode-cli-sha256sums.txt
  -h, --help                Show this help message

Environment variables:
  KODE_VERSION              Same as --version
  KODE_INSTALL_DIR          Same as --install-dir
  KODE_GITHUB_REPO          Same as --repo
  KODE_RELEASE_BASE_URL     Override release asset base URL (for mirrors or testing)
EOF
}

log() {
  printf '[kode-install] %s\n' "$*"
}

err() {
  printf '[kode-install] error: %s\n' "$*" >&2
  exit 1
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    -v|--version)
      [ "$#" -ge 2 ] || err "missing value for $1"
      VERSION="$2"
      shift 2
      ;;
    -b|--install-dir)
      [ "$#" -ge 2 ] || err "missing value for $1"
      INSTALL_DIR="$2"
      shift 2
      ;;
    -r|--repo)
      [ "$#" -ge 2 ] || err "missing value for $1"
      REPO="$2"
      shift 2
      ;;
    --no-verify-checksum)
      VERIFY_CHECKSUM=0
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      err "unknown option: $1 (use --help for usage)"
      ;;
  esac
done

detect_target() {
  if [ -n "${KODE_TARGET_OVERRIDE:-}" ]; then
    printf '%s\n' "$KODE_TARGET_OVERRIDE"
    return
  fi

  os_name="$(uname -s 2>/dev/null || echo unknown)"
  arch_name="$(uname -m 2>/dev/null || echo unknown)"

  case "$os_name" in
    Darwin)
      if [ "$arch_name" = "x86_64" ] && [ -z "${KODE_NO_ROSETTA_OVERRIDE:-}" ]; then
        if [ "$(sysctl -n hw.optional.arm64 2>/dev/null || echo 0)" = "1" ]; then
          arch_name="arm64"
        fi
      fi
      case "$arch_name" in
        arm64|aarch64) printf 'aarch64-apple-darwin\n' ;;
        x86_64|amd64)  printf 'x86_64-apple-darwin\n' ;;
        *) err "unsupported macOS architecture: $arch_name" ;;
      esac
      ;;
    Linux)
      case "$arch_name" in
        x86_64|amd64)  printf 'x86_64-unknown-linux-gnu\n' ;;
        aarch64|arm64) printf 'aarch64-unknown-linux-gnu\n' ;;
        *) err "unsupported Linux architecture: $arch_name" ;;
      esac
      ;;
    MINGW*|MSYS*|CYGWIN*)
      case "$arch_name" in
        x86_64|amd64) printf 'x86_64-pc-windows-msvc\n' ;;
        *) err "unsupported Windows architecture: $arch_name" ;;
      esac
      ;;
    *)
      err "unsupported operating system: $os_name"
      ;;
  esac
}

download_file() {
  url="$1"
  dest="$2"
  if command -v curl >/dev/null 2>&1; then
    case "$url" in
      file://*) curl -fsSL -o "$dest" "$url" ;;
      *)        curl -fsSL --retry 3 --retry-delay 2 -o "$dest" "$url" ;;
    esac
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$dest" "$url"
  else
    err "neither curl nor wget is installed"
  fi
}

compute_sha256() {
  file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print tolower($1)}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print tolower($1)}'
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 "$file" | awk '{print tolower($NF)}'
  else
    err "no SHA-256 utility found (need sha256sum, shasum, or openssl)"
  fi
}

TARGET="$(detect_target)"
BIN_SUFFIX=""
case "$TARGET" in
  *-windows-msvc) BIN_SUFFIX=".exe" ;;
esac

if [ -z "$BASE_URL" ]; then
  if [ "$VERSION" = "latest" ]; then
    BASE_URL="https://github.com/$REPO/releases/latest/download"
  else
    case "$VERSION" in
      v*) TAG="$VERSION" ;;
      *)  TAG="v$VERSION" ;;
    esac
    BASE_URL="https://github.com/$REPO/releases/download/$TAG"
  fi
else
  BASE_URL="${BASE_URL%/}"
fi

ARCHIVE_NAME="kode-cli-${TARGET}.tar.gz"
CHECKSUMS_NAME="kode-cli-sha256sums.txt"

TMP_DIR="$(mktemp -d 2>/dev/null || mktemp -d -t 'kode-install')"
cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT INT TERM

ARCHIVE_PATH="$TMP_DIR/$ARCHIVE_NAME"
CHECKSUMS_PATH="$TMP_DIR/$CHECKSUMS_NAME"

log "Downloading $ARCHIVE_NAME from $BASE_URL ..."
download_file "$BASE_URL/$ARCHIVE_NAME" "$ARCHIVE_PATH"

if [ "$VERIFY_CHECKSUM" = "1" ]; then
  log "Verifying SHA-256 checksum ..."
  download_file "$BASE_URL/$CHECKSUMS_NAME" "$CHECKSUMS_PATH"
  expected_hash="$(awk -v target="$ARCHIVE_NAME" '
    {
      name = $2
      sub(/^\*/, "", name)
      sub(/^\.\//, "", name)
      if (name == target) {
        print tolower($1)
        exit
      }
    }
  ' "$CHECKSUMS_PATH")"
  [ -n "$expected_hash" ] || err "checksum entry for $ARCHIVE_NAME not found in $CHECKSUMS_NAME"
  actual_hash="$(compute_sha256 "$ARCHIVE_PATH")"
  if [ "$actual_hash" != "$expected_hash" ]; then
    err "SHA-256 mismatch for $ARCHIVE_NAME (expected $expected_hash, got $actual_hash)"
  fi
fi

EXTRACT_DIR="$TMP_DIR/extract"
mkdir -p "$EXTRACT_DIR"
tar -xzf "$ARCHIVE_PATH" -C "$EXTRACT_DIR"

mkdir -p "$INSTALL_DIR"

for bin_base in kode kode-memory kode-memory-mcp; do
  bin_name="${bin_base}${BIN_SUFFIX}"
  src_bin="$EXTRACT_DIR/$bin_name"
  [ -f "$src_bin" ] || err "expected binary $bin_name missing from $ARCHIVE_NAME"
  chmod 0755 "$src_bin"
  if [ "$(uname -s 2>/dev/null || true)" = "Darwin" ] && command -v xattr >/dev/null 2>&1; then
    xattr -d com.apple.quarantine "$src_bin" 2>/dev/null || true
  fi
  stage_bin="$INSTALL_DIR/.${bin_name}.tmp.$$"
  cp -f "$src_bin" "$stage_bin"
  chmod 0755 "$stage_bin"
  mv -f "$stage_bin" "$INSTALL_DIR/$bin_name"
done

INSTALLED_VER="$("$INSTALL_DIR/kode${BIN_SUFFIX}" --version 2>/dev/null || echo "kode")"
log "Installed $INSTALLED_VER (kode, kode-memory, kode-memory-mcp) to $INSTALL_DIR"

case ":${PATH:-}:" in
  *":$INSTALL_DIR:"*) ;;
  *)
    printf '\nTo add %s to your PATH, add this line to your shell profile (~/.zshrc or ~/.bashrc):\n' "$INSTALL_DIR"
    printf '  export PATH="%s:$PATH"\n' "$INSTALL_DIR"
    ;;
esac
