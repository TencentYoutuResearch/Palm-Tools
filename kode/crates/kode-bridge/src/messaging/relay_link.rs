//! `peer.link.v1`: messaging links tunnelled through the cloud agent socket.
//!
//! Devices of one account that have no direct URL or SSH route still share the
//! cloud agent WebSocket. Each declares `peer.link.v1` and its messaging node id
//! in the agent hello; the center forwards opaque frames between them and
//! pushes `peer.state` presence. This module turns one forwarding channel into a
//! `LinkIo`, so the ordinary link loop (hello, capabilities, messages, receipts,
//! idempotent replay) runs unchanged on top.
//!
//! Identity: a device is only trusted as the node id it announced to the
//! center, and the link hello must name that same id. Cloud peers are derived
//! in memory from presence and are never written to `managed-peers`; a node id
//! that a direct/SSH peer already owns is never routed over the cloud.
//!
//! Roles: the device with the smaller device id dials (opens a fresh channel
//! and speaks the accepting side's hello first), the other answers. A new
//! channel from the same device replaces the previous one, exactly like a new
//! WebSocket from a reconnecting dialer.
use super::{link, model::valid_id, Hub};
use anyhow::{anyhow, bail, Result};
use kode_relay_protocol::{AgentFrame, ServerFrame, MAX_PEER_FRAME_BYTES};
use parking_lot::Mutex;
use serde_json::Value;
use std::{
    collections::{HashMap, HashSet},
    sync::{atomic::Ordering, Arc, Weak},
    time::Duration,
};
use tokio::sync::{mpsc, watch};

enum Inbound {
    Text(String),
    Unsupported,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Remote {
    node_id: Option<String>,
    online: bool,
}

#[derive(Default)]
struct State {
    /// Agent socket sink while the cloud connection is up.
    outbound: Option<mpsc::UnboundedSender<AgentFrame>>,
    self_device: Option<String>,
    /// Messaging node id this device announces; `None` disables the feature.
    announce: Option<String>,
    hub: Weak<Hub>,
    /// Presence learned from `peer.state`, kept across our own reconnects so
    /// queued messages stay addressable while the cloud socket is down.
    devices: HashMap<String, Remote>,
    channels: HashMap<(String, String), mpsc::UnboundedSender<Inbound>>,
    /// Devices with a running dialer task.
    dialing: HashSet<String>,
    /// Devices that answered `peer.unsupported`; cleared when they reconnect.
    unsupported: HashSet<String>,
    seq: u64,
}

pub struct PeerRelay {
    state: Mutex<State>,
    /// Bumped on presence, attach/detach and declaration changes.
    changed: watch::Sender<u64>,
}

impl Default for PeerRelay {
    fn default() -> Self {
        Self {
            state: Mutex::new(State::default()),
            changed: watch::channel(0).0,
        }
    }
}

/// A cloud route to one messaging node.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct CloudPeer {
    pub node_id: String,
    pub device_id: String,
    pub online: bool,
}

impl PeerRelay {
    fn bump(&self) {
        self.changed.send_modify(|n| *n += 1);
    }

    pub fn subscribe(&self) -> watch::Receiver<u64> {
        self.changed.subscribe()
    }

    /// Node id to declare in the agent hello, or `None` while no messaging hub
    /// has enabled cloud peers.
    pub fn declaration(&self) -> Option<String> {
        self.state.lock().announce.clone()
    }

    pub(super) fn enable(&self, hub: &Arc<Hub>, node_id: &str) {
        {
            let mut state = self.state.lock();
            if state.announce.as_deref() == Some(node_id) && state.hub.upgrade().is_some() {
                return;
            }
            state.announce = Some(node_id.into());
            state.hub = Arc::downgrade(hub);
        }
        self.bump();
    }

    pub(super) fn disable(&self) {
        {
            let mut state = self.state.lock();
            if state.announce.is_none() {
                return;
            }
            state.announce = None;
            state.hub = Weak::new();
            // Dropping the senders ends every relay link.
            state.channels.clear();
        }
        self.bump();
    }

    /// The agent socket is up under `device_id`; frames for peers go to the
    /// returned receiver.
    pub fn attach(&self, device_id: &str) -> mpsc::UnboundedReceiver<AgentFrame> {
        let (tx, rx) = mpsc::unbounded_channel();
        {
            let mut state = self.state.lock();
            state.outbound = Some(tx);
            state.self_device = Some(device_id.into());
            // The center re-sends the roster after our hello.
            state.channels.clear();
            for remote in state.devices.values_mut() {
                remote.online = false;
            }
        }
        self.bump();
        rx
    }

    /// The agent socket closed: every relay link is disconnected and queued
    /// messages wait for the next attach.
    pub fn detach(&self) {
        {
            let mut state = self.state.lock();
            state.outbound = None;
            state.channels.clear();
            for remote in state.devices.values_mut() {
                remote.online = false;
            }
        }
        self.bump();
    }

    /// Routes one `peer.*` server frame. Returns false for every other frame.
    pub fn deliver(self: &Arc<Self>, frame: &ServerFrame) -> bool {
        match frame {
            ServerFrame::PeerState {
                device,
                online,
                messaging_node_id,
            } => {
                {
                    let mut state = self.state.lock();
                    let node_id = messaging_node_id.clone().filter(|id| valid_id(id));
                    if *online {
                        state.unsupported.remove(device);
                    } else {
                        // The peer's channels are gone with its socket.
                        state.channels.retain(|(d, _), _| d != device);
                    }
                    let remote = state.devices.entry(device.clone()).or_insert(Remote {
                        node_id: None,
                        online: false,
                    });
                    remote.online = *online;
                    if node_id.is_some() {
                        remote.node_id = node_id;
                    }
                }
                self.bump();
                true
            }
            ServerFrame::PeerUnsupported {
                to_device, channel, ..
            } => {
                let mut state = self.state.lock();
                state.unsupported.insert(to_device.clone());
                if let Some(tx) = state.channels.get(&(to_device.clone(), channel.clone())) {
                    let _ = tx.send(Inbound::Unsupported);
                }
                true
            }
            ServerFrame::PeerFrame {
                from_device,
                channel,
                data,
                ..
            } => {
                let Value::String(text) = data else {
                    tracing::debug!(%from_device, "non-text peer frame dropped");
                    return true;
                };
                self.inbound(from_device, channel, text.clone());
                true
            }
            _ => false,
        }
    }

    fn inbound(self: &Arc<Self>, from: &str, channel: &str, text: String) {
        let key = (from.to_owned(), channel.to_owned());
        let mut state = self.state.lock();
        if let Some(tx) = state.channels.get(&key) {
            let _ = tx.send(Inbound::Text(text));
            return;
        }
        // Only the answering side accepts new channels; a dialer ignores
        // frames for a channel it already abandoned.
        let Some(own) = state.self_device.clone() else {
            return;
        };
        if own.as_str() < from {
            return;
        }
        if !matches!(
            serde_json::from_str::<super::model::Frame>(&text),
            Ok(super::model::Frame::Hello { .. })
        ) {
            return;
        }
        let Some(hub) = state.hub.upgrade() else {
            return;
        };
        let Some(peer) = route_for_device(&state, &hub, from) else {
            tracing::debug!(%from, "peer channel from a device without a cloud route");
            return;
        };
        // A new channel from the dialer replaces its previous one.
        state.channels.retain(|(d, _), _| d != from);
        let (tx, rx) = mpsc::unbounded_channel();
        let _ = tx.send(Inbound::Text(text));
        state.channels.insert(key, tx);
        drop(state);
        let io = RelayIo {
            relay: self.clone(),
            device: from.into(),
            channel: channel.into(),
            rx,
        };
        tokio::spawn(answer(hub, self.clone(), peer.node_id, peer.device_id, io));
    }

    fn open(self: &Arc<Self>, device: &str) -> Option<RelayIo> {
        let mut state = self.state.lock();
        state.outbound.as_ref()?;
        let channel = format!("m.{}", uuid::Uuid::new_v4().simple());
        let (tx, rx) = mpsc::unbounded_channel();
        state.channels.insert((device.into(), channel.clone()), tx);
        Some(RelayIo {
            relay: self.clone(),
            device: device.into(),
            channel,
            rx,
        })
    }

    fn send(&self, device: &str, channel: &str, text: String) -> Result<()> {
        if text.len() > MAX_PEER_FRAME_BYTES - 64 {
            bail!("peer frame too large for the cloud relay")
        }
        let mut state = self.state.lock();
        if !state
            .channels
            .contains_key(&(device.into(), channel.into()))
        {
            bail!("cloud relay channel closed")
        }
        state.seq += 1;
        let frame = AgentFrame::PeerFrame {
            to_device: device.into(),
            channel: channel.into(),
            seq: state.seq,
            data: Value::String(text),
        };
        state
            .outbound
            .as_ref()
            .ok_or_else(|| anyhow!("cloud relay disconnected"))?
            .send(frame)
            .map_err(|_| anyhow!("cloud relay disconnected"))
    }

    fn close(&self, device: &str, channel: &str) {
        self.state
            .lock()
            .channels
            .remove(&(device.into(), channel.into()));
    }

    /// Every cloud route this hub may use, honoring direct/SSH precedence.
    pub(crate) fn routes(&self, hub: &Hub) -> Vec<CloudPeer> {
        let state = self.state.lock();
        if state.announce.is_none() {
            return vec![];
        }
        let mut out: Vec<CloudPeer> = state
            .devices
            .keys()
            .filter_map(|device| route_for_device(&state, hub, device))
            .collect();
        out.sort_by(|a, b| a.node_id.cmp(&b.node_id));
        out
    }

    pub(crate) fn route(&self, hub: &Hub, node_id: &str) -> Option<CloudPeer> {
        self.routes(hub)
            .into_iter()
            .find(|peer| peer.node_id == node_id)
    }

    /// Whether a cloud device that maps to `node_id` answered `peer.unsupported`.
    pub(crate) fn unsupported(&self, device_id: &str) -> bool {
        self.state.lock().unsupported.contains(device_id)
    }
}

/// A device is a cloud peer only while exactly one device claims its node id,
/// the id is not ours, and no direct/SSH peer owns it.
fn route_for_device(state: &State, hub: &Hub, device: &str) -> Option<CloudPeer> {
    let remote = state.devices.get(device)?;
    let node_id = remote.node_id.as_deref()?;
    if Some(device) == state.self_device.as_deref()
        || node_id == hub.node_id()
        || !valid_id(node_id)
        || hub.peers().iter().any(|peer| peer.node_id == node_id)
    {
        return None;
    }
    let claims = state
        .devices
        .values()
        .filter(|other| other.node_id.as_deref() == Some(node_id))
        .count();
    if claims != 1 {
        tracing::warn!(%node_id, claims, "messaging node id claimed by several cloud devices; refusing to route");
        return None;
    }
    Some(CloudPeer {
        node_id: node_id.into(),
        device_id: device.into(),
        online: remote.online,
    })
}

struct RelayIo {
    relay: Arc<PeerRelay>,
    device: String,
    channel: String,
    rx: mpsc::UnboundedReceiver<Inbound>,
}

impl Drop for RelayIo {
    fn drop(&mut self) {
        self.relay.close(&self.device, &self.channel);
    }
}

impl link::LinkIo for RelayIo {
    async fn send(&mut self, text: String) -> Result<()> {
        self.relay.send(&self.device, &self.channel, text)
    }
    async fn recv(&mut self) -> Option<Result<link::LinkIn>> {
        match self.rx.recv().await? {
            Inbound::Text(text) => Some(Ok(link::LinkIn::Text(text))),
            Inbound::Unsupported => Some(Err(anyhow!("peer device does not support peer.link.v1"))),
        }
    }
    async fn pong(&mut self, _payload: Vec<u8>) -> Result<()> {
        Ok(())
    }
}

/// A cloud link stays open only while the device still owns that node id.
fn still_routed(relay: &PeerRelay, hub: &Hub, node_id: &str, device_id: &str) -> bool {
    relay
        .route(hub, node_id)
        .is_some_and(|peer| peer.device_id == device_id && peer.online)
}

async fn answer(
    hub: Arc<Hub>,
    relay: Arc<PeerRelay>,
    node_id: String,
    device_id: String,
    mut io: RelayIo,
) {
    let result = async {
        let (version, delivery) = link::dial_handshake(&hub, &node_id, &mut io, None).await?;
        if version != 2 {
            bail!("cloud relay links require messaging v2")
        }
        link::run_link(&hub, &node_id, &mut io, version, delivery, |hub| {
            still_routed(&relay, hub, &node_id, &device_id)
        })
        .await
    }
    .await;
    if let Err(error) = result {
        tracing::debug!(%error, node = %node_id, "cloud messaging link closed");
    }
    link::disconnected(&hub, &node_id);
}

async fn dial(hub: Arc<Hub>, relay: Arc<PeerRelay>, peer: CloudPeer) {
    let mut backoff = 1;
    while !hub.stopped.load(Ordering::Relaxed)
        && still_routed(&relay, &hub, &peer.node_id, &peer.device_id)
        && !relay.unsupported(&peer.device_id)
    {
        let Some(mut io) = relay.open(&peer.device_id) else {
            break;
        };
        let result = async {
            let delivery = link::accept_handshake(&hub, &peer.node_id, &mut io, 2).await?;
            link::run_link(&hub, &peer.node_id, &mut io, 2, delivery, |hub| {
                still_routed(&relay, hub, &peer.node_id, &peer.device_id)
            })
            .await
        }
        .await;
        drop(io);
        link::disconnected(&hub, &peer.node_id);
        match result {
            Ok(()) => backoff = 1,
            Err(error) => {
                tracing::debug!(%error, node = %peer.node_id, "cloud messaging link reconnecting")
            }
        }
        tokio::time::sleep(Duration::from_secs(backoff)).await;
        backoff = (backoff * 2).min(30);
    }
    relay.state.lock().dialing.remove(&peer.device_id);
}

/// Starts a dialer for every online cloud peer this device is responsible for.
pub(super) fn spawn_supervisor(hub: &Arc<Hub>, relay: Arc<PeerRelay>) {
    let weak = Arc::downgrade(hub);
    let mut changed = relay.subscribe();
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_secs(5));
        loop {
            let Some(hub) = weak.upgrade() else { break };
            if hub.stopped.load(Ordering::Relaxed) {
                break;
            }
            let enabled = super::integrations::settings(&hub).is_ok_and(|s| s.cloud_peers_enabled);
            if enabled {
                relay.enable(&hub, hub.node_id());
            } else {
                relay.disable();
            }
            let own = relay.state.lock().self_device.clone();
            for peer in relay.routes(&hub) {
                let Some(own) = own.as_deref() else { break };
                if !peer.online
                    || own >= peer.device_id.as_str()
                    || relay.unsupported(&peer.device_id)
                {
                    continue;
                }
                if !relay.state.lock().dialing.insert(peer.device_id.clone()) {
                    continue;
                }
                tokio::spawn(dial(hub.clone(), relay.clone(), peer));
            }
            drop(hub);
            tokio::select! {
                _ = tick.tick() => {}
                changed = changed.changed() => if changed.is_err() { break },
            }
        }
    });
}

impl Hub {
    /// Adds `dto.messaging_session_id` to cloud session snapshots so a peer can
    /// address a session it only knows by its cloud row. Only ids registered in
    /// this hub's directory are published; unknown rows stay unannotated.
    pub(crate) fn annotate_messaging_sessions(&self, snapshots: &mut [Value]) {
        let Ok(sessions) = self.store.sessions() else {
            return;
        };
        let registered: HashSet<String> =
            sessions.into_iter().map(|s| s.address.session_id).collect();
        let native: HashMap<u64, String> = self
            .native
            .lock()
            .iter()
            .map(|(sid, id)| (*id, sid.clone()))
            .collect();
        for snapshot in snapshots {
            let Some(local_id) = snapshot["local_id"].as_u64() else {
                continue;
            };
            let dto = &snapshot["dto"];
            let mut candidates: Vec<String> = native.get(&local_id).cloned().into_iter().collect();
            if let Some(id) = dto["runtime_session_id"].as_str() {
                candidates.push(id.into());
            }
            candidates.push(format!("kode:runtime:gui:{local_id}"));
            if let (Some(backend), Some(uuid)) =
                (dto["backend_key"].as_str(), dto["session_uuid"].as_str())
            {
                candidates.push(format!("kode:{backend}:{uuid}"));
            }
            if let Some(id) = candidates.into_iter().find(|id| registered.contains(id)) {
                if let Some(dto) = snapshot["dto"].as_object_mut() {
                    dto.insert("messaging_session_id".into(), Value::String(id));
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn presence_builds_routes_and_rejects_duplicate_claims() {
        let ctx = crate::build_test_ctx(kode_core::config::Config::default(), "test-admin".into());
        let root = tempfile::tempdir().unwrap();
        let hub = Hub::open(
            super::super::Config {
                node_id: "node-a".into(),
                database: root.path().join("messages.sqlite"),
                peers: vec![],
            },
            &ctx,
        )
        .unwrap();
        let relay = Arc::new(PeerRelay::default());
        relay.enable(&hub, "node-a");
        let _rx = relay.attach("dev-a");
        let state = |device: &str, node: Option<&str>, online: bool| ServerFrame::PeerState {
            device: device.into(),
            online,
            messaging_node_id: node.map(str::to_owned),
        };
        assert!(relay.deliver(&state("dev-b", Some("node-b"), true)));
        assert_eq!(
            relay.routes(&hub),
            vec![CloudPeer {
                node_id: "node-b".into(),
                device_id: "dev-b".into(),
                online: true
            }]
        );
        // Claiming our own node id never produces a route.
        relay.deliver(&state("dev-c", Some("node-a"), true));
        assert_eq!(relay.routes(&hub).len(), 1);
        // A second device claiming node-b makes the identity ambiguous.
        relay.deliver(&state("dev-d", Some("node-b"), true));
        assert!(relay.route(&hub, "node-b").is_none());
        relay.deliver(&state("dev-d", Some("node-d"), false));
        assert!(relay.route(&hub, "node-b").is_some());
        // Our socket dropping keeps routes addressable but offline.
        relay.detach();
        assert!(relay.route(&hub, "node-b").is_some_and(|p| !p.online));
        relay.disable();
        assert!(relay.routes(&hub).is_empty());
        assert!(!relay.deliver(&ServerFrame::Pong));
        hub.shutdown();
    }
}
