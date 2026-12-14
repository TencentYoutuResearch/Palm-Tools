#!/usr/bin/env bash
# Assemble or verify a macOS installer without launching Finder.
set -euo pipefail
deploy="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
scratch="$(mktemp -d)"
mountpoint="$scratch/mount"
mounted=false
cleanup() {
  if "$mounted"; then
    hdiutil detach "$mountpoint" || hdiutil detach -force "$mountpoint" || return 1
  fi
  rm -rf "$scratch"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

attach() {
  hdiutil attach -nobrowse -noautoopen -mountpoint "$mountpoint" "$@"
  mounted=true
}

detach() {
  hdiutil detach "$mountpoint"
  mounted=false
}

xcrun clang -Wno-deprecated-declarations -framework CoreServices "$deploy/dmg-alias.c" -o "$scratch/dmg-alias"
case "$1" in
  build)
    app="$2"
    output="$3"
    mkdir "$scratch/staging"
    ditto "$app" "$scratch/staging/Kode.app"
    ln -s /Applications "$scratch/staging/Applications"
    swift "$deploy/render-dmg-background.swift" "$scratch/staging/.background/background.png"
    cp "$deploy/icon.icns" "$scratch/staging/.VolumeIcon.icns"
    mkdir "$scratch/staging/.fseventsd"
    touch "$scratch/staging/.fseventsd/no_log"
    hdiutil create -format UDRW -fs HFS+ -volname Kode -srcfolder "$scratch/staging" "$scratch/writable.dmg"
    attach -readwrite -owners off "$scratch/writable.dmg"
    if setfile="$(xcrun --find SetFile 2>/dev/null || command -v SetFile)"; then
      "$setfile" -a C "$mountpoint" || true
    fi
    chflags hidden "$mountpoint/.background" "$mountpoint/.VolumeIcon.icns" "$mountpoint/.fseventsd"
    python3 "$deploy/dmg_layout.py" write "$mountpoint" "$scratch/dmg-alias"
    detach
    hdiutil convert "$scratch/writable.dmg" -format UDZO -o "$scratch/final.dmg"
    attach -readonly "$scratch/final.dmg"
    python3 "$deploy/dmg_layout.py" verify "$mountpoint" "$scratch/dmg-alias"
    detach
    mv "$scratch/final.dmg" "$output"
    ;;
  verify)
    attach -readonly "$2"
    python3 "$deploy/dmg_layout.py" verify "$mountpoint" "$scratch/dmg-alias"
    detach
    ;;
  *)
    echo 'Usage: electron-dmg.sh build APP OUTPUT.dmg | verify IMAGE.dmg' >&2
    exit 2
    ;;
esac
