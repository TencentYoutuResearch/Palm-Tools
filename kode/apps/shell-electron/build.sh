#!/usr/bin/env bash
# Build the same Svelte renderer and Rust engine for the Electron host.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
cd "$ROOT"
MODE="${1:-}"
PROFILE=debug
CARGO_PROFILE=dev
if [ "$MODE" = "--package" ] && [ "${KODE_ELECTRON_PACKAGE_PROFILE:-release}" != dev ]; then
  PROFILE=release; CARGO_PROFILE=release
fi
EXE=""
case "$(rustc --print host-tuple)" in *-windows-*) EXE=.exe;; esac

if [ ! -d "$HERE/node_modules" ]; then (cd "$HERE" && npm ci --no-audit --no-fund); fi
if [ ! -d "$HERE/node_modules/electron/dist" ]; then (cd "$HERE" && npm exec -- install-electron); fi
(cd apps/gui && pnpm install --frozen-lockfile && pnpm build)
cargo build --profile "$CARGO_PROFILE" -p kode-cli --features desktop-engine -p kode-memory --bin kode --bin kode-memory --bin kode-memory-mcp
mkdir -p "$ROOT/target/electron-sidecars"
(cd apps/specops && pnpm install --frozen-lockfile && pnpm build:frontend && pnpm exec bun build src/cli/main.ts --compile --minify --outfile "$ROOT/target/electron-sidecars/specops$EXE")
(
  cd integrations/dsh
  [ -d node_modules ] || npm ci --no-audit --no-fund
  npm run build:browser
  if [ "$(uname -s)" = Darwin ]; then node scripts/build-desktop-screen.js; fi
  node scripts/build-kode-extension.js
)
# Shared bundled extension directory follows the Tauri resource contract.
BUNDLED="$ROOT/apps/gui/src-tauri/resources/extensions"
mkdir -p "$BUNDLED"
# Replace only the built-in DSH copy, never any user-installed extension.
rm -rf "$BUNDLED/kode-new-ui"
cp -R "$ROOT/integrations/dsh/dist/kode-extension" "$BUNDLED/kode-new-ui"

if [ "$MODE" = "--package" ]; then
  STAGE="$ROOT/target/electron-resources"
  rm -rf "$STAGE"
  mkdir -p "$STAGE/gui" "$STAGE/bin" "$STAGE/resources"
  cp -R "$ROOT/apps/gui/dist/." "$STAGE/gui/"
  for name in kode kode-memory kode-memory-mcp; do
    cp "$ROOT/target/$PROFILE/$name$EXE" "$STAGE/bin/$name$EXE"
  done
  cp "$ROOT/target/electron-sidecars/specops$EXE" "$STAGE/bin/specops$EXE"
  cp -R "$ROOT/apps/gui/src-tauri/resources/." "$STAGE/resources/"
  cp "$ROOT/apps/gui/src-tauri/src/extensions/embed.js" "$STAGE/embed.js"
  if [ "$(uname -s)" = Darwin ]; then cp "$ROOT/integrations/dsh/assets/desktop/screen-layout" "$STAGE/bin/screen-layout"; fi
  (
    cd "$HERE"
    platform_args=()
    if [ "$(uname -s)" = Darwin ]; then
      platform_args=(--extend-info="$HERE/Info.plist" --icon="$ROOT/apps/gui/src-tauri/icons/icon.icns")
    fi
    npm exec -- electron-packager . Kode \
      --out="$ROOT/target/electron-app" --overwrite --asar \
      --app-bundle-id=com.tencent.kode.electron \
      --extra-resource="$STAGE/gui" --extra-resource="$STAGE/bin" \
      --extra-resource="$STAGE/resources" --extra-resource="$STAGE/embed.js" \
      "${platform_args[@]}"
  )
  test -d "$ROOT/target/electron-app" || { echo "Electron packager produced no application" >&2; exit 1; }
fi
