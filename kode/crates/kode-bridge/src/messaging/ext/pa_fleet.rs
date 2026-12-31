//! Read-only fleet portrait for the PA session.
//!
//! PA supervises partners but never executes work itself: this tool only reads
//! roster, task, evaluation, model and quota state. It deliberately exposes no
//! `role_id` dispatch path; `session_tools::require_pa_partner` remains the
//! only gate for creating sessions from a PA session.

use super::{role_eval, Result};
use crate::messaging::{bot_prompt, bots, delegation_roles, pa_local, Hub};
use kode_relay_protocol::{DeviceStateSummary, PaPartnerSummary};
use serde_json::{json, Value};
use std::{collections::BTreeMap, sync::Arc, time::Duration};

/// Bounded so one partner's persona/skills cannot blow the PA context budget.
const PERSONA_CHARS: usize = 240;
const SKILL_DESCRIPTION_CHARS: usize = 120;
const MAX_BACKENDS: usize = 8;
const MODEL_PROBE_TIMEOUT: Duration = Duration::from_secs(2);
const QUOTA_TIMEOUT: Duration = Duration::from_secs(3);

fn take(text: &str, limit: usize) -> String {
    let mut out: String = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if out.chars().count() > limit {
        out = out.chars().take(limit.saturating_sub(1)).collect();
        out.push('…');
    }
    out
}

/// Persona responsibilities from the partner home's managed `AGENTS.md`
/// region, falling back to the configured evolution charter / tagline.
pub(in crate::messaging) fn persona_summary(bot: &bots::Bot, root: &std::path::Path) -> String {
    let mut parts = Vec::new();
    if let Ok(text) = std::fs::read_to_string(bot.home(root).join("AGENTS.md")) {
        let managed = text
            .find(bot_prompt::PERSONA_BLOCK_START)
            .zip(text.find(bot_prompt::PERSONA_BLOCK_END))
            .filter(|(start, end)| end > start)
            .map(|(start, end)| &text[start + bot_prompt::PERSONA_BLOCK_START.len()..end])
            .unwrap_or(&text);
        // The user's own notes outside the managed region belong to the partner,
        // not to the fleet portrait; only summarize the responsibility lines.
        for line in managed.lines() {
            let line = line.trim();
            if line.contains("伙伴责任契约") || line.contains("伙伴定位")
                || line.starts_with("负责")
            {
                parts.push(line.to_owned());
            }
        }

    }
    if parts.is_empty() {
        if let Some(charter) = bot.evolution.as_ref().map(|c| c.charter.trim()).filter(|s| !s.is_empty()) {
            parts.push(format!("伙伴责任契约：{}", take(charter, PERSONA_CHARS)));
        }
        if let Some(tagline) = bot.tagline.as_deref() {
            parts.push(format!("伙伴定位：{}", take(tagline, 120)));
        }
    }
    parts.retain(|line| !line.contains("已授权关联工作区") && !line.contains(['/', '\\']));
    take(&parts.join("；"), PERSONA_CHARS)
}

pub(super) fn partner_connectors(hub: &Hub, bot_id: &str) -> Vec<Value> {
    let doc = hub.store.document("bot-connectors").unwrap_or_default();
    let rows = doc
        .pointer("/value/connectors")
        .or_else(|| doc.get("connectors"))
        .and_then(Value::as_array)
        .into_iter()
        .flatten();
    rows.filter(|row| {
        row["bot_id"].as_str() == Some(bot_id)
            && row["enabled"].as_bool() != Some(false)
            && matches!(row["type"].as_str(), Some("wecom" | "tapd" | "github"))
    })
    .map(|row| json!({
        "type": row["type"],
        "name": row["name"].as_str().map(|name| take(name, 80)).unwrap_or_default(),
    }))
    .collect()
}

fn delegation(bot: &bots::Bot) -> Value {
    let Some(config) = bot.delegation.as_ref() else {
        return json!({"enabled": null, "roles": [], "trigger_prompt": Value::Null});
    };
    json!({
        "enabled": config.enabled,
        "trigger_prompt": config.trigger_prompt.as_deref().map(|p| take(p, 160)),
        "roles": config.roles.iter().filter(|role| role.enabled).map(|role| json!({
            "id": role.id, "name": take(&role.name, 60),
        })).collect::<Vec<_>>(),
    })
}

fn performance(stats: &role_eval::FleetStats, bot_id: &str) -> Value {
    let rows: Vec<&role_eval::FleetEval> = stats.partners.iter().filter(|row| row.target_id == bot_id).collect();
    let total: usize = rows.iter().map(|row| row.total_runs).sum();
    let completed: usize = rows.iter().map(|row| row.completed).sum();
    let rework: usize = rows.iter().map(|row| row.rework_count).sum();
    let stuck: usize = rows.iter().map(|row| row.timeout_or_stuck).sum();
    let weighted_duration = rows.iter().map(|row| row.avg_duration_ms * row.total_runs as f64).sum::<f64>();
    json!({
        "sample_count": total,
        "success_rate": completed as f64 / total.max(1) as f64,
        "avg_duration_ms": weighted_duration / total.max(1) as f64,
        "rework_count": rework,
        "timeout_or_stuck_rate": stuck as f64 / total.max(1) as f64,
        "health_status": rows.iter().map(|row| row.health_status).min().unwrap_or("cold"),
        "edges": rows.iter().map(|row| json!({
            "backend_key": row.backend_key, "model": row.model,
            "total_runs": row.total_runs, "success_rate": row.success_rate,
            "median_duration_ms": row.median_duration_ms,
        })).collect::<Vec<_>>(),
    })
}

/// Shared PA-only fields. The catalog projects the richer fleet rows into
/// its original flat arrays of workspace paths and role identifiers.
pub(super) fn partner_portrait(
    hub: &Hub,
    bot: &bots::Bot,
    profile: Option<&kode_relay_protocol::PaCognitiveProfile>,
    sessions: &[Value],
) -> Value {
    let visible = |path: &str| {
        std::path::Path::new(path).is_absolute()
            && profile.is_none_or(|p| !pa_local::private(p, "", "", path))
    };
    let workspaces: Vec<Value> = bot.authorized_workspaces()
        .filter(|path| visible(path))
        .map(|path| json!({"path": path}))
        .collect();
    let main = sessions.iter().map(|row| &row["dto"]).find(|dto| {
        dto["bot_id"].as_str() == Some(bot.id.as_str())
            && dto["bot_kind"] == "main"
            && dto["runtime_online"] == true
            && dto["status"] != "exited"
    });
    let open_tasks = hub.ext.store.open_task_summaries(&bot.id).unwrap_or_default();
    json!({
        "id": bot.id,
        "name": bot.name,
        "tagline": bot.tagline.as_deref().map(|t| take(t, 120)).unwrap_or_default(),
        "workspaces": workspaces,
        "skills": bot.skills.iter().map(|skill| json!({
            "slug": skill.slug,
            "description": skill.description.as_deref().map(|d| take(d, SKILL_DESCRIPTION_CHARS)).unwrap_or_default(),
        })).collect::<Vec<_>>(),
        "connectors": partner_connectors(hub, &bot.id),
        "delegation": delegation(bot),
        "messaging_node_id": hub.node_id(),
        "main_session": {
            "online": main.is_some(),
            "session_id": main.and_then(|dto| dto["messaging_session_id"].as_str()),
            "backend_key": bot.backend_key,
            "model": bot.model, "reasoning_effort": bot.reasoning_effort,
        },
        "open_tasks": open_tasks.len(),
    })
}

fn local_partner(
    hub: &Hub,
    bot: &bots::Bot,
    root: &std::path::Path,
    profile: Option<&kode_relay_protocol::PaCognitiveProfile>,
    summary: Option<&PaPartnerSummary>,
    eval: &role_eval::FleetStats,
    sessions: &[Value],
) -> Value {
    let mut row = partner_portrait(hub, bot, profile, sessions);
    if row["main_session"]["session_id"].is_null() {
        row["main_session"]["session_id"] = json!(summary.and_then(|s| s.main_session_id.as_deref()));
    }
    row["persona_summary"] = json!(persona_summary(bot, root));
    row["load"] = json!({
        "busy_tasks": summary.map(|s| s.busy_tasks).unwrap_or_default(),
        "open_tasks": row["open_tasks"].take(),
        "status": summary.map(|s| s.status.as_str()).unwrap_or("available"),
    });
    row.as_object_mut().unwrap().remove("open_tasks");
    row["performance"] = performance(eval, &bot.id);
    row["online"] = json!(true);
    row["profile_complete"] = json!(true);
    row["quota_pressure"] = json!(summary.and_then(|s| s.quota_pressure));
    row["degraded"] = json!(summary.is_some_and(|s| s.degraded));
    row
}

fn remote_partner(summary: &PaPartnerSummary, device: &DeviceStateSummary, eval: &role_eval::FleetStats) -> Value {
    json!({
        "id": summary.bot_id,
        "name": summary.name, "reasoning_effort": summary.reasoning_effort,
        "tagline": take(&summary.tagline, 120),
        "persona_summary": summary.persona_summary,
        "workspaces": summary.workspaces,
        "skills": summary.skill_slugs,
        "connectors": [],
        "delegation": Value::Null,
        "main_session": {"online": summary.main_session_id.is_some(), "session_id": summary.main_session_id,
            "backend_key": summary.backend_key, "model": summary.model},
        "load": {"busy_tasks": summary.busy_tasks, "open_tasks": 0, "status": summary.status},
        "performance": performance(eval, &summary.bot_id),
        "messaging_node_id": summary.messaging_node_id.as_deref().unwrap_or(&device.device_id),
        "online": device.online,
        "quota_pressure": summary.quota_pressure,
        "degraded": summary.degraded,
        "profile_complete": false,
    })
}

async fn model_catalog(ctx: &Arc<crate::Ctx>) -> Value {
    let mut keys: Vec<String> = ctx.backends().into_iter()
        .filter(|(_, cfg)| cfg.is_enabled())
        .map(|(key, _)| key)
        .collect();
    keys.sort();
    keys.truncate(MAX_BACKENDS);
    let rows = futures_util::future::join_all(keys.into_iter().map(|key| {
        let ctx = Arc::clone(ctx);
        async move {
            let (status, value) = tokio::time::timeout(
                MODEL_PROBE_TIMEOUT,
                crate::mobile_setup::execute_hosted(ctx, "models", json!({"backend_key": key})),
            ).await.unwrap_or((504, json!({"detail":"model catalog probe timed out"})));
            let models: Vec<Value> = value["models"].as_array().into_iter().flatten().map(|model| json!({
                "id": model["id"],
                "label": model["label"],
                "supportedReasoningEfforts": model["reasoning_efforts"],
                "defaultReasoningEffort": model["default_reasoning_effort"],
            })).collect();
            json!({
                "backend_key": value["backend"].as_str().unwrap_or(&key),
                "status": status,
                "source": value["source"],
                "models": models,
                "warning": value["warning"],
                "detail": value["detail"],
            })
        }
    })).await;
    json!({"nodes": [{"node_id": "local", "backends": rows}]})
}

async fn quota_catalog() -> Value {
    let snapshot = tokio::time::timeout(QUOTA_TIMEOUT, crate::quota_usage::collect(false)).await
        .ok()
        .or_else(crate::quota_usage::cached_snapshot);
    let state = crate::worker_inventory::quota_state(snapshot.as_ref());
    crate::quota_usage::refresh_in_background();
    json!({
        "pressure": state.pressure,
        "fetched_at_ms": state.fetched_at_ms,
        "backends": state.backends,
    })
}

/// `pa_fleet_snapshot`: one read-only call for the whole partner fleet.
pub(super) async fn snapshot(
    hub: &Arc<Hub>,
    ctx: &Arc<crate::Ctx>,
    args: &Value,
) -> Result<Value> {
    let include_models = args["include_models"].as_bool().unwrap_or(true);
    let include_quota = args["include_quota"].as_bool().unwrap_or(true);
    let filter = args["partner"].as_str().or_else(|| args["bot_id"].as_str())
        .map(str::trim).filter(|s| !s.is_empty());

    let local = pa_local::device_summary(ctx, hub.node_id());
    let cloud = crate::cloud_sync::CloudSyncManager::pa_view::<Value>(ctx, "state").await;
    let mut devices: Vec<DeviceStateSummary> = cloud.as_ref().and_then(|(_, state)| {
        serde_json::from_value(state["devices"].clone()).ok()
    }).unwrap_or_default();
    devices.retain(|device| device.device_id != local.device_id);
    devices.insert(0, local);

    let (_, roster) = bots::roster(hub).unwrap_or_default();
    let profile = pa_local::reflection_profile(hub);
    let eval = role_eval::fleet_stats(hub);
    let sessions = crate::cloud_sync::session_snapshots(ctx);
    let summaries: BTreeMap<String, &PaPartnerSummary> = devices.iter()
        .flat_map(|device| device.partners.iter().map(move |p| (p.bot_id.clone(), p)))
        .collect();
    let mut partners = Vec::new();
    for device in &devices {
        for summary in &device.partners {
            if filter.is_some_and(|id| id != summary.bot_id && id != summary.name) {
                continue;
            }
            if let Some(bot) = roster.bots.iter().find(|bot| bot.id == summary.bot_id
                && summary.messaging_node_id.as_deref() == Some(hub.node_id()))
            {
                partners.push(local_partner(hub, bot, &roster.root(), profile.as_ref(), Some(summary), &eval, &sessions));
            } else if !partners.iter().any(|row| row["id"] == summary.bot_id) {
                partners.push(remote_partner(summary, device, &eval));
            }
        }
    }
    // A local bot with no published partner row still belongs to the fleet.
    for bot in &roster.bots {
        if filter.is_some_and(|id| id != bot.id && id != bot.name) || partners.iter().any(|row| row["id"] == bot.id) {
            continue;
        }
        partners.push(local_partner(hub, bot, &roster.root(), profile.as_ref(),
            summaries.get(&bot.id).copied(), &eval, &sessions));
    }

    let global_roles = delegation_roles::catalog(hub, None).await.unwrap_or_default();
    let mut partner_roles: BTreeMap<String, Vec<Value>> = BTreeMap::new();
    for bot in &roster.bots {
        let roles = delegation_roles::catalog(hub, Some(bot)).await.unwrap_or_default();
        partner_roles.insert(bot.id.clone(), roles);
    }
    let (models, quota) = tokio::join!(
        async { if include_models { model_catalog(ctx).await } else { Value::Null } },
        async { if include_quota { quota_catalog().await } else { Value::Null } },
    );
    let mut cold = super::pa_dispatch::cold_intents_by_bot(hub);
    let mut degraded = Vec::new();
    for (kind, routes) in [("bot", &eval.partners), ("role", &eval.roles)] {
        for edge in routes.iter().filter(|r|r.degradation.is_some()) {
            let candidate = models["nodes"][0]["backends"].as_array().into_iter().flatten().find_map(|b| {
                let q = quota["backends"].as_array()?.iter().find(|q| q["backend"]==b["backend_key"])?;
                if b["status"]!=200 || q["rateLimited"]!=false || q["pressure"].as_f64()?>=0.8 {return None}
                let m = b["models"].as_array()?.iter().find(|m|m["id"].is_string() &&
                    !(b["backend_key"]==edge.backend_key && m["id"]==edge.model) &&
                    !routes.iter().any(|r|r.degradation.is_some() && r.backend_key==b["backend_key"] && r.model==m["id"]))?;
                Some(json!({"backend_key":b["backend_key"],"model":m["id"],"reasoning_effort":m["defaultReasoningEffort"],"quota_pressure":q["pressure"]}))
            });
            degraded.push(json!({"target_kind":kind,"route":edge,"candidate":candidate}));
        }
    }
    Ok(json!({
        "available_skills": super::proposals::skills::available(),
        "role_templates": crate::messaging::onboarding::role_templates(),
        "fleet_hygiene":{"orphan_directories":std::fs::read_dir(roster.root()).into_iter().flatten().flatten()
            .filter(|e|e.file_type().is_ok_and(|t|t.is_dir()) && e.file_name().to_string_lossy().starts_with("bot_")
                && !roster.bots.iter().any(|b|b.id==e.file_name().to_string_lossy())).count()},
        "degraded_routes": degraded,
        "generated_at_ms": crate::now_ms(),
        "node_id": hub.node_id(),
        "devices": devices.iter().map(|device| json!({
            "device_id": device.device_id,
            "online": device.online,
            "os_arch": device.os_arch,
            "workspaces": device.workspaces,
        })).collect::<Vec<_>>(),
        "partners": partners,
        "delegationRoles": {"global": global_roles, "partners": partner_roles},
        "roleEval": {"partners": eval.partners, "roles": eval.roles},
        "models": models,
        "quota": quota,
        // Offline cold-start intents waiting for a remote node to come back.
        "cold_intents": partners.iter()
            .filter_map(|row| row["id"].as_str())
            .flat_map(|id| cold.remove(id).unwrap_or_default())
            .collect::<Vec<_>>(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn persona_and_skill_summaries_are_bounded() {
        assert_eq!(take("a  b\n c", 10), "a b c");
        assert_eq!(take(&"x".repeat(300), 20).chars().count(), 20);
        let bot: bots::Bot = serde_json::from_value(json!({
            "id":"bot_test","name":"Tester","backend_key":"claude",
            "persona":"负责验收","tagline":"盯质量","evolution":{"charter":"R".repeat(500)}
        })).unwrap();
        let summary = persona_summary(&bot, std::path::Path::new("/nonexistent"));
        let dir = tempfile::tempdir().unwrap();
        let home = bot.home(dir.path());
        std::fs::create_dir_all(&home).unwrap();
        std::fs::write(home.join("AGENTS.md"), "负责验收\n已授权关联工作区 /private/secret\n伙伴定位 /hidden").unwrap();
        assert_eq!(persona_summary(&bot, dir.path()), "负责验收");
        assert!(summary.chars().count() <= PERSONA_CHARS);
        assert!(summary.contains("伙伴责任契约") || summary.contains("伙伴定位"));
    }

    #[test]
    fn remote_portrait_preserves_published_fields() {
        let summary = PaPartnerSummary { persona_summary: Some("Reviewer".into()), workspaces: vec!["public".into()],
            skill_slugs: vec!["review".into()], ..Default::default() };
        let row = remote_partner(&summary, &Default::default(), &Default::default());
        assert_eq!(row["persona_summary"], "Reviewer");
        assert_eq!(row["workspaces"], json!(["public"]));
        assert_eq!(row["skills"], json!(["review"]));
    }

    #[test]
    fn performance_rolls_up_edges_without_a_sample() {
        let stats = role_eval::FleetStats::default();
        let empty = performance(&stats, "bot_missing");
        assert_eq!(empty["sample_count"], 0);
        assert_eq!(empty["success_rate"], 0.0);
        assert_eq!(empty["health_status"], "cold");
        let mut stats = role_eval::FleetStats::default();
        stats.partners.push(role_eval::FleetEval {
            target_id: "bot_a".into(), backend_key: "claude".into(), model: "m".into(),
            total_runs: 4, completed: 3, rework_count: 1, timeout_or_stuck: 1,
            avg_duration_ms: 100.0, success_rate: 0.75, health_status: "healthy",
            ..Default::default()
        });
        let row = performance(&stats, "bot_a");
        assert_eq!(row["sample_count"], 4);
        assert_eq!(row["rework_count"], 1);
        assert_eq!(row["edges"].as_array().unwrap().len(), 1);
    }
}
