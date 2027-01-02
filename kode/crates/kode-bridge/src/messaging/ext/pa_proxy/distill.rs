//! Drafts are derived exclusively from owner events. Admission and promotion
//! are separate, explicit owner operations.
use super::*;
use journal::PaDecisionEvent as Event;

use kode_memory::decision_policy::{action_pattern, same_trigger};
fn similar(a: &str, b: &str) -> bool {
    same_trigger(a, b) || same_trigger(&action_pattern(a), &action_pattern(b))
}

fn scope(e: &Event) -> String {
    e.project_scope
        .clone()
        .unwrap_or_else(|| format!("bot:{}", e.bot_id))
}

// Only actions the executor can replay. A rejection is a boundary, not an option.
fn domain(e: &Event) -> Option<Domain> {
    let noise = |s: &str| {
        matches!(
            s.split_whitespace()
                .collect::<String>()
                .to_lowercase()
                .trim_matches(['。', '!', '！']),
            "好的" | "可以" | "继续" | "ok" | "把1和3做了"
        )
    };
    if noise(&e.title) || noise(&e.user_action) {
        return None;
    }
    match (e.decision_kind.as_str(), e.user_action.trim()) {
        ("proposal_reviewed", "approve_once" | "draft_worktree" | "approve" | "draft") => {
            Some(Domain::Tooling)
        }
        ("plan_approved", "approve") => Some(Domain::PlanApproval),
        (
            "task_needs_user_resolved",
            "" | "reject" | "override" | "choose" | "note" | "cancel" | "ignore_demote" | "endorse",
        ) => None,
        ("task_needs_user_resolved", "resume") if !general_rule(&e.user_note) => None,
        ("task_needs_user_resolved", choice) if !choice.contains(['\r', '\n']) => {
            Some(Domain::Tooling)
        }
        _ => None,
    }
}

fn insert(s: &mut ledger::State, events: &[&Event]) -> Result<bool> {
    let e = events[0];
    let Some(domain) = domain(e) else {
        return Ok(false);
    };
    let scope = scope(e);
    if s.policies.values().any(|p| {
        p.scope == scope
            && p.target_bot_id.as_deref() == Some(e.bot_id.as_str())
            && p.domain == domain
            && p.decision_rule.lines().next() == Some(e.user_action.as_str())
            && similar(&p.trigger_condition, &e.title)
    }) {
        return Ok(false);
    }
    let why = events
        .iter()
        .find_map(|e| general_rule(&e.user_note).then_some(e.user_note.as_str()))
        .unwrap_or("Repeated owner decisions");
    let mut p = DecisionPolicy::draft(
        scope,
        domain,
        &e.title,
        &e.user_action,
        why,
        events.iter().take(20).map(|e| e.id.clone()).collect(),
    )?;
    p.target_bot_id = Some(e.bot_id.clone());
    s.policies.insert(p.policy_id.clone(), p);
    Ok(true)
}

fn general_rule(note: &str) -> bool {
    let note = note.trim().to_lowercase();
    note.chars().count() >= 8
        && [
            "总是",
            "必须",
            "一律",
            "默认",
            "每次",
            "始终",
            "以后",
            "always ",
            "must ",
            "by default ",
        ]
        .iter()
        .any(|v| note.contains(v))
}

pub(in crate::messaging::ext) fn immediate(hub: &Hub, e: &Event) -> Result<()> {
    if e.user_action != "reject" || e.user_note.trim().is_empty() {
        return Ok(());
    }
    change(hub, |s| {
        if let Some(r) = s.requests.get(&e.target_id) {
            if let Some(p) = r
                .review
                .as_ref()
                .and_then(|c| c["policy_id"].as_str())
                .and_then(|id| s.policies.get_mut(id))
            {
                if p.autonomy == Autonomy::Review
                    && r.partner_id == e.bot_id
                    && r.project_scope == e.project_scope
                    && p.matches(
                        &r.partner_id,
                        r.project_scope.as_deref(),
                        r.domain,
                        &r.question,
                    )
                {
                    p.record_boundary(&e.user_note);
                }
            }
        }
        Ok(())
    })
}

pub(in crate::messaging) fn daily(hub: &Hub, dry: bool) -> Result<usize> {
    let events = journal::recent(hub, usize::MAX, |e| {
        e.actor == "owner" && !e.title.trim().is_empty() && domain(e).is_some()
    })?;
    let mut groups: Vec<Vec<&Event>> = Vec::new();
    for e in &events {
        if !delivery::target(hub, &e.target_id)?.is_some_and(|t| {
            t.bot == e.bot_id && journal::public_scope(hub, &t) == Some(e.project_scope.clone())
        }) {
            continue;
        }
        if let Some(group) = groups.iter_mut().find(|g| {
            let prior = g[0];
            domain(prior) == domain(e)
                && prior.bot_id == e.bot_id
                && scope(prior) == scope(e)
                && prior.user_action == e.user_action
                && similar(&prior.title, &e.title)
        }) {
            if !group.iter().any(|prior| prior.id == e.id) {
                group.push(e)
            }
        } else {
            groups.push(vec![e])
        }
    }
    let apply = |s: &mut ledger::State| -> Result<usize> {
        let mut count = 0;
        for group in &groups {
            if group.len() >= 2 || group.iter().any(|e| general_rule(&e.user_note)) {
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
    p.can_promote()
        && !p.stats.promotion_muted
        && !redline(&format!("{} {}", p.trigger_condition, p.decision_rule))
}
pub(super) fn manage(hub: &Hub, a: &Value) -> Result<Value> {
    change(hub, |s| {
        let p = s
            .policies
            .get_mut(required(a, "policy_id")?)
            .ok_or_else(|| invalid("policy"))?;
        match required(a, "action")? {
            "set_target_bot" => {
                p.target_bot_id = match a.get("target_bot_id") {
                    Some(Value::Null) => None,
                    Some(Value::String(id)) if crate::messaging::model::valid_id(id) => Some(id.clone()),
                    _ => return Err(invalid("target_bot_id")),
                };
            }
            "confirm" if p.candidate => p.candidate = false,
            "dismiss" if p.candidate => {
                p.candidate = false;
                p.paused = true
            }
            "keep_review" if eligible(p) => p.stats.promotion_muted = true,
            "demote" | "human_only" if p.autonomy == Autonomy::Auto => {
                p.autonomy = if a["action"] == "human_only" {
                    Autonomy::Human
                } else {
                    Autonomy::Review
                };
                p.stats.consecutive = 0;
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
                    p.record_boundary(note)
                }
            }
        }
        Ok(json!({"choice":choice}))
    })
}
