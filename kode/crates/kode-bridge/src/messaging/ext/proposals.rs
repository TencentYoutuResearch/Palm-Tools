//! Admission and user review for evidence-backed partner proposals.
use super::{attention, store::TaskRecord, tasks, Error, Result};
use crate::messaging::{
    bots::{self, Bot, TrustLevel},
    Hub,
};
use axum::http::StatusCode;
use kode_relay_protocol::{PaRevisionLifecycle, PaRevisionRecord};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

mod tuning;
mod lifecycle;
pub(super) mod skills;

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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    config: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    config_mode: Option<String>,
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

fn effective_cooldown(category: &str, requested: u64, bot: &Bot, history: &[TaskRecord]) -> u64 {
    let configured = bot
        .evolution
        .as_ref()
        .and_then(|config| config.category_cooldown_ms.get(category))
        .copied()
        .unwrap_or(DAY);
    let feedback = history.iter().rev().find(|task| {
        task.bot == bot.id
            && task.payload["proposal"]["category"].as_str() == Some(category)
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
    configured.max(requested).max(backoff).min(WEEK)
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

fn admit(history: &[TaskRecord], bot: &Bot, category: &str, dedup_key: &str, cooldown: u64, now: u64) -> Result<()> {
    if history.iter().any(|task| {
        let previous = &task.payload["proposal"];
        let same_key = previous["dedup_key"].as_str() == Some(dedup_key);
        let demoted_category = previous["category"].as_str() == Some(category)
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
    budget(history, bot, now)
}

pub(super) fn create(hub: &Hub, bot: &Bot, args: Value) -> Result<Value> {
    create_from(hub,bot,args,None)
}
pub(super) fn create_from(hub:&Hub,bot:&Bot,args:Value,source:Option<(&str,Option<&str>)>)->Result<Value>{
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
    let cooldown = effective_cooldown(&proposal.category, proposal.cooldown_ms, &bot, &history);
    admit(&history, &bot, &proposal.category, &proposal.dedup_key, cooldown, now)?;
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
            payload: Some(json!({"proposal": payload,"source_session_id":source.map(|s|s.0),"source_workspace":source.and_then(|s|s.1)})),
            ..Default::default()
        },
    )?;
    if let Some(draft) = draft {
        launch_draft(hub, &task, draft)?;
    }
    super::super::pa_git_sync::changed(hub);
    Ok(json!({"task_id": task.id, "task": task}))
}

mod rules;
#[derive(Deserialize, Serialize)]
#[serde(tag = "evolution_action", rename_all = "snake_case")]
enum Evolution {
    EvolvePaSop(rules::Edit),
    EvolvePaDod(rules::Edit),
    EvolvePartnerMemory { bot_id: String, rule: String },
    TuneDelegationRole(tuning::Route),
    TunePartnerDelegation { bot_id: String, delegation: Option<bots::BotDelegation> },
    TunePartnerConfig {
        reasoning_effort: Option<String>,
        persona: Option<String>,
        permission_ceiling: Option<String>,
        bot_id: String,
        model: Option<String>,
        backend_key: Option<String>,
        tagline: Option<String>,
    },
    CreatePartner(Value),
    EquipPartner(Value),
    ArchivePartner(Value),
}

pub(super) fn team_propose(hub: &Hub, args: Value) -> Result<Value> {
    let mut input = args.clone();
    if matches!(args["evolution_action"].as_str(),Some("create_partner"|"equip_partner"|"archive_partner")) {
        for key in ["title","evidence","idempotency_key","dedup_key","cooldown_ms"] {
            input.as_object_mut().unwrap().remove(key);
        }
    }
    if input["evolution_action"] == "tune_partner_config" && input.get("delegation").is_some() {
        if ["reasoning_effort", "persona", "permission_ceiling", "model", "backend_key", "tagline"]
            .iter().any(|key| !input[*key].is_null())
        {
            return Err(denied("Submit delegation and partner runtime changes separately"));
        }
        input["evolution_action"] = json!("tune_partner_delegation");
        if input["delegation"] == "inherit" {
            input["delegation"] = Value::Null;
        }
    }
    let evolution: Evolution = serde_json::from_value(input).map_err(|err| denied(err.to_string()))?;
    let title = args["title"].as_str().filter(|s| !s.trim().is_empty() && s.chars().count() <= 200)
        .ok_or_else(|| denied("A title of up to 200 characters is required"))?;
    let key = args["idempotency_key"].as_str().filter(|key| crate::messaging::model::valid_id(key))
        .ok_or_else(|| denied("Invalid idempotency key"))?;
    let evidence = args["evidence"].as_str().filter(|s| !s.trim().is_empty() && s.chars().count() <= 4000)
        .ok_or_else(|| denied("Evidence must contain 1–4000 characters"))?;
    let bot_id = match &evolution {
        Evolution::EvolvePartnerMemory { bot_id, rule } => {
            if rule.trim().is_empty() || rule.chars().count() > 4000 {
                return Err(denied("Rule must contain 1–4000 characters"));
            }
            Some(bot_id)
        }
        Evolution::TunePartnerConfig { bot_id, .. } | Evolution::TunePartnerDelegation { bot_id, .. } => Some(bot_id),
        Evolution::TuneDelegationRole(route) => route.bot_id.as_ref(),
        Evolution::EvolvePaSop(_) | Evolution::EvolvePaDod(_) | Evolution::CreatePartner(_) => None,
        Evolution::EquipPartner(v)|Evolution::ArchivePartner(v)=>match &v["bot_id"] { Value::String(id)=>Some(id),_=>None },
    };
    let id = format!("task-pa-{}", &super::store::digest(key)[..40]);
    let change = &evolution;
    let evolution = json!(change);

    let _gate = hub.ext.approval_gate.lock();
    if let Some(task) = hub.ext.store.task(&id)? {
        if task.title != title || task.detail != evidence
            || task.payload["proposal"]["evolution"] != evolution
        {
            return Err(Error(StatusCode::CONFLICT, "Idempotency key already used".into()));
        }
        return Ok(json!({"task_id":task.id,"task":task}));
    }
    let now = crate::now_ms();
    let bot = match bot_id {
        Some(id) => bots::resolve(hub, id).map_err(|err| denied(err.to_string()))?.0,
        None => serde_json::from_value(json!({"id":"pa","name":"PA","backend_key":""}))
            .map_err(|err| denied(err.to_string()))?,
    };
    if let Some(profile) = crate::messaging::pa_local::reflection_profile(hub) {
        let public = args.to_string();
        if bot.authorized_workspaces().any(|path| !path.is_empty() && public.contains(path)
            && crate::messaging::pa_local::private(&profile, "", "", path)) {
            return Err(denied("Private workspace paths cannot appear in team proposals"));
        }
    }
    let mut role = String::new();
    let high = match change {
        Evolution::EvolvePaSop(edit) => { edit.sop(hub,None)?; true }
        Evolution::EvolvePaDod(edit) => { edit.dod(hub)?; true }
        Evolution::CreatePartner(_) | Evolution::EquipPartner(_) | Evolution::ArchivePartner(_) => {
            if let Some(profile) = crate::messaging::pa_local::reflection_profile(hub) {
                let public = args.to_string();
                if profile.private_scopes.iter().any(|s| s.pa_private && !s.scope_id.is_empty()
                    && public.contains(json!(s.scope_id).to_string().trim_matches('"'))) {
                    return Err(denied("Private scope in proposal"));
                }
            }
            let result = lifecycle::run(hub, &id, &evolution, false).map_err(|e| denied(e.to_string()))?;
            if result["rejected"] == true { return Ok(result); }
            matches!(change, Evolution::CreatePartner(_) | Evolution::ArchivePartner(_))
                || result["high"] == true || evolution["delegation"].is_object()
        }
        Evolution::TunePartnerConfig { .. } => tuning::partner(hub, &mut bot.clone(), change)?,
        Evolution::TuneDelegationRole(route) => {
            role = route.run(hub, None)?;
            evolution["permission_ceiling"].is_string() || evolution["inherit"] == true
        }
        _ => false,
    };
    let category = if matches!(change,Evolution::EvolvePaDod(_)) { "verification_dod" } else if matches!(change, Evolution::TuneDelegationRole(_)) { "delegation_route_revision" }
        else { evolution["evolution_action"].as_str().unwrap_or_default() };
    let default_key = format!("team-{category}-{role}-{}", bot_id.map(String::as_str)
        .or_else(|| evolution["name"].as_str()).unwrap_or_default());
    let dedup_key = args["dedup_key"].as_str().unwrap_or(&default_key);
    if dedup_key.trim().is_empty() || dedup_key.len() > 200 {
        return Err(denied("Invalid dedup key"));
    }
    let history = hub.ext.store.proposal_history(now.saturating_sub(WEEK))?;
    let cooldown = effective_cooldown(category, args["cooldown_ms"].as_u64().unwrap_or(0), &bot, &history);
    admit(&history, &bot, category, dedup_key, cooldown, now)?;
    let payload = json!({"proposal":{"category":category, "evolution":evolution, "role_id":role, "risk":if high {"high"} else {"medium"},
        "dedup_key":dedup_key, "cooldown_ms":cooldown}});
    let mut task = TaskRecord {
        id, bot: bot_id.map_or_else(|| "pa".into(), |id| id.clone()),
        kind: "proposal".into(), title: title.into(), detail: evidence.into(),
        status: "needs_user".into(), reason: String::new(), payload,
        session_id: None, session_uuid: None, due: None, nudged: 0,
        last_activity: now, created: now, updated: now, closed: None,
    };
    let auto_applied = match change {
        Evolution::TuneDelegationRole(route) if route.bot_id.is_some() => {
            route.run(hub, Some((&task.id, Some(evidence))))?;
            true
        }
        Evolution::TunePartnerDelegation { delegation, .. } => {
            let version = bots::roster(hub)?.0;
            tuning::apply_partner_delegation(hub, &task.id, &mut bot.clone(), version, delegation.clone(), Some(evidence))?;
            true
        }
        _ => false,
    };
    if auto_applied {
        task.status = "done".into();
        task.closed = Some(now);
        task.payload["proposal"]["action_taken"] = json!("auto_applied");
        hub.ext.store.save_task(&task)?;
        super::pa_decision_journal::record(hub, &task, "proposal_reviewed", "auto_applied",
            &format!("已自动更新伙伴「{}」委派配置，修订号 {}，可回滚", bot.name, task.id));
    }
    if task.status == "needs_user" {
        hub.ext.store.save_task(&task)?;
        if let Err(error) = super::pa_proxy::route(hub, &task) {
            tracing::warn!(?error, task=%task.id, "PA proposal pre-review unavailable");
        }
    }
    hub.ext.watches.changed(hub);
    super::super::pa_git_sync::changed(hub);
    Ok(json!({"task_id":task.id,"task":task}))
}

pub(in crate::messaging) const REVISION_PREFIX: &str = "pa_revision_log:";

pub(super) fn revisions(hub: &Hub) -> Result<Vec<PaRevisionRecord>> {
    let mut records = hub.ext.store.states_with_prefix(REVISION_PREFIX)?
        .into_iter()
        .map(|(_, value)| serde_json::from_value::<PaRevisionRecord>(value))
        .collect::<std::result::Result<Vec<_>, _>>()
        .map_err(|error| denied(error.to_string()))?;
    records.sort_by_key(|record| (record.created_at_ms, record.version));
    Ok(records)
}

pub(super) fn revision_account(hub: &Hub, id: &str) -> Result<Option<[String; 3]>> {
    let value = hub.ext.store.state(&format!("{REVISION_PREFIX}{id}"))?.unwrap_or_default();
    serde_json::from_value(value["account"].clone()).map_err(|error| denied(error.to_string()))
}

pub(in crate::messaging) fn save_revision(hub: &Hub, revision: &PaRevisionRecord) -> Result<()> {
    save_with_schedules(hub, revision, None)
}

fn save_with_schedules(hub: &Hub, revision: &PaRevisionRecord,
    schedules: Option<(&[super::store::WatchRecord], &[super::store::WatchRecord])>) -> Result<()> {
    let key = format!("{REVISION_PREFIX}{}", revision.revision_id);
    let previous = hub.ext.store.state(&key)?;
    let ctx = hub.ctx.upgrade();
    let account = if previous.is_some() {
        revision_account(hub, &revision.revision_id)?
    } else {
        ctx.as_deref().and_then(crate::cloud_sync::CloudSyncManager::pa_profile_account)
    };
    let mut value = serde_json::to_value(revision).map_err(|error| denied(error.to_string()))?;
    value["account"] = json!(account);
    if revision.kind == "partner_delegation" && revision.lifecycle == PaRevisionLifecycle::Trial {
        hub.ext.store.save_pa_revision(&key, &value, None, None)?;
        return Ok(());
    }
    let outgoing = account.as_ref().map(|_| {
        let mut summary = value.clone();
        if let Some(fields) = summary.as_object_mut() {
            fields.remove("account");
            fields.remove("prior_value");
            fields.remove("payload");
        }
        summary["payload"] = revision.public_payload();
        let id = format!("task-pa-summary-{}-{:?}-{}",
            revision.revision_id, revision.lifecycle, revision.evaluated_at_ms.unwrap_or_default());
        kode_relay_protocol::PaGlobalProposal {
            id,
            category: "pa_revision_summary".into(),
            status: "done".into(),
            version: revision.version,
            target_device_id: None,
            evidence: String::new(),
            payload: summary,
        }
    });
    hub.ext.store.save_pa_revision(&key, &value, schedules, account.as_ref().zip(outgoing.as_ref()))?;
    super::super::pa_git_sync::changed(hub);
    super::publish_pa_event(hub, "pa.revision", json!({
        "revision_id": revision.revision_id, "kind": revision.kind,
        "lifecycle": revision.lifecycle, "version": revision.version,
    }));
    if let Some(ctx) = ctx {
        crate::cloud_sync::CloudSyncManager::notify_pa_changed(&ctx);
    }
    Ok(())
}

pub(in crate::messaging) fn trial(hub: &Hub, proposal_id: &str, kind: &str, scope: &str, prior: Value) -> Result<PaRevisionRecord> {
    if let Some(value) = hub.ext.store.state(&format!("{REVISION_PREFIX}{proposal_id}"))? {
        return serde_json::from_value(value).map_err(|error| denied(error.to_string()));
    }
    let now = crate::now_ms() as i64;
    let version = revisions(hub)?.iter().filter(|record| record.kind == kind)
        .map(|record| record.version).max().unwrap_or_default() + 1;
    let baseline = super::role_eval::compute_eval_metrics(hub, scope, now - WEEK as i64, now - 1,
        (kind == "tune_partner_config").then_some(&prior))?;
    Ok(PaRevisionRecord {
        revision_id: proposal_id.into(),
        kind: kind.into(),
        version,
        proposal_id: Some(proposal_id.into()),
        scope_key: scope.into(),
        lifecycle: PaRevisionLifecycle::Trial,
        payload: Value::Null,
        prior_value: Some(prior),
        baseline_metrics: Some(baseline),
        observed_metrics: None,
        created_at_ms: now,
        evaluated_at_ms: None,
    })
}

fn partner_config(bot: &Bot) -> Value {
    json!({"reasoning_effort":bot.reasoning_effort,"persona":bot.persona,"permission_ceiling":bot.permission_ceiling,"model": bot.model, "backend_key": bot.backend_key, "tagline": bot.tagline})
}

fn partner_memory_workspace(bot: &Bot, root: &std::path::Path) -> Result<std::path::PathBuf> {
    let workspace = bot.ensure_workspace(root).map_err(|err| denied(err.to_string()))?;
    let expected = root.canonicalize().map_err(|err| denied(err.to_string()))?;
    let workspace = workspace.canonicalize().map_err(|err| denied(err.to_string()))?;
    if !workspace.starts_with(&expected) {
        return Err(denied("Partner workspace is outside the partner root"));
    }
    if std::fs::symlink_metadata(workspace.join("MEMORY.md")).is_ok_and(|meta| meta.len() > 1_048_576) {
        return Err(denied("Partner MEMORY.md exceeds 1 MiB"));
    }
    Ok(workspace)
}

pub(in crate::messaging) fn revert_revision(hub: &Hub, revision_id: &str) -> Result<PaRevisionRecord> {
    let _gate = hub.ext.approval_gate.lock();
    revert_locked(hub, revision_id)
}

pub(super) fn revert_locked(hub: &Hub, revision_id: &str) -> Result<PaRevisionRecord> {
    let mut revision = revisions(hub)?.into_iter().find(|record| record.revision_id == revision_id)
        .ok_or_else(|| Error(StatusCode::NOT_FOUND, "PA revision not found".into()))?;
    if revision.lifecycle == PaRevisionLifecycle::Reverted {
        return Ok(revision);
    }
    let prior = revision.prior_value.clone().unwrap_or_default();
    match revision.kind.as_str() {
        "create_partner"|"equip_partner"|"archive_partner"=>{lifecycle::revert(hub,&revision).map_err(|e|denied(e.to_string()))?;revision.lifecycle=PaRevisionLifecycle::Reverted;return Ok(revision)}
        "mind_bootstrap" | "mind_distill" => {
            let dir = super::super::pa_home::ensure_pa_home(hub)?;
            super::super::pa_home::mind::restore(&dir, &revision.payload, &prior)?;
            super::super::pa_home::refresh_rules(hub);
        }
        "pa-file" => {
            let dir = super::super::pa_home::ensure_pa_home(hub)?;
            let name = revision.payload["name"]
                .as_str()
                .ok_or_else(|| denied("missing name"))?;
            if super::super::pa_home::read(&dir,super::super::pa_home::file_name(name)?)? != prior {
                super::super::pa_home::change(
                    hub,
                    &dir,
                    name,
                    &json!({"content":prior,"expected_sha256":revision.payload["sha256"]}),
                    false,
                )?;
            }
        }
        kind @ ("pa-dod" | "delegation-roles") => {
            {
                let _config_gate = hub.gate.lock();
                let current = hub.store.document(kind)?;
                if current["value"] != revision.payload && current["value"] != prior {
                    return Err(Error(StatusCode::CONFLICT, "PA configuration changed after this revision".into()));
                }
                if current["value"] != prior {
                    let version_key = format!("pa-local-config-version:{}:{kind}", hub.node_id());
                    let version = hub.store.document(&version_key)?;
                    hub.store.save_documents([
                        (kind, current["revision"].as_u64().unwrap_or_default(), prior.clone()),
                        (&version_key, version["revision"].as_u64().unwrap_or_default(),
                            json!(version["value"].as_i64().unwrap_or_default() + 1)),
                    ])?;
                }
            }
            if kind=="pa-dod"{crate::messaging::pa_home::refresh_rules(hub);}
            let payload = if prior.is_null() { json!([]) } else { prior };
            if let Some(account) = revision_account(hub, revision_id)? {
                hub.ext.store.queue_pa_proposal(&account, &kode_relay_protocol::PaGlobalProposal {
                    id: format!("task-pa-rollback-{revision_id}"),
                    category: if kind == "pa-dod" { "verification_dod" } else { "delegation_route_revision" }.into(),
                    status: "done".into(),
                    version: crate::now_ms() as i64,
                    target_device_id: None,
                    evidence: String::new(),
                    payload: json!({"applied_config":payload, "config_mode":"replace",
                        "action_taken":"approve_once", "reverts_revision_id":revision_id}),
                })?;
            }
        }
        "bot-delegation" | "partner_delegation" => {
            let after = if revision.kind == "partner_delegation" {
                &revision.payload["delegation"]
            } else {
                &revision.payload
            };
            let version = bots::roster(hub)?.0;
            let (mut bot, _) = bots::resolve(hub, &revision.scope_key)?;
            if &json!(bot.delegation) != after && json!(bot.delegation) != prior {
                return Err(Error(StatusCode::CONFLICT, "Delegation changed after trial".into()));
            }
            bot.delegation = serde_json::from_value(prior).map_err(|e| denied(e.to_string()))?;
            bots::replace_at(hub, bot, version)?;
        }
        "tune_partner_config" => {
            let version = bots::roster(hub)?.0;
            let (mut bot, _) = bots::resolve(hub, &revision.scope_key).map_err(|err| denied(err.to_string()))?;
            if partner_config(&bot) != revision.payload && partner_config(&bot) != prior {
                return Err(Error(StatusCode::CONFLICT, "Partner configuration changed after this revision".into()));
            }
            bot.reasoning_effort = prior["reasoning_effort"].as_str().map(str::to_owned);
            if let Some(v) = prior["persona"].as_str() { bot.persona = v.into(); }
            if let Some(v) = prior["permission_ceiling"].as_str() { bot.permission_ceiling = v.into(); }
            bot.model = prior["model"].as_str().map(str::to_owned);
            bot.tagline = prior["tagline"].as_str().map(str::to_owned);
            bot.backend_key = prior["backend_key"].as_str().ok_or_else(|| denied("Missing backend snapshot"))?.into();
            bots::replace_at(hub, bot, version)?;
        }
        "evolve_partner_memory" => {
            let (bot, root) = bots::resolve(hub, &revision.scope_key).map_err(|err| denied(err.to_string()))?;
            let workspace = partner_memory_workspace(&bot, &root)?;
            let existing = crate::messaging::bot_prompt::read_safe_rule_file(&workspace, &workspace, "MEMORY.md").map_err(anyhow::Error::from)?;
            if json!(existing) != revision.payload["memory"] && json!(existing) != prior {
                return Err(Error(StatusCode::CONFLICT, "Partner memory changed after this revision".into()));
            }
            if let Some(fact_id) = revision.payload["fact_id"].as_str() {
                let memory = hub.ctx.upgrade().and_then(|ctx| ctx.effective_memory())
                    .ok_or_else(|| denied("Memory store is unavailable"))?;
                let mut memory = memory.store.try_lock().map_err(|_| {
                    Error(StatusCode::SERVICE_UNAVAILABLE, "Memory store busy; retry rollback".into())
                })?;
                memory.deprecate(fact_id, "PA revision reverted")?;
            }
            if let Some(before) = prior.as_str() {
                crate::messaging::bot_prompt::write_if_changed_atomic(
                    &workspace, "MEMORY.md", before, existing.as_deref(),
                ).map_err(anyhow::Error::from)?;
            } else if existing.is_some() {
                std::fs::remove_file(workspace.join("MEMORY.md")).map_err(anyhow::Error::from)?;
            }
        }
        _ => return Err(denied("Unsupported PA revision kind")),
    }
    revision.lifecycle = PaRevisionLifecycle::Reverted;
    save_revision(hub, &revision)?;
    Ok(revision)
}

fn apply_evolution(hub: &Hub, id: &str, evolution: Evolution) -> Result<()> {

    match evolution {
        Evolution::EvolvePaSop(edit)=> edit.sop(hub,Some(id))?,
        Evolution::EvolvePaDod(_)=>return Err(denied("Expected DoD approval")),
        ref change @ (Evolution::CreatePartner(_)|Evolution::EquipPartner(_)|Evolution::ArchivePartner(_)) => {
            lifecycle::run(hub,id,&json!(change),true).map_err(|e|denied(e.to_string()))?;
        }
        Evolution::TuneDelegationRole(route) => { route.run(hub, Some((id, None)))?; }
        Evolution::TunePartnerDelegation { .. } => return Err(denied("Delegation changes use automatic application")),
        ref change @ Evolution::TunePartnerConfig { ref bot_id, .. } => {
            let version = bots::roster(hub)?.0;
            let (mut bot, _) = bots::resolve(hub, &bot_id).map_err(|err| denied(err.to_string()))?;
            let mut revision = trial(hub, id, "tune_partner_config", &bot_id, partner_config(&bot))?;
            tuning::partner(hub, &mut bot, change)?;
            revision.payload = partner_config(&bot);
            bots::replace_at(hub, bot, version)?;
            save_revision(hub, &revision)?;
        }
        Evolution::EvolvePartnerMemory { bot_id, rule } => {
            use kode_memory::{fact::Scope, store::{ProposeResult, Verdict}};
            let (bot, root) = bots::resolve(hub, &bot_id).map_err(|err| denied(err.to_string()))?;
            let workspace = partner_memory_workspace(&bot, &root)?;
            let existing = crate::messaging::bot_prompt::read_safe_rule_file(
                &workspace, &workspace, "MEMORY.md",
            ).map_err(|err| denied(err.to_string()))?;
            let mut revision = trial(hub, id, "evolve_partner_memory", &bot_id, json!(existing))?;
            let marker = format!("<!-- {id} -->");
            let memory = hub.ctx.upgrade().and_then(|ctx| ctx.effective_memory())
                .ok_or_else(|| denied("Memory store is unavailable"))?;
            let mut memory = memory.store.try_lock().map_err(|_| {
                Error(StatusCode::SERVICE_UNAVAILABLE, "Memory store busy; retry approval".into())
            })?;
            let pending = memory.list_pending().map_err(|err| denied(err.to_string()))?;
            let result = if let Some(fact) = pending.iter().find(|fact| fact.meta.author == id) {
                ProposeResult::Accepted { id: fact.meta.id.clone() }
            } else {
                memory.propose(id, None, Scope::Bot(bot_id), &rule, vec![], None, None,
                    None, false, None, None).map_err(|err| denied(err.to_string()))?
            };
            let fact_id = match result {
                ProposeResult::Accepted { id } => {
                    memory.review(&id, Verdict::Approve).map_err(|err| denied(err.to_string()))?;
                    Some(id)
                }
                ProposeResult::AutoCommitted { id } => Some(id),
                ProposeResult::Promoted { .. } | ProposeResult::Merged { .. }
                | ProposeResult::Duplicate(_) => None,
                _ => return Err(denied("Memory store did not admit the rule")),
            };
            let before = existing.as_deref().unwrap_or_default();
            if !before.contains(&marker) || revision.payload.is_null() {
                revision.payload = json!({"memory":existing, "fact_id":fact_id});
            }
            if !before.contains(&marker) {
                let rule = rule.split_whitespace().collect::<Vec<_>>().join(" ");
                let next = format!("{before}\n{marker}\n- {rule}\n");
                crate::messaging::bot_prompt::write_if_changed_atomic(
                    &workspace, "MEMORY.md", &next, existing.as_deref(),
                ).map_err(|err| denied(err.to_string()))?;
                revision.payload["memory"] = json!(next);
            }
            save_revision(hub, &revision)?;
        }
    }
    Ok(())
}

#[derive(Clone, Copy)]
pub(super) enum Review {
    Approve,
    Draft,
    Trust,
    Ignore,
}

pub(super) fn review(hub: &Hub, id: &str, action: Review) -> Result<TaskRecord> {
    review_at_version(hub, id, action, None, false)
}

pub(super) fn review_at_version(
    hub: &Hub, id: &str, action: Review, expected: Option<i64>, pa_review: bool,
) -> Result<TaskRecord> {
    let _gate=hub.ext.approval_gate.lock();
    let task = apply_owner_review(hub, id, action, expected, pa_review)?;
    let action = match action {
        Review::Approve => "approve", Review::Ignore => "ignore_demote",
        Review::Trust => "trust_category_l3", Review::Draft => "draft_worktree",
    };
    super::pa_decision_journal::record(hub, &task, "proposal_reviewed", action, "");
    Ok(task)
}

pub(super) fn owner_only(task: &TaskRecord) -> bool {
    let p = &task.payload["proposal"];
    p.get("evolution").is_some() || matches!(p["category"].as_str(), Some("delegation_route_revision" | "evolution_revert_or_tune"))
}

pub(super) fn apply_review(hub: &Hub, id: &str, action: Review, expected: Option<i64>, pa_review: bool) -> Result<TaskRecord> {
    if hub.ext.store.task(id)?.as_ref().is_some_and(owner_only) { return Err(denied("Owner approval required")); }
    apply_owner_review(hub, id, action, expected, pa_review)
}

fn apply_owner_review(hub: &Hub, id: &str, action: Review, expected: Option<i64>, pa_review: bool) -> Result<TaskRecord> {
    let store = &hub.ext.store;
    super::super::pa_git_sync::changed(hub);
    let mut task = store
        .task(id)?
        .ok_or_else(|| Error(StatusCode::NOT_FOUND, "Proposal not found".into()))?;
    if task.kind != "proposal" {
        return Err(Error(StatusCode::NOT_FOUND, "Proposal not found".into()));
    }

    if expected.is_some_and(|version| version != task.updated as i64)
        || (pa_review && task.status != "needs_user")
    {
        return Err(Error(StatusCode::CONFLICT, "PA proposal changed".into()));
    }
    if task.status != "needs_user" {
        return Err(denied("Proposal is no longer awaiting review"));
    }
    if task.payload["proposal"]["category"] == "architecture_smell" {
        let ignored = matches!(action, Review::Ignore);
        task.status = if ignored { "cancelled" } else { "done" }.into();
        task.updated = crate::now_ms();
        task.closed = Some(task.updated);
        task.payload["proposal"]["action_taken"] = json!(if ignored {
            "ignore_demote"
        } else {
            "approve_once"
        });
        task.payload["proposal"]["user_review"] = json!({
            "outcome": if ignored { "reject" } else { "approve" },
            "reason": task.payload["proposal"]["action_taken"], "at_ms": task.updated
        });
        store.save_proposal_decision(&task, &[])?;
        return Ok(task);
    }
    if task.payload["proposal"]["category"] == "evolution_revert_or_tune" {
        if matches!(action, Review::Draft) {
            return Err(denied("Revision recovery requires an approval decision"));
        }
        if matches!(action, Review::Approve | Review::Trust) {
            let revision_id = task.payload["proposal"]["revision_id"].as_str()
                .ok_or_else(|| denied("Missing PA revision ID"))?;
            revert_locked(hub, revision_id)?;
        }
        let ignored = matches!(action, Review::Ignore);
        task.status = if ignored { "cancelled" } else { "done" }.into();
        task.updated = crate::now_ms();
        task.closed = Some(task.updated);
        task.payload["proposal"]["action_taken"] = json!(if ignored { "ignore_demote" } else { "approve_once" });
        store.save_proposal_decision(&task, &[])?;
        hub.ext.watches.changed(hub);
        return Ok(task);
    }
    let mut expected_config = None;
    if task.payload["proposal"]["evolution"]["evolution_action"]=="evolve_pa_dod" && !matches!(action,Review::Ignore) {
        let edit:rules::Edit=serde_json::from_value(task.payload["proposal"]["evolution"].clone()).map_err(|e|denied(e.to_string()))?;
        let (config,version)=edit.dod(hub)?;
        expected_config=Some(version);
        task.payload["proposal"]["config"]=config;
        task.payload["proposal"]["config_mode"]=json!("replace");
    }
    if let Some(evolution) = task.payload["proposal"].get("evolution").filter(|_|expected_config.is_none()) {
        let decision = match action {
            Review::Approve | Review::Trust => {
                apply_evolution(hub, id, serde_json::from_value(evolution.clone())
                    .map_err(|err| denied(err.to_string()))?)?;
                "approve_once"
            }
            Review::Ignore => "ignore_demote",
            Review::Draft => return Err(denied("Team evolution requires an approval decision")),
        };
        if matches!(action, Review::Ignore) {
            let now = crate::now_ms();
            let history = store.proposal_history(now.saturating_sub(WEEK))?;
            let category = task.payload["proposal"]["category"].as_str().unwrap_or_default();
            let previous = history.iter().rev().find(|row| {
                row.bot == task.bot && row.closed.is_some()
                    && row.payload["proposal"]["category"].as_str() == Some(category)
            });
            let previous = previous.map(|row| &row.payload["proposal"]);
            let pairs = previous.and_then(|row| row["strike_pairs"].as_u64()).unwrap_or(0);
            let consecutive = previous.and_then(|row| row["consecutive_ignores"].as_u64()).unwrap_or(0) + 1;
            let proposal = &mut task.payload["proposal"];
            proposal["strike_pairs"] = json!(pairs + consecutive / 2);
            proposal["consecutive_ignores"] = json!(consecutive % 2);
            if consecutive == 2 {
                proposal["cooldown_ms"] = json!(if pairs == 0 { 2 * DAY } else { WEEK });
            }
        }
        task.status = if matches!(action, Review::Ignore) { "cancelled" } else { "done" }.into();
        task.updated = crate::now_ms();
        task.closed = Some(task.updated);
        task.payload["proposal"]["action_taken"] = json!(decision);
        if decision == "approve_once" && task.payload["proposal"]["evolution"]["scope"] == "global" {
            let revision = store.state(&format!("{REVISION_PREFIX}{id}"))?.ok_or_else(||denied("Missing route revision"))?;
            task.payload["proposal"]["applied_config"] = revision["payload"]["roles"].clone();
            task.payload["proposal"]["config_mode"] = json!("replace");
            let ctx = hub.ctx.upgrade();
            let account = ctx.as_deref().and_then(crate::cloud_sync::CloudSyncManager::pa_profile_account);
            store.save_approved_pa_config(&task, account.as_ref())?;
        } else {
            store.save_proposal_decision(&task, &[])?;
        }
        hub.ext.watches.changed(hub);
        return Ok(task);
    }
    let now = crate::now_ms();
    let trace = tasks::trace_id_for(&task);
    let proposal = &mut task.payload["proposal"];
    let category = proposal["category"].as_str().unwrap_or_default().to_owned();
    let kind = match category.as_str() {
        "verification_dod" => Some("pa-dod"),
        "delegation_route_revision" => Some("delegation-roles"),
        _ => None,
    };
    if let Some(kind) = kind {
        if matches!(action, Review::Ignore) {
            proposal["action_taken"] = json!("ignore_demote");
            task.status = "cancelled".into();
            task.updated = now;
            task.closed = Some(now);
            store.save_proposal_decision(&task, &[])?;
            return Ok(task);
        }
        if !matches!(action, Review::Approve | Review::Trust) {
            return Err(denied("Unsupported PA config decision"));
        }
        let config = proposal.get("config").ok_or_else(|| denied("Missing PA config"))?;
        let replace = match proposal["config_mode"].as_str() {
            None | Some("merge") => false,
            Some("replace") => true,
            Some(_) => return Err(denied("Unknown PA config mode")),
        };
        let config = if kind == "delegation-roles" {
            let document = hub.store.document(kind).map_err(|err| denied(err.to_string()))?;
            let mut roles = crate::messaging::delegation_roles::all(&document)
                .map_err(|err| denied(err.to_string()))?;
            for role in crate::messaging::delegation_roles::validate(config)
                .map_err(|err| denied(err.to_string()))?
            {
                roles.retain(|old| old.id != role.id);
                roles.push(role);
            }
            json!(roles)
        } else {
            let mut config = config.clone();
            if let Some(rules) = config.as_array_mut() {
                for rule in rules {
                    if expected_config.is_some() && rule["id"]!=proposal["evolution"]["rule_id"] {continue;}
                    rule["meta"] = json!({"source":"approved","updated_at_ms":now,"revision_id":id,
                        "evidence":proposal["title"].as_str().unwrap_or_default()});
                }
            }
            config
        };
        let scope = proposal["evolution"]["task_type"].as_str().or_else(||config.as_array().and_then(|items| items.first())
            .and_then(|item| item["task_type"].as_str())).unwrap_or("*");
        let mut revision = trial(hub, id, kind, scope, hub.store.document(kind)?["value"].clone())?;
        let applied_config = config.clone();
        crate::messaging::delegation_roles::apply_pa_config_at(
            hub,
            hub.node_id(),
            kode_relay_protocol::PaConfigSyncPatch {
                kind: kind.into(),
                replace,
                version: 0,
                payload: config,
            },expected_config,
        ).map_err(|err| denied(err.to_string()))?;
        revision.payload = hub.store.document(kind)?["value"].clone();
        save_revision(hub, &revision)?;
        proposal["applied_config"] = applied_config;
        proposal["action_taken"] = json!(if matches!(action, Review::Trust) { "trust_category_l3" } else { "approve_once" });
        task.status = "done".into();
        task.updated = now;
        task.closed = Some(now);
        let ctx = hub.ctx.upgrade();
        let account = ctx.as_deref().and_then(crate::cloud_sync::CloudSyncManager::pa_profile_account);
        store.save_approved_pa_config(&task, account.as_ref())?;
        hub.ext.watches.changed(hub);
        if let Some(ctx) = ctx {
            crate::cloud_sync::CloudSyncManager::notify_pa_changed(&ctx);
        }
        return Ok(task);
    }
    let (mut bot, root) = bots::resolve(hub, &task.bot).map_err(|err| denied(err.to_string()))?;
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
