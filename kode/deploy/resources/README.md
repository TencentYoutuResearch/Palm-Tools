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
# Electron and Tauri both package this directory as resources/.
