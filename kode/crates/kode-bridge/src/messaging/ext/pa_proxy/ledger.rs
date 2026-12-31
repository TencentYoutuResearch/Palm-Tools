//! The extension store owns both task rows and the serialized policy state.
//! SQLite serializes writers and rejects attempts to replace a receipt.
use super::*;
use kode_relay_protocol::PaCollabEntry;
use rusqlite::{OptionalExtension, Transaction};
use std::collections::BTreeSet;
#[derive(Clone, Default, Serialize, Deserialize)]
pub(super) struct State {
    pub policies: Policies,
    pub requests: BTreeMap<String, DecisionRequest>,
    pub migrated: BTreeSet<String>,
    pub feedback: BTreeMap<String, String>,
    #[serde(default)]
    pub override_delivery: BTreeMap<String, String>,
    /// 24h PA collaboration trail, shared with the PA state and activity API.
    #[serde(default)]
    pub collab: Vec<PaCollabEntry>,
}
#[derive(Serialize, Deserialize)]
pub(super) struct DecisionReceipt {
    pub receipt_id: String,
    request_id: String,
    target_id: String,
    partner_id: String,
    policy_id: String,
    #[serde(default)]
    basis: String,
    #[serde(default)]
    memory_ids: Vec<String>,
    action: String,
    reason: String,
    answer: String,
    #[serde(default)]
    evidence: String,
    timestamp_ms: u64,
    title: String,
}
impl DecisionReceipt {
    pub fn inferred(r: &DecisionRequest, a: &Value, ids: Vec<String>) -> Result<Self> {
        Ok(Self {
            receipt_id: format!("rcpt_{}", uuid::Uuid::new_v4().simple()),
            request_id: r.request_id.clone(),
            target_id: r.target_id.clone(),
            partner_id: r.partner_id.clone(),
            policy_id: String::new(),
            basis: "alter_ego".into(),
            memory_ids: ids,
            action: required(a, "action")?.into(),
            reason: required(a, "reason")?.into(),
            answer: a["answer"].as_str().unwrap_or_default().into(),
            evidence: a["evidence"]
                .as_str()
                .unwrap_or_default()
                .chars()
                .take(8000)
                .collect(),
            timestamp_ms: crate::now_ms(),
            title: r.question.clone(),
        })
    }

    pub fn new(
        r: &DecisionRequest,
        p: &DecisionPolicy,
        action: &str,
        reason: &str,
        answer: &str,
        evidence: &str,
    ) -> Self {
        Self {
            receipt_id: format!("rcpt_{}", uuid::Uuid::new_v4().simple()),
            request_id: r.request_id.clone(),
            target_id: r.target_id.clone(),
            partner_id: r.partner_id.clone(),
            policy_id: p.policy_id.clone(),
            basis: "policy".into(),
            memory_ids: vec![],
            action: action.into(),
            reason: reason.into(),
            answer: answer.into(),
            evidence: evidence.chars().take(8000).collect(),
            timestamp_ms: crate::now_ms(),
            title: r.question.clone(),
        }
    }
}
const KEY: &str = "pa-decision-policy-v1";
fn load(tx: &Transaction<'_>) -> anyhow::Result<State> {
    let raw: Option<String> = tx
        .query_row("SELECT value FROM ext_state WHERE key=?1", [KEY], |r| {
            r.get(0)
        })
        .optional()?;
    Ok(raw
        .map(|v| serde_json::from_str(&v))
        .transpose()?
        .unwrap_or_default())
}
fn save(tx: &Transaction<'_>, s: &State) -> anyhow::Result<()> {
    tx.execute(
        "INSERT INTO ext_state VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        [KEY, &serde_json::to_string(s)?],
    )?;
    Ok(())
}
pub(super) fn read(hub: &Hub) -> Result<State> {
    Ok(hub.ext.store.decision_tx(load)?)
}
pub(super) fn change<T>(hub: &Hub, f: impl FnOnce(&mut State) -> Result<T>) -> Result<T> {
    hub.ext.store.decision_tx(|tx| {
        let mut s = load(tx)?;
        let before = serde_json::to_string(&s)?;
        let result = f(&mut s);
        if result.is_ok() && before != serde_json::to_string(&s)? {
            save(tx, &s)?;
        }
        Ok(result)
    })?
}
fn schema(tx: &Transaction<'_>) -> anyhow::Result<()> {
    tx.execute_batch("CREATE TABLE IF NOT EXISTS pa_receipts(id TEXT PRIMARY KEY,request TEXT UNIQUE NOT NULL,body TEXT NOT NULL);
    CREATE TRIGGER IF NOT EXISTS immutable_pa_update BEFORE UPDATE ON pa_receipts BEGIN SELECT RAISE(ABORT,'immutable receipt'); END;
    CREATE TRIGGER IF NOT EXISTS immutable_pa_delete BEFORE DELETE ON pa_receipts BEGIN SELECT RAISE(ABORT,'immutable receipt'); END;")?;
    Ok(())
}
pub(super) fn commit(hub: &Hub, r: &DecisionReceipt) -> Result<()> {
    commit_inner(hub, r, None, None)
}
pub(super) fn commit_task(hub: &Hub, r: &DecisionReceipt, next: &TaskRecord) -> Result<()> {
    commit_inner(hub, r, Some(next), None)
}
pub(super) fn commit_applied(hub: &Hub, r: &DecisionReceipt, applied: &TaskRecord) -> Result<()> {
    commit_inner(hub, r, None, Some(applied))
}
fn commit_inner(
    hub: &Hub,
    r: &DecisionReceipt,
    next: Option<&TaskRecord>,
    applied: Option<&TaskRecord>,
) -> Result<()> {
    hub.ext.store.decision_tx(|tx| {
        schema(tx)?;
        let mut s = load(tx)?;
        let request = s
            .requests
            .remove(&r.target_id)
            .ok_or_else(|| anyhow::anyhow!("missing request"))?;
        anyhow::ensure!(
            request.request_id == r.request_id && request.review.is_none(),
            "stale decision"
        );
        if !request.target_id.starts_with("report:") {
            let live = super::super::store::Store::decision_target(tx, &request.target_id)?;
            anyhow::ensure!(
                fingerprint(&live) == applied.map(fingerprint).unwrap_or(request.fingerprint),
                "task changed during review"
            );
        }
        if let Some(t)=next {
            tx.execute("UPDATE bot_tasks SET status=?2,reason=?3,closed=?4,updated=?5,nudged=0 WHERE id=?1",rusqlite::params![t.id,t.status,t.reason,t.closed,t.updated])?;
        }
        if r.basis != "alter_ego" {
        let p = s
            .policies
            .get_mut(&r.policy_id)
            .ok_or_else(|| anyhow::anyhow!("missing policy"))?;
        anyhow::ensure!(p.active() && p.autonomy == Autonomy::Auto, "policy revoked");
        p.stats.auto_applied += 1;
        }
        tx.execute(
            "INSERT INTO pa_receipts VALUES(?1,?2,?3)",
            [&r.receipt_id, &r.request_id, &serde_json::to_string(r)?],
        )?;
        save(tx, &s)
    })?;
    Ok(())
}
pub(super) fn view(hub: &Hub) -> Result<Value> {
    let s = read(hub)?;
    let receipts = hub.ext.store.decision_tx(|tx| {
        schema(tx)?;
        let mut query = tx.prepare("SELECT body FROM pa_receipts ORDER BY rowid DESC LIMIT 100")?;
        let rows = query
            .query_map([], |r| r.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows
            .into_iter()
            .map(|v| serde_json::from_str::<DecisionReceipt>(&v))
            .collect::<serde_json::Result<Vec<_>>>()?)
    })?;
    let receipts = receipts
        .into_iter()
        .filter(|r| {
            delivery::target(hub, &r.target_id)
                .ok()
                .flatten()
                .is_some_and(|t| journal::public_scope(hub, &t).is_some())
        })
        .collect::<Vec<_>>();
    let cards = s
        .requests
        .values()
        .filter(|r| r.review.is_some() && current(hub, r).is_ok())
        .collect::<Vec<_>>();
    Ok(
        json!({"receipts":receipts,"feedback":s.feedback,"override_delivery":s.override_delivery,"requests":cards,
        "collab":super::collab::recent(hub),"recent_collabs":super::collab::timeline(hub),
        "collab_stats":super::collab::stats(hub),
        "policies":s.policies.values().map(|p|json!({"policy":p,"promotable":distill::eligible(p)})).collect::<Vec<_>>()}),
    )
}
// Owner feedback and the affected task tree must commit together. A stale
// receipt must never revoke a newer report for the same dispatch.
fn rollback(tx: &Transaction<'_>, t: &TaskRecord, note: &str) -> anyhow::Result<()> {
    if t.kind == "report" {
        let dispatch = t.payload["dispatch_id"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("missing dispatch"))?;
        let changed = tx.execute(
            "UPDATE ext_state SET value=json_remove(value,'$.verdict','$.evidence')
             WHERE key=?1 AND json_extract(value,'$.report')=?2 AND json_extract(value,'$.verdict')='pass'",
            [format!("pa-review:{dispatch}"), t.id.trim_start_matches("report:").to_owned()])?;
        anyhow::ensure!(changed == 1, "superseded report");
        return Ok(());
    }
    let live = super::super::store::Store::decision_target(tx, &t.id)?;
    anyhow::ensure!(
        fingerprint(&live) == fingerprint(t),
        "target changed during override"
    );
    if live.status == "cancelled" && live.kind != "proposal" {
        return Ok(());
    }
    let now = crate::now_ms();
    tx.execute(
        "UPDATE bot_tasks SET status='needs_user',closed=NULL,updated=?2,nudged=0,
        reason=CASE WHEN ?3='' THEN reason ELSE ?3 END WHERE id=?1",
        rusqlite::params![t.id, now, note],
    )?;
    if live.kind == "plan" {
        tx.execute("UPDATE bot_tasks SET status='needs_user',closed=NULL,updated=?2,nudged=0
            WHERE bot=?3 AND json_extract(payload,'$.parent_task_id')=?1 AND status NOT IN ('done','cancelled')",
            rusqlite::params![t.id,now,t.bot])?;
    }
    Ok(())
}

pub(super) fn feedback(hub: &Hub, a: &Value) -> Result<Value> {
    let action = required(a, "action")?;
    let note = a["note"]
        .as_str()
        .unwrap_or("")
        .trim()
        .chars()
        .take(2000)
        .collect::<String>();
    if !matches!(action, "endorse" | "override") {
        return Err(invalid("invalid feedback"));
    }
    let id = required(a, "receipt_id")?;
    let receipt = hub
        .ext
        .store
        .decision_tx(|tx| {
            schema(tx)?;
            let raw: Option<String> = tx
                .query_row("SELECT body FROM pa_receipts WHERE id=?1", [id], |row| {
                    row.get(0)
                })
                .optional()?;
            Ok(raw
                .map(|v| serde_json::from_str::<DecisionReceipt>(&v))
                .transpose()?)
        })?
        .ok_or_else(|| invalid("receipt"))?;
    let t = delivery::target(hub, &receipt.target_id)?
        .filter(|t| t.bot == receipt.partner_id && journal::public_scope(hub, t).is_some())
        .ok_or_else(|| invalid("private or missing target"))?;
    let policy =
        hub.ext
            .store
            .decision_tx(|tx| -> anyhow::Result<Result<Option<DecisionPolicy>>> {
                let mut s = load(tx)?;
                if s.feedback.contains_key(id) {
                    return Ok(Err(invalid("already reviewed")));
                }
                let mut policy = s.policies.get_mut(&receipt.policy_id);
                if policy.is_none() && !matches!(receipt.basis.as_str(), "alter_ego" | "partner_relay") {
                    return Ok(Err(invalid("policy")));
                };
                if action == "endorse" {
                    if let Some(p) = &mut policy {
                        p.endorse()
                    }
                } else {
                    rollback(tx, &t, &note)?;
                    if let Some(p) = &mut policy {
                        p.overturn(&note);
                    }
                    s.requests.remove(&t.id);
                    s.override_delivery.insert(id.into(), "pending".into());
                }
                let policy = policy.cloned();
                s.feedback.insert(id.into(), action.into());
                save(tx, &s)?;
                Ok(Ok(policy))
            })??;
    if action == "override" {
        hub.ext.watches.changed(hub);
        let sent = send(
            hub,
            &t,
            format!("用户推翻 PA 决策 {}。中止相关工作并等待确认。{note}", t.id),
            format!("override-{id}"),
        );
        change(hub, |s| {
            s.override_delivery
                .insert(id.into(), if sent { "sent" } else { "failed" }.into());
            Ok(())
        })?;
    }
    journal::record(hub, &t, "decision_feedback", action, &note);
    if action == "override" && receipt.basis == "alter_ego" {
        if let Err(error) = proactive::remember(hub, &t, id, &note) {
            tracing::warn!(%error,"PA override retained in journal");
        }
    }
    Ok(json!(policy))
}

#[tokio::test]
async fn rollback_only_suspends_unfinished_steps_and_revokes_matching_report() {
    let tmp = tempfile::tempdir().unwrap();
    let ctx = crate::build_test_ctx(Default::default(), "proxy".into());
    let h = Hub::open(
        crate::messaging::Config {
            node_id: "proxy".into(),
            database: tmp.path().join("db"),
            peers: vec![],
        },
        &ctx,
    )
    .unwrap();
    let mut task = TaskRecord {
        id: "task".into(),
        bot: "partner".into(),
        title: "Verify tests".into(),
        detail: "12 tests passed".into(),
        reason: "original".into(),
        kind: "plan".into(),
        status: "done".into(),
        payload: json!({}),
        session_id: None,
        session_uuid: None,
        due: None,
        nudged: 0,
        last_activity: 0,
        created: 1,
        updated: 2,
        closed: Some(2),
    };

    let store = &h.ext.store;
    store.save_task(&task).unwrap();
    for (id, status) in [("open", "in_progress"), ("complete", "done")] {
        let mut child = task.clone();
        child.id = id.into();
        child.kind = "task".into();
        child.status = status.into();
        child.payload = json!({"parent_task_id":task.id});
        store.save_task(&child).unwrap();
    }
    store.decision_tx(|tx| rollback(tx, &task, "")).unwrap();
    let lookup = |id| store.task(id).unwrap().unwrap();
    assert_eq!(lookup("task").reason, "original");
    assert_eq!(lookup("open").status, "needs_user");
    assert_eq!(lookup("complete").status, "done");
    task.kind = "report".into();
    task.payload = json!({"dispatch_id":"dispatch"});
    store
        .set_state(
            "pa-review:dispatch",
            &json!({"report":"current","verdict":"pass","evidence":"ok"}),
        )
        .unwrap();
    task.id = "report:old".into();
    assert!(store.decision_tx(|tx| rollback(tx, &task, "")).is_err());
    task.id = "report:current".into();
    store.decision_tx(|tx| rollback(tx, &task, "")).unwrap();
    assert_eq!(
        store.state("pa-review:dispatch").unwrap(),
        Some(json!({"report":"current"}))
    );
}

// A relay has no pending question to consume. Bind feedback to the new task,
// so an override suspends the replacement and leaves the original history intact.
pub(super) fn relay(hub: &Hub, task: &TaskRecord, source: &str) -> Result<String> {
    let request = format!("relay:{}", task.id);
    let receipt = DecisionReceipt {
        receipt_id: format!("rcpt_{}", uuid::Uuid::new_v4().simple()),
        request_id: request.clone(),
        target_id: task.id.clone(),
        partner_id: task.bot.clone(),
        policy_id: String::new(),
        basis: "partner_relay".into(),
        memory_ids: vec![],
        action: "pa_partner_dispatch".into(),
        reason: format!("Continue interrupted task {source}"),
        answer: String::new(),
        evidence: source.into(),
        timestamp_ms: crate::now_ms(),
        title: task.title.clone(),
    };
    Ok(hub.ext.store.decision_tx(|tx| {
        schema(tx)?;
        tx.execute("INSERT INTO pa_receipts VALUES(?1,?2,?3) ON CONFLICT(request) DO NOTHING",
            [&receipt.receipt_id, &request, &serde_json::to_string(&receipt)?])?;
        Ok(tx.query_row("SELECT id FROM pa_receipts WHERE request=?1", [request], |row| row.get::<_, String>(0))?)
    })?)
}
