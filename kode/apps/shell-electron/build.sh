#!/usr/bin/env bash
# Build the same Svelte renderer and Rust engine for the Electron host.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
cd "$ROOT"
MODE="${1:-}"
FAST="${KODE_FAST_APP:-0}"
if [[ "$FAST" == 1 ]]; then
  export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$HOME/Library/Caches/kode/electron-cargo}"
  export CARGO_PROFILE_DEV_DEBUG="${CARGO_PROFILE_DEV_DEBUG:-0}"
  KODE_ELECTRON_PACKAGE_PROFILE="${KODE_ELECTRON_PACKAGE_PROFILE:-dev}"
fi
PROFILE=debug
CARGO_PROFILE=dev
if [ "$MODE" = "--package" ] && [ "${KODE_ELECTRON_PACKAGE_PROFILE:-release}" != dev ]; then
  PROFILE=release; CARGO_PROFILE=release
fi

if [ ! -d "$HERE/node_modules" ]; then (cd "$HERE" && npm ci --no-audit --no-fund); fi
if [ ! -d "$HERE/node_modules/electron/dist" ]; then (cd "$HERE" && npm exec -- install-electron); fi
# Keep the stamp local to this checkout. Remove it before any build, including
# non-fast builds, so an interrupted command can never publish a cache hit.
layer() {
  local name="$1" stamp="$ROOT/target/electron-layers/$1" key
  shift
  local inputs=("$HERE/build.sh" "$HERE/layer-hash.mjs" "$@")
  if [[ "$FAST" == 1 && -f "$stamp" ]]; then
    key=$(node "$HERE/layer-hash.mjs" "${inputs[@]}")
    if [[ "$key" == "$(cat "$stamp")" ]]; then
      echo "Reusing $name"
      return
    fi
  fi
  rm -f "$stamp"
  "build_$name"
  if [[ "$FAST" == 1 ]]; then
    mkdir -p "$(dirname "$stamp")"
    node "$HERE/layer-hash.mjs" "${inputs[@]}" > "$stamp"
  fi
}

build_notifications() { bash "$HERE/build-mac-notifications.sh"; }
build_gui() (cd apps/gui && pnpm install --frozen-lockfile && pnpm build)
build_specops() (cd apps/specops && pnpm install --frozen-lockfile && pnpm build:frontend && pnpm exec bun build src/cli/main.ts --compile --minify --outfile "$ROOT/target/electron-sidecars/specops")
build_dsh() {
  (
    cd integrations/dsh
    [ -d node_modules ] || npm ci --no-audit --no-fund
    npm run build:browser
    if [ "$(uname -s)" = Darwin ]; then node scripts/build-desktop-screen.js; fi
    npm run build:kode-extension
  )
  # Stage the built-in extension in the Electron resource tree.
  BUNDLED="$ROOT/deploy/resources/extensions"
  mkdir -p "$BUNDLED"
  # Replace only the built-in DSH copy, never any user-installed extension.
  rm -rf "$BUNDLED/kode-new-ui"
  cp -R "$ROOT/integrations/dsh/dist/kode-extension" "$BUNDLED/kode-new-ui"
}

mkdir -p "$ROOT/target/electron-sidecars"
if [ "$(uname -s)" = Darwin ]; then
  layer notifications "$HERE/build-mac-notifications.sh" "$HERE/mac-notifications.m" \
    "$HERE/package-lock.json" target/electron-sidecars/mac-notifications.node
fi
layer gui apps/gui apps/gui/dist
layer specops apps/specops target/electron-sidecars/specops
layer dsh integrations/dsh deploy/vendor-macho.mjs deploy/resources/extensions/kode-new-ui
# Cargo tracks all Rust inputs, including the bridge and build scripts.
cargo build --locked --profile "$CARGO_PROFILE" -p kode-cli --features desktop-engine -p kode-memory --bin kode --bin kode-memory --bin kode-memory-mcp

if [ "$MODE" = "--package" ]; then
  node "$HERE/package.mjs" "$PROFILE"
fi
