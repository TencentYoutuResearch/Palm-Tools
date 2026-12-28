//! Read-only evaluation of retained delegation attempts.
use super::{admin, store::TaskRecord, Result};
use crate::messaging::{session_tree, Hub};
use axum::{
    extract::{Query, State},
    http::HeaderMap,
    Json,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    process::Command,
    sync::Arc,
};

#[derive(Clone, Debug, Default, Serialize)]
pub(crate) struct RoleEval {
    role_key: String,
    agent: String,
    model: String,
    repo_slug: String,
    total_runs: usize,
    completed: usize,
    blocked_or_failed: usize,
    active: usize,
    rework_count: usize,
    avg_duration_ms: f64,
    median_duration_ms: f64,
    success_rate: f64,
    last_outcome: &'static str,
    last_updated_ms: u64,
    health_status: &'static str,
}

fn label(value: &Value) -> Option<&str> {
    value.as_str().filter(|s| {
        !s.is_empty()
            && s.len() <= 256
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-/".contains(&b))
    })
}

pub(crate) fn evaluate_roles(
    tree_doc: &Value,
    tasks: &[TaskRecord],
    sessions: &[Value],
    now_ms: u64,
) -> Vec<RoleEval> {
    let Some(links) = tree_doc["value"]["links"]
        .as_object()
        .or_else(|| tree_doc["links"].as_object())
    else {
        return Vec::new();
    };
    let mut links: Vec<_> = links.iter().collect();
    links.sort_by_key(|(key, link)| (link["created"].as_u64().unwrap_or(0), key.as_str()));
    let mut seen_children = HashSet::new();
    let mut seen_tasks = HashSet::new();
    let mut groups = BTreeMap::new();
    for (child, link) in links {
        let remote = link["child_node_id"].as_str();
        let child_id = link["child_id"].as_u64();
        let session = sessions
            .iter()
            .find(|s| {
                s["node_id"].as_str() == remote
                    && (["session_uuid", "runtime_session_id", "native_thread_id"]
                        .iter()
                        .any(|field| s[*field] == child.as_str())
                        || child_id.is_some_and(|id| s["id"].as_u64() == Some(id)))
            })
            .unwrap_or(&Value::Null);
        let task = tasks
            .iter()
            .filter(|t| {
                t.payload["session_node_id"].as_str() == remote
                    && (child_id.is_some_and(|id| t.session_id == Some(id))
                        || t.session_uuid.as_deref() == Some(child.as_str())
                        || session["session_uuid"]
                            .as_str()
                            .is_some_and(|key| t.session_uuid.as_deref() == Some(key)))
            })
            .max_by_key(|t| (t.updated, &t.id));
        let role = label(&link["role_key"])
            .or_else(|| label(&link["role_id"]))
            .or_else(|| label(&session["role_id"]));
        let Some(role) = role else { continue };
        if child_id
            .or_else(|| session["id"].as_u64())
            .is_some_and(|id| !seen_children.insert((remote, id)))
        {
            continue;
        }
        let agent = label(&link["agent"])
            .or_else(|| label(&session["backend_key"]))
            .unwrap_or("unknown");
        let model = label(&link["model"])
            .or_else(|| label(&session["model"]))
            .unwrap_or("unknown");
        let repo = label(&link["repo_slug"])
            .or_else(|| label(&session["repo_slug"]))
            .unwrap_or("unknown");
        let started = link["created"].as_u64().unwrap_or(0).min(now_ms);
        let task_id = link["task_id"]
            .as_str()
            .or_else(|| task.map(|t| t.id.as_str()));
        // A relinked task's final outcome belongs only to its current attempt.
        let task_status = task.map(|t| t.status.as_str());
        let report = link["reported_at"].as_u64().filter(|&at| at >= started);
        let outcome = match (task_status, session["status"].as_str()) {
            (Some("done"), _) | (_, Some("completed")) => "completed",
            (None, _) if report.is_some() => "completed",
            (Some("waiting" | "needs_user" | "cancelled" | "failed"), _)
            | (_, Some("failed" | "blocked" | "exited")) => "blocked_or_failed",
            _ => "active",
        };
        let updated = task
            .map(|t| t.closed.unwrap_or(t.updated))
            .or(report)
            .or_else(|| session["exited_at"].as_u64())
            .or_else(|| session["updated_at"].as_u64())
            .unwrap_or(started)
            .clamp(started, now_ms);
        let entry = groups
            .entry((role, agent, model, repo))
            .or_insert_with(Vec::new);
        let rework = task_id.is_some_and(|id| !seen_tasks.insert(id));
        entry.push((outcome, updated, started, rework));
    }
    groups
        .into_iter()
        .map(|((role, agent, model, repo), mut runs)| {
            runs.sort_by_key(|run| (run.1, run.2));
            let mut eval = RoleEval {
                role_key: role.into(),
                agent: agent.into(),
                model: model.into(),
                repo_slug: repo.into(),
                total_runs: runs.len(),
                ..Default::default()
            };
            let mut durations = Vec::new();
            for &(outcome, updated, started, rework) in &runs {
                eval.last_outcome = outcome;
                eval.last_updated_ms = updated;
                eval.rework_count += usize::from(rework);
                match outcome {
                    "completed" => eval.completed += 1,
                    "blocked_or_failed" => eval.blocked_or_failed += 1,
                    _ => eval.active += 1,
                }
                if outcome != "active" && started > 0 && updated > started {
                    durations.push((updated - started) as f64);
                }
            }
            if !durations.is_empty() {
                durations.sort_by(f64::total_cmp);
                let n = durations.len();
                eval.avg_duration_ms = durations.iter().sum::<f64>() / n as f64;
                eval.median_duration_ms = (durations[(n - 1) / 2] + durations[n / 2]) / 2.0;
            }
            let terminal = eval.completed + eval.blocked_or_failed;
            eval.success_rate = eval.completed as f64 / terminal.max(1) as f64;
            let consecutive_failures = runs
                .iter()
                .rev()
                .filter(|run| run.0 != "active")
                .take_while(|run| run.0 == "blocked_or_failed")
                .count();
            eval.health_status = if consecutive_failures >= 2 {
                "degraded"
            } else if terminal < 3 {
                "cold"
            } else if eval.success_rate >= 0.75 {
                "healthy"
            } else {
                "degraded"
            };
            eval
        })
        .collect()
}

#[allow(
    dead_code,
    reason = "Available to delegation policy without changing dispatch behavior"
)]
pub(crate) fn recommend_fallback<'a>(
    evals: &'a [RoleEval],
    role_key: &str,
) -> Option<&'a RoleEval> {
    evals
        .iter()
        .filter(|e| e.role_key == role_key && e.health_status == "healthy")
        .max_by(|a, b| {
            a.success_rate
                .total_cmp(&b.success_rate)
                .then_with(|| a.completed.cmp(&b.completed))
                .then_with(|| b.median_duration_ms.total_cmp(&a.median_duration_ms))
        })
}

#[derive(Deserialize)]
pub(super) struct Filter {
    repo: Option<String>,
}

pub(super) async fn list(
    State(hub): State<Arc<Hub>>,
    headers: HeaderMap,
    Query(filter): Query<Filter>,
) -> Result<Json<Vec<RoleEval>>> {
    admin(&hub, &headers)?;
    tokio::task::spawn_blocking(move || {
        let mut tree = hub.store.document(session_tree::DOCUMENT)?;
        let Some(links) = tree["value"]["links"].as_object_mut() else {
            return Ok(Json(Vec::new()));
        };
        if links.is_empty() {
            return Ok(Json(Vec::new()));
        }
        // Successful creates already retain the role ID and task ID in their idempotency receipt.
        let receipts = hub.ext.store.states_with_prefix("session_create:")?;
        let mut repos = HashMap::new();
        for (_, receipt) in receipts
            .iter()
            .filter(|(_, receipt)| receipt["status"] == "completed")
        {
            let result = &receipt["result"];
            let (Some(role), Some(child)) = (
                label(&result["role_id"]),
                result["target"]["session_id"].as_str(),
            ) else {
                continue;
            };
            if result["target"]["node_id"] != hub.node_id() {
                continue;
            }
            let Some(link) = links
                .get_mut(child)
                .filter(|link| link["child_node_id"].is_null())
            else {
                continue;
            };
            if link["role_key"].is_null() {
                link["role_key"] = role.into();
            }
            if link["task_id"].is_null() {
                link["task_id"] = result["task_id"].clone();
            }
            if let Some(cwd) = result["cwd"]
                .as_str()
                .filter(|_| link["repo_slug"].is_null())
            {
                let slug = repos.entry(cwd).or_insert_with(|| repo_slug(cwd));
                if let Some(slug) = slug {
                    link["repo_slug"] = Value::String(slug.clone());
                }
            }
        }
        for (child, link) in links.iter_mut() {
            if label(&link["role_key"])
                .or_else(|| label(&link["role_id"]))
                .is_none()
                || link["child_node_id"].is_string()
            {
                continue;
            }
            if let Some(parent) = link["parent"].as_str() {
                if let Some(at) = hub
                    .store
                    .last_report_any(&[child.clone()], &[parent.to_owned()])?
                {
                    link["reported_at"] = at.into();
                }
            }
        }
        let tasks = hub.ext.store.tasks(None, 0)?;
        let sessions = hub
            .ctx
            .upgrade()
            .map(|ctx| {
                ctx.runtimes
                    .directory(None, false)
                    .into_iter()
                    .map(|mut row| row["dto"].take())
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        let mut roles = evaluate_roles(&tree, &tasks, &sessions, crate::now_ms());
        if let Some(repo) = filter.repo {
            roles.retain(|role| role.repo_slug == repo);
        }
        Ok(Json(roles))
    })
    .await
    .map_err(anyhow::Error::from)?
}

fn repo_slug(cwd: &str) -> Option<String> {
    let out = Command::new("git")
        .arg("-C")
        .arg(cwd)
        .args(["config", "--local", "--get", "remote.origin.url"])
        .output()
        .ok()?;
    out.status.success().then_some(())?;
    crate::cloud_sync::repo_slug(std::str::from_utf8(&out.stdout).ok()?.trim())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn evaluates_attempts_and_recommends_healthy_profile() {
        let tree = json!({"value":{"links":{
            "a":{"role_key":"review","agent":"codex","model":"a","repo_slug":"org/repo","created":10,"task_id":"retry"},
            "b":{"role_key":"review","agent":"codex","model":"a","repo_slug":"org/repo","created":30,"task_id":"retry"},
            "c":{"role_key":"review","agent":"codex","model":"a","repo_slug":"org/repo","created":60},
            "d":{"role_key":"review","agent":"codex","model":"b","repo_slug":"org/repo","created":10},
            "e":{"role_key":"review","agent":"codex","model":"b","repo_slug":"org/repo","created":20},
            "f":{"role_key":"review","agent":"codex","model":"b","repo_slug":"org/repo","created":30},
            "g":{"role_key":"review","agent":"codex","model":"a","repo_slug":"org/other","created":30},
            "legacy":{"kind":"helper","created":10}
        }}});
        let tasks = vec![serde_json::from_value(json!({
            "id":"retry","bot":"bot","kind":"task","title":"private","detail":"private",
            "status":"needs_user","reason":"private","payload":{},"session_uuid":"b",
            "nudged":0,"last_activity":50,"created":10,"updated":50
        }))
        .unwrap()];
        let sessions = vec![
            json!({"session_uuid":"a","status":"exited","exited_at":20}),
            json!({"session_uuid":"b","status":"idle"}),
            json!({"session_uuid":"c","status":"busy"}),
            json!({"session_uuid":"d","status":"completed","updated_at":25}),
            json!({"session_uuid":"e","status":"completed","updated_at":40}),
            json!({"session_uuid":"f","status":"completed","updated_at":90}),
        ];
        let roles = evaluate_roles(&tree, &tasks, &sessions, 100);
        assert_eq!(roles.len(), 3);
        let degraded = roles
            .iter()
            .find(|r| r.health_status == "degraded")
            .unwrap();
        assert_eq!(
            (
                degraded.total_runs,
                degraded.blocked_or_failed,
                degraded.active
            ),
            (3, 2, 1)
        );
        assert_eq!(degraded.rework_count, 1);
        assert_eq!(degraded.avg_duration_ms, 15.0);
        assert_eq!(degraded.median_duration_ms, 15.0);
        assert_eq!(degraded.last_outcome, "active");
        assert_eq!(degraded.last_updated_ms, 60);
        assert_eq!(degraded.success_rate, 0.0);
        assert_eq!(
            roles
                .iter()
                .find(|r| r.repo_slug == "org/other")
                .unwrap()
                .health_status,
            "cold"
        );
        let fallback = recommend_fallback(&roles, "review").unwrap();
        assert_eq!(fallback.model, "b");
        assert_eq!(fallback.success_rate, 1.0);
        assert!(recommend_fallback(&roles, "missing").is_none());
        assert!(evaluate_roles(&json!({}), &[], &[], 0).is_empty());
        assert!(!serde_json::to_string(&roles).unwrap().contains("private"));
    }
}

/// Evaluate only the current local task's attempts, excluding remote links.
pub(super) fn pa_task_rework(tree: &Value, session: &str, now: u64) -> Option<(String, usize)> {
    let links = tree["value"]["links"].as_object()?;
    let current = links.get(session)?;
    if !current["child_node_id"].is_null() {
        return None;
    }
    let task_id = label(&current["task_id"])?;
    let task_links = links.iter().filter(|(_, link)| {
        link["child_node_id"].is_null() && link["task_id"] == task_id
    }).map(|(id, link)| (id.clone(), link.clone())).collect::<serde_json::Map<_, _>>();
    let task_tree = serde_json::json!({"links": task_links});
    let count = evaluate_roles(&task_tree, &[], &[], now)
        .iter().map(|role| role.rework_count).sum();
    Some((task_id.into(), count))
}

#[cfg(test)]
mod pa_tests {
    use super::*;

    #[test]
    fn pae_rework_counts_only_current_local_task_attempts() {
        let tree = serde_json::json!({"value": {"links": {
            "old": {"task_id":"task-a", "role_key":"verify", "created":1},
            "retry": {"task_id":"task-a", "role_key":"verify", "created":2},
            "current": {"task_id":"task-a", "role_key":"verify", "created":3},
            "unrelated": {"task_id":"task-b", "role_key":"verify", "created":4},
            "remote": {"task_id":"task-a", "role_key":"verify", "created":5, "child_node_id":"peer"}
        }}});
        assert_eq!(pa_task_rework(&tree, "current", 12), Some(("task-a".into(), 2)));
        assert_eq!(pa_task_rework(&tree, "unrelated", 12), Some(("task-b".into(), 0)));
        assert!(pa_task_rework(&tree, "remote", 12).is_none());
    }
}

pub(super) fn compute_eval_metrics(
    hub: &Hub,
    scope_key: &str,
    since_ms: i64,
    until_ms: i64,
) -> anyhow::Result<kode_relay_protocol::PaEvalMetrics> {
    let ledger = super::super::pa_local::eval_ledger(hub)?;
    let tree = hub.store.document(session_tree::DOCUMENT)?;
    let tasks = hub.ext.store.evaluation_tasks(since_ms, until_ms)?;
    let (_, roster) = crate::messaging::bots::roster(hub)?;
    let links = tree["value"]["links"].as_object();
    let mut start = HashMap::new();
    let mut histories = HashMap::<&str, Vec<_>>::new();
    let mut aliases = HashMap::<u64, &str>::new();
    for entry in &ledger {
        if let Some(id) = entry.runtime_id {
            aliases.insert(id, entry.session.as_str());
        }
        if (entry.timestamp_ms as i64) < since_ms {
            start.insert(entry.session.as_str(), entry.tokens);
        } else if (entry.timestamp_ms as i64) <= until_ms {
            histories.entry(entry.session.as_str()).or_default().push(entry);
        }
    }
    let mut samples = 0;
    let mut resolved = 0;
    let mut reworked = 0;
    let mut first_pass = 0;
    let mut tokens = 0u64;
    let mut corrected = 0;
    let mut turns = 0;
    let mut counted_turn_sessions = HashSet::new();
    for task in &tasks {
        let mut sessions = HashSet::new();
        let mut attempts = 0;
        let mut matches_bot = scope_key == task.bot;
        if let Some(links) = links {
            for (key, link) in links.iter().filter(|(_, link)| link["task_id"] == task.id) {
                attempts += 1;
                if link["child_node_id"].is_null() {
                    matches_bot |= roster.adopted.get(key).is_some_and(|id| id == scope_key);
                    let session = link["child_id"].as_u64().and_then(|id| aliases.get(&id).copied());
                    sessions.insert(session.unwrap_or(key.as_str()));
                }
            }
        }
        if task.payload["session_node_id"].is_null() {
            if let Some(session) = task.session_id.and_then(|id| aliases.get(&id).copied())
                .or(task.session_uuid.as_deref())
            {
                sessions.insert(session);
            }
        }
        if scope_key != "*" && !matches_bot && task.payload["task_type"] != scope_key
            && !sessions.iter().any(|session| histories.get(session)
                .is_some_and(|history| history.iter().any(|entry| entry.task_type == scope_key)))
        {
            continue;
        }
        samples += 1;
        let rework = attempts >= 2 || task.payload["pa_review_rejected"] == true;
        reworked += u32::from(rework);
        let done = matches!(task.status.as_str(), "done" | "completed");
        resolved += u32::from(done);
        first_pass += u32::from(done && !rework);
        for session in sessions {
            let Some(history) = histories.get(session) else { continue };
            if done {
                let before = start.get(session).copied().unwrap_or_default();
                let last = history.last().map_or(before, |entry| entry.tokens);
                tokens = tokens.saturating_add(last.saturating_sub(before));
            }
            if counted_turn_sessions.insert(session) {
                for entry in history.iter().filter(|entry| entry.user_turn) {
                    turns += 1;
                    corrected += u32::from(entry.corrected);
                }
            }
        }
    }
    let rate = |num: f64, denom: u32| if denom == 0 { 0.0 } else { num / f64::from(denom) };
    Ok(kode_relay_protocol::PaEvalMetrics {
        sample_count: resolved,
        rework_rate: rate(f64::from(reworked), samples),
        user_correction_rate: rate(f64::from(corrected), turns),
        effective_tokens_per_resolved: rate(tokens as f64, resolved),
        first_pass_approval_rate: rate(f64::from(first_pass), resolved),
        window_start_ms: since_ms,
        window_end_ms: until_ms,
    })
}

const EVAL_WINDOW_MS: i64 = 7 * 86_400_000;

#[derive(Debug, PartialEq, Eq)]
enum TrialOutcome {
    Promote,
    Regress,
    Unchanged,
}

fn trial_outcome(
    baseline: &kode_relay_protocol::PaEvalMetrics,
    observed: &kode_relay_protocol::PaEvalMetrics,
) -> TrialOutcome {
    if baseline.sample_count == 0 || observed.sample_count == 0 {
        return TrialOutcome::Unchanged;
    }
    let costly = observed.effective_tokens_per_resolved > baseline.effective_tokens_per_resolved
        && observed.effective_tokens_per_resolved >= 1.2 * baseline.effective_tokens_per_resolved;
    if observed.rework_rate > baseline.rework_rate
        || (costly && observed.rework_rate >= baseline.rework_rate)
    {
        return TrialOutcome::Regress;
    }
    if observed.rework_rate <= baseline.rework_rate
        && observed.user_correction_rate <= baseline.user_correction_rate
        && (observed.rework_rate < baseline.rework_rate
            || observed.user_correction_rate < baseline.user_correction_rate
            || observed.first_pass_approval_rate > baseline.first_pass_approval_rate)
    {
        return TrialOutcome::Promote;
    }
    TrialOutcome::Unchanged
}

pub(super) fn evaluate_trial_revisions(hub: &Hub, now_ms: i64) -> Result<()> {
    use kode_relay_protocol::PaRevisionLifecycle;
    use serde_json::json;
    let _gate = hub.ext.approval_gate.lock();
    let mut changed = false;
    for mut revision in super::proposals::revisions(hub)? {
        if revision.lifecycle != PaRevisionLifecycle::Trial || revision.evaluated_at_ms.is_some() {
            continue;
        }
        let end = now_ms.min(revision.created_at_ms.saturating_add(EVAL_WINDOW_MS));
        let observed = compute_eval_metrics(hub, &revision.scope_key, revision.created_at_ms, end)?;
        if observed.sample_count < 5 && end - revision.created_at_ms < EVAL_WINDOW_MS {
            continue;
        }
        match revision.baseline_metrics.as_ref().map(|baseline| trial_outcome(baseline, &observed)) {
            Some(TrialOutcome::Promote) => revision.lifecycle = PaRevisionLifecycle::Validated,
            Some(TrialOutcome::Regress) => {
                let id = format!("task-pa-revert-{}", revision.revision_id);
                if hub.ext.store.task(&id)?.is_none() {
                    let now = now_ms as u64;
                    hub.ext.store.save_task(&TaskRecord {
                        id,
                        bot: "pa".into(),
                        kind: "proposal".into(),
                        title: "Review PA revision for rollback or tuning".into(),
                        detail: "Observed rework or effective token cost exceeded the baseline.".into(),
                        status: "needs_user".into(),
                        reason: String::new(),
                        payload: json!({"proposal": {
                            "category": "evolution_revert_or_tune",
                            "revision_id": revision.revision_id,
                            "evidence": {
                                "baseline_metrics": revision.baseline_metrics,
                                "observed_metrics": observed,
                            },
                        }}),
                        session_id: None, session_uuid: None, due: None, nudged: 0,
                        last_activity: now, created: now, updated: now, closed: None,
                    })?;
                    changed = true;
                }
            }
            _ => {}
        }
        revision.observed_metrics = Some(observed);
        revision.evaluated_at_ms = Some(now_ms);
        super::proposals::save_revision(hub, &revision)?;
    }
    if changed {
        hub.ext.watches.changed(hub);
        if let Some(ctx) = hub.ctx.upgrade() {
            crate::cloud_sync::CloudSyncManager::notify_pa_changed(&ctx);
        }
    }
    Ok(())
}

#[cfg(test)]
mod revision_tests {
    use super::*;
    use kode_relay_protocol::PaEvalMetrics;

    #[test]
    fn role_eval_detects_improvement_and_twenty_percent_token_regression() {
        let baseline = PaEvalMetrics {
            sample_count: 5,
            rework_rate: 0.4,
            user_correction_rate: 0.2,
            effective_tokens_per_resolved: 100.0,
            first_pass_approval_rate: 0.6,
            window_start_ms: 0,
            window_end_ms: 1,
        };
        let mut observed = baseline.clone();
        observed.effective_tokens_per_resolved = 119.0;
        assert_eq!(trial_outcome(&baseline, &observed), TrialOutcome::Unchanged);
        observed.effective_tokens_per_resolved = 120.0;
        assert_eq!(trial_outcome(&baseline, &observed), TrialOutcome::Regress);
        observed.rework_rate = 0.2;
        observed.first_pass_approval_rate = 0.8;
        assert_eq!(trial_outcome(&baseline, &observed), TrialOutcome::Promote);
        observed.sample_count = 0;
        assert_eq!(trial_outcome(&baseline, &observed), TrialOutcome::Unchanged);
    }
}
