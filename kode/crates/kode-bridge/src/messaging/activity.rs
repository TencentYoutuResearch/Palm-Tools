//! Owner inbox. Derive allowed transitions from current records, never client labels.
use super::{
    ext::{tasks, Error},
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
        "promotion" => &["promote","keep_review"],
        "task" | "notice" | "watch" => &["complete"],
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
    let history = hub.ext.store.state("activity:history")?.unwrap_or_default();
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
        for run in hub.ext.store.runs(None, 50)? {
            let Some(finished) = run.finished else {
                continue;
            };
            out.push(item(
                "watch",
                &run.id,
                &run.watch_id,
                run.error.as_deref().unwrap_or(&run.summary),
                finished,
                run.seen,
                &json!(run),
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
    let query = serde_json::from_value(json!({"status":"all"})).map_err(|_| bad())?;
    let Json(proposals) = pa_local::proposals(Extension(ctx.clone()), Query(query)).await?;
    for value in rows(&proposals["proposals"]) {
        let p: kode_relay_protocol::PaGlobalProposal =
            serde_json::from_value(value.clone()).map_err(|_| bad())?;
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
            number(&r["version"]),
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
            number(&r["timestamp_ms"]),
            !q["feedback"][id].is_null(),
            r,
        ));
    }
    let start = out.len();
    append_collabs(&mut out, &q);
    for card in &mut out[start..] {
        let data = &card["data"];
        let task_title = data["task_id"].as_str()
            .and_then(|id| hub.ext.store.task(id).ok().flatten())
            .map(|task| task.title)
            .filter(|title| !title.trim().is_empty());
        let title = task_title.or_else(|| {
            let id = data["target_session_id"].as_str().or_else(|| data["session_id"].as_str())?;
            let sessions = ctx.sessions.lock();
            let session = id.parse().ok().and_then(|key| sessions.get(&key))
                .or_else(|| sessions.values().find(|s| s.session_id.as_deref() == Some(id)))?;
            Some(session.state.title.clone())
        });
        card["title"] = json!(title.unwrap_or_default());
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
    for record in rows(&history) {
        let saved = &record["item"];
        if pa
            && !matches!(
                field(saved, "kind"),
                "proposal" | "request" | "policy" | "promotion" | "receipt" | "collab"
            )
        {
            continue;
        }
        if let Some(current) = out
            .iter_mut()
            .find(|r| r["entity_key"] == saved["entity_key"])
        {
            if current["completed"] == true && current["updated_at"] == record["source_time"] {
                current["updated_at"] = saved["updated_at"].clone();
            }
        } else if matches!(field(saved, "kind"), "request" | "policy" | "promotion") {
            out.push(saved.clone());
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
    for card in &mut out {
        let blocking = card["kind"] == "blocking";
        let id = card["id"].clone();
        let data = &mut card["data"];
        if ![&data["device_id"], &data["session_node_id"], &data["payload"]["session_node_id"]]
            .iter().all(|node| hub.is_local_node(node.as_str())) {
            continue;
        }
        for (key, uuid) in [("session_id", "session_uuid"), ("target_session_id", "target_session_uuid")] {
            let raw = if blocking && key == "session_id" { &id } else { &data[key] };
            if data.is_object() {
                if let Some(value) = raw.as_u64().or_else(|| raw.as_str()?.parse().ok())
                    .and_then(|id| pa_local::canonical_uuid(ctx, id, data[uuid].as_str())) {
                    data[uuid] = json!(value);
                }
            }
        }
    }
    Ok(out)
}
fn append_collabs(out: &mut Vec<Value>, q: &Value) {
    let current = q["recent_collabs"].is_array();
    let (key, action, stamp) = if current {
        ("recent_collabs", "collab_kind", "updated_at_ms")
    } else {
        ("collab", "action", "timestamp_ms")
    };
    // Never append the legacy list to a bounded timeline, even an empty one.
    for r in rows(&q[key]).take(50) {
        out.push(item(
            "collab",
            field(r, "id"),
            field(r, action),
            field(r, "summary"),
            number(&r[stamp]),
            true,
            r,
        ));
    }
}

#[test]
fn collaboration_history_is_bounded_and_never_pending() {
    let legacy = json!([{"id":"old","timestamp_ms":now_ms()}]);
    let mut items = vec![];
    append_collabs(&mut items, &json!({"recent_collabs":[],"collab":legacy}));
    assert!(items.is_empty());
    let rows: Vec<_> = (0..51)
        .map(|i| json!({"id":i.to_string(),"updated_at_ms":now_ms(),"collab_kind":"dispatch"}))
        .collect();
    append_collabs(&mut items, &json!({"recent_collabs":rows,"collab":legacy}));
    assert_eq!(items.len(), 50);
    assert_eq!(items[0]["entity_key"], "collab:0");
    let result = page(items, &json!({"status":"completed"}));
    assert_eq!(result["summary"]["action_count"], 0);
    assert_eq!(result["items"].as_array().unwrap().len(), 50);
    let mut fallback = vec![];
    append_collabs(&mut fallback, &json!({"collab":legacy}));
    assert_eq!(fallback[0]["entity_key"], "collab:old");
}

fn page(mut items: Vec<Value>, q: &Value) -> Value {
    let mut counts = [0; 4];
    let mut collab = std::collections::BTreeMap::<String, i32>::new();
    for r in &items {
        if field(r, "kind") == "collab" {
            *collab.entry(field(&r["data"], "action").to_owned()).or_default() += 1;
        }
    }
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
    json!({"items":items.into_iter().skip(start).take(limit).collect::<Vec<_>>(),"cursor":next,
        "summary":{"action_count":counts.iter().sum::<i32>(),"blocking_count":counts[0],"pending_decision_count":counts[1],"l1_receipt_count":counts[2],"reminder_count":counts[3],
        "collab_count":collab.values().sum::<i32>(),"collab_actions":collab}})
}
fn transition(row: &Value, a: &str, now: u64) -> Result<()> {
    let k = field(row, "kind");
    if row["completed"] == true {
        if a == "reopen"
            && matches!(k, "notice" | "task")
            && now.saturating_sub(number(&row["updated_at"])) <= 4000
            && (k != "task" || row["data"]["status"] == "done")
        {
            return Ok(());
        }
    } else if actions(k).contains(&a) {
        return Ok(());
    }
    Err(bad())
}
async fn host_action(ctx: &Ctx, kind: &str, payload: Value) -> Result<Value> {
    use sha2::{Digest, Sha256};
    if !ctx.runtimes.available("dsh") {
        return Err(Error(
            StatusCode::SERVICE_UNAVAILABLE,
            "DSH activity host unavailable".into(),
        ));
    }
    let request_id = format!(
        "activity-{:x}",
        Sha256::digest(payload.to_string().as_bytes())
    );
    ctx.runtimes
        .request("dsh", None, kind, payload, &request_id)
        .await
        .map_err(|e| Error(StatusCode::BAD_GATEWAY, e.to_string()))
}
pub(crate) async fn run(ctx: Arc<Ctx>, write: bool, q: Value) -> Result<Value> {
    if !write {
        return Ok(page(snapshot(&ctx, q["scope"] == "pa").await?, &q));
    }
    if q["action"] == "plugin_action" {
        if !field(&q, "entity_key").starts_with("plugin:")
            || field(&q, "action_id").is_empty()
            || field(&q, "request_id").is_empty()
        {
            return Err(bad());
        }
        let result = host_action(&ctx, "activity.plugin_action", q).await?;
        ctx.bus
            .emit(crate::EventEnvelope::new(0, "activity.updated", json!({})));
        return Ok(result);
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
    if matches!(k, "task" | "notice" | "watch")
        && ((a == "complete" && row["completed"] == true && row["data"]["status"] != "cancelled")
            || (a == "reopen" && row["completed"] == false))
    {
        return Ok(json!({"ok":true}));
    }
    let hub = ctx.node_hub.lock().upgrade().ok_or_else(bad)?;
    let prior = hub.ext.store.state("activity:history")?.unwrap_or_default();
    let receipt = rows(&prior).find(|v| v["item"]["entity_key"] == q["entity_key"]);
    if row["completed"] == true
        && receipt.is_some_and(|v| {
            v["action"] == a
                && v["choice"] == q["choice"]
                && v["item"]["updated_at"] == row["updated_at"]
        })
    {
        return Ok(json!({"ok":true}));
    }
    if a == "reopen"
        && !receipt.is_some_and(|v| {
            v["action"] == "complete" && v["item"]["updated_at"] == row["updated_at"]
        })
    {
        return Err(bad());
    }
    if a != "reopen"
        && q["expected_version"].is_number()
        && q["expected_version"] != row["updated_at"]
    {
        return Err(bad());
    }
    transition(row, a, now_ms())?;
    match k {
        "watch" => {
            if !hub.ext.store.set_activity_seen(id, a == "complete")? {
                return Err(bad());
            }
        }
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
        "outbound" if a == "send_outbound" => {
            if q["expected_version"] != row["updated_at"] {
                return Err(bad());
            }
            host_action(
                &ctx,
                "activity.send_outbound",
                json!({"id":id,"expected_version":row["updated_at"]}),
            )
            .await?;
        }
        "task" | "plan" | "workspace" | "outbound" => {
            let body = if k == "task" {
                json!({"action":"upsert","task":{"id":id,"status":if a=="complete"{"done"}else{"needs_user"}}})
            } else {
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
    // Remember terminal answers even when the decision queue removes the request.
    // Keep only display fields, never persist the original evidence or session body.
    let mut saved = row.clone();
    saved["completed"] = json!(true);
    saved["actions"] = json!([]);
    saved["data"] = json!({});
    let mut source_time = row["updated_at"].clone();
    if matches!(k, "task" | "plan" | "workspace" | "proposal" | "outbound") {
        if let Some(task) = hub.ext.store.task(id)? {
            source_time = json!(task.updated);
        }
    }
    if k == "notice" {
        source_time = hub.store.document(DOC)?["value"]["notifications"]
            .as_array()
            .and_then(|ns| ns.iter().find(|n| n["id"] == id))
            .map(|n| n["readAt"].clone())
            .unwrap_or_default();
    }
    saved["updated_at"] = json!(now_ms());
    let mut history = vec![];
    if a != "reopen" {
        history
            .push(json!({"item":saved,"action":a,"choice":q["choice"],"source_time":source_time}));
    }
    history.extend(
        rows(&prior)
            .filter(|v| {
                v["item"]["entity_key"] != q["entity_key"]
                    && now_ms().saturating_sub(number(&v["item"]["updated_at"])) < 86400000
            })
            .take(99)
            .cloned(),
    );
    hub.ext
        .store
        .set_state("activity:history", &json!(history))?;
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
