//! Remote closure of a bot task: incrementally pull a node session's semantic
//! history with `after_seq`, classify the four events a partner must act on,
//! fold them into the task board and wake the bot's main conversation.
//!
//! Sequence-first (see `CODEBUDDY.md` §JSON 协议栈): the watermark in
//! `payload["remote_cursor_seq"]` is monotonic and passed as `after_seq`.
//! Hosts that still answer without `seq` are handled by a timestamp +
//! fingerprint dedupe ledger, and that branch is observable via
//! `legacy_fallback = "remote_watch.timestamp_cursor"` so it can be retired.
use super::{attention, store::TaskRecord, tasks};
use crate::messaging::Hub;
use serde_json::{json, Value};
use std::{sync::Arc, time::Duration};

const HISTORY_TIMEOUT: Duration = Duration::from_secs(6);
const HISTORY_LIMIT: u32 = 200;
const MAX_REPORTED: usize = 32;
const MAX_REPORTS_PER_TICK: usize = 3;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum RemoteEvent {
    AskUserQuestion,
    PlanProposed,
    TurnFinished,
    Exited,
}

impl RemoteEvent {
    pub(super) fn as_str(self) -> &'static str {
        match self {
            Self::AskUserQuestion => "ask_user_question",
            Self::PlanProposed => "plan_proposed",
            Self::TurnFinished => "session.turn_finished",
            Self::Exited => "exited",
        }
    }
}

/// History envelopes come in two shapes: native `EventEnvelope` (`type` +
/// `payload`) and cloud semantic rows whose event name sits in
/// `payload["type"]`. Both are understood; everything else is ignored.
pub(super) fn classify_event(event: &Value) -> Option<RemoteEvent> {
    let names = [
        event["type"].as_str(),
        event["payload"]["type"].as_str(),
        event["kind"].as_str(),
    ];
    for name in names.into_iter().flatten() {
        let found = match name {
            "ask_user_question" | "AskUserQuestion" => Some(RemoteEvent::AskUserQuestion),
            "plan_proposed" | "ExitPlanMode" | "session.plan_proposed" => Some(RemoteEvent::PlanProposed),
            "session.turn_finished" | "session.turn_completed" | "turn_finished" => Some(RemoteEvent::TurnFinished),
            "session.exited" | "exited" => Some(RemoteEvent::Exited),
            _ => None,
        };
        if found.is_some() {
            return found;
        }
    }
    // `session.status` is how a runtime-backed host publishes an exit.
    if event["payload"]["status"] == "exited" || event["status"] == "exited" {
        return Some(RemoteEvent::Exited);
    }
    if event["type"] == "session.awaiting" || event["payload"]["type"] == "session.awaiting" {
        return if event["payload"]["kind"] == "plan" || event["kind"] == "plan" {
            Some(RemoteEvent::PlanProposed)
        } else {
            Some(RemoteEvent::AskUserQuestion)
        };
    }
    None
}

fn event_seq(event: &Value) -> Option<u64> {
    event["seq"]
        .as_u64()
        .or_else(|| event["payload"]["seq"].as_u64())
        .or_else(|| event["upstream_seq"].as_u64())
}

fn event_ts(event: &Value) -> u64 {
    event["ts"].as_u64().or_else(|| event["payload"]["ts"].as_u64()).unwrap_or(0)
}

/// Monotone `after_seq` watermark. `cursor_seq` from the host wins; only hosts
/// without it fall back to `latest_seq`. Never moves backwards.
pub(super) fn next_cursor(current: u64, history: &Value) -> u64 {
    let events = history["events"].as_array().cloned().unwrap_or_default();
    let mut next = events.iter().filter_map(event_seq).fold(current, u64::max);
    let watermark = history["cursor_seq"].as_u64().or_else(|| history["latest_seq"].as_u64());
    if let Some(seq) = watermark {
        next = next.max(seq);
    }
    if watermark.is_none() && !events.is_empty() && events.iter().all(|e| event_seq(e).is_none()) {
        tracing::debug!(
            legacy_fallback = "remote_watch.timestamp_cursor",
            events = events.len(),
            "remote host has no seq; using timestamp dedupe cursor"
        );
    }
    next
}

fn event_key(event: &Value, kind: RemoteEvent) -> String {
    if let Some(fingerprint) = event["fingerprint"].as_str() {
        return format!("fp:{fingerprint}");
    }
    if let Some(seq) = event_seq(event) {
        return format!("seq:{seq}:{}", kind.as_str());
    }
    format!("ts:{}:{}", event_ts(event), kind.as_str())
}

fn session_title(task: &TaskRecord, sid: &str) -> String {
    task.payload["dispatch"]["session"]["title"]
        .as_str()
        .or_else(|| task.payload["session_title"].as_str())
        .filter(|s| !s.trim().is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| if sid.is_empty() { "执行会话".into() } else { sid.to_owned() })
}

fn summary(event: &Value) -> String {
    let p = &event["payload"];
    ["summary", "question", "text", "plan", "plan_md", "title"]
        .iter()
        .find_map(|k| p[*k].as_str().or_else(|| event[*k].as_str()))
        .or_else(|| p["questions"][0]["question"].as_str())
        .unwrap_or_default()
        .chars()
        .take(1500)
        .collect()
}

/// `(status, reason, message)`: the same Chinese wording `tasks::observe` uses
/// for a local conversation, so local and remote closures read identically.
fn report(kind: RemoteEvent, task: &TaskRecord, event: &Value, title: &str) -> (String, String, String) {
    let said = summary(event);
    let head = format!("【任务 · {}】", task.title);
    match kind {
        RemoteEvent::AskUserQuestion => (
            "waiting".into(),
            format!("「{title}」在等人处理"),
            format!("{head}执行它的会话「{title}」在等人处理：{said}\n能直接回答的，用 kode_sessions_send 回复它；需要用户决定的，用 bot_task_update 把任务标为 needs_user 并说明，再告诉用户（说任务标题/内容，不要直接报 task_id）。"),
        ),
        RemoteEvent::PlanProposed => (
            "waiting".into(),
            format!("「{title}」提交了一个计划，等你批准"),
            format!("{head}执行它的会话「{title}」提交了一个计划：{said}\n能直接决定的，用 kode_node_session_respond（plan_response）回复它；需要用户批准的，用 bot_task_update 把任务标为 needs_user 并说明，再告诉用户（说任务标题/内容，不要直接报 task_id）。"),
        ),
        RemoteEvent::TurnFinished => (
            "in_progress".into(),
            String::new(),
            format!("{head}执行它的会话「{title}」完成了一轮。{}\n请核对：完成了就用 bot_task_update 标为 done 并向用户汇报结论（说任务标题/内容，不要直接报 task_id）；没完成就继续跟进。", if said.is_empty() { String::new() } else { format!("它说：\n{said}\n") }),
        ),
        RemoteEvent::Exited => (
            "waiting".into(),
            format!("「{title}」已结束"),
            format!("{head}执行它的会话「{title}」已经结束。请判断任务是否完成并更新状态；没完成的话重新派发或告诉用户（说任务标题/内容，不要直接报 task_id）。"),
        ),
    }
}

fn string_list(v: &Value) -> Vec<String> {
    v.as_array().into_iter().flatten().filter_map(|s| s.as_str().map(str::to_owned)).collect()
}

fn task_session_id(task: &TaskRecord) -> Option<String> {
    task.session_uuid.clone().filter(|s| !s.is_empty()).or_else(|| {
        let session = &task.payload["dispatch"]["session"];
        ["id", "session_id", "uuid", "session_uuid"]
            .iter()
            .find_map(|k| session[*k].as_str().map(str::to_owned).or_else(|| session[*k].as_u64().map(|n| n.to_string())))
    })
}

/// An `exited` snapshot from `list_node_sessions` closes the loop even when
/// the host's history endpoint has already been trimmed.
async fn exited_snapshot(ctx: &Arc<crate::Ctx>, hub: &Arc<Hub>, node: &str, sid: &str) -> bool {
    let Ok(Ok((_, value))) = tokio::time::timeout(
        HISTORY_TIMEOUT,
        crate::node_directory::list_node_sessions(ctx, Some(hub), node),
    )
    .await
    else {
        return false;
    };
    value["sessions"]
        .as_array()
        .or_else(|| value.as_array())
        .into_iter()
        .flatten()
        .find(|s| {
            s["id"].as_str() == Some(sid)
                || s["id"].as_u64().is_some_and(|n| n.to_string() == sid)
                || s["session_id"].as_str() == Some(sid)
        })
        .is_some_and(|s| s["status"] == "exited")
}

/// Pull every open task's remote session once per watch tick. Errors are
/// debug-only; a later tick retries from the same cursor, so no event is lost.
pub(super) async fn tick(hub: &Arc<Hub>) {
    let Some(ctx) = hub.ctx.upgrade() else { return };
    let Ok(tasks) = tasks::view(hub, None) else {
        tracing::debug!("remote watch tick could not read tasks");
        return;
    };
    for task in tasks
        .into_iter()
        .filter(|t| matches!(t.status.as_str(), "in_progress" | "waiting"))
    {
        let node = task.payload["session_node_id"].as_str().unwrap_or_default().to_owned();
        let Some(sid) = task_session_id(&task) else { continue };
        if node.is_empty() || sid.is_empty() {
            continue;
        }
        let cursor = task.payload["remote_cursor_seq"].as_u64().unwrap_or(0);
        let history = match tokio::time::timeout(
            HISTORY_TIMEOUT,
            crate::node_directory::read_node_session_history(
                &ctx,
                Some(hub),
                &node,
                &sid,
                Some(cursor),
                None,
                Some(HISTORY_LIMIT),
                None,
            ),
        )
        .await
        {
            Ok(Ok((_, value))) => value,
            Ok(Err(error)) => {
                tracing::debug!(%error, task = %task.id, "remote history not read");
                continue;
            }
            Err(_) => {
                tracing::debug!(task = %task.id, "remote history timed out");
                continue;
            }
        };
        let mut events: Vec<Value> = history["events"].as_array().cloned().unwrap_or_default();
        if exited_snapshot(&ctx, hub, &node, &sid).await
            && !events.iter().any(|e| classify_event(e) == Some(RemoteEvent::Exited))
        {
            events.push(json!({"type": "session.exited", "payload": {}, "fingerprint": "status.exited"}));
        }
        let mut reported = string_list(&task.payload["remote_reported"]);
        let cursor_ts = task.payload["remote_cursor_ts"].as_u64().unwrap_or(0);
        let mut reports: Vec<(String, RemoteEvent, Value)> = vec![];
        for event in &events {
            let Some(kind) = classify_event(event) else { continue };
            let key = event_key(event, kind);
            if reported.iter().any(|r| r == &key) {
                continue;
            }
            match event_seq(event) {
                Some(seq) if seq <= cursor => continue,
                None if event_ts(event) <= cursor_ts => continue,
                _ => {}
            }
            reports.push((key, kind, event.clone()));
        }
        let next = next_cursor(cursor, &history);
        let next_ts = events.iter().map(event_ts).fold(cursor_ts, u64::max);
        if reports.is_empty() && next == cursor && next_ts == cursor_ts {
            continue;
        }
        // Payload is persisted before posting: a redelivered history chunk can
        // never report the same event seq twice.
        let mut payload = task.payload.clone();
        if !payload.is_object() {
            payload = json!({});
        }
        payload["remote_cursor_seq"] = json!(next);
        payload["remote_cursor_ts"] = json!(next_ts);
        for (key, _, _) in &reports {
            reported.push(key.clone());
        }
        if reported.len() > MAX_REPORTED {
            reported.drain(..reported.len() - MAX_REPORTED);
        }
        payload["remote_reported"] = json!(reported);
        let title = session_title(&task, &sid);
        let (status, reason) = reports
            .last()
            .map(|(_, kind, event)| {
                let (status, reason, _) = report(*kind, &task, event, &title);
                (status, reason)
            })
            .unwrap_or_else(|| (task.status.clone(), task.reason.clone()));
        let result = tasks::upsert(
            hub,
            tasks::Input {
                id: Some(task.id.clone()),
                status: Some(status),
                reason: Some(reason),
                payload: Some(payload),
                ..Default::default()
            },
        );
        if let Err(e) = result {
            tracing::debug!(error = %e.1, task = %task.id, "remote watch cursor not saved");
            continue;
        }
        for (key, kind, event) in reports.into_iter().take(MAX_REPORTS_PER_TICK) {
            let (_, _, message) = report(kind, &task, &event, &title);
            let notice_key = format!("task.{}.remote.{}", task.id, key.replace([':', '/'], "-"));
            if kind == RemoteEvent::TurnFinished
                && super::relay::post_remote_task_report(hub, &task.bot, &task.id, &message, &notice_key).is_some()
            {
                continue;
            }
            attention::post_to_main(hub, &task.bot, message, notice_key, None);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn task(title: &str) -> TaskRecord {
        serde_json::from_value(json!({
            "id":"task-1","bot":"kit","kind":"task","title":title,"detail":"","status":"in_progress",
            "reason":"","payload":{},"session_id":null,"session_uuid":null,"due":null,
            "nudged":0,"last_activity":0,"created":0,"updated":0,"closed":null
        }))
        .unwrap()
    }

    #[test]
    fn classify_top_level_and_nested_type() {
        assert_eq!(classify_event(&json!({"type":"ask_user_question"})), Some(RemoteEvent::AskUserQuestion));
        assert_eq!(classify_event(&json!({"payload":{"type":"plan_proposed"}})), Some(RemoteEvent::PlanProposed));
        assert_eq!(classify_event(&json!({"type":"session.turn_finished"})), Some(RemoteEvent::TurnFinished));
        assert_eq!(classify_event(&json!({"type":"session.turn_completed"})), Some(RemoteEvent::TurnFinished));
        assert_eq!(classify_event(&json!({"type":"exited"})), Some(RemoteEvent::Exited));
        assert_eq!(classify_event(&json!({"type":"session.exited"})), Some(RemoteEvent::Exited));
        assert_eq!(classify_event(&json!({"type":"session.status","payload":{"status":"exited"}})), Some(RemoteEvent::Exited));
        assert_eq!(classify_event(&json!({"type":"session.awaiting","payload":{"kind":"plan"}})), Some(RemoteEvent::PlanProposed));
        assert_eq!(classify_event(&json!({"type":"pty_bytes"})), None);
        assert_eq!(classify_event(&json!({"payload":{"type":"message"}})), None);
    }

    #[test]
    fn cursor_is_monotonic_and_sequence_first() {
        let history = json!({
            "events":[{"seq":3,"type":"exited"},{"seq":7,"type":"ask_user_question"}],
            "cursor_seq":7,"latest_seq":99
        });
        assert_eq!(next_cursor(0, &history), 7);
        assert_eq!(next_cursor(10, &history), 10);
        assert_eq!(next_cursor(0, &json!({"events":[],"latest_seq":42})), 42);
        assert_eq!(next_cursor(9, &json!({"events":[{"seq":9,"type":"exited"}]})), 9);
        // Old hosts without seq do not fabricate a sequence watermark.
        assert_eq!(next_cursor(5, &json!({"events":[{"type":"exited","ts":123}]})), 5);
    }

    #[test]
    fn event_keys_are_stable_per_seq_and_type() {
        let e = json!({"seq":11,"type":"ask_user_question","payload":{"question":"继续?"}});
        assert_eq!(event_key(&e, RemoteEvent::AskUserQuestion), event_key(&e, RemoteEvent::AskUserQuestion));
        assert_ne!(event_key(&json!({"seq":12,"type":"exited"}), RemoteEvent::Exited), event_key(&e, RemoteEvent::AskUserQuestion));
        assert_eq!(event_seq(&json!({"payload":{"seq":4}})), Some(4));
        assert_eq!(event_ts(&json!({"payload":{"ts":99}})), 99);
    }

    #[test]
    fn reports_use_the_unified_chinese_wording() {
        let task = task("发布");
        let (status, reason, message) = report(RemoteEvent::AskUserQuestion, &task, &json!({"payload":{"question":"继续吗?"}}), "执行会话");
        assert_eq!(status, "waiting");
        assert!(reason.contains("在等人处理"));
        assert!(message.contains("【任务 · 发布】"));
        assert!(message.contains("bot_task_update"));
        assert!(message.contains("继续吗?"));
        assert!(message.contains("不要直接报 task_id"));
        let (status, reason, message) = report(RemoteEvent::PlanProposed, &task, &json!({"payload":{"plan_md":"步骤"}}), "执行会话");
        assert_eq!(status, "waiting");
        assert!(reason.contains("计划"));
        assert!(message.contains("plan_response"));
        assert!(message.contains("不要直接报 task_id"));
        let (status, reason, message) = report(RemoteEvent::TurnFinished, &task, &json!({"payload":{"text":"完成"}}), "执行会话");
        assert_eq!(status, "in_progress");
        assert!(reason.is_empty());
        assert!(message.contains("完成了一轮"));
        assert!(message.contains("不要直接报 task_id"));
        let (status, reason, message) = report(RemoteEvent::Exited, &task, &json!({}), "执行会话");
        assert_eq!(status, "waiting");
        assert!(reason.contains("已结束"));
        assert!(message.contains("重新派发"));
        assert!(message.contains("不要直接报 task_id"));
    }

    #[test]
    fn session_id_and_title_fall_back_to_payload() {
        let mut t = task("x");
        t.payload = json!({"dispatch":{"session":{"id":42,"title":"远端会话"}}});
        assert_eq!(task_session_id(&t).as_deref(), Some("42"));
        assert_eq!(session_title(&t, "42"), "远端会话");
        assert_eq!(string_list(&json!(["a", 1, null])), vec!["a"]);
    }
}
