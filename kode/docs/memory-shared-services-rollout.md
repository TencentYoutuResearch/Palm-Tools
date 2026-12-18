# Shared memory rollout and recovery

The default enrollment and shadow lists are empty. Existing owner-selected
registrations remain active. The offline fallback defaults to enabled and
requires an enabled Kode GUI session. No vault migration is involved.

## Enroll a backend

After release approval, edit `memory-runtime.json` beside
`workbench-connection.json` on the target host. Preserve unrelated keys.
The following example enrolls only CodeBuddy at the next engine startup
with automatic setup enabled.

```json
{
  "shared_services_default": ["codebuddy"],
  "shared_services_shadow": ["codebuddy"],
  "shared_services_offline_fallback": true
}
```

Setup requires an available recovery binary. It preserves a managed
`memory` entry or installs it before registering `kode-shared-services`.
Foreign entries stop enrollment. Only successfully configured backends enter
`shared-mcp.json`. Keep both registrations and the desktop
`kode-memory-mcp` sidecar for at least two releases.

Add one cohort at a time, retaining the previous keys only after verification.

1. Start with `codebuddy`. Check `kode status`, then run a scoped search and
   propose a test note in a disposable vault. Reopen the vault and confirm
   exactly one pending note.
2. Add `claude`, `claude-internal`, and `tclaude`. Check wrapper-specific homes
   and confirm DSH advertises memory once.
3. Add `codex` and `tcodex`. Compare hook commands and the trusted hash before
   and after setup. Verify search and propose in an interactive session with
   no extra approval and confirm owner review tools remain disabled.
4. Add `cursor` and `antigravity`. Verify dynamic `${env:KODE_SESSION_ID}`
   and other markers resolve separately for two sessions.
5. On SSH/headless installations use the remote installation's local
   `kode --kode-memory-mcp` when the dedicated sidecar is absent. GUI
   enrollment is local to its host. Never copy a GUI owner credential.

Run `kode-memory heal-runtime --dry-run` before and after upgrades. Inspect
`memory_runtime` in `kode status`. In the vault's `.kode/metrics.jsonl`,
`memory_shadow` reports whether ordered IDs, scopes and snippets match.
A null value means comparison failed. Investigate differences before expansion.
Shadow reads use the existing local index without recording a second recall.
They run only on successful shared searches. The timing metric excludes
the additional comparison.

## Roll back one backend

```sh
kode-memory heal-runtime --rollback-shared codebuddy
```

This removes the selected backend from enrollment, shadowing and the active
marker. The running shared helper checks the marker on each memory call and
uses the local review-gated implementation after removal. New GUI sessions
use the retained standalone registration. For an older application, roll back
all enrolled backends first, verify the standalone command resolves, and then
use the approved previous package. Keep the vault and pending files intact.

Enrolled helpers also roll back on a SQLite busy error, three successful
transport fallbacks within 60 seconds, or a nearest-rank p95 above 200 ms
over the last 100 memory calls after at least 20 samples. Windows are per
helper process. Look for `shared_services_rollback` with `ok: true`. A failed
rollback requires checking directory permissions and retrying the command.
