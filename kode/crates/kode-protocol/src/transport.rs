//! L0: Transport-agnostic NDJSON framing and stream backpressure helpers.
//!
//! Works identically over WebSocket text frames, SSE data payloads, and
//! stdio/SSH newline-delimited JSON pipes.

use crate::envelope::{HeartbeatPayload, MissedPayload};
use serde::{de::DeserializeOwned, Serialize};
use serde_json::Value;

/// Upper bound for a single NDJSON protocol line (16 MiB).
pub const MAX_NDJSON_LINE_BYTES: usize = 16 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CodecError {
    TooLarge { len: usize, max: usize },
    InvalidJson(String),
}

impl std::fmt::Display for CodecError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::TooLarge { len, max } => write!(f, "NDJSON frame {len} bytes exceeds limit {max}"),
            Self::InvalidJson(e) => write!(f, "invalid NDJSON frame: {e}"),
        }
    }
}

impl std::error::Error for CodecError {}

/// Encodes any serializable protocol frame as a single newline-terminated JSON line.
pub fn encode_ndjson_line<T: Serialize>(value: &T) -> Result<String, CodecError> {
    let mut line =
        serde_json::to_string(value).map_err(|e| CodecError::InvalidJson(e.to_string()))?;
    if line.len() > MAX_NDJSON_LINE_BYTES {
        return Err(CodecError::TooLarge {
            len: line.len(),
            max: MAX_NDJSON_LINE_BYTES,
        });
    }
    line.push('\n');
    Ok(line)
}

/// Decodes a single newline-delimited JSON line with size enforcement.
pub fn decode_ndjson_line<T: DeserializeOwned>(line: &str) -> Result<T, CodecError> {
    let trimmed = line.trim_end_matches(['\r', '\n']);
    if trimmed.len() > MAX_NDJSON_LINE_BYTES {
        return Err(CodecError::TooLarge {
            len: trimmed.len(),
            max: MAX_NDJSON_LINE_BYTES,
        });
    }
    serde_json::from_str(trimmed).map_err(|e| CodecError::InvalidJson(e.to_string()))
}

/// Per-subscriber stream cursor & lag tracker.
///
/// Producers use `on_lagged` + `heartbeat` to build `stream.missed` and
/// `stream.heartbeat` payloads; consumers use `should_deliver` + `on_snapshot`
/// to discard stale events with `seq <= snapshot_seq` after a resync.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct StreamTracker {
    last_seq: u64,
    snapshot_floor: u64,
}

impl StreamTracker {
    pub fn new(initial_seq: u64) -> Self {
        Self {
            last_seq: initial_seq,
            snapshot_floor: initial_seq,
        }
    }

    pub fn last_seq(&self) -> u64 {
        self.last_seq
    }

    /// Returns `true` when an event with `seq` is strictly newer than the
    /// current snapshot floor and advances `last_seq`.
    pub fn should_deliver(&mut self, seq: u64) -> bool {
        if seq <= self.snapshot_floor {
            return false;
        }
        if seq > self.last_seq {
            self.last_seq = seq;
        }
        true
    }

    /// Records a fresh snapshot watermark (e.g. after receiving `stream.missed`).
    pub fn on_snapshot(&mut self, snapshot_seq: u64) {
        self.snapshot_floor = self.snapshot_floor.max(snapshot_seq);
        self.last_seq = self.last_seq.max(snapshot_seq);
    }

    /// Builds a `stream.missed` payload when a subscriber lags behind a broadcast ring.
    pub fn on_lagged(
        &mut self,
        missed_count: u64,
        snapshot_seq: u64,
        reason: impl Into<String>,
        active_sessions: Option<Vec<u64>>,
        snapshot: Option<Value>,
    ) -> MissedPayload {
        self.on_snapshot(snapshot_seq);
        MissedPayload {
            missed_count,
            snapshot_seq,
            reason: reason.into(),
            active_sessions,
            snapshot,
        }
    }

    /// Builds a `stream.heartbeat` payload anchored at `current_seq`.
    pub fn heartbeat(&mut self, current_seq: u64, ts: u64) -> HeartbeatPayload {
        self.last_seq = self.last_seq.max(current_seq);
        HeartbeatPayload {
            seq: self.last_seq,
            ts,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::envelope::StreamEnvelope;
    use serde_json::json;

    #[test]
    fn ndjson_roundtrip_strips_crlf_and_enforces_size() {
        let env = StreamEnvelope::new(7, 1234, "session.updated", json!({"status": "idle"}));
        let encoded = encode_ndjson_line(&env).unwrap();
        assert!(encoded.ends_with('\n'));
        let decoded: StreamEnvelope = decode_ndjson_line(&format!("{encoded}\r\n")).unwrap();
        assert_eq!(decoded, env);
    }

    #[test]
    fn stream_tracker_drops_events_at_or_below_snapshot_floor() {
        let mut tracker = StreamTracker::new(10);
        assert!(!tracker.should_deliver(9));
        assert!(!tracker.should_deliver(10));
        assert!(tracker.should_deliver(11));
        assert_eq!(tracker.last_seq(), 11);

        let missed = tracker.on_lagged(50, 61, "broadcast_lagged", Some(vec![1, 2]), None);
        assert_eq!(missed.missed_count, 50);
        assert_eq!(missed.snapshot_seq, 61);
        assert!(!tracker.should_deliver(60));
        assert!(!tracker.should_deliver(61));
        assert!(tracker.should_deliver(62));
    }
}
