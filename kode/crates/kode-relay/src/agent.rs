//! Desktop agent WebSocket.
//!
//! A desktop connects with its owner's access token; the token's `sub` picks
//! the tenant and `device_id` names the desktop inside it. The relay tells the
//! agent whether anyone is watching through the existing `sync_enabled` gate,
//! so desktops upload nothing while no phone has the device open.

use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        Query, State,
    },
    http::HeaderMap,
    response::{IntoResponse, Response},
};
use futures_util::{SinkExt, StreamExt};
use kode_relay_protocol::{AgentFrame, CloudEnvelope, ServerFrame};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::mpsc;
use uuid::Uuid;

use crate::{
    now_ms, setup,
    tenant::{AgentConn, Device},
    valid_device_id, ApiError, Caller, RelayState,
};

#[derive(Deserialize)]
pub(crate) struct AgentQuery {
    device_id: String,
    name: Option<String>,
}

pub(crate) async fn upgrade(
    State(state): State<RelayState>,
    Query(query): Query<AgentQuery>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Result<Response, ApiError> {
    let caller = state.authenticate(&headers).await?;
    if !valid_device_id(&query.device_id) {
        return Err(ApiError::BadRequest("invalid device_id".into()));
    }
    let name = query
        .name
        .map(|name| name.trim().chars().take(80).collect::<String>())
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| "Kode Desktop".into());
    if caller
        .tenant
        .lock()
        .devices
        .get(&query.device_id)
        .is_some_and(|device| device.agent.is_some())
    {
        return Err(ApiError::Conflict(
            "another desktop process is already connected for this device".into(),
        ));
    }
    let device_id = query.device_id;
    Ok(ws
        .on_upgrade(move |socket| run(socket, state, caller, device_id, name))
        .into_response())
}

async fn run(
    socket: WebSocket,
    state: RelayState,
    caller: Caller,
    device_id: String,
    name: String,
) {
    let connection_id = Uuid::new_v4().to_string();
    let (tx, mut rx) = mpsc::unbounded_channel::<ServerFrame>();
    let epoch = {
        let now = now_ms();
        let mut tenant = caller.tenant.lock();
        let device = tenant
            .devices
            .entry(device_id.clone())
            .or_insert_with(|| Device::new(name.clone(), now));
        if device.agent.is_some() {
            return;
        }
        let previous_epoch = device.fencing_epoch;
        device.fencing_epoch += 1;
        device.name = name;
        device.last_seen_ms = now;
        if caller
            .persist_device(&device_id, device, previous_epoch)
            .is_err()
        {
            device.fencing_epoch = previous_epoch;
            return;
        }
        device.agent = Some(AgentConn {
            connection_id: connection_id.clone(),
            tx: tx.clone(),
        });
        device.boot_id = None;
        device.sync_enabled = device.wants_stream(now);
        let _ = tx.send(ServerFrame::Hello {
            sync_enabled: device.sync_enabled,
            binding_count: device.ws_viewers as u64,
        });
        device.fencing_epoch
    };
    tracing::info!(user = %caller.user_id, %device_id, "desktop agent connected");

    let (mut sink, mut source) = socket.split();
    let mut reverify = tokio::time::interval(state.timings().reverify_interval);
    reverify.tick().await;
    loop {
        tokio::select! {
            outbound = rx.recv() => {
                let Some(outbound) = outbound else { break; };
                let Ok(raw) = serde_json::to_string(&outbound) else { continue; };
                if sink.send(Message::Text(raw)).await.is_err() { break; }
            }
            inbound = source.next() => {
                let Some(Ok(inbound)) = inbound else { break; };
                match inbound {
                    Message::Text(raw) => match serde_json::from_str::<AgentFrame>(&raw) {
                        Ok(frame) => handle_frame(&caller, &device_id, epoch, frame, &tx),
                        Err(error) => tracing::warn!(%device_id, %error, "invalid agent frame"),
                    },
                    Message::Ping(value) => { let _ = sink.send(Message::Pong(value)).await; }
                    Message::Close(_) => break,
                    _ => {}
                }
            }
            _ = reverify.tick() => {
                // An expired or revoked token ends the session; the desktop
                // reconnects with a refreshed one.
                if matches!(state.verify(&caller.token).await, Err(ApiError::Unauthorized)) {
                    let _ = sink.send(Message::Close(None)).await;
                    break;
                }
            }
        }
    }

    let mut tenant = caller.tenant.lock();
    if let Some(device) = tenant.devices.get_mut(&device_id) {
        if device
            .agent
            .as_ref()
            .is_some_and(|agent| agent.connection_id == connection_id)
        {
            device.agent = None;
            device.sync_enabled = false;
            device.last_seen_ms = now_ms();
            // The capability belongs to the connection; a stale `true` would
            // make the roster advertise a device nobody can reach.
            device.peer_link = false;
            // Waiters learn the desktop is gone instead of timing out.
            device.setup_pending.clear();
            let _ = caller.persist_device(&device_id, device, epoch);
            if let Some(db) = &caller.state_db {
                let now = now_ms() as i64;
                if let Err(error) = db.expire_pa_lease(&caller.user_id, &device_id, now)
                    .and_then(|()| crate::pa::elect_online(db, &caller.user_id, &tenant, now))
                {
                    tracing::warn!(%error, "PA disconnect failover failed");
                }
            }
        }
    }
    crate::peer::announce(&tenant, &device_id, false);
    tracing::info!(user = %caller.user_id, %device_id, "desktop agent disconnected");
}

fn handle_frame(
    caller: &Caller,
    device_id: &str,
    epoch: u64,
    frame: AgentFrame,
    tx: &mpsc::UnboundedSender<ServerFrame>,
) {
    let now = now_ms();
    let mut tenant = caller.tenant.lock();
    {
        // Touch `last_seen_ms` in its own borrow scope: the peer arms below need
        // the whole tenant map, so no long-lived `&mut Device` may survive here.
        let Some(device) = tenant.devices.get_mut(device_id) else {
            return;
        };
        if device.fencing_epoch != epoch || device.agent.is_none() {
            return;
        }
        device.last_seen_ms = now;
    }
    match frame {
        AgentFrame::Hello {
            boot_id,
            sessions,
            capabilities,
            messaging_node_id,
            mut profile,
        } => {
            let newly_declared = {
                let device = tenant.devices.get_mut(device_id).expect("sender device");
                let first_hello = device.boot_id.is_none();
                profile.fencing_epoch = None;
                profile.canonical_node_id = profile
                    .canonical_node_id
                    .filter(|id| crate::peer::valid_messaging_node_id(id))
                    .or_else(|| device.profile.canonical_node_id.clone())
                    .or_else(|| Some(device_id.to_owned()));
                profile
                    .node_aliases
                    .retain(|id| crate::peer::valid_messaging_node_id(id));
                profile.node_aliases.truncate(32);
                let previous_profile = std::mem::replace(&mut device.profile, profile);
                let previous_capabilities =
                    std::mem::replace(&mut device.capabilities, capabilities.clone());
                let previous_messaging_id = device.messaging_node_id.clone();
                let declared = capabilities
                    .iter()
                    .any(|feature| feature == kode_relay_protocol::FEATURE_PEER_LINK);
                let changed = declared != device.peer_link;

                if let Some(node_id) = messaging_node_id.filter(|id| crate::peer::valid_messaging_node_id(id)) {
                    device.messaging_node_id = Some(node_id);
                }
                if caller.persist_device(device_id, device, epoch).is_err() {
                    device.profile = previous_profile;
                    device.capabilities = previous_capabilities;
                    device.messaging_node_id = previous_messaging_id;
                    return;
                }
                device.boot_id = Some(boot_id.clone());
                device.peer_link = declared;
                // A local session id is meaningful only within its desktop boot.
                if first_hello {
                    for (command_id, receipt) in &device.commands {
                        if receipt.is_pending()
                            && receipt.expires_at >= now
                            && receipt.boot_id.as_deref() == Some(boot_id.as_str())
                        {
                            let _ = tx.send(ServerFrame::Command {
                                command_id: command_id.clone(),
                                local_session_id: receipt.local_session_id,
                                kind: receipt.kind.clone(),
                                payload: receipt.payload.clone(),
                                expires_at: receipt.expires_at,
                            });
                        }
                    }
                }
                changed.then_some(declared)
            };
            match newly_declared {
                Some(true) => {
                    for frame in crate::peer::roster(&tenant, device_id) {
                        let _ = tx.send(frame);
                    }
                    crate::peer::announce(&tenant, device_id, true);
                }
                // A withdrawn declaration reads as offline to every peer.
                Some(false) => crate::peer::announce(&tenant, device_id, false),
                None => {}
            }
            let device = tenant.devices.get_mut(device_id).expect("sender device");
            if !device.sync_enabled {
                return;
            }
            for envelope in device.sessions.apply_snapshot(&boot_id, sessions, now) {
                device.publish(envelope);
            }
            device.snapshots.send_modify(|seq| *seq += 1);
        }
        AgentFrame::Event {
            boot_id,
            local_session_id,
            event,
        } => {
            let Some(device) = tenant.devices.get_mut(device_id) else {
                return;
            };
            if !device.sync_enabled {
                return;
            }
            if local_session_id == 0
                && matches!(event.kind.as_str(), "memory.pending" | "bot.board.updated" | "activity.updated")
            {
                if device.boot_id.as_deref() == Some(boot_id.as_str()) {
                    device.publish(CloudEnvelope::new(0, event.kind, event.payload, now));
                }
                return;
            }
            if let Some(envelope) = device.sessions.translate(&boot_id, local_session_id, event) {
                device.publish(envelope);
            }
        }
        AgentFrame::CommandResult {
            command_id,
            status,
            error,
            delivery,
            item_id,
        } => {
            if !matches!(
                status.as_str(),
                "accepted" | "executed" | "failed" | "expired"
            ) {
                return;
            }
            let Some(device) = tenant.devices.get_mut(device_id) else {
                return;
            };
            // Receipts are looked up inside this device only; an agent can
            // never settle a command addressed to another desktop.
            let Some(receipt) = device.commands.get_mut(&command_id) else {
                return;
            };
            // Reconnects can resend an old acceptance after a terminal receipt.
            if matches!(receipt.status.as_str(), "executed" | "failed" | "expired") {
                return;
            }
            if receipt.boot_id != device.boot_id {
                return;
            }
            let previous = receipt.clone();
            receipt.status = status.clone();
            receipt.updated_ms = now;
            let mut payload = json!({"command_id": command_id, "status": status, "error": error});
            if let Some(delivery) = delivery {
                payload["delivery"] = json!(delivery);
            }
            if let Some(item_id) = item_id {
                payload["item_id"] = json!(item_id);
            }
            receipt.envelope = CloudEnvelope::new(
                receipt.cloud_session_id,
                "command.status",
                payload,
                now,
            );
            let envelope = receipt.envelope.clone();
            if caller.persist_device(device_id, device, epoch).is_err() {
                device.commands.insert(command_id, previous);
                return;
            }
            device.publish(envelope);
        }
        AgentFrame::SetupResult {
            request_id,
            boot_id,
            status,
            body,
        } => {
            let Some(device) = tenant.devices.get_mut(device_id) else {
                return;
            };
            setup::complete(device, &request_id, &boot_id, status, body, now)
        }
        AgentFrame::PeerFrame {
            to_device,
            channel,
            seq,
            data,
        } => {
            if let Err((reason, detail)) =
                crate::peer::forward(&mut tenant, device_id, &to_device, &channel, seq, data, now)
            {
                // Only unsupported/offline peers get a protocol reply; size,
                // rate, and address failures stay local to the sender's log.
                if matches!(
                    reason,
                    crate::peer::Reject::Unsupported | crate::peer::Reject::Offline
                ) {
                    let _ = tx.send(crate::peer::unsupported(&to_device, &channel, seq));
                }
                tracing::debug!(%device_id, ?reason, %detail, "peer frame dropped");
            }
        }
        AgentFrame::PaLeaseRenew { pa_epoch } => {
            handle_pa_fence(caller, tx, |db| {
                db.renew_pa_lease(&caller.user_id, device_id, pa_epoch, now as i64)
            });
        }
        AgentFrame::PaInboxAck {
            pa_epoch,
            message_ids,
            active_session_id,
            active_session,
        } => {
            handle_pa_fence(caller, tx, |db| {
                let owns_lease = db.read_pa_state(&caller.user_id, now as i64)?.0
                    .accepts(device_id, pa_epoch, now as i64);
                let active_session_id = if owns_lease {
                    pa_cloud_session(tenant.devices.get_mut(device_id).expect("sender device"),
                        active_session_id.as_deref(), active_session)
                } else {
                    None
                };
                db.ack_pa_inbox(
                    &caller.user_id,
                    device_id,
                    pa_epoch,
                    now as i64,
                    &message_ids,
                    active_session_id.as_deref(),
                )
            });
        }
        AgentFrame::DeviceSummary(mut summary) => {
            if let Some(db) = &caller.state_db {
                let capabilities = &tenant.devices[device_id].capabilities;
                if capabilities
                    .iter()
                    .any(|cap| cap == kode_relay_protocol::FEATURE_DEVICE_SUMMARY)
                {
                    let versions = std::mem::take(&mut summary.config_versions);
                    match db.pending_pa_configs(&caller.user_id, &versions) {
                        Ok(patches) => {
                            for patch in patches {
                                let _ = tx.send(ServerFrame::ConfigSync(patch));
                            }
                        }
                        Err(error) => tracing::warn!(%error, "could not replay PA configuration"),
                    }
                    summary.device_id = device_id.to_owned();
                    summary.online = true;
                    let eligible = capabilities
                        .iter()
                        .any(|cap| cap == kode_relay_protocol::FEATURE_PA_HOST);
                    summary.active_session_id = if eligible {
                        pa_cloud_session(tenant.devices.get_mut(device_id).expect("sender device"),
                            summary.active_session_id.as_deref(), summary.active_session.take())
                    } else {
                        summary.active_session = None;
                        None
                    };
                    let device = tenant.devices.get_mut(device_id).expect("sender device");
                    if let (Some(boot), Some(sessions)) = (device.boot_id.as_deref(), summary.partner_sessions.take()) {
                        device.sessions.apply_partner_routes(boot, sessions, device.sync_enabled);
                    }
                    for task in &mut summary.partner_tasks {
                        task.session_id = task.session_id.as_deref()
                            .and_then(|id| id.parse().ok())
                            .and_then(|id| device.sessions.cloud_id(device.boot_id.as_deref()?, id))
                            .map(|id| id.to_string());
                    }
                    for contact in &mut summary.active_contacts {
                        // Contacts are resolved by messaging identity at read time.
                        contact.target_session_id = None;
                    }
                    match db.update_pa_summary(&caller.user_id, &summary, now as i64, eligible) {
                        Ok(Some(grant)) => {
                            let _ = tx.send(grant);
                        }
                        Ok(None) => {}
                        Err(error) => tracing::warn!(%error, "could not write PA summary"),
                    }
                }
            }
        }
        AgentFrame::PaEpisodeUpsert { episodes, threads } => {
            if let Some(db) = &caller.state_db {
                if tenant.devices[device_id].capabilities.iter()
                    .any(|cap| cap == kode_relay_protocol::FEATURE_PA_ACTIVITY_SYNC)
                {
                    if let Err(error) = db.upsert_pa_activity(
                        &caller.user_id, device_id, episodes, threads, now as i64,
                    ) {
                        tracing::warn!(%error, "PA activity batch rejected");
                    }
                }
            }
        }
        AgentFrame::PaMemorySync { .. } => {}
        AgentFrame::Ping => {
            let _ = tx.send(ServerFrame::Pong);
        }
        AgentFrame::Heartbeat { .. } => {
            // Optional desktop liveness watermark: last_seen_ms was refreshed
            // above, and the mobile heartbeat is driven by StreamTracker.
        }
    }
}

fn pa_cloud_session(
    device: &mut crate::tenant::Device,
    local_id: Option<&str>,
    dto: Option<Value>,
) -> Option<String> {
    let local_id = local_id?.parse::<u64>().ok().filter(|id| *id != 0)?;
    let boot = device.boot_id.as_deref()?;
    let cloud_id = match dto {
        Some(dto) if dto.is_object() => device.sessions.upsert(boot, local_id, dto).0,
        _ => device.sessions.cloud_id(boot, local_id)?,
    };
    Some(cloud_id.to_string())
}

fn handle_pa_fence(
    caller: &Caller,
    tx: &mpsc::UnboundedSender<ServerFrame>,
    apply: impl FnOnce(&crate::persistence::StateDb) -> anyhow::Result<bool>,
) {
    let Some(db) = &caller.state_db else {
        return;
    };
    match apply(db) {
        Ok(true) => {}
        Ok(false) => match db.pa_epoch(&caller.user_id) {
            Ok(current_epoch) => {
                let _ = tx.send(ServerFrame::PaLeaseRevoked {
                    current_epoch,
                    reason: "stale_or_expired_lease".into(),
                });
            }
            Err(error) => tracing::warn!(%error, "could not load PA epoch"),
        },
        Err(error) => tracing::warn!(%error, "could not write PA lease or inbox"),
    }
}
