---
schema_version: 1
id: remote/cloud-sync-protocol
kind: spec
title: kode centralized session sync and command routing v1
status: active
verifies:
  - rust
  - flutter
paths:
  - crates/kode-sync-server
  - apps/gui/src-tauri/src/cloud_sync.rs
  - apps/mobile
  - deploy/docker-compose.sync.yml
---

# Kode centralized sync protocol v1

> **L1/L2 权威声明**：本文只规范各自 L3 业务端点与鉴权模型；所有 L1/L2 公共信封（`StreamEnvelope`/`upstream_seq`）、握手（`ProtocolHello`）、流控（`stream.heartbeat` / `stream.missed` / `StreamTracker`）与 `after_seq` 历史补拉，一律以 [`.specops/specs/json-protocol-stack.md`](./json-protocol-stack.md) 与 `crates/kode-protocol` 为唯一权威。本文不重复、不覆盖这些公共契约，也不删改原有业务细节。

This contract replaces direct desktop-LAN pairing for Kode Mobile. The direct
Bridge protocol remains available for SSH/remote-desktop transports, but the
mobile companion uses only the centralized service.

The multi-account [account relay](./account-relay-protocol.md) reuses these
agent frames for signed-in desktops; this single-user server is unchanged.

## Trust and execution model

- The desktop is the only process allowed to write to a local PTY.
- The desktop opens an outbound WebSocket to the center; the center never
  initiates a connection to the desktop and the phone never learns a LAN IP.
- The center stores a durable mirror of session metadata and semantic events.
- Mobile commands are online-only with a 30-second TTL. If the desktop is
  offline the API returns `409` and does not queue the message.
- Text input reuses `kode_bridge::submit_text_input`: body first, then a
  separate carriage return after 50 ms.

## Credentials and pairing

1. The desktop registers an installation at `POST /api/v1/devices/register`.
   It stores the opaque device token in `cloud-sync.json` with mode `0600`.
2. The desktop creates a two-minute, single-use pairing at
   `POST /api/v1/devices/:id/pairings` using its device bearer token.
3. The QR is
   `kode://cloud-pair?server=…&pairing_id=…&secret=…`. The secret is random,
   shown only through the QR/copy action, and stored server-side as SHA-256.
4. Mobile claims it through `POST /api/v1/pairings/:id/claim` and stores the
   returned mobile access token in platform secure storage.
5. A binding grants `sessions.read`, `sessions.content.read`,
   `sessions.send`, and `workers.monitor`. Server authorization is mandatory
   for every REST/WS path. Older bindings without `workers.monitor` remain
   scoped to their issuing Worker.
6. `DELETE /api/v1/bindings/current` revokes the current mobile token. When the
   last binding is revoked, the desktop agent immediately stops uploading.

Session synchronization remains disabled while binding count is zero. A claim
notifies an already-connected agent with `pairing.bound`; a reconnect learns
the same state from `server.hello`.

## Stable IDs and persistence

- A desktop process creates a random `boot_id`.
- The center maps `(device_id, boot_id, local_session_id)` to an autoincrement
  cloud session ID. Mobile continues to use numeric IDs without collisions
  across desktop restarts.
- Sessions, non-PTY semantic events, pairings, bindings, and commands are stored
  in SQLite. WAL and foreign keys are enabled; the database lives in the
  `kode-sync-data` deployment volume.
- Event identity is a SHA-256 digest of device, boot, local session, timestamp,
  event type, and payload. Replayed bus history is inserted idempotently.

## Desktop agent WebSocket

Endpoint: `GET /api/v1/agent/ws?device_id=…` with a device bearer header.

Desktop to center frames:

- `hello { boot_id, sessions: [{ local_id, dto }] }`
- `event { boot_id, local_session_id, event }`
- `command.result { command_id, status, error? }`
- `ping`

Center to desktop frames:

- `server.hello { sync_enabled, binding_count }`
- `pairing.bound { binding_count }`
- `binding.changed { sync_enabled, binding_count }`
- `command { command_id, local_session_id, kind, payload, expires_at }`
- `pong`

The desktop sends only its current session snapshot after binding, reconnect
or bus lag. It declares `setup.history.v1` in `hello.capabilities`. On a live
session's `/history` read the center requests one `setup.request` of kind
`history` with `{local_session_id, from, limit}` (default 1,000, maximum 2,000).
It checks the responding boot and session, then merges the page into the
SQLite mirror without publishing old events or patching current session state.
The bounded result includes live rows and command receipts. Offline, exited
or legacy sessions use the retained mirror, as do unavailable desktop reads.
Upgrade the center first: older centers only read their existing mirror.

If a session is created after the snapshot, the desktop refreshes the
snapshot before sending the session's first event; events must never arrive at
the center before their session mapping exists. The desktop keeps the most
recent 512 command receipts. It records
`accepted` before PTY execution and never replays a command whose previous
execution outcome is uncertain.

An authoritative hello snapshot publishes `session.created` for a new cloud
row and `session.updated` with the complete DTO for an existing row. Mobile
must replace its cached DTO on either event. A new/reconnected mobile socket
also refreshes `GET /api/v1/sessions` after `connection.hello`, because mobile
operating systems may suspend the incremental WebSocket while backgrounded.
Desktop title changes additionally emit sparse `meta { title }` events so a
live mobile view updates without waiting for either reconnect.
Every desktop rename entry point (dialog and sidebar inline edit) must call
`set_title`; a frontend-only rename never reaches the bus. Once a title is
pinned by the user, JSONL-derived `meta` events carry `title: null` so a late
AI title cannot overwrite the user's name on mobile.

Snapshots contain active sessions only. Exited sessions remain server-side for
audit/history retention but are excluded from the mobile list, and a live
`session.exited` event removes the row immediately. Runtime DTO/status updates
with `status: exited` also emit `session.exited`, so monitors that only consume
that removal event discard cached rows before the next authoritative snapshot.
Raw `pty_bytes` frames stay
local: only semantic events are persisted, replayed, and forwarded to mobile.
An initial history request (`from=0`) returns the newest bounded semantic window
in chronological order so high-volume sessions still show their current
conversation.
Backward paging uses the optional `before=<unix_ms>` cursor: it returns the
newest `limit` semantic events with `ts < before`, still in chronological order.
`before` composes with `from` as an inclusive lower bound; clients merge pages
by event identity and keep their reading position while older rows prepend.

Workers that declare `peer.link.v1` in their hello can forward opaque
messaging link frames to each other (`peer`, `peer.state`,
`peer.unsupported`). The frames and checks are those of the account relay;
see `account-relay-protocol.md` § Device-to-device peer link.

## Mobile compatibility API

The center intentionally preserves the existing v1 mobile read surface:

- `GET /api/v1/sessions`
- `GET /api/v1/sessions/:id`
- `GET /api/v1/sessions/:id/history?from=&limit=`
- `POST /api/v1/sessions/:id/input`
- `DELETE /api/v1/sessions/:id`
- `GET /ws` with the mobile bearer header; access tokens are never accepted in URLs

Mobile monitor routing adds the optional `X-Kode-Worker-Id` header to every
session, setup-catalogue and mobile WebSocket request. The bearer token remains
bound to the Worker that issued the pairing. A different target is authorized
only when the binding has `workers.monitor`; the header never changes command
execution ownership, which remains the selected Worker. The WebSocket hello
returns both the selected `device_id` and the credential-owning
`bound_device_id`. Omitting the header preserves single-Worker behavior for
older mobile clients.

`POST input` accepts `{ "text": "…" }` plus an optional `"mode": "queue" |
"steer"`, requires `sessions.send`, validates a 64 KiB maximum, and accepts
`Idempotency-Key`. It returns `202` only after the command has been persisted
and dispatched to an online desktop. `mode` is forwarded as a best-effort
delivery hint: DSH applies `steer` only while the addressed Agent is running
and supports mid-turn steering; otherwise it queues. When `mode` is omitted,
DSH follows the desktop `ui-conversation.busyEnter` busy-send setting (queue by
default); older desktops keep queueing. Command state is `dispatched → accepted
→ executed` or `failed/expired`; transitions are also published as
`command.status` events.

`DELETE /api/v1/sessions/:id` uses the same dispatch rules with command kind
`delete`. The desktop stops that session and emits `session.exited`, which
removes it from the mobile list. An offline desktop returns `409` and the
session stays visible.

Delete is idempotent when the cloud row outlived its local Worker mapping. The
Worker acknowledges a missing local session as already exited; after receiving
`command.result(status=executed)` the center marks the cloud DTO exited and
publishes `session.exited`. Other command kinds remain strict and fail when the
local session no longer exists.


## Mobile session creation and desktop catalogues

The paired desktop owns backend discovery, models and filesystem paths. Mobile
uses `GET /api/v1/backends`, `GET /api/v1/backends/:key/models` and
`GET /api/v1/fs/list?path=&show_hidden=` through the center. These reads require
`sessions.content.read`; directory browsing returns directories only, never file
contents. The backend response includes the desktop `home` directory.

`POST /api/v1/sessions` requires `sessions.send` and `Idempotency-Key`. Its
allowlisted body is `{ backend_key, cwd?, model? }`. The desktop verifies the
backend is enabled and executable and the working directory is an existing
absolute directory. Permission defaults and transport selection remain owned by
the bridge (new CodeBuddy sessions use ACP). Mobile cannot inject CLI arguments,
initial prompts, permission bypass flags, or arbitrary bridge endpoints.

The relay uses `setup.request { request_id, kind, payload, expires_at }` and
`setup.result { request_id, boot_id, status, body }` over the existing outbound
WebSocket. Kinds are `backends`, `models`, `directories`, `create_session`.
Requests start only while the desktop is online and expire before execution
after 30 seconds. Desktop setup runs separately from the socket receive loop;
slow model discovery does not block heartbeats or session events. The REST call
waits up to 50 seconds for a response. Older desktop/center installations must
be upgraded together to expose this feature.

`backends` returns one row per canonical CLI backend: keys carry no `dsh:`,
`gui:`, `kode-` or `builtin-` prefix, and display names carry no runtime
suffix (`· dsh` / `· Kode`). The desktop asks each attached frontend for its
own catalogue and folds it into these rows; a runtime host answering `backends`
must never ask the desktop for another catalogue, since the desktop's reply is
the one being waited on. Each row also carries `routes` (runtime plus that
runtime's own key) for the desktop's internal use; the phone ignores it and
never offers a runtime choice.

`models` and `create_session` accept that canonical `backend_key`. The desktop
resolves the route from the GUI `state.json` `session_view` (`view` prefers
`dsh`, otherwise `gui`), falls back to the other attached frontend when only it
advertises the backend, and rewrites the key to the frontend's own profile key
before delegating. Explicit `runtime` values remain an owner-only escape hatch,
and legacy `dsh:` / `gui:` prefixed keys keep working. Cloud creation always
lands in an attached frontend; a standalone headless bridge with no attached
frontend still creates its own local session.

Create receipts are persisted in SQLite by binding and idempotency key before
dispatch; they are never queued or replayed on reconnect. The desktop also
records acceptance before execution. A retry with the same payload/key returns
the saved result, or `202 creation_unconfirmed` while no result is known. Reusing
a key with a changed payload returns `409`. A timeout returns
`504 creation_unconfirmed`; it does not assert that creation failed. Mobile
locks the selections and offers **Check creation result**, retaining the same
key. Leaving that state prompts the user to inspect the session list before
starting another request. Definitive failures permit editing and a fresh retry.

Before returning a successful create response, the center maps the local ID
and boot ID into the canonical cloud session ID and publishes the complete DTO.
The response opens that session in mobile. Create results persist even when the
original HTTP waiter has timed out. Read results are ephemeral, scoped to the
requesting device, and mobile authorization is checked again before returning.

## Phone attachments

Phones attach photos, videos and files by uploading them to the desktop
first and then naming the desktop path in an ordinary `input` message.

`POST /api/v1/attachments` requires `sessions.send` and takes
`{ upload_id, name, size, offset, data }`: `data` is base64 of at most 2 MiB,
chunks are sent in order from `offset = 0`, and `size` is at most 50 MiB
(`kode-relay-protocol::MAX_ATTACHMENT_*`). The center bounds the body and
forwards each chunk as `setup.request` kind `attachment`; it stores nothing.
The desktop (`kode-bridge::attachments`) writes
`<temp>/kode-attachments/<upload_id>/<sanitized name>`, rejects out-of-order
chunks with `409 offset_mismatch`, and answers the chunk that completes the
file with `{ complete: true, path, name, size }`. Upload folders older than
24 hours are deleted when a new upload starts.

The message then carries one line per file, `Attached file: <path>`, after
the typed text. Phones parse those lines back out of the transcript and show
their own preview copies, which they keep for 24 hours.

## Transcript images

Screenshots pasted on the desktop and images returned by tools stay inside
the backend transcript (Claude `image` blocks, Codex `input_image` data URLs,
CodeBuddy `input_image` blob files). Events never carry their bytes. The
semantic tail (`kode-bridge::session_images`) stores each image once in
`<user cache>/kode/session-images/<id>.<ext>`, where `id` is 32 hex chars of a
SHA-256 content id, and adds `images: [{ id, mime, size }]` to the `message`
(or the result `tool_use`) payload. A message may now have empty `text` when
it only holds images. Only PNG, JPEG, GIF and WebP up to 50 MiB are kept;
files older than 7 days are swept hourly when a new image is stored, and a
replayed transcript stores them again.

`GET /api/v1/images/:id?offset=` requires `sessions.content.read` and is
forwarded as `setup.request` kind `image` with `{ id, offset }`; the center
stores nothing. The desktop answers `{ id, mime, size, offset, data,
complete }` with at most 1 MiB of decoded data per reply
(`kode-relay-protocol::IMAGE_CHUNK_BYTES`), or `404 not_found` once the image
is no longer cached. Phones read chunks from `offset = 0` until `complete`,
keep their copy in the app cache for 7 days after the last view, and offer
Save to Photos and Share from the full-screen viewer.

## Deployment

`deploy/docker-compose.sync.yml` runs the Rust service behind Caddy. Caddy owns
public HTTPS/WSS and HSTS; the application port is available only on the
internal Compose network. See `deploy/README-sync.md`.

The desktop app also supports an SSH-managed deployment for hosts that already
have a public HTTPS ingress (including DevCloud/AIO):

1. release packaging embeds `kode-sync-server-linux-musl.tar.gz`;
2. the desktop verifies that the host is x86_64 Linux with the required base
   tools, then uploads it using the system `scp`, reusing `~/.ssh/config`, keys,
   and ssh-agent without collecting SSH secrets;
3. deployment stops only the prior managed binary, installs under
   `~/.local/kode-sync-server`, preserves its SQLite data directory, and starts
   the static service with `nohup`;
4. the desktop verifies the remote loopback `/healthz` and the public HTTPS
   `/api/v1/healthz` before saving the backend or creating a pairing code. The
   namespaced public route avoids platform ingress health-check interception.

DNS, TLS certificates, firewall policy, and the public reverse proxy remain the
host owner's responsibility. The public ingress must forward HTTP and WebSocket
traffic to the chosen service port.

## Multiple deployment backends

### Multiple desktops on one center

Several independent Kode installations can use the same sync server URL. Each
installation registers its own device identity and opens its own outbound agent
WebSocket. Pair each desktop separately: the phone's Devices screen adds QR
bindings without replacing existing ones, and stores credentials by server URL
plus device ID. Tapping a saved desktop probes its API and activates that binding.
The session header names the selected desktop.

Debug builds may isolate multiple local instances with separate
`KODE_CLOUD_SYNC_CONFIG`, `KODE_WORKBENCH_CONNECTION`, `KODE_GUI_STATE_PATH`,
and bridge ports. `KODE_WORKER_NAME` overrides the OS hostname for that process
only, so isolated instances register distinct, readable Worker names.

Changing the selected desktop replaces the phone's API and WebSocket context;
late refresh responses from the previous context must not overwrite the new
session list. Switching does not revoke bindings or stop other desktops from
uploading. The center scopes REST reads, event fanout, and command routing to the
device authorized by each binding. An offline desktop rejects input without
affecting other connected desktops. Each desktop must be paired before uploading;
sharing a server URL alone does not grant access to another device.

### Switching a desktop's deployment backend

`cloud-sync.json` stores a list of sync backends and one active backend. Each
backend owns its URL, optional SSH deployment metadata, device identity/token,
and command receipt ledger. Switching a backend restarts the outbound agent
generation and never copies credentials or uncertain command receipts across
origins. Existing single-backend configs migrate in place without changing the
installation identity or losing credentials.

### Worker directory and read-only inventory

The center exposes a Worker directory over the existing bearer model:

- `GET /api/v1/workers` returns registered Workers with stable Worker id, name,
  online state, last-seen time, Kode version, OS, architecture and inventory
  capability.
- `GET /api/v1/workers/:worker_id/inventory` returns a read-only snapshot of
  system, CPU, memory, disks, configured Agents and attached ADB devices.

Inventory is an allowlisted setup request. An Agent advertises
`capabilities: ["inventory.v1"]` in its hello; older Agents remain usable and
report `inventory_capable: false`. Inventory never accepts caller-supplied
commands or arguments, never returns credentials, and never bypasses Worker
isolation.

Cross-Worker inventory is disabled by default. A controlled single-tenant
deployment can set `KODE_SYNC_ALLOW_SHARED_INVENTORY=1` to allow one registered
Worker to inspect another's read-only inventory. Session data, events and
commands remain scoped to each Worker independently of this flag.

### Offline Worker removal

`DELETE /api/v1/workers/:worker_id` retires a stale registration without
deleting local Kode data. The Worker must be Offline; an active Agent WebSocket
returns `409` so removal cannot terminate running work.

The server soft-revokes the device, its monitor bindings and non-exited session
DTOs in one transaction, then publishes `session.exited`, `binding.revoked` and
`worker.removed`. Revoked rows remain in SQLite for audit, while
`GET /api/v1/workers` omits them. A revoked installation/token cannot silently
register a replacement and must pair again.

Desktop exposes this only as a secondary danger zone in Worker Details for
Offline Workers. A destructive confirmation names the Worker and explains that
monitor access and actionable sessions will be revoked.

For DSH sessions owned by a registered workspace, the cloud DTO `cwd` is the
current workspace's project path, following `session-index.worktreeParents`.
`workspace_id` identifies that project, and `execution_cwd` retains the original
session directory. This keeps existing mobile cwd-based grouping aligned with
the desktop after workspace moves. Execution and history still route through
the session identity and its original runtime directory. Unregistered sessions
and non-DSH sessions retain their original DTO paths.
