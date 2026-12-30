#!/usr/bin/env bash
# Build, verify and collect the native-host Electron macOS application.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
EXPECTED_MACHO="${EXPECTED_MACHO:-$(uname -m)}"
case "$EXPECTED_MACHO" in
  arm64) ELECTRON_ARCH=arm64; RELEASE_ARCH=aarch64 ;;
  x86_64) ELECTRON_ARCH=x64; RELEASE_ARCH=x86_64 ;;
  *) echo "Unsupported macOS architecture: $EXPECTED_MACHO" >&2; exit 1 ;;
esac
VERSION="$(node -p 'require("./apps/shell-electron/package.json").version')"
OUT="${KODE_ELECTRON_ASSETS_DIR:-$ROOT/target/electron-release}"
if [[ "${KODE_FAST_APP:-0}" != 1 ]]; then
  mkdir -p "$OUT"
  NAME="kode_${VERSION}_${RELEASE_ARCH}"
  # Never leave old same-version outputs looking like a successful new build.
  for asset in "$OUT/$NAME.app.zip" "$OUT/$NAME.dmg" "$OUT/electron-mac-$RELEASE_ARCH.json"; do
    if [[ -f "$asset" ]]; then unlink "$asset"; fi
  done
fi
bash apps/shell-electron/build.sh --package
APP="$ROOT/target/electron-app/Kode-darwin-$ELECTRON_ARCH/Kode.app"
RES="$APP/Contents/Resources"
test -s "$RES/resources/kode-remote-memory-bridge-linux-musl.tar.gz"
SIGNING=adhoc
if [[ -n "${KODE_ELECTRON_SIGN_IDENTITY:-}" ]]; then SIGNING=developer-id; fi
node deploy/verify-macos-bundle.mjs "$APP" "$EXPECTED_MACHO" "$SIGNING"
if [[ "${KODE_FAST_APP:-0}" == 1 ]]; then
  echo "Verified local app: $APP"
  exit 0
fi
# zip retains a complete signed .app and resource forks; DMG provides the
# standard drag-to-Applications installation experience.
ditto -c -k --sequesterRsrc --keepParent "$APP" "$OUT/$NAME.app.zip"
bash deploy/electron-dmg.sh build "$APP" "$OUT/$NAME.dmg"
if [[ -n "${KODE_ELECTRON_SIGN_IDENTITY:-}" ]]; then
  codesign --force --sign "$KODE_ELECTRON_SIGN_IDENTITY" --timestamp "$OUT/$NAME.dmg"
  codesign --verify --strict "$OUT/$NAME.dmg"
fi
if [[ -n "${APPLE_ID:-}" ]]; then
  xcrun stapler validate "$APP"
  xcrun notarytool submit "$OUT/$NAME.dmg" --apple-id "$APPLE_ID" --password "$APPLE_PASSWORD" --team-id "$APPLE_TEAM_ID" --wait
  xcrun stapler staple "$OUT/$NAME.dmg"
  xcrun stapler validate "$OUT/$NAME.dmg"
fi
hdiutil verify "$OUT/$NAME.dmg"
if [[ -n "${KODE_ELECTRON_SIGN_IDENTITY:-}" && -n "${KODE_RELEASE_TAG:-}" ]]; then
  node deploy/write-electron-mac-feed.mjs "$OUT" "$VERSION" "$RELEASE_ARCH"
fi
echo "Electron macOS release assets: $OUT/$NAME.{dmg,app.zip}"
