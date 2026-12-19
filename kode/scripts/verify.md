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
