//! Opt-in durable session messaging. No Tauri dependencies and no PTY byte-path changes.
//! `KODE_MESSAGING_CONFIG` selects a JSON config; disabled bridges behave as before.
mod api;
pub(crate) mod directory_feed;
pub mod bootstrap;
mod delivery;
mod cancellation;
mod wire;
mod extensions;
pub mod ext;
pub mod bots;
mod onboarding;
pub mod bot_prompt;
pub(crate) mod agent_authority;
mod agent_updates;
mod extension_auth;
mod extension_antigravity;
mod extension_files;
mod extension_targets;
pub mod mcp_auth_broker;
pub mod mcp_proxy;
pub use mcp_proxy::proxy_definition;
mod handoff;
mod integrations;
mod memory_routing;
pub(crate) use integrations::{settings as integration_settings, Settings as IntegrationSettings};
pub mod agents;
pub(crate) mod delegation_roles;
pub(crate) mod pa_local;
mod pa_identity;
mod pa_git_sync;
pub(crate) mod pa_home;
pub(crate) mod activity;
mod pa_reflection;
mod codebuddy_registry;
mod link;
mod peers;
mod relay_link;
#[cfg(test)]
mod relay_link_tests;
pub use relay_link::PeerRelay;
pub mod model;
mod ssh;
pub use api::server_binary;
pub(crate) use api::mobile_bot_roster;
pub use ssh::{run_stdio_tunnel, SshConfig};
#[cfg(all(test, unix))]
pub(crate) use ssh::tests as ssh_tests;
pub use ssh::Tunnel as SshTunnel;
mod store;
mod session_catalog;
mod session_archive;
mod session_visibility;
pub mod session_lifecycle;
pub(crate) mod session_tree;
pub use session_visibility::filter_visible_runtime_sessions;
pub(crate) use session_visibility::project_ctx_sessions;
mod transcript;
pub mod native_title;
pub mod workspaces;
pub(crate) mod worktrees;
pub mod server;
#[cfg(test)]
mod tests;
use anyhow::{bail, Result};
use model::*;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
#[cfg(test)]
use std::sync::atomic::AtomicU64;
use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Weak,
    },
};
pub(crate) use store::Store;

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Config {
    pub node_id: String,
    pub database: PathBuf,
    #[serde(default)]
    pub peers: Vec<Peer>,
}
#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Peer {
    pub node_id: String,
    /// Same per-link secret on both nodes; never exposed to agents or browsers.
    pub link_token: String,
    /// Only the initiating node needs a URL. The peer can send over the accepted link.
    pub url: Option<String>,
    pub ssh: Option<ssh::SshConfig>,
}

pub struct Hub {
    pa_usage: parking_lot::Mutex<Option<pa_local::UsageWindow>>,
    git_changed: Arc<tokio::sync::Notify>,
    document_sync: tokio::sync::Mutex<()>,
    reflection_lock: std::sync::Arc<tokio::sync::Mutex<()>>,
    ext: ext::Gateway,
    extensions: extensions::Extensions,
    pub mcp_broker: Arc<mcp_auth_broker::McpAuthBroker>,
    agent_updates: agent_updates::AgentUpdates,
    handoff_gate: tokio::sync::Mutex<()>,
    memory: Mutex<Option<Arc<crate::MemoryHandle>>>,
    memory_migration: tokio::sync::Mutex<Option<u64>>,
    pub(crate) store: Arc<Store>,
    config: Config,
    peers: Mutex<Vec<Peer>>,
    /// Cloud relay routes (`peer.link.v1`), shared with the cloud agent socket.
    relay: Arc<PeerRelay>,
    ctx: Weak<crate::Ctx>,
    gate: Mutex<()>,
    remote: Mutex<HashMap<String, Vec<SessionInfo>>>,
    native: Mutex<HashMap<String, crate::SessionId>>,
    native_bindings: Mutex<NativeBindings>,
    archives: Mutex<ArchiveCache>,
    #[cfg(test)]
    maintenance_calls: AtomicU64,
    #[cfg(test)]
    archive_reconcile_calls: AtomicU64,
    worktree_cache: worktrees::Cache,
    archiving: Mutex<std::collections::HashSet<Address>>,
    workspace_pending: Mutex<HashMap<String, (String, workspaces::Command, tokio::sync::oneshot::Sender<std::result::Result<serde_json::Value, String>>)>>,
    boot: String,
    stopped: AtomicBool,
    /// Wakes peer links when a workspace request is queued for them.
    link_wake: tokio::sync::Notify,
}

#[derive(Default)]
struct ArchiveCache {
    revisions: Option<(u64, u64)>,
    ids: Arc<HashSet<String>>,
}

#[derive(Default)]
struct NativeBindings {
    revisions: (u64, u64),
    sessions: HashMap<(String, String), agents::Change>,
}

const MAX_MESSAGE_HOPS: u16 = 8;

fn valid_delegation_chain(chain: &[String]) -> bool {
    let mut seen = HashSet::new();
    chain.len() <= usize::from(MAX_MESSAGE_HOPS) && chain.iter().all(|id| valid_id(id) && seen.insert(id))
}

fn native_message_input(message: &Message) -> String {
    let hint = if message.in_reply_to.is_none() && !message.source.session_id.starts_with("kode:notice:") {
        format!("\n\nIf this message assigns you work, complete it directly without delegating the same work again. Reply with kode_sessions_send using in_reply_to={}. Start a final completion report with “状态：完成” or “Status: complete”.", message.id)
    } else { String::new() };
    let chain = if message.delegation_chain.is_empty() {
        String::new()
    } else {
        format!("[Kode delegation chain: {}]\n", serde_json::json!(message.delegation_chain))
    };
    let relation = message.relation.as_deref().map(|value| format!("[Kode message relation: {value}]\n")).unwrap_or_default();
    format!("[Session message {} from {}/{}]\n{relation}{chain}{}{hint}", message.id, message.source.node_id, message.source.session_id, native_message_body(message))
}

fn native_message_body(message: &Message) -> std::borrow::Cow<'_, str> {
    let body = match &message.title {
        Some(title) => format!(
            "[Kode message title: {}]\n{}",
            serde_json::json!(title),
            message.content
        ).into(),
        None => std::borrow::Cow::Borrowed(message.content.as_str()),
    };
    if message.images.is_empty() {
        return body;
    }
    format!("{body}\n[Kode image attachments: {}]", serde_json::json!(message.images)).into()
}

impl Hub {
    /// Crate-internal peer controls used by the unified host registry/API.
    pub fn managed_peers(&self) -> Vec<Peer> { self.peers() }
    pub(crate) fn unregister_peer(&self, node: &str) -> Result<()> { self.remove_peer(node) }
    pub(crate) fn register_peer(self: &Arc<Self>, peer: Peer) -> Result<()> { self.add_peer(peer) }

    pub(crate) fn runtime_projector_checkpoint(&self) -> Result<Option<u64>> {
        Ok(self.ext.store.state("runtime_cursor")?.and_then(|value| value.as_u64()))
    }

    pub fn open(config: Config, ctx: &Arc<crate::Ctx>) -> Result<Arc<Self>> {
        let home = std::env::var_os("KODE_AGENT_HUB_HOME").map(PathBuf::from).or_else(dirs::home_dir).ok_or_else(||anyhow::anyhow!("Host home unavailable"))?;
        Self::open_with_agent_home(config, ctx, home)
    }
    fn open_with_agent_home(config: Config, ctx: &Arc<crate::Ctx>, home: PathBuf) -> Result<Arc<Self>> {
        let mut names = std::collections::HashSet::new();
        for p in &config.peers {
            if !valid_id(&p.node_id)
                || p.node_id == config.node_id
                || !names.insert(&p.node_id)
                || p.link_token.len() < 32
            {
                bail!("invalid peer identity or link token (minimum 32 bytes)")
            }
            if let Some(url) = &p.url {
                link::validate_url(url)?;
            }
            if let Some(ssh) = &p.ssh {
                ssh.validate()?;
                if p.url.is_some() {
                    bail!("peer must choose url or ssh")
                }
            }
        }
        let store = Arc::new(Store::open(&config.database, &config.node_id)?);
        *ctx.runtimes.workbench_store.lock() = Arc::downgrade(&store);
        ctx.runtimes.open(&config.database.with_extension("runtime.sqlite"))?;
        let peers = peers::load(&store, &config)?;
        let mcp_broker = mcp_auth_broker::McpAuthBroker::open_for_hub(&home, &config.database);
        let hub = Arc::new(Self {
            pa_usage: Default::default(),
            git_changed: Default::default(),
            document_sync: Default::default(),
            reflection_lock: Default::default(),
            ext: ext::Gateway::open(&config.database.with_extension("ext.sqlite"))?,
            extensions: extensions::Extensions::new(config.database.with_extension("agent-hub"), home),
            mcp_broker,
            agent_updates: Default::default(),
            handoff_gate: tokio::sync::Mutex::new(()),
            memory: Mutex::new(ctx.memory.clone()),
            memory_migration: Default::default(),
            store,
            config,
            peers: Mutex::new(peers),
            relay: ctx.peer_relay.clone(),
            ctx: Arc::downgrade(ctx),
            gate: Mutex::new(()),
            remote: Mutex::new(HashMap::new()),
            native: Mutex::new(HashMap::new()),
            native_bindings: Default::default(),
            archives: Default::default(),
            #[cfg(test)]
            maintenance_calls: AtomicU64::new(0),
            #[cfg(test)]
            archive_reconcile_calls: AtomicU64::new(0),
            worktree_cache: Default::default(),
            archiving: Mutex::new(std::collections::HashSet::new()),
            workspace_pending: Mutex::new(HashMap::new()),
            boot: uuid::Uuid::new_v4().to_string(),
            stopped: AtomicBool::new(false),
            link_wake: tokio::sync::Notify::new(),
        });
        agents::initialize(&hub)?;
        hub.extensions.restore(&hub)?;
        hub.mcp_broker.attach_hub(&hub);
        *ctx.node_hub.lock() = Arc::downgrade(&hub);
        Ok(hub)
    }
    pub fn start(self: &Arc<Self>) {
        if let Some(ctx) = self.ctx.upgrade() {
            pa_local::observe(self, &ctx);
        }
        ext::spawn_projector(self.clone());
        ext::spawn_watches(self.clone());
        // A restart (or a DSH `import_session`) can bring a bot's main
        // conversation back under a new session id. Follow the live successor
        // of the same CLI thread so the stored pointer never stays `exited`.
        let weak = Arc::downgrade(self);
        let mut stop = self.ext.stop_signal();
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(std::time::Duration::from_secs(10));
            loop {
                tokio::select! {
                    _ = stop.changed() => break,
                    _ = interval.tick() => {}
                }
                let Some(hub) = weak.upgrade().filter(|hub| !hub.stopped.load(Ordering::Relaxed)) else {
                    break;
                };
                match tokio::task::spawn_blocking(move || bots::follow_main_sessions(&hub)).await {
                    Ok(Ok(followed)) if !followed.is_empty() => tracing::info!(?followed, "bot main conversation followed its live successor"),
                    Ok(Err(e)) => tracing::warn!(error=%e, "bot main conversation follow-up failed"),
                    Err(e) => tracing::warn!(error=%e, "bot main conversation follow-up panicked"),
                    _ => {}
                }
            }
        });
        let weak = Arc::downgrade(self);
        let mut stop = self.ext.stop_signal();
        tokio::spawn(async move {
            let mut delay = std::time::Duration::ZERO;
            let Some(dispatch) = weak.upgrade().map(|hub| hub.store.dispatch.clone()) else { return };
            let Some(mut wake) = weak.upgrade().and_then(|hub| hub.ctx.upgrade()).map(|ctx|ctx.bus.session_wakes()) else { return };
            loop {
                tokio::select! {
                    _ = stop.changed() => break,
                    _ = tokio::time::sleep(delay) => {}
                    result = wake.changed() => if result.is_err() { break },
                    _ = dispatch.notified() => {}
                }
                let Some(hub) = weak.upgrade().filter(|hub| !hub.stopped.load(Ordering::Relaxed)) else {
                    break;
                };
                delay = match hub.tick().await {
                    Ok(false) => std::time::Duration::from_secs(15),
                    Ok(true) => std::time::Duration::from_millis(250),
                    Err(e) => {
                        tracing::warn!(error=%e,"messaging dispatch failed");
                        std::time::Duration::from_millis(250)
                    }
                };
            }
        });
        let weak = Arc::downgrade(self);
        tokio::spawn(async move {
            // Prune and reclaim worktrees in the background, as settings allow.
            // Weak, so a sleeping pass never keeps a shut-down hub's store open.
            if let Some(hub) = weak.upgrade() {
                ext::session_tools::recover_starting_sessions(&hub).await;
            }
            tokio::time::sleep(worktrees::MAINTENANCE_DELAY).await;
            while let Some(hub) = weak.upgrade().filter(|hub| !hub.stopped.load(Ordering::Relaxed)) {
                match tokio::task::spawn_blocking(move || worktrees::maintain(&hub, now())).await {
                    Ok(Err(e)) => tracing::warn!(error=%e,"worktree maintenance failed"),
                    Err(e) => tracing::warn!(error=%e,"worktree maintenance panicked"),
                    Ok(Ok(_)) => {}
                }
                tokio::time::sleep(worktrees::MAINTENANCE_INTERVAL).await;
            }
        });
        let weak = Arc::downgrade(self);
        let mut revisions = self.store.workspace_revision.subscribe();
        let mut stop = self.ext.stop_signal();
        tokio::spawn(async move {
            loop {
                revisions.borrow_and_update();
                let Some(hub) = weak.upgrade() else { break };
                let result = tokio::task::spawn_blocking(move || {
                    hub.reconcile_archive_visibility().map(drop)
                }).await;
                let retry = match result {
                    Ok(Ok(())) => false,
                    error => {
                        tracing::warn!(?error, "archive visibility reconciliation failed");
                        true
                    }
                };
                tokio::select! {
                    _ = stop.changed() => break,
                    result = revisions.changed() => if result.is_err() { break },
                    _ = tokio::time::sleep(std::time::Duration::from_secs(1)), if retry => {}
                }
            }
        });
        let weak = Arc::downgrade(self);
        let mut wake = self.store.lifecycle_wake.subscribe();
        let mut stop = self.ext.stop_signal();
        tokio::spawn(async move {
            // Archive and release idle sessions in the background, as the
            // lifecycle settings allow (disabled settings plan no work).
            tokio::select! {
                _ = stop.changed() => return,
                _ = tokio::time::sleep(session_lifecycle::MAINTENANCE_DELAY) => {}
                _ = wake.changed() => {}
            }
            let mut backstop = session_lifecycle::MAINTENANCE_INTERVAL;
            while let Some(hub) = weak.upgrade().filter(|hub| !hub.stopped.load(Ordering::Relaxed)) {
                wake.borrow_and_update();
                let pass = hub.clone();
                let failed = match tokio::task::spawn_blocking(move || session_lifecycle::maintain(&pass)).await {
                    Ok(Ok(Some(result))) => {
                        if let Some(ctx) = hub.ctx.upgrade() {
                            let effects = result["effects"].as_array().cloned().unwrap_or_default();
                            session_lifecycle::release_processes(&ctx, &effects).await;
                        }
                        false
                    }
                    Ok(Ok(None)) => false,
                    Ok(Err(e)) => {
                        tracing::warn!(error=%e, "session lifecycle maintenance failed");
                        true
                    }
                    Err(e) => {
                        tracing::warn!(error=%e, "session lifecycle maintenance panicked");
                        true
                    }
                };
                drop(hub);
                let delay = if failed { std::time::Duration::from_secs(1) } else { backstop };
                tokio::select! {
                    _ = stop.changed() => break,
                    _ = tokio::time::sleep(delay) => {
                        if !failed {
                            backstop = (backstop * 2).min(std::time::Duration::from_secs(1800));
                        }
                    }
                    result = wake.changed() => {
                        if result.is_err() { break }
                        backstop = session_lifecycle::MAINTENANCE_INTERVAL;
                        tokio::time::sleep(std::time::Duration::from_millis(150)).await;
                    }
                }
            }
        });
        let weak = Arc::downgrade(self);
        tokio::spawn(async move {
            // Keep the runtime event store bounded. Archiving happens on a
            // slow background pass, never while the view is starting.
            tokio::time::sleep(crate::runtime_retention::MAINTENANCE_DELAY).await;
            while let Some(hub) = weak.upgrade().filter(|hub| !hub.stopped.load(Ordering::Relaxed)) {
                let path = hub.config.database.with_extension("runtime.sqlite");
                match tokio::task::spawn_blocking(move || crate::runtime_retention::maintain(&hub, &path)).await {
                    Ok(Ok(report)) => tracing::debug!(%report, "runtime event retention pass"),
                    Ok(Err(e)) => tracing::warn!(error=%e, "runtime event retention pass failed; retrying next interval"),
                    Err(e) => tracing::warn!(error=%e, "runtime event retention pass panicked"),
                }
                tokio::time::sleep(crate::runtime_retention::MAINTENANCE_INTERVAL).await;
            }
        });
        // A workbench kept in a temporary directory belongs to a test run and
        // must never write this device's ledger.
        if !self.config.database.starts_with(std::env::temp_dir()) {
            let weak = Arc::downgrade(self);
            tokio::spawn(async move {
                // Book token usage into the yearly ledger before the CLIs clean
                // their own transcripts, on the same slow cadence as retention.
                tokio::time::sleep(crate::usage_ledger::MAINTENANCE_DELAY).await;
                while weak.upgrade().is_some_and(|hub| !hub.stopped.load(Ordering::Relaxed)) {
                    let ledger = crate::usage_ledger::Ledger::global();
                    let pass = tokio::task::spawn_blocking(move || ledger.map(|ledger| ledger.run_scheduled_pass())).await;
                    match pass {
                        Ok(Some(Ok(report))) => tracing::debug!(?report, "usage ledger pass"),
                        Ok(Some(Err(error))) => tracing::warn!(%error, "usage ledger pass failed; retrying next interval"),
                        Ok(None) => {}
                        Err(error) => tracing::warn!(%error, "usage ledger pass panicked"),
                    }
                    tokio::time::sleep(crate::usage_ledger::MAINTENANCE_INTERVAL).await;
                }
            });
        }
        for peer in self
            .peers()
            .iter()
            .filter(|p| p.url.is_some() || p.ssh.is_some())
        {
            link::connect(self.clone(), peer.clone());
        }
        relay_link::spawn_supervisor(self, self.relay.clone());
    }
    /// A node is addressable when a direct/SSH peer or a cloud route owns it.
    /// Direct and SSH always win: cloud routes skip node ids a peer owns.
    pub(crate) fn routable(&self, node: &str) -> bool {
        self.peers().iter().any(|p| p.node_id == node) || self.relay.route(self, node).is_some()
    }
    pub(crate) fn cloud_routes(&self) -> Vec<relay_link::CloudPeer> {
        self.relay.routes(self)
    }
    // Hold through publication so archive membership and event visibility
    // are evaluated against the same revision.
    fn reconcile_archive_visibility(&self) -> Result<parking_lot::MutexGuard<'_, ArchiveCache>> {
        #[cfg(test)]
        self.archive_reconcile_calls.fetch_add(1, Ordering::Relaxed);
        let mut cache = self.archives.lock();
        let revisions = (
            self.store.document_revision("workspaces")?,
            self.store.document_revision(session_lifecycle::DOCUMENT)?,
        );
        if cache.revisions == Some(revisions) {
            return Ok(cache);
        }
        let workspace = self.store.shared_document("workspaces")?;
        let lifecycle = self.store.shared_document(session_lifecycle::DOCUMENT)?;
        let ids = session_lifecycle::archive_projection(&workspace["value"], &lifecycle["value"]);
        if *cache.ids != ids {
            cache.ids = Arc::new(ids);
        }
        cache.revisions = Some((
            workspace["revision"].as_u64().unwrap_or_default(),
            lifecycle["revision"].as_u64().unwrap_or_default(),
        ));
        Ok(cache)
    }

    fn refresh_native_bindings(&self, live: &HashSet<(&str, &str)>) -> Result<()> {
        if live.is_empty() {
            self.native_bindings.lock().sessions.clear();
            return Ok(());
        }
        let _gate = self.gate.lock();
        let mut bindings = self.native_bindings.lock();
        let current = (
            self.store.document_revision("agents")?,
            self.store.document_revision("session-index")?,
        );
        if bindings.revisions != current {
            bindings.sessions.clear();
            bindings.revisions = current;
        } else {
            bindings.sessions.retain(|(key, thread), _| live.contains(&(key.as_str(), thread.as_str())));
        }
        Ok(())
    }
    /// Stop the hub and start closing its SSH pool. Server entry points wait
    /// for the returned task before their runtime exits.
    pub fn shutdown(&self) -> Option<tokio::task::JoinHandle<()>> {
        self.stopped.store(true, Ordering::Relaxed);
        self.relay.disable();
        // Links otherwise notice the stop only at their fallback tick.
        self.link_wake.notify_waiters();
        self.ext.stop();
        self.extensions.close();
        self.mcp_broker.shutdown_proxy();
        let pool = self.ctx.upgrade()?.ssh_pool.clone();
        let runtime = tokio::runtime::Handle::try_current().ok()?;
        Some(runtime.spawn(async move { pool.close_all().await }))
    }
    pub fn node_id(&self) -> &str {
        &self.config.node_id
    }
    pub fn is_local_node(&self, node: Option<&str>) -> bool {
        node.map(str::trim).is_none_or(|node| {
            matches!(node, "" | "local" | "self")
                || node == self.node_id()
                || self.ctx.upgrade().is_some_and(|ctx| {
                    crate::cloud_sync::CloudSyncManager::matches_installation(&ctx, node)
                })
        })
    }
    pub(crate) fn agent_authority(&self) -> Result<Option<String>> {
        agent_authority::node(self)
    }
    pub(crate) async fn execution_agents(self: &Arc<Self>) -> Result<agents::Catalog> {
        agents::execution_catalog(self).await
    }
    pub fn router(self: &Arc<Self>) -> axum::Router {
        api::router(self.clone()).merge(ext::router(self.clone()))
    }
    async fn workspace(self: &Arc<Self>, node: &str, command: workspaces::Command) -> Result<serde_json::Value> {
        if self.is_local_node(Some(node)) { return workspaces::execute(self.clone(), command).await }
        anyhow::ensure!(!command.local_only(), "session identity and archive state require the local execution controller");
        if !self.routable(node) { bail!("unknown workspace execution node") }
        let timeout = std::time::Duration::from_secs(match command {
            workspaces::Command::AgentConfiguration | workspaces::Command::DelegationConfiguration { .. } => 5,
            workspaces::Command::ArchiveSession { .. } => 35,
            _ => 15,
        });
        let id = uuid::Uuid::new_v4().to_string();
        let (send, receive) = tokio::sync::oneshot::channel();
        { let mut pending = self.workspace_pending.lock(); if pending.len() >= 32 { bail!("too many workspace requests") }; pending.insert(id.clone(), (node.into(), command, send)); }
        self.link_wake.notify_waiters();
        struct Cleanup<'a>(&'a Hub, String);
        impl Drop for Cleanup<'_> { fn drop(&mut self) { self.0.workspace_pending.lock().remove(&self.1); } }
        let _cleanup = Cleanup(self,id.clone());
        let response = tokio::time::timeout(timeout, receive).await;
        self.workspace_pending.lock().remove(&id);
        match response { Ok(Ok(Ok(value))) => Ok(value), Ok(Ok(Err(error))) => bail!(error), _ => bail!("workspace node is unavailable; no local directory fallback") }
    }
    async fn serve_peer_image(&self, peer: &str, message_id: &str, id: String, offset: u64) -> Result<serde_json::Value> {
        let message = self.store.get(message_id)?.filter(|message| {
            message.target.node_id == peer && message.source.node_id == self.node_id()
                && message.expires_at > now() && message.images.iter().any(|image| image["id"] == id)
        }).ok_or_else(|| anyhow::anyhow!("image is not attached to a message for this peer"))?;
        drop(message);
        let (status, value) = tokio::task::spawn_blocking(move || crate::session_images::read_peer_chunk(id, offset)).await?;
        if status != 200 {
            bail!("session image is unavailable");
        }
        Ok(value)
    }

    fn cache_peer_images(self: &Arc<Self>, message: &Message) {
        let hub = self.clone();
        let message = message.clone();
        tokio::spawn(async move {
            for image in message.images {
                let Some(id) = image["id"].as_str() else { continue };
                let result = crate::remote_devices::read_image_chunks(id, |offset| {
                    let command = workspaces::Command::SessionImage { message_id: message.id.clone(), id: id.to_owned(), offset };
                    let hub = &hub;
                    let peer = &message.source.node_id;
                    async move { hub.workspace(peer, command).await.map_err(|error| error.to_string()) }
                }).await;
                match result {
                    Ok((mime, bytes)) => {
                        let id = id.to_owned();
                        let _ = tokio::task::spawn_blocking(move || crate::session_images::store_peer_image(&id, &mime, &bytes)).await;
                    }
                    Err(error) => tracing::debug!(%error, "session image prefetch failed"),
                }
            }
        });
    }

    fn local_directory(&self) -> Result<Vec<SessionInfo>> {
        let mut sessions = self.store.sessions()?;
        let archived = self.reconcile_archive_visibility()?.ids.clone();
        if archived.is_empty() {
            return Ok(sessions);
        }
        let gui_prefix = "kode:runtime:gui:";
        fn native_thread(id: &str) -> Option<(&str, &str)> {
            id.strip_prefix("kode:")
                .and_then(|id| id.split_once(':'))
                .filter(|(backend, _)| *backend != "runtime")
        }
        let mut seeds: Vec<_> = archived.iter().cloned().collect();
        for id in archived.iter() {
            // Saved numeric IDs can predate the runtime publication.
            if let Some(id) = id.strip_prefix(gui_prefix) {
                if id.parse::<u64>().is_ok() {
                    seeds.push(id.to_owned());
                }
            } else if id.parse::<u64>().is_ok() {
                seeds.push(format!("{gui_prefix}{id}"));
            }
        }
        for row in sessions.iter().filter(|row| row.runtime == "kode") {
            if let Some((backend, thread)) = native_thread(&row.address.session_id) {
                if archived.contains(&session_catalog::native_archive_id(backend, thread)) {
                    seeds.push(thread.to_owned());
                }
            }
        }
        let archived: HashSet<_> = session_lifecycle::expand_ids(self, &seeds).into_iter().collect();
        for row in &mut sessions {
            let id = &row.address.session_id;
            row.archived = archived.contains(id) || (row.runtime == "kode"
                && native_thread(id).is_some_and(|(_, thread)| archived.contains(thread)));
        }
        Ok(sessions)
    }

    fn directory(&self) -> Result<Vec<SessionInfo>> {
        let mut all = self.local_directory()?;
        for sessions in self.remote.lock().values() {
            all.extend(sessions.clone());
        }
        Ok(all)
    }
    fn message_relation(&self, source: &str, target: &Address, reply: bool) -> Result<&'static str> {
        if target.node_id == self.node_id() {
            let origin_owner = ext::session_tools::session_owner(self, source)?.map(|bot| bot.id);
            let target_owner = ext::session_tools::session_owner(self, &target.session_id)?.map(|bot| bot.id);
            if origin_owner == target_owner {
                let tree = self.store.document(session_tree::DOCUMENT)?;
                let links = &tree["value"]["links"];
                let source_keys = ext::session_tools::session_keys(self, source);
                let target_keys = ext::session_tools::session_keys(self, &target.session_id);
                let linked = |children: &[String], parents: &[String]| {
                    children.iter().filter_map(|child| session_tree::local_parent(links, child))
                        .any(|parent| parents.iter().any(|key| key == parent))
                };
                if linked(&target_keys, &source_keys) {
                    return Ok("child_assignment");
                }
                if linked(&source_keys, &target_keys) {
                    return Ok("child_report");
                }
            }
        }
        Ok(if reply { "peer_reply" } else { "peer_request" })
    }

    pub(super) fn send(&self, source: &str, req: SendRequest) -> Result<Message> {
        self.send_with_images(source, req, vec![], false, false)
    }
    pub(super) fn send_assignment(&self, source: &str, req: SendRequest) -> Result<Message> {
        self.send_with_images(source, req, vec![], true, false)
    }

    fn send_with_images(&self, source: &str, req: SendRequest, images: Vec<serde_json::Value>, managed: bool, default_interrupt: bool) -> Result<Message> {
        self.send_with_lineage(source, req, images, managed, default_interrupt, Vec::new(), None)
    }

    fn resolve_local_pa_address(&self, target: &mut Address) {
        if target.node_id != self.node_id() || target.session_id.parse::<u64>().is_err() {
            return;
        }
        let Some(ctx) = self.ctx.upgrade() else { return };
        if pa_local::active_session_id(&ctx).as_deref() != Some(target.session_id.as_str()) {
            return;
        }
        if let Some(session) = crate::cloud_sync::session_snapshots(&ctx).iter().find_map(|row| {
            (row["local_id"].as_u64() == target.session_id.parse().ok())
                .then(|| row["dto"]["messaging_session_id"].as_str()).flatten()
        }) {
            target.session_id = session.to_owned();
        }
    }

    fn send_with_lineage(
        &self,
        source: &str,
        mut req: SendRequest,
        images: Vec<serde_json::Value>,
        managed: bool,
        default_interrupt: bool,
        mut delegation_chain: Vec<String>,
        pa_hops: Option<u16>,
    ) -> Result<Message> {
        if !integrations::settings(self)?.messaging_enabled {bail!("Session communication is disabled in Kode settings")}
        let _guard = self.gate.lock();
        if !valid_id(&req.target.node_id)
            || !valid_id(&req.target.session_id)
            || !valid_id(&req.idempotency_key)
            || req.content.trim().is_empty()
            || req.content.len() > MAX_CONTENT_BYTES
            || !(1..=86400).contains(&req.ttl_seconds)
        {
            bail!("invalid message, idempotency key or ttl")
        }
        if req.title.as_deref().is_some_and(|title| !valid_message_title(title)) {
            bail!("message title must be a nonempty single line of at most {MAX_TITLE_CHARS} characters");
        }
        if !self
            .store
            .sessions()?
            .iter()
            .any(|s| s.address.session_id == source)
        {
            bail!("unknown source session")
        }
        if req.target.node_id != self.node_id() && !self.routable(&req.target.node_id) {
            bail!("unknown peer")
        }
        self.resolve_local_pa_address(&mut req.target);
        if self.archiving.lock().contains(&req.target) {
            bail!("Target session is being archived; refresh before sending more work")
        }
        if req.relation.is_some() && !ext::session_tools::is_pa_dispatch_message(req.relation.as_deref(), None) {
            bail!("unsupported explicit message relation");
        }
        if ext::session_tools::is_pa_dispatch_message(req.relation.as_deref(), req.title.as_deref())
            && pa_hops.is_none()
        {
            bail!("PA dispatch requires the PA session");
        }
        if !valid_delegation_chain(&delegation_chain) {
            bail!("invalid delegation chain");
        }
        let mut hop_count = pa_hops.unwrap_or_default();
        if let Some(reply) = &req.in_reply_to {
            let original = self
                .store
                .get(reply)?
                .ok_or_else(|| anyhow::anyhow!("unknown request"))?;
            if original.target.node_id != self.node_id()
                || (original.target.session_id != source && pa_local::accepted_child(&original) != Some(source))
                || original.source != req.target
            {
                bail!("reply does not match request participants: please reply to the direct requester, or omit in_reply_to to send a new message")
            }
            if !original.delegation_chain.is_empty() {
                if !delegation_chain.is_empty() && delegation_chain != original.delegation_chain {
                    bail!("reply delegation chain differs from the request");
                }
                delegation_chain = original.delegation_chain;
            }
            hop_count = original.hop_count + 1;
            if hop_count > MAX_MESSAGE_HOPS {
                bail!("reply chain limit reached; start a new explicit request")
            }
        }
        let local = req.target.node_id == self.node_id();
        if local
            && !self
                .store
                .sessions()?
                .iter()
                .any(|s| s.address == req.target)
        {
            bail!("unknown target session")
        }
        if local && req.in_reply_to.is_none() && !delegation_chain.is_empty() {
            let owner = ext::session_tools::session_owner(self, &req.target.session_id)?;
            if owner.is_some_and(|bot| delegation_chain.iter().any(|id| id == &bot.id))
                || (delegation_chain.iter().any(|id| id == "pa")
                    && ext::session_tools::is_pa_session(self, &req.target.session_id))
            {
                bail!("delegation cycle detected");
            }
        }
        let relation = if managed {
            "child_assignment"
        } else {
            self.message_relation(source, &req.target, req.in_reply_to.is_some())?
        };
        let m = Message {
            relation: Some(match ext::session_tools::pa_dispatch_kind(req.relation.as_deref(), req.title.as_deref()) {
                Some(ext::session_tools::PaDispatchKind::Ask) => ext::session_tools::RELATION_PA_ASK,
                Some(ext::session_tools::PaDispatchKind::Task) => ext::session_tools::RELATION_PA_TASK,
                None => relation,
            }.into()),
            id: uuid::Uuid::new_v4().to_string(),
            source: Address {
                node_id: self.node_id().into(),
                session_id: source.into(),
            },
            target: req.target,
            content: req.content,
            images,
            title: req.title.map(|title| title.trim().to_owned()),
            idempotency_key: req.idempotency_key,
            in_reply_to: req.in_reply_to,
            interrupt: if default_interrupt { relation.starts_with("child_") } else { req.interrupt },
            hop_count,
            delegation_chain,
            created_at: now(),
            expires_at: now() + req.ttl_seconds * 1000,
            status: if local {
                Status::Received
            } else {
                Status::Queued
            },
            detail: None,
        };
        let target_session = m.target.session_id.clone();
        let inserted_id = m.id.clone();
        let saved = self.store.insert_message(m, managed, default_interrupt)?;
        drop(_guard);
        if local && saved.id == inserted_id && saved.status == Status::Received {
            if let Err(error) = session_lifecycle::reactivate(self, &target_session) {
                tracing::debug!(%error, session_id = %target_session, "session lifecycle reactivate skipped");
            }
        }
        self.notify_pa_reply(&saved);
        Ok(saved)
    }

    fn notify_pa_reply(&self, message: &Message) {
        if message.status == Status::Received {
            if let (Some(ctx), Some(id)) = (self.ctx.upgrade(), message.in_reply_to.as_deref()) {
                pa_local::refresh_contact(self, &ctx, id);
            }
        }
    }

    fn receive(&self, peer: &str, mut m: Message) -> Result<Message> {
        let _guard = self.gate.lock();
        if m.source.node_id != peer
            || m.target.node_id != self.node_id()
            || !valid_id(&m.id)
            || !valid_id(&m.source.session_id)
            || !valid_id(&m.target.session_id)
            || !valid_id(&m.idempotency_key)
            || m.content.trim().is_empty()
            || m.content.len() > MAX_CONTENT_BYTES
            || m.title.as_deref().is_some_and(|title| !valid_message_title(title))
            || m.images.len() > 16
            || m.images.iter().any(|image| {
                image["id"].as_str().is_none_or(|id| id.len() != 32 || !id.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()))
                    || !matches!(image["mime"].as_str(), Some("image/png" | "image/jpeg" | "image/gif" | "image/webp"))
                    || image["size"].as_u64().is_none_or(|size| size == 0 || size > kode_relay_protocol::MAX_ATTACHMENT_BYTES)
            })
            || m.relation.as_deref().is_some_and(|relation| !matches!(relation,
                "child_assignment" | "child_report" | "peer_request" | "peer_reply"
                    | ext::session_tools::RELATION_PA_ASK | ext::session_tools::RELATION_PA_TASK))
            || m.hop_count > MAX_MESSAGE_HOPS
            || !valid_delegation_chain(&m.delegation_chain)
            || m.expires_at.saturating_sub(m.created_at) > 86400 * 1000
        {
            bail!("invalid peer message")
        }
        self.resolve_local_pa_address(&mut m.target);
        if !self.store.sessions()?.iter().any(|s| s.address == m.target) {
            bail!("unknown target session")
        }
        if ext::session_tools::pa_dispatch_kind(m.relation.as_deref(), m.title.as_deref()) == Some(ext::session_tools::PaDispatchKind::Ask)
            && m.expires_at > now() && self.store.get(&m.id)?.is_none()
        {
            ext::session_tools::accept_pa_ask(self, &m).map_err(|e| anyhow::anyhow!(e.1))?;
        }
        if self.archiving.lock().contains(&m.target) {
            bail!("Target session is being archived; refresh before sending more work")
        }
        match kode_protocol::transition_message(
            &m.status,
            kode_protocol::TransitionEvidence::InboundReceived {
                expired: m.expires_at <= now(),
            },
        ) {
            kode_protocol::TransitionOutcome::Changed { to, detail, .. } => {
                m.status = to;
                m.detail = detail;
            }
            kode_protocol::TransitionOutcome::Noop => {
                m.detail = None;
            }
            kode_protocol::TransitionOutcome::Invalid { reason } => bail!("{reason}"),
        }
        let target_session = m.target.session_id.clone();
        let saved = self.store.insert(m)?;
        drop(_guard);
        if saved.status == Status::Received {
            if let Err(error) = session_lifecycle::reactivate(self, &target_session) {
                tracing::debug!(%error, session_id = %target_session, "session lifecycle reactivate skipped");
            }
        }
        self.notify_pa_reply(&saved);
        Ok(saved)
    }
    fn receipt(&self, peer: &str, id: &str, status: Status, detail: Option<String>) -> Result<()> {
        let _guard = self.gate.lock();
        let mut m = self
            .store
            .get(id)?
            .ok_or_else(|| anyhow::anyhow!("unknown receipt"))?;
        if m.source.node_id != self.node_id()
            || m.target.node_id != peer
            || detail.as_ref().is_some_and(|s| s.len() > 1024)
        {
            bail!("invalid receipt authority")
        }
        if let kode_protocol::TransitionOutcome::Changed { to, detail, .. } =
            kode_protocol::transition_message(
                &m.status,
                kode_protocol::TransitionEvidence::PeerReceipt { status, detail },
            )
        {
            m.status = to;
            m.detail = detail;
            self.store.save(&m)?;
            drop(_guard);
            if let Some(ctx) = self.ctx.upgrade() {
                pa_local::refresh_contact(self, &ctx, id);
            }
        }
        Ok(())
    }
    #[cfg(test)]
    fn claim(&self, session: &str) -> Result<Vec<Message>> {
        self.claim_for_runtime(session, true)
    }
    fn claim_for_runtime(&self, session: &str, queued_messages: bool) -> Result<Vec<Message>> {
        let _guard = self.gate.lock();
        self.store.heartbeat(session)?;
        self.claim_received(session, queued_messages)
    }
    fn claim_for_tick(&self, session: &str) -> Result<Vec<Message>> {
        let _guard = self.gate.lock();
        self.store.renew_native_lease_if_due(session)?;
        self.claim_received(session, true)
    }
    fn claim_received(&self, session: &str, queued_messages: bool) -> Result<Vec<Message>> {
        if self.archiving.lock().contains(&Address { node_id: self.node_id().into(), session_id: session.into() }) { return Ok(vec![]); }
        let mut pending = Vec::new();
        for mut m in self.store.inbox(session)? {
            if m.target.node_id == self.node_id()
                && m.target.session_id == session
                && m.status == Status::Received
            {
                if m.source.node_id != self.node_id()
                    && ext::session_tools::pa_dispatch_kind(m.relation.as_deref(), m.title.as_deref()) == Some(ext::session_tools::PaDispatchKind::Task)
                {
                    continue;
                }
                if m.expires_at <= now() {
                    if let kode_protocol::TransitionOutcome::Changed { to, detail, .. } =
                        kode_protocol::transition_message(
                            &m.status,
                            kode_protocol::TransitionEvidence::DeadlineElapsed {
                                local_target: true,
                                local_source: m.source.node_id == self.node_id(),
                            },
                        )
                    {
                        m.status = to;
                        m.detail = detail;
                        self.store.save(&m)?;
                    }
                    continue;
                }
                if !m.interrupt && !queued_messages {
                    if let kode_protocol::TransitionOutcome::Changed { to, detail, .. } =
                        kode_protocol::transition_message(
                            &m.status,
                            kode_protocol::TransitionEvidence::UnsupportedFeature {
                                reason: "Update the receiving runtime for non-interrupting delivery"
                                    .into(),
                            },
                        )
                    {
                        m.status = to;
                        m.detail = detail;
                        self.store.save(&m)?;
                    }
                    continue;
                }
                // Persist before handing work to another process. No blind redelivery.
                if let kode_protocol::TransitionOutcome::Changed { to, .. } =
                    kode_protocol::transition_message(
                        &m.status,
                        kode_protocol::TransitionEvidence::Claimed,
                    )
                {
                    m.status = to;
                    self.store.save(&m)?;
                    match pa_local::review_delivery(self, &mut m) {
                        Ok(true) => {
                            if let kode_protocol::TransitionOutcome::Changed { to, detail, .. } =
                                kode_protocol::transition_message(&m.status, kode_protocol::TransitionEvidence::Settled {
                                    status: Status::Accepted,
                                    detail: Some("duplicate PA delivery already received".into()),
                                })
                            {
                                m.status = to;
                                m.detail = detail;
                                self.store.save(&m)?;
                                continue;
                            }
                        }
                        Err(error) => tracing::warn!(%error, "PA delivery review unavailable"),
                        Ok(false) => {}
                    }
                    pending.push(m);
                    break;
                }
            }
        }
        Ok(pending)
    }
    fn settle(
        &self,
        session: &str,
        id: &str,
        status: Status,
        detail: Option<String>,
    ) -> Result<Message> {
        let _guard = self.gate.lock();
        let mut m = self
            .store
            .get(id)?
            .ok_or_else(|| anyhow::anyhow!("unknown message"))?;
        if m.target.node_id != self.node_id()
            || m.target.session_id != session
            || detail.as_ref().is_some_and(|s| s.len() > 1024)
        {
            bail!("invalid settlement")
        }
        match kode_protocol::transition_message(
            &m.status,
            kode_protocol::TransitionEvidence::Settled { status, detail },
        ) {
            kode_protocol::TransitionOutcome::Changed { to, detail, .. } => {
                m.status = to;
                m.detail = detail;
                self.store.save(&m)?;
                drop(_guard);
                if m.status == Status::Accepted {
                    if let Err(error) = session_lifecycle::reactivate(self, session) {
                        tracing::debug!(%error, session_id = %session, "session lifecycle reactivate on settle skipped");
                    }
                }
                Ok(m)
            }
            kode_protocol::TransitionOutcome::Noop => Ok(m),
            kode_protocol::TransitionOutcome::Invalid { reason } => bail!("{reason}"),
        }
    }
    async fn tick(&self) -> Result<bool> {
        let Some(ctx) = self.ctx.upgrade() else {
            self.shutdown();
            return Ok(false);
        };
        // Existing PTY/ACP sessions stay owned by their original runtime.
        let rows: Vec<_> = ctx
            .sessions
            .lock()
            .iter()
            .map(|(id, s)| {
                (
                    *id,
                    s.state.title.clone(),
                    s.session_id.clone(),
                    s.state.status,
                    s.backend_key.clone(),
                    s.pty.is_some(),
                    s.launch_config.clone(),
                    s.agent_profile_id.clone(),
                    s.cwd.clone(),
                    s.state.model.clone(),
                )
            })
            .collect();
        let live_ids: HashSet<_> = rows.iter().map(|row| row.0).collect();
        let dispatch = ctx.runtimes.dispatch_index()?;
        let removed: Vec<_> = self
            .native
            .lock()
            .iter()
            .filter(|(_, id)| !live_ids.contains(id) && !dispatch.live.contains(id))
            .map(|(key, _)| key.clone())
            .collect();
        for old in removed {
            self.native.lock().remove(&old);
            self.store.offline(&old)?;
        }
        let live_bindings = rows.iter().filter_map(|row| Some((row.4.as_str(), row.2.as_deref()?))).collect();
        self.refresh_native_bindings(&live_bindings)?;
        // Polling an idle mailbox need not copy every session's event history
        // or acquire the claim gate. New arrivals are picked up next tick.
        let has_work = self.store.has_open_messages()?;
        let active = has_work || !dispatch.live.is_empty() || rows.iter().any(|row| !matches!(row.3, kode_core::session::state::Status::Exited(_)));
        for (id, title, uuid, status, backend_key, has_pty, config, profile_id, cwd, model) in rows {
            if let Some(thread_id) = uuid.as_ref() {
                let key = (backend_key.clone(), thread_id.clone());
                let change = agents::Change::Bind {
                    key: backend_key.clone(), profile_id, thread_id: thread_id.clone(), config,
                    cwd: cwd.to_string_lossy().into(), title: title.clone(), model: Some(model),
                };
                let _gate = self.gate.lock();
                let mut bindings = self.native_bindings.lock();
                if bindings.sessions.get(&key) != Some(&change) {
                    agents::change(self, change.clone())?;
                    bindings.sessions.insert(key, change);
                }
            }
            // A backend config key is an independent identity, even when two CLI
            // installations happen to expose the same native session UUID.
            let sid = uuid
                .map(|u| format!("kode:{backend_key}:{u}"))
                .filter(|s| valid_id(s))
                .unwrap_or_else(|| format!("kode:{}:{id}", self.boot));
            let replaced: Vec<_> = self
                .native
                .lock()
                .iter()
                .filter(|(key, runtime_id)| **runtime_id == id && *key != &sid)
                .map(|(key, _)| key.clone())
                .collect();
            for old in replaced {
                self.native.lock().remove(&old);
                self.store.offline(&old)?;
            }
            self.native.lock().insert(sid.clone(), id);
            let exited = matches!(status, kode_core::session::state::Status::Exited(_));
            self.store.sync_native_session(&sid, &title, !exited)?;
            if exited || !has_work {
                continue;
            }
            if status != kode_core::session::state::Status::Idle
                || (!has_pty && ctx.acp.get(id).is_none())
                || crate::pending_interaction(&ctx, id).is_some()
            {
                continue;
            }
            if let Some(m) = self.claim_for_tick(&sid)?.first() {
                let text = native_message_input(m);
                match crate::submit_text_input(&ctx, id, &text).await {
                    Ok(()) => {
                        if pa_local::active_session_id(&ctx).as_deref() == Some(id.to_string().as_str()) {
                            ctx.bus.emit(crate::EventEnvelope::new(id, "message", pa_local::system_input::delivery(self,m,serde_json::json!({
                                "role": "user", "text": text, "messaging_message_id": m.id,
                            }))));
                        }
                        self.settle(
                            &sid,
                            &m.id,
                            Status::Accepted,
                            Some("submitted to runtime; processing is not confirmed".into()),
                        )?;
                    }
                    Err(_) => {
                        self.settle(
                            &sid,
                            &m.id,
                            Status::Uncertain,
                            Some("runtime submission failed; do not automatically retry".into()),
                        )?;
                    }
                }
            }
        }
        // Native submission may have awaited a host; re-read the cheap index.
        let dispatch = ctx.runtimes.dispatch_index()?;
        let gui_online = !dispatch.idle_gui.is_empty() && ctx.runtimes.available("gui");
        for &id in &dispatch.idle_gui {
            if !gui_online { break; }
            let sid=format!("kode:runtime:gui:{id}");
            if !has_work {
                self.store.renew_native_lease_if_due(&sid)?;
                continue;
            }
            if crate::pending_interaction(&ctx,id).is_some(){continue}
            if let Some(message)=self.claim_for_tick(&sid)?.first(){
                let text = native_message_input(&message);
                let result=ctx.runtimes.command(id,"input",pa_local::system_input::delivery(self,message,serde_json::json!({"text":text})),&message.id).await;
                self.settle(&sid,&message.id,if result.is_ok(){Status::Accepted}else{Status::Uncertain},Some(if result.is_ok(){"submitted to runtime; processing is not confirmed"}else{"runtime submission unconfirmed; do not automatically retry"}.into()))?;
            }
        }
        if !has_work {
            return Ok(active);
        }
        let _guard = self.gate.lock();
        for mut m in self.store.open_messages()? {
            if m.target.node_id == self.node_id() && !self.store.online(&m.target.session_id)? {
                if let kode_protocol::TransitionOutcome::Changed { to, detail, .. } =
                    kode_protocol::transition_message(
                        &m.status,
                        kode_protocol::TransitionEvidence::OwnerLeaseExpired,
                    )
                {
                    m.status = to;
                    m.detail = detail;
                    self.store.save(&m)?;
                }
            }
            if m.expires_at <= now() {
                if let kode_protocol::TransitionOutcome::Changed { to, detail, .. } =
                    kode_protocol::transition_message(
                        &m.status,
                        kode_protocol::TransitionEvidence::DeadlineElapsed {
                            local_target: m.target.node_id == self.node_id(),
                            local_source: m.source.node_id == self.node_id(),
                        },
                    )
                {
                    m.status = to;
                    m.detail = detail;
                    self.store.save(&m)?;
                }
            }
        }
        Ok(active)
    }
}

pub(crate) fn open_headless(ctx: &Arc<crate::Ctx>, defaults: Config) -> Result<Arc<Hub>> {
    let config = match std::env::var_os("KODE_MESSAGING_CONFIG") {
        Some(path) => serde_json::from_slice(&std::fs::read(path)?)?,
        None => defaults,
    };
    Hub::open(config, ctx)
}

pub fn configured_router(ctx: &Arc<crate::Ctx>) -> Result<axum::Router> {
    let Some(path) = std::env::var_os("KODE_MESSAGING_CONFIG") else {
        return Ok(axum::Router::new());
    };
    let config: Config = serde_json::from_slice(&std::fs::read(path)?)?;
    let hub = Hub::open(config, ctx)?;
    hub.start();
    Ok(hub.router())
}
