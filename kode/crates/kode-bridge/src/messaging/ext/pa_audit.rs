use super::{
    session_tools::{session_keys, CallerCtx},
    Error, Result,
};
use crate::messaging::{pa_home::hash, pa_local, Hub};
use axum::http::StatusCode;
use serde_json::{json, Value};
mod github;
pub(in crate::messaging) fn pr_enabled(hub: &Hub) -> bool {
    crate::messaging::pa_home::home_path(hub).ok()
        .and_then(|dir| dir.canonicalize().ok())
        .and_then(|dir| crate::messaging::pa_home::config(&dir).ok())
        .is_some_and(|c| c["audit_github_prs"] == true)
}

fn public(hub: &Hub, session: &str, workspace: &str) -> bool {
    if session.is_empty() || !std::path::Path::new(workspace).is_absolute() {
        return false;
    }
    let Some(profile) = pa_local::reflection_profile(hub) else {
        return false;
    };
    let mut ids = session_keys(hub, session);
    ids.push(session.to_owned());
    ids.iter()
        .all(|id| !pa_local::is_incognito(id) && !pa_local::private(&profile, id, id, workspace))
}

fn key(bot: &str, cwd: &str, label: &str) -> String {
    let words = label.split_whitespace().collect::<Vec<_>>();
    format!("pa_direct:{}", hash(&json!([bot, cwd, words]).to_string()))
}

pub(super) fn association(
    hub: &Hub,
    caller: &CallerCtx,
    bot: &str,
    args: &Value,
    label: &str,
) -> Result<Option<(String, Option<String>)>> {
    let Some(cwd) = caller.cwd.as_deref() else {
        return Ok(None);
    };
    if !pr_enabled(hub)
        || !public(hub, &caller.session_id, cwd)
        || caller
            .runtime_id
            .is_some_and(|id| !public(hub, &id.to_string(), cwd))
        || args["link_node_id"].as_str().is_some_and(|node| {
            !hub.is_local_node(Some(node))
                && (!hub.routable(node) || !args["link_session"].is_string())
        })
        || args["link_session"]
            .as_str()
            .is_some_and(|s| !public(hub, s, cwd))
    {
        return Ok(None);
    }
    // Trace IDs can be inherited by sibling tasks. Never use one alone.
    if label.trim().is_empty() {
        return Ok(None);
    }
    let common = crate::messaging::worktrees::repository_common_dir(std::path::Path::new(cwd)).ok();
    let scope = common.as_deref().and_then(|p| p.to_str()).unwrap_or(cwd);
    let k = key(bot, scope, label);
    let mut found = None;
    if let Some(v) = hub.ext.store.state(&k)? {
        let Some(_) = v["source"]
            .as_str()
            .filter(|s| public(hub, s, v["workspace"].as_str().unwrap_or_default()))
        else {
            return Ok(None);
        };
        if let Some(id) = v["id"].as_str() {
            if let Some(task) = hub.ext.store.task(id)? {
                if task.bot == bot
                    && (task.closed.is_none() || args["status"] == "done" && task.status == "done")
                    && args["parent_task_id"].as_str() == task.payload["parent_task_id"].as_str()
                    && visible_task(hub, caller, &task)
                {
                    found = Some(id.to_owned());
                }
            }
        }
    }
    Ok(Some((k, found)))
}

pub(super) fn visible_task(hub: &Hub, caller: &CallerCtx, task: &super::store::TaskRecord) -> bool {
    let Some(cwd) = caller.cwd.as_deref() else {
        return false;
    };
    !task.payload["session_node_id"].is_string()
        && task
            .session_uuid
            .as_deref()
            .is_none_or(|s| public(hub, s, cwd))
        && task
            .session_id
            .is_none_or(|s| public(hub, &s.to_string(), cwd))
}

pub(super) fn inspect(
    hub: &Hub,
    caller: &CallerCtx,
    bot: &str,
    id: Option<&str>,
    identity: &str,
    args: &Value,
) -> Result<Option<Value>> {
    let Some(cwd) = caller.cwd.as_deref() else {
        return Ok(None);
    };
    let status = args["status"].as_str().unwrap_or_default();
    if !matches!(status, "needs_user" | "done") {
        return Ok(None);
    }
    let task = id.map(|id| hub.ext.store.task(id)).transpose()?.flatten();
    if task
        .as_ref()
        .is_some_and(|t| t.bot != bot || !visible_task(hub, caller, t) || t.status == status)
    {
        return Ok(None);
    }
    let detail = args["detail"]
        .as_str()
        .or_else(|| task.as_ref().map(|t| t.detail.as_str()))
        .unwrap_or_default();
    let url = detail
        .split_once("https://github.com/")
        .and_then(|(_, tail)| {
            let (repo, number) = tail.split_once("/pull/")?;
            let digits = number
                .chars()
                .take_while(char::is_ascii_digit)
                .collect::<String>();
            (!digits.is_empty() && !repo.contains(char::is_whitespace))
                .then(|| format!("https://github.com/{repo}/pull/{digits}"))
        });
    let Some(url) = url else {
        return Ok((detail.contains("PR Ready") || detail.contains("PR ready"))
            .then(|| json!({"missing":["GitHub PR URL"]})));
    };
    if status == "needs_user" && args["reason"].as_str().is_none_or(|s| s.trim().is_empty()) {
        return Ok(Some(
            json!({"missing":["owner decision or SOP approval reason"]}),
        ));
    }
    github::check(id.unwrap_or(identity), &url, cwd).map(Some)
}

#[test]
fn direct_key_scopes() {
    assert_eq!(
        key("b", "/repo", "one two"),
        key("b", "/repo", " one  two ")
    );
    assert_ne!(key("b", "/repo", "one"), key("c", "/repo", "one"));
    assert_ne!(key("b", "/repo", "one"), key("b", "/other", "one"));
}

mod board;
mod evidence;
pub(super) use evidence::verify;
pub(super) use board::board_done;
pub(in crate::messaging) use board::{board_claim, public_pair, NOTICE};

pub(in crate::messaging) mod hints;
pub(super) static REWORK_GATE: parking_lot::Mutex<()> = parking_lot::Mutex::new(());

pub(in crate::messaging) fn l1_delivery_guidance(hub: &Hub, dispatch: &str, report: &str) -> &'static str {
    if super::pa_proxy::risk::redline(report)
        || hub.ext.store.state(&super::pa_dispatch::rework_key(hub, dispatch)).ok().flatten()
            .is_some_and(|row| row["rework_round"].as_u64().unwrap_or_default() >= super::pa_dispatch::MAX_REWORK_ROUNDS)
    {
        return "";
    }
    let config = super::super::pa_home::home_path(hub).ok()
        .and_then(|dir| dir.canonicalize().ok())
        .and_then(|dir| super::super::pa_home::config(&dir).ok()).unwrap_or_default();
    if config["auto_drive_level"] != "l1_safe" {
        return "";
    }
    match (config["allow_auto_fix_tests"] == true, config["allow_auto_small_patch"] == true) {
        (true, true) => "
<pa-l1-autodrive>缺少单测或明确低风险小瑕疵时，实时调用 pa_partner_steer(mode=rework)。发布、推送、合入和破坏性操作须用户审批。</pa-l1-autodrive>",
        (true, false) => "
<pa-l1-autodrive>仅缺单测时，实时调用 pa_partner_steer(mode=rework)。其他修复交由用户决定。</pa-l1-autodrive>",
        (false, true) => "
<pa-l1-autodrive>仅明确低风险小瑕疵可调用 pa_partner_steer(mode=rework)。发布、推送、合入和破坏性操作须用户审批。</pa-l1-autodrive>",
        (false, false) => "",
    }
}

pub(in crate::messaging) fn resolve_delivery(
    hub: &Hub,
    source: &str,
    args: &Value,
) -> Result<Value> {
    let _guard = REWORK_GATE.lock();
    let conflict = |reason: &str| Error(StatusCode::CONFLICT, reason.into());
    let invalid = || conflict("PA review does not match the authenticated assignment or current report");
    if !pa_local::delivery_audit::enabled(hub) {
        return Err(conflict("PA delivery audit is disabled"));
    }
    let report_id = args["report_id"].as_str().or_else(|| args["message_id"].as_str())
        .ok_or_else(|| conflict("Missing report_id"))?;
    let report = hub.store.get(report_id)?.ok_or_else(|| conflict("Report message was not found"))?;
    if report.target.session_id != source {
        return Err(conflict("Report was not delivered to this PA session"));
    }
    // Resolve the board shortcut before authenticating its dispatch and participants.
    let explicit_task = args["task_id"].as_str()
        .map(|id| super::tasks::resolve_id(hub, id, None)
            .map_err(|e| conflict(&format!("Cannot resolve review task: {}", e.1))))
        .transpose()?
        .map(|id| hub.ext.store.task(&id))
        .transpose()?.flatten();
    let mut candidates = Vec::new();
    let mut parent = report.in_reply_to.clone();
    for _ in 0..=super::super::MAX_MESSAGE_HOPS {
        let Some(id) = parent else { break };
        let Some(message) = hub.store.get(&id)? else { break };
        if candidates.contains(&id) { break; }
        candidates.push(id);
        parent = message.in_reply_to;
    }
    let task_dispatch = if let Some(task) = explicit_task.as_ref() {
        if let Some(id) = task.payload["pa_dispatch"]["dispatch_id"].as_str() {
            Some(id.to_owned())
        } else if task.session_uuid.as_deref() == Some(report.source.session_id.as_str()) {
            hub.ext.store.state(&format!("pa-child-dispatch:{}", report.source.session_id))?
                .and_then(|id| id.as_str().map(str::to_owned))
        } else {
            None
        }
    } else {
        None
    };
    if let Some(id) = &task_dispatch {
        candidates.push(id.clone());
    }
    let associated = candidates.len();
    if report.source.session_id == NOTICE && hub.is_local_node(Some(&report.source.node_id)) {
        if let Ok([id, _]) = serde_json::from_str::<[String; 2]>(&report.content) {
            candidates.push(id);
        }
    }
    if let Some(id) = args["dispatch_id"].as_str() {
        // Board notices carry the dispatch ID in their stored review state.
        candidates.push(id.to_owned());
    }
    let mut found = None;
    for (index, id) in candidates.iter().enumerate() {
        let key = format!("pa-review:{id}");
        let old = hub.ext.store.state(&key)?;
        if let Some(state) = old.as_ref().filter(|state| state["report"] == report_id && state["board"] == true) {
            let Some(assignment) = hub.store.get(id)? else { continue };
            if assignment.source == report.target && report.source.session_id == NOTICE
                && hub.is_local_node(Some(&report.source.node_id)) {
                found = Some((id, key, state.clone(), assignment.target));
                break;
            }
        }
        if index >= associated { continue; }
        let Some(assignment) = hub.store.get(id)? else { continue };
        if assignment.source != report.target || report.created_at < assignment.created_at || assignment.target.node_id != report.source.node_id
            || (assignment.target != report.source
                && pa_local::accepted_child(&assignment) != Some(report.source.session_id.as_str()))
        {
            continue;
        }
        let contact = hub.ext.store.state(&format!("pa-dispatch:{id}"))?;
        let Some(contact) = contact.filter(|c| c["mode"] == "task") else { continue };
        let bot = contact["bot_id"].as_str().ok_or_else(invalid)?;
        if explicit_task.as_ref().is_some_and(|t| t.bot != bot
            || task_dispatch.as_deref() != Some(id.as_str())) {
            continue;
        }
        if let Some(state) = old.as_ref().filter(|state| state["report"] == report_id) {
            found = Some((id, key, state.clone(), report.source.clone()));
            break;
        }
        let Some(decision) = pa_local::delivery_audit::header(&report) else { continue };
        if let Some(state) = &old {
            if matches!(state["verdict"].as_str(), Some("pass" | "decision")) {
                return Err(conflict(&format!("already reviewed (decision={})", state["verdict"].as_str().unwrap())));
            }
            if let Some(previous_id) = state["report"].as_str() {
                if hub.store.get(previous_id)?.is_some_and(|previous| previous.created_at > report.created_at) {
                    return Err(conflict("A newer delivery superseded this report"));
                }
            }
            if state["board"] != true && state["verdict"] != "return" {
                return Err(conflict("A different delivery is pending review for this assignment"));
            }
        }
        let state = json!({"digest":hash(&format!("{id}:{report_id}")), "report":report_id,
            "report_body":report.content,"bot":bot,"decision":decision,"runtime":contact["target_session_id"],
            "task_id":explicit_task.as_ref().map(|t| t.id.clone())
                .or_else(|| super::pa_dispatch::upstream_task(hub, id))});
        found = Some((id, key, state, report.source.clone()));
        break;
    }
    let (id, key, mut state, partner) = found.ok_or_else(|| {
        conflict("No task dispatch matched the report's reply chain or task_id and authenticated partner")
    })?;
    let id = id.as_str();
    let board = state["board"] == true;
    if !public_pair(hub, source, &partner.session_id, state["runtime"].as_str()) {
        return Err(conflict("PA review is unavailable for private sessions"));
    }
    let evidence = args["evidence"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 8000)
        .ok_or_else(invalid)?;
    let verdict = args["verdict"].as_str().ok_or_else(invalid)?;
    if !state["verdict"].is_null() {
        if state["verdict"] != verdict || state["evidence"] != evidence {
            return Err(conflict(&format!("already reviewed (decision={})", state["verdict"].as_str().unwrap_or_default())));
        }
        return Ok(json!({"verdict":state["verdict"],"dispatch_id":id,"reused":true}));
    }
    let token = format!(
        "pa-review-{}",
        state["digest"].as_str().ok_or_else(invalid)?
    );
    let rounds_key = super::pa_dispatch::rework_key(hub, id);
    let mut rounds = hub.ext.store.state(&rounds_key)?.unwrap_or_else(|| json!({}));
    let round = rounds["rework_round"].as_u64().unwrap_or_default();
    let repeat = rounds["report"] == state["report"];
    let exhausted = verdict == "return" && !repeat && round >= super::pa_dispatch::MAX_REWORK_ROUNDS;
    match verdict {
        "return" if exhausted => super::pa_dispatch::escalate_rework_limit(hub, id)?,
        "return" if repeat => {},
        "return" => {
            hub.send(source,crate::messaging::SendRequest{
                target:partner.clone(),relation:None,source:None,
                title:Some("PA 初审补证".into()),
                content:format!("初审缺项：{evidence}\n请补齐后用 kode_sessions_send 回复原派单 in_reply_to={id}，首行写「状态：完成」，附新版本和验证证据。"),
                idempotency_key:token,in_reply_to:(!board).then_some(report.id),interrupt:false,ttl_seconds:86400
            })?;
            rounds["rework_round"] = json!(round + 1);
            rounds["report"] = state["report"].clone();
            rounds["experience_category"] = json!(pa_local::experience::evidence_category(evidence));
            hub.ext.store.set_state(&rounds_key, &rounds)?;
        }
        "pass" | "decision" => {
            let pass = verdict == "pass";
            if pass {
                if state["decision"] == true {
                    return Err(invalid());
                }
                if board {
                    let [dispatch, task_id]: [String; 2] =
                        serde_json::from_str(&report.content).map_err(|_| invalid())?;
                    let task = hub.ext.store.task(&task_id)?.ok_or_else(invalid)?;
                    let source = board::proof(&task);
                    if dispatch != id
                        || task.status != "done"
                        || state["bot"] != task.bot
                        || state["proof_hash"] != hash(&source)
                    {
                        return Err(invalid());
                    }
                    evidence::verify_sources(&[(&source, false), (&task.detail, false), (&task.reason, false)], evidence)?;
                } else {
                    let task_id = state["task_id"].as_str().map(str::to_owned)
                        .or_else(|| super::pa_dispatch::upstream_task(hub, id));
                    let task = task_id.as_deref().map(|id| hub.ext.store.task(id)).transpose()?.flatten();
                    let mut sources = vec![(report.content.as_str(), false)];
                    if let Some(body) = state["report_body"].as_str() {
                        let truncated = body.len() < report.content.len()
                            && report.content.starts_with(body);
                        sources.push((body, truncated));
                    }
                    // Legacy previews may have been persisted at a fixed size.
                    if let Some(body) = state["evidence_tail"].as_str()
                        .filter(|body| matches!(body.chars().count(), 1024 | 2000 | 2048))
                    {
                        sources.push((body, true));
                    }
                    if let Some(task) = task.as_ref().filter(|t| state["bot"] == t.bot && t.status != "cancelled") {
                        sources.extend([(task.detail.as_str(), false), (task.reason.as_str(), false)]);
                    }
                    evidence::verify_sources(&sources, evidence)?;
                }
            }
            let bot = state["bot"].as_str().ok_or_else(invalid)?;
            if crate::messaging::bots::roster(hub)?
                .1
                .bots
                .iter()
                .any(|b| b.id == bot)
            {
                super::attention::notify(
                    hub,
                    bot,
                    &token,
                    if pass {
                        "PA 初审通过"
                    } else {
                        "PA 需要用户确认"
                    },
                    evidence,
                    if pass { "success" } else { "warning" },
                    None,
                    None,
                );
            } else {
                // A partner on a different device has no local roster entry.
                hub.ext
                    .ui
                    .send(json!({"type":"notify","extension":"kode","id":token,
                    "title":"PA","subtitle":if pass {"PA 初审通过"}else{"PA 需要用户确认"},
                    "body":evidence,"severity":if pass {"success"}else{"warning"}}));
            }
        }
        _ => return Err(invalid()),
    }
    let rework_round = if verdict == "return" && !exhausted && !repeat { round + 1 } else { round };
    if !exhausted {
        super::pa_dispatch::review_task(hub, id, verdict, evidence, rework_round)?;
    }
    state["rework_round"] = json!(rework_round);
    state["verdict"] = json!(verdict);
    state["evidence"] = json!(evidence);
    hub.ext.store.set_state(&key, &state)?;
    let mut sessions = vec![source, partner.session_id.as_str()];
    sessions.extend(state["runtime"].as_str());
    if let Err(error) = pa_local::experience::delivery_experience(
        hub, &sessions, &rounds_key, verdict, &rounds, evidence,
    ) {
        tracing::warn!(reason = %error.1, "PA delivery experience could not update SOP");
    }
    if verdict == "pass" {
        if let Err(error) = pa_local::delivery_audit::bind_accepted_policy(hub, id, &state["report"]) {
            tracing::warn!(%error, "PA accepted delivery policy could not be recorded");
        }
    }
    if let Err(e)=hints::record(hub,&state["bot"],verdict,evidence,&state["report"]){
        tracing::warn!(reason=%e.1,"PA review hint unavailable");
    }
    let mut row = super::pa_proxy::collab::entry(hub, "pa_delivery_review", None);
    row.bot_id = state["bot"].as_str().map(str::to_owned);
    row.dispatch_id = Some(id.into());
    row.session_id = state["runtime"].as_str().map(str::to_owned);
    row.summary = evidence.chars().take(300).collect();
    row.status = Some(verdict.into());
    super::pa_proxy::collab::record(hub, row);
    Ok(json!({"verdict":verdict,"dispatch_id":id,"rework_round":state["rework_round"],"needs_user":exhausted}))
}
