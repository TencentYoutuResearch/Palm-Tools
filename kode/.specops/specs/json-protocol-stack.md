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

L1 · Envelope, Handshake & Schema Contract（crates/kode-protocol/src/{envelope,schema}.rs）
     ├─ StreamEnvelope<T> { protocol_version, schema_version, seq, ts, type, node_id?, session_id?, payload }
     ├─ ProtocolHello { protocol, protocol_generation, protocol_version, features[], capabilities[], event_cursor }
     ├─ StreamControl: stream.heartbeat { seq, ts } | stream.missed { missed_count, snapshot_seq, reason, ... }
     └─ ProtocolCatalog JSON Schema + released.schema.json 破坏性变更守卫

L0 · Transport Bindings（crates/kode-protocol/src/transport.rs）
     ├─ WebSocket（bridge /ws、relay /ws、peer link /api/v1/messaging/link）
     ├─ HTTP + SSE（/api/ext/v1/events/stream、/api/v1/messaging/events?after=&wait=）
     └─ stdio NDJSON（encode_ndjson_line / decode_ndjson_line，16 MiB 单行上限）
```

## 3. 核心契约规范

### 3.1 `deny_unknown_fields` 边界策略

| 边界 | 策略 | 原因 |
|---|---|---|
| 入参命令 / 寻址 / 权限声明（如 `Address`、`SendRequest`、`AdvanceCursorRequest`） | 保留 `#[serde(deny_unknown_fields)]` | 防止安全或控制字段拼写错误被静默忽略 |
| 出参事件 / 状态投影 / 握手元数据（如 `StreamEnvelope`、`ProtocolHello`、`HeartbeatPayload`、`MissedPayload`） | **允许忽略未知字段** | 支持新版服务端向旧版客户端前向兼容新增字段 |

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

## 4. 后续扩展接入规范

1. **新增协议类型 / 字段**：在 `crates/kode-protocol` 中定义并实现 `JsonSchema`，加入 `ProtocolCatalog`；新增字段必须为可选或带 `#[serde(default)]`。
2. **验证兼容性**：运行 `cargo test -p kode-protocol`，确认 `current_schema_is_backwards_compatible_with_released_baseline` 通过。
3. **发版更新基线**：仅在版本发布时执行：
   ```sh
   cargo run -p kode-protocol --example dump_schema > crates/kode-protocol/schema/released.schema.json
   ```
4. **TypeScript / 外部扩展消费**：通过 `@kode/extension-sdk` 的 `hello()` 检查 `features`，`schema()` 获取运行时契约，`events({ onHeartbeat, onMissed })` 接入统一流控。
