<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../../docs/images/kode-brand-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="../../docs/images/kode-brand-light.svg" />
    <img src="../../docs/images/kode-brand-dark.svg" alt="KODE. HARNESS" width="380" />
  </picture>
</p>

# kode sessions for dsh

This integration adds **model-callable session communication** to DeepSeek Harness. It uses kode's Rust backend for durable local/SSH routing and dsh's original conversation, tool execution and inbox. It does not add a messaging page or replace kode's GUI.

The integration declares `engines.dsh: "*"` and wildcard DSH peer dependencies, with Node >=24.9.0. New DSH versions are allowed without updating the manifest; runtime compatibility issues are fixed as they arise. The plugin is opt-in. Existing kode behavior is unchanged without `KODE_MESSAGING_CONFIG`.

## Components

- `crates/kode-bridge/src/messaging`: SQLite outbox/inbox, session identities, scoped credentials, delivery receipts, peer links, native ACP/PTY adapter.
- `kode --kode-workbench-server`: standalone communication service; no Tauri and no CLI settings/hook modifications.
- `@kode/dsh`: registers each active dsh session, installs agent-scoped tools, submits incoming messages as separate follow-up turns, flushes persistence before acknowledging acceptance.
- `kode-sessions-mcp`: optional stdio MCP entry for other agents, including kode-managed CLI sessions.

Native CLI adapters drive Codex app-server and Claude/CodeBuddy ACP through the Kode Agent factory, while dsh supplies the conversation shell. Workspace selection and session-message presentation extend dsh UI slots. The bundle enables dsh's existing sandboxed sidebar-browser plugin on Web; files, Git and terminal continue using the shipped dsh implementations. SpecOps rules are outside this integration's scope.

## Shared session and workspace storage

Kode's backend SQLite documents own workspace registrations and native session identities on each execution node. Both frontends use these documents; the GUI's opened-tab snapshot is separate from the durable session catalog. Closing a tab or an unsuccessful CLI resume does not erase its native registration. The GUI aggregates SSH peer catalogs through the authenticated backend link, maps remote sessions to their configured SSH endpoint, and reads canonical workspace titles. A remote session is never resumed as a local process.

Original conversations remain in each CLI's existing history directory. Importing one into dsh keeps that native identity and loads a recent display window: by default at most 80 text messages from the last 8 MiB. The transcript API accepts `limit` and `tail_bytes` overrides within bounded resource limits and reports `history_window`. Large histories are not rejected because of their total file size. Earlier messages and native tool logs remain in the original CLI history, and native resume still uses the original thread.

The workspace storage adapter serializes writes and rebases local field/membership changes onto the latest backend revision before retrying conflicts. Concurrent session attachments retain both memberships. Restoring an old session does not recreate a deleted workspace. The sidebar omits empty projects; the workspace picker retains the complete registered catalog.

For browser access, open the private URL printed by `dsh web` once in each browser. Its token is exchanged for that browser's authentication cookie, then removed from the address. Cookies are scoped to the browser and origin; a clean URL copied from an already authenticated browser does not authorize another browser.

## Run a standalone backend

From the `kode` project directory:

```sh
cargo build -p kode-cli --bin kode
openssl rand -hex 32 > /path/to/admin.token
chmod 600 /path/to/admin.token
```

Create a configuration (absolute database path recommended):

```json
{
  "node_id": "laptop",
  "database": "/path/to/messaging.sqlite",
  "peers": []
}
```

```sh
./target/debug/kode --kode-workbench-server \
  --config /path/to/messaging.json \
  --token-file /path/to/admin.token \
  --bind 127.0.0.1:47870
```

The database is node-specific and exclusively locked. Keep `node_id` stable when restarting. Token files and peer configuration must be user-private.

To add the same service to the **existing kode GUI or headless bridge**, set `KODE_MESSAGING_CONFIG=/path/to/messaging.json` when launching it. The communication API then uses that bridge's existing administrator token, and discovers its native sessions. Do not simultaneously start the standalone service with the same database.

## Install in dsh

### Self-contained platform bundle

Build an npm package that contains the pinned plugin and matching Kode backend:

```sh
npm run build:bundle
```

The generated archive is printed under `dist/`. Install it with one plugin command:

```sh
dsh plugin --profile web add /absolute/path/to/dist/kode-dsh-0.1.0-darwin-arm64.tgz
```

The archive includes the private UI subpackages as bundled dependencies, so pnpm
does not need a source checkout. Other npm dependencies are downloaded during installation.
Start the installed profile with `dsh web --no-open` (or `dsh web` to open a browser).

The client entry in `src/agent-client.js` contains DSH registration, with feature
code in `src/agent-client/`. Run `npm run build:client` after editing the client
in a source checkout. Both package builders run this step through `npm pack`
and ship the generated classic script at `lib/agent-client.js`.

On first start the plugin creates private state under `~/.config/kode/dsh`, including
the administrator token, backend configuration and owner-token state. The
bundled `kode --kode-workbench-server` is started only for a loopback HTTP URL. An existing
authenticated backend is reused and left running when the plugin exits; a backend
started by the plugin is stopped on exit. Set
`KODE_DSH_HOME` to move this state, or provide `tokenFile`, `serverConfig`,
`serverCommand`, and `stateFile` explicitly to keep an existing backend setup.
Explicit configuration always takes precedence over automatic provisioning.

### Live Kode app plugin

`kode-extension/bin/start.mjs` installs the vendored plugin into
`$DSH_HOME/profiles/kode/node_modules/@kode/dsh`, where `DSH_HOME` defaults to
`~/.dsh`. Older builds used `$KODE_EXTENSION_DATA/dsh-home`; that directory can
survive an upgrade but the app no longer loads it. The deploy job also builds
its remote payload from the *loaded* plugin: `remote-deploy.js` derives
`pluginRoot` from its own module URL and copies `./remote-install.mjs` from
there, so patching a stale profile leaves the retry on the old installer.

```sh
# print the resolved home, the host's DSH_HOME, plugin.stamp and file hashes
node scripts/live-plugin.js status
# preview copying only the files you changed (plus a clean client bundle)
node scripts/live-plugin.js sync --source /path/to/integrations/dsh \
  --files src/remote-install.mjs,src/project-hosts.js --bundle /path/to/agent-client.js
# add --apply to write
```

`status` also cross-checks the running host's `DSH_HOME` and reports legacy
directories it would ignore. `lib/agent-client.js` is hot-reloaded by
`client-hmr` (Cmd+R if the page still looks stale); changes to `src/` outside
`src/agent-client/` are cached by the host until it restarts, so tell the user
to restart instead of doing it silently. Never build the client bundle from a
shared working tree with other sessions' unfinished files.

### Source checkout

```sh
cd /absolute/path/to/kode/integrations/dsh
npm run build:client
dsh plugin --profile web add /absolute/path/to/kode/integrations/dsh
```

Configure the installed `kode` row through the profile patch:

```yaml
- id: kode
  config:
    url: http://127.0.0.1:47870
    tokenFile: /path/to/admin.token
    stateFile: /path/to/dsh-owner-tokens.json
```

Alternatively, `KODE_BRIDGE_TOKEN` supplies the administrator token on the Host. It is never sent to the model or a browser. `stateFile` stores per-session owner tokens privately and must survive dsh restarts.

For one-command dsh startup, optionally add:

```yaml
    serverConfig: /path/to/messaging.json
    serverCommand: /absolute/path/to/kode
    serverArgs: [--kode-workbench-server]
```

The plugin starts this executable only when its loopback backend is unavailable. It does not use a shell. It stops only a process it started itself; an existing backend is left running. Authentication errors never trigger a replacement process.

Then start `dsh web`. Open/resume a session and ask the model to use:

| Tool | Behavior |
|---|---|
| `kode_sessions_list` | List local and connected-peer addresses and availability |
| `kode_sessions_send` | Send content using an explicit target and a stable idempotency key |
| `kode_sessions_read` | Read this session's communication events after a cursor |
| `kode_sessions_wait` | Wait once for an imminent event (up to 30 seconds). For long tasks, ask the peer to reply, finish independent work, and end the current turn. Kode delivers the reply to the idle session. |
| `kode_sessions_archive` | Archive an idle conversation by its listed address. Its history remains available from the sidebar. |

A reply is another send with `in_reply_to` set to the original message ID. The backend checks both participants. Delivery acceptance does not mean task completion.

In **Kode Settings → General → Session behavior**, enable **Automatically archive delegated sessions** to archive completed delegated conversations after the parent processes their result. A helper reports completion by replying with `in_reply_to` and starting its final report with `Status: complete` (or `状态：完成`). Kode checks for newer tasks, active work, queued input, and pinned conversations before archiving. Restore an archived session from the sidebar. This setting is off by default. For SSH, archive requires an up-to-date, paired execution Host.

Incoming messages are attributed peer messages in the original dsh conversation. They queue a separate turn and do not answer pending approvals. On a Web Host with the native `sessionController`, the plugin automatically resumes a previously registered dsh session when it has pending messages. The native controller restores its recorded preset, model selection and persistence ownership; dsh's archive admission still controls whether it runs. Only session IDs already owned in this Host's token state file are eligible, never arbitrary sessions discovered on another Host. Set `resumeInactive: false` to require manual resume; Hosts without the controller retain queued messages until manual resume. The wakeup probe does not claim messages, so a failed resume leaves delivery pending.

## Connect over SSH

Generate a separate random link secret, shared only by the two backend configurations. Do not reuse administrator or agent credentials.

Local configuration:

```json
{
  "node_id": "laptop",
  "database": "/path/to/local.sqlite",
  "peers": [{
    "node_id": "dev-server",
    "link_token": "<replace-with-random-secret-at-least-32-bytes>",
    "ssh": {
      "host": "dev.example",
      "port": 22,
      "remote_port": 47870
    }
  }]
}
```

Remote configuration:

```json
{
  "node_id": "dev-server",
  "database": "/path/to/remote.sqlite",
  "peers": [{
    "node_id": "laptop",
    "link_token": "<same-random-link-secret>"
  }]
}
```

Start a backend on each machine. `dev.example` may be an alias in the user's SSH config. Optional `ssh.config_file` selects an explicit SSH config file. OpenSSH handles keys, known hosts and transport security.

Only the local node initiates `ssh -L` and a full-duplex WebSocket. The remote node sends messages and receipts back over that same connection: no reverse tunnel or inbound laptop port is required. A direct peer may use `url` instead of `ssh`; configure only one initiating side of a link. Multi-hop relay is not implemented.

## Other agents through MCP

MCP needs a session-scoped credential, not the administrator token:

```sh
KODE_MESSAGING_URL=http://127.0.0.1:47870 \
KODE_MESSAGING_TOKEN_FILE=/path/to/session.token \
node /path/to/integrations/dsh/src/mcp.js
```

For a kode-managed native CLI, kode already sets `KODE_SESSION_ID`. An explicitly configured MCP child can bootstrap its scoped credential with `KODE_MESSAGING_ADMIN_TOKEN_FILE=/path/to/bridge-admin.token` instead. Only the Host-side MCP process reads this file; model tools cannot select a source session. This requires the existing GUI/bridge to have messaging enabled. MCP installation into individual CLI settings remains explicit; this service never rewrites those settings.

The server refuses an administrator token as a direct agent credential. Stdio is reserved for MCP JSON-RPC; diagnostics go to stderr.

## Protocol and failure guarantees

The additive API namespace is `/api/v1/messaging`; existing v1 routes and PTY output paths are unchanged.

- `GET node`, `GET self`, `GET sessions`, `POST sessions`.
- `POST sessions/:id/claim`, `heartbeat`, `offline`.
- `POST messages`, `GET/POST messages/:id`, `GET events?after=…`.
- `POST native/:runtime_id/credential`: administrator-only scoped credential bootstrap.
- `GET link`: WebSocket authenticated with a **peer** secret and `X-Kode-Node`.

Agent tokens can send only as their own session, inspect only their own message/receipt events, and cannot claim or settle another session's inbox. Paired nodes are explicitly trusted peers; this version does not implement multi-user/project ACL administration.

Message states:

```text
queued → received → delivering → accepted
                   └──────────→ uncertain / rejected
received → expired
```

- SQLite commits precede acceptance responses. Idempotency is per source address and key; changing the payload under the same key is rejected.
- Each target claims one message at a time, preserving acceptance order. Limits are 64 KiB per content, 256 pending messages per target, a maximum 24-hour TTL, and eight reply hops per linked request chain.
- Links reconnect with backoff and reconcile by stable message IDs and current receipts. Duplicate transport frames do not cause another runtime submission.
- Runtime submission is not a distributed transaction. A bridge crash, owner replacement or lease expiry during submission yields `uncertain`, never an automatic replay of a potentially executed task.
- Native PTY submission is best effort. Busy sessions and pending questions/plans hold messages in the queue. A successful write does not prove model processing.
- For remote messages, the receiver owns expiration once received. If the sender never obtains a receipt before its deadline, it reports uncertainty rather than falsely claiming the target did nothing. Later authoritative receipts can resolve that uncertainty.
- Events use monotonically increasing SQLite cursors; machine clocks are not recovery cursors. History is retained; automatic retention/compaction is not implemented.

## Verification

```sh
# Rust protocol, persistence, native PTY and reconnect tests
cargo test -p kode-bridge messaging -- --test-threads=1

# Disposable backend + dsh adapter / stdio MCP / owned-process tests
node integrations/dsh/scripts/test-integration.js

# Actual OpenSSH forwarding with disposable keys and local sshd
python3 integrations/dsh/scripts/test-ssh.py
```

The SSH script does not modify `~/.ssh` or system SSH settings. It requires a usable local `sshd` and `ssh-keygen`; unsupported environments fail explicitly.

`npm test` covers the Client bundle, Host APIs and browser-side geometry. Any PR that changes the host CSS overrides in `src/agent-client/styles.js` (layout custom properties, z-index stacking or wallpaper layers) must add headless Chrome multi-state geometry assertions following `test/dock-reserve-ui.test.js` (#272); `kode/scripts/verify.md` lists the minimum states and assertions. `npm run i18n:check` gates `messages.json` and `TABLE.md`, while the line-numbered `COVERAGE.md` is a release/manual snapshot with advisory-only staleness.

`test/fixture-model.js` is a local OpenAI-compatible inference fixture for manual dsh runtime verification. It handles fixture prompts only and never calls a remote model. Real dsh 0.2.1-rc.2 was used to verify model tool discovery/calls, native inbox persistence, and a request/reply roundtrip between two dsh Hosts through OpenSSH. A second verification stopped the receiving dsh Host, queued a message over SSH, restarted dsh without opening the session, and observed native cold resume, a model-issued reply linked by `in_reply_to`, and accepted receipts on both nodes. Both bridge binaries must use the same protocol revision. This is integration evidence, not a model-quality evaluation.

## Agent configurations and native CLI conversations

The Web **Agent** selector replaces the standard-preset chip on new conversations and the preset label in an existing conversation's header. It uses dsh's own Menu primitive, as does the bottom-right **model** selector. The Agent menu ends with **自定义 Agent…**, which opens dsh's own Modal with the profile list and a name/type/executable form. Choosing a type fills its default executable. Executable overrides, JSON argument arrays, environment variables and a preferred model are independent per entry. Two `codex` entries named Codex and Company Codex can launch `codex` and `tcodex`, each owning any number of conversations. Type chooses the protocol; the stable profile ID chooses the configuration. Names and executable names are never used as unique keys or to infer protocol types.

Selecting dsh also shows its own preset menu (standard, minimal, PTC and any other presets the Host advertises). It reads and selects presets through dsh's public `agentPresets` Remote API; an external Agent does not show this mode menu. Type and protocol fields inside the configuration dialog use the same native Menu component as the composer.

Five built-in entries (dsh, Codex, Cursor, Claude Code, CodeBuddy) are separate from user-created entries. Defaults resolve actual executable paths on the executing Host; Cursor tries `agent` and `cursor-agent`, never the Cursor GUI launcher. The custom dialog shows only user-created entries and supports adding, editing and deleting them. “Custom” and “manually added” are one configuration entity, not two registries. The owner-only API accepts `{ action: 'remove', profileId }`; built-ins reject update/delete requests, and removing a custom entry preserves already bound conversation snapshots and model selection. Changing the protocol type resets the argument array so arguments from the previous CLI cannot contaminate discovery.

Models are discovered from the selected executable's protocol and account environment. Selecting an Agent chooses an advertised model (the configured preference, advertised current/default model, or first available model). There is no synthetic “CLI default model” menu entry. Empty or failed discovery is shown explicitly and does not silently switch providers. The model menu can refresh the executable's catalog. Existing conversations retain their Agent; model changes remain within that Agent's catalog.

Cursor's ACP catalog advertises additional model parameters through
`models[].modelConfigOptions` in `/api/kode/agents`. Each option has an `id`,
`name`, optional `description` and `defaultValue`, and an `options` array of
`{ value, name, description? }`. Values are strings. POST `select` and
`set-default-model` accept a partial `modelConfig` map (for example,
`{ "context": "500k" }`). Unspecified choices are retained for the same model
or taken from its advertised defaults. Session responses expose `modelConfig`
at the top level; defaults use `defaultModelSelection.modelConfig`. Reasoning
effort and Fast keep their existing fields.

### Restoring a chosen model after a fast startup

The choice itself is durable: `model/selection` in the conversation log folds into the `modelSelection` projection, and the per-Agent default lives in `modelDefaults`. What the fast startup (#138) lost was the **read-back window**: `/api/kode/agents` answered the first (partial) view before a cold or hidden conversation's projection was published, then fell back to dsh's unrelated global default (`deepseek-official/deepseek-flash`). With a warm catalog `modelsPending` was false, so the client had no poll that could later replace that first answer. The catalog-family cache, 24h disk TTL and `savedAt` merge are not involved: `dsh-model-catalog-cache.json` holds only `{models, modes, nativeCommands, skills, savedAt}` for a `provider:profileRevision:extensionRevision` family, never a choice.

Restore is on demand, not a return to eager loading:

- `readCachedModelSelection` reads **one** session's projection checkpoint (owner-only API, one bounded `stat` + `cachedSnapshot(['modelSelection'])`), only when the live Agent and the cold directory row both have no selection. No session-directory read, Agent resume, or native CLI probe.
- `selected()` no longer falls through to the global default for a native conversation; the global default remains the home picker's fallback when there is no session.
- `model-selection-memory.js` is an owner-local `kode.model-selection:v1` journal (max 256 entries), keyed by `host:session:<id>` and `host:profile:<id>`. The first paint overlays the remembered route when the Host reports a non-native/global selection; a Host selection with a `kode-agent-*` provider — including an explicit `default` — always wins and refreshes/clears the journal. At most two background confirmations (`+1.2s`, `+3.7s`) can replace the overlay; they never await on the startup path.

Measured cost (2026-12-11, `node --test test/model-selection-restore.test.js`, 20k-iteration microbenchmark, headless CDP replay of the real Host):

| Added work | Cost |
|---|---:|
| Journal parse on page load (256 entries, worst case) | 0.123 ms |
| Journal read per directory store | 0.001 ms |
| Journal write on a model choice (not startup) | 0.050 ms |
| Host checkpoint read, warm in-memory cache | 0.0002 ms |
| Host checkpoint read, 20,977-byte projcache file (cold miss) | 0.099 ms |
| Background confirmation GET (0–2, after first paint) | ~19 ms each (17.3–63.3 ms) |

Worst-case synchronous addition is **0.223 ms** = **+0.0023%** of a 9.77 s cold / 9.55 s hot start. The 0–2 confirmation GETs land at `+1.2 s` / `+3.7 s`, i.e. after `composer-editable`; `session-agent-model-loaded` already lands after `composer-editable` in the baseline (median +787 ms cold, +1416 ms hot), so selection restore is in that same non-blocking tail.

Baseline vs restored, `dsh-startup` `page_ms` (real app webview, baseline from `~/Library/Logs/kode-startup-verify.log`, 3 cold C1–C3 + 3 hot H1–H3; restored from headless CDP A/B replay against the same Host, **13 cold + 9 warm** runs per build, alternating builds):

| | baseline cold median (range) | restored cold median (range) | baseline hot median (range) | restored hot median (range) |
|---|---|---|---|---|
| end-to-end `composer-editable` (s, real app) | 9 (9–12) | 9 + 0.000223 s (projected, not restart-measured) | 9 (9–12) | 9 + 0.000223 s (projected, not restart-measured) |
| headless `composer-editable` page_ms | 814.4 (681.0–1113.7) | 690.2 (650.2–798.0), −124.2 ms | 538.5 (475.2–565.5) | 578.1 (485.8–1014.1), +39.6 ms |
| headless `session-agent-model-loaded` page_ms | 887.3 (726.0–1182.3) | 745.3 (696.2–858.5), −142.0 ms | 552.9 (486.4–1194.7) | 601.4 (502.2–1024.8), +48.5 ms |
| headless `default-agent-model-loaded` page_ms | 582.4 (536.3–996.6) | 553.7 (527.8–656.4), −28.7 ms | 351.9 (320.4–373.0) | 401.8 (282.0–908.5), +49.9 ms |

Headless A/B medians move by ±40–140 ms in *both* directions with host warm-up order, so they are run-to-run noise of the 5.9 MB client combo and the live Host, not a cost of the fix; the deterministic added work is **0.223 ms** (+0.0023%). `session-opened` does not fire in the fast-startup samples (no conversation switch), and `composer-editable` is the can-send moment: `session-agent-model-loaded` already lands after it in the baseline (median +787 ms cold, +1416 ms hot). Real-app medians stay ≤10 s; the 12 s whole-second outliers (C1, H2) exist in the baseline already and are not moved by the fix.

If a future Host ever measures a real regression, the two bounded downgrade options are: (1) restore **only the current conversation's** checkpoint and drop the background confirmations (saves 0–2 × ~19 ms of host work at +1.2 s / +3.7 s, keeps the 0.099 ms read); (2) keep the client journal but disable the server checkpoint read (saves 0.099 ms, cold sessions then rely on the journal + the existing `useDirectory` projection effect). Neither option returns to #138's eager startup path. A real cold/hot app restart A/B is listed as user-gated verification: restarting the app kills the bot conversations.

The runtime choices are implemented as protocol adapters while dsh keeps the conversation UI and inbox:

| Agent type | Protocol / reused framework | Default executable |
|---|---|---|
| dsh | dsh's native loop | none |
| codex | Codex app-server | `codex` |
| claude | [Claude Agent ACP](https://github.com/zed-industries/claude-agent-acp), using the official Claude Agent SDK | `claude` |
| codebuddy | CodeBuddy native ACP (`--acp`) | `codebuddy` |
| cursor | [Cursor's native ACP endpoint](https://cursor.com/docs/cli/acp) | `agent` |
| custom | ACP by default, or explicitly selected Codex app-server | configured by the user |

The ACP client uses the [official TypeScript SDK](https://github.com/agentclientprotocol/typescript-sdk), pinned to stable ACP v1. Custom means a compatible protocol executable, not an arbitrary interactive terminal program. The Claude adapter launches the configured CLI through the open-source bridge, preserving executable overrides, argument arrays and environment settings; it does not silently substitute its bundled CLI. CLI installation and login remain the user's existing CLI setup. There is no fallback to a one-shot subagent or to dsh inference.

With `sharedBackendState`, edit Agent profiles and model defaults on the controlling Kode backend. Paired SSH Hosts read that configuration before a new conversation starts. A standalone Host without shared state uses `agents-{node_id}.json` beside `stateFile`; `agentProfilesFile` overrides that path. `agentProfiles` supplies initial entries when there is no saved registry to load:

```yaml
    agentProfiles:
      - id: codex-company
        name: Company Codex
        type: codex
        executable: tcodex
        args: []
        env: {}
      - id: claude-company
        name: Company Claude Code
        type: claude
        executable: tclaude
      - id: other-acp
        name: Another ACP Agent
        type: custom
        protocol: acp
        executable: my-acp-agent
        args: []
```

External conversations retain their native session/thread ID and accept followups through the original dsh inbox, including peer messages. Each dsh conversation owns a separate process and an immutable launch-configuration snapshot. ACP restoration checks `loadSession` before loading and suppresses native history replay because dsh already owns that transcript. An Agent that cannot restore sessions is never silently replaced with a fresh conversation. Codex initialization handshakes are serialized to avoid first-use SQLite creation races in builds sharing a home; loaded processes and turns remain concurrent. Changing a saved executable affects new conversations; existing ones resume with their original snapshot. Changing a conversation's Agent after it has started requires a new conversation. Model changes within that Agent apply to the next turn.

The adapter streams native answers into dsh's existing chat and projects command/file/MCP activity into its tool timeline. It records the full assistant advertisement → tool call → tool result lifecycle required by dsh's durable reader. Local call identities include a process epoch so a resumed CLI reusing an ID cannot corrupt the dsh log. Codex receives the dsh declarations as dynamic tools. ACP Agents receive an official-SDK MCP stdio bridge backed by a per-Agent authenticated loopback server. Both paths execute through the owning Agent's dsh tool runtime, including `kode_sessions_*`. The proxy rejects foreign credentials, cross-origin requests and tools not advertised to that Agent; it never forwards a bridge administrator token.

Native command/file approvals and supported interactive questions go through dsh's human-interaction services. Codex receives the current sandbox policy and workspace root per turn. ACP selects an advertised read-only/plan/ask mode for read-only sessions and refuses to proceed if the Agent exposes no such mode. ACP-native operations remain enforced by that CLI's own mode and permission implementation; tools delegated to dsh always use dsh's policy. Only one-operation permission grants are returned; unhandled requests fail rather than granting access. Host administration credentials and inherited kode parent-session identities are removed from the child environment. The plugin owns and closes its ACP process group, scoped MCP server and temporary launcher/credential files.

The adapter accepts text, files and images through the official dsh attachment service. Native drivers expose the DSH 0.2.2 live model API for image validation and pending model changes, so image admission does not fail with a misleading agent-busy error. Codex receives validated local image paths (or inline images for memory-only stores); Claude receives image blocks directly; other ACP Agents require negotiated image support. Native Codex/Claude image transport is not blocked by incomplete model-catalog metadata; actual image understanding still depends on the chosen backend model. Remote attachments use dsh execution-host storage, without a second temporary-file upload. Skill commands preserve attachments, and durable logs retain attachment references across resume. Auxiliary compaction/title calls through an external Agent route are refused. Work-bearing native turns are not automatically retried: input admission is persisted before dispatch, and a crash or lost result is marked uncertain. New followups can resume the native thread; the admitted input is never silently submitted a second time. Account login remains the configured CLI's own login.

The Web controls use dsh's authenticated owner connection and public hero/header/composer slots; the bundle replaces the stock preset and model-selection UI so model choices stay within the selected Agent configuration. The dsh outer loop, persistence and delegated tools still run; an external CLI owns its native agent turn. Headless Hosts keep the model tools and need no browser. CLI installation, logins and session bindings stay on the executing Host.

The immutable session workspace is passed as the process cwd and native session cwd. Codex also receives that directory and the current sandbox/approval policy on every turn. ACP Agents receive the current read-only or working mode, and operation permission requests enter the owning dsh approval service. Explicit full access without prompts grants individual native permission requests; confined modes do not inherit that grant. ACP mode selection and approval bridging do **not** establish an OS filesystem sandbox: `workspace-write` containment for native ACP operations is still limited by the CLI's enforcement. The configuration dialog states this distinction; delegated dsh tools retain dsh's own sandbox.

Workspace identities, names, directories, membership and ordering live in the
Kode backend's canonical `workspaces` document in SQLite. dsh's workspace registry
is an in-memory view over the `kode-workspaces` storage facet; its JSON workspace
backend and automatic default-workspace creation are disabled. GUI directory
choices and registration use the same backend API. An unavailable backend fails
explicitly; no frontend directory-history fallback exists.

Each execution node resolves its own canonical filesystem paths. Workspace
requests for SSH nodes travel over Kode's authenticated peer link, independently
of either frontend. Agent session creation resolves the selected workspace on the
target Host and refuses foreign ids or ambiguous omitted choices. The model's
session directory tool returns per-Host workspace names, ids and server paths.
Existing nondefault registrations were transferred once into Kode, and the old
dsh workspace files were retired; runtime code never reads those files.

On an unsent draft, the explicit Agent/model choice follows the Workspace picker's move to another blank session. Started conversations keep their immutable working directory. Follow-up verification used the real dsh Workspace picker to move between two local Workspaces, retained Codex and the selected model, and then used the installed Codex with GPT-5.6-Luna to execute `pwd`, write `workspace-check.txt` and read it back in the chosen temporary Workspace. The marker matched that Workspace's canonical path and was absent from the dsh server's launch directory. This is a real CLI execution check, in addition to the deterministic protocol fixtures.

Regression coverage includes concurrent same-type configurations with identical native IDs, environment isolation, followups, native resume, duplicate-input refusal, cancellation, unavailable executables, dynamic tool calls and owner-only configuration. Real dsh Web verification also covered an external Codex-protocol configuration calling `kode_sessions_send`, an SSH-connected dsh model replying with `in_reply_to`, and acceptance on both sides. Models in that roundtrip were deterministic fixtures. A separate opt-in check exercises an installed Codex binary's initialization, model discovery and two simultaneously live native threads with one isolated `CODEX_HOME`, without inference:

```bash
KODE_TEST_CODEX_EXECUTABLE=/absolute/path/to/codex node --test test/agent-runtime.test.js
```

`test/codex-session-cli-contract.test.js` also runs against an installed Codex, and finds it on `PATH` when the variable above is unset. It starts no turn: with a throwaway `CODEX_HOME` it checks that a managed session disables the static `kode_sessions` mailbox in a single `thread/start`, `thread/resume` and `thread/fork` when the configuration defines that server, sends nothing for it otherwise, and keeps the rest of the user's configuration. It also compares Codex's refusal of a transport-less disabled entry with the text `fixture-codex-server.js` replays, so the fixture cannot drift from the CLI unnoticed.

ACP fixtures use the official SDK on both sides and the real MCP stdio/HTTP transports. They cover scoped tool execution, permission rejection, model/mode changes, followups, native load, replay suppression, cancellation and unsupported resume. Additional opt-in checks exercise real Claude/Cursor CLI model discovery, MCP configuration, and read-only mode without sending a prompt for inference:

```bash
KODE_TEST_CLAUDE_EXECUTABLE=/absolute/path/to/claude \
KODE_TEST_CURSOR_EXECUTABLE=/absolute/path/to/agent \
node --test test/acp-session.test.js
```

To verify the tool log against dsh's actual released Session writer and reader (including a native process restart that reuses call IDs), point the additional compatibility gate at an installed pinned dsh dependency directory:

```bash
KODE_TEST_DSH_NODE_MODULES=/path/to/dsh/node_modules node --test test/dsh-session-log.test.js
```

`test/native-messaging.test.js` crosses the native protocol boundary for Codex, Cursor and custom ACP: the fixture Agent invokes `kode_sessions_send` through the owning dsh tool executor, a real Rust backend receives it with the bound source identity, and a linked reply reaches the original dsh inbox. Together with the actual OpenSSH transport test and released dsh log-reader checks, this covers the execution, routing and persistence boundaries independently.

### Validation record (2026-10-26)

| Requirement | Verified evidence |
|---|---|
| Separate development branch; retain kode GUI | `feat/session-messaging-dsh`; new integration directory and opt-in bridge registration; no Tauri migration |
| Durable local and SSH messaging | Rust delivery, scoped identity, deduplication, restart, busy/approval, reconnect and reply-chain tests; disposable real OpenSSH bidirectional test passed |
| Models call communication tools | Real backend + stdio MCP tests; native Codex/Cursor/custom ACP send-and-reply tests; dsh Web fixture request/reply over SSH |
| Original dsh conversations and persistence | Released 0.2.1-rc.2 Session writer/reader tests for Codex, Cursor and custom ACP, including reused native IDs after restart; manual cold-resume SSH roundtrip |
| Multiple same-type Agent configurations | Concurrent `codex`/`tcodex` fixture turns, independent profile IDs/environment/snapshots, and installed Codex simultaneous native threads |
| Separate Agent/model controls and guided executable settings | Real dsh Web checks for Codex, Tcodex, Cursor and custom ACP; custom protocol form visible; model changes retain the Agent configuration |
| Packaged plugin entry points | `npm pack --dry-run` includes Host/client exports, profile patch, MCP entry and protocol bridges; dependencies pinned in package manifest and lockfile |

Final backend checks: kode-bridge **85 unit + 5 integration tests passed**, plus the separately enabled real SSH test. The dsh integration runner includes installed-CLI and released-reader gates; the UI/policy follow-up adds advertised-model admission, per-turn workspace/sandbox/approval propagation and native ACP approval-policy transitions. Installed Codex/Claude/Cursor checks cover protocol setup and model discovery without inference. Conversation and tool roundtrips use deterministic local fixtures; they do not establish real-provider model quality. External routes currently accept text input and leave native context management to their CLI; auxiliary dsh title/summary inference through those routes remains unsupported.

The subsequent profile/defaults/deletion follow-up passed **31 integration-runner tests**, including built-in protection, independent custom configuration CRUD, and preservation of bound conversations after deletion. Real account discovery returned 4 Codex models and 31 Cursor Agent models. Browser checks exercised dsh minimal-mode selection, both native configuration menus, custom-only configuration listing, and creating/deleting a disposable custom configuration while preserving the user's other entries. The local Workspace execution check above used actual inference; the automated account-discovery gates do not.


### Workspace, browser, and message presentation

The project menu uses native dsh Menu rows with project-name/path search, a current-Host label, and the native folder picker. Local projects remain selectable. The execution-host control switches between this computer and saved SSH Hosts. The unified Create Project dialog uses dsh’s native system folder picker locally and its browse picker on the remote Host. Messaging peers and execution Hosts are separate directories.

`@kode/dsh-browser` reuses the pinned official sidebar browser chrome and replaces only the Web page provider. An owner-authenticated API renders top-level pages in an installed Chrome/Chromium with a private profile; the browser sandbox and site framing policies remain intact. MR links stay in the sidebar, including sites that reject iframes. The original address bar, tabs, history controls and explicit external-open action remain. `browserExecutable` and `browserProfileDirectory` are optional Host settings. The entry machine owns browsing even when the conversation executes over SSH. This initial pixel-stream provider supports pointer, keyboard, paste and IME input; viewport coordinates follow actual stream geometry, final frames are coalesced, and expired pages recover without replaying input. Native accessibility trees, file selection and download management are not exposed. Selection copying has an implementation but is not yet verified across host clipboard integrations. Login state is separate from the user's regular browser.

In a visible DSH conversation, Kode CLI agents can use `kode_browser` to navigate, read a page snapshot, click a referenced control, type, press a key, scroll, or take a screenshot. Ask the agent to use the DSH sidebar browser to use this tool. It works with the existing sidebar tab and follows that conversation's execution Host. Opening another conversation or switching Hosts ends the previous browser connection. For SSH conversations, the remote Kode plugin must also provide the browser tool.

Communication remains model-tool driven. The transcript shows sender session name → recipient session name and the actual message, with no raw source addresses, message IDs, reply IDs or JSON in the communication cards. Long received messages expand in place. Send statuses are explicitly the recorded status at send time, not a claim of task completion. The original protocol is still available to the model and in the native trajectory/log.

The owner-only, read-only `GET /api/kode/sessions` endpoint returns a minimal session-name directory through dsh authentication. Full `(node_id, session_id)` pairs resolve names; a remote session is never looked up against a same-ID local session. The client shares one directory read across cards and refreshes every 10 seconds while cards are mounted and the page is visible. Missing names display a readable unavailable/unnamed state instead of an ID.

The messaging backend adds session-scoped `POST /api/v1/messaging/sessions/:id/title` with `{ "title": "…" }`. It changes directory metadata without rotating credentials, reviving offline sessions, or disturbing claimed messages. The Host reads dsh's authoritative `sessionTitle` service, updates changed live titles, and backfills already-owned persisted session titles at startup without resuming Agents. Existing authenticated peer-directory frames carry these names across SSH; the wire frame format is unchanged.

Validation: 36 integration-runner tests passed, followed by 6 focused client/name-API tests including the additional inactive-session backfill case. The messaging Rust suite passed 10 tests (the environment-gated disposable SSH test was not enabled in that command). Live browser checks verified project search/switching/native directory selection, sidebar HTTP(S) loading, cross-node name resolution, and immediate current-session rename updates. Exact, settled, text-only assistant echoes of a verified Kode incoming envelope are now suppressed in Chat beside the received-message card. Matching is restricted to the same turn and the complete envelope (optionally prefixed by a one-line Agent label); substantive replies, mixed content, and streaming output remain visible. This presentation rule uses rc.2 Chat data attributes, retaining the native assistant renderer and all durable events/trajectory content; revalidate those attributes when upgrading dsh.


### SSH execution Hosts and settings (2026-10-26)

The local plugin starts `kode --kode-ssh-tunnel`, which reuses `kode-bridge::ssh::Tunnel` and its SSH config / known-host checks. An authenticated loopback portal forwards the complete remote dsh HTTP/WebSocket application. Agent execution, directory browsing, file preview, Git and PTY terminals therefore belong to the remote dsh Host. Kode does not reimplement these services. Switching Hosts selects a different dsh session store; it does not migrate an existing conversation.

Build the helper with `cargo build -p kode-cli --bin kode`, then put it on PATH or set the Kode Host plugin’s `sshTunnelCommand` to its absolute path. Install the same pinned dsh and Kode plugin on the remote machine, apply `cordis.remote.patch.yml` in addition to the bundle, and start `dsh web --no-open` bound to loopback. For manual installations (automatic deployment is documented below), In Create Project → Add SSH Host, provide the SSH config alias, port, and complete loopback access URL printed by the remote dsh. Profiles are saved mode 0600; remote tokens stay server-side. The browser receives a single-use portal ticket and a separate HttpOnly cookie. Closing the owning dsh Host closes its portals and tunnels.

Settings → Agent contains custom Agent CRUD, including multiple instances of the same type and default avatar selection. The composer's Custom Agent action opens this section. The official Models section and settings navigation remain intact; DeepSeek Harness's model-settings button opens that native section through the shared `openSection` action. The composer retains per-conversation Agent/model controls and dsh work-mode selection. Kode does not wrap or reorder the official settings shell.


Terminal font family and size remain user preferences under Settings → General → More font settings. No default font is forced and existing preferences are not overwritten. An optional bundled Nerd Fonts Symbols face is available as `"Kode Terminal Symbols"`; users can append it to their configured font stack when their preferred font lacks prompt glyphs. The font asset is served behind dsh authentication, with the upstream license included. The browser machine’s installed fonts are used even when the shell executes remotely.

Live acceptance used two isolated dsh Hosts and a disposable real OpenSSH server on the same Mac, not a production remote machine. A real Codex turn searched for the partial title “远端验收助手”, selected its unique directory result, sent a message over the SSH peer link and received the other real Codex session’s linked reply. The initial prompt contained no session address. Remote project acceptance separately executed `pwd`, wrote/read a marker in the chosen workspace, previewed its file through dsh, and ran a PTY Git diff. The user confirmed the local native folder picker appeared. A configured installed Nerd Font fixed the zsh prompt glyphs without code selecting a font.

## Unified local / SSH workspace sidebar

The Kode plugin extends the native dsh workspace tree with an owner-only, cold
workspace directory from each saved SSH Host. Rows use `(host, id)` identities;
opening a foreign session switches the execution Host and selects that exact
session after dsh's initial navigation has settled. Native workspace rows,
search, collapse, timestamps, and selected states are reused for both origins.
SSH projects carry a remote-computer icon and host label. Reading the directory
never resumes an Agent. A disconnected Host retains its last in-memory snapshot
and offers retry; reconnecting reconciles the directory. The directory endpoints
are metadata-only and never return credentials or conversation bodies.

The built-in dsh Agent is enabled by default alongside external Agents. Users
can select it directly without configuring plugin lifecycle entries. Official
settings navigation, Models, Web Search, Plugins and Trajectory remain available.
Kode reuses dsh's attachment upload/storage, files, Git, terminal and browser
services; it adds native protocol adapters, shared Agent/session metadata and SSH
routing. The framework's internal plugin lifecycle remains an implementation
detail.

### Official sidebar capabilities

The workspace/session tree, files, document preview, Git, terminal, browser and
Plugins page reuse dsh's official services and UI. Kode adds local/SSH routing,
shared session metadata and Agent avatars through the existing sidebar slots.
There is no parallel Kode sidebar plugin suite to install.

The experimental **Codex subagent** and **Claude Code subagent** entries are
optional task-delegation bundles, unrelated to rendering the sidebar or selecting
a main native Agent. Leave them uninstalled for this integration. The main Agent
adapters use the configured CLI and protocol libraries; neither subagent bundle
is a dependency. Other optional official sidebar/UI features can be selected
through dsh's own Plugins page. Features that change execution or session
lifecycle (such as Teams, Ralph and moving existing sessions between worktrees) require separate
compatibility work with native conversations and are not enabled by this bundle.

### Managed SSH installation

Settings → SSH Hosts accepts a display name, SSH address and port. The default
action uploads the matching Kode services and this plugin, prepares Node.js when
needed, installs the pinned official dsh distribution, starts both services on
loopback, checks authentication and pairs the two messaging nodes. A live progress
dialog exposes each step, errors, cancellation and retry. The existing-access-URL
path remains available for manually administered Hosts.

GUI and DSH deployment invoke `kode --kode-workbench-server --bootstrap-workbench` to
reuse the host's canonical `kode/workbench-connection.json` service. The Kode
service owns workspace, Agent and session catalog state. DSH Host supplies the
execution adapter and its official runtime. An existing managed DSH database is
adopted with the same node ID, administrator credential and database path. The
service executable is retained outside frontend release directories. Deployment
updates request `--upgrade`, which verifies the running service process against
its configuration and preserves the same database and node identity. Frontend
replacement and rollback leave the shared service available.

GUI-only SSH endpoints complete this pairing on first workspace access. Both
frontends register the authenticated messaging peer before querying the remote
workspace catalog. Accounts and SSH ports remain distinct mappings.

The SSH transport uses the user's keys/config and strict known-host checks.
Unknown host keys or password-only authentication must be resolved through the
user's normal SSH setup. Nothing is installed with sudo. The managed installation
lives under `~/.local/share/kode/dsh-host`; its data stays separate from an existing
dsh home. It does not install AI CLIs or copy local CLI credentials to the remote
Host. Existing remote CLI configuration and login remain authoritative.

Updates are staged before stopping managed services and refuse to replace a Host
with running/queued conversations. Only recorded managed processes are stopped;
failed activation attempts restore the previous release where possible. Two
release directories are retained for rollback, while databases and profiles live
outside those release directories. Repeated deployment reuses healthy matching
services. Removing a managed Host revokes the local messaging pair; it does not
delete remote workspaces, native histories or installed services.

Distribution builds must include the native artifacts for their supported targets:

```sh
npm run build:remote -- --target x86_64-unknown-linux-musl
```

Other supported artifact targets are `aarch64-unknown-linux-musl`,
`aarch64-apple-darwin` and `x86_64-apple-darwin`. Linux cross-builds on macOS use
the existing Kode Docker build image. The deployment checks artifact availability
before upload; `remoteArtifactsDirectory` can supply an externally packaged tree
of `<platform>-<arch>/kode`. Same-platform source
checkouts can also use local compiled binaries.

### Desktop parity audit (2026-10-28)

| Capability | dsh integration status |
| --- | --- |
| Agent configurations, default/session avatars | Shared Kode registry and metadata; native dsh controls. |
| Local/SSH projects and independent native sessions | Available; managed SSH installation adds setup/progress/pairing. |
| Session creation and communication | `kode_sessions_*`, including authenticated cross-node delivery. |
| Resume, skills, images, approvals | Native protocol adapters; `/resume` lists registered Kode histories, not every arbitrary CLI history file. |
| Files, Git preview, manual terminal | Official dsh services, including terminal font preferences. |
| Sidebar browser | Official chrome with a private Chromium page provider; internal MR browsing. See input/accessibility limitations above. |
| New conversations in worktrees | Select a local or remote base branch, create a new branch/checkout and start the new session there, preserving draft and Agent/model. Worktree conversations remain grouped under their original project after reload; their execution cwd is the separate checkout. Moving an existing conversation back to the main checkout is not implemented. |
| Mid-turn steering | Codex uses native `turn/steer`. Claude, Cursor and CodeBuddy use the advertised ACP `_session/steering` extension when available; otherwise they cancel the active prompt, wait for its terminal response, and continue with the new input in the same native session. |
| Queued-message steering | Native admission is checked before transferring a queued input. The original queue occurrence is removed before insertion so every persisted prefix has unique pending IDs. Synchronous failure restores the original position; rejected native delivery returns the input to the queue. |
| Shared memory UI and synchronization controls | Shared backend switches are available in both frontends. The review queue, scope/relation editing and memory sync administration remain in the original GUI. |
| Native plugin/Hook installation and management | Missing desktop management UI; dsh's own plugin page manages dsh bundles, not all native CLI plugins. |
| Model usage and desktop floating monitor | Application-wide top-edge token island reuses the CLI history collector on the selected Host (today/month/all, model totals, daily history). The OS-level floating window remains a Tauri feature. |
| Phone pairing, cloud sync deployment | Settings → 手机与同步 shows a one-time pairing QR code and a manual pairing link through the shared backend. Cloud-service deployment remains in the original GUI. |
| Native screenshot tools, desktop window/tab actions, SpecOps window | Not ported; some are desktop-specific rather than Web-session requirements. |

For older logs failing with `invalid persisted inbox splice` or a non-ignorable `plugin:kode/model-fast` record, run `python3 scripts/repair-inbox-history.py --home <dsh-home> --session-id <id> --runtime-modules <released-node_modules> --node <node-24.22+>`. It reports changes by default. Add `--apply` to repair under the session writer lock, back up the artifact and projection cache, and invalidate the stale cache. Event sequence IDs and input content are retained; ambiguous transfers are refused.

History loads and resumes automatically attempt a repair once for legacy `invalid persisted inbox splice` and `system/message requires a protected first surface head` failures. Concurrent opens share the repair. The maintenance writer lock excludes active writers; the repaired history is fully validated and the original log/cache backup is made durable before replacement. The backup path is logged. Existing repair rules preserve event sequence IDs and retain misplaced native system prompts as optional evidence. Unrecognized failures and ambiguous histories retain their original error and artifact. Automatic repair requires Python 3 (POSIX flock) and Node 24.22+; unavailable prerequisites leave the error intact.

Managed service supervision is currently process based; automatic startup on OS
boot and general service-manager integration are not included. Native Agent forks,
Teams and Ralph also need lifecycle-specific integration before they can be
advertised as substitutes for independent Kode conversations.

External Agents run through `@kode/dsh/native-factory`, an independent durable
inbox/driver built on the public Session API. It sends only new inputs to the
native CLI protocol and never assembles the shell's dsh system prompt or runs an
outer dsh LLM loop. The official dsh Trajectory displays the canonical session events projected by
the native driver. Raw native protocol events remain in the durable log.

The built-in dsh Agent uses the released `dsh acp` application in a separate
managed process. That application retains its own complete harness, presets,
tools, prompt and model loop. Its private launch patch reuses the configured
provider definitions; credentials are never sent to the browser. Kode owns the
process lifetime and closes it when its owning runtime stops. Plugins installed into the Web shell are not automatically installed into this
separate ACP runtime or external Codex/Claude runtimes. Mode selection is applied when that
native conversation starts. ACP permission policy is admitted in the launch
patch; the pinned upstream protocol does not advertise live permission changes.

`@kode/dsh-transport` routes the official Connection carrier through Kode's
owner-only HTTP/WebSocket SSH gateway. Host selection is tab-local; switching
releases the current view, negotiates a new Host generation and restores the
selected remote Session in the same page. The local native folder chooser and
the released remote directory browser coexist through a small pinned slot
priority adapter. Files, Git and terminals continue to use dsh's own services.

With `sharedBackendState: true`, the desktop and dsh read and edit the same
Agent registry in Kode's backend SQLite store. Agent IDs and protocol types are
independent of display names. Desktop `config.toml` and the former Host Agent
JSON file are migration inputs, retained for rollback; later Agent edits go to
the shared registry. New conversations use updated definitions, while existing
conversations keep their immutable launch bindings, including across frontends.
Compare-and-swap rejects stale updates.

Both frontends use the common native session catalog, keyed by Agent and native
thread identity. Closing a desktop tab does not delete its conversation.
Native CLI transcripts remain authoritative in their original homes; dsh keeps
its presentation events and resumes the original CLI thread without replaying
historical prompts. SSH Host definitions are also shared backend documents.

## Natural session cooperation and creation

The Agent receives five scoped `kode_sessions_*` tools. Users state the task in
ordinary language, such as “Ask the remote environment helper to check the OS
and project directory” or “Open a conversation on the remote host and have it
check this problem.” The Agent discovers names and addresses itself. Runtime
instructions describe the capabilities; acceptance prompts do not prescribe
tool names, ids or invocation sequences.

`kode_sessions_create` creates a named conversation on this Host or a saved SSH
Host. It selects an existing executable profile, inherits the caller's local
permission policy (remote admission never grants full access), and submits the
task as a durable peer message. The new helper can return its result to the
requesting conversation. A persisted creation key prevents duplicate sessions
or task replay; an uncertain submission requires inspecting the saved session.
In Kode 设置 → 会话委派, add a responsibility, choose a built-in or custom
Agent, and either follow its defaults or select a model and reasoning effort.
The requesting model can read the enabled responsibilities in `delegationRoles`
from `kode_sessions_list` and pass the matching `role_id` to
`kode_sessions_create`. A role is resolved against the execution Host when
the helper is created. Disabling it removes it from future choices.

The optional `model` field selects an exact model advertised by that Agent (for
example `agent: "CodeBuddy", model: "deepseek-v4.1-flash"`). The Host validates
it before creating a session and returns the resolved `model`; unsupported models
fail explicitly instead of selecting a default. This is session-local and does
not change the shared Agent configuration. Keep all creation parameters and the
same `idempotency_key` on retry. A legacy `prepared` request from a tool version
without `model` may add it once while preserving its existing session and input
identities. Completed or ambiguously submitted requests cannot change model.

Receipts are distinct from task results. Replies that complete a request require
no acknowledgement; a meaningful follow-up question remains possible.

Kode GUI saved tabs appear in the unified directory. Opening a supported Codex
or Claude tab imports its text history once and binds the original native thread;
no historical prompt is re-sent. Native CLI histories remain authoritative. A
saved CLI without a supported inline protocol reports its adapter limitation
rather than silently starting an unrelated Agent. GUI uses the optional private
`workbench-connection.json` descriptor to read/write the shared session index;
its old state file remains a backup. Set `publishWorkbenchConnection: true` on
the local Host to publish that descriptor. Remote metadata stays on its execution
Host; existing GUI SSH endpoint authentication remains separate from dsh web
authentication.

### Acceptance record, 2026-10-27

Real Codex conversations on the local machine and an actual SSH Linux Host were
given ordinary requests, without tool names or addresses in the user prompts:

- “请让远端环境助手帮我查清楚操作系统和项目目录，再把结果告诉我。”
  The local Agent discovered the named peer, requested checks, waited, asked a
  substantive directory clarification, and summarized the returned Linux facts.
- “请在远端新开一个叫‘远端计算助手’的会话，让它算一下 17×23，并把结果告诉我。”
  The Agent discovered the saved Host, created the helper, assigned the task as a
  peer message and returned the helper's answer, 391. No acknowledgement loop.

The browser stayed on the local origin while displaying the SSH conversation.
The native file panel showed the remote workspace; the sidebar terminal's `pwd`
returned that same remote directory. Optional dsh runtime enable/disable was
verified through the released Plugin Manager, and external runtimes remained.
The pinned released Session reader accepted native Codex/ACP logs after resume.

### Frontend coverage

The GUI directory chooser and session workspace registration use the canonical
Kode workspace REST API. Its backend can run independently of either frontend;
the GUI can start it without launching Tauri windows in service mode. Workspace
ownership/CRUD and SSH node isolation have backend, registry and GUI-client tests.

The shared Kode backend now owns the runtime session directory, durable semantic
history and control receipts. dsh publishes its existing Session controller and
canonical events; it continues to own Agent execution, queuing, sandbox policies,
approval audit, persistence and native CLI ownership. The GUI publishes its native
bridge through the same adapter. No second Agent loop is created when another
frontend opens an already running conversation.

Phone pairing has its own **Settings → 手机与同步** section. Select the Host,
enter a sync-server URL reachable from the phone, and choose **生成配对二维码**.
Scan it with Kode Mobile, or paste the displayed link into manual pairing. The QR
is generated locally from the same one-time invite; expired invites are hidden
and can be regenerated. **集成** contains only the Agent communication
and shared-memory integration switches.

The phone uses the existing `kode-sync-server` pairing and authenticated
REST/WebSocket protocol. Its backend/model catalog is provided by the attached
runtime (`dsh:<profile-id>` / `gui:<backend-key>`), and create, input, interrupt,
permission and human-response commands execute on that runtime. A stopped runtime
retains its published history; new execution requires its Host to reconnect.
Runtime history retains the latest 10,000 events per conversation. Shared session
IDs and command results persist across backend restarts. An uncertain operation is
never automatically submitted again with a new request ID.

A GUI-first installation and dsh discover the same authenticated loopback service
through `workbench-connection.json`. Existing native history remains available;
when its GUI owner is alive, dsh attaches a shared view. Once that owner is closed,
opening saved history uses the existing native import/resume path. Starting a
separate isolated backend (explicit URL/token/config or `KODE_DSH_HOME`) intentionally
creates a separate session directory.

Both frontends expose shared communication and memory switches. In the original
GUI use Settings → 会话互通与记忆 → Configure Agent access to register the managed
MCP launcher, then start a new Agent session. No manual `KODE_MESSAGING_CONFIG`
editing is required. dsh registers its scoped tools through the Host integration.
The backend enforces both switches on each tool call. Agent memory proposals stay
pending until reviewed through the original memory UI. MCP registration remains
inactive outside a Kode-managed GUI session; backend admin credentials stay out of
browser bundles and Agent tool arguments.

For isolated acceptance testing, build the frontend and debug Rust binaries, then
run `node integrations/dsh/scripts/test-mobile-sync.js` from the `kode` directory.
It starts real backend, cloud, GUI and dsh processes with deterministic native CLI
fixtures. It covers GUI-first attachment, mobile creation and replies through both
runtimes, deduplicated sends, dsh permission execution, shared settings and custom
ACP Agent restoration after a GUI restart. It does
not invoke a model or change user Agent configuration.

### Native process history

Recent-history imports retain native timestamps, turn boundaries, command/edit
calls and their results. Imports are seeded before publishing the Agent, so the
driver allocates its next turn after the imported maximum. Reasoning delta
variants and native command events use the same canonical chat event flow as
live text. Only genuine cancellation ends a turn as aborted.

Older text-only caches can be repaired without changing the native CLI thread or
session address. Stop the dsh Web Host first, leaving its Kode backend running:

```sh
node scripts/repair-native-history.js \
  --home /path/to/dsh-home \
  --url http://127.0.0.1:47870 \
  --token-file /path/to/admin.token \
  --runtime-modules /path/to/dsh/node_modules
```

The default command reports a repair plan. Add `--apply` to acquire each session's
kernel writer lock, back up its artifacts under `DSH_HOME/migrations`, preserve
subsequent live events and replace only the derived historical cache. The repair
validates released event relationships and writes a separate, checksummed header
frame. Restart the Web Host after repair. Original CLI history is never changed.

Native Agent model changes are recorded in the current session without saving dsh global defaults or reloading its session service. The Web transport waits for the owner read endpoint before opening its first subscription; it never retries session creation or prompt submission. Inline file citations split supported line suffixes before entering the existing dsh preview, preserving the owning Host and file policy. Historical tabs whose original Agent profile has been removed are left intact rather than rebound to another installation.

### Native commands and skills

Human `!command` input runs through the selected Host's existing dsh shell in the session workspace without starting a model turn. Output and exit status appear as a tool result; bounded context is durably forwarded with the next ordinary prompt. Peer messages never activate this shortcut.

The existing slash menu contains session-scoped native capabilities, including Claude and CodeBuddy commands/skills received after ACP setup. Namespaced commands also have a hyphenated menu alias because the pinned registry does not accept colons; dispatch retains the native name. `/help`, `/status`, `/model`, `/mode`, and `/shell` are session utilities. Codex additionally maps `/compact`, `/review`, `/mcp`, and `/skills` to app-server methods. Commands requiring a CLI window, login, or a different conversation identity are rejected explicitly. Native control commands never fall through to an ordinary model prompt.

Codex `$skill` completion reads `skills/list` for the current profile and workspace. Selection preserves existing draft references; matching explicit references become native skill inputs containing the discovered name and path. Identical same-name skill copies are collapsed at catalog load, retaining the first advertised path; different-content copies remain ambiguous. Contents are re-read on every reload, so updates cannot reuse stale fingerprints. Claude and CodeBuddy skills remain native slash commands. Unique advertised display names and case variants resolve to canonical model IDs; unknown or ambiguous names are rejected.

Saved native tabs can be pinned, renamed, archived, and restored through canonical Kode metadata even if their Agent configuration or adapter is gone. These actions allocate no Agent, import no transcript, and never rewrite CLI logs. Archive state stays in the workspace document; the session index retains the identity a future import would use. Kode's catalog respects that archive state too.

SSH forwarding retains the saved tab's native backend/thread identity when applying these metadata operations on its owning Host. Foreign conversations without project membership remain under that Host in the sidebar instead of leaking into this computer's ungrouped sessions. Opening saved history resolves stable profile IDs and desktop backend aliases before unique legacy display names; an explicit missing or ambiguous Agent is never replaced with another configuration.

Packaged Desktop installations resolve the bundled `kode` executable by absolute path before falling back to PATH. An explicit `sshTunnelCommand` still takes precedence.

Explicit runtime creation reserves a backend routing ID before the target receives its first prompt. Its empty DTO remains retired until content is published, so this does not reintroduce blank catalog entries. Creation returns both that numeric ID and the native runtime session ID. Legacy empty creation receipts can recover after a new Host boot using the same request ID and deterministic session identity; complete receipts and input submissions are never replayed.

A shared saved-session import marker is reused only when the current Host still lists its local persisted session. If that artifact is missing, opening the conversation reimports available native CLI history under the same session identity before attaching it to the workspace. Unavailable native history fails before workspace creation; cold runtime projections do not stand in for a live owner.

### Native conversation presentation

These extensions live entirely in this plugin; they do not require editing dsh
source or its installed files. DSH version declarations use `"*"`, with
Node.js `>=24.9.0`. Slots, input-trigger sources and native UI
primitives provide the integration. A reversible presentation adapter wraps
dsh's `commandUi.candidates` and input controller to share the native
menu for `/` and `$`; interface changes in new dsh versions are handled as they arise.
Installation still requires the Kode backend and configured, authenticated
Agent CLIs. `serverCommand`/`serverConfig` can start an existing backend binary;
the plugin is not a standalone backend installer.

Configured native CodeBuddy presets appear as built-ins without rewriting
their IDs, executables or saved bindings. Additional installations remain
independent custom Agents. Every built-in Agent uses its existing Kode icon.
Avatars belong to individual conversations: the header and sidebar menu open
a responsive chooser with eight columns at its desktop width. The chooser
reuses Kode's avatar library, or `avatarDirectory`/`KODE_AVATAR_DIR`. Artwork is
served by the entry Host even for SSH conversations. The execution Host saves
the gallery ID in canonical session-index metadata; an unbound conversation
temporarily uses `presentation.sessionAvatars` until its native identity is
saved. Agent launch bindings are unchanged.

Missing or nullable imported GUI avatar fields inherit the Agent default. A
non-null conversation choice overrides that default. An explicit choice of the
built-in icon is retained as a null entry in `presentation.sessionAvatars`, so
native catalog synchronization and cold restore cannot confuse user intent
with an unset optional GUI field.

Appearance (`ui-theme`, including native font roles) belongs to the entry Host,
so switching SSH execution does not change the window theme. Execution settings
remain owned by their selected Host. Native model discovery carries published
reasoning effort choices; the selector validates and forwards only those values.
Selecting a model or effort returns to the parent menu. Fast switches stay in
the current menu, so multiple parameters can be changed before dismissing it.
Fenced `console` tool output uses dsh's Markdown code renderer.

The slash menu groups quick actions, Agent commands and skills with consistent
icons. Skill classification uses native metadata or bounded SKILL.md discovery.
Codex `$` completion uses dsh's menu and guarded draft insertion, including
namespaced skills. Shared `/rename`, `/diff`, `/stop` and frontend `/new` are
available. Frontend `/clear` starts a fresh conversation with the same name,
Agent, model/effort/Fast and execution directory, retaining the old history.
Codex rename also updates its native thread title. `/plan` is offered
when the app-server advertises that collaboration mode. For Claude adapters
without native `/autocompact`, `/autocompact on|off|status` records the preference
and passes SDK settings when reopening the same native thread at the next turn
boundary. This fallback does not implement numeric context-window arguments.

### Native command and appearance controls

Codex workspace skills appear in the `/` menu under **技能**, alongside the
existing `$` completion. Selecting a skill dispatches its original name and the
workspace-discovered path as a native Codex `skill` input; namespaced menu aliases
retain their original native identity.

Codex and Claude Code expose bare `/resume` as a session picker. It searches the
current execution Host's registered native history for the selected Agent
configuration, by title, workspace or native ID. Selecting a saved conversation
uses the existing history import and native resume/load flow; it does not send
`/resume` to the model or replace the current conversation's identity. Unregistered
CLI histories are outside this picker’s catalog.

Click an Agent's avatar in Agent settings to choose its default from the entry
frontend's existing avatar library. This works for built-in and custom Agents,
including DeepSeek Harness when installed. Individual session avatar overrides
(including an explicit reset to the native icon) take precedence. The dsh plugin
owns the picker and image delivery; Kode persists `presentation.agentAvatars`
alongside session appearance metadata. Executable profiles and bound launch
snapshots are unchanged by appearance edits.

### Ordered native output and compact operation cards

Native commentary, tool boundaries and final answers are committed to distinct canonical steps. The pinned official Chat UI is bundled as `@kode/dsh-chat`, using the native standard presentation. Text replies remain in chronological order outside the tool groups. Each consecutive run of tools shares one initially collapsed row whose title follows the latest running operation; expanding it reveals every call, including already completed ones. A later text reply ends that group. Completion-time Turn collapsing still leaves the final answer visible. Native tool renderers remain intact; individual tool completion never removes a row from history. The bundle adapts native Agent tool categories and uses its own `kode-chat` configuration namespace. Expanding the completed process reveals chronological text/tool groups; tool groups expand to individual operations. Commands use a compact monochrome summary and the official shell output renderer. Existing historical messages that were already concatenated are not rewritten.

Archived `/resume` targets are unarchived through the official workspace service before navigation. Directory-picker bindings stay stable across renders so remote browsing does not reset to the home directory. Advanced sections animate both opening and closing and respect reduced motion. Running and unread-completed sessions retain their avatars with a muted pulsing outline.

Validation for this update: released session-log compatibility and steering tests; real Codex same-turn steering; isolated browser acceptance for ordered output, nested tool expansion, archived resume, and a new worktree with preserved draft/model and verified session cwd. Internal browser acceptance reached an authenticated `git.woa.com` MR without opening an external browser.

### Saved-session and browser recovery

Opening an owner-selected saved native conversation registers its existing canonical working directory when the registry entry is missing. It never creates a missing directory, substitutes a parent workspace, or starts work while merely listing history. Unavailable transcripts and missing adapters fail before adding an empty project. Cached imported histories can restore their workspace registration without reseeding history.

The sidebar page provider leaves hidden pages unfrozen and pauses only their screencast. A browser-control timeout during tab allocation triggers one private-browser recovery and retry; it never restarts the Host or Agent services. Errors now retain their concrete description in the official browser error strip. Build the pinned presentation adapters with `npm run build:chat` and `npm run build:browser`.

Tool-group rows use a 2px vertical gap and compact 26px command headings without additional indentation. The running elapsed timer sits above the current reply. Completion transfers focus from a disclosed process to its surviving Turn header before folding, so focus protection cannot reopen intermediate replies. Interleaved steering also no longer forces a successfully completed process to remain open. Session avatar outlines use a stronger 2.5px amber/green pulse, retaining reduced-motion behavior.

### One Agent registry for this computer and paired SSH hosts

Settings → Kode → Agent edits the local Kode backend. The Agent ID, default
Agent, and each Agent’s model, reasoning effort and Fast defaults come from
that registry. The CLI host selector only changes where installation and login
are checked. Selecting a model or Agent in a conversation applies to that
conversation.

After upgrading and pairing an SSH host, its backend reads the controller’s
configuration for each new launch. Both frontends use the same paired backend.
CLI installation, credentials, environment and historical session bindings
remain on the machine that runs the CLI. Absolute controller executable paths
are resolved by command name on the SSH host. When the controller is offline,
new launches fail with a reconnect message; existing bound sessions can still
use their recorded launch configuration.

### Parallel operations and context pressure

The native driver defers a canonical step boundary while any advertised tool call is unsettled, including when reasoning, commentary and other tools arrive concurrently. Late events cannot advertise tools against a closed step. The Chat adapter retains superseded assistant messages from the same step at their original positions, so parallel native work does not erase earlier commentary.

`repairNativeStepBoundaries` is a lossless, explicit repair primitive for already affected native logs. It preserves event sequence IDs, message/tool payloads and real results; premature boundaries become ignorable audit records and step coordinates are normalized. Missing outcomes and active logs are refused. Physical artifacts must use `encodeHistoryArtifact` (separate checksum-protected header and event frames), and be validated with the released persistence reader. Back up originals before replacing any file.

The session-statistics icon is a context-pressure ring. Codex uses `tokenUsage.last.totalTokens / modelContextWindow`; ACP uses `usage_update.used / size`. Cumulative spend and cached-token counters are not added to context use. Unknown data is shown as unreported, not as zero. The same latest sample is projected on the Host and retained as a hidden client metadata node for older Hosts. The popup preserves native statistics and shows exact used/total token counts.

Owner configuration/SSH gateway routes no longer depend on the Session controller lifecycle; session-dependent synchronization is scoped separately. A history-loader failure therefore need not remove the management endpoints.

Saved native-session imports reuse existing bindings and preserve archive state. Unknown timestamps are not rendered as Unix epoch dates. Context statistics use the latest native window-usage sample, clear stale usage after compaction, and wait for a fresh sample instead of accumulating lifetime tokens.

Codex `/goal` uses native `thread/goal/*` APIs: `/goal <objective>`, `/goal` (or `status`), `edit <objective>`, `pause`, `resume`, and `clear`. Kode enables native goals on the managed app-server process and thread without changing the user's global CLI configuration. Mutations carry explicit user provenance. Running goal controls execute immediately; automatic native turns are consumed as dsh turns without manufacturing user prompts or dispatching a duplicate `turn/start`. Model and permission settings are applied before starting/resuming a goal.

### Sidebar browser display density

The private Chromium page follows the actual sidebar CSS viewport and the display pixel ratio (up to 2×, with an 8-megapixel backing-surface budget). Frames use lossless PNG so text stays sharp on Retina displays. High-density updates use coalesced surface captures triggered by browser frame changes, with one capture in flight and a 33 ms minimum start interval (up to 30 captures per second). Resizing the sidebar, entering fullscreen, and moving between display densities update the rendering dimensions; pointer coordinates remain in CSS pixels. Device metrics are restored after bringing a page to the foreground, avoiding deprecated visible-size overrides that can produce tiled captures.

Pointer motion is coalesced while requests are in flight, and adjacent wheel events retain their summed distance. Clicks, releases, keys, and resizes keep their order. Foreground targets reuse their focus and device metrics until the active page changes. Browser event streams bypass response compression and flush each frame immediately, avoiding delayed visual feedback from compression buffers. PNG captures use Chromium’s fast lossless encoder.

### Animated avatars and conversation backgrounds

The avatar picker now includes “创建头像与背景”, a refresh action, a background preview and a browser-local background visibility preference. Creation opens a separate, named local artwork conversation in the source workspace, inheriting its Agent and model selection, then stages an unsent prompt through dsh’s public draft-initialization API. The source conversation and its draft are untouched. Creating avatars and generating or replacing backgrounds all use this independent-session flow. The dsh-specific bundled copy of Kode’s avatar-generation workflow requests the existing 36-frame layout plus a separate landscape background. Kode desktop’s skill and prompt are unchanged. Existing avatars can generate or replace only their background without touching animation frames.

Conversation avatars open the picker directly. Settings → 个性化 shows the same picker as its page; Agent defaults are edited from each Agent's avatar edit badge. Choosing artwork previews it, and “确认应用” commits the selection and background visibility. The full-width background preview retains its original aspect ratio and keeps the avatar/name outside the image. User message bubbles retain their own surface over conversation backgrounds.

The edit icon beside the preview name renames the actual gallery directory. The owner-only rename API validates paths and collisions, migrates local native/GUI session references and Agent defaults, and rolls back the directory/catalog on metadata-write failure. `.dsh-gallery.json` retains old-to-new media aliases so older URLs and SSH appearance references continue to resolve without duplicating the old folder.

Gallery assets live on the browser entry Host, including when the conversation executes over SSH. Generation requires a local conversation so that its agent can write to the entry Host’s gallery. Each `gallery/<avatar-id>/` can contain `background.png`, `background.jpg`, `background.jpeg`, or `background.webp`; the selected avatar determines the conversation backdrop. Older galleries without a background continue to render normally. Backgrounds are subdued behind the conversation to preserve text contrast and can be disabled in the picker.

The picker previews idle frames; running conversations animate their avatar’s running frames at 180 ms per frame. Idle conversations remain still. Animation pauses offscreen, on hidden pages, or when reduced motion is requested. The owner-authenticated artwork API serves bounded frame sequences and optional backgrounds, checks real paths against the configured gallery, and never forwards local artwork through an SSH agent runtime.

### Recovering a missing settings API

Settings → 主机与服务 owns the service status and recovery controls for the selected local or saved SSH Host, alongside SSH connection management. 集成 and 手机与同步 show **前往主机与服务** when either the Web Host route or its Kode backend returns HTTP 404; the link selects the failing Host without switching the active workspace. `KODE_SERVICE_UPDATE_REQUIRED` identifies an older backend behind a current Host.

- **重启服务** restarts a local CLI Web Host and its verified, configured loopback Kode backend using installed files. Requests are rejected while sessions run or queue. A detached worker waits for graceful Host exit, verifies the backend command again before signalling it, and relaunches the original Web command with its original environment. It never force-kills an unidentified process.
- **更新并部署服务** updates the selected saved SSH Host through the existing deployment job, retaining SSH settings and busy-session checks. Progress is shown and settings are retried after deployment.
- **重新连接** retries settings without restarting. Desktop and unsupported launchers explain how to restart manually. A Host predating the recovery API needs one manual update/restart first. Local recovery uses installed files; it does not download a newer plugin.

Recovery is owner-authenticated. Duplicate requests are disabled; failures and readiness timeouts remain visible. `node --test test/service-recovery.test.js` exercises isolated recovery-worker processes without restarting the user's service.


### Compatibility with other Host plugins

Kode routes only sessions with an explicit `kode-agent-*` model route, the
`kode-native` preset, or an existing Kode binding to its native execution driver.
Other providers continue through the official AgentLoop, including third-party
plugins such as QQ bots. Official prompts, tools, presets and the Host default
preset remain enabled. Kode's default Agent is stored in its own registry and
does not rewrite the Host's `agent-default-model` settings.

The Kode browser workspace switches a blank conversation to the native driver
only when its Agent selector chooses a Kode route. Host-side plugin calls retain
their original creation/resume options.
The UI, transport and workspace catalog still share the Host; this is not a
blanket compatibility guarantee for arbitrary plugins that replace those same
services. Regression tests exercise official and Kode factories side by side.

### Kode 设置

全局设置中只新增一个 **Kode** 入口。页内导航可直达 常规、外观、Agent、插件与集成、手机与同步、主机与服务；其他插件继续使用各自的设置入口。

Agent 配置始终保存在本机。Agent 页的主机选择仅用于检查各台机器的 CLI 安装和登录，不会切换当前工作区。头像与背景应用到当前打开的会话。会话中的 Agent 配置、主机管理和服务恢复快捷入口会打开 Kode 页内对应分区；dsh 模型设置仍打开原有模型页面。

### Agent sharing, extensions and screen-off execution

Open **Settings → Kode → Agent 共享** on the desired Host. Configuration and handoff receipts are owned by the Kode backend SQLite store.
Extension snapshots live beside that database in its `.agent-hub` directory.
Local and SSH Hosts keep separate configuration. dsh is an authenticated API
adapter and holds no independent extension configuration.

- **息屏后继续运行** persists a Host setting. macOS uses an owned `caffeinate -i -w`
  process; Linux uses `systemd-inhibit` when available. The display can turn off.
  Disabling the setting or stopping the Kode backend releases the inhibitor. Lid close,
  explicit sleep, shutdown and unsupported system power services remain governed
  by the OS. A failed inhibitor is shown in settings.
- A native Codex `/goal` produces a durable strip above the composer. Click its
  objective to edit, or use **暂停 / 继续**. Native notifications, including model
  goal updates and completion, update the same session projection. Existing dsh
  goal UI continues to handle dsh's own goal protocol. Agents without a native
  goal protocol do not advertise this control.
- Add an HTTPS/SSH Git repository or an absolute local directory, optionally
  select a subdirectory and choose targets, then click **更新并同步**. Packages are
  snapshotted with their relative resources intact. Portable skills are linked
  under `~/.agents/skills`, `~/.codex/skills`, `~/.claude/skills`,
  `~/.codebuddy/skills`, and `~/.cursor/skills`, named `<source>--<relative-skill>`.
  Existing unmanaged files cause a visible conflict. Failed file commits restore
  previous links; removed skills/targets remove only the links Kode still owns.
- Native `.claude-plugin`, `.codebuddy-plugin` and `.cursor-plugin` manifests
  add repeatable `--plugin-dir` arguments to subsequent Kode runtime launches.
  `.codex-plugin` packages use a generated local marketplace and the native
  `codex plugin` installer, including cleanup on source removal. Native hooks
  and MCP definitions stay in their original package for these targets. Missing
  target manifests mean skill-only synchronization. Each target's status and native installation errors are shown.
  Outside Kode, the portable skill directories and installed Codex plugins are
  available normally; the other native plugin launch arguments apply in Kode.
  Existing processes may require a new session to discover changed packages.
- For Antigravity, choose the execution Host in **Settings → Kode → Agent**
  to sign in. Kode opens Google's sign-in page and sends the one-time code or
  Antigravity callback URL to that Host's `agy`. It checks the CLI's account
  usage response to confirm sign-in. The account and credentials stay on the
  execution Host.
- In **插件与集成**, select **Antigravity** as a source target and click
  **更新并同步**. Kode calls `agy plugin install` for native Antigravity
  packages and Claude packages that agy can convert. It preserves packages
  installed by hand and links loose skills in `~/.gemini/config/skills`.
  A synced HTTP MCP shows **在 agy 中授权**. The button opens agy's
  `/plugin` UI on the selected Host. Expand the installed plugin, choose
  **Sign in**, and follow the browser and terminal prompts. If prompted to
  trust the directory, it is an empty directory created for that terminal.
  Check completion in agy, whose headless plugin list does not report OAuth
  status. If the Host cannot open the embedded terminal, run `agy` on that
  Host and use `/plugin` there.
- **交接** in the DSH conversation panel opens a new conversation on the same
  Host and workspace. **迁移** is the default. The target Agent reads recent
  saved text, writes a short brief, and continues the task even if the source
  CLI is unavailable. **技能** runs the bundled `kode-handoff` skill in the
  source conversation. The source Agent must be idle and prepares a Markdown
  brief of up to 12,000 UTF-8 bytes for the target. Both modes preserve the
  source conversation and reuse the same target and prompt on retry. Reopen
  the dialog and choose **继续交接** to retry a staged request, or **打开会话**
  if recovery finds that its target already has a conversation.

Extension releases are kept while older runtime processes may still reference
those snapshots. Native plugin packages must provide manifests compatible with
any selected native targets; arbitrary proprietary plugin code is not portable.
All hub endpoints are owner-only; configuration and handoff transcripts are
stored in the private backend SQLite store. The GUI can use the same service
through `agent_hub_action` and `shared_session_handoff` IPC adapters. Managed
plugin launch arguments are returned separately from editable Agent configuration.
Native installer checks run through an isolated backend without inference or
changes to a real account:

```sh
KODE_TEST_NATIVE_PLUGIN_CLI=1 node scripts/test-integration.js
```

### Exact model reasoning capabilities

ACP Agents may advertise thought-level options only for the model currently
selected in their protocol session. Both selector discovery and runtime exact
model resolution must select the requested model before reading its capabilities;
the generic default-model catalog is not authoritative for another model. The
probe cache is scoped by profile revision, workspace, requested model and
extension revision, and refresh invalidates all model entries for that provider.
Canonical reasoning metadata is published from the same advertised effort list.
Unsupported effort values remain errors; saved user choices are never silently
downgraded. Cold resume and prepared calls use the same exact resolution path.

### Optional plugin history records

Kode metadata writers must use `appendPluginRecord` from the installed dsh
Session package. A raw `session.append('plugin:…', …)` creates a required unknown
event and can block every session listing, resume, and handoff after reload.
Regression checks must include `validateStoredEvents` from the released
persistence package; relationship checks alone do not enforce event vocabulary.

Upgrading the plugin fixes future writes; it does not rewrite existing session
artifacts. If a history still reports an unknown non-ignorable Kode record after
upgrading, repair that stored history once using the commands below. No Host
restart is needed for the offline repair; retry loading the history afterward.

For older Fast/shared-interaction metadata written without `ignorable`, run
`scripts/repair-plugin-records.py --home <dsh-home> --session-id <id>
--runtime-modules <released-node-modules> --node <node-24.22+>` to report first.
`--apply` requires the kernel writer lock, validates with the released reader,
backs up the original log and projection cache, and atomically replaces the log.
Only the two known optional Kode record types are admitted; their sequence,
timestamp, payload and all other events stay intact. Other unknown required
events still fail validation. Stop the owning session before applying repairs.


### Native executor reload and misplaced system heads

The native model adapter also rejects ordinary-loop `prepareCall` admission.
Configured restores can enter the released loop through `resumeWith`, bypassing
the factory wrappers. The rejection runs before the loop commits its system
prompt. Model discovery uses `resolveModel`, and the native driver dispatches
through `stream`. The direct-restore regression exercises the released loop,
checks that native execution never starts, and validates the resulting history.

A native CLI history does not contain the harness-owned protected system head.
During a Kode plugin reload its durable sessions must fail closed until their
native executor is available. The routing sentinel preserves this distinction
while allowing ordinary dsh sessions to keep using their official executor.

The inbox maintenance script also recognizes a late harness `system/message`
after proven native CLI history. It preserves the entire misplaced event as an
ignorable `plugin:kode/system-head-repair` record, retaining its sequence and
original prompt, and validates the full result with the released V4 reader.
It never rewrites normal protected system heads or unproven/foreign histories.
Repairs still require the writer lock, exact artifact/cache backup and atomic
replacement. Applying a repair does not replay any user input.


Run `node scripts/audit-history.js --home <dsh-home> --runtime-modules
<released-node_modules>` (Node 24.22+) for a read-only audit. It enumerates current
session folders every time, including conversations created since the last
scan, and validates released V4 envelopes, relationships, fork cuts and inbox
prefixes. It reports artifacts changing during a read and exits nonzero on
validation failures. It never repairs a log or replays a prompt.

### Compact legacy streaming logs

Stop DSH Desktop and Kode Hosts using the target home. Run the preview with the
DSH Node runtime (24.22.3 or later) on macOS or Linux with `lsof` available.

```sh
node scripts/compact-dsh-logs.js --home <dsh-home>
node scripts/compact-dsh-logs.js --home <dsh-home> --apply --offline --backup-dir <existing-directory> --runtime-modules <dsh-node-modules>
```

The preview reports candidates and their original SHA-256 hashes. Apply checks
for open files and holds the DSH session writer lock through replacement. It
validates the checksummed output with the released reader and saves the original
bytes and both hashes in the backup directory. Each removed streaming delta
leaves a small ignorable record at its original sequence so existing fork cuts,
projection checkpoints, and Kode event IDs still refer to the same positions.
The repository's installed DSH dev dependencies can supply the reader when
`--runtime-modules` is omitted.


Historical human messages (including admitted steering messages) have an **编辑并重发** action. Editing continues the same Kode conversation with its title, Agent, project, and attachments. The active transcript ends at the edited position and the replacement starts a new turn. The original events remain in the append-only log for validation and replay. The edit changes conversation context only. It does not roll back workspace files.

When the native Codex turn can be identified, Kode reverts the existing thread to that boundary. Claude uses an Agent checkpoint before the edited prompt when its replay can identify an unambiguous checkpoint, keeping the Kode session ID even though the CLI assigns a new native ID. ACP Agents without a usable checkpoint receive a text-only excerpt of up to 12,000 UTF-8 bytes from the retained prefix once. The edited message retains its own attachments. Subsequent requests use the bound native thread. Retrying an edit request is idempotent, including after restarting the Host.

The single application-wide top-edge token island reports CLI history totals on the selected Host, separately from the composer's context-pressure indicator. It refreshes every 30 seconds while visible and exposes today/month/all totals and selectable Agent/model breakdowns. The owner-only `/api/kode/model-usage` proxy uses the existing bridge collector through `/api/v1/messaging/model-usage`; it never exposes backend credentials. Remote calendar boundaries follow the viewer's timezone. Background jobs use the native output/stop panel above the composer. The Worktree branch dropdown contains its own search field for local/remote branches, retains the selected starting point when filtered out, and supports Escape/outside dismissal. The token island uses the Kode dark silhouette, green totals, per-Agent/model stacked bars, period-aligned activity cells and reduced-motion-aware unfold/fold animation. Inline history editing fills the conversation content column.

Cursor account usage can supplement local TUI hook records. On the bridge's
execution Host, provide `CURSOR_API_KEY` or `CURSOR_AUTH_TOKEN`, or use an
existing Cursor CLI auth file with a readable `apiKey` or `accessToken`.
Kode does not ask Keychain for access or start an interactive login. Usage
reads trigger a background refresh at most every 10 minutes, beginning with
the preceding 30 days. Results are saved locally to
`~/.kode/usage/cursor-cloud.jsonl`. Missing credentials and sync failures do
not interrupt local history reads. Since the download covers the account,
configure cloud sync on just one Host per Cursor account when combining
multiple Hosts in the usage panel.

Native factory setup runs after SessionStore entry and creation publication, matching the DSH 0.2.2 lifecycle guard. Model/preset/binding writes therefore remain inside a registered store during both creation and resume.

DSH 0.2.2 tool calls are dispatched through the selected scoped batch executor; older Hosts retain single-call dispatch. Native adapters keep their own tool history without duplicate batch logging. This includes native background-job registration and the original host approval/policy pipeline.

Restarted empty Desktop composer artifacts may include `session/end-seed`. Cold directory and runtime classification treats non-inherited seed sealing as setup-only, preventing empty profile-directory placeholders from reappearing as ungrouped histories. Inherited branches, queued work, real messages and unknown events remain visible; no artifacts are deleted.

On DSH 0.2.2, cold-history inspection uses `sessionQuery.observeSession` when the legacy controller inspection API is absent, and releases every retained observation after copying its immutable event snapshot. Both the owner directory and shared runtime publication use this adapter, so existing empty drafts are hidden and prior publications retired. Desktop MCP launch preserves `ELECTRON_RUN_AS_NODE=1`; plugin reload retains the base Connection identity and restores original Cordis input methods.


### Restart continuity and usage filtering

**Kode → 常规 → 会话恢复 → 重启后自动续接** is enabled by default and persisted per execution Host. An execution-intent journal records running sessions; on the next Host boot, cold log inspection admits only restart-interrupted turns. Normal completion, explicit stop, archived history and already active sessions are excluded. Recovery retains the same conversation and recorded Agent/model/permissions, consumes existing queued input without duplication, and otherwise submits a continuation reminder. Permission prompts still require the configured approval flow. Old idle history is never treated as interrupted work. On the first upgrade boot without an intent journal, only restart evidence from the preceding two minutes is admitted. Already materialized idle tabs remain eligible; crash-boundary repair retains an ignorable restart-evidence marker so it is distinct from a user interruption.

The token island scopes today to 00:00–now (hourly buckets), month to the first day–now (daily), and all to the earliest history–now (monthly). Switch between Agent/model and toggle multiple colored legend controls; totals, stacked bars, activity cells and the grouped detail table share the selection. An older remote service shows an update notice rather than an invented breakdown.


### 会话完成与等待操作通知

在 **Kode → 常规 → 会话通知** 中允许系统通知，并分别控制“会话完成”和“等待操作”。偏好保存在当前设备；Desktop 使用系统通知，Web 版本需要浏览器支持并授权。

- 原生 dsh 的侧边栏状态提示继续保留。Kode 补充系统通知：本轮成功结束且队列为空时通知；提问、计划确认或审批等待超过 250ms 时通知。取消、主动停止、异常退出和子 Agent 的内部完成不会误报成功。
- 正在前台查看的会话不弹通知。通知只显示会话名称，不包含问题正文、命令参数或回答；点击后返回对应主机和会话。问题解决后撤回等待提醒。
- 本地及本次打开过的 SSH 主机保持独立通知连接。远端也需安装本版本插件；尚未连接的主机不会为通知而自动启动。首次连接不补发过去的完成通知，短暂断线按事件游标补齐并去重。
- macOS Desktop 的“前往系统设置”会打开当前设备的通知设置，查看 SSH 会话时也使用本机入口。网页权限允许不代表系统已授权，开发模式显示为“DeepSeek Harness 开发版”，并需要有效的应用签名。通知发送失败会显示恢复提示。Web 版本请在浏览器站点设置中授权。通知展示受系统专注模式和通知偏好控制。


macOS 使用 `electron app-directory` 开发启动时，npm 分发的 Electron 可能只有未封装的链接器签名，系统通知会返回 `UNErrorDomain 1`。开发启动器应先运行 `scripts/prepare-desktop-notifications.sh /path/to/Electron.app /path/to/cache`，使用其 stdout 返回的应用包内 `Contents/MacOS/Electron` 启动原有 app-directory。脚本保留原运行时，在独立缓存中复制，设置独立的 `com.deepseek.dsh.development` 标识和“DeepSeek Harness 开发版”名称，完整 ad-hoc 签名并注册到 Launch Services，按运行时内容复用，准备失败时阻止启动。正式签名的 Desktop 包使用原有发布流程。

### Packaged macOS Desktop application

The official Desktop app can use the same system menu-bar token panel and native
notification bridge. Install the Kode bundle first, quit the official app, then run:

```sh
node /path/to/installed/@kode/dsh/scripts/install-desktop-app.js "/Applications/DeepSeek Harness.app"
```

The installer validates the app identity, signature and upstream window contract,
patches a staged copy, updates Electron's ASAR integrity hash, and seals the local
app with an ad-hoc signature while retaining hardened runtime, its entitlements
and nested binaries.
Only a verified staged copy replaces the app; no old application bundle is retained
after success. It retains the official app identifier, runtime, profile and update
feed. Launch the usual `.app`; no development launcher is needed. This is a local
integration, not a publisher-signed release. An official update replaces the
bridge; rerun the installer against the updated app. Native helpers are embedded
in the app resources and do not import files from a development checkout.

Compatibility is tested against DSH Desktop 0.2.2-rc.3 / Cordis 4.1.0. Run
`npm run test:desktop-runtime -- /path/to/extracted-desktop/dsh` to repeat the
full integration suite against an extracted release. The resolver fails when a
release package is missing rather than using a local dependency. UI generators
retain their pinned upstream source; the runtime matrix does not change it. Earlier
Cordis 4.0.5 remains within the plugin's peer range. Repacking preserves upstream
native unpacked paths and executable modes. Unknown window contracts fail before
the installed application is replaced.

### Unpacked macOS Desktop development shell

The owned native bridge supplies menu-bar token usage and native completion/wait
notifications in the unpacked development shell:

```sh
node /path/to/installed/@kode/dsh/scripts/install-desktop-shell.js /path/to/unpacked-desktop
```

The installer validates the Desktop package, keeps `.before-kode-shell` backups,
and refuses packaged `.app/Contents` paths. It must be run from the installed
plugin so the shell imports its stable path. Launch the signed development
Electron runtime produced by `prepare-desktop-notifications.sh`; set
`KODE_DESKTOP_EXECUTABLE` to its `Contents/MacOS/Electron` path so in-app restart
retains that application identity. Older cached generic Electron launches migrate
to their matching, signature-verified development runtime before starting the Host;
original launch arguments are preserved and identified runtimes never relaunch again.

**Kode → 外观 → 显示 Token 刘海** controls both the native menu-bar panel and the in-app fallback. This device-local preference takes effect immediately and survives restart. Disabling it also stops token polling; enabling it reopens the collapsed panel. The adjacent “刘海用量范围” selector persists Today / This month / All time and updates the collapsed meter immediately; expanded detail filters remain independent. On camera-cutout screens, the collapsed panel hides the Kode/remote name and period caption, retaining the global status dot, total and disclosure control. Both native geometry and CSS use compact 24/96-point wings; plain screens keep their descriptive labels.

The token panel stays on the DSH main window's display, including when another
app is in front. Moving/resizing the owner updates its display; hiding or minimizing
the owner hides the panel. Plain menu bars use their own
height; internal camera clearance comes from AppKit's actual screen safe areas.
The installers set `AppleMenuBarVisibleInFullscreen` for the corresponding
`com.deepseek.dsh` or `com.deepseek.dsh.development` app, keeping the application menu and system status
items visible alongside Kode in native full screen. The panel avoids process
activation-policy transformations. App focus changes leave the panel in place
without repeated hide/show calls or moving it to another display.

The status dot aggregates all non-archived conversations across the current
catalog and connected Host directories, independently of sidebar or overlay mounting.
Direct subscriptions preserve the receiver of workspace controller methods; passing
its getSnapshot unbound throws refreshSnapshot and previously froze the island gray.
Subscriptions follow native service availability and release on plugin disposal.
It shares project priority: awaiting action (amber), completion unread (green),
running (blue), then idle (gray). Live current-Host facts override catalog facts.
Hidden, blank, archived and disconnected-Host stale sessions do not participate.

The menu bar has a continuous black surface with square top corners and only
CSS-drawn bottom corners; native window rounding is disabled. Full-screen
transitions restore the panel and retain the last measured cutout when macOS
temporarily hides auxiliary menu regions.
The build ships a small universal geometry reader; users need no compiler. Browser and
unmodified Desktop shells retain the in-app token island and browser notification
carrier. Completion and wait notifications honor their settings even when the
conversation is currently visible.


Client batch resources retain up to 64 exact immutable URLs for the lifetime of
the DSH module registry, covering consecutive plugin recompositions and Kode
unload/re-enable cycles. Unknown revisions still return 404, and old requests
never receive newer code. The jobs dock preserves the official entry's injected
state hooks and localization, which are stored separately from its slot options.

### A promoted conversation keeps a usable composer

A blank conversation binds its default Agent on first open. Promoting it to a native Agent
disposes and resumes that Session on the Host, which relays `api-session/removed` and then
`api-session/added`. dsh alpha.3 flags the resident client Session `removed` on the first
relay and never clears it on the second, so its composer stayed disabled while the right
sidebar or any other reference kept the scope alive. Releasing and reopening the main view
never repaired that (and, while a cordis identity guard compared two fresh proxies, left the
page on the empty hero), so that reset is gone. The client now clears the flag when the
selection answers `rebound`; both relays arrive before that answer. dsh's own `resync()`
republishes the Session. A new project on an SSH Host therefore opens with a working
composer and stays usable across Agent switches. Regression coverage lives in
`test/agent-rebind-navigation.test.js`.

### 设置分类约定

常规收纳会话恢复和通知；外观收纳状态/用量显示、头像与背景。Agent 配置、插件与集成、手机配对和同步、SSH 主机及服务分别保留独立页面，因为它们有完整的编辑或部署流程。小开关应归入这些稳定分类的页内分组，避免按功能持续新增导航项。常规默认打开，原通知/个性化入口继续映射到新分类。重启续接继续写入此计算机的服务配置；通知和刘海继续保存在当前设备，头像仍应用于当前会话，不因合并页面改变作用范围。

Settings groups fill their content width, including nested avatar/background editors; only the settings page owns the overall width limit. Group boundaries own their divider, so the final preference row does not draw a second line.

### Localization and the UI copy table

The integration now participates in the three separate DSH localization contracts instead of
showing Kode-owned Chinese copy in every language:

- **Plugin metadata** — `locale/<language>.json` carries `meta.title` and `meta.description`
  for all eight built-in DSH locales (`en`, `zh`, `ja`, `es`, `fr`, `de`, `ru`, `pt`).
  `package.json` exports `./locale/*.json` and ships the directory in `files` and in the
  platform bundle, so the Plugin Manager and package detail views resolve through
  `ctx.locale.resolveText` instead of falling back to the npm package name.
- **Client UI copy** — `locale/table/messages.json` is the single source of truth. Each row
  is one Chinese source string (also the dictionary key), each column a language; the `zh`
  column is the key itself and `en` is the required baseline. Sparse columns are valid: a
  missing entry walks the DSH fallback chain to English, never shows a synthetic key.
  `scripts/i18n-table.js` transposes the table into `ctx.locale.register('kode', …)`
  dictionaries, which `scripts/build-agent-client.js` injects into the Client combo as
  `/* @localeTable */`. Adding a language means adding a column (plus its label) and filling
  as many rows as are available — no source-code changes.
- **Readable artifacts** — `npm run i18n:table` regenerates `locale/table/TABLE.md`
  (key × language matrix with per-language coverage) and `npm run i18n:report`
  regenerates `locale/table/COVERAGE.md`, the walk-through of Chinese literals
  still outside the table. Neither is a PR artifact: `TABLE.md` only mirrors
  `messages.json`, which `i18n:check` validates directly, and the coverage walk
  embeds Client source line numbers. Both are release/manual snapshots. The
  release workflow publishes fresh copies and `i18n:check` only warns when a
  checked-in copy is stale (see `kode/scripts/verify.md`).
  `npm run i18n:check` fails on missing baselines, unbalanced `{name}` placeholders,
  unlisted languages, empty strings, newlines, U+200B and U+FEFF. `npm run i18n:scan`
  prints the remaining candidates; `npm run build:client` refuses an invalid table.

At runtime `src/agent-client/locale.js` owns the namespace: `installKodeLocale(ctx)` registers
one owned effect per language and binds `kodeT`; the shared `h` wrapper translates display
props consumed directly by DSH primitives (`children`, `title`, `aria-label`, `label`,
`closeLabel`, `description`, `text`, …), the display fields of `options`/`items`/`footer`/`rows`
data, and exact dictionary keys in composed copy. Protocol values, `data-` attributes and user
content stay verbatim: unknown strings are returned unchanged. Slot outlets already re-render
on locale revisions through the DSH renderer; portals can subscribe with `useKodeLocale()`.
Registry labels are render-time thunks (`label: () => kodeT('…')`) so a language switch
recomputes them. New copy should call `kodeT('中文')` (or be registered with `locale: 'kode'`
to receive the `t` seat) rather than hardcode a string.

All eight built-in languages have complete dictionaries (coverage matrix in `TABLE.md`).
Composed strings with `{name}` placeholders use `kodeT(key, params)` with placeholder rows in
the same table; the Chinese template text stays the key so the identity fallback is readable.
`i18n:check` rejects unbalanced placeholders and any `kodeT` call whose key is
missing from the table. A stale `TABLE.md` or `COVERAGE.md` only produces an
advisory note; refresh them with `npm run i18n:table` or `npm run i18n:report`
at release prep or when starting a localization walk-through. `COVERAGE.md`
counts the remaining `${…}` templates per file so they can be migrated
incrementally.

The walk also removed a language-coupled selector: `styles.js` used
`nav[aria-label="会话层级"]` to align the session header, which stopped matching as soon as
the official `session.hierarchy` copy was translated. Both rules now key off the adjacent
`[data-slot="conversation.session.header.actions"]` structure.

Known boundaries, tracked in the release/manual `locale/table/COVERAGE.md` snapshot rather than silently rewritten:
remaining template literals and `${…}` fragments need placeholder rows plus explicit
`kodeT` calls; Host-side command/tool descriptions, bot and WeCom templates, connector/extension
catalog text and API errors are not GUI dictionary copy; the pinned upstream Chat bundle only
ships `zh`/`en` dictionaries, so its Kode-added keys fall back to English in the other six
locales; and `packages/chat/workbench-ui.js` (the token island injected into that bundle) is a
separate Client combo that still needs its own `ctx.locale.bind('kode')` wiring.

### Desktop runtime resource settings

The Kode launcher scales the DSH Node old generation limit between 1024 and 2048 MiB by default (`clamp(floor(totalmem / 16), 1024, 2048)`).
Set `KODE_DSH_HEAP_MB` to an integer of at least 128 to adjust it. This is
not a limit on RSS, native buffers or child processes. On Unix with Node
execve and the npm bin link, DSH replaces the launcher. Set
`KODE_DSH_SUPERVISED=1` to keep the legacy supervisor.

New private desktop installations omit the optional native LibreOffice
conversion and SenseVoice speech engines after npm installation. npm may
still download and cache them. Existing full installations are preserved.
To enable these features, launch Kode with `KODE_DSH_FULL_RUNTIME=1`
and reopen DSH with network access. The launcher restores the platform
packages under the install lock. This does not modify the shared DSH profile.
