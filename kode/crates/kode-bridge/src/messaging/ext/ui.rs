//! Extension → host UI feed: badges and notifications an extension backend
//! raises without a page open (an @mention while the team panel is closed).
//! Hosts (Kode GUI) follow it as admin over SSE; the latest badge per panel
//! is replayed to every new follower.
//!
//! Every frame carries a monotonic `seq`/`ts` and an SSE `id`/`event`, so the
//! feed uses the same `stream.missed` / `stream.heartbeat` flow control as the
//! other `kode.json/v1` streams. Legacy hosts still parse only `data` JSON.
use super::{caller, Error, Result};
use crate::messaging::{model::valid_id, Hub};
use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    response::sse::{Event as SseEvent, KeepAlive, Sse},
    Json,
};
use futures_util::Stream;
use kode_protocol::{StreamTracker, STREAM_HEARTBEAT_EVENT, STREAM_MISSED_EVENT};
use parking_lot::Mutex;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, VecDeque},
    convert::Infallible,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
    time::Duration,
};

const FEED_CAPACITY: usize = 64;

pub struct Feed {
    sender: tokio::sync::broadcast::Sender<Value>,
    badges: Mutex<BTreeMap<(String, String), u32>>,
    /// Monotonic semantic sequence for every frame going through `publish`.
    seq: AtomicU64,
    /// Heartbeat period in milliseconds; tests can shorten it.
    heartbeat_ms: AtomicU64,
}

impl Default for Feed {
    fn default() -> Self {
        Self {
            sender: tokio::sync::broadcast::channel(FEED_CAPACITY).0,
            badges: Mutex::default(),
            seq: AtomicU64::new(0),
            heartbeat_ms: AtomicU64::new(Self::HEARTBEAT_INTERVAL.as_millis() as u64),
        }
    }
}

impl Feed {
    /// Canonical heartbeat period for the host UI feed.
    pub const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(15);

    fn heartbeat_interval(&self) -> Duration {
        Duration::from_millis(self.heartbeat_ms.load(Ordering::Relaxed).max(1))
    }

    #[cfg(test)]
    pub(super) fn set_heartbeat_interval(&self, interval: Duration) {
        self.heartbeat_ms.store(interval.as_millis().max(1) as u64, Ordering::Relaxed);
    }

    fn watermark(&self) -> u64 {
        self.seq.load(Ordering::Relaxed)
    }

    /// Assigns the feed's semantic seq/ts and broadcasts the business JSON.
    /// All producers (badges, notifications, Kode's own notices) go through here.
    fn publish(&self, mut message: Value) {
        let seq = self.seq.fetch_add(1, Ordering::Relaxed) + 1;
        if let Some(obj) = message.as_object_mut() {
            obj.insert("seq".into(), json!(seq));
            obj.insert("ts".into(), json!(crate::now_ms()));
        }
        let _ = self.sender.send(message);
    }

    /// Kode's own notifications (bot runs) ride the same feed as extension `kode`.
    pub(super) fn send(&self, message: Value) {
        self.publish(message);
    }

    /// Full current badge state, reused for SSE replay and `stream.missed` snapshots.
    pub(super) fn badge_snapshot(&self) -> Vec<Value> {
        self.badges
            .lock()
            .iter()
            .map(|((extension, panel), count)| json!({"type":"badge","extension":extension,"panel":panel,"count":count}))
            .collect()
    }

    #[cfg(test)]
    pub(super) fn subscribe(&self) -> tokio::sync::broadcast::Receiver<Value> {
        self.sender.subscribe()
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Badge {
    panel: String,
    count: u32,
}
pub(super) async fn badge(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(req): Json<Badge>) -> Result<Json<Value>> {
    let caller = caller(&hub, &h)?;
    caller.require("ui.notify")?;
    if !valid_id(&req.panel) {
        return Err(Error(StatusCode::BAD_REQUEST, "invalid panel id".into()));
    }
    let count = req.count.min(9999);
    let feed = &hub.ext.ui;
    let key = (caller.extension.clone(), req.panel.clone());
    if feed.badges.lock().insert(key, count) != Some(count) {
        feed.publish(json!({"type":"badge","extension":caller.extension,"panel":req.panel,"count":count}));
    }
    Ok(Json(json!({"ok":true})))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Notify {
    title: String,
    #[serde(default)]
    body: String,
    #[serde(default)]
    severity: Option<String>,
    /// Panel to open when the user clicks the notification.
    #[serde(default)]
    panel: Option<String>,
}
pub(super) async fn notify(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(req): Json<Notify>) -> Result<Json<Value>> {
    let caller = caller(&hub, &h)?;
    caller.require("ui.notify")?;
    let severity = req.severity.as_deref().filter(|s| matches!(*s, "info" | "success" | "warning" | "error")).unwrap_or("info");
    if req.title.trim().is_empty() || req.panel.as_deref().is_some_and(|p| !valid_id(p)) {
        return Err(Error(StatusCode::BAD_REQUEST, "a title is required; panel must be a panel id".into()));
    }
    let title: String = req.title.chars().take(120).collect();
    let body: String = req.body.chars().take(500).collect();
    hub.ext.ui.publish(json!({"type":"notify","extension":caller.extension,"title":title,"body":body,"severity":severity,"panel":req.panel}));
    Ok(Json(json!({"ok":true})))
}

struct StreamState {
    hub: Arc<Hub>,
    receiver: tokio::sync::broadcast::Receiver<Value>,
    tracker: StreamTracker,
    replay: VecDeque<SseEvent>,
    heartbeat: tokio::time::Interval,
}

/// Replay badges first, then follow the live feed with canonical stream control.
/// `id` is the frame's semantic seq; the SSE `event` is the business `type`.
pub(super) async fn stream(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
) -> Result<Sse<impl Stream<Item = std::result::Result<SseEvent, Infallible>>>> {
    super::admin(&hub, &h)?;
    let feed = &hub.ext.ui;
    // Subscribe before taking the snapshot so no change falls between them.
    let receiver = feed.sender.subscribe();
    let snapshot_seq = feed.watermark();
    let mut replay: VecDeque<SseEvent> = feed
        .badge_snapshot()
        .into_iter()
        .map(|message| SseEvent::default().id(snapshot_seq.to_string()).event("badge").data(message.to_string()))
        .collect();
    if let Ok(unread) = super::attention::unread(&hub) {
        let message = json!({"type":"bot-notifications-snapshot","extension":"kode","unread_by_bot":unread});
        replay.push_back(SseEvent::default().event("bot-notifications-snapshot").data(message.to_string()));
    }
    let mut heartbeat = tokio::time::interval(feed.heartbeat_interval());
    heartbeat.tick().await; // the first interval tick is immediate
    let state = StreamState { hub, receiver, tracker: StreamTracker::new(snapshot_seq), replay, heartbeat };
    let events = futures_util::stream::unfold(state, |mut state| async move {
        loop {
            if let Some(sse) = state.replay.pop_front() {
                return Some((Ok(sse), state));
            }
            tokio::select! {
                received = state.receiver.recv() => match received {
                    Ok(message) => {
                        let seq = message["seq"].as_u64().unwrap_or(0);
                        // A late frame at or below the snapshot floor is stale.
                        if !state.tracker.should_deliver(seq) {
                            continue;
                        }
                        let event = message["type"].as_str().unwrap_or("badge").to_owned();
                        let sse = SseEvent::default().id(seq.to_string()).event(event).data(message.to_string());
                        return Some((Ok(sse), state));
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(skipped)) => {
                        let feed = &state.hub.ext.ui;
                        let snapshot_seq = feed.watermark();
                        let missed = state.tracker.on_lagged(
                            skipped,
                            snapshot_seq,
                            "broadcast_lagged",
                            None,
                            Some(json!({
                                "badges": feed.badge_snapshot(),
                                "notification_unread": super::attention::unread(&state.hub).ok(),
                            })),
                        );
                        let sse = SseEvent::default()
                            .id(snapshot_seq.to_string())
                            .event(STREAM_MISSED_EVENT)
                            .json_data(&missed)
                            .unwrap_or_else(|_| SseEvent::default().comment(STREAM_MISSED_EVENT));
                        return Some((Ok(sse), state));
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => return None,
                },
                _ = state.heartbeat.tick() => {
                    let feed = &state.hub.ext.ui;
                    let hb = state.tracker.heartbeat(feed.watermark(), crate::now_ms());
                    let sse = SseEvent::default()
                        .id(hb.seq.to_string())
                        .event(STREAM_HEARTBEAT_EVENT)
                        .json_data(&hb)
                        .unwrap_or_else(|_| SseEvent::default().comment(STREAM_HEARTBEAT_EVENT));
                    return Some((Ok(sse), state));
                }
            }
        }
    });
    Ok(Sse::new(events).keep_alive(KeepAlive::new().interval(Feed::HEARTBEAT_INTERVAL)))
}
