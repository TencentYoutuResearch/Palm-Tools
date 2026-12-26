//! Admission and user review for evidence-backed partner proposals.
use super::{attention, store::TaskRecord, tasks, Error, Result};
use crate::messaging::{
    bots::{self, Bot, TrustLevel},
    Hub,
};
use axum::http::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

const DAY: u64 = 86_400_000;
const WEEK: u64 = 7 * DAY;
const BUDGET: i64 = 12; // Half-point units.

#[derive(Deserialize, Serialize)]
struct Evidence {
    kind: String,
    #[serde(rename = "ref")]
    reference: String,
    summary: String,
}

#[derive(Deserialize, Serialize)]
struct Step {
    title: String,
    #[serde(default)]
    detail: String,
}

#[derive(Deserialize, Serialize)]
struct Cost {
    tokens_est: u64,
    duration_min: u64,
    needs_worktree: bool,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum Risk {
    Low,
    Medium,
    High,
}

#[derive(Deserialize, Serialize)]
struct Proposal {
    category: String,
    evidence: Vec<Evidence>,
    impact: String,
    plan: Vec<Step>,
    risk: Risk,
    cost: Cost,
    dedup_key: String,
    #[serde(default)]
    cooldown_ms: u64,
}

#[derive(Deserialize)]
struct Submission {
    title: String,
    proposal: Proposal,
}

fn denied(message: impl Into<String>) -> Error {
    Error(StatusCode::BAD_REQUEST, message.into())
}

fn rate_limited(message: &str) -> Error {
    Error(StatusCode::TOO_MANY_REQUESTS, message.into())
}

fn budget(history: &[TaskRecord], bot: &Bot, now: u64) -> Result<()> {
    let cutoff = now.saturating_sub(DAY);
    let mut events = Vec::new();
    let mut local = 0;
    let mut global = 0;
    for task in history {
        if task.created > cutoff {
            global += 1;
        }
        if task.bot != bot.id {
            continue;
        }
        if task.created > cutoff {
            local += 1;
        }
        events.push((task.created, -2));
        let feedback = match task.payload["proposal"]["action_taken"].as_str() {
            Some("ignore_demote") => -3,
            Some("approve_once" | "draft_worktree" | "trust_category_l3") => 2,
            _ => continue,
        };
        events.push((task.updated, feedback));
    }
    let cap = bot
        .evolution
        .as_ref()
        .and_then(|config| config.daily_attention_cap)
        .unwrap_or(3);
    if local >= usize::from(cap) || global >= 8 {
        return Err(rate_limited("Daily proposal attention cap reached"));
    }
    events.sort_unstable();
    let mut charges = std::collections::VecDeque::new();
    let mut balance = BUDGET;
    for (at, delta) in events {
        while charges.front().is_some_and(|&(time, _)| time + DAY <= at) {
            if let Some((_, charge)) = charges.pop_front() {
                balance -= charge;
            }
        }
        balance += delta;
        charges.push_back((at, delta));
        if balance <= 0 && at + DAY > now {
            return Err(rate_limited(
                "ProposalBudget exhausted; paused for 24 hours",
            ));
        }
    }
    Ok(())
}

pub(super) fn check_budget(hub: &Hub, bot: &Bot) -> Result<()> {
    let now = crate::now_ms();
    budget(
        &hub.ext
            .store
            .proposal_history(now.saturating_sub(2 * DAY))?,
        bot,
        now,
    )
}

fn effective_cooldown(proposal: &Proposal, bot: &Bot, history: &[TaskRecord]) -> u64 {
    let configured = bot
        .evolution
        .as_ref()
        .and_then(|config| config.category_cooldown_ms.get(&proposal.category))
        .copied()
        .unwrap_or(DAY);
    let feedback = history.iter().rev().find(|task| {
        task.bot == bot.id
            && task.payload["proposal"]["category"].as_str() == Some(&proposal.category)
            && task.closed.is_some()
    });
    let strikes = feedback
        .and_then(|task| task.payload["proposal"]["strike_pairs"].as_u64())
        .unwrap_or(0);
    let backoff = match strikes {
        0 => DAY,
        1 => 2 * DAY,
        _ => WEEK,
    };
    configured.max(proposal.cooldown_ms).max(backoff).min(WEEK)
}

fn allows_l3(bot: &Bot, category: &str, risk: &Value) -> bool {
    matches!(
        category,
        "doc_update" | "test_gap" | "worktree_cleanup" | "memory_hygiene"
    ) && risk == "low"
        && matches!(
            bot.permission_ceiling.as_str(),
            "acceptEdits" | "bypassPermissions"
        )
        && bot.policies.is_empty()
}

pub(super) fn create(hub: &Hub, bot: &Bot, args: Value) -> Result<Value> {
    let input: Submission = serde_json::from_value(args).map_err(|err| denied(err.to_string()))?;
    let proposal = &input.proposal;
    if proposal.evidence.is_empty()
        || proposal.evidence.iter().any(|item| {
            item.kind.trim().is_empty()
                || item.reference.trim().is_empty()
                || item.summary.trim().is_empty()
        })
    {
        return Err(denied(
            "Evidence requires at least one non-empty kind, ref and summary",
        ));
    }
    if proposal.category.trim().is_empty()
        || proposal.category.len() > 80
        || proposal.dedup_key.trim().is_empty()
        || proposal.dedup_key.len() > 200
        || proposal.impact.trim().is_empty()
        || proposal.plan.is_empty()
        || proposal.plan.len() > 20
        || proposal.plan.iter().any(|step| {
            step.title.trim().is_empty()
                || step.title.chars().count() > 200
                || step.detail.chars().count() > 8000
        })
    {
        return Err(denied(
            "Proposal requires a category, dedup key, impact and 1–20 valid steps",
        ));
    }
    let _gate = hub.ext.approval_gate.lock();
    let (bot, root) = bots::resolve(hub, &bot.id).map_err(|err| denied(err.to_string()))?;
    let now = crate::now_ms();
    let history = hub.ext.store.proposal_history(now.saturating_sub(WEEK))?;
    let cooldown = effective_cooldown(proposal, &bot, &history);
    if history.iter().any(|task| {
        let previous = &task.payload["proposal"];
        let same_key = previous["dedup_key"].as_str() == Some(&proposal.dedup_key);
        let demoted_category = previous["category"].as_str() == Some(&proposal.category)
            && previous["action_taken"] == "ignore_demote"
            && previous["strike_pairs"].as_u64().unwrap_or(0) > 0
            && previous["consecutive_ignores"] == 0;
        (same_key || demoted_category)
            && task.bot == bot.id
            && task
                .updated
                .saturating_add(cooldown.max(previous["cooldown_ms"].as_u64().unwrap_or(0)))
                > now
    }) {
        return Err(rate_limited(
            "Proposal dedup key or dismissed category is still cooling down",
        ));
    }
    budget(&history, &bot, now)?;
    let mut payload = serde_json::to_value(proposal).map_err(|err| denied(err.to_string()))?;
    payload["version"] = json!(1);
    payload["cooldown_ms"] = json!(cooldown);
    let trust = bot
        .evolution
        .as_ref()
        .and_then(|config| config.trust_overrides.get(&proposal.category))
        .copied();
    let trust = match trust {
        Some(TrustLevel::L3) if !allows_l3(&bot, &proposal.category, &payload["risk"]) => {
            TrustLevel::L2
        }
        level => level.unwrap_or(TrustLevel::L2),
    };
    payload["trust_level"] = json!(trust);
    payload["action_taken"] = Value::Null;
    payload["draft_ref"] = Value::Null;
    let id = format!("task-{}", uuid::Uuid::new_v4().simple());
    // The only autonomous execution is a read-only draft. Trust metadata
    // never authorizes a tool with repository, memory or cleanup side effects.
    let draft = if trust == TrustLevel::L3
        && matches!(proposal.category.as_str(), "doc_update" | "memory_hygiene")
        && !proposal.cost.needs_worktree
    {
        prepare_draft(hub, &bot, &root, &id, &input.title, &payload).ok()
    } else {
        None
    };
    let status = if let Some(draft) = &draft {
        payload["action_taken"] = json!("l3_draft");
        payload["draft_ref"] = draft.reference.clone();
        "done"
    } else {
        "needs_user"
    };
    let task = tasks::save_task_input(
        hub,
        tasks::Input {
            new_id: Some(id),
            bot: Some(bot.id),
            kind: Some("proposal".into()),
            title: Some(input.title),
            status: Some(status.into()),
            payload: Some(json!({"proposal": payload})),
            ..Default::default()
        },
    )?;
    if let Some(draft) = draft {
        launch_draft(hub, &task, draft)?;
    }
    Ok(json!({"task_id": task.id, "task": task}))
}

#[derive(Clone, Copy)]
pub(super) enum Review {
    Approve,
    Draft,
    Trust,
    Ignore,
}

pub(super) fn review(hub: &Hub, id: &str, action: Review) -> Result<TaskRecord> {
    let _gate = hub.ext.approval_gate.lock();
    let store = &hub.ext.store;
    let mut task = store
        .task(id)?
        .ok_or_else(|| Error(StatusCode::NOT_FOUND, "Proposal not found".into()))?;
    if task.kind != "proposal" || task.status != "needs_user" {
        return Err(denied("Proposal is no longer awaiting review"));
    }
    let (mut bot, root) = bots::resolve(hub, &task.bot).map_err(|err| denied(err.to_string()))?;
    let now = crate::now_ms();
    let trace = tasks::trace_id_for(&task);
    let proposal = &mut task.payload["proposal"];
    let category = proposal["category"].as_str().unwrap_or_default().to_owned();
    let mut changed = false;
    let mut children = Vec::new();
    let decision = match action {
        Review::Trust => {
            if !allows_l3(&bot, &category, &proposal["risk"]) {
                return Err(denied(
                    "L3 requires an approved low-risk category and an edit-capable policy ceiling",
                ));
            }
            bot.evolution
                .get_or_insert_with(Default::default)
                .trust_overrides
                .insert(category.clone(), TrustLevel::L3);
            proposal["trust_level"] = json!(TrustLevel::L3);
            changed = true;
            "trust_category_l3"
        }
        Review::Ignore => {
            let history = store.proposal_history(now.saturating_sub(WEEK))?;
            let previous = history.iter().rev().find(|row| {
                row.bot == task.bot
                    && row.closed.is_some()
                    && row.payload["proposal"]["category"].as_str() == Some(&category)
            });
            let payload = previous.map(|row| &row.payload["proposal"]);
            let pairs = payload
                .and_then(|p| p["strike_pairs"].as_u64())
                .unwrap_or(0);
            let consecutive = payload
                .and_then(|p| p["consecutive_ignores"].as_u64())
                .unwrap_or(0)
                + 1;
            proposal["strike_pairs"] = json!(pairs + consecutive / 2);
            proposal["consecutive_ignores"] = json!(consecutive % 2);
            if consecutive == 2 {
                let config = bot.evolution.get_or_insert_with(Default::default);
                let trust = config.trust_overrides.entry(category.clone()).or_default();
                *trust = if *trust == TrustLevel::L3 {
                    TrustLevel::L2
                } else {
                    TrustLevel::L1
                };
                let cooldown = config.category_cooldown_ms.entry(category).or_insert(DAY);
                *cooldown = if *cooldown < 2 * DAY { 2 * DAY } else { WEEK };
                proposal["cooldown_ms"] = json!(*cooldown);
                changed = true;
            }
            "ignore_demote"
        }
        Review::Draft => "draft_worktree",
        Review::Approve => "approve_once",
    };
    let draft = if matches!(action, Review::Draft) {
        let draft = prepare_draft(hub, &bot, &root, id, &task.title, proposal)?;
        proposal["draft_ref"] = draft.reference.clone();
        Some(draft)
    } else {
        None
    };
    if matches!(action, Review::Approve | Review::Trust) {
        let plan: Vec<Step> = serde_json::from_value(proposal["plan"].clone())
            .map_err(|err| denied(err.to_string()))?;
        let remaining = tasks::MAX_OPEN.saturating_sub(
            store
                .tasks(Some(&task.bot), u64::MAX)?
                .len()
                .saturating_sub(1),
        );
        if plan.len() > remaining {
            return Err(denied(
                "The plan exceeds the partner's remaining open-task capacity",
            ));
        }
        for step in plan {
            children.push(TaskRecord {
                id: format!("task-{}", uuid::Uuid::new_v4().simple()),
                bot: task.bot.clone(),
                kind: "task".into(),
                title: step.title.trim().into(),
                detail: step.detail,
                status: "planned".into(),
                reason: String::new(),
                payload: json!({"parent_task_id": id, "trace_id": trace}),
                session_id: None,
                session_uuid: None,
                due: None,
                nudged: 0,
                last_activity: now,
                created: now,
                updated: now,
                closed: None,
            });
        }
    }
    if changed {
        bots::change(hub, bots::Change::Upsert { bot }).map_err(|err| denied(err.to_string()))?;
    }
    proposal["action_taken"] = json!(decision);
    task.status = if matches!(action, Review::Ignore) {
        "cancelled"
    } else {
        "done"
    }
    .into();
    task.updated = now;
    task.closed = Some(now);
    store.save_proposal_decision(&task, &children)?;
    hub.ext.watches.changed(hub);
    if let Some(draft) = draft {
        launch_draft(hub, &task, draft)?;
    }
    if !children.is_empty() {
        let message = format!(
            "提案「{}」已获批准。请执行子任务 {}。主分支合并仍需人工确认。",
            task.title,
            children
                .iter()
                .map(|child| child.id.as_str())
                .collect::<Vec<_>>()
                .join(", ")
        );
        let key = format!("proposal.{}.approved", task.id);
        if !attention::post_to_main(hub, &task.bot, message.clone(), key.clone(), None) {
            attention::notify(
                hub,
                &task.bot,
                &key,
                "提案已批准",
                &message,
                "info",
                None,
                Some(&task.title),
            );
        }
    }
    Ok(task)
}

struct Draft {
    path: std::path::PathBuf,
    permission: String,
    reference: Value,
    instructions: String,
}

fn prepare_draft(
    hub: &Hub,
    bot: &Bot,
    root: &std::path::Path,
    id: &str,
    title: &str,
    proposal: &Value,
) -> Result<Draft> {
    let ctx = hub
        .ctx
        .upgrade()
        .ok_or_else(|| denied("Kode is stopping"))?;
    if !ctx
        .node_hub
        .lock()
        .upgrade()
        .is_some_and(|owned| std::ptr::eq::<Hub>(owned.as_ref(), hub))
    {
        return Err(denied("Local runtime is unavailable"));
    }
    if !ctx.runtimes.available("dsh") && !ctx.runtimes.available("gui") {
        return Err(denied(
            "Start a desktop runtime before opening a proposal draft",
        ));
    }
    let node = hub.node_id();
    let code = proposal["cost"]["needs_worktree"] == true
        || matches!(
            proposal["category"].as_str(),
            Some("code_change" | "bug_fix" | "test_gap")
        );
    let workspace = if code {
        bot.authorized_workspaces()
            .find(|path| std::path::Path::new(path).join(".git").exists())
            .map(std::path::PathBuf::from)
            .ok_or_else(|| denied("The partner needs an authorized Git workspace for this draft"))?
    } else {
        bot.ensure_workspace(root)
            .map_err(|err| denied(err.to_string()))?
    };
    let requested = if code { "acceptEdits" } else { "plan" };
    let decision = super::policy::evaluate(
        bot,
        node,
        &workspace.to_string_lossy(),
        "kode_sessions_create",
        requested,
    )
    .map_err(denied)?;
    if decision.approval_required {
        return Err(denied(decision.reason));
    }
    if code {
        let worktree_policy = super::policy::evaluate(
            bot,
            node,
            &workspace.to_string_lossy(),
            "kode_worktree_create",
            requested,
        )
        .map_err(denied)?;
        if worktree_policy.approval_required
            || decision.effective_permission != "acceptEdits"
            || worktree_policy.effective_permission != "acceptEdits"
        {
            return Err(denied(
                "Current policy does not authorize editing an isolated worktree",
            ));
        }
    }
    let (path, reference) = if code {
        let created = crate::messaging::worktrees::create(
            hub,
            crate::messaging::worktrees::CreateInput {
                repo_path: workspace.to_string_lossy().into_owned(),
                merge_policy: Some("mr_only".into()),
                purpose: Some(title.into()),
                request_id: Some(format!("draft.{id}")),
                source: Some("bot".into()),
                ..Default::default()
            },
        )
        .map_err(|err| denied(err.to_string()))?;
        let path = created["path"]
            .as_str()
            .ok_or_else(|| denied("Draft worktree path is missing"))?;
        (
            path.into(),
            json!({"path": path, "branch": created["branch"], "merge_policy": "mr_only"}),
        )
    } else {
        (workspace, json!({"kind": "session", "status": "starting"}))
    };
    let mode = if code {
        "在隔离工作树中准备改动与草稿 PR 说明，交给用户审阅。主分支合并、推送与发布需要另行授权。"
    } else {
        "在当前独立会话输出提案草稿，交给用户采纳。"
    };
    let instructions = format!(
        "{mode} 以下是提案资料与步骤：
{proposal}"
    );
    Ok(Draft {
        path,
        permission: decision.effective_permission,
        reference,
        instructions,
    })
}

fn launch_draft(hub: &Hub, task: &TaskRecord, draft: Draft) -> Result<()> {
    let ctx = hub
        .ctx
        .upgrade()
        .ok_or_else(|| denied("Kode is stopping"))?;
    let owned = ctx
        .node_hub
        .lock()
        .upgrade()
        .filter(|owned| std::ptr::eq::<Hub>(owned.as_ref(), hub))
        .ok_or_else(|| denied("Local runtime is unavailable"))?;
    let (bot, _) = bots::resolve(hub, &task.bot).map_err(|err| denied(err.to_string()))?;
    let (id, title) = (task.id.clone(), format!("Draft · {}", task.title));
    let runtime = tokio::runtime::Handle::try_current().map_err(|err| denied(err.to_string()))?;
    runtime.spawn(async move {
        let mut reference = draft.reference;
        let outcome = super::watches::launch(
            &owned,
            &bot,
            &draft.path,
            &draft.permission,
            &title,
            draft.instructions,
            &id,
            true,
        )
        .await;
        match outcome {
            Ok((session, uuid)) => {
                reference["session_id"] = json!(session);
                reference["session_uuid"] = json!(uuid);
                if let (Some(parent), Some(child)) = (bot.main_session.as_ref(), uuid.as_deref()) {
                    let _ = crate::messaging::session_tree::register_child_session(
                        &owned,
                        crate::messaging::session_tree::Link {
                            child,
                            child_id: Some(session),
                            child_node_id: None,
                            parent: &parent.session_id,
                            parent_id: None,
                            kind: "proposal",
                            title: &title,
                            agent: None,
                            model: None,
                        },
                        Some(&bot.id),
                    );
                }
                if reference["merge_policy"] == "mr_only" {
                    if let Some(owner) = uuid.as_deref() {
                        let hub = owned.clone();
                        let path = draft.path.clone();
                        let owner = owner.to_owned();
                        if let Err(error) = tokio::task::spawn_blocking(move ||
                            crate::messaging::worktrees::bind_owner(&hub, &path, &owner)
                        ).await.unwrap_or_else(|error| Err(error.into())) {
                            tracing::warn!(%error, proposal = %id, "could not bind draft worktree owner");
                        }
                    }
                }
                reference["status"] = json!("started");
            }
            Err(error) => {
                reference["status"] = json!("failed");
                reference["error"] = json!(error.to_string());
            }
        }
        let _gate = owned.ext.approval_gate.lock();
        if let Ok(Some(mut task)) = owned.ext.store.task(&id) {
            task.payload["proposal"]["draft_ref"] = reference;
            if let Err(error) = owned.ext.store.save_task(&task) {
                tracing::warn!(%error, proposal = %id, "could not store proposal draft result");
            }
            owned.ext.watches.changed(&owned);
        }
    });
    Ok(())
}
