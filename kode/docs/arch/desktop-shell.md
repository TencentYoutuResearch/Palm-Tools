# Desktop engine and replaceable shells

The Svelte renderer is built once. Tauri retains its native compatibility
adapter; Electron connects to the same Rust service implementation over an
authenticated local transport. No Electron process owns a session database,
extension registry, agent CLI, or workspace state.

```text
GUI (Svelte + xterm)             DSH / extension HTML
       | HostBridge                         | kodeHost / kodeDesktop
       +-------------------+----------------+
                           |
             Tauri shell or Electron shell
                 | in-process       | HTTP + WebSocket
                 +---------+--------+
                           |
                       kode-engine
          sessions / PTY / memory / workspaces / extensions
                           |
                kode-core / kode-bridge / kode-memory
```

## Audit and migration

| Service | Current owner |
| --- | --- |
| Session state, event routing, transport and 8 ms PTY coalescer | `kode-engine::{state,commands,transport,bridge}` |
| Workspace file/Git operations, persistence, workbench state, shared agents, remote hosts | `kode-engine::{workspace,persistence,workbench_state,shared_agents,endpoints,hosts_client,remote_workbench}` |
| Backend catalog/install/configuration; model usage; memory and MCP; plugins; cloud sync/deploy; SSH deployment | `kode-engine::{backend_admin,backend_install,backend_runtime,model_usage,memory,memory_mcp,plugins,cloud_sync,cloud_deploy,deploy}` |
| Extension registry, launch/stop, grant mint/revoke, UI feed, view URL resolution | `kode-engine::extensions` |
| Shell PTYs, SpecOps process lifetime, diagnostics, Palm capture page preparation | `kode-engine::{shell_pty,specops,diagnostics,palm_capture}` |
| Native Tauri-specific actions | `apps/gui/src-tauri`: window lifecycle, extension view geometry, model monitor windows, updates, screenshot/drag/clipboard UI, capture window and typed command adapters |
| Native Electron-specific actions | `apps/shell-electron`: daemon transport, window lifecycle, dialogs, views, notifications, native dictation and token island, isolated browser and capture window |

`kode-engine::host` supplies owned state handles, event sinks, and typed byte
channels without linking Tauri. `HostBridge` supplies the matching frontend
contract; `host_tauri.ts` is the only renderer module importing Tauri packages.
Shell-specific model-monitor geometry stays in the native adapter rather than
the usage collector. The existing remote `kode headless` deployment and its
wire protocol are unchanged. The CLI's optional `desktop-engine` feature keeps
desktop OS dependencies out of the Linux static remote distribution.

## Local transport v1

- An owned engine starts on an ephemeral **127.0.0.1** port. The bootstrap
  record travels only on the private inherited stdout pipe. Its random
  bearer token never reaches a renderer. Closing the parent's stdin pipe
  shuts down the owned daemon; an independent daemon instead writes its
  0600 connection document.
- `GET /desktop/v1/stream` upgrades with bearer authorization. It sends a
  `kode.json/v1` `connection.hello` containing a connection ID, event
  cursor, and desktop RPC/binary capabilities. JSON events use the shared
  `StreamEnvelope`; heartbeat records are ordered behind earlier events.
- `POST /desktop/v1/rpc/:connection/:command` uses the same bearer token and
  active connection. It calls an explicit typed command allowlist (not
  dynamic Rust or OS invocation). Parameters use the existing GUI command
  DTOs. Replies are `{result: ...}` or an HTTP error with `{error: ...}`.
- PTY frames are binary: four-byte unsigned big-endian channel ID followed
  by the original bytes. Unit channels use an empty payload. Output retains
  the engine's existing 8 ms coalescing path. The client sends input/control
  RPCs in FIFO order per PTY, not one global blocking queue.
- A single desktop connection owns the UI lease; a bounded transport queue
  closes the connection rather than silently discarding bytes. The shell
  reports disconnection and requires restart. This is not yet a hot PTY
  screen/scrollback migration protocol across desktop restarts.

The shell's GUI preload is available only to the owned `kode-app://gui/`
renderer. Extension views have a separate preload with narrow Promise IPC
and origin checks. Sidebar pages use an independent Chromium partition with
no native preload, Node integration, or inherited extension cookies; only
human-facing browser operations are exposed. The non-Electron DSH browser
keeps its existing frame/SSE path. The embedded browser's agent-control
integration remains separate.

## Build and run

Electron is the default desktop distribution. From `kode/` on macOS:

```sh
./run.sh app                 # Electron release .app, DMG and app ZIP
./run.sh open                # open the locally packaged Electron app
./run.sh electron-build      # shared Svelte bundle, engine, SpecOps and DSH
./run.sh electron            # launch an existing development build
./run.sh electron-dev        # build then launch Electron
./run.sh electron-package    # .app only, without constructing DMG/ZIP
./run.sh tauri-app           # explicit legacy Tauri packaging
./run.sh tauri-open          # open the Tauri bundle
./run.sh tauri-dev           # existing Tauri dev/HMR (also ./run.sh dev)
```

On Windows, run in PowerShell from `kode/`:

```powershell
./run-windows.ps1 -Command electron-package  # default, release portable app
./run-windows.ps1 -Command electron-build
./run-windows.ps1 -Command electron-dev
./run-windows.ps1 -Command electron
./run-windows.ps1 -Command tauri-package     # explicit legacy NSIS bundle
./run-windows.ps1 -Command tauri-build
./run-windows.ps1 -Command tauri-dev
```

npm `build` / `package` in `apps/shell-electron` also select the matching
native build script. Output is `target/electron-app/Kode-darwin-arm64/Kode.app`
(or `Kode-darwin-x64/Kode.app`) and `target/electron-app/Kode-win32-x64/Kode.exe`.
The macOS `app` command also builds or consumes the Linux remote bridge
resource, then stages the DMG and app ZIP under `target/electron-release`.
For fast local testing, `KODE_ELECTRON_PACKAGE_PROFILE=dev` selects debug
Rust artifacts. Both shells keep the same on-disk Kode configuration.

### Remote CI and desktop releases

Every desktop CI artifact is now Electron (macOS arm64 and Windows x64
debug packages, with packaged smoke checks). The release tag workflow builds
native Electron macOS arm64/x64 and Windows x64 packages, retaining the
headless CLI and Linux remote bridge jobs. Tauri still has macOS workspace
tests and Windows GUI build checks, but the remote workflows no longer
publish Tauri installers.

The same version stamp updates Cargo, the GUI, Tauri configuration, Electron
package manifest and both Electron lockfile root versions. Release macOS
artifacts are `.dmg` and `.app.zip`; Windows ships a per-user NSIS installer
(`kode_<version>_x64-setup.exe`), its `electron-win-x64.yml` update feed and
`.blockmap`, plus the existing portable `.zip` containing the complete Electron
app and Rust/Bun sidecars. Bundled DSH
resources are included; actual Windows DSH runtime behavior remains subject
to Windows validation. The release also embeds the separately built Linux
musl remote bridge.

When configured, the macOS release imports the Developer ID certificate,
uses Electron's nested signing support, checks every native sidecar and
helper, and notarizes/staples the app and DMG using the complete Apple
notarization credentials. Without the certificate it produces an ad-hoc
signed local-use build. Windows binaries and the installer are
Authenticode-signed (SHA-256 + RFC 3161) only when the certificate Secrets
are configured; otherwise the release explicitly marks itself unsigned.
macOS in-app updates use Squirrel.Mac with `electron-mac-<arch>.json`, and
Windows NSIS installs use `electron-updater`'s generic provider with
`electron-win-x64.yml`. These releases intentionally do not publish Tauri
updater signatures or `latest.json`; existing Tauri installation upgrades are
manual, not a cross-shell auto-update. See [Windows installer & updates](windows-installer-updates.md).
Explicit Tauri local packaging still supports its original signing options.

### Troubleshooting a slow browser after an app upgrade

A desktop upgrade does not overwrite an explicitly linked extension. A stale
`kode.new-ui` development link can therefore keep serving the old screenshot
client even when the packaged app contains the native Chromium bridge. Check
the active profile, development link, plugin stamp and both installed browser
client hashes before diagnosing Chromium performance:

```sh
cd integrations/dsh
node scripts/live-plugin.js status
# From the desired source checkout, refresh the browser client without
# restarting the shared DSH host; preview before applying.
npm run build:browser
node scripts/live-plugin.js sync --files packages/browser/client.js,node_modules/@kode/dsh-browser/client.js
node scripts/live-plugin.js sync --files packages/browser/client.js,node_modules/@kode/dsh-browser/client.js --apply
```

Rebuild the linked extension's own `dist/kode-extension` from the intended
checkout for subsequent launches (or deliberately switch back to the bundled
extension). Do not replace a user's development link silently. The live sync
updates the actual bundled dependency as well as the source copy; client-HMR
normally picks up the client change without restarting active sessions.

Quit one desktop before opening the other unless using an isolated
development profile.

To run the engine independently, build the CLI with the desktop feature:

```sh
cargo build -p kode-cli --features desktop-engine
target/debug/kode desktop-engine --connection-file /path/to/private/desktop.json
# from another terminal
KODE_ENGINE_ATTACH=/path/to/private/desktop.json ./run.sh electron
```

The parent directory must already exist; the connection document must not
exist before startup. The file is removed on graceful daemon shutdown. An
attached shell does not stop the independent process or its extension
backend processes when it exits. Use the existing cold session restore
behavior rather than attaching two GUI processes to the same live PTY.
The Rust engine and this protocol are also the entry points for a future
native Rust shell.

## Verification and remaining release work

```sh
cargo check -p kode-gui -p kode-cli --features kode-cli/desktop-engine
cargo test -p kode-engine -p kode-gui -p kode-protocol -p kode-cli \
  --features kode-cli/desktop-engine -- --test-threads=1
(cd apps/gui && pnpm check)
(cd integrations/dsh && npm test)
(cd apps/shell-electron && npm test && npm run smoke)
# Also start the real bundled DSH, in a disposable profile:
(cd apps/shell-electron && KODE_ELECTRON_SMOKE_DSH=1 npm run smoke)
(cd apps/shell-electron && KODE_ELECTRON_SMOKE_ATTACH=1 npm run smoke)
```

The smoke launcher isolates memory, workbench, cloud, SSH host registry and
extension data. Normal smoke exercises renderer RPC, a real PTY and native
extension/panel/browser views; optional DSH smoke installs/starts the
actual bundled runtime. The release signing path is enabled by configured Apple credentials; the
Electron in-app updater remains follow-up work.
Native camera/dictation/notification authorization and multi-display notch
behavior require manual macOS verification.
