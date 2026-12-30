# PA delivery audit

## Optional GitHub PR checks

Set `audit_github_prs` to true with `PUT /api/v1/pa/config` (default off).
The bridge uses Git and authenticated GitHub CLI on PATH. It stores confirmed
delivery digests and the reflection cursor in its extension state. Existing
standalone audit databases are neither read nor migrated.

1. Register a direct assignment with bot_task_update. For a local PA dispatch
   use the same message as the board title, in the same Git repository with
   the same partner. Whitespace is folded. Linked worktrees share identity.
   Use distinct titles for independent work. An existing task_id takes priority.
2. On transition to done or needs_user put the GitHub PR URL in detail.
   Use a reason for an owner decision. The bridge reads GitHub metadata,
   checks repository, published HEAD for open PRs, changed files, state and
   Local validation. Merged PRs use GitHub's merge record. No PR code or
   commands from the body are executed. A missing list returns to the calling
   partner before the board write. Resubmit after correcting the evidence.
3. POST to `/api/v1/pa/reflections/run` with `{"dry_run":true}`.
   `verified_deliveries` shows the distinct confirmed count and snapshot
   sequence. A successful daily run consumes only that snapshot. A failed
   confirmation after a board write can leave a delivery uncounted.

These checks cover public local board updates. Remote dispatch, private
sessions and free-form chat are excluded. Run the offline tests with
`cargo test -p kode-bridge --lib pa_audit`.

## Review partner deliveries automatically

In PA policy settings, turn on **Review partner deliveries automatically** and save.
The versioned PA config API stores `auto_audit_on_delivery` in pa.json. Old
configs default to off. This review runs independently of the optional GitHub PR checks.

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
