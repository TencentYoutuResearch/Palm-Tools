//! Unified JSON protocol stack for Kode (`kode.json/v1`).
//!
//! Layers:
//! - L0 [`transport`]: transport-agnostic NDJSON line codec & stream lag tracker.
//! - L1 [`envelope`] & [`schema`]: forward-compatible JSON envelopes, handshake
//!   metadata, stream control (`stream.heartbeat` / `stream.missed`), and
//!   automated JSON Schema backwards-compatibility verification.
//! - L2 [`state`]: pure, IO-free state machines for message delivery, input
//!   observation/cancellation, normalized session lifecycle, and the
//!   `news / seen / noted` three-cursor notification & retention ledger.

pub mod envelope;
pub mod schema;
pub mod state;
pub mod transport;

pub use envelope::{
    merge_hello_into_value, valid_id, valid_message_title, Address, HeartbeatPayload,
    MissedPayload, ProtocolHello, StreamControl, StreamEnvelope, CONNECTION_HELLO_EVENT,
    FEATURE_CURSOR_LEDGER,
    FEATURE_PROTOCOL_SCHEMA, FEATURE_SEQ_HISTORY, FEATURE_STREAM_HEARTBEAT, FEATURE_STREAM_MISSED,
    LEASE_MS, MAX_CONTENT_BYTES, MAX_PENDING,
    MAX_TITLE_CHARS, PROTOCOL_GENERATION, PROTOCOL_NAME, STREAM_HEARTBEAT_EVENT,
    STREAM_MISSED_EVENT,
};
pub use state::{
    retention_cutoff, transition_message, BackendCapabilities, BotTaskKind, BotTaskStatus,
    BotWatchRunStatus, CancellationState, CursorState, DeliveryPhase, DevicePolicyRule,
    DispatchConstraints, SessionLifecycle, Status, TaskDispatchState, TaskSessionTarget,
    TraceMeta, TransitionEvidence, TransitionOutcome,
};
pub use transport::{decode_ndjson_line, encode_ndjson_line, StreamTracker, MAX_NDJSON_LINE_BYTES};
