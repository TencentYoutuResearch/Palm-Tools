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

mod contact_deadline;
use contact_deadline::active_contact;
pub(super) mod experience;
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
        contact_deadline::start_contact_deadline(hub, ctx, &contacts[0]);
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
            contact_deadline::cancel_contact_deadline(hub, &contact.dispatch_id);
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
    if !active_contact(contact) {
        contact_deadline::cancel_contact_deadline(hub, id);
    }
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


mod device;
pub(crate) use device::*;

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
        device::project_task_runtime(hub, &mut result);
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

mod runtime_dispatch;
pub(crate) use runtime_dispatch::*;

mod profile;
pub(crate) use profile::*;

pub(super) mod observation;
pub(in crate::messaging) use observation::*;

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
        let first = device::daily_usage(&hub).unwrap();
        assert_eq!(first["bot_builder"], 130);
        assert!(Arc::ptr_eq(&first, &device::daily_usage(&hub).unwrap()));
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
        assert_eq!(device::daily_usage(&hub).unwrap()["bot_builder"], 145);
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

mod proposals;
pub(crate) use proposals::*;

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
