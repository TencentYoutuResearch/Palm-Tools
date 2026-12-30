//! Authenticated PA account state.

use axum::{extract::State, http::HeaderMap, Json};
use kode_relay_protocol::GlobalPaSnapshot;
use serde_json::{json, Value};

use crate::{now_ms, ApiError, RelayState};

pub(crate) async fn state(
    State(relay): State<RelayState>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    let caller = relay.authenticate(&headers).await?;
    let db = caller.state_db.as_ref().ok_or(ApiError::Unavailable)?;
    let tenant = caller.tenant.lock();
    let (mut pa_state, mut devices, proposals, pending_inbox_count) = db
        .read_pa_state(&caller.user_id, now_ms() as i64)
        .map_err(|error| {
            tracing::warn!(%error, "could not load PA state");
            ApiError::Unavailable
        })?;
    // The agent registers the PA snapshot and persists its mapped cursor.
    // Only expose a cursor the current primary can route.
    pa_state.active_session_cursor = pa_state.active_session_cursor.take().filter(|cursor| {
        pa_state.primary_device_id.as_ref().and_then(|id| tenant.devices.get(id))
            .zip(cursor.parse().ok())
            .is_some_and(|(device, id)| device.sessions.live(id).is_some())
    });
    for summary in &mut devices {
        refresh_device(summary, tenant.devices.get(&summary.device_id));
    }
    for summary in &mut devices {
        for contact in &mut summary.active_contacts {
            let target = tenant.devices.iter().find(|(id, device)| {
                device.messaging_node_id.as_deref() == Some(&contact.device_id)
                    || id.as_str() == contact.device_id
            }).or_else(|| {
                // The reporting device can publish its roster before its peer link connects.
                summary.partners.iter().any(|partner| {
                    partner.messaging_node_id.as_deref() == Some(&contact.device_id)
                }).then(|| tenant.devices.get_key_value(&summary.device_id)).flatten()
            });
            if let Some((device_id, device)) = target {
                contact.device_id.clone_from(device_id);
                if let Some(session) = contact.messaging_session_id.as_deref() {
                    contact.target_session_id = device.sessions.messaging_session_cloud_id(session);
                    if contact.target_session_id.is_none() && contact.status == "in_progress"
                        && device.sessions.messaging_session_exited(session)
                    {
                        contact.status = "completed".into();
                    }
                }
            }
        }
        summary.partner_tasks.retain(|task| !summary.active_contacts.iter()
            .any(|contact| contact.status == "completed" && Some(&contact.dispatch_id) == task.task_id.as_ref()));
        for task in &mut summary.partner_tasks {
            if let Some(contact) = summary.active_contacts.iter()
                .find(|contact| Some(&contact.dispatch_id) == task.task_id.as_ref())
            {
                task.session_id.clone_from(&contact.target_session_id);
                task.device_id = Some(contact.device_id.clone());
            } else if let Some(device) = tenant.devices.get(&summary.device_id) {
                task.device_id = Some(summary.device_id.clone());
                task.session_id = task.messaging_session_id.as_deref()
                    .and_then(|session| device.sessions.messaging_session_cloud_id(session))
                    .or_else(|| task.session_id.as_deref().and_then(|id| id.parse().ok())
                        .filter(|id| device.sessions.live(*id).is_some()).map(|id| id.to_string()));
            }
        }
    }
    let pending_proposals_count = proposals.len();
    let mut snapshot = GlobalPaSnapshot {
        devices: devices.clone(),
        pending_proposals: proposals,
    };
    snapshot.trim_to_budget();
    let mut out=json!({
        "pa_state": pa_state,
        "snapshot": snapshot,
        "devices": devices,
        "pending_inbox_count": pending_inbox_count,
        "pending_proposals_count": pending_proposals_count,
    });
    let config=db.pa_document(&caller.user_id,"config",None).map_err(storage_error)?.unwrap_or_else(||json!({"name":"Kira","sop_rules_count":0}));
    for k in ["name","avatar","avatar_image","background_image","background_display","sop_rules_count"]{
        out[k]=config[k].clone();
        out["pa_state"][k]=config[k].clone();
    }
    Ok(Json(out))
}

pub(crate) async fn rotate(
    State(relay): State<RelayState>,
    headers: HeaderMap,
    payload: Option<Json<Value>>,
) -> Result<axum::response::Response, ApiError> {
    let caller = relay.authenticate(&headers).await?;
    let db = caller.state_db.as_ref().ok_or(ApiError::Unavailable)?;
    let (state, _, _, _) = db.read_pa_state(&caller.user_id, now_ms() as i64)
        .map_err(storage_error)?;
    let device_id = state.primary_device_id
        .ok_or_else(|| ApiError::Conflict("PA desktop is offline".into()))?;
    let reply = crate::setup::request(
        &relay, &caller, &device_id, "pa.threads.rotate",
        payload.map_or_else(|| json!({}), |Json(value)| value),
    ).await?;
    Ok(crate::setup::response(reply))
}

pub(crate) async fn runtime(
    State(relay): State<RelayState>,
    headers: HeaderMap,
    Json(config): Json<kode_relay_protocol::PaRuntimeConfig>,
) -> Result<Json<Value>, ApiError> {
    let caller = relay.authenticate(&headers).await?;
    let config = config.normalized()
        .ok_or_else(|| ApiError::BadRequest("backend_key, model or reasoning_effort is required".into()))?;
    let db = caller.state_db.as_ref().ok_or(ApiError::Unavailable)?;
    let tenant = caller.tenant.lock();
    let (state, devices, proposals, _) = db.read_pa_state(&caller.user_id, now_ms() as i64)
        .map_err(storage_error)?;
    let rotated = state.active_session_cursor.is_some() && config.backend_key.as_ref()
        .is_some_and(|key| Some(key) != state.backend_key.as_ref());
    let update = db.set_pa_runtime(&caller.user_id, config).map_err(storage_error)?;
    if let Some(agent) = state.primary_device_id.as_ref()
        .and_then(|id| tenant.devices.get(id))
        .and_then(|device| device.agent.as_ref())
    {
        let mut snapshot = GlobalPaSnapshot { devices, pending_proposals: proposals };
        snapshot.trim_to_budget();
        let _ = agent.tx.send(kode_relay_protocol::ServerFrame::PaLeaseGranted {
            pa_epoch: state.pa_epoch,
            lease_expires_at_ms: state.lease_expires_at_ms,
            snapshot,
            pending_inbox: Vec::new(),
            runtime_update: Some(update.clone()),
        });
    }
    Ok(Json(json!({
        "backend_key": update.config.backend_key,
        "model": update.config.model,
        "reasoning_effort": update.config.reasoning_effort,
        "session_id": state.active_session_cursor.filter(|_| !rotated),
        "rotated": rotated,
    })))
}

use crate::persistence::pa::{ProfilePatch, ProfileUpdate};
use axum::extract::Path;
use kode_relay_protocol::PaCognitiveProfile;

pub(crate) async fn profile(
    State(relay): State<RelayState>,
    headers: HeaderMap,
) -> Result<Json<PaCognitiveProfile>, ApiError> {
    let caller = relay.authenticate(&headers).await?;
    let db = caller.state_db.as_ref().ok_or(ApiError::Unavailable)?;
    db.read_pa_profile(&caller.user_id)
        .map(Json)
        .map_err(storage_error)
}

pub(crate) async fn update_profile(
    State(relay): State<RelayState>,
    headers: HeaderMap,
    Json(patch): Json<ProfilePatch>,
) -> Result<Json<PaCognitiveProfile>, ApiError> {
    let caller = relay.authenticate(&headers).await?;
    let db = caller.state_db.as_ref().ok_or(ApiError::Unavailable)?;
    match db
        .update_pa_profile(&caller.user_id, now_ms() as i64, patch)
        .map_err(storage_error)?
    {
        ProfileUpdate::Saved(profile) => Ok(Json(profile)),
        ProfileUpdate::Conflict => Err(ApiError::Conflict("PA profile version changed".into())),
        ProfileUpdate::Invalid(message) => Err(ApiError::BadRequest(message.into())),
    }
}

pub(crate) async fn delete_episode(
    State(relay): State<RelayState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    delete_episodes_for(&relay, &headers, Some(&id)).await
}

pub(crate) async fn delete_episodes(
    State(relay): State<RelayState>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    delete_episodes_for(&relay, &headers, None).await
}

async fn delete_episodes_for(
    relay: &RelayState,
    headers: &HeaderMap,
    id: Option<&str>,
) -> Result<Json<Value>, ApiError> {
    let caller = relay.authenticate(headers).await?;
    let db = caller.state_db.as_ref().ok_or(ApiError::Unavailable)?;
    let deleted = db
        .delete_pa_episodes(&caller.user_id, id, now_ms() as i64)
        .map_err(storage_error)?;
    Ok(Json(json!({ "deleted": deleted })))
}

fn storage_error(error: anyhow::Error) -> ApiError {
    tracing::warn!(%error, "PA storage operation failed");
    ApiError::Unavailable
}

#[derive(serde::Deserialize)]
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
    State(relay): State<RelayState>,
    headers: HeaderMap,
    Json(request): Json<MessageRequest>,
) -> Result<(axum::http::StatusCode, Json<Value>), ApiError> {
    let caller = relay.authenticate(&headers).await?;
    let (code, Json(mut body)) = send_message(&caller, request, relay.timings().viewer_lease)?;
    if code == axum::http::StatusCode::OK && body["session_id"].is_null() {
        body["session_id"] = json!(wait_for_session(&caller, &body).await);
    }
    Ok((code, Json(body)))
}

pub(crate) static ACK: tokio::sync::Notify = tokio::sync::Notify::const_new();
async fn wait_for_session(caller: &crate::Caller, receipt: &Value) -> Option<String> {
    let db = caller.state_db.as_ref()?;
    let message = receipt["message_id"].as_str()?;
    let device = receipt["primary_device_id"].as_str()?;
    let epoch = receipt["pa_epoch"].as_u64()?;
    tokio::time::timeout(std::time::Duration::from_millis(2500), async {
        loop {
            let notified = ACK.notified();
            match db.acknowledged_pa_session(&caller.user_id, message, device, epoch) {
                Ok(Some(id)) => return Some(id),
                Ok(None) => notified.await,
                Err(error) => {
                    tracing::warn!(%error, "failed to read PA acknowledgement");
                    return None;
                }
            }
        }
    })
    .await
    .ok()
    .flatten()
}

fn send_message(
    caller: &crate::Caller,
    request: MessageRequest,
    viewer_lease: std::time::Duration,
) -> Result<(axum::http::StatusCode, Json<Value>), ApiError> {
    use axum::http::StatusCode;
    use kode_relay_protocol::{PaInboxMessage, ServerFrame};

    if (request.text.trim().is_empty() && request.attachments.is_empty())
        || request.text.len() > crate::MAX_TEXT_BYTES
        || request.client_msg_id.trim().is_empty()
        || request.client_msg_id.len() > 200
    {
        return Err(ApiError::BadRequest(
            "invalid PA text or client message id".into(),
        ));
    }
    let db = caller.state_db.as_ref().ok_or(ApiError::Unavailable)?;
    let mut tenant = caller.tenant.lock();
    if let Some(id) = &request.target_device_id {
        if !tenant.devices.contains_key(id) {
            return Err(ApiError::NotFound("unknown device".into()));
        }
    }
    let now = now_ms() as i64;
    kode_relay_protocol::InputMode::parse(request.mode.as_deref()).map_err(ApiError::BadRequest)?;
    if !request.attachments.is_empty() {
        let (state, _, _, _) = db.read_pa_state(&caller.user_id, now).map_err(storage_error)?;
        let online = state.primary_device_id.as_ref().is_some_and(|id| {
            request.target_device_id.as_ref().is_none_or(|target| target == id)
                && tenant.devices.get(id).is_some_and(|device| device.agent.is_some())
        });
        if !online { return Err(ApiError::BadRequest("pa_attachments_offline".into())); }
    }
    let desired = PaInboxMessage {
        attachments: request.attachments,
        mode: request.mode,
        message_id: uuid::Uuid::new_v4().to_string(),
        client_msg_id: request.client_msg_id,
        text: request.text,
        context_proposal_id: request.context_proposal_id,
        target_device_id: request.target_device_id,
        backend_key: request.backend_key,
        model: request.model,
        reasoning_effort: request.reasoning_effort,
    };
    let (stored, consumed) = db
        .queue_pa_message(&caller.user_id, &desired, now)
        .map_err(storage_error)?;
    if stored.client_msg_id == desired.client_msg_id
        && (stored.attachments != desired.attachments || stored.text != desired.text || stored.mode != desired.mode
            || stored.target_device_id != desired.target_device_id
            || stored.context_proposal_id != desired.context_proposal_id
            || stored.backend_key != desired.backend_key
            || stored.model != desired.model
            || stored.reasoning_effort != desired.reasoning_effort)
    {
        return Err(ApiError::Conflict(
            "PA client message id was already used".into(),
        ));
    }

    let (state, devices, proposals, _) = db
        .read_pa_state(&caller.user_id, now)
        .map_err(storage_error)?;
    let device = state.primary_device_id.as_ref().and_then(|id| {
        if stored
            .target_device_id
            .as_ref()
            .is_some_and(|target| target != id)
        {
            return None;
        }
        tenant.devices.get_mut(id)
    });
    let runtime_update = db.pending_pa_runtime(&caller.user_id).map_err(storage_error)?;
    let mut session_id = None;
    let agent = device.and_then(|device| {
        session_id = state.active_session_cursor.filter(|id| {
            if !consumed && (stored.backend_key.is_some() || runtime_update.is_some()) {
                return false;
            }
            id.parse().ok().is_some_and(|id| device.sessions.live(id).is_some())
        });
        if device.agent.is_some() {
            device.lease_until_ms = device.lease_until_ms.max(now as u64 + viewer_lease.as_millis() as u64);
            device.apply_stream_gate(now as u64);
        }
        device.agent.as_ref()
    });
    let dispatched = consumed
        || agent.is_some_and(|agent| {
            let mut snapshot = GlobalPaSnapshot {
                devices,
                pending_proposals: proposals,
            };
            snapshot.trim_to_budget();
            agent
                .tx
                .send(ServerFrame::PaLeaseGranted {
                    pa_epoch: state.pa_epoch,
                    lease_expires_at_ms: state.lease_expires_at_ms,
                    snapshot,
                    pending_inbox: vec![stored.clone()],
                    runtime_update,
                })
                .is_ok()
        });
    let (code, status) = if dispatched {
        (StatusCode::OK, "dispatched")
    } else {
        (StatusCode::ACCEPTED, "queued_offline")
    };
    Ok((
        code,
        Json(json!({
            "message_id": stored.message_id,
            "status": status,
            "primary_device_id": state.primary_device_id,
            "pa_epoch": state.pa_epoch,
            "session_id": if dispatched { session_id } else { None },
        })),
    ))
}

#[derive(serde::Deserialize)]
pub(crate) struct ProposalQuery {
    status: Option<String>,
}

pub(crate) async fn proposals(
    State(relay): State<RelayState>,
    headers: HeaderMap,
    axum::extract::Query(query): axum::extract::Query<ProposalQuery>,
) -> Result<Json<Value>, ApiError> {
    let caller = relay.authenticate(&headers).await?;
    let db = caller.state_db.as_ref().ok_or(ApiError::Unavailable)?;
    let pending = match query.status.as_deref() {
        None | Some("pending") => true,
        Some("all") => false,
        Some(_) => return Err(ApiError::BadRequest("status must be pending or all".into())),
    };
    // Keep reviewed relay rows in the deduplication set so a lagging host
    // cannot resurface them in the pending view.
    let mut proposals = db.list_pa_proposals(&caller.user_id, false).map_err(storage_error)?;
    let devices = proposal_hosts(&caller)?;
    let responses = futures_util::future::join_all(devices.iter().map(|device_id| {
        crate::setup::request(&relay, &caller, device_id, "pa.team.proposals.list",
            json!({"pending":pending}))
    })).await;
    for response in responses {
        if let Ok((200, value)) = response {
            if let Ok(local) = serde_json::from_value::<Vec<kode_relay_protocol::PaGlobalProposal>>(
                value["proposals"].clone(),
            ) {
                for proposal in local {
                    if !proposals.iter().any(|row| row.id == proposal.id) {
                        proposals.push(proposal);
                    }
                }
            }
        }
    }
    if pending {
        proposals.retain(|proposal| proposal.status == "pending");
    }
    Ok(Json(
        json!({ "total": proposals.len(), "proposals": proposals }),
    ))
}

/// Called with the account's connection roster locked.
pub(crate) fn elect_online(
    db: &crate::persistence::StateDb,
    user: &str,
    tenant: &crate::tenant::Tenant,
    now: i64,
) -> anyhow::Result<()> {
    use kode_relay_protocol::{FEATURE_DEVICE_SUMMARY, FEATURE_PA_HOST};
    if !tenant.devices.values().any(|device| {
        device.agent.is_some() && device.capabilities.iter().any(|cap| cap == FEATURE_PA_HOST)
    }) {
        return Ok(());
    }
    let (state, mut summaries, _, _) = db.read_pa_state(user, now)?;
    if state.primary_device_id.is_some() {
        return Ok(());
    }
    summaries.sort_by(|a, b| a.device_id.cmp(&b.device_id));
    for mut summary in summaries {
        let Some(device) = tenant.devices.get(&summary.device_id) else {
            continue;
        };
        let Some(agent) = &device.agent else {
            continue;
        };
        if ![FEATURE_DEVICE_SUMMARY, FEATURE_PA_HOST]
            .iter()
            .all(|need| device.capabilities.iter().any(|cap| cap == need))
        {
            continue;
        }
        summary.online = true;
        if let Some(grant) = db.update_pa_summary(user, &summary, now, true)? {
            if agent.tx.send(grant).is_ok() {
                return Ok(());
            }
            db.expire_pa_lease(user, &summary.device_id, now)?;
        }
    }
    Ok(())
}

fn primary_for_partner_comms(caller: &crate::Caller) -> Result<Option<String>, ApiError> {
    let db = caller.state_db.as_ref().ok_or(ApiError::Unavailable)?;
    let (state, _, _, _) = db.read_pa_state(&caller.user_id, now_ms() as i64)
        .map_err(storage_error)?;
    Ok(state.primary_device_id.filter(|id| {
        caller.tenant.lock().devices.get(id).is_some_and(|device| {
            device.agent.is_some() && device.capabilities.iter()
                .any(|cap| cap == kode_relay_protocol::FEATURE_PA_PARTNER_COMMS)
        })
    }))
}

fn proposal_hosts(caller: &crate::Caller) -> Result<Vec<String>, ApiError> {
    let primary = primary_for_partner_comms(caller)?;
    let mut hosts = caller.tenant.lock().devices.iter().filter(|(_, device)| {
        device.agent.is_some() && device.capabilities.iter()
            .any(|cap| cap == kode_relay_protocol::FEATURE_PA_PARTNER_COMMS)
    }).map(|(id, _)| id.clone()).collect::<Vec<_>>();
    hosts.sort_by(|a, b| (Some(a) != primary.as_ref(), a).cmp(&(Some(b) != primary.as_ref(), b)));
    Ok(hosts)
}

pub(crate) async fn review(
    State(relay): State<RelayState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(request): Json<crate::persistence::pa::ReviewRequest>,
) -> Result<axum::response::Response, ApiError> {
    use axum::response::IntoResponse;
    use crate::persistence::pa::{ReviewAction, ReviewResult};

    let caller = relay.authenticate(&headers).await?;
    let db = caller.state_db.as_ref().ok_or(ApiError::Unavailable)?;
    let result = db
        .review_pa_proposal(&caller.user_id, &id, &request, now_ms() as i64)
        .map_err(storage_error)?;
    let (proposal, patch) = match result {
        ReviewResult::Saved(proposal, patch) => (proposal, patch),
        ReviewResult::Missing => {
            for device_id in proposal_hosts(&caller)? {
                match crate::setup::request(&relay, &caller, &device_id, "pa.team.proposals.review",
                    json!({"id":id,"review":request})).await
                {
                    Ok((404, _)) | Err(ApiError::NotFound(_)) => continue,
                    Ok(reply) => return Ok(crate::setup::response(reply)),
                    // A timeout is ambiguous. Avoid replaying a review on another host.
                    Err(error) => return Err(error),
                }
            }
            return Err(ApiError::NotFound("unknown PA proposal".into()));
        }

        ReviewResult::Conflict => return Err(ApiError::Conflict("PA proposal changed".into())),
        ReviewResult::Invalid(reason) => return Err(ApiError::BadRequest(reason.into())),
    };
    if request.action == ReviewAction::DiscussWithPa {
        let (code, Json(mut message)) = send_message(
            &caller,
            MessageRequest {
                attachments: vec![],
                mode: None,
                text: format!(
                    "Discuss proposal {}. Evidence: {}",
                    proposal.id, proposal.evidence
                ),
                client_msg_id: uuid::Uuid::new_v4().to_string(),
                context_proposal_id: Some(proposal.id.clone()),
                target_device_id: None,
                backend_key: None,
                model: None,
                reasoning_effort: None,
            },
            relay.timings().viewer_lease,
        )?;
        if code == axum::http::StatusCode::OK && message["session_id"].is_null() {
            message["session_id"] = json!(wait_for_session(&caller, &message).await);
        }
        return Ok(Json(json!({
            "proposal": proposal,
            "session_id": message["session_id"],
            "discuss_message_id": message["message_id"],
            "dispatched": message["status"] == "dispatched",
        })).into_response());
    }
    let config_sync_broadcast = broadcast_config(&caller, patch);
    Ok(Json(
        json!({ "proposal": proposal, "config_sync_broadcast": config_sync_broadcast }),
    ).into_response())
}

pub(crate) async fn revisions(
    State(relay): State<RelayState>,
    headers: HeaderMap,
) -> Result<axum::response::Response, ApiError> {
    let caller = relay.authenticate(&headers).await?;
    let db = caller.state_db.as_ref().ok_or(ApiError::Unavailable)?;
    let mut revisions = db.list_pa_revisions(&caller.user_id).map_err(storage_error)?;
    if let Some(device_id) = primary_for_partner_comms(&caller)? {
        if let Ok((200, value)) = crate::setup::request(
            &relay, &caller, &device_id, "pa.revisions.list", json!({}),
        ).await {
            if let Ok(local) = serde_json::from_value::<Vec<kode_relay_protocol::PaRevisionRecord>>(
                value["revisions"].clone(),
            ) {
                for record in local {
                    revisions.retain(|previous| previous.revision_id != record.revision_id
                        && previous.proposal_id.as_deref() != Some(&record.revision_id));
                    revisions.push(record);
                }
            }
        }
    }
    revisions.sort_by_key(|record| (record.created_at_ms, record.version));
    Ok(axum::response::IntoResponse::into_response(Json(json!({"revisions": revisions}))))
}

pub(crate) async fn revert_revision(
    State(relay): State<RelayState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<axum::response::Response, ApiError> {
    let caller = relay.authenticate(&headers).await?;
    if id.starts_with("pa-dod:") || id.starts_with("delegation-roles:") {
        let db = caller.state_db.as_ref().ok_or(ApiError::Unavailable)?;
        let (record, patch) = db.revert_pa_config_revision(&caller.user_id, &id, now_ms() as i64)
            .map_err(|error| ApiError::Conflict(error.to_string()))?
            .ok_or_else(|| ApiError::NotFound("Unknown PA revision".into()))?;
        broadcast_config(&caller, patch);
        return Ok(axum::response::IntoResponse::into_response(Json(json!({"revision":record}))));
    }
    let device_id = primary_for_partner_comms(&caller)?.ok_or(ApiError::Unavailable)?;
    let reply = crate::setup::request(&relay, &caller, &device_id, "pa.revisions.revert", json!({"id":id})).await?;
    Ok(crate::setup::response(reply))
}

pub(crate) async fn sync_proposal(
    State(relay): State<RelayState>,
    headers: HeaderMap,
    Json(proposal): Json<kode_relay_protocol::PaGlobalProposal>,
) -> Result<Json<Value>, ApiError> {
    let caller = relay.authenticate(&headers).await?;
    if !proposal.id.starts_with("task-") || !kode_protocol::valid_id(&proposal.id) {
        return Err(ApiError::BadRequest("Invalid local proposal ID".into()));
    }
    let db = caller.state_db.as_ref().ok_or(ApiError::Unavailable)?;
    if proposal.category == "pa_revision_summary" {
        let record = serde_json::from_value(proposal.payload)
            .map_err(|_| ApiError::BadRequest("Invalid PA revision summary".into()))?;
        db.sync_pa_revision_summary(&caller.user_id, record).map_err(storage_error)?;
        return Ok(Json(json!({"synced": true})));
    }
    let patch = db.sync_reviewed_pa_proposal(&caller.user_id, &proposal, now_ms() as i64)
        .map_err(|error| {
            tracing::warn!(%error, "Could not sync approved PA proposal");
            ApiError::BadRequest("Could not sync approved PA proposal".into())
        })?;
    Ok(Json(json!({"config_sync_broadcast": broadcast_config(&caller, patch)})))
}

fn broadcast_config(caller: &crate::Caller, patch: Option<kode_relay_protocol::PaConfigSyncPatch>) -> usize {
    use kode_relay_protocol::{ServerFrame, FEATURE_DEVICE_SUMMARY};
    patch.map_or(0, |patch| {
        caller
            .tenant
            .lock()
            .devices
            .values()
            .filter(|device| {
                device
                    .capabilities
                    .iter()
                    .any(|cap| cap == FEATURE_DEVICE_SUMMARY)
                    && device.agent.as_ref().is_some_and(|agent| {
                        agent
                            .tx
                            .send(ServerFrame::ConfigSync(patch.clone()))
                            .is_ok()
                    })
            })
            .count()
    })

}

pub(crate) async fn document_sync(
    State(relay): State<RelayState>,
    headers: HeaderMap,
    Json(input): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    let caller = relay.authenticate(&headers).await?;
    let db = caller.state_db.as_ref().ok_or(ApiError::Unavailable)?;
    let mut result = json!({});
    for path in [
        "config",
        "files/SOP.md",
        "files/AGENT.md",
        "files/MEMORY.md",
        "reflections","git",
    ] {
        if let Some(value) = input.get(path) {
            let valid = match path {
                "config" => value["reflection_enabled"].is_boolean() && value["reflection_cron"].is_string(),
                "git" => value["branch"].is_string() && value["auto_sync"].is_boolean(),
                "reflections" => value["items"].is_array(),
                _ => value["content"].as_str().is_some_and(|text| {
                    use sha2::Digest;
                    kode_relay_protocol::valid_pa_content(path.trim_start_matches("files/"),text) && value["sha256"] == format!("{:x}", sha2::Sha256::digest(text.as_bytes()))
                }),
            };
            if !valid || value["version"].as_i64().unwrap_or_default() <= 0
                || value.to_string().len() > 512000
            {
                return Err(ApiError::BadRequest("invalid document".into()));
            }
            result[path] = db
                .pa_document(&caller.user_id, path, Some(value))
                .map_err(storage_error)?
                .unwrap_or_default();
        }
    }
    Ok(Json(result))
}

pub(crate) async fn documents(
    State(relay): State<RelayState>,
    headers: HeaderMap,
    axum::extract::OriginalUri(uri): axum::extract::OriginalUri,
    method: axum::http::Method,
    body: Option<Json<Value>>,
) -> Result<axum::response::Response, ApiError> {
    let caller = relay.authenticate(&headers).await?;
    let path = uri.path().trim_start_matches("/api/v1/pa/");
    if let Some(name) = path.strip_prefix("files/") {
        if !matches!(name, "AGENT.md" | "SOP.md" | "MEMORY.md")
            || (method == axum::http::Method::PUT
                && !body.as_ref().is_some_and(|b| {
                    b.0["content"]
                        .as_str()
                        .is_some_and(|s| kode_relay_protocol::valid_pa_content(name, s))
                        && (b.0["expected_version"].is_number()
                            || b.0["expected_sha256"].is_string())
                }))
        {
            return Err(ApiError::BadRequest("invalid PA file".into()));
        }
    }
    if let Some(day) = path.strip_prefix("reflections/") {
        if !(day == "run" && method == axum::http::Method::POST) && !valid_day(day) {
            return Err(ApiError::BadRequest("invalid reflection date".into()));
        }
    }
    let required = if path.starts_with("git"){kode_relay_protocol::FEATURE_PA_GIT} else if path.starts_with("reflections") {
        kode_relay_protocol::FEATURE_PA_REFLECTIONS
    } else {
        kode_relay_protocol::FEATURE_PA_CONFIG
    };
    let primary = primary_for_partner_comms(&caller)?;
    if let Some(device) = primary.filter(|id| {
        caller
            .tenant
            .lock()
            .devices
            .get(id)
            .is_some_and(|device| device.capabilities.iter().any(|cap| cap == required))
    }) {
        let payload =
            json!({"method":method.as_str(),"path":path,"body":body.map_or(json!({}),|b|b.0)});
        return Ok(crate::setup::response(
            crate::setup::request(&relay, &caller, &device, "pa.documents", payload).await?,
        ));
    }
    if method == axum::http::Method::GET {
        let db = caller.state_db.as_ref().ok_or(ApiError::Unavailable)?;
        if let Some(value) = db
            .pa_document(&caller.user_id, path, None)
            .map_err(storage_error)?
        {
            let mut value=value;
            if path=="git"{value.as_object_mut().unwrap().remove("version");}
            return Ok(crate::setup::response((200, value)));
        }
    }
    Err(ApiError::Unavailable)
}

fn valid_day(day: &str) -> bool {
    let parts: Vec<_> = day.split('-').collect();
    if parts.iter().map(|s| s.len()).collect::<Vec<_>>() != [4, 2, 2]
        || !parts.iter().all(|s| s.bytes().all(|c| c.is_ascii_digit()))
    {
        return false;
    }
    let y = parts[0].parse::<u32>().unwrap();
    let m = parts[1].parse::<usize>().unwrap();
    let d = parts[2].parse::<u32>().unwrap();
    let leap = y % 4 == 0 && (y % 100 != 0 || y % 400 == 0);
    d > 0
        && d <= [
            0,
            31,
            28 + u32::from(leap),
            31,
            30,
            31,
            30,
            31,
            31,
            30,
            31,
            30,
            31,
        ]
        .get(m)
        .copied()
        .unwrap_or(0)
}

#[tokio::test]
async fn ack_wakes_registered_waiters() {
    let notified = ACK.notified();
    ACK.notify_waiters();
    tokio::time::timeout(std::time::Duration::from_secs(1), notified)
        .await
        .unwrap();
    assert!(valid_day("2024-02-29") && !valid_day("2026-02-29"));
}

pub(crate) async fn document_versions(
    State(relay): State<RelayState>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    let caller = relay.authenticate(&headers).await?;
    let db = caller.state_db.as_ref().ok_or(ApiError::Unavailable)?;
    let mut versions = json!({});
    for path in [
        "config",
        "files/SOP.md",
        "files/AGENT.md",
        "files/MEMORY.md",
        "reflections",
        "git",
    ] {
        if let Some(value) = db
            .pa_document(&caller.user_id, path, None)
            .map_err(storage_error)?
        {
            versions[path] = value["version"].clone();
        }
    }
    Ok(Json(versions))
}

#[derive(serde::Deserialize)]
pub(crate) struct Restore {
    profile: PaCognitiveProfile,
    proposals: Vec<kode_relay_protocol::PaGlobalProposal>,
    revisions: Vec<kode_relay_protocol::PaRevisionRecord>,
}
pub(crate) async fn restore(
    State(relay): State<RelayState>,
    headers: HeaderMap,
    Json(input): Json<Restore>,
) -> Result<Json<Value>, ApiError> {
    let caller = relay.authenticate(&headers).await?;
    let db = caller.state_db.as_ref().ok_or(ApiError::Unavailable)?;
    db.restore_pa_snapshot(
        &caller.user_id,
        now_ms() as i64,
        &input.profile,
        &input.proposals,
    )
    .map_err(storage_error)?;
    for record in input.revisions {
        db.sync_pa_revision_summary(&caller.user_id, record)
            .map_err(storage_error)?;
    }
    Ok(Json(json!({"restored":true})))
}

fn refresh_device(
    summary: &mut kode_relay_protocol::DeviceStateSummary,
    device: Option<&crate::tenant::Device>,
) {
    use kode_relay_protocol::pa_display_name;
    summary.online = device.is_some_and(|d| d.agent.is_some());
    if summary.device_name.as_deref().and_then(pa_display_name).is_none() {
        summary.device_name = device.and_then(|d| pa_display_name(&d.name)).map(str::to_owned);
    }
    if summary.os_arch.as_deref().unwrap_or_default().trim().is_empty() {
        summary.os_arch = device.and_then(|d| d.profile.os_arch.clone());
    }
}

#[test]
fn offline_device_enriches_cached_summary_without_replacing_valid_labels() {
    let mut device = crate::tenant::Device::new("Studio".into(), 0);
    device.profile.os_arch = Some("macos-arm64".into());
    let mut cached = kode_relay_protocol::DeviceStateSummary {
        device_name: Some("local-abc".into()), online: true, ..Default::default()
    };
    refresh_device(&mut cached, Some(&device));
    assert!(!cached.online);
    assert_eq!(cached.device_name.as_deref(), Some("Studio"));
    assert_eq!(cached.os_arch, device.profile.os_arch);
    device.name = "Other".into();
    refresh_device(&mut cached, Some(&device));
    assert_eq!(cached.device_name.as_deref(), Some("Studio"));
    device.name = "12345678-1234-1234-1234-123456789abc".into();
    cached.device_name = None;
    refresh_device(&mut cached, Some(&device));
    assert_eq!(cached.device_name, None);
}
