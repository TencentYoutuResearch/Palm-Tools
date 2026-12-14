#!/usr/bin/env bash
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OUTPUT="$HERE/../../target/electron-sidecars/mac-notifications.node"
mkdir -p "$(dirname "$OUTPUT")"
xcrun clang -mmacosx-version-min=11.0 -fobjc-arc -bundle -undefined dynamic_lookup -framework Foundation -framework UserNotifications \
  -arch "$(node -p 'process.arch === "arm64" ? "arm64" : "x86_64"')" \
  -I "$HERE/node_modules/node-api-headers/include" "$HERE/mac-notifications.m" -o "$OUTPUT"
