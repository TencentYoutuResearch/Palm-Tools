//! Durable messaging vocabulary. Runtime numeric ids never cross node boundaries.
//! Core addressing, limits, validation, and status types live in `kode-protocol`
//! so every JSON transport and extension shares one canonical schema.
pub use kode_protocol::{
    valid_id, valid_message_title, Address, Status, LEASE_MS, MAX_CONTENT_BYTES, MAX_PENDING,
    MAX_TITLE_CHARS,
};
use serde::{Deserialize, Serialize};

pub fn now() -> u64 {
    crate::now_ms()
}

/// Absolute path on *any* node's OS. Remote workspaces are checked on the host
/// that routes the request, so `Path::is_absolute()` (host semantics) rejects a
/// Linux `/srv/repo` on a Windows host. Accepts POSIX `/…`, drive `C:\…`/`C:/…`
/// and UNC `\\server\share`; never a relative or drive-relative path.
pub fn portable_absolute(path: &str) -> bool {
    let bytes = path.as_bytes();
    path.starts_with('/')
        || path.starts_with("\\\\")
        || (bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && matches!(bytes[2], b'\\' | b'/'))
}

#[cfg(test)]
mod portable_path_tests {
    use super::portable_absolute;

    #[test]
    fn accepts_absolute_paths_of_every_node_os() {
        for path in ["/srv/kode", "C:\\work\\repo", "d:/work", "\\\\server\\share"] {
            assert!(portable_absolute(path), "{path}");
        }
        for path in ["", "relative", "./x", "C:", "C:repo", "~/repo"] {
            assert!(!portable_absolute(path), "{path}");
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Message {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relation: Option<String>,
    pub id: String,
    pub source: Address,
    pub target: Address,
    pub content: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub images: Vec<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub idempotency_key: String,
    pub in_reply_to: Option<String>,
    #[serde(default = "interrupt_default", skip_serializing_if = "is_interrupt_default")]
    pub interrupt: bool,
    /// Bounds automatic reply chains across runtimes.
    #[serde(default)]
    pub hop_count: u16,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub delegation_chain: Vec<String>,
    pub created_at: u64,
    pub expires_at: u64,
    pub status: Status,
    pub detail: Option<String>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SendRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relation: Option<String>,
    /// Administrators select a registered source; session credentials bind it instead.
    pub source: Option<String>,
    pub target: Address,
    pub content: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub idempotency_key: String,
    pub in_reply_to: Option<String>,
    #[serde(default = "interrupt_default")]
    pub interrupt: bool,
    #[serde(default = "default_ttl")]
    pub ttl_seconds: u64,
}
fn interrupt_default() -> bool {
    true
}
fn is_interrupt_default(value: &bool) -> bool {
    *value
}
fn default_ttl() -> u64 {
    86400
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SessionInfo {
    pub address: Address,
    pub title: String,
    pub runtime: String,
    pub online: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub archived: bool,
    pub updated_at: u64,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RegisterRequest {
    pub session_id: String,
    pub title: String,
    #[serde(default = "default_runtime")]
    pub runtime: String,
    /// Fences stale owners. Re-registration must present this token.
    pub owner_token: Option<String>,
}
fn default_runtime() -> String {
    "dsh".into()
}
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Registration {
    pub session: SessionInfo,
    pub owner_token: String,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Event {
    pub seq: u64,
    pub message: Message,
}
/// Peer link frames are inbound events on an evolving wire: unknown fields
/// are ignored so a newer node adding optional fields never breaks an older
/// one. Strict `deny_unknown_fields` stays on command/addressing types above.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Frame {
    DeliveryBatch { entries: Vec<super::delivery::DeliveryEvent> },
    DeliveryAck { through: u64 },
    InputCancellation { record: super::cancellation::Record },
    Capabilities { features: Vec<String> },

    WorkspaceRequest { id: String, command: super::workspaces::Command },
    WorkspaceResponse { id: String, value: Option<serde_json::Value>, error: Option<String> },
    Hello {
        node_id: String,
        version: u32,
    },
    Directory {
        sessions: Vec<SessionInfo>,
    },
    Message {
        message: Message,
    },
    Receipt {
        id: String,
        status: Status,
        detail: Option<String>,
    },
    /// Lightweight v2 keepalive driven by `kode_protocol::HeartbeatPayload`.
    /// Negotiated via `stream.heartbeat`; v1 keeps resending the directory.
    Heartbeat {
        seq: u64,
        ts: u64,
    },
}
