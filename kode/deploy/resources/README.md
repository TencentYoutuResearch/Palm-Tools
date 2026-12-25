# Bundled Linux deployment resources
#
# Place the built musl archive here before running a GUI release build:
#   kode-remote-memory-bridge-linux-musl.tar.gz
#
# The tarball is produced by:
#   bash deploy/build-remote-memory-bridge.sh --musl
# The script auto-copies its artifact into this directory. It contains the
# unified `bin/kode` binary used for both Remote Bridge / SSH Host deployment
# and self-service Cloud Sync (`kode sync-server`) deployment.
#
#
# The archive carries a BUILD-INFO file naming the hash of the sources it was
# built from. apps/shell-electron/package.mjs recomputes that hash from the
# tree being packaged and refuses an archive built from other sources; see
# deploy/linux-bundle-source.mjs. Rebuild instead of copying an older archive
# here.
#
# Electron and Tauri both package this directory as resources/.
