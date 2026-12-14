//! Follows the backend's extension UI feed (badges and notifications raised
//! by extension backends while no page of theirs is open) and forwards it to
//! the frontend as `extension-ui`. The admin token stays in this process.
//!
//! kode.json/v1 wire: each SSE frame carries `id: <seq>` / `event: <type>` and
//! its JSON `data` also carries `seq` / `ts`. `stream.heartbeat` is consumed
//! here (liveness + high-water mark only), `stream.missed` raises the snapshot
//! floor and replays `snapshot.badges` to keep the rail's badges from drifting
//! after a broadcast lag. Frames with `seq <= snapshot_floor` are dropped.
//! Old hosts that only send `data:` (no id / no seq) are still forwarded
//! unchanged: a missing seq is never a reason to filter.

use std::{collections::VecDeque, time::Duration};

use kode_protocol::{
    HeartbeatPayload, MissedPayload, StreamTracker, STREAM_HEARTBEAT_EVENT, STREAM_MISSED_EVENT,
};
use serde_json::Value;
use crate::host::AppHandle;

pub const UI_EVENT: &str = "extension-ui";

pub fn start(app: AppHandle) {
    crate::runtime::spawn(async move {
        let mut delay = Duration::from_secs(2);
        let mut notices = SeenNotices::default();
        loop {
            match follow(&app, &mut notices).await {
                // A clean end means the backend restarted; reconnect promptly.
                Ok(()) => delay = Duration::from_secs(2),
                Err(error) => {
                    tracing::debug!(%error, "extension UI feed unavailable");
                    delay = (delay * 2).min(Duration::from_secs(60));
                }
            }
            tokio::time::sleep(delay).await;
        }
    });
}

async fn follow(app: &AppHandle, notices: &mut SeenNotices) -> Result<(), String> {
    let (_, document, token) = crate::workbench_state::connection()
        .await
        .map_err(|e| e.to_string())?;
    let base = document
        .strip_suffix("/workbench/documents/session-index")
        .ok_or("unexpected Kode backend address")?;
    // The shared client times out after seconds; this request lives for hours.
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| e.to_string())?;
    let mut response = client
        .get(format!("{base}/extensions/ui/stream"))
        .bearer_auth(token.trim())
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !response.status().is_success() {
        return Err(format!("feed rejected: {}", response.status()));
    }
    // One tracker per connection: a reconnect gets a fresh snapshot replay,
    // so the previous connection's floor must not filter it out.
    let mut tracker = StreamTracker::new(0);
    let mut buffer = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|e| e.to_string())? {
        for message in dispatch_chunk(&mut buffer, &chunk, &mut tracker)? {
            if !notices.should_forward(&message) {
                continue;
            }
            let _ = app.emit_to("main", UI_EVENT, message);
        }
    }
    Ok(())
}

#[derive(Default)]
struct SeenNotices(VecDeque<String>);

impl SeenNotices {
    fn should_forward(&mut self, message: &Value) -> bool {
        let Some(id) = message["notification_id"].as_str().filter(|id| !id.is_empty()) else {
            return true;
        };
        if message["type"] != "notify" || message["extension"] != "kode" {
            return true;
        }
        if self.0.iter().any(|seen| seen == id) {
            return false;
        }
        if self.0.len() >= 512 {
            self.0.pop_front();
        }
        self.0.push_back(id.into());
        true
    }
}

fn dispatch_chunk(
    buffer: &mut Vec<u8>,
    chunk: &[u8],
    tracker: &mut StreamTracker,
) -> Result<Vec<Value>, String> {
    const MAX_FRAME: usize = 256 * 1024;
    buffer.extend_from_slice(chunk);
    let mut consumed = 0;
    let mut messages = Vec::new();
    while let Some(end) = buffer[consumed..].windows(2).position(|pair| pair == b"\n\n") {
        if end > MAX_FRAME {
            return Err("extension UI feed frame too large".into());
        }
        let next = consumed + end + 2;
        // Decode whole frames: a network chunk can split a UTF-8 code point.
        if let Ok(frame) = std::str::from_utf8(&buffer[consumed..next]) {
            messages.extend(dispatch_frame(frame, tracker));
        }
        consumed = next;
    }
    buffer.drain(..consumed);
    if buffer.len() > MAX_FRAME {
        return Err("extension UI feed frame too large".into());
    }
    Ok(messages)
}

/// One parsed SSE frame; keep-alive comments carry no `data` and yield `None`.
#[derive(Debug, Clone, PartialEq, Eq)]
struct SseFrame {
    event: Option<String>,
    id: Option<u64>,
    data: Value,
}

/// Parses `event:` / `id:` / (possibly multiple) `data:` lines into JSON.
/// Unknown fields, comment lines (`: ...`) and non-numeric ids are ignored;
/// an unparsable id is treated exactly like an old host without `id`.
fn parse_sse_frame(frame: &str) -> Option<SseFrame> {
    let mut event = None;
    let mut id = None;
    let mut data_lines = Vec::new();
    for line in frame.lines() {
        if let Some(value) = line.strip_prefix("data:") {
            data_lines.push(value.trim_start());
        } else if let Some(value) = line.strip_prefix("event:") {
            event = Some(value.trim().to_string());
        } else if let Some(value) = line.strip_prefix("id:") {
            id = value.trim().parse::<u64>().ok().or(id);
        }
    }
    if data_lines.is_empty() {
        return None;
    }
    let data: Value = serde_json::from_str(&data_lines.join("\n")).ok()?;
    Some(SseFrame { event, id, data })
}

/// Legacy helper: just the JSON payload, ignoring `event:` / `id:`.
/// Retained for older callers/tests; the live path needs `parse_sse_frame`
/// so it can see control frames and sequence ids.
#[allow(dead_code)]
fn parse_frame(frame: &str) -> Option<Value> {
    parse_sse_frame(frame).map(|frame| frame.data)
}

/// Pure frame dispatcher: returns the payloads to emit on `UI_EVENT` and
/// advances the tracker's watermark. Control frames never reach the frontend.
fn dispatch_frame(frame: &str, tracker: &mut StreamTracker) -> Vec<Value> {
    parse_sse_frame(frame).map_or_else(Vec::new, |frame| apply_frame(frame, tracker))
}

fn apply_frame(frame: SseFrame, tracker: &mut StreamTracker) -> Vec<Value> {
    match frame_kind(&frame) {
        Some(kind) if kind == STREAM_HEARTBEAT_EVENT => {
            // HeartbeatPayload, or a partial old-style `{seq, ts}` payload.
            let heartbeat = serde_json::from_value::<HeartbeatPayload>(frame.data.clone())
                .ok()
                .or_else(|| {
                    frame_seq(&frame).map(|seq| HeartbeatPayload {
                        seq,
                        ts: frame.data.get("ts").and_then(Value::as_u64).unwrap_or(0),
                    })
                });
            if let Some(hb) = heartbeat {
                // Raises last_seq only, never the snapshot floor: a heartbeat
                // is not a snapshot and must not swallow queued business frames.
                let _ = tracker.heartbeat(hb.seq, hb.ts);
            }
            Vec::new()
        }
        Some(kind) if kind == STREAM_MISSED_EVENT => {
            let missed = serde_json::from_value::<MissedPayload>(frame.data.clone()).ok();
            let snapshot_seq = missed
                .as_ref()
                .map(|m| m.snapshot_seq)
                .or_else(|| frame.data.get("snapshot_seq").and_then(Value::as_u64))
                .or(frame.id);
            if let Some(seq) = snapshot_seq {
                tracker.on_snapshot(seq);
            }
            // Replay the authoritative badge snapshot so a lagged rail cannot
            // keep a stale count. Missing `type` defaults to `badge`.
            let snapshot = &frame.data["snapshot"];
            let mut replay: Vec<Value> = snapshot.get("badges")
                .and_then(Value::as_array)
                .map(|badges| {
                    badges
                        .iter()
                        .filter_map(|badge| {
                            let mut badge = badge.as_object()?.clone();
                            badge
                                .entry("type".to_string())
                                .or_insert_with(|| Value::String("badge".into()));
                            Some(Value::Object(badge))
                        })
                        .collect()
                })
                .unwrap_or_default();
            if let Some(unread) = snapshot["notification_unread"].as_object() {
                replay.push(serde_json::json!({
                    "type":"bot-notifications-snapshot","extension":"kode","unread_by_bot":unread
                }));
            }
            replay
        }
        _ => {
            // Canonical `id: <seq>` first, then the `data.seq` copy. No seq at
            // all means an old host: always deliver, never filter.
            if let Some(seq) = frame_seq(&frame) {
                if !tracker.should_deliver(seq) {
                    return Vec::new();
                }
            }
            vec![frame.data]
        }
    }
}

fn frame_kind(frame: &SseFrame) -> Option<&str> {
    frame
        .event
        .as_deref()
        .or_else(|| frame.data.get("type").and_then(Value::as_str))
}

fn frame_seq(frame: &SseFrame) -> Option<u64> {
    frame
        .id
        .or_else(|| frame.data.get("seq").and_then(Value::as_u64))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn badge(seq: u64, count: u32) -> String {
        format!(
            "id: {seq}\nevent: badge\ndata: {{\"type\":\"badge\",\"extension\":\"kode\",\"panel\":\"team\",\"count\":{count},\"seq\":{seq},\"ts\":1234}}\n\n"
        )
    }

    #[test]
    fn frames_yield_their_json_and_comments_yield_nothing() {
        assert_eq!(parse_frame(": keep-alive\n\n"), None);
        assert_eq!(
            parse_frame("data: {\"type\":\"badge\",\"count\":2}\n\n").unwrap()["count"],
            2
        );
        assert_eq!(parse_frame("data: not json\n\n"), None);
    }

    #[test]
    fn chunked_unicode_and_duplicate_notices_preserve_the_live_payload() {
        let feed = "data: {\"type\":\"notify\",\"extension\":\"kode\",\"bot\":\"kit\",\"notification_id\":\"notice_1\",\"title\":\"伙伴\",\"body\":\"Message\"}\n\n";
        let cut = feed.find('伙').unwrap() + 1;
        let (first, last) = feed.as_bytes().split_at(cut);
        let mut tracker = StreamTracker::new(0);
        let mut buffer = Vec::new();
        assert!(dispatch_chunk(&mut buffer, first, &mut tracker).unwrap().is_empty());
        let messages = dispatch_chunk(&mut buffer, last, &mut tracker).unwrap();
        assert!(buffer.is_empty());
        assert_eq!(messages[0]["title"], "伙伴");
        let mut notices = SeenNotices::default();
        assert!(notices.should_forward(&messages[0]));
        assert!(!notices.should_forward(&messages[0]));
        assert!(notices.should_forward(&json!({"type":"bot-notifications-updated","extension":"kode","bot":"kit","notification_unread":2})));
    }

    #[test]
    fn missed_recovers_unread_counts_without_replaying_native_toasts() {
        let frame = "event: stream.missed\nid: 9\ndata: {\"snapshot_seq\":9,\"snapshot\":{\"notification_unread\":{\"kit\":3}}}\n\n";
        assert_eq!(
            dispatch_frame(frame, &mut StreamTracker::new(0)),
            vec![json!({"type":"bot-notifications-snapshot","extension":"kode","unread_by_bot":{"kit":3}})]
        );
    }

    #[test]
    fn sse_frames_carry_event_id_and_multiline_data() {
        let frame = ": comment\nid: 42\nevent: stream.missed\ndata: {\"seq\": 42,\ndata: \"reason\": \"broadcast_lagged\"}\nretry: 100\n\n";
        assert_eq!(
            parse_sse_frame(frame),
            Some(SseFrame {
                event: Some("stream.missed".into()),
                id: Some(42),
                data: json!({"seq": 42, "reason": "broadcast_lagged"}),
            })
        );
        assert_eq!(parse_sse_frame(": keep-alive\n\n"), None);
        assert_eq!(parse_sse_frame("event: badge\ndata: nope\n\n"), None);
        // A non-numeric id degrades to "no seq" (old-host compatibility).
        assert_eq!(
            parse_sse_frame("id: last\ndata: {\"type\":\"badge\"}\n\n")
                .unwrap()
                .id,
            None
        );
        assert_eq!(
            parse_frame("id: 7\nevent: badge\ndata: {\"type\":\"badge\"}\n\n"),
            Some(json!({"type":"badge"}))
        );
    }

    #[test]
    fn heartbeat_is_consumed_without_emitting_and_advances_the_watermark() {
        let mut tracker = StreamTracker::new(0);
        assert!(dispatch_frame(
            "event: stream.heartbeat\nid: 9\ndata: {\"seq\":9,\"ts\":1234}\n\n",
            &mut tracker
        )
        .is_empty());
        assert_eq!(tracker.last_seq(), 9);
        // Heartbeat does not raise the snapshot floor: seq 8 is still deliverable.
        assert_eq!(
            dispatch_frame(&badge(8, 3), &mut tracker),
            vec![
                json!({"type":"badge","extension":"kode","panel":"team","count":3,"seq":8,"ts":1234})
            ]
        );
    }

    #[test]
    fn missed_replays_badges_and_filters_stale_frames() {
        let mut tracker = StreamTracker::new(2);
        let missed = "event: stream.missed\nid: 20\ndata: {\"missed_count\":12,\"snapshot_seq\":20,\"reason\":\"broadcast_lagged\",\"snapshot\":{\"badges\":[{\"type\":\"badge\",\"extension\":\"kode\",\"panel\":\"team\",\"count\":7},{\"extension\":\"dsh\",\"panel\":\"bots\",\"count\":1}]}}\n\n";
        let replay = dispatch_frame(missed, &mut tracker);
        assert_eq!(replay.len(), 2);
        assert_eq!(replay[0]["count"], 7);
        assert_eq!(replay[1]["type"], "badge");
        assert_eq!(replay[1]["panel"], "bots");
        // Frames at or below the snapshot floor are stale; above it is live.
        assert!(dispatch_frame(&badge(20, 9), &mut tracker).is_empty());
        assert!(dispatch_frame(&badge(15, 9), &mut tracker).is_empty());
        assert_eq!(dispatch_frame(&badge(21, 10), &mut tracker).len(), 1);
        // A `data.seq`-only frame is filtered by the same floor.
        assert!(dispatch_frame(
            "event: badge\ndata: {\"type\":\"badge\",\"seq\":19}\n\n",
            &mut tracker
        )
        .is_empty());
    }

    #[test]
    fn old_host_frames_without_seq_are_never_filtered() {
        let mut tracker = StreamTracker::new(100);
        let old_badge =
            "data: {\"type\":\"badge\",\"extension\":\"kode\",\"panel\":\"team\",\"count\":4}\n\n";
        assert_eq!(
            dispatch_frame(old_badge, &mut tracker),
            vec![json!({"type":"badge","extension":"kode","panel":"team","count":4})]
        );
        // Even after a snapshot raised the floor, a seq-less frame passes.
        dispatch_frame("event: stream.missed\ndata: {\"missed_count\":1,\"snapshot_seq\":200,\"reason\":\"broadcast_lagged\"}\n\n", &mut tracker);
        assert_eq!(dispatch_frame(old_badge, &mut tracker).len(), 1);
        assert_eq!(dispatch_frame(": keep-alive\n\n", &mut tracker).len(), 0);
        assert_eq!(
            dispatch_frame("event: badge\ndata: not json\n\n", &mut tracker).len(),
            0
        );
    }

    #[test]
    fn a_full_stream_sequence_keeps_every_legitimate_event() {
        let mut tracker = StreamTracker::new(0);
        assert_eq!(dispatch_frame(&badge(1, 1), &mut tracker).len(), 1);
        assert!(dispatch_frame(
            "event: stream.heartbeat\ndata: {\"seq\":2,\"ts\":10}\n\n",
            &mut tracker
        )
        .is_empty());
        // A heartbeat raises last_seq only, so it must not swallow a queued frame.
        assert_eq!(dispatch_frame(&badge(1, 1), &mut tracker).len(), 1);
        let missed = "event: stream.missed\ndata: {\"missed_count\":48,\"snapshot_seq\":50,\"reason\":\"broadcast_lagged\",\"snapshot\":{\"badges\":[{\"type\":\"badge\",\"extension\":\"kode\",\"panel\":\"team\",\"count\":5}]}}\n\n";
        assert_eq!(dispatch_frame(missed, &mut tracker).len(), 1);
        assert!(dispatch_frame(&badge(49, 6), &mut tracker).is_empty());
        assert_eq!(dispatch_frame(&badge(51, 8), &mut tracker).len(), 1);
        assert_eq!(
            dispatch_frame(
                "data: {\"type\":\"notify\",\"title\":\"hi\"}\n\n",
                &mut tracker
            )
            .len(),
            1
        );
    }
}
