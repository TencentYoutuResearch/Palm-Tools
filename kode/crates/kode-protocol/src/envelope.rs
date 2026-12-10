//! L1: Unified JSON envelopes, addressing, capability handshake, and stream control.
//!
//! Compatibility rule:
//! - Outbound events, status projections, and handshake metadata **do not** use
//!   `deny_unknown_fields`, so newer producers can add fields without breaking
//!   older consumers ("The API only grows").
//! - Strict `deny_unknown_fields` remains reserved for inbound command/mutation
//!   boundaries where silently ignoring a misspelled security or control field
//!   would be unsafe.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Monotonically incremented only for deliberate breaking protocol generations.
pub const PROTOCOL_GENERATION: u32 = 1;
pub const PROTOCOL_NAME: &str = "kode.json/v1";

pub const MAX_CONTENT_BYTES: usize = 64 * 1024;
pub const MAX_TITLE_CHARS: usize = 80;
pub const MAX_PENDING: usize = 256;
pub const LEASE_MS: u64 = 60_000;

/// Event type emitted periodically on live JSON streams with the producer's latest seq.
pub const STREAM_HEARTBEAT_EVENT: &str = "stream.heartbeat";
/// Event type emitted when an in-memory subscriber lags behind and must resync from snapshot.
pub const STREAM_MISSED_EVENT: &str = "stream.missed";
/// First frame of every live JSON stream, carrying [`ProtocolHello`] metadata.
pub const CONNECTION_HELLO_EVENT: &str = "connection.hello";

/// Advertised feature flags for capability negotiation.
pub const FEATURE_STREAM_HEARTBEAT: &str = "stream.heartbeat";
pub const FEATURE_STREAM_MISSED: &str = "stream.missed";
pub const FEATURE_PROTOCOL_SCHEMA: &str = "protocol_schema";
pub const FEATURE_CURSOR_LEDGER: &str = "cursor_ledger";
/// History endpoints accept an exclusive `after_seq` cursor alongside legacy `from` timestamps.
pub const FEATURE_SEQ_HISTORY: &str = "stream.seq_history";

pub fn valid_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 160
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_.:".contains(&b))
}

pub fn valid_message_title(title: &str) -> bool {
    !title.trim().is_empty()
        && title.chars().count() <= MAX_TITLE_CHARS
        && !title
            .chars()
            .any(|c| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}'))
}

/// Stable cross-node session address. Runtime numeric ids never cross node boundaries.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Address {
    pub node_id: String,
    pub session_id: String,
}

/// Unified protocol handshake metadata returned by `hello` / `node` endpoints
/// and `connection.hello` stream frames.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
pub struct ProtocolHello {
    #[serde(default = "default_protocol_name")]
    pub protocol: String,
    #[serde(default = "default_generation")]
    pub protocol_generation: u32,
    pub protocol_version: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_version: Option<String>,
    #[serde(default)]
    pub features: Vec<String>,
    #[serde(default)]
    pub capabilities: Vec<String>,
    #[serde(default)]
    pub event_cursor: u64,
}

impl ProtocolHello {
    pub fn new(protocol_version: u32) -> Self {
        Self {
            protocol: PROTOCOL_NAME.to_string(),
            protocol_generation: PROTOCOL_GENERATION,
            protocol_version,
            node_id: None,
            server_kind: None,
            server_version: None,
            features: Vec::new(),
            capabilities: Vec::new(),
            event_cursor: 0,
        }
    }

    pub fn with_node_id(mut self, node_id: impl Into<String>) -> Self {
        self.node_id = Some(node_id.into());
        self
    }

    pub fn with_server(
        mut self,
        server_kind: impl Into<String>,
        server_version: impl Into<String>,
    ) -> Self {
        self.server_kind = Some(server_kind.into());
        self.server_version = Some(server_version.into());
        self
    }

    pub fn with_features(mut self, features: impl IntoIterator<Item = impl Into<String>>) -> Self {
        self.features = features.into_iter().map(Into::into).collect();
        self
    }

    pub fn with_feature(mut self, feature: impl Into<String>) -> Self {
        let feature = feature.into();
        if !self.features.contains(&feature) {
            self.features.push(feature);
        }
        self
    }

    pub fn with_capabilities(
        mut self,
        capabilities: impl IntoIterator<Item = impl Into<String>>,
    ) -> Self {
        self.capabilities = capabilities.into_iter().map(Into::into).collect();
        self
    }

    pub fn with_capability(mut self, capability: impl Into<String>) -> Self {
        let capability = capability.into();
        if !self.capabilities.contains(&capability) {
            self.capabilities.push(capability);
        }
        self
    }

    pub fn with_event_cursor(mut self, event_cursor: u64) -> Self {
        self.event_cursor = event_cursor;
        self
    }

    /// Serializes this handshake into a JSON object extended with legacy/business
    /// fields. Canonical fields always win so every endpoint emits the same
    /// `kode.json/v1` shape.
    pub fn into_value_with(self, extensions: Value) -> Value {
        let mut value = extensions;
        merge_hello_into_value(&self, &mut value);
        value
    }
}

/// Merges canonical [`ProtocolHello`] fields into an existing JSON object that
/// also carries business/legacy fields (e.g. `protocol_features`, `event_seq`,
/// `active_sessions`). No `deny_unknown_fields` here: output metadata grows.
pub fn merge_hello_into_value(hello: &ProtocolHello, value: &mut Value) {
    let Some(obj) = value.as_object_mut() else {
        return;
    };
    let canonical = match serde_json::to_value(hello) {
        Ok(Value::Object(map)) => map,
        _ => return,
    };
    for (key, canonical_value) in canonical {
        obj.insert(key, canonical_value);
    }
}

fn default_protocol_name() -> String {
    PROTOCOL_NAME.to_string()
}

fn default_generation() -> u32 {
    PROTOCOL_GENERATION
}

fn default_wire_protocol_version() -> String {
    "v1".to_string()
}

fn default_schema_version() -> u32 {
    1
}

/// Unified JSON stream envelope suitable for WS, SSE, HTTP pages, and stdio NDJSON.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, JsonSchema)]
pub struct StreamEnvelope<T = Value> {
    #[serde(default = "default_wire_protocol_version")]
    pub protocol_version: String,
    #[serde(default = "default_schema_version")]
    pub schema_version: u32,
    pub seq: u64,
    pub ts: u64,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    /// Original desktop/bridge `seq` preserved verbatim across multi-hop relays.
    /// Local relays own their own `seq`; this field keeps the upstream cursor
    /// available so a client never loses the end-to-end sequence chain.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upstream_seq: Option<u64>,
    pub payload: T,
}

impl<T> StreamEnvelope<T> {
    pub fn new(seq: u64, ts: u64, kind: impl Into<String>, payload: T) -> Self {
        Self {
            protocol_version: default_wire_protocol_version(),
            schema_version: default_schema_version(),
            seq,
            ts,
            kind: kind.into(),
            node_id: None,
            session_id: None,
            upstream_seq: None,
            payload,
        }
    }

    pub fn with_node(mut self, node_id: impl Into<String>) -> Self {
        self.node_id = Some(node_id.into());
        self
    }

    pub fn with_session(mut self, session_id: impl Into<String>) -> Self {
        self.session_id = Some(session_id.into());
        self
    }

    pub fn with_upstream_seq(mut self, seq: u64) -> Self {
        self.upstream_seq = Some(seq);
        self
    }
}

/// Payload for `stream.heartbeat`: proves liveness and reveals the producer's
/// current monotonic sequence so clients can detect silent gaps.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
pub struct HeartbeatPayload {
    pub seq: u64,
    pub ts: u64,
}

/// Payload for `stream.missed`: emitted instead of silently dropping events
/// when a slow subscriber falls behind an in-memory broadcast channel.
///
/// Consumers should reconcile state from `snapshot` (or refetch via REST),
/// discard any subsequently queued events with `seq <= snapshot_seq`, and
/// resume live streaming from `snapshot_seq`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, JsonSchema)]
pub struct MissedPayload {
    pub missed_count: u64,
    pub snapshot_seq: u64,
    pub reason: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_sessions: Option<Vec<u64>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snapshot: Option<Value>,
}

/// Typed control frames shared by all real-time JSON transports.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, JsonSchema)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum StreamControl {
    #[serde(rename = "stream.heartbeat")]
    Heartbeat(HeartbeatPayload),
    #[serde(rename = "stream.missed")]
    Missed(MissedPayload),
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn stream_envelope_ignores_unknown_fields_for_forward_compat() {
        let raw = json!({
            "protocol_version": "v1",
            "schema_version": 1,
            "seq": 42,
            "ts": 1700000000000u64,
            "type": "session.updated",
            "payload": {"status": "busy"},
            "future_extension_field": {"nested": true}
        });
        let env: StreamEnvelope = serde_json::from_value(raw).unwrap();
        assert_eq!(env.seq, 42);
        assert_eq!(env.kind, "session.updated");
    }

    #[test]
    fn address_strictly_rejects_unknown_fields() {
        let raw = json!({
            "node_id": "local",
            "session_id": "worker",
            "unexpected": 1
        });
        assert!(serde_json::from_value::<Address>(raw).is_err());
    }

    #[test]
    fn stream_envelope_preserves_upstream_seq_across_hops() {
        let env = StreamEnvelope::new(12, 1000, "session.updated", json!({"status": "busy"}))
            .with_node("desktop")
            .with_upstream_seq(7);
        let raw = serde_json::to_value(&env).unwrap();
        assert_eq!(raw["upstream_seq"], 7);
        assert_eq!(raw["seq"], 12);
        let decoded: StreamEnvelope = serde_json::from_value(raw).unwrap();
        assert_eq!(decoded, env);
        // Older producers never sent the field; it stays optional.
        let legacy: StreamEnvelope = serde_json::from_value(json!({
            "seq": 1, "ts": 2, "type": "meta", "payload": {}
        }))
        .unwrap();
        assert_eq!(legacy.upstream_seq, None);
    }

    #[test]
    fn hello_builders_emit_canonical_fields_and_keep_extensions() {
        let hello = ProtocolHello::new(1)
            .with_node_id("node-1")
            .with_server("rust-bridge", "0.9.0")
            .with_features([FEATURE_STREAM_HEARTBEAT, FEATURE_SEQ_HISTORY])
            .with_capability("cursor_ledger")
            .with_event_cursor(42);
        let merged = hello.clone().into_value_with(json!({
            "protocol_features": ["legacy"],
            "event_seq": 42,
            "active_sessions": [1, 2],
            "protocol": "overridden"
        }));
        assert_eq!(merged["protocol"], PROTOCOL_NAME);
        assert_eq!(merged["protocol_generation"], PROTOCOL_GENERATION);
        assert_eq!(merged["protocol_version"], 1);
        assert_eq!(merged["server_kind"], "rust-bridge");
        assert_eq!(merged["node_id"], "node-1");
        assert_eq!(merged["event_cursor"], 42);
        assert!(merged["features"].as_array().unwrap().contains(&json!(FEATURE_SEQ_HISTORY)));
        assert_eq!(merged["capabilities"], json!(["cursor_ledger"]));
        assert_eq!(merged["protocol_features"], json!(["legacy"]));
        assert_eq!(merged["event_seq"], 42);
        assert_eq!(merged["active_sessions"], json!([1, 2]));

        let mut inplace = json!({"pid": 1});
        merge_hello_into_value(&hello, &mut inplace);
        assert_eq!(inplace["pid"], 1);
        assert_eq!(inplace["protocol"], PROTOCOL_NAME);
    }

    #[test]
    fn valid_id_and_title_boundaries() {
        assert!(valid_id("kode:claude:abc-123_4.5"));
        assert!(!valid_id(""));
        assert!(!valid_id("bad id"));
        assert!(valid_message_title("Review PR #48"));
        assert!(!valid_message_title("   "));
        assert!(!valid_message_title("line1\nline2"));
    }
}
