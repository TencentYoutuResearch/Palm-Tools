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

if [ ! -d "$HERE/node_modules" ]; then (cd "$HERE" && npm ci --no-audit --no-fund); fi
if [ ! -d "$HERE/node_modules/electron/dist" ]; then (cd "$HERE" && npm exec -- install-electron); fi
if [ "$(uname -s)" = Darwin ]; then bash "$HERE/build-mac-notifications.sh"; fi
(cd apps/gui && pnpm install --frozen-lockfile && pnpm build)
cargo build --locked --profile "$CARGO_PROFILE" -p kode-cli --features desktop-engine -p kode-memory --bin kode --bin kode-memory --bin kode-memory-mcp
mkdir -p "$ROOT/target/electron-sidecars"
(cd apps/specops && pnpm install --frozen-lockfile && pnpm build:frontend && pnpm exec bun build src/cli/main.ts --compile --minify --outfile "$ROOT/target/electron-sidecars/specops")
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

if [ "$MODE" = "--package" ]; then
  node "$HERE/package.mjs" "$PROFILE"
fi
