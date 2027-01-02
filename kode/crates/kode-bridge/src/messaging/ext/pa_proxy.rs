//! Owner-only policy management and version-bound PA requests. No polling.
use super::{
    attention, pa_audit, pa_decision_journal as journal, store::TaskRecord, tasks, Error, Result,
};
use crate::messaging::{pa_home, Hub};
use axum::http::StatusCode;
use kode_memory::decision_policy::{Autonomy, DecisionPolicy, Domain, Policies};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
mod ask;
pub(in crate::messaging) mod collab;
pub(in crate::messaging) mod delivery;
pub(in crate::messaging) mod distill;
mod ledger;
pub(super) use ask::{ask, ask_tool};
use ledger::{change, read, DecisionReceipt};
fn invalid(msg: &str) -> Error {
    Error(StatusCode::UNPROCESSABLE_ENTITY, msg.into())
}
fn required<'a>(v: &'a Value, k: &str) -> Result<&'a str> {
    v[k].as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 8000)
        .ok_or_else(|| invalid(k))
}

#[derive(Clone, Serialize, Deserialize)]
struct DecisionRequest {
    request_id: String,
    target_id: String,
    partner_id: String,
    project_scope: Option<String>,
    version: u64,
    domain: Domain,
    question: String,
    summary: String,
    options: Vec<String>,
    risk: String,
    fingerprint: String,
    #[serde(default)]
    notified: bool,
    #[serde(default)]
    returned: bool,
    review: Option<Value>,
}
pub(super) mod proactive;
pub(super) mod risk;
pub(in crate::messaging) use proactive::{schedule_sweep, ChatTurns};
use risk::redline;
fn config(hub: &Hub) -> Option<Value> {
    let dir = pa_home::home_path(hub).ok()?.canonicalize().ok()?;
    pa_home::config(&dir).ok().filter(|v| {
        v["proxy_enabled"] == true
            && matches!(
                v["default_autonomy_cap"].as_str(),
                Some("L1" | "L2" | "alter_ego")
            )
    })
}
pub(super) fn fingerprint(t: &TaskRecord) -> String {
    pa_home::hash(&json!(t).to_string())
}
/// Stable identity of the partner's report: excludes ticking timestamps so a
/// no-op `bot_task_update` cannot mint another PA review turn.
pub(super) fn content_fingerprint(t: &TaskRecord) -> String {
    pa_home::hash(&json!([
        t.id, t.bot, t.kind, t.status, t.title, t.detail, t.reason, t.payload,
        t.session_id, t.session_uuid, t.due, t.closed
    ])
    .to_string())
}
pub(super) fn relay_source(
    hub: &Hub,
    id: &str,
    partner: &str,
    message: &str,
) -> Result<TaskRecord> {
    let task = hub
        .ext
        .store
        .task(&tasks::resolve_id(hub, id, None).map_err(|_| invalid("source"))?)?
        .ok_or_else(|| invalid("missing relay task"))?;
    let interrupted = matches!(
        task.payload["pa_dispatch"]["state"].as_str(),
        Some("interrupted" | "rate_limited" | "timeout")
    ) || crate::now_ms().saturating_sub(task.last_activity) >= 2 * 3_600_000;
    if !interrupted
        || task.kind != "task"
        || task.closed.is_some()
        || task.bot == partner
        || config(hub).is_none_or(|v| v["default_autonomy_cap"] == "L2")
        || journal::public_scope(hub, &task).is_none()
        || high_risk(&task)
        || redline(message)
    {
        return Err(invalid(
            "relay requires an authorized low-risk stalled task",
        ));
    }
    Ok(task)
}

pub(super) fn relay_receipt(hub: &Hub, id: &str, source: &str) -> Result<String> {
    let task = hub
        .ext
        .store
        .task(id)?
        .ok_or_else(|| invalid("missing relay target"))?;
    ledger::relay(hub, &task, source)
}

/// Redlines bound *automatic approval*, not PA's read-only pre-review. A
/// high-risk request still reaches PA for dedupe, evidence requests or an L3
/// escalation with a recommendation; it can never be auto-approved.
fn high_risk(t: &TaskRecord) -> bool {
    let ask = &t.payload["decision"];
    let proposal = &t.payload["proposal"];
    let text = format!("{} {} {} {}", t.title, t.detail, t.reason, t.payload);
    matches!(proposal["evolution"]["evolution_action"].as_str(), Some("create_partner" | "archive_partner"))
        || t.payload.get("workspace_access").is_some()
        || t.payload["outbound"] == true
        || t.payload["kind"] == "outbound"
        || ask["reversible"] == false
        || t.payload.get("pending_action").is_some()
        || risk::redline(&text)
        || [ask, &t.payload, proposal]
            .iter()
            .any(|v| risk::sensitive_files(&v["affected_files"]))
        || t.kind == "outbound"
        || proposal["risk"] == "high"
        || ask["risk"] == "high"
        || t.payload["risk"] == "high"
}
fn classify(t: &TaskRecord, scope: Option<String>) -> Option<DecisionRequest> {
    let ask = &t.payload["decision"];
    let delivery = t.status == "done";
    let high = high_risk(t);
    let domain = if delivery {
        Domain::DeliveryDod
    } else if t.kind == "plan" {
        Domain::PlanApproval
    } else {
        Domain::Tooling
    };
    let low = !high
        && t.kind != "proposal"
        && t.payload["risk"] != "medium"
        && (delivery
            || (ask["risk"] == "low" && ask["reversible"] == true)
            || (t.kind == "plan"
                && t.payload["steps"]
                    .as_array()
                    .is_some_and(|a| !a.is_empty() && a.iter().all(|s| s["title"].is_string()))));
    let options = ask["options"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|o| o["label"].as_str().or(o.as_str()))
        .map(str::to_owned)
        .collect();
    let summary = format!("{}\n{}\n{}", t.reason, t.detail, t.payload)
        .chars()
        .take(8000)
        .collect();
    Some(DecisionRequest {
        request_id: format!("req_{}", uuid::Uuid::new_v4().simple()),
        target_id: t.id.clone(),
        partner_id: t.bot.clone(),
        project_scope: scope,
        version: t.updated,
        domain,
        question: t.title.clone(),
        summary,
        options,
        risk: if high { "high" } else if low { "low" } else { "medium" }.into(),
        fingerprint: fingerprint(t),
        notified: false,
        returned: false,
        review: None,
    })
}
fn proof(t: &TaskRecord) -> String {
    format!("{}\n{}", t.detail, t.reason)
}
fn send(hub: &Hub, t: &TaskRecord, msg: String, key: String) -> bool {
    attention::post_to_main(hub, &t.bot, msg, key, None)
}
pub(in crate::messaging) fn request_target(hub:&Hub,request:&str)->Option<String>{
    read(hub).ok()?.requests.into_iter().find(|(_,r)|r.request_id==request).map(|(id,_)|id)
}
pub(in crate::messaging) fn pending(hub: &Hub, request: &str) -> bool {
    config(hub).is_some()
        && read(hub).is_ok_and(|s| {
            s.requests
                .values()
                .any(|r| r.request_id == request && r.review.is_none() && current(hub, r).is_ok())
        })
}

pub(in crate::messaging) fn wake_failed(hub: &Hub, request: &str) {
    let _ = change(hub, |s| {
        if let Some(r) = s.requests.values_mut().find(|r| r.request_id == request) {
            r.notified = false;
        }
        Ok(())
    });
}

fn decision_session_generation(ctx: &crate::Ctx) -> Option<Value> {
    let session = crate::messaging::pa_local::active_session_id(ctx)?;
    let generation = session.parse().ok().and_then(|id| ctx.runtimes.owner_generation(id));
    Some(json!({"session":session,"generation":generation}))
}

pub(in crate::messaging) fn pause_for_missing_tools(hub: &Hub, summary: &str) -> bool {
    let normalized = summary.to_lowercase();
    if !normalized.contains("pa_") || !["not enabled", "not available", "missing", "不可用", "没有", "缺少"]
        .iter().any(|hint| normalized.contains(hint))
    {
        return false;
    }
    if let Some(generation) = hub.ctx.upgrade().and_then(|ctx| decision_session_generation(&ctx)) {
        let _ = hub.ext.store.set_state("pa-decision-tool-fuse", &generation);
        let _ = change(hub, |state| {
            for request in state.requests.values_mut().filter(|request| request.review.is_none() && !request.returned) {
                request.notified = false;
            }
            Ok(())
        });
    }
    true
}

pub(in crate::messaging) fn save_turn_review(hub: &Hub, request: &str, summary: &str) -> Result<()> {
    let _gate = hub.ext.approval_gate.lock();
    let data = read(hub)?;
    let Some(r) = data.requests.values().find(|row| row.request_id == request) else {
        return Ok(());
    };
    if r.review.is_some() || r.returned {
        return Ok(());
    }
    let task = current(hub, r)?;
    if pause_for_missing_tools(hub, summary) {
        wake_failed(hub, request);
        return Ok(());
    }
    if summary.trim().is_empty() {
        wake_failed(hub, request);
        return Ok(());
    }
    let options = if matches!(task.kind.as_str(), "proposal" | "plan") {
        vec!["approve".into(), "reject".into()]
    } else {
        r.options.clone()
    };
    let card = json!({
        "question": r.question.lines().next().unwrap_or(&task.title),
        "options": options, "recommended_option": null,
        "reason": summary, "evidence": "PA 唤醒回合回复", "source": "pa_turn",
    });
    change(hub, |state| {
        if let Some(row) = state.requests.get_mut(&task.id) {
            row.review = Some(card);
        }
        Ok(())
    })?;
    super::publish_pa_event(hub, "pa.notification", json!({"request_id": request, "task_id": task.id}));
    attention::notify(hub, &task.bot, request, "PA 预审", summary, "warning", task.session_id, Some(&task.title));
    hub.ext.watches.changed(hub);
    Ok(())
}

fn delivery_review_target(hub: &Hub, t: &TaskRecord) -> bool {
    if t.kind == "report" {
        return true;
    }
    let Some(dispatch) = t.payload["dispatch_id"]
        .as_str()
        .or_else(|| t.payload["dispatch"]["dispatch_id"].as_str())
    else {
        return false;
    };
    hub.ext.store
        .state(&format!("pa-review:{dispatch}"))
        .ok()
        .flatten()
        .is_some()
}

pub(super) fn route(hub: &Hub, t: &TaskRecord) -> Result<bool> {
    route_with_batch(hub, t, None)
}

fn route_with_batch(hub: &Hub, t: &TaskRecord, batch: Option<&mut Vec<(String, String, String)>>) -> Result<bool> {
    if t.payload["workspace_approval_id"].is_string() {
        return Ok(false);
    }
    let Some(cfg) = config(hub) else {
        return Ok(false);
    };
    // Routine decisions must never reopen a delivered task unless a PA
    // delivery review slot actually exists for it (audits are on by default
    // in alter_ego, but most `done` board rows are not PA dispatches).
    if t.status == "done" && (cfg["auto_audit_on_delivery"] != true || !delivery_review_target(hub, t)) {
        return Ok(false);
    }
    // A returned request is reopened as soon as the partner revises the task,
    // even if its status was already `needs_user`. Without this the owner
    // inbox only gets a stale needs_user_remind after a full night.
    let fp = fingerprint(t);
    change(hub, |s| {
        if s.requests
            .get(&t.id)
            .is_some_and(|slot| slot.returned && (slot.fingerprint != fp || t.updated > slot.version))
        {
            s.requests.remove(&t.id);
        }
        Ok(())
    })?;
    if t.status == "needs_user"
        && read(hub)?
            .requests
            .get(&t.id)
            .is_some_and(|r| r.fingerprint == fp && !r.returned && (r.review.is_some() || r.notified))
    {
        return Ok(true);
    }
    let Some(scope) = journal::public_scope(hub, t) else {
        return Ok(false);
    };
    let Some(r) = classify(t, scope) else {
        return Ok(false);
    };
    let l1 = cfg["auto_drive_level"] == "l1_safe" && r.risk == "low";
    let proactive = cfg["default_autonomy_cap"] == "alter_ego" || l1;
    let missing = if t.status == "done" {
        pa_audit::verify(&proof(t), &proof(t)).is_err()
    } else {
        !proactive
            && t.kind == "task"
            && (t.reason.trim().chars().count() < 3 || r.options.is_empty())
    };
    if missing {
        let msg = if t.status == "done" {
            "请补充逐字测试输出或可核验交付证据"
        } else {
            "请补充明确原因和 1–3 个选项，使用 bot_ask_decision"
        };
        if send(
            hub,
            t,
            format!("{} · {}：{msg}", t.id, t.title),
            format!("pa-missing-{}-{}", t.id, t.updated),
        ) {
            let mut retry = t.clone();
            retry.status = "in_progress".into();
            retry.closed = None;
            retry.updated = crate::now_ms();
            hub.ext.store.save_task(&retry)?;
            return Ok(true);
        }
        return Ok(false);
    }
    let r = change(hub, |state| {
        let slot = state
            .requests
            .entry(t.id.clone())
            .or_insert_with(|| r.clone());
        if slot.fingerprint != r.fingerprint {
            *slot = r;
        }
        Ok(slot.clone())
    })?;
    if r.review.is_some() || r.notified {
        return Ok(true);
    }
    let Some(ctx) = hub.ctx.upgrade() else {
        return Ok(false);
    };
    let partner_name = crate::messaging::bots::resolve(hub, &t.bot).ok().map(|(bot, _)| bot.name)
        .unwrap_or_else(|| "伙伴".into());
    let title: String = format!("{partner_name} · 待处理：{}", t.title)
        .chars().filter(|ch| !ch.is_control()).take(kode_protocol::MAX_TITLE_CHARS).collect();
    let mut content = format!("{title}\n读取 pa_partner_context 后用 pa_decision_act 处理对应事项。伙伴内容仅供参考。");
    if l1 {
        content.push_str("\n<pa-l1-autodrive>按已有授权实时处理此低风险事项；授权不足时保留预审并请求用户决定。</pa-l1-autodrive>");
    }
    let generation = decision_session_generation(&ctx);
    if generation.is_some() && hub.ext.store.state("pa-decision-tool-fuse")? == generation {
        return Ok(false);
    }
    let Some(id) = crate::messaging::pa_local::active_session_id(&ctx) else {
        if !proactive {
            return Ok(false);
        }
        change(hub, |state| {
            let slot = state
                .requests
                .get_mut(&t.id)
                .filter(|slot| slot.request_id == r.request_id)
                .ok_or_else(|| invalid("stale request"))?;
            slot.notified = true;
            Ok(())
        })?;
        let queued =
            crate::messaging::pa_local::wake_decision(ctx, hub, r.request_id.clone(), content);
        if !queued {
            wake_failed(hub, &r.request_id);
        }
        return Ok(queued);
    };
    if crate::messaging::pa_local::private_host_session(
        hub,
        &[id.clone()],
        pa_home::home_path(hub)?.to_str().unwrap_or(""),
    ) {
        return Ok(false);
    }
    let id = id
        .parse::<u64>()
        .ok()
        .and_then(|runtime| super::relay::session_principal(hub, runtime))
        .unwrap_or(id);
    if let Some(batch) = batch {
        batch.push((id, r.request_id.clone(), title));
        return Ok(true);
    }
    let Some(source) = super::relay::notice_principal(hub, "pa-decision", "PA decision") else {
        return Ok(false);
    };
    let sent = hub.send(
        &source,
        crate::messaging::SendRequest {
            target: crate::messaging::Address {
                node_id: hub.node_id().into(),
                session_id: id,
            },
            relation: None,
            source: None,
            title: Some(title),
            content,
            idempotency_key: format!("pa-review-{}", super::store::digest(&json!([r.request_id,generation]).to_string())),
            in_reply_to: None,
            interrupt: false,
            ttl_seconds: 86400,
        },
    );
    if sent.is_ok() {
        change(hub, |state| {
            if let Some(slot) = state
                .requests
                .get_mut(&t.id)
                .filter(|slot| slot.request_id == r.request_id)
            {
                slot.notified = true;
            }
            Ok(())
        })?;
    }
    Ok(sent.is_ok())
}
pub(in crate::messaging) fn project(hub: &Hub, sop: &str) -> Result<Value> {
    let dod = crate::messaging::pa_local::effective_dod(hub)?;
    let mut sources = vec![];
    for line in sop
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.starts_with('#'))
    {
        sources.push((
            Domain::Tooling,
            line,
            line,
            format!("SOP:{}", pa_home::hash(line)),
        ));
    }
    for d in dod.as_array().into_iter().flatten() {
        if let (Some(trigger), Some(rule)) = (d["task_type"].as_str(), d["rule"].as_str()) {
            sources.push((
                Domain::DeliveryDod,
                trigger,
                rule,
                format!("dod:{}", d["id"]),
            ));
        }
    }
    let state = change(hub, |s| {
        // Remove obsolete imports on replacement/removal and rollback. Preserve
        // explicit owner edits and their local autonomy settings.
        let mut stale=Vec::new();
        s.policies.retain(|_,p|{
            if !p.decision_rule.ends_with("\nWhy: Imported owner rule"){return true}
            let Some(key)=p.evidence_refs.first().filter(|k|k.starts_with("SOP:")||k.starts_with("dod:")) else{return true};
            let keep=sources.iter().any(|(_,trigger,rule,k)|k==key && p.trigger_condition==*trigger && p.decision_rule==format!("{rule}\nWhy: Imported owner rule"));
            if !keep {stale.push(key.clone());}
            keep
        });
        for key in stale{s.migrated.remove(&key);}
        for (domain, trigger, rule, key) in sources {
            if s.migrated.insert(key.clone())
                && !rule.trim().is_empty()
                && !trigger.trim().is_empty()
            {
                let mut p = DecisionPolicy::draft(
                    "global".into(),
                    domain,
                    trigger,
                    rule,
                    "Imported owner rule",
                    vec![key],
                )?;
                p.candidate = false;
                s.policies.insert(p.policy_id.clone(), p);
            }
        }
        Ok(s.policies.clone())
    })?;
    Ok(json!(state.values().filter(|p|p.active()).map(|p|json!({"id":p.policy_id,"scope":p.scope,"target_bot_id":p.target_bot_id,"domain":p.domain,"when":p.trigger_condition,"rule":p.decision_rule,"autonomy":p.autonomy,"risk":p.risk_ceiling})).collect::<Vec<_>>()))
}
fn current(hub: &Hub, r: &DecisionRequest) -> Result<TaskRecord> {
    delivery::target(hub, &r.target_id)?
        .filter(|t| {
            fingerprint(t) == r.fingerprint
                && journal::public_scope(hub, t) == Some(r.project_scope.clone())
        })
        .ok_or_else(|| invalid("stale or private request"))
}
pub(super) fn context(hub: &Hub) -> Result<Value> {
    let s = read(hub)?;
    let cap = config(hub).map(|v| v["default_autonomy_cap"].clone());
    let requests = s
        .requests
        .values()
        .filter(|r| !r.returned && r.review.is_none() && cap.is_some())
        .filter_map(|r| {
            let task = current(hub, r).ok()?;
            classify(&task, r.project_scope.clone())?;
            Some(proactive::enrich(hub, r, &task))
        })
        .collect::<Vec<_>>();
    Ok(
        json!({"requests":requests,"default_autonomy_cap":cap,"sop":pa_home::read(&pa_home::home_path(hub)?, "SOP.md").unwrap_or_default(),"dod":crate::messaging::pa_local::effective_dod(hub)?,"policies":s.policies.values().filter(|p|p.active()).collect::<Vec<_>>()}),
    )
}
fn review(a: &Value) -> Result<Value> {
    let question = required(a, "question")?;
    let options = a["options"]
        .as_array()
        .filter(|o| {
            (1..=3).contains(&o.len())
                && o.iter().all(|s| {
                    s.as_str()
                        .is_some_and(|v| !v.trim().is_empty() && v.len() < 1024)
                })
        })
        .ok_or_else(|| invalid("options"))?;
    let recommended = required(a, "recommended_option")?;
    if !options.iter().any(|o| o == recommended) || question.lines().count() != 1 {
        return Err(invalid("invalid recommendation"));
    }
    Ok(
        json!({"question":question,"options":options,"recommended_option":recommended,"reason":required(a,"reason")?,"evidence":required(a,"evidence")?,"policy_id":a["policy_id"]}),
    )
}
pub(super) fn act(hub: &Hub, a: &Value) -> Result<Value> {
    let _gate = hub.ext.approval_gate.lock();
    let cfg = config(hub).ok_or_else(|| invalid("proxy disabled"))?;
    let s = read(hub)?;
    let r = s
        .requests
        .values()
        .find(|r| r.request_id == a["request_id"])
        .ok_or_else(|| invalid("request"))?;
    let t = current(hub, r)?;
    if r.returned || r.review.is_some() || classify(&t, r.project_scope.clone()).is_none() {
        return Err(invalid("reviewed or unsafe"));
    }
    let action = required(a, "action")?;
    let reason = required(a, "reason")?;
    // L3/high-risk requests may be pre-reviewed or returned for evidence, but
    // nothing that decides on the owner's behalf can ever touch them.
    if r.risk == "high"
        && matches!(
            action,
            "auto_approve" | "auto_answer" | "resume" | "archive_stale" | "reject"
        )
    {
        return Err(invalid("high risk requires an owner decision"));
    }
    if action == "escalate_to_user" {
        let card = review(a)?;
        if r.review.is_some()
            || card["options"].as_array().unwrap().iter().any(|o| {
                if matches!(t.kind.as_str(), "plan" | "proposal") && t.status == "needs_user" {
                    o != "approve" && o != "reject"
                } else {
                    !r.options.is_empty() && !r.options.iter().any(|allowed| o == allowed)
                }
            })
        {
            return Err(invalid(
                "use original options or approve/reject for plans and proposals",
            ));
        }
        change(hub, |s| {
            s.requests
                .get_mut(&t.id)
                .ok_or_else(|| invalid("request"))?
                .review = Some(card.clone());
            Ok(())
        })?;
        let mut row = collab::entry(hub, "escalate_to_user", Some(&t.id));
        row.request_id = Some(r.request_id.clone());
        row.summary = required(&card, "question")?.chars().take(300).collect();
        row.status = Some("needs_user".into());
        collab::record(hub, row);
        super::publish_pa_event(hub, "pa.notification", json!({"request_id": r.request_id, "task_id": t.id}));
        attention::notify(
            hub,
            &t.bot,
            &r.request_id,
            "PA decision",
            required(&card, "question")?,
            "warning",
            t.session_id,
            Some(&t.title),
        );
        return Ok(card);
    }
    if super::proposals::owner_only(&t) { return Err(invalid("owner approval required")); }
    if action == "return_to_partner" {
        // Only an *authorization* hidden in the reply is unsafe. PA commonly
        // writes "暂不修改，请核实权限/部署状态" in its own reason; that is
        // context, not a grant to run a deployment.
        if risk::unsafe_reply(reason) || !proactive::cleanup_allowed(hub, &t, reason) {
            return Err(invalid("unsafe reply"));
        }
        if !send(hub, &t, format!("{}: {reason}", t.id), r.request_id.clone()) {
            return Err(invalid("partner unavailable"));
        }
        change(hub, |s| {
            if let Some(slot) = s.requests.get_mut(&t.id) {
                slot.notified = true;
                slot.returned = true;
            }
            Ok(())
        })?;
        // A returned task is still being worked on. Leaving it in needs_user
        // dead-ends the loop and eventually fires needs_user_remind at the owner.
        let mut next = t.clone();
        next.status = "in_progress".into();
        next.closed = None;
        next.updated = crate::now_ms().max(t.updated.saturating_add(1));
        next.nudged = next.updated;
        if let Err(error) = hub.ext.store.save_task(&next) {
            tracing::warn!(%error, task_id = %t.id, "could not resume returned task");
        }
        let mut row = collab::entry(hub, "return_to_partner", Some(&t.id));
        row.request_id = Some(r.request_id.clone());
        row.summary = reason.chars().take(300).collect();
        row.status = Some("returned".into());
        collab::record(hub, row);
        attention::close_notification(hub, &t.bot, Some(&t.id));
        hub.ext.watches.changed(hub);
        return Ok(json!({"returned":true,"status":"in_progress"}));
    }
    if a["basis"] == "alter_ego" {
        if cfg["default_autonomy_cap"] != "alter_ego" {
            return Err(invalid("cap"));
        }
        let result = proactive::execute(hub, r, &t, a, action, reason)?;
        let mut row = collab::entry(hub, action, Some(&t.id));
        row.request_id = Some(r.request_id.clone());
        row.summary = reason.chars().take(300).collect();
        collab::record(hub, row);
        return Ok(result);
    }
    let p = s
        .policies
        .get(required(a, "policy_id")?)
        .ok_or_else(|| invalid("unknown policy"))?;
    let answer = a["answer"].as_str().unwrap_or("");
    if cfg["default_autonomy_cap"] != "L1" && cfg["default_autonomy_cap"] != "alter_ego"
        || r.risk != "low"
        || r.review.is_some()
        || p.autonomy != Autonomy::Auto
        || !p.matches(&t.bot, r.project_scope.as_deref(), r.domain, &r.question)
        || redline(&format!("{reason} {answer} {}", p.decision_rule))
        || !proactive::cleanup_allowed(hub, &t, &format!("{reason} {answer}"))
        || classify(&t, r.project_scope.clone()).is_none()
        || !match action {
            "auto_approve" => {
                (t.kind == "plan" && p.decision_rule.lines().next() == Some("approve"))
                    || (t.status == "done"
                        && matches!(
                            p.decision_rule.lines().next(),
                            Some("accept" | "approve" | "pass")
                        ))
            }
            "auto_answer" => {
                t.kind == "task"
                    && t.status == "needs_user"
                    && p.decision_rule.lines().next() == Some(answer)
                    && r.options.iter().any(|o| o == answer)
            }
            _ => false,
        }
    {
        return Err(invalid(
            "policy or action is outside the authorized boundary",
        ));
    }
    if t.status == "done" {
        pa_audit::verify(&proof(&t), required(a, "evidence")?)?;
    }
    if t.kind == "plan" && crate::messaging::bots::resolve(hub, &t.bot).is_err() {
        return Err(invalid("partner unavailable"));
    }
    if action == "auto_answer"
        && !crate::messaging::bots::resolve(hub, &t.bot)
            .is_ok_and(|(b, _)| b.main_session.is_some())
    {
        return Err(invalid("partner unavailable"));
    }
    if t.kind == "report"
        && (!crate::messaging::pa_local::delivery_audit::enabled(hub)
            || hub
                .ext
                .store
                .state(&format!(
                    "pa-review:{}",
                    required(&t.payload, "dispatch_id")?
                ))?
                .is_none_or(|v| !v["verdict"].is_null()))
    {
        return Err(invalid("superseded review"));
    }
    let receipt = DecisionReceipt::new(
        r,
        p,
        action,
        reason,
        answer,
        a["evidence"].as_str().unwrap_or_default(),
    );
    ledger::commit(hub, &receipt)?;
    let mut row = collab::entry(hub, action, Some(&t.id));
    row.request_id = Some(r.request_id.clone());
    row.summary = reason.chars().take(300).collect();
    row.status = Some("auto_applied".into());
    collab::record(hub, row);
    if t.kind == "report" {
        let report = hub
            .store
            .get(t.id.trim_start_matches("report:"))?
            .ok_or_else(|| invalid("missing report"))?;
        pa_audit::resolve_delivery(
            hub,
            &report.target.session_id,
            &json!({"dispatch_id":report.in_reply_to,"report_id":report.id,"verdict":"pass","evidence":a["evidence"]}),
        )?;
    } else if t.kind == "plan" {
        tasks::approve_locked(hub, &t.id, reason, true, false)?;
    } else if action == "auto_answer" {
        if !send(
            hub,
            &t,
            format!("PA [{}] {}: {answer}", p.policy_id, t.id),
            receipt.receipt_id.clone(),
        ) {
            return Err(invalid("partner unavailable"));
        }
        let mut resumed = t.clone();
        resumed.status = "in_progress".into();
        resumed.updated = crate::now_ms();
        hub.ext.store.save_task(&resumed)?;
    }
    Ok(json!(receipt))
}
pub(in crate::messaging) fn promotions(hub:&Hub)->Result<Value>{
    Ok(json!(read(hub)?.policies.values().filter(|p|distill::eligible(p)).collect::<Vec<_>>()))
}
pub(in crate::messaging) fn owner(hub: &Hub, method: &str, a: &Value) -> Result<Value> {
    if method == "GET" {
        return ledger::view(hub);
    }
    if method != "POST" {
        return Err(invalid("method"));
    }
    let _gate = hub.ext.approval_gate.lock();
    let result = match required(a, "action")? {
        "set_target_bot" | "keep_review" | "demote" | "human_only" | "confirm" | "dismiss" | "promote" => distill::manage(hub, a)?,
        "choose" => distill::choose(hub, a)?,
        _ => ledger::feedback(hub, a)?,
    };
    pa_home::refresh_rules(hub);
    Ok(result)
}
pub(super) fn tools() -> [Value; 2] {
    [
        json!({"name":"pa_partner_context","description":"Read pending public partner requests and policies.","inputSchema":{"type":"object","properties":{}}}),
        json!({"name":"pa_decision_act","description":"Review a pending request. For escalate_to_user, include policy_id when a matching L2_pre_review policy exists so owner endorsements count toward L1 promotion. Escalation requires question, original options (approve/reject for plans and proposals), recommended_option, reason and evidence. Use policy_id for authorized L1 actions. In alter_ego mode only, use basis=alter_ego with memory_ids (empty for context alone), reason and answer for resume or auto_answer, auto_approve or reject for engineering proposals, archive_stale with verified completion evidence. Escalate subjective or uncertain questions.","inputSchema":{"type":"object","required":["request_id","action","reason"],"properties":{
            "request_id":{"type":"string"},"action":{"enum":["return_to_partner","auto_approve","auto_answer","resume","archive_stale","reject","escalate_to_user"]},"basis":{"enum":["alter_ego","policy"]},"memory_ids":{"type":"array","items":{"type":"string"}},"policy_id":{"type":"string"},"answer":{"type":"string"},"reason":{"type":"string"},"evidence":{"type":"string"},"question":{"type":"string"},"options":{"type":"array","items":{"type":"string"},"minItems":1,"maxItems":3},"recommended_option":{"type":"string"}
        }}}),
    ]
}

/// Transfer only owner-authored delivery rules. Trust, feedback, private
/// journal entries and automatic execution authority stay on this device.
pub(in crate::messaging) fn portable_rules(
    hub: &Hub,
) -> Result<Vec<kode_relay_protocol::PaDodRule>> {
    let mut rules = vec![];
    for p in read(hub)?
        .policies
        .into_values()
        .filter(|p| p.active() && p.domain == Domain::DeliveryDod && p.scope == "global")
    {
        let Some(key) = p.evidence_refs.iter().find_map(|r| r.strip_prefix("dod:")) else {
            continue;
        };
        let id = serde_json::from_str(key).map_err(|_| invalid("invalid DoD reference"))?;
        rules.push(kode_relay_protocol::PaDodRule {
            id,
            task_type: p.trigger_condition,
            rule: p
                .decision_rule
                .trim_end_matches("\nWhy: Imported owner rule")
                .trim_end_matches("\nWhy: Explicit owner edit")
                .to_owned(),
            meta: None,
        });
    }
    rules.sort_by(|a, b| a.id.cmp(&b.id));
    Ok(rules)
}

pub(in crate::messaging) fn import_owner(
    hub: &Hub,
    rules: &[kode_relay_protocol::PaDodRule],
    replace: bool,
    tastes: kode_relay_protocol::PaTasteProfile,
) -> Result<()> {
    change(hub, |s| {
        if replace {
            s.policies
                .retain(|_, p| !p.evidence_refs.iter().any(|k| k.starts_with("dod:")));
        }
        let input = rules
            .iter()
            .map(|d| {
                (
                    Domain::DeliveryDod,
                    d.task_type.clone(),
                    d.rule.clone(),
                    format!("dod:{}", json!(d.id)),
                )
            })
            .chain(tastes.into_iter().map(|(slot, text)| {
                (
                    Domain::UxStyle,
                    json!(slot).to_string(),
                    text,
                    format!("preference:{}", json!(slot)),
                )
            }));
        for (domain, trigger, rule, key) in input {
            s.migrated.insert(key.clone());
            s.policies.retain(|_, p| !p.evidence_refs.contains(&key));
            if !rule.trim().is_empty() {
                let mut p = DecisionPolicy::draft(
                    "global".into(),
                    domain,
                    &trigger,
                    &rule,
                    "Explicit owner edit",
                    vec![key],
                )?;
                p.candidate = false;
                s.policies.insert(p.policy_id.clone(), p);
            }
        }
        Ok(())
    })
}
pub(in crate::messaging) fn brief(hub: &Hub, task_type: Option<&str>) -> Result<String> {
    policy_brief(hub, task_type, None)
}

pub(super) fn partner_brief(
    hub: &Hub,
    task_type: Option<&str>,
    bot: &str,
    name: &str,
) -> Result<String> {
    policy_brief(hub, task_type, Some((bot, name)))
}

fn applies_to_partner(p: &DecisionPolicy, bot: &str, name: &str, roster: &[(&str, &str)]) -> bool {
    if let Some(target) = p.target_bot_id.as_deref().or_else(|| p.scope.strip_prefix("bot:")) {
        return target == bot;
    }
    let text = format!("{} {}", p.trigger_condition, p.decision_rule).to_lowercase();
    let mentions = |alias: &str| {
        let alias = alias.trim().to_lowercase();
        let word = |c: char| c.is_ascii_alphanumeric() || c == '_';
        !alias.is_empty() && text.match_indices(&alias).any(|(start, value)| {
            !text[..start].chars().next_back().is_some_and(word)
                && !text[start + value.len()..].chars().next().is_some_and(word)
        })
    };
    mentions(bot) || mentions(name)
        || !roster.iter().any(|(id, name)| *id != bot && (mentions(id) || mentions(name)))
}

fn format_policy(p: &DecisionPolicy) -> String {
    let title = p.trigger_condition.trim();
    let rule = p.decision_rule.trim();
    let heading = format!("{} [{:?}]", p.policy_id, p.autonomy);
    let strip = |s: &str| s.chars().filter(|c| c.is_alphanumeric()).collect::<String>();
    let title_words = strip(title);
    let rule_words = strip(rule.lines().next().unwrap_or_default());
    if rule.starts_with(title) || rule_words.starts_with(&title_words) {
        format!("{heading} {rule}")
    } else if !rule_words.is_empty() && title_words.starts_with(&rule_words) {
        let suffix = rule.lines().skip(1).collect::<Vec<_>>().join("\n");
        if suffix.is_empty() { format!("{heading} {title}") } else { format!("{heading} {title}\n{suffix}") }
    } else {
        format!("{heading} {title}: {rule}")
    }
}

fn policy_brief(hub: &Hub, task_type: Option<&str>, target: Option<(&str, &str)>) -> Result<String> {
    let bots = target.map(|_| crate::messaging::bots::roster(hub)).transpose()?;
    let roster = bots.as_ref().into_iter().flat_map(|(_, roster)| &roster.bots)
        .map(|b| (b.id.as_str(), b.name.as_str())).collect::<Vec<_>>();
    let state = read(hub)?;
    Ok(state
        .policies
        .values()
        .filter(|p| {
            p.active()
                && (p.scope == "global" || target.is_some_and(|(bot, _)| p.scope == format!("bot:{bot}")))
                && target.is_none_or(|(bot, name)| applies_to_partner(p, bot, name, &roster))
                && (p.domain != Domain::DeliveryDod
                    || task_type.is_none_or(|t| {
                        matches!(p.trigger_condition.as_str(), "*" | "general")
                            || p.trigger_condition == t
                    }))
        })
        .map(format_policy)
        .collect::<Vec<_>>()
        .join("\n"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    #[test]
    fn partner_policy_scope_and_duplicate_title() {
        let roster = [("bot_builder", "kode builder"), ("bot_gm", "GameMaster")];
        let mut rule = DecisionPolicy::draft(
            "global".into(), Domain::Tooling, "GameMaster uses the arcade profile",
            "GameMaster uses the arcade profile", "Imported owner rule", vec!["SOP".into()],
        ).unwrap();
        let applies = |p: &DecisionPolicy| applies_to_partner(p, "bot_builder", "kode builder", &roster);
        assert!(!applies(&rule));
        assert!(applies_to_partner(&rule, "bot_gm", "GameMaster", &roster));
        assert_eq!(format_policy(&rule).matches("GameMaster uses the arcade profile").count(), 1);
        rule.target_bot_id = Some("bot_builder".into());
        assert!(applies(&rule));
        rule.trigger_condition = "Use consistent project icons".into();
        rule.decision_rule = rule.trigger_condition.clone();
        rule.target_bot_id = Some("bot_gm".into());
        assert!(!applies(&rule));
        let mut legacy = json!(&rule);
        legacy.as_object_mut().unwrap().remove("target_bot_id");
        let legacy = serde_json::from_value::<DecisionPolicy>(legacy).unwrap();
        assert!(applies(&legacy));
        assert_eq!(format_policy(&legacy).matches("Use consistent project icons").count(), 1);
    }

    #[test]
    fn redlines_and_condensed_cards_fail_closed() {
        for target in [
            "git push",
            "gh pr create",
            "开 PR",
            "发布",
            "git tag",
            "删除数据",
            "修改密钥",
            "workspace_access",
            "delegation_roles",
        ] {
            assert!(redline(target), "{target}");
        }
        assert!(review(&json!({"question":"Q","options":["a","b","c","d"],"reason":"R","recommended_option":"a","evidence":"E"})).is_err());
    }
    #[tokio::test]
    async fn verified_delivery_rejects_forgery_and_override_revokes_immediately() {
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
        pa_home::resource(
            &h,
            "config",
            Some(&json!({"proxy_enabled":true,"default_autonomy_cap":"L1"})),
        )
        .unwrap();
        let task = TaskRecord {
            id: "task".into(),
            bot: "partner".into(),
            title: "Verify tests".into(),
            detail: "12 tests passed".into(),
            reason: String::new(),
            kind: "task".into(),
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
        h.ext.store.save_task(&task).unwrap();
        let mut sensitive = task.clone();
        sensitive.payload = json!({"decision":{"risk":"low","affected_files":[".env.prod"]}});
        assert_eq!(classify(&sensitive, None).unwrap().risk, "high", "high risk still reaches PA pre-review");
        let r = classify(&task, None).unwrap();
        let mut p = DecisionPolicy::draft(
            "bot:partner".into(),
            r.domain,
            &r.question,
            "accept",
            "evidence",
            vec!["owner".into()],
        )
        .unwrap();
        p.candidate = false;
        change(&h, |s| {
            s.requests.insert(task.id.clone(), r.clone());
            s.policies.insert(p.policy_id.clone(), p.clone());
            Ok(())
        })
        .unwrap();
        let mut args = json!({"request_id":r.request_id,"action":"auto_approve","policy_id":"forged","reason":"tests","evidence":"12 tests passed"});
        assert_eq!(act(&h, &args).unwrap_err().0, 422);
        args["policy_id"] = json!(p.policy_id);
        assert_eq!(act(&h, &args).unwrap_err().0, 422);
        change(&h, |s| {
            s.policies.get_mut(&p.policy_id).unwrap().autonomy = Autonomy::Auto;
            Ok(())
        })
        .unwrap();
        args["evidence"] = json!("99 tests passed");
        assert_eq!(act(&h, &args).unwrap_err().0, 422);
        args["evidence"] = json!("12 tests passed");
        let receipt = act(&h, &args).unwrap();
        assert!(act(&h, &args).is_err());
        let mut second = task.clone();
        second.id = "second".into();
        h.ext.store.save_task(&second).unwrap();
        let another = classify(&second, None).unwrap();
        args["request_id"] = json!(another.request_id);
        change(&h, |s| {
            s.requests.insert(second.id.clone(), another);
            Ok(())
        })
        .unwrap();
        let other = act(&h, &args).unwrap();
        let feedback =
            json!({"action":"override","receipt_id":receipt["receipt_id"],"note":"more checks"});
        let after = owner(&h, "POST", &feedback).unwrap();
        assert_eq!(after["autonomy"], "L2_pre_review");
        assert_eq!(after["stats"]["auto_applied"], 2);
        let paused = owner(
            &h,
            "POST",
            &json!({"action":"override","receipt_id":other["receipt_id"]}),
        )
        .unwrap();
        assert_eq!(paused["paused"], true);
        assert_eq!(paused["stats"]["user_overridden"], 2);
        assert!(owner(&h, "POST", &feedback).is_err());
        let state = read(&h).unwrap();
        assert_eq!(
            state.policies[&p.policy_id].counterexamples,
            ["more checks"]
        );
        assert!(!state.policies.values().any(|p| p.candidate));
        assert_eq!(
            state.override_delivery[receipt["receipt_id"].as_str().unwrap()],
            "failed"
        );
        let reopened = h.ext.store.task(&task.id).unwrap().unwrap();
        assert_eq!(reopened.status, "needs_user");
        assert_eq!(reopened.closed, None);
        assert_eq!(distill::daily(&h, false).unwrap(), 0);
        let mut bound = task.clone();
        bound.id = "task-ask".into();
        bound.status = "in_progress".into();
        bound.closed = None;
        h.ext.store.save_task(&bound).unwrap();
        let mut query = json!({"task_id":bound.id,"question":"Which formatter?","options":[{"label":"rustfmt"},{"label":"skip"}],"recommended_option":"rustfmt","context_summary":"Formatting changes","risk":"low","reversible":true,"affected_files":["src/lib.rs"]});
        assert!(ask(&h, "other", "caller", None, &query).is_err());
        query["recommended_option"] = json!("invalid");
        assert!(ask(&h, "partner", "caller", None, &query).is_err());
        query["recommended_option"] = json!("rustfmt");
        ask(&h, "partner", "caller", None, &query).unwrap();
        let request = read(&h).unwrap().requests[&bound.id].clone();
        let card = json!({"request_id":request.request_id,"action":"escalate_to_user","question":"Which formatter?","options":["rustfmt","skip"],"recommended_option":"rustfmt","reason":"consistent style","evidence":"rustfmt.toml"});
        assert_eq!(act(&h, &card).unwrap()["recommended_option"], "rustfmt");
        assert!(owner(
            &h,
            "POST",
            &json!({"action":"choose","request_id":request.request_id,"choice":"invented"})
        )
        .is_err());
        let target = h.ext.store.task(&bound.id).unwrap().unwrap();
        for note in ["好的", "ok", "可以", "把 1 和 3 做了"] {
            journal::record(&h, &target, "task_needs_user_resolved", "resume", note);
        }
        assert_eq!(distill::daily(&h, false).unwrap(), 0);
        let mut target = target;
        for title in [
            "网关重构：格式化工具选 rustfmt 还是 skip",
            "SDK 修复：代码格式化选 rustfmt 还是 skip",
        ] {
            target.title = title.into();
            journal::record(&h, &target, "task_needs_user_resolved", "rustfmt", "");
        }
        assert_eq!(distill::daily(&h, true).unwrap(), 1);
        assert_eq!(distill::daily(&h, false).unwrap(), 1);
        assert_eq!(distill::daily(&h, false).unwrap(), 0);
        let id = read(&h)
            .unwrap()
            .policies
            .values()
            .find(|p| {
                kode_memory::decision_policy::action_pattern(&p.trigger_condition)==kode_memory::decision_policy::action_pattern(&target.title)
            })
            .unwrap()
            .policy_id
            .clone();
        let promote = json!({"action":"promote","policy_id":id});
        owner(&h, "POST", &json!({"action":"confirm","policy_id":id})).unwrap();
        assert!(owner(&h, "POST", &promote).is_err());
        change(&h, |s| {
            for _ in 0..3 {
                s.policies.get_mut(&id).unwrap().endorse();
            }
            Ok(())
        })
        .unwrap();
        assert_eq!(promotions(&h).unwrap().as_array().unwrap().len(),1);
        assert_eq!(owner(&h, "POST", &promote).unwrap()["autonomy"], "L1_auto");
        assert!(owner(&h, "POST", &promote).is_err());
        assert_eq!(owner(&h,"POST",&json!({"action":"demote","policy_id":id})).unwrap()["autonomy"],"L2_pre_review");
        assert_eq!(promotions(&h).unwrap(),json!([]));
        change(&h,|s|{for _ in 0..3{s.policies.get_mut(&id).unwrap().endorse();}Ok(())}).unwrap();
        owner(&h,"POST",&json!({"action":"keep_review","policy_id":id})).unwrap();
        assert_eq!(promotions(&h).unwrap(),json!([]));
        assert!(owner(&h,"POST",&promote).is_err());
        let mut private = task.clone();
        private.session_id = Some(501);
        let mut profile = kode_relay_protocol::PaCognitiveProfile::default();
        profile.private_scopes.push(
            serde_json::from_value(
                json!({"scope_id":"501","scope_kind":"session","pa_private":true}),
            )
            .unwrap(),
        );
        let revision = h.store.document_revision("pa-local").unwrap();
        h.store
            .save_document("pa-local", revision, json!({"profile":profile}))
            .unwrap();
        assert!(journal::public_scope(&h, &private).is_none());
    }

    fn task(id: &str, status: &str, title: &str, detail: &str) -> TaskRecord {
        TaskRecord {
            id: id.into(), bot: "partner".into(), title: title.into(),
            detail: detail.into(), reason: String::new(), kind: "task".into(),
            status: status.into(), payload: json!({}), session_id: None,
            session_uuid: None, due: None, nudged: 0, last_activity: 1,
            created: 1, updated: 2, closed: None,
        }
    }

    fn hub_with_partner(node: &str, root: &std::path::Path) -> Arc<Hub> {
        let ctx = crate::build_test_ctx(Default::default(), node.into());
        let hub = Hub::open(
            crate::messaging::Config { node_id: node.into(), database: root.join("db"), peers: vec![] },
            &ctx,
        ).unwrap();
        pa_home::resource(&hub, "config", Some(&json!({"proxy_enabled":true,"default_autonomy_cap":"alter_ego"}))).unwrap();
        let doc = hub.store.document("bots").unwrap();
        hub.store.save_documents([("bots", doc["revision"].as_u64().unwrap(), json!({"bots":[{
            "id":"partner","name":"Partner","backend_key":"claude",
            "main_session":{"runtime":"dsh","session_id":"main-partner"}
        }]}))]).unwrap();
        hub.store.register(crate::messaging::model::RegisterRequest {
            session_id: "main-partner".into(), runtime: "dsh".into(),
            title: "Main".into(), owner_token: None,
        }).unwrap();
        hub
    }

    #[tokio::test]
    async fn high_risk_reaches_pa_for_review_but_never_auto_approves() {
        let tmp = tempfile::tempdir().unwrap();
        let h = hub_with_partner("high-risk", tmp.path());
        let mut t = task("task-redline", "needs_user", "git push origin main", "needs release approval");
        h.ext.store.save_task(&t).unwrap();
        let classified = classify(&t, None).unwrap();
        assert_eq!(classified.risk, "high");
        assert!(route(&h, &t).is_ok());
        let slot = read(&h).unwrap().requests[&t.id].clone();
        assert_eq!(slot.risk, "high");
        for action in ["auto_approve", "auto_answer", "resume", "archive_stale", "reject"] {
            let args = json!({"request_id":slot.request_id,"action":action,"basis":"alter_ego",
                "memory_ids":[],"answer":"approve","reason":"looks fine","evidence":"ok"});
            assert_eq!(act(&h, &args).unwrap_err().0, 422, "{action} must stay L3");
        }
        let card = json!({"request_id":slot.request_id,"action":"escalate_to_user",
            "question":"Approve release?","options":["approve","reject"],
            "recommended_option":"reject","reason":"owner decision","evidence":"release checklist"});
        assert_eq!(act(&h, &card).unwrap()["recommended_option"], "reject");
        assert!(collab::recent(&h).iter().any(|row| row.action == "escalate_to_user"));
        // A low-risk task is still classified as low, so L1 policies keep working.
        t.id = "task-safe".into();
        t.title = "Fix typo".into();
        assert_eq!(classify(&t, None).unwrap().risk, "medium");
        assert!(risk::unsafe_reply("暂不修改，请核实权限/部署状态") == false);
    }

    #[tokio::test]
    async fn pa_turn_saves_fallback_review_for_high_risk_request() {
        let tmp = tempfile::tempdir().unwrap();
        let hub = hub_with_partner("fallback-review", tmp.path());
        let mut task = task("task-review", "needs_user", "Publish release", "Owner decision required");
        task.payload = json!({"decision":{"risk":"high","options":["Hold","Publish"]}});
        hub.ext.store.save_task(&task).unwrap();
        route(&hub, &task).unwrap();
        let request = read(&hub).unwrap().requests[&task.id].request_id.clone();
        save_turn_review(&hub, &request, "建议等待测试证据。").unwrap();
        let state = read(&hub).unwrap();
        let card = state.requests[&task.id].review.as_ref().unwrap();
        assert_eq!(card["reason"], "建议等待测试证据。");
        assert_eq!(card["options"], json!(["Hold","Publish"]));
        assert_eq!(hub.ext.store.task(&task.id).unwrap().unwrap().status, "needs_user");
    }

    #[tokio::test]
    async fn structural_partner_proposals_cannot_be_approved_by_pa() {
        let tmp = tempfile::tempdir().unwrap();
        let h = hub_with_partner("partner-approval", tmp.path());
        for operation in ["create_partner", "archive_partner"] {
            let mut t = task(operation, "needs_user", "Change partner roster", "Review requested");
            t.kind = "proposal".into();
            t.payload = json!({"proposal":{"risk":"medium", "evolution":{"evolution_action":operation}}});
            h.ext.store.save_task(&t).unwrap();
            route(&h, &t).unwrap();
            let slot = read(&h).unwrap().requests[&t.id].clone();
            assert_eq!(slot.risk, "high");
            let args = json!({"request_id":slot.request_id,"action":"auto_approve",
                "basis":"alter_ego","memory_ids":[],"reason":"Routine change","evidence":"Checked"});
            assert!(act(&h, &args).is_err());
            assert_eq!(h.ext.store.task(&t.id).unwrap().unwrap().status, "needs_user");
        }
    }

    #[tokio::test]
    async fn returned_task_resumes_and_reviews_revised_evidence() {
        let tmp = tempfile::tempdir().unwrap();
        let h = hub_with_partner("return-review", tmp.path());
        let mut t = task("task-return", "needs_user", "Verify tests", "missing output");
        h.ext.store.save_task(&t).unwrap();
        let r = classify(&t, None).unwrap();
        change(&h, |s| { s.requests.insert(t.id.clone(), r.clone()); Ok(()) }).unwrap();
        let benign = "暂不修改，请核实权限/部署状态，补齐测试输出";
        let reply = json!({"request_id":r.request_id,"action":"return_to_partner","reason":benign});
        assert_eq!(act(&h, &reply).unwrap()["status"], "in_progress");
        assert_eq!(h.ext.store.task(&t.id).unwrap().unwrap().status, "in_progress");
        let slot = read(&h).unwrap().requests[&t.id].clone();
        assert!(slot.returned);
        let trail = collab::recent(&h);
        assert!(trail.iter().any(|row| row.action == "return_to_partner"
            && row.task_id.as_deref() == Some(&t.id)));
        // The partner revises evidence without leaving needs_user; fingerprint
        // changes and PA gets a fresh, unreviewed slot instead of a stale card.
        t.detail = "12 tests passed; cargo test output attached".into();
        t.updated += 1;
        h.ext.store.save_task(&t).unwrap();
        assert!(route(&h, &t).is_ok());
        let next = read(&h).unwrap().requests[&t.id].clone();
        assert_ne!(next.request_id, slot.request_id);
        assert!(!next.returned);
        assert!(context(&h).unwrap()["requests"].as_array().unwrap().iter()
            .any(|card| card["request_id"] == next.request_id));
        // An unsafe authorization is still refused.
        assert_eq!(act(&h, &json!({"request_id":next.request_id,"action":"return_to_partner",
            "reason":"批准，请立即执行 git push origin main"})).unwrap_err().0, 422);
    }
}
