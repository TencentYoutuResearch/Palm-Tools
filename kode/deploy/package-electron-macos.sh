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
mkdir -p "$OUT"
NAME="kode_${VERSION}_${RELEASE_ARCH}"
# Never leave old same-version outputs looking like a successful new build.
for asset in "$OUT/$NAME.app.zip" "$OUT/$NAME.dmg" "$OUT/electron-mac-$RELEASE_ARCH.json"; do
  if [[ -f "$asset" ]]; then unlink "$asset"; fi
done
bash apps/shell-electron/build.sh --package
APP="$ROOT/target/electron-app/Kode-darwin-$ELECTRON_ARCH/Kode.app"
RES="$APP/Contents/Resources"
test -s "$RES/resources/kode-remote-memory-bridge-linux-musl.tar.gz"
# Require the actual target architecture, including every Electron helper and
# all Rust/Bun sidecars. screen-layout is a deliberately universal helper.
verify_arch() {
  local binary="$1" actual
  actual="$(lipo -archs "$binary")"
  if [[ "$actual" != "$EXPECTED_MACHO" ]]; then
    echo "Unexpected architecture for $binary: $actual" >&2
    exit 1
  fi
  codesign --verify --strict "$binary"
}
verify_arch "$APP/Contents/MacOS/Kode"
for binary in kode kode-memory kode-memory-mcp specops mac-notifications.node; do verify_arch "$RES/bin/$binary"; done
case " $(lipo -archs "$RES/bin/screen-layout") " in
  *" $EXPECTED_MACHO "*) ;;
  *) echo 'screen-layout is missing the target architecture' >&2; exit 1 ;;
esac
codesign --verify --strict "$RES/bin/screen-layout"
helper_count=0
while IFS= read -r -d '' helper; do
  verify_arch "$helper"
  helper_count=$((helper_count + 1))
done < <(find "$APP/Contents/Frameworks" -type f -path '*/MacOS/Kode Helper*' -print0)
test "$helper_count" -ge 3
codesign --verify --deep --strict --verbose=2 "$APP"
if [[ -n "${KODE_ELECTRON_SIGN_IDENTITY:-}" ]]; then
  for binary in "$APP" "$RES/bin/kode" "$RES/bin/kode-memory" "$RES/bin/kode-memory-mcp" "$RES/bin/specops" "$RES/bin/screen-layout" "$RES/bin/mac-notifications.node"; do
    codesign -dv --verbose=4 "$binary" 2>&1 | grep 'Authority=Developer ID Application:'
  done
fi
# zip retains a complete signed .app and resource forks; DMG provides the
# standard drag-to-Applications installation experience.
ditto -c -k --sequesterRsrc --keepParent "$APP" "$OUT/$NAME.app.zip"
staging="$(mktemp -d)"
trap 'rmdir "$staging/Applications" 2>/dev/null || true; if [[ -L "$staging/Applications" ]]; then unlink "$staging/Applications"; fi; if [[ -d "$staging/Kode.app" ]]; then /bin/rm -R "$staging/Kode.app"; fi; rmdir "$staging"' EXIT
ditto "$APP" "$staging/Kode.app"
ln -s /Applications "$staging/Applications"
hdiutil create -ov -format UDZO -volname Kode -srcfolder "$staging" "$OUT/$NAME.dmg"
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
