//! One authenticated full-duplex link carries both directions, including behind
//! ssh -L and through the cloud relay (`relay_link.rs`, same loop over `LinkIo`).
use super::{api::Error, ext::session_tools, model::*, Hub, Peer};
use anyhow::{bail, Result};
use axum::{
    extract::{
        ws::{Message as AxMessage, WebSocket, WebSocketUpgrade},
        State,
    },
    http::{HeaderMap, StatusCode},
    response::Response,
};
use futures_util::{SinkExt, StreamExt};
use std::{
    collections::HashMap,
    sync::{atomic::Ordering, Arc},
    time::{Duration, Instant},
};
use tokio_tungstenite::tungstenite::{client::IntoClientRequest, Message as TungMessage};

pub(super) fn validate_url(url: &str) -> Result<()> {
    let uri: axum::http::Uri = url.parse()?;
    if !matches!(uri.scheme_str(), Some("http" | "https"))
        || uri.host().is_none()
        || uri.authority().is_some_and(|a| a.as_str().contains('@'))
        || uri.query().is_some()
        || uri.path() != "/"
    {
        bail!("peer URL must be an HTTP(S) origin without credentials or query")
    }
    Ok(())
}
const PROTOCOL_HEADER: &str = "x-kode-messaging-version";

fn initial(hub: &Hub, version: u32) -> Frame {
    Frame::Hello {
        node_id: hub.node_id().into(),
        version,
    }
}
/// Links send when the store changes or a workspace request is queued; this
/// tick only covers state without a change signal (cancellations, expiry).
const FALLBACK_TICK: Duration = Duration::from_secs(2);
/// Legacy v1/v2 peers without `stream.heartbeat` use the directory as their
/// heartbeat: resend it unchanged at least this often so the peer's 15 s
/// timeout never fires on an idle link.
const DIRECTORY_KEEPALIVE: Duration = Duration::from_secs(5);
/// Capable peers keep an idle link alive with a tiny `Frame::Heartbeat`.
const HEARTBEAT_KEEPALIVE: Duration = Duration::from_secs(5);

async fn wake(
    tick: &mut tokio::time::Interval,
    changed: &mut tokio::sync::watch::Receiver<u64>,
    workspace: &tokio::sync::Notify,
) {
    tokio::select! {
        _ = tick.tick() => {}
        _ = changed.changed() => {}
        _ = workspace.notified() => {}
    }
}

/// Drops a directory frame identical to the last one sent. When the peer
/// negotiated `stream.heartbeat`, only a real directory change is sent and
/// liveness is carried by `Frame::Heartbeat` instead.
#[derive(Default)]
struct DirectoryPacer {
    last: Option<(String, Instant)>,
    heartbeat: bool,
    last_heartbeat: Option<Instant>,
    heartbeat_seq: u64,
}
impl DirectoryPacer {
    fn new(heartbeat: bool) -> Self {
        Self {
            heartbeat,
            ..Self::default()
        }
    }

    fn filter(&mut self, frames: Vec<Frame>) -> Vec<Frame> {
        frames
            .into_iter()
            .filter(|frame| {
                let Frame::Directory { sessions } = frame else { return true };
                let encoded = serde_json::to_string(sessions).unwrap_or_default();
                let unchanged = self.last.as_ref().is_some_and(|(prior, at)| {
                    *prior == encoded && (self.heartbeat || at.elapsed() < DIRECTORY_KEEPALIVE)
                });
                if unchanged {
                    return false;
                }
                self.last = Some((encoded, Instant::now()));
                true
            })
            .collect()
    }

    /// Builds the next lightweight heartbeat from `HeartbeatPayload` when an
    /// idle capable link has nothing else to send.
    fn heartbeat(&mut self) -> Option<Frame> {
        if !self.heartbeat
            || self
                .last_heartbeat
                .is_some_and(|at| at.elapsed() < HEARTBEAT_KEEPALIVE)
        {
            return None;
        }
        self.last_heartbeat = Some(Instant::now());
        self.heartbeat_seq += 1;
        let payload = kode_protocol::HeartbeatPayload {
            seq: self.heartbeat_seq,
            ts: now(),
        };
        Some(Frame::Heartbeat {
            seq: payload.seq,
            ts: payload.ts,
        })
    }
}

// Both the WebSocket and relay link readers enforce this bound.
const MAX_LINK_FRAME_BYTES: usize = 128 * 1024;
const MAX_DIRECTORY_SESSIONS: usize = 4096;

fn bounded_directory(sessions: Vec<SessionInfo>) -> Result<Vec<SessionInfo>> {
    let overhead = super::wire::encode(&Frame::Directory { sessions: vec![] }, 2)?.len();
    // The serialized SessionInfo bounds both versions. Reserve one comma per row
    // (including the first) so either encoding fits the receiver's limit.
    let mut rows = sessions.into_iter()
        .map(|session| Ok((serde_json::to_vec(&session)?.len() + 1, session)))
        .collect::<Result<Vec<_>>>()?;
    if rows.len() > MAX_DIRECTORY_SESSIONS
        || overhead + rows.iter().map(|(bytes, _)| bytes).sum::<usize>() > MAX_LINK_FRAME_BYTES
    {
        // Older peers consume a single replacement snapshot. Preserve active
        // and recent sessions without letting an oversized directory close
        // the link before queued messages are sent.
        rows.sort_by_key(|(_, session)| std::cmp::Reverse((session.online, session.updated_at)));
    }
    let mut remaining = MAX_LINK_FRAME_BYTES - overhead;
    Ok(rows.into_iter().filter_map(|(bytes, session)| {
        remaining.checked_sub(bytes).map(|left| {
            remaining = left;
            session
        })
    }).take(MAX_DIRECTORY_SESSIONS).collect())
}

fn frames(hub: &Hub, peer: &str, sent: &mut HashMap<String, Status>, include_archived: bool) -> Result<Vec<Frame>> {
    let mut sessions = hub.local_directory()?;
    if !include_archived {
        sessions.retain(|row| !row.archived);
    }
    let mut out = vec![Frame::Directory {
        sessions: bounded_directory(sessions)?,
    }];
    for (id, (node, command, _)) in hub.workspace_pending.lock().iter() {
        if node == peer {
            out.push(Frame::WorkspaceRequest {
                id: id.clone(),
                command: command.clone(),
            });
        }
    }
    for m in hub.store.peer_messages(peer)? {
        if sent.get(&m.id) == Some(&m.status) {
            continue;
        }
        sent.insert(m.id.clone(), m.status.clone());
        if m.source.node_id == hub.node_id() && m.target.node_id == peer && !m.status.terminal() {
            out.push(Frame::Message { message: m });
        } else if m.source.node_id == peer && m.target.node_id == hub.node_id() {
            out.push(Frame::Receipt {
                id: m.id,
                status: m.status,
                detail: m.detail,
            });
        }
    }
    Ok(out)
}
// The link remains responsive during runtime startup and worktree creation.
static PA_TASK_LOCKS: [tokio::sync::Mutex<()>; 64] =
    [const { tokio::sync::Mutex::const_new(()) }; 64];

async fn finish_pa_task(hub: &Arc<Hub>, id: &str) -> Result<()> {
    let hash = id.bytes().fold(0usize, |hash, byte| {
        hash.wrapping_mul(31).wrapping_add(usize::from(byte))
    });
    let bucket = hash % PA_TASK_LOCKS.len();
    let _guard = PA_TASK_LOCKS[bucket].lock().await;
    let Some(mut message) = hub.store.get(id)? else { return Ok(()) };
    if message.status != Status::Received {
        return Ok(());
    }
    if message.expires_at <= now() {
        message.status = Status::Expired;
    } else {
        match session_tools::receive_pa_task(hub, &message).await {
            Ok(child) => {
                message.status = Status::Accepted;
                let session = child["target"]["session_id"].as_str().unwrap_or_default();
                message.detail = Some(format!("PA child created: {session}"));
            }
            Err(error) => {
                message.status = Status::Rejected;
                message.detail = Some(error.1.chars().take(256).collect());
            }
        }
    }
    let _gate = hub.gate.lock();
    if hub.store.get(id)?.is_some_and(|current| current.status == Status::Received) {
        hub.store.save(&message)?;
        if let Some(ctx) = hub.ctx.upgrade() {
            crate::cloud_sync::CloudSyncManager::notify_pa_changed(&ctx);
        }
    }
    Ok(())
}

pub(super) async fn incoming(
    hub: &Arc<Hub>,
    peer: &str,
    text: &str,
    delivery: &mut DeliveryLink,
) -> Result<Option<Frame>> {
    if text.len() > MAX_LINK_FRAME_BYTES {
        bail!("peer frame too large")
    }
    match serde_json::from_str::<Frame>(text)? {
        Frame::InputCancellation { record } => {
            if !delivery.cancel_enabled {
                bail!("input cancellation not negotiated")
            }
            Ok(hub
                .receive_cancellation(peer, record)?
                .map(|record| Frame::InputCancellation { record }))
        }
        Frame::DeliveryBatch { entries } => {
            if !delivery.enabled {
                bail!("delivery observations not negotiated")
            }
            Ok(Some(Frame::DeliveryAck {
                through: hub.mirror_deliveries(peer, &entries)?,
            }))
        }
        Frame::DeliveryAck { through } => {
            if !delivery.enabled || through == 0 || through > delivery.sent_through {
                bail!("invalid delivery acknowledgement")
            }
            hub.store.acknowledge_deliveries(peer, through)?;
            Ok(None)
        }
        Frame::WorkspaceRequest { id, command } => {
            if !valid_id(&id) {
                bail!("invalid workspace request")
            }
            let result = match command {
                super::workspaces::Command::AgentConfiguration if delivery.agent_configuration => {
                    super::agent_authority::serve(hub, peer)
                }
                super::workspaces::Command::DelegationConfiguration { offset, revision } if delivery.delegation_configuration => {
                    super::agent_authority::serve_delegation(hub, peer, offset, revision)
                }
                super::workspaces::Command::SessionImage { message_id, id, offset } if delivery.session_images => {
                    hub.serve_peer_image(peer, &message_id, id, offset).await
                }
                super::workspaces::Command::ArchiveSession { source_session, session_id, completion } if delivery.session_archive => {
                    super::session_archive::from_peer(hub, peer, source_session, session_id, completion).await
                }
                command if command.local_only() => Err(anyhow::anyhow!("session identity and archive state require the local execution controller")),
                command => super::workspaces::execute(hub.clone(), command).await,
            };
            Ok(Some(match result {
                Ok(value) => Frame::WorkspaceResponse {
                    id,
                    value: Some(value),
                    error: None,
                },
                Err(error) => Frame::WorkspaceResponse {
                    id,
                    value: None,
                    error: Some(error.to_string()),
                },
            }))
        }
        Frame::WorkspaceResponse { id, value, error } => {
            let mut pending = hub.workspace_pending.lock();
            if pending.get(&id).is_some_and(|(node, _, _)| node == peer) {
                if let Some((_, _, send)) = pending.remove(&id) {
                    let _ = send.send(match (value, error) {
                        (Some(value), None) => Ok(value),
                        (_, Some(error)) => Err(error),
                        _ => Err("invalid workspace response".into()),
                    });
                }
            }
            Ok(None)
        }
        Frame::Hello { .. } | Frame::Capabilities { .. } => bail!("unexpected handshake frame"),
        // A negotiated keepalive; it carries no state and needs no response.
        Frame::Heartbeat { .. } => Ok(None),
        Frame::Directory { mut sessions } => {
            if sessions.len() > MAX_DIRECTORY_SESSIONS
                || sessions.iter().any(|s| {
                    s.address.node_id != peer
                        || !valid_id(&s.address.session_id)
                        || s.title.len() > 512
                        || s.runtime.len() > 64
                })
            {
                bail!("invalid peer directory")
            }
            for s in &mut sessions {
                s.updated_at = now();
            }
            hub.remote.lock().insert(peer.into(), sessions);
            Ok(None)
        }
        Frame::Message { mut message } => {
            // Older senders put PA requests in the generic peer-request relation.
            if delivery.pa_dispatch && !delivery.pa_dispatch_relation
                && message.relation.as_deref() == Some("peer_request")
                && message.delegation_chain.first().is_some_and(|actor| actor == "pa")
                && session_tools::is_pa_dispatch_message(None, message.title.as_deref())
            {
                message.relation = None;
            }
            let id = message.id.clone();
            if session_tools::is_pa_dispatch_message(message.relation.as_deref(), message.title.as_deref()) && !delivery.pa_dispatch {
                return Ok(Some(Frame::Receipt { id, status: Status::Rejected,
                    detail: Some("PA dispatch capability was not negotiated".into()) }));
            }
            match hub.receive(peer, message) {
                Ok(m) => {
                    if m.status == Status::Received && session_tools::pa_dispatch_kind(m.relation.as_deref(), m.title.as_deref()) == Some(session_tools::PaDispatchKind::Task) {
                        let hub = hub.clone();
                        let id = m.id.clone();
                        tokio::spawn(async move {
                            if let Err(error) = finish_pa_task(&hub, &id).await {
                                tracing::warn!(%error, message_id = %id, "PA task receipt could not be saved");
                            }
                        });
                    }
                    if delivery.session_images && m.status == Status::Received && !m.images.is_empty() {
                        hub.cache_peer_images(&m);
                    }
                    Ok(Some(Frame::Receipt { id: m.id, status: m.status, detail: m.detail }))
                }
                Err(e) => Ok(Some(Frame::Receipt {
                    id,
                    status: Status::Rejected,
                    detail: Some(e.to_string()),
                })),
            }
        }
        Frame::Receipt { id, status, detail } => {
            hub.receipt(peer, &id, status, detail)?;
            Ok(None)
        }
    }
}
fn hello(text: &str, peer: &str) -> Result<u32> {
    if text.len() > 1024 {
        bail!("hello frame too large")
    }
    match serde_json::from_str::<Frame>(text)? {
        Frame::Hello { node_id, version } if node_id == peer && matches!(version, 1 | 2) => {
            Ok(version)
        }
        _ => bail!("peer identity/protocol mismatch"),
    }
}
fn requested_version(headers: &HeaderMap) -> Result<u32> {
    match headers.get(PROTOCOL_HEADER) {
        None => Ok(1),
        Some(value) => match value.to_str()? {
            "1" => Ok(1),
            "2" => Ok(2),
            _ => bail!("unsupported messaging protocol offer"),
        },
    }
}
const CANCEL_FEATURE: &str = "input_cancellation_v1";
const DELIVERY_FEATURE: &str = "delivery_observations_v1";
const QUEUED_MESSAGE_FEATURE: &str = "queued_message_v1";
const MESSAGE_RELATION_FEATURE: &str = "message_relation_v1";
const MESSAGE_TITLE_FEATURE: &str = "message_title_v1";
const AGENT_CONFIGURATION_FEATURE: &str = "agent_configuration_v1";
const DELEGATION_CONFIGURATION_FEATURE: &str = "delegation_configuration_v1";
pub(super) const PA_DISPATCH_FEATURE: &str = "pa_dispatch_v1";
pub(super) const PA_DISPATCH_RELATION_FEATURE: &str = "pa_dispatch_relation_v1";
const SESSION_IMAGE_FEATURE: &str = "session_images_v1";
const SESSION_ARCHIVE_FEATURE: &str = "session_archive_v1";
const DIRECTORY_ARCHIVE_FEATURE: &str = "session_directory_archive_v1";
#[derive(Default)]
pub(super) struct DeliveryLink {
    enabled: bool,
    sent_through: u64,
    cancel_enabled: bool,
    cancel_after: String,
    message_titles: bool,
    message_relations: bool,
    session_images: bool,
    pa_dispatch: bool,
    pa_dispatch_relation: bool,
    agent_configuration: bool,
    delegation_configuration: bool,
    session_archive: bool,
    directory_archive: bool,
    queued_messages: bool,
    heartbeat: bool,
}
impl DeliveryLink {
    pub(super) fn negotiate(&mut self, features: &[String]) {
        self.enabled = features.iter().any(|feature| feature == DELIVERY_FEATURE);
        self.cancel_enabled = features.iter().any(|feature| feature == CANCEL_FEATURE);
        self.queued_messages = features.iter().any(|feature| feature == QUEUED_MESSAGE_FEATURE);
        self.agent_configuration = features.iter().any(|feature| feature == AGENT_CONFIGURATION_FEATURE);
        self.delegation_configuration = features.iter().any(|feature| feature == DELEGATION_CONFIGURATION_FEATURE);
        self.pa_dispatch = features.iter().any(|feature| feature == PA_DISPATCH_FEATURE);
        self.pa_dispatch_relation = features.iter().any(|feature| feature == PA_DISPATCH_RELATION_FEATURE);
        self.session_images = features.iter().any(|feature| feature == SESSION_IMAGE_FEATURE);
        self.session_archive = features.iter().any(|feature| feature == SESSION_ARCHIVE_FEATURE);
        self.directory_archive = features.iter().any(|feature| feature == DIRECTORY_ARCHIVE_FEATURE);
        self.message_relations = features.iter().any(|feature| feature == MESSAGE_RELATION_FEATURE);
        self.message_titles = features.iter().any(|feature| feature == MESSAGE_TITLE_FEATURE);
        self.heartbeat = features
            .iter()
            .any(|feature| feature == kode_protocol::FEATURE_STREAM_HEARTBEAT);
    }

    fn frames(
        &mut self,
        hub: &Hub,
        peer: &str,
        sent: &mut HashMap<String, Status>,
    ) -> Result<Vec<Frame>> {
        let mut frames = frames(hub, peer, sent, self.directory_archive)?;
        // Fail immediately on a connected older peer; never send it an
        // unknown command or silently fall back to a similarly named session.
        if !self.session_archive || !self.delegation_configuration {
            let mut pending = hub.workspace_pending.lock();
            frames.retain(|frame| {
                let Frame::WorkspaceRequest { id, command } = frame else { return true };
                let error = match command {
                    super::workspaces::Command::ArchiveSession { .. } if !self.session_archive =>
                        "Update the remote Kode service to archive its sessions",
                    super::workspaces::Command::DelegationConfiguration { .. } if !self.delegation_configuration =>
                        "Update the controlling Kode service to read its delegation policy",
                    _ => return true,
                };
                if let Some((_, _, reply)) = pending.remove(id) {
                    let _ = reply.send(Err(error.into()));
                }
                false
            });
        }
        frames.retain(|frame| match frame {
            Frame::WorkspaceRequest { command: super::workspaces::Command::AgentConfiguration, .. } => self.agent_configuration,
            Frame::WorkspaceRequest { command: super::workspaces::Command::SessionImage { .. }, .. } => self.session_images,
            _ => true,
        });
        if !self.pa_dispatch || (!self.pa_dispatch_relation && !self.message_titles) {
            let mut supported = Vec::with_capacity(frames.len());
            for frame in frames {
                if let Frame::Message { message } = &frame {
                    if session_tools::is_pa_dispatch_message(message.relation.as_deref(), message.title.as_deref()) {
                        hub.receipt(peer, &message.id, Status::Rejected,
                            Some("Update the receiving Kode service for PA dispatch".into()))?;
                        continue;
                    }
                }
                supported.push(frame);
            }
            frames = supported;
        }
        if !self.queued_messages {
            let mut supported = Vec::with_capacity(frames.len());
            for frame in frames {
                if let Frame::Message { message } = &frame {
                    if !message.interrupt {
                        hub.receipt(peer, &message.id, Status::Rejected, Some("Peer does not support non-interrupting delivery".into()))?;
                        continue;
                    }
                }
                supported.push(frame);
            }
            frames = supported;
        }
        if !self.session_images {
            let mut supported = Vec::with_capacity(frames.len());
            for frame in frames {
                if let Frame::Message { message } = &frame {
                    if !message.images.is_empty() {
                        hub.receipt(peer, &message.id, Status::Rejected, Some("Peer does not support session images".into()))?;
                        continue;
                    }
                }
                supported.push(frame);
            }
            frames = supported;
        }
        if self.pa_dispatch && !self.pa_dispatch_relation {
            for frame in &mut frames {
                if let Frame::Message { message } = frame {
                    if let Some(kind) = session_tools::pa_dispatch_kind(
                        message.relation.as_deref(), message.title.as_deref(),
                    ) {
                        let title = match kind {
                            session_tools::PaDispatchKind::Ask => session_tools::PA_ASK_TITLE,
                            session_tools::PaDispatchKind::Task => session_tools::PA_TASK_TITLE,
                        };
                        message.title = Some(title.into());
                        message.relation = None;
                    }
                }
            }
        }
        if !self.message_titles {
            for frame in &mut frames {
                if let Frame::Message { message } = frame {
                    message.title = None;
                }
            }
        }
        if !self.message_relations {
            for frame in &mut frames {
                if let Frame::Message { message } = frame {
                    message.relation = None;
                }
            }
        }
        if self.enabled {
            let entries = hub.store.delivery_batch(peer)?;
            if let Some(last) = entries.last() {
                self.sent_through = last.seq;
                frames.push(Frame::DeliveryBatch { entries });
            }
        }
        if self.cancel_enabled {
            let records = hub.outgoing_cancellations(peer, &self.cancel_after)?;
            self.cancel_after = if records.len() == 64 {
                records.last().unwrap().message_id.clone()
            } else {
                String::new()
            };
            frames.extend(
                records
                    .into_iter()
                    .map(|record| Frame::InputCancellation { record }),
            );
        }
        Ok(frames)
    }
}
fn capabilities() -> Frame {
    Frame::Capabilities {
        features: vec![PA_DISPATCH_FEATURE.into(), PA_DISPATCH_RELATION_FEATURE.into(), MESSAGE_RELATION_FEATURE.into(), DELIVERY_FEATURE.into(), CANCEL_FEATURE.into(), MESSAGE_TITLE_FEATURE.into(), QUEUED_MESSAGE_FEATURE.into(), SESSION_IMAGE_FEATURE.into(), AGENT_CONFIGURATION_FEATURE.into(), SESSION_ARCHIVE_FEATURE.into(), DIRECTORY_ARCHIVE_FEATURE.into(), DELEGATION_CONFIGURATION_FEATURE.into(), kode_protocol::FEATURE_STREAM_HEARTBEAT.into()],
    }
}
fn check_capabilities(text: &str) -> Result<Vec<String>> {
    if text.len() > 8192 {
        bail!("capabilities frame too large")
    }
    let Frame::Capabilities { features } = serde_json::from_str::<Frame>(text)? else {
        bail!("expected capabilities before application frames")
    };
    let mut unique = std::collections::HashSet::new();
    if features.len() > 64
        || features
            .iter()
            .any(|f| f.len() > 64 || !valid_id(f) || !unique.insert(f))
    {
        bail!("invalid capabilities")
    }
    Ok(features)
}
pub(super) fn disconnected(hub: &Hub, peer: &str) {
    if let Some(sessions) = hub.remote.lock().get_mut(peer) {
        for s in sessions {
            s.online = false;
        }
    }
}

/// One frame read from a link transport. Pings are surfaced so each transport
/// can answer them on its own channel without blocking the shared loop.
pub(super) enum LinkIn {
    Text(String),
    Ping(Vec<u8>),
    Skip,
}

/// Byte transport under a messaging link. WebSocket (direct / `ssh -L`) and the
/// cloud relay's `peer.link.v1` virtual channel share the same handshake,
/// capability negotiation, message/receipt exchange and idempotent replay.
pub(super) trait LinkIo: Send {
    fn send(&mut self, text: String) -> impl std::future::Future<Output = Result<()>> + Send;
    /// `None` once the transport is closed. Must be cancel safe: the link loop
    /// races it against the outbound wake-up.
    fn recv(&mut self) -> impl std::future::Future<Output = Option<Result<LinkIn>>> + Send;
    fn pong(&mut self, payload: Vec<u8>) -> impl std::future::Future<Output = Result<()>> + Send;
}

struct ServerSocket(WebSocket);
impl LinkIo for ServerSocket {
    async fn send(&mut self, text: String) -> Result<()> {
        Ok(self.0.send(AxMessage::Text(text)).await?)
    }
    async fn recv(&mut self) -> Option<Result<LinkIn>> {
        Some(match self.0.recv().await? {
            Ok(AxMessage::Text(text)) => Ok(LinkIn::Text(text)),
            Ok(AxMessage::Ping(bytes)) => Ok(LinkIn::Ping(bytes)),
            Ok(AxMessage::Pong(_)) => Ok(LinkIn::Skip),
            Ok(_) => return None,
            Err(error) => Err(error.into()),
        })
    }
    async fn pong(&mut self, payload: Vec<u8>) -> Result<()> {
        Ok(self.0.send(AxMessage::Pong(payload)).await?)
    }
}

struct ClientSocket(
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>,
);
impl LinkIo for ClientSocket {
    async fn send(&mut self, text: String) -> Result<()> {
        Ok(self.0.send(TungMessage::Text(text)).await?)
    }
    async fn recv(&mut self) -> Option<Result<LinkIn>> {
        Some(match self.0.next().await? {
            Ok(TungMessage::Text(text)) => Ok(LinkIn::Text(text)),
            Ok(TungMessage::Ping(bytes)) => Ok(LinkIn::Ping(bytes)),
            Ok(TungMessage::Pong(_)) => Ok(LinkIn::Skip),
            Ok(_) => return None,
            Err(error) => Err(error.into()),
        })
    }
    async fn pong(&mut self, payload: Vec<u8>) -> Result<()> {
        Ok(self.0.send(TungMessage::Pong(payload)).await?)
    }
}

/// Next text frame within the handshake deadline; pings are answered.
async fn handshake_text<I: LinkIo>(io: &mut I, what: &str) -> Result<String> {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        match tokio::time::timeout_at(deadline, io.recv()).await? {
            Some(Ok(LinkIn::Text(text))) => return Ok(text),
            Some(Ok(LinkIn::Ping(bytes))) => io.pong(bytes).await?,
            Some(Ok(LinkIn::Skip)) => {}
            Some(Err(error)) => return Err(error),
            None => bail!("missing {what}"),
        }
    }
}

/// Exchanges capabilities on a v2 link: ours first, then the peer's.
async fn negotiate<I: LinkIo>(io: &mut I, version: u32) -> Result<DeliveryLink> {
    let mut delivery = DeliveryLink::default();
    if version == 2 {
        io.send(super::wire::encode(&capabilities(), version)?).await?;
        delivery.negotiate(&check_capabilities(&handshake_text(io, "capabilities").await?)?);
    }
    Ok(delivery)
}

/// The accepting side speaks first, so released v1 dialers keep working.
pub(super) async fn accept_handshake<I: LinkIo>(
    hub: &Hub,
    peer: &str,
    io: &mut I,
    version: u32,
) -> Result<DeliveryLink> {
    io.send(super::wire::encode(&initial(hub, version), version)?).await?;
    if hello(&handshake_text(io, "hello").await?, peer)? != version {
        bail!("peer changed negotiated protocol")
    }
    negotiate(io, version).await
}

/// The dialing side waits for the accepter's version choice before replying.
/// `first` carries a hello that was already read to route the channel.
pub(super) async fn dial_handshake<I: LinkIo>(
    hub: &Hub,
    peer: &str,
    io: &mut I,
    first: Option<String>,
) -> Result<(u32, DeliveryLink)> {
    let text = match first {
        Some(text) => text,
        None => handshake_text(io, "hello").await?,
    };
    let version = hello(&text, peer)?;
    io.send(super::wire::encode(&initial(hub, version), version)?).await?;
    Ok((version, negotiate(io, version).await?))
}

/// The negotiated link loop shared by every transport. `allowed` is rechecked on
/// each wake and each inbound frame, so revoking a peer closes its link.
pub(super) async fn run_link<I: LinkIo>(
    hub: &Arc<Hub>,
    peer: &str,
    io: &mut I,
    version: u32,
    mut delivery: DeliveryLink,
    allowed: impl Fn(&Hub) -> bool + Send,
) -> Result<()> {
    hub.remember_cancel_peer(peer, delivery.cancel_enabled)?;
    let mut sent = HashMap::new();
    let mut last_seen = Instant::now();
    let mut tick = tokio::time::interval(FALLBACK_TICK);
    let mut changed = hub.store.changed.subscribe();
    let mut directory = DirectoryPacer::new(delivery.heartbeat);
    if !delivery.heartbeat {
        tracing::info!(
            legacy_fallback = "peer_link.directory_keepalive",
            peer = %peer,
            "peer lacks stream.heartbeat; keeping DIRECTORY_KEEPALIVE"
        );
    }
    loop {
        tokio::select! {
            _ = wake(&mut tick, &mut changed, &hub.link_wake) => {
                if hub.stopped.load(Ordering::Relaxed) || !allowed(hub) { break }
                if last_seen.elapsed() > Duration::from_secs(15) { bail!("peer heartbeat timed out") }
                let mut out = directory.filter(delivery.frames(hub, peer, &mut sent)?);
                if out.is_empty() { out.extend(directory.heartbeat()); }
                for f in out {
                    tokio::time::timeout(Duration::from_secs(10), io.send(super::wire::encode(&f, version)?)).await??;
                }
            }
            msg = io.recv() => match msg {
                Some(Ok(LinkIn::Text(text))) => {
                    if !allowed(hub) { break }
                    last_seen = Instant::now();
                    if let Some(f) = incoming(hub, peer, &text, &mut delivery).await? {
                        tokio::time::timeout(Duration::from_secs(10), io.send(super::wire::encode(&f, version)?)).await??;
                    }
                }
                Some(Ok(LinkIn::Ping(bytes))) => io.pong(bytes).await?,
                Some(Ok(LinkIn::Skip)) => {}
                Some(Err(error)) => return Err(error),
                None => break,
            }
        }
    }
    Ok(())
}

pub(super) async fn upgrade(
    State(hub): State<Arc<Hub>>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> std::result::Result<Response, Error> {
    let peer = headers
        .get("x-kode-node")
        .and_then(|h| h.to_str().ok())
        .unwrap_or("");
    let token = headers
        .get("authorization")
        .and_then(|h| h.to_str().ok())
        .and_then(|s| s.strip_prefix("Bearer "))
        .unwrap_or("");
    let allowed = hub.peer_allowed(peer, token);
    if !allowed {
        return Err(Error(StatusCode::UNAUTHORIZED, "unauthorized peer".into()));
    }
    let version =
        requested_version(&headers).map_err(|e| Error(StatusCode::BAD_REQUEST, e.to_string()))?;
    let peer = peer.to_string();
    let token = token.to_string();
    Ok(ws
        .max_message_size(128 * 1024)
        .max_frame_size(128 * 1024)
        .on_upgrade(move |socket| async move {
            if let Err(e) = serve(&hub, &peer, &token, version, socket).await {
                tracing::debug!(error=%e,"messaging peer disconnected");
            }
            disconnected(&hub, &peer);
        }))
}
async fn serve(
    hub: &Arc<Hub>,
    peer: &str,
    token: &str,
    version: u32,
    socket: WebSocket,
) -> Result<()> {
    let mut io = ServerSocket(socket);
    let delivery = accept_handshake(hub, peer, &mut io, version).await?;
    run_link(hub, peer, &mut io, version, delivery, |hub| hub.peer_allowed(peer, token)).await
}
pub(super) fn connect(hub: Arc<Hub>, peer: Peer) {
    tokio::spawn(async move {
        let mut backoff = 1;
        while !hub.stopped.load(Ordering::Relaxed)
            && hub.peer_allowed(&peer.node_id, &peer.link_token)
        {
            let mut tunnel = None;
            let url = if let Some(ssh) = &peer.ssh {
                match super::ssh::Tunnel::start(ssh).await {
                    Ok(t) => {
                        let u = t.url.clone();
                        tunnel = Some(t);
                        u
                    }
                    Err(e) => {
                        tracing::debug!(error=%e,"messaging SSH unavailable");
                        tokio::time::sleep(Duration::from_secs(backoff)).await;
                        backoff = (backoff * 2).min(30);
                        continue;
                    }
                }
            } else {
                peer.url.clone().expect("initiating peer URL")
            };
            if let Err(e) = dial(&hub, &peer, &url).await {
                tracing::debug!(error=%e,peer=%peer.node_id,"messaging link reconnecting");
            }
            disconnected(&hub, &peer.node_id);
            if let Some(t) = &mut tunnel {
                t.close().await;
            }
            tokio::time::sleep(Duration::from_secs(backoff)).await;
            backoff = (backoff * 2).min(30);
        }
    });
}
async fn dial(hub: &Arc<Hub>, peer: &Peer, url: &str) -> Result<()> {
    validate_url(url)?;
    let ws =
        format!("{}/api/v1/messaging/link", url.trim_end_matches('/')).replacen("http", "ws", 1);
    let mut request = ws.into_client_request()?;
    request.headers_mut().insert(
        "authorization",
        format!("Bearer {}", peer.link_token).parse()?,
    );
    request
        .headers_mut()
        .insert("x-kode-node", hub.node_id().parse()?);
    request.headers_mut().insert(PROTOCOL_HEADER, "2".parse()?);
    let (socket, _) = tokio::time::timeout(
        Duration::from_secs(10),
        tokio_tungstenite::connect_async(request),
    )
    .await??;
    let mut io = ClientSocket(socket);
    // Released v1 servers send Hello first. Wait for their choice before replying.
    let (version, delivery) = dial_handshake(hub, &peer.node_id, &mut io, None).await?;
    run_link(hub, &peer.node_id, &mut io, version, delivery, |hub| {
        hub.peer_allowed(&peer.node_id, &peer.link_token)
    })
    .await
}

#[cfg(test)]
mod protocol_tests {
    use super::*;
    use serde_json::json;
    const TOKEN: &str = "isolated-protocol-fixture-secret-32-bytes";
    fn fixture() -> (Arc<Hub>, Arc<crate::Ctx>, tempfile::TempDir) {
        let root = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(kode_core::config::Config::default(), "test-admin".into());
        let hub = Hub::open(
            super::super::Config {
                node_id: "new".into(),
                database: root.path().join("messages.sqlite"),
                peers: vec![Peer {
                    node_id: "old".into(),
                    link_token: TOKEN.into(),
                    url: None,
                    ssh: None,
                }],
            },
            &ctx,
        )
        .unwrap();
        (hub, ctx, root)
    }
    #[test]
    fn negotiation_validates_identity_versions_and_bounded_capabilities() {
        assert_eq!(requested_version(&HeaderMap::new()).unwrap(), 1);
        let mut headers = HeaderMap::new();
        headers.insert(PROTOCOL_HEADER, "2".parse().unwrap());
        assert_eq!(requested_version(&headers).unwrap(), 2);
        headers.insert(PROTOCOL_HEADER, "3".parse().unwrap());
        assert!(requested_version(&headers).is_err());
        assert_eq!(
            hello(r#"{"type":"hello","node_id":"peer","version":2}"#, "peer").unwrap(),
            2
        );
        assert!(hello(
            r#"{"type":"hello","node_id":"foreign","version":2}"#,
            "peer"
        )
        .is_err());
        assert!(hello(r#"{"type":"hello","node_id":"peer","version":3}"#, "peer").is_err());
        assert!(check_capabilities(r#"{"type":"directory","sessions":[]}"#).is_err());
        assert!(check_capabilities(r#"{"type":"capabilities","features":["x","x"]}"#).is_err());
        assert!(check_capabilities(
            &json!({"type":"capabilities","features":vec!["x";65]}).to_string()
        )
        .is_err());
        assert_eq!(
            check_capabilities(&serde_json::to_string(&capabilities()).unwrap()).unwrap(),
            [PA_DISPATCH_FEATURE, PA_DISPATCH_RELATION_FEATURE, MESSAGE_RELATION_FEATURE, DELIVERY_FEATURE, CANCEL_FEATURE, MESSAGE_TITLE_FEATURE, QUEUED_MESSAGE_FEATURE, SESSION_IMAGE_FEATURE, AGENT_CONFIGURATION_FEATURE, SESSION_ARCHIVE_FEATURE, DIRECTORY_ARCHIVE_FEATURE, DELEGATION_CONFIGURATION_FEATURE, kode_protocol::FEATURE_STREAM_HEARTBEAT]
        );
        let mut negotiated = DeliveryLink::default();
        negotiated.negotiate(&check_capabilities(&serde_json::to_string(&capabilities()).unwrap()).unwrap());
        assert!(negotiated.heartbeat);
        assert!(!DeliveryLink::default().heartbeat);
    }

    #[test]
    fn oversized_directory_keeps_active_sessions_and_fits_both_link_versions() {
        let mut sessions: Vec<_> = (0..3365).map(|id| SessionInfo {
            address: Address { node_id: "node".into(), session_id: format!("session-{id}") },
            title: "目录会话".repeat(30),
            runtime: "dsh".into(),
            online: false,
            archived: false,
            updated_at: id,
        }).collect();
        sessions[0].online = true;
        let original = sessions.len();
        let sessions = bounded_directory(sessions).unwrap();
        assert!(sessions.len() < original);
        assert_eq!(sessions[0].address.session_id, "session-0");
        assert!(sessions[1].updated_at > sessions.last().unwrap().updated_at);
        let frame = Frame::Directory { sessions };
        for version in [1, 2] {
            assert!(super::super::wire::encode(&frame, version).unwrap().len() <= MAX_LINK_FRAME_BYTES);
        }
    }

    #[test]
    fn capable_peers_use_heartbeat_instead_of_repeating_the_directory() {
        let directory = || Frame::Directory { sessions: vec![] };
        let mut capable = DirectoryPacer::new(true);
        assert_eq!(capable.filter(vec![directory()]).len(), 1);
        assert!(capable.filter(vec![directory()]).is_empty());
        assert!(capable.filter(vec![directory()]).is_empty());
        let hb = capable.heartbeat().expect("capable peer gets a heartbeat");
        assert!(matches!(hb, Frame::Heartbeat { seq: 1, ts } if ts > 0));
        assert!(capable.heartbeat().is_none(), "heartbeat is paced");
        // A real directory change is still sent immediately.
        let changed = Frame::Directory {
            sessions: vec![SessionInfo {
                address: Address { node_id: "new".into(), session_id: "worker".into() },
                title: "Worker".into(), runtime: "dsh".into(), online: true, archived: false, updated_at: 1,
            }],
        };
        assert_eq!(capable.filter(vec![changed.clone(), directory()]).len(), 2);

        // Legacy peers keep the 5 s full-directory keepalive.
        let mut legacy = DirectoryPacer::new(false);
        assert_eq!(legacy.filter(vec![directory()]).len(), 1);
        assert!(legacy.filter(vec![directory()]).is_empty());
        assert!(legacy.heartbeat().is_none());
    }

    #[tokio::test]
    async fn archive_command_is_sent_only_after_peer_negotiates_support() {
        let (hub, _ctx, _root) = fixture();
        let command = super::super::workspaces::Command::ArchiveSession {
            source_session: "parent".into(),
            session_id: "helper".into(),
            completion: None,
        };
        let (reply, mut response) = tokio::sync::oneshot::channel();
        hub.workspace_pending.lock().insert("legacy-archive".into(), ("old".into(), command.clone(), reply));
        let mut peer = DeliveryLink::default();
        let frames = peer.frames(&hub, "old", &mut HashMap::new()).unwrap();
        assert!(!frames.iter().any(|frame| matches!(frame, Frame::WorkspaceRequest { .. })));
        assert!(response.try_recv().unwrap().unwrap_err().contains("Update the remote Kode service"));

        let (reply, _response) = tokio::sync::oneshot::channel();
        hub.workspace_pending.lock().insert("supported-archive".into(), ("old".into(), command, reply));
        peer.negotiate(&[SESSION_ARCHIVE_FEATURE.into()]);
        let frames = peer.frames(&hub, "old", &mut HashMap::new()).unwrap();
        assert!(frames.iter().any(|frame| matches!(frame,
            Frame::WorkspaceRequest { id, command: super::super::workspaces::Command::ArchiveSession { session_id, .. } }
                if id == "supported-archive" && session_id == "helper"
        )));
    }

    #[tokio::test]
    async fn legacy_peer_directory_omits_archive_field_and_archived_rows() {
        let (hub, _ctx, _root) = fixture();
        for id in ["active", "archived"] {
            hub.store.register(RegisterRequest {
                session_id: id.into(), title: id.into(), runtime: "dsh".into(), owner_token: None,
            }).unwrap();
        }
        hub.store.save_document("workspaces", 0, json!({"global":{"archivedSessionIds":["archived"]}})).unwrap();
        let mut peer = DeliveryLink::default();
        peer.negotiate(&[SESSION_ARCHIVE_FEATURE.into()]);
        let directory = |peer: &mut DeliveryLink, version| {
            let frames = peer.frames(&hub, "old", &mut HashMap::new()).unwrap();
            serde_json::from_str::<serde_json::Value>(&super::super::wire::encode(&frames[0], version).unwrap()).unwrap()
        };
        for version in [1, 2] {
            let directory = directory(&mut peer, version);
            let rows = directory["sessions"].as_array().unwrap();
            assert_eq!(rows.len(), 1);
            assert_eq!(rows[0]["address"]["session_id"], "active");
            assert!(rows[0].get("archived").is_none());
        }
        peer.negotiate(&[DIRECTORY_ARCHIVE_FEATURE.into()]);
        assert!(directory(&mut peer, 2)["sessions"].as_array().unwrap()
            .iter().any(|row| row["address"]["session_id"] == "archived" && row["archived"] == true));
    }

    #[tokio::test]
    async fn reconnect_replays_terminal_receipts_without_redelivering_messages() {
        let (hub, _ctx, _root) = fixture();
        let message = Message {
            relation: None,
            id: "completed-message".into(),
            source: Address {
                node_id: "old".into(),
                session_id: "sender".into(),
            },
            target: Address {
                node_id: "new".into(),
                session_id: "worker".into(),
            },
            content: "fixture".into(),
            images: vec![],
            title: None,
            idempotency_key: "receipt-replay".into(),
            in_reply_to: None,
            interrupt: true,
            hop_count: 0,
            delegation_chain: Vec::new(),
            created_at: now(),
            expires_at: now() + 60_000,
            status: Status::Accepted,
            detail: None,
        };
        hub.store.insert(message).unwrap();
        hub.observe_delivery(
            "completed-message",
            super::super::delivery::Observation {
                session_id: "worker".into(),
                input_id: "stable-input".into(),
                phase: super::super::delivery::Phase::Prepared,
                event_seq: None,
            },
        )
        .unwrap();
        let legacy = DeliveryLink::default()
            .frames(&hub, "old", &mut HashMap::new())
            .unwrap();
        assert!(!legacy.iter().any(|f| matches!(
            f,
            Frame::DeliveryBatch { .. } | Frame::InputCancellation { .. }
        )));
        assert!(incoming(
            &hub,
            "old",
            r#"{"type":"delivery_ack","through":1}"#,
            &mut DeliveryLink::default()
        )
        .await
        .is_err());
        let control = Frame::InputCancellation {
            record: super::super::cancellation::Record {
                message_id: "message".into(),
                session_id: "worker".into(),
                input_id: "input".into(),
                state: super::super::cancellation::State::Requested,
                reason: None,
                updated_at: 1,
            },
        };
        assert!(incoming(
            &hub,
            "old",
            &serde_json::to_string(&control).unwrap(),
            &mut DeliveryLink::default()
        )
        .await
        .is_err());

        let mut sent = HashMap::new();
        assert!(frames(&hub, "old", &mut sent, false)
            .unwrap()
            .iter()
            .any(|f| matches!(
                f,
                Frame::Receipt {
                    status: Status::Accepted,
                    ..
                }
            )));
        assert!(!frames(&hub, "old", &mut sent, false)
            .unwrap()
            .iter()
            .any(|f| matches!(f, Frame::Receipt { .. })));
        let replay = frames(&hub, "old", &mut HashMap::new(), false).unwrap();
        assert!(replay.iter().any(|f| matches!(
            f,
            Frame::Receipt {
                status: Status::Accepted,
                ..
            }
        )));
        assert!(!replay.iter().any(|f| matches!(f, Frame::Message { .. })));
    }
    #[tokio::test]
    async fn new_client_waits_for_legacy_hello_and_never_sends_capabilities() {
        let (hub, _ctx, _root) = fixture();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            ws.send(TungMessage::Text(
                json!({"type":"hello","node_id":"old","version":1}).to_string(),
            ))
            .await
            .unwrap();
            let response = ws.next().await.unwrap().unwrap().into_text().unwrap();
            assert_eq!(
                serde_json::from_str::<serde_json::Value>(&response).unwrap(),
                json!({"type":"hello","node_id":"new","version":1})
            );
            let data = ws.next().await.unwrap().unwrap().into_text().unwrap();
            assert_eq!(
                serde_json::from_str::<serde_json::Value>(&data).unwrap(),
                json!({"type":"directory","sessions":[]})
            );
            ws.close(None).await.unwrap();
        });
        let peer = hub.peers()[0].clone();
        tokio::time::timeout(Duration::from_secs(5), dial(&hub, &peer, &url))
            .await
            .unwrap()
            .unwrap();
        server.await.unwrap();
    }
    #[tokio::test]
    async fn queue_only_is_sent_to_capable_peers_and_rejected_for_legacy_peers() {
        let (hub, _ctx, _root) = fixture();
        hub.store.register(RegisterRequest {
            session_id: "worker".into(), title: "Test".into(), runtime: "dsh".into(), owner_token: None,
        }).unwrap();
        let req = SendRequest {
            relation: None,
            source: None, target: Address { node_id: "old".into(), session_id: "other".into() },
            content: "After this turn".into(), title: None, idempotency_key: "queue".into(),
            in_reply_to: None, interrupt: false, ttl_seconds: 300,
        };
        let message = hub.send("worker", req).unwrap();
        let mut link = DeliveryLink::default();
        link.negotiate(&[QUEUED_MESSAGE_FEATURE.into()]);
        let frames = link.frames(&hub, "old", &mut HashMap::new()).unwrap();
        assert!(frames.iter().any(|f| matches!(f, Frame::Message { message } if !message.interrupt)));
        let frames = DeliveryLink::default().frames(&hub, "old", &mut HashMap::new()).unwrap();
        assert!(!frames.iter().any(|f| matches!(f, Frame::Message { .. })));
        assert_eq!(hub.store.get(&message.id).unwrap().unwrap().status, Status::Rejected);
    }
    #[tokio::test]
    async fn new_server_preserves_legacy_wire_and_requires_v2_capabilities() {
        let (hub, _ctx, _root) = fixture();
        let registered = hub
            .store
            .register(RegisterRequest {
                session_id: "worker".into(),
                title: "Fixture".into(),
                runtime: "dsh".into(),
                owner_token: None,
            })
            .unwrap();
        let message = hub.send("worker", SendRequest {
            relation: None,
            source: None,
            target: Address { node_id: "old".into(), session_id: "other".into() },
            content: "Inspect this fixture".into(),
            title: Some("Fixture review".into()),
            idempotency_key: "title-negotiation".into(),
            in_reply_to: None,
            interrupt: true,
            ttl_seconds: 300,
        }).unwrap();
        let expected = json!({"type":"directory","sessions":[{"address":{"node_id":"new","session_id":"worker"},"title":"Fixture","runtime":"dsh","online":true,"updated_at":registered.session.updated_at}]});
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!(
            "ws://{}/api/v1/messaging/link",
            listener.local_addr().unwrap()
        );
        let router = hub.router();
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        for (version, wants_title) in [(1, false), (2, false), (2, true)] {
            let mut request = url.clone().into_client_request().unwrap();
            request
                .headers_mut()
                .insert("authorization", format!("Bearer {TOKEN}").parse().unwrap());
            request
                .headers_mut()
                .insert("x-kode-node", "old".parse().unwrap());
            if version == 2 {
                request
                    .headers_mut()
                    .insert(PROTOCOL_HEADER, "2".parse().unwrap());
            }
            let (mut ws, _) = tokio_tungstenite::connect_async(request).await.unwrap();
            let greeting = ws.next().await.unwrap().unwrap().into_text().unwrap();
            assert_eq!(hello(&greeting, "new").unwrap(), version);
            ws.send(TungMessage::Text(
                json!({"type":"hello","node_id":"old","version":version}).to_string(),
            ))
            .await
            .unwrap();
            if version == 2 {
                let caps = ws.next().await.unwrap().unwrap().into_text().unwrap();
                assert_eq!(
                    check_capabilities(&caps).unwrap(),
                    [PA_DISPATCH_FEATURE, PA_DISPATCH_RELATION_FEATURE, MESSAGE_RELATION_FEATURE, DELIVERY_FEATURE, CANCEL_FEATURE, MESSAGE_TITLE_FEATURE, QUEUED_MESSAGE_FEATURE, SESSION_IMAGE_FEATURE, AGENT_CONFIGURATION_FEATURE, SESSION_ARCHIVE_FEATURE, DIRECTORY_ARCHIVE_FEATURE, DELEGATION_CONFIGURATION_FEATURE, kode_protocol::FEATURE_STREAM_HEARTBEAT]
                );
                assert!(tokio::time::timeout(Duration::from_millis(50), ws.next())
                    .await
                    .is_err());
                let mut flags = vec![DELIVERY_FEATURE, CANCEL_FEATURE];
                if wants_title {
                    flags.push(MESSAGE_TITLE_FEATURE);
                }
                ws.send(TungMessage::Text(
                    json!({"type":"capabilities","features":flags}).to_string(),
                ))
                .await
                .unwrap();
            }
            let data = tokio::time::timeout(Duration::from_secs(2), ws.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap()
                .into_text()
                .unwrap();
            assert_eq!(
                serde_json::from_str::<serde_json::Value>(&data).unwrap(),
                expected
            );
            let wire_message = tokio::time::timeout(Duration::from_secs(2), ws.next())
                .await.unwrap().unwrap().unwrap().into_text().unwrap();
            let wire_message: serde_json::Value = serde_json::from_str(&wire_message).unwrap();
            assert_eq!(wire_message["message"]["id"], message.id);
            assert_eq!(wire_message["message"]["content"], message.content);
            assert_eq!(wire_message["message"].get("title").and_then(|title| title.as_str()),
                       if wants_title { message.title.as_deref() } else { None });
            ws.close(None).await.unwrap();
        }
        hub.shutdown();
        server.abort();
    }
}
