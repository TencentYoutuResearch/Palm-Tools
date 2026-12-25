#!/usr/bin/env bash
# Exercise the real bundle guard without Docker or a native app build: a bundle
# is accepted only when it was built from the sources in front of it.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
fixture=$(mktemp -d)
trap 'rm -rf "$fixture"' EXIT
export ROOT_DIR="$fixture"
mkdir -p "$fixture/deploy/resources" "$fixture/deploy"
info() { :; }
warn() { :; }
error() { echo "$*" >&2; exit 17; }
docker() { echo 'unexpected Docker invocation' >&2; exit 99; }
eval "$(sed -n '/^ensure_remote_bridge_bundle() {/,/^}/p' "$root/run.sh")"
LINUX_BUNDLE="$fixture/deploy/resources/kode-remote-memory-bridge-linux-musl.tar.gz"
# The guard runs over the fixture tree, so the test does not depend on what
# the repository's sources happen to be.
cp "$root/deploy/linux-bundle-source.mjs" "$root/deploy/vendor-macho.mjs" "$fixture/deploy/"
freshness="$fixture/deploy/linux-bundle-source.mjs"

# A bundle stamps itself with the hash of the real sources, as the build does.
bundle_with() {
  local stamp="$1"
  local stage="$fixture/stage"
  rm -rf "$stage"
  mkdir -p "$stage/bin"
  printf '%s\n' "$stamp" > "$stage/BUILD-INFO"
  printf 'kode' > "$stage/bin/kode"
  tar -C "$stage" -czf "$LINUX_BUNDLE" .
}
stamps() { node "$freshness" stamp; }

export KODE_USE_PREBUILT_LINUX_BUNDLES=1
bundle_with "$(stamps)"
ensure_remote_bridge_bundle
echo 'fresh prebuilt bundle accepted'

printf '{"schema":1,"source_hash":"%s"}\n' "$(printf '0%.0s' {1..64})" > "$fixture/stamp"
bundle_with "$(cat "$fixture/stamp")"
status=0
output=$(ensure_remote_bridge_bundle 2>&1) || status=$?
if [ "$status" -eq 0 ] || ! grep -q '不一致' <<<"$output"; then
  echo "a bundle built from other sources was accepted, or refused without saying why: $output" >&2
  exit 1
fi
echo 'stale prebuilt bundle refused'

# The explicit override lets it through, and says what it is doing.
status=0
output=$(KODE_ALLOW_STALE_LINUX_BUNDLE=1 ensure_remote_bridge_bundle 2>&1) || status=$?
if [ "$status" -ne 0 ] || ! grep -q 'KODE_ALLOW_STALE_LINUX_BUNDLE' <<<"$output"; then
  echo "the override was not honoured or not reported: $output" >&2
  exit 1
fi
echo 'override reported'

rm "$LINUX_BUNDLE"
status=0
output=$(ensure_remote_bridge_bundle 2>&1) || status=$?
if [ "$status" -eq 0 ] || ! grep -q '不一致' <<<"$output"; then
  echo "a missing bundle was accepted, or refused without saying why: $output" >&2
  exit 1
fi
echo 'missing prebuilt bundle refused'

# Without the prebuilt flag a bundle that does not match is rebuilt. What the
# build leaves behind is checked again before it is used: an archive that
# still is not a matching bundle is refused.
cat > "$fixture/deploy/build-remote-memory-bridge.sh" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
echo "fixture build ran"
resources="$(dirname "$0")/resources"
mkdir -p "$resources"
target="$resources/kode-remote-memory-bridge-linux-musl.tar.gz"
if [ "${FIXTURE_BUILD_RESULT:-invalid}" = fresh ]; then
  stage="$(mktemp -d)"
  node "$(dirname "$0")/linux-bundle-source.mjs" stamp > "$stage/BUILD-INFO"
  tar -C "$stage" -czf "$target" .
else
  printf 'not an archive' > "$target"
fi
STUB
chmod +x "$fixture/deploy/build-remote-memory-bridge.sh"
unset KODE_USE_PREBUILT_LINUX_BUNDLES
status=0
output=$(ensure_remote_bridge_bundle 2>&1) || status=$?
if [ "$status" -eq 0 ] || ! grep -q 'fixture build ran' <<<"$output"; then
  echo "a missing bundle was not rebuilt, or an invalid rebuild was accepted: $output" >&2
  exit 1
fi
echo 'an invalid rebuilt bundle is refused'
status=0
output=$(FIXTURE_BUILD_RESULT=fresh ensure_remote_bridge_bundle 2>&1) || status=$?
if [ "$status" -ne 0 ] || ! grep -q 'fixture build ran' <<<"$output"; then
  echo "a matching rebuilt bundle was refused: $output" >&2
  exit 1
fi
echo 'a matching rebuilt bundle is accepted'
echo 'Prebuilt bundle checks passed'
