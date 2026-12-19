# E2E coverage ledger

Run these commands from `kode/apps/shell-electron` when reviewing a release
range. The loop is manual.

1. Run `npm run walkthrough:delta -- --range v0.2.23..origin/main --output /tmp/kode-walkthrough-verify/delta.json`.
   Start with the highest-scoring files in `unmapped_hotspots` and
   `checkpoint_reinforcements`. Review their commits and the ledger's
   assertion text before extending a check.
2. Extend the relevant module and its ledger entry. Source globs associate
   changes with a checkpoint. A match is an indication to review, and the
   assertion list records what the test actually verifies. Use `npm test` to
   check the registry and analyzer.
3. Run `npm run walkthrough` with the current development engine, built GUI,
   and bundled DSH. Inspect the report, screenshots and diagnostics. Advance
   `baseline_commit` and `baseline_tag` following the verified upstream ref,
   then run `npm run walkthrough:delta -- --range <baseline_commit>..origin/main`
   to check the watermark.

The analyzer defaults to the baseline commit through HEAD. `--from-tag` and
`--to-tag` select endpoints and `--since` filters commit dates within the range.
It excludes merge summaries, test fixtures, generated locale tables, and
paths outside the desktop runtime. New surfaces, feature changes, repeated
fixes and changed-file counts contribute to ranking. Budgets in the ledger
are per-checkpoint planning estimates. Cold DSH dependency installation can
extend the run. Set `KODE_WALKTHROUGH_NPM_CACHE` to a dedicated test cache
to reuse downloads, and `KODE_WALKTHROUGH_REPORT_DIR` for artifacts.

The partner settings scenario opens Chat and Settings together before a main
session exists. It checks that the Fake ACP greeting uses one request, retains
the main session through settings save, and produces no renderer error.
