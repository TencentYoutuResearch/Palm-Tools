//! Wire types for the desktop agent WebSocket and mobile event stream.
//!
//! `kode-sync-server` predates this crate and keeps its own private copy of
//! the same frames; the account relay and the desktop agent share these so the
//! two ends cannot drift. Field names and `type` tags are the contract in
//! `.specops/specs/cloud-sync-protocol.md` and `account-relay-protocol.md`.

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Selects the target node; authorization still comes from the caller's token.
pub const NODE_HEADER: &str = "X-Kode-Node-Id";
pub const LEGACY_NODE_HEADERS: [&str; 3] =
    ["X-Kode-Device", "X-Kode-Device-Id", "X-Kode-Worker-Id"];

/// Local ids at or above this floor belong to shared runtimes. They survive
/// desktop restarts, so the center must not scope them by `boot_id`.
pub const SHARED_RUNTIME_ID_FLOOR: u64 = 1 << 40;

/// Setup request kind that asks the desktop for one session's history window.
pub const SETUP_KIND_HISTORY: &str = "history";

/// The desktop serves bounded history pages instead of replaying on connect.
/// The receiver can replay a dispatch create from its own durable receipt.
pub const FEATURE_DISPATCH_CREATE: &str = "setup.dispatch-create.v1";
pub const DISPATCH_CREATE_KEY_PREFIX: &str = "dispatch-create-";
pub const FEATURE_SETUP_HISTORY: &str = "setup.history.v1";

/// Setup request kind that appends one chunk of a phone attachment to a file
/// in the desktop's temp directory. The final chunk's reply carries the path.
pub const SETUP_KIND_ATTACHMENT: &str = "attachment";

/// Largest attachment a phone may upload.
pub const MAX_ATTACHMENT_BYTES: u64 = 50 * 1024 * 1024;

/// Optional delivery preference carried by a mobile input command.
///
/// `Queue` keeps the existing next-turn behavior; `Steer` asks a running
/// runtime to redirect its active turn and falls back to queue when steering
/// is unavailable.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InputMode {
    Queue,
    Steer,
}

impl InputMode {
    /// Parse the optional API value; absent leaves runtime defaults intact.
    pub fn parse(value: Option<&str>) -> Result<Option<Self>, String> {
        match value {
            None => Ok(None),
            Some("queue") => Ok(Some(Self::Queue)),
            Some("steer") => Ok(Some(Self::Steer)),
            Some(other) => Err(format!(
                "unsupported input mode '{other}' (expected queue or steer)"
            )),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Queue => "queue",
            Self::Steer => "steer",
        }
    }
}

/// Largest decoded chunk per request. Keeps each phone request and each
/// relay frame far below HTTP gateway and WebSocket frame limits.
pub const MAX_ATTACHMENT_CHUNK_BYTES: usize = 2 * 1024 * 1024;

/// Bound for a JSON attachment request body: base64 of a full chunk plus
/// the small envelope fields.
pub const MAX_ATTACHMENT_REQUEST_BYTES: usize = MAX_ATTACHMENT_CHUNK_BYTES / 3 * 4 + 64 * 1024;

/// Setup request kind that reads one chunk of a transcript image the desktop
/// cached under a content id named by a `message` or `tool_use` event.
pub const SETUP_KIND_IMAGE: &str = "image";

/// Agent capability that declares a device-to-device opaque relay channel.
///
/// A device that declares it in `hello.capabilities` may send `key` frames to
/// and receive `key` frames from another device in the same tenant. The center
/// neither parses nor persists `data`; it only checks identity, online state,
/// and the size/rate limits below.
pub const FEATURE_PEER_LINK: &str = "peer.link.v1";

/// Mobile session capabilities shared by the sync server and account relay.
pub mod session_capability {
    pub const QUEUE_EDIT: &str = "queue.edit";
    pub const QUEUE_STEER: &str = "queue.steer";
    pub const WORKBENCH_BOTS: &str = "workbench.bots";
    pub const SESSION_CURSOR: &str = "session.cursor";
    pub const SESSION_DISPATCH_CREATE: &str = "session.dispatch-create";
    pub const INPUT_MODE: &str = "input.mode";
}

/// Largest opaque `data` payload a device may forward through the relay. The
/// messaging link already caps whole frames at 128 KiB, so this leaves room for
/// either transport to wrap a link frame without resizing the channel.
pub const MAX_PEER_FRAME_BYTES: usize = 256 * 1024;

/// Forwarded frames a single device may send per second.
pub const PEER_FRAME_RATE: u32 = 120;

/// Forwarded bytes a single device may send per second.
pub const PEER_FRAME_BYTES_RATE: usize = 4 * 1024 * 1024;

pub mod media;
pub mod pa;
pub use pa::*;

/// Read a chunk of a file in the selected session's workspace.
pub const SETUP_KIND_FILE_PREVIEW: &str = "file_preview";

#[derive(Debug, Deserialize)]
pub struct FilePreviewQuery {
    pub path: String,
    #[serde(default)]
    pub offset: u64,
    /// A node proxy needs one bounded setup reply, not a second HTTP stream.
    #[serde(default)]
    pub chunk: bool,
    pub archive_id: Option<String>,
    pub stat_only: Option<bool>,
    pub chunk_limit: Option<u64>,
}

impl FilePreviewQuery {
    /// Derive the operation from the matched route, never from caller-provided
    /// JSON. A forwarded request must terminate on the selected device.
    pub fn setup_payload(&self, local_id: u64, route: &str) -> Value {
        let operation = match route.rsplit('/').next() {
            Some("fs-stat") => Some("stat"),
            Some("fs-list") => Some("list"),
            Some("fs-download") => Some("download"),
            Some("fs-archive") => Some("archive"),
            _ => None,
        };
        let mut payload = serde_json::json!({
            "local_session_id": local_id, "path": self.path, "offset": self.offset,
            "operation": operation,
        });
        if self.chunk {
            payload["local_only"] = Value::Bool(true);
        }
        if route.ends_with("/media") || matches!(operation, Some("archive" | "download")) {
            payload["media"] = Value::Bool(true);
            payload["archive_id"] = serde_json::json!(self.archive_id);
            media::ReadOptions {
                stat_only: self.stat_only,
                chunk_limit: self.chunk_limit,
            }.apply(&mut payload);
        }
        payload
    }
}

#[derive(Debug, Deserialize)]
pub struct ImageQuery {
    #[serde(default)]
    pub offset: u64,
    #[serde(default)]
    pub local_only: bool,
}

impl ImageQuery {
    pub fn setup_payload(self, id: String) -> Value {
        let mut payload = serde_json::json!({"id": id, "offset": self.offset});
        if self.local_only {
            payload["local_only"] = Value::Bool(true);
        }
        payload
    }
}

/// Largest decoded image chunk per reply.
pub const IMAGE_CHUNK_BYTES: usize = 1024 * 1024;

/// Event delivered to mobile clients over `/ws` and in `/history` responses.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CloudEnvelope {
    #[serde(default = "default_protocol")]
    pub protocol_version: String,
    #[serde(default = "default_schema")]
    pub schema_version: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seq: Option<u64>,
    /// Desktop `BridgeBus` seq preserved across the relay hop so mobile clients
    /// can reconcile against the original producer cursor.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upstream_seq: Option<u64>,
    pub session_id: i64,
    pub ts: u64,
    #[serde(rename = "type")]
    pub kind: String,
    pub payload: Value,
}

impl CloudEnvelope {
    pub fn new(session_id: i64, kind: impl Into<String>, payload: Value, ts: u64) -> Self {
        Self {
            protocol_version: default_protocol(),
            schema_version: default_schema(),
            seq: None,
            upstream_seq: None,
            session_id,
            ts,
            kind: kind.into(),
            payload,
        }
    }

    pub fn with_upstream_seq(mut self, seq: u64) -> Self {
        self.upstream_seq = Some(seq);
        self
    }

    pub fn from_heartbeat(payload: kode_protocol::HeartbeatPayload) -> Self {
        let ts = payload.ts;
        Self::new(
            0,
            kode_protocol::STREAM_HEARTBEAT_EVENT,
            serde_json::to_value(payload).unwrap_or_default(),
            ts,
        )
    }

    pub fn from_missed(payload: kode_protocol::MissedPayload) -> Self {
        Self::new(
            0,
            kode_protocol::STREAM_MISSED_EVENT,
            serde_json::to_value(payload).unwrap_or_default(),
            crate_now_ms(),
        )
    }

    /// Projects this mobile wire event into the canonical L1 stream envelope.
    pub fn to_stream_envelope(&self) -> kode_protocol::StreamEnvelope {
        let mut env = kode_protocol::StreamEnvelope::new(
            self.seq.unwrap_or(0),
            self.ts,
            self.kind.clone(),
            self.payload.clone(),
        )
        .with_session(self.session_id.to_string());
        env.protocol_version = self.protocol_version.clone();
        env.schema_version = self.schema_version;
        if let Some(seq) = self.upstream_seq {
            env = env.with_upstream_seq(seq);
        }
        env
    }
}

fn crate_now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

/// Frames sent by the desktop agent to the center.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum AgentFrame {
    #[serde(rename = "pa.device_summary")]
    DeviceSummary(DeviceStateSummary),
    #[serde(rename = "pa.lease_renew")]
    PaLeaseRenew { pa_epoch: u64 },
    #[serde(rename = "pa.inbox_ack")]
    PaInboxAck {
        pa_epoch: u64,
        message_ids: Vec<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        active_session_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        active_session: Option<Value>,
    },
    #[serde(rename = "pa.episode_upsert")]
    PaEpisodeUpsert {
        episodes: Vec<PaEpisode>,
        threads: Vec<PaActiveThread>,
    },
    #[serde(rename = "pa.memory_sync")]
    PaMemorySync {
        taste_slots: PaTasteProfile,
        dod_rules: Vec<PaDodRule>,
        facts: Vec<Value>,
    },
    #[serde(rename = "hello")]
    Hello {
        boot_id: String,
        sessions: Vec<AgentSession>,
        /// Declared capabilities; `FEATURE_PEER_LINK` opts into device-to-device
        /// forwarding. Optional so older agents keep the same wire.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        capabilities: Vec<String>,
        /// Locally registered messaging node id, when the device runs Kode's
        /// messaging hub. Peers address link frames by node id, so the center
        /// lets other devices discover this mapping.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        messaging_node_id: Option<String>,
        #[serde(flatten)]
        profile: NodeProfile,
    },
    #[serde(rename = "event")]
    Event {
        boot_id: String,
        local_session_id: u64,
        event: AgentEnvelope,
    },
    /// Opaque device-to-device frame for `peer.link.v1`. `data` is never parsed
    /// or persisted by the center.
    #[serde(rename = "peer")]
    PeerFrame {
        to_device: String,
        channel: String,
        seq: u64,
        data: Value,
    },
    #[serde(rename = "setup.result")]
    SetupResult {
        request_id: String,
        boot_id: String,
        status: u16,
        body: Value,
    },
    #[serde(rename = "command.result")]
    CommandResult {
        command_id: String,
        status: String,
        #[serde(default)]
        error: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        delivery: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        item_id: Option<String>,
    },
    #[serde(rename = "ping")]
    Ping,
    /// Lightweight liveness/sequence watermark frame; older agents ignore it.
    #[serde(rename = "heartbeat")]
    Heartbeat { seq: u64, ts: u64 },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AgentSession {
    pub local_id: u64,
    pub dto: Value,
}

/// A desktop event as emitted by the local bus; `session_id` is the local id.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentEnvelope {
    #[serde(default = "default_protocol")]
    pub protocol_version: String,
    #[serde(default = "default_schema")]
    pub schema_version: u32,
    /// Semantic `BridgeBus` seq emitted by the desktop. PTY byte frames never
    /// carry one, so this stays optional for full wire compatibility.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seq: Option<u64>,
    pub session_id: u64,
    pub ts: u64,
    #[serde(rename = "type")]
    pub kind: String,
    pub payload: Value,
}

fn default_protocol() -> String {
    "v1".into()
}

fn default_schema() -> u32 {
    1
}

/// Additive identity and scheduling metadata carried by an agent hello.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct NodeProfile {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub canonical_node_id: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub node_aliases: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub os_arch: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub repos: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fencing_epoch: Option<u64>,
}

/// Frames sent by the center to the desktop agent.
///
/// For the account relay `binding_count` carries the number of active mobile
/// viewers; `sync_enabled` is true only while at least one viewer is present.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum ServerFrame {
    #[serde(rename = "pa.lease_granted")]
    PaLeaseGranted {
        pa_epoch: u64,
        lease_expires_at_ms: i64,
        snapshot: GlobalPaSnapshot,
        pending_inbox: Vec<PaInboxMessage>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        runtime_update: Option<PaRuntimeUpdate>,
    },
    #[serde(rename = "pa.lease_revoked")]
    PaLeaseRevoked { current_epoch: u64, reason: String },
    #[serde(rename = "pa.snapshot_updated")]
    GlobalSnapshotUpdated { snapshot: GlobalPaSnapshot },
    #[serde(rename = "pa.config_sync")]
    ConfigSync(PaConfigSyncPatch),
    #[serde(rename = "server.hello")]
    Hello {
        sync_enabled: bool,
        binding_count: u64,
    },
    #[serde(rename = "pairing.bound")]
    PairingBound { binding_count: u64 },
    #[serde(rename = "binding.changed")]
    BindingChanged {
        sync_enabled: bool,
        binding_count: u64,
    },
    #[serde(rename = "setup.request")]
    SetupRequest {
        request_id: String,
        kind: String,
        payload: Value,
        expires_at: u64,
    },
    #[serde(rename = "command")]
    Command {
        command_id: String,
        local_session_id: u64,
        kind: String,
        payload: Value,
        expires_at: u64,
    },
    #[serde(rename = "pong")]
    Pong,
    /// A `peer.link.v1` frame forwarded from another device in the same tenant.
    #[serde(rename = "peer")]
    PeerFrame {
        from_device: String,
        channel: String,
        seq: u64,
        data: Value,
    },
    /// Presence of a `peer.link.v1` device in the same tenant. Sent to devices
    /// that declared the capability when a peer connects or disconnects.
    #[serde(rename = "peer.state")]
    PeerState {
        device: String,
        online: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        messaging_node_id: Option<String>,
    },
    /// The addressed device has not declared `peer.link.v1`. The frame is
    /// dropped; `seq` echoes the sender's cursor so it can fail the link.
    #[serde(rename = "peer.unsupported")]
    PeerUnsupported {
        to_device: String,
        channel: String,
        seq: u64,
    },
    /// Optional stream heartbeat (`stream.heartbeat` capability); `ping`/`pong`
    /// remain the frozen compatibility pair.
    #[serde(rename = "heartbeat")]
    Heartbeat { seq: u64, ts: u64 },
}

impl AgentFrame {
    pub fn heartbeat(payload: kode_protocol::HeartbeatPayload) -> Self {
        Self::Heartbeat {
            seq: payload.seq,
            ts: payload.ts,
        }
    }
}

impl ServerFrame {
    pub fn heartbeat(payload: kode_protocol::HeartbeatPayload) -> Self {
        Self::Heartbeat {
            seq: payload.seq,
            ts: payload.ts,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn seq_and_upstream_seq_survive_the_desktop_to_mobile_hop() {
        // The desktop `EventEnvelope` now carries `seq`; deserialization must
        // not silently discard it.
        let event: AgentEnvelope = serde_json::from_value(json!({
            "protocol_version": "v1",
            "schema_version": 1,
            "seq": 91,
            "session_id": 7,
            "ts": 1234,
            "type": "message",
            "payload": {"text": "hello"}
        }))
        .unwrap();
        assert_eq!(event.seq, Some(91));
        let legacy: AgentEnvelope = serde_json::from_value(json!({
            "session_id": 7, "ts": 1, "type": "meta", "payload": {}
        }))
        .unwrap();
        assert_eq!(legacy.seq, None);
        assert_eq!(legacy.protocol_version, "v1");

        let mut cloud = CloudEnvelope::new(0, "connection.hello", json!({}), 55)
            .with_upstream_seq(91);
        cloud.seq = Some(12);
        let raw = serde_json::to_value(&cloud).unwrap();
        assert_eq!(raw["upstream_seq"], 91);
        let parsed: CloudEnvelope = serde_json::from_value(raw).unwrap();
        assert_eq!(parsed, cloud);
        let stream = parsed.to_stream_envelope();
        assert_eq!(stream.seq, 12);
        assert_eq!(stream.upstream_seq, Some(91));
        assert_eq!(stream.session_id.as_deref(), Some("0"));

        let legacy_cloud: CloudEnvelope = serde_json::from_value(json!({
            "session_id": 1, "ts": 1, "type": "meta", "payload": {}
        }))
        .unwrap();
        assert_eq!(legacy_cloud.protocol_version, "v1");
        assert_eq!(legacy_cloud.schema_version, 1);
        assert_eq!(legacy_cloud.upstream_seq, None);
    }

    #[test]
    fn heartbeat_frames_are_optional_and_ping_pong_stay_frozen() {
        let payload = kode_protocol::HeartbeatPayload { seq: 7, ts: 99 };
        assert_eq!(
            serde_json::to_value(AgentFrame::heartbeat(payload.clone())).unwrap(),
            json!({"type": "heartbeat", "seq": 7, "ts": 99})
        );
        assert_eq!(
            serde_json::to_value(ServerFrame::heartbeat(payload)).unwrap(),
            json!({"type": "heartbeat", "seq": 7, "ts": 99})
        );
        assert_eq!(
            serde_json::to_value(AgentFrame::Ping).unwrap(),
            json!({"type": "ping"})
        );
        assert_eq!(
            serde_json::to_value(ServerFrame::Pong).unwrap(),
            json!({"type": "pong"})
        );
        assert_eq!(
            serde_json::to_value(CloudEnvelope::from_heartbeat(kode_protocol::HeartbeatPayload {
                seq: 7,
                ts: 99
            }))
            .unwrap()["type"],
            kode_protocol::STREAM_HEARTBEAT_EVENT
        );
        assert_eq!(
            serde_json::to_value(CloudEnvelope::from_missed(kode_protocol::MissedPayload {
                missed_count: 3,
                snapshot_seq: 7,
                reason: "retention_pruned".into(),
                active_sessions: None,
                snapshot: None,
            }))
            .unwrap()["payload"]["snapshot_seq"],
            7
        );
    }

    #[test]
    fn server_frames_keep_the_sync_server_wire_tags() {
        let frame = ServerFrame::BindingChanged {
            sync_enabled: true,
            binding_count: 2,
        };
        assert_eq!(
            serde_json::to_value(&frame).unwrap(),
            json!({"type":"binding.changed","sync_enabled":true,"binding_count":2})
        );
        let parsed: ServerFrame =
            serde_json::from_value(json!({"type":"pong"})).expect("pong frame");
        assert_eq!(parsed, ServerFrame::Pong);
    }

    #[test]
    fn peer_link_frames_are_additive_and_tagged() {
        // A released agent hello (no capabilities) still parses and does not
        // grow new fields when re-serialized.
        let legacy: AgentFrame = serde_json::from_value(json!({
            "type": "hello", "boot_id": "b", "sessions": []
        }))
        .unwrap();
        assert_eq!(
            serde_json::to_value(&legacy).unwrap(),
            json!({"type": "hello", "boot_id": "b", "sessions": []})
        );
        let declared: AgentFrame = serde_json::from_value(json!({
            "type": "hello", "boot_id": "b", "sessions": [], "kode_version": "x",
            "capabilities": [FEATURE_PEER_LINK], "messaging_node_id": "node-a",
            "canonical_node_id": "device-a", "node_aliases": ["node-a"],
            "os_arch": "linux-x86_64", "repos": ["org/repo"], "fencing_epoch": 3
        }))
        .unwrap();
        assert!(matches!(declared, AgentFrame::Hello { capabilities, messaging_node_id, profile, .. }
            if capabilities == [FEATURE_PEER_LINK] && messaging_node_id.as_deref() == Some("node-a")
                && profile.canonical_node_id.as_deref() == Some("device-a")
                && profile.node_aliases == ["node-a"]
                && profile.os_arch.as_deref() == Some("linux-x86_64")
                && profile.repos == ["org/repo"] && profile.fencing_epoch == Some(3)));
        assert_eq!(
            serde_json::to_value(AgentFrame::PeerFrame {
                to_device: "d2".into(), channel: "m.1".into(), seq: 3, data: json!("t")
            })
            .unwrap(),
            json!({"type": "peer", "to_device": "d2", "channel": "m.1", "seq": 3, "data": "t"})
        );
        assert_eq!(
            serde_json::to_value(ServerFrame::PeerState {
                device: "d1".into(), online: true, messaging_node_id: None
            })
            .unwrap(),
            json!({"type": "peer.state", "device": "d1", "online": true})
        );
        let bounced: ServerFrame = serde_json::from_value(json!({
            "type": "peer.unsupported", "to_device": "d2", "channel": "m.1", "seq": 3
        }))
        .unwrap();
        assert!(matches!(bounced, ServerFrame::PeerUnsupported { seq: 3, .. }));
    }

    #[test]
    fn agent_frames_accept_desktop_json() {
        let frame: AgentFrame = serde_json::from_value(json!({
            "type": "event",
            "boot_id": "boot-1",
            "local_session_id": 7,
            "event": {"session_id": 7, "ts": 1, "type": "message", "payload": {}}
        }))
        .expect("event frame");
        match frame {
            AgentFrame::Event { event, .. } => {
                assert_eq!(event.protocol_version, "v1");
                assert_eq!(event.kind, "message");
            }
            other => panic!("unexpected frame {other:?}"),
        }
        let result: AgentFrame = serde_json::from_value(json!({
            "type": "command.result", "command_id": "cmd_1", "status": "accepted"
        }))
        .expect("command result without error");
        assert!(matches!(
            result,
            AgentFrame::CommandResult { error: None, .. }
        ));
    }

    #[test]
    fn input_mode_accepts_only_queue_and_steer() {
        assert_eq!(InputMode::parse(None).unwrap(), None);
        assert_eq!(
            InputMode::parse(Some("queue")).unwrap(),
            Some(InputMode::Queue)
        );
        assert_eq!(
            InputMode::parse(Some("steer")).unwrap(),
            Some(InputMode::Steer)
        );
        assert!(InputMode::parse(Some("warp"))
            .unwrap_err()
            .contains("unsupported input mode"));
        assert_eq!(InputMode::Queue.as_str(), "queue");
        assert_eq!(InputMode::Steer.as_str(), "steer");
    }
}

pub const SETUP_KIND_MODEL_QUOTA: &str = "model_quota";

#[derive(Debug, Default, serde::Serialize, serde::Deserialize)]
pub struct ModelQuotaQuery {
    pub force: Option<u8>,
}

/// Older desktop agents reject unrecognized setup operations with HTTP 400.
pub fn model_quota_reply(status: u16, body: serde_json::Value) -> (u16, serde_json::Value) {
    if status == 400 && body["detail"] == "Unsupported mobile setup operation" {
        return (404, serde_json::json!({"error": "model_quota_unavailable"}));
    }
    (status, body)
}

pub const SETUP_KIND_MEMORY_PENDING: &str = "memory_pending";

pub const SETUP_KIND_MEMORY_REVIEW: &str = "memory_review";

pub const SETUP_KIND_MEMORY_SEARCH: &str = "memory_search";

pub const SETUP_KIND_MEMORY_RECENT: &str = "memory_recent";

/// Read-only mobile roster: `{}` → `{revision, bots: [{..., avatar_image}]}`.
pub const BOT_ROSTER_PATH: &str = "/api/v1/messaging/workbench/bots";
pub const SETUP_KIND_BOT_ROSTER: &str = "bot_roster";

pub const SETUP_KIND_BOT_WATCHES: &str = "bot_watches";

pub const SETUP_KIND_BOT_TASKS_LIST: &str = "bot_tasks_list";

pub const SETUP_KIND_BOT_TASKS_CHANGE: &str = "bot_tasks_change";

pub const SETUP_KIND_SESSION_CURSOR_GET: &str = "session_cursor_get";

pub const SETUP_KIND_SESSION_CURSOR_ADVANCE: &str = "session_cursor_advance";

/// Local session references in a desktop DTO. Translate only fields present
/// on the wire so older snapshots retain their original shape.
pub fn session_references(dto: &mut Value) -> impl Iterator<Item = &mut Value> {
    dto.as_object_mut().into_iter().flatten().flat_map(|(key, value)| {
        let mut refs = Vec::new();
        match key.as_str() {
            "parent_session_id" => refs.push(value),
            "subagents" => refs.extend(
                value.as_array_mut().into_iter().flatten()
                    .filter_map(|child| child.get_mut("child_session_id")),
            ),
            _ => {}
        }
        refs
    })
}
