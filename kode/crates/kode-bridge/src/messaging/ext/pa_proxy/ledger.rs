//! The extension store owns both task rows and the serialized policy state.
//! SQLite serializes writers and rejects attempts to replace a receipt.
use super::*;
use rusqlite::{OptionalExtension, Transaction};
use std::collections::BTreeSet;
#[derive(Clone, Default, Serialize, Deserialize)]
pub(super) struct State {
    pub policies: Policies,
    pub requests: BTreeMap<String, DecisionRequest>,
    pub migrated: BTreeSet<String>,
    pub feedback: BTreeMap<String, String>,
}
#[derive(Serialize, Deserialize)]
pub(super) struct DecisionReceipt {
    pub receipt_id: String,
    request_id: String,
    target_id: String,
    partner_id: String,
    policy_id: String,
    action: String,
    reason: String,
    answer: String,
    #[serde(default)]
    evidence: String,
    timestamp_ms: u64,
    title: String,
}
impl DecisionReceipt {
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
                fingerprint(&live) == request.fingerprint,
                "task changed during review"
            );
        }
        let p = s
            .policies
            .get_mut(&r.policy_id)
            .ok_or_else(|| anyhow::anyhow!("missing policy"))?;
        anyhow::ensure!(p.active() && p.autonomy == Autonomy::Auto, "policy revoked");
        tx.execute(
            "INSERT INTO pa_receipts VALUES(?1,?2,?3)",
            [&r.receipt_id, &r.request_id, &serde_json::to_string(r)?],
        )?;
        p.stats.auto_applied += 1;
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
        json!({"receipts":receipts,"feedback":s.feedback,"requests":cards,
        "policies":s.policies.values().map(|p|json!({"policy":p,"promotable":distill::eligible(p)})).collect::<Vec<_>>()}),
    )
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
    let mut t = delivery::target(hub, &receipt.target_id)?
        .filter(|t| t.bot == receipt.partner_id && journal::public_scope(hub, t).is_some())
        .ok_or_else(|| invalid("private or missing target"))?;
    let policy = change(hub, |s| {
        if s.feedback.contains_key(id) {
            return Err(invalid("already reviewed"));
        }
        let p = s
            .policies
            .get_mut(&receipt.policy_id)
            .ok_or_else(|| invalid("policy"))?;
        if action == "endorse" {
            p.endorse()
        } else {
            p.overturn(&note)
        }
        s.feedback.insert(id.into(), action.into());
        Ok(p.clone())
    })?;
    if action == "override" {
        send(
            hub,
            &t,
            format!("用户推翻 PA 决策 {}。中止相关工作并等待确认。{note}", t.id),
            format!("override-{id}"),
        );
        if !matches!(t.status.as_str(), "done" | "cancelled") {
            t.status = "needs_user".into();
            t.reason = note.clone();
            t.updated = crate::now_ms();
            hub.ext.store.save_task(&t)?;
        }
    }
    journal::record(hub, &t, "decision_feedback", action, &note);
    Ok(json!(policy))
}
