//! Local owner decisions. Never inferred from agent text or replicated via PA Git.
use super::store::TaskRecord;
use crate::messaging::{bot_prompt, memory_routing::Routing, pa_home, pa_local, Hub};
use serde::{Deserialize, Serialize};
use std::{fs, path::Path};

const FILE: &str = "decision_journal.jsonl";
const LIMIT: usize = 1024 * 1024;
static WRITES: parking_lot::Mutex<()> = parking_lot::Mutex::new(());

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(in crate::messaging) struct PaDecisionEvent {
    pub id: String,
    pub timestamp_ms: u64,
    pub actor: String,
    pub bot_id: String,
    pub project_scope: Option<String>,
    pub decision_kind: String,
    pub target_id: String,
    pub title: String,
    pub summary: String,
    pub user_action: String,
    pub user_note: String,
}

fn state_dir(hub: &Hub) -> anyhow::Result<std::path::PathBuf> {
    let root = pa_home::home_path(hub).map_err(|e| anyhow::anyhow!("{}", e.1))?;
    fs::create_dir_all(&root)?;
    let dir = root.canonicalize()?.join("state");
    fs::create_dir_all(&dir)?;
    anyhow::ensure!(dir.canonicalize()? == dir, "unsafe PA state directory");
    Ok(dir)
}

fn contents(dir: &Path) -> anyhow::Result<String> {
    if let Ok(meta) = fs::symlink_metadata(dir.join(FILE)) {
        anyhow::ensure!(meta.len() <= LIMIT as u64, "oversize decision journal");
    }
    Ok(bot_prompt::read_safe_rule_file(dir, dir, FILE)?.unwrap_or_default())
}

// A serialized atomic replacement keeps a partial final line out of readers,
// even when dropping the oldest records at the byte limit.
fn append(dir: &Path, event: &PaDecisionEvent, limit: usize) -> anyhow::Result<()> {
    let _guard = WRITES.lock();
    let mut body = contents(dir)?;
    let line = serde_json::to_string(event)?;
    anyhow::ensure!(line.len() < limit, "oversize decision");
    body.push_str(&line);
    body.push('\n');
    let mut start = 0;
    while body.len() - start > limit {
        start += body[start..].find('\n').unwrap() + 1;
    }
    bot_prompt::write_if_changed_atomic(dir, FILE, &body[start..], None)?;
    Ok(())
}

#[allow(dead_code)] // Consumed by the next-stage PA policy reader.
pub(in crate::messaging) fn recent(
    hub: &Hub,
    limit: usize,
    accept: impl Fn(&PaDecisionEvent) -> bool,
) -> anyhow::Result<Vec<PaDecisionEvent>> {
    let body = contents(&state_dir(hub)?)?;
    Ok(body
        .lines()
        .rev()
        .filter_map(|line| serde_json::from_str(line).ok())
        .filter(accept)
        .take(limit)
        .collect())
}

pub(super) fn public_scope(hub: &Hub, task: &TaskRecord) -> Option<Option<String>> {
    let remote = task.payload["session_node_id"].as_str()
        .filter(|node| !hub.is_local_node(Some(node)));
    if remote.is_some_and(|node| !hub.routable(node)) {
        return None;
    }
    let Some(profile) = pa_local::routing_profile(&hub.store) else {
        return None;
    };
    let root = hub
        .memory
        .lock()
        .as_ref()
        .map(|m| m.root.clone())
        .unwrap_or_else(crate::resolve_memory_root);
    let routing = Routing::new(hub, &root);
    let mut ids = vec![];
    if let Some(id) = task.session_id {
        ids.push(id.to_string());
    }
    if let Some(uuid) = &task.session_uuid {
        ids.push(uuid.clone());
    }
    let mut paths = vec![];
    for obj in [
        &task.payload,
        &task.payload["proposal"],
        &task.payload["decision"],
        &task.payload["dispatch"],
        &task.payload["workspace_access"],
    ] {
        for key in [
            "session_id",
            "session_uuid",
            "source_session_id",
            "runtime_session_id",
        ] {
            if let Some(id) = obj[key].as_str() {
                ids.push(id.to_owned());
            }
            if let Some(id) = obj[key].as_u64() {
                ids.push(id.to_string());
            }
        }
        for key in [
            "source_workspace",
            "cwd",
            "workspace",
            "workspace_path",
            "repo_path",
        ] {
            if let Some(path) = obj[key].as_str() {
                paths.push(path);
            }
        }
        for key in ["affected_files", "requested", "prev", "previous", "current"] {
            paths.extend(
                obj[key]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|p| p.as_str()),
            );
        }
    }
    if remote.is_some() && (ids.is_empty() || paths.is_empty()) {
        return None;
    }
    if ids.iter().any(|id| pa_local::is_incognito(id) || pa_local::private(&profile, id, id, "")) {
        return None;
    }
    let trusted_paths = paths.len();
    for id in &ids {
        for alias in routing.session_aliases(id) {
            if pa_local::is_incognito(&alias)
                || pa_local::private(
                    &profile,
                    &alias,
                    &alias,
                    routing.session_workspace(&alias).unwrap_or(""),
                )
            {
                return None;
            }
            if let Some(path) = routing.session_workspace(&alias) {
                paths.push(path);
            }
        }
    }
    if paths
        .iter()
        .any(|path| pa_local::private(&profile, "", "", path))
    {
        return None;
    }
    let project_scope = paths
        .get(trusted_paths)
        .copied()
        .or_else(|| task.payload["source_workspace"].as_str())
        .or_else(|| task.payload["workspace"].as_str())
        .or_else(|| task.payload["cwd"].as_str())
        .or_else(|| task.payload["dispatch"]["workspace"].as_str())
        .and_then(|path| {
            kode_memory::runtime_context::project_identity::registered_scope(&root, Path::new(path))
                .ok()
                .flatten()
        });
    Some(project_scope)
}

pub(crate) fn model_changed(ctx: &crate::Ctx, id: u64, model: &str) {
    let Some(hub) = ctx.node_hub.lock().upgrade() else {
        return;
    };
    let Ok(tasks) = hub.ext.store.tasks(None, u64::MAX) else {
        return;
    };
    if let Some(task) = tasks.iter().find(|t| t.session_id == Some(id)) {
        record(&hub, task, "model_routing_steered", "switch_model", model);
    }
}
pub(super) fn record(hub: &Hub, task: &TaskRecord, kind: &str, action: &str, note: &str) {
    let Some(project_scope) = public_scope(hub, task) else {
        return;
    };
    let steering = match (
        kind,
        task.payload["proposal"]["evolution"]["evolution_action"].as_str(),
    ) {
        ("proposal_reviewed", Some("tune_partner_config" | "tune_delegation_role")) => {
            Some("model_routing_steered")
        }
        ("proposal_reviewed", Some("create_partner" | "equip_partner" | "archive_partner")) => {
            Some("partner_selection_steered")
        }
        ("decision_feedback", _) if matches!(task.kind.as_str(), "report" | "plan") => {
            Some("delivery_or_plan_steered")
        }
        ("plan_approved" | "plan_rejected", _) => Some("delivery_or_plan_steered"),
        _ => None,
    };
    let evidence = task.payload["proposal"]["evidence"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|row| row["summary"].as_str())
        .take(4)
        .collect::<Vec<_>>()
        .join("\n");
    let steps = task.payload["steps"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|row| row["title"].as_str())
        .take(12)
        .collect::<Vec<_>>()
        .join(", ");
    let question = task.payload["workspace_access"]["reason"]
        .as_str()
        .unwrap_or(&task.reason);
    crate::messaging::pa_local::observation::record_user_observation(hub, serde_json::json!({
        "id":format!("approval:{}:{kind}:{action}:{}",task.id,task.updated),
        "surface":"approval","action":action,"kind":kind,"bot_id":task.bot,"project":project_scope,
        "task_id":task.id,"timestamp_ms":crate::now_ms(),
        "summary":crate::messaging::pa_local::observation::interaction_summary(note),
    }));
    let event = PaDecisionEvent {
        id: uuid::Uuid::new_v4().to_string(),
        timestamp_ms: crate::now_ms(),
        actor: "owner".into(),
        bot_id: task.bot.clone(),
        project_scope,
        decision_kind: kind.into(),
        target_id: task.id.clone(),
        title: task.title.chars().take(240).collect(),
        summary: format!("{question}\n{}\n{steps}\n{evidence}", task.detail)
            .trim()
            .chars()
            .take(1200)
            .collect(),
        user_action: action.into(),
        user_note: note.trim().chars().take(2000).collect(),
    };
    if let Some(signal) = steering {
        let mut signal_event = event.clone();
        if let Some(action) = task.payload["proposal"]["evolution"]["evolution_action"].as_str() {
            let data = &task.payload["proposal"]["evolution"];
            signal_event.summary = format!(
                "{} model={} role={} partner={}",
                action, data["model"], data["role_id"], task.bot
            );
        }
        signal_event.id = uuid::Uuid::new_v4().to_string();
        signal_event.decision_kind = signal.into();
        if let Err(error) = state_dir(hub).and_then(|dir| append(&dir, &signal_event, LIMIT)) {
            tracing::warn!(%error,"could not persist PA steering");
        }
    }
    if let Err(error) = state_dir(hub).and_then(|dir| append(&dir, &event, LIMIT)) {
        tracing::warn!(%error, "could not persist PA decision");
    } else {
        if let Err(error) = super::pa_proxy::distill::immediate(hub, &event) {
            tracing::warn!(reason=%error.1,"PA draft skipped");
        }
        if matches!(event.user_action.as_str(), "override" | "reject") && !event.user_note.is_empty() {
            let weak = hub.ctx.upgrade().map(|ctx| ctx.node_hub.lock().clone());
            if let (Some(weak), Ok(runtime)) = (weak, tokio::runtime::Handle::try_current()) {
                runtime.spawn_blocking(move || {
                    if let Some(hub) = weak.upgrade() {
                        if let Err(error) = pa_home::mind::distill_event(&hub, &event.id, &event.user_note) {
                            tracing::warn!(?error, "PA memory update skipped");
                        }
                    }
                });
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rolls_whole_lines_and_escapes_notes() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().canonicalize().unwrap();
        let mut event = PaDecisionEvent {
            id: "1".into(),
            timestamp_ms: 1,
            actor: "owner".into(),
            bot_id: "demo".into(),
            project_scope: None,
            decision_kind: "plan_approved".into(),
            target_id: "task".into(),
            title: "测试".into(),
            summary: String::new(),
            user_action: "approve".into(),
            user_note: "a\nb".into(),
        };
        let limit = serde_json::to_string(&event).unwrap().len() + 1;
        append(&dir, &event, limit).unwrap();
        event.id = "2".into();
        append(&dir, &event, limit).unwrap();
        let body = contents(&dir).unwrap();
        assert_eq!(body.lines().count(), 1);
        assert_eq!(
            serde_json::from_str::<PaDecisionEvent>(&body).unwrap().id,
            "2"
        );
    }
}
