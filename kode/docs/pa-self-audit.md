# PA delivery audit beta

From the kode directory, use a disposable home and a trusted, fixed checkout of this helper.
Use Node 24+ with SQLite, Git and authenticated GitHub CLI on PATH.

```sh
export HOME="$(mktemp -d)"
export KODE_PA_AUDIT_HELPER="$PWD/scripts/pa-self-audit.mjs"
node "$KODE_PA_AUDIT_HELPER" preview
```

Start a test bridge with the same environment. Unset KODE_PA_AUDIT_HELPER to disable.
The ledger under HOME/.kode/pa-audit is local to that environment. Give each test
profile a separate HOME. Never point the helper at an untrusted PR checkout.

1. Register a direct assignment with bot_task_update. For a local PA dispatch
   use the same message as the board title, in the same Git repository with
   the same partner. Whitespace is folded. Linked worktrees share identity.
   Use distinct titles for independent work. An existing task_id takes priority.
2. On transition to done or needs_user put the GitHub PR URL in detail.
   Use a reason for an owner decision. The helper reads GitHub metadata,
   checks repository, published HEAD for open PRs, changed files, state and
   Local validation. Merged PRs use GitHub's merge record. No PR code or
   commands from the body are executed. A missing list returns to the calling
   partner before the board write. Resubmit after correcting the evidence.
3. Preview with the command above or POST reflections/run with dry_run=true.
   The existing daily reflection includes verified_deliveries. A successful
   non-dry report consumes only its snapshot. Model prompts and SOP stay unchanged.

Scope is local board updates. Free-form chat without a board task, remote
dispatch and external GitHub webhooks are outside this beta. A missing URL
is flagged for explicit PR Ready text. Other non-PR work retains its workflow.
The count reflects distinct confirmed verdicts. Evidence is checked structurally,
without rerunning the reported commands. A failed confirmation after a board
write can leave a delivery uncounted.

## Historical replay

Use public PRs independently classified as valid deliveries. The replay checks
verdicts against saved metadata and three injected defects per snapshot.
It does not estimate recall over unobserved tasks.

```sh
samples=$(mktemp -d)
for n in 369 378 380 381 388 392; do
  gh pr view "$n" -R TencentYoutuResearch/Palm-Tools \
    --json number,body,title,files,state,isDraft,headRefOid,baseRefOid,mergeCommit >"$samples/$n.json"
done
HOME="$samples" node scripts/pa-audit-replay.mjs "$samples"/*.json
```

For the opt-in bridge test, put a fixture gh executable on PATH that prints
the saved #388 JSON. Use a fresh HOME, set the helper as above, and run
`cargo test -p kode-bridge --lib pa_audit_bridge_replay -- --ignored`
from a checkout containing #388 and a GitHub remote for this repository.

## Review partner deliveries automatically

In PA policy settings, turn on **Review partner deliveries automatically** and save.
The versioned PA config API stores `auto_audit_on_delivery` in pa.json. Old
configs default to off. This review runs independently of the optional PR helper.

For a task sent with `pa_partner_dispatch`, reply to the **original dispatch ID**
using `kode_sessions_send`. Put `状态：完成` or `Status: complete` alone on the
first line. Include a revision or artifact identifier, checks, results and any
limitations. Use `状态：需要决定` for an owner decision. Progress and handoffs
must not use the completion header. Session exit and idle never request a review.

A top-level task linked to a local PA child also requests review when it
changes to `done`, even without a completion report. The bridge queues a
durable notice for the dispatch owner. It checks the child, privacy settings
and dispatch again on receipt. A queued completion takes priority. A prior
review prevents board closure from waking PA twice. If evidence is missing,
return the request to the original child and have it reply against the original
dispatch ID. Private and incognito sessions are excluded. Unlinked board
rows and subtasks cannot identify a delivery on their own.

The bridge adds review instructions to the existing PA mailbox delivery at
claim time. Turning off review preserves ordinary session messaging. The PA
model compares the report with the assignment and DoD, then calls
`pa_delivery_review` with the supplied dispatch and report IDs. For a pass,
copy consecutive complete lines from the original report body or the board
detail and reason verbatim into `evidence`. Put the user-facing summary in a
separate response. The bridge checks the quote against persisted content,
rejects changed board evidence, and requires a concrete result such as a
test count, command output, exit status, PR URL or commit identifier. A
rejected pass leaves the review open for a return. This check detects invented
citations, but cannot independently establish that the partner ran a command.
A return goes to the reporting session. Send revised evidence against the original ID to
request another review. A pass or decision produces a partner notification
and the PA should summarize the evidence in its user-facing turn. Review does
not grant permission to publish. The bridge cannot verify a changed checkout
that has no corresponding change in the reported revision or evidence.

Run the isolated mailbox and restart test with
`cargo test -p kode-bridge --lib pa_delivery_audit`. The test supplies PA
verdicts explicitly and uses temporary databases without an external model.
