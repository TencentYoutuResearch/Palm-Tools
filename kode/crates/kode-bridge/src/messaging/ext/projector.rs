//! Turns the runtime log's low-level status flips into turn lifecycle events.
//! Pure state machine: the gateway feeds it durable events and persists what
//! it returns.
use crate::EventEnvelope;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::time::{Duration, Instant};

/// Status ticks and jsonl tails both flip Busy→Idle→Busy within one turn;
/// a turn only completes once the session stays idle this long.
pub const COMPLETION_GRACE: Duration = Duration::from_millis(1500);
const SUMMARY_CHARS: usize = 500;

#[derive(Default)]
struct Session {
    turn: Option<String>,
    pending: Option<(Instant, String)>,
}

pub struct Projector {
    grace: Duration,
    sessions: HashMap<u64, Session>,
    exited: HashSet<u64>,
    /// Lifecycle archiving stops the process but must not wake watches.
    lifecycle_exited: HashSet<u64>,
}

pub type Derived = (u64, &'static str, Value);

impl Projector {
    pub fn new(grace: Duration) -> Self {
        Self {
            grace,
            sessions: HashMap::new(),
            exited: HashSet::new(),
            lifecycle_exited: HashSet::new(),
        }
    }

    pub fn feed(&mut self, event: &EventEnvelope, now: Instant) -> Vec<Derived> {
        let id = event.session_id;
        let session = self.sessions.entry(id).or_default();
        let mut out = vec![];
        match event.r#type.as_str() {
            "session.status" => match event.payload["status"].as_str().unwrap_or_default() {
                "busy" => {
                    self.exited.remove(&id);
                    self.lifecycle_exited.remove(&id);
                    if let Some((_, turn)) = session.pending.take() {
                        // Same turn resumed inside the grace window.
                        session.turn = Some(turn);
                    } else if session.turn.is_none() {
                        let turn = format!("{id}:{}", event.ts);
                        out.push((id, "session.turn_started", json!({"turn_id":turn})));
                        session.turn = Some(turn);
                    }
                }
                "idle" | "failed" if event.payload["turn_error"].is_string() && event.payload["restart_interrupted"].is_null() => {
                    let (_, _, mut payload) = interrupted(id, session, event.ts, &event.payload);
                    payload["outcome"] = json!("error");
                    payload["error"] = event.payload["turn_error"].clone();
                    out.push((id, "session.turn_completed", payload));
                }
                "idle" => match event.payload["restart_interrupted"].as_str().filter(|reason| !reason.is_empty()) {
                    Some(_) => out.push(interrupted(id, session, event.ts, &event.payload)),
                    None => {
                        if let Some(turn) = session.turn.take() {
                            session.pending = Some((now + self.grace, turn));
                        }
                    }
                },
                "exited" => out.extend(self.exit(id)),
                _ => {}
            },
            "ask_user_question" | "plan_proposed" => out.push((
                id,
                "session.awaiting",
                json!({
                    "kind": if event.r#type == "plan_proposed" { "plan" } else { "question" },
                    "turn_id": session.turn,
                    "summary": summary(&event.payload),
                }),
            )),
            "interaction.resolved" | "session.attention_cleared" => {
                out.push((
                    id,
                    "session.awaiting_cleared",
                    json!({"turn_id":session.turn}),
                ));
            }
            _ => {}
        }
        out
    }

    /// A lifecycle release stopped this process. Later status/exited events
    /// (bus or runtime log) must not derive `session.exited` for it.
    pub fn suppress_exit(&mut self, id: u64) {
        self.lifecycle_exited.insert(id);
        self.exited.insert(id);
        if let Some(session) = self.sessions.get_mut(&id) {
            session.turn = None;
            session.pending = None;
        }
    }

    /// The session left the runtime: an open turn ends without a final answer.
    pub fn exit(&mut self, id: u64) -> Vec<Derived> {
        if self.lifecycle_exited.contains(&id) || !self.exited.insert(id) {
            return vec![];
        }
        let session = self.sessions.entry(id).or_default();
        let mut out = vec![];
        if let Some(turn) = session
            .turn
            .take()
            .or_else(|| session.pending.take().map(|(_, t)| t))
        {
            out.push((
                id,
                "session.turn_completed",
                json!({"turn_id":turn,"outcome":"exited"}),
            ));
        }
        out.push((id, "session.exited", json!({})));
        out
    }

    /// Turns whose grace window has elapsed: `(session, turn_id)`.
    pub fn due(&mut self, now: Instant) -> Vec<(u64, String)> {
        let mut done = vec![];
        for (id, session) in &mut self.sessions {
            if session.pending.as_ref().is_some_and(|(at, _)| *at <= now) {
                let (_, turn) = session.pending.take().unwrap();
                done.push((*id, turn));
            }
        }
        done.sort();
        done
    }

    pub fn next_deadline(&self) -> Option<Instant> {
        self.sessions
            .values()
            .filter_map(|s| s.pending.as_ref().map(|(at, _)| *at))
            .min()
    }
}

/// A turn the Host reports as cut off ends without a conclusion. The report
/// arrives on the idle that closes it, which is also the first this process
/// may have seen of the turn: its state machine is rebuilt empty on every
/// start, while the Host re-reads its durable log. The turn is then named
/// after that idle, so a replay of the same event derives the same turn.
fn interrupted(id: u64, session: &mut Session, ts: u64, payload: &Value) -> Derived {
    let turn = session
        .turn
        .take()
        .or_else(|| session.pending.take().map(|(_, turn)| turn))
        .unwrap_or_else(|| format!("{id}:{ts}"));
    let mut out = json!({"turn_id":turn,"outcome":"interrupted","reason":payload["restart_interrupted"]});
    if let Some(error) = payload["error"].as_str().filter(|error| !error.is_empty()) {
        out["error"] = json!(error);
    }
    (id, "session.turn_completed", out)
}

fn summary(payload: &Value) -> String {
    let text = ["question", "text", "plan", "title"]
        .iter()
        .find_map(|key| payload[*key].as_str())
        .map(str::to_owned)
        .or_else(|| {
            payload["questions"][0]["question"]
                .as_str()
                .map(str::to_owned)
        })
        .unwrap_or_default();
    text.chars().take(SUMMARY_CHARS).collect()
}

/// The newest finished assistant message, bounded for event payloads.
pub fn final_message(history: &[EventEnvelope], max_chars: usize) -> Value {
    history
        .iter()
        .rev()
        .filter(|e| e.r#type == "message")
        .take_while(|e| e.payload["role"] != "user")
        .find(|e| {
            e.payload["role"] == "assistant"
                && e.payload["streaming"] != true
                && e.payload["text"]
                    .as_str()
                    .is_some_and(|t| !t.trim().is_empty())
        })
        .map(|e| {
            let text = e.payload["text"].as_str().unwrap_or_default();
            let count = text.chars().count();
            json!({
                "id": e.payload["id"],
                "cursor": e.ts,
                "text": text.chars().take(max_chars).collect::<String>(),
                "truncated": count > max_chars,
            })
        })
        .unwrap_or(Value::Null)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn status(id: u64, ts: u64, status: &str) -> EventEnvelope {
        let mut event = EventEnvelope::new(id, "session.status", json!({"status":status}));
        event.ts = ts;
        event
    }

    #[test]
    fn idle_flicker_inside_the_grace_window_stays_one_turn() {
        let mut p = Projector::new(Duration::from_millis(100));
        let t0 = Instant::now();
        let started = p.feed(&status(7, 1, "busy"), t0);
        assert_eq!(started[0].1, "session.turn_started");
        assert!(p.feed(&status(7, 2, "idle"), t0).is_empty());
        assert!(
            p.feed(&status(7, 3, "busy"), t0).is_empty(),
            "resumed turn is not a new turn"
        );
        assert!(p.feed(&status(7, 4, "idle"), t0).is_empty());
        assert!(p.due(t0).is_empty());
        let done = p.due(t0 + Duration::from_millis(150));
        assert_eq!(
            done,
            vec![(7, started[0].2["turn_id"].as_str().unwrap().to_owned())]
        );
        assert!(p.next_deadline().is_none());
        let next = p.feed(&status(7, 5, "busy"), t0 + Duration::from_millis(200));
        assert_eq!(next[0].1, "session.turn_started");
        assert_ne!(next[0].2["turn_id"], started[0].2["turn_id"]);
    }

    #[test]
    fn idle_without_a_known_turn_and_repeated_exit_emit_nothing_extra() {
        let mut p = Projector::new(Duration::ZERO);
        let now = Instant::now();
        assert!(p.feed(&status(1, 1, "idle"), now).is_empty());
        p.feed(&status(1, 2, "busy"), now);
        let exited = p.exit(1);
        assert_eq!(
            exited.iter().map(|e| e.1).collect::<Vec<_>>(),
            ["session.turn_completed", "session.exited"]
        );
        assert_eq!(exited[0].2["outcome"], "exited");
        assert!(p.exit(1).is_empty());
    }

    fn interrupted_idle(id: u64, ts: u64, reason: &str) -> EventEnvelope {
        let mut event = EventEnvelope::new(id, "session.status", json!({"status":"idle","restart_interrupted":reason}));
        event.ts = ts;
        event
    }

    #[test]
    fn a_restart_interrupted_idle_ends_a_turn_this_process_never_saw() {
        // After a restart the state machine is empty and the Host only
        // republishes the log: the turn's start is before the saved cursor.
        let mut p = Projector::new(Duration::from_millis(100));
        let now = Instant::now();
        let event = interrupted_idle(7, 41, "restart");
        let ended = p.feed(&event, now);
        assert_eq!(ended.len(), 1);
        assert_eq!(ended[0].1, "session.turn_completed");
        assert_eq!(ended[0].2, json!({"turn_id":"7:41","outcome":"interrupted","reason":"restart"}));
        assert!(p.due(now).is_empty(), "an interrupted turn never waits for the grace window");
        // The same runtime event fed again (a crash before the cursor was
        // saved) derives the same turn, so a receipt keyed by turn cannot repeat.
        assert_eq!(p.feed(&event, now)[0].2["turn_id"], "7:41");
        // A resumed turn is a new turn and completes normally.
        let resumed = p.feed(&status(7, 50, "busy"), now);
        assert_eq!(resumed[0].1, "session.turn_started");
        assert_ne!(resumed[0].2["turn_id"], "7:41");
    }

    #[test]
    fn a_restart_interrupted_idle_closes_the_known_turn_with_its_reason() {
        let mut p = Projector::new(Duration::from_millis(100));
        let now = Instant::now();
        let started = p.feed(&status(3, 1, "busy"), now);
        let mut event = interrupted_idle(3, 2, "resume_failed");
        event.payload["error"] = json!("no rollout found");
        let ended = p.feed(&event, now);
        assert_eq!(ended[0].2["turn_id"], started[0].2["turn_id"]);
        assert_eq!(ended[0].2["outcome"], "interrupted");
        assert_eq!(ended[0].2["reason"], "resume_failed");
        assert_eq!(ended[0].2["error"], "no rollout found");
        assert!(p.next_deadline().is_none());

        // A turn already waiting out its grace window is the one the report closes.
        p.feed(&status(4, 1, "busy"), now);
        assert!(p.feed(&status(4, 2, "idle"), now).is_empty());
        assert_eq!(p.feed(&interrupted_idle(4, 3, "restart"), now)[0].2["turn_id"], "4:1");
    }

    #[test]
    fn lifecycle_releases_suppress_exits_from_every_source() {
        let mut p = Projector::new(Duration::ZERO);
        let now = Instant::now();
        p.feed(&status(3, 1, "busy"), now);
        p.suppress_exit(3);
        assert!(p.exit(3).is_empty(), "the bus status event derives nothing");
        assert!(p.feed(&status(3, 2, "exited"), now).is_empty(), "the runtime log derives nothing");
        // A different session's real exit is still projected.
        let real = p.exit(4);
        assert_eq!(real.iter().map(|e| e.1).collect::<Vec<_>>(), ["session.exited"]);
    }

    #[test]
    fn resumed_busy_clears_exit_and_lifecycle_suppression_for_subsequent_exit() {
        let mut p = Projector::new(Duration::ZERO);
        let now = Instant::now();
        p.feed(&status(3, 1, "busy"), now);
        p.suppress_exit(3);
        assert!(p.feed(&status(3, 2, "exited"), now).is_empty());
        // A stale idle event before the resumed turn must not undo lifecycle suppression.
        assert!(p.feed(&status(3, 3, "idle"), now).is_empty());
        assert!(p.feed(&status(3, 4, "exited"), now).is_empty());

        let resumed = p.feed(&status(3, 5, "busy"), now);
        assert_eq!(resumed.iter().map(|e| e.1).collect::<Vec<_>>(), ["session.turn_started"]);
        let later_exit = p.feed(&status(3, 6, "exited"), now);
        assert_eq!(
            later_exit.iter().map(|e| e.1).collect::<Vec<_>>(),
            ["session.turn_completed", "session.exited"]
        );
        assert_eq!(later_exit[0].2["outcome"], "exited");

        // Normal exit followed by a resumed busy turn also projects a subsequent exit.
        p.feed(&status(4, 1, "busy"), now);
        assert_eq!(
            p.exit(4).iter().map(|e| e.1).collect::<Vec<_>>(),
            ["session.turn_completed", "session.exited"]
        );
        assert!(p.exit(4).is_empty());
        let resumed_normal = p.feed(&status(4, 2, "busy"), now);
        assert_eq!(resumed_normal.iter().map(|e| e.1).collect::<Vec<_>>(), ["session.turn_started"]);
        let second_exit = p.exit(4);
        assert_eq!(
            second_exit.iter().map(|e| e.1).collect::<Vec<_>>(),
            ["session.turn_completed", "session.exited"]
        );
    }

    #[test]
    fn failed_turn_reports_error_and_never_later_completes_as_idle() {
        let mut projector = Projector::new(Duration::ZERO);
        let now = Instant::now();
        let started = projector.feed(&EventEnvelope::new(1, "session.status", json!({"status":"busy"})), now);
        let failed = projector.feed(&EventEnvelope::new(1, "session.status", json!({"status":"idle","turn_error":"worktree missing"})), now);
        assert_eq!(failed[0].2["turn_id"], started[0].2["turn_id"]);
        assert_eq!(failed[0].2["outcome"], "error");
        assert_eq!(failed[0].2["error"], "worktree missing");
        assert!(projector.due(now).is_empty());
    }

    #[test]
    fn final_message_skips_streaming_and_user_text_and_bounds_length() {
        let history: Vec<_> = [
            json!({"id":"a","role":"assistant","text":"done ✓"}),
            json!({"id":"b","role":"assistant","text":"partial","streaming":true}),
            json!({"id":"c","role":"user","text":"thanks"}),
        ]
        .into_iter()
        .enumerate()
        .map(|(i, p)| {
            let mut e = EventEnvelope::new(1, "message", p);
            e.ts = i as u64 + 1;
            e
        })
        .collect();
        assert!(final_message(&history, 4).is_null());
        let message = final_message(&history[..2], 4);
        assert_eq!(message["id"], "a");
        assert_eq!(message["text"], "done");
        assert_eq!(message["truncated"], true);
        assert!(final_message(&history[1..], 10).is_null());
    }

    #[test]
    fn questions_and_plans_surface_as_awaiting_with_a_bounded_summary() {
        let mut p = Projector::new(Duration::ZERO);
        let long = "q".repeat(SUMMARY_CHARS + 10);
        let event = EventEnvelope::new(
            3,
            "ask_user_question",
            json!({"questions":[{"question":long}]}),
        );
        let out = p.feed(&event, Instant::now());
        assert_eq!(out[0].1, "session.awaiting");
        assert_eq!(out[0].2["kind"], "question");
        assert_eq!(out[0].2["summary"].as_str().unwrap().len(), SUMMARY_CHARS);
    }
}
