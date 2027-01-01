use std::collections::{HashMap, VecDeque};
use std::io::{BufRead, Read, Write};
use std::net::{Ipv4Addr, SocketAddr};
use std::path::{Path as FsPath, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        Path, Query,
    },
    http::{header, HeaderMap, Request, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{delete, get, post},
    Extension, Json, Router,
};
use base64::Engine;
use kode_core::{
    config::{BackendConfig, Config},
    process::HideConsole,
    session::{state::Status as CoreStatus, Session},
    CoreEvent, SessionId,
};
use kode_memory::{
    budget::{BudgetStore, PENALTY_BLACKLIST, PENALTY_REJECT},
    git_sync,
    store::{ReviewOutcome, SearchOpts, Verdict},
    MemoryStore,
};
use parking_lot::Mutex;
use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::{broadcast, mpsc};

pub mod account;
pub mod acp;
pub mod attachments;
pub mod avatar_assets;
pub mod backend_probe;
pub mod backend_caps;
pub mod cloud_sync;
mod cursor_auth;
mod cursor_cloud_usage;
pub mod hook_relay;
pub mod headless_mcp;
pub mod host_discovery;
mod hosted_sessions;
pub mod messaging;
pub mod ssh_pool;
pub mod node_directory;
pub mod node_ws;
pub mod mobile_setup;
pub mod model_usage;
pub mod quota_usage;
pub mod net;
pub mod remote_devices;
pub mod remote_hosts;
mod directory_cache;
pub mod pending_watch;
pub mod runtime;
pub mod runtime_retention;
mod disk_maintenance;
pub mod usage_ledger;
mod scan_cache;
pub mod semantic;
pub mod session_images;
mod file_preview;
mod workspace_archive;
pub mod session_mcp;
pub mod session_naming;
mod session_relay;
mod session_subagents;
pub mod worker_inventory;

pub use hook_relay::HookRelay;

const DEFAULT_PORT: u16 = 47870;

#[derive(Clone)]
pub struct Ctx {
    pub cloud_sync: Arc<Mutex<std::sync::Weak<cloud_sync::Inner>>>,
    pub runtimes: Arc<runtime::Registry>,
    pub agent_backends: Arc<parking_lot::RwLock<Option<messaging::agents::Catalog>>>,
    pub acp: Arc<acp::Registry>,
    pub config: Config,
    pub sessions: Arc<Mutex<HashMap<SessionId, Session>>>,
    pub core_tx: mpsc::UnboundedSender<CoreEvent>,
    pub next_id: Arc<Mutex<SessionId>>,
    pub bus: Arc<BridgeBus>,
    pub token: Arc<String>,
    pub shells: Arc<ShellManager>,
    pub memory: Option<Arc<MemoryHandle>>,
    pub node_hub: Arc<Mutex<std::sync::Weak<messaging::Hub>>>,
    /// Messaging links tunnelled through the cloud agent socket (`peer.link.v1`).
    pub peer_relay: Arc<messaging::PeerRelay>,
    pub ssh_pool: Arc<ssh_pool::SshTunnelPool>,
    pub hosts: Arc<remote_hosts::records::HostStore>,
    pub listen_addr: Arc<Mutex<Option<SocketAddr>>>,
    /// HookRelay UDS 路径。None = relay 未启用,create_session 不注入 KODE_HOOK_SOCK。
    /// GUI 通过 AppState::new 把自己的 HookRelay socket 传进来;headless binary 在 run() 里创建。
    pub hook_relay_socket: Option<PathBuf>,
}

pub struct MemoryHandle {
    pub root: PathBuf,
    pub store: tokio::sync::Mutex<MemoryStore>,
    pub budget: tokio::sync::Mutex<BudgetStore>,
}

impl MemoryHandle {
    pub fn open() -> Option<Arc<Self>> {
        let root = resolve_memory_root();
        let store = match MemoryStore::open(&root) {
            Ok(s) => s,
            Err(e) => {
                tracing::warn!(error = %e, root = %root.display(), "memory store disabled");
                return None;
            }
        };
        let budget = match BudgetStore::open(&root) {
            Ok(b) => b,
            Err(e) => {
                tracing::warn!(error = %e, root = %root.display(), "memory budget disabled");
                return None;
            }
        };
        Some(Arc::new(Self {
            root,
            store: tokio::sync::Mutex::new(store),
            budget: tokio::sync::Mutex::new(budget),
        }))
    }
}

const SHELL_RING_BUFFER_CAPACITY: usize = 50 * 1024;

pub struct ShellManager {
    shells: Arc<Mutex<HashMap<u32, BridgeShell>>>,
    next_id: Mutex<u32>,
}

struct BridgeShell {
    writer: Arc<Mutex<Box<dyn Write + Send>>>,
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
    master: Box<dyn MasterPty + Send>,
    ring_buffer: VecDeque<u8>,
    cwd: String,
}

impl BridgeShell {
    fn push_bytes(&mut self, bytes: &[u8]) {
        for &b in bytes {
            if self.ring_buffer.len() >= SHELL_RING_BUFFER_CAPACITY {
                self.ring_buffer.pop_front();
            }
            self.ring_buffer.push_back(b);
        }
    }
}

impl ShellManager {
    pub fn new() -> Self {
        Self {
            shells: Arc::new(Mutex::new(HashMap::new())),
            next_id: Mutex::new(1),
        }
    }

    fn alloc_id(&self) -> u32 {
        let mut g = self.next_id.lock();
        let id = *g;
        *g += 1;
        id
    }
}

impl Default for ShellManager {
    fn default() -> Self {
        Self::new()
    }
}

fn resolve_memory_root() -> PathBuf {
    if let Some(v) = std::env::var_os("KODE_MEMORY_ROOT") {
        return PathBuf::from(v);
    }
    dirs::home_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join(".kode-memory")
}

/// Outbound bridge event. Also deserializable so relay/sync-server/GUI
/// consumers can share the exact same wire shape instead of private structs.
/// Unknown fields are intentionally ignored ("The API only grows").
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EventEnvelope {
    #[serde(default = "default_wire_protocol_version")]
    pub protocol_version: String,
    #[serde(default = "default_schema_version")]
    pub schema_version: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seq: Option<u64>,
    pub session_id: SessionId,
    pub ts: u64,
    #[serde(rename = "type")]
    pub r#type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upstream_seq: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_id: Option<String>,
    pub payload: Value,
}

fn default_wire_protocol_version() -> String {
    "v1".to_string()
}

fn default_schema_version() -> u32 {
    1
}

impl EventEnvelope {
    pub fn new(session_id: SessionId, typ: impl Into<String>, payload: Value) -> Self {
        Self {
            protocol_version: default_wire_protocol_version(),
            schema_version: 1,
            seq: None,
            session_id,
            ts: now_ms(),
            r#type: typ.into(),
            upstream_seq: None,
            node_id: None,
            payload,
        }
    }

    /// Projects the bridge wire event into the canonical L1 stream envelope.
    /// PTY byte frames carry no semantic `seq`; they stay out of the JSON
    /// protocol sequence chain and are represented with `seq = 0` here.
    pub fn to_stream_envelope(&self) -> kode_protocol::StreamEnvelope {
        let mut env = kode_protocol::StreamEnvelope::new(
            self.seq.unwrap_or(0),
            self.ts,
            self.r#type.clone(),
            self.payload.clone(),
        )
        .with_session(self.session_id.to_string());
        env.protocol_version = self.protocol_version.clone();
        env.schema_version = self.schema_version;
        if let Some(node_id) = &self.node_id {
            env = env.with_node(node_id.clone());
        }
        if let Some(upstream_seq) = self.upstream_seq {
            env = env.with_upstream_seq(upstream_seq);
        }
        env
    }
}

pub struct BridgeBus {
    session_wake: tokio::sync::watch::Sender<()>,
    tx: broadcast::Sender<EventEnvelope>,
    seq: std::sync::atomic::AtomicU64,
    history: Mutex<HashMap<SessionId, Vec<EventEnvelope>>>,
    semantic_tasks: Mutex<HashMap<SessionId, tokio::task::AbortHandle>>,
}

impl BridgeBus {
    pub fn new() -> Self {
        let (tx, _) = broadcast::channel(256);
        Self {
            tx,
            session_wake: tokio::sync::watch::channel(()).0,
            seq: std::sync::atomic::AtomicU64::new(0),
            history: Mutex::new(HashMap::new()),
            semantic_tasks: Mutex::new(HashMap::new()),
        }
    }

    pub fn session_wakes(&self) -> tokio::sync::watch::Receiver<()> {
        self.session_wake.subscribe()
    }

    pub fn latest_seq(&self) -> u64 {
        self.seq.load(std::sync::atomic::Ordering::Relaxed)
    }

    pub fn subscribe(&self) -> broadcast::Receiver<EventEnvelope> {
        self.tx.subscribe()
    }

    pub(crate) fn subscribe_with_cursor(&self) -> (broadcast::Receiver<EventEnvelope>, u64) {
        let _history = self.history.lock();
        (self.subscribe(), self.latest_seq())
    }

    pub(crate) fn replace_semantic_task(&self, id: SessionId, task: tokio::task::AbortHandle) {
        if let Some(previous) = self.semantic_tasks.lock().insert(id, task) {
            previous.abort();
        }
    }

    pub fn emit(&self, mut env: EventEnvelope) {
        if matches!(env.r#type.as_str(), "session.created" | "session.exited") {
            self.session_wake.send_replace(());
        }
        if env.r#type == "session.exited" {
            if let Some(task) = self.semantic_tasks.lock().remove(&env.session_id) {
                task.abort();
            }
        }
        if env.r#type != "pty_bytes" && env.r#type != "shell.pty_bytes" {
            let mut h = self.history.lock();
            let seq = self.seq.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
            env.seq = Some(seq);
            let list = h.entry(env.session_id).or_default();
            // History cursors are exclusive (last ts + 1). Ensure a later event
            // cannot share a cursor with an already-read event.
            if let Some(last) = list.last() {
                env.ts = env.ts.max(last.ts.saturating_add(1));
            }
            if env.r#type == "message"
                && env.payload["source"] == "acp"
                && env.payload["id"].is_string()
            {
                // ACP broadcasts incremental text but retains one message per
                // stable id, so a long response cannot evict pending requests.
                if let Some(index) = list.iter().position(|item| {
                    item.r#type == "message" && item.payload["id"] == env.payload["id"]
                }) {
                    list.remove(index);
                    list.push(env.clone());
                } else {
                    list.push(env.clone());
                }
            } else if env.r#type == "meta" {
                // Metadata is state, not timeline content. Long restored Codex
                // sessions can replay thousands of token_count records; keeping
                // every one evicts all message events from this 1000-item ring,
                // so cloud/mobile receives the session shell but no transcript.
                // Keep one merged snapshot in history while still broadcasting
                // every original event below for live consumers.
                let mut stored = env.clone();
                if let Some(index) = list.iter().rposition(|item| item.r#type == "meta") {
                    let previous = list.remove(index);
                    if let (Some(previous), Some(current)) =
                        (previous.payload.as_object(), stored.payload.as_object_mut())
                    {
                        let mut merged = previous.clone();
                        for (key, value) in current.iter() {
                            // JSON null means "this incremental event did not
                            // update the field", so retain the prior value.
                            if !value.is_null() {
                                merged.insert(key.clone(), value.clone());
                            }
                        }
                        *current = merged;
                    }
                }
                list.push(stored);
            } else {
                list.push(env.clone());
            }
            if list.len() > 1000 {
                let drop_n = list.len() - 1000;
                list.drain(0..drop_n);
            }
            let _ = self.tx.send(env);
        } else {
            let _ = self.tx.send(env);
        }
    }

    pub(crate) fn retained_after(&self, after_seq: u64) -> Vec<EventEnvelope> {
        let mut events: Vec<_> = self.history.lock().values().flatten()
            .filter(|event| event.seq.is_some_and(|seq| seq > after_seq))
            .cloned()
            .collect();
        events.sort_unstable_by_key(|event| event.seq);
        events
    }

    /// Read a session's retained events in place, without cloning them.
    pub fn with_history<R>(&self, id: SessionId, read: impl FnOnce(&[EventEnvelope]) -> R) -> R {
        read(
            self.history
                .lock()
                .get(&id)
                .map(Vec::as_slice)
                .unwrap_or_default(),
        )
    }

    /// Retained events of a session. `from` is the legacy inclusive timestamp
    /// cursor; `after_seq` is the exclusive semantic sequence cursor used by
    /// `stream.seq_history` consumers to backfill exactly what a lagged stream
    /// missed. Both cursors can be combined.
    pub fn history_for(
        &self,
        id: SessionId,
        from: u64,
        limit: usize,
        after_seq: Option<u64>,
    ) -> Vec<EventEnvelope> {
        self.history
            .lock()
            .get(&id)
            .map(|v| {
                v.iter()
                    .filter(|e| e.ts >= from)
                    .filter(|e| match (after_seq, e.seq) {
                        (Some(after), Some(seq)) => seq > after,
                        (Some(_), None) => true, // PTY bytes carry no semantic seq
                        (None, _) => true,
                    })
                    .take(limit)
                    .cloned()
                    .collect()
            })
            .unwrap_or_default()
    }
}

impl Default for BridgeBus {
    fn default() -> Self {
        Self::new()
    }
}

pub fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

impl Ctx {
    pub fn backend_for_session(
        &self,
        key: &str,
        thread: Option<&str>,
    ) -> anyhow::Result<BackendConfig> {
        if let Some(catalog) = self.agent_backends.read().as_ref() {
            return messaging::agents::resolve(catalog, key, thread);
        }
        self.config
            .backend(key)
            .cloned()
            .ok_or_else(|| anyhow::anyhow!("Agent is not configured"))
    }

    /// Fresh configuration for Agent selection. The in-process catalog still
    /// holds this execution machine's historical (including legacy) bindings.
    async fn execution_agents(&self) -> anyhow::Result<Option<messaging::agents::Catalog>> {
        let hub = self.node_hub.lock().upgrade();
        if let Some(hub) = hub {
            if hub.agent_authority()?.is_some() {
                return Ok(Some(hub.execution_agents().await?));
            }
        }
        Ok(self.agent_backends.read().clone())
    }

    fn agent_authority(&self) -> anyhow::Result<Option<String>> {
        let hub = self.node_hub.lock().upgrade();
        Ok(hub.map(|hub| hub.agent_authority()).transpose()?.flatten())
    }

    async fn launch_backend(&self, key: &str, thread: Option<&str>) -> anyhow::Result<(String, BackendConfig, Option<Value>, Option<String>)> {
        if let Some(thread) = thread {
            if let Some(catalog) = self.agent_backends.read().as_ref() {
                if let Some(bound) = messaging::agents::bound_backend(catalog, key, thread) {
                    let mut bound = bound?;
                    if let Some(model) = messaging::agents::bound_model(catalog, key, thread) {
                        bound.default_model = Some(model);
                    }
                    let profile_id = messaging::agents::bound_profile_id(catalog, key, thread);
                    return Ok((key.into(), bound, None, profile_id));
                }
            }
        }
        let Some(catalog) = self.execution_agents().await? else {
            let key = if key.is_empty() { &self.config.default_backend } else { key };
            return Ok((key.into(), self.backend_for_session(key, thread)?, None, None));
        };
        let managed = self.agent_authority()?.is_some();
        let key = if key.is_empty() {
            match catalog.default_key() {
                Some(key) => key,
                None if !managed && catalog.default_profile_id.is_none() => &self.config.default_backend,
                None => anyhow::bail!("No default Agent is available in the controlling Kode configuration; select a configured Agent"),
            }
        } else { key };
        let default = if thread.is_none() { catalog.default_selection(key).cloned() } else { None };
        let profile = catalog.active_key(key).map(|_| key.to_owned());
        let key = catalog.canonical_key(catalog.active_key(key).unwrap_or(key));
        let backend = messaging::agents::resolve(&catalog, key, thread)?;
        if managed && (!backend.is_enabled() || backend.command == "dsh") {
            anyhow::bail!("The configured Agent is not available in the terminal runtime; select another Agent or use DSH");
        }
        let profile = profile.or_else(|| catalog.profile_id(key).map(str::to_owned));
        Ok((key.into(), backend, default, profile))
    }

    pub fn backends(&self) -> HashMap<String, BackendConfig> {
        self.agent_backends
            .read()
            .as_ref()
            .map(|catalog| catalog.backends.clone())
            .unwrap_or_else(|| self.config.backends.clone())
    }

    pub fn alloc_id(&self) -> SessionId {
        let mut g = self.next_id.lock();
        let id = *g;
        *g += 1;
        id
    }

    pub fn is_admin_token(&self, candidate: &str) -> bool {
        constant_eq(candidate, &self.token) || self.runtimes.matches_extra_admin_token(candidate)
    }

    pub fn effective_memory(&self) -> Option<Arc<MemoryHandle>> {
        self.memory
            .clone()
            .or_else(|| self.runtimes.memory_or_open())
    }

    pub fn active_memory_if_open(&self) -> Option<Arc<MemoryHandle>> {
        self.memory
            .clone()
            .or_else(|| self.runtimes.opened_memory())
    }
}

pub mod direct_pairing;

pub async fn run() -> anyhow::Result<()> {
    run_headless(bridge_bind(), |_, _, _| async { Ok(()) }).await
}

pub async fn run_headless<F, Fut>(bind: SocketAddr, startup: F) -> anyhow::Result<()>
where
    F: FnOnce(cloud_sync::CloudSyncManager, direct_pairing::DirectPairings, SocketAddr) -> Fut,
    Fut: std::future::Future<Output = anyhow::Result<()>>,
{
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| {
                tracing_subscriber::EnvFilter::new("info,kode_bridge=debug,kode_core=debug")
            }),
        )
        .try_init()
        .ok();

    if bind.ip().is_loopback() && bind.port() == DEFAULT_PORT {
        if let Some((origin, wb_token, node)) = host_discovery::probe_running_workbench().await {
            let parsed_addr = reqwest::Url::parse(&origin)
                .ok()
                .and_then(|u| u.port())
                .map(|port| SocketAddr::from(([127, 0, 0, 1], port)))
                .unwrap_or(bind);
            let temp_ctx = build_runtime_ctx(Config::load(), wb_token.clone());
            let cloud = cloud_sync::CloudSyncManager::for_headless(temp_ctx);
            let pairings = direct_pairing::DirectPairings::default();
            startup(cloud, pairings, parsed_addr).await?;
            let _ = host_discovery::reload_workbench_host(&origin, &wb_token).await;
            let node_id = node["node_id"].as_str().unwrap_or("workbench");
            println!(
                "Kode host service is already running at {origin} ({node_id}); reloaded configuration."
            );
            return Ok(());
        }
    }

    // The desktop bridge and `kode headless` share the default port. Whichever
    // starts second moves to an ephemeral port instead of failing: a headless
    // instance must come up next to a running desktop.
    let (listener, used_fallback) = net::bind_with_fallback(bind).await?;
    let actual = listener.local_addr()?;
    if used_fallback {
        tracing::warn!(requested = %bind, addr = %actual, "bridge port occupied; using fallback port");
    }
    let token = load_or_init_bridge_token()?;
    let config = Config::load();
    let (core_tx, core_rx) = mpsc::unbounded_channel();

    // 创建实例独占 HookRelay。bind 失败 → None,
    // 降级为无 hook(turn_finished 等功能静默不可用,不阻断启动)。
    let hook_relay = HookRelay::new().await.ok();
    let hook_relay_socket = hook_relay.as_ref().map(|r| r.socket_path().to_path_buf());

    let ctx = Arc::new(Ctx {
        runtimes: Default::default(),
        cloud_sync: Default::default(),
        agent_backends: Default::default(),
        acp: Arc::new(acp::Registry::default()),
        config,
        sessions: Arc::new(Mutex::new(HashMap::new())),
        core_tx,
        next_id: Arc::new(Mutex::new(1)),
        bus: Arc::new(BridgeBus::new()),
        token: Arc::new(token),
        shells: Arc::new(ShellManager::new()),
        memory: MemoryHandle::open(),
        node_hub: Default::default(),
        peer_relay: Default::default(),
        ssh_pool: Default::default(),
        hosts: Default::default(),
        listen_addr: Arc::new(Mutex::new(None)),
        hook_relay_socket,
    });

    spawn_event_router(Arc::clone(&ctx), core_rx);
    spawn_status_ticker(Arc::clone(&ctx));
    spawn_turn_hold_from_bus(Arc::clone(&ctx));
    spawn_memory_pending_watcher(Arc::clone(&ctx));
    spawn_memory_recall_aggregator(Arc::clone(&ctx));

    // spawn HookRelay 主循环(需要 ctx.bus)。
    if let Some(relay) = hook_relay {
        let bus = Arc::clone(&ctx.bus);
        let core_tx = ctx.core_tx.clone();
        tokio::spawn(async move { relay.run(bus, core_tx).await });
    }

    // 注入 settings.json hook(幂等)。仅当 HookRelay 启用时才有意义 ——
    // 否则 hook command 会引用一个没人监听的 socket,codebuddy/claude hook 静默失败。
    for (label, path) in kode_memory::hook_setup::target_settings()
        .into_iter()
        .chain(kode_memory::hook_setup::codex_hook_targets())
    {
        if let Err(e) = kode_memory::hook_setup::remove_pretooluse_hooks(&path) {
            tracing::warn!(label, error = %e, "pretooluse hook cleanup failed");
        }
    }
    if ctx.hook_relay_socket.is_some() {
        inject_hooks_into_settings();
    }

    let cloud = cloud_sync::CloudSyncManager::for_headless(Arc::clone(&ctx));
    cloud.set_headless().await.map_err(anyhow::Error::msg)?;
    let pairings = direct_pairing::DirectPairings::default();
    *ctx.listen_addr.lock() = Some(actual);
    let shutdown = shutdown_signal();
    tokio::pin!(shutdown);
    tokio::select! {
        result = startup(cloud.clone(), pairings.clone(), actual) => result?,
        _ = &mut shutdown => return Ok(()),
    }
    let default_node_id = format!("headless-{}", cloud.installation_id());
    let private_config = |node_id: String| -> anyhow::Result<messaging::Config> {
        Ok(messaging::Config {
            node_id,
            database: state_path()?.with_file_name("headless-messaging.sqlite"),
            peers: Vec::new(),
        })
    };
    let (hub_config, _workbench_lease) = if std::env::var_os("KODE_MESSAGING_CONFIG").is_none() {
        match host_discovery::HeadlessWorkbenchLease::prepare(&default_node_id)? {
            Some((cfg, admin_token, existing_conn, conn_path, prev_bytes)) => {
                ctx.runtimes.add_admin_token(admin_token);
                let lease = host_discovery::HeadlessWorkbenchLease::publish(
                    actual,
                    existing_conn,
                    conn_path,
                    prev_bytes,
                )?;
                (cfg, lease)
            }
            None => (private_config(default_node_id.clone())?, None),
        }
    } else {
        (private_config(default_node_id.clone())?, None)
    };
    let (hub, _workbench_lease) = match messaging::open_headless(&ctx, hub_config) {
        Ok(hub) => (hub, _workbench_lease),
        // The desktop service already holds the shared store's lock. Serve this
        // instance from a private store and withdraw the document it does not
        // own, rather than failing to start next to a healthy desktop.
        Err(error) => {
            tracing::warn!(error = %error, "shared workbench store is in use; using a private store");
            drop(_workbench_lease);
            let hub = messaging::open_headless(&ctx, private_config(default_node_id)?)?;
            (hub, None)
        }
    };
    let router = build_router_with_pairings(Arc::clone(&ctx), pairings, hub.router());
    hub.start();
    cloud.start_saved();
    headless_mcp::register();
    tracing::info!(addr = %actual, "kode-bridge listening");
    let (stop, stopped) = tokio::sync::oneshot::channel();
    let server = axum::serve(listener, bridge_service(router)).with_graceful_shutdown(async {
        let _ = stopped.await;
    });
    let server = std::future::IntoFuture::into_future(server);
    tokio::pin!(server);
    let result = tokio::select! {
        result = &mut server => result,
        _ = &mut shutdown => {
            let _ = stop.send(());
            tokio::time::timeout(Duration::from_secs(5), &mut server).await.unwrap_or(Ok(()))
        }
    };
    if let Some(cleanup) = hub.shutdown() {
        let _ = cleanup.await;
    }
    let ids: Vec<_> = ctx.sessions.lock().keys().copied().collect();
    for id in ids {
        let _ = delete_session(&ctx, id);
    }
    for (_, shell) in ctx.shells.shells.lock().drain() {
        let _ = shell.killer.lock().kill();
    }
    result?;
    Ok(())
}

async fn shutdown_signal() {
    #[cfg(unix)]
    {
        // A closed terminal sends SIGHUP. Take it as a shutdown request so the
        // workbench document this process published is put back on the way out.
        let terminate = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate());
        let hangup = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::hangup());
        if let (Ok(mut terminate), Ok(mut hangup)) = (terminate, hangup) {
            tokio::select! {
                _ = terminate.recv() => {}
                _ = hangup.recv() => {}
                _ = tokio::signal::ctrl_c() => {}
            }
            return;
        }
    }
    let _ = tokio::signal::ctrl_c().await;
}

/// 把 kode 管理的 hook 写入 codebuddy/claude settings.json + codex hooks.json。
/// 幂等(用 `_kode_managed` 标记去重),重复调用只更新不追加。与 GUI 的
/// `memory_mcp::spawn_startup_probe` 对称,确保远端 bridge 也能自动配置 hook。
fn inject_hooks_into_settings() {
    let relay_cmd = kode_memory::hook_setup::build_codebuddy_hook_command();
    for (label, path) in kode_memory::hook_setup::target_settings() {
        if let Err(e) = kode_memory::hook_setup::inject_stop_hook(&path, &relay_cmd) {
            tracing::warn!(label, error = %e, "stop hook inject failed");
        }
        if let Err(e) = kode_memory::hook_setup::inject_notification_hook(&path, &relay_cmd) {
            tracing::warn!(label, error = %e, "notification hook inject failed");
        }
        if let Err(e) = kode_memory::hook_setup::inject_user_prompt_submit_hook(&path, &relay_cmd) {
            tracing::warn!(label, error = %e, "user_prompt_submit hook inject failed");
        }
        if let Err(e) = kode_memory::hook_setup::inject_session_start_hook(&path, &relay_cmd) {
            tracing::warn!(label, error = %e, "session_start hook inject failed");
        }
        if label == "codebuddy" {
            if let Err(e) = kode_memory::hook_setup::inject_config_change_hook(&path, &relay_cmd) {
                tracing::warn!(label, error = %e, "config_change hook inject failed");
            }
        }
    }
    for (label, path) in kode_memory::hook_setup::codex_hook_targets() {
        let cmd = kode_memory::hook_setup::build_codex_hook_command_for(&path);
        if let Err(e) = kode_memory::hook_setup::inject_codex_hooks(&path, &cmd) {
            tracing::warn!(label, error = %e, "codex family hook inject failed");
        }
    }
}

/// 构建注入到子进程的 extra env。镜像本地 `transport/local.rs` 的逻辑:
/// - `KODE_HOST=1`:memory/hook 只在 Kode 托管进程中激活
/// - `KODE_HOOK_SOCK`:hook command 定位 relay socket(仅当 ctx 启用了 HookRelay)
/// - `KODE_SESSION_ID`:让 `kode-memory codebuddy-hook` 把 codebuddy 的 uuid session_id
///   改写成 kode tab id(u64),使 relay 能正确路由
/// - `KODE_MEMORY_ROOT`:让 hook 子进程与 bridge/MCP 使用同一份 memory root
/// - `TERM_THEME` / `COLORFGBG`:让 cursor-agent / Claude / 其它 TUI 跳过 OSC 11
fn build_session_env(
    ctx: &Ctx,
    id: SessionId,
    backend_key: &str,
    term_theme: Option<&str>,
) -> Vec<(String, String)> {
    let mut env = Vec::new();
    env.push(("KODE_HOST".to_string(), "1".to_string()));
    if let Some(sock) = ctx.hook_relay_socket.as_deref() {
        env.push((
            "KODE_HOOK_SOCK".to_string(),
            sock.to_string_lossy().into_owned(),
        ));
    }
    env.push(("KODE_SESSION_ID".to_string(), id.to_string()));
    env.push(("KODE_GUI_PROCESS_ID".into(), std::process::id().to_string()));
    if std::env::var("KODE_GUI_RUNTIME").as_deref() != Ok("1") {
        if let Some(origin) = session_mcp::headless_origin(ctx) {
            env.push(("KODE_SESSION_MCP_ORIGIN".into(), origin));
        }
    }
    env.push(("KODE_BACKEND_KEY".to_string(), backend_key.to_string()));
    env.push((
        "KODE_MEMORY_ROOT".to_string(),
        resolve_memory_root().display().to_string(),
    ));
    let dark = kode_core::pty::parse_term_theme(term_theme).unwrap_or(true);
    env.extend(kode_core::pty::terminal_theme_env(dark));
    env
}

/// Construct the shared runtime without installing hooks or changing GUI state.
/// Used by the messaging service and isolated protocol tests.
pub fn build_runtime_ctx(config: Config, token: String) -> Arc<Ctx> {
    build_runtime_ctx_with_hooks(config, token, None)
}

fn build_runtime_ctx_with_hooks(config: Config, token: String, relay: Option<HookRelay>) -> Arc<Ctx> {
    let (core_tx, core_rx) = mpsc::unbounded_channel();
    let ctx = Arc::new(Ctx {
        runtimes: Default::default(),
        cloud_sync: Default::default(),
        agent_backends: Default::default(),
        acp: Arc::new(acp::Registry::default()),
        config,
        sessions: Arc::new(Mutex::new(HashMap::new())),
        core_tx,
        next_id: Arc::new(Mutex::new(1)),
        bus: Arc::new(BridgeBus::new()),
        token: Arc::new(token),
        shells: Arc::new(ShellManager::new()),
        // The unified workbench service is also the remote memory service.
        // Open the vault lazily (effective_memory) so a service that nobody
        // queries never emits memory events; the watcher and host/status both
        // observe the same opened handle once a memory request arrives.
        memory: None,
        node_hub: Default::default(),
        peer_relay: Default::default(),
        ssh_pool: Default::default(),
        hosts: Default::default(),
        listen_addr: Arc::new(Mutex::new(None)),
        hook_relay_socket: relay.as_ref().map(|relay| relay.socket_path().to_path_buf()),
    });
    spawn_event_router(Arc::clone(&ctx), core_rx);
    spawn_status_ticker(Arc::clone(&ctx));
    spawn_turn_hold_from_bus(Arc::clone(&ctx));
    spawn_memory_pending_watcher(Arc::clone(&ctx));
    spawn_memory_recall_aggregator(Arc::clone(&ctx));
    if let Some(relay) = relay {
        tokio::spawn(relay.run(ctx.bus.clone(), ctx.core_tx.clone()));
    }
    ctx
}

#[doc(hidden)]
pub fn build_test_ctx(config: Config, token: String) -> Arc<Ctx> {
    // Tests must never migrate into the user's real host registry.
    if std::env::var_os(remote_hosts::records::HOSTS_PATH_ENV).is_none() {
        let dir = tempfile::tempdir().expect("temporary host registry");
        let path = dir.path().join("unified-hosts.json");
        std::env::set_var(remote_hosts::records::HOSTS_PATH_ENV, &path);
        std::mem::forget(dir);
    }
    build_runtime_ctx(config, token)
}

pub fn bridge_bind() -> SocketAddr {
    let port = std::env::var("KODE_BRIDGE_PORT")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(DEFAULT_PORT);
    let host = std::env::var("KODE_BRIDGE_BIND")
        .ok()
        .and_then(|s| s.parse::<Ipv4Addr>().ok())
        .unwrap_or(Ipv4Addr::new(127, 0, 0, 1));
    SocketAddr::new(host.into(), port)
}

fn state_path() -> anyhow::Result<PathBuf> {
    let dir = dirs::home_dir()
        .ok_or_else(|| anyhow::anyhow!("home dir not available"))?
        .join(".kode");
    std::fs::create_dir_all(&dir)?;
    Ok(dir.join("state.json"))
}

pub fn load_or_init_bridge_token() -> anyhow::Result<String> {
    let path = state_path()?;
    if let Some(token) = saved_bridge_token(&path) {
        return Ok(token);
    }
    let token = uuid::Uuid::new_v4().simple().to_string();
    let value = json!({ "schema_version": 1, "bridge_token": token });
    let parent = path
        .parent()
        .ok_or_else(|| anyhow::anyhow!("invalid bridge state path"))?;
    let mut file = tempfile::NamedTempFile::new_in(parent)?;
    file.write_all(&serde_json::to_vec_pretty(&value)?)?;
    file.persist(path)?;
    Ok(token)
}

fn saved_bridge_token(path: &FsPath) -> Option<String> {
    let state: Value = serde_json::from_slice(&std::fs::read(path).ok()?).ok()?;
    state["bridge_token"].as_str().filter(|token| !token.is_empty()).map(str::to_owned)
}

pub fn spawn_event_router(ctx: Arc<Ctx>, mut rx: mpsc::UnboundedReceiver<CoreEvent>) {
    tokio::spawn(async move {
        while let Some(ev) = rx.recv().await {
            match ev {
                CoreEvent::PtyBytes { id, bytes } => {
                    if let Some(s) = ctx.sessions.lock().get_mut(&id) {
                        s.feed(&bytes, false);
                    }
                    let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
                    ctx.bus.emit(EventEnvelope::new(
                        id,
                        "pty_bytes",
                        json!({ "bytes_b64": b64 }),
                    ));
                }
                CoreEvent::PtyExited { id, code } => {
                    if let Some(s) = ctx.sessions.lock().get_mut(&id) {
                        s.mark_exited(code);
                    }
                    ctx.bus.emit(EventEnvelope::new(
                        id,
                        "session.exited",
                        json!({ "exit_code": code }),
                    ));
                }
                CoreEvent::JsonlMeta {
                    id,
                    model,
                    title,
                    native_title,
                    session_uuid,
                    tokens,
                    input_tokens,
                    output_tokens,
                    cached_tokens,
                    cost_usd,
                    context_pct,
                    ..
                } => {
                    let mut title = title;
                    let semantic_retarget = {
                        let mut sessions = ctx.sessions.lock();
                        if let Some(s) = sessions.get_mut(&id) {
                            if let Some(m) = &model {
                                s.state.model = m.clone();
                            }
                            if native_title && title.is_some() && s.state.pending_native_title.is_none() {
                                s.task_naming = None;
                            }
                            if s.state.title_pinned && (!native_title || s.state.pending_native_title.is_some()) { title = None; }
                            if let Some(t) = &title {
                                s.state.title = t.clone();
                            }
                            let retarget = if let Some(sid) = &session_uuid {
                                let should_start_semantic = s.claim_semantic_session(sid);
                                s.session_id = Some(sid.clone());
                                if should_start_semantic {
                                    s.backend_kind()
                                        .map(|backend| (backend, s.cwd.clone(), sid.clone()))
                                } else {
                                    None
                                }
                            } else {
                                None
                            };
                            if let Some(t) = tokens {
                                s.state.tokens = Some(t);
                            }
                            if let Some(t) = input_tokens {
                                s.state.tokens_input = Some(t);
                            }
                            if let Some(t) = output_tokens {
                                s.state.tokens_output = Some(t);
                            }
                            if let Some(t) = cached_tokens {
                                s.state.tokens_cached = Some(t);
                            }
                            s.state.cost_usd = cost_usd;
                            retarget
                        } else {
                            None
                        }
                    };
                    if let Some((backend, cwd, sid)) = semantic_retarget {
                        semantic::spawn(id, backend, cwd, sid, Arc::clone(&ctx.bus));
                    }
                    messaging::native_title::retry_pending(&ctx.sessions, id);
                    ctx.bus.emit(EventEnvelope::new(
                        id,
                        "meta",
                        json!({
                            "model": model,
                            "title": title,
                            "native_title": native_title,
                            "session_uuid": session_uuid,
                            "tokens": tokens,
                            "input_tokens": input_tokens,
                            "output_tokens": output_tokens,
                            "cached_tokens": cached_tokens,
                            "cost_usd": cost_usd,
                            "context_pct": context_pct,
                        }),
                    ));
                }
                CoreEvent::BusEvent {
                    id,
                    event_type,
                    payload,
                } => {
                    ctx.bus.emit(EventEnvelope::new(id, event_type, payload));
                }
                CoreEvent::TurnHold { id, active } => {
                    if let Some(s) = ctx.sessions.lock().get_mut(&id) {
                        if active {
                            s.mark_turn_start_fallback();
                        } else {
                            s.mark_turn_end();
                        }
                    }
                }
            }
        }
    });
}

/// 周期(200ms)tick 所有 session 的状态(starting→idle / busy→idle),
/// 状态变化时通过 bus emit `session.status`,让远端 GUI 能实时看到状态。
/// GUI 端的 `spawn_prompt_scan_loop`(state.rs)做同样的事 —— bridge 端需要
/// 独立 tick,因为 GUI 端没有 bridge sessions 的引用。
fn spawn_status_ticker(ctx: Arc<Ctx>) {
    tokio::spawn(session_naming::observe(&ctx));
    spawn_turn_hold_from_bus(Arc::clone(&ctx));
    tokio::spawn(async move {
        tracing::info!("status ticker started (200ms interval)");
        let mut last_status: HashMap<SessionId, &'static str> = HashMap::new();
        let mut wake = ctx.bus.session_wakes();
        loop {
            if ctx.sessions.lock().values().all(|s| matches!(s.state.status, CoreStatus::Exited(_))) {
                tokio::select! { _ = wake.changed() => {}, _ = tokio::time::sleep(Duration::from_secs(30)) => {} }
            } else {
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
            let mut sessions = ctx.sessions.lock();
            for (id, s) in sessions.iter_mut() {
                // s.feed() 会在 event_router 里同步把 Starting/Idle 改成 Busy;
                // tick_status() 只负责 Busy→Idle 等超时翻转。这里不能只比较
                // tick 前后,否则会漏掉 feed() 造成的 Busy。
                s.tick_status();
                let current = status_label(s.state.status);
                if last_status.get(id).copied() != Some(current) {
                    tracing::info!(
                        session_id = id,
                        status = current,
                        "status changed → emit session.status"
                    );
                    last_status.insert(*id, current);
                    ctx.bus.emit(EventEnvelope::new(
                        *id,
                        "session.status",
                        json!({ "status": current }),
                    ));
                }
            }
        }
    });
}

/// jsonl `turn_ended` / semantic 发出的 turn_finished 不经过 HookRelay。
/// 这里把 bus 上的结束信号同步到 Session.turn_hold,否则 Cursor 思考期锁住的
/// busy 永远翻不回去。
fn spawn_turn_hold_from_bus(ctx: Arc<Ctx>) {
    tokio::spawn(async move {
        let mut rx = ctx.bus.subscribe();
        loop {
            match rx.recv().await {
                Ok(env) if env.r#type == "session.session_uuid_mapped" => {
                    // The headless host needs the same explicit binding as the
                    // desktop host; new Codex/Cursor sessions never guess by cwd/mtime.
                    let transcript = env.payload["transcript_path"].as_str();
                    let uuid = env.payload["session_uuid"].as_str();
                    let path_buf = transcript.map(PathBuf::from);
                    let cursor_semantic = uuid.and_then(|uuid| {
                        let path_buf = path_buf.as_ref()?;
                        let mut locked = ctx.sessions.lock();
                        let session = locked.get_mut(&env.session_id)?;
                        let backend = session.backend_kind()?;
                        if backend != kode_core::session::jsonl_tail::Backend::Cursor
                            || !session.accepts_transcript_path(path_buf)
                        {
                            return None;
                        }
                        let should_spawn = session.claim_semantic_session(uuid);
                        session.session_id = Some(uuid.to_string());
                        Some((backend, should_spawn, path_buf.clone()))
                    });
                    let retargeted = if let Some((backend, should_spawn, cursor_path)) =
                        cursor_semantic
                    {
                        if should_spawn {
                            semantic::spawn_path(
                                env.session_id,
                                backend,
                                cursor_path,
                                Arc::clone(&ctx.bus),
                            );
                        }
                        true
                    } else if let Some(session) = ctx.sessions.lock().get(&env.session_id) {
                        if let Some(path) = path_buf.clone() {
                            session.retarget_tail(path)
                        } else if let Some(uuid) = uuid {
                            session.retarget_tail_to_session_id(uuid)
                        } else {
                            false
                        }
                    } else {
                        false
                    };
                    if retargeted {
                        if let Some(uuid) = uuid {
                            kode_core::session::backend::bind_hook_conversation(
                                uuid,
                                env.session_id,
                            );
                            let codex_semantic = {
                                let mut locked = ctx.sessions.lock();
                                locked.get_mut(&env.session_id).and_then(|session| {
                                    let backend = session.backend_kind()?;
                                    if !backend.is_codex_family() {
                                        return None;
                                    }
                                    let path = path_buf
                                        .as_ref()
                                        .filter(|p| session.accepts_transcript_path(p))
                                        .cloned()
                                        .or_else(|| {
                                            kode_core::session::jsonl_tail::resolve_session_path(
                                                backend,
                                                &session.cwd,
                                                uuid,
                                            )
                                        })?;
                                    session.session_id = Some(uuid.to_string());
                                    session.claim_semantic_session(uuid).then_some((backend, path))
                                })
                            };
                            if let Some((backend, path)) = codex_semantic {
                                semantic::spawn_path(
                                    env.session_id,
                                    backend,
                                    path,
                                    Arc::clone(&ctx.bus),
                                );
                            }
                        }
                    }
                }
                Ok(env) if env.r#type == "session.turn_started" => {
                    if let Some(s) = ctx.sessions.lock().get_mut(&env.session_id) {
                        s.mark_turn_start_with_id(env.payload["turn_id"].as_str());
                    }
                }
                Ok(env) if env.r#type == "session.turn_finished" => {
                    if env.payload["lifecycle_applied"] == true {
                        continue;
                    }
                    if let Some(s) = ctx.sessions.lock().get_mut(&env.session_id) {
                        s.mark_turn_end_with_id(env.payload["turn_id"].as_str());
                    }
                }
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                _ => {}
            }
        }
    });
}

/// 远端 memory MCP 写入 pending 后,无头 bridge 需要主动把 pending 数推给 GUI。
/// GUI 通过 `memory.pending` 事件更新状态栏 badge,再用 HTTP API 拉取/审核详情。
fn spawn_memory_pending_watcher(ctx: Arc<Ctx>) {
    tokio::spawn(async move {
        tracing::info!("memory pending watcher started");
        let mut last: Option<usize> = None;
        let mut watch = None;
        loop {
            if let Some(watcher) = &watch {
                crate::pending_watch::PendingWatch::changed(watcher).await;
            }
            let Some(mem) = ctx.active_memory_if_open() else {
                tokio::time::sleep(Duration::from_secs(15)).await;
                continue;
            };
            watch.get_or_insert_with(|| pending_watch::PendingWatch::new(&mem.root));
            let count = {
                let store = mem.store.lock().await;
                match store.count_pending() {
                    Ok(n) => n,
                    Err(e) => {
                        tracing::warn!(error = %e, "memory.count_pending failed");
                        continue;
                    }
                }
            };
            if last != Some(count) {
                last = Some(count);
                ctx.bus.emit(EventEnvelope::new(
                    0,
                    "memory.pending",
                    json!({ "count": count }),
                ));
            }
        }
    });
}

/// Mirror the desktop GUI's 30-day recall aggregation and `recall_seen`
/// cleanup in the headless bridge. `aggregate_recall_30d` resets the counters,
/// prunes the dedupe table and replays metrics, so it is idempotent.
fn spawn_memory_recall_aggregator(ctx: Arc<Ctx>) {
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(5)).await;
        loop {
            if let Some(mem) = ctx.active_memory_if_open() {
                let mut store = mem.store.lock().await;
                if let Err(error) = store.aggregate_recall_30d() {
                    tracing::warn!(error = %error, "memory.aggregate_recall_30d failed");
                }
            }
            tokio::time::sleep(Duration::from_secs(3600)).await;
        }
    });
}

pub fn build_router(ctx: Arc<Ctx>) -> Router {
    let messaging = messaging::configured_router(&ctx).expect("invalid KODE_MESSAGING_CONFIG");
    build_router_with_pairings(ctx, direct_pairing::DirectPairings::default(), messaging)
}

/// The service every Kode bridge is served with. It attaches each request's
/// peer address, which loopback-only handlers extract as `ConnectInfo<SocketAddr>`;
/// a router served without it answers them with 500. The desktop used to serve
/// its bridge bare, so `POST /api/v1/host/reload` from the CLI always failed there.
pub fn bridge_service(
    router: Router,
) -> axum::extract::connect_info::IntoMakeServiceWithConnectInfo<Router, SocketAddr> {
    router.into_make_service_with_connect_info::<SocketAddr>()
}

fn pa_mobile_routes() -> Router {
    Router::new()
        .route("/api/v1/activity", get(messaging::activity::list))
        .route("/api/v1/activity/act", post(messaging::activity::act))
        .route("/api/v1/pa/state", get(messaging::pa_local::state))
        .route("/api/v1/pa/runtime", axum::routing::put(messaging::pa_local::runtime))
        .route("/api/v1/pa/reconcile", post(messaging::pa_local::reconcile))
        .route("/api/v1/pa/messages", post(messaging::pa_local::message))
        .route("/api/v1/pa/messages/:id", get(messaging::pa_local::message_state))
        .route("/api/v1/pa/decisions", get(messaging::pa_home::api).post(messaging::pa_home::api))
        .route("/api/v1/pa/mind/bootstrap", post(messaging::pa_home::mind::api))
        .route("/api/v1/pa/revisions/:id/rollback", post(messaging::ext::pa_revert_revision))
        .route("/api/v1/pa/revisions", get(messaging::ext::pa_revisions))
        .route("/api/v1/pa/revisions/:id/revert", post(messaging::ext::pa_revert_revision))
        .route("/api/v1/pa/proposals", get(messaging::pa_local::proposals))
        .route("/api/v1/pa/threads/rotate", post(messaging::pa_local::rotate))
        .route("/api/v1/pa/proposals/:id/review", post(messaging::pa_local::review))
        .route("/api/v1/pa/profile", get(messaging::pa_local::profile).put(messaging::pa_local::update_profile))
        .route("/api/v1/pa/profile/episodes", delete(messaging::pa_local::delete_episodes))
        .route("/api/v1/pa/profile/episodes/:id", delete(messaging::pa_local::delete_episode))
}

pub(crate) fn build_router_with_pairings(
    ctx: Arc<Ctx>,
    pairings: direct_pairing::DirectPairings,
    messaging: Router,
) -> Router {
    remote_hosts::migration::migrate_once(&ctx);
    let jobs = remote_hosts::jobs::Jobs::new(Arc::clone(&ctx.hosts));
    let ops = Arc::new(remote_hosts::api::Ops::default());
    let protected = node_directory::router(&ctx)
        .merge(node_ws::router(Arc::clone(&ctx)))
        .merge(remote_hosts::api::router(Arc::clone(&ctx), jobs, ops))
        .merge(pa_mobile_routes())
        .route("/api/v1/pa/incognito/:id/attachments", post(messaging::pa_local::private_upload).layer(axum::extract::DefaultBodyLimit::max(kode_relay_protocol::MAX_ATTACHMENT_REQUEST_BYTES)))
        .route("/api/v1/pa/incognito", post(messaging::pa_local::incognito))
        .route("/api/v1/pa/incognito/:id/messages", post(messaging::pa_local::incognito_message))
        .route("/api/v1/pa/incognito/:id", delete(messaging::pa_local::close_incognito))
        .route("/api/v1/attachments", post(attachments::upload).layer(axum::extract::DefaultBodyLimit::max(kode_relay_protocol::MAX_ATTACHMENT_REQUEST_BYTES)))
        .route("/api/v1/pa/incognito/:id/attachments/preview", post(messaging::pa_local::private_preview))
        .route("/api/v1/pa/git", get(messaging::pa_home::api).put(messaging::pa_home::api))
        .route("/api/v1/pa/git/sync", post(messaging::pa_home::api))
        .route("/api/v1/pa/config", get(messaging::pa_home::api).put(messaging::pa_home::api))
        .route("/api/v1/pa/files/:name", get(messaging::pa_home::api).put(messaging::pa_home::api))
        .route("/api/v1/pa/reflections", get(messaging::pa_home::api))
        .route("/api/v1/pa/reflections/run", post(messaging::pa_home::api))
        .route("/api/v1/pa/reflections/:date", get(messaging::pa_home::api))
        .route("/api/v1/pairings", post(direct_pairing::create))
        .route("/api/v1/workers", get(direct_pairing::workers))
        .route(
            "/api/v1/bindings/current",
            delete(direct_pairing::revoke_binding),
        )
        .route("/api/v1/host/status", get(host_status))
        .route("/api/v1/host/reload", post(host_reload))
        .route(
            "/api/v1/sessions",
            get(hosted_sessions::list_sessions_route)
                .post(hosted_sessions::create_session_route)
                .put(hosted_sessions::retryable_create_session_route),
        )
        .route("/api/v1/sessions/history", get(list_sessions_history))
        .route(
            "/api/v1/sessions/:id",
            get(hosted_sessions::get_session_route)
                .patch(hosted_sessions::rename_session_route)
                .delete(hosted_sessions::kill_session_route),
        )
        .route(
            "/api/v1/sessions/:id/history",
            get(hosted_sessions::get_history_route),
        )
        .route(
            "/api/v1/sessions/:id/transcript",
            get(hosted_sessions::get_transcript_route),
        )
        .route(
            "/api/v1/sessions/:id/input",
            post(hosted_sessions::post_input_route),
        )
        .route("/api/v1/sessions/:id/archive-idle", post(post_archive_idle))
        .route(
            "/api/v1/sessions/:id/interrupt",
            post(hosted_sessions::post_interrupt_route),
        )
        .route(
            "/api/v1/sessions/:id/focus",
            post(hosted_sessions::post_focus_route),
        )
        .route(
            "/api/v1/sessions/:id/answer",
            post(hosted_sessions::post_answer_route),
        )
        .route(
            "/api/v1/sessions/:id/plan_response",
            post(hosted_sessions::post_plan_response_route),
        )
        .route(
            "/api/v1/sessions/:id/mode",
            post(hosted_sessions::post_mode_route),
        )
        .route(
            "/api/v1/sessions/:id/model",
            post(hosted_sessions::post_model_route),
        )
        .route(
            "/api/v1/sessions/:id/resize",
            post(hosted_sessions::post_resize_route),
        )
        .route("/api/v1/shells", post(shell_spawn))
        .route("/api/v1/shells/:id", delete(shell_kill))
        .route("/api/v1/shells/:id/input", post(shell_input))
        .route("/api/v1/shells/:id/resize", post(shell_resize))
        .route("/api/v1/shells/:id/snapshot", get(shell_snapshot))
        .route("/api/v1/backends", get(list_hosted_backends))
        .route("/api/v1/model-usage", get(get_model_usage))
        .route("/api/v1/model-quota", get(get_model_quota))
        .route(
            "/api/v1/sessions/:id/queue/:item_id",
            axum::routing::patch(hosted_sessions::patch_queue_item_route)
                .delete(hosted_sessions::delete_queue_item_route),
        )
        .route(
            "/api/v1/sessions/:id/queue/:item_id/steer",
            post(hosted_sessions::post_queue_steer_route),
        )
        .route("/api/v1/backends/:key/models", get(list_backend_models_route))
        .route("/api/v1/fs/list", get(fs_list))
        .route("/api/v1/fs/edit", post(fs_edit))
        .route("/api/v1/fs/preview", get(fs_preview))
        .route("/api/v1/sessions/:id/file-preview", get(file_preview))
        .route("/api/v1/sessions/:id/fs-stat", get(session_file_stat))
        .route("/api/v1/sessions/:id/fs-list", get(session_file_list))
        .route("/api/v1/sessions/:id/media", get(session_media))
        .route("/api/v1/sessions/:id/fs-download", get(session_media))
        .route("/api/v1/sessions/:id/fs-archive", get(session_media))
        .route("/api/v1/images/:id", get(get_image))
        .route("/api/v1/git/status", get(git_status))
        .route("/api/v1/git/diff", get(git_diff))
        .route("/api/v1/git/commit-diff", get(git_commit_diff))
        .route("/api/v1/git/commit-detail", get(git_commit_detail))
        .route("/api/v1/git/commit-file-diff", get(git_commit_file_diff))
        .route("/api/v1/memory/pending", get(memory_list_pending))
        .route("/api/v1/memory/pending/:id/review", post(memory_review))
        .route("/api/v1/memory/search", get(memory_search))
        .route("/api/v1/memory/recent", get(memory_recent))
        .route("/ws", get(ws_upgrade))
        .layer(middleware::from_fn(auth_layer));

    Router::new()
        .route("/healthz", get(|| async { Json(json!({"ok":true,"capabilities":[kode_relay_protocol::FEATURE_PA_GIT, kode_relay_protocol::FEATURE_PA_CONFIG, kode_relay_protocol::FEATURE_PA_REFLECTIONS]})) }))
        .route(
            "/api/v1/healthz",
            get(|| async {
                Json(json!({
                    "status": "ok",
                    "ok": true,
                    "server_kind": "kode-bridge", "capabilities": [kode_relay_protocol::FEATURE_PA_GIT, kode_relay_protocol::FEATURE_PA_CONFIG, kode_relay_protocol::FEATURE_PA_REFLECTIONS],
                    "mode": "direct",
                    "version": env!("CARGO_PKG_VERSION"),
                }))
            }),
        )
        .route("/api/v1/pairings/:id/claim", post(direct_pairing::claim))
        .merge(protected)
        .merge(messaging)
        .layer(Extension(pairings))
        .layer(Extension(ctx))
}

async fn host_status(
    Extension(ctx): Extension<Arc<Ctx>>,
    Extension(pairings): Extension<direct_pairing::DirectPairings>,
) -> Json<Value> {
    let cloud = cloud_sync::CloudSyncManager::new(ctx.clone()).status();
    let sessions = hosted_sessions::active_session_count(&ctx);
    let mem_handle = ctx.effective_memory();
    let memory = memory_counts(&mem_handle).await;
    Json(
        json!({"server":"online","cloud":cloud,"active_sessions":sessions,
        "runtimes":{"gui":ctx.runtimes.available("gui"),"dsh":ctx.runtimes.available("dsh")},
        "direct_viewers":pairings.viewers(),"memory":memory,"worktree_disk":disk_maintenance::status()}),
    )
}

pub async fn memory_counts(memory: &Option<Arc<MemoryHandle>>) -> Value {
    let Some(memory) = memory else {
        return Value::Null;
    };
    let store = memory.store.lock().await;
    json!({"approved":store.count().ok(),"pending":store.count_pending().ok()})
}

async fn host_reload(
    Extension(ctx): Extension<Arc<Ctx>>,
    axum::extract::ConnectInfo(peer): axum::extract::ConnectInfo<SocketAddr>,
) -> Result<Json<Value>, ApiError> {
    if !peer.ip().is_loopback() {
        return Err(ApiError::Unauthorized);
    }
    cloud_sync::CloudSyncManager::new(ctx)
        .reload_saved()
        .map_err(ApiError::Internal)?;
    Ok(Json(json!({"ok":true})))
}

async fn get_model_quota(Query(query): Query<quota_usage::QuotaQuery>) -> Json<quota_usage::BackendQuotaSnapshot> {
    Json(quota_usage::collect(query.force == Some(1)).await)
}
async fn get_model_usage(
    Query(query): Query<model_usage::ModelUsageQuery>,
) -> Result<Json<model_usage::ModelUsageSnapshot>, ApiError> {
    let period = model_usage::normalize_period(&query.period)
        .map_err(ApiError::BadRequest)?
        .to_string();
    if query
        .timezone_offset_minutes
        .is_some_and(|offset| !(-1439..=1439).contains(&offset))
    {
        return Err(ApiError::BadRequest("invalid timezone offset".into()));
    }
    if query.since_ms.is_some_and(|start| start < 0)
        || query.until_ms.is_some_and(|end| end < 0)
        || query
            .since_ms
            .zip(query.until_ms)
            .is_some_and(|(start, end)| start > end)
    {
        return Err(ApiError::BadRequest("invalid usage time range".into()));
    }
    let snapshot = tokio::task::spawn_blocking(move || {
        model_usage::collect_snapshot(
            &period,
            query.since_ms,
            query.until_ms,
            query.timezone_offset_minutes,
        )
    })
    .await
    .map_err(|error| ApiError::Internal(format!("usage task failed: {error}")))?
    .map_err(ApiError::Internal)?;
    Ok(Json(snapshot))
}

fn owner_request(ctx: &Ctx, headers: &HeaderMap) -> bool {
    bearer(headers.get(header::AUTHORIZATION)).is_some_and(|token| ctx.is_admin_token(&token))
}

async fn auth_layer(
    Extension(ctx): Extension<Arc<Ctx>>,
    req: Request<axum::body::Body>,
    next: Next,
) -> Result<Response, ApiError> {
    let provided = if req.uri().path() == "/ws" {
        req.uri()
            .query()
            .and_then(|q| q.split('&').find_map(|kv| kv.strip_prefix("token=")))
            .map(url_decode_simple)
            .or_else(|| bearer(req.headers().get(header::AUTHORIZATION)))
    } else {
        bearer(req.headers().get(header::AUTHORIZATION))
    };
    match provided {
        Some(p) if ctx.is_admin_token(&p) => Ok(next.run(req).await),
        Some(p) if peer_link_allowed(&ctx, &req, &p) => Ok(next.run(req).await),
        _ => Err(ApiError::Unauthorized),
    }
}

/// A paired node's link token is not an admin token: it only opens the REST
/// surface that `node_directory::dispatch` proxies. Messaging, workbench
/// documents and host control stay admin/session-token only.
fn peer_path_allowed(path: &str) -> bool {
    // Peer link tokens open only the node-proxy surface. Host control
    // (/api/v1/hosts*), messaging and workbench documents stay admin-only.
    if matches!(path, "/ws" | "/api/v1/workspaces" | "/api/v1/worker/inventory") {
        return true;
    }
    [
        "/api/v1/sessions",
        "/api/v1/backends",
        "/api/v1/fs",
        "/api/v1/git",
        "/api/v1/images",
        "/api/v1/memory",
        "/api/v1/model-usage",
        "/api/v1/model-quota",
        "/api/v1/shells",
    ]
    .iter()
    .any(|base| {
        path == *base || path.strip_prefix(base).is_some_and(|rest| rest.starts_with('/'))
    })
}
fn peer_link_allowed(ctx: &Arc<Ctx>, req: &Request<axum::body::Body>, token: &str) -> bool {
    if !peer_path_allowed(req.uri().path()) {
        return false;
    }
    let Some(node) = req
        .headers()
        .get("x-kode-node")
        .and_then(|v| v.to_str().ok())
    else {
        return false;
    };
    ctx.node_hub
        .lock()
        .upgrade()
        .is_some_and(|hub| hub.peer_allowed(node, token))
}

fn bearer(v: Option<&header::HeaderValue>) -> Option<String> {
    v.and_then(|v| v.to_str().ok())
        .and_then(|s| s.strip_prefix("Bearer ").map(|x| x.to_string()))
}

fn constant_eq(a: &str, b: &str) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.bytes()
        .zip(b.bytes())
        .fold(0, |acc, (x, y)| acc | (x ^ y))
        == 0
}

fn url_decode_simple(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut it = s.bytes();
    while let Some(b) = it.next() {
        if b == b'%' {
            let h1 = it.next().and_then(|c| (c as char).to_digit(16));
            let h2 = it.next().and_then(|c| (c as char).to_digit(16));
            if let (Some(a), Some(b)) = (h1, h2) {
                out.push((a as u8 * 16 + b as u8) as char);
                continue;
            }
        }
        out.push(if b == b'+' { ' ' } else { b as char });
    }
    out
}

#[derive(Debug)]
enum ApiError {
    Unauthorized,
    Forbidden(String),
    NotFound(String),
    BadRequest(String),
    Conflict(String),
    TooManyRequests(String),
    BadGateway(String),
    ServiceUnavailable(String),
    Internal(String),
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let (code, name, detail) = match self {
            ApiError::Unauthorized => (StatusCode::UNAUTHORIZED, "unauthorized", String::new()),
            ApiError::Forbidden(d) => (StatusCode::FORBIDDEN, "forbidden", d),
            ApiError::NotFound(d) => (StatusCode::NOT_FOUND, "not_found", d),
            ApiError::BadRequest(d) => (StatusCode::BAD_REQUEST, "bad_request", d),
            ApiError::Conflict(d) => (StatusCode::CONFLICT, "conflict", d),
            ApiError::TooManyRequests(d) => (StatusCode::TOO_MANY_REQUESTS, "too_many_requests", d),
            ApiError::BadGateway(d) => (StatusCode::BAD_GATEWAY, "bad_gateway", d),
            ApiError::ServiceUnavailable(d) => {
                (StatusCode::SERVICE_UNAVAILABLE, "runtime_unavailable", d)
            }
            ApiError::Internal(d) => (StatusCode::INTERNAL_SERVER_ERROR, "internal", d),
        };
        (code, Json(json!({ "error": name, "detail": detail }))).into_response()
    }
}

#[derive(Serialize)]
struct SessionDto {
    transport_kind: &'static str,
    steering_available: bool,
    busy_send_mode: &'static str,
    queued_inputs: Vec<Value>,
    id: SessionId,
    backend_key: String,
    title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    intent: Option<&'static str>,
    model: String,
    reasoning_effort: Option<String>,
    status: &'static str,
    cwd: Option<String>,
    session_uuid: Option<String>,
    tokens: TokensDto,
    context_pct: Option<f32>,
    cost_usd: Option<f64>,
}

#[derive(Default, Serialize)]
struct TokensDto {
    total: u64,
    input: u64,
    output: u64,
    cached: u64,
}

fn status_label(s: CoreStatus) -> &'static str {
    match s {
        CoreStatus::Starting => "starting",
        CoreStatus::Idle => "idle",
        CoreStatus::Busy => "busy",
        CoreStatus::Exited(_) => "exited",
    }
}

fn session_to_dto(s: &Session) -> SessionDto {
    SessionDto {
        steering_available: false,
        busy_send_mode: "queue",
        queued_inputs: Vec::new(),
        transport_kind: if s.args == ["--acp"] { "acp" } else { "pty" },
        id: s.id,
        backend_key: s.backend_key.clone(),
        title: s.state.title.clone(),
        intent: session_naming::intent_of(&s.state.title),
        model: s.state.model.clone(),
        reasoning_effort: s.state.reasoning_effort.clone(),
        status: status_label(s.state.status),
        cwd: Some(s.cwd.to_string_lossy().into_owned()),
        session_uuid: s.session_id.clone(),
        tokens: TokensDto {
            total: s.state.tokens.unwrap_or(0),
            input: s.state.tokens_input.unwrap_or(0),
            output: s.state.tokens_output.unwrap_or(0),
            cached: s.state.tokens_cached.unwrap_or(0),
        },
        context_pct: None,
        cost_usd: s.state.cost_usd,
    }
}

#[derive(Deserialize, Serialize)]
struct CreateSessionReq {
    #[serde(default)]
    naming_prompt: Option<String>,
    transport: Option<String>,
    #[serde(default)]
    backend_key: String,
    /// SSH frontends pin new launches to the same workbench that supplied the catalog.
    #[serde(default)]
    agent_authority_node_id: Option<String>,
    cols: Option<u16>,
    rows: Option<u16>,
    cwd: Option<String>,
    resume_session_uuid: Option<String>,
    permission_mode: Option<String>,
    model: Option<String>,
    reasoning_effort: Option<String>,
    memory_context: Option<String>,
    extra_args: Option<Vec<String>>,
    prompt: Option<String>,
    #[serde(default)]
    headless: bool,
    /// Target runtime placement (`auto`, `dsh`, `tui`, or `headless`).
    #[serde(default)]
    runtime: Option<String>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    term_theme: Option<String>,
    #[serde(default)]
    system_prompt: Option<String>,
}

async fn create_session(
    Extension(ctx): Extension<Arc<Ctx>>,
    Json(req): Json<CreateSessionReq>,
) -> Result<Json<SessionDto>, ApiError> {
    launch_session(ctx, req, false).await
}

async fn launch_session(ctx: Arc<Ctx>, mut req: CreateSessionReq, incognito: bool) -> Result<Json<SessionDto>, ApiError> {
    let authority = ctx.agent_authority().map_err(|error| ApiError::Internal(error.to_string()))?;
    let (key, mut backend, default, profile_id) = ctx.launch_backend(&req.backend_key, req.resume_session_uuid.as_deref()).await
        .map_err(|error| ApiError::BadRequest(error.to_string()))?;
    req.backend_key = key;
    let mut inherited_effort = false;
    if req.model.as_deref().is_none_or(|model| model.trim().is_empty()) {
        if let Some(selection) = &default {
            if selection["fast"] == true {
                return Err(ApiError::BadRequest("This Agent defaults to Fast mode; use the DSH runtime or select a model for this terminal session".into()));
            }
            if let Some(model) = selection["model"].as_str() {
                req.model = Some(model.into());
                if req.reasoning_effort.is_none() {
                    req.reasoning_effort = selection["reasoningEffort"].as_str().map(str::to_owned);
                    inherited_effort = req.reasoning_effort.is_some();
                }
                if authority.is_some() && req.reasoning_effort.is_none() {
                    let advertised = model_discovery::discover_models_with_config_cached(&req.backend_key, &backend, false).await.map_err(ApiError::BadRequest)?;
                    if model_discovery::resolve_terminal_route(&advertised.models, model, None).is_none() {
                        return Err(ApiError::BadRequest(format!("Configured model {model} is unavailable on this execution host")));
                    }
                }
            }
        }
    }
    let mut launch_model = req.model.clone();
    let mut effort_args = Vec::new();
    if let Some(effort) = req.reasoning_effort.as_deref() {
        let model = req.model.as_deref()
            .ok_or_else(|| ApiError::BadRequest("reasoning_effort requires a model".into()))?;
        // DSH addresses a model by its id plus an effort. CLIs that publish one
        // row per effort (`gemini-4-carbon-medium`) carry it in the id they launch with.
        let applied = model_discovery::discover_models_with_config_cached(&req.backend_key, &backend, false)
            .await
            .map_err(ApiError::BadRequest)
            .and_then(|catalogue| {
                let route = model_discovery::resolve_terminal_route(&catalogue.models, model, Some(effort));
                match &route {
                    Some(route) if route.effort_in_id => {
                        launch_model = Some(route.id.clone());
                        Ok(Vec::new())
                    }
                    Some(route) => mobile_setup::desktop_effort_args(
                        backend.protocol_key(&req.backend_key), &route.model, effort,
                    ),
                    None => Err(ApiError::BadRequest(format!("Model {model} is not advertised by this Agent"))),
                }
            });
        match applied {
            Ok(args) => effort_args = args,
            // A DSH default selection is a preference: a terminal session that
            // cannot honor its effort still opens, on the model's own effort.
            Err(_) if inherited_effort => req.reasoning_effort = None,
            Err(error) => return Err(error),
        }
    }
    backend.args.extend(effort_args.iter().cloned());
    // Append extra_args to the backend args (e.g. --add-dir for directory trust).
    if let Some(extra) = &req.extra_args {
        backend.args.extend(extra.iter().cloned());
    }
    let id = ctx.alloc_id();
    let cwd = req
        .cwd
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .or_else(dirs::home_dir)
        .unwrap_or_else(|| PathBuf::from("/"));
    let memory = if incognito {
        session_mcp::LaunchMemory { enabled: false, auto_recall: false }
    } else if std::env::var("KODE_GUI_RUNTIME").as_deref() == Ok("1") {
        session_mcp::reserve_gui_session_with_policy(id, &req.backend_key, &cwd, req.model.as_deref(), req.resume_session_uuid.as_deref())
            .await
            .map_err(|e| ApiError::BadRequest(e.to_string()))?
    } else {
        let enabled = ctx.runtimes.workbench_store.lock().upgrade().is_none_or(|store| {
            store.document("integrations").is_ok_and(|doc| doc["value"]["memory_enabled"] != false)
        });
        session_mcp::LaunchMemory { enabled, auto_recall: enabled }
    };
    if let Some(persona) = req.system_prompt.as_deref() {
        if let Some(args) = kode_core::session::inject_persona(
            &backend.args,
            backend.protocol_key(&req.backend_key),
            persona,
        ) {
            backend.args = args;
        } else if matches!(
            req.title.as_deref(),
            Some(avatar_assets::DEFAULT_PA_NAME | avatar_assets::LEGACY_DEFAULT_PA_NAME)
        ) {
            if let Some(prompt) = req.prompt.as_mut() {
                *prompt = format!("<pa-brief>\n{persona}\n</pa-brief>\n\n{prompt}");
            }
        }
    }
    if backend.acp.is_none() && backend.protocol_key(&req.backend_key) == "codebuddy" {
        backend.acp = Some(kode_core::config::AcpSpec::flag());
    }
    let use_acp = req.transport.as_deref() == Some("acp")
        || (req.transport.is_none()
            && backend.acp.is_some()
            && req.resume_session_uuid.is_none()
            && !req.headless);
    if use_acp {
        if backend.acp.is_none() || req.resume_session_uuid.is_some() {
            return Err(ApiError::BadRequest(
                "ACP creation currently supports new sessions of ACP-capable backends only".into(),
            ));
        }
        backend.args = kode_core::session::inject_kode_memory_prompt(
            &backend.args,
            backend.protocol_key(&req.backend_key),
            &cwd,
            memory.auto_recall,
            req.memory_context.as_deref(),
        );
        let client = acp::Client::start_with_memory(
            Arc::clone(&ctx),
            id,
            &backend,
            &req.backend_key,
            &cwd,
            req.permission_mode.as_deref(),
            req.model.as_deref(),
            None,
            memory.enabled,
            memory.auto_recall,
        )
        .await
        .map_err(ApiError::BadRequest)?;
        let mut session = Session::structured(
            id,
            &req.backend_key,
            &backend.command,
            &cwd,
            client.session_id(),
            client
                .current_model()
                .or(req.model.clone())
                .or(backend.default_model.clone())
                .unwrap_or_else(|| "auto".into()),
        );
        session.backend_protocol = backend.protocol_key(&req.backend_key).into();
        session.launch_config = backend.clone();
        session.agent_profile_id = profile_id;
        // An ACP Agent selects effort through a config option, unless a CLI
        // flag already delivered it.
        session.state.reasoning_effort = match req.reasoning_effort.as_deref() {
            Some(effort) if effort_args.is_empty() && !model_discovery::is_model_default_effort(effort) => {
                client.apply_effort(effort).await.ok().flatten()
            }
            _ => req.reasoning_effort.clone(),
        };
        if let Some(requested_title) = req
            .title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty() && s.chars().count() <= 200)
        {
            session.state.title = requested_title.to_owned();
            session.state.title_pinned = true;
        }
        let dto = session_to_dto(&session);
        ctx.sessions.lock().insert(id, session);
        ctx.bus.session_wake.send_replace(());
        ctx.acp.insert(id, client.clone());
        if !req.headless {
            ctx.bus.emit(EventEnvelope::new(
                id,
                "session.created",
                serde_json::to_value(&dto).unwrap_or_default(),
            ));
        }
        if let Some(prompt) = req.prompt {
            client.prompt(prompt).map_err(ApiError::BadRequest)?;
        }
        return Ok(Json(dto));
    }
    if req.transport.as_deref().is_some_and(|value| value != "pty") {
        return Err(ApiError::BadRequest("Unknown session transport".into()));
    }
    let model = sanitize_requested_model(launch_model.as_deref());
    let mut extra_env = build_session_env(&ctx, id, &req.backend_key, req.term_theme.as_deref());
    if incognito {
        extra_env.retain(|(key,_)| !matches!(key.as_str(), "KODE_MEMORY_ROOT" | "KODE_SESSION_MCP_ORIGIN"));
        extra_env.push(("KODE_MEMORY_ROOT".into(), cwd.join("memory").display().to_string()));
        extra_env.push(("KODE_SESSION_MCP_ORIGIN".into(), String::new()));
    }
    extra_env.push(("KODE_MEMORY_ENABLED".into(), u8::from(memory.enabled).to_string()));
    extra_env.push(("KODE_MEMORY_PROMPT_ENABLED".into(), u8::from(memory.auto_recall).to_string()));
    extra_env.push(("KODE_MEMORY_SESSION".into(), uuid::Uuid::new_v4().to_string()));
    extra_env.push(("KODE_MEMORY_CWD".into(), cwd.to_string_lossy().into_owned()));
    extra_env.push(("KODE_BACKEND_PROTOCOL".into(), backend.protocol_key(&req.backend_key).into()));
    let mut session = Session::new(
        id,
        &req.backend_key,
        &backend,
        req.cols.unwrap_or(80),
        req.rows.unwrap_or(24),
        Duration::from_millis(ctx.config.ui.idle_threshold_ms),
        ctx.config.ui.scrollback_lines,
        &cwd,
        ctx.core_tx.clone(),
        req.resume_session_uuid.as_deref(),
        req.permission_mode.as_deref(),
        model.as_deref(),
        memory.auto_recall,
        req.memory_context.as_deref(),
        &extra_env,
        req.prompt.as_deref(),
    )
    .map_err(|e| ApiError::Internal(format!("spawn failed: {e}")))?;
    session.agent_profile_id = profile_id;
    session.state.reasoning_effort = req.reasoning_effort.clone();
    if req.resume_session_uuid.is_none() && req.title.is_none() {
        session.task_naming = req.naming_prompt.map(kode_core::session::TaskNaming::Waiting);
    }
    let resume_meta = resume_meta_snapshot(
        backend.protocol_key(&req.backend_key),
        &cwd,
        session.session_id.as_deref(),
    );
    if let Some(meta) = &resume_meta {
        if let Some(title) = &meta.title {
            session.state.title = title.clone();
        }
        if let Some(tokens) = meta.total_tokens {
            session.state.tokens = Some(tokens);
        }
    }
    if let Some(requested_title) = req
        .title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.chars().count() <= 200)
    {
        session.state.title = requested_title.to_owned();
        session.state.title_pinned = true;
    }
    let dto = session_to_dto(&session);
    if incognito {
        messaging::pa_local::register_incognito(id, dto.session_uuid.as_deref());
    }
    ctx.sessions.lock().insert(id, session);
    ctx.bus.session_wake.send_replace(());
    if let (Some(sid), Some(backend_kind)) = (
        dto.session_uuid.as_deref(),
        kode_core::session::jsonl_tail::Backend::from_backend_key(
            backend.protocol_key(&req.backend_key),
        ),
    ) {
        let claimed = ctx
            .sessions
            .lock()
            .get_mut(&id)
            .is_some_and(|session| session.claim_semantic_session(sid));
        if claimed {
            semantic::spawn(
                id,
                backend_kind,
                cwd.clone(),
                sid.to_string(),
                Arc::clone(&ctx.bus),
            );
        }
    }
    // Headless sessions (e.g. SpecOps auto-review agents) skip session.created
    // so the GUI opens no tab. The session is still fully usable via the HTTP
    // API. Non-headless sessions emit as before.
    if req.headless {
        tracing::info!(
            target: "bridge_create_session",
            id,
            "bridge create_session: headless session, suppressing session.created"
        );
    } else {
        tracing::info!(
            target: "bridge_create_session",
            id,
            "bridge create_session emitting session.created to bus"
        );
        ctx.bus.emit(EventEnvelope::new(
            id,
            "session.created",
            serde_json::to_value(&dto).unwrap_or_default(),
        ));
    }
    if let Some(meta) = resume_meta {
        ctx.bus.emit(EventEnvelope::new(
            id,
            "meta",
            json!({
                "model": meta.model,
                "title": meta.title,
                "session_uuid": dto.session_uuid.clone(),
                "tokens": meta.total_tokens,
            }),
        ));
    }
    Ok(Json(dto))
}

fn sanitize_requested_model(model: Option<&str>) -> Option<String> {
    model.and_then(|m| {
        let cleaned = kode_core::model_alias::sanitize_model_name(m);
        let cleaned = cleaned.trim();
        if cleaned.is_empty() || cleaned == "auto" {
            None
        } else {
            Some(cleaned.to_string())
        }
    })
}

#[derive(Debug)]
struct ResumeMetaSnapshot {
    title: Option<String>,
    model: Option<String>,
    total_tokens: Option<u64>,
}

fn resume_meta_snapshot(
    backend_key: &str,
    cwd: &std::path::Path,
    session_id: Option<&str>,
) -> Option<ResumeMetaSnapshot> {
    let sid = session_id?;
    let profile = kode_core::session::backend::profile_for_key(backend_key)?;
    let path = profile.find_session_path(cwd, sid)?;
    let snap = kode_core::session::backend::transcript_snapshot(&path);
    if snap.title.is_none() && snap.model.is_none() && snap.total_tokens.is_none() {
        return None;
    }
    Some(ResumeMetaSnapshot {
        title: snap.title,
        model: snap.model,
        total_tokens: snap.total_tokens,
    })
}

async fn get_session(
    Extension(ctx): Extension<Arc<Ctx>>,
    Path(id): Path<SessionId>,
) -> Result<Json<Value>, ApiError> {
    let dto = if let Some(s) = ctx.sessions.lock().get(&id) {
        serde_json::to_value(session_to_dto(s)).unwrap_or_default()
    } else if let Some(mut dto) = ctx.runtimes.snapshot(id) {
        if dto["runtime"] == "gui" && dto["status"] == "exited" {
            dto["owner_alive"] = json!(false);
        }
        dto
    } else {
        return Err(ApiError::NotFound(format!("session {id}")));
    };
    let mut snapshots = [json!({ "local_id": id, "dto": dto })];
    messaging::project_ctx_sessions(&ctx, &mut snapshots);
    Ok(Json(snapshots[0]["dto"].take()))
}

/// Stop a session and publish `session.exited`. Shared by the local DELETE
/// route and the desktop handler for a mobile delete command.
pub fn delete_session(ctx: &Ctx, id: SessionId) -> Result<(), String> {
    delete_session_with_reason(ctx, id, None)
}

/// `reason` lets the extension projector suppress exits caused by lifecycle
/// archiving while keeping real user/CLI exits visible to watches.
pub fn delete_session_with_reason(ctx: &Ctx, id: SessionId, reason: Option<&str>) -> Result<(), String> {
    ctx.acp.remove(id);
    let Some(session) = ctx.sessions.lock().remove(&id) else {
        return Err(format!("session {id}"));
    };
    if let Some(pty) = &session.pty {
        pty.kill();
    }
    ctx.bus.emit(EventEnvelope::new(
        id,
        "session.exited",
        json!({ "exit_code": null, "reason": reason.unwrap_or("deleted_by_api") }),
    ));
    Ok(())
}

/// Close only an idle terminal with a resumable conversation. The same
/// session lock protects input admission and the final idle check.
pub fn archive_idle_terminal(ctx: &Ctx, id: SessionId, expected_thread: &str) -> Result<(), String> {
    let session = {
        let mut sessions = ctx.sessions.lock();
        let current = sessions.get(&id).ok_or("Terminal session is unavailable")?;
        if expected_thread.is_empty() || current.session_id.as_deref() != Some(expected_thread) {
            return Err("The terminal's saved conversation changed or is unavailable".into());
        }
        if !matches!(current.state.status, CoreStatus::Idle | CoreStatus::Exited(_))
            || ctx.acp.get(id).is_some_and(|client| client.has_active_work())
            || current.has_recent_text_submission()
            || pending_interaction(ctx, id).is_some()
        {
            return Err("The target terminal still has active work".into());
        }
        sessions.remove(&id).expect("session checked under the same lock")
    };
    ctx.acp.remove(id);
    if let Some(pty) = &session.pty {
        pty.kill();
    }
    ctx.bus.emit(EventEnvelope::new(
        id,
        "session.exited",
        json!({"exit_code":null,"reason":"archived"}),
    ));
    Ok(())
}

#[derive(Deserialize)]
struct IdleArchiveReq {
    session_uuid: String,
}

async fn post_archive_idle(
    Extension(ctx): Extension<Arc<Ctx>>,
    Path(id): Path<SessionId>,
    Json(req): Json<IdleArchiveReq>,
) -> Result<StatusCode, ApiError> {
    archive_idle_terminal(&ctx, id, &req.session_uuid).map_err(ApiError::BadRequest)?;
    Ok(StatusCode::NO_CONTENT)
}

async fn kill_session(
    Extension(ctx): Extension<Arc<Ctx>>,
    Path(id): Path<SessionId>,
) -> Result<StatusCode, ApiError> {
    delete_session(&ctx, id).map_err(ApiError::NotFound)?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
struct HistoryQuery {
    from: Option<u64>,
    before: Option<u64>,
    after_seq: Option<u64>,
    limit: Option<usize>,
}

#[derive(Deserialize)]
struct ImageQuery {
    #[serde(default)]
    offset: u64,
}

/// Bounded file reads terminate here; a peer must never proxy through us.
async fn file_preview(
    Extension(ctx): Extension<Arc<Ctx>>,
    Path(id): Path<SessionId>,
    Query(query): Query<kode_relay_protocol::FilePreviewQuery>,
    axum::extract::OriginalUri(uri): axum::extract::OriginalUri,
    headers: HeaderMap,
) -> Response {
    let payload = query.setup_payload(id, uri.path());
    let (status, body) = file_preview::read(&ctx, payload, owner_request(&ctx, &headers)).await;
    (StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR), Json(body)).into_response()
}

async fn session_file_list(
    Extension(ctx): Extension<Arc<Ctx>>,
    Path(id): Path<SessionId>,
    Query(query): Query<FsPreviewQuery>,
    headers: HeaderMap,
) -> Response {
    file_preview::inspect(&ctx, id, query.path, true, owner_request(&ctx, &headers)).await
}

async fn session_file_stat(
    Extension(ctx): Extension<Arc<Ctx>>,
    Path(id): Path<SessionId>,
    Query(query): Query<FsPreviewQuery>,
    headers: HeaderMap,
) -> Response {
    file_preview::inspect(&ctx, id, query.path, false, owner_request(&ctx, &headers)).await
}

async fn session_media(
    Extension(ctx): Extension<Arc<Ctx>>,
    Path(id): Path<SessionId>,
    Query(query): Query<kode_relay_protocol::FilePreviewQuery>,
    axum::extract::OriginalUri(uri): axum::extract::OriginalUri,
    method: axum::http::Method,
    headers: HeaderMap,
) -> Response {
    if query.chunk {
        return file_preview(Extension(ctx), Path(id), Query(query), axum::extract::OriginalUri(uri), headers).await;
    }
    let owner = owner_request(&ctx, &headers);
    if uri.path().ends_with("/fs-archive") {
        return workspace_archive::download(&ctx, id, query.path, owner).await;
    }
    file_preview::media(&ctx, id, query.path, headers, method == axum::http::Method::HEAD, uri.path().ends_with("/fs-download"), owner).await
}

async fn get_image(Path(id): Path<String>, Query(q): Query<ImageQuery>) -> Response {
    let (status, body) = session_images::read(json!({"id": id, "offset": q.offset})).await;
    (
        StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
        Json(body),
    )
        .into_response()
}

async fn get_history(
    Extension(ctx): Extension<Arc<Ctx>>,
    Path(id): Path<SessionId>,
    Query(q): Query<HistoryQuery>,
) -> Json<Value> {
    let from = q.from.unwrap_or(0);
    let limit = q.limit.unwrap_or(200).min(1000);
    if q.after_seq.is_none() {
        tracing::debug!(
            legacy_fallback = "history.timestamp_cursor",
            session_id = id,
            "history request without after_seq; using legacy from timestamp cursor"
        );
    }
    // Runtime-backed sessions use timestamp cursors only, so an `after_seq`
    // backfill falls back to the existing `from` behavior there.
    let events = if ctx.runtimes.contains(id) {
        ctx.runtimes
            .history_before(id, from, q.before, limit)
            .unwrap_or_default()
    } else if q.before.is_some() {
        let mut retained = ctx.bus.history_for(id, from, usize::MAX, q.after_seq);
        if let Some(before) = q.before {
            retained.retain(|event| event.ts < before);
        }
        retained.split_off(retained.len().saturating_sub(limit))
    } else {
        ctx.bus.history_for(id, from, limit, q.after_seq)
    };
    let next_from = events.last().map(|e| e.ts + 1).unwrap_or(from);
    let latest_seq = ctx.bus.latest_seq();
    let cursor_seq = events
        .last()
        .and_then(|e| e.seq)
        .unwrap_or_else(|| q.after_seq.unwrap_or(0));
    Json(json!({
        "events": events,
        "next_from": next_from,
        "latest_seq": latest_seq,
        "cursor_seq": cursor_seq
    }))
}

/// Structured conversation transcript for a session, read from the backend's
/// jsonl session file (the bus history only carries pty_bytes/meta/status, not
/// the assistant/user text). Returns `{ messages: [{ role, text }] }` in file
/// order. Empty (not an error) when the session has no uuid yet or the jsonl
/// file doesn't exist — callers poll and it fills in once the backend writes.
async fn get_transcript(
    Extension(ctx): Extension<Arc<Ctx>>,
    Path(id): Path<SessionId>,
) -> Json<Value> {
    // Snapshot the routing info we need, then drop the lock before file I/O.
    let routing = {
        let guard = ctx.sessions.lock();
        guard.get(&id).and_then(|s| {
            let uuid = s.session_id.clone()?;
            let backend = s.backend_kind()?;
            Some((backend, s.cwd.clone(), uuid))
        })
    };
    let Some((backend, cwd, uuid)) = routing else {
        return Json(json!({ "messages": [] }));
    };
    let Some(path) = kode_core::session::jsonl_tail::resolve_transcript_path(backend, &cwd, &uuid)
    else {
        return Json(json!({ "messages": [] }));
    };
    let file = match std::fs::File::open(&path) {
        Ok(f) => f,
        Err(_) => return Json(json!({ "messages": [] })),
    };
    let reader = std::io::BufReader::new(file);
    let messages = parse_transcript_lines(reader.lines().map_while(Result::ok));
    Json(json!({ "messages": messages }))
}

/// Parse a codebuddy/claude jsonl session transcript into transcript messages.
///
/// Each line becomes one of:
/// - `{role, text, kind:"text"}` for `type:"message"` (user/assistant prose)
/// - `{role:"agent", kind:"tool_use", tool, tool_call_id, summary, status:"running"}`
///   for `type:"function_call"` (ordinary tool invocations only — protocol-level
///   tools like AskUserQuestion/ExitPlanMode/TaskCreate/TaskUpdate are skipped)
/// - `{role:"agent", kind:"tool_result", tool, tool_call_id, preview, status}`
///   for `type:"function_call_result"` (same protocol-level skip)
///
fn json_content_to_text(v: &Value) -> Option<String> {
    if let Some(s) = v.as_str() {
        return Some(s.to_string());
    }
    if let Some(arr) = v.as_array() {
        let text = arr
            .iter()
            .filter_map(|item| {
                // Claude tool results are user-role envelopes, but their content
                // belongs to the tool card. Only text blocks are dialogue.
                if item
                    .get("type")
                    .and_then(Value::as_str)
                    .is_some_and(|kind| !matches!(kind, "text" | "input_text" | "output_text"))
                {
                    return None;
                }
                item.get("text")
                    .or_else(|| item.get("input_text"))
                    .or_else(|| item.get("output_text"))
                    .or_else(|| item.get("content"))
                    .and_then(|x| x.as_str())
            })
            .collect::<Vec<_>>()
            .join("\n");
        if !text.trim().is_empty() {
            return Some(text);
        }
    }
    None
}

/// Extracted from `get_transcript` so it can be unit-tested without spinning up
/// a real PTY-backed Session.
fn parse_transcript_lines<S: AsRef<str>>(lines: impl IntoIterator<Item = S>) -> Vec<Value> {
    let mut messages: Vec<Value> = Vec::new();
    for line in lines {
        let line = line.as_ref();
        let v: Value = match serde_json::from_str(line) {
            Ok(v) => v,
            Err(_) => continue,
        };
        let ty = v.get("type").and_then(|t| t.as_str()).unwrap_or("");
        // Codex rollouts and Claude's native JSONL keep messages in envelopes.
        // Do not interpret tools, system instructions or reasoning as dialogue.
        let native = match ty {
            "response_item" if v["payload"]["type"] == "message" => Some(&v["payload"]),
            "user" | "assistant" if v["message"].is_object() => Some(&v["message"]),
            _ => None,
        };
        if let Some(message) = native {
            let role = match message["role"].as_str() {
                Some("user") => "user",
                Some("assistant") => "agent",
                _ => continue,
            };
            if let Some(text) = json_content_to_text(&message["content"]) {
                let text = semantic::strip_task_board_prompt(role, &text);
                if !is_control_line(role, text.trim()) {
                    messages.push(json!({"role":role,"text":text.trim(),"kind":"text"}));
                }
            }
            continue;
        }
        // Cursor agent transcripts omit top-level `type` and store `role`
        // alongside `message.content` (user prompts may wrap text in `<user_query>`).
        if ty.is_empty() && v["message"].is_object() {
            let role = match v.get("role").and_then(|r| r.as_str()) {
                Some("user") => "user",
                Some("assistant") => "agent",
                _ => continue,
            };
            if let Some(raw) = json_content_to_text(&v["message"]["content"]) {
                let text = if role == "user" {
                    semantic::cursor_user_query(&semantic::strip_task_board_prompt(role, &raw))
                } else {
                    raw.trim().to_string()
                };
                if !is_control_line(role, &text) {
                    messages.push(json!({ "role": role, "text": text, "kind": "text" }));
                }
            }
            continue;
        }
        match ty {
            // codebuddy/claude conversation lines: type=="message" with a role.
            "message" => {
                let out_role = match v.get("role").and_then(|r| r.as_str()) {
                    Some("assistant") => "agent",
                    Some("user") => "user",
                    _ => continue,
                };
                let Some(content) = v
                    .get("content")
                    .or_else(|| v.get("message").and_then(|m| m.get("content")))
                else {
                    continue;
                };
                let Some(text) = json_content_to_text(content) else {
                    continue;
                };
                let text = semantic::strip_task_board_prompt(out_role, &text);
                let trimmed = text.trim();
                if is_control_line(out_role, trimmed) {
                    continue;
                }
                messages.push(json!({ "role": out_role, "text": trimmed, "kind": "text" }));
            }
            // Agent invoked a tool. Skip protocol-level tools (they have their
            // own cards); emit a tool_use entry so the UI can show a card.
            "function_call" => {
                let name = v.get("name").and_then(|x| x.as_str()).unwrap_or("?");
                if tool_name_is_protocol(name) {
                    continue;
                }
                let call_id = v
                    .get("callId")
                    .and_then(|x| x.as_str())
                    .map(String::from)
                    .unwrap_or_else(|| format!("call-{}", semantic::fnv_hash(&v.to_string())));
                // arguments is a JSON string in codebuddy — parse to feed summarize.
                let args: Value = v
                    .get("arguments")
                    .and_then(|a| match a {
                        Value::String(s) => serde_json::from_str(s).ok(),
                        other => Some(other.clone()),
                    })
                    .unwrap_or(Value::Null);
                let summary = v
                    .get("providerData")
                    .and_then(|pd| pd.get("argumentsDisplayText"))
                    .and_then(|x| x.as_str())
                    .filter(|s| !s.is_empty())
                    .map(String::from)
                    .unwrap_or_else(|| {
                        if args.is_null() {
                            name.to_string()
                        } else {
                            semantic::summarize_tool_input(name, &args)
                        }
                    });
                messages.push(json!({
                    "role": "agent",
                    "kind": "tool_use",
                    "tool": name,
                    "tool_call_id": call_id,
                    "summary": summary,
                    "status": "running",
                }));
            }
            // Tool result. Skip protocol-level tools (already surfaced as cards).
            "function_call_result" => {
                let name = v.get("name").and_then(|x| x.as_str()).unwrap_or("?");
                if tool_name_is_protocol(name) {
                    continue;
                }
                let call_id = v
                    .get("callId")
                    .and_then(|x| x.as_str())
                    .map(String::from)
                    .unwrap_or_else(|| format!("call-{}", semantic::fnv_hash(&v.to_string())));
                let status_raw = v.get("status").and_then(|x| x.as_str()).unwrap_or("");
                let status = match status_raw {
                    "completed" | "ok" | "success" => "ok",
                    "failed" | "error" | "errored" | "incomplete" => "error",
                    _ => "ok",
                };
                let preview = v
                    .get("output")
                    .map(|o| semantic::value_to_preview(o, 4 * 1024))
                    .unwrap_or_default();
                messages.push(json!({
                    "role": "agent",
                    "kind": "tool_result",
                    "tool": name,
                    "tool_call_id": call_id,
                    "preview": preview,
                    "status": status,
                }));
            }
            _ => continue,
        }
    }
    messages
}

/// Protocol-level tools that have their own dedicated UI cards (AskUserQuestion,
/// ExitPlanMode, TaskCreate, TaskUpdate). They are excluded from the transcript
/// conversation flow to avoid noise — only ordinary tool calls (Read/Grep/Bash/…)
/// surface as tool_use cards.
fn tool_name_is_protocol(name: &str) -> bool {
    matches!(
        name,
        "AskUserQuestion" | "ExitPlanMode" | "TaskCreate" | "TaskUpdate"
    )
}

/// Decide whether a transcript line is a control/command line that should be
/// hidden from the conversation view.
///
/// Only genuine control noise is dropped:
/// - injected tags the harness adds (`<system-reminder>`, `<command-…>`,
///   `<local-command-…>`, `<user-prompt-…>`) — but NOT ordinary prose that
///   merely begins with `<` (XML, HTML, markdown quotes, code).
/// - slash commands and `C-b` tmux keys — but only from the USER. An assistant
///   reply that legitimately starts with `/path` or `C-b` is real content.
fn is_control_line(role: &str, trimmed: &str) -> bool {
    if trimmed.is_empty() {
        return true;
    }
    // Harness-injected tags (either role).
    const INJECTED_TAGS: [&str; 4] = [
        "<system-reminder",
        "<command-",
        "<local-command",
        "<user-prompt",
    ];
    if INJECTED_TAGS.iter().any(|tag| trimmed.starts_with(tag)) {
        return true;
    }
    // Slash commands and tmux prefix keys are control input — user role only.
    if role == "user" && (trimmed.starts_with('/') || trimmed.starts_with("C-b")) {
        return true;
    }
    false
}

#[derive(Deserialize)]
struct InputReq {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<kode_relay_protocol::PaAttachmentRef>,
    text: Option<String>,
    bytes_b64: Option<String>,
    /// Optional delivery hint for runtime sessions; local PTY input ignores it.
    #[serde(default)]
    mode: Option<String>,
}

#[cfg(not(windows))]
const TEXT_INPUT_SUBMIT_DELAY: Duration = Duration::from_millis(300);

// ConPTY and Windows TUI renderers can consume the text after the bridge has
// already written it. Keep Enter separate, but leave enough time for the
// composer to become ready so a later mobile message cannot append to it.
#[cfg(windows)]
const TEXT_INPUT_SUBMIT_DELAY: Duration = Duration::from_millis(500);

/// REST `text` 表示一条要提交的消息，不是原始 PTY 字节。
///
/// Mobile 会在正文末尾补 LF；这里去掉所有末尾 CR/LF，保留正文内部换行。
/// 正文和 Enter 必须分两次写入，否则 Ink 会把整批字节识别成 paste，导致文字
/// 出现在输入框里却没有触发 onSubmit。
fn text_input_body(text: &str) -> &str {
    text.trim_end_matches(['\r', '\n'])
}

#[derive(Debug)]
pub struct TextInputError {
    pub session_id: SessionId,
    pub reason: Option<&'static str>,
}

impl std::fmt::Display for TextInputError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        if let Some(reason) = self.reason {
            return write!(f, "{reason}");
        }
        write!(f, "session {} not found", self.session_id)
    }
}

impl std::error::Error for TextInputError {}

/// Submit one logical text message to a local session.
///
/// The body and Enter are deliberately written separately. Ink-based CLI UIs
/// otherwise classify one combined write as a paste and leave the text in the
/// composer without submitting it. Cloud command routing calls this same path
/// so direct-bridge and centralized mobile input remain behaviorally identical.
pub async fn submit_text_input(ctx: &Ctx, id: SessionId, text: &str) -> Result<(), TextInputError> {
    if pending_interaction(ctx, id).is_some() {
        return Err(TextInputError {
            session_id: id,
            reason: Some("Resolve the pending question or plan before sending a message"),
        });
    }
    if let Some(client) = {
        let mut sessions = ctx.sessions.lock();
        let client = ctx.acp.get(id);
        if client.is_some() {
            let session = sessions.get_mut(&id).ok_or(TextInputError { session_id: id, reason: None })?;
            session.note_text_submission();
        }
        client
    } {
        return client.prompt(text.into()).map_err(|_| TextInputError {
            session_id: id,
            reason: Some("ACP input failed; refresh session state"),
        });
    }
    let body = text_input_body(text);
    let enter_writer = {
        let mut sessions = ctx.sessions.lock();
        let session = sessions.get_mut(&id).ok_or(TextInputError {
            session_id: id,
            reason: None,
        })?;
        session.note_text_submission();
        session.mark_turn_start_fallback();
        if body.is_empty() {
            session.write_input(b"\r");
            None
        } else {
            tracing::debug!(session = id, bytes = body.len(), "bridge input write text");
            session.write_input(body.as_bytes());
            session.pty.as_ref().map(|pty| Arc::clone(&pty.writer))
        }
    };

    if let Some(writer) = enter_writer {
        tokio::time::sleep(TEXT_INPUT_SUBMIT_DELAY).await;
        write_text_input_enter(&writer, id)?;
    }

    ctx.bus.emit(EventEnvelope::new(
        id,
        "session.attention_cleared",
        json!({
            "reason": if body.is_empty() {
                "user_enter_via_api"
            } else {
                "user_input_via_api"
            }
        }),
    ));
    Ok(())
}

fn write_text_input_enter(
    writer: &kode_core::pty::PtyWriter,
    id: SessionId,
) -> Result<(), TextInputError> {
    tracing::debug!(session = id, "bridge input write enter");
    let mut writer = writer.lock().map_err(|error| {
        tracing::warn!(?error, session = id, "bridge input writer poisoned");
        TextInputError {
            session_id: id,
            reason: None,
        }
    })?;
    writer.write_all(b"\r").map_err(|error| {
        tracing::warn!(?error, session = id, "bridge input enter failed");
        TextInputError {
            session_id: id,
            reason: None,
        }
    })?;
    writer.flush().map_err(|error| {
        tracing::warn!(?error, session = id, "bridge input enter flush failed");
        TextInputError {
            session_id: id,
            reason: None,
        }
    })
}

async fn post_focus(
    Extension(ctx): Extension<Arc<Ctx>>,
    Path(id): Path<SessionId>,
) -> Result<StatusCode, ApiError> {
    focus_local_session(&ctx, id).map_err(ApiError::NotFound)?;
    Ok(StatusCode::NO_CONTENT)
}

/// Select a live session in the GUI that owns the local event bus.
pub fn focus_local_session(ctx: &Ctx, id: SessionId) -> Result<(), String> {
    // 带上 session DTO,让 GUI 在主窗口里没有该 tab 时(SpecOps headless 创建、
    // 主窗口错过 session.created)能用 payload 补建 tab,而不是静默忽略 focus。
    let dto = {
        let guard = ctx.sessions.lock();
        let session = guard
            .get(&id)
            .ok_or_else(|| format!("session {id}"))?;
        session_to_dto(session)
    };
    ctx.bus.emit(EventEnvelope::new(
        id,
        "session.focus_requested",
        serde_json::to_value(&dto).unwrap_or_default(),
    ));
    Ok(())
}

async fn post_input(
    Extension(ctx): Extension<Arc<Ctx>>,
    Path(id): Path<SessionId>,
    Json(req): Json<InputReq>,
) -> Result<StatusCode, ApiError> {
    if req.bytes_b64.is_some() && ctx.acp.get(id).is_some() {
        return Err(ApiError::BadRequest(
            "ACP sessions accept structured text input only".into(),
        ));
    }
    match (req.bytes_b64, req.text) {
        // 原始字节路径用于控制键和高级序列，保持完全透传。
        (Some(b64), _) => {
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(b64)
                .map_err(|e| ApiError::BadRequest(format!("invalid base64: {e}")))?;
            let mut sessions = ctx.sessions.lock();
            let s = sessions
                .get_mut(&id)
                .ok_or_else(|| ApiError::NotFound(format!("session {id}")))?;
            s.note_text_submission();
            s.write_input(&bytes);
        }
        (None, Some(text)) => {
            submit_text_input(&ctx, id, &text)
                .await
                .map_err(|error| match error.reason {
                    Some(_) => ApiError::BadRequest(error.to_string()),
                    None => ApiError::NotFound(format!("session {id}")),
                })?;
        }
        (None, None) => {
            return Err(ApiError::BadRequest("text or bytes_b64 required".into()));
        }
    }
    Ok(StatusCode::NO_CONTENT)
}

/// Interrupt is a distinct operation from text input. Writing ETX reaches the
/// active CLI without accidentally submitting an empty user message.
pub fn interrupt_session(ctx: &Ctx, id: SessionId) -> Result<(), TextInputError> {
    if let Some(client) = ctx.acp.get(id) {
        return client.cancel().map_err(|_| TextInputError {
            session_id: id,
            reason: Some("ACP cancellation failed"),
        });
    }
    let mut sessions = ctx.sessions.lock();
    let session = sessions.get_mut(&id).ok_or(TextInputError {
        session_id: id,
        reason: None,
    })?;
    if !session.claim_turn_interrupt() {
        return Ok(());
    }
    session.write_input(b"\x03");
    Ok(())
}

async fn post_interrupt(
    Extension(ctx): Extension<Arc<Ctx>>,
    Path(id): Path<SessionId>,
) -> Result<StatusCode, ApiError> {
    interrupt_session(&ctx, id).map_err(|_| ApiError::NotFound(format!("session {id}")))?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
struct AnswerReq {
    request_id: Option<String>,
    response: Option<Value>,
    #[serde(default)]
    question_id: Option<String>,
    #[serde(default)]
    choice_index: u32,
    #[serde(default)]
    free_text: Option<String>,
    #[serde(default)]
    submit: bool,
}

async fn post_answer(
    Extension(ctx): Extension<Arc<Ctx>>,
    Path(id): Path<SessionId>,
    Json(req): Json<AnswerReq>,
) -> Result<StatusCode, ApiError> {
    if req.choice_index > 8 {
        return Err(ApiError::BadRequest(format!(
            "choice_index out of range: {} (max 8)",
            req.choice_index
        )));
    }
    if let (Some(request_id), Some(response)) = (req.request_id.as_deref(), req.response.as_ref()) {
        let client = ctx.acp.get(id).ok_or_else(|| {
            ApiError::BadRequest("Structured response requires an ACP session".into())
        })?;
        client
            .respond(request_id, response.clone())
            .await
            .map_err(ApiError::BadRequest)?;
        return Ok(StatusCode::NO_CONTENT);
    }
    submit_question_answer(
        &ctx,
        id,
        req.question_id.as_deref(),
        req.choice_index,
        req.free_text.as_deref(),
        req.submit,
    )
    .await
    .map_err(ApiError::BadRequest)?;
    Ok(StatusCode::NO_CONTENT)
}

fn answer_input(choice_index: u32) -> Vec<u8> {
    let mut input = Vec::with_capacity(choice_index as usize * 3 + 1);
    for _ in 0..choice_index {
        input.extend_from_slice(b"\x1b[B");
    }
    input.push(b'\r');
    input
}

/// Latest actionable interaction. A cleared interaction must not receive keys
/// from a stale mobile card or a delayed normal message.
pub(crate) fn pending_interaction(ctx: &Ctx, id: SessionId) -> Option<EventEnvelope> {
    ctx.bus
        .history_for(id, 0, usize::MAX, None)
        .into_iter()
        .rev()
        .find(|event| {
            matches!(
                event.r#type.as_str(),
                "ask_user_question" | "plan_proposed" | "session.attention_cleared"
            )
        })
        .filter(|event| event.r#type != "session.attention_cleared")
}

fn question_group(id: &str) -> &str {
    if id.starts_with("pty-") {
        return id;
    }
    match id.rsplit_once('-') {
        Some((group, index)) if index.parse::<usize>().is_ok() => group,
        _ => id,
    }
}

fn screen_contains_text(screen: &str, text: &str) -> bool {
    let compact = |value: &str| {
        value
            .chars()
            .filter(|c| !c.is_whitespace())
            .collect::<String>()
    };
    !text.is_empty() && compact(screen).contains(&compact(text))
}

fn write_interaction_input(ctx: &Ctx, id: SessionId, input: &[u8]) -> Result<(), String> {
    let sessions = ctx.sessions.lock();
    let session = sessions
        .get(&id)
        .ok_or_else(|| format!("session {id} not found"))?;
    let writer = session
        .pty
        .as_ref()
        .ok_or_else(|| format!("session {id} has no terminal"))?;
    let mut writer = writer.writer.lock().map_err(|error| error.to_string())?;
    writer
        .write_all(input)
        .and_then(|_| writer.flush())
        .map_err(|error| error.to_string())
}

async fn interaction_key(ctx: &Ctx, id: SessionId, input: &[u8]) -> Result<(), String> {
    write_interaction_input(ctx, id, input)?;
    // Ink commits cursor state between input events. Sending arrows and Enter in
    // one read uses the previous render's cursor and selects the wrong option.
    tokio::time::sleep(Duration::from_millis(60)).await;
    Ok(())
}

pub async fn submit_answer(
    ctx: &Ctx,
    id: SessionId,
    choice_index: u32,
    submit: bool,
) -> Result<(), String> {
    submit_question_answer(ctx, id, None, choice_index, None, submit).await
}

pub async fn submit_question_answer(
    ctx: &Ctx,
    id: SessionId,
    question_id: Option<&str>,
    choice_index: u32,
    free_text: Option<&str>,
    submit: bool,
) -> Result<(), String> {
    if let Some(client) = ctx.acp.get(id) {
        return client
            .answer_choice(
                question_id.ok_or("Question id is required")?,
                choice_index,
                free_text,
                submit,
            )
            .await;
    }
    if free_text.is_some_and(|text| !text.trim().is_empty()) {
        return Err("Terminal questions cannot combine a selected option with text; create an ACP session for structured answers".into());
    }
    let pending = pending_interaction(ctx, id)
        .filter(|event| event.r#type == "ask_user_question")
        .ok_or("This question is no longer awaiting an answer")?;
    let active_id = pending.payload["question_id"]
        .as_str()
        .ok_or("Question id missing")?;
    let qid = question_id.unwrap_or(active_id);
    if question_group(qid) != question_group(active_id) {
        return Err("This question has been replaced by another prompt".into());
    }
    let question = ctx
        .bus
        .history_for(id, 0, usize::MAX, None)
        .into_iter()
        .rev()
        .find(|event| {
            event.r#type == "ask_user_question"
                && event.payload["question_id"].as_str() == Some(qid)
        })
        .ok_or("Question details unavailable")?;
    let options = question.payload["options"]
        .as_array()
        .ok_or("Question options missing")?;
    let option = options
        .get(choice_index as usize)
        .filter(|_| choice_index <= 8)
        .ok_or("Selected option is out of range")?;
    let details = free_text.map(str::trim).filter(|text| !text.is_empty());
    if question.payload["source"] == "pty_prompt" {
        if details.is_some() {
            return Err("This approval does not support additional text".into());
        }
        // SelectInput accepts an absolute numbered shortcut; no extra Enter.
        let value = option["value"]
            .as_str()
            .ok_or("Approval shortcut missing")?;
        if value.len() != 1 || !matches!(value.as_bytes()[0], b'1'..=b'9') {
            return Err("Invalid approval shortcut".into());
        }
        write_interaction_input(ctx, id, value.as_bytes())?;
    } else {
        if question.payload["multi_select"] == true {
            return Err("Multiple-choice answers are not supported by this input path".into());
        }
        let screen = ctx
            .sessions
            .lock()
            .get(&id)
            .ok_or("Session not found")?
            .screen_text();
        let prompt_text = question.payload["question"].as_str().unwrap_or("");
        if !screen.contains("Enter to select")
            || screen.contains("Review your answers")
            || !screen_contains_text(&screen, prompt_text)
        {
            return Err(
                "The terminal is not displaying this question; refresh before answering".into(),
            );
        }
        // AskPanel clamps at zero. Reset its cursor before choosing, rather than
        // moving relative to whatever a previous desktop interaction selected.
        for _ in 0..16 {
            interaction_key(ctx, id, b"\x1b[A").await?;
        }
        let input = answer_input(choice_index);
        for key in input.chunks(3) {
            interaction_key(ctx, id, key).await?;
        }
        if submit {
            let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
            loop {
                let screen = ctx
                    .sessions
                    .lock()
                    .get(&id)
                    .ok_or("Session not found")?
                    .screen_text();
                if screen.contains("Review your answers") {
                    break;
                }
                if tokio::time::Instant::now() >= deadline {
                    return Err(
                        "The answer review did not appear; no final confirmation was sent".into(),
                    );
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            // Review is a SelectInput: choose Submit explicitly, independent
            // of the current cursor, and never append a second Enter.
            interaction_key(ctx, id, b"1").await?;
        }
    }
    if submit || question.payload["source"] == "pty_prompt" {
        ctx.bus.emit(EventEnvelope::new(
            id,
            "session.attention_cleared",
            json!({ "reason": "user_answered_via_api" }),
        ));
    }
    Ok(())
}

#[derive(Deserialize)]
struct PlanResponseReq {
    #[serde(default)]
    plan_id: Option<String>,
    accept: bool,
}

async fn post_plan_response(
    Extension(ctx): Extension<Arc<Ctx>>,
    Path(id): Path<SessionId>,
    Json(req): Json<PlanResponseReq>,
) -> Result<StatusCode, ApiError> {
    respond_plan(&ctx, id, req.plan_id.as_deref(), req.accept)
        .await
        .map_err(ApiError::BadRequest)?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn respond_plan(
    ctx: &Ctx,
    id: SessionId,
    plan_id: Option<&str>,
    accept: bool,
) -> Result<(), String> {
    if let Some(client) = ctx.acp.get(id) {
        return client
            .respond(
                plan_id.ok_or("Plan id is required")?,
                json!({"decision": if accept { "allow" } else { "deny" }}),
            )
            .await;
    }
    submit_plan_response_for(ctx, id, plan_id, accept)
}

pub fn submit_plan_response(ctx: &Ctx, id: SessionId, accept: bool) -> Result<(), String> {
    submit_plan_response_for(ctx, id, None, accept)
}

pub fn submit_plan_response_for(
    ctx: &Ctx,
    id: SessionId,
    plan_id: Option<&str>,
    accept: bool,
) -> Result<(), String> {
    let pending = ctx
        .bus
        .history_for(id, 0, usize::MAX, None)
        .into_iter()
        .rev()
        .find(|event| {
            event.r#type == "plan_proposed"
                || event.r#type == "session.attention_cleared"
                || (event.r#type == "ask_user_question" && event.payload["source"] != "pty_prompt")
        })
        .filter(|event| event.r#type == "plan_proposed")
        .ok_or("This plan is no longer awaiting confirmation")?;
    if plan_id.is_some() && pending.payload["plan_id"].as_str() != plan_id {
        return Err("This plan has been replaced by another proposal".into());
    }
    let screen = ctx
        .sessions
        .lock()
        .get(&id)
        .ok_or("Session not found")?
        .screen_text();
    if !screen.contains("Ready to code?") && !screen.contains("Would you like to proceed?") {
        return Err(
            "The terminal is not displaying plan confirmation; refresh before responding".into(),
        );
    }
    // The second item may be another approval mode in some CLI versions.
    // Escape is the explicit rejection shortcut, independent of item ordering.
    write_interaction_input(ctx, id, if accept { b"1" } else { b"\x1b" })?;
    ctx.bus.emit(EventEnvelope::new(
        id,
        "session.attention_cleared",
        json!({ "reason": "plan_responded_via_api" }),
    ));
    Ok(())
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum PermissionMode {
    Default,
    Auto,
    AcceptEdits,
    Plan,
    BypassPermissions,
}

impl PermissionMode {
    fn from_str(s: &str) -> Option<Self> {
        match s {
            "default" | "manual" => Some(Self::Default),
            "auto" => Some(Self::Auto),
            "acceptEdits" | "accept-edits" => Some(Self::AcceptEdits),
            "plan" => Some(Self::Plan),
            "bypass" | "bypassPermissions" | "bypass-permissions" => Some(Self::BypassPermissions),
            _ => None,
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Default => "Default",
            Self::Auto => "Auto",
            Self::AcceptEdits => "Accept edits",
            Self::Plan => "Plan",
            Self::BypassPermissions => "Bypass permissions",
        }
    }

    fn description(self) -> &'static str {
        match self {
            Self::Default => "Ask before each tool use",
            Self::Auto => "A classifier approves safe actions",
            Self::AcceptEdits => "Approve file edits automatically",
            Self::Plan => "Plan only, no changes",
            Self::BypassPermissions => "Skip every permission prompt",
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::Default => "default",
            Self::Auto => "auto",
            Self::AcceptEdits => "acceptEdits",
            Self::Plan => "plan",
            Self::BypassPermissions => "bypassPermissions",
        }
    }
}

fn detect_mode(screen: &str) -> Option<PermissionMode> {
    let lower = screen.to_lowercase();
    if lower.contains("plan mode on") {
        return Some(PermissionMode::Plan);
    }
    if lower.contains("accept edits") || lower.contains("auto-accept edits") {
        return Some(PermissionMode::AcceptEdits);
    }
    if lower.contains("bypass permissions") || lower.contains("dangerously skip permissions") {
        return Some(PermissionMode::BypassPermissions);
    }
    // Claude Code 2.1 cycle: auto → manual (default) → accept edits → plan → bypass.
    if lower.contains("auto mode on") {
        return Some(PermissionMode::Auto);
    }
    if lower.contains("manual mode on") {
        return Some(PermissionMode::Default);
    }
    if lower.contains("shift+tab to") {
        return Some(PermissionMode::Default);
    }
    None
}

#[derive(Deserialize)]
struct ModeReq {
    mode: String,
}

#[derive(Serialize)]
struct ModeResp {
    mode: String,
    cycles: u32,
}

async fn post_mode(
    Extension(ctx): Extension<Arc<Ctx>>,
    Path(id): Path<SessionId>,
    Json(req): Json<ModeReq>,
) -> Result<Json<ModeResp>, ApiError> {
    PermissionMode::from_str(&req.mode)
        .ok_or_else(|| ApiError::BadRequest(format!("invalid mode: {}", req.mode)))?;
    let (mode, cycles) = set_session_permission_mode(&ctx, id, &req.mode)
        .await
        .map_err(ApiError::Internal)?;
    Ok(Json(ModeResp { mode, cycles }))
}

#[derive(Deserialize, Serialize)]
struct ModelReq {
    model: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    reasoning_effort: Option<String>,
}

async fn post_model(
    Extension(ctx): Extension<Arc<Ctx>>,
    Path(id): Path<SessionId>,
    Json(req): Json<ModelReq>,
) -> Result<Json<Value>, ApiError> {
    set_session_model_with_effort(&ctx, id, &req.model, req.reasoning_effort.as_deref())
        .await
        .map_err(ApiError::BadRequest)?;
    Ok(Json(json!(req)))
}

fn session_model_matches(requested: &str, actual: &str) -> bool {
    if requested.eq_ignore_ascii_case(actual) {
        return true;
    }
    let actual = actual.to_ascii_lowercase();
    matches!(requested, "sonnet" | "opus" | "haiku")
        && actual.starts_with("claude-")
        && actual.split('-').any(|part| part == requested)
}

pub async fn set_session_model(ctx: &Ctx, id: SessionId, model: &str) -> Result<(), String> {
    set_session_model_with_effort(ctx, id, model, None).await
}

async fn set_session_model_with_effort(
    ctx: &Ctx,
    id: SessionId,
    model: &str,
    effort: Option<&str>,
) -> Result<(), String> {
    if effort.is_some_and(|value| {
        value.is_empty()
            || value.len() > 64
            || !value.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
    }) {
        return Err("Invalid reasoning effort id".into());
    }
    if model.is_empty()
        || model.len() > 200
        || !model
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"-_.:/[]".contains(&c))
    {
        return Err("Invalid model id".into());
    }
    if pending_interaction(ctx, id).is_some() {
        return Err("Resolve the pending question or plan before switching models".into());
    }
    if let Some(client) = ctx.acp.get(id) {
        return client.set_model_with_effort(model, effort).await;
    }
    model_switch::set_pty_model(ctx, id, model, effort).await
}

pub async fn set_session_permission_mode(
    ctx: &Ctx,
    id: SessionId,
    mode: &str,
) -> Result<(String, u32), String> {
    if let Some(client) = ctx.acp.get(id) {
        client.set_mode(mode).await?;
        let reached = if mode == "bypass" {
            "bypassPermissions"
        } else {
            mode
        };
        emit_mode_changed(ctx, id, reached);
        return Ok((reached.to_string(), 0));
    }

    let target = PermissionMode::from_str(mode).ok_or_else(|| format!("invalid mode: {mode}"))?;
    let codex = ctx
        .sessions
        .lock()
        .get(&id)
        .ok_or_else(|| format!("session {id} not found"))?
        .backend_kind()
        .is_some_and(|kind| kind.is_codex_family());
    let cycles = if codex {
        permission_switch::set_codex_permission(
            ctx,
            id,
            target == PermissionMode::BypassPermissions,
        )
        .await?;
        0
    } else {
        cycle_pty_mode(ctx, id, target).await?
    };
    if let Some(s) = ctx.sessions.lock().get_mut(&id) {
        s.permission_mode = Some(target.as_str().to_string());
    }
    emit_mode_changed(ctx, id, target.as_str());
    Ok((target.as_str().to_string(), cycles))
}

/// Current permission mode and the modes a remote client may request.
pub fn permission_snapshot(ctx: &Ctx, session: &kode_core::session::Session) -> Value {
    if let Some(client) = ctx.acp.get(session.id) {
        return client.permission_snapshot();
    }
    let flag = session
        .launch_config
        .permission_mode_flag
        .as_deref()
        .unwrap_or("");
    if flag.is_empty() || !session.is_running() {
        return json!({});
    }
    use PermissionMode::*;
    let current = session
        .permission_mode
        .as_deref()
        .and_then(PermissionMode::from_str)
        .unwrap_or(Default);
    if session
        .backend_kind()
        .is_some_and(|kind| kind.is_codex_family())
    {
        // Codex's own /permissions preset names.
        let current = if current == BypassPermissions {
            current
        } else {
            Default
        };
        return json!({
            "permission_mode": current.as_str(),
            "permission_modes": [
                {"id": Default.as_str(), "label": "Ask for approval", "description": "Approval required outside the workspace"},
                {"id": BypassPermissions.as_str(), "label": "Full Access", "description": "No approvals and no sandbox"},
            ],
        });
    }
    let bypass_reachable = current == BypassPermissions
        || session.args.iter().any(|arg| {
            arg == "--allow-dangerously-skip-permissions" || arg == "--dangerously-skip-permissions"
        });
    let modes: Vec<Value> = [Default, Auto, AcceptEdits, Plan, BypassPermissions]
        .into_iter()
        .filter(|mode| *mode != BypassPermissions || bypass_reachable)
        .map(|mode| json!({"id": mode.as_str(), "label": mode.label(), "description": mode.description()}))
        .collect();
    json!({"permission_mode": current.as_str(), "permission_modes": modes})
}

fn emit_mode_changed(ctx: &Ctx, id: SessionId, mode: &str) {
    ctx.bus.emit(EventEnvelope::new(
        id,
        "session.mode_changed",
        json!({ "mode": mode }),
    ));
}

/// Claude-style CLIs cycle modes with Shift+Tab; bypass is in the cycle when
/// the process was launched with it or with the bypass-option flag.
async fn cycle_pty_mode(ctx: &Ctx, id: SessionId, target: PermissionMode) -> Result<u32, String> {
    const SHIFT_TAB: &[u8] = b"\x1b[Z";

    {
        let g = ctx.sessions.lock();
        let s = g
            .get(&id)
            .ok_or_else(|| format!("session {id} not found"))?;
        if detect_mode(&s.screen_text()) == Some(target) {
            return Ok(0);
        }
    }

    for cycle in 1..=5u32 {
        {
            let g = ctx.sessions.lock();
            let s = g
                .get(&id)
                .ok_or_else(|| format!("session {id} not found"))?;
            s.write_input(SHIFT_TAB);
        }
        tokio::time::sleep(Duration::from_millis(180)).await;
        let cur = {
            let g = ctx.sessions.lock();
            let s = g
                .get(&id)
                .ok_or_else(|| format!("session {id} not found"))?;
            detect_mode(&s.screen_text())
        };
        if cur == Some(target) {
            return Ok(cycle);
        }
    }

    Err(format!(
        "could not reach mode {} after 5 cycles; CLI bundle layout may have changed",
        target.as_str()
    ))
}

#[derive(Deserialize)]
struct ResizeReq {
    cols: i32,
    rows: i32,
}

async fn post_resize(
    Extension(ctx): Extension<Arc<Ctx>>,
    Path(id): Path<SessionId>,
    Json(req): Json<ResizeReq>,
) -> Result<StatusCode, ApiError> {
    if req.cols <= 0 || req.rows <= 0 || req.cols > 10000 || req.rows > 10000 {
        return Err(ApiError::BadRequest(format!(
            "invalid size: {}x{}",
            req.cols, req.rows
        )));
    }
    let mut g = ctx.sessions.lock();
    let s = g
        .get_mut(&id)
        .ok_or_else(|| ApiError::NotFound(format!("session {id}")))?;
    s.resize(req.cols as u16, req.rows as u16);
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
struct ShellSpawnReq {
    cwd: String,
    cols: u16,
    rows: u16,
}

#[derive(Serialize)]
struct ShellDto {
    id: u32,
    cwd: String,
}

#[derive(Deserialize)]
struct ShellInputReq {
    bytes_b64: String,
}

async fn shell_spawn(
    Extension(ctx): Extension<Arc<Ctx>>,
    Json(req): Json<ShellSpawnReq>,
) -> Result<Json<ShellDto>, ApiError> {
    if req.cwd.trim().is_empty() {
        return Err(ApiError::BadRequest("cwd is required".into()));
    }
    let id = ctx.shells.alloc_id();
    let pty_system = native_pty_system();
    let size = PtySize {
        cols: req.cols.max(1),
        rows: req.rows.max(1),
        pixel_width: 0,
        pixel_height: 0,
    };
    let pair = pty_system
        .openpty(size)
        .map_err(|e| ApiError::Internal(format!("openpty: {e}")))?;

    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
    let mut cmd = CommandBuilder::new(&shell);
    cmd.cwd(kode_core::pty::simplify_windows_path(FsPath::new(&req.cwd)));
    if std::env::var_os("TERM").is_none() {
        cmd.env("TERM", "xterm-256color");
    }
    if std::env::var_os("COLORTERM").is_none() {
        cmd.env("COLORTERM", "truecolor");
    }
    let has_locale = std::env::var_os("LC_ALL").is_some()
        || std::env::var_os("LANG").is_some()
        || std::env::var_os("LC_CTYPE").is_some();
    if !has_locale {
        cmd.env("LANG", "en_US.UTF-8");
    }

    let mut child = pair
        .slave
        .spawn_command(cmd)
        .map_err(|e| ApiError::Internal(format!("spawn shell: {e}")))?;
    let killer = child.clone_killer();
    let mut reader = pair
        .master
        .try_clone_reader()
        .map_err(|e| ApiError::Internal(format!("clone shell reader: {e}")))?;
    let writer = pair
        .master
        .take_writer()
        .map_err(|e| ApiError::Internal(format!("take shell writer: {e}")))?;
    let writer = Arc::new(Mutex::new(writer));
    let cwd = req.cwd;
    ctx.shells.shells.lock().insert(
        id,
        BridgeShell {
            writer,
            killer: Mutex::new(killer),
            master: pair.master,
            ring_buffer: VecDeque::with_capacity(SHELL_RING_BUFFER_CAPACITY),
            cwd: cwd.clone(),
        },
    );

    let shells = Arc::clone(&ctx.shells.shells);
    let bus = Arc::clone(&ctx.bus);
    std::thread::spawn(move || {
        let mut buf = [0u8; 8192];
        loop {
            match reader.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    let data = &buf[..n];
                    let mut g = shells.lock();
                    if let Some(shell) = g.get_mut(&id) {
                        shell.push_bytes(data);
                    } else {
                        break;
                    }
                    let b64 = base64::engine::general_purpose::STANDARD.encode(data);
                    bus.emit(EventEnvelope::new(
                        id as u64,
                        "shell.pty_bytes",
                        json!({ "bytes_b64": b64 }),
                    ));
                }
            }
        }
    });

    let shells_reaper = Arc::clone(&ctx.shells.shells);
    let bus_reaper = Arc::clone(&ctx.bus);
    std::thread::spawn(move || {
        let code = child.wait().ok().map(|s| s.exit_code() as i32);
        shells_reaper.lock().remove(&id);
        bus_reaper.emit(EventEnvelope::new(
            id as u64,
            "shell.exited",
            json!({ "exit_code": code }),
        ));
    });

    Ok(Json(ShellDto { id, cwd }))
}

async fn shell_input(
    Extension(ctx): Extension<Arc<Ctx>>,
    Path(id): Path<u32>,
    Json(req): Json<ShellInputReq>,
) -> Result<StatusCode, ApiError> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(req.bytes_b64.as_bytes())
        .map_err(|e| ApiError::BadRequest(format!("invalid base64: {e}")))?;
    let g = ctx.shells.shells.lock();
    let shell = g
        .get(&id)
        .ok_or_else(|| ApiError::NotFound(format!("shell {id}")))?;
    let mut writer = shell.writer.lock();
    writer
        .write_all(&bytes)
        .map_err(|e| ApiError::Internal(format!("shell write: {e}")))?;
    writer.flush().ok();
    Ok(StatusCode::NO_CONTENT)
}

async fn shell_resize(
    Extension(ctx): Extension<Arc<Ctx>>,
    Path(id): Path<u32>,
    Json(req): Json<ResizeReq>,
) -> Result<StatusCode, ApiError> {
    if req.cols <= 0 || req.rows <= 0 || req.cols > 10000 || req.rows > 10000 {
        return Err(ApiError::BadRequest(format!(
            "invalid size: {}x{}",
            req.cols, req.rows
        )));
    }
    let mut g = ctx.shells.shells.lock();
    let shell = g
        .get_mut(&id)
        .ok_or_else(|| ApiError::NotFound(format!("shell {id}")))?;
    shell
        .master
        .resize(PtySize {
            cols: req.cols as u16,
            rows: req.rows as u16,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| ApiError::Internal(format!("shell resize: {e}")))?;
    Ok(StatusCode::NO_CONTENT)
}

async fn shell_kill(
    Extension(ctx): Extension<Arc<Ctx>>,
    Path(id): Path<u32>,
) -> Result<StatusCode, ApiError> {
    let mut g = ctx.shells.shells.lock();
    if let Some(shell) = g.get_mut(&id) {
        let mut killer = shell.killer.lock();
        let _ = killer.kill();
    }
    g.remove(&id);
    Ok(StatusCode::NO_CONTENT)
}

async fn shell_snapshot(
    Extension(ctx): Extension<Arc<Ctx>>,
    Path(id): Path<u32>,
) -> Result<Json<Value>, ApiError> {
    let g = ctx.shells.shells.lock();
    let shell = g
        .get(&id)
        .ok_or_else(|| ApiError::NotFound(format!("shell {id}")))?;
    let snapshot: Vec<u8> = shell.ring_buffer.iter().copied().collect();
    let b64 = base64::engine::general_purpose::STANDARD.encode(snapshot);
    Ok(Json(json!({ "bytes_b64": b64, "cwd": shell.cwd })))
}

#[derive(Serialize)]
struct BackendInfo {
    key: String,
    display_name: String,
    supports_cwd: bool,
    default_cwd: Option<String>,
    default_model: Option<String>,
    model_flag: Option<String>,
    /// 该 backend 是否对客户端可见。server 端在响应时会再过一遍 PATH:`is_enabled()`
    /// 且 `command` 实际可执行才会返回。所以这里始终为 `true`(过滤后才会进响应)。
    /// `#[serde(default)]` 让旧客户端反序列化时不缺字段。
    #[serde(default)]
    enabled: bool,
    /// Name of the skip-all-approvals launch mode; `None` when unsupported.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    bypass_label: Option<&'static str>,
}

fn bypass_label(key: &str, cfg: &BackendConfig) -> Option<&'static str> {
    if cfg.acp.is_some() || cfg.protocol_key(key) == "codebuddy" {
        return Some("Bypass permissions");
    }
    match cfg.permission_mode_flag.as_deref() {
        None | Some("") => None,
        Some("--ask-for-approval") => Some("Full access"),
        Some(_) => Some("Bypass permissions"),
    }
}

async fn list_backends(Extension(ctx): Extension<Arc<Ctx>>) -> Result<Json<Value>, ApiError> {
    // 只返回 server 端 PATH 上**实际可执行**的 backend。
    // 背景:config.toml 里默认带一批预设 backend(codebuddy / claude / codex / ...),
    // 但远端机器不一定装了。`enabled` flag 只反映用户在 Settings 里的开关,不能用来
    // 判断"装没装"。本地 GUI 端靠 `backend_admin::detect_known_backends` 在首次启动时
    // 探测 PATH 并把结果写回 config.toml;远端 bridge 没有这个落盘流程,所以这里在
    // 响应时即时探测一次,行为与本地一致:装了的才显示。
    //
    // PATH 扫描是 stat 调用,backend 数量通常 <10,放 spawn_blocking 不阻塞 runtime。
    let catalog = ctx.execution_agents().await.map_err(|error| ApiError::ServiceUnavailable(error.to_string()))?;
    let default = catalog.as_ref().and_then(|catalog| catalog.default_key().map(|key| catalog.canonical_key(key).to_owned()));
    let names = catalog.as_ref().map(|catalog| catalog.names.clone()).unwrap_or_default();
    let selections: HashMap<_, _> = catalog.as_ref().into_iter().flat_map(|catalog| {
        catalog.backends.keys().filter_map(|key| catalog.default_selection(key)
            .and_then(|selection| selection["model"].as_str()).map(|model| (key.clone(), model.to_owned())))
    }).collect();
    let backends_snapshot = catalog.map(|catalog| catalog.backends).unwrap_or_else(|| ctx.backends());
    let out: Vec<BackendInfo> = tokio::task::spawn_blocking(move || {
        let mut v: Vec<BackendInfo> = backends_snapshot
            .iter()
            .filter(|(_, cfg)| {
                cfg.command != "dsh" && cfg.is_enabled() && crate::backend_probe::which(&cfg.command).is_some()
            })
            .map(|(k, cfg)| BackendInfo {
                key: k.clone(),
                display_name: names.get(k).cloned().unwrap_or_else(|| k.clone()),
                supports_cwd: true,
                default_cwd: None,
                default_model: selections.get(k).cloned().or_else(|| cfg.default_model.clone()),
                model_flag: cfg.model_flag.clone(),
                enabled: true,
                bypass_label: bypass_label(k, cfg),
            })
            .collect();
        v.sort_by(|a, b| a.key.cmp(&b.key));
        v
    })
    .await
    .unwrap_or_default();
    Ok(Json(json!({ "backends": out, "default_backend_key": default })))
}

async fn list_hosted_backends(Extension(ctx): Extension<Arc<Ctx>>) -> Result<Json<Value>, ApiError> {
    let Json(mut value) = list_backends(Extension(ctx.clone())).await?;
    let hosted = mobile_setup::runtime_backend_catalog(&ctx).await.unwrap_or_default();
    if let Some(backends) = value["backends"].as_array_mut() {
        for backend in hosted {
            if !backends.iter().any(|row| row["key"] == backend["key"]) {
                backends.push(backend);
            }
        }
    }
    Ok(Json(value))
}

#[derive(Deserialize)]
struct ModelHintQuery {
    model_hint: Option<String>,
}

async fn list_backend_models_route(
    Extension(ctx): Extension<Arc<Ctx>>,
    Path(key): Path<String>,
    Query(query): Query<ModelHintQuery>,
) -> Response {
    let (status, value) = mobile_setup::execute_hosted(
        ctx.clone(), "models", json!({"backend_key": key, "model_hint": query.model_hint}),
    ).await;
    if status == 400 && value["detail"].as_str().is_some_and(|detail| detail.starts_with("Unknown backend '")) {
        return list_backend_models(Extension(ctx), Path(key)).await.into_response();
    }
    (StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR), Json(value)).into_response()
}

async fn list_backend_models(
    Extension(ctx): Extension<Arc<Ctx>>,
    Path(key): Path<String>,
) -> Result<Json<model_discovery::ModelDiscoveryResult>, ApiError> {
    let (key, cfg, _, _) = ctx.launch_backend(&key, None).await
        .map_err(|error| ApiError::BadRequest(format!("Cannot probe Agent models: {error}")))?;
    model_discovery::discover_models_with_config_cached(&key, &cfg, false)
        .await
        .map(Json)
        .map_err(ApiError::BadRequest)
}

#[derive(Deserialize)]
struct SessionHistoryQuery {
    backend_key: String,
    cwd: String,
    /// 分页参数(可选)。老客户端不传 → 返回全部。
    #[serde(default)]
    offset: Option<usize>,
    #[serde(default)]
    limit: Option<usize>,
}

#[derive(Debug, Serialize)]
struct SessionSummary {
    session_id: String,
    title: Option<String>,
    model: Option<String>,
    total_tokens: Option<u64>,
    last_modified_secs: u64,
}

async fn list_sessions_history(
    Extension(ctx): Extension<Arc<Ctx>>,
    Query(q): Query<SessionHistoryQuery>,
) -> Result<Json<Value>, ApiError> {
    let cwd = PathBuf::from(&q.cwd);
    if !cwd.is_absolute() {
        return Err(ApiError::BadRequest("cwd must be absolute".into()));
    }
    let catalog = ctx.execution_agents().await;
    // History can use the recorded/legacy protocol when the owner is offline.
    // That fallback is solely for transcript lookup; it cannot create a session.
    let current = catalog.ok().flatten().and_then(|catalog| catalog.backends.get(catalog.canonical_key(&q.backend_key)).cloned());
    let history = current.or_else(|| ctx.agent_backends.read().as_ref().and_then(|catalog| catalog.history_backend(&q.backend_key)))
        .or_else(|| ctx.config.backends.get(&q.backend_key).cloned());
    let protocol = history.as_ref().map(|cfg| cfg.protocol_key(&q.backend_key)).unwrap_or(&q.backend_key);
    let profile = kode_core::session::backend::profile_for_key(protocol)
        .ok_or_else(|| ApiError::BadRequest(format!("unsupported backend: {}", q.backend_key)))?;
    let (page, has_more) =
        profile.list_sessions_page(&cwd, q.offset.unwrap_or(0), q.limit.unwrap_or(usize::MAX));
    let sessions: Vec<SessionSummary> = page
        .into_iter()
        .map(|s| SessionSummary {
            session_id: s.session_id,
            title: s.title,
            model: s.model,
            total_tokens: s.total_tokens,
            last_modified_secs: s.last_modified_secs,
        })
        .collect();
    Ok(Json(json!({ "sessions": sessions, "has_more": has_more })))
}

#[derive(Deserialize)]
struct FsListQuery {
    path: String,
    #[serde(default)]
    show_hidden: bool,
    /// `false`(默认,RemoteCwdPicker 用)→ 只返回目录;
    /// `true`(workspace 面板用)→ 返回文件 + 目录。
    #[serde(default)]
    files: bool,
}

#[derive(Serialize)]
struct FsEntry {
    name: String,
    is_dir: bool,
    /// 完整路径(前端 tree 用作 key + 展开 children)。RemoteCwdPicker 不读此字段。
    path: String,
    is_symlink: bool,
    /// 文件大小(目录为 None)。RemoteCwdPicker 不读此字段。
    size: Option<u64>,
    /// mtime(Unix 秒)。RemoteCwdPicker 不读此字段。
    modified_secs: Option<u64>,
}

/// Windows canonicalize() prefixes paths with `\\?\` (or `\\?\UNC\`). Keep
/// those paths usable by the desktop/mobile pickers and readable to people.
fn display_fs_path(path: &std::path::Path) -> String {
    let raw = path.to_string_lossy();
    if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = raw.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        raw.into_owned()
    }
}

async fn fs_list(Query(q): Query<FsListQuery>) -> Result<Json<Value>, ApiError> {
    let req_path = PathBuf::from(&q.path);
    if !req_path.is_absolute() {
        return Err(ApiError::BadRequest("path must be absolute".into()));
    }
    let canonical = match std::fs::canonicalize(&req_path) {
        Ok(p) => p,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Err(ApiError::NotFound(format!("path not found: {}", q.path)));
        }
        Err(e) => return Err(ApiError::Internal(format!("canonicalize: {e}"))),
    };
    let meta =
        std::fs::metadata(&canonical).map_err(|e| ApiError::Internal(format!("stat: {e}")))?;
    if !meta.is_dir() {
        return Err(ApiError::BadRequest(format!(
            "not a directory: {}",
            canonical.display()
        )));
    }
    let mut entries = Vec::new();
    for entry in std::fs::read_dir(&canonical)
        .map_err(|e| ApiError::Internal(format!("readdir: {e}")))?
        .flatten()
    {
        let name = entry.file_name().to_string_lossy().to_string();
        // .git 过滤(对齐 workspace.rs::list_workspace_entries)
        if name == ".git" {
            continue;
        }
        if !q.show_hidden && name.starts_with('.') {
            continue;
        }
        let file_type = match entry.file_type() {
            Ok(ft) => ft,
            Err(_) => continue,
        };
        let is_dir = file_type.is_dir();
        // files=false(默认)→ 跳过非目录,保 RemoteCwdPicker 的"只列目录"语义
        if !q.files && !is_dir {
            continue;
        }
        let metadata = entry.metadata().ok();
        let modified_secs = metadata
            .as_ref()
            .and_then(|m| m.modified().ok())
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_secs());
        let size = metadata.as_ref().filter(|_| !is_dir).map(|m| m.len());
        entries.push(FsEntry {
            name,
            is_dir,
            path: display_fs_path(&entry.path()),
            is_symlink: file_type.is_symlink(),
            size,
            modified_secs,
        });
    }
    // 排序:is_dir 降序 + name 升序(对齐 workspace.rs)
    entries.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    let truncated = entries.len() > 160;
    entries.truncate(160);
    let parent = canonical.parent().map(display_fs_path);
    Ok(Json(json!({
        "path": display_fs_path(&canonical),
        "parent": parent,
        "entries": entries,
        "truncated": truncated,
    })))
}

// ===== Workspace inspection 端点(对齐 apps/gui/src-tauri/src/workspace.rs)=====
//
// 这些 struct 的字段名 / 类型 / serde 形态与 `workspace.rs` 的 pub struct 完全一致,
// 让 GUI 端 `endpoint_workspace_*` 命令能直接 `serde_json::from_value` 反序列化成
// workspace.rs 的同名类型。serde 默认 snake_case,两端一致。
//
// 不提到共享 crate:bridge 不应依赖 GUI 端 workspace.rs,kode-core 也不应承载
// workspace inspection 类型(那会让 core ↔ workspace 耦合)。
//
// 注:fs_list 返回的 `FsEntry` 已含 path/is_symlink/size/modified_secs 字段,
// 与 workspace.rs 的 `WorkspaceEntry` 对齐,所以不需要单独的 WsEntry。

#[derive(Debug, Clone, Serialize)]
struct WsGitChange {
    path: String,
    status: String,
    bucket: String,
}

#[derive(Debug, Clone, Serialize)]
struct WsGitBranchInfo {
    name: String,
    display_name: String,
    current: bool,
    remote: bool,
}

#[derive(Debug, Clone, Serialize)]
struct WsGitCommitInfo {
    hash: String,
    short_hash: String,
    author: String,
    timestamp_secs: u64,
    subject: String,
    parents: Vec<String>,
    decorations: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Default)]
struct WsGitSummary {
    is_repo: bool,
    root: Option<String>,
    branch: Option<String>,
    short_head: Option<String>,
    staged: u32,
    modified: u32,
    untracked: u32,
    conflicts: u32,
    ahead: u32,
    behind: u32,
    changes: Vec<WsGitChange>,
    branches: Vec<WsGitBranchInfo>,
    commits: Vec<WsGitCommitInfo>,
}

#[derive(Debug, Clone, Serialize)]
struct WsFilePreview {
    path: String,
    name: String,
    kind: String,
    content: String,
    size: u64,
    truncated: bool,
    mime: String,
}

#[derive(Debug, Clone, Serialize)]
struct WsGitDiffPreview {
    path: String,
    bucket: String,
    content: String,
    truncated: bool,
}

#[derive(Debug, Clone, Serialize)]
struct WsGitCommitFileChange {
    path: String,
    status: String,
}

#[derive(Debug, Clone, Serialize)]
struct WsGitCommitDetail {
    commit: String,
    message: String,
    files: Vec<WsGitCommitFileChange>,
}

#[derive(Deserialize)]
struct FsPreviewQuery {
    path: String,
}

/// `GET /api/v1/fs/preview?path=<abs>` — 读文件内容(220KB 截断,二进制检测)。
/// 对齐 `workspace.rs::preview_file_sync`。
async fn fs_preview(Query(q): Query<FsPreviewQuery>) -> Result<Json<WsFilePreview>, ApiError> {
    const MAX_BYTES: usize = 220 * 1024;
    const MAX_DOCUMENT_BYTES: usize = 25 * 1024 * 1024;
    let path = std::path::Path::new(q.path.trim());
    if !path.is_absolute() {
        return Err(ApiError::BadRequest("path must be absolute".into()));
    }
    if path.is_dir() {
        return Err(ApiError::BadRequest(format!(
            "expected a file, got directory: {}",
            path.display()
        )));
    }
    let metadata = std::fs::metadata(path)
        .map_err(|e| ApiError::NotFound(format!("stat {}: {e}", path.display())))?;
    let size = metadata.len();
    let name = path
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.to_string_lossy().into_owned());
    let ext = path
        .extension()
        .and_then(|value| value.to_str())
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    if ext == "pdf" {
        if size > MAX_DOCUMENT_BYTES as u64 {
            return Ok(Json(WsFilePreview {
                path: path.to_string_lossy().into_owned(),
                name,
                kind: "document".into(),
                content: String::new(),
                size,
                truncated: true,
                mime: "application/pdf".into(),
            }));
        }
        let bytes = std::fs::read(path)
            .map_err(|e| ApiError::Internal(format!("read {}: {e}", path.display())))?;
        return Ok(Json(WsFilePreview {
            path: path.to_string_lossy().into_owned(),
            name,
            kind: "document".into(),
            content: base64::engine::general_purpose::STANDARD.encode(bytes),
            size,
            truncated: false,
            mime: "application/pdf".into(),
        }));
    }
    let bytes = std::fs::read(path)
        .map_err(|e| ApiError::Internal(format!("read {}: {e}", path.display())))?;
    let truncated = bytes.len() > MAX_BYTES;
    let sample = &bytes[..bytes.len().min(MAX_BYTES)];
    // 二进制检测:\0 字节(对齐 workspace.rs:189)
    let (kind, content) = if sample.iter().any(|b| *b == 0) {
        ("binary".to_string(), String::new())
    } else {
        (
            "text".to_string(),
            String::from_utf8_lossy(sample).into_owned(),
        )
    };

    Ok(Json(WsFilePreview {
        path: path.to_string_lossy().into_owned(),
        name,
        kind,
        content,
        size,
        truncated,
        mime: String::new(),
    }))
}

#[derive(Deserialize)]
struct GitStatusQuery {
    cwd: String,
    commit_limit: Option<usize>,
}

/// `GET /api/v1/git/status?cwd=<abs>` — git 仓库摘要(best-effort)。
/// git 不在 / 非 repo → `is_repo: false`,不崩。
async fn git_status(Query(q): Query<GitStatusQuery>) -> Result<Json<WsGitSummary>, ApiError> {
    let path = std::path::Path::new(q.cwd.trim());
    if !path.is_absolute() {
        return Err(ApiError::BadRequest("cwd must be absolute".into()));
    }
    Ok(Json(read_git_summary_best_effort(
        path,
        q.commit_limit.unwrap_or(80),
    )))
}

/// `GET /api/v1/git/diff?cwd=<abs>&path=<rel>&bucket=<staged|modified|untracked|conflict>`
/// 对齐 `workspace.rs::git_diff_sync`。
#[derive(Deserialize)]
struct GitDiffQuery {
    cwd: String,
    path: String,
    bucket: String,
}

async fn git_diff(Query(q): Query<GitDiffQuery>) -> Result<Json<WsGitDiffPreview>, ApiError> {
    const MAX_CHARS: usize = 180_000;
    let cwd = std::path::Path::new(q.cwd.trim());
    if !cwd.is_absolute() {
        return Err(ApiError::BadRequest("cwd must be absolute".into()));
    }
    let root = run_git(cwd, &["rev-parse", "--show-toplevel"])
        .ok_or_else(|| ApiError::BadRequest("not a Git repository".into()))?;
    let root_path = PathBuf::from(&root);
    let rel = q.path.as_str();
    if rel.is_empty() || rel.starts_with('/') || rel.contains("..") {
        return Err(ApiError::BadRequest(
            "git path must be a repository-relative path".into(),
        ));
    }

    // 路径可能落在 submodule 内 —— superproject root 跑 diff 拿不到子模块内部改动。
    // 探测文件所在的实际 repo toplevel,若与 superproject root 不同则重路由到子模块。
    let (diff_root, diff_rel) = resolve_diff_target(&root_path, rel);

    let output = if q.bucket == "staged" {
        run_git_raw(
            &diff_root,
            &["--no-pager", "diff", "--cached", "--", &diff_rel],
        )?
    } else if q.bucket == "untracked" {
        let full = diff_root.join(&diff_rel);
        run_diff_no_index(&full)?
    } else {
        run_git_raw(&diff_root, &["--no-pager", "diff", "--", &diff_rel])?
    };

    let (content, truncated) = truncate_chars(output, MAX_CHARS);
    Ok(Json(WsGitDiffPreview {
        path: rel.to_string(),
        bucket: q.bucket.clone(),
        content,
        truncated,
    }))
}

/// `GET /api/v1/git/commit-diff?cwd=<abs>&commit=<sha>`
#[derive(Deserialize)]
struct GitCommitDiffQuery {
    cwd: String,
    commit: String,
}

async fn git_commit_diff(
    Query(q): Query<GitCommitDiffQuery>,
) -> Result<Json<WsGitDiffPreview>, ApiError> {
    const MAX_CHARS: usize = 180_000;
    let cwd = std::path::Path::new(q.cwd.trim());
    if !cwd.is_absolute() {
        return Err(ApiError::BadRequest("cwd must be absolute".into()));
    }
    let root = run_git(cwd, &["rev-parse", "--show-toplevel"])
        .ok_or_else(|| ApiError::BadRequest("not a Git repository".into()))?;
    let commit = q.commit.trim();
    if !is_valid_commit_hash(commit) {
        return Err(ApiError::BadRequest(
            "commit must be a 7-40 character hex SHA".into(),
        ));
    }
    let output = run_git_raw(
        std::path::Path::new(&root),
        &[
            "--no-pager",
            "show",
            "--format=fuller",
            "--diff-merges=first-parent",
            "--stat",
            "--patch",
            "--no-ext-diff",
            "--find-renames",
            commit,
        ],
    )?;
    let (content, truncated) = truncate_chars(output, MAX_CHARS);
    Ok(Json(WsGitDiffPreview {
        path: commit.to_string(),
        bucket: "commit".into(),
        content,
        truncated,
    }))
}

async fn git_commit_detail(
    Query(q): Query<GitCommitDiffQuery>,
) -> Result<Json<WsGitCommitDetail>, ApiError> {
    let cwd = std::path::Path::new(q.cwd.trim());
    if !cwd.is_absolute() {
        return Err(ApiError::BadRequest("cwd must be absolute".into()));
    }
    let root = run_git(cwd, &["rev-parse", "--show-toplevel"])
        .ok_or_else(|| ApiError::BadRequest("not a Git repository".into()))?;
    let commit = q.commit.trim();
    if !is_valid_commit_hash(commit) {
        return Err(ApiError::BadRequest(
            "commit must be a 7-40 character hex SHA".into(),
        ));
    }
    let output = run_git_raw(
        std::path::Path::new(&root),
        &[
            "--no-pager",
            "show",
            "--format=%B%x1e",
            "--diff-merges=first-parent",
            "--name-status",
            "--no-renames",
            commit,
        ],
    )?;
    Ok(Json(parse_commit_detail(commit, &output)))
}

#[derive(Deserialize)]
struct GitCommitFileDiffQuery {
    cwd: String,
    commit: String,
    path: String,
}

async fn git_commit_file_diff(
    Query(q): Query<GitCommitFileDiffQuery>,
) -> Result<Json<WsGitDiffPreview>, ApiError> {
    const MAX_CHARS: usize = 180_000;
    let cwd = std::path::Path::new(q.cwd.trim());
    if !cwd.is_absolute() {
        return Err(ApiError::BadRequest("cwd must be absolute".into()));
    }
    let root = run_git(cwd, &["rev-parse", "--show-toplevel"])
        .ok_or_else(|| ApiError::BadRequest("not a Git repository".into()))?;
    let commit = q.commit.trim();
    if !is_valid_commit_hash(commit) {
        return Err(ApiError::BadRequest(
            "commit must be a 7-40 character hex SHA".into(),
        ));
    }
    let rel = validate_git_rel_path(&q.path)?;
    let output = run_git_raw(
        std::path::Path::new(&root),
        &[
            "--no-pager",
            "show",
            "--format=",
            "--diff-merges=first-parent",
            "--patch",
            "--no-ext-diff",
            "--find-renames",
            commit,
            "--",
            rel,
        ],
    )?;
    let (content, truncated) = truncate_chars(output, MAX_CHARS);
    Ok(Json(WsGitDiffPreview {
        path: rel.to_string(),
        bucket: "commit-file".into(),
        content,
        truncated,
    }))
}

// ===== bridge 端 git 辅助(对齐 workspace.rs:211-404,best-effort 降级)=====

fn read_git_summary_best_effort(path: &std::path::Path, commit_limit: usize) -> WsGitSummary {
    // git 不在 → 直接返回 default(is_repo=false),不崩
    if run_git(path, &["--version"]).is_none() {
        return WsGitSummary::default();
    }
    let Some(root) = run_git(path, &["rev-parse", "--show-toplevel"]) else {
        return WsGitSummary::default();
    };
    let branch = run_git(path, &["branch", "--show-current"]).filter(|s| !s.is_empty());
    let short_head = run_git(path, &["rev-parse", "--short", "HEAD"]).filter(|s| !s.is_empty());
    let mut summary = WsGitSummary {
        is_repo: true,
        root: Some(root),
        branch,
        short_head,
        branches: read_git_branches(path),
        commits: read_git_commits(path, commit_limit),
        ..Default::default()
    };
    if let Ok(status) = run_git_raw(
        path,
        &[
            "status",
            "--porcelain=v1",
            "--branch",
            "--untracked-files=all",
            "-z",
        ],
    ) {
        parse_git_status(&status, &mut summary, "");
    }
    // porcelain v1 把 submodule 折叠成单个 M 条目,内部文件不可见。
    // 逐个进 submodule 跑 status,前缀聚合进来 —— 对齐 workspace.rs 的 collect_submodule_changes。
    collect_submodule_changes(path, &mut summary);
    summary
}

fn read_git_branches(path: &std::path::Path) -> Vec<WsGitBranchInfo> {
    let Some(output) = run_git(
        path,
        &[
            "branch",
            "--all",
            "--format=%(refname)%x1f%(refname:short)%x1f%(HEAD)",
        ],
    ) else {
        return Vec::new();
    };
    parse_git_branches(&output)
}

fn parse_git_branches(output: &str) -> Vec<WsGitBranchInfo> {
    let mut branches = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for line in output.lines() {
        let mut parts = line.split('\x1f');
        let Some(refname) = parts.next().map(str::trim).filter(|s| !s.is_empty()) else {
            continue;
        };
        let Some(short) = parts.next().map(str::trim).filter(|s| !s.is_empty()) else {
            continue;
        };
        if refname.starts_with("refs/remotes/") && refname.ends_with("/HEAD") {
            continue;
        }
        if !seen.insert(short.to_string()) {
            continue;
        }
        branches.push(WsGitBranchInfo {
            name: short.to_string(),
            display_name: short.to_string(),
            current: parts.next().map(str::trim) == Some("*"),
            remote: refname.starts_with("refs/remotes/"),
        });
    }
    branches
}

fn read_git_commits(path: &std::path::Path, limit: usize) -> Vec<WsGitCommitInfo> {
    let Some(output) = run_git(
        path,
        &[
            "log",
            "--all",
            "-n",
            &limit.max(1).to_string(),
            "--date=unix",
            "--decorate=full",
            "--format=%H%x1f%h%x1f%an%x1f%ct%x1f%s%x1f%P%x1f%D",
        ],
    ) else {
        return Vec::new();
    };
    parse_git_commits(&output)
}

fn parse_git_commits(output: &str) -> Vec<WsGitCommitInfo> {
    output
        .lines()
        .filter_map(|line| {
            let mut parts = line.splitn(7, '\x1f');
            let hash = parts.next()?.trim();
            let short_hash = parts.next()?.trim();
            let author = parts.next()?.trim();
            let timestamp_secs = parts.next()?.trim().parse().ok()?;
            let subject = parts.next().unwrap_or_default().trim();
            let parents = parse_commit_parents(parts.next().unwrap_or_default());
            let decorations = parse_commit_decorations(parts.next().unwrap_or_default());
            Some(WsGitCommitInfo {
                hash: hash.to_string(),
                short_hash: short_hash.to_string(),
                author: author.to_string(),
                timestamp_secs,
                subject: subject.to_string(),
                parents,
                decorations,
            })
        })
        .collect()
}

fn parse_commit_parents(raw: &str) -> Vec<String> {
    raw.split_whitespace()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .collect()
}

fn parse_commit_decorations(raw: &str) -> Vec<String> {
    let mut labels = Vec::new();
    for part in raw.split(',') {
        let label = part
            .trim()
            .trim_start_matches('(')
            .trim_end_matches(')')
            .trim();
        if label.is_empty() {
            continue;
        }
        if let Some(branch) = label.strip_prefix("HEAD -> ") {
            labels.push("HEAD".to_string());
            if let Some(cleaned) = clean_decoration_label(branch) {
                labels.push(cleaned);
            }
        } else if let Some(cleaned) = clean_decoration_label(label) {
            labels.push(cleaned);
        }
    }
    labels
}

fn clean_decoration_label(label: &str) -> Option<String> {
    let label = label.trim();
    if label.is_empty() {
        return None;
    }
    let cleaned = label
        .strip_prefix("refs/heads/")
        .or_else(|| label.strip_prefix("refs/remotes/"))
        .map(str::to_string)
        .or_else(|| {
            label
                .strip_prefix("tag: refs/tags/")
                .map(|tag| format!("tag: {tag}"))
        })
        .or_else(|| {
            label
                .strip_prefix("refs/tags/")
                .map(|tag| format!("tag: {tag}"))
        })
        .unwrap_or_else(|| label.to_string());
    Some(cleaned)
}

fn parse_commit_detail(commit: &str, output: &str) -> WsGitCommitDetail {
    let (message, files_raw) = output.split_once('\x1e').unwrap_or((output, ""));
    WsGitCommitDetail {
        commit: commit.to_string(),
        message: message.trim().to_string(),
        files: parse_commit_file_changes(files_raw),
    }
}

fn parse_commit_file_changes(raw: &str) -> Vec<WsGitCommitFileChange> {
    raw.lines()
        .filter_map(|line| {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                return None;
            }
            let mut parts = trimmed.split('\t');
            let status = parts.next()?.trim();
            let path = parts.next_back().or_else(|| parts.next())?.trim();
            if status.is_empty() || path.is_empty() {
                return None;
            }
            Some(WsGitCommitFileChange {
                path: path.to_string(),
                status: status.to_string(),
            })
        })
        .collect()
}

/// 枚举已 checkout 的 submodule,在每个子模块内部跑 `git status --porcelain`,
/// 把改动以 `<sub_path>/<inner>` 前缀聚合进 superproject 的 summary。
/// `git submodule status --recursive` 递归覆盖嵌套子模块。
fn collect_submodule_changes(root: &std::path::Path, summary: &mut WsGitSummary) {
    let Some(out) = run_git(root, &["submodule", "status", "--recursive"]) else {
        return;
    };
    for line in out.lines() {
        // 行格式: " <sha> <path> (<desc>)"  /  "-<sha> <path>"(未初始化,跳过)
        if line.starts_with('-') {
            continue;
        }
        let trimmed = line.trim_start();
        let mut parts = trimmed.split_whitespace();
        let _sha = parts.next();
        let Some(sub_path) = parts.next() else {
            continue;
        };
        let sub_abs = root.join(sub_path);
        if !sub_abs.is_dir() {
            continue;
        }
        if let Ok(sub_status) = run_git_raw(
            &sub_abs,
            &[
                "status",
                "--porcelain=v1",
                "--branch",
                "--untracked-files=all",
                "-z",
            ],
        ) {
            parse_git_status(&sub_status, summary, &format!("{sub_path}/"));
        }
    }
}

fn parse_git_status(status: &str, summary: &mut WsGitSummary, prefix: &str) {
    let mut records = status.split('\0');
    while let Some(line) = records.next() {
        if let Some(branch_line) = line.strip_prefix("## ") {
            parse_git_ahead_behind(branch_line, summary);
            continue;
        }
        if line.len() < 4 {
            continue;
        }
        let xy = &line[..2];
        // With -z, paths are literal and renames/copies put the destination first,
        // followed by a separate source-path record.
        let path = line[3..].to_string();
        if xy.contains(['R', 'C']) {
            records.next();
        }
        // submodule 聚合时,prefix = "<sub_path>/" —— 把子模块内部路径前缀成
        // superproject 视角的完整路径,前端点击时才能拿对路径去 diff。
        let path = if prefix.is_empty() {
            path
        } else {
            format!("{prefix}{path}")
        };

        if xy == "??" {
            summary.untracked += 1;
            summary.changes.push(WsGitChange {
                path,
                status: "untracked".into(),
                bucket: "untracked".into(),
            });
            continue;
        }

        let mut chars = xy.chars();
        let x = chars.next().unwrap_or(' ');
        let y = chars.next().unwrap_or(' ');
        if is_conflict(x, y) {
            summary.conflicts += 1;
            summary.changes.push(WsGitChange {
                path,
                status: xy.trim().into(),
                bucket: "conflict".into(),
            });
            continue;
        }
        if x != ' ' {
            summary.staged += 1;
            summary.changes.push(WsGitChange {
                path: path.clone(),
                status: git_status_label(x),
                bucket: "staged".into(),
            });
        }
        if y != ' ' {
            summary.modified += 1;
            summary.changes.push(WsGitChange {
                path,
                status: git_status_label(y),
                bucket: "modified".into(),
            });
        }
    }
}

fn is_conflict(x: char, y: char) -> bool {
    (matches!(x, 'U' | 'A' | 'D') && y == 'U')
        || x == 'U'
        || (matches!(y, 'U' | 'A' | 'D') && x == 'U')
}

fn git_status_label(c: char) -> String {
    match c {
        'A' => "added",
        'D' => "deleted",
        'M' => "modified",
        'R' => "renamed",
        'C' => "copied",
        'T' => "type changed",
        _ => "changed",
    }
    .into()
}

fn parse_git_ahead_behind(branch_line: &str, summary: &mut WsGitSummary) {
    let Some(start) = branch_line.find('[') else {
        return;
    };
    let Some(end) = branch_line[start + 1..].find(']') else {
        return;
    };
    let detail = &branch_line[start + 1..start + 1 + end];
    for part in detail.split(',').map(str::trim) {
        if let Some(n) = part.strip_prefix("ahead ") {
            summary.ahead = n.parse().unwrap_or(0);
        } else if let Some(n) = part.strip_prefix("behind ") {
            summary.behind = n.parse().unwrap_or(0);
        }
    }
}

/// 判断 `rel` 是否落在某个 submodule 内。若是,返回 `(submodule_root, 子模块内相对路径)`;
/// 否则返回 `(root, rel)` 不变。做法:从文件父目录向上找第一个存在的目录,跑
/// `git rev-parse --show-toplevel` —— 子模块内的文件解析出的 toplevel 会不同于
/// superproject root。文件可能已删除,所以向上 walk 到第一个存在的目录再探测。
fn resolve_diff_target(root: &std::path::Path, rel: &str) -> (PathBuf, String) {
    let full = root.join(rel);
    let mut probe = full.parent();
    while let Some(p) = probe {
        if p.is_dir() {
            if let Some(sub_root) = run_git(p, &["rev-parse", "--show-toplevel"]) {
                let sub_root_path = PathBuf::from(&sub_root);
                if sub_root_path != root {
                    if let Ok(inner) = full.strip_prefix(&sub_root_path) {
                        return (sub_root_path, inner.to_string_lossy().into_owned());
                    }
                }
            }
            break;
        }
        probe = p.parent();
    }
    (root.to_path_buf(), rel.to_string())
}

/// shell-out `git -C <path> <args>`,成功返回 trimmed stdout。失败返 None。
fn run_git(path: &std::path::Path, args: &[&str]) -> Option<String> {
    let output = std::process::Command::new("git")
        .hide_console()
        .arg("-C")
        .arg(path)
        .args(args)
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    Some(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

fn run_git_raw(path: &std::path::Path, args: &[&str]) -> Result<String, ApiError> {
    let output = std::process::Command::new("git")
        .hide_console()
        .arg("-C")
        .arg(path)
        .args(args)
        .output()
        .map_err(|e| ApiError::Internal(format!("git failed: {e}")))?;
    if !output.status.success() {
        return Err(ApiError::Internal(
            String::from_utf8_lossy(&output.stderr).trim().to_string(),
        ));
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

fn run_diff_no_index(path: &std::path::Path) -> Result<String, ApiError> {
    let output = std::process::Command::new("git")
        .hide_console()
        .args(["--no-pager", "diff", "--no-index", "--"])
        .arg("/dev/null")
        .arg(path)
        .output()
        .map_err(|e| ApiError::Internal(format!("git diff failed: {e}")))?;
    // Exit 1 can also mean an inaccessible input; do not discard its diagnostic.
    if !output.status.success() && (output.status.code() != Some(1) || !output.stderr.is_empty()) {
        return Err(ApiError::Internal(
            String::from_utf8_lossy(&output.stderr).trim().to_string(),
        ));
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

fn truncate_chars(mut content: String, max_chars: usize) -> (String, bool) {
    if content.chars().count() <= max_chars {
        return (content, false);
    }
    let mut end = 0;
    for (idx, _) in content.char_indices().take(max_chars) {
        end = idx;
    }
    content.truncate(end);
    content.push_str("\n\n... truncated ...\n");
    (content, true)
}

fn validate_git_rel_path(path: &str) -> Result<&str, ApiError> {
    let rel = path.trim();
    if rel.is_empty() || rel.starts_with('/') || rel.contains("..") {
        return Err(ApiError::BadRequest(
            "git path must be a repository-relative path".into(),
        ));
    }
    Ok(rel)
}

fn is_valid_commit_hash(value: &str) -> bool {
    (7..=40).contains(&value.len()) && value.bytes().all(|b| b.is_ascii_hexdigit())
}

async fn ws_upgrade(
    Extension(ctx): Extension<Arc<Ctx>>,
    Extension(pairings): Extension<direct_pairing::DirectPairings>,
    ws: WebSocketUpgrade,
) -> Response {
    ws.on_upgrade(move |socket| async move {
        let _viewer = pairings.connect_viewer();
        ws_session(ctx, socket).await;
    })
}

async fn ws_session(ctx: Arc<Ctx>, mut socket: WebSocket) {
    let mut rx = ctx.bus.subscribe();
    let initial_seq = ctx.bus.latest_seq();
    let mut tracker = kode_protocol::StreamTracker::new(initial_seq);
    let snapshots: Vec<Value> = hosted_sessions::live_unified_snapshots(&ctx);
    let active: Vec<SessionId> = snapshots
        .iter()
        .filter_map(|s| s["local_id"].as_u64())
        .collect();
    let features = [
        "resize",
        "backends",
        "fs.list",
        "fs.preview",
        "git.status",
        "git.diff",
        "sessions.history",
        "pty_bytes",
        "memory",
        kode_protocol::FEATURE_STREAM_HEARTBEAT,
        kode_protocol::FEATURE_STREAM_MISSED,
        kode_protocol::FEATURE_SEQ_HISTORY,
        kode_protocol::FEATURE_PROTOCOL_SCHEMA,
        kode_protocol::FEATURE_CURSOR_LEDGER,
    ];
    let mut hello_meta = kode_protocol::ProtocolHello::new(1)
        .with_server("rust-bridge", env!("CARGO_PKG_VERSION"))
        .with_features(features)
        .with_capabilities([
            kode_protocol::FEATURE_STREAM_HEARTBEAT,
            kode_protocol::FEATURE_STREAM_MISSED,
            kode_protocol::FEATURE_SEQ_HISTORY,
        ])
        .with_event_cursor(initial_seq);
    if let Some(node_id) = ctx.node_hub.lock().upgrade().map(|hub| hub.node_id().to_string()) {
        hello_meta = hello_meta.with_node_id(node_id);
    }
    let mut hello = EventEnvelope::new(
        0,
        kode_protocol::CONNECTION_HELLO_EVENT,
        hello_meta.into_value_with(json!({
            // Legacy aliases retained for older Mobile / desktop clients.
            "protocol_features": features,
            "event_seq": initial_seq,
            "active_sessions": active,
        })),
    );
    hello.seq = Some(initial_seq);
    if !ws_send(&mut socket, &hello).await {
        return;
    }
    let mut heartbeat = tokio::time::interval(Duration::from_secs(15));
    heartbeat.tick().await;
    loop {
        tokio::select! {
            ev = rx.recv() => match ev {
                Ok(mut env) => {
                    if let Some(seq) = env.seq {
                        if !tracker.should_deliver(seq) {
                            continue;
                        }
                    }
                    if matches!(env.r#type.as_str(), "session.created" | "session.updated") {
                        let mut snapshots = [json!({ "local_id": env.session_id, "dto": env.payload })];
                        messaging::project_ctx_sessions(&ctx, &mut snapshots);
                        env.payload = snapshots[0]["dto"].take();
                    }
                    if !ws_send(&mut socket, &env).await {
                        break;
                    }
                }
                Err(broadcast::error::RecvError::Lagged(skipped)) => {
                    let snapshot_seq = ctx.bus.latest_seq();
                    let live_snapshots: Vec<Value> = hosted_sessions::live_unified_snapshots(&ctx);
                    let active: Vec<SessionId> = live_snapshots
                        .iter()
                        .filter_map(|s| s["local_id"].as_u64())
                        .collect();
                    let sessions: Vec<Value> = live_snapshots
                        .into_iter()
                        .map(|mut s| s["dto"].take())
                        .collect();
                    let missed = tracker.on_lagged(
                        skipped,
                        snapshot_seq,
                        "broadcast_lagged",
                        Some(active),
                        Some(json!({ "sessions": sessions })),
                    );
                    let mut env = EventEnvelope::new(
                        0,
                        kode_protocol::STREAM_MISSED_EVENT,
                        serde_json::to_value(missed).unwrap_or_else(|_| json!({})),
                    );
                    env.seq = Some(snapshot_seq);
                    if !ws_send(&mut socket, &env).await {
                        break;
                    }
                }
                Err(broadcast::error::RecvError::Closed) => break,
            },
            _ = heartbeat.tick() => {
                let current_seq = ctx.bus.latest_seq();
                let now = now_ms();
                let payload = tracker.heartbeat(current_seq, now);
                let mut env = EventEnvelope::new(
                    0,
                    kode_protocol::STREAM_HEARTBEAT_EVENT,
                    serde_json::to_value(payload).unwrap_or_else(|_| json!({})),
                );
                env.seq = Some(current_seq);
                if !ws_send(&mut socket, &env).await {
                    break;
                }
            },
            msg = socket.recv() => match msg {
                Some(Ok(Message::Ping(p))) => { let _ = socket.send(Message::Pong(p)).await; }
                Some(Ok(Message::Text(t))) if is_protocol_ping(&t) => {
                    let _ = socket
                        .send(Message::Text(json!({ "type": "pong" }).to_string()))
                        .await;
                }
                Some(Ok(Message::Close(_))) | None => break,
                Some(Err(_)) => break,
                _ => {}
            }
        }
    }
}

fn is_protocol_ping(text: &str) -> bool {
    serde_json::from_str::<Value>(text)
        .ok()
        .and_then(|v| v.get("type").and_then(|t| t.as_str()).map(|t| t == "ping"))
        .unwrap_or(false)
}

async fn ws_send(socket: &mut WebSocket, env: &EventEnvelope) -> bool {
    match serde_json::to_string(env) {
        Ok(s) => socket.send(Message::Text(s)).await.is_ok(),
        Err(_) => false,
    }
}

#[derive(Clone, Serialize)]
struct PendingDto {
    pub title: Option<String>,
    id: String,
    author: String,
    session: Option<String>,
    scope: String,
    created: String,
    confidence: f32,
    tags: Vec<String>,
    kind: String,
    subsystem: Option<String>,
    supersedes: Option<String>,
    superseded_body: Option<String>,
    evidence: Vec<String>,
    contributors: Vec<String>,
    applies_to: Vec<String>,
    ttl_days: Option<u32>,
    related: Vec<String>,
    contradicts: Vec<String>,
    body: String,
    rationale: Option<String>,
    author_energy: f32,
}

async fn memory_list_pending(Extension(ctx): Extension<Arc<Ctx>>) -> Result<Json<Value>, ApiError> {
    let mem = ctx
        .effective_memory()
        .ok_or_else(|| ApiError::Internal("memory vault not available".into()))?;
    let pending = {
        let store = mem.store.lock().await;
        store.list_pending().map_err(|e| ApiError::Internal(e.to_string()))?
            .into_iter().map(|p| {
                let previous = p.meta.supersedes.as_deref().and_then(|id| store.read(id).ok());
                (p, previous.map(|f| f.body))
            }).collect::<Vec<_>>()
    };
    let mut budget = mem.budget.lock().await;
    let out: Vec<_> = pending
        .into_iter()
        .map(|(p, superseded_body)| {
            let energy = budget.current_energy(&p.meta.author);
            PendingDto {
                title: p.meta.title.as_deref().map(kode_memory::store::short_memory_title),
                id: p.meta.id,
                author: p.meta.author,
                session: p.meta.session,
                scope: p.meta.scope,
                created: p.meta.created,
                confidence: p.meta.confidence,
                tags: p.meta.tags,
                kind: p.meta.kind.as_str().to_string(),
                subsystem: p.meta.subsystem,
                supersedes: p.meta.supersedes,
                superseded_body,
                evidence: p.meta.evidence,
                contributors: p.meta.contributors,
                applies_to: p.meta.applies_to,
                ttl_days: p.meta.ttl_days,
                related: p.meta.related,
                contradicts: p.meta.contradicts,
                body: p.body,
                rationale: p.rationale,
                author_energy: energy,
            }
        })
        .collect();
    let items = out.clone();
    Ok(Json(json!({ "pending": out, "items": items })))
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum VerdictDto {
    Approve,
    Reject {
        reason: String,
    },
    Blacklist {
        reason: String,
    },
    EditThenApprove {
        body: Option<String>,
        tags: Option<Vec<String>>,
        scope: Option<String>,
        confidence: Option<f32>,
        #[serde(default)]
        title: Option<String>,
    },
}

impl VerdictDto {
    fn into_verdict(self) -> anyhow::Result<Verdict> {
        Ok(match self {
            VerdictDto::Approve => Verdict::Approve,
            VerdictDto::Reject { reason } => Verdict::Reject { reason },
            VerdictDto::Blacklist { reason } => Verdict::Blacklist { reason },
            VerdictDto::EditThenApprove {
                body,
                tags,
                scope,
                confidence,
                title,
            } => Verdict::EditThenApprove {
                body,
                tags,
                scope: scope.map(|s| kode_memory::Scope::parse(&s)).transpose()?,
                confidence,
                related: None,
                contradicts: None,
                title,
            },
        })
    }
}

#[derive(Deserialize)]
struct RemoteReviewReq {
    verdict: VerdictDto,
}

async fn memory_review(
    Extension(ctx): Extension<Arc<Ctx>>,
    Path(id): Path<String>,
    Json(req): Json<RemoteReviewReq>,
) -> Result<Json<Value>, ApiError> {
    if id.is_empty() || id == "." || id == ".." || id.contains(['/', '\\', ':', '\0']) {
        return Err(ApiError::BadRequest("invalid memory id".into()));
    }
    let mem = ctx
        .effective_memory()
        .ok_or_else(|| ApiError::Internal("memory vault not available".into()))?;
    let verdict = req
        .verdict
        .into_verdict()
        .map_err(|e| ApiError::BadRequest(e.to_string()))?;
    let (outcome, author, trigger_source, approved_fact) = {
        let mut store = mem.store.lock().await;
        let p = store
            .read_pending(&id)
            .map_err(|e| ApiError::NotFound(e.to_string()))?;
        let author = p.meta.author.clone();
        let trigger_source = p.meta.trigger_source.clone();
        let outcome = store
            .review(&id, verdict)
            .map_err(|e| ApiError::Internal(e.to_string()))?;
        (outcome, author, trigger_source, p)
    };
    let energy = {
        let mut budget = mem.budget.lock().await;
        match outcome {
            ReviewOutcome::Approved => {
                let _ = budget.add(&author, kode_memory::budget::approve_refund(trigger_source.as_deref()));
            }
            ReviewOutcome::Rejected => {
                let _ = budget.penalize(&author, PENALTY_REJECT);
            }
            ReviewOutcome::Blacklisted => {
                let _ = budget.penalize(&author, PENALTY_BLACKLIST);
            }
        }
        budget.current_energy(&author)
    };
    let remaining = mem
        .store
        .lock()
        .await
        .count_pending()
        .map_err(|e| ApiError::Internal(e.to_string()))?;
    if matches!(outcome, ReviewOutcome::Approved) {
        let hub = ctx.node_hub.lock().upgrade();
        if let Some(hub) = hub {
            messaging::pa_home::mind::distill_preference(&hub, &approved_fact);
        }
        let root = mem.root.clone();
        let id2 = id.clone();
        tokio::task::spawn_blocking(move || {
            if git_sync::is_enabled(&root) {
                let message = format!("kode-memory: approve {id2}");
                if let Err(error) = git_sync::commit_and_push(&root, &message) {
                    tracing::warn!(%error, "memory git sync failed after approval");
                }
            }
        });
    }
    Ok(Json(json!({
        "outcome": match outcome {
            ReviewOutcome::Approved => "approved",
            ReviewOutcome::Rejected => "rejected",
            ReviewOutcome::Blacklisted => "blacklisted",
        },
        "author_energy": energy,
        "remaining_pending": remaining,
    })))
}

#[derive(Deserialize)]
struct MemorySearchQuery {
    q: String,
    scope: Option<String>,
    top_k: Option<usize>,
}

async fn memory_search(
    Extension(ctx): Extension<Arc<Ctx>>,
    Query(q): Query<MemorySearchQuery>,
) -> Result<Json<Value>, ApiError> {
    let mem = ctx
        .effective_memory()
        .ok_or_else(|| ApiError::Internal("memory vault not available".into()))?;
    let store = mem.store.lock().await;
    let hits = store
        .search_with_opts(&SearchOpts {
            query: &q.q,
            top_k: q.top_k.unwrap_or(20).max(1),
            scope: q.scope.as_deref(),
            kinds: vec![],
            subsystem: None,
            include_deprecated: false,
            current_path: None,
            include_staged: false,
            exclude_pa_mirrors: true,
        })
        .map_err(|e| ApiError::Internal(e.to_string()))?;
    let items = hits.clone();
    Ok(Json(json!({ "hits": hits, "items": items })))
}

#[derive(Deserialize)]
struct MemoryRecentQuery {
    scope: Option<String>,
    /// 回看窗口(小时);默认 30 天。
    since_hours: Option<u64>,
    /// 返回上限;默认 20。
    limit: Option<usize>,
}

/// 空 query 的「最近 fact」列表 —— 给 Browse 面板远端来源默认视图用。
/// 复用 store::list_recent(按 created 倒序),输出 hit 形态与 /search 一致。
async fn memory_recent(
    Extension(ctx): Extension<Arc<Ctx>>,
    Query(q): Query<MemoryRecentQuery>,
) -> Result<Json<Value>, ApiError> {
    let mem = ctx
        .effective_memory()
        .ok_or_else(|| ApiError::Internal("memory vault not available".into()))?;
    let store = mem.store.lock().await;
    let since = q.since_hours.unwrap_or(24 * 30);
    let lim = q.limit.unwrap_or(20).max(1);
    let hits: Vec<_> = store
        .list_recent(q.scope.as_deref(), since)
        .map_err(|e| ApiError::Internal(e.to_string()))?
        .into_iter()
        .take(lim)
        .collect();
    let items = hits.clone();
    Ok(Json(json!({ "hits": hits, "items": items })))
}

pub mod model_discovery;
mod model_switch;
mod permission_switch;
#[cfg(test)]
#[path = "lib_tests.rs"]
mod tests;

async fn fs_edit(
    Json(request): Json<kode_core::workspace_files::FileEdit>,
) -> Result<Json<Vec<String>>, ApiError> {
    tokio::task::spawn_blocking(move || kode_core::workspace_files::edit(request))
        .await
        .map_err(|e| ApiError::BadRequest(e.to_string()))?
        .map(Json)
        .map_err(ApiError::BadRequest)
}
