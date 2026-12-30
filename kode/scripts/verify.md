# Change-based verification

Run from any directory using the path to the script.

    node kode/scripts/verify.mjs --base origin/main --tier auto --dry-run --json

The script selects checks from committed changes in the merge-base diff. Remove
the dry-run flag to execute the plan. JSON mode writes the plan and results to
stdout and sends check output to stderr. Failed checks produce a nonzero exit.

Auto runs the relevant GUI check/build, DSH unit tests, Electron unit tests,
and Rust check/library tests. It also selects Rust integration tests when a
crate's test directory changes. Explicit tiers select the named checks for
the changed projects. The all tier includes the Electron walkthrough when
the Electron shell changed. Install each project's usual dependencies before
executing its checks.

# Cross-language guard tests

`single-source-guard.test.js` and `subsecond-timers.test.js` scan the Rust
crates, the DSH sources and both desktop shells for violations that a
package-local suite cannot see. Auto plans both whenever the diff touches
`kode/crates/`, `kode/integrations/dsh/`, `kode/apps/gui/` or
`kode/apps/shell-electron/`. A DSH diff runs them as part of its `npm test`
suite; any of the other three areas gets a targeted `node --test` command with
just those two files. Mixed diffs still plan them once. A documentation-only
diff (`*.md`, `kode/docs/**`, ...) plans neither guard.

The check that runs the guards is marked with their file names in the JSON plan
and receives `KODE_GUARD_BASE`, the same ref `--base` used for the merge-base
diff. `single-source-guard.test.js` reads it to refuse a baseline that grew
against anything but that commit; an inherited `KODE_GUARD_BASE` is overridden
for these checks. In `--dry-run --json` the `env` field of the guard check shows
the value that a real run would pass.

    node kode/scripts/verify.mjs --base github/main --tier unit --dry-run --json
    node --test kode/integrations/dsh/test/single-source-guard.test.js \
      kode/integrations/dsh/test/subsecond-timers.test.js

# Baseline before opening or merging a pull request

Two gates run before the planned checks and stop them when they fail. Both
fetch `github/main` first; `--main` names another ref and `--no-fetch` skips
the fetch.

    node kode/scripts/verify.mjs --pre-pr --tier auto --dry-run --json
    node kode/scripts/verify.mjs --pre-merge --tier auto --body-file pr.md --json

`--pre-pr` requires that `main` merges into the branch without conflicts. A
branch that is behind `main` is reported and allowed.

`--pre-merge` also requires that the branch contains the current `main`, so
that the tree which was validated is the tree the merge produces. With
`--body-file` the PR body is checked as well, and its `base_sha` must be the
commit that `main` names. A validation that ran on an older `main` is refused,
whatever `--strict` says. The body check alone:

    node kode/scripts/check-pr-local-validation.mjs --body-file pr.md --main github/main

In both modes the diff that selects the planned checks is taken against
`main`. A failing gate plans no checks: there is nothing to validate on a tree
that cannot merge.

# PR local validation block

Pull request bodies should carry a structured validation section so reviewers
can see what was actually run. `kode/scripts/check-pr-local-validation.mjs`
checks it from the pull request event payload in the lightweight PR job. The
check warns on drafts and blocks incomplete ready PRs of every type, including
features. Moving a draft to ready runs the check again. Use `--strict --diff-base
github/main` locally. Changes to kode-memory, kode-core, kode-protocol or
kode-relay-protocol require a Consumers line. Rust changes require a command
using verify.mjs, --workspace or desktop-engine.

From kode, run `node scripts/verify.mjs --pre-pr --tier auto --ratchet`.
Lint checks all features and targets outside kode-gui, then checks kode-gui
separately for Tauri changes. For desktop and protocol changes, include
`cargo test --locked -p kode-engine -p kode-cli --features desktop-engine`
and `cargo test --locked -p kode-protocol` as applicable.
After tests pass, before parking code in needs_user for manual review, run
`git push` and `gh pr create --draft --base main` (or reuse the existing PR).
Record the link on the task and in the worktree checkpoint.

    ## Local validation

    - base_sha: `1646c8f7`
    - commands: `node --test kode/scripts/check-bare-cjk.test.mjs`, `git diff --check`
    - passed: 5, failed: 0, skipped: 0

`Validation` / `Verification` headings, fenced commands and count-first
wording (`1854 tests, 1812 pass, **0 fail**, 41 skipped`) are also accepted.
The six required fields are the section, `base_sha`, commands, passed, failed
and skipped; counts from other sections do not count.

    node kode/scripts/check-pr-local-validation.mjs --body-file body.md --json
    node --test kode/scripts/check-pr-local-validation.test.mjs

# Localization artifact checks

`npm run i18n:check` in `kode/integrations/dsh` is the PR translation gate. It
validates `locale/table/messages.json`: declared languages and labels, the
`zh`/`en` baselines, balanced `{name}` placeholders, empty/newline/invisible
characters, partner-template and SSH deploy display copy, and every `kodeT()`
key used by the Client.

`locale/table/TABLE.md` and `locale/table/COVERAGE.md` are not PR artifacts.
`TABLE.md` only mirrors `messages.json`, which `i18n:check` validates directly.
`COVERAGE.md` comes from `npm run i18n:report`, which walks the Client sources
and embeds their line numbers. Two PRs that each add copy rows used to
regenerate `TABLE.md` and then conflict on it, and any unrelated source edit
makes `COVERAGE.md` stale. Both are release/manual snapshots: `i18n:check`
emits an advisory note when one is stale and never fails. The release workflow
regenerates both from the release sources and publishes them as the
`i18n-table.md` and `i18n-coverage.md` assets. Locally, run `npm run
i18n:table` or `npm run i18n:report` during release prep or when starting a
localization walk-through. Do not regenerate either in a routine PR.

    npm run i18n:check
    npm run i18n:table            # release prep / manual snapshot only
    npm run i18n:report           # release prep / manual walk-through only
    node --test test/i18n-table.test.js

# Host CSS override geometry checks

`kode/integrations/dsh/src/agent-client/styles.js` overrides upstream DSH
layout custom properties (for example `--dsh-chat-end-reserve`), z-index
stacking and the conversation wallpaper/scene layers. Static CSS text matches
cannot catch a cascade or `:has()` regression: #265, #268 and #272 were reworks
caused by checking an override in only one DOM state.

Any PR that changes those overrides must add or extend a headless Chrome
multi-state geometry assertion in `kode/integrations/dsh/test/`. The reference
pattern is `test/dock-reserve-ui.test.js` (#272): `runtimeCss()` evaluates
`styles.js` in a `vm` sandbox to get the exact runtime CSS, `upstreamCss`
reproduces the upstream custom-property chain shipped after the Kode style tag,
and `test/headless-chrome.js` (`resolveChrome()` + `headlessArgs`) opens a
temporary HTML fixture with `--dump-dom` (or `--screenshot` for pixel checks).

Minimum requirements:

- Assert `getComputedStyle()` values *and* `getBoundingClientRect()` geometry
  from Chrome, not just CSS source text.
- Cover at least three states: override active, the same fixture with the Kode
  style tag disabled (upstream baseline), and each guard state that must keep
  upstream geometry (real docked session panel, opened right sidebar, different
  platform/locale where relevant).
- Assert collateral geometry explicitly: reserve/inset, padding/margin,
  transcript and composer width/position, stacking or `z-index` of the changed
  layer, and wallpaper `background-size` / `::before` content when a wallpaper
  layer is touched.
- Skip gracefully when `resolveChrome()` returns null so `npm test` remains
  runnable without a browser; local validation and CI runs should have Chrome
  installed so the assertions really execute. New files under `test/*.test.js`
  are picked up by `npm test` automatically.

The PR job emits an advisory notice for `styles.js` and `COVERAGE.md` changes;
it does not gate on them.

A test that drives a long-lived Chrome (DevTools over CDP) starts it with
`launchHeadlessChrome()` from `test/headless-chrome.js` and ends with the
`close()` it returns. Chrome's helpers outlive the browser process and keep
writing into the profile, so `close()` stops the whole process group, waits for
it and only then removes the profile. `single-source-guard.test.js` rejects a
test that gives Chrome a DevTools endpoint or starts it with a profile itself,
touches the raw process behind the launcher, or removes the profile itself (the
`chrome-spawn`, `chrome-signal` and `chrome-profile-rm` rules). A one-shot
`--dump-dom` call runs to completion before `execFileSync` returns and needs no
launcher.

The pull request job runs the whole DSH suite, browser tests included, and
fails when Chrome is missing instead of running with those tests skipped.

The browser tests run on macOS and on the ubuntu PR runner, which render text
differently: the ubuntu image installs no CJK font, so Chinese glyphs are
drawn as narrow notdef boxes (about 0.75em). Assert text geometry against the
element's own unconstrained text width or against its container, never
against an absolute pixel width; `test/session-panel-board-header-ui.test.js`
measures a copy of the title laid out at `width: max-content` for this.
Editing shortcuts follow the platform the page reports through
`navigator.platform` (Command on Apple systems, Control elsewhere; CDP key
modifiers Meta = 4 and Ctrl = 2). Derive the accelerator from the page as
`test/composer-recall.test.js` does for undo;
`test/browser-test-platform-guard.test.js` rejects an undo or redo keystroke
that carries a literal modifier mask.

# Workflow structure guard

GitHub Actions has no test runner for a workflow file, and a condition that
is wrong for a job result nobody has seen yet is noticed only when the notice
it guards does not arrive. A matrix job with a leg that was never assigned a
runner reports `abandoned` in `needs.<job>.result`, for the whole matrix even
when another leg failed a test. The main failure notice listed `failure` and
`cancelled`, so it stayed silent in ten runs between 51526147020 and
51769796887; the last of them hid a failed Windows test behind `abandoned`.

`kode/scripts/workflow-guard.mjs` reads ci.yml, release.yml and pr-checks.yml,
evaluates their expressions against job results that have happened, and
reports a problem when:

- a failure notice does not wait for every other job, or stays skipped for
  any result but `success` of a job that should trigger it;
- the legs that run on the scarce `macos-15` runner do not share one
  job-level concurrency group per workflow;
- release.yml does not allow every permission a ci.yml job asks for (GitHub
  refuses to start a reusable workflow otherwise);
- the `changes` job narrows a matrix by anything but the macOS leg, or
  `verify-plan` names a job that ci.yml no longer runs on that runner;
- a `cargo test` runs without `--no-fail-fast`, which hides every test
  binary after a failing one;
- a job that publishes runs for any result but `success` of what it depends
  on, or the release notice lists failures by name;
- the lightweight PR job stops running the guard.

Parsing the workflows needs Ruby (psych) or Python (PyYAML). `verify.mjs`
plans both commands when a workflow file or one of the scripts changes, and
the lightweight PR job runs the tests.

    node kode/scripts/workflow-guard.mjs
    node --test kode/scripts/workflow-guard.test.mjs kode/scripts/main-ci-notice.test.mjs

The main notice is `kode/scripts/main-ci-notice.mjs`. It lists every job that
did not succeed from the jobs API and names a leg cancelled before a runner
was assigned as abandoned; when the API cannot be read it lists the `needs`
results and says what they hide.

Lint the workflow syntax and expressions with actionlint:

    go run github.com/rhysd/actionlint/cmd/actionlint@v1.7.12 .github/workflows/*.yml

# Bare Chinese literal scan

The same PR job scans changed JS/JSX/TS files for Chinese string literals that
are not wrapped in `kodeT()`. Comments, regexes, test/fixture directories and
generated bundles are ignored. Exceptions are explicit: exact, file-scoped
literals in `kode/scripts/bare-cjk-allowlist.json` (product names, protocol
text, asset directory names) or a `// i18n-allow-next-line: <reason>` comment
immediately above the literal. The workflow runs with `--warn` until the
existing client catalogs are migrated; omit `--warn` to make it a hard gate.

    node kode/scripts/check-bare-cjk.mjs --base HEAD^1 --warn
    node --test kode/scripts/check-bare-cjk.test.mjs

# Relay state and node directory

Set KODE_RELAY_STATE_DB to a SQLite file on a persistent volume to retain the
registry and command receipts across relay restarts. Use one active relay per
file. The relay starts with devices offline and increments their fencing
epochs. An unsettled command can replay when its desktop reconnects with the
same boot ID and the command is still within its delivery window. Desktop
session content and the live event stream remain process-local. The SQLite
file contains command payloads and should have restricted access.

The node listing exposes a canonical ID alongside legacy IDs. The query
parameter searches names and aliases. For scheduling, required_capabilities
and repo restrict results to compatible online nodes. REST accepts a
comma-separated capability list and the tool accepts an array. Repo filters
match owner/repo slugs from registered workspaces' Git origin URLs.

# Host-local memory

Add host_local: true to a fact's YAML frontmatter to exclude it from automatic
Git commits. The sync report counts such files in skipped_host_local. A
tracked fact that becomes host-local is removed from the index and kept on
disk. Existing remote Git history retains any content already pushed.

# Evolution evaluation

Use the offline evaluator to inspect runtime outcomes and generate proposals
for human review. Use `verify.mjs` to run checks for a proposed code change.

    node kode/scripts/eval-evolution.mjs --metrics fixture/metrics.jsonl \
      --facts-dir fixture/facts --pending-dir fixture/pending \
      --roles-json fixture/roles.json --repo . --days 7 --format markdown
    node --test kode/scripts/eval-evolution.test.mjs

All options are optional. By default the evaluator reads
`~/.kode-memory/.kode/metrics.jsonl` and the `vault/facts` and `vault/pending`
directories under `~/.kode-memory`. Use `--format json` for machine consumers.
The selected window applies to funnel events, review events and Git hotspots.
Memory counts reflect the current snapshot. The evaluator reconstructs
30-day recall counts from metrics or uses counts in exported frontmatter.

Export the admin-authenticated `GET /api/v1/messaging/evolution/roles` response
as a JSON array. The endpoint accepts `?repo=owner/repo` and reports retained
attempts with known role IDs. Task state and helper reports provide completion
evidence, while runtime exits count as failures in the absence of completion.
Success rates use resolved attempts. Two successive failed attempts mark a
profile degraded even during cold start. Rework counts subsequent retained
sessions assigned to the same task. Missing repository identity appears as
`unknown`. Duration statistics cover resolved attempts with observable timings.

The evaluator reads files and Git history and prints to stdout. Its proposals
require human review.

## Relay SQLite persistence

Mount a persistent volume at `/var/lib/kode-relay` in production. Verify that
`state.db` and the stored PA state survive container replacement with the same
volume.
