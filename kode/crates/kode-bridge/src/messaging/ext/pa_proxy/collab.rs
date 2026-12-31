//! Unified 24h PA collaboration trail. Decisions, dispatch, delivery reviews
//! and proactive follow-ups all append one bounded, versioned row here so the
//! PA state, contacts and `/api/v1/activity` read the same evidence.
use super::ledger;
use crate::messaging::Hub;
use kode_relay_protocol::PaCollabEntry;
use serde_json::{json, Value};
use std::collections::BTreeMap;

pub(in crate::messaging) const COLLAB_TTL_MS: u64 = 24 * 60 * 60 * 1000;
const MAX_ROWS: usize = 512;
/// No repeated wake-up for the same task until the partner had time to act.
pub(in crate::messaging) const FOLLOW_UP_COOLDOWN_MS: u64 = 30 * 60 * 1000;

pub(in crate::messaging) fn entry(hub: &Hub, action: &str, task_id: Option<&str>) -> PaCollabEntry {
    let task = task_id.and_then(|id| hub.ext.store.task(id).ok().flatten());
    PaCollabEntry {
        id: format!("collab_{}", uuid::Uuid::new_v4().simple()),
        action: action.into(),
        task_id: task_id.map(str::to_owned),
        request_id: None,
        device_id: task.as_ref().and_then(|t| t.payload["session_node_id"].as_str()).map(str::to_owned),
        session_uuid: task.as_ref().and_then(|t| t.session_uuid.clone()),
        session_id: task
            .as_ref()
            .and_then(|t| t.session_id.map(|id| id.to_string()))
            .or_else(|| task.as_ref().and_then(|t| t.session_uuid.clone())),
        bot_id: task.as_ref().map(|t| t.bot.clone()),
        dispatch_id: None,
        summary: task.as_ref().map(|t| t.title.clone()).unwrap_or_default(),
        status: task.as_ref().map(|t| t.status.clone()),
        timestamp_ms: crate::now_ms(),
    }
}

/// Append one immutable trail row. Returns the row so callers can enrich it
/// before recording; that keeps the write as a single serialized transaction.
pub(in crate::messaging) fn record(hub: &Hub, row: PaCollabEntry) {
    let mut row = row;
    if hub.is_local_node(row.device_id.as_deref()) {
        if let (Some(ctx), Some(key)) = (hub.ctx.upgrade(), row.session_id.as_deref()) {
            if let Some(id) = key.parse().ok().or_else(|| ctx.runtimes.resolve_any("", key, &[])) {
                row.session_uuid = crate::messaging::pa_local::canonical_uuid(&ctx, id, row.session_uuid.as_deref());
            }
        }
    }
    let now = crate::now_ms();
    let _ = ledger::change(hub, |state| {
        state
            .collab
            .retain(|old| now.saturating_sub(old.timestamp_ms) < COLLAB_TTL_MS);
        if state
            .collab
            .iter()
            .any(|old| old.id == row.id
                || old.action == row.action
                    && old.task_id == row.task_id
                    && old.status == row.status
                    && old.dispatch_id == row.dispatch_id
                    && old.timestamp_ms == row.timestamp_ms)
        {
            return Ok(());
        }
        if state.collab.len() >= MAX_ROWS {
            state.collab.remove(0);
        }
        state.collab.push(row);
        Ok(())
    });
}

/// Rows of the last 24h, newest first. Read-only: never writes on a GET path.
pub(in crate::messaging) fn recent(hub: &Hub) -> Vec<PaCollabEntry> {
    let now = crate::now_ms();
    let mut rows: Vec<_> = ledger::read(hub)
        .map(|state| state.collab)
        .unwrap_or_default()
        .into_iter()
        .filter(|row| now.saturating_sub(row.timestamp_ms) < COLLAB_TTL_MS)
        .collect();
    // The ledger is append-only; reversing first makes equal-millisecond rows
    // display newest-first without a random uuid tie-break.
    rows.reverse();
    rows.sort_by(|a, b| b.timestamp_ms.cmp(&a.timestamp_ms));
    rows
}

/// Counts by action for the owner's 24h timeline.
pub(in crate::messaging) fn stats(hub: &Hub) -> Value {
    let mut counts = BTreeMap::<String, u64>::new();
    let rows = recent(hub);
    for row in &rows {
        *counts.entry(row.action.clone()).or_default() += 1;
    }
    json!({"total":rows.len(),"by_action":counts,"since_ms":crate::now_ms().saturating_sub(COLLAB_TTL_MS)})
}

/// Shared UI contract: the same rows feed `recent_collabs` (PA state, device
/// contacts) and `/api/v1/activity`. Newest first, last 24h, at most 50 rows.
pub(in crate::messaging) fn timeline(hub: &Hub) -> Vec<Value> {
    let names: BTreeMap<String, String> = crate::messaging::bots::roster(hub)
        .map(|(_, roster)| {
            roster.bots.iter().map(|bot| (bot.id.clone(), bot.name.clone())).collect()
        })
        .unwrap_or_default();
    recent(hub).into_iter().take(50).map(|row| {
        let kind = match row.action.as_str() {
            "pa_partner_dispatch" => "dispatch",
            "return_to_partner" => "return_to_partner",
            "pa_delivery_review" => "delivery_review",
            action if action.starts_with("proactive_") => "orchestration_nudge",
            _ => "receipt",
        };
        let state = match (kind, row.status.as_deref()) {
            (_, Some("returned" | "return")) => "returned",
            (_, Some("replied" | "completed")) => "replied",
            (_, Some("in_progress")) => "in_progress",
            (_, Some("passed")) => "passed",
            (_, Some("auto_applied" | "approved")) => "approved",
            (_, Some("overridden")) => "overridden",
            (_, Some("failed" | "rejected" | "expired")) => "failed",
            ("orchestration_nudge", _) => "nudged",
            ("delivery_review", Some("decision")) => "in_progress",
            (_, Some("decision")) => "in_progress",
            ("receipt", _) => "approved",
            _ => "in_progress",
        };
        json!({
            "id": row.id, "entity_key": format!("collab:{}", row.id),
            "collab_kind": kind, "action": row.action, "state": state, "status": row.status,
            "bot_id": row.bot_id,
            "bot_name": row.bot_id.as_deref().and_then(|id| names.get(id)).cloned(),
            "device_id": row.device_id.as_deref().unwrap_or(hub.node_id()),
            "session_uuid": row.session_uuid,
            "target_session_uuid": row.session_uuid,
            "mode": if kind == "orchestration_nudge" { "reassign" } else if kind == "dispatch" { "task" } else { "ask" },
            "summary": row.summary,
            "task_title": row.task_id.as_deref().and_then(|id| hub.ext.store.task(id).ok().flatten()).map(|task| task.title),
            "reason": row.summary,
            "target_session_id": row.session_id,
            "session_id": row.session_id,
            "task_id": row.task_id,
            "dispatch_id": row.dispatch_id,
            "request_id": row.request_id,
            "updated_at_ms": row.timestamp_ms,
            "timestamp_ms": row.timestamp_ms,
            "updated_at": row.timestamp_ms,
            "can_override": kind == "receipt",
        })
    }).collect()
}

/// True when PA has already acted on this task inside the debounce window.
pub(in crate::messaging) fn followed_up(hub: &Hub, task_id: &str) -> bool {
    let now = crate::now_ms();
    ledger::read(hub).is_ok_and(|state| {
        state.collab.iter().any(|row| {
            row.task_id.as_deref() == Some(task_id)
                && now.saturating_sub(row.timestamp_ms) < FOLLOW_UP_COOLDOWN_MS
        })
    })
}

/// True when the same kind of follow-up was already sent for this task inside
/// the debounce window. Keyed by action + task, never by LLM output.
pub(in crate::messaging) fn cooling_down(hub: &Hub, action: &str, task_id: &str) -> bool {
    let now = crate::now_ms();
    ledger::read(hub).is_ok_and(|state| {
        state.collab.iter().any(|row| {
            row.action == action
                && row.task_id.as_deref() == Some(task_id)
                && now.saturating_sub(row.timestamp_ms) < FOLLOW_UP_COOLDOWN_MS
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hub(node: &str, root: &std::path::Path) -> std::sync::Arc<Hub> {
        let ctx = crate::build_test_ctx(Default::default(), node.into());
        Hub::open(
            crate::messaging::Config {
                node_id: node.into(), database: root.join("db"), peers: vec![],
            },
            &ctx,
        )
        .unwrap()
    }

    #[tokio::test]
    async fn trail_is_bounded_deduplicated_and_exposes_24h_stats() {
        let tmp = tempfile::tempdir().unwrap();
        let h = hub("collab", tmp.path());
        let mut row = entry(&h, "return_to_partner", Some("task-1"));
        row.request_id = Some("req-1".into());
        row.session_id = Some((1u64 << 40).to_string());
        row.session_uuid = Some("stable".into());
        row.summary = "请补证".into();
        record(&h, row.clone());
        record(&h, row.clone());
        assert_eq!(recent(&h).len(), 1, "a replay must not duplicate a receipt");
        assert_eq!(stats(&h)["total"], 1);
        assert_eq!(stats(&h)["by_action"]["return_to_partner"], 1);
        assert!(cooling_down(&h, "proactive_stalled", "task-1") == false);
        assert!(followed_up(&h, "task-1"), "PA acted on this task");
        assert!(!followed_up(&h, "task-other"));

        let mut patrol = entry(&h, "proactive_stalled", Some("task-1"));
        patrol.timestamp_ms = crate::now_ms();
        record(&h, patrol);
        assert!(cooling_down(&h, "proactive_stalled", "task-1"));
        assert_eq!(recent(&h)[0].action, "proactive_stalled", "newest first");

        // Old rows are dropped on the next append, never on a read path.
        let mut old = entry(&h, "escalate_to_user", Some("task-2"));
        old.timestamp_ms = crate::now_ms().saturating_sub(COLLAB_TTL_MS + 1);
        record(&h, old);
        assert_eq!(recent(&h).len(), 2);
        let fresh = entry(&h, "auto_approve", Some("task-3"));
        record(&h, fresh);
        assert!(recent(&h).iter().all(|row| row.action != "escalate_to_user"));
        let rows = timeline(&h);
        assert_eq!(rows.len(), 3);
        let linked = rows.iter().find(|r| r["id"] == row.id).unwrap();
        assert_eq!(linked["target_session_uuid"], "stable");
        assert_eq!(linked["session_uuid"], "stable");
        assert_eq!(rows[0]["collab_kind"], "receipt");
        assert_eq!(rows[0]["state"], "approved");
        assert!(rows[0]["entity_key"].as_str().unwrap().starts_with("collab:"));
        assert!(rows[0]["can_override"] == true);
        assert!(rows[0]["updated_at_ms"].as_u64().is_some());
        assert!(rows.iter().any(|row| row["collab_kind"] == "orchestration_nudge"
            && row["state"] == "nudged"));
    }
}
