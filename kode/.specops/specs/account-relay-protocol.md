---
schema_version: 1
id: remote/account-relay-protocol
kind: spec
title: kode multi-account relay v1
status: active
verifies:
  - rust
  - flutter
paths:
  - crates/kode-relay
  - crates/kode-relay/src/palmx.rs
  - crates/kode-relay/src/palm.rs
  - crates/kode-relay/src/session.rs
  - crates/kode-relay/src/palm_capture.html
  - apps/mobile/lib/src/ui/palm/palm_capture_screen.dart
  - crates/kode-relay-protocol
  - crates/kode-bridge/src/account.rs
  - crates/kode-bridge/src/cloud_sync.rs
  - crates/kode-bridge/src/mobile_setup.rs
  - apps/gui/src/lib/PairingDialog.svelte
  - apps/gui/src/lib/AccountPane.svelte
  - apps/gui/src/lib/AccountMenu.svelte
  - apps/gui/src/lib/DevicesSection.svelte
  - apps/gui/src/lib/DeviceSession.svelte
  - crates/kode-bridge/src/remote_devices.rs
  - crates/kode-relay/src/peer.rs
  - crates/kode-bridge/src/messaging/relay_link.rs
  - apps/mobile/lib/src/api/account_client.dart
  - apps/mobile/lib/src/state/providers.dart
  - deploy/Dockerfile.relay
---

# Kode multi-account relay v1

> **L1/L2 权威声明**：本文只规范各自 L3 业务端点与鉴权模型；所有 L1/L2 公共信封（`StreamEnvelope`/`upstream_seq`）、握手（`ProtocolHello`）、流控（`stream.heartbeat` / `stream.missed` / `StreamTracker`）与 `after_seq` 历史补拉，一律以 [`.specops/specs/json-protocol-stack.md`](./json-protocol-stack.md) 与 `crates/kode-protocol` 为唯一权威。本文不重复、不覆盖这些公共契约，也不删改原有业务细节。

`kode-relay` serves many accounts from one deployment. It complements the
single-user [cloud sync server](./cloud-sync-protocol.md), which is unchanged:
self-hosted servers keep QR pairing, SQLite mirrors and their own frames.

## Trust model

- Identity comes from an external OIDC provider (CloudBase Auth). The relay
  verifies RS256 access tokens locally against `<issuer>/auth/v1/certs`,
  requiring `iss`, `exp`, `sub` and `role: authenticated`, and rejecting
  `user_type: anonymous`. The provider's keys may also sign API and
  publishable keys, which must never own a tenant. CloudBase sets `aud` to the
  environment id; pin it with `KODE_RELAY_AUDIENCE`.
- **The tenant is the token's `sub`. Nothing else selects a tenant.** Paths,
  bodies, headers and query strings only name things inside that tenant.
- Unknown and foreign devices or sessions are the same `404`. Invalid tokens
  are `401`; an unreachable JWKS is `503`.
- Open agent and phone sockets re-verify their token every 5 minutes and close
  once it expires; clients reconnect with a refreshed token.
- Verification is local, so provider-side revocation is not seen: a deleted
  user's access token keeps working until `exp` (at most 2 hours on CloudBase;
  measured against a live environment).
- Nothing is persisted. Session lists are the last desktop snapshot, history
  is read from the desktop per request, and the process holds no content
  once a desktop stops streaming.

## Tenant isolation invariants

1. State lives in `Tenant` objects keyed by `sub`; there is no cross-tenant
   index. Device ids are scoped per tenant, so two accounts may use the same
   id without conflict.
2. Command receipts and setup replies are looked up inside the replying
   device only; an agent cannot settle another desktop's request.
3. Every device route is covered by the cross-tenant test
   `every_device_route_hides_foreign_devices`; a new route must join it.
4. `peer.link.v1` forwarding runs inside one `Tenant`: a device can only name
   devices of its own account. Covered by `peer::tests` and the bridge test
   `cloud_peers_exchange_requests_and_replies_across_a_relay_drop`.

## Desktop agent

`GET /api/v1/agent/ws?device_id=<installation id>&name=<host name>` with
`Authorization: Bearer <account access token>`. One socket per
`(tenant, device_id)`; a second is `409`.

Frames are `kode-relay-protocol::{AgentFrame, ServerFrame}`, identical to the
sync server's wire format. For the relay:

- `server.hello` / `binding.changed` carry `sync_enabled` = "a phone is
  viewing" and `binding_count` = open phone sockets.
- The agent uploads hello snapshots and events only while `sync_enabled`.
  The relay ignores uploads that arrive while disabled.
- `setup.request` kind `history` with `{local_session_id, from, limit}`
  returns `{events}`: the desktop's semantic timeline without `pty_bytes`,
  `shell.pty_bytes` or `session.status`; `from = 0` is the newest window.
- Dispatched commands that are still live are re-sent when an agent
  reconnects; the agent's receipt ledger prevents double execution.

The desktop stores the account session in `cloud-sync.json` (mode `0600`) on
a backend with `kind: account_relay`, refreshes the access token five minutes
before expiry, and shows `standby` while connected but not uploading.

## Device-to-device peer link (`peer.link.v1`)

Devices of one account that have no direct URL or SSH route exchange Kode
session messages over their existing agent sockets. The relay is an opaque
pipe; it never parses, logs or stores the payload.

- **Declare.** The agent hello lists `peer.link.v1` in `capabilities` and its
  messaging hub node id in `messaging_node_id` (both optional; older agents
  omit them). A desktop declares the capability only while a messaging hub
  has cloud peers enabled (`cloud_peers_enabled` integration setting, on by
  default). The capability is per connection and is cleared on disconnect.
- **Presence.** When a device declares, the relay sends it one
  `peer.state{device, online:true, messaging_node_id}` per other online
  capable device, and announces it to them. A disconnect or a hello that
  withdraws the capability sends `peer.state{online:false}`.
- **Forward.** `peer{to_device, channel, seq, data}` from the agent becomes
  `peer{from_device, channel, seq, data}` at the target. The relay checks the
  sender and target declared `peer.link.v1`, the target is online, `channel`
  is a short `[A-Za-z0-9._:-]` token, serialized `data` ≤ 256 KiB, and the
  sender stays within 120 frames / 4 MiB per second. An undeclared or offline
  target answers the sender with `peer.unsupported{to_device, channel, seq}`;
  other rejections are dropped.
- **Links on top.** `data` carries one messaging link text frame
  (`messaging::model::Frame`). The device with the smaller device id dials: it
  opens a fresh channel and sends the accepting hello first; the other side
  answers, and a new channel from the same device replaces the old one. The
  hello's `node_id` must equal the `messaging_node_id` the relay announced for
  that device, otherwise the channel is dropped unanswered. Capabilities,
  directory, messages, receipts and idempotent replay are the ordinary
  messaging link v2.
- **Routing.** Cloud peers are derived in memory from presence and never
  written to `managed-peers`. A node id owned by a direct or SSH peer is never
  routed over the cloud (direct > SSH > cloud). A node id claimed by more than
  one device is refused. While either socket is down the route stays known
  but offline: messages queue and are replayed on reconnect; duplicates are
  absorbed by message id.
- **Addressing.** `GET /api/v1/account/devices` rows add `messaging_node_id`
  and `peer_link` when known, and session snapshot DTOs add
  `messaging_session_id` (the hub's own address for that row) so a peer can
  target a session it only knows by its cloud row.

The self-hosted sync server implements the same frames and checks between the
workers of one server.

## Viewer gate

Streaming is on while a phone socket is open or a viewing lease is live.
Every phone REST call and every closed phone socket extends the lease to now
+ 60 s. When streaming turns on, list/get requests wait up to 5 s for the
desktop's snapshot. When the lease lapses with no socket open, the relay
sends `binding.changed{sync_enabled:false}` and marks its snapshot stale.

## Phone API

Same paths and bodies as the sync server; the desktop is named by the
`X-Kode-Device` header, or `?device_id=` on `/ws`.

- `GET /api/v1/account/devices` → `{devices:[{device_id,name,online,last_seen_at}]}`
- `GET|POST /api/v1/sessions`, `GET|DELETE /api/v1/sessions/:id`,
  `GET /sessions/:id/history`, `POST /sessions/:id/{input,interrupt,answer,plan_response,mode,model}`
- `GET /api/v1/backends`, `/api/v1/backends/:key/models`, `/api/v1/fs/list`
- `POST /api/v1/attachments` uploads one file chunk, see
  [cloud sync](./cloud-sync-protocol.md#phone-attachments). The relay keeps
  no copy; each chunk is a `setup.request` of kind `attachment`.
- `GET /api/v1/images/:id?offset=` reads one chunk of a transcript image,
  see [cloud sync](./cloud-sync-protocol.md#transcript-images); forwarded as a
  `setup.request` of kind `image`.
- `GET /ws?device_id=` sends `connection.hello{server_kind:"kode-relay",...}`
- `DELETE /api/v1/bindings/current` is accepted as a no-op.

Phone session ids are relay-assigned and reset when the relay restarts;
phones refresh on `connection.hello`. Ordinary local ids are scoped by
`boot_id`; shared-runtime ids (`>= 2^40`) are stable across boots.

`/history` merges the desktop page with command receipts kept for 5 minutes,
so phones waiting on `command.status` through history keep working.

Phones close relay sockets when the app leaves the foreground, which lets
the lease lapse and the desktop stop uploading.

## Desktop viewer

A signed-in desktop can view and converse with the account's other desktops
through the same phone API, using its own account token (the relay does not
distinguish viewers). The workbench service exposes only
`POST /api/v1/messaging/cloud/account/devices` with a typed request
(`kode-bridge::remote_devices::Request`): `devices`, `sessions`, `history`
and `command` with `op` in `input | interrupt | answer | plan_response`.
Session creation, deletion, mode and model changes stay phone/owner-only.

- `devices` adds `self_device_id` (this installation) so the GUI hides itself.
- The device list does not extend a viewing lease. Session lists load only
  for devices the user expands, and the open conversation polls `/history`
  every 2 s while the window is visible, so a remote desktop streams only
  while someone is looking at it.
- Grouped AskUserQuestion answers are sent in order, each waiting for its
  `command.status` receipt, with `submit` on the last one (same as mobile).

## Client configuration

Clients ship without a relay, so source builds never point users at someone
else's service. The desktop reads its default at runtime: `KODE_RELAY_URL`,
else `[account] relay_url` in its `config.toml`. Mobile builds take
`--dart-define-from-file=relay.env` (see `apps/mobile/relay.env.example`).
Otherwise users enter the relay URL; the last one used is remembered.

## Sign-in (CloudBase HTTP API)

Clients read the issuer from the relay's `/api/v1/healthz` and require it to
be HTTPS (plain HTTP only on loopback).

1. `POST /auth/v1/verification {email, target:"ANY"}` → `{verification_id, expires_in, is_user}`
2. `POST /auth/v1/verification/verify {verification_id, verification_code}` → `{verification_token}`
3. `POST /auth/v1/signin` (or `/signup` when `is_user` is false)
   `{email, verification_token}` → `{access_token, refresh_token, expires_in, sub}`
4. Refresh: `POST /auth/v1/token {grant_type:"refresh_token", refresh_token}`.
   The documented `/auth/v1/token/refresh` path does not exist. CloudBase
   rotates the refresh token on use, so clients must save the new one.

### Device ids

Every client keeps one `x-device-id` per install and sends it on all
sign-in calls, to CloudBase and to the relay. Desktops use their
`installation_id`; phones store a v4 UUID in app-private storage (not the
Keychain, so a reinstall is a new device). Ids must be 8–64 characters of
`[A-Za-z0-9_-]`; missing or malformed ids get a fresh random id per sign-in.
Clients also send `x-kode-device-name` (percent-encoded UTF-8) for the
signed-in device list.

## Relay sessions

CloudBase keeps **one session per custom-login user**, whatever the device
id or the client's `MaxDevice` (which applies to OAuth logins only): each
`/auth/v1/signin/custom` revokes the previous refresh token with
`invalid refresh token … refreshed by other process`. A phone sign-in
therefore logged the desktop out once its access token expired. So the
provider only proves who signed in, and the relay issues each device its
own session (`crates/kode-relay/src/session.rs`). Relays advertise this
with `sessions: true` in `/api/v1/healthz`; it needs
`KODE_RELAY_SESSION_SECRET`.

- **Opt-in.** Sign-ins (`/api/v1/auth/palm`, `…/palm/register/finish`,
  `…/palm/handoff`, `/api/v1/auth/palmx`) return a relay session only when
  the request carries `x-kode-session: relay`; older clients keep getting
  CloudBase tokens, which the relay still accepts. A handoff session is the
  waiting desktop's: its device, name and opt-in come from `…/handoff`.
- **Response.** `{token_issuer:"relay", access_token, refresh_token,
  expires_in, sub, session_id, provider, profile:{name, picture, email}}`.
- **Access tokens** are HS256 JWTs (`iss:"kode-relay"`, `sub`, `sid`), one
  hour. They verify locally; session state is re-read at most every 60 s, so
  a revoked session stops within a minute (at once on the same instance).
  Open sockets re-verify every 5 minutes and close when revoked.
- **Refresh tokens** are `kr1.<sid>.<mac>`, `mac = HMAC-SHA256(secret,
  sid.salt.generation)`, 30 days sliding. The database stores no token,
  only the generation. `POST /api/v1/auth/token {refresh_token}` bumps the
  generation (compare-and-set) and returns a new pair plus the profile. The
  previous generation returns the current pair again for five minutes, so
  two processes refreshing together both succeed and a client whose
  rotation response was lost catches up on a later attempt. After that, as
  for any older generation, the token is a replay: the relay logs the
  device name, revokes the session and answers `401 refresh_replayed`.
- **Exchange.** `POST /api/v1/auth/session {provider_token, method?,
  email?}` turns a valid CloudBase access token into a relay session for the
  calling device: email sign-in uses it right after CloudBase sign-in, and
  clients migrate a saved CloudBase session on its next use. Relay tokens
  are not accepted as `provider_token`.
- **Profile.** Name, avatar and address live at the relay
  (`GET/PATCH /api/v1/account/profile {name}`), seeded on first sign-in from
  the name CloudBase puts in its token, or the email.
- **Devices.** `GET /api/v1/account/sessions` lists the account's signed-in
  devices (`device_name`, `method`, `last_used_at`, `current`);
  `DELETE /api/v1/account/sessions/:id` signs one out; `POST
  /api/v1/auth/signout` ends the caller's own session. All are tenant
  scoped like every other route.
- **Storage.** CloudBase PostgreSQL tables `kode_relay_sessions` and
  `kode_relay_profiles` through the REST API with the service key (RLS on,
  no policies). Without `KODE_RELAY_SERVICE_KEY` sessions are in memory and
  end with the process (local runs only).

Clients serialize refreshes (desktop: in-process and file locks across the
GUI and its workbench service; phone: one in-flight refresh) and use a new
pair before storing it. A failed exchange never fails a sign-in; it is
retried after five minutes. Only a refresh answered with 401 ends a
client's session (for the provider's own tokens, `invalid_grant` as well).
Any other answer or a lost response keeps it and is retried with a growing
delay, 30 s doubling to 15 minutes on the phone. The phone records each
sign-out with its time, status and error code, and shows the reason for one
nobody asked for on the pairing screen.

## Sign-in methods

`/api/v1/healthz` lists `login_methods` in the relay's preferred order, e.g.
`[{id:"palm", app_id, sdk_url}, {id:"palmx", app_id, base_url}, {id:"email"}]`. Clients show only methods
listed there and ignore ids they don't know, so enabling a method (WeChat,
Google later) is relay configuration, not a client release. Relays without
the list offer email only.

## PalmX palm-scan sign-in (disabled)

Not offered: PalmX identities live in the platform-wide palm pool, while
Kode accounts live in Kode's own palm library (see Palm 1:N below). The
relay keeps the code for a later "link PalmX" option but never enables it.

PalmX is not an OIDC provider; the relay bridges it into CloudBase.

1. The client calls PalmX directly (no secret):
   `POST {base_url}/palm/openai/x/oauth/qr/authorize {AppId, CodeChallenge, CodeChallengeMethod:"S256", State}`
   → `data{SessionId, QrcodePayload, ExpiresAt}`. `QrcodePayload` is a
   `palmauth://scan?…` link: phones open it to launch PalmxApp, desktops
   render it as a QR. Poll `…/qr/poll {SessionId}` every 2 s until
   `Status` is `confirmed` (with `Code`), `denied` or `expired`. PalmX
   errors are HTTP 200 with a non-zero `code`.
2. `POST /api/v1/auth/palmx {code, code_verifier}` (no auth). The relay
   redeems the code with its PalmX API key for the user's `OpenId`, picks
   the CloudBase user — the account the OpenId is bound to, else the
   deterministic `px_<sha256(palmx:OpenId)[..28]>` — and signs a CloudBase
   custom-login ticket for it (`<key id>/@@/<RS256 JWT>`, 1024-bit key
   signed with the `rsa` crate; ring rejects keys that small). It returns
   CloudBase `{access_token, refresh_token, expires_in, sub, provider}`.
   Custom-login tokens carry `sub` = the ticket uid and `role:
   authenticated`, so tenant isolation is unchanged.
3. Linking: `POST /api/v1/auth/palmx/bind {code, code_verifier}` with the
   account's Bearer token stores `OpenId → sub`; `DELETE` unlinks;
   `GET /api/v1/account/logins` → `{linked:["palmx"]}`. A palm can be
   linked to one account (409 otherwise) and `px_` accounts can't link.
   Bindings live in `public.kode_palmx_bindings` with RLS on and no
   policies: only the relay's `service_role` API key reaches it; end-user
   tokens get 403 (verified live).

Secrets live only in the relay's environment: `KODE_RELAY_PALMX_API_KEY`,
`KODE_RELAY_CUSTOM_LOGIN_KEY` (the CloudBase key JSON from
`CreateCustomLoginKey`; the plural `CreateCustomLoginKeys` makes v1 keys
that v2 auth rejects) and `KODE_RELAY_SERVICE_KEY`. Regenerating the custom
key expires the previous one after two hours. Exchanges are capped at 60
per minute; PalmX codes are single-use; only business code 2090007 is
reported to users as "scan again".

## Palm 1:N sign-in (Palm H5 SDK)

Kode's own palm sign-in. Enrolment registers the palm under the Kode
account id itself (CloudBase `sub`, which fits Palm's `[A-Za-z0-9_-]{1,64}`),
so a 1:N match *is* the account and no mapping table exists.

- `GET /palm/capture?mode=recognition|registration&app_id&token&user_id`
  serves a static page that loads the SDK loader (`sdk_url`) and returns
  `{code, message, data:{sessionId,…}}` through the `KodePalm` JS channel or
  a `kodepalm://result#<json>` navigation that hosts intercept. CSP allows
  only the SDK origin; `referrer` is `no-referrer` because the SDK answers
  `document.referrer`'s origin. Needs iOS 16.4+ (SIMD wasm, MediaRecorder);
  WKWebView must add `Safari` to its UA or the SDK picks the wrong format.
- `POST /api/v1/auth/palm {session_id}` (no auth). The relay reads the
  session with its API key (`get_session_result`) and accepts it only if it
  is a search with `IsMatch: true`, not a registration, with a valid
  `UserId`. Sessions stay readable for two hours, so each is claimed once in
  `public.kode_palm_sessions` (RLS on, no policies); a reused one is `409`.
  It then signs the custom-login ticket for `uid = UserId`. Rejections are
  `401 sign_in_rejected`.
- `POST /api/v1/palm/enroll_token` (Bearer) → `{token, user_id, app_id}`: an
  SDK user token (TTL 600 s) that can only enrol the caller's own `sub`.
  `GET /api/v1/palm` → `{enrolled, sides}`; `DELETE /api/v1/palm` deletes
  both sides. The client-reported user id is never trusted.
- Sign-up: `POST /api/v1/auth/palm/register` → `{registration_id, secret,
  user_id, token, app_id, expires_in:600}`; the relay mints `user_id`
  (`pl_…`) and the SDK token can enrol only that id. After a registration
  capture, `POST …/register/finish {registration_id, secret, session_id}`
  requires a registration session for exactly that id, claims it, and
  signs the new account in. Sign-ups are capped at 10 per minute; the SDK
  rejects palms already in the library (10103/10104).
- CloudBase test domains (`*.tcloudbase.com`) show a notice page on browser
  navigations, so clients fetch `/palm/capture` over HTTP and load it
  locally (mobile: HTML with the relay as base URL; desktop: a one-shot
  `127.0.0.1` server). The CSP is also in a `<meta>` tag for that reason.
- Desktop handoff: `POST /api/v1/auth/palm/handoff` → `{handoff_id, secret,
  expires_in:120}`; the desktop shows `kode://palm-login?relay=<url>&id=<id>`
  and polls `GET …/handoff/:id?secret=` (tokens are released once). The
  phone scans the QR, runs a recognition capture, and posts
  `POST …/handoff/:id/approve {session_id}`, verified like sign-in. Handoffs
  live in memory and vanish on restart.
- Phones offer palm first when the relay lists it and the device can run
  the SDK; they ask for consent before every capture and enrol/delete from
  the account menu. Desktops show the handoff QR; local-camera capture on
  the Mac waits on recognition-quality tests.

## Deployment

One container instance (see `deploy/README-relay.md`). Desktops keep agent
sockets open, so the instance stays resident; costs scale with uptime, not
content. A later phase replaces the resident socket with an on-demand wake
signal so the relay can scale to zero.

## Open verification items

- Palm capture on real devices (iPhone Safari/WKWebView, Android WebView,
  Mac camera) and whether anonymous 1:N calls share one rate bucket.
- 云托管 WebSocket idle timeout and HTTP access routing for upgrades.
- Email delivery and the signin/signup calls with a real emailed code. Token
  verification, refresh and tenant isolation were verified against the live
  provider using username sign-in.
- Claims of a real publishable or API key, to confirm the `role` check rejects
  them; only constructed tokens have been tested.
- A low-cost wake channel (CloudBase Realtime broadcast/presence) for the
  scale-to-zero phase.
