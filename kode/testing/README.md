# Testing changes in Kode

Run the verifier from the repository root with Node 22.20 or newer. It uses a
committed Git diff against the merge base. Select the target branch with
`--base` and preview the plan with `--dry-run --json`.

```sh
node kode/scripts/verify.mjs --base origin/feat/partner-evolution --tier all --dry-run --json
node kode/scripts/verify.mjs --base origin/feat/partner-evolution --ratchet
```

| Layer | What runs |
| --- | --- |
| 1 | The verifier plans lint and unit checks for the affected packages. Rust checks use an isolated runtime environment. |
| 2 | `node --test kode/contracts/validate.test.mjs` checks cross-language JSON shapes, legacy optional fields, safe integers, and the catalog byte budget. |
| 3 | `node kode/scripts/ratchet.mjs --strict` checks the evidence ledger. Add `--base <ref>` to report affected invariants and require test, contract, or ledger changes for production fixes. `--title` also checks an aggregate PR title when supplied with a base. |
| 4 | From `kode/apps/shell-electron`, run `npm test` for shell tests, `npm run walkthrough:delta` for the coverage report, and `npm run walkthrough` with isolated desktop build inputs for the live checks. `related_verification` in the walkthrough manifest links supplementary contract and backend tests. |
| 5 | The `formal` tier runs `node --test 'formal/checker/*.test.mjs'` from `kode` when a diff touches the formal checker. |

The `integration` tier runs GUI build and applicable Rust integration tests.
`auto` omits live desktop walkthroughs. Run `kode/scripts/eval-evolution.mjs`
for the read-only evolution report and its hotspot analysis. Register durable
bug fixes in `invariants.json` with the original PR and repository-relative
evidence paths.

## Desktop runtime compatibility report

The historical run was `npm run test:desktop-runtime -- <extracted-dsh>` from
`kode/integrations/dsh` on Node 24.22.3. Its saved TAP summary records 1,696
passing, five failing and 14 skipped tests.

| File and case | Failure and investigation |
| --- | --- |
| `delegation-trigger.test.js`, Codex user turns and steering | The real bridge catalog returned zero of the two configured roles. The test registers its custom profile in the JS fixture registry, while caller catalog resolution uses the bridge Agent authority to resolve exact profile IDs. |
| `delegation-trigger.test.js`, Antigravity user turns and steering | Same fixture and catalog mismatch as Codex. |
| `gui-shared-mcp.test.js`, GUI bootstrap and shared services | The MCP tools list omitted `kode_sessions_send` at bootstrap before any message assertions ran. Tool exposure depends on the isolated Rust process resolving GUI session identity and integration settings. The saved log does not establish which prerequisite failed. |
| `host.test.js`, scoped tools, inbox persistence and replies | The runtime-unsupported cancellation fixture removed the queued item and returned undefined, so the result reported unsupported but the queue was empty. The fixture now omits the optional removal API and retains its queue-size assertion. |
| `runtime-bridge.test.js`, missing source CLI to blank Claude target | The fixture expected a seeded Claude profile in the bridge Agent registry. The isolated backend had no such profile, so the test stopped before handoff. |

A fresh compatibility run requires a prepared extracted Desktop DSH runtime.
The Electron unit suite and walkthrough delta report can run independently.
