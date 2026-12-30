#!/usr/bin/env bash
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
fixture=$(mktemp -d)
trap 'rm -rf "$fixture"' EXIT
cd "$fixture"
mkdir -p apps/shell-electron apps/gui/dist integrations/dsh
cp "$root"/apps/shell-electron/{build.sh,layer-hash.mjs} apps/shell-electron/
HERE="$fixture/apps/shell-electron"
ROOT="$fixture"
FAST=1
eval "$(sed -n '/^layer() {/,/^}/p' "$HERE/build.sh")"
build_gui() { echo gui >> builds; echo output > apps/gui/dist/index.html; }
build_dsh() { echo dsh >> builds; }
run_layers() {
  layer gui apps/gui apps/gui/dist
  layer dsh integrations/dsh
}
run_layers
run_layers
[[ $(cat builds) == $'gui\ndsh' ]]
echo changed > apps/gui/input
run_layers
[[ $(tail -1 builds) == gui ]]
echo changed > integrations/dsh/input
run_layers
rm apps/gui/dist/index.html
run_layers
[[ $(cat builds) == $'gui\ndsh\ngui\ndsh\ngui' ]]
echo 'Layer reuse, independent invalidation and missing output checks passed'
