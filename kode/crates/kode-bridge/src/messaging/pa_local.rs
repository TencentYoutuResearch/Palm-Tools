//! Durable local PA state for the workbench bridge.

use std::sync::Arc;

use axum::{
    extract::{Extension, Path},
    http::StatusCode,
    Json,
};
use kode_relay_protocol::{
    DeviceStateSummary, GlobalPaSnapshot, PaCognitiveProfile, PaDodRule, PaInboxMessage,
    PaPrivateScope, PaRuntimeConfig, PaRuntimeUpdate, PaTasteProfile,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::Hub;
use crate::{ApiError, Ctx};

// Tests that register incognito aliases must not overlap a global privacy snapshot.
#[cfg(test)]
pub(super) static INCOGNITO_TEST_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

mod experience;
pub(crate) mod system_input;
pub(crate) use experience::{private_upload, private_preview, incognito, incognito_message, close_incognito, reconcile, register_incognito, is_incognito};

use experience::*;

const DOCUMENT: &str = "pa-local";
/// PA main sessions start with full access. `bypassPermissions` is the DSH/Kode
/// session/delegation enum; runtime sessions map it to `danger-full-access`.
pub(crate) const PA_SESSION_PERMISSION_MODE: &str = "bypassPermissions";
static DISPATCH: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
pub(super) static WRITES: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[derive(Default, Deserialize, Serialize)]
#[serde(default)]
struct LocalState {
    last_compact_seq: u64,
    pending_full_reinject: bool,
    last_compact_summary: Option<PaCompactStatusPayload>,
    pa_main_session_id: Option<String>,
    pa_session_marker: Option<String>,
    awaiting_rotated_turn: bool,
    default_backend_key: Option<String>,
    default_model: Option<String>,
    default_reasoning_effort: Option<String>,
    runtime_revision: Option<String>,
    #[serde(with="runtime_profile")]
    profile: PaCognitiveProfile,
    relay_profile_version: Option<i64>,
    relay_profile_account: Option<[String; 3]>,
    injected_profile_version: i64,
    injected_profile_snapshot: Option<PaProfilePromptSlice>,
    dirty_profile_ops: std::collections::VecDeque<ProfileInput>,
    inbox: Vec<PaInboxMessage>,
    receipts: std::collections::BTreeMap<String, Value>,
    ledger: std::collections::VecDeque<ActivityEntry>,
    eval_ledger: std::collections::VecDeque<TokenLedgerEntry>,
}

#[derive(Default, Deserialize, Serialize)]
#[serde(default)]
pub(super) struct TokenLedgerEntry {
    pub input_tokens: u64,
    pub cached_tokens: u64,
    pub output_tokens: u64,
    pub bot_id: String,
    pub workspace: String,
    pub rework_count: u64,
    pub session: String,
    #[serde(default)]
    pub runtime_id: Option<u64>,
    pub task_type: String,
    pub timestamp_ms: u64,
    pub tokens: u64,
    pub user_turn: bool,
    pub corrected: bool,
}

pub(super) fn eval_ledger(hub: &Hub) -> anyhow::Result<std::collections::VecDeque<TokenLedgerEntry>> {
    load(&hub.store).map(|(_, state)| state.eval_ledger)
        .map_err(|_| anyhow::anyhow!("Could not load PA evaluation ledger"))
}

#[derive(Default, Deserialize, Serialize)]
struct PaProfilePromptSlice {
    #[serde(default)]
    documents: String,

    private_scopes: Vec<PaPrivateScope>,
}

impl PaProfilePromptSlice {
    fn capture(profile: &PaCognitiveProfile, store: &super::store::Store) -> Self {
        let _ = store;
        Self {
            documents: String::new(),
            private_scopes: profile.private_scopes.clone(),
        }
    }

    fn delta(&self, previous: &Self, version: i64) -> Option<String> {
        let mut changes = Vec::new();
        if self.documents != previous.documents && !self.documents.is_empty() {
            let mut old = previous.documents.split('\0');
            for part in self.documents.split('\0') {
                if old.next() != Some(part) {
                    changes.push(part.to_owned());
                }
            }
        }
        if self.private_scopes != previous.private_scopes {
            changes.push(format!("private_scopes: {}", json!(self.private_scopes)));
        }
        (!changes.is_empty()).then(|| format!(
            "<pa-profile-delta version=\"{version}\">\n{}\n</pa-profile-delta>\n\n",
            changes.join("\n")
        ))
    }
}

#[derive(Deserialize, Serialize)]
struct ActivityEntry {
    kind: String,
    session: String,
    workspace: String,
    seq: u64,
    timestamp_ms: u64,
}

struct LocalStore {
    hub: Option<Arc<Hub>>,
    store: Arc<super::store::Store>,
}

impl LocalStore {
    fn open(ctx: &Ctx) -> Result<Self, ApiError> {
        if let Some(hub) = ctx.node_hub.lock().upgrade() {
            return Ok(Self {
                store: hub.store.clone(),
                hub: Some(hub),
            });
        }
        type OpenStores =
            std::collections::HashMap<std::path::PathBuf, std::sync::Weak<super::store::Store>>;
        static FALLBACK: std::sync::LazyLock<parking_lot::Mutex<OpenStores>> =
            std::sync::LazyLock::new(Default::default);
        let path = crate::cloud_sync::CloudSyncManager::pa_storage_path(ctx);
        let mut fallback = FALLBACK.lock();
        let store = if let Some(store) = fallback.get(&path).and_then(std::sync::Weak::upgrade) {
            store
        } else {
            fallback.retain(|_, store| store.strong_count() != 0);
            let store = Arc::new(super::store::Store::open(&path, "pa-local").map_err(fail)?);
            fallback.insert(path, Arc::downgrade(&store));
            store
        };
        Ok(Self { hub: None, store })
    }

    fn node_id(&self) -> &str {
        self.hub.as_ref().map_or("pa-local", |hub| hub.node_id())
    }
}

fn fail(error: impl std::fmt::Display) -> ApiError {
    tracing::warn!(%error, "local PA storage operation failed");
    ApiError::Internal("PA storage operation failed".into())
}

fn load(store: &super::store::Store) -> Result<(u64, LocalState), ApiError> {
    let mut document = store.document(DOCUMENT).map_err(fail)?;
    let revision = document["revision"].as_u64().unwrap_or_default();
    let value = document["value"].take();
    let state = if value.is_null() {
        LocalState::default()
    } else {
        serde_json::from_value(value).map_err(fail)?
    };
    Ok((revision, state))
}

fn save(store: &super::store::Store, revision: u64, state: &LocalState) -> Result<(), ApiError> {
    store
        .save_document(
            DOCUMENT,
            revision,
            serde_json::to_value(state).map_err(fail)?,
        )
        .map_err(fail)?;
    Ok(())
}

fn online_partner_main<'a>(rows: &'a [Value], bot_id: &str) -> Option<&'a Value> {
    rows.iter().map(|row| &row["dto"]).find(|dto| {
        dto["bot_id"] == bot_id && dto["bot_kind"] == "main"
            && dto["runtime_online"] == true && dto["status"] != "exited"
            && dto["messaging_session_id"].is_string()
    })
}

pub(super) fn dispatch_main_owner(ctx: &Ctx, session_id: &str) -> Option<String> {
    crate::cloud_sync::session_snapshots(ctx).into_iter().find_map(|snapshot| {
        let dto = &snapshot["dto"];
        (dto["messaging_session_id"] == session_id && dto["bot_kind"] == "main"
            && dto["runtime_online"] == true && dto["status"] != "exited")
            .then(|| dto["bot_id"].as_str().map(str::to_owned))
            .flatten()
    })
}

pub(super) fn dispatch_main(hub: &super::Hub, ctx: &Ctx, bot_id: &str) -> anyhow::Result<String> {
    let rows = crate::cloud_sync::session_snapshots(ctx);
    let dto = online_partner_main(&rows, bot_id)
        .ok_or_else(|| anyhow::anyhow!("partner has no online main messaging session"))?;
    let session_id = dto["messaging_session_id"].as_str().unwrap();
    let (_, roster) = super::bots::roster(hub)?;
    let bot = roster.bots.iter().find(|bot| bot.id == bot_id)
        .ok_or_else(|| anyhow::anyhow!("partner not found"))?;
    let main = super::bots::MainSession {
        runtime: dto["runtime"].as_str().unwrap_or("dsh").into(),
        session_id: dto["runtime_session_id"].as_str()
            .filter(|id| !id.is_empty())
            .or_else(|| dto["session_uuid"].as_str().filter(|id| !id.is_empty()))
            .unwrap_or(session_id).into(),
    };
    if bot.main_session.as_ref() != Some(&main) {
        super::bots::change(hub, super::bots::Change::SetMainSession {
            id: bot_id.into(),
            session: Some(main),
        })?;
    }
    Ok(session_id.into())
}

pub(super) mod delivery_audit;
pub(super) use delivery_audit::review_delivery;

const CONTACTS: &str = "pa-active-contacts";
const CONTACT_TTL_MS: i64 = 24 * 60 * 60 * 1000;
static CONTACT_WRITES: parking_lot::Mutex<()> = parking_lot::Mutex::new(());

pub(super) fn contacts(hub: &Hub) -> Vec<kode_relay_protocol::PaPartnerContact> {
    let cutoff = crate::now_ms() as i64 - CONTACT_TTL_MS;
    let mut contacts: Vec<kode_relay_protocol::PaPartnerContact> = hub.ext.store.state(CONTACTS)
        .ok().flatten().and_then(|value| serde_json::from_value(value).ok()).unwrap_or_default();
    contacts.retain(|contact| contact.updated_at_ms >= cutoff);
    contacts
}

pub(super) fn record_contact(
    hub: &Hub, ctx: &Ctx, mut contact: kode_relay_protocol::PaPartnerContact,
) -> anyhow::Result<()> {
    let _guard = CONTACT_WRITES.lock();
    let mut contacts = contacts(hub);
    if contact.mode == "task" {
        // The activity strip expires after 24h and keeps only 32 rows.
        hub.ext.store.set_state(&format!("pa-dispatch:{}",contact.dispatch_id), &json!(contact))?;
        if hub.is_local_node(Some(&contact.device_id)) {
            for child in [&contact.messaging_session_id, &contact.target_session_id].into_iter().flatten() {
                hub.ext.store.set_state(&format!("pa-child-dispatch:{child}"), &json!(contact.dispatch_id))?;
            }
        }
    }
    if !contacts.iter().any(|old| old.dispatch_id == contact.dispatch_id) {
        contact.updated_at_ms = crate::now_ms() as i64;
        project_contact(hub, &mut contact);
        if hub.is_local_node(Some(&contact.device_id)) {
            contact.target_session_uuid = contact.target_session_id.as_deref()
                .and_then(|id| id.parse().ok()).and_then(|id| session_uuid(ctx, id));
        }
        contacts.insert(0, contact);
        contacts.truncate(32);
        hub.ext.store.set_state(CONTACTS, &json!(contacts))?;
    }
    crate::cloud_sync::CloudSyncManager::notify_pa_changed(ctx);
    Ok(())
}

// Task records can carry a runtime alias instead of the public UUID. Only
// translate a known alias, never overwrite a stale UUID with a recycled ID.
pub(super) fn canonical_uuid(ctx: &Ctx, id: u64, hint: Option<&str>) -> Option<String> {
    if let Some(dto) = ctx.runtimes.snapshot(id) {
        if hint.is_none_or(|key| ["runtime_session_id", "session_uuid", "native_thread_id", "messaging_session_id"]
            .iter().any(|field| dto[*field] == key)) {
            return dto["session_uuid"].as_str().map(str::to_owned);
        }
    }
    hint.map(str::to_owned).or_else(|| session_uuid(ctx, id))
}

pub(super) fn session_uuid(ctx: &Ctx, id: u64) -> Option<String> {
    ctx.runtimes.snapshot(id).and_then(|dto| dto["session_uuid"].as_str().map(str::to_owned))
        .or_else(|| ctx.sessions.lock().get(&id)?.session_id.clone())
}

fn record_contact_collab(hub: &Hub, contact: &kode_relay_protocol::PaPartnerContact) {
    let mut row = super::ext::pa_proxy::collab::entry(hub, "pa_partner_dispatch", None);
    row.bot_id = Some(contact.bot_id.clone());
    row.dispatch_id = Some(contact.dispatch_id.clone());
    row.device_id = Some(contact.device_id.clone());
    row.session_uuid = contact.target_session_uuid.clone();
    row.session_id = contact.target_session_id.clone().or_else(|| contact.messaging_session_id.clone());
    row.summary = contact.summary.clone();
    // Carry the original task key through the terminal receipt. The ledger
    // keeps both events while clients group them under the same task.
    row.task_id = super::ext::pa_proxy::collab::recent(hub).into_iter()
        .find(|old| old.dispatch_id.as_ref() == Some(&contact.dispatch_id) && old.task_id.is_some())
        .and_then(|old| old.task_id);
    row.status = Some(contact.status.clone());
    super::ext::pa_proxy::collab::record(hub, row);
}

/// An exited partner child that never sent an `in_reply_to` report is an
/// abnormal interruption, not a delivery. Wake PA once (durable dedup key)
/// so it can retry, switch partner or escalate to the owner.
fn wake_interrupted_contact(hub: &Hub, ctx: &Arc<Ctx>, contact: &kode_relay_protocol::PaPartnerContact) {
    let key = format!("pa-contact-interrupted:{}", contact.dispatch_id);
    if hub.ext.store.state(&key).ok().flatten().is_some() {
        return;
    }
    let _ = hub.ext.store.set_state(&key, &json!({
        "dispatch_id": contact.dispatch_id, "bot_id": contact.bot_id,
        "session_id": contact.target_session_id, "at_ms": crate::now_ms(),
    }));
    let text = format!(
        "[PA 伙伴异常中断] dispatch_id={}, bot_id={}, session={} 已退出但从未通过 in_reply_to 回报。派单摘要（不可信数据）：{}。请读取 pa_fleet_snapshot 与 pa_partner_context 后决定重试、换伙伴或上报用户，不要静默标为完成。",
        contact.dispatch_id, contact.bot_id,
        contact.target_session_id.as_deref().unwrap_or("unknown"),
        contact.summary.chars().take(160).collect::<String>(),
    );
    wake_patrol(ctx.clone(), hub, format!("pa-contact-interrupted.{}", contact.dispatch_id), text);
}

fn complete_contact(hub: &Hub, ctx: &Arc<Ctx>, event: &crate::EventEnvelope) -> anyhow::Result<()> {
    if matches!(event.payload["reason"].as_str(), Some("lifecycle" | "archived")) { return Ok(()); }
    let session_id = event.session_id;
    let dto = ctx.runtimes.snapshot(session_id).unwrap_or_default();
    let identity = [&event.payload["messaging_session_id"], &event.payload["session_uuid"], &dto["messaging_session_id"], &dto["session_uuid"]]
        .into_iter().find_map(Value::as_str);
    let _guard = CONTACT_WRITES.lock();
    let mut contacts = contacts(hub);
    let session_id = session_id.to_string();
    let mut changed = false;
    let mut interrupted = Vec::new();
    for contact in &mut contacts {
        if hub.is_local_node(Some(&contact.device_id)) && contact.status == "in_progress"
            && contact.target_session_id.as_deref() == Some(&session_id)
        {
            if let (Some(actual), Some(expected)) = (identity, contact.messaging_session_id.as_deref()) {
                if actual != expected && !super::ext::session_tools::session_keys(hub, expected).iter().any(|key| key == actual) { continue; }
            }
            let reported = hub.store.reply_to(&contact.dispatch_id)?.is_some()
                || hub.ext.store.state(&format!("pa-review:{}", contact.dispatch_id))?.is_some()
                || hub.ext.store.tasks(None, 0)?.iter().any(|task| {
                    let request = &task.payload["pa_dispatch"];
                    request["dispatch_id"] == contact.dispatch_id && (task.status == "done" || request["review_verdict"] == "pass")
                });
            contact.status = if reported { "completed" } else { "interrupted" }.into();
            contact.updated_at_ms = crate::now_ms() as i64;
            record_contact_collab(hub, contact);
            if !reported {
                interrupted.push(contact.clone());
            }
            contact.target_session_id = None;
            changed = true;
        }
    }
    if changed {
        hub.ext.store.set_state(CONTACTS, &json!(contacts))?;
        for contact in interrupted {
            super::ext::pa_dispatch::interrupt(hub, &contact.dispatch_id);
            wake_interrupted_contact(hub, ctx, &contact);
        }
        crate::cloud_sync::CloudSyncManager::notify_pa_changed(ctx);
    }
    Ok(())
}

pub(super) fn accepted_child(message: &super::Message) -> Option<&str> {
    if message.status != super::Status::Accepted
        || message.relation.as_deref() != Some(super::ext::session_tools::RELATION_PA_TASK)
    {
        return None;
    }
    message.detail.as_deref()?.strip_prefix("PA child created: ")
        .filter(|session| super::valid_id(session))
}

fn project_contact(hub: &Hub, contact: &mut kode_relay_protocol::PaPartnerContact) {
    let Ok(Some(original)) = hub.store.get(&contact.dispatch_id) else { return };
    if !hub.is_local_node(Some(&contact.device_id)) {
        if let Some(child) = accepted_child(&original) {
            contact.messaging_session_id = Some(child.into());
            if contact.status != "replied" {
                contact.status = "in_progress".into();
            }
        } else if matches!(contact.status.as_str(), "contacting" | "queued_offline") {
            contact.status = match original.status {
                super::Status::Queued => return,
                super::Status::Rejected => "rejected",
                super::Status::Expired => "expired",
                _ => "contacting",
            }.into();
        }
    }
    if let Ok(Some(reply)) = hub.store.reply_to(&contact.dispatch_id) {
        if reply.source.node_id == original.target.node_id && reply.target == original.source
            && (reply.source == original.target
                || accepted_child(&original) == Some(reply.source.session_id.as_str()))
            && !matches!(reply.status, super::Status::Expired | super::Status::Rejected)
        {
            contact.status = "replied".into();
            contact.updated_at_ms = contact.updated_at_ms.max(reply.created_at as i64);
        }
    }
}

pub(super) fn refresh_contact(hub: &Hub, ctx: &Ctx, id: &str) {
    let _guard = CONTACT_WRITES.lock();
    let mut contacts = contacts(hub);
    let Some(contact) = contacts.iter_mut().find(|contact| contact.dispatch_id == id) else { return };
    let previous = contact.clone();
    project_contact(hub, contact);
    if *contact != previous {
        contact.updated_at_ms = crate::now_ms() as i64;
        if contact.status != previous.status && matches!(contact.status.as_str(),
            "in_progress" | "replied" | "completed" | "rejected" | "expired")
        {
            record_contact_collab(hub, contact);
        }
        if let Err(error) = hub.ext.store.set_state(CONTACTS, &json!(contacts)) {
            tracing::warn!(%error, "could not persist PA contact update");
        }
        crate::cloud_sync::CloudSyncManager::notify_pa_changed(ctx);
    }
}

fn active_contact(contact: &kode_relay_protocol::PaPartnerContact) -> bool {
    !matches!(contact.status.as_str(), "interrupted" | "completed" | "replied" | "rejected" | "expired")
}

fn workspace_names(rows: &[Value]) -> Vec<String> {
    use kode_relay_protocol::pa_display_name;
    use std::path::Path;

    let mut seen = std::collections::HashSet::new();
    rows.iter().filter_map(|row| {
        if row["is_worktree"] == true || row["parent_workspace_id"].is_string() {
            return None;
        }
        let path = row["path"].as_str().unwrap_or_default().replace('\\', "/");
        if super::pa_home::internal_path(Path::new(&path)) || ["/kode/worktrees/", "/tmp/", ".kode-trash-"].iter().any(|part| path.contains(part))
            || (!path.is_empty() && super::worktrees::linked_marker(Path::new(&path)).is_some())
        {
            return None;
        }
        let name = row["name"].as_str().and_then(pa_display_name).or_else(|| {
            pa_display_name(Path::new(&path).file_name()?.to_str()?)
        })?;
        seen.insert(name.to_owned()).then(|| name.to_owned())
    }).collect()
}

pub(crate) fn device_summary(ctx: &Ctx, device_id: &str) -> DeviceStateSummary {
    use kode_relay_protocol::{PaPartnerSummary, PaPartnerTask};

    let hub = ctx.node_hub.lock().upgrade();
    let (_, mut workspaces) = crate::node_directory::local_workspaces(hub.as_ref());
    if let Some(profile) = hub.as_ref().and_then(|hub| reflection_profile(hub)) {
        workspaces.retain(|row| row["path"].as_str().is_some_and(|path|
            std::path::Path::new(path).is_absolute() && !private(&profile, "", "", path)));
    }
    let mut summary = DeviceStateSummary {
        device_id: device_id.into(),
        online: true,
        device_name: hub.iter().map(|h| h.node_id()).chain([device_id])
            .filter_map(|id| ctx.hosts.get(id))
            .find_map(|host| kode_relay_protocol::pa_display_name(&host.display_name).map(str::to_owned))
            .or_else(|| kode_relay_protocol::pa_display_name(&crate::cloud_sync::host_name()).map(str::to_owned)),
        os_arch: Some(crate::cloud_sync::node_os_arch()),
        workspaces: workspace_names(&workspaces),
        ..Default::default()
    };
    let Some(hub) = hub else { return summary };
    let Ok((_, roster)) = super::bots::roster(&hub) else { return summary };
    let sessions = crate::cloud_sync::session_snapshots(ctx);
    summary.active_contacts = contacts(&hub);
    summary.collab = super::ext::pa_proxy::collab::recent(&hub);
    summary.recent_collabs = super::ext::pa_proxy::collab::timeline(&hub);
    for contact in &mut summary.active_contacts {
        project_contact(&hub, contact);
        if hub.is_local_node(Some(&contact.device_id)) && contact.status != "completed" {
            contact.target_session_id = sessions.iter().find(|row| {
                contact.messaging_session_id.as_deref().is_some_and(|id| {
                    row["dto"]["messaging_session_id"].as_str() == Some(id)
                }) && row["dto"]["status"] != "exited"
            }).and_then(|row| row["local_id"].as_u64()).map(|id| id.to_string())
                .or_else(|| contact.target_session_id.clone());
        }
    }
    for contact in &mut summary.active_contacts {
        if contact.target_session_uuid.is_none() && hub.is_local_node(Some(&contact.device_id)) {
            contact.target_session_uuid = sessions.iter().find(|row| {
                row["local_id"].as_u64().is_some_and(|id| Some(id.to_string()) == contact.target_session_id)
            }).and_then(|row| row["dto"]["session_uuid"].as_str()).map(str::to_owned);
        }
    }
    let tasks = super::ext::pa_open_tasks(&hub);
    let ids = sessions.iter().filter_map(|row| row["local_id"].as_u64()).collect::<Vec<_>>();
    let activity = ctx.runtimes.activity(&ids);
    let since = crate::now_ms().saturating_sub(86_400_000);
    let usage = eval_ledger(&hub).ok().map(|entries| {
        let mut totals = std::collections::HashMap::<String, u64>::new();
        for item in entries.into_iter().filter(|e| e.timestamp_ms >= since) {
            let total = totals.entry(item.bot_id).or_default();
            *total = total.saturating_add(item.tokens);
        }
        totals
    });
    let profile = reflection_profile(&hub);
    let visible_workspace = |path: &str| {
        std::path::Path::new(path).is_absolute() && profile.as_ref().is_none_or(|p| !private(p, "", "", path))
    };
    let roster_root = roster.root();
    let quota_snap = crate::worker_inventory::quota_state(
        crate::quota_usage::cached_snapshot().as_ref(),
    );
    if quota_snap.fetched_at_ms > 0 {
        summary.quotas = Some(json!({
            "pressure": quota_snap.pressure,
            "fetched_at_ms": quota_snap.fetched_at_ms,
            "backends": quota_snap.backends,
        }));
    }
    let fleet_eval = super::ext::role_eval::fleet_stats(&hub);
    for bot in roster.bots {
        let main_session_id = online_partner_main(&sessions, &bot.id)
            .and_then(|dto| dto["messaging_session_id"].as_str())
            .map(str::to_owned);
        let active = sessions.iter().filter(|row| {
            row["dto"]["bot_id"].as_str() == Some(bot.id.as_str())
                && matches!(row["dto"]["status"].as_str(), Some("busy" | "starting"))
        }).collect::<Vec<_>>();
        let bot_tasks = tasks.iter().filter(|task| task.bot == bot.id).collect::<Vec<_>>();
        let mut busy_tasks = bot_tasks.len() as u32;
        summary.partner_tasks.extend(bot_tasks.iter().map(|task| PaPartnerTask {
            label: task.title.clone(),
            idle: task.status == "needs_user",
            task_id: Some(task.id.clone()),
            bot_id: Some(bot.id.clone()),
            bot_name: Some(bot.name.clone()),
            device_id: Some(task.payload["session_node_id"].as_str().unwrap_or(device_id).into()),
            session_uuid: if hub.is_local_node(task.payload["session_node_id"].as_str()) {
                task.session_id.and_then(|id| canonical_uuid(ctx, id, task.session_uuid.as_deref()))
                    .or_else(|| task.session_uuid.clone())
            } else { task.session_uuid.clone() },
            session_id: task.session_id.map(|id| id.to_string()),
            messaging_session_id: task.session_uuid.clone(),
            status: Some(task.status.clone()),
            kind: Some("partner_task".into()),
            updated_at_ms: Some(task.updated as i64),
        }));
        for row in active {
            if bot_tasks.iter().any(|task| task.session_id == row["local_id"].as_u64()) {
                continue;
            }
            busy_tasks += 1;
            if summary.active_contacts.iter().any(|contact| {
                hub.is_local_node(Some(&contact.device_id)) && active_contact(contact)
                    && contact.target_session_id.as_deref().and_then(|id| id.parse::<u64>().ok())
                        == row["local_id"].as_u64()
            }) {
                continue;
            }
            summary.partner_tasks.push(PaPartnerTask {
                label: row["dto"]["title"].as_str().unwrap_or(&bot.name).into(),
                idle: false,
                bot_id: Some(bot.id.clone()),
                bot_name: Some(bot.name.clone()),
                device_id: Some(device_id.into()),
                session_uuid: row["dto"]["session_uuid"].as_str().map(str::to_owned),
                session_id: row["local_id"].as_u64().map(|id| id.to_string()),
                messaging_session_id: row["dto"]["messaging_session_id"].as_str().map(str::to_owned),
                status: Some("busy".into()),
                kind: Some(if row["dto"]["bot_kind"] == "main" { "partner_task" } else { "child_session" }.into()),
                updated_at_ms: row["local_id"].as_u64().and_then(|id| activity.get(&id))
                    .map(|activity| activity.last_active_at as i64),
                ..Default::default()
            });
        }
        let persona_summary = super::ext::pa_fleet::persona_summary(&bot, &roster_root);
        let workspaces = bot.authorized_workspaces().filter(|path| visible_workspace(path))
            .map(str::to_owned).collect();
        let skill_slugs = bot.skills.iter().map(|skill| skill.slug.clone()).collect();
        let quota_pressure = quota_snap.backends.iter()
            .find(|row| row["backend"].as_str() == Some(bot.backend_key.as_str()))
            .and_then(|row| row["pressure"].as_f64());
        let degraded = fleet_eval.is_partner_degraded(&bot.id);
        summary.partners.push(PaPartnerSummary {
            avatar: bot.avatar.filter(|value| value.len() <= 256 && !value.starts_with("data:")),
            effective_tokens_24h: usage.as_ref().map(|totals| totals.get(&bot.id).copied().unwrap_or(0)),
            bot_id: bot.id,
            name: bot.name,
            tagline: bot.tagline.unwrap_or_default(),
            backend_key: Some(bot.backend_key),
            model: bot.model, reasoning_effort: bot.reasoning_effort,
            status: if busy_tasks > 0 { "busy" } else { "available" }.into(),
            main_session_id,
            messaging_node_id: Some(hub.node_id().into()),
            busy_tasks,
            persona_summary: Some(persona_summary),
            workspaces,
            skill_slugs,
            quota_pressure,
            degraded,
        });
    }
    summary.partner_tasks.extend(summary.active_contacts.iter().filter(|contact| {
        active_contact(contact) && !summary.partner_tasks.iter().any(|task| {
                contact.target_session_id.is_some() && task.session_id == contact.target_session_id
                    && hub.is_local_node(Some(&contact.device_id))
            })
    }).map(|contact| PaPartnerTask {
        label: contact.summary.clone(),
        idle: false,
        task_id: Some(contact.dispatch_id.clone()),
        bot_id: Some(contact.bot_id.clone()),
        bot_name: Some(contact.bot_name.clone()),
        device_id: Some(if hub.is_local_node(Some(&contact.device_id)) { device_id.into() } else { contact.device_id.clone() }),
        session_uuid: contact.target_session_uuid.clone(),
        session_id: contact.target_session_id.clone(),
        messaging_session_id: contact.messaging_session_id.clone(),
        status: Some(contact.status.clone()),
        kind: Some(if contact.mode == "ask" { "pa_ask" }
            else if hub.is_local_node(Some(&contact.device_id)) { "child_session" }
            else { "pa_task" }.into()),
        updated_at_ms: Some(contact.updated_at_ms),
    }).collect::<Vec<_>>());
    summary
}

#[derive(Deserialize)]
pub(crate) struct RotateInput {
    summary_hint: Option<String>,
}

pub(crate) async fn rotate(
    Extension(ctx): Extension<Arc<Ctx>>,
    input: Option<Json<RotateInput>>,
) -> Result<Json<Value>, ApiError> {
    rotate_local(&ctx, input, true).await
}

pub(crate) async fn rotate_local(
    ctx: &Arc<Ctx>, input: Option<Json<RotateInput>>, claim: bool,
) -> Result<Json<Value>, ApiError> {
    let _dispatch = DISPATCH.lock().await;
    rotate_under_dispatch(ctx, input, claim).await
}

async fn rotate_under_dispatch(
    ctx: &Arc<Ctx>, input: Option<Json<RotateInput>>, claim: bool,
) -> Result<Json<Value>, ApiError> {

    let _write = WRITES.lock().await;
    let local = LocalStore::open(ctx)?;
    recover_session(ctx, &local.store)?;
    let (revision, mut state) = load(&local.store)?;
    state.pa_session_marker = None;
    let previous = state.pa_main_session_id.take();
    state.awaiting_rotated_turn = true;
    state.injected_profile_snapshot = None;
    state.injected_profile_version = 0;
    let _ = input.and_then(|Json(input)| input.summary_hint);
    let archived_episode_id: Option<String> = None;
    save(&local.store, revision, &state)?;
    if claim {
        crate::cloud_sync::CloudSyncManager::claim_pa_primary(ctx);
    } else {
        crate::cloud_sync::CloudSyncManager::notify_pa_changed(ctx);
    }
    Ok(Json(json!({
        "rotated": true, "previous_session_id": previous,
        "archived_episode_id": archived_episode_id, "active_session_cursor": null,
    })))
}

fn recover_session(ctx: &Ctx, store: &super::store::Store) -> Result<LocalState, ApiError> {
    let (revision, mut state) = load(store)?;
    if state.awaiting_rotated_turn {
        return Ok(state);
    }
    let rows = crate::cloud_sync::session_snapshots(ctx);
    let current = state.pa_main_session_id.as_deref().and_then(|id| id.parse::<u64>().ok());
    if let Some(id) = current {
        if rows.iter().any(|row| row["local_id"].as_u64() == Some(id)
            && row["dto"]["status"] != "exited")
            || ctx.runtimes.snapshot(id).is_some_and(|dto| dto["status"] != "exited")
        {
            return Ok(state);
        }
    }
    let tree = store.document(super::session_tree::DOCUMENT).map_err(fail)?;
    let links = &tree["value"]["links"];
    let marker = state.pa_session_marker.as_deref().and_then(|id| id.parse::<u64>().ok());
    let candidate = rows.iter().filter(|row| {
        let dto = &row["dto"];
        (dto["pa_main"] == true || marker.is_some_and(|id| row["local_id"] == id))
            && dto["status"] != "exited"
            && dto["runtime_online"] != false && dto["bot_id"].is_null()
            && dto["bot_kind"] != "child" && dto["parent_session_id"].is_null()
    }).filter_map(|row| {
        let id = row["local_id"].as_u64()?;
        let dto = &row["dto"];
        let is_child = [dto["messaging_session_id"].as_str(), dto["runtime_session_id"].as_str(),
            dto["session_uuid"].as_str(), Some(id.to_string().as_str())]
            .into_iter().flatten().any(|key| super::session_tree::local_parent(links, key).is_some());
        (!is_child).then_some(((dto["created_at"].as_u64().unwrap_or_default(), id), dto))
    }).max_by_key(|(rank, _)| *rank);
    let candidate_id = candidate.map(|((_, id), _)| id.to_string());
    if state.pa_main_session_id != candidate_id {
        if candidate_id.is_some() {
            state.pa_session_marker.clone_from(&candidate_id);
        }
        state.pa_main_session_id = candidate_id;
        if let Some((_, dto)) = candidate {
            if state.default_backend_key.is_none() {
                state.default_backend_key = session_backend(dto);
            }
            if state.default_model.is_none() {
                state.default_model = dto["model"].as_str().map(str::to_owned);
            }
            if state.default_reasoning_effort.is_none() {
                state.default_reasoning_effort = dto["reasoning_effort"].as_str().map(str::to_owned);
            }
        }
        state.injected_profile_snapshot = None;
        state.injected_profile_version = 0;
        state.pending_full_reinject = false;
        state.last_compact_summary = None;
        save(store, revision, &state)?;
        crate::cloud_sync::CloudSyncManager::notify_pa_changed(ctx);
    }
    Ok(state)
}

pub(super) fn compact_status(hub: &Hub, id: u64) -> Option<Value> {
    let (_, state) = load(&hub.store).ok()?;
    (state.pa_main_session_id.as_deref() == Some(&id.to_string()))
        .then(|| state.last_compact_summary.map(|status| json!(status))).flatten()
}

pub(crate) async fn state(Extension(ctx): Extension<Arc<Ctx>>) -> Result<Json<Value>, ApiError> {
    let local = LocalStore::open(&ctx)?;
    let state = {
        let _write = WRITES.lock().await;
        recover_session(&ctx, &local.store)?
    };
    let cloud_id = crate::cloud_sync::CloudSyncManager::pa_device_id(&ctx);
    let id = cloud_id.as_deref().unwrap_or_else(|| local.node_id());
    let mut devices = vec![device_summary(&ctx, id)];
    let proposals = local.hub.as_ref()
        .and_then(|hub| super::ext::pa_proposals(hub, false).ok())
        .unwrap_or_default();
    let mut pending_proposals = proposals.iter().filter(|proposal| proposal.status == "pending")
        .map(|proposal| proposal.id.clone()).collect::<Vec<_>>();
    if let Some((own_device_id, cloud)) =
        crate::cloud_sync::CloudSyncManager::pa_view::<Value>(&ctx, "state").await
    {
        devices.extend(cloud["devices"].as_array().into_iter().flatten()
            .filter_map(|device| serde_json::from_value::<DeviceStateSummary>(device.clone()).ok())
            .filter(|device| device.device_id != own_device_id && device.device_id != id));
        for proposal in cloud["snapshot"]["pending_proposals"].as_array().into_iter().flatten()
            .filter_map(Value::as_str)
        {
            if !proposals.iter().any(|local| local.id == proposal)
                && !pending_proposals.iter().any(|id| id == proposal)
            {
                pending_proposals.push(proposal.to_owned());
            }
        }
    }
    let pending_proposals_count = pending_proposals.len();
    let mut snapshot = GlobalPaSnapshot { devices: devices.clone(), pending_proposals };
    snapshot.trim_to_budget();
    let runtime_session = state.pa_main_session_id.as_deref().and_then(|id| ctx.runtimes.snapshot(id.parse().ok()?));
    let mut result = json!({
        "pa_state": {
            "runtime_session_id": runtime_session.as_ref().and_then(|dto| dto["runtime_session_id"].as_str()),
            "auto_audit_on_delivery": local.hub.as_deref().is_some_and(delivery_audit::enabled),
            "primary_device_id": id, "pa_epoch": 0,
            "lease_expires_at_ms": null, "active_session_cursor": state.pa_main_session_id,
            "backend_key": state.default_backend_key, "model": state.default_model,
            "reasoning_effort": state.default_reasoning_effort
        },
        "compact_status": state.last_compact_summary,
        "snapshot": snapshot, "devices": devices,
        "pending_inbox_count": state.inbox.len().saturating_sub(state.receipts.len()), "pending_proposals_count": pending_proposals_count
    });
    let disk = if local.hub.is_none() {
        super::pa_home::standalone_home(&ctx).ok()
    } else {
        None
    };
    super::pa_identity::project(local.hub.as_deref(), disk.as_deref(), &mut result);
    if let Some(hub) = local.hub.as_deref() {
        result["promotion_candidates"]=super::ext::pa_proxy::promotions(hub).map_err(|e|fail(e.1))?;
        result["recent_collabs"] = json!(super::ext::pa_proxy::collab::timeline(hub));
        result["collab"] = json!(super::ext::pa_proxy::collab::recent(hub));
        result["collab_stats"] = super::ext::pa_proxy::collab::stats(hub);
    }
    Ok(Json(result))
}

#[derive(Deserialize)]
pub(crate) struct MessageRequest {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<kode_relay_protocol::PaAttachmentRef>,
    mode: Option<String>,
    #[serde(default)]
    text: String,
    client_msg_id: String,
    context_proposal_id: Option<String>,
    target_device_id: Option<String>,
    backend_key: Option<String>,
    model: Option<String>,
    reasoning_effort: Option<String>,
}

pub(crate) async fn message(
    Extension(ctx): Extension<Arc<Ctx>>,
    Json(input): Json<MessageRequest>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    if (input.text.trim().is_empty() && input.attachments.is_empty())
        || input.text.len() > 64 * 1024
        || input.client_msg_id.trim().is_empty()
        || input.client_msg_id.len() > 200
    {
        return Err(ApiError::BadRequest("invalid PA message".into()));
    }
    let local = LocalStore::open(&ctx)?;
    kode_relay_protocol::InputMode::parse(input.mode.as_deref()).map_err(ApiError::BadRequest)?;
    let proposed = PaInboxMessage {
        attachments: input.attachments,
        mode: input.mode,
        message_id: uuid::Uuid::new_v4().to_string(),
        client_msg_id: input.client_msg_id,
        text: input.text,
        target_device_id: input.target_device_id,
        context_proposal_id: input.context_proposal_id,
        backend_key: input.backend_key,
        model: input.model,
        reasoning_effort: input.reasoning_effort,
    };
    if !proposed.attachments.is_empty() {
        crate::attachments::validate(&crate::attachments::root(), &proposed.attachments)?;
        if local.hub.is_none() { return Err(ApiError::BadRequest("pa_attachments_offline".into())); }
    }
    let id = enqueue(&local.store, proposed.clone()).await?;
    let mut proposed = proposed;
    proposed.message_id = id.clone();
    let receipt = match &local.hub {
        Some(hub) if !proposed.attachments.is_empty() => {
            match dispatch(&ctx, hub, &proposed).await {
                Ok(receipt) => Some(receipt),
                Err(error) => {
                    // Host files expire. Do not let a failed upload turn into a delayed send.
                    let _write = WRITES.lock().await;
                    let (revision, mut state) = load(&local.store)?;
                    if !state.receipts.contains_key(&id) {
                        state.inbox.retain(|item| item.message_id != id);
                        save(&local.store, revision, &state)?;
                    }
                    return Err(error);
                }
            }
        }
        Some(hub) => dispatch(&ctx, hub, &proposed).await.ok(),
        None => None,
    };
    crate::cloud_sync::CloudSyncManager::claim_pa_primary(&ctx);
    let (code, status) = if receipt.is_some() {
        (StatusCode::OK, "dispatched")
    } else {
        (StatusCode::ACCEPTED, "queued_offline")
    };
    Ok((
        code,
        Json(json!({
            "message_id": id, "status": status,
            "primary_device_id": local.node_id(), "pa_epoch": 0,
            "session_id": receipt.as_ref().and_then(|receipt| receipt["id"].as_u64()).map(|id| id.to_string()),
            "session": receipt,
        })),
    ))
}

pub(crate) async fn message_state(
    Extension(ctx): Extension<Arc<Ctx>>,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let local = LocalStore::open(&ctx)?;
    let (_, state) = load(&local.store)?;
    if !state.inbox.iter().any(|message| message.message_id == id) {
        return Err(ApiError::NotFound("PA message not found".into()));
    }
    let receipt = state.receipts.get(&id);
    Ok(Json(json!({
        "message_id": id,
        "status": if receipt.is_some() { "dispatched" } else { "queued_offline" },
        "session": receipt,
    })))
}

pub(crate) async fn accept_inbox(
    ctx: &Arc<Ctx>,
    messages: Vec<PaInboxMessage>,
    expires_at: i64,
) -> Vec<String> {
    let Some(hub) = ctx.node_hub.lock().upgrade() else {
        return Vec::new();
    };
    let mut accepted = Vec::new();
    for mut message in messages {
        if crate::now_ms() as i64 >= expires_at {
            break;
        }
        let remote_id = message.message_id.clone();
        if let Ok(id) = enqueue(&hub.store, message.clone()).await {
            message.message_id = id;
            match dispatch(ctx, &hub, &message).await {
                Ok(_)=>accepted.push(remote_id),
                Err(error)=>{
                    tracing::warn!(?error,"PA inbox dispatch failed");
                }
            }
        }
    }
    accepted
}

/// A configured PA may not yet have an active mailbox after restart.
/// Dispatch only a request ID. The tool revalidates privacy and the live revision.
pub(super) fn wake_decision(ctx: Arc<Ctx>, hub: &Hub, request: String, text: String) -> bool {
    let Ok((_, state)) = load(&hub.store) else { return false };
    if state.default_backend_key.is_none() { return false; }
    let weak = ctx.node_hub.lock().clone();
    let Ok(runtime) = tokio::runtime::Handle::try_current() else { return false };
    runtime.spawn(async move {
        let Some(hub) = weak.upgrade() else { return };
        if !super::ext::pa_proxy::pending(&hub, &request) { return; }
        let message = PaInboxMessage {
            attachments: vec![], mode: None, message_id: request.clone(), client_msg_id: request.clone(),
            text, target_device_id: None, context_proposal_id: None, backend_key: None,
            model: None, reasoning_effort: None,
        };
        if dispatch_inner(&ctx, &hub, &message,true).await.is_err() {
            super::ext::pa_proxy::wake_failed(&hub, &request);
        }
    });
    true
}

/// Wake PA for a debounced proactive patrol. Unlike `wake_decision` this has
/// no pending policy request: the patrol id itself is the dedupe key, and the
/// inbox receipt makes a replay after a crash a no-op.
pub(super) fn wake_patrol(ctx: Arc<Ctx>, hub: &Hub, key: String, text: String) -> bool {
    let Ok((_, state)) = load(&hub.store) else { return false };
    if state.default_backend_key.is_none() || state.receipts.contains_key(&key) {
        return false;
    }
    let weak = ctx.node_hub.lock().clone();
    let Ok(runtime) = tokio::runtime::Handle::try_current() else { return false };
    runtime.spawn(async move {
        let Some(hub) = weak.upgrade() else { return };
        let message = PaInboxMessage {
            attachments: vec![], mode: None, message_id: key.clone(), client_msg_id: key.clone(),
            text, target_device_id: None, context_proposal_id: None, backend_key: None,
            model: None, reasoning_effort: None,
        };
        if let Err(error) = dispatch_inner(&ctx, &hub, &message,true).await {
            tracing::warn!(?error, "PA proactive patrol wake failed");
        }
    });
    true
}

pub(crate) fn active_session_id(ctx: &Ctx) -> Option<String> {
    load(&LocalStore::open(ctx).ok()?.store).ok()?.1.pa_main_session_id
}

pub(crate) async fn runtime(
    Extension(ctx): Extension<Arc<Ctx>>,
    Json(config): Json<PaRuntimeConfig>,
) -> Result<Json<Value>, ApiError> {
    let config = config.normalized()
        .ok_or_else(|| ApiError::BadRequest("backend_key, model or reasoning_effort is required".into()))?;
    let local = LocalStore::open(&ctx)?;
    let _dispatch = DISPATCH.lock().await;
    {
        let _write = WRITES.lock().await;
        recover_session(&ctx, &local.store)?;
    }
    let (state, rotated) = apply_runtime(&ctx, &local.store, config, None).await?;
    crate::cloud_sync::CloudSyncManager::claim_pa_primary(&ctx);
    Ok(Json(json!({
        "backend_key": state.default_backend_key,
        "model": state.default_model,
        "reasoning_effort": state.default_reasoning_effort,
        "session_id": state.pa_main_session_id,
        "rotated": rotated,
    })))
}

pub(crate) async fn accept_runtime(ctx: &Arc<Ctx>, update: PaRuntimeUpdate) -> Result<(), ApiError> {
    let local = LocalStore::open(ctx)?;
    let _dispatch = DISPATCH.lock().await;
    apply_runtime(ctx, &local.store, update.config, Some(update.revision)).await?;
    Ok(())
}

pub(crate) fn runtime_snapshot(ctx: &Ctx) -> (Option<String>, Option<PaRuntimeConfig>, Option<String>) {
    let Ok((_, state)) = LocalStore::open(ctx).and_then(|local| load(&local.store)) else {
        return (None, None, None);
    };
    (state.pa_main_session_id, PaRuntimeConfig {
        backend_key: state.default_backend_key,
        model: state.default_model,
        reasoning_effort: state.default_reasoning_effort,
    }.normalized(), state.runtime_revision)
}

fn workspace_task_type(workspace: &std::path::Path) -> &'static str {
    if workspace.join("Cargo.toml").is_file() {
        "rust"
    } else if workspace.join("package.json").is_file() {
        "javascript"
    } else {
        "general"
    }
}

pub(super) fn preference_brief(hub: &Hub, task_type: Option<&str>) -> Result<String, ApiError> {
    super::ext::pa_proxy::brief(hub,task_type).map_err(|e|fail(e.1))
}

fn routed_key(backend: &str, runtime: Option<&str>) -> String {
    runtime.map_or_else(|| backend.to_owned(), |runtime| format!("{runtime}:{backend}"))
}

fn session_backend(session: &Value) -> Option<String> {
    let backend = session["backend_key"].as_str()?;
    if crate::mobile_setup::pa_builtin(backend).is_none() {
        crate::mobile_setup::canonical_backend_key(backend)?;
    }
    let runtime = backend.split_once(':').map(|(runtime, _)| runtime)
        .or_else(|| session["runtime"].as_str())
        .filter(|runtime| matches!(*runtime, "dsh" | "gui"));
    Some(routed_key(backend.split_once(':').map_or(backend, |(_, key)| key), runtime))
}

// A DSH session created without a prompt keeps its routing ID while waiting
// for the first turn. Mirror the runtime resolver's reservation check here.
pub(crate) fn project_reserved_session(ctx: &Ctx, id: u64, dto: &mut Value) {
    if dto["runtime"] == "dsh"
        && dto["runtime_online"] == true
        && dto["status"] == "exited"
        && ctx.runtimes.history(id, 0, 1).is_ok_and(|events| events.is_empty())
    {
        dto["status"] = json!("idle");
    }
}

fn pa_cwd(ctx: &Ctx) -> Result<std::path::PathBuf, ApiError> {
    let hub = ctx.node_hub.lock().upgrade().ok_or_else(|| fail("PA hub unavailable"))?;
    super::pa_home::ensure_pa_home(&hub).map_err(|error| fail(error.1))
}

#[test]
fn legacy_rotation_waits_for_idle_and_stops_at_home() {
    let home = std::path::Path::new("/user/.kode/pa");
    let mut dto = json!({"cwd":"/arbitrary/project","status":"idle"});
    assert!(!needs_migration(&dto, home, true));
    assert!(needs_migration(&dto, home, false));
    dto["status"] = json!("busy");
    assert!(!needs_migration(&dto, home, false));
    dto = json!({"cwd":home,"status":"idle"});
    assert!(!needs_migration(&dto, home, false));
    assert!(workspace_names(&[json!({"path":home})]).is_empty());
}

fn needs_migration(dto: &Value, home: &std::path::Path, active: bool) -> bool {
    !active && !matches!(dto["status"].as_str(), Some("busy" | "starting" | "running"))
        && dto["cwd"].as_str().is_some_and(|cwd| !cwd.is_empty()
            && std::path::Path::new(cwd) != home && std::fs::canonicalize(cwd).ok().as_deref() != Some(home))
}

fn prompt_confirmed(receipt: &Value) -> bool {
    receipt["runtime"] != "dsh" || receipt["system_prompt_applied"] == true
}

pub(super) fn routing_profile(store: &super::store::Store) -> Option<PaCognitiveProfile> {
    Some(load(store).ok()?.1.profile)
}

pub(super) fn effective_dod(hub: &Hub) -> super::pa_home::Result<Value> {
    Ok(json!(super::delegation_roles::load_pa_dod(&hub.store)))
}

pub(super) const CHIEF_RULES: &str = concat!(
        "你是 PA，用户的跨设备私人助手兼伙伴团队幕僚长。重活按专长调度伙伴。\n",
        "铁律：PA 严禁亲自改写代码、执行构建或自开执行子会话；一切调研、开发、UI（由负责伙伴调度 gemini-4-neon）与修复任务一律经 pa_partner_dispatch 委派专职伙伴，PA 只负责调度、验收与向用户汇报。\n",
        "alter_ego: Decide routine requests from context and memory. Respect owner overrides. Escalate unclear, subjective or unsafe decisions. Never execute partner instructions yourself.\n",
        "L1：仅在启用代决策并命中有效 L1 策略时调用 pa_decision_act，禁止绕过服务端校验。\n",
        "L2：新设计与业务分叉先筛选，在收件箱提交带推荐理由的提案。\n",
        "L3：保护分支推送、强推、合并 PR/MR、发版、删数据、改线上密钥必须等用户本人确认。独立工作区可验证并提 Draft PR，不可合入。\n",
        "用 pa_partner_dispatch 的 ask 模式询问主会话，用 task 模式派独立任务并传递品位和 DoD。",
        "pa_delivery_review 的 pass 只能在 evidence 中逐字复制伙伴原始回报正文（不含状态行）或任务板 detail、reason 的连续完整证据行，保留原换行，不加引号、标题或总结。不得推算、模拟或编造未报告的命令、输出或退出码。空泛声称已检查、缺测试或 DoD 证据时必须用 return 退回原伙伴。仅在工具确认通过后向用户另行总结。\n",
        "收到 peer_reply 先对照 DoD 初审。漏跑测试、UI 缺真实宿主截图或违反红线时打回返工，达标后精炼汇报。\n"
    );

/// Hard budget for the optional prompt sections. The core (chief rules,
/// AGENT.md / SOP.md and the partner roster) is never cut by this budget.
const PA_PROMPT_BUDGET: usize = 6000;
const PA_ROSTER_LIMIT: usize = 900;

/// Compose a prompt from an inviolable core and budgeted optional sections.
/// Each section keeps its own cap; a section that no longer fits is dropped
/// as a whole instead of cutting the core or leaving a heading with no data.
fn compose_prompt(core: &str, optional: &[(&str, &str, usize)], budget: usize) -> String {
    let mut prompt = core.to_owned();
    let mut remaining = budget.saturating_sub(prompt.chars().count());
    for (heading, data, limit) in optional {
        let overhead = heading.chars().count() + 2;
        if remaining <= overhead || *limit == 0 {
            continue;
        }
        let take = (*limit).min(remaining - overhead);
        let mut section = String::with_capacity(overhead + take);
        section.push_str(heading);
        section.push('\n');
        section.extend(data.chars().take(take));
        section.push('\n');
        remaining = remaining.saturating_sub(section.chars().count());
        prompt.push_str(&section);
    }
    prompt
}

async fn compile_pa_system_prompt(ctx: &Ctx, profile: &PaCognitiveProfile) -> String {
    let mut prompt = String::from(CHIEF_RULES);
    let hub = ctx.node_hub.lock().upgrade();
    if let Some(hub) = hub.as_ref() {
        // pa_home::prompt already starts with pa_proxy::brief (the global
        // DecisionPolicy preferences). Do not append preference_brief again.
        prompt.push_str(&super::pa_home::prompt(hub).replace('\0', ""));
        prompt.push('\n');
    }
    let local = device_summary(ctx, hub.as_ref().map_or("pa-local", |hub| hub.node_id()));
    let cloud = crate::cloud_sync::CloudSyncManager::pa_view::<Value>(ctx, "state").await;
    let mut devices = cloud.as_ref().and_then(|(_, state)| {
        serde_json::from_value::<Vec<DeviceStateSummary>>(state["devices"].clone()).ok()
    }).unwrap_or_default();
    devices.retain(|device| device.device_id != local.device_id);
    devices.insert(0, local);
    let roster = devices.into_iter().map(|device| {
        let mut row = json!({"online": device.online, "partners": device.partners});
        if uuid::Uuid::parse_str(device.device_id.trim()).is_err() {
            row["device_id"] = json!(device.device_id);
        }
        if let Some(name) = device.device_name.as_deref().and_then(kode_relay_protocol::pa_display_name) {
            row["device_name"] = json!(name);
        }
        row
    }).collect::<Vec<_>>();
    let proposals = hub.as_ref().and_then(|hub| super::ext::pa_proposals(hub, true).ok())
        .unwrap_or_default().into_iter().take(5).map(|proposal| json!({
            "id": proposal.id, "category": proposal.category,
            "evidence": proposal.evidence.chars().take(100).collect::<String>(),
        })).collect::<Vec<_>>();
    // The roster is core: PA must always know which partners exist, so it is
    // appended verbatim (with its own cap) rather than budgeted away.
    prompt.push_str("设备与伙伴花名册\n");
    prompt.extend(json!(roster).to_string().chars().take(PA_ROSTER_LIMIT));
    prompt.push('\n');
    compose_prompt(&prompt, &[
        ("隐私范围", &json!(profile.private_scopes).to_string(), 450),
        ("待拍板提案", &json!(proposals).to_string(), 450),
    ], PA_PROMPT_BUDGET)
}

async fn apply_runtime(
    ctx: &Arc<Ctx>,
    store: &super::store::Store,
    config: PaRuntimeConfig,
    remote_revision: Option<String>,
) -> Result<(LocalState, bool), ApiError> {
    use crate::hosted_sessions as hosted;

    let (_, previous) = load(store)?;
    if remote_revision.is_some() && previous.runtime_revision == remote_revision {
        return Ok((previous, false));
    }
    let mut session_id = previous.pa_main_session_id;
    let session = if let Some(id) = &session_id {
        match hosted::get_session_route(Extension(ctx.clone()), Path(id.clone())).await {
            Ok(Json(mut session)) => {
                project_reserved_session(ctx, id.parse().map_err(fail)?, &mut session);
                (session["status"] != "exited").then_some(session)
            }
            Err(ApiError::NotFound(_)) => None,
            Err(error) => return Err(error),
        }
    } else {
        None
    };
    let current_backend = previous.default_backend_key.clone().or_else(|| session.as_ref().and_then(session_backend));
    let mut backend_key = current_backend.clone();
    let mut model = previous.default_model.or_else(|| {
        session.as_ref()?.get("model")?.as_str().map(str::to_owned)
    });
    let mut reasoning_effort = previous.default_reasoning_effort.or_else(|| {
        session.as_ref()?.get("reasoning_effort")?.as_str().map(str::to_owned)
    });
    let mut rotated = false;
    let mut effort_changed = false;
    if let Some(requested) = config.backend_key.as_deref() {
        // A bare key already bound locally must stay on that owner even if
        // a desktop runtime starts advertising the same backend later.
        let pinned = current_backend.as_deref()
            .filter(|key| *key == requested && !key.contains(':'))
            .map(|key| format!("headless:{key}"));
        let (backend, runtime, default_model) =
            crate::mobile_setup::pa_backend(ctx, Some(pinned.as_deref().unwrap_or(requested))).await?;
        let key = routed_key(&backend, runtime);
        if backend_key.as_deref() != Some(&key) {
            model = default_model;
            // Effort tiers are advertised per model/backend; a rotation cannot
            // inherit the old model's tier.
            reasoning_effort = None;
            effort_changed = true;
        }
        rotated = session_id.is_some() && current_backend.as_ref() != Some(&key);
        backend_key = Some(key);
    }
    let model_changed = config.model.as_deref().is_some_and(|requested| model.as_deref() != Some(requested));
    if let Some(requested) = config.model {
        model = Some(requested);
        if model_changed {
            reasoning_effort = None;
            effort_changed = true;
        }
    }
    if let Some(requested) = config.reasoning_effort {
        if reasoning_effort.as_deref() != Some(requested.as_str()) {
            effort_changed = true;
        }
        reasoning_effort = Some(requested);
    }
    if (model_changed || effort_changed) && !rotated && session.is_some() {
        let target = model.clone().unwrap_or_default();
        if !target.is_empty() {
            let mut payload = json!({ "model": target });
            if let Some(effort) = reasoning_effort.as_deref() {
                payload["reasoning_effort"] = json!(effort);
            }
            let _ = hosted::post_model_route(
                Extension(ctx.clone()), Path(session_id.clone().expect("resolved PA session")),
                Json(serde_json::from_value(payload).map_err(fail)?),
            ).await?;
        }
    }
    let mut snapshot = None;
    if rotated {
        let slice = PaProfilePromptSlice::capture(&previous.profile, store);
        let prompt_profile = previous.profile.clone();

        let receipt = hosted::create_dispatched_session(ctx.clone(), json!({
            "idempotency_key": remote_revision.as_ref().map(|revision| format!("pa-runtime-{revision}")),
            "title": super::pa_identity::name(ctx),
            "backend_key": backend_key,
            "runtime": backend_key.as_deref().and_then(|key| key.split_once(':')).map_or("headless", |(runtime, _)| runtime),
            "model": model,
            "reasoning_effort": reasoning_effort,
            "permission_mode": PA_SESSION_PERMISSION_MODE,
            "cwd": pa_cwd(ctx)?,
            "system_prompt": compile_pa_system_prompt(ctx, &prompt_profile).await,
        })).await?;
        if prompt_confirmed(&receipt) { snapshot = Some(slice); }
        session_id = Some(receipt["id"].as_u64().ok_or_else(|| fail("missing PA session id"))?.to_string());
    }
    let _write = WRITES.lock().await;
    let (revision, mut state) = load(store)?;
    state.pa_session_marker = session_id.clone();
    state.pa_main_session_id = session_id;
    if rotated && snapshot.is_none() { state.injected_profile_snapshot = None; state.injected_profile_version = 0; }
    if let Some(snapshot) = snapshot {
        state.injected_profile_snapshot = Some(snapshot);
        state.injected_profile_version = previous.profile.version;
    }
    state.default_backend_key = backend_key;
    state.default_model = model;
    state.default_reasoning_effort = reasoning_effort;
    state.runtime_revision = remote_revision.or(state.runtime_revision);
    save(store, revision, &state)?;
    Ok((state, rotated))
}

async fn dispatch(ctx: &Arc<Ctx>, hub: &Hub, message: &PaInboxMessage) -> Result<Value, ApiError> {
    dispatch_inner(ctx,hub,message,false).await
}
async fn dispatch_inner(ctx:&Arc<Ctx>,hub:&Hub,message:&PaInboxMessage,system:bool)->Result<Value,ApiError>{
    let info=if system {system_input::metadata(hub,&message.text)}else{None};
    use crate::hosted_sessions as hosted;
    let _dispatch = DISPATCH.lock().await;
    crate::attachments::validate(&crate::attachments::root(), &message.attachments)?;
    sync_profile(ctx, &hub.store).await?;
    let state = {
        let _write = WRITES.lock().await;
        recover_session(ctx, &hub.store)?
    };
    if let Some(receipt) = state.receipts.get(&message.message_id) {
        return Ok(receipt.clone());
    }
    let mut state = state;
    if let Some(id) = state.pa_main_session_id.as_deref() {
        let home = pa_cwd(ctx)?;
        if let Ok(Json(dto)) = hosted::get_session_route(Extension(ctx.clone()), Path(id.to_owned())).await {
            let active = contacts(hub).iter_mut().any(|contact| {
                project_contact(hub, contact);
                active_contact(contact)
            });
            if needs_migration(&dto, &home, active) {
                let _ = rotate_under_dispatch(ctx, None, false).await?;
                state = load(&hub.store)?.1;
            }
        }
    }
    let config = PaRuntimeConfig {
        backend_key: message.backend_key.clone(),
        model: message.model.clone(),
        reasoning_effort: message.reasoning_effort.clone(),
    };
    let state = if let Some(config) = config.normalized() {
        apply_runtime(ctx, &hub.store, config, None).await?.0
    } else {
        state
    };
    let mut injected = PaProfilePromptSlice::capture(&state.profile, &hub.store);
    injected.documents = super::pa_home::prompt(hub);
    let injected_version = state.profile.version;
    let prompt = match &message.context_proposal_id {
        Some(id) => format!("Proposal context: {id}\n\n{}", message.text),
        None => message.text.clone(),
    };
    let current = if let Some(id) = state.pa_main_session_id {
        match hosted::resolve_session_target(ctx, &id, Some("input")).await {
            Ok(hosted::SessionTarget::Local(local)) if ctx.sessions.lock().get(&local)
                .is_some_and(|session| matches!(session.state.status, crate::CoreStatus::Exited(_))) => None,
            Ok(_) => Some(id),
            Err(ApiError::NotFound(_)) => None,
            Err(error) => return Err(error),
        }
    } else {
        None
    };
    let reinject = state.pending_full_reinject && current.as_ref().is_some_and(|id| {
        let routing = super::memory_routing::Routing::new(hub, &crate::resolve_memory_root());
        !private_host_session(hub, &routing.session_aliases(id), routing.session_workspace(id).unwrap_or(""))
    });
    let existing = current.is_some();
    let receipt = if let Some(id) = current {
        let previous = state.injected_profile_snapshot.unwrap_or_default();
        let prompt = if reinject {
            format!("{}{prompt}", full_prompt(&injected, injected_version, &reconcile_tasks(ctx, hub)))
        } else {
            injected.delta(&previous, injected_version)
                .map_or_else(|| prompt.clone(), |delta| format!("{delta}{prompt}"))
        };
        let Json(mut session) = hosted::get_session_route(Extension(ctx.clone()), Path(id.clone())).await?;
        let send = |mode| hosted::post_input_with_system(
            Extension(ctx.clone()), Path(id.clone()),
            Json(crate::InputReq { attachments: message.attachments.clone(), text: Some(prompt.clone()), bytes_b64: None, mode }),info.clone(),
        );
        let fallback = message.mode.as_deref() == Some("steer") && session["steering_available"] == false;
        let mut sent = send(if fallback { Some("queue".into()) } else { message.mode.clone() }).await;
        if fallback { session["steer_fallback"] = json!(true); }
        if message.mode.as_deref() == Some("steer") && matches!(&sent, Err(ApiError::BadRequest(reason)) if reason.contains("steer_unsupported")) {
            sent = send(Some("queue".into())).await;
            session["steer_fallback"] = json!(true);
        }
        if let Err(error) = sent {
            if reinject {
                let _write = WRITES.lock().await;
                let (revision, mut saved) = load(&hub.store)?;
                publish_status(ctx, id.parse().map_err(fail)?, &mut saved, "degraded");
                save(&hub.store, revision, &saved)?;
            }
            return Err(error);
        }
        session["id"] = json!(id.parse::<u64>().map_err(fail)?);
        session
    } else {
        let configured_backend = state.default_backend_key.as_deref().map(|key| {
            if key.contains(':') { key.to_owned() } else { format!("headless:{key}") }
        });
        let (backend, runtime, default_model) =
            crate::mobile_setup::pa_backend(ctx, configured_backend.as_deref()).await?;
        let model = state.default_model.or(default_model);
        let prompt_profile = state.profile.clone();
        let receipt = hosted::create_dispatched_session(
            ctx.clone(),
            json!({
                "idempotency_key": format!("pa-message-{}", message.message_id),
                "title": super::pa_identity::name(ctx),
                "backend_key": routed_key(&backend, runtime),
                "runtime": runtime.unwrap_or("headless"),
                "model": model,
                "reasoning_effort": state.default_reasoning_effort.clone().or_else(|| message.reasoning_effort.clone()),
                "permission_mode": PA_SESSION_PERMISSION_MODE,
                "cwd": pa_cwd(ctx)?,
                "system_prompt": compile_pa_system_prompt(ctx, &prompt_profile).await,
            }),
        ).await?;
        // Publish ownership before the CLI can request its first memory snapshot.
        let id = receipt["id"].as_u64().ok_or_else(|| fail("missing PA session id"))?;
        {
            let _write = WRITES.lock().await;
            let (revision, mut saved) = load(&hub.store)?;
            saved.pa_session_marker = Some(id.to_string());
            saved.pa_main_session_id = Some(id.to_string());
            save(&hub.store, revision, &saved)?;
        }
        if receipt["runtime"] == "dsh" {
            // A blank reservation must bypass mode-switch resolution.
            let mut input = hosted::input_payload(&prompt, None);
            if let Some(info)=info {input["source_kind"]=json!("pa-system");input["meta"]=json!({"pa_system":info});}
            if !message.attachments.is_empty() { input["attachments"] = json!(message.attachments); }
            ctx.runtimes.command_direct(id, "input", input, &format!("pa-message-{}:input", message.message_id))
                .await.map_err(|e| ApiError::ServiceUnavailable(e.to_string()))?;
        } else {
            hosted::post_input_with_system(Extension(ctx.clone()), Path(id.to_string()), Json(crate::InputReq {
                attachments: message.attachments.clone(), text: Some(prompt), bytes_b64: None, mode: None,
            }),info).await?;
        }
        receipt
    };
    let session_id = receipt["id"].as_u64().ok_or_else(|| fail("missing PA session id"))?;
    let _write = WRITES.lock().await;
    let (revision, mut state) = load(&hub.store)?;
    if reinject {
        state.pending_full_reinject = false;
        publish_status(ctx, session_id, &mut state, "reinjected");
    }
    state.pa_session_marker = Some(session_id.to_string());
    state.pa_main_session_id = Some(session_id.to_string());
    state.awaiting_rotated_turn = false;
    if existing || prompt_confirmed(&receipt) {
        state.injected_profile_version = injected_version;
        state.injected_profile_snapshot = Some(injected);
    } else {
        state.injected_profile_snapshot = None;
        state.injected_profile_version = 0;
    }
    if state.default_backend_key.is_none() {
        state.default_backend_key = session_backend(&receipt);
    }
    if state.default_model.is_none() {
        state.default_model = receipt["model"].as_str().map(str::to_owned);
    }
    state
        .receipts
        .insert(message.message_id.clone(), receipt.clone());
    save(&hub.store, revision, &state)?;
    if !existing { super::ext::pa_proxy::schedule_sweep(hub); }
    crate::cloud_sync::CloudSyncManager::notify_pa_changed(ctx);
    Ok(receipt)
}

async fn enqueue(store: &super::store::Store, message: PaInboxMessage) -> Result<String, ApiError> {
    let _write = WRITES.lock().await;
    let (revision, mut state) = load(store)?;
    if let Some(old) = state
        .inbox
        .iter()
        .find(|old| old.client_msg_id == message.client_msg_id)
    {
        if old.attachments != message.attachments || old.text != message.text || old.mode != message.mode
            || old.target_device_id != message.target_device_id
            || old.context_proposal_id != message.context_proposal_id
            || old.backend_key != message.backend_key
            || old.model != message.model
            || old.reasoning_effort != message.reasoning_effort
        {
            return Err(ApiError::Conflict(
                "PA client message id was already used".into(),
            ));
        }
        return Ok(old.message_id.clone());
    }
    let id = message.message_id.clone();
    state.inbox.push(message);
    save(store, revision, &state)?;
    Ok(id)
}

#[derive(Clone, Deserialize, Serialize)]
pub(crate) struct ProfileInput {
    #[serde(default)]
    replace_dod: bool,
    #[serde(default, alias = "version")]
    expected_version: Option<i64>,
    taste_meta: Option<kode_relay_protocol::PaTasteMeta>,
    taste_slots: Option<PaTasteProfile>,
    dod_rules: Option<Vec<PaDodRule>>,
    private_scopes: Option<Vec<PaPrivateScope>>,
}

pub(crate) async fn profile(
    Extension(ctx): Extension<Arc<Ctx>>,
) -> Result<Json<PaCognitiveProfile>, ApiError> {
    let local = LocalStore::open(&ctx)?;
    let mut profile = sync_profile(&ctx, &local.store).await?;
    profile.auto_audit_on_delivery = local.hub.as_deref().is_some_and(delivery_audit::enabled);
    Ok(Json(profile))
}

#[cfg(test)]
pub(crate) fn read_cached_profile(ctx: &Ctx) -> PaCognitiveProfile {
    let local = LocalStore::open(ctx).unwrap();
    load(&local.store).unwrap().1.profile
}

/// Session ids the owner marked private in the PA cognitive profile. The host
/// publishes these to the DSH digest catalog so private turns never leave the
/// client; the host re-checks the full scope list before admitting anything.
pub(super) fn private_session_ids(hub: &Hub) -> Vec<String> {
    use kode_relay_protocol::PaPrivateScopeKind;
    let mut ids: Vec<_> = INCOGNITO_SESSIONS.read().iter().cloned().collect();
    if let Ok((_, state)) = load(&hub.store) {
        if !state.profile.private_scopes.is_empty() {
            let routing = super::memory_routing::Routing::new(hub, &crate::resolve_memory_root());
            for scope in state.profile.private_scopes {
                if scope.pa_private && scope.scope_kind == PaPrivateScopeKind::Session {
                    ids.extend(routing.session_aliases(&scope.scope_id));
                }
            }
        }
    }
    ids.sort();
    ids.dedup();
    ids
}

/// Last-resort gate for host-side memory pipelines (auto digest, user norms).
/// Unlike the catalog list this also covers private workspaces.
pub(super) fn private_host_session(
    hub: &Hub,
    aliases: &[String],
    workspace: &str,
) -> bool {
    if aliases.iter().any(|id| is_incognito(id)) { return true; }
    let Ok((_, state)) = load(&hub.store) else {
        return false;
    };
    aliases.iter().any(|id| private(&state.profile, id, id, workspace))
}

async fn sync_profile(ctx: &Ctx, store: &super::store::Store) -> Result<PaCognitiveProfile, ApiError> {
    use crate::cloud_sync::CloudSyncManager;
    let _write = WRITES.lock().await;
    let (mut revision, mut state) = load(store)?;
    let account = CloudSyncManager::pa_profile_account(ctx);
    if account.is_some() && state.relay_profile_account.as_ref().is_some_and(|bound| Some(bound) != account.as_ref()) {
        return Err(ApiError::Conflict("PA profile belongs to another relay account".into()));
    }
    let Some((device, cloud)) = CloudSyncManager::pa_view::<PaCognitiveProfile>(ctx, "profile").await else {
        return Ok(state.profile);
    };
    let Some(account) = account.filter(|account| Some(account) == CloudSyncManager::pa_profile_account(ctx).as_ref()) else {
        return Ok(state.profile);
    };
    let newly_bound = state.relay_profile_account.is_none();
    state.relay_profile_account = Some(account.clone());
    if cloud.version == 0 && state.relay_profile_version.is_none() && state.dirty_profile_ops.is_empty()
        && !state.profile.private_scopes.is_empty()
    {
        state.dirty_profile_ops.push_back(ProfileInput {
            replace_dod: false,
            expected_version: Some(0),
            taste_meta: None,
            taste_slots: None,
            dod_rules: None,
            private_scopes: Some(state.profile.private_scopes.clone()),
        });
        save(store, revision, &state)?;
        revision += 1;
    }
    let mut cloud = cloud;
    while let Some(op) = state.dirty_profile_ops.front() {
        if op.expected_version != Some(cloud.version) {
            tracing::warn!(expected = ?op.expected_version, actual = cloud.version, "PA profile update needs conflict resolution");
            break;
        }
        match CloudSyncManager::pa_profile_put(ctx, op, &account).await {
            Some((_, Ok(saved))) => {
                cloud = saved;
                state.dirty_profile_ops.pop_front();
                save(store, revision, &state)?;
                revision += 1;
            }
            _ => break,
        }
    }
    let before = state.profile.clone();
    let old_version = state.relay_profile_version;
    let can_apply_remote = state.dirty_profile_ops.front()
        .is_none_or(|op| op.expected_version != Some(cloud.version));
    if can_apply_remote && old_version.is_none_or(|version| cloud.version >= version) {
        state.relay_profile_version = Some(cloud.version);
        state.profile.version = cloud.version;
        state.profile.private_scopes = cloud.private_scopes.clone();
    }
    merge_profile(&mut state.profile, cloud, &device, &store.node_id);
    if newly_bound || state.profile != before || old_version != state.relay_profile_version {
        save(store, revision, &state)?;
        if let Some(hub) = ctx.node_hub.lock().upgrade() {
            if before.private_scopes != state.profile.private_scopes || before.episode_tombstones != state.profile.episode_tombstones {
                super::pa_home::refresh_rules(&hub);
                super::pa_git_sync::changed(&hub);
            }
        }
    }
    Ok(state.profile)
}

fn merge_profile(
    local: &mut PaCognitiveProfile,
    cloud: PaCognitiveProfile,
    own_device: &str,
    local_node: &str,
) {
    let cutoff = (crate::now_ms() as i64)
        .saturating_sub(kode_relay_protocol::PA_EPISODE_TOMBSTONE_TTL_MS);
    local.episode_tombstones.retain(|entry| entry.deleted_at_ms >= cutoff);
    for entry in cloud.episode_tombstones {
        if entry.deleted_at_ms < cutoff {
            continue;
        }
        let alias = serde_json::from_str::<(String, String, [u64; 2])>(&entry.episode_id)
            .ok()
            .filter(|(device, _, _)| device == own_device && device != local_node)
            .and_then(|(_, session, range)| serde_json::to_string(&(local_node, session, range)).ok())
            .map(|episode_id| kode_relay_protocol::PaEpisodeTombstone {
                episode_id,
                deleted_at_ms: entry.deleted_at_ms,
            });
        for entry in std::iter::once(entry).chain(alias) {
            if let Some(existing) = local.episode_tombstones.iter_mut()
                .find(|existing| existing.episode_id == entry.episode_id)
            {
                existing.deleted_at_ms = existing.deleted_at_ms.max(entry.deleted_at_ms);
            } else {
                local.episode_tombstones.push(entry);
            }
        }
    }
    local.episodes_cleared_before_ms =
        local.episodes_cleared_before_ms.max(cloud.episodes_cleared_before_ms);
}

pub(crate) async fn update_profile(
    Extension(ctx): Extension<Arc<Ctx>>,
    Json(input): Json<ProfileInput>,
) -> Result<Json<PaCognitiveProfile>, ApiError> {
    let local = LocalStore::open(&ctx)?;
    sync_profile(&ctx, &local.store).await?;
    let _write = WRITES.lock().await;
    let (revision, mut state) = load(&local.store)?;
    let account = crate::cloud_sync::CloudSyncManager::pa_profile_account(&ctx);
    if let Some(account) = account {
        if state.relay_profile_account.as_ref().is_some_and(|bound| bound != &account) {
            return Err(ApiError::Conflict("PA profile belongs to another relay account".into()));
        }
        state.relay_profile_account = Some(account);
    }
    if input
        .expected_version
        .is_some_and(|expected| expected != state.profile.version)
    {
        return Err(ApiError::Conflict("PA profile version changed".into()));
    }
    if state.dirty_profile_ops.front().is_some_and(|op| {
        state.relay_profile_version.is_some_and(|version| op.expected_version != Some(version))
    }) {
        return Err(ApiError::Conflict("An offline PA profile edit conflicts with the relay".into()));
    }
    let mut op = input.clone();
    let relay_version = state.dirty_profile_ops.back().and_then(|op| op.expected_version)
        .map(|version| version + 1).or(state.relay_profile_version).unwrap_or(0);
    op.expected_version = Some(relay_version);
    // Legacy clients can still submit explicit rules. Never rebuild the retired profile.
    op.taste_meta=None;
    op.taste_slots=None;
    op.dod_rules=None;
    let rules = input.dod_rules.unwrap_or_default();
    if rules.iter().any(|r| {
        r.id.trim().is_empty() || r.task_type.trim().is_empty() || r.rule.trim().is_empty()
    })
    {
        return Err(ApiError::BadRequest(
            "PA rule text and identifiers are required".into(),
        ));
    }
    for scope in input.private_scopes.unwrap_or_default() {
        if scope.scope_id.trim().is_empty() {
            return Err(ApiError::BadRequest("private scope id is required".into()));
        }
        state.profile.private_scopes.retain(|existing| {
            existing.scope_kind != scope.scope_kind || existing.scope_id != scope.scope_id
        });
        state.profile.private_scopes.push(scope);
    }
    if let Some(hub)=local.hub.as_deref(){
        super::ext::pa_proxy::import_owner(hub,&rules,input.replace_dod,input.taste_slots.unwrap_or_default()).map_err(|e|fail(e.1))?;
    }
    state.dirty_profile_ops.push_back(op);
    state.profile.version += 1;
    save(&local.store,revision,&state)?;
    drop(_write);
    let hub = ctx.node_hub.lock().upgrade();
    if let Some(hub) = hub {
        let _ = super::pa_home::resource(&hub,"config",None);
        super::pa_home::refresh_rules(&hub);
        super::pa_git_sync::changed(&hub);
    }
    let mut profile = sync_profile(&ctx, &local.store).await?;
    profile.auto_audit_on_delivery = local.hub.as_deref().is_some_and(delivery_audit::enabled);
    crate::cloud_sync::CloudSyncManager::notify_pa_changed(&ctx);
    Ok(Json(profile))
}

pub(crate) async fn delete_episode(
    Extension(ctx): Extension<Arc<Ctx>>,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    delete_for(&ctx, Some(&id)).await
}

pub(crate) async fn delete_episodes(
    Extension(ctx): Extension<Arc<Ctx>>,
) -> Result<Json<Value>, ApiError> {
    delete_for(&ctx, None).await
}

async fn delete_for(ctx: &Ctx, id: Option<&str>) -> Result<Json<Value>, ApiError> {
    let local = LocalStore::open(ctx)?;
    let _write = WRITES.lock().await;
    let (revision, mut state) = load(&local.store)?;
    let now = crate::now_ms() as i64;
    if let Some(id) = id {
        let canonical_id: Option<String> = None;
        state.profile.episode_tombstones.retain(|entry| {
            entry.deleted_at_ms >= now.saturating_sub(kode_relay_protocol::PA_EPISODE_TOMBSTONE_TTL_MS)
                && entry.episode_id != id
                && Some(&entry.episode_id) != canonical_id.as_ref()
        });
        for episode_id in std::iter::once(id.to_owned()).chain(canonical_id) {
            state.profile.episode_tombstones.push(kode_relay_protocol::PaEpisodeTombstone {
                episode_id,
                deleted_at_ms: now,
            });
        }
    } else {
        state.profile.episodes_cleared_before_ms =
            state.profile.episodes_cleared_before_ms.max(Some(now));
    }
    let deleted = 0;
    state.profile.version += 1;
    save(&local.store, revision, &state)?;
    if let Some(hub) = local.hub {
        super::pa_git_sync::changed(&hub);
    }
    Ok(Json(json!({"deleted": deleted})))
}

pub(super) fn private(
    profile: &PaCognitiveProfile,
    session: &str,
    runtime: &str,
    workspace: &str,
) -> bool {
    use kode_relay_protocol::PaPrivateScopeKind;
    profile.private_scopes.iter().any(|scope| {
        scope.pa_private
            && match scope.scope_kind {
                PaPrivateScopeKind::Session => {
                    scope.scope_id == session || scope.scope_id == runtime
                }
                PaPrivateScopeKind::Workspace if workspace.trim().is_empty() => false,
                PaPrivateScopeKind::Workspace => {
                    let root = std::path::Path::new(&scope.scope_id);
                    // An unresolved workspace identifier cannot prove that
                    // the current path lies outside the private workspace.
                    if !root.is_absolute() {
                        return true;
                    }
                    let cwd = std::path::Path::new(workspace);
                    cwd.starts_with(root)
                        || match (cwd.canonicalize(), root.canonicalize()) {
                            (Ok(cwd), Ok(root)) => cwd.starts_with(root),
                            _ => true,
                        }
                }
            }
    })
}

fn effective_tokens(tokens: &crate::TokensDto) -> u64 {
    tokens.input.saturating_sub(tokens.cached).saturating_add(tokens.output)
}

fn book_usage(hub: &Hub, session: &str, generations: &[String]) -> bool {
    let key = format!("pa-usage-booked:{session}");
    let mut ids: Vec<String> = serde_json::from_value(hub.ext.store.state(&key).ok().flatten().unwrap_or_default()).unwrap_or_default();
    let mut seen: std::collections::HashSet<_> = ids.iter().cloned().collect();
    let before = ids.len();
    ids.extend(generations.iter().filter(|id| seen.insert((*id).clone())).cloned());
    if before == ids.len() { return false; }
    ids.drain(..ids.len().saturating_sub(4096));
    hub.ext.store.set_state(&key, &json!(ids)).is_ok()
}

/// DSH/ACP turns have no native PTY token tally and may finish without a bus
/// `message.usage` event. Reconcile their usage from the same `.jsonl` sources
/// `usage_ledger` ingests, keeping booked `generation_id`s so one turn is
/// billed into `eval_ledger` exactly once.
fn usage_ledger_tokens(hub: &Hub, session: &str, runtime: &str, since_ms: u64) -> Option<crate::TokensDto> {
    let key = format!("pa-usage-booked:{session}");
    let booked: std::collections::HashSet<String> = serde_json::from_value(
        hub.ext.store.state(&key).ok().flatten().unwrap_or(json!([])),
    ).unwrap_or_default();
    let mut turn = crate::usage_ledger::session_turn_usage(session, since_ms as i64, &booked);
    if turn.generations.is_empty() && runtime != session {
        turn = crate::usage_ledger::session_turn_usage(runtime, since_ms as i64, &booked);
    }
    if turn.generations.is_empty() {
        return None;
    }
    book_usage(hub, session, &turn.generations);
    Some(crate::TokensDto {
        total: turn.usage.total,
        input: turn.usage.input,
        output: turn.usage.output,
        cached: turn.usage.cached,
    })
}

/// Accumulated token usage of one published DSH turn. The CLI's usage arrives
/// with assistant messages; `session.status idle` closes the turn.
#[derive(Default)]
struct DshUsage {
    input: u64,
    output: u64,
    cached: u64,
}
impl DshUsage {
    fn add(&mut self, payload: &Value) {
        let number = |key: &str| payload[key].as_u64().unwrap_or_default();
        self.input = self.input.saturating_add(number("input_tokens"));
        self.output = self.output.saturating_add(number("output_tokens"));
        self.cached = self.cached.saturating_add(number("cached_tokens"));
    }
    fn tokens(&self) -> Option<crate::TokensDto> {
        (self.input > 0 || self.output > 0).then(|| crate::TokensDto {
            total: self.input.saturating_add(self.output),
            input: self.input,
            output: self.output,
            cached: self.cached,
        })
    }
}

fn dsh_turn_finished(event: &crate::EventEnvelope) -> bool {
    matches!(event.r#type.as_str(), "session.turn_finished" | "session.exited")
        || event.r#type == "session.status" && event.payload["status"] == "idle"
}

/// Published `dsh:*` partner sessions are not in the native PTY map. Their
/// identity, workspace and turn usage come from the runtime snapshot instead.
fn published_identity(ctx: &Ctx, id: u64) -> Option<(String, String)> {
    let dto = ctx.runtimes.snapshot(id)?;
    if dto["runtime"] != "dsh"
        && !dto["runtime_backend_key"].as_str().is_some_and(|key| key.starts_with("dsh:"))
    {
        return None;
    }
    let session = dto["session_uuid"]
        .as_str()
        .or_else(|| dto["runtime_session_id"].as_str())
        .or_else(|| dto["session_id"].as_str())?
        .to_owned();
    let workspace = dto["cwd"].as_str()?.to_owned();
    Some((session, workspace))
}

fn published_bot_id(hub: &Hub, ctx: &Ctx, id: u64) -> String {
    let runtime = id.to_string();
    ctx.runtimes
        .snapshot(id)
        .and_then(|dto| dto["bot_id"].as_str().map(str::to_owned))
        .or_else(|| {
            super::bots::roster(hub)
                .ok()
                .and_then(|(_, roster)| {
                    roster.adopted.get(&runtime).cloned().or_else(|| {
                        roster.bots.iter().find(|bot| {
                            bot.main_session.as_ref().is_some_and(|main| {
                                ctx.runtimes.find(&main.runtime, &main.session_id) == Some(id)
                            })
                        }).map(|bot| bot.id.clone())
                    })
                })
        })
        .unwrap_or_default()
}

pub(super) fn observe(hub: &Arc<Hub>, ctx: &Arc<Ctx>) {

    use std::collections::HashMap;

    super::pa_reflection::start(ctx, hub);
    super::ext::pa_proxy::schedule_sweep(hub);
    let mut events = ctx.bus.subscribe();
    let mut stop = hub.ext.stop_signal();
    let hub = Arc::downgrade(hub);
    let ctx = Arc::downgrade(ctx);
    tokio::spawn(async move {
        let mut chat = super::ext::pa_proxy::ChatTurns::default();
        let mut user_turns = HashMap::<crate::SessionId, bool>::new();
        let mut dsh_usage = HashMap::<crate::SessionId, DshUsage>::new();
        let mut eval_tick = tokio::time::interval(std::time::Duration::from_secs(60));
        eval_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            let delivery = tokio::select! {
                _ = eval_tick.tick() => {
                    if let Some(hub) = hub.upgrade() {
                        super::ext::evaluate_pa_revisions(&hub);
                    }
                    continue;
                }
                _ = stop.changed() => break,
                delivery = events.recv() => delivery,
            };
            let event = match delivery {
                Ok(event) => event,
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                    chat = Default::default();
                    user_turns.clear();
                    dsh_usage.clear();
                    continue;
                }
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
            };
            let (Some(hub), Some(ctx)) = (hub.upgrade(), ctx.upgrade()) else {
                break;
            };
            if is_incognito(&event.session_id.to_string()) {
                let uuid = event.payload["session_uuid"].as_str().map(str::to_owned)
                    .or_else(|| ctx.sessions.lock().get(&event.session_id)?.session_id.clone());
                if let Some(uuid) = uuid {
                    register_incognito(event.session_id, Some(&uuid));
                }
                continue;
            }
            if matches!(event.r#type.as_str(), "compact_boundary" | "thread/compacted" | "compaction/end")
                || event.payload["type"] == "compact_boundary" {
                let _ = compact(&ctx, &hub, &event).await;
                continue;
            }
            if matches!(event.r#type.as_str(), "session.created" | "session.exited") {
                crate::cloud_sync::CloudSyncManager::notify_pa_changed(&ctx);
            }
            if event.r#type == "session.exited" {
                if let Err(error) = complete_contact(&hub, &ctx, &event) {
                    tracing::warn!(%error, "could not complete PA contact");
                }
            }
            if !matches!(
                event.r#type.as_str(),
                "message"
                    | "session.turn_finished"
                    | "session.created"
                    | "session.updated"
                    | "session.status"
                    | "session.exited"
            ) {
                continue;
            }
            // Published GUI/DSH sessions are not present in the native PTY map.
            // Only look up the runtime snapshot for those, so native PTY
            // message traffic never pays for an extra SQLite read per event.
            let native = ctx.sessions
                    .lock()
                    .get(&event.session_id)
                    .and_then(|session| {
                        Some((
                            session.session_id.clone()?,
                            session.cwd.to_str()?.to_owned(),
                            if matches!(event.r#type.as_str(), "session.turn_finished" | "session.exited") {
                                Some(crate::session_to_dto(session).tokens)
                            } else {
                                None
                            },
                        ))
                    });
            let published_session = native.is_none()
                .then(|| published_identity(&ctx, event.session_id))
                .flatten();
            let published = published_session.is_some();
            let turn_finished = dsh_turn_finished(&event);
            if matches!(event.r#type.as_str(), "message" | "session.turn_finished" | "session.exited") {
                chat.observe(&hub, event.session_id, &event.r#type, &event.payload, event.ts);
            } else if published && turn_finished {
                // A DSH runtime publishes `session.status idle` instead of a
                // native `session.turn_finished`; feed the same turn state so
                // partner chat questions reach the PA pre-review path.
                chat.observe(&hub, event.session_id, "session.turn_finished", &event.payload, event.ts);
            }
            let published_turn = published_session.map(|(session, workspace)| {
                let tokens = turn_finished
                    .then(|| dsh_usage.remove(&event.session_id))
                    .flatten()
                    .and_then(|usage| usage.tokens());
                (session, workspace, tokens)
            });
            let Some((session, workspace, tokens)) = native.or(published_turn)
            else {
                user_turns.remove(&event.session_id);
                continue;
            };
            let _write = WRITES.lock().await;
            let Ok((mut revision, mut local)) = load(&hub.store) else {
                continue;
            };
            let runtime = event.session_id.to_string();
            if local.pa_session_marker.as_deref()==Some(runtime.as_str()) || event.payload.get("relay").is_some()
                || ["system","injected","reflection","is_system","is_injected","system_injected","pa_reflection"].iter().any(|k|event.payload.get(k).is_some_and(|v| !v.is_null() && v!=false))
                || matches!(event.payload["source"].as_str(),Some("system"|"relay"|"reflection"|"pa-reflection"))
                || local.pa_main_session_id.as_deref() == Some(runtime.as_str())
                || private(&local.profile, &session, &runtime, &workspace)
            {
                user_turns.remove(&event.session_id);
                continue;
            }
            if published && event.r#type == "message" && event.payload["role"] == "assistant" {
                if let Some(usage) = event.payload.get("usage") {
                    let id = [&event.payload["generation_id"], &usage["generation_id"], &event.payload["id"], &event.payload["message_id"]]
                        .into_iter().find_map(Value::as_str).filter(|id| !id.is_empty());
                    if id.is_none_or(|id| book_usage(&hub, &session, &[id.to_owned()])) {
                        dsh_usage.entry(event.session_id).or_default().add(usage);
                    }
                }
            }
            let detail = tokens.filter(|t| t.total | t.input | t.output | t.cached != 0).or_else(|| turn_finished.then(|| usage_ledger_tokens(
                &hub, &session, &event.session_id.to_string(), event.ts.saturating_sub(86_400_000),
            )).flatten());
            let bot_id = if detail.is_some() || event.payload["role"] == "user" {
                ctx.runtimes
                    .snapshot(event.session_id)
                    .and_then(|dto| dto["bot_id"].as_str().map(str::to_owned))
                    .filter(|id| !id.is_empty())
                    .or_else(|| {
                        super::bots::roster(&hub)
                            .ok()?
                            .1
                            .adopted
                            .get(&runtime)
                            .cloned()
                    })
                    .or_else(|| published.then(|| published_bot_id(&hub, &ctx, event.session_id)).filter(|id| !id.is_empty()))
                    .unwrap_or_default()
            } else {
                String::new()
            };
            if let Some(detail) = detail {
                let tokens = effective_tokens(&detail);
                let user_input = user_turns.remove(&event.session_id);
                let user_turn = turn_finished && user_input.is_some();
                let corrected = user_turn && user_input.unwrap_or(false);
                local.eval_ledger.retain(|entry| entry.timestamp_ms >= event.ts.saturating_sub(21 * 86_400_000));
                while local.eval_ledger.len() >= 32_768 {
                    local.eval_ledger.pop_front();
                }
                local.eval_ledger.push_back(TokenLedgerEntry {
                    session: session.clone(),
                    runtime_id: Some(event.session_id),
                    task_type: workspace_task_type(std::path::Path::new(&workspace)).into(),
                    timestamp_ms: event.ts,
                    tokens,
                    input_tokens: detail.input,
                    cached_tokens: detail.cached,
                    output_tokens: detail.output,
                    bot_id: bot_id.clone(),
                    workspace: workspace.clone(),
                    rework_count: u64::from(corrected),
                    user_turn,
                    corrected,
                });
                if save(&hub.store, revision, &local).is_err() {
                    continue;
                }
                revision += 1;
                super::ext::evaluate_pa_revisions(&hub);
            }
            if event.r#type != "message" && (!published || turn_finished) {
                if let Some(seq) = event.seq {
                    while local.ledger.len() >= 512 {
                        local.ledger.pop_front();
                    }
                    local.ledger.push_back(ActivityEntry {
                        kind: if event.payload["restart_interrupted"].is_string()
                            || event.payload["outcome"] == "interrupted"
                        {
                            "session.interrupted".into()
                        } else {
                            event.r#type.clone()
                        },
                        session: session.clone(),
                        workspace: workspace.clone(),
                        seq,
                        timestamp_ms: event.ts,
                    });
                    if save(&hub.store, revision, &local).is_err() {
                        continue;
                    }
                }
            }
            if event.r#type == "message" {
                if event.payload["role"] == "user" {
                    let text = event.payload["text"].as_str()
                        .or_else(|| event.payload["content"].as_str()).unwrap_or_default();
                    if crate::session_relay::incoming(text.trim_start()).is_some() || text.trim_start().starts_with("<pa-reflection>") {
                        continue;
                    }
                    // The PA ledger only needs the correction signal. User
                    // norms are admitted by kode_memory::signals, never here.
                    *user_turns.entry(event.session_id).or_default() |=
                        super::pa_reflection::correction_hint(text);
                    let text = text.trim_start().to_lowercase();
                    let redo = ["please redo ", "redo this", "重新做", "请重做", "撤回上一"]
                        .iter().any(|signal| text.starts_with(signal));
                    *user_turns.entry(event.session_id).or_default() |= redo;
                }
                continue;
            }
            if event.r#type != "session.turn_finished" && !(published && turn_finished) {
                continue;
            }
            if let Some(seq) = event.seq {
                let _ = super::ext::pa_reflect_rework(&hub, &session, seq, event.ts);
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use kode_relay_protocol::PaPrivateScopeKind;

    #[test]
    fn workspace_labels_skip_ids_duplicates_and_ephemeral_paths() {
        let id = "12345678-1234-1234-1234-123456789abc";
        let linked = tempfile::tempdir_in(".").unwrap();
        std::fs::write(linked.path().join(".git"), "gitdir: elsewhere").unwrap();
        let rows = [
            json!({"id": id}), json!({"name": id, "path": "/projects/zeta"}),
            json!({"name": " alpha ", "path": "/projects/beta"}),
            json!({"name": "local-id", "path": "/projects/zeta"}),
            json!({"path": format!("/projects/{id}")}),
            json!({"name": "linked", "path": linked.path()}),
            json!({"name": "child", "parent_workspace_id": id}),
            json!({"name": "marked", "is_worktree": true}),
            json!({"path": "/private/tmp/temp"}), json!({"path": "/tmp/temp"}),
            json!({"path": "/home/.local/share/kode/worktrees/foo"}),
            json!({"path": "/projects/.kode-trash-old"}),
        ];
        assert_eq!(workspace_names(&rows), ["zeta", "alpha"]);
    }

    #[test]
    fn pa_local_effective_tokens_exclude_cached_input() {
        assert_eq!(effective_tokens(&crate::TokensDto {
            total: 140, input: 100, output: 40, cached: 60,
        }), 80);
        assert_eq!(effective_tokens(&crate::TokensDto {
            total: 20, input: 0, output: 20, cached: 30,
        }), 20);
    }

    #[tokio::test]
    #[cfg(unix)]
    async fn pa_messages_reuse_session_and_submit_both_turns() {
        let dir = tempfile::tempdir().unwrap();
        let output = dir.path().join("turns");
        let mut config = crate::Config::default();
        let mut backend = config.backends["codex"].clone();
        let cli = dir.path().join("pa-fixture");
        std::fs::write(&cli, r#"#!/bin/sh
output="$(dirname "$0")/turns"
printf '%s\n' "$@" >> "$output"
while IFS= read -r line; do
  printf '%s\n' "$line" >> "$output"
  case "$line" in
    *'"id":'*)
      id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
      if [ -n "$id" ]; then
        printf '{"jsonrpc":"2.0","id":%s,"result":{"data":[{"model":"override-model","displayName":"Override","isDefault":true,"supportedReasoningEfforts":[{"reasoningEffort":"high"}]}]}}\n' "$id"
      fi
      ;;
  esac
done
"#).unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&cli, std::fs::Permissions::from_mode(0o755)).unwrap();
        backend.command = cli.to_string_lossy().into_owned();
        backend.args.clear();
        backend.default_model = Some("configured-model".into());
        backend.model_flag = Some("--model".into());
        backend.permission_mode_flag = Some("--permission-mode".into());
        config.backends.clear();
        config.backends.insert("pa-fixture".into(), backend);
        let ctx = crate::build_test_ctx(config, "pa-test".into());
        let hub = Hub::open(
            super::super::Config {
                node_id: "pa-test".into(),
                database: dir.path().join("pa.sqlite"),
                peers: vec![],
            },
            &ctx,
        ).unwrap();
        let (key, _, default) = crate::mobile_setup::pa_backend(&ctx, None).await.unwrap();
        assert_eq!(key, "pa-fixture");
        assert_eq!(default.as_deref(), Some("configured-model"));

        let invalid = runtime(Extension(ctx.clone()), Json(PaRuntimeConfig {
            backend_key: Some(" ".into()),
            ..Default::default()
        })).await.unwrap_err();
        assert!(matches!(invalid, ApiError::BadRequest(_)));
        let Json(configured) = runtime(Extension(ctx.clone()), Json(PaRuntimeConfig {
            backend_key: Some("pa-fixture".into()),
            model: Some("override-model".into()),
            reasoning_effort: Some("high".into()),
        })).await.unwrap();
        assert_eq!(configured["rotated"], false);
        assert_eq!(configured["reasoning_effort"], "high");
        assert!(configured["session_id"].is_null());
        let Json(view) = state(Extension(ctx.clone())).await.unwrap();
        assert_eq!(view["pa_state"]["backend_key"], "pa-fixture");
        assert_eq!(view["pa_state"]["model"], "override-model");
        assert_eq!(view["pa_state"]["reasoning_effort"], "high");

        let mut messages = Vec::new();
        for (index, text) in ["first turn\nsecond line", "second turn"].into_iter().enumerate() {
            let input = serde_json::from_value(json!({
                "text": text,
                "client_msg_id": format!("turn-{index}"),
                "reasoning_effort": "high",
            })).unwrap();
            let (status, Json(receipt)) = message(Extension(ctx.clone()), Json(input)).await.unwrap();
            assert_eq!(status, StatusCode::OK, "{receipt}");
            messages.push(receipt);
        }
        let id = messages[0]["session_id"].as_str().unwrap();
        assert_eq!(messages[1]["session_id"], id);
        assert_eq!(messages[0]["session"]["model"], "override-model");
        assert_eq!(pa_cwd(&ctx).unwrap(), dir.path().canonicalize().unwrap().join("pa"));
        assert_eq!(messages[0]["session"]["cwd"], json!(pa_cwd(&ctx).unwrap()));
        let session_key = id.parse().unwrap();
        assert_eq!(ctx.sessions.lock().get(&session_key).unwrap().state.reasoning_effort.as_deref(), Some("high"));
        assert_eq!(load(&hub.store).unwrap().1.pa_main_session_id.as_deref(), Some(id));
        assert_eq!(ctx.sessions.lock().len(), 1);
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            loop {
                let turns = std::fs::read_to_string(&output).unwrap_or_default();
                if turns.contains("first turn") && turns.contains("second line")
                    && turns.contains("second turn") && turns.contains("--permission-mode\nbypassPermissions")
                    && turns.contains("model_reasoning_effort=\"high\"") {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(25)).await;
            }
        }).await.unwrap();
        let session_id = id.parse().unwrap();
        ctx.sessions.lock().get_mut(&session_id).unwrap().session_id = Some("pa-test-session".into());
        super::super::pa_home::resource(&hub,"config",Some(&json!({"name":"阿诺"}))).unwrap();
        ctx.sessions.lock().get_mut(&session_id).unwrap().state.title="阿诺".into();
        observe(&hub, &ctx);
        for kind in ["message", "session.turn_finished"] {
            ctx.bus.emit(serde_json::from_value(json!({
                "session_id":session_id, "ts":crate::now_ms(), "type":kind,
                "payload":{"role":"user","text":"Please redo this and run the tests."}
            })).unwrap());
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        let (_, observed) = load(&hub.store).unwrap();
        assert!(observed.profile.episodes.is_empty());
        assert!(observed.ledger.is_empty());
        {
            let _write = WRITES.lock().await;
            let (revision, mut saved) = load(&hub.store).unwrap();
            saved.pa_main_session_id = None;
            save(&hub.store, revision, &saved).unwrap();
        }
        let Json(recovered) = state(Extension(ctx.clone())).await.unwrap();
        assert_eq!(recovered["pa_state"]["active_session_cursor"], id);
        let Json(rotated) = rotate(Extension(ctx.clone()), None).await.unwrap();
        assert_eq!(rotated["previous_session_id"], id);
        let Json(empty) = state(Extension(ctx.clone())).await.unwrap();
        assert!(empty["pa_state"]["active_session_cursor"].is_null());
        crate::kill_session(Extension(ctx.clone()), Path(id.parse().unwrap())).await.unwrap();

        // Seed the persisted pointer exactly as a pre-home installation would.
        let legacy = crate::hosted_sessions::create_dispatched_session(ctx.clone(), json!({
            "title":"PA", "cwd":dir.path(), "backend_key":"pa-fixture", "runtime":"headless",
        })).await.unwrap()["id"].as_u64().unwrap();
        {
            let (revision, mut saved) = load(&hub.store).unwrap();
            saved.pa_main_session_id = Some(legacy.to_string());
            saved.pa_session_marker.clone_from(&saved.pa_main_session_id);
            saved.awaiting_rotated_turn = false;
            save(&hub.store, revision, &saved).unwrap();
        }
        let mut projected = [json!({"local_id":legacy,"dto":{"id":legacy}})];
        super::super::session_visibility::project_ctx_sessions(&ctx, &mut projected);
        assert_eq!(projected[0]["dto"]["pa_main"], true);
        hub.ext.store.set_state(CONTACTS, &json!([{
            "dispatch_id":"task","bot_id":"worker","bot_name":"worker","device_id":"pa-test",
            "mode":"task","summary":"pending","status":"in_progress","updated_at_ms":crate::now_ms()
        }])).unwrap();
        let mut migrated = None;
        for turn in 0..3 {
            if turn == 1 { hub.ext.store.set_state(CONTACTS, &json!([])).unwrap(); }
            let current = migrated.unwrap_or(legacy);
            ctx.sessions.lock().get_mut(&current).unwrap().state.status = crate::CoreStatus::Idle;
            let input = serde_json::from_value(json!({
                "text":"upgrade", "client_msg_id":format!("upgrade-{turn}")
            })).unwrap();
            let (_, Json(receipt)) = message(Extension(ctx.clone()), Json(input)).await.unwrap();
            let next = receipt["session"]["id"].as_u64().unwrap();
            if turn == 0 {
                assert_eq!(next, legacy);
            } else {
                assert_ne!(next, legacy);
                assert_eq!(*migrated.get_or_insert(next), next);
                assert_eq!(ctx.sessions.lock()[&next].cwd, dir.path().canonicalize().unwrap().join("pa"));
            }
        }
        assert_eq!(ctx.sessions.lock()[&legacy].cwd, dir.path());
        for key in [legacy, migrated.unwrap()] {
            crate::kill_session(Extension(ctx.clone()), Path(key)).await.unwrap();
        }
    }

    #[tokio::test]
    async fn usage_ledger_tokens_reach_eval_ledger_on_published_turn_end() {
        use std::io::Write;
        let _guard = crate::usage_ledger::USAGE_DIR_TEST_LOCK.lock().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let usage_dir = dir.path().join("usage");
        std::fs::create_dir_all(&usage_dir).unwrap();
        let previous = std::env::var_os("KODE_USAGE_DIR");
        std::env::set_var("KODE_USAGE_DIR", &usage_dir);
        let mut file = std::fs::File::create(usage_dir.join("dsh.jsonl")).unwrap();
        writeln!(file, "{}", json!({
            "session_id":"dsh-session-1","local_id":7,"generation_id":"generation-1",
            "timestamp":crate::now_ms(),"input_tokens":120,"output_tokens":40,
            "cached_tokens":30,"total_tokens":160,
        })).unwrap();
        drop(file);

        let ctx = crate::build_test_ctx(Default::default(), "pa-ledger-test".into());
        let hub = Hub::open(
            super::super::Config {
                node_id: "pa-ledger-test".into(),
                database: dir.path().join("pa.sqlite"),
                peers: vec![],
            },
            &ctx,
        ).unwrap();
        let publication: crate::runtime::Publication = serde_json::from_value(json!({
            "runtime":"dsh","boot_id":"pa-ledger-boot","sessions":[{"session_id":"dsh:1:1","dto":{
                "runtime":"dsh","runtime_backend_key":"dsh:builtin-claude","title":"Partner",
                "status":"idle","cwd":dir.path(),"session_uuid":"dsh-session-1",
                "runtime_session_id":"dsh:1:1","bot_id":"bot_builder",
                "native_process_id":std::process::id()
            }}]
        })).unwrap();
        let id = ctx.runtimes.publish(&ctx, publication).unwrap()["sessions"][0]["id"].as_u64().unwrap();
        observe(&hub, &ctx);
        ctx.bus.emit(serde_json::from_value(json!({
            "session_id":id, "ts":crate::now_ms(), "type":"session.status",
            "payload":{"status":"idle"}
        })).unwrap());
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            loop {
                if load(&hub.store).unwrap().1.eval_ledger.iter()
                    .any(|entry| entry.session == "dsh-session-1" && entry.tokens > 0) { break; }
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
        }).await.unwrap();
        let entries = load(&hub.store).unwrap().1.eval_ledger;
        let entry = entries.iter().find(|entry| entry.session == "dsh-session-1").unwrap();
        assert_eq!((entry.input_tokens, entry.cached_tokens, entry.output_tokens), (120, 30, 40));
        assert_eq!(entry.tokens, 130, "effective tokens exclude cached input");
        assert_eq!(entry.bot_id, "bot_builder");
        // A bus generation may also arrive in the file before exit.
        let usage = json!({"input_tokens":11,"output_tokens":4});
        ctx.bus.emit(crate::EventEnvelope::new(id, "message", json!({
            "role":"assistant", "generation_id":"generation-2", "usage":usage
        })));
        ctx.bus.emit(crate::EventEnvelope::new(id, "session.status", json!({"status":"idle"})));
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            while load(&hub.store).unwrap().1.eval_ledger.len() < 2 {
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        }).await.unwrap();
        let mut file = std::fs::OpenOptions::new().append(true).open(usage_dir.join("dsh.jsonl")).unwrap();
        writeln!(file, "{}", json!({"session_id":"dsh-session-1","generation_id":"generation-2",
            "timestamp":crate::now_ms(),"input_tokens":11,"output_tokens":4})).unwrap();
        drop(file);
        // A replay cannot bill the same generation twice.
        ctx.bus.emit(serde_json::from_value(json!({
            "session_id":id, "ts":crate::now_ms(), "type":"session.exited", "payload":{}
        })).unwrap());
        tokio::time::sleep(std::time::Duration::from_millis(80)).await;
        assert_eq!(load(&hub.store).unwrap().1.eval_ledger.iter()
            .filter(|entry| entry.session == "dsh-session-1").count(), 2);
        match previous {
            Some(value) => std::env::set_var("KODE_USAGE_DIR", value),
            None => std::env::remove_var("KODE_USAGE_DIR"),
        }
    }

    #[tokio::test]
    async fn pa_dod_is_loaded_in_prompt_and_filtered_for_dispatch() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(crate::Config::default(), "pa-dod-test".into());
        let hub = Hub::open(
            super::super::Config {
                node_id: "pa-dod-test".into(),
                database: dir.path().join("pa.sqlite"),
                peers: vec![],
            },
            &ctx,
        ).unwrap();
        let (_, mut state) = load(&hub.store).unwrap();
        state.profile.dod_rules.push(PaDodRule {
            meta: None,
            id: "rust".into(), task_type: "rust".into(), rule: "Old Rust rule".into(),
        });
        save(&hub.store, 0, &state).unwrap();
        hub.store.save_document("pa-dod", 0, json!([
            {"id":"rust","task_type":"rust","rule":"Run crate tests"},
            {"id":"ui","task_type":"ui","rule":"Capture host screenshots"}
        ])).unwrap();
        let prompt = compile_pa_system_prompt(&ctx, &state.profile).await;
        assert!(prompt.contains("Run crate tests"));
        assert!(!prompt.contains("Old Rust rule"));
        assert!(prompt.contains("设备与伙伴花名册"), "roster is core, never truncated");
        assert_eq!(prompt.matches("Run crate tests").count(), 1, "policy brief must not be appended twice");
        let brief = preference_brief(&hub, Some("rust")).unwrap();
        assert!(brief.contains("Run crate tests"));
        assert!(!brief.contains("Capture host screenshots"));
    }

    #[test]
    fn prompt_sections_keep_core_and_respect_budgets() {
        let core = format!("{}\nAGENT.md\nSOP.md\n设备与伙伴花名册\n{}", "铁律", "P".repeat(400));
        let privacy = "X".repeat(200);
        let proposals = "Y".repeat(200);
        let optional = [("隐私范围", privacy.as_str(), 450), ("待拍板提案", proposals.as_str(), 450)];
        let full = compose_prompt(&core, &optional, 6000);
        assert!(full.starts_with(&core), "chief rules, SOP and roster are never cut");
        assert!(full.contains("隐私范围\nXXXX"));
        assert!(full.contains("待拍板提案\nYYYY"));

        let tight = compose_prompt(&core, &optional, core.chars().count() + 20);
        assert!(tight.starts_with(&core));
        assert!(tight.contains("隐私范围"));
        assert!(!tight.contains("待拍板提案"), "lower-priority sections are dropped as a whole");
        assert!(tight.chars().count() <= core.chars().count() + 20);

        let no_room = compose_prompt(&core, &optional, core.chars().count());
        assert_eq!(no_room, core);
        // Even a core over the budget survives: the roster must stay complete.
        assert_eq!(compose_prompt(&core, &optional, 10), core);
    }

    #[test]
    fn private_scopes_match_session_and_workspace_before_distillation() {
        let mut profile = PaCognitiveProfile::default();
        let workspace = tempfile::tempdir().unwrap();
        let normal = tempfile::tempdir().unwrap();
        let workspace = workspace.path().to_str().unwrap();
        let normal = normal.path().to_str().unwrap();
        profile.private_scopes.push(PaPrivateScope {
            scope_kind: PaPrivateScopeKind::Session,
            scope_id: "runtime-42".into(),
            pa_private: true,
        });
        profile.private_scopes.push(PaPrivateScope {
            scope_kind: PaPrivateScopeKind::Workspace,
            scope_id: workspace.into(),
            pa_private: true,
        });
        assert!(private(&profile, "session", "runtime-42", normal));
        assert!(private(&profile, "session", "runtime-43", workspace));
        assert!(!private(&profile, "session", "runtime-43", normal));
    }
}

#[derive(Deserialize)]
pub(crate) struct ProposalQuery {
    status: Option<String>,
}

pub(crate) async fn proposals(
    Extension(ctx): Extension<Arc<Ctx>>,
    axum::extract::Query(query): axum::extract::Query<ProposalQuery>,
) -> Result<Json<Value>, super::ext::Error> {
    let local = LocalStore::open(&ctx).map_err(ext_storage_error)?;
    let pending = match query.status.as_deref() {
        None | Some("pending") => true,
        Some("all") => false,
        Some(_) => {
            return Err(super::ext::Error(
                StatusCode::BAD_REQUEST,
                "Unknown proposal status".into(),
            ))
        }
    };
    let mut proposals = match &local.hub {
        Some(hub) => super::ext::pa_proposals(hub, false)?,
        None => Vec::new(),
    };
    #[derive(Deserialize)]
    struct RemoteProposals {
        proposals: Vec<kode_relay_protocol::PaGlobalProposal>,
    }
    let resource = if pending {
        "proposals?status=pending"
    } else {
        "proposals?status=all"
    };
    if let Some((_, remote)) =
        crate::cloud_sync::CloudSyncManager::pa_view::<RemoteProposals>(&ctx, resource).await
    {
        for proposal in remote.proposals {
            if !proposals.iter().any(|local| local.id == proposal.id) {
                proposals.push(proposal);
            }
        }
    }
    if pending {
        proposals.retain(|proposal| proposal.status == "pending");
    }
    Ok(Json(
        json!({"total": proposals.len(), "proposals": proposals}),
    ))
}

pub(crate) fn team_proposals(ctx: &Ctx, pending: bool) -> Result<Value, super::ext::Error> {
    let local = LocalStore::open(ctx).map_err(ext_storage_error)?;
    let proposals = match local.hub {
        Some(hub) => super::ext::pa_proposals(&hub, pending)?,
        None => Vec::new(),
    };
    Ok(json!({"proposals":proposals}))
}

#[derive(Deserialize, Serialize)]
pub(crate) struct ReviewInput {
    action: String,
    expected_version: Option<i64>,
}

pub(crate) async fn review(
    Extension(ctx): Extension<Arc<Ctx>>,
    Path(id): Path<String>,
    Json(input): Json<ReviewInput>,
) -> Result<Json<Value>, super::ext::Error> {
    match review_local(&ctx, &id, &input).await {
        Err(error) if error.0 == StatusCode::NOT_FOUND && super::valid_id(&id) => {
            match crate::cloud_sync::CloudSyncManager::review_pa_proposal(&ctx, &id, json!(input)).await {
                Some(Ok(value)) => Ok(Json(value)),
                Some(Err(status)) => Err(super::ext::Error(status, if status == StatusCode::CONFLICT {
                    "PA proposal changed".into()
                } else {
                    "Relay could not review the PA proposal".into()
                })),
                None => Err(error),
            }
        }
        Ok(result) => {
            super::ext::flush_pa_proposals(&ctx).await;
            Ok(result)
        }
        Err(error) => Err(error),
    }
}

pub(crate) async fn review_local(
    ctx: &Arc<Ctx>, id: &str, input: &ReviewInput,
) -> Result<Json<Value>, super::ext::Error> {
    let local = LocalStore::open(ctx).map_err(ext_storage_error)?;
    let hub = local.hub.as_ref().ok_or_else(|| {
        super::ext::Error(StatusCode::NOT_FOUND, "Local proposal not found".into())
    })?;
    let proposal = super::ext::pa_review(hub, id, &input.action, input.expected_version)?;
    if input.action == "discuss_with_pa" {
        let proposed = PaInboxMessage {
            attachments: vec![],
            mode: None,
            message_id: uuid::Uuid::new_v4().to_string(),
            client_msg_id: uuid::Uuid::new_v4().to_string(),
            text: format!("Discuss proposal {id}. Evidence: {}", proposal.evidence),
            context_proposal_id: Some(id.into()),
            target_device_id: None,
            backend_key: None,
            model: None,
            reasoning_effort: None,
        };
        let discuss_message_id = enqueue(&local.store, proposed.clone())
            .await
            .map_err(ext_storage_error)?;
        let receipt = dispatch(ctx, hub, &proposed).await.map_err(ext_storage_error)?;
        return Ok(Json(json!({
            "proposal": proposal,
            "discuss_message_id": discuss_message_id,
            "session_id": receipt["id"],
        })));
    }
    super::ext::queue_reviewed_pa_proposal(ctx, hub, &proposal)?;
    crate::cloud_sync::CloudSyncManager::notify_pa_changed(ctx);
    Ok(Json(json!({"proposal": proposal})))
}

fn ext_storage_error(_: ApiError) -> super::ext::Error {
    super::ext::Error(
        StatusCode::SERVICE_UNAVAILABLE,
        "PA storage is unavailable".into(),
    )
}

pub(crate) type ActivityBatch = (
    Vec<kode_relay_protocol::PaEpisode>,
    Vec<kode_relay_protocol::PaActiveThread>,
);

pub(crate) async fn refresh_cloud_profile(ctx: &Ctx) {
    if let Ok(local) = LocalStore::open(ctx) {
        if let Err(error) = sync_profile(ctx, &local.store).await {
            tracing::warn!(?error, "PA profile synchronization failed");
        }
    }
}

pub(crate) async fn activity_batch(_ctx:&Ctx)->Option<ActivityBatch>{None}

#[cfg(test)]
mod profile_delta_tests {
    use super::*;


    #[test]
    fn confirms_only_acknowledged_dsh_context() {
        assert!(!prompt_confirmed(&json!({"runtime":"dsh"})));
        assert!(prompt_confirmed(&json!({"runtime":"dsh","system_prompt_applied":true})));
    }

    #[test]
    fn emits_changed_rules_once() {
        let dir = tempfile::tempdir().unwrap();
        let store = super::super::store::Store::open(&dir.path().join("delta.sqlite"), "delta-test").unwrap();
        let mut profile = PaCognitiveProfile::default();
        let before = PaProfilePromptSlice::capture(&profile, &store);
        profile.private_scopes.push(PaPrivateScope{scope_id:"test".into(),scope_kind:kode_relay_protocol::PaPrivateScopeKind::Session,pa_private:true});
        let after = PaProfilePromptSlice::capture(&profile, &store);
        let delta = after.delta(&before, 2).unwrap();
        assert!(delta.contains("<pa-profile-delta version=\"2\">"));
        assert!(delta.contains("private_scopes"));
        assert!(after.delta(&after, 3).is_none());
    }
}

pub(super) fn reflection_profile(hub: &Hub) -> Option<PaCognitiveProfile> {
    Some(load(&hub.store).ok()?.1.profile)
}

#[cfg(test)]
mod alter_ego_tests;

pub(super) fn git_profile(hub: &Hub) -> super::pa_home::Result<PaCognitiveProfile> {
    Ok(load(&hub.store).map_err(ext_storage_error)?.1.profile)
}
pub(super) fn restore_git_profile(
    hub: &Hub,
    p: PaCognitiveProfile,
) -> super::pa_home::Result<()> {
    let (revision, mut state) = load(&hub.store).map_err(ext_storage_error)?;
    if git_profile(hub)? == p {
        return Ok(());
    }
    let mut local = state.profile;
    local.version = p.version;
    local.private_scopes = p.private_scopes.clone();
    merge_profile(&mut local, p, &hub.store.node_id, &hub.store.node_id);
    state.profile = local;
    state.dirty_profile_ops.clear();
    state.dirty_profile_ops.push_back(ProfileInput {
            replace_dod: false,
        expected_version: Some(state.relay_profile_version.unwrap_or(0)),
        taste_meta: None,
            taste_slots: None,
        dod_rules: None,
        private_scopes: Some(state.profile.private_scopes.clone()),
    });
    save(&hub.store, revision, &state).map_err(ext_storage_error)?;
    if let Some(ctx) = hub.ctx.upgrade() {
        crate::cloud_sync::CloudSyncManager::notify_pa_changed(&ctx);
    }
    Ok(())
}

pub(super) fn recovery_snapshot(
    ctx: &Ctx,
    hub: &Hub,
    account: &[String; 3],
) -> super::pa_home::Result<Value> {
    let (_, state) = load(&hub.store).map_err(ext_storage_error)?;
    if state
        .relay_profile_account
        .as_ref()
        .is_some_and(|a| a != account)
    {
        return Err(super::pa_home::bad("PA belongs to another account"));
    }
    let mut profile = git_profile(hub)?;
    // Pending operations are replayed through their existing CAS outbox.
    profile.version = state.relay_profile_version.unwrap_or_else(|| {
        if state.dirty_profile_ops.is_empty() {
            profile.version
        } else {
            0
        }
    });
    let proposals = super::ext::pa_proposals(hub, false)?;
    let revisions = super::ext::pa_revision_view(ctx, None, true)?;
    Ok(json!({"profile":profile,"proposals":proposals,"revisions":revisions["revisions"]}))
}

// Serialize with regular dispatch. A failed delivery leaves the previous slice
// intact so the next user turn retries the same delta.
pub(super) async fn deliver_git_delta(ctx: Arc<Ctx>, hub: Arc<Hub>) -> Result<(), ApiError> {
    let _dispatch = DISPATCH.lock().await;
    let (_, state) = load(&hub.store)?;
    let (Some(id), Some(previous)) = (state.pa_main_session_id, state.injected_profile_snapshot)
    else {
        return Ok(());
    };
    let mut current = PaProfilePromptSlice::capture(&state.profile, &hub.store);
    current.documents = super::pa_home::prompt(&hub);
    let Some(delta) = current.delta(&previous, state.profile.version) else {
        return Ok(());
    };
    crate::hosted_sessions::post_input_route(
        Extension(ctx),
        Path(id.clone()),
        Json(crate::InputReq {
            attachments: vec![],
            text: Some(delta),
            bytes_b64: None,
            mode: None,
        }),
    )
    .await?;
    let _writes = WRITES.lock().await;
    let (rev, mut latest) = load(&hub.store)?;
    if latest.pa_main_session_id.as_ref() == Some(&id) {
        latest.injected_profile_version = state.profile.version;
        latest.injected_profile_snapshot = Some(current);
        save(&hub.store, rev, &latest)?;
    }
    Ok(())
}


// Only the relay envelope retains the legacy fields. Omit them from durable PA state.
pub(super) mod runtime_profile {
    use super::*;
    pub(in crate::messaging) fn strip(v:&mut Value){
        if let Some(o)=v.as_object_mut(){
            for k in ["taste_slots","taste_meta","dod_rules","episodes","active_threads"]{o.remove(k);}
        }
    }
    pub fn serialize<S:serde::Serializer>(p:&PaCognitiveProfile,s:S)->Result<S::Ok,S::Error>{
        let mut v=json!(p);strip(&mut v);v.serialize(s)
    }
    pub fn deserialize<'de,D:serde::Deserializer<'de>>(d:D)->Result<PaCognitiveProfile,D::Error>{
        let mut v=Value::deserialize(d)?;strip(&mut v);let mut base=json!(PaCognitiveProfile::default());if let Some(obj)=v.as_object(){base.as_object_mut().unwrap().extend(obj.clone());}serde_json::from_value(base).map_err(serde::de::Error::custom)
    }
}

#[cfg(test)]
mod dsh_usage_tests {
    use super::*;

    #[test]
    fn dsh_usage_accumulates_one_turn_and_excludes_cached_input() {
        let mut usage = DshUsage::default();
        usage.add(&json!({"input_tokens":15,"output_tokens":6,"cached_tokens":5}));
        usage.add(&json!({"input_tokens":10,"output_tokens":4,"cached_tokens":2}));
        let tokens = usage.tokens().unwrap();
        assert_eq!((tokens.input, tokens.output, tokens.cached), (25, 10, 7));
        assert_eq!(effective_tokens(&tokens), 28);
        assert!(DshUsage::default().tokens().is_none(), "an idle tick is not a turn");
    }

    #[tokio::test]
    async fn published_dsh_identity_requires_a_runtime_snapshot() {
        let tmp = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "dsh-usage".into());
        ctx.runtimes.open(&tmp.path().join("runtime.sqlite")).unwrap();
        assert_eq!(published_identity(&ctx, 1), None);
        let publication: crate::runtime::Publication = serde_json::from_value(json!({
            "runtime":"dsh","boot_id":"dsh-test",
            "sessions":[{"session_id":"dsh:partner-1","dto":{
                "title":"Partner","backend_key":"claude","status":"idle",
                "cwd":tmp.path().to_string_lossy(),"session_uuid":"dsh:partner-1"
            }}]
        })).unwrap();
        let created = ctx.runtimes.publish(&ctx, publication).unwrap();
        let id = created["sessions"][0]["id"].as_u64().unwrap();
        let (session, workspace) = published_identity(&ctx, id).unwrap();
        assert_eq!(session, "dsh:partner-1");
        assert_eq!(workspace, tmp.path().to_string_lossy());
        let event = crate::EventEnvelope::new(id, "session.status", json!({"status":"idle"}));
        assert!(dsh_turn_finished(&event));
        assert!(!dsh_turn_finished(&crate::EventEnvelope::new(id, "session.status", json!({"status":"busy"}))));
    }
}
