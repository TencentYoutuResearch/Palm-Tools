---
schema_version: 1
id: protocol/json-stack
kind: spec
title: kode.json/v1 unified JSON protocol stack
status: active
verifies:
  - rust
  - specops
  - flutter
paths:
  - crates/kode-protocol
  - crates/kode-protocol/schema/released.schema.json
  - crates/kode-bridge/src
  - crates/kode-relay-protocol/src
  - crates/kode-relay/src
  - crates/kode-sync-server/src
  - crates/kode-engine/src/transport/remote.rs
  - crates/kode-engine/src/extensions/ui_feed.rs
  - apps/mobile/lib/src/protocol/protocol.dart
  - integrations/dsh/src/shared-session-api.js
  - packages/extension-sdk/src/index.js
  - CODEBUDDY.md
---

# Kode Unified JSON Protocol Stack (`kode.json/v1`)

> 定位：面向 JSON 的统一四层协议栈，作为 `kode-bridge`、`kode-relay`、`apps/gui`、`apps/mobile`、`dsh` 与后续所有 L3 扩展（`kode.api/v1`、Bot、编排、团队插件）的唯一协议事实来源。
> 唯一源码 crate：`crates/kode-protocol`；已发布 Schema 基线：`crates/kode-protocol/schema/released.schema.json`。

## 1. 设计边界

- **PTY 字节热路径与 JSON 协议栈物理分离**：PTY 字节流（`pty_bytes` / `shell.pty_bytes`）保留在 L0 独立二进制/节流通道，不进入 JSON 协议栈、不消耗语义事件序号。
- **保留强持久化保证**：所有跨节点消息、幂等冲突检测、owner fencing（`owner_token`）、`hop_count`、批原子镜像继续以 SQLite 为权威存储。
- **只增不破（The API only grows）**：协议代际由 `PROTOCOL_GENERATION = 1` 标识。所有 Schema 变更必须通过 `kode_protocol::schema::check_backwards_compatible` 回归测试；只有刻意升级代际才允许破坏性变更。

## 2. 四层架构

```text
L3 · Domain Profiles（按业务域隔离）
     ├─ Messaging Core   (/api/v1/messaging/*, link WS v1/v2)
     ├─ Extension API    (/api/ext/v1/*, @kode/extension-sdk)
     ├─ Relay / Mobile   (kode-relay-protocol, /ws)
     └─ Runtime / Cloud / Workbench / Memory（仅复用下层信封与鉴权）

L2 · Pure State Machines & Three-Cursor Ledger（crates/kode-protocol/src/state.rs）
     ├─ transition_message(current, evidence) -> TransitionOutcome
     ├─ DeliveryPhase (prepared < queued < consumed) / CancellationState
     ├─ SessionLifecycle (starting | idle | busy | awaiting | failed | exited)
     └─ CursorState { node_id, session_id, news, seen, noted, unread, unnoted, retention_floor }
        BotTaskStatus / BotTaskKind / BotWatchRunStatus（Bot 领域共享状态词表，只增不破）

L1 · Envelope, Handshake & Schema Contract（crates/kode-protocol/src/{envelope,schema}.rs）
     ├─ StreamEnvelope<T> { protocol_version, schema_version, seq, ts, type, node_id?, session_id?, upstream_seq?, payload }
     ├─ ProtocolHello { protocol, protocol_generation, protocol_version, features[], capabilities[], event_cursor } + builders / merge_hello_into_value
     ├─ StreamControl: stream.heartbeat { seq, ts } | stream.missed { missed_count, snapshot_seq, reason, ... }
     ├─ FEATURE_SEQ_HISTORY = "stream.seq_history"（after_seq 历史补拉能力位）
     └─ ProtocolCatalog JSON Schema + released.schema.json 破坏性变更守卫

L0 · Transport Bindings（crates/kode-protocol/src/transport.rs）
     ├─ WebSocket（bridge /ws、relay /ws、peer link /api/v1/messaging/link；同一 link 亦可经 agent socket 的 `peer.link.v1` 通道承载）
     ├─ HTTP + SSE（/api/ext/v1/events/stream、/api/v1/messaging/events?after=&wait=）
     └─ stdio NDJSON（encode_ndjson_line / decode_ndjson_line，16 MiB 单行上限）
```

## 3. 核心契约规范

### 3.1 `deny_unknown_fields` 边界策略

| 边界 | 策略 | 原因 |
|---|---|---|
| 入参命令 / 寻址 / 权限声明（如 `Address`、`SendRequest`、`AdvanceCursorRequest`） | 保留 `#[serde(deny_unknown_fields)]` | 防止安全或控制字段拼写错误被静默忽略 |
| 出参事件 / 状态投影 / 握手元数据 / peer link 入站帧（如 `StreamEnvelope`、`ProtocolHello`、`HeartbeatPayload`、`MissedPayload`、`messaging::model::Frame`） | **允许忽略未知字段** | 支持新版服务端/节点向旧版客户端前向兼容新增字段 |

### 3.2 实时流背压与心跳契约（`stream.heartbeat` + `stream.missed`）

所有基于内存广播通道（`tokio::sync::broadcast`）或长连接推送的 JSON 流遵循同一套恢复契约（由 `StreamTracker` 实现）：

1. **单调序号**：服务端为每条非 PTY 业务事件分配严格单调递增的 `seq`（`AtomicU64` 或 SQLite `AUTOINCREMENT`）。
2. **握手通告**：`connection.hello` / `GET /node` / `GET /api/ext/v1/hello` 返回 `protocol_generation`、`event_cursor` / `event_seq` 及能力位（`stream.heartbeat`、`stream.missed`、`protocol_schema`、`cursor_ledger`）。
3. **周期心跳（`stream.heartbeat`）**：每 15 秒下发 `{ "seq": <latest_seq>, "ts": <ms> }`，兼作活性探针与序号水位对账。
4. **落后降级（`stream.missed`）**：当订阅者触发 `RecvError::Lagged(skipped)` 时，**严禁静默 `continue` 丢事件**，必须下发：
   ```json
   {
     "type": "stream.missed",
     "seq": 742,
     "payload": {
       "missed_count": 188,
       "snapshot_seq": 742,
       "reason": "broadcast_lagged",
       "active_sessions": [1, 2],
       "snapshot": { "sessions": [...] }
     }
   }
   ```
   客户端收到后应用快照（或按 REST 重拉），丢弃所有 `seq <= snapshot_seq` 的延迟事件，从 `snapshot_seq` 之后继续消费。
5. **多跳序号透传**：`StreamEnvelope.upstream_seq` / `EventEnvelope.upstream_seq` / `AgentEnvelope.seq` / `CloudEnvelope.upstream_seq` 组成端到端链。桌面 `BridgeBus` 的 `seq` 经 `cloud_sync` 上行、`kode-relay`/`kode-sync-server` 翻译后写入 `CloudEnvelope.upstream_seq`，本地 relay 自己的单调 `seq` 不受影响；PTY 字节帧不参与该链。
6. **序号历史补拉（`FEATURE_SEQ_HISTORY`）**：`GET /api/v1/sessions/:id/history` 接受可选 `after_seq`（与旧 `from` 时间戳游标可组合），响应在 `events` / `next_from` 之外增量返回 `latest_seq` 与 `cursor_seq`；消费端优先用 seq 游标、旧 host 降级到 ts 游标。
7. **留存裁剪降级**：`GET /api/ext/v1/events/stream` 的 `after` / `Last-Event-ID` 低于 `ext_events` 最小留存序号时，先下发 `event: stream.missed`（`MissedPayload`，`reason: "retention_pruned"`），再从仍可重放的边界继续推流。
8. **Peer Link 空闲保活**：v2 握手 `capabilities()` 广播 `stream.heartbeat`；双方都支持时由 `HeartbeatPayload` 驱动的 `Frame::Heartbeat` 保活，`Directory` 只在目录真实变化时发送；对端不支持时自动降级回 `DIRECTORY_KEEPALIVE`。v1 冻结契约继续拒绝 `Heartbeat`，`Ping`/`Pong` 完整保留。
9. **Bot / Ext UI 内部通道**：`ui::Feed` 为每条 `badge`/`notify` 分配单调 `seq` + `ts`，SSE 帧带 `id` / `event`；`RecvError::Lagged` 下发 `stream.missed`（`snapshot.badges` 全量角标快照）、周期 `stream.heartbeat`，GUI `ui_feed` 用 `StreamTracker` 去重并回放快照。Bot 看板 `changed()` 同步向 `BridgeBus` 发出 `bot.board.updated`（`session_id = 0`，`{revision, event_cursor}`）；`workbench/events` 与 `ext/v1/events/publish` 增量返回 `seq` / `ts`，`workbench/watches` 增量返回 `protocol` / `event_cursor`。
10. **无静默 lag**：全仓所有 `broadcast` 订阅点都改为下发 `stream.missed` 或显式重同步信号，不再有 `Lagged(_) => continue` 吞事件。

### 3.3 单一纯函数消息状态机（`transition_message`）

`kode_protocol::transition_message(&Status, TransitionEvidence) -> TransitionOutcome` 是消息状态推进的唯一决策点，覆盖：
- `InboundReceived { expired }`
- `Claimed`（仅 `Received -> Delivering`）
- `UnsupportedFeature { reason }`（能力降级 `-> Rejected`）
- `Settled { status, detail }`（仅 `Delivering -> Accepted | Uncertain | Rejected`）
- `PeerReceipt { status, detail }`（按 `rank` 单调推进；允许 `Uncertain` 被后续权威终态升级解决）
- `RuntimeDeliveryObserved { phase }`（`Queued` / `Consumed` 强制推进为 `Accepted`）
- `OwnerLeaseExpired` / `BridgeRestarted`（仅 `Delivering -> Uncertain`，绝不自动重放）
- `DeadlineElapsed { local_target, local_source }`（接收端 `Received -> Expired`；发送端跨节点 `Queued -> Uncertain`）

### 3.4 `news / seen / noted` 三游标账本与安全压缩

每个 `(node_id, session_id)` 维护三游标（表 `session_cursors`）：
- `news`：涉及该会话的最新 `events.seq`。
- `seen`：人 / UI 已读水位（`MAX(seen_seq, excluded.seen_seq)` 单调更新）。
- `noted`：Agent / 上级编排已消费水位（`MAX(noted_seq, excluded.noted_seq)` 单调更新）。
- 未读/未消费计数严格由减法导出（`unread = news - seen`、`unnoted = news - noted`）。
- 安全清理水位 `retention_floor = min(seen, noted)`；全局压缩边界 `retention_cutoff = min_all(retention_floor)`。`POST /api/v1/messaging/protocol/compact` 只清理 `seq <= retention_floor` 且消息已达终态的事件行，**未读或未消费事件永不被删**。

### 3.5 HTTP 发现与管理端点

| 端点 | 鉴权 | 用途 |
|---|---|---|
| `GET /api/v1/messaging/protocol/schema` | Admin / Session | 返回 `ProtocolCatalog` 完整 JSON Schema |
| `GET /api/ext/v1/schema` | Scoped Extension Token | 扩展侧运行时发现 JSON Schema |
| `GET /api/v1/messaging/sessions/:id/cursor` | Admin / Session Owner | 查询 `(node_id, session_id)` 三游标状态 |
| `POST /api/v1/messaging/sessions/:id/cursor` | Admin / Session Owner | 单调推进 `seen` / `noted` |
| `GET /api/v1/messaging/protocol/retention` | Admin | 查看 `latest_seq` 与 `retention_floor` |
| `POST /api/v1/messaging/protocol/compact` | Admin | 按 `retention_floor` 安全压缩终态历史事件 |
| `GET /api/v1/sessions/:id/history?after_seq=` | Admin / Session | 语义序号增量补拉（可组合旧 `from` 时间戳游标），返回 `latest_seq` / `cursor_seq` |

## 4. 端到端 Wire 落地矩阵

所有握手端点都由 `kode_protocol::ProtocolHello` 的 builder 生成规范字段（`protocol: "kode.json/v1"`、`protocol_generation`、`protocol_version: 1`、`server_kind`、`server_version`、`node_id`、`features`、`capabilities`、`event_cursor`），再通过 `into_value_with` / `merge_hello_into_value` 合并业务/旧别名字段；规范字段优先，旧字段一个不删。

| 链路 | 生产端 | 统一 wire 要点 | 消费端 |
|---|---|---|---|
| Bridge WS | `kode-bridge/src/lib.rs::ws_session` | `connection.hello`（保留 `protocol_features` / `event_seq` / `active_sessions`）、`stream.heartbeat`、`stream.missed`（真实 `snapshot.sessions`）、`StreamTracker` | Mobile `WSClient`、GUI `RemoteTransport`、DSH |
| Bridge 历史 | `BridgeBus::history_for` / `GET /api/v1/sessions/:id/history` | `after_seq` + `from`，`latest_seq` / `cursor_seq` | Mobile `getHistory(afterSeq:)`、GUI `fetch_history_since`、DSH `shared-session-api` |
| Messaging / Extension | `GET /api/v1/messaging/node`、`GET /api/ext/v1/hello`、Ext SSE | `ProtocolHello` 握手；SSE pruned floor `stream.missed`、15s `stream.heartbeat` | `@kode/extension-sdk` `hello()` / `schema()` / `events()`、DSH |
| Bot / Ext UI | `ext/ui.rs`、`ext/tasks.rs`、`ext/watches.rs`、`Gateway::append` | `Feed` 单调 seq + SSE `id`/`event`、`stream.missed`（badges 快照）/ `stream.heartbeat`、`bot.board.updated` 语义事件、入站 `seq`/`ts`、看板 `protocol`/`event_cursor`、共享 Bot 状态枚举 | GUI `extensions/ui_feed.rs`、统一 WS 消费端 |
| Peer Link v2 | `messaging/link.rs` | `capabilities()` 含 `stream.heartbeat`，`Frame::Heartbeat`，`Directory` 仅真实变化；`Frame` 不再 `deny_unknown_fields` | 旧 v1/v2 节点自动降级到 `DIRECTORY_KEEPALIVE` |
| Peer Link over relay | `messaging/relay_link.rs`、`kode-relay/src/peer.rs` | `peer.link.v1`：`LinkIo` 复用 v2 握手/能力/消息/回执；中心只转发不透明 `data`；hello `node_id` 必须等于中心公布的 `messaging_node_id` | 未声明的设备不出现在路由中，DSH 派发降级为 session input |
| 桌面 → 中心 | `kode-bridge/src/cloud_sync.rs::send_event`、`kode-relay-protocol::AgentEnvelope.seq` | `EventEnvelope.seq` 不再被反序列化丢弃；`StreamTracker` 在 bus lag 时抬高 `snapshot_floor` | `kode-relay`、`kode-sync-server` |
| Relay → 手机 | `kode-relay/src/{tenant,mobile}.rs` | `translate` / `translate_history` 把桌面 seq 写入 `CloudEnvelope.upstream_seq`；`connection.hello` 规范握手 + `seq = Some(initial_seq)` | Mobile |
| Sync-server → 手机 | `kode-sync-server::mobile_socket` | 每 worker 单调 `AtomicU64` seq、统一握手、`StreamTracker`、`stream.missed`（替代 `Lagged => continue`）、周期 `stream.heartbeat`；复用 `kode_relay_protocol::CloudEnvelope` | Mobile |
| Mobile | `protocol.dart` / `api_client.dart` / `providers.dart` / `session_detail_screen.dart` | `Envelope.seq/upstreamSeq/nodeId`、`MissedPayload`、`HeartbeatPayload`、`StreamTracker`、`shouldDeliver` 去重、快照应用、详情页 `stream.missed` 自动补拉 | — |
| GUI 远端 | `crates/kode-engine/src/transport/remote.rs` | 改用 `kode_bridge::EventEnvelope`，`StreamTracker` 控制帧处理 / 过期帧过滤 / `fetch_history_since` 实装 | GUI |
| DSH | `shared-session-api.js`、`agent-client/shared-conversation.js` | `after_seq` 转发、seq 游标优先、旧 host `ts` 游标完全兼容 | Shared conversation UI |

`SessionLifecycle::normalize` 已在 `kode-bridge::hosted_sessions::runtime_snap_is_live` 的生产路径使用（把 `closed` / `stopped` / `archived` 等别名归一为 `Exited`），并有回归单测。

## 5. 后续扩展接入规范

1. **新增协议类型 / 字段**：在 `crates/kode-protocol` 中定义并实现 `JsonSchema`，加入 `ProtocolCatalog`；新增字段必须为可选或带 `#[serde(default)]`。
2. **验证兼容性**：运行 `cargo test -p kode-protocol`，确认 `current_schema_is_backwards_compatible_with_released_baseline` 通过。
3. **发版更新基线**：仅在版本发布时执行：
   ```sh
   cargo run -p kode-protocol --example dump_schema > crates/kode-protocol/schema/released.schema.json
   ```
4. **TypeScript / 外部扩展消费**：通过 `@kode/extension-sdk` 的 `hello()` 检查 `features`，`schema()` 获取运行时契约，`events({ onHeartbeat, onMissed })` 接入统一流控。


## 6. 旧兼容路径观测、退役条件与存量数据

### 6.1 观测标记

所有为旧版节点/host 保留的降级分支都带统一结构化字段 `legacy_fallback = "<路径标识>"`，便于统计某条兼容分支是否仍被真实流量触发：连接级用 `tracing::info!` / `warn!`，单事件/单请求级用 `debug!` 避免刷屏。当前观测点：

| 分支 | `legacy_fallback` | 级别 |
|---|---|---|
| bridge `GET /history` 未传 `after_seq` | `history.timestamp_cursor` | debug |
| Peer Link 对端不支持 `stream.heartbeat` → `DIRECTORY_KEEPALIVE` | `peer_link.directory_keepalive` | info |
| relay / sync-server 收到无 `seq` 的旧 `AgentEnvelope` | `agent_envelope.without_seq` | debug |
| GUI `RemoteTransport` 旧 host `from`-only 补拉 | `remote_history.from_only` | debug |
| GUI `RemoteTransport` 收到无 `seq` 帧 | `remote_stream.without_seq` | debug |

Mobile / DSH / Extension 侧的等价降级（旧 `event_seq`、`from` 毫秒游标、无 `seq` 的 ts 游标）也按同一口径命名，供日志聚合与 `ProtocolCatalog` 能力位对账。

### 6.2 退役条件

一条兼容分支只有在**同时**满足以下条件时才允许退役：
1. 至少一个正式发版周期内，生产/回归日志里该 `legacy_fallback` 观测为零；
2. 能力协商证据表明在线对端均宣告 `stream.heartbeat` / `stream.missed` / `stream.seq_history`（`ProtocolHello.features`）；
3. `cargo test -p kode-protocol` 的 `current_schema_is_backwards_compatible_with_released_baseline` 仍通过（退役分支只允许发生在 L3 业务代码，不得删除 `ProtocolCatalog` 中已发布的类型/字段/枚举变体）。

退役按分支逐步进行：先删降级代码与观测日志，再在下一个协议代际（`PROTOCOL_GENERATION` 升级）才考虑收紧已发布字段；`CODEBUDDY.md` 的规则与 `crates/kode-protocol/tests/protocol_guardrails.rs` 守卫必须始终保留。

### 6.3 存量数据

统一协议是**只增不破**的增量演进，不需要数据迁移：
- SQLite 里的存量 `events` / `ext_events` / `session_cursors` / `envelope_json` 行照旧可读；新字段都是可选或带 `#[serde(default)]`，旧行缺字段时按默认值解析。
- 旧 `envelope_json` 无 `seq` / `upstream_seq` 时，`CloudEnvelope`/`AgentEnvelope` 反序列化为 `None`，服务端用自己的单调序号继续发布，并打 `agent_envelope.without_seq` 观测；不会影响 `after_seq` 增量补拉的正确性（新行才有语义 seq）。
- `schema/released.schema.json` 是已发布基线，仅在版本发布时按 §5.3 更新；兼容分支退役不触发基线重写。
- 三游标（`news` / `seen` / `noted`）与 `retention_floor` 的既有行按原算术继续工作，压缩逻辑只清理 `seq <= retention_floor` 且已达终态的新格式事件行。
