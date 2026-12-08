#!/usr/bin/env bash
# Exercise the real bundle guards without Docker or a native app build.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
fixture=$(mktemp -d)
trap 'rm -rf "$fixture"' EXIT
export ROOT_DIR="$fixture"
export TAURI_DIR="$fixture/tauri"
mkdir -p "$TAURI_DIR/resources"
info() { :; }
warn() { :; }
error() { echo "$*" >&2; exit 17; }
docker() { echo 'unexpected Docker invocation' >&2; exit 99; }
eval "$(sed -n '/^validate_prebuilt_linux_bundle() {/,/^# 全局初始化/{ /^# 全局初始化/d; p; }' "$root/run.sh")"
export KODE_USE_PREBUILT_LINUX_BUNDLES=1
printf 'fixture\n' > "$fixture/payload"
resource="$TAURI_DIR/resources/kode-remote-memory-bridge-linux-musl.tar.gz"
tar -czf "$resource" -C "$fixture" payload
# Later source timestamps must not invalidate same-run downloaded artifacts.
touch "$fixture/Cargo.toml" "$fixture/Cargo.lock"
ensure_remote_bridge_bundle
printf 'invalid archive\n' > "$resource"
if ( ensure_remote_bridge_bundle ) >/dev/null 2>&1; then
  echo 'corrupt bundle was accepted' >&2
  exit 1
fi
rm "$resource"
if ( ensure_remote_bridge_bundle ) >/dev/null 2>&1; then
  echo 'missing bundle was accepted' >&2
  exit 1
fi
echo 'Prebuilt bundle checks passed'
