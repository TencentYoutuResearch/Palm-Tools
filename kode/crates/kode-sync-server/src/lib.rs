//! Centralized kode session mirror and online command router.
//!
//! The desktop is the only executor. It opens one outbound WebSocket, mirrors
//! session metadata/events after a mobile binding exists, and receives short-
//! lived commands. Mobile clients never connect to a desktop LAN address.

use std::{
    collections::HashMap,
    net::SocketAddr,
    path::PathBuf,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        Path, Query,
    },
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{delete, get, patch, post},
    Json, Router,
};
use base64::Engine;
use futures_util::{SinkExt, StreamExt};
use kode_protocol::{
    MissedPayload, ProtocolHello, StreamTracker, CONNECTION_HELLO_EVENT, FEATURE_PROTOCOL_SCHEMA,
    FEATURE_SEQ_HISTORY,
    FEATURE_STREAM_HEARTBEAT, FEATURE_STREAM_MISSED,
};
pub use kode_relay_protocol::CloudEnvelope;
use kode_relay_protocol::AgentEnvelope;
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::sync::{broadcast, mpsc};
use tower_http::trace::TraceLayer;
use uuid::Uuid;

mod mobile_setup;

pub async fn run_from_env() -> anyhow::Result<()> {
    let (bind, database, url) = resolve_config(None, None, None)?;
    run_server(bind, database, url).await
}

pub fn resolve_config(
    bind: Option<SocketAddr>,
    database: Option<PathBuf>,
    public_url: Option<String>,
) -> anyhow::Result<(SocketAddr, PathBuf, String)> {
    let bind = match bind {
        Some(bind) => bind,
        None => std::env::var("KODE_SYNC_BIND")
            .unwrap_or_else(|_| "0.0.0.0:8787".into())
            .parse()?,
    };
    let database = database
        .or_else(|| std::env::var_os("KODE_SYNC_DATABASE").map(PathBuf::from))
        .unwrap_or_else(|| "/data/kode-sync.db".into());
    let url = public_url
        .or_else(|| std::env::var("KODE_SYNC_PUBLIC_URL").ok())
        .unwrap_or_else(|| format!("http://127.0.0.1:{}", bind.port()));
    Ok((bind, database, url))
}

pub async fn run_server(
    bind: SocketAddr,
    database_path: PathBuf,
    public_url: String,
) -> anyhow::Result<()> {
    let _ = tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| {
                tracing_subscriber::EnvFilter::new("info,kode_sync_server=debug")
            }),
        )
        .try_init();

    let state = ServerState::open(ServerConfig {
        database_path,
        public_url,
    })?;
    let listener = tokio::net::TcpListener::bind(bind).await?;
    tracing::info!(%bind, "kode sync server listening");
    axum::serve(listener, build_router(state))
        .with_graceful_shutdown(shutdown_signal())
        .await?;
    Ok(())
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut signal) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            signal.recv().await;
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
}

const PAIRING_TTL_MS: u64 = 2 * 60 * 1000;
const COMMAND_TTL_MS: u64 = 30 * 1000;
const MONITOR_TARGET_TTL_MS: u64 = 30 * 1000;
const MAX_TEXT_BYTES: usize = 64 * 1024;
const DEFAULT_SCOPES: [&str; 4] = [
    "sessions.read",
    "sessions.content.read",
    "sessions.send",
    "workers.monitor",
];
const WORKER_HEADER: &str = "x-kode-worker-id";
const MOBILE_HEARTBEAT_MS: u64 = 15_000;

#[derive(Debug, Clone)]
pub struct ServerConfig {
    pub database_path: PathBuf,
    pub public_url: String,
}

#[derive(Clone)]
pub struct ServerState {
    inner: Arc<Inner>,
}

struct Inner {
    db: parking_lot::Mutex<Connection>,
    public_url: String,
    allow_shared_inventory: parking_lot::Mutex<bool>,
    mirror_all_workers: bool,
    agents: parking_lot::Mutex<HashMap<String, AgentConnection>>,
    monitor_targets: parking_lot::Mutex<HashMap<String, u64>>,
    setup_pending: parking_lot::Mutex<mobile_setup::Pending>,
    mobile_buses: parking_lot::Mutex<HashMap<String, broadcast::Sender<CloudEnvelope>>>,
    /// Per-worker semantic sequence for the mobile event stream. Each mobile
    /// bus has its own monotonic cursor, so one worker's traffic never advances
    /// another worker's `event_cursor`.
    mobile_seqs: parking_lot::Mutex<HashMap<String, Arc<AtomicU64>>>,
    /// `stream.heartbeat` cadence; overridable in tests without changing the
    /// production 15s default.
    mobile_heartbeat_ms: AtomicU64,
}

#[derive(Clone)]
struct AgentConnection {
    connection_id: String,
    tx: mpsc::UnboundedSender<ServerFrame>,
    kode_version: Option<String>,
    os: Option<String>,
    arch: Option<String>,
    capabilities: Vec<String>,
    sync_enabled: bool,
    /// Declared `peer.link.v1` support; cleared when the socket closes.
    peer_link: bool,
    /// Messaging node id announced by the device's link hello.
    messaging_node_id: Option<String>,
    /// Token bucket for opaque device-to-device forwarding.
    peer_rate: PeerRate,
}

/// Per-device forwarding quota. Opaque frames are never inspected, so this is
/// the only backstop against one device flooding another.
#[derive(Clone, Default)]
struct PeerRate {
    window_start_ms: u64,
    frames: u32,
    bytes: usize,
}

impl PeerRate {
    fn allow(&mut self, now: u64, bytes: usize) -> bool {
        if now.saturating_sub(self.window_start_ms) >= 1000 {
            self.window_start_ms = now;
            self.frames = 0;
            self.bytes = 0;
        }
        self.frames = self.frames.saturating_add(1);
        self.bytes = self.bytes.saturating_add(bytes);
        self.frames <= kode_relay_protocol::PEER_FRAME_RATE
            && self.bytes <= kode_relay_protocol::PEER_FRAME_BYTES_RATE
    }
}

/// Local helper: the shared `CloudEnvelope::new` takes an explicit timestamp
/// while this crate always uses "now". Publishing assigns the worker-local
/// `seq`; see [`ServerState::current_seq`].
fn cloud_event(session_id: i64, kind: impl Into<String>, payload: Value) -> CloudEnvelope {
    CloudEnvelope::new(session_id, kind, payload, now_ms())
}

#[derive(Debug)]
enum ApiError {
    BadRequest(String),
    Unauthorized,
    Forbidden(String),
    NotFound(String),
    Conflict(String),
    Internal(String),
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let (status, error, detail) = match self {
            Self::BadRequest(v) => (StatusCode::BAD_REQUEST, "bad_request", v),
            Self::Unauthorized => (
                StatusCode::UNAUTHORIZED,
                "unauthorized",
                "invalid token".into(),
            ),
            Self::Forbidden(v) => (StatusCode::FORBIDDEN, "forbidden", v),
            Self::NotFound(v) => (StatusCode::NOT_FOUND, "not_found", v),
            Self::Conflict(v) => (StatusCode::CONFLICT, "conflict", v),
            Self::Internal(v) => (StatusCode::INTERNAL_SERVER_ERROR, "internal", v),
        };
        (status, Json(json!({ "error": error, "detail": detail }))).into_response()
    }
}

impl From<rusqlite::Error> for ApiError {
    fn from(value: rusqlite::Error) -> Self {
        tracing::error!(error = %value, "database operation failed");
        Self::Internal("database operation failed".into())
    }
}

impl ServerState {
    pub fn open(config: ServerConfig) -> anyhow::Result<Self> {
        if let Some(parent) = config.database_path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let db = Connection::open(&config.database_path)?;
        db.busy_timeout(Duration::from_secs(5))?;
        db.execute_batch(
            "PRAGMA journal_mode=WAL;
             PRAGMA foreign_keys=ON;
             CREATE TABLE IF NOT EXISTS devices(
               id TEXT PRIMARY KEY,
               installation_id TEXT NOT NULL UNIQUE,
               name TEXT NOT NULL,
               hostname TEXT,
               display_name TEXT,
               token_hash TEXT NOT NULL,
               created_at INTEGER NOT NULL,
               last_seen_at INTEGER NOT NULL,
               revoked_at INTEGER
             );
             CREATE TABLE IF NOT EXISTS pairings(
               id TEXT PRIMARY KEY,
               device_id TEXT NOT NULL REFERENCES devices(id),
               secret_hash TEXT NOT NULL,
               expires_at INTEGER NOT NULL,
               claimed_at INTEGER
             );
             CREATE TABLE IF NOT EXISTS bindings(
               id TEXT PRIMARY KEY,
               device_id TEXT NOT NULL REFERENCES devices(id),
               mobile_name TEXT NOT NULL,
               token_hash TEXT NOT NULL UNIQUE,
               scopes_json TEXT NOT NULL,
               created_at INTEGER NOT NULL,
               revoked_at INTEGER
             );
             CREATE TABLE IF NOT EXISTS sessions(
               id INTEGER PRIMARY KEY AUTOINCREMENT,
               device_id TEXT NOT NULL REFERENCES devices(id),
               boot_id TEXT NOT NULL,
               local_id INTEGER NOT NULL,
               dto_json TEXT NOT NULL,
               updated_at INTEGER NOT NULL,
               UNIQUE(device_id, boot_id, local_id)
             );
             CREATE INDEX IF NOT EXISTS sessions_device_updated
               ON sessions(device_id, updated_at DESC);
             CREATE TABLE IF NOT EXISTS events(
               id INTEGER PRIMARY KEY AUTOINCREMENT,
               device_id TEXT NOT NULL REFERENCES devices(id),
               cloud_session_id INTEGER NOT NULL REFERENCES sessions(id),
               event_key TEXT NOT NULL UNIQUE,
               ts INTEGER NOT NULL,
               kind TEXT NOT NULL,
               history_only INTEGER NOT NULL DEFAULT 0,
               envelope_json TEXT NOT NULL
             );
             CREATE INDEX IF NOT EXISTS events_session_ts
               ON events(cloud_session_id, ts, id);
             CREATE TABLE IF NOT EXISTS commands(
               id TEXT PRIMARY KEY,
               binding_id TEXT NOT NULL REFERENCES bindings(id),
               device_id TEXT NOT NULL REFERENCES devices(id),
               cloud_session_id INTEGER NOT NULL REFERENCES sessions(id),
               local_session_id INTEGER NOT NULL,
               idempotency_key TEXT NOT NULL,
               kind TEXT NOT NULL,
               payload_json TEXT NOT NULL,
               status TEXT NOT NULL,
               created_at INTEGER NOT NULL,
               expires_at INTEGER NOT NULL,
               updated_at INTEGER NOT NULL,
               error TEXT,
               UNIQUE(binding_id, idempotency_key)
             );",
        )?;
        ensure_worker_profile_columns(&db)?;
        if !db.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('events') WHERE name='history_only')",
            [],
            |row| row.get::<_, bool>(0),
        )? {
            db.execute_batch("ALTER TABLE events ADD COLUMN history_only INTEGER NOT NULL DEFAULT 0")?;
        }
        db.execute_batch(mobile_setup::SCHEMA)?;
        Ok(Self {
            inner: Arc::new(Inner {
                db: parking_lot::Mutex::new(db),
                public_url: normalize_server_url(&config.public_url)?,
                allow_shared_inventory: parking_lot::Mutex::new(
                    std::env::var("KODE_SYNC_ALLOW_SHARED_INVENTORY")
                        .ok()
                        .is_some_and(|value| value == "1"),
                ),
                mirror_all_workers: std::env::var("KODE_SYNC_MIRROR_ALL_WORKERS")
                    .ok()
                    .is_some_and(|value| value == "1"),
                agents: parking_lot::Mutex::new(HashMap::new()),
                monitor_targets: parking_lot::Mutex::new(HashMap::new()),
                setup_pending: parking_lot::Mutex::new(HashMap::new()),
                mobile_buses: parking_lot::Mutex::new(HashMap::new()),
                mobile_seqs: parking_lot::Mutex::new(HashMap::new()),
                mobile_heartbeat_ms: AtomicU64::new(
                    std::env::var("KODE_SYNC_HEARTBEAT_MS")
                        .ok()
                        .and_then(|raw| raw.parse::<u64>().ok())
                        .filter(|ms| *ms > 0)
                        .unwrap_or(MOBILE_HEARTBEAT_MS),
                ),
            }),
        })
    }

    fn mobile_bus(&self, device_id: &str) -> broadcast::Sender<CloudEnvelope> {
        let _ = self.seq_counter(device_id);
        let mut buses = self.inner.mobile_buses.lock();
        buses
            .entry(device_id.to_string())
            .or_insert_with(|| broadcast::channel(512).0)
            .clone()
    }

    fn seq_counter(&self, device_id: &str) -> Arc<AtomicU64> {
        let mut seqs = self.inner.mobile_seqs.lock();
        seqs.entry(device_id.to_string())
            .or_insert_with(|| Arc::new(AtomicU64::new(0)))
            .clone()
    }

    /// Allocates the next semantic sequence for one worker's mobile bus.
    fn current_seq(&self, device_id: &str) -> u64 {
        self.seq_counter(device_id).fetch_add(1, Ordering::Relaxed) + 1
    }

    /// Latest published sequence (the `connection.hello` event cursor).
    fn latest_seq(&self, device_id: &str) -> u64 {
        self.seq_counter(device_id).load(Ordering::Relaxed)
    }

    fn publish(&self, device_id: &str, mut env: CloudEnvelope) {
        env.seq = Some(self.current_seq(device_id));
        let _ = self.mobile_bus(device_id).send(env);
    }

    fn publish_all_mobile(&self, env: CloudEnvelope) {
        for (device_id, bus) in self.inner.mobile_buses.lock().iter() {
            let mut per_device = env.clone();
            per_device.seq = Some(self.current_seq(device_id));
            let _ = bus.send(per_device);
        }
    }

    fn binding_count(&self, device_id: &str) -> Result<u64, ApiError> {
        let db = self.inner.db.lock();
        let count = db.query_row(
            "SELECT COUNT(*) FROM bindings
             WHERE device_id=?1 AND revoked_at IS NULL
               AND id NOT LIKE 'desktop-monitor-%'",
            [device_id],
            |row| row.get::<_, i64>(0),
        )?;
        Ok(count.max(0) as u64)
    }

    fn sync_enabled(&self, device_id: &str) -> Result<bool, ApiError> {
        let monitor_active = {
            let now = now_ms();
            let mut targets = self.inner.monitor_targets.lock();
            targets.retain(|_, seen| now.saturating_sub(*seen) < MONITOR_TARGET_TTL_MS);
            targets.contains_key(device_id)
        };
        Ok(self.inner.mirror_all_workers || monitor_active || self.binding_count(device_id)? > 0)
    }

    fn refresh_monitor_target(&self, worker_id: &str) -> Result<(), ApiError> {
        self.inner
            .monitor_targets
            .lock()
            .insert(worker_id.to_string(), now_ms());
        self.notify_agent_sync_state(worker_id)
    }

    fn notify_agent_sync_state(&self, device_id: &str) -> Result<(), ApiError> {
        let enabled = self.sync_enabled(device_id)?;
        let binding_count = self.binding_count(device_id)?;
        let tx = {
            let mut agents = self.inner.agents.lock();
            let Some(agent) = agents.get_mut(device_id) else {
                return Ok(());
            };
            if agent.sync_enabled == enabled {
                return Ok(());
            }
            agent.sync_enabled = enabled;
            agent.tx.clone()
        };
        let _ = tx.send(ServerFrame::BindingChanged {
            sync_enabled: enabled,
            binding_count,
        });
        Ok(())
    }

    fn device_authorized(&self, device_id: &str, token: &str) -> Result<bool, ApiError> {
        let db = self.inner.db.lock();
        let expected = db
            .query_row(
                "SELECT token_hash FROM devices WHERE id=?1 AND revoked_at IS NULL",
                [device_id],
                |row| row.get::<_, String>(0),
            )
            .optional()?;
        Ok(expected.is_some_and(|v| constant_eq(&v, &token_hash(token))))
    }

    fn mobile_auth(&self, token: &str, required_scope: &str) -> Result<BindingAuth, ApiError> {
        let hash = token_hash(token);
        let db = self.inner.db.lock();
        let row = db
            .query_row(
                "SELECT id, device_id, scopes_json FROM bindings
                 WHERE token_hash=?1 AND revoked_at IS NULL",
                [hash],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                    ))
                },
            )
            .optional()?;
        let Some((binding_id, device_id, scopes_json)) = row else {
            return Err(ApiError::Unauthorized);
        };
        let scopes: Vec<String> = serde_json::from_str(&scopes_json)
            .map_err(|_| ApiError::Internal("invalid binding scopes".into()))?;
        if !scopes.iter().any(|scope| scope == required_scope) {
            return Err(ApiError::Forbidden(format!(
                "missing scope {required_scope}"
            )));
        }
        Ok(BindingAuth {
            binding_id,
            device_id,
            scopes,
        })
    }
}

fn ensure_worker_profile_columns(db: &Connection) -> rusqlite::Result<()> {
    let mut statement = db.prepare("PRAGMA table_info(devices)")?;
    let columns = statement
        .query_map([], |row| row.get::<_, String>(1))?
        .collect::<Result<Vec<_>, _>>()?;
    if !columns.iter().any(|column| column == "hostname") {
        db.execute_batch("ALTER TABLE devices ADD COLUMN hostname TEXT")?;
    }
    if !columns.iter().any(|column| column == "display_name") {
        db.execute_batch("ALTER TABLE devices ADD COLUMN display_name TEXT")?;
    }
    Ok(())
}

pub fn build_router(state: ServerState) -> Router {
    Router::new()
        .route("/healthz", get(healthz))
        // DevCloud/AIO reserves the generic /healthz path and may answer it
        // itself. Keep a namespaced alias so deployment verification can prove
        // that the public ingress reaches this exact sync-server process.
        .route("/api/v1/healthz", get(healthz))
        .route("/api/v1/devices/register", post(register_device))
        .route(
            "/api/v1/devices/:id/monitor-binding",
            post(create_monitor_binding),
        )
        .route("/api/v1/devices/:id/pairings", post(create_pairing))
        .route("/api/v1/pairings/:id/claim", post(claim_pairing))
        .route("/api/v1/workers", get(list_workers))
        .route(
            "/api/v1/workers/:worker_id",
            patch(update_worker_profile).delete(remove_worker),
        )
        .route(
            "/api/v1/workers/:worker_id/inventory",
            get(get_worker_inventory),
        )
        .route(
            "/api/v1/workers/:worker_id/sessions",
            get(list_worker_sessions),
        )
        .route("/api/v1/agent/ws", get(agent_ws_upgrade))
        .route("/api/v1/bindings/current", delete(revoke_current_binding))
        .route(
            "/api/v1/sessions",
            get(list_sessions).post(mobile_setup::create).put(mobile_setup::create),
        )
        .route("/api/v1/backends", get(mobile_setup::backends))
        .route("/api/v1/backends/:key/models", get(mobile_setup::models))
        .route("/api/v1/fs/list", get(mobile_setup::directories))
        .route("/api/v1/memory/pending", get(mobile_setup::memory_pending))
        .route("/api/v1/memory/pending/:id/review", post(mobile_setup::memory_review))
        .route("/api/v1/memory/search", get(mobile_setup::memory_search))
        .route("/api/v1/memory/recent", get(mobile_setup::memory_recent))
        .route(kode_relay_protocol::BOT_ROSTER_PATH, get(mobile_setup::bot_roster))
        .route(
            "/api/v1/messaging/workbench/watches",
            get(mobile_setup::bot_watches),
        )
        .route(
            "/api/v1/messaging/workbench/bot-tasks",
            get(mobile_setup::bot_tasks_list).post(mobile_setup::bot_tasks_change),
        )
        .route(
            "/api/v1/messaging/sessions/:id/cursor",
            get(mobile_setup::session_cursor_get).post(mobile_setup::session_cursor_advance),
        )
        .route("/api/v1/sessions/:id/file-preview", get(mobile_setup::file_preview))
        .route("/api/v1/sessions/:id/media", get(mobile_setup::media))
        .route("/api/v1/sessions/:id/fs-download", get(mobile_setup::media))
        .route("/api/v1/sessions/:id/fs-archive", get(mobile_setup::media))
        .route("/api/v1/sessions/:id/fs-stat", get(mobile_setup::file_preview))
        .route("/api/v1/sessions/:id/fs-list", get(mobile_setup::file_preview))
        .route("/api/v1/images/:id", get(mobile_setup::image))
        .route(
            "/api/v1/attachments",
            post(mobile_setup::attachment).layer(axum::extract::DefaultBodyLimit::max(
                mobile_setup::MAX_ATTACHMENT_REQUEST_BYTES,
            )),
        )
        .route(
            "/api/v1/sessions/:id",
            get(get_session).delete(delete_session).patch(rename_session),
        )
        .route("/api/v1/sessions/:id/history", get(get_history))
        .route("/api/v1/sessions/:id/input", post(post_input))
        .route(
            "/api/v1/sessions/:id/queue/:item_id",
            axum::routing::patch(patch_queue_item).delete(delete_queue_item),
        )
        .route("/api/v1/sessions/:id/queue/:item_id/steer", post(post_queue_steer))
        .route("/api/v1/sessions/:id/interrupt", post(post_interrupt))
        .route("/api/v1/sessions/:id/answer", post(post_answer))
        .route(
            "/api/v1/sessions/:id/plan_response",
            post(post_plan_response),
        )
        .route("/api/v1/sessions/:id/mode", post(post_mode))
        .route("/api/v1/sessions/:id/model", post(post_model))
        .route("/ws", get(mobile_ws_upgrade))
        .layer(TraceLayer::new_for_http())
        .with_state(state)
}

async fn healthz() -> Json<Value> {
    Json(json!({
        "status": "ok",
        "version": env!("CARGO_PKG_VERSION"),
        "deployment_id": std::env::var("KODE_SYNC_DEPLOYMENT_ID").ok(),
    }))
}

#[derive(Deserialize)]
struct RegisterDeviceReq {
    installation_id: String,
    name: String,
    #[serde(default)]
    hostname: Option<String>,
    device_token: Option<String>,
}

#[derive(Serialize)]
struct RegisterDeviceResp {
    device_id: String,
    device_token: String,
}

async fn register_device(
    axum::extract::State(state): axum::extract::State<ServerState>,
    Json(req): Json<RegisterDeviceReq>,
) -> Result<Json<RegisterDeviceResp>, ApiError> {
    let name = valid_worker_name(&req.name, "name")?;
    let hostname = req
        .hostname
        .as_deref()
        .map(|value| valid_worker_name(value, "hostname"))
        .transpose()?;
    if req.installation_id.trim().is_empty() {
        return Err(ApiError::BadRequest("installation_id is required".into()));
    }
    let db = state.inner.db.lock();
    let existing = db
        .query_row(
            "SELECT id, token_hash FROM devices WHERE installation_id=?1 AND revoked_at IS NULL",
            [req.installation_id.trim()],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        )
        .optional()?;
    if let Some((device_id, expected)) = existing {
        let Some(provided) = req.device_token else {
            return Err(ApiError::Unauthorized);
        };
        if !constant_eq(&expected, &token_hash(&provided)) {
            return Err(ApiError::Unauthorized);
        }
        db.execute(
            "UPDATE devices SET name=?1, hostname=COALESCE(?2, hostname), last_seen_at=?3 WHERE id=?4",
            params![name, hostname, now_ms() as i64, device_id],
        )?;
        return Ok(Json(RegisterDeviceResp {
            device_id,
            device_token: provided,
        }));
    }
    let revoked = db
        .query_row(
            "SELECT token_hash FROM devices
             WHERE installation_id=?1 AND revoked_at IS NOT NULL
             ORDER BY revoked_at DESC LIMIT 1",
            [req.installation_id.trim()],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    if revoked.is_some_and(|expected| {
        req.device_token
            .as_deref()
            .is_some_and(|provided| constant_eq(&expected, &token_hash(provided)))
    }) {
        return Err(ApiError::Forbidden(
            "Worker registration was removed; reset its cloud-sync configuration to pair again"
                .into(),
        ));
    }
    let device_id = format!("dev_{}", Uuid::new_v4().simple());
    let device_token = random_token("kdev");
    db.execute(
        "INSERT INTO devices(id, installation_id, name, hostname, token_hash, created_at, last_seen_at)
         VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?6)",
        params![
            device_id,
            req.installation_id.trim(),
            name,
            hostname,
            token_hash(&device_token),
            now_ms() as i64
        ],
    )?;
    Ok(Json(RegisterDeviceResp {
        device_id,
        device_token,
    }))
}

#[derive(Serialize)]
struct MonitorBindingResp {
    access_token: String,
}

/// Creates a desktop-owned monitor binding. It is intentionally excluded from
/// the mobile binding count so desktop-to-desktop inspection does not turn on
/// continuous session mirroring.
async fn create_monitor_binding(
    axum::extract::State(state): axum::extract::State<ServerState>,
    Path(device_id): Path<String>,
    headers: HeaderMap,
) -> Result<Json<MonitorBindingResp>, ApiError> {
    let token = bearer(&headers).ok_or(ApiError::Unauthorized)?;
    if !state.device_authorized(&device_id, &token)? {
        return Err(ApiError::Unauthorized);
    }
    let access_token = random_token("kmob");
    let scopes: Vec<String> = DEFAULT_SCOPES.iter().map(|v| (*v).to_string()).collect();
    let scopes_json = serde_json::to_string(&scopes)
        .map_err(|_| ApiError::Internal("scope serialization failed".into()))?;
    let binding_id = format!("desktop-monitor-{}", Uuid::new_v4().simple());
    state.inner.db.lock().execute(
        "INSERT INTO bindings(id, device_id, mobile_name, token_hash, scopes_json, created_at)
         VALUES(?1, ?2, 'Kode Desktop Monitor', ?3, ?4, ?5)",
        params![
            binding_id,
            device_id,
            token_hash(&access_token),
            scopes_json,
            now_ms() as i64
        ],
    )?;
    Ok(Json(MonitorBindingResp { access_token }))
}

fn valid_worker_name(value: &str, field: &str) -> Result<String, ApiError> {
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed.len() > 128 || trimmed.chars().any(char::is_control) {
        return Err(ApiError::BadRequest(format!(
            "{field} must be 1-128 visible characters"
        )));
    }
    Ok(trimmed.to_string())
}

#[derive(Deserialize)]
struct UpdateWorkerProfileReq {
    display_name: String,
}

async fn update_worker_profile(
    axum::extract::State(state): axum::extract::State<ServerState>,
    Path(worker_id): Path<String>,
    headers: HeaderMap,
    Json(req): Json<UpdateWorkerProfileReq>,
) -> Result<Json<Value>, ApiError> {
    let viewer_id = worker_viewer_from_headers(&state, &headers, "sessions.read")?;
    if viewer_id != worker_id && !*state.inner.allow_shared_inventory.lock() {
        return Err(ApiError::NotFound(format!("Worker {worker_id}")));
    }
    let display_name = valid_worker_name(&req.display_name, "display_name")?;
    let changed = state.inner.db.lock().execute(
        "UPDATE devices SET display_name=?1 WHERE id=?2 AND revoked_at IS NULL",
        params![display_name, worker_id],
    )?;
    if changed == 0 {
        return Err(ApiError::NotFound(format!("Worker {worker_id}")));
    }
    Ok(Json(json!({
        "worker_id": worker_id,
        "name": display_name,
        "display_name": display_name,
    })))
}

fn worker_removal_allowed(
    state: &ServerState,
    headers: &HeaderMap,
    target_worker_id: &str,
) -> Result<(), ApiError> {
    let token = bearer(headers).ok_or(ApiError::Unauthorized)?;
    if let Ok(auth) = state.mobile_auth(&token, "sessions.read") {
        if target_worker_id == auth.device_id
            || auth.scopes.iter().any(|item| item == "workers.monitor")
        {
            return Ok(());
        }
        return Err(ApiError::Forbidden(
            "binding does not grant workers.monitor".into(),
        ));
    }
    let exists = state
        .inner
        .db
        .lock()
        .query_row(
            "SELECT 1 FROM devices WHERE token_hash=?1 AND revoked_at IS NULL",
            [token_hash(&token)],
            |_| Ok(()),
        )
        .optional()?
        .is_some();
    if exists {
        Ok(())
    } else {
        Err(ApiError::Unauthorized)
    }
}

async fn remove_worker(
    axum::extract::State(state): axum::extract::State<ServerState>,
    Path(worker_id): Path<String>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    if worker_id.is_empty() || worker_id.len() > 200 {
        return Err(ApiError::BadRequest("invalid Worker id".into()));
    }
    worker_removal_allowed(&state, &headers, &worker_id)?;

    let agents = state.inner.agents.lock();
    if agents.contains_key(&worker_id) {
        return Err(ApiError::Conflict(
            "Worker is online; stop it before removing the registration".into(),
        ));
    }

    let (session_ids, binding_ids) = {
        let mut db = state.inner.db.lock();
        let tx = db.transaction()?;
        let exists = tx
            .query_row(
                "SELECT 1 FROM devices WHERE id=?1 AND revoked_at IS NULL",
                [&worker_id],
                |_| Ok(()),
            )
            .optional()?
            .is_some();
        if !exists {
            return Err(ApiError::NotFound(format!("Worker {worker_id}")));
        }
        let session_ids = tx
            .prepare(
                "SELECT id FROM sessions
                 WHERE device_id=?1
                   AND COALESCE(json_extract(dto_json, '$.status'), 'starting')<>'exited'",
            )?
            .query_map([&worker_id], |row| row.get::<_, i64>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        let binding_ids = tx
            .prepare(
                "SELECT id FROM bindings
                 WHERE device_id=?1 AND revoked_at IS NULL",
            )?
            .query_map([&worker_id], |row| row.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        let removed_at = now_ms() as i64;
        tx.execute(
            "UPDATE sessions
             SET dto_json=json_set(dto_json, '$.status', 'exited'), updated_at=?1
             WHERE device_id=?2
               AND COALESCE(json_extract(dto_json, '$.status'), 'starting')<>'exited'",
            params![removed_at, worker_id],
        )?;
        tx.execute(
            "UPDATE bindings SET revoked_at=?1
             WHERE device_id=?2 AND revoked_at IS NULL",
            params![removed_at, worker_id],
        )?;
        tx.execute(
            "UPDATE devices SET revoked_at=?1
             WHERE id=?2 AND revoked_at IS NULL",
            params![removed_at, worker_id],
        )?;
        tx.commit()?;
        (session_ids, binding_ids)
    };
    drop(agents);

    for session_id in &session_ids {
        state.publish(
            &worker_id,
            cloud_event(
                *session_id,
                "session.exited",
                json!({"reason":"worker_removed"}),
            ),
        );
    }
    for binding_id in &binding_ids {
        state.publish(
            &worker_id,
            cloud_event(
                0,
                "binding.revoked",
                json!({"binding_id":binding_id}),
            ),
        );
    }
    state.publish(
        &worker_id,
        cloud_event(
            0,
            "worker.removed",
            json!({"worker_id":worker_id,"reason":"removed"}),
        ),
    );
    Ok(Json(json!({
        "worker_id": worker_id,
        "removed": true,
        "sessions_exited": session_ids.len(),
        "bindings_revoked": binding_ids.len(),
    })))
}

/// Resolve either a monitor binding or a Worker's own device bearer to the
/// Worker it may inspect. Worker list uses a read scope; inventory still
/// requires the selected Worker id to equal this identity.
fn worker_viewer_from_headers(
    state: &ServerState,
    headers: &HeaderMap,
    scope: &str,
) -> Result<String, ApiError> {
    let token = bearer(headers).ok_or(ApiError::Unauthorized)?;
    match state.mobile_auth(&token, scope) {
        Ok(auth) => Ok(auth.device_id),
        Err(ApiError::Unauthorized) => {
            let db = state.inner.db.lock();
            db.query_row(
                "SELECT id FROM devices WHERE token_hash=?1 AND revoked_at IS NULL",
                [token_hash(&token)],
                |row| row.get::<_, String>(0),
            )
            .optional()?
            .ok_or(ApiError::Unauthorized)
        }
        Err(error) => Err(error),
    }
}

fn touch_worker(state: &ServerState, device_id: &str) -> Result<(), ApiError> {
    state.inner.db.lock().execute(
        "UPDATE devices SET last_seen_at=?1 WHERE id=?2 AND revoked_at IS NULL",
        params![now_ms() as i64, device_id],
    )?;
    Ok(())
}

async fn list_workers(
    axum::extract::State(state): axum::extract::State<ServerState>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    let viewer_id = worker_viewer_from_headers(&state, &headers, "sessions.read")?;
    let rows = {
        let db = state.inner.db.lock();
        let mut stmt = db.prepare(
            "SELECT id,name,hostname,display_name,last_seen_at
             FROM devices WHERE revoked_at IS NULL
             ORDER BY COALESCE(NULLIF(display_name,''),NULLIF(hostname,''),name),id",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, Option<String>>(2)?,
                row.get::<_, Option<String>>(3)?,
                row.get::<_, i64>(4)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
        rows
    };
    let agents = state.inner.agents.lock();
    let workers = rows
        .into_iter()
        .map(|(worker_id, legacy_name, hostname, display_name, last_seen_at)| {
            let agent = agents.get(&worker_id);
            let display_name = display_name
                .filter(|value| !value.trim().is_empty())
                .or_else(|| hostname.clone())
                .unwrap_or(legacy_name);
            json!({
                "worker_id": worker_id,
                "name": display_name,
                "display_name": display_name,
                "hostname": hostname,
                "online": agent.is_some(),
                "last_seen_at": last_seen_at,
                "kode_version": agent.and_then(|value| value.kode_version.clone()),
                "os": agent.and_then(|value| value.os.clone()),
                "arch": agent.and_then(|value| value.arch.clone()),
                "inventory_capable": agent.is_some_and(|value| {
                    value.capabilities.iter().any(|item| item == "inventory.v1")
                }),
                "bound": worker_id == viewer_id,
            })
        })
        .collect::<Vec<_>>();
    Ok(Json(json!({ "workers": workers })))
}

async fn get_worker_inventory(
    axum::extract::State(state): axum::extract::State<ServerState>,
    Path(worker_id): Path<String>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let viewer_id = worker_viewer_from_headers(&state, &headers, "sessions.content.read")?;
    if viewer_id != worker_id && !*state.inner.allow_shared_inventory.lock() {
        return Err(ApiError::NotFound(format!("worker {worker_id}")));
    }
    let agent = state
        .inner
        .agents
        .lock()
        .get(&worker_id)
        .cloned()
        .ok_or_else(|| ApiError::Conflict("Worker is offline".into()))?;
    if !agent
        .capabilities
        .iter()
        .any(|item| item == "inventory.v1")
    {
        return Err(ApiError::Conflict(
            "Worker does not support inventory.v1; update Kode on that Worker".into(),
        ));
    }
    mobile_setup::dispatch_worker_inventory(&state, &worker_id).await
}

async fn list_worker_sessions(
    axum::extract::State(state): axum::extract::State<ServerState>,
    Path(worker_id): Path<String>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    let auth = worker_auth_from_headers(&state, &headers, "sessions.read")?;
    if auth.worker_id != worker_id {
        return Err(ApiError::NotFound(format!("worker {worker_id}")));
    }
    state.refresh_monitor_target(&worker_id)?;
    let db = state.inner.db.lock();
    let mut stmt = db.prepare(
        "SELECT dto_json FROM sessions
         WHERE device_id=?1
           AND COALESCE(json_extract(dto_json, '$.status'), 'starting')<>'exited'
         ORDER BY updated_at DESC, id DESC",
    )?;
    let rows = stmt
        .query_map([worker_id], |row| row.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    let sessions = rows
        .into_iter()
        .filter_map(|raw| serde_json::from_str::<Value>(&raw).ok())
        .collect::<Vec<_>>();
    Ok(Json(json!({ "sessions": sessions })))
}

#[derive(Deserialize)]
struct PairingCreateReq {
    #[serde(default)]
    scopes: Vec<String>,
}

#[derive(Debug, Serialize)]
struct PairingResp {
    pairing_id: String,
    secret: String,
    uri: String,
    expires_at: u64,
}

async fn create_pairing(
    axum::extract::State(state): axum::extract::State<ServerState>,
    Path(device_id): Path<String>,
    headers: HeaderMap,
    Json(req): Json<PairingCreateReq>,
) -> Result<Json<PairingResp>, ApiError> {
    let token = bearer(&headers).ok_or(ApiError::Unauthorized)?;
    if !state.device_authorized(&device_id, &token)? {
        return Err(ApiError::Unauthorized);
    }
    let scopes = if req.scopes.is_empty() {
        DEFAULT_SCOPES.iter().map(|v| (*v).to_string()).collect()
    } else {
        validate_scopes(&req.scopes)?
    };
    let pairing_id = format!("pair_{}", Uuid::new_v4().simple());
    let secret = random_token("kp");
    let expires_at = now_ms() + PAIRING_TTL_MS;
    {
        let db = state.inner.db.lock();
        db.execute(
            "INSERT INTO pairings(id, device_id, secret_hash, expires_at) VALUES(?1, ?2, ?3, ?4)",
            params![
                pairing_id,
                device_id,
                token_hash(&secret),
                expires_at as i64
            ],
        )?;
    }
    let scopes_json = serde_json::to_string(&scopes).unwrap_or_else(|_| "[]".into());
    let uri = format!(
        "kode://cloud-pair?server={}&pairing_id={}&secret={}&scopes={}",
        url::form_urlencoded::byte_serialize(state.inner.public_url.as_bytes()).collect::<String>(),
        pairing_id,
        url::form_urlencoded::byte_serialize(secret.as_bytes()).collect::<String>(),
        url::form_urlencoded::byte_serialize(scopes_json.as_bytes()).collect::<String>()
    );
    Ok(Json(PairingResp {
        pairing_id,
        secret,
        uri,
        expires_at,
    }))
}

#[derive(Deserialize)]
struct ClaimPairingReq {
    secret: String,
    mobile_name: String,
}

#[derive(Serialize)]
struct ClaimPairingResp {
    server_url: String,
    device_id: String,
    device_name: String,
    access_token: String,
    scopes: Vec<String>,
}

async fn claim_pairing(
    axum::extract::State(state): axum::extract::State<ServerState>,
    Path(pairing_id): Path<String>,
    Json(req): Json<ClaimPairingReq>,
) -> Result<Json<ClaimPairingResp>, ApiError> {
    if req.secret.is_empty() || req.mobile_name.trim().is_empty() {
        return Err(ApiError::BadRequest(
            "secret and mobile_name are required".into(),
        ));
    }
    let access_token = random_token("kmob");
    let scopes: Vec<String> = DEFAULT_SCOPES.iter().map(|v| (*v).to_string()).collect();
    let scopes_json = serde_json::to_string(&scopes)
        .map_err(|_| ApiError::Internal("scope serialization failed".into()))?;
    let binding_id = format!("bind_{}", Uuid::new_v4().simple());
    let (device_id, device_name) = {
        let mut db = state.inner.db.lock();
        let tx = db.transaction()?;
        let row = tx
            .query_row(
                "SELECT p.device_id, d.name, p.secret_hash, p.expires_at, p.claimed_at
                 FROM pairings p JOIN devices d ON d.id=p.device_id
                 WHERE p.id=?1 AND d.revoked_at IS NULL",
                [pairing_id.as_str()],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, i64>(3)?,
                        row.get::<_, Option<i64>>(4)?,
                    ))
                },
            )
            .optional()?;
        let Some((device_id, device_name, expected, expires_at, claimed_at)) = row else {
            return Err(ApiError::NotFound("pairing not found".into()));
        };
        if claimed_at.is_some() {
            return Err(ApiError::Conflict("pairing already claimed".into()));
        }
        if expires_at < now_ms() as i64 {
            return Err(ApiError::Conflict("pairing expired".into()));
        }
        if !constant_eq(&expected, &token_hash(&req.secret)) {
            return Err(ApiError::Unauthorized);
        }
        tx.execute(
            "UPDATE pairings SET claimed_at=?1 WHERE id=?2 AND claimed_at IS NULL",
            params![now_ms() as i64, pairing_id],
        )?;
        tx.execute(
            "INSERT INTO bindings(id, device_id, mobile_name, token_hash, scopes_json, created_at)
             VALUES(?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                binding_id,
                device_id,
                req.mobile_name.trim(),
                token_hash(&access_token),
                scopes_json,
                now_ms() as i64
            ],
        )?;
        tx.commit()?;
        (device_id, device_name)
    };
    let binding_count = state.binding_count(&device_id)?;
    if let Some(agent) = state.inner.agents.lock().get_mut(&device_id) {
        agent.sync_enabled = true;
        let _ = agent.tx.send(ServerFrame::PairingBound { binding_count });
    }
    Ok(Json(ClaimPairingResp {
        server_url: state.inner.public_url.clone(),
        device_id,
        device_name,
        access_token,
        scopes,
    }))
}

async fn revoke_current_binding(
    axum::extract::State(state): axum::extract::State<ServerState>,
    headers: HeaderMap,
) -> Result<StatusCode, ApiError> {
    let token = bearer(&headers).ok_or(ApiError::Unauthorized)?;
    let auth = state.mobile_auth(&token, "sessions.read")?;
    {
        let db = state.inner.db.lock();
        db.execute(
            "UPDATE bindings SET revoked_at=?1 WHERE id=?2 AND revoked_at IS NULL",
            params![now_ms() as i64, auth.binding_id],
        )?;
    }
    let binding_count = state.binding_count(&auth.device_id)?;
    let sync_enabled = state.sync_enabled(&auth.device_id)?;
    if let Some(agent) = state.inner.agents.lock().get_mut(&auth.device_id) {
        agent.sync_enabled = sync_enabled;
        let _ = agent.tx.send(ServerFrame::BindingChanged {
            sync_enabled,
            binding_count,
        });
    }
    state.publish_all_mobile(cloud_event(
        0,
        "binding.revoked",
        json!({"binding_id": auth.binding_id}),
    ));
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
struct AgentWsQuery {
    device_id: String,
}

async fn agent_ws_upgrade(
    axum::extract::State(state): axum::extract::State<ServerState>,
    Query(query): Query<AgentWsQuery>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Result<Response, ApiError> {
    let token = bearer(&headers).ok_or(ApiError::Unauthorized)?;
    if !state.device_authorized(&query.device_id, &token)? {
        return Err(ApiError::Unauthorized);
    }
    if state.inner.agents.lock().contains_key(&query.device_id) {
        return Err(ApiError::Conflict(
            "another desktop process is already connected for this device".into(),
        ));
    }
    Ok(ws
        .on_upgrade(move |socket| agent_socket(socket, state, query.device_id))
        .into_response())
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type")]
enum AgentFrame {
    #[serde(rename = "hello")]
    Hello {
        boot_id: String,
        sessions: Vec<AgentSession>,
        #[serde(default)]
        kode_version: Option<String>,
        #[serde(default)]
        os: Option<String>,
        #[serde(default)]
        arch: Option<String>,
        #[serde(default)]
        capabilities: Vec<String>,
        /// Messaging node id this device's link announces.
        #[serde(default)]
        messaging_node_id: Option<String>,
    },
    #[serde(rename = "peer")]
    PeerFrame {
        to_device: String,
        channel: String,
        seq: u64,
        data: Value,
    },
    #[serde(rename = "event")]
    Event {
        boot_id: String,
        local_session_id: u64,
        event: AgentEnvelope,
    },
    #[serde(rename = "setup.result")]
    SetupResult {
        request_id: String,
        boot_id: String,
        status: u16,
        body: Value,
    },
    #[serde(rename = "command.result")]
    CommandResult {
        command_id: String,
        status: String,
        error: Option<String>,
        #[serde(default)]
        delivery: Option<String>,
        #[serde(default)]
        item_id: Option<String>,
    },
    #[serde(rename = "ping")]
    Ping,
    /// Optional stream heartbeat (`stream.heartbeat` capability); `ping` is
    /// kept as the frozen compatibility pair.
    #[serde(rename = "heartbeat")]
    Heartbeat { seq: u64, ts: u64 },
}

#[derive(Debug, Deserialize)]
struct AgentSession {
    local_id: u64,
    dto: Value,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type")]
enum ServerFrame {
    #[serde(rename = "server.hello")]
    Hello {
        sync_enabled: bool,
        binding_count: u64,
    },
    #[serde(rename = "pairing.bound")]
    PairingBound { binding_count: u64 },
    #[serde(rename = "binding.changed")]
    BindingChanged {
        sync_enabled: bool,
        binding_count: u64,
    },
    #[serde(rename = "setup.request")]
    SetupRequest {
        request_id: String,
        kind: String,
        payload: Value,
        expires_at: u64,
    },
    #[serde(rename = "command")]
    Command {
        command_id: String,
        local_session_id: u64,
        kind: String,
        payload: Value,
        expires_at: u64,
    },
    #[serde(rename = "pong")]
    Pong,
    #[serde(rename = "peer")]
    PeerFrame {
        from_device: String,
        channel: String,
        seq: u64,
        data: Value,
    },
    #[serde(rename = "peer.state")]
    PeerState {
        device: String,
        online: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        messaging_node_id: Option<String>,
    },
    #[serde(rename = "peer.unsupported")]
    PeerUnsupported {
        to_device: String,
        channel: String,
        seq: u64,
    },
}

async fn agent_socket(socket: WebSocket, state: ServerState, device_id: String) {
    let connection_id = Uuid::new_v4().to_string();
    let (tx, mut rx) = mpsc::unbounded_channel::<ServerFrame>();
    let binding_count = state.binding_count(&device_id).unwrap_or(0);
    let sync_enabled = state.sync_enabled(&device_id).unwrap_or(false);
    {
        let mut agents = state.inner.agents.lock();
        let active = state
            .inner
            .db
            .lock()
            .query_row(
                "SELECT 1 FROM devices WHERE id=?1 AND revoked_at IS NULL",
                [&device_id],
                |_| Ok(()),
            )
            .optional()
            .ok()
            .flatten()
            .is_some();
        if !active {
            return;
        }
        if agents.contains_key(&device_id) {
            return;
        }
        agents.insert(
            device_id.clone(),
            AgentConnection {
                connection_id: connection_id.clone(),
                tx: tx.clone(),
                kode_version: None,
                os: None,
                arch: None,
                capabilities: Vec::new(),
                sync_enabled,
                peer_link: false,
                messaging_node_id: None,
                peer_rate: PeerRate::default(),
            },
        );
    }
    let _ = tx.send(ServerFrame::Hello {
        sync_enabled,
        binding_count,
    });
    if sync_enabled {
        if let Ok(pending) = pending_commands(&state, &device_id) {
            for frame in pending {
                let _ = tx.send(frame);
            }
        }
    }

    let (mut sink, mut source) = socket.split();
    let idle_timeout = tokio::time::sleep(Duration::from_secs(60));
    tokio::pin!(idle_timeout);
    loop {
        tokio::select! {
            _ = &mut idle_timeout => break,
            outbound = rx.recv() => {
                let Some(outbound) = outbound else { break; };
                let Ok(raw) = serde_json::to_string(&outbound) else { continue; };
                if sink.send(Message::Text(raw)).await.is_err() { break; }
            }
            inbound = source.next() => {
                let Some(Ok(inbound)) = inbound else { break; };
                idle_timeout.as_mut().reset(tokio::time::Instant::now() + Duration::from_secs(60));
                match inbound {
                    Message::Text(raw) => match serde_json::from_str::<AgentFrame>(&raw) {
                        Ok(frame) => {
                            if let Err(error) = handle_agent_frame(&state, &device_id, frame, &tx) {
                                tracing::warn!(%device_id, ?error, "agent frame rejected");
                            }
                        }
                        Err(error) => tracing::warn!(%device_id, %error, "invalid agent frame"),
                    },
                    Message::Ping(value) => {
                        let _ = sink.send(Message::Pong(value)).await;
                    }
                    Message::Close(_) => break,
                    _ => {}
                }
            }
        }
    }
    let (removed, peer_was_linked, peer_node_id) = {
        let mut agents = state.inner.agents.lock();
        match agents.get(&device_id) {
            Some(current) if current.connection_id == connection_id => {
                let linked = current.peer_link;
                let node_id = current.messaging_node_id.clone();
                agents.remove(&device_id);
                (true, linked, node_id)
            }
            _ => (false, false, None),
        }
    };
    if peer_was_linked {
        // The capability is per connection; the roster must stop advertising a
        // device that can no longer receive forwarded frames.
        let frame = ServerFrame::PeerState {
            device: device_id.clone(),
            online: false,
            messaging_node_id: peer_node_id,
        };
        let agents = state.inner.agents.lock();
        for (id, other) in agents.iter() {
            if id != &device_id && other.peer_link {
                let _ = other.tx.send(frame.clone());
            }
        }
    }
    if removed {
        if let Err(error) = expire_worker_sessions(&state, &device_id, None) {
            tracing::warn!(%device_id, ?error, "failed to expire disconnected Worker sessions");
        }
    }
}

fn handle_agent_frame(
    state: &ServerState,
    device_id: &str,
    frame: AgentFrame,
    tx: &mpsc::UnboundedSender<ServerFrame>,
) -> Result<(), ApiError> {
    match frame {
        AgentFrame::Hello {
            boot_id,
            sessions,
            kode_version,
            os,
            arch,
            capabilities,
            messaging_node_id,
        } => {
            let peer_declared = capabilities
                .iter()
                .any(|feature| feature == kode_relay_protocol::FEATURE_PEER_LINK);
            let peer_newly_declared = {
                let mut agents = state.inner.agents.lock();
                match agents.get_mut(device_id) {
                    Some(agent) => {
                        let newly = (peer_declared != agent.peer_link).then_some(peer_declared);
                        agent.kode_version = kode_version;
                        agent.os = os;
                        agent.arch = arch;
                        agent.capabilities = capabilities;
                        agent.peer_link = peer_declared;
                        if let Some(node_id) = messaging_node_id
                            .filter(|id| valid_peer_node_id(id))
                        {
                            agent.messaging_node_id = Some(node_id);
                        }
                        newly
                    }
                    None => None,
                }
            };
            match peer_newly_declared {
                Some(true) => {
                    for frame in peer_roster(state, device_id) {
                        let _ = tx.send(frame);
                    }
                    announce_peer_state(state, device_id, true);
                }
                // A withdrawn declaration reads as offline to every peer.
                Some(false) => announce_peer_state(state, device_id, false),
                None => {}
            }
            touch_worker(state, device_id)?;
            if !state.sync_enabled(device_id)? {
                return Ok(());
            }
            sync_session_snapshot(state, device_id, &boot_id, sessions)?;
            for command in pending_commands(state, device_id)? {
                let _ = tx.send(command);
            }
        }
        AgentFrame::Event {
            boot_id,
            local_session_id,
            event,
        } => {
            if !state.sync_enabled(device_id)? {
                return Ok(());
            }
            if local_session_id == 0
                && matches!(event.kind.as_str(), "memory.pending" | "bot.board.updated")
            {
                let mut envelope = cloud_event(0, &event.kind, event.payload);
                envelope.upstream_seq = event.seq;
                state.publish(device_id, envelope);
                return Ok(());
            }
            persist_agent_event(state, device_id, &boot_id, local_session_id, event)?;
        }
        AgentFrame::CommandResult {
            command_id,
            status,
            error, delivery, item_id,
        } => update_command_result_with_delivery(
            state, device_id, &command_id, &status, error.as_deref(),
            delivery.as_deref().zip(item_id.as_deref()),
        )?,
        AgentFrame::SetupResult {
            request_id,
            boot_id,
            status,
            body,
        } => {
            mobile_setup::complete(state, device_id, &request_id, &boot_id, status, body)?;
        }
        AgentFrame::Ping => {
            touch_worker(state, device_id)?;
            state.notify_agent_sync_state(device_id)?;
            let _ = tx.send(ServerFrame::Pong);
        }
        AgentFrame::Heartbeat { seq, ts } => {
            // Liveness watermark only; it never consumes a mobile semantic seq.
            tracing::trace!(device_id, seq, ts, "agent heartbeat");
            touch_worker(state, device_id)?;
        }
        AgentFrame::PeerFrame { to_device, channel, seq, data } => {
            if let Err((reason, detail)) =
                forward_peer_frame(state, device_id, &to_device, &channel, seq, data)
            {
                if matches!(reason, PeerReject::Unsupported | PeerReject::Offline) {
                    let _ = tx.send(ServerFrame::PeerUnsupported {
                        to_device,
                        channel,
                        seq,
                    });
                }
                tracing::debug!(%device_id, ?reason, %detail, "peer frame dropped");
            }
        }
    }
    Ok(())
}

/// Why an opaque peer frame was dropped. Reasons stay local to the sender.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PeerReject {
    Unsupported,
    TooLarge,
    InvalidChannel,
    RateLimited,
    Offline,
    UnknownPeer,
}

const MAX_PEER_CHANNEL_CHARS: usize = 64;

fn valid_peer_node_id(raw: &str) -> bool {
    !raw.is_empty()
        && raw.len() <= 128
        && raw
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-' | b':'))
}

/// Forwards one opaque frame between two devices of this self-hosted server.
/// `data` is never parsed, logged, or stored.
fn forward_peer_frame(
    state: &ServerState,
    from: &str,
    to_device: &str,
    channel: &str,
    seq: u64,
    data: Value,
) -> Result<(), (PeerReject, String)> {
    if channel.is_empty()
        || channel.len() > MAX_PEER_CHANNEL_CHARS
        || !channel
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-' | b':'))
    {
        return Err((PeerReject::InvalidChannel, "invalid peer channel".into()));
    }
    if to_device == from {
        return Err((PeerReject::UnknownPeer, "peer frame addressed to self".into()));
    }
    let bytes = serde_json::to_string(&data).map_or(usize::MAX, |raw| raw.len());
    if bytes > kode_relay_protocol::MAX_PEER_FRAME_BYTES {
        return Err((PeerReject::TooLarge, "peer frame too large".into()));
    }
    let now = now_ms();
    let mut agents = state.inner.agents.lock();
    let Some(sender) = agents.get_mut(from) else {
        return Err((PeerReject::UnknownPeer, "unknown sender".into()));
    };
    if !sender.peer_rate.allow(now, bytes) {
        return Err((PeerReject::RateLimited, "peer frame rate exceeded".into()));
    }
    if !sender.peer_link {
        return Err((
            PeerReject::Unsupported,
            "peer.link.v1 was not negotiated by the sender".into(),
        ));
    }
    let Some(target) = agents.get(to_device) else {
        return Err((PeerReject::UnknownPeer, "unknown peer device".into()));
    };
    if !target.peer_link {
        return Err((
            PeerReject::Unsupported,
            "peer.link.v1 was not declared by the target".into(),
        ));
    }
    let frame = ServerFrame::PeerFrame {
        from_device: from.into(),
        channel: channel.into(),
        seq,
        data,
    };
    if target.tx.send(frame).is_err() {
        return Err((PeerReject::Offline, "peer device is gone".into()));
    }
    Ok(())
}

/// Tells capable devices that `device` came online or left.
fn announce_peer_state(state: &ServerState, device: &str, online: bool) {
    let agents = state.inner.agents.lock();
    let Some(peer) = agents.get(device) else {
        return;
    };
    let frame = ServerFrame::PeerState {
        device: device.into(),
        online: online && peer.peer_link,
        messaging_node_id: peer.messaging_node_id.clone(),
    };
    for (id, other) in agents.iter() {
        if id == device || !other.peer_link {
            continue;
        }
        let _ = other.tx.send(frame.clone());
    }
}

/// Currently online peer-capable devices, sent right after a device declares
/// the capability so it does not have to wait for a reconnect.
fn peer_roster(state: &ServerState, device: &str) -> Vec<ServerFrame> {
    state
        .inner
        .agents
        .lock()
        .iter()
        .filter(|(id, agent)| id.as_str() != device && agent.peer_link)
        .map(|(id, agent)| ServerFrame::PeerState {
            device: id.clone(),
            online: true,
            messaging_node_id: agent.messaging_node_id.clone(),
        })
        .collect()
}

fn snapshot_rank(session: &AgentSession) -> (u8, u8, u64, u64) {
    (
        u8::from(session.local_id < (1 << 40)),
        u8::from(session.dto["owner_alive"] == true),
        session.dto["native_process_id"].as_u64().unwrap_or(0),
        session.local_id,
    )
}

fn canonical_session_snapshots(sessions: Vec<AgentSession>) -> Vec<AgentSession> {
    let mut slots: Vec<_> = sessions.into_iter().map(Some).collect();
    let mut canonical = HashMap::<String, usize>::new();
    for index in 0..slots.len() {
        let Some(session) = slots[index].as_ref() else {
            continue;
        };
        let Some(session_uuid) = session.dto["session_uuid"]
            .as_str()
            .map(str::trim)
            .filter(|value| !value.is_empty())
        else {
            continue;
        };
        let session_uuid = session_uuid.to_string();
        let Some(previous) = canonical.get(&session_uuid).copied() else {
            canonical.insert(session_uuid, index);
            continue;
        };
        let replace = snapshot_rank(session)
            > slots[previous].as_ref().map(snapshot_rank).unwrap_or_default();
        if replace {
            slots[previous] = None;
            canonical.insert(session_uuid, index);
        } else {
            slots[index] = None;
        }
    }
    slots.into_iter().flatten().collect()
}

fn sync_session_snapshot(
    state: &ServerState,
    device_id: &str,
    boot_id: &str,
    sessions: Vec<AgentSession>,
) -> Result<(), ApiError> {
    let sessions = canonical_session_snapshots(sessions);
    let mut created = Vec::new();
    let mut updated = Vec::new();
    let mut vanished = Vec::new();
    {
        let mut db = state.inner.db.lock();
        let tx = db.transaction()?;
        // Phones keep their list in memory; every session this snapshot drops
        // must be announced, or a reconnecting runtime's new ids duplicate it.
        let live: Vec<i64> = tx
            .prepare(
                "SELECT id FROM sessions
                 WHERE device_id=?1 AND json_extract(dto_json, '$.status')<>'exited'",
            )?
            .query_map(params![device_id], |row| row.get(0))?
            .collect::<Result<_, _>>()?;
        // A hello snapshot is authoritative for this device. Mark every
        // previously known session exited inside the transaction, then the
        // following upserts restore the sessions that are still present.
        // This also handles a session disappearing during the same boot.
        tx.execute(
            "UPDATE sessions SET dto_json=json_set(dto_json, '$.status', 'exited'), updated_at=?1
             WHERE device_id=?2 AND json_extract(dto_json, '$.status')<>'exited'",
            params![now_ms() as i64, device_id],
        )?;
        let mut present = std::collections::HashSet::new();
        for session in sessions {
            let (cloud_id, was_created, dto) =
                upsert_session_tx(&tx, device_id, boot_id, session.local_id, session.dto)?;
            present.insert(cloud_id);
            if was_created {
                created.push((cloud_id, dto));
            } else {
                // Hello snapshots are authoritative. Existing mobile clients
                // may still hold a stale/empty title from before reconnect, so
                // publish the complete refreshed DTO instead of silently
                // updating SQLite only.
                updated.push((cloud_id, dto));
            }
        }
        for (id, dto) in created.iter_mut().chain(updated.iter_mut()) {
            remap_snapshot(&tx, device_id, boot_id, *id, dto)?;
        }
        vanished.extend(live.into_iter().filter(|id| !present.contains(id)));
        tx.commit()?;
    }
    for cloud_id in vanished {
        state.publish(
            device_id,
            cloud_event(cloud_id, "session.exited", json!({})),
        );
    }
    for (cloud_id, dto) in created {
        state.publish(
            device_id,
            cloud_event(cloud_id, "session.created", dto),
        );
    }
    for (cloud_id, dto) in updated {
        state.publish(
            device_id,
            cloud_event(cloud_id, "session.updated", dto),
        );
    }
    Ok(())
}

/// Remove a disconnected Worker's sessions from the monitor's actionable list.
/// The Worker re-publishes its live sessions in the next hello snapshot.
fn expire_worker_sessions(
    state: &ServerState,
    device_id: &str,
    session_id: Option<i64>,
) -> Result<(), ApiError> {
    let expired = {
        let mut db = state.inner.db.lock();
        let tx = db.transaction()?;
        let ids = tx
            .prepare(
                "SELECT id FROM sessions
                 WHERE device_id=?1
                   AND (?2 IS NULL OR id=?2)
                   AND COALESCE(json_extract(dto_json, '$.status'), 'starting')<>'exited'",
            )?
            .query_map(params![device_id, session_id], |row| row.get::<_, i64>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        tx.execute(
            "UPDATE sessions SET dto_json=json_set(dto_json, '$.status', 'exited'), updated_at=?1
             WHERE device_id=?2
               AND (?3 IS NULL OR id=?3)
               AND COALESCE(json_extract(dto_json, '$.status'), 'starting')<>'exited'",
            params![now_ms() as i64, device_id, session_id],
        )?;
        tx.commit()?;
        ids
    };
    for cloud_id in expired {
        state.publish(
            device_id,
            cloud_event(
                cloud_id,
                "session.exited",
                json!({"reason":"worker_offline"}),
            ),
        );
    }
    Ok(())
}

fn remap_links(db: &Connection, device: &str, boot: &str, dto: &mut Value) -> Result<(), ApiError> {
    for field in kode_relay_protocol::session_references(dto) {
        let Some(local) = field.as_u64() else { *field = Value::Null; continue };
        let id = db.prepare_cached(
            "SELECT id FROM sessions WHERE device_id=?1 AND local_id=?3
             AND (boot_id=?2 OR local_id>=1099511627776)
             AND json_extract(dto_json, '$.status') IS NOT 'exited'
             ORDER BY (boot_id=?2) DESC,id DESC LIMIT 1"
        )?.query_row(params![device, boot, local as i64], |row| row.get::<_, i64>(0)).optional()?;
        *field = json!(id);
    }
    Ok(())
}

fn remap_snapshot(tx: &Transaction<'_>, device: &str, boot: &str, id: i64, dto: &mut Value) -> Result<(), ApiError> {
    if kode_relay_protocol::session_references(dto).next().is_some() {
        remap_links(tx, device, boot, dto)?;
        tx.execute("UPDATE sessions SET dto_json=?1 WHERE id=?2", params![dto.to_string(), id])?;
    }
    Ok(())
}

fn upsert_session_tx(
    tx: &Transaction<'_>,
    device_id: &str,
    boot_id: &str,
    local_id: u64,
    mut dto: Value,
) -> Result<(i64, bool, Value), ApiError> {
    let existing = tx
        .query_row(
            "SELECT id FROM sessions WHERE device_id=?1 AND local_id=?3 AND (boot_id=?2 OR local_id>=1099511627776) ORDER BY (boot_id=?2) DESC,id DESC LIMIT 1",
            params![device_id, boot_id, local_id as i64],
            |row| row.get::<_, i64>(0),
        )
        .optional()?;
    if let Some(cloud_id) = existing {
        dto["id"] = json!(cloud_id);
        tx.execute(
            "UPDATE sessions SET dto_json=?1, updated_at=?2,boot_id=?4 WHERE id=?3",
            params![dto.to_string(), now_ms() as i64, cloud_id,boot_id],
        )?;
        return Ok((cloud_id, false, dto));
    }
    dto["id"] = json!(0);
    tx.execute(
        "INSERT INTO sessions(device_id, boot_id, local_id, dto_json, updated_at)
         VALUES(?1, ?2, ?3, ?4, ?5)",
        params![
            device_id,
            boot_id,
            local_id as i64,
            dto.to_string(),
            now_ms() as i64
        ],
    )?;
    let cloud_id = tx.last_insert_rowid();
    dto["id"] = json!(cloud_id);
    tx.execute(
        "UPDATE sessions SET dto_json=?1 WHERE id=?2",
        params![dto.to_string(), cloud_id],
    )?;
    Ok((cloud_id, true, dto))
}

fn translate_agent_event(cloud_id: i64, event: AgentEnvelope) -> Result<CloudEnvelope, ApiError> {
    let mut envelope = CloudEnvelope {
        protocol_version: event.protocol_version,
        schema_version: event.schema_version,
        seq: None,
        // Only live publication assigns a center seq. Preserve the desktop cursor.
        upstream_seq: event.seq,
        session_id: cloud_id,
        ts: event.ts,
        kind: event.kind,
        payload: event.payload,
    };
    if matches!(envelope.kind.as_str(), "session.created" | "session.updated") {
        if !envelope.payload.is_object() {
            return Err(ApiError::BadRequest("session snapshot event must be an object".into()));
        }
        envelope.payload["id"] = json!(cloud_id);
    }
    Ok(envelope)
}

/// Live events and history pages share identity and ACP revision handling.
/// Only the live path may patch current session state or publish notifications.
fn store_event(
    db: &Connection,
    device_id: &str,
    boot_id: &str,
    local_session_id: u64,
    envelope: &CloudEnvelope,
    history_only: bool,
) -> Result<bool, ApiError> {
    let event_key = event_key(device_id, boot_id, local_session_id, envelope);
    let acp = envelope.kind == "message"
        && envelope.payload["source"] == "acp"
        && envelope.payload["id"].is_string();
    // A page can overtake an event still queued on the desktop bus. Promote
    // that row exactly once when its live frame arrives, never an older revision.
    let statement =
        "INSERT INTO events(device_id, cloud_session_id, event_key, ts, kind, envelope_json, history_only)
         VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(event_key) DO UPDATE SET ts=excluded.ts, envelope_json=excluded.envelope_json,
             history_only=excluded.history_only
         WHERE (events.history_only AND NOT excluded.history_only AND
                (NOT ?8 OR COALESCE(json_extract(excluded.envelope_json, '$.payload.revision'), 0)
                         = COALESCE(json_extract(events.envelope_json, '$.payload.revision'), 0)))
            OR (?8 AND COALESCE(json_extract(excluded.envelope_json, '$.payload.revision'), 0)
                      > COALESCE(json_extract(events.envelope_json, '$.payload.revision'), 0))";
    let inserted = db.prepare_cached(statement)?.execute(params![
        device_id,
        envelope.session_id,
        event_key,
        envelope.ts as i64,
        envelope.kind,
        serde_json::to_string(envelope)
            .map_err(|_| ApiError::Internal("event serialization failed".into()))?,
        history_only,
        acp,
    ])?;
    Ok(inserted > 0)
}

fn persist_agent_event(
    state: &ServerState,
    device_id: &str,
    boot_id: &str,
    local_session_id: u64,
    event: AgentEnvelope,
) -> Result<(), ApiError> {
    // Raw PTY traffic is intentionally local-only. Mobile consumes semantic
    // messages/tool events; persisting terminal frames bloats history and can
    // hide useful content behind the page limit. Keep this guard server-side
    // for compatibility with older desktop agents.
    if matches!(event.kind.as_str(), "pty_bytes" | "shell.pty_bytes") {
        return Ok(());
    }
    let (envelope, publish) = {
        let db = state.inner.db.lock();
        let cloud_id = db
            .query_row(
                "SELECT id FROM sessions WHERE device_id=?1 AND boot_id=?2 AND local_id=?3",
                params![device_id, boot_id, local_session_id as i64],
                |row| row.get::<_, i64>(0),
            )
            .optional()?
            .ok_or_else(|| ApiError::Conflict("session snapshot required before events".into()))?;
        if event.seq.is_none() {
            tracing::debug!(
                legacy_fallback = "agent_envelope.without_seq",
                event_type = %event.kind,
                "legacy desktop event without seq; upstream_seq omitted"
            );
        }
        let mut envelope = translate_agent_event(cloud_id, event)?;
        if matches!(envelope.kind.as_str(), "session.created" | "session.updated") {
            remap_links(&db, device_id, boot_id, &mut envelope.payload)?;
        }
        // Runtime status is projection state, not conversation history. It can
        // flip thousands of times while a session remains open, so persisting
        // every transition eventually crowds messages out of bounded history
        // windows. Keep the current value in the session DTO and publish it to
        // live clients, but do not append it to the timeline table.
        let publish = envelope.kind == "session.status"
            || store_event(&db, device_id, boot_id, local_session_id, &envelope, false)?;
        if publish {
            patch_session_from_event(&db, cloud_id, &envelope)?;
        }
        (envelope, publish)
    };
    if publish {
        // Older phones remove directory rows only on session.exited. A runtime
        // may retire a conversation through a full DTO or a status update before
        // the next hello, which then sees the row already exited in SQLite.
        let retired = matches!(
            envelope.kind.as_str(),
            "session.created" | "session.updated" | "session.status"
        ) && envelope.payload["status"] == "exited";
        let cloud_id = envelope.session_id;
        state.publish(device_id, envelope);
        if retired {
            state.publish(
                device_id,
                cloud_event(cloud_id, "session.exited", json!({})),
            );
        }
    }
    Ok(())
}

fn patch_session_from_event(
    db: &Connection,
    cloud_id: i64,
    envelope: &CloudEnvelope,
) -> Result<(), ApiError> {
    let dto_raw = db.query_row(
        "SELECT dto_json FROM sessions WHERE id=?1",
        [cloud_id],
        |row| row.get::<_, String>(0),
    )?;
    let mut dto: Value = serde_json::from_str(&dto_raw)
        .map_err(|_| ApiError::Internal("invalid session snapshot".into()))?;
    match envelope.kind.as_str() {
        "session.created" | "session.updated" => { dto = envelope.payload.clone(); dto["id"] = json!(cloud_id); }
        "meta" => {
            if let Some(effort) = envelope.payload.get("reasoning_effort") {
                dto["reasoning_effort"] = effort.clone();
            }
            // Meta events are sparse updates. The desktop serializes absent
            // Option values as JSON null, so null means "unchanged" rather
            // than "clear the value from the session snapshot".
            if let Some(v) = envelope.payload.get("title").filter(|v| !v.is_null()) {
                dto["title"] = v.clone();
            }
            if let Some(v) = envelope.payload.get("model").filter(|v| !v.is_null()) {
                dto["model"] = v.clone();
            }
            if let Some(v) = envelope.payload.get("context_pct").filter(|v| !v.is_null()) {
                dto["context_pct"] = v.clone();
            }
            if let Some(v) = envelope.payload.get("cost_usd").filter(|v| !v.is_null()) {
                dto["cost_usd"] = v.clone();
            }
            if dto.get("tokens").is_none() {
                dto["tokens"] = json!({"total":0,"input":0,"output":0,"cached":0});
            }
            for (source, target) in [
                ("tokens", "total"),
                ("input_tokens", "input"),
                ("output_tokens", "output"),
                ("cached_tokens", "cached"),
            ] {
                if let Some(v) = envelope.payload.get(source).filter(|v| !v.is_null()) {
                    dto["tokens"][target] = v.clone();
                }
            }
        }
        "session.status" => {
            if let Some(v) = envelope.payload.get("status") {
                dto["status"] = v.clone();
            }
        }
        "session.exited" => dto["status"] = json!("exited"),
        _ => return Ok(()),
    }
    db.execute(
        "UPDATE sessions SET dto_json=?1, updated_at=?2 WHERE id=?3",
        params![dto.to_string(), now_ms() as i64, cloud_id],
    )?;
    Ok(())
}

#[derive(Debug)]
struct BindingAuth {
    binding_id: String,
    device_id: String,
    scopes: Vec<String>,
}

#[derive(Debug)]
pub(crate) struct WorkerAuth {
    pub(crate) binding_id: String,
    pub(crate) bound_device_id: String,
    pub(crate) worker_id: String,
    pub(crate) scopes: Vec<String>,
}

pub(crate) fn worker_auth_from_headers(
    state: &ServerState,
    headers: &HeaderMap,
    scope: &str,
) -> Result<WorkerAuth, ApiError> {
    let auth = mobile_auth_from_headers(state, headers, scope)?;
    let selected = headers
        .get(kode_relay_protocol::NODE_HEADER)
        .or_else(|| headers.get(WORKER_HEADER))
        .or_else(|| headers.get("x-kode-device"))
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(&auth.device_id)
        .to_string();
    if selected.len() > 200 {
        return Err(ApiError::BadRequest("invalid Worker id".into()));
    }
    if selected != auth.device_id {
        if !auth.scopes.iter().any(|item| item == "workers.monitor") {
            return Err(ApiError::Forbidden(
                "binding does not grant workers.monitor".into(),
            ));
        }
        let exists = state
            .inner
            .db
            .lock()
            .query_row(
                "SELECT 1 FROM devices WHERE id=?1 AND revoked_at IS NULL",
                [&selected],
                |_| Ok(()),
            )
            .optional()?
            .is_some();
        if !exists {
            return Err(ApiError::NotFound(format!("Worker {selected}")));
        }
    }
    Ok(WorkerAuth {
        binding_id: auth.binding_id,
        bound_device_id: auth.device_id,
        worker_id: selected,
        scopes: auth.scopes,
    })
}

/// Current non-exited session DTOs for one worker, used both by the REST list
/// and by the `stream.missed` resync snapshot.
fn live_session_dtos(state: &ServerState, worker_id: &str) -> Result<Vec<Value>, ApiError> {
    let db = state.inner.db.lock();
    let mut stmt = db.prepare(
        "SELECT dto_json FROM sessions
         WHERE device_id=?1 AND COALESCE(json_extract(dto_json, '$.status'), 'starting')<>'exited'
         ORDER BY updated_at DESC, id DESC",
    )?;
    let rows = stmt.query_map([worker_id], |row| row.get::<_, String>(0))?;
    let mut sessions = Vec::new();
    for row in rows {
        let raw = row?;
        let dto = serde_json::from_str::<Value>(&raw)
            .map_err(|_| ApiError::Internal("invalid session snapshot".into()))?;
        sessions.push(dto);
    }
    Ok(sessions)
}

async fn list_sessions(
    axum::extract::State(state): axum::extract::State<ServerState>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    let auth = worker_auth_from_headers(&state, &headers, "sessions.read")?;
    state.refresh_monitor_target(&auth.worker_id)?;
    Ok(Json(json!({ "sessions": live_session_dtos(&state, &auth.worker_id)? })))
}

async fn get_session(
    axum::extract::State(state): axum::extract::State<ServerState>,
    Path(session_id): Path<i64>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    let auth = worker_auth_from_headers(&state, &headers, "sessions.read")?;
    let db = state.inner.db.lock();
    let raw = db
        .query_row(
            "SELECT dto_json FROM sessions
             WHERE id=?1 AND device_id=?2
               AND COALESCE(json_extract(dto_json, '$.status'), 'starting')<>'exited'",
            params![session_id, auth.worker_id],
            |row| row.get::<_, String>(0),
        )
        .optional()?
        .ok_or_else(|| ApiError::NotFound(format!("session {session_id}")))?;
    let dto = serde_json::from_str::<Value>(&raw)
        .map_err(|_| ApiError::Internal("invalid session snapshot".into()))?;
    Ok(Json(dto))
}

#[derive(Deserialize)]
struct HistoryQuery {
    from: Option<u64>,
    before: Option<u64>,
    limit: Option<usize>,
}

async fn get_history(
    axum::extract::State(state): axum::extract::State<ServerState>,
    Path(session_id): Path<i64>,
    Query(query): Query<HistoryQuery>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    let auth = worker_auth_from_headers(&state, &headers, "sessions.content.read")?;
    let limit = query.limit.unwrap_or(1000).clamp(1, 2000) as i64;
    let from = query.from.unwrap_or(0);
    let before = query.before;
    let (local_id, boot_id, live) = state.inner.db.lock()
        .query_row(
            "SELECT local_id, boot_id, COALESCE(json_extract(dto_json, '$.status'), 'starting')<>'exited'
             FROM sessions WHERE id=?1 AND device_id=?2",
            params![session_id, auth.worker_id],
            |row| Ok((row.get::<_, u64>(0)?, row.get::<_, String>(1)?, row.get::<_, bool>(2)?)),
        )
        .optional()?
        .ok_or_else(|| ApiError::NotFound(format!("session {session_id}")))?;

    // Never hold SQLite while waiting for the agent: setup completion and
    // concurrent live events also need it. Legacy/offline agents use the mirror.
    if live {
        let mut payload = json!({"local_session_id": local_id, "from": from, "limit": limit});
        if let Some(before) = before {
            payload["before"] = json!(before);
        }
        let (status, mut body) = mobile_setup::dispatch_for_boot(
            &state,
            &headers,
            kode_relay_protocol::SETUP_KIND_HISTORY,
            payload,
            Some(&boot_id),
        ).await?;
        if status == 200 {
            if let Some(Value::Array(page)) = body.get_mut("events").map(Value::take) {
                let mut db = state.inner.db.lock();
                let tx = db.transaction()?;
                for raw in page.into_iter().take(limit as usize) {
                    let Ok(event) = serde_json::from_value::<AgentEnvelope>(raw) else { continue };
                    if event.session_id != local_id
                        || event.ts < from
                        || before.is_some_and(|before| event.ts >= before)
                        || matches!(
                            event.kind.as_str(),
                            "pty_bytes" | "shell.pty_bytes" | "session.status"
                        )
                    {
                        continue;
                    }
                    let mut envelope = translate_agent_event(session_id, event)?;
                    if matches!(envelope.kind.as_str(), "session.created" | "session.updated") {
                        remap_links(&tx, &auth.worker_id, &boot_id, &mut envelope.payload)?;
                    }
                    store_event(&tx, &auth.worker_id, &boot_id, local_id, &envelope, true)?;
                }
                tx.commit()?;
            }
        }
    }
    // Apply the window once across backfill, live rows and command receipts.
    let events = query_history(
        &state.inner.db.lock(),
        session_id,
        from as i64,
        limit,
        before.map(|value| value as i64),
    )?;
    Ok(Json(json!({ "events": events })))
}

fn query_history(
    db: &Connection,
    session_id: i64,
    from: i64,
    limit: i64,
    before: Option<i64>,
) -> Result<Vec<Value>, ApiError> {
    let rows: Vec<String> = if let Some(before) = before {
        // Backward paging returns the newest semantic window older than the
        // cursor while preserving chronological display order.
        let mut stmt = db.prepare(
            "SELECT envelope_json FROM (
               SELECT id, ts, envelope_json FROM events
               WHERE cloud_session_id=?1 AND ts>=?2 AND ts<?3
                 AND kind NOT IN ('pty_bytes','shell.pty_bytes','session.status')
               ORDER BY ts DESC, id DESC LIMIT ?4
             ) ORDER BY ts, id",
        )?;
        let rows = stmt
            .query_map(params![session_id, from, before, limit], |row| {
                row.get::<_, String>(0)
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        rows
    } else if from == 0 {
        // Initial mobile load wants the newest semantic window, but the
        // response remains chronological for rendering. Runtime status is
        // projection state and must not consume the bounded timeline window;
        // the session DTO already carries its latest value.
        let mut stmt = db.prepare(
            "SELECT envelope_json FROM (
               SELECT id, ts, envelope_json FROM events
               WHERE cloud_session_id=?1
                 AND kind NOT IN ('pty_bytes','shell.pty_bytes','session.status')
               ORDER BY ts DESC, id DESC LIMIT ?3
             ) ORDER BY ts, id",
        )?;
        let rows = stmt
            .query_map(params![session_id, from, limit], |row| {
                row.get::<_, String>(0)
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        rows
    } else {
        let mut stmt = db.prepare(
            "SELECT envelope_json FROM events
             WHERE cloud_session_id=?1 AND ts>=?2
               AND kind NOT IN ('pty_bytes','shell.pty_bytes','session.status')
             ORDER BY ts, id LIMIT ?3",
        )?;
        let rows = stmt
            .query_map(params![session_id, from, limit], |row| {
                row.get::<_, String>(0)
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        rows
    };
    let mut events = Vec::new();
    for raw in rows {
        events.push(
            serde_json::from_str::<Value>(&raw)
                .map_err(|_| ApiError::Internal("invalid stored event".into()))?,
        );
    }
    Ok(events)
}

#[derive(Deserialize)]
struct InputReq {
    text: String,
    /// Optional delivery hint; absent leaves the desktop's busy-send policy in charge.
    #[serde(default)]
    mode: Option<String>,
}

fn input_payload(text: String, mode: Option<&str>) -> Result<Value, ApiError> {
    let mode = kode_relay_protocol::InputMode::parse(mode).map_err(ApiError::BadRequest)?;
    let mut payload = json!({"text": text});
    if let Some(mode) = mode {
        payload["mode"] = json!(mode.as_str());
    }
    Ok(payload)
}

async fn post_input(
    axum::extract::State(state): axum::extract::State<ServerState>,
    Path(session_id): Path<i64>,
    headers: HeaderMap,
    Json(req): Json<InputReq>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    if req.text.trim_end_matches(['\r', '\n']).is_empty() {
        return Err(ApiError::BadRequest("message text is empty".into()));
    }
    if req.text.len() > MAX_TEXT_BYTES {
        return Err(ApiError::BadRequest(format!(
            "message exceeds {MAX_TEXT_BYTES} bytes"
        )));
    }
    let payload = input_payload(req.text, req.mode.as_deref())?;
    dispatch_mobile_command(&state, session_id, &headers, "input", payload)
}

async fn patch_queue_item(
    axum::extract::State(state): axum::extract::State<ServerState>,
    Path((session_id, item_id)): Path<(i64, String)>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let text = body["text"].as_str().filter(|text| !text.trim().is_empty() && text.len() <= MAX_TEXT_BYTES)
        .ok_or_else(|| ApiError::BadRequest("invalid queue edit text".into()))?;
    let payload = json!({"item_id": item_id, "text": text});
    dispatch_mobile_command(&state, session_id, &headers, "queue_edit", payload)
}

async fn post_queue_steer(
    axum::extract::State(state): axum::extract::State<ServerState>,
    Path((session_id, item_id)): Path<(i64, String)>,
    headers: HeaderMap,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let payload = json!({"item_id": item_id});
    dispatch_mobile_command(&state, session_id, &headers, "queue_steer", payload)
}

async fn delete_queue_item(
    axum::extract::State(state): axum::extract::State<ServerState>,
    Path((session_id, item_id)): Path<(i64, String)>,
    headers: HeaderMap,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let payload = json!({"item_id": item_id});
    dispatch_mobile_command(&state, session_id, &headers, "queue_remove", payload)
}

async fn post_interrupt(
    axum::extract::State(state): axum::extract::State<ServerState>,
    Path(session_id): Path<i64>,
    headers: HeaderMap,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    dispatch_mobile_command(&state, session_id, &headers, "interrupt", json!({}))
}

async fn delete_session(
    axum::extract::State(state): axum::extract::State<ServerState>,
    Path(session_id): Path<i64>,
    headers: HeaderMap,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    dispatch_mobile_command(&state, session_id, &headers, "delete", json!({}))
}

async fn rename_session(
    axum::extract::State(state): axum::extract::State<ServerState>,
    Path(session_id): Path<i64>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let title = payload
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|title| !title.is_empty() && title.len() <= 200)
        .ok_or_else(|| ApiError::BadRequest("title must be 1-200 characters".into()))?;
    dispatch_mobile_command(
        &state,
        session_id,
        &headers,
        "rename",
        json!({ "title": title }),
    )
}

async fn post_answer(
    axum::extract::State(state): axum::extract::State<ServerState>,
    Path(session_id): Path<i64>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    if payload.get("response").is_some() {
        if payload["request_id"].as_str().is_none() || !payload["response"].is_object() {
            return Err(ApiError::BadRequest(
                "request_id and structured response are required".into(),
            ));
        }
        return dispatch_mobile_command(&state, session_id, &headers, "answer", payload);
    }
    let choice = payload
        .get("choice_index")
        .and_then(Value::as_u64)
        .ok_or_else(|| ApiError::BadRequest("choice_index is required".into()))?;
    if choice > 8 {
        return Err(ApiError::BadRequest(
            "choice_index must be between 0 and 8".into(),
        ));
    }
    dispatch_mobile_command(&state, session_id, &headers, "answer", payload)
}

async fn post_plan_response(
    axum::extract::State(state): axum::extract::State<ServerState>,
    Path(session_id): Path<i64>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    if payload.get("accept").and_then(Value::as_bool).is_none() {
        return Err(ApiError::BadRequest("accept is required".into()));
    }
    dispatch_mobile_command(&state, session_id, &headers, "plan_response", payload)
}

async fn post_model(
    axum::extract::State(state): axum::extract::State<ServerState>,
    Path(session_id): Path<i64>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let model = payload.get("model").and_then(Value::as_str)
        .ok_or_else(|| ApiError::BadRequest("model is required".into()))?;
    if model.is_empty() || model.len() > 200 || !model.bytes().all(|c| c.is_ascii_alphanumeric() || b"-_.:/[]".contains(&c)) {
        return Err(ApiError::BadRequest("invalid model id".into()));
    }
    dispatch_mobile_command(&state, session_id, &headers, "model", payload)
}

async fn post_mode(
    axum::extract::State(state): axum::extract::State<ServerState>,
    Path(session_id): Path<i64>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let mode = payload
        .get("mode")
        .and_then(Value::as_str)
        .ok_or_else(|| ApiError::BadRequest("mode is required".into()))?;
    // Runtime presets are deployment-defined. Validate against the authenticated
    // session snapshot instead of silently translating sandbox/approval policies.
    let Json(dto) = get_session(axum::extract::State(state.clone()), Path(session_id), headers.clone()).await?;
    let supported = if let Some(options) = dto["permission_modes"].as_array() {
        options.iter().any(|option| option["id"].as_str() == Some(mode))
    } else { matches!(mode, "default" | "acceptEdits" | "bypassPermissions" | "plan") };
    if !supported { return Err(ApiError::BadRequest("unsupported mode on this runtime".into())); }
    let requested_mode = mode.to_string();
    let (status, Json(mut response)) =
        dispatch_mobile_command(&state, session_id, &headers, "mode", payload)?;
    response["mode"] = json!(requested_mode);
    Ok((status, Json(response)))
}

fn dispatch_mobile_command(
    state: &ServerState,
    session_id: i64,
    headers: &HeaderMap,
    kind: &str,
    payload: Value,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let auth = worker_auth_from_headers(state, headers, "sessions.send")?;
    let idempotency_key = headers
        .get("Idempotency-Key")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|v| !v.is_empty() && v.len() <= 128)
        .map(str::to_string)
        .unwrap_or_else(|| Uuid::new_v4().to_string());

    let agent = state
        .inner
        .agents
        .lock()
        .get(&auth.worker_id)
        .cloned();
    let Some(agent) = agent else {
        if kind == "delete" {
            expire_worker_sessions(state, &auth.worker_id, Some(session_id))?;
            return Ok((
                StatusCode::ACCEPTED,
                Json(json!({
                    "command_id": null,
                    "status": "executed",
                    "offline_cleanup": true,
                })),
            ));
        }
        return Err(ApiError::Conflict(
            "desktop is offline; message was not queued".into(),
        ));
    };
    let now = now_ms();
    let expires_at = now + COMMAND_TTL_MS;
    let (command_id, local_session_id, existing_status) = {
        let db = state.inner.db.lock();
        if let Some(existing) = db
            .query_row(
                "SELECT id, status, local_session_id FROM commands
                 WHERE binding_id=?1 AND idempotency_key=?2",
                params![auth.binding_id, idempotency_key],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, i64>(2)?,
                    ))
                },
            )
            .optional()?
        {
            (existing.0, existing.2 as u64, Some(existing.1))
        } else {
            let local_id = db
                .query_row(
                    "SELECT local_id FROM sessions
                     WHERE id=?1 AND device_id=?2
                       AND COALESCE(json_extract(dto_json, '$.status'), 'starting')<>'exited'",
                    params![session_id, auth.worker_id],
                    |row| row.get::<_, i64>(0),
                )
                .optional()?
                .ok_or_else(|| ApiError::NotFound(format!("session {session_id}")))?;
            let command_id = format!("cmd_{}", Uuid::new_v4().simple());
            db.execute(
                "INSERT INTO commands(id, binding_id, device_id, cloud_session_id,
                  local_session_id, idempotency_key, kind, payload_json, status,
                  created_at, expires_at, updated_at)
                 VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'dispatched', ?9, ?10, ?9)",
                params![
                    command_id,
                    auth.binding_id,
                    auth.worker_id,
                    session_id,
                    local_id,
                    idempotency_key,
                    kind,
                    payload.to_string(),
                    now as i64,
                    expires_at as i64
                ],
            )?;
            (command_id, local_id as u64, None)
        }
    };
    if let Some(status) = existing_status {
        return Ok((
            StatusCode::ACCEPTED,
            Json(json!({ "command_id": command_id, "status": status, "deduplicated": true })),
        ));
    }
    let frame = ServerFrame::Command {
        command_id: command_id.clone(),
        local_session_id,
        kind: kind.into(),
        payload,
        expires_at,
    };
    if agent.tx.send(frame).is_err() {
        update_command_result(
            state,
            &auth.worker_id,
            &command_id,
            "failed",
            Some("desktop connection closed"),
        )?;
        return Err(ApiError::Conflict(
            "desktop disconnected; message was not queued".into(),
        ));
    }
    state.publish(
        &auth.worker_id,
        cloud_event(
            session_id,
            "command.status",
            json!({ "command_id": command_id.clone(), "status": "dispatched", "error": null }),
        ),
    );
    Ok((
        StatusCode::ACCEPTED,
        Json(json!({ "command_id": command_id, "status": "dispatched", "expires_at": expires_at })),
    ))
}

fn pending_commands(state: &ServerState, device_id: &str) -> Result<Vec<ServerFrame>, ApiError> {
    let db = state.inner.db.lock();
    db.execute(
        "UPDATE commands SET status='expired', updated_at=?1, error='command expired'
         WHERE device_id=?2 AND status IN ('dispatched','accepted') AND expires_at<?1",
        params![now_ms() as i64, device_id],
    )?;
    let mut stmt = db.prepare(
        "SELECT id, local_session_id, kind, payload_json, expires_at FROM commands
         WHERE device_id=?1 AND status='dispatched' AND expires_at>=?2 ORDER BY created_at",
    )?;
    let rows = stmt.query_map(params![device_id, now_ms() as i64], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, i64>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, String>(3)?,
            row.get::<_, i64>(4)?,
        ))
    })?;
    let mut frames = Vec::new();
    for row in rows {
        let (command_id, local_session_id, kind, payload, expires_at) = row?;
        frames.push(ServerFrame::Command {
            command_id,
            local_session_id: local_session_id as u64,
            kind,
            payload: serde_json::from_str(&payload)
                .map_err(|_| ApiError::Internal("invalid command payload".into()))?,
            expires_at: expires_at as u64,
        });
    }
    Ok(frames)
}

fn update_command_result(
    state: &ServerState,
    device_id: &str,
    command_id: &str,
    status: &str,
    error: Option<&str>,
) -> Result<(), ApiError> {
    update_command_result_with_delivery(state, device_id, command_id, status, error, None)
}

fn update_command_result_with_delivery(
    state: &ServerState,
    device_id: &str,
    command_id: &str,
    status: &str,
    error: Option<&str>,
    delivery: Option<(&str, &str)>,
) -> Result<(), ApiError> {
    if !matches!(status, "accepted" | "executed" | "failed" | "expired") {
        return Err(ApiError::BadRequest("invalid command status".into()));
    }
    let (envelope, deleted) = {
        let mut db = state.inner.db.lock();
        let tx = db.transaction()?;
        let prior = tx.query_row(
            "SELECT cloud_session_id,status,kind FROM commands WHERE id=?1 AND device_id=?2",
            params![command_id, device_id],
            |row| Ok((row.get::<_, i64>(0)?,row.get::<_, String>(1)?,row.get::<_, String>(2)?)),
        ).optional()?.ok_or_else(||ApiError::NotFound("command not found".into()))?;
        // Reconnects can resend an old acceptance after a terminal receipt.
        if matches!(prior.1.as_str(), "executed" | "failed" | "expired") { return Ok(()); }
        let mut payload = json!({"command_id":command_id,"status":status,"error":error});
        if let Some((mode, item_id)) = delivery {
            payload["delivery"] = json!(mode);
            payload["item_id"] = json!(item_id);
        }
        let envelope = cloud_event(prior.0, "command.status", payload);
        tx.execute(
            "UPDATE commands SET status=?1, updated_at=?2, error=?3 WHERE id=?4 AND device_id=?5",
            params![status, envelope.ts as i64, error, command_id, device_id],
        )?;
        let deleted = if status == "executed" && prior.2 == "delete" {
            tx.execute(
                "UPDATE sessions SET dto_json=json_set(dto_json, '$.status', 'exited'), updated_at=?1
                 WHERE id=?2 AND device_id=?3
                   AND COALESCE(json_extract(dto_json, '$.status'), 'starting')<>'exited'",
                params![envelope.ts as i64, prior.0, device_id],
            )? > 0
        } else {
            false
        };
        // Actions wait on history as well as the socket, including when the
        // execution receipt arrived before the HTTP response or while offline.
        tx.execute("INSERT INTO events(device_id,cloud_session_id,event_key,ts,kind,envelope_json) VALUES(?1,?2,?3,?4,'command.status',?5) ON CONFLICT(event_key) DO UPDATE SET ts=excluded.ts,envelope_json=excluded.envelope_json",params![device_id,prior.0,format!("command:{command_id}"),envelope.ts as i64,serde_json::to_string(&envelope).map_err(|_|ApiError::Internal("receipt serialization failed".into()))?])?;
        tx.commit()?;
        (envelope, deleted)
    };
    state.publish(device_id,envelope.clone());
    if deleted {
        state.publish(
            device_id,
            cloud_event(
                envelope.session_id,
                "session.exited",
                json!({"reason":"deleted_by_api"}),
            ),
        );
    }
    Ok(())
}

async fn mobile_ws_upgrade(
    axum::extract::State(state): axum::extract::State<ServerState>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Result<Response, ApiError> {
    let auth = worker_auth_from_headers(&state, &headers, "sessions.content.read")?;
    Ok(ws
        .on_upgrade(move |socket| mobile_socket(socket, state, auth))
        .into_response())
}

async fn mobile_socket(socket: WebSocket, state: ServerState, auth: WorkerAuth) {
    let worker_id = auth.worker_id.clone();
    // Subscribe before reading the cursor so no published event is missed.
    let mut events = state.mobile_bus(&worker_id).subscribe();
    let initial_seq = state.latest_seq(&worker_id);
    let mut tracker = StreamTracker::new(initial_seq);
    let (mut sink, mut source) = socket.split();
    let features = [
        FEATURE_STREAM_HEARTBEAT,
        FEATURE_STREAM_MISSED,
        FEATURE_SEQ_HISTORY,
        FEATURE_PROTOCOL_SCHEMA,
    ];
    let hello_payload = ProtocolHello::new(1)
        .with_server("kode-sync-server", env!("CARGO_PKG_VERSION"))
        .with_features(features)
        .with_capabilities(features)
        .with_event_cursor(initial_seq)
        .into_value_with(json!({
            // Legacy aliases and business fields kept for older Mobile clients.
            "device_id": worker_id,
            "bound_device_id": auth.bound_device_id,
            "scopes": auth.scopes,
            "desktop_online": state.inner.agents.lock().contains_key(&worker_id),
            "protocol_features": features,
            "event_seq": initial_seq,
        }));
    let mut hello = cloud_event(0, CONNECTION_HELLO_EVENT, hello_payload);
    hello.seq = Some(initial_seq);
    if let Ok(raw) = serde_json::to_string(&hello) {
        if sink.send(Message::Text(raw)).await.is_err() {
            return;
        }
    }
    let mut heartbeat = tokio::time::interval(Duration::from_millis(
        state.inner.mobile_heartbeat_ms.load(Ordering::Relaxed).max(1),
    ));
    heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    heartbeat.tick().await; // the first tick is immediate; hello already carries the cursor
    loop {
        tokio::select! {
            event = events.recv() => match event {
                Ok(event) => {
                    if let Some(seq) = event.seq {
                        if !tracker.should_deliver(seq) {
                            continue;
                        }
                    }
                    let revoke_this_socket = event.kind == "binding.revoked"
                        && event.payload.get("binding_id").and_then(Value::as_str)
                            == Some(auth.binding_id.as_str());
                    let Ok(raw) = serde_json::to_string(&event) else { continue; };
                    if sink.send(Message::Text(raw)).await.is_err() { break; }
                    if revoke_this_socket { break; }
                }
                Err(broadcast::error::RecvError::Lagged(skipped)) => {
                    let snapshot_seq = state.latest_seq(&worker_id);
                    let sessions = live_session_dtos(&state, &worker_id).unwrap_or_default();
                    let missed: MissedPayload = tracker.on_lagged(
                        skipped,
                        snapshot_seq,
                        "broadcast_lagged",
                        None,
                        Some(json!({ "sessions": sessions })),
                    );
                    let mut env = CloudEnvelope::from_missed(missed);
                    env.seq = Some(snapshot_seq);
                    let Ok(raw) = serde_json::to_string(&env) else { continue; };
                    if sink.send(Message::Text(raw)).await.is_err() { break; }
                }
                Err(broadcast::error::RecvError::Closed) => break,
            },
            inbound = source.next() => {
                let Some(Ok(inbound)) = inbound else { break; };
                match inbound {
                    Message::Text(raw) if raw.contains("\"type\":\"ping\"") => {
                        let pong = cloud_event(0, "pong", json!({}));
                        if let Ok(raw) = serde_json::to_string(&pong) {
                            let _ = sink.send(Message::Text(raw)).await;
                        }
                    }
                    Message::Ping(value) => { let _ = sink.send(Message::Pong(value)).await; }
                    Message::Close(_) => break,
                    _ => {}
                }
            }
            _ = heartbeat.tick() => {
                let current_seq = state.latest_seq(&worker_id);
                let now = now_ms();
                let payload = tracker.heartbeat(current_seq, now);
                let mut env = CloudEnvelope::from_heartbeat(payload);
                env.seq = Some(current_seq);
                let Ok(raw) = serde_json::to_string(&env) else { continue; };
                if sink.send(Message::Text(raw)).await.is_err() { break; }
            }
        }
    }
}

fn mobile_auth_from_headers(
    state: &ServerState,
    headers: &HeaderMap,
    scope: &str,
) -> Result<BindingAuth, ApiError> {
    let token = bearer(headers).ok_or(ApiError::Unauthorized)?;
    state.mobile_auth(&token, scope)
}

fn bearer(headers: &HeaderMap) -> Option<String> {
    headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .map(str::to_string)
}

fn validate_scopes(scopes: &[String]) -> Result<Vec<String>, ApiError> {
    let mut result = Vec::new();
    for scope in scopes {
        if !DEFAULT_SCOPES.contains(&scope.as_str()) {
            return Err(ApiError::BadRequest(format!("unsupported scope {scope}")));
        }
        if !result.contains(scope) {
            result.push(scope.clone());
        }
    }
    Ok(result)
}

fn normalize_server_url(raw: &str) -> anyhow::Result<String> {
    let parsed = url::Url::parse(raw.trim())?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        anyhow::bail!("KODE_SYNC_PUBLIC_URL must use http or https");
    }
    if parsed.host_str().is_none() {
        anyhow::bail!("KODE_SYNC_PUBLIC_URL must include a host");
    }
    Ok(raw.trim().trim_end_matches('/').to_string())
}

fn random_token(prefix: &str) -> String {
    let mut bytes = Vec::with_capacity(32);
    bytes.extend_from_slice(Uuid::new_v4().as_bytes());
    bytes.extend_from_slice(Uuid::new_v4().as_bytes());
    format!(
        "{prefix}_{}",
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
    )
}

fn token_hash(token: &str) -> String {
    let digest = Sha256::digest(token.as_bytes());
    hex_digest(&digest)
}

fn event_key(
    device_id: &str,
    boot_id: &str,
    local_session_id: u64,
    event: &CloudEnvelope,
) -> String {
    let mut hash = Sha256::new();
    hash.update(device_id.as_bytes());
    hash.update([0]);
    hash.update(if local_session_id >= (1 << 40) { b"shared-runtime" } else { boot_id.as_bytes() });
    hash.update(local_session_id.to_le_bytes());
    if event.kind == "message" && event.payload["source"] == "acp" {
        if let Some(id) = event.payload["id"].as_str() {
            hash.update(b"acp-message");
            hash.update(id.as_bytes());
            return hex_digest(&hash.finalize());
        }
    }
    hash.update(event.ts.to_le_bytes());
    hash.update(event.kind.as_bytes());
    hash.update(event.payload.to_string().as_bytes());
    hex_digest(&hash.finalize())
}

fn hex_digest(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    const HEX: &[u8; 16] = b"0123456789abcdef";
    for byte in bytes {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0f) as usize] as char);
    }
    out
}

fn constant_eq(a: &str, b: &str) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.bytes()
        .zip(b.bytes())
        .fold(0_u8, |acc, (left, right)| acc | (left ^ right))
        == 0
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[cfg(test)]
mod mobile_setup_tests;
#[cfg(test)]
mod multidevice_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::{SinkExt, StreamExt};
    use tokio_tungstenite::tungstenite::{client::IntoClientRequest, http::HeaderValue};

    fn state() -> (tempfile::TempDir, ServerState) {
        let dir = tempfile::tempdir().unwrap();
        let state = ServerState::open(ServerConfig {
            database_path: dir.path().join("sync.db"),
            public_url: "https://sync.example.test".into(),
        })
        .unwrap();
        (dir, state)
    }

    #[test]
    fn input_payload_preserves_the_optional_delivery_mode() {
        assert_eq!(input_payload("hello".into(), None).unwrap(), json!({"text": "hello"}));
        assert_eq!(
            input_payload("correct".into(), Some("steer")).unwrap(),
            json!({"text": "correct", "mode": "steer"})
        );
        match input_payload("hello".into(), Some("warp")).unwrap_err() {
            ApiError::BadRequest(message) => {
                assert!(message.contains("unsupported input mode"), "{message}")
            }
            other => panic!("unexpected error: {other:?}"),
        }
    }

    #[test]
    fn node_header_routes_to_the_same_sibling_as_worker_header() {
        let (_dir, state) = state();
        {
            let db = state.inner.db.lock();
            for worker in ["office", "home"] {
                db.execute(
                    "INSERT INTO devices(id,installation_id,name,token_hash,created_at,last_seen_at)
                     VALUES(?1,?1,?1,?2,1,1)",
                    params![worker, token_hash(worker)],
                )
                .unwrap();
            }
            db.execute(
                "INSERT INTO bindings(id,device_id,mobile_name,token_hash,scopes_json,created_at)
                 VALUES('b','office','phone',?1,?2,1)",
                params![token_hash("phone"), serde_json::to_string(&DEFAULT_SCOPES).unwrap()],
            )
            .unwrap();
        }
        let mut headers = HeaderMap::new();
        headers.insert("authorization", "Bearer phone".parse().unwrap());
        headers.insert(WORKER_HEADER, "home".parse().unwrap());
        let target = |headers: &HeaderMap| {
            worker_auth_from_headers(&state, headers, "sessions.read").unwrap().worker_id
        };
        assert_eq!(target(&headers), "home");
        headers.insert(WORKER_HEADER, "office".parse().unwrap());
        headers.insert(kode_relay_protocol::NODE_HEADER, "home".parse().unwrap());
        assert_eq!(target(&headers), "home");
    }

    #[test]
    fn token_hash_is_stable_and_tokens_have_entropy() {
        assert_eq!(token_hash("same"), token_hash("same"));
        assert_ne!(random_token("test"), random_token("test"));
        assert!(random_token("test").starts_with("test_"));
    }

    #[test]
    fn snapshot_allocates_cloud_ids_and_deduplicates_events() {
        let (_dir, state) = state();
        {
            let db = state.inner.db.lock();
            db.execute(
                "INSERT INTO devices(id,installation_id,name,token_hash,created_at,last_seen_at)
                 VALUES('d','i','desktop','x',1,1)",
                [],
            )
            .unwrap();
            db.execute(
                "INSERT INTO bindings(id,device_id,mobile_name,token_hash,scopes_json,created_at)
                 VALUES('b','d','phone','y','[\"sessions.read\"]',1)",
                [],
            )
            .unwrap();
        }
        sync_session_snapshot(
            &state,
            "d",
            "boot",
            vec![AgentSession {
                local_id: 7,
                dto: json!({"id":7,"backend_key":"codex","title":"t","model":"m","status":"idle","tokens":{}}),
            }],
        )
        .unwrap();
        let event = || AgentEnvelope {
            seq: None,
            protocol_version: "v1".into(),
            schema_version: 1,
            session_id: 7,
            ts: 10,
            kind: "message".into(),
            payload: json!({"role":"user","text":"hi"}),
        };
        persist_agent_event(&state, "d", "boot", 7, event()).unwrap();
        persist_agent_event(&state, "d", "boot", 7, event()).unwrap();
        persist_agent_event(
            &state,
            "d",
            "boot",
            7,
            AgentEnvelope {
                seq: None,
                kind: "pty_bytes".into(),
                ..event()
            },
        )
        .unwrap();
        let db = state.inner.db.lock();
        let cloud_id: i64 = db
            .query_row("SELECT id FROM sessions", [], |row| row.get(0))
            .unwrap();
        let count: i64 = db
            .query_row("SELECT COUNT(*) FROM events", [], |row| row.get(0))
            .unwrap();
        assert!(cloud_id > 0);
        assert_eq!(count, 1);
        drop(db);

        sync_session_snapshot(&state, "d", "boot", vec![]).unwrap();
        let status: String = state
            .inner
            .db
            .lock()
            .query_row(
                "SELECT json_extract(dto_json, '$.status') FROM sessions WHERE id=?1",
                [cloud_id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(status, "exited");
    }

    #[test]
    fn runtime_status_does_not_hide_or_expand_conversation_history() {
        let (_dir, state) = state();
        state
            .inner
            .db
            .lock()
            .execute(
                "INSERT INTO devices(id,installation_id,name,token_hash,created_at,last_seen_at)
                 VALUES('d','i','desktop','x',1,1)",
                [],
            )
            .unwrap();
        sync_session_snapshot(
            &state,
            "d",
            "boot",
            vec![AgentSession {
                local_id: 7,
                dto: json!({"id":7,"backend_key":"codex","title":"t","model":"m","status":"idle","tokens":{}}),
            }],
        )
        .unwrap();
        let cloud_id: i64 = state
            .inner
            .db
            .lock()
            .query_row("SELECT id FROM sessions", [], |row| row.get(0))
            .unwrap();

        persist_agent_event(
            &state,
            "d",
            "boot",
            7,
            AgentEnvelope {
                seq: None,
                protocol_version: "v1".into(),
                schema_version: 1,
                session_id: 7,
                ts: 2_000,
                kind: "session.status".into(),
                payload: json!({"status":"busy"}),
            },
        )
        .unwrap();
        let db = state.inner.db.lock();
        let stored_status: String = db
            .query_row(
                "SELECT json_extract(dto_json, '$.status') FROM sessions WHERE id=?1",
                [cloud_id],
                |row| row.get(0),
            )
            .unwrap();
        let persisted_count: i64 = db
            .query_row("SELECT COUNT(*) FROM events", [], |row| row.get(0))
            .unwrap();
        assert_eq!(stored_status, "busy");
        assert_eq!(persisted_count, 0);

        let message = json!({
            "protocol_version":"v1","schema_version":1,"session_id":cloud_id,
            "ts":1,"type":"message","payload":{"role":"user","text":"still visible"}
        });
        db.execute(
            "INSERT INTO events(device_id,cloud_session_id,event_key,ts,kind,envelope_json)
             VALUES('d',?1,'message',1,'message',?2)",
            params![cloud_id, message.to_string()],
        )
        .unwrap();
        for index in 0..1_001 {
            let envelope = json!({
                "protocol_version":"v1","schema_version":1,"session_id":cloud_id,
                "ts":index + 2,"type":"session.status","payload":{"status":"idle"}
            });
            db.execute(
                "INSERT INTO events(device_id,cloud_session_id,event_key,ts,kind,envelope_json)
                 VALUES('d',?1,?2,?3,'session.status',?4)",
                params![
                    cloud_id,
                    format!("status-{index}"),
                    index + 2,
                    envelope.to_string()
                ],
            )
            .unwrap();
        }

        let history = query_history(&db, cloud_id, 0, 1_000, None).unwrap();
        assert_eq!(history.len(), 1);
        assert_eq!(history[0]["type"], "message");
        assert_eq!(history[0]["payload"]["text"], "still visible");

        let older = json!({
            "protocol_version":"v1","schema_version":1,"session_id":cloud_id,
            "ts":0,"type":"message","payload":{"role":"user","text":"older"}
        });
        db.execute(
            "INSERT INTO events(device_id,cloud_session_id,event_key,ts,kind,envelope_json)
             VALUES('d',?1,'older',0,'message',?2)",
            params![cloud_id, older.to_string()],
        )
        .unwrap();
        let older_history = query_history(&db, cloud_id, 0, 1_000, Some(1)).unwrap();
        assert_eq!(older_history.len(), 1);
        assert_eq!(older_history[0]["payload"]["text"], "older");
    }

    #[test]
    fn snapshot_resolves_forward_and_missing_relationships() {
        let (_dir, state) = state();
        state.inner.db.lock().execute(
            "INSERT INTO devices(id,installation_id,name,token_hash,created_at,last_seen_at)
             VALUES('d','i','desktop','x',1,1)", [],
        ).unwrap();
        let mut mobile = state.mobile_bus("d").subscribe();
        sync_session_snapshot(&state, "d", "boot", vec![
            AgentSession { local_id: 71, dto: json!({"id":71,"status":"idle","parent_session_id":92}) },
            AgentSession { local_id: 92, dto: json!({"id":92,"status":"idle","subagents":[{"child_session_id":71},{"child_session_id":88}]}) },
        ]).unwrap();
        let mut rows = [mobile.try_recv().unwrap(), mobile.try_recv().unwrap()];
        rows.sort_by_key(|e| e.payload["parent_session_id"].is_null());
        assert_eq!(rows[0].payload["parent_session_id"], rows[1].session_id);
        assert_eq!(rows[1].payload["subagents"][0]["child_session_id"], rows[0].session_id);
        assert!(rows[1].payload["subagents"][1]["child_session_id"].is_null());
    }

    #[test]
    fn existing_snapshot_publishes_complete_session_update() {
        let (_dir, state) = state();
        state
            .inner
            .db
            .lock()
            .execute(
                "INSERT INTO devices(id,installation_id,name,token_hash,created_at,last_seen_at)
                 VALUES('d','i','desktop','x',1,1)",
                [],
            )
            .unwrap();
        let mut mobile = state.mobile_bus("d").subscribe();

        sync_session_snapshot(
            &state,
            "d",
            "boot",
            vec![AgentSession {
                local_id: 7,
                dto: json!({
                    "id": 7,
                    "backend_key": "codex",
                    "title": "",
                    "model": "auto",
                    "status": "idle",
                    "tokens": {}
                }),
            }],
        )
        .unwrap();
        assert_eq!(mobile.try_recv().unwrap().kind, "session.created");

        sync_session_snapshot(
            &state,
            "d",
            "boot",
            vec![AgentSession {
                local_id: 7,
                dto: json!({
                    "id": 7,
                    "backend_key": "codex",
                    "title": "修复 mobile title",
                    "model": "gpt-test",
                    "status": "busy",
                    "tokens": {"total": 42}
                }),
            }],
        )
        .unwrap();

        let update = mobile.try_recv().unwrap();
        assert_eq!(update.kind, "session.updated");
        assert_eq!(update.payload["title"], "修复 mobile title");
        assert_eq!(update.payload["id"], update.session_id);
        assert_eq!(update.payload["tokens"]["total"], 42);

        // Runtime publication events carry a local id. Both the event envelope
        // and its full DTO must use the cloud id or mobile creates a ghost row.
        persist_agent_event(&state,"d","boot",7,AgentEnvelope {
            seq: None,
            protocol_version:"v1".into(),schema_version:1,session_id:7,ts:123,
            kind:"session.updated".into(),
            payload:json!({"id":7,"backend_key":"codex","title":"Live runtime update","model":"gpt-test","status":"idle","tokens":{"total":99}}),
        }).unwrap();
        let live=mobile.try_recv().unwrap();
        assert_eq!(live.session_id,update.session_id);
        assert_eq!(live.payload["id"],update.session_id);
        let stored:String=state.inner.db.lock().query_row("SELECT dto_json FROM sessions WHERE id=?1",[update.session_id],|row|row.get(0)).unwrap();
        let stored:Value=serde_json::from_str(&stored).unwrap();
        assert_eq!(stored["title"],"Live runtime update");assert_eq!(stored["tokens"]["total"],99);
    }

    #[test]
    fn duplicate_shared_runtime_identity_keeps_one_active_row() {
        let (_dir, state) = state();
        state
            .inner
            .db
            .lock()
            .execute(
                "INSERT INTO devices(id,installation_id,name,token_hash,created_at,last_seen_at)
                 VALUES('d','i','desktop','x',1,1)",
                [],
            )
            .unwrap();
        let local_ids = [(1u64 << 40) + 17, (1u64 << 40) + 20, (1u64 << 40) + 24];
        {
            let db = state.inner.db.lock();
            for local_id in local_ids {
                db.execute(
                    "INSERT INTO sessions(device_id,boot_id,local_id,dto_json,updated_at)
                     VALUES('d','boot',?1,?2,1)",
                    params![
                        local_id as i64,
                        json!({
                            "id": 0,
                            "runtime": "gui",
                            "owner_alive": true,
                            "native_process_id": 10,
                            "session_uuid": "same-session",
                            "title": "same title",
                            "status": "idle"
                        })
                        .to_string()
                    ],
                )
                .unwrap();
            }
        }
        let sessions = local_ids
            .into_iter()
            .map(|local_id| AgentSession {
                local_id,
                dto: json!({
                    "runtime": "gui",
                    "owner_alive": true,
                    "native_process_id": 10,
                    "session_uuid": "same-session",
                    "title": "same title",
                    "status": "idle"
                }),
            })
            .collect();
        sync_session_snapshot(&state, "d", "boot", sessions).unwrap();

        let db = state.inner.db.lock();
        let active: Vec<i64> = db
            .prepare(
                "SELECT local_id FROM sessions
                 WHERE device_id='d' AND COALESCE(json_extract(dto_json,'$.status'),'starting')<>'exited'
                 ORDER BY local_id",
            )
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(active, vec![((1u64 << 40) + 24) as i64]);
    }

    #[test]
    fn duplicate_titles_without_shared_identity_stay_independent() {
        let snapshots = canonical_session_snapshots(vec![
            AgentSession {
                local_id: 7,
                dto: json!({"session_uuid": null, "title": "same title"}),
            },
            AgentSession {
                local_id: 8,
                dto: json!({"session_uuid": "different-a", "title": "same title"}),
            },
            AgentSession {
                local_id: 9,
                dto: json!({"session_uuid": "different-b", "title": "same title"}),
            },
        ]);
        assert_eq!(
            snapshots
                .iter()
                .map(|session| session.local_id)
                .collect::<Vec<_>>(),
            vec![7, 8, 9]
        );
    }

    #[test]
    fn snapshot_announces_sessions_it_drops_so_mobile_lists_do_not_duplicate() {
        let (_dir, state) = state();
        state
            .inner
            .db
            .lock()
            .execute(
                "INSERT INTO devices(id,installation_id,name,token_hash,created_at,last_seen_at)
                 VALUES('d','i','desktop','x',1,1)",
                [],
            )
            .unwrap();
        let mut mobile = state.mobile_bus("d").subscribe();
        let tab = |local_id: u64| AgentSession {
            local_id,
            dto: json!({"id":local_id,"backend_key":"claude","title":"tab","model":"auto","status":"idle","tokens":{}}),
        };
        // A restarted GUI republishes the same tab under a new runtime id.
        sync_session_snapshot(&state, "d", "boot", vec![tab(1099511627777)]).unwrap();
        let old = mobile.try_recv().unwrap();
        assert_eq!(old.kind, "session.created");
        sync_session_snapshot(&state, "d", "boot", vec![tab(1099511627779)]).unwrap();
        let mut kinds = vec![];
        while let Ok(env) = mobile.try_recv() {
            kinds.push((env.kind.clone(), env.session_id == old.session_id));
        }
        assert!(kinds.contains(&("session.exited".to_string(), true)), "{kinds:?}");
        assert!(kinds.contains(&("session.created".to_string(), false)), "{kinds:?}");
        // A session that is still present is not announced as exited.
        sync_session_snapshot(&state, "d", "boot", vec![tab(1099511627779)]).unwrap();
        while let Ok(env) = mobile.try_recv() {
            assert_ne!(env.kind, "session.exited");
        }
    }

    #[test]
    fn runtime_retirement_notifies_phones_before_the_next_snapshot() {
        for kind in ["session.updated", "session.status"] {
            let (_dir, state) = state();
            state.inner.db.lock().execute(
                "INSERT INTO devices(id,installation_id,name,token_hash,created_at,last_seen_at)
                 VALUES('d','i','desktop','x',1,1)",
                [],
            ).unwrap();
            sync_session_snapshot(
                &state,
                "d",
                "boot",
                vec![AgentSession {
                    local_id: 7,
                    dto: json!({"id":7,"backend_key":"claude","status":"idle","tokens":{}}),
                }],
            ).unwrap();
            let mut mobile = state.mobile_bus("d").subscribe();
            persist_agent_event(
                &state,
                "d",
                "boot",
                7,
                AgentEnvelope {
                    seq: None,
                    protocol_version: "v1".into(),
                    schema_version: 1,
                    session_id: 7,
                    ts: 123,
                    kind: kind.into(),
                    payload: json!({"id":7,"backend_key":"claude","status":"exited","tokens":{}}),
                },
            ).unwrap();
            let update = mobile.try_recv().unwrap();
            assert_eq!(update.kind, kind);
            let removal = mobile.try_recv().unwrap();
            assert_eq!(removal.kind, "session.exited");
            assert_eq!(removal.session_id, update.session_id);
            let status: String = state.inner.db.lock().query_row(
                "SELECT json_extract(dto_json, '$.status') FROM sessions",
                [],
                |row| row.get(0),
            ).unwrap();
            assert_eq!(status, "exited");
            // The authoritative refresh has nothing left to announce, so the
            // retirement event itself must have removed the phone's cached row.
            sync_session_snapshot(&state, "d", "boot", vec![]).unwrap();
            assert!(mobile.try_recv().is_err());
        }
    }

    #[test]
    fn null_meta_fields_do_not_clear_session_snapshot_values() {
        let (_dir, state) = state();
        state
            .inner
            .db
            .lock()
            .execute(
                "INSERT INTO devices(id,installation_id,name,token_hash,created_at,last_seen_at)
                 VALUES('d','i','desktop','x',1,1)",
                [],
            )
            .unwrap();
        sync_session_snapshot(
            &state,
            "d",
            "boot",
            vec![AgentSession {
                local_id: 7,
                dto: json!({
                    "id": 7,
                    "backend_key": "codex",
                    "title": "分析下 t3 问题",
                    "model": "gpt-5.6",
                    "reasoning_effort": "low",
                    "status": "busy",
                    "context_pct": 23.5,
                    "cost_usd": 1.25,
                    "tokens": {"total": 100, "input": 80, "output": 20, "cached": 10}
                }),
            }],
        )
        .unwrap();

        persist_agent_event(
            &state,
            "d",
            "boot",
            7,
            AgentEnvelope {
                seq: None,
                protocol_version: "v1".into(),
                schema_version: 1,
                session_id: 7,
                ts: 10,
                kind: "meta".into(),
                payload: json!({
                    "title": null,
                    "model": null,
                    "reasoning_effort": "high",
                    "context_pct": null,
                    "cost_usd": null,
                    "tokens": 120,
                    "input_tokens": null,
                    "output_tokens": null,
                    "cached_tokens": null
                }),
            },
        )
        .unwrap();

        let dto_raw: String = state
            .inner
            .db
            .lock()
            .query_row("SELECT dto_json FROM sessions", [], |row| row.get(0))
            .unwrap();
        let dto: Value = serde_json::from_str(&dto_raw).unwrap();
        assert_eq!(dto["title"], "分析下 t3 问题");
        assert_eq!(dto["model"], "gpt-5.6");
        assert_eq!(dto["reasoning_effort"], "high");
        assert_eq!(dto["context_pct"], 23.5);
        assert_eq!(dto["cost_usd"], 1.25);
        assert_eq!(dto["tokens"]["total"], 120);
        assert_eq!(dto["tokens"]["input"], 80);
        assert_eq!(dto["tokens"]["output"], 20);
        assert_eq!(dto["tokens"]["cached"], 10);
    }

    #[test]
    fn durable_runtime_sessions_keep_cloud_identity_and_history_after_backend_restart() {
        let dir=tempfile::tempdir().unwrap();
        let state=ServerState::open(ServerConfig {database_path:dir.path().join("cloud.sqlite"),public_url:"http://localhost".into()}).unwrap();
        state.inner.db.lock().execute("INSERT INTO devices(id,installation_id,name,token_hash,created_at,last_seen_at) VALUES('durable','durable-install','Host','hash',1,1)",[]).unwrap();
        let local_id=(1u64<<40)+7;
        let snapshot=|| vec![AgentSession {local_id,dto:json!({"id":local_id,"backend_key":"fixture","status":"idle","tokens":{}})}];
        sync_session_snapshot(&state,"durable","first",snapshot()).unwrap();
        let event=||AgentEnvelope {seq: None,protocol_version:"v1".into(),schema_version:1,session_id:local_id,ts:17,kind:"message".into(),payload:json!({"id":"reply","role":"assistant","text":"durable reply"})};
        persist_agent_event(&state,"durable","first",local_id,event()).unwrap();
        let first:i64=state.inner.db.lock().query_row("SELECT id FROM sessions",[],|row|row.get(0)).unwrap();
        sync_session_snapshot(&state,"durable","second",snapshot()).unwrap();
        persist_agent_event(&state,"durable","second",local_id,event()).unwrap();
        let db=state.inner.db.lock();
        let sessions:i64=db.query_row("SELECT COUNT(*) FROM sessions",[],|row|row.get(0)).unwrap();
        assert_eq!(sessions,1);
        assert_eq!(query_history(&db,first,0,100,None).unwrap().len(),1);
    }

    #[tokio::test]
    async fn pairing_enables_sync_and_routes_message_to_online_desktop() {
        let dir = tempfile::tempdir().unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let origin = format!("http://{addr}");
        let state = ServerState::open(ServerConfig {
            database_path: dir.path().join("sync.db"),
            public_url: origin.clone(),
        })
        .unwrap();
        let server_state = state.clone();
        let server = tokio::spawn(async move {
            axum::serve(listener, build_router(server_state)).await.unwrap();
        });
        let client = reqwest::Client::new();

        let registration: Value = client
            .post(format!("{origin}/api/v1/devices/register"))
            .json(&json!({"installation_id":"install-1","name":"Test Mac"}))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let device_id = registration["device_id"].as_str().unwrap();
        let device_token = registration["device_token"].as_str().unwrap();

        let mut agent_request = format!("ws://{addr}/api/v1/agent/ws?device_id={device_id}")
            .into_client_request()
            .unwrap();
        agent_request.headers_mut().insert(
            "Authorization",
            HeaderValue::from_str(&format!("Bearer {device_token}")).unwrap(),
        );
        let (mut agent, _) = tokio_tungstenite::connect_async(agent_request)
            .await
            .unwrap();
        let hello: Value =
            serde_json::from_str(agent.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(hello["sync_enabled"], false);

        let mut duplicate_agent_request =
            format!("ws://{addr}/api/v1/agent/ws?device_id={device_id}")
                .into_client_request()
                .unwrap();
        duplicate_agent_request.headers_mut().insert(
            "Authorization",
            HeaderValue::from_str(&format!("Bearer {device_token}")).unwrap(),
        );
        let duplicate_error = tokio_tungstenite::connect_async(duplicate_agent_request)
            .await
            .expect_err("duplicate desktop agent must be rejected");
        assert!(duplicate_error.to_string().contains("409"));

        let pairing: Value = client
            .post(format!("{origin}/api/v1/devices/{device_id}/pairings"))
            .bearer_auth(device_token)
            .json(&json!({"scopes":[]}))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let pairing_id = pairing["pairing_id"].as_str().unwrap();
        let secret = pairing["secret"].as_str().unwrap();
        let claim: Value = client
            .post(format!("{origin}/api/v1/pairings/{pairing_id}/claim"))
            .json(&json!({"secret":secret,"mobile_name":"Test Phone"}))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let mobile_token = claim["access_token"].as_str().unwrap();
        let bound: Value =
            serde_json::from_str(agent.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(bound["type"], "pairing.bound");

        let mut mobile_request = format!("ws://{addr}/ws").into_client_request().unwrap();
        mobile_request.headers_mut().insert(
            "Authorization",
            HeaderValue::from_str(&format!("Bearer {mobile_token}")).unwrap(),
        );
        let (mut mobile, _) = tokio_tungstenite::connect_async(mobile_request)
            .await
            .unwrap();
        let mobile_hello: Value = serde_json::from_str(
            tokio::time::timeout(Duration::from_secs(2), mobile.next())
                .await
                .expect("mobile hello timeout")
                .unwrap()
                .unwrap()
                .to_text()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(mobile_hello["type"], "connection.hello");

        agent
            .send(tokio_tungstenite::tungstenite::Message::Text(
                json!({
                    "type":"hello",
                    "boot_id":"boot-1",
                    "sessions":[{
                        "local_id":9,
                        "dto":{
                            "id":9,"backend_key":"codex","title":"route test",
                            "model":"gpt-test","status":"idle","cwd":"/tmp/project",
                            "session_uuid":"session-1","tokens":{}
                        }
                    }]
                })
                .to_string(),
            ))
            .await
            .unwrap();
        let created: Value = serde_json::from_str(
            tokio::time::timeout(Duration::from_secs(2), mobile.next())
                .await
                .expect("session.created timeout")
                .unwrap()
                .unwrap()
                .to_text()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(created["type"], "session.created");
        tokio::time::sleep(Duration::from_millis(25)).await;
        let sessions: Value = client
            .get(format!("{origin}/api/v1/sessions"))
            .bearer_auth(mobile_token)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let cloud_session_id = sessions["sessions"][0]["id"].as_i64().unwrap();

        let send = client
            .post(format!("{origin}/api/v1/sessions/{cloud_session_id}/input"))
            .bearer_auth(mobile_token)
            .header("Idempotency-Key", "mobile-send-1")
            .json(&json!({"text":"hello from phone\n"}))
            .send()
            .await
            .unwrap();
        assert_eq!(send.status(), StatusCode::ACCEPTED);
        let command: Value =
            serde_json::from_str(agent.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(command["type"], "command");
        assert_eq!(command["local_session_id"], 9);
        assert_eq!(command["payload"]["text"], "hello from phone\n");
        let dispatched: Value = serde_json::from_str(
            tokio::time::timeout(Duration::from_secs(2), mobile.next())
                .await
                .expect("command.status timeout")
                .unwrap()
                .unwrap()
                .to_text()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(dispatched["type"], "command.status");
        assert_eq!(dispatched["payload"]["status"], "dispatched");

        agent
            .send(tokio_tungstenite::tungstenite::Message::Text(
                json!({
                    "type":"event","boot_id":"boot-1","local_session_id":9,
                    "event":{
                        "protocol_version":"v1","schema_version":1,"session_id":9,
                        "ts":42,"type":"message",
                        "payload":{"role":"user","text":"hello from phone"}
                    }
                })
                .to_string(),
            ))
            .await
            .unwrap();
        let mirrored: Value = serde_json::from_str(
            tokio::time::timeout(Duration::from_secs(2), mobile.next())
                .await
                .expect("mirrored event timeout")
                .unwrap()
                .unwrap()
                .to_text()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(mirrored["type"], "message");
        assert_eq!(mirrored["payload"]["text"], "hello from phone");
        tokio::time::sleep(Duration::from_millis(25)).await;
        let history: Value = client
            .get(format!(
                "{origin}/api/v1/sessions/{cloud_session_id}/history"
            ))
            .bearer_auth(mobile_token)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(history["events"][0]["session_id"], cloud_session_id);
        assert_eq!(history["events"][0]["payload"]["text"], "hello from phone");

        // Receipts survive socket timing and cannot regress after reconnect.
        let command_id = command["command_id"].as_str().unwrap();
        update_command_result(&state, &device_id, command_id, "accepted", None).unwrap();
        update_command_result(&state, &device_id, command_id, "executed", None).unwrap();
        update_command_result(&state, &device_id, command_id, "accepted", None).unwrap();
        let durable = query_history(&state.inner.db.lock(), cloud_session_id, 0, 100, None).unwrap();
        let receipts: Vec<_> = durable.iter().filter(|row|row["type"]=="command.status").collect();
        assert_eq!(receipts.len(),1);
        assert_eq!(receipts[0]["payload"]["status"],"executed");
        // Drain live receipts before checking the next event.
        for _ in 0..2 { mobile.next().await.unwrap().unwrap(); }

        agent
            .send(tokio_tungstenite::tungstenite::Message::Text(
                json!({
                    "type":"event","boot_id":"boot-1","local_session_id":9,
                    "event":{
                        "protocol_version":"v1","schema_version":1,"session_id":9,
                        "ts":43,"type":"session.exited","payload":{"exit_code":0}
                    }
                })
                .to_string(),
            ))
            .await
            .unwrap();
        let exited: Value = serde_json::from_str(
            tokio::time::timeout(Duration::from_secs(2), mobile.next())
                .await
                .expect("session.exited timeout")
                .unwrap()
                .unwrap()
                .to_text()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(exited["type"], "session.exited");
        let sessions_after_exit: Value = client
            .get(format!("{origin}/api/v1/sessions"))
            .bearer_auth(mobile_token)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(sessions_after_exit["sessions"], json!([]));

        state.inner.monitor_targets.lock().clear();
        let revoked = client
            .delete(format!("{origin}/api/v1/bindings/current"))
            .bearer_auth(mobile_token)
            .send()
            .await
            .unwrap();
        assert_eq!(revoked.status(), StatusCode::NO_CONTENT);
        let changed: Value =
            serde_json::from_str(agent.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(changed["type"], "binding.changed");
        assert_eq!(changed["sync_enabled"], false);
        let mobile_revoked: Value = serde_json::from_str(
            tokio::time::timeout(Duration::from_secs(2), mobile.next())
                .await
                .expect("binding.revoked timeout")
                .unwrap()
                .unwrap()
                .to_text()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(mobile_revoked["type"], "binding.revoked");

        let _ = agent.close(None).await;
        server.abort();
    }
}
