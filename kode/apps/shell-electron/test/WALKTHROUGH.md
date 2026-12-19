# Electron walkthrough

From `kode/apps/shell-electron`, run `npm run walkthrough` with the Electron
dependencies, built Svelte GUI, development Rust engine, and bundled DSH
available. Install the DSH integration's Node dependencies as well so the
walkthrough can run its Fake ACP server. Development overrides are `KODE_GUI_DIST`, `KODE_ENGINE_BIN`, and
`KODE_BUNDLED_EXTENSIONS_DIR`. On a fresh profile DSH may install dependencies
before opening the embedded view.

Set `KODE_WALKTHROUGH_REPORT_DIR` to retain `report.json`, renderer PNGs, and
`view-diagnostics.jsonl` in a known directory. Otherwise the runner prints
the path of a new temporary artifact directory. PNGs capture individual
Chromium renderers. They do not show native view stacking.

The current checkpoints cover real DSH cold start with a dead Chromium proxy,
native view restacking, sidebar browser sandboxing and background DOM
interaction, and native view occlusion while the shell Settings dialog is open.
The shared memory scenario seeds one pending proposal and one approved fact
through the desktop engine, then checks the DSH list and graph. macOS also
checks the actual usage island. The harness shares the
smoke runner's disposable profile and uses CDP without focus emulation.
Configure a graphical macOS runner for all four targets. Keep the command
opt-in while measuring cold install and runtime requirements on CI hosts.

The remote device scenario uses CDP Fetch for the DSH node endpoints and a
local HTTP fixture for the directory and transcript. It waits for the normal
directory poll while DSH is unfocused, verifies a plain web link and the
selected conversation, expands the child-session pill, and returns to the
local node. The fixture covers the DSH client at its Host API boundary.
