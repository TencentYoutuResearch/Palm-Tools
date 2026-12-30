//! Owner inbox. Derive allowed transitions from current records, never client labels.
use super::{
    ext::{self, tasks, Error},
    pa_home, pa_local,
};
use crate::{now_ms, Ctx};
use axum::{
    extract::{Extension, Path, Query},
    http::StatusCode,
    Json,
};
use serde_json::{json, Value};
use std::sync::Arc;
type Result<T> = std::result::Result<T, Error>;
const DOC: &str = "activity-notifications";
static WRITE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
fn bad() -> Error {
    Error(
        StatusCode::CONFLICT,
        "Unsupported or stale activity action".into(),
    )
}
pub(crate) async fn list(
    Extension(ctx): Extension<Arc<Ctx>>,
    Query(q): Query<Value>,
) -> Result<Json<Value>> {
    run(ctx, false, q).await.map(Json)
}
pub(crate) async fn act(
    Extension(ctx): Extension<Arc<Ctx>>,
    Json(q): Json<Value>,
) -> Result<Json<Value>> {
    run(ctx, true, q).await.map(Json)
}
fn rows(v: &Value) -> impl Iterator<Item = &Value> {
    v.as_array().into_iter().flatten()
}
fn number(v: &Value) -> u64 {
    v.as_u64()
        .or_else(|| v.as_str()?.parse().ok())
        .unwrap_or_default()
}
fn actions(kind: &str) -> &'static [&'static str] {
    match kind {
        "proposal" => &[
            "approve",
            "reject",
            "draft_worktree",
            "trust_category_l3",
            "ignore_demote",
        ],
        "plan" | "workspace" => &["approve", "reject"],
        "outbound" => &["send_outbound", "reject"],
        "receipt" => &["override", "complete"],
        "request" => &["choose"],
        "policy" => &["confirm", "dismiss"],
        "promotion" => &["promote"],
        "task" | "notice" => &["complete"],
        _ => &[],
    }
}
fn item(
    kind: &str,
    id: &str,
    title: &str,
    excerpt: &str,
    time: u64,
    done: bool,
    data: &Value,
) -> Value {
    json!({"entity_key":format!("{kind}:{id}"),"id":id,"kind":kind,"title":title,"excerpt":excerpt,"updated_at":time,"completed":done,"data":data,"actions":if done{&[][..]}else{actions(kind)}})
}
fn field<'a>(v: &'a Value, k: &str) -> &'a str {
    v[k].as_str().unwrap_or_default()
}
async fn snapshot(ctx: &Arc<Ctx>, pa: bool) -> Result<Vec<Value>> {
    let hub = ctx.node_hub.lock().upgrade().ok_or_else(bad)?;
    let mut out = vec![];
    if !pa {
        let ids: Vec<_> = ctx.sessions.lock().keys().copied().collect();
        for id in ids {
            if let Some(e) = crate::pending_interaction(ctx, id) {
                out.push(item(
                    "blocking",
                    &id.to_string(),
                    e.payload["question"].as_str().unwrap_or(&e.r#type),
                    field(&e.payload, "description"),
                    e.ts,
                    false,
                    &e.payload,
                ));
            }
        }
        for t in tasks::view(&hub, None)? {
            if !matches!(t.status.as_str(), "needs_user" | "done" | "cancelled")
                || t.kind == "proposal"
            {
                continue;
            }
            let k = if t.payload["workspace_access"].is_object()
                || t.payload["workspace_access"] == true
            {
                "workspace"
            } else {
                match t.kind.as_str() {
                    "plan" => "plan",
                    "outbound" => "outbound",
                    _ => "task",
                }
            };
            out.push(item(
                k,
                &t.id,
                &t.title,
                if t.reason.is_empty() {
                    &t.detail
                } else {
                    &t.reason
                },
                t.updated,
                t.status != "needs_user",
                &json!(t),
            ));
        }
        let doc = hub.store.document(DOC)?;
        for n in rows(&doc["value"]["notifications"]) {
            let expiry = number(&n["expiresAt"]);
            if number(&n["retractedAt"]) > 0 || expiry > 0 && expiry <= now_ms() {
                continue;
            }
            let read = number(&n["readAt"]);
            out.push(item(
                "notice",
                field(n, "id"),
                field(n, "title"),
                field(n, "body"),
                read.max(number(&n["createdAt"])),
                read > 0,
                n,
            ));
        }
    }
    for p in ext::pa_proposals(&hub, false)? {
        let mut row = item(
            "proposal",
            &p.id,
            p.payload["title"].as_str().unwrap_or(&p.category),
            &p.evidence,
            p.version.max(0) as u64,
            p.status != "pending",
            &json!(p),
        );
        if let Some(key) = p.payload["entity_key"].as_str().filter(|s| !s.is_empty()) {
            row["entity_key"] = json!(key);
        }
        out.push(row);
    }
    let q = pa_home::request(ctx.clone(), "GET", "decisions", json!({})).await?;
    for r in rows(&q["requests"]) {
        let v = &r["review"];
        out.push(item(
            "request",
            field(r, "request_id"),
            field(v, "question"),
            field(v, "reason"),
            number(&r["created_at"]),
            false,
            r,
        ));
    }
    for r in rows(&q["receipts"]) {
        let id = field(r, "receipt_id");
        out.push(item(
            "receipt",
            id,
            field(r, "title"),
            field(r, "reason"),
            number(&r["created_at"]),
            !q["feedback"][id].is_null(),
            r,
        ));
    }
    for r in rows(&q["policies"]) {
        let p = &r["policy"];
        if r["promotable"] == true || p["candidate"] == true {
            out.push(item(
                if r["promotable"] == true {
                    "promotion"
                } else {
                    "policy"
                },
                field(p, "policy_id"),
                field(p, "trigger_condition"),
                field(p, "decision_rule"),
                0,
                false,
                p,
            ));
        }
    }
    out.sort_by_key(|r| {
        (
            r["kind"] != "blocking",
            std::cmp::Reverse(number(&r["updated_at"])),
        )
    });
    let mut seen = std::collections::HashSet::new();
    out.retain(|r| seen.insert(field(r, "entity_key").to_owned()));
    Ok(out)
}
fn page(mut items: Vec<Value>, q: &Value) -> Value {
    let mut counts = [0; 4];
    for r in items.iter().filter(|r| r["completed"] == false) {
        counts[match field(r, "kind") {
            "blocking" => 0,
            "receipt" => 2,
            "notice" | "task" => 3,
            _ => 1,
        }] += 1;
    }
    let done = q["status"] == "completed";
    items.retain(|r| {
        r["completed"] == done
            && (!done || number(&r["updated_at"]) >= now_ms().saturating_sub(86400000))
    });
    let start = number(&q["cursor"]) as usize;
    let limit = match number(&q["limit"]) {
        0 => 50,
        n => n.min(100) as usize,
    };
    let next = (start.saturating_add(limit) < items.len()).then(|| (start + limit).to_string());
    json!({"items":items.into_iter().skip(start).take(limit).collect::<Vec<_>>(),"cursor":next,"summary":{"action_count":counts.iter().sum::<i32>(),"blocking_count":counts[0],"pending_decision_count":counts[1],"l1_receipt_count":counts[2],"reminder_count":counts[3]}})
}
fn transition(row: &Value, a: &str, now: u64) -> Result<()> {
    let k = field(row, "kind");
    if row["completed"] == true {
        if a == "reopen"
            && matches!(k, "notice" | "task")
            && now.saturating_sub(number(&row["updated_at"])) <= 4000
            && (k == "notice" || row["data"]["status"] == "done")
        {
            return Ok(());
        }
    } else if actions(k).contains(&a) {
        return Ok(());
    }
    Err(bad())
}
pub(crate) async fn run(ctx: Arc<Ctx>, write: bool, q: Value) -> Result<Value> {
    if !write {
        return Ok(page(snapshot(&ctx, q["scope"] == "pa").await?, &q));
    }
    let _guard = WRITE.lock().await;
    let all = snapshot(&ctx, false).await?;
    let row = all
        .iter()
        .find(|r| r["entity_key"] == q["entity_key"])
        .ok_or_else(bad)?;
    let id = field(row, "id");
    let k = field(row, "kind");
    let a = field(&q, "action");
    if matches!(k, "task" | "notice")
        && ((a == "complete" && row["completed"] == true && row["data"]["status"] != "cancelled")
            || (a == "reopen" && row["completed"] == false))
    {
        return Ok(json!({"ok":true}));
    }
    transition(row, a, now_ms())?;
    let hub = ctx.node_hub.lock().upgrade().ok_or_else(bad)?;
    match k {
        "notice" => {
            let mut doc = hub.store.document(DOC)?;
            let rev = number(&doc["revision"]);
            let n = doc["value"]["notifications"]
                .as_array_mut()
                .and_then(|ns| ns.iter_mut().find(|n| n["id"] == id))
                .ok_or_else(bad)?;
            if *n != row["data"] {
                return Err(bad());
            }
            n["readAt"] = json!(if a == "complete" { now_ms() } else { 0 });
            hub.store.save_document(DOC, rev, doc["value"].take())?;
        }
        "task" | "plan" | "workspace" | "outbound" => {
            let body = if k == "task" {
                json!({"action":"upsert","task":{"id":id,"status":if a=="complete"{"done"}else{"needs_user"}}})
            } else {
                if a == "send_outbound" {
                    return Err(bad());
                }
                json!({"action":a,"id":id,"note":q["note"].as_str().unwrap_or_default()})
            };
            tasks::apply_change(&hub, serde_json::from_value(body).map_err(|_| bad())?)?;
        }
        "proposal" => {
            let review=serde_json::from_value(json!({"expected_version":row["data"]["version"],"action":match a{"approve"=>"approve_once","reject"=>"ignore_demote",_=>a}})).map_err(|_|bad())?;
            let _ = pa_local::review(Extension(ctx.clone()), Path(id.into()), Json(review)).await?;
        }
        _ => {
            let mut body =
                json!({"action":if a=="complete"{"endorse"}else{a},"note":field(&q,"note")});
            body[match k {
                "request" => "request_id",
                "receipt" => "receipt_id",
                _ => "policy_id",
            }] = json!(id);
            if a == "choose" {
                body["choice"] = q["choice"].clone();
            }
            pa_home::request(ctx.clone(), "POST", "decisions", body).await?;
        }
    }
    ctx.bus.emit(crate::EventEnvelope::new(
        0,
        "activity.updated",
        json!({"entity_key":q["entity_key"]}),
    ));
    Ok(json!({"ok":true}))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn approval_is_never_a_tick() {
        for k in [
            "proposal",
            "plan",
            "workspace",
            "outbound",
            "receipt",
            "blocking",
        ] {
            let r = item(k, "1", "", "", 100, true, &json!({}));
            assert!(transition(&r, "reopen", 101).is_err());
        }
        for (k, a) in [
            ("proposal", "approve"),
            ("plan", "reject"),
            ("receipt", "override"),
            ("task", "complete"),
        ] {
            assert!(transition(&item(k, "1", "", "", 100, false, &Value::Null), a, 101).is_ok());
        }
    }
    #[test]
    fn undo_expires() {
        let r = item("task", "1", "", "", 100, true, &json!({"status":"done"}));
        assert!(transition(&r, "reopen", 4100).is_ok());
        assert!(transition(&r, "reopen", 4101).is_err());
    }
}
