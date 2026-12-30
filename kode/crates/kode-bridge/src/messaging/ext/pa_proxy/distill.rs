//! Drafts are derived exclusively from owner events. Admission and promotion
//! are separate, explicit owner operations.
use super::*;
use journal::PaDecisionEvent as Event;

fn cluster(e: &Event) -> String {
    pa_home::hash(
        &json!([
            e.project_scope.as_deref().unwrap_or(&e.bot_id),
            e.decision_kind,
            e.title.trim(),
            e.user_action
        ])
        .to_string(),
    )
}
fn draft(events: &[&Event]) -> Result<DecisionPolicy> {
    let e = events[0];
    let domain = match e.decision_kind.as_str() {
        "plan_approved" | "plan_rejected" => Domain::PlanApproval,
        "workspace_access_decided" => Domain::ScopeBoundary,
        "decision_feedback" => Domain::DeliveryDod,
        _ => Domain::Tooling,
    };
    let why = events
        .iter()
        .find_map(|e| (!e.user_note.trim().is_empty()).then_some(e.user_note.as_str()))
        .unwrap_or("Repeated owner decisions");
    DecisionPolicy::draft(
        e.project_scope
            .clone()
            .unwrap_or_else(|| format!("bot:{}", e.bot_id)),
        domain,
        &e.title,
        &e.user_action,
        why,
        events.iter().take(20).map(|e| e.id.clone()).collect(),
    )
    .map_err(Into::into)
}
fn insert(s: &mut ledger::State, events: &[&Event]) -> Result<bool> {
    let key = format!("journal:{}", cluster(events[0]));
    if s.migrated.contains(&key) {
        return Ok(false);
    }
    let p = draft(events)?;
    s.migrated.insert(key);
    s.policies.insert(p.policy_id.clone(), p);
    Ok(true)
}
pub(in crate::messaging::ext) fn immediate(hub: &Hub, e: &Event) -> Result<()> {
    if !e.user_note.trim().is_empty()
        && matches!(
            e.user_action.as_str(),
            "reject" | "override" | "ignore_demote"
        )
    {
        change(hub, |s| insert(s, &[e]))?;
    }
    Ok(())
}
pub(in crate::messaging) fn daily(hub: &Hub, dry: bool) -> Result<usize> {
    let events = journal::recent(hub, usize::MAX, |e| {
        e.actor == "owner" && !e.title.trim().is_empty()
    })?;
    let mut groups = BTreeMap::<String, Vec<&Event>>::new();
    for e in &events {
        if !delivery::target(hub, &e.target_id)?.is_some_and(|t| {
            t.bot == e.bot_id && journal::public_scope(hub, &t) == Some(e.project_scope.clone())
        }) {
            continue;
        }
        let group = groups.entry(cluster(e)).or_default();
        if !group.iter().any(|prior| prior.id == e.id) {
            group.push(e)
        }
    }
    let apply = |s: &mut ledger::State| -> Result<usize> {
        let mut count = 0;
        for group in groups.values() {
            if group.len() >= 2 || group.iter().any(|e| !e.user_note.trim().is_empty()) {
                count += usize::from(insert(s, group)?);
            }
        }
        Ok(count)
    };
    if dry {
        apply(&mut read(hub)?)
    } else {
        change(hub, apply)
    }
}
pub(super) fn eligible(p: &DecisionPolicy) -> bool {
    p.can_promote() && !redline(&format!("{} {}", p.trigger_condition, p.decision_rule))
}
pub(super) fn manage(hub: &Hub, a: &Value) -> Result<Value> {
    change(hub, |s| {
        let p = s
            .policies
            .get_mut(required(a, "policy_id")?)
            .ok_or_else(|| invalid("policy"))?;
        match required(a, "action")? {
            "confirm" if p.candidate => p.candidate = false,
            "dismiss" if p.candidate => {
                p.candidate = false;
                p.paused = true
            }
            "promote" if eligible(p) => p.autonomy = Autonomy::Auto,
            _ => return Err(invalid("policy is not eligible")),
        }
        Ok(json!(p))
    })
}
pub(super) fn choose(hub: &Hub, a: &Value) -> Result<Value> {
    let state = read(hub)?;
    let r = state
        .requests
        .values()
        .find(|r| r.request_id == a["request_id"])
        .ok_or_else(|| invalid("request"))?;
    let card = r.review.as_ref().ok_or_else(|| invalid("review"))?;
    let choice = required(a, "choice")?;
    if !card["options"]
        .as_array()
        .is_some_and(|options| options.iter().any(|o| o == choice))
    {
        return Err(invalid("option"));
    }
    let mut t = current(hub, r)?;
    let note = a["note"].as_str().unwrap_or("").trim();
    match t.kind.as_str() {
        "proposal" if t.status == "needs_user" => {
            use super::super::proposals::{apply_review, Review};
            let action = if choice == "approve" {
                Review::Approve
            } else {
                Review::Ignore
            };
            apply_review(hub, &t.id, action, Some(t.updated as i64), true)?;
            journal::record(hub, &t, "proposal_reviewed", choice, note);
        }
        "plan" if t.status == "needs_user" => {
            tasks::approve_locked(hub, &t.id, note, choice == "approve", true)?;
        }
        _ => {
            if !send(
                hub,
                &t,
                format!("Owner [{}]: {choice} {note}", t.id),
                r.request_id.clone(),
            ) {
                return Err(invalid("partner unavailable"));
            }
            if t.status == "needs_user" {
                t.status = "in_progress".into();
                t.updated = crate::now_ms();
                hub.ext.store.save_task(&t)?;
            }
            journal::record(hub, &t, "task_needs_user_resolved", choice, note);
        }
    }
    change(hub, |s| {
        s.requests.remove(&t.id);
        if let Some(p) = card["policy_id"]
            .as_str()
            .and_then(|id| s.policies.get_mut(id))
        {
            if p.autonomy == Autonomy::Review
                && p.matches(
                    &r.partner_id,
                    r.project_scope.as_deref(),
                    r.domain,
                    &r.question,
                )
            {
                if choice == card["recommended_option"]
                    && r.risk == "low"
                    && p.decision_rule.lines().next() == Some(choice)
                {
                    p.endorse()
                } else {
                    p.stats.consecutive = 0
                }
            }
        }
        Ok(json!({"choice":choice}))
    })
}
