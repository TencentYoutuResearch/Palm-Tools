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

The native Agent adapters listed in `CLI_CONTRACT_ADAPTERS` in `kode/scripts/ratchet.mjs` (`kode/integrations/dsh/src/codex-session.js` and `codex-mailbox.js`) are held to a real CLI contract. A change to one of them must change a `kode/integrations/dsh/test/*-cli-contract.test.js` file in the same range, whatever the title: a fixture replays the configuration checks its author observed, and only the test that drives an installed `codex` shows that the CLI still agrees. The contract test takes the binary from `KODE_TEST_CODEX_EXECUTABLE` or `PATH` and is skipped where neither has one.

For `fix`/`refactor` ranges that change production code, the gate requires updated evidence that still exists in the checkout: a file under `kode/contracts/`, `kode/testing/invariants.json`, a JS/MJS `*.test.*` file, a `test`/`tests`/`__tests__` directory, `tests.rs`, or a Rust `*_tests.rs` sibling module. Rust test items added inside a production `.rs` file (an inline `#[cfg(test)] mod tests` block, or new `#[test]`/`#[tokio::test]` functions) also count, because the gate reads the `.rs` diff for added test items rather than relying on paths alone.

The role contract uses the camelCase fields emitted by Rust Serde and the DSH catalog, including `permissionCeiling`, `readOnly`, `maxDepth` and `maxChildren`. The memory contract applies to decoded frontmatter and the message contract applies to the DSH send result. The resolved message wire omits `interrupt` when true. At send time an omitted request flag queues peers and interrupts parent/child messages by default.

`kode/scripts/eval-evolution.mjs` reports role health and defect hotspots. Its unit tests cover the default exclusion of generated files and lockfiles. Use its hotspot output with `walkthrough:delta` when choosing regression evidence.

## Desktop DSH fixture regressions

The earlier `npm run test:desktop-runtime -- <extracted-dsh>` run reported 1,696 passed, five failed and 14 skipped.

| Failure | Fixture correction |
| --- | --- |
| Codex and Antigravity live delegation in `delegation-trigger.test.js` | Register the role profile in the Hub's agent authority and implement the fixture workspace's lookup and attach methods. A local-only profile was invisible to the Hub's role catalog. |
| GUI shared MCP in `gui-shared-mcp.test.js` | Seed the disposable descriptor's sibling `shared-mcp.json` with Codex membership and enable delegation for the plain GUI fixture. The shared MCP peer advertises queued-message support when claiming messages. |
| Scoped tools and receipt handling in `host.test.js` | Model unsupported inbox removal by omitting the API. The old stub mutated the queue then returned `undefined`, which reported unsupported cancellation after removing the input. The separate active-steering case explicitly requests interruption. |
| Claude handoff in `runtime-bridge.test.js` | Register the Claude fixture profile in its isolated Hub. A clean host can have no discovered Claude executable. |

The native tool and cross-Hub recovery fixtures also advertise queued-message support when claiming peer messages. These checks use temporary Hub databases and a fixture executable, independent of the user's CLI configuration.
