//! Administrator-facing directory. Only NodeInfo can cross the listing boundary.
use crate::{
    backend_caps,
    cloud_sync::{self, BackendKind, CloudSyncManager, CloudSyncStatus},
    messaging::{Hub, SshConfig},
    remote_devices, worker_inventory, Ctx,
};
use axum::{
    extract::{OriginalUri, Path, Query},
    http::{header, HeaderMap, Method, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Extension, Json, Router,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::HashMap, sync::Arc, time::Duration};

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct DirectTransportInfo {
    pub url: String,
}
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct SshTransportInfo {
    pub host: String,
    pub port: u16,
    pub remote_port: u16,
}
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct CloudTransportInfo {
    pub kind: String,
    pub device_id: String,
}
#[derive(Default, Serialize, Deserialize, Clone, Debug)]
pub struct NodeTransports {
    pub local: bool,
    pub direct: Option<DirectTransportInfo>,
    pub ssh: Option<SshTransportInfo>,
    pub cloud: Option<CloudTransportInfo>,
}
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct NodeInfo {
    pub node_id: String,
    pub display_name: String,
    pub is_local: bool,
    pub online: bool,
    pub preferred_transport: String,
    pub transports: NodeTransports,
    pub sources: Vec<String>,
    /// Messaging address of this node when session messages can reach it
    /// (local hub, direct/SSH hub peer, or a `peer.link.v1` cloud route).
    /// Absent means messages cannot be delivered and replies cannot return.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub messaging_node_id: Option<String>,
    #[serde(flatten)]
    pub profile: kode_relay_protocol::NodeProfile,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub capabilities: Vec<String>,
    #[serde(default)]
    pub last_seen_ms: u64,
}
pub(crate) struct ResolvedNode {
    info: NodeInfo,
    direct: Option<(String, String)>,
    ssh: Option<(SshConfig, String)>,
    /// GUI endpoint credentials displaced by a hub peer, kept only to retry a
    /// 401 against a remote that has not upgraded to link-token auth yet.
    legacy_direct: Option<(String, String)>,
    legacy_ssh: Option<(SshConfig, String)>,
    cloud_online: bool,
    aliases: Vec<String>,
}
impl ResolvedNode {
    fn new(id: &str, name: &str) -> Self {
        Self {
            info: NodeInfo {
                node_id: id.into(),
                display_name: name.into(),
                is_local: false,
                online: false,
                preferred_transport: "offline".into(),
                transports: Default::default(),
                sources: vec![],
                messaging_node_id: None,
                profile: Default::default(),
                capabilities: vec![],
                last_seen_ms: 0,
            },
            direct: None,
            ssh: None,
            legacy_direct: None,
            legacy_ssh: None,
            cloud_online: false,
            aliases: vec![],
        }
    }
    fn matches_id(&self, id: &str) -> bool {
        self.info.node_id == id
            || self.info.messaging_node_id.as_deref() == Some(id)
            || self.info.profile.canonical_node_id.as_deref() == Some(id)
            || self.aliases.iter().any(|alias| alias == id)
    }

    fn add_alias(&mut self, id: &str) {
        if !id.is_empty()
            && id != self.info.node_id
            && !self.aliases.iter().any(|alias| alias == id)
        {
            self.aliases.push(id.to_owned());
        }
    }

    fn absorb(&mut self, other: Self) {
        self.add_alias(&other.info.node_id);
        for alias in other.aliases {
            self.add_alias(&alias);
        }
        if let Some(id) = other.info.messaging_node_id.as_deref() {
            self.add_alias(id);
        }
        if let Some(id) = other.info.profile.canonical_node_id.as_deref() {
            self.add_alias(id);
        }
        for source in other.info.sources {
            self.source(&source);
        }
        self.info.messaging_node_id = self
            .info
            .messaging_node_id
            .take()
            .or(other.info.messaging_node_id);
        self.info.profile.canonical_node_id = self
            .info
            .profile
            .canonical_node_id
            .take()
            .or(other.info.profile.canonical_node_id);
        self.info.profile.os_arch = self
            .info
            .profile
            .os_arch
            .take()
            .or(other.info.profile.os_arch);
        self.info.profile.fencing_epoch = self
            .info
            .profile
            .fencing_epoch
            .or(other.info.profile.fencing_epoch);
        self.info.profile.repos.extend(other.info.profile.repos);
        self.info.capabilities.extend(other.info.capabilities);
        self.info.last_seen_ms = self.info.last_seen_ms.max(other.info.last_seen_ms);
        if self.direct.is_none() {
            self.direct = other.direct;
            self.info.transports.direct = other.info.transports.direct.or(self
                .info
                .transports
                .direct
                .take());
        }
        if self.ssh.is_none() {
            self.ssh = other.ssh;
            self.info.transports.ssh = other.info.transports.ssh.or(self
                .info
                .transports
                .ssh
                .take());
        }
        self.legacy_direct = self.legacy_direct.take().or(other.legacy_direct);
        self.legacy_ssh = self.legacy_ssh.take().or(other.legacy_ssh);
        if self.info.transports.cloud.is_none() || !self.cloud_online && other.cloud_online {
            self.info.transports.cloud = other.info.transports.cloud;
            self.cloud_online = other.cloud_online;
        }
    }

    fn source(&mut self, src: &str) {
        if !self.info.sources.iter().any(|s| s == src) {
            self.info.sources.push(src.into())
        }
    }
}
fn field<'a>(v: &'a Value, k: &str) -> &'a str {
    v[k].as_str().unwrap_or("").trim()
}
fn origin(raw: &str) -> Option<String> {
    let url = url::Url::parse(raw).ok()?;
    (matches!(url.scheme(), "http" | "https" | "ws" | "wss")
        && url.host().is_some()
        && url.username().is_empty()
        && url.password().is_none())
    .then(|| url.origin().ascii_serialization())
}
fn target<'a>(
    nodes: &'a mut Vec<ResolvedNode>,
    id: &str,
    name: &str,
    ssh: Option<(&str, u16)>,
) -> &'a mut ResolvedNode {
    let index = nodes.iter().position(|n| n.matches_id(id)).or_else(|| {
        ssh.and_then(|(host, port)| {
            nodes.iter().position(|n| {
                n.info
                    .transports
                    .ssh
                    .as_ref()
                    .is_some_and(|s| s.port == port && s.host.eq_ignore_ascii_case(host))
            })
        })
    });
    if let Some(i) = index {
        nodes[i].add_alias(id);
        return &mut nodes[i];
    }
    nodes.push(ResolvedNode::new(
        id,
        if name.is_empty() { id } else { name },
    ));
    nodes.last_mut().unwrap()
}
#[derive(Serialize)]
struct SourceError {
    source: &'static str,
    code: &'static str,
    message: &'static str,
}

async fn fetch_directory(
    enabled: bool,
    source: &'static str,
    array_key: &str,
    request: impl std::future::Future<Output = Result<Value, String>>,
) -> Result<Option<Value>, SourceError> {
    if !enabled {
        return Ok(None);
    }
    let (code, message) = match tokio::time::timeout(Duration::from_secs(3), request).await {
        Ok(Ok(value)) if value[array_key].is_array() => return Ok(Some(value)),
        Ok(Err(error))
            if error.starts_with("account relay returned 401 ")
                || error.starts_with("cloud sync server returned 401 ") =>
        {
            ("auth_expired", "Node directory authentication was rejected")
        }
        Err(_) => ("timeout", "Node directory request timed out"),
        _ => ("unavailable", "Node directory is unavailable"),
    };
    Err(SourceError { source, code, message })
}

async fn collect_nodes(ctx: &Arc<Ctx>, hub: Option<&Arc<Hub>>) -> Vec<ResolvedNode> {
    collect_directory(ctx, hub).await.0
}

fn configured_nodes(
    ctx: &Arc<Ctx>,
    hub: Option<&Arc<Hub>>,
    cloud: &CloudSyncManager,
) -> Vec<ResolvedNode> {
    let id = hub
        .map(|h| h.node_id().to_owned())
        .unwrap_or_else(|| cloud.installation_id());
    let mut local = ResolvedNode::new(&id, &cloud_sync::host_name());
    local.info.messaging_node_id = hub.map(|h| h.node_id().to_owned());
    local.info.is_local = true;
    local.info.profile.canonical_node_id = Some(cloud.installation_id());
    local.add_alias(&cloud.installation_id());
    local.info.profile.os_arch = Some(cloud_sync::node_os_arch());
    local.info.capabilities = cloud_sync::machine_capabilities();
    local.info.transports.local = true;
    local.source("local");
    let mut nodes = vec![local];
    // The unified host registry is the only display-name and alias source.
    // Credentials stay split: peers own link tokens, the registry's
    // `legacy_admin_token` is used exclusively by the 401 fallback below.
    for h in ctx.hosts.list() {
        let n = target(
            &mut nodes,
            &h.node_id,
            &h.display_name,
            (!h.ssh.host.is_empty()).then_some((h.ssh.host.as_str(), h.ssh.port)),
        );
        for alias in &h.aliases {
            if !n.aliases.iter().any(|a| a == alias) {
                n.aliases.push(alias.clone());
            }
        }
        if !h.ssh.host.is_empty() {
            let remote_port = h.remote_port.unwrap_or(9870);
            n.info.transports.ssh = Some(SshTransportInfo {
                host: h.ssh.host.clone(),
                port: h.ssh.port,
                remote_port,
            });
            n.source("unified_host");
            if let Some(token) = h.legacy_admin_token.filter(|t| !t.is_empty()) {
                let credential = (
                    SshConfig {
                        host: h.ssh.host.clone(),
                        port: h.ssh.port,
                        remote_port,
                        config_file: h.ssh.config_file.clone(),
                    },
                    token,
                );
                n.legacy_ssh = Some(credential);
            }
        } else if let Some(url) = h
            .direct_url
            .as_deref()
            .and_then(origin)
            .filter(|u| u.starts_with("http"))
        {
            n.info.transports.direct = Some(DirectTransportInfo { url: url.clone() });
            n.source("unified_host");
            if let Some(token) = h.legacy_admin_token.filter(|t| !t.is_empty()) {
                n.direct = Some((url, token));
                n.legacy_direct = n.direct.clone();
            }
        }
    }
    if let Some(hub) = hub {
        for peer in hub.peers() {
            let name = ctx
                .hosts
                .get(&peer.node_id)
                .map(|h| h.display_name)
                .unwrap_or_else(|| peer.node_id.clone());
            let n = target(
                &mut nodes,
                &peer.node_id,
                &name,
                peer.ssh.as_ref().map(|s| (s.host.as_str(), s.port)),
            );
            n.source("hub_peer");
            n.info.messaging_node_id = Some(peer.node_id.clone());
            // Hub peers are the live directory: their transport and link token
            // override the (possibly stale) GUI endpoint credentials.
            if let Some(s) = &peer.ssh {
                n.info.transports.ssh = Some(SshTransportInfo {
                    host: s.host.clone(),
                    port: s.port,
                    remote_port: s.remote_port,
                });
                n.ssh = Some((s.clone(), peer.link_token.clone()));
            }
            if let Some(url) = peer.url.as_deref().and_then(origin) {
                n.info.transports.direct = Some(DirectTransportInfo { url: url.clone() });
                n.direct = Some((url, peer.link_token.clone()));
            }
        }
    }
    nodes
}

async fn collect_directory(
    ctx: &Arc<Ctx>,
    hub: Option<&Arc<Hub>>,
) -> (Vec<ResolvedNode>, Vec<SourceError>) {
    let cloud = CloudSyncManager::new(ctx.clone());
    let mut nodes = configured_nodes(ctx, hub, &cloud);
    let status = cloud.status();
    // An account-level directory and the active backend's Worker catalog are
    // independent: `account_viewer` reads the saved account backend, not the
    // active one, so relay devices stay visible while a self-hosted sync
    // server is active. Give each lookup its own 3s budget and run all three at
    // once so slow local git probes or relay calls do not serialize each other.
    let (relay_signed_in, self_hosted_active) = cloud_directory_sources(&status);
    let (repos, relay_devices, workers) = tokio::join!(
        cloud_sync::registered_repo_slugs(ctx),
        fetch_directory(
            relay_signed_in,
            "account_relay",
            "devices",
            remote_devices::call(&cloud, remote_devices::Request::Devices),
        ),
        fetch_directory(self_hosted_active, "worker", "workers", cloud.list_workers()),
    );
    nodes[0].info.profile.repos = repos;
    let mut source_errors = Vec::new();
    for (result, kind, key, id_key) in [
        (relay_devices, "account_relay", "devices", "device_id"),
        (workers, "sync_server", "workers", "worker_id"),
    ] {
        match result {
            Ok(Some(value)) => merge_cloud_nodes(&mut nodes, &status, kind, key, id_key, &value),
            Ok(None) => {}
            Err(error) => source_errors.push(error),
        }
    }
    // Cloud routes are announced by the device itself; fold them onto the cloud
    // node so a device id and its messaging node id resolve to one entry.
    if let Some(hub) = hub {
        for route in hub.cloud_routes() {
            let index = nodes.iter().position(|n| {
                n.info.node_id == route.device_id || n.aliases.iter().any(|a| a == &route.device_id)
            });
            let Some(index) = index else { continue };
            let n = &mut nodes[index];
            if n.info.messaging_node_id.is_none() {
                n.info.messaging_node_id = Some(route.node_id.clone());
            }
            if n.info.node_id != route.node_id && !n.aliases.iter().any(|a| a == &route.node_id) {
                n.aliases.push(route.node_id.clone());
            }
        }
    }
    // An announcement can join previously independent direct, SSH and cloud records.
    let mut index = 0;
    while index < nodes.len() {
        let mut candidate = index + 1;
        while candidate < nodes.len() {
            let other = &nodes[candidate];
            let ids = std::iter::once(other.info.node_id.as_str())
                .chain(other.aliases.iter().map(String::as_str))
                .chain(other.info.messaging_node_id.as_deref())
                .chain(other.info.profile.canonical_node_id.as_deref());
            if ids.into_iter().any(|id| nodes[index].matches_id(id)) {
                let other = nodes.remove(candidate);
                nodes[index].absorb(other);
                candidate = index + 1;
            } else {
                candidate += 1;
            }
        }
        index += 1;
    }
    for n in &mut nodes {
        n.info
            .profile
            .canonical_node_id
            .get_or_insert_with(|| n.info.node_id.clone());
        let canonical = n.info.profile.canonical_node_id.as_deref();
        n.info.profile.node_aliases = n.aliases.iter().map(String::as_str)
            .chain(std::iter::once(n.info.node_id.as_str()))
            .chain(n.info.messaging_node_id.as_deref())
            .filter(|id| Some(*id) != canonical)
            .map(str::to_owned)
            .collect();
        n.info.profile.node_aliases.sort();
        n.info.profile.node_aliases.dedup();
        n.info.profile.repos.sort();
        n.info.profile.repos.dedup();
        n.info.capabilities.sort();
        n.info.capabilities.dedup();
        let transport = if n.info.is_local {
            "local"
        } else if n.direct.is_some() {
            "direct"
        } else if n.ssh.is_some() {
            "ssh"
        } else if n.cloud_online {
            "cloud"
        } else {
            "offline"
        };
        n.info.online = transport != "offline";
        n.info.preferred_transport = transport.into();
    }
    (nodes, source_errors)
}
/// Which cloud directories to query. Relay devices only need a saved account
/// session; Workers are exposed only by the active self-hosted backend.
fn cloud_directory_sources(status: &CloudSyncStatus) -> (bool, bool) {
    let relay_signed_in = status
        .backends
        .iter()
        .any(|b| b.kind == BackendKind::AccountRelay && b.account_method.is_some());
    let self_hosted_active = status
        .backends
        .iter()
        .any(|b| b.active && b.kind == BackendKind::SelfHosted);
    (relay_signed_in, self_hosted_active)
}

/// Fold one cloud directory into the node list. `transports.cloud` holds a
/// single identity, so a remote node keeps the first one seen; the relay and
/// Worker id spaces are disjoint and `target()` never merges them. Both self
/// ids (relay `self_device_id`, sync-server `status.device_id`) belong to the
/// local node at nodes[0], which may therefore carry either cloud identity.
fn merge_cloud_nodes(
    nodes: &mut Vec<ResolvedNode>,
    status: &CloudSyncStatus,
    kind: &str,
    key: &str,
    id_key: &str,
    value: &Value,
) {
    for d in value[key].as_array().into_iter().flatten() {
        let id = field(d, id_key);
        if id.is_empty() {
            continue;
        }
        let is_self =
            Some(id) == status.device_id.as_deref() || id == field(value, "self_device_id");
        let canonical = field(d, "canonical_node_id");
        let messaging = field(d, "messaging_node_id");
        let aliases: Vec<_> = d["node_aliases"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect();
        let n = if is_self {
            &mut nodes[0]
        } else if let Some(index) = nodes.iter().position(|n| {
            [id, canonical, messaging]
                .into_iter()
                .chain(aliases.iter().copied())
                .any(|id| !id.is_empty() && n.matches_id(id))
        }) {
            &mut nodes[index]
        } else {
            target(nodes, id, field(d, "name"), None)
        };
        for alias in [id, canonical, messaging].into_iter().chain(aliases) {
            n.add_alias(alias);
        }
        if !canonical.is_empty() && n.info.profile.canonical_node_id.is_none() {
            n.info.profile.canonical_node_id = Some(canonical.into());
        }
        let online = d["online"] == true;
        if n.info.transports.cloud.is_none() || !n.cloud_online && online {
            n.cloud_online = online;
            n.info.transports.cloud = Some(CloudTransportInfo {
                kind: kind.into(),
                device_id: id.into(),
            });
        }
        if online
            && !messaging.is_empty()
            && d["peer_link"] == true
            && n.info.messaging_node_id.is_none()
        {
            n.info.messaging_node_id = Some(messaging.into());
        }
        n.info.last_seen_ms = n
            .info
            .last_seen_ms
            .max(d["last_seen_at"].as_u64().unwrap_or_default());
        n.info.capabilities.extend(
            d["capabilities"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .map(str::to_owned),
        );
        if let Ok(profile) = serde_json::from_value::<kode_relay_protocol::NodeProfile>(d.clone()) {
            n.info.profile.os_arch = n.info.profile.os_arch.take().or(profile.os_arch);
            n.info.profile.repos.extend(profile.repos);
            n.info.profile.repos.sort();
            n.info.profile.repos.dedup();
            n.info.profile.fencing_epoch = n.info.profile.fencing_epoch.or(profile.fencing_epoch);
        }
        n.source("cloud_worker");
    }
}

pub(crate) fn router(ctx: &Arc<Ctx>) -> Router {
    let mut r = Router::new()
        .route("/api/v1/nodes", get(list))
        .route("/api/v1/nodes/:node/backends", get(proxy))
        .route("/api/v1/nodes/:node/inventory", get(proxy))
        .route("/api/v1/nodes/:node/workspaces", get(proxy))
        .route("/api/v1/nodes/:node/images/:id", get(proxy))
        .route("/api/v1/nodes/:node/fs/list", get(proxy))
        .route("/api/v1/nodes/:node/sessions", get(proxy).post(proxy))
        .route(
            "/api/v1/nodes/:node/sessions/:sid",
            get(proxy).delete(proxy),
        )
        // Remote shell PTY (GUI's RemoteTransport) uses the same proxy surface.
        .route("/api/v1/nodes/:node/shells", axum::routing::any(proxy))
        .route("/api/v1/nodes/:node/shells/:id", axum::routing::any(proxy))
        .route("/api/v1/nodes/:node/shells/:id/input", axum::routing::any(proxy))
        .route("/api/v1/nodes/:node/shells/:id/resize", axum::routing::any(proxy))
        .route("/api/v1/nodes/:node/shells/:id/snapshot", axum::routing::any(proxy));
    for op in [
        "history",
        "transcript",
        "file-preview",
        "media",
        "fs-stat",
        "fs-list",
        "fs-download",
        "fs-archive",
        "input",
        "interrupt",
        "answer",
        "plan_response",
        "mode",
        "model",
    ] {
        r = r.route(
            &format!("/api/v1/nodes/:node/sessions/:sid/{op}"),
            if matches!(op, "history" | "transcript" | "file-preview" | "media" | "fs-stat" | "fs-list" | "fs-download" | "fs-archive") {
                get(proxy)
            } else {
                post(proxy)
            },
        );
    }
    r.layer(Extension(http_client()))
        .layer(Extension(CloudSyncManager::new(ctx.clone())))
}
fn http_client() -> reqwest::Client {
    reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(3))
        .timeout(Duration::from_secs(60))
        .build()
        .expect("node session HTTP client")
}
fn media_client() -> &'static reqwest::Client {
    static CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(3))
            .build()
            .expect("node media HTTP client")
    })
}
/// Resolve the upstream WS endpoint for `node_ws`, using the same peer-first
/// credential rules as the REST proxy.
pub(crate) async fn ws_endpoint(ctx: &Arc<Ctx>, name: &str) -> Option<(String, String)> {
    let hub = ctx.node_hub.lock().upgrade();
    let nodes = collect_nodes(ctx, hub.as_ref()).await;
    let n = lookup(&nodes, name)?;
    if let Some(endpoint) = &n.direct {
        return Some(endpoint.clone());
    }
    let (cfg, token) = n.ssh.as_ref()?;
    ctx.ssh_pool
        .acquire(cfg, true)
        .await
        .ok()
        .map(|url| (url, token.clone()))
}

/// Where the live events of a node's sessions can be subscribed.
pub(crate) enum StreamEndpoint {
    /// The remote bridge's `/ws` bus (direct or SSH); envelopes carry the
    /// remote's local session ids.
    Bridge { base: String, token: String },
    /// The account relay's viewer socket for one device; envelopes carry the
    /// relay's cloud session ids. Opening it also opens the viewer gate, so the
    /// desktop streams while someone watches.
    Relay { base: String, token: String, device_id: String },
}

/// Same transport order as the REST proxy: direct, SSH, then the account relay.
/// Self-hosted Workers expose no per-device viewer socket here.
pub(crate) async fn stream_endpoint(ctx: &Arc<Ctx>, name: &str) -> Option<StreamEndpoint> {
    let hub = ctx.node_hub.lock().upgrade();
    let nodes = collect_nodes(ctx, hub.as_ref()).await;
    let n = lookup(&nodes, name)?;
    if n.info.is_local {
        return None;
    }
    if let Some((base, token)) = &n.direct {
        return Some(StreamEndpoint::Bridge { base: base.clone(), token: token.clone() });
    }
    if let Some((cfg, token)) = &n.ssh {
        if let Ok(base) = ctx.ssh_pool.acquire(cfg, true).await {
            return Some(StreamEndpoint::Bridge { base, token: token.clone() });
        }
    }
    let cloud = n.info.transports.cloud.as_ref().filter(|c| n.cloud_online && c.kind == "account_relay")?;
    let (base, token, _) = CloudSyncManager::new(ctx.clone()).account_viewer().await.ok()?;
    Some(StreamEndpoint::Relay { base, token, device_id: cloud.device_id.clone() })
}

pub(crate) async fn list_public_nodes(ctx: &Arc<Ctx>, hub: Option<&Arc<Hub>>) -> Vec<NodeInfo> {
    collect_nodes(ctx, hub)
        .await
        .into_iter()
        .map(|n| n.info)
        .collect()
}
fn lookup<'a>(nodes: &'a [ResolvedNode], name: &str) -> Option<&'a ResolvedNode> {
    if matches!(name, "local" | "self") {
        return nodes.first();
    }
    nodes
        .iter()
        .find(|n| n.matches_id(name))
        .or_else(|| nodes.iter().find(|n| n.info.display_name == name))
}
pub(crate) async fn create_remote_session(
    ctx: &Arc<Ctx>,
    hub: Option<&Arc<Hub>>,
    node: &str,
    body: Value,
) -> Result<(NodeInfo, Value), String> {
    // Older create endpoints may ignore the key on POST. PUT guarantees
    // that such a peer cannot accidentally create a second dispatch session.
    let method = if body["idempotency_key"].as_str()
        .is_some_and(|key| key.starts_with(kode_relay_protocol::DISPATCH_CREATE_KEY_PREFIX))
    {
        Method::PUT
    } else {
        Method::POST
    };
    node_json(
        ctx,
        hub,
        node,
        method,
        "/api/v1/sessions",
        None,
        Some(body),
    )
    .await
}
pub(crate) async fn node_json(
    ctx: &Arc<Ctx>,
    hub: Option<&Arc<Hub>>,
    node: &str,
    method: Method,
    path: &str,
    sid: Option<&str>,
    body: Option<Value>,
) -> Result<(NodeInfo, Value), String> {
    let nodes = collect_nodes(ctx, hub).await;
    let n = lookup(&nodes, node).ok_or("unknown node")?;
    let uri = path.parse().map_err(|_| "invalid node path")?;
    let manager = CloudSyncManager::new(ctx.clone());
    let (transport, res) = dispatch(ctx, &http_client(), &manager, n, sid, &uri, method, body, None)
        .await
        .map_err(|(_, msg)| msg)?;
    if !res.status().is_success() {
        return Err(format!("node endpoint returned {}", res.status()));
    }
    let bytes = axum::body::to_bytes(res.into_body(), usize::MAX)
        .await
        .map_err(|e| e.to_string())?;
    let mut info = n.info.clone();
    info.preferred_transport = transport.into();
    let mut value = if bytes.is_empty() {
        json!({"ok":true})
    } else {
        serde_json::from_slice(&bytes).map_err(|e| e.to_string())?
    };
    // Capability matrix is additive for local/direct/SSH successes only; the
    // cloud path keeps its existing 501 semantics for /api/v1/backends.
    if transport != "cloud" && uri.path() == "/api/v1/backends" {
        backend_caps::decorate_backends(&mut value);
    }
    Ok((info, value))
}
fn session_path(sid: &str, op: &str) -> Result<String, String> {
    if sid.trim().is_empty() || matches!(sid, "." | "..") {
        return Err("invalid session id".into());
    }
    let id: String = url::form_urlencoded::byte_serialize(sid.as_bytes())
        .collect::<String>()
        .replace('+', "%20");
    Ok(format!("/api/v1/sessions/{id}/{op}"))
}
pub(crate) async fn list_node_backends(
    ctx: &Arc<Ctx>,
    hub: Option<&Arc<Hub>>,
    node: &str,
) -> Result<(NodeInfo, Value), String> {
    node_json(ctx, hub, node, Method::GET, "/api/v1/backends", None, None).await
}
pub(crate) async fn list_node_sessions(
    ctx: &Arc<Ctx>,
    hub: Option<&Arc<Hub>>,
    node: &str,
) -> Result<(NodeInfo, Value), String> {
    node_json(ctx, hub, node, Method::GET, "/api/v1/sessions", None, None).await
}
pub(crate) async fn read_node_session_transcript(
    ctx: &Arc<Ctx>,
    hub: Option<&Arc<Hub>>,
    node: &str,
    sid: &str,
    limit: Option<usize>,
) -> Result<(NodeInfo, Value), String> {
    let (info, mut value) = node_json(
        ctx,
        hub,
        node,
        Method::GET,
        &format!(
            "{}{}",
            session_path(sid, "transcript")?,
            limit.map(|n| format!("?limit={n}")).unwrap_or_default()
        ),
        Some(sid),
        None,
    )
    .await?;
    if let (Some(limit), Some(messages)) = (limit, value["messages"].as_array_mut()) {
        messages.drain(..messages.len().saturating_sub(limit));
    }
    Ok((info, value))
}
/// Worker inventory of one node. Local nodes go straight to
/// `worker_inventory::collect`; remote nodes are proxied over the existing
/// local/direct/SSH/cloud dispatch chain and degrade to a structured, explicitly
/// marked value when the upstream host has no inventory endpoint.
pub async fn get_node_inventory(
    ctx: &Arc<Ctx>,
    hub: Option<&Arc<Hub>>,
    node: &str,
) -> Result<(NodeInfo, Value), String> {
    let nodes = collect_nodes(ctx, hub).await;
    let n = lookup(&nodes, node).ok_or("unknown node")?;
    if n.info.is_local {
        let mut value = worker_inventory::collect(ctx.clone()).await;
        if let Some(object) = value.as_object_mut() {
            object.insert("node_id".into(), json!(n.info.node_id));
            object.insert("transport".into(), json!("local"));
        }
        return Ok((n.info.clone(), value));
    }
    match node_json(
        ctx,
        hub,
        node,
        Method::GET,
        "/api/v1/worker/inventory",
        None,
        None,
    )
    .await
    {
        Ok((info, value)) => Ok((info, value)),
        Err(reason) => Ok((n.info.clone(), degraded_inventory(&n.info, &reason))),
    }
}

fn degraded_inventory(info: &NodeInfo, reason: &str) -> Value {
    json!({
        "node_id": info.node_id,
        "transport": info.preferred_transport,
        "degraded": true,
        "reason": reason,
        "observed_at": crate::now_ms(),
        "worker": {"hostname": Value::Null},
        "resources": {},
        "agents": [],
        "capabilities": [],
        "backends": {},
    })
}

/// Registered workspaces of one node. Local nodes read the canonical
/// `workspaces` document; remote nodes go through dispatch and degrade to an
/// empty list instead of a 500.
pub async fn list_node_workspaces(
    ctx: &Arc<Ctx>,
    hub: Option<&Arc<Hub>>,
    node: &str,
) -> Result<(NodeInfo, Value), String> {
    let nodes = collect_nodes(ctx, hub).await;
    let n = lookup(&nodes, node).ok_or("unknown node")?;
    if n.info.is_local {
        let (revision, rows) = local_workspaces(hub);
        return Ok((
            n.info.clone(),
            json!({
                "node_id": n.info.node_id,
                "revision": revision,
                "workspaces": rows,
                "workspace_id": Value::Null,
            }),
        ));
    }
    match node_json(
        ctx,
        hub,
        node,
        Method::GET,
        "/api/v1/workspaces",
        None,
        None,
    )
    .await
    {
        Ok((info, value)) => {
            let normalized = normalize_workspaces(value, &info.node_id);
            Ok((info, normalized))
        }
        Err(reason) => Ok((n.info.clone(), degraded_workspaces(&n.info, &reason))),
    }
}

/// Same projection as `messaging::workspaces::local(Command::List)`, without
/// acquiring the Hub gate: reading a durable document is enough for a listing.
pub(crate) fn local_workspaces(hub: Option<&Arc<Hub>>) -> (Value, Vec<Value>) {
    let stored = hub
        .and_then(|h| h.store.document("workspaces").ok())
        .unwrap_or_default();
    let (revision, document) = (stored["revision"].clone(), &stored["value"]);
    let rows = workspace_rows(document);
    (revision, rows)
}

fn workspace_rows(document: &Value) -> Vec<Value> {
    document["global"]["workspaceIds"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|id| {
            let key = id.as_str()?;
            let mut row = document["tables"]["workspaces"]
                .get(key)?
                .as_object()?
                .clone();
            row.insert("id".into(), json!(key));
            Some(Value::Object(row))
        })
        .collect()
}

/// Older hosts answer with a bare array or the raw `workspaces` document;
/// normalize both to the `{"workspaces":[...]}` shape callers expect.
fn normalize_workspaces(value: Value, node_id: &str) -> Value {
    if let Some(rows) = value.as_array() {
        return json!({"node_id":node_id,"workspaces":rows.clone()});
    }
    if value["workspaces"].is_array() {
        let mut value = value;
        if !value["node_id"].is_string() {
            value["node_id"] = json!(node_id);
        }
        return value;
    }
    let document = if value["value"].is_object() {
        &value["value"]
    } else {
        &value
    };
    json!({
        "node_id": node_id,
        "revision": value["revision"],
        "workspaces": workspace_rows(document),
    })
}

fn degraded_workspaces(info: &NodeInfo, reason: &str) -> Value {
    json!({
        "node_id": info.node_id,
        "transport": info.preferred_transport,
        "degraded": true,
        "reason": reason,
        "revision": 0,
        "workspaces": [],
    })
}

/// `body` is either a JSON object (forwarded verbatim) or a plain answer text.
fn body_object(body: &str) -> Option<Value> {
    serde_json::from_str::<Value>(body)
        .ok()
        .filter(Value::is_object)
}

fn scalar_value(body: &str) -> String {
    serde_json::from_str::<Value>(body)
        .ok()
        .and_then(|v| v.as_str().map(str::to_owned))
        .unwrap_or_else(|| body.to_owned())
}

pub async fn answer_node_session(
    ctx: &Arc<Ctx>,
    hub: Option<&Arc<Hub>>,
    node: &str,
    sid: &str,
    body: &str,
) -> Result<(NodeInfo, Value), String> {
    let body = body_object(body).unwrap_or_else(|| json!({"free_text": body, "submit": true}));
    node_json(
        ctx,
        hub,
        node,
        Method::POST,
        &session_path(sid, "answer")?,
        Some(sid),
        Some(body),
    )
    .await
}

pub async fn plan_response_node_session(
    ctx: &Arc<Ctx>,
    hub: Option<&Arc<Hub>>,
    node: &str,
    sid: &str,
    body: &str,
) -> Result<(NodeInfo, Value), String> {
    let body = body_object(body).unwrap_or_else(|| {
        let accept = matches!(
            body.trim().to_ascii_lowercase().as_str(),
            "true" | "accept" | "approve" | "yes" | "1"
        );
        json!({"accept": accept})
    });
    node_json(
        ctx,
        hub,
        node,
        Method::POST,
        &session_path(sid, "plan_response")?,
        Some(sid),
        Some(body),
    )
    .await
}

pub async fn set_node_session_mode(
    ctx: &Arc<Ctx>,
    hub: Option<&Arc<Hub>>,
    node: &str,
    sid: &str,
    body: &str,
) -> Result<(NodeInfo, Value), String> {
    node_json(
        ctx,
        hub,
        node,
        Method::POST,
        &session_path(sid, "mode")?,
        Some(sid),
        Some(json!({"mode": scalar_value(body)})),
    )
    .await
}

pub async fn set_node_session_model(
    ctx: &Arc<Ctx>,
    hub: Option<&Arc<Hub>>,
    node: &str,
    sid: &str,
    body: &str,
) -> Result<(NodeInfo, Value), String> {
    node_json(
        ctx,
        hub,
        node,
        Method::POST,
        &session_path(sid, "model")?,
        Some(sid),
        Some(json!({"model": scalar_value(body)})),
    )
    .await
}

/// Incremental semantic history. `after_seq` is the preferred exclusive
/// sequence cursor; `from` / `limit` remain for older hosts. A failed seq-cursor
/// request is retried once with the legacy timestamp cursor and observed with a
/// `legacy_fallback` marker so the fallback can be retired from telemetry.
pub async fn read_node_session_history(
    ctx: &Arc<Ctx>,
    hub: Option<&Arc<Hub>>,
    node: &str,
    sid: &str,
    after_seq: Option<u64>,
    from: Option<u64>,
    limit: Option<u32>,
    before: Option<u64>,
) -> Result<(NodeInfo, Value), String> {
    let base = session_path(sid, "history")?;
    let query = |seq: Option<u64>| {
        let mut parts = Vec::new();
        if let Some(from) = from {
            parts.push(format!("from={from}"));
        }
        if let Some(limit) = limit {
            parts.push(format!("limit={limit}"));
        }
        if let Some(seq) = seq {
            parts.push(format!("after_seq={seq}"));
        }
        if let Some(before) = before {
            parts.push(format!("before={before}"));
        }
        if parts.is_empty() {
            String::new()
        } else {
            format!("?{}", parts.join("&"))
        }
    };
    if after_seq.is_none() {
        tracing::debug!(
            legacy_fallback = "node_history.timestamp_cursor",
            node = node,
            session_id = sid,
            "node history request without after_seq; using legacy timestamp cursor"
        );
    }
    let path = format!("{base}{}", query(after_seq));
    let result = node_json(ctx, hub, node, Method::GET, &path, Some(sid), None).await;
    match (after_seq, result) {
        (Some(seq), Err(first)) => {
            tracing::debug!(
                legacy_fallback = "node_history.timestamp_cursor",
                node = node,
                session_id = sid,
                after_seq = seq,
                "node history rejected after_seq; retrying with timestamp cursor"
            );
            let (info, mut value) = node_json(
                ctx,
                hub,
                node,
                Method::GET,
                &format!("{base}{}", query(None)),
                Some(sid),
                None,
            )
            .await
            .map_err(|_| first)?;
            if let Some(object) = value.as_object_mut() {
                object.insert("degraded".into(), json!(true));
                object.insert(
                    "legacy_fallback".into(),
                    json!("node_history.timestamp_cursor"),
                );
                object.insert("cursor_seq".into(), json!(seq));
            }
            Ok((info, value))
        }
        (_, result) => result,
    }
}

pub(crate) async fn send_node_session_input(
    ctx: &Arc<Ctx>,
    hub: Option<&Arc<Hub>>,
    node: &str,
    sid: &str,
    text: &str,
) -> Result<(NodeInfo, Value), String> {
    node_json(
        ctx,
        hub,
        node,
        Method::POST,
        &session_path(sid, "input")?,
        Some(sid),
        Some(json!({"text":text})),
    )
    .await
}
pub(crate) async fn interrupt_node_session(
    ctx: &Arc<Ctx>,
    hub: Option<&Arc<Hub>>,
    node: &str,
    sid: &str,
) -> Result<(NodeInfo, Value), String> {
    node_json(
        ctx,
        hub,
        node,
        Method::POST,
        &session_path(sid, "interrupt")?,
        Some(sid),
        Some(json!({})),
    )
    .await
}
async fn directory(ctx: &Arc<Ctx>) -> Vec<ResolvedNode> {
    let hub = ctx.node_hub.lock().upgrade();
    collect_nodes(ctx, hub.as_ref()).await
}

/// Setup has already selected the execution node. Never fall back to the
/// local bridge (or a display-name match) on a stale node/session id.
pub(crate) async fn artifact_request(
    ctx: &Arc<Ctx>,
    node: &str,
    uri: &axum::http::Uri,
) -> Result<Response, Error> {
    let manager = CloudSyncManager::new(ctx.clone());
    let hub = ctx.node_hub.lock().upgrade();
    let matches = |n: &ResolvedNode| !n.info.is_local &&
        (n.info.node_id == node || n.aliases.iter().any(|alias| alias == node));
    static CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
    let client = CLIENT.get_or_init(http_client);
    // Avoid an account/worker directory round trip per MiB for paired hosts.
    let configured = configured_nodes(ctx, hub.as_ref(), &manager);
    let paired = configured.iter().find(|n| matches(n));
    if let Some(target) = paired {
        match dispatch(ctx, client, &manager, target, None, uri, Method::GET, None, None).await {
            Ok((_, response)) => return Ok(response),
            Err((StatusCode::SERVICE_UNAVAILABLE, _)) => (),
            Err(error) => return Err(error),
        }
    }
    let mut target = collect_nodes(ctx, hub.as_ref()).await.into_iter().find(matches)
        .ok_or((StatusCode::NOT_FOUND, "unknown remote artifact node".into()))?;
    if paired.is_some() {
        // Only the cloud fallback remains; don't retry a failed tunnel.
        target.direct = None;
        target.ssh = None;
    }
    let (_, response) = dispatch(ctx, client, &manager, &target, None, uri, Method::GET, None, None).await?;
    Ok(response)
}
#[derive(Default, Deserialize)]
pub(crate) struct NodeQuery {
    query: Option<String>,
    #[serde(default, deserialize_with = "query_capabilities")]
    required_capabilities: Vec<String>,
    repo: Option<String>,
}

fn query_capabilities<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Vec<String>, D::Error> {
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum Input {
        List(Vec<String>),
        Text(String),
    }
    Ok(match Input::deserialize(deserializer)? {
        Input::List(values) => values,
        Input::Text(text) => text
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .collect(),
    })
}

/// Match names or aliases and, for scheduling filters, rank eligible online nodes.
pub(crate) fn filter_nodes(mut nodes: Vec<NodeInfo>, query: &NodeQuery) -> Vec<NodeInfo> {
    let scheduling = !query.required_capabilities.is_empty() || query.repo.is_some();
    if let Some(text) = query
        .query
        .as_deref()
        .map(str::trim)
        .filter(|text| !text.is_empty())
    {
        let text = text.to_lowercase();
        nodes.retain(|node| {
            [&node.node_id, &node.display_name]
                .into_iter()
                .chain(node.profile.canonical_node_id.iter())
                .chain(node.messaging_node_id.iter())
                .chain(node.profile.node_aliases.iter())
                .any(|value| value.to_lowercase().contains(&text))
        });
    }
    if scheduling {
        nodes.retain(|node| {
            node.online
                && query
                    .required_capabilities
                    .iter()
                    .all(|cap| node.capabilities.contains(cap))
                && query
                    .repo
                    .as_ref()
                    .is_none_or(|repo| node.profile.repos.contains(repo))
        });
        nodes.sort_by_key(|node| {
            let rank = match node.preferred_transport.as_str() {
                "local" => 0,
                "direct" => 1,
                "ssh" => 2,
                "cloud" => 3,
                _ => 4,
            };
            (rank, std::cmp::Reverse(node.last_seen_ms))
        });
    }
    nodes
}

async fn list(Extension(ctx): Extension<Arc<Ctx>>, Query(query): Query<NodeQuery>) -> Json<Value> {
    let hub = ctx.node_hub.lock().upgrade();
    let (nodes, source_errors) = collect_directory(&ctx, hub.as_ref()).await;
    let nodes = filter_nodes(nodes.into_iter().map(|node| node.info).collect(), &query);
    Json(json!({"nodes": nodes, "source_errors": source_errors}))
}
type Error = (StatusCode, String);
fn degraded_inventory_for_cloud(id: &str) -> Value {
    json!({
        "node_id": id,
        "transport": "cloud",
        "degraded": true,
        "reason": "cloud transport has no worker inventory endpoint",
        "observed_at": crate::now_ms(),
        "worker": {"hostname": Value::Null},
        "resources": {},
        "agents": [],
        "capabilities": [],
        "backends": {},
    })
}
fn bad_gateway(_: impl std::fmt::Display) -> Error {
    (
        StatusCode::BAD_GATEWAY,
        "upstream bridge request failed".into(),
    )
}
async fn proxy(
    Extension(client): Extension<reqwest::Client>,
    Extension(manager): Extension<CloudSyncManager>,
    Extension(ctx): Extension<Arc<Ctx>>,
    Path(params): Path<HashMap<String, String>>,
    OriginalUri(uri): OriginalUri,
    method: Method,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> Result<Response, Error> {
    let nodes = directory(&ctx).await;
    let name = &params["node"];
    let n = lookup(&nodes, name).ok_or((StatusCode::NOT_FOUND, "unknown node".into()))?;
    let sid = params.get("sid");
    if sid.is_some_and(|s| s.trim().is_empty() || s == "." || s == "..") {
        return Err((StatusCode::BAD_REQUEST, "invalid session id".into()));
    }
    let tail = uri.path().splitn(6, '/').nth(5).unwrap_or("sessions");
    // Inventory and workspaces have dedicated, degradation-aware resolvers that
    // still use `node_json`/`dispatch` for every remote transport.
    if matches!(tail, "inventory" | "workspaces") {
        let hub = ctx.node_hub.lock().upgrade();
        let (_, value) = if tail == "inventory" {
            get_node_inventory(&ctx, hub.as_ref(), name).await
        } else {
            list_node_workspaces(&ctx, hub.as_ref(), name).await
        }
        .map_err(|e| (StatusCode::BAD_GATEWAY, e))?;
        return Ok(Json(value).into_response());
    }
    let path = format!(
        "/api/v1/{tail}{}",
        uri.query().map(|q| format!("?{q}")).unwrap_or_default()
    );
    let uri = path
        .parse()
        .map_err(|_| (StatusCode::BAD_REQUEST, "invalid node path".into()))?;
    let (transport, response) = dispatch(
        &ctx,
        &client,
        &manager,
        n,
        sid.map(String::as_str),
        &uri,
        method,
        body.map(|b| b.0),
        artifact_headers(uri.path(), &headers),
    )
    .await?;
    Ok(decorate_response(transport, &path, response).await?)
}

/// Incrementally add the `capabilities` matrix to `/api/v1/backends`
/// successes; all other responses (and the cloud 501 branch) pass through.
async fn decorate_response(
    transport: &'static str,
    path: &str,
    res: Response,
) -> Result<Response, Error> {
    if transport == "cloud"
        || !res.status().is_success()
        || path.split('?').next() != Some("/api/v1/backends")
    {
        return Ok(res);
    }
    let status = res.status();
    let mime = res.headers().get("content-type").cloned();
    let bytes = axum::body::to_bytes(res.into_body(), usize::MAX)
        .await
        .map_err(bad_gateway)?;
    let Ok(mut value) = serde_json::from_slice::<Value>(&bytes) else {
        let mut out = (status, bytes).into_response();
        if let Some(mime) = mime {
            out.headers_mut().insert("content-type", mime);
        }
        return Ok(out);
    };
    backend_caps::decorate_backends(&mut value);
    Ok((status, Json(value)).into_response())
}
async fn legacy_endpoint(
    ctx: &Arc<Ctx>,
    n: &ResolvedNode,
    transport: &str,
) -> Option<(String, String)> {
    match transport {
        "direct" => n.legacy_direct.clone(),
        "ssh" => {
            let (cfg, token) = n.legacy_ssh.as_ref()?;
            ctx.ssh_pool
                .acquire(cfg, true)
                .await
                .ok()
                .map(|url| (url, token.clone()))
        }
        _ => None,
    }
}
fn rest_request(
    client: &reqwest::Client,
    method: &Method,
    path: &str,
    url: &str,
    token: &str,
    calling_node: Option<&str>,
    body: Option<&Value>,
) -> reqwest::RequestBuilder {
    let mut req = client
        .request(method.clone(), format!("{url}{path}"))
        .bearer_auth(token);
    if let Some(node) = calling_node {
        req = req.header("x-kode-node", node);
    }
    if let Some(body) = body {
        req = req.json(body)
    }
    req
}
fn forward_media_headers(
    mut req: reqwest::RequestBuilder,
    headers: Option<&HeaderMap>,
) -> reqwest::RequestBuilder {
    if let Some(headers) = headers {
        for name in [header::RANGE, header::IF_NONE_MATCH] {
            for value in headers.get_all(&name) {
                req = req.header(&name, value);
            }
        }
    }
    req
}

/// `Ok(None)` means the endpoint was unreachable, so dispatch tries the next
/// transport. A 401 from an un-upgraded remote is retried once with the GUI
/// endpoint credentials that the hub peer displaced.
async fn send_node_request(
    ctx: &Arc<Ctx>,
    client: &reqwest::Client,
    n: &ResolvedNode,
    transport: &str,
    method: &Method,
    path: &str,
    body: Option<&Value>,
    url: &str,
    token: &str,
    headers: Option<&HeaderMap>,
) -> Result<Option<Response>, Error> {
    let calling_node = ctx
        .node_hub
        .lock()
        .upgrade()
        .map(|hub| hub.node_id().to_owned());
    let forward = |req| forward_media_headers(req, headers);
    let first = match forward(rest_request(client, method, path, url, token, calling_node.as_deref(), body))
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) if e.is_connect() => return Ok(None),
        Err(e) => return Err(bad_gateway(e)),
    };
    if first.status() != StatusCode::UNAUTHORIZED {
        return Ok(Some(response(first).await?));
    }
    let Some((legacy_url, legacy_token)) = legacy_endpoint(ctx, n, transport).await else {
        return Ok(Some(response(first).await?));
    };
    match forward(rest_request(client, method, path, &legacy_url, &legacy_token, None, body))
        .send()
        .await
    {
        Ok(r) => Ok(Some(response(r).await?)),
        Err(e) if e.is_connect() => Ok(Some(response(first).await?)),
        Err(e) => Err(bad_gateway(e)),
    }
}
async fn dispatch(
    ctx: &Arc<Ctx>,
    client: &reqwest::Client,
    manager: &CloudSyncManager,
    n: &ResolvedNode,
    sid: Option<&str>,
    uri: &axum::http::Uri,
    method: Method,
    body: Option<Value>,
    headers: Option<&HeaderMap>,
) -> Result<(&'static str, Response), Error> {
    let is_media = is_media_path(uri.path());
    let client = if is_media { media_client() } else { client };
    let path = uri.to_string();
    for &transport in if n.info.is_local {
        &["local"][..]
    } else {
        &["direct", "ssh"][..]
    } {
        let endpoint = if transport == "local" {
            let Some(mut addr) = *ctx.listen_addr.lock() else {
                continue;
            };
            if addr.ip().is_unspecified() {
                addr.set_ip(if addr.is_ipv4() {
                    std::net::Ipv4Addr::LOCALHOST.into()
                } else {
                    std::net::Ipv6Addr::LOCALHOST.into()
                })
            }
            Some((format!("http://{addr}"), ctx.token.as_str()))
        } else if transport == "direct" {
            n.direct
                .as_ref()
                .map(|(url, token)| (url.clone(), token.as_str()))
        } else if let Some((cfg, token)) = &n.ssh {
            ctx.ssh_pool
                .acquire(cfg, true)
                .await
                .ok()
                .map(|url| (url, token.as_str()))
        } else {
            None
        };
        if let Some((url, token)) = endpoint {
            if let Some(res) = send_node_request(
                ctx,
                client,
                n,
                transport,
                &method,
                &path,
                body.as_ref(),
                &url,
                token,
                headers,
            )
            .await?
            {
                return Ok((transport, res));
            }
        }
    }
    if matches!(uri.path(), "/api/v1/backends" | "/api/v1/fs/list") && n.cloud_online {
        return Err((
            StatusCode::NOT_IMPLEMENTED,
            "node endpoint requires local, direct, or SSH transport".into(),
        ));
    }
    let c = n
        .info
        .transports
        .cloud
        .as_ref()
        .filter(|_| n.cloud_online)
        .ok_or((
            StatusCode::SERVICE_UNAVAILABLE,
            "node has no available session transport".into(),
        ))?;
    if is_media || is_artifact_json(uri.path()) {
        let (server, token, device, device_header) = if c.kind == "account_relay" {
            let (server, token, _) = manager.account_viewer().await.map_err(bad_gateway)?;
            (server, token, c.device_id.clone(), "X-Kode-Device")
        } else {
            let (server, token, worker) = manager.monitor_http_context(&c.device_id).await.map_err(bad_gateway)?;
            (server, token, worker, "X-Kode-Worker-Id")
        };
        let req = forward_media_headers(
            client.request(method, format!("{server}{path}"))
                .bearer_auth(token)
                .header(device_header, device),
            headers,
        );
        return Ok(("cloud", response(req.send().await.map_err(bad_gateway)?).await?));
    }
    let id = &c.device_id;
    let body = body.unwrap_or_else(|| json!({}));
    // New node-directory endpoints must degrade structurally over cloud rather
    // than be mistaken for session commands by older relays/sync servers.
    if uri.path() == "/api/v1/worker/inventory" {
        let value = if c.kind == "sync_server" {
            manager.worker_inventory(id).await.ok()
        } else {
            None
        };
        return Ok((
            "cloud",
            Json(value.unwrap_or_else(|| degraded_inventory_for_cloud(id))).into_response(),
        ));
    }
    if uri.path() == "/api/v1/workspaces" {
        return Ok((
            "cloud",
            Json(json!({
                "node_id": id,
                "transport": "cloud",
                "degraded": true,
                "reason": "cloud transport has no workspace catalog endpoint",
                "revision": 0,
                "workspaces": [],
            }))
            .into_response(),
        ));
    }
    // Cloud backends expose semantic history, not a native transcript endpoint.
    if uri.path().ends_with("/transcript") {
        let session_id = sid.and_then(|s| s.parse().ok()).ok_or((
            StatusCode::BAD_REQUEST,
            "cloud requires a numeric session id".into(),
        ))?;
        let history = if c.kind == "account_relay" {
            remote_devices::call(
                manager,
                remote_devices::Request::History {
                    device_id: id.clone(),
                    session_id,
                    from: Some(0),
                    limit: Some(2000),
                    before: None,
                    after_seq: url::form_urlencoded::parse(
                        uri.query().unwrap_or_default().as_bytes(),
                    )
                    .find(|(k, _)| k == "after_seq")
                    .and_then(|(_, v)| v.parse().ok()),
                },
            )
            .await
        } else {
            manager
                .worker_session_history(id, session_id, 0, 2000, None)
                .await
        }
        .map_err(bad_gateway)?;
        let events = history["events"]
            .as_array()
            .ok_or_else(|| bad_gateway("invalid history"))?;
        let mut messages = crate::hosted_sessions::project_transcript(
            events
                .iter()
                .filter_map(|ev| Some((ev["type"].as_str()?, &ev["payload"]))),
        );
        if let Some(limit) = url::form_urlencoded::parse(uri.query().unwrap_or_default().as_bytes())
            .find(|(k, _)| k == "limit")
            .and_then(|(_, v)| v.parse::<usize>().ok())
        {
            messages.drain(..messages.len().saturating_sub(limit));
        }
        return Ok(("cloud", Json(json!({"messages":messages})).into_response()));
    }
    if c.kind == "account_relay" {
        let (url, token, _) = manager.account_viewer().await.map_err(bad_gateway)?;
        let mut req = client
            .request(method.clone(), format!("{url}{path}"))
            .bearer_auth(token)
            .header(kode_relay_protocol::NODE_HEADER, id)
            .header("X-Kode-Device", id);
        if method != Method::GET {
            let key = body["idempotency_key"]
                .as_str()
                .map(str::to_owned)
                .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
            req = req.header("Idempotency-Key", key).json(&body)
        }
        return Ok((
            "cloud",
            response(req.send().await.map_err(bad_gateway)?).await?,
        ));
    }
    let value = if let Some(sid) = sid {
        let sid = sid.parse::<i64>().map_err(|_| {
            (
                StatusCode::BAD_REQUEST,
                "cloud worker requires numeric session id".into(),
            )
        })?;
        let op = uri.path().rsplit('/').next().unwrap_or_default();
        if op == "history" {
            let q: HashMap<String, String> =
                url::form_urlencoded::parse(uri.query().unwrap_or("").as_bytes())
                    .into_owned()
                    .collect();
            manager
                .worker_session_history(
                    id,
                    sid,
                    q.get("from").and_then(|v| v.parse().ok()).unwrap_or(0),
                    q.get("limit").and_then(|v| v.parse().ok()).unwrap_or(1000),
                    q.get("before").and_then(|v| v.parse().ok()),
                )
                .await
        } else if method == Method::GET {
            let v = manager.worker_sessions(id).await.map_err(bad_gateway)?;
            Ok(v["sessions"]
                .as_array()
                .or(v.as_array())
                .and_then(|a| a.iter().find(|s| s["id"] == sid))
                .cloned()
                .ok_or((StatusCode::NOT_FOUND, "unknown session".into()))?)
        } else {
            manager
                .worker_session_command(
                    id,
                    sid,
                    if method == Method::DELETE {
                        "delete"
                    } else {
                        op
                    },
                    body,
                )
                .await
        }
    } else if method == Method::GET {
        manager.worker_sessions(id).await
    } else {
        manager.worker_create_session(id, body).await
    };
    Ok(("cloud", Json(value.map_err(bad_gateway)?).into_response()))
}
fn is_artifact_json(path: &str) -> bool {
    path.starts_with("/api/v1/images/") || path.ends_with("/file-preview")
        || path.ends_with("/fs-stat") || path.ends_with("/fs-list")
}

fn artifact_headers<'a>(path: &str, headers: &'a HeaderMap) -> Option<&'a HeaderMap> {
    (is_media_path(path) || is_artifact_json(path)).then_some(headers)
}

fn is_media_path(path: &str) -> bool {
    path.ends_with("/media") || path.ends_with("/fs-download") || path.ends_with("/fs-archive")
}

async fn response(r: reqwest::Response) -> Result<Response, Error> {
    if !is_artifact_json(r.url().path()) && !is_media_path(r.url().path()) {
        let status = r.status();
        let mime = r.headers().get(header::CONTENT_TYPE).cloned();
        let mut out = (status, r.bytes().await.map_err(bad_gateway)?).into_response();
        if let Some(mime) = mime {
            out.headers_mut().insert(header::CONTENT_TYPE, mime);
        }
        return Ok(out);
    }
    let status = r.status();
    let mut out = Response::builder().status(status);
    for name in [
        header::CONTENT_TYPE, header::CONTENT_LENGTH, header::CONTENT_RANGE,
        header::ACCEPT_RANGES, header::CACHE_CONTROL, header::CONTENT_DISPOSITION, header::ETAG,
        header::HeaderName::from_static("x-content-type-options"),
    ] {
        if let Some(value) = r.headers().get(&name) {
            out = out.header(name, value);
        }
    }
    let mut vary = Vec::new();
    for value in r.headers().get_all(header::VARY) {
        for field in value.as_bytes().split(|&byte| byte == b',') {
            let field = field.trim_ascii();
            if !field.is_empty() && !vary.iter().any(|seen: &&[u8]| seen.eq_ignore_ascii_case(field)) {
                vary.push(field);
            }
        }
    }
    if vary.contains(&b"*".as_slice()) {
        out = out.header(header::VARY, "*");
    } else if !vary.is_empty() {
        let fields = vary.join(b", ".as_slice());
        out = out.header(header::VARY, axum::http::HeaderValue::from_bytes(&fields).unwrap());
    }
    Ok(out.body(axum::body::Body::from_stream(r.bytes_stream())).unwrap())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn media_proxy_preserves_conditional_and_range_headers() {
        let app = Router::new().route("/media", get(|headers: HeaderMap| async move {
            assert_eq!(headers[header::RANGE], "bytes=1-2");
            let etag = "W/\"4-1.00000000\"";
            let mut response = Response::builder()
                .header(header::ETAG, etag)
                .header(header::VARY, "Authorization, X-Kode-Device")
                .header(header::VARY, "authorization, X-Kode-Node-Id")
                .header(header::ACCEPT_RANGES, "bytes")
                .header(header::CACHE_CONTROL, "private, max-age=0, must-revalidate");
            if headers.get(header::IF_NONE_MATCH).is_some_and(|value| value == etag) {
                response.status(304).body(axum::body::Body::empty()).unwrap()
            } else {
                response = response.status(206)
                    .header(header::CONTENT_RANGE, "bytes 1-2/4")
                    .header(header::CONTENT_LENGTH, "2");
                response.body(axum::body::Body::from("bc")).unwrap()
            }
        }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/media", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let mut headers = HeaderMap::new();
        headers.insert(header::RANGE, "bytes=1-2".parse().unwrap());
        let client = media_client();
        let first = response(forward_media_headers(client.get(&url), Some(&headers))
            .send().await.unwrap()).await.unwrap();
        assert_eq!(first.status(), 206);
        assert_eq!(first.headers()[header::ACCEPT_RANGES], "bytes");
        assert_eq!(first.headers()[header::CONTENT_RANGE], "bytes 1-2/4");
        assert_eq!(first.headers()[header::CONTENT_LENGTH], "2");
        let etag = first.headers()[header::ETAG].clone();
        assert_eq!(axum::body::to_bytes(first.into_body(), 2).await.unwrap(), "bc");

        headers.insert(header::IF_NONE_MATCH, etag.clone());
        let cached = response(forward_media_headers(client.get(&url), Some(&headers))
            .send().await.unwrap()).await.unwrap();
        assert_eq!(cached.status(), 304);
        assert_eq!(cached.headers()[header::VARY], "Authorization, X-Kode-Device, X-Kode-Node-Id");
        assert_eq!(cached.headers()[header::ETAG], etag);
        assert!(axum::body::to_bytes(cached.into_body(), 0).await.unwrap().is_empty());
        server.abort();
    }

    #[test]
    fn conditional_headers_are_gated_to_artifact_paths() {
        let client = media_client();
        let mut headers = HeaderMap::new();
        headers.insert(header::RANGE, "bytes=0-1".parse().unwrap());
        headers.insert(header::IF_NONE_MATCH, "\"tag\"".parse().unwrap());
        for (path, expected) in [
            ("/api/v1/sessions/1/media", true),
            ("/api/v1/sessions/1/fs-download", true),
            ("/api/v1/sessions/1/fs-archive", true),
            ("/api/v1/sessions/1/fs-stat", true),
            ("/api/v1/sessions/1/file-preview", true),
            ("/api/v1/images/1", true),
            ("/api/v1/backends", false),
            ("/api/v1/sessions/1/history", false),
        ] {
            let request = forward_media_headers(
                client.get(format!("http://example.com{path}")),
                artifact_headers(path, &headers),
            ).build().unwrap();
            for name in [header::RANGE, header::IF_NONE_MATCH] {
                assert_eq!(request.headers().contains_key(name), expected, "{path}");
            }
        }
    }

    fn status(backends: Value, device_id: Option<&str>) -> CloudSyncStatus {
        serde_json::from_value(json!({
            "server_url": "https://sync.example",
            "device_id": device_id,
            "active_backend_id": "sync",
            "backends": backends,
            "state": "offline",
            "connected": false,
            "sync_enabled": false,
            "binding_count": 0,
            "last_error": Value::Null,
        }))
        .unwrap()
    }

    fn backend(kind: &str, active: bool, account: bool) -> Value {
        let mut b = json!({
            "id": kind,
            "name": kind,
            "server_url": "https://sync.example",
            "ssh_host": Value::Null,
            "ssh_port": Value::Null,
            "remote_port": Value::Null,
            "deployment_kind": Value::Null,
            "remote_deploy_dir": Value::Null,
            "managed": false,
            "active": active,
            "kind": kind,
            "account_email": Value::Null,
            "account_label": Value::Null,
            "account_picture": Value::Null,
        });
        b["account_method"] = if account { json!("email") } else { Value::Null };
        b
    }

    #[test]
    fn cloud_sources_include_inactive_account_relay_and_active_self_hosted() {
        let both = status(
            json!([
                backend("account_relay", false, true),
                backend("self_hosted", true, false)
            ]),
            Some("worker-self"),
        );
        assert_eq!(cloud_directory_sources(&both), (true, true));

        let relay_only = status(json!([backend("account_relay", true, true)]), None);
        assert_eq!(cloud_directory_sources(&relay_only), (true, false));

        // A legacy relay backend without a saved account session is not a viewer.
        let no_account = status(json!([backend("account_relay", true, false)]), None);
        assert_eq!(cloud_directory_sources(&no_account), (false, false));

        let worker_only = status(
            json!([backend("self_hosted", true, false)]),
            Some("worker-self"),
        );
        assert_eq!(cloud_directory_sources(&worker_only), (false, true));
    }

    #[test]
    fn cloud_directories_merge_both_kinds_and_keep_self_ids_on_the_local_node() {
        let st = status(
            json!([
                backend("account_relay", false, true),
                backend("self_hosted", true, false)
            ]),
            Some("worker-self"),
        );
        let mut nodes = vec![ResolvedNode::new("local-node", "Local")];
        nodes[0].info.is_local = true;
        merge_cloud_nodes(
            &mut nodes,
            &st,
            "account_relay",
            "devices",
            "device_id",
            &json!({
                "self_device_id": "local-test",
                "devices": [
                    {"device_id": "local-test", "name": "Self", "online": true},
                    {"device_id": "relay-laptop", "name": "Relay Laptop", "online": true},
                    {"device_id": "relay-offline", "name": "Relay Offline", "online": false},
                ]
            }),
        );
        merge_cloud_nodes(
            &mut nodes,
            &st,
            "sync_server",
            "workers",
            "worker_id",
            &json!({"workers": [
                {"worker_id": "worker-self", "name": "Self Worker", "online": true},
                {"worker_id": "worker-a", "name": "Worker A", "online": true},
            ]}),
        );
        assert_eq!(nodes.len(), 4);
        assert_eq!(nodes[0].info.node_id, "local-node");
        assert!(nodes[0].cloud_online);
        assert_eq!(nodes[0].info.sources, vec!["cloud_worker"]);
        assert_eq!(
            nodes[1].info.transports.cloud.as_ref().unwrap().kind,
            "account_relay"
        );
        assert_eq!(nodes[1].info.node_id, "relay-laptop");
        assert_eq!(nodes[1].info.display_name, "Relay Laptop");
        assert!(nodes[1].cloud_online);
        assert_eq!(nodes[2].info.node_id, "relay-offline");
        assert!(!nodes[2].cloud_online);
        assert_eq!(
            nodes[3].info.transports.cloud.as_ref().unwrap().kind,
            "sync_server"
        );
        assert_eq!(nodes[3].info.node_id, "worker-a");
        assert!(nodes[3].cloud_online);
    }

    #[test]
    fn resolves_cloud_aliases_and_ranks_matching_online_nodes() {
        let st = status(json!([]), None);
        let mut direct = ResolvedNode::new("direct", "Direct");
        direct.info.online = true;
        direct.info.preferred_transport = "direct".into();
        direct.info.messaging_node_id = Some("hub-id".into());
        let mut nodes = vec![direct];
        merge_cloud_nodes(
            &mut nodes,
            &st,
            "account_relay",
            "devices",
            "device_id",
            &json!({
                "devices": [{
                    "device_id": "relay-id", "canonical_node_id": "canonical",
                    "messaging_node_id": "hub-id", "node_aliases": ["old-id"],
                    "online": true, "capabilities": ["git"], "repos": ["org/repo"],
                    "os_arch": "macos-arm64", "fencing_epoch": 3
                }]
            }),
        );
        assert_eq!(nodes.len(), 1);
        for id in ["direct", "canonical", "hub-id", "relay-id", "old-id"] {
            assert_eq!(lookup(&nodes, id).unwrap().info.node_id, "direct");
        }
        let direct = nodes.pop().unwrap().info;
        let mut cloud = direct.clone();
        cloud.node_id = "cloud".into();
        cloud.preferred_transport = "cloud".into();
        cloud.last_seen_ms = 1000;
        let mut offline = direct.clone();
        offline.online = false;
        let selected = filter_nodes(
            vec![cloud, offline, direct],
            &NodeQuery {
                query: None,
                required_capabilities: vec!["git".into()],
                repo: Some("org/repo".into()),
            },
        );
        assert_eq!(
            selected
                .iter()
                .map(|n| n.node_id.as_str())
                .collect::<Vec<_>>(),
            ["direct", "cloud"]
        );
        assert_eq!(selected[0].profile.fencing_epoch, Some(3));
    }

    #[test]
    fn a_remote_node_keeps_the_first_cloud_identity() {
        let st = status(json!([backend("self_hosted", true, false)]), None);
        let mut nodes = vec![ResolvedNode::new("local-node", "Local")];
        nodes[0].info.is_local = true;
        merge_cloud_nodes(
            &mut nodes,
            &st,
            "account_relay",
            "devices",
            "device_id",
            &json!({"devices": [{"device_id": "shared", "online": true}]}),
        );
        merge_cloud_nodes(
            &mut nodes,
            &st,
            "sync_server",
            "workers",
            "worker_id",
            &json!({"workers": [{"worker_id": "shared", "online": true}]}),
        );
        assert_eq!(nodes.len(), 2);
        assert_eq!(
            nodes[1].info.transports.cloud.as_ref().unwrap().kind,
            "account_relay"
        );
    }
}
