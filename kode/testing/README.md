# Kode verification

Run `node kode/scripts/verify.mjs --base origin/feat/partner-evolution --tier auto` from the repository root. The planner uses the committed diff from the merge base. `--tier all` includes the slower checks mapped to that diff. Use `--dry-run --json` to review the plan. JSON counts command invocations per tier and includes each result, elapsed time, and failures.

| Layer | Checks |
| --- | --- |
| 1. Fast feedback | `lint` and `unit` run package checks, targeted tests, and the regression ledger. Rust checks clear inherited desktop runtime settings. |
| 2. Contracts | `contract` runs the zero-dependency validator against the schemas in `kode/contracts/schemas`, including fixed-seed boundary cases and legacy fixtures. |
| 3. Integration | `integration` runs mapped application builds and Rust integration tests. The invariant ledger links production surfaces to regression evidence across layers. |
| 4. Desktop E2E | `e2e` runs the mapped Electron walkthrough. In `kode/apps/shell-electron`, `npm test` checks the coverage ledger and `npm run walkthrough:delta` reports hotspots for review. `linked_invariants` points to lower-layer evidence for adjacent behavior. |
| 5. Formal | `formal` routes changes under `kode/formal` to the checker tests when those files are present on the branch. |

Each new regression can add an invariant with its source PR, affected paths, and existing test file references. Run `node kode/scripts/ratchet.mjs --strict --base origin/feat/partner-evolution` to check the ledger and gate bug-fix ranges that change production code without touching regression evidence. Add `--title "Fix: example"` to check a PR title if the commit subjects use different wording. `verify.mjs --ratchet` also runs the ratchet in reporting mode after the selected tiers.

The role contract uses the camelCase fields emitted by Rust Serde and the DSH catalog, including `permissionCeiling`, `readOnly`, `maxDepth` and `maxChildren`. The memory contract applies to decoded frontmatter and the message contract applies to the DSH send result. The resolved message wire omits `interrupt` when true. At send time an omitted request flag queues peers and interrupts parent/child messages by default.

`kode/scripts/eval-evolution.mjs` reports role health and defect hotspots. Its unit tests cover the default exclusion of generated files and lockfiles. Use its hotspot output with `walkthrough:delta` when choosing regression evidence.
