---
schema_version: 2
id: mobile/steer-delivery
kind: spec
document_class: normative
spec_type: capability
title: Mobile Kode 中途纠偏（Steer）投递
status: draft
verifies:
  - rust
paths:
  - apps/mobile/lib/src
  - crates/kode-relay-protocol/src
  - crates/kode-relay/src
  - crates/kode-sync-server/src
  - crates/kode-bridge/src
  - integrations/dsh/src
---

# Mobile Kode 中途纠偏（Steer）投递

## Requirements

- Mobile input SHALL accept an optional delivery mode with exactly two values:
  `queue` and `steer`. Omitting it SHALL preserve backward compatibility and
  leave the default decision to the desktop.
- Invalid mode values SHALL be rejected as a bad request before command
  dispatch.
- The desktop SHALL apply `steer` only when the addressed session is running
  and the active Agent supports mid-turn steering. Otherwise it SHALL preserve
  the message by queueing it for the next turn.
- When no explicit mode is supplied, DSH SHALL use the existing
  `ui-conversation.busyEnter` setting as the default. When that setting or its
  service is unavailable, SHALL default to `queue`.
- An explicit `steer` SHALL override a `queue` default, and an explicit `queue`
  SHALL override a `steer` default.
- Kode-originated notices and reports (`watch` / `subtask` / `system` /
  `bot_report`) SHALL remain queued and SHALL NOT steer.
- DSH session snapshots SHALL expose additive `steering_available` and
  `busy_send_mode` fields; clients SHALL tolerate their absence.
- Mobile Kode SHALL expose a Queue/Steer override only while the session is
  busy and steering is advertised. The default SHALL follow `busy_send_mode`;
  a user override SHALL apply to messages sent from that screen.
- An outbound mobile message SHALL retain its captured mode across retries and
  idempotent redelivery.
- The change SHALL NOT add a new route, command kind, WebSocket frame or global
  settings entry.

## Invariants

- A message SHALL NOT be lost or failed solely because steering is unavailable;
  the fallback is queue.
- Queue remains the default outside a running, steering-capable state.
- Existing desktop `busyEnter` / Cmd+Enter behavior, peer messaging interrupt
  defaults, and PTY/local input behavior remain unchanged.
- No L1/L2 stream envelope or schema field is added.

## Scenarios

### Scenario: Mobile steers a running capable Agent

- **GIVEN** a DSH session is running and its Agent supports mid-turn steering
- **WHEN** Mobile sends an input with `mode: "steer"` or selects Steer in the composer
- **THEN** the desktop submits the input through `controller.prompt(mode: "steer")`
- **AND** the input reaches the active turn's steering path

### Scenario: Mobile follows the existing desktop setting

- **GIVEN** `ui-conversation.busyEnter` is `steer`
- **WHEN** Mobile sends an input without an explicit mode
- **THEN** the desktop uses `steer` if the Agent is running and capable
- **AND** uses `queue` otherwise

### Scenario: Steer is unavailable or unsafe

- **GIVEN** the session is idle, uses a PTY/local runtime, or the Agent does not
  support steering
- **WHEN** a client requests `mode: "steer"`
- **THEN** the desktop accepts the text as a queued message
- **AND** the request does not fail the user's message delivery

### Scenario: Kode notices and bot reports stay queued

- **GIVEN** a Kode watch, subtask, system notice or bot report is submitted
  while the Agent is busy
- **WHEN** the runtime handles the input
- **THEN** it is queued without steering the active turn

### Scenario: Retry preserves delivery intent

- **GIVEN** Mobile enqueued a message with an explicit Steer or Queue selection
- **WHEN** the command fails and is retried after migration or transport conflict
- **THEN** the retry uses the same mode and does not silently change to the other mode

### Scenario: Older clients and desktops remain compatible

- **GIVEN** an older mobile client omits `mode`, or an older desktop does not
  understand the optional field
- **WHEN** an input is sent
- **THEN** the endpoint remains compatible without new frames or command kinds
- **AND** a desktop without steering support queues the message; DSH uses its
  existing `busyEnter` default when `mode` is omitted
